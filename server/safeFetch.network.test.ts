import { createServer, type RequestListener } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createTlsServer } from 'node:tls'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mediaRequestPolicy, resolveConfig } from './config'
import { DEFAULT_MEDIA_NETWORK } from './mediaNetworkOptions'
import { clearDohCache } from './dohResolver'
import { mediaChild, MediaAccessScope } from './mediaAccess'
import type { NetworkRoute } from './networkPolicy'
import { TEST_TLS_CERT, TEST_TLS_KEY } from './networkTls.testFixture'
import {
  MAX_DIRECT_FALLBACK_SEGMENT_BYTES,
  PinnedDispatcherPool,
  ProxyError,
  safeFetch,
  standaloneDirectSegmentReservedBytes,
  type DirectSegmentBudget,
  type SafeFetchOptions,
} from './safeFetch'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const config = {
  ...resolveConfig({}).proxy, hosts: ['localhost', 'fixture.invalid'],
  // Local fixtures exercise the transport without exposing a production opt-out.
  allowNonStandardPorts: true, requestTimeoutMs: 3_000,
}

async function listen(host: string, handler: RequestListener, port = 0) {
  const server = createServer(handler)
  const peers = new Set<Socket>()
  server.on('connection', peer => { peers.add(peer); peer.on('close', () => peers.delete(peer)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
  cleanups.push(async () => {
    for (const peer of peers) peer.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture listener has no address')
  return { host, port: address.port, peers }
}

async function listenAlternateLoopback(port: number, handler: RequestListener, forceIPv6: boolean) {
  if (forceIPv6) return listen('::1', handler, port)
  try {
    return await listen('127.0.0.2', handler, port)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL') throw error
    return listen('::1', handler, port)
  }
}

const loopbackModes = ['alternate loopback', 'IPv6 loopback'] as const

describe('safeFetch optional Twitch direct attempt', () => {
  const target = 'https://cdn-safe-fetch.hls.ttvnw.net/segment.ts'
  const proxy: NetworkRoute = { kind: 'http', proxyUrl: 'http://proxy.invalid:3128/' }
  const media = { ...DEFAULT_MEDIA_NETWORK, allowPrivate: false, verifyTls: true, verifyProxyTls: true }
  const policy = { ...config, purpose: 'media' as const }
  const address = (data: string) => ({ type: 1, name: new URL(target).hostname, data, TTL: 60 })
  const response = (data: string) => Response.json({ Answer: [address(data)] })
  const segmentFetch = (options: SafeFetchOptions) => safeFetch(target, policy, { resourceKind: 'segment', ...options })
  const networkFor = (route: NetworkRoute) => ({ media, route: async () => route })
  const fixture = (changes: Partial<NetworkRoute> = {}) => {
    const onFallback = vi.fn()
    const route: NetworkRoute = { kind: 'direct', allowFallbackOnFailure: true, dnsProxyRoute: proxy,
      connectTimeoutMs: 2000, onFallback, alternatives: [proxy], ...changes }
    return { onFallback, network: networkFor(route) }
  }

  afterEach(clearDohCache)

  it('uses the proxied DNS answer for the direct request and skips injected local DNS on success', async () => {
    const { network, onFallback } = fixture()
    const resolve = vi.fn(async () => ['198.18.0.1'])
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => response('8.8.8.8')).mockImplementationOnce(async () => new Response('direct'))
    const pool = new PinnedDispatcherPool()
    const dispatch = vi.spyOn(pool, 'get')
    try {
      const result = await segmentFetch({ network, resolve, fetchImpl, dispatcherPool: pool })
      expect(await result.response.text()).toBe('direct')
      expect(standaloneDirectSegmentReservedBytes()).toBe(0)
      expect(resolve).not.toHaveBeenCalled()
      expect(onFallback).not.toHaveBeenCalled()
      expect(fetchImpl.mock.calls.map(([input]) => new URL(String(input)).hostname)).toEqual(['dns.google', 'cdn-safe-fetch.hls.ttvnw.net'])
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(new URL(target), ['8.8.8.8'], 2000,
        expect.objectContaining({ kind: 'direct' }), undefined, { verifyTls: true, verifyProxyTls: true }, undefined)
    } finally { await pool.dispose() }
  })

  it('enforces access.scope.permits pre-check on DoH directFallback and blocks unauthorized scope transitions', async () => {
    const { network, onFallback } = fixture()
    const scope = new MediaAccessScope('https://usher.ttvnw.net/playlist.m3u8')
    const permitsSpy = vi.spyOn(scope, 'permits').mockReturnValue(false)
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => response('8.8.8.8'))
      .mockImplementationOnce(async () => new Response('should-never-connect'))
    await expect(segmentFetch({ network, fetchImpl, mediaAccess: mediaChild({ scope, entry: true }) }))
      .rejects.toMatchObject({ reason: 'media-network-boundary', status: 403 })
    expect(permitsSpy).toHaveBeenCalledWith(new URL(target), ['8.8.8.8'], false, false)
    // Only the DoH lookup ran; neither the direct segment request nor the proxy fallback was attempted.
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(onFallback).not.toHaveBeenCalled()
  })

  it('blocks directFallback targeting local hostnames via access.scope.permits even if resolver returns a public IPv4', async () => {
    const localTarget = 'https://service.local/segment.ts'
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined })
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('should-never-connect'))
    await expect(safeFetch(localTarget, policy, {
      resourceKind: 'segment',
      network,
      resolve: async () => ['8.8.8.8'],
      fetchImpl,
      mediaAccess: mediaChild({ scope: new MediaAccessScope('https://usher.ttvnw.net/live.m3u8'), entry: true }),
    })).rejects.toBeInstanceOf(ProxyError)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(onFallback).not.toHaveBeenCalled()
  })

  it('uses only the public IPv4 from an explicitly injected resolver when DoH fails', async () => {
    const { network, onFallback } = fixture()
    const resolve = vi.fn(async () => ['127.0.0.1', '198.19.1.1', '8.8.8.8', '::1'])
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => response('198.18.0.1'))
      .mockImplementationOnce(async () => response('127.0.0.1')).mockImplementationOnce(async () => new Response('direct'))
    const pool = new PinnedDispatcherPool()
    const dispatch = vi.spyOn(pool, 'get')
    try {
      const result = await segmentFetch({ network, resolve, fetchImpl, dispatcherPool: pool })
      expect(await result.response.text()).toBe('direct')
      expect(dispatch.mock.calls[0]?.[1]).toEqual(['8.8.8.8'])
      expect(onFallback).not.toHaveBeenCalled()
    } finally { await pool.dispose() }
  })

  it('skips the direct request when all DNS answers are private or fake', async () => {
    const { network, onFallback } = fixture()
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => response('198.18.0.1'))
      .mockImplementationOnce(async () => response('127.0.0.1')).mockImplementationOnce(async () => new Response('proxied'))
    const result = await segmentFetch({ network, resolve: async () => ['198.19.1.1', '192.168.0.1'], fetchImpl })
    expect(await result.response.text()).toBe('proxied')
    expect(onFallback).toHaveBeenCalledOnce()
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it.each(['reset', 'timeout', 403, 503])('retries the original proxy after a direct failure of %s', async failed => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined, connectTimeoutMs: 20 })
    const cancel = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      if (typeof failed === 'number') return new Response(new ReadableStream({ cancel }), { status: failed })
      if (failed === 'timeout') return new Promise<Response>(() => {})
      throw new Error('ECONNRESET')
    }).mockImplementationOnce(async () => new Response('proxied'))
    const result = await segmentFetch({ network, resolve: async () => ['8.8.8.8'], fetchImpl })
    expect(await result.response.text()).toBe('proxied')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(onFallback).toHaveBeenCalledOnce()
    if (typeof failed === 'number') expect(cancel).toHaveBeenCalledOnce()
    if (failed === 'timeout') expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  })

  it.each(['dns', 'request'])('aborts a pending %s without recording a route failure or retrying', async stage => {
    const { network, onFallback } = fixture(stage === 'request' ? { dnsProxyRoute: undefined } : {})
    const controller = new AbortController()
    const fetchImpl = vi.fn<typeof fetch>(async () => new Promise<Response>(() => {}))
    const operation = segmentFetch({ network, signal: controller.signal, resolve: async () => ['8.8.8.8'], fetchImpl })
    const cancelled = new Error('fixture cancelled')
    const rejected = expect(operation).rejects.toBe(cancelled)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    controller.abort(cancelled)
    await rejected
    expect(onFallback).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each(['reset', 'timeout', 'truncated', 'oversize header', 'oversize body'])('retries an incomplete direct segment after %s without leaking budget', async problem => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined, connectTimeoutMs: 80 })
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0xfe]))
        if (problem === 'truncated') controller.close()
        if (problem === 'oversize body') controller.enqueue(new Uint8Array(MAX_DIRECT_FALLBACK_SEGMENT_BYTES))
      },
      pull(controller) { if (problem === 'reset') controller.error(new Error('ECONNRESET')) }, cancel,
    })
    const headers = problem === 'truncated' ? { 'content-length': '5' }
      : problem === 'oversize header' ? { 'content-length': String(MAX_DIRECT_FALLBACK_SEGMENT_BYTES + 1) } : undefined
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body, { status: 200, headers }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 206 }))
    const { response } = await segmentFetch({ network, resolve: async () => ['8.8.8.8'], fetchImpl })
    expect(response.status).toBe(206)
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4, 5])
    expect(standaloneDirectSegmentReservedBytes()).toBe(0)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(onFallback).toHaveBeenCalledOnce()
    if (problem.startsWith('oversize') || problem === 'timeout') expect(cancel).toHaveBeenCalledOnce()
  })

  it('enforces DirectSegmentBudget exhaustion, releases reserved bytes cleanly on fallback, and holds standalone budget until EOF or abort', async () => {
    let held = 0
    const budget: DirectSegmentBudget = {
      maxSingleBytes: 128 * 1024,
      reserve(bytes) {
        if (held + bytes > 128 * 1024) return false
        held += bytes
        return true
      },
      release(bytes) { held = Math.max(0, held - bytes) },
    }
    // 1. Standalone slow consumer holds full reservation through chunk 1 & 2, releasing only on EOF pull.
    const payload = new Uint8Array(128 * 1024).fill(0x5a)
    const { network } = fixture({ dnsProxyRoute: undefined })
    const res1 = await segmentFetch({
      network,
      resolve: async () => ['8.8.8.8'],
      directSegmentBudget: budget,
      fetchImpl: async () => new Response(payload),
    })
    expect(held).toBe(payload.byteLength)
    // Concurrent direct attempt cannot fit in remaining 0 budget -> falls back to proxy cleanly.
    const { network: net2, onFallback: onFallback2 } = fixture({ dnsProxyRoute: undefined })
    const fetch2 = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(new Uint8Array(16)))
      .mockResolvedValueOnce(new Response('via-proxy'))
    const res2 = await segmentFetch({
      network: net2,
      resolve: async () => ['8.8.8.8'],
      directSegmentBudget: budget,
      fetchImpl: fetch2,
    })
    expect(await res2.response.text()).toBe('via-proxy')
    expect(onFallback2).toHaveBeenCalledOnce()
    expect(held).toBe(payload.byteLength)

    const reader = res1.response.body!.getReader()
    const c1 = await reader.read()
    expect(c1.done).toBe(false)
    expect(c1.value!.byteLength).toBe(64 * 1024)
    expect(held).toBe(payload.byteLength)
    const c2 = await reader.read()
    expect(c2.done).toBe(false)
    expect(c2.value!.byteLength).toBe(64 * 1024)
    // Still held after reading the final chunk until EOF pull!
    expect(held).toBe(payload.byteLength)
    const eof = await reader.read()
    expect(eof.done).toBe(true)
    expect(held).toBe(0)

    // 2. Abort after safeFetch resolves (before body is read) immediately drops reservation to 0.
    const abortCtrl = new AbortController()
    const res3 = await segmentFetch({
      network,
      signal: abortCtrl.signal,
      resolve: async () => ['8.8.8.8'],
      directSegmentBudget: budget,
      fetchImpl: async () => new Response(new Uint8Array(4096)),
    })
    expect(held).toBe(4096)
    abortCtrl.abort(new Error('consumer gone'))
    expect(held).toBe(0)
    await expect(res3.response.body!.getReader().read()).rejects.toThrow()
  })

  it.each(['empty 200', 'empty 206', 'short range', 'mismatched headers'])('falls back and cools the host after a %s', async kind => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined })
    const direct = kind === 'empty 200' ? new Response(null, { status: 200 }) : new Response(
      kind === 'empty 206' ? null : 'abc',
      { status: 206, headers: { 'content-range': 'bytes 8-12/*', ...(kind === 'mismatched headers' ? { 'content-length': '3' } : {}) } },
    )
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(direct).mockResolvedValueOnce(new Response('complete'))
    const { response } = await segmentFetch({ network, resolve: async () => ['8.8.8.8'], fetchImpl })
    expect(await response.text()).toBe('complete')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(onFallback).toHaveBeenCalledOnce()
  })

  it.each([
    ['missing range', undefined, 'bytes=8-9', 'ab'],
    ['invalid total', 'bytes 8-12/10', 'bytes=8-12', 'abcde'],
    ['wrong start', 'bytes 7-8/20', 'bytes=8-9', 'ab'],
    ['end past the request', 'bytes 8-10/*', 'bytes=8-9', 'abc'],
    ['short bounded range', 'bytes 8-9/20', 'bytes=8-12', 'ab'],
    ['short open range', 'bytes 8-9/20', 'bytes=8-', 'ab'],
  ])('retries through the proxy and cools down for a 206 with %s', async (_label, range, requestRange, body) => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined })
    const direct = new Response(body, { status: 206, headers: range ? { 'content-range': range } : {} })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(direct).mockResolvedValueOnce(new Response('proxy'))
    const { response } = await segmentFetch({ network, headers: { Range: requestRange }, resolve: async () => ['8.8.8.8'], fetchImpl })
    expect(await response.text()).toBe('proxy')
    expect(direct.bodyUsed).toBe(true)
    expect(onFallback).toHaveBeenCalledOnce()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each(['bytes=8-30', 'bytes=8-'])('accepts a valid 206 range clipped at the end of the object (%s)', async requestRange => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('ab', { status: 206, headers: { 'content-range': 'bytes 8-9/10' } }))
    const { response } = await segmentFetch({ network, headers: { range: requestRange }, resolve: async () => ['8.8.8.8'], fetchImpl })
    expect(await response.text()).toBe('ab')
    expect(response.status).toBe(206)
    expect(onFallback).not.toHaveBeenCalled()
  })

  it('returns a complete buffered segment with its original status and headers', async () => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined })
    const upstream = new Response('part', { status: 206, headers: { 'content-length': '4', 'content-range': 'bytes 2-5/10' } })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(upstream)
    const { response, directSegmentHold } = await segmentFetch({ network, resolve: async () => ['8.8.8.8'], fetchImpl })
    expect(directSegmentHold?.bytes).toBe(4)
    expect(upstream.bodyUsed).toBe(true)
    expect(response).not.toBe(upstream)
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(await response.text()).toBe('part')
    expect(standaloneDirectSegmentReservedBytes()).toBe(0)
    expect(onFallback).not.toHaveBeenCalled()
  })

  it('does not retry or cool down when the parent cancels a direct body read', async () => {
    const { network, onFallback } = fixture({ dnsProxyRoute: undefined })
    const cancelled = new Error('parent cancelled during body')
    const owner = new AbortController()
    const pulling = vi.fn(() => { owner.abort(cancelled) })
    const body = new ReadableStream({ pull: pulling }, { highWaterMark: 0 })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body))
    await expect(segmentFetch({ network, resolve: async () => ['8.8.8.8'], signal: owner.signal, fetchImpl })).rejects.toBe(cancelled)
    expect(pulling).toHaveBeenCalledOnce()
    expect(onFallback).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each(['short budget', 'elapsed budget', 'absolute deadline', 'HEAD', 'playlist'])('skips the optional route without cooling down for %s', async reason => {
    const { network, onFallback } = fixture()
    let now = 1
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const route = () => { if (reason === 'elapsed budget') now += 1200; return network.route() }
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('proxy'))
    try {
      await segmentFetch({ network: { route, media: { ...media, requestTimeoutMs: reason === 'short budget' ? 1500 : 3000 } },
        fetchImpl, ...(reason === 'absolute deadline' ? { deadlineAt: 1999 } : {}), ...(reason === 'HEAD' ? { method: 'HEAD' } : {}), ...(reason === 'playlist' ? { resourceKind: 'playlist' } : {}) })
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(new URL(target), expect.anything())
      expect(onFallback).not.toHaveBeenCalled()
    } finally { clock.mockRestore() }
  })

  it('limits the optional direct transport to half the request budget', async () => {
    const { network } = fixture({ dnsProxyRoute: undefined, connectTimeoutMs: 4000 })
    const pool = new PinnedDispatcherPool()
    const dispatch = vi.spyOn(pool, 'get')
    const now = vi.spyOn(Date, 'now').mockReturnValue(1)
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('segment'))
      await segmentFetch({ network: { ...network, media: { ...media, requestTimeoutMs: 2200 } },
        resolve: async () => ['8.8.8.8'], fetchImpl, dispatcherPool: pool })
      expect(dispatch.mock.calls[0]?.[2]).toBe(1100)
    } finally { now.mockRestore(); await pool.dispose() }
  })

  it('preserves the connection failure of an ordinary DIRECT route even with a proxy alternative', async () => {
    const failure = new Error('ECONNRESET')
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(failure)
    const network = networkFor({ kind: 'direct', alternatives: [proxy] })
    await expect(segmentFetch({ network, resolve: async () => ['8.8.8.8'], fetchImpl })).rejects.toBe(failure)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })
})

describe('safeFetch actual DNS-bound connections', () => {
  it.each(loopbackModes)('connects to the validated address, preserves Host and isolates later DNS results (%s)', async mode => {
    const firstHosts: Array<string | undefined> = []
    const secondHosts: Array<string | undefined> = []
    const first = await listen('127.0.0.1', (request, response) => { firstHosts.push(request.headers.host); response.end('first') })
    const second = await listenAlternateLoopback(first.port, (request, response) => {
      secondHosts.push(request.headers.host)
      response.end('second')
    }, mode === 'IPv6 loopback')
    const resolve = vi.fn(async () => [first.host])
    const target = `http://localhost:${first.port}/fixture`
    const response = await safeFetch(target, config, { resolve })
    expect(await response.response.text()).toBe('first')
    expect(firstHosts).toEqual([`localhost:${first.port}`])
    expect(secondHosts).toEqual([])
    expect(resolve).toHaveBeenCalledExactlyOnceWith('localhost')
    resolve.mockResolvedValue([second.host])
    const next = await safeFetch(target, config, { resolve })
    expect(await next.response.text()).toBe('second')
    expect(secondHosts).toEqual([`localhost:${first.port}`])
    await vi.waitFor(() => expect(first.peers.size + second.peers.size).toBe(0))
  })

  it.each(loopbackModes)('uses a fresh validated address on each redirect instead of retaining an old connection (%s)', async mode => {
    const seen: string[] = []
    const first = await listen('127.0.0.1', (request, response) => { seen.push(`first:${request.url}`); response.end('redirected') })
    const second = await listenAlternateLoopback(first.port, (request, response) => {
      seen.push(`second:${request.url}`)
      response.writeHead(302, { location: '/final' }).end()
    }, mode === 'IPv6 loopback')
    const resolve = vi.fn().mockResolvedValueOnce([second.host]).mockResolvedValueOnce([first.host])
    const result = await safeFetch(`http://localhost:${first.port}/start`, config, { resolve })
    expect(await result.response.text()).toBe('redirected')
    expect(seen).toEqual(['second:/start', 'first:/final'])
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(result.finalUrl.pathname).toBe('/final')
    await vi.waitFor(() => expect(first.peers.size + second.peers.size).toBe(0))
  })

  it('propagates its dispatcher through the existing fetch wrapper contract', async () => {
    const server = await listen('127.0.0.1', (_request, response) => response.end('wrapped'))
    const dispatchers: Array<{ closed: boolean; destroyed: boolean }> = []
    const result = await safeFetch(`http://fixture.invalid:${server.port}/`, config, {
      resolve: async () => ['127.0.0.1'],
      fetchImpl: (input, init) => {
        dispatchers.push((init as RequestInit & { dispatcher: typeof dispatchers[number] }).dispatcher)
        return fetch(input, { ...init })
      },
    })
    expect(await result.response.text()).toBe('wrapped')
    expect(dispatchers).toHaveLength(1)
    await vi.waitFor(() => expect(dispatchers[0]?.destroyed).toBe(true))
    expect(dispatchers[0]?.closed).toBe(true)
  })

  it('closes the actual connection after cancelling a response body', async () => {
    const server = await listen('127.0.0.1', (_request, response) => { response.writeHead(200); response.write('partial') })
    const result = await safeFetch(`http://fixture.invalid:${server.port}/`, config, { resolve: async () => ['127.0.0.1'] })
    expect(server.peers.size).toBe(1)
    await result.response.body!.cancel()
    await vi.waitFor(() => expect(server.peers.size).toBe(0))
  })

  it('aborts an in-flight connection before headers arrive', async () => {
    let received = false
    const server = await listen('127.0.0.1', () => { received = true })
    const controller = new AbortController()
    const operation = safeFetch(`http://fixture.invalid:${server.port}/`, config, { resolve: async () => ['127.0.0.1'], signal: controller.signal })
    const rejected = expect(operation).rejects.toBeDefined()
    await vi.waitFor(() => expect(received).toBe(true))
    controller.abort()
    await rejected
    await vi.waitFor(() => expect(server.peers.size).toBe(0))
  })

  it('aborts DNS without dispatching a request, including synchronous resolver cancellation', async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn()
    await expect(safeFetch('http://fixture.invalid/', config, {
      signal: controller.signal,
      resolve: () => { controller.abort(); return new Promise(() => {}) }, fetchImpl,
    })).rejects.toBeDefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('releases a HEAD connection without requiring a response body consumer', async () => {
    const server = await listen('127.0.0.1', (_request, response) => response.end('body'))
    const result = await safeFetch(`http://fixture.invalid:${server.port}/`, config, { method: 'HEAD', resolve: async () => ['127.0.0.1'] })
    expect(result.response.body).toBeNull()
    await vi.waitFor(() => expect(server.peers.size).toBe(0))
  })

  it('connects to a validated IPv6 result when the host permits IPv6 loopback', async context => {
    const server = await listen('::1', (_request, response) => response.end('ipv6'))
    const unavailable = await new Promise<NodeJS.ErrnoException | null>(resolve => {
      const probe = connect({ host: '::1', port: server.port }, () => { probe.destroy(); resolve(null) })
      probe.once('error', resolve)
    })
    if (unavailable?.code === 'EACCES' || unavailable?.code === 'EADDRNOTAVAIL') {
      context.skip(`Host denies native IPv6 loopback: ${unavailable.code}`)
      return
    }
    if (unavailable) throw unavailable
    const result = await safeFetch(`http://fixture.invalid:${server.port}/`, config, { resolve: async () => ['::1'] })
    expect(await result.response.text()).toBe('ipv6')
    await vi.waitFor(() => expect(server.peers.size).toBe(0))
  })

  it('retains both address families and can fall back to an available validated candidate', async () => {
    const server = await listen('127.0.0.1', (_request, response) => response.end('fallback'))
    const result = await safeFetch(`http://fixture.invalid:${server.port}/`, config, { resolve: async () => ['::1', '127.0.0.1'] })
    expect(await result.response.text()).toBe('fallback')
    await vi.waitFor(() => expect(server.peers.size).toBe(0))
  })

  it('preserves the original TLS SNI while pinning DNS, without disabling certificate checks', async () => {
    const names: string[] = []
    const server = createTlsServer({ SNICallback: (name, done) => {
      names.push(name)
      done(new Error('Synthetic certificate refusal'))
    } })
    server.on('tlsClientError', () => {})
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Fixture listener has no address')
    await expect(safeFetch(`https://fixture.invalid:${address.port}/`, config, { resolve: async () => ['127.0.0.1'] })).rejects.toBeDefined()
    expect(names).toEqual(['fixture.invalid'])
  })

  it.each(['unpooled', 'pooled'] as const)('forces verifyProxyTls for credentialed HTTPS proxies even under relaxed sourceRules without falling back to direct (%s)', async mode => {
    const directHits: string[] = []
    const directTarget = await listen('127.0.0.1', (request, response) => {
      directHits.push(request.url ?? '')
      response.end('direct-bypass')
    })
    const proxy = createHttpsServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT })
    const proxyPeers = new Set<Socket>()
    proxy.on('connection', peer => { proxyPeers.add(peer); peer.on('close', () => proxyPeers.delete(peer)) })
    proxy.on('tlsClientError', () => {})
    proxy.on('connect', (_request, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      socket.end()
    })
    await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
    cleanups.push(async () => {
      for (const peer of proxyPeers) peer.destroy()
      await new Promise<void>(resolve => proxy.close(() => resolve()))
    })
    const proxyPort = (proxy.address() as { port: number }).port
    const targetUrl = `http://fixture.invalid:${directTarget.port}/live.ts`
    const pool = mode === 'pooled' ? new PinnedDispatcherPool() : undefined
    if (pool) cleanups.push(() => pool.dispose())
    await expect(safeFetch(targetUrl, mediaRequestPolicy(config), {
      resolve: async () => ['127.0.0.1'],
      dispatcherPool: pool,
      signal: AbortSignal.timeout(3_000),
      network: {
        route: async () => ({
          kind: 'http',
          proxyUrl: `https://alice:secret@127.0.0.1:${proxyPort}`,
          alternatives: [{ kind: 'direct' }],
        }),
        media: {
          ...DEFAULT_MEDIA_NETWORK,
          verifyTls: false,
          verifyProxyTls: false,
          sourceRules: [{ origin: `http://fixture.invalid:${directTarget.port}`, headers: {}, verifyTls: false, verifyProxyTls: false }],
        },
      },
    })).rejects.toThrow()
    expect(directHits).toEqual([])
  })

  it('pins IPv4-only addresses on direct routes with ipFamily: 4 and handles strict vs auto IPv6-only hosts', async () => {
    const ipv4Server = await listen('127.0.0.1', (_request, response) => response.end('ipv4-ok'))
    const ipv6Server = await listen('::1', (_request, response) => response.end('ipv6-ok')).catch(() => null)
    const pool = new PinnedDispatcherPool()
    cleanups.push(() => pool.dispose())

    // Dual-stack DNS with IPv6 first: ipFamily 4 filters out IPv6 and connects directly to IPv4.
    const dualResult = await safeFetch(`http://fixture.invalid:${ipv4Server.port}/live.ts`, config, {
      resolve: async () => ['::1', '127.0.0.1'],
      dispatcherPool: pool,
      network: { route: async () => ({ kind: 'direct', ipFamily: 4 }) },
    })
    expect(await dualResult.response.text()).toBe('ipv4-ok')

    // Strict IPv4 fails cleanly with transient dns-failed when DNS returns IPv6-only records.
    await expect(safeFetch(`http://fixture.invalid:${ipv4Server.port}/live.ts`, config, {
      resolve: async () => ['2001:db8::1'],
      network: { route: async () => ({ kind: 'direct', ipFamily: 4, ipFamilyStrict: true }) },
    })).rejects.toMatchObject({ name: 'ProxyError', reason: 'dns-failed', transient: true })

    // Strict IPv4 also rejects a literal IPv6 URL on a direct route.
    await expect(safeFetch(`http://[::1]:${ipv4Server.port}/live.ts`, { ...config, hosts: ['*'] }, {
      network: { route: async () => ({ kind: 'direct', ipFamily: 4, ipFamilyStrict: true }) },
    })).rejects.toMatchObject({ name: 'ProxyError', reason: 'dns-failed', transient: true })

    // Auto (non-strict) ipFamily 4 retains IPv6 when a host has no IPv4 records at all.
    if (ipv6Server) {
      const autoV6 = await safeFetch(`http://fixture.invalid:${ipv6Server.port}/live.ts`, config, {
        resolve: async () => ['::1'],
        network: { route: async () => ({ kind: 'direct', ipFamily: 4 }) },
      })
      expect(await autoV6.response.text()).toBe('ipv6-ok')
    }
  })
})
