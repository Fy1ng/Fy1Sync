/**
 * Main-process WebSocket bridge for peer synchronization.
 *
 * Keeps all network traffic inside the main process (renderer CSP stays locked to `'self' blob:`),
 * validates every outbound message with `parseClientMessage`, enforces protocol handshake and
 * offlineE2e loopback guards, and pushes incoming relay events to the renderer via `FeatureEvent`.
 */

import {
  SYNC_CLOSE_PROTOCOL_UNSUPPORTED,
  SYNC_PROTOCOL_VERSION,
  parseClientMessage,
  type ClientToServerMessage,
  type ServerToClientMessage,
} from '../sync-relay/protocol'
import { createPeerSyncSocket, resolveSyncRelayEndpoint, type PeerSyncSocketLike } from '../server/peerSync/syncSocket'
import type { NetworkContext } from '../server/networkPolicy'

export type PeerSyncConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error' | 'incompatible'

export interface PeerSyncTransportStatus {
  state: PeerSyncConnectionState
  endpoint: string
  protocolVersion: number
  audioFingerprint?: true
  error: string | null
}

export type PeerSyncFeatureEventData =
  | { kind: 'status'; status: PeerSyncTransportStatus }
  | { kind: 'message'; message: ServerToClientMessage }

export interface PeerSyncServiceOptions {
  appVersion: string
  endpoint?: string
  offlineE2e?: boolean
  network?: () => NetworkContext
  createSocket?: (url: string) => PeerSyncSocketLike
  onEvent?: (data: PeerSyncFeatureEventData) => void
}

export class PeerSyncService {
  private readonly appVersion: string
  private readonly endpoint: string
  private readonly offlineE2e: boolean
  private readonly network?: () => NetworkContext
  private readonly createSocket: (url: string) => PeerSyncSocketLike
  private readonly onEvent?: (data: PeerSyncFeatureEventData) => void

  private socket: PeerSyncSocketLike | null = null
  private state: PeerSyncConnectionState = 'disconnected'
  private relaySupportsAudio = false
  private error: string | null = null
  private handshakePromise: Promise<PeerSyncTransportStatus> | null = null
  private settleHandshake: ((status: PeerSyncTransportStatus) => void) | null = null
  private intentionalDisconnect = false
  private disposed = false

  constructor(options: PeerSyncServiceOptions) {
    this.appVersion = options.appVersion
    this.endpoint = options.endpoint ?? resolveSyncRelayEndpoint()
    this.offlineE2e = Boolean(options.offlineE2e)
    this.network = options.network
    this.createSocket = options.createSocket ?? (url => createPeerSyncSocket(url, {
      offlineE2e: this.offlineE2e,
      network: this.network?.(),
    }))
    this.onEvent = options.onEvent
  }

  status(): PeerSyncTransportStatus {
    return {
      state: this.state,
      endpoint: this.endpoint,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      ...(this.relaySupportsAudio ? { audioFingerprint: true } : {}),
      error: this.error,
    }
  }

  connect(): Promise<PeerSyncTransportStatus> {
    if (this.disposed) return Promise.resolve(this.status())
    if (this.state === 'connected' && this.socket) return Promise.resolve(this.status())
    if (this.handshakePromise) return this.handshakePromise

    this.intentionalDisconnect = false
    this.relaySupportsAudio = false
    this.closeSocketSilent()
    this.setStatus('connecting', null)

    let socket: PeerSyncSocketLike
    try {
      socket = this.createSocket(this.endpoint)
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法建立好友对时连接'
      this.setStatus('error', message)
      return Promise.resolve(this.status())
    }
    this.socket = socket

    const promise = new Promise<PeerSyncTransportStatus>(resolve => {
      const timer = setTimeout(() => {
        if (this.socket !== socket) return
        this.closeSocketSilent()
        this.setStatus('error', '连接好友对时服务超时')
        finish()
      }, 12_500)

      const finish = () => {
        clearTimeout(timer)
        this.settleHandshake = null
        this.handshakePromise = null
        resolve(this.status())
      }
      this.settleHandshake = () => finish()

      socket.addEventListener('open', () => {
        if (this.socket !== socket || this.disposed) return
        try {
          socket.send(JSON.stringify({
            type: 'hello',
            protocolVersion: SYNC_PROTOCOL_VERSION,
            appVersion: this.appVersion,
          } satisfies ClientToServerMessage))
        } catch {
          this.closeSocketSilent()
          this.setStatus('error', '发送协议握手失败')
          finish()
        }
      })

      socket.addEventListener('message', event => {
        if (this.socket !== socket || this.disposed) return
        let parsed: ServerToClientMessage
        try {
          parsed = JSON.parse(String(event.data)) as ServerToClientMessage
        } catch {
          return
        }
        if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return

        if (parsed.type === 'welcome') {
          this.relaySupportsAudio = parsed.audioFingerprint === true
          this.setStatus('connected', null)
          this.emit({ kind: 'message', message: parsed })
          finish()
          return
        }
        if (parsed.type === 'error' && parsed.code === 'protocol-unsupported') {
          this.setStatus('incompatible', parsed.message || '好友对时协议已升级，请更新 Fy1Sync 后再试')
          this.emit({ kind: 'message', message: parsed })
          finish()
          return
        }
        this.emit({ kind: 'message', message: parsed })
      })

      socket.addEventListener('error', event => {
        if (this.socket !== socket || this.disposed) return
        if (this.state !== 'incompatible') {
          this.setStatus('error', event.message || '无法连接好友对时服务')
        }
      })

      socket.addEventListener('close', event => {
        if (this.socket !== socket) return
        this.socket = null
        if (event.code === SYNC_CLOSE_PROTOCOL_UNSUPPORTED) {
          this.setStatus('incompatible', '好友对时协议已升级，请更新 Fy1Sync 后再试')
        } else if (this.state !== 'incompatible' && this.state !== 'disconnected') {
          if (this.intentionalDisconnect) {
            this.setStatus('disconnected', null)
          } else if (event.code === 1000 && event.reason === 'replaced') {
            this.setStatus('disconnected', '已在另一处重新连接')
          } else {
            // Unsolicited remote closes (including 1001/1012 restarts or unexpected clean closes)
            // must surface as 'error' so active rooms automatically reconnect.
            const message = event.reason || '与好友对时服务断开连接'
            this.setStatus('error', message)
          }
        }
        finish()
      })
    })

    this.handshakePromise = promise
    return promise
  }

  send(raw: unknown): { sent: boolean; error?: string } {
    if (this.disposed || this.state !== 'connected' || !this.socket) {
      return { sent: false, error: '对时连接尚未就绪' }
    }
    const validated = parseClientMessage(raw)
    if (!validated || validated.type === 'hello') {
      return { sent: false, error: '无效的对时指令' }
    }
    try {
      this.socket.send(JSON.stringify(validated))
      return { sent: true }
    } catch {
      return { sent: false, error: '对时消息发送失败' }
    }
  }

  disconnect(): { disconnected: true } {
    this.intentionalDisconnect = true
    this.closeSocketSilent()
    if (this.state !== 'disconnected') {
      this.setStatus('disconnected', null)
    }
    this.settleHandshake?.(this.status())
    return { disconnected: true }
  }

  dispose(): void {
    this.intentionalDisconnect = true
    this.disposed = true
    this.closeSocketSilent()
    this.settleHandshake?.(this.status())
  }

  private closeSocketSilent(): void {
    const active = this.socket
    this.socket = null
    if (active) {
      try { active.close(1000, '') } catch { /* ignore */ }
    }
  }

  private setStatus(state: PeerSyncConnectionState, error: string | null): void {
    this.state = state
    this.error = error
    this.emit({ kind: 'status', status: this.status() })
  }

  private emit(data: PeerSyncFeatureEventData): void {
    try { this.onEvent?.(data) } catch { /* ignore observer errors */ }
  }
}
