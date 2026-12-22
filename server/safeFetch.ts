/**
 * Outbound fetch with per-hop URL validation.
 *
 * Every hop validates scheme, port, allow-listed hostname and URL credentials.
 * DIRECT routes retain valid resolved IP literals for the connection. HTTP proxy
 * routes use the configured proxy's DNS and retain certificate validation.
 * Redirects are followed manually so every destination receives the same checks.
 */

import { lookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { Agent, buildConnector, type Dispatcher } from 'undici'
import { networkContext, routeCandidates, routeUsesRemoteDns, type NetworkContext, type NetworkRoute } from './networkPolicy'
import { AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_PROXY_KEEP_ALIVE_TIMEOUT_MS, createProxyDispatcher, isProxyConnectFailure, normalizeWebSocketLimits, type WebSocketLimits } from './proxyDispatcher'
import { StreamFailureError, classifyNetworkFailure } from './networkFailure'
import { hostAllowed, type RequestPolicy } from './config'
import { mediaEntry, type MediaAccess } from './mediaAccess'
import { credentialedHttpsProxy, mediaSourceRule, mediaTlsPolicy, timeoutSignal } from './mediaNetworkOptions'
import { mediaUrlCredentials, sensitiveHeader, withoutSourceCredentials } from './mediaCredentials'
import { isPublicDirectIpv4, resolveViaProxyDoh } from './dohResolver'
import type { HlsResourceKind } from './hlsRewrite'

export type UrlRejection =
  | 'invalid-url'
  | 'bad-scheme'
  | 'bad-port'
  | 'host-not-allowed'
  | 'dns-failed'
  | 'too-many-redirects'
  | 'media-network-boundary'
  | 'cross-origin-credentials'

export type UrlCheck =
  | { ok: true; url: URL; addresses: string[] }
  | { ok: false; reason: UrlRejection; detail: string; transient?: boolean }

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])
const STANDARD_PORTS = new Set(['', '80', '443'])
const MAX_DNS_ADDRESSES = 64
export const MAX_DIRECT_FALLBACK_SEGMENT_BYTES = 16 * 1_048_576
export const MAX_DIRECT_FALLBACK_TOTAL_BYTES = 64 * 1_048_576
const DIRECT_SEGMENT_STREAM_CHUNK_BYTES = 64 * 1024

export interface DirectSegmentBudget {
  readonly maxSingleBytes: number
  reserve(bytes: number): boolean
  release(bytes: number): void
}

export interface DirectSegmentHold {
  readonly bytes: number
  /** Atomically transfer chunk ownership and budget release callback to MediaProxy; disarms response.body without freeing budget. */
  takeBytes(): { chunks: Uint8Array[]; bytes: number; release(): void } | null
  /** Idempotently release buffered memory reservation and drop chunk references. */
  release(): void
}

function createStandaloneDirectSegmentBudget(maxSingleBytes: number, maxTotalBytes: number): DirectSegmentBudget & { current(): number } {
  let reserved = 0
  return {
    maxSingleBytes,
    reserve(bytes: number): boolean {
      if (bytes <= 0) return true
      if (bytes > maxSingleBytes || reserved + bytes > maxTotalBytes) return false
      reserved += bytes
      return true
    },
    release(bytes: number): void {
      if (bytes <= 0) return
      reserved = Math.max(0, reserved - bytes)
    },
    current(): number { return reserved },
  }
}

const standaloneDirectSegmentBudget = createStandaloneDirectSegmentBudget(
  MAX_DIRECT_FALLBACK_SEGMENT_BYTES,
  MAX_DIRECT_FALLBACK_TOTAL_BYTES,
)

export function standaloneDirectSegmentReservedBytes(): number {
  return standaloneDirectSegmentBudget.current()
}

export type Resolver = (hostname: string) => Promise<string[]>

export const dnsResolver: Resolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map((record) => record.address)
}

/** Validate one URL against the proxy policy. Never performs the request. */
export async function checkUrl(
  raw: string,
  config: RequestPolicy,
  resolve: Resolver = dnsResolver,
  proxied = false,
): Promise<UrlCheck> {
  const syntax = checkUrlSyntax(raw, config)
  return syntax.ok ? resolveTarget(syntax.url, resolve, proxied) : syntax
}

export function checkUrlSyntax(raw: string, config: RequestPolicy): UrlCheck {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'invalid-url', detail: '目标地址无法解析为 URL' }
  }

  if (url.username || url.password) return { ok: false, reason: 'invalid-url', detail: '目标地址不能包含登录凭据' }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return { ok: false, reason: 'bad-scheme', detail: `仅支持 http/https，收到 ${url.protocol}` }
  }
  const strict = 'purpose' in config ? undefined : config
  if (strict && !strict.allowNonStandardPorts && !STANDARD_PORTS.has(url.port)) {
    return { ok: false, reason: 'bad-port', detail: `不允许的端口 ${url.port}` }
  }
  if (strict && !hostAllowed(url.hostname, strict.hosts)) {
    return { ok: false, reason: 'host-not-allowed', detail: `域名未在白名单内：${url.hostname}` }
  }

  return { ok: true, url, addresses: [] }
}

async function resolveTarget(
  url: URL,
  resolve: Resolver,
  proxied: boolean,
  ipFamily?: 4,
  ipFamilyStrict?: boolean,
): Promise<UrlCheck> {
  // Resolve once and retain valid addresses for the direct connection.
  // Literal IP addresses are retained even on proxied routes so private/loopback boundaries still apply.
  const bare = url.hostname.replace(/^\[|\]$/g, '')
  const literalFamily = isIP(bare)
  if (literalFamily) {
    if (!proxied && ipFamily === 4 && literalFamily === 6 && ipFamilyStrict) {
      return { ok: false, reason: 'dns-failed', detail: '已启用强制 IPv4，无法直连 IPv6 地址', transient: true }
    }
    return { ok: true, url, addresses: [bare] }
  }
  if (proxied) return { ok: true, url, addresses: [] }

  let addresses: string[]
  try {
    addresses = await resolve(url.hostname)
  } catch (error) {
    return {
      ok: false,
      reason: 'dns-failed',
      detail: `域名解析失败：${error instanceof Error ? error.message : String(error)}`,
      transient: true,
    }
  }
  if (!validAddresses(addresses)) {
    return { ok: false, reason: 'dns-failed', detail: '域名没有返回有界且有效的 IP 地址' }
  }
  // Retain an immutable snapshot of this lookup, not a resolver-owned array.
  addresses = [...new Set(addresses)]
  if (ipFamily === 4) {
    const ipv4 = addresses.filter(address => isIP(address) === 4)
    if (ipv4.length > 0) {
      addresses = ipv4
    } else if (ipFamilyStrict) {
      return { ok: false, reason: 'dns-failed', detail: '该域名没有可用的 IPv4 地址', transient: true }
    }
  }

  return { ok: true, url, addresses }
}

export class ProxyError extends Error {
  constructor(
    readonly reason: UrlRejection | 'upstream-failed',
    message: string,
    readonly status = 400,
    readonly transient = false,
  ) {
    super(message)
    this.name = 'ProxyError'
  }
}

export type SafeFetchOptions = {
  headers?: Record<string, string>
  method?: string
  body?: string | Uint8Array<ArrayBuffer>
  signal?: AbortSignal
  /** Return redirects without visiting Location; the owning service must validate every next hop. */
  manualRedirect?: boolean
  resolve?: Resolver
  fetchImpl?: typeof fetch
  /** Called after route and DNS validation, immediately before starting the request. */
  beforeRequest?: () => void
  /** Called when a request body is written to the transport. */
  onRequestBodySent?: () => void
  /** Owned by a trusted service, never renderer input. Every reuse still validates DNS. */
  dispatcherPool?: PinnedDispatcherPool
  network?: NetworkContext
  resourceKind?: HlsResourceKind
  deadlineAt?: number
  /** Shared byte budget for optional direct-fallback segment buffering (e.g. MediaRegistry's 16/64 MiB budget). */
  directSegmentBudget?: DirectSegmentBudget
  /** Explicit source authority, shared by redirects and automatically discovered HLS resources. */
  mediaAccess?: MediaAccess
  /** Separates sessions and credential identities while retaining per-origin pooling. */
  connectionScope?: string
  /** Trusted service override for bounded metadata responses with large Set-Cookie headers. */
  maxHeaderSize?: number
}

export type SafeFetchResult = {
  response: Response
  /** URL of the final hop, needed to resolve relative URIs inside playlists. */
  finalUrl: URL
  /** Present when an optional direct-fallback segment was buffered under DirectSegmentBudget. */
  directSegmentHold?: DirectSegmentHold
}

function validAddresses(addresses: unknown): addresses is string[] {
  return Array.isArray(addresses) && addresses.length > 0 && addresses.length <= MAX_DNS_ADDRESSES
    && addresses.every(address => typeof address === 'string' && isIP(address) !== 0)
}

export interface PinnedDispatcherOptions {
  timeoutMs?: number
  keepAliveTimeout?: number
  connections?: number
  verifyTls?: boolean
  maxHeaderSize?: number
  allowH2?: boolean
  webSocket?: WebSocketLimits
}

/** The caller has already applied its HTTP or WebSocket address policy. */
export function createPinnedDispatcher(hostname: string, addresses: readonly string[], options: PinnedDispatcherOptions = {}): Agent {
  if (!validAddresses(addresses)) throw new ProxyError('dns-failed', '无法固定已校验的连接地址', 403)
  const timeoutMs = options.timeoutMs ?? 15_000
  const keepAliveTimeout = options.keepAliveTimeout ?? 4_000
  const connections = options.connections ?? 1
  const verifyTls = options.verifyTls ?? true
  const maxHeaderSize = options.maxHeaderSize
  const allowH2 = options.allowH2 === true
  const webSocket = normalizeWebSocketLimits(options.webSocket)
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const records = [...new Set(addresses)].map(address => ({ address, family: isIP(address) }))
  const reject = () => Object.assign(new Error('Unvalidated connection target'), { code: 'ENOTFOUND' })
  const lookup: LookupFunction = (target, options, callback) => {
    if (target.toLowerCase().replace(/^\[|\]$/g, '') !== host) { queueMicrotask(() => callback(reject(), '')); return }
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family
    const selected = records.filter(record => !family || record.family === family)
    queueMicrotask(() => {
      if (!selected.length) callback(reject(), '')
      else if (options.all) callback(null, selected.map(record => ({ ...record })))
      else callback(null, selected[0]!.address, selected[0]!.family)
    })
  }
  const multiAddress = records.length > 1
  const connectTimeoutMs = timeoutMs > 0 ? timeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
  const connect = buildConnector({ lookup, timeout: connectTimeoutMs, autoSelectFamily: multiAddress,
    ...(multiAddress ? { autoSelectFamilyAttemptTimeout: Math.max(10, Math.min(connectTimeoutMs, AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS)) } : {}),
    ...(allowH2 ? { allowH2: true } : {}), rejectUnauthorized: verifyTls })
  return new Agent({
    connections, maxOrigins: 1, headersTimeout: timeoutMs, bodyTimeout: 0,
    ...(allowH2 ? { allowH2: true } : {}),
    ...(maxHeaderSize === undefined ? {} : { maxHeaderSize }),
    ...(webSocket ? { webSocket } : {}),
    keepAliveTimeout, keepAliveMaxTimeout: Math.max(keepAliveTimeout, 60_000),
    connect: (options, callback) => {
      // Literal addresses bypass Node's lookup callback, so validate the connect
      // hostname as well. Preserve the original hostname, Host header and TLS SNI.
      if (options.hostname.toLowerCase().replace(/^\[|\]$/g, '') !== host) { callback(reject(), null); return }
      const rawServername = options.servername?.replace(/^\[|\]$/g, '')
      if (rawServername && isIP(rawServername) !== 0) {
        const { servername: _dropped, ...rest } = options
        connect(rest, callback)
        return
      }
      connect(options, callback)
    },
  })
}

/** Small service-owned pool; changed DNS answers never reuse a differently pinned socket. */
export class PinnedDispatcherPool {
  private readonly agents = new Map<string, Dispatcher>()
  private readonly retiring = new Set<Dispatcher>()
  private closed = false
  constructor(private readonly options: { maxEntries?: number; connections?: number; allowH2?: boolean } = {}) {}
  get(url: URL, addresses: string[], timeoutMs: number, route?: NetworkRoute, scope = '',
    tls: { verifyTls: boolean; verifyProxyTls: boolean } = { verifyTls: true, verifyProxyTls: true }, maxHeaderSize?: number): Dispatcher {
    if (this.closed) throw new Error('Network service closed')
    const key = JSON.stringify([url.origin, [...addresses].sort(), timeoutMs, route?.kind ?? 'direct', route?.proxyUrl ?? '', scope, tls, maxHeaderSize])
    let agent = this.agents.get(key)
    if (!agent) {
      if (this.agents.size >= (this.options.maxEntries ?? 8)) {
        const first = this.agents.keys().next().value!
        const retiring = this.agents.get(first)!
        this.retiring.add(retiring)
        void retiring.close().catch(() => {}).finally(() => this.retiring.delete(retiring))
        this.agents.delete(first)
      }
      const allowH2 = this.options.allowH2 === true
      agent = route && route.kind !== 'direct'
        ? createProxyDispatcher(route, timeoutMs, {
          connections: this.options.connections ?? 1,
          tls,
          maxHeaderSize,
          keepAliveTimeout: DEFAULT_PROXY_KEEP_ALIVE_TIMEOUT_MS,
          allowH2,
        })
        : createPinnedDispatcher(url.hostname, addresses, {
          timeoutMs,
          keepAliveTimeout: DEFAULT_PROXY_KEEP_ALIVE_TIMEOUT_MS,
          connections: this.options.connections ?? 1,
          verifyTls: tls.verifyTls,
          maxHeaderSize,
          allowH2,
        })
      this.agents.set(key, agent)
    }
    return agent
  }
  async dispose(): Promise<void> {
    this.closed = true
    await Promise.all([...this.agents.values(), ...this.retiring].map(agent => agent.destroy().catch(() => {})))
    this.agents.clear()
    this.retiring.clear()
  }
}

async function withSignal<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort = () => {}
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_yes, no) => {
        abort = () => no(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      }),
    ])
  } finally { signal.removeEventListener('abort', abort) }
}

async function directFallbackAddresses(
  hostname: string,
  route: NetworkRoute,
  signal: AbortSignal,
  dohBudgetMs: number,
  tls: { verifyTls: boolean; verifyProxyTls: boolean },
  options: SafeFetchOptions,
): Promise<string[]> {
  if (route.dnsProxyRoute && dohBudgetMs > 0) {
    try {
      return (await resolveViaProxyDoh(hostname, route.dnsProxyRoute, {
        signal: timeoutSignal(dohBudgetMs, signal), timeoutMs: dohBudgetMs, tls, fetchImpl: options.fetchImpl,
      })).filter(isPublicDirectIpv4).slice(0, MAX_DNS_ADDRESSES)
    } catch { signal.throwIfAborted() }
  }
  const resolve = options.resolve
  if (resolve) {
    const addresses = await withSignal(() => resolve(hostname), signal)
    return [...new Set(addresses.filter(isPublicDirectIpv4))].slice(0, MAX_DNS_ADDRESSES)
  }
  return []
}

function directSegmentRangeLength(response: Response, requestRange: string | null): number | undefined {
  const contentRange = response.headers.get('content-range')
  if (response.status !== 206 && contentRange === null) return
  const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange ?? '')
  if (!range) throw new Error('Missing or invalid direct segment range')
  const start = Number(range[1]), end = Number(range[2])
  const total = range[3] === '*' ? undefined : Number(range[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start
    || (total !== undefined && (!Number.isSafeInteger(total) || total <= end))) {
    throw new Error('Invalid direct segment range')
  }
  const requested = response.status === 206 && /^bytes=(\d+)-(\d*)$/i.exec(requestRange ?? '')
  if (requested) {
    const requestedEnd = requested[2] ? Number(requested[2]) : Infinity
    if (start !== Number(requested[1]) || end > requestedEnd
      || (total !== undefined && end !== Math.min(requestedEnd, total - 1))) {
      throw new Error('Direct segment range did not match the request')
    }
  }
  return end - start + 1
}

async function bufferDirectSegment(
  response: Response,
  attemptSignal: AbortSignal,
  ownerSignal: AbortSignal,
  requestRange: string | null,
  budget: DirectSegmentBudget,
): Promise<{ response: Response; hold?: DirectSegmentHold }> {
  const contentLength = response.headers.get('content-length')
  const expected = contentLength && /^\d+$/.test(contentLength) ? Number(contentLength) : undefined
  let expectedLength: number | undefined
  try {
    const rangeLength = directSegmentRangeLength(response, requestRange)
    expectedLength = rangeLength ?? expected
    if ((expected !== undefined && rangeLength !== undefined && expected !== rangeLength)
      || (expectedLength ?? 0) > budget.maxSingleBytes) throw new Error('Invalid direct segment length')
  } catch (error) {
    void response.body?.cancel().catch(() => {})
    throw error
  }
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let reserved = 0
  let readerDone = false
  try {
    if (reader) {
      while (true) {
        const { done, value } = await withSignal(() => reader.read(), attemptSignal)
        if (done) { readerDone = true; break }
        if (!value.byteLength) continue
        if (length + value.byteLength > budget.maxSingleBytes || !budget.reserve(value.byteLength)) {
          throw new Error('Direct segment exceeded memory budget')
        }
        reserved += value.byteLength
        length += value.byteLength
        chunks.push(value)
      }
    }
    if (!length || (expectedLength !== undefined && expectedLength !== length)) {
      throw new Error('Direct segment length mismatch')
    }
    attemptSignal.throwIfAborted()
    ownerSignal.throwIfAborted()
  } catch (error) {
    if (reserved > 0) {
      budget.release(reserved)
      reserved = 0
    }
    chunks.length = 0
    if (reader && !readerDone) void reader.cancel().catch(() => {})
    reader?.releaseLock()
    throw error
  }
  if (reader && !readerDone) void reader.cancel().catch(() => {})
  reader?.releaseLock()

  let released = false
  let taken = false
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const releaseBudget = () => {
    if (released) return
    released = true
    chunks.length = 0
    if (reserved > 0) {
      const amount = reserved
      reserved = 0
      budget.release(amount)
    }
  }
  const onOwnerAbort = () => {
    if (taken) return
    releaseBudget()
    try { streamController?.error(ownerSignal.reason ?? new DOMException('Aborted', 'AbortError')) } catch { /* Already closed or errored. */ }
  }
  ownerSignal.addEventListener('abort', onOwnerAbort, { once: true })

  const hold: DirectSegmentHold = {
    bytes: length,
    takeBytes() {
      if (taken || released) return null
      taken = true
      ownerSignal.removeEventListener('abort', onOwnerAbort)
      return { chunks, bytes: length, release: releaseBudget }
    },
    release() {
      ownerSignal.removeEventListener('abort', onOwnerAbort)
      releaseBudget()
    },
  }

  let chunkIndex = 0
  let chunkOffset = 0
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      streamController = ctrl
      if (ownerSignal.aborted && !taken) {
        releaseBudget()
        try { ctrl.error(ownerSignal.reason ?? new DOMException('Aborted', 'AbortError')) } catch { /* Already errored. */ }
      }
    },
    pull(ctrl) {
      if (taken || released) {
        try { ctrl.close() } catch { /* Already closed. */ }
        return
      }
      if (ownerSignal.aborted) {
        ownerSignal.removeEventListener('abort', onOwnerAbort)
        releaseBudget()
        try { ctrl.error(ownerSignal.reason ?? new DOMException('Aborted', 'AbortError')) } catch { /* Already errored. */ }
        return
      }
      while (chunkIndex < chunks.length && chunkOffset >= chunks[chunkIndex]!.byteLength) {
        chunkIndex += 1
        chunkOffset = 0
      }
      if (chunkIndex >= chunks.length) {
        // Hold full reservation across all consumer reads; release only on post-last-chunk EOF pull.
        ownerSignal.removeEventListener('abort', onOwnerAbort)
        releaseBudget()
        ctrl.close()
        return
      }
      const current = chunks[chunkIndex]!
      const end = Math.min(current.byteLength, chunkOffset + DIRECT_SEGMENT_STREAM_CHUNK_BYTES)
      const view = current.subarray(chunkOffset, end)
      chunkOffset = end
      if (chunkOffset >= current.byteLength) {
        chunkIndex += 1
        chunkOffset = 0
      }
      ctrl.enqueue(view)
    },
    cancel() {
      if (taken) return
      ownerSignal.removeEventListener('abort', onOwnerAbort)
      releaseBudget()
    },
  }, { highWaterMark: 0 })

  return {
    response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }),
    hold,
  }
}

/**
 * Fetch with per-hop validation. Redirects are resolved here rather than by `fetch`
 * so each redirect destination is checked against the URL policy.
 */
export async function safeFetch(
  raw: string,
  config: RequestPolicy,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  if (options.maxHeaderSize !== undefined && (!Number.isSafeInteger(options.maxHeaderSize)
    || options.maxHeaderSize < 4096 || options.maxHeaderSize > 256 * 1024)) {
    throw new ProxyError('invalid-url', '响应头大小上限无效', 400)
  }
  const requestStartedAt = Date.now()
  const doFetch = options.fetchImpl ?? fetch
  const resolve = options.resolve ?? dnsResolver
  let target = raw
  const network = options.network ?? networkContext()
  const isMedia = 'purpose' in config && config.purpose === 'media'
  const media = isMedia ? network.media : undefined
  let headers = { ...options.headers }
  let method = options.method ?? 'GET'
  let body = options.body
  // Only convert user:pass@ URL credentials from the caller's initial media URL, never from redirect Location headers.
  if (media) {
    const input = mediaUrlCredentials(raw, headers)
    target = input.url.href
    headers = input.headers
  }
  const timeoutMs = media?.requestTimeoutMs ?? config.requestTimeoutMs
  const effectiveDeadlineAt = options.deadlineAt ?? (timeoutMs > 0 ? requestStartedAt + timeoutMs : undefined)
  const signal = options.signal ? network.signal ? AbortSignal.any([options.signal, network.signal]) : options.signal : timeoutSignal(timeoutMs, network.signal)
  const maxRedirects = media ? media.maxRedirects || Infinity : config.maxRedirects
  const access = isMedia ? options.mediaAccess ?? mediaEntry(target) : undefined
  const directBudget = options.directSegmentBudget ?? standaloneDirectSegmentBudget
  const visited = new Set<string>()
  const leftOrigins = new Set<string>()

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    signal.throwIfAborted()
    const syntax = checkUrlSyntax(target, config)
    if (!syntax.ok) throw new ProxyError(syntax.reason, syntax.detail, 403)
    const sourceRule = media && !leftOrigins.has(syntax.url.origin) ? mediaSourceRule(media, syntax.url.href) : undefined
    const requestHeaders = { ...headers }
    for (const [name, value] of Object.entries(sourceRule?.headers ?? {})) {
      for (const previous of Object.keys(requestHeaders)) if (previous.toLowerCase() === name.toLowerCase()) delete requestHeaders[previous]
      requestHeaders[name] = value
    }
    const credentials = hasSensitiveHeaders(requestHeaders)
    const tls = media ? mediaTlsPolicy(media, syntax.url.href, credentials) : { verifyTls: true, verifyProxyTls: true }
    if (media && visited.has(syntax.url.href)) throw new ProxyError('too-many-redirects', '重定向形成循环', 502)
    // Unlimited redirects must not create an unlimited in-memory URL history.
    if (visited.size >= 256) visited.delete(visited.values().next().value!)
    visited.add(syntax.url.href)
    const routeOptions = options.resourceKind ? { resourceKind: options.resourceKind } : undefined
    const routes = routeCandidates(await withSignal(() => network.route(syntax.url.href, routeOptions), signal))
    let response: Response | undefined
    let directSegmentHold: DirectSegmentHold | undefined
    for (let index = 0; index < routes.length; index++) {
      const route = routes[index]!
      const hasNext = index < routes.length - 1
      if (route.kind === 'unsupported') {
        if (hasNext) continue
        throw new StreamFailureError({ stage: 'proxy', code: route.reason === 'socks4-unsupported' ? 'socks4-unsupported' : 'proxy-type-unsupported',
          message: route.reason === 'socks4-unsupported' ? '系统代理要求 SOCKS4，当前不支持，请在代理软件中改用 SOCKS5 或 HTTP' : '系统代理类型不受支持，请检查代理设置' })
      }
      const directFallback = route.kind === 'direct' && route.allowFallbackOnFailure === true && hasNext
      const remainingMs = effectiveDeadlineAt !== undefined ? effectiveDeadlineAt - Date.now() : Infinity
      if (directFallback && (options.resourceKind !== 'segment' || method.toUpperCase() !== 'GET' || remainingMs < 2_000)) continue
      const attemptTimeoutMs = directFallback ? Math.min(route.connectTimeoutMs ?? 4_000, Math.floor(remainingMs / 2)) : timeoutMs
      const attemptSignal = directFallback ? timeoutSignal(attemptTimeoutMs, signal) : signal
      const routeTls = route.kind === 'http' && credentialedHttpsProxy(route.proxyUrl)
        ? { ...tls, verifyProxyTls: true } : tls
      let check: UrlCheck
      if (directFallback) {
        let addresses: string[]
        try {
          addresses = await directFallbackAddresses(syntax.url.hostname, route, attemptSignal, Math.min(1_500, Math.floor(attemptTimeoutMs / 2)), routeTls, options)
          attemptSignal.throwIfAborted()
        } catch {
          signal.throwIfAborted()
          route.onFallback?.()
          continue
        }
        if (!addresses.length || !addresses.every(isPublicDirectIpv4)) {
          route.onFallback?.()
          continue
        }
        check = { ok: true, url: syntax.url, addresses }
      } else {
        check = await withSignal(
          () => resolveTarget(
            syntax.url,
            resolve,
            routeUsesRemoteDns(route),
            route.kind === 'direct' ? route.ipFamily : undefined,
            route.kind === 'direct' ? route.ipFamilyStrict : undefined,
          ),
          signal,
        )
      }
      if (!check.ok) throw new ProxyError(check.reason, check.detail, 403, check.transient === true)
      // Enforce media access / private-network scope pre-check on EVERY route, including DoH directFallback.
      if (access && !media?.allowPrivate && !access.scope.permits(check.url, check.addresses, access.entry && hop === 0, false)) {
        throw new ProxyError('media-network-boundary', '自动发现的媒体资源跨到了未授权的本机或局域网来源，请手动添加该来源', 403)
      }
      signal.throwIfAborted()
      const pooled = options.dispatcherPool !== undefined
      const dispatcher = options.dispatcherPool?.get(check.url, check.addresses, attemptTimeoutMs, route, options.connectionScope, routeTls, options.maxHeaderSize)
        ?? (route.kind !== 'direct'
          ? createProxyDispatcher(route, attemptTimeoutMs, { connections: 1, tls: routeTls, maxHeaderSize: options.maxHeaderSize, keepAliveTimeout: 4_000 })
          : createPinnedDispatcher(check.url.hostname, check.addresses, {
            timeoutMs: attemptTimeoutMs, keepAliveTimeout: 4_000, connections: 1, verifyTls: routeTls.verifyTls, maxHeaderSize: options.maxHeaderSize,
          }))
      const abort = () => { void dispatcher.destroy().catch(() => {}) }
      if (!pooled) signal.addEventListener('abort', abort, { once: true })
      let requestStarted = false
      try {
        const onRequestBodySent = options.onRequestBodySent
        const requestDispatcher: Pick<Dispatcher, 'dispatch'> = onRequestBodySent ? {
          dispatch: (request, handler) => {
            const original = handler.onBodySent
            handler.onBodySent = (...args) => {
              onRequestBodySent()
              original?.apply(handler, args)
            }
            return dispatcher.dispatch(request, handler)
          },
        } : dispatcher
        const init: RequestInit & { dispatcher: Pick<Dispatcher, 'dispatch'> } = {
          method, headers: requestHeaders, body,
          redirect: 'manual', signal: attemptSignal, dispatcher: requestDispatcher,
        }
        options.beforeRequest?.()
        attemptSignal.throwIfAborted()
        requestStarted = true
        if (directFallback) {
          const buffered = await withSignal(async () => {
            const result = await doFetch(check.url, init)
            if (attemptSignal.aborted || result.status === 403 || result.status >= 500) {
              void result.body?.cancel().catch(() => {})
              attemptSignal.throwIfAborted()
              throw new ProxyError('upstream-failed', '直连媒体请求失败', 502)
            }
            return result.ok
              ? bufferDirectSegment(result, attemptSignal, signal, new Headers(requestHeaders).get('range'), directBudget)
              : { response: result }
          }, attemptSignal)
          response = buffered.response
          directSegmentHold = 'hold' in buffered ? buffered.hold : undefined
        } else {
          response = await doFetch(check.url, init)
        }
        if (signal.aborted) {
          directSegmentHold?.release()
          await response.body?.cancel().catch(() => {})
          signal.throwIfAborted()
        }
        access?.scope.permits(check.url, check.addresses, access.entry && hop === 0)
        if (!pooled) void dispatcher.close().catch(() => dispatcher.destroy()).catch(() => {})
          .finally(() => signal.removeEventListener('abort', abort))
        break
      } catch (error) {
        directSegmentHold?.release()
        directSegmentHold = undefined
        signal.removeEventListener('abort', abort)
        if (!pooled) await dispatcher.destroy().catch(() => {})
        signal.throwIfAborted()
        if (!requestStarted && !attemptSignal.aborted) throw error
        if (directFallback && (requestStarted || attemptSignal.aborted)) { route.onFallback?.(); continue }
        if (route.kind !== 'direct' && hasNext && isProxyConnectFailure(error)) continue
        if (route.kind === 'direct' || error instanceof Error && error.name === 'AdaptivePullError') throw error
        throw new StreamFailureError(classifyNetworkFailure(error, 'proxy'))
      }
    }
    if (!response) throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理没有可用的连接候选' })

    if (options.manualRedirect || !isRedirect(response.status)) {
      return { response, finalUrl: syntax.url, ...(directSegmentHold ? { directSegmentHold } : {}) }
    }
    const location = response.headers.get('location')
    if (!location) return { response, finalUrl: syntax.url, ...(directSegmentHold ? { directSegmentHold } : {}) }
    // Drain the redirect body and release any direct buffer hold before following Location.
    directSegmentHold?.release()
    await response.body?.cancel().catch(() => {})
    const next = new URL(location, syntax.url)
    if (next.origin !== syntax.url.origin) {
      leftOrigins.add(syntax.url.origin)
      if (credentials && !media) throw new ProxyError('cross-origin-credentials', '禁止将平台登录信息发送到其他来源', 403)
      headers = withoutSourceCredentials(headers)
      // A cross-origin 307/308 must not replay a credential-bearing POST body.
      if (media && !['GET', 'HEAD'].includes(method.toUpperCase())) {
        if ([307, 308].includes(response.status)) {
          if (credentials && body !== undefined) throw new ProxyError('cross-origin-credentials', '无法向其他来源重放带凭据请求体的取流请求', 403)
        } else {
          method = 'GET'; body = undefined
          headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !['content-type', 'content-length'].includes(name.toLowerCase())))
        }
      }
    } else if (media && (response.status === 303 && method !== 'HEAD' || [301, 302].includes(response.status) && method.toUpperCase() === 'POST')) {
      method = 'GET'; body = undefined
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !['content-type', 'content-length'].includes(name.toLowerCase())))
    }
    target = next.toString()
  }

  throw new ProxyError('too-many-redirects', `跳转次数超过 ${maxRedirects} 次`, 502)
}

export function hasSensitiveHeaders(headers?: Record<string, string>): boolean {
  return Object.keys(headers ?? {}).some(sensitiveHeader)
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}
