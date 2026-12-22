/**
 * Douyu authenticated danmaku sender & color palette inspector for `fy1.platform-douyu`.
 *
 * Cooperates cleanly with Main's single write-lane via `ctx.douyu.acquireWriteLease` /
 * `releaseWriteLease`, respects `accountEpoch` / `writeEpoch` and `AbortSignal` cancellation,
 * NEVER nests write leases, and always releases leases in `finally`.
 * Connects to Douyu's gateway (`wss://wsproxy.douyu.com:6671..6675/`) exclusively through
 * `ctx.net.openSocket` and prepares keys/gateway URL through `ctx.net.request` (`networkPurpose: 'api'`).
 */

import type {
  DouyuWriteLeaseAcquireResult,
  DouyuWriteLeaseContext,
  DouyuWriteLeaseStatus,
  PluginBackendContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
  PluginNetSocketLeaseWriteResult,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import {
  buildDefaultDouyuColorPalette,
  DOUYU_COLOR_DEFINITIONS,
  DOUYU_DEFAULT_COLOR,
  DOUYU_PLATFORM_ID,
  DOUYU_REFERER,
  isDouyuAccountId,
  validDouyuRoom,
  type DouyuAccountsSnapshot,
  type DouyuDanmakuColorOption,
  type DouyuDanmakuColorPalette,
} from './constants'
import {
  encodeMessageFrame,
  gatewayAddress,
  MAX_COOLDOWN_MS,
  MessageFrameDecoder,
  MessageProtocolError,
  messageChallenge,
  messageColorPaletteDetails,
  messageCredentials,
  messageCredentialStatus,
  messageLogin,
  messageSigningKeys,
  normalizeMessageText,
  receiptMatch,
  signMessageGateway,
  unsigned,
  type DouyuFdmColorEntry,
  type GatewayMessage,
  type MessageCredentials,
  type MessageSigningKeys,
} from './messageProtocol'

const SITE = DOUYU_REFERER
const MAX_OUTBOUND_BYTES = 65_536
const MAX_ROOM_STATES = 1_024
const MAX_COLOR_PALETTES = 128
const COLOR_PALETTE_CACHE_MS = 120_000
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_COLOR_INSPECT_FALLBACK_MS = 2_500
const PERSISTED_COLORS_FILE = 'danmaku-colors.json'
const MAX_PERSISTED_ACCOUNTS = 32
const MAX_PERSISTED_ROOMS_PER_ACCOUNT = 256
const DOUYU_UID_RE = /^[1-9][0-9]{0,19}$/

interface PersistedColorStore {
  readonly version: 1
  readonly colors: Record<string, Record<string, number>>
}

export interface DouyuMessageInput {
  readonly accountId: string
  readonly room: string
  readonly text: string
  readonly color: number
}

export interface DouyuMessageLimit {
  readonly localMaximumUnits: number
  readonly serverMaximumUnits: number
  readonly effectiveMaximumUnits: number
  readonly receivedUnits: number
}

type DouyuSendDiagnosticReason =
  | 'invalid-input'
  | 'aborted-before-dispatch'
  | 'busy'
  | 'unavailable'
  | 'cooldown-active'
  | 'room-state-limit'
  | 'login-required'
  | 'account-not-eligible'
  | 'length-exceeded'
  | 'color-unconfirmed'
  | 'color-receipt-mismatch'
  | 'gateway-error'
  | 'chatres-rejected'
  | 'chatres-unknown-code'
  | 'chatres-unassociated-timeout'
  | 'gateway-closed-after-dispatch'
  | 'protocol-error-after-dispatch'
  | 'dispatch-timeout'
  | 'aborted-after-dispatch'
  | 'prepare-timeout'
  | 'prepare-failed'

export interface DouyuSendDiagnostic {
  code: string
  reason: DouyuSendDiagnosticReason
  res?: number
  gatewayCode?: number
  closeCode?: number
  hasCst?: boolean
  match?: 'match' | 'unassociated'
  protocolStage?: string
  frameType?: string
}

export interface DouyuSendOutcome {
  readonly status: 'succeeded' | 'waiting-user' | 'failed'
  readonly message: string
  readonly nextAllowedAt: number | null
  readonly deferredUntil?: number
  readonly messageLimit?: DouyuMessageLimit
  readonly detail?: DouyuSendDiagnostic
}

export interface DouyuSendStateResult {
  readonly platform: 'douyu'
  readonly accountId: string | null
  readonly loggedIn: boolean
  readonly canSend: boolean
  readonly busy: boolean
  readonly uid?: string
  readonly nickname?: string
  readonly missingCredentialFields: readonly string[]
  readonly nextAllowedAt: number | null
  readonly activeColor: number
  readonly message: string
  readonly room?: string
}

export interface DouyuSetColorResult {
  readonly ok: boolean
  readonly status: 'succeeded' | 'failed'
  readonly platform: 'douyu'
  readonly room: string
  readonly color: number
  readonly activeColor: number
  readonly message: string
}

export interface DouyuDanmakuSenderDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
    openSocket(input: PluginNetSocketRequest): Promise<PluginNetSocketHandle>
  }
  readonly storage?: Pick<PluginBackendContext['storage'], 'readJson' | 'writeJson'>
  readonly getAccountsSnapshot: () => Promise<{ readonly accountEpoch: number; readonly snapshot: DouyuAccountsSnapshot }>
  readonly isAccountReady?: (accountId: string) => Promise<{ readonly ready: boolean; readonly accountEpoch: number }>
  readonly getCookieHeader: (accountId: string, url: string) => Promise<string | null>
  readonly acquireWriteLease: (context: DouyuWriteLeaseContext, signal?: AbortSignal) => Promise<DouyuWriteLeaseAcquireResult>
  readonly cancelWriteLease: (operationId: string) => Promise<{ readonly cancelled: boolean; readonly submitted: boolean }>
  readonly releaseWriteLease: (leaseId: string) => Promise<{ readonly released: boolean; readonly settled: boolean }>
  readonly getWriteLeaseStatus?: (operationId: string) => Promise<DouyuWriteLeaseStatus | null>
  readonly getEpochs?: () => { readonly accountEpoch: number; readonly writeEpoch: number }
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly colorInspectFallbackMs?: number
}

type RoomState = { lastSentAt: number | null; cooldownMs: number | null; nextAllowedAt: number | null }

type ActiveOperation = {
  controller: AbortController
  kind: 'send' | 'inspect-colors'
  room: string
  done: Promise<void>
}

type StepOutcome = {
  status: 'succeeded' | 'waiting-user' | 'failed'
  message: string
  detail?: DouyuSendDiagnostic
  deferredUntil?: number
  messageLimit?: DouyuMessageLimit
}

type ExchangeContext = {
  dispatched: boolean
  dispatchPending: boolean
  closed: boolean
  cleanup: (() => void) | null
  lastUnassociatedRes?: number
  lastCloseCode?: number
  lastProtocolStage?: string
  lastFrameType?: string
}

type ColorInspection = {
  complete: boolean
  receivedColors: boolean
  colorDetails: ReadonlyMap<number, DouyuFdmColorEntry> | null
  uid?: string
}

const ERROR_MESSAGES: Record<number, string> = {
  2: '斗鱼提示该账号已被禁言',
  5: '斗鱼提示该账号已被全站禁言',
  6: '斗鱼房间当前仅允许满足粉丝资格的账号发言',
  206: '斗鱼拒绝了本次发言操作',
  208: '斗鱼未找到本次发言的目标',
  289: '斗鱼限制了重复发言。本次不会自动重发。',
  290: '斗鱼限制了发言频率。请等待冷却结束。',
  308: '斗鱼拒绝了本次弹幕样式或特权请求',
  391: '斗鱼要求官方账号验证。请手动完成验证后核对本次发言。',
}

function diagnostic(
  reason: DouyuSendDiagnosticReason,
  extra: Partial<Omit<DouyuSendDiagnostic, 'code' | 'reason'>> = {},
): DouyuSendDiagnostic {
  const result: DouyuSendDiagnostic = { code: `douyu-${reason}`, reason }
  if (typeof extra.res === 'number' && Number.isSafeInteger(extra.res)) result.res = extra.res
  if (typeof extra.gatewayCode === 'number' && Number.isSafeInteger(extra.gatewayCode)) result.gatewayCode = extra.gatewayCode
  if (typeof extra.closeCode === 'number' && Number.isSafeInteger(extra.closeCode)) result.closeCode = extra.closeCode
  if (typeof extra.hasCst === 'boolean') result.hasCst = extra.hasCst
  if (extra.match === 'match' || extra.match === 'unassociated') result.match = extra.match
  if (extra.protocolStage && /^[A-Za-z0-9_-]{1,32}$/.test(extra.protocolStage)) result.protocolStage = extra.protocolStage
  if (extra.frameType && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(extra.frameType)) result.frameType = extra.frameType
  return result
}

const failed = (message: string, detail?: DouyuSendDiagnostic): StepOutcome => ({
  status: 'failed',
  message,
  ...(detail ? { detail } : {}),
})
const waiting = (message: string, detail?: DouyuSendDiagnostic): StepOutcome => ({
  status: 'waiting-user',
  message,
  ...(detail ? { detail } : {}),
})
const needLogin = () => waiting('斗鱼登录信息缺失，已变化或无法核对。请重新登录该账号后再发送。', diagnostic('login-required'))
const cooling = () => waiting('斗鱼发言仍在冷却中。请等待提示时间后再发送。', diagnostic('cooldown-active'))
const deferred = (until: number): StepOutcome => ({ ...cooling(), deferredUntil: until })
const uncertain = (detail?: DouyuSendDiagnostic) => waiting('发送结果未确认，请到斗鱼核对，本次不自动重发', detail)

function cancelledError(): Error & { code: string } {
  const err = new Error('操作已取消') as Error & { code: string }
  err.name = 'AbortError'
  err.code = 'cancelled'
  return err
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelledError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

function normalizeRoomArg(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const bare = trimmed.startsWith('douyu:') ? trimmed.slice(6) : trimmed
  return validDouyuRoom(bare)
}

function buildDouyuColorPalette(
  room: string,
  details: ReadonlyMap<number, DouyuFdmColorEntry> | null,
  checkedAt: number,
  verified: boolean,
  activeColor: number,
  notice?: string,
): DouyuDanmakuColorPalette {
  const options: DouyuDanmakuColorOption[] = DOUYU_COLOR_DEFINITIONS.map((def) => {
    if (def.value === DOUYU_DEFAULT_COLOR) {
      return { value: def.value, name: def.name, hex: def.hex, unlocked: true, group: '基础' }
    }
    const entry = details?.get(def.value)
    if (entry) {
      return {
        value: def.value,
        name: def.name,
        hex: def.hex,
        unlocked: entry.unlocked,
        group: '粉丝牌',
        ...(!entry.unlocked
          ? { hint: entry.unlockLevel ? `需本房间粉丝牌 ${entry.unlockLevel} 级` : '需提升本房间粉丝牌等级' }
          : {}),
      }
    }
    return {
      value: def.value,
      name: def.name,
      hex: def.hex,
      unlocked: false,
      group: '粉丝牌',
      hint: details === null ? '当前房间暂未开放彩色弹幕' : '当前房间暂未解锁',
    }
  })
  return {
    platform: 'douyu',
    room,
    verified,
    defaultColor: DOUYU_DEFAULT_COLOR,
    activeColor,
    options,
    ...(notice ? { notice } : {}),
    checkedAt,
  }
}

export class DouyuPluginDanmakuSender {
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly colorInspectFallbackMs: number
  private readonly active = new Map<string, ActiveOperation>()
  private readonly activeLeaseAccounts = new Set<string>()
  private readonly leaseAborts = new Map<string, AbortController>()
  private readonly priorityWaiters = new Map<string, number>()
  private readonly rooms = new Map<string, RoomState>()
  private readonly accountRevisions = new Map<string, number>()
  private readonly colorPalettes = new Map<string, { accountId: string; revision: number; expiresAt: number; palette: DouyuDanmakuColorPalette }>()
  private readonly inFlightColors = new Map<string, Promise<DouyuDanmakuColorPalette>>()
  private readonly persistedColors = new Map<string, Map<string, number>>()
  private colorsLoadPromise: Promise<void> | null = null
  private persistQueue: Promise<void> = Promise.resolve()
  private lastCst = 0
  private disposed = false

  constructor(private readonly deps: DouyuDanmakuSenderDeps) {
    this.now = deps.now ?? Date.now
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.colorInspectFallbackMs = deps.colorInspectFallbackMs ?? DEFAULT_COLOR_INSPECT_FALLBACK_MS
  }

  private accountRevision(accountId: string): number {
    return this.accountRevisions.get(accountId) ?? 0
  }

  private beginPriorityWait(accountId: string): () => void {
    this.priorityWaiters.set(accountId, (this.priorityWaiters.get(accountId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.priorityWaiters.get(accountId) ?? 1) - 1
      if (next <= 0) this.priorityWaiters.delete(accountId)
      else this.priorityWaiters.set(accountId, next)
    }
  }

  notifyLeaseAborted(leaseId: string): void {
    this.leaseAborts.get(leaseId)?.abort()
  }

  invalidateAccount(accountId: string): void {
    this.accountRevisions.set(accountId, this.accountRevision(accountId) + 1)
    for (const [key, entry] of this.colorPalettes) {
      if (entry.accountId === accountId) this.colorPalettes.delete(key)
    }
    const activeOp = this.active.get(accountId)
    if (activeOp?.kind === 'inspect-colors') activeOp.controller.abort()
  }

  async removeAccount(accountId: string): Promise<void> {
    this.invalidateAccount(accountId)
    await this.ensureColorsLoaded()
    let changed = false
    for (const scopeKey of [...this.persistedColors.keys()]) {
      if (scopeKey === accountId || scopeKey.startsWith(`${accountId}:`)) {
        this.persistedColors.delete(scopeKey)
        changed = true
      }
    }
    if (changed) {
      await this.persistColors()
    }
  }

  invalidateAllAccounts(): void {
    for (const accountId of [...new Set([...this.accountRevisions.keys(), ...this.active.keys()])]) {
      this.invalidateAccount(accountId)
    }
    this.colorPalettes.clear()
  }

  dispose(): void {
    this.disposed = true
    this.colorPalettes.clear()
    this.inFlightColors.clear()
    this.persistedColors.clear()
    for (const controller of this.leaseAborts.values()) controller.abort()
    this.leaseAborts.clear()
    for (const op of this.active.values()) op.controller.abort()
  }

  nextAllowedAt(accountId: string, room: string): number | null {
    const state = this.rooms.get(JSON.stringify([accountId, room]))
    const current = this.now()
    return state?.nextAllowedAt !== null && state?.nextAllowedAt !== undefined && state.nextAllowedAt > current
      ? state.nextAllowedAt
      : null
  }

  private normalizeUid(raw: unknown): string | undefined {
    return typeof raw === 'string' && DOUYU_UID_RE.test(raw.trim()) ? raw.trim() : undefined
  }

  private confirmAccountUid(_accountId: string, uid?: unknown): string | undefined {
    return this.normalizeUid(uid)
  }

  private colorScopeKey(accountId: string, uid?: string): string | null {
    const cleanUid = this.normalizeUid(uid)
    return cleanUid ? `${accountId}:${cleanUid}` : null
  }

  private async ensureColorsLoaded(): Promise<void> {
    if (!this.deps.storage) return
    if (!this.colorsLoadPromise) {
      this.colorsLoadPromise = (async () => {
        try {
          const raw = await this.deps.storage!.readJson<unknown>(PERSISTED_COLORS_FILE)
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
          const record = raw as { version?: unknown; colors?: unknown }
          if (record.version !== 1 || !record.colors || typeof record.colors !== 'object' || Array.isArray(record.colors)) return
          for (const [scopeKey, rawRooms] of Object.entries(record.colors as Record<string, unknown>)) {
            if (this.persistedColors.size >= MAX_PERSISTED_ACCOUNTS) break
            if (!scopeKey || scopeKey.length > 96 || !rawRooms || typeof rawRooms !== 'object' || Array.isArray(rawRooms)) continue
            const [accPart, uidPart] = scopeKey.split(':')
            if (!isDouyuAccountId(accPart)) continue
            if (uidPart !== undefined && !DOUYU_UID_RE.test(uidPart)) continue
            const roomMap = new Map<string, number>()
            for (const [roomKey, rawColor] of Object.entries(rawRooms as Record<string, unknown>)) {
              if (roomMap.size >= MAX_PERSISTED_ROOMS_PER_ACCOUNT) break
              const validRoom = validDouyuRoom(roomKey)
              if (!validRoom || typeof rawColor !== 'number' || !Number.isInteger(rawColor) || rawColor < 1 || rawColor > 6) continue
              roomMap.set(validRoom, rawColor)
            }
            if (roomMap.size > 0) {
              // Merge without clobbering any newer in-memory update made before hydration settled.
              const existing = this.persistedColors.get(scopeKey)
              if (existing) {
                for (const [r, c] of roomMap) {
                  if (!existing.has(r)) existing.set(r, c)
                }
              } else {
                this.persistedColors.set(scopeKey, roomMap)
              }
            }
          }
        } catch {
          // Corrupt or unreadable preference file degrades cleanly to default color.
        }
      })()
    }
    await this.colorsLoadPromise
  }

  private persistColors(): Promise<void> {
    if (!this.deps.storage || this.disposed) return Promise.resolve()
    const payload: PersistedColorStore = {
      version: 1,
      colors: Object.fromEntries(
        [...this.persistedColors.entries()]
          .filter(([, rooms]) => rooms.size > 0)
          .slice(-MAX_PERSISTED_ACCOUNTS)
          .map(([scopeKey, rooms]) => [
            scopeKey,
            Object.fromEntries([...rooms.entries()].slice(-MAX_PERSISTED_ROOMS_PER_ACCOUNT)),
          ]),
      ),
    }
    const write = this.persistQueue.then(async () => {
      if (this.disposed || !this.deps.storage) return
      try {
        await this.deps.storage.writeJson(PERSISTED_COLORS_FILE, payload)
      } catch {
        // Persistence errors must not block danmaku delivery.
      }
    })
    this.persistQueue = write
    return write
  }

  private setPersistedColorSync(accountId: string, room: string, color: number, uid?: string): boolean {
    const scopeKey = this.colorScopeKey(accountId, uid)
    if (!scopeKey) return false
    const rooms = this.persistedColors.get(scopeKey)
    if (color === DOUYU_DEFAULT_COLOR) {
      if (!rooms || !rooms.has(room)) return false
      rooms.delete(room)
      if (rooms.size === 0) this.persistedColors.delete(scopeKey)
      return true
    }
    let targetMap = rooms
    if (!targetMap) {
      if (this.persistedColors.size >= MAX_PERSISTED_ACCOUNTS) {
        const oldest = this.persistedColors.keys().next().value
        if (oldest !== undefined) this.persistedColors.delete(oldest)
      }
      targetMap = new Map()
      this.persistedColors.set(scopeKey, targetMap)
    }
    if (targetMap.get(room) === color) return false
    if (targetMap.size >= MAX_PERSISTED_ROOMS_PER_ACCOUNT && !targetMap.has(room)) {
      const oldestRoom = targetMap.keys().next().value
      if (oldestRoom !== undefined) targetMap.delete(oldestRoom)
    }
    targetMap.set(room, color)
    return true
  }

  getSelectedColor(accountId: string, room: string, uid?: string): number {
    const scopeKey = this.colorScopeKey(accountId, uid)
    if (!scopeKey) return DOUYU_DEFAULT_COLOR
    const scoped = this.persistedColors.get(scopeKey)?.get(room)
    if (scoped !== undefined) return scoped
    return DOUYU_DEFAULT_COLOR
  }

  async getState(
    req: { readonly accountId?: string; readonly room?: string; readonly refresh?: boolean },
    signal: AbortSignal,
  ): Promise<DouyuSendStateResult> {
    if (this.disposed || signal.aborted) throw cancelledError()
    await abortable(this.ensureColorsLoaded(), signal)
    const room = req.room ? normalizeRoomArg(req.room) ?? undefined : undefined
    const { snapshot } = await abortable(this.deps.getAccountsSnapshot(), signal)
    const targetId = req.accountId && isDouyuAccountId(req.accountId)
      ? req.accountId
      : snapshot.activeAccountId
    const account = targetId ? snapshot.accounts.find(a => a.id === targetId) : undefined
    if (!targetId || !account || !account.login?.loggedIn) {
      return {
        platform: DOUYU_PLATFORM_ID,
        accountId: targetId ?? null,
        loggedIn: false,
        canSend: false,
        busy: Boolean(account?.busy),
        missingCredentialFields: [],
        nextAllowedAt: null,
        activeColor: DOUYU_DEFAULT_COLOR,
        message: '请先登录斗鱼账号',
        ...(room ? { room } : {}),
      }
    }

    const cookie = await abortable(this.deps.getCookieHeader(targetId, SITE), signal).catch(() => null)
    const credStatus = messageCredentialStatus(cookie ?? '')
    const creds = messageCredentials(cookie ?? '')
    const uid = this.confirmAccountUid(targetId, account.uid ?? creds?.uid)
    const canSend = credStatus.canSend && !account.busy && targetId === snapshot.activeAccountId
    const activeColor = room ? this.getSelectedColor(targetId, room, uid) : DOUYU_DEFAULT_COLOR
    return {
      platform: DOUYU_PLATFORM_ID,
      accountId: targetId,
      loggedIn: true,
      canSend,
      busy: Boolean(account.busy),
      ...(account.uid || creds?.uid ? { uid: account.uid ?? creds?.uid } : {}),
      ...(account.login.nickname || account.label ? { nickname: account.login.nickname ?? account.label } : {}),
      missingCredentialFields: credStatus.missingCredentialFields,
      nextAllowedAt: room ? this.nextAllowedAt(targetId, room) : null,
      activeColor,
      message: account.busy
        ? '账号正在登录或退出，请稍后再试'
        : canSend
          ? '斗鱼账号已就绪，可发送弹幕'
          : '斗鱼登录凭据不完整，请重新登录',
      ...(room ? { room } : {}),
    }
  }

  async setColor(
    req: { readonly accountId?: string; readonly room: string; readonly color: number },
    signal: AbortSignal,
  ): Promise<DouyuSetColorResult> {
    if (this.disposed || signal.aborted) throw cancelledError()
    await abortable(this.ensureColorsLoaded(), signal)
    const room = normalizeRoomArg(req.room)
    if (!room || typeof req.color !== 'number' || !Number.isInteger(req.color) || req.color < 0 || req.color > 6) {
      throw Object.assign(new Error('斗鱼弹幕颜色参数无效'), { code: 'invalid-arguments' })
    }
    const { snapshot } = await abortable(this.deps.getAccountsSnapshot(), signal)
    const accountId = req.accountId && isDouyuAccountId(req.accountId)
      ? req.accountId
      : snapshot.activeAccountId
    const account = accountId ? snapshot.accounts.find(a => a.id === accountId) : undefined
    if (!accountId) {
      return {
        ok: false,
        status: 'failed',
        platform: DOUYU_PLATFORM_ID,
        room,
        color: req.color,
        activeColor: DOUYU_DEFAULT_COLOR,
        message: '请先登录并激活斗鱼账号',
      }
    }
    let uid = this.confirmAccountUid(accountId, account?.uid)
    if (!uid) {
      const cookie = await abortable(this.deps.getCookieHeader(accountId, SITE), signal).catch(() => null)
      uid = this.confirmAccountUid(accountId, messageCredentials(cookie ?? '')?.uid)
    }
    if (!uid) {
      return {
        ok: false,
        status: 'failed',
        platform: DOUYU_PLATFORM_ID,
        room,
        color: req.color,
        activeColor: DOUYU_DEFAULT_COLOR,
        message: '无法确认当前斗鱼账号身份，请重新登录后再设置颜色',
      }
    }
    const current = this.getSelectedColor(accountId, room, uid)
    if (req.color !== DOUYU_DEFAULT_COLOR) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached?.verified) {
        const opt = cached.options.find(item => item.value === req.color)
        if (!opt?.unlocked) {
          return {
            ok: false,
            status: 'failed',
            platform: DOUYU_PLATFORM_ID,
            room,
            color: req.color,
            activeColor: current,
            message: opt?.hint ? `该颜色暂未解锁（${opt.hint}）` : '该颜色在当前房间暂未解锁',
          }
        }
      }
    }
    if (this.setPersistedColorSync(accountId, room, req.color, uid)) {
      await this.persistColors()
    }
    return {
      ok: true,
      status: 'succeeded',
      platform: DOUYU_PLATFORM_ID,
      room,
      color: req.color,
      activeColor: req.color,
      message: '已更新斗鱼弹幕颜色',
    }
  }

  async getColors(
    req: { readonly accountId?: string; readonly room: string; readonly refresh?: boolean },
    signal: AbortSignal,
  ): Promise<DouyuDanmakuColorPalette> {
    if (this.disposed || signal.aborted) throw cancelledError()
    await abortable(this.ensureColorsLoaded(), signal)
    const room = normalizeRoomArg(req.room)
    if (!room) throw Object.assign(new Error('斗鱼房间号无效'), { code: 'invalid-arguments' })
    const { snapshot } = await abortable(this.deps.getAccountsSnapshot(), signal)
    const accountId = req.accountId && isDouyuAccountId(req.accountId)
      ? req.accountId
      : snapshot.activeAccountId
    if (!accountId) {
      throw Object.assign(new Error('请先登录并激活斗鱼账号'), { code: 'login-required' })
    }
    const account = snapshot.accounts.find(a => a.id === accountId)
    let uid = this.confirmAccountUid(accountId, account?.uid)
    if (!uid) {
      const cookie = await abortable(this.deps.getCookieHeader(accountId, SITE), signal).catch(() => null)
      uid = this.confirmAccountUid(accountId, messageCredentials(cookie ?? '')?.uid)
    }
    return this.inspectColors(accountId, room, signal, req.refresh === true, uid)
  }

  /** Read-only authenticated gateway inspection for room danmaku colors (`fdm`); preemptable by `send()`. */
  async inspectColors(
    accountId: string,
    room: string,
    signal: AbortSignal,
    refresh = false,
    confirmedUid?: string,
  ): Promise<DouyuDanmakuColorPalette> {
    if (this.disposed || signal.aborted) throw cancelledError()
    await abortable(this.ensureColorsLoaded(), signal)
    if (!validDouyuRoom(room) || !isDouyuAccountId(accountId)) {
      throw new MessageProtocolError()
    }
    const activeColor = this.getSelectedColor(accountId, room, confirmedUid)
    if (!refresh) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached) return { ...cached, activeColor }
    }
    const cacheKey = JSON.stringify([accountId, room])
    if (!refresh) {
      const existingFlight = this.inFlightColors.get(cacheKey)
      if (existingFlight) {
        const res = structuredClone(await abortable(existingFlight, signal))
        return { ...res, activeColor: this.getSelectedColor(accountId, room, confirmedUid) }
      }
    }
    if ((this.priorityWaiters.get(accountId) ?? 0) > 0) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached) return { ...cached, activeColor }
      throw Object.assign(new Error('Account busy'), { code: 'busy' })
    }
    const existingActive = this.active.get(accountId)
    if (existingActive) {
      if (existingActive.kind === 'inspect-colors') {
        existingActive.controller.abort()
        await abortable(existingActive.done, signal)
      } else {
        const cached = this.cachedDouyuPalette(accountId, room)
        if (cached) return { ...cached, activeColor }
        throw Object.assign(new Error('Account busy'), { code: 'busy' })
      }
    }
    if (this.disposed || signal.aborted) throw cancelledError()
    if (this.active.has(accountId) || (this.priorityWaiters.get(accountId) ?? 0) > 0) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached) return { ...cached, activeColor }
      throw Object.assign(new Error('Account busy'), { code: 'busy' })
    }

    const opRevision = this.accountRevision(accountId)
    const startAccountEpoch = this.deps.getEpochs?.().accountEpoch ?? 0
    const owner = new AbortController()
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs)
    const combined = AbortSignal.any([signal, owner.signal, timeout.signal])
    const context: ExchangeContext = { dispatched: false, dispatchPending: false, closed: false, cleanup: null }
    const inspection: ColorInspection = { complete: false, receivedColors: false, colorDetails: null, uid: confirmedUid }
    let releaseDone!: () => void
    const done = new Promise<void>(resolve => { releaseDone = resolve })
    this.active.set(accountId, { controller: owner, kind: 'inspect-colors', room, done })

    let run!: Promise<DouyuDanmakuColorPalette>
    run = (async (): Promise<DouyuDanmakuColorPalette> => {
      try {
        const state: RoomState = { lastSentAt: null, cooldownMs: null, nextAllowedAt: null }
        const outcome = await this.performGateway(
          { accountId, room, text: '', color: 0 },
          state,
          context,
          combined,
          this.clock() + this.timeoutMs,
          opRevision,
          startAccountEpoch,
          undefined,
          undefined,
          inspection,
        )
        if (combined.aborted) throw cancelledError()
        if (outcome.detail?.reason === 'login-required') {
          throw Object.assign(new Error('Login required'), { code: 'login-required' })
        }
        const resolvedUid = inspection.uid ?? confirmedUid
        if (!inspection.complete || outcome.status !== 'succeeded') {
          return buildDefaultDouyuColorPalette(room, {
            notice: '暂时无法读取当前房间的斗鱼彩色弹幕权限，可点击刷新重试',
            checkedAt: this.clock(),
            activeColor: this.getSelectedColor(accountId, room, resolvedUid),
          })
        }
        if (!inspection.colorDetails) {
          return buildDefaultDouyuColorPalette(room, {
            notice: '当前房间暂未返回彩色弹幕配置，可点击刷新重试',
            checkedAt: this.clock(),
            activeColor: this.getSelectedColor(accountId, room, resolvedUid),
          })
        }
        return this.cacheDouyuPalette(accountId, room, opRevision, inspection.colorDetails, undefined, resolvedUid)
      } catch (caught) {
        if (combined.aborted) throw cancelledError()
        if (caught instanceof Error && (caught as { code?: unknown }).code === 'login-required') throw caught
        return buildDefaultDouyuColorPalette(room, {
          notice: '暂时无法读取当前房间的斗鱼彩色弹幕权限，可点击刷新重试',
          checkedAt: this.clock(),
          activeColor: this.getSelectedColor(accountId, room, inspection.uid ?? confirmedUid),
        })
      } finally {
        clearTimeout(timer)
        if (this.active.get(accountId)?.controller === owner) this.active.delete(accountId)
        if (this.inFlightColors.get(cacheKey) === run) this.inFlightColors.delete(cacheKey)
        releaseDone()
      }
    })()

    this.inFlightColors.set(cacheKey, run)
    return structuredClone(await run)
  }

  /**
   * Send one explicit Douyu danmaku message under Main's single write-lane lease.
   * Never nests leases, checks `accountEpoch` / `writeEpoch` consistency, and always releases in `finally`.
   */
  async sendFromPlatformCall(raw: Record<string, unknown>, signal: AbortSignal): Promise<DouyuSendOutcome> {
    if (signal.aborted || this.disposed) {
      return { ...failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')), nextAllowedAt: null }
    }
    await abortable(this.ensureColorsLoaded(), signal).catch(() => {})
    const room = normalizeRoomArg(raw.room)
    const rawAccount = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : undefined
    let accountId = rawAccount
    let accountUid: string | undefined
    const snap = await this.deps.getAccountsSnapshot().catch(() => null)
    if (!accountId) {
      accountId = snap?.snapshot.activeAccountId ?? undefined
    }
    if (accountId && snap) {
      const account = snap.snapshot.accounts.find(a => a.id === accountId)
      accountUid = this.confirmAccountUid(accountId, account?.uid)
    }
    if (raw.color === undefined && accountId && room && !accountUid) {
      // Snapshot failed or omitted `uid`: verify live credentials rather than falling back to cached UID.
      const cookie = await abortable(this.deps.getCookieHeader(accountId, SITE), signal).catch(() => null)
      accountUid = this.confirmAccountUid(accountId, messageCredentials(cookie ?? '')?.uid)
    }
    const color = raw.color !== undefined
      ? Number(raw.color)
      : (accountId && room && accountUid ? this.getSelectedColor(accountId, room, accountUid) : DOUYU_DEFAULT_COLOR)
    return this.send(
      {
        accountId: accountId ?? '',
        room: room ?? '',
        text: typeof raw.text === 'string' ? raw.text : '',
        color,
      },
      signal,
    )
  }

  async send(input: DouyuMessageInput, signal: AbortSignal): Promise<DouyuSendOutcome> {
    const text = normalizeMessageText(input?.text)
    const accountId = input?.accountId
    const room = input?.room
    const color = input?.color
    if (!text || !isDouyuAccountId(accountId) || typeof room !== 'string' || !validDouyuRoom(room)
      || !Number.isInteger(color) || color < 0 || color > 6) {
      return { ...failed('弹幕内容，账号，房间或颜色无效。未发送弹幕。', diagnostic('invalid-input')), nextAllowedAt: null }
    }

    const target: DouyuMessageInput = { accountId, room, text, color }
    const stateKey = JSON.stringify([accountId, room])
    let state = this.rooms.get(stateKey)
    if (this.disposed || signal.aborted) {
      return { ...failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')), nextAllowedAt: state?.nextAllowedAt ?? null }
    }

    // Never nest write leases for the same account.
    if (this.activeLeaseAccounts.has(accountId)) {
      return { ...waiting('该账号已有一条发送正在等待结果', diagnostic('busy')), nextAllowedAt: state?.nextAllowedAt ?? null }
    }

    const releasePriority = this.beginPriorityWait(accountId)
    let owner!: AbortController
    let releaseDone!: () => void
    let current = this.clock()
    try {
      while (this.active.get(accountId)?.kind === 'inspect-colors') {
        const existingActive = this.active.get(accountId)!
        existingActive.controller.abort()
        try {
          await abortable(existingActive.done, signal)
        } catch {
          if (this.disposed || signal.aborted) {
            return { ...failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')), nextAllowedAt: state?.nextAllowedAt ?? null }
          }
        }
      }
      current = this.clock()
      if (this.disposed || signal.aborted) {
        return { ...failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')), nextAllowedAt: state?.nextAllowedAt ?? null }
      }
      if (this.active.has(accountId) || this.activeLeaseAccounts.has(accountId)) {
        return { ...waiting('该账号已有一条发送正在等待结果', diagnostic('busy')), nextAllowedAt: state?.nextAllowedAt ?? null }
      }
      if (state?.nextAllowedAt !== null && state?.nextAllowedAt !== undefined && state.nextAllowedAt > current) {
        return { ...deferred(state.nextAllowedAt), nextAllowedAt: state.nextAllowedAt }
      }
      if (!state) {
        for (const [key, old] of this.rooms) {
          if ((old.nextAllowedAt ?? 0) <= current && (old.lastSentAt === null || old.lastSentAt < current - MAX_COOLDOWN_MS)) {
            this.rooms.delete(key)
          }
        }
        if (this.rooms.size >= MAX_ROOM_STATES) {
          return { ...failed('暂时无法保存更多房间的发言冷却状态。未发送弹幕。', diagnostic('room-state-limit')), nextAllowedAt: null }
        }
        state = { lastSentAt: null, cooldownMs: null, nextAllowedAt: null }
        this.rooms.set(stateKey, state)
      }
      owner = new AbortController()
      const done = new Promise<void>(resolve => { releaseDone = resolve })
      this.active.set(accountId, { controller: owner, kind: 'send', room, done })
      this.activeLeaseAccounts.add(accountId)
    } finally {
      releasePriority()
    }

    const opRevision = this.accountRevision(accountId)
    const startEpochs = this.deps.getEpochs?.() ?? { accountEpoch: 0, writeEpoch: 0 }
    let acquiredLeaseId: string | null = null
    let acquiredOpId: string | null = null
    const leaseAbort = new AbortController()
    const onCallerAbort = () => {
      leaseAbort.abort()
      if (acquiredOpId) {
        void this.deps.cancelWriteLease(acquiredOpId).catch(() => {})
      }
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    const timeout = new AbortController()
    const deadline = current + this.timeoutMs
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs)
    const combined = AbortSignal.any([signal, leaseAbort.signal, owner.signal, timeout.signal])
    const context: ExchangeContext = { dispatched: false, dispatchPending: false, closed: false, cleanup: null }
    let outcome: StepOutcome

    try {
      // Acquire Main's single write-lane lease before touching the gateway.
      const lease = await this.deps.acquireWriteLease(
        { accountId, originRoom: room, rooms: [room] },
        combined,
      )
      if (lease.status !== 'granted') {
        if (lease.status === 'busy') {
          outcome = waiting('该账号已有其他写入操作正在进行，请等待完成后重试', diagnostic('busy'))
        } else if (lease.status === 'unavailable') {
          outcome = failed('手动弹幕仅允许在当前账号和房间处于前台且未锁屏或休眠时发送', diagnostic('unavailable'))
        } else {
          outcome = failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch'))
        }
      } else {
        acquiredLeaseId = lease.leaseId
        acquiredOpId = lease.operationId
        this.leaseAborts.set(lease.leaseId, leaseAbort)
        const grantedWriteEpoch = this.deps.getEpochs?.().writeEpoch ?? startEpochs.writeEpoch
        if (combined.aborted) {
          outcome = failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch'))
        } else {
          outcome = await this.performGateway(
            target,
            state,
            context,
            combined,
            deadline,
            opRevision,
            startEpochs.accountEpoch,
            grantedWriteEpoch,
            acquiredLeaseId,
          )
        }
      }
    } catch (caught) {
      if (!context.dispatched && context.dispatchPending) {
        // Interrupted while `sendWithLease` IPC was still in flight.
        // Consult Main's authoritative write-lease ledger before claiming "not sent".
        if (acquiredOpId) {
          await this.deps.cancelWriteLease(acquiredOpId).catch(() => {})
        }
        let ledgerStatus: DouyuWriteLeaseStatus | null = null
        if (acquiredOpId && this.deps.getWriteLeaseStatus) {
          try {
            ledgerStatus = await this.deps.getWriteLeaseStatus(acquiredOpId)
          } catch {
            ledgerStatus = null
          }
        }
        const confirmedNotSent = ledgerStatus !== null
          && ledgerStatus.submitted === false
          && ledgerStatus.settled === true
        if (!confirmedNotSent) {
          context.dispatched = true
        }
      }
      if (context.dispatched) {
        const protocol = caught instanceof MessageProtocolError ? caught : null
        const reason: DouyuSendDiagnosticReason = timeout.signal.aborted
          ? (context.lastUnassociatedRes !== undefined ? 'chatres-unassociated-timeout' : 'dispatch-timeout')
          : combined.aborted
            ? 'aborted-after-dispatch'
            : context.lastCloseCode !== undefined
              ? 'gateway-closed-after-dispatch'
              : 'protocol-error-after-dispatch'
        outcome = uncertain(diagnostic(reason, {
          ...(context.lastUnassociatedRes !== undefined ? { res: context.lastUnassociatedRes, hasCst: false, match: 'unassociated' } : {}),
          ...(context.lastCloseCode !== undefined ? { closeCode: context.lastCloseCode } : {}),
          ...(protocol?.stage ? { protocolStage: protocol.stage } : context.lastProtocolStage ? { protocolStage: context.lastProtocolStage } : {}),
          ...(protocol?.frameType ? { frameType: protocol.frameType } : context.lastFrameType ? { frameType: context.lastFrameType } : {}),
        }))
      } else {
        outcome = failed(
          combined.aborted
            ? timeout.signal.aborted ? '斗鱼发送准备超时。未发送弹幕。' : '发送已取消。未发送弹幕。'
            : '无法安全完成斗鱼登录或发送准备。未发送弹幕。',
          diagnostic(
            combined.aborted
              ? (timeout.signal.aborted ? 'prepare-timeout' : 'aborted-before-dispatch')
              : 'prepare-failed',
            caught instanceof MessageProtocolError
              ? { ...(caught.stage ? { protocolStage: caught.stage } : {}), ...(caught.frameType ? { frameType: caught.frameType } : {}) }
              : {},
          ),
        )
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onCallerAbort)
      if (acquiredLeaseId) {
        this.leaseAborts.delete(acquiredLeaseId)
        await this.deps.releaseWriteLease(acquiredLeaseId).catch(() => {})
      }
      this.activeLeaseAccounts.delete(accountId)
      if (this.active.get(accountId)?.controller === owner) this.active.delete(accountId)
      releaseDone()
    }

    const { deferredUntil, ...result } = outcome
    const canDefer = !context.dispatched
      && !combined.aborted
      && result.status === 'waiting-user'
      && deferredUntil !== undefined
      && Number.isSafeInteger(deferredUntil)
      && deferredUntil > this.clock()

    return {
      ...result,
      nextAllowedAt: state.nextAllowedAt,
      ...(canDefer ? { deferredUntil } : {}),
    }
  }

  private clock(): number {
    const value = this.now()
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - MAX_COOLDOWN_MS) {
      throw new MessageProtocolError()
    }
    return value
  }

  private assertActive(signal: AbortSignal, context?: ExchangeContext): void {
    if (signal.aborted || context?.closed) throw cancelledError()
  }

  private cacheDouyuPalette(
    accountId: string,
    room: string,
    revision: number,
    details: ReadonlyMap<number, DouyuFdmColorEntry> | null,
    notice?: string,
    uid?: string,
  ): DouyuDanmakuColorPalette {
    const checkedAt = this.clock()
    let activeColor = this.getSelectedColor(accountId, room, uid)
    if (activeColor !== DOUYU_DEFAULT_COLOR) {
      const entry = details?.get(activeColor)
      if (!entry?.unlocked) {
        activeColor = DOUYU_DEFAULT_COLOR
        if (this.setPersistedColorSync(accountId, room, DOUYU_DEFAULT_COLOR, uid)) {
          void this.persistColors()
        }
      }
    }
    const palette = buildDouyuColorPalette(
      room,
      details,
      checkedAt,
      true,
      activeColor,
      notice,
    )
    if (!this.disposed && revision === this.accountRevision(accountId)) {
      const key = JSON.stringify([accountId, room])
      if (this.colorPalettes.size >= MAX_COLOR_PALETTES && !this.colorPalettes.has(key)) {
        const oldest = this.colorPalettes.keys().next().value
        if (oldest !== undefined) this.colorPalettes.delete(oldest)
      }
      this.colorPalettes.set(key, {
        accountId,
        revision,
        expiresAt: checkedAt + COLOR_PALETTE_CACHE_MS,
        palette,
      })
    }
    return structuredClone(palette)
  }

  private cachedDouyuPalette(accountId: string, room: string): DouyuDanmakuColorPalette | null {
    const key = JSON.stringify([accountId, room])
    const entry = this.colorPalettes.get(key)
    if (!entry) return null
    if (entry.revision !== this.accountRevision(accountId) || this.clock() >= entry.expiresAt) {
      this.colorPalettes.delete(key)
      return null
    }
    return structuredClone(entry.palette)
  }

  private async getJson(url: string, method: 'GET' | 'POST', signal: AbortSignal): Promise<unknown> {
    const target = new URL(url)
    if (target.protocol !== 'https:' || target.hostname !== 'www.douyu.com'
      || target.port || target.username || target.password || target.hash) {
      throw new MessageProtocolError()
    }
    this.assertActive(signal)
    const res = await this.deps.net.request(
      {
        url,
        method,
        platform: DOUYU_PLATFORM_ID,
        networkPurpose: 'api',
        redirect: 'manual',
        timeoutMs: this.timeoutMs,
        headers: { Accept: 'application/json' },
      },
      signal,
    )
    this.assertActive(signal)
    if (res.status !== 200 || (res.url && res.url !== url)) {
      throw new MessageProtocolError()
    }
    try {
      return JSON.parse(res.bodyText) as unknown
    } catch {
      throw new MessageProtocolError()
    }
  }

  private openSocketAbortable(
    req: PluginNetSocketRequest,
    signal: AbortSignal,
  ): Promise<PluginNetSocketHandle> {
    if (this.disposed || signal.aborted) {
      return Promise.reject(cancelledError())
    }
    return new Promise<PluginNetSocketHandle>((resolve, reject) => {
      let settled = false
      const closeQuietly = (handle: PluginNetSocketHandle) => {
        try {
          handle.close(1000, 'cancelled')
        } catch {
          // Best-effort socket teardown.
        }
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        reject(cancelledError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.deps.net.openSocket(req).then(
        (handle) => {
          signal.removeEventListener('abort', onAbort)
          if (settled || this.disposed || signal.aborted) {
            closeQuietly(handle)
            if (!settled) {
              settled = true
              reject(cancelledError())
            }
            return
          }
          settled = true
          resolve(handle)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          reject(error)
        },
      )
    })
  }

  private async readCredentials(accountId: string, signal: AbortSignal): Promise<MessageCredentials | null> {
    this.assertActive(signal)
    const header = await abortable(this.deps.getCookieHeader(accountId, SITE), signal)
    this.assertActive(signal)
    const creds = messageCredentials(header ?? '')
    return creds
  }

  private async performGateway(
    target: DouyuMessageInput,
    state: RoomState,
    context: ExchangeContext,
    signal: AbortSignal,
    deadline: number,
    opRevision: number,
    startAccountEpoch: number,
    startWriteEpoch?: number,
    leaseId?: string,
    inspection?: ColorInspection,
  ): Promise<StepOutcome> {
    let credentials: MessageCredentials | null
    try {
      credentials = await this.readCredentials(target.accountId, signal)
    } catch {
      this.assertActive(signal)
      return needLogin()
    }
    if (!credentials) return needLogin()
    if (inspection) inspection.uid = credentials.uid

    const keys = messageSigningKeys(
      await this.getJson(`${SITE}wgapi/livenc/liveweb/websec/getEncryption?did=${encodeURIComponent(credentials.did)}`, 'GET', signal),
    )
    const endpoint = gatewayAddress(
      await this.getJson(`${SITE}lapi/live/gateway/web/${target.room}?isH5=1`, 'POST', signal),
    )
    this.assertActive(signal)

    const socket = await this.openSocketAbortable(
      { url: endpoint, platform: DOUYU_PLATFORM_ID },
      signal,
    )

    try {
      return await this.exchange(
        target,
        credentials,
        keys,
        state,
        context,
        socket,
        signal,
        deadline,
        opRevision,
        startAccountEpoch,
        startWriteEpoch,
        leaseId,
        inspection,
      )
    } finally {
      context.closed = true
      context.cleanup?.()
      try { socket.close(1000, 'done') } catch { /* Already closed. */ }
    }
  }

  private exchange(
    target: DouyuMessageInput,
    credentials: MessageCredentials,
    keys: MessageSigningKeys,
    state: RoomState,
    context: ExchangeContext,
    socket: PluginNetSocketHandle,
    signal: AbortSignal,
    deadline: number,
    opRevision: number,
    startAccountEpoch: number,
    startWriteEpoch?: number,
    leaseId?: string,
    inspection?: ColorInspection,
  ): Promise<StepOutcome> {
    return new Promise((resolve, reject) => {
      const decoder = new MessageFrameDecoder({
        tolerateNonCritical: true,
        tolerateMalformedFdm: !inspection && target.color === 0,
      })
      let done = false
      let socketOpen = false
      let loginSent = false
      let authenticated = false
      let challengeSigned = false
      let heartbeatReady = false
      let heartbeatTick: string | null = null
      let cst: string | null = null
      let rules: { maximum: number; cooldown: number } | null = null
      let receivedInitcl = false
      let colorPalette: ReadonlySet<number> | null = null
      let authorizing = false
      let messageVersion = 0
      let outboundBytes = 0
      let wakeup: ReturnType<typeof setTimeout> | null = null
      let fdmFallback: ReturnType<typeof setTimeout> | null = null
      let processing = Promise.resolve()

      const clearFdmFallback = () => {
        if (fdmFallback) {
          clearTimeout(fdmFallback)
          fdmFallback = null
        }
      }

      const finish = (outcome: StepOutcome) => {
        if (done) return
        done = true
        resolve(outcome)
      }

      const stop = () => {
        if (!done) {
          done = true
          reject(cancelledError())
        }
      }

      const fail = (caught?: unknown) => {
        if (done) return
        done = true
        if (caught instanceof MessageProtocolError) {
          if (caught.stage) context.lastProtocolStage = caught.stage
          if (caught.frameType) context.lastFrameType = caught.frameType
          reject(caught)
        } else {
          reject(new MessageProtocolError(context.lastProtocolStage, context.lastFrameType))
        }
      }

      const check = () => {
        this.assertActive(signal, context)
        if (done) throw cancelledError()
      }

      const write = (fields: Record<string, string | number>) => {
        check()
        if (!socketOpen) throw new MessageProtocolError()
        const frame = encodeMessageFrame(fields)
        outboundBytes += frame.byteLength
        if (outboundBytes > MAX_OUTBOUND_BYTES) throw new MessageProtocolError()
        socket.send(frame)
      }

      const epochsStillValid = (): boolean => {
        if (this.accountRevision(target.accountId) !== opRevision) return false
        const currentEpochs = this.deps.getEpochs?.()
        if (currentEpochs) {
          if (startAccountEpoch > 0 && currentEpochs.accountEpoch !== startAccountEpoch) return false
          if (startWriteEpoch !== undefined && startWriteEpoch > 0 && currentEpochs.writeEpoch !== startWriteEpoch) return false
        }
        return true
      }

      const confirmAccount = async (): Promise<boolean> => {
        if (!epochsStillValid()) return false
        if (this.deps.isAccountReady) {
          let readiness: { readonly ready: boolean; readonly accountEpoch: number }
          try {
            readiness = await abortable(this.deps.isAccountReady(target.accountId), signal)
          } catch {
            this.assertActive(signal, context)
            return false
          }
          check()
          if (!readiness.ready || (startAccountEpoch > 0 && readiness.accountEpoch !== startAccountEpoch)) {
            return false
          }
        }
        let current: MessageCredentials | null
        try {
          current = await this.readCredentials(target.accountId, signal)
        } catch {
          this.assertActive(signal, context)
          return false
        }
        check()
        if (!epochsStillValid()) return false
        return current !== null
          && Object.keys(credentials).every(name => current[name as keyof MessageCredentials] === credentials[name as keyof MessageCredentials])
      }

      const tooLong = (maximum: number): StepOutcome => ({
        ...failed('弹幕超过斗鱼当前允许的长度。未发送弹幕。', diagnostic('length-exceeded')),
        messageLimit: {
          localMaximumUnits: 500,
          serverMaximumUnits: maximum,
          effectiveMaximumUnits: Math.min(500, maximum),
          receivedUnits: target.text.length,
        },
      })

      const dispatch = async (): Promise<void> => {
        if (inspection) {
          if (done || context.closed || authorizing || !authenticated || !challengeSigned || !heartbeatReady) return
          if (!inspection.receivedColors) {
            if (receivedInitcl && !fdmFallback) {
              fdmFallback = setTimeout(() => {
                fdmFallback = null
                if (!done && !context.closed && !inspection.receivedColors) {
                  inspection.colorDetails = null
                  inspection.receivedColors = true
                  void dispatch().catch(fail)
                }
              }, this.colorInspectFallbackMs)
            }
            return
          }
          authorizing = true
          try {
            if (!await confirmAccount()) { finish(needLogin()); return }
            check()
            inspection.complete = true
            finish({ status: 'succeeded', message: '已读取官方账号状态' })
          } finally {
            authorizing = false
          }
          return
        }

        if (done || context.closed || context.dispatched || authorizing || !authenticated || !challengeSigned || !heartbeatReady || !rules) {
          return
        }
        check()
        if (target.text.length > rules.maximum) {
          finish(tooLong(rules.maximum))
          return
        }
        if (target.color !== 0) {
          if (!colorPalette) return
          if (!colorPalette.has(target.color)) {
            if (this.getSelectedColor(target.accountId, target.room, credentials.uid) === target.color
              && this.setPersistedColorSync(target.accountId, target.room, DOUYU_DEFAULT_COLOR, credentials.uid)) {
              void this.persistColors()
            }
            finish(waiting('尚未取得斗鱼对该账号在当前房间使用所选颜色的确认。未发送弹幕。', diagnostic('color-unconfirmed')))
            return
          }
        }

        const now = this.clock()
        const due = state.nextAllowedAt ?? now
        if (due > now) {
          if (due >= deadline) { finish(deferred(due)); return }
          if (wakeup) clearTimeout(wakeup)
          wakeup = setTimeout(() => { wakeup = null; void dispatch().catch(fail) }, due - now)
          return
        }

        authorizing = true
        try {
          const confirmingVersion = messageVersion
          if (!await confirmAccount()) { finish(needLogin()); return }
          check()
          if (messageVersion !== confirmingVersion) return
          if (target.text.length > rules.maximum) { finish(tooLong(rules.maximum)); return }
          const sentAt = this.clock()
          if ((state.nextAllowedAt ?? sentAt) > sentAt) {
            authorizing = false
            await dispatch()
            return
          }
          this.lastCst = Math.max(sentAt, this.lastCst + 1)
          cst = String(this.lastCst)
          const chatFrame = {
            type: 'chatmessage',
            content: target.text,
            sender: credentials.uid,
            dy: credentials.did,
            col: target.color,
            pe: 0,
            ifs: target.color === 0 ? 0 : 1,
            nc: 0,
            dat: 0,
            rev: 0,
            tts: 0,
            admzq: 0,
            cst,
          }
          if (!leaseId || typeof socket.sendWithLease !== 'function') {
            finish(failed('当前宿主不支持受写租约保护的弹幕发送通道。未发送弹幕。', diagnostic('unavailable')))
            return
          }
          check()
          if (!socketOpen) throw new MessageProtocolError()
          const encodedFrame = encodeMessageFrame(chatFrame)
          outboundBytes += encodedFrame.byteLength
          if (outboundBytes > MAX_OUTBOUND_BYTES) throw new MessageProtocolError()
          context.dispatchPending = true
          let writeRes: PluginNetSocketLeaseWriteResult
          try {
            writeRes = await socket.sendWithLease(encodedFrame, leaseId)
          } finally {
            context.dispatchPending = false
          }
          if (done || context.closed) {
            if (writeRes.dispatched) context.dispatched = true
            return
          }
          if (!writeRes.ok) {
            if (writeRes.dispatched) {
              context.dispatched = true
              state.lastSentAt = sentAt
              state.cooldownMs = rules.cooldown
              state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, sentAt + rules.cooldown)
              finish(uncertain(diagnostic('protocol-error-after-dispatch')))
            } else if (writeRes.code === 'account-changed') {
              finish(needLogin())
            } else if (writeRes.code === 'lease-aborted' || writeRes.code === 'lease-expired' || writeRes.code === 'stale-worker') {
              finish(failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')))
            } else {
              finish(failed(writeRes.message || '无法安全完成斗鱼发送。未发送弹幕。', diagnostic('prepare-failed')))
            }
            return
          }
          context.dispatched = true
          state.lastSentAt = sentAt
          state.cooldownMs = rules.cooldown
          state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, sentAt + rules.cooldown)
        } finally {
          authorizing = false
        }
      }

      const handle = async (message: GatewayMessage) => {
        if (done || context.closed) return
        check()
        if (message.type === 'error') {
          const code = unsigned(message.code, 1_000_000)
          const detail = code === 59
            ? '斗鱼提示该账号在其它位置登录，连接已结束'
            : code === 267
              ? '斗鱼要求停止当前连接'
              : '斗鱼拒绝或结束了当前登录连接'
          finish(waiting(
            `${detail}。${context.dispatched ? '本次发送结果尚无法确认，请在官方房间核对。' : '未发送弹幕，请在官方房间核对该账号。'}`,
            diagnostic('gateway-error', { ...(code !== null ? { gatewayCode: code } : {}) }),
          ))
          return
        }

        if (message.type === 'loginres') {
          if (!loginSent || authenticated) throw new MessageProtocolError('loginres-order', 'loginres')
          if (message.userid !== credentials.uid || message.username !== credentials.username) {
            finish(needLogin())
            return
          }
          if ((message.npv !== undefined && message.npv !== '0') || message.is_illegal === '1') {
            finish(waiting('该账号尚未满足斗鱼官方发言条件。未发送弹幕，请在官方房间核对。', diagnostic('account-not-eligible')))
            return
          }
          authenticated = true
          write({ type: 'livreq', alg_ver: '1.0', key_ver: keys.login.version })
          const tick = Math.floor(this.clock() / 1_000)
          heartbeatTick = String(tick)
          write({
            type: 'keeplive',
            vbw: 0,
            cdn: '',
            tick,
            kd: '',
            ...signMessageGateway('heartbeat', keys, target.room, credentials.did, tick),
          })
        } else if (message.type === 'livres') {
          if (!authenticated || challengeSigned) throw new MessageProtocolError('livres-order', 'livres')
          const ts = Math.floor(this.clock() / 1_000)
          const signature = signMessageGateway('login', keys, target.room, credentials.did, ts, messageChallenge(message))
          write({ type: 'lsigreq', sig: signature.sig, ts })
          challengeSigned = true
        } else if (message.type === 'keeplive') {
          if (!authenticated || message.tick !== heartbeatTick) return
          if (message.kd) throw new MessageProtocolError('keeplive-kd', 'keeplive')
          if (message.nonce !== undefined) messageChallenge(message)
          heartbeatReady = true
        } else if (message.type === 'initcl') {
          if (!authenticated || message.uid !== credentials.uid) return
          receivedInitcl = true
          if (inspection) return
          const maximum = unsigned(message.maxl, 10_000)
          const cooldown = unsigned(message.cd, MAX_COOLDOWN_MS)
          const firstDelay = message.fcd === undefined ? 0 : unsigned(message.fcd, MAX_COOLDOWN_MS)
          if (maximum === null || maximum < 1 || cooldown === null || firstDelay === null) {
            throw new MessageProtocolError('initcl-fields', 'initcl')
          }
          rules = { maximum, cooldown }
          state.cooldownMs = cooldown
          if (state.lastSentAt !== null) state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, state.lastSentAt + cooldown)
          if (firstDelay > 0) state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, this.clock() + firstDelay)
        } else if (message.type === 'fdm') {
          if (!authenticated
            || ['uid', 'userid', 'sender'].some(name => message[name] !== undefined && message[name] !== credentials.uid)
            || ['rid', 'roomid'].some(name => message[name] !== undefined && message[name] !== target.room)) return
          if (Object.hasOwn(message, 'list')) {
            if (inspection) {
              const details = messageColorPaletteDetails(message.list)
              inspection.colorDetails = details
              inspection.receivedColors = true
              clearFdmFallback()
            } else if (target.color !== 0) {
              const details = messageColorPaletteDetails(message.list)
              const palette = new Set([0])
              for (const entry of details.values()) if (entry.unlocked) palette.add(entry.color)
              colorPalette = palette
              this.cacheDouyuPalette(target.accountId, target.room, opRevision, details, undefined, credentials.uid)
            } else {
              try {
                const details = messageColorPaletteDetails(message.list)
                this.cacheDouyuPalette(target.accountId, target.room, opRevision, details, undefined, credentials.uid)
              } catch { /* Optional fdm parse error on default white never blocks delivery. */ }
            }
          }
        } else if (message.type === 'chatres' && context.dispatched && cst !== null) {
          const match = receiptMatch(message, { uid: credentials.uid, room: target.room, text: target.text, cst })
          if (match === 'mismatch') return
          const code = unsigned(message.res, 1_000_000)
          if (code === null) throw new MessageProtocolError('chatres-res', 'chatres')
          if ((code === 288 || code === 356) && match !== 'match') {
            context.lastUnassociatedRes = code
            return
          }
          if (message.cd !== undefined) {
            const cooldown = unsigned(message.cd, MAX_COOLDOWN_MS / 1_000)
            if (cooldown === null) throw new MessageProtocolError('chatres-cd', 'chatres')
            state.cooldownMs = cooldown * 1_000
            state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, this.clock() + state.cooldownMs)
          }
          if (message.len !== undefined && (unsigned(message.len, 10_000) ?? 0) < 1) {
            throw new MessageProtocolError('chatres-len', 'chatres')
          }
          const hasCst = Object.hasOwn(message, 'cst')
          if ((code === 288 || code === 356)
            && ((target.color !== 0 && message.col === undefined)
              || (message.col !== undefined && unsigned(message.col, 6) !== target.color))) {
            finish(waiting(
              '斗鱼回执未确认所选弹幕颜色。弹幕可能已发送，请在官方房间核对，本次不会自动重发。',
              diagnostic('color-receipt-mismatch', { res: code, match, hasCst }),
            ))
          } else if (code === 288 || code === 356) {
            finish({ status: 'succeeded', message: '已收到斗鱼发送回执' })
          } else if (Object.hasOwn(ERROR_MESSAGES, code)) {
            const detailMsg = ERROR_MESSAGES[code]!
            const info = diagnostic('chatres-rejected', { res: code, match, hasCst })
            finish(
              match === 'unassociated'
                ? waiting(`${detailMsg.replace(/。$/, '')}。本次发送结果尚无法确认，请在官方房间核对。`, info)
                : code === 391 || code === 6
                  ? waiting(detailMsg, info)
                  : failed(detailMsg, info),
            )
          } else {
            finish(uncertain(diagnostic('chatres-unknown-code', { res: code, match, hasCst })))
          }
        }
      }

      const offOpen = socket.onOpen(() => {
        if (done || context.closed) return
        socketOpen = true
        processing = processing.then(async () => {
          if (done || context.closed) return
          if (!await confirmAccount()) { finish(needLogin()); return }
          check()
          loginSent = true
          write(messageLogin(target.room, credentials, Math.floor(this.clock() / 1_000)))
        }).catch(fail)
      })

      const offMessage = socket.onMessage((data) => {
        if (done || context.closed) return
        try {
          const messages = decoder.feed(data)
          if (messages.length) messageVersion += 1
          processing = processing.then(async () => {
            for (const msg of messages) await handle(msg)
            await dispatch()
          }).catch(fail)
        } catch (caught) {
          fail(caught)
        }
      })

      const offClose = socket.onClose((event) => {
        if (typeof event?.code === 'number' && Number.isSafeInteger(event.code)) {
          context.lastCloseCode = event.code
        } else {
          context.lastCloseCode ??= 1006
        }
        if (!done) fail()
      })

      const offError = socket.onError(() => {
        context.lastProtocolStage ??= 'socket-error'
        if (!done) fail()
      })

      signal.addEventListener('abort', stop, { once: true })
      context.cleanup = () => {
        done = true
        if (wakeup) clearTimeout(wakeup)
        clearFdmFallback()
        offOpen()
        offMessage()
        offClose()
        offError()
        signal.removeEventListener('abort', stop)
        decoder.clear()
      }
      if (signal.aborted) stop()
    })
  }
}
