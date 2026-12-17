import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import tls from 'node:tls'
import { StreamFailureError, classifyNetworkFailure } from './networkFailure'
import { routeCandidates, withNetworkDirectIpv4, withoutNetworkDirectIpv4, type NetworkContext } from './networkPolicy'

export const DEFAULT_DIRECT_IPV4_PROBE_HOST = 'www.youtube.com'
export const DEFAULT_DIRECT_IPV4_PROBE_PORT = 443
export const DEFAULT_DIRECT_IPV4_PROBE_TIMEOUT_MS = 1_200
export const DEFAULT_DIRECT_IPV4_CACHE_TTL_MS = 10 * 60_000

export type DualStackLookup = (hostname: string) => Promise<string[]>
export type TlsReachabilityProbe = (
  address: string,
  hostname: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
) => Promise<boolean>

export interface DirectIpv4Controller {
  /** Monotonic invalidation generation for preventing stale writes after invalidate(). */
  currentGeneration(): number
  /** Synchronous check for an active session-level auto-detected IPv4 preference. */
  isPreferred(): boolean
  /** Record that direct IPv4 should be preferred for the current network session (no-op if generation is stale). */
  markPreferred(expectedGeneration?: number): void
  /**
   * Run a bounded IPv6-vs-IPv4 TLS fast probe when OS DNS returns IPv6 ahead of IPv4.
   * Returns true when IPv4 should be preferred, false otherwise.
   */
  probe(hostname?: string, signal?: AbortSignal): Promise<boolean>
  /** Check whether OS DNS currently returns at least one IPv4 address for hostname. */
  hasIpv4Address(hostname: string, signal?: AbortSignal): Promise<boolean>
  /** Clear cached state and abort any active probe (optional expectedGeneration guards against stale clears). */
  invalidate(expectedGeneration?: number): void
}

export interface DirectIpv4ControllerOptions {
  resolve?: DualStackLookup
  probeTls?: TlsReachabilityProbe
  port?: number
  timeoutMs?: number
  cacheTtlMs?: number
  now?: () => number
}

const DIRECT_IPV4_RETRYABLE_CODES = new Set([
  'connection-timeout',
  'connection-failed',
  'connection-refused',
  'tls-failed',
])

/**
 * True only for direct-route transport/handshake errors that can be caused by broken IPv6
 * (e.g. a router transparent proxy intercepting IPv4 only). Excludes certificate validation
 * failures, DNS errors, HTTP status refusals, and platform/auth refusals.
 */
export function isDirectIpv4RetryableError(error: unknown): boolean {
  if (error instanceof StreamFailureError) {
    return error.failure.stage === 'connect' && DIRECT_IPV4_RETRYABLE_CODES.has(error.failure.code)
  }
  if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'timeout') {
    return true
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'ProxyError')) return false
  // Use 'resolve' fallback so unrecognized errors never masquerade as connection-failed.
  const classified = classifyNetworkFailure(error, 'resolve')
  return classified.stage === 'connect' && DIRECT_IPV4_RETRYABLE_CODES.has(classified.code)
}

export function defaultDualStackLookup(hostname: string): Promise<string[]> {
  return lookup(hostname, { all: true, verbatim: true }).then(records => records.map(record => record.address))
}

export function defaultTlsReachabilityProbe(
  address: string,
  hostname: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  const bareAddress = address.replace(/^\[|\]$/g, '')
  return new Promise<boolean>(resolve => {
    let settled = false
    const socket = tls.connect({
      host: bareAddress,
      port,
      servername: hostname,
      rejectUnauthorized: true,
    })
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('secureConnect', onConnect)
      socket.removeListener('close', onClose)
      socket.removeListener('error', onError)
      // Keep a no-op error handler so late async errors after destroy() never become uncaught.
      socket.on('error', () => {})
      socket.destroy()
      resolve(ok)
    }
    const onConnect = () => finish(true)
    const onError = () => finish(false)
    const onClose = () => finish(false)
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(false), Math.max(50, timeoutMs))
    timer.unref?.()
    socket.once('secureConnect', onConnect)
    socket.once('error', onError)
    socket.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function analyzeDualStackAddresses(addresses: readonly string[]): {
  firstIpv4?: string
  firstIpv6?: string
  ipv6FirstDualStack: boolean
} {
  let firstIpv4: string | undefined
  let firstIpv6: string | undefined
  let firstIpv4Index = -1
  let firstIpv6Index = -1
  for (let index = 0; index < addresses.length; index++) {
    const raw = addresses[index]
    if (typeof raw !== 'string') continue
    const family = isIP(raw)
    if (family === 4 && firstIpv4 === undefined) {
      firstIpv4 = raw
      firstIpv4Index = index
    } else if (family === 6 && firstIpv6 === undefined) {
      firstIpv6 = raw
      firstIpv6Index = index
    }
    if (firstIpv4 !== undefined && firstIpv6 !== undefined) break
  }
  return {
    ...(firstIpv4 ? { firstIpv4 } : {}),
    ...(firstIpv6 ? { firstIpv6 } : {}),
    ipv6FirstDualStack: firstIpv6 !== undefined && firstIpv4 !== undefined && firstIpv6Index < firstIpv4Index,
  }
}

async function raceWithAbortAndTimeout<T>(task: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timeout')), Math.max(50, timeoutMs))
        timer.unref?.()
        if (signal) {
          onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
        }
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

type ProbeOutcome = 'prefer-ipv4' | 'keep-default' | 'inconclusive'

interface InFlightProbe {
  readonly generation: number
  readonly controller: AbortController
  readonly promise: Promise<boolean>
  waiters: number
}

export function createDirectIpv4Controller(options: DirectIpv4ControllerOptions = {}): DirectIpv4Controller {
  const resolve = options.resolve ?? defaultDualStackLookup
  const probeTls = options.probeTls ?? defaultTlsReachabilityProbe
  const port = options.port ?? DEFAULT_DIRECT_IPV4_PROBE_PORT
  const timeoutMs = options.timeoutMs ?? DEFAULT_DIRECT_IPV4_PROBE_TIMEOUT_MS
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DIRECT_IPV4_CACHE_TTL_MS
  const now = options.now ?? Date.now

  let generation = 0
  let cache: { preferred: boolean; expiresAt: number } | null = null
  let inFlight: InFlightProbe | null = null

  const readCache = (): { preferred: boolean; expiresAt: number } | null => {
    if (!cache) return null
    if (cache.expiresAt <= now()) {
      cache = null
      return null
    }
    return cache
  }

  const runProbe = async (hostname: string, probeSignal: AbortSignal): Promise<ProbeOutcome> => {
    let addresses: string[]
    try {
      addresses = await raceWithAbortAndTimeout(resolve(hostname), timeoutMs, probeSignal)
    } catch {
      return 'inconclusive'
    }
    if (probeSignal.aborted) return 'inconclusive'
    const order = analyzeDualStackAddresses(addresses)
    if (!order.ipv6FirstDualStack || !order.firstIpv6 || !order.firstIpv4) {
      return 'keep-default'
    }
    const localAbort = new AbortController()
    const onParentAbort = () => localAbort.abort()
    probeSignal.addEventListener('abort', onParentAbort, { once: true })
    if (probeSignal.aborted) localAbort.abort()
    try {
      const v6Task = probeTls(order.firstIpv6, hostname, port, timeoutMs, localAbort.signal).catch(() => false)
      const v4Task = probeTls(order.firstIpv4, hostname, port, timeoutMs, localAbort.signal).catch(() => false)
      const v6Ok = await v6Task
      if (v6Ok) {
        // IPv6 succeeded quickly; stop the IPv4 probe immediately and keep default dual-stack.
        localAbort.abort()
        void v4Task.catch(() => {})
        return 'keep-default'
      }
      if (probeSignal.aborted) return 'inconclusive'
      const v4Ok = await v4Task
      if (probeSignal.aborted) return 'inconclusive'
      return v4Ok ? 'prefer-ipv4' : 'inconclusive'
    } finally {
      probeSignal.removeEventListener('abort', onParentAbort)
      localAbort.abort()
    }
  }

  return {
    currentGeneration(): number {
      return generation
    },

    isPreferred(): boolean {
      return readCache()?.preferred === true
    },

    markPreferred(expectedGeneration?: number): void {
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return
      cache = { preferred: true, expiresAt: now() + cacheTtlMs }
    },

    async probe(hostname = DEFAULT_DIRECT_IPV4_PROBE_HOST, signal?: AbortSignal): Promise<boolean> {
      signal?.throwIfAborted()
      const cached = readCache()
      if (cached) return cached.preferred

      const targetHost = hostname || DEFAULT_DIRECT_IPV4_PROBE_HOST
      let active = inFlight
      if (!active || active.generation !== generation) {
        const probeGen = generation
        const controller = new AbortController()
        const promise = runProbe(targetHost, controller.signal).then(outcome => {
          if (probeGen === generation && !controller.signal.aborted) {
            if (outcome === 'prefer-ipv4') {
              cache = { preferred: true, expiresAt: now() + cacheTtlMs }
            } else if (outcome === 'keep-default') {
              cache = { preferred: false, expiresAt: now() + cacheTtlMs }
            }
          }
          return outcome === 'prefer-ipv4'
        }).finally(() => {
          if (inFlight?.promise === promise) inFlight = null
        })
        active = { generation: probeGen, controller, promise, waiters: 0 }
        inFlight = active
      }

      active.waiters++
      let released = false
      const releaseWaiter = () => {
        if (released) return
        released = true
        active.waiters = Math.max(0, active.waiters - 1)
        if (active.waiters === 0) active.controller.abort()
      }

      if (!signal) {
        try { return await active.promise } finally { releaseWaiter() }
      }
      return await new Promise<boolean>((resolvePromise, rejectPromise) => {
        const onAbort = () => {
          releaseWaiter()
          rejectPromise(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          onAbort()
          return
        }
        active.promise.then(
          value => {
            signal.removeEventListener('abort', onAbort)
            releaseWaiter()
            resolvePromise(value)
          },
          error => {
            signal.removeEventListener('abort', onAbort)
            releaseWaiter()
            rejectPromise(error)
          },
        )
      })
    },

    async hasIpv4Address(hostname: string, signal?: AbortSignal): Promise<boolean> {
      signal?.throwIfAborted()
      if (isIP(hostname.replace(/^\[|\]$/g, '')) === 4) return true
      if (isIP(hostname.replace(/^\[|\]$/g, '')) === 6) return false
      try {
        const addresses = await raceWithAbortAndTimeout(resolve(hostname), timeoutMs, signal)
        return addresses.some(address => isIP(address) === 4)
      } catch (error) {
        if (signal?.aborted) throw error
        return false
      }
    },

    invalidate(expectedGeneration?: number): void {
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return
      generation++
      cache = null
      if (inFlight) {
        inFlight.controller.abort()
        inFlight = null
      }
    },
  }
}

/**
 * Execute a strict direct-route request (such as YouTube account verification) with the same
 * dual-stack fast-probe and post-failure IPv4 fallback as YouTube stream acquisition,
 * without touching proxy routes or relaxing TLS/allowlist checks.
 */
export async function runWithDirectIpv4Fallback<T>(options: {
  url: string
  network: NetworkContext
  directIpv4?: DirectIpv4Controller
  signal?: AbortSignal
  run: (network: NetworkContext) => Promise<T>
}): Promise<T> {
  const { url, network, directIpv4, signal, run } = options
  signal?.throwIfAborted()
  if (!directIpv4) return run(network)
  const ipv4Gen = directIpv4.currentGeneration()
  const route = await network.route(url)
  signal?.throwIfAborted()
  const candidates = routeCandidates(route)
  const first = candidates[0]
  if (!first || first.kind !== 'direct') {
    return run(network)
  }
  if (first.ipFamily === 4 && first.ipFamilyStrict) {
    return run(network)
  }
  const hostname = URL.parse(url)?.hostname || DEFAULT_DIRECT_IPV4_PROBE_HOST
  if (first.ipFamily === 4 || directIpv4.isPreferred()) {
    try {
      return await run(first.ipFamily === 4 ? network : withNetworkDirectIpv4(network, false))
    } catch (error) {
      if (signal?.aborted || !isDirectIpv4RetryableError(error)) throw error
      directIpv4.invalidate(ipv4Gen)
      return await run(withoutNetworkDirectIpv4(network))
    }
  }
  const probedIpv4 = await directIpv4.probe(hostname, signal)
  signal?.throwIfAborted()
  if (probedIpv4) {
    try {
      return await run(withNetworkDirectIpv4(network, false))
    } catch (error) {
      if (signal?.aborted || !isDirectIpv4RetryableError(error)) throw error
      directIpv4.invalidate(ipv4Gen)
      return await run(withoutNetworkDirectIpv4(network))
    }
  }
  try {
    return await run(network)
  } catch (error) {
    if (signal?.aborted || !isDirectIpv4RetryableError(error)) throw error
    const hasIpv4 = await directIpv4.hasIpv4Address(hostname, signal).catch(lookupError => {
      if (signal?.aborted) throw lookupError
      return false
    })
    if (!hasIpv4 || signal?.aborted) throw error
    const result = await run(withNetworkDirectIpv4(network, false))
    directIpv4.markPreferred(ipv4Gen)
    return result
  }
}
