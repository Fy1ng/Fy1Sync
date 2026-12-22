/**
 * Self-contained Bilibili HTTP danmaku sender, state checker, and color palette manager.
 * Full behavioral parity with `server/bilibili/messageSender.ts`, executing strictly
 * via `ctx.net.request` and `ctx.auth`.
 */

import type { PluginBackendContext, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  asRecord,
  BILIBILI_DEFAULT_COLOR,
  BILIBILI_MESSAGE_DEFAULT_LIMIT,
  BILIBILI_MESSAGE_HARD_LIMIT,
  BILIBILI_ORIGIN,
  BILIBILI_SEND_COOLDOWN_MS,
  BILIBILI_SEND_USER_AGENT,
  bilibiliCredentialStatus,
  bilibiliEmoteUnique,
  bilibiliId,
  bilibiliMessageCodePointLength,
  bilibiliMessageColor,
  bilibiliMessageReply,
  bilibiliMessageRoom,
  bilibiliMessageText,
  bilibiliRoomNumber,
  buildDefaultBilibiliColorPalette,
  compactOutboundCookieHeader,
  hasBasicAuth,
  isValidRgb24Color,
  parseBilibiliCookieHeader,
  parseJsonPreservingUnsafeIntegers,
  rgbIntToHex,
  type BilibiliDanmakuColorOption,
  type BilibiliDanmakuColorPalette,
  type BilibiliMessageReply,
} from './shared'
import { extractWbiKey, signBilibili } from './wbi'

const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const ROOM_USER_INFO_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByUser'
const DM_CONFIG_BY_GROUP_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/dM/GetDMConfigByGroup'
const SET_DM_CONFIG_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/dM/AjaxSetConfig'
const SEND_URL = 'https://api.live.bilibili.com/msg/send'

const TIMEOUT_MS = 15_000
const STATE_CACHE_MS = 15_000
const STATE_FAILURE_CACHE_MS = 2_500
const ROOM_LIMIT_CACHE_MS = 5 * 60_000
const ACTIVE_COLOR_CACHE_MS = 5 * 60_000
const COLOR_PALETTE_CACHE_MS = 120_000
const MAX_COLOR_CACHE_ENTRIES = 64
const MAX_ROOM_COOLDOWNS = 64
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
const BILIBILI_OK_NOTICES = new Set(['', '0', 'ok', 'success'])

export type BilibiliSilentFilterType =
  | 'global-keyword'
  | 'room-keyword'
  | 'prohibited-word'
  | 'repeat'
  | 'limit-exceeded'
  | 'unknown'

export interface BilibiliSendState {
  platform: 'bilibili'
  loggedIn: boolean
  canSend: boolean
  loginState?: 'authenticated' | 'signed-out' | 'expired' | 'unavailable' | 'authenticating'
  uid?: string
  nickname?: string
  maxLength?: number
  missingCredentialFields?: string[]
  message: string
  detail?: Record<string, unknown>
}

export interface BilibiliSendOutcome {
  status: 'accepted' | 'waiting-user' | 'failed'
  message: string
  nextAllowedAt: number | null
  messageId?: string
  detail?: Record<string, unknown>
  diagnostic?: {
    reason:
      | 'receipt-received'
      | 'silent-filtered'
      | 'rate-limited'
      | 'login-required'
      | 'csrf-invalid'
      | 'length-exceeded'
      | 'color-not-unlocked'
      | 'platform-rejected'
      | 'http-rejected'
      | 'invalid-receipt'
    httpStatus: number
    platformCode?: number
    filterType?: BilibiliSilentFilterType
  }
}

export interface BilibiliSetColorOutcome {
  status: 'succeeded' | 'waiting-user' | 'failed'
  color?: number
  message: string
  detail?: Record<string, unknown>
}

interface NavIdentity {
  status: 'authenticated' | 'anonymous' | 'unavailable'
  uid?: string
  nickname?: string
  wbiKey?: string
  detail?: Record<string, unknown>
}

export function normalizeBilibiliSilentNotice(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return BILIBILI_OK_NOTICES.has(trimmed.toLowerCase()) ? '' : trimmed
}

export function classifyBilibiliSilentFilter(notice: string): {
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

function safeDetail(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') {
    return raw instanceof Error ? { message: raw.message } : undefined
  }
  const rec = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of ['code', 'reason', 'status', 'platformCode', 'filterType', 'missingCredentialFields'] as const) {
    if (rec[key] !== undefined) out[key] = rec[key]
  }
  if (raw instanceof Error && raw.message && !out.message) {
    out.message = raw.message
  }
  return Object.keys(out).length ? out : undefined
}

function makeOutcome(
  status: BilibiliSendOutcome['status'],
  message: string,
  nextAllowedAt: number | null = null,
  detail?: unknown,
): BilibiliSendOutcome {
  const safe = safeDetail(detail)
  return {
    status,
    message,
    nextAllowedAt,
    ...(safe ? { detail: safe } : {}),
  }
}

function cookiesOrThrow(header: string): Map<string, string> {
  const values = parseBilibiliCookieHeader(header)
  if (!values) throw new Error('Invalid credentials')
  return values
}

function authenticationKey(header: string): string {
  const values = cookiesOrThrow(header)
  return JSON.stringify([values.get('SESSDATA') || '', values.get('DedeUserID') || '', values.get('bili_jct') || ''])
}

function colorAccountKey(header: string): string {
  const values = cookiesOrThrow(header)
  return JSON.stringify([values.get('SESSDATA') || '', values.get('DedeUserID') || ''])
}

function authenticationPair(sendHeader: string, navHeader: string): string {
  return `${authenticationKey(sendHeader)}|${authenticationKey(navHeader)}`
}

function sanitizeNickname(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40)
  return clean || undefined
}

function parseModeInfoMessageId(data: Record<string, unknown>): string | undefined {
  const modeInfo = asRecord(data.mode_info)
  let extra: Record<string, unknown> = {}
  if (typeof modeInfo.extra === 'string' && modeInfo.extra.length <= 16_384) {
    try {
      extra = asRecord(parseJsonPreservingUnsafeIntegers(modeInfo.extra))
    } catch {
      extra = {}
    }
  } else {
    extra = asRecord(modeInfo.extra)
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
): BilibiliDanmakuColorPalette | null {
  if (root.code !== 0) return null
  const data = asRecord(root.data)
  if (!Array.isArray(data.group) || data.group.length > 32) return null

  const groups = data.group
    .map((entry, originalIndex) => {
      const item = asRecord(entry)
      const sort = typeof item.sort === 'number' && Number.isFinite(item.sort) ? item.sort : originalIndex
      return { item, sort, originalIndex }
    })
    .sort((a, b) => (a.sort !== b.sort ? a.sort - b.sort : a.originalIndex - b.originalIndex))

  const byValue = new Map<number, BilibiliDanmakuColorOption>()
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
      const entry = asRecord(rawColor)
      const colorValue = parseBilibiliDecimalColor(entry.color)
      if (colorValue === undefined) continue
      const unlocked = entry.status === 1 || colorValue === BILIBILI_DEFAULT_COLOR
      const hex = rgbIntToHex(colorValue)
      const name = sanitizeColorLabel(entry.name, colorValue === BILIBILI_DEFAULT_COLOR ? '默认白色' : hex.toUpperCase())
      const option: BilibiliDanmakuColorOption = {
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

  const defaultOption: BilibiliDanmakuColorOption = {
    value: BILIBILI_DEFAULT_COLOR,
    name: '默认白色',
    hex: '#ffffff',
    unlocked: true,
    group: '基础',
  }
  const options: BilibiliDanmakuColorOption[] = [defaultOption]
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

function parseJsonBody(response: PluginNetResponse): Record<string, unknown> {
  if (!response.bodyText) return {}
  try {
    return asRecord(parseJsonPreservingUnsafeIntegers(response.bodyText))
  } catch {
    return {}
  }
}

function wasNotDispatched(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { dispatched?: unknown; code?: unknown }
  return err.dispatched === false || err.code === 'auth-changed' || err.code === 'aborted'
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(Object.assign(new Error('请求已取消'), { code: 'aborted', dispatched: false }))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('请求已取消'), { code: 'aborted', dispatched: false }))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export class BilibiliDanmakuSender {
  private readonly lifetime = new AbortController()
  private active: AbortController | null = null
  private revision = 0
  private readonly roomCooldowns = new Map<string, { authentication: string; until: number }>()
  private globalRateLimit: { authentication: string; until: number } | null = null
  private readonly now: () => number

  private cachedState: {
    authentication: string
    revision: number
    expiresAt: number
    wbiKey?: string
    value: BilibiliSendState
  } | null = null

  private readingState: {
    authentication: string
    revision: number
    controller: AbortController
    promise: Promise<{ value: BilibiliSendState; wbiKey?: string }>
  } | null = null

  private readonly roomLimits = new Map<
    string,
    { revision: number; authentication: string; expiresAt: number; length: number }
  >()
  private readonly roomActiveColors = new Map<
    string,
    { revision: number; authentication: string; expiresAt: number; version: number; color: number }
  >()
  private readonly roomColorDirty = new Map<string, { revision: number; authentication: string }>()
  private readonly roomColorVersions = new Map<string, number>()
  private readonly colorPalettes = new Map<
    string,
    { revision: number; authentication: string; expiresAt: number; palette: BilibiliDanmakuColorPalette }
  >()

  constructor(
    private readonly ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
    now: () => number = Date.now,
  ) {
    this.now = now
  }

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

  dispose(): void {
    this.invalidate()
    this.lifetime.abort()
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

  private setRoomActiveColorCache(
    roomId: string,
    revision: number,
    authKey: string,
    version: number,
    color: number,
  ): void {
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

  private makeSignal(parent?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(TIMEOUT_MS), ...(parent ? [parent] : [])])
  }

  private async getAuthStatus(signal: AbortSignal): Promise<{ busy: boolean; revision: string }> {
    if (!this.ctx.auth) return { busy: false, revision: '0' }
    const st = await abortable(this.ctx.auth.getStatus('bilibili'), signal)
    return { busy: Boolean(st.busy), revision: st.revision }
  }

  private async getCookieHeader(url: string, signal: AbortSignal): Promise<string> {
    if (!this.ctx.auth) return ''
    const result = (await abortable(this.ctx.auth.getCookieHeader('bilibili', url), signal)) ?? ''
    cookiesOrThrow(result)
    return result
  }

  private async request(
    url: string,
    header: string,
    authEpoch: string,
    signal: AbortSignal,
    options: {
      method: 'GET' | 'POST'
      referer: string
      body?: string
      contentType?: string
    },
  ): Promise<PluginNetResponse> {
    const outboundCookie = compactOutboundCookieHeader(header)
    const headers: Record<string, string> = {
      'User-Agent': BILIBILI_SEND_USER_AGENT,
      Referer: options.referer,
      Origin: BILIBILI_ORIGIN,
      Accept: 'application/json, text/plain, */*',
      Cookie: outboundCookie,
      ...(options.contentType ? { 'Content-Type': options.contentType } : {}),
    }
    signal.throwIfAborted()
    return this.ctx.net.request(
      {
        url,
        method: options.method,
        platform: 'bilibili',
        authPlatform: 'bilibili',
        authEpoch,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        timeoutMs: TIMEOUT_MS,
        redirect: 'manual',
      },
      signal,
    )
  }

  private async readNav(header: string, authEpoch: string, signal: AbortSignal): Promise<NavIdentity> {
    const response = await this.request(NAV_URL, header, authEpoch, signal, {
      method: 'GET',
      referer: `${BILIBILI_ORIGIN}/`,
    })
    if (!response.ok) {
      throw Object.assign(new Error('Identity unavailable'), { status: response.status })
    }
    const raw = parseJsonBody(response)
    const code = typeof raw.code === 'number' && Number.isSafeInteger(raw.code) ? raw.code : undefined
    const data = asRecord(raw.data)
    if (code === -101 || (code === 0 && data.isLogin === false)) {
      this.cachedState = null
      return {
        status: 'anonymous',
        detail: { status: response.status, platformCode: code },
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
      detail: { status: response.status, platformCode: code },
    }
  }

  private async readRoomConfig(
    roomId: string,
    navHeader: string,
    authKey: string,
    authEpoch: string,
    revision: number,
    wbiKey: string | undefined,
    signal: AbortSignal,
    refresh: boolean,
  ): Promise<{ length?: number; activeColor?: number }> {
    const cachedLimit = this.roomLimits.get(roomId)
    const freshLimit =
      !refresh
      && cachedLimit
      && cachedLimit.revision === revision
      && cachedLimit.authentication === authKey
      && this.now() < cachedLimit.expiresAt
        ? cachedLimit.length
        : undefined
    const colorAuthKey = colorAccountKey(navHeader)
    const dirtyAtStart = this.isRoomColorDirty(roomId, revision, colorAuthKey)
    const activeAtStart = this.active !== null
    const freshColor = !refresh && !dirtyAtStart ? this.getFreshActiveColor(roomId, revision, colorAuthKey) : undefined
    if (freshLimit !== undefined && !dirtyAtStart && freshColor !== undefined) {
      return { length: freshLimit, activeColor: freshColor }
    }
    const startColorVersion = this.roomColorVersions.get(roomId) ?? 0
    try {
      const params: Record<string, string> = { room_id: roomId }
      const query = wbiKey
        ? signBilibili({ ...params, wts: String(Math.floor(this.now() / 1000)) }, wbiKey)
        : new URLSearchParams(params).toString()
      const url = `${ROOM_USER_INFO_URL}?${query}`
      const infoHeader = await this.getCookieHeader(url, signal)
      if (!hasBasicAuth(infoHeader) || bilibiliCredentialStatus(infoHeader, navHeader).inconsistent) {
        return {
          ...(freshLimit !== undefined ? { length: freshLimit } : {}),
          ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
        }
      }
      const response = await this.request(url, infoHeader, authEpoch, signal, {
        method: 'GET',
        referer: `${BILIBILI_ORIGIN}/${roomId}`,
      })
      if (!response.ok) {
        return {
          ...(freshLimit !== undefined ? { length: freshLimit } : {}),
          ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
        }
      }
      const root = parseJsonBody(response)
      if (root.code !== 0) {
        return {
          ...(freshLimit !== undefined ? { length: freshLimit } : {}),
          ...(freshColor !== undefined ? { activeColor: freshColor } : {}),
        }
      }
      const property = asRecord(asRecord(root.data).property)
      const danmu = asRecord(property.danmu)
      const rawLength = danmu.length
      const length =
        typeof rawLength === 'number' && Number.isSafeInteger(rawLength) && rawLength > 0 && rawLength <= BILIBILI_MESSAGE_HARD_LIMIT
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
    authEpoch: string,
    signal: AbortSignal,
    revision: number,
  ): Promise<{ value: BilibiliSendState; wbiKey?: string }> {
    const authBefore = await this.getAuthStatus(signal)
    if (revision !== this.revision || signal.aborted || authBefore.busy || authBefore.revision !== authEpoch) {
      throw new Error('Account changed')
    }
    const identity = await this.readNav(navHeader, authEpoch, signal)
    const authAfter = await this.getAuthStatus(signal)
    if (revision !== this.revision || signal.aborted || authAfter.busy || authAfter.revision !== authEpoch) {
      throw new Error('Account changed')
    }
    const [latestSendHeader, latestNavHeader] = await Promise.all([
      this.getCookieHeader(SEND_URL, signal),
      this.getCookieHeader(NAV_URL, signal),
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
          ...(identity.detail ? { detail: identity.detail } : {}),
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
          ...(identity.detail ? { detail: identity.detail } : {}),
        },
      }
    }
    const credential = bilibiliCredentialStatus(latestSendHeader, latestNavHeader)
    const sendCookies = cookiesOrThrow(latestSendHeader)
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
          detail: {
            code: 'bilibili-credential-mismatch',
            missingCredentialFields: credential.missingCredentialFields ?? ['SESSDATA', 'DedeUserID'],
          },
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
          detail: {
            code: 'bilibili-csrf-missing',
            missingCredentialFields: credential.missingCredentialFields,
          },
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

  async getState(
    req: { readonly room?: string; readonly refresh?: boolean },
    parent?: AbortSignal,
  ): Promise<BilibiliSendState> {
    const signal = this.makeSignal(parent)
    const revision = this.revision
    const refresh = req.refresh === true
    let authKey: string | null = null
    const busy = (): BilibiliSendState => ({
      platform: 'bilibili',
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      message: '正在重新登录哔哩哔哩',
    })
    try {
      const authStatus = await this.getAuthStatus(signal)
      if (authStatus.busy) return busy()
      const authEpoch = authStatus.revision
      const [sendHeader, navHeader] = await Promise.all([
        this.getCookieHeader(SEND_URL, signal),
        this.getCookieHeader(NAV_URL, signal),
      ])
      const afterCookies = await this.getAuthStatus(signal)
      if (afterCookies.busy) return busy()
      if (revision !== this.revision || signal.aborted || afterCookies.revision !== authEpoch) {
        throw new Error('Account changed')
      }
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
          detail: {
            code: 'bilibili-credential-mismatch',
            missingCredentialFields: ['SESSDATA', 'DedeUserID'],
          },
        }
      }
      authKey = authenticationPair(sendHeader, navHeader)
      let base: BilibiliSendState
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
          const sharedSignal = this.makeSignal(controller.signal)
          const promise = this.readBaseState(sendHeader, navHeader, authEpoch, sharedSignal, revision)
            .then(result => {
              if (revision === this.revision && !sharedSignal.aborted) {
                this.cachedState = {
                  authentication: authKey!,
                  revision,
                  wbiKey: result.wbiKey,
                  value: result.value,
                  expiresAt: this.now() + (result.value.loginState === 'authenticated' ? STATE_CACHE_MS : STATE_FAILURE_CACHE_MS),
                }
              }
              return result
            })
            .finally(() => {
              if (this.readingState?.promise === promise) this.readingState = null
            })
          reading = { authentication: authKey, revision, controller, promise }
          this.readingState = reading
        }
        const resolved = await abortable(reading.promise, signal)
        const latestAuth = await this.getAuthStatus(signal)
        if (latestAuth.busy) return busy()
        if (revision !== this.revision || signal.aborted || latestAuth.revision !== authEpoch) {
          throw new Error('Account changed')
        }
        base = structuredClone(resolved.value)
        wbiKey = resolved.wbiKey
      }
      if (base.canSend && bilibiliMessageRoom(req.room)) {
        const roomId = req.room.slice(9)
        const roomConfig = await this.readRoomConfig(roomId, navHeader, authKey, authEpoch, revision, wbiKey, signal, refresh)
        const latestAuth = await this.getAuthStatus(signal)
        if (latestAuth.busy) return busy()
        if (revision !== this.revision || signal.aborted || latestAuth.revision !== authEpoch) {
          throw new Error('Account changed')
        }
        base.maxLength = roomConfig.length ?? BILIBILI_MESSAGE_DEFAULT_LIMIT
      }
      return base
    } catch (error) {
      const st = await this.ctx.auth?.getStatus('bilibili').catch(() => null)
      if (st?.busy) return busy()
      const value: BilibiliSendState = {
        platform: 'bilibili',
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法核对哔哩哔哩账号状态，请检查网络并刷新后重试',
        ...(safeDetail(error) ? { detail: safeDetail(error) } : {}),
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

  async getColors(
    req: { readonly room: string; readonly refresh?: boolean },
    parent?: AbortSignal,
  ): Promise<BilibiliDanmakuColorPalette> {
    const room = req?.room
    const refresh = req?.refresh === true
    if (!bilibiliMessageRoom(room)) {
      return buildDefaultBilibiliColorPalette(String(room ?? ''), {
        notice: '哔哩哔哩房间号无效',
        checkedAt: this.now(),
      })
    }
    const roomId = bilibiliRoomNumber(room.slice(9))
    if (!roomId) {
      return buildDefaultBilibiliColorPalette(room, { notice: '哔哩哔哩房间号无效', checkedAt: this.now() })
    }
    const signal = this.makeSignal(parent)
    const revision = this.revision
    try {
      const authStatus = await this.getAuthStatus(signal)
      if (authStatus.busy) {
        return buildDefaultBilibiliColorPalette(room, { notice: '哔哩哔哩正在重新登录', checkedAt: this.now() })
      }
      const authEpoch = authStatus.revision
      const sendState = await this.getState({ room, refresh }, signal)
      if (revision !== this.revision || signal.aborted) {
        return buildDefaultBilibiliColorPalette(room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      if (!sendState.loggedIn || !sendState.canSend) {
        return buildDefaultBilibiliColorPalette(room, { notice: sendState.message, checkedAt: this.now() })
      }
      const [sendHeader, navHeader] = await Promise.all([
        this.getCookieHeader(SEND_URL, signal),
        this.getCookieHeader(NAV_URL, signal),
      ])
      const authCheck = await this.getAuthStatus(signal)
      if (revision !== this.revision || signal.aborted || authCheck.busy || authCheck.revision !== authEpoch) {
        return buildDefaultBilibiliColorPalette(room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      const authKey = authenticationPair(sendHeader, navHeader)
      const colorAuthKey = colorAccountKey(navHeader)
      const latestActiveColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
      const cached = this.colorPalettes.get(roomId)
      if (!refresh && cached && cached.revision === revision && cached.authentication === colorAuthKey && this.now() < cached.expiresAt) {
        const { activeColor: _cachedActive, ...rest } = cached.palette
        return structuredClone(latestActiveColor !== undefined ? { ...rest, activeColor: latestActiveColor } : rest)
      }
      const wbiKey =
        this.cachedState?.revision === revision && this.cachedState.authentication === authKey
          ? this.cachedState.wbiKey
          : undefined
      const params: Record<string, string> = { room_id: roomId }
      const query = wbiKey
        ? signBilibili({ ...params, wts: String(Math.floor(this.now() / 1000)) }, wbiKey)
        : new URLSearchParams(params).toString()
      const url = `${DM_CONFIG_BY_GROUP_URL}?${query}`
      const paletteHeader = await this.getCookieHeader(url, signal)
      if (revision !== this.revision || signal.aborted) {
        return buildDefaultBilibiliColorPalette(room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      if (!hasBasicAuth(paletteHeader) || bilibiliCredentialStatus(paletteHeader, navHeader).inconsistent) {
        return buildDefaultBilibiliColorPalette(room, {
          notice: '当前哔哩哔哩弹幕配置路径凭据不完整，请重新登录后重试',
          checkedAt: this.now(),
        })
      }
      const response = await this.request(url, paletteHeader, authEpoch, signal, {
        method: 'GET',
        referer: `${BILIBILI_ORIGIN}/${roomId}`,
      })
      if (!response.ok) {
        return buildDefaultBilibiliColorPalette(room, {
          notice: '暂时无法读取哔哩哔哩弹幕颜色列表，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      const root = parseJsonBody(response)
      if (revision !== this.revision || signal.aborted) {
        return buildDefaultBilibiliColorPalette(room, { notice: '哔哩哔哩账号状态已变化，请重试', checkedAt: this.now() })
      }
      const currentActiveColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
      const palette = parseBilibiliColorPalette(room, root, currentActiveColor, this.now())
      if (!palette) {
        return buildDefaultBilibiliColorPalette(room, {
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
      return buildDefaultBilibiliColorPalette(room, {
        notice: '暂时无法读取哔哩哔哩弹幕颜色列表，可点击刷新重试',
        checkedAt: this.now(),
      })
    }
  }

  private async applyRoomColorUnlocked(params: {
    roomId: string
    color: number
    csrf: string
    sendHeader: string
    authKey: string
    authEpoch: string
    revision: number
    signal: AbortSignal
    check: () => void
  }): Promise<
    | { ok: true; color: number }
    | {
        ok: false
        status: 'waiting-user' | 'failed'
        reason: NonNullable<BilibiliSendOutcome['diagnostic']>['reason']
        httpStatus: number
        platformCode?: number
        message: string
        detail?: unknown
      }
  > {
    const { roomId, color, csrf, sendHeader, authKey, authEpoch, revision, signal, check } = params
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
      writeVersion = this.bumpRoomColorVersion(roomId)
      this.roomActiveColors.delete(roomId)
      this.roomColorDirty.set(roomId, { revision, authentication: authKey })
      colorDispatched = true
      const response = await this.request(SET_DM_CONFIG_URL, sendHeader, authEpoch, signal, {
        method: 'POST',
        referer: `${BILIBILI_ORIGIN}/${roomId}`,
        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
        body: form.toString(),
      })
      check()
      const root = parseJsonBody(response)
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
        message:
          platformCode !== undefined
            ? `哔哩哔哩未能切换弹幕颜色（错误码 ${platformCode}）`
            : '未能确认哔哩哔哩弹幕颜色切换结果',
      }
    } catch (error) {
      if (wasNotDispatched(error)) {
        colorDispatched = false
        this.roomColorDirty.delete(roomId)
      }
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

  async setColor(
    req: { readonly room: string; readonly color: number; readonly expectedUid?: string },
    parent?: AbortSignal,
  ): Promise<BilibiliSetColorOutcome> {
    if (!bilibiliMessageRoom(req?.room) || !isValidRgb24Color(req?.color)) {
      return { status: 'failed', message: '哔哩哔哩弹幕颜色参数无效。' }
    }
    if (req.expectedUid !== undefined && !bilibiliId(req.expectedUid)) {
      return { status: 'failed', message: '哔哩哔哩弹幕颜色参数无效。' }
    }
    const roomId = bilibiliRoomNumber(req.room.slice(9))
    if (!roomId) return { status: 'failed', message: '哔哩哔哩房间号无效。' }
    if (this.lifetime.signal.aborted || parent?.aborted) return { status: 'failed', message: '颜色切换已取消。' }
    if (this.active) return { status: 'waiting-user', message: '正在处理上一条哔哩哔哩发送或改色请求，请稍候。' }

    const owner = new AbortController()
    const signal = this.makeSignal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision) throw new Error('Color context changed')
    }
    try {
      const authStatus = await this.getAuthStatus(signal)
      if (authStatus.busy) {
        return { status: 'waiting-user', message: '哔哩哔哩正在重新登录，请等待登录完成。' }
      }
      const authEpoch = authStatus.revision
      const [setColorHeader, navHeader] = await Promise.all([
        this.getCookieHeader(SET_DM_CONFIG_URL, signal),
        this.getCookieHeader(NAV_URL, signal),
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
      const identity = await this.readNav(navHeader, authEpoch, signal)
      check()
      if (identity.status === 'anonymous') {
        return { status: 'waiting-user', message: '哔哩哔哩登录已失效，请重新登录。', ...(identity.detail ? { detail: identity.detail } : {}) }
      }
      if (identity.status !== 'authenticated' || !identity.uid) {
        return { status: 'waiting-user', message: '暂时无法核对哔哩哔哩账号，请稍后重试。', ...(identity.detail ? { detail: identity.detail } : {}) }
      }
      if (req.expectedUid && identity.uid !== req.expectedUid) {
        return { status: 'waiting-user', message: '哔哩哔哩发送账号已变化，请刷新账号状态。' }
      }
      const [latestSetColorHeader, latestNavHeader] = await Promise.all([
        this.getCookieHeader(SET_DM_CONFIG_URL, signal),
        this.getCookieHeader(NAV_URL, signal),
      ])
      check()
      if (authenticationPair(latestSetColorHeader, latestNavHeader) !== authKey) throw new Error('Account changed')
      const cookieMap = cookiesOrThrow(latestSetColorHeader)
      const csrf = cookieMap.get('bili_jct')
      if (!csrf || cookieMap.get('DedeUserID') !== identity.uid) {
        return { status: 'waiting-user', message: '哔哩哔哩发送凭据已变化，请刷新账号状态。' }
      }
      const applied = await this.applyRoomColorUnlocked({
        roomId,
        color: req.color,
        csrf,
        sendHeader: latestSetColorHeader,
        authKey: colorAccountKey(latestNavHeader),
        authEpoch,
        revision,
        signal,
        check,
      })
      if (applied.ok) {
        return { status: 'succeeded', color: applied.color, message: '已切换弹幕颜色' }
      }
      const safe = safeDetail(applied.detail)
      return {
        status: applied.status,
        message: applied.message,
        ...(safe ? { detail: safe } : {}),
      }
    } catch (error) {
      const safe = safeDetail(error)
      return {
        status: 'failed',
        message: '无法完成哔哩哔哩弹幕颜色切换',
        ...(safe ? { detail: safe } : {}),
      }
    } finally {
      if (this.active === owner) this.active = null
    }
  }

  async send(input: Record<string, unknown>, parent?: AbortSignal): Promise<BilibiliSendOutcome> {
    const dmType = input?.dmType
    const isEmote = dmType === 1
    if (dmType !== undefined && dmType !== 1) {
      return makeOutcome('failed', '哔哩哔哩弹幕类型无效，未发送弹幕。')
    }
    const parsedColor = bilibiliMessageColor(input?.color)
    if (parsedColor === null || (isEmote && parsedColor !== undefined)) {
      return makeOutcome('failed', '哔哩哔哩弹幕颜色参数无效，未发送弹幕。')
    }
    const text = isEmote ? bilibiliEmoteUnique(input?.text) : bilibiliMessageText(input?.text)
    const reply: BilibiliMessageReply | null | undefined = bilibiliMessageReply(input?.reply)
    const expectedUid = input?.expectedUid !== undefined ? bilibiliId(input.expectedUid) : undefined
    if (
      !text
      || !bilibiliMessageRoom(input?.room)
      || (input?.expectedUid !== undefined && !expectedUid)
      || reply === null
      || (isEmote && reply !== undefined)
    ) {
      return makeOutcome('failed', '弹幕内容、回复目标或哔哩哔哩房间无效，未发送弹幕。')
    }
    const roomId = bilibiliRoomNumber(input.room.slice(9))
    if (!roomId) return makeOutcome('failed', '哔哩哔哩房间号无效，未发送弹幕。')
    if (isEmote) {
      const roomStickerMatch = /^room_([1-9]\d{0,11})_/.exec(text)
      if (roomStickerMatch && roomStickerMatch[1] !== roomId) {
        return makeOutcome('failed', '该表情不属于当前哔哩哔哩直播间，未发送弹幕。')
      }
    }
    if (this.lifetime.signal.aborted || parent?.aborted) {
      return makeOutcome('failed', '发送已取消。未发送弹幕。')
    }
    if (this.active) {
      return makeOutcome('waiting-user', '上一条哔哩哔哩发送仍在等待结果')
    }

    const owner = new AbortController()
    const signal = this.makeSignal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    let dispatched = false
    let activeAuthKey: string | undefined
    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision) throw new Error('Send context changed')
    }

    try {
      const authStatus = await this.getAuthStatus(signal)
      if (authStatus.busy) {
        return makeOutcome('waiting-user', '哔哩哔哩正在重新登录，请等待登录完成。未发送弹幕。')
      }
      const authEpoch = authStatus.revision
      const [sendHeader, navHeader] = await Promise.all([
        this.getCookieHeader(SEND_URL, signal),
        this.getCookieHeader(NAV_URL, signal),
      ])
      check()
      if (!hasBasicAuth(sendHeader) && !hasBasicAuth(navHeader)) {
        return makeOutcome('waiting-user', '请先登录哔哩哔哩。未发送弹幕。')
      }
      if (!hasBasicAuth(navHeader) || !hasBasicAuth(sendHeader)) {
        return makeOutcome('waiting-user', '当前哔哩哔哩子域登录凭据不一致，请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-credential-mismatch',
          missingCredentialFields: ['SESSDATA', 'DedeUserID'],
        })
      }
      const credential = bilibiliCredentialStatus(sendHeader, navHeader)
      if (credential.inconsistent) {
        return makeOutcome('waiting-user', '当前哔哩哔哩子域登录凭据不一致，请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-credential-mismatch',
          missingCredentialFields: credential.missingCredentialFields,
        })
      }
      if (!credential.canSend) {
        return makeOutcome('waiting-user', '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-csrf-missing',
          missingCredentialFields: credential.missingCredentialFields,
        })
      }

      const authKey = authenticationPair(sendHeader, navHeader)
      activeAuthKey = authKey
      const activeCooldown = this.readCooldown(roomId, authKey)
      if (activeCooldown !== null) {
        return makeOutcome('waiting-user', '请等待哔哩哔哩发言冷却结束', activeCooldown)
      }

      const cachedLimit = this.roomLimits.get(roomId)
      const effectiveLimit =
        cachedLimit
        && cachedLimit.revision === revision
        && cachedLimit.authentication === authKey
        && this.now() < cachedLimit.expiresAt
          ? cachedLimit.length
          : BILIBILI_MESSAGE_DEFAULT_LIMIT
      if (!isEmote && bilibiliMessageCodePointLength(text) > effectiveLimit) {
        return makeOutcome('failed', `弹幕超过当前直播间字数上限（最多 ${effectiveLimit} 字），未发送弹幕。`)
      }

      const identity = await this.readNav(navHeader, authEpoch, signal)
      check()
      if (identity.status === 'anonymous') {
        return makeOutcome('waiting-user', '哔哩哔哩登录已失效，未发送弹幕。请重新登录。', null, identity.detail)
      }
      if (identity.status !== 'authenticated' || !identity.uid) {
        return makeOutcome('waiting-user', '暂时无法核对哔哩哔哩发送账号，请检查网络并刷新后重试。未发送弹幕。', null, identity.detail)
      }
      if (expectedUid && identity.uid !== expectedUid) {
        return makeOutcome('waiting-user', '哔哩哔哩发送账号已变化，请刷新账号状态。未发送弹幕。')
      }

      const [latestSendHeader, latestNavHeader] = await Promise.all([
        this.getCookieHeader(SEND_URL, signal),
        this.getCookieHeader(NAV_URL, signal),
      ])
      check()
      if (authenticationPair(latestSendHeader, latestNavHeader) !== authKey) throw new Error('Account changed')
      const cookieMap = cookiesOrThrow(latestSendHeader)
      const csrf = cookieMap.get('bili_jct')
      if (!csrf || cookieMap.get('DedeUserID') !== identity.uid) {
        return makeOutcome('waiting-user', '哔哩哔哩发送凭据已变化，请刷新账号状态。未发送弹幕。')
      }

      const effectiveColor = isEmote ? BILIBILI_DEFAULT_COLOR : (parsedColor ?? BILIBILI_DEFAULT_COLOR)
      if (!isEmote) {
        const colorAuthKey = colorAccountKey(latestNavHeader)
        const knownColor = this.getFreshActiveColor(roomId, revision, colorAuthKey)
        const isDirty = this.isRoomColorDirty(roomId, revision, colorAuthKey)
        const needsColorSync =
          isDirty
          || (knownColor !== undefined && knownColor !== effectiveColor)
          || (knownColor === undefined && effectiveColor !== BILIBILI_DEFAULT_COLOR)
        if (needsColorSync) {
          const setColorHeader = await this.getCookieHeader(SET_DM_CONFIG_URL, signal)
          check()
          const colorCredential = bilibiliCredentialStatus(setColorHeader, latestNavHeader)
          if (
            !hasBasicAuth(setColorHeader)
            || colorCredential.inconsistent
            || !colorCredential.canSend
            || colorAccountKey(setColorHeader) !== colorAuthKey
          ) {
            return makeOutcome('waiting-user', '当前哔哩哔哩改色路径凭据不完整或已变化，请重新登录后再发送。未发送弹幕。')
          }
          const colorCookies = cookiesOrThrow(setColorHeader)
          const colorCsrf = colorCookies.get('bili_jct')
          if (!colorCsrf || colorCookies.get('DedeUserID') !== identity.uid) {
            return makeOutcome('waiting-user', '哔哩哔哩改色凭据已变化，请刷新账号状态。未发送弹幕。')
          }
          const applied = await this.applyRoomColorUnlocked({
            roomId,
            color: effectiveColor,
            csrf: colorCsrf,
            sendHeader: setColorHeader,
            authKey: colorAuthKey,
            authEpoch,
            revision,
            signal,
            check,
          })
          check()
          if (!applied.ok) {
            return {
              ...makeOutcome(applied.status, `${applied.message.replace(/。$/, '')}，未发送弹幕。`, null, applied.detail),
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
      dispatched = true
      this.setRoomCooldown(roomId, authKey, this.now() + BILIBILI_SEND_COOLDOWN_MS)
      const response = await this.request(sendUrl, latestSendHeader, authEpoch, signal, {
        method: 'POST',
        referer: `${BILIBILI_ORIGIN}/${roomId}`,
        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
        body: form.toString(),
      })

      const report = (
        value: BilibiliSendOutcome,
        reason: NonNullable<BilibiliSendOutcome['diagnostic']>['reason'],
        platformCode?: number,
        extra?: { filterType?: BilibiliSilentFilterType },
      ): BilibiliSendOutcome => ({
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
              detail: {
                ...(value.detail ?? {}),
                reason,
                status: response.status,
                ...(platformCode === undefined ? {} : { platformCode }),
                ...(extra?.filterType ? { filterType: extra.filterType } : {}),
              },
            }),
      })

      if (response.status === 429) {
        const retry = response.headers['retry-after'] ?? ''
        const seconds = /^\d{1,5}$/.test(retry) ? Math.max(5, Math.min(300, Number(retry))) : 30
        const until = Math.max(this.readCooldown(roomId, authKey) ?? 0, this.now() + seconds * 1000)
        this.globalRateLimit = { authentication: authKey, until }
        this.setRoomCooldown(roomId, authKey, until)
        return report(
          makeOutcome('waiting-user', '发送过于频繁，请稍后再试。不会自动重发。', until, { status: 429 }),
          'rate-limited',
        )
      }

      const root = parseJsonBody(response)
      check()
      const platformCode = typeof root.code === 'number' && Number.isSafeInteger(root.code) ? root.code : undefined

      if (platformCode !== undefined && platformCode !== 0) {
        if (platformCode === -101) {
          this.cachedState = null
          return report(
            makeOutcome('waiting-user', '哔哩哔哩登录已失效，请重新登录。不会自动重发。', this.readCooldown(roomId, authKey)),
            'login-required',
            platformCode,
          )
        }
        if (platformCode === -111) {
          this.cachedState = null
          return report(
            makeOutcome('waiting-user', '哔哩哔哩安全校验（CSRF）未通过，请重新登录后再试。不会自动重发。', this.readCooldown(roomId, authKey)),
            'csrf-invalid',
            platformCode,
          )
        }
        if (platformCode === -400) {
          this.clearRoomCooldown(roomId)
          return report(
            makeOutcome('waiting-user', '哔哩哔哩拒绝了本次请求参数。不会自动重发。', null),
            'platform-rejected',
            platformCode,
          )
        }
        if (platformCode === 10031) {
          return report(
            makeOutcome('waiting-user', '发送频率过快，请稍后再试。不会自动重发。', this.readCooldown(roomId, authKey)),
            'rate-limited',
            platformCode,
          )
        }
        if (platformCode === 1003212) {
          this.clearRoomCooldown(roomId)
          return report(
            makeOutcome('waiting-user', '弹幕超出当前直播间字数限制。不会自动重发。', null),
            'length-exceeded',
            platformCode,
          )
        }
        return report(
          makeOutcome('waiting-user', `哔哩哔哩未受理本次弹幕（错误码 ${platformCode}）。不会自动重发。`, this.readCooldown(roomId, authKey)),
          'platform-rejected',
          platformCode,
        )
      }

      if (!response.ok) {
        return report(
          makeOutcome(
            'waiting-user',
            response.status === 403 ? '哔哩哔哩拒绝了此次发送。不会自动重发。' : UNCERTAIN,
            this.readCooldown(roomId, authKey),
          ),
          'http-rejected',
          platformCode,
        )
      }

      if (platformCode !== 0) {
        return report(makeOutcome('waiting-user', UNCERTAIN, this.readCooldown(roomId, authKey)), 'invalid-receipt', platformCode)
      }

      const messageField = normalizeBilibiliSilentNotice(root.message)
      const msgField = normalizeBilibiliSilentNotice(root.msg)
      const silentNotice = messageField || msgField
      if (silentNotice !== '') {
        if (silentNotice.toLowerCase() === 'msg in 1s') {
          return report(
            makeOutcome('waiting-user', '发送间隔过短，请稍后再试。不会自动重发。', this.readCooldown(roomId, authKey)),
            'rate-limited',
            0,
          )
        }
        const classified = classifyBilibiliSilentFilter(silentNotice)
        return report(
          makeOutcome('failed', classified.message, this.readCooldown(roomId, authKey)),
          'silent-filtered',
          0,
          { filterType: classified.filterType },
        )
      }

      if (cachedLimit && cachedLimit.revision === revision && cachedLimit.authentication === authKey) {
        cachedLimit.expiresAt = this.now() + ROOM_LIMIT_CACHE_MS
      }
      const messageId = parseModeInfoMessageId(asRecord(root.data))
      return {
        ...report(
          makeOutcome('accepted', '哔哩哔哩已接收，等待直播间确认。不会自动重发。', this.readCooldown(roomId, authKey)),
          'receipt-received',
          0,
        ),
        ...(messageId ? { messageId } : {}),
      }
    } catch (error) {
      if (wasNotDispatched(error)) {
        dispatched = false
        this.clearRoomCooldown(roomId)
      }
      return makeOutcome(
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
