import { createServer, type RequestListener } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createTlsServer } from 'node:tls'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mediaRequestPolicy, resolveConfig } from './config'
import { DEFAULT_MEDIA_NETWORK } from './mediaNetworkOptions'
import { TEST_TLS_CERT, TEST_TLS_KEY } from './networkTls.testFixture'
import { PinnedDispatcherPool, safeFetch } from './safeFetch'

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
})
