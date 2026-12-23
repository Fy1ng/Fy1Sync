import { randomUUID } from 'node:crypto'
import { hostAllowed } from '../../server/config'
import { createNetworkSocket } from '../../server/danmaku/networkSocket'
import type { NetworkWebSocketLike } from '../../server/danmaku/types'
import { networkContext, type NetworkContext } from '../../server/networkPolicy'
import type { PlatformKind } from '../../server/platforms/types'
import type { Resolver } from '../../server/safeFetch'
import type {
  PluginNetSocketAuthGuard,
  PluginNetSocketLeaseWriteResult,
  PluginNetSocketRequest,
  PluginNetSocketSendWithAuthResult,
} from '../../packages/plugin-sdk'
import type { PluginAuthBridge } from './authBridge'
import type { DouyuPluginBridge } from './douyuBridge'

const MAX_SOCKETS_PER_OWNER = 32

export type PluginSocketWireEvent =
  | { readonly socketId: string; readonly kind: 'open' }
  | { readonly socketId: string; readonly kind: 'message'; readonly data: string | Uint8Array }
  | { readonly socketId: string; readonly kind: 'close'; readonly code: number; readonly reason: string; readonly wasClean: boolean }
  | { readonly socketId: string; readonly kind: 'error'; readonly message: string }

export type PluginOfflineSocketHandler = (
  input: PluginNetSocketRequest,
  meta: { readonly pluginId: string; readonly generation: number; readonly allowedHosts: readonly string[] },
) => Promise<NetworkWebSocketLike | null> | NetworkWebSocketLike | null

export type PluginLeaseSocketWriteDispatcher = (
  workerGeneration: number,
  leaseId: string,
  write: () => void,
) =>
  | { ok: true; dispatched: true; finish: () => void }
  | { ok: false; code: string; message: string; dispatched: boolean }

export interface PluginSocketBridgeDeps {
  authBridge?: PluginAuthBridge
  douyuBridge?: DouyuPluginBridge
  dispatchLeaseWrite?: PluginLeaseSocketWriteDispatcher
  network?: (platform: PlatformKind | null) => NetworkContext
  resolve?: Resolver
  offlineSocketHandler?: PluginOfflineSocketHandler
  /** Strict offline E2E fail-closed guard: unmatched sockets reject immediately without opening real connections. */
  offlineFailClosed?: boolean
}

interface ManagedSocket {
  readonly socketId: string
  readonly ownerKey: string
  readonly pluginId: string
  readonly generation: number
  readonly socket: NetworkWebSocketLike
  readonly pendingLeaseFinishes: Set<() => void>
  closed: boolean
}

function normalizeSocketData(raw: unknown): string | Uint8Array {
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return String(raw ?? '')
}

/**
 * Main-process WebSocket bridge for platform plugins.
 * Routes all sockets through `createNetworkSocket` (enforcing plugin-declared `socketHosts`
 * and Main's proxy/CA policy) and tags every socket with `{ pluginId, generation }`.
 */
export class PluginSocketBridge {
  private readonly sockets = new Map<string, ManagedSocket>()
  private douyuBridge?: DouyuPluginBridge
  private offlineHandler?: PluginOfflineSocketHandler
  private disposed = false

  constructor(private readonly deps: PluginSocketBridgeDeps = {}) {
    this.douyuBridge = deps.douyuBridge
    this.offlineHandler = deps.offlineSocketHandler
  }

  setDouyuBridge(bridge?: DouyuPluginBridge): void {
    this.douyuBridge = bridge
  }

  setOfflineHandler(handler?: PluginOfflineSocketHandler): void {
    this.offlineHandler = handler
  }

  async openSocket(
    ownerKey: string,
    pluginId: string,
    generation: number,
    input: PluginNetSocketRequest,
    allowedHosts: readonly string[],
    emit: (event: PluginSocketWireEvent) => void,
    onCreated?: (socketId: string) => void,
  ): Promise<{ readonly socketId: string }> {
    if (this.disposed) throw new Error('插件网络桥接已关闭')
    let ownerCount = 0
    for (const s of this.sockets.values()) {
      if (s.ownerKey === ownerKey) ownerCount += 1
    }
    if (ownerCount >= MAX_SOCKETS_PER_OWNER) {
      throw new Error('插件 WebSocket 连接数已达上限')
    }
    if (!allowedHosts.length) {
      throw new Error('插件未在 manifest.platforms[*].socketHosts 中声明允许的 WebSocket 域名')
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(input.url)
    } catch {
      throw new Error('弹幕连接地址不在允许范围内')
    }
    if (
      (parsedUrl.protocol !== 'wss:' && parsedUrl.protocol !== 'ws:')
      || parsedUrl.username || parsedUrl.password || parsedUrl.hash
      || input.url.length > 32_768
      || /[\x00-\x20\x7f]/.test(input.url)
      || !hostAllowed(parsedUrl.hostname, allowedHosts)
    ) {
      throw new Error('弹幕连接地址不在允许范围内')
    }

    const headers: Record<string, string> = { ...(input.headers ?? {}) }
    if (input.authPlatform && this.deps.authBridge) {
      const hasCookie = Object.keys(headers).some(k => k.toLowerCase() === 'cookie')
      if (!hasCookie) {
        const cookie = await this.deps.authBridge.getCookieHeader(input.authPlatform, input.url)
        if (cookie) headers.cookie = cookie
      }
    }

    let socket: NetworkWebSocketLike | null = null
    if (this.offlineHandler) {
      socket = await this.offlineHandler({ ...input, headers }, { pluginId, generation, allowedHosts })
    }
    if (!socket && this.deps.offlineFailClosed) {
      throw new Error(`默认离线测试禁止插件 WebSocket 连接: ${parsedUrl.origin}${parsedUrl.pathname}`)
    }
    if (!socket) {
      const platform = (input.platform ?? 'direct') as PlatformKind
      const network = this.deps.network?.(platform) ?? networkContext(platform)
      socket = createNetworkSocket(input.url, platform, {
        network,
        resolve: this.deps.resolve,
        allowedHosts,
        allowCustomHeaders: true,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(input.protocols?.length ? { protocols: input.protocols } : {}),
      })
    }

    const socketId = randomUUID()
    const managed: ManagedSocket = {
      socketId,
      ownerKey,
      pluginId,
      generation,
      socket,
      pendingLeaseFinishes: new Set(),
      closed: false,
    }
    this.sockets.set(socketId, managed)
    socket.binaryType = 'arraybuffer'
    // Notify caller synchronously BEFORE registering event listeners so the worker always receives
    // `opened` prior to any immediate `open` / `message` / `close` events.
    onCreated?.(socketId)

    socket.addEventListener('open', () => {
      if (managed.closed || this.sockets.get(socketId) !== managed) return
      emit({ socketId, kind: 'open' })
    })
    socket.addEventListener('message', (event: { data?: unknown }) => {
      if (managed.closed || this.sockets.get(socketId) !== managed) return
      emit({ socketId, kind: 'message', data: normalizeSocketData(event?.data) })
    })
    socket.addEventListener('error', (event: { message?: unknown }) => {
      if (managed.closed || this.sockets.get(socketId) !== managed) return
      const message = typeof event?.message === 'string' && event.message ? event.message : 'WebSocket 连接出错'
      emit({ socketId, kind: 'error', message })
    })
    socket.addEventListener('close', (event: { code?: unknown; reason?: unknown; wasClean?: unknown }) => {
      if (this.sockets.get(socketId) === managed) {
        this.sockets.delete(socketId)
      }
      const alreadyClosed = managed.closed
      managed.closed = true
      this.finishPendingLeases(managed)
      if (alreadyClosed) return
      emit({
        socketId,
        kind: 'close',
        code: typeof event?.code === 'number' ? event.code : 1006,
        reason: typeof event?.reason === 'string' ? event.reason : '',
        wasClean: event?.wasClean === true,
      })
    })

    return { socketId }
  }

  send(ownerKey: string, socketId: string, data: string | Uint8Array): void {
    const managed = this.sockets.get(socketId)
    if (!managed || managed.ownerKey !== ownerKey || managed.closed) return
    const payload = typeof data === 'string' ? data : new Uint8Array(data)
    managed.socket.send(payload)
  }

  /**
   * Atomically verify live Main auth state (busy, revision, accountEpoch, credentialRevision)
   * right before writing a WebSocket frame, eliminating worker -> Main IPC TOCTOU races.
   */
  sendWithAuth(
    ownerKey: string,
    socketId: string,
    data: string | Uint8Array,
    guard: PluginNetSocketAuthGuard,
  ): PluginNetSocketSendWithAuthResult {
    const managed = this.sockets.get(socketId)
    if (!managed || managed.ownerKey !== ownerKey || managed.closed) {
      return { ok: false, code: 'socket-closed', message: '连接已关闭，未发送消息', dispatched: false }
    }
    if (!this.deps.authBridge || !guard || typeof guard.platform !== 'string' || !guard.platform || typeof guard.authEpoch !== 'string') {
      return { ok: false, code: 'auth-unavailable', message: '鉴权桥接不可用，未发送消息', dispatched: false }
    }
    const sync = this.deps.authBridge.getRevisionSync(guard.platform)
    if (sync.busy || String(sync.revision) !== String(guard.authEpoch)) {
      return { ok: false, code: 'auth-changed', message: '账号状态已变化，未发送消息', dispatched: false }
    }
    if (
      guard.accountEpoch !== undefined
      && this.deps.authBridge.getAccountEpochSync(guard.platform) !== guard.accountEpoch
    ) {
      return { ok: false, code: 'auth-changed', message: '账号状态已变化，未发送消息', dispatched: false }
    }
    if (guard.credentialRevision !== undefined) {
      const liveCredRev = this.deps.authBridge.getCredentialRevisionSync(guard.platform)
      if (liveCredRev !== undefined && liveCredRev !== guard.credentialRevision) {
        return { ok: false, code: 'auth-changed', message: '账号状态已变化，未发送消息', dispatched: false }
      }
    }
    const payload = typeof data === 'string' ? data : new Uint8Array(data)
    managed.socket.send(payload)
    return { ok: true, dispatched: true }
  }

  sendWithLease(
    ownerKey: string,
    generation: number,
    socketId: string,
    data: string | Uint8Array,
    leaseId: string,
  ): PluginNetSocketLeaseWriteResult {
    const managed = this.sockets.get(socketId)
    if (!managed || managed.ownerKey !== ownerKey || managed.closed) {
      return { ok: false, code: 'socket-closed', message: '连接已关闭，未发送请求', dispatched: false }
    }
    const dispatcher: PluginLeaseSocketWriteDispatcher | undefined = this.deps.dispatchLeaseWrite
      ?? (this.douyuBridge
        ? (gen, id, write) => this.douyuBridge!.dispatchLeaseSocketWrite(gen, id, write)
        : undefined)
    if (!dispatcher) {
      return { ok: false, code: 'lease-bridge-unavailable', message: '写入租约校验桥接不可用，未发送请求', dispatched: false }
    }
    const payload = typeof data === 'string' ? data : new Uint8Array(data)
    const result = dispatcher(generation, leaseId, () => {
      managed.socket.send(payload)
    })
    if (!result.ok) {
      return result
    }
    if (managed.closed) {
      result.finish()
    } else {
      managed.pendingLeaseFinishes.add(result.finish)
    }
    return { ok: true, dispatched: true }
  }

  close(ownerKey: string, socketId: string, code?: number, reason?: string): void {
    const managed = this.sockets.get(socketId)
    if (!managed || managed.ownerKey !== ownerKey) return
    this.sockets.delete(socketId)
    const alreadyClosed = managed.closed
    managed.closed = true
    this.finishPendingLeases(managed)
    if (alreadyClosed) return
    try {
      managed.socket.close(code, reason)
    } catch {
      // Teardown is idempotent.
    }
  }

  private finishPendingLeases(managed: ManagedSocket): void {
    if (managed.pendingLeaseFinishes.size === 0) return
    const finishes = [...managed.pendingLeaseFinishes]
    managed.pendingLeaseFinishes.clear()
    for (const finish of finishes) {
      try {
        finish()
      } catch {
        // Best-effort lease settlement.
      }
    }
  }

  onWorkerExit(ownerKey: string): void {
    for (const [socketId, managed] of [...this.sockets.entries()]) {
      if (managed.ownerKey !== ownerKey) continue
      this.close(ownerKey, socketId, 1001, 'plugin-worker-exited')
    }
  }

  activeSocketCount(ownerKey?: string): number {
    if (!ownerKey) return this.sockets.size
    let count = 0
    for (const s of this.sockets.values()) {
      if (s.ownerKey === ownerKey) count += 1
    }
    return count
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const [socketId, managed] of [...this.sockets.entries()]) {
      this.close(managed.ownerKey, socketId, 1001, 'host-disposed')
    }
    this.sockets.clear()
  }
}
