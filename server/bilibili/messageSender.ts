/** One explicit plain-text HTTP danmaku send for Bilibili. Credentials never leave main. */
import type { ProxyConfig } from '../config'
import { diagnosticDetails } from '../errorDetails'
import { httpErrorDetails } from '../httpError'
import { networkContext, routeCandidates, type NetworkContext } from '../networkPolicy'
import { safeFetch } from '../safeFetch'
import { abortable, cancelBody, cancelled, MAX_RESPONSE_BYTES } from '../douyu/actionHttp'
import { signBilibili } from '../danmaku/bilibiliClient'
import { bilibiliId, bilibiliRoomNumber, parseJsonPreservingUnsafeIntegers } from '../../src/core/bilibiliMetadata'
import {
  BILIBILI_DEFAULT_COLOR,
  BILIBILI_MESSAGE_DEFAULT_LIMIT,
  BILIBILI_MESSAGE_HARD_LIMIT,
  BILIBILI_SEND_COOLDOWN_MS,
  bilibiliCredentialStatus,
  bilibiliEmoteUnique,
  bilibiliMessageCodePointLength,
  bilibiliMessageColor,
  bilibiliMessageReply,
  bilibiliMessageRoom,
  bilibiliMessageText,
  parseBilibiliCookieHeader,
  type BilibiliSetColorInput,
  type BilibiliSetColorOutcome,
  type BilibiliSilentFilterType,
  type PlatformMessageInput,
  type PlatformMessageOutcome,
  type PlatformSendState,
} from '../../src/core/bilibiliMessage'
import {
  buildDefaultDanmakuColorPalette,
  isValidRgb24Color,
  rgbIntToHex,
  type DanmakuColorOption,
  type DanmakuColorPalette,
} from '../../src/core/danmakuColor'

const LIVE_ORIGIN = 'https://live.bilibili.com'
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const ROOM_USER_INFO_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByUser'
const DM_CONFIG_BY_GROUP_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/dM/GetDMConfigByGroup'
const SET_DM_CONFIG_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/dM/AjaxSetConfig'
const SEND_URL = 'https://api.live.bilibili.com/msg/send'
const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]
const TIMEOUT_MS = 15_000
const STATE_CACHE_MS = 15_000
const STATE_FAILURE_CACHE_MS = 2_500
const ROOM_LIMIT_CACHE_MS = 5 * 60_000
const ACTIVE_COLOR_CACHE_MS = 5 * 60_000
const COLOR_PALETTE_CACHE_MS = 120_000
const MAX_COLOR_CACHE_ENTRIES = 64
const MAX_OUTBOUND_COOKIE_HEADER_BYTES = 8_192
const MAX_ROOM_COOLDOWNS = 64
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
const BILIBILI_OK_NOTICES = new Set(['', '0', 'ok', 'success'])

/** Ignore known harmless Bilibili success placeholders (`""`, `"0"`, `"ok"`, `"success"`). */
function normalizeBilibiliSilentNotice(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return BILIBILI_OK_NOTICES.has(trimmed.toLowerCase()) ? '' : trimmed
}

/** Map Bilibili `/msg/send` `code === 0` filter tokens to allowlisted categories and user-facing copy without echoing raw upstream text. */
function classifyBilibiliSilentFilter(notice: string): {
  filterType: BilibiliSilentFilterType
  message: string
} {
  switch (notice.toLowerCase()) {
    case 'f':
      return {
        filterType: 'global-keyword',
        message: '弹幕触发哔哩哔哩全站敏感词，已被平台过滤未上屏（属于平台官方风控，非软件故障）。不会自动重发。',
      }
    case 'k':
      return {
        filterType: 'room-keyword',
        message: '弹幕包含当前直播间屏蔽词，已被房间过滤未上屏（非软件故障）。不会自动重发。',
      }
    case 'fire':
      return {
        filterType: 'prohibited-word',
        message: '弹幕触发哔哩哔哩违禁词限制，已被平台过滤未上屏（属于平台官方风控，非软件故障）。不会自动重发。',
      }
    case 'msg repeat':
      return {
        filterType: 'repeat',
        message: '弹幕内容与近期发言重复，已被平台拦截。不会自动重发。',
      }
    case 'max limit exceeded':
      return {
        filterType: 'limit-exceeded',
        message: '弹幕触发平台发言上限限制，未上屏。不会自动重发。',
      }
    default:
      return {
        filterType: 'unknown',
        message: '弹幕已被哔哩哔哩平台过滤，未上屏（属于平台风控拦截，非软件故障）。不会自动重发。',
      }
  }
}
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const PRIORITY_OUTBOUND_COOKIES = [
  'SESSDATA',
  'DedeUserID',
  'DedeUserID__ckMd5',
  'bili_jct',
  'buvid3',
  'buvid4',
  'buvid_fp',
  'b_nut',
  '_uuid',
  'LIVE_BUVID',
  'sid',
  'bili_ticket',
] as const

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const outcome = (
  status: PlatformMessageOutcome['status'],
  message: string,
  nextAllowedAt: number | null = null,
  detail?: unknown,
): PlatformMessageOutcome => ({
  status,
  message,
  nextAllowedAt,
  ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }),
})

function cookies(header: string): Map<string, string> {
  const values = parseBilibiliCookieHeader(header)
  if (!values) throw new Error('Invalid credentials')
  return values
}

function compactOutboundCookieHeader(header: string): string {
  if (header.length <= MAX_OUTBOUND_COOKIE_HEADER_BYTES) return header
  const values = cookies(header)
  const parts: string[] = []
  const included = new Set<string>()
  let total = 0
  const tryPush = (name: string, value: string, required: boolean): void => {
    const entry = `${name}=${value}`
    const added = parts.length === 0 ? entry.length : entry.length + 2
    if (!required && total + added > MAX_OUTBOUND_COOKIE_HEADER_BYTES) return
    parts.push(entry)
    included.add(name)
    total += added
  }
  for (const key of PRIORITY_OUTBOUND_COOKIES) {
    const value = values.get(key)
    if (value !== undefined) tryPush(key, value, key === 'SESSDATA' || key === 'DedeUserID' || key === 'bili_jct')
  }
  for (const [name, value] of values) {
    if (!included.has(name)) tryPush(name, value, false)
  }
  return parts.join('; ')
}

function authentication(header: string): string {
  const values = cookies(header)
  return JSON.stringify([values.get('SESSDATA') || '', values.get('DedeUserID') || '', values.get('bili_jct') || ''])
}

function colorAccountKey(header: string): string {
  const values = cookies(header)
  return JSON.stringify([values.get('SESSDATA') || '', values.get('DedeUserID') || ''])
}

function authenticationPair(sendHeader: string, navHeader: string): string {
  return `${authentication(sendHeader)}|${authentication(navHeader)}`
}

function hasBasicAuth(header: string): boolean {
  const values = cookies(header)
  return Boolean(values.get('SESSDATA') && /^[1-9]\d{0,19}$/.test(values.get('DedeUserID') ?? ''))
}

async function readBilibiliPayload(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) return null
  const advertised = response.headers.get('content-length')
  if (advertised && (!/^\d+$/.test(advertised) || Number(advertised) > MAX_RESPONSE_BYTES)) {
    cancelBody(response)
    return null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    for (;;) {
      if (signal.aborted) throw cancelled()
      const chunk = await abortable(reader.read(), signal)
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) return null
      chunks.push(chunk.value)
    }
    try {
      return parseJsonPreservingUnsafeIntegers(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return null
    }
  } finally {
    signal.removeEventListener('abort', abort)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function sanitizeNickname(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40)
  return clean || undefined
}

function extractWbiKey(navData: Record<string, unknown>): string | undefined {
  const wbi = record(navData.wbi_img)
  const seed = [wbi.img_url, wbi.sub_url]
    .map(url => typeof url === 'string' ? url.split('/').pop()!.split('.')[0] : '')
    .join('')
  if (!/^[0-9a-f]{64}$/i.test(seed)) return undefined
  return MIXIN.map(index => seed[index]).join('').slice(0, 32)
}

function parseModeInfoMessageId(data: Record<string, unknown>): string | undefined {
  const modeInfo = record(data.mode_info)
  let extra: Record<string, unknown> = {}
  if (typeof modeInfo.extra === 'string' && modeInfo.extra.length <= 16_384) {
    try { extra = record(parseJsonPreservingUnsafeIntegers(modeInfo.extra)) } catch { extra = {} }
  } else {
    extra = record(modeInfo.extra)
  }
  const idStr = typeof extra.id_str === 'string' ? extra.id_str.trim() : ''
  return /^[A-Za-z0-9_-]{1,80}$/.test(idStr) ? idStr : undefined
}

function parseBilibiliDecimalColor(value: unknown): number | undefined {
  if (typeof value === 'number') return isValidRgb24Color(value) ? value : undefined
  if (typeof value === 'string' && /^\d{1,8}$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return isValidRgb24Color(parsed) ? parsed : undefined
  }
  return undefined
}

const BILIBILI_COLOR_GROUP_LABELS: Record<string, { label: string; lockedHint: string }> = {
  普: { label: '普通', lockedHint: '需提升用户等级解锁' },
  航: { label: '大航海', lockedHint: '需开通本直播间大航海' },
  粉: { label: '粉丝团', lockedHint: '需提升粉丝勋章等级' },
  爷: { label: '老爷', lockedHint: '需开通老爷特权' },
  活: { label: '活动', lockedHint: '需参与官方活动解锁' },
}

function sanitizeColorLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 24)
  return clean || fallback
}

function parseBilibiliColorPalette(
  room: string,
  root: Record<string, unknown>,
  activeColor: number | undefined,
  checkedAt: number,
): DanmakuColorPalette | null {
  if (root.code !== 0) return null
  const data = record(root.data)
  if (!Array.isArray(data.group) || data.group.length > 32) return null

  const groups = data.group
    .map((entry, originalIndex) => {
      const item = record(entry)
      const sort = typeof item.sort === 'number' && Number.isFinite(item.sort) ? item.sort : originalIndex
      return { item, sort, originalIndex }
    })
    .sort((a, b) => (a.sort !== b.sort ? a.sort - b.sort : a.originalIndex - b.originalIndex))

  const byValue = new Map<number, DanmakuColorOption>()
  const order: number[] = []
  let totalRead = 0

  for (const { item } of groups) {
    const rawGroupName = sanitizeColorLabel(item.name, '其他')
    const mappedGroup = BILIBILI_COLOR_GROUP_LABELS[rawGroupName]
    const groupLabel = mappedGroup?.label ?? rawGroupName
    const lockedHint = mappedGroup?.lockedHint ?? '暂未解锁该弹幕颜色'
    const colors = Array.isArray(item.color) ? item.color : []
    for (const rawColor of colors) {
      if (++totalRead > 128) break
      const entry = record(rawColor)
      const colorValue = parseBilibiliDecimalColor(entry.color)
      if (colorValue === undefined) continue
      const unlocked = entry.status === 1 || colorValue === BILIBILI_DEFAULT_COLOR
      const hex = rgbIntToHex(colorValue)
      const name = sanitizeColorLabel(entry.name, colorValue === BILIBILI_DEFAULT_COLOR ? '默认白色' : hex.toUpperCase())
      const option: DanmakuColorOption = {
        value: colorValue,
        name: colorValue === BILIBILI_DEFAULT_COLOR ? '默认白色' : name,
        hex,
        unlocked,
        group: colorValue === BILIBILI_DEFAULT_COLOR ? '基础' : groupLabel,
        ...(!unlocked ? { hint: lockedHint } : {}),
      }
      const existing = byValue.get(colorValue)
      if (!existing) {
        byValue.set(colorValue, option)
        order.push(colorValue)
      } else if (!existing.unlocked && option.unlocked) {
        byValue.set(colorValue, option)
      }
    }
  }

  const defaultOption: DanmakuColorOption = {
    value: BILIBILI_DEFAULT_COLOR,
    name: '默认白色',
    hex: '#ffffff',
    unlocked: true,
    group: '基础',
  }
  const options: DanmakuColorOption[] = [defaultOption]
  for (const value of order) {
    if (value === BILIBILI_DEFAULT_COLOR) continue
    const opt = byValue.get(value)
    if (opt) options.push(opt)
  }

  return {
    platform: 'bilibili',
    room,
    verified: true,
    defaultColor: BILIBILI_DEFAULT_COLOR,
    ...(activeColor !== undefined ? { activeColor } : {}),
    options,
    checkedAt,
  }
}

interface NavIdentity {
  status: 'authenticated' | 'anonymous' | 'unavailable'
  uid?: string
  nickname?: string
  wbiKey?: string
  detail?: import('../../src/core/errorDetails').ErrorDetails
}

export interface BilibiliMessageSenderDependencies {
  proxy: ProxyConfig
  cookieHeader: (url: string) => Promise<string>
  isLoginBusy?: () => boolean
  network?: () => NetworkContext
  userAgent?: string
  now?: () => number
  fetchImpl?: typeof fetch
  resolve?: (host: string) => Promise<string[]>
}

export class BilibiliMessageSender {
  private readonly lifetime = new AbortController()
  private active: AbortController | null = null
  private revision = 0
  private readonly roomCooldowns = new Map<string, { authentication: string; until: number }>()
  private globalRateLimit: { authentication: string; until: number } | null = null
  private readonly now: () => number
  private readonly userAgent: string
  private cachedState: {
    authentication: string
    revision: number
    expiresAt: number
    wbiKey?: string
    value: PlatformSendState
  } | null = null
  private readingState: {
    authentication: string
    revision: number
    controller: AbortController
    promise: Promise<{ value: PlatformSendState; wbiKey?: string }>
  } | null = null
  private readonly roomLimits = new Map<string, { revision: number; authentication: string; expiresAt: number; length: number }>()
  private readonly roomActiveColors = new Map<string, { revision: number; authentication: string; expiresAt: number; version: number; color: number }>()
  private readonly roomColorDirty = new Map<string, { revision: number; authentication: string }>()
  private readonly roomColorVersions = new Map<string, number>()
  private readonly colorPalettes = new Map<string, { revision: number; authentication: string; expiresAt: number; palette: DanmakuColorPalette }>()

  constructor(private readonly deps: BilibiliMessageSenderDependencies) {
    this.now = deps.now ?? Date.now
    this.userAgent = deps.userAgent?.trim() || DEFAULT_USER_AGENT
  }

  /** Called before and after account transitions, login/logout or browser imports. */
  invalidate(): void {
    this.revision++
    this.cachedState = null
    this.readingState?.controller.abort()
    this.readingState = null
    this.roomLimits.clear()
    this.roomActiveColors.clear()
    this.roomColorDirty.clear()
    this.roomColorVersions.clear()
    this.colorPalettes.clear()
    this.roomCooldowns.clear()
    this.globalRateLimit = null
    this.active?.abort()
  }

  private bumpRoomColorVersion(roomId: string): number {
    const next = (this.roomColorVersions.get(roomId) ?? 0) + 1
    if (this.roomColorVersions.size >= MAX_COLOR_CACHE_ENTRIES && !this.roomColorVersions.has(roomId)) {
      const oldest = this.roomColorVersions.keys().next().value
      if (oldest !== undefined) this.roomColorVersions.delete(oldest)
    }
    this.roomColorVersions.set(roomId, next)
    return next
  }

  private setRoomActiveColorCache(roomId: string, revision: number, authKey: string, version: number, color: number): void {
    if (this.roomActiveColors.size >= MAX_COLOR_CACHE_ENTRIES && !this.roomActiveColors.has(roomId)) {
      const oldest = this.roomActiveColors.keys().next().value
      if (oldest !== undefined) this.roomActiveColors.delete(oldest)
    }
    this.roomActiveColors.set(roomId, {
      revision,
      authentication: authKey,
      expiresAt: this.now() + ACTIVE_COLOR_CACHE_MS,
      version,
      color,
    })
  }

  private isRoomColorDirty(roomId: string, revision: number, authKey: string): boolean {
    const dirtyEntry = this.roomColorDirty.get(roomId)
    return Boolean(dirtyEntry && dirtyEntry.revision === revision && dirtyEntry.authentication === authKey)
  }

  private getFreshActiveColor(roomId: string, revision: number, authKey: string): number | undefined {
    if (this.isRoomColorDirty(roomId, revision, authKey)) return undefined
    const cached = this.roomActiveColors.get(roomId)
    if (cached && cached.revision === revision && cached.authentication === authKey && this.now() < cached.expiresAt) {
      return cached.color
    }
    return undefined
  }

  dispose(): void {
    this.invalidate()
    this.lifetime.abort()
  }

  private readCooldown(roomId: string, authKey?: string): number | null {
    const currentNow = this.now()
    for (const [key, entry] of this.roomCooldowns) {
      if (entry.until <= currentNow) this.roomCooldowns.delete(key)
    }
    if (this.globalRateLimit && this.globalRateLimit.until <= currentNow) {
      this.globalRateLimit = null
    }
    let nextAllowed: number | null = null
    const roomEntry = this.roomCooldowns.get(roomId)
    if (roomEntry && roomEntry.until > currentNow && (authKey === undefined || roomEntry.authentication === authKey)) {
      nextAllowed = roomEntry.until
    }
    if (
      this.globalRateLimit
      && this.globalRateLimit.until > currentNow
      && (authKey === undefined || this.globalRateLimit.authentication === authKey)
    ) {
      nextAllowed = nextAllowed === null ? this.globalRateLimit.until : Math.max(nextAllowed, this.globalRateLimit.until)
    }
    return nextAllowed
  }

  private setRoomCooldown(roomId: string, authKey: string, until: number): void {
    if (this.roomCooldowns.size >= MAX_ROOM_COOLDOWNS && !this.roomCooldowns.has(roomId)) {
      const oldest = this.roomCooldowns.keys().next().value
      if (oldest !== undefined) this.roomCooldowns.delete(oldest)
    }
    this.roomCooldowns.set(roomId, { authentication: authKey, until })
  }

  private clearRoomCooldown(roomId: string): void {
    this.roomCooldowns.delete(roomId)
  }

  private signal(parent?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(TIMEOUT_MS), ...(parent ? [parent] : [])])
  }

  private async header(url: string, signal: AbortSignal): Promise<string> {
    const result = await abortable(this.deps.cookieHeader(url), signal)
    cookies(result)
    return result
  }

  private singleCandidateNetwork(): NetworkContext {
    const context = this.deps.network?.() ?? networkContext('bilibili')
    return {
      route: async raw => {
        const route = routeCandidates(await context.route(raw)).find(item => item.kind !== 'unsupported')
        return route ?? { kind: 'unsupported' }
      },
    }
  }

  private async request(
    url: string,
    hosts: readonly string[],
    header: string,
    signal: AbortSignal,
    options: {
      method: 'GET' | 'POST'
      referer: string
      body?: string
      contentType?: string
      beforeRequest?: () => void
      onRequestBodySent?: () => void
    },
  ): Promise<Response> {
    const outboundCookie = compactOutboundCookieHeader(header)
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Referer: options.referer,
      Origin: LIVE_ORIGIN,
      Accept: 'application/json, text/plain, */*',
      Cookie: outboundCookie,
      ...(options.contentType ? { 'Content-Type': options.contentType } : {}),
    }
    signal.throwIfAborted()
    const { fetchImpl } = this.deps
    const { onRequestBodySent } = options
    const work = safeFetch(
      url,
      { ...this.deps.proxy, enabled: true, hosts: [...hosts], allowNonStandardPorts: false, maxRedirects: 0 },
      {
        method: options.method,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal,
        network: this.singleCandidateNetwork(),
        beforeRequest: options.beforeRequest,
        onRequestBodySent: fetchImpl ? undefined : onRequestBodySent,
        // Offline fetch fixtures replace the socket write as well as the response.
        fetchImpl: fetchImpl && onRequestBodySent ? (input, init) => {
          onRequestBodySent()
          return fetchImpl(input, init)
        } : fetchImpl,
        resolve: this.deps.resolve,
      },
    )
    void work.then(result => { if (signal.aborted) cancelBody(result.response) }, () => {})
    const result = await abortable(work, signal)
    if (result.finalUrl.href !== url) {
      cancelBody(result.response)
      throw new Error('Unexpected action destination')
    }
    return result.response
  }

  private async readNav(header: string, signal: AbortSignal): Promise<NavIdentity> {
    const response = await this.request(NAV_URL, ['api.bilibili.com'], header, signal, {
      method: 'GET',
      referer: `${LIVE_ORIGIN}/`,
    })
    if (!response.ok) {
      throw Object.assign(new Error('Identity unavailable'), await httpErrorDetails(response))
    }
    const raw = record(await readBilibiliPayload(response, signal))
    const code = typeof raw.code === 'number' && Number.isSafeInteger(raw.code) ? raw.code : undefined
    const data = record(raw.data)
    if (code === -101 || (code === 0 && data.isLogin === false)) {
      this.cachedState = null
      return {
        status: 'anonymous',
        detail: diagnosticDetails({ status: response.status, platformCode: code }),
      }
    }
    const uid = bilibiliId(data.mid)
    if (code === 0 && data.isLogin === true && uid) {
      return {
        status: 'authenticated',
        uid,
        nickname: sanitizeNickname(data.uname),
        wbiKey: extractWbiKey(data),
      }
    }
    return {
      status: 'unavailable',
      detail: diagnosticDetails({ status: response.status, platformCode: code }),
    }
  }

  /**
   * Read room-specific danmaku length limit and current active color via `getInfoByUser`
   * (WBI-signed when nav provided `wbi_img`). Always scopes cookies strictly to the target
   * `/xlive/...` URL and never clears an unconfirmed dirty color-write marker.
   */
  private async readRoomConfig(
    roomId: string,
    navHeader: string,
    authKey: string,
    revision: number,
    wbiKey: string | undefined,
    signal: AbortSignal,
    refresh: boolean,
  ): Promise<{ length?: number; activeColor?: number }> {
    const cachedLimit = this.roomLimits.get(roomId)
    const freshLimit = !refresh && cachedLimit && cachedLimit.revision === revision && cachedLimit.authentication === authKey && this.now() < cachedLimit.expiresAt
      ? cachedLimit.length
      : undefined
    const colorAuthKey = colorAccountKey(navHeader)
    const dirtyAtStart = this.isRoomColorDirty(roomId, revision, colorAuthKey)
    const activeAtStart = this.active !== null
    const freshColor = !refresh && !dirtyAtStart ? this.getFreshActiveColor(roomId, revision, colorAuthKey) : undefined
    if (freshLimit !== undefined && !dirtyAtStart && freshColor !== undefined) {
      return {
        length: freshLimit,
        activeColor: freshColor,
      }
    }
    const startColorVersion = this.roomColorVersions.get(roomId) ?? 0
    try {
      const params: Record<string, string> = { room_id: roomId }
      const query = wbiKey
        ? signBilibili({ ...params, wts: String(Math.floor(this.now() / 1000)) }, wbiKey)
        : new URLSearchParams(params).toString()
      const url = `${ROOM_USER_INFO_URL}?${query}`
      const infoHeader = await this.header(url, signal)
      if (!hasBasicAuth(infoHeader) || bilibiliCredentialStatus(infoHeader, navHeader).inconsistent) {
        return {
          ...(freshLimit !== undefined ? { length: freshLimit } : {}),
          ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
        }
      }
      const response = await this.request(url, ['api.live.bilibili.com'], infoHeader, signal, {
        method: 'GET',
        referer: `${LIVE_ORIGIN}/${roomId}`,
      })
      if (!response.ok) {
        cancelBody(response)
        return {
          ...(freshLimit !== undefined ? { length: freshLimit } : {}),
          ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
        }
      }
      const root = record(await readBilibiliPayload(response, signal))
      if (root.code !== 0) {
        return {
          ...(freshLimit !== undefined ? { length: freshLimit } : {}),
          ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
        }
      }
      const property = record(record(root.data).property)
      const danmu = record(property.danmu)
      const rawLength = danmu.length
      const length = typeof rawLength === 'number' && Number.isSafeInteger(rawLength) && rawLength > 0 && rawLength <= BILIBILI_MESSAGE_HARD_LIMIT
        ? rawLength
        : freshLimit
      const parsedColor = parseBilibiliDecimalColor(danmu.color)
      if (revision === this.revision && !signal.aborted) {
        if (length !== undefined) {
          this.roomLimits.set(roomId, {
            revision,
            authentication: authKey,
            expiresAt: this.now() + ROOM_LIMIT_CACHE_MS,
            length,
          })
        }
        // Only commit activeColor from GET when no write was active/dirty and no newer AjaxSetConfig raced ahead.
        // Never clear roomColorDirty from GET: only an explicit succeeded AjaxSetConfig may clear an uncertain write.
        if (
          parsedColor !== undefined
          && !dirtyAtStart
          && !activeAtStart
          && this.active === null
          && !this.isRoomColorDirty(roomId, revision, colorAuthKey)
          && (this.roomColorVersions.get(roomId) ?? 0) === startColorVersion
        ) {
          this.setRoomActiveColorCache(roomId, revision, colorAuthKey, startColorVersion, parsedColor)
        }
      }
      const latestActiveColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
      return {
        ...(length !== undefined ? { length } : {}),
        ...(latestActiveColor !== undefined ? { activeColor: latestActiveColor } : {}),
      }
    } catch {
      return {
        ...(freshLimit !== undefined ? { length: freshLimit } : {}),
        ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
      }
    }
  }

  private async readBaseState(
    sendHeader: string,
    navHeader: string,
    signal: AbortSignal,
    revision: number,
  ): Promise<{ value: PlatformSendState; wbiKey?: string }> {
    if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) throw new Error('Account changed')
    const identity = await this.readNav(navHeader, signal)
    if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) throw new Error('Account changed')
    const [latestSendHeader, latestNavHeader] = await Promise.all([
      this.header(SEND_URL, signal),
      this.header(NAV_URL, signal),
    ])
    if (
      revision !== this.revision
      || authenticationPair(sendHeader, navHeader) !== authenticationPair(latestSendHeader, latestNavHeader)
    ) {
      throw new Error('Account changed')
    }
    if (identity.status === 'anonymous') {
      return {
        value: {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'expired',
          message: '哔哩哔哩登录已失效，请重新登录',
          detail: identity.detail,
        },
      }
    }
    if (identity.status !== 'authenticated' || !identity.uid) {
      return {
        value: {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'unavailable',
          message: '暂时无法确认哔哩哔哩账号状态，请刷新后重试',
          detail: identity.detail,
        },
      }
    }
    const credential = bilibiliCredentialStatus(latestSendHeader, latestNavHeader)
    const sendCookies = cookies(latestSendHeader)
    if (credential.inconsistent || !hasBasicAuth(latestSendHeader) || sendCookies.get('DedeUserID') !== identity.uid) {
      return {
        wbiKey: identity.wbiKey,
        value: {
          platform: 'bilibili',
          loggedIn: true,
          canSend: false,
          loginState: 'authenticated',
          uid: identity.uid,
          nickname: identity.nickname,
          ...(credential.missingCredentialFields ? { missingCredentialFields: credential.missingCredentialFields } : {}),
          message: '当前哔哩哔哩子域登录凭据不一致，请重新登录后再发送',
          detail: diagnosticDetails({
            code: 'bilibili-credential-mismatch',
            missingCredentialFields: credential.missingCredentialFields ?? ['SESSDATA', 'DedeUserID'],
          }),
        },
      }
    }
    if (!credential.canSend) {
      return {
        wbiKey: identity.wbiKey,
        value: {
          platform: 'bilibili',
          loggedIn: true,
          canSend: false,
          loginState: 'authenticated',
          uid: identity.uid,
          nickname: identity.nickname,
          missingCredentialFields: credential.missingCredentialFields,
          message: '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再发送',
          detail: diagnosticDetails({ code: 'bilibili-csrf-missing', missingCredentialFields: credential.missingCredentialFields }),
        },
      }
    }
    return {
      wbiKey: identity.wbiKey,
      value: {
        platform: 'bilibili',
        loggedIn: true,
        canSend: true,
        loginState: 'authenticated',
        uid: identity.uid,
        nickname: identity.nickname,
        message: '可发送普通文字弹幕',
      },
    }
  }

  async state(room?: string, parent?: AbortSignal, refresh = false): Promise<PlatformSendState> {
    const signal = this.signal(parent)
    const revision = this.revision
    let authKey: string | null = null
    const busy = (): PlatformSendState => ({
      platform: 'bilibili',
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      message: '正在重新登录哔哩哔哩',
    })
    try {
      if (this.deps.isLoginBusy?.()) return busy()
      const [sendHeader, navHeader] = await Promise.all([
        this.header(SEND_URL, signal),
        this.header(NAV_URL, signal),
      ])
      if (this.deps.isLoginBusy?.()) return busy()
      if (revision !== this.revision || signal.aborted) throw new Error('Account changed')
      if (!hasBasicAuth(navHeader) && !hasBasicAuth(sendHeader)) {
        return {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'signed-out',
          message: '登录哔哩哔哩后可发送弹幕',
        }
      }
      if (!hasBasicAuth(navHeader)) {
        return {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'expired',
          message: '当前哔哩哔哩子域登录凭据不完整，请重新登录',
          detail: diagnosticDetails({ code: 'bilibili-credential-mismatch', missingCredentialFields: ['SESSDATA', 'DedeUserID'] }),
        }
      }
      authKey = authenticationPair(sendHeader, navHeader)
      let base: PlatformSendState
      let wbiKey: string | undefined
      const cached = this.cachedState
      if (!refresh && cached && cached.authentication === authKey && cached.revision === revision && this.now() < cached.expiresAt) {
        base = structuredClone(cached.value)
        wbiKey = cached.wbiKey
      } else {
        let reading = this.readingState
        if (!reading || reading.authentication !== authKey || reading.revision !== revision) {
          reading?.controller.abort()
          const controller = new AbortController()
          const sharedSignal = this.signal(controller.signal)
          const promise = this.readBaseState(sendHeader, navHeader, sharedSignal, revision).then(result => {
            if (revision === this.revision && !sharedSignal.aborted && !this.deps.isLoginBusy?.()) {
              this.cachedState = {
                authentication: authKey!,
                revision,
                wbiKey: result.wbiKey,
                value: result.value,
                expiresAt: this.now() + (result.value.loginState === 'authenticated' ? STATE_CACHE_MS : STATE_FAILURE_CACHE_MS),
              }
            }
            return result
          }).finally(() => {
            if (this.readingState?.promise === promise) this.readingState = null
          })
          reading = { authentication: authKey, revision, controller, promise }
          this.readingState = reading
        }
        const resolved = await abortable(reading.promise, signal)
        if (this.deps.isLoginBusy?.()) return busy()
        if (revision !== this.revision || signal.aborted) throw new Error('Account changed')
        base = structuredClone(resolved.value)
        wbiKey = resolved.wbiKey
      }
      if (base.canSend && bilibiliMessageRoom(room)) {
        const roomId = room.slice(9)
        const roomConfig = await this.readRoomConfig(roomId, navHeader, authKey, revision, wbiKey, signal, refresh)
        if (this.deps.isLoginBusy?.()) return busy()
        if (revision !== this.revision || signal.aborted) throw new Error('Account changed')
        base.maxLength = roomConfig.length ?? BILIBILI_MESSAGE_DEFAULT_LIMIT
      }
      return base
    } catch (error) {
      if (this.deps.isLoginBusy?.()) return busy()
      const value: PlatformSendState = {
        platform: 'bilibili',
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法核对哔哩哔哩账号状态，请检查网络并刷新后重试',
        detail: diagnosticDetails(error),
      }
      if (authKey !== null && revision === this.revision && !signal.aborted) {
        this.cachedState = {
          authentication: authKey,
          revision,
          value,
          expiresAt: this.now() + STATE_FAILURE_CACHE_MS,
        }
      }
      return value
    }
  }

  /** Read the room's official danmaku color groups and unlock status via `GetDMConfigByGroup`. */
  async getDanmakuColors(room: string, parent?: AbortSignal, refresh = false): Promise<DanmakuColorPalette> {
    if (!bilibiliMessageRoom(room)) {
      return buildDefaultDanmakuColorPalette('bilibili', String(room ?? ''), {
        notice: '哔哩哔哩房间号无效',
        checkedAt: this.now(),
      })
    }
    const roomId = bilibiliRoomNumber(room.slice(9))
    if (!roomId) {
      return buildDefaultDanmakuColorPalette('bilibili', room, {
        notice: '哔哩哔哩房间号无效',
        checkedAt: this.now(),
      })
    }
    const signal = this.signal(parent)
    const revision = this.revision
    try {
      if (this.deps.isLoginBusy?.()) {
        return buildDefaultDanmakuColorPalette('bilibili', room, { notice: '哔哩哔哩正在重新登录', checkedAt: this.now() })
      }
      const sendState = await this.state(room, signal, refresh)
      if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) {
        return buildDefaultDanmakuColorPalette('bilibili', room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      if (!sendState.loggedIn || !sendState.canSend) {
        return buildDefaultDanmakuColorPalette('bilibili', room, { notice: sendState.message, checkedAt: this.now() })
      }
      const [sendHeader, navHeader] = await Promise.all([
        this.header(SEND_URL, signal),
        this.header(NAV_URL, signal),
      ])
      if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) {
        return buildDefaultDanmakuColorPalette('bilibili', room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      const authKey = authenticationPair(sendHeader, navHeader)
      const colorAuthKey = colorAccountKey(navHeader)
      const latestActiveColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
      const cached = this.colorPalettes.get(roomId)
      if (!refresh && cached && cached.revision === revision && cached.authentication === colorAuthKey && this.now() < cached.expiresAt) {
        const { activeColor: _cachedActive, ...rest } = cached.palette
        return structuredClone(latestActiveColor !== undefined ? { ...rest, activeColor: latestActiveColor } : rest)
      }
      const wbiKey = this.cachedState?.revision === revision && this.cachedState.authentication === authKey
        ? this.cachedState.wbiKey
        : undefined
      const params: Record<string, string> = { room_id: roomId }
      const query = wbiKey
        ? signBilibili({ ...params, wts: String(Math.floor(this.now() / 1000)) }, wbiKey)
        : new URLSearchParams(params).toString()
      const url = `${DM_CONFIG_BY_GROUP_URL}?${query}`
      const paletteHeader = await this.header(url, signal)
      if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) {
        return buildDefaultDanmakuColorPalette('bilibili', room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      if (!hasBasicAuth(paletteHeader) || bilibiliCredentialStatus(paletteHeader, navHeader).inconsistent) {
        return buildDefaultDanmakuColorPalette('bilibili', room, {
          notice: '当前哔哩哔哩弹幕配置路径凭据不完整，请重新登录后重试',
          checkedAt: this.now(),
        })
      }
      const response = await this.request(url, ['api.live.bilibili.com'], paletteHeader, signal, {
        method: 'GET',
        referer: `${LIVE_ORIGIN}/${roomId}`,
      })
      if (!response.ok) {
        cancelBody(response)
        return buildDefaultDanmakuColorPalette('bilibili', room, {
          notice: '暂时无法读取哔哩哔哩弹幕颜色列表，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      const root = record(await readBilibiliPayload(response, signal))
      if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) {
        return buildDefaultDanmakuColorPalette('bilibili', room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      const currentActiveColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
      const palette = parseBilibiliColorPalette(room, root, currentActiveColor, this.now())
      if (!palette) {
        return buildDefaultDanmakuColorPalette('bilibili', room, {
          notice: '暂时无法解析哔哩哔哩弹幕颜色配置，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      if (this.colorPalettes.size >= MAX_COLOR_CACHE_ENTRIES && !this.colorPalettes.has(roomId)) {
        const oldest = this.colorPalettes.keys().next().value
        if (oldest !== undefined) this.colorPalettes.delete(oldest)
      }
      this.colorPalettes.set(roomId, {
        revision,
        authentication: colorAuthKey,
        expiresAt: this.now() + COLOR_PALETTE_CACHE_MS,
        palette,
      })
      return structuredClone(palette)
    } catch {
      return buildDefaultDanmakuColorPalette('bilibili', room, {
        notice: '暂时无法读取哔哩哔哩弹幕颜色列表，可点击刷新重试',
        checkedAt: this.now(),
      })
    }
  }

  /**
   * Persist room danmaku color via `AjaxSetConfig`. Caller MUST already hold `this.active`.
   * Invalidates cached activeColor immediately when the HTTP body is dispatched so timeouts/aborts
   * never leave a stale active color assumption. Never touches send cooldowns.
   */
  private async applyRoomColorUnlocked(params: {
    roomId: string
    color: number
    csrf: string
    sendHeader: string
    authKey: string
    revision: number
    signal: AbortSignal
    check: () => void
  }): Promise<
    | { ok: true; color: number }
    | {
      ok: false
      status: 'waiting-user' | 'failed'
      reason: NonNullable<PlatformMessageOutcome['diagnostic']>['reason']
      httpStatus: number
      platformCode?: number
      message: string
      detail?: unknown
    }
  > {
    const { roomId, color, csrf, sendHeader, authKey, revision, signal, check } = params
    const form = new URLSearchParams({
      room_id: roomId,
      color: `0x${color.toString(16).padStart(6, '0')}`,
      csrf,
      csrf_token: csrf,
    })
    let colorDispatched = false
    let writeVersion = this.roomColorVersions.get(roomId) ?? 0
    try {
      check()
      const response = await this.request(SET_DM_CONFIG_URL, ['api.live.bilibili.com'], sendHeader, signal, {
        method: 'POST',
        referer: `${LIVE_ORIGIN}/${roomId}`,
        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
        body: form.toString(),
        beforeRequest: check,
        onRequestBodySent: () => {
          if (colorDispatched) return
          colorDispatched = true
          writeVersion = this.bumpRoomColorVersion(roomId)
          this.roomActiveColors.delete(roomId)
          this.roomColorDirty.set(roomId, { revision, authentication: authKey })
        },
      })
      const rawPayload = await readBilibiliPayload(response, signal)
      check()
      const root = record(rawPayload)
      const platformCode = typeof root.code === 'number' && Number.isSafeInteger(root.code) ? root.code : undefined
      if (platformCode === 0 && response.ok) {
        const committedVersion = this.bumpRoomColorVersion(roomId)
        this.roomColorDirty.delete(roomId)
        this.setRoomActiveColorCache(roomId, revision, authKey, Math.max(writeVersion, committedVersion), color)
        return { ok: true, color }
      }
      if (platformCode === -101) {
        this.cachedState = null
        return {
          ok: false,
          status: 'waiting-user',
          reason: 'login-required',
          httpStatus: response.status,
          platformCode,
          message: '哔哩哔哩登录已失效，请重新登录',
        }
      }
      if (platformCode === -111) {
        this.cachedState = null
        return {
          ok: false,
          status: 'waiting-user',
          reason: 'csrf-invalid',
          httpStatus: response.status,
          platformCode,
          message: '哔哩哔哩安全校验（CSRF）未通过，请重新登录后再试',
        }
      }
      if (platformCode === -500) {
        this.colorPalettes.delete(roomId)
        return {
          ok: false,
          status: 'failed',
          reason: 'color-not-unlocked',
          httpStatus: response.status,
          platformCode,
          message: '当前账号尚未解锁所选哔哩哔哩弹幕颜色',
        }
      }
      if (platformCode === 10064002 || platformCode === 10065107) {
        this.colorPalettes.delete(roomId)
        return {
          ok: false,
          status: 'failed',
          reason: 'platform-rejected',
          httpStatus: response.status,
          platformCode,
          message: '所选哔哩哔哩弹幕颜色在当前直播间不可用',
        }
      }
      return {
        ok: false,
        status: colorDispatched ? 'waiting-user' : 'failed',
        reason: response.ok ? 'platform-rejected' : 'http-rejected',
        httpStatus: response.status,
        ...(platformCode !== undefined ? { platformCode } : {}),
        message: platformCode !== undefined
          ? `哔哩哔哩未能切换弹幕颜色（错误码 ${platformCode}）`
          : '未能确认哔哩哔哩弹幕颜色切换结果',
      }
    } catch (error) {
      return {
        ok: false,
        status: colorDispatched ? 'waiting-user' : 'failed',
        reason: 'http-rejected',
        httpStatus: 0,
        message: colorDispatched ? '切换哔哩哔哩弹幕颜色超时或连接中断，请重试' : '无法完成哔哩哔哩弹幕颜色设置',
        detail: error,
      }
    }
  }

  /** Set the active Bilibili room danmaku color via `AjaxSetConfig` under the shared write lock. */
  async setDanmakuColor(
    input: BilibiliSetColorInput,
    parent?: AbortSignal,
    current: () => boolean = () => true,
  ): Promise<BilibiliSetColorOutcome> {
    if (!bilibiliMessageRoom(input?.room) || !bilibiliId(input?.expectedUid) || !isValidRgb24Color(input?.color)) {
      return { status: 'failed', message: '哔哩哔哩弹幕颜色参数无效。' }
    }
    const roomId = bilibiliRoomNumber(input.room.slice(9))
    if (!roomId) return { status: 'failed', message: '哔哩哔哩房间号无效。' }
    if (this.deps.isLoginBusy?.()) return { status: 'waiting-user', message: '哔哩哔哩正在重新登录，请等待登录完成。' }
    if (this.lifetime.signal.aborted || parent?.aborted || !current()) return { status: 'failed', message: '颜色切换已取消。' }
    if (this.active) return { status: 'waiting-user', message: '正在处理上一条哔哩哔哩发送或改色请求，请稍候。' }

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision || !current() || this.deps.isLoginBusy?.()) throw new Error('Color context changed')
    }
    try {
      const [setColorHeader, navHeader] = await Promise.all([
        this.header(SET_DM_CONFIG_URL, signal),
        this.header(NAV_URL, signal),
      ])
      check()
      const credential = bilibiliCredentialStatus(setColorHeader, navHeader)
      if (!hasBasicAuth(setColorHeader) && !hasBasicAuth(navHeader)) {
        return { status: 'waiting-user', message: '请先登录哔哩哔哩。' }
      }
      if (credential.inconsistent || !hasBasicAuth(setColorHeader) || !hasBasicAuth(navHeader)) {
        return { status: 'waiting-user', message: '当前哔哩哔哩子域或路径登录凭据不一致，请重新登录后再试。' }
      }
      if (!credential.canSend) {
        return { status: 'waiting-user', message: '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再试。' }
      }
      const authKey = authenticationPair(setColorHeader, navHeader)
      const identity = await this.readNav(navHeader, signal)
      check()
      if (identity.status === 'anonymous') {
        return { status: 'waiting-user', message: '哔哩哔哩登录已失效，请重新登录。', detail: identity.detail }
      }
      if (identity.status !== 'authenticated' || !identity.uid) {
        return { status: 'waiting-user', message: '暂时无法核对哔哩哔哩账号，请稍后重试。', detail: identity.detail }
      }
      if (identity.uid !== input.expectedUid) {
        return { status: 'waiting-user', message: '哔哩哔哩发送账号已变化，请刷新账号状态。' }
      }
      const [latestSetColorHeader, latestNavHeader] = await Promise.all([
        this.header(SET_DM_CONFIG_URL, signal),
        this.header(NAV_URL, signal),
      ])
      check()
      if (authenticationPair(latestSetColorHeader, latestNavHeader) !== authKey) throw new Error('Account changed')
      const cookieMap = cookies(latestSetColorHeader)
      const csrf = cookieMap.get('bili_jct')
      if (!csrf || cookieMap.get('DedeUserID') !== identity.uid) {
        return { status: 'waiting-user', message: '哔哩哔哩发送凭据已变化，请刷新账号状态。' }
      }
      const applied = await this.applyRoomColorUnlocked({
        roomId,
        color: input.color,
        csrf,
        sendHeader: latestSetColorHeader,
        authKey: colorAccountKey(latestNavHeader),
        revision,
        signal,
        check,
      })
      if (applied.ok) {
        return { status: 'succeeded', color: applied.color, message: '已切换弹幕颜色' }
      }
      return {
        status: applied.status,
        message: applied.message,
        ...(applied.detail !== undefined ? { detail: diagnosticDetails(applied.detail) } : {}),
      }
    } catch (error) {
      return {
        status: 'failed',
        message: '无法完成哔哩哔哩弹幕颜色切换',
        detail: diagnosticDetails(error),
      }
    } finally {
      if (this.active === owner) this.active = null
    }
  }

  async send(
    input: PlatformMessageInput,
    parent?: AbortSignal,
    current: () => boolean = () => true,
  ): Promise<PlatformMessageOutcome> {
    const isEmote = input?.dmType === 1
    if (input?.dmType !== undefined && input.dmType !== 1) {
      return outcome('failed', '哔哩哔哩弹幕类型无效，未发送弹幕。')
    }
    const parsedColor = bilibiliMessageColor(input?.color)
    if (parsedColor === null || (isEmote && parsedColor !== undefined)) {
      return outcome('failed', '哔哩哔哩弹幕颜色参数无效，未发送弹幕。')
    }
    const text = isEmote ? bilibiliEmoteUnique(input?.text) : bilibiliMessageText(input?.text)
    const reply = bilibiliMessageReply(input?.reply)
    if (!text || !bilibiliMessageRoom(input?.room) || !bilibiliId(input?.expectedUid) || reply === null || (isEmote && reply !== undefined)) {
      return outcome('failed', '弹幕内容、回复目标或哔哩哔哩房间无效，未发送弹幕。')
    }
    const roomId = bilibiliRoomNumber(input.room.slice(9))
    if (!roomId) return outcome('failed', '哔哩哔哩房间号无效，未发送弹幕。')
    if (isEmote) {
      const roomStickerMatch = /^room_([1-9]\d{0,11})_/.exec(text)
      if (roomStickerMatch && roomStickerMatch[1] !== roomId) {
        return outcome('failed', '该表情不属于当前哔哩哔哩直播间，未发送弹幕。')
      }
    }
    if (this.deps.isLoginBusy?.()) return outcome('waiting-user', '哔哩哔哩正在重新登录，请等待登录完成。未发送弹幕。')
    if (this.lifetime.signal.aborted || parent?.aborted || !current()) return outcome('failed', '发送已取消。未发送弹幕。')
    if (this.active) return outcome('waiting-user', '上一条哔哩哔哩发送仍在等待结果')

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    let dispatched = false
    let activeAuthKey: string | undefined
    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision || !current() || this.deps.isLoginBusy?.()) throw new Error('Send context changed')
    }

    try {
      const [sendHeader, navHeader] = await Promise.all([
        this.header(SEND_URL, signal),
        this.header(NAV_URL, signal),
      ])
      check()
      if (!hasBasicAuth(sendHeader) && !hasBasicAuth(navHeader)) {
        return outcome('waiting-user', '请先登录哔哩哔哩。未发送弹幕。')
      }
      if (!hasBasicAuth(navHeader) || !hasBasicAuth(sendHeader)) {
        return outcome('waiting-user', '当前哔哩哔哩子域登录凭据不一致，请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-credential-mismatch',
          missingCredentialFields: ['SESSDATA', 'DedeUserID'],
        })
      }
      const credential = bilibiliCredentialStatus(sendHeader, navHeader)
      if (credential.inconsistent) {
        return outcome('waiting-user', '当前哔哩哔哩子域登录凭据不一致，请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-credential-mismatch',
          missingCredentialFields: credential.missingCredentialFields,
        })
      }
      if (!credential.canSend) {
        return outcome('waiting-user', '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-csrf-missing',
          missingCredentialFields: credential.missingCredentialFields,
        })
      }

      const authKey = authenticationPair(sendHeader, navHeader)
      activeAuthKey = authKey
      const activeCooldown = this.readCooldown(roomId, authKey)
      if (activeCooldown !== null) {
        return outcome('waiting-user', '请等待哔哩哔哩发言冷却结束', activeCooldown)
      }

      const cachedLimit = this.roomLimits.get(roomId)
      const effectiveLimit = cachedLimit
        && cachedLimit.revision === revision
        && cachedLimit.authentication === authKey
        && this.now() < cachedLimit.expiresAt
        ? cachedLimit.length
        : BILIBILI_MESSAGE_DEFAULT_LIMIT
      if (!isEmote && bilibiliMessageCodePointLength(text) > effectiveLimit) {
        return outcome('failed', `弹幕超过当前直播间字数上限（最多 ${effectiveLimit} 字），未发送弹幕。`)
      }

      const identity = await this.readNav(navHeader, signal)
      check()
      if (identity.status === 'anonymous') {
        return outcome('waiting-user', '哔哩哔哩登录已失效，未发送弹幕。请重新登录。', null, identity.detail)
      }
      if (identity.status !== 'authenticated' || !identity.uid) {
        return outcome('waiting-user', '暂时无法核对哔哩哔哩发送账号，请检查网络并刷新后重试。未发送弹幕。', null, identity.detail)
      }
      if (identity.uid !== input.expectedUid) {
        return outcome('waiting-user', '哔哩哔哩发送账号已变化，请刷新账号状态。未发送弹幕。')
      }

      const [latestSendHeader, latestNavHeader] = await Promise.all([
        this.header(SEND_URL, signal),
        this.header(NAV_URL, signal),
      ])
      check()
      if (authenticationPair(latestSendHeader, latestNavHeader) !== authKey) throw new Error('Account changed')
      const cookieMap = cookies(latestSendHeader)
      const csrf = cookieMap.get('bili_jct')
      if (!csrf || cookieMap.get('DedeUserID') !== identity.uid) {
        return outcome('waiting-user', '哔哩哔哩发送凭据已变化，请刷新账号状态。未发送弹幕。')
      }

      const effectiveColor = isEmote ? BILIBILI_DEFAULT_COLOR : (parsedColor ?? BILIBILI_DEFAULT_COLOR)
      if (!isEmote) {
        const colorAuthKey = colorAccountKey(latestNavHeader)
        const knownColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
        const isDirty = this.isRoomColorDirty(roomId, revision, colorAuthKey)
        const needsColorSync = isDirty
          || (knownColor !== undefined && knownColor !== effectiveColor)
          || (knownColor === undefined && effectiveColor !== BILIBILI_DEFAULT_COLOR)
        if (needsColorSync) {
          const setColorHeader = await this.header(SET_DM_CONFIG_URL, signal)
          check()
          const colorCredential = bilibiliCredentialStatus(setColorHeader, latestNavHeader)
          if (!hasBasicAuth(setColorHeader) || colorCredential.inconsistent || !colorCredential.canSend
            || colorAccountKey(setColorHeader) !== colorAuthKey) {
            return outcome('waiting-user', '当前哔哩哔哩改色路径凭据不完整或已变化，请重新登录后再发送。未发送弹幕。')
          }
          const colorCookies = cookies(setColorHeader)
          const colorCsrf = colorCookies.get('bili_jct')
          if (!colorCsrf || colorCookies.get('DedeUserID') !== identity.uid) {
            return outcome('waiting-user', '哔哩哔哩改色凭据已变化，请刷新账号状态。未发送弹幕。')
          }
          const applied = await this.applyRoomColorUnlocked({
            roomId,
            color: effectiveColor,
            csrf: colorCsrf,
            sendHeader: setColorHeader,
            authKey: colorAuthKey,
            revision,
            signal,
            check,
          })
          check()
          if (!applied.ok) {
            return {
              ...outcome(applied.status, `${applied.message.replace(/。$/, '')}，未发送弹幕。`, null, applied.detail),
              diagnostic: {
                reason: applied.reason,
                httpStatus: applied.httpStatus,
                ...(applied.platformCode !== undefined ? { platformCode: applied.platformCode } : {}),
              },
            }
          }
        }
      }

      const nowSeconds = String(Math.floor(this.now() / 1000))
      const form = new URLSearchParams({
        roomid: roomId,
        msg: text,
        rnd: nowSeconds,
        fontsize: '25',
        color: String(effectiveColor),
        mode: '1',
        bubble: '0',
        room_type: '0',
        jumpfrom: '0',
        statistics: '{"appId":100,"platform":5}',
        csrf,
        csrf_token: csrf,
      })
      if (isEmote) {
        form.set('dm_type', '1')
      } else if (reply) {
        form.set('reply_mid', reply.mid)
        form.set('reply_attr', '0')
        form.set('replay_dmid', reply.dmid)
      }
      const sendUrl = identity.wbiKey
        ? `${SEND_URL}?${signBilibili({ web_location: '444.8', wts: nowSeconds }, identity.wbiKey)}`
        : SEND_URL

      check()
      const response = await this.request(sendUrl, ['api.live.bilibili.com'], latestSendHeader, signal, {
        method: 'POST',
        referer: `${LIVE_ORIGIN}/${roomId}`,
        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
        body: form.toString(),
        beforeRequest: check,
        onRequestBodySent: () => {
          if (dispatched) return
          dispatched = true
          this.setRoomCooldown(roomId, authKey, this.now() + BILIBILI_SEND_COOLDOWN_MS)
        },
      })

      const report = (
        value: PlatformMessageOutcome,
        reason: NonNullable<PlatformMessageOutcome['diagnostic']>['reason'],
        platformCode?: number,
        extra?: { filterType?: BilibiliSilentFilterType },
      ): PlatformMessageOutcome => ({
        ...value,
        diagnostic: {
          reason,
          httpStatus: response.status,
          ...(platformCode === undefined ? {} : { platformCode }),
          ...(extra?.filterType ? { filterType: extra.filterType } : {}),
        },
        ...(value.status === 'accepted'
          ? {}
          : {
              detail: diagnosticDetails(
                value.detail
                  ? {
                      ...value.detail,
                      reason,
                      ...(platformCode === undefined ? {} : { platformCode }),
                      ...(extra?.filterType ? { filterType: extra.filterType } : {}),
                    }
                  : {
                      reason,
                      status: response.status,
                      statusText: response.statusText,
                      ...(platformCode === undefined ? {} : { platformCode }),
                      ...(extra?.filterType ? { filterType: extra.filterType } : {}),
                    },
              ),
            }),
      })

      if (response.status === 429) {
        const retry = response.headers.get('retry-after') ?? ''
        const seconds = /^\d{1,5}$/.test(retry) ? Math.max(5, Math.min(300, Number(retry))) : 30
        const until = Math.max(this.readCooldown(roomId, authKey) ?? 0, this.now() + seconds * 1000)
        this.globalRateLimit = { authentication: authKey, until }
        this.setRoomCooldown(roomId, authKey, until)
        const detail = await httpErrorDetails(response)
        return report(outcome('waiting-user', '发送过于频繁，请稍后再试。不会自动重发。', until, detail), 'rate-limited')
      }

      const rawPayload = await readBilibiliPayload(response, signal)
      check()
      const root = record(rawPayload)
      const platformCode = typeof root.code === 'number' && Number.isSafeInteger(root.code) ? root.code : undefined

      if (platformCode !== undefined && platformCode !== 0) {
        if (platformCode === -101) {
          this.cachedState = null
          return report(outcome('waiting-user', '哔哩哔哩登录已失效，请重新登录。不会自动重发。', this.readCooldown(roomId, authKey)), 'login-required', platformCode)
        }
        if (platformCode === -111) {
          this.cachedState = null
          return report(outcome('waiting-user', '哔哩哔哩安全校验（CSRF）未通过，请重新登录后再试。不会自动重发。', this.readCooldown(roomId, authKey)), 'csrf-invalid', platformCode)
        }
        if (platformCode === -400) {
          this.clearRoomCooldown(roomId)
          return report(outcome('waiting-user', '哔哩哔哩拒绝了本次请求参数。不会自动重发。', null), 'platform-rejected', platformCode)
        }
        if (platformCode === 10031) {
          return report(outcome('waiting-user', '发送频率过快，请稍后再试。不会自动重发。', this.readCooldown(roomId, authKey)), 'rate-limited', platformCode)
        }
        if (platformCode === 1003212) {
          this.clearRoomCooldown(roomId)
          return report(outcome('waiting-user', '弹幕超出当前直播间字数限制。不会自动重发。', null), 'length-exceeded', platformCode)
        }
        return report(
          outcome('waiting-user', `哔哩哔哩未受理本次弹幕（错误码 ${platformCode}）。不会自动重发。`, this.readCooldown(roomId, authKey)),
          'platform-rejected',
          platformCode,
        )
      }

      if (!response.ok) {
        return report(
          outcome('waiting-user', response.status === 403 ? '哔哩哔哩拒绝了此次发送。不会自动重发。' : UNCERTAIN, this.readCooldown(roomId, authKey)),
          'http-rejected',
          platformCode,
        )
      }

      if (platformCode !== 0) {
        return report(outcome('waiting-user', UNCERTAIN, this.readCooldown(roomId, authKey)), 'invalid-receipt', platformCode)
      }

      const messageField = normalizeBilibiliSilentNotice(root.message)
      const msgField = normalizeBilibiliSilentNotice(root.msg)
      const silentNotice = messageField || msgField
      if (silentNotice !== '') {
        if (silentNotice.toLowerCase() === 'msg in 1s') {
          return report(outcome('waiting-user', '发送间隔过短，请稍后再试。不会自动重发。', this.readCooldown(roomId, authKey)), 'rate-limited', 0)
        }
        const classified = classifyBilibiliSilentFilter(silentNotice)
        return report(
          outcome('failed', classified.message, this.readCooldown(roomId, authKey)),
          'silent-filtered',
          0,
          { filterType: classified.filterType },
        )
      }

      if (cachedLimit && cachedLimit.revision === revision && cachedLimit.authentication === authKey) {
        cachedLimit.expiresAt = this.now() + ROOM_LIMIT_CACHE_MS
      }
      const messageId = parseModeInfoMessageId(record(root.data))
      return {
        ...report(outcome('accepted', '哔哩哔哩已接收，等待直播间确认。不会自动重发。', this.readCooldown(roomId, authKey)), 'receipt-received', 0),
        ...(messageId ? { messageId } : {}),
      }
    } catch (error) {
      return outcome(
        dispatched ? 'waiting-user' : 'failed',
        dispatched ? UNCERTAIN : '无法完成哔哩哔哩发送前检查，未发送弹幕',
        dispatched ? this.readCooldown(roomId, activeAuthKey) : null,
        error,
      )
    } finally {
      if (this.active === owner) this.active = null
    }
  }
}
