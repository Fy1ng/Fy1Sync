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

export interface SyncRelayServerOptions extends RoomManagerOptions {
  sweepIntervalMs?: number
  pingIntervalMs?: number
  maxMessagesPerSecond?: number
  maxConnections?: number
}

interface ClientSession {
  socket: WebSocket
  rateKey: string
  helloDone: boolean
  roomCode: string | null
  memberId: string | null
  alive: boolean
  rateWindowSec: number
  rateWindowCount: number
}

export class SyncRelayServer {
  private readonly manager: RoomManager
  private readonly now: () => number
  private readonly sweepIntervalMs: number
  private readonly pingIntervalMs: number
  private readonly maxMessagesPerSecond: number
  private readonly maxConnections: number
  private readonly salt = Math.random().toString(36).slice(2)

  private readonly httpServer: Server
  private readonly wss: WebSocketServer
  private readonly sessions = new Set<ClientSession>()
  private readonly roomSessions = new Map<string, Set<ClientSession>>()
  private readonly memberSockets = new Map<string, ClientSession>()
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private started = false

  constructor(options: SyncRelayServerOptions = {}) {
    this.now = options.now ?? Date.now
    this.manager = new RoomManager(options)
    this.sweepIntervalMs = options.sweepIntervalMs ?? 5_000
    this.pingIntervalMs = options.pingIntervalMs ?? 25_000
    this.maxMessagesPerSecond = options.maxMessagesPerSecond ?? 30
    this.maxConnections = options.maxConnections ?? 8_000

    this.httpServer = createServer((req, res) => this.handleHttp(req, res))
    this.httpServer.headersTimeout = 10_000
    this.httpServer.requestTimeout = 15_000
    this.httpServer.keepAliveTimeout = 5_000

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_MESSAGE_BYTES,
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
      this.wss.handleUpgrade(req, socket, head, ws => {
        this.onConnection(ws, req)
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
      try { session.socket.terminate() } catch { /* ignore */ }
    }
    this.sessions.clear()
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

  private hashRateKey(req: IncomingMessage): string {
    // Hash ephemeral remote address with per-process random salt; never stored or logged in clear.
    const forwarded = typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0]?.trim() : ''
    const raw = forwarded || req.socket.remoteAddress || 'unknown'
    return createHash('sha256').update(this.salt).update(':').update(raw).digest('hex').slice(0, 16)
  }

  private onConnection(socket: WebSocket, req: IncomingMessage): void {
    const session: ClientSession = {
      socket,
      rateKey: this.hashRateKey(req),
      helloDone: false,
      roomCode: null,
      memberId: null,
      alive: true,
      rateWindowSec: 0,
      rateWindowCount: 0,
    }
    this.sessions.add(session)

    socket.on('pong', () => { session.alive = true })
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        this.send(socket, { type: 'error', code: 'invalid-message', message: '消息格式无效' })
        return
      }
      this.handleRawMessage(session, data)
    })
    socket.on('close', () => this.onDisconnect(session))
    socket.on('error', () => { /* close event follows */ })
  }

  private handleRawMessage(session: ClientSession, data: RawData): void {
    const sec = Math.floor(this.now() / 1_000)
    if (session.rateWindowSec !== sec) {
      session.rateWindowSec = sec
      session.rateWindowCount = 0
    }
    if (session.rateWindowCount >= this.maxMessagesPerSecond) {
      this.send(session.socket, { type: 'error', code: 'rate-limited', message: '发送过于频繁，请稍后再试' })
      return
    }
    session.rateWindowCount++

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(data.toString('utf8'))
    } catch {
      this.send(session.socket, { type: 'error', code: 'invalid-message', message: '消息 JSON 解析失败' })
      return
    }

    const msg = parseClientMessage(parsedJson)
    if (!msg) {
      this.send(session.socket, { type: 'error', code: 'invalid-message', message: '消息字段不合法' })
      return
    }

    if (!session.helloDone) {
      if (msg.type !== 'hello') {
        this.send(session.socket, { type: 'error', code: 'hello-required', message: '请先完成协议握手' })
        return
      }
      if (msg.protocolVersion < SYNC_MIN_PROTOCOL_VERSION || msg.protocolVersion > SYNC_MAX_PROTOCOL_VERSION) {
        this.send(session.socket, {
          type: 'error',
          code: 'protocol-unsupported',
          message: '好友对时协议已升级，请更新 Fy1Sync 后再试',
          minVersion: SYNC_MIN_PROTOCOL_VERSION,
          maxVersion: SYNC_MAX_PROTOCOL_VERSION,
        })
        session.socket.close(SYNC_CLOSE_PROTOCOL_UNSUPPORTED, 'protocol-unsupported')
        return
      }
      session.helloDone = true
      this.send(session.socket, {
        type: 'welcome',
        protocolVersion: SYNC_PROTOCOL_VERSION,
        serverNowMs: this.now(),
      })
      return
    }

    switch (msg.type) {
      case 'hello':
        this.send(session.socket, {
          type: 'welcome',
          protocolVersion: SYNC_PROTOCOL_VERSION,
          serverNowMs: this.now(),
        })
        return
      case 'clock_ping':
        this.send(session.socket, { type: 'clock_pong', seq: msg.seq, serverNowMs: this.now() })
        return
      case 'create_room': {
        this.detachFromCurrentRoom(session, true)
        const result = this.manager.createRoom(msg.nickname, session.rateKey)
        if (!result.ok) {
          this.send(session.socket, { type: 'error', code: result.code, message: result.message })
          return
        }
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
        this.detachFromCurrentRoom(session, true)
        const result = this.manager.joinRoom(msg.roomCode, msg.nickname, msg.reconnectToken)
        if (!result.ok) {
          this.send(session.socket, { type: 'error', code: result.code, message: result.message })
          return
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
        if (updated) {
          // Incremental single-member patch to peers only (excludes sender; O(N) instead of O(N^2) bytes).
          this.broadcastToRoom(session.roomCode, {
            type: 'anchor_patch',
            roomCode: session.roomCode,
            memberId: session.memberId,
            roomRevision: updated.roomRevision,
            anchor: msg.anchor,
          }, session.memberId)
        }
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
            requestId: msg.requestId,
            fromMemberId: msg.targetMemberId,
            ok: false,
            reason: 'target-offline',
          })
          return
        }
        this.send(target.socket, {
          type: 'fingerprint_request',
          requestId: msg.requestId,
          fromMemberId: session.memberId,
          maxSeconds: msg.maxSeconds ?? 25,
        })
        return
      }
      case 'fingerprint_response': {
        if (!session.roomCode || !session.memberId) return
        const recipient = this.memberSockets.get(this.memberKey(session.roomCode, msg.toMemberId))
        if (!recipient || recipient.socket.readyState !== WebSocket.OPEN) return
        this.send(recipient.socket, {
          type: 'fingerprint_response',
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
        if (!this.manager.isHost(session.roomCode, session.memberId)) {
          this.send(session.socket, { type: 'error', code: 'not-host', message: '只有房主可以发起全员同步指令' })
          return
        }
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
    this.sessions.delete(session)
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
    const { updated, destroyed } = this.manager.sweep()
    for (const code of destroyed) this.roomSessions.delete(code)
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
    for (const session of bucket) {
      if (!session.memberId) continue
      if (excludeMemberId && session.memberId === excludeMemberId) continue
      if (session.socket.readyState === WebSocket.OPEN) {
        try { session.socket.send(encoded) } catch { /* ignore */ }
      }
    }
  }

  private send(socket: WebSocket, message: ServerToClientMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return
    try { socket.send(JSON.stringify(message)) } catch { /* ignore */ }
  }

  private memberKey(roomCode: string, memberId: string): string {
    return `${roomCode}:${memberId}`
  }
}
