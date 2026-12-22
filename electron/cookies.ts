import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { messageCredentialStatus } from '../server/douyu/messageProtocol'
import { bilibiliCredentialStatus } from '../src/core/bilibiliMessage'
import { assertRegularPath, containedPath, LOGIN_COOKIES_DIR, MAX_COOKIE_PAYLOAD_BYTES, MAX_COOKIE_PLAINTEXT_BYTES, migrateLegacyCookieDirectory, privateDirectory, sleepSync } from './privateStorage'
import { douyinCookieFingerprint } from '../server/douyin/signingMaterial'
import type { CookiesSetDetails } from 'electron'

export interface LoginCookieSession { cookies: { set(details: CookiesSetDetails): Promise<void> } }
export type YoutubeCookieSession = LoginCookieSession

export type LoginPlatform = 'youtube' | 'twitch' | 'douyu' | 'bilibili' | 'huya' | 'douyin'
export type LoginBrowserKind = 'chrome' | 'edge' | 'firefox'
export type CookieHeaderPlatform = Exclude<LoginPlatform, 'youtube' | 'twitch'>
export type LoginSource = 'official' | 'browser-import'
export type CookieScopeProvenance = 'verified' | 'unverified'
export interface LoginResult { cookieCount: number; authKeysPresent: string[]; signingReady?: boolean; signingProblem?: string }
export interface PlatformLoginStatus extends LoginResult {
  loggedIn: boolean
  loginSource?: LoginSource
  /** True when a manual YouTube cookie import explicitly opted into background keepalive. */
  youtubeKeepalive?: boolean
  /** Douyu gateway readiness, distinct from website authentication. No values leave main. */
  canSend?: boolean
  missingCredentialFields?: string[]
  /** Douyu display name from `acf_nickname`, shown in place of the account's local label. */
  nickname?: string
  avatar?: string
  /** Earliest persistent authentication-cookie expiry, as Unix seconds. */
  expiresAt: number | null
  hasSessionCookies: boolean
}
export interface TemporaryCookieControls {
  invalidate(): void
  sync(): { hadAuth: boolean; hasAuth: boolean; stale?: boolean }
  reset?(): void
  /** Snapshot the current temporary cookie copy before an optional secondary extraction. */
  checkpoint?(): (options?: { keep?: boolean; allowAuthLoss?: boolean }) => void
  /** Gate whether an implicit LOGIN_INFO loss in the temporary file may overwrite persisted auth. */
  setAllowAuthLoss?(allowed: boolean): void
  /** Aborts when the owning account logs out, switches, or disposes while holding the cookie lock. */
  signal?: AbortSignal
}
export type YoutubeCookieRotationHook = (context: {
  cookies: readonly BrowserCookie[]
  loginSource: LoginSource
  keepalive?: boolean
  signal?: AbortSignal
}) => Promise<BrowserCookie[] | null | undefined>
export type LoginStatus = Record<LoginPlatform, PlatformLoginStatus>
export interface BrowserCookie {
  domain: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  hostOnly?: boolean
  session?: boolean
  expirationDate?: number
  sameSite?: CookiesSetDetails['sameSite']
  name: string
  value: string
}
interface StoredCookie extends BrowserCookie { subdomains: boolean; expires: number; path: string }
export interface BrowserAccountIdentity {
  username: string
  uid?: string
  avatar?: string
  nicknameVerified?: boolean
}
export interface HuyaSendCredentialSnapshot {
  checkLoginHeader: string
  sendHeader: string
  hasCheckAuth: boolean
  hasSendAuth: boolean
  scopeTrusted: boolean
  cookieUid: string | null
  /** Earliest finite expiry (ms) across selected auth cookies of both scopes, or null if pure session cookies. */
  expiresAtMs: number | null
  credentialRevision: number
  fileRevision: number
  savedIdentity?: BrowserAccountIdentity
}
export interface AttachIdentityResult {
  updated: boolean
  complete: boolean
  settled: boolean
  stale?: boolean
}
const ACCOUNT_PREFIX = '# Fy1Sync-Account\t'
const LOGIN_SOURCE_PREFIX = '# Fy1Sync-Login-Source\t'
const COOKIE_SCOPE_PREFIX = '# Fy1Sync-Cookie-Scope\t'
const YOUTUBE_KEEPALIVE_PREFIX = '# Fy1Sync-Youtube-Keepalive\t'
const HUYA_NEUTRAL_ACCOUNT_NAME = '虎牙账号'

function accountIdentity(value: unknown): BrowserAccountIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['username', 'uid', 'avatar', 'nicknameVerified'].includes(key))) throw storageFailure()
  const identity = value as BrowserAccountIdentity
  if (typeof identity.username !== 'string' || !identity.username.trim() || identity.username.length > 80
    || /[\x00-\x1f\x7f]/.test(identity.username)
    || identity.uid !== undefined && (typeof identity.uid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(identity.uid))
    || identity.avatar !== undefined && (typeof identity.avatar !== 'string' || identity.avatar.length > 96 * 1024
      || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(identity.avatar))
    || identity.nicknameVerified !== undefined && typeof identity.nicknameVerified !== 'boolean') throw storageFailure()
  return { ...identity }
}
/** A display identity that storage accepts, or undefined. A rejected one must never fail a login. */
export function validAccountIdentity(value: unknown): BrowserAccountIdentity | undefined {
  try { return value ? accountIdentity(value) : undefined } catch { return undefined }
}
function readAccountIdentity(text: string): BrowserAccountIdentity | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.startsWith('# Fy1Sync-Account'))
  if (lines.length > 1 || lines.length === 1 && !lines[0]!.startsWith(ACCOUNT_PREFIX)) throw storageFailure()
  return lines.length ? accountIdentity(JSON.parse(lines[0]!.slice(ACCOUNT_PREFIX.length))) : undefined
}
function readLoginSource(text: string): LoginSource | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.startsWith('# Fy1Sync-Login-Source'))
  if (lines.length > 1 || lines.length === 1 && !lines[0]!.startsWith(LOGIN_SOURCE_PREFIX)) throw storageFailure()
  if (!lines.length) return undefined
  const value = lines[0]!.slice(LOGIN_SOURCE_PREFIX.length)
  if (value !== 'official' && value !== 'browser-import') throw storageFailure()
  return value
}
function readCookieScope(text: string): CookieScopeProvenance | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.startsWith('# Fy1Sync-Cookie-Scope'))
  if (lines.length > 1 || lines.length === 1 && !lines[0]!.startsWith(COOKIE_SCOPE_PREFIX)) throw storageFailure()
  if (!lines.length) return undefined
  const value = lines[0]!.slice(COOKIE_SCOPE_PREFIX.length)
  if (value !== 'verified' && value !== 'unverified') throw storageFailure()
  return value
}
function readYoutubeKeepalive(text: string): boolean | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.startsWith('# Fy1Sync-Youtube-Keepalive'))
  if (lines.length > 1 || lines.length === 1 && !lines[0]!.startsWith(YOUTUBE_KEEPALIVE_PREFIX)) throw storageFailure()
  if (!lines.length) return undefined
  const value = lines[0]!.slice(YOUTUBE_KEEPALIVE_PREFIX.length)
  if (value !== '1') throw storageFailure()
  return true
}
function huyaSendScopeTrusted(loginSource?: LoginSource, cookieScope?: CookieScopeProvenance): boolean {
  return cookieScope === 'verified' || (cookieScope === undefined && loginSource === 'official')
}

/** The one cookie value allowed out of main: a display name, decoded and bounded. */
function douyuNickname(cookies: StoredCookie[]): { nickname?: string } {
  const raw = cookies.find(cookie => cookie.name === 'acf_nickname')?.value
  if (!raw) return {}
  let name: string
  try { name = decodeURIComponent(raw.replace(/\+/g, ' ')) } catch { return {} }
  name = name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40)
  return name ? { nickname: name } : {}
}

function scopedCookies<T extends BrowserCookie>(cookies: T[], target: URL): T[] {
  return cookies.filter(cookie => {
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    const subdomains = cookie.hostOnly === undefined ? cookie.domain.startsWith('.') : !cookie.hostOnly
    const cookiePath = cookie.path || '/'
    return (target.hostname === domain || (subdomains && target.hostname.endsWith(`.${domain}`)))
      && (target.pathname === cookiePath || target.pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`))
      && (!cookie.secure || target.protocol === 'https:')
  })
}

export function selectCookiesForUrl<T extends BrowserCookie>(cookies: readonly T[], target: URL, now = Date.now() / 1000): T[] {
  const eligible = cookies.filter(cookie => cookie && typeof cookie.domain === 'string'
    && typeof cookie.name === 'string' && typeof cookie.value === 'string'
    && (cookie.path === undefined || typeof cookie.path === 'string')
    && (cookie.session || cookie.expirationDate === undefined || (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > now)))
  return selectedCookies(eligible, target)
}

function selectedCookies<T extends BrowserCookie>(cookies: T[], target: URL): T[] {
  const selected = new Map<string, T>()
  for (const cookie of scopedCookies(cookies, target)
    .sort((a, b) => (b.path || '/').length - (a.path || '/').length)) {
    const previous = selected.get(cookie.name)
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    const previousDomain = previous?.domain.replace(/^\./, '').toLowerCase()
    const hostOnly = cookie.hostOnly ?? !cookie.domain.startsWith('.')
    const previousHostOnly = previous?.hostOnly ?? !previous?.domain.startsWith('.')
    // Use the same duplicate selection for authentication and outbound headers.
    if (!previous || domain.length > previousDomain!.length
      || (domain === previousDomain && (cookie.path || '/').length > (previous.path || '/').length)
      || (domain === previousDomain && cookie.path === previous.path && hostOnly && !previousHostOnly)) selected.set(cookie.name, cookie)
  }
  return [...selected.values()]
}

function platformHeader(cookies: StoredCookie[], target: URL): string {
  return selectedCookies(cookies, target).filter(cookie => !/[^\x21-\x7e]|;/.test(cookie.value))
    .map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
}

/** RFC 6265 domain/path/host-only Cookie header builder shared by main-process YouTube keepalive. */
export function scopedCookieHeader(cookies: readonly BrowserCookie[], target: URL, now = Date.now() / 1000): string {
  const eligible = cookies.filter(cookie => cookie
    && typeof cookie.domain === 'string' && typeof cookie.name === 'string' && typeof cookie.value === 'string'
    && (cookie.session || cookie.expirationDate === undefined || (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > now)))
  return selectedCookies(eligible, target)
    .filter(cookie => !/[^\x21-\x7e]|;/.test(cookie.value))
    .map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
}

/** Legacy YouTube cookie files predate Fy1Sync-Login-Source: only browser imports recorded an account header. */
export function effectiveYoutubeLoginSource(loginSource?: LoginSource, identity?: BrowserAccountIdentity): LoginSource {
  return loginSource ?? (identity ? 'browser-import' : 'official')
}

const YOUTUBE_DBSC_RTS_NAMES: ReadonlySet<string> = new Set(['__Secure-1PSIDRTS', '__Secure-3PSIDRTS'])
const YOUTUBE_DBSC_TS_NAMES: ReadonlySet<string> = new Set(['__Secure-1PSIDTS', '__Secure-3PSIDTS'])
const YOUTUBE_DBSC_RTS_MAX_TTL_SECONDS = 3_600
const YOUTUBE_DBSC_TS_SHORT_TTL_SECONDS = 1_800

/**
 * Detect Chromium Device Bound Session Credentials (DBSC) short-lived YouTube/Google cookies.
 * Standard Google freshness cookies last ~6-12 months; DBSC-bound sessions issue ~10-minute
 * `*PSIDRTS` / short-TTL `*PSIDTS` cookies tied to the originating browser's TPM private key.
 */
export function detectYoutubeBoundSession(cookies: readonly BrowserCookie[], now = Date.now() / 1000): boolean {
  if (!Array.isArray(cookies)) return false
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.domain !== 'string' || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue
    if (!cookie.value || !cookieDomainAllowed(cookie.domain, 'youtube')) continue
    if (cookie.session || cookie.expirationDate === undefined || !Number.isFinite(cookie.expirationDate)) continue
    const ttl = cookie.expirationDate - now
    if (ttl <= 0) continue
    if (YOUTUBE_DBSC_RTS_NAMES.has(cookie.name) && ttl <= YOUTUBE_DBSC_RTS_MAX_TTL_SECONDS) return true
    if (YOUTUBE_DBSC_TS_NAMES.has(cookie.name) && ttl <= YOUTUBE_DBSC_TS_SHORT_TTL_SECONDS) return true
  }
  return false
}

/** Bind the same domain/path selection that the persisted current-user request will use. */
export function douyinBrowserCookieFingerprint(cookies: BrowserCookie[], now=Date.now()/1000): string {
  const eligible=cookies.filter(cookie => cookieDomainAllowed(cookie.domain,'douyin')
    && (cookie.expirationDate===undefined || cookie.expirationDate===0 || cookie.expirationDate>now))
  const selected=selectedCookies(eligible,new URL('https://live.douyin.com/webcast/user/me/'))
  return douyinCookieFingerprint(selected.map(cookie=>`${cookie.name}=${cookie.value}`).join('; '))
}

/** Server proof from the outgoing Cookie scope, used only in main to bind the captured private key. */
export function douyinBrowserSigningServerData(cookies: BrowserCookie[], now=Date.now()/1000): string|undefined {
  return parseDouyinServerDataCookie(selectedDouyinServerCookie(cookies,'https://live.douyin.com/webcast/user/me/',now))
}

function parseDouyinServerDataCookie(raw: string|undefined): string|undefined {
  try {
    if (!raw || raw.length>32768) return undefined
    const decoded=JSON.parse(Buffer.from(decodeURIComponent(raw),'base64').toString('utf8')) as Record<string,unknown>
    if (!decoded || typeof decoded!=='object' || !['ticket','ts_sign','client_cert'].every(key=>typeof decoded[key]==='string')) return undefined
    return JSON.stringify({ticket:decoded.ticket,ts_sign:decoded.ts_sign,client_cert:decoded.client_cert,
      ...(typeof decoded.aes_sign_safari==='string' ? {aes_sign_safari:decoded.aes_sign_safari} : {})})
  } catch { return undefined }
}

function selectedDouyinServerCookie(cookies: BrowserCookie[], targetUrl: string, now: number): string|undefined {
  const eligible=cookies.filter(cookie=>cookieDomainAllowed(cookie.domain,'douyin')
    && (cookie.expirationDate===undefined || cookie.expirationDate===0 || cookie.expirationDate>now))
  return selectedCookies(eligible,new URL(targetUrl)).find(cookie=>cookie.name==='bd_ticket_guard_server_data')?.value
}

/** Ordered server-proof candidates across Douyin subdomains for imported browser profiles. */
export function douyinBrowserSigningServerProofs(cookies: BrowserCookie[], now=Date.now()/1000): string[] {
  const seen=new Set<string>()
  const add=(raw: string|undefined)=>{ const parsed=parseDouyinServerDataCookie(raw); if (parsed) seen.add(parsed) }
  for (const url of ['https://live.douyin.com/webcast/user/me/','https://www.douyin.com/','https://login.douyin.com/','https://sso.douyin.com/']) {
    add(selectedDouyinServerCookie(cookies,url,now))
  }
  for (const cookie of cookies) {
    if (cookie.name==='bd_ticket_guard_server_data' && cookieDomainAllowed(cookie.domain,'douyin')
      && (cookie.expirationDate===undefined || cookie.expirationDate===0 || cookie.expirationDate>now)) {
      add(cookie.value)
    }
  }
  return [...seen]
}

export const LOGIN_PLATFORMS = {
  douyin: { url: 'https://live.douyin.com/', authKeys: ['sessionid', 'sessionid_ss'] },
  youtube: { url: 'https://www.youtube.com/account', authKeys: ['LOGIN_INFO', 'SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID', '__Secure-3PSID', '__Secure-1PSID', 'SID', 'HSID', 'SSID'] },
  twitch: { url: 'https://www.twitch.tv/login', apiUrl: 'https://gql.twitch.tv/gql', authKeys: ['auth-token'] },
  douyu: { url: 'https://www.douyu.com', apiUrl: 'https://www.douyu.com/lapi/live/getH5PlayV1/',
    authKeys: ['acf_uid', 'acf_auth', 'acf_auth_wl', 'acf_dmjwt_token', 'acf_ltkid', 'acf_biz', 'acf_stk'] },
  bilibili: { url: 'https://www.bilibili.com', apiUrl: 'https://api.bilibili.com/x/web-interface/nav', authKeys: ['SESSDATA', 'DedeUserID'] },
  huya: { url: 'https://www.huya.com', apiUrl: 'https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin', authKeys: ['udb_uid', 'udb_biztoken'] },
} as const

const HEADER_HOSTS: Record<CookieHeaderPlatform, readonly string[]> = {
  douyin: ['live.douyin.com'],
  douyu: ['douyu.com', 'www.douyu.com', 'yuba.douyu.com', 'mapi-yuba.douyu.com', 'passport.douyu.com'],
  bilibili: ['bilibili.com', 'www.bilibili.com', 'api.bilibili.com', 'passport.bilibili.com', 'live.bilibili.com', 'api.live.bilibili.com'],
  huya: ['huya.com', 'www.huya.com', 'l.huya.com', 'udblgn.huya.com', 'cdnws.api.huya.com', 'match.huya.com'],
}
const ATTRIBUTE_PREFIX = '# Fy1Sync-Cookie-Attributes\t'
const SAME_SITES = ['unspecified', 'no_restriction', 'lax', 'strict'] as const

function isDouyinAuthenticationCookie(cookie: BrowserCookie, now: number): boolean {
  if (!cookie || typeof cookie.domain !== 'string' || !cookieDomainAllowed(cookie.domain, 'douyin')
    || !['sessionid', 'sessionid_ss'].includes(cookie.name) || typeof cookie.value !== 'string' || !cookie.value) return false
  const expiry = cookie.expirationDate
  return !/[\x00-\x20\x7f;]/.test(cookie.value)
    && (expiry === undefined || (Number.isFinite(expiry) && expiry >= 0 && (expiry === 0 || Math.floor(expiry) > now)))
    && scopedCookies([cookie], new URL(LOGIN_PLATFORMS.douyin.url)).length > 0
}

/** Main-only Twitch web OAuth token selected under the same domain/path rules as outbound requests. */
export function twitchAuthToken(cookies: BrowserCookie[], now = Date.now() / 1000): string | undefined {
  if (!Array.isArray(cookies)) return undefined
  const eligible = cookies.filter(cookie => cookie && typeof cookie.domain === 'string' && cookieDomainAllowed(cookie.domain, 'twitch')
    && typeof cookie.name === 'string' && typeof cookie.value === 'string' && (cookie.path === undefined || typeof cookie.path === 'string')
    && (cookie.session || cookie.expirationDate === undefined || (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > now)))
  const token = selectedCookies(eligible, new URL(LOGIN_PLATFORMS.twitch.apiUrl)).find(cookie => cookie.name === 'auth-token')?.value
    ?? selectedCookies(eligible, new URL('https://www.twitch.tv/')).find(cookie => cookie.name === 'auth-token')?.value
  return typeof token === 'string' && /^[A-Za-z0-9]{20,128}$/.test(token) ? token : undefined
}

/** Presence means locally usable credential material, not verified server identity. */
export function hasAuthenticationCookies(cookies: BrowserCookie[], platform: LoginPlatform, now = Date.now() / 1000): boolean {
  if (!isLoginPlatform(platform) || !Array.isArray(cookies)) return false
  if (platform === 'douyin') return cookies.some(cookie => isDouyinAuthenticationCookie(cookie, now))
  if (platform === 'twitch') return Boolean(twitchAuthToken(cookies, now))
  const eligible = cookies.filter(cookie => cookie && typeof cookie.domain === 'string' && cookieDomainAllowed(cookie.domain, platform)
    && typeof cookie.name === 'string' && typeof cookie.value === 'string' && (cookie.path === undefined || typeof cookie.path === 'string')
    && (cookie.session || cookie.expirationDate === undefined || (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > now)))
  const validValue = (cookie: BrowserCookie) => cookie.value.length > 0 && cookie.value.length <= 32_768
    && !/[\x00-\x20\x7f;]/.test(cookie.value) && !/^(null|undefined)$/i.test(cookie.value)
  if (platform === 'youtube') {
    // Match yt-dlp's _has_auth_cookies: YouTube clears LOGIN_INFO when rotating/invalidating cookies
    // while leaving 3PAPISID/google.com cookies intact, so google.com or sid-only cookies are signed out.
    const fields = new Map(selectedCookies(eligible, new URL('https://www.youtube.com/')).filter(validValue).map(cookie => [cookie.name, cookie.value]))
    return fields.has('LOGIN_INFO') && ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'].some(key => fields.has(key))
  }
  const scope = platform === 'douyu' ? LOGIN_PLATFORMS.douyu.url : LOGIN_PLATFORMS[platform].apiUrl
  const fields = new Map(selectedCookies(eligible, new URL(scope)).filter(validValue).map(cookie => [cookie.name, cookie.value]))
  const uid = fields.get(platform === 'bilibili' ? 'DedeUserID' : platform === 'huya' ? 'udb_uid' : 'acf_uid')
  if (!/^[1-9][0-9]{0,19}$/.test(uid ?? '')) return false
  if (platform === 'bilibili') return fields.has('SESSDATA')
  if (platform === 'huya') return fields.has('udb_biztoken')
  return ['acf_auth', 'acf_auth_wl', 'acf_dmjwt_token'].some(key => fields.has(key))
    || ['acf_ltkid', 'acf_biz', 'acf_stk'].every(key => fields.has(key))
}

/** Bind an online identity to the same domain/path selection used by saved credentials. */
export function authenticationCookieUserId(cookies: BrowserCookie[], platform: CookieHeaderPlatform, now = Date.now() / 1000): string | undefined {
  if (platform === 'douyin' || !hasAuthenticationCookies(cookies, platform, now)) return undefined
  const eligible = cookies.filter(cookie => cookieDomainAllowed(cookie.domain, platform)
    && (cookie.session || cookie.expirationDate === undefined || cookie.expirationDate > now))
  const scope = platform === 'douyu' ? LOGIN_PLATFORMS.douyu.url : LOGIN_PLATFORMS[platform].apiUrl
  const key = platform === 'bilibili' ? 'DedeUserID' : platform === 'huya' ? 'udb_uid' : 'acf_uid'
  return selectedCookies(eligible, new URL(scope)).find(cookie => cookie.name === key)?.value
}

const STORAGE_FAILURE_MESSAGE = '账号数据读写失败，未返回任何 cookie 数据'
const storageFailure = () => new Error(STORAGE_FAILURE_MESSAGE)
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])
const TRANSIENT_FS_RETRY_DELAYS_MS = [25, 50, 100, 200] as const
const MAX_SYNC_RETRY_BUDGET_MS = 400
const MAX_PROFILE_WIPE_ENTRIES = 4096
const MAX_FALLBACK_SWEEP_DIRS = 16
const MAX_FALLBACK_SWEEP_MS = 150
type DisposableLoginProfilePlatform = 'youtube' | 'twitch'
const FALLBACK_PROFILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
function isDisposableLoginProfilePlatform(platform: LoginPlatform): platform is DisposableLoginProfilePlatform {
  return platform === 'youtube' || platform === 'twitch'
}
function isFallbackProfileName(platform: DisposableLoginProfilePlatform, name: string): boolean {
  return name.startsWith(`${platform}-`) && FALLBACK_PROFILE_UUID_RE.test(name.slice(platform.length + 1))
}
const SENSITIVE_PROFILE_ENTRY_RE = /^(?:default|network|profile \d+|cookies(?:-journal|-wal|-shm)?|cookies\.sqlite(?:-wal|-shm)?|local state|login data(?:-journal)?|web data(?:-journal)?)$/i
const VALID_COOKIE_NAME_RE = /^[!#$%&'*+.^_`|~a-z0-9-]+$/i
const ENCRYPTED_COOKIE_SCHEMA_VERSION = 1
const ENCRYPTED_COOKIE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
interface SyncRetryBudget { remainingMs: number }
class CookieReplacementBusy extends Error {
  constructor() { super(STORAGE_FAILURE_MESSAGE) }
}
function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return typeof code === 'string' && TRANSIENT_FS_CODES.has(code)
}
function retryTransientSync<T>(operation: () => T, budget: SyncRetryBudget = { remainingMs: MAX_SYNC_RETRY_BUDGET_MS }): T {
  let attempt = 0
  for (;;) {
    try {
      return operation()
    } catch (error) {
      const delay = TRANSIENT_FS_RETRY_DELAYS_MS[attempt++]
      if (!isTransientFsError(error) || delay === undefined || budget.remainingMs < delay) throw error
      budget.remainingMs -= delay
      sleepSync(delay)
    }
  }
}
function sameDirectory(before: fs.Stats, after: fs.Stats): boolean {
  return after.isDirectory() && !after.isSymbolicLink() && before.ino === after.ino && before.dev === after.dev
}
function assertContainedRegularDirectory(root: string, directory: string, expected?: fs.Stats): fs.Stats {
  const stat = fs.lstatSync(directory)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw storageFailure()
  if (expected && !sameDirectory(expected, stat)) throw storageFailure()
  containedPath(root, directory)
  return stat
}
function wipeUnlockedProfileContents(
  root: string,
  directory: string,
  expectedDirStat: fs.Stats,
  remaining = { entries: MAX_PROFILE_WIPE_ENTRIES },
  depth = 0,
): void {
  if (depth > 32 || remaining.entries <= 0) return
  let entries: string[]
  try {
    assertContainedRegularDirectory(root, directory, expectedDirStat)
    entries = fs.readdirSync(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || isTransientFsError(error)) return
    throw error
  }
  entries.sort((a, b) => Number(SENSITIVE_PROFILE_ENTRY_RE.test(b)) - Number(SENSITIVE_PROFILE_ENTRY_RE.test(a)))
  for (const name of entries) {
    if (remaining.entries <= 0) return
    remaining.entries--
    // Re-verify the ancestor directory identity and containment before touching every child.
    try {
      assertContainedRegularDirectory(root, directory, expectedDirStat)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || isTransientFsError(error)) return
      throw error
    }
    const child = path.join(directory, name)
    let stat: fs.Stats
    try { stat = fs.lstatSync(child) } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || isTransientFsError(error)) continue
      throw error
    }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      try {
        containedPath(root, child)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || isTransientFsError(error)) continue
        throw error
      }
      wipeUnlockedProfileContents(root, child, stat, remaining, depth + 1)
      try {
        assertContainedRegularDirectory(root, directory, expectedDirStat)
        assertContainedRegularDirectory(root, child, stat)
        fs.rmdirSync(child)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || isTransientFsError(error)) continue
        throw error
      }
      continue
    }
    if (!stat.isFile()) continue
    try {
      assertContainedRegularDirectory(root, directory, expectedDirStat)
      containedPath(root, child)
      fs.unlinkSync(child)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') continue
      if (code === 'EPERM' || code === 'EACCES') {
        try {
          assertContainedRegularDirectory(root, directory, expectedDirStat)
          containedPath(root, child)
          fs.chmodSync(child, 0o600)
          assertContainedRegularDirectory(root, directory, expectedDirStat)
          containedPath(root, child)
          fs.unlinkSync(child)
        } catch (retryError) {
          const retryCode = (retryError as NodeJS.ErrnoException)?.code
          if (retryCode === 'ENOENT' || isTransientFsError(retryError)) continue
          throw retryError
        }
        continue
      }
      if (isTransientFsError(error)) continue
      throw error
    }
  }
  try {
    assertContainedRegularDirectory(root, directory, expectedDirStat)
    fs.rmdirSync(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || isTransientFsError(error)) return
    throw error
  }
}
const sameFile = (before: fs.Stats, after: fs.Stats): boolean => after.isFile() && !after.isSymbolicLink()
  && before.ino === after.ino && before.dev === after.dev && before.size === after.size && before.mtimeMs === after.mtimeMs
export function isLoginPlatform(value: unknown): value is LoginPlatform { return value === 'youtube' || value === 'twitch' || value === 'douyu' || value === 'bilibili' || value === 'huya' || value === 'douyin' }

export function cookieDomainAllowed(domain: string, platform: LoginPlatform): boolean {
  const host = domain.replace(/^\./, '').toLowerCase()
  if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label) && label.length <= 63)) return false
  if (platform === 'youtube' && (host === 'google.com' || host === 'accounts.google.com' || host.endsWith('.accounts.google.com'))) return true
  if (!isLoginPlatform(platform)) return false
  const base = platform === 'twitch' ? 'twitch.tv' : `${platform}.com`
  return host === base || host.endsWith(`.${base}`)
}

/** Validates whether a browser cookie can be safely serialized into Netscape format for the platform. */
export function isStorableBrowserCookie(cookie: BrowserCookie, platform: LoginPlatform): boolean {
  if (!cookie || typeof cookie !== 'object') return false
  if (typeof cookie.domain !== 'string' || !cookieDomainAllowed(cookie.domain, platform)) return false
  if (typeof cookie.name !== 'string' || !cookie.name || !VALID_COOKIE_NAME_RE.test(cookie.name)) return false
  if (typeof cookie.value !== 'string' || /[\x00-\x20\x7f;]/.test(cookie.value)) return false
  const cookiePath = cookie.path ?? '/'
  if (typeof cookiePath !== 'string' || !cookiePath.startsWith('/') || /[\x00-\x20\x7f]/.test(cookiePath)) return false
  for (const key of ['hostOnly', 'secure', 'httpOnly', 'session'] as const) {
    if (cookie[key] !== undefined && typeof cookie[key] !== 'boolean') return false
  }
  if (cookie.expirationDate !== undefined && (!Number.isFinite(cookie.expirationDate) || cookie.expirationDate < 0 || !Number.isSafeInteger(Math.floor(cookie.expirationDate)))) return false
  if (cookie.sameSite !== undefined && !SAME_SITES.includes(cookie.sameSite)) return false
  return true
}

export function filterStorableBrowserCookies(cookies: readonly BrowserCookie[], platform: LoginPlatform): BrowserCookie[] {
  return cookies.filter(cookie => isStorableBrowserCookie(cookie, platform))
}

function parseCookies(text: string, platform: LoginPlatform, now: number): StoredCookie[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_COOKIE_PLAINTEXT_BYTES || !/^# Netscape HTTP Cookie File\r?\n/.test(text)) throw storageFailure()
  const cookies: StoredCookie[] = []
  let attributes: Pick<BrowserCookie, 'sameSite'> | undefined
  for (let line of text.split(/\r?\n/)) {
    if (line.startsWith('# Fy1Sync-Cookie-Attributes')) {
      if (attributes || !line.startsWith(ATTRIBUTE_PREFIX)) throw storageFailure()
      const encoded = line.slice(ATTRIBUTE_PREFIX.length)
      const value: unknown = JSON.parse(encoded)
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1
        || !Object.hasOwn(value, 'sameSite') || !SAME_SITES.includes((value as BrowserCookie).sameSite!)
        || JSON.stringify(value) !== encoded) throw storageFailure()
      attributes = value as Pick<BrowserCookie, 'sameSite'>
      continue
    }
    const httpOnly = line.startsWith('#HttpOnly_')
    if (httpOnly) line = line.slice(10)
    else if (!line || line.startsWith('#')) { if (attributes) throw storageFailure(); continue }
    const fields = line.split('\t')
    const [domain, subdomains, cookiePath, secure, expiry, name, value] = fields
    if (fields.length !== 7 || !domain || !cookiePath || !expiry || !name || value === undefined
      || !cookieDomainAllowed(domain, platform) || !/^(TRUE|FALSE)$/.test(subdomains!)
      || !cookiePath.startsWith('/') || /[\x00-\x20\x7f]/.test(cookiePath) || !/^(TRUE|FALSE)$/.test(secure!)
      || !/^\d+$/.test(expiry) || !/^[!#$%&'*+.^_`|~a-z0-9-]+$/i.test(name) || /[\x00-\x20\x7f;]/.test(value)) throw storageFailure()
    const expires = Number(expiry)
    if (!Number.isSafeInteger(expires)) throw storageFailure()
    const metadata = attributes
    attributes = undefined
    if (expires && expires <= now) continue
    cookies.push({ domain: domain.replace(/^\./, '').toLowerCase(), subdomains: subdomains === 'TRUE', path: cookiePath,
      httpOnly, hostOnly: subdomains !== 'TRUE', session: expires === 0, expirationDate: expires || undefined,
      secure: secure === 'TRUE', name, value, expires, ...metadata })
  }
  if (attributes) throw storageFailure()
  return cookies
}

function parseYtDlpCookies(text: string, now: number, previous: StoredCookie[], invalidated: boolean): BrowserCookie[] | null {
  if (Buffer.byteLength(text, 'utf8') > MAX_COOKIE_PLAINTEXT_BYTES || !/^# Netscape HTTP Cookie File\r?\n/.test(text)) return null
  const exactPrior = new Map<string, StoredCookie>()
  const domainPrior = new Map<string, StoredCookie>()
  for (const cookie of previous) {
    exactPrior.set(`${cookie.domain}\t${cookie.subdomains}\t${cookie.path}\t${cookie.name}`, cookie)
    if (!domainPrior.has(`${cookie.domain}\t${cookie.name}`)) domainPrior.set(`${cookie.domain}\t${cookie.name}`, cookie)
  }
  const cookies: BrowserCookie[] = []
  for (let line of text.split(/\r?\n/)) {
    const httpOnlyPrefix = line.startsWith('#HttpOnly_')
    if (httpOnlyPrefix) line = line.slice(10)
    else if (!line || line.startsWith('#')) continue
    const fields = line.split('\t')
    if (fields.length !== 7) return null
    const [rawDomain, rawSubdomains, cookiePath, rawSecure, rawExpiry, name, value] = fields
    if (!name || !rawDomain || value === undefined || !cookiePath) continue
    if (!cookieDomainAllowed(rawDomain, 'youtube')) continue
    if (!/^(TRUE|FALSE)$/.test(rawSubdomains!) || !/^(TRUE|FALSE)$/.test(rawSecure!)
      || !cookiePath.startsWith('/') || /[\x00-\x20\x7f]/.test(cookiePath)
      || !/^[!#$%&'*+.^_`|~a-z0-9-]+$/i.test(name) || /[\x00-\x20\x7f;]/.test(value)) continue
    if (rawExpiry !== '' && !/^\d+(?:\.\d+)?$/.test(rawExpiry!)) return null
    const expires = rawExpiry === '' ? 0 : Math.floor(Number(rawExpiry))
    if (!Number.isSafeInteger(expires) || expires < 0) return null
    if (expires > 0 && expires <= now) continue
    if (invalidated && name === 'LOGIN_INFO') continue
    const normalizedDomain = rawDomain.replace(/^\./, '').toLowerCase()
    const subdomains = rawSubdomains === 'TRUE'
    const prior = exactPrior.get(`${normalizedDomain}\t${subdomains}\t${cookiePath}\t${name}`)
      ?? domainPrior.get(`${normalizedDomain}\t${name}`)
    cookies.push({
      domain: subdomains ? `.${normalizedDomain}` : normalizedDomain,
      path: cookiePath,
      secure: rawSecure === 'TRUE',
      httpOnly: httpOnlyPrefix || (prior?.httpOnly ?? false),
      hostOnly: !subdomains,
      session: expires === 0,
      ...(expires > 0 ? { expirationDate: expires } : {}),
      ...(prior?.sameSite !== undefined ? { sameSite: prior.sameSite } : {}),
      name,
      value,
    })
  }
  return cookies
}

function cookieListSignature(cookies: readonly BrowserCookie[]): string {
  return cookies.map(cookie => {
    const subdomains = cookie.hostOnly === undefined ? cookie.domain.startsWith('.') : !cookie.hostOnly
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    const expiry = cookie.session || !cookie.expirationDate ? 0 : Math.floor(cookie.expirationDate)
    return `${domain}\t${subdomains ? 1 : 0}\t${cookie.path || '/'}\t${cookie.secure ? 1 : 0}\t${cookie.httpOnly ? 1 : 0}\t${cookie.sameSite ?? ''}\t${expiry}\t${cookie.name}\t${cookie.value}`
  }).sort().join('\n')
}

export interface CookieProtection {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  getSelectedStorageBackend?: () => string
}
export interface CookieStoreOptions {
  now?: () => number
  protection?: CookieProtection
}

function protectionUsable(protection: CookieProtection | undefined): protection is CookieProtection {
  if (!protection) return false
  try {
    if (!protection.isEncryptionAvailable()) return false
    const backend = protection.getSelectedStorageBackend?.()
    if (backend === 'basic_text' || (process.platform === 'linux' && backend === 'unknown')) return false
    return true
  } catch {
    return false
  }
}

function decodeStoredCookiePayload(raw: string, protection: CookieProtection | undefined): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return raw
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { throw storageFailure() }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw storageFailure()
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 2 || record.schemaVersion !== ENCRYPTED_COOKIE_SCHEMA_VERSION || typeof record.ciphertext !== 'string') {
    throw storageFailure()
  }
  const ciphertext = record.ciphertext
  if (!ciphertext || ciphertext.length % 4 !== 0 || !ENCRYPTED_COOKIE_BASE64_RE.test(ciphertext)) throw storageFailure()
  if (!protectionUsable(protection)) throw storageFailure()
  const decrypted = protection.decryptString(Buffer.from(ciphertext, 'base64'))
  if (typeof decrypted !== 'string' || Buffer.byteLength(decrypted, 'utf8') > MAX_COOKIE_PLAINTEXT_BYTES) throw storageFailure()
  return decrypted
}

/** Cookie values are private to the main process; public methods return fixed metadata only. */
export class CookieStore {
  private readonly now: () => number
  private readonly protection?: CookieProtection
  private readonly revisions: Record<LoginPlatform, number> = { youtube: 0, twitch: 0, douyu: 0, bilibili: 0, huya: 0, douyin: 0 }
  private readonly credentialRevisions: Record<LoginPlatform, number> = { youtube: 0, twitch: 0, douyu: 0, bilibili: 0, huya: 0, douyin: 0 }
  private readonly deferredProfileCleanups = new Set<string>()
  private readonly onExitCleanup = (): void => {
    for (const target of [...this.deferredProfileCleanups]) {
      try {
        const parent = path.dirname(target)
        if (!this.existingProfileParent(parent)) {
          this.deferredProfileCleanups.delete(target)
          continue
        }
        const stat = fs.lstatSync(target)
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          this.deferredProfileCleanups.delete(target)
          continue
        }
        containedPath(this.root, target)
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 })
        this.deferredProfileCleanups.delete(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') this.deferredProfileCleanups.delete(target)
      }
    }
  }
  private youtubeCookieQueue: Promise<void> = Promise.resolve()
  private youtubeCookieQueueDepth = 0
  readonly root: string

  constructor(userDataDirectory: string, options: CookieStoreOptions = {}) {
    this.root = path.resolve(userDataDirectory)
    this.now = options.now ?? (() => Date.now() / 1000)
    this.protection = options.protection
    migrateLegacyCookieDirectory(this.root)
  }

  credentialRevision(platform: LoginPlatform): number {
    if (!isLoginPlatform(platform)) throw storageFailure()
    return this.credentialRevisions[platform]
  }

  private profileDirectory(platform: LoginPlatform, browser: LoginBrowserKind = 'chrome'): string {
    if (!isLoginPlatform(platform) || (browser !== 'chrome' && browser !== 'edge' && browser !== 'firefox')) throw storageFailure()
    return browser === 'chrome'
      ? path.join(this.root, 'browser-profile', platform)
      : path.join(this.root, 'browser-profile', browser, platform)
  }

  private scheduleDeferredProfileCleanup(target: string): void {
    const wasEmpty = this.deferredProfileCleanups.size === 0
    this.deferredProfileCleanups.add(target)
    if (wasEmpty) process.once('exit', this.onExitCleanup)
  }

  private clearDeferredProfileCleanup(target: string): void {
    if (!this.deferredProfileCleanups.delete(target)) return
    if (this.deferredProfileCleanups.size === 0) process.removeListener('exit', this.onExitCleanup)
  }

  private existingProfileParent(parent: string): boolean {
    const safe = containedPath(this.root, parent)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(safe)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw storageFailure()
    return true
  }

  private removeProfileDirectory(
    parent: string,
    name: string,
    options: { budget?: SyncRetryBudget; wipeRemaining?: { entries: number } } = {},
  ): 'removed' | 'busy' {
    const budget = options.budget ?? { remainingMs: MAX_SYNC_RETRY_BUDGET_MS }
    const wipeRemaining = options.wipeRemaining ?? { entries: MAX_PROFILE_WIPE_ENTRIES }
    const profile = path.join(parent, name)
    const verifyRemainingOrRemoved = (): 'removed' | 'busy' => {
      let remaining: fs.Stats
      try {
        remaining = fs.lstatSync(profile)
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException)?.code === 'ENOENT') {
          this.clearDeferredProfileCleanup(profile)
          return 'removed'
        }
        if (isTransientFsError(statError)) {
          this.scheduleDeferredProfileCleanup(profile)
          return 'busy'
        }
        throw statError
      }
      if (remaining.isSymbolicLink() || !remaining.isDirectory()) throw storageFailure()
      containedPath(this.root, profile)
      this.scheduleDeferredProfileCleanup(profile)
      return 'busy'
    }
    let stat: fs.Stats | undefined
    try {
      stat = retryTransientSync(() => {
        try { return fs.lstatSync(profile) }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
          throw error
        }
      }, budget)
    } catch (error) {
      if (isTransientFsError(error)) {
        this.scheduleDeferredProfileCleanup(profile)
        return 'busy'
      }
      throw error
    }
    if (!stat) {
      this.clearDeferredProfileCleanup(profile)
      return 'removed'
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw storageFailure()
    containedPath(this.root, profile)
    try {
      retryTransientSync(() => {
        let current: fs.Stats
        try { current = fs.lstatSync(profile) }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
          throw error
        }
        if (current.isSymbolicLink() || !current.isDirectory()) throw storageFailure()
        containedPath(this.root, profile)
        fs.rmSync(profile, { recursive: true, force: true })
      }, budget)
    } catch (error) {
      if (!isTransientFsError(error)) throw error
      let remaining: fs.Stats
      try {
        remaining = fs.lstatSync(profile)
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException)?.code === 'ENOENT') {
          this.clearDeferredProfileCleanup(profile)
          return 'removed'
        }
        if (isTransientFsError(statError)) {
          this.scheduleDeferredProfileCleanup(profile)
          return 'busy'
        }
        throw statError
      }
      // Fail closed if the profile was replaced by a symlink/junction during failed removal retries.
      if (remaining.isSymbolicLink() || !remaining.isDirectory()) throw storageFailure()
      containedPath(this.root, profile)
      if (wipeRemaining.entries > 0) {
        wipeUnlockedProfileContents(this.root, profile, remaining, wipeRemaining)
      }
      return verifyRemainingOrRemoved()
    }
    // Wait briefly if Windows NTFS leaves a just-removed directory in delete-pending state.
    try {
      const gone = retryTransientSync(() => {
        let after: fs.Stats
        try {
          after = fs.lstatSync(profile)
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true
          throw error
        }
        if (after.isSymbolicLink() || !after.isDirectory()) throw storageFailure()
        containedPath(this.root, profile)
        return false
      }, budget)
      if (gone) {
        this.clearDeferredProfileCleanup(profile)
        return 'removed'
      }
      return verifyRemainingOrRemoved()
    } catch (error) {
      if (isTransientFsError(error)) {
        this.scheduleDeferredProfileCleanup(profile)
        return 'busy'
      }
      throw error
    }
  }

  private sweepFallbackProfiles(
    platform: DisposableLoginProfilePlatform,
    parent: string,
    wipeRemaining: { entries: number },
  ): void {
    let entries: string[]
    try {
      entries = fs.readdirSync(parent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
      throw error
    }
    let securityError: unknown
    // Keep fallback sweeps non-blocking and bounded so accumulated locked siblings cannot stall the main thread.
    const sweepBudget: SyncRetryBudget = { remainingMs: 0 }
    const deadline = Date.now() + MAX_FALLBACK_SWEEP_MS
    let swept = 0
    for (const entry of entries) {
      if (!isFallbackProfileName(platform, entry)) continue
      if (swept >= MAX_FALLBACK_SWEEP_DIRS || (swept > 0 && Date.now() >= deadline)) break
      swept++
      try {
        this.removeProfileDirectory(parent, entry, { budget: sweepBudget, wipeRemaining })
      } catch (error) {
        securityError ??= error
      }
    }
    if (securityError) throw securityError
  }

  prepareProfile(platform: LoginPlatform, browser: LoginBrowserKind = 'chrome'): string {
    try {
      return privateDirectory(this.root, this.profileDirectory(platform, browser))
    } catch { throw storageFailure() }
  }

  resetProfile(platform: DisposableLoginProfilePlatform, browser: LoginBrowserKind = 'chrome'): string {
    try {
      if (!isDisposableLoginProfilePlatform(platform)) throw storageFailure()
      const budget: SyncRetryBudget = { remainingMs: MAX_SYNC_RETRY_BUDGET_MS }
      const wipeRemaining = { entries: MAX_PROFILE_WIPE_ENTRIES }
      const canonical = this.profileDirectory(platform, browser)
      const parent = privateDirectory(this.root, path.dirname(canonical))
      this.sweepFallbackProfiles(platform, parent, wipeRemaining)
      const status = this.removeProfileDirectory(parent, platform, { budget, wipeRemaining })
      if (status === 'removed') {
        try {
          return retryTransientSync(() => {
            fs.mkdirSync(canonical, { mode: 0o700 })
            containedPath(this.root, canonical)
            assertRegularPath(canonical, true)
            return canonical
          }, budget)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code === 'EEXIST') {
            try {
              const stat = fs.lstatSync(canonical)
              if (stat.isSymbolicLink() || !stat.isDirectory()) throw storageFailure()
              containedPath(this.root, canonical)
            } catch (statError) {
              const statCode = (statError as NodeJS.ErrnoException)?.code
              if (statCode !== 'ENOENT' && !isTransientFsError(statError)) throw statError
            }
          } else if (!isTransientFsError(error)) {
            throw error
          }
        }
      }
      // Canonical profile is held by an external lock or delete-pending handle; allocate a clean sibling.
      const fallback = containedPath(this.root, path.join(parent, `${platform}-${randomUUID()}`))
      return privateDirectory(this.root, fallback)
    } catch { throw storageFailure() }
  }

  /** Best-effort cleanup of a disposable standalone login profile after browser exit. */
  cleanupDisposableProfile(platform: DisposableLoginProfilePlatform, profile: string): void {
    try {
      if (!isDisposableLoginProfilePlatform(platform)) return
      const resolved = path.resolve(profile)
      const parent = path.dirname(resolved)
      const name = path.basename(resolved)
      if (name !== platform && !isFallbackProfileName(platform, name)) return
      const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
      const allowedParents = (['chrome', 'edge', 'firefox'] as const)
        .map(browser => normalize(path.resolve(path.dirname(this.profileDirectory(platform, browser)))))
      if (!allowedParents.includes(normalize(parent))) return
      if (!this.existingProfileParent(parent)) return
      this.removeProfileDirectory(parent, name, { budget: { remainingMs: MAX_SYNC_RETRY_BUDGET_MS } })
    } catch { /* Never mask a completed login or login error with profile cleanup failures. */ }
  }

  /** Best-effort cleanup of a disposable YouTube login profile after browser exit. */
  cleanupYoutubeProfile(profile: string): void {
    this.cleanupDisposableProfile('youtube', profile)
  }

  private get directory(): string {
    return privateDirectory(this.root, path.join(this.root, LOGIN_COOKIES_DIR))
  }

  private target(platform: LoginPlatform): string {
    if (!isLoginPlatform(platform)) throw storageFailure()
    return containedPath(this.root, path.join(this.root, LOGIN_COOKIES_DIR, `${platform}.txt`))
  }

  private removeCredentialFile(platform: LoginPlatform, budget: SyncRetryBudget): void {
    const dir = containedPath(this.root, path.join(this.root, LOGIN_COOKIES_DIR))
    try {
      const dirStat = fs.lstatSync(dir)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw storageFailure()
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
      throw error
    }
    const file = path.join(dir, `${platform}.txt`)
    retryTransientSync(() => {
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
        throw error
      }
      if (stat.isSymbolicLink() || !stat.isFile()) throw storageFailure()
      containedPath(this.root, file)
      try {
        fs.unlinkSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
        throw error
      }
    }, budget)
  }

  private async read(platform: LoginPlatform): Promise<{
    text: string
    cookies: StoredCookie[]
    identity?: BrowserAccountIdentity
    loginSource?: LoginSource
    cookieScope?: CookieScopeProvenance
    youtubeKeepalive?: boolean
  } | undefined> {
    try {
      const revision = this.revisions[platform]
      if (!isLoginPlatform(platform)) throw storageFailure()
      const dir = containedPath(this.root, path.join(this.root, LOGIN_COOKIES_DIR))
      try {
        const dirStat = fs.lstatSync(dir)
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw storageFailure()
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
        throw error
      }
      const file = path.join(dir, `${platform}.txt`)
      let before: fs.Stats
      for (let attempt = 0; ; attempt++) {
        if (revision !== this.revisions[platform]) throw storageFailure()
        try {
          before = fs.lstatSync(file)
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code === 'ENOENT') return undefined
          const delay = TRANSIENT_FS_RETRY_DELAYS_MS[attempt]
          if (delay !== undefined && isTransientFsError(error)) {
            await new Promise<void>(resolve => setTimeout(resolve, delay))
            continue
          }
          throw error
        }
      }
      if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_COOKIE_PAYLOAD_BYTES) throw storageFailure()
      if (revision !== this.revisions[platform]) throw storageFailure()
      containedPath(this.root, file)
      const handle = await fs.promises.open(file, 'r')
      let text: string
      try {
        const stat = await handle.stat()
        if (!sameFile(before, stat) || stat.size > MAX_COOKIE_PAYLOAD_BYTES) throw storageFailure()
        const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_COOKIE_PAYLOAD_BYTES + 1))
        let length = 0
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null)
          if (!bytesRead) break
          length += bytesRead
        }
        if (length > stat.size || length > MAX_COOKIE_PAYLOAD_BYTES) throw storageFailure()
        if (!sameFile(before, await handle.stat())) throw storageFailure()
        text = bytes.subarray(0, length).toString('utf8')
      } finally { await handle.close() }
      if (revision !== this.revisions[platform]) throw storageFailure()
      containedPath(this.root, file)
      if (!sameFile(before, fs.lstatSync(file))) throw storageFailure()
      const decoded = decodeStoredCookiePayload(text, this.protection)
      return {
        text: decoded,
        cookies: parseCookies(decoded, platform, this.now()),
        identity: readAccountIdentity(decoded),
        loginSource: readLoginSource(decoded),
        cookieScope: readCookieScope(decoded),
        youtubeKeepalive: readYoutubeKeepalive(decoded),
      }
    } catch { throw storageFailure() }
  }

  write(
    platform: LoginPlatform,
    cookies: BrowserCookie[],
    identity?: BrowserAccountIdentity,
    loginSource?: LoginSource,
    cookieScope?: CookieScopeProvenance,
    youtubeKeepalive?: boolean,
  ): LoginResult {
    return this.writeInternal(platform, cookies, identity, loginSource, cookieScope, false, undefined, youtubeKeepalive)
  }

  private writeInternal(
    platform: LoginPlatform,
    cookies: BrowserCookie[],
    identity: BrowserAccountIdentity | undefined,
    loginSource: LoginSource | undefined,
    cookieScope: CookieScopeProvenance | undefined,
    metadataOnly: boolean,
    onCommitted?: (snapshot: NonNullable<Awaited<ReturnType<CookieStore['read']>>>) => void,
    youtubeKeepalive?: boolean,
  ): LoginResult {
    let temporary: string | undefined
    let descriptor: number | undefined
    try {
      if (!isLoginPlatform(platform) || !Array.isArray(cookies) || cookies.length > 50_000
        || (loginSource !== undefined && loginSource !== 'official' && loginSource !== 'browser-import')
        || (cookieScope !== undefined && cookieScope !== 'verified' && cookieScope !== 'unverified')
        || (youtubeKeepalive !== undefined && typeof youtubeKeepalive !== 'boolean')) throw storageFailure()
      const persistedYoutubeKeepalive = platform === 'youtube' && youtubeKeepalive === true ? true : undefined
      this.revisions[platform]++
      if (!metadataOnly) this.credentialRevisions[platform]++
      const lines = ['# Netscape HTTP Cookie File', '# Fy1Sync private login data. Do not share this file.', '']
      const headers: string[] = []
      if (identity) headers.push(ACCOUNT_PREFIX + JSON.stringify(accountIdentity(identity)))
      if (loginSource) headers.push(LOGIN_SOURCE_PREFIX + loginSource)
      if (cookieScope) headers.push(COOKIE_SCOPE_PREFIX + cookieScope)
      if (persistedYoutubeKeepalive) headers.push(YOUTUBE_KEEPALIVE_PREFIX + '1')
      if (headers.length) lines.splice(2, 0, ...headers)
      for (const cookie of cookies) {
        if (!cookie || typeof cookie.domain !== 'string' || !cookieDomainAllowed(cookie.domain, platform)) continue
        for (const key of ['hostOnly', 'secure', 'httpOnly', 'session'] as const) {
          if (cookie[key] !== undefined && typeof cookie[key] !== 'boolean') throw storageFailure()
        }
        if (cookie.expirationDate !== undefined && (!Number.isFinite(cookie.expirationDate) || cookie.expirationDate < 0)
          || (cookie.sameSite !== undefined && !SAME_SITES.includes(cookie.sameSite))) throw storageFailure()
        const subdomains = cookie.hostOnly === undefined ? cookie.domain.startsWith('.') : !cookie.hostOnly
        const domain = `${cookie.httpOnly ? '#HttpOnly_' : ''}${subdomains ? '.' : ''}${cookie.domain.replace(/^\./, '').toLowerCase()}`
        const sessionCookie = platform === 'douyin' ? cookie.expirationDate === undefined || cookie.expirationDate === 0 : cookie.session || !cookie.expirationDate
        const expiry = sessionCookie ? 0 : Math.floor(cookie.expirationDate!)
        const fields = [domain, subdomains ? 'TRUE' : 'FALSE', cookie.path || '/', cookie.secure ? 'TRUE' : 'FALSE', String(expiry), cookie.name, cookie.value]
        if (fields.some(field => typeof field !== 'string' || /[\t\r\n\0]/.test(field))) throw storageFailure()
        if (cookie.sameSite !== undefined) lines.push(`${ATTRIBUTE_PREFIX}${JSON.stringify({ sameSite: cookie.sameSite })}`)
        lines.push(fields.join('\t'))
      }
      const text = `${lines.join('\n')}\n`
      const selected = parseCookies(text, platform, this.now())
      let payload = text
      if (protectionUsable(this.protection)) {
        const encrypted = this.protection.encryptString(text)
        if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw storageFailure()
        payload = `${JSON.stringify({ schemaVersion: ENCRYPTED_COOKIE_SCHEMA_VERSION, ciphertext: encrypted.toString('base64') })}\n`
      }
      if (Buffer.byteLength(payload, 'utf8') > MAX_COOKIE_PAYLOAD_BYTES) throw storageFailure()
      const directory = this.directory
      const target = this.target(platform)
      if (fs.existsSync(target)) assertRegularPath(target, false)
      temporary = containedPath(this.root, path.join(directory, `.${platform}-${randomUUID()}.tmp`))
      descriptor = fs.openSync(temporary, 'wx', 0o600)
      assertRegularPath(temporary, false)
      fs.writeFileSync(descriptor, payload, 'utf8')
      fs.fsyncSync(descriptor)
      fs.closeSync(descriptor)
      descriptor = undefined
      assertRegularPath(temporary, false)
      try { fs.renameSync(temporary, target) }
      catch (error) {
        // Windows readers and scanners can briefly prevent an atomic replacement.
        // Keep the old file; never unlink it to force a replacement through.
        if (['EPERM', 'EACCES', 'EBUSY'].includes(String((error as NodeJS.ErrnoException)?.code))) throw new CookieReplacementBusy()
        throw error
      }
      temporary = undefined
      assertRegularPath(target, false)
      onCommitted?.({
        text,
        cookies: selected,
        identity: readAccountIdentity(text),
        loginSource: readLoginSource(text),
        cookieScope: readCookieScope(text),
        youtubeKeepalive: readYoutubeKeepalive(text),
      })
      const { cookieCount, authKeysPresent } = this.summary(platform, selected, identity, loginSource, cookieScope, persistedYoutubeKeepalive)
      return { cookieCount, authKeysPresent }
    } catch (error) { throw error instanceof CookieReplacementBusy ? error : storageFailure() }
    finally {
      if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch { /* Ignore cleanup errors. */ } }
      if (temporary !== undefined) { try { fs.rmSync(temporary, { force: true }) } catch { /* Ignore cleanup errors. */ } }
    }
  }

  /** Bounded local persistence retry. This never repeats a platform login or account action. */
  async writeAsync(
    platform: LoginPlatform,
    cookies: BrowserCookie[],
    signal?: AbortSignal,
    current: () => boolean = () => true,
    identity?: BrowserAccountIdentity,
    loginSource?: LoginSource,
    cookieScope?: CookieScopeProvenance,
    youtubeKeepalive?: boolean,
  ): Promise<LoginResult> {
    return this.writeAsyncInternal(platform, cookies, signal, current, identity, loginSource, cookieScope, false, undefined, youtubeKeepalive)
  }

  private async writeAsyncInternal(
    platform: LoginPlatform,
    cookies: BrowserCookie[],
    signal: AbortSignal | undefined,
    current: () => boolean,
    identity: BrowserAccountIdentity | undefined,
    loginSource: LoginSource | undefined,
    cookieScope: CookieScopeProvenance | undefined,
    metadataOnly: boolean,
    onCommitted?: (snapshot: NonNullable<Awaited<ReturnType<CookieStore['read']>>>) => void,
    youtubeKeepalive?: boolean,
  ): Promise<LoginResult> {
    if (!isLoginPlatform(platform) || !Array.isArray(cookies) || cookies.length > 50_000
      || (loginSource !== undefined && loginSource !== 'official' && loginSource !== 'browser-import')
      || (cookieScope !== undefined && cookieScope !== 'verified' && cookieScope !== 'unverified')
      || (youtubeKeepalive !== undefined && typeof youtubeKeepalive !== 'boolean')) throw storageFailure()
    let snapshot: BrowserCookie[]
    try { snapshot = structuredClone(cookies) } catch { throw storageFailure() }
    let revision = this.revisions[platform]
    for (let attempt = 0; attempt < 6; attempt++) {
      if (signal?.aborted || !current() || revision !== this.revisions[platform]) throw storageFailure()
      try { return this.writeInternal(platform, snapshot, identity, loginSource, cookieScope, metadataOnly, onCommitted, youtubeKeepalive) }
      catch (error) {
        if (!(error instanceof CookieReplacementBusy) || attempt === 5) throw error
        revision++
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(storageFailure()) }
          const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, Math.min(40 * 2 ** attempt, 400))
          signal?.addEventListener('abort', abort, { once: true })
          if (signal?.aborted) abort()
        })
      }
    }
    throw storageFailure()
  }

  private isIdentityComplete(platform: LoginPlatform, identity?: BrowserAccountIdentity): boolean {
    if (!identity) return false
    return platform === 'huya' ? Boolean(identity.avatar && identity.nicknameVerified === true) : Boolean(identity.avatar)
  }

  /**
   * Add a display identity to a saved login that has none, or complete missing avatar / verified Huya nickname.
   * The credentials are written back unchanged, and only if nothing replaced them meanwhile.
   */
  async attachIdentity(platform: LoginPlatform, resolve: (cookies: BrowserCookie[]) => Promise<BrowserAccountIdentity | undefined>,
    current: () => boolean = () => true): Promise<boolean> {
    const result = await this.attachIdentityDetailed(platform, resolve, current)
    return result.updated
  }

  async attachIdentityDetailed(platform: LoginPlatform, resolve: (cookies: BrowserCookie[]) => Promise<BrowserAccountIdentity | undefined>,
    current: () => boolean = () => true): Promise<AttachIdentityResult> {
    if (!isLoginPlatform(platform)) throw storageFailure()
    const fileRevision = this.revisions[platform]
    const credRevision = this.credentialRevisions[platform]
    const loaded = await this.read(platform)
    if (fileRevision !== this.revisions[platform] || credRevision !== this.credentialRevisions[platform]) {
      return { updated: false, complete: false, settled: false, stale: true }
    }
    const known = loaded?.identity
    if (!loaded || !hasAuthenticationCookies(loaded.cookies, platform, this.now())) {
      return { updated: false, complete: false, settled: true }
    }
    if (this.isIdentityComplete(platform, known)) {
      return { updated: false, complete: true, settled: true }
    }
    const resolved = validAccountIdentity(await resolve(loaded.cookies.map(cookie => ({ ...cookie }))))
    if (!current() || fileRevision !== this.revisions[platform] || credRevision !== this.credentialRevisions[platform]) {
      return { updated: false, complete: false, settled: false, stale: true }
    }
    if (!resolved) {
      return { updated: false, complete: false, settled: false }
    }
    const cookieUid = platform === 'bilibili' || platform === 'huya' || platform === 'douyu'
      ? authenticationCookieUserId(loaded.cookies, platform, this.now())
      : undefined
    if (cookieUid !== undefined) {
      if (resolved.uid !== undefined && resolved.uid !== cookieUid) return { updated: false, complete: false, settled: false }
      if (known?.uid !== undefined && known.uid !== cookieUid) return { updated: false, complete: false, settled: false }
    }
    if (known?.uid !== undefined && resolved.uid !== undefined && known.uid !== resolved.uid) {
      return { updated: false, complete: false, settled: false }
    }
    let merged: BrowserAccountIdentity
    if (platform === 'huya') {
      const uid = resolved.uid ?? known?.uid ?? cookieUid
      const avatar = resolved.avatar ?? known?.avatar
      const hasVerifiedNew = resolved.nicknameVerified === true && Boolean(resolved.username.trim())
      const hasVerifiedOld = known?.nicknameVerified === true && Boolean(known.username.trim())
      const username = hasVerifiedNew
        ? resolved.username
        : hasVerifiedOld
          ? known!.username
          : (known?.username ?? resolved.username)
      const nicknameVerified = hasVerifiedNew || hasVerifiedOld
      merged = {
        username,
        ...(uid ? { uid } : {}),
        ...(avatar ? { avatar } : {}),
        ...(nicknameVerified ? { nicknameVerified: true } : {}),
      }
      const improved = !known
        || (!known.avatar && Boolean(merged.avatar))
        || (known.uid === undefined && merged.uid !== undefined)
        || (known.nicknameVerified !== true && merged.nicknameVerified === true)
        || (merged.nicknameVerified === true && merged.username !== known.username)
      if (!improved) {
        const complete = this.isIdentityComplete(platform, known)
        return { updated: false, complete, settled: complete }
      }
    } else {
      // A recorded non-Huya identity is only ever completed with an avatar, never swapped for another account.
      if (known && !resolved.avatar) return { updated: false, complete: false, settled: true }
      const uid = resolved.uid ?? known?.uid
      const avatar = resolved.avatar ?? known?.avatar
      merged = {
        username: resolved.username,
        ...(uid ? { uid } : {}),
        ...(avatar ? { avatar } : {}),
        ...(resolved.nicknameVerified !== undefined ? { nicknameVerified: resolved.nicknameVerified } : {}),
      }
    }
    if (!current() || fileRevision !== this.revisions[platform] || credRevision !== this.credentialRevisions[platform]) {
      return { updated: false, complete: false, settled: false, stale: true }
    }
    this.writeInternal(platform, loaded.cookies, merged, loaded.loginSource, loaded.cookieScope, true, undefined, loaded.youtubeKeepalive)
    const complete = this.isIdentityComplete(platform, merged)
    return { updated: true, complete, settled: platform === 'huya' ? complete : true }
  }

  /**
   * Conditionally persist a verified public Huya display nickname without bumping credentialRevision.
   * Requires both matching credentialRevision and matching auth cookie UID; never overwrites credentials.
   */
  async updateVerifiedHuyaNickname(
    uid: string,
    nickname: string,
    expectedCredentialRevision: number,
    current: () => boolean = () => true,
  ): Promise<boolean> {
    const cleanName = typeof nickname === 'string' ? nickname.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) : ''
    if (!cleanName || !/^[1-9][0-9]{0,19}$/.test(uid) || !Number.isSafeInteger(expectedCredentialRevision)) return false
    const fileRevision = this.revisions.huya
    if (expectedCredentialRevision !== this.credentialRevisions.huya || !current()) return false
    const loaded = await this.read('huya')
    if (!loaded || !current() || fileRevision !== this.revisions.huya || expectedCredentialRevision !== this.credentialRevisions.huya) return false
    if (!hasAuthenticationCookies(loaded.cookies, 'huya', this.now())) return false
    const cookieUid = authenticationCookieUserId(loaded.cookies, 'huya', this.now())
    if (!cookieUid || cookieUid !== uid) return false
    const known = loaded.identity
    if (known?.uid !== undefined && known.uid !== uid) return false
    if (known?.nicknameVerified === true && known.username === cleanName && known.uid === uid) return false
    const merged: BrowserAccountIdentity = {
      username: cleanName,
      uid,
      ...(known?.avatar ? { avatar: known.avatar } : {}),
      nicknameVerified: true,
    }
    this.writeInternal('huya', loaded.cookies, merged, loaded.loginSource, loaded.cookieScope, true)
    return true
  }

  private summary(
    platform: LoginPlatform,
    cookies: StoredCookie[],
    identity?: BrowserAccountIdentity,
    loginSource?: LoginSource,
    cookieScope?: CookieScopeProvenance,
    youtubeKeepalive?: boolean,
  ): PlatformLoginStatus {
    const known: readonly string[] = LOGIN_PLATFORMS[platform].authKeys
    const auth = cookies.filter(cookie => platform === 'douyin' ? isDouyinAuthenticationCookie(cookie, this.now())
      : platform === 'twitch' ? cookie.name === 'auth-token' && /^[A-Za-z0-9]{20,128}$/.test(cookie.value)
        : known.includes(cookie.name) && cookie.value.length > 0)
    const expiries = auth.map(cookie => cookie.expires).filter(expiry => expiry > 0)
    const present = new Set(auth.map(cookie => cookie.name))
    const loggedIn = hasAuthenticationCookies(cookies, platform, this.now())
    return { cookieCount: cookies.length, authKeysPresent: known.filter(key => present.has(key)), loggedIn,
      ...(loggedIn && loginSource ? { loginSource } : {}),
      ...(platform === 'youtube' && loggedIn && youtubeKeepalive === true ? { youtubeKeepalive: true } : {}),
      expiresAt: loggedIn && expiries.length ? Math.min(...expiries) : null, hasSessionCookies: auth.some(cookie => cookie.expires === 0),
      ...(platform === 'douyu' ? messageCredentialStatus(platformHeader(cookies, new URL('https://www.douyu.com/'))) : {}),
      ...(platform === 'bilibili' && loggedIn
        ? (() => {
            const status = bilibiliCredentialStatus(
              platformHeader(cookies, new URL('https://api.live.bilibili.com/msg/send')),
              platformHeader(cookies, new URL('https://api.bilibili.com/x/web-interface/nav')),
            )
            return {
              canSend: status.canSend,
              ...(status.missingCredentialFields ? { missingCredentialFields: status.missingCredentialFields } : {}),
            }
          })()
        : {}),
      ...(platform === 'huya' && loggedIn
        ? (() => {
            if (!huyaSendScopeTrusted(loginSource, cookieScope)) {
              return { canSend: false, missingCredentialFields: ['cookie_scope'] }
            }
            const selected = new Map(
              selectedCookies(cookies, new URL('https://cdnws.api.huya.com/'))
                .filter(cookie => cookie.value.length > 0 && !/[^\x21-\x7e]|;/.test(cookie.value) && !/^(null|undefined)$/i.test(cookie.value))
                .map(cookie => [cookie.name, cookie.value]),
            )
            const missing: string[] = []
            if (!/^[1-9][0-9]{0,19}$/.test(selected.get('udb_uid') ?? '')) missing.push('udb_uid')
            if (!selected.has('udb_biztoken')) missing.push('udb_biztoken')
            return {
              canSend: missing.length === 0,
              ...(missing.length > 0 ? { missingCredentialFields: missing } : {}),
            }
          })()
        : {}),
      ...(identity
        ? {
            nickname: platform === 'huya' && identity.nicknameVerified !== true ? HUYA_NEUTRAL_ACCOUNT_NAME : identity.username,
            ...(identity.avatar ? { avatar: identity.avatar } : {}),
          }
        : {}),
      // Douyu keeps the current display name in its own cookie; a recorded identity adds the avatar.
      ...(platform === 'douyu' && loggedIn ? douyuNickname(cookies) : {}) }
  }

  /** Retry boundedly when only a metadata-only write (e.g. freshness rotation) interleaved with status read. */
  private async readStableForStatus(platform: LoginPlatform): Promise<Awaited<ReturnType<CookieStore['read']>>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fileRevision = this.revisions[platform]
      const credRevision = this.credentialRevisions[platform]
      try {
        const loaded = await this.read(platform)
        if (credRevision !== this.credentialRevisions[platform]) throw storageFailure()
        if (fileRevision === this.revisions[platform]) return loaded
      } catch (error) {
        if (attempt < 2 && credRevision === this.credentialRevisions[platform] && fileRevision !== this.revisions[platform]) {
          continue
        }
        throw error
      }
      if (attempt === 2) throw storageFailure()
    }
    throw storageFailure()
  }

  async status(): Promise<LoginStatus> {
    return Object.fromEntries(await Promise.all((Object.keys(LOGIN_PLATFORMS) as LoginPlatform[]).map(async platform => {
      const loaded = await this.readStableForStatus(platform)
      return [platform, this.summary(platform, loaded?.cookies ?? [], loaded?.identity, loaded?.loginSource, loaded?.cookieScope, loaded?.youtubeKeepalive)]
    }))) as LoginStatus
  }

  /** Main-only identity lookup for matching imported Douyu accounts, including expired sessions. */
  async savedUserId(platform: CookieHeaderPlatform): Promise<string | undefined> {
    const loaded = await this.read(platform)
    return loaded?.identity?.uid ?? authenticationCookieUserId(loaded?.cookies ?? [], platform, this.now())
  }

  /** Inject only into an isolated main-owned session; no credential values are returned. */
  async injectYoutubeCookies(target: YoutubeCookieSession): Promise<void> {
    return this.injectCookies('youtube', target)
  }

  /** The caller owns the isolated target; cookie values never cross the renderer bridge. */
  async injectCookies(platform: LoginPlatform, target: LoginCookieSession, current: () => boolean = () => true): Promise<void> {
    try {
      if (!isLoginPlatform(platform) || !current()) throw storageFailure()
      const revision = this.revisions[platform]
      const loaded = await this.read(platform)
      if (!loaded || !hasAuthenticationCookies(loaded.cookies, platform, this.now())) throw storageFailure()
      for (const cookie of loaded.cookies) {
        if (revision !== this.revisions[platform] || !current()) throw storageFailure()
        await target.cookies.set({
          url: `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path}`,
          ...(cookie.subdomains ? { domain: `.${cookie.domain}` } : {}),
          path: cookie.path, name: cookie.name, value: cookie.value, secure: cookie.secure,
          httpOnly: cookie.httpOnly, ...(cookie.expires ? { expirationDate: cookie.expires } : {}),
          ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
        })
      }
      if (revision !== this.revisions[platform] || !current()) throw storageFailure()
    } catch { throw storageFailure() }
  }

  /** Restore only live-origin cookies into the controller's isolated, transient login session. */
  async injectDouyinCookies(target: LoginCookieSession, current: () => boolean = () => true): Promise<void> {
    try {
      const revision = this.revisions.douyin
      const loaded = await this.read('douyin')
      if (!current() || revision !== this.revisions.douyin) throw storageFailure()
      if (!loaded || !hasAuthenticationCookies(loaded.cookies, 'douyin', this.now())) return
      for (const cookie of loaded.cookies.filter(cookie => scopedCookies([cookie], new URL(LOGIN_PLATFORMS.douyin.url)).length > 0)) {
        if (!current() || revision !== this.revisions.douyin) throw storageFailure()
        await target.cookies.set({
          url: LOGIN_PLATFORMS.douyin.url,
          ...(cookie.subdomains ? { domain: `.${cookie.domain}` } : {}),
          path: cookie.path, name: cookie.name, value: cookie.value, secure: cookie.secure, httpOnly: cookie.httpOnly,
          ...(cookie.expires ? { expirationDate: cookie.expires } : {}),
        })
      }
      if (!current() || revision !== this.revisions.douyin) throw storageFailure()
    } catch { throw storageFailure() }
  }

  async readHuyaSendCredentials(): Promise<HuyaSendCredentialSnapshot> {
    let loaded: Awaited<ReturnType<CookieStore['read']>>
    let fileRevision = 0
    let credentialRevision = 0
    for (let attempt = 0; attempt < 3; attempt++) {
      fileRevision = this.revisions.huya
      credentialRevision = this.credentialRevisions.huya
      try {
        loaded = await this.read('huya')
      } catch (error) {
        // Retry ONLY when a metadata-only write (e.g. nickname update) bumped fileRevision while credentialRevision stayed unchanged.
        if (attempt < 2 && credentialRevision === this.credentialRevisions.huya && fileRevision !== this.revisions.huya) {
          continue
        }
        throw error
      }
      if (credentialRevision !== this.credentialRevisions.huya) throw storageFailure()
      if (fileRevision === this.revisions.huya) break
      if (attempt === 2) throw storageFailure()
    }
    if (!loaded) {
      return {
        checkLoginHeader: '',
        sendHeader: '',
        hasCheckAuth: false,
        hasSendAuth: false,
        scopeTrusted: false,
        cookieUid: null,
        expiresAtMs: null,
        credentialRevision,
        fileRevision,
      }
    }
    const checkUrl = new URL(LOGIN_PLATFORMS.huya.apiUrl)
    const sendUrl = new URL('https://cdnws.api.huya.com/')
    const scopeTrusted = huyaSendScopeTrusted(loaded.loginSource, loaded.cookieScope)
    const validAuthCookie = (cookie: StoredCookie): boolean =>
      cookie.value.length > 0 && cookie.value.length <= 32_768
      && !/[\x00-\x20\x7f;]/.test(cookie.value) && !/^(null|undefined)$/i.test(cookie.value)
    const checkSelected = selectedCookies(loaded.cookies, checkUrl).filter(validAuthCookie)
    const sendSelected = scopeTrusted ? selectedCookies(loaded.cookies, sendUrl).filter(validAuthCookie) : []
    const checkMap = new Map(checkSelected.map(cookie => [cookie.name, cookie]))
    const sendMap = new Map(sendSelected.map(cookie => [cookie.name, cookie]))
    const checkUidCookie = checkMap.get('udb_uid')
    const checkTokenCookie = checkMap.get('udb_biztoken')
    const sendUidCookie = sendMap.get('udb_uid')
    const sendTokenCookie = sendMap.get('udb_biztoken')
    const checkUid = checkUidCookie && /^[1-9][0-9]{0,19}$/.test(checkUidCookie.value) ? checkUidCookie.value : null
    const hasCheckAuth = Boolean(checkUid && checkTokenCookie)
    const sendUid = sendUidCookie && /^[1-9][0-9]{0,19}$/.test(sendUidCookie.value) ? sendUidCookie.value : null
    const hasSendAuth = Boolean(
      scopeTrusted
      && hasCheckAuth
      && sendUid
      && sendTokenCookie
      && sendUid === checkUid
      && sendTokenCookie.value === checkTokenCookie!.value,
    )
    const authCookies: StoredCookie[] = []
    if (checkUidCookie) authCookies.push(checkUidCookie)
    if (checkTokenCookie) authCookies.push(checkTokenCookie)
    if (scopeTrusted) {
      if (sendUidCookie) authCookies.push(sendUidCookie)
      if (sendTokenCookie) authCookies.push(sendTokenCookie)
    }
    const finiteExpiries = authCookies.map(cookie => cookie.expires).filter(expiry => expiry > 0)
    const expiresAtMs = finiteExpiries.length > 0 ? Math.min(...finiteExpiries) * 1000 : null
    return {
      checkLoginHeader: platformHeader(loaded.cookies, checkUrl),
      sendHeader: scopeTrusted ? platformHeader(loaded.cookies, sendUrl) : '',
      hasCheckAuth,
      hasSendAuth,
      scopeTrusted,
      cookieUid: checkUid,
      expiresAtMs,
      credentialRevision,
      fileRevision,
      ...(loaded.identity ? { savedIdentity: { ...loaded.identity } } : {}),
    }
  }

  async cookieHeader(platform: CookieHeaderPlatform, requestUrl?: string): Promise<string> {
    if (!Object.hasOwn(HEADER_HOSTS, platform)) throw storageFailure()
    if (platform === 'douyin' && (!requestUrl || /[\\\x00-\x20\x7f]/.test(requestUrl))) throw storageFailure()
    let target: URL
    try { target = new URL(requestUrl ?? (platform === 'douyin' ? LOGIN_PLATFORMS.douyin.url : LOGIN_PLATFORMS[platform].apiUrl)) } catch { throw storageFailure() }
    if (target.protocol !== 'https:' || target.username || target.password || target.port
      || !HEADER_HOSTS[platform].includes(target.hostname)) throw storageFailure()
    if (platform === 'douyin' && (target.hash || !(target.pathname === '/' || /^\/[1-9][0-9]{0,19}\/?$/.test(target.pathname)
      || target.pathname === '/webcast/room/web/enter/' || target.pathname === '/webcast/im/fetch/'
      || target.pathname === '/webcast/user/me/' || target.pathname === '/webcast/room/chat/'
      || target.pathname === '/webcast/web/feed/follow/'))) throw storageFailure()
    const revision = this.revisions[platform]
    const loaded = await this.read(platform)
    if (revision !== this.revisions[platform]) throw storageFailure()
    if (platform === 'huya' && (target.hostname === 'cdnws.api.huya.com' || target.hostname === 'match.huya.com')
      && !huyaSendScopeTrusted(loaded?.loginSource, loaded?.cookieScope)) {
      return ''
    }
    return platformHeader(loaded?.cookies ?? [], target)
  }

  async twitchAuthorization(requestUrl: string = LOGIN_PLATFORMS.twitch.apiUrl): Promise<string> {
    if (typeof requestUrl !== 'string' || /[\\\x00-\x20\x7f]/.test(requestUrl)) throw storageFailure()
    let target: URL
    try { target = new URL(requestUrl) } catch { throw storageFailure() }
    if (target.protocol !== 'https:' || target.username || target.password || target.port
      || target.hostname !== 'gql.twitch.tv' || target.pathname !== '/gql' || target.search || target.hash) throw storageFailure()
    const revision = this.revisions.twitch
    const loaded = await this.read('twitch')
    if (revision !== this.revisions.twitch) throw storageFailure()
    const token = twitchAuthToken(loaded?.cookies ?? [], this.now())
    return token ? `OAuth ${token}` : ''
  }

  /**
   * Serialized read-only YouTube cookie snapshot for in-memory HTTP reads (e.g. subscriptions import).
   * Shares the exact same queue as yt-dlp extraction and rotation, never writes back to disk,
   * never mutates stored auth cookies, and exposes waiter depth so readers can yield to playback.
   */
  async withYoutubeReadOnlyCookies<T>(
    callback: (
      cookies: BrowserCookie[],
      controls: { hasPendingWaiters(): boolean; signal?: AbortSignal },
    ) => Promise<T>,
    current: () => boolean = () => true,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (!current()) throw storageFailure()
    const releaseLock = await this.acquireYoutubeCookieQueue(signal)
    try {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (!current()) throw storageFailure()
      const revision = this.revisions.youtube
      const loaded = await this.read('youtube')
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (!current() || revision !== this.revisions.youtube) throw storageFailure()
      const now = this.now()
      const snapshot = loaded && hasAuthenticationCookies(loaded.cookies, 'youtube', now)
        ? loaded.cookies.map(cookie => ({
            domain: cookie.subdomains ? `.${cookie.domain}` : cookie.domain,
            hostOnly: !cookie.subdomains,
            path: cookie.path,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            ...(cookie.expires > 0 ? { expirationDate: cookie.expires } : { session: true }),
            ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
            name: cookie.name,
            value: cookie.value,
          }))
        : []
      return await callback(snapshot, {
        hasPendingWaiters: () => this.youtubeCookieQueueDepth > 1,
        ...(signal ? { signal } : {}),
      })
    } finally {
      releaseLock()
    }
  }

  private async acquireYoutubeCookieQueue(signal?: AbortSignal): Promise<() => void> {
    let release!: () => void
    const tail = new Promise<void>(resolve => { release = resolve })
    const previous = this.youtubeCookieQueue
    this.youtubeCookieQueue = tail
    this.youtubeCookieQueueDepth++
    let released = false
    const releaseLock = () => {
      if (released) return
      released = true
      this.youtubeCookieQueueDepth = Math.max(0, this.youtubeCookieQueueDepth - 1)
      release()
    }
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          let settled = false
          const onAbort = () => {
            if (settled) return
            settled = true
            // Keep later waiters queued behind `previous` so they never overlap the active holder.
            void previous.finally(releaseLock)
            reject(new DOMException('Aborted', 'AbortError'))
          }
          if (signal.aborted) { onAbort(); return }
          signal.addEventListener('abort', onAbort, { once: true })
          void previous.then(() => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      } else {
        await previous
      }
    } catch (error) {
      if (!signal?.aborted) releaseLock()
      throw error
    }
    return releaseLock
  }

  /**
   * Serialized YouTube freshness-cookie rotation for background keepalive.
   * When `skipIfBusy` is true, immediately skips if any extraction or rotation owns/waits on the queue.
   * Never deletes authentication cookies and never bumps credentialRevision.
   */
  async rotateYoutubeCookies(
    rotate: YoutubeCookieRotationHook,
    options: { skipIfBusy?: boolean; current?: () => boolean; signal?: AbortSignal } = {},
  ): Promise<'rotated' | 'unchanged' | 'skipped'> {
    const current = options.current ?? (() => true)
    const signal = options.signal
    if (signal?.aborted || !current()) return 'skipped'
    if (options.skipIfBusy && this.youtubeCookieQueueDepth > 0) return 'skipped'
    let releaseLock: () => void
    try {
      releaseLock = await this.acquireYoutubeCookieQueue(signal)
    } catch {
      return 'skipped'
    }
    try {
      if (signal?.aborted || !current()) return 'skipped'
      const revision = this.revisions.youtube
      let loaded: Awaited<ReturnType<CookieStore['read']>>
      try {
        loaded = await this.read('youtube')
      } catch {
        return 'skipped'
      }
      if (!loaded || revision !== this.revisions.youtube || signal?.aborted || !current()) return 'skipped'
      const now = this.now()
      if (!hasAuthenticationCookies(loaded.cookies, 'youtube', now)) return 'skipped'
      const loginSource = effectiveYoutubeLoginSource(loaded.loginSource, loaded.identity)
      const updated = await rotate({
        cookies: loaded.cookies.map(cookie => ({ ...cookie })),
        loginSource,
        keepalive: loaded.youtubeKeepalive === true,
        signal,
      })
      if (!updated || !Array.isArray(updated) || signal?.aborted || !current() || revision !== this.revisions.youtube) {
        return 'unchanged'
      }
      const afterNow = this.now()
      if (!hasAuthenticationCookies(updated, 'youtube', afterNow)) return 'unchanged'
      if (cookieListSignature(updated) === cookieListSignature(loaded.cookies)) return 'unchanged'
      try {
        await this.writeAsyncInternal('youtube', updated, signal, () => current() && !signal?.aborted, loaded.identity, loaded.loginSource, loaded.cookieScope, true, undefined, loaded.youtubeKeepalive)
        return 'rotated'
      } catch {
        return 'unchanged'
      }
    } finally {
      releaseLock()
    }
  }

  async withTemporaryCookies<T>(
    platform: 'youtube',
    callback: (file?: string, controls?: TemporaryCookieControls) => Promise<T>,
    currentOrSignal: (() => boolean) | AbortSignal = () => true,
    signalArg?: AbortSignal,
    beforeMaterialize?: YoutubeCookieRotationHook,
  ): Promise<T> {
    const current = typeof currentOrSignal === 'function' ? currentOrSignal : () => true
    const signal = typeof currentOrSignal === 'function' ? signalArg : currentOrSignal
    if (platform !== 'youtube') throw storageFailure()
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (!current()) throw storageFailure()

    // Serialize authenticated YouTube extractions so rotated cookies chain cleanly
    // instead of racing on the same Gaia session tokens or dropping write-backs.
    const releaseLock = await this.acquireYoutubeCookieQueue(signal)

    let revision = this.revisions.youtube
    const cleanupRetryMs = [25, 50, 100, 200, 400] as const
    const transientRmCodes = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])
    let directory: string | undefined
    let temporary: string | undefined
    let loaded: Awaited<ReturnType<CookieStore['read']>>
    let invalidated = false
    let allowAuthLoss = true
    let syncedOutcome: { hadAuth: boolean; hasAuth: boolean; stale?: boolean } | undefined
    let pendingRetry: {
      cookies: BrowserCookie[]
      identity?: BrowserAccountIdentity
      loginSource?: LoginSource
      cookieScope?: CookieScopeProvenance
      youtubeKeepalive?: boolean
      expectedRevision: number
      metadataOnly: boolean
      allowAuthLoss: boolean
    } | undefined
    const cleanupSync = () => {
      if (!directory) return
      try {
        if (!fs.existsSync(directory)) { directory = undefined; return }
        containedPath(this.root, directory)
        assertRegularPath(directory, true)
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
        directory = undefined
      } catch { /* Never log or mask exit errors. */ }
    }
    // A normal app exit also removes a copy held by an interrupted extraction or persistent AV lock.
    const onExit = () => { cleanupSync() }
    const cleanupAsync = async () => {
      if (!directory) return
      const target = directory
      for (let attempt = 0; ; attempt++) {
        try {
          if (!fs.existsSync(target)) { directory = undefined; return }
          containedPath(this.root, target)
          assertRegularPath(target, true)
          await fs.promises.rm(target, { recursive: true, force: true })
          directory = undefined
          return
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          const delay = cleanupRetryMs[attempt]
          if (delay !== undefined && code !== undefined && transientRmCodes.has(code)) {
            await new Promise<void>(resolve => setTimeout(resolve, delay))
            continue
          }
          // Transient Windows handle locks must never overwrite the callback's outcome or leak paths.
          if (directory && fs.existsSync(directory)) process.once('exit', onExit)
          return
        }
      }
    }
    const resetTemporary = () => {
      if (!temporary || !directory || !loaded || invalidated) return
      let replacement: string | undefined
      let descriptor: number | undefined
      try {
        containedPath(this.root, directory)
        assertRegularPath(directory, true)
        containedPath(this.root, temporary)
        replacement = containedPath(this.root, path.join(directory, `cookies-${randomUUID()}.tmp`))
        descriptor = fs.openSync(replacement, 'wx', 0o600)
        assertRegularPath(replacement, false)
        fs.writeFileSync(descriptor, loaded.text, 'utf8')
        fs.fsyncSync(descriptor)
        fs.closeSync(descriptor)
        descriptor = undefined
        fs.renameSync(replacement, temporary)
        replacement = undefined
        syncedOutcome = undefined
      } catch { /* Best-effort rebuild after killed child; never leak paths. */ }
      finally {
        if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch { /* Ignore close errors. */ } }
        if (replacement !== undefined) { try { fs.rmSync(replacement, { force: true }) } catch { /* Ignore temp cleanup errors. */ } }
      }
    }
    const syncTemporary = (): { hadAuth: boolean; hasAuth: boolean; stale?: boolean } => {
      if (syncedOutcome) return syncedOutcome
      const now = this.now()
      const hadAuth = Boolean(loaded && hasAuthenticationCookies(loaded.cookies, 'youtube', now))
      const stale = revision !== this.revisions.youtube || !current()
      let hasAuth = hadAuth && !invalidated
      if (!temporary || !loaded || stale) {
        syncedOutcome = { hadAuth, hasAuth: stale ? hadAuth : hasAuth, ...(stale ? { stale: true } : {}) }
        return syncedOutcome
      }
      try {
        containedPath(this.root, temporary)
        assertRegularPath(temporary, false)
        const stat = fs.lstatSync(temporary)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_COOKIE_PLAINTEXT_BYTES) {
          syncedOutcome = { hadAuth, hasAuth }
          return syncedOutcome
        }
        const nextText = fs.readFileSync(temporary, 'utf8')
        if (!invalidated && nextText === loaded.text) {
          syncedOutcome = { hadAuth, hasAuth: hadAuth }
          return syncedOutcome
        }
        const merged = parseYtDlpCookies(nextText, now, loaded.cookies, invalidated)
        if (!merged) {
          if (invalidated && revision === this.revisions.youtube && current()) {
            const stripped = loaded.cookies.filter(cookie => cookie.name !== 'LOGIN_INFO')
            try {
              this.writeInternal('youtube', stripped, undefined, undefined, undefined, false)
              revision = this.revisions.youtube
            } catch (error) {
              if (error instanceof CookieReplacementBusy) {
                pendingRetry = { cookies: stripped, expectedRevision: this.revisions.youtube, metadataOnly: false, allowAuthLoss: true }
              }
            }
            hasAuth = false
          }
          syncedOutcome = { hadAuth, hasAuth }
          return syncedOutcome
        }
        hasAuth = hasAuthenticationCookies(merged, 'youtube', now)
        // Refuse to commit an auth-losing temp file when the caller did not authorize auth loss.
        if (hadAuth && !hasAuth && !invalidated && !allowAuthLoss) {
          syncedOutcome = { hadAuth, hasAuth: true }
          return syncedOutcome
        }
        if ((invalidated || cookieListSignature(merged) !== cookieListSignature(loaded.cookies))
          && revision === this.revisions.youtube && current()) {
          const nextIdentity = hasAuth ? loaded.identity : undefined
          const nextSource = hasAuth ? loaded.loginSource : undefined
          const nextScope = hasAuth ? loaded.cookieScope : undefined
          const nextKeepalive = hasAuth ? loaded.youtubeKeepalive : undefined
          const authPreserved = hadAuth && hasAuth
          try {
            this.writeInternal('youtube', merged, nextIdentity, nextSource, nextScope, authPreserved, undefined, nextKeepalive)
            revision = this.revisions.youtube
          } catch (error) {
            if (error instanceof CookieReplacementBusy) {
              pendingRetry = {
                cookies: merged,
                identity: nextIdentity,
                loginSource: nextSource,
                cookieScope: nextScope,
                youtubeKeepalive: nextKeepalive,
                expectedRevision: this.revisions.youtube,
                metadataOnly: authPreserved,
                allowAuthLoss: invalidated || allowAuthLoss,
              }
            }
          }
        }
      } catch { /* Interrupted or busy local sync must never mask extraction results or leak paths. */ }
      syncedOutcome = { hadAuth, hasAuth }
      return syncedOutcome
    }
    const checkpoint = (): ((options?: { keep?: boolean; allowAuthLoss?: boolean }) => void) => {
      if (!temporary || !loaded) return () => {}
      let snapshot: string | undefined
      let snapshotHasAuth = false
      try {
        containedPath(this.root, temporary)
        assertRegularPath(temporary, false)
        const stat = fs.lstatSync(temporary)
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_COOKIE_PLAINTEXT_BYTES) {
          snapshot = fs.readFileSync(temporary, 'utf8')
          const now = this.now()
          const parsed = parseYtDlpCookies(snapshot, now, loaded.cookies, false)
          snapshotHasAuth = Boolean(parsed && hasAuthenticationCookies(parsed, 'youtube', now))
        }
      } catch { return () => {} }
      let finished = false
      return (options?: { keep?: boolean; allowAuthLoss?: boolean }) => {
        if (finished || snapshot === undefined || !temporary || !loaded) return
        finished = true
        const keep = options?.keep ?? true
        const checkpointAllowAuthLoss = options?.allowAuthLoss ?? false
        const restore = () => {
          try {
            containedPath(this.root, temporary!)
            assertRegularPath(temporary!, false)
            fs.writeFileSync(temporary!, snapshot!, { encoding: 'utf8', mode: 0o600 })
            syncedOutcome = undefined
          } catch { /* Keep extraction non-fatal if the temporary file is already gone. */ }
        }
        if (!keep) { restore(); return }
        if (!checkpointAllowAuthLoss && snapshotHasAuth) {
          try {
            containedPath(this.root, temporary)
            assertRegularPath(temporary, false)
            const stat = fs.lstatSync(temporary)
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_COOKIE_PLAINTEXT_BYTES) { restore(); return }
            const currentText = fs.readFileSync(temporary, 'utf8')
            const now = this.now()
            const parsed = parseYtDlpCookies(currentText, now, loaded.cookies, false)
            if (!parsed || !hasAuthenticationCookies(parsed, 'youtube', now)) { restore(); return }
          } catch { restore(); return }
        }
        syncedOutcome = undefined
      }
    }
    try {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (!current()) throw storageFailure()
      revision = this.revisions.youtube
      try {
        loaded = await this.read(platform)
        if (revision !== this.revisions.youtube) throw storageFailure()
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        if (!current()) throw storageFailure()
        if (beforeMaterialize && loaded && hasAuthenticationCookies(loaded.cookies, 'youtube', this.now())) {
          const loginSource = effectiveYoutubeLoginSource(loaded.loginSource, loaded.identity)
          let rotated: BrowserCookie[] | null | undefined
          try {
            rotated = await beforeMaterialize({
              cookies: loaded.cookies.map(cookie => ({ ...cookie })),
              loginSource,
              keepalive: loaded.youtubeKeepalive === true,
              signal,
            })
          } catch {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
            if (!current()) throw storageFailure()
            rotated = undefined
          }
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
          if (revision !== this.revisions.youtube || !current()) throw storageFailure()
          if (rotated && Array.isArray(rotated)
            && hasAuthenticationCookies(rotated, 'youtube', this.now())
            && cookieListSignature(rotated) !== cookieListSignature(loaded.cookies)) {
            const credRevBefore = this.credentialRevisions.youtube
            let committedSnapshot: Awaited<ReturnType<CookieStore['read']>>
            let committedRevision: number | undefined
            try {
              await this.writeAsyncInternal(
                'youtube',
                rotated,
                signal,
                () => current() && !signal?.aborted,
                loaded.identity,
                loaded.loginSource,
                loaded.cookieScope,
                true,
                snapshot => {
                  committedSnapshot = snapshot
                  committedRevision = this.revisions.youtube
                },
                loaded.youtubeKeepalive,
              )
              if (!committedSnapshot || committedRevision === undefined) throw storageFailure()
              if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
              if (!current() || committedRevision !== this.revisions.youtube || credRevBefore !== this.credentialRevisions.youtube) {
                throw storageFailure()
              }
              revision = committedRevision
              loaded = committedSnapshot
            } catch (error) {
              if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
              if (committedSnapshot) throw storageFailure()
              if (!current() || credRevBefore !== this.credentialRevisions.youtube) throw storageFailure()
              if (error instanceof CookieReplacementBusy) {
                revision = this.revisions.youtube
              } else {
                throw storageFailure()
              }
            }
          }
        }
        if (loaded?.cookies.length) {
          const parent = this.directory
          directory = fs.mkdtempSync(path.join(parent, 'yt-dlp-'))
          containedPath(this.root, directory)
          assertRegularPath(directory, true)
          temporary = containedPath(this.root, path.join(directory, 'cookies.txt'))
          const descriptor = fs.openSync(temporary, 'wx', 0o600)
          try {
            assertRegularPath(temporary, false)
            fs.writeFileSync(descriptor, loaded.text, 'utf8')
            fs.fsyncSync(descriptor)
          } finally { fs.closeSync(descriptor) }
          assertRegularPath(temporary, false)
          process.once('exit', onExit)
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error
        throw storageFailure()
      }
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (revision !== this.revisions.youtube || !current()) throw storageFailure()
      if (!temporary) {
        // Anonymous extraction has no cookie file to rotate or sync; release the queue immediately.
        releaseLock()
        return await callback(undefined, undefined)
      }
      const controls: TemporaryCookieControls = {
        invalidate: () => { invalidated = true; allowAuthLoss = true; syncedOutcome = undefined },
        sync: syncTemporary,
        reset: resetTemporary,
        checkpoint,
        setAllowAuthLoss: (allowed: boolean) => { allowAuthLoss = allowed; syncedOutcome = undefined },
      }
      return await callback(temporary, controls)
    } finally {
      process.removeListener('exit', onExit)
      syncTemporary()
      if (pendingRetry
        && pendingRetry.expectedRevision === this.revisions.youtube
        && current()
        && (pendingRetry.allowAuthLoss || hasAuthenticationCookies(pendingRetry.cookies, 'youtube', this.now()))) {
        try {
          await this.writeAsyncInternal(
            'youtube',
            pendingRetry.cookies,
            undefined,
            current,
            pendingRetry.identity,
            pendingRetry.loginSource,
            pendingRetry.cookieScope,
            pendingRetry.metadataOnly,
            undefined,
            pendingRetry.youtubeKeepalive,
          )
        } catch { /* Never mask extraction results on transient storage errors. */ }
      }
      try { await cleanupAsync() } finally { releaseLock() }
    }
  }

  logout(platform: LoginPlatform): void {
    try {
      if (!isLoginPlatform(platform)) throw storageFailure()
      this.revisions[platform]++
      this.credentialRevisions[platform]++
      const budget: SyncRetryBudget = { remainingMs: MAX_SYNC_RETRY_BUDGET_MS }
      const wipeRemaining = { entries: MAX_PROFILE_WIPE_ENTRIES }
      this.removeCredentialFile(platform, budget)
      let failure: unknown
      // Only platforms that isolate/reset their profile on next login can safely tolerate a busy profile directory.
      const allowDeferredProfileLock = isDisposableLoginProfilePlatform(platform)
      for (const browser of ['chrome', 'edge', 'firefox'] as const) {
        const canonical = this.profileDirectory(platform, browser)
        const parent = path.dirname(canonical)
        try {
          if (!this.existingProfileParent(parent)) continue
          if (isDisposableLoginProfilePlatform(platform)) this.sweepFallbackProfiles(platform, parent, wipeRemaining)
          const status = this.removeProfileDirectory(parent, platform, { budget, wipeRemaining })
          if (status === 'busy' && !allowDeferredProfileLock) failure ??= storageFailure()
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) throw failure
    } catch { throw storageFailure() }
  }
}
