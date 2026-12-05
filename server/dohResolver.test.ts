import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearDohCache, isFakeIpAddress, isPublicDirectIpv4, resolveViaProxyDoh } from './dohResolver'
import type { NetworkRoute } from './networkPolicy'
import { createProxyDispatcher } from './proxyDispatcher'

vi.mock('./proxyDispatcher', async original => {
  const module = await original<typeof import('./proxyDispatcher')>()
  return { ...module, createProxyDispatcher: vi.fn(module.createProxyDispatcher) }
})

const route: NetworkRoute = { kind: 'http', proxyUrl: 'http://proxy.invalid:3128/' }
const endpoints = ['https://primary.invalid/resolve', 'https://backup.invalid/dns-query']
const hostname = 'example.hls.ttvnw.net'
const address = (data: string, TTL = 60, name = hostname) => ({ type: 1, name, data, TTL })
const answer = (...records: object[]) => Response.json({ Status: 0, Answer: records })

afterEach(() => { clearDohCache(); vi.clearAllMocks() })

describe('proxy DoH', () => {
  it('requests A records with the configured proxy and keeps only distinct public IPv4s', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => answer(address('8.8.8.8'), address('8.8.8.8'), address('1.1.1.1'),
      address('10.0.0.1'), address('127.0.0.1'), address('192.168.0.1'), address('198.18.0.0'), address('198.19.255.255'),
      address('2001:4860::8888'), address('invalid'), { type: 28, data: '9.9.9.9' }))
    expect(await resolveViaProxyDoh(hostname, route, { fetchImpl })).toEqual(['8.8.8.8', '1.1.1.1'])
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(new URL(`https://dns.google/resolve?name=${hostname}&type=A`),
      expect.objectContaining({ method: 'GET', redirect: 'error', headers: { Accept: 'application/dns-json' }, dispatcher: expect.anything() }))
    expect(isFakeIpAddress('198.17.255.255')).toBe(false)
    expect(isFakeIpAddress('198.19.255.255')).toBe(true)
    expect(isFakeIpAddress('198.20.0.0')).toBe(false)
    expect(isPublicDirectIpv4('198.18.1.1')).toBe(false)
  })

  it.each(['http error', 'no public IPv4', 'malformed JSON'])('uses the backup endpoint after %s', async problem => {
    const primary = problem === 'http error' ? new Response(null, { status: 502 })
      : problem === 'no public IPv4' ? answer(address('198.18.0.1')) : new Response('{invalid')
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(primary).mockResolvedValueOnce(answer(address('9.9.9.9')))
    expect(await resolveViaProxyDoh(hostname, route, { fetchImpl, endpoints })).toEqual(['9.9.9.9'])
    expect(fetchImpl.mock.calls.map(([input]) => new URL(String(input)).hostname)).toEqual(['primary.invalid', 'backup.invalid'])
  })

  it.each([[1, 30_000], [45, 45_000], [3600, 300_000]])('caches for the clamped minimum TTL %s', async (ttl, expires) => {
    let now = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => answer(address('8.8.8.8', 7200), address('1.1.1.1', ttl)))
    const resolve = (host: string) => resolveViaProxyDoh(host, route, { fetchImpl, endpoints, now: () => now })
    const first = await resolve(hostname)
    first.push('10.0.0.1')
    now = expires - 1
    expect(await resolve(hostname.toUpperCase())).toEqual(['8.8.8.8', '1.1.1.1'])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    now = expires
    await resolve(hostname)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await resolveViaProxyDoh(hostname, { ...route, proxyUrl: 'http://other.invalid/' }, { fetchImpl, endpoints, now: () => now })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('evicts the least recently used entry after 128 hostnames', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => answer(address('8.8.8.8', 60, new URL(String(input)).searchParams.get('name')!)))
    const resolve = (index: number) => resolveViaProxyDoh(`cdn-${index}.hls.ttvnw.net`, route, { fetchImpl, endpoints, now: () => 0 })
    for (let index = 0; index < 128; index++) await resolve(index)
    await resolve(0)
    await resolve(128)
    await resolve(0)
    expect(fetchImpl).toHaveBeenCalledTimes(129)
    await resolve(1)
    expect(fetchImpl).toHaveBeenCalledTimes(130)
  })

  it('always verifies the DoH endpoint and isolates relaxed and strict HTTPS proxy cache entries', async () => {
    const httpsProxy: NetworkRoute = { kind: 'http', proxyUrl: 'https://proxy.invalid:8443/' }
    const relaxed = { verifyTls: false, verifyProxyTls: false }
    const strict = { verifyTls: false, verifyProxyTls: true }
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => answer(address('8.8.8.8')))
      .mockImplementationOnce(async () => answer(address('1.1.1.1'))).mockImplementationOnce(async () => answer(address('9.9.9.9')))
    expect(await resolveViaProxyDoh(hostname, httpsProxy, { fetchImpl, tls: relaxed })).toEqual(['8.8.8.8'])
    expect(await resolveViaProxyDoh(hostname, httpsProxy, { fetchImpl, tls: strict })).toEqual(['1.1.1.1'])
    expect(await resolveViaProxyDoh(hostname, httpsProxy, { fetchImpl, tls: strict })).toEqual(['1.1.1.1'])
    const authenticated = { ...httpsProxy, proxyUrl: 'https://:fixture-pass@proxy.invalid:8443/' }
    expect(await resolveViaProxyDoh(hostname, authenticated, { fetchImpl, tls: relaxed })).toEqual(['9.9.9.9'])
    expect(vi.mocked(createProxyDispatcher).mock.calls.map(call => call[2]?.tls)).toEqual([
      { verifyTls: true, verifyProxyTls: false }, { verifyTls: true, verifyProxyTls: true }, { verifyTls: true, verifyProxyTls: true },
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('accepts only A records owned by the query name or its normalized CNAME chain', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => answer(address('9.9.9.9', 60, 'unrelated.invalid.'),
      { type: 5, name: `${hostname.toUpperCase()}.`, data: 'EDGE.INVALID.', TTL: 60 },
      { type: 5, name: 'edge.invalid.', data: 'target.invalid', TTL: 60 },
      address('8.8.8.8', 60, 'target.invalid.'), address('1.1.1.1', 60, `${hostname}.`), { type: 1, data: '4.4.4.4' }))
    expect(await resolveViaProxyDoh(hostname, route, { fetchImpl })).toEqual(['8.8.8.8', '1.1.1.1'])
  })

  it.each(['cycle', 'overlong', 'unrelated'])('discards %s CNAME answers and uses the backup', async scenario => {
    const cname = (name: string, data: string) => ({ type: 5, name, data })
    const primary = scenario === 'cycle' ? [cname(hostname, 'loop.invalid'), cname('loop.invalid', hostname), address('9.9.9.9', 60, 'loop.invalid')]
      : scenario === 'overlong' ? [cname(hostname, 'hop0.invalid'), ...Array.from({ length: 8 }, (_, i) => cname(`hop${i}.invalid`, `hop${i + 1}.invalid`)), address('9.9.9.9', 60, 'hop8.invalid')]
        : [cname('unrelated.invalid', 'untrusted.invalid'), address('9.9.9.9', 60, 'untrusted.invalid')]
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(...primary)).mockResolvedValueOnce(answer(address('8.8.8.8')))
    expect(await resolveViaProxyDoh(hostname, route, { fetchImpl })).toEqual(['8.8.8.8'])
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each(['192.0.0.9', '192.0.2.1', '192.88.99.1', '198.51.100.1', '203.0.113.255'])('rejects reserved IPv4 %s', raw => {
    expect(isPublicDirectIpv4(raw)).toBe(false)
  })

  it.each([true, false])('rejects an oversized response and cancels its body (Content-Length %s)', async declared => {
    const cancel = vi.fn()
    const body = new ReadableStream({ start: controller => controller.enqueue(new Uint8Array(16_385)), cancel })
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { headers: declared ? { 'content-length': '16385' } : {} }))
    await expect(resolveViaProxyDoh(hostname, route, { fetchImpl, endpoints: endpoints.slice(0, 1) })).rejects.toThrow('代理 DNS 解析未返回可直连的 IPv4 地址')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('bounds a stalled response body and aborts the endpoint request', async () => {
    const cancel = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ cancel })))
    await expect(resolveViaProxyDoh(hostname, route, { fetchImpl, endpoints: endpoints.slice(0, 1), timeoutMs: 20 })).rejects.toThrow('代理 DNS 解析未返回可直连的 IPv4 地址')
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
  })
})
