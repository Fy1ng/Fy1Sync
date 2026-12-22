/**
 * Self-contained dual-path Huya danmaku subsystem:
 * - WS path (`HuyaWsDanmakuClient` over `ctx.net.openSocket` to `wss://cdnws.api.huya.com`)
 * - HTTP Slice path (`HuyaSliceDanmakuClient` over backpressured `ctx.net.openStream` + `HuyaSliceParser`)
 * - OnTV panel poller (`HuyaOnTvClient` over `ctx.net.request` binary WUP POST -> `emit.extra('huya-on-tv', snapshot)`)
 * - Deduplicating room coordinator (`HuyaRoomClient`) emitting `message` + `liveMeta`, `messageMeta` (late echoKey enrichment),
 *   `observedMessage`, `signal`, `state`, and `extra('huya-on-tv', ...)`.
 * - Guaranteed teardown of every socket, stream, AbortController, and timer on `closeSession` / `deactivate()`.
 */

import type {
  PluginBackendContext,
  PluginDanmakuSessionEmitter,
  PluginDanmakuSessionRequest,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
  PluginNetStreamHandle,
  PluginNetStreamRequest,
} from '../../../../packages/plugin-sdk'
import { HUYA_PLATFORM_ID } from './constants'
import {
  decodeHuyaFrame,
  decodeHuyaPush,
  encodeHuyaHeartbeat,
  encodeHuyaRegistration,
  HuyaSliceParser,
  MAX_HUYA_FRAME,
  resolveHuyaDanmakuRoom,
  type HuyaChatMessage,
  type HuyaDecodeSelfMeta,
  type HuyaVerifiedIdentity,
  type HuyaViewerSignal,
} from './danmakuProtocol'
import {
  decodeHuyaOnTvPanel,
  readHuyaOnTvPanel,
  requestHuyaChatSignal,
  type HuyaChatSignal,
  type HuyaDanmakuRoomIdentity,
  type HuyaOnTvSnapshot,
} from './wup'

export type HuyaDanmakuState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed'

export interface HuyaLiveMessageMeta {
  readonly deliveryToken: number
  readonly accountEpoch: number | null
  readonly echoKey?: string
}

export interface HuyaEchoMetaEvent {
  readonly room: string
  readonly deliveryToken: number
  readonly accountEpoch: number
  readonly echoKey: string
}

export interface HuyaDanmakuEvents {
  onMessage(message: HuyaChatMessage, meta?: HuyaLiveMessageMeta): void
  onMessageMeta?(meta: HuyaEchoMetaEvent): void
  onObservedMessage?(message: HuyaChatMessage): void
  onSignal?(signal: HuyaViewerSignal): void
  onState(state: HuyaDanmakuState, detail?: string): void
  onExtra?(event: string, data: unknown): void
}

export interface HuyaDanmakuNetDeps {
  request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  openStream?(input: PluginNetStreamRequest, signal?: AbortSignal): Promise<PluginNetStreamHandle>
  openSocket?(input: PluginNetSocketRequest): Promise<PluginNetSocketHandle>
}

export interface HuyaTimerDeps {
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

const WS_ENDPOINT = 'wss://cdnws.api.huya.com'
const HEARTBEAT_MS = 60_000
const CONNECT_TIMEOUT_MS = 15_000
const INBOUND_TIMEOUT_MS = 135_000
const READ_TIMEOUT_MS = 30_000
const IDLE_TIMEOUT_MS = 60_000
const MAX_BUFFERED_BYTES = 1_048_576
const SIGNATURE_MARGIN_MS = 5_000
const MAX_GIFTS_PER_SECOND = 12
const MAX_UNKNOWN_URIS = 64
const WINDOW_MS = 10 * 60_000
const MAX_SEEN = 8192

const satAdd = (value: number, count = 1) => Math.min(Number.MAX_SAFE_INTEGER, value + count)

/** Preserve binary data from other JS realms; never coerce strings into empty arrays. */
export function huyaBinaryFrame(data: unknown): Uint8Array | null {
  try {
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const length = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get?.call(data)
    return typeof length === 'number' ? new Uint8Array(data as ArrayBuffer) : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 1. WebSocket Danmaku Source (`ctx.net.openSocket`)
// ---------------------------------------------------------------------------

export interface HuyaWsClientDeps extends HuyaTimerDeps {
  readonly net: HuyaDanmakuNetDeps
  readonly resolveRoom?: (room: string, signal: AbortSignal) => Promise<HuyaDanmakuRoomIdentity>
  readonly onRoomResolved?: (room: HuyaDanmakuRoomIdentity) => void
  readonly selfIdentity?: () => HuyaVerifiedIdentity | null
  readonly decodedMeta?: WeakMap<HuyaChatMessage, HuyaDecodeSelfMeta>
}

export interface HuyaWsDiagnostics {
  frames: number
  malformedFrames: number
  unknownUris: number
  chats: number
  gifts: number
  viewerSignals: number
  batches: number
  emptyFrames: number
  nonBinaryFrames: number
  unknownUriCounts: Record<string, number>
  viewerCount?: number
}

export class HuyaWsDanmakuClient {
  private socket: PluginNetSocketHandle | null = null
  private socketUnsubs: Array<() => void> = []
  private resolveController: AbortController | null = null
  private generation = 0
  private resolving = false
  private reconnect: unknown = null
  private keepalive: unknown = null
  private watchdog: unknown = null
  private watchdogRevision = 0
  private attempts = 0
  private openedAt: number | null = null
  private registered = false
  private presenterUid: bigint | null = null
  private closedByUser = false
  private stateValue: HuyaDanmakuState = 'idle'
  private giftWindowStart = Number.NEGATIVE_INFINITY
  private giftsInWindow = 0
  private stats: HuyaWsDiagnostics = {
    frames: 0,
    malformedFrames: 0,
    unknownUris: 0,
    chats: 0,
    gifts: 0,
    viewerSignals: 0,
    batches: 0,
    emptyFrames: 0,
    nonBinaryFrames: 0,
    unknownUriCounts: {},
  }
  private readonly resolveRoom: (room: string, signal: AbortSignal) => Promise<HuyaDanmakuRoomIdentity>
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(
    readonly room: string,
    private readonly events: HuyaDanmakuEvents,
    private readonly deps: HuyaWsClientDeps,
  ) {
    this.resolveRoom = deps.resolveRoom ?? ((r, sig) => resolveHuyaDanmakuRoom(r, deps.net, sig))
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get state(): HuyaDanmakuState {
    return this.stateValue
  }

  get diagnostics(): Readonly<HuyaWsDiagnostics> {
    return { ...this.stats, unknownUriCounts: { ...this.stats.unknownUriCounts } }
  }

  connect(): void {
    if (this.socket || this.resolving) return
    if (this.reconnect !== null) { this.clearTimer(this.reconnect); this.reconnect = null }
    this.closedByUser = false
    this.resolving = true
    const generation = ++this.generation
    const controller = new AbortController()
    this.resolveController = controller
    this.setState('connecting')
    if (generation !== this.generation || this.closedByUser) return
    this.armWatchdog(CONNECT_TIMEOUT_MS, '虎牙弹幕房间解析超时，正在重新连接')
    void this.openAndConnect(generation, controller)
  }

  close(): void {
    this.closedByUser = true
    this.teardown()
    this.setState('closed')
  }

  private async openAndConnect(generation: number, controller: AbortController): Promise<void> {
    try {
      const metadata = await this.resolveRoom(this.room, controller.signal)
      if (generation !== this.generation || this.closedByUser) return
      if (metadata.room !== this.room) throw new Error('Invalid room identity')
      const registration = encodeHuyaRegistration(metadata)
      this.deps.onRoomResolved?.(metadata)
      if (generation !== this.generation || this.closedByUser) return
      if (!this.deps.net.openSocket) throw new Error('宿主不支持 WebSocket 桥接')
      this.presenterUid = metadata.presenterUid
      this.armWatchdog(CONNECT_TIMEOUT_MS, '虎牙弹幕连接超时，正在重新连接')
      const handle = await this.deps.net.openSocket({ url: WS_ENDPOINT, platform: HUYA_PLATFORM_ID })
      if (generation !== this.generation || this.closedByUser) {
        try { handle.close(1000, 'cancelled') } catch { /* Idempotent close. */ }
        return
      }
      this.resolving = false
      this.resolveController = null
      this.socket = handle
      const current = () => this.socket === handle && generation === this.generation && !this.closedByUser
      const unsubOpen = handle.onOpen(() => {
        if (!current()) return
        this.openedAt = this.now()
        this.armWatchdog(CONNECT_TIMEOUT_MS, '虎牙弹幕注册未收到有效回应，正在重新连接')
        if (this.send(registration)) this.startKeepalive()
      })
      const unsubMessage = handle.onMessage((data) => {
        if (current()) this.ingest(data)
      })
      const unsubError = handle.onError(() => {
        if (current()) this.scheduleReconnect('虎牙弹幕连接出错，正在重新连接')
      })
      const unsubClose = handle.onClose(() => {
        if (current()) this.scheduleReconnect('虎牙弹幕连接已断开，正在重新连接')
      })
      this.socketUnsubs = [unsubOpen, unsubMessage, unsubError, unsubClose]
    } catch {
      if (generation === this.generation && !this.closedByUser) {
        this.scheduleReconnect('无法连接虎牙弹幕房间，正在重新连接')
      }
    }
  }

  private ingest(data: unknown): void {
    const socket = this.socket
    if (!socket || this.openedAt === null) return
    const frame = huyaBinaryFrame(data)
    this.add('frames')
    if (!frame) this.add('nonBinaryFrames')
    if (!frame || frame.byteLength > MAX_HUYA_FRAME) { this.add('malformedFrames'); return }
    if (frame.byteLength === 0) { this.add('emptyFrames'); return }
    const result = decodeHuyaFrame(frame, this.room, this.now(), {
      presenterUid: this.presenterUid!,
      selfIdentity: this.deps.selfIdentity,
    })
    if (result.malformed) { this.add('malformedFrames'); return }
    this.add('unknownUris', result.unknownUris)
    for (const [uri, count] of Object.entries(result.unknownUriCounts)) {
      const key = Object.hasOwn(this.stats.unknownUriCounts, uri) || Object.keys(this.stats.unknownUriCounts).length < MAX_UNKNOWN_URIS
        ? uri
        : 'other'
      this.stats.unknownUriCounts[key] = satAdd(this.stats.unknownUriCounts[key] ?? 0, count)
    }
    if (result.batch) this.add('batches')
    if (result.command === 17 && result.registrationFailed) {
      this.scheduleReconnect('虎牙未接受弹幕注册，正在重新连接')
      return
    }
    if (result.command === 17 && result.registered) this.registered = true
    if (!this.registered) return
    if ((result.command === 17 && result.registered) || result.heartbeat || result.messages.length || result.signals.length) {
      this.acceptInbound()
    }
    for (const message of result.messages) {
      if (this.socket !== socket) return
      this.add(message.system ? 'gifts' : 'chats')
      const meta = result.selfMeta.get(message)
      if (meta) this.deps.decodedMeta?.set(message, meta)
      this.events.onObservedMessage?.(message)
      if (message.system) {
        const now = this.now()
        if (now < this.giftWindowStart || now - this.giftWindowStart >= 1_000) {
          this.giftWindowStart = now
          this.giftsInWindow = 0
        }
        if (this.giftsInWindow >= MAX_GIFTS_PER_SECOND) continue
        this.giftsInWindow++
      }
      this.events.onMessage(message)
    }
    for (const signal of result.signals) {
      if (this.socket !== socket) return
      this.add('viewerSignals')
      this.stats.viewerCount = signal.count
      this.events.onSignal?.(signal)
    }
  }

  private acceptInbound(): void {
    if (this.openedAt !== null && this.now() - this.openedAt >= 30_000) this.attempts = 0
    this.armWatchdog(INBOUND_TIMEOUT_MS, '虎牙弹幕长时间未收到回应，正在重新连接')
    if (this.stateValue !== 'connected') this.setState('connected')
  }

  private send(data: Uint8Array): boolean {
    if (!this.socket) return false
    try {
      this.socket.send(data)
      return true
    } catch {
      this.scheduleReconnect('虎牙弹幕连接写入失败，正在重新连接')
      return false
    }
  }

  private startKeepalive(): void {
    if (this.keepalive !== null) this.clearTimer(this.keepalive)
    const generation = this.generation
    this.keepalive = this.setTimer(() => {
      this.keepalive = null
      if (generation !== this.generation || !this.socket) return
      if (this.send(encodeHuyaHeartbeat())) this.startKeepalive()
    }, HEARTBEAT_MS)
  }

  private armWatchdog(delay: number, detail: string): void {
    if (this.watchdog !== null) this.clearTimer(this.watchdog)
    const revision = ++this.watchdogRevision
    this.watchdog = this.setTimer(() => {
      if (revision !== this.watchdogRevision || this.closedByUser) return
      this.watchdog = null
      this.scheduleReconnect(detail)
    }, delay)
  }

  private scheduleReconnect(detail: string): void {
    if (this.closedByUser) return
    this.teardown()
    this.attempts = Math.min(this.attempts + 1, 6)
    const delay = Math.min(1_000 * 2 ** (this.attempts - 1), 30_000)
    this.setState('reconnecting', detail)
    if (this.closedByUser) return
    this.reconnect = this.setTimer(() => {
      this.reconnect = null
      if (this.closedByUser) return
      this.connect()
    }, delay)
  }

  private teardown(): void {
    this.generation++
    this.watchdogRevision++
    this.resolveController?.abort()
    this.resolveController = null
    for (const handle of [this.keepalive, this.watchdog, this.reconnect]) {
      if (handle !== null) this.clearTimer(handle)
    }
    this.keepalive = this.watchdog = this.reconnect = null
    for (const unsub of this.socketUnsubs.splice(0)) {
      try { unsub() } catch { /* Idempotent unsubscribe. */ }
    }
    const socket = this.socket
    this.socket = null
    this.resolving = false
    this.registered = false
    this.presenterUid = null
    this.openedAt = null
    this.giftWindowStart = Number.NEGATIVE_INFINITY
    this.giftsInWindow = 0
    try { socket?.close() } catch { /* Already closed. */ }
  }

  private add(key: Exclude<keyof HuyaWsDiagnostics, 'viewerCount' | 'unknownUriCounts'>, count = 1): void {
    this.stats[key] = satAdd(this.stats[key], count)
  }

  private setState(state: HuyaDanmakuState, detail?: string): void {
    this.stateValue = state
    this.events.onState(state, detail)
  }
}

// ---------------------------------------------------------------------------
// 2. HTTP Slice Danmaku Source (`ctx.net.openStream` pull-credited)
// ---------------------------------------------------------------------------

export interface HuyaSliceClientDeps extends HuyaWsClientDeps {
  readonly requestSignal?: (presenterUid: bigint, signal: AbortSignal) => Promise<HuyaChatSignal>
}

type SliceFailure = 'metadata' | 'signature' | 'stale-signature' | 'http' | 'timeout' | 'stream' | 'ended'

export class HuyaSliceDanmakuClient {
  private readonly resolveRoom: (room: string, signal: AbortSignal) => Promise<HuyaDanmakuRoomIdentity>
  private readonly requestSignal: (presenterUid: bigint, signal: AbortSignal) => Promise<HuyaChatSignal>
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly parser: HuyaSliceParser
  private controller: AbortController | null = null
  private activeStream: PluginNetStreamHandle | null = null
  private reconnect: unknown = null
  private stageTimer: unknown = null
  private readTimer: unknown = null
  private generation = 0
  private feeding: { generation: number; presenterUid: bigint } | null = null
  private attempts = 0
  private stopped = true
  private stateValue: HuyaDanmakuState = 'idle'
  private readonly stats = {
    signatureRequests: 0,
    resigns: 0,
    staleSignatures: 0,
    connections: 0,
    reconnects: 0,
    httpErrors: 0,
    lastHttpStatus: null as number | null,
    timeouts: 0,
    failures: 0,
    bytes: 0,
    chunks: 0,
    chats: 0,
    gifts: 0,
    viewerSignals: 0,
    malformedPushes: 0,
    unknownUris: 0,
    unknownUriCounts: {} as Record<string, number>,
    signatureTtlSeconds: 0,
    connectionAgeSeconds: 0,
    connectedBeyondTtl: false,
    lastFailure: null as SliceFailure | null,
  }

  constructor(
    readonly room: string,
    private readonly events: HuyaDanmakuEvents,
    private readonly deps: HuyaSliceClientDeps,
  ) {
    this.resolveRoom = deps.resolveRoom ?? ((r, sig) => resolveHuyaDanmakuRoom(r, deps.net, sig))
    this.requestSignal = deps.requestSignal ?? ((uid, sig) => requestHuyaChatSignal(deps.net, uid, sig, { now: deps.now }))
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
    this.parser = new HuyaSliceParser(data => this.push(data), this.now)
  }

  get state(): HuyaDanmakuState {
    return this.stateValue
  }

  get diagnostics() {
    return {
      ...this.stats,
      unknownUriCounts: { ...this.stats.unknownUriCounts },
      parser: this.parser.diagnostics,
    }
  }

  connect(): void {
    if (this.controller) return
    if (this.reconnect !== null) { this.clearTimer(this.reconnect); this.reconnect = null }
    this.stopped = false
    const controller = new AbortController()
    const generation = ++this.generation
    this.controller = controller
    this.setState('connecting')
    void Promise.resolve().then(() => this.run(controller, generation))
  }

  close(): void {
    this.stopped = true
    this.generation++
    const stream = this.activeStream
    this.activeStream = null
    try { stream?.close() } catch { /* Idempotent stream teardown. */ }
    this.controller?.abort()
    this.controller = null
    this.clearStageTimer()
    this.clearReadTimer()
    if (this.reconnect !== null) this.clearTimer(this.reconnect)
    this.reconnect = null
    this.parser.reset()
    this.setState('closed')
  }

  private async run(controller: AbortController, generation: number): Promise<void> {
    const current = () => generation === this.generation && !this.stopped
    let failure: SliceFailure = 'metadata'
    let handle: PluginNetStreamHandle | null = null
    if (!current()) return
    this.parser.reset()
    try {
      const metadata = await this.deadline(() => this.resolveRoom(this.room, controller.signal), controller)
      if (!current()) return
      if (metadata.room !== this.room) throw new Error('Invalid room identity')
      this.deps.onRoomResolved?.(metadata)
      if (controller.signal.aborted) return

      failure = 'signature'
      if (this.stats.signatureRequests > 0) this.stats.resigns = satAdd(this.stats.resigns)
      this.stats.signatureRequests = satAdd(this.stats.signatureRequests)
      const signature = await this.deadline(() => this.requestSignal(metadata.presenterUid, controller.signal), controller)
      if (!current()) return
      if (!Number.isFinite(signature.expiresAt) || signature.expiresAt - this.now() <= SIGNATURE_MARGIN_MS) {
        failure = 'stale-signature'
        this.stats.staleSignatures = satAdd(this.stats.staleSignatures)
        throw new Error('Signature expires too soon')
      }
      this.stats.signatureTtlSeconds = signature.ttlSeconds

      failure = 'stream'
      if (!this.deps.net.openStream) throw new Error('宿主不支持流式网络读取')
      handle = await this.deadline(
        () => this.deps.net.openStream!({
          url: signature.url,
          method: 'GET',
          platform: HUYA_PLATFORM_ID,
          networkPurpose: 'api',
          timeoutMs: CONNECT_TIMEOUT_MS,
        }, controller.signal),
        controller,
      )
      if (!current() || controller.signal.aborted) {
        try { handle.close() } catch { /* Idempotent close. */ }
        handle = null
        return
      }
      if (!handle.ok) {
        failure = 'http'
        this.stats.httpErrors = satAdd(this.stats.httpErrors)
        this.stats.lastHttpStatus = handle.status
        try { handle.close() } catch { /* Idempotent close. */ }
        handle = null
        throw Object.assign(new Error(`HTTP ${this.stats.lastHttpStatus}`), { code: 'http-status', status: this.stats.lastHttpStatus })
      }
      this.activeStream = handle
      const openedAt = this.now()
      let lastActivityAt = openedAt
      this.stats.connectionAgeSeconds = 0
      this.stats.connections = satAdd(this.stats.connections)
      const baselinePackets = this.parser.diagnostics.packets

      for (;;) {
        if (!current() || controller.signal.aborted) break
        const remainingIdle = Math.max(1, IDLE_TIMEOUT_MS - Math.max(0, this.now() - lastActivityAt))
        const readTimeout = Math.min(READ_TIMEOUT_MS, remainingIdle)
        this.armReadTimer(readTimeout, controller)
        let chunk: Uint8Array | null
        try {
          chunk = await handle.readChunk()
        } finally {
          this.clearReadTimer()
        }
        if (!current() || controller.signal.aborted) break
        if (chunk === null) break
        lastActivityAt = this.now()
        if (chunk.byteLength + this.parser.diagnostics.bufferedBytes > MAX_BUFFERED_BYTES) {
          throw new Error('Chat stream buffer limit')
        }
        this.stats.bytes = satAdd(this.stats.bytes, chunk.byteLength)
        this.stats.chunks = satAdd(this.stats.chunks)
        this.feeding = { generation, presenterUid: metadata.presenterUid }
        try {
          this.parser.feed(chunk)
        } finally {
          this.feeding = null
        }
        if (!current() || this.parser.diagnostics.packets <= baselinePackets) continue
        this.stats.connectionAgeSeconds = Math.max(0, Math.floor((this.now() - openedAt) / 1000))
        if (this.now() >= signature.expiresAt) this.stats.connectedBeyondTtl = true
        if (this.now() - openedAt >= 30_000) this.attempts = 0
        if (this.stateValue !== 'connected') this.setState('connected')
      }
      failure = 'ended'
    } catch (error) {
      if (!current()) return
      const errCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
      if (errCode === 'http-status') {
        failure = 'http'
      } else if (controller.signal.aborted) {
        failure = 'timeout'
        this.stats.timeouts = satAdd(this.stats.timeouts)
      }
    } finally {
      this.clearReadTimer()
      if (handle) {
        if (this.activeStream === handle) this.activeStream = null
        try { handle.close() } catch { /* Idempotent close. */ }
      }
      controller.abort()
      if (current()) {
        this.clearStageTimer()
        this.controller = null
        this.parser.reset()
        this.stats.failures = satAdd(this.stats.failures)
        this.stats.lastFailure = failure
        this.stats.reconnects = satAdd(this.stats.reconnects)
        this.attempts = Math.min(this.attempts + 1, 6)
        this.setState('reconnecting', '虎牙聊天流暂时不可用，正在重新连接')
        if (current()) {
          this.reconnect = this.setTimer(() => {
            this.reconnect = null
            this.connect()
          }, Math.min(1000 * 2 ** (this.attempts - 1), 30_000))
        }
      }
    }
  }

  private async deadline<T>(start: () => Promise<T>, controller: AbortController): Promise<T> {
    const timer = this.setTimer(() => controller.abort(), CONNECT_TIMEOUT_MS)
    this.stageTimer = timer
    let abort = () => {}
    try {
      return await Promise.race([
        Promise.resolve().then(start),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(new Error('Chat connection cancelled'))
          controller.signal.addEventListener('abort', abort, { once: true })
          if (controller.signal.aborted) abort()
        }),
      ])
    } finally {
      controller.signal.removeEventListener('abort', abort)
      this.clearTimer(timer)
      if (this.stageTimer === timer) this.stageTimer = null
    }
  }

  private clearStageTimer(): void {
    if (this.stageTimer !== null) this.clearTimer(this.stageTimer)
    this.stageTimer = null
  }

  private armReadTimer(delay: number, controller: AbortController): void {
    this.clearReadTimer()
    this.readTimer = this.setTimer(() => {
      this.readTimer = null
      controller.abort()
    }, delay)
  }

  private clearReadTimer(): void {
    if (this.readTimer !== null) this.clearTimer(this.readTimer)
    this.readTimer = null
  }

  private push(data: Uint8Array): void {
    const feeding = this.feeding
    if (!feeding) return
    const { generation, presenterUid } = feeding
    if (generation !== this.generation || this.stopped || !this.controller || this.controller.signal.aborted) return
    const result = decodeHuyaPush(data, this.room, this.now(), {
      presenterUid,
      selfIdentity: this.deps.selfIdentity,
    })
    if (result.malformed) { this.stats.malformedPushes = satAdd(this.stats.malformedPushes); return }
    this.stats.unknownUris = satAdd(this.stats.unknownUris, result.unknownUris)
    for (const [uri, count] of Object.entries(result.unknownUriCounts)) {
      const key = Object.hasOwn(this.stats.unknownUriCounts, uri) || Object.keys(this.stats.unknownUriCounts).length < MAX_UNKNOWN_URIS
        ? uri
        : 'other'
      this.stats.unknownUriCounts[key] = satAdd(this.stats.unknownUriCounts[key] ?? 0, count)
    }
    for (const message of result.messages) {
      this.stats[message.system ? 'gifts' : 'chats'] = satAdd(this.stats[message.system ? 'gifts' : 'chats'])
      const meta = result.selfMeta.get(message)
      if (meta) this.deps.decodedMeta?.set(message, meta)
      this.events.onObservedMessage?.(message)
      if (this.stopped || generation !== this.generation) return
      this.events.onMessage(message)
    }
    for (const signal of result.signals) {
      if (this.stopped || generation !== this.generation) return
      this.stats.viewerSignals = satAdd(this.stats.viewerSignals)
      this.events.onSignal?.(signal)
    }
  }

  private setState(state: HuyaDanmakuState, detail?: string): void {
    this.stateValue = state
    this.events.onState(state, detail)
  }
}

// ---------------------------------------------------------------------------
// 3. OnTV Panel Poller (`revenueui.getOnTVPanel`)
// ---------------------------------------------------------------------------

export interface HuyaOnTvClientDeps extends HuyaTimerDeps {
  readonly readPanel: (room: HuyaDanmakuRoomIdentity, signal: AbortSignal) => Promise<Uint8Array>
}

export class HuyaOnTvClient {
  private identity: HuyaDanmakuRoomIdentity | null = null
  private connected = false
  private request: AbortController | null = null
  private timer: unknown = null
  private generation = 0
  private snapshot: HuyaOnTvSnapshot | null = null

  constructor(
    private readonly room: string,
    private readonly publish: (snapshot: HuyaOnTvSnapshot) => void,
    private readonly deps: HuyaOnTvClientDeps,
  ) {}

  setIdentity(identity: HuyaDanmakuRoomIdentity): void {
    if (identity.room !== this.room) return
    if (
      this.identity?.presenterUid === identity.presenterUid
      && this.identity.topSid === identity.topSid
      && this.identity.subSid === identity.subSid
    ) {
      return
    }
    this.cancel()
    this.identity = identity
    this.snapshot = null
    if (this.connected) this.refresh()
  }

  setConnected(connected: boolean): void {
    if (connected === this.connected) return
    this.connected = connected
    this.cancel()
    if (connected) {
      this.snapshot = null
      this.refresh()
    } else {
      this.emit('unavailable')
    }
  }

  close(): void {
    this.connected = false
    this.cancel()
    this.identity = null
    this.snapshot = null
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private cancel(): void {
    this.generation++
    this.request?.abort()
    this.request = null
    if (this.timer !== null) {
      (this.deps.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer)
    }
    this.timer = null
  }

  private emit(status: HuyaOnTvSnapshot['status']): void {
    this.snapshot = { room: `huya:${this.room}`, status, activity: null, observedAt: this.now() }
    this.publish(this.snapshot)
  }

  private refresh(): void {
    if (!this.identity || !this.connected || this.request) return
    const controller = new AbortController()
    const generation = this.generation
    const identity = this.identity
    this.request = controller
    if (!this.snapshot) this.emit('loading')
    if (!controller.signal.aborted) void this.poll(identity, controller, generation)
  }

  private async poll(identity: HuyaDanmakuRoomIdentity, controller: AbortController, generation: number): Promise<void> {
    const current = () => generation === this.generation && this.connected && !controller.signal.aborted
    try {
      const bytes = await this.deps.readPanel(identity, controller.signal)
      if (!current()) return
      const snapshot = decodeHuyaOnTvPanel(bytes, identity, this.now())
      const before = this.snapshot?.activity
      const after = snapshot.activity
      if (
        this.snapshot?.status === 'active'
        && snapshot.status === 'active'
        && before
        && after
        && before.id === after.id
        && before.endsAt === after.endsAt
        && after.serverNow <= before.serverNow
      ) {
        return
      }
      this.snapshot = snapshot
      this.publish(snapshot)
    } catch {
      if (current()) this.emit('unavailable')
    } finally {
      if (current()) {
        this.request = null
        this.timer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
          this.timer = null
          this.refresh()
        }, 15_000)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Dual-Path Room Coordinator (`HuyaRoomClient`)
// ---------------------------------------------------------------------------

export type HuyaSource = 'cdnws' | 'slice'

interface SourceClientLike {
  connect(): void
  close(): void
  readonly state: HuyaDanmakuState
  readonly diagnostics?: unknown
}

export interface HuyaRoomClientDeps extends HuyaWsClientDeps {
  readonly slice?: Partial<HuyaSliceClientDeps>
  readonly createSource?: (source: HuyaSource, events: HuyaDanmakuEvents) => SourceClientLike
  readonly onTv?: {
    readonly onSnapshot: (snapshot: HuyaOnTvSnapshot) => void
    readonly readPanel?: HuyaOnTvClientDeps['readPanel']
  }
  readonly currentAccountEpoch?: () => number
}

type SeenKind = 'chat' | 'gift' | 'signal'

interface SeenRecord {
  at: number
  mask: number
  kind: SeenKind
  deliveryToken: number
  firstEpoch: number | null
  idKey: string | null
  echoKey: string | null
}

interface SourceReceivedCounts {
  chats: number
  gifts: number
  signals: number
}

export class HuyaRoomClient {
  private readonly onTv: HuyaOnTvClient | null
  private readonly sources: Record<HuyaSource, SourceClientLike>
  private readonly decodedMeta: WeakMap<HuyaChatMessage, HuyaDecodeSelfMeta>
  private readonly currentAccountEpoch?: () => number
  private readonly states: Record<HuyaSource, HuyaDanmakuState> = { cdnws: 'idle', slice: 'idle' }
  private readonly received: Record<HuyaSource, SourceReceivedCounts> = {
    cdnws: { chats: 0, gifts: 0, signals: 0 },
    slice: { chats: 0, gifts: 0, signals: 0 },
  }
  private readonly seenRecords = new Set<SeenRecord>()
  private readonly seenById = new Map<string, SeenRecord>()
  private readonly seenByEcho = new Map<string, SeenRecord>()
  private readonly noIdSignals = new Map<string, { at: number; source: HuyaSource }>()
  private readonly now: () => number
  private deliverySeq = 0
  private active = false
  private generation = 0
  private stateValue: HuyaDanmakuState = 'idle'
  private chats = 0
  private gifts = 0
  private viewerSignals = 0
  private duplicates = 0
  private crossSourceDuplicates = 0
  private sameSourceRepeats = 0
  private unkeyedMessages = 0
  private signalsWithoutId = 0
  private signalValueDuplicates = 0
  private expired = 0
  private evicted = 0
  private giftWindow = Number.NEGATIVE_INFINITY
  private giftsInWindow = 0

  constructor(
    readonly room: string,
    private readonly events: HuyaDanmakuEvents,
    deps: HuyaRoomClientDeps,
  ) {
    this.now = deps.now ?? Date.now
    this.decodedMeta = deps.decodedMeta ?? new WeakMap<HuyaChatMessage, HuyaDecodeSelfMeta>()
    this.currentAccountEpoch = deps.currentAccountEpoch
    this.onTv = deps.onTv
      ? new HuyaOnTvClient(room, deps.onTv.onSnapshot, {
          now: deps.now,
          setTimer: deps.setTimer,
          clearTimer: deps.clearTimer,
          readPanel: deps.onTv.readPanel ?? ((r, sig) => readHuyaOnTvPanel(deps.net, r, sig)),
        })
      : null

    const create = (source: HuyaSource): SourceClientLike => {
      const callbacks: HuyaDanmakuEvents = {
        onMessage: () => {},
        onObservedMessage: message => { if (this.active) this.handleMessage(source, message) },
        onSignal: signal => { if (this.active) this.handleSignal(source, signal) },
        onState: state => { if (this.active) { this.states[source] = state; this.publishState() } },
      }
      const sourceDeps: HuyaSliceClientDeps = source === 'slice' ? { ...deps, ...deps.slice } : deps
      const transportDeps: HuyaSliceClientDeps = {
        ...sourceDeps,
        decodedMeta: this.decodedMeta,
        onRoomResolved: metadata => {
          if (this.active) this.onTv?.setIdentity(metadata)
          sourceDeps.onRoomResolved?.(metadata)
        },
      }
      return deps.createSource?.(source, callbacks) ?? (
        source === 'cdnws'
          ? new HuyaWsDanmakuClient(room, callbacks, transportDeps)
          : new HuyaSliceDanmakuClient(room, callbacks, transportDeps)
      )
    }
    this.sources = { cdnws: create('cdnws'), slice: create('slice') }
  }

  get state(): HuyaDanmakuState {
    return this.stateValue
  }

  get diagnostics() {
    this.prune()
    const coverage = {
      windowMs: WINDOW_MS,
      capacity: MAX_SEEN,
      tracked: this.seenRecords.size,
      cdnwsOnlyChats: 0,
      sliceOnlyChats: 0,
      bothChats: 0,
      cdnwsOnlyGifts: 0,
      sliceOnlyGifts: 0,
      bothGifts: 0,
      cdnwsOnlySignals: 0,
      sliceOnlySignals: 0,
      bothSignals: 0,
      evicted: this.evicted,
      expired: this.expired,
    }
    for (const row of this.seenRecords) {
      const suffix = row.kind === 'chat' ? 'Chats' : row.kind === 'gift' ? 'Gifts' : 'Signals'
      const prefix = row.mask === 3 ? 'both' : row.mask === 1 ? 'cdnwsOnly' : 'sliceOnly'
      const key = (prefix + suffix) as 'bothChats'
      coverage[key]++
    }
    return {
      chats: this.chats,
      gifts: this.gifts,
      viewerSignals: this.viewerSignals,
      duplicates: this.duplicates,
      crossSourceDuplicates: this.crossSourceDuplicates,
      sameSourceRepeats: this.sameSourceRepeats,
      unkeyedMessages: this.unkeyedMessages,
      signalsWithoutId: this.signalsWithoutId,
      signalValueDuplicates: this.signalValueDuplicates,
      coverage,
      sources: {
        cdnws: { state: this.states.cdnws, ...this.received.cdnws, diagnostics: this.sources.cdnws.diagnostics ?? null },
        slice: { state: this.states.slice, ...this.received.slice, diagnostics: this.sources.slice.diagnostics ?? null },
      },
    }
  }

  connect(): void {
    if (this.active) return
    this.active = true
    const generation = ++this.generation
    this.states.cdnws = this.states.slice = 'connecting'
    this.publishState()
    for (const source of ['cdnws', 'slice'] as const) {
      if (!this.active || generation !== this.generation) break
      try {
        this.sources[source].connect()
      } catch {
        this.states[source] = 'reconnecting'
        this.publishState()
      }
    }
  }

  close(): void {
    if (!this.active && this.stateValue === 'closed') return
    this.active = false
    this.generation++
    this.onTv?.close()
    for (const source of ['cdnws', 'slice'] as const) {
      try { this.sources[source].close() } catch { /* Independent teardown. */ }
      this.states[source] = 'closed'
    }
    this.seenRecords.clear()
    this.seenById.clear()
    this.seenByEcho.clear()
    this.noIdSignals.clear()
    this.stateValue = 'closed'
    this.events.onState('closed')
  }

  private publishState(): void {
    const values = Object.values(this.states)
    const state: HuyaDanmakuState = values.includes('connected')
      ? 'connected'
      : values.includes('connecting')
        ? 'connecting'
        : 'reconnecting'
    if (state === this.stateValue) return
    this.stateValue = state
    this.events.onState(
      state,
      state === 'connected'
        ? undefined
        : state === 'connecting'
          ? '正在连接虎牙弹幕'
          : '虎牙弹幕暂时不可用，正在重新连接',
    )
    if (this.active && this.stateValue === state) {
      this.onTv?.setConnected(state === 'connected')
    }
  }

  private removeSeenRecord(record: SeenRecord): void {
    this.seenRecords.delete(record)
    if (record.idKey !== null && this.seenById.get(record.idKey) === record) this.seenById.delete(record.idKey)
    if (record.echoKey !== null && this.seenByEcho.get(record.echoKey) === record) this.seenByEcho.delete(record.echoKey)
  }

  private allocateSeenRecord(
    source: HuyaSource,
    kind: SeenKind,
    idKey: string | null,
    echoKey: string | null,
    firstEpoch: number | null,
  ): SeenRecord {
    if (this.seenRecords.size >= MAX_SEEN) {
      const oldest = this.seenRecords.values().next().value
      if (oldest) {
        this.removeSeenRecord(oldest)
        this.evicted = satAdd(this.evicted)
      }
    }
    const mask = source === 'cdnws' ? 1 : 2
    const record: SeenRecord = {
      at: this.now(),
      mask,
      kind,
      deliveryToken: kind === 'chat' ? ++this.deliverySeq : 0,
      firstEpoch,
      idKey,
      echoKey,
    }
    this.seenRecords.add(record)
    if (idKey !== null) this.seenById.set(idKey, record)
    if (echoKey !== null) this.seenByEcho.set(echoKey, record)
    return record
  }

  private handleMessage(source: HuyaSource, message: HuyaChatMessage): void {
    if (message.platform !== 'huya') return
    const generation = this.generation
    const kind: SeenKind = message.system ? 'gift' : 'chat'
    const countKey = kind === 'gift' ? 'gifts' : 'chats'
    this.received[source][countKey] = satAdd(this.received[source][countKey])

    const decoded = this.decodedMeta.get(message)
    if (decoded) this.decodedMeta.delete(message)

    const id = /^huya:[^:]+:(\d+):([1-9]\d{0,18})$/.exec(message.id)
    const idKey = id ? `id:${id[1]}:${id[2]}` : null
    const currentEpoch = this.currentAccountEpoch ? this.currentAccountEpoch() : null
    let rawEchoKey = kind === 'chat' && decoded?.echoKey ? decoded.echoKey : null
    let decodedEpoch = kind === 'chat' && decoded ? decoded.accountEpoch : null
    if (rawEchoKey !== null && currentEpoch !== null && decodedEpoch !== currentEpoch) {
      rawEchoKey = null
      decodedEpoch = null
    }
    const echoKey = rawEchoKey !== null ? `echo:${rawEchoKey}` : null

    let liveMeta: HuyaLiveMessageMeta | undefined

    if (idKey !== null || echoKey !== null) {
      this.prune()
      const byId = idKey !== null ? this.seenById.get(idKey) : undefined
      const byEcho = echoKey !== null ? this.seenByEcho.get(echoKey) : undefined
      const isConflict = Boolean(
        (byId && byEcho && byId !== byEcho)
        || (byId && echoKey !== null && byId.echoKey !== null && byId.echoKey !== echoKey)
        || (byEcho && idKey !== null && byEcho.idKey !== null && byEcho.idKey !== idKey),
      )

      if (isConflict) {
        liveMeta = undefined
      } else if (byId || byEcho) {
        const hit = (byId ?? byEcho)!
        const mask = source === 'cdnws' ? 1 : 2
        this.duplicates = satAdd(this.duplicates)
        if (hit.mask & mask) this.sameSourceRepeats = satAdd(this.sameSourceRepeats)
        else this.crossSourceDuplicates = satAdd(this.crossSourceDuplicates)
        hit.mask |= mask
        if (idKey !== null && hit.idKey === null) {
          hit.idKey = idKey
          this.seenById.set(idKey, hit)
        }
        if (echoKey !== null && rawEchoKey !== null && hit.echoKey === null) {
          hit.echoKey = echoKey
          this.seenByEcho.set(echoKey, hit)
          if (
            hit.deliveryToken > 0
            && hit.firstEpoch !== null
            && decodedEpoch !== null
            && decodedEpoch === hit.firstEpoch
            && (currentEpoch === null || currentEpoch === hit.firstEpoch)
          ) {
            this.events.onMessageMeta?.({
              room: this.room,
              deliveryToken: hit.deliveryToken,
              accountEpoch: hit.firstEpoch,
              echoKey: rawEchoKey,
            })
          }
        }
        return
      } else {
        const firstEpoch = kind === 'chat' ? (currentEpoch ?? decodedEpoch) : null
        const created = this.allocateSeenRecord(source, kind, idKey, echoKey, firstEpoch)
        if (kind === 'chat' && created.deliveryToken > 0 && created.firstEpoch !== null) {
          liveMeta = {
            deliveryToken: created.deliveryToken,
            accountEpoch: created.firstEpoch,
            ...(rawEchoKey !== null ? { echoKey: rawEchoKey } : {}),
          }
        }
      }
    } else {
      this.unkeyedMessages = satAdd(this.unkeyedMessages)
    }

    this.events.onObservedMessage?.(message)
    if (!this.active || generation !== this.generation) return
    if (kind === 'gift') {
      const now = this.now()
      if (now < this.giftWindow || now - this.giftWindow >= 1000) {
        this.giftWindow = now
        this.giftsInWindow = 0
      }
      if (this.giftsInWindow >= MAX_GIFTS_PER_SECOND) return
      this.giftsInWindow++
      this.gifts = satAdd(this.gifts)
    } else {
      this.chats = satAdd(this.chats)
    }
    this.events.onMessage(message, liveMeta)
  }

  private handleSignal(source: HuyaSource, signal: HuyaViewerSignal): void {
    if (signal.platform !== 'huya' || signal.kind !== 'viewers') return
    this.received[source].signals = satAdd(this.received[source].signals)
    if (signal.messageId && /^[1-9]\d{0,18}$/.test(signal.messageId)) {
      if (!this.acceptSignal(source, `id:8006:${signal.messageId}`)) return
    } else {
      this.signalsWithoutId = satAdd(this.signalsWithoutId)
      const now = this.now()
      const key = String(signal.count)
      const previous = this.noIdSignals.get(key)
      if (previous && previous.source !== source && now >= previous.at && now - previous.at <= 1000) {
        this.signalValueDuplicates = satAdd(this.signalValueDuplicates)
        return
      }
      if (this.noIdSignals.size >= 64) this.noIdSignals.delete(this.noIdSignals.keys().next().value!)
      this.noIdSignals.set(key, { at: now, source })
    }
    this.viewerSignals = satAdd(this.viewerSignals)
    this.events.onSignal?.(signal)
  }

  private acceptSignal(source: HuyaSource, key: string): boolean {
    this.prune()
    const mask = source === 'cdnws' ? 1 : 2
    const row = this.seenById.get(key)
    if (row) {
      this.duplicates = satAdd(this.duplicates)
      if (row.mask & mask) this.sameSourceRepeats = satAdd(this.sameSourceRepeats)
      else this.crossSourceDuplicates = satAdd(this.crossSourceDuplicates)
      row.mask |= mask
      return false
    }
    this.allocateSeenRecord(source, 'signal', key, null, null)
    return true
  }

  private prune(): void {
    const now = this.now()
    for (const row of this.seenRecords) {
      if (now >= row.at && now - row.at < WINDOW_MS) break
      this.removeSeenRecord(row)
      this.expired = satAdd(this.expired)
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Plugin Session Manager (`provider.danmaku`)
// ---------------------------------------------------------------------------

export class HuyaDanmakuSessionManager {
  private readonly sessions = new Map<string, HuyaRoomClient>()

  constructor(
    private readonly net: PluginBackendContext['net'],
    private readonly identityHooks: {
      readonly selfIdentity?: () => HuyaVerifiedIdentity | null
      readonly currentAccountEpoch?: () => number
    } = {},
  ) {}

  get activeSessionCount(): number {
    return this.sessions.size
  }

  openSession(req: PluginDanmakuSessionRequest, emit: PluginDanmakuSessionEmitter): void {
    const existing = this.sessions.get(req.sessionId)
    if (existing) {
      this.sessions.delete(req.sessionId)
      existing.close()
    }
    const bareRoom = req.room.startsWith('huya:') ? req.room.slice('huya:'.length) : req.room
    const client = new HuyaRoomClient(
      bareRoom,
      {
        onMessage: (message, meta) => {
          emit.message(
            message as unknown as Record<string, unknown>,
            meta as unknown as Record<string, unknown> | undefined,
          )
        },
        onMessageMeta: (meta) => {
          emit.messageMeta?.(meta as unknown as Record<string, unknown>)
        },
        onObservedMessage: (message) => {
          emit.observedMessage(message as unknown as Record<string, unknown>)
        },
        onSignal: (signal) => {
          emit.signal(signal as unknown as Record<string, unknown>)
        },
        onState: (state, detail) => {
          emit.state(state, detail)
        },
      },
      {
        net: this.net,
        selfIdentity: this.identityHooks.selfIdentity,
        currentAccountEpoch: this.identityHooks.currentAccountEpoch,
        onTv: {
          onSnapshot: (snapshot) => {
            emit.extra?.('huya-on-tv', snapshot)
          },
        },
      },
    )
    this.sessions.set(req.sessionId, client)
    client.connect()
  }

  closeSession(sessionId: string): void {
    const client = this.sessions.get(sessionId)
    if (!client) return
    this.sessions.delete(sessionId)
    client.close()
  }

  querySession(sessionId: string, kind: string): unknown {
    const client = this.sessions.get(sessionId)
    if (!client) return null
    if (kind === 'diagnostics') return client.diagnostics
    return null
  }

  closeAll(): void {
    const all = [...this.sessions.values()]
    this.sessions.clear()
    for (const client of all) {
      try { client.close() } catch { /* Best-effort teardown. */ }
    }
  }
}
