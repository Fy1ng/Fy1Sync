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
const MAX_INFLIGHT = 16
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

const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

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

export interface GiftIconProxyOptions {
  readonly offline?: boolean
  readonly fetchImpl?: typeof fetch
  readonly resolve?: Resolver
  readonly networkFor?: (platform: GiftIconPlatform) => NetworkContext
}

/**
 * Bounded, magic-byte-verified, true-LRU proxy for remote platform gift icons under `app://app/gift-icon`.
 * Keeps renderer CSP (`img-src 'self' data: blob:`) untouched and never forwards cookies or page referers.
 */
export class GiftIconProxy {
  private readonly cache = new Map<string, CachedIcon>()
  private readonly inflight = new Map<string, Promise<CachedIcon | null>>()
  private cachedBytes = 0

  constructor(private readonly options: GiftIconProxyOptions = {}) {}

  async response(request: Request): Promise<Response> {
    if (this.options.offline) {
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
      return new Response(null, { status: 404 })
    }

    const hit = this.readCache(target.url)
    if (hit) return this.buildResponse(hit)

    if (!this.inflight.has(target.url) && this.inflight.size >= MAX_INFLIGHT) {
      return new Response(null, { status: 429 })
    }

    try {
      request.signal.throwIfAborted()
      const loaded = await this.fetchAndCache(target, request.signal)
      if (!loaded) return new Response(null, { status: 502 })
      return this.buildResponse(loaded)
    } catch {
      return new Response(null, { status: 502 })
    }
  }

  dispose(): void {
    this.cache.clear()
    this.inflight.clear()
    this.cachedBytes = 0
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

  private fetchAndCache(target: NormalizedGiftIconTarget, callerSignal: AbortSignal): Promise<CachedIcon | null> {
    const shared = this.inflight.get(target.url)
    if (shared) return this.awaitWithAbort(shared, callerSignal)

    const baseResolve: Resolver = this.options.resolve ?? (async (hostname) => {
      const records = await lookup(hostname, { all: true, verbatim: true })
      return records.map(record => record.address)
    })
    const guardedResolve: Resolver = async (hostname) => {
      const addresses = await baseResolve(hostname)
      if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(addr => localMediaAddress(addr))) {
        throw new Error('Blocked private or loopback address for gift icon')
      }
      return addresses
    }

    const work = (async (): Promise<CachedIcon | null> => {
      const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
      try {
        const { response } = await safeFetch(target.url, {
          enabled: true,
          hosts: [target.hostname],
          allowNonStandardPorts: false,
          maxRedirects: 0,
          requestTimeoutMs: IMAGE_TIMEOUT_MS,
        }, {
          signal: timeout,
          network: this.options.networkFor?.(target.platform) ?? networkContext(target.platform),
          fetchImpl: this.options.fetchImpl,
          resolve: guardedResolve,
          headers: {
            'User-Agent': DEFAULT_UA,
            ...(target.referer ? { Referer: target.referer } : {}),
          },
        })
        if (!response.ok || response.redirected) {
          await response.body?.cancel().catch(() => undefined)
          return null
        }
        const headerType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
        const bytes = await readBoundedImage(response, timeout)
        if (!bytes) return null
        const detected = detectImageMimeType(bytes)
        if (!detected || !ALLOWED_MIME.has(detected)) return null
        if (headerType && headerType !== 'application/octet-stream' && !ALLOWED_MIME.has(headerType)) {
          return null
        }
        const icon: CachedIcon = { bytes, type: detected }
        this.writeCache(target.url, icon)
        return icon
      } catch {
        return null
      }
    })().finally(() => {
      if (this.inflight.get(target.url) === work) this.inflight.delete(target.url)
    })

    this.inflight.set(target.url, work)
    return this.awaitWithAbort(work, callerSignal)
  }

  private awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }
}
