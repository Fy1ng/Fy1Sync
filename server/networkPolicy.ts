import { StreamFailureError } from './networkFailure'
import type { PlatformKind } from './platforms/types'
import { activePlatformProxyUrl, DEFAULT_MEDIA_NETWORK, isPlatformProxyEnabled, isTwitchDirectSegmentsEnabled, validMediaProxyUrl, type MediaNetworkOptions, type UnavailableMediaCredentials } from './mediaNetworkOptions'
import { SCHEDULE_RELAY_HOST, SYNC_RELAY_HOST } from './config'
import type { HlsResourceKind } from './hlsRewrite'
import type { DirectIpv4Controller } from './directIpv4Probe'
import type { SystemCaController } from './systemCa'

export type DomesticRouting = 'direct' | 'system'
export interface NetworkRoute {
  kind: 'direct' | 'http' | 'socks5' | 'unsupported'
  proxyUrl?: string
  reason?: 'socks4-unsupported' | 'proxy-type-unsupported'
  alternatives?: readonly NetworkRoute[]
  readonly allowFallbackOnFailure?: boolean
  readonly dnsProxyRoute?: NetworkRoute
  readonly connectTimeoutMs?: number
  readonly onFallback?: () => void
  readonly ipFamily?: 4
  readonly ipFamilyStrict?: boolean
}
export interface NetworkContext { route(url: string, options?: { resourceKind?: HlsResourceKind }): Promise<NetworkRoute>; media?: Readonly<MediaNetworkOptions>; signal?: AbortSignal }
export interface ProxySummary { type: 'direct' | 'HTTP' | 'SOCKS' | 'PAC'; fallbackReason?: string }
export const directNetwork: NetworkContext = { route: async () => ({ kind: 'direct' }) }
const STRICT_FAIL_CLOSED_MEDIA: Readonly<MediaNetworkOptions> = Object.freeze({
  ...DEFAULT_MEDIA_NETWORK,
  allowPrivate: false,
  verifyTls: true,
  verifyProxyTls: true,
  twitchDirectSegments: false,
  youtubePreferLowBitrate: false,
})
const DOMESTIC = /(^|\.)(douyu\.com|douyucdn[23]?\.cn|dyscdn\.com|edgesrv\.com|douyuscdn\.com|bytefcdnrd\.com|bilibili\.com|bilivideo\.com|hdslb\.com|huya\.com|msstatic\.com|douyin\.com|amemv\.com|douyincdn\.com)$/i
export function scheduleRelayTarget(raw: string): boolean {
  try { return new URL(raw).hostname.toLowerCase() === SCHEDULE_RELAY_HOST }
  catch { return false }
}
export function syncRelayTarget(raw: string): boolean {
  try { return new URL(raw).hostname.toLowerCase() === SYNC_RELAY_HOST }
  catch { return false }
}
export function domesticTarget(raw: string): boolean {
  try { const { hostname } = new URL(raw); return DOMESTIC.test(hostname) }
  catch { return false }
}

export function twitchDirectSegmentTarget(raw: string): boolean {
  const url = URL.parse(raw)
  return url?.protocol === 'https:' && url.hostname.toLowerCase().endsWith('.hls.ttvnw.net')
}

export function parseCustomProxyRoute(raw: string): NetworkRoute {
  if (!validMediaProxyUrl(raw)) {
    throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '取流代理地址无效，请检查网络设置' })
  }
  const proxy = new URL(raw)
  if (proxy.protocol === 'socks5:' && !proxy.port) proxy.port = '1080'
  return { kind: proxy.protocol === 'socks5:' ? 'socks5' : 'http', proxyUrl: proxy.href }
}

/** Preserve Chromium's ordered alternatives. Never invent a DIRECT fallback. */
export function parseProxyResult(result: string): NetworkRoute {
  const routes: NetworkRoute[] = []
  for (const entry of result.split(';')) {
    const value = entry.trim()
    if (!value) continue
    if (/^DIRECT$/i.test(value)) { routes.push({ kind: 'direct' }); continue }
    const match = /^(PROXY|HTTPS|HTTP|SOCKS\d*)\s+(.+)$/i.exec(value)
    if (!match) { routes.push({ kind: 'unsupported', reason: 'proxy-type-unsupported' }); continue }
    const type = match[1]!.toUpperCase()
    if (type === 'SOCKS' || type === 'SOCKS4') {
      routes.push({ kind: 'unsupported', reason: 'socks4-unsupported' }); continue
    }
    if (type.startsWith('SOCKS') && type !== 'SOCKS5') {
      routes.push({ kind: 'unsupported', reason: 'proxy-type-unsupported' }); continue
    }
    try {
      const url = new URL(`${type === 'HTTPS' ? 'https' : type === 'SOCKS5' ? 'socks5' : 'http'}://${match[2]}`)
      if (!url.hostname || !['', '/'].includes(url.pathname)
        || url.search || url.hash || /[\s\x00-\x1f\x7f]/.test(match[2]!)) throw new Error('Invalid proxy endpoint')
      if (type === 'SOCKS5' && !url.port) url.port = '1080'
      routes.push({ kind: type === 'SOCKS5' ? 'socks5' : 'http', proxyUrl: url.href })
    } catch { routes.push({ kind: 'unsupported', reason: 'proxy-type-unsupported' }) }
  }
  const [first = { kind: 'unsupported', reason: 'proxy-type-unsupported' } as NetworkRoute, ...alternatives] = routes
  for (const route of alternatives) Object.freeze(route)
  return Object.freeze({ ...first, ...(alternatives.length ? { alternatives: Object.freeze(alternatives) } : {}) })
}

export function routeCandidates(route: NetworkRoute): readonly NetworkRoute[] {
  const result: NetworkRoute[] = []
  const seen = new Set<NetworkRoute>()
  const visit = (value: NetworkRoute): void => {
    if (seen.has(value)) return
    seen.add(value)
    const { alternatives, ...candidate } = value
    result.push(candidate)
    for (const alternative of alternatives ?? []) visit(alternative)
  }
  visit(route)
  return result
}

export function routeUsesRemoteDns(route: NetworkRoute): boolean { return route.kind === 'http' || route.kind === 'socks5' }

/** Constrain only direct candidates to IPv4 without altering proxy routes or downgrading strictness. */
export function withDirectRouteIpv4(route: NetworkRoute, strict = false): NetworkRoute {
  const nextAlternatives = route.alternatives?.map(alt => withDirectRouteIpv4(alt, strict))
  const alternativesChanged = Boolean(nextAlternatives?.some((alt, index) => alt !== route.alternatives![index]))
  if (route.kind !== 'direct') {
    return alternativesChanged ? { ...route, alternatives: nextAlternatives } : route
  }
  const effectiveStrict = strict || route.ipFamilyStrict === true
  if (route.ipFamily === 4 && Boolean(route.ipFamilyStrict) === effectiveStrict && !alternativesChanged) return route
  return {
    ...route,
    ipFamily: 4,
    ...(effectiveStrict ? { ipFamilyStrict: true } : {}),
    ...(nextAlternatives ? { alternatives: nextAlternatives } : {}),
  }
}

export function withNetworkDirectIpv4(network: NetworkContext, strict = false): NetworkContext {
  return {
    ...network,
    route: (url, options) => network.route(url, options).then(resolved => withDirectRouteIpv4(resolved, strict)),
  }
}

/** Remove non-strict or strict direct IPv4 hints from direct candidates without altering proxy routes. */
export function withoutDirectRouteIpv4(route: NetworkRoute): NetworkRoute {
  const nextAlternatives = route.alternatives?.map(alt => withoutDirectRouteIpv4(alt))
  const alternativesChanged = Boolean(nextAlternatives?.some((alt, index) => alt !== route.alternatives![index]))
  if (route.kind !== 'direct') {
    return alternativesChanged ? { ...route, alternatives: nextAlternatives } : route
  }
  if (route.ipFamily === undefined && route.ipFamilyStrict === undefined && !alternativesChanged) return route
  const { ipFamily: _family, ipFamilyStrict: _strict, ...rest } = route
  return {
    ...rest,
    ...(nextAlternatives ? { alternatives: nextAlternatives } : {}),
  }
}

export function withoutNetworkDirectIpv4(network: NetworkContext): NetworkContext {
  return {
    ...network,
    route: (url, options) => network.route(url, options).then(resolved => withoutDirectRouteIpv4(resolved)),
  }
}

export class NetworkPolicy {
  private readonly cache = new Map<string, { expires: number; value: Promise<NetworkRoute> }>()
  constructor(private readonly resolveProxy: (url: string) => Promise<string>, private readonly mode: () => DomesticRouting,
    private readonly now = Date.now, private readonly ttlMs = 15_000, private readonly proxyMode?: () => Promise<'PAC' | undefined>,
    private readonly mediaOptions: () => Readonly<MediaNetworkOptions> = () => DEFAULT_MEDIA_NETWORK,
    private readonly unavailableCredentials?: () => Readonly<UnavailableMediaCredentials>,
    private readonly directIpv4?: DirectIpv4Controller,
    private readonly systemCa?: Pick<SystemCaController, 'invalidate'>) {}
  invalidate(): void {
    this.cache.clear()
    this.directIpv4?.invalidate()
    this.systemCa?.invalidate()
  }
  youtubeDirectIpv4State(): { active: boolean; strict: boolean } {
    try {
      if (this.mediaOptions().youtubeForceIpv4 === true) return { active: true, strict: true }
    } catch { /* Fail closed to non-forced when preferences cannot be read. */ }
    return this.directIpv4?.isPreferred() ? { active: true, strict: false } : { active: false, strict: false }
  }
  /** Strict account-verification context for YouTube that retains TLS/allowlist checks while applying direct IPv4 preference. */
  youtubeAuthContext(): NetworkContext {
    const base = this.context('youtube')
    return {
      route: (url, options) => base.route(url, options).then(resolved => {
        const ipv4 = this.youtubeDirectIpv4State()
        return ipv4.active ? withDirectRouteIpv4(resolved, ipv4.strict) : resolved
      }),
    }
  }
  private system(url: string, bypassCache = false): Promise<NetworkRoute> {
    if (!bypassCache) {
      const old = this.cache.get(url)
      if (old && old.expires > this.now()) return old.value
    }
    let timer: ReturnType<typeof setTimeout>
    const lookup = Promise.race([this.resolveProxy(url), new Promise<never>((_yes, no) => {
      timer = setTimeout(() => no(new Error('Proxy resolution timeout')), 15_000)
    })])
    const value = lookup.then(parseProxyResult).catch(() => { throw new StreamFailureError({ stage: 'proxy', code: 'proxy-resolution-failed', message: '无法取得系统代理决策，请检查系统代理设置' }) }).finally(() => clearTimeout(timer))
    if (!this.cache.has(url) && this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!)
    this.cache.set(url, { expires: this.now() + this.ttlMs, value })
    void value.catch(() => { if (this.cache.get(url)?.value === value) this.cache.delete(url) })
    return value
  }
  /** Freeze the preference and decisions per concrete URL across resolve/pull/reconnect. */
  context(platform?: PlatformKind | null): NetworkContext {
    let domesticMode: DomesticRouting
    try { domesticMode = this.mode() }
    catch (error) {
      const failure = error instanceof StreamFailureError
        ? error
        : new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '网络配置文件安全校验失败，已阻止网络连接' })
      return { route: async () => { throw failure } }
    }
    const memo = new Map<string, Promise<NetworkRoute>>()
    const domesticPlatform = platform === 'douyu' || platform === 'bilibili' || platform === 'huya' || platform === 'douyin'
    return { route: (url) => {
      if (scheduleRelayTarget(url) || syncRelayTarget(url)) return directNetwork.route(url)
      if (domesticMode === 'direct' && (domesticPlatform || domesticTarget(url))) return directNetwork.route(url)
      let value = memo.get(url)
      if (!value) { value = this.system(url); if (memo.size >= 1024) memo.delete(memo.keys().next().value!); memo.set(url, value); void value.catch(() => { if (memo.get(url) === value) memo.delete(url) }) }
      return value
    } }
  }
  async summary(): Promise<ProxySummary> {
    const values = await Promise.all(['https://www.youtube.com/', 'https://gql.twitch.tv/', 'https://www.douyu.com/'].map(url => this.system(url, true)))
    const routes = values.flatMap(value => routeCandidates(value))
    const types = new Set<ProxySummary['type']>(routes.map(route => route.kind === 'socks5' || route.reason === 'socks4-unsupported' ? 'SOCKS'
      : route.kind === 'http' ? 'HTTP' : route.kind === 'direct' ? 'direct' : 'PAC'))
    const source = await this.proxyMode?.().catch(() => undefined)
    return { type: source ?? (types.size > 1 ? 'PAC' : [...types][0] as ProxySummary['type']),
      ...(routes.some(route => route.reason) ? { fallbackReason: routes.find(route => route.reason)!.reason } : {}) }
  }

  /** Playback opts in explicitly; login, account operations and updates use context(). */
  mediaContext(platform?: PlatformKind | null): NetworkContext {
    let media: Readonly<MediaNetworkOptions>
    try { media = Object.freeze({ ...this.mediaOptions() }) }
    catch (error) {
      const failure = error instanceof StreamFailureError
        ? error
        : new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '网络配置文件安全校验失败，已阻止网络连接' })
      return { media: STRICT_FAIL_CLOSED_MEDIA, route: async () => { throw failure } }
    }
    let unavailable: Readonly<UnavailableMediaCredentials> | undefined
    try { unavailable = this.unavailableCredentials?.() }
    catch {
      unavailable = { all: true, proxyKeys: ['proxyUrl', 'youtubeProxyUrl', 'twitchProxyUrl'], headerOrigins: [] }
    }
    const credentialFailureFor = (url: string): StreamFailureError | null => {
      if (!unavailable || (!unavailable.all && unavailable.proxyKeys.length === 0 && unavailable.headerOrigins.length === 0)) return null
      if (media.routing === 'custom' && (unavailable.all || unavailable.proxyKeys.includes('proxyUrl'))) {
        return new StreamFailureError({
          stage: 'proxy',
          code: 'network-credentials-unavailable',
          message: '自定义代理凭据当前无法解密，请在网络设置中重新填写或清除',
          nonRetryable: true,
        })
      }
      const platformProxyOn = isPlatformProxyEnabled(media, unavailable.proxyKeys)
      if (media.routing === 'platform' && platformProxyOn && platform === 'youtube' && (unavailable.all || unavailable.proxyKeys.includes('youtubeProxyUrl'))) {
        return new StreamFailureError({
          stage: 'proxy',
          code: 'network-credentials-unavailable',
          message: 'YouTube 专用代理凭据当前无法解密，请在网络设置中重新填写或清除',
          nonRetryable: true,
        })
      }
      if (media.routing === 'platform' && platformProxyOn && platform === 'twitch' && (unavailable.all || unavailable.proxyKeys.includes('twitchProxyUrl'))) {
        return new StreamFailureError({
          stage: 'proxy',
          code: 'network-credentials-unavailable',
          message: 'Twitch 专用代理凭据当前无法解密，请在网络设置中重新填写或清除',
          nonRetryable: true,
        })
      }
      const targetOrigin = URL.parse(url)?.origin
      if (targetOrigin && (unavailable.headerOrigins.includes(targetOrigin)
        || (unavailable.all && media.sourceRules?.some(rule => rule.origin === targetOrigin)))) {
        return new StreamFailureError({
          stage: 'proxy',
          code: 'network-credentials-unavailable',
          message: '该来源的自定义请求头凭据当前无法解密，请在网络设置中重新填写或清除',
          nonRetryable: true,
        })
      }
      return null
    }
    const platformNetwork = this.context(platform)
    const memo = new Map<string, Promise<NetworkRoute>>()
    const directCooldown = new Map<string, number>()
    const platformProxy = platform === 'youtube'
      ? activePlatformProxyUrl(media, 'youtube')
      : platform === 'twitch'
        ? activePlatformProxyUrl(media, 'twitch')
        : undefined
    const baseRouteFor = (url: string): Promise<NetworkRoute> => {
      let route = memo.get(url)
      if (!route) {
        route = (async (): Promise<NetworkRoute> => {
          let selected: NetworkRoute
          if (media.routing === 'direct') selected = { kind: 'direct' }
          else if (media.routing === 'custom') selected = parseCustomProxyRoute(media.proxyUrl)
          else if (media.routing === 'platform' && platformProxy) selected = parseCustomProxyRoute(platformProxy)
          else {
            try { selected = await (media.routing === 'system' ? this.system(url) : platformNetwork.route(url)) }
            catch (error) { if (media.fallbackDirect) return { kind: 'direct' }; throw error }
          }
          return media.fallbackDirect && !routeCandidates(selected).some(item => item.kind === 'direct')
            ? { ...selected, alternatives: [...(selected.alternatives ?? []), { kind: 'direct' }] } : selected
        })()
        if (memo.size >= 1024) memo.delete(memo.keys().next().value!)
        memo.set(url, route)
        void route.catch(() => { if (memo.get(url) === route) memo.delete(url) })
      }
      return route
    }
    return { media, route: (url, options) => {
      const credentialFailure = credentialFailureFor(url)
      if (credentialFailure) return Promise.reject(credentialFailure)
      const base = baseRouteFor(url)
      if (platform === 'youtube') {
        return base.then(baseRoute => {
          if (media.youtubeForceIpv4) return withDirectRouteIpv4(baseRoute, true)
          if (this.directIpv4?.isPreferred()) return withDirectRouteIpv4(baseRoute, false)
          return baseRoute
        })
      }
      if (platform !== 'twitch' || !isTwitchDirectSegmentsEnabled(media) || options?.resourceKind !== 'segment' || !twitchDirectSegmentTarget(url)) return base
      const hostname = new URL(url).hostname.toLowerCase()
      return base.then(baseRoute => {
        if (!routeUsesRemoteDns(baseRoute) || (directCooldown.get(hostname) ?? 0) > this.now()) return baseRoute
        return {
          kind: 'direct', allowFallbackOnFailure: true, dnsProxyRoute: baseRoute, connectTimeoutMs: 4_000,
          onFallback: () => {
            directCooldown.delete(hostname)
            if (directCooldown.size >= 64) directCooldown.delete(directCooldown.keys().next().value!)
            directCooldown.set(hostname, this.now() + 120_000)
          },
          alternatives: [baseRoute],
        }
      })
    } }
  }
}
let defaultPolicy: NetworkPolicy | undefined
export function installNetworkPolicy(policy: NetworkPolicy): void { defaultPolicy = policy }
export function networkContext(platform?: PlatformKind | null): NetworkContext { return defaultPolicy?.context(platform) ?? directNetwork }
export function cleanProxyEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !/^(http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(name)))
}
