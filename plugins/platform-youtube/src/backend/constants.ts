/**
 * Shared constants and pure sanitization/parsing helpers for the standalone YouTube plugin.
 * Strictly self-contained — never imports from Fy1Sync core runtime directories.
 */

import type { PluginPlatformCapability } from '../../../../packages/plugin-sdk'

export const YOUTUBE_PLATFORM_ID = 'youtube' as const
export const YOUTUBE_PLATFORM_LABEL = 'YouTube' as const
export const YOUTUBE_REFERER = 'https://www.youtube.com/'
export const YOUTUBE_ORIGIN = 'https://www.youtube.com'
export const YOUTUBE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
export const YOUTUBE_CLIENT_VERSION = '2.20261201.00.00'

export const YOUTUBE_DOMAINS = ['youtube.com', '*.youtube.com', 'youtu.be'] as const
export const YOUTUBE_MEDIA_HOSTS = [
  'i.ytimg.com',
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
  '*.googlevideo.com',
] as const
export const YOUTUBE_IMAGE_HOSTS = new Set([
  'i.ytimg.com',
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
])
export const YOUTUBE_CAPABILITIES: readonly PluginPlatformCapability[] = [
  'stream',
  'danmaku',
  'search',
  'room-metadata',
  'following',
] as const

export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
export const YOUTUBE_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/
export const YOUTUBE_HANDLE_RE = /^@[^/?#\s]{1,100}$/
export const MANUAL_URL_HINT = '也可粘贴视频直链'

export const MAX_YOUTUBE_HTML_BYTES = 4 * 1024 * 1024
export const MAX_YOUTUBE_JSON_BYTES = 2 * 1024 * 1024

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

export function extractYoutubeText(value: unknown, max = 500): string {
  if (typeof value === 'string') return cleanText(value, max)
  const row = asRecord(value)
  if (typeof row.simpleText === 'string') return cleanText(row.simpleText, max)
  if (typeof row.content === 'string') return cleanText(row.content, max)
  if (Array.isArray(row.runs)) {
    const joined = row.runs.map(part => {
      const rec = asRecord(part)
      if (typeof rec.text === 'string') return rec.text
      const emoji = asRecord(rec.emoji)
      const shortcuts = Array.isArray(emoji.shortcuts) ? emoji.shortcuts : []
      if (typeof shortcuts[0] === 'string' && shortcuts[0]) return shortcuts[0]
      const label = asRecord(asRecord(asRecord(emoji.image).accessibility).accessibilityData).label
      if (typeof label === 'string' && label) return `:${label}:`
      if (typeof emoji.emojiId === 'string' && emoji.emojiId) return emoji.emojiId
      return ''
    }).join('')
    return cleanText(joined, max)
  }
  return ''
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
  if (!trimmed || trimmed.length > 100) return undefined
  if (/^@[^/?#\s]{1,99}$/.test(trimmed)) return trimmed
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

/** Validate and normalize a YouTube image CDN URL (strictly allowlisted YouTube image hosts). */
export function sanitizeYouTubeImageUrl(raw: unknown): string | null {
  const text = cleanText(raw, 2048)
  if (!text) return null
  try {
    const url = new URL(text.startsWith('//') ? `https:${text}` : text)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    if (!YOUTUBE_IMAGE_HOSTS.has(url.hostname.toLowerCase())) return null
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

/** Produce a redacted diagnostic object that never echoes signed query params, cookies, or auth credentials. */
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
    .replace(/\b(?:OAuth|Bearer|SAPISIDHASH|SAPISID1PHASH|SAPISID3PHASH)\s+[A-Za-z0-9._~+/-]+/gi, '[redacted-auth]')
    .replace(/(?:cookie|authorization|token|sig|login_info|sapisid|__secure-[a-z0-9-]+)=[^&\s;]+/gi, '[redacted-param]')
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

/**
 * Scan one bounded JSON object starting at `startIndex` without evaluating surrounding JavaScript.
 * Used for `ytcfg.set({...})` and `ytInitialData = {...}` / `ytInitialPlayerResponse = {...}`.
 */
export function parseEmbeddedJsonObject(source: string, startIndex: number, maxLength = 3_500_000): unknown {
  let index = startIndex
  while (index < source.length && /\s/.test(source[index]!)) index++
  if (source[index] !== '{') return undefined
  let depth = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  const limit = Math.min(source.length, index + maxLength)
  for (let i = index; i < limit; i++) {
    const ch = source[i]!
    if (quote) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '{') {
      depth++
      if (depth > 128) return undefined
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(source.slice(index, i + 1)) } catch { return undefined }
      }
    }
  }
  return undefined
}

/** Extract bounded JSON assignment from `<script>` tags (`var ytInitialPlayerResponse = {...};`). */
export function extractScriptJsonAssignment(html: string, variable: string, maxHtmlBytes = MAX_YOUTUBE_HTML_BYTES): unknown {
  if (Buffer.byteLength(html, 'utf8') > maxHtmlBytes) return undefined
  const assignment = new RegExp(`^(?:(?:var|let|const)\\s+|window\\["|window\\.)?${variable}(?:"\\])?\\s*=\\s*`)
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const body = script[1]!.trim()
    const match = assignment.exec(body)
    if (!match) continue
    const start = match[0].length
    const stack: string[] = []
    let quoted = false
    let escaped = false
    for (let index = start; index < body.length; index++) {
      const char = body[index]!
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') {
        quoted = true
      } else if (char === '{' || char === '[') {
        stack.push(char === '{' ? '}' : ']')
        if (stack.length > 128) return undefined
      } else if (char === '}' || char === ']') {
        if (stack.pop() !== char) return undefined
        if (!stack.length) {
          if (!/^\s*(?:;|$)/.test(body.slice(index + 1))) return undefined
          try { return JSON.parse(body.slice(start, index + 1)) as unknown } catch { return undefined }
        }
      } else if (!stack.length && !/\s/.test(char)) {
        return undefined
      }
    }
    return undefined
  }
  return undefined
}

/** Extract merged `ytcfg.set({...})` configuration blocks from YouTube HTML without executing JS. */
export function extractYoutubeConfig(html: string): JsonRecord {
  const config: JsonRecord = {}
  const marker = /ytcfg\.set\s*\(/g
  let count = 0
  for (const match of html.matchAll(marker)) {
    if (++count > 32) break
    const obj = parseEmbeddedJsonObject(html, match.index + match[0].length)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      Object.assign(config, obj as JsonRecord)
    }
  }
  return config
}

/** Extract `ytInitialData` from script assignment or embedded assignment in YouTube HTML. */
export function extractYoutubeInitialData(html: string): JsonRecord | null {
  const strict = extractScriptJsonAssignment(html, 'ytInitialData')
  if (strict && typeof strict === 'object' && !Array.isArray(strict)) {
    return strict as JsonRecord
  }
  const marker = /(?:var\s+ytInitialData|window\["ytInitialData"\]|window\.ytInitialData)\s*=\s*/g
  let count = 0
  for (const match of html.matchAll(marker)) {
    if (++count > 8) break
    const obj = parseEmbeddedJsonObject(html, match.index + match[0].length)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return obj as JsonRecord
    }
  }
  return null
}
