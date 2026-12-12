/**
 * Standalone HTTP + WebSocket signaling server for Fy1Sync peer synchronization.
 *
 * Strictly in-memory, zero access logs, no client IP persistence, perMessageDeflate off,
 * bounded payload size, protocol version negotiation, and room lifecycle sweeping.
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import {
  MAX_WS_MESSAGE_BYTES,
  SYNC_CLOSE_PROTOCOL_UNSUPPORTED,
  SYNC_MAX_PROTOCOL_VERSION,
  SYNC_MIN_PROTOCOL_VERSION,
  SYNC_PROTOCOL_VERSION,
  SYNC_WS_PATH,
  parseClientMessage,
  type ServerToClientMessage,
} from './protocol'
import { RoomManager, type RoomManagerOptions, type RoomStateView } from './roomManager'

const MAX_SESSION_VIOLATIONS = 8
const MAX_IP_VIOLATIONS_PER_SECOND = 16
const POLICY_CLOSE_TIMEOUT_MS = 1_000
const RATE_LIMIT_CLOSE_REASON = '发送过于频繁，连接已关闭'
const INVALID_MESSAGE_CLOSE_REASON = '收到过多无效消息，连接已关闭'

interface InboundRateBucket {
  messages: number
  violations: number
}

export interface SyncRelayServerOptions extends RoomManagerOptions {
  sweepIntervalMs?: number
  pingIntervalMs?: number
  maxMessagesPerSecond?: number
  maxMessagesPerIpPerSecond?: number
  maxConnections?: number
  maxConnectionsPerIp?: number
  helloTimeoutMs?: number
  maxSocketBufferedBytes?: number
  /** Only read X-Forwarded-For / X-Real-IP when explicitly deployed behind a trusted reverse proxy. */
  trustProxy?: boolean
}

interface ClientSession {
  socket: WebSocket
  rateKey: string
  connectedAt: number
  helloTimer: ReturnType<typeof setTimeout> | null
  helloDone: boolean
  roomCode: string | null
  memberId: string | null
  alive: boolean
  rateWindowSec: number
  rateWindowCount: number
  violations: number
  disconnected: boolean
}

export class SyncRelayServer {
  private readonly manager: RoomManager
  private readonly now: () => number
  private readonly sweepIntervalMs: number
  private readonly pingIntervalMs: number
  private readonly maxMessagesPerSecond: number
  private readonly maxMessagesPerIpPerSecond: number
  private readonly maxRateLimitBuckets: number
  private readonly maxConnections: number
  private readonly maxConnectionsPerIp: number
  private readonly helloTimeoutMs: number
  private readonly maxSocketBufferedBytes: number
  private readonly trustProxy: boolean
  private readonly salt = Math.random().toString(36).slice(2)

  private readonly httpServer: Server
  private readonly wss: WebSocketServer
  private readonly sessions = new Set<ClientSession>()
  private readonly connectionsByRateKey = new Map<string, number>()
  private readonly inboundByRateKey = new Map<string, InboundRateBucket>()
  private inboundWindowSec = 0
  private readonly roomSessions = new Map<string, Set<ClientSession>>()
  private readonly memberSockets = new Map<string, ClientSession>()
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private started = false

  constructor(options: SyncRelayServerOptions = {}) {
    this.now = options.now ?? Date.now
    this.manager = new RoomManager(options, result => this.applyRoomSweep(result))
    this.sweepIntervalMs = options.sweepIntervalMs ?? 5_000
    this.pingIntervalMs = options.pingIntervalMs ?? 25_000
    this.maxMessagesPerSecond = options.maxMessagesPerSecond ?? 30
    this.maxMessagesPerIpPerSecond = options.maxMessagesPerIpPerSecond ?? 120
    this.maxRateLimitBuckets = options.maxRateLimitBuckets ?? 10_000
    this.maxConnections = options.maxConnections ?? 8_000
    this.maxConnectionsPerIp = options.maxConnectionsPerIp ?? 16
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000
    this.maxSocketBufferedBytes = options.maxSocketBufferedBytes ?? 512 * 1024
    this.trustProxy = options.trustProxy ?? false

    this.httpServer = createServer((req, res) => this.handleHttp(req, res))
    this.httpServer.headersTimeout = 10_000
    this.httpServer.requestTimeout = 15_000
    this.httpServer.keepAliveTimeout = 5_000

    this.wss = new WebSocketServer({
      noServer: true,
      autoPong: false,
      allowSynchronousEvents: false,
      maxPayload: MAX_WS_MESSAGE_BYTES,
      maxFragments: 256,
      perMessageDeflate: false,
    })

    this.httpServer.on('upgrade', (req, socket, head) => {
      if (this.sessions.size >= this.maxConnections) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const pathname = this.parsePathname(req.url)
      if (pathname !== SYNC_WS_PATH) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const rateKey = this.hashRateKey(req)
      if ((this.connectionsByRateKey.get(rateKey) ?? 0) >= this.maxConnectionsPerIp) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      this.incrementIpCount(rateKey)
      let handedOff = false
      socket.once('close', () => {
        if (!handedOff) this.decrementIpCount(rateKey)
      })
      this.wss.handleUpgrade(req, socket, head, ws => {
        handedOff = true
        this.onConnection(ws, rateKey)
      })
    })
  }

  get address(): { host: string; port: number } | null {
    const info = this.httpServer.address()
    if (!info || typeof info === 'string') return null
    return { host: (info as AddressInfo).address, port: (info as AddressInfo).port }
  }

  start(host = '127.0.0.1', port = 5082): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      if (this.started) {
        const addr = this.address
        if (addr) { resolve(addr); return }
      }
      const onError = (error: Error) => {
        this.httpServer.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        this.httpServer.off('error', onError)
        this.started = true
        this.sweepTimer = setInterval(() => this.runSweep(), this.sweepIntervalMs)
        this.sweepTimer.unref?.()
        this.pingTimer = setInterval(() => this.runPing(), this.pingIntervalMs)
        this.pingTimer.unref?.()
        resolve(this.address!)
      }
      this.httpServer.once('error', onError)
      this.httpServer.once('listening', onListening)
      this.httpServer.listen(port, host)
    })
  }

  async dispose(): Promise<void> {
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
    for (const session of [...this.sessions]) {
      if (session.helloTimer) { clearTimeout(session.helloTimer); session.helloTimer = null }
      session.disconnected = true
      try { session.socket.terminate() } catch { /* ignore */ }
    }
    this.sessions.clear()
    this.connectionsByRateKey.clear()
    this.inboundByRateKey.clear()
    this.roomSessions.clear()
    this.memberSockets.clear()
    await new Promise<void>(resolve => this.wss.close(() => resolve()))
    if (this.started) {
      this.started = false
      await new Promise<void>(resolve => this.httpServer.close(() => resolve()))
    }
  }

  /** Exposed for deterministic unit tests. */
  sweepNow(): void {
    this.runSweep()
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const pathname = this.parsePathname(req.url)
    if (pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      const body = JSON.stringify({
        ok: true,
        protocolVersion: SYNC_PROTOCOL_VERSION,
        rooms: this.manager.roomCount,
        connections: this.sessions.size,
      })
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    res.writeHead(404, { 'Cache-Control': 'no-store' })
    res.end()
  }

  private parsePathname(rawUrl: string | undefined): string {
    if (!rawUrl || rawUrl.length > 2048) return ''
    try {
      return new URL(rawUrl, 'http://localhost').pathname
    } catch {
      return ''
    }
  }

  private resolveClientAddress(req: IncomingMessage): string {
    const remote = req.socket.remoteAddress || 'unknown'
    if (!this.trustProxy) return remote
    // Behind a single trusted reverse proxy, use the rightmost X-Forwarded-For entry added by the proxy
    // (ignoring spoofed client prefixes) or fall back to X-Real-IP.
    const xff = req.headers['x-forwarded-for']
    const xffRaw = Array.isArray(xff) ? xff.join(',') : xff
    if (typeof xffRaw === 'string' && xffRaw.trim()) {
      const parts = xffRaw.split(',').map(part => part.trim()).filter(Boolean)
      if (parts.length > 0) return parts[parts.length - 1]!
    }
    const realIp = req.headers['x-real-ip']
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim()
    return remote
  }

  private hashRateKey(req: IncomingMessage): string {
    // Hash ephemeral remote address with per-process random salt; never stored or logged in clear.
    const raw = this.resolveClientAddress(req)
    return createHash('sha256').update(this.salt).update(':').update(raw).digest('hex').slice(0, 16)
  }

  private incrementIpCount(rateKey: string): void {
    this.connectionsByRateKey.set(rateKey, (this.connectionsByRateKey.get(rateKey) ?? 0) + 1)
  }

  private decrementIpCount(rateKey: string): void {
    const next = (this.connectionsByRateKey.get(rateKey) ?? 0) - 1
    if (next <= 0) this.connectionsByRateKey.delete(rateKey)
    else this.connectionsByRateKey.set(rateKey, next)
  }

  private onConnection(socket: WebSocket, rateKey: string): void {
    const session: ClientSession = {
      socket,
      rateKey,
      connectedAt: this.now(),
      helloTimer: null,
      helloDone: false,
      roomCode: null,
      memberId: null,
      alive: true,
      rateWindowSec: 0,
      rateWindowCount: 0,
      violations: 0,
      disconnected: false,
    }
    this.sessions.add(session)

    if (this.helloTimeoutMs > 0) {
      session.helloTimer = setTimeout(() => {
        session.helloTimer = null
        this.expireUnauthenticatedSession(session)
      }, this.helloTimeoutMs)
      session.helloTimer.unref?.()
    }

    socket.on('ping', data => {
      if (!this.allowInbound(session)) return
      if (socket.bufferedAmount >= this.maxSocketBufferedBytes) {
        socket.terminate()
        return
      }
      socket.pong(data)
    })
    socket.on('pong', () => {
      if (this.allowInbound(session)) session.alive = true
    })
    socket.on('message', (data, isBinary) => {
      if (!this.allowInbound(session)) return
      if (isBinary) {
        this.rejectInvalidMessage(session, 'invalid-message', '消息格式无效')
        return
      }
      this.handleRawMessage(session, data)
    })
    socket.on('close', () => this.onDisconnect(session))
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!error.code?.startsWith('WS_ERR_')) return
      // The receiver already sent a protocol close (e.g. 1009) before emitting this error.
      const bucket = this.countInbound(session)
      if (bucket) bucket.violations++
      session.violations++
      this.closeInbound(session, INVALID_MESSAGE_CLOSE_REASON)
    })
  }

  private expireUnauthenticatedSession(session: ClientSession): void {
    if (session.helloDone || session.disconnected) return
    this.send(session.socket, { type: 'error', code: 'hello-required', message: '协议握手超时' })
    try { session.socket.close(1008, 'hello-timeout') } catch {
      try { session.socket.terminate() } catch { /* ignore */ }
    }
  }

  private countInbound(session: ClientSession): InboundRateBucket | undefined {
    const sec = Math.floor(this.now() / 1_000)
    if (session.rateWindowSec !== sec) {
      session.rateWindowSec = sec
      session.rateWindowCount = 0
    }
    session.rateWindowCount++
    if (this.inboundWindowSec !== sec) {
      this.inboundWindowSec = sec
      this.inboundByRateKey.clear()
    }
    let bucket = this.inboundByRateKey.get(session.rateKey)
    if (!bucket) {
      if (this.inboundByRateKey.size >= this.maxRateLimitBuckets) return
      bucket = { messages: 0, violations: 0 }
      this.inboundByRateKey.set(session.rateKey, bucket)
    }
    bucket.messages++
    return bucket
  }

  private allowInbound(session: ClientSession): boolean {
    if (session.socket.readyState !== WebSocket.OPEN) return false
    const bucket = this.countInbound(session)
    if (!bucket || session.rateWindowCount > this.maxMessagesPerSecond
      || bucket.messages > this.maxMessagesPerIpPerSecond) {
      this.closeInbound(session, RATE_LIMIT_CLOSE_REASON)
      return false
    }
    if (bucket.violations >= MAX_IP_VIOLATIONS_PER_SECOND) {
      this.closeInbound(session, INVALID_MESSAGE_CLOSE_REASON)
      return false
    }
    return true
  }

  private rejectInvalidMessage(session: ClientSession, code: 'invalid-message' | 'hello-required', message: string): void {
    const bucket = this.inboundByRateKey.get(session.rateKey)!
    bucket.violations++
    session.violations++
    if (session.violations >= MAX_SESSION_VIOLATIONS || bucket.violations >= MAX_IP_VIOLATIONS_PER_SECOND) {
      this.closeInbound(session, INVALID_MESSAGE_CLOSE_REASON)
      return
    }
    this.send(session.socket, { type: 'error', code, message })
  }

  private closeInbound(session: ClientSession, reason: string): void {
    const { socket } = session
    if (socket.readyState === WebSocket.CLOSED || socket.isPaused) return
    // Stop new reads immediately and give the close frame a short time to flush.
    socket.pause()
    socket.close(1008, reason)
    const timer = setTimeout(() => socket.terminate(), POLICY_CLOSE_TIMEOUT_MS)
    timer.unref?.()
    socket.once('close', () => clearTimeout(timer))
  }

  private handleRawMessage(session: ClientSession, data: RawData): void {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(data.toString('utf8'))
    } catch {
      this.rejectInvalidMessage(session, 'invalid-message', '消息 JSON 解析失败')
      return
    }

    const msg = parseClientMessage(parsedJson)
    if (!msg) {
      this.rejectInvalidMessage(session, 'invalid-message', '消息字段不合法')
      return
    }

    if (!session.helloDone) {
      if (msg.type !== 'hello') {
        this.rejectInvalidMessage(session, 'hello-required', '请先完成协议握手')
        return
      }
      if (msg.protocolVersion < SYNC_MIN_PROTOCOL_VERSION || msg.protocolVersion > SYNC_MAX_PROTOCOL_VERSION) {
        this.send(session.socket, {
          type: 'error',
          code: 'protocol-unsupported',
          message: '好友同步协议已升级，请更新 Fy1Sync 后再试',
          minVersion: SYNC_MIN_PROTOCOL_VERSION,
          maxVersion: SYNC_MAX_PROTOCOL_VERSION,
        })
        session.socket.close(SYNC_CLOSE_PROTOCOL_UNSUPPORTED, 'protocol-unsupported')
        return
      }
      session.helloDone = true
      if (session.helloTimer) { clearTimeout(session.helloTimer); session.helloTimer = null }
      this.send(session.socket, {
        type: 'welcome',
        protocolVersion: SYNC_PROTOCOL_VERSION,
        serverNowMs: this.now(),
        audioFingerprint: true,
      })
      return
    }

    switch (msg.type) {
      case 'hello':
        this.send(session.socket, {
          type: 'welcome',
          protocolVersion: SYNC_PROTOCOL_VERSION,
          serverNowMs: this.now(),
          audioFingerprint: true,
        })
        return
      case 'clock_ping':
        this.send(session.socket, { type: 'clock_pong', seq: msg.seq, serverNowMs: this.now() })
        return
      case 'create_room': {
        const result = this.manager.createRoom(msg.nickname, session.rateKey)
        if (!result.ok) {
          this.send(session.socket, { type: 'error', code: result.code, message: result.message })
          return
        }
        this.detachFromCurrentRoom(session, true)
        const { roomCode, memberId, reconnectToken, state } = result.value
        this.attachToRoom(session, roomCode, memberId)
        this.send(session.socket, {
          type: 'room_joined',
          roomCode,
          memberId,
          reconnectToken,
          hostId: state.hostId,
          roomRevision: state.roomRevision,
          members: state.members,
        })
        return
      }
      case 'join_room': {
        const sameMemberReconnect = Boolean(
          session.roomCode === msg.roomCode
          && session.memberId
          && msg.reconnectToken
          && this.manager.matchesMemberToken(session.roomCode, session.memberId, msg.reconnectToken),
        )
        const switchingRoom = Boolean(session.roomCode && session.roomCode !== msg.roomCode)
        // Rejoining the same room with a new identity (no matching reconnectToken) must free the old slot first.
        if (session.roomCode === msg.roomCode && !sameMemberReconnect) {
          this.detachFromCurrentRoom(session, true)
        }
        const result = this.manager.joinRoom(msg.roomCode, msg.nickname, msg.reconnectToken, session.rateKey)
        if (!result.ok) {
          this.send(session.socket, { type: 'error', code: result.code, message: result.message })
          return
        }
        if (switchingRoom) {
          this.detachFromCurrentRoom(session, true)
        }
        const { roomCode, memberId, reconnectToken, state } = result.value
        const prev = this.memberSockets.get(this.memberKey(roomCode, memberId))
        if (prev && prev !== session) {
          this.removeSessionFromRoomIndex(prev)
          prev.roomCode = null
          prev.memberId = null
          try { prev.socket.close(1000, 'replaced') } catch { /* ignore */ }
        }
        this.attachToRoom(session, roomCode, memberId)
        this.send(session.socket, {
          type: 'room_joined',
          roomCode,
          memberId,
          reconnectToken,
          hostId: state.hostId,
          roomRevision: state.roomRevision,
          members: state.members,
        })
        this.broadcastRoomState(state, memberId)
        return
      }
      case 'leave_room':
        this.detachFromCurrentRoom(session, true)
        return
      case 'anchor_update': {
        if (!session.roomCode || !session.memberId) {
          this.send(session.socket, { type: 'error', code: 'not-in-room', message: '当前未加入房间' })
          return
        }
        const updated = this.manager.updateAnchor(session.roomCode, session.memberId, msg.anchor)
        if (!updated) {
          this.detachFromCurrentRoom(session, false)
          this.send(session.socket, { type: 'error', code: 'not-in-room', message: '当前未加入房间' })
          return
        }
        // Incremental single-member patch to peers only (excludes sender; O(N) instead of O(N^2) bytes).
        this.broadcastToRoom(session.roomCode, {
          type: 'anchor_patch',
          roomCode: session.roomCode,
          memberId: session.memberId,
          roomRevision: updated.roomRevision,
          anchor: msg.anchor,
        }, session.memberId)
        return
      }
      case 'set_host': {
        if (!session.roomCode || !session.memberId) {
          this.send(session.socket, { type: 'error', code: 'not-in-room', message: '当前未加入房间' })
          return
        }
        const result = this.manager.setHost(session.roomCode, session.memberId, msg.memberId)
        if (!result.ok) {
          this.send(session.socket, { type: 'error', code: result.code, message: result.message })
          return
        }
        this.broadcastRoomState(result.value)
        return
      }
      case 'request_fingerprint': {
        if (!session.roomCode || !session.memberId) {
          this.send(session.socket, { type: 'error', code: 'not-in-room', message: '当前未加入房间' })
          return
        }
        const target = this.memberSockets.get(this.memberKey(session.roomCode, msg.targetMemberId))
        if (!target || target.socket.readyState !== WebSocket.OPEN) {
          this.send(session.socket, {
            type: 'fingerprint_response',
            roomCode: session.roomCode,
            requestId: msg.requestId,
            fromMemberId: msg.targetMemberId,
            ok: false,
            reason: 'target-offline',
          })
          return
        }
        this.send(target.socket, {
          type: 'fingerprint_request',
          roomCode: session.roomCode,
          requestId: msg.requestId,
          fromMemberId: session.memberId,
          maxSeconds: msg.maxSeconds ?? 60,
          ...(msg.method === 'audio' ? { method: 'audio' } : {}),
        })
        return
      }
      case 'fingerprint_response': {
        if (!session.roomCode || !session.memberId) return
        const recipient = this.memberSockets.get(this.memberKey(session.roomCode, msg.toMemberId))
        if (!recipient || recipient.socket.readyState !== WebSocket.OPEN) return
        // Enforce strict send backpressure before forwarding large fingerprint payloads.
        this.send(recipient.socket, {
          type: 'fingerprint_response',
          roomCode: session.roomCode,
          requestId: msg.requestId,
          fromMemberId: session.memberId,
          ok: msg.ok,
          ...(msg.mediaTimelineEpoch ? { mediaTimelineEpoch: msg.mediaTimelineEpoch } : {}),
          ...(msg.encoding ? { encoding: msg.encoding } : {}),
          ...(msg.payloadBase64 ? { payloadBase64: msg.payloadBase64 } : {}),
          ...(msg.frameCount !== undefined ? { frameCount: msg.frameCount } : {}),
          ...(msg.reason ? { reason: msg.reason } : {}),
        })
        return
      }
      case 'room_command': {
        if (!session.roomCode || !session.memberId) {
          this.send(session.socket, { type: 'error', code: 'not-in-room', message: '当前未加入房间' })
          return
        }
        const check = this.manager.validateRoomCommand(session.roomCode, session.memberId, msg)
        if (!check.ok) {
          this.send(session.socket, { type: 'error', code: check.code, message: check.message })
          return
        }
        if (!check.value.broadcast) return
        const payload: ServerToClientMessage = {
          type: 'room_command',
          commandId: msg.commandId,
          fromMemberId: session.memberId,
          kind: msg.kind,
          ...(msg.targetContentTime !== undefined ? { targetContentTime: msg.targetContentTime } : {}),
          ...(msg.deltaSeconds !== undefined ? { deltaSeconds: msg.deltaSeconds } : {}),
          issuedAtMs: this.now(),
        }
        this.broadcastToRoom(session.roomCode, payload)
        return
      }
      case 'manual_mark': {
        if (!session.roomCode || !session.memberId) {
          this.send(session.socket, { type: 'error', code: 'not-in-room', message: '当前未加入房间' })
          return
        }
        this.broadcastToRoom(session.roomCode, {
          type: 'manual_mark',
          markId: msg.markId,
          fromMemberId: session.memberId,
          mediaTimelineEpoch: msg.mediaTimelineEpoch,
          mediaTime: msg.mediaTime,
          srvWallMs: msg.srvWallMs,
        })
        return
      }
    }
  }

  private onDisconnect(session: ClientSession): void {
    if (session.disconnected) return
    session.disconnected = true
    if (session.helloTimer) { clearTimeout(session.helloTimer); session.helloTimer = null }
    this.sessions.delete(session)
    this.decrementIpCount(session.rateKey)
    this.detachFromCurrentRoom(session, false)
  }

  private attachToRoom(session: ClientSession, roomCode: string, memberId: string): void {
    session.roomCode = roomCode
    session.memberId = memberId
    this.memberSockets.set(this.memberKey(roomCode, memberId), session)
    let bucket = this.roomSessions.get(roomCode)
    if (!bucket) { bucket = new Set(); this.roomSessions.set(roomCode, bucket) }
    bucket.add(session)
  }

  private removeSessionFromRoomIndex(session: ClientSession): void {
    if (!session.roomCode) return
    const bucket = this.roomSessions.get(session.roomCode)
    if (!bucket) return
    bucket.delete(session)
    if (bucket.size === 0) this.roomSessions.delete(session.roomCode)
  }

  private detachFromCurrentRoom(session: ClientSession, explicitLeave: boolean): void {
    const { roomCode, memberId } = session
    if (!roomCode || !memberId) return
    this.removeSessionFromRoomIndex(session)
    session.roomCode = null
    session.memberId = null
    const key = this.memberKey(roomCode, memberId)
    if (this.memberSockets.get(key) === session) {
      this.memberSockets.delete(key)
    }
    if (explicitLeave) {
      const { state } = this.manager.leaveRoom(roomCode, memberId)
      if (state) this.broadcastRoomState(state)
    } else {
      const state = this.manager.markDisconnected(roomCode, memberId)
      if (state) this.broadcastRoomState(state)
    }
  }

  private runSweep(): void {
    const now = this.now()
    if (this.helloTimeoutMs > 0) {
      for (const session of [...this.sessions]) {
        if (!session.helloDone && now - session.connectedAt >= this.helloTimeoutMs) {
          if (session.helloTimer) { clearTimeout(session.helloTimer); session.helloTimer = null }
          this.expireUnauthenticatedSession(session)
        }
      }
    }
    this.manager.sweep(now)
  }

  private applyRoomSweep({ updated, destroyed }: ReturnType<RoomManager['sweep']>): void {
    for (const code of destroyed) {
      const bucket = this.roomSessions.get(code)
      if (!bucket) continue
      for (const session of bucket) {
        this.detachFromCurrentRoom(session, false)
        if (!this.send(session.socket, { type: 'error', code: 'room-not-found', message: '房间已过期，已退出当前房间' })) {
          // A client that missed the notification must reconnect and check its room membership.
          session.socket.terminate()
        }
      }
    }
    for (const state of updated) {
      this.broadcastRoomState(state)
    }
  }

  private runPing(): void {
    for (const session of [...this.sessions]) {
      if (!session.alive) {
        session.socket.terminate()
        continue
      }
      session.alive = false
      try { session.socket.ping() } catch { session.socket.terminate() }
    }
  }

  private broadcastRoomState(state: RoomStateView, excludeMemberId?: string): void {
    this.broadcastToRoom(state.roomCode, {
      type: 'room_state',
      roomCode: state.roomCode,
      hostId: state.hostId,
      roomRevision: state.roomRevision,
      members: state.members,
    }, excludeMemberId)
  }

  private broadcastToRoom(roomCode: string, message: ServerToClientMessage, excludeMemberId?: string): void {
    const bucket = this.roomSessions.get(roomCode)
    if (!bucket || bucket.size === 0) return
    const encoded = JSON.stringify(message)
    const byteLength = Buffer.byteLength(encoded, 'utf8')
    for (const session of [...bucket]) {
      if (!session.memberId) continue
      if (excludeMemberId && session.memberId === excludeMemberId) continue
      this.sendEncoded(session.socket, encoded, byteLength)
    }
  }

  private send(socket: WebSocket, message: ServerToClientMessage): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false
    const encoded = JSON.stringify(message)
    return this.sendEncoded(socket, encoded, Buffer.byteLength(encoded, 'utf8'))
  }

  private sendEncoded(socket: WebSocket, encoded: string, byteLength: number): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false
    const buffered = socket.bufferedAmount
    if (buffered >= this.maxSocketBufferedBytes) {
      // Slow or malicious consumer backed up past safety limit: terminate immediately to prevent heap OOM.
      try { socket.terminate() } catch { /* ignore */ }
      return false
    }
    if (buffered > 0 && buffered + byteLength > this.maxSocketBufferedBytes) {
      return false
    }
    try {
      socket.send(encoded)
      return true
    } catch {
      return false
    }
  }

  private memberKey(roomCode: string, memberId: string): string {
    return `${roomCode}:${memberId}`
  }
}
