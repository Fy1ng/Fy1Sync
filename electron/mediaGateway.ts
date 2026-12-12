/** FFmpeg reads opaque loopback capabilities; only safeFetch reaches remote media. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'
import type { ProxyConfig } from '../server/config'
import { MediaRegistry } from '../server/mediaProxy'
import { classifyNetworkFailure, type StreamFailure } from '../server/networkFailure'
import type { NetworkContext } from '../server/networkPolicy'
import type { MediaAccess } from '../server/mediaAccess'
import { detectTwitchCommercialBreak } from '../server/platforms/twitchCommercial'
import type { Resolver } from '../server/safeFetch'
import { isAppOrigin } from './security'

export interface MediaGatewayOptions { fetchImpl?: typeof fetch; resolve?: Resolver }
export interface GatewayInput {
  url: string
  proxyUrl: string
  readFailure: () => StreamFailure | undefined
  /** Main-only cumulative observed media bytes for this input and its HLS children. */
  readBytes: () => number
  /** Whether the latest media playlist on this input's context is in a stitched commercial break. */
  readCommercialBreak: () => boolean
  release: () => void
}
interface Listener { server: Server; registry: MediaRegistry; origin: string; host: string }
const CAPABILITY = /^\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Browser metadata can reject a foreign page; absent metadata remains valid for FFmpeg. */
function allowsBrowserRequest(request: IncomingMessage, origin: string): boolean {
  const source = request.headers.origin
  if (source !== undefined && source !== 'app://app' && source !== origin) return false
  const site = request.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false
  const referrer = request.headers.referer
  if (referrer !== undefined) {
    if (typeof referrer !== 'string') return false
    try {
      const url = new URL(referrer)
      if (url.username || url.password || (!isAppOrigin(referrer) && url.origin !== origin)) return false
    } catch { return false }
  }
  return true
}

export class MediaGateway {
  private starting?: Promise<Listener>
  private closed = false
  private readonly requests = new Set<AbortController>()
  private readonly failures = new WeakMap<NetworkContext, { failure: StreamFailure; seq: number }>()
  private readonly byteCounts = new WeakMap<NetworkContext, number>()
  private readonly commercialBreaks = new WeakMap<NetworkContext, boolean>()
  constructor(private readonly config: ProxyConfig, private readonly options: MediaGatewayOptions = {}) {}

  async register(url: string, headers: Record<string, string> | undefined, network: NetworkContext, access?: MediaAccess): Promise<GatewayInput> {
    if (this.closed) throw new Error('媒体转发服务已关闭')
    const listener = await this.start()
    if (this.closed) throw new Error('媒体转发服务已关闭')
    // Isolate diagnostics per FFmpeg input while preserving its frozen route decisions.
    const lifetime = new AbortController()
    const inputNetwork: NetworkContext = {
      route: (target, options) => network.route(target, options),
      media: network.media,
      youtubeTrust: network.youtubeTrust,
      signal: network.signal ? AbortSignal.any([network.signal, lifetime.signal]) : lifetime.signal,
    }
    return {
      url: listener.registry.register(url, headers ? { ...headers } : undefined, inputNetwork, access),
      // The upstream policy belongs to the Node gateway, never FFmpeg's environment.
      proxyUrl: '',
      readFailure: () => { const recorded = this.failures.get(inputNetwork); return recorded ? { ...recorded.failure } : undefined },
      readBytes: () => this.byteCounts.get(inputNetwork) ?? 0,
      readCommercialBreak: () => this.commercialBreaks.get(inputNetwork) === true,
      release: () => lifetime.abort(),
    }
  }

  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const request of this.requests) request.abort()
    if (!this.starting) return
    const listener = await this.starting.catch(() => undefined)
    if (!listener) return
    await listener.registry.dispose()
    await new Promise<void>(resolve => {
      listener.server.close(() => resolve())
      listener.server.closeAllConnections()
    })
  }

  private start(): Promise<Listener> {
    if (this.starting) return this.starting
    const pending = new Promise<Listener>((resolve, reject) => {
      let listener: Listener
      let settled = false
      const server = createServer((request, response) => { void this.handle(listener, request, response) })
      server.maxHeadersCount = 32
      server.keepAliveTimeout = 30_000
      server.headersTimeout = 35_000
      server.requestTimeout = 40_000
      const failed = () => {
        if (settled) return
        settled = true
        if (this.starting === pending) this.starting = undefined
        server.close()
        reject(new Error('无法启动本地媒体转发服务'))
      }
      server.once('error', failed)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', failed)
        // Retain an error listener after startup so runtime socket/accept errors cannot crash main.
        server.on('error', () => {})
        const address = server.address()
        if (!address || typeof address === 'string') { failed(); return }
        const host = `127.0.0.1:${address.port}`
        const origin = `http://${host}`
        const registry = new MediaRegistry({
          config: this.config, ...this.options, publicOrigin: origin,
          onFailure: (failure, network, meta) => {
            if (!network) return
            this.failures.set(network, { failure: { ...failure }, seq: meta?.seq ?? Number.MAX_SAFE_INTEGER })
          },
          onBytes: (bytes, network, meta) => {
            if (!network || bytes <= 0) return
            this.byteCounts.set(network, Math.min(Number.MAX_SAFE_INTEGER, (this.byteCounts.get(network) ?? 0) + bytes))
            // Clear stale failures only once a subsequent successful media response delivers
            // real bytes, so an earlier recovered 404/glitch cannot mask a later exit cause
            // while leftover chunks from an older in-flight stream never wipe a newer failure.
            const recorded = this.failures.get(network)
            if (recorded && (meta === undefined || meta.responseSeq > recorded.seq)) {
              this.failures.delete(network)
            }
          },
          onPlaylist: ({ body }, network) => {
            if (!network) return
            const active = detectTwitchCommercialBreak(body)
            if (active !== null) this.commercialBreaks.set(network, active)
          },
        })
        listener = { server, registry, origin, host }
        settled = true
        resolve(listener)
      })
    })
    this.starting = pending
    return pending
  }

  private async handle(listener: Listener, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const stop = (status: number) => { response.writeHead(status, { 'cache-control': 'no-store' }); response.end() }
    if (this.closed) { stop(503); return }
    const hosts = request.rawHeaders.filter((_value, index) => index % 2 === 0 && request.rawHeaders[index]!.toLowerCase() === 'host')
    if (hosts.length !== 1 || request.headers.host !== listener.host || !request.url || !CAPABILITY.test(request.url)) {
      stop(403); return
    }
    if (!allowsBrowserRequest(request, listener.origin)) { stop(403); return }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.setHeader('allow', 'GET, HEAD'); stop(405); return
    }
    const controller = new AbortController()
    this.requests.add(controller)
    const abort = () => controller.abort()
    const close = () => { if (!response.writableFinished) abort() }
    request.once('aborted', abort)
    response.once('close', close)
    let source: Response | undefined
    try {
      const headers = new Headers()
      for (const name of ['range', 'accept', 'if-none-match']) {
        const value = request.headers[name]
        if (typeof value === 'string') headers.set(name, value)
      }
      source = await listener.registry.handle(new Request(`app://app${request.url}`, { method: request.method, headers, signal: controller.signal }))
      if (controller.signal.aborted) { await source.body?.cancel().catch(() => {}); return }
      response.statusCode = source.status
      source.headers.forEach((value, name) => response.setHeader(name, value))
      if (!source.body || request.method === 'HEAD') {
        await source.body?.cancel().catch(() => {})
        response.end()
      } else {
        await pipeline(Readable.fromWeb(source.body as NodeReadableStream<Uint8Array>), response, { signal: controller.signal })
      }
    } catch (error) {
      if (!controller.signal.aborted && !response.headersSent) {
        // Registry records the structured cause. Never send caught diagnostics locally.
        stop(classifyNetworkFailure(error).stage === 'http' ? 502 : 503)
      } else response.destroy()
      await source?.body?.cancel().catch(() => {})
    } finally {
      controller.abort()
      this.requests.delete(controller)
      request.removeListener('aborted', abort)
      response.removeListener('close', close)
    }
  }
}
