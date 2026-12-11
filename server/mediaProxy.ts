/** Opaque, bounded media capabilities. Only main-resolved URLs enter this registry. */
import { createHash, randomUUID } from 'node:crypto'
import { mediaRequestPolicy, type ProxyConfig } from './config'
import { mediaChild, mediaEntry, type MediaAccess, type MediaAccessScope } from './mediaAccess'
import { rewritePlaylist, shouldRewrite, type HlsResourceKind } from './hlsRewrite'
import type { NetworkContext } from './networkPolicy'
import { classifyNetworkFailure, httpFailure, StreamFailureError, type StreamFailure } from './networkFailure'
import {
  hasSensitiveHeaders,
  PinnedDispatcherPool,
  ProxyError,
  safeFetch,
  type DirectSegmentBudget,
  type Resolver,
} from './safeFetch'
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
const SHARED_RESPONSE_CHUNK_BYTES = 64 * 1024
const SHARED_ERROR_BODY_LIMIT = 64 * 1024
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
  onFailure?: (failure: StreamFailure, network?: NetworkContext, meta?: { seq: number }) => void
  /** Observed media bytes delivered to the consumer, excluding rewritten playlists. */
  onBytes?: (bytes: number, network?: NetworkContext, meta?: { responseSeq: number }) => void
  /** Decoded HLS playlist body before URI rewriting, scoped to the request's network context. */
  onPlaylist?: (playlist: { url: string | URL; body: string }, network?: NetworkContext) => void
}
type Resource = { url: string; touched: number; headers?: Record<string,string>; network?: NetworkContext; access: MediaAccess; resourceKind: HlsResourceKind; identity: string; children: Set<string>; readers: number }
type PrefetchedPayload = {
  status: number
  ok: boolean
  headers: Headers
  bytes: Uint8Array<ArrayBuffer>
  responseSeq: number
  refs: number
  countedBytes: number
}
type SharedFallbackResult =
  | { kind: 'payload'; payload: PrefetchedPayload }
  | { kind: 'error'; error: unknown; timedOut: boolean }
  | { kind: 'bypass' }
type SharedFallback = {
  controller: AbortController
  waiters: number
  settled: boolean
  releaseHandoff?: () => void
  promise: Promise<SharedFallbackResult>
}
type PrefetchEntry = {
  controller: AbortController
  expires: number
  bytes: number
  waiters: number
  settled: boolean
  payload?: PrefetchedPayload
  releaseHandoff?: () => void
  fallback?: SharedFallback
  promise: Promise<PrefetchedPayload | null>
}
type ConsumedPrefetch =
  | { kind: 'payload'; payload: PrefetchedPayload; release: () => void }
  | { kind: 'error'; error: unknown; timedOut: boolean }
  | null

export class MediaRegistry {
  private readonly resources = new Map<string, Resource>()
  private readonly ids = new Map<string, string>()
  private readonly pool = new PinnedDispatcherPool({ maxEntries: 16, connections: 6, allowH2: true })
  private readonly requests = new Set<AbortController>()
  private readonly roots = new Set<string>()
  private readonly owners = new Map<AbortSignal, { ids: Set<string>; abort: () => void }>()
  private readonly maxResources: number
  private readonly prefetched = new Map<string, PrefetchEntry>()
  private readonly sharedFallbacks = new Map<string, SharedFallback>()
  private readonly prefetchedSeen = new Set<string>()
  private prefetchedBytes = 0
  private prefetchedInflightBytes = 0
  private prefetchedDeliveryBytes = 0
  private directFallbackBytes = 0
  private prefetchedInflight = 0
  private eventSeq = 0
  private closed = false
  private readonly directSegmentBudget: DirectSegmentBudget = {
    maxSingleBytes: PREFETCH_MAX_SEGMENT_BYTES,
    reserve: (bytes: number): boolean => {
      if (bytes <= 0) return true
      if (bytes > PREFETCH_MAX_SEGMENT_BYTES || !this.ensureBufferBudget(bytes)) return false
      this.directFallbackBytes += bytes
      return true
    },
    release: (bytes: number): void => {
      if (bytes <= 0) return
      this.directFallbackBytes = Math.max(0, this.directFallbackBytes - bytes)
    },
  }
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
    resourceKind: HlsResourceKind = 'other',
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
    const identity = JSON.stringify([value, headers, this.contextId(network), resolvedAccess.entry ? 'entry' : this.scopeId(resolvedAccess.scope), resourceKind])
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
    this.resources.set(id, { url: value, touched: now, headers, network, access: resolvedAccess, resourceKind, identity, children: new Set(), readers: 0 })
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
    for (const id of [...this.sharedFallbacks.keys()]) this.dropSharedFallback(id)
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
    let timeout: ReturnType<typeof setTimeout> | undefined
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true; resource.readers--
      clearTimeout(timeout); request.signal.removeEventListener('abort', abort); this.requests.delete(controller)
    }
    let upstream: Response | undefined
    let directTaken: { chunks: Uint8Array[]; bytes: number; release(): void } | null = null
    const notifyFailure = (error: unknown) => {
      if (request.signal.aborted) return
      const seq = ++this.eventSeq
      this.deps.onFailure?.(classifyNetworkFailure(controller.signal.reason?.name === 'TimeoutError' ? controller.signal.reason : error), resource.network ?? this.deps.network, { seq })
    }
    const notifyBytes = (bytes: number, responseSeq: number) => this.deps.onBytes?.(bytes, resource.network ?? this.deps.network, { responseSeq })
    try {
      const acceptHeader = request.headers.get('accept')?.trim()
      const hasSpecificAccept = Boolean(acceptHeader && acceptHeader !== '*/*')
      if (request.method === 'GET' && !request.headers.get('range') && !request.headers.get('if-none-match') && !hasSpecificAccept) {
        const cached = await this.consumePrefetch(resourceId, resource, timeoutMs, controller.signal)
        if (cached?.kind === 'payload') {
          const { payload, release } = cached
          const onDelivered = payload.ok
            ? (chunkBytes: number) => {
                if (chunkBytes > 0) {
                  try { notifyBytes(chunkBytes, payload.responseSeq) } catch { /* Metrics cannot interrupt media delivery. */ }
                }
              }
            : undefined
          return this.buildSharedResponse(payload, release, controller.signal, cleanup, onDelivered)
        }
        if (cached?.kind === 'error') {
          cleanup()
          if (cached.error instanceof ProxyError) return errorResponse(cached.error.status, cached.error.reason, classifyNetworkFailure(cached.error).message)
          if (cached.error instanceof MediaCapacityError) return errorResponse(503, 'media-capacity', '媒体登记内存容量已用尽，请关闭不用的片源')
          if (cached.error instanceof RangeError) return errorResponse(413, 'too-large', '媒体清单超过大小上限')
          return errorResponse(cached.timedOut ? 504 : 502, cached.timedOut ? 'upstream-timeout' : 'upstream-failed', '媒体读取失败')
        }
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? new DOMException('Aborted', 'AbortError')
        }
      }
      // Arm the request timeout only after waiting on any shared prefetch entry so a failed
      // or evicted prefetch never consumes the fallback upstream fetch's timeout budget.
      const requestDeadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : undefined
      timeout = timeoutMs > 0 ? setTimeout(timeoutAbort, timeoutMs) : undefined
      const knownPlaylist = request.method === 'GET' && shouldRewrite(resource.url, null)
      const headers = buildUpstreamHeaders(resource, request, knownPlaylist)
      // FFmpeg probes HTTP inputs with Range. Playlists need a complete body so
      // every nested URL can be replaced before reaching the local consumer.
      if (knownPlaylist) delete headers.range
      const connectionScope = this.connectionScopeFor(resource)
      const fetchResource = (usePool: boolean) => safeFetch(resource.url, mediaRequestPolicy(this.deps.config), {
        method: request.method, headers, signal: controller.signal, resolve: this.deps.resolve, fetchImpl: this.deps.fetchImpl, network: resource.network ?? this.deps.network,
        mediaAccess: resource.access, resourceKind: resource.resourceKind, deadlineAt: requestDeadlineAt,
        directSegmentBudget: this.directSegmentBudget,
        ...(usePool ? { dispatcherPool: this.pool, connectionScope } : {}),
      })
      const fetchWithRetry = async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            // Attempt 0 reuses the connection pool; retries bypass it to avoid stale sockets.
            const fetched = await fetchResource(attempt === 0)
            if (TRANSIENT_UPSTREAM_STATUSES.has(fetched.response.status)
              && attempt < MAX_UPSTREAM_RETRIES && !controller.signal.aborted) {
              fetched.directSegmentHold?.release()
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
      const inspectFetched = async (fetched: Awaited<ReturnType<typeof safeFetch>>): Promise<{
        playlist: boolean
        body: ReadableStream<Uint8Array> | null
        direct: { chunks: Uint8Array[]; bytes: number; release(): void } | null
      }> => {
        const resp = fetched.response
        if (fetched.directSegmentHold) {
          const taken = fetched.directSegmentHold.takeBytes()
          await resp.body?.cancel().catch(() => {})
          if (!taken) return { playlist: false, body: null, direct: null }
          if (request.method !== 'GET' || !resp.ok || [204, 205, 304].includes(resp.status)) {
            return { playlist: false, body: null, direct: taken }
          }
          const sniffed = sniffChunksPlaylist(taken.chunks)
          if (sniffed.oversizedHeader) {
            taken.release()
            throw new ProxyError('upstream-failed', '媒体响应头部超过可识别范围', 502)
          }
          return { playlist: sniffed.playlist, body: null, direct: taken }
        }
        if (request.method === 'GET' && resp.ok && resp.body) {
          const sniffed = await sniffPlaylist(resp.body)
          return { playlist: sniffed.playlist, body: sniffed.body, direct: null }
        }
        return { playlist: false, body: resp.body, direct: null }
      }
      let result = await fetchWithRetry()
      upstream = result.response
      // Assign responseSeq immediately when upstream headers arrive (before sniffing body bytes)
      // so a slow older 200 response can never outrank a newer request's 403/404 failure.
      let responseSeq = upstream.ok ? ++this.eventSeq : 0
      let inspected = await inspectFetched(result)
      directTaken = inspected.direct
      let upstreamBody: ReadableStream<Uint8Array> | null = inspected.body
      let playlist = inspected.playlist && upstream.ok
      if (playlist && upstream.status === 206 && headers.range) {
        directTaken?.release()
        directTaken = null
        await upstreamBody?.cancel().catch(() => {})
        upstreamBody = null
        delete headers.range
        result = await fetchWithRetry()
        upstream = result.response
        responseSeq = upstream.ok ? ++this.eventSeq : 0
        inspected = await inspectFetched(result)
        directTaken = inspected.direct
        upstreamBody = inspected.body
        playlist = inspected.playlist && upstream.ok
      }
      if (playlist && upstream.status === 206) {
        directTaken?.release()
        directTaken = null
        await upstreamBody?.cancel().catch(() => {})
        throw new ProxyError('upstream-failed', '媒体服务器未返回完整的 HLS 播放列表', 502)
      }
      const upstreamOk = upstream.ok
      if (!upstreamOk) notifyFailure(new StreamFailureError(httpFailure(upstream.status, undefined, 'media')))
      const outgoing = new Headers({ 'cache-control': 'no-store' })
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers.get(name)
        if (value !== null) outgoing.set(name, value)
      }
      if (upstream.headers.has('content-encoding')) outgoing.delete('content-length')
      if (request.method === 'HEAD' || (!upstreamBody && !directTaken) || [204, 205, 304].includes(upstream.status)) {
        directTaken?.release()
        directTaken = null
        await upstreamBody?.cancel()
        cleanup()
        return new Response(null, { status: upstream.status, headers: outgoing })
      }
      const type = upstream.headers.get('content-type') ?? ''
      if (playlist) {
        let bytes: Uint8Array<ArrayBuffer>
        if (directTaken) {
          if (directTaken.bytes > MAX_PLAYLIST_BYTES) {
            directTaken.release()
            directTaken = null
            throw new RangeError('playlist body limit')
          }
          bytes = new Uint8Array(directTaken.bytes)
          let offset = 0
          for (const chunk of directTaken.chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
          }
          directTaken.release()
          directTaken = null
        } else {
          bytes = await readBounded(upstreamBody!, MAX_PLAYLIST_BYTES)
        }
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
            rewritten = rewritePlaylist(body, { baseUrl: result.finalUrl, register: (raw, kind) => {
              if (++uriCount > MAX_PLAYLIST_URIS) throw new RangeError('playlist URI limit')
              // Never boomerang original credentials back to resourceOrigin through a cross-origin redirector.
              const crossOrigin = redirectedCrossOrigin || new URL(raw).origin !== resourceOrigin
              if (crossOrigin && hasSensitiveHeaders(resource.headers) && !resource.network?.media) throw new ProxyError('cross-origin-credentials', '禁止将平台登录信息发送到其他来源', 403)
              const childHeaders = crossOrigin ? withoutSourceCredentials(resource.headers) : resource.headers
              const capability = this.registerResource(raw, childHeaders, resource.network, mediaChild(resource.access), false, batch, kind)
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
        if (upstreamOk) {
          try { notifyBytes(bytes.byteLength, responseSeq) } catch { /* Metrics cannot interrupt media delivery. */ }
        }
        return new Response(bytes, { status: upstream.status, headers: outgoing })
      }
      if (directTaken) {
        // Complete buffered segment acquired: clear upstream request timeout immediately so
        // downstream slow-consumer backpressure never aborts delivery, and transfer reservation
        // atomically from directFallbackBytes -> prefetchedDeliveryBytes.
        clearTimeout(timeout)
        timeout = undefined
        const ownedChunks = directTaken.chunks.slice()
        const byteCount = directTaken.bytes
        directTaken.release()
        directTaken = null
        this.prefetchedDeliveryBytes += byteCount
        const ownerSignal = (resource.network ?? this.deps.network)?.signal
        const onDelivered = upstreamOk
          ? (chunkBytes: number) => {
              if (chunkBytes > 0) {
                try { notifyBytes(chunkBytes, responseSeq) } catch { /* Metrics cannot interrupt media delivery. */ }
              }
            }
          : undefined
        return this.buildBufferedChunksResponse(
          ownedChunks,
          byteCount,
          upstream.status,
          outgoing,
          controller.signal,
          ownerSignal,
          () => {
            this.prefetchedDeliveryBytes = Math.max(0, this.prefetchedDeliveryBytes - byteCount)
          },
          cleanup,
          onDelivered,
        )
      }
      const reader = upstreamBody!.getReader()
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
          // If upstream already returned a non-2xx status (reported at header arrival),
          // timing out while draining its error body must not overwrite newer gateway state.
          if (upstreamOk) notifyFailure(controller.signal.reason ?? new Error('媒体读取中断'))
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
              if (upstreamOk) {
                try { notifyBytes(chunk.value.byteLength, responseSeq) } catch { /* Metrics cannot interrupt media delivery. */ }
              }
              stream.enqueue(chunk.value)
            }
          } catch (error) {
            clearTimeout(timeout)
            releaseReader()
            if (!streamEnded) {
              streamEnded = true
              // If upstream already returned a non-2xx status (reported at header arrival),
              // a later error draining its error body must not overwrite newer gateway state.
              if (upstreamOk) notifyFailure(error)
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
      directTaken?.release()
      directTaken = null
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
    this.dropSharedFallback(id)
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
  private connectionScopeFor(resource: Resource): string {
    return JSON.stringify([this.contextId(resource.network ?? this.deps.network),
      createHash('sha256').update(JSON.stringify(Object.entries(resource.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')])
  }
  private retainSharedDelivery(payload: PrefetchedPayload): () => void {
    if (payload.refs === 0 && payload.bytes.byteLength > 0) {
      payload.countedBytes = payload.bytes.byteLength
      this.prefetchedDeliveryBytes += payload.countedBytes
    }
    payload.refs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      payload.refs = Math.max(0, payload.refs - 1)
      if (payload.refs === 0 && payload.countedBytes > 0) {
        this.prefetchedDeliveryBytes = Math.max(0, this.prefetchedDeliveryBytes - payload.countedBytes)
        payload.countedBytes = 0
      }
    }
  }
  private buildSharedResponse(
    payload: PrefetchedPayload,
    releaseRef: () => void,
    signal: AbortSignal,
    cleanup: () => void,
    onDelivered?: (chunkBytes: number) => void,
  ): Response {
    const headers = new Headers(payload.headers)
    if (payload.bytes.byteLength === 0 || [204, 205, 304].includes(payload.status)) {
      releaseRef()
      cleanup()
      return new Response([204, 205, 304].includes(payload.status) ? null : new Uint8Array(0), {
        status: payload.status,
        headers,
      })
    }
    let offset = 0
    let finished = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const finish = () => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', onAbort)
      releaseRef()
      cleanup()
    }
    const onAbort = () => {
      finish()
      try { streamController?.error(signal.reason ?? new DOMException('Aborted', 'AbortError')) } catch { /* Already closed. */ }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl
        if (finished) {
          try { ctrl.error(signal.reason ?? new DOMException('Aborted', 'AbortError')) } catch { /* Already errored. */ }
        }
      },
      pull(ctrl) {
        if (finished) return
        if (signal.aborted) {
          onAbort()
          return
        }
        if (offset >= payload.bytes.byteLength) {
          finish()
          ctrl.close()
          return
        }
        const end = Math.min(payload.bytes.byteLength, offset + SHARED_RESPONSE_CHUNK_BYTES)
        const chunk = payload.bytes.subarray(offset, end)
        offset = end
        // Enqueue bounded zero-copy views over the budget-accounted shared buffer so concurrent
        // consumers never duplicate a full 16 MiB segment in memory. Keep the refcount and abort
        // listener live until EOF pull, cancel(), or abort so the final chunk never outlives budget.
        ctrl.enqueue(chunk)
        onDelivered?.(chunk.byteLength)
      },
      cancel() {
        finish()
      },
    }, { highWaterMark: 0 })
    return new Response(body, { status: payload.status, headers })
  }
  private buildBufferedChunksResponse(
    chunks: Uint8Array[],
    totalBytes: number,
    status: number,
    headers: Headers,
    requestSignal: AbortSignal,
    ownerSignal: AbortSignal | undefined,
    releaseBudget: () => void,
    cleanup: () => void,
    onDelivered?: (chunkBytes: number) => void,
  ): Response {
    if (totalBytes === 0 || [204, 205, 304].includes(status)) {
      chunks.length = 0
      releaseBudget()
      cleanup()
      return new Response([204, 205, 304].includes(status) ? null : new Uint8Array(0), { status, headers })
    }
    let chunkIndex = 0
    let chunkOffset = 0
    let finished = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const abortReason = () => requestSignal.aborted
      ? (requestSignal.reason ?? new DOMException('Aborted', 'AbortError'))
      : (ownerSignal?.reason ?? new DOMException('Aborted', 'AbortError'))
    const finish = () => {
      if (finished) return
      finished = true
      chunks.length = 0
      requestSignal.removeEventListener('abort', onAbort)
      ownerSignal?.removeEventListener('abort', onAbort)
      releaseBudget()
      cleanup()
    }
    const onAbort = () => {
      finish()
      try { streamController?.error(abortReason()) } catch { /* Already closed or errored. */ }
    }
    requestSignal.addEventListener('abort', onAbort, { once: true })
    ownerSignal?.addEventListener('abort', onAbort, { once: true })
    if (requestSignal.aborted || ownerSignal?.aborted) onAbort()
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl
        if (finished) {
          try { ctrl.error(abortReason()) } catch { /* Already errored. */ }
        }
      },
      pull(ctrl) {
        if (finished) return
        if (requestSignal.aborted || ownerSignal?.aborted) {
          onAbort()
          return
        }
        while (chunkIndex < chunks.length && chunkOffset >= chunks[chunkIndex]!.byteLength) {
          chunkIndex += 1
          chunkOffset = 0
        }
        if (chunkIndex >= chunks.length) {
          // Release delivery reservation only after the final consumer pulls EOF.
          finish()
          ctrl.close()
          return
        }
        const current = chunks[chunkIndex]!
        const end = Math.min(current.byteLength, chunkOffset + SHARED_RESPONSE_CHUNK_BYTES)
        const slice = current.subarray(chunkOffset, end)
        chunkOffset = end
        if (chunkOffset >= current.byteLength) {
          chunkIndex += 1
          chunkOffset = 0
        }
        ctrl.enqueue(slice)
        onDelivered?.(slice.byteLength)
      },
      cancel() {
        finish()
      },
    }, { highWaterMark: 0 })
    return new Response(body, { status, headers })
  }
  private totalBufferedMemoryBytes(): number {
    return this.prefetchedBytes + this.prefetchedInflightBytes + this.prefetchedDeliveryBytes + this.directFallbackBytes
  }
  private ensureBufferBudget(neededBytes: number): boolean {
    if (neededBytes <= 0) return true
    if (this.totalBufferedMemoryBytes() + neededBytes > PREFETCH_MAX_TOTAL_BYTES) {
      this.evictCompletedPrefetch(
        PREFETCH_MAX_TOTAL_BYTES - this.prefetchedInflightBytes - this.prefetchedDeliveryBytes - this.directFallbackBytes - neededBytes,
      )
      if (this.totalBufferedMemoryBytes() + neededBytes > PREFETCH_MAX_TOTAL_BYTES) {
        return false
      }
    }
    return true
  }
  private dropPrefetch(id: string): void {
    const entry = this.prefetched.get(id)
    if (!entry) return
    this.prefetched.delete(id)
    if (entry.bytes > 0) {
      this.prefetchedBytes = Math.max(0, this.prefetchedBytes - entry.bytes)
      entry.bytes = 0
    }
    entry.payload = undefined
    entry.controller.abort()
  }
  private dropSharedFallback(id: string): void {
    const fallback = this.sharedFallbacks.get(id)
    if (!fallback) return
    this.sharedFallbacks.delete(id)
    fallback.controller.abort()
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
      if (entry.expires <= now && entry.waiters === 0) this.dropPrefetch(id)
    }
    this.evictCompletedPrefetch(
      PREFETCH_MAX_TOTAL_BYTES - this.prefetchedInflightBytes - this.prefetchedDeliveryBytes - this.directFallbackBytes,
    )
  }
  private startSharedFallback(id: string, resource: Resource, timeoutMs: number): SharedFallback {
    const controller = new AbortController()
    this.requests.add(controller)
    const network = resource.network ?? this.deps.network
    const timeoutAbort = () => controller.abort(new DOMException('媒体读取超时', 'TimeoutError'))
    const requestDeadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : undefined
    const timer = timeoutMs > 0 ? setTimeout(timeoutAbort, timeoutMs) : undefined
    const onNetworkAbort = () => controller.abort()
    network?.signal?.addEventListener('abort', onNetworkAbort, { once: true })
    if (network?.signal?.aborted) controller.abort()
    const fallback: SharedFallback = {
      controller,
      waiters: 0,
      settled: false,
      promise: Promise.resolve({ kind: 'bypass' }),
    }
    this.sharedFallbacks.set(id, fallback)
    const cleanupFallback = () => {
      clearTimeout(timer)
      network?.signal?.removeEventListener('abort', onNetworkAbort)
      this.requests.delete(controller)
    }
    fallback.promise = (async (): Promise<SharedFallbackResult> => {
      let upstream: Response | undefined
      let inflightHeld = 0
      let httpFailureReported = false
      const admitChunk = (chunkBytes: number) => {
        if (!this.ensureBufferBudget(chunkBytes)) {
          throw new RangeError('prefetch memory budget exceeded')
        }
        inflightHeld += chunkBytes
        this.prefetchedInflightBytes += chunkBytes
      }
      const admitAssembly = (assemblyBytes: number) => {
        if (!this.ensureBufferBudget(assemblyBytes)) {
          throw new RangeError('prefetch memory budget exceeded')
        }
      }
      try {
        const knownPlaylist = shouldRewrite(resource.url, null)
        if (knownPlaylist) return { kind: 'bypass' }
        const headers = buildUpstreamHeaders(resource, undefined, false)
        const connectionScope = this.connectionScopeFor(resource)
        const fetchOnce = (usePool: boolean) => safeFetch(resource.url, mediaRequestPolicy(this.deps.config), {
          method: 'GET', headers, signal: controller.signal, resolve: this.deps.resolve, fetchImpl: this.deps.fetchImpl,
          network, mediaAccess: resource.access, resourceKind: resource.resourceKind, deadlineAt: requestDeadlineAt,
          directSegmentBudget: this.directSegmentBudget,
          ...(usePool ? { dispatcherPool: this.pool, connectionScope } : {}),
        })
        let result: Awaited<ReturnType<typeof safeFetch>>
        for (let attempt = 0; ; attempt++) {
          try {
            const fetched = await fetchOnce(attempt === 0)
            if (TRANSIENT_UPSTREAM_STATUSES.has(fetched.response.status)
              && attempt < MAX_UPSTREAM_RETRIES && !controller.signal.aborted) {
              fetched.directSegmentHold?.release()
              await fetched.response.body?.cancel().catch(() => {})
              await abortableDelay(150 * (attempt + 1), controller.signal)
              continue
            }
            result = fetched
            break
          } catch (error) {
            if (attempt >= MAX_UPSTREAM_RETRIES || controller.signal.aborted || !isRetryableUpstreamError(error)) throw error
            await abortableDelay(attempt === 0 ? 0 : 150 * attempt, controller.signal)
          }
        }
        upstream = result.response
        const responseSeq = upstream.ok ? ++this.eventSeq : 0
        if (!upstream.ok && fallback.waiters > 0) {
          // Record HTTP failure at header arrival (before buffering the error body) so a newer
          // 2xx response delivering media bytes cannot be overwritten by an older slow error body.
          httpFailureReported = true
          const seq = ++this.eventSeq
          this.deps.onFailure?.(classifyNetworkFailure(new StreamFailureError(httpFailure(upstream.status, undefined, 'media'))), network, { seq })
        }
        const outgoing = new Headers({ 'cache-control': 'no-store' })
        for (const name of RESPONSE_HEADERS) {
          const value = upstream.headers.get(name)
          if (value !== null) outgoing.set(name, value)
        }
        if (upstream.headers.has('content-encoding')) outgoing.delete('content-length')
        if ((!upstream.body && !result.directSegmentHold) || [204, 205, 304].includes(upstream.status)) {
          result.directSegmentHold?.release()
          await upstream.body?.cancel().catch(() => {})
          const payload: PrefetchedPayload = { status: upstream.status, ok: upstream.ok, headers: outgoing, bytes: new Uint8Array(0), responseSeq, refs: 0, countedBytes: 0 }
          return { kind: 'payload', payload }
        }
        if (!upstream.ok) {
          result.directSegmentHold?.release()
          const declaredErr = Number(upstream.headers.get('content-length'))
          if (Number.isFinite(declaredErr) && declaredErr > SHARED_ERROR_BODY_LIMIT) {
            await upstream.body?.cancel().catch(() => {})
            return { kind: 'bypass' }
          }
          const errBytes = await readPrefetchBody(upstream.body!, SHARED_ERROR_BODY_LIMIT, admitChunk, admitAssembly, false)
          if (!errBytes) return { kind: 'bypass' }
          outgoing.set('content-length', String(errBytes.byteLength))
          this.prefetchedInflightBytes = Math.max(0, this.prefetchedInflightBytes - inflightHeld)
          inflightHeld = 0
          const payload: PrefetchedPayload = { status: upstream.status, ok: false, headers: outgoing, bytes: errBytes, responseSeq: 0, refs: 0, countedBytes: 0 }
          if (fallback.waiters > 0 && errBytes.byteLength > 0) fallback.releaseHandoff = this.retainSharedDelivery(payload)
          return { kind: 'payload', payload }
        }
        const declared = Number(upstream.headers.get('content-length'))
        if (Number.isFinite(declared) && declared > PREFETCH_MAX_SEGMENT_BYTES) {
          result.directSegmentHold?.release()
          await upstream.body?.cancel().catch(() => {})
          return { kind: 'bypass' }
        }
        let bytes: Uint8Array<ArrayBuffer> | null
        if (result.directSegmentHold) {
          const taken = result.directSegmentHold.takeBytes()
          await upstream.body?.cancel().catch(() => {})
          if (!taken || taken.bytes > PREFETCH_MAX_SEGMENT_BYTES) {
            taken?.release()
            return { kind: 'bypass' }
          }
          const ownedChunks = taken.chunks.slice()
          const byteCount = taken.bytes
          taken.release()
          inflightHeld += byteCount
          this.prefetchedInflightBytes += byteCount
          const sniffed = sniffChunksPlaylist(ownedChunks)
          if (sniffed.playlist || sniffed.oversizedHeader) {
            ownedChunks.length = 0
            return { kind: 'bypass' }
          }
          bytes = assemblePrefetchedChunks(ownedChunks, byteCount, admitAssembly)
        } else {
          bytes = await readPrefetchBody(upstream.body!, PREFETCH_MAX_SEGMENT_BYTES, admitChunk, admitAssembly, true)
        }
        if (!bytes) {
          // Body sniffed as HLS playlist; let consumers run the playlist rewrite path.
          return { kind: 'bypass' }
        }
        outgoing.set('content-length', String(bytes.byteLength))
        this.prefetchedInflightBytes = Math.max(0, this.prefetchedInflightBytes - inflightHeld)
        inflightHeld = 0
        const payload: PrefetchedPayload = { status: upstream.status, ok: true, headers: outgoing, bytes, responseSeq, refs: 0, countedBytes: 0 }
        if (fallback.waiters > 0) fallback.releaseHandoff = this.retainSharedDelivery(payload)
        return { kind: 'payload', payload }
      } catch (error) {
        await upstream?.body?.cancel().catch(() => {})
        if (error instanceof RangeError && /prefetch (?:segment limit|memory budget exceeded)/.test(error.message)) {
          return { kind: 'bypass' }
        }
        const timedOut = controller.signal.aborted
        if (fallback.waiters > 0 && !httpFailureReported) {
          const seq = ++this.eventSeq
          this.deps.onFailure?.(
            classifyNetworkFailure(controller.signal.reason?.name === 'TimeoutError' ? controller.signal.reason : error),
            network,
            { seq },
          )
        }
        return { kind: 'error', error, timedOut }
      } finally {
        fallback.settled = true
        if (this.sharedFallbacks.get(id) === fallback) this.sharedFallbacks.delete(id)
        if (inflightHeld > 0) {
          this.prefetchedInflightBytes = Math.max(0, this.prefetchedInflightBytes - inflightHeld)
        }
        cleanupFallback()
      }
    })()
    void fallback.promise.catch(() => {})
    return fallback
  }
  private awaitSharedFallback(fallback: SharedFallback, signal: AbortSignal): Promise<ConsumedPrefetch> {
    let released = false
    const releaseWaiter = (aborted: boolean) => {
      if (released) return
      released = true
      fallback.waiters = Math.max(0, fallback.waiters - 1)
      if (aborted && !fallback.settled && fallback.waiters === 0) {
        fallback.controller.abort()
      }
      if (fallback.settled && fallback.waiters === 0 && fallback.releaseHandoff) {
        const dropHandoff = fallback.releaseHandoff
        fallback.releaseHandoff = undefined
        dropHandoff()
      }
    }
    return new Promise<ConsumedPrefetch>((resolve) => {
      if (signal.aborted) {
        releaseWaiter(true)
        resolve(null)
        return
      }
      const onAbort = () => {
        releaseWaiter(true)
        resolve(null)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void fallback.promise.then(
        outcome => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted) {
            releaseWaiter(true)
            resolve(null)
            return
          }
          if (outcome.kind === 'payload') {
            const release = this.retainSharedDelivery(outcome.payload)
            releaseWaiter(false)
            resolve({ kind: 'payload', payload: outcome.payload, release })
            return
          }
          releaseWaiter(false)
          if (outcome.kind === 'error') {
            resolve({ kind: 'error', error: outcome.error, timedOut: outcome.timedOut })
            return
          }
          resolve(null)
        },
        () => {
          signal.removeEventListener('abort', onAbort)
          releaseWaiter(false)
          resolve(null)
        },
      )
    })
  }
  private async consumePrefetch(
    id: string,
    resource: Resource,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<ConsumedPrefetch> {
    if (signal.aborted) return null
    this.prunePrefetch(this.now())
    const inflightFallback = this.sharedFallbacks.get(id)
    if (inflightFallback && !inflightFallback.settled && !inflightFallback.controller.signal.aborted) {
      inflightFallback.waiters += 1
      return await this.awaitSharedFallback(inflightFallback, signal)
    }
    const entry = this.prefetched.get(id)
    if (!entry) return null
    if (entry.settled) {
      this.prefetched.delete(id)
      if (entry.bytes > 0) {
        this.prefetchedBytes = Math.max(0, this.prefetchedBytes - entry.bytes)
        entry.bytes = 0
      }
      const result = entry.payload
      entry.payload = undefined
      if (!result || signal.aborted) return null
      const release = this.retainSharedDelivery(result)
      return { kind: 'payload', payload: result, release }
    }
    // Keep the in-flight entry registered in `this.prefetched` while active consumers await
    // its single upstream fetch so concurrent GETs join instead of duplicating upstream requests.
    entry.waiters += 1
    let released = false
    const releaseWaiter = (aborted: boolean) => {
      if (released) return
      released = true
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (aborted && !entry.settled && entry.waiters === 0 && this.prefetched.get(id) === entry) {
        this.dropPrefetch(id)
      }
      if (entry.settled && entry.waiters === 0 && entry.releaseHandoff) {
        const dropHandoff = entry.releaseHandoff
        entry.releaseHandoff = undefined
        dropHandoff()
      }
    }
    try {
      const joined = await new Promise<
        | { kind: 'payload'; payload: PrefetchedPayload; release: () => void }
        | { kind: 'fallback'; fallback: SharedFallback }
        | null
      >((resolve) => {
        if (signal.aborted) {
          releaseWaiter(true)
          resolve(null)
          return
        }
        const onAbort = () => {
          releaseWaiter(true)
          resolve(null)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        void entry.promise.then(
          value => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted) {
              releaseWaiter(true)
              resolve(null)
              return
            }
            if (value) {
              const release = this.retainSharedDelivery(value)
              releaseWaiter(false)
              resolve({ kind: 'payload', payload: value, release })
              return
            }
            // When multiple concurrent GETs witness the same failed prefetch, coalesce their
            // fallback into one shared upstream request with a fresh full timeoutMs budget.
            const registeredFallback = this.sharedFallbacks.get(id)
            const candidateFallback = registeredFallback ?? entry.fallback
            const activeFallback = candidateFallback && !candidateFallback.settled && !candidateFallback.controller.signal.aborted
              ? candidateFallback : undefined
            if (!this.closed && (activeFallback !== undefined || entry.waiters >= 2)) {
              const fallback = activeFallback ?? (entry.fallback = this.startSharedFallback(id, resource, timeoutMs))
              fallback.waiters += 1
              releaseWaiter(false)
              resolve({ kind: 'fallback', fallback })
              return
            }
            releaseWaiter(false)
            resolve(null)
          },
          () => {
            signal.removeEventListener('abort', onAbort)
            releaseWaiter(false)
            resolve(null)
          },
        )
      })
      if (!joined) return null
      if (joined.kind === 'payload') return joined
      return await this.awaitSharedFallback(joined.fallback, signal)
    } catch {
      releaseWaiter(signal.aborted)
      return null
    }
  }
  private prefetchLiveSegments(ids: string[]): void {
    if (this.closed || !ids.length) return
    const now = this.now()
    this.prunePrefetch(now)
    const candidates = ids.slice(-PREFETCH_SEGMENT_COUNT)
    for (const id of candidates) {
      if (this.prefetchedInflight >= PREFETCH_MAX_INFLIGHT
        || this.totalBufferedMemoryBytes() >= PREFETCH_MAX_TOTAL_BYTES) break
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
      const requestDeadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : undefined
      const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined
      const onNetworkAbort = () => controller.abort()
      network?.signal?.addEventListener('abort', onNetworkAbort, { once: true })
      const entry: PrefetchEntry = { controller, expires: now + PREFETCH_TTL_MS, bytes: 0, waiters: 0, settled: false, promise: Promise.resolve(null) }
      const cleanupPrefetch = () => {
        clearTimeout(timer)
        network?.signal?.removeEventListener('abort', onNetworkAbort)
      }
      this.prefetchedInflight += 1
      entry.promise = (async (): Promise<PrefetchedPayload | null> => {
        let upstream: Response | undefined
        let inflightHeld = 0
        try {
          const headers = buildUpstreamHeaders(resource, undefined, false)
          const connectionScope = this.connectionScopeFor(resource)
          const fetched = await safeFetch(resource.url, mediaRequestPolicy(this.deps.config), {
            method: 'GET', headers, signal: controller.signal, resolve: this.deps.resolve, fetchImpl: this.deps.fetchImpl,
            network, mediaAccess: resource.access, resourceKind: resource.resourceKind, deadlineAt: requestDeadlineAt,
            directSegmentBudget: this.directSegmentBudget, dispatcherPool: this.pool, connectionScope,
          })
          upstream = fetched.response
          if (!upstream.ok || (!upstream.body && !fetched.directSegmentHold)) {
            fetched.directSegmentHold?.release()
            await upstream.body?.cancel().catch(() => {})
            entry.settled = true
            if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
            return null
          }
          // Capture responseSeq when upstream 2xx headers arrive so later delivery of an older
          // prefetch can never falsely clear a failure from a newer upstream request.
          const responseSeq = ++this.eventSeq
          const declared = Number(upstream.headers.get('content-length'))
          if (Number.isFinite(declared) && declared > PREFETCH_MAX_SEGMENT_BYTES) {
            fetched.directSegmentHold?.release()
            await upstream.body?.cancel().catch(() => {})
            entry.settled = true
            if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
            return null
          }
          const admitPrefetchChunk = (chunkBytes: number) => {
            if (!this.ensureBufferBudget(chunkBytes)) {
              controller.abort()
              throw new RangeError('prefetch memory budget exceeded')
            }
            inflightHeld += chunkBytes
            this.prefetchedInflightBytes += chunkBytes
          }
          const admitPrefetchAssembly = (assemblyBytes: number) => {
            if (!this.ensureBufferBudget(assemblyBytes)) {
              controller.abort()
              throw new RangeError('prefetch memory budget exceeded')
            }
          }
          let bytes: Uint8Array<ArrayBuffer> | null
          if (fetched.directSegmentHold) {
            const taken = fetched.directSegmentHold.takeBytes()
            await upstream.body?.cancel().catch(() => {})
            if (!taken || taken.bytes > PREFETCH_MAX_SEGMENT_BYTES) {
              taken?.release()
              entry.settled = true
              if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
              return null
            }
            const ownedChunks = taken.chunks.slice()
            const byteCount = taken.bytes
            taken.release()
            inflightHeld += byteCount
            this.prefetchedInflightBytes += byteCount
            const sniffed = sniffChunksPlaylist(ownedChunks)
            if (sniffed.playlist || sniffed.oversizedHeader) {
              ownedChunks.length = 0
              entry.settled = true
              if (this.prefetched.get(id) === entry) this.prefetched.delete(id)
              return null
            }
            bytes = assemblePrefetchedChunks(ownedChunks, byteCount, admitPrefetchAssembly)
          } else {
            bytes = await readPrefetchBody(upstream.body!, PREFETCH_MAX_SEGMENT_BYTES, admitPrefetchChunk, admitPrefetchAssembly)
          }
          if (!bytes || controller.signal.aborted || this.closed) {
            entry.settled = true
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
          entry.settled = true
          const payload: PrefetchedPayload = { status: upstream.status, ok: true, headers: outgoing, bytes, responseSeq, refs: 0, countedBytes: 0 }
          if (this.prefetched.get(id) === entry) {
            if (entry.waiters > 0) {
              // Active concurrent consumer(s) are awaiting this promise; transfer memory budget
              // into `prefetchedDeliveryBytes` immediately and detach from the idle cache map.
              entry.releaseHandoff = this.retainSharedDelivery(payload)
              this.prefetched.delete(id)
            } else {
              entry.payload = payload
              entry.bytes = bytes.byteLength
              this.prefetchedBytes += bytes.byteLength
              this.prunePrefetch(this.now())
            }
          }
          return payload
        } catch {
          entry.settled = true
          await upstream?.body?.cancel().catch(() => {})
          if (this.prefetched.get(id) === entry) this.dropPrefetch(id)
          return null
        } finally {
          entry.settled = true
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

function sniffChunksPlaylist(chunks: readonly Uint8Array[]): { playlist: boolean; oversizedHeader: boolean } {
  let sample: Buffer = Buffer.alloc(0)
  for (const chunk of chunks) {
    if (!chunk.byteLength) continue
    sample = Buffer.concat([sample, chunk.subarray(0, 512 - sample.length)])
    const text = new TextDecoder().decode(sample).replace(/^\uFEFF/, '').trimStart()
    if (text.startsWith('#EXTM3U')) return { playlist: true, oversizedHeader: false }
    if (text && !'#EXTM3U'.startsWith(text) && ![0xef, 0xbb].includes(sample.at(-1)!)) {
      return { playlist: false, oversizedHeader: false }
    }
    if (sample.length >= 512) {
      return { playlist: false, oversizedHeader: '#EXTM3U'.startsWith(text) }
    }
  }
  return { playlist: false, oversizedHeader: false }
}

function assemblePrefetchedChunks(
  chunks: Uint8Array[],
  total: number,
  beforeAssemble: (totalBytes: number) => void,
): Uint8Array<ArrayBuffer> {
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

async function readPrefetchBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
  onChunk: (byteLength: number) => void,
  beforeAssemble: (totalBytes: number) => void,
  sniff = true,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let sample = Buffer.alloc(0)
  let sniffDone = !sniff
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
  return assemblePrefetchedChunks(chunks, total, beforeAssemble)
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
    const item = value as { name?: unknown; code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown; errors?: unknown; failure?: { code?: unknown; detail?: unknown } }
    if (item.name === 'AbortError' || item.name === 'TimeoutError' || item.name === 'ProxyError') return false
    const code = typeof item.code === 'string' ? item.code : ''
    if (code === 'network-storage-untrusted' || item.failure?.code === 'network-storage-untrusted') return false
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

function buildUpstreamHeaders(resource: Resource, request: Request | undefined, knownPlaylist: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': 'StreamSyncer/0.1 (+desktop)',
    // Allow gzip/br compression for HLS playlists while keeping binary segments uncompressed for byte ranges.
    'accept-encoding': knownPlaylist ? 'gzip, deflate, br' : 'identity',
  }
  if (request) {
    for (const name of ['range', 'accept', 'if-none-match']) {
      const value = request.headers.get(name)
      if (value) headers[name] = value
    }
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
  return headers
}

function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status })
}
