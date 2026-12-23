/** Pure Huya room-parsing, quality-fallback ranking, and lightweight page status helpers shared by core acquisition and esports matching. */

import type { QualityOption } from './types'

const MAX_PAGE = 2 * 1_048_576
const ROOM = /^[A-Za-z0-9_-]{1,64}$/
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown, max: number): string => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : ''
const integer = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max

export function parseHuyaRoom(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null
  const value = input.trim()
  if (/[\x00-\x1f\x7f]/.test(value)) return null
  if (ROOM.test(value)) return value
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password
      || !['huya.com', 'www.huya.com', 'm.huya.com'].includes(url.hostname.toLowerCase())) return null
    const room = url.pathname.replace(/^\//, '').replace(/\/$/, '')
    return ROOM.test(room) ? room : null
  } catch { return null }
}

/** Scan one bounded JSON value, rather than evaluating the surrounding player script. */
export function jsonAfter(page: string, marker: RegExp, max: number): unknown {
  const match = marker.exec(page)
  if (!match) return undefined
  const start = match.index + match[0].length
  const stack: string[] = []
  let quoted = false
  let escaped = false
  for (let i = start; i < page.length && i - start <= max; i++) {
    const char = page[i]!
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']')
      if (stack.length > 32) return undefined
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return undefined
      if (stack.length === 0) {
        try { return JSON.parse(page.slice(start, i + 1)) as unknown } catch { return undefined }
      }
    } else if (stack.length === 0 && !/\s/.test(char)) return undefined
  }
  return undefined
}

function roomId(value: unknown): string | null {
  if (integer(value, Number.MAX_SAFE_INTEGER) && value > 0) return String(value)
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? value : null
}

/** Decode basic HTML entities on already-parsed strings, never before JSON.parse. */
export function decodeHuyaHtmlEntities(value: string): string {
  return value
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

/**
 * Parse a bounded JSON literal from Huya HTML without corrupting quoted titles.
 * Try the untouched raw page first (valid <script> JSON where titles may contain `&quot;`);
 * fall back to HTML-unescaped parsing only when the outer JSON delimiters themselves are HTML-escaped.
 */
export function parseHuyaJson(rawPage: string, marker: RegExp, max: number): unknown {
  const direct = jsonAfter(rawPage, marker, max)
  if (direct !== undefined) return direct
  const match = marker.exec(rawPage)
  if (!match) return undefined
  const tail = rawPage.slice(match.index + match[0].length, match.index + match[0].length + max * 2)
  if (!/^\s*(?:\{|\[)\s*(?:&quot;|&#34;|&#x22;)/i.test(tail)) return undefined
  const unescaped = rawPage.slice(match.index, match.index + match[0].length + max * 2)
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
  return jsonAfter(unescaped, marker, max)
}

function replayTitle(value: unknown): boolean {
  const title = decodeHuyaHtmlEntities(text(value, 1024)).trim()
  if (!title) return false
  const chars = Array.from(title)
  if (/回放|重播/.test(chars.slice(0, 3).join('')) || /回放|重播/.test(chars.slice(-3).join(''))) return true
  const leadingBracket = /^[【\[（(][^】\]）)]{1,16}[】\]）)]/.exec(title)?.[0]
  if (leadingBracket && /回放|重播/.test(leadingBracket)) return true
  const trailingBracket = /[【\[（(][^】\]）)]{1,16}[】\]）)]$/.exec(title)?.[0]
  if (trailingBracket && /回放|重播/.test(trailingBracket)) return true
  return false
}

const HUYA_4K_LABEL = /(?:(?<![0-9a-z])|(?<=(?<![a-z])(?:hdr|sdr|uhd|vip|svip|hevc|avc)))(?:4k(?!bps)(?=$|[^a-z]|vip|svip|hdr|sdr|uhd|hevc|avc)|2160p(?=$|[^a-z]|vip|svip|hdr|sdr|uhd|hevc|avc))/i
const HUYA_VIP_LABEL = /(?:(?<![a-z])|(?<=4k|2k|hdr|sdr|1080p|2160p|[0-9]m|[0-9]p))s?vip(?=$|[^a-z]|hdr|sdr|4k|2k|hevc|avc)|(?<!非)会员|(?<!非)付费/i

/** True when a Huya quality is explicitly marked VIP/paid. */
export function isHuyaVipQuality(option: Pick<QualityOption, 'label' | 'vip'>): boolean {
  return Boolean(option.vip || HUYA_VIP_LABEL.test(option.label))
}

/** True when a Huya quality is 4K/2160p or marked VIP/paid and should be skipped by conservative auto-selection and fallback. */
export function isHuyaRestrictedQuality(option: Pick<QualityOption, 'label' | 'height' | 'vip'>): boolean {
  return Boolean(isHuyaVipQuality(option) || (option.height !== undefined && option.height >= 2160) || HUYA_4K_LABEL.test(option.label))
}

function huyaClarityTier(option: Pick<QualityOption, 'id' | 'label' | 'height'>, prioritizeHigherRes = false): number {
  if (prioritizeHigherRes) {
    if ((option.height !== undefined && option.height >= 2160) || HUYA_4K_LABEL.test(option.label)) return 7
    if ((option.height !== undefined && option.height >= 1440) || /2k/i.test(option.label)) return 6
  } else if (option.height !== undefined && option.height >= 1440) {
    return 5
  }
  const rate = Number(option.id)
  if (!Number.isFinite(rate) || rate < 0) return 0
  if (rate === 0 || rate >= 8000) return 5
  if (rate > 4000) return 4
  if (rate > 2000) return 3
  if (rate > 1000) return 2
  return 1
}

function huyaCodecRank(option: Pick<QualityOption, 'videoCodec' | 'hdr'>): number {
  if (option.videoCodec !== 'hevc') return 3
  return option.hdr ? 1 : 2
}

/**
 * Rank Huya qualities for automatic selection and 401/403 fallback:
 * skip VIP (and 4K/2160p unless `allow4k` is true) first; within primary tiers rank by
 * clarity/bitrate band first, preferring AVC > SDR HEVC > HDR HEVC only within the same
 * clarity tier, and preserving Huya's advertised bitrate order on ties.
 */
export function orderHuyaFallbackQualities<T extends QualityOption>(
  qualities: readonly T[],
  excludedIds: ReadonlySet<string> = new Set(),
  includeRestricted = false,
  allow4k = false,
  preferHigherRes = allow4k,
  compact = false,
): T[] {
  const isCompactPreferred = (option: T): boolean => {
    const rate = Number(option.id)
    return option.videoCodec !== 'hevc' && Number.isFinite(rate) && rate > 0 && rate <= 4000
  }
  const rankBucket = (items: readonly T[]): T[] => items
    .map((option, index) => ({ option, index }))
    .sort((a, b) =>
      (compact ? Number(isCompactPreferred(b.option)) - Number(isCompactPreferred(a.option)) : 0)
      || (compact ? huyaCodecRank(b.option) - huyaCodecRank(a.option) : 0)
      || huyaClarityTier(b.option, preferHigherRes) - huyaClarityTier(a.option, preferHigherRes)
      || huyaCodecRank(b.option) - huyaCodecRank(a.option)
      || a.index - b.index,
    )
    .map(({ option }) => option)

  const candidates = qualities.filter(option => !excludedIds.has(option.id))
  const isDeferred = (option: T) => allow4k ? isHuyaVipQuality(option) : isHuyaRestrictedQuality(option)
  const ordered = rankBucket(candidates.filter(option => !isDeferred(option)))
  if (!includeRestricted) return ordered
  return [...ordered, ...rankBucket(candidates.filter(isDeferred))]
}

/** Normalize a Huya media URL or base+stream into a CDN-tag-independent endpoint key. */
export function normalizeHuyaEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const normalizedPath = parsed.pathname.replace(/\/{2,}/g, '/')
    return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${normalizedPath}`
  } catch {
    return rawUrl
  }
}

export type HuyaLiveSummary = { room: string; nickname: string; title: string }
export type HuyaRoomStatus =
  | { live: true; room: string; nickname: string; title: string }
  | { live: false; room: string | null; nickname: string; title: string }

/** Lightweight room status & title parser distinguishing live, offline/replay and unreadable pages. */
export function parseHuyaRoomStatus(rawPage: string, inputRoom: string): HuyaRoomStatus | null {
  if (typeof rawPage !== 'string' || rawPage.length > MAX_PAGE) return null
  if (rawPage.includes('找不到这个主播') || /正在整改中|房间已被封禁|主播已被封禁/.test(rawPage)) {
    return { live: false, room: null, nickname: '', title: '' }
  }
  const room = record(parseHuyaJson(rawPage, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  if (room.state !== 'ON' && room.state !== 'OFF' && room.state !== 'REPLAY') return null
  const canonical = roomId(room.profileRoom) ?? (/^[1-9]\d{0,15}$/.test(inputRoom) ? inputRoom : null)
  const stream = record(parseHuyaJson(rawPage, /\bstream\s*:\s*/, 1_048_576))
  const data = Array.isArray(stream.data) && stream.data.length <= 100 ? record(stream.data[0]) : {}
  const live = record(data.gameLiveInfo)
  const nickname = decodeHuyaHtmlEntities(text(live.nick, 120) || text(room.nick, 120)).trim()
  const title = decodeHuyaHtmlEntities(text(live.introduction, 300) || text(room.introduction, 300) || text(live.roomName, 300)).trim()
  const isReplay = room.state === 'REPLAY' || room.isReplay === true
    || replayTitle(room.introduction) || replayTitle(live.introduction) || replayTitle(live.roomName)
  if (room.state !== 'ON' || isReplay) return { live: false, room: canonical, nickname, title }
  if (!canonical) return null
  return { live: true, room: canonical, nickname, title }
}

/** Lightweight live status & title summary for matching tournament stages without exposing stream tokens. */
export function parseHuyaLiveSummary(rawPage: string, inputRoom: string): HuyaLiveSummary | null {
  const status = parseHuyaRoomStatus(rawPage, inputRoom)
  return status?.live ? { room: status.room, nickname: status.nickname, title: status.title } : null
}
