import { cookieDomainAllowed, hasAuthenticationCookies, type BrowserCookie, type CookieScopeProvenance, type LoginPlatform } from './cookies'
import { BrowserImportError } from './browserImportError'

export type ManualCookieFormat = 'header' | 'json' | 'netscape'

export interface ManualCookieParseResult {
  format: ManualCookieFormat
  cookies: BrowserCookie[]
  skipped: number
  cookieScope: CookieScopeProvenance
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
/** Timestamps above 1e11 (~year 5138 in seconds, or 1973+ in milliseconds) are treated as Unix milliseconds. */
const MILLISECOND_TIMESTAMP_THRESHOLD = 1e11

const COOKIE_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const DANGEROUS_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const FIELD_CONTROL_RE = /[\x00-\x1f\x7f]/
const PATH_FORBIDDEN_RE = /[\x00-\x20\x7f]/
const NON_PRINTABLE_ASCII_RE = /[^\x21-\x7e]/
const ISO_OR_HTTP_DATE_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)?|[A-Za-z]{3},\s+\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC|[+-]\d{4}))$/i

const DEFAULT_PLATFORM_DOMAIN: Record<LoginPlatform, string> = {
  douyu: '.douyu.com',
  bilibili: '.bilibili.com',
  huya: '.huya.com',
  douyin: '.douyin.com',
  youtube: '.youtube.com',
  twitch: '.twitch.tv',
}

const HEADER_HTTP_ONLY_COOKIES: Record<LoginPlatform, ReadonlySet<string>> = {
  douyu: new Set(['acf_auth', 'acf_auth_wl', 'acf_dmjwt_token']),
  bilibili: new Set(['SESSDATA']),
  huya: new Set(['udb_biztoken']),
  douyin: new Set(['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard']),
  youtube: new Set([
    'LOGIN_INFO', 'SID', 'HSID', 'SSID', 'SIDCC',
    '__Secure-1PSID', '__Secure-3PSID',
    '__Secure-1PSIDTS', '__Secure-3PSIDTS',
    '__Secure-1PSIDCC', '__Secure-3PSIDCC',
  ]),
  twitch: new Set(['auth-token']),
}

const YOUTUBE_GOOGLE_MIRROR_COOKIES = new Set([
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  'SIDCC',
  'NID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
])

function invalidFormat(): BrowserImportError {
  return new BrowserImportError('manual-cookie-invalid-format')
}

function eraseCookies(cookies: BrowserCookie[]): void {
  for (const cookie of cookies) cookie.value = ''
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPlatformRootDomain(normalizedHost: string, platform: LoginPlatform): boolean {
  if (platform === 'youtube' && normalizedHost === 'google.com') return true
  const base = platform === 'twitch' ? 'twitch.tv' : `${platform}.com`
  return normalizedHost === base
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
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) throw invalidFormat()
    if (raw === 0) return 'no_restriction'
    if (raw === 1) return 'lax'
    if (raw === 2) return 'strict'
    return undefined
  }
  if (typeof raw !== 'string') throw invalidFormat()
  const lower = raw.trim().toLowerCase()
  if (lower === 'no_restriction' || lower === 'none' || lower === '0') return 'no_restriction'
  if (lower === 'lax' || lower === '1') return 'lax'
  if (lower === 'strict' || lower === '2') return 'strict'
  if (lower === 'unspecified') return 'unspecified'
  return undefined
}

function parseJsonExpiryValue(
  rawExpiry: unknown,
  hasExpirationDate: boolean,
  explicitSession: boolean | undefined,
  now: number,
): { session: boolean; expired: boolean; expirationDate?: number } {
  if (explicitSession === true || rawExpiry === undefined || rawExpiry === null) {
    return { session: true, expired: false }
  }
  let numeric: number
  if (typeof rawExpiry === 'number') {
    if (!Number.isFinite(rawExpiry)) throw invalidFormat()
    numeric = rawExpiry
  } else if (typeof rawExpiry === 'string') {
    const text = rawExpiry.trim()
    if (!text || text.toLowerCase() === 'session') return { session: true, expired: false }
    if (/^-?\d+(?:\.\d+)?$/.test(text)) {
      numeric = Number(text)
      if (!Number.isFinite(numeric)) throw invalidFormat()
    } else if (ISO_OR_HTTP_DATE_RE.test(text)) {
      const parsedMs = Date.parse(text)
      if (!Number.isFinite(parsedMs)) throw invalidFormat()
      numeric = parsedMs / 1000
    } else {
      throw invalidFormat()
    }
  } else {
    throw invalidFormat()
  }

  if (numeric === 0) return { session: true, expired: false }
  if (!hasExpirationDate && numeric === -1 && explicitSession !== false) {
    // Playwright / CDP exports represent session cookies with `expires: -1`.
    return { session: true, expired: false }
  }
  if (numeric < 0) return { session: false, expired: true }

  const seconds = numeric > MILLISECOND_TIMESTAMP_THRESHOLD ? numeric / 1000 : numeric
  const floored = Math.floor(seconds)
  if (!Number.isSafeInteger(floored) || floored > MAX_EXPIRY_SECONDS) throw invalidFormat()
  if (floored <= now) return { session: false, expired: true }
  return { session: false, expired: false, expirationDate: floored }
}

function detectFormat(text: string): ManualCookieFormat {
  const trimmed = text.trim()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return 'json'
  if (!/^(?:['"]|\$')?cookie[ \t]*:/i.test(trimmed)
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
  cookieScope: CookieScopeProvenance
}

function stripPairedQuotes(value: string): string {
  const s = value.trim()
  if (s.startsWith("$'") && s.endsWith("'") && s.length >= 3) {
    return s.slice(2, -1).trim()
  }
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
    || (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    return s.slice(1, -1).trim()
  }
  return s
}

function unwrapHeaderEnvelope(trimmed: string): string {
  let current = stripPairedQuotes(trimmed)
  if (/^cookie[ \t]*:/i.test(current)) {
    current = current.replace(/^cookie[ \t]*:[ \t]*/i, '').trim()
    current = stripPairedQuotes(current)
  }
  return current
}

function parseHeader(trimmed: string, platform: LoginPlatform): ParsedBatch {
  if (/[\r\n]/.test(trimmed)) throw invalidFormat()
  const body = unwrapHeaderEnvelope(trimmed)
  if (!body || body.startsWith("'") || body.startsWith('"') || body.endsWith("'") || body.startsWith('$')) {
    throw invalidFormat()
  }

  const cookies: BrowserCookie[] = []
  const seenNames = new Set<string>()
  const domain = DEFAULT_PLATFORM_DOMAIN[platform]
  const httpOnlySet = HEADER_HTTP_ONLY_COOKIES[platform]
  let parsedPairs = 0
  let skipped = 0

  try {
    for (const rawPart of body.split(';')) {
      const part = rawPart.trim()
      if (!part) continue
      const eq = part.indexOf('=')
      if (eq <= 0) throw invalidFormat()
      const name = part.slice(0, eq).trim()
      let value = part.slice(eq + 1).trim()
      if (
        !name
        || name.length > MAX_COOKIE_NAME_LENGTH
        || name.startsWith("'")
        || name.endsWith("'")
        || !COOKIE_NAME_RE.test(name)
      ) {
        throw invalidFormat()
      }
      if (FIELD_CONTROL_RE.test(value)) throw invalidFormat()
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1)
      }
      parsedPairs++
      if (value.length > MAX_COOKIE_VALUE_LENGTH || NON_PRINTABLE_ASCII_RE.test(value) || value.includes('"')) {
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
      const httpOnly = httpOnlySet.has(name)
      cookies.push({
        domain,
        path: '/',
        hostOnly: false,
        secure: true,
        httpOnly,
        session: true,
        name,
        value,
      })
      if (platform === 'youtube' && YOUTUBE_GOOGLE_MIRROR_COOKIES.has(name)) {
        if (cookies.length >= MAX_MANUAL_COOKIE_COUNT) throw new BrowserImportError('manual-cookie-too-large')
        cookies.push({
          domain: '.google.com',
          path: '/',
          hostOnly: false,
          secure: true,
          httpOnly,
          session: true,
          name,
          value,
        })
      }
    }
    if (parsedPairs === 0) throw invalidFormat()
    return { cookies, expiredCandidates: [], skipped, cookieScope: 'unverified' }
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

  const cookiesByKey = new Map<string, { cookie: BrowserCookie; inferredRootScope: boolean }>()
  const expiredCandidates: BrowserCookie[] = []
  let skipped = 0

  try {
    for (const entry of entries) {
      if (!isPlainObject(entry)) throw invalidFormat()
      const rawDomainField = entry.domain
      if (rawDomainField === undefined || rawDomainField === null || (typeof rawDomainField === 'string' && !rawDomainField.trim())) {
        skipped++
        continue
      }
      if (typeof rawDomainField !== 'string') throw invalidFormat()
      const rawDomain = rawDomainField.trim()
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
      const normalizedHost = rawDomain.replace(/^\./, '').toLowerCase()
      const hasHostOnly = entry.hostOnly !== undefined && entry.hostOnly !== null
      const inferredRootScope = !hasHostOnly && !rawDomain.startsWith('.') && isPlatformRootDomain(normalizedHost, platform)
      const hostOnly = hasHostOnly
        ? normalizeBoolean(entry.hostOnly, false)
        : !rawDomain.startsWith('.') && !isPlatformRootDomain(normalizedHost, platform)
      const secure = normalizeBoolean(entry.secure, false)
      const httpOnly = normalizeBoolean(entry.httpOnly, false)
      const hasExplicitSession = entry.session !== undefined && entry.session !== null
      const explicitSession = hasExplicitSession ? normalizeBoolean(entry.session, false) : undefined
      const sameSite = normalizeSameSite(entry.sameSite)

      const hasExpirationDate = Object.hasOwn(entry, 'expirationDate')
      const rawExpiry = hasExpirationDate ? entry.expirationDate : entry.expires
      const { session, expired, expirationDate } = parseJsonExpiryValue(rawExpiry, hasExpirationDate, explicitSession, now)

      if (value.length > MAX_COOKIE_VALUE_LENGTH || NON_PRINTABLE_ASCII_RE.test(value)) {
        skipped++
        continue
      }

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
        existing.cookie.value = ''
        skipped++
        cookiesByKey.set(dedupeKey, { cookie: nextCookie, inferredRootScope })
        continue
      }
      if (cookiesByKey.size >= MAX_MANUAL_COOKIE_COUNT) {
        nextCookie.value = ''
        throw new BrowserImportError('manual-cookie-too-large')
      }
      cookiesByKey.set(dedupeKey, { cookie: nextCookie, inferredRootScope })
    }
    const retained = [...cookiesByKey.values()]
    const cookieScope: CookieScopeProvenance = retained.some(item => item.inferredRootScope) ? 'unverified' : 'verified'
    return { cookies: retained.map(item => item.cookie), expiredCandidates, skipped, cookieScope }
  } catch (error) {
    eraseCookies([...cookiesByKey.values()].map(item => item.cookie))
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
      validRecordCount++
      if (validRecordCount > MAX_MANUAL_COOKIE_RECORDS) throw new BrowserImportError('manual-cookie-too-large')

      if (!rawDomain.trim()) {
        skipped++
        continue
      }

      // Skip unrelated domains before strict field checks so third-party cookies never abort multi-site exports.
      if (!cookieDomainAllowed(rawDomain.trim(), platform)) {
        skipped++
        continue
      }
      if (!/^(?:TRUE|FALSE)$/i.test(rawSubdomains) || !/^(?:TRUE|FALSE)$/i.test(rawSecure)) throw invalidFormat()
      if (!cookiePath.startsWith('/') || cookiePath.length > MAX_COOKIE_PATH_LENGTH || PATH_FORBIDDEN_RE.test(cookiePath)) {
        throw invalidFormat()
      }
      if (rawExpiry !== '' && !/^\d+(?:\.\d+)?$/.test(rawExpiry)) throw invalidFormat()
      const rawNumeric = rawExpiry === '' ? 0 : Number(rawExpiry)
      const expires = rawNumeric > MILLISECOND_TIMESTAMP_THRESHOLD ? Math.floor(rawNumeric / 1000) : Math.floor(rawNumeric)
      if (!Number.isSafeInteger(expires) || expires < 0 || expires > MAX_EXPIRY_SECONDS) throw invalidFormat()
      if (!name || name.length > MAX_COOKIE_NAME_LENGTH || !COOKIE_NAME_RE.test(name)) throw invalidFormat()
      if (FIELD_CONTROL_RE.test(value) || value.includes(';')) throw invalidFormat()
      if (value.length > MAX_COOKIE_VALUE_LENGTH || NON_PRINTABLE_ASCII_RE.test(value)) {
        skipped++
        continue
      }

      const subdomains = rawSubdomains.toUpperCase() === 'TRUE'
      const hostOnly = !subdomains
      const normalizedHost = rawDomain.trim().replace(/^\./, '').toLowerCase()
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
    return { cookies: [...cookiesByKey.values()], expiredCandidates, skipped, cookieScope: 'verified' }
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
    return { format, cookies: batch.cookies, skipped: batch.skipped, cookieScope: batch.cookieScope }
  } finally {
    eraseCookies(batch.expiredCandidates)
  }
}
