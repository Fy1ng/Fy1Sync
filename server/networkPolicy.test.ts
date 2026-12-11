import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_MEDIA_NETWORK, type MediaNetworkOptions } from './mediaNetworkOptions'
import { StreamFailureError } from './networkFailure'
import { NetworkPolicy, parseProxyResult, routeCandidates, routeUsesRemoteDns, twitchDirectSegmentTarget, type DomesticRouting } from './networkPolicy'

describe('twitch direct segment routing', () => {
  const segment = 'https://cdn-a.hls.ttvnw.net/live/segment.ts'

  it.each(['https://gql.twitch.tv/gql', 'https://usher.ttvnw.net/live.m3u8', 'https://twitch.tv/cdn', 'https://hls.ttvnw.net/segment.ts',
    'https://cdn.hls.ttvnw.net.evil.invalid/segment.ts', 'http://cdn.hls.ttvnw.net/segment.ts', 'broken'])('excludes %s from segment routing', url => {
    expect(twitchDirectSegmentTarget(url)).toBe(false)
  })

  it('tries direct only for Twitch segment hosts, tracks cooldown per session and reuses the base route', async () => {
    let now = 0
    const lookup = vi.fn(async (_url: string) => 'PROXY system.invalid:3128; SOCKS5 backup.invalid')
    const policy = new NetworkPolicy(lookup, () => 'direct', () => now, undefined, undefined, () => ({ ...DEFAULT_MEDIA_NETWORK, twitchDirectSegments: true }))
    const context = policy.mediaContext('twitch')
    const segmentOptions = { resourceKind: 'segment' } as const
    for (const kind of ['playlist', 'key', 'other'] as const) {
      expect(await context.route(segment, { resourceKind: kind })).toMatchObject({ kind: 'http' })
    }
    expect(await context.route(segment)).toMatchObject({ kind: 'http' })
    const direct = await context.route(segment, segmentOptions)
    expect(twitchDirectSegmentTarget('https://CDN-A.HLS.TTVNW.NET/a')).toBe(true)
    expect(direct).toMatchObject({ kind: 'direct', allowFallbackOnFailure: true, connectTimeoutMs: 4000, dnsProxyRoute: { kind: 'http' } })
    const [candidate, proxy, backup] = routeCandidates(direct)
    expect(candidate?.onFallback).toBe(direct.onFallback)
    expect(candidate?.dnsProxyRoute).toBe(direct.dnsProxyRoute)
    expect(proxy).toMatchObject({ proxyUrl: 'http://system.invalid:3128/' })
    expect(backup).toMatchObject({ proxyUrl: 'socks5://backup.invalid:1080' })
    candidate?.onFallback?.()
    expect(await context.route(segment, segmentOptions)).toBe(direct.dnsProxyRoute)
    expect(await context.route(segment.replace('segment.ts', 'next.ts'), segmentOptions)).toMatchObject({ kind: 'http' })
    expect(await context.route(segment.replace('cdn-a', 'cdn-b'), segmentOptions)).toMatchObject({ kind: 'direct' })
    for (const target of ['https://gql.twitch.tv/gql', 'https://usher.ttvnw.net/live.m3u8']) {
      expect(await context.route(target, segmentOptions)).toMatchObject({ kind: 'http' })
    }
    expect(await policy.mediaContext('twitch').route(segment, segmentOptions)).toMatchObject({ kind: 'direct' })
    expect(await policy.mediaContext('youtube').route(segment, segmentOptions)).toMatchObject({ kind: 'http' })
    now = 119_999
    expect(await context.route(segment, segmentOptions)).toMatchObject({ kind: 'http' })
    now = 120_000
    expect(await context.route(segment, segmentOptions)).toMatchObject({ kind: 'direct' })
    expect(lookup.mock.calls.filter(([url]) => url === segment)).toHaveLength(1)
  })

  it.each(['DIRECT', 'SOCKS4 proxy.invalid'])('keeps the original %s route for Twitch segments', async result => {
    const policy = new NetworkPolicy(async () => result, () => 'direct', undefined, undefined, undefined,
      () => ({ ...DEFAULT_MEDIA_NETWORK, twitchDirectSegments: true }))
    expect(await policy.mediaContext('twitch').route(segment, { resourceKind: 'segment' })).toEqual(parseProxyResult(result))
  })
})

describe('system proxy route policy', () => {
  it.each([
    ['DIRECT', { kind: 'direct' }],
    ['PROXY 127.0.0.1:3128; DIRECT', { kind: 'http', proxyUrl: 'http://127.0.0.1:3128/', alternatives: [{ kind: 'direct' }] }],
    ['HTTP proxy.invalid:8080', { kind: 'http', proxyUrl: 'http://proxy.invalid:8080/' }],
    ['HTTPS proxy.invalid:443', { kind: 'http', proxyUrl: 'https://proxy.invalid/' }],
    ['SOCKS5 127.0.0.1:1080', { kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080' }],
    ['SOCKS5 proxy.invalid', { kind: 'socks5', proxyUrl: 'socks5://proxy.invalid:1080' }],
    ['SOCKS 127.0.0.1:1080; PROXY 127.0.0.1:3128', { kind: 'unsupported', reason: 'socks4-unsupported', alternatives: [{ kind: 'http', proxyUrl: 'http://127.0.0.1:3128/' }] }],
    ['unknown value', { kind: 'unsupported', reason: 'proxy-type-unsupported' }],
  ])('parses Chromium result %s', (value, route) => {
    expect(parseProxyResult(value)).toEqual(route)
  })

  it('retains every explicit PAC alternative in order without inventing direct access', () => {
    const route = parseProxyResult('SOCKS4 private.invalid:1080; SOCKS5 proxy.invalid:1080; HTTPS other.invalid:443; DIRECT')
    expect(routeCandidates(route)).toEqual([
      { kind: 'unsupported', reason: 'socks4-unsupported' },
      { kind: 'socks5', proxyUrl: 'socks5://proxy.invalid:1080' },
      { kind: 'http', proxyUrl: 'https://other.invalid/' },
      { kind: 'direct' },
    ])
    expect(routeCandidates(parseProxyResult('SOCKS4 private.invalid:1080'))).toEqual([{ kind: 'unsupported', reason: 'socks4-unsupported' }])
    expect(routeCandidates(parseProxyResult('PROXY one.invalid:80; PROXY two.invalid:80')).some(item => item.kind === 'direct')).toBe(false)
  })

  it.each(['', 'PROXY proxy.invalid/path', 'PROXY proxy.invalid?x=1', 'SOCKS5 host.invalid:70000', 'SOCKS7 hidden.invalid:1080', 'PROXY host.invalid bad'])
    ('reports malformed or unsupported proxy result without disclosing its endpoint: %s', value => {
      expect(parseProxyResult(value)).toEqual({ kind: 'unsupported', reason: 'proxy-type-unsupported' })
    })

  it('reserves local target DNS for direct connections', () => {
    expect(routeUsesRemoteDns({ kind: 'direct' })).toBe(false)
    expect(routeUsesRemoteDns({ kind: 'unsupported', reason: 'socks4-unsupported' })).toBe(false)
    expect(routeUsesRemoteDns({ kind: 'http', proxyUrl: 'http://proxy.invalid/' })).toBe(true)
    expect(routeUsesRemoteDns({ kind: 'socks5', proxyUrl: 'socks5://proxy.invalid:1080' })).toBe(true)
  })

  it('evaluates PAC by the complete target URL, including a distinct media CDN', async () => {
    const resolve = vi.fn(async url => url.startsWith('https://www.youtube.com/') ? 'PROXY 127.0.0.1:3128' : 'DIRECT')
    const policy = new NetworkPolicy(resolve, () => 'direct')
    const context = policy.context('youtube')
    expect(await context.route('https://www.youtube.com/watch?v=fixture')).toMatchObject({ kind: 'http' })
    expect(await context.route('https://rr1.googlevideo.com/videoplayback?fixture=1')).toEqual({ kind: 'direct' })
    expect(resolve.mock.calls.map(call => call[0])).toEqual([
      'https://www.youtube.com/watch?v=fixture', 'https://rr1.googlevideo.com/videoplayback?fixture=1',
    ])
  })

  it.each(['douyu', 'bilibili', 'huya', 'douyin'] as const)('keeps %s API, media CDN and sockets direct unless configured to follow the system', async platform => {
    let mode: DomesticRouting = 'direct'
    const resolve = vi.fn(async () => 'PROXY 127.0.0.1:3128')
    const policy = new NetworkPolicy(resolve, () => mode)
    const urls = [`https://api.${platform}.com/room`, 'https://platform-owned-cdn.invalid/live.flv', `wss://chat.${platform}.com/socket`]
    const direct = policy.context(platform)
    for (const url of urls) expect(await direct.route(url)).toEqual({ kind: 'direct' })
    expect(resolve).not.toHaveBeenCalled()
    mode = 'system'
    const system = policy.context(platform)
    for (const url of urls) expect(await system.route(url)).toMatchObject({ kind: 'http' })
    // A preference change applies to a new acquisition, never half of an existing one.
    for (const url of urls) expect(await direct.route(url)).toEqual({ kind: 'direct' })
    expect(resolve).toHaveBeenCalledTimes(urls.length)
  })

  it.each(['youtube', 'twitch'] as const)('follows system proxy by default for %s', async platform => {
    const resolve = vi.fn(async () => 'PROXY 127.0.0.1:3128')
    expect(await new NetworkPolicy(resolve, () => 'direct').context(platform).route(`https://www.${platform}.com/live`))
      .toMatchObject({ kind: 'http' })
  })

  it('keeps the schedule relay direct regardless of domestic routing while foreign metadata follows the system proxy', async () => {
    let mode: DomesticRouting = 'direct'
    const resolve = vi.fn(async () => 'PROXY 127.0.0.1:3128')
    const policy = new NetworkPolicy(resolve, () => mode)
    for (const next of ['direct', 'system'] as const) {
      mode = next
      const context = policy.context()
      expect(await context.route('https://schedule.fy1ng.cn/v1/cs2/schedule')).toEqual({ kind: 'direct' })
      expect(await context.route('https://schedule.fy1ng.cn/v1/cs2/logos/abc')).toEqual({ kind: 'direct' })
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(await policy.context().route('https://www.youtube.com/oembed?format=json')).toMatchObject({ kind: 'http' })
    expect(await policy.context().route('https://gql.twitch.tv/gql')).toMatchObject({ kind: 'http' })
    expect(await policy.context().route('https://another.fy1ng.cn/')).toMatchObject({ kind: 'http' })
  })

  it('applies domestic domain defaults when no platform is attached', async () => {
    const resolve = vi.fn(async () => 'PROXY 127.0.0.1:3128')
    const context = new NetworkPolicy(resolve, () => 'direct').context()
    for (const url of ['https://www.douyu.com/', 'https://cdn.douyucdn2.cn/live', 'https://api.live.bilibili.com/',
      'https://cdn.bilivideo.com/live', 'https://www.huya.com/', 'https://cdn.msstatic.com/live',
      'https://live.douyin.com/100', 'https://v.douyin.com/fixture/', 'https://webcast.amemv.com/webcast/reflow/100',
      'https://pull-hls.douyincdn.com/live/fixture.m3u8']) {
      expect(await context.route(url)).toEqual({ kind: 'direct' })
    }
    expect(await context.route('https://evil-douyu.com/')).toMatchObject({ kind: 'http' })
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('shares short cache entries, expires new acquisitions, and preserves active URL decisions across retries', async () => {
    let now = 0, result = 'PROXY 127.0.0.1:3128'
    const resolve = vi.fn(async () => result)
    const policy = new NetworkPolicy(resolve, () => 'system', () => now, 1000)
    const url = 'https://cdn.fixture.invalid/live'
    const original = policy.context('youtube')
    expect(await original.route(url)).toMatchObject({ proxyUrl: 'http://127.0.0.1:3128/' })
    expect(await policy.context('youtube').route(url)).toMatchObject({ kind: 'http' })
    expect(resolve).toHaveBeenCalledTimes(1)
    result = 'DIRECT'; now = 1001
    expect(await original.route(url)).toMatchObject({ kind: 'http' })
    expect(await policy.context('youtube').route(url)).toEqual({ kind: 'direct' })
    expect(resolve).toHaveBeenCalledTimes(2)
    result = 'PROXY 127.0.0.1:8080'
    policy.invalidate()
    expect(await policy.context('youtube').route(url)).toMatchObject({ proxyUrl: 'http://127.0.0.1:8080/' })
    expect(await original.route(url)).toMatchObject({ proxyUrl: 'http://127.0.0.1:3128/' })
    expect(resolve).toHaveBeenCalledTimes(3)
  })

  it('does not retain a failed system lookup in the shared cache', async () => {
    const resolve = vi.fn().mockRejectedValueOnce(new Error('fixture')).mockResolvedValue('DIRECT')
    const policy = new NetworkPolicy(resolve, () => 'system')
    await expect(policy.context('twitch').route('https://gql.twitch.tv/')).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'proxy-resolution-failed' } })
    expect(await policy.context('twitch').route('https://gql.twitch.tv/')).toEqual({ kind: 'direct' })
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it.each([undefined, 'youtube', 'twitch', 'douyu'] as const)('fails context(%s) closed with network-storage-untrusted when the routing preference throws a plain error', async platform => {
    const resolve = vi.fn(async () => 'DIRECT')
    const policy = new NetworkPolicy(resolve, () => { throw new Error('private storage path https://private.invalid/?token=SECRET') })
    const context = policy.context(platform)
    for (const url of ['https://www.youtube.com/watch?v=fixture', 'https://api.douyu.com/room', 'https://gql.twitch.tv/gql']) {
      await expect(context.route(url)).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
    }
    await expect(context.route('https://www.youtube.com/')).rejects.toBeInstanceOf(StreamFailureError)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('preserves an existing StreamFailureError from the routing preference instead of relabeling it', async () => {
    const resolve = vi.fn(async () => 'DIRECT')
    const refusal = new StreamFailureError({ stage: 'resolve', code: 'login-required', message: '平台要求登录' })
    const policy = new NetworkPolicy(resolve, () => { throw refusal })
    await expect(policy.context('youtube').route('https://www.youtube.com/')).rejects.toBe(refusal)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('fails mediaContext closed with network-storage-untrusted and strict security defaults when media options throw', async () => {
    const resolve = vi.fn(async () => 'DIRECT')
    const policy = new NetworkPolicy(resolve, () => 'system', undefined, undefined, undefined,
      () => { throw new Error('private storage path https://private.invalid/?token=SECRET') })
    for (const platform of ['youtube', 'twitch', 'douyu', undefined] as const) {
      const context = policy.mediaContext(platform)
      expect(context.media).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
      expect(Object.isFrozen(context.media)).toBe(true)
      const url = platform === 'twitch' ? 'https://cdn-a.hls.ttvnw.net/live/segment.ts' : 'https://www.youtube.com/watch?v=fixture'
      await expect(context.route(url)).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
      await expect(context.route(url)).rejects.toBeInstanceOf(StreamFailureError)
      if (platform === 'twitch') {
        await expect(context.route(url, { resourceKind: 'segment' })).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
      }
    }
    expect(resolve).not.toHaveBeenCalled()
  })

  it('preserves an existing StreamFailureError from media options with strict fail-closed defaults', async () => {
    const resolve = vi.fn(async () => 'DIRECT')
    const refusal = new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '取流代理地址无效' })
    const policy = new NetworkPolicy(resolve, () => 'system', undefined, undefined, undefined, () => { throw refusal })
    const context = policy.mediaContext('youtube')
    expect(context.media).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
    await expect(context.route('https://www.youtube.com/')).rejects.toBe(refusal)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('keeps genuine unsupported proxy results as proxy-type-unsupported routes rather than storage failures', async () => {
    const policy = new NetworkPolicy(async () => 'SOCKS7 hidden.invalid:1080', () => 'system')
    expect(await policy.context('youtube').route('https://www.youtube.com/')).toEqual({ kind: 'unsupported', reason: 'proxy-type-unsupported' })
    expect(await policy.mediaContext('youtube').route('https://www.youtube.com/')).toEqual({ kind: 'unsupported', reason: 'proxy-type-unsupported' })
  })

  it('reports a PAC summary when targets take different route types', async () => {
    const policy = new NetworkPolicy(async url => url.includes('youtube') ? 'PROXY 127.0.0.1:3128' : 'DIRECT', () => 'direct')
    expect(await policy.summary()).toEqual({ type: 'PAC' })
  })

  it('reports supported SOCKS without disclosing the proxy endpoint', async () => {
    const policy = new NetworkPolicy(async () => 'SOCKS5 private-user:private-pass@127.0.0.1:1080', () => 'system')
    const summary = await policy.summary()
    expect(summary).toEqual({ type: 'SOCKS' })
    expect(JSON.stringify(summary)).not.toMatch(/private-user|private-pass|127\.0\.0\.1|1080/)
  })

  it('reports unsupported SOCKS4 honestly and mixed PAC candidates without credentials', async () => {
    expect(await new NetworkPolicy(async () => 'SOCKS4 private.invalid:1080', () => 'system').summary())
      .toEqual({ type: 'SOCKS', fallbackReason: 'socks4-unsupported' })
    expect(await new NetworkPolicy(async () => 'SOCKS5 proxy.invalid:1080; PROXY other.invalid:8080; DIRECT', () => 'system').summary())
      .toEqual({ type: 'PAC' })
  })

  it('routes YouTube and Twitch media through dedicated platform proxies in platform mode without bleeding into domestic or service contexts', async () => {
    const resolve = vi.fn(async () => 'PROXY 127.0.0.1:9999')
    let media: MediaNetworkOptions = {
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'platform',
      youtubeProxyUrl: 'http://yt-user:yt-pass@127.0.0.1:7891',
      twitchProxyUrl: 'socks5://127.0.0.1:7892',
      fallbackDirect: true,
    }
    const policy = new NetworkPolicy(resolve, () => 'direct', Date.now, 15_000, undefined, () => media)

    expect(await policy.mediaContext('youtube').route('https://www.youtube.com/watch?v=1')).toEqual({
      kind: 'http',
      proxyUrl: 'http://yt-user:yt-pass@127.0.0.1:7891/',
      alternatives: [{ kind: 'direct' }],
    })
    expect(await policy.mediaContext('twitch').route('https://gql.twitch.tv/gql')).toEqual({
      kind: 'socks5',
      proxyUrl: 'socks5://127.0.0.1:7892',
      alternatives: [{ kind: 'direct' }],
    })
    // Domestic platforms, direct, null and non-media service contexts must never use YouTube/Twitch dedicated proxies.
    for (const domestic of ['douyu', 'bilibili', 'huya', 'douyin'] as const) {
      expect(await policy.mediaContext(domestic).route(`https://www.${domestic}.com/`)).toEqual({ kind: 'direct' })
    }
    expect(await policy.mediaContext('direct').route('https://example.invalid/live.flv')).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/', alternatives: [{ kind: 'direct' }] })
    expect(await policy.context('youtube').route('https://www.youtube.com/')).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })
    expect(await policy.context('twitch').route('https://gql.twitch.tv/')).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })

    // Leaving youtubeProxyUrl empty falls back cleanly to system proxy while twitchProxyUrl still applies.
    media = { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', twitchProxyUrl: 'socks5://127.0.0.1:7892' }
    expect(await policy.mediaContext('youtube').route('https://www.youtube.com/')).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })
    expect(await policy.mediaContext('twitch').route('https://gql.twitch.tv/')).toEqual({ kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:7892' })
  })
})
