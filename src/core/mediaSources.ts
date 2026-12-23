/**
 * Turn whatever the user pasted into a `MediaDescriptor`.
 *
 * Channel pages (twitch.tv/xxx, douyu.com/123) cannot be played directly; they
 * are marked `needsResolve` so the caller asks main for a registered playable URL.
 * Anything else that is a plain web page is rejected with an explanation rather
 * than handed to `<video>`, which would just fail silently.
 */

import type { BuiltinPlatformId, MediaDescriptor, MediaKind, PlatformId } from './types'
import { parseDouyinInput } from './douyinInput'
import { isRtmpScheme, parseRtmpUrl } from './rtmpUrl'

export const PLATFORM_LABEL: Record<BuiltinPlatformId, string> & Record<string, string | undefined> = {
  youtube: 'YouTube', twitch: 'Twitch', douyu: '斗鱼', bilibili: '哔哩哔哩', huya: '虎牙', douyin: '抖音',
  direct: '直链', file: '本地文件', test: '测试片源',
}

export interface DynamicPlatformMatchEntry {
  readonly id: string
  readonly label: string
  readonly domains?: readonly string[]
  readonly supportsRoomId?: boolean
  readonly isFallback?: boolean
  readonly state?: string
}

const RESERVED_DYNAMIC_PLATFORM_IDS = new Set(['direct', 'file', 'test'])

export function getPlatformLabel(platform: PlatformId, dynamicLabels?: Readonly<Record<string, string>>): string {
  const dynamic = dynamicLabels?.[platform]?.trim()
  if (dynamic) return dynamic
  return PLATFORM_LABEL[platform] ?? platform
}

/** Normalize a DNS hostname allowing at most a single trailing root dot; rejects empty DNS labels. */
function normalizeDnsHostname(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return null
  const stripped = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed
  if (!stripped || stripped.startsWith('.') || stripped.endsWith('.') || stripped.includes('..')) {
    return null
  }
  return stripped
}

/** Match a hostname against exact domains or `*.domain` subdomain wildcard patterns. */
export function matchesPlatformDomain(hostname: string, patterns: readonly string[] | undefined): boolean {
  const host = normalizeDnsHostname(hostname)
  if (!host || !patterns || patterns.length === 0) return false
  for (const rawPattern of patterns) {
    const trimmed = rawPattern.trim().toLowerCase()
    if (!trimmed) continue
    if (trimmed.startsWith('*.')) {
      const suffix = normalizeDnsHostname(trimmed.slice(2))
      if (suffix && host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) {
        return true
      }
    } else {
      const pattern = normalizeDnsHostname(trimmed)
      if (pattern && host === pattern) {
        return true
      }
    }
  }
  return false
}

export interface SourceClassification {
  ok: true
  platform: PlatformId
  kind: MediaKind
  /** Normalised URL to play, or the channel URL when `needsResolve`. */
  url: string
  /** Channel/room identifier for platform resolution. */
  channel?: string
  needsResolve: boolean
  /** Legacy metadata: cross-origin media needs main-process registration. */
  suggestProxy: boolean
  label: string
}

export interface SourceRejection {
  ok: false
  reason: 'empty' | 'not-a-url' | 'unsupported-scheme' | 'unsupported-page'
  message: string
}

export type SourceParseResult = SourceClassification | SourceRejection

const HLS_PATTERN = /\.(m3u8|m3u)(\?|$)/iu
const DASH_PATTERN = /\.mpd(\?|$)/iu
const PROGRESSIVE_PATTERN = /\.(mp4|m4v|m4s|webm|ogv|mov|mkv|flv|xs|ts|m2ts|aac)(\?|$)/iu

/** True when `raw` is a local path, RTMP stream, or explicit direct-media extension URL. */
export function isExplicitDirectMediaInput(raw: string): boolean {
  const input = raw.trim()
  if (!input) return false
  if (input.startsWith('/') || isRtmpScheme(input)) return true
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(input) ? input : `https://${input}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return HLS_PATTERN.test(url.pathname) || PROGRESSIVE_PATTERN.test(url.pathname) || DASH_PATTERN.test(url.pathname)
  } catch {
    return false
  }
}

/**
 * Normalize an HTTP(S) URL or bare hostname/path (`kick.com/xqc`, `twitch.tv/shroud`) into a lossless `http(s)://` href.
 * Returns null for empty strings, bare numeric IDs, relative paths, RTMP/non-HTTP schemes, or invalid URLs.
 */
export function normalizeHttpLikeUrl(raw: string): string | null {
  const input = raw.trim()
  if (!input || input.startsWith('/') || /^[1-9][0-9]{0,11}$/.test(input)) return null
  if (/^(blob|data|file|javascript|rtmp|rtmps):/iu.test(input)) return null
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(input)
  if (!hasScheme && !input.includes('.')) return null
  const candidate = hasScheme ? input : `https://${input}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!normalizeDnsHostname(parsed.hostname)) return null
    return parsed.href
  } catch {
    return null
  }
}

export function extractFallbackHttpUrl(raw: string): string | null {
  const direct = normalizeHttpLikeUrl(raw)
  if (direct) return direct
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    const douyin = parseDouyinInput(raw)
    if (douyin) return normalizeHttpLikeUrl(douyin.url)
  }
  return null
}

export function findActiveFallbackPlatform<T extends DynamicPlatformMatchEntry>(
  dynamicPlatforms?: readonly T[],
): T | null {
  if (!dynamicPlatforms || dynamicPlatforms.length === 0) return null
  const candidates = dynamicPlatforms
    .filter(entry => entry.isFallback === true
      && Boolean(entry.id?.trim())
      && !RESERVED_DYNAMIC_PLATFORM_IDS.has(entry.id.trim())
      && entry.state !== 'failed'
      && entry.state !== 'missing')
    .sort((a, b) => a.id.localeCompare(b.id))
  return candidates[0] ?? null
}

const BUILTIN_PLATFORM_IDS = new Set<string>(['youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin'])

export function parseSourceInput(
  raw: string,
  dynamicPlatforms?: readonly DynamicPlatformMatchEntry[],
): SourceParseResult {
  const input = raw.trim()
  if (!input) return { ok: false, reason: 'empty', message: '请输入直播间地址或媒体链接' }

  if (/^[1-9][0-9]{0,11}$/.test(input)) return {
    ok: true, platform: 'douyu', kind: 'hls', url: input, channel: input,
    needsResolve: true, suggestProxy: true, label: `斗鱼 / ${input}`,
  }

  const douyin = parseDouyinInput(raw)
  if (douyin && !/^[0-9]+$/.test(input)) {
    if (dynamicPlatforms && dynamicPlatforms.length > 0) {
      try {
        const customDedicated = matchDedicatedDynamicPlatform(new URL(douyin.url), dynamicPlatforms, true)
        if (customDedicated) return customDedicated
      } catch { /* Fall through to built-in Douyin classification. */ }
    }
    return {
      ok: true, platform: 'douyin', kind: 'hls', url: douyin.url,
      ...(douyin.kind === 'room' ? { channel: douyin.room } : {}),
      needsResolve: true, suggestProxy: true,
      label: douyin.kind === 'room' ? `抖音 / ${douyin.room}` : '抖音直播',
    }
  }

  // Bare test fixtures and same-origin paths.
  if (input.startsWith('/')) {
    return {
      ok: true,
      platform: input.startsWith('/test-sources/') ? 'test' : 'direct',
      kind: HLS_PATTERN.test(input) ? 'hls' : 'progressive',
      url: input,
      needsResolve: false,
      suggestProxy: false,
      label: input.split('/').pop() ?? input,
    }
  }

  if (/^(blob|data):/iu.test(input)) {
    return {
      ok: false,
      reason: 'unsupported-scheme',
      message: '请使用 HTTP/HTTPS 或 RTMP/RTMPS 链接',
    }
  }

  if (isRtmpScheme(input)) {
    // Pass raw untrimmed input so leading/trailing control characters are rejected.
    const rtmp = parseRtmpUrl(raw)
    if (!rtmp.ok) {
      return {
        ok: false,
        reason: rtmp.reason === 'bad-scheme' ? 'unsupported-scheme' : 'not-a-url',
        message: rtmp.message,
      }
    }
    return {
      ok: true,
      platform: 'direct',
      kind: 'progressive',
      url: rtmp.url.href,
      needsResolve: true,
      suggestProxy: true,
      label: rtmp.url.hostname,
    }
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(input) ? input : `https://${input}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return { ok: false, reason: 'not-a-url', message: '地址无效，请检查是否输入完整' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'unsupported-scheme',
      message: `不支持 ${url.protocol} 协议，请使用 HTTP/HTTPS 或 RTMP/RTMPS 链接`,
    }
  }

  const normalizedHostname = normalizeDnsHostname(url.hostname)
  const rawHost = normalizedHostname ?? url.hostname.toLowerCase()
  const host = rawHost.replace(/^www\./u, '').replace(/^m\./u, '')
  const path = url.pathname
  const isExplicitDirectExt = HLS_PATTERN.test(path) || PROGRESSIVE_PATTERN.test(path) || DASH_PATTERN.test(path)

  // Dedicated third-party plugins declaring an explicit domain (non-builtin ID, non-fallback)
  // take precedence over built-in heuristics so custom domain plugins are never shadowed by pure-core fallback.
  if (!isExplicitDirectExt && dynamicPlatforms && dynamicPlatforms.length > 0) {
    const customDedicated = matchDedicatedDynamicPlatform(url, dynamicPlatforms, true)
    if (customDedicated) return customDedicated
  }

  if (normalizedHostname && (/(^|\.)douyin\.com$/.test(host) || /(^|\.)amemv\.com$/.test(host))) {
    return { ok: false, reason: 'unsupported-page', message: '请输入有效的抖音直播间地址或直播分享链接' }
  }

  if (normalizedHostname && (host === 'youtube.com' || host === 'youtu.be')) {
    return { ok: true, platform: 'youtube', kind: 'hls', url: url.href,
      needsResolve: true, suggestProxy: false, label: 'YouTube 直播' }
  }

  if (normalizedHostname && host === 'live.bilibili.com') {
    const room = firstPathSegment(url)
    if (!room || !/^\d+$/.test(room)) return { ok: false, reason: 'unsupported-page', message: '哔哩哔哩链接缺少房间号' }
    return { ok: true, platform: 'bilibili', kind: 'hls', url: `https://live.bilibili.com/${room}`,
      needsResolve: true, suggestProxy: false, label: `哔哩哔哩 / ${room}`, channel: room }
  }

  if (normalizedHostname && host === 'huya.com') {
    const room = /^\/([A-Za-z0-9_-]{1,64})\/?$/.exec(url.pathname)?.[1]
    if (!room || raw.length > 8192 || /[\x00-\x1f\x7f]/.test(raw)
      || url.username || url.password || url.port
      || !['huya.com', 'www.huya.com', 'm.huya.com'].includes(normalizedHostname)) {
      return { ok: false, reason: 'unsupported-page', message: '虎牙链接里没有有效房间号' }
    }
    return { ok: true, platform: 'huya', kind: 'hls', url: `https://www.huya.com/${room}`, channel: room,
      needsResolve: true, suggestProxy: true, label: `虎牙 / ${room}` }
  }

  if (normalizedHostname && (host === 'twitch.tv' || host.endsWith('.twitch.tv'))) {
    const channel = firstPathSegment(url)
    if (!channel) {
      return { ok: false, reason: 'unsupported-page', message: 'Twitch 链接里没有频道名' }
    }
    return {
      ok: true,
      platform: 'twitch',
      kind: 'hls',
      url: `https://www.twitch.tv/${channel}`,
      channel,
      needsResolve: true,
      suggestProxy: true,
      label: `Twitch / ${channel}`,
    }
  }

  if (normalizedHostname && (host === 'douyu.com' || host.endsWith('.douyu.com'))) {
    const room = url.searchParams.get('rid') ?? firstPathSegment(url)
    if (!room) {
      return { ok: false, reason: 'unsupported-page', message: '斗鱼链接里没有房间号' }
    }
    return {
      ok: true,
      platform: 'douyu',
      kind: 'hls',
      url: url.href,
      channel: room,
      needsResolve: true,
      suggestProxy: true,
      label: `斗鱼 / ${room}`,
    }
  }

  if (HLS_PATTERN.test(path)) {
    return directMedia(url, 'hls')
  }
  if (PROGRESSIVE_PATTERN.test(path)) {
    return directMedia(url, 'progressive')
  }
  if (DASH_PATTERN.test(path)) {
    return {
      ok: false,
      reason: 'unsupported-page',
      message: '暂不支持 DASH（.mpd），请提供 HLS 或 MP4 地址',
    }
  }

  if (dynamicPlatforms && dynamicPlatforms.length > 0) {
    const matched = matchDedicatedDynamicPlatform(url, dynamicPlatforms, false) ?? matchFallbackPlatform(url, dynamicPlatforms)
    if (matched) return matched
  }

  return directMedia(url, 'progressive')
}

function matchDedicatedDynamicPlatform(
  url: URL,
  dynamicPlatforms: readonly DynamicPlatformMatchEntry[],
  nonBuiltinOnly: boolean,
): SourceClassification | null {
  for (const entry of dynamicPlatforms) {
    const id = entry.id?.trim()
    if (!id || RESERVED_DYNAMIC_PLATFORM_IDS.has(id) || entry.isFallback) continue
    if (entry.state === 'missing' || entry.state === 'failed') continue
    if (nonBuiltinOnly && BUILTIN_PLATFORM_IDS.has(id)) continue
    if (!matchesPlatformDomain(url.hostname, entry.domains)) continue
    const channel = firstPathSegment(url) ?? undefined
    const displayLabel = entry.label?.trim() || id
    return {
      ok: true,
      platform: id,
      kind: 'hls',
      url: url.href,
      ...(channel ? { channel } : {}),
      needsResolve: true,
      suggestProxy: true,
      label: channel ? `${displayLabel} / ${channel}` : displayLabel,
    }
  }
  return null
}

function matchFallbackPlatform(
  url: URL,
  dynamicPlatforms: readonly DynamicPlatformMatchEntry[],
): SourceClassification | null {
  const fallback = findActiveFallbackPlatform(dynamicPlatforms)
  if (!fallback) return null
  const id = fallback.id.trim()
  const displayLabel = fallback.label?.trim() || id
  return {
    ok: true,
    platform: id,
    kind: 'hls',
    url: url.href,
    needsResolve: true,
    suggestProxy: true,
    label: `${displayLabel} / ${url.hostname}`,
  }
}

function directMedia(url: URL, kind: MediaKind): SourceClassification {
  return {
    ok: true,
    platform: 'direct',
    kind,
    url: url.href,
    needsResolve: true,
    suggestProxy: isCrossOrigin(url),
    label: url.hostname,
  }
}

function firstPathSegment(url: URL): string | null {
  const segment = url.pathname.split('/').filter(Boolean)[0]
  if (!segment) return null
  return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : null
}

function isCrossOrigin(url: URL): boolean {
  if (typeof location === 'undefined') return true
  return url.origin !== location.origin
}

export function describeSource(descriptor: MediaDescriptor | null): string {
  if (!descriptor) return '未设置'
  return descriptor.label || descriptor.url
}

/** Build the descriptor handed to the player. */
export function toDescriptor(
  classification: SourceClassification,
  options: { url?: string; viaProxy?: boolean; loop?: boolean } = {},
): MediaDescriptor {
  const resolved = options.url ?? classification.url
  const viaProxy = options.viaProxy ?? false
  return {
    kind: classification.kind,
    url: resolved,
    input: classification.url,
    label: classification.label,
    loop: options.loop ?? false,
    viaProxy,
    platform: classification.platform,
  }
}
