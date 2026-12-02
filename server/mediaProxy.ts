/** Opaque, bounded media capabilities. Only main-resolved URLs enter this registry. */
import { createHash, randomUUID } from 'node:crypto'
import { mediaRequestPolicy, type ProxyConfig } from './config'
import { mediaChild, mediaEntry, type MediaAccess, type MediaAccessScope } from './mediaAccess'
import { rewritePlaylist, shouldRewrite } from './hlsRewrite'
import type { NetworkContext } from './networkPolicy'
import { classifyNetworkFailure, httpFailure, StreamFailureError, type StreamFailure } from './networkFailure'
import { hasSensitiveHeaders, PinnedDispatcherPool, ProxyError, safeFetch, type Resolver } from './safeFetch'
import { mediaUrlCredentials, withoutSourceCredentials } from './mediaCredentials'

export const MEDIA_ORIGIN = 'app://app'
const MAX_PLAYLIST_BYTES = 4 * 1_048_576
const MAX_RESOURCES = 8192
const MAX_PLAYLIST_URIS = 16_384
const MAX_RETAINED_RESOURCES = 65_536
const TTL_MS = 10 * 60_000
const MAX_UPSTREAM_RETRIES = 2
const PREFETCH_SEGMENT_COUNT = 3
const PREFETCH_MAX_INFLIGHT = 4
const PREFETCH_MAX_SEGMENT_BYTES = 16 * 1_048_576
const PREFETCH_MAX_TOTAL_BYTES = 64 * 1_048_576
const PREFETCH_TTL_MS = 15_000
const MAX_SEEN_SEGMENTS = 1024
const TRANSIENT_UPSTREAM_STATUSES = new Set([500, 502, 503, 504])
const TRANSIENT_SOCKET_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'ERR_SOCKET_CLOSED', 'ERR_STREAM_PREMATURE_CLOSE'])
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']
class MediaCapacityError extends Error {}
export interface MediaDeps {
  config: ProxyConfig
  resolve?: Resolver
  fetchImpl?: typeof fetch
  now?: () => number
  network?: NetworkContext
  publicOrigin?: string
  maxResources?: number
  onFailure?: (failure: StreamFailure, network?: NetworkContext) => void
  /** Observed media bytes delivered to the consumer, excluding rewritten playlists. */
  onBytes?: (bytes: number, network?: NetworkContext) => void
  /** Decoded HLS playlist body before URI rewriting, scoped to the request's network context. */
  onPlaylist?: (playlist: { url: string | URL; body: string }, network?: NetworkContext) => void
}
type Resource = { url: string; touched: number; headers?: Record<string,string>; network?: NetworkContext; access: MediaAccess; identity: string; children: Set<string>; readers: number }
type PrefetchedPayload = { status: number; headers: Headers; bytes: Uint8Array<ArrayBuffer> }
type PrefetchEntry = {
  controller: AbortController
  expires: number
  bytes: number
  promise: Promise<PrefetchedPayload | null>
}

export class MediaRegistry {
  private readonly resources = new Map<string, Resource>()
  private readonly ids = new Map<string, string>()
  private readonly pool = new PinnedDispatcherPool({ maxEntries: 16, connections: 6, allowH2: true })
  private readonly requests = new Set<AbortController>()
  private readonly roots = new Set<string>()
  private readonly owners = new Map<AbortSignal, { ids: Set<string>; abort: () => void }>()
  private readonly maxResources: number
  private readonly prefetched = new Map<string, PrefetchEntry>()
  private readonly prefetchedSeen = new Set<string>()
  private prefetchedBytes = 0
  private prefetchedInflightBytes = 0
  private prefetchedInflight = 0
  private closed = false
  constructor(private readonly deps: MediaDeps) {
    if (deps.maxResources !== undefined && (!Number.isSafeInteger(deps.maxResources) || deps.maxResources < 1)) throw new Error('Invalid media memory capacity')
    this.maxResources = Math.min(deps.maxResources ?? MAX_RESOURCES, MAX_RETAINED_RESOURCES)
  }
  register = (raw: string, headers?: Record<string,string>, network?: NetworkContext, access?: MediaAccess): string =>
    this.registerResource(raw, headers, network, access, true)

  private registerResource(
    raw: string,
    headers: Record<string,string> | undefined,
    network: NetworkContext | undefined,
    access: MediaAccess | undefined,
    root = false,
    batch?: { now: number; createdIds: Set<string> },
  ): string {
    if (this.closed) throw new Error('媒体读取服务已关闭')
    // Only extract user:pass@ credentials from caller-registered root URLs, never from playlist children.
    const prepared = root && network?.media ? mediaUrlCredentials(raw, headers) : undefined
    const url = prepared?.url ?? new URL(raw)
    if (prepared && Object.keys(prepared.headers).length) headers = prepared.headers
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('不支持的媒体地址')
    url.hash = ''
    const value = url.toString()
    const resolvedAccess = access ?? mediaEntry(value)
    const identity = JSON.stringify([value, headers, this.contextId(network), resolvedAccess.entry ? 'entry' : this.scopeId(resolvedAccess.scope)])
    const now = batch?.now ?? this.now()
    if (!batch) this.prune(now)
    const existing = this.ids.get(identity)
    if (existing) {
      const resource = this.resources.get(existing)!
      this.touch(existing, resource, now)
      if (root && network?.signal && !network.signal.aborted) this.roots.add(existing)
      return `${this.deps.publicOrigin ?? MEDIA_ORIGIN}/media/${existing}`
    }
    if (!batch && this.resources.size >= this.maxResources) {
      this.evictForCapacity(this.maxResources - 1)
      if (this.resources.size >= this.maxResources) throw new MediaCapacityError('Media registry memory capacity exhausted')
    }
    const id = randomUUID()
    this.ids.set(identity, id)
    this.resources.set(id, { url: value, touched: now, headers, network, access: resolvedAccess, identity, children: new Set(), readers: 0 })
    batch?.createdIds?.add(id)
    if (network?.signal) {
      const signal = network.signal
      let owner = this.owners.get(signal)
      if (!owner) {
        const ids = new Set<string>()
        const abort = () => { for (const owned of ids) this.remove(owned); this.owners.delete(signal) }
        owner = { ids, abort }; this.owners.set(signal, owner)
        signal.addEventListener('abort', abort, { once: true })
      }
      owner.ids.add(id)
      if (root && !signal.aborted) this.roots.add(id)
      if (signal.aborted) owner.abort()
    }
    return `${this.deps.publicOrigin ?? MEDIA_ORIGIN}/media/${id}`
  }
  private touch(id: string, resource: Resource, now: number): void {
    resource.touched = now
    this.resources.delete(id)
    this.resources.set(id, resource)
  }
  private evictForCapacity(targetSize: number, replacement?: { owner: Resource; children: Set<string> }): void {
    if (this.resources.size <= targetSize) return
    const protectedIds = this.protectedResources(replacement)
    if (replacement && protectedIds.size > MAX_RETAINED_RESOURCES) {
      throw new MediaCapacityError('Media registry memory capacity exhausted')
    }
    for (const id of this.resources.keys()) {
      if (this.resources.size <= targetSize) break
      if (!protectedIds.has(id)) this.remove(id)
    }
  }
  private readonly contextIds = new WeakMap<NetworkContext, number>()
  private readonly scopeIds = new WeakMap<MediaAccessScope, number>()
  private nextScopeId = 0
  private nextContextId = 0
  private contextId(value?: NetworkContext): number {
    if (!value) return 0
    let id = this.contextIds.get(value)
    if (!id) { id = ++this.nextContextId; this.contextIds.set(value, id) }
    return id
  }
  private scopeId(scope: MediaAccessScope): number {
    let id = this.scopeIds.get(scope)
    if (!id) { id = ++this.nextScopeId; this.scopeIds.set(scope, id) }
    return id
  }
  clear(): void {
    for (const controller of this.requests) controller.abort()
    for (const [signal, owner] of this.owners) signal.removeEventListener('abort', owner.abort)
    for (const id of [...this.prefetched.keys()]) this.dropPrefetch(id)
    this.prefetchedSeen.clear()
    this.owners.clear(); this.roots.clear(); this.resources.clear(); this.ids.clear()
  }

  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const controller of this.requests) controller.abort()
    this.clear()
    await this.pool.dispose()
  }

  async handle(request: Request): Promise<Response> {
    if (this.closed) return errorResponse(503, 'media-disabled', '媒体读取服务已关闭')
    if (!['GET', 'HEAD'].includes(request.method)) return errorResponse(405, 'bad-method', '仅支持读取媒体')
    const url = new URL(request.url)
    if (url.protocol !== 'app:' || url.hostname !== 'app' || url.port || url.search || url.username || url.password) return errorResponse(403, 'unregistered-media', '媒体未登记')
    this.prune(this.now())
    const match = /^\/media\/([0-9a-f-]{36})$/.exec(url.pathname)
    const resourceId = match ? match[1]! : undefined
    const resource = resourceId ? this.resources.get(resourceId) : undefined
    if (!resource || !resourceId) return errorResponse(404, 'unregistered-media', '媒体未登记或已过期')
    this.touch(resourceId, resource, this.now())
    if (!this.deps.config.enabled) return errorResponse(503, 'media-disabled', '远程媒体读取已关闭')
    const controller = new AbortController()
    resource.readers++
    this.requests.add(controller)
    const abort = () => controller.abort()
    request.signal.addEventListener('abort', abort, { once: true })
    if (request.signal.aborted) controller.abort()
    const timeoutAbort = () => controller.abort(new DOMException('媒体读取超时', 'TimeoutError'))
    const configuredTimeout = (resource.network ?? this.deps.network)?.media?.requestTimeoutMs
    const timeoutMs = configuredTimeout === undefined ? this.deps.config.requestTimeoutMs
      : configuredTimeout > 0 ? configuredTimeout : 20_000
    let timeout = timeoutMs > 0 ? setTimeout(timeoutAbort, timeoutMs) : undefined
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true; resource.readers--
      clearTimeout(timeout); request.signal.removeEventListener('abort', abort); this.requests.delete(controller)
    }
    let upstream: Response | undefined
    const notifyFailure = (error: unknown) => {
      if (request.signal.aborted) return
      this.deps.onFailure?.(classifyNetworkFailure(controller.signal.reason?.name === 'TimeoutError' ? controller.signal.reason : error), resource.network ?? this.deps.network)
    }
    const notifyBytes = (bytes: number) => this.deps.onBytes?.(bytes, resource.network ?? this.deps.network)
    try {
      if (request.method === 'GET' && !request.headers.get('range') && !request.headers.get('if-none-match')) {
        const cached = await this.consumePrefetch(resourceId, controller.signal)
        if (cached) {
          cleanup()
          try { notifyBytes(cached.bytes.byteLength) } catch { /* Metrics cannot interrupt media delivery. */ }
          return new Response(cached.bytes, { status: cached.status, headers: cached.headers })
        }
      }
      const knownPlaylist = request.method === 'GET' && shouldRewrite(resource.url, null)
      const headers: Record<string, string> = {
        'user-agent': 'StreamSyncer/0.1 (+desktop)',
        // Allow gzip/br compression for HLS playlists while keeping binary segments uncompressed for byte ranges.
        'accept-encoding': knownPlaylist ? 'gzip, deflate, br' : 'identity',
      }
      for (const name of ['range', 'accept', 'if-none-match']) {
        const value = request.headers.get(name)
        if (value) headers[name] = value
      }
      const host = new URL(resource.url).hostname
      if (/(^|\.)(douyucdn[23]?\.cn|dyscdn\.com|douyu\.com)$/i.test(host)) headers.referer = 'https://www.douyu.com/'
      if (/(^|\.)(bilivideo\.com|hdslb\.com)$/i.test(host)) headers.referer = 'https://live.bilibili.com/'
      if (/(^|\.)huya\.com$/i.test(host)) headers.referer = 'https://www.huya.com/'
      for (const [name, value] of Object.entries(resource.headers ?? {})) {
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing]
        }
        headers[name] = value
      }
      // FFmpeg probes HTTP inputs with Range. Playlists need a complete body so
      // every nested URL can be replaced before reaching the local consumer.
      if (knownPlaylist) delete headers.range
      const connectionScope = JSON.stringify([this.contextId(resource.network ?? this.deps.network),
        createHash('sha256').update(JSON.stringify(Object.entries(resource.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')])
      const fetchResource = (usePool: boolean) => safeFetch(resource.url, mediaRequestPolicy(this.deps.config), {
        method: request.method, headers, signal: controller.signal, resolve: this.deps.resolve, fetchImpl: this.deps.fetchImpl, network: resource.network ?? this.deps.network,
        mediaAccess: resource.access, ...(usePool ? { dispatcherPool: this.pool, connectionScope } : {}),
      })
      const fetchWithRetry = async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            // Attempt 0 reuses the connection pool; retries bypass it to avoid stale sockets.
            const fetched = await fetchResource(attempt === 0)
            if (TRANSIENT_UPSTREAM_STATUSES.has(fetched.response.status)
              && attempt < MAX_UPSTREAM_RETRIES && !controller.signal.aborted) {
              await fetched.response.body?.cancel().catch(() => {})
              await abortableDelay(150 * (attempt + 1), controller.signal)
              continue
            }
            return fetched
          } catch (error) {
            if (attempt >= MAX_UPSTREAM_RETRIES || controller.signal.aborted || !isRetryableUpstreamError(error)) throw error
            await abortableDelay(attempt === 0 ? 0 : 150 * attempt, controller.signal)
          }
        }
      }
      let result = await fetchWithRetry()
      upstream = result.response
      let upstreamBody: ReadableStream<Uint8Array> | null = upstream.body
      let playlist = false
      if (request.method === 'GET' && upstream.ok && upstreamBody) {
        let sniffed = await sniffPlaylist(upstreamBody)
        upstreamBody = sniffed.body
        if (sniffed.playlist && upstream.status === 206 && headers.range) {
          await upstreamBody.cancel().catch(() => {})
          delete headers.range
          result = await fetchWithRetry()
          upstream = result.response
          if (upstream.body) {
            sniffed = await sniffPlaylist(upstream.body)
            upstreamBody = sniffed.body
          } else { upstreamBody = null; sniffed.playlist = false }
        }
        playlist = sniffed.playlist && upstream.ok
        if (playlist && upstream.status === 206) {
          await upstreamBody?.cancel().catch(() => {})
          throw new ProxyError('upstream-failed', '媒体服务器未返回完整的 HLS 播放列表', 502)
        }
      }
      if (!upstream.ok) notifyFailure(new StreamFailureError(httpFailure(upstream.status, undefined, 'media')))
      const outgoing = new Headers({ 'cache-control': 'no-store' })
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers.get(name)
        if (value !== null) outgoing.set(name, value)
      }
      if (upstream.headers.has('content-encoding')) outgoing.delete('content-length')
      if (request.method === 'HEAD' || !upstreamBody || [204, 205, 304].includes(upstream.status)) {
        await upstreamBody?.cancel()
        cleanup()
        return new Response(null, { status: upstream.status, headers: outgoing })
      }
      const type = upstream.headers.get('content-type') ?? ''
      if (playlist) {
        const bytes = await readBounded(upstreamBody, MAX_PLAYLIST_BYTES)
        const body = new TextDecoder().decode(bytes)
        if (shouldRewrite(result.finalUrl, type, body)) {
          try { this.deps.onPlaylist?.({ url: result.finalUrl, body }, resource.network ?? this.deps.network) } catch { /* Diagnostics cannot interrupt media delivery. */ }
          const rewriteNow = this.now()
          this.prune(rewriteNow)
          const resourceOrigin = new URL(resource.url).origin
          const redirectedCrossOrigin = result.finalUrl.origin !== resourceOrigin
          const nextChildren = new Set<string>()
          const segmentIds: string[] = []
          const batch = { now: rewriteNow, createdIds: new Set<string>() }
          let uriCount = 0
          let rewritten: string
          try {
            rewritten = rewritePlaylist(body, { baseUrl: result.finalUrl, register: raw => {
              if (++uriCount > MAX_PLAYLIST_URIS) throw new RangeError('playlist URI limit')
              // Never boomerang original credentials back to resourceOrigin through a cross-origin redirector.
              const crossOrigin = redirectedCrossOrigin || new URL(raw).origin !== resourceOrigin
              if (crossOrigin && hasSensitiveHeaders(resource.headers) && !resource.network?.media) throw new ProxyError('cross-origin-credentials', '禁止将平台登录信息发送到其他来源', 403)
              const childHeaders = crossOrigin ? withoutSourceCredentials(resource.headers) : resource.headers
              const capability = this.registerResource(raw, childHeaders, resource.network, mediaChild(resource.access), false, batch)
              const id = capability.slice(capability.lastIndexOf('/') + 1)
              nextChildren.add(id)
              if (!shouldRewrite(raw, null)) segmentIds.push(id)
              return capability
            } })
            // Scan once after staging the whole batch, when all reused children are known.
            this.evictForCapacity(this.maxResources, { owner: resource, children: nextChildren })
            resource.children = nextChildren
          } catch (error) {
            for (const id of batch.createdIds) this.remove(id)
            throw error
          }
          cleanup()
          if (this.deps.publicOrigin && /^#EXTINF:/m.test(body) && !/^#EXT-X-ENDLIST/m.test(body)) {
            this.prefetchLiveSegments(segmentIds)
          }
          outgoing.set('content-type', 'application/vnd.apple.mpegurl; charset=utf-8')
          outgoing.set('content-length', String(Buffer.byteLength(rewritten)))
          outgoing.delete('content-range')
          outgoing.delete('etag')
          return new Response(rewritten, { status: 200, headers: outgoing })
        }
        cleanup()
        outgoing.set('content-length', String(bytes.byteLength))
        try { notifyBytes(bytes.byteLength) } catch { /* Metrics cannot interrupt media delivery. */ }
        return new Response(bytes, { status: upstream.status, headers: outgoing })
      }
      const reader = upstreamBody.getReader()
      const idleTimeoutMs = timeoutMs
      // Continuous FLV has no end-of-body. Limit upstream inactivity only while
      // awaiting bytes; downstream backpressure must not consume that budget.
      clearTimeout(timeout)
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
      let downstreamCancelled = false
      let streamEnded = false
      const releaseReader = () => { void reader.cancel().catch(() => {}) }
      const onStreamAbort = () => {
        clearTimeout(timeout)
        releaseReader()
        if (!downstreamCancelled && !streamEnded) {
          streamEnded = true
          notifyFailure(controller.signal.reason ?? new Error('媒体读取中断'))
          cleanup()
          try { streamController?.error(new Error('媒体读取中断')) } catch { /* Stream already closed or errored. */ }
        } else {
          cleanup()
        }
      }
      controller.signal.addEventListener('abort', onStreamAbort, { once: true })
      const finishStream = () => {
        controller.signal.removeEventListener('abort', onStreamAbort)
        cleanup()
      }
      if (controller.signal.aborted) {
        onStreamAbort()
      }
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          streamController = ctrl
          if (streamEnded) {
            try { ctrl.error(new Error('媒体读取中断')) } catch { /* Already errored. */ }
          }
        },
        async pull(stream) {
          if (streamEnded || controller.signal.aborted) {
            if (!streamEnded) {
              streamEnded = true
              releaseReader()
              finishStream()
              try { stream.error(new Error('媒体读取中断')) } catch { /* Already closed. */ }
            }
            return
          }
          timeout = idleTimeoutMs > 0 ? setTimeout(timeoutAbort, idleTimeoutMs) : undefined
          try {
            const chunk = await reader.read()
            clearTimeout(timeout)
            if (streamEnded || controller.signal.aborted) {
              if (!streamEnded) {
                streamEnded = true
                releaseReader()
                finishStream()
                try { stream.error(new Error('媒体读取中断')) } catch { /* Already closed. */ }
              }
              return
            }
            if (chunk.done) {
              streamEnded = true
              finishStream()
              stream.close()
            } else {
              try { notifyBytes(chunk.value.byteLength) } catch { /* Metrics cannot interrupt media delivery. */ }
              stream.enqueue(chunk.value)
            }
          } catch (error) {
            clearTimeout(timeout)
            releaseReader()
            if (!streamEnded) {
              streamEnded = true
              notifyFailure(error)
              finishStream()
              try { stream.error(new Error('媒体读取中断')) } catch { /* Already errored. */ }
            }
          }
        },
        async cancel() {
          downstreamCancelled = true
          streamEnded = true
          controller.signal.removeEventListener('abort', onStreamAbort)
          controller.abort()
          cleanup()
          await reader.cancel().catch(() => {})
        },
      })
      return new Response(body, { status: upstream.status, headers: outgoing })
    } catch (error) {
      notifyFailure(error)
      const timedOut = controller.signal.aborted
      controller.abort()
      await upstream?.body?.cancel().catch(() => {})
      cleanup()
      if (error instanceof ProxyError) return errorResponse(error.status, error.reason, classifyNetworkFailure(error).message)
      if (error instanceof MediaCapacityError) return errorResponse(503, 'media-capacity', '媒体登记内存容量已用尽，请关闭不用的片源')
      if (error instanceof RangeError) return errorResponse(413, 'too-large', '媒体清单超过大小上限')
      return errorResponse(timedOut ? 504 : 502, timedOut ? 'upstream-timeout' : 'upstream-failed', '媒体读取失败')
    }
  }
  private now(): number { return this.deps.now?.() ?? Date.now() }
  private remove(id: string): void {
    this.dropPrefetch(id)
    this.prefetchedSeen.delete(id)
    const resource = this.resources.get(id)
    if (resource) this.ids.delete(resource.identity)
    this.resources.delete(id)
    this.roots.delete(id)
    if (resource?.network?.signal) this.owners.get(resource.network.signal)?.ids.delete(id)
  }
  private prune(now: number): void {
    this.prunePrefetch(now)
    const first = this.resources.entries().next()
    if (first.done || now - first.value[1].touched <= TTL_MS) return
    const protectedIds = this.protectedResources()
    const limit = this.resources.size
    for (let inspected = 0; inspected < limit; inspected++) {
      const head = this.resources.entries().next()
      if (head.done) break
      const [id, resource] = head.value
      if (now - resource.touched <= TTL_MS) break
      if (protectedIds.has(id)) {
        // Keep LRU order monotone by moving still-protected resources to the tail.
        this.touch(id, resource, now)
      } else {
        this.remove(id)
      }
    }
  }
  private dropPrefetch(id: string): void {
    const entry = this.prefetched.get(id)
    if (!entry) return
    this.prefetched.delete(id)
    this.prefetchedBytes = Math.max(0, this.prefetchedBytes - entry.bytes)
    entry.controller.abort()
  }
  private evictCompletedPrefetch(targetBytes: number): void {
    const budget = Math.max(0, targetBytes)
    while (this.prefetchedBytes > budget) {
      let oldestCompleted: string | undefined
      for (const [id, entry] of this.prefetched) {
        if (entry.bytes > 0) { oldestCompleted = id; break }
      }
      if (!oldestCompleted) break
      this.dropPrefetch(oldestCompleted)
    }
  }
  private prunePrefetch(now: number): void {
    for (const [id, entry] of this.prefetched) {
      if (entry.expires <= now) this.dropPrefetch(id)
    }
    this.evictCompletedPrefetch(PREFETCH_MAX_TOTAL_BYTES - this.prefetchedInflightBytes)
  }
  private async consumePrefetch(id: string, signal: AbortSignal): Promise<PrefetchedPayload | null> {
    this.prunePrefetch(this.now())
    const entry = this.prefetched.get(id)
    if (!entry) return null
    this.prefetched.delete(id)
    this.prefetchedBytes = Math.max(0, this.prefetchedBytes - entry.bytes)
    try {
      const result = await new Promise<PrefetchedPayload | null>((resolve) => {
        if (signal.aborted) {
          entry.controller.abort()
          resolve(null)
          return
        }
        const onAbort = () => {
          entry.controller.abort()
          resolve(null)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        void entry.promise.then(
          value => { signal.removeEventListener('abort', onAbort); resolve(value) },
          () => { signal.removeEventListener('abort', onAbort); resolve(null) },
        )
      })
      return signal.aborted ? null : result
    } catch { return null }
  }
  private prefetchLiveSegments(ids: string[]): void {
    if (this.closed || !ids.length) return
    const now = this.now()
    this.prunePrefetch(now)
    const candidates = ids.slice(-PREFETCH_SEGMENT_COUNT)
    for (const id of candidates) {
      if (this.prefetchedInflight >= PREFETCH_MAX_INFLIGHT
        || this.prefetchedBytes + this.prefetchedInflightBytes >= PREFETCH_MAX_TOTAL_BYTES) break
      if (this.prefetchedSeen.has(id) || this.prefetched.has(id)) continue
      const resource = this.resources.get(id)
      if (!resource || resource.network?.signal?.aborted) continue
      if (this.prefetchedSeen.size >= MAX_SEEN_SEGMENTS) {
        this.prefetchedSeen.delete(this.prefetchedSeen.values().next().value!)
      }
      this.prefetchedSeen.add(id)
      const controller = new AbortController()
      const network = resource.network ?? this.deps.network
      const configuredTimeout = network?.media?.requestTimeoutMs
      const timeoutMs = configuredTimeout === undefined ? this.deps.config.requestTimeoutMs
        : configuredTimeout > 0 ? configuredTimeout : 20_000
      const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined
      const onNetworkAbort = () => controller.abort()
      network?.signal?.addEventListener('abort', onNetworkAbort, { once: true })
      const entry: PrefetchEntry = { controller, expires: now + PREFETCH_TTL_MS, bytes: 0, promise: Promise.resolve(null) }
      const cleanupPrefetch = () => {
        clearTimeout(timer)
        network?.signal?.removeEventListener('abort', onNetworkAbort)
      }
      this.prefetchedInflight += 1
      entry.promise = (async (): Promise<PrefetchedPayload | null> => {
        let upstream: Response | undefined
        let inflightHeld = 0
        try {
          const headers: Record<string, string> = { 'user-agent': 'StreamSyncer/0.1 (+desktop)', 'accept-encoding': 'identity' }
          const host = new URL(resource.url).hostname
          if (/(^|\.)(douyucdn[23]?\.cn|dyscdn\.com|douyu\.com)$/i.test(host)) headers.referer = 'https://www.douyu.com/'
          if (/(^|\.)(bilivideo\.com|hdslb\.com)$/i.test(host)) headers.referer = 'https://live.bilibili.com/'
          if (/(^|\.)huya\.com$/i.test(host)) headers.referer = 'https://www.huya.com/'
          for (const [name, value] of Object.entries(resource.headers ?? {})) {
            for (const existing of Object.keys(headers)) {
              if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing]
            }
            headers[name] = value
          }
          const connectionScope = JSON.stringify([this.contextId(network),
            createHash('sha256').update(JSON.stringify(Object.entries(resource.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')])
          const fetched = await safeFetch(resource.url, mediaRequestPolicy(this.deps.config), {
            method: 'GET', headers, signal: controller.signal, resolve: this.deps.resolve, fetchImpl: this.deps.fetchImpl,
            network, mediaAccess: resource.access, dispatcherPool: this.pool, connectionScope,
          })
          upstream = fetched.response
          if (!upstream.ok || !upstream.body) {
            await upstream.body?.cancel().catch(() => {})
            if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
            return null
          }
          const declared = Number(upstream.headers.get('content-length'))
          if (Number.isFinite(declared) && declared > PREFETCH_MAX_SEGMENT_BYTES) {
            await upstream.body.cancel().catch(() => {})
            if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
            return null
          }
          const bytes = await readPrefetchBody(upstream.body, PREFETCH_MAX_SEGMENT_BYTES, chunkBytes => {
            inflightHeld += chunkBytes
            this.prefetchedInflightBytes += chunkBytes
            if (this.prefetchedBytes + this.prefetchedInflightBytes > PREFETCH_MAX_TOTAL_BYTES) {
              this.evictCompletedPrefetch(PREFETCH_MAX_TOTAL_BYTES - this.prefetchedInflightBytes)
              if (this.prefetchedBytes + this.prefetchedInflightBytes > PREFETCH_MAX_TOTAL_BYTES) {
                controller.abort()
                throw new RangeError('prefetch memory budget exceeded')
              }
            }
          }, assemblyBytes => {
            if (this.prefetchedBytes + this.prefetchedInflightBytes + assemblyBytes > PREFETCH_MAX_TOTAL_BYTES) {
              this.evictCompletedPrefetch(PREFETCH_MAX_TOTAL_BYTES - this.prefetchedInflightBytes - assemblyBytes)
              if (this.prefetchedBytes + this.prefetchedInflightBytes + assemblyBytes > PREFETCH_MAX_TOTAL_BYTES) {
                controller.abort()
                throw new RangeError('prefetch memory budget exceeded')
              }
            }
          })
          if (!bytes || controller.signal.aborted || this.closed) {
            if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
            return null
          }
          const outgoing = new Headers({ 'cache-control': 'no-store' })
          for (const name of RESPONSE_HEADERS) {
            const value = upstream.headers.get(name)
            if (value !== null) outgoing.set(name, value)
          }
          outgoing.set('content-length', String(bytes.byteLength))
          this.prefetchedInflightBytes = Math.max(0, this.prefetchedInflightBytes - inflightHeld)
          inflightHeld = 0
          if (this.prefetched.get(id) === entry) {
            entry.bytes = bytes.byteLength
            this.prefetchedBytes += bytes.byteLength
            this.prunePrefetch(this.now())
          }
          return { status: upstream.status, headers: outgoing, bytes }
        } catch {
          await upstream?.body?.cancel().catch(() => {})
          if (this.prefetched.get(id) === entry) this.dropPrefetch(id)
          return null
        } finally {
          if (inflightHeld > 0) {
            this.prefetchedInflightBytes = Math.max(0, this.prefetchedInflightBytes - inflightHeld)
          }
          this.prefetchedInflight = Math.max(0, this.prefetchedInflight - 1)
          cleanupPrefetch()
        }
      })()
      void entry.promise.catch(() => {})
      this.prefetched.set(id, entry)
    }
  }
  private protectedResources(replacement?: { owner: Resource; children: Set<string> }): Set<string> {
    const retained = new Set<string>()
    const pending = [...this.roots]
    for (const [id, resource] of this.resources) if (resource.readers > 0) pending.push(id)
    while (pending.length) {
      const id = pending.pop()!
      if (retained.has(id)) continue
      const resource = this.resources.get(id)
      if (!resource) continue
      retained.add(id)
      // Use the new children for the playlist being committed so superseded entries can be evicted.
      const children = resource === replacement?.owner ? replacement.children : resource.children
      for (const child of children) pending.push(child)
    }
    return retained
  }
}

/** Inspect a bounded prefix; mislabeled binary streams must not hit the playlist body cap. */
async function sniffPlaylist(body: ReadableStream<Uint8Array>): Promise<{ playlist: boolean; body: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const prefix: Uint8Array[] = []
  let sample = Buffer.alloc(0)
  let done = false
  let playlist = false
  try {
    while (sample.length < 512) {
      const chunk = await reader.read()
      if (chunk.done) { done = true; break }
      if (!chunk.value.byteLength) continue
      prefix.push(chunk.value)
      sample = Buffer.concat([sample, chunk.value.subarray(0, 512 - sample.length)])
      const text = new TextDecoder().decode(sample).replace(/^\uFEFF/, '').trimStart()
      if (text.startsWith('#EXTM3U')) { playlist = true; break }
      if (text && !'#EXTM3U'.startsWith(text) && ![0xef, 0xbb].includes(sample.at(-1)!)) break
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error }
  if (!playlist && sample.length >= 512 && '#EXTM3U'.startsWith(new TextDecoder().decode(sample).replace(/^\uFEFF/, '').trimStart())) {
    await reader.cancel().catch(() => {})
    throw new ProxyError('upstream-failed', '媒体响应头部超过可识别范围', 502)
  }
  let index = 0
  return { playlist, body: new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) { controller.enqueue(prefix[index++]!); return }
      if (done) { reader.releaseLock(); controller.close(); return }
      try {
        const next = await reader.read()
        if (next.done) { done = true; reader.releaseLock(); controller.close() }
        else controller.enqueue(next.value)
      } catch (error) { controller.error(error) }
    },
    async cancel(reason) { await reader.cancel(reason).catch(() => {}) },
  }) }
}

async function readPrefetchBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
  onChunk: (byteLength: number) => void,
  beforeAssemble: (totalBytes: number) => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let sample = Buffer.alloc(0)
  let sniffDone = false
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      const value = next.value
      if (!value.byteLength) continue
      total += value.byteLength
      if (total > limit) throw new RangeError('prefetch segment limit')
      onChunk(value.byteLength)
      if (!sniffDone) {
        sample = Buffer.concat([sample, value.subarray(0, 512 - sample.length)])
        const text = new TextDecoder().decode(sample).replace(/^\uFEFF/, '').trimStart()
        if (text.startsWith('#EXTM3U')) return null
        if (text && !'#EXTM3U'.startsWith(text) && ![0xef, 0xbb].includes(sample.at(-1)!)) sniffDone = true
        else if (sample.length >= 512) {
          if ('#EXTM3U'.startsWith(text)) return null
          sniffDone = true
        }
      }
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  if (chunks.length === 0) return new Uint8Array(0)
  const single = chunks.length === 1 ? chunks[0]! : undefined
  if (single && single.byteOffset === 0 && single.byteLength === single.buffer.byteLength && single.buffer instanceof ArrayBuffer) {
    return single as Uint8Array<ArrayBuffer>
  }
  beforeAssemble(total)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  chunks.length = 0
  return bytes
}

async function readBounded(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > limit) throw new RangeError('playlist limit')
      chunks.push(next.value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  if (chunks.length === 0) return new Uint8Array(0)
  const single = chunks.length === 1 ? chunks[0]! : undefined
  if (single && single.byteOffset === 0 && single.byteLength === single.buffer.byteLength && single.buffer instanceof ArrayBuffer) {
    return single as Uint8Array<ArrayBuffer>
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}
function isRetryableUpstreamError(error: unknown): boolean {
  if (error instanceof ProxyError) return false
  if (error instanceof StreamFailureError) {
    if (error.failure.stage === 'resolve' || error.failure.stage === 'http') return false
    if (['tls-certificate', 'tls-failed', 'proxy-rejected', 'socks4-unsupported', 'proxy-type-unsupported', 'dns-failed', 'connection-timeout'].includes(error.failure.code)) {
      return false
    }
  }
  const pending: unknown[] = [error]
  const seen = new Set<object>()
  let retryable = false
  while (pending.length && seen.size < 32) {
    const value = pending.shift()
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    const item = value as { name?: unknown; code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown; errors?: unknown; failure?: { detail?: unknown } }
    if (item.name === 'AbortError' || item.name === 'TimeoutError' || item.name === 'ProxyError') return false
    const code = typeof item.code === 'string' ? item.code : ''
    if (/CERT|TLS|SSL|AUTH|REJECT|SOCKS5_|PROXY_HANDSHAKE_TIMEOUT|ENOTFOUND|EAI_AGAIN|TIMEOUT|ETIMEDOUT/i.test(code)
      || item.status !== undefined || item.statusCode !== undefined) return false
    const message = typeof item.message === 'string' ? item.message : ''
    if (TRANSIENT_SOCKET_CODES.has(code)
      || /\b(?:ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED)\b|other side closed|socket hang up|connection reset|connection aborted|broken pipe/i.test(message)) {
      retryable = true
    }
    if (item.cause !== undefined) pending.push(item.cause)
    if (item.failure?.detail !== undefined) pending.push(item.failure.detail)
    if (Array.isArray(item.errors)) pending.push(...item.errors)
  }
  return retryable
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return signal.aborted ? Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) : Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status })
}
