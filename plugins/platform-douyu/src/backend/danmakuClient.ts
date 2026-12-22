/**
 * Douyu anonymous STT WebSocket danmaku client over `ctx.net.openSocket`.
 *
 * Full behavioral parity with core `DouyuDanmakuClient`:
 * - Handshake: `loginreq` -> `joingroup` (`gid=-9999`) -> periodic `mrkl` keepalive (40s)
 * - Watchdogs: connect (15s), login (15s), inbound silence (90s)
 * - Exponential reconnect backoff (1s .. 30s), reset after 30s stable traffic
 * - Parses `chatmsg`, `dgb` gifts (12/s rate cap), and `rss`/`oni`/`ranklist` room signals
 * - Strict, idempotent teardown on `closeSession` / `deactivate` (including mid-open cancellation)
 */

import type {
  PluginDanmakuSessionEmitter,
  PluginDanmakuSessionRequest,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import { DOUYU_DANMAKU_ENDPOINT, DOUYU_PLATFORM_ID, validDouyuRoom } from './constants'
import {
  decodeFrames,
  encodeFrame,
  JOIN_GROUP_REQUEST,
  KEEPALIVE_REQUEST,
  LOGIN_REQUEST,
  parseDouyuRoomSignal,
  parseStt,
  toChatMessage,
  toGiftMessage,
} from './danmakuProtocol'

export const KEEPALIVE_INTERVAL_MS = 40_000
export const CONNECT_TIMEOUT_MS = 15_000
export const LOGIN_TIMEOUT_MS = 15_000
export const INBOUND_TIMEOUT_MS = 90_000
export const STABLE_CONNECTION_MS = 30_000
export const RECONNECT_BASE_MS = 1_000
export const RECONNECT_MAX_MS = 30_000
export const MAX_GIFT_MESSAGES_PER_SECOND = 12

export type DouyuDanmakuState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed'

export interface DouyuDanmakuClientDeps {
  readonly openSocket: (input: PluginNetSocketRequest) => Promise<PluginNetSocketHandle>
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

function normalizeRoomId(raw: string): string {
  const trimmed = raw.trim()
  const bare = trimmed.startsWith('douyu:') ? trimmed.slice(6) : trimmed
  return validDouyuRoom(bare) ?? bare
}

function toBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  return null
}

export class DouyuPluginDanmakuClient {
  private socket: PluginNetSocketHandle | null = null
  private unsubs: Array<() => void> = []
  private connectGen = 0
  private buffer: Buffer = Buffer.alloc(0)
  private keepalive: unknown = null
  private reconnect: unknown = null
  private watchdog: unknown = null
  private watchdogRevision = 0
  private openedAt: number | null = null
  private attempts = 0
  private stateValue: DouyuDanmakuState = 'idle'
  private closedByUser = false
  private giftWindowStart = Number.NEGATIVE_INFINITY
  private giftsInWindow = 0
  private receivedCount = 0
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(
    readonly room: string,
    private readonly emit: PluginDanmakuSessionEmitter,
    private readonly deps: DouyuDanmakuClientDeps,
  ) {
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get state(): DouyuDanmakuState {
    return this.stateValue
  }

  get stats(): { readonly room: string; readonly state: DouyuDanmakuState; readonly receivedCount: number } {
    return { room: this.room, state: this.stateValue, receivedCount: this.receivedCount }
  }

  connect(): void {
    if (this.socket || this.closedByUser) return
    if (this.reconnect !== null) {
      this.clearTimer(this.reconnect)
      this.reconnect = null
    }
    const gen = ++this.connectGen
    this.setState('connecting')
    if (this.closedByUser || gen !== this.connectGen) return

    this.armWatchdog(gen, CONNECT_TIMEOUT_MS, '弹幕连接超时，正在重新连接')

    void this.deps.openSocket({
      url: DOUYU_DANMAKU_ENDPOINT,
      platform: DOUYU_PLATFORM_ID,
    }).then(
      (handle) => {
        if (this.closedByUser || gen !== this.connectGen) {
          try { handle.close(1000, 'cancelled') } catch { /* Best-effort close. */ }
          return
        }
        this.attachSocket(handle, gen)
      },
      (error) => {
        if (this.closedByUser || gen !== this.connectGen) return
        this.scheduleReconnect(error instanceof Error ? error.message : String(error))
      },
    )
  }

  close(): void {
    if (this.closedByUser && !this.socket && this.stateValue === 'closed') return
    this.closedByUser = true
    this.connectGen += 1
    this.teardown()
    this.setState('closed')
  }

  private attachSocket(handle: PluginNetSocketHandle, gen: number): void {
    this.socket = handle
    const isCurrent = (): boolean => !this.closedByUser && this.connectGen === gen && this.socket === handle

    const offOpen = handle.onOpen(() => {
      if (!isCurrent()) return
      this.openedAt = this.now()
      this.armWatchdog(gen, LOGIN_TIMEOUT_MS, '弹幕登录未收到有效回应，正在重新连接')
      if (!this.send(LOGIN_REQUEST(this.room), gen) || !isCurrent()) return
      if (!this.send(JOIN_GROUP_REQUEST(this.room), gen) || !isCurrent()) return
      this.startKeepalive(gen)
    })

    const offMsg = handle.onMessage((data) => {
      if (!isCurrent()) return
      this.ingest(data, gen)
    })

    const offErr = handle.onError((message) => {
      if (!isCurrent()) return
      this.scheduleReconnect(message || '弹幕连接出错')
    })

    const offClose = handle.onClose((event) => {
      if (!isCurrent()) return
      this.scheduleReconnect(event?.reason || '弹幕连接已断开')
    })

    this.unsubs = [offOpen, offMsg, offErr, offClose]
  }

  private ingest(data: unknown, gen: number): void {
    if (this.closedByUser || this.connectGen !== gen || !this.socket || this.openedAt === null) return
    const chunk = toBuffer(data)
    if (!chunk) return
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const { payloads, rest, invalid } = decodeFrames(this.buffer)
    this.buffer = rest
    if (invalid) {
      this.scheduleReconnect('斗鱼弹幕数据帧异常，正在重新连接')
      return
    }
    for (const payload of payloads) {
      if (this.closedByUser || this.connectGen !== gen) return
      const parsed = parseStt(payload)
      if (parsed.type === 'error') {
        this.scheduleReconnect('斗鱼结束了弹幕连接，正在重新连接')
        return
      }
      if (['rid', 'roomid'].some(key => parsed[key] !== undefined && parsed[key] !== this.room)) continue
      const now = this.now()
      if (['loginres', 'mrkl', 'keeplive'].includes(parsed.type ?? '')) {
        if (['code', 'error'].some(key => parsed[key] !== undefined && parsed[key] !== '0')) {
          this.scheduleReconnect('斗鱼未接受弹幕连接，正在重新连接')
          return
        }
        this.acceptInbound(gen, now)
        continue
      }

      const chat = toChatMessage(parsed, this.room, now)
      if (chat) {
        this.acceptInbound(gen, now)
        if (this.closedByUser || this.connectGen !== gen) return
        this.receivedCount += 1
        const chatRecord = chat as unknown as Record<string, unknown>
        this.emit.observedMessage(chatRecord)
        this.emit.message(chatRecord)
        continue
      }

      const signal = parseDouyuRoomSignal(parsed, this.room, now)
      if (signal) {
        this.acceptInbound(gen, now)
        if (!this.closedByUser && this.connectGen === gen) {
          this.emit.signal(signal as unknown as Record<string, unknown>)
        }
        continue
      }

      const gift = toGiftMessage(parsed, this.room, now)
      if (!gift) continue
      this.acceptInbound(gen, now)
      if (this.closedByUser || this.connectGen !== gen) return
      this.receivedCount += 1
      const giftRecord = gift as unknown as Record<string, unknown>
      this.emit.observedMessage(giftRecord)
      if (now < this.giftWindowStart || now - this.giftWindowStart >= 1_000) {
        this.giftWindowStart = now
        this.giftsInWindow = 0
      }
      if (this.giftsInWindow >= MAX_GIFT_MESSAGES_PER_SECOND) continue
      this.giftsInWindow += 1
      this.emit.message(giftRecord)
    }
  }

  private send(payload: string, gen: number): boolean {
    const socket = this.socket
    if (!socket || this.closedByUser || this.connectGen !== gen) return false
    try {
      socket.send(encodeFrame(payload))
      return true
    } catch {
      if (this.connectGen === gen) {
        this.scheduleReconnect('弹幕连接写入失败，正在重新连接')
      }
      return false
    }
  }

  private startKeepalive(gen: number): void {
    this.stopKeepalive()
    this.keepalive = this.setTimer(() => {
      if (this.closedByUser || this.connectGen !== gen || !this.socket) return
      if (!this.send(KEEPALIVE_REQUEST(Math.floor(this.now() / 1000)), gen)) return
      if (this.socket && this.connectGen === gen && !this.closedByUser) {
        this.startKeepalive(gen)
      }
    }, KEEPALIVE_INTERVAL_MS)
  }

  private acceptInbound(gen: number, now: number): void {
    if (this.closedByUser || this.connectGen !== gen) return
    if (this.openedAt !== null && now - this.openedAt >= STABLE_CONNECTION_MS) {
      this.attempts = 0
    }
    this.armWatchdog(gen, INBOUND_TIMEOUT_MS, '弹幕连接长时间未收到回应，正在重新连接')
    if (this.stateValue !== 'connected') {
      this.setState('connected')
    }
  }

  private armWatchdog(gen: number, delay: number, detail: string): void {
    this.stopWatchdog()
    const revision = this.watchdogRevision
    this.watchdog = this.setTimer(() => {
      if (revision !== this.watchdogRevision || this.closedByUser || this.connectGen !== gen) return
      this.watchdog = null
      this.scheduleReconnect(detail)
    }, delay)
  }

  private stopWatchdog(): void {
    this.watchdogRevision += 1
    if (this.watchdog !== null) {
      this.clearTimer(this.watchdog)
      this.watchdog = null
    }
  }

  private stopKeepalive(): void {
    if (this.keepalive !== null) {
      this.clearTimer(this.keepalive)
      this.keepalive = null
    }
  }

  private scheduleReconnect(detail: string): void {
    if (this.closedByUser) return
    this.connectGen += 1
    this.teardown()
    this.attempts = Math.min(this.attempts + 1, 6)
    const delay = Math.min(RECONNECT_BASE_MS * (2 ** (this.attempts - 1)), RECONNECT_MAX_MS)
    this.setState('reconnecting', detail)
    if (this.closedByUser) return
    this.reconnect = this.setTimer(() => {
      this.reconnect = null
      if (this.closedByUser) return
      this.connect()
    }, delay)
  }

  private teardown(): void {
    this.stopKeepalive()
    this.stopWatchdog()
    if (this.reconnect !== null) {
      this.clearTimer(this.reconnect)
      this.reconnect = null
    }
    for (const off of this.unsubs.splice(0)) {
      try { off() } catch { /* Best-effort listener detach. */ }
    }
    const socket = this.socket
    this.socket = null
    this.openedAt = null
    this.buffer = Buffer.alloc(0)
    this.giftWindowStart = Number.NEGATIVE_INFINITY
    this.giftsInWindow = 0
    if (socket) {
      try { socket.close(1000, 'closed') } catch { /* Already closed. */ }
    }
  }

  private setState(state: DouyuDanmakuState, detail?: string): void {
    this.stateValue = state
    this.emit.state(state, detail)
  }
}

export class DouyuDanmakuSessionManager {
  private readonly sessions = new Map<string, DouyuPluginDanmakuClient>()

  constructor(private readonly deps: DouyuDanmakuClientDeps) {}

  openSession(req: PluginDanmakuSessionRequest, emit: PluginDanmakuSessionEmitter): void {
    const existing = this.sessions.get(req.sessionId)
    if (existing) {
      this.sessions.delete(req.sessionId)
      existing.close()
    }
    const room = normalizeRoomId(req.room)
    const client = new DouyuPluginDanmakuClient(room, emit, this.deps)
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
    if (kind === 'stats') return client.stats
    return null
  }

  activeSessionCount(): number {
    return this.sessions.size
  }

  closeAll(): void {
    const all = [...this.sessions.values()]
    this.sessions.clear()
    for (const client of all) {
      try { client.close() } catch { /* Teardown is idempotent. */ }
    }
  }
}
