/**
 * Dedicated main-process WebSocket client for peer synchronization.
 *
 * Separate from `server/danmaku/networkSocket.ts` (which hardcodes danmaku platform hosts).
 * Enforces:
 * - Environment-only override (`FY1SYNC_SYNC_RELAY`), mirroring `relaySchedule.ts`
 * - Strict endpoint validation (`wss://` or loopback `ws://127.0.0.1|localhost:<port>`)
 * - Explicit `offlineE2e` guard that blocks all non-loopback WebSockets while allowing loopback relays
 * - Direct DNS pinning via `checkUrl` + `createPinnedDispatcher`
 */

import { WebSocket, type Dispatcher } from 'undici'
import { SYNC_RELAY_HOST } from '../config'
import { directNetwork, routeCandidates, routeUsesRemoteDns, type NetworkContext } from '../networkPolicy'
import { checkUrl, createPinnedDispatcher, type Resolver } from '../safeFetch'
import { createProxyDispatcher, isProxyConnectFailure } from '../proxyDispatcher'
import { SYNC_WS_PATH } from '../../sync-relay/protocol'

export const DEFAULT_SYNC_RELAY_URL = `wss://${SYNC_RELAY_HOST}${SYNC_WS_PATH}`

const LOOPBACK_WS_ORIGIN = /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}(?:\/v1\/sync)?\/?$/i
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase())
}

/**
 * Resolve the peer-sync relay WebSocket URL from an optional startup environment override.
 * Invalid overrides fall back to the default placeholder endpoint rather than throwing at boot.
 */
export function resolveSyncRelayEndpoint(override: string | undefined = process.env.FY1SYNC_SYNC_RELAY): string {
  if (!override) return DEFAULT_SYNC_RELAY_URL
  const trimmed = override.trim()
  if (!trimmed) return DEFAULT_SYNC_RELAY_URL
  try {
    const url = new URL(trimmed)
    if (url.username || url.password || url.search || url.hash || url.hostname.includes('*')) {
      return DEFAULT_SYNC_RELAY_URL
    }
    if (url.protocol === 'wss:') {
      if (url.pathname === '/' || url.pathname === '') {
        url.pathname = SYNC_WS_PATH
      } else if (url.pathname !== SYNC_WS_PATH) {
        return DEFAULT_SYNC_RELAY_URL
      }
      return url.href
    }
    if (url.protocol === 'ws:' && LOOPBACK_WS_ORIGIN.test(trimmed)) {
      url.pathname = SYNC_WS_PATH
      return url.href
    }
  } catch {
    // Ignore malformed environment overrides.
  }
  return DEFAULT_SYNC_RELAY_URL
}

export interface PeerSyncSocketLike {
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'error', listener: (event: { message: string }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number; reason: string; wasClean: boolean }) => void): void
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface PeerSyncSocketOptions {
  network?: NetworkContext
  resolve?: Resolver
  timeoutMs?: number
  offlineE2e?: boolean
}

export function createPeerSyncSocket(raw: string, options: PeerSyncSocketOptions = {}): PeerSyncSocketLike {
  const url = new URL(raw)
  const loopback = isLoopbackHostname(url.hostname)
  if (url.username || url.password || url.search || url.hash || url.pathname !== SYNC_WS_PATH) {
    throw new Error('同步服务地址不在允许范围内')
  }
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback && Boolean(url.port))) {
    throw new Error('同步服务仅支持加密连接或本地回环测试')
  }
  if (options.offlineE2e && !loopback) {
    throw new Error('默认离线测试禁止非环回 WebSocket 连接')
  }

  const network = options.network ?? directNetwork
  const timeoutMs = options.timeoutMs ?? 12_000
  const listeners = new Map<string, Set<(event: any) => void>>()
  let transport: WebSocket | undefined
  let dispatcher: Dispatcher | undefined
  let stopped = false
  let opened = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let settleAttempt: ((value: unknown) => void) | undefined

  const clearDeadline = () => { clearTimeout(timer); timer = undefined }
  const emit = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) {
      try { listener(event) } catch { /* observer error cannot break transport */ }
    }
  }
  const release = () => {
    clearDeadline()
    const settle = settleAttempt
    settleAttempt = undefined
    settle?.(new Error('同步连接已释放'))
    const owned = dispatcher
    dispatcher = undefined
    if (owned) void owned.destroy().catch(() => {})
  }
  const fail = (message = '无法连接好友同步服务，请检查网络设置') => {
    if (stopped) return
    stopped = true
    try { transport?.close() } catch { /* ignore */ }
    release()
    emit('error', { message })
    emit('close', { code: 1006, reason: message, wasClean: false })
  }

  const facade: PeerSyncSocketLike = {
    addEventListener(type: string, listener: (event: any) => void) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(listener)
    },
    send(data: string) {
      if (stopped || !opened || !transport) throw new Error('同步连接尚未就绪')
      transport.send(data)
    },
    close(code = 1000, reason = '') {
      if (stopped) return
      stopped = true
      try { transport?.close(code, reason) } catch { /* ignore */ }
      release()
      queueMicrotask(() => emit('close', { code, reason, wasClean: true }))
    },
  }

  timer = setTimeout(() => fail('连接好友同步服务超时'), timeoutMs)

  void (async () => {
    if (loopback) {
      await openWithDispatcher(undefined)
      return
    }
    const routes = routeCandidates(await network.route(url.href))
    if (stopped) return
    for (let i = 0; i < routes.length; i++) {
      const route = routes[i]!
      if (route.kind === 'unsupported') {
        if (i + 1 < routes.length) continue
        throw new Error('系统代理类型不受支持')
      }
      clearDeadline()
      timer = setTimeout(() => fail('连接好友同步服务超时'), timeoutMs)
      const checkTarget = new URL(url.href)
      checkTarget.protocol = 'https:'
      const host = url.hostname.replace(/^\[|\]$/g, '')
      const check = await checkUrl(
        checkTarget.href,
        { enabled: true, hosts: [host], allowNonStandardPorts: Boolean(url.port), maxRedirects: 0, requestTimeoutMs: timeoutMs },
        options.resolve,
        routeUsesRemoteDns(route),
      )
      if (stopped) return
      if (!check.ok) throw new Error('同步服务地址校验失败')
      dispatcher = route.kind === 'direct'
        ? createPinnedDispatcher(host, check.addresses)
        : createProxyDispatcher(route, timeoutMs)
      if (stopped) { release(); return }
      const err = await openWithDispatcher(dispatcher)
      if (stopped || opened) return
      release()
      if (i + 1 >= routes.length || !isProxyConnectFailure(err)) throw err
    }
  })().catch(() => fail())

  function openWithDispatcher(activeDispatcher: Dispatcher | undefined): Promise<unknown> {
    clearDeadline()
    timer = setTimeout(() => fail('连接好友同步服务超时'), timeoutMs + 200)
    return new Promise<unknown>(resolve => {
      settleAttempt = resolve
      const socket = new WebSocket(url.href, activeDispatcher ? { dispatcher: activeDispatcher } : undefined)
      transport = socket
      socket.addEventListener('open', () => {
        if (stopped || transport !== socket) return
        opened = true
        settleAttempt = undefined
        clearDeadline()
        emit('open', {})
        resolve(null)
      })
      socket.addEventListener('message', event => {
        if (!stopped && opened && transport === socket) emit('message', { data: event.data })
      })
      socket.addEventListener('error', event => {
        if (stopped || transport !== socket) return
        if (opened) fail()
        else resolve((event as { error?: unknown }).error ?? new Error('同步连接建立失败'))
      })
      socket.addEventListener('close', event => {
        if (stopped || transport !== socket) return
        if (!opened) { resolve(new Error('同步连接建立失败')); return }
        stopped = true
        release()
        emit('close', {
          code: event.code ?? 1006,
          reason: typeof event.reason === 'string' ? event.reason : '',
          wasClean: Boolean(event.wasClean),
        })
      })
    })
  }

  return facade
}
