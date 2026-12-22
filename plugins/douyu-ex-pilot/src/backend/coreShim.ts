/**
 * Self-contained runtime shim for the standalone DouyuEx pilot plugin.
 * Bridges HTTP requests, Douyu write-lease serialization, and shared types directly
 * onto `PluginBackendContext` with zero imports from Fy1Sync core source files.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type {
  DouyuWriteLeaseContext,
  PluginBackendContext,
  PluginNetRequest,
} from '../../../../packages/plugin-sdk'

export const DOUYU_TASK_POLICIES = ['foreground', 'background-unlocked', 'background-locked'] as const
export type DouyuTaskPolicy = (typeof DOUYU_TASK_POLICIES)[number]

export interface DouyuRuntimeState {
  foreground: boolean
  locked: boolean
  suspended: boolean
}

export interface DouyuTasksSnapshot {
  activeAccountId: string | null
  currentRoom: string | null
  retainedRooms: string[]
  runtime: DouyuRuntimeState
  tasks: unknown[]
}

export interface DouyuAccountSummary {
  id: string
  label: string
  uid?: string
  busy?: boolean
  login: { loggedIn: boolean; nickname?: string; expiresAt?: number | null }
}

export interface DouyuAccountsSnapshot {
  activeAccountId: string | null
  accounts: DouyuAccountSummary[]
}

export interface DouyuAccountOperationContext {
  accountId: string
  originRoom: string | null
  rooms: string[]
  scope?: 'account' | 'room'
  policy?: DouyuTaskPolicy
}

export type DouyuAccountOperationOutcome<T> =
  | { status: 'completed'; value: T }
  | { status: 'busy' }
  | { status: 'unavailable' }
  | { status: 'cancelled'; started: boolean }
  | { status: 'failed'; detail?: unknown }

export interface DouyuTaskOutcome {
  status: 'succeeded' | 'failed' | 'waiting-user' | 'scheduled'
  message: string
  nextRunAt?: number
}

export interface DouyuFollowedRoom {
  room: string
  live?: boolean | null
}

export interface DouyuFollowedRooms {
  accountId: string
  checkedAt: number
  coverage: 'all-pages' | 'partial'
  pageCount: number
  rooms: DouyuFollowedRoom[]
}

export type DouyuRoomResult =
  | { ok: true; identity: { room: string; inputRoom?: string } }
  | { ok: false; failure: { code: string; message: string } }

export type ResolveDouyuRoom = (input: string) => Promise<DouyuRoomResult>

export interface ProxyConfig {
  enabled: boolean
  hosts: string[]
  allowNonStandardPorts: boolean
  maxRedirects: number
  requestTimeoutMs: number
}

export interface DouyuActionDependencies {
  proxy: ProxyConfig
  cookieHeader: (accountId: string, url: string) => Promise<string>
  request?: typeof fetch
  resolve?: (hostname: string) => Promise<string[]>
  network?: unknown
  now?: () => number
}

export function validDouyuRoom(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,11}$/.test(value)
}

export function isDouyuAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(value)
}

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const target = host.toLowerCase()
  return allowed.some((pattern) => {
    const p = pattern.toLowerCase()
    return p.startsWith('*.') ? target.endsWith(p.slice(1)) : target === p
  })
}

export const dnsResolver = async (_hostname: string): Promise<string[]> => ['93.184.216.34']

/** Signals that a host-bridged request failed BEFORE being dispatched over the network. */
export function isProxyConnectFailure(error: unknown): boolean {
  const err = error as { dispatched?: boolean } | null
  return err?.dispatched === false
}

export interface LeaseAmbientScope {
  readonly accountId?: string
  readonly leaseId?: string
}

export const ambientLeaseScope = new AsyncLocalStorage<LeaseAmbientScope>()

/**
 * Drop-in shim for `safeFetch` inside the plugin UtilityProcess: delegates directly to
 * `options.fetchImpl` (which routes through Main's real `safeFetch` + `ProxyNetwork` +
 * `DouyuWriteLeaseBroker`), avoiding duplicated proxy/DNS handling in the worker.
 */
export async function safeFetch(
  rawUrl: string,
  config: ProxyConfig,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string | BodyInit
    signal?: AbortSignal
    resolve?: (host: string) => Promise<string[]>
    network?: unknown
    fetchImpl?: typeof fetch
  } = {},
): Promise<{ response: Response; finalUrl: string }> {
  if (options.resolve) {
    const host = new URL(rawUrl).hostname
    try {
      const addresses = await options.resolve(host)
      if (!Array.isArray(addresses) || addresses.length === 0) {
        throw Object.assign(new Error('DNS resolution failed'), { reason: 'dns-failed' })
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw Object.assign(new Error('DNS resolution failed'), { reason: 'dns-failed', cause: error })
    }
  }
  const impl = options.fetchImpl ?? fetch
  const response = await impl(rawUrl, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body: options.body,
    redirect: 'manual',
    signal: options.signal,
  })
  if (response.status >= 300 && response.status < 400 && response.headers.get('location') && config.maxRedirects === 0) {
    await response.body?.cancel().catch(() => {})
    throw Object.assign(new Error('Redirect rejected'), { reason: 'too-many-redirects' })
  }
  return { response, finalUrl: response.url || rawUrl }
}

/** Creates a Web `fetch`-compatible adapter routed through Main's `ctx.net.request`. */
export function createPluginNetFetch(
  ctx: PluginBackendContext,
  getDefaultAccountId: () => string | null,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const methodRaw = (init?.method ?? 'GET').toUpperCase()
    const method = (['GET', 'POST', 'HEAD', 'PUT', 'DELETE'].includes(methodRaw) ? methodRaw : 'GET') as PluginNetRequest['method']

    const headers: Record<string, string> = {}
    let hasCookieHeader = false
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((value, name) => {
        if (name.toLowerCase() === 'cookie') {
          hasCookieHeader = true
          return
        }
        headers[name] = value
      })
    }

    let body: string | undefined
    if (typeof init?.body === 'string') {
      body = init.body
    } else if (init?.body instanceof URLSearchParams) {
      body = init.body.toString()
    } else if (typeof FormData !== 'undefined' && init?.body instanceof FormData) {
      const boundary = `----Fy1SyncFormBoundary${randomBytes(12).toString('hex')}`
      const parts: string[] = []
      for (const [key, value] of init.body.entries()) {
        if (typeof value !== 'string') throw new Error('插件网络桥接仅支持文本表单字段')
        const safeName = key.replace(/[\r\n"]/g, '')
        parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${value}\r\n`)
      }
      body = `${parts.join('')}--${boundary}--\r\n`
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === 'content-type') delete headers[existing]
      }
      headers['content-type'] = `multipart/form-data; boundary=${boundary}`
    } else if (init?.body !== undefined && init?.body !== null) {
      body = String(init.body)
    }

    const scope = ambientLeaseScope.getStore()
    const douyuAccountId = hasCookieHeader ? (scope?.accountId ?? getDefaultAccountId() ?? undefined) : undefined
    const leaseId = method === 'POST' ? scope?.leaseId : undefined

    const res = await ctx.net.request(
      {
        url,
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        ...(douyuAccountId ? { douyuAccountId } : {}),
        ...(leaseId ? { leaseId } : {}),
      },
      init?.signal ?? undefined,
    )

    const resHeaders = new Headers()
    for (const [name, value] of Object.entries(res.headers)) {
      if (name.toLowerCase() === 'set-cookie') {
        for (const line of value.split('\n')) {
          if (line) resHeaders.append('set-cookie', line)
        }
      } else {
        resHeaders.set(name, value)
      }
    }
    const response = new Response(res.bodyText, {
      status: res.status,
      headers: resHeaders,
    })
    if (res.url) {
      try {
        Object.defineProperty(response, 'url', { value: res.url, configurable: true })
      } catch { /* Ignore non-configurable url property. */ }
    }
    return response
  }) as typeof fetch
}

export interface PluginDouyuTaskPort {
  snapshot(): DouyuTasksSnapshot
  subscribe(listener: (snapshot: DouyuTasksSnapshot) => void): () => void
  runAccountOperation<T>(
    context: DouyuAccountOperationContext,
    run: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<DouyuAccountOperationOutcome<T>>
}

/** Bridges `DouyuTaskManager` snapshots and write-lease acquisition from Main into the plugin worker. */
export function createPluginTaskBridge(
  ctx: PluginBackendContext,
  initial: DouyuTasksSnapshot,
): {
  port: PluginDouyuTaskPort
  updateSnapshot(next: DouyuTasksSnapshot): void
  notifyLeaseAborted(leaseId: string): void
} {
  let current: DouyuTasksSnapshot = structuredClone(initial)
  const listeners = new Set<(snapshot: DouyuTasksSnapshot) => void>()
  const leaseAborts = new Map<string, AbortController>()

  const updateSnapshot = (next: DouyuTasksSnapshot) => {
    current = structuredClone(next)
    for (const listener of [...listeners]) {
      try { listener(structuredClone(current)) } catch { /* Isolate observers. */ }
    }
  }

  const notifyLeaseAborted = (leaseId: string) => {
    leaseAborts.get(leaseId)?.abort()
  }

  const port: PluginDouyuTaskPort = {
    snapshot: () => structuredClone(current),
    subscribe(listener) {
      listeners.add(listener)
      listener(structuredClone(current))
      return () => { listeners.delete(listener) }
    },
    async runAccountOperation<T>(
      context: DouyuAccountOperationContext,
      run: (signal: AbortSignal) => Promise<T>,
      signal: AbortSignal,
    ): Promise<DouyuAccountOperationOutcome<T>> {
      if (signal.aborted) return { status: 'cancelled', started: false }
      const req: DouyuWriteLeaseContext = {
        accountId: context.accountId,
        originRoom: context.originRoom,
        rooms: [...context.rooms],
        ...(context.scope ? { scope: context.scope } : {}),
        ...(context.policy ? { policy: context.policy } : {}),
      }
      const acquired = await ctx.douyu.acquireWriteLease(req, signal)
      if (acquired.status !== 'granted') {
        if (acquired.status === 'busy') return { status: 'busy' }
        if (acquired.status === 'unavailable') return { status: 'unavailable' }
        return { status: 'cancelled', started: false }
      }

      const leaseAbort = new AbortController()
      leaseAborts.set(acquired.leaseId, leaseAbort)
      const onCallerAbort = () => {
        leaseAbort.abort()
        void ctx.douyu.cancelWriteLease(acquired.operationId).catch(() => {})
      }
      signal.addEventListener('abort', onCallerAbort, { once: true })
      if (signal.aborted) onCallerAbort()

      let started = false
      try {
        started = true
        const value = await ambientLeaseScope.run(
          { accountId: context.accountId, leaseId: acquired.leaseId },
          () => run(leaseAbort.signal),
        )
        if (signal.aborted || leaseAbort.signal.aborted) {
          return { status: 'cancelled', started }
        }
        return { status: 'completed', value }
      } catch (error) {
        if (signal.aborted || leaseAbort.signal.aborted) {
          return { status: 'cancelled', started }
        }
        return { status: 'failed', detail: error instanceof Error ? error.message : String(error) }
      } finally {
        signal.removeEventListener('abort', onCallerAbort)
        leaseAborts.delete(acquired.leaseId)
        await ctx.douyu.releaseWriteLease(acquired.leaseId).catch(() => {})
      }
    },
  }

  return { port, updateSnapshot, notifyLeaseAborted }
}
