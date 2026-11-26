import { cookieDomainAllowed, hasAuthenticationCookies, type BrowserCookie, type LoginPlatform } from './cookies'
import { BrowserImportError } from './browserImportError'

export type ManualCookieFormat = 'header' | 'json' | 'netscape'

export interface ManualCookieParseResult {
  format: ManualCookieFormat
  cookies: BrowserCookie[]
  skipped: number
}

/** Maximum accepted payload size for manual paste or file import (1 MiB UTF-8). */
export const MAX_MANUAL_COOKIE_BYTES = 1024 * 1024
const MAX_MANUAL_COOKIE_COUNT = 5000
const MAX_MANUAL_COOKIE_RECORDS = 20000
const MAX_COOKIE_NAME_LENGTH = 256
const MAX_COOKIE_VALUE_LENGTH = 32_768
const MAX_COOKIE_PATH_LENGTH = 4096
/** Year 9999-12-31T23:59:59Z; keeps serialized Netscape expiry strictly digits and safe integer. */
const MAX_EXPIRY_SECONDS = 253_402_300_799

const COOKIE_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const DANGEROUS_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const FIELD_CONTROL_RE = /[\x00-\x1f\x7f]/
const PATH_FORBIDDEN_RE = /[\x00-\x20\x7f]/
const NON_PRINTABLE_ASCII_RE = /[^\x21-\x7e]/

const DEFAULT_PLATFORM_DOMAIN: Record<LoginPlatform, string> = {
  douyu: '.douyu.com',
  bilibili: '.bilibili.com',
  huya: '.huya.com',
  douyin: '.douyin.com',
  youtube: '.youtube.com',
  twitch: '.twitch.tv',
}

function invalidFormat(): BrowserImportError {
  return new BrowserImportError('manual-cookie-invalid-format')
}

function eraseCookies(cookies: BrowserCookie[]): void {
  for (const cookie of cookies) cookie.value = ''
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizePath(raw: unknown): string {
  if (raw === undefined || raw === null) return '/'
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > MAX_COOKIE_PATH_LENGTH || PATH_FORBIDDEN_RE.test(raw)) {
    throw invalidFormat()
  }
  return raw
}

function normalizeBoolean(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== 'boolean') throw invalidFormat()
  return raw
}

function normalizeSameSite(raw: unknown): BrowserCookie['sameSite'] {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw invalidFormat()
  const lower = raw.trim().toLowerCase()
  if (lower === 'no_restriction' || lower === 'none') return 'no_restriction'
  if (lower === 'lax') return 'lax'
  if (lower === 'strict') return 'strict'
  if (lower === 'unspecified') return 'unspecified'
  return undefined
}

function detectFormat(text: string): ManualCookieFormat {
  const trimmed = text.trim()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return 'json'
  if (!/^cookie[ \t]*:/i.test(trimmed)
    && (/^#\s*(?:Netscape\s+)?HTTP\s+Cookie\s+File(?:\r?\n|$)/i.test(text)
      || /^#HttpOnly_/m.test(text)
      || /\t(?:TRUE|FALSE)\t/i.test(text))) {
    return 'netscape'
  }
  return 'header'
}

interface ParsedBatch {
  cookies: BrowserCookie[]
  expiredCandidates: BrowserCookie[]
  skipped: number
}

function parseHeader(trimmed: string, platform: LoginPlatform): ParsedBatch {
  if (/[\r\n]/.test(trimmed)) throw invalidFormat()
  const body = trimmed.replace(/^cookie[ \t]*:[ \t]*/i, '')
  if (!body) throw invalidFormat()

  const cookies: BrowserCookie[] = []
  const seenNames = new Set<string>()
  const domain = DEFAULT_PLATFORM_DOMAIN[platform]
  let parsedPairs = 0
  let skipped = 0

  try {
    for (const rawPart of body.split(';')) {
      const part = rawPart.trim()
      if (!part) continue
      const eq = part.indexOf('=')
      if (eq <= 0) throw invalidFormat()
      const name = part.slice(0, eq).trim()
      const value = part.slice(eq + 1).trim()
      if (!name || name.length > MAX_COOKIE_NAME_LENGTH || !COOKIE_NAME_RE.test(name)) throw invalidFormat()
      if (FIELD_CONTROL_RE.test(value)) throw invalidFormat()
      parsedPairs++
      if (value.length > MAX_COOKIE_VALUE_LENGTH || NON_PRINTABLE_ASCII_RE.test(value)) {
        skipped++
        continue
      }
      // RFC 6265 orders more-specific path/domain cookies earlier in the Cookie header; keep first occurrence.
      if (seenNames.has(name)) {
        skipped++
        continue
      }
      seenNames.add(name)
      if (cookies.length >= MAX_MANUAL_COOKIE_COUNT) throw new BrowserImportError('manual-cookie-too-large')
      cookies.push({
        domain,
        path: '/',
        hostOnly: false,
        secure: true,
        httpOnly: false,
        session: true,
        name,
        value,
      })
    }
    if (parsedPairs === 0) throw invalidFormat()
    return { cookies, expiredCandidates: [], skipped }
  } catch (error) {
    eraseCookies(cookies)
    throw error
  }
}

function parseJson(trimmed: string, platform: LoginPlatform, now: number): ParsedBatch {
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { throw invalidFormat() }
  let entries: unknown[]
  if (Array.isArray(parsed)) entries = parsed
  else if (isPlainObject(parsed) && Array.isArray(parsed.cookies)) entries = parsed.cookies
  else throw invalidFormat()

  if (entries.length > MAX_MANUAL_COOKIE_RECORDS) throw new BrowserImportError('manual-cookie-too-large')

  const cookiesByKey = new Map<string, BrowserCookie>()
  const expiredCandidates: BrowserCookie[] = []
  let skipped = 0

  try {
    for (const entry of entries) {
      if (!isPlainObject(entry)) throw invalidFormat()
      const rawDomain = entry.domain
      if (typeof rawDomain !== 'string' || !rawDomain) throw invalidFormat()
      // Multi-site exports often contain quirky third-party cookies; skip unrelated domains before strict field checks.
      if (!cookieDomainAllowed(rawDomain, platform)) {
        skipped++
        continue
      }

      const name = entry.name
      const value = entry.value
      if (typeof name !== 'string' || !name || name.length > MAX_COOKIE_NAME_LENGTH || !COOKIE_NAME_RE.test(name)) throw invalidFormat()
      if (typeof value !== 'string' || FIELD_CONTROL_RE.test(value) || value.includes(';')) throw invalidFormat()

      const cookiePath = normalizePath(entry.path)
      const hasHostOnly = entry.hostOnly !== undefined && entry.hostOnly !== null
      const hostOnly = hasHostOnly ? normalizeBoolean(entry.hostOnly, false) : !rawDomain.startsWith('.')
      const secure = normalizeBoolean(entry.secure, false)
      const httpOnly = normalizeBoolean(entry.httpOnly, false)
      const hasExplicitSession = entry.session !== undefined && entry.session !== null
      const explicitSession = hasExplicitSession ? normalizeBoolean(entry.session, false) : undefined
      const sameSite = normalizeSameSite(entry.sameSite)

      const hasExpirationDate = Object.hasOwn(entry, 'expirationDate')
      const rawExpiry = hasExpirationDate ? entry.expirationDate : entry.expires
      if (rawExpiry !== undefined && rawExpiry !== null && (typeof rawExpiry !== 'number' || !Number.isFinite(rawExpiry))) {
        throw invalidFormat()
      }

      let session = false
      let expirationDate: number | undefined
      let expired = false
      if (explicitSession === true) {
        session = true
      } else if (rawExpiry === undefined || rawExpiry === null || rawExpiry === 0) {
        session = true
      } else if (!hasExpirationDate && rawExpiry === -1 && explicitSession !== false) {
        // Playwright / CDP exports represent session cookies with `expires: -1`.
        session = true
      } else if (rawExpiry < 0) {
        expired = true
      } else {
        const floored = Math.floor(rawExpiry)
        if (!Number.isSafeInteger(floored) || floored > MAX_EXPIRY_SECONDS) throw invalidFormat()
        if (floored <= now) expired = true
        else expirationDate = floored
      }

      if (value.length > MAX_COOKIE_VALUE_LENGTH || NON_PRINTABLE_ASCII_RE.test(value)) {
        skipped++
        continue
      }

      const normalizedHost = rawDomain.replace(/^\./, '').toLowerCase()
      const domain = hostOnly ? normalizedHost : `.${normalizedHost}`
      const dedupeKey = `${normalizedHost}\t${hostOnly ? 1 : 0}\t${cookiePath}\t${name}`
      if (expired) {
        skipped++
        expiredCandidates.push({
          domain,
          path: cookiePath,
          hostOnly,
          secure,
          httpOnly,
          session: true,
          name,
          value,
        })
        continue
      }
      const nextCookie: BrowserCookie = {
        domain,
        path: cookiePath,
        hostOnly,
        secure,
        httpOnly,
        session,
        ...(expirationDate !== undefined ? { expirationDate } : {}),
        ...(sameSite !== undefined ? { sameSite } : {}),
        name,
        value,
      }
      const existing = cookiesByKey.get(dedupeKey)
      if (existing) {
        // For JSON exports, later entries supersede earlier duplicates, matching cookie jar semantics.
        existing.value = ''
        skipped++
        cookiesByKey.set(dedupeKey, nextCookie)
        continue
      }
      if (cookiesByKey.size >= MAX_MANUAL_COOKIE_COUNT) {
        nextCookie.value = ''
        throw new BrowserImportError('manual-cookie-too-large')
      }
      cookiesByKey.set(dedupeKey, nextCookie)
    }
    return { cookies: [...cookiesByKey.values()], expiredCandidates, skipped }
  } catch (error) {
    eraseCookies([...cookiesByKey.values()])
    eraseCookies(expiredCandidates)
    throw error
  }
}

function parseNetscape(text: string, platform: LoginPlatform, now: number): ParsedBatch {
  const hasHeader = /^#\s*(?:Netscape\s+)?HTTP\s+Cookie\s+File(?:\r?\n|$)/i.test(text)
  const cookiesByKey = new Map<string, BrowserCookie>()
  const expiredCandidates: BrowserCookie[] = []
  let validRecordCount = 0
  let skipped = 0

  try {
    for (const rawLine of text.split(/\r?\n/)) {
      const httpOnly = rawLine.startsWith('#HttpOnly_')
      const line = httpOnly ? rawLine.slice(10) : rawLine
      if (!httpOnly && (!line.trim() || line.startsWith('#'))) continue

      const fields = line.split('\t')
      if (fields.length !== 7) throw invalidFormat()
      const [rawDomain, rawSubdomains, cookiePath, rawSecure, rawExpiry, name, value] = fields as [
        string, string, string, string, string, string, string,
      ]
      if (!rawDomain) throw invalidFormat()

      validRecordCount++
      if (validRecordCount > MAX_MANUAL_COOKIE_RECORDS) throw new BrowserImportError('manual-cookie-too-large')

      // Skip unrelated domains before strict field checks so third-party cookies never abort multi-site exports.
      if (!cookieDomainAllowed(rawDomain, platform)) {
        skipped++
        continue
      }
      if (!/^(?:TRUE|FALSE)$/i.test(rawSubdomains) || !/^(?:TRUE|FALSE)$/i.test(rawSecure)) throw invalidFormat()
      if (!cookiePath.startsWith('/') || cookiePath.length > MAX_COOKIE_PATH_LENGTH || PATH_FORBIDDEN_RE.test(cookiePath)) {
        throw invalidFormat()
      }
      if (rawExpiry !== '' && !/^\d+(?:\.\d+)?$/.test(rawExpiry)) throw invalidFormat()
      const expires = rawExpiry === '' ? 0 : Math.floor(Number(rawExpiry))
      if (!Number.isSafeInteger(expires) || expires < 0 || expires > MAX_EXPIRY_SECONDS) throw invalidFormat()
      if (!name || name.length > MAX_COOKIE_NAME_LENGTH || !COOKIE_NAME_RE.test(name)) throw invalidFormat()
      if (FIELD_CONTROL_RE.test(value) || value.includes(';')) throw invalidFormat()
      if (value.length > MAX_COOKIE_VALUE_LENGTH || NON_PRINTABLE_ASCII_RE.test(value)) {
        skipped++
        continue
      }

      const subdomains = rawSubdomains.toUpperCase() === 'TRUE'
      const hostOnly = !subdomains
      const normalizedHost = rawDomain.replace(/^\./, '').toLowerCase()
      const domain = hostOnly ? normalizedHost : `.${normalizedHost}`
      const secure = rawSecure.toUpperCase() === 'TRUE'
      const dedupeKey = `${normalizedHost}\t${hostOnly ? 1 : 0}\t${cookiePath}\t${name}`

      if (expires > 0 && expires <= now) {
        skipped++
        expiredCandidates.push({
          domain,
          path: cookiePath,
          hostOnly,
          secure,
          httpOnly,
          session: true,
          name,
          value,
        })
        continue
      }
      const nextCookie: BrowserCookie = {
        domain,
        path: cookiePath,
        hostOnly,
        secure,
        httpOnly,
        session: expires === 0,
        ...(expires > 0 ? { expirationDate: expires } : {}),
        name,
        value,
      }
      const existing = cookiesByKey.get(dedupeKey)
      if (existing) {
        // For Netscape exports, later entries supersede earlier duplicates, matching cookie jar semantics.
        existing.value = ''
        skipped++
        cookiesByKey.set(dedupeKey, nextCookie)
        continue
      }
      if (cookiesByKey.size >= MAX_MANUAL_COOKIE_COUNT) {
        nextCookie.value = ''
        throw new BrowserImportError('manual-cookie-too-large')
      }
      cookiesByKey.set(dedupeKey, nextCookie)
    }
    if (!hasHeader && validRecordCount === 0) throw invalidFormat()
    return { cookies: [...cookiesByKey.values()], expiredCandidates, skipped }
  } catch (error) {
    eraseCookies([...cookiesByKey.values()])
    eraseCookies(expiredCandidates)
    throw error
  }
}

/**
 * Parse user-supplied Cookie text in HTTP header, browser-extension JSON, or Netscape cookies.txt format.
 * Only normalized cookies that satisfy `CookieStore.write()` persistence validation are returned.
 */
export function parseManualCookies(rawText: string, platform: LoginPlatform, now = Date.now() / 1000): ManualCookieParseResult {
  if (typeof rawText !== 'string') throw invalidFormat()
  if (Buffer.byteLength(rawText, 'utf8') > MAX_MANUAL_COOKIE_BYTES) {
    throw new BrowserImportError('manual-cookie-too-large')
  }
  const withoutBom = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText
  if (DANGEROUS_CONTROL_RE.test(withoutBom)) throw invalidFormat()
  const trimmed = withoutBom.trim()
  if (!trimmed) throw invalidFormat()

  const format = detectFormat(withoutBom)
  const batch = format === 'json'
    ? parseJson(trimmed, platform, now)
    : format === 'netscape'
      ? parseNetscape(withoutBom, platform, now)
      : parseHeader(trimmed, platform)

  try {
    if (!hasAuthenticationCookies(batch.cookies, platform, now)) {
      const expiredAuth = batch.expiredCandidates.length > 0
        && hasAuthenticationCookies([...batch.cookies, ...batch.expiredCandidates], platform, 0)
      eraseCookies(batch.cookies)
      throw new BrowserImportError(expiredAuth ? 'manual-cookie-expired' : 'manual-cookie-missing-auth')
    }
    return { format, cookies: batch.cookies, skipped: batch.skipped }
  } finally {
    eraseCookies(batch.expiredCandidates)
  }
}
