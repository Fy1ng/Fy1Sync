import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_MEDIA_NETWORK, type MediaNetworkOptions } from './mediaNetworkOptions'
import { NetworkPolicy, parseProxyResult, routeCandidates, routeUsesRemoteDns, twitchDirectSegmentTarget, withDirectRouteIpv4, type DomesticRouting } from './networkPolicy'
import { createDirectIpv4Controller } from './directIpv4Probe'
import { createSystemCaController } from './systemCa'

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

  it('bypasses the short system route cache in summary() without breaking active contexts or evicting unrelated cache entries', async () => {
    let now = 0
    let osProxy = 'PROXY 127.0.0.1:7890'
    const resolve = vi.fn(async () => osProxy)
    const policy = new NetworkPolicy(resolve, () => 'direct', () => now, 15_000)

    const activeContext = policy.context('youtube')
    expect(await activeContext.route('https://www.youtube.com/')).toMatchObject({ kind: 'http' })
    expect(await policy.summary()).toEqual({ type: 'HTTP' })
    // Cache now holds the 3 summary URLs; fill to 256 with an unrelated entry right behind them.
    const unrelatedUrl = 'https://unrelated-first.invalid/live'
    expect(await policy.context('youtube').route(unrelatedUrl)).toMatchObject({ kind: 'http' })
    for (let i = 0; i < 252; i++) {
      await policy.context('youtube').route(`https://fill-${i}.invalid/live`)
    }

    // Toggle OS proxy off within the 15s cache window without calling invalidate().
    osProxy = 'DIRECT'
    now = 1_000
    expect(await policy.summary()).toEqual({ type: 'direct' })
    // Active context preserves its memoized route; a new context immediately sees the refreshed direct route.
    expect(await activeContext.route('https://www.youtube.com/')).toMatchObject({ kind: 'http' })
    expect(await policy.context('youtube').route('https://www.youtube.com/')).toEqual({ kind: 'direct' })
    // Overwriting existing summary URLs in a full cache must not evict the unrelated cached entry.
    const callsBefore = resolve.mock.calls.length
    expect(await policy.context('youtube').route(unrelatedUrl)).toMatchObject({ kind: 'http' })
    expect(resolve.mock.calls.length).toBe(callsBefore)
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

    // Disabling platformProxyEnabled temporarily bypasses dedicated platform proxies without erasing saved URLs.
    media = {
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'platform',
      platformProxyEnabled: false,
      youtubeProxyUrl: 'http://yt-user:yt-pass@127.0.0.1:7891',
      twitchProxyUrl: 'socks5://127.0.0.1:7892',
    }
    expect(await policy.mediaContext('youtube').route('https://www.youtube.com/')).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })
    expect(await policy.mediaContext('twitch').route('https://gql.twitch.tv/')).toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })
  })

  it('applies YouTube direct IPv4 only to direct candidates, updates dynamically after auto-fallback, and clears on invalidate()', async () => {
    let proxyResult = 'DIRECT'
    let media: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK }
    const directIpv4 = createDirectIpv4Controller({ resolve: async () => ['142.250.0.1'], probeTls: async () => false })
    const systemCa = createSystemCaController({ platform: 'win32' })
    const policy = new NetworkPolicy(async () => proxyResult, () => 'direct', Date.now, 15_000, undefined, () => media, undefined, directIpv4, systemCa)

    // Existing YouTube mediaContext sees dynamic transition once directIpv4.markPreferred() fires.
    const ytMedia = policy.mediaContext('youtube')
    expect(await ytMedia.route('https://www.youtube.com/watch?v=1')).toEqual({ kind: 'direct' })
    directIpv4.markPreferred()
    expect(await ytMedia.route('https://www.youtube.com/watch?v=1')).toEqual({ kind: 'direct', ipFamily: 4 })
    expect(await ytMedia.route('https://rr1.googlevideo.com/videoplayback')).toEqual({ kind: 'direct', ipFamily: 4 })
    // Strict YouTube auth context mirrors direct IPv4 preference without adding media relaxations.
    const ytAuth = policy.youtubeAuthContext()
    expect(ytAuth.media).toBeUndefined()
    expect(await ytAuth.route('https://www.youtube.com/account')).toEqual({ kind: 'direct', ipFamily: 4 })
    // Twitch is unaffected by YouTube IPv4 preference.
    expect(await policy.mediaContext('twitch').route('https://gql.twitch.tv/gql')).toEqual({ kind: 'direct' })

    // Invalidating the policy clears both auto-detected direct IPv4 and yt-dlp system CA caches.
    systemCa.markPreferred()
    expect(systemCa.isPreferred()).toBe(true)
    policy.invalidate()
    expect(directIpv4.isPreferred()).toBe(false)
    expect(systemCa.isPreferred()).toBe(false)
    expect(await ytMedia.route('https://www.youtube.com/watch?v=1')).toEqual({ kind: 'direct' })

    // Manual youtubeForceIpv4 marks direct routes strict IPv4 and never mutates proxy routes.
    media = { ...DEFAULT_MEDIA_NETWORK, youtubeForceIpv4: true, fallbackDirect: true }
    expect(await policy.mediaContext('youtube').route('https://www.youtube.com/watch?v=1')).toEqual({
      kind: 'direct', ipFamily: 4, ipFamilyStrict: true,
    })
    expect(await policy.youtubeAuthContext().route('https://www.youtube.com/account')).toEqual({
      kind: 'direct', ipFamily: 4, ipFamilyStrict: true,
    })

    proxyResult = 'PROXY 127.0.0.1:7890'
    policy.invalidate()
    expect(await policy.mediaContext('youtube').route('https://www.youtube.com/watch?v=1')).toEqual({
      kind: 'http',
      proxyUrl: 'http://127.0.0.1:7890/',
      alternatives: [{ kind: 'direct', ipFamily: 4, ipFamilyStrict: true }],
    })
    expect(await policy.youtubeAuthContext().route('https://www.youtube.com/account')).toEqual({
      kind: 'http',
      proxyUrl: 'http://127.0.0.1:7890/',
    })
    // Strict IPv4 is never downgraded to non-strict by subsequent wrapping.
    expect(withDirectRouteIpv4({ kind: 'direct', ipFamily: 4, ipFamilyStrict: true }, false)).toEqual({
      kind: 'direct', ipFamily: 4, ipFamilyStrict: true,
    })
  })
})
