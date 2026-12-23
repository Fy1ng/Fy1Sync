import { WebSocket, type Dispatcher } from 'undici'
import { hostAllowed } from '../config'
import { networkContext, routeCandidates, routeUsesRemoteDns, type NetworkContext } from '../networkPolicy'
import { checkUrl, createPinnedDispatcher, type Resolver } from '../safeFetch'
import { createProxyDispatcher, isProxyConnectFailure, normalizeWebSocketLimits, type WebSocketLimits } from '../proxyDispatcher'
import type { DanmakuPlatform, NetworkWebSocketLike } from './types'
import { isBilibiliDanmakuEndpoint } from '../platforms/bilibiliHelpers'

const ENDPOINTS = {
  douyu: { hostname: 'danmuproxy.douyu.com', port: '8506' },
  huya: { hostname: 'cdnws.api.huya.com', port: '' },
} as const

export interface NetworkSocketOptions {
  network?: NetworkContext
  resolve?: Resolver
  timeoutMs?: number
  /** Main-produced Douyin handshake metadata. Login cookies never reach this socket unless plugin socket headers are opted in. */
  headers?: Record<string, string>
  /** Optional undici WebSocket frame/fragment bounds for bounded control protocols. */
  webSocket?: WebSocketLimits
  /** Optional plugin-declared socket host allowlist (e.g. `eventsub.wss.twitch.tv`, `*.mocktv.example`). */
  allowedHosts?: readonly string[]
  /** When true (plugin proxied sockets), validates arbitrary non-control-char headers instead of Douyin-only headers. */
  allowCustomHeaders?: boolean
  /** Optional WebSocket subprotocols. */
  protocols?: readonly string[]
}

/** Defer transport creation until the platform policy and direct DNS guard have settled. */
export function createNetworkSocket(raw: string, platform: DanmakuPlatform, options: NetworkSocketOptions = {}): NetworkWebSocketLike {
  const webSocket = normalizeWebSocketLimits(options.webSocket)
  const url = new URL(raw)
  const pluginHosts = options.allowedHosts
  let expectedHostname: string
  let allowNonStandardPorts: boolean
  let headers: Record<string, string> | undefined

  if (pluginHosts) {
    if (
      (url.protocol !== 'wss:' && url.protocol !== 'ws:')
      || url.username || url.password || url.hash
      || raw.length > 32_768
      || /[\x00-\x20\x7f]/.test(raw)
      || !hostAllowed(url.hostname, pluginHosts)
    ) {
      throw new Error('弹幕连接地址不在允许范围内')
    }
    expectedHostname = url.hostname.toLowerCase()
    allowNonStandardPorts = Boolean(url.port)
    if (options.headers) {
      const entries = Object.entries(options.headers)
      if (entries.length > 16) throw new Error('弹幕请求头不在允许范围内')
      headers = {}
      for (const [key, value] of entries) {
        const name = key.trim().toLowerCase()
        if (
          !name || name.length > 128 || !/^[a-z0-9-]+$/.test(name)
          || typeof value !== 'string' || value.length > 8192
          || /[\x00-\x1f\x7f]/.test(value) || Object.hasOwn(headers, name)
        ) {
          throw new Error('弹幕请求头不在允许范围内')
        }
        headers[name] = value
      }
    }
  } else {
    const builtinEndpoint = platform === 'douyu'
      ? ENDPOINTS.douyu
      : platform === 'huya'
        ? ENDPOINTS.huya
        : undefined
    const expected = platform === 'bilibili' ? { hostname: url.hostname, port: url.port }
      : platform === 'douyin' ? { hostname: url.hostname, port: '' } : builtinEndpoint
    const douyinTarget = platform === 'douyin'
      && /^webcast[1-9][0-9]{0,2}-ws-web-(?:lf|hl|lq)\.douyin\.com$/.test(url.hostname)
      && url.pathname === '/webcast/im/push/v2/' && raw.length <= 32_768 && !/[\x00-\x20\x7f]/.test(raw)
    if (!expected || url.protocol !== 'wss:' || url.hostname !== expected.hostname || url.port !== expected.port
      || url.username || url.password || url.hash
      || (platform === 'bilibili' ? !isBilibiliDanmakuEndpoint(raw)
        : platform === 'douyin' ? !douyinTarget : url.pathname !== '/' || url.search)) throw new Error('弹幕连接地址不在允许范围内')
    expectedHostname = expected.hostname
    allowNonStandardPorts = platform === 'douyu' || platform === 'bilibili'
    headers = platform === 'bilibili' ? { Origin: 'https://live.bilibili.com' } : undefined
    if (options.headers) {
      if (platform !== 'douyin' || Object.keys(options.headers).length > 4) throw new Error('弹幕请求头不在允许范围内')
      headers = {}
      for (const [key, value] of Object.entries(options.headers)) {
        const name = key.toLowerCase()
        if (!['cookie', 'user-agent', 'origin', 'referer'].includes(name) || typeof value !== 'string' || value.length > 8192
          || /[\x00-\x1f\x7f]/.test(value) || Object.hasOwn(headers, name)
          || (name === 'origin' && value !== 'https://live.douyin.com')
          || (name === 'referer' && value !== 'https://live.douyin.com/')
          || (name === 'cookie' && !/^ttwid=[^;\s]{1,4096}$/.test(value))) throw new Error('弹幕请求头不在允许范围内')
        headers[name] = value
      }
    }
  }
  const protocols = options.protocols?.filter(p => typeof p === 'string' && p.length > 0 && p.length <= 128 && !/[\x00-\x20\x7f]/.test(p))
  const network = options.network ?? networkContext(platform)
  const listeners = new Map<string, Set<(event: any) => void>>()
  let transport: NetworkWebSocketLike | undefined
  let dispatcher: Dispatcher | undefined
  let stopped = false
  let opened = false
  let binaryType = 'arraybuffer'
  let settleAttempt: ((value: unknown) => void) | undefined
  const timeoutMs = options.timeoutMs ?? 15_000
  let timer: ReturnType<typeof setTimeout> | undefined
  const clearDeadline = () => { clearTimeout(timer); timer = undefined }
  const emit = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) {
      try { listener(event) } catch { /* One observer cannot retain the network transport. */ }
    }
  }
  const release = () => {
    clearDeadline()
    const settle = settleAttempt
    settleAttempt = undefined
    settle?.(new Error('弹幕连接已释放'))
    const owned = dispatcher
    dispatcher = undefined
    if (owned) void owned.destroy().catch(() => {})
  }
  const fail = () => {
    if (stopped) return
    stopped = true
    try { transport?.close() } catch { /* The connection may have failed before opening. */ }
    release()
    // Never expose a dispatcher error or a remote close reason that could contain credentials.
    emit('error', { message: '弹幕网络连接失败，请检查出网设置' })
    emit('close', { code: 1006, reason: '弹幕网络连接已断开', wasClean: false })
  }
  const facade: NetworkWebSocketLike = {
    addEventListener(type, listener) {
      let entries = listeners.get(type)
      if (!entries) { entries = new Set(); listeners.set(type, entries) }
      entries.add(listener)
    },
    send(data) {
      if (stopped || !opened || !transport) throw new Error('弹幕连接尚未就绪')
      transport.send(data)
    },
    close(code?: number, reason?: string) {
      if (stopped) return
      stopped = true
      try { transport?.close(code, reason) } catch { /* Transport teardown is idempotent. */ }
      release()
      queueMicrotask(() => emit('close', { code: code ?? 1000, reason: reason ?? '', wasClean: true }))
    },
    get binaryType() { return binaryType },
    set binaryType(value) {
      binaryType = value === 'blob' ? 'blob' : 'arraybuffer'
      if (transport) transport.binaryType = binaryType
    },
  }
  timer = setTimeout(fail, timeoutMs)
  void (async () => {
    const routes = routeCandidates(await network.route(url.href))
    if (stopped) return
    for (let index = 0; index < routes.length; index++) {
      const route = routes[index]!
      if (route.kind === 'unsupported') {
        if (index + 1 < routes.length) continue
        throw new Error('系统代理类型不受支持')
      }
      clearDeadline()
      timer = setTimeout(fail, timeoutMs)
      // Keep fixed endpoint validation while proxy DNS belongs to the selected route.
      const target = new URL(url)
      target.protocol = url.protocol === 'ws:' ? 'http:' : 'https:'
      const check = await checkUrl(target.href, { enabled: true, hosts: [expectedHostname], allowNonStandardPorts,
        maxRedirects: 0, requestTimeoutMs: timeoutMs }, options.resolve, routeUsesRemoteDns(route))
      if (stopped) return
      if (!check.ok) throw new Error('弹幕连接地址校验失败')
      const pinnedOptions = {
        ...(options.timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(webSocket ? { webSocket } : {}),
      }
      dispatcher = route.kind === 'direct'
        ? (Object.keys(pinnedOptions).length > 0 ? createPinnedDispatcher(url.hostname, check.addresses, pinnedOptions) : createPinnedDispatcher(url.hostname, check.addresses))
        : (webSocket ? createProxyDispatcher(route, timeoutMs, { webSocket }) : createProxyDispatcher(route, timeoutMs))
      if (stopped) { release(); return }
      clearDeadline()
      // Proxy dispatchers need time to surface a proven connector timeout;
      // generic WebSocket/handshake timeouts still terminate this connection.
      timer = setTimeout(fail, timeoutMs + 200)
      const attempt = await new Promise<unknown>(resolve => {
        settleAttempt = resolve
        // Undici refuses HTTP redirects during the WebSocket handshake.
        const socket = new WebSocket(url.href, {
          dispatcher,
          ...(headers ? { headers } : {}),
          ...(protocols && protocols.length > 0 ? { protocols } : {}),
        }) as unknown as NetworkWebSocketLike
        transport = socket
        socket.binaryType = binaryType
        socket.addEventListener('open', () => {
          if (stopped || transport !== socket) return
          opened = true; settleAttempt = undefined; clearDeadline(); emit('open', {}); resolve(null)
        })
        socket.addEventListener('message', (event: { data: unknown }) => { if (!stopped && opened && transport === socket) emit('message', { data: event.data }) })
        socket.addEventListener('error', (event: { error?: unknown }) => {
          if (stopped || transport !== socket) return
          if (opened) fail()
          else resolve(event.error ?? new Error('弹幕网络连接失败'))
        })
        socket.addEventListener('close', (event: { code?: number; wasClean?: boolean }) => {
          if (stopped || transport !== socket) return
          if (!opened) { resolve(new Error('弹幕连接建立失败')); return }
          stopped = true; release()
          emit('close', { code: event.code, wasClean: event.wasClean, reason: '弹幕连接已断开' })
        })
      })
      if (stopped || opened) return
      const previous = transport
      transport = undefined
      try { previous?.close() } catch { /* The failed handshake may already be closed. */ }
      release()
      if (index + 1 >= routes.length || !isProxyConnectFailure(attempt)) throw attempt
    }
  })().catch(fail)
  return facade
}
