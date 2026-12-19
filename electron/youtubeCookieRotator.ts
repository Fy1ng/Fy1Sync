import { scopedCookieHeader, type BrowserCookie, type LoginSource } from './cookies'
import type { ProxyConfig } from '../server/config'
import { localMediaAddress } from '../server/mediaAccess'
import type { NetworkContext } from '../server/networkPolicy'
import { dnsResolver, safeFetch, type Resolver } from '../server/safeFetch'

export const YOUTUBE_ROTATE_COOKIES_URL = 'https://accounts.youtube.com/RotateCookies'
export const YOUTUBE_ROTATE_COOKIES_ORIGIN = 'https://accounts.youtube.com'
// Google's RotateCookies JSPB endpoint requires this exact sentinel shape; standard JSON [0,...] returns HTTP 400.
export const YOUTUBE_ROTATE_COOKIES_BODY = '[000,"-0000000000000000000"]'
const ROTATE_URL = new URL(YOUTUBE_ROTATE_COOKIES_URL)
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'

export const DEFAULT_ROTATION_INTERVAL_MS = 600_000
export const MIN_ROTATION_INTERVAL_MS = 300_000
export const MAX_ROTATION_INTERVAL_MS = 1_800_000
export const MIN_ATTEMPT_GAP_MS = 60_000
export const REJECTIONS_BEFORE_BACKOFF = 3
export const RATE_LIMIT_BACKOFF_MS = 15 * 60_000
export const AUTH_REJECTED_BACKOFF_MS = 60 * 60_000
export const MAX_BACKOFF_MS = 6 * 60 * 60_000
export const ON_DEMAND_TIMEOUT_MS = 5_000
export const BACKGROUND_TIMEOUT_MS = 10_000
export const INITIAL_BACKGROUND_DELAY_MS = 15_000
const MAX_ROTATE_RESPONSE_BYTES = 64 * 1024
const MAX_SET_COOKIE_LENGTH = 40_960
const MAX_COOKIE_VALUE_LENGTH = 32_768
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** Strict allowlist of YouTube freshness cookies accepted from RotateCookies responses. */
export const ROTATABLE_YOUTUBE_COOKIES: ReadonlySet<string> = new Set([
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
  'SIDCC',
  '__Secure-1PSIDRTS',
  '__Secure-3PSIDRTS',
])

const ALLOWED_ROTATE_DOMAINS: ReadonlySet<string> = new Set([
  'youtube.com',
  'accounts.youtube.com',
])

export type RotateCookiesFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
  timeoutMs: number,
) => Promise<Response>

export interface YouTubeCookieRotatorOptions {
  enabled?: boolean
  proxy?: ProxyConfig
  network?: () => NetworkContext
  fetchImpl?: RotateCookiesFetch
  transportFetch?: typeof fetch
  resolve?: Resolver
  now?: () => number
  onDemandTimeoutMs?: number
  backgroundTimeoutMs?: number
  initialBackgroundDelayMs?: number
}

export interface YouTubeCookieRotatorLike {
  ensureFreshForExtraction(context: {
    cookies: readonly BrowserCookie[]
    loginSource: LoginSource
    keepalive?: boolean
    signal?: AbortSignal
  }): Promise<BrowserCookie[] | null>
  resetState(justLoggedIn?: boolean): void
  abortAndReset(): void
  dispose(): void
}

export interface MergeRotatedResult {
  cookies: BrowserCookie[]
  changedCount: number
}

export function mergeRotatedYoutubeCookies(
  existing: readonly BrowserCookie[],
  setCookies: readonly string[],
  nowSeconds = Date.now() / 1000,
): MergeRotatedResult {
  const next = existing.map(cookie => ({ ...cookie }))
  if (!setCookies.length) return { cookies: next, changedCount: 0 }
  let changedCount = 0

  for (const raw of setCookies) {
    if (typeof raw !== 'string' || !raw || raw.length > MAX_SET_COOKIE_LENGTH) continue
    const parts = raw.split(';')
    const first = parts[0] ?? ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!ROTATABLE_YOUTUBE_COOKIES.has(name) || !COOKIE_NAME_RE.test(name)) continue
    if (!value || value.length > MAX_COOKIE_VALUE_LENGTH || /[\x00-\x20\x7f;]/.test(value)) continue
    if (/^(?:deleted|null|undefined)$/i.test(value)) continue

    let hostOnly = true
    let normalizedDomain = 'accounts.youtube.com'
    let cookiePath = '/'
    let secure = false
    let httpOnly = false
    let sameSite: BrowserCookie['sameSite']
    let maxAge: number | undefined
    let expiresAt: number | undefined
    let rejected = false

    for (let index = 1; index < parts.length; index++) {
      const part = parts[index]!.trim()
      if (!part) continue
      const sep = part.indexOf('=')
      const attrName = (sep < 0 ? part : part.slice(0, sep)).trim().toLowerCase()
      const attrVal = sep < 0 ? '' : part.slice(sep + 1).trim()
      if (attrName === 'domain') {
        if (!attrVal) continue
        const candidate = attrVal.replace(/^\./, '').toLowerCase()
        if (!ALLOWED_ROTATE_DOMAINS.has(candidate)) {
          rejected = true
          break
        }
        hostOnly = false
        normalizedDomain = candidate
      } else if (attrName === 'path') {
        if (!attrVal.startsWith('/') || /[\x00-\x20\x7f]/.test(attrVal)) {
          rejected = true
          break
        }
        cookiePath = attrVal
      } else if (attrName === 'secure') {
        secure = true
      } else if (attrName === 'httponly') {
        httpOnly = true
      } else if (attrName === 'samesite') {
        const lower = attrVal.toLowerCase()
        sameSite = lower === 'none' ? 'no_restriction' : lower === 'lax' ? 'lax' : lower === 'strict' ? 'strict' : undefined
      } else if (attrName === 'max-age' && /^-?\d+$/.test(attrVal)) {
        if (attrVal.startsWith('-') || /^0+$/.test(attrVal)) {
          maxAge = 0
        } else {
          const delta = Number(attrVal)
          const clamped = Number.isFinite(delta) ? Math.min(Math.floor(delta), 400 * 86_400) : 400 * 86_400
          maxAge = Math.floor(nowSeconds) + clamped
        }
      } else if (attrName === 'expires' && attrVal) {
        const parsed = Date.parse(attrVal)
        if (Number.isFinite(parsed)) expiresAt = Math.floor(parsed / 1000)
      }
    }

    if (rejected) continue
    if (name.startsWith('__Secure-') && !secure) continue
    // RFC 6265: Max-Age takes precedence over Expires; never accept deletion or already-expired directives.
    const effectiveExpiry = maxAge !== undefined ? maxAge : expiresAt
    if (effectiveExpiry !== undefined && effectiveExpiry <= nowSeconds) continue

    const matchIndex = next.findIndex(cookie =>
      cookie.domain.replace(/^\./, '').toLowerCase() === normalizedDomain
      && (cookie.hostOnly ?? !cookie.domain.startsWith('.')) === hostOnly
      && (cookie.path || '/') === cookiePath
      && cookie.name === name)

    const prior = matchIndex >= 0 ? next[matchIndex] : undefined
    const merged: BrowserCookie = {
      domain: hostOnly ? normalizedDomain : `.${normalizedDomain}`,
      path: cookiePath,
      name,
      value,
      hostOnly,
      secure,
      httpOnly,
      session: effectiveExpiry === undefined,
      ...(effectiveExpiry !== undefined ? { expirationDate: effectiveExpiry } : {}),
      ...(sameSite !== undefined ? { sameSite } : {}),
    }

    const sameAsPrior = prior !== undefined
      && prior.value === merged.value
      && Boolean(prior.secure) === Boolean(merged.secure)
      && Boolean(prior.httpOnly) === Boolean(merged.httpOnly)
      && Boolean(prior.session) === Boolean(merged.session)
      && (prior.expirationDate ?? 0) === (merged.expirationDate ?? 0)
      && (prior.sameSite ?? undefined) === (merged.sameSite ?? undefined)

    if (matchIndex >= 0) next[matchIndex] = merged
    else next.push(merged)
    if (!sameAsPrior) changedCount++
  }

  return { cookies: next, changedCount }
}

export function parseYoutubeRotationIntervalMs(body: string): number {
  const trimmed = body.replace(/^\)\]\}'\r?\n?/, '').trim()
  if (!trimmed) return DEFAULT_ROTATION_INTERVAL_MS
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { return DEFAULT_ROTATION_INTERVAL_MS }
  if (!Array.isArray(parsed)) return DEFAULT_ROTATION_INTERVAL_MS
  for (const entry of parsed) {
    if (Array.isArray(entry) && entry[0] === 'identity.hfcr' && typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0) {
      const ms = Math.round(entry[1] * 1000)
      return Math.max(MIN_ROTATION_INTERVAL_MS, Math.min(MAX_ROTATION_INTERVAL_MS, ms))
    }
  }
  return DEFAULT_ROTATION_INTERVAL_MS
}

async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  const cancelBody = () => { void response.body?.cancel().catch(() => {}) }
  if (signal.aborted) { cancelBody(); throw new DOMException('Aborted', 'AbortError') }
  const advertised = response.headers.get('content-length')
  if (advertised !== null && (!/^\d+$/.test(advertised) || Number(advertised) > maxBytes)) {
    cancelBody()
    throw new Error('RotateCookies response too large')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const chunk = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { abort(); return }
        reader.read().then(value => {
          signal.removeEventListener('abort', abort)
          if (signal.aborted) reject(new DOMException('Aborted', 'AbortError'))
          else resolve(value)
        }, error => { signal.removeEventListener('abort', abort); reject(error) })
      })
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > maxBytes) throw new Error('RotateCookies response too large')
      chunks.push(chunk.value)
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks))
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

function publicOnlyResolver(base: Resolver): Resolver {
  return async (hostname: string) => {
    const addresses = await base(hostname)
    return addresses.filter(address => !localMediaAddress(address))
  }
}

/**
 * Lightweight active keepalive for standalone YouTube logins (and isolated manual imports that
 * explicitly opted into keepalive) via accounts.youtube.com/RotateCookies.
 * Never modifies daily browser-imported sessions, never deletes credentials on failure, and always
 * respects throttling, backoff, and abort/disposal lifecycles.
 */
export class YouTubeCookieRotator implements YouTubeCookieRotatorLike {
  private readonly enabled: boolean
  private readonly now: () => number
  private readonly onDemandTimeoutMs: number
  private readonly backgroundTimeoutMs: number
  private readonly initialBackgroundDelayMs: number
  private readonly request: RotateCookiesFetch
  private lifecycleController = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private backgroundRunner: ((rotate: (context: { cookies: readonly BrowserCookie[]; loginSource: LoginSource; keepalive?: boolean; signal?: AbortSignal }) => Promise<BrowserCookie[] | null>) => Promise<unknown>) | undefined
  private backgroundInFlight = false
  private initialTickCompleted = false
  private disposed = false

  private lastRotatedAtMs = 0
  private lastAttemptAtMs = 0
  private intervalMs = DEFAULT_ROTATION_INTERVAL_MS
  private consecutiveFailures = 0
  private backoffUntilMs = 0

  constructor(options: YouTubeCookieRotatorOptions = {}) {
    this.enabled = options.enabled ?? true
    this.now = options.now ?? Date.now
    this.onDemandTimeoutMs = options.onDemandTimeoutMs ?? ON_DEMAND_TIMEOUT_MS
    this.backgroundTimeoutMs = options.backgroundTimeoutMs ?? BACKGROUND_TIMEOUT_MS
    this.initialBackgroundDelayMs = options.initialBackgroundDelayMs ?? INITIAL_BACKGROUND_DELAY_MS
    const baseResolve = options.resolve ?? dnsResolver
    const publicResolve = publicOnlyResolver(baseResolve)
    this.request = options.fetchImpl ?? (async (url, init, timeoutMs) => {
      const network = options.network?.()
      const allowPrivate = network?.media?.allowPrivate === true
      const proxyConfig: ProxyConfig = {
        enabled: true,
        allowNonStandardPorts: false,
        ...(options.proxy ?? {}),
        requestTimeoutMs: timeoutMs,
        hosts: ['accounts.youtube.com'],
        maxRedirects: 0,
      }
      const { response } = await safeFetch(url, proxyConfig, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: init.signal,
        manualRedirect: true,
        network,
        maxHeaderSize: 256 * 1024,
        resolve: allowPrivate ? baseResolve : publicResolve,
        ...(options.transportFetch ? { fetchImpl: options.transportFetch } : {}),
      })
      return response
    })
  }

  private isDue(nowMs: number): boolean {
    if (this.lastAttemptAtMs > 0 && nowMs - this.lastAttemptAtMs < MIN_ATTEMPT_GAP_MS) return false
    if (this.backoffUntilMs > nowMs) return false
    if (this.lastRotatedAtMs === 0) return true
    return nowMs - this.lastRotatedAtMs >= this.intervalMs
  }

  private nextDelayMs(nowMs: number): number {
    if (this.backoffUntilMs > nowMs) return Math.max(MIN_ATTEMPT_GAP_MS, this.backoffUntilMs - nowMs)
    if (this.lastRotatedAtMs === 0) {
      if (this.lastAttemptAtMs > 0) {
        const sinceAttempt = nowMs - this.lastAttemptAtMs
        return Math.max(MIN_ATTEMPT_GAP_MS, this.intervalMs - sinceAttempt)
      }
      return this.initialTickCompleted ? this.intervalMs : this.initialBackgroundDelayMs
    }
    const dueAt = this.lastRotatedAtMs + this.intervalMs
    return Math.max(MIN_ATTEMPT_GAP_MS, dueAt - nowMs)
  }

  private recordFailure(nowMs: number, status?: number): void {
    this.lastAttemptAtMs = nowMs
    this.consecutiveFailures++
    if (status === 401 || status === 403) {
      this.backoffUntilMs = Math.max(this.backoffUntilMs, nowMs + AUTH_REJECTED_BACKOFF_MS)
      return
    }
    const exp = this.consecutiveFailures >= REJECTIONS_BEFORE_BACKOFF
      ? Math.min(DEFAULT_ROTATION_INTERVAL_MS * 2 ** (this.consecutiveFailures - REJECTIONS_BEFORE_BACKOFF), MAX_BACKOFF_MS)
      : 0
    if (status === 429) {
      this.backoffUntilMs = Math.max(this.backoffUntilMs, nowMs + Math.max(RATE_LIMIT_BACKOFF_MS, exp))
    } else if (exp > 0) {
      this.backoffUntilMs = Math.max(this.backoffUntilMs, nowMs + exp)
    }
  }

  private async performRotation(
    cookies: readonly BrowserCookie[],
    loginSource: LoginSource,
    timeoutMs: number,
    callerSignal?: AbortSignal,
    keepalive = false,
  ): Promise<BrowserCookie[] | null> {
    if (!this.enabled || this.disposed || (loginSource !== 'official' && !keepalive)) return null
    const nowMs = this.now()
    if (!this.isDue(nowMs)) return null
    const cookieHeader = scopedCookieHeader(cookies, ROTATE_URL, nowMs / 1000)
    if (!cookieHeader) return null

    const lifecycleSignal = this.lifecycleController.signal
    if (lifecycleSignal.aborted || callerSignal?.aborted) return null

    const timeout = AbortSignal.timeout(timeoutMs)
    const signals = callerSignal ? [lifecycleSignal, callerSignal, timeout] : [lifecycleSignal, timeout]
    const requestSignal = AbortSignal.any(signals)

    try {
      const response = await this.request(YOUTUBE_ROTATE_COOKIES_URL, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
          Origin: YOUTUBE_ROTATE_COOKIES_ORIGIN,
          Referer: `${YOUTUBE_ROTATE_COOKIES_ORIGIN}/`,
          Accept: '*/*',
          'User-Agent': USER_AGENT,
        },
        body: YOUTUBE_ROTATE_COOKIES_BODY,
        signal: requestSignal,
      }, timeoutMs)
      if (lifecycleSignal.aborted || callerSignal?.aborted) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {})
        this.recordFailure(this.now(), response.status)
        this.scheduleNext()
        return null
      }
      const setCookies = response.headers.getSetCookie?.() ?? []
      const body = await readBoundedText(response, requestSignal, MAX_ROTATE_RESPONSE_BYTES)
      if (lifecycleSignal.aborted || callerSignal?.aborted) return null

      const completedMs = this.now()
      this.lastAttemptAtMs = completedMs
      this.lastRotatedAtMs = completedMs
      this.consecutiveFailures = 0
      this.backoffUntilMs = 0
      this.intervalMs = parseYoutubeRotationIntervalMs(body)
      this.scheduleNext()

      const merged = mergeRotatedYoutubeCookies(cookies, setCookies, completedMs / 1000)
      return merged.changedCount > 0 ? merged.cookies : null
    } catch {
      // Do not penalize backoff for caller cancellation or account-switch/logout aborts.
      if (!lifecycleSignal.aborted && !callerSignal?.aborted && !this.disposed) {
        this.recordFailure(this.now())
        this.scheduleNext()
      }
      return null
    }
  }

  /** Bounded, non-fatal pre-extraction rotation invoked inside CookieStore's serialized queue turn. */
  async ensureFreshForExtraction(context: {
    cookies: readonly BrowserCookie[]
    loginSource: LoginSource
    keepalive?: boolean
    signal?: AbortSignal
  }): Promise<BrowserCookie[] | null> {
    return this.performRotation(context.cookies, context.loginSource, this.onDemandTimeoutMs, context.signal, context.keepalive === true)
  }

  /** Start non-overlapping background keepalive timer. Safe to call once after LoginManager creation. */
  startBackground(
    runInStore: (rotate: (context: { cookies: readonly BrowserCookie[]; loginSource: LoginSource; keepalive?: boolean; signal?: AbortSignal }) => Promise<BrowserCookie[] | null>) => Promise<unknown>,
  ): void {
    if (!this.enabled || this.disposed) return
    this.backgroundRunner = runInStore
    this.scheduleNext()
  }

  private scheduleNext(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (!this.enabled || this.disposed || !this.backgroundRunner || this.backgroundInFlight) return
    const delayMs = this.nextDelayMs(this.now())
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.runBackgroundTick()
    }, delayMs)
    this.timer.unref?.()
  }

  private async runBackgroundTick(): Promise<void> {
    if (!this.enabled || this.disposed || !this.backgroundRunner || this.backgroundInFlight) return
    this.backgroundInFlight = true
    this.initialTickCompleted = true
    try {
      await this.backgroundRunner(context =>
        this.performRotation(context.cookies, context.loginSource, this.backgroundTimeoutMs, context.signal, context.keepalive === true))
    } catch {
      /* Background keepalive is strictly best-effort and never throws unhandled rejections. */
    } finally {
      this.backgroundInFlight = false
      this.scheduleNext()
    }
  }

  /** Reset throttle/backoff and abort any in-flight request when YouTube login state changes. */
  resetState(justLoggedIn = false): void {
    if (this.disposed) return
    this.lifecycleController.abort()
    this.lifecycleController = new AbortController()
    const nowMs = this.now()
    this.consecutiveFailures = 0
    this.backoffUntilMs = 0
    this.intervalMs = DEFAULT_ROTATION_INTERVAL_MS
    this.lastRotatedAtMs = justLoggedIn ? nowMs : 0
    this.lastAttemptAtMs = justLoggedIn ? nowMs : 0
    this.scheduleNext()
  }

  abortAndReset(): void {
    this.resetState(false)
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.lifecycleController.abort()
  }
}
