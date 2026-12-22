/**
 * Shared constants and pure sanitization/parsing helpers for the standalone Twitch plugin.
 * Strictly self-contained — never imports from Fy1Sync core runtime directories.
 */

import type { PluginPlatformCapability } from '../../../../packages/plugin-sdk'

export const TWITCH_PLATFORM_ID = 'twitch' as const
export const TWITCH_PLATFORM_LABEL = 'Twitch' as const
/** Public client ID used by Twitch's own web player; required by their GQL gateway. */
export const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'
export const TWITCH_GQL_ENDPOINT = 'https://gql.twitch.tv/gql'
export const TWITCH_USHER_BASE = 'https://usher.ttvnw.net/api/channel/hls'
export const TWITCH_REFERER = 'https://www.twitch.tv/'
export const TWITCH_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'

export const TWITCH_DOMAINS = ['twitch.tv', '*.twitch.tv'] as const
export const TWITCH_MEDIA_HOSTS = ['static-cdn.jtvnw.net'] as const
export const TWITCH_SOCKET_HOSTS = ['eventsub.wss.twitch.tv'] as const
export const TWITCH_CAPABILITIES: readonly PluginPlatformCapability[] = [
  'stream',
  'search',
  'room-metadata',
  'following',
] as const

export const MANUAL_URL_HINT = '也可粘贴视频直链'

export type JsonRecord = Record<string, unknown>

export function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {}
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function cleanText(value: unknown, max = 500): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max)
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function cleanSearchText(raw: unknown, maxLength = 200): string {
  if (typeof raw !== 'string') return ''
  const stripped = raw
    .replace(/<[^>]{0,120}>/g, '')
    .replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (full, entity: string) => {
      const lower = entity.toLowerCase()
      if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(lower.slice(2), 16)
        return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      if (lower.startsWith('#')) {
        const code = Number.parseInt(lower.slice(1), 10)
        return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      return full
    })
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.slice(0, maxLength)
}

export function parseViewerCount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null
  }
  if (typeof raw !== 'string') return null
  const text = raw.replace(/,/g, '').trim()
  if (!text) return null
  const match = /([0-9]+(?:\.[0-9]+)?)\s*(亿|万|千|[kKmMbB])?/.exec(text)
  if (!match) return null
  const base = Number.parseFloat(match[1]!)
  if (!Number.isFinite(base) || base < 0) return null
  const unit = match[2] ?? ''
  const multiplier = unit === '亿' ? 100_000_000
    : unit === '万' ? 10_000
    : unit === '千' || unit === 'k' || unit === 'K' ? 1_000
    : unit === 'm' || unit === 'M' ? 1_000_000
    : unit === 'b' || unit === 'B' ? 1_000_000_000
    : 1
  return Math.round(base * multiplier)
}

export function positiveId(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : null
}

export function nonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

export function metadataTime(value: unknown, now: number): number | null {
  let time: number
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return null
    time = Date.parse(normalized)
  } else {
    const numeric = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
    time = numeric < 100_000_000_000 ? numeric * 1000 : numeric
  }
  return Number.isSafeInteger(time) && time >= 946_684_800_000 && time <= now ? time : null
}

export function parseTimestampMs(value: unknown, now: number): number | null {
  if (typeof value === 'string' && value.includes('T')) {
    const ms = Date.parse(value)
    return Number.isSafeInteger(ms) && ms >= 946_684_800_000 && ms <= now + 60_000 ? ms : null
  }
  const n = nonNegativeInt(value)
  if (n === null || n === 0) return null
  const ms = n < 100_000_000_000 ? n * 1000 : n
  return Number.isSafeInteger(ms) && ms >= 946_684_800_000 && ms <= now + 60_000 ? ms : null
}

const UNSAFE_NAME_RE = /:\/\/|\/\/[^\s]|\\|(?:^|[\s?&;])(?:token|sig|wsSecret|cookie|authorization)\s*[:=]|(?:^|\s)bearer\s+[A-Za-z0-9._~+/-]{8,}/i

export function sanitizeStreamerName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned || UNSAFE_NAME_RE.test(cleaned)) return undefined
  return cleaned.slice(0, 80)
}

export function sanitizeDisplayRoom(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 && raw <= 999_999_999_999 ? String(raw) : undefined
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  if (/^[1-9]\d{0,19}$/.test(trimmed) || /^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return trimmed
  return undefined
}

export function formatPlatformDisplayName(
  platformLabel: string,
  streamerName?: string,
  displayRoom?: string,
): string | null {
  const name = sanitizeStreamerName(streamerName)
  if (name) {
    if (!platformLabel || name.toLowerCase().startsWith(platformLabel.toLowerCase())) return name
    return `${platformLabel} ${name}`
  }
  const room = sanitizeDisplayRoom(displayRoom)
  if (room) {
    return platformLabel ? `${platformLabel} ${room}` : room
  }
  return null
}

/** Validate and normalize a Twitch CDN image URL (strictly `static-cdn.jtvnw.net`). */
export function sanitizeTwitchImageUrl(raw: unknown): string | null {
  const text = cleanText(raw, 2048)
  if (!text) return null
  try {
    const url = new URL(text.startsWith('//') ? `https:${text}` : text)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    if (url.hostname.toLowerCase() !== 'static-cdn.jtvnw.net') return null
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

/** Produce a redacted diagnostic object that never echoes signed query params or auth credentials. */
export function sanitizeDiagnosticDetail(error: unknown): { readonly message: string; readonly code?: string } {
  const rawMessage = error instanceof Error ? error.message : String(error ?? '未知错误')
  const sanitized = rawMessage
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      try {
        const parsed = new URL(match)
        return `${parsed.origin}${parsed.pathname}`
      } catch {
        return '[redacted-url]'
      }
    })
    .replace(/\b(?:OAuth|Bearer)\s+[A-Za-z0-9._~+/-]+/gi, '[redacted-auth]')
    .replace(/(?:cookie|authorization|token|sig)=[^&\s;]+/gi, '[redacted-param]')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .trim()
    .slice(0, 240)
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  return {
    message: sanitized || '请求失败',
    ...(code ? { code } : {}),
  }
}
