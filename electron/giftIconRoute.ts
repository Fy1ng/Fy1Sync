import { lookup } from 'node:dns/promises'
import { hostAllowed } from '../server/config'
import { localMediaAddress } from '../server/mediaAccess'
import { networkContext, type NetworkContext } from '../server/networkPolicy'
import { safeFetch, type Resolver } from '../server/safeFetch'
import { detectImageMimeType } from '../server/search/imageStore'
import { isAppOrigin } from './security'

type GiftIconPlatform = 'douyu' | 'bilibili' | 'huya' | 'douyin' | 'twitch' | 'youtube'

const MAX_CACHE_ENTRIES = 160
const MAX_IMAGE_BYTES = 512 * 1024
const MAX_CACHE_TOTAL_BYTES = 12 * 1024 * 1024
const MAX_ACTIVE_FETCHES = 12
const MAX_QUEUED_URLS = 256
const IMAGE_TIMEOUT_MS = 10_000
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'

const PLATFORM_GIFT_HOSTS: ReadonlyArray<{
  readonly platform: GiftIconPlatform
  readonly hosts: readonly string[]
  readonly referer?: string
}> = [
  { platform: 'douyu', hosts: ['*.douyucdn.cn', '*.douyucdn2.cn', '*.douyu.com'], referer: 'https://www.douyu.com/' },
  { platform: 'bilibili', hosts: ['*.hdslb.com'], referer: 'https://live.bilibili.com/' },
  { platform: 'huya', hosts: ['*.huyaimg.com', '*.msstatic.com', '*.huya.com'], referer: 'https://www.huya.com/' },
  { platform: 'douyin', hosts: ['*.douyinpic.com', '*.byteimg.com', '*.bytetos.com'], referer: 'https://live.douyin.com/' },
  { platform: 'twitch', hosts: ['static-cdn.jtvnw.net', 'assets.help.twitch.tv'] },
  { platform: 'youtube', hosts: ['yt3.ggpht.com', 'lh3.googleusercontent.com', 'i.ytimg.com'] },
]

const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])

export interface NormalizedGiftIconTarget {
  readonly url: string
  readonly hostname: string
  readonly platform: GiftIconPlatform
  readonly referer?: string
}

/**
 * Validates and classifies an upstream gift icon URL strictly:
 * HTTPS only, no credentials, no explicit/non-default port, dot-boundary trusted platform CDN host.
 */
export function normalizeGiftIconTarget(raw: unknown): NormalizedGiftIconTarget | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim()
  if (!trimmed || trimmed.length > 1024) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port !== '' || parsed.hash) {
    return null
  }
  const hostname = parsed.hostname.toLowerCase()
  for (const entry of PLATFORM_GIFT_HOSTS) {
    if (hostAllowed(hostname, entry.hosts)) {
      return {
        url: parsed.href,
        hostname,
        platform: entry.platform,
        ...(entry.referer ? { referer: entry.referer } : {}),
      }
    }
  }
  return null
}

async function readBoundedImage(response: Response, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!response.body) return null
  const lengthHeader = response.headers.get('content-length')
  if (lengthHeader !== null && (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) > MAX_IMAGE_BYTES)) {
    await response.body.cancel().catch(() => undefined)
    return null
  }
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (!signal.aborted) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > MAX_IMAGE_BYTES || chunks.length >= 1024) {
        cancel()
        return null
      }
      chunks.push(next.value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
  if (signal.aborted || total === 0) return null
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

type CachedIcon = { readonly bytes: Uint8Array<ArrayBuffer>; readonly type: string }

interface IconFlight {
  readonly target: NormalizedGiftIconTarget
  readonly promise: Promise<CachedIcon | null>
  resolve: (value: CachedIcon | null) => void
  state: 'queued' | 'active' | 'done'
  waiters: number
  controller: AbortController | null
}

export interface GiftIconProxyFailureEvent {
  readonly outcome: '404-invalid-target' | '429-queue-full' | 'dns-blocked-private' | 'upstream-status' | 'body-invalid' | 'mime-rejected' | 'fetch-error'
  readonly host?: string
  readonly status?: number
  readonly detectedMime?: string | null
  readonly headerMime?: string
}

export interface GiftIconProxyOptions {
  readonly offline?: boolean | (() => boolean)
  readonly fetchImpl?: typeof fetch
  readonly resolve?: Resolver
  readonly networkFor?: (platform: GiftIconPlatform) => NetworkContext
  readonly onFailure?: (event: GiftIconProxyFailureEvent) => void
}

/**
 * Bounded, magic-byte-verified, true-LRU proxy for remote platform gift icons under `app://app/gift-icon`.
 * Uses a bounded FIFO concurrency queue so bursts (e.g. 50+ store cards) never fail with HTTP 429 while
 * capping active upstream connections and dropping abandoned queued requests cleanly.
 * Keeps renderer CSP (`img-src 'self' data: blob:`) untouched and never forwards cookies or page referers.
 */
export class GiftIconProxy {
  private readonly cache = new Map<string, CachedIcon>()
  private readonly inflight = new Map<string, IconFlight>()
  private readonly queue: IconFlight[] = []
  private activeCount = 0
  private cachedBytes = 0

  constructor(private readonly options: GiftIconProxyOptions = {}) {}

  private isOffline(): boolean {
    return typeof this.options.offline === 'function' ? this.options.offline() : Boolean(this.options.offline)
  }

  private reportFailure(event: GiftIconProxyFailureEvent): void {
    try { this.options.onFailure?.(event) } catch { /* Isolate observer errors. */ }
  }

  async response(request: Request): Promise<Response> {
    if (this.isOffline()) {
      return new Response(null, { status: 404 })
    }
    if (!isAppOrigin(request.url) || request.method !== 'GET') {
      return new Response(null, { status: 404 })
    }
    const reqUrl = new URL(request.url)
    if (reqUrl.pathname !== '/gift-icon') {
      return new Response(null, { status: 404 })
    }
    const target = normalizeGiftIconTarget(reqUrl.searchParams.get('url'))
    if (!target) {
      this.reportFailure({ outcome: '404-invalid-target' })
      return new Response(null, { status: 404 })
    }

    const hit = this.readCache(target.url)
    if (hit) return this.buildResponse(hit)

    if (request.signal.aborted) {
      return new Response(null, { status: 502 })
    }

    if (!this.inflight.has(target.url) && this.queue.length >= MAX_QUEUED_URLS) {
      this.reportFailure({ outcome: '429-queue-full', host: target.hostname })
      return new Response(null, { status: 429 })
    }

    try {
      const loaded = await this.enqueueAndAwait(target, request.signal)
      if (!loaded) return new Response(null, { status: 502 })
      return this.buildResponse(loaded)
    } catch {
      return new Response(null, { status: 502 })
    }
  }

  dispose(): void {
    this.cache.clear()
    this.cachedBytes = 0
    for (const flight of this.queue.splice(0)) {
      flight.state = 'done'
      if (this.inflight.get(flight.target.url) === flight) this.inflight.delete(flight.target.url)
      flight.resolve(null)
    }
    for (const flight of [...this.inflight.values()]) {
      this.inflight.delete(flight.target.url)
      flight.controller?.abort()
    }
  }

  private readCache(key: string): CachedIcon | null {
    const hit = this.cache.get(key)
    if (!hit) return null
    this.cache.delete(key)
    this.cache.set(key, hit)
    return hit
  }

  private writeCache(key: string, icon: CachedIcon): void {
    const existing = this.cache.get(key)
    if (existing) {
      this.cachedBytes -= existing.bytes.byteLength
      this.cache.delete(key)
    }
    while (this.cache.size >= MAX_CACHE_ENTRIES || this.cachedBytes + icon.bytes.byteLength > MAX_CACHE_TOTAL_BYTES) {
      const oldestKey = this.cache.keys().next().value
      if (!oldestKey) break
      const oldest = this.cache.get(oldestKey)
      this.cache.delete(oldestKey)
      if (oldest) this.cachedBytes -= oldest.bytes.byteLength
    }
    this.cache.set(key, icon)
    this.cachedBytes += icon.bytes.byteLength
  }

  private buildResponse(icon: CachedIcon): Response {
    return new Response(icon.bytes, {
      headers: {
        'Content-Type': icon.type,
        'Content-Length': String(icon.bytes.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=1800',
      },
    })
  }

  private enqueueAndAwait(target: NormalizedGiftIconTarget, callerSignal: AbortSignal): Promise<CachedIcon | null> {
    if (callerSignal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))

    let flight = this.inflight.get(target.url)
    if (!flight) {
      let resolveFlight!: (value: CachedIcon | null) => void
      const promise = new Promise<CachedIcon | null>(resolve => { resolveFlight = resolve })
      flight = {
        target,
        promise,
        resolve: resolveFlight,
        state: 'queued',
        waiters: 0,
        controller: null,
      }
      this.inflight.set(target.url, flight)
      this.queue.push(flight)
    }

    flight.waiters += 1
    this.drainQueue()

    const currentFlight = flight
    return new Promise<CachedIcon | null>((resolve, reject) => {
      let settled = false
      const releaseWaiter = () => {
        currentFlight.waiters = Math.max(0, currentFlight.waiters - 1)
        if (currentFlight.waiters === 0 && currentFlight.state === 'queued') {
          const idx = this.queue.indexOf(currentFlight)
          if (idx >= 0) this.queue.splice(idx, 1)
          currentFlight.state = 'done'
          if (this.inflight.get(currentFlight.target.url) === currentFlight) {
            this.inflight.delete(currentFlight.target.url)
          }
          currentFlight.resolve(null)
        } else if (currentFlight.waiters === 0 && currentFlight.state === 'active') {
          if (this.inflight.get(currentFlight.target.url) === currentFlight) {
            this.inflight.delete(currentFlight.target.url)
          }
          currentFlight.controller?.abort()
        }
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        releaseWaiter()
        reject(new DOMException('Aborted', 'AbortError'))
      }
      if (callerSignal.aborted) {
        onAbort()
        return
      }
      callerSignal.addEventListener('abort', onAbort, { once: true })
      currentFlight.promise.then(
        (value) => {
          if (settled) return
          settled = true
          callerSignal.removeEventListener('abort', onAbort)
          currentFlight.waiters = Math.max(0, currentFlight.waiters - 1)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          callerSignal.removeEventListener('abort', onAbort)
          currentFlight.waiters = Math.max(0, currentFlight.waiters - 1)
          reject(error)
        },
      )
    })
  }

  private drainQueue(): void {
    while (this.activeCount < MAX_ACTIVE_FETCHES && this.queue.length > 0) {
      const next = this.queue.shift()!
      if (next.state !== 'queued' || next.waiters <= 0) continue
      next.state = 'active'
      this.activeCount += 1
      void this.runFlight(next)
    }
  }

  private async runFlight(flight: IconFlight): Promise<void> {
    const target = flight.target
    const controller = new AbortController()
    flight.controller = controller
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS)

    const baseResolve: Resolver = this.options.resolve ?? (async (hostname) => {
      const records = await lookup(hostname, { all: true, verbatim: true })
      return records.map(record => record.address)
    })
    const guardedResolve: Resolver = async (hostname) => {
      const addresses = await baseResolve(hostname)
      if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(addr => localMediaAddress(addr))) {
        this.reportFailure({ outcome: 'dns-blocked-private', host: hostname })
        throw new Error('Blocked private or loopback address for gift icon')
      }
      return addresses
    }

    let result: CachedIcon | null = null
    try {
      const { response } = await safeFetch(target.url, {
        enabled: true,
        hosts: [target.hostname],
        allowNonStandardPorts: false,
        maxRedirects: 0,
        requestTimeoutMs: IMAGE_TIMEOUT_MS,
      }, {
        signal: controller.signal,
        network: this.options.networkFor?.(target.platform) ?? networkContext(target.platform),
        fetchImpl: this.options.fetchImpl,
        resolve: guardedResolve,
        headers: {
          'User-Agent': DEFAULT_UA,
          ...(target.referer ? { Referer: target.referer } : {}),
        },
      })
      if (!response.ok || response.redirected) {
        this.reportFailure({ outcome: 'upstream-status', host: target.hostname, status: response.status })
        await response.body?.cancel().catch(() => undefined)
      } else {
        const headerType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
        const bytes = await readBoundedImage(response, controller.signal)
        if (!bytes) {
          this.reportFailure({ outcome: 'body-invalid', host: target.hostname, headerMime: headerType })
        } else {
          const detected = detectImageMimeType(bytes)
          if (detected && ALLOWED_MIME.has(detected) && (!headerType || headerType === 'application/octet-stream' || ALLOWED_MIME.has(headerType))) {
            const icon: CachedIcon = { bytes, type: detected }
            this.writeCache(target.url, icon)
            result = icon
          } else {
            this.reportFailure({ outcome: 'mime-rejected', host: target.hostname, detectedMime: detected, headerMime: headerType })
          }
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        this.reportFailure({ outcome: 'fetch-error', host: target.hostname })
      }
      result = null
    } finally {
      clearTimeout(timer)
      flight.controller = null
      flight.state = 'done'
      if (this.inflight.get(target.url) === flight) this.inflight.delete(target.url)
      this.activeCount = Math.max(0, this.activeCount - 1)
      flight.resolve(result)
      this.drainQueue()
    }
  }
}
