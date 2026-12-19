export interface MediaSourceRule {
  origin: string
  headers: Record<string, string>
  verifyTls: boolean
  verifyProxyTls: boolean
}

/** User-owned playback policy. Account, update and other service requests stay strict. */
export interface MediaNetworkOptions {
  routing: 'platform' | 'system' | 'direct' | 'custom'
  proxyUrl: string
  fallbackDirect: boolean
  verifyTls: boolean
  verifyProxyTls: boolean
  allowPrivate: boolean
  /** Zero disables the corresponding application limit. */
  maxRedirects: number
  requestTimeoutMs: number
  startupTimeoutMs: number
  stallTimeoutMs: number
  reconnectAttempts: number
  sourceRules?: MediaSourceRule[]
  maxExtraStreams?: number
  youtubeProxyUrl?: string
  twitchProxyUrl?: string
  platformProxyEnabled?: boolean
  twitchDirectSegments?: boolean
  youtubePreferLowBitrate?: boolean
  /** Force IPv4 on direct (non-proxied) YouTube extraction, media pulls, and account verification. */
  youtubeForceIpv4?: boolean
  /** Experimental opt-in: sub-second CMAF/LL-HLS local DVR buffering for continuous streams (default false). */
  lowLatencyLocalBuffer?: boolean
}

export const DEFAULT_MEDIA_NETWORK: Readonly<MediaNetworkOptions> = Object.freeze({
  routing: 'platform', proxyUrl: '', fallbackDirect: false,
  verifyTls: false, verifyProxyTls: false, allowPrivate: true,
  maxRedirects: 0, requestTimeoutMs: 0, startupTimeoutMs: 0, stallTimeoutMs: 0, reconnectAttempts: 0,
  sourceRules: [], maxExtraStreams: 0,
  twitchDirectSegments: true, youtubePreferLowBitrate: true,
})

export const OPTIONAL_MEDIA_PROXY_KEYS = ['youtubeProxyUrl', 'twitchProxyUrl'] as const
export type OptionalMediaProxyKey = (typeof OPTIONAL_MEDIA_PROXY_KEYS)[number]
export const OPTIONAL_MEDIA_BOOLEAN_KEYS = ['twitchDirectSegments', 'youtubePreferLowBitrate', 'youtubeForceIpv4', 'lowLatencyLocalBuffer', 'platformProxyEnabled'] as const
export type OptionalMediaBooleanKey = (typeof OPTIONAL_MEDIA_BOOLEAN_KEYS)[number]
export const PROXY_URL_KEYS = ['proxyUrl', 'youtubeProxyUrl', 'twitchProxyUrl'] as const
export type ProxyUrlKey = (typeof PROXY_URL_KEYS)[number]

/** Scope of encrypted media credentials that could not be decrypted on load. */
export interface UnavailableMediaCredentials {
  readonly all: boolean
  readonly proxyKeys: readonly ProxyUrlKey[]
  readonly headerOrigins: readonly string[]
}

const FORBIDDEN_HEADER_NAMES = new Set(['__proto__', 'prototype', 'constructor'])

/** Unambiguous display sentinel (contains space, which validMediaProxyUrl strictly forbids). */
export const MASKED_PROXY_PREFIX = '[已保存凭据] '

export function isOptionalMediaProxyKey(key: string): key is OptionalMediaProxyKey {
  return key === 'youtubeProxyUrl' || key === 'twitchProxyUrl'
}

export function isOptionalMediaBooleanKey(key: string): key is OptionalMediaBooleanKey {
  return key === 'twitchDirectSegments' || key === 'youtubePreferLowBitrate' || key === 'youtubeForceIpv4' || key === 'lowLatencyLocalBuffer' || key === 'platformProxyEnabled'
}

export function isPlatformProxyEnabled(
  media: Readonly<MediaNetworkOptions> | undefined,
  unavailableProxyKeys?: readonly ProxyUrlKey[],
): boolean {
  if (!media) return false
  if (typeof media.platformProxyEnabled === 'boolean') return media.platformProxyEnabled
  return Boolean(
    media.youtubeProxyUrl
    || media.twitchProxyUrl
    || unavailableProxyKeys?.some(key => key === 'youtubeProxyUrl' || key === 'twitchProxyUrl'),
  )
}

export function activePlatformProxyUrl(
  media: Readonly<MediaNetworkOptions> | undefined,
  platform: 'youtube' | 'twitch',
): string | undefined {
  if (!media || media.routing !== 'platform' || !isPlatformProxyEnabled(media)) return undefined
  const value = platform === 'youtube' ? media.youtubeProxyUrl : media.twitchProxyUrl
  return value || undefined
}

export function isTwitchDirectSegmentsEnabled(media: Readonly<MediaNetworkOptions> | undefined): boolean {
  return media ? (media.twitchDirectSegments ?? true) : false
}

export function isYouTubePreferLowBitrateEnabled(media: Readonly<MediaNetworkOptions> | undefined): boolean {
  return media ? (media.youtubePreferLowBitrate ?? true) : false
}

export function isOptionalMediaOptionKey(key: string): key is OptionalMediaProxyKey | OptionalMediaBooleanKey {
  return isOptionalMediaProxyKey(key) || isOptionalMediaBooleanKey(key)
}

export function proxyUrlHasCredentials(raw: string): boolean {
  const url = URL.parse(raw)
  return Boolean(url?.username || url?.password)
}

export function maskProxyUrlCredentials(raw: string): string {
  const url = URL.parse(raw)
  if (!url || (!url.username && !url.password)) return raw
  url.username = ''
  url.password = ''
  const display = (url.protocol === 'http:' || url.protocol === 'https:') && url.pathname === '/' && !url.search && !url.hash
    ? url.href.slice(0, -1)
    : url.href
  return `${MASKED_PROXY_PREFIX}${display}`
}

export function isMaskedProxyUrl(raw: string): boolean {
  if (!raw.startsWith(MASKED_PROXY_PREFIX)) return false
  const rest = raw.slice(MASKED_PROXY_PREFIX.length)
  return validMediaProxyUrl(rest) && !proxyUrlHasCredentials(rest)
}

export function credentialedHttpsProxy(raw?: string): boolean {
  return raw !== undefined && URL.parse(raw)?.protocol === 'https:' && proxyUrlHasCredentials(raw)
}

export function validMediaProxyUrl(raw: string): boolean {
  if (raw.length > 8192 || /[\s\x00-\x1f\x7f]/.test(raw)) return false
  try {
    const url = new URL(raw)
    return ['http:', 'https:', 'socks5:'].includes(url.protocol) && Boolean(url.hostname)
      && ['', '/'].includes(url.pathname) && !url.search && !url.hash
  } catch { return false }
}

export function normalizeMediaNetwork(media: MediaNetworkOptions): MediaNetworkOptions {
  const normalized: MediaNetworkOptions = { ...media }
  for (const key of OPTIONAL_MEDIA_PROXY_KEYS) {
    if (normalized[key] === '' || normalized[key] === undefined) delete normalized[key]
  }
  for (const key of OPTIONAL_MEDIA_BOOLEAN_KEYS) {
    if (key === 'platformProxyEnabled') {
      if (normalized[key] === undefined) delete normalized[key]
      continue
    }
    if (key === 'twitchDirectSegments' || key === 'youtubePreferLowBitrate') {
      if (normalized[key] === undefined) normalized[key] = true
      continue
    }
    if (normalized[key] === false || normalized[key] === undefined) delete normalized[key]
  }
  return normalized
}

export function validMediaNetwork(value: unknown, options: { allowMaskedProxy?: boolean } = {}): value is MediaNetworkOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (Object.keys(item).some(key => !Object.hasOwn(DEFAULT_MEDIA_NETWORK, key) && !isOptionalMediaOptionKey(key))
    || !Object.keys(DEFAULT_MEDIA_NETWORK).filter(key => !['sourceRules', 'maxExtraStreams', ...OPTIONAL_MEDIA_BOOLEAN_KEYS].includes(key)).every(key => Object.hasOwn(item, key))) return false
  if (typeof item.routing !== 'string' || !['platform', 'system', 'direct', 'custom'].includes(item.routing)
    || typeof item.proxyUrl !== 'string') return false
  const validProxy = (raw: string): boolean => validMediaProxyUrl(raw) || (options.allowMaskedProxy === true && isMaskedProxyUrl(raw))
  for (const key of OPTIONAL_MEDIA_PROXY_KEYS) {
    const proxy = item[key]
    if (Object.hasOwn(item, key) && (typeof proxy !== 'string' || (proxy !== '' && !validProxy(proxy)))) return false
  }
  for (const key of OPTIONAL_MEDIA_BOOLEAN_KEYS) {
    if (Object.hasOwn(item, key) && typeof item[key] !== 'boolean') return false
  }
  for (const key of ['fallbackDirect', 'verifyTls', 'verifyProxyTls', 'allowPrivate']) if (typeof item[key] !== 'boolean') return false
  for (const key of ['maxRedirects', 'requestTimeoutMs', 'startupTimeoutMs', 'stallTimeoutMs', 'reconnectAttempts']) {
    if (!Number.isSafeInteger(item[key]) || Number(item[key]) < 0 || Number(item[key]) > 2_147_483_647) return false
  }
  if (item.maxExtraStreams !== undefined && (!Number.isSafeInteger(item.maxExtraStreams) || Number(item.maxExtraStreams) < 0)) return false
  if (item.sourceRules !== undefined) {
    if (!Array.isArray(item.sourceRules)) return false
    const origins = new Set<string>()
    for (const rule of item.sourceRules) {
      if (!validMediaSourceRule(rule) || origins.has(rule.origin)) return false
      origins.add(rule.origin)
    }
    if (JSON.stringify(item.sourceRules).length > 512 * 1024) return false
  }
  return item.proxyUrl ? validProxy(item.proxyUrl) : item.routing !== 'custom'
}

export interface MediaSourceRuleChanges { upsert: MediaSourceRule[]; remove: string[] }

export function applySourceRuleChanges(rules: MediaSourceRule[], changes: MediaSourceRuleChanges): MediaSourceRule[] {
  const byOrigin = new Map(rules.map(rule => [rule.origin, rule]))
  for (const origin of changes.remove) byOrigin.delete(origin)
  for (const rule of changes.upsert) byOrigin.set(rule.origin, rule)
  return [...byOrigin.values()]
}

export function validMediaSourceRule(value: unknown): value is MediaSourceRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rule = value as MediaSourceRule
  if (Object.keys(rule).length !== 4 || typeof rule.origin !== 'string' || typeof rule.verifyTls !== 'boolean'
    || typeof rule.verifyProxyTls !== 'boolean' || !rule.headers || typeof rule.headers !== 'object' || Array.isArray(rule.headers)) return false
  try {
    const url = new URL(rule.origin)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== rule.origin) return false
  } catch { return false }
  const names = new Set<string>()
  for (const [name, content] of Object.entries(rule.headers)) {
    const lower = name.toLowerCase()
    if (FORBIDDEN_HEADER_NAMES.has(lower) || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) || typeof content !== 'string' || /[\r\n\0]/.test(content) || names.has(lower)) return false
    names.add(lower)
  }
  return JSON.stringify(rule.headers).length <= 65_536
}

export function mediaSourceRule(media: Readonly<MediaNetworkOptions> | undefined, raw: string): MediaSourceRule | undefined {
  try { return media?.sourceRules?.find(rule => rule.origin === new URL(raw).origin) } catch { return undefined }
}

export function mediaTlsPolicy(media: Readonly<MediaNetworkOptions> | undefined, raw: string, credentialed: boolean): { verifyTls: boolean; verifyProxyTls: boolean } {
  const rule = mediaSourceRule(media, raw)
  return { verifyTls: rule?.verifyTls ?? (credentialed || media?.verifyTls !== false),
    verifyProxyTls: rule?.verifyProxyTls ?? (credentialed || media?.verifyProxyTls !== false) }
}

export function timeoutSignal(milliseconds: number, owner?: AbortSignal): AbortSignal {
  const timeout = milliseconds > 0 ? AbortSignal.timeout(milliseconds) : undefined
  return owner && timeout ? AbortSignal.any([owner, timeout]) : owner ?? timeout ?? new AbortController().signal
}
