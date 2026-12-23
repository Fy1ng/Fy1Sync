import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { BufferManager, type BufferChild, type BufferInput, type BufferResolveOptions, type BufferState } from './bufferManager'
import { Acquisition } from './acquisition'
import { YtDlpRunner } from './ytdlp'
import { resolveConfig } from '../server/config'
import { createDesktopService } from '../server/api'
import * as platformResolvers from '../server/platforms'
import adaptiveFixture from '../server/platforms/fixtures/youtube-adaptive-live.json'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import { StreamFailureError } from '../server/networkFailure'
import type { LoginPlatform, LoginStatus } from './login'
import { createInProcessPluginHost } from './plugins/testPluginHost'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]) }))

function harness(overrides: Partial<ConstructorParameters<typeof Acquisition>[0]> = {}) {
  const listeners = new Set<(state: BufferState) => void>()
  const inputs: BufferInput[] = []
  let resolver: ((hlsOnly?: boolean, options?: BufferResolveOptions) => Promise<BufferInput>) | undefined
  const emit = (state: BufferState) => { for (const listener of listeners) listener(state) }
  const buffer = {
    subscribe: (listener: (state: BufferState) => void) => {
      listeners.add(listener)
      listener({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 1, seconds: 99 })
      return () => { listeners.delete(listener) }
    },
    start: vi.fn(async (role, prepare) => {
      resolver = prepare
      emit({ role, state: 'starting', seconds: 0 })
      inputs.push(await prepare())
      emit({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
      return { url: `app://app/buffer/session/${role}/generation/index.m3u8` }
    }),
    stop: vi.fn(async () => {}),
  }
  const logins = {
    cookieHeader: vi.fn(async (_platform: 'douyu' | 'bilibili' | 'huya' | 'douyin', _url?: string) => ''),
    twitchAuthorization: vi.fn(async (_url?: string) => ''),
    login: vi.fn(async (_platform: LoginPlatform) => ({ cookieCount: 2, authKeysPresent: [] as string[] })),
    logout: vi.fn(async (_platform: LoginPlatform) => {}),
    loginStatus: vi.fn(async (): Promise<LoginStatus> => {
      const empty = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
      return { youtube: { ...empty }, twitch: { ...empty }, douyu: { ...empty }, bilibili: { ...empty }, huya: { ...empty }, douyin: { ...empty } }
    }),
  }
  const runYtDlp = vi.fn(async () => ({ is_live: true, id: 'abcdefghijk', live_status: 'is_live', formats: [
    { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/live.m3u8?signature=PRIVATE' },
    { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/low.m3u8' },
  ] }))
  const proxy = overrides.proxy ?? { ...resolveConfig({}).proxy, hosts: ['*'] }
  const effectiveDns = overrides.dns ?? (async () => ['8.8.8.8'])
  const effectiveLogins = overrides.logins ?? logins
  const effectiveRunYtDlp = overrides.runYtDlp ?? runYtDlp
  const inProcessHost = overrides.platformHost
    ? null
    : createInProcessPluginHost({
        proxy,
        fetchImpl: overrides.fetchImpl,
        dns: effectiveDns,
        runYtDlp: effectiveRunYtDlp,
        logins: effectiveLogins,
        resolveDouyuRoom: overrides.resolveDouyuRoom,
        network: overrides.network,
      })
  const acquisition = new Acquisition({
    buffer,
    logins,
    runYtDlp,
    proxy,
    dns: effectiveDns,
    platformHost: inProcessHost?.platformHost,
    ...overrides,
  })
  if (inProcessHost) {
    const origDispose = acquisition.dispose.bind(acquisition)
    acquisition.dispose = () => {
      origDispose()
      inProcessHost.dispose()
    }
  }
  return { acquisition, buffer, logins, inputs, runYtDlp, proxy, emit, listeners,
    reconnect: async (hlsOnly?: boolean, options?: BufferResolveOptions) => resolver!(hlsOnly, options) }
}

describe('main acquisition boundary', () => {
  it.each(['youtube', 'twitch', 'douyu', 'bilibili', 'huya'] as const)('supports %s login and logout through the validated service API', async platform => {
    const h = harness()
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
    expect(await service.invoke('login', { platform })).toMatchObject({ ok: true, value: { cookieCount: 2 } })
    expect(h.logins.login).toHaveBeenCalledExactlyOnceWith(platform)
    expect(await service.invoke('logout', { platform })).toMatchObject({ ok: true, value: { ok: true } })
    expect(h.logins.logout).toHaveBeenCalledExactlyOnceWith(platform)
    expect(await service.invoke('loginStatus', undefined)).toMatchObject({ ok: true, value: { youtube: {}, twitch: {}, douyu: {}, bilibili: {}, huya: {} } })
    for (const invalid of ['direct', 'huya.com', '../bilibili', 'twitch.tv']) expect(await service.invoke('login', { platform: invalid })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    service.dispose()
  })

  it('passes Huya headers without probing signed media and re-resolves every reconnect, quality switch and restart', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('Signed media must not be preconnected') })
    const h = harness({ fetchImpl })
    let sequence = 0
    const resolve = vi.spyOn(platformResolvers, 'resolveStream').mockImplementation(async (_input, deps, platform) => {
      expect(platform).toBe('huya')
      sequence++
      return { ok: true, stream: { platform: 'huya', channel: '660000', sourceRoom: '660000', kind: 'progressive',
        url: `https://cdn-${sequence}.example/live.flv?wsSecret=PRIVATE_${sequence}&codec=264&ratio=${deps.quality ?? '0'}`,
        headers: { Referer: 'https://www.huya.com/', 'User-Agent': 'Huya test player' },
        quality: deps.quality ?? '0', qualities: [{ id: '0', label: '原画' }, { id: '8000', label: '蓝光' }],
        label: '虎牙 660000', requiresProxy: true } }
    })
    try {
      const first = await h.acquisition.resolve('huya.com/alias', 'huya', 'official')
      expect(first).toMatchObject({ ok: true, stream: { platform: 'huya', kind: 'hls', quality: '0' } })
      expect(JSON.stringify(first)).not.toMatch(/PRIVATE|cdn-|Referer|User-Agent|danmakuRoom/)
      expect(h.inputs[0]).toMatchObject({ url: expect.stringContaining('PRIVATE_1'),
        headers: { Referer: 'https://www.huya.com/', 'User-Agent': 'Huya test player' } })
      const second = await h.reconnect()
      expect(second.url).toContain('PRIVATE_2')
      expect(second.url).not.toBe(h.inputs[0]!.url)
      expect(second.headers).toMatchObject({ Referer: 'https://www.huya.com/' })
      expect(await h.acquisition.switchQuality('official', '8000')).toMatchObject({ ok: true, stream: { quality: '8000' } })
      expect(h.inputs.at(-1)?.url).toContain('PRIVATE_3&codec=264&ratio=8000')
      expect(await h.acquisition.restart('official')).toMatchObject({ ok: true, stream: { quality: '8000' } })
      expect(h.inputs.at(-1)?.url).toContain('PRIVATE_4&codec=264&ratio=8000')
      expect(resolve).toHaveBeenCalledTimes(4)
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(h.logins.cookieHeader).not.toHaveBeenCalled()
      expect(h.runYtDlp).not.toHaveBeenCalled()
    } finally { resolve.mockRestore(); h.acquisition.dispose() }
  })

  it('buffers the highest Twitch rendition from a low-first master and selects again after reconnect', async () => {
    const requests: string[] = []
    let second = false
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input); requests.push(url)
      if (url === 'https://gql.twitch.tv/gql') return Response.json({ data: { streamPlaybackAccessToken: { value: 'PRIVATE_TOKEN', signature: 'PRIVATE_SIG' } } })
      if (url.startsWith('https://usher.ttvnw.net/')) return new Response(null, { status: 302, headers: { Location: 'https://video.ttvnw.net/redirected/master.m3u8' } })
      const variants = [
        '#EXT-X-STREAM-INF:BANDWIDTH=10000000,CODECS="mp4a.40.2"\naudio.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480,FRAME-RATE=30,CODECS="avc1.4D401E,mp4a.40.2"\nlow.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"\nhigh.m3u8?signature=PRIVATE_' + (second ? 'NEW' : 'FIRST'),
      ]
      return new Response('#EXTM3U\n' + (second ? variants.reverse() : variants).join('\n'))
    })
    const h = harness({ fetchImpl })
    const result = await h.acquisition.resolve('twitch.tv/pgl', 'twitch', 'official', undefined, true)
    expect(result).toMatchObject({ ok: true, stream: { platform: 'twitch', url: expect.stringContaining('app://app/buffer/') } })
    expect(h.inputs[0]?.url).toBe('https://video.ttvnw.net/redirected/high.m3u8?signature=PRIVATE_FIRST')
    expect(requests.some(url => new URL(url).searchParams.get('allow_source') === 'true')).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|ttvnw/)
    second = true
    expect((await h.reconnect()).url).toBe('https://video.ttvnw.net/redirected/high.m3u8?signature=PRIVATE_NEW')
    expect(h.inputs[0]?.fmp4).toBe(true)
    expect(h.runYtDlp).not.toHaveBeenCalled()
  })

  it('passes Twitch OAuth only to gql.twitch.tv, unlocks 1440p60 fMP4 buffering, and refreshes OAuth on reconnect', async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, auth: new Headers(init?.headers).get('Authorization') })
      if (url === 'https://gql.twitch.tv/gql') return Response.json({ data: { streamPlaybackAccessToken: { value: 'PRIVATE_TOKEN', signature: 'PRIVATE_SIG' } } })
      return new Response([
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=9200000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",STABLE-VARIANT-ID="1440p60"',
        'https://video.ttvnw.net/1440p60.m3u8?sig=PRIVATE_SIG',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",STABLE-VARIANT-ID="1080p60"',
        'https://video.ttvnw.net/1080p60.m3u8?sig=PRIVATE_SIG',
      ].join('\n'))
    })
    const mediaInput = vi.fn(async (rawUrl: string) => ({ url: 'http://127.0.0.1:4321/media/11111111-1111-4111-8111-111111111111', proxyUrl: '', rawUrl }))
    const h = harness({ fetchImpl, mediaInput })
    h.logins.twitchAuthorization.mockResolvedValueOnce('OAuth FIRST_PRIVATE_OAUTH_0000000000').mockResolvedValueOnce('OAuth SECOND_PRIVATE_OAUTH_000000000')
    const result = await h.acquisition.resolve('twitch.tv/pgl', 'twitch', 'official')
    expect(result).toMatchObject({ ok: true, stream: { platform: 'twitch', quality: '1440p60' } })
    expect(h.logins.twitchAuthorization).toHaveBeenCalledExactlyOnceWith('https://gql.twitch.tv/gql')
    expect(calls[0]).toEqual({ url: 'https://gql.twitch.tv/gql', auth: 'OAuth FIRST_PRIVATE_OAUTH_0000000000' })
    expect(calls[1]?.auth).toBeNull()
    expect(new URL(calls[1]!.url).searchParams.get('supported_codecs')).toBe('av1,h265,h264')
    expect(h.inputs[0]).toMatchObject({ fmp4: true, gatewayHls: true })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|OAUTH/)
    expect(JSON.stringify(mediaInput.mock.calls)).not.toMatch(/OAUTH/)
    await h.reconnect()
    expect(calls.filter(call => call.url === 'https://gql.twitch.tv/gql').map(call => call.auth)).toEqual([
      'OAuth FIRST_PRIVATE_OAUTH_0000000000',
      'OAuth SECOND_PRIVATE_OAUTH_000000000',
    ])
    h.acquisition.dispose()
  })

  it.each(['https://video.ttvnw.net:8443/live.m3u8', 'https://video.ttvnw.net:8080/live.m3u8'])('accepts a non-standard Twitch rendition port for buffering: %s', async uri => {
    const h = harness({ fetchImpl: async input => String(input).includes('gql.twitch.tv')
      ? Response.json({ data: { streamPlaybackAccessToken: { value: 'PRIVATE', signature: 'PRIVATE' } } })
      : new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60\n' + uri),
    })
    expect(await h.acquisition.resolve('twitch.tv/pgl', 'twitch', 'official', undefined, true)).toMatchObject({ ok: true })
    expect(h.inputs[0]?.url).toBe(uri)
  })

  it('keeps adaptive video/audio URLs private while passing the preference and re-resolving the best HLS fallback', async () => {
    const h = harness()
    const metadata = await h.runYtDlp()
    metadata.formats.push(
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?signature=PRIVATE_VIDEO' } as typeof metadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?signature=PRIVATE_AUDIO' } as typeof metadata.formats[number],
    )
    h.runYtDlp.mockResolvedValue(metadata)
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
    expect(await service.invoke('resolve', { input: 'https://youtu.be/abcdefghijk', platform: 'youtube', role: 'official', preferAdaptive: 'yes' }))
      .toMatchObject({ ok: false, code: 'invalid-arguments' })
    const result = await service.invoke('resolve', { input: 'https://youtu.be/abcdefghijk', platform: 'youtube', role: 'official', preferAdaptive: true })
    expect(result).toMatchObject({ ok: true, value: { ok: true, stream: { quality: '308', url: expect.stringContaining('app://') } } })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|videoUrl|audioUrl/)
    expect(h.inputs[0]!.adaptive).toMatchObject({ height: 1440, videoUrl: expect.stringContaining('PRIVATE_VIDEO') })
    const fallback = await h.reconnect(true)
    expect(fallback.adaptive).toBeUndefined()
    expect(fallback.qualityHeight).toBe(1080)
    expect(h.runYtDlp).toHaveBeenCalledTimes(3)
    expect(h.runYtDlp).toHaveBeenLastCalledWith('https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
    service.dispose()
  })

  it('buffers adaptive-only broadcasts privately and keeps HLS-only recovery from returning another adaptive pair', async () => {
    const runYtDlp = vi.fn(async () => ({ ...adaptiveFixture, formats: adaptiveFixture.formats.filter(format => format.protocol === 'https') }))
    const h = harness({ runYtDlp })
    const result = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official')
    expect(result).toMatchObject({ ok: true, stream: { quality: '248', url: expect.stringContaining('app://app/buffer/') } })
    expect(h.inputs[0]?.adaptive).toMatchObject({ height: 1080 })
    expect(JSON.stringify(result)).not.toMatch(/googlevideo|videoUrl|audioUrl|itag=/)
    expect((await h.reconnect()).adaptive).toMatchObject({ height: 1080 })
    await expect(h.reconnect(true)).rejects.toMatchObject({ failure: { code: 'needs-manual-url' } })
    expect(runYtDlp).toHaveBeenLastCalledWith('https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
    h.acquisition.dispose()
  })

  it('returns the actual HLS quality when adaptive fails during initial buffer readiness', async () => {
    const h = harness()
    const metadata = await h.runYtDlp()
    metadata.formats.push(
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' } as typeof metadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof metadata.formats[number],
    )
    h.runYtDlp.mockResolvedValue(metadata)
    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare(false)
      await prepare(true)
      h.emit({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
      return { url: 'app://app/buffer/fallback/index.m3u8' }
    })
    const result = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true)
    expect(result).toMatchObject({ ok: true, stream: { quality: '301' } })
    expect(JSON.stringify(result)).not.toMatch(/videoUrl|audioUrl/)
  })

  it('falls back to HLS when a previously advertised adaptive id disappears after token provider failure', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const metadata = await h.runYtDlp()
      metadata.formats.push(
        { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' } as typeof metadata.formats[number],
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof metadata.formats[number],
      )
      h.runYtDlp.mockResolvedValueOnce(metadata)
      await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official')
      // Expire the short quality-switch cache so switching re-runs extraction and observes provider loss.
      vi.advanceTimersByTime(11 * 60_000)
      const switched = await h.acquisition.switchQuality('official', '308')
      expect(switched).toMatchObject({ ok: true, stream: { quality: '301' } })
      expect(h.inputs.at(-1)).toMatchObject({ fallbackFromHeight: 1440, qualityHeight: 1080 })
      expect(h.inputs.at(-1)?.adaptive).toBeUndefined()
      expect(h.runYtDlp).toHaveBeenLastCalledWith('https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns only a local playlist and quality metadata, never the signed input', async () => {
    const h = harness()
    const result = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    expect(result).toMatchObject({ ok: true, stream: { kind: 'hls', url: expect.stringContaining('app://app/buffer/'), quality: '301' } })
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
    expect(h.inputs[0]!.url).toContain('signature=PRIVATE')
    expect(h.listeners.size).toBe(0)
  })

  it('registers both video and audio playlists for separated YouTube HLS and keeps audioUrl out of IPC', async () => {
    const released: string[] = []
    const mediaInput = vi.fn(async (rawUrl: string) => ({
      url: rawUrl.includes('/270.m3u8')
        ? 'http://127.0.0.1:4321/media/11111111-1111-4111-8111-111111111111'
        : 'http://127.0.0.1:4321/media/22222222-2222-4222-8222-222222222222',
      proxyUrl: '',
      release: () => { released.push(rawUrl) },
    }))
    const runYtDlp = vi.fn(async () => ({
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://manifest.googlevideo.com/234.m3u8?signature=PRIVATE_AUDIO' },
        { format_id: '270', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', tbr: 5421, url: 'https://manifest.googlevideo.com/270.m3u8?signature=PRIVATE_VIDEO' },
      ],
    }))
    const h = harness({ runYtDlp, mediaInput })
    const result = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    expect(result).toMatchObject({ ok: true, stream: { kind: 'hls', quality: '270', url: expect.stringContaining('app://app/buffer/') } })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|audioUrl|googlevideo/)
    expect(h.inputs[0]).toMatchObject({
      url: 'http://127.0.0.1:4321/media/11111111-1111-4111-8111-111111111111',
      audioUrl: 'http://127.0.0.1:4321/media/22222222-2222-4222-8222-222222222222',
      gatewayHls: true,
      fmp4: true,
    })
    expect(mediaInput).toHaveBeenCalledTimes(2)
    await h.reconnect()
    expect(released).toHaveLength(2)
    h.acquisition.dispose()
  })

  it('reuses fresh YouTube metadata on quality switch while re-resolving on reconnect, restart and playback fallback', async () => {
    const h = harness()
    await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    expect(h.runYtDlp).toHaveBeenCalledTimes(1)
    expect(h.runYtDlp).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object))
    // Switching quality within TTL reuses the cached format table without re-running yt-dlp.
    const fastSwitch = await h.acquisition.switchQuality('official', '300')
    expect(fastSwitch).toMatchObject({ ok: true, stream: { quality: '300' } })
    expect(h.inputs.at(-1)?.url).toContain('/low.m3u8')
    expect(h.runYtDlp).toHaveBeenCalledTimes(1)
    // Reconnect and explicit restart always re-run yt-dlp.
    await h.reconnect()
    expect(h.runYtDlp).toHaveBeenCalledTimes(2)
    expect(h.runYtDlp).toHaveBeenNthCalledWith(2, 'https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
    await h.acquisition.restart('official')
    expect(h.runYtDlp).toHaveBeenCalledTimes(3)
    // If cached URLs fail startup (e.g. IP-bound 403 after proxy switch), transparently evict cache and re-run yt-dlp.
    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare()
      h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-403', status: 403, message: 'HTTP 403' } })
      return { url: 'app://app/buffer/failed/index.m3u8' }
    })
    const recovered = await h.acquisition.switchQuality('official', '301')
    expect(recovered).toMatchObject({ ok: true, stream: { quality: '301' } })
    expect(h.runYtDlp).toHaveBeenCalledTimes(4)
  })

  it('invalidates the YouTube quality-switch cache when youtubeProxyUrl changes and reuses it while unchanged', async () => {
    let youtubeProxyUrl = 'http://127.0.0.1:7891'
    const h = harness({
      network: () => ({
        route: async () => ({ kind: 'http', proxyUrl: `${youtubeProxyUrl}/` }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', youtubeProxyUrl },
      }),
    })
    try {
      await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
      expect(h.runYtDlp).toHaveBeenCalledTimes(1)

      // Unchanged platform + youtubeProxyUrl reuses cached format table on switchQuality.
      const sameProxySwitch = await h.acquisition.switchQuality('official', '300')
      expect(sameProxySwitch).toMatchObject({ ok: true, stream: { quality: '300' } })
      expect(h.runYtDlp).toHaveBeenCalledTimes(1)

      // Changing youtubeProxyUrl invalidates the cache and forces a fresh yt-dlp extraction.
      youtubeProxyUrl = 'http://127.0.0.1:7892'
      const changedProxySwitch = await h.acquisition.switchQuality('official', '301')
      expect(changedProxySwitch).toMatchObject({ ok: true, stream: { quality: '301' } })
      expect(h.runYtDlp).toHaveBeenCalledTimes(2)
    } finally {
      h.acquisition.dispose()
    }
  })

  it('uses adaptive=false on non-adaptive YouTube HLS reconnects while preserving adaptive options and reconnect diagnostics', async () => {
    const operations: Array<string | undefined> = []
    const diagnostics = {
      begin: vi.fn((_role: unknown, operation?: string) => {
        operations.push(operation)
        return { record: vi.fn(), finish: vi.fn() }
      }),
    }
    const h = harness({ diagnostics })
    const metadata = await h.runYtDlp()
    metadata.formats.push(
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' } as typeof metadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof metadata.formats[number],
    )
    h.runYtDlp.mockClear()
    h.runYtDlp.mockResolvedValue(metadata)

    const initial = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, false)
    expect(initial).toMatchObject({ ok: true, stream: { quality: '301' } })
    expect(h.runYtDlp).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object), expect.any(Function))

    const reconnected = await h.reconnect()
    expect(reconnected.adaptive).toBeUndefined()
    expect(reconnected.qualityHeight).toBe(1080)
    expect(h.runYtDlp).toHaveBeenNthCalledWith(2, 'https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object), expect.any(Function))
    expect(operations).toEqual([undefined, 'reconnect'])

    // Previously advertised adaptive quality remains selectable via explicit quality switch.
    const upgraded = await h.acquisition.switchQuality('official', '308')
    expect(upgraded).toMatchObject({ ok: true, stream: { quality: '308' } })
    expect(h.inputs.at(-1)?.adaptive).toMatchObject({ height: 1440 })
    expect(h.runYtDlp).toHaveBeenNthCalledWith(3, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object), expect.any(Function))

    // Active adaptive stream still reconnects with adaptive=true.
    const adaptiveReconnect = await h.reconnect()
    expect(adaptiveReconnect.adaptive).toMatchObject({ height: 1440 })
    expect(h.runYtDlp).toHaveBeenNthCalledWith(4, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object), expect.any(Function))

    // After HLS recovery downgrade, even a plain reconnect stays on 1080p HLS with adaptive=false.
    const recovered = await h.reconnect(true)
    expect(recovered.adaptive).toBeUndefined()
    expect(recovered.qualityHeight).toBe(1080)
    expect(h.runYtDlp).toHaveBeenNthCalledWith(5, 'https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object), expect.any(Function))
    const afterDowngrade = await h.reconnect()
    expect(afterDowngrade.adaptive).toBeUndefined()
    expect(afterDowngrade.qualityHeight).toBe(1080)
    expect(h.runYtDlp).toHaveBeenNthCalledWith(6, 'https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object), expect.any(Function))
    expect(operations).toEqual([undefined, 'reconnect', undefined, 'reconnect', 'hls-recovery', 'reconnect'])
  })

  it('keeps an explicitly selected non-adaptive HLS quality on reconnect even when preferAdaptive is true', async () => {
    const h = harness()
    const metadata = await h.runYtDlp()
    metadata.formats.push(
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' } as typeof metadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof metadata.formats[number],
    )
    h.runYtDlp.mockClear()
    h.runYtDlp.mockResolvedValue(metadata)

    await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true)
    const switched = await h.acquisition.switchQuality('official', '300')
    expect(switched).toMatchObject({ ok: true, stream: { quality: '300' } })
    const reconnected = await h.reconnect()
    expect(reconnected.adaptive).toBeUndefined()
    expect(reconnected.url).toContain('/low.m3u8')
    expect(reconnected.qualityHeight).toBe(720)
    expect(h.runYtDlp).toHaveBeenLastCalledWith('https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
  })

  it('preserves >1080p separated non-adaptive YouTube HLS on reconnect while skipping adaptive extraction', async () => {
    const runYtDlp = vi.fn(async () => ({
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/301.m3u8' },
        { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://manifest.googlevideo.com/234.m3u8' },
        { format_id: '620', protocol: 'm3u8_native', ext: 'mp4', height: 1440, fps: 60, vcodec: 'vp09.00.51.08', acodec: 'none', tbr: 9200, url: 'https://manifest.googlevideo.com/620.m3u8' },
      ],
    }))
    const h = harness({ runYtDlp })
    const initial = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true)
    expect(initial).toMatchObject({ ok: true, stream: { quality: '620' } })
    expect(h.inputs[0]).toMatchObject({ qualityHeight: 1440, audioUrl: 'https://manifest.googlevideo.com/234.m3u8' })
    expect(h.inputs[0]?.adaptive).toBeUndefined()
    expect(runYtDlp).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object))

    const reconnected = await h.reconnect()
    expect(reconnected).toMatchObject({ qualityHeight: 1440, url: 'https://manifest.googlevideo.com/620.m3u8', audioUrl: 'https://manifest.googlevideo.com/234.m3u8' })
    expect(reconnected.adaptive).toBeUndefined()
    expect(runYtDlp).toHaveBeenNthCalledWith(2, 'https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
  })

  it('does not commit HLS downgrade when mediaInput registration fails during an adaptive reconnect', async () => {
    const hlsOnlyMetadata = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/live.m3u8' },
      ],
    }
    const adaptiveMetadata = {
      ...hlsOnlyMetadata,
      formats: [
        ...hlsOnlyMetadata.formats,
        { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    const mediaInput = vi.fn(async () => { throw new Error('gateway unavailable') })
    const runYtDlp = vi.fn()
      .mockResolvedValueOnce(adaptiveMetadata)
      .mockResolvedValueOnce(hlsOnlyMetadata)
      .mockResolvedValueOnce(adaptiveMetadata)
    const h = harness({ runYtDlp, mediaInput })

    const initial = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true)
    expect(initial).toMatchObject({ ok: true, stream: { quality: '308' } })
    await expect(h.reconnect()).rejects.toThrow('gateway unavailable')

    // Because BufferManager never received the failed HLS input, next reconnect still requests adaptive=true.
    const retried = await h.reconnect()
    expect(retried.adaptive).toMatchObject({ height: 1440 })
    expect(runYtDlp).toHaveBeenNthCalledWith(3, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object))
  })

  it('keeps an explicit 720p quality cap instead of upgrading to 1080p during HLS recovery downgrade', async () => {
    const h = harness()
    const metadata = await h.runYtDlp()
    metadata.formats.push(
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' } as typeof metadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof metadata.formats[number],
    )
    h.runYtDlp.mockClear()
    h.runYtDlp.mockResolvedValue(metadata)

    const initial = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '720p', false)
    expect(initial).toMatchObject({ ok: true, stream: { quality: '300' } })
    const recovered = await h.reconnect(true)
    expect(recovered.qualityHeight).toBe(720)
    expect(recovered.url).toContain('/low.m3u8')
    expect(h.runYtDlp).toHaveBeenLastCalledWith('https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
  })

  it.each(['https://user:password@8.8.8.8/x.flv'])('accepts user-provided media authentication without exposing it: %s', async (input) => {
    const h = harness()
    const result = await h.acquisition.resolve(input, 'direct', 'official')
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/password|Authorization/)
    expect(h.buffer.start).toHaveBeenCalledOnce()
  })
  it.each(['http://127.0.0.1:8000/x.mp4', 'https://custom.example:8080/x.m3u8', 'http://192.168.1.5:8080/live.flv'])('accepts explicitly selected custom and local media %s', async input => {
    const dns = vi.fn(async () => ['127.0.0.1'])
    const h = harness({ dns })
    expect(await h.acquisition.resolve(input, 'direct', 'official')).toMatchObject({ ok: true })
    expect(h.inputs[0]?.url).toBe(input)
    expect(dns).not.toHaveBeenCalled()
  })

  it('routes direct FLV through ffmpeg and stops the producer for a local fixture', async () => {
    const h = harness()
    expect(await h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'commentary')).toMatchObject({ ok: true, stream: { kind: 'hls' } })
    await h.acquisition.resolve('/test-sources/official.mp4', 'direct', 'commentary')
    expect(h.buffer.stop).toHaveBeenCalledWith('commentary')
    expect(h.buffer.start).toHaveBeenCalledTimes(1)
    expect((await h.acquisition.switchQuality('commentary', '0')).ok).toBe(false)
  })

  it('cancels a slow source resolution when the role is unloaded', async () => {
    const h = harness()
    let complete!: (value: unknown) => void
    h.runYtDlp.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }) as any)
    const operation = h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    await vi.waitFor(() => expect(h.runYtDlp).toHaveBeenCalledTimes(1))
    await h.acquisition.stop('official')
    complete({ is_live: true, formats: [] })
    expect((await operation).ok).toBe(false)
    expect(h.buffer.start).not.toHaveBeenCalled()
  })

  it('waits for the new buffer rather than a replayed ready state from the old producer', async () => {
    const h = harness()
    let started = false
    h.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); started = true
      return { url: 'app://app/buffer/new/index.m3u8' }
    })
    let finished = false
    const operation = h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official').then((value) => { finished = true; return value })
    await vi.waitFor(() => expect(started).toBe(true))
    expect(finished).toBe(false)
    h.emit({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
    expect((await operation).ok).toBe(true)
  })

  it('publishes the first complete video segment before the synchronization buffer is ready', async () => {
    const h = harness()
    h.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare()
      h.emit({ role: 'official', state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
      return { url: 'app://app/buffer/first-segment/index.m3u8' }
    })
    expect(await h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official'))
      .toMatchObject({ ok: true, stream: { url: 'app://app/buffer/first-segment/index.m3u8' } })
  })

  it.each([
    { hasVideo: false, completeSegments: 1, seconds: 2 },
    { hasVideo: true, completeSegments: 0, seconds: 2 },
    { hasVideo: true, completeSegments: 1, seconds: 0 },
  ])('does not publish an incomplete video buffer: %j', async incomplete => {
    const h = harness()
    let started = false
    h.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); started = true
      h.emit({ role: 'official', state: 'buffering', ...incomplete })
      return { url: 'app://app/buffer/partial/index.m3u8' }
    })
    let finished = false
    const operation = h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official').then(value => { finished = true; return value })
    await vi.waitFor(() => expect(started).toBe(true))
    expect(finished).toBe(false)
    h.emit({ role: 'official', state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
    expect((await operation).ok).toBe(true)
  })

  it('requires a 4-second startup buffer cushion for YouTube HLS and Twitch before releasing playback', async () => {
    const h = harness()
    let started = false
    h.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); started = true
      h.emit({ role: 'official', state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
      return { url: 'app://app/buffer/youtube-hls/index.m3u8' }
    })
    let finished = false
    const operation = h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official').then(value => { finished = true; return value })
    await vi.waitFor(() => expect(started).toBe(true))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(finished).toBe(false)
    h.emit({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 2, seconds: 4 })
    expect((await operation).ok).toBe(true)

    let twitchStarted = false
    const twitchFetch = vi.fn(async (input: string | URL | Request) => String(input) === 'https://gql.twitch.tv/gql'
      ? Response.json({ data: { streamPlaybackAccessToken: { value: 'PRIVATE', signature: 'PRIVATE' } } })
      : new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60\nhttps://video.ttvnw.net/live.m3u8'))
    const twitch = harness({ fetchImpl: twitchFetch })
    twitch.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); twitchStarted = true
      twitch.emit({ role: 'official', state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
      return { url: 'app://app/buffer/twitch/index.m3u8' }
    })
    let twitchFinished = false
    const twitchOp = twitch.acquisition.resolve('twitch.tv/pgl', 'twitch', 'official').then(value => { twitchFinished = true; return value })
    await vi.waitFor(() => expect(twitchStarted).toBe(true))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(twitchFinished).toBe(false)
    twitch.emit({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 2, seconds: 4 })
    expect((await twitchOp).ok).toBe(true)
    h.acquisition.dispose()
    twitch.acquisition.dispose()
  })

  it('requires a 6-second startup buffer cushion for YouTube adaptive and preserves fast cancellation while buffering', async () => {
    const h = harness()
    const metadata = await h.runYtDlp()
    metadata.formats.push(
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' } as typeof metadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof metadata.formats[number],
    )
    h.runYtDlp.mockResolvedValue(metadata)
    let started = false
    h.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); started = true
      return { url: 'app://app/buffer/youtube-adaptive/index.m3u8' }
    })
    let finished = false
    const operation = h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true).then(value => { finished = true; return value })
    await vi.waitFor(() => expect(started).toBe(true))
    for (const seconds of [2, 4]) {
      h.emit({ role: 'official', state: seconds >= 4 ? 'ready' : 'buffering', hasVideo: true, completeSegments: seconds / 2, seconds })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(finished).toBe(false)
    }
    h.emit({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 3, seconds: 6 })
    expect((await operation).ok).toBe(true)

    // 4K (2160p) adaptive requires an 8-second startup buffer cushion.
    const uhd = harness()
    const uhdMetadata = await uhd.runYtDlp()
    uhdMetadata.formats.push(
      { format_id: '315', protocol: 'https', height: 2160, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=315' } as typeof uhdMetadata.formats[number],
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' } as typeof uhdMetadata.formats[number],
    )
    uhd.runYtDlp.mockResolvedValue(uhdMetadata)
    let uhdStarted = false
    uhd.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); uhdStarted = true
      return { url: 'app://app/buffer/youtube-4k/index.m3u8' }
    })
    let uhdFinished = false
    const uhdOp = uhd.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true).then(value => { uhdFinished = true; return value })
    await vi.waitFor(() => expect(uhdStarted).toBe(true))
    for (const seconds of [2, 4, 6]) {
      uhd.emit({ role: 'official', state: seconds >= 4 ? 'ready' : 'buffering', hasVideo: true, completeSegments: seconds / 2, seconds })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(uhdFinished).toBe(false)
    }
    uhd.emit({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 4, seconds: 8 })
    expect((await uhdOp).ok).toBe(true)
    uhd.acquisition.dispose()

    // Custom proxy direct stream waits for 4s cushion and cancels immediately on stop().
    let customStarted = false
    const custom = harness({
      network: () => ({
        route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://127.0.0.1:7890' },
      }),
    })
    custom.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare(); customStarted = true
      custom.emit({ role: 'official', state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
      return { url: 'app://app/buffer/custom/index.m3u8' }
    })
    let customFinished = false
    const pending = custom.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official').then(value => { customFinished = true; return value })
    await vi.waitFor(() => expect(customStarted).toBe(true))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(customFinished).toBe(false)
    await custom.acquisition.stop('official')
    expect((await pending).ok).toBe(false)
    expect(custom.buffer.stop).toHaveBeenCalledWith('official')
    h.acquisition.dispose()
    custom.acquisition.dispose()
  })

  it.each([true, false])('allows a previously offered adaptive option after automatic fallback, provider recovered=%s', async recovered => {
    const h = harness()
    const hls = await h.runYtDlp()
    const metadata = { ...hls, formats: [...hls.formats,
      { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' },
      { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
    ] }
    h.runYtDlp.mockResolvedValue(metadata)
    await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', undefined, true)
    h.runYtDlp.mockResolvedValue(hls)
    await h.reconnect(true)
    if (recovered) h.runYtDlp.mockResolvedValue(metadata)
    const retried = await h.acquisition.switchQuality('official', '308')
    expect(retried).toMatchObject({ ok: true, stream: { quality: recovered ? '308' : '301',
      qualities: expect.arrayContaining([expect.objectContaining({ id: '308', adaptive: true })]) } })
    expect(Boolean(h.inputs.at(-1)?.adaptive)).toBe(recovered)
    if (!recovered) expect(h.runYtDlp).toHaveBeenLastCalledWith('https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))
    expect((await h.acquisition.switchQuality('official', 'unoffered-id')).ok).toBe(false)
    expect(JSON.stringify(retried)).not.toMatch(/videoUrl|audioUrl|googlevideo/)
  })

  it('keeps the previous producer reconnectable when a replacement fails resolution', async () => {
    const h = harness()
    await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    h.runYtDlp.mockRejectedValueOnce(new Error('upstream failed')).mockRejectedValueOnce(new Error('upstream failed'))
    expect((await h.acquisition.resolve('https://www.youtube.com/watch?v=klmnopqrstu', 'youtube', 'official')).ok).toBe(false)
    expect((await h.reconnect()).url).toContain('/live.m3u8')
  })

  it('validates login, quality and role arguments at the same main IPC boundary', async () => {
    const h = harness()
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
    for (const [method, args] of [
      ['login', { platform: 'youtube', Cookie: 'PRIVATE' }], ['logout', { platform: '../../x' }],
      ['loginStatus', {}], ['switchQuality', { role: 'other', quality: '0' }],
      ['stopBuffer', { role: 'all' }], ['resolve', { input: 'x', role: '../official' }],
    ]) expect(await service.invoke(method, args)).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(h.logins.login).not.toHaveBeenCalled()
    service.dispose()
  })

  it('keeps existing safety and unsupported-input IPC contracts without requiring installed tools', async () => {
    const h = harness()
    const ensureTools = vi.fn(async () => { throw new Error('Tools must not be looked up') })
    const acquisition = new Acquisition({ buffer: h.buffer, logins: h.logins, runYtDlp: h.runYtDlp,
      proxy: h.proxy, dns: async () => ['8.8.8.8'], ensureTools })
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition })
    expect(await service.invoke('resolve', { input: 'not-a-stream-at-all' })).toMatchObject({ ok: true, value: { ok: false, failure: { code: 'unsupported-url' } } })
    expect(await service.invoke('resolve', { input: 'file:///private/video.mp4', platform: 'direct' })).toMatchObject({ ok: true, value: { ok: false, failure: { code: 'unsupported-url' } } })
    expect(ensureTools).not.toHaveBeenCalled()
    service.dispose()
  })
})


describe('domestic acquisition credential boundaries', () => {
  const biliPayload = { code: 0, data: { live_status: 1, playurl_info: { playurl: { stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [
    { codec_name: 'avc', current_qn: 150, accept_qn: [150], base_url: '/live.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
  ] }] }] } } } }
  const huyaPage = () => readFileSync(new URL('../server/platforms/fixtures/huya-live.html', import.meta.url), 'utf8')
  const entryUrl = (platform: 'bilibili' | 'huya') => platform === 'bilibili'
    ? 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=123456&protocol=0%2C1&format=0%2C1%2C2&codec=0%2C1&qn=150&platform=web&ptype=8'
    : 'https://www.huya.com/123456'

  it.each(['bilibili', 'huya'] as const)('passes %s credentials only to exact metadata URLs and refreshes them on reconnect', async platform => {
    const requests: Array<{ url: string; cookie: string | null }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      requests.push({ url, cookie: new Headers(init?.headers).get('Cookie') })
      if (url === 'https://wup.huya.com/') return new Response(new Uint8Array([0, 1, 2]))
      return platform === 'bilibili' ? Response.json(biliPayload) : new Response(huyaPage())
    })
    const mediaInput = vi.fn(async () => ({ url: 'http://127.0.0.1:4321/media/fixture', proxyUrl: '' }))
    const h = harness({ fetchImpl, mediaInput })
    h.logins.cookieHeader.mockResolvedValueOnce('fixture_session=first-ticket').mockResolvedValueOnce('fixture_session=second-ticket')
    const result = await h.acquisition.resolve('123456', platform, 'official', platform === 'bilibili' ? '150' : undefined)
    expect(result.ok).toBe(true)
    expect(h.logins.cookieHeader).toHaveBeenCalledExactlyOnceWith(platform, entryUrl(platform))
    expect(requests[0]).toEqual({ url: entryUrl(platform), cookie: 'fixture_session=first-ticket' })
    expect(JSON.stringify(result)).not.toMatch(/fixture_session|first-ticket|Cookie|SESSDATA|udb_biztoken/)
    expect(JSON.stringify(mediaInput.mock.calls)).not.toMatch(/fixture_session|first-ticket|Cookie/)
    expect(h.inputs[0]!.headers).toBeUndefined()
    await h.reconnect()
    expect(h.logins.cookieHeader).toHaveBeenNthCalledWith(2, platform, entryUrl(platform))
    expect(requests.filter(item => item.url === entryUrl(platform)).map(item => item.cookie)).toEqual(['fixture_session=first-ticket', 'fixture_session=second-ticket'])
    expect(requests.filter(item => item.url === 'https://wup.huya.com/').every(item => item.cookie === null)).toBe(true)
    expect(requests.every(item => item.url === entryUrl(platform) || item.url === 'https://wup.huya.com/')).toBe(true)
    expect(JSON.stringify(mediaInput.mock.calls)).not.toMatch(/fixture_session|first-ticket|second-ticket|Cookie/)
    expect(h.runYtDlp).not.toHaveBeenCalled()
    h.acquisition.dispose()
  })

  it('uses HEVC on selection and reconnection, then restores it when an advertised 4K stream is refused', async () => {
    const roomPage = huyaPage().replace('"vMultiStreamInfo": [', '"vMultiStreamInfo": ['
      + '{"iBitRate":20000,"iCodecType":1,"sDisplayName":"4K"},'
      + '{"iBitRate":14100,"iCodecType":1,"sDisplayName":"2K HDR","iHEVCBitRate":14200},')
    const fetchImpl = async (input: string | URL | Request) => String(input) === 'https://wup.huya.com/'
      ? new Response(new Uint8Array([0, 1, 2])) : new Response(roomPage)
    const h = harness({ fetchImpl })
    expect(await h.acquisition.resolve('123456', 'huya', 'official')).toMatchObject({ ok: true, stream: { quality: '0' } })
    expect(h.inputs.at(-1)?.videoCodec).toBeUndefined()
    expect(await h.acquisition.switchQuality('official', '14100')).toMatchObject({ ok: true, stream: { quality: '14100' } })
    expect(h.inputs.at(-1)).toMatchObject({ videoCodec: 'hevc' })
    expect(new URL(h.inputs.at(-1)!.url).searchParams.get('ratio')).toBe('14200')
    expect(await h.reconnect()).toMatchObject({ videoCodec: 'hevc' })

    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      expect(new URL((await prepare()).url).searchParams.get('ratio')).toBe('20000')
      h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-403', status: 403, message: 'Forbidden' } })
      return { url: 'app://app/buffer/session/official/rejected/index.m3u8' }
    })
    const recovered = await h.acquisition.switchQuality('official', '20000')
    expect(recovered).toMatchObject({ ok: true, stream: { quality: '14100', notes: [expect.stringContaining('请在官网确认该画质的观看权限')] } })
    expect(h.acquisition.describe('official')).toMatchObject({ quality: '14100' })
    expect(h.inputs.at(-1)).toMatchObject({ videoCodec: 'hevc' })
    expect(await h.acquisition.switchQuality('official', '4000')).toMatchObject({ ok: true, stream: { quality: '4000' } })
    expect(h.inputs.at(-1)?.videoCodec).toBeUndefined()
    h.acquisition.dispose()
  })

  it('automatically downgrades Huya initial load on media 401/403 while skipping 4K/VIP tiers and pinning reconnects', async () => {
    const roomPage = huyaPage().replace('"vMultiStreamInfo": [', '"vMultiStreamInfo": ['
      + '{"iBitRate":20000,"iCodecType":0,"sDisplayName":"4K"},'
      + '{"iBitRate":16000,"iCodecType":0,"sDisplayName":"蓝光16M(VIP)"},'
      + '{"iBitRate":10000,"iCodecType":0,"sDisplayName":"蓝光10M"},')
    const fetchImpl = async (input: string | URL | Request) => String(input) === 'https://wup.huya.com/'
      ? new Response(new Uint8Array([0, 1, 2])) : new Response(roomPage)
    const h = harness({ fetchImpl })
    const attemptedRatios: Array<string | null> = []
    h.buffer.start.mockImplementation(async (role, prepare) => {
      const input = await prepare()
      h.inputs.push(input)
      expect(input.preSegmentAuthLimit).toBe(2)
      const ratio = new URL(input.url).searchParams.get('ratio')
      attemptedRatios.push(ratio)
      if (ratio === '10000') {
        h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-403', status: 403, source: 'media', message: '服务器返回 HTTP 403' } })
      } else if (ratio === null) {
        h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-401', status: 401, source: 'media', message: '服务器返回 HTTP 401' } })
      } else {
        h.emit({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
      }
      return { url: `app://app/buffer/session/${role}/${ratio ?? '0'}/index.m3u8` }
    })

    const resolved = await h.acquisition.resolve('123456', 'huya', 'official')
    expect(attemptedRatios).toEqual(['10000', null, '8000'])
    expect(resolved).toMatchObject({
      ok: true,
      stream: {
        quality: '8000',
        notes: ['虎牙拒绝播放 蓝光10M，已自动切换为 蓝光 8M。请在官网确认该画质的观看权限'],
      },
    })
    const reconnectInput = await h.buffer.start.mock.calls.at(-1)![1]()
    expect(new URL(reconnectInput.url).searchParams.get('ratio')).toBe('8000')
    h.acquisition.dispose()
  })

  it('rotates Huya backup CDN on first-CDN 403 without downgrading, and downgrades only after all same-tier CDNs return 403', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-cdn-'))
    const roomPage = huyaPage().replace('"vMultiStreamInfo": [', '"vMultiStreamInfo": [{"iBitRate":20000,"iCodecType":0,"sDisplayName":"4K"},')
    const fetchImpl = async (input: string | URL | Request) => String(input) === 'https://wup.huya.com/'
      ? new Response(new Uint8Array([0, 1, 2])) : new Response(roomPage)
    const spawned: Array<{ host: string; ratio: string | null }> = []
    let mode: 'backup-ok' | 'all-4k-403' = 'backup-ok'
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        stderr: new PassThrough(),
        stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const parsed = new URL(args[args.indexOf('-i') + 1]!)
      spawned.push({ host: parsed.hostname, ratio: parsed.searchParams.get('ratio') })
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        const deny = (mode === 'backup-ok' && parsed.hostname === 'high.flv.huya.com')
          || (mode === 'all-4k-403' && parsed.searchParams.get('ratio') === '20000')
        if (deny) {
          child.stderr.write('HTTP error 403 Forbidden')
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20, 40], maxReconnects: 4, deleteGraceMs: 0,
    })
    const h = harness({ fetchImpl, buffer: manager })
    try {
      // 1. Primary CDN (high) returns 403, backup CDN (low) succeeds -> keeps 原画 (0) with NO downgrade!
      const rotated = await h.acquisition.resolve('123456', 'huya', 'official')
      expect(rotated).toMatchObject({ ok: true, stream: { quality: '0', notes: [] } })
      expect(spawned).toEqual([
        { host: 'high.flv.huya.com', ratio: null },
        { host: 'low.flv.huya.com', ratio: null },
      ])

      // 2. Explicit 4K where BOTH CDNs return 403 -> rotates both CDNs, then downgrades to 原画 (0).
      spawned.length = 0
      mode = 'all-4k-403'
      await h.acquisition.stop('official')
      const downgraded = await h.acquisition.resolve('123456', 'huya', 'official', '20000')
      expect(downgraded).toMatchObject({
        ok: true,
        stream: { quality: '0', notes: ['虎牙拒绝播放 4K，已自动切换为 原画。请在官网确认该画质的观看权限'] },
      })
      expect(spawned).toEqual([
        { host: 'high.flv.huya.com', ratio: '20000' },
        { host: 'low.flv.huya.com', ratio: '20000' },
        { host: 'high.flv.huya.com', ratio: null },
      ])
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('distinguishes Huya room-page WAF 403 from media CDN 403 and preserves active healthy buffer untouched', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-waf-'))
    const roomPage = huyaPage().replace('"vMultiStreamInfo": [', '"vMultiStreamInfo": [{"iBitRate":20000,"iCodecType":0,"sDisplayName":"4K"},')
    let waf403 = false
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === 'https://wup.huya.com/') return new Response(new Uint8Array([0, 1, 2]))
      if (waf403) return new Response('WAF Forbidden', { status: 403 })
      return new Response(roomPage)
    })
    const mediaSignals: AbortSignal[] = []
    let mediaSeq = 0
    const mediaInput = vi.fn(async (_rawUrl: string, _headers: Record<string, string> | undefined, network: { signal?: AbortSignal }) => {
      if (network.signal) mediaSignals.push(network.signal)
      return { url: `http://127.0.0.1:4321/media/11111111-1111-4111-8111-${String(++mediaSeq).padStart(12, '0')}`, proxyUrl: '' }
    })
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4243, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20], maxReconnects: 1, deleteGraceMs: 0,
    })
    const h = harness({ fetchImpl, mediaInput, buffer: manager, network: () => ({ route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }) })
    try {
      const initial = await h.acquisition.resolve('123456', 'huya', 'official')
      expect(initial).toMatchObject({ ok: true, stream: { quality: '0' } })
      const liveUrl = initial.ok ? initial.stream.url : ''
      const initialSignal = mediaSignals[0]!
      expect(initialSignal.aborted).toBe(false)

      // Room page returns WAF 403 during manual switch to 4K -> must NOT rebuild active buffer or claim 4K permission refusal!
      waf403 = true
      const switched = await h.acquisition.switchQuality('official', '20000')
      expect(switched).toMatchObject({ ok: false, failure: { stage: 'http', status: 403, source: 'page' } })
      expect(JSON.stringify(switched)).not.toContain('观看权限')
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(initialSignal.aborted).toBe(false)
      expect(h.acquisition.describe('official')).toMatchObject({ url: liveUrl, quality: '0' })
      expect((await manager.handle(new Request(liveUrl))).status).toBe(200)
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('pins resolved Huya auto quality across pre-segment CDN rotation and enforces unified budget + disappeared-tier pruning on manual switch', async () => {
    // 1. Pre-segment reconnect pins the initially resolved quality ID (8000) instead of drifting when room menu reorders.
    let pageCall = 0
    const orderedFirst = huyaPage().replace('"vMultiStreamInfo": [', '"vMultiStreamInfo": [{"iBitRate":8000,"iCodecType":0,"sDisplayName":"蓝光 8M"},{"iBitRate":4000,"iCodecType":0,"sDisplayName":"超清 4M"}], "unused": [')
    const reorderedSecond = huyaPage().replace('"vMultiStreamInfo": [', '"vMultiStreamInfo": [{"iBitRate":4000,"iCodecType":0,"sDisplayName":"超清 4M"},{"iBitRate":8000,"iCodecType":0,"sDisplayName":"蓝光 8M"}], "unused": [')
    const hPin = harness({
      fetchImpl: async (input: string | URL | Request) => {
        if (String(input) === 'https://wup.huya.com/') return new Response(new Uint8Array([0, 1, 2]))
        return new Response(++pageCall === 1 ? orderedFirst : reorderedSecond)
      },
    })
    let secondRatio: string | null = null
    hPin.buffer.start.mockImplementationOnce(async (role, prepare) => {
      const firstInput = await prepare()
      expect(new URL(firstInput.url).searchParams.get('ratio')).toBe('8000')
      const reconnectInput = await prepare()
      secondRatio = new URL(reconnectInput.url).searchParams.get('ratio')
      hPin.emit({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
      return { url: 'app://app/buffer/session/official/pinned/index.m3u8' }
    })
    expect(await hPin.acquisition.resolve('123456', 'huya', 'official')).toMatchObject({ ok: true, stream: { quality: '8000' } })
    expect(secondRatio).toBe('8000')
    hPin.acquisition.dispose()

    // 2. 60-tier stale menu where target gets media 403 and all other tiers vanished from the room page:
    // unified budget + single-shot pruning stops in 1 page query (never 60 queries!).
    const manyTiers = Array.from({ length: 60 }, (_, idx) => ({
      iBitRate: (60 - idx) * 100,
      iCodecType: 0,
      sDisplayName: `蓝光${60 - idx}`,
    }))
    const initialMenuPage = huyaPage().replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify(manyTiers)}`)
    const shrunkMenuPage = huyaPage().replace(/"vMultiStreamInfo": \[[^\]]*\]/, '"vMultiStreamInfo": [{"iBitRate":99999,"iCodecType":0,"sDisplayName":"4K"}]')
    let shrunk = false
    let pageQueries = 0
    const hBudget = harness({
      fetchImpl: async (input: string | URL | Request) => {
        if (String(input) === 'https://wup.huya.com/') return new Response(new Uint8Array([0, 1, 2]))
        pageQueries++
        return new Response(shrunk ? shrunkMenuPage : initialMenuPage)
      },
    })
    expect(await hBudget.acquisition.resolve('123456', 'huya', 'official', '6000')).toMatchObject({ ok: true, stream: { quality: '6000' } })
    pageQueries = 0
    hBudget.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare()
      shrunk = true
      hBudget.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-403', status: 403, source: 'media', message: 'Forbidden' } })
      return { url: 'app://app/buffer/session/official/refused/index.m3u8' }
    })
    const failedSwitch = await hBudget.acquisition.switchQuality('official', '5900')
    expect(failedSwitch.ok).toBe(false)
    // 1 query for 5900 + 1 query for restoring 6000 (returns shrunk availableQualities, pruning all 58 vanished tiers!) = 2 total!
    expect(pageQueries).toBeLessThanOrEqual(2)
    hBudget.acquisition.dispose()
  })

  it('prevents orphan buffers and preserves active stream on concurrent overlapping switchQuality (real staged BufferManager and mock buffer)', async () => {
    // Part A: Real staged BufferManager — request A starts staging 10000, request B arrives and fails resolve:
    // active 250 stays live (describe() !== null, initial media signal NOT aborted) AND candidate A's child is killed!
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-concurrent-sw-'))
    let mode: 'avc-250' | 'hevc-10000' | 'api-error' = 'avc-250'
    const fetchImpl = vi.fn(async () => {
      if (mode === 'api-error') return Response.json({ code: -352, message: 'risk control' })
      if (mode === 'hevc-10000') {
        return Response.json({ code: 0, data: { live_status: 1, room_id: 123456, playurl_info: { playurl: {
          g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 10000, desc: '原画' }],
          stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [
            { codec_name: 'hevc', current_qn: 10000, accept_qn: [250, 10000], base_url: '/hevc.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
          ] }] }],
        } } } })
      }
      return Response.json({ code: 0, data: { live_status: 1, room_id: 123456, playurl_info: { playurl: {
        g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 10000, desc: '原画' }],
        stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [
          { codec_name: 'avc', current_qn: 250, accept_qn: [250, 10000], base_url: '/avc.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
        ] }] }],
      } } } })
    })
    const mediaSignals: AbortSignal[] = []
    let mediaSeq = 0
    const mediaInput = vi.fn(async (_rawUrl: string, _headers: Record<string, string> | undefined, network: { signal?: AbortSignal }) => {
      if (network.signal) mediaSignals.push(network.signal)
      return { url: `http://127.0.0.1:4321/media/11111111-1111-4111-8111-${String(++mediaSeq).padStart(12, '0')}`, proxyUrl: '' }
    })
    const children: Array<BufferChild & { kill: ReturnType<typeof vi.fn> }> = []
    let stagedChildSpawned!: () => void
    const waitStagedChild = new Promise<void>(resolve => { stagedChildSpawned = resolve })
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 5000 + children.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn> }
      children.push(child)
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      if (children.length === 1) {
        setImmediate(async () => {
          const segment = `segment_${run}_000000000.ts`
          await writeFile(path.join(directory, segment), 'video-bytes')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
        })
      } else {
        // Candidate A stalls waiting for segments until superseded by Request B.
        stagedChildSpawned()
      }
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20], maxReconnects: 1, deleteGraceMs: 0,
    })
    const h = harness({ fetchImpl, mediaInput, buffer: manager, network: () => ({ route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }) })
    try {
      const initial = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(initial).toMatchObject({ ok: true, stream: { quality: '250' } })
      const liveUrl = initial.ok ? initial.stream.url : ''
      const initialSignal = mediaSignals[0]!

      mode = 'hevc-10000'
      const reqA = h.acquisition.switchQuality('official', '10000')
      await waitStagedChild
      expect(children).toHaveLength(2)
      const candASignal = mediaSignals[1]!
      expect(initialSignal.aborted).toBe(false)
      expect(h.acquisition.describe('official')).toMatchObject({ url: liveUrl, quality: '250' })

      // Request B arrives while A is staging and fails resolve -> A is cancelled & killed, active 250 stays live!
      mode = 'api-error'
      const reqB = h.acquisition.switchQuality('official', '10000')
      const [resA, resB] = await Promise.all([reqA, reqB])
      expect(resA.ok).toBe(false)
      expect(resB).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
      expect(candASignal.aborted).toBe(true)
      expect(children[1]!.kill).toHaveBeenCalled()
      expect(initialSignal.aborted).toBe(false)
      expect(children[0]!.kill).not.toHaveBeenCalled()
      expect(h.acquisition.describe('official')).toMatchObject({ url: liveUrl, quality: '250' })
      expect((await manager.handle(new Request(liveUrl))).status).toBe(200)
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }

    // Part B: Mock buffer without stage() — overlapping switch where A started buffer.start() and B fails resolve
    // must still stop A's uncommitted buffer (zero orphan!).
    mode = 'avc-250'
    const hMock = harness({ fetchImpl })
    expect(await hMock.acquisition.resolve('123456', 'bilibili', 'official', '250')).toMatchObject({ ok: true })
    hMock.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare()
      return { url: 'app://app/buffer/session/official/cand-a/index.m3u8' }
    })
    mode = 'hevc-10000'
    const mockReqA = hMock.acquisition.switchQuality('official', '10000')
    await vi.waitFor(() => expect(hMock.buffer.start).toHaveBeenCalledTimes(2))
    mode = 'api-error'
    const mockReqB = hMock.acquisition.switchQuality('official', '10000')
    const [mA, mB] = await Promise.all([mockReqA, mockReqB])
    expect(mA.ok).toBe(false)
    expect(mB.ok).toBe(false)
    expect(hMock.buffer.stop).toHaveBeenCalledWith('official')
    hMock.acquisition.dispose()
  })

  it('synchronizes reconnect quality/codec to publicStreams, handles Bilibili E-AC-3/FLV codec fallback, and reports accurate restore vs downgrade notices', async () => {
    let mode: 'avc-250' | 'hevc-400' | 'dolby-flv' | 'aac-30000' | 'bili-150' = 'avc-250'
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (mode === 'dolby-flv' && url.searchParams.get('dolby') === '5') {
        return Response.json({ code: 0, data: { live_status: 1, room_id: 123456, playurl_info: { playurl: {
          g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 30000, desc: '杜比' }],
          stream: [{ protocol_name: 'http_stream', format: [{ format_name: 'flv', codec: [
            { codec_name: 'hevc', current_qn: 30000, accept_qn: [250, 30000], dolby_type: 1, base_url: '/dolby.flv', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
          ] }] }],
        } } } })
      }
      if (mode === 'dolby-flv' || mode === 'aac-30000') {
        return Response.json({ code: 0, data: { live_status: 1, room_id: 123456, playurl_info: { playurl: {
          g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 30000, desc: '杜比' }],
          stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [
            { codec_name: 'hevc', current_qn: 30000, accept_qn: [250, 30000], dolby_type: 0, base_url: '/aac-30000.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
          ] }] }],
        } } } })
      }
      if (mode === 'hevc-400') {
        return Response.json({ code: 0, data: { live_status: 1, room_id: 123456, playurl_info: { playurl: {
          g_qn_desc: [{ qn: 150, desc: '高清' }, { qn: 250, desc: '超清' }, { qn: 400, desc: '蓝光' }, { qn: 10000, desc: '原画' }],
          stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [
            { codec_name: 'hevc', current_qn: 400, accept_qn: [150, 250, 400, 10000], base_url: '/hevc400.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
          ] }] }],
        } } } })
      }
      const qn = mode === 'bili-150' ? 150 : 250
      return Response.json({ code: 0, data: { live_status: 1, room_id: 123456, playurl_info: { playurl: {
        g_qn_desc: [{ qn: 150, desc: '高清' }, { qn: 250, desc: '超清' }, { qn: 400, desc: '蓝光' }, { qn: 10000, desc: '原画' }],
        stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [
          { codec_name: 'avc', current_qn: qn, accept_qn: [150, 250, 400, 10000], base_url: `/avc${qn}.m3u8`, url_info: [{ host: 'https://fixture.bilivideo.com' }] },
        ] }] }],
      } } } })
    })
    const h = harness({ fetchImpl })
    // 1. Reconnect changes stream from 250/avc to 400/hevc: describe() stays 250 until first segment publishes,
    // then syncs to 400/hevc so subsequent no-op reflects 400/hevc!
    const initialRes = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
    expect(initialRes).toMatchObject({ ok: true, stream: { quality: '250' } })
    mode = 'hevc-400'
    const reconnectedInput = await h.reconnect()
    expect(h.acquisition.describe('official')).toMatchObject({ quality: '250' })
    reconnectedInput.onRunPublished?.({
      url: initialRes.ok ? initialRes.stream.url : '',
      generation: 'generation',
      containerRotated: false,
    })
    expect(h.acquisition.describe('official')).toMatchObject({ quality: '400', videoCodec: 'hevc' })
    const noop = await h.acquisition.switchQuality('official', '10000')
    expect(noop).toMatchObject({ ok: true, stream: { quality: '400', videoCodec: 'hevc' } })
    expect(h.buffer.start).toHaveBeenCalledTimes(1)

    // 2. When Bilibili switch fails CDN playback and restoring previous tier (400) actually lands on 150,
    // notice must say 已自动切换为 高清, NEVER 已恢复原清晰度!
    mode = 'avc-250'
    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare()
      mode = 'bili-150'
      h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-403', status: 403, source: 'media', message: 'Forbidden' } })
      return { url: 'app://app/buffer/session/official/failed/index.m3u8' }
    })
    const restoredDifferent = await h.acquisition.switchQuality('official', '250')
    expect(restoredDifferent).toMatchObject({
      ok: true,
      stream: { quality: '150', notes: expect.arrayContaining([expect.stringContaining('已自动切换为 高清')]) },
    })
    expect(JSON.stringify(restoredDifferent)).not.toContain('已恢复原清晰度')

    // 3. Bilibili dolby=5 E-AC-3 FLV remux failure automatically retries same tier without dolby=5 and succeeds!
    await h.acquisition.stop('official')
    mode = 'dolby-flv'
    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      const input = await prepare()
      expect(input).toMatchObject({ audioCodec: 'eac3', inputContainer: 'flv' })
      h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'playback-not-ready', code: 'media-codec-unsupported', message: '当前媒体编码不受支持' } })
      return { url: 'app://app/buffer/session/official/dolby-fail/index.m3u8' }
    })
    const recoveredDolby = await h.acquisition.resolve('123456', 'bilibili', 'official', '30000')
    expect(recoveredDolby).toMatchObject({ ok: true, stream: { quality: '30000', videoCodec: 'hevc' } })
    expect(h.inputs.at(-1)?.audioCodec).toBeUndefined()
    expect(h.inputs.at(-1)?.inputContainer).toBe('fmp4')
    h.acquisition.dispose()
  })

  it('bounds Huya all-403 initial load to at most 6 distinct tiers and releases the buffer cleanly', async () => {
    const nineTiers = Array.from({ length: 9 }, (_, i) => ({
      iBitRate: (9 - i) * 1000,
      iCodecType: 0,
      sDisplayName: `蓝光${9 - i}M`,
    }))
    const roomPage = huyaPage().replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify(nineTiers)}`)
    const fetchImpl = async (input: string | URL | Request) => String(input) === 'https://wup.huya.com/'
      ? new Response(new Uint8Array([0, 1, 2])) : new Response(roomPage)
    const h = harness({ fetchImpl })
    const attempted: Array<string | null> = []
    h.buffer.start.mockImplementation(async (role, prepare) => {
      const input = await prepare()
      attempted.push(new URL(input.url).searchParams.get('ratio'))
      h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'http', code: 'http-403', status: 403, source: 'media', message: 'Forbidden' } })
      return { url: 'app://app/buffer/session/official/denied/index.m3u8' }
    })
    const result = await h.acquisition.resolve('123456', 'huya', 'official')
    expect(result).toMatchObject({ ok: false, failure: { stage: 'http', status: 403, source: 'media' } })
    expect(attempted).toHaveLength(6)
    expect(new Set(attempted).size).toBe(6)
    expect(h.acquisition.describe('official')).toBeNull()
    expect(h.buffer.stop).toHaveBeenCalledWith('official')
    h.acquisition.dispose()
  })

  it('never lets an overlapping stale switchQuality commit or concurrent stop() kill a newer active stream', async () => {
    // Scenario 1: A is playing, B is suspended inside staged.commit(), C arrives and commits cleanly ->
    // B must NOT release C's activeSlot or call global buffer.stop(role)!
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-abc-overlap-'))
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4301, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const realManager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20], maxReconnects: 1, deleteGraceMs: 0,
    })
    let releaseBReady!: () => void
    let bStageEntered!: () => void
    const bStageEnteredPromise = new Promise<void>(resolve => { bStageEntered = resolve })
    let stageCall = 0
    const wrappedBuffer = {
      start: realManager.start.bind(realManager),
      stop: vi.fn(realManager.stop.bind(realManager)),
      stopGeneration: vi.fn(realManager.stopGeneration.bind(realManager)),
      stateOf: realManager.stateOf.bind(realManager),
      subscribe: realManager.subscribe.bind(realManager),
      stage: async (
        role: Parameters<BufferManager['stage']>[0],
        resolve: Parameters<BufferManager['stage']>[1],
        onState?: Parameters<BufferManager['stage']>[2],
        options?: Parameters<BufferManager['stage']>[3],
      ) => {
        const idx = ++stageCall
        const staged = await realManager.stage(role, resolve, onState, options)
        if (idx === 1) {
          bStageEntered()
          await new Promise<void>(r => { releaseBReady = r })
        }
        return staged
      },
    }
    const fetchImpl = async (input: string | URL | Request) => {
      const qn = Number(new URL(String(input)).searchParams.get('qn') ?? '250')
      return Response.json({
        code: 0,
        data: {
          live_status: 1,
          playurl_info: {
            playurl: {
              g_qn_desc: [{ qn: 10000, desc: '原画' }, { qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }],
              stream: [{
                protocol_name: 'http_hls',
                format: [{
                  format_name: 'ts',
                  codec: [{
                    codec_name: 'avc', current_qn: qn, accept_qn: [250, 400, 10000],
                    base_url: `/q-${qn}.m3u8`, url_info: [{ host: 'https://cdn.bilivideo.com' }],
                  }],
                }],
              }],
            },
          },
        },
      })
    }
    const h = harness({ fetchImpl, buffer: wrappedBuffer })
    try {
      const a = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(a).toMatchObject({ ok: true, stream: { quality: '250' } })
      const bPromise = h.acquisition.switchQuality('official', '400')
      await bStageEnteredPromise
      // While B is suspended in stage(), C starts and synchronously commits 10000!
      const cPromise = h.acquisition.switchQuality('official', '10000')
      const cRes = await cPromise
      expect(cRes).toMatchObject({ ok: true, stream: { quality: '10000' } })
      releaseBReady()
      const bRes = await bPromise
      expect(bRes.ok).toBe(false)
      // C MUST stay alive, described, and servable (200)!
      const liveC = h.acquisition.describe('official')
      expect(liveC).toMatchObject({ quality: '10000', url: cRes.ok ? cRes.stream.url : '' })
      expect((await realManager.handle(new Request(liveC!.url))).status).toBe(200)
      expect(wrappedBuffer.stop).not.toHaveBeenCalled()

      // Scenario 2: Concurrent stop() awaiting candidate discard while a new resolve() starts & succeeds.
      let releaseDiscard!: () => void
      let discardEntered!: () => void
      const discardEnteredPromise = new Promise<void>(resolve => { discardEntered = resolve })
      let holdNextStage = true
      const origStage = wrappedBuffer.stage
      wrappedBuffer.stage = async (role, resolve, onState, options) => {
        const staged = await origStage(role, resolve, onState, options)
        if (!holdNextStage) return staged
        holdNextStage = false
        let discardPromise: Promise<void> | undefined
        return {
          get generation() { return staged.generation },
          get url() { return staged.url },
          commit: staged.commit,
          discard: () => {
            discardPromise ??= (async () => {
              discardEntered()
              await new Promise<void>(r => { releaseDiscard = r })
              await staged.discard()
            })()
            return discardPromise
          },
        }
      }
      // Keep candidate staging unready so stop() catches it mid-discard.
      const pauseSpawn = spawn.getMockImplementation()!
      spawn.mockImplementationOnce((_file: string, _args: string[]) => Object.assign(new EventEmitter(), {
        pid: 4302, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(function (this: EventEmitter) { this.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough })
      const pendingSwitch = h.acquisition.switchQuality('official', '400')
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(4))
      const stopPromise = h.acquisition.stop('official')
      await discardEnteredPromise
      // Restore normal fast spawn and start a brand-new resolve() while old stop() is mid-discard!
      spawn.mockImplementation(pauseSpawn)
      const fresh = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(fresh).toMatchObject({ ok: true, stream: { quality: '250' } })
      releaseDiscard()
      await stopPromise
      await pendingSwitch
      // New stream from fresh resolve() MUST remain active and servable!
      const survived = h.acquisition.describe('official')
      expect(survived).toMatchObject({ quality: '250', url: fresh.ok ? fresh.stream.url : '' })
      expect((await realManager.handle(new Request(survived!.url))).status).toBe(200)
    } finally {
      h.acquisition.dispose()
      await realManager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps committed stream alive and describe() aligned when old buffer directory cleanup throws EBUSY', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-ebusy-commit-'))
    let blockedDir: string | undefined
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4310, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      if (!blockedDir) blockedDir = directory
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20], maxReconnects: 1, deleteGraceMs: 0,
      removeDir: async (target) => {
        if (blockedDir && path.resolve(target) === path.resolve(blockedDir)) {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
        }
        await rm(target, { recursive: true, force: true })
      },
    })
    const fetchImpl = async (input: string | URL | Request) => {
      const qn = Number(new URL(String(input)).searchParams.get('qn') ?? '250')
      return Response.json({
        code: 0,
        data: {
          live_status: 1,
          playurl_info: {
            playurl: {
              g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }],
              stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: qn, accept_qn: [250, 400], base_url: `/q-${qn}.m3u8`, url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
            },
          },
        },
      })
    }
    const h = harness({ fetchImpl, buffer: manager })
    try {
      const initial = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(initial.ok).toBe(true)
      const oldUrl = initial.ok ? initial.stream.url : ''
      const switched = await h.acquisition.switchQuality('official', '400')
      expect(switched).toMatchObject({ ok: true, stream: { quality: '400' } })
      const newUrl = switched.ok ? switched.stream.url : ''
      expect(newUrl).not.toBe(oldUrl)
      expect(h.acquisition.describe('official')).toMatchObject({ url: newUrl, quality: '400' })
      expect((await manager.handle(new Request(newUrl))).status).toBe(200)
      expect((await manager.handle(new Request(oldUrl))).status).toBe(404)
      blockedDir = undefined
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('defers reconnect metadata sync until first sealed segment and pushes updates for both same-container and cross-container reconnects', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-reconnect-sync-'))
    const children: Array<{ child: BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }; manifest: string; run: string; fmp4: boolean }> = []
    const seal = async (index: number) => {
      const entry = children[index]!
      const directory = path.dirname(entry.manifest)
      if (entry.fmp4) {
        await writeFile(path.join(directory, `init_${entry.run}.mp4`), 'init-bytes')
        await writeFile(path.join(directory, `segment_${entry.run}_000000000.m4s`), 'm4s-bytes')
        await writeFile(entry.manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init_${entry.run}.mp4"\n#EXTINF:4,\nsegment_${entry.run}_000000000.m4s\n`)
      } else {
        await writeFile(path.join(directory, `segment_${entry.run}_000000000.ts`), 'ts-bytes')
        await writeFile(entry.manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\nsegment_${entry.run}_000000000.ts\n`)
      }
      entry.child.stdout.write('frame=60\nout_time_us=4000000\n')
    }
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4320 + children.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      const fmp4 = args.includes('fmp4')
      const idx = children.length
      children.push({ child, manifest, run, fmp4 })
      if (idx === 0) void setImmediate(() => { void seal(0) })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [10], maxReconnects: 5, deleteGraceMs: 0,
    })
    let step = 0
    const fetchImpl = async () => {
      step++
      // Step 1: HEVC fMP4 10000; Step 2: HEVC fMP4 400 (same container); Step 3: AVC TS 250 (cross container)
      const codec = step === 1
        ? { codec_name: 'hevc', current_qn: 10000, accept_qn: [250, 400, 10000], base_url: '/10000.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }
        : step === 2
          ? { codec_name: 'hevc', current_qn: 400, accept_qn: [250, 400, 10000], base_url: '/400.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }
          : { codec_name: 'avc', current_qn: 250, accept_qn: [250, 400, 10000], base_url: '/250.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }
      const formatName = step <= 2 ? 'fmp4' : 'ts'
      return Response.json({
        code: 0,
        data: { live_status: 1, playurl_info: { playurl: { stream: [{ protocol_name: 'http_hls', format: [{ format_name: formatName, codec: [codec] }] }] } } },
      })
    }
    const h = harness({ fetchImpl, buffer: manager })
    const events: BufferState[] = []
    const unsub = h.acquisition.subscribe(s => { if (s.role === 'official') events.push(s) })
    try {
      const initial = await h.acquisition.resolve('123456', 'bilibili', 'official', '10000')
      expect(initial).toMatchObject({ ok: true, stream: { quality: '10000', videoCodec: 'hevc' } })
      const gen1 = initial.ok ? initial.stream.bufferGeneration : 0
      const url1 = initial.ok ? initial.stream.url : ''

      // Same-container reconnect (HEVC fMP4 10000 -> HEVC fMP4 400): BEFORE sealing segment, describe() must STILL be 10000!
      children[0]!.child.emit('close', 1)
      await vi.waitFor(() => expect(children).toHaveLength(2))
      expect(h.acquisition.describe('official')).toMatchObject({ quality: '10000', url: url1, bufferGeneration: gen1 })

      // Seal segment on run 1 -> describe() AND subscribed BufferState.stream sync to quality '400' WITHOUT rotating URL/generation!
      await seal(1)
      await vi.waitFor(() => expect(h.acquisition.describe('official')).toMatchObject({ quality: '400', videoCodec: 'hevc', url: url1, bufferGeneration: gen1 }))
      await vi.waitFor(() => expect(events.some(e => e.stream?.quality === '400' && e.url === url1)).toBe(true))

      // Cross-container reconnect (HEVC fMP4 400 -> AVC TS 250): BEFORE sealing, describe() stays 400 at url1.
      children[1]!.child.emit('close', 1)
      await vi.waitFor(() => expect(children).toHaveLength(3))
      expect(h.acquisition.describe('official')).toMatchObject({ quality: '400', url: url1, bufferGeneration: gen1 })

      // Seal TS segment -> rotates URL, bumps bufferGeneration, clears videoCodec, pushes complete metadata!
      await seal(2)
      await vi.waitFor(() => expect(h.acquisition.describe('official')?.quality).toBe('250'))
      const rotatedDesc = h.acquisition.describe('official')!
      expect(rotatedDesc.url).not.toBe(url1)
      expect(rotatedDesc.bufferGeneration).toBeGreaterThan(gen1!)
      expect(rotatedDesc.videoCodec).toBeUndefined()
      await vi.waitFor(() => expect(events.some(e => e.url === rotatedDesc.url && e.stream?.quality === '250' && e.stream?.videoCodec === undefined && e.stream?.bufferGeneration === rotatedDesc.bufferGeneration)).toBe(true))
    } finally {
      unsub()
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('never reports a failed or stopped active buffer as preserved or restored during switchQuality', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-dead-active-'))
    let childCount = 0
    let failInitialChild: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    const spawn = vi.fn((_file: string, args: string[]) => {
      const idx = ++childCount
      const child = Object.assign(new EventEmitter(), {
        pid: 4330 + idx, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      if (idx === 1) {
        failInitialChild = child
        setImmediate(async () => {
          const segment = `segment_${run}_000000000.ts`
          await writeFile(path.join(directory, segment), 'video-bytes')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
        })
      } else {
        // Reconnect / candidate fails with HTTP 403
        setImmediate(() => {
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
        })
      }
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [10], maxReconnects: 0, deleteGraceMs: 0,
    })
    const fetchImpl = async () => Response.json({
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 10000, desc: '原画' }, { qn: 250, desc: '超清' }],
            stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 250, accept_qn: [250, 10000], base_url: '/250.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
          },
        },
      },
    })
    const h = harness({ fetchImpl, buffer: manager })
    try {
      const first = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(first.ok).toBe(true)
      // Kill active buffer so it exhausts reconnects (maxReconnects=0) and enters 'failed'.
      failInitialChild!.emit('close', 1)
      await vi.waitFor(() => expect(manager.stateOf('official')?.state).toBe('failed'))

      // Switching 250 -> 10000 (which upstream downgrades to 250) MUST NOT preserve the failed buffer!
      const switched = await h.acquisition.switchQuality('official', '10000')
      expect(switched.ok).toBe(false)
      expect(JSON.stringify(switched)).not.toContain('已恢复原清晰度')
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('bounds Bilibili codec fallback parse calls on 40-tier page-403 menus and strictly downgrades without jumping up to 400 HEVC', async () => {
    // 1. 40-tier menu where fallback resolve hits page HTTP 403 -> aborts immediately (never 41 calls!).
    const fortyTiers = Array.from({ length: 40 }, (_, i) => ({ qn: (40 - i) * 100, desc: `档位${40 - i}` }))
    let callCount = 0
    const hPage403 = harness({
      fetchImpl: async () => {
        callCount++
        if (callCount === 1) {
          return Response.json({
            code: 0,
            data: {
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: fortyTiers,
                  stream: [{ protocol_name: 'http_stream', format: [{ format_name: 'flv', codec: [{ codec_name: 'hevc', current_qn: 4000, accept_qn: fortyTiers.map(t => t.qn), base_url: '/bad.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
                },
              },
            },
          })
        }
        return new Response('WAF blocked', { status: 403 })
      },
    })
    hPage403.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare()
      hPage403.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'playback-not-ready', code: 'media-codec-unsupported', message: 'unsupported' } })
      return { url: 'app://app/buffer/session/official/fail/index.m3u8' }
    })
    const res403 = await hPage403.acquisition.resolve('123456', 'bilibili', 'official', '4000')
    expect(res403).toMatchObject({ ok: false, failure: { status: 403, source: 'page' } })
    expect(callCount).toBe(2)
    hPage403.acquisition.dispose()

    // 2. Failed 250 codec fallback MUST step down to 150 AVC, NEVER jump upward to 400 HEVC!
    const requestedQns: string[] = []
    const hDown = harness({
      fetchImpl: async (input: string | URL | Request) => {
        const qn = new URL(String(input)).searchParams.get('qn') ?? ''
        requestedQns.push(qn)
        if (qn === '250') {
          return Response.json({
            code: 0,
            data: {
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }],
                  stream: [{
                    protocol_name: 'http_stream',
                    format: [{
                      format_name: 'flv',
                      codec: [
                        { codec_name: 'hevc', current_qn: 400, accept_qn: [150, 250, 400], base_url: '/400-hevc.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                        { codec_name: 'avc', current_qn: 250, accept_qn: [150, 250], base_url: '/250-avc.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                      ],
                    }],
                  }],
                },
              },
            },
          })
        }
        return Response.json({
          code: 0,
          data: {
            live_status: 1,
            playurl_info: {
              playurl: {
                g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }],
                stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 150, accept_qn: [150, 250, 400], base_url: '/150-avc.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
              },
            },
          },
        })
      },
    })
    hDown.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare()
      hDown.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'playback-not-ready', code: 'media-codec-unsupported', message: 'unsupported' } })
      return { url: 'app://app/buffer/session/official/fail-250/index.m3u8' }
    })
    const resDown = await hDown.acquisition.resolve('123456', 'bilibili', 'official', '250')
    expect(resDown).toMatchObject({ ok: true, stream: { quality: '150' } })
    expect(requestedQns).not.toContain('400')
    expect(requestedQns).toContain('150')
    hDown.acquisition.dispose()
  })

  it('rotates Huya pre-segment CDNs cleanly past an unsignable line A and 403 lines B/C to succeed on D on the same tier', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-abcd-'))
    const fourLinesPage = huyaPage().replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
      { sCdnType: 'BAD', iWebPriorityRate: 400, sStreamName: 'example-stream', sFlvUrl: 'http://cdn-a.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'invalid' },
      { sCdnType: 'TX', iWebPriorityRate: 300, sStreamName: 'example-stream', sFlvUrl: 'http://cdn-b.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct' },
      { sCdnType: 'AL', iWebPriorityRate: 200, sStreamName: 'example-stream', sFlvUrl: 'http://cdn-c.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct' },
      { sCdnType: 'WS', iWebPriorityRate: 100, sStreamName: 'example-stream', sFlvUrl: 'http://cdn-d.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct' },
    ])}`)
    const triedHosts: string[] = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = args[args.indexOf('-i') + 1]!
      const host = new URL(inputUrl).hostname
      triedHosts.push(host)
      const child = Object.assign(new EventEmitter(), {
        pid: 4350 + triedHosts.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (host !== 'cdn-d.flv.huya.com') {
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [10], maxReconnects: 5, deleteGraceMs: 0,
    })
    const h = harness({
      fetchImpl: async (input: string | URL | Request) => String(input) === 'https://wup.huya.com/'
        ? new Response(new Uint8Array([0, 1, 2])) : new Response(fourLinesPage),
      buffer: manager,
    })
    try {
      const result = await h.acquisition.resolve('123456', 'huya', 'official')
      expect(result).toMatchObject({ ok: true, stream: { quality: '0', notes: [] } })
      expect(triedHosts).toEqual(['cdn-b.flv.huya.com', 'cdn-c.flv.huya.com', 'cdn-d.flv.huya.com'])
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('prevents orphaned BufferManager sessions when stop() and a failing new resolve() overlap while A is paused in start() mkdir', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-stop-mkdir-'))
    let enteredMkdir!: () => void
    const enteredMkdirPromise = new Promise<void>(resolve => { enteredMkdir = resolve })
    let releaseMkdir!: () => void
    const mkdirGate = new Promise<void>(resolve => { releaseMkdir = resolve })
    let mkdirCalls = 0
    const spawn = vi.fn((_file: string, _args: string[]) => Object.assign(new EventEmitter(), {
      pid: 4401, stderr: new PassThrough(), stdout: new PassThrough(),
      kill: vi.fn(function (this: EventEmitter) { this.emit('close', null, 'SIGKILL'); return true }),
    }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20], maxReconnects: 1, deleteGraceMs: 0,
      makeDir: async dir => {
        mkdirCalls += 1
        if (mkdirCalls === 1) {
          enteredMkdir()
          await mkdirGate
        }
        await mkdir(dir, { recursive: true })
      },
    })
    let fetchCalls = 0
    const h = harness({
      fetchImpl: async () => {
        fetchCalls += 1
        if (fetchCalls === 1) return Response.json(biliPayload)
        return new Response('room error', { status: 500 })
      },
      buffer: manager,
    })
    try {
      const aPromise = h.acquisition.resolve('123456', 'bilibili', 'official', '150')
      await enteredMkdirPromise

      // stop() fires while A is still awaiting mkdir(), immediately followed by failing resolve B.
      const stopPromise = h.acquisition.stop('official')
      const bRes = await h.acquisition.resolve('123456', 'bilibili', 'official', '150')
      expect(bRes.ok).toBe(false)

      releaseMkdir()
      await stopPromise
      const aRes = await aPromise
      expect(aRes.ok).toBe(false)
      expect(h.acquisition.describe('official')).toBeNull()
      expect(manager.snapshot('official')).toBeNull()
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('atomically swaps activeSlots on synchronous staged.commit() so overlapping failing or succeeding C never leaves describe() pointing to retired A', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-commit-race-c-fail-'))
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4410, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const realManager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 20, backoffMs: [20], maxReconnects: 1, deleteGraceMs: 0,
    })

    // Pause B right before readiness completes so C can race BEFORE commit, and verify synchronous
    // commit + immediate failing C never exposes retired A!
    let failC = false
    let holdBResolve!: () => void
    let bEnteredStage!: () => void
    const bEnteredStagePromise = new Promise<void>(resolve => { bEnteredStage = resolve })
    let holdFirstStage = true
    const wrapped = {
      subscribe: realManager.subscribe.bind(realManager),
      start: realManager.start.bind(realManager),
      stage: async (
        role: Parameters<BufferManager['stage']>[0],
        resolve: Parameters<BufferManager['stage']>[1],
        onState?: Parameters<BufferManager['stage']>[2],
        opts?: Parameters<BufferManager['stage']>[3],
      ) => {
        const staged = await realManager.stage(role, resolve, onState, opts)
        if (holdFirstStage) {
          holdFirstStage = false
          bEnteredStage()
          await new Promise<void>(r => { holdBResolve = r })
        }
        return staged
      },
      stop: realManager.stop.bind(realManager),
      stopGeneration: realManager.stopGeneration.bind(realManager),
      stateOf: realManager.stateOf.bind(realManager),
    }

    const fetchImpl = async (input: string | URL | Request) => {
      if (failC) return new Response('page down', { status: 500 })
      const qn = Number(new URL(String(input)).searchParams.get('qn') ?? '250')
      return Response.json({
        code: 0,
        data: {
          live_status: 1,
          playurl_info: {
            playurl: {
              g_qn_desc: [{ qn: 10000, desc: '原画' }, { qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }],
              stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: qn, accept_qn: [250, 400, 10000], base_url: `/q-${qn}.m3u8`, url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
            },
          },
        },
      })
    }
    const h = harness({ fetchImpl, buffer: wrapped })
    try {
      const a = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(a).toMatchObject({ ok: true, stream: { quality: '250' } })
      const aUrl = a.ok ? a.stream.url : ''

      // Case 1: B paused before synchronous commit while C fails on page fetch -> A stays live (200) and B discards cleanly!
      const bPromise = h.acquisition.switchQuality('official', '400')
      await bEnteredStagePromise
      failC = true
      const cFail = await h.acquisition.switchQuality('official', '10000')
      expect(cFail.ok).toBe(false)
      holdBResolve()
      const bRes = await bPromise
      expect(bRes.ok).toBe(false)
      expect(h.acquisition.describe('official')?.url).toBe(aUrl)
      expect((await realManager.handle(new Request(aUrl))).status).toBe(200)

      // Case 2: B commits synchronously (retiring A), then C fails on page fetch -> describe() points to live B (200), NEVER retired 404 A!
      failC = false
      const b2 = await h.acquisition.switchQuality('official', '400')
      expect(b2).toMatchObject({ ok: true, stream: { quality: '400' } })
      const b2Url = b2.ok ? b2.stream.url : ''
      expect((await realManager.handle(new Request(aUrl))).status).toBe(404)
      failC = true
      const cFailAfter = await h.acquisition.switchQuality('official', '10000')
      expect(cFailAfter.ok).toBe(false)
      expect(h.acquisition.describe('official')?.url).toBe(b2Url)
      expect((await realManager.handle(new Request(b2Url))).status).toBe(200)

      // Case 3: Succeeding C after B commits atomically replaces B with live C (200).
      failC = false
      const cOk = await h.acquisition.switchQuality('official', '10000')
      expect(cOk).toMatchObject({ ok: true, stream: { quality: '10000' } })
      expect(h.acquisition.describe('official')?.url).toBe(cOk.ok ? cOk.stream.url : '')
      expect((await realManager.handle(new Request(cOk.ok ? cOk.stream.url : ''))).status).toBe(200)
    } finally {
      h.acquisition.dispose()
      await realManager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns the rotated live URL (HEAD 200) when a cross-container reconnect occurs during the initial 4s startup cushion wait', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-startup-rotate-'))
    let childIdx = 0
    const spawn = vi.fn((_file: string, args: string[]) => {
      const idx = childIdx++
      const child = Object.assign(new EventEmitter(), {
        pid: 4420 + idx, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (idx === 0) {
          // Run 0 (TS): publishes only 2s (below 4s custom-proxy startup cushion) then closes!
          await writeFile(path.join(directory, `segment_${run}_000000000.ts`), 'ts-2s')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\nsegment_${run}_000000000.ts\n`)
          child.stdout.write('frame=30\nout_time_us=2000000\n')
          setTimeout(() => child.emit('close', 1), 35)
          return
        }
        // Run 1 (fMP4 in isolated directory): publishes 4s -> satisfies 4s startup cushion!
        await writeFile(path.join(directory, `init_${run}.mp4`), 'fmp4-init')
        await writeFile(path.join(directory, `segment_${run}_000000000.m4s`), 'fmp4-4s')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init_${run}.mp4"\n#EXTINF:4,\nsegment_${run}_000000000.m4s\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 3, deleteGraceMs: 0,
    })
    let resolveStep = 0
    const fetchImpl = async () => {
      resolveStep += 1
      const isFmp4 = resolveStep > 1
      return Response.json({
        code: 0,
        data: {
          live_status: 1,
          playurl_info: {
            playurl: {
              stream: [{
                protocol_name: 'http_hls',
                format: [{
                  format_name: isFmp4 ? 'fmp4' : 'ts',
                  codec: [{
                    codec_name: isFmp4 ? 'hevc' : 'avc',
                    current_qn: isFmp4 ? 400 : 250,
                    accept_qn: [250, 400],
                    base_url: isFmp4 ? '/fmp4.m3u8' : '/ts.m3u8',
                    url_info: [{ host: 'https://cdn.bilivideo.com' }],
                  }],
                }],
              }],
            },
          },
        },
      })
    }
    const h = harness({
      fetchImpl,
      buffer: manager,
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom' as const, proxyUrl: 'http://127.0.0.1:7890' },
      }),
    })
    try {
      const res = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(spawn).toHaveBeenCalledTimes(2)
      expect(res.stream.quality).toBe('400')
      expect(res.stream.videoCodec).toBe('hevc')
      // Returned URL MUST be the rotated Run 1 URL (HEAD 200), NEVER the retired Run 0 404 URL!
      const head = await manager.handle(new Request(res.stream.url, { method: 'HEAD' }))
      expect(head.status).toBe(200)
      expect(h.acquisition.describe('official')?.url).toBe(res.stream.url)
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps active stream A media signal un-aborted and servable when a new non-preserved resolve() for source B fails page parsing', async () => {
    const signals: AbortSignal[] = []
    let fetchStep = 0
    const h = harness({
      fetchImpl: async () => {
        fetchStep += 1
        if (fetchStep === 1) return Response.json(biliPayload)
        return new Response('room page failed', { status: 500 })
      },
      mediaInput: async (_url, _headers, network) => {
        if (network?.signal) signals.push(network.signal)
        return { url: 'http://127.0.0.1:12345/media/active-a', proxyUrl: '' }
      },
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const a = await h.acquisition.resolve('123456', 'bilibili', 'official', '150')
      expect(a.ok).toBe(true)
      expect(signals).toHaveLength(1)
      expect(signals[0]!.aborted).toBe(false)

      const b = await h.acquisition.resolve('999999', 'bilibili', 'official', '150')
      expect(b.ok).toBe(false)
      // Stream A's media request signal MUST NOT be aborted, and describe() still serves A!
      expect(signals[0]!.aborted).toBe(false)
      expect(h.acquisition.describe('official')).toMatchObject({ channel: '123456', quality: '150' })
    } finally {
      h.acquisition.dispose()
    }
  })

  it('rejects upward upstream quality returns during Bilibili codec fallback and continues downgrading to a lower playable tier', async () => {
    const requestedQns: string[] = []
    const h = harness({
      fetchImpl: async (input: string | URL | Request) => {
        const qn = new URL(String(input)).searchParams.get('qn') ?? ''
        requestedQns.push(qn)
        if (qn === '250') {
          return Response.json({
            code: 0,
            data: {
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }, { qn: 80, desc: '流畅' }],
                  stream: [{ protocol_name: 'http_stream', format: [{ format_name: 'flv', codec: [{ codec_name: 'hevc', current_qn: 250, accept_qn: [80, 150, 250, 400], base_url: '/250.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
                },
              },
            },
          })
        }
        if (qn === '150') {
          // Upstream unexpectedly returns 400 (HIGHER than failed 250) when 150 is requested!
          return Response.json({
            code: 0,
            data: {
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }, { qn: 80, desc: '流畅' }],
                  stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [{ codec_name: 'hevc', current_qn: 400, accept_qn: [80, 150, 250, 400], base_url: '/400-up.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
                },
              },
            },
          })
        }
        return Response.json({
          code: 0,
          data: {
            live_status: 1,
            playurl_info: {
              playurl: {
                g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }, { qn: 80, desc: '流畅' }],
                stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 80, accept_qn: [80, 150, 250, 400], base_url: '/80.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }],
              },
            },
          },
        })
      },
    })
    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      await prepare()
      h.emit({ role, state: 'failed', seconds: 0, failure: { stage: 'playback-not-ready', code: 'media-codec-unsupported', message: 'unsupported' } })
      return { url: 'app://app/buffer/session/official/fail-250/index.m3u8' }
    })
    try {
      const res = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(res).toMatchObject({ ok: true, stream: { quality: '80' } })
      // 250 initial -> 250 alternate-container probe -> 150 (returns upward 400 -> rejected!) -> 80 (succeeds)
      expect(requestedQns).toEqual(['250', '250', '150', '80'])
    } finally {
      h.acquisition.dispose()
    }
  })

  it('rotates Huya pre-segment CDNs across WUP-signed backup lines B/C/D and avoids retrying duplicate endpoint tags before downgrading', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-wup-dedup-'))
    const wupGolden = JSON.parse(readFileSync(new URL('../server/platforms/fixtures/huya-biliup-golden.json', import.meta.url), 'utf8')) as { response: string }
    const wupBytes = Buffer.from(wupGolden.response, 'hex')
    const token = 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct'
    const pageHtml = huyaPage().replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
      { sCdnType: 'TX', iWebPriorityRate: 400, sStreamName: 'stream-dup', sFlvUrl: 'http://cdn-b.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
      // Duplicate endpoint under a different CDN tag -> must be deduplicated so budget is not wasted!
      { sCdnType: 'AL', iWebPriorityRate: 300, sStreamName: 'stream-dup', sFlvUrl: 'https://cdn-b.flv.huya.com/src/', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
      // WUP-signable backup lines C and D
      { sCdnType: 'WS', iWebPriorityRate: 200, sStreamName: 'stream-c', sFlvUrl: 'http://cdn-c.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'invalid' },
      { sCdnType: 'HS', iWebPriorityRate: 100, sStreamName: 'stream-d', sFlvUrl: 'http://cdn-d.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'invalid' },
    ])}`)
    const triedHosts: string[] = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const host = new URL(args[args.indexOf('-i') + 1]!).hostname
      triedHosts.push(host)
      const child = Object.assign(new EventEmitter(), {
        pid: 4430 + triedHosts.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (host !== 'cdn-d.flv.huya.com') {
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 5, deleteGraceMs: 0,
    })
    const h = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response(new Uint8Array(wupBytes)) : new Response(pageHtml),
      buffer: manager,
    })
    try {
      const res = await h.acquisition.resolve('123456', 'huya', 'official')
      expect(res).toMatchObject({ ok: true, stream: { quality: '0', notes: [] } })
      expect(triedHosts).toEqual(['cdn-b.flv.huya.com', 'cdn-c.flv.huya.com', 'cdn-d.flv.huya.com'])
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('prunes per-role state on stop() so stopped extra streams are not replayed to future subscribers', async () => {
    const h = harness({ fetchImpl: async () => Response.json(biliPayload) })
    const extraId = `stream-${'f'.repeat(32)}` as const
    try {
      const opened = await h.acquisition.resolve('123456', 'bilibili', extraId, '150')
      expect(opened.ok).toBe(true)
      const firstSub = h.acquisition.subscribe(() => {})
      h.emit({ role: extraId, state: 'ready', seconds: 4, hasVideo: true, completeSegments: 2 })
      firstSub()

      await h.acquisition.stop(extraId)
      expect(h.acquisition.describe(extraId)).toBeNull()

      const replayed: BufferState[] = []
      const secondSub = h.acquisition.subscribe(state => replayed.push(state))
      secondSub()
      expect(replayed.some(state => state.role === extraId)).toBe(false)
    } finally {
      h.acquisition.dispose()
    }
  })

  it('immediately releases late video and audio mediaInput() registrations when cancelled mid-prepare', async () => {
    let resolveVideo!: (v: { url: string; proxyUrl: string; release: () => void }) => void
    let resolveAudio!: (v: { url: string; proxyUrl: string; release: () => void }) => void
    const videoRelease = vi.fn()
    const audioRelease = vi.fn()
    let mediaCalls = 0
    const resolver = vi.spyOn(platformResolvers, 'resolveStream').mockResolvedValue({
      ok: true,
      stream: {
        platform: 'youtube',
        channel: 'abcdefghijk',
        kind: 'hls',
        url: 'https://media.googlevideo.com/video.m3u8',
        audioUrl: 'https://media.googlevideo.com/audio.m3u8',
        label: 'YouTube Dual',
        requiresProxy: true,
      },
    })
    const h = harness({
      mediaInput: vi.fn(() => {
        mediaCalls += 1
        if (mediaCalls === 1) {
          return new Promise<{ url: string; proxyUrl: string; release: () => void }>(resolve => { resolveVideo = resolve })
        }
        return new Promise<{ url: string; proxyUrl: string; release: () => void }>(resolve => { resolveAudio = resolve })
      }),
    })
    try {
      const resolving = h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
      await vi.waitFor(() => expect(mediaCalls).toBe(1))
      // Release video so prepare() enters audio mediaInput(), then stop() cancels the attempt!
      resolveVideo({ url: 'http://127.0.0.1:12345/media/late-v', proxyUrl: '', release: videoRelease })
      await vi.waitFor(() => expect(mediaCalls).toBe(2))
      await h.acquisition.stop('official')
      // Now audio mediaInput() finally resolves late -> MUST release both video and audio registrations!
      resolveAudio({ url: 'http://127.0.0.1:12345/media/late-a', proxyUrl: '', release: audioRelease })
      const res = await resolving
      expect(res.ok).toBe(false)
      expect(videoRelease).toHaveBeenCalledTimes(1)
      expect(audioRelease).toHaveBeenCalledTimes(1)
    } finally {
      resolver.mockRestore()
      h.acquisition.dispose()
    }
  })

  it('stops a cross-container rotated startup session cleanly when stop() overlaps with a failing resolve() B', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-stop-rotated-startup-'))
    let childIdx = 0
    let rotatedReady!: () => void
    const rotatedReadyPromise = new Promise<void>(resolve => { rotatedReady = resolve })
    const spawn = vi.fn((_file: string, args: string[]) => {
      const idx = childIdx++
      const child = Object.assign(new EventEmitter(), {
        pid: 4500 + idx, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (idx === 0) {
          // Run 0 (TS): publishes 2s (<4s cushion) then exits!
          await writeFile(path.join(directory, `segment_${run}_000000000.ts`), 'ts-2s')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\nsegment_${run}_000000000.ts\n`)
          child.stdout.write('frame=30\nout_time_us=2000000\n')
          setTimeout(() => child.emit('close', 1), 30)
          return
        }
        // Run 1 (fMP4): rotates generation & route, publishes ONLY 2s (<4s cushion) so resolve() A is STILL waiting!
        await writeFile(path.join(directory, `init_${run}.mp4`), 'fmp4-init')
        await writeFile(path.join(directory, `segment_${run}_000000000.m4s`), 'fmp4-2s')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init_${run}.mp4"\n#EXTINF:2,\nsegment_${run}_000000000.m4s\n`)
        child.stdout.write('frame=30\nout_time_us=2000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 3, deleteGraceMs: 0,
    })
    let initialUrl = ''
    let rotatedUrl = ''
    const unsub = manager.subscribe(state => {
      if (state.role === 'official' && state.url) {
        if (!initialUrl) initialUrl = state.url
        else if (state.url !== initialUrl && childIdx >= 2 && (state.completeSegments ?? 0) >= 1) {
          rotatedUrl = state.url
          rotatedReady()
        }
      }
    })
    let resolveStep = 0
    let failNextFetch = false
    const fetchImpl = async () => {
      if (failNextFetch) return new Response('page error', { status: 500 })
      resolveStep += 1
      const isFmp4 = resolveStep > 1
      return Response.json({
        code: 0,
        data: {
          live_status: 1,
          playurl_info: {
            playurl: {
              stream: [{
                protocol_name: 'http_hls',
                format: [{
                  format_name: isFmp4 ? 'fmp4' : 'ts',
                  codec: [{
                    codec_name: isFmp4 ? 'hevc' : 'avc',
                    current_qn: isFmp4 ? 400 : 250,
                    accept_qn: [250, 400],
                    base_url: isFmp4 ? '/fmp4.m3u8' : '/ts.m3u8',
                    url_info: [{ host: 'https://cdn.bilivideo.com' }],
                  }],
                }],
              }],
            },
          },
        },
      })
    }
    const h = harness({
      fetchImpl,
      buffer: manager,
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom' as const, proxyUrl: 'http://127.0.0.1:7890' },
      }),
    })
    try {
      const aPromise = h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      await rotatedReadyPromise
      expect((await manager.handle(new Request(rotatedUrl))).status).toBe(200)

      // Concurrently stop() A (whose route generation already rotated!) and start failing resolve() B!
      failNextFetch = true
      const stopPromise = h.acquisition.stop('official')
      const bRes = await h.acquisition.resolve('999999', 'bilibili', 'official', '250')
      expect(bRes.ok).toBe(false)
      await stopPromise
      const aRes = await aPromise
      expect(aRes.ok).toBe(false)

      // Zero orphaned rotated session!
      expect(h.acquisition.describe('official')).toBeNull()
      expect(manager.snapshot('official')).toBeNull()
      expect((await manager.handle(new Request(rotatedUrl))).status).toBe(404)
    } finally {
      unsub()
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('preserves huya-no-untried-cdn through classifyNetworkFailure so exhausted Huya 403 immediately downgrades instead of reconnecting forever', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-no-untried-'))
    const token = 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct'
    // Line A is locally signable (returns 403 on 20000, succeeds on 4000); Line B has invalid local antiCode AND WUP fails!
    const pageHtml = huyaPage()
      .replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
        { sCdnType: 'TX', iWebPriorityRate: 300, sStreamName: 'stream-a', sFlvUrl: 'http://cdn-a.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'AL', iWebPriorityRate: 200, sStreamName: 'stream-b', sFlvUrl: 'http://cdn-b.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: 'invalid' },
      ])}`)
      .replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
        { iBitRate: 20000, sDisplayName: '4K', iCodecType: 0 },
        { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0 },
      ])}`)
    const spawnedRatios: string[] = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      spawnedRatios.push(ratio)
      const child = Object.assign(new EventEmitter(), {
        pid: 4510 + spawnedRatios.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (ratio === '20000') {
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    // Use real infinite-reconnect network media options (DEFAULT_MEDIA_NETWORK has reconnectAttempts: 0 => Infinity!)
    // so any regression back to source-resolve-failed would loop forever instead of downgrading!
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 10, deleteGraceMs: 0,
    })
    const h = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(pageHtml),
      buffer: manager,
      mediaInput: async (url) => ({ url, proxyUrl: '', readBytes: () => 1_213_569 }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const res = await h.acquisition.resolve('123456', 'huya', 'official', '20000')
      expect(res).toMatchObject({ ok: true, stream: { quality: '4000' } })
      expect(spawnedRatios).toEqual(['20000', '4000'])
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('downgrades Huya 4K to 2K when every CDN exits before first segment without 403, and preserves staged 2K on manual 4K switch exhaustion', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-4k-pre-eof-'))
    const token = 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct'
    const pageHtml = huyaPage()
      .replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
        { sCdnType: 'TX', iWebPriorityRate: 300, sStreamName: 'stream-a', sFlvUrl: 'http://tx.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'HS', iWebPriorityRate: 200, sStreamName: 'stream-b', sFlvUrl: 'http://hs.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'AL', iWebPriorityRate: 100, sStreamName: 'stream-c', sFlvUrl: 'http://al.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
      ])}`)
      .replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
        { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
        { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1 },
        { iBitRate: 0, sDisplayName: '原画', iCodecType: 0 },
      ])}`)
    const spawned: Array<{ host: string; ratio: string }> = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      spawned.push({ host: inputUrl.hostname, ratio })
      const child = Object.assign(new EventEmitter(), {
        pid: 4610 + spawned.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (ratio === '20000') {
          // Simulate 200 OK stale-cache instant EOF (zero segments, no HTTP 403).
          child.emit('close', 0)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 10, deleteGraceMs: 0,
    })
    const h = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(pageHtml),
      buffer: manager,
      mediaInput: async (url) => ({ url, proxyUrl: '', readBytes: () => 1_213_569 }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const initial = await h.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({
        ok: true,
        stream: {
          quality: '14000',
          notes: ['虎牙 4K 暂不可用，已自动切换为 2K'],
        },
      })
      expect(spawned).toEqual([
        { host: 'tx.flv.huya.com', ratio: '20000' },
        { host: 'hs.flv.huya.com', ratio: '20000' },
        { host: 'al.flv.huya.com', ratio: '20000' },
        { host: 'tx.flv.huya.com', ratio: '14000' },
      ])
      const activeUrlBefore = initial.ok ? initial.stream.url : ''

      // Manual switch back to broken 4K (all CDNs EOF with no 403 -> huya-no-untried-cdn)
      // must preserve the healthy 2K buffer rather than failing out or rebuilding.
      const switched = await h.acquisition.switchQuality('official', '20000')
      expect(switched).toMatchObject({
        ok: true,
        stream: {
          url: activeUrlBefore,
          quality: '14000',
          notes: expect.arrayContaining(['暂时无法播放虎牙 4K，已恢复原清晰度']),
        },
      })
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('auto-downgrades Huya 4K post-publish after TX EOF + HS 403 + AL stale-cache burst EOF, rotates 2K CDNs on pre-publish 2K failure, and stays pinned to 2K', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-4k-post-eof-'))
    const token = 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct'
    const pageHtml = huyaPage()
      .replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
        { sCdnType: 'TX', iWebPriorityRate: 300, sStreamName: 'stream-a', sFlvUrl: 'http://tx.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'HS', iWebPriorityRate: 200, sStreamName: 'stream-b', sFlvUrl: 'http://hs.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'AL', iWebPriorityRate: 100, sStreamName: 'stream-c', sFlvUrl: 'http://al.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
      ])}`)
      .replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
        { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
        { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1 },
        { iBitRate: 0, sDisplayName: '原画', iCodecType: 0 },
      ])}`)
    const spawned: Array<{ host: string; ratio: string; child: BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough } }> = []
    let al4kChild: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    let hs2kChild: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const host = inputUrl.hostname
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      const child = Object.assign(new EventEmitter(), {
        pid: 4710 + spawned.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const entry = { host, ratio, child }
      spawned.push(entry)
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      const ext = args.includes('fmp4') ? 'm4s' : 'ts'
      setImmediate(async () => {
        if (ratio === '20000' && host === 'tx.flv.huya.com') {
          // Run 0: stale cache flushed bytes and exited before sealing any segment (no 403).
          child.emit('close', 0)
          return
        }
        if (ratio === '20000' && host === 'hs.flv.huya.com') {
          // Run 1: cold origin returns 403.
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
          return
        }
        if (ratio === '20000' && host === 'al.flv.huya.com') {
          // Run 2: warm edge cache burst publishes 1 HEVC fMP4 segment (false ready!), then closes.
          al4kChild = child
          const init = `init_${run}.mp4`
          const segment = `segment_${run}_000000000.${ext}`
          await writeFile(path.join(directory, init), 'init-bytes')
          await writeFile(path.join(directory, segment), 'hevc-cached-gop')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="${init}"\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
          return
        }
        if (ratio === '14000' && host === 'tx.flv.huya.com' && spawned.filter(s => s.ratio === '14000' && s.host === 'tx.flv.huya.com').length === 1) {
          // Run 3: 2K on TX fails pre-publish with 403 -> must rotate to 2K/HS instead of bouncing back to 4K!
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
          return
        }
        // Run 4 (2K/HS) and subsequent 2K reconnects succeed cleanly with AVC TS segments.
        if (ratio === '14000' && host === 'hs.flv.huya.com' && !hs2kChild) hs2kChild = child
        const segment = `segment_${run}_000000000.${ext}`
        await writeFile(path.join(directory, segment), 'avc-video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 10, deleteGraceMs: 0,
    })
    const events: BufferState[] = []
    const h = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(pageHtml),
      buffer: manager,
      mediaInput: async (url) => ({
        url,
        proxyUrl: '',
        // Ensure TX's instant 0-segment EOF still reports observedMedia via final readBytes sampling!
        readBytes: () => 1_213_569,
      }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    const unsub = h.acquisition.subscribe(s => { if (s.role === 'official') events.push(s) })
    try {
      const initial = await h.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '20000', videoCodec: 'hevc' } })
      const initialUrl = initial.ok ? initial.stream.url : ''
      const initialGen = initial.ok ? initial.stream.bufferGeneration : 0

      // Immediately kill AL 4K (stale-cache burst EOF before stabilizing).
      al4kChild!.emit('close', 0)

      // Must immediately step down to 2K (zero wasted 4K retries!), rotate 2K/TX -> 2K/HS,
      // rotate buffer URL + bump bufferGeneration, clear videoCodec, and emit auth-denial notice.
      await vi.waitFor(() => expect(h.acquisition.describe('official')?.quality).toBe('14000'))
      const downgraded = h.acquisition.describe('official')!
      expect(downgraded.videoCodec).toBeUndefined()
      expect(downgraded.url).not.toBe(initialUrl)
      expect(downgraded.bufferGeneration).toBeGreaterThan(initialGen!)
      expect(downgraded.notes).toEqual(['虎牙拒绝播放 4K，已自动切换为 2K。请在官网确认该画质的观看权限'])
      expect(spawned.map(s => `${s.host}:${s.ratio}`)).toEqual([
        'tx.flv.huya.com:20000',
        'hs.flv.huya.com:20000',
        'al.flv.huya.com:20000',
        'tx.flv.huya.com:14000',
        'hs.flv.huya.com:14000',
      ])
      await vi.waitFor(() => expect(events.some(e => e.stream?.quality === '14000' && e.stream?.bufferGeneration === downgraded.bufferGeneration)).toBe(true))

      // Subsequent reconnect after 2K is active must stay pinned on 2K (never bounce back to 4K).
      hs2kChild!.emit('close', 1)
      await vi.waitFor(() => expect(spawned.length).toBeGreaterThanOrEqual(6))
      expect(spawned[5]!.ratio).toBe('14000')
    } finally {
      unsub()
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('grants one bounded post-publish 4K->2K fallback pass at finite reconnectAttempts limit and ignores pure DNS failures', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-huya-4k-budget-'))
    const token = 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct'
    const pageHtml = huyaPage()
      .replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
        { sCdnType: 'TX', iWebPriorityRate: 300, sStreamName: 'stream-a', sFlvUrl: 'http://tx.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'HS', iWebPriorityRate: 200, sStreamName: 'stream-b', sFlvUrl: 'http://hs.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
      ])}`)
      .replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
        { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
        { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1 },
      ])}`)

    // Subcase 1: finite reconnectAttempts=1 -> Run 0 TX 4K EOF, Run 1 HS 4K publishes then EOFs ->
    // BufferManager grants bounded fallback budget -> 2K/TX returns 403 -> rotates to 2K/HS and succeeds!
    let hs4kChild: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    const attempts1: Array<{ host: string; ratio: string }> = []
    const spawn1 = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const host = inputUrl.hostname
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      attempts1.push({ host, ratio })
      const child = Object.assign(new EventEmitter(), {
        pid: 4810 + attempts1.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      const ext = args.includes('fmp4') ? 'm4s' : 'ts'
      setImmediate(async () => {
        if (ratio === '20000') {
          if (attempts1.length === 1) {
            child.emit('close', 0)
            return
          }
          hs4kChild = child
          const init = `init_${run}.mp4`
          const segment = `segment_${run}_000000000.${ext}`
          await writeFile(path.join(directory, init), 'init')
          await writeFile(path.join(directory, segment), 'hevc')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="${init}"\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
          return
        }
        if (ratio === '14000' && host === 'tx.flv.huya.com') {
          // First 2K CDN returns 403 -> bounded fallback pass must still try backup 2K/HS!
          child.stderr.write('Server returned 403 Forbidden (access denied)\n')
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.${ext}`
        await writeFile(path.join(directory, segment), 'avc')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager1 = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn: spawn1, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 1, deleteGraceMs: 0,
    })
    const h1 = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(pageHtml),
      buffer: manager1,
      mediaInput: async (url) => ({ url, proxyUrl: '', readBytes: () => 500_000 }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: { ...DEFAULT_MEDIA_NETWORK, reconnectAttempts: 1 },
      }),
    })
    try {
      const initial = await h1.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '20000' } })
      // attempts is already 1 === reconnectAttempts(1); EOF must still trigger the bounded fallback pass to 2K
      // AND allow rotating past a 403 on 2K/TX onto healthy 2K/HS.
      hs4kChild!.emit('close', 0)
      await vi.waitFor(() => expect(h1.acquisition.describe('official')?.quality).toBe('14000'))
      expect(attempts1).toEqual([
        { host: 'tx.flv.huya.com', ratio: '20000' },
        { host: 'hs.flv.huya.com', ratio: '20000' },
        { host: 'tx.flv.huya.com', ratio: '14000' },
        { host: 'hs.flv.huya.com', ratio: '14000' },
      ])
    } finally {
      h1.acquisition.dispose()
      await manager1.dispose()
    }

    // Subcase 2: pure pre-segment DNS failures across all 4K CDNs must NOT falsely downgrade 4K to 2K.
    const preDnsRatios: string[] = []
    const spawnPreDns = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      preDnsRatios.push(inputUrl.searchParams.get('ratio') ?? '0')
      const child = Object.assign(new EventEmitter(), {
        pid: 4860 + preDnsRatios.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      setImmediate(() => { child.emit('close', 1) })
      return child
    })
    const managerPreDns = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn: spawnPreDns, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 5, deleteGraceMs: 0,
    })
    const hPreDns = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(pageHtml),
      buffer: managerPreDns,
      mediaInput: async (url) => ({
        url,
        proxyUrl: '',
        readBytes: () => 0,
        readFailure: () => ({ stage: 'connect' as const, code: 'dns-failed', message: '域名解析失败' }),
      }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const failed = await hPreDns.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(failed.ok).toBe(false)
      expect(preDnsRatios).toEqual(['20000', '20000'])
    } finally {
      hPreDns.acquisition.dispose()
      await managerPreDns.dispose()
    }

    // Subcase 3: if pending fallback 2K vanishes from the room menu (unsupported-url) after 2K/TX fails pre-publish,
    // prepare() must immediately step down to the next available tier (原画) using availableQualities instead of looping on 2K.
    const pageWithOrigin = huyaPage()
      .replace(/"gameStreamInfoList": \[[^\]]*\]/, `"gameStreamInfoList": ${JSON.stringify([
        { sCdnType: 'TX', iWebPriorityRate: 300, sStreamName: 'stream-a', sFlvUrl: 'http://tx.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
        { sCdnType: 'HS', iWebPriorityRate: 200, sStreamName: 'stream-b', sFlvUrl: 'http://hs.flv.huya.com/src', sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: token },
      ])}`)
      .replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
        { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
        { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1 },
        { iBitRate: 0, sDisplayName: '原画', iCodecType: 0 },
      ])}`)
    const pageWithout2k = pageWithOrigin.replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 0 },
    ])}`)
    let drop2kFromMenu = false
    let hs4kChild3: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    const ratios3: string[] = []
    const spawn3 = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      ratios3.push(ratio)
      const child = Object.assign(new EventEmitter(), {
        pid: 4880 + ratios3.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      const ext = args.includes('fmp4') ? 'm4s' : 'ts'
      setImmediate(async () => {
        if (ratio === '20000') {
          if (ratios3.length === 1) { child.emit('close', 0); return }
          hs4kChild3 = child
          const init = `init_${run}.mp4`
          const segment = `segment_${run}_000000000.${ext}`
          await writeFile(path.join(directory, init), 'init')
          await writeFile(path.join(directory, segment), 'hevc')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="${init}"\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
          return
        }
        if (ratio === '14000') {
          drop2kFromMenu = true
          child.emit('close', 0)
          return
        }
        const segment = `segment_${run}_000000000.${ext}`
        await writeFile(path.join(directory, segment), 'avc')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager3 = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn: spawn3, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 6, deleteGraceMs: 0,
    })
    const h3 = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(drop2kFromMenu ? pageWithout2k : pageWithOrigin),
      buffer: manager3,
      mediaInput: async (url) => ({ url, proxyUrl: '', readBytes: () => 500_000 }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const initial = await h3.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '20000' } })
      hs4kChild3!.emit('close', 0)
      await vi.waitFor(() => expect(h3.acquisition.describe('official')?.quality).toBe('0'))
      expect(ratios3).toEqual(['20000', '20000', '14000', '0'])
      expect(h3.acquisition.describe('official')?.notes).toEqual(['虎牙 4K 暂不可用，已自动切换为 原画'])
    } finally {
      h3.acquisition.dispose()
      await manager3.dispose()
    }

    // Subcase 3b: if both 4K and pending 2K vanish and no non-restricted fallback candidate remains,
    // reconnect must fail fast (non-retryable) even under reconnectAttempts=0 instead of looping forever.
    const pageOnlyVipLeft = pageWithOrigin.replace(/"vMultiStreamInfo": \[[^\]]*\]/, `"vMultiStreamInfo": ${JSON.stringify([
      { iBitRate: 22000, sDisplayName: '4KVIP', iCodecType: 1 },
    ])}`)
    let dropAllPlayable = false
    let hs4kChild3b: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    const ratios3b: string[] = []
    const spawn3b = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      ratios3b.push(ratio)
      const child = Object.assign(new EventEmitter(), {
        pid: 4895 + ratios3b.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      const ext = args.includes('fmp4') ? 'm4s' : 'ts'
      setImmediate(async () => {
        if (ratio === '20000') {
          if (ratios3b.length === 1) { child.emit('close', 0); return }
          hs4kChild3b = child
          const init = `init_${run}.mp4`
          const segment = `segment_${run}_000000000.${ext}`
          await writeFile(path.join(directory, init), 'init')
          await writeFile(path.join(directory, segment), 'hevc')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="${init}"\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
          return
        }
        dropAllPlayable = true
        child.emit('close', 0)
      })
      return child
    })
    const manager3b = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn: spawn3b, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 10, deleteGraceMs: 0,
    })
    const h3b = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(dropAllPlayable ? pageOnlyVipLeft : pageWithOrigin),
      buffer: manager3b,
      mediaInput: async (url) => ({ url, proxyUrl: '', readBytes: () => 500_000 }),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const initial = await h3b.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '20000' } })
      hs4kChild3b!.emit('close', 0)
      await vi.waitFor(() => expect(manager3b.stateOf('official')?.state).toBe('failed'))
      expect(manager3b.stateOf('official')?.failure).toMatchObject({ code: 'source-resolve-failed', nonRetryable: true })
      expect(ratios3b).toEqual(['20000', '20000', '14000'])
    } finally {
      h3b.acquisition.dispose()
      await manager3b.dispose()
    }

    // Subcase 4: pure local DNS failures after 4K starts must NOT falsely downgrade 4K to 2K.
    const ratios2: string[] = []
    let runCount2 = 0
    let firstChild2: (BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }) | undefined
    const spawn2 = vi.fn((_file: string, args: string[]) => {
      const inputUrl = new URL(args[args.indexOf('-i') + 1]!)
      const ratio = inputUrl.searchParams.get('ratio') ?? '0'
      ratios2.push(ratio)
      runCount2++
      const currentRun = runCount2
      const child = Object.assign(new EventEmitter(), {
        pid: 4910 + currentRun, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (currentRun === 1 || currentRun >= 4) {
          if (currentRun === 1) firstChild2 = child
          const init = `init_${run}.mp4`
          const segment = `segment_${run}_000000000.m4s`
          await writeFile(path.join(directory, init), 'init')
          await writeFile(path.join(directory, segment), 'hevc')
          await writeFile(manifest, `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="${init}"\n#EXTINF:4,\n${segment}\n`)
          child.stdout.write('frame=60\nout_time_us=4000000\n')
          return
        }
        // Runs 2 & 3 fail with local DNS error before receiving any media bytes.
        child.emit('close', 1)
      })
      return child
    })
    const manager2 = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn: spawn2, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 5, deleteGraceMs: 0,
    })
    let mediaCall = 0
    const h2 = harness({
      fetchImpl: async (input: string | URL | Request) => String(input).startsWith('https://wup.huya.com')
        ? new Response('wup down', { status: 503 }) : new Response(pageHtml),
      buffer: manager2,
      mediaInput: async (url) => {
        const call = ++mediaCall
        return {
          url,
          proxyUrl: '',
          readBytes: () => 0,
          readFailure: () => (call === 2 || call === 3)
            ? { stage: 'connect' as const, code: 'dns-failed', message: '域名解析失败' }
            : undefined,
        }
      },
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const initial = await h2.acquisition.resolve('825801', 'huya', 'official', undefined, false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '20000' } })
      firstChild2!.emit('close', 1)
      await vi.waitFor(() => expect(ratios2.length).toBeGreaterThanOrEqual(4))
      expect(ratios2.slice(0, 4)).toEqual(['20000', '20000', '20000', '20000'])
      expect(h2.acquisition.describe('official')?.quality).toBe('20000')
    } finally {
      h2.acquisition.dispose()
      await manager2.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('intercepts upward quality jumps returned during Bilibili pre-first-segment reconnect prepare() and continues downgrading to 80', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-bili-reconnect-cap-'))
    let qn150Calls = 0
    const spawnedUrls: string[] = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = args[args.indexOf('-i') + 1]!
      spawnedUrls.push(inputUrl)
      const child = Object.assign(new EventEmitter(), {
        pid: 4520 + spawnedUrls.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (inputUrl.includes('/250.flv')) {
          child.stderr.write('Unknown decoder / could not find codec parameters\n')
          child.emit('close', 1)
          return
        }
        if (inputUrl.includes('/150.m3u8')) {
          // Transient disconnect before first segment -> triggers pre-segment reconnect prepare() for 150!
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 3, deleteGraceMs: 0,
    })
    const gQnDesc = [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }, { qn: 80, desc: '流畅' }]
    const h = harness({
      buffer: manager,
      fetchImpl: async (input: string | URL | Request) => {
        const qn = new URL(String(input)).searchParams.get('qn') ?? ''
        if (qn === '250') {
          return Response.json({
            code: 0,
            data: {
              live_status: 1,
              playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_stream', format: [{ format_name: 'flv', codec: [{ codec_name: 'hevc', current_qn: 250, accept_qn: [80, 150, 250, 400], base_url: '/250.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } },
            },
          })
        }
        if (qn === '150') {
          qn150Calls += 1
          if (qn150Calls === 1) {
            return Response.json({
              code: 0,
              data: {
                live_status: 1,
                playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 150, accept_qn: [80, 150, 250, 400], base_url: '/150.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } },
              },
            })
          }
          // Pre-segment reconnect for 150 unexpectedly returns upward 400 (> 250 cap)!
          return Response.json({
            code: 0,
            data: {
              live_status: 1,
              playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [{ codec_name: 'hevc', current_qn: 400, accept_qn: [80, 150, 250, 400], base_url: '/400-upward.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } },
            },
          })
        }
        return Response.json({
          code: 0,
          data: {
            live_status: 1,
            playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 80, accept_qn: [80, 150, 250, 400], base_url: '/80.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } },
          },
        })
      },
    })
    try {
      const res = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(res).toMatchObject({ ok: true, stream: { quality: '80' } })
      // Upward 400 returned during pre-segment reconnect MUST NEVER be spawned into FFmpeg!
      expect(spawnedUrls.some(url => url.includes('/400-upward.m3u8'))).toBe(false)
      expect(spawnedUrls.some(url => url.includes('/80.m3u8'))).toBe(true)
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('intercepts bounce-back to previously failed Bilibili quality 250 during 150 pre-first-segment reconnect and downgrades to 80', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-bili-bounceback-'))
    let qn150Calls = 0
    const spawnedUrls: string[] = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = args[args.indexOf('-i') + 1]!
      spawnedUrls.push(inputUrl)
      const child = Object.assign(new EventEmitter(), {
        pid: 4540 + spawnedUrls.length, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        if (inputUrl.includes('/250.flv')) {
          child.stderr.write('Unknown decoder / could not find codec parameters\n')
          child.emit('close', 1)
          return
        }
        if (inputUrl.includes('/150.m3u8')) {
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 3, deleteGraceMs: 0,
    })
    const gQnDesc = [{ qn: 250, desc: '超清' }, { qn: 150, desc: '高清' }, { qn: 80, desc: '流畅' }]
    const h = harness({
      buffer: manager,
      fetchImpl: async (input: string | URL | Request) => {
        const qn = new URL(String(input)).searchParams.get('qn') ?? ''
        if (qn === '250') {
          return Response.json({
            code: 0,
            data: { live_status: 1, playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_stream', format: [{ format_name: 'flv', codec: [{ codec_name: 'hevc', current_qn: 250, accept_qn: [80, 150, 250], base_url: '/250.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } } },
          })
        }
        if (qn === '150') {
          qn150Calls += 1
          if (qn150Calls === 1) {
            return Response.json({
              code: 0,
              data: { live_status: 1, playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 150, accept_qn: [80, 150, 250], base_url: '/150.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } } },
            })
          }
          // Pre-segment reconnect for 150 bounces back to previously failed quality 250!
          return Response.json({
            code: 0,
            data: { live_status: 1, playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 250, accept_qn: [80, 150, 250], base_url: '/250-bounce.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } } },
          })
        }
        return Response.json({
          code: 0,
          data: { live_status: 1, playurl_info: { playurl: { g_qn_desc: gQnDesc, stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: 80, accept_qn: [80, 150, 250], base_url: '/80.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } } },
        })
      },
    })
    try {
      const res = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(res).toMatchObject({ ok: true, stream: { quality: '80' } })
      expect(spawnedUrls.some(url => url.includes('/250-bounce.m3u8'))).toBe(false)
      expect(spawnedUrls.some(url => url.includes('/80.m3u8'))).toBe(true)
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('does not install stopped B into activeSlots when a synchronous commit() snapshot observer re-entrantly calls stop()', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-reentrant-commit-stop-'))
    const spawn = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4560, stderr: new PassThrough(), stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      setImmediate(async () => {
        const segment = `segment_${run}_000000000.ts`
        await writeFile(path.join(directory, segment), 'video-bytes')
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir, ffmpegPath: 'fake-ffmpeg', spawn, killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15, backoffMs: [10], maxReconnects: 1, deleteGraceMs: 0,
    })
    const fetchImpl = async (input: string | URL | Request) => {
      const qn = Number(new URL(String(input)).searchParams.get('qn') ?? '250')
      return Response.json({
        code: 0,
        data: {
          live_status: 1,
          playurl_info: { playurl: { g_qn_desc: [{ qn: 400, desc: '蓝光' }, { qn: 250, desc: '超清' }], stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', current_qn: qn, accept_qn: [250, 400], base_url: `/q-${qn}.m3u8`, url_info: [{ host: 'https://cdn.bilivideo.com' }] }] }] }] } },
        },
      })
    }
    const h = harness({ fetchImpl, buffer: manager })
    let reentrantStopPromise: Promise<void> | undefined
    let armed = false
    const unsubSnap = manager.subscribeSnapshots((role, snap) => {
      if (armed && role === 'official' && snap) {
        armed = false
        // Synchronously re-enter stop() right inside staged.commit()'s notifySnapshot callback!
        reentrantStopPromise = h.acquisition.stop('official')
      }
    })
    try {
      const a = await h.acquisition.resolve('123456', 'bilibili', 'official', '250')
      expect(a).toMatchObject({ ok: true, stream: { quality: '250' } })
      armed = true
      const b = await h.acquisition.switchQuality('official', '400')
      await reentrantStopPromise
      expect(b.ok).toBe(false)
      expect(h.acquisition.describe('official')).toBeNull()
      expect(manager.snapshot('official')).toBeNull()
    } finally {
      unsubSnap()
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it.each(['bilibili', 'huya'] as const)('uses anonymous %s metadata when logout invalidates the cookie read', async platform => {
    const requests: Array<string | null> = []
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requests.push(new Headers(init?.headers).get('Cookie'))
      return platform === 'bilibili' ? Response.json(biliPayload) : new Response(huyaPage())
    })
    const h = harness({ fetchImpl })
    let finish!: (value: string) => void
    h.logins.cookieHeader.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = h.acquisition.resolve('123456', platform, 'official', platform === 'bilibili' ? '150' : undefined)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(fetchImpl).not.toHaveBeenCalled()
    finish('')
    expect((await pending).ok).toBe(true)
    expect(requests.every(value => value === null)).toBe(true)
    expect(JSON.stringify(h.inputs)).not.toContain('Cookie')
    h.acquisition.dispose()
  })

  it.each(['bilibili', 'huya'] as const)('blocks cross-origin redirects for %s metadata carrying cookies', async platform => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'https://media-cdn.fixture.invalid/live' } }))
    const h = harness({ fetchImpl })
    h.logins.cookieHeader.mockResolvedValue('fixture_session=private-ticket')
    const result = await h.acquisition.resolve('123456', platform, 'official', platform === 'bilibili' ? '150' : undefined)
    expect(result).toMatchObject({ ok: false, failure: { code: 'upstream-error', reason: 'credentials-cross-origin' } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(h.buffer.start).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toMatch(/private-ticket|media-cdn\.fixture/)
    h.acquisition.dispose()
  })

  it('retains sensitive headers on same-origin redirects while keeping them out of media inputs', async () => {
    const calls: Array<{ url: string; cookie: string | null }> = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, cookie: new Headers(init?.headers).get('Cookie') })
      return calls.length === 1 ? new Response(null, { status: 302, headers: { Location: '/same-origin-metadata' } }) : Response.json(biliPayload)
    })
    const h = harness({ fetchImpl })
    h.logins.cookieHeader.mockResolvedValue('fixture_session=same-origin-ticket')
    expect((await h.acquisition.resolve('123456', 'bilibili', 'official', '150')).ok).toBe(true)
    expect(calls).toEqual([
      { url: entryUrl('bilibili'), cookie: 'fixture_session=same-origin-ticket' },
      { url: 'https://api.live.bilibili.com/same-origin-metadata', cookie: 'fixture_session=same-origin-ticket' },
    ])
    expect(JSON.stringify(h.inputs)).not.toMatch(/Cookie|fixture_session|same-origin-ticket/)
    h.acquisition.dispose()
  })

  it('preserves explicit Bilibili login-required failures and removes upstream details at the API boundary', async () => {
    const h = harness({ fetchImpl: async () => Response.json({ code: -101, message: 'SESSDATA=PRIVATE' }) })
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
    const result = await service.invoke('resolve', { input: '123456', platform: 'bilibili', role: 'official' })
    expect(result).toMatchObject({ ok: true, value: { ok: false, failure: { code: 'login-required', hint: expect.stringContaining('登录') } } })
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
    expect(result).toMatchObject({ ok: true, value: { ok: false, failure: { detail: { code: -101 } } } })
    expect(h.buffer.start).not.toHaveBeenCalled()
    service.dispose()
  })

  it('binds the cookie capability to the selected platform instead of exposing other platform accounts', async () => {
    const h = harness()
    const resolver = vi.spyOn(platformResolvers, 'resolveStream').mockImplementation(async (_input, deps) => {
      expect(await deps.cookieHeader!('huya', 'https://www.huya.com/123456')).toBe('')
      expect(h.logins.cookieHeader).not.toHaveBeenCalled()
      return { ok: false, failure: { code: 'unsupported-url', message: 'fixture' } }
    })
    try { await h.acquisition.resolve('123456', 'bilibili', 'official') }
    finally { resolver.mockRestore(); h.acquisition.dispose() }
  })

  it.each(['youtube', 'twitch', 'direct'] as const)('does not expose domestic cookie capability to %s resolvers', async platform => {
    const h = harness()
    const resolver = vi.spyOn(platformResolvers, 'resolveStream').mockImplementation(async (_input, deps) => {
      expect(deps.cookieHeader).toBeUndefined()
      return { ok: false, failure: { code: 'unsupported-url', message: 'fixture' } }
    })
    try {
      await h.acquisition.resolve('fixture', platform, 'official')
      expect(h.logins.cookieHeader).not.toHaveBeenCalled()
    } finally { resolver.mockRestore(); h.acquisition.dispose() }
  })
})

describe('confirmed Douyu selection pin', () => {
  it('keeps watch room, CDN and actual received bytes in main and replaces the metric generation on reconnect', async () => {
    let bytes = 0
    const h = harness({ resolveDouyuRoom: async () => ({ ok: true, identity: { room: '6979222', inputRoom: '6657' } }),
      mediaInput: async () => ({ url: 'http://127.0.0.1:12345/media/fixture', proxyUrl: '', readBytes: () => bytes }),
      fetchImpl: async input => Response.json(String(input).includes('getEncryption')
        ? { error: 0, data: { rand_str: 'seed', key: 'key', enc_time: 1, is_special: 0, enc_data: 'enc' } }
        : { error: 0, data: { rtmp_url: 'https://media.edgesrv.com/live', rtmp_live: 'stream.flv?signature=PRIVATE', rtmp_cdn: 'tct-h5', rate: 0 } }) })
    expect(await h.acquisition.resolve('6657', 'douyu', 'commentary')).toMatchObject({ ok: true })
    bytes = 1234
    const source = h.acquisition.watchSource('commentary')!
    expect(source).toMatchObject({ room: '6979222', cdn: 'tct-h5', bytes: 1234 })
    expect(h.acquisition.describe('commentary')).not.toHaveProperty('douyuWatchCdn')
    expect(JSON.stringify(source)).not.toContain('PRIVATE')
    await h.reconnect()
    expect(h.acquisition.watchSource('commentary')!.generation).not.toBe(source.generation)
    await h.acquisition.stop('commentary')
    expect(h.acquisition.watchSource('commentary')).toBeNull()
    h.acquisition.dispose()
  })

  it('retains the original input but pins reconnect and quality changes to the confirmed room', async () => {
    const room = vi.fn(async () => ({ ok: true as const, identity: { room: '6979222', inputRoom: '6657' } }))
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const seed = { rand_str: 'seed', key: 'key', enc_time: 1, is_special: 0, enc_data: 'enc' }
    const h = harness({ resolveDouyuRoom: room, fetchImpl: async (input, init) => {
      const url = String(input); requests.push({ url, init })
      return new Response(JSON.stringify(url.includes('getEncryption') ? { error: 0, data: seed } : { error: 0, data: {
        rtmp_url: 'https://media.edgesrv.com/live', rtmp_live: 'stream.flv', rate: 0, multirates: [{ rate: 0, name: '原画' }, { rate: 4, name: '高清' }],
      } }))
    } })
    const initial = await h.acquisition.resolve('6657', 'douyu', 'commentary')
    expect(initial).toMatchObject({ ok: true, stream: { channel: '6979222', danmakuRoom: '6979222', sourceRoom: '6979222' } })
    room.mockResolvedValue({ ok: true, identity: { room: '9999', inputRoom: '6657' } })
    await h.reconnect()
    expect(await h.acquisition.switchQuality('commentary', '4')).toMatchObject({ ok: true, stream: { channel: '6979222', sourceRoom: '6979222' } })
    expect(room).toHaveBeenCalledTimes(1)
    const play = requests.filter(request => request.url.includes('getH5PlayV1'))
    expect(play).toHaveLength(3)
    expect(play.every(request => request.url.endsWith('/6979222'))).toBe(true)
    const { buildDouyuAuth } = await import('../plugins/platform-douyu/src/backend/streamResolver')
    for (const request of play) {
      const body = new URLSearchParams(String(request.init?.body))
      expect(body.get('auth')).toBe(buildDouyuAuth('6979222', Number(body.get('tt')), seed))
    }
    expect(await h.acquisition.resolve('6657', 'douyu', 'commentary')).toMatchObject({ ok: true, stream: { channel: '9999' } })
    expect(room).toHaveBeenCalledTimes(2)
    h.acquisition.dispose()
  })

  it('recovers auto-upgraded Douyu 2K back to rate=0 if 2K fails on reconnect and stops re-requesting the vanished tier', async () => {
    const room = vi.fn(async () => ({ ok: true as const, identity: { room: '6979222', inputRoom: '6657' } }))
    const seed = { rand_str: 'seed', key: 'key', enc_time: 1, is_special: 0, enc_data: 'enc' }
    const ratesWith2k = [{ rate: 8, name: '2K超高清' }, { rate: 0, name: '原画1080P60' }, { rate: 4, name: '蓝光8M' }]
    let reject2k = false
    const requestedRates: string[] = []
    const h = harness({
      resolveDouyuRoom: room,
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('getEncryption')) return new Response(JSON.stringify({ error: 0, data: seed }))
        const rate = new URLSearchParams(String(init?.body)).get('rate') ?? '0'
        requestedRates.push(rate)
        if (reject2k && rate === '8') return new Response('forbidden', { status: 403 })
        return new Response(JSON.stringify({
          error: 0,
          data: {
            rtmp_url: 'https://media.edgesrv.com/live',
            rtmp_live: `stream_r${rate}.flv`,
            rate: Number(rate),
            multirates: ratesWith2k,
          },
        }))
      },
    })
    h.logins.cookieHeader.mockImplementation(async (platform) => platform === 'douyu' ? 'acf_uid=1' : '')
    const initial = await h.acquisition.resolve('6657', 'douyu', 'commentary', undefined, false, undefined, undefined, undefined, true)
    expect(initial).toMatchObject({ ok: true, stream: { quality: '8' } })
    expect(requestedRates).toEqual(['0', '8'])

    // Mid-stream 2K becomes forbidden on reconnect: must fall back cleanly to rate=0 and persist rate=0 for subsequent reconnects.
    reject2k = true
    requestedRates.length = 0
    const reconnected = await h.reconnect()
    reconnected.onRunPublished?.({ url: 'app://app/buffer/session/commentary/gen-2/index.m3u8', generation: 'gen-2', containerRotated: false })
    expect(requestedRates).toEqual(['8', '0'])
    expect(h.acquisition.describe('commentary')).toMatchObject({ quality: '0' })

    requestedRates.length = 0
    await h.reconnect()
    expect(requestedRates).toEqual(['0'])
    h.acquisition.dispose()
  })
})

describe('audit regressions: signal isolation, release hygiene, YouTube fallback and audio-only readiness', () => {
  it('keeps the active stream signal and mediaRelease intact when a candidate replacement fails resolution', async () => {
    const signals: AbortSignal[] = []
    const releases: ReturnType<typeof vi.fn>[] = []
    const mediaInput = vi.fn(async (_url: string, _headers: Record<string, string> | undefined, network: { signal?: AbortSignal }) => {
      if (network.signal) signals.push(network.signal)
      const release = vi.fn()
      releases.push(release)
      return { url: `http://127.0.0.1:4321/media/${releases.length}`, proxyUrl: '', release }
    })
    const h = harness({
      mediaInput,
      network: () => ({ route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }),
    })
    const active = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    expect(active.ok).toBe(true)
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(false)

    // Candidate replacement fails during resolution: the playing stream must stay completely intact.
    h.runYtDlp.mockRejectedValueOnce(new Error('not currently live'))
    const failed = await h.acquisition.resolve('https://www.youtube.com/watch?v=klmnopqrstu', 'youtube', 'official')
    expect(failed.ok).toBe(false)
    expect(signals[0]!.aborted).toBe(false)
    expect(releases[0]).not.toHaveBeenCalled()

    // Reconnecting the still-playing stream continues on its unaborted signal and releases its prior gateway token.
    const reconnected = await h.reconnect()
    expect(reconnected.network?.signal?.aborted).toBe(false)
    expect(releases[0]).toHaveBeenCalledTimes(1)
    expect(releases[1]).not.toHaveBeenCalled()

    // Switching to a local fixture releases the active media input and aborts its controller.
    expect((await h.acquisition.resolve('/test-sources/official.mp4', 'direct', 'official')).ok).toBe(true)
    expect(signals[0]!.aborted).toBe(true)
    expect(releases[1]).toHaveBeenCalledTimes(1)
    h.acquisition.dispose()
  })

  it('releases media inputs cleanly on stop, dispose and cancellation during readiness', async () => {
    const releases: ReturnType<typeof vi.fn>[] = []
    const mediaInput = vi.fn(async () => {
      const release = vi.fn()
      releases.push(release)
      return { url: `http://127.0.0.1:4321/media/${releases.length}`, proxyUrl: '', release }
    })
    const h = harness({ mediaInput })

    // stop() releases active selection.
    expect((await h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official')).ok).toBe(true)
    await h.acquisition.stop('official')
    expect(releases[0]).toHaveBeenCalledTimes(1)

    // Cancellation while waiting for readiness releases the newly registered media input.
    let started = false
    h.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare()
      started = true
      return { url: 'app://app/buffer/pending/index.m3u8' }
    })
    const pending = h.acquisition.resolve('https://8.8.8.8/live2.flv', 'direct', 'official')
    await vi.waitFor(() => expect(started).toBe(true))
    await h.acquisition.stop('official')
    expect((await pending).ok).toBe(false)
    expect(releases[1]).toHaveBeenCalledTimes(1)

    // dispose() releases remaining active selections.
    expect((await h.acquisition.resolve('https://8.8.8.8/live3.flv', 'direct', 'commentary')).ok).toBe(true)
    h.acquisition.dispose()
    expect(releases[2]).toHaveBeenCalledTimes(1)
  })

  it('maps <=1080p adaptive YouTube itags to height selectors during hlsOnly fallback and catches fallback resolve errors', async () => {
    const h = harness()
    const adaptive1080 = {
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
        { format_id: '303', protocol: 'https', height: 1080, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=303' },
        { format_id: '247', protocol: 'https', height: 720, fps: 30, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=247' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    const hlsOnly = {
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
      ],
    }
    h.runYtDlp.mockResolvedValueOnce(adaptive1080)
    const opened = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '303')
    expect(opened).toMatchObject({ ok: true, stream: { quality: '303' } })

    // Trigger hlsOnly recovery on adaptive 1080p itag '303': must map to '1080p' HLS ('301') instead of failing.
    h.runYtDlp.mockResolvedValueOnce(hlsOnly)
    const recovered = await h.reconnect(true)
    expect(recovered.adaptive).toBeUndefined()
    expect(recovered.url).toContain('/1080.m3u8')
    expect(recovered.qualityHeight).toBe(1080)

    // When a previously advertised adaptive id disappears and the fallback resolve throws, return structured failure rather than throwing.
    h.runYtDlp.mockResolvedValueOnce(hlsOnly)
    h.runYtDlp.mockRejectedValueOnce(new StreamFailureError({ stage: 'proxy', code: 'proxy-unreachable', message: '无法连接取流代理' }))
    const failedFallback = await h.acquisition.switchQuality('official', '303')
    expect(failedFallback).toMatchObject({ ok: false, failure: { stage: 'proxy', reason: 'proxy-unreachable' } })
    h.acquisition.dispose()
  })

  it('accepts audio-only buffered streams and marks likely non-AAC direct URLs to skip aac_adtstoasc', async () => {
    const h = harness()
    h.buffer.start.mockImplementationOnce(async (role, prepare) => {
      h.inputs.push(await prepare())
      h.emit({ role, state: 'buffering', hasVideo: false, audioOnly: true, completeSegments: 1, seconds: 2 })
      return { url: 'app://app/buffer/audio/index.m3u8' }
    })
    const result = await h.acquisition.resolve('https://8.8.8.8/radio.webm', 'direct', 'official')
    expect(result.ok).toBe(true)
    expect(h.inputs[0]).toMatchObject({ fmp4: true, aacAdtsToAsc: false })
    h.acquisition.dispose()
  })

  it('aborts an in-flight proactive refreshAdaptive extraction when the puller signal aborts', async () => {
    const h = harness()
    const adaptive1440 = {
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
        { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    h.runYtDlp.mockResolvedValueOnce(adaptive1440)
    const opened = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '308')
    expect(opened.ok).toBe(true)
    const refreshAdaptive = h.inputs[0]?.refreshAdaptive
    expect(refreshAdaptive).toBeTypeOf('function')

    let observedSignal: AbortSignal | undefined
    h.runYtDlp.mockImplementationOnce((_url?: string, _retry?: boolean, network?: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
      observedSignal = network?.signal
      network?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const pullerController = new AbortController()
    const refreshing = refreshAdaptive!(pullerController.signal)
    await vi.waitFor(() => expect(observedSignal).toBeDefined())
    expect(observedSignal!.aborted).toBe(false)
    pullerController.abort()
    expect(observedSignal!.aborted).toBe(true)
    await expect(refreshing).resolves.toBeUndefined()
    h.acquisition.dispose()
  })

  it.each([
    ['YouTube cookies invalidated Cookie=SECRET', 'cookies-invalidated', 'YouTube 登录状态已失效，请重新登录'],
    ['Sign in to confirm you are not a bot Cookie=SECRET', 'bot-check', 'YouTube 要求验证不是机器人，当前网络暂时不能观看'],
    ['Join this channel to get access to members-only content Cookie=SECRET', 'members-only', '此直播仅限频道会员观看'],
    ['Sign in to confirm your age Cookie=SECRET', 'age-restricted', '此直播有年龄限制'],
    ['This video is not available in your country Cookie=SECRET', 'geo-restricted', '此直播在当前网络所在的地区不可观看'],
    ['Private video. Sign in if you have been granted access Cookie=SECRET', 'private', '此直播未公开，无法观看'],
    ['YouTube sign in required Cookie=SECRET', 'sign-in', 'YouTube 要求登录后才能观看此直播'],
    ['The channel is not currently live Cookie=SECRET', 'not-live', '直播当前未开始或受限制'],
  ] as const)('preserves deterministic refusal reason %s on reconnect prepare() without leaking secrets', async (rawError, expectedCode, expectedMessage) => {
    const h = harness()
    expect((await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official')).ok).toBe(true)
    h.runYtDlp.mockRejectedValueOnce(new Error(rawError))
    const err = await h.reconnect().catch((error: unknown) => error)
    expect(err).toBeInstanceOf(StreamFailureError)
    expect(err).toMatchObject({
      failure: {
        stage: 'resolve',
        code: expectedCode,
        message: expectedMessage,
      },
    })
    expect(JSON.stringify(err)).not.toContain('SECRET')
    h.acquisition.dispose()
  })

  it('guards zero startupTimeoutMs against hung candidates while allowing progressing streams and keeping healthy staged streams intact', async () => {
    vi.useFakeTimers()
    try {
      // Case 1: Hung candidate with startupTimeoutMs: 0 fails after bounded no-progress watchdog (never hangs forever).
      let markHungStarted!: () => void
      const hungStarted = new Promise<void>(resolve => { markHungStarted = resolve })
      const hHung = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      hHung.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hHung.emit({ role, state: 'starting', seconds: 0 })
        markHungStarted()
        return { url: 'app://app/buffer/hung/index.m3u8' }
      })
      const hungOp = hHung.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official')
      await hungStarted
      await vi.advanceTimersByTimeAsync(59_999)
      expect(hHung.buffer.stop).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(await hungOp).toMatchObject({ ok: false, failure: { stage: 'playback-not-ready', reason: 'first-video-timeout' } })
      expect(hHung.buffer.stop).toHaveBeenCalledWith('official')
      hHung.acquisition.dispose()

      // Case 2: Slowly progressing stream with startupTimeoutMs: 0 resets watchdog on each new segment and succeeds past 60s total.
      let markSlowStarted!: () => void
      const slowStarted = new Promise<void>(resolve => { markSlowStarted = resolve })
      const hSlow = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      hSlow.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hSlow.emit({ role, state: 'starting', seconds: 0 })
        markSlowStarted()
        return { url: 'app://app/buffer/slow/index.m3u8' }
      })
      const slowOp = hSlow.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      await slowStarted
      await vi.advanceTimersByTimeAsync(45_000)
      hSlow.emit({ role: 'official', state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
      await vi.advanceTimersByTimeAsync(45_000)
      hSlow.emit({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 2, seconds: 4 })
      expect(await slowOp).toMatchObject({ ok: true, stream: { quality: '301' } })
      hSlow.acquisition.dispose()

      // Case 3: Staged switch with startupTimeoutMs: 0 whose candidate hangs/stalls discards candidate and leaves healthy active stream untouched.
      const discarded = vi.fn(async () => {})
      let stagedAttempts = 0
      const stageWaiters: Array<() => void> = []
      const stageReached = (n: number) => stagedAttempts >= n
        ? Promise.resolve()
        : new Promise<void>(resolve => { stageWaiters.push(() => { if (stagedAttempts >= n) resolve() }) })
      const signals: AbortSignal[] = []
      const mediaInput = vi.fn(async (_url: string, _headers: Record<string, string> | undefined, network: { signal?: AbortSignal }) => {
        if (network.signal) signals.push(network.signal)
        return { url: `http://127.0.0.1:4321/media/${signals.length}`, proxyUrl: '' }
      })
      const hStaged = harness({
        mediaInput,
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct', fallbackDirect: false, startupTimeoutMs: 0 },
        }),
      })
      ;(hStaged.buffer as unknown as { stage: unknown }).stage = vi.fn(async (role, prepare, onState) => {
        await prepare()
        stagedAttempts++
        onState?.({ role, state: 'reconnecting', seconds: 0, failure: { stage: 'connect', code: 'connection-timeout', message: '网络连接超时' } })
        for (const notify of [...stageWaiters]) notify()
        return {
          generation: `staged-gen-${stagedAttempts}`,
          url: `app://app/buffer/staged-${stagedAttempts}/index.m3u8`,
          commit: vi.fn(),
          discard: discarded,
        }
      })
      const active = await hStaged.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      expect(active).toMatchObject({ ok: true, stream: { quality: '301' } })
      const switched = hStaged.acquisition.switchQuality('official', '300')
      // First staged attempt (from cache) times out at 60s -> evicts cache -> fresh retry also times out at 60s.
      await stageReached(1)
      await vi.advanceTimersByTimeAsync(60_000)
      await stageReached(2)
      await vi.advanceTimersByTimeAsync(60_000)
      const switchResult = await switched
      expect(switchResult).toMatchObject({ ok: false, failure: { stage: 'connect', reason: 'connection-timeout' } })
      expect(discarded).toHaveBeenCalledTimes(2)
      expect(signals[0]!.aborted).toBe(false)
      expect(hStaged.acquisition.describe('official')).toMatchObject({ quality: '301' })
      hStaged.acquisition.dispose()

      // Case 4: Deterministic refusal on reconnecting during candidate startup fails fast without waiting for watchdog.
      const hRefused = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      hRefused.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hRefused.emit({
          role,
          state: 'reconnecting',
          seconds: 0,
          failure: { stage: 'resolve', code: 'cookies-invalidated', message: 'YouTube 登录状态已失效，请重新登录' },
        })
        return { url: 'app://app/buffer/refused/index.m3u8' }
      })
      const refusedRes = await hRefused.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      expect(refusedRes).toMatchObject({ ok: false, failure: { code: 'restricted', reason: 'cookies-invalidated' } })
      hRefused.acquisition.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fast-starts YouTube 1080p preference with adaptive=false, caches HLS switches, and triggers adaptive extraction on demand', async () => {
    const hlsOnlyMetadata = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
      ],
    }
    const adaptiveMetadata = {
      ...hlsOnlyMetadata,
      formats: [
        ...hlsOnlyMetadata.formats,
        { format_id: '308', protocol: 'https', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=308' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    const runYtDlp = vi.fn(async (_url: string, adaptive?: boolean) => (adaptive ? adaptiveMetadata : hlsOnlyMetadata))
    const h = harness({ runYtDlp })

    // 1. Default 1080p preference fast-starts with adaptive=false (skips PO provider & web supplementary extraction).
    const initial = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1080p', false)
    expect(initial).toMatchObject({ ok: true, stream: { quality: '301' } })
    expect(runYtDlp).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/watch?v=abcdefghijk', false, expect.any(Object))

    // 2. Switching to another HLS tier (720p) hits the warm HLS cache without invoking yt-dlp.
    const switchedHls = await h.acquisition.switchQuality('official', '300')
    expect(switchedHls).toMatchObject({ ok: true, stream: { quality: '300' } })
    expect(runYtDlp).toHaveBeenCalledTimes(1)

    // 3. Requesting 1440p adaptive on demand triggers adaptive=true extraction.
    const upgraded = await h.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1440p', true)
    expect(upgraded).toMatchObject({ ok: true, stream: { quality: '308' } })
    expect(runYtDlp).toHaveBeenNthCalledWith(2, 'https://www.youtube.com/watch?v=abcdefghijk', true, expect.any(Object))

    // 4. Adaptive-only broadcast under 1080p preference falls back once from adaptive=false to adaptive=true and delivers 1080p adaptive.
    const adaptiveOnly = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter(format => format.protocol === 'https') }
    const emptyFormats = { is_live: true, id: 'abcdefghijk', live_status: 'is_live', formats: [] }
    const runAdaptiveOnly = vi.fn(async (_url: string, adaptive?: boolean) => (adaptive ? adaptiveOnly : emptyFormats))
    const hFallback = harness({ runYtDlp: runAdaptiveOnly })
    const recovered = await hFallback.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1080p', false)
    expect(recovered).toMatchObject({ ok: true, stream: { quality: '248' } })
    expect(runAdaptiveOnly.mock.calls.map(call => call[1])).toEqual([false, true])

    h.acquisition.dispose()
    hFallback.acquisition.dispose()
  })

  it('invalidates the YouTube quality-switch cache on account logout/login, external account change, and effective egress route change', async () => {
    let youtubeStatus: LoginStatus['youtube'] = {
      loggedIn: true,
      loginSource: 'official',
      nickname: 'account-a',
      cookieCount: 5,
      authKeysPresent: ['LOGIN_INFO', 'SAPISID'],
      expiresAt: 2_000_000_000,
      hasSessionCookies: true,
    }
    let effectiveRoute: { kind: 'direct' | 'http' | 'socks5'; proxyUrl?: string } = {
      kind: 'http',
      proxyUrl: 'http://127.0.0.1:7890/',
    }
    let authRev = 1
    let runnerCalls = 0
    let authCtrl = new AbortController()
    const runner = new YtDlpRunner({
      electronPath: '/fixture/electron.exe',
      networkRuntimePath: path.resolve('electron/networkRuntime.cjs'),
      spawn: (() => {
        runnerCalls++
        // Simulate mid-extraction freshness cookie rotation adding a cookie while auth identity stays unchanged.
        if (runnerCalls === 1) youtubeStatus = { ...youtubeStatus, cookieCount: youtubeStatus.cookieCount + 1 }
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify({
            metadata: { id: 'abcdefghijk', is_live: true, live_status: 'is_live' },
            formats: [
              { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/live.m3u8?signature=PRIVATE' },
              { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/low.m3u8' },
            ],
          })))
          child.emit('close', 0)
        })
        return child
      }) as never,
      cookies: {
        withTemporaryCookies: async (_platform, cb) => cb('/private/yt-cookies.txt', {
          invalidate: () => {},
          sync: () => ({ hadAuth: true, hasAuth: true }),
          signal: authCtrl.signal,
        }),
      },
      env: {},
      settings: { ytdlpPath: process.execPath },
      toolContext: {},
    })
    const h = harness({
      runYtDlp: (url, adaptive, net, diag) => runner.resolve(url, adaptive, net, diag),
      network: () => ({
        route: async () => effectiveRoute,
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: '' },
      }),
    })
    ;(h.logins as unknown as { youtubeAuthRevision?: () => number }).youtubeAuthRevision = () => authRev
    h.logins.loginStatus.mockImplementation(async () => {
      const empty = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
      return { youtube: { ...youtubeStatus }, twitch: { ...empty }, douyu: { ...empty }, bilibili: { ...empty }, huya: { ...empty }, douyin: { ...empty } }
    })

    try {
      expect((await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
      expect(runnerCalls).toBe(1)

      // Same account + same effective egress -> cache HIT!
      expect((await h.acquisition.switchQuality('official', '300')).ok).toBe(true)
      expect(runnerCalls).toBe(1)

      // 0. Freshness cookie rotation that changes cookieCount mid-extraction and between quality switches
      // without bumping youtubeAuthRevision MUST NOT discard extraction or invalidate cache.
      youtubeStatus = { ...youtubeStatus, cookieCount: youtubeStatus.cookieCount + 2 }
      expect((await h.acquisition.switchQuality('official', '301')).ok).toBe(true)
      expect(runnerCalls).toBe(1)

      // 1. Account logout invalidates cache immediately even if loginStatus stub did not change yet.
      await h.acquisition.logout('youtube')
      expect((await h.acquisition.switchQuality('official', '301')).ok).toBe(true)
      expect(runnerCalls).toBe(2)

      // 2. External account switch (e.g. browser cookie import changing revision/nickname/expiry) invalidates cache automatically.
      authRev++
      authCtrl.abort()
      authCtrl = new AbortController()
      youtubeStatus = { ...youtubeStatus, loginSource: 'browser-import', nickname: 'account-b', expiresAt: 2_100_000_000 }
      expect((await h.acquisition.switchQuality('official', '300')).ok).toBe(true)
      expect(runnerCalls).toBe(3)

      // 3. Effective egress change (system/PAC proxy changes while media.routing='platform' & proxyUrl='' stay identical) invalidates cache!
      effectiveRoute = { kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080/' }
      expect((await h.acquisition.switchQuality('official', '301')).ok).toBe(true)
      expect(runnerCalls).toBe(4)

      // Same new egress + same account -> cache HIT again!
      expect((await h.acquisition.switchQuality('official', '300')).ok).toBe(true)
      expect(runnerCalls).toBe(4)
    } finally {
      h.acquisition.dispose()
      await runner.dispose()
    }

    // 4. Credentialed extraction WITHOUT YtDlpRunner authSignal binding AND WITHOUT youtubeAuthRevision fails closed (skips cache).
    const hUnreliable = harness()
    hUnreliable.logins.loginStatus.mockImplementation(async () => {
      const empty = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
      return { youtube: { ...youtubeStatus }, twitch: { ...empty }, douyu: { ...empty }, bilibili: { ...empty }, huya: { ...empty }, douyin: { ...empty } }
    })
    expect((await hUnreliable.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
    expect((await hUnreliable.acquisition.switchQuality('official', '300')).ok).toBe(true)
    expect(hUnreliable.runYtDlp).toHaveBeenCalledTimes(2)
    hUnreliable.acquisition.dispose()

    // 5. Dynamic/PAC routing ('platform') WITHOUT YtDlpRunner extraction route binding fails closed (never substitutes post-hoc watch-URL probing).
    const hNoBindingPac = harness({
      network: () => ({
        route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: '' },
      }),
    })
    expect((await hNoBindingPac.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
    expect((await hNoBindingPac.acquisition.switchQuality('official', '300')).ok).toBe(true)
    expect(hNoBindingPac.runYtDlp).toHaveBeenCalledTimes(2)
    hNoBindingPac.acquisition.dispose()
  })

  it('preserves deterministic refusal reasons through real BufferManager classifyNetworkFailure for both staged switches and committed reconnects', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-acq-refusal-'))
    let childCount = 0
    const children: Array<{ child: BufferChild & EventEmitter; dir: string }> = []
    const spawnFake = vi.fn((_file: string, args: string[], opts: { cwd?: string }) => {
      const idx = childCount++
      const cwd = String(opts.cwd ?? dir)
      const stdout = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', 1); return true }),
      }) as unknown as BufferChild & EventEmitter
      children.push({ child, dir: cwd })
      const rawArg = args[args.length - 1] ?? ''
      const runMatch = /raw_(\d+)\.m3u8$/.exec(rawArg)
      const runId = runMatch ? runMatch[1]! : String(idx)
      void (async () => {
        const segName = `segment_${runId}_000000000.ts`
        await writeFile(path.join(cwd, segName), Buffer.alloc(16, 1))
        await writeFile(path.join(cwd, `raw_${runId}.m3u8`), `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6.000000,\n${segName}\n`)
        stdout.write('frame=10\nout_time_us=6000000\nprogress=continue\n')
      })()
      return child
    })
    const buffer = new BufferManager({
      userDataDir: dir,
      ffmpegPath: '/fixture/ffmpeg',
      spawn: spawnFake as never,
      killTree: async child => { (child as unknown as EventEmitter).emit('close', 1) },
      pollIntervalMs: 10,
      backoffMs: [10, 10],
      maxReconnects: 1,
    })
    let mode: 'ok' | 'invalidated' = 'ok'
    let failSecondPrepare = false
    let prepareCalls = 0
    const runYtDlp = vi.fn(async () => {
      prepareCalls++
      if (mode === 'invalidated' || (failSecondPrepare && prepareCalls >= 2)) {
        throw Object.assign(new Error('YouTube cookies invalidated Cookie=SECRET'), { code: 'cookies-invalidated' })
      }
      return {
        is_live: true,
        id: 'abcdefghijk',
        live_status: 'is_live',
        formats: [
          { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
          { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
        ],
      }
    })
    const acqLogins = { cookieHeader: vi.fn(async () => ''), login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() }
    const acqProxy = { ...resolveConfig({}).proxy, hosts: ['*'] }
    const acqDns = async () => ['8.8.8.8']
    const acqNetwork = () => ({ route: async () => ({ kind: 'direct' as const }), media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct' as const, fallbackDirect: false, startupTimeoutMs: 0, reconnectAttempts: 1 } })
    const acqHost = createInProcessPluginHost({ proxy: acqProxy, dns: acqDns, runYtDlp, logins: acqLogins, network: acqNetwork })
    const acq = new Acquisition({
      buffer,
      runYtDlp,
      logins: acqLogins,
      proxy: acqProxy,
      dns: acqDns,
      platformHost: acqHost.platformHost,
      network: acqNetwork,
    })
    const states: BufferState[] = []
    const unsub = acq.subscribe(state => states.push(state))
    try {
      const initial = await acq.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '301' } })

      // 1. Uncommitted staged switch whose prepare() hits cookies-invalidated inside real BufferManager.stage():
      //    must fail fast via candidate-private channel (NOT degraded to source-resolve-failed) and preserve active stream.
      const prevSpawnCount = spawnFake.mock.calls.length
      spawnFake.mockImplementationOnce((_file: string, _args: string[]) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(() => { child.emit('close', 1); return true }),
        }) as unknown as BufferChild & EventEmitter
        // Close immediately without producing segments so BufferManager reconnects and calls prepare() inside staged session.
        queueMicrotask(() => child.emit('close', 1))
        return child
      })
      mode = 'invalidated'
      const switched = await acq.switchQuality('official', '300')
      expect(switched).toMatchObject({ ok: false, failure: { code: 'restricted', reason: 'cookies-invalidated' } })
      expect(JSON.stringify(switched)).not.toContain('SECRET')
      expect(spawnFake.mock.calls.length).toBe(prevSpawnCount + 1)
      expect(acq.describe('official')).toMatchObject({ quality: '301' })

      // 2. Committed active session loses upstream and reconnects through real BufferManager while cookies are invalidated:
      //    Acquisition.subscribe() must restore cookies-invalidated onto the forwarded reconnecting/failed BufferState.
      failSecondPrepare = true
      children[0]!.child.emit('close', 1)
      await vi.waitFor(() => {
        expect(states.some(s => (s.state === 'reconnecting' || s.state === 'failed') && s.failure?.code === 'cookies-invalidated')).toBe(true)
      })
      const restored = states.find(s => (s.state === 'reconnecting' || s.state === 'failed') && s.failure?.code === 'cookies-invalidated')
      expect(restored?.failure?.message).toBe('YouTube 登录状态已失效，请重新登录')
      expect(JSON.stringify(restored)).not.toContain('SECRET')
    } finally {
      unsub()
      acq.dispose()
      acqHost.dispose()
      await buffer.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('bounds zero-timeout extraction and hung stage()/start() handle initialization while cleaning up late handles', async () => {
    vi.useFakeTimers()
    try {
      // Case 1: Hung yt-dlp extraction with startupTimeoutMs: 0 aborts cleanly after 60s without disturbing active stream A.
      let extractCall = 0
      let hungSignalAborted = false
      const hExtract = harness({
        runYtDlp: vi.fn(async (_url, _adaptive, network) => {
          extractCall++
          if (extractCall === 1) {
            return {
              is_live: true, id: 'abcdefghijk', live_status: 'is_live',
              formats: [
                { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
                { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
              ],
            }
          }
          return await new Promise((_resolve, reject) => {
            network?.signal?.addEventListener('abort', () => {
              hungSignalAborted = true
              reject(new Error('aborted'))
            }, { once: true })
          })
        }),
        network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 } }),
      })
      expect((await hExtract.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
      const hungSwitch = hExtract.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1440p', true)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await hungSwitch).toMatchObject({ ok: false, failure: { stage: 'connect', reason: 'connection-timeout' } })
      expect(hungSignalAborted).toBe(true)
      expect(hExtract.acquisition.describe('official')).toMatchObject({ quality: '301' })
      hExtract.acquisition.dispose()

      // Case 2: Hung buffer.stage() handle under startupTimeoutMs: 0 rejects via readiness watchdog and discards the late handle.
      let releaseLateStage!: () => void
      const lateDiscard = vi.fn(async () => {})
      const stopGeneration = vi.fn(async () => {})
      const hStageHang = harness({
        network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 } }),
      })
      ;(hStageHang.buffer as unknown as { stage: unknown; stopGeneration: unknown }).stage = vi.fn(async (_role, _prepare, _onState, opts?: { generation?: string }) => {
        await new Promise<void>(resolve => { releaseLateStage = resolve })
        return { generation: opts?.generation ?? 'late-stage', url: 'app://app/buffer/late/index.m3u8', commit: vi.fn(), discard: lateDiscard }
      })
      ;(hStageHang.buffer as unknown as { stopGeneration: unknown }).stopGeneration = stopGeneration
      expect((await hStageHang.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
      // Evict cache via logout so switchQuality only runs once (not cache retry + fresh retry).
      await hStageHang.acquisition.logout('youtube')
      const hungStageOp = hStageHang.acquisition.switchQuality('official', '300')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await hungStageOp).toMatchObject({ ok: false, failure: { reason: 'first-video-timeout' } })
      expect(stopGeneration).toHaveBeenCalledTimes(1)
      expect(hStageHang.acquisition.describe('official')).toMatchObject({ quality: '301' })
      releaseLateStage()
      await Promise.resolve()
      await Promise.resolve()
      expect(lateDiscard).toHaveBeenCalledTimes(1)
      hStageHang.acquisition.dispose()

      // Case 3: Hung buffer.start() handle under startupTimeoutMs: 0 rejects via readiness watchdog and cleans up the late handle by generation.
      let releaseLateStart!: () => void
      const startStopGen = vi.fn(async () => {})
      const hStartHang = harness({
        network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 } }),
      })
      ;(hStartHang.buffer as unknown as { stopGeneration: unknown }).stopGeneration = startStopGen
      hStartHang.buffer.start.mockImplementationOnce(async (_role, _prepare, opts?: { generation?: string }) => {
        await new Promise<void>(resolve => { releaseLateStart = resolve })
        return { url: `app://app/buffer/s/official/${opts?.generation ?? 'late-start'}/index.m3u8`, generation: opts?.generation ?? 'late-start' }
      })
      const hungStartOp = hStartHang.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await hungStartOp).toMatchObject({ ok: false, failure: { reason: 'first-video-timeout' } })
      const callsBeforeLate = startStopGen.mock.calls.length
      releaseLateStart()
      await Promise.resolve()
      await Promise.resolve()
      expect(startStopGen.mock.calls.length).toBeGreaterThan(callsBeforeLate)
      hStartHang.acquisition.dispose()
    } finally {
      vi.useRealTimers()
    }

    // Case 4: Real BufferManager whose makeDir hangs inside serialized transition(role) queue under startupTimeoutMs: 0:
    // Acquisition.resolve() MUST NOT deadlock awaiting stopGeneration() behind the same queue, and must clean up once makeDir unblocks.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-acq-qdeadlock-'))
    let unblockMakeDir!: () => void
    const makeDirBlocked = new Promise<void>(resolve => { unblockMakeDir = resolve })
    const realBuffer = new BufferManager({
      userDataDir: dir,
      ffmpegPath: '/fixture/ffmpeg',
      makeDir: async target => {
        await makeDirBlocked
        await mkdir(target, { recursive: true })
      },
      spawn: vi.fn() as never,
      killTree: async () => {},
    })
    const deadlockRunYtDlp = vi.fn(async () => ({
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [{ format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' }],
    }))
    const deadlockLogins = { cookieHeader: vi.fn(async () => ''), login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() }
    const deadlockProxy = { ...resolveConfig({}).proxy, hosts: ['*'] }
    const deadlockDns = async () => ['8.8.8.8']
    const deadlockNetwork = () => ({ route: async () => ({ kind: 'direct' as const }), media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 } })
    const deadlockHost = createInProcessPluginHost({ proxy: deadlockProxy, dns: deadlockDns, runYtDlp: deadlockRunYtDlp, logins: deadlockLogins, network: deadlockNetwork })
    const acqDeadlock = new Acquisition({
      buffer: realBuffer,
      runYtDlp: deadlockRunYtDlp,
      logins: deadlockLogins,
      proxy: deadlockProxy,
      dns: deadlockDns,
      platformHost: deadlockHost.platformHost,
      readyTimeoutMs: 0,
      network: deadlockNetwork,
    })
    vi.useFakeTimers()
    try {
      const resolveOp = acqDeadlock.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      await vi.advanceTimersByTimeAsync(60_000)
      // Must return immediately even though makeDirBlocked has NOT been resolved yet!
      const timedOut = await resolveOp
      expect(timedOut).toMatchObject({ ok: false, failure: { reason: 'first-video-timeout' } })
    } finally {
      vi.useRealTimers()
      unblockMakeDir()
      acqDeadlock.dispose()
      deadlockHost.dispose()
      await realBuffer.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('supports >1080p-only HLS fallback and consecutive reconnects after explicit HLS itag falls back to adaptive', async () => {
    const hlsOnlyMetadata = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
      ],
    }

    // 1. Fast-start 1080p exposes only genuine upstream format IDs (no synthetic command IDs polluting QualityOption).
    const hClean = harness({ runYtDlp: vi.fn(async () => hlsOnlyMetadata) })
    const initClean = await hClean.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1080p', false)
    expect(initClean.ok).toBe(true)
    if (initClean.ok) {
      expect(initClean.stream.qualities?.map(q => q.id)).toEqual(['301', '300'])
    }
    hClean.acquisition.dispose()

    // 2. Broadcast with ONLY 1440p HLS + 1080p adaptive: 1080p fast-start falls back ONCE to adaptive=true and delivers 1080p adaptive;
    //    deterministic refusals (members-only) do NOT retry.
    const hls1440Only = {
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [
        { format_id: '308-hls', protocol: 'm3u8_native', height: 1440, fps: 60, vcodec: 'avc1.640032', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1440.m3u8' },
      ],
    }
    const hls1440PlusAdaptive1080 = {
      ...hls1440Only,
      formats: [
        ...hls1440Only.formats,
        { format_id: '248', protocol: 'https', height: 1080, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=248' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    const runAboveCap = vi.fn(async (_url: string, adaptive?: boolean) => (adaptive ? hls1440PlusAdaptive1080 : hls1440Only))
    const hAboveCap = harness({ runYtDlp: runAboveCap })
    const resAboveCap = await hAboveCap.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1080p', false)
    expect(resAboveCap).toMatchObject({ ok: true, stream: { quality: '248' } })
    expect(runAboveCap.mock.calls.map(c => c[1])).toEqual([false, true])
    hAboveCap.acquisition.dispose()

    const runMembersOnly = vi.fn(async () => { throw new Error('Join this channel to get access to members-only content') })
    const hMembersOnly = harness({ runYtDlp: runMembersOnly })
    const resMembers = await hMembersOnly.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1080p', false)
    expect(resMembers).toMatchObject({ ok: false, failure: { code: 'restricted', reason: 'members-only' } })
    expect(runMembersOnly).toHaveBeenCalledTimes(1)
    hMembersOnly.acquisition.dispose()

    // 3. Explicit HLS itag ('301') vanishes -> reconnect #1 falls back to adaptive '248' ->
    //    consecutive reconnect #2 succeeds on '248' -> reconnect #3 when '248' rotates to '299' falls back via '1080p60' cap;
    //    forced hlsOnly reconnect strictly stays HLS.
    let reconnectPhase: 'hls' | 'adaptive-248' | 'adaptive-299' = 'hls'
    const runReconnect = vi.fn(async (_url: string, adaptive?: boolean) => {
      if (reconnectPhase === 'hls') return hlsOnlyMetadata
      if (!adaptive) return { is_live: true, id: 'abcdefghijk', live_status: 'is_live', formats: [] }
      const id = reconnectPhase === 'adaptive-248' ? '248' : '299'
      return {
        is_live: true, id: 'abcdefghijk', live_status: 'is_live',
        formats: [
          { format_id: id, protocol: 'https', height: 1080, fps: 60, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: `https://rr1.googlevideo.com/videoplayback?itag=${id}` },
          { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
        ],
      }
    })
    const hReconnect = harness({ runYtDlp: runReconnect })
    expect((await hReconnect.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
    expect((await hReconnect.acquisition.switchQuality('official', '301')).ok).toBe(true)
    reconnectPhase = 'adaptive-248'
    const reconnect1 = await hReconnect.reconnect(false)
    expect(reconnect1.adaptive).toMatchObject({ height: 1080, videoUrl: expect.stringContaining('itag=248') })
    // Simulate run publication, then perform consecutive reconnect #2 while still adaptive:
    reconnect1.onRunPublished?.({ url: 'app://app/buffer/r1/index.m3u8', generation: 'g1', containerRotated: true })
    const reconnect2 = await hReconnect.reconnect(false)
    expect(reconnect2.adaptive).toMatchObject({ height: 1080, videoUrl: expect.stringContaining('itag=248') })
    // Reconnect #3: adaptive itag rotates from 248 -> 299 -> preserved 1080p60 cap recovers cleanly!
    reconnectPhase = 'adaptive-299'
    const reconnect3 = await hReconnect.reconnect(false)
    expect(reconnect3.adaptive).toMatchObject({ height: 1080, videoUrl: expect.stringContaining('itag=299') })
    // Forced hlsOnly downgrade strictly stays HLS and does not retry adaptive:
    await expect(hReconnect.reconnect(true)).rejects.toMatchObject({ failure: { code: 'needs-manual-url' } })
    expect(runReconnect.mock.calls.at(-1)?.[1]).toBe(false)
    hReconnect.acquisition.dispose()
  })

  it('invalidates YouTube cache on LoginManager authSignal abort (same status summary), watch/CDN route changes, and auth TOCTOU races', async () => {
    const hlsMetadata = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://cdn-a.googlevideo.com/1080.m3u8' },
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://cdn-b.googlevideo.com/720.m3u8' },
      ],
    }
    let authController = new AbortController()
    let spawnCalls = 0
    const runner = new YtDlpRunner({
      electronPath: '/fixture/electron.exe',
      networkRuntimePath: path.resolve('electron/networkRuntime.cjs'),
      spawn: (() => {
        spawnCalls++
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify({ metadata: { id: 'abcdefghijk', is_live: true, live_status: 'is_live' }, formats: hlsMetadata.formats })))
          child.emit('close', 0)
        })
        return child
      }) as never,
      cookies: {
        withTemporaryCookies: async (_platform, cb) => cb('/private/yt-cookies.txt', {
          invalidate: () => {},
          sync: () => ({ hadAuth: true, hasAuth: true }),
          signal: authController.signal,
        }),
      },
      env: {},
      settings: { ytdlpPath: process.execPath },
      toolContext: {},
    })
    let watchProxy = 'http://127.0.0.1:7890/'
    let cdnBProxy = 'http://127.0.0.1:7890/'
    let delayRouteGate: (() => void) | undefined
    let holdNextRoute = false
    const fixedStatus: LoginStatus = {
      youtube: { loggedIn: true, loginSource: 'browser-import', nickname: 'same-user', cookieCount: 5, authKeysPresent: ['LOGIN_INFO'], expiresAt: 2_000_000_000, hasSessionCookies: true },
      twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
    }
    const h = harness({
      runYtDlp: (url, adaptive, network, diag) => runner.resolve(url, adaptive, network, diag),
      network: () => ({
        route: async (targetUrl: string) => {
          if (holdNextRoute) {
            holdNextRoute = false
            await new Promise<void>(resolve => { delayRouteGate = resolve })
          }
          if (targetUrl.includes('youtube.com/watch')) return { kind: 'http', proxyUrl: watchProxy }
          if (targetUrl.includes('cdn-b.googlevideo.com')) return { kind: 'http', proxyUrl: cdnBProxy }
          return { kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }
        },
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: '' },
      }),
    })
    h.logins.loginStatus.mockImplementation(async () => structuredClone(fixedStatus))

    try {
      expect((await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
      expect(spawnCalls).toBe(1)

      // Cache hit under identical auth + routes:
      expect((await h.acquisition.switchQuality('official', '300')).ok).toBe(true)
      expect(spawnCalls).toBe(1)

      // 1. Browser cookie re-import aborts LoginManager's youtubeWaitAbort signal WITHOUT changing loginStatus summary -> cache MISS!
      authController.abort()
      authController = new AbortController()
      expect((await h.acquisition.switchQuality('official', '301')).ok).toBe(true)
      expect(spawnCalls).toBe(2)

      // 2. Watch URL PAC rule changes while media CDN routes stay identical -> cache MISS!
      watchProxy = 'http://127.0.0.1:8888/'
      expect((await h.acquisition.switchQuality('official', '300')).ok).toBe(true)
      expect(spawnCalls).toBe(3)

      // 3. Target CDN (cdn-b) PAC rule changes while watch URL and cdn-a stay identical -> cache MISS!
      cdnBProxy = 'http://127.0.0.1:9999/'
      expect((await h.acquisition.switchQuality('official', '301')).ok).toBe(true)
      expect(spawnCalls).toBe(4)

      // 4. TOCTOU: logout('youtube') runs while switchQuality is awaiting route check -> must NOT reuse held cache entry!
      holdNextRoute = true
      const toctouSwitch = h.acquisition.switchQuality('official', '300')
      await vi.waitFor(() => expect(delayRouteGate).toBeDefined())
      await h.acquisition.logout('youtube')
      delayRouteGate!()
      expect((await toctouSwitch).ok).toBe(true)
      expect(spawnCalls).toBe(5)
    } finally {
      h.acquisition.dispose()
      await runner.dispose()
    }

    // 5. Fresh-extraction TOCTOU: logout('youtube') runs during in-flight yt-dlp extraction ->
    //    must NOT deliver the stale old-account candidate URL, must re-extract under new auth state.
    let extractRun = 0
    let finishFirstExtract!: () => void
    const hRace = harness({
      runYtDlp: vi.fn(async () => {
        const run = ++extractRun
        if (run === 1) await new Promise<void>(resolve => { finishFirstExtract = resolve })
        return {
          is_live: true, id: 'abcdefghijk', live_status: 'is_live',
          formats: [
            { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: `https://media.googlevideo.com/run-${run}.m3u8` },
          ],
        }
      }),
    })
    const raceOp = hRace.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
    await vi.waitFor(() => expect(finishFirstExtract).toBeDefined())
    await hRace.acquisition.logout('youtube')
    finishFirstExtract()
    expect((await raceOp).ok).toBe(true)
    expect(extractRun).toBe(2)
    expect(hRace.inputs[0]?.url).toBe('https://media.googlevideo.com/run-2.m3u8')
    hRace.acquisition.dispose()

    // 6. Auth change DURING cache route snapshotting, DURING prepare() mediaInput, BEFORE staged.commit(), and DURING refreshAdaptive():
    //    none may deliver or commit stale-account URLs.
    let cacheStoreRun = 0
    let holdCacheStoreRoute = true
    let releaseCacheStoreRoute!: () => void
    const hCacheStoreRace = harness({
      runYtDlp: vi.fn(async () => {
        const run = ++cacheStoreRun
        return {
          is_live: true, id: 'abcdefghijk', live_status: 'is_live',
          formats: [{ format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: `https://media.googlevideo.com/store-run-${run}.m3u8` }],
        }
      }),
      network: () => ({
        route: async (url: string) => {
          if (holdCacheStoreRoute && url.includes('store-run-1.m3u8')) {
            holdCacheStoreRoute = false
            await new Promise<void>(resolve => { releaseCacheStoreRoute = resolve })
          }
          return { kind: 'direct' }
        },
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct', fallbackDirect: false },
      }),
    })
    const storeRaceOp = hCacheStoreRace.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
    await vi.waitFor(() => expect(releaseCacheStoreRoute).toBeDefined())
    await hCacheStoreRace.acquisition.logout('youtube')
    releaseCacheStoreRoute()
    expect((await storeRaceOp).ok).toBe(true)
    expect(cacheStoreRun).toBe(2)
    expect(hCacheStoreRace.inputs[0]?.url).toBe('https://media.googlevideo.com/store-run-2.m3u8')
    hCacheStoreRace.acquisition.dispose()

    // Auth change during prepare() mediaInput -> aborts candidate and re-extracts under new auth state.
    let mediaRun = 0
    let releaseMediaInput!: () => void
    const hMediaRace = harness({
      runYtDlp: vi.fn(async () => {
        const run = ++mediaRun
        return {
          is_live: true, id: 'abcdefghijk', live_status: 'is_live',
          formats: [{ format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: `https://media.googlevideo.com/media-run-${run}.m3u8` }],
        }
      }),
      mediaInput: vi.fn(async (url: string) => {
        if (url.includes('media-run-1.m3u8')) {
          await new Promise<void>(resolve => { releaseMediaInput = resolve })
        }
        return { url: `http://127.0.0.1:4321/media/${encodeURIComponent(url)}`, proxyUrl: '', release: vi.fn() }
      }),
    })
    const mediaRaceOp = hMediaRace.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
    await vi.waitFor(() => expect(releaseMediaInput).toBeDefined())
    await hMediaRace.acquisition.logout('youtube')
    releaseMediaInput()
    expect((await mediaRaceOp).ok).toBe(true)
    expect(mediaRun).toBe(2)
    expect(hMediaRace.inputs.at(-1)?.url).toContain('media-run-2.m3u8')
    hMediaRace.acquisition.dispose()

    // Auth change during refreshAdaptive() -> returns undefined instead of stale-account URLs.
    let releaseRefresh!: () => void
    let refreshCall = 0
    const hRefreshRace = harness({
      runYtDlp: vi.fn(async () => {
        refreshCall++
        if (refreshCall >= 2) await new Promise<void>(resolve => { releaseRefresh = resolve })
        return adaptiveFixture
      }),
    })
    expect((await hRefreshRace.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1440p', true)).ok).toBe(true)
    const refreshPromise = hRefreshRace.inputs[0]!.refreshAdaptive!(new AbortController().signal)
    await vi.waitFor(() => expect(releaseRefresh).toBeDefined())
    await hRefreshRace.acquisition.logout('youtube')
    releaseRefresh()
    expect(await refreshPromise).toBeUndefined()
    hRefreshRace.acquisition.dispose()

    // Auth change while a staged quality switch is buffering -> discards stale staged buffer WITHOUT calling commit(),
    // preserves active stream A during retry, and commits fresh-account extraction cleanly.
    let stagedRun = 0
    let firstStagedCommit!: ReturnType<typeof vi.fn>
    let firstStagedDiscard!: ReturnType<typeof vi.fn>
    let releaseStagedReady!: () => void
    const hStagedAuthRace = harness({
      runYtDlp: vi.fn(async () => {
        const run = ++stagedRun
        return {
          is_live: true, id: 'abcdefghijk', live_status: 'is_live',
          formats: [
            { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: `https://media.googlevideo.com/staged-${run}-1080.m3u8` },
            { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: `https://media.googlevideo.com/staged-${run}-720.m3u8` },
          ],
        }
      }),
    })
    let stageAttempt = 0
    ;(hStagedAuthRace.buffer as unknown as { stage: unknown }).stage = vi.fn(async (_role: string, prepare: () => Promise<BufferInput>, onState: (state: BufferState) => void, opts?: { generation?: string }) => {
      const attempt = ++stageAttempt
      const input = await prepare()
      hStagedAuthRace.inputs.push(input)
      const gen = opts?.generation ?? `stage-${attempt}`
      const url = `app://app/buffer/s/official/${gen}/index.m3u8`
      const commit = vi.fn(() => ({ url, generation: gen }))
      const discard = vi.fn(async () => {})
      if (attempt === 1) {
        firstStagedCommit = commit
        firstStagedDiscard = discard
        void new Promise<void>(resolve => { releaseStagedReady = resolve }).then(() => {
          onState({ role: 'official', state: 'ready', url, generation: gen, hasVideo: true, completeSegments: 2, seconds: 6 })
        })
      } else {
        queueMicrotask(() => onState({ role: 'official', state: 'ready', url, generation: gen, hasVideo: true, completeSegments: 2, seconds: 6 }))
      }
      return { generation: gen, url, commit, discard }
    })
    expect((await hStagedAuthRace.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
    const stagedSwitchOp = hStagedAuthRace.acquisition.switchQuality('official', '300')
    await vi.waitFor(() => expect(releaseStagedReady).toBeDefined())
    await hStagedAuthRace.acquisition.logout('youtube')
    releaseStagedReady()
    expect((await stagedSwitchOp).ok).toBe(true)
    expect(firstStagedCommit).not.toHaveBeenCalled()
    expect(firstStagedDiscard).toHaveBeenCalledTimes(1)
    expect(stagedRun).toBe(2)
    expect(hStagedAuthRace.inputs.at(-1)?.url).toBe('https://media.googlevideo.com/staged-2-720.m3u8')
    hStagedAuthRace.acquisition.dispose()

    // 7. Multi-candidate PAC failover route (alternatives present) skips cache reuse fail-closed.
    const hMultiRoute = harness({
      network: () => ({
        route: async () => ({
          kind: 'http',
          proxyUrl: 'http://127.0.0.1:7890/',
          alternatives: [{ kind: 'direct' }],
        }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: '' },
      }),
    })
    expect((await hMultiRoute.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
    expect((await hMultiRoute.acquisition.switchQuality('official', '300')).ok).toBe(true)
    expect(hMultiRoute.runYtDlp).toHaveBeenCalledTimes(2)
    hMultiRoute.acquisition.dispose()

    // 8. Cache-hit adaptive stream under PAC (watch URL on proxy A, media CDN on proxy B):
    //    (a) divergent PAC route on concrete `?sq=105` is rejected before opening any socket;
    //    (b) container-mismatched refreshAdaptive() returns undefined WITHOUT replacing old CDN matcher;
    //    (c) compatible refreshAdaptive() uses raw network, preserves in-flight old-CDN route queries,
    //        and atomically rebinds the cache-bound route wrapper to the refreshed signed URLs.
    let sq105DifferentProxy = false
    let sqSpawnCalls = 0
    let holdOldRouteGate: (() => void) | undefined
    let holdNextOldRoute = false
    const sqRunner = new YtDlpRunner({
      electronPath: '/fixture/electron.exe',
      networkRuntimePath: path.resolve('electron/networkRuntime.cjs'),
      spawn: (() => {
        const call = ++sqSpawnCalls
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
        const formats = adaptiveFixture.formats.map(f => {
          const withSpaceTag = f.url.includes('?') ? `${f.url}&tag=live%20stream` : `${f.url}?tag=live%20stream`
          if (call === 2 && f.format_id === '308') {
            // Simulate container mismatch (webm -> av01/mp4) that pullAdaptive will reject.
            return { ...f, ext: 'mp4', vcodec: 'av01.0.12M.08', url: withSpaceTag.replace('sn-fixture', 'sn-mismatch') }
          }
          if (call === 3) {
            // Same origin as initial URL, differentiated by query param `&v=2` routed to a different PAC proxy (7777 vs 8888).
            return { ...f, url: `${withSpaceTag}&v=2` }
          }
          return { ...f, url: withSpaceTag }
        })
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify({
            metadata: { id: 'abcdefghijk', is_live: true, live_status: 'is_live' },
            formats,
          })))
          child.emit('close', 0)
        })
        return child
      }) as never,
      cookies: {
        withTemporaryCookies: async (_platform, cb) => cb(undefined),
      },
      env: {},
      settings: { ytdlpPath: process.execPath },
      toolContext: {},
    })
    const hSqRoute = harness({
      runYtDlp: (url, adaptive, net, diag) => sqRunner.resolve(url, adaptive, net, diag),
      network: () => ({
        route: async (url: string) => {
          if (holdNextOldRoute && url.includes('sn-fixture.googlevideo.com') && url.includes('sq=104')) {
            holdNextOldRoute = false
            await new Promise<void>(resolve => { holdOldRouteGate = resolve })
          }
          if (url.includes('youtube.com/watch')) return { kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }
          if (sq105DifferentProxy && url.includes('sq=105')) {
            return { kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' }
          }
          if (url.includes('&v=2')) return { kind: 'http', proxyUrl: 'http://127.0.0.1:7777/' }
          return { kind: 'http', proxyUrl: 'http://127.0.0.1:8888/' }
        },
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: '', youtubePreferLowBitrate: false },
      }),
    })
    try {
      expect((await hSqRoute.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '300', true)).ok).toBe(true)
      expect((await hSqRoute.acquisition.switchQuality('official', '308')).ok).toBe(true)
      expect(sqSpawnCalls).toBe(1)
      const cachedSwitchInput = hSqRoute.inputs.at(-1)!
      const withSq = (base: string, sq: number) => {
        const u = new URL(base)
        u.searchParams.set('sq', String(sq))
        return u.href
      }
      const adaptiveSampleBase = 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=308&source=yt_live_broadcast&tag=live%20stream'
      // Same proxy for sq=105 (with URLSearchParams re-encoding %20 -> +) succeeds:
      expect(withSq(adaptiveSampleBase, 105)).toContain('tag=live+stream&sq=105')
      expect(await cachedSwitchInput.network!.route(withSq(adaptiveSampleBase, 105))).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:8888/' })
      // Divergent proxy for sq=105 rejects before any socket opens:
      sq105DifferentProxy = true
      await expect(cachedSwitchInput.network!.route(withSq(adaptiveSampleBase, 105))).rejects.toMatchObject({
        failure: { code: 'proxy-route-changed' },
      })
      // Container-mismatched refresh returns undefined and MUST leave existing matcher intact:
      sq105DifferentProxy = false
      expect(await cachedSwitchInput.refreshAdaptive!(new AbortController().signal)).toBeUndefined()
      expect(sqSpawnCalls).toBe(2)
      expect(await cachedSwitchInput.network!.route(withSq(adaptiveSampleBase, 105))).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:8888/' })
      // Compatible refresh runs while an old-CDN sq=104 route query is in flight:
      // both the in-flight old-CDN query AND subsequent refreshed-CDN queries succeed cleanly!
      holdNextOldRoute = true
      const inflightOldRoute = cachedSwitchInput.network!.route(withSq(adaptiveSampleBase, 104))
      await vi.waitFor(() => expect(holdOldRouteGate).toBeDefined())
      const refreshedAdaptive = await cachedSwitchInput.refreshAdaptive!(new AbortController().signal)
      expect(refreshedAdaptive?.videoUrl).toContain('&v=2')
      expect(sqSpawnCalls).toBe(3)
      holdOldRouteGate!()
      expect(await inflightOldRoute).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:8888/' })
      // Delayed hedge for the OLD URL on the SAME origin (proxy 8888 != new URL's proxy 7777) started AFTER refresh
      // with %20 -> + query re-encoding MUST match previousMatcher's sq=0 key cleanly!
      expect(await cachedSwitchInput.network!.route(withSq(adaptiveSampleBase, 106))).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:8888/' })
      const refreshedBase = 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=308&source=yt_live_broadcast&tag=live%20stream&v=2'
      expect(await cachedSwitchInput.network!.route(withSq(refreshedBase, 105))).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:7777/' })
      sq105DifferentProxy = true
      await expect(cachedSwitchInput.network!.route(withSq(refreshedBase, 105))).rejects.toMatchObject({
        failure: { code: 'proxy-route-changed' },
      })
    } finally {
      hSqRoute.acquisition.dispose()
      await sqRunner.dispose()
    }
  })

  it('fails closed when auth snapshot throws, aborts pre-publish committed reconnects on auth change, bounds post-ready auth/cache waits, and preserves fps cap on forced HLS downgrade', async () => {
    // 1. loginStatus() throwing fails closed (never drops proof or delivers unverified candidate).
    const hAuthFail = harness()
    hAuthFail.logins.loginStatus.mockRejectedValue(new Error('cookie store unavailable'))
    const denied = await hAuthFail.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
    expect(denied.ok).toBe(false)
    expect(hAuthFail.inputs).toHaveLength(0)
    hAuthFail.acquisition.dispose()

    // 2. Committed YouTube reconnect run aborts runNetwork.signal, releases gateway media, ignores late stale onRunPublished,
    //    and rolls back pre-publish downgradedToHls so the next reconnect under the new account is not stuck in HLS mode.
    let releasedGateway = false
    let committedReconCall = 0
    const committedRunYtDlp = vi.fn(async () => {
      committedReconCall++
      if (committedReconCall === 2) {
        // Reconnect #1 temporarily drops adaptive to HLS, then gets invalidated by logout before publishing.
        return {
          is_live: true, id: 'abcdefghijk', live_status: 'is_live',
          formats: [{ format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' }],
        }
      }
      return adaptiveFixture
    })
    const hCommittedAuth = harness({
      runYtDlp: committedRunYtDlp,
      network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK } }),
    })
    expect((await hCommittedAuth.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1440p', true)).ok).toBe(true)
    const reconAdaptive = await hCommittedAuth.reconnect(false)
    expect(reconAdaptive.adaptive).toBeUndefined()
    expect(reconAdaptive.network?.signal?.aborted).toBe(false)
    await hCommittedAuth.acquisition.logout('youtube')
    expect(reconAdaptive.network?.signal?.aborted).toBe(true)
    // Because reconnect #1 was invalidated before publishing, downgradedToHls rolled back -> reconnect #2 still gets adaptive!
    const reconAfterInvalidated = await hCommittedAuth.reconnect(false)
    expect(reconAfterInvalidated.adaptive).toMatchObject({ height: 1440 })
    // Even if reconnect #3 temporarily drops adaptive and fails BEFORE publishing, and then reconnect #4 enters prepare()
    // (detaching reconnect #3's listener!) and logout('youtube') runs while reconnect #4 awaits loginStatus(),
    // reconnect #4 MUST still roll back reconnect #3's unpublished downgradedToHls and request adaptive=true!
    committedReconCall = 1 // Next call (call #2) returns HLS-only (dropping adaptive), call #3+ returns adaptiveFixture.
    const reconUnpublishedDrop = await hCommittedAuth.reconnect(false)
    expect(reconUnpublishedDrop.adaptive).toBeUndefined()
    // Simulate auth change AFTER reconnect #4 detached old listener and while it awaits loginStatus():
    let holdReconAuth = true
    let releaseReconAuth!: () => void
    const origStatus = hCommittedAuth.logins.loginStatus.getMockImplementation()!
    hCommittedAuth.logins.loginStatus.mockImplementation(async () => {
      if (holdReconAuth) {
        holdReconAuth = false
        await new Promise<void>(resolve => { releaseReconAuth = resolve })
      }
      return await origStatus()
    })
    const reconAfterDetachOp = hCommittedAuth.reconnect(false)
    await vi.waitFor(() => expect(releaseReconAuth).toBeDefined())
    await hCommittedAuth.acquisition.logout('youtube')
    releaseReconAuth()
    const reconAfterDetach = await reconAfterDetachOp
    expect(reconAfterDetach.adaptive).toMatchObject({ height: 1440 })
    hCommittedAuth.acquisition.dispose()

    const hCommittedHls = harness({
      mediaInput: vi.fn(async (url: string) => ({
        url: `http://127.0.0.1:4321/media/${encodeURIComponent(url)}`,
        proxyUrl: '',
        release: () => { releasedGateway = true },
      })),
      network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK } }),
    })
    expect((await hCommittedHls.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
    releasedGateway = false
    const reconHls = await hCommittedHls.reconnect(false)
    expect(reconHls.network?.signal?.aborted).toBe(false)
    await hCommittedHls.acquisition.logout('youtube')
    expect(releasedGateway).toBe(true)
    expect(reconHls.network?.signal?.aborted).toBe(true)
    const urlBeforeStalePublish = hCommittedHls.acquisition.describe('official')?.url
    reconHls.onRunPublished?.({ url: 'app://app/buffer/s/official/stale-gen/index.m3u8', generation: 'stale-gen', containerRotated: true })
    expect(hCommittedHls.acquisition.describe('official')?.url).toBe(urlBeforeStalePublish)
    hCommittedHls.acquisition.dispose()

    // 3. Post-ready hung loginStatus() before staged.commit() times out at AUTH_VERIFY_TIMEOUT_MS, discards candidate, preserves stream A;
    //    and hung optional cache route snapshot during committed reconnect times out at CACHE_WRITE_TIMEOUT_MS without blocking or writing back late.
    vi.useFakeTimers()
    try {
      let hangAuthNow = false
      const hPostReadyHang = harness({
        network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 } }),
      })
      const baseLoginStatus = hPostReadyHang.logins.loginStatus.getMockImplementation()!
      hPostReadyHang.logins.loginStatus.mockImplementation(async () => {
        if (hangAuthNow) return await new Promise<LoginStatus>(() => {})
        return await baseLoginStatus()
      })
      let stagedCommit = vi.fn()
      let stagedDiscard = vi.fn(async () => {})
      ;(hPostReadyHang.buffer as unknown as { stage: unknown }).stage = vi.fn(async (_role: string, prepare: () => Promise<BufferInput>, onState: (state: BufferState) => void, opts?: { generation?: string }) => {
        await prepare()
        const gen = opts?.generation ?? 'stage-hang'
        const url = `app://app/buffer/s/official/${gen}/index.m3u8`
        stagedCommit = vi.fn(() => ({ url, generation: gen }))
        stagedDiscard = vi.fn(async () => {})
        // Trigger hung loginStatus right before emitting ready so pre-commit verification hangs.
        hangAuthNow = true
        queueMicrotask(() => onState({ role: 'official', state: 'ready', url, generation: gen, hasVideo: true, completeSegments: 2, seconds: 6 }))
        return { generation: gen, url, commit: stagedCommit, discard: stagedDiscard }
      })
      expect((await hPostReadyHang.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
      const switchHung = hPostReadyHang.acquisition.switchQuality('official', '300')
      await vi.advanceTimersByTimeAsync(25_000)
      expect((await switchHung).ok).toBe(false)
      expect(stagedCommit).not.toHaveBeenCalled()
      expect(stagedDiscard).toHaveBeenCalledTimes(1)
      expect(hPostReadyHang.acquisition.describe('official')).toMatchObject({ quality: '301' })
      hPostReadyHang.acquisition.dispose()

      let releaseSlowCacheRoute!: () => void
      let blockNextCacheRoute = false
      const hReconnectCacheTimeout = harness({
        network: () => ({
          route: async (url: string) => {
            if (blockNextCacheRoute && url.includes('/low.m3u8')) {
              blockNextCacheRoute = false
              await new Promise<void>(resolve => { releaseSlowCacheRoute = resolve })
            }
            return { kind: 'direct' }
          },
          media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct', fallbackDirect: false, startupTimeoutMs: 0 },
        }),
      })
      expect((await hReconnectCacheTimeout.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)).ok).toBe(true)
      expect(hReconnectCacheTimeout.runYtDlp).toHaveBeenCalledTimes(1)
      blockNextCacheRoute = true
      const reconPromise = hReconnectCacheTimeout.reconnect(false)
      await vi.advanceTimersByTimeAsync(6_000)
      // Reconnect MUST succeed without hanging on optional cache write!
      const reconInput = await reconPromise
      expect(reconInput.url).toContain('/live.m3u8')
      // Even when the late route promise later settles, it MUST NOT write back into youtubeCache.
      releaseSlowCacheRoute()
      await vi.advanceTimersByTimeAsync(10)
      expect((await hReconnectCacheTimeout.acquisition.switchQuality('official', '300')).ok).toBe(true)
      expect(hReconnectCacheTimeout.runYtDlp).toHaveBeenCalledTimes(3)
      hReconnectCacheTimeout.acquisition.dispose()
    } finally {
      vi.useRealTimers()
    }

    // 4. Forced HLS downgrade after 720p30 -> adaptive fallback strictly preserves 720p30 fps cap (never upgrades to 720p60).
    const hls720Mixed = {
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.640020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720p60.m3u8' },
        { format_id: '95', protocol: 'm3u8_native', height: 720, fps: 30, vcodec: 'avc1.4d401f', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720p30.m3u8' },
      ],
    }
    const adaptive720p30Only = {
      is_live: true, id: 'abcdefghijk', live_status: 'is_live',
      formats: [
        { format_id: '247', protocol: 'https', height: 720, fps: 30, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=247' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    let fpsPhase: 'hls' | 'adaptive' | 'forced-hls' = 'hls'
    const hFpsCap = harness({
      runYtDlp: vi.fn(async (_url: string, adaptive?: boolean) => {
        if (fpsPhase === 'hls') return hls720Mixed
        if (fpsPhase === 'adaptive') return adaptive ? adaptive720p30Only : { is_live: true, id: 'abcdefghijk', live_status: 'is_live', formats: [] }
        return hls720Mixed
      }),
    })
    expect((await hFpsCap.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '720p30', false)).ok).toBe(true)
    expect(hFpsCap.acquisition.describe('official')).toMatchObject({ quality: '95' })
    fpsPhase = 'adaptive'
    const fbAdaptive = await hFpsCap.reconnect(false)
    expect(fbAdaptive.adaptive?.videoUrl).toContain('itag=247')
    fbAdaptive.onRunPublished?.({ url: 'app://app/buffer/r1/index.m3u8', generation: 'g1', containerRotated: true })
    fpsPhase = 'forced-hls'
    const forcedHls = await hFpsCap.reconnect(true)
    expect(forcedHls.adaptive).toBeUndefined()
    expect(forcedHls.url).toContain('/720p30.m3u8')
    hFpsCap.acquisition.dispose()

    // 5. Direct selection of a decimal-fps adaptive itag (720p29.97) without a string cap preserves 29.97 on forced HLS downgrade (never rounds up to 30).
    const hDecimalFps = harness({
      runYtDlp: vi.fn(async (_url: string, adaptive?: boolean) => adaptive
        ? {
            is_live: true, id: 'abcdefghijk', live_status: 'is_live',
            formats: [
              { format_id: '247', protocol: 'https', height: 720, fps: 29.97, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=247' },
              { format_id: '140', protocol: 'https', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
            ],
          }
        : {
            is_live: true, id: 'abcdefghijk', live_status: 'is_live',
            formats: [
              { format_id: '95', protocol: 'm3u8_native', height: 720, fps: 30, vcodec: 'avc1.4d401f', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720p30.m3u8' },
              { format_id: '94', protocol: 'm3u8_native', height: 720, fps: 29.97, vcodec: 'avc1.4d401f', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720p2997.m3u8' },
            ],
          }),
    })
    expect((await hDecimalFps.acquisition.resolve('https://youtu.be/abcdefghijk', 'youtube', 'official', '247', true)).ok).toBe(true)
    const forcedDecimal = await hDecimalFps.reconnect(true)
    expect(forcedDecimal.adaptive).toBeUndefined()
    expect(forcedDecimal.url).toContain('/720p2997.m3u8')
    hDecimalFps.acquisition.dispose()
  })

  it('renews zero-timeout startup on per-run FFmpeg packetProgress while stripping internal fields and bounding crashing loops', async () => {
    vi.useFakeTimers()
    try {
      // 1. Healthy single-run long GOP advancing packetProgress every 30s survives past 60s and succeeds on first sealed segment.
      const hLongGop = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      const emittedStates: BufferState[] = []
      const unsub = hLongGop.acquisition.subscribe(s => emittedStates.push(s))
      hLongGop.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hLongGop.emit({ role, state: 'buffering', seconds: 0, hasVideo: true, completeSegments: 0, runId: 0, packetProgress: 1 })
        return { url: 'app://app/buffer/long-gop/index.m3u8' }
      })
      const pendingLong = hLongGop.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      await vi.advanceTimersByTimeAsync(30_000)
      hLongGop.emit({ role: 'official', state: 'buffering', seconds: 0, hasVideo: true, completeSegments: 0, runId: 0, packetProgress: 2 })
      await vi.advanceTimersByTimeAsync(45_000)
      hLongGop.emit({ role: 'official', state: 'buffering', seconds: 0, hasVideo: true, completeSegments: 0, runId: 0, packetProgress: 3 })
      await vi.advanceTimersByTimeAsync(30_000)
      // Total 105s > 60s default zero-timeout guard, still alive because packetProgress advanced within run 0.
      hLongGop.emit({ role: 'official', state: 'ready', seconds: 4, hasVideo: true, completeSegments: 1 })
      const okLong = await pendingLong
      expect(okLong).toMatchObject({ ok: true, stream: { quality: '301' } })
      // Internal runId / packetProgress must never leak to external IPC subscribers.
      for (const state of emittedStates) {
        expect(state).not.toHaveProperty('runId')
        expect(state).not.toHaveProperty('packetProgress')
      }
      unsub()
      hLongGop.acquisition.dispose()

      // 2. Repeated unsealed crash-reconnect loops (> 2 failures) stop renewing on packet-only progress and terminate cleanly.
      const hCrashLoop = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      hCrashLoop.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hCrashLoop.emit({ role, state: 'buffering', seconds: 0, hasVideo: true, completeSegments: 0, runId: 0, packetProgress: 1 })
        return { url: 'app://app/buffer/crash-loop/index.m3u8' }
      })
      const pendingCrash = hCrashLoop.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      // 3 consecutive unsealed run failures exhaust the packet-renewal tolerance (max 2).
      for (let r = 0; r < 3; r++) {
        await vi.advanceTimersByTimeAsync(5_000)
        hCrashLoop.emit({ role: 'official', state: 'reconnecting', seconds: 0, completeSegments: 0, failure: { stage: 'connect', code: 'connect-reset', message: 'reset' } })
        await vi.advanceTimersByTimeAsync(5_000)
        hCrashLoop.emit({ role: 'official', state: 'buffering', seconds: 0, hasVideo: true, completeSegments: 0, runId: r + 1, packetProgress: 1 })
      }
      // Advancing packetProgress on run 3 after 3 unsealed failures must NOT keep renewing forever.
      await vi.advanceTimersByTimeAsync(30_000)
      hCrashLoop.emit({ role: 'official', state: 'buffering', seconds: 0, hasVideo: true, completeSegments: 0, runId: 3, packetProgress: 2 })
      await vi.advanceTimersByTimeAsync(35_000)
      const crashRes = await pendingCrash
      expect(crashRes.ok).toBe(false)
      hCrashLoop.acquisition.dispose()

      // 3. Partial-buffer crash loop (1 short 2s segment sealed < 4s YouTube cushion, then 3 failing runs with packetProgress)
      // must count failures since the last sealed segment, reject packet renewal at t=50s (before 60s deadline),
      // and settle at the original t=60s deadline.
      const hPartialLoop = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      hPartialLoop.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hPartialLoop.emit({ role, state: 'buffering', seconds: 2, hasVideo: true, completeSegments: 1, runId: 0, packetProgress: 1 })
        return { url: 'app://app/buffer/partial-loop/index.m3u8' }
      })
      let partialSettled = false
      const pendingPartial = hPartialLoop.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
        .then(res => { partialSettled = true; return res })
      // 3 consecutive unsealed failures over t=0..30s.
      for (let r = 0; r < 3; r++) {
        await vi.advanceTimersByTimeAsync(5_000)
        hPartialLoop.emit({ role: 'official', state: 'stalled', seconds: 2, completeSegments: 1, runId: r, failure: { stage: 'connect', code: 'connect-reset', message: 'reset' } })
        hPartialLoop.emit({ role: 'official', state: 'reconnecting', seconds: 2, completeSegments: 1, runId: r, attempt: r + 1, failure: { stage: 'connect', code: 'connect-reset', message: 'reset' } })
        await vi.advanceTimersByTimeAsync(5_000)
        hPartialLoop.emit({ role: 'official', state: 'buffering', seconds: 2, hasVideo: true, completeSegments: 1, runId: r + 1, packetProgress: 1 })
      }
      // At t=50s (10s BEFORE the 60s deadline), inject packetProgress=2; must NOT renew deadline to t=110s.
      await vi.advanceTimersByTimeAsync(20_000)
      expect(partialSettled).toBe(false)
      hPartialLoop.emit({ role: 'official', state: 'buffering', seconds: 2, hasVideo: true, completeSegments: 1, runId: 3, packetProgress: 2 })
      // Advancing 11s to t=61s must settle at the original 60s deadline.
      await vi.advanceTimersByTimeAsync(11_000)
      expect(partialSettled).toBe(true)
      const partialRes = await pendingPartial
      expect(partialRes.ok).toBe(false)
      hPartialLoop.acquisition.dispose()

      // 3b. Consecutive prepare() failures emitting only 'reconnecting' (no intermediate 'buffering') must each count by runId.
      const hPrepareLoop = harness({
        network: () => ({
          route: async () => ({ kind: 'direct' }),
          media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
        }),
      })
      hPrepareLoop.buffer.start.mockImplementationOnce(async (role, prepare) => {
        await prepare()
        hPrepareLoop.emit({ role, state: 'buffering', seconds: 2, hasVideo: true, completeSegments: 1, runId: 0, packetProgress: 1 })
        return { url: 'app://app/buffer/prepare-loop/index.m3u8' }
      })
      let prepareSettled = false
      const pendingPrepare = hPrepareLoop.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
        .then(res => { prepareSettled = true; return res })
      // 3 back-to-back reconnecting events from distinct failed prepare() runs (runId 1, 2, 3) with NO buffering in between.
      await vi.advanceTimersByTimeAsync(10_000)
      hPrepareLoop.emit({ role: 'official', state: 'reconnecting', seconds: 2, completeSegments: 1, runId: 1, attempt: 1, failure: { stage: 'resolve', code: 'upstream-failed', message: 'fail 1' } })
      await vi.advanceTimersByTimeAsync(10_000)
      hPrepareLoop.emit({ role: 'official', state: 'reconnecting', seconds: 2, completeSegments: 1, runId: 2, attempt: 2, failure: { stage: 'resolve', code: 'upstream-failed', message: 'fail 2' } })
      await vi.advanceTimersByTimeAsync(10_000)
      hPrepareLoop.emit({ role: 'official', state: 'reconnecting', seconds: 2, completeSegments: 1, runId: 3, attempt: 3, failure: { stage: 'resolve', code: 'upstream-failed', message: 'fail 3' } })
      await vi.advanceTimersByTimeAsync(10_000)
      // Run 4 connects at t=40s and advances packets at t=50s without sealing; must NOT renew past original t=60s deadline.
      hPrepareLoop.emit({ role: 'official', state: 'buffering', seconds: 2, hasVideo: true, completeSegments: 1, runId: 4, packetProgress: 1 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(prepareSettled).toBe(false)
      hPrepareLoop.emit({ role: 'official', state: 'buffering', seconds: 2, hasVideo: true, completeSegments: 1, runId: 4, packetProgress: 2 })
      await vi.advanceTimersByTimeAsync(11_000)
      expect(prepareSettled).toBe(true)
      expect((await pendingPrepare).ok).toBe(false)
      hPrepareLoop.acquisition.dispose()

      // 4. scheduleMetadataSync reading raw stateOf() with internal runId/packetProgress must strip them before subscriber emission.
      const hSyncStrip = harness()
      ;(hSyncStrip.buffer as { stateOf?: (role: string) => BufferState | undefined }).stateOf = () => ({
        role: 'official',
        state: 'buffering',
        seconds: 2,
        hasVideo: true,
        completeSegments: 1,
        runId: 2,
        packetProgress: 9,
      })
      const syncEmitted: BufferState[] = []
      const unsubSync = hSyncStrip.acquisition.subscribe(s => syncEmitted.push(s))
      const syncOk = await hSyncStrip.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      expect(syncOk.ok).toBe(true)
      const reconnectedSync = await hSyncStrip.reconnect(false)
      reconnectedSync.onRunPublished?.({ url: 'app://app/buffer/session/official/g2/index.m3u8', generation: 'g2', containerRotated: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(syncEmitted.some(s => s.url === 'app://app/buffer/session/official/g2/index.m3u8')).toBe(true)
      for (const s of syncEmitted) {
        expect(s).not.toHaveProperty('runId')
        expect(s).not.toHaveProperty('packetProgress')
      }
      unsubSync()
      hSyncStrip.acquisition.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('strictly whitelist-sanitizes candidate refusal fast-fail details and preserves room-not-found code', async () => {
    // 1. Bilibili -101 on candidate reconnect must strip upstream message & path-embedded token while preserving numeric -101.
    let biliCalls = 0
    const hBili = harness({
      fetchImpl: vi.fn<typeof fetch>(async () => {
        biliCalls += 1
        if (biliCalls === 1) {
          return new Response(JSON.stringify({
            code: 0,
            data: {
              room_id: 22637261,
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 10000, desc: '原画' }],
                  stream: [{
                    protocol_name: 'http_stream',
                    format: [{
                      format_name: 'flv',
                      codec: [{
                        codec_name: 'avc',
                        current_qn: 10000,
                        accept_qn: [10000],
                        base_url: '/live/stream.flv',
                        url_info: [{ host: 'https://cn-sh.bilivideo.com', extra: '?token=PUBLIC' }],
                      }],
                    }],
                  }],
                },
              },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          code: -101,
          message: '账号未登录 https://api.live.bilibili.com/sig/SECRET_PATH_TOKEN/play',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    })
    hBili.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare()
      // Simulate pre-first-segment reconnect resolve returning Bilibili -101 refusal.
      await prepare().catch(() => {})
      return { url: 'app://app/buffer/bili-refused/index.m3u8' }
    })
    const biliRes = await hBili.acquisition.resolve('https://live.bilibili.com/22637261', 'bilibili', 'official')
    expect(biliRes).toMatchObject({ ok: false, failure: { code: 'login-required', detail: { code: -101 } } })
    expect(JSON.stringify(biliRes)).not.toMatch(/SECRET_PATH_TOKEN|api\.live\.bilibili\.com|账号未登录/)
    hBili.acquisition.dispose()

    // 2. room-not-found on candidate reconnect preserves its dedicated public code instead of source-resolve-failed.
    let roomCalls = 0
    const hNotFound = harness({
      fetchImpl: vi.fn<typeof fetch>(async () => {
        roomCalls += 1
        if (roomCalls === 1) {
          return new Response(JSON.stringify({
            code: 0,
            data: {
              room_id: 22637261,
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 10000, desc: '原画' }],
                  stream: [{
                    protocol_name: 'http_stream',
                    format: [{
                      format_name: 'flv',
                      codec: [{
                        codec_name: 'avc',
                        current_qn: 10000,
                        accept_qn: [10000],
                        base_url: '/live/stream.flv',
                        url_info: [{ host: 'https://cn-sh.bilivideo.com', extra: '?token=PUBLIC' }],
                      }],
                    }],
                  }],
                },
              },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          code: 19002000,
          message: '房间不存在 https://api.live.bilibili.com/sig/LEAKED_ROOM_PATH',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    })
    hNotFound.buffer.start.mockImplementationOnce(async (_role, prepare) => {
      await prepare()
      await prepare().catch(() => {})
      return { url: 'app://app/buffer/bili-not-found/index.m3u8' }
    })
    const notFoundRes = await hNotFound.acquisition.resolve('https://live.bilibili.com/22637261', 'bilibili', 'official')
    expect(notFoundRes).toMatchObject({ ok: false, failure: { code: 'room-not-found', detail: { code: 19002000 } } })
    expect(JSON.stringify(notFoundRes)).not.toMatch(/LEAKED_ROOM_PATH|api\.live\.bilibili\.com/)
    hNotFound.acquisition.dispose()

    // 3. Committed active-stream Bilibili -101 refusal through real BufferManager + IPC preserves numeric -101 and strips upstream text.
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1-bili-active-refusal-'))
    let spawnedChild: (BufferChild & EventEmitter) | undefined
    const realBuffer = new BufferManager({
      userDataDir: tmpDir,
      ffmpegPath: process.execPath,
      pollIntervalMs: 10,
      backoffMs: [10],
      maxReconnects: 5,
      readySeconds: 1,
      spawn: (_cmd, _args, opts) => {
        const stdout = new EventEmitter()
        const child = Object.assign(new EventEmitter(), {
          stdout,
          stderr: Object.assign(new EventEmitter(), { resume: () => {} }),
          kill: vi.fn(() => true),
        }) as unknown as BufferChild & EventEmitter
        spawnedChild = child
        const dir = String(opts.cwd)
        void (async () => {
          const segName = 'segment_0_000000000.ts'
          await writeFile(path.join(dir, segName), Buffer.alloc(188))
          await writeFile(path.join(dir, 'raw_0.m3u8'), `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\n${segName}\n`)
          stdout.emit('data', Buffer.from('frame=30\nout_time_us=1000000\nprogress=continue\n'))
        })()
        return child
      },
      killTree: async () => {},
    })
    let activeBiliCalls = 0
    const hActiveBili = harness({
      buffer: realBuffer,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        activeBiliCalls += 1
        if (activeBiliCalls === 1) {
          return new Response(JSON.stringify({
            code: 0,
            data: {
              room_id: 22637261,
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 10000, desc: '原画' }],
                  stream: [{
                    protocol_name: 'http_stream',
                    format: [{
                      format_name: 'flv',
                      codec: [{
                        codec_name: 'avc',
                        current_qn: 10000,
                        accept_qn: [10000],
                        base_url: '/live/stream.flv',
                        url_info: [{ host: 'https://cn-sh.bilivideo.com', extra: '?token=PUBLIC' }],
                      }],
                    }],
                  }],
                },
              },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          code: -101,
          message: '账号未登录 https://api.live.bilibili.com/sig/ACTIVE_SECRET_PATH/play',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    })
    const activeService = createDesktopService({ dataDir: tmpDir, proxy: hActiveBili.proxy, registerMedia: () => '', acquisition: hActiveBili.acquisition })
    let resolveFailedState!: (state: BufferState) => void
    const failedStatePromise = new Promise<BufferState>(resolve => { resolveFailedState = resolve })
    const unsubActive = hActiveBili.acquisition.subscribe(state => {
      if (state.role === 'official' && state.state === 'failed') resolveFailedState(state)
    })
    try {
      const ipcStarted = await activeService.invoke('resolve', {
        input: 'https://live.bilibili.com/22637261',
        platform: 'bilibili',
        role: 'official',
      })
      expect(ipcStarted).toMatchObject({ ok: true, value: { ok: true } })
      // Trigger a committed active-stream reconnect that receives Bilibili -101.
      spawnedChild!.emit('close', 1)
      const failedState = await failedStatePromise
      expect(failedState).toMatchObject({
        state: 'failed',
        retriesRemaining: 0,
        failure: { code: 'login-required', detail: { code: -101 } },
      })
      expect(JSON.stringify(failedState)).not.toMatch(/ACTIVE_SECRET_PATH|api\.live\.bilibili\.com|账号未登录/)

      // Also verify direct IPC resolve refusal sanitization path.
      const ipcDirectRefusal = await activeService.invoke('resolve', {
        input: 'https://live.bilibili.com/22637261',
        platform: 'bilibili',
        role: 'commentary',
      })
      expect(ipcDirectRefusal).toMatchObject({
        ok: true,
        value: { ok: false, failure: { code: 'login-required', detail: { code: -101 } } },
      })
      expect(JSON.stringify(ipcDirectRefusal)).not.toMatch(/ACTIVE_SECRET_PATH|api\.live\.bilibili\.com|账号未登录/)
    } finally {
      unsubActive()
      activeService.dispose()
      hActiveBili.acquisition.dispose()
      await realBuffer.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('acquires RTMP/RTMPS with shared access scope and redirect state, never probes HTTP, and rejects explicit headers', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('RTMP must never trigger HTTP fetch/probe') })
    const h = harness({ fetchImpl })
    try {
      const rtmpUrl = 'rtmps://stream.example.com/live/SECRET_STREAM_KEY?token=PRIVATE'
      const first = await h.acquisition.resolve(rtmpUrl, 'direct', 'official', undefined, true, { label: '主舞台 RTMP' })
      expect(first).toMatchObject({
        ok: true,
        stream: {
          platform: 'direct',
          kind: 'hls',
          label: '主舞台 RTMP',
          url: expect.stringContaining('app://app/buffer/'),
        },
      })
      expect(JSON.stringify(first)).not.toMatch(/SECRET_STREAM_KEY|PRIVATE/)
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(h.inputs[0]).toMatchObject({
        url: rtmpUrl,
        rtmp: { url: rtmpUrl },
      })
      expect(h.inputs[0]?.rtmp?.mediaAccess).toBeDefined()
      expect(h.inputs[0]?.rtmp?.redirectState).toBeDefined()

      // Reconnect shares the same MediaAccessScope and RtmpRedirectState across runs.
      const reconnected = await h.reconnect()
      expect(reconnected.rtmp?.mediaAccess).toBe(h.inputs[0]?.rtmp?.mediaAccess)
      expect(reconnected.rtmp?.redirectState).toBe(h.inputs[0]?.rtmp?.redirectState)

      // Explicit direct headers (even an empty object) are rejected for RTMP/RTMPS.
      const rejectedWithHeader = await h.acquisition.resolve(rtmpUrl, 'direct', 'commentary', undefined, true, {
        headers: { Referer: 'https://example.com/' },
      })
      expect(rejectedWithHeader).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
      const rejectedWithEmptyHeaders = await h.acquisition.resolve(rtmpUrl, 'direct', 'commentary', undefined, true, {
        headers: {},
      })
      expect(rejectedWithEmptyHeaders).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })

      // Service API also refuses raw control chars and explicit headers on RTMP.
      const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
      expect(await service.invoke('resolve', {
        input: 'rtmp://stream.example.com/live/key\n',
        platform: 'direct',
        role: 'commentary',
      })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await service.invoke('resolve', {
        input: 'rtmp://stream.example.com/live/key',
        platform: 'direct',
        role: 'commentary',
        direct: { headers: {} },
      })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      service.dispose()
    } finally {
      h.acquisition.dispose()
    }
  })

  it('replaces an active stream with RTMP cleanly, updates redirect target across reconnects, and cancels/stops cleanly', async () => {
    const h = harness()
    try {
      const initial = await h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official')
      expect(initial.ok).toBe(true)

      const switched = await h.acquisition.resolve('rtmp://live.example.com/app/stream', 'direct', 'official')
      expect(switched).toMatchObject({ ok: true, stream: { platform: 'direct', kind: 'hls', url: expect.stringContaining('app://app/buffer/') } })
      const firstInput = h.inputs.at(-1)!
      expect(firstInput.rtmp?.url).toBe('rtmp://live.example.com/app/stream')
      // Simulate mid-playback 302 redirect callback -> next reconnect targets redirected URL on the same scope/state.
      firstInput.rtmp?.onRedirect?.('rtmp://edge2.example.com/app/stream')
      const reconnected = await h.reconnect()
      expect(reconnected.rtmp?.url).toBe('rtmp://edge2.example.com/app/stream')
      expect(reconnected.rtmp?.mediaAccess?.scope).toBe(firstInput.rtmp?.mediaAccess?.scope)
      expect(reconnected.rtmp?.mediaAccess?.entry).toBe(false)
      expect(reconnected.rtmp?.redirectState).toBe(firstInput.rtmp?.redirectState)

      // Failed RTMP resolution (invalid URL) while active keeps the existing active RTMP slot intact.
      const invalid = await h.acquisition.resolve('rtmp://live.example.com/missing-playpath', 'direct', 'official')
      expect(invalid.ok).toBe(false)
      expect(h.acquisition.describe('official')).toMatchObject({ platform: 'direct', kind: 'hls' })

      await h.acquisition.stop('official')
      expect(h.buffer.stop).toHaveBeenCalledWith('official')
    } finally {
      h.acquisition.dispose()
    }
  })

  it('preserves S2 1080p fast-start by default and activates AV1/VP9 low-bitrate codec selection + exclusions only when explicitly enabled', async () => {
    const multiCodecInfo = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, tbr: 6200, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/301.m3u8' },
        { format_id: '140', protocol: 'https', ext: 'm4a', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
        { format_id: '399', protocol: 'https', ext: 'mp4', height: 1080, fps: 60, tbr: 2400, vcodec: 'av01.0.08M.08', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=399' },
        { format_id: '303', protocol: 'https', ext: 'webm', height: 1080, fps: 60, tbr: 3400, vcodec: 'vp9', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=303' },
      ],
    }

    // 1. Default (`youtubePreferLowBitrate: false`): keeps S2 1080p fast-start (`adaptive === false` on initial AND reconnect).
    const defaultRunYtDlp = vi.fn(async (_url: string, _adaptive?: boolean) => multiCodecInfo)
    const hDefault = harness({
      runYtDlp: defaultRunYtDlp,
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: { ...DEFAULT_MEDIA_NETWORK, youtubePreferLowBitrate: false },
      }),
    })
    try {
      const first = await hDefault.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      expect(first).toMatchObject({ ok: true, stream: { quality: '301' } })
      if (first.ok) expect(first.stream.videoCodec).toBeUndefined()
      expect(defaultRunYtDlp.mock.calls[0]?.[1]).toBe(false)
      await hDefault.reconnect()
      expect(defaultRunYtDlp.mock.calls[1]?.[1]).toBe(false)
    } finally {
      hDefault.acquisition.dispose()
    }

    // 2. Explicit `youtubePreferLowBitrate: true`: extracts adaptive on initial + reconnect, picks AV1, and steps down on restart exclusion.
    let hardware = true
    const lowRunYtDlp = vi.fn(async (_url: string, _adaptive?: boolean) => multiCodecInfo)
    const hLow = harness({
      runYtDlp: lowRunYtDlp,
      preferHardwareCodecs: () => hardware,
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: { ...DEFAULT_MEDIA_NETWORK, youtubePreferLowBitrate: true },
      }),
    })
    try {
      const av1 = await hLow.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      expect(av1).toMatchObject({ ok: true, stream: { quality: '399', videoCodec: 'av1' } })
      expect(lowRunYtDlp.mock.calls[0]?.[1]).toBe(true)
      expect(hLow.inputs[0]).toMatchObject({ youtubeCodecFallback: true, videoCodec: 'av1' })

      // Reconnect stays on adaptive extraction when low-bitrate is enabled.
      await hLow.reconnect()
      expect(lowRunYtDlp.mock.calls[1]?.[1]).toBe(true)

      // Restart with excludeVideoCodecs: ['av1'] maps pinned format '399' back to 1080p60 cap and picks VP9 ('303').
      const vp9 = await hLow.acquisition.restart('official', { excludeVideoCodecs: ['av1'] })
      expect(vp9).toMatchObject({ ok: true, stream: { quality: '303', videoCodec: 'vp9' } })

      // Restart excluding both ['av1', 'vp9'] falls back to fast-start H.264 HLS ('301') with adaptive === false.
      const beforeBoth = lowRunYtDlp.mock.calls.length
      const h264 = await hLow.acquisition.restart('official', { excludeVideoCodecs: ['vp9'] })
      expect(h264).toMatchObject({ ok: true, stream: { quality: '301' } })
      if (h264.ok) expect(h264.stream.videoCodec).toBeUndefined()
      expect(lowRunYtDlp.mock.calls[beforeBoth]?.[1]).toBe(false)

      // Software decode mode (`preferHardwareCodecs: () => false`) prefers VP9 over AV1 directly.
      hardware = false
      const soft = await hLow.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'commentary', '1080p', false)
      expect(soft).toMatchObject({ ok: true, stream: { quality: '303', videoCodec: 'vp9' } })
    } finally {
      hLow.acquisition.dispose()
    }
  })

  it('defers active.publicStream and fallback notice publication until segment commit, and rejects pre-publish YouTube auth invalidation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-acq-deferred-pub-'))
    const children: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; stdio: unknown[]; kill: () => boolean }> = []
    const args: string[][] = []
    const pulls: Array<{ fail: (error: Error) => void }> = []
    const states: BufferState[] = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: 'ffmpeg',
      pollIntervalMs: 20,
      readySeconds: 2,
      deleteGraceMs: 0,
      adaptiveTransport: async () => ({ audioInput: 'pipe:3', extraPipe: true, close: vi.fn() }),
      spawn: (_file, command) => {
        const ee = new EventEmitter()
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const child = Object.assign(ee, {
          stdin, stdout, stderr, stdio: [stdin, stdout, stderr, new PassThrough()],
          kill() { ee.emit('close', 1); return true },
        })
        children.push(child)
        args.push(command)
        return child as unknown as BufferChild
      },
      pullAdaptive: async (_source, options) => new Promise<void>((_resolve, reject) => {
        pulls.push({ fail: reject })
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
      killTree: async child => { child.kill() },
    })
    const writeRunSegments = async (runIndex: number) => {
      const dir = path.dirname(args[runIndex]!.at(-1)!)
      await writeFile(path.join(dir, `init_${runIndex}.mp4`), 'init')
      const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-MAP:URI="init_${runIndex}.mp4"`, '#EXT-X-MEDIA-SEQUENCE:0']
      for (let i = 0; i < 3; i++) {
        const uri = `segment_${runIndex}_${String(i).padStart(9, '0')}.m4s`
        await writeFile(path.join(dir, uri), 'frag')
        lines.push('#EXTINF:2,', uri)
      }
      await writeFile(path.join(dir, `raw_${runIndex}.m3u8`), lines.join('\n') + '\n')
      children[runIndex]!.stdout.write('frame=180\nout_time_us=6000000\n')
    }
    const multiCodecInfo = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, tbr: 6200, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/301.m3u8' },
        { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
        { format_id: '399', protocol: 'https', ext: 'mp4', height: 1080, fps: 60, tbr: 2400, vcodec: 'av01.0.08M.08', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=399' },
      ],
    }
    let authRev = 1
    const logins = {
      cookieHeader: vi.fn(async () => ''),
      twitchAuthorization: vi.fn(async () => ''),
      login: vi.fn(async () => ({ cookieCount: 2, authKeysPresent: [] as string[] })),
      logout: vi.fn(async () => { authRev++ }),
      youtubeAuthRevision: () => authRev,
      loginStatus: vi.fn(async (): Promise<LoginStatus> => {
        const empty = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
        return { youtube: { ...empty }, twitch: { ...empty }, douyu: { ...empty }, bilibili: { ...empty }, huya: { ...empty }, douyin: { ...empty } }
      }),
    }
    const multiRunYtDlp = vi.fn(async () => multiCodecInfo)
    const multiProxy = { ...resolveConfig({}).proxy, hosts: ['*'] }
    const multiDns = async () => ['8.8.8.8']
    const multiNetwork = () => ({
      route: async () => ({ kind: 'direct' as const }),
      media: { ...DEFAULT_MEDIA_NETWORK, youtubePreferLowBitrate: true },
    })
    const multiHost = createInProcessPluginHost({ proxy: multiProxy, dns: multiDns, runYtDlp: multiRunYtDlp, logins, network: multiNetwork })
    const acquisition = new Acquisition({
      buffer: manager,
      logins,
      runYtDlp: multiRunYtDlp,
      proxy: multiProxy,
      dns: multiDns,
      platformHost: multiHost.platformHost,
      network: multiNetwork,
    })
    const origMultiDispose = acquisition.dispose.bind(acquisition)
    acquisition.dispose = () => { origMultiDispose(); multiHost.dispose() }
    acquisition.subscribe(s => states.push(s))
    try {
      // 1. Initial AV1 adaptive run publishes segments and commits activeSlot.
      const opening = acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', false)
      await vi.waitFor(() => expect(children).toHaveLength(1))
      await writeRunSegments(0)
      const first = await opening
      expect(first).toMatchObject({ ok: true, stream: { quality: '399', videoCodec: 'av1' } })
      const initialGen = acquisition.describe('official')!.bufferGeneration!

      // 2. Adaptive fails twice -> BufferManager steps to hlsOnly ('301', H.264) in prepare().
      // BEFORE Run 2 publishes a segment, active.publicStream MUST still show AV1 ('399') and NO notice!
      pulls[0]!.fail(new Error('adaptive drop 1'))
      await vi.waitFor(() => expect(pulls).toHaveLength(2), { timeout: 3_000 })
      pulls[1]!.fail(new Error('adaptive drop 2'))
      await vi.waitFor(() => expect(children).toHaveLength(3), { timeout: 3_000 })
      expect(acquisition.describe('official')).toMatchObject({ quality: '399', videoCodec: 'av1', bufferGeneration: initialGen })
      expect(states.at(-1)?.notice).toBeUndefined()

      // 3. Invalidate YouTube auth BEFORE Run 2 publishes -> canPublishRun/onRunPublished returns false,
      // leaving active.publicStream AND the live playlist untouched (no segment_2_*) and discarding pendingNotice!
      await acquisition.logout('youtube')
      await writeRunSegments(2)
      await new Promise<void>(resolve => setTimeout(resolve, 120))
      expect(acquisition.describe('official')).toMatchObject({ quality: '399', videoCodec: 'av1', bufferGeneration: initialGen })
      expect(states.some(s => s.notice?.code === 'youtube-adaptive-fallback')).toBe(false)
      if (first.ok) {
        const livePlaylist = await (await manager.handle(new Request(first.stream.url))).text()
        expect(livePlaylist).toContain('segment_0_')
        expect(livePlaylist).not.toContain('segment_2_')
      }
    } finally {
      acquisition.dispose()
      await manager.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('R4-Medium #4 + R5-Medium #3: producer-scoped stopBuffer stops only the matching producerId (invariant across reconnects) and leaves newer/other producers untouched', async () => {
    const h = harness()
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
    try {
      const resolved = await h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'commentary')
      expect(resolved.ok).toBe(true)
      const stream = resolved.ok ? resolved.stream : null
      expect(stream).not.toBeNull()
      const activeProducerId = stream!.producerId!
      const activeGen = stream!.bufferGeneration!
      const activeUrl = stream!.url
      expect(activeProducerId).toBeGreaterThan(0)
      h.buffer.stop.mockClear()

      // Invalid producer/generation/url arguments rejected at desktop service boundary.
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedProducerId: -1 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedBufferGeneration: -1 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedUrl: '' })).toMatchObject({ ok: false, code: 'invalid-arguments' })

      // Mismatched producerId, generation, or URL MUST NOT stop the active healthy buffer!
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedProducerId: activeProducerId + 1 })).toMatchObject({ ok: true })
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedBufferGeneration: activeGen + 1, expectedUrl: activeUrl })).toMatchObject({ ok: true })
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedBufferGeneration: activeGen, expectedUrl: 'app://app/buffer/other/index.m3u8' })).toMatchObject({ ok: true })
      expect(h.buffer.stop).not.toHaveBeenCalled()
      expect(h.acquisition.describe('commentary')?.url).toBe(activeUrl)

      // Exact matching producerId cleanly stops the candidate buffer even without URL/bufferGeneration!
      expect(await service.invoke('stopBuffer', { role: 'commentary', expectedProducerId: activeProducerId })).toMatchObject({ ok: true })
      expect(h.buffer.stop).toHaveBeenCalledWith('commentary')
      expect(h.acquisition.describe('commentary')).toBeNull()

      // Plain `{ role }` call without optional fields remains backwards-compatible!
      expect(await service.invoke('stopBuffer', { role: 'commentary' })).toMatchObject({ ok: true })
    } finally {
      service.dispose()
      h.acquisition.dispose()
    }
  })

  it('forwards retainSeconds with compactStream clamping and validates retainSeconds at the desktop service boundary', async () => {
    const h = harness()
    const service = createDesktopService({ dataDir: '.', proxy: h.proxy, registerMedia: () => '', acquisition: h.acquisition })
    try {
      // 1. Desktop service strictly rejects out-of-range or non-integer retainSeconds on resolve/switchQuality.
      for (const bad of [29, 601, 120.5, '180', null]) {
        expect(await service.invoke('resolve', { input: 'https://8.8.8.8/live.flv', platform: 'direct', role: 'official', retainSeconds: bad }))
          .toMatchObject({ ok: false, code: 'invalid-arguments' })
        expect(await service.invoke('switchQuality', { role: 'official', quality: 'auto', retainSeconds: bad }))
          .toMatchObject({ ok: false, code: 'invalid-arguments' })
      }

      // 2. Valid retainSeconds (300 s) reaches buffer.start and populates stream.bufferRetainSeconds.
      const resolved = await service.invoke('resolve', {
        input: 'https://8.8.8.8/live.flv',
        platform: 'direct',
        role: 'official',
        retainSeconds: 300,
      })
      expect(resolved).toMatchObject({ ok: true, value: { ok: true, stream: { bufferRetainSeconds: 300 } } })
      expect(h.buffer.start).toHaveBeenLastCalledWith('official', expect.any(Function), expect.objectContaining({ retainSeconds: 300 }))

      // 3. compactStream clamps retention to min(retainSeconds, 45) for extra streams (300 -> 45, 30 -> 30) while leaving commentary unaffected.
      const extraId = 'stream-00000000000000000000000000000001' as const
      const compactLarge = await h.acquisition.resolve(
        'https://8.8.8.8/live.flv', 'direct', extraId, undefined, undefined, undefined, undefined, undefined, undefined, true, 300,
      )
      expect(compactLarge).toMatchObject({ ok: true, stream: { bufferRetainSeconds: 45 } })
      expect(h.buffer.start).toHaveBeenLastCalledWith(extraId, expect.any(Function), expect.objectContaining({ retainSeconds: 45 }))

      const compactSmall = await h.acquisition.resolve(
        'https://8.8.8.8/live.flv', 'direct', extraId, undefined, undefined, undefined, undefined, undefined, undefined, true, 30,
      )
      expect(compactSmall).toMatchObject({ ok: true, stream: { bufferRetainSeconds: 30 } })
      expect(h.buffer.start).toHaveBeenLastCalledWith(extraId, expect.any(Function), expect.objectContaining({ retainSeconds: 30 }))

      const commentaryNotCompacted = await h.acquisition.resolve(
        'https://8.8.8.8/live.flv', 'direct', 'commentary', undefined, undefined, undefined, undefined, undefined, undefined, true, 300,
      )
      expect(commentaryNotCompacted).toMatchObject({ ok: true, stream: { bufferRetainSeconds: 300 } })
      expect(h.buffer.start).toHaveBeenLastCalledWith('commentary', expect.any(Function), expect.objectContaining({ retainSeconds: 300 }))

      // 4. restart with a new retainSeconds overrides the stored retention for that role.
      const restarted = await h.acquisition.restart('official', { retainSeconds: 600 })
      expect(restarted).toMatchObject({ ok: true, stream: { bufferRetainSeconds: 600 } })
      expect(h.buffer.start).toHaveBeenLastCalledWith('official', expect.any(Function), expect.objectContaining({ retainSeconds: 600 }))
    } finally {
      service.dispose()
      h.acquisition.dispose()
    }
  })

  it('resets reconnect CDN rotation after stable runs for Bilibili and Douyu without drifting onto PCDN/scdn, and ignores source-resolve-failed blips', async () => {
    let failBiliResolve = false
    const biliPayload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 10000, desc: '原画' }],
            stream: [{
              protocol_name: 'http_hls',
              format: [{
                format_name: 'fmp4',
                codec: [{
                  codec_name: 'avc',
                  current_qn: 10000,
                  accept_qn: [10000],
                  base_url: '/live.m3u8',
                  url_info: [
                    { host: 'https://d1--cn-gotcha04.bilivideo.com', extra: '?node=official-0' },
                    { host: 'https://cn-sh-ct-01-12.bilivideo.com', extra: '?node=official-1' },
                    { host: 'https://xy112x34x56x78xy.mcdn.bilivideo.cn:486', extra: '?node=mcdn' },
                  ],
                }],
              }],
            }],
          },
        },
      },
    }
    const hBili = harness({
      fetchImpl: async () => {
        if (failBiliResolve) return new Response('gateway error', { status: 502 })
        return Response.json(biliPayload)
      },
    })
    try {
      const initial = await hBili.acquisition.resolve('123456', 'bilibili', 'commentary', '10000')
      expect(initial.ok).toBe(true)
      expect(hBili.inputs[0]?.url).toBe('https://d1--cn-gotcha04.bilivideo.com/live.m3u8?node=official-0')

      // Routine reconnect after a stable run must stay on official-0, never drifting onto official-1 or mcdn.
      const afterStable1 = await hBili.reconnect(false, {
        lastRun: { published: true, stable: true, publishedDurationMs: 60_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(afterStable1.url).toBe('https://d1--cn-gotcha04.bilivideo.com/live.m3u8?node=official-0')

      // Transient API resolve failure must not advance the CDN offset into official-1 or mcdn.
      failBiliResolve = true
      await expect(hBili.reconnect(false, {
        lastRun: { published: true, stable: true, publishedDurationMs: 60_000, observedMedia: true, reason: 'upstream-ended' },
      })).rejects.toThrow()
      failBiliResolve = false
      const afterResolveBlip = await hBili.reconnect(false, {
        lastRun: { published: false, stable: false, publishedDurationMs: 0, observedMedia: false, reason: 'source-resolve-failed' },
      })
      expect(afterResolveBlip.url).toBe('https://d1--cn-gotcha04.bilivideo.com/live.m3u8?node=official-0')

      // Consecutive unstable media failures rotate official-0 -> official-1 -> mcdn (only after official CDNs are exhausted).
      const afterUnstable1 = await hBili.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 5_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      expect(afterUnstable1.url).toBe('https://cn-sh-ct-01-12.bilivideo.com/live.m3u8?node=official-1')

      // On a single-format 3-CDN room, hitting format-fallback threshold still continues rotating onto index 2 (mcdn)
      // instead of getting trapped cycling [0, 1].
      const afterUnstable2 = await hBili.reconnect(false, {
        lastRun: { published: false, stable: false, publishedDurationMs: 0, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(afterUnstable2.url).toBe('https://xy112x34x56x78xy.mcdn.bilivideo.cn:486/live.m3u8?node=mcdn')

      // Once a run stabilizes again, the next reconnect returns to official-0.
      const recovered = await hBili.reconnect(false, {
        lastRun: { published: true, stable: true, publishedDurationMs: 45_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(recovered.url).toBe('https://d1--cn-gotcha04.bilivideo.com/live.m3u8?node=official-0')
    } finally {
      hBili.acquisition.dispose()
    }

    // Douyu: stable runs reset lineAttempt to 0 (regular CDN, avoiding scdn), while consecutive unstable runs rotate across regular CDNs without ever drifting onto scdn.
    const seed = { rand_str: 'seed', key: 'key', enc_time: 1, is_special: 0, enc_data: 'enc' }
    const douyuCdns = [{ name: '线路1', cdn: 'ws-h5' }, { name: '线路5', cdn: 'tct-h5' }, { name: '共享', cdn: 'scdncth5' }]
    const hDouyu = harness({
      resolveDouyuRoom: async () => ({ ok: true, identity: { room: '6979222', inputRoom: '6657' } }),
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('getEncryption')) return Response.json({ error: 0, data: seed })
        const reqCdn = new URLSearchParams(String(init?.body)).get('cdn') ?? ''
        const actualCdn = reqCdn || 'ws-h5'
        return Response.json({
          error: 0,
          data: {
            rtmp_url: `https://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: 'stream.flv',
            rtmp_cdn: actualCdn,
            rate: 0,
            cdnsWithName: douyuCdns,
          },
        })
      },
    })
    try {
      expect((await hDouyu.acquisition.resolve('6657', 'douyu', 'official')).ok).toBe(true)
      expect(hDouyu.inputs[0]?.url).toBe('https://ws-h5.douyucdn.invalid/live/stream.flv')

      const stableReconnect = await hDouyu.reconnect(false, {
        lastRun: { published: true, stable: true, publishedDurationMs: 60_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(stableReconnect.url).toBe('https://ws-h5.douyucdn.invalid/live/stream.flv')

      const unstable1 = await hDouyu.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      expect(unstable1.url).toBe('https://tct-h5.douyucdn.invalid/live/stream.flv')

      const unstable2 = await hDouyu.reconnect(false, {
        lastRun: { published: false, stable: false, publishedDurationMs: 0, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(unstable2.url).toBe('https://ws-h5.douyucdn.invalid/live/stream.flv')

      const stableAgain = await hDouyu.reconnect(false, {
        lastRun: { published: true, stable: true, publishedDurationMs: 60_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(stableAgain.url).toBe('https://ws-h5.douyucdn.invalid/live/stream.flv')
    } finally {
      hDouyu.acquisition.dispose()
    }
  })

  it('falls back Bilibili fMP4 HLS to FLV post-publish without breaking DVR buffer boundary under lowLatencyByDefault, and clears exclusions after all formats exhaust', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'syncer-bili-post-format-'))
    const spawned: Array<{ url: string; child: BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough } }> = []
    const spawn = vi.fn((_file: string, args: string[]) => {
      const inputUrl = args[args.indexOf('-i') + 1]!
      const child = Object.assign(new EventEmitter(), {
        pid: 4820 + spawned.length,
        stderr: new PassThrough(),
        stdout: new PassThrough(),
        kill: vi.fn(() => { child.emit('close', null, 'SIGKILL'); return true }),
      }) as BufferChild & EventEmitter & { stderr: PassThrough; stdout: PassThrough }
      spawned.push({ url: inputUrl, child })
      const manifest = args.at(-1)!
      const directory = path.dirname(manifest)
      const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]!
      const ext = args.includes('fmp4') ? 'm4s' : 'ts'
      setImmediate(async () => {
        // Run 0 (fmp4-0, #1), Run 2 (flv-0, #3), and Run 4 (recovered fmp4-0, #5) publish in legacy TS DVR.
        // Run 1 (fmp4-mcdn, #2) and Run 3 (flv-1, #4) exit immediately before stabilizing.
        if (spawned.length === 2 || spawned.length === 4) {
          child.emit('close', 1)
          return
        }
        const segment = `segment_${run}_000000000.${ext}`
        await writeFile(path.join(directory, segment), `segment-bytes-${spawned.length}`)
        await writeFile(manifest, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${segment}\n`)
        child.stdout.write('frame=60\nout_time_us=4000000\n')
      })
      return child
    })
    const manager = new BufferManager({
      userDataDir: tmpDir,
      ffmpegPath: 'fake-ffmpeg',
      spawn,
      killTree: async child => { child.kill('SIGKILL') },
      pollIntervalMs: 15,
      backoffMs: [10],
      maxReconnects: 10,
      deleteGraceMs: 0,
      lowLatencyByDefault: true,
    })
    const biliPayload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 10000, desc: '原画' }],
            stream: [
              {
                protocol_name: 'http_hls',
                format: [{
                  format_name: 'fmp4',
                  codec: [{
                    codec_name: 'avc',
                    current_qn: 10000,
                    accept_qn: [10000],
                    base_url: '/live.m3u8',
                    url_info: [
                      { host: 'https://d1--cn-gotcha208.bilivideo.com', extra: '?node=fmp4-0' },
                      { host: 'https://cn-sh-ct-01-12.bilivideo.com', extra: '?node=fmp4-1' },
                      { host: 'https://xy112x34x56x78xy.mcdn.bilivideo.cn:486', extra: '?node=fmp4-2' },
                    ],
                  }],
                }],
              },
              {
                protocol_name: 'http_stream',
                format: [{
                  format_name: 'flv',
                  codec: [{
                    codec_name: 'avc',
                    current_qn: 10000,
                    accept_qn: [10000],
                    base_url: '/live.flv',
                    url_info: [
                      { host: 'https://d1--cn-gotcha04.bilivideo.com', extra: '?node=flv-0' },
                      { host: 'https://cn-bj-ct-01-01.bilivideo.com', extra: '?node=flv-1' },
                    ],
                  }],
                }],
              },
            ],
          },
        },
      },
    }
    const h = harness({
      buffer: manager,
      fetchImpl: async () => Response.json(biliPayload),
      network: () => ({
        route: async () => ({ kind: 'direct' as const }),
        media: DEFAULT_MEDIA_NETWORK,
      }),
    })
    try {
      const initial = await h.acquisition.resolve('123456', 'bilibili', 'commentary', '10000')
      expect(initial.ok).toBe(true)
      const initialUrl = initial.ok ? initial.stream.url : ''
      const initialGen = initial.ok ? initial.stream.bufferGeneration : 0
      expect(initial.ok && initial.stream.lowLatency).toBeUndefined()
      expect(spawned[0]!.url).toBe('https://d1--cn-gotcha208.bilivideo.com/live.m3u8?node=fmp4-0')

      // Kill initial fMP4 before stabilizing -> triggers unstable #1 (fmp4-1) -> fails immediately ->
      // triggers unstable #2 -> excludes fmp4 and switches to flv-0 without rotating the DVR buffer!
      spawned[0]!.child.emit('close', 1)
      await vi.waitFor(() => expect(spawned.length).toBeGreaterThanOrEqual(3))
      expect(spawned[1]!.url).toBe('https://cn-sh-ct-01-12.bilivideo.com/live.m3u8?node=fmp4-1')
      expect(spawned[2]!.url).toBe('https://d1--cn-gotcha04.bilivideo.com/live.flv?node=flv-0')
      await vi.waitFor(() => expect(manager.stateOf('commentary')?.state).toBe('ready'))

      // Verify established legacy DVR buffer generation and URL were NOT rotated when switching from fMP4 HLS to FLV!
      const afterFlv = h.acquisition.describe('commentary')!
      expect(afterFlv.url).toBe(initialUrl)
      expect(afterFlv.bufferGeneration).toBe(initialGen)
      expect(afterFlv.lowLatency).toBeUndefined()

      // Now fail flv-0 before stabilizing -> rotates to flv-1 -> fails immediately -> clears exclusions and
      // advances cycle offset so the 3rd CDN slot (fmp4-2) is reached instead of looping back to fmp4-0!
      spawned[2]!.child.emit('close', 1)
      await vi.waitFor(() => expect(spawned.length).toBeGreaterThanOrEqual(5))
      expect(spawned[3]!.url).toBe('https://cn-bj-ct-01-01.bilivideo.com/live.flv?node=flv-1')
      expect(spawned[4]!.url).toBe('https://xy112x34x56x78xy.mcdn.bilivideo.cn:486/live.m3u8?node=fmp4-2')
      await vi.waitFor(() => expect(manager.stateOf('commentary')?.state).toBe('ready'))
      expect(h.acquisition.describe('commentary')?.url).toBe(initialUrl)
      expect(h.acquisition.describe('commentary')?.bufferGeneration).toBe(initialGen)
    } finally {
      h.acquisition.dispose()
      await manager.dispose()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('guards Bilibili post-publish format fallback against upward quality jumps, codec flips, and local DNS errors', async () => {
    const gQnDesc = [{ qn: 250, desc: '超清' }, { qn: 400, desc: '蓝光' }]
    const guardedPayload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: gQnDesc,
            stream: [
              {
                protocol_name: 'http_hls',
                format: [
                  {
                    format_name: 'fmp4',
                    codec: [{
                      codec_name: 'avc',
                      current_qn: 250,
                      accept_qn: [250, 400],
                      base_url: '/250-fmp4.m3u8',
                      url_info: [
                        { host: 'https://d1--cn-gotcha208.bilivideo.com', extra: '?node=fmp4-0' },
                        { host: 'https://cn-sh-ct-01-12.bilivideo.com', extra: '?node=fmp4-1' },
                      ],
                    }],
                  },
                  {
                    // TS only serves HEVC or upward qn=400 — must be rejected so fallback does not jump quality or flip codec!
                    format_name: 'ts',
                    codec: [{
                      codec_name: 'hevc',
                      current_qn: 400,
                      accept_qn: [250, 400],
                      base_url: '/400-ts-hevc.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com', extra: '?node=ts-bad' }],
                    }],
                  },
                ],
              },
              {
                protocol_name: 'http_stream',
                format: [{
                  format_name: 'flv',
                  codec: [{
                    codec_name: 'avc',
                    current_qn: 250,
                    accept_qn: [250, 400],
                    base_url: '/250-flv.flv',
                    url_info: [{ host: 'https://d1--cn-gotcha04.bilivideo.com', extra: '?node=flv-ok' }],
                  }],
                }],
              },
            ],
          },
        },
      },
    }
    const h = harness({
      fetchImpl: async () => Response.json(guardedPayload),
    })
    try {
      const initial = await h.acquisition.resolve('123456', 'bilibili', 'commentary', '250', false, undefined, undefined, undefined, true)
      expect(initial).toMatchObject({ ok: true, stream: { quality: '250' } })
      expect(h.inputs[0]?.url).toBe('https://d1--cn-gotcha208.bilivideo.com/250-fmp4.m3u8?node=fmp4-0')

      // Pure local DNS failures must not exclude fmp4.
      const afterDns1 = await h.reconnect(false, {
        lastRun: {
          published: false,
          stable: false,
          publishedDurationMs: 0,
          observedMedia: false,
          reason: 'upstream-ended',
          failure: { stage: 'connect', code: 'dns-failed', message: '域名解析失败' },
        },
      })
      expect(afterDns1.inputContainer).toBe('fmp4')
      const afterDns2 = await h.reconnect(false, {
        lastRun: {
          published: false,
          stable: false,
          publishedDurationMs: 0,
          observedMedia: false,
          reason: 'upstream-ended',
          failure: { stage: 'connect', code: 'dns-failed', message: '域名解析失败' },
        },
      })
      expect(afterDns2.inputContainer).toBe('fmp4')

      // Two real upstream stalls exclude fmp4, skip incompatible 400 HEVC TS, and pick compatible 250 AVC FLV with lowLatency: false!
      await h.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      const fallenBack = await h.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(fallenBack.url).toBe('https://d1--cn-gotcha04.bilivideo.com/250-flv.flv?node=flv-ok')
      expect(fallenBack.inputContainer).toBe('flv')
      expect(fallenBack.lowLatency).toBe(false)
      expect(fallenBack.videoCodec).toBeUndefined()
    } finally {
      h.acquisition.dispose()
    }

    // Exercise the probe rejection loop directly: published HEVC fMP4 10000 -> TS offers AVC 10000 (codec flip, rejected)
    // -> probe continues to FLV HEVC 10000 (same codec, accepted without rotating buffer)!
    const hevcFallbackPayload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 10000, desc: '原画' }],
            stream: [
              {
                protocol_name: 'http_hls',
                format: [
                  {
                    format_name: 'fmp4',
                    codec: [{
                      codec_name: 'hevc',
                      current_qn: 10000,
                      accept_qn: [10000],
                      base_url: '/10000-fmp4-hevc.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com' }],
                    }],
                  },
                  {
                    format_name: 'ts',
                    codec: [{
                      codec_name: 'avc',
                      current_qn: 10000,
                      accept_qn: [10000],
                      base_url: '/10000-ts-avc.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com' }],
                    }],
                  },
                ],
              },
              {
                protocol_name: 'http_stream',
                format: [{
                  format_name: 'flv',
                  codec: [{
                    codec_name: 'hevc',
                    current_qn: 10000,
                    accept_qn: [10000],
                    base_url: '/10000-flv-hevc.flv',
                    url_info: [{ host: 'https://d1--cn-gotcha04.bilivideo.com' }],
                  }],
                }],
              },
            ],
          },
        },
      },
    }
    // Simulate room initially serving only HEVC fMP4, then on reconnect TS offers AVC (codec flip, rejected)
    // and probe continues to FLV HEVC (same codec, accepted without rotating buffer).
    const onlyHevcInitial = structuredClone(hevcFallbackPayload)
    onlyHevcInitial.data.playurl_info.playurl.stream[0]!.format.splice(1, 1)
    let useFull = false
    const hHevcSwitch = harness({
      fetchImpl: async () => Response.json(useFull ? hevcFallbackPayload : onlyHevcInitial),
    })
    try {
      const initHevc = await hHevcSwitch.acquisition.resolve('123456', 'bilibili', 'commentary', '10000')
      expect(initHevc).toMatchObject({ ok: true, stream: { quality: '10000', videoCodec: 'hevc' } })
      await hHevcSwitch.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      useFull = true
      const switched = await hHevcSwitch.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-ended' },
      })
      // Must skip AVC TS (codec flip) and land on HEVC FLV with lowLatency: false!
      expect(switched.url).toBe('https://d1--cn-gotcha04.bilivideo.com/10000-flv-hevc.flv')
      expect(switched.videoCodec).toBe('hevc')
      expect(switched.inputContainer).toBe('flv')
      expect(switched.lowLatency).toBe(false)
    } finally {
      hHevcSwitch.acquisition.dispose()
    }

    // Upward-only alternative format (published 250 fMP4, only TS 400 exists): must reject upward 400 and clear exclusions back to 250 fMP4!
    const upwardOnlyPayload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: gQnDesc,
            stream: [{
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'fmp4',
                  codec: [{
                    codec_name: 'avc',
                    current_qn: 250,
                    accept_qn: [250, 400],
                    base_url: '/250-fmp4.m3u8',
                    url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com' }],
                  }],
                },
                {
                  format_name: 'ts',
                  codec: [{
                    codec_name: 'avc',
                    current_qn: 400,
                    accept_qn: [250, 400],
                    base_url: '/400-ts-upward.m3u8',
                    url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com' }],
                  }],
                },
              ],
            }],
          },
        },
      },
    }
    const hUpward = harness({ fetchImpl: async () => Response.json(upwardOnlyPayload) })
    try {
      const init250 = await hUpward.acquisition.resolve('123456', 'bilibili', 'commentary', '250')
      expect(init250).toMatchObject({ ok: true, stream: { quality: '250' } })
      await hUpward.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      const afterReject = await hUpward.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(afterReject.url).toBe('https://d1--cn-gotcha208.bilivideo.com/250-fmp4.m3u8')
      expect(afterReject.inputContainer).toBe('fmp4')
    } finally {
      hUpward.acquisition.dispose()
    }

    // When original 250 fMP4 disappears completely and API returns ONLY upward HEVC 400, the hard
    // quality ceiling must stay latched across BOTH exhaustion reset AND subsequent source-resolve-failed
    // retries; once compatible 250 returns (even alongside 250 HEVC), the established 250 AVC wins.
    let dropMode: 'normal' | 'upward-hevc-400' | 'mixed-250' = 'normal'
    const onlyUpwardHevc400 = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: gQnDesc,
            stream: [{
              protocol_name: 'http_hls',
              format: [{
                format_name: 'ts',
                codec: [{
                  codec_name: 'hevc',
                  current_qn: 400,
                  accept_qn: [250, 400],
                  base_url: '/400-only-hevc.m3u8',
                  url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com' }],
                }],
              }],
            }],
          },
        },
      },
    }
    const mixed250Payload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: gQnDesc,
            stream: [{
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'fmp4',
                  codec: [
                    {
                      codec_name: 'hevc',
                      current_qn: 250,
                      accept_qn: [250, 400],
                      base_url: '/250-fmp4-hevc.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com' }],
                    },
                    {
                      codec_name: 'avc',
                      current_qn: 250,
                      accept_qn: [250, 400],
                      base_url: '/250-fmp4.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com' }],
                    },
                  ],
                },
                {
                  format_name: 'ts',
                  codec: [{
                    codec_name: 'avc',
                    current_qn: 400,
                    accept_qn: [250, 400],
                    base_url: '/400-ts-upward.m3u8',
                    url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com' }],
                  }],
                },
              ],
            }],
          },
        },
      },
    }
    const hDrop250 = harness({
      fetchImpl: async () => Response.json(
        dropMode === 'upward-hevc-400'
          ? onlyUpwardHevc400
          : dropMode === 'mixed-250'
            ? mixed250Payload
            : upwardOnlyPayload,
      ),
    })
    try {
      const init250 = await hDrop250.acquisition.resolve('123456', 'bilibili', 'commentary', '250')
      expect(init250).toMatchObject({ ok: true, stream: { quality: '250' } })
      await hDrop250.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      dropMode = 'upward-hevc-400'
      await expect(hDrop250.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-ended' },
      })).rejects.toMatchObject({ failure: { code: 'upstream-error' } })
      // Subsequent retries after exhaustion reset MUST still reject persistent upward 400 HEVC!
      await expect(hDrop250.reconnect(false, {
        lastRun: { published: false, stable: false, publishedDurationMs: 0, observedMedia: false, reason: 'source-resolve-failed' },
      })).rejects.toMatchObject({ failure: { code: 'upstream-error' } })
      // Once compatible 250 returns (even alongside 250 HEVC and upward 400 AVC), established 250 AVC wins.
      dropMode = 'mixed-250'
      const recovered = await hDrop250.reconnect(false, {
        lastRun: { published: false, stable: false, publishedDurationMs: 0, observedMedia: false, reason: 'source-resolve-failed' },
      })
      expect(recovered.url).toBe('https://d1--cn-gotcha208.bilivideo.com/250-fmp4.m3u8')
      expect(recovered.inputContainer).toBe('fmp4')
      expect(recovered.videoCodec ?? 'avc').toBe('avc')
    } finally {
      hDrop250.acquisition.dispose()
    }

    // Same-container mixed-codec fallback: published HEVC 10000 fMP4 fails twice, while TS advertises
    // BOTH 400 AVC and 400 HEVC (and no FLV). Resolver must pick 400 HEVC TS instead of discarding TS.
    const mixedCodecTsPayload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: gQnDesc,
            stream: [{
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'fmp4',
                  codec: [{
                    codec_name: 'hevc',
                    current_qn: 10000,
                    accept_qn: [10000, 400],
                    base_url: '/10000-fmp4-hevc.m3u8',
                    url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com' }],
                  }],
                },
                {
                  format_name: 'ts',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 400,
                      accept_qn: [10000, 400],
                      base_url: '/400-ts-avc.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com' }],
                    },
                    {
                      codec_name: 'hevc',
                      current_qn: 400,
                      accept_qn: [10000, 400],
                      base_url: '/400-ts-hevc.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha104.bilivideo.com' }],
                    },
                  ],
                },
              ],
            }],
          },
        },
      },
    }
    const hMixedTs = harness({ fetchImpl: async () => Response.json(mixedCodecTsPayload) })
    try {
      const initHevc = await hMixedTs.acquisition.resolve('123456', 'bilibili', 'commentary', '10000')
      expect(initHevc).toMatchObject({ ok: true, stream: { quality: '10000', videoCodec: 'hevc' } })
      await hMixedTs.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      const switched = await hMixedTs.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(switched.url).toBe('https://d1--cn-gotcha104.bilivideo.com/400-ts-hevc.m3u8')
      expect(switched.inputContainer).toBe('ts')
      expect(switched.videoCodec).toBe('hevc')

      // Once the stepped-down 400 HEVC TS actually publishes, the ceiling clamps monotonically to 400:
      // even if TS subsequently fails twice and resets format exclusions, it must NOT climb back to 10000 fMP4.
      switched.onRunPublished?.({ url: 'app://app/buffer/commentary/index.m3u8', generation: 'g2', containerRotated: false, lowLatency: false })
      await hMixedTs.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-stalled' },
      })
      const afterExhaust = await hMixedTs.reconnect(false, {
        lastRun: { published: true, stable: false, publishedDurationMs: 4_000, observedMedia: true, reason: 'upstream-ended' },
      })
      expect(afterExhaust.url).toBe('https://d1--cn-gotcha104.bilivideo.com/400-ts-hevc.m3u8')
      expect(afterExhaust.inputContainer).toBe('ts')
      expect(afterExhaust.videoCodec).toBe('hevc')
    } finally {
      hMixedTs.acquisition.dispose()
    }
  })

  it('rejects stale YouTube cache reuse when plugin returns a different or missing extractionHandleId (NB1)', async () => {
    const { createStubPlatformHost } = await import('./plugins/testPluginHost')
    const { PluginToolsBridge } = await import('./plugins/toolsBridge')

    const makeInfo = () => ({
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
      ],
    })

    const runCase = async (mode: 'match' | 'different' | 'missing') => {
      const toolsBridge = new PluginToolsBridge({
        runYtDlp: async () => makeInfo(),
      })
      const initialHandle = (await toolsBridge.runYtDlp('fy1.platform-youtube', 1, {
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        platform: 'youtube',
      })).handleId
      const freshHandle = (await toolsBridge.runYtDlp('fy1.platform-youtube', 1, {
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        platform: 'youtube',
      })).handleId
      expect(freshHandle).not.toBe(initialHandle)

      let totalCalls = 0
      const resolveCalls: Array<{ quality?: string; extractionHandleId?: string }> = []
      const platformHost = createStubPlatformHost({
        youtube: {
          id: 'youtube',
          label: 'YouTube',
          domains: ['youtube.com', 'www.youtube.com', 'youtu.be'],
          capabilities: ['stream'],
          async resolveStream(req) {
            totalCalls += 1
            resolveCalls.push({ quality: req.quality, extractionHandleId: req.extractionHandleId })
            const isInitial = totalCalls === 1
            const returnedHandle = isInitial
              ? initialHandle
              : req.extractionHandleId
                ? (mode === 'match' ? initialHandle : mode === 'different' ? freshHandle : undefined)
                : freshHandle
            const q = req.quality === '300' ? '300' : '301'
            return {
              ok: true,
              stream: {
                platform: 'youtube',
                url: q === '300' ? 'https://media.googlevideo.com/720.m3u8' : 'https://media.googlevideo.com/1080.m3u8',
                kind: 'hls',
                label: 'YouTube Live',
                channel: 'abcdefghijk',
                requiresProxy: false,
                quality: q,
                qualities: [
                  { id: '301', label: '1080p60', height: 1080, fps: 60 },
                  { id: '300', label: '720p60', height: 720, fps: 60 },
                ],
                ...(returnedHandle ? { extractionHandleId: returnedHandle } : {}),
              },
            }
          },
        },
      }, { toolsBridge })

      const h = harness({ platformHost })
      try {
        expect((await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '301', false)).ok).toBe(true)
        expect(resolveCalls).toEqual([{ quality: '301', extractionHandleId: undefined }])

        resolveCalls.length = 0
        expect((await h.acquisition.switchQuality('official', '300')).ok).toBe(true)
        return { resolveCalls, initialHandle }
      } finally {
        h.acquisition.dispose()
        platformHost.dispose()
        toolsBridge.dispose()
      }
    }

    // Positive control: matching extractionHandleId counts as a cache hit (single resolveStream call, no re-extraction).
    const matched = await runCase('match')
    expect(matched.resolveCalls).toEqual([{ quality: '300', extractionHandleId: matched.initialHandle }])

    // Mismatched extractionHandleId: MUST NOT count as an old cache hit -> clears cache and performs fresh extraction!
    const different = await runCase('different')
    expect(different.resolveCalls).toEqual([
      { quality: '300', extractionHandleId: different.initialHandle },
      { quality: '300', extractionHandleId: undefined },
    ])

    // Missing extractionHandleId: MUST NOT count as an old cache hit -> clears cache and performs fresh extraction!
    const missing = await runCase('missing')
    expect(missing.resolveCalls).toEqual([
      { quality: '300', extractionHandleId: missing.initialHandle },
      { quality: '300', extractionHandleId: undefined },
    ])
  })
})
