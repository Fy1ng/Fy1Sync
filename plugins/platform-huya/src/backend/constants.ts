/**
 * Shared constants and pure sanitization/parsing helpers for the standalone Huya plugin.
 * Strictly self-contained — never imports from Fy1Sync core runtime directories.
 */

import { isIP } from 'node:net'
import { types as utilTypes } from 'node:util'
import type { PluginPlatformCapability } from '../../../../packages/plugin-sdk'

export const HUYA_PLATFORM_ID = 'huya' as const
export const HUYA_PLATFORM_LABEL = '虎牙' as const
export const HUYA_ORIGIN = 'https://www.huya.com'
export const HUYA_REFERER = 'https://www.huya.com/'
export const HUYA_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
export const HUYA_SEARCH_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'

export const HUYA_DOMAINS = ['huya.com', 'www.huya.com', 'm.huya.com'] as const
export const HUYA_MEDIA_HOSTS = ['*.msstatic.com', '*.huya.com'] as const
export const HUYA_SOCKET_HOSTS = ['cdnws.api.huya.com', '*.huya.com'] as const
export const HUYA_CAPABILITIES: readonly PluginPlatformCapability[] = [
  'stream',
  'danmaku',
  'danmaku-send',
  'search',
  'room-metadata',
  'following',
] as const

export const MANUAL_URL_HINT = '也可粘贴视频直链'
export const HUYA_ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/
const HUYA_PREFIX_RE = /^(?:(?:hy|huya)(?:\s*[:：]\s*|\s+)|虎牙\s*[:：]?\s*)([A-Za-z0-9_-]{1,64})$/i
const HUYA_ALLOWED_PAGE_HOSTS = new Set(['huya.com', 'www.huya.com', 'm.huya.com'])

export type JsonRecord = Record<string, unknown>

export function isPlainObject(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function asRecord(value: unknown): JsonRecord {
  return isPlainObject(value) ? value : {}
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

/** Decode basic HTML entities on already-parsed strings, never before JSON.parse. */
export function decodeHuyaHtmlEntities(value: string): string {
  return value
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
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

export function parseHuyaRoom(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null
  const value = input.trim()
  if (!value || /[\x00-\x1f\x7f]/.test(value)) return null
  if (HUYA_ROOM_RE.test(value)) return value
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    if (
      !['http:', 'https:'].includes(url.protocol)
      || url.port
      || url.username
      || url.password
      || !HUYA_ALLOWED_PAGE_HOSTS.has(url.hostname.toLowerCase())
    ) {
      return null
    }
    const room = url.pathname.replace(/^\//, '').replace(/\/$/, '')
    return HUYA_ROOM_RE.test(room) ? room : null
  } catch {
    return null
  }
}

export function parseHuyaRoomOrPrefixed(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null
  const value = input.trim()
  if (!value || /[\x00-\x1f\x7f]/.test(value)) return null
  const prefixed = HUYA_PREFIX_RE.exec(value)
  if (prefixed) return prefixed[1]!
  return parseHuyaRoom(value)
}

/**
 * Global input classification hook for `PlatformHostRouter.classifyMediaInput`.
 * Claims ONLY explicit Huya prefixes (`huya:...`, `hy:...`, `虎牙...`) or strict
 * `huya.com` / `www.huya.com` / `m.huya.com` room URLs so bare words never hijack other platforms.
 */
export function matchHuyaInput(input: string): {
  readonly matched: true
  readonly roomId: string
  readonly canonicalUrl: string
  readonly label: string
} | null {
  if (typeof input !== 'string' || input.length > 8192) return null
  const trimmed = input.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null

  const prefixed = HUYA_PREFIX_RE.exec(trimmed)
  if (prefixed) {
    const room = prefixed[1]!
    return {
      matched: true,
      roomId: room,
      canonicalUrl: `https://www.huya.com/${room}`,
      label: HUYA_PLATFORM_LABEL,
    }
  }

  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (
    !['http:', 'https:'].includes(url.protocol)
    || url.port
    || url.username
    || url.password
    || !HUYA_ALLOWED_PAGE_HOSTS.has(url.hostname.toLowerCase())
  ) {
    return null
  }
  const room = url.pathname.replace(/^\//, '').replace(/\/$/, '')
  if (!HUYA_ROOM_RE.test(room)) return null
  return {
    matched: true,
    roomId: room,
    canonicalUrl: `https://www.huya.com/${room}`,
    label: HUYA_PLATFORM_LABEL,
  }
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
  if (/^[1-9]\d{0,19}$/.test(trimmed) || HUYA_ROOM_RE.test(trimmed)) return trimmed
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

function huyaMediaHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'huya.com'
    || host.endsWith('.huya.com')
    || host.endsWith('.msstatic.com')
}

/** Validate and normalize a Huya CDN image URL (`*.msstatic.com`, `*.huya.com`). */
export function sanitizeHuyaImageUrl(raw: unknown): string | null {
  const text = cleanText(raw, 2048)
  if (!text) return null
  try {
    const url = new URL(text.startsWith('//') ? `https:${text}` : text)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    if (!huyaMediaHostAllowed(url.hostname)) return null
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

function ipv4FromWords(high: number, low: number): string {
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`
}

function ipv6Words(address: string): number[] | undefined {
  let value = address
  if (value.includes('.')) {
    const colon = value.lastIndexOf(':')
    if (colon === -1) return undefined
    const bytes = value.slice(colon + 1).split('.').map(Number)
    if (bytes.length !== 4 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) return undefined
    value = value.slice(0, colon + 1) + ((bytes[0]! << 8) | bytes[1]!).toString(16) + ':' + ((bytes[2]! << 8) | bytes[3]!).toString(16)
  }
  const halves = value.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  if (halves.length === 2 && left.length + right.length > 7) return undefined
  const parts = halves.length === 2 ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/i.test(part))) return undefined
  return parts.map(part => Number.parseInt(part, 16))
}

function isFakeIpv6Words(words: readonly number[]): boolean {
  return (words[0] === 0xfc00 && (words[1]! & 0xc000) === 0)
    || (words[0] === 0xfdfe && words[1] === 0xdcba && words[2] === 0x9876)
}

function isFakeIpv6Address(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  return Boolean(words && isFakeIpv6Words(words))
}

export function localMediaAddress(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254)
      || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168)
      || (a === 100 && b! >= 64 && b! <= 127)
  }
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  if (!words) return true
  const [first] = words
  if (words.slice(0, 5).every(word => word === 0) && (words[5] === 0xffff || words[5] === 0)) {
    if (words[5] === 0 && words[6] === 0 && words[7]! <= 1) return true
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0)) {
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  if (words[0] === 0x64 && words[1] === 0xff9b && words[2] === 0x0001) return true
  if (first === 0x2002) return localMediaAddress(ipv4FromWords(words[1]!, words[2]!))
  if (first === 0x2001 && words[1] === 0x0000) return true
  if (isFakeIpv6Words(words)) return false
  return (first! & 0xfe00) === 0xfc00 || (first! & 0xffc0) === 0xfe80
    || (first! & 0xffc0) === 0xfec0 || (first! & 0xff00) === 0xff00
}

export function localMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) return localMediaAddress(host) || isFakeIpv6Address(host)
  return !host.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|home|lan|home\.arpa)$/.test(host)
}

export type ErrorDetailValue = string | number | boolean | null | ErrorDetailValue[] | { [key: string]: ErrorDetailValue }
export type ErrorDetails = { [key: string]: ErrorDetailValue }

const SECRET_KEY_RE = /(?:auth|cookie|password|passwd|secret|token|api.?key|csrf|credential|session|signature|ticket|private.?key|^sign$|^sid$|^udb_(?:biztoken|uid)$|^access.?key$)/i
const OMIT_KEY_RE = /^(?:request|response|config|options|headers|socket|connection|agent|dispatcher|env|environment|process)$/i

function redactText(value: string): string {
  return value
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"'`]+/gi, (raw) => {
      try {
        const url = new URL(raw)
        if (url.username || url.password) { url.username = ''; url.password = '' }
        for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
        if (url.hash) url.hash = '[redacted]'
        return url.href
      } catch {
        return '[invalid URL]'
      }
    })
    .replace(/\b(Bearer|Basic|OAuth)\s+[A-Za-z0-9+/_=.-]+/gi, '$1 [redacted]')
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*[:=]\s*[^\r\n]*/gi, match => match.slice(0, match.search(/[:=]/) + 1) + ' [redacted]')
    .replace(/(["']?(?:[\w-]{0,128}(?:cookie|auth|session|token|password|passwd|secret|ticket|credential|api[_-]?key|csrf|signature|private[_-]?key)[\w-]{0,128}|udb_(?:biztoken|uid)|wsSecret)["']?\s*[:=]\s*)(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi, '$1[redacted]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
}

/** Redact and bound diagnostic objects so credentials/tokens never cross worker boundaries. */
export function diagnosticDetails(value: unknown): ErrorDetails {
  const seen = new WeakSet<object>()
  let nodes = 0
  const visit = (raw: unknown, depth: number): ErrorDetailValue => {
    if (++nodes > 128) return '[truncated]'
    if (raw === null || raw === undefined) return null
    if (typeof raw === 'string') return redactText(raw.slice(0, 1024))
    if (typeof raw === 'boolean') return raw
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : String(raw)
    if (typeof raw === 'bigint') return String(raw)
    if (typeof raw !== 'object') return '[unavailable]'
    if (utilTypes.isProxy(raw)) return '[proxy omitted]'
    if (seen.has(raw)) return '[circular]'
    if (depth >= 5) return '[truncated]'
    seen.add(raw)
    try {
      const descriptors = Object.getOwnPropertyDescriptors(raw)
      if (Array.isArray(raw)) {
        const len = Math.min(Number(descriptors.length?.value) || 0, 16)
        const out: ErrorDetailValue[] = []
        for (let i = 0; i < len; i++) {
          const field = descriptors[String(i)]
          out.push(field && 'value' in field ? visit(field.value, depth + 1) : '[accessor omitted]')
        }
        return out
      }
      const out: ErrorDetails = {}
      if (raw instanceof Error) {
        out.name = raw instanceof TypeError ? 'TypeError' : raw instanceof RangeError ? 'RangeError' : raw instanceof SyntaxError ? 'SyntaxError' : 'Error'
      }
      for (const [key, field] of Object.entries(descriptors).slice(0, 32)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) continue
        if (SECRET_KEY_RE.test(key)) { out[key] = '[redacted]'; continue }
        if (OMIT_KEY_RE.test(key)) { out[key] = '[omitted]'; continue }
        out[key] = 'value' in field ? visit(field.value, depth + 1) : '[accessor omitted]'
      }
      return out
    } catch {
      return '[unavailable]'
    }
  }
  const res = visit(value, 0)
  return res && typeof res === 'object' && !Array.isArray(res) ? res : { message: res ?? '未提供原始错误信息' }
}

export function sanitizeDiagnosticDetail(error: unknown): { readonly message: string; readonly code?: string } {
  const rawMessage = error instanceof Error ? error.message : String(error ?? '未知错误')
  const sanitized = redactText(rawMessage).replace(/\s+/g, ' ').trim().slice(0, 240)
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  return {
    message: sanitized || '请求失败',
    ...(code ? { code } : {}),
  }
}

export function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return null
}

/** Abortable promise helper matching core's actionHttp semantics. */
export async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    throw (signal.reason instanceof Error || signal.reason instanceof DOMException
      ? signal.reason
      : new DOMException('Aborted', 'AbortError'))
  }
  let onAbort = () => {}
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(
          signal.reason instanceof Error || signal.reason instanceof DOMException
            ? signal.reason
            : new DOMException('Aborted', 'AbortError'),
        )
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }),
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
