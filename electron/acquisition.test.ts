import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { BufferManager, type BufferChild, type BufferInput, type BufferState } from './bufferManager'
import { Acquisition } from './acquisition'
import { resolveConfig } from '../server/config'
import { createDesktopService } from '../server/api'
import * as platformResolvers from '../server/platforms'
import adaptiveFixture from '../server/platforms/fixtures/youtube-adaptive-live.json'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import { StreamFailureError } from '../server/networkFailure'
import type { LoginPlatform, LoginStatus } from './login'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]) }))

function harness(overrides: Partial<ConstructorParameters<typeof Acquisition>[0]> = {}) {
  const listeners = new Set<(state: BufferState) => void>()
  const inputs: BufferInput[] = []
  let resolver: ((hlsOnly?: boolean) => Promise<BufferInput>) | undefined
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
  const proxy = { ...resolveConfig({}).proxy, hosts: ['*'] }
  const acquisition = new Acquisition({ buffer, logins, runYtDlp, proxy, dns: async () => ['8.8.8.8'], ...overrides })
  return { acquisition, buffer, logins, inputs, runYtDlp, proxy, emit, listeners,
    reconnect: async (hlsOnly?: boolean) => resolver!(hlsOnly) }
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
    h.runYtDlp.mockRejectedValueOnce(new Error('upstream failed'))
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
    const { buildDouyuAuth } = await import('../server/platforms/douyu')
    for (const request of play) {
      const body = new URLSearchParams(String(request.init?.body))
      expect(body.get('auth')).toBe(buildDouyuAuth('6979222', Number(body.get('tt')), seed))
    }
    expect(await h.acquisition.resolve('6657', 'douyu', 'commentary')).toMatchObject({ ok: true, stream: { channel: '9999' } })
    expect(room).toHaveBeenCalledTimes(2)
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
})
