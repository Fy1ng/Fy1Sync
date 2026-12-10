/** One explicit message, one account-owned gateway, and an attributable receipt. */
import { isIP } from 'node:net'
import { Worker } from 'node:worker_threads'
import path from 'node:path'
import { WebSocket as UndiciWebSocket, type Dispatcher } from 'undici'
import { hostAllowed } from '../config'
import { networkContext, type NetworkRoute } from '../networkPolicy'
import { createProxyDispatcher } from '../proxyDispatcher'
import { dnsResolver, safeFetch } from '../safeFetch'
import { validDouyuRoom } from '../platforms/douyuRoom'
import type { DouyuActionDependencies } from './actions'
import { abortable, cancelBody, cancelled, MAX_TIMEOUT_MS, readPayload } from './actionHttp'
import type { DouyuMessageInput, DouyuMessageOutcome, DouyuTerminalOutcome as DouyuTaskOutcome } from './types'
import type { DeliveryTracker } from '../danmaku/deliveryTracker'
import { ROOM_OBSERVED_SEND_MESSAGE, roomEchoConfirmsSend } from '../../src/core/douyuDelivery'
import { observeAccountRoom, type AccountInspection, type DouyuAccountRoomState } from './accountRoomState'
import type { DouyuGatewayCoordinator } from './gatewayCoordinator'
import { connectGatewaySocket, type DouyuMessageSocket, type MessageSocketListener, type MessageSocketEvent } from './gatewaySocket'
import {
  DOUYU_COLOR_DEFINITIONS, DOUYU_DEFAULT_COLOR, buildDefaultDanmakuColorPalette,
  type DanmakuColorOption, type DanmakuColorPalette,
} from '../../src/core/danmakuColor'
import {
  encodeMessageFrame, gatewayAddress, MAX_BUFFER_BYTES, MAX_COOLDOWN_MS, MAX_TOTAL_BYTES,
  MessageFrameDecoder, MessageProtocolError, messageChallenge, messageColorPaletteDetails, messageCredentials,
  messageLogin, messageSigningKeys, normalizeMessageText, receiptMatch,
  signMessageGateway, unsigned, type DouyuFdmColorEntry, type GatewayMessage, type MessageCredentials,
  type MessageSigningKeys,
} from './messageProtocol'

const SITE = 'https://www.douyu.com/'
const SITE_HOST = 'www.douyu.com'
const SOCKET_HOST = 'wsproxy.douyu.com'
const MAX_OUTBOUND_BYTES = 65_536
const MAX_ROOM_STATES = 1_024
const MAX_COLOR_PALETTES = 128
const COLOR_PALETTE_CACHE_MS = 120_000
const DEFAULT_COLOR_INSPECT_FALLBACK_MS = 2_500

export type { DouyuMessageSocket, MessageSocketEvent } from './gatewaySocket'
export type DouyuMessageSenderDependencies = DouyuActionDependencies & {
  createSocket?: (url: string, addresses: readonly string[]) => DouyuMessageSocket
  networkRuntimePath?: string
  now?: () => number
  deliveryTracker?: DeliveryTracker
  gatewayCoordinator?: DouyuGatewayCoordinator
  colorInspectFallbackMs?: number
}

// Local, static application code only. Native WebSocket has no public terminate()
// API; owning it in a short-lived Node worker also bounds a stalled close handshake.
// Cookie access, protocol decisions and signing remain outside this transport.
const SOCKET_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
let socket;
let incomingBytes = 0;
let rejected = false;
function report(type, data) { parentPort.postMessage({ type, ...data }); }
try {
  const { createPinnedDispatcher } = require(workerData.runtimePath);
  const dispatcher = createPinnedDispatcher(new URL(workerData.url).hostname, workerData.addresses);
  socket = new WebSocket(workerData.url, { dispatcher });
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => report('open'));
  socket.addEventListener('error', () => report('error'));
  socket.addEventListener('close', event => { void dispatcher.destroy().catch(() => {}); report('close', { code: event.code }); });
  socket.addEventListener('message', event => {
    if (rejected) return;
    if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > workerData.limit || (incomingBytes += event.data.byteLength) > workerData.totalLimit) {
      rejected = true;
      report('error'); socket.close(1000); return;
    }
    parentPort.postMessage({ type: 'message', data: event.data }, [event.data]);
  });
  parentPort.on('message', command => {
    try {
      if (command.type === 'close') socket.close(1000);
      else if (command.type === 'send' && command.data instanceof ArrayBuffer && command.data.byteLength <= workerData.limit && socket.readyState === 1) socket.send(command.data);
      else report('error');
    } catch { report('error'); }
  });
} catch { report('error'); }
`

/** Raw transport; DouyuMessageSender validates the official URL before constructing it. */
export class NativeMessageSocket implements DouyuMessageSocket {
  readyState = 0
  private readonly worker: Worker | null = null
  private readonly proxiedSocket: UndiciWebSocket | null = null
  private readonly proxiedDispatcher: Dispatcher | null = null
  private readonly listeners = new Map<string, Set<MessageSocketListener>>()
  private ending: Promise<unknown> | null = null

  constructor(url: string, runtimePath: string, addresses: readonly string[], route?: NetworkRoute) {
    if (route && route.kind !== 'direct') {
      if (route.kind !== 'http' && route.kind !== 'socks5') throw new MessageProtocolError()
      const target = new URL(url)
      if (target.protocol !== 'wss:' || target.hostname !== SOCKET_HOST || target.username || target.password
        || target.pathname !== '/' || target.search || target.hash || !/^667[1-5]$/.test(target.port)) throw new MessageProtocolError()
      const dispatcher = createProxyDispatcher(route, MAX_TIMEOUT_MS)
      this.proxiedDispatcher = dispatcher
      const socket = new UndiciWebSocket(url, { dispatcher })
      socket.binaryType = 'arraybuffer'
      this.proxiedSocket = socket
      let incomingBytes = 0
      let rejected = false
      socket.addEventListener('open', () => { if (!this.ending) { this.readyState = 1; this.emit('open', {}) } })
      socket.addEventListener('error', () => { if (!this.ending) this.emit('error', {}) })
      socket.addEventListener('close', event => {
        void dispatcher.destroy().catch(() => {})
        if (!this.ending) { this.readyState = 3; this.emit('close', { code: event.code }) }
      })
      socket.addEventListener('message', event => {
        if (this.ending || rejected) return
        if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > MAX_BUFFER_BYTES
          || (incomingBytes += event.data.byteLength) > MAX_TOTAL_BYTES) {
          rejected = true
          this.emit('error', {})
          try { socket.close(1000) } catch { /* Socket may already be closing. */ }
          return
        }
        this.emit('message', { data: event.data })
      })
      return
    }
    if (!path.isAbsolute(runtimePath) || !Array.isArray(addresses) || !addresses.length || addresses.length > 64 || addresses.some(address => !isIP(address))) throw new MessageProtocolError()
    this.worker = new Worker(SOCKET_WORKER, { eval: true, name: 'douyu-message', workerData: { url, runtimePath, addresses: [...addresses], limit: MAX_BUFFER_BYTES, totalLimit: MAX_TOTAL_BYTES } })
    this.worker.on('message', (event: MessageSocketEvent & { type: string }) => {
      if (this.ending) return
      if (event.type === 'open') this.readyState = 1
      if (event.type === 'close') this.readyState = 3
      this.emit(event.type, event)
    })
    this.worker.on('error', () => { if (!this.ending) this.emit('error', {}) })
    this.worker.on('exit', () => { if (!this.ending) { this.readyState = 3; this.emit('close', { code: 1006 }) } })
  }

  addEventListener(type: string, listener: MessageSocketListener): void {
    const group = this.listeners.get(type) ?? new Set<MessageSocketListener>()
    group.add(listener)
    this.listeners.set(type, group)
  }
  removeEventListener(type: string, listener: MessageSocketListener): void { this.listeners.get(type)?.delete(listener) }
  private emit(type: string, event: MessageSocketEvent): void { for (const listener of this.listeners.get(type) ?? []) listener(event) }
  send(data: Uint8Array): void {
    if (this.ending || this.readyState !== 1) throw new MessageProtocolError()
    const copy = Uint8Array.from(data)
    if (this.proxiedSocket) {
      if (copy.byteLength > MAX_BUFFER_BYTES) throw new MessageProtocolError()
      this.proxiedSocket.send(copy)
      return
    }
    this.worker!.postMessage({ type: 'send', data: copy.buffer }, [copy.buffer])
  }
  close(): void {
    if (!this.ending && this.readyState !== 3) {
      this.readyState = 2
      if (this.proxiedSocket) {
        try { this.proxiedSocket.close(1000) } catch { /* Already closed. */ }
        return
      }
      this.worker!.postMessage({ type: 'close' })
    }
  }
  terminate(): Promise<unknown> {
    if (!this.ending) {
      this.listeners.clear()
      if (this.proxiedSocket) {
        try { this.proxiedSocket.close(1000) } catch { /* Already closed. */ }
        this.ending = (this.proxiedDispatcher?.destroy() ?? Promise.resolve()).catch(() => {}).finally(() => { this.readyState = 3 })
      } else {
        this.ending = this.worker!.terminate().finally(() => { this.readyState = 3; this.worker!.removeAllListeners() })
      }
    }
    return this.ending
  }
}

type RoomState = { lastSentAt: number | null; cooldownMs: number | null; nextAllowedAt: number | null }
type Operation = {
  dispatched: boolean
  closed: boolean
  cleanup: (() => void) | null
  connectionDeadline: number
  deliveryId?: string
  lastUnassociatedRes?: number
  lastCloseCode?: number
  lastProtocolStage?: string
  lastFrameType?: string
}
export interface DouyuMessageLimit {
  localMaximumUnits: number
  serverMaximumUnits: number
  effectiveMaximumUnits: number
  receivedUnits: number
}
export type DouyuExtendedMessageOutcome = DouyuMessageOutcome & {
  messageLimit?: DouyuMessageLimit
  deliveryId?: string
  gatewayAccepted?: boolean
}
type DouyuSendDiagnosticReason =
  | 'invalid-input'
  | 'aborted-before-dispatch'
  | 'busy'
  | 'proxy-disabled'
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
type DouyuSendDiagnostic = {
  code: string
  reason: DouyuSendDiagnosticReason
  awaitingRoomEcho?: boolean
  res?: number
  gatewayCode?: number
  closeCode?: number
  hasCst?: boolean
  match?: 'match' | 'unassociated'
  protocolStage?: string
  frameType?: string
}
type MessageStepOutcome = DouyuTaskOutcome & {
  deferredUntil?: number
  messageLimit?: DouyuMessageLimit
  allowRoomEchoConfirmation?: boolean
}
const diagnostic = (
  reason: DouyuSendDiagnosticReason,
  extra: Partial<Omit<DouyuSendDiagnostic, 'code' | 'reason'>> = {},
): DouyuSendDiagnostic => {
  const result: DouyuSendDiagnostic = { code: `douyu-${reason}`, reason }
  if (extra.awaitingRoomEcho === true) result.awaitingRoomEcho = true
  if (typeof extra.res === 'number' && Number.isSafeInteger(extra.res)) result.res = extra.res
  if (typeof extra.gatewayCode === 'number' && Number.isSafeInteger(extra.gatewayCode)) result.gatewayCode = extra.gatewayCode
  if (typeof extra.closeCode === 'number' && Number.isSafeInteger(extra.closeCode)) result.closeCode = extra.closeCode
  if (typeof extra.hasCst === 'boolean') result.hasCst = extra.hasCst
  if (extra.match === 'match' || extra.match === 'unassociated') result.match = extra.match
  if (extra.protocolStage && /^[A-Za-z0-9_-]{1,32}$/.test(extra.protocolStage)) result.protocolStage = extra.protocolStage
  if (extra.frameType && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(extra.frameType)) result.frameType = extra.frameType
  return result
}
const failed = (message: string, detail?: DouyuSendDiagnostic): MessageStepOutcome => ({ status: 'failed', message, ...(detail ? { detail } : {}) })
const waiting = (message: string, detail?: DouyuSendDiagnostic, allowRoomEchoConfirmation = false): MessageStepOutcome => ({
  status: 'waiting-user', message, ...(detail ? { detail } : {}), ...(allowRoomEchoConfirmation ? { allowRoomEchoConfirmation: true } : {}),
})
const needLogin = () => waiting('斗鱼登录信息缺失，已变化或无法核对。请重新登录该账号后再发送。', diagnostic('login-required'))
const cooling = () => waiting('斗鱼发言仍在冷却中。请等待提示时间后再发送。', diagnostic('cooldown-active'))
const deferred = (until: number): MessageStepOutcome => ({ ...cooling(), deferredUntil: until })
const uncertain = (detail?: DouyuSendDiagnostic) => waiting('发送结果未确认，请到斗鱼核对，本次不自动重发', detail, true)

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

function buildDouyuColorPalette(
  room: string,
  details: ReadonlyMap<number, DouyuFdmColorEntry> | null,
  checkedAt: number,
  verified: boolean,
  notice?: string,
): DanmakuColorPalette {
  const options: DanmakuColorOption[] = DOUYU_COLOR_DEFINITIONS.map(def => {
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
    options,
    ...(notice ? { notice } : {}),
    checkedAt,
  }
}

type ActiveOperation = {
  controller: AbortController
  kind: 'send' | 'inspect' | 'inspect-colors'
  room: string
  done: Promise<void>
}

export class DouyuMessageSender {
  private readonly now: () => number
  private readonly colorInspectFallbackMs: number
  private readonly createSocket: (url: string, addresses: readonly string[], route?: NetworkRoute) => DouyuMessageSocket
  private readonly active = new Map<string, ActiveOperation>()
  private readonly priorityWaiters = new Map<string, number>()
  private readonly rooms = new Map<string, RoomState>()
  private readonly accountRevisions = new Map<string, number>()
  private readonly colorPalettes = new Map<string, { accountId: string; revision: number; expiresAt: number; palette: DanmakuColorPalette }>()
  private readonly inFlightColors = new Map<string, Promise<DanmakuColorPalette>>()
  private lastCst = 0
  private disposed = false

  constructor(private readonly deps: DouyuMessageSenderDependencies) {
    this.now = deps.now ?? Date.now
    this.colorInspectFallbackMs = deps.colorInspectFallbackMs ?? DEFAULT_COLOR_INSPECT_FALLBACK_MS
    this.createSocket = deps.createSocket
      ? (url, addresses) => deps.createSocket!(url, addresses)
      : (url, addresses, route) => {
        if ((!route || route.kind === 'direct') && !deps.networkRuntimePath) throw new MessageProtocolError()
        return new NativeMessageSocket(url, deps.networkRuntimePath ?? '', addresses, route)
      }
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

  invalidateAccount(accountId: string): void {
    this.accountRevisions.set(accountId, this.accountRevision(accountId) + 1)
    for (const [key, entry] of this.colorPalettes) {
      if (entry.accountId === accountId) this.colorPalettes.delete(key)
    }
    const activeOp = this.active.get(accountId)
    if (activeOp?.kind === 'inspect-colors') activeOp.controller.abort()
  }

  dispose(): void {
    this.disposed = true
    this.colorPalettes.clear()
    this.inFlightColors.clear()
    for (const operation of this.active.values()) operation.controller.abort()
  }

  private cacheDouyuPalette(
    accountId: string,
    room: string,
    revision: number,
    details: ReadonlyMap<number, DouyuFdmColorEntry> | null,
    notice?: string,
  ): DanmakuColorPalette {
    const checkedAt = this.clock()
    const palette = buildDouyuColorPalette(room, details, checkedAt, true, notice)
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

  private cachedDouyuPalette(accountId: string, room: string): DanmakuColorPalette | null {
    const key = JSON.stringify([accountId, room])
    const entry = this.colorPalettes.get(key)
    if (!entry) return null
    if (entry.revision !== this.accountRevision(accountId) || this.clock() >= entry.expiresAt) {
      this.colorPalettes.delete(key)
      return null
    }
    return structuredClone(entry.palette)
  }

  nextAllowedAt(accountId: string, room: string): number | null {
    const state = this.rooms.get(JSON.stringify([accountId, room]))
    const current = this.now()
    return state?.nextAllowedAt !== null && state?.nextAllowedAt !== undefined && state.nextAllowedAt > current
      ? state.nextAllowedAt
      : null
  }

  /** Read-only authenticated gateway inspection for room danmaku colors (fdm); preemptable by send(). */
  async inspectColors(accountId: string, room: string, signal: AbortSignal, refresh = false): Promise<DanmakuColorPalette> {
    if (this.disposed || signal.aborted) throw cancelled()
    if (!validDouyuRoom(room) || typeof accountId !== 'string'
      || !accountId || accountId.length > 128 || /[\s\x00-\x1f\x7f]/.test(accountId)
      || !this.deps.proxy.enabled || ![SITE_HOST, SOCKET_HOST].every(host => hostAllowed(host, this.deps.proxy.hosts))) {
      throw new MessageProtocolError()
    }
    if (!refresh) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached) return cached
    }
    const cacheKey = JSON.stringify([accountId, room])
    if (!refresh) {
      const existingFlight = this.inFlightColors.get(cacheKey)
      if (existingFlight) return structuredClone(await abortable(existingFlight, signal))
    }
    if ((this.priorityWaiters.get(accountId) ?? 0) > 0) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached) return cached
      throw Object.assign(new Error('Account busy'), { code: 'busy' })
    }
    const existingActive = this.active.get(accountId)
    if (existingActive) {
      if (existingActive.kind === 'inspect-colors') {
        existingActive.controller.abort()
        await abortable(existingActive.done, signal)
      } else {
        const cached = this.cachedDouyuPalette(accountId, room)
        if (cached) return cached
        throw Object.assign(new Error('Account busy'), { code: 'busy' })
      }
    }
    if (this.disposed || signal.aborted) throw cancelled()
    if (this.active.has(accountId) || (this.priorityWaiters.get(accountId) ?? 0) > 0) {
      const cached = this.cachedDouyuPalette(accountId, room)
      if (cached) return cached
      throw Object.assign(new Error('Account busy'), { code: 'busy' })
    }

    const opRevision = this.accountRevision(accountId)
    const owner = new AbortController()
    const timeout = new AbortController()
    const timeoutMs = Number.isFinite(this.deps.proxy.requestTimeoutMs)
      ? Math.max(1, Math.min(this.deps.proxy.requestTimeoutMs, MAX_TIMEOUT_MS))
      : MAX_TIMEOUT_MS
    const connectionDeadline = performance.now() + timeoutMs
    const timer = setTimeout(() => timeout.abort(), timeoutMs)
    const combined = AbortSignal.any([signal, owner.signal, timeout.signal])
    const context: Operation = { dispatched: false, closed: false, cleanup: null, connectionDeadline }
    const inspection: AccountInspection = {
      want: 'colors',
      complete: false,
      receivedBalance: false,
      receivedFan: false,
      receivedColors: false,
      colorDetails: null,
      value: { accountId, room, uid: '', checkedAt: this.clock(), balance: { gold: null, silver: null }, fanEligible: null, source: 'authenticated-blst-gbi' },
    }
    let releaseDone!: () => void
    const done = new Promise<void>(resolve => { releaseDone = resolve })
    this.active.set(accountId, { controller: owner, kind: 'inspect-colors', room, done })

    let run!: Promise<DanmakuColorPalette>
    run = (async (): Promise<DanmakuColorPalette> => {
      try {
        const state: RoomState = { lastSentAt: null, cooldownMs: null, nextAllowedAt: null }
        const outcome = await this.perform({ accountId, room, text: '', color: 0 }, state, context, combined, this.clock() + timeoutMs, opRevision, inspection)
        if (combined.aborted) throw cancelled()
        if (outcome.detail?.reason === 'login-required') {
          throw Object.assign(new Error('Login required'), { code: 'login-required' })
        }
        if (!inspection.complete || outcome.status !== 'succeeded') {
          return buildDefaultDanmakuColorPalette('douyu', room, {
            notice: '暂时无法读取当前房间的斗鱼彩色弹幕权限，可点击刷新重试',
            checkedAt: this.clock(),
          })
        }
        if (!inspection.colorDetails) {
          // `fdm` did not arrive before the fallback timer expired: keep unverified and uncached
          // so the renderer preserves any remembered color rather than wiping it.
          return buildDefaultDanmakuColorPalette('douyu', room, {
            notice: '当前房间暂未返回彩色弹幕配置，可点击刷新重试',
            checkedAt: this.clock(),
          })
        }
        return this.cacheDouyuPalette(accountId, room, opRevision, inspection.colorDetails)
      } catch (caught) {
        if (combined.aborted) throw cancelled()
        if (caught instanceof Error && (caught as { code?: unknown }).code === 'login-required') throw caught
        return buildDefaultDanmakuColorPalette('douyu', room, {
          notice: '暂时无法读取当前房间的斗鱼彩色弹幕权限，可点击刷新重试',
          checkedAt: this.clock(),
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

  /** Read-only authenticated gateway inspection; its exchange can never dispatch chatmessage. */
  async inspect(accountId: string, room: string, signal: AbortSignal, want: 'balance' | 'fan'): Promise<DouyuAccountRoomState> {
    if (this.disposed || signal.aborted || !validDouyuRoom(room) || typeof accountId !== 'string'
      || !accountId || accountId.length > 128 || /[\s\x00-\x1f\x7f]/.test(accountId)
      || (want !== 'balance' && want !== 'fan')
      || !this.deps.proxy.enabled || ![SITE_HOST, SOCKET_HOST].every(host => hostAllowed(host, this.deps.proxy.hosts))) throw new MessageProtocolError()
    const releasePriority = this.beginPriorityWait(accountId)
    let owner!: AbortController
    let done!: Promise<void>
    let releaseDone!: () => void
    try {
      while (this.active.get(accountId)?.kind === 'inspect-colors') {
        const existingActive = this.active.get(accountId)!
        existingActive.controller.abort()
        await abortable(existingActive.done, signal)
      }
      if (this.disposed || signal.aborted || this.active.has(accountId)) throw new MessageProtocolError()
      owner = new AbortController()
      done = new Promise<void>(resolve => { releaseDone = resolve })
      this.active.set(accountId, { controller: owner, kind: 'inspect', room, done })
    } finally {
      releasePriority()
    }
    const opRevision = this.accountRevision(accountId)
    const timeout = new AbortController()
    const connectionDeadline = performance.now() + MAX_TIMEOUT_MS
    const timer = setTimeout(() => timeout.abort(), MAX_TIMEOUT_MS)
    const combined = AbortSignal.any([signal, owner.signal, timeout.signal])
    const context: Operation = { dispatched: false, closed: false, cleanup: null, connectionDeadline }
    const inspection: AccountInspection = { want, complete: false, receivedBalance: false, receivedFan: false,
      value: { accountId, room, uid: '', checkedAt: this.clock(), balance: { gold: null, silver: null }, fanEligible: null, source: 'authenticated-blst-gbi' } }
    try {
      const state: RoomState = { lastSentAt: null, cooldownMs: null, nextAllowedAt: null }
      const outcome = await this.perform({ accountId, room, text: '', color: 0 }, state, context, combined, this.clock() + MAX_TIMEOUT_MS, opRevision, inspection)
      if (!inspection.complete || outcome.status !== 'succeeded' || combined.aborted) throw new MessageProtocolError()
      inspection.value.checkedAt = this.clock()
      return structuredClone(inspection.value)
    } finally {
      clearTimeout(timer)
      if (this.active.get(accountId)?.controller === owner) this.active.delete(accountId)
      releaseDone()
    }
  }

  async send(input: DouyuMessageInput, signal: AbortSignal): Promise<DouyuExtendedMessageOutcome> {
    const text = normalizeMessageText(input?.text)
    const accountId = input?.accountId
    const room = input?.room
    const color = input?.color
    if (!text || typeof accountId !== 'string' || !accountId || accountId.length > 128 || /[\s\x00-\x1f\x7f]/.test(accountId) || typeof room !== 'string' || !validDouyuRoom(room) || !Number.isInteger(color) || color < 0 || color > 6) {
      return { ...failed('弹幕内容，账号，房间或颜色无效。未发送弹幕。', diagnostic('invalid-input')), nextAllowedAt: null }
    }
    const target: DouyuMessageInput = { accountId, room, text, color }
    const stateKey = JSON.stringify([accountId, room])
    let state = this.rooms.get(stateKey)
    if (this.disposed || signal.aborted) return { ...failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')), nextAllowedAt: state?.nextAllowedAt ?? null }
    // Explicit user sends always register priority BEFORE awaiting background color inspection teardown
    // so queued color reads cannot reclaim the per-account lock ahead of a waiting send.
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
      if (this.disposed || signal.aborted) return { ...failed('发送已取消。未发送弹幕。', diagnostic('aborted-before-dispatch')), nextAllowedAt: state?.nextAllowedAt ?? null }
      if (this.active.has(accountId)) return { ...waiting('该账号已有一条发送正在等待结果', diagnostic('busy')), nextAllowedAt: state?.nextAllowedAt ?? null }
      if (!this.deps.proxy.enabled || ![SITE_HOST, SOCKET_HOST].every(host => hostAllowed(host, this.deps.proxy.hosts))) return { ...failed('当前无法连接斗鱼，未发送弹幕', diagnostic('proxy-disabled')), nextAllowedAt: state?.nextAllowedAt ?? null }
      if (state?.nextAllowedAt !== null && state?.nextAllowedAt !== undefined && state.nextAllowedAt > current) return { ...deferred(state.nextAllowedAt), nextAllowedAt: state.nextAllowedAt }
      if (!state) {
        for (const [key, old] of this.rooms) if ((old.nextAllowedAt ?? 0) <= current && (old.lastSentAt === null || old.lastSentAt < current - MAX_COOLDOWN_MS)) this.rooms.delete(key)
        if (this.rooms.size >= MAX_ROOM_STATES) return { ...failed('暂时无法保存更多房间的发言冷却状态。未发送弹幕。', diagnostic('room-state-limit')), nextAllowedAt: null }
        state = { lastSentAt: null, cooldownMs: null, nextAllowedAt: null }
        this.rooms.set(stateKey, state)
      }
      owner = new AbortController()
      const done = new Promise<void>(resolve => { releaseDone = resolve })
      this.active.set(accountId, { controller: owner, kind: 'send', room, done })
    } finally {
      releasePriority()
    }
    const opRevision = this.accountRevision(accountId)
    const timeout = new AbortController()
    const timeoutMs = Number.isFinite(this.deps.proxy.requestTimeoutMs) ? Math.max(1, Math.min(this.deps.proxy.requestTimeoutMs, MAX_TIMEOUT_MS)) : MAX_TIMEOUT_MS
    const deadline = current + timeoutMs
    const connectionDeadline = performance.now() + timeoutMs
    const timer = setTimeout(() => timeout.abort(), timeoutMs)
    const combined = AbortSignal.any([signal, owner.signal, timeout.signal])
    const context: Operation = { dispatched: false, closed: false, cleanup: null, connectionDeadline }
    let outcome: MessageStepOutcome
    try {
      outcome = await this.perform(target, state, context, combined, deadline, opRevision)
    } catch (caught) {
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
      if (this.active.get(accountId)?.controller === owner) this.active.delete(accountId)
      releaseDone()
    }
    const { deferredUntil, allowRoomEchoConfirmation, ...result } = outcome
    if (context.deliveryId && this.deps.deliveryTracker) {
      if (result.status === 'succeeded') this.deps.deliveryTracker.accept(context.deliveryId)
      else if (result.status === 'failed') this.deps.deliveryTracker.reject(context.deliveryId)
      else this.deps.deliveryTracker.uncertain(context.deliveryId)
    }
    const observed = allowRoomEchoConfirmation === true && context.deliveryId && this.deps.deliveryTracker
      ? roomEchoConfirmsSend(this.deps.deliveryTracker.get(context.deliveryId)) : false
    const delivered = observed && result.status === 'waiting-user'
      ? { status: 'succeeded' as const, message: ROOM_OBSERVED_SEND_MESSAGE }
      : result.status === 'waiting-user' && allowRoomEchoConfirmation === true && context.deliveryId
        ? { ...result, detail: { ...(result.detail ?? {}), awaitingRoomEcho: true } }
        : result
    // Never let a submitted, cancelled or stale result become an automatic retry.
    const canDefer = !context.dispatched && !combined.aborted && result.status === 'waiting-user' && deferredUntil !== undefined && Number.isSafeInteger(deferredUntil) && deferredUntil > this.clock()
    return { ...delivered, nextAllowedAt: state.nextAllowedAt, ...(canDefer ? { deferredUntil } : {}),
      ...(context.deliveryId ? { deliveryId: context.deliveryId, gatewayAccepted: result.status === 'succeeded' } : {}) }
  }

  private clock(): number {
    const value = this.now()
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - MAX_COOLDOWN_MS) throw new MessageProtocolError()
    return value
  }

  private assertActive(signal: AbortSignal, context?: Operation): void { if (signal.aborted || context?.closed) throw cancelled() }

  private async resolve(hostname: string): Promise<string[]> {
    const addresses = await (this.deps.resolve ?? dnsResolver)(hostname)
    if (!Array.isArray(addresses) || !addresses.length || addresses.length > 64 || addresses.some(address => typeof address !== 'string' || !isIP(address))) throw new MessageProtocolError()
    return addresses
  }

  private network() {
    return typeof this.deps.network === 'function' ? this.deps.network() : (this.deps.network ?? networkContext('douyu'))
  }

  private async getJson(url: string, method: 'GET' | 'POST', signal: AbortSignal): Promise<unknown> {
    const target = new URL(url)
    if (target.protocol !== 'https:' || target.hostname !== SITE_HOST || target.port || target.username || target.password || target.hash) throw new MessageProtocolError()
    this.assertActive(signal)
    const { response } = await abortable(safeFetch(url, {
      ...this.deps.proxy, hosts: [SITE_HOST], maxRedirects: 0,
      allowNonStandardPorts: false,
    }, {
      method, signal, headers: { Accept: 'application/json' },
      network: this.network(),
      resolve: host => this.resolve(host),
      fetchImpl: async (requestUrl, init) => {
        this.assertActive(signal)
        const response = await (this.deps.request ?? fetch)(requestUrl, init)
        if (signal.aborted) { cancelBody(response); throw cancelled() }
        return response
      },
    }), signal)
    if (signal.aborted || response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
      cancelBody(response)
      this.assertActive(signal)
      throw new MessageProtocolError()
    }
    const body = await readPayload(response, signal)
    this.assertActive(signal)
    return body
  }

  private async credentials(accountId: string, signal: AbortSignal): Promise<MessageCredentials | null> {
    this.assertActive(signal)
    const header = await abortable(this.deps.cookieHeader(accountId, SITE), signal)
    this.assertActive(signal)
    return messageCredentials(header)
  }

  private async perform(target: DouyuMessageInput, state: RoomState, context: Operation, signal: AbortSignal, deadline: number, opRevision: number, inspection?: AccountInspection): Promise<MessageStepOutcome> {
    const run = () => this.performOwned(target, state, context, signal, deadline, opRevision, inspection)
    return this.deps.gatewayCoordinator ? this.deps.gatewayCoordinator.runShort(target.accountId, signal, run) : run()
  }

  private async performOwned(target: DouyuMessageInput, state: RoomState, context: Operation, signal: AbortSignal, deadline: number, opRevision: number, inspection?: AccountInspection): Promise<MessageStepOutcome> {
    let credentials: MessageCredentials | null
    try { credentials = await this.credentials(target.accountId, signal) } catch { this.assertActive(signal); return needLogin() }
    if (!credentials) return needLogin()
    if (inspection) inspection.value.uid = credentials.uid
    const keys = messageSigningKeys(await this.getJson(`${SITE}wgapi/livenc/liveweb/websec/getEncryption?did=${encodeURIComponent(credentials.did)}`, 'GET', signal))
    const endpoint = gatewayAddress(await this.getJson(`${SITE}lapi/live/gateway/web/${target.room}?isH5=1`, 'POST', signal))
    return connectGatewaySocket({
      endpoint, network: this.network(), signal, deadline: context.connectionDeadline,
      resolve: host => this.resolve(host), createSocket: this.createSocket,
      exchange: async socket => {
        try { return await this.exchange(target, credentials, keys, state, context, socket, signal, deadline, opRevision, inspection) }
        finally {
          context.closed = true
          context.cleanup?.()
        }
      },
    })
  }

  private exchange(target: DouyuMessageInput, credentials: MessageCredentials, keys: MessageSigningKeys, state: RoomState, context: Operation, socket: DouyuMessageSocket, signal: AbortSignal, deadline: number, opRevision: number, inspection?: AccountInspection): Promise<MessageStepOutcome> {
    return new Promise((resolve, reject) => {
      const decoder = new MessageFrameDecoder({
        tolerateNonCritical: !inspection || inspection.want === 'colors',
        tolerateMalformedFdm: !inspection && target.color === 0,
      })
      let done = false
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

      const finish = (outcome: MessageStepOutcome) => {
        if (done) return
        done = true
        if (context.deliveryId && this.deps.deliveryTracker) {
          if (outcome.status === 'succeeded') this.deps.deliveryTracker.accept(context.deliveryId)
          else if (outcome.status === 'failed') this.deps.deliveryTracker.reject(context.deliveryId)
          else this.deps.deliveryTracker.uncertain(context.deliveryId)
        }
        resolve(outcome)
      }
      const stop = () => { if (!done) { done = true; reject(cancelled()) } }
      const fail = (caught?: unknown) => {
        if (!done) {
          done = true
          if (caught instanceof MessageProtocolError) {
            if (caught.stage) context.lastProtocolStage = caught.stage
            if (caught.frameType) context.lastFrameType = caught.frameType
            reject(caught)
          } else {
            reject(new MessageProtocolError(context.lastProtocolStage, context.lastFrameType))
          }
        }
      }
      const check = () => { this.assertActive(signal, context); if (done) throw cancelled() }
      const write = (fields: Record<string, string | number>) => {
        check()
        if (socket.readyState !== undefined && socket.readyState !== 1) throw new MessageProtocolError()
        const frame = encodeMessageFrame(fields)
        outboundBytes += frame.byteLength
        if (outboundBytes > MAX_OUTBOUND_BYTES) throw new MessageProtocolError()
        socket.send(frame)
      }
      const confirmAccount = async () => {
        let current: MessageCredentials | null
        try { current = await this.credentials(target.accountId, signal) } catch { this.assertActive(signal, context); return false }
        check()
        return current !== null && Object.keys(credentials).every(name => current[name as keyof MessageCredentials] === credentials[name as keyof MessageCredentials])
      }
      const tooLong = (maximum: number): MessageStepOutcome => ({
        ...failed('弹幕超过斗鱼当前允许的长度。未发送弹幕。', diagnostic('length-exceeded')),
        messageLimit: { localMaximumUnits: 500, serverMaximumUnits: maximum,
          effectiveMaximumUnits: Math.min(500, maximum), receivedUnits: target.text.length },
      })
      const dispatch = async (): Promise<void> => {
        if (inspection) {
          if (done || context.closed || authorizing || !authenticated || !challengeSigned || !heartbeatReady) return
          if (inspection.want === 'colors') {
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
          } else if (!(inspection.want === 'balance' ? inspection.receivedBalance : inspection.receivedFan)) {
            return
          }
          authorizing = true
          try {
            if (!await confirmAccount()) { finish(needLogin()); return }
            check()
            inspection.complete = true
            finish({ status: 'succeeded', message: '已读取官方账号状态' })
          } finally { authorizing = false }
          return
        }
        if (done || context.closed || context.dispatched || authorizing || !authenticated || !challengeSigned || !heartbeatReady || !rules) return
        check()
        if (target.text.length > rules.maximum) { finish(tooLong(rules.maximum)); return }
        if (target.color !== 0) {
          if (!colorPalette) return
          if (!colorPalette.has(target.color)) { finish(waiting('尚未取得斗鱼对该账号在当前房间使用所选颜色的确认。未发送弹幕。', diagnostic('color-unconfirmed'))); return }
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
          // Drain messages that arrived while credentials were being rechecked.
          // A newer initcl or terminal error must take effect before this write.
          if (messageVersion !== confirmingVersion) return
          if (target.text.length > rules.maximum) { finish(tooLong(rules.maximum)); return }
          const sentAt = this.clock()
          if ((state.nextAllowedAt ?? sentAt) > sentAt) { authorizing = false; await dispatch(); return }
          this.lastCst = Math.max(sentAt, this.lastCst + 1)
          cst = String(this.lastCst)
          // pe is the privileged-emoticon category, not the color switch. An
          // ordinary color explicitly unlocked by fdm uses the fans-color flag.
          const message = { type: 'chatmessage', content: target.text, sender: credentials.uid, dy: credentials.did, col: target.color, pe: 0, ifs: target.color === 0 ? 0 : 1, nc: 0, dat: 0, rev: 0, tts: 0, admzq: 0, cst }
          if (this.deps.deliveryTracker) context.deliveryId = this.deps.deliveryTracker.begin({
            accountId: target.accountId, room: target.room, uid: credentials.uid, text: target.text, color: target.color, sentAt,
          })
          // A throw, abort or disconnect after this boundary cannot prove non-delivery.
          context.dispatched = true
          state.lastSentAt = sentAt
          state.cooldownMs = rules.cooldown
          state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, sentAt + rules.cooldown)
          write(message)
        } finally { authorizing = false }
      }
      const handle = async (message: GatewayMessage) => {
        if (done || context.closed) return
        check()
        if (inspection && authenticated) observeAccountRoom(inspection, message)
        if (message.type === 'error') {
          const code = unsigned(message.code, 1_000_000)
          const detail = code === 59 ? '斗鱼提示该账号在其它位置登录，连接已结束' : code === 267 ? '斗鱼要求停止当前连接' : '斗鱼拒绝或结束了当前登录连接'
          finish(waiting(`${detail}。${context.dispatched ? '本次发送结果尚无法确认，请在官方房间核对。' : '未发送弹幕，请在官方房间核对该账号。'}`, diagnostic('gateway-error', { ...(code !== null ? { gatewayCode: code } : {}) })))
          return
        }
        if (message.type === 'loginres') {
          if (!loginSent || authenticated) throw new MessageProtocolError('loginres-order', 'loginres')
          if (message.userid !== credentials.uid || message.username !== credentials.username) { finish(needLogin()); return }
          if ((message.npv !== undefined && message.npv !== '0') || message.is_illegal === '1') { finish(waiting('该账号尚未满足斗鱼官方发言条件。未发送弹幕，请在官方房间核对。', diagnostic('account-not-eligible'))); return }
          authenticated = true
          write({ type: 'livreq', alg_ver: '1.0', key_ver: keys.login.version })
          const tick = Math.floor(this.clock() / 1_000)
          heartbeatTick = String(tick)
          // The entire operation is capped below the official 45s heartbeat interval.
          write({ type: 'keeplive', vbw: 0, cdn: '', tick, kd: '', ...signMessageGateway('heartbeat', keys, target.room, credentials.did, tick) })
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
          if (inspection?.want === 'colors') return
          const maximum = unsigned(message.maxl, 10_000)
          const cooldown = unsigned(message.cd, MAX_COOLDOWN_MS)
          const firstDelay = message.fcd === undefined ? 0 : unsigned(message.fcd, MAX_COOLDOWN_MS)
          if (maximum === null || maximum < 1 || cooldown === null || firstDelay === null) throw new MessageProtocolError('initcl-fields', 'initcl')
          rules = { maximum, cooldown }
          state.cooldownMs = cooldown
          if (state.lastSentAt !== null) state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, state.lastSentAt + cooldown)
          if (firstDelay > 0) state.nextAllowedAt = Math.max(state.nextAllowedAt ?? 0, this.clock() + firstDelay)
        } else if (message.type === 'fdm') {
          if (!authenticated || ['uid', 'userid', 'sender'].some(name => message[name] !== undefined && message[name] !== credentials.uid) || ['rid', 'roomid'].some(name => message[name] !== undefined && message[name] !== target.room)) return
          if (Object.hasOwn(message, 'list')) {
            if (inspection?.want === 'colors') {
              const details = messageColorPaletteDetails(message.list)
              inspection.colorDetails = details
              inspection.receivedColors = true
              clearFdmFallback()
            } else if (!inspection && target.color !== 0) {
              const details = messageColorPaletteDetails(message.list)
              const palette = new Set([0])
              for (const entry of details.values()) if (entry.unlocked) palette.add(entry.color)
              colorPalette = palette
              this.cacheDouyuPalette(target.accountId, target.room, opRevision, details)
            } else if (!inspection) {
              try {
                const details = messageColorPaletteDetails(message.list)
                this.cacheDouyuPalette(target.accountId, target.room, opRevision, details)
              } catch { /* Optional fdm parsing error on default white send never blocks delivery. */ }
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
          if (message.len !== undefined && (unsigned(message.len, 10_000) ?? 0) < 1) throw new MessageProtocolError('chatres-len', 'chatres')
          const hasCst = Object.hasOwn(message, 'cst')
          if ((code === 288 || code === 356) && ((target.color !== 0 && message.col === undefined) || (message.col !== undefined && unsigned(message.col, 6) !== target.color))) {
            finish(waiting('斗鱼回执未确认所选弹幕颜色。弹幕可能已发送，请在官方房间核对，本次不会自动重发。', diagnostic('color-receipt-mismatch', { res: code, match, hasCst })))
          } else if (code === 288 || code === 356) finish({ status: 'succeeded', message: '已收到斗鱼发送回执' })
          else if (Object.hasOwn(ERROR_MESSAGES, code)) {
            const detail = ERROR_MESSAGES[code]!
            const info = diagnostic('chatres-rejected', { res: code, match, hasCst })
            finish(match === 'unassociated'
              ? waiting(`${detail.replace(/。$/, '')}。本次发送结果尚无法确认，请在官方房间核对。`, info)
              : code === 391 || code === 6 ? waiting(detail, info) : failed(detail, info))
          } else finish(uncertain(diagnostic('chatres-unknown-code', { res: code, match, hasCst })))
          return
        }
      }
      const onOpen = () => {
        processing = processing.then(async () => {
          if (done || context.closed) return
          if (!await confirmAccount()) { finish(needLogin()); return }
          check()
          loginSent = true
          write(messageLogin(target.room, credentials, Math.floor(this.clock() / 1_000)))
        }).catch(fail)
      }
      const onMessage: MessageSocketListener = event => {
        if (done || context.closed) return
        try {
          const messages = decoder.feed(event.data)
          if (messages.length) messageVersion++
          processing = processing.then(async () => { for (const message of messages) await handle(message); await dispatch() }).catch(fail)
        } catch (caught) { fail(caught) }
      }
      const onClose: MessageSocketListener = event => {
        if (typeof event?.code === 'number' && Number.isSafeInteger(event.code)) context.lastCloseCode = event.code
        else context.lastCloseCode ??= 1006
        if (!done) fail()
      }
      const onError: MessageSocketListener = () => {
        context.lastProtocolStage ??= 'socket-error'
        if (!done) fail()
      }
      socket.addEventListener('message', onMessage)
      socket.addEventListener('error', onError)
      socket.addEventListener('close', onClose)
      signal.addEventListener('abort', stop, { once: true })
      context.cleanup = () => {
        done = true
        if (wakeup) clearTimeout(wakeup)
        clearFdmFallback()
        socket.removeEventListener('message', onMessage)
        socket.removeEventListener('error', onError)
        socket.removeEventListener('close', onClose)
        signal.removeEventListener('abort', stop)
        decoder.clear()
      }
      if (signal.aborted) stop()
      else onOpen()
    })
  }
}
