/**
 * Self-contained Huya plain-text danmaku sender & color privilege verifier (`fy1.platform-huya`).
 * Full behavioral parity with Fy1Sync's `server/huya/messageSender.ts`:
 * - Uses `ctx.auth.getPlatformCredentials('huya')` (`HuyaSendCredentialSnapshot`)
 * - Enforces `scopeTrusted`, `hasCheckAuth`, `hasSendAuth`, auth revision & expiry checks, and cooldowns
 * - Supports both match rooms (`match.huya.com`) and normal streamer rooms (short-lived WS privilege query)
 * - Issues HMAC-signed opaque `echoKey` & `verifiedIdentity()` shared with live danmaku receive sessions
 * - Guarantees zero socket/timer leaks on abort, timeout, invalidation, or `dispose()`.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto'
import type {
  PluginAuthContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketAuthGuard,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import {
  abortable,
  asRecord,
  diagnosticDetails,
  HUYA_ORIGIN,
  HUYA_PLATFORM_ID,
  HUYA_REFERER,
  HUYA_USER_AGENT,
  isPlainObject,
  positiveId,
  toUint8Array,
} from './constants'
import type { HuyaVerifiedIdentity } from './danmakuProtocol'
import {
  buildDefaultHuyaColorPalette,
  decodeHuyaSendFrame,
  encodeHuyaGetBadgeItemRequest,
  encodeHuyaGetFansSignRequest,
  encodeHuyaQueryBadgeInfoListRequest,
  encodeHuyaSendMessageRequest,
  encodeHuyaVerifyCookieRequest,
  HUYA_DEFAULT_COLOR,
  HUYA_NORMAL_COLOR_DEFINITIONS,
  HUYA_SEND_COOLDOWN_MS,
  HUYA_WS_URL,
  huyaMessageColor,
  huyaMessageRoom,
  huyaMessageText,
  isValidRgb24Color,
  MAX_HUYA_COOKIE_BYTES,
  rgbIntToHex,
  type DanmakuColorOption,
  type DanmakuColorPalette,
  type HuyaBadgeInfo,
  type HuyaMessageInput,
  type HuyaMessageOutcome,
  type HuyaSendFrame,
  type HuyaSendState,
} from './danmakuSendProtocol'
import { parseHuyaSendRoom, type HuyaSendRoomInfo } from './sendRoomParser'

const CHECK_LOGIN_URL = 'https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin'
const CHECK_NICK_URL = 'https://l.huya.com/udb_web/udbport2.php?m=HuyaOutside&do=checkUserNick'
const MATCH_MEDAL_CONFIG_URL = 'https://match.huya.com/match/teambadge/queryTeamMedalConfig'
const MATCH_USER_MEDAL_LIST_URL = 'https://match.huya.com/match/teambadge/queryUserTeamMedalList'
const TIMEOUT_MS = 15_000
const WS_TIMEOUT_MS = 8_000
const RATE_LIMIT_COOLDOWN_MS = 15_000
const STATE_CACHE_MS = 120_000
const STATE_FAILURE_CACHE_MS = 2_500
const COLOR_PALETTE_CACHE_MS = 120_000
const MAX_COLOR_PALETTES = 64
const VERIFIED_IDENTITY_MAX_MS = 10 * 60_000
const LAST_AUTHENTICATED_GRACE_MS = 10 * 60_000
const NICKNAME_LOOKUP_TIMEOUT_MS = 3_000
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'

export interface HuyaSendCredentialSnapshot {
  readonly checkLoginHeader: string
  readonly sendHeader: string
  readonly hasCheckAuth: boolean
  readonly hasSendAuth: boolean
  readonly scopeTrusted: boolean
  readonly cookieUid: string | null
  readonly expiresAtMs: number | null
  readonly credentialRevision: number
  readonly fileRevision: number
  readonly savedIdentity?: {
    readonly username: string
    readonly uid?: string
    readonly avatar?: string
    readonly nicknameVerified?: boolean
  }
}

export interface HuyaMessageSenderDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
    openSocket?(input: PluginNetSocketRequest): Promise<PluginNetSocketHandle>
  }
  readonly auth?: Pick<PluginAuthContext, 'getStatus' | 'getCookieHeader' | 'getPlatformCredentials'>
  readonly now?: () => number
  readonly userAgent?: string
  readonly disablePublicProfileLookup?: boolean
}

const HUYA_WS_COOKIE_ALLOWLIST = new Set([
  'udb_uid',
  'udb_biztoken',
  'udb_passdata',
  'udb_oar',
  'udb_n',
  'yyuid',
  'username',
  'hy_uid',
  'guid',
  '__yamid_tt1',
  '__yamid_new',
])

const ALLOWED_FAILURE_CODES = new Set([
  'aborted',
  'timeout',
  'connection-timeout',
  'dns-failed',
  'connection-refused',
  'connection-reset',
  'tls-certificate',
  'tls-failed',
  'proxy-unreachable',
  'proxy-rejected',
  'huya-state-error',
  'huya-send-error',
  'huya-invalid-credentials',
  'huya-ambiguous-credentials',
  'huya-invalid-payload',
  'huya-unexpected-destination',
  'huya-identity-http-error',
  'huya-room-http-error',
  'huya-room-invalid',
  'huya-room-locked',
  'huya-send-channel-unavailable',
  'huya-account-changed',
  'huya-send-context-changed',
  'huya-send-cookie-unavailable',
  'huya-cookie-too-large',
  'huya-send-timeout',
  'huya-send-aborted',
  'huya-invalid-frame',
  'huya-ws-error',
  'huya-ws-closed',
])

export function normalizeHuyaBareRoom(room: unknown): string | null {
  if (typeof room !== 'string') return null
  const match = /^(?:huya:)?([1-9]\d{0,15})$/.exec(room)
  return match ? match[1]! : null
}

export function sanitizeHuyaMessageId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return undefined
  if (/[\x00-\x1f\x7f\ufeff]/.test(value) || value !== value.trim()) return undefined
  return value
}

const validUid = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= MAX_INT64

export function normalizeHuyaLoginName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512) return undefined
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
  return cleaned ? cleaned.toLowerCase() : undefined
}

export function distinctHuyaNickname(candidate: unknown, rawUserName?: unknown): string | undefined {
  if (typeof candidate !== 'string' || candidate.length > 512) return undefined
  const cleaned = candidate.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
  if (!cleaned) return undefined
  const loginName = normalizeHuyaLoginName(rawUserName)
  if (loginName && cleaned.toLowerCase() === loginName) return undefined
  return cleaned
}

export function parseCookies(header: string): Map<string, string> {
  if (typeof header !== 'string' || header.length > 32_768 || /[\x00-\x1f\x7f]/.test(header)) {
    throw Object.assign(new Error('Invalid credentials'), { code: 'huya-invalid-credentials' })
  }
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;\s]*)\s*$/.exec(part)
    if (!match) {
      if (part.trim()) throw Object.assign(new Error('Invalid credentials'), { code: 'huya-invalid-credentials' })
      continue
    }
    if (values.has(match[1]!)) throw Object.assign(new Error('Ambiguous credentials'), { code: 'huya-ambiguous-credentials' })
    values.set(match[1]!, match[2]!)
  }
  return values
}

function validCookieToken(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !/^(null|undefined)$/i.test(value)
}

function hasAuthentication(header: string): boolean {
  const values = parseCookies(header)
  return validUid(values.get('udb_uid')) && validCookieToken(values.get('udb_biztoken'))
}

function authenticationFingerprint(header: string): string {
  const values = parseCookies(header)
  const uid = values.get('udb_uid') ?? ''
  const token = values.get('udb_biztoken') ?? ''
  return createHash('sha256').update(`${uid}\0${token}`).digest('hex')
}

function cookieUid(header: string): string | undefined {
  const uid = parseCookies(header).get('udb_uid')
  return validUid(uid) ? uid : undefined
}

function cookieGuid(header: string): string {
  const raw = parseCookies(header).get('guid') ?? ''
  return raw.length <= 128 && !/[\x00-\x1f\x7f]/.test(raw) ? raw : ''
}

/** Serialize only allowlisted Huya auth/session cookies for WS protocol frames and WUP requests. */
export function buildHuyaWsCookieHeader(header: string): string {
  const values = parseCookies(header)
  const selected: string[] = []
  for (const [name, value] of values) {
    if (!HUYA_WS_COOKIE_ALLOWLIST.has(name) || !value) continue
    selected.push(`${name}=${value}`)
  }
  return selected.join('; ')
}

function parseHuyaLoginIdentity(payload: unknown): {
  status: 'authenticated' | 'anonymous' | 'unknown'
  uid?: string
  nickname?: string
} {
  if (!isPlainObject(payload)) return { status: 'unknown' }
  const authenticated = payload.isLogined === true || payload.isLogined === 1 || payload.isLogined === '1'
  const anonymous = payload.isLogined === false || payload.isLogined === 0 || payload.isLogined === '0'
  if (anonymous && (payload.uid === 0 || payload.uid === '0')) return { status: 'anonymous' }
  const uid = positiveId(payload.uid)
  if (!authenticated || !uid) return { status: 'unknown' }
  const rawNick = typeof payload.userNick === 'string' && payload.userNick.length <= 512
    ? payload.userNick.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
    : ''
  return { status: 'authenticated', uid, ...(rawNick ? { nickname: rawNick } : {}) }
}

function parseJsonPreservingLargeInts(raw: string): unknown {
  // Quote bare >=16-digit integer values in JSON so 64-bit UIDs never lose precision.
  const safe = raw.replace(/(:\s*)(-?\d{16,20})(?=\s*[,}\]])/g, '$1"$2"')
  return JSON.parse(safe) as unknown
}

function classifyHuyaFailure(value: unknown, context: 'state' | 'send'): {
  detail: Record<string, unknown>
  transientForStateFallback: boolean
} {
  const fallbackCode = context === 'state' ? 'huya-state-error' : 'huya-send-error'
  if (!value || typeof value !== 'object') return { detail: { code: fallbackCode }, transientForStateFallback: false }

  const chain: Record<string, unknown>[] = []
  let cursor: unknown = value
  for (let depth = 0; cursor && typeof cursor === 'object' && depth < 8; depth++) {
    const item = cursor as Record<string, unknown>
    chain.push(item)
    cursor = item.cause
  }

  const root = chain[0]!
  const extra: Record<string, unknown> = {}
  if (typeof root.status === 'number' && Number.isSafeInteger(root.status) && root.status >= 100 && root.status <= 599) {
    extra.status = root.status
  }
  if (typeof root.phase === 'string' && ['connecting', 'verifying', 'sending'].includes(root.phase)) {
    extra.phase = root.phase
  }

  for (const item of chain) {
    const code = typeof item.code === 'string' ? item.code : ''
    if (code === 'aborted' || code === 'huya-send-aborted' || code === 'huya-account-changed' || code === 'huya-send-context-changed') {
      return { detail: { ...extra, code }, transientForStateFallback: false }
    }
    if (item.name === 'AbortError') {
      return { detail: { ...extra, code: 'aborted' }, transientForStateFallback: false }
    }
  }

  for (const item of chain) {
    const code = typeof item.code === 'string' ? item.code : ''
    const message = typeof item.message === 'string' ? item.message : ''
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CERTIFICATE/i.test(code) || /certificate|cert verify|unable to verify|self[- ]signed/i.test(message)) {
      return { detail: { ...extra, code: 'tls-certificate' }, transientForStateFallback: false }
    }
    if (/ERR_TLS|ERR_SSL|TLS_FAILED/i.test(code)) {
      return { detail: { ...extra, code: 'tls-failed' }, transientForStateFallback: false }
    }
  }

  for (const item of chain) {
    const code = typeof item.code === 'string' ? item.code : ''
    if (
      item.name === 'TimeoutError'
      || code === 'timeout'
      || code === 'huya-send-timeout'
      || code === 'ETIMEDOUT'
      || code === 'UND_ERR_CONNECT_TIMEOUT'
      || code === 'UND_ERR_HEADERS_TIMEOUT'
      || code === 'UND_ERR_BODY_TIMEOUT'
    ) {
      return {
        detail: { ...extra, code: code === 'huya-send-timeout' ? code : 'connection-timeout' },
        transientForStateFallback: true,
      }
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'dns-failed') {
      return { detail: { ...extra, code: 'dns-failed' }, transientForStateFallback: true }
    }
    if (code === 'ECONNREFUSED' || code === 'connection-refused') {
      return { detail: { ...extra, code: 'connection-refused' }, transientForStateFallback: true }
    }
    if (code === 'ECONNRESET' || code === 'connection-reset') {
      return { detail: { ...extra, code: 'connection-reset' }, transientForStateFallback: true }
    }
  }

  if (typeof root.code === 'string' && root.code === 'huya-identity-http-error') {
    const status = typeof extra.status === 'number' ? extra.status : undefined
    return {
      detail: { ...extra, code: 'huya-identity-http-error' },
      transientForStateFallback: status !== undefined && (status === 429 || status >= 500),
    }
  }

  if (typeof root.code === 'string' && ALLOWED_FAILURE_CODES.has(root.code)) {
    return { detail: { ...extra, code: root.code }, transientForStateFallback: false }
  }

  return { detail: { ...extra, code: fallbackCode }, transientForStateFallback: false }
}

function makeOutcome(
  status: HuyaMessageOutcome['status'],
  message: string,
  accountEpoch: number,
  nextAllowedAt: number | null = null,
  detail?: Record<string, unknown>,
  diagnostic?: HuyaMessageOutcome['diagnostic'],
  extra?: { echoKey?: string; nickname?: string },
): HuyaMessageOutcome {
  return {
    status,
    message,
    nextAllowedAt,
    accountEpoch,
    ...(extra?.echoKey ? { echoKey: extra.echoKey } : {}),
    ...(extra?.nickname ? { nickname: extra.nickname } : {}),
    ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }),
    ...(diagnostic === undefined ? {} : { diagnostic }),
  }
}

export interface HuyaNormalPrivilegeSnapshot {
  readonly roomBadgeId: bigint
  readonly usingBadgeId: bigint
  readonly badges: readonly HuyaBadgeInfo[]
  readonly fansSignCode: number
  readonly fansSignPos: number
  readonly fansSignFlag: bigint
}

export function isHuyaFansSignedToday(code: number, pos: number, signInFlag: bigint): boolean {
  if (code !== 0 || !Number.isInteger(pos) || pos < 1 || pos > 64) return false
  const mask = 1n << BigInt(pos - 1)
  return (BigInt.asUintN(64, signInFlag) & mask) !== 0n
}

export function buildHuyaNormalRoomColorPalette(
  room: string,
  privileges: HuyaNormalPrivilegeSnapshot,
  checkedAt: number,
): DanmakuColorPalette {
  const normalBadge = privileges.roomBadgeId > 0n
    ? privileges.badges.find(item => item.badgeId === privileges.roomBadgeId)
    : undefined
  const usingBadge = privileges.usingBadgeId > 0n
    ? privileges.badges.find(item => item.badgeId === privileges.usingBadgeId)
    : undefined
  const mergeUsing = usingBadge?.badgeCate === 1
  const badgeLevel = mergeUsing
    ? Math.max(normalBadge?.badgeLevel ?? 0, usingBadge.badgeLevel)
    : (normalBadge?.badgeLevel ?? 0)
  const sfFlag = mergeUsing
    ? Math.max(normalBadge?.sfFlag ?? 0, usingBadge.sfFlag)
    : (normalBadge?.sfFlag ?? 0)
  const sfVariety = mergeUsing
    ? Math.max(normalBadge?.sfVariety ?? 0, usingBadge.sfVariety)
    : (normalBadge?.sfVariety ?? 0)
  const vFlag = mergeUsing
    ? Math.max(normalBadge?.vFlag ?? 0, usingBadge.vFlag)
    : (normalBadge?.vFlag ?? 0)
  const isSuperFansPlus = sfVariety === 1
  const signedToday = isHuyaFansSignedToday(privileges.fansSignCode, privileges.fansSignPos, privileges.fansSignFlag)

  const options: DanmakuColorOption[] = HUYA_NORMAL_COLOR_DEFINITIONS.map(def => {
    let unlocked = false
    if (def.kind === 'default') unlocked = true
    else if (def.kind === 'badge') unlocked = badgeLevel >= (def.minLevel ?? 1) || isSuperFansPlus
    else if (def.kind === 'signin') unlocked = signedToday || isSuperFansPlus
    else if (def.kind === 'superfans') unlocked = sfFlag > 0 || vFlag === 1 || isSuperFansPlus
    else if (def.kind === 'superfans-plus') unlocked = isSuperFansPlus
    return {
      value: def.value,
      name: def.name,
      hex: def.hex,
      unlocked,
      group: def.group,
      ...(!unlocked && def.lockedHint ? { hint: def.lockedHint } : {}),
    }
  })

  return {
    platform: 'huya',
    room,
    verified: true,
    defaultColor: HUYA_DEFAULT_COLOR,
    options,
    checkedAt,
  }
}

export interface HuyaMatchMedalConfig {
  readonly matchId: number
  readonly colors: Array<{ readonly color: number; readonly requiredLevel: number }>
}

export function parseHuyaTeamMedalConfig(raw: unknown): HuyaMatchMedalConfig | null {
  const root = asRecord(raw)
  if (root.status !== 200) return null
  const data = asRecord(root.data)
  const matchId = typeof data.matchId === 'number' && Number.isSafeInteger(data.matchId) && data.matchId > 0
    ? data.matchId
    : typeof data.matchId === 'string' && /^[1-9]\d{0,15}$/.test(data.matchId)
      ? Number(data.matchId)
      : 0
  if (!Number.isSafeInteger(matchId) || matchId <= 0) return null
  const colourLevelInfo = asRecord(data.colourLevelInfo)
  const entries: Array<{ color: number; requiredLevel: number }> = []
  const seen = new Set<number>()
  for (const [rawKey, rawLevel] of Object.entries(colourLevelInfo)) {
    if (entries.length >= 32) break
    if (!/^\d{1,8}$/.test(rawKey)) continue
    const color = Number(rawKey)
    if (!isValidRgb24Color(color) || seen.has(color)) continue
    const requiredLevel = typeof rawLevel === 'number' && Number.isSafeInteger(rawLevel) && rawLevel >= 0
      ? rawLevel
      : typeof rawLevel === 'string' && /^\d{1,4}$/.test(rawLevel)
        ? Number(rawLevel)
        : null
    if (requiredLevel === null) continue
    seen.add(color)
    entries.push({ color, requiredLevel })
  }
  if (entries.length === 0) return null
  entries.sort((a, b) => (a.requiredLevel !== b.requiredLevel ? a.requiredLevel - b.requiredLevel : a.color - b.color))
  return { matchId, colors: entries }
}

type HuyaTeamMedalConfigResult =
  | { kind: 'match'; config: HuyaMatchMedalConfig }
  | { kind: 'not-match' }
  | { kind: 'error' }

function classifyHuyaTeamMedalConfig(raw: unknown): HuyaTeamMedalConfigResult {
  if (!isPlainObject(raw)) return { kind: 'error' }
  const root = asRecord(raw)
  if (root.status !== 200) return { kind: 'error' }
  if (root.data === null || root.data === undefined) return { kind: 'not-match' }
  if (!isPlainObject(root.data)) return { kind: 'error' }
  const data = asRecord(root.data)
  const rawMatchId = data.matchId
  const noMatch = rawMatchId === undefined || rawMatchId === null || rawMatchId === 0 || rawMatchId === '0' || rawMatchId === ''
  if (noMatch) return { kind: 'not-match' }
  const config = parseHuyaTeamMedalConfig(raw)
  return config ? { kind: 'match', config } : { kind: 'error' }
}

export function parseHuyaUserTeamMedalLevel(raw: unknown): number | null {
  const root = asRecord(raw)
  if (root.status !== 200) return null
  const data = root.data
  const list: unknown[] = Array.isArray(data)
    ? data
    : isPlainObject(data)
      ? (Array.isArray(data.list)
        ? data.list
        : Array.isArray(data.medalList)
          ? data.medalList
          : Array.isArray(data.userTeamMedalList)
            ? data.userTeamMedalList
            : [data])
      : []
  let maxLevel = 0
  for (const rawItem of list.slice(0, 128)) {
    const item = asRecord(rawItem)
    const candidate = item.level ?? item.iLevel ?? item.badgeLevel ?? item.medalLevel
    const parsed = typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
      ? candidate
      : typeof candidate === 'string' && /^\d{1,4}$/.test(candidate)
        ? Number(candidate)
        : 0
    if (parsed > maxLevel) maxLevel = parsed
  }
  return maxLevel
}

interface EvaluatedCredentials {
  checkLoginHeader: string
  sendHeader: string
  hasCheckAuth: boolean
  cookieUid: string | null
  authenticationKey: string | null
  scopeTrusted: boolean
  wsCookie: string
  wsCookieTooLarge: boolean
  sendReady: boolean
  expiresAtMs: number | null
  credentialRevision: number
  savedIdentity?: HuyaSendCredentialSnapshot['savedIdentity']
}

interface ReadingStateResult {
  state: HuyaSendState
  committedAuthGeneration: number
  committedCredentialRevision: number
  committedExpiresAtMs: number | null
  selfRevokedExpired?: boolean
  nicknamePromise?: Promise<void>
}

interface ReadingStateOwner {
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  controller: AbortController
  promise: Promise<ReadingStateResult>
}

interface VerifiedSessionEntry {
  uid: string
  accountEpoch: number
  revision: number
  authGeneration: number
  localRevocationGen: number
  credentialRevision: number
  authentication: string
  effectiveExpiresAt: number
  normalizedUserName?: string
}

interface LastAuthenticatedEntry {
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  effectiveExpiresAt: number
  value: HuyaSendState
}

interface CachedColorPaletteEntry {
  room: string
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  expiresAt: number
  palette: DanmakuColorPalette
}

interface CachedStateEntry {
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  expiresAt: number
  value: HuyaSendState
}

async function openSocketAbortable(
  net: HuyaMessageSenderDeps['net'],
  req: PluginNetSocketRequest,
  signal: AbortSignal,
): Promise<PluginNetSocketHandle> {
  if (!net.openSocket) {
    throw Object.assign(new Error('宿主不支持 WebSocket 桥接'), { code: 'huya-ws-error' })
  }
  if (signal.aborted) {
    throw Object.assign(new Error('Operation aborted'), { code: 'huya-send-aborted' })
  }
  let abandoned = false
  let closed = false
  const closeOnce = (handle: PluginNetSocketHandle) => {
    if (closed) return
    closed = true
    try { handle.close() } catch { /* Idempotent close. */ }
  }
  const openPromise = net.openSocket(req)
  // Always observe late openSocket resolution so cancelled/timed-out attempts never orphan a live handle.
  void openPromise.then(
    (handle) => {
      if (abandoned || signal.aborted) closeOnce(handle)
    },
    () => {
      // Rejection is observed by the caller or safely ignored once abandoned.
    },
  )
  try {
    const handle = await abortable(openPromise, signal)
    if (signal.aborted) {
      abandoned = true
      closeOnce(handle)
      throw Object.assign(new Error('Operation aborted'), { code: 'huya-send-aborted' })
    }
    return handle
  } catch (error) {
    abandoned = true
    throw error
  }
}

export class HuyaMessageSender {
  private readonly lifetime = new AbortController()
  private readonly echoSecret = randomBytes(32)
  private active: AbortController | null = null
  private revision = 0
  private authGeneration = 0
  private localRevocationGen = 0
  private accountEpoch = 1
  private accountEpochHydrated = false
  private requestCounter = 0
  private nextAllowedAt: number | null = null
  private readonly now: () => number
  private readonly userAgent: string
  private lastVerifiedFingerprint: string | null = null
  private verified: VerifiedSessionEntry | null = null
  private lastAuthenticated: LastAuthenticatedEntry | null = null
  private verifiedNicknameCache: { authentication: string; uid: string; nickname: string } | null = null
  private cachedState: CachedStateEntry | null = null
  private readingState: ReadingStateOwner | null = null
  private activeNicknameEnhancement: AbortController | null = null
  private readonly colorPalettes = new Map<string, CachedColorPaletteEntry>()
  private readonly activeColorReads = new Set<AbortController>()
  private latestCredentialRevision: number | null = null
  private loginBusyHint = false

  constructor(private readonly deps: HuyaMessageSenderDeps) {
    this.now = deps.now ?? Date.now
    this.userAgent = deps.userAgent ?? HUYA_USER_AGENT
  }

  currentAccountEpoch(): number {
    return this.accountEpoch
  }

  private currentNextAllowedAt(): number | null {
    return this.nextAllowedAt !== null && this.nextAllowedAt > this.now() ? this.nextAllowedAt : null
  }

  private deriveEchoKeyFor(room: string, accountEpoch: number, uid: string, rawMessageId: unknown): string | undefined {
    const bareRoom = normalizeHuyaBareRoom(room)
    const msgId = sanitizeHuyaMessageId(rawMessageId)
    if (!bareRoom || !msgId || !validUid(uid) || !Number.isSafeInteger(accountEpoch) || accountEpoch < 1) return undefined
    return createHmac('sha256', this.echoSecret)
      .update(`${bareRoom}\0${accountEpoch}\0${uid}\0${msgId}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url')
  }

  /** Synchronous verified identity view shared with live danmaku receive decoding. */
  verifiedIdentity(): HuyaVerifiedIdentity | null {
    const entry = this.verified
    if (!entry) return null
    if (
      entry.revision !== this.revision
      || entry.authGeneration !== this.authGeneration
      || entry.localRevocationGen !== this.localRevocationGen
      || entry.accountEpoch !== this.accountEpoch
      || this.loginBusyHint
      || (this.latestCredentialRevision !== null && entry.credentialRevision !== this.latestCredentialRevision)
      || this.now() >= entry.effectiveExpiresAt
    ) {
      return null
    }
    return {
      uid: entry.uid,
      accountEpoch: entry.accountEpoch,
      deriveEchoKey: (room: string, rawMessageId: unknown) =>
        this.deriveEchoKeyFor(room, entry.accountEpoch, entry.uid, rawMessageId),
    }
  }

  private revokeAuth(options: {
    targetEpoch?: number
    abortActiveSend?: boolean
    skipOwner?: ReadingStateOwner
  } = {}): void {
    this.cachedState = null
    this.lastAuthenticated = null
    this.verified = null
    this.verifiedNicknameCache = null
    this.lastVerifiedFingerprint = null
    this.activeNicknameEnhancement?.abort()
    this.activeNicknameEnhancement = null
    this.colorPalettes.clear()
    for (const controller of this.activeColorReads) controller.abort()
    this.activeColorReads.clear()
    if (this.readingState && this.readingState !== options.skipOwner) {
      this.readingState.controller.abort()
      this.readingState = null
    }
    this.authGeneration++
    this.localRevocationGen++
    // Public `accountEpoch` is strictly Main-owned; never locally increment it inside the plugin.
    if (options.targetEpoch !== undefined && Number.isSafeInteger(options.targetEpoch) && options.targetEpoch >= 1) {
      this.accountEpochHydrated = true
      if (options.targetEpoch > this.accountEpoch) {
        this.accountEpoch = options.targetEpoch
      }
    }
    if (options.abortActiveSend) {
      this.active?.abort()
    }
  }

  /** Adopt Main-owned authoritative accountEpoch; initial hydration never self-cancels an active first call. */
  private syncAuthoritativeEpoch(epoch: unknown): void {
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return
    if (!this.accountEpochHydrated) {
      this.accountEpochHydrated = true
      if (epoch > this.accountEpoch) {
        this.accountEpoch = epoch
      }
      return
    }
    if (epoch <= this.accountEpoch) return
    const hadSessionState = Boolean(
      this.verified
      || this.cachedState
      || this.lastAuthenticated
      || this.colorPalettes.size > 0
      || this.active
      || this.readingState,
    )
    if (hadSessionState) {
      this.revision++
      this.revokeAuth({ targetEpoch: epoch, abortActiveSend: true })
    } else {
      this.accountEpoch = epoch
    }
  }

  /** Best-effort authoritative epoch sync from Main (`ctx.auth.getStatus`) on startup/reload/session open. */
  async syncEpochFromHost(): Promise<number> {
    if (this.lifetime.signal.aborted || !this.deps.auth?.getStatus) return this.accountEpoch
    try {
      const status = await abortable(this.deps.auth.getStatus(HUYA_PLATFORM_ID), this.signal(undefined, NICKNAME_LOOKUP_TIMEOUT_MS))
      if (status) {
        this.loginBusyHint = Boolean(status.busy)
        this.syncAuthoritativeEpoch(status.accountEpoch)
      }
    } catch {
      // Best-effort sync; callers still reconcile on the next explicit auth status read.
    }
    return this.accountEpoch
  }

  /** Called on `auth:changed` host events or account transitions. */
  invalidate(detail?: { readonly busy?: boolean; readonly accountEpoch?: number }): void {
    if (typeof detail?.busy === 'boolean') this.loginBusyHint = detail.busy
    else this.loginBusyHint = false
    this.revision++
    const targetEpoch = typeof detail?.accountEpoch === 'number'
      && Number.isSafeInteger(detail.accountEpoch)
      && detail.accountEpoch >= 1
      ? detail.accountEpoch
      : undefined
    this.revokeAuth({ targetEpoch, abortActiveSend: true })
  }

  dispose(): void {
    this.invalidate()
    this.lifetime.abort()
  }

  private signal(parent?: AbortSignal, timeoutMs = TIMEOUT_MS): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs), ...(parent ? [parent] : [])])
  }

  private async readAuthStatus(signal: AbortSignal): Promise<{
    readonly loggedIn: boolean
    readonly busy: boolean
    readonly revision: string
    readonly accountEpoch?: number
  } | null> {
    if (!this.deps.auth?.getStatus) return null
    try {
      const status = await abortable(this.deps.auth.getStatus(HUYA_PLATFORM_ID), signal)
      if (!status) return null
      this.loginBusyHint = Boolean(status.busy)
      this.syncAuthoritativeEpoch(status.accountEpoch)
      return status
    } catch (error) {
      if (signal.aborted) throw error
      return null
    }
  }

  private evaluateSendHeader(
    checkLoginHeader: string,
    sendHeader: string,
    scopeTrusted: boolean,
    hasCheckAuth: boolean,
    expiresAtMs: number | null,
  ): { wsCookie: string; wsCookieTooLarge: boolean; sendReady: boolean } {
    if (!hasCheckAuth || !scopeTrusted || !sendHeader) {
      return { wsCookie: '', wsCookieTooLarge: false, sendReady: false }
    }
    const wsCookie = buildHuyaWsCookieHeader(sendHeader)
    const wsCookieTooLarge = Buffer.byteLength(wsCookie, 'utf8') > MAX_HUYA_COOKIE_BYTES
    const expired = expiresAtMs !== null && this.now() >= expiresAtMs
    const sendReady = !expired
      && !wsCookieTooLarge
      && hasAuthentication(wsCookie)
      && authenticationFingerprint(wsCookie) === authenticationFingerprint(checkLoginHeader)
    return { wsCookie, wsCookieTooLarge, sendReady }
  }

  private async loadCredentialSnapshot(signal: AbortSignal, scope: 'check' | 'send' = 'send'): Promise<EvaluatedCredentials> {
    const snap = this.deps.auth?.getPlatformCredentials
      ? await abortable(this.deps.auth.getPlatformCredentials<HuyaSendCredentialSnapshot>(HUYA_PLATFORM_ID, scope), signal)
      : null
    if (!snap) {
      return {
        checkLoginHeader: '',
        sendHeader: '',
        hasCheckAuth: false,
        cookieUid: null,
        authenticationKey: null,
        scopeTrusted: false,
        wsCookie: '',
        wsCookieTooLarge: false,
        sendReady: false,
        expiresAtMs: null,
        credentialRevision: 0,
      }
    }
    this.latestCredentialRevision = snap.credentialRevision
    if (snap.checkLoginHeader) parseCookies(snap.checkLoginHeader)
    if (snap.sendHeader) parseCookies(snap.sendHeader)
    const expired = snap.expiresAtMs !== null && this.now() >= snap.expiresAtMs
    const hasCheckAuth = !expired && Boolean(snap.hasCheckAuth) && Boolean(snap.checkLoginHeader) && hasAuthentication(snap.checkLoginHeader)
    const authenticationKey = hasCheckAuth ? authenticationFingerprint(snap.checkLoginHeader) : null
    const evaluated = this.evaluateSendHeader(
      snap.checkLoginHeader,
      snap.sendHeader,
      Boolean(snap.scopeTrusted && snap.hasSendAuth),
      hasCheckAuth,
      snap.expiresAtMs,
    )
    return {
      checkLoginHeader: snap.checkLoginHeader,
      sendHeader: snap.sendHeader,
      hasCheckAuth,
      cookieUid: snap.cookieUid ?? (snap.checkLoginHeader ? cookieUid(snap.checkLoginHeader) ?? null : null),
      authenticationKey,
      scopeTrusted: Boolean(snap.scopeTrusted),
      wsCookie: evaluated.wsCookie,
      wsCookieTooLarge: evaluated.wsCookieTooLarge,
      sendReady: evaluated.sendReady,
      expiresAtMs: snap.expiresAtMs,
      credentialRevision: snap.credentialRevision,
      savedIdentity: snap.savedIdentity,
    }
  }

  private async request(url: string, signal: AbortSignal, cookie?: string): Promise<PluginNetResponse> {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Referer: HUYA_REFERER,
      Accept: cookie ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(cookie ? { Cookie: cookie } : {}),
    }
    const res = await this.deps.net.request({
      url,
      method: 'GET',
      platform: HUYA_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'manual',
      timeoutMs: TIMEOUT_MS,
      headers,
    }, signal)
    if (res.url && res.url !== url) {
      throw Object.assign(new Error('Unexpected action destination'), { code: 'huya-unexpected-destination' })
    }
    return res
  }

  private async probePublicNickname(
    header: string,
    uid: string,
    rawUserName: unknown,
    ownerSignal: AbortSignal,
  ): Promise<string | undefined> {
    const controller = new AbortController()
    this.activeNicknameEnhancement?.abort()
    this.activeNicknameEnhancement = controller
    const deadline = this.now() + NICKNAME_LOOKUP_TIMEOUT_MS
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ownerSignal,
      controller.signal,
      AbortSignal.timeout(NICKNAME_LOOKUP_TIMEOUT_MS),
    ])
    try {
      try {
        const res = await this.request(CHECK_NICK_URL, signal, header)
        if (res.ok && res.bodyText) {
          const payload = asRecord(JSON.parse(res.bodyText))
          const found = distinctHuyaNickname(payload.userNick, rawUserName)
          if (found) return found
        }
      } catch {
        if (signal.aborted) return undefined
      }
      const remainingMs = deadline - this.now()
      if (!this.deps.disablePublicProfileLookup && !signal.aborted && remainingMs > 0 && /^[1-9]\d{0,19}$/.test(uid)) {
        const profileUrl = `https://user.huya.com/user/getUserInfo?uid=${uid}`
        const res = await this.deps.net.request({
          url: profileUrl,
          method: 'GET',
          platform: HUYA_PLATFORM_ID,
          networkPurpose: 'api',
          redirect: 'manual',
          timeoutMs: remainingMs,
          headers: {
            'User-Agent': this.userAgent,
            Accept: 'application/json',
            'Accept-Language': 'zh-CN,zh;q=0.9',
          },
        }, signal)
        if (res.ok && (!res.url || res.url === profileUrl) && res.bodyText) {
          const body = asRecord(parseJsonPreservingLargeInts(res.bodyText))
          if (body.code === 0) {
            const data = asRecord(body.data)
            if (positiveId(data.uid) === uid) {
              const found = distinctHuyaNickname(data.nick, rawUserName) ?? distinctHuyaNickname(data.userNick, rawUserName)
              if (found) return found
            }
          }
        }
      }
      return undefined
    } catch {
      return undefined
    } finally {
      if (this.activeNicknameEnhancement === controller) this.activeNicknameEnhancement = null
    }
  }

  private async checkLoginIdentity(header: string, signal: AbortSignal) {
    const response = await this.request(CHECK_LOGIN_URL, signal, header)
    if (!response.ok) {
      throw Object.assign(new Error('Identity unavailable'), { code: 'huya-identity-http-error', status: response.status })
    }
    let raw: Record<string, unknown>
    try {
      raw = asRecord(JSON.parse(response.bodyText))
    } catch {
      throw Object.assign(new Error('Invalid identity payload'), { code: 'huya-invalid-payload' })
    }
    const parsed = parseHuyaLoginIdentity(raw)
    if (parsed.status === 'authenticated') {
      const expectedCookieUid = cookieUid(header)
      if (!expectedCookieUid || parsed.uid !== expectedCookieUid) {
        return {
          status: 'anonymous' as const,
          detail: { status: response.status, code: 'huya-uid-mismatch' },
        }
      }
      const nickname = distinctHuyaNickname(parsed.nickname, raw.userName)
      return {
        status: 'authenticated' as const,
        uid: parsed.uid!,
        ...(nickname ? { nickname } : {}),
        rawUserName: raw.userName,
        normalizedUserName: normalizeHuyaLoginName(raw.userName),
      }
    }
    return {
      status: parsed.status,
      detail: { status: response.status, code: `huya-identity-${parsed.status}` },
    }
  }

  private stampState(value: HuyaSendState): HuyaSendState {
    return {
      ...structuredClone(value),
      nextAllowedAt: this.currentNextAllowedAt(),
    }
  }

  private isCredentialRevisionCurrent(expected: number): boolean {
    return this.latestCredentialRevision === null || this.latestCredentialRevision === expected
  }

  async state(parent?: AbortSignal, refresh = false): Promise<HuyaSendState> {
    const signal = this.signal(parent)
    const busy = (): HuyaSendState => ({
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      accountEpoch: this.accountEpoch,
      nextAllowedAt: this.currentNextAllowedAt(),
      message: '正在重新登录虎牙',
    })
    let snapshot: EvaluatedCredentials | null = null
    let revision = this.revision
    let authGeneration = this.authGeneration
    try {
      const authStatus = await this.readAuthStatus(signal)
      if (authStatus?.busy || this.loginBusyHint) return busy()
      revision = this.revision
      authGeneration = this.authGeneration
      snapshot = await this.loadCredentialSnapshot(signal)
      if (this.loginBusyHint) return busy()
      if (revision !== this.revision || signal.aborted) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      if (!snapshot.hasCheckAuth || !snapshot.authenticationKey) {
        const hadVerified = Boolean(this.verified || this.lastVerifiedFingerprint)
        const result: HuyaSendState = snapshot.cookieUid
          ? {
              loggedIn: false,
              canSend: false,
              loginState: 'expired',
              accountEpoch: this.accountEpoch,
              nextAllowedAt: this.currentNextAllowedAt(),
              message: '虎牙登录凭据已过期，请重新登录',
              detail: diagnosticDetails({ code: 'huya-send-cookie-unavailable' }),
            }
          : {
              loggedIn: false,
              canSend: false,
              loginState: 'signed-out',
              accountEpoch: this.accountEpoch,
              nextAllowedAt: this.currentNextAllowedAt(),
              message: '登录虎牙后可发送弹幕',
            }
        if (hadVerified || this.cachedState || this.lastAuthenticated || this.readingState) {
          this.revokeAuth()
          result.accountEpoch = this.accountEpoch
        }
        return result
      }

      const authenticationKey = snapshot.authenticationKey
      if (this.lastVerifiedFingerprint && this.lastVerifiedFingerprint !== authenticationKey) {
        this.revokeAuth()
      }
      revision = this.revision
      authGeneration = this.authGeneration

      const cached = this.cachedState
      if (
        !refresh
        && cached
        && cached.authentication === authenticationKey
        && cached.revision === revision
        && cached.authGeneration === authGeneration
        && cached.credentialRevision === snapshot.credentialRevision
        && this.isCredentialRevisionCurrent(snapshot.credentialRevision)
        && this.now() < cached.expiresAt
        && (!cached.value.canSend || (
          snapshot.sendReady
          && (snapshot.expiresAtMs === null || this.now() < snapshot.expiresAtMs)
          && this.verified !== null
          && this.verified.authGeneration === authGeneration
          && this.verified.accountEpoch === cached.value.accountEpoch
        ))
      ) {
        return this.stampState(cached.value)
      }

      let reading = this.readingState
      if (
        !reading
        || reading.authentication !== authenticationKey
        || reading.revision !== revision
        || reading.authGeneration !== authGeneration
        || reading.credentialRevision !== snapshot.credentialRevision
      ) {
        reading?.controller.abort()
        const controller = new AbortController()
        const sharedSignal = this.signal(controller.signal)
        const owner: ReadingStateOwner = {
          authentication: authenticationKey,
          revision,
          authGeneration,
          credentialRevision: snapshot.credentialRevision,
          controller,
          promise: Promise.resolve() as unknown as Promise<ReadingStateResult>,
        }
        const capturedSnapshot = snapshot
        const promise = this.readStateOwner(capturedSnapshot, sharedSignal, owner).finally(() => {
          if (this.readingState === owner) this.readingState = null
        })
        owner.promise = promise
        this.readingState = owner
        reading = owner
      }

      const core = await abortable(reading.promise, signal)
      if (core.nicknamePromise) {
        try {
          if (parent) await abortable(core.nicknamePromise, parent)
          else await core.nicknamePromise
        } catch {
          if (parent?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
        }
      }
      if (this.loginBusyHint) return busy()
      if (parent?.aborted || this.lifetime.signal.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      }
      if (revision !== this.revision) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      if (core.selfRevokedExpired) {
        return this.stampState(core.state)
      }
      if (core.state.loggedIn && core.state.canSend) {
        const stillValid = core.committedAuthGeneration === this.authGeneration
          && this.isCredentialRevisionCurrent(core.committedCredentialRevision)
          && (core.committedExpiresAtMs === null || this.now() < core.committedExpiresAtMs)
          && this.verified !== null
          && this.verified.authGeneration === core.committedAuthGeneration
          && this.verified.accountEpoch === core.state.accountEpoch
        if (!stillValid) {
          return {
            loggedIn: false,
            canSend: false,
            loginState: 'unavailable',
            accountEpoch: this.accountEpoch,
            nextAllowedAt: this.currentNextAllowedAt(),
            message: '虎牙账号状态已变更，请刷新账号',
            detail: diagnosticDetails({ code: 'huya-account-changed' }),
          }
        }
      }
      return this.stampState(core.state)
    } catch (error) {
      if (this.loginBusyHint) return busy()
      const classified = classifyHuyaFailure(error, 'state')
      const last = this.lastAuthenticated
      if (
        !refresh
        && !parent?.aborted
        && classified.transientForStateFallback
        && snapshot
        && snapshot.hasCheckAuth
        && snapshot.authenticationKey
        && snapshot.sendReady
        && (snapshot.expiresAtMs === null || this.now() < snapshot.expiresAtMs)
        && last
        && last.authentication === snapshot.authenticationKey
        && last.revision === this.revision
        && last.authGeneration === this.authGeneration
        && last.credentialRevision === snapshot.credentialRevision
        && this.isCredentialRevisionCurrent(snapshot.credentialRevision)
        && this.verified !== null
        && this.verified.authGeneration === this.authGeneration
        && this.verified.accountEpoch === last.value.accountEpoch
        && this.now() < last.effectiveExpiresAt
      ) {
        return this.stampState(last.value)
      }
      return {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        message: '暂时无法核对虎牙账号状态，请检查网络并刷新后重试',
        detail: diagnosticDetails(classified.detail),
      }
    }
  }

  private async readStateOwner(
    snapshot: EvaluatedCredentials,
    signal: AbortSignal,
    owner: ReadingStateOwner,
  ): Promise<ReadingStateResult> {
    const isOwnerCurrent = (): boolean =>
      this.readingState === owner
      && owner.revision === this.revision
      && owner.authGeneration === this.authGeneration
      && !signal.aborted
      && !this.loginBusyHint
      && this.isCredentialRevisionCurrent(owner.credentialRevision)

    const identity = await this.checkLoginIdentity(snapshot.checkLoginHeader, signal)
    if (!isOwnerCurrent()) {
      throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
    }

    if (identity.status === 'anonymous') {
      const expiredResult: HuyaSendState = {
        loggedIn: false,
        canSend: false,
        loginState: 'expired',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        message: '虎牙登录状态已失效，请重新登录',
        detail: diagnosticDetails(identity.detail),
      }
      this.revokeAuth({ skipOwner: owner })
      expiredResult.accountEpoch = this.accountEpoch
      return {
        state: expiredResult,
        committedAuthGeneration: this.authGeneration,
        committedCredentialRevision: owner.credentialRevision,
        committedExpiresAtMs: snapshot.expiresAtMs,
        selfRevokedExpired: true,
      }
    }

    if (identity.status !== 'authenticated') {
      const unavailableResult: HuyaSendState = {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        message: '暂时无法确认虎牙账号状态，请刷新后重试',
        detail: diagnosticDetails(identity.detail),
      }
      if (isOwnerCurrent()) {
        this.cachedState = {
          authentication: owner.authentication,
          revision: owner.revision,
          authGeneration: owner.authGeneration,
          credentialRevision: owner.credentialRevision,
          value: unavailableResult,
          expiresAt: this.now() + STATE_FAILURE_CACHE_MS,
        }
      }
      return {
        state: unavailableResult,
        committedAuthGeneration: owner.authGeneration,
        committedCredentialRevision: owner.credentialRevision,
        committedExpiresAtMs: snapshot.expiresAtMs,
      }
    }

    const uid = identity.uid
    const cachedNick = this.verifiedNicknameCache?.authentication === owner.authentication
      && this.verifiedNicknameCache.uid === uid
      ? distinctHuyaNickname(this.verifiedNicknameCache.nickname, identity.rawUserName)
      : undefined
    const savedNick = snapshot.savedIdentity?.nicknameVerified === true
      && snapshot.savedIdentity.uid === uid
      ? distinctHuyaNickname(snapshot.savedIdentity.username, identity.rawUserName)
      : undefined
    const nickname = identity.nickname ?? cachedNick ?? savedNick

    const now = this.now()
    const sendReady = snapshot.sendReady && (snapshot.expiresAtMs === null || now < snapshot.expiresAtMs)

    if (!sendReady) {
      const hadVerified = Boolean(this.verified || this.lastVerifiedFingerprint)
      const restrictedResult: HuyaSendState = {
        loggedIn: true,
        canSend: false,
        loginState: 'authenticated',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        uid,
        ...(nickname ? { nickname } : {}),
        message: '虎牙发送凭据未通过域名作用域校验或不完整，请使用内置登录、浏览器数据库导入或 Netscape/完整 JSON 导入后重试',
        detail: diagnosticDetails({ code: snapshot.wsCookieTooLarge ? 'huya-cookie-too-large' : 'huya-send-cookie-unavailable' }),
      }
      if (hadVerified) {
        this.revokeAuth({ skipOwner: owner })
        restrictedResult.accountEpoch = this.accountEpoch
      } else if (isOwnerCurrent()) {
        this.cachedState = {
          authentication: owner.authentication,
          revision: owner.revision,
          authGeneration: owner.authGeneration,
          credentialRevision: owner.credentialRevision,
          value: restrictedResult,
          expiresAt: now + STATE_FAILURE_CACHE_MS,
        }
      }
      return {
        state: restrictedResult,
        committedAuthGeneration: owner.authGeneration,
        committedCredentialRevision: owner.credentialRevision,
        committedExpiresAtMs: snapshot.expiresAtMs,
      }
    }

    const verifiedExpiresAt = Math.min(now + VERIFIED_IDENTITY_MAX_MS, snapshot.expiresAtMs ?? Number.POSITIVE_INFINITY)
    const graceExpiresAt = Math.min(now + LAST_AUTHENTICATED_GRACE_MS, snapshot.expiresAtMs ?? Number.POSITIVE_INFINITY)
    const readyResult: HuyaSendState = {
      loggedIn: true,
      canSend: true,
      loginState: 'authenticated',
      accountEpoch: this.accountEpoch,
      nextAllowedAt: this.currentNextAllowedAt(),
      uid,
      ...(nickname ? { nickname } : {}),
      message: '可发送普通文字弹幕',
    }
    this.lastVerifiedFingerprint = owner.authentication
    this.verified = {
      uid,
      accountEpoch: this.accountEpoch,
      revision: owner.revision,
      authGeneration: owner.authGeneration,
      localRevocationGen: this.localRevocationGen,
      credentialRevision: owner.credentialRevision,
      authentication: owner.authentication,
      effectiveExpiresAt: verifiedExpiresAt,
      normalizedUserName: identity.normalizedUserName,
    }
    this.lastAuthenticated = {
      authentication: owner.authentication,
      revision: owner.revision,
      authGeneration: owner.authGeneration,
      credentialRevision: owner.credentialRevision,
      effectiveExpiresAt: graceExpiresAt,
      value: structuredClone(readyResult),
    }
    this.cachedState = {
      authentication: owner.authentication,
      revision: owner.revision,
      authGeneration: owner.authGeneration,
      credentialRevision: owner.credentialRevision,
      value: structuredClone(readyResult),
      expiresAt: now + STATE_CACHE_MS,
    }
    let nicknamePromise: Promise<void> | undefined
    if (nickname) {
      this.verifiedNicknameCache = { authentication: owner.authentication, uid, nickname }
    } else {
      nicknamePromise = this.probePublicNickname(snapshot.checkLoginHeader, uid, identity.rawUserName, owner.controller.signal).then(probed => {
        if (
          probed
          && owner.revision === this.revision
          && owner.authGeneration === this.authGeneration
          && !this.loginBusyHint
          && this.isCredentialRevisionCurrent(owner.credentialRevision)
        ) {
          readyResult.nickname = probed
          this.verifiedNicknameCache = { authentication: owner.authentication, uid, nickname: probed }
          if (this.cachedState?.authentication === owner.authentication
            && this.cachedState.revision === owner.revision
            && this.cachedState.authGeneration === owner.authGeneration) {
            this.cachedState.value = structuredClone(readyResult)
          }
          if (this.lastAuthenticated?.authentication === owner.authentication
            && this.lastAuthenticated.revision === owner.revision
            && this.lastAuthenticated.authGeneration === owner.authGeneration) {
            this.lastAuthenticated.value = structuredClone(readyResult)
          }
        }
      }).catch(() => {})
    }

    return {
      state: readyResult,
      committedAuthGeneration: owner.authGeneration,
      committedCredentialRevision: owner.credentialRevision,
      committedExpiresAtMs: snapshot.expiresAtMs,
      ...(nicknamePromise ? { nicknamePromise } : {}),
    }
  }

  private nextRequestId(): number {
    this.requestCounter = this.requestCounter >= 0x7fff_fffe ? 1 : this.requestCounter + 1
    return this.requestCounter
  }

  private getFreshVerifiedColorPalette(
    bareRoom: string,
    authentication: string,
    revision: number,
    authGeneration: number,
    credentialRevision: number,
  ): DanmakuColorPalette | null {
    const cached = this.colorPalettes.get(bareRoom)
    if (!cached) return null
    if (
      cached.room !== bareRoom
      || cached.authentication !== authentication
      || cached.revision !== revision
      || cached.authGeneration !== authGeneration
      || cached.credentialRevision !== credentialRevision
      || !this.isCredentialRevisionCurrent(cached.credentialRevision)
      || this.now() >= cached.expiresAt
      || !cached.palette.verified
    ) {
      this.colorPalettes.delete(bareRoom)
      return null
    }
    return structuredClone(cached.palette)
  }

  private setVerifiedColorPalette(entry: CachedColorPaletteEntry): void {
    if (this.colorPalettes.size >= MAX_COLOR_PALETTES && !this.colorPalettes.has(entry.room)) {
      const oldest = this.colorPalettes.keys().next().value
      if (oldest !== undefined) this.colorPalettes.delete(oldest)
    }
    this.colorPalettes.set(entry.room, entry)
  }

  private async queryNormalPrivilegesOverWebSocket(
    params: { uid: bigint; cookie: string; guid: string; presenterUid: bigint },
    signal: AbortSignal,
    check: () => void,
  ): Promise<{ stage: 'verify-failed'; validate: number } | { stage: 'ok'; privileges: HuyaNormalPrivilegeSnapshot }> {
    check()
    const socket = await openSocketAbortable(this.deps.net, { url: HUYA_WS_URL, platform: HUYA_PLATFORM_ID }, signal)
    let settled = false
    let phase: 'connecting' | 'verifying' | 'querying' = 'connecting'
    let cleanupAbort = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubs: Array<() => void> = []
    const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }

    const badgeItemReqId = this.nextRequestId()
    const badgeListReqId = this.nextRequestId()
    const fansSignReqId = this.nextRequestId()

    let badgeItem: { badgeId: bigint } | null = null
    let badgeList: { usingBadgeId: bigint; badges: HuyaBadgeInfo[] } | null = null
    let fansSign: { code: number; pos: number; signInFlag: bigint } | null = null

    try {
      check()
      return await new Promise((resolve, reject) => {
        const fail = (error: unknown) => {
          if (settled) return
          settled = true
          clearTimer()
          reject(error instanceof Error ? error : Object.assign(new Error('Huya privilege query failed'), { code: 'huya-ws-error' }))
        }
        const finish = (result: { stage: 'verify-failed'; validate: number } | { stage: 'ok'; privileges: HuyaNormalPrivilegeSnapshot }) => {
          if (settled) return
          settled = true
          clearTimer()
          resolve(result)
        }
        const resetTimer = () => {
          clearTimer()
          timer = setTimeout(() => fail(Object.assign(new Error('Huya color query timeout'), { code: 'huya-send-timeout' })), WS_TIMEOUT_MS)
        }
        const onAbort = () => fail(Object.assign(new Error('Color query aborted'), { code: 'huya-send-aborted' }))
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
        resetTimer()

        unsubs.push(socket.onOpen(() => {
          if (settled) return
          try {
            check()
            phase = 'verifying'
            resetTimer()
            socket.send(encodeHuyaVerifyCookieRequest({ uid: params.uid, cookie: params.cookie, guid: params.guid }))
          } catch (error) {
            fail(error)
          }
        }))

        unsubs.push(socket.onMessage((data) => {
          if (settled) return
          const bytes = toUint8Array(data)
          if (!bytes) {
            fail(Object.assign(new Error('Unexpected WebSocket payload'), { code: 'huya-invalid-payload' }))
            return
          }
          const frame = decodeHuyaSendFrame(bytes)
          if (frame.kind === 'other' || frame.kind === 'empty') return
          if (frame.kind === 'invalid') {
            fail(Object.assign(new Error('Invalid Huya response frame'), { code: 'huya-invalid-frame' }))
            return
          }
          if (phase === 'verifying') {
            if (frame.kind !== 'verify-cookie') return
            if (frame.validate !== 0) {
              finish({ stage: 'verify-failed', validate: frame.validate })
              return
            }
            try {
              check()
              phase = 'querying'
              resetTimer()
              socket.send(encodeHuyaGetBadgeItemRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                presenterUid: params.presenterUid,
                requestId: badgeItemReqId,
              }))
              socket.send(encodeHuyaQueryBadgeInfoListRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                requestId: badgeListReqId,
              }))
              socket.send(encodeHuyaGetFansSignRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                presenterUid: params.presenterUid,
                requestId: fansSignReqId,
              }))
            } catch (error) {
              fail(error)
            }
            return
          }
          if (phase === 'querying') {
            if (frame.kind === 'badge-item' && frame.requestId === badgeItemReqId) {
              if (!frame.hasResponse || (frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
                fail(Object.assign(new Error('Badge item RPC rejected'), { code: 'huya-ws-error' }))
                return
              }
              badgeItem = { badgeId: frame.badgeId }
            } else if (frame.kind === 'badge-info-list' && frame.requestId === badgeListReqId) {
              if (!frame.hasResponse || (frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
                fail(Object.assign(new Error('Badge list RPC rejected'), { code: 'huya-ws-error' }))
                return
              }
              badgeList = { usingBadgeId: frame.usingBadgeId, badges: frame.badges }
            } else if (frame.kind === 'fans-sign' && frame.requestId === fansSignReqId) {
              if (!frame.hasResponse || (frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
                fail(Object.assign(new Error('Fans sign RPC rejected'), { code: 'huya-ws-error' }))
                return
              }
              fansSign = { code: frame.code, pos: frame.pos, signInFlag: frame.signInFlag }
            }
            if (badgeItem && badgeList && fansSign) {
              finish({
                stage: 'ok',
                privileges: {
                  roomBadgeId: badgeItem.badgeId,
                  usingBadgeId: badgeList.usingBadgeId,
                  badges: badgeList.badges,
                  fansSignCode: fansSign.code,
                  fansSignPos: fansSign.pos,
                  fansSignFlag: fansSign.signInFlag,
                },
              })
            }
          }
        }))

        unsubs.push(socket.onError(() => fail(Object.assign(new Error('Huya WebSocket error'), { code: 'huya-ws-error' }))))
        unsubs.push(socket.onClose(() => fail(Object.assign(new Error('Huya WebSocket closed'), { code: 'huya-ws-closed' }))))
      })
    } finally {
      clearTimer()
      cleanupAbort()
      for (const unsub of unsubs.splice(0)) {
        try { unsub() } catch { /* Idempotent unsubscribe. */ }
      }
      try { socket.close() } catch { /* Idempotent close. */ }
    }
  }

  async getDanmakuColors(room: string, parent?: AbortSignal, refresh = false): Promise<DanmakuColorPalette> {
    if (!huyaMessageRoom(room)) {
      return buildDefaultHuyaColorPalette(String(room ?? ''), { notice: '虎牙房间号无效', checkedAt: this.now() })
    }
    const bareRoom = normalizeHuyaBareRoom(room)!
    const owner = new AbortController()
    this.activeColorReads.add(owner)
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    try {
      const authStatus = await this.readAuthStatus(signal)
      if (authStatus?.busy || this.loginBusyHint) {
        return buildDefaultHuyaColorPalette(room, { notice: '虎牙正在重新登录', checkedAt: this.now() })
      }
      const sendState = await this.state(signal, false)
      if (!sendState.loggedIn || !sendState.canSend || !sendState.uid) {
        return buildDefaultHuyaColorPalette(room, { notice: sendState.message, checkedAt: this.now() })
      }
      const snapshot = await this.loadCredentialSnapshot(signal)
      const revision = this.revision
      const authGeneration = this.authGeneration
      const accountEpoch = this.accountEpoch
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (
          revision !== this.revision
          || authGeneration !== this.authGeneration
          || accountEpoch !== this.accountEpoch
          || this.loginBusyHint
          || !this.isCredentialRevisionCurrent(snapshot.credentialRevision)
          || (snapshot.expiresAtMs !== null && this.now() >= snapshot.expiresAtMs)
        ) {
          throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
        }
      }
      assertCurrent()
      if (!snapshot.hasCheckAuth || !snapshot.authenticationKey || !snapshot.sendReady || !snapshot.wsCookie) {
        return buildDefaultHuyaColorPalette(room, {
          notice: '虎牙发送凭据未通过域名作用域校验或不完整，当前仅支持默认白色',
          checkedAt: this.now(),
        })
      }
      if (snapshot.cookieUid && snapshot.cookieUid !== sendState.uid) {
        return buildDefaultHuyaColorPalette(room, {
          notice: '虎牙账号状态已变更，请刷新后重试',
          checkedAt: this.now(),
        })
      }
      if (!refresh) {
        const cached = this.getFreshVerifiedColorPalette(
          bareRoom,
          snapshot.authenticationKey,
          revision,
          authGeneration,
          snapshot.credentialRevision,
        )
        if (cached) return cached
      }

      const pageResponse = await this.request(`${HUYA_ORIGIN}/${bareRoom}`, signal)
      if (!pageResponse.ok) {
        return buildDefaultHuyaColorPalette(room, {
          notice: '暂时无法读取虎牙房间信息，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      assertCurrent()
      const parsedRoom = parseHuyaSendRoom(pageResponse.bodyText, bareRoom)
      if (!parsedRoom.ok) {
        return buildDefaultHuyaColorPalette(room, {
          notice: parsedRoom.code === 'huya-room-locked' ? '虎牙房间已上锁' : '暂时无法确认虎牙房间信息，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      const roomInfo = parsedRoom.room

      // 1) Public match-room team medal configuration (NEVER send cookies).
      let matchResult: HuyaTeamMedalConfigResult = { kind: 'error' }
      try {
        const configUrl = `${MATCH_MEDAL_CONFIG_URL}?pid=${roomInfo.presenterUid.toString()}`
        const configResp = await this.request(configUrl, signal)
        if (configResp.ok && configResp.bodyText) {
          matchResult = classifyHuyaTeamMedalConfig(JSON.parse(configResp.bodyText))
        }
      } catch {
        matchResult = { kind: 'error' }
      }
      assertCurrent()

      if (matchResult.kind === 'error') {
        return buildDefaultHuyaColorPalette(room, {
          notice: '暂时无法确认虎牙赛事队徽配置，可点击刷新重试',
          checkedAt: this.now(),
        })
      }

      if (matchResult.kind === 'match') {
        const matchConfig = matchResult.config
        const medalUrl = `${MATCH_USER_MEDAL_LIST_URL}?matchId=${matchConfig.matchId}&pid=${roomInfo.presenterUid.toString()}`
        let matchHeader = ''
        try {
          matchHeader = (await abortable(
            this.deps.auth?.getCookieHeader(HUYA_PLATFORM_ID, medalUrl) ?? Promise.resolve(null),
            signal,
          )) ?? ''
        } catch {
          matchHeader = ''
        }
        assertCurrent()
        const matchAuthValid = Boolean(
          matchHeader
          && hasAuthentication(matchHeader)
          && authenticationFingerprint(matchHeader) === snapshot.authenticationKey,
        )
        if (!matchAuthValid) {
          return {
            platform: 'huya',
            room,
            verified: false,
            defaultColor: HUYA_DEFAULT_COLOR,
            options: [
              { value: HUYA_DEFAULT_COLOR, name: '默认白色', hex: '#ffffff', unlocked: true, group: '基础' },
              ...matchConfig.colors.map(item => ({
                value: item.color,
                name: `赛事 ${item.requiredLevel} 级`,
                hex: rgbIntToHex(item.color),
                unlocked: false,
                group: '赛事队徽',
                hint: '无法验证赛事队徽权限，请重新登录虎牙后重试',
              })),
            ],
            notice: '无法验证赛事队徽权限，当前仅支持默认白色',
            checkedAt: this.now(),
          }
        }
        const medalResp = await this.request(medalUrl, signal, matchHeader)
        if (!medalResp.ok || !medalResp.bodyText) {
          return buildDefaultHuyaColorPalette(room, {
            notice: '暂时无法读取赛事队徽等级，可点击刷新重试',
            checkedAt: this.now(),
          })
        }
        let userLevel: number | null = null
        try {
          userLevel = parseHuyaUserTeamMedalLevel(JSON.parse(medalResp.bodyText))
        } catch {
          userLevel = null
        }
        assertCurrent()
        if (userLevel === null) {
          return buildDefaultHuyaColorPalette(room, {
            notice: '未能验证赛事队徽等级，可点击刷新重试',
            checkedAt: this.now(),
          })
        }
        const checkedAt = this.now()
        const palette: DanmakuColorPalette = {
          platform: 'huya',
          room,
          verified: true,
          defaultColor: HUYA_DEFAULT_COLOR,
          options: [
            { value: HUYA_DEFAULT_COLOR, name: '默认白色', hex: '#ffffff', unlocked: true, group: '基础' },
            ...matchConfig.colors.map(item => {
              const unlocked = userLevel >= item.requiredLevel
              return {
                value: item.color,
                name: `赛事 Lv.${item.requiredLevel}`,
                hex: rgbIntToHex(item.color),
                unlocked,
                group: '赛事队徽',
                ...(!unlocked ? { hint: `需赛事队徽 ${item.requiredLevel} 级` } : {}),
              }
            }),
          ],
          checkedAt,
        }
        assertCurrent()
        this.setVerifiedColorPalette({
          room: bareRoom,
          authentication: snapshot.authenticationKey,
          revision,
          authGeneration,
          credentialRevision: snapshot.credentialRevision,
          expiresAt: checkedAt + COLOR_PALETTE_CACHE_MS,
          palette,
        })
        return structuredClone(palette)
      }

      // 2) Normal streamer room: short-lived WS query.
      const wsResult = await this.queryNormalPrivilegesOverWebSocket(
        {
          uid: BigInt(sendState.uid),
          cookie: snapshot.wsCookie,
          guid: cookieGuid(snapshot.wsCookie),
          presenterUid: roomInfo.presenterUid,
        },
        signal,
        assertCurrent,
      )
      assertCurrent()
      if (wsResult.stage === 'verify-failed') {
        if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
          this.revokeAuth()
        }
        return buildDefaultHuyaColorPalette(room, {
          notice: '虎牙登录状态已失效，请重新登录',
          checkedAt: this.now(),
        })
      }
      const checkedAt = this.now()
      const palette = buildHuyaNormalRoomColorPalette(room, wsResult.privileges, checkedAt)
      assertCurrent()
      this.setVerifiedColorPalette({
        room: bareRoom,
        authentication: snapshot.authenticationKey,
        revision,
        authGeneration,
        credentialRevision: snapshot.credentialRevision,
        expiresAt: checkedAt + COLOR_PALETTE_CACHE_MS,
        palette,
      })
      return structuredClone(palette)
    } catch {
      return buildDefaultHuyaColorPalette(room, {
        notice: '暂时无法读取虎牙弹幕颜色权限，可点击刷新重试',
        checkedAt: this.now(),
      })
    } finally {
      this.activeColorReads.delete(owner)
    }
  }

  private async dispatchOverWebSocket(
    params: {
      uid: bigint
      cookie: string
      guid: string
      room: HuyaSendRoomInfo
      text: string
      fontColor: number
      requestId: number
      authGuard: PluginNetSocketAuthGuard
    },
    signal: AbortSignal,
    check: () => void,
    beforeWrite: (signal: AbortSignal) => Promise<void>,
    onDispatch: () => void,
  ): Promise<
    | { stage: 'verify-failed'; validate: number }
    | { stage: 'sent'; frame: Extract<HuyaSendFrame, { kind: 'send-message' }> }
  > {
    check()
    const socket = await openSocketAbortable(this.deps.net, { url: HUYA_WS_URL, platform: HUYA_PLATFORM_ID }, signal)
    const wsAbort = new AbortController()
    const wsSignal = AbortSignal.any([signal, wsAbort.signal])
    let settled = false
    let phase: 'connecting' | 'verifying' | 'confirming' | 'awaiting-dispatch' | 'sending' = 'connecting'
    let earlySendReply: Extract<HuyaSendFrame, { kind: 'send-message' }> | null = null
    let cleanupAbort = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubs: Array<() => void> = []
    const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }

    try {
      check()
      if (typeof socket.sendWithAuth !== 'function') {
        throw Object.assign(new Error('宿主不支持原子鉴权 WebSocket 发送'), { code: 'huya-ws-error' })
      }
      const sendWithAuth = socket.sendWithAuth.bind(socket)
      return await new Promise((resolve, reject) => {
        const fail = (error: unknown) => {
          if (settled) return
          settled = true
          clearTimer()
          wsAbort.abort()
          reject(error instanceof Error ? error : Object.assign(new Error('Huya WebSocket send failed'), { code: 'huya-ws-error', phase }))
        }
        const finish = (result:
          | { stage: 'verify-failed'; validate: number }
          | { stage: 'sent'; frame: Extract<HuyaSendFrame, { kind: 'send-message' }> }) => {
          if (settled) return
          settled = true
          clearTimer()
          wsAbort.abort()
          resolve(result)
        }
        const resetTimer = () => {
          clearTimer()
          timer = setTimeout(() => fail(Object.assign(new Error('Huya send timeout'), { code: 'huya-send-timeout', phase })), WS_TIMEOUT_MS)
        }
        const onAbort = () => fail(Object.assign(new Error('Send aborted'), { code: 'huya-send-aborted', phase }))
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
        resetTimer()

        unsubs.push(socket.onOpen(() => {
          if (settled) return
          try {
            check()
            phase = 'verifying'
            resetTimer()
            socket.send(encodeHuyaVerifyCookieRequest({ uid: params.uid, cookie: params.cookie, guid: params.guid }))
          } catch (error) {
            fail(error)
          }
        }))

        unsubs.push(socket.onMessage((data) => {
          if (settled) return
          const bytes = toUint8Array(data)
          if (!bytes) {
            fail(Object.assign(new Error('Unexpected WebSocket payload'), { code: 'huya-invalid-payload', phase }))
            return
          }
          const frame = decodeHuyaSendFrame(bytes)
          if (frame.kind === 'other' || frame.kind === 'empty') return
          if (frame.kind === 'invalid') {
            fail(Object.assign(new Error('Invalid Huya response frame'), { code: 'huya-invalid-frame', phase }))
            return
          }
          if (phase === 'verifying') {
            if (frame.kind !== 'verify-cookie') return
            if (frame.validate !== 0) {
              finish({ stage: 'verify-failed', validate: frame.validate })
              return
            }
            phase = 'confirming'
            void (async () => {
              try {
                check()
                await beforeWrite(wsSignal)
                if (settled || wsSignal.aborted) return
                check()
                const packet = encodeHuyaSendMessageRequest({
                  uid: params.uid,
                  cookie: params.cookie,
                  guid: params.guid,
                  topSid: params.room.topSid,
                  subSid: params.room.subSid,
                  presenterUid: params.room.presenterUid,
                  content: params.text,
                  fontColor: params.fontColor,
                  requestId: params.requestId,
                })
                phase = 'awaiting-dispatch'
                const dispatchPromise = sendWithAuth(packet, params.authGuard)
                // Consume cooldown ONLY if Main atomically confirms bytes were written on the wire.
                let recordedDispatch = false
                const recordDispatchOnce = () => {
                  if (recordedDispatch) return
                  recordedDispatch = true
                  onDispatch()
                }
                void dispatchPromise.then(
                  (res) => { if (res.ok && res.dispatched) recordDispatchOnce() },
                  () => {},
                )
                const sendRes = await abortable(dispatchPromise, wsSignal)
                if (!sendRes.ok || !sendRes.dispatched) {
                  const code = sendRes.code === 'auth-changed' ? 'huya-account-changed' : 'huya-ws-closed'
                  fail(Object.assign(new Error(sendRes.message || '账号状态已变化，未发送消息'), { code, phase }))
                  return
                }
                recordDispatchOnce()
                if (settled) return
                phase = 'sending'
                resetTimer()
                if (earlySendReply) {
                  const buffered = earlySendReply
                  earlySendReply = null
                  finish({ stage: 'sent', frame: buffered })
                }
              } catch (error) {
                fail(error)
              }
            })()
            return
          }
          if ((phase === 'sending' || phase === 'awaiting-dispatch') && frame.kind === 'send-message' && frame.requestId === params.requestId) {
            if (phase === 'awaiting-dispatch') {
              earlySendReply = frame
              return
            }
            finish({ stage: 'sent', frame })
          }
        }))

        unsubs.push(socket.onError(() => fail(Object.assign(new Error('Huya WebSocket error'), { code: 'huya-ws-error', phase }))))
        unsubs.push(socket.onClose(() => fail(Object.assign(new Error('Huya WebSocket closed'), { code: 'huya-ws-closed', phase }))))
      })
    } finally {
      clearTimer()
      wsAbort.abort()
      cleanupAbort()
      for (const unsub of unsubs.splice(0)) {
        try { unsub() } catch { /* Idempotent unsubscribe. */ }
      }
      try { socket.close() } catch { /* Idempotent close. */ }
    }
  }

  async send(input: HuyaMessageInput, parent?: AbortSignal): Promise<HuyaMessageOutcome> {
    let sendEpoch = this.accountEpoch
    const text = huyaMessageText(input?.text)
    const parsedColor = huyaMessageColor(input?.color)
    if (
      !text
      || parsedColor === null
      || !huyaMessageRoom(input?.room)
      || !validUid(input?.expectedUid)
      || typeof input?.expectedEpoch !== 'number'
      || !Number.isSafeInteger(input.expectedEpoch)
      || input.expectedEpoch < 1
    ) {
      return makeOutcome('failed', '弹幕内容、颜色或虎牙房间无效。普通文字最多 30 字，未发送弹幕。', sendEpoch, this.currentNextAllowedAt())
    }
    const fontColor = parsedColor ?? HUYA_DEFAULT_COLOR
    if (this.lifetime.signal.aborted || parent?.aborted) {
      return makeOutcome('failed', '发送已取消。', sendEpoch, this.currentNextAllowedAt())
    }
    if (this.active) {
      return makeOutcome('waiting-user', '上一条虎牙发送仍在等待结果', sendEpoch, this.currentNextAllowedAt())
    }
    if (this.nextAllowedAt !== null && this.nextAllowedAt > this.now()) {
      return makeOutcome('waiting-user', '请等待虎牙发言冷却结束', sendEpoch, this.nextAllowedAt)
    }

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    let revision = this.revision
    let authGeneration = this.authGeneration
    let startStatusRevision: string | null = null
    const bareRoom = normalizeHuyaBareRoom(input.room)!
    const sendUid = input.expectedUid
    let dispatched = false
    let snapshotCredRevision: number | null = null
    let snapshotExpiresAtMs: number | null = null

    const check = () => {
      signal.throwIfAborted()
      if (
        revision !== this.revision
        || authGeneration !== this.authGeneration
        || sendEpoch !== this.accountEpoch
        || this.loginBusyHint
      ) {
        throw Object.assign(new Error('Send context changed'), { code: 'huya-send-context-changed' })
      }
      if (snapshotCredRevision !== null && !this.isCredentialRevisionCurrent(snapshotCredRevision)) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      if (snapshotExpiresAtMs !== null && this.now() >= snapshotExpiresAtMs) {
        throw Object.assign(new Error('Account credentials expired'), { code: 'huya-account-changed' })
      }
    }

    try {
      // Sync authoritative Main accountEpoch and busy status BEFORE enforcing expectedEpoch,
      // so a freshly reloaded worker adopts Main's epoch immediately.
      const startStatus = await this.readAuthStatus(signal)
      sendEpoch = this.accountEpoch
      revision = this.revision
      authGeneration = this.authGeneration
      startStatusRevision = startStatus?.revision ?? null
      if (startStatus?.busy || this.loginBusyHint) {
        return makeOutcome('waiting-user', '虎牙正在重新登录，请等待登录完成。', sendEpoch, this.currentNextAllowedAt())
      }
      if (input.expectedEpoch !== sendEpoch) {
        return makeOutcome('failed', '虎牙登录状态已变化，请确认账号后重新发送。', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-account-changed' })
      }
      const checkSnapshot = await this.loadCredentialSnapshot(signal, 'check')
      snapshotCredRevision = checkSnapshot.credentialRevision
      snapshotExpiresAtMs = checkSnapshot.expiresAtMs
      check()
      if (!checkSnapshot.hasCheckAuth || !checkSnapshot.authenticationKey) {
        return makeOutcome('waiting-user', '请先登录虎牙。', sendEpoch, this.currentNextAllowedAt())
      }
      const identity = await this.checkLoginIdentity(checkSnapshot.checkLoginHeader, signal)
      check()
      if (identity.status === 'anonymous') {
        let revokedBySend = false
        if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(checkSnapshot.credentialRevision)) {
          this.revokeAuth()
          revokedBySend = true
        }
        return makeOutcome(
          'waiting-user',
          '虎牙登录状态已失效，请重新登录。',
          this.accountEpoch,
          this.currentNextAllowedAt(),
          identity.detail,
          revokedBySend ? { reason: 'identity-anonymous' } : undefined,
        )
      }
      if (identity.status !== 'authenticated') {
        return makeOutcome('waiting-user', '暂时无法核对虎牙发送账号，请检查网络并刷新后重试。', sendEpoch, this.currentNextAllowedAt(), identity.detail)
      }
      if (identity.uid !== sendUid) {
        return makeOutcome('waiting-user', '虎牙发送账号已变化，请刷新账号状态。', sendEpoch, this.currentNextAllowedAt())
      }

      const pageResponse = await this.request(`${HUYA_ORIGIN}/${bareRoom}`, signal)
      if (!pageResponse.ok) {
        return makeOutcome('failed', '无法核对虎牙目标房间，未发送弹幕', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-room-http-error', status: pageResponse.status })
      }
      const parsedRoom = parseHuyaSendRoom(pageResponse.bodyText, bareRoom)
      check()
      if (!parsedRoom.ok) {
        if (parsedRoom.code === 'huya-room-locked') {
          return makeOutcome('waiting-user', '虎牙房间已上锁，需在官方直播间解锁后发言。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-room-locked' }, { reason: 'room-locked' })
        }
        if (parsedRoom.code === 'huya-send-channel-unavailable') {
          return makeOutcome('failed', '虎牙房间发送频道信息不完整或存在冲突，为避免发往错误频道已中止发送。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-send-channel-unavailable' }, { reason: 'channel-unavailable' })
        }
        return makeOutcome('failed', '无法确认虎牙房间身份，未发送弹幕', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-room-invalid' })
      }
      const room = parsedRoom.room

      // Only request sensitive cdnws.api.huya.com send credentials AFTER room identity & lock checks pass.
      const snapshot = await this.loadCredentialSnapshot(signal, 'send')
      check()
      if (
        snapshot.credentialRevision !== checkSnapshot.credentialRevision
        || !snapshot.hasCheckAuth
        || snapshot.authenticationKey !== checkSnapshot.authenticationKey
        || snapshot.cookieUid !== sendUid
      ) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      snapshotExpiresAtMs = snapshot.expiresAtMs
      check()

      if (!snapshot.scopeTrusted || !snapshot.sendHeader) {
        return makeOutcome('waiting-user', '虎牙发送凭据未通过域名作用域校验或不完整，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(),
          { code: 'huya-send-cookie-unavailable' })
      }
      if (snapshot.wsCookieTooLarge) {
        return makeOutcome('failed', '虎牙发送凭据超出限制，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-cookie-too-large' })
      }
      if (!snapshot.sendReady) {
        return makeOutcome('waiting-user', '虎牙发送凭据未通过域名作用域校验或不完整，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(),
          { code: 'huya-send-cookie-unavailable' })
      }
      const wsCookie = snapshot.wsCookie

      const verifiedExpiresAt = Math.min(this.now() + VERIFIED_IDENTITY_MAX_MS, snapshot.expiresAtMs ?? Number.POSITIVE_INFINITY)
      this.lastVerifiedFingerprint = snapshot.authenticationKey
      this.verified = {
        uid: sendUid,
        accountEpoch: sendEpoch,
        revision,
        authGeneration,
        localRevocationGen: this.localRevocationGen,
        credentialRevision: snapshot.credentialRevision,
        authentication: snapshot.authenticationKey,
        effectiveExpiresAt: verifiedExpiresAt,
        normalizedUserName: identity.normalizedUserName,
      }

      if (fontColor !== HUYA_DEFAULT_COLOR) {
        const verifiedPalette = this.getFreshVerifiedColorPalette(
          bareRoom,
          snapshot.authenticationKey,
          revision,
          authGeneration,
          snapshot.credentialRevision,
        )
        if (verifiedPalette && !verifiedPalette.options.some(option => option.value === fontColor && option.unlocked)) {
          return makeOutcome(
            'failed',
            '当前账号尚未解锁所选虎牙弹幕颜色，未发送弹幕。',
            sendEpoch,
            this.currentNextAllowedAt(),
            { reason: 'color-not-unlocked' },
            { reason: 'color-not-unlocked' },
          )
        }
      }

      if (startStatusRevision === null) {
        return makeOutcome('waiting-user', '暂时无法确认虎牙账号状态，请刷新后重试。', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-state-error' })
      }

      const uid = BigInt(sendUid)
      const requestId = this.nextRequestId()
      const result = await this.dispatchOverWebSocket(
        {
          uid,
          cookie: wsCookie,
          guid: cookieGuid(wsCookie),
          room,
          text,
          fontColor,
          requestId,
          authGuard: {
            platform: HUYA_PLATFORM_ID,
            authEpoch: startStatusRevision,
            accountEpoch: sendEpoch,
            credentialRevision: snapshot.credentialRevision,
          },
        },
        signal,
        check,
        async (wsSignal) => {
          check()
          if (this.deps.auth?.getStatus) {
            const freshStatus = await abortable(this.deps.auth.getStatus(HUYA_PLATFORM_ID), wsSignal)
            if (freshStatus) {
              this.loginBusyHint = Boolean(freshStatus.busy)
              if (
                freshStatus.busy
                || !freshStatus.loggedIn
                || freshStatus.revision !== startStatusRevision
                || (freshStatus.accountEpoch !== undefined && freshStatus.accountEpoch !== sendEpoch)
              ) {
                if (freshStatus.accountEpoch !== undefined) {
                  this.syncAuthoritativeEpoch(freshStatus.accountEpoch)
                }
                throw Object.assign(new Error('Send auth status changed before write'), { code: 'huya-account-changed' })
              }
            }
          }
          check()
          if (this.deps.auth?.getPlatformCredentials) {
            const freshCreds = await this.loadCredentialSnapshot(wsSignal)
            if (
              !freshCreds.hasCheckAuth
              || !freshCreds.scopeTrusted
              || !freshCreds.sendReady
              || freshCreds.credentialRevision !== snapshot.credentialRevision
              || freshCreds.cookieUid !== sendUid
              || freshCreds.authenticationKey !== snapshot.authenticationKey
              || (freshCreds.expiresAtMs !== null && this.now() >= freshCreds.expiresAtMs)
            ) {
              throw Object.assign(new Error('Send credentials changed before write'), { code: 'huya-account-changed' })
            }
          }
          check()
        },
        () => {
          this.nextAllowedAt = this.now() + HUYA_SEND_COOLDOWN_MS
          dispatched = true
        },
      )

      if (result.stage === 'verify-failed') {
        let revokedBySend = false
        if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
          this.revokeAuth()
          revokedBySend = true
        }
        return makeOutcome(
          'waiting-user',
          '虎牙发送通道未确认登录，请刷新账号或重新登录。',
          this.accountEpoch,
          this.currentNextAllowedAt(),
          { reason: 'verify-cookie-failed', validateCode: result.validate },
          revokedBySend ? { reason: 'verify-cookie-failed', validateCode: result.validate } : undefined,
        )
      }

      const { frame } = result
      const codes = {
        ...(frame.frameworkCode !== undefined ? { frameworkCode: frame.frameworkCode } : {}),
        ...(frame.rpcCode !== undefined ? { rpcCode: frame.rpcCode } : {}),
        ...(frame.status !== undefined ? { platformCode: frame.status } : {}),
      }

      if ((frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
        return makeOutcome('waiting-user', '虎牙发送通道未受理本次弹幕。', sendEpoch, this.currentNextAllowedAt(),
          { reason: 'platform-rejected', ...codes }, { reason: 'platform-rejected', ...codes })
      }
      if (frame.status === undefined) {
        return makeOutcome('waiting-user', UNCERTAIN, sendEpoch, this.currentNextAllowedAt(),
          { reason: 'invalid-receipt', ...codes }, { reason: 'invalid-receipt', ...codes })
      }
      if (!frame.explicitStatus && frame.rpcCode !== 0 && frame.frameworkCode !== 0) {
        return makeOutcome('waiting-user', UNCERTAIN, sendEpoch, this.currentNextAllowedAt(),
          { reason: 'invalid-receipt', ...codes }, { reason: 'invalid-receipt', ...codes })
      }
      if (frame.status === 905) {
        return makeOutcome('waiting-user', '虎牙要求绑定手机号后才能发言，请在虎牙官方完成后重试。', sendEpoch, this.currentNextAllowedAt(),
          { reason: 'bind-phone-required', ...codes }, { reason: 'bind-phone-required', ...codes })
      }
      if (frame.status !== 0) {
        const toast = frame.toast ?? ''
        if (/频繁|太快|稍后|休息/.test(toast)) {
          this.nextAllowedAt = Math.max(this.nextAllowedAt ?? 0, this.now() + RATE_LIMIT_COOLDOWN_MS)
          return makeOutcome('waiting-user', '发送过于频繁，请稍后再试。', sendEpoch, this.currentNextAllowedAt(),
            { reason: 'rate-limited', ...codes }, { reason: 'rate-limited', ...codes })
        }
        if (/登录/.test(toast)) {
          let revokedBySend = false
          if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
            this.revokeAuth()
            revokedBySend = true
          }
          const reason = revokedBySend ? 'send-auth-rejected' as const : 'platform-rejected' as const
          return makeOutcome('waiting-user', '虎牙发送接口未确认登录，请刷新账号状态。', this.accountEpoch, this.currentNextAllowedAt(),
            { reason, ...codes }, { reason, ...codes })
        }
        const message = /禁言|封禁|权限/.test(toast)
          ? '虎牙提示当前账号暂无此房间发言权限或已被禁言。'
          : '虎牙未受理本次弹幕，请到官方直播间确认状态。'
        return makeOutcome('waiting-user', message, sendEpoch, this.currentNextAllowedAt(),
          { reason: 'platform-rejected', ...codes }, { reason: 'platform-rejected', ...codes })
      }

      const notice = frame.notice
      if (notice) {
        if (
          (notice.uid !== undefined && (notice.uid < 0n || (notice.uid > 0n && notice.uid !== uid)))
          || (notice.presenterUid !== undefined && (notice.presenterUid < 0n || (notice.presenterUid > 0n && notice.presenterUid !== room.presenterUid)))
          || (notice.topSid !== undefined && (notice.topSid < 0n || (notice.topSid > 0n && notice.topSid !== room.topSid)))
          || (notice.subSid !== undefined && (notice.subSid < 0n || (notice.subSid > 0n && notice.subSid !== room.subSid)))
          || (notice.content && notice.content !== text)
        ) {
          return makeOutcome('waiting-user', UNCERTAIN, sendEpoch, this.currentNextAllowedAt(),
            { reason: 'invalid-receipt', ...codes }, { reason: 'invalid-receipt', ...codes })
        }
      }

      const echoKey = notice?.uid !== undefined && notice.uid === uid && notice.messageId
        ? this.deriveEchoKeyFor(bareRoom, sendEpoch, sendUid, notice.messageId)
        : undefined
      const noticeNickname = notice?.uid !== undefined && notice.uid === uid
        ? distinctHuyaNickname(notice.nickname, identity.rawUserName)
        : undefined
      if (
        noticeNickname
        && revision === this.revision
        && authGeneration === this.authGeneration
        && sendEpoch === this.accountEpoch
        && this.isCredentialRevisionCurrent(snapshot.credentialRevision)
        && !this.loginBusyHint
      ) {
        this.verifiedNicknameCache = { authentication: snapshot.authenticationKey, uid: sendUid, nickname: noticeNickname }
        if (this.cachedState?.authentication === snapshot.authenticationKey
          && this.cachedState.revision === revision
          && this.cachedState.authGeneration === authGeneration) {
          this.cachedState.value = { ...this.cachedState.value, nickname: noticeNickname }
        }
        if (this.lastAuthenticated?.authentication === snapshot.authenticationKey
          && this.lastAuthenticated.revision === revision
          && this.lastAuthenticated.authGeneration === authGeneration) {
          this.lastAuthenticated.value = { ...this.lastAuthenticated.value, nickname: noticeNickname }
        }
      }

      return makeOutcome(
        'accepted',
        '',
        sendEpoch,
        this.currentNextAllowedAt(),
        undefined,
        { reason: 'receipt-received', ...codes },
        { ...(echoKey ? { echoKey } : {}), ...(noticeNickname ? { nickname: noticeNickname } : {}) },
      )
    } catch (error) {
      const classified = classifyHuyaFailure(error, 'send')
      return makeOutcome(
        dispatched ? 'waiting-user' : 'failed',
        dispatched ? UNCERTAIN : '无法完成虎牙发送前检查，未发送弹幕',
        this.accountEpoch,
        this.currentNextAllowedAt(),
        classified.detail,
      )
    } finally {
      if (this.active === owner) this.active = null
    }
  }
}
