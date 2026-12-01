import { routeCandidates, routeUsesRemoteDns, type NetworkContext, type NetworkRoute } from '../networkPolicy'
import { abortable, cancelled } from './actionHttp'

export type MessageSocketEvent = { data?: unknown; code?: number }
export type MessageSocketListener = (event: MessageSocketEvent) => void
export interface DouyuMessageSocket {
  readonly readyState?: number
  binaryType?: string
  send(data: Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: MessageSocketListener): void
  removeEventListener(type: string, listener: MessageSocketListener): void
  /** The default transport forcefully releases its worker and underlying socket. */
  terminate?(): void | Promise<unknown>
}

type GatewayConnection<T> = {
  endpoint: string
  network: NetworkContext
  signal: AbortSignal
  deadline: number
  resolve: (host: string, signal: AbortSignal) => Promise<readonly string[]>
  createSocket: (url: string, addresses: readonly string[], route: NetworkRoute) => DouyuMessageSocket
  exchange: (socket: DouyuMessageSocket) => Promise<T>
}

function onSocketOpen<T>(socket: DouyuMessageSocket, signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.removeEventListener('open', open)
      socket.removeEventListener('error', fail)
      socket.removeEventListener('close', fail)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => { cleanup(); reject(cancelled()) }
    const fail = () => { cleanup(); reject(new Error('Douyu gateway connection failed')) }
    const open = () => {
      cleanup()
      // Install the exchange listeners during the open event so an immediate close is observed.
      try { resolve(start()) } catch (error) { reject(error) }
    }
    socket.addEventListener('open', open)
    socket.addEventListener('error', fail)
    socket.addEventListener('close', fail)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else if (socket.readyState === 1) open()
    else if (socket.readyState === 2 || socket.readyState === 3) fail()
  })
}

export async function connectGatewaySocket<T>(options: GatewayConnection<T>): Promise<T> {
  const { endpoint, network, signal, deadline, resolve, createSocket, exchange } = options
  const routes = routeCandidates(await abortable(network.route(endpoint), signal)).filter(route => route.kind !== 'unsupported')
  const host = new URL(endpoint).hostname
  let lastError: unknown = new Error('No supported Douyu gateway route')
  for (const [index, route] of routes.entries()) {
    if (signal.aborted) throw cancelled()
    let socket: DouyuMessageSocket | undefined
    let opened = false
    const remainingRoutes = routes.length - index
    const timeout = new AbortController()
    // A stalled first candidate must leave time for the later PAC candidates.
    const timer = remainingRoutes > 1
      ? setTimeout(() => timeout.abort(), Math.max(1, Math.floor((deadline - performance.now()) / remainingRoutes)))
      : undefined
    const attemptSignal = timer === undefined ? signal : AbortSignal.any([signal, timeout.signal])
    try {
      const addresses = routeUsesRemoteDns(route) ? [] : await abortable(resolve(host, attemptSignal), attemptSignal)
      if (attemptSignal.aborted) throw cancelled()
      const attempt = socket = createSocket(endpoint, addresses, route)
      attempt.binaryType = 'arraybuffer'
      return await onSocketOpen(attempt, attemptSignal, () => {
        opened = true
        clearTimeout(timer)
        return exchange(attempt)
      })
    } catch (error) {
      if (opened) throw error
      lastError = error
    } finally {
      clearTimeout(timer)
      if (socket) {
        try { socket.close(1000, 'Gateway operation ended') } catch { /* Termination owns final cleanup. */ }
        try { await socket.terminate?.() } catch { /* Never expose transport details. */ }
      }
    }
  }
  if (signal.aborted) throw cancelled()
  throw lastError
}
