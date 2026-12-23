import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../server/config'
import { NetworkPolicy, type DomesticRouting, type NetworkContext } from '../server/networkPolicy'
import { createDirectIpv4Controller } from '../server/directIpv4Probe'
import * as platforms from '../server/platforms'
import { Acquisition } from './acquisition'
import { YtDlpRunner } from './ytdlp'
import type { BufferInput, BufferState } from './bufferManager'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import { createInProcessPluginHost } from './plugins/testPluginHost'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]) }))
vi.mock('./toolLocator', async actual => ({
  ...await actual<object>(),
  locateTool: vi.fn(async () => '/tools/yt-dlp.exe'),
  locateYouTubePotProvider: vi.fn(async () => undefined),
}))

type Dependencies = ConstructorParameters<typeof Acquisition>[0]
const instances: Acquisition[] = []
afterEach(() => { for (const value of instances.splice(0)) value.dispose(); vi.restoreAllMocks() })
const metadata = () => ({ is_live: true, id: 'abcdefghijk', live_status: 'is_live', formats: [
  { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/live.m3u8?signature=PRIVATE' },
] })

function fixture(overrides: Partial<Dependencies> = {}, ready = true, readySeconds = 4) {
  const listeners = new Set<(state: BufferState) => void>()
  const inputs: BufferInput[] = []
  let prepare: ((hlsOnly?: boolean) => Promise<BufferInput>) | undefined
  const emit = (state: BufferState) => { for (const listener of listeners) listener(state) }
  const buffer: Dependencies['buffer'] = {
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    start: vi.fn(async (role, resolve) => {
      prepare = resolve
      inputs.push(await resolve())
      if (ready) emit({ role, state: 'ready', seconds: readySeconds, hasVideo: true, completeSegments: 1 })
      return { url: `app://app/buffer/fixture/${role}/generation/index.m3u8` }
    }),
    stop: vi.fn(async () => {}),
  }
  const runYtDlp = vi.fn<Dependencies['runYtDlp']>(async () => metadata())
  const mediaInput = vi.fn<NonNullable<Dependencies['mediaInput']>>(async () => ({ url: 'http://127.0.0.1:19000/media/opaque', proxyUrl: '' }))
  const proxy = overrides.proxy ?? { ...resolveConfig({}).proxy, hosts: ['*'] }
  const dns = overrides.dns ?? (async () => ['8.8.8.8'])
  const logins = overrides.logins ?? { cookieHeader: vi.fn(async () => ''), login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() }
  const inProcessHost = overrides.platformHost
    ? null
    : createInProcessPluginHost({
        proxy,
        fetchImpl: overrides.fetchImpl,
        dns,
        runYtDlp: overrides.runYtDlp ?? runYtDlp,
        logins,
        network: overrides.network,
      })
  const acquisition = new Acquisition({
    buffer, runYtDlp, mediaInput,
    logins,
    proxy, dns,
    platformHost: inProcessHost?.platformHost,
    ...overrides,
  })
  if (inProcessHost) {
    const origDispose = acquisition.dispose.bind(acquisition)
    acquisition.dispose = () => { origDispose(); inProcessHost.dispose() }
  }
  instances.push(acquisition)
  return { acquisition, buffer, emit, inputs, runYtDlp, mediaInput, reconnect: (hlsOnly?: boolean) => prepare!(hlsOnly) }
}

describe('acquisition network and readiness integration', () => {
  it('detects an extensionless authenticated HLS source and sends only its opaque gateway URL to the buffer', async () => {
    const network: NetworkContext = { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }
    const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Basic ${Buffer.from('user:password').toString('base64')}`)
      return new Response('#EXTM3U\n#EXTINF:2,\nvideo.ts\n')
    }) as typeof fetch
    const h = fixture({ network: () => network, fetchImpl })
    const result = await h.acquisition.resolve('http://user:password@media.invalid/live?signature=synthetic', 'direct', 'official')
    expect(result).toMatchObject({ ok: true, stream: { kind: 'hls' } })
    expect(h.inputs[0]).toMatchObject({ gatewayHls: true, url: 'http://127.0.0.1:19000/media/opaque' })
    expect(JSON.stringify(result)).not.toContain('password')
    expect(h.mediaInput.mock.calls[0]![0]).toBe('http://media.invalid/live?signature=synthetic')
  })
  it('keeps one context through real platform resolution, yt-dlp, media preparation and reconnect', async () => {
    const context: NetworkContext = { route: vi.fn<NetworkContext['route']>(async () => ({ kind: 'direct' })) }
    const factory = vi.fn(() => context)
    const resolver = vi.spyOn(platforms, 'resolveStream')
    const h = fixture({ network: factory })
    const result = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    expect(result.ok).toBe(true)
    const retried = await h.reconnect()
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith('youtube')
    expect(resolver).toHaveBeenCalledTimes(2)
    expect(h.runYtDlp).toHaveBeenCalledTimes(2)
    expect(h.runYtDlp.mock.calls.every(call => call[2] === context)).toBe(true)
    expect(h.mediaInput.mock.calls.every(call => call[2] === context)).toBe(true)
    expect(h.inputs[0]?.network).toBe(context)
    expect(retried.network).toBe(context)
    expect(vi.mocked(context.route).mock.calls.every(call => call[0].includes('media.googlevideo.com'))).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|signature|Cookie/)
  })

  it('freezes a domestic session across preference changes and applies the new preference to a new acquisition', async () => {
    let preference: DomesticRouting = 'direct'
    let signature = 0
    const resolveProxy = vi.fn(async () => 'PROXY 127.0.0.1:7890')
    const policy = new NetworkPolicy(resolveProxy, () => preference)
    const factory = vi.fn((platform: Parameters<NonNullable<Dependencies['network']>>[0]) => policy.context(platform))
    vi.spyOn(platforms, 'resolveStream').mockImplementation(async () => ({ ok: true, stream: {
      platform: 'huya', channel: 'fixture', kind: 'progressive', label: '虎牙测试', requiresProxy: true,
      url: `https://cdn.msstatic.com/live.flv?signature=${++signature}`,
    } }))
    const h = fixture({ network: factory })
    expect((await h.acquisition.resolve('huya.com/fixture', 'huya', 'official')).ok).toBe(true)
    const initial = h.inputs[0]!.network!
    preference = 'system'
    const reconnected = await h.reconnect()
    expect(reconnected.network).toBe(initial)
    expect(await initial.route('https://another.msstatic.com/new.flv')).toEqual({ kind: 'direct' })
    expect(resolveProxy).not.toHaveBeenCalled()
    expect((await h.acquisition.resolve('huya.com/fixture', 'huya', 'official')).ok).toBe(true)
    const next = h.inputs[1]!.network!
    expect(next).not.toBe(initial)
    expect(await next.route('https://another.msstatic.com/new.flv')).toMatchObject({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' })
    expect(factory).toHaveBeenCalledTimes(2)
    expect(h.mediaInput.mock.calls[0]?.[2]).toBe(initial)
    expect(h.mediaInput.mock.calls[1]?.[2]).toBe(initial)
    expect(h.mediaInput.mock.calls[2]?.[2]).toBe(next)
  })

  it('switches real Twitch variants and refreshes the token before choosing the lower rendition', async () => {
    let signature = 0
    const requests: string[] = []
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      requests.push(url)
      if (url === 'https://gql.twitch.tv/gql') return Response.json({ data: { streamPlaybackAccessToken: { value: 'PRIVATE_TOKEN', signature: `PRIVATE_${++signature}` } } })
      const renewed = new URL(url).searchParams.get('sig')
      return new Response([
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30,VIDEO="720p30"',
        `https://video.ttvnw.net/low.m3u8?signature=${renewed}`,
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,VIDEO="chunked"',
        `https://video.ttvnw.net/high.m3u8?signature=${renewed}`,
      ].join('\n'), { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
    }) as typeof fetch
    const h = fixture({ fetchImpl })
    const first = await h.acquisition.resolve('twitch.tv/fixture', 'twitch', 'official')
    expect(first).toMatchObject({ ok: true, stream: { quality: 'chunked', qualities: [
      { id: 'chunked', height: 1080, fps: 60 }, { id: '720p30', height: 720, fps: 30 },
    ] } })
    const low = await h.acquisition.switchQuality('official', '720p30')
    expect(low).toMatchObject({ ok: true, stream: { quality: '720p30' } })
    expect(h.mediaInput.mock.calls[0]?.[0]).toBe('https://video.ttvnw.net/high.m3u8?signature=PRIVATE_1')
    expect(h.mediaInput.mock.calls[1]?.[0]).toBe('https://video.ttvnw.net/low.m3u8?signature=PRIVATE_2')
    expect(requests.filter(url => url === 'https://gql.twitch.tv/gql')).toHaveLength(2)
    expect(JSON.stringify([first, low])).not.toMatch(/PRIVATE|signature|Cookie/)
  })

  it('requires reported video and a complete nonempty segment before publishing a source', async () => {
    const h = fixture({}, false)
    let settled = false
    const operation = h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official').then(result => { settled = true; return result })
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1))
    const premature: BufferState[] = [
      { role: 'official', state: 'buffering', seconds: 4, hasVideo: false, completeSegments: 1 },
      { role: 'official', state: 'ready', seconds: 4, completeSegments: 1 },
      { role: 'official', state: 'ready', seconds: 4, hasVideo: false, completeSegments: 1 },
      { role: 'official', state: 'ready', seconds: 4, hasVideo: true, completeSegments: 0 },
      { role: 'official', state: 'ready', seconds: 4, hasVideo: true },
      { role: 'official', state: 'ready', seconds: 0, hasVideo: true, completeSegments: 1 },
    ]
    for (const state of premature) {
      h.emit(state)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(settled).toBe(false)
      expect(h.acquisition.describe('official')).toBeNull()
    }
    h.emit({ role: 'official', state: 'buffering', seconds: 1, hasVideo: true, completeSegments: 1 })
    expect((await operation).ok).toBe(true)
  })

  it('cancels unlimited initial network reads when the user stops a playback role', async () => {
    let signal: AbortSignal | undefined
    const h = fixture({ network: () => ({ route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }),
      fetchImpl: ((_input, init) => new Promise((_resolve, reject) => {
        signal = init?.signal as AbortSignal
        signal.addEventListener('abort', () => reject(signal?.reason), { once: true })
      })) as typeof fetch,
    }, false)
    const pending = h.acquisition.resolve('https://www.twitch.tv/fixture', 'twitch', 'official')
    await vi.waitFor(() => expect(signal).toBeDefined())
    await h.acquisition.stop('official')
    expect(signal?.aborted).toBe(true)
    expect((await pending).ok).toBe(false)
  })

  it('does not start a canceled extraction after tool discovery completes late', async () => {
    let release: (() => void) | undefined
    const tools = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
    const h = fixture({ ensureTools: tools, network: () => ({ route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }) })
    const pending = h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    await vi.waitFor(() => expect(tools).toHaveBeenCalledOnce())
    await h.acquisition.stop('official')
    release!()
    expect((await pending).ok).toBe(false)
    expect(h.runYtDlp).not.toHaveBeenCalled()
  })

  it('releases unlimited readiness waits on stop without publishing an obsolete source', async () => {
    const h = fixture({ network: () => ({ route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }) }, false)
    const pending = h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official')
    await vi.waitFor(() => expect(h.inputs).toHaveLength(1))
    await h.acquisition.stop('official')
    expect((await pending).ok).toBe(false)
    expect(h.acquisition.describe('official')).toBeNull()
  })

  it('reports playback-not-ready when complete video evidence never arrives', async () => {
    const h = fixture({ readyTimeoutMs: 20 }, false)
    const operation = h.acquisition.resolve('https://8.8.8.8/live.flv', 'direct', 'official')
    expect(await operation).toMatchObject({ ok: false, failure: { stage: 'playback-not-ready', reason: 'first-video-timeout' } })
    expect(h.buffer.stop).toHaveBeenCalledWith('official')
  })

  it.each([
    { stage: 'resolve', reason: 'upstream-error', result: () => new Response('PRIVATE Cookie=https://fixture.invalid/?signature=PRIVATE') },
    { stage: 'proxy', reason: 'proxy-unreachable', result: () => { throw Object.assign(new Error('network diagnostic Cookie=https://fixture.invalid/?signature=PRIVATE'), { code: 'ECONNREFUSED' }) } },
    { stage: 'connect', reason: 'tls-certificate', result: () => { throw Object.assign(new Error('network diagnostic Cookie=https://fixture.invalid/?signature=PRIVATE'), { code: 'CERT_HAS_EXPIRED' }) } },
    { stage: 'http', reason: 'http-403', result: () => new Response('PRIVATE Cookie=https://fixture.invalid/?signature=PRIVATE', { status: 403 }) },
  ])('returns a sanitized structured $stage failure from platform requests', async ({ stage, reason, result }) => {
    const network: NetworkContext = { route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890' }) }
    const h = fixture({ network: () => network, fetchImpl: (async () => result()) as typeof fetch })
    const failure = await h.acquisition.resolve('twitch.tv/fixture', 'twitch', 'official')
    expect(failure).toMatchObject({ ok: false, failure: { stage, reason } })
    expect(JSON.stringify(failure)).not.toContain('PRIVATE')
    if (!failure.ok) expect(failure.failure.detail).toBeDefined()
    expect(h.buffer.start).not.toHaveBeenCalled()
  })

  it('propagates auto-fallback direct IPv4 from YtDlpRunner into subsequent YouTube media pulls even after cache invalidation', async () => {
    const directIpv4 = createDirectIpv4Controller({
      resolve: async () => ['2607:f8b0::200e', '142.250.72.142'],
      probeTls: async address => address === '142.250.72.142',
    })
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: async (_p, cb) => cb(undefined) },
      directIpv4,
      spawn: vi.fn(() => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          const { formats, ...meta } = metadata()
          child.stdout!.emit('data', Buffer.from(JSON.stringify({ metadata: meta, formats })))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })
    const policy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => DEFAULT_MEDIA_NETWORK, undefined, directIpv4)
    const h = fixture({
      network: platform => policy.mediaContext(platform),
      runYtDlp: (url, adaptive, net) => runner.resolve(url, adaptive, net),
    })

    const result = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official')
    expect(result.ok).toBe(true)
    const mediaNetwork = h.mediaInput.mock.calls[0]?.[2]
    expect(mediaNetwork).toBeDefined()
    expect(await mediaNetwork!.route('https://media.googlevideo.com/live.m3u8')).toEqual({ kind: 'direct', ipFamily: 4 })

    // Even if the global directIpv4 cache expires/invalidates mid-stream, this running stream stays IPv4-pinned.
    policy.invalidate()
    expect(await mediaNetwork!.route('https://media.googlevideo.com/live.m3u8')).toEqual({ kind: 'direct', ipFamily: 4 })
  })

  it('invalidates cached YouTube metadata when youtubeForceIpv4 is toggled between switches', async () => {
    let forceIpv4 = false
    const multiFormatMetadata = () => ({
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/1080.m3u8' },
        { format_id: '300', protocol: 'm3u8_native', height: 720, fps: 60, vcodec: 'avc1.4d4020', acodec: 'mp4a.40.2', url: 'https://media.googlevideo.com/720.m3u8' },
      ],
    })
    const runYtDlp = vi.fn(async () => multiFormatMetadata())
    const h = fixture({
      runYtDlp,
      logins: {
        cookieHeader: vi.fn(async () => ''),
        login: vi.fn(),
        logout: vi.fn(),
        loginStatus: vi.fn(async () => ({ youtube: { loggedIn: false, cookieCount: 0 } }) as never),
      },
      network: () => ({
        route: async () => (forceIpv4 ? { kind: 'direct' as const, ipFamily: 4 as const, ipFamilyStrict: true } : { kind: 'direct' as const }),
        media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct', youtubeForceIpv4: forceIpv4 },
      }),
    })

    const initial = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p')
    expect(initial).toMatchObject({ ok: true, stream: { quality: '301' } })
    expect(runYtDlp).toHaveBeenCalledTimes(1)

    // Same setting hits YouTube switch cache (no second yt-dlp extraction).
    const cachedSwitch = await h.acquisition.switchQuality('official', '300')
    expect(cachedSwitch).toMatchObject({ ok: true, stream: { quality: '300' } })
    expect(runYtDlp).toHaveBeenCalledTimes(1)

    // Toggling youtubeForceIpv4 invalidates the cache and triggers a fresh extraction.
    forceIpv4 = true
    const forcedSwitch = await h.acquisition.switchQuality('official', '301')
    expect(forcedSwitch).toMatchObject({ ok: true, stream: { quality: '301' } })
    expect(runYtDlp).toHaveBeenCalledTimes(2)
  })

  it('clears stale IPv4 pinning atomically during proactive adaptive refresh when extraction returns to default dual-stack', async () => {
    let ipv6Healthy = false
    const directIpv4 = createDirectIpv4Controller({
      resolve: async () => ['2607:f8b0::200e', '142.250.72.142'],
      probeTls: async address => (ipv6Healthy ? true : address === '142.250.72.142'),
    })
    let extractionCount = 0
    const adaptiveMetadata = (tag: string) => ({
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: `https://media.googlevideo.com/${tag}.m3u8` },
        { format_id: '140', protocol: 'https', ext: 'm4a', height: 0, fps: 0, vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: `https://rr1.googlevideo.com/videoplayback?itag=140&tag=${tag}` },
        { format_id: '308', protocol: 'https', ext: 'webm', height: 1440, fps: 60, tbr: 8000, vcodec: 'vp9', acodec: 'none', url: `https://rr1.googlevideo.com/videoplayback?itag=308&tag=${tag}` },
      ],
    })
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: async (_p, cb) => cb(undefined) },
      directIpv4,
      spawn: vi.fn(() => {
        const tag = `run${++extractionCount}`
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          const { formats, ...meta } = adaptiveMetadata(tag)
          child.stdout!.emit('data', Buffer.from(JSON.stringify({ metadata: meta, formats })))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })
    const policy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => DEFAULT_MEDIA_NETWORK, undefined, directIpv4)
    const h = fixture({
      network: platform => policy.mediaContext(platform),
      runYtDlp: (url, adaptive, net) => runner.resolve(url, adaptive, net),
      logins: {
        cookieHeader: vi.fn(async () => ''),
        login: vi.fn(),
        logout: vi.fn(),
        loginStatus: vi.fn(async () => ({ youtube: { loggedIn: false, cookieCount: 0 } }) as never),
      },
    }, true, 6)

    // 1. Initial 1080p populates YouTube switch cache under auto IPv4.
    const initial = await h.acquisition.resolve('https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p', true)
    expect(initial.ok).toBe(true)
    expect(extractionCount).toBe(1)

    // 2. Switching to cached 1440p adaptive creates a cacheBoundRoute locked to auto IPv4.
    const switched = await h.acquisition.switchQuality('official', '308')
    expect(switched.ok).toBe(true)
    expect(extractionCount).toBe(1)
    const adaptiveInput = h.inputs[1]!
    expect(adaptiveInput.refreshAdaptive).toBeDefined()
    expect(await adaptiveInput.network!.route('https://rr1.googlevideo.com/videoplayback?itag=308&tag=run1&sq=10')).toEqual({ kind: 'direct', ipFamily: 4 })

    // 3. Auto preference expires/invalidates and IPv6 recovers; proactive refresh extracts default dual-stack.
    ipv6Healthy = true
    policy.invalidate()
    const refreshed = await adaptiveInput.refreshAdaptive!(new AbortController().signal)
    expect(refreshed?.videoUrl).toContain('tag=run2')
    expect(extractionCount).toBe(2)

    // 4. Subsequent adaptive segment pulls must switch cleanly to default direct route without throwing proxy-route-changed,
    //    even if another stream later re-enables global auto IPv4 preference.
    expect(await adaptiveInput.network!.route('https://rr1.googlevideo.com/videoplayback?itag=308&tag=run2&sq=11')).toEqual({ kind: 'direct' })
    directIpv4.markPreferred()
    expect(await adaptiveInput.network!.route('https://rr1.googlevideo.com/videoplayback?itag=308&tag=run2&sq=12')).toEqual({ kind: 'direct' })
  })
})
