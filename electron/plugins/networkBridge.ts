import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mediaRequestPolicy, type ProxyConfig, type RequestPolicy } from '../../server/config'
import { mediaChild, mediaEntry, type MediaAccess, type MediaAccessScope } from '../../server/mediaAccess'
import { networkContext, type NetworkContext } from '../../server/networkPolicy'
import { MAX_PLATFORM_RESPONSE_BYTES } from '../../server/platformResponse'
import type { PlatformKind } from '../../server/platforms/types'
import { safeFetch, type Resolver } from '../../server/safeFetch'
import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginNetStreamRequest,
} from '../../packages/plugin-sdk'
import type { DouyuPluginBridge } from './douyuBridge'
import type { PluginAuthBridge } from './authBridge'

const MAX_MEDIA_SCOPES = 256
const MEDIA_SCOPE_TTL_MS = 30 * 60_000
const MAX_ACTIVE_STREAMS_PER_OWNER = 16
const MAX_STREAM_CHUNK_BYTES = 256 * 1024
const MAX_RESPONSE_BYTES_CEILING = 8 * 1_048_576
const MAX_CHUNKS = 16_384
const BILIBILI_MAX_OUTBOUND_COOKIE_HEADER_BYTES = 8_192
const BILIBILI_REQUIRED_OUTBOUND_COOKIES = ['SESSDATA', 'DedeUserID', 'bili_jct'] as const
const BILIBILI_PRIORITY_OUTBOUND_COOKIES = [
  'SESSDATA',
  'DedeUserID',
  'DedeUserID__ckMd5',
  'bili_jct',
  'buvid3',
  'buvid4',
  'buvid_fp',
  'b_nut',
  '_uuid',
  'LIVE_BUVID',
  'sid',
  'bili_ticket',
] as const

export function compactBilibiliOutboundCookieHeader(
  header: string,
  maxBytes = BILIBILI_MAX_OUTBOUND_COOKIE_HEADER_BYTES,
): string {
  if (Buffer.byteLength(header, 'utf8') <= maxBytes) return header
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const name = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (!name || /[\x00-\x1f\x7f]/.test(name) || /[\x00-\x1f\x7f]/.test(value)) continue
    if (!values.has(name)) values.set(name, value)
  }
  if (values.size === 0) return header.slice(0, maxBytes)
  const parts: string[] = []
  const included = new Set<string>()
  let total = 0
  const tryPush = (name: string, value: string, required: boolean): void => {
    if (included.has(name)) return
    const entry = `${name}=${value}`
    const entryBytes = Buffer.byteLength(entry, 'utf8')
    const added = parts.length === 0 ? entryBytes : entryBytes + 2
    if (!required && total + added > maxBytes) return
    parts.push(entry)
    included.add(name)
    total += added
  }
  for (const key of BILIBILI_REQUIRED_OUTBOUND_COOKIES) {
    const value = values.get(key)
    if (value !== undefined) tryPush(key, value, true)
  }
  for (const key of BILIBILI_PRIORITY_OUTBOUND_COOKIES) {
    const value = values.get(key)
    if (value !== undefined) tryPush(key, value, false)
  }
  for (const [name, value] of values) {
    tryPush(name, value, false)
  }
  const compacted = parts.join('; ')
  if (Buffer.byteLength(compacted, 'utf8') > maxBytes) {
    throw Object.assign(new Error('B 站鉴权 Cookie 超出长度限制，请重新登录'), { code: 'cookie-too-large' })
  }
  return compacted
}

export interface PluginOfflineStreamResult {
  readonly status: number
  readonly ok: boolean
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly chunks: readonly Uint8Array[] | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>
}

export type PluginOfflineNetHandler = (
  input: PluginNetRequest,
  signal: AbortSignal,
) => Promise<PluginNetResponse | null>

export type PluginOfflineStreamHandler = (
  input: PluginNetStreamRequest,
  signal: AbortSignal,
) => Promise<PluginOfflineStreamResult | null>

export interface PluginNetworkBridgeDeps {
  proxy: ProxyConfig
  authBridge?: PluginAuthBridge
  douyuBridge?: DouyuPluginBridge
  network?: (platform: PlatformKind | null) => NetworkContext
  mediaNetwork?: (platform: PlatformKind | null) => NetworkContext
  fetchImpl?: typeof fetch
  resolve?: Resolver
  offlineNetHandler?: PluginOfflineNetHandler
  offlineStreamHandler?: PluginOfflineStreamHandler
  /** Strict offline E2E fail-closed guard: unmatched HTTP/stream requests reject immediately without real DNS or network egress. */
  offlineFailClosed?: boolean
  now?: () => number
}

interface StoredMediaScope {
  readonly scope: MediaAccessScope
  readonly ownerKey: string
  readonly createdAt: number
}

interface ActivePullStream {
  readonly streamId: string
  readonly ownerKey: string
  readonly controller: AbortController
  readonly nextSourceChunk: () => Promise<Uint8Array | null>
  readonly cancelSource: () => Promise<void>
  pendingTail: Uint8Array | null
  closed: boolean
}

function readBoundedBytes(response: Response, signal: AbortSignal, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const limit = Math.max(1, Math.min(maxBytes, MAX_RESPONSE_BYTES_CEILING))
  const cancelBody = () => { void response.body?.cancel().catch(() => {}) }
  if (signal.aborted) {
    cancelBody()
    return Promise.reject(new DOMException('Platform response cancelled.', 'AbortError'))
  }
  const advertised = response.headers.get('content-length')
  if (advertised !== null && (!/^\d+$/.test(advertised) || Number(advertised) > limit)) {
    cancelBody()
    return Promise.reject(new Error('响应体积超出限制'))
  }
  if (!response.body) return Promise.resolve(new Uint8Array(new ArrayBuffer(0)))
  return (async () => {
    const reader = response.body!.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    const cancel = () => { void reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      for (;;) {
        if (signal.aborted) throw new DOMException('Platform response cancelled.', 'AbortError')
        const next = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          const onAbort = () => {
            signal.removeEventListener('abort', onAbort)
            reject(new DOMException('Platform response cancelled.', 'AbortError'))
          }
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) { onAbort(); return }
          reader.read().then(
            value => {
              signal.removeEventListener('abort', onAbort)
              if (signal.aborted) reject(new DOMException('Platform response cancelled.', 'AbortError'))
              else resolve(value)
            },
            error => {
              signal.removeEventListener('abort', onAbort)
              reject(error)
            },
          )
        })
        if (next.done) break
        size += next.value.byteLength
        if (size > limit || chunks.length >= MAX_CHUNKS) throw new Error('响应体积超出限制')
        chunks.push(next.value)
      }
      if (signal.aborted) throw new DOMException('Platform response cancelled.', 'AbortError')
      const out = new Uint8Array(new ArrayBuffer(size))
      let offset = 0
      for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
      return out
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    }
  })()
}

function normalizeHeaders(response: Response): { headers: Record<string, string>; setCookies: string[] } {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() !== 'set-cookie') headers[name.toLowerCase()] = value
  })
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')!] : [])
  if (setCookies.length > 0) {
    headers['set-cookie'] = setCookies.join('\n')
  }
  return { headers, setCookies }
}

function makeAuthChangedError(): Error & { code: string; dispatched: boolean } {
  const err = new Error('账号状态已变化，已中止请求') as Error & { code: string; dispatched: boolean }
  err.code = 'auth-changed'
  err.dispatched = false
  return err
}

function cloneUndispatchedError(error: unknown, aborted: boolean): Error & {
  code?: string
  reason?: string
  stage?: string
  status?: number
  source?: string
  failure?: unknown
  dispatched: false
} {
  const src = error && typeof error === 'object'
    ? (error as {
        name?: unknown
        message?: unknown
        code?: unknown
        reason?: unknown
        stage?: unknown
        status?: unknown
        source?: unknown
        failure?: { code?: unknown; reason?: unknown; stage?: unknown; status?: unknown; source?: unknown }
      })
    : null
  const message = error instanceof Error
    ? error.message
    : (typeof src?.message === 'string' ? src.message : String(error))
  const cloned = new Error(message, { cause: error }) as Error & {
    code?: string
    reason?: string
    stage?: string
    status?: number
    source?: string
    failure?: unknown
    dispatched: false
  }
  if (typeof src?.name === 'string' && src.name) cloned.name = src.name
  const code = typeof src?.failure?.code === 'string'
    ? src.failure.code
    : (typeof src?.code === 'string' ? src.code : (aborted ? 'aborted' : undefined))
  const reason = typeof src?.failure?.reason === 'string'
    ? src.failure.reason
    : (typeof src?.reason === 'string' ? src.reason : undefined)
  const stage = typeof src?.failure?.stage === 'string'
    ? src.failure.stage
    : (typeof src?.stage === 'string' ? src.stage : undefined)
  const status = typeof src?.failure?.status === 'number'
    ? src.failure.status
    : (typeof src?.status === 'number' ? src.status : undefined)
  const source = typeof src?.failure?.source === 'string'
    ? src.failure.source
    : (typeof src?.source === 'string' ? src.source : undefined)
  if (code !== undefined) cloned.code = code
  if (reason !== undefined) cloned.reason = reason
  if (stage !== undefined) cloned.stage = stage
  if (status !== undefined) cloned.status = status
  if (source !== undefined) cloned.source = source
  if (src?.failure !== undefined) cloned.failure = src.failure
  cloned.dispatched = false
  return cloned
}

function toUint8Array(value: unknown): Uint8Array | undefined {
  if (value === undefined || value === null) return undefined
  if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return undefined
}

/**
 * Generalized Main-process HTTP + binary + MediaAccessScope + pull-credited stream bridge.
 * All requests and streams are tagged with `ownerKey = ${pluginId}:${generation}` so a single
 * plugin crash/reload cleans up only that plugin's transport resources.
 */
export class PluginNetworkBridge {
  private readonly now: () => number
  private readonly pendingAborts = new Map<string, { ownerKey: string; controller: AbortController }>()
  private readonly pendingStreamOpens = new Map<string, { ownerKey: string; controller: AbortController }>()
  private readonly mediaScopes = new Map<string, StoredMediaScope>()
  private readonly activeStreams = new Map<string, ActivePullStream>()
  private readonly contextStorage = new AsyncLocalStorage<{ readonly platform?: string; readonly network: NetworkContext }>()
  private readonly callContexts = new Map<string, { readonly platform?: string; readonly network: NetworkContext }>()
  private offlineNetHandler?: PluginOfflineNetHandler
  private offlineStreamHandler?: PluginOfflineStreamHandler
  private douyuBridge?: DouyuPluginBridge
  private disposed = false

  constructor(private readonly deps: PluginNetworkBridgeDeps) {
    this.now = deps.now ?? Date.now
    this.offlineNetHandler = deps.offlineNetHandler
    this.offlineStreamHandler = deps.offlineStreamHandler
    this.douyuBridge = deps.douyuBridge
  }

  runWithNetwork<T>(platform: string | undefined, network: NetworkContext, fn: () => Promise<T>): Promise<T> {
    const entry = platform ? { platform, network } : { network }
    return this.contextStorage.run(entry, () => fn())
  }

  getCurrentContextOverride(): { readonly platform?: string; readonly network: NetworkContext } | undefined {
    return this.contextStorage.getStore()
  }

  bindCallContext(
    ownerKey: string,
    callId: string,
    override: { readonly platform?: string; readonly network: NetworkContext },
  ): void {
    this.callContexts.set(`${ownerKey}:${callId}`, override)
  }

  unbindCallContext(ownerKey: string, callId: string): void {
    this.callContexts.delete(`${ownerKey}:${callId}`)
  }

  setDouyuBridge(bridge?: DouyuPluginBridge): void {
    this.douyuBridge = bridge
  }

  setOfflineHandlers(handlers: {
    net?: PluginOfflineNetHandler
    stream?: PluginOfflineStreamHandler
  }): void {
    this.offlineNetHandler = handlers.net
    this.offlineStreamHandler = handlers.stream
  }

  /** Reconstruct Main-owned MediaAccess authority from a plugin-returned `mediaScopeId`. */
  resolveMediaAccess(mediaScopeId: string, isChild = true): MediaAccess | undefined {
    const entry = this.mediaScopes.get(mediaScopeId)
    if (!entry) return undefined
    if (this.now() - entry.createdAt > MEDIA_SCOPE_TTL_MS) {
      this.mediaScopes.delete(mediaScopeId)
      return undefined
    }
    // Refresh LRU position.
    this.mediaScopes.delete(mediaScopeId)
    this.mediaScopes.set(mediaScopeId, entry)
    return { scope: entry.scope, entry: !isChild }
  }

  private storeMediaScope(ownerKey: string, scope: MediaAccessScope): string {
    const id = randomUUID()
    if (this.mediaScopes.size >= MAX_MEDIA_SCOPES) {
      const oldest = this.mediaScopes.keys().next().value
      if (oldest !== undefined) this.mediaScopes.delete(oldest)
    }
    this.mediaScopes.set(id, { scope, ownerKey, createdAt: this.now() })
    return id
  }

  private selectNetwork(
    ownerKey: string,
    platform: string | undefined,
    purpose: 'api' | 'media' | undefined,
    parentCallId?: string,
  ): NetworkContext {
    if (parentCallId) {
      const bound = this.callContexts.get(`${ownerKey}:${parentCallId}`)
      if (bound && (!platform || !bound.platform || bound.platform === platform)) {
        return bound.network
      }
    }
    const local = this.contextStorage.getStore()
    if (local && (!platform || !local.platform || local.platform === platform)) {
      return local.network
    }
    const plat = (platform ?? null) as PlatformKind | null
    if (purpose === 'media') {
      return this.deps.mediaNetwork?.(plat) ?? this.deps.network?.(plat) ?? networkContext(plat)
    }
    return this.deps.network?.(plat) ?? networkContext(plat)
  }

  private async prepareHeadersAndAuth(
    rawHeaders: Readonly<Record<string, string>> | undefined,
    url: URL,
    authPlatform: string | undefined,
    authEpoch: string | number | undefined,
    douyuAccountId: string | undefined,
    authCheckOnly?: boolean,
  ): Promise<{ headers: Record<string, string>; beforeRequest?: () => void }> {
    const headers: Record<string, string> = { ...(rawHeaders ?? {}) }
    if (authCheckOnly && (!authPlatform || authEpoch === undefined)) {
      throw Object.assign(new Error('authCheckOnly 必须同时提供 authPlatform 和 authEpoch'), {
        code: 'invalid-arguments',
        dispatched: false,
      })
    }
    if (!authPlatform) return { headers }
    const auth = this.deps.authBridge
    if (!auth) throw new Error('宿主鉴权桥接不可用')
    const checkEpoch = () => {
      const sync = auth.getRevisionSync(authPlatform)
      if (sync.busy) throw makeAuthChangedError()
      if (authEpoch !== undefined && String(sync.revision) !== String(authEpoch)) {
        throw makeAuthChangedError()
      }
    }
    checkEpoch()
    if (authCheckOnly) return { headers, beforeRequest: checkEpoch }
    if (authPlatform === 'twitch') {
      const hasAuth = Object.keys(headers).some(k => k.toLowerCase() === 'authorization')
      if (!hasAuth) {
        const token = await auth.getAuthorization('twitch', url.href)
        checkEpoch()
        if (token) headers.authorization = token
      }
      return { headers, beforeRequest: checkEpoch }
    }
    const cookie = await auth.getCookieHeader(authPlatform, url.href, douyuAccountId ? { accountId: douyuAccountId } : undefined)
    checkEpoch()
    if (cookie) {
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === 'cookie') delete headers[existing]
      }
      headers.cookie = authPlatform === 'bilibili'
        ? compactBilibiliOutboundCookieHeader(cookie)
        : cookie
    }
    return { headers, beforeRequest: checkEpoch }
  }

  abortRequest(ownerKey: string, requestId: string): void {
    const mapKey = `${ownerKey}:${requestId}`
    const pending = this.pendingAborts.get(mapKey)
    if (pending) {
      this.pendingAborts.delete(mapKey)
      pending.controller.abort()
    }
  }

  async request(
    ownerKey: string,
    generation: number,
    input: PluginNetRequest,
    parentCallId?: string,
  ): Promise<PluginNetResponse> {
    if (this.disposed) throw cloneUndispatchedError(new Error('插件网络桥接已关闭'), false)
    // Preserve Douyu write-lease & supplemental CSRF semantics via DouyuPluginBridge.
    if ((input.leaseId || input.douyuAccountId) && this.douyuBridge && !input.authPlatform) {
      return this.douyuBridge.netRequest(generation, input)
    }

    const controller = new AbortController()
    const mapKey = input.requestId ? `${ownerKey}:${input.requestId}` : null
    if (mapKey) this.pendingAborts.set(mapKey, { ownerKey, controller })

    let httpDispatched = false
    let activeNetworkSignal: AbortSignal | undefined
    try {
      const parsedUrl = new URL(input.url)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('插件网络请求仅支持 HTTP/HTTPS 协议')
      }

      // Verify authEpoch & inject auth BEFORE offline or real dispatch!
      const { headers, beforeRequest } = await this.prepareHeadersAndAuth(
        input.headers,
        parsedUrl,
        input.authPlatform,
        input.authEpoch,
        input.douyuAccountId,
        input.authCheckOnly,
      )

      const bodyBytesInput = toUint8Array(input.body)
      const normalizedInput: PluginNetRequest = {
        ...input,
        headers,
        ...(bodyBytesInput !== undefined ? { body: new Uint8Array(bodyBytesInput) } : {}),
      }

      // Establish or reuse MediaAccessScope for media fetches (even in offline mode!).
      let mediaAccess: MediaAccess | undefined
      let responseMediaScopeId: string | undefined
      if (input.mediaScopeId) {
        const inherited = this.resolveMediaAccess(input.mediaScopeId, true)
        if (!inherited) {
          throw new Error('媒体作用域已过期或无效')
        }
        mediaAccess = mediaChild(inherited)
        responseMediaScopeId = input.mediaScopeId
      } else if (input.networkPurpose === 'media') {
        mediaAccess = mediaEntry(parsedUrl.href)
        responseMediaScopeId = this.storeMediaScope(ownerKey, mediaAccess.scope)
      }

      if (this.offlineNetHandler) {
        beforeRequest?.()
        controller.signal.throwIfAborted()
        httpDispatched = true
        const intercepted = await this.offlineNetHandler(normalizedInput, controller.signal)
        if (intercepted) {
          return {
            ...intercepted,
            ...(responseMediaScopeId && !intercepted.mediaScopeId ? { mediaScopeId: responseMediaScopeId } : {}),
          }
        }
        httpDispatched = false
      }

      // If Douyu offline fixture is active and no general offline handler caught it, let douyuBridge intercept.
      if (this.douyuBridge && (input.platform === 'douyu' || /(^|\.)douyu(?:cdn)?\.(?:com|cn)$/i.test(parsedUrl.hostname))) {
        // Only fall through to douyuBridge when no binary/mediaScope features are needed.
        if (input.responseType !== 'bytes' && !input.networkPurpose && !input.mediaScopeId && !input.authPlatform) {
          httpDispatched = true
          return await this.douyuBridge.netRequest(generation, normalizedInput)
        }
      }

      if (this.deps.offlineFailClosed) {
        throw new Error(`默认离线测试禁止插件网络请求: ${parsedUrl.origin}${parsedUrl.pathname}`)
      }

      const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, 120_000)
        : this.deps.proxy.requestTimeoutMs
      const maxRedirects = input.redirect === 'manual' ? 0 : this.deps.proxy.maxRedirects

      const policy: RequestPolicy = input.networkPurpose === 'media'
        ? { ...mediaRequestPolicy(this.deps.proxy), maxRedirects, requestTimeoutMs: timeoutMs }
        : {
            ...this.deps.proxy,
            enabled: true,
            hosts: [...new Set([...this.deps.proxy.hosts, parsedUrl.hostname.toLowerCase()])],
            maxRedirects,
            requestTimeoutMs: timeoutMs,
          }

      const network = this.selectNetwork(ownerKey, input.platform, input.networkPurpose, parentCallId)
      activeNetworkSignal = network.signal
      const requestBody = bodyBytesInput !== undefined ? new Uint8Array(bodyBytesInput) : (typeof input.body === 'string' ? input.body : undefined)

      const wrappedBeforeRequest = () => {
        beforeRequest?.()
        controller.signal.throwIfAborted()
        network.signal?.throwIfAborted()
        httpDispatched = true
      }

      const { response, finalUrl } = await safeFetch(parsedUrl.href, policy, {
        method: input.method ?? 'GET',
        headers,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        signal: controller.signal,
        network,
        ...(input.redirect === 'manual' ? { manualRedirect: true } : {}),
        beforeRequest: wrappedBeforeRequest,
        ...(mediaAccess ? { mediaAccess } : {}),
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.resolve ? { resolve: this.deps.resolve } : {}),
      })

      const maxBytes = typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
        ? input.maxBytes
        : MAX_PLATFORM_RESPONSE_BYTES
      const { headers: outHeaders, setCookies } = normalizeHeaders(response)

      if (input.responseType === 'bytes') {
        const bodyBytes = await readBoundedBytes(response, controller.signal, maxBytes)
        return {
          status: response.status,
          ok: response.ok,
          url: finalUrl.href,
          headers: outHeaders,
          bodyText: '',
          bodyBytes,
          ...(setCookies.length > 0 ? { setCookies } : {}),
          ...(responseMediaScopeId ? { mediaScopeId: responseMediaScopeId } : {}),
          dispatched: true,
        }
      }

      const bytes = await readBoundedBytes(response, controller.signal, maxBytes)
      const bodyText = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
      return {
        status: response.status,
        ok: response.ok,
        url: finalUrl.href,
        headers: outHeaders,
        bodyText,
        ...(setCookies.length > 0 ? { setCookies } : {}),
        ...(responseMediaScopeId ? { mediaScopeId: responseMediaScopeId } : {}),
        dispatched: true,
      }
    } catch (error) {
      if (!httpDispatched && (error as { dispatched?: unknown } | null)?.dispatched !== true) {
        throw cloneUndispatchedError(error, controller.signal.aborted || activeNetworkSignal?.aborted === true)
      }
      throw error
    } finally {
      if (mapKey) this.pendingAborts.delete(mapKey)
    }
  }

  /** Abort an in-flight `openStream` before response headers settle so no stream handle leaks. */
  abortStreamOpen(ownerKey: string, requestId: string): void {
    const openKey = `${ownerKey}:${requestId}`
    const pending = this.pendingStreamOpens.get(openKey)
    if (!pending) return
    this.pendingStreamOpens.delete(openKey)
    pending.controller.abort()
  }

  /** Opens a pull-credited HTTP stream; Main never pushes chunks without an explicit worker pull. */
  async openStream(
    ownerKey: string,
    input: PluginNetStreamRequest,
    requestId?: string,
    parentCallId?: string,
  ): Promise<{ streamId: string; status: number; ok: boolean; url: string; headers: Record<string, string> }> {
    if (this.disposed) throw new Error('插件网络桥接已关闭')
    let ownerStreamCount = 0
    for (const active of this.activeStreams.values()) {
      if (active.ownerKey === ownerKey) ownerStreamCount += 1
    }
    if (ownerStreamCount >= MAX_ACTIVE_STREAMS_PER_OWNER) {
      throw new Error('插件流式连接数已达上限')
    }

    const parsedUrl = new URL(input.url)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('插件流式请求仅支持 HTTP/HTTPS 协议')
    }

    const controller = new AbortController()
    const openKey = requestId ? `${ownerKey}:${requestId}` : null
    if (openKey) {
      this.pendingStreamOpens.set(openKey, { ownerKey, controller })
    }
    const throwAborted = (): never => {
      throw Object.assign(new Error('流式请求已取消'), { code: 'aborted' })
    }

    try {
      const { headers, beforeRequest } = await this.prepareHeadersAndAuth(
        input.headers,
        parsedUrl,
        input.authPlatform,
        input.authEpoch,
        undefined,
      )
      if (controller.signal.aborted || this.disposed) throwAborted()
      const bodyBytesInput = toUint8Array(input.body)
      const normalizedInput: PluginNetStreamRequest = {
        ...input,
        headers,
        ...(bodyBytesInput !== undefined ? { body: new Uint8Array(bodyBytesInput) } : {}),
      }

      const streamId = randomUUID()

      if (this.offlineStreamHandler) {
        beforeRequest?.()
        const mocked = await this.offlineStreamHandler(normalizedInput, controller.signal)
        if (mocked) {
          let nextSourceChunk: () => Promise<Uint8Array | null>
          let cancelSource: () => Promise<void>
          if (Array.isArray(mocked.chunks)) {
            let idx = 0
            const list = mocked.chunks
            nextSourceChunk = async () => {
              if (controller.signal.aborted || idx >= list.length) return null
              const item = list[idx++]!
              return new Uint8Array(item)
            }
            cancelSource = async () => { idx = list.length }
          } else if (mocked.chunks instanceof ReadableStream) {
            const reader = mocked.chunks.getReader()
            nextSourceChunk = async () => {
              if (controller.signal.aborted) return null
              const res = await reader.read()
              return res.done ? null : new Uint8Array(res.value)
            }
            cancelSource = async () => {
              try { await reader.cancel() } catch { /* Ignore cancel errors. */ }
              try { reader.releaseLock() } catch { /* Ignore lock release errors. */ }
            }
          } else {
            const iter = (mocked.chunks as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
            nextSourceChunk = async () => {
              if (controller.signal.aborted) return null
              const res = await iter.next()
              return res.done ? null : new Uint8Array(res.value)
            }
            cancelSource = async () => {
              try { await iter.return?.() } catch { /* Ignore iterator return errors. */ }
            }
          }

          if (controller.signal.aborted || this.disposed) {
            await cancelSource()
            throwAborted()
          }

          this.activeStreams.set(streamId, {
            streamId,
            ownerKey,
            controller,
            nextSourceChunk,
            cancelSource,
            pendingTail: null,
            closed: false,
          })
          return {
            streamId,
            status: mocked.status,
            ok: mocked.ok,
            url: mocked.url,
            headers: { ...mocked.headers },
          }
        }
        if (controller.signal.aborted || this.disposed) throwAborted()
      }

      if (this.deps.offlineFailClosed) {
        throw new Error(`默认离线测试禁止插件流式请求: ${parsedUrl.origin}${parsedUrl.pathname}`)
      }

      const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, 120_000)
        : this.deps.proxy.requestTimeoutMs
      const policy: RequestPolicy = input.networkPurpose === 'media'
        ? { ...mediaRequestPolicy(this.deps.proxy), requestTimeoutMs: timeoutMs }
        : {
            ...this.deps.proxy,
            enabled: true,
            hosts: [...new Set([...this.deps.proxy.hosts, parsedUrl.hostname.toLowerCase()])],
            requestTimeoutMs: timeoutMs,
          }
      const network = this.selectNetwork(ownerKey, input.platform, input.networkPurpose, parentCallId)
      const requestBody = bodyBytesInput !== undefined ? new Uint8Array(bodyBytesInput) : (typeof input.body === 'string' ? input.body : undefined)
      const mediaAccess = input.networkPurpose === 'media' ? mediaEntry(parsedUrl.href) : undefined

      const { response, finalUrl } = await safeFetch(parsedUrl.href, policy, {
        method: input.method ?? 'GET',
        headers,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        signal: controller.signal,
        network,
        ...(beforeRequest ? { beforeRequest } : {}),
        ...(mediaAccess ? { mediaAccess } : {}),
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.resolve ? { resolve: this.deps.resolve } : {}),
      })

      if (controller.signal.aborted || this.disposed) {
        try { await response.body?.cancel() } catch { /* Ignore cancel errors. */ }
        throwAborted()
      }

      const { headers: outHeaders } = normalizeHeaders(response)
      const reader = response.body?.getReader()
      const streamRecord: ActivePullStream = {
        streamId,
        ownerKey,
        controller,
        nextSourceChunk: async () => {
          if (!reader || controller.signal.aborted) return null
          const res = await reader.read()
          return res.done ? null : new Uint8Array(res.value)
        },
        cancelSource: async () => {
          if (!reader) return
          try { await reader.cancel() } catch { /* Ignore cancel errors. */ }
          try { reader.releaseLock() } catch { /* Ignore lock errors. */ }
        },
        pendingTail: null,
        closed: false,
      }
      this.activeStreams.set(streamId, streamRecord)
      return {
        streamId,
        status: response.status,
        ok: response.ok,
        url: finalUrl.href,
        headers: outHeaders,
      }
    } finally {
      if (openKey && this.pendingStreamOpens.get(openKey)?.controller === controller) {
        this.pendingStreamOpens.delete(openKey)
      }
    }
  }

  /** Pulls one bounded chunk (<= 256 KiB) from an open stream owned by `ownerKey`. */
  async pullStream(ownerKey: string, streamId: string): Promise<{ done: true } | { done: false; chunk: Uint8Array }> {
    const stream = this.activeStreams.get(streamId)
    if (!stream || stream.ownerKey !== ownerKey || stream.closed) {
      return { done: true }
    }
    try {
      let source = stream.pendingTail
      stream.pendingTail = null
      while (!source || source.byteLength === 0) {
        if (stream.closed || stream.controller.signal.aborted) {
          await this.closeStream(ownerKey, streamId)
          return { done: true }
        }
        source = await stream.nextSourceChunk()
        if (source === null) {
          await this.closeStream(ownerKey, streamId)
          return { done: true }
        }
      }
      if (source.byteLength > MAX_STREAM_CHUNK_BYTES) {
        const head = source.slice(0, MAX_STREAM_CHUNK_BYTES)
        stream.pendingTail = source.slice(MAX_STREAM_CHUNK_BYTES)
        return { done: false, chunk: head }
      }
      return { done: false, chunk: source }
    } catch (error) {
      await this.closeStream(ownerKey, streamId)
      throw error
    }
  }

  async closeStream(ownerKey: string, streamId: string): Promise<void> {
    const stream = this.activeStreams.get(streamId)
    if (!stream || stream.ownerKey !== ownerKey) return
    if (stream.closed) return
    stream.closed = true
    stream.pendingTail = null
    this.activeStreams.delete(streamId)
    stream.controller.abort()
    await stream.cancelSource()
  }

  /** Tear down ONLY requests & streams belonging to the exiting worker generation. */
  onWorkerExit(ownerKey: string): void {
    for (const [key, entry] of [...this.pendingAborts.entries()]) {
      if (entry.ownerKey !== ownerKey) continue
      this.pendingAborts.delete(key)
      entry.controller.abort()
    }
    for (const [key, entry] of [...this.pendingStreamOpens.entries()]) {
      if (entry.ownerKey !== ownerKey) continue
      this.pendingStreamOpens.delete(key)
      entry.controller.abort()
    }
    for (const [streamId, stream] of [...this.activeStreams.entries()]) {
      if (stream.ownerKey !== ownerKey) continue
      void this.closeStream(ownerKey, streamId)
    }
    for (const [scopeId, entry] of [...this.mediaScopes.entries()]) {
      if (entry.ownerKey === ownerKey) this.mediaScopes.delete(scopeId)
    }
    const callPrefix = `${ownerKey}:`
    for (const key of [...this.callContexts.keys()]) {
      if (key.startsWith(callPrefix)) this.callContexts.delete(key)
    }
  }

  activeStreamCount(ownerKey?: string): number {
    if (!ownerKey) return this.activeStreams.size
    let count = 0
    for (const stream of this.activeStreams.values()) {
      if (stream.ownerKey === ownerKey) count += 1
    }
    return count
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.pendingAborts.values()) entry.controller.abort()
    this.pendingAborts.clear()
    for (const entry of this.pendingStreamOpens.values()) entry.controller.abort()
    this.pendingStreamOpens.clear()
    for (const stream of [...this.activeStreams.values()]) {
      void this.closeStream(stream.ownerKey, stream.streamId)
    }
    this.activeStreams.clear()
    this.mediaScopes.clear()
    this.callContexts.clear()
  }
}
