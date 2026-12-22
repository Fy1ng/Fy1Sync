/**
 * Shared constants, bounded validation, and redaction helpers for the standalone Douyin plugin.
 * Strictly self-contained — never imports from Fy1Sync core runtime directories (`electron/`, `server/`, `src/`).
 */

import { isIP } from 'node:net'
import { types as utilTypes } from 'node:util'
import type { PluginNetResponse, PluginPlatformCapability } from '../../../../packages/plugin-sdk'

export const DOUYIN_PLATFORM_ID = 'douyin' as const
export const DOUYIN_PLATFORM_LABEL = '抖音' as const
export const DOUYIN_ORIGIN = 'https://live.douyin.com' as const
export const DOUYIN_REFERER = 'https://live.douyin.com/' as const
export const DOUYIN_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const DOUYIN_FOLLOWING_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
export const DOUYIN_METADATA_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/144.0.0.0 Safari/537.36'

export const DOUYIN_DOMAINS = ['live.douyin.com', 'v.douyin.com', '*.douyin.com'] as const
export const DOUYIN_MEDIA_HOSTS = ['*.douyinpic.com', '*.douyincdn.com', '*.byteimg.com', '*.bytecdn.cn'] as const
export const DOUYIN_SOCKET_HOSTS = [
  'webcast5-ws-web-lf.douyin.com',
  'webcast5-ws-web-hl.douyin.com',
  'webcast5-ws-web-lq.douyin.com',
  '*.douyin.com',
] as const
export const DOUYIN_CAPABILITIES: readonly PluginPlatformCapability[] = [
  'stream',
  'danmaku',
  'danmaku-send',
  'room-metadata',
  'following',
  'room-features',
] as const

export const DOUYIN_ANONYMOUS_SESSION_URL = 'https://ttwid.bytedance.com/ttwid/union/register/' as const
export const DOUYIN_WEB_ENTER_URL = 'https://live.douyin.com/webcast/room/web/enter/' as const
export const DOUYIN_FOLLOW_LIVE_URL =
  'https://live.douyin.com/webcast/web/feed/follow/?aid=6383&app_name=douyin_web&device_platform=web&channel=channel_pc_web&request_tag_from=web&scene=aweme_pc_follow_top' as const

export const MAX_DOUYIN_RESPONSE_BYTES = 2 * 1_048_576
export const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

export type JsonRecord = Record<string, unknown>

export function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {}
}

export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function cleanText(value: unknown, max = 500): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max)
}

export function isValidUint64Id(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= MAX_UINT64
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
    const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}+08:00` : value
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return null
    time = Date.parse(normalized)
  } else {
    const numeric = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
    time = numeric < 100_000_000_000 ? numeric * 1000 : numeric
  }
  return Number.isSafeInteger(time) && time >= 946_684_800_000 && time <= now ? time : null
}

export function hostAllowed(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  for (const pattern of allowlist) {
    const clean = pattern.toLowerCase().trim()
    if (!clean) continue
    if (clean === '*') return true
    if (clean.startsWith('*.')) {
      const suffix = clean.slice(1)
      if (host.endsWith(suffix) && host.length > suffix.length) return true
    } else if (host === clean) {
      return true
    }
  }
  return false
}

export function sanitizeDouyinImageUrl(raw: unknown): string | null {
  const value = cleanText(raw, 2048)
  if (!value) return null
  const allowedHosts = ['live.douyin.com', 'v.douyin.com', 'webcast.amemv.com', ...DOUYIN_MEDIA_HOSTS]
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    if (!hostAllowed(url.hostname, allowedHosts)) return null
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

const UNSAFE_NAME_RE =
  /:\/\/|\/\/[^\s]|\\|(?:^|[\s?&;])(?:token|sig|wsSecret|cookie|authorization)\s*[:=]|(?:^|\s)bearer\s+[A-Za-z0-9._~+/-]{8,}/i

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

export function extractSetCookies(response: Pick<PluginNetResponse, 'setCookies' | 'headers'>): string[] {
  if (Array.isArray(response.setCookies) && response.setCookies.length > 0) {
    return [...response.setCookies]
  }
  const header = readHeaderCaseInsensitive(response.headers, 'set-cookie')
  if (!header) return []
  return header.split('\n').map(item => item.trim()).filter(Boolean)
}

export function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | null {
  if (!headers) return null
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return null
}

/** Local/private network detection mirroring Fy1Sync's mediaAccess guard. */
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
    value = `${value.slice(0, colon + 1)}${((bytes[0]! << 8) | bytes[1]!).toString(16)}:${((bytes[2]! << 8) | bytes[3]!).toString(16)}`
  }
  const halves = value.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  if (halves.length === 2 && left.length + right.length > 7) return undefined
  const parts = halves.length === 2
    ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
    : left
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

/** Redacted, bounded diagnostic details safe for IPC transport (never leaks cookies, tokens, or keys). */
export type ErrorDetailValue =
  | string
  | number
  | boolean
  | null
  | ErrorDetailValue[]
  | { [key: string]: ErrorDetailValue }
export type ErrorDetails = { [key: string]: ErrorDetailValue }

const DETAIL_LIMITS = { depth: 5, keys: 32, items: 16, string: 4096, total: 16384 } as const
const SECRET_KEY_RE =
  /(?:auth|cookie|password|passwd|secret|token|api.?key|csrf|credential|session|signature|ticket|private.?key|^sign$|^sid$|^sid_tt$|^odin_tt$|^uid_tt(?:_ss)?$|^sessionid(?:_ss)?$|^ttwid$|^passport_csrf_token$|^bd_ticket_guard_server_data$|^ec_privatekey$|^access.?key$|^a_bogus$)/i
const OMIT_KEY_RE = /^(?:request|response|config|options|headers|socket|connection|agent|dispatcher|env|environment|process)$/i
const REDACTED = '[redacted]'

export function redactErrorText(value: string): string {
  return value
    .replace(/\b(?:https?|wss?|socks(?:4a?|5h?)?):\/\/[^\s<>"'`]+/gi, (raw) => {
      try {
        const url = new URL(raw)
        if (url.username || url.password) {
          url.username = ''
          url.password = ''
        }
        for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, REDACTED)
        if (url.hash) url.hash = REDACTED
        return url.href
      } catch {
        return '[invalid URL]'
      }
    })
    .replace(/\b(Bearer|Basic|OAuth)\s+[A-Za-z0-9+/_=.-]+/gi, `$1 ${REDACTED}`)
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*[:=]\s*[^\r\n]*/gi, (match) => (
      `${match.slice(0, match.search(/[:=]/) + 1)} ${REDACTED}`
    ))
    .replace(
      /(["']?(?:[\w-]{0,128}(?:cookie|auth|session|token|password|passwd|secret|ticket|credential|api[_-]?key|csrf|signature|private[_-]?key)[\w-]{0,128}|SID|sid_tt|odin_tt|uid_tt(?:_ss)?|sessionid(?:_ss)?|ttwid|passport_csrf_token|bd_ticket_guard_server_data|ec_privateKey|a_bogus|sign)["']?\s*[:=]\s*)(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi,
      `$1${REDACTED}`,
    )
    .replace(/Unexpected token[^\r\n]* is not valid JSON/g, 'Unexpected token [input omitted] is not valid JSON')
    .replace(/\b[A-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/\s"'`<>|*?]+/gi, '[user]')
    .replace(/\/(?:home|Users)\/[^/\s"'`<>|*?]+/g, '[user]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
}

export function diagnosticDetails(value: unknown): ErrorDetails {
  const seen = new WeakSet<object>()
  let remaining = DETAIL_LIMITS.total as number
  let nodes = 0
  const text = (input: string): string => {
    const clean = redactErrorText(input.slice(0, DETAIL_LIMITS.string * 2))
    const length = Math.min(DETAIL_LIMITS.string, Math.max(0, remaining))
    remaining -= Math.min(clean.length, length)
    return clean.length > length ? `${clean.slice(0, Math.max(0, length - 14))} [truncated]` : clean
  }
  const visit = (raw: unknown, depth: number): ErrorDetailValue => {
    if (++nodes > 256) return '[truncated]'
    if (raw === null || raw === undefined) return null
    if (typeof raw === 'string') return text(raw)
    if (typeof raw === 'boolean') return raw
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : String(raw)
    if (typeof raw === 'bigint') return text(String(raw))
    if (typeof raw !== 'object') return '[unavailable]'
    if (utilTypes.isProxy(raw)) return '[proxy omitted]'
    if (seen.has(raw)) return '[circular]'
    if (depth >= DETAIL_LIMITS.depth || remaining <= 0) return '[truncated]'
    seen.add(raw)
    try {
      const descriptors = Object.getOwnPropertyDescriptors(raw)
      if (Array.isArray(raw)) {
        const result: ErrorDetailValue[] = []
        const length = typeof descriptors.length?.value === 'number' ? descriptors.length.value : 0
        for (let index = 0; index < Math.min(length, DETAIL_LIMITS.items); index++) {
          if (nodes >= 256 || remaining <= 0) {
            result.push('[truncated]')
            break
          }
          const field = descriptors[String(index)]
          result.push(field && 'value' in field ? visit(field.value, depth + 1) : '[accessor omitted]')
        }
        if (length > DETAIL_LIMITS.items) result.push('[truncated]')
        return result
      }
      const result: ErrorDetails = Object.create(null) as ErrorDetails
      if (raw instanceof Error) {
        result.name = text(
          typeof descriptors.name?.value === 'string'
            ? descriptors.name.value
            : raw instanceof TypeError
              ? 'TypeError'
              : raw instanceof RangeError
                ? 'RangeError'
                : raw instanceof SyntaxError
                  ? 'SyntaxError'
                  : 'Error',
        )
      }
      if (typeof DOMException !== 'undefined' && raw instanceof DOMException) {
        result.name = text(String(Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get?.call(raw) ?? 'DOMException'))
        result.message = text(String(Object.getOwnPropertyDescriptor(DOMException.prototype, 'message')?.get?.call(raw) ?? ''))
      }
      const entries = Object.entries(descriptors).filter(([key]) => !['__proto__', 'constructor', 'prototype'].includes(key))
      for (const [key, field] of entries.slice(0, DETAIL_LIMITS.keys)) {
        if (nodes >= 256 || remaining <= 0) {
          result.truncated = true
          break
        }
        if (SECRET_KEY_RE.test(key)) {
          result[text(key)] = REDACTED
          continue
        }
        if (OMIT_KEY_RE.test(key)) {
          result[text(key)] = '[omitted]'
          continue
        }
        result[text(key)] = 'value' in field ? visit(field.value, depth + 1) : '[accessor omitted]'
      }
      if (entries.length > DETAIL_LIMITS.keys) result.truncated = true
      return result
    } catch {
      return '[unavailable]'
    }
  }
  const result = visit(value, 0)
  return result && typeof result === 'object' && !Array.isArray(result) ? result : { message: result ?? '未提供原始错误信息' }
}

const HTTP_ERROR_FIELDS = [
  'code', 'message', 'msg', 'info', 'type', 'status', 'status_code', 'status_msg',
  'err_code', 'error_code', 'error', 'errors', 'detail', 'retryAfter', 'retry_after',
] as const

function extractErrorFields(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value
  if (depth >= 3) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 16).map(item => extractErrorFields(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const key of HTTP_ERROR_FIELDS) {
    if (Object.hasOwn(value, key)) out[key] = extractErrorFields((value as Record<string, unknown>)[key], depth + 1)
  }
  return out
}

export function httpResponseErrorDetails(response: Pick<PluginNetResponse, 'status' | 'headers' | 'bodyText'>): ErrorDetails {
  const fields: Record<string, unknown> = { status: response.status }
  const contentType = readHeaderCaseInsensitive(response.headers, 'content-type')
  if (contentType !== null) fields.contentType = contentType
  const retryAfter = readHeaderCaseInsensitive(response.headers, 'retry-after')
  if (retryAfter !== null) fields.retryAfter = retryAfter
  const body = (response.bodyText ?? '').slice(0, 8_192)
  if (body) {
    try {
      const raw: unknown = JSON.parse(body)
      if (isRecord(raw)) {
        const diagnostic: Record<string, unknown> = {}
        for (const key of HTTP_ERROR_FIELDS) {
          if (Object.hasOwn(raw, key)) diagnostic[key] = extractErrorFields(raw[key])
        }
        if (Object.keys(diagnostic).length > 0) fields.upstream = diagnostic
      }
    } catch {
      const title = /<title\b[^>]*>\s*([^<]{1,160})\s*<\/title>/i.exec(body)?.[1]?.trim()
      if (
        title
        && /^(?:Rate Limited|Too Many Requests|Access Denied|Forbidden|Service Unavailable|Bad Gateway|Gateway Timeout|Just a moment\.\.\.)$/i.test(title)
      ) {
        fields.upstream = { title }
      }
    }
  }
  return diagnosticDetails(fields)
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Operation aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Operation aborted.', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
