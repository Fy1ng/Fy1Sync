import { createHash } from 'node:crypto'
import { hostAllowed } from '../config'
import { networkContext, type NetworkContext } from '../networkPolicy'
import { safeFetch, type Resolver } from '../safeFetch'
import { isAppOrigin } from '../../electron/security'
import type { LiveSearchPlatform } from './types'

/** Image proxy covers live search platforms, Douyin following avatars, and dynamic plugin platforms. */
export type ImageProxyPlatform = LiveSearchPlatform | 'douyin' | (string & {})

const TOKEN_RE = /^[a-f0-9]{32}$/
const MAX_TOKENS = 2000
const MAX_CACHE_ENTRIES = 160
const MAX_IMAGE_BYTES = 512 * 1024
const MAX_CACHE_TOTAL_BYTES = 24 * 1024 * 1024
const IMAGE_TIMEOUT_MS = 10_000
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'

const IMAGE_HOSTS: Record<string, readonly string[]> = {
  douyu: ['*.douyucdn.cn', '*.douyucdn2.cn'],
  huya: ['*.msstatic.com', '*.huya.com'],
  bilibili: ['*.hdslb.com'],
  douyin: ['*.douyinpic.com', '*.douyincdn.com', '*.byteimg.com', '*.bytecdn.cn'],
  twitch: ['static-cdn.jtvnw.net'],
  youtube: ['i.ytimg.com', 'yt3.ggpht.com', 'yt3.googleusercontent.com'],
}

const PLATFORM_REFERER: Record<string, string | undefined> = {
  douyu: 'https://www.douyu.com/',
  huya: 'https://www.huya.com/',
  bilibili: 'https://live.bilibili.com/',
  douyin: 'https://live.douyin.com/',
}

const ALLOWED_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

type TokenRecord = { platform: ImageProxyPlatform; url: string }
type CachedImage = { bytes: Uint8Array<ArrayBuffer>; type: string }

export interface PlatformImageMediaPolicy {
  readonly mediaHosts: readonly string[]
  readonly referer?: string
}

export interface SearchImageStoreOptions {
  fetchImpl?: typeof fetch
  resolve?: Resolver
  networkFor?: (platform: ImageProxyPlatform) => NetworkContext
  platformPolicy?: (platform: ImageProxyPlatform) => PlatformImageMediaPolicy | null | undefined
}

export function normalizeSearchImageUrl(
  raw: unknown,
  platform: ImageProxyPlatform,
  extraHosts?: readonly string[],
): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim()
  if (!trimmed || trimmed.length > 2048) return null
  const allowedHosts = extraHosts?.length
    ? [...new Set([...(IMAGE_HOSTS[platform] ?? []), ...extraHosts])]
    : (IMAGE_HOSTS[platform] ?? [])
  if (allowedHosts.length === 0) return null
  try {
    const url = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    if (!hostAllowed(url.hostname, allowedHosts)) return null
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

export function detectImageMimeType(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  const head6 = Buffer.from(bytes.subarray(0, 6)).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return 'image/gif'
  }
  const riff = Buffer.from(bytes.subarray(0, 4)).toString('ascii')
  const webp = Buffer.from(bytes.subarray(8, 12)).toString('ascii')
  if (riff === 'RIFF' && webp === 'WEBP') {
    return 'image/webp'
  }
  const ftyp = Buffer.from(bytes.subarray(4, 8)).toString('ascii')
  const brand = Buffer.from(bytes.subarray(8, 12)).toString('ascii')
  if (ftyp === 'ftyp' && (brand === 'avif' || brand === 'avis' || brand === 'mif1')) {
    return 'image/avif'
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

/**
 * Main-owned opaque image proxy for live search covers/avatars.
 * Renderer receives only `/search-image/<token>` and can never ask main to fetch arbitrary URLs.
 */
export class SearchImageStore {
  private readonly tokens = new Map<string, TokenRecord>()
  private readonly cache = new Map<string, CachedImage>()
  private readonly inflight = new Map<string, Promise<CachedImage | null>>()
  private readonly dynamicPolicies = new Map<string, PlatformImageMediaPolicy>()
  private cachedBytes = 0

  constructor(private readonly options: SearchImageStoreOptions = {}) {}

  setPlatformMediaPolicy(platform: ImageProxyPlatform, policy: PlatformImageMediaPolicy | null): void {
    if (!policy || policy.mediaHosts.length === 0) {
      this.dynamicPolicies.delete(platform)
      return
    }
    this.dynamicPolicies.set(platform, {
      mediaHosts: [...policy.mediaHosts],
      ...(policy.referer ? { referer: policy.referer } : {}),
    })
  }

  private resolvePolicy(platform: ImageProxyPlatform): PlatformImageMediaPolicy | null {
    const fromOption = this.options.platformPolicy?.(platform)
    const fromDynamic = this.dynamicPolicies.get(platform)
    if (fromOption && fromDynamic) {
      return {
        mediaHosts: [...new Set([...fromOption.mediaHosts, ...fromDynamic.mediaHosts])],
        referer: fromOption.referer ?? fromDynamic.referer,
      }
    }
    return fromOption ?? fromDynamic ?? null
  }

  register(platform: ImageProxyPlatform, rawUrl: unknown): string | null {
    const policy = this.resolvePolicy(platform)
    const normalized = normalizeSearchImageUrl(rawUrl, platform, policy?.mediaHosts)
    if (!normalized) return null
    const token = createHash('sha256').update(`${platform}\0${normalized}`).digest('hex').slice(0, 32)
    if (this.tokens.has(token)) {
      // Refresh LRU recency.
      const existing = this.tokens.get(token)!
      this.tokens.delete(token)
      this.tokens.set(token, existing)
    } else {
      if (this.tokens.size >= MAX_TOKENS) {
        const oldest = this.tokens.keys().next().value
        if (oldest) this.tokens.delete(oldest)
      }
      this.tokens.set(token, { platform, url: normalized })
    }
    return `/search-image/${token}`
  }

  resolveRegisteredUrl(imagePath: string | null): string | null {
    if (!imagePath || !imagePath.startsWith('/search-image/')) return null
    const token = imagePath.slice('/search-image/'.length)
    return TOKEN_RE.test(token) ? (this.tokens.get(token)?.url ?? null) : null
  }

  async response(request: Request): Promise<Response> {
    if (!isAppOrigin(request.url) || request.method !== 'GET') {
      return new Response(null, { status: 404 })
    }
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/search-image/')) {
      return new Response(null, { status: 404 })
    }
    const token = url.pathname.slice('/search-image/'.length)
    if (!TOKEN_RE.test(token) || url.search || url.hash) {
      return new Response(null, { status: 404 })
    }
    const target = this.tokens.get(token)
    if (!target) {
      return new Response(null, { status: 404 })
    }
    // Refresh token LRU recency on active reads.
    this.tokens.delete(token)
    this.tokens.set(token, target)

    const hit = this.readCache(token)
    if (hit) return this.buildResponse(hit)

    try {
      request.signal.throwIfAborted()
      const loaded = await this.fetchAndCache(token, target, request.signal)
      if (!loaded) return new Response(null, { status: 502 })
      return this.buildResponse(loaded)
    } catch {
      return new Response(null, { status: 502 })
    }
  }

  dispose(): void {
    this.tokens.clear()
    this.cache.clear()
    this.inflight.clear()
    this.cachedBytes = 0
  }

  private readCache(token: string): CachedImage | null {
    const hit = this.cache.get(token)
    if (!hit) return null
    this.cache.delete(token)
    this.cache.set(token, hit)
    return hit
  }

  private writeCache(token: string, image: CachedImage): void {
    const existing = this.cache.get(token)
    if (existing) {
      this.cachedBytes -= existing.bytes.byteLength
      this.cache.delete(token)
    }
    while (this.cache.size >= MAX_CACHE_ENTRIES || this.cachedBytes + image.bytes.byteLength > MAX_CACHE_TOTAL_BYTES) {
      const oldestKey = this.cache.keys().next().value
      if (!oldestKey) break
      const oldest = this.cache.get(oldestKey)
      this.cache.delete(oldestKey)
      if (oldest) this.cachedBytes -= oldest.bytes.byteLength
    }
    this.cache.set(token, image)
    this.cachedBytes += image.bytes.byteLength
  }

  private buildResponse(image: CachedImage): Response {
    return new Response(image.bytes, {
      headers: {
        'Content-Type': image.type,
        'Content-Length': String(image.bytes.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=1800',
      },
    })
  }

  private fetchAndCache(token: string, target: TokenRecord, callerSignal: AbortSignal): Promise<CachedImage | null> {
    const shared = this.inflight.get(token)
    if (shared) return this.awaitWithAbort(shared, callerSignal)

    const work = (async (): Promise<CachedImage | null> => {
      const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
      const referer = this.resolvePolicy(target.platform)?.referer ?? PLATFORM_REFERER[target.platform]
      const hostname = new URL(target.url).hostname
      try {
        const { response } = await safeFetch(target.url, {
          enabled: true,
          hosts: [hostname],
          allowNonStandardPorts: false,
          maxRedirects: 0,
          requestTimeoutMs: IMAGE_TIMEOUT_MS,
        }, {
          signal: timeout,
          network: this.options.networkFor?.(target.platform) ?? networkContext(target.platform),
          fetchImpl: this.options.fetchImpl,
          resolve: this.options.resolve,
          headers: {
            'User-Agent': DEFAULT_UA,
            ...(referer ? { Referer: referer } : {}),
          },
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          return null
        }
        const headerType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
        const bytes = await readBoundedImage(response, timeout)
        if (!bytes) return null
        const detected = detectImageMimeType(bytes)
        if (!detected || !ALLOWED_TYPES.has(detected)) return null
        if (headerType && headerType !== 'application/octet-stream' && !ALLOWED_TYPES.has(headerType)) {
          return null
        }
        const image: CachedImage = { bytes, type: detected }
        this.writeCache(token, image)
        return image
      } catch {
        return null
      }
    })().finally(() => {
      if (this.inflight.get(token) === work) this.inflight.delete(token)
    })

    this.inflight.set(token, work)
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
