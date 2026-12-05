import { isIP } from 'node:net'
import type { Dispatcher } from 'undici'
import { localMediaAddress } from './mediaAccess'
import { credentialedHttpsProxy, timeoutSignal } from './mediaNetworkOptions'
import type { NetworkRoute } from './networkPolicy'
import { createProxyDispatcher } from './proxyDispatcher'

const ENDPOINTS = ['https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query']
const MAX_RESPONSE_BYTES = 16 * 1024
const cache = new Map<string, { addresses: string[]; expires: number }>()

export function isFakeIpAddress(raw: string): boolean {
  if (isIP(raw) !== 4) return false
  const [a, b] = raw.split('.').map(Number)
  return a === 198 && (b === 18 || b === 19)
}

export function isPublicDirectIpv4(raw: string): boolean {
  if (isIP(raw) !== 4 || localMediaAddress(raw) || isFakeIpAddress(raw)) return false
  const [a, b, c] = raw.split('.').map(Number)
  return !((a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113))
}

export function clearDohCache(): void { cache.clear() }

interface DohOptions {
  signal?: AbortSignal
  timeoutMs?: number
  tls?: { verifyTls: boolean; verifyProxyTls: boolean }
  fetchImpl?: typeof fetch
  endpoints?: readonly string[]
  now?: () => number
}

async function readDohResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES || signal.aborted) {
    void response.body?.cancel().catch(() => {})
    throw new Error('Invalid DoH response')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing DoH response body')
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const buffer = Buffer.alloc(MAX_RESPONSE_BYTES)
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (length + value.byteLength > MAX_RESPONSE_BYTES) throw new Error('DoH response exceeded size limit')
      buffer.set(value, length)
      length += value.byteLength
    }
    return JSON.parse(buffer.toString('utf8', 0, length))
  } finally {
    cancel()
    reader.releaseLock()
    signal.removeEventListener('abort', cancel)
  }
}

async function queryEndpoint(url: URL, route: NetworkRoute, options: DohOptions, verifyProxyTls: boolean): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 3_000
  const signal = timeoutSignal(timeoutMs, options.signal)
  const dispatcher = createProxyDispatcher(route, timeoutMs, { connections: 1, tls: { verifyTls: true, verifyProxyTls } })
  const request: RequestInit & { dispatcher: Dispatcher } = {
    method: 'GET', headers: { Accept: 'application/dns-json' }, redirect: 'error', signal, dispatcher,
  }
  let abort = () => {}
  try {
    const interrupted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    return await Promise.race([
      interrupted,
      Promise.resolve().then(async () => {
        signal.throwIfAborted()
        const response = await (options.fetchImpl ?? fetch)(url, request)
        return readDohResponse(response, signal)
      }),
    ])
  } finally {
    signal.removeEventListener('abort', abort)
    await dispatcher.destroy().catch(() => {})
  }
}

function normalizeDnsName(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const name = value.toLowerCase().replace(/\.$/, '')
  if (name.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) return name
}

function addressRecords(answers: readonly unknown[], hostname: string): { addresses: string[]; ttlMs: number } {
  const aliases = new Map<string, { name: string; TTL: unknown }>()
  const records: { type?: unknown; name?: unknown; data?: unknown; TTL?: unknown }[] = []
  for (const value of answers) {
    if (!value || typeof value !== 'object') continue
    const record = value as typeof records[number]
    const owner = normalizeDnsName(record.name)
    const target = record.type === 5 ? normalizeDnsName(record.data) : undefined
    if (record.type === 5 && owner && target) {
      const previous = aliases.get(owner)
      if (previous && previous.name !== target) aliases.set(owner, { name: '', TTL: 0 })
      else if (!previous) aliases.set(owner, { name: target, TTL: record.TTL })
    }
    if (record.type === 1 && owner) records.push({ ...record, name: owner })
  }
  const names = new Set([hostname])
  let ttlMs = 300_000
  const includeTtl = (ttl: unknown): void => {
    if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl >= 0) ttlMs = Math.min(ttlMs, ttl * 1000)
  }
  let next = aliases.get(hostname)
  for (let hops = 0; next && hops < 8; hops++) {
    if (!next.name || names.has(next.name)) return { addresses: [], ttlMs }
    includeTtl(next.TTL)
    names.add(next.name)
    next = aliases.get(next.name)
  }
  if (next) return { addresses: [], ttlMs }
  const addresses = new Set<string>()
  for (const { name, data, TTL } of records) {
    if (typeof name === 'string' && names.has(name) && typeof data === 'string' && isPublicDirectIpv4(data)) {
      addresses.add(data)
      includeTtl(TTL)
    }
  }
  return { addresses: [...addresses], ttlMs }
}

export async function resolveViaProxyDoh(hostname: string, proxyRoute: NetworkRoute, options: DohOptions = {}): Promise<string[]> {
  options.signal?.throwIfAborted()
  const now = options.now ?? Date.now
  const name = normalizeDnsName(hostname)
  if (!name) throw new Error('代理 DNS 查询域名无效')
  const verifyProxyTls = credentialedHttpsProxy(proxyRoute.proxyUrl) || (options.tls?.verifyProxyTls ?? true)
  const key = JSON.stringify([proxyRoute.proxyUrl ?? '', verifyProxyTls, name])
  const previous = cache.get(key)
  if (previous) {
    cache.delete(key)
    if (previous.expires > now()) {
      cache.set(key, previous)
      return [...previous.addresses]
    }
  }
  for (const endpoint of options.endpoints ?? ENDPOINTS) {
    try {
      const url = new URL(endpoint)
      if (url.protocol !== 'https:') continue
      url.searchParams.set('name', hostname)
      url.searchParams.set('type', 'A')
      const answer = await queryEndpoint(url, proxyRoute, options, verifyProxyTls) as { Status?: unknown; Answer?: unknown } | null
      options.signal?.throwIfAborted()
      if ((answer?.Status !== undefined && answer.Status !== 0) || !Array.isArray(answer?.Answer)) continue
      const { addresses: result, ttlMs } = addressRecords(answer.Answer, name)
      if (!result.length) continue
      cache.delete(key)
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(key, { addresses: result, expires: now() + Math.max(30_000, ttlMs) })
      return [...result]
    } catch { options.signal?.throwIfAborted() }
  }
  throw new Error('代理 DNS 解析未返回可直连的 IPv4 地址')
}
