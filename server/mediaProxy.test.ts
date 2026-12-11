import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from './config'
import { DEFAULT_MEDIA_NETWORK } from './mediaNetworkOptions'
import { MediaRegistry, type MediaDeps } from './mediaProxy'
import { StreamFailureError } from './networkFailure'
import { directNetwork } from './networkPolicy'

const TARGET = 'https://video-weaver.ttvnw.net/live/index.m3u8'
const PLAYLIST = '#EXTM3U\n#EXTINF:4,\nseg.ts\n'
function fixture(body: string | Uint8Array = PLAYLIST, overrides: Partial<MediaDeps> = {}, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = vi.fn(async (url: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    return new Response(body as BodyInit, { headers: { 'content-type': typeof body === 'string' ? 'application/vnd.apple.mpegurl' : 'video/mp2t', ...headers } })
  }) as unknown as typeof fetch
  const registry = new MediaRegistry({ config: resolveConfig({}).proxy, resolve: async () => ['93.184.216.34'], fetchImpl, ...overrides })
  return { registry, calls, fetchImpl, url: registry.register(TARGET) }
}
const request = (url: string, headers: Record<string, string> = {}, method = 'GET') => new Request(url, { method, headers })
const playlist = (count: number, prefix: string, trailing = '') => '#EXTM3U\n'
  + Array.from({ length: count }, (_, index) => `#EXTINF:2,\n${prefix}-${index}.ts\n`).join('') + trailing
const capabilities = (body: string) => body.match(/app:\/\/app\/media\/[0-9a-f-]{36}/g) ?? []

describe('registered media capabilities', () => {
  it('exposes an opaque same-origin URL without upstream query values', () => {
    const { registry } = fixture()
    const url = registry.register('https://video-weaver.ttvnw.net/x.mp4?signature=fixture')
    expect(url).toMatch(/^app:\/\/app\/media\/[0-9a-f-]{36}$/)
    expect(url).not.toContain('signature')
    expect(registry.register('https://video-weaver.ttvnw.net/x.mp4?signature=fixture')).toBe(url)
  })
  it('never fetches an arbitrary renderer-supplied URL', async () => {
    const f = fixture()
    for (const path of ['unregistered', 'unregistered?url=http://127.0.0.1/secret']) {
      expect((await f.registry.handle(request('app://app/media/' + path))).status).toBeGreaterThanOrEqual(400)
    }
    expect(f.calls).toHaveLength(0)
  })
  it('refuses foreign origins and query overrides even with a valid ID', async () => {
    const f = fixture()
    expect((await f.registry.handle(request(f.url.replace('app://app', 'app://foreign')))).status).toBe(403)
    expect((await f.registry.handle(request(f.url + '?url=https://example.com'))).status).toBe(403)
  })
  it('rejects non-http and credential-bearing registrations', () => {
    const f = fixture()
    for (const url of ['file:///secret', 'javascript:alert(1)', 'https://user:pass@example.com']) expect(() => f.registry.register(url)).toThrow()
  })
  it('expires capabilities and clears all resources on shutdown', async () => {
    let now = 0
    const f = fixture(PLAYLIST, { now: () => now })
    now = 600_001
    expect((await f.registry.handle(request(f.url))).status).toBe(404)
    const next = f.registry.register(TARGET)
    f.registry.clear()
    expect((await f.registry.handle(request(next))).status).toBe(404)
  })
  it('bounds the registry while keeping current capability mappings consistent', async () => {
    const f = fixture()
    for (let i=0;i<8192;i++) f.registry.register('https://video-weaver.ttvnw.net/' + i + '.ts')
    expect((await f.registry.handle(request(f.url))).status).toBe(404)
  })
  it('refuses writes', async () => {
    const f = fixture()
    expect((await f.registry.handle(request(f.url, {}, 'POST'))).status).toBe(405)
  })
  it('honors the disabled media capability', async () => {
    const f = fixture(PLAYLIST, { config: { ...resolveConfig({}).proxy, enabled: false } })
    expect((await f.registry.handle(request(f.url))).status).toBe(503)
  })
  it('reads an explicitly selected media host outside the API allow list', async () => {
    const f = fixture()
    const url = f.registry.register('https://custom-media.example:8443/a.mp4')
    const response = await f.registry.handle(request(url))
    expect(response.status).toBe(200)
    await response.body?.cancel()
    expect(f.calls).toHaveLength(1)
  })
  it('blocks invalid DNS results before fetch', async () => {
    const f = fixture(PLAYLIST, { resolve: async () => ['not-an-ip'] })
    expect((await f.registry.handle(request(f.url))).status).toBe(403)
    expect(f.calls).toHaveLength(0)
  })
})

describe('media fetch and HLS', () => {
  it('forwards only approved request headers and fixed platform Referer', async () => {
    const f = fixture(new Uint8Array([1,2]))
    const url = f.registry.register('https://test.bilivideo.com/a.mp4')
    const response = await f.registry.handle(request(url, { range: 'bytes=0-1', accept: 'video/*', 'if-none-match': 'old', cookie: 'test-cookie', authorization: 'test-auth', referer: 'https://evil.example' }))
    await response.arrayBuffer()
    expect(f.calls[0]!.init.headers).toMatchObject({ range: 'bytes=0-1', accept: 'video/*', 'if-none-match': 'old', referer: 'https://live.bilibili.com/', 'user-agent': 'StreamSyncer/0.1 (+desktop)' })
    expect(f.calls[0]!.init.headers).not.toHaveProperty('cookie')
    expect(f.calls[0]!.init.headers).not.toHaveProperty('authorization')
  })
  it('passes only allowed response headers', async () => {
    const f = fixture(new Uint8Array([1]), {}, { 'set-cookie': 'test-cookie', 'x-secret': 'discard', 'accept-ranges': 'bytes', etag: 'tag' })
    const response = await f.registry.handle(request(f.url))
    await response.arrayBuffer()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('x-secret')).toBeNull()
    expect(response.headers.get('etag')).toBe('tag')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
  })
  it('rewrites segments, keys, maps and rendition playlists to capabilities', async () => {
    const source = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"\n#EXTINF:4,\nseg.ts\n'
    const f = fixture(source)
    const response = await f.registry.handle(request(f.url))
    const text = await response.text()
    expect(text).not.toContain('https://')
    expect(text.match(/app:\/\/app\/media\//g)).toHaveLength(4)
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(text)))
    expect(response.headers.get('cache-control')).toBe('no-store')
    const segment = text.trim().split('\n').at(-1)!
    await (await f.registry.handle(request(segment))).body?.cancel()
    expect(f.calls.at(-1)!.url).toBe('https://video-weaver.ttvnw.net/live/seg.ts')
  })
  it('removes FFmpeg probe ranges from known playlists before rewriting their complete body', async () => {
    const f = fixture()
    const response = await f.registry.handle(request(f.url, { range: 'bytes=0-' }))
    expect(f.calls[0]!.init.headers).not.toHaveProperty('range')
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('/media/')
    expect(text).not.toContain('\nseg.ts')
  })
  it('retries a ranged opaque playlist without Range and rewrites the full response', async () => {
    const calls: RequestInit[] = []
    const upstream = vi.fn(async (_input, init: RequestInit = {}) => {
      calls.push({ ...init, headers: { ...init.headers } })
      return new Response(PLAYLIST, { status: calls.length === 1 ? 206 : 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
    }) as typeof fetch
    const f = fixture(PLAYLIST, { fetchImpl: upstream })
    const opaque = f.registry.register('https://video-weaver.ttvnw.net/opaque?synthetic-signature=value')
    const response = await f.registry.handle(request(opaque, { range: 'bytes=0-' }))
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers).toHaveProperty('range', 'bytes=0-')
    expect(calls[1]!.headers).not.toHaveProperty('range')
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('/media/')
  })
  it('uses the final redirect URL when registering relative segments', async () => {
    const seen: string[] = []
    const f = fixture(PLAYLIST, { fetchImpl: (async (url) => {
      seen.push(String(url))
      return String(url) === TARGET ? new Response(null, { status: 302, headers: { location: '/redirect/index.m3u8' } }) : new Response(PLAYLIST, { headers: { 'content-type': 'text/plain' } })
    }) as typeof fetch })
    const text = await (await f.registry.handle(request(f.url))).text()
    await (await f.registry.handle(request(text.trim().split('\n').at(-1)!))).body?.cancel()
    expect(seen.at(-1)).toBe('https://video-weaver.ttvnw.net/redirect/seg.ts')
  })
  it('rewrites opaque signed playlists labelled as octet-stream', async () => {
    const f = fixture(PLAYLIST, {}, { 'content-type': 'application/octet-stream' })
    const url = f.registry.register('https://video-weaver.ttvnw.net/v1/CvYE...signed')
    const text = await (await f.registry.handle(request(url))).text()
    await (await f.registry.handle(request(text.trim().split('\n').at(-1)!))).body?.cancel()
    expect(f.calls.at(-1)!.url).toBe('https://video-weaver.ttvnw.net/v1/seg.ts')
  })
  it('refuses unsafe URI schemes found in a playlist', async () => {
    const f = fixture('#EXTM3U\nfile:///secret\n')
    expect((await f.registry.handle(request(f.url))).status).toBe(502)
  })
  it('rejects an automatic redirect crossing into an ungranted local origin', async () => {
    const f = fixture(PLAYLIST, { fetchImpl: (async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/a.ts' } })) as typeof fetch })
    expect((await f.registry.handle(request(f.url))).status).toBe(403)
  })
  it('allows anonymous cross-CDN HLS resources on non-standard ports', async () => {
    const f = fixture('#EXTM3U\n#EXTINF:4,\nhttps://another-cdn.example:8080/seg.ts?signature=fixture\n')
    const playlist = await (await f.registry.handle(request(f.url))).text()
    const child = playlist.trim().split('\n').at(-1)!
    await (await f.registry.handle(request(child))).body?.cancel()
    expect(f.calls.at(-1)!.url).toBe('https://another-cdn.example:8080/seg.ts?signature=fixture')
  })
  it.each(['http://127.0.0.1:8080/private', 'http://192.168.1.2:8000/private', 'http://localhost/private'])('rejects automatically discovered local service %s', async target => {
    const f = fixture(`#EXTM3U\n#EXTINF:4,\n${target}\n`)
    const playlist = await (await f.registry.handle(request(f.url))).text()
    const child = playlist.trim().split('\n').at(-1)!
    const response = await f.registry.handle(request(child))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'media-network-boundary' } })
    expect(f.calls).toHaveLength(1)
  })
  it('accepts a chosen local HLS origin but never grants another port in the same playlist', async () => {
    const f = fixture('#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXTINF:4,\nhttp://127.0.0.1:8000/private\n')
    const top = f.registry.register('http://127.0.0.1:8080/live.m3u8')
    const text = await (await f.registry.handle(request(top))).text()
    const children = text.match(/app:\/\/app\/media\/[a-f0-9-]+/g)!
    expect((await f.registry.handle(request(children[0]!))).status).toBe(200)
    expect((await f.registry.handle(request(children[1]!))).status).toBe(403)
    expect(f.calls).toHaveLength(2)
  })
  it('rejects a same-origin public playlist that rebinds to a local IP for its segment', async () => {
    const resolve = vi.fn().mockResolvedValueOnce(['93.184.216.34']).mockResolvedValueOnce(['127.0.0.1'])
    const f = fixture(PLAYLIST, { resolve })
    const text = await (await f.registry.handle(request(f.url))).text()
    expect((await f.registry.handle(request(text.trim().split('\n').at(-1)!))).status).toBe(403)
    expect(f.calls).toHaveLength(1)
  })
  it.each(['Cookie', 'Authorization', 'X-API-Key'])('does not carry %s to an HLS CDN origin', async name => {
    const f = fixture('#EXTM3U\nhttps://another-cdn.example/seg.ts\n')
    const response = await f.registry.handle(request(f.registry.register(TARGET, { [name]: 'PRIVATE_CREDENTIAL' })))
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('PRIVATE_CREDENTIAL')
    expect(f.calls).toHaveLength(1)
  })
  it('preserves mislabelled binary bytes without text transcoding', async () => {
    const bytes = new Uint8Array([255,0,128,99])
    const f = fixture(bytes, {}, { 'content-type': 'application/vnd.apple.mpegurl' })
    expect(new Uint8Array(await (await f.registry.handle(request(f.url))).arrayBuffer())).toEqual(bytes)
  })
  it('streams large mislabeled binary data instead of applying the playlist body limit', async () => {
    const bytes = new Uint8Array(4_194_305).fill(255)
    const f = fixture(bytes, {}, { 'content-type': 'application/vnd.apple.mpegurl' })
    const response = await f.registry.handle(request(f.url))
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true)
  })
  it('rewrites a playlist disguised as binary MP4 before FFmpeg can discover unguarded resources', async () => {
    const f = fixture('#EXTM3U\n#EXTINF:4,\nhttp://127.0.0.1:8080/private\n', {}, { 'content-type': 'video/mp4' })
    const top = f.registry.register('https://custom.example/video.mp4')
    const text = await (await f.registry.handle(request(top))).text()
    expect(text).not.toContain('http://127.0.0.1')
    const response = await f.registry.handle(request(text.trim().split('\n').at(-1)!))
    expect(response.status).toBe(403)
    expect(f.calls).toHaveLength(1)
  })
  it('retries a disguised ranged MP4 playlist in full before rewriting its resources', async () => {
    const calls: RequestInit[] = []
    const f = fixture(PLAYLIST, { fetchImpl: (async (_url, init = {}) => {
      calls.push(init)
      return new Response(PLAYLIST, { status: calls.length === 1 ? 206 : 200, headers: { 'content-type': 'video/mp4' } })
    }) as typeof fetch })
    const text = await (await f.registry.handle(request(f.registry.register('https://custom.example/video.mp4'), { range: 'bytes=0-1023' }))).text()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.headers).not.toHaveProperty('range')
    expect(text).toContain('app://app/media/')
    expect(text).not.toContain('\nseg.ts')
  })
  it('streams media without whole-body text buffering', async () => {
    const bytes = new Uint8Array(4_194_305)
    const f = fixture(bytes)
    f.url = f.registry.register('https://video-weaver.ttvnw.net/clip.ts')
    expect((await (await f.registry.handle(request(f.url))).arrayBuffer()).byteLength).toBe(bytes.length)
  })
  it('caps playlists even when content-length is absent or false', async () => {
    const f = fixture('#EXTM3U\n' + 'a'.repeat(4_194_304), {}, { 'content-length': '1' })
    expect((await f.registry.handle(request(f.url))).status).toBe(413)
  })
  it('leaves upstream errors unrewritten', async () => {
    const f = fixture(PLAYLIST, { fetchImpl: (async () => new Response('gone', { status: 404 })) as typeof fetch })
    const response = await f.registry.handle(request(f.url))
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('gone')
  })
  it('preserves byte ranges and status', async () => {
    const f = fixture(PLAYLIST, { fetchImpl: (async () => new Response('abc', { status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 10-12/100', 'content-length': '3' } })) as typeof fetch })
    const response = await f.registry.handle(request(f.url, { range: 'bytes=10-12' }))
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 10-12/100')
    expect(await response.text()).toBe('abc')
  })
  it('answers HEAD with no body and no rewrite', async () => {
    const f = fixture(PLAYLIST)
    const response = await f.registry.handle(request(f.url, {}, 'HEAD'))
    expect(await response.text()).toBe('')
    expect(f.calls[0]!.init.method).toBe('HEAD')
  })
  it('handles 304 responses without inventing a body', async () => {
    const f = fixture(PLAYLIST, { fetchImpl: (async () => new Response(null, { status: 304 })) as typeof fetch })
    expect((await f.registry.handle(request(f.url))).status).toBe(304)
  })
  it('aborts a timed out upstream and reports a stable error', async () => {
    const f = fixture(PLAYLIST, { config: { ...resolveConfig({}).proxy, requestTimeoutMs: 5 }, fetchImpl: ((_, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('private upstream details'))))) as typeof fetch })
    const response = await f.registry.handle(request(f.url))
    expect(response.status).toBe(504)
    expect(await response.text()).not.toContain('private upstream')
  })
  it('sanitizes transport failures', async () => {
    const f = fixture(PLAYLIST, { fetchImpl: (async () => { throw new Error('private-url-signature') }) as typeof fetch })
    const response = await f.registry.handle(request(f.url))
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain('signature')
  })
  it('aborts upstream when the renderer cancels the response stream', async () => {
    let signal: AbortSignal | null | undefined
    let cancelled = false
    const f = fixture(PLAYLIST, { fetchImpl: (async (_url, init) => {
      signal = init?.signal
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])) }, cancel() { cancelled = true } }), { headers: { 'content-type': 'video/mp4' } })
    }) as typeof fetch })
    const response = await f.registry.handle(request(f.registry.register('https://video-weaver.ttvnw.net/clip.mp4')))
    await response.body!.cancel()
    expect(signal!.aborted).toBe(true)
    expect(cancelled).toBe(true)
  })

  it('retries idempotent GET and HEAD on transient socket reset using a fresh non-pooled connection', async () => {
    for (const method of ['GET', 'HEAD'] as const) {
      const dispatchers: unknown[] = []
      const upstream = vi.fn(async (_url, init: RequestInit = {}) => {
        dispatchers.push((init as RequestInit & { dispatcher?: unknown }).dispatcher)
        if (dispatchers.length === 1) {
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
          })
        }
        return new Response(method === 'HEAD' ? null : 'clean-segment', {
          status: 200,
          headers: { 'content-type': 'video/mp2t' },
        })
      }) as typeof fetch
      const f = fixture(PLAYLIST, { fetchImpl: upstream })
      const response = await f.registry.handle(request(f.registry.register('https://video-weaver.ttvnw.net/seg.ts'), {}, method))
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(method === 'HEAD' ? '' : 'clean-segment')
      expect(dispatchers).toHaveLength(2)
      // Retry must bypass the pooled dispatcher so a stale keep-alive socket is not reused.
      expect(dispatchers[1]).not.toBe(dispatchers[0])
      await f.registry.dispose()
    }
  })

  it('retries transient 5xx responses on a fresh connection, cancels discarded bodies, and caps retries at two', async () => {
    const cancelled: number[] = []
    const dispatchers: unknown[] = []
    let calls = 0
    const upstream = vi.fn(async (_url, init: RequestInit = {}) => {
      const n = ++calls
      dispatchers.push((init as RequestInit & { dispatcher?: unknown }).dispatcher)
      if (n <= 2) {
        return new Response(new ReadableStream({ cancel() { cancelled.push(n) } }), { status: n === 1 ? 502 : 503 })
      }
      return new Response('recovered', { status: 200, headers: { 'content-type': 'video/mp2t' } })
    }) as typeof fetch
    const f = fixture(PLAYLIST, { fetchImpl: upstream })
    const response = await f.registry.handle(request(f.registry.register('https://video-weaver.ttvnw.net/seg.ts')))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('recovered')
    expect(calls).toBe(3)
    expect(cancelled).toEqual([1, 2])
    expect(dispatchers[1]).not.toBe(dispatchers[0])
    expect(dispatchers[2]).not.toBe(dispatchers[0])
    await f.registry.dispose()

    let failedCalls = 0
    const always504 = fixture(PLAYLIST, {
      fetchImpl: (async () => { failedCalls++; return new Response('gateway timeout', { status: 504 }) }) as typeof fetch,
    })
    const failed = await always504.registry.handle(request(always504.registry.register('https://video-weaver.ttvnw.net/stuck.ts')))
    expect(failed.status).toBe(504)
    expect(failedCalls).toBe(3)
    await always504.registry.dispose()
  })

  it('retries proxy-wrapped socket resets while refusing retries on 4xx, TLS, policy errors and client abort', async () => {
    let proxyCalls = 0
    const proxyReset = fixture(PLAYLIST, {
      fetchImpl: (async () => {
        if (++proxyCalls === 1) {
          throw new StreamFailureError({
            stage: 'proxy',
            code: 'proxy-failed',
            message: '代理不可达或拒绝连接',
            detail: { name: 'TypeError', cause: { code: 'ECONNRESET', message: 'connection reset' } },
          })
        }
        return new Response('ok-after-proxy-reset', { headers: { 'content-type': 'video/mp2t' } })
      }) as typeof fetch,
    })
    const recovered = await proxyReset.registry.handle(request(proxyReset.registry.register('https://video-weaver.ttvnw.net/p.ts')))
    expect(recovered.status).toBe(200)
    expect(await recovered.text()).toBe('ok-after-proxy-reset')
    expect(proxyCalls).toBe(2)
    await proxyReset.registry.dispose()

    for (const status of [403, 404, 429]) {
      let count = 0
      const f = fixture(PLAYLIST, { fetchImpl: (async () => { count++; return new Response('nope', { status }) }) as typeof fetch })
      expect((await f.registry.handle(request(f.url))).status).toBe(status)
      expect(count).toBe(1)
      await f.registry.dispose()
    }

    let tlsCount = 0
    const tlsFail = fixture(PLAYLIST, {
      fetchImpl: (async () => { tlsCount++; throw Object.assign(new Error('cert expired'), { code: 'CERT_HAS_EXPIRED' }) }) as typeof fetch,
    })
    expect((await tlsFail.registry.handle(request(tlsFail.url))).status).toBe(502)
    expect(tlsCount).toBe(1)
    await tlsFail.registry.dispose()

    let storageCalls = 0
    const storageFail = fixture(PLAYLIST, {
      fetchImpl: (async () => {
        storageCalls++
        throw new StreamFailureError({
          stage: 'proxy', code: 'network-storage-untrusted',
          message: '网络配置文件权限或所有者校验失败，已阻止使用不安全配置',
        })
      }) as typeof fetch,
    })
    expect((await storageFail.registry.handle(request(storageFail.url))).status).toBe(502)
    expect(storageCalls).toBe(1)
    await storageFail.registry.dispose()

    let abortCalls = 0
    const controller = new AbortController()
    const aborting = fixture(PLAYLIST, {
      fetchImpl: (async () => {
        abortCalls++
        queueMicrotask(() => controller.abort())
        return new Response('busy', { status: 503 })
      }) as typeof fetch,
    })
    const abortedResponse = await aborting.registry.handle(new Request(aborting.url, { signal: controller.signal }))
    expect(abortedResponse.status).toBe(504)
    expect(abortCalls).toBe(1)
    await aborting.registry.dispose()
  })

  it.each([
    { name: 'cause', cause: new StreamFailureError({ stage: 'proxy', code: 'network-storage-untrusted', message: 'Storage refused' }) },
    { name: 'AggregateError.errors', cause: new AggregateError([{ code: 'network-storage-untrusted' }]) },
    { name: 'failure.code', cause: { failure: { code: 'network-storage-untrusted' } } },
    { name: 'failure.detail', cause: { failure: { detail: { cause: { code: 'network-storage-untrusted' } } } } },
  ])('does not retry an ECONNRESET wrapper with a storage refusal in $name', async ({ cause }) => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error('upstream failed'), { code: 'ECONNRESET', cause })
    })
    const f = fixture(PLAYLIST, { fetchImpl })
    try {
      expect((await f.registry.handle(request(f.url))).status).toBe(502)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      await f.registry.dispose()
    }
  })

  it('preserves data: and skd: key URIs in MediaRegistry without failing with 502', async () => {
    const source = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAAAAAAAAAAAAAAAAAAAA=="',
      '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key"',
      '#EXTINF:4,',
      'seg.ts',
    ].join('\n')
    const f = fixture(source)
    const response = await f.registry.handle(request(f.url))
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('URI="data:text/plain;base64,AAAAAAAAAAAAAAAAAAAAAA=="')
    expect(text).toContain('URI="skd://fairplay-key"')
    expect(text.match(/app:\/\/app\/media\//g)).toHaveLength(1)
    await f.registry.dispose()
  })

  it('handles a single oversized playlist exceeding maxResources without crashing halfway', async () => {
    const segments = Array.from({ length: 10 }, (_, index) => `#EXTINF:2,\nseg-${index}.ts`).join('\n')
    const f = fixture(`#EXTM3U\n${segments}\n`, { maxResources: 4 })
    const response = await f.registry.handle(request(f.url))
    expect(response.status).toBe(200)
    const text = await response.text()
    const caps = text.match(/app:\/\/app\/media\/[0-9a-f-]{36}/g) ?? []
    expect(caps).toHaveLength(10)
    await f.registry.dispose()
  })

  it('scans capacity once for a long HLS rewrite with thousands of protected resources', async () => {
    const controller = new AbortController()
    const network = { ...directNetwork, signal: controller.signal }
    const count = 8_200
    const otherUrl = new URL('other.m3u8', TARGET).href
    const protectedPlaylist = playlist(count, 'protected')
    let body = playlist(count, 'old')
    const f = fixture(PLAYLIST, {
      fetchImpl: async url => new Response(String(url) === TARGET ? body : String(url) === otherUrl ? protectedPlaylist : 'segment'),
    })
    const root = f.registry.register(TARGET, undefined, network)
    const other = f.registry.register(otherUrl, undefined, network)
    try {
      const [protectedSegment] = capabilities(await (await f.registry.handle(request(other))).text())
      const previous = capabilities(await (await f.registry.handle(request(root))).text())
      expect(previous).toHaveLength(count)
      const scan = vi.spyOn(f.registry as unknown as { evictForCapacity: (size: number) => void }, 'evictForCapacity')
      body = playlist(count, 'new', '#EXTINF:2,\nold-0.ts\n')
      const response = await f.registry.handle(request(root))
      expect(response.status).toBe(200)
      const next = capabilities(await response.text())
      expect(next).toHaveLength(count + 1)
      expect(next.at(-1)).toBe(previous[0])
      expect(scan).toHaveBeenCalledOnce()
      for (const id of [protectedSegment!, next[0]!, next.at(-1)!]) {
        expect(await (await f.registry.handle(request(id))).text()).toBe('segment')
      }
      expect((await f.registry.handle(request(previous[1]!))).status).toBe(404)
    } finally {
      await f.registry.dispose()
    }
  })

  it('rejects a playlist over the URI limit and keeps its previous capabilities usable', async () => {
    let body = PLAYLIST
    const f = fixture(PLAYLIST, {
      maxResources: 4,
      fetchImpl: async url => new Response(String(url) === TARGET ? body : 'segment'),
    })
    try {
      const [previous] = capabilities(await (await f.registry.handle(request(f.url))).text())
      body = playlist(16_384, 'fragment', 'fragment-0.ts\n')
      const rejected = await f.registry.handle(request(f.url))
      expect(rejected.status).toBe(413)
      expect(await (await f.registry.handle(request(previous!))).text()).toBe('segment')
      body = PLAYLIST
      expect(capabilities(await (await f.registry.handle(request(f.url))).text())).toEqual([previous])
    } finally {
      await f.registry.dispose()
    }
  })

  it('bounds retained resources across active playlists and retries after capacity is released', async () => {
    const controller = new AbortController()
    const network = { ...directNetwork, signal: controller.signal }
    const otherNetwork = { ...directNetwork, signal: new AbortController().signal }
    const large = playlist(16_000, 'fragment')
    const small = playlist(1_600, 'fragment')
    const f = fixture(PLAYLIST, {
      fetchImpl: async url => new Response(String(url).endsWith('/other.m3u8') ? small : String(url).endsWith('.m3u8') ? large : 'segment'),
    })
    const active = Array.from({ length: 4 }, (_, index) =>
      f.registry.register(`https://video-weaver.ttvnw.net/live-${index}/index.m3u8`, undefined, network))
    const other = f.registry.register('https://video-weaver.ttvnw.net/other.m3u8', undefined, otherNetwork)
    try {
      const previous = []
      for (const url of active) {
        const response = await f.registry.handle(request(url))
        expect(response.status).toBe(200)
        previous.push(capabilities(await response.text()).at(-1)!)
      }
      const rejected = await f.registry.handle(request(other))
      expect(rejected.status).toBe(503)
      expect(await rejected.json()).toMatchObject({ error: { code: 'media-capacity' } })
      for (const id of previous) expect(await (await f.registry.handle(request(id))).text()).toBe('segment')
      controller.abort()
      const response = await f.registry.handle(request(other))
      expect(response.status).toBe(200)
      expect(capabilities(await response.text())).toHaveLength(1_600)
    } finally {
      await f.registry.dispose()
    }
  })

  it('immediately cancels upstream reader on downstream disconnect even without an active pull', async () => {
    let upstreamCancelled = false
    const f = fixture(PLAYLIST, {
      fetchImpl: (async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) },
        cancel() { upstreamCancelled = true },
      }), { headers: { 'content-type': 'video/mp4' } })) as typeof fetch,
    })
    const controller = new AbortController()
    const url = f.registry.register('https://video-weaver.ttvnw.net/live.mp4')
    const response = await f.registry.handle(new Request(url, { signal: controller.signal }))
    expect(response.status).toBe(200)
    // Abort downstream before ever reading/pulling the response body.
    controller.abort()
    await vi.waitFor(() => expect(upstreamCancelled).toBe(true))
    await f.registry.dispose()
  })

  it('requests compressed playlists and prefetches live HLS segments in gateway mode without duplicate fetches', async () => {
    const upstreamUrls: string[] = []
    const acceptEncodings = new Map<string, string | null>()
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      upstreamUrls.push(url)
      acceptEncodings.set(url, new Headers(init.headers).get('accept-encoding'))
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      return new Response(`bytes:${url.slice(url.lastIndexOf('/') + 1)}`, {
        headers: { 'content-type': 'video/mp2t' },
      })
    }) as unknown as typeof fetch
    const f = fixture(PLAYLIST, { fetchImpl: upstream, publicOrigin: 'http://127.0.0.1:4321' })
    const playlistRes = await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))
    const text = await playlistRes.text()
    expect(acceptEncodings.get(TARGET)).toContain('gzip')
    const segments = text.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
    expect(segments).toHaveLength(2)
    for (const segUrl of segments) {
      const res = await f.registry.handle(request(segUrl.replace('http://127.0.0.1:4321', 'app://app')))
      expect(res.status).toBe(200)
      expect(await res.text()).toMatch(/^bytes:seg[12]\.ts$/)
    }
    // Each segment was prefetched once and consumed from memory without triggering a second upstream fetch.
    expect(upstreamUrls.filter(url => url.endsWith('seg1.ts'))).toHaveLength(1)
    expect(upstreamUrls.filter(url => url.endsWith('seg2.ts'))).toHaveLength(1)
    expect(acceptEncodings.get('https://video-weaver.ttvnw.net/live/seg1.ts')).toBe('identity')
    await f.registry.dispose()
  })

  it('caps global in-flight live segment prefetches and aborts an in-flight prefetch when its consumer disconnects', async () => {
    const inflightSignals = new Map<string, AbortSignal>()
    const pendingSegments: Array<() => void> = []
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('a.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\na1.ts\n#EXTINF:2,\na2.ts\n#EXTINF:2,\na3.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('b.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nb1.ts\n#EXTINF:2,\nb2.ts\n#EXTINF:2,\nb3.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (init.signal) inflightSignals.set(url, init.signal)
      return await new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        init.signal?.addEventListener('abort', onAbort, { once: true })
        pendingSegments.push(() => {
          init.signal?.removeEventListener('abort', onAbort)
          resolve(new Response(`bytes:${url}`, { headers: { 'content-type': 'video/mp2t' } }))
        })
      })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, { fetchImpl: upstream, publicOrigin: 'http://127.0.0.1:4321' })
    try {
      const urlA = f.registry.register('https://video-weaver.ttvnw.net/live/a.m3u8')
      const urlB = f.registry.register('https://video-weaver.ttvnw.net/live/b.m3u8')
      const resA = await f.registry.handle(request(urlA.replace('http://127.0.0.1:4321', 'app://app')))
      const textA = await resA.text()
      const resB = await f.registry.handle(request(urlB.replace('http://127.0.0.1:4321', 'app://app')))
      await resB.text()

      // Two playlists × 3 segments = 6 candidates, but global PREFETCH_MAX_INFLIGHT caps concurrency at 4.
      await vi.waitFor(() => expect(inflightSignals.size).toBe(4))
      expect(inflightSignals.size).toBe(4)

      // Consumer requests a1.ts (currently in-flight prefetch) and aborts immediately -> upstream prefetch signal aborts!
      const segA1 = textA.split('\n').find(line => line.startsWith('http://127.0.0.1:4321/media/'))!
      const consumerAbort = new AbortController()
      const segReq = f.registry.handle(new Request(segA1.replace('http://127.0.0.1:4321', 'app://app'), { signal: consumerAbort.signal }))
      await Promise.resolve()
      consumerAbort.abort()
      await segReq
      expect(inflightSignals.get('https://video-weaver.ttvnw.net/live/a1.ts')?.aborted).toBe(true)
    } finally {
      while (pendingSegments.length) pendingSegments.pop()!()
      await f.registry.dispose()
    }
  })

  it('enforces the combined 64 MiB memory budget across completed and in-flight prefetches', async () => {
    const chunk16MiB = new Uint8Array(16 * 1_048_576)
    const chunk8MiB = new Uint8Array(8 * 1_048_576)
    let holdFourth!: () => void
    const fourthReady = new Promise<void>(resolve => { holdFourth = resolve })
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith('p1.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nc1.ts\n#EXTINF:2,\nc2.ts\n#EXTINF:2,\nc3.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('p2.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\ni1.ts\n#EXTINF:2,\ni2.ts\n#EXTINF:2,\ni3.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.includes('/c')) {
        return new Response(chunk16MiB, { headers: { 'content-type': 'video/mp2t' } })
      }
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(chunk8MiB)
          controller.enqueue(chunk8MiB)
          await fourthReady
          controller.close()
        },
      }), { headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, { fetchImpl: upstream, publicOrigin: 'http://127.0.0.1:4321' })
    try {
      const p1 = f.registry.register('https://video-weaver.ttvnw.net/live/p1.m3u8')
      const p2 = f.registry.register('https://video-weaver.ttvnw.net/live/p2.m3u8')
      await (await f.registry.handle(request(p1.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const state = f.registry as unknown as { prefetchedBytes: number; prefetchedInflightBytes: number }
      await vi.waitFor(() => expect(state.prefetchedBytes).toBe(48 * 1_048_576))

      // Trigger 3 more 16 MiB streaming prefetches while 48 MiB is already cached:
      // combined cached + in-flight bytes must stay bounded at <= 64 MiB.
      await (await f.registry.handle(request(p2.replace('http://127.0.0.1:4321', 'app://app')))).text()
      await vi.waitFor(() => expect(state.prefetchedInflightBytes).toBeGreaterThan(0))
      expect(state.prefetchedBytes + state.prefetchedInflightBytes).toBeLessThanOrEqual(64 * 1_048_576)
      holdFourth()
      await vi.waitFor(() => expect(state.prefetchedInflightBytes).toBe(0))
      expect(state.prefetchedBytes).toBeLessThanOrEqual(64 * 1_048_576)
    } finally {
      holdFourth()
      await f.registry.dispose()
    }
  })

  it('deduplicates concurrent GETs joining an in-flight prefetch and cleans up single-use cache state after delivery', async () => {
    let releaseSeg!: () => void
    const segGate = new Promise<void>(resolve => { releaseSeg = resolve })
    const segFetches: string[] = []
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nshared.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      segFetches.push(url)
      await segGate
      return new Response('shared-segment-bytes', { headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, { fetchImpl: upstream, publicOrigin: 'http://127.0.0.1:4321' })
    try {
      const pl = await (await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const segCap = pl.split('\n').find(line => line.startsWith('http://127.0.0.1:4321/media/'))!
      const appUrl = segCap.replace('http://127.0.0.1:4321', 'app://app')
      await vi.waitFor(() => expect(segFetches).toHaveLength(1))

      // Two concurrent GETs arrive while the prefetch is still in-flight.
      const req1 = f.registry.handle(request(appUrl))
      const req2 = f.registry.handle(request(appUrl))
      await Promise.resolve()
      expect(segFetches).toHaveLength(1)

      releaseSeg()
      const [res1, res2] = await Promise.all([req1, req2])
      expect(res1.status).toBe(200)
      expect(res2.status).toBe(200)
      expect(await res1.text()).toBe('shared-segment-bytes')
      expect(await res2.text()).toBe('shared-segment-bytes')
      // Only a single upstream fetch ever happened!
      expect(segFetches).toHaveLength(1)
      // Once delivered to concurrent waiters, the entry must not remain pinned in RAM.
      const state = f.registry as unknown as { prefetched: Map<string, unknown>; prefetchedBytes: number; prefetchedInflight: number }
      expect(state.prefetched.size).toBe(0)
      expect(state.prefetchedBytes).toBe(0)
      expect(state.prefetchedInflight).toBe(0)
    } finally {
      releaseSeg()
      await f.registry.dispose()
    }
  })

  it('keeps an in-flight shared prefetch alive when only one of two concurrent GETs aborts, and aborts once all waiters cancel', async () => {
    const signals: AbortSignal[] = []
    const pending: Array<() => void> = []
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\ns1.ts\n#EXTINF:2,\ns2.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (init.signal) signals.push(init.signal)
      return await new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        init.signal?.addEventListener('abort', onAbort, { once: true })
        pending.push(() => {
          init.signal?.removeEventListener('abort', onAbort)
          resolve(new Response(`ok:${url}`, { headers: { 'content-type': 'video/mp2t' } }))
        })
      })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, { fetchImpl: upstream, publicOrigin: 'http://127.0.0.1:4321' })
    try {
      const pl = await (await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const caps = pl.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      await vi.waitFor(() => expect(signals).toHaveLength(2))

      // s1.ts: two concurrent GETs; abort first -> prefetch stays alive -> second succeeds without duplicate fetch.
      const s1Url = caps[0]!.replace('http://127.0.0.1:4321', 'app://app')
      const abort1 = new AbortController()
      const get1 = f.registry.handle(new Request(s1Url, { signal: abort1.signal }))
      const get2 = f.registry.handle(request(s1Url))
      await Promise.resolve()
      abort1.abort()
      const r1 = await get1
      expect(r1.status).toBe(504)
      expect(signals[0]!.aborted).toBe(false)
      pending[0]!()
      const r2 = await get2
      expect(r2.status).toBe(200)
      expect(await r2.text()).toContain('s1.ts')
      expect(signals).toHaveLength(2)

      // s2.ts: two concurrent GETs; both abort -> upstream prefetch signal aborts and map cleans up.
      const s2Url = caps[1]!.replace('http://127.0.0.1:4321', 'app://app')
      const abortA = new AbortController()
      const abortB = new AbortController()
      const gA = f.registry.handle(new Request(s2Url, { signal: abortA.signal }))
      const gB = f.registry.handle(new Request(s2Url, { signal: abortB.signal }))
      await Promise.resolve()
      abortA.abort()
      await gA
      expect(signals[1]!.aborted).toBe(false)
      abortB.abort()
      await gB
      expect(signals[1]!.aborted).toBe(true)
      const state = f.registry as unknown as { prefetched: Map<string, unknown>; prefetchedBytes: number; prefetchedInflight: number }
      await vi.waitFor(() => expect(state.prefetchedInflight).toBe(0))
      expect(state.prefetched.size).toBe(0)
      expect(state.prefetchedBytes).toBe(0)
    } finally {
      while (pending.length) pending.pop()!()
      await f.registry.dispose()
    }
  })

  it('preserves the full consumer timeout budget for fallback fetches after a slow failing prefetch', async () => {
    let segAttempts = 0
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nslow.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      const attempt = ++segAttempts
      // Attempt 1 (prefetch): waits 70ms (almost the entire 90ms budget) then returns 500 -> prefetch returns null.
      // Attempt 2 (consumer fallback): waits 55ms -> total wall time ~125ms > 90ms, must still succeed!
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
        const timer = setTimeout(() => { init.signal?.removeEventListener('abort', onAbort); resolve() }, attempt === 1 ? 70 : 55)
        init.signal?.addEventListener('abort', onAbort, { once: true })
      })
      if (attempt === 1) return new Response('prefetch failed', { status: 500 })
      return new Response('fallback-ok', { status: 200, headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, {
      config: { ...resolveConfig({}).proxy, requestTimeoutMs: 90 },
      fetchImpl: upstream,
      publicOrigin: 'http://127.0.0.1:4321',
    })
    try {
      const pl = await (await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const segCap = pl.split('\n').find(line => line.startsWith('http://127.0.0.1:4321/media/'))!
      await vi.waitFor(() => expect(segAttempts).toBe(1))
      const res = await f.registry.handle(request(segCap.replace('http://127.0.0.1:4321', 'app://app')))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('fallback-ok')
      expect(segAttempts).toBe(2)
    } finally {
      await f.registry.dispose()
    }
  })

  it('accounts shared prefetched delivery buffers inside the 64 MiB budget until the last consumer finishes or cancels', async () => {
    const segSize = 16 * 1_048_576
    const sharedBytes = new Uint8Array(segSize)
    sharedBytes.fill(0x5a)
    let releaseSeg!: () => void
    const segGate = new Promise<void>(resolve => { releaseSeg = resolve })
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nlarge.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      await segGate
      return new Response(sharedBytes, { headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, { fetchImpl: upstream, publicOrigin: 'http://127.0.0.1:4321' })
    const state = f.registry as unknown as {
      prefetchedBytes: number
      prefetchedInflightBytes: number
      prefetchedDeliveryBytes: number
    }
    try {
      const pl = await (await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const segCap = pl.split('\n').find(line => line.startsWith('http://127.0.0.1:4321/media/'))!
      const appUrl = segCap.replace('http://127.0.0.1:4321', 'app://app')

      // Two concurrent GETs join the in-flight 16 MiB prefetch.
      const p1 = f.registry.handle(request(appUrl))
      const p2 = f.registry.handle(request(appUrl))
      await Promise.resolve()
      releaseSeg()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      // Shared buffer must be counted ONCE in prefetchedDeliveryBytes (16 MiB, not duplicated to 32 MiB and not 0).
      expect(state.prefetchedBytes).toBe(0)
      expect(state.prefetchedDeliveryBytes).toBe(segSize)

      // Draining only consumer 1 keeps the shared 16 MiB accounted while consumer 2 is still reading.
      const reader1 = r1.body!.getReader()
      let total1 = 0
      let chunks1 = 0
      while (chunks1 < 255) {
        const chunk = await reader1.read()
        expect(chunk.done).toBe(false)
        total1 += chunk.value!.byteLength
        chunks1++
      }
      // After reading 255 of 256 chunks, budget must STILL hold the full 16 MiB (no premature release).
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      const finalChunk = await reader1.read()
      expect(finalChunk.done).toBe(false)
      total1 += finalChunk.value!.byteLength
      expect(total1).toBe(segSize)
      // Still accounted until EOF pull or cancel!
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      const eof1 = await reader1.read()
      expect(eof1.done).toBe(true)
      // Consumer 2 still holds a reference.
      expect(state.prefetchedDeliveryBytes).toBe(segSize)

      // Cancelling consumer 2 releases the last reference and drops prefetchedDeliveryBytes back to 0.
      const reader2 = r2.body!.getReader()
      const firstChunk = await reader2.read()
      expect(firstChunk.done).toBe(false)
      expect(firstChunk.value!.byteLength).toBeGreaterThan(0)
      await reader2.cancel()
      expect(state.prefetchedDeliveryBytes).toBe(0)
      expect(state.prefetchedInflightBytes).toBe(0)
    } finally {
      releaseSeg()
      await f.registry.dispose()
    }
  })

  it('prevents premature abort-bypass on the final shared chunk, withholds onBytes on aborted pre-read hits, and enforces the 64 MiB budget on shared error bodies', async () => {
    const segSize = 16 * 1_048_576
    const segPayload = new Uint8Array(segSize)
    segPayload.fill(0x33)
    const errBody64KiB = new Uint8Array(64 * 1024).fill(0x45)
    let holdErrPrefetch!: () => void
    const errPrefetchGate = new Promise<void>(resolve => { holdErrPrefetch = resolve })
    let errAttempts = 0
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith('main.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\ns1.ts\n#EXTINF:2,\ns2.ts\n#EXTINF:2,\ns3.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('extra.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\ns4.ts\n#EXTINF:2,\ne1.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('e1.ts')) {
        const attempt = ++errAttempts
        if (attempt === 1) {
          await errPrefetchGate
          return new Response('prefetch fail', { status: 500 })
        }
        return new Response(errBody64KiB, { status: 403, headers: { 'content-type': 'text/plain' } })
      }
      return new Response(segPayload, { status: 200, headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const deliveredBytes: number[] = []
    const f = fixture(PLAYLIST, {
      fetchImpl: upstream,
      publicOrigin: 'http://127.0.0.1:4321',
      onBytes: bytes => deliveredBytes.push(bytes),
    })
    const state = f.registry as unknown as {
      prefetchedBytes: number
      prefetchedInflightBytes: number
      prefetchedDeliveryBytes: number
    }
    const openReaders: ReadableStreamDefaultReader<Uint8Array>[] = []
    try {
      const mainUrl = f.registry.register('https://video-weaver.ttvnw.net/live/main.m3u8')
      const pl1 = await (await f.registry.handle(request(mainUrl.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const caps1 = pl1.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      await vi.waitFor(() => expect(state.prefetchedBytes).toBe(48 * 1_048_576))

      // 1. Aborting immediately after consumePrefetch (before reading chunk 0) must NOT fire onBytes.
      const preReadAbort = new AbortController()
      const abortedRes = await f.registry.handle(new Request(caps1[0]!.replace('http://127.0.0.1:4321', 'app://app'), { signal: preReadAbort.signal }))
      expect(deliveredBytes).toHaveLength(0)
      preReadAbort.abort()
      await expect(abortedRes.body!.getReader().read()).rejects.toThrow()
      expect(deliveredBytes).toHaveLength(0)
      expect(state.prefetchedDeliveryBytes).toBe(0)

      // 2. Reading 255 of 256 chunks keeps delivery bytes accounted and rejects chunk 256 on abort.
      const midAbort = new AbortController()
      const midRes = await f.registry.handle(new Request(caps1[1]!.replace('http://127.0.0.1:4321', 'app://app'), { signal: midAbort.signal }))
      const midReader = midRes.body!.getReader()
      for (let i = 0; i < 255; i++) {
        const next = await midReader.read()
        expect(next.done).toBe(false)
      }
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      midAbort.abort()
      await expect(midReader.read()).rejects.toThrow()
      expect(state.prefetchedDeliveryBytes).toBe(0)

      // 3. Pin 64 MiB (4 × 16 MiB) in active shared deliveries + cache, then trigger a shared fallback
      //    403 with a 64 KiB body: total prefetch memory must NEVER exceed 64 MiB (error body bypasses).
      const r3 = await f.registry.handle(request(caps1[2]!.replace('http://127.0.0.1:4321', 'app://app')))
      openReaders.push(r3.body!.getReader())
      await openReaders.at(-1)!.read()
      const extraUrl = f.registry.register('https://video-weaver.ttvnw.net/live/extra.m3u8')
      const pl2 = await (await f.registry.handle(request(extraUrl.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const caps2 = pl2.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      await vi.waitFor(() => expect(errAttempts).toBe(1))
      // Pin 3 more 16 MiB shared deliveries so prefetchedDeliveryBytes reaches 64 MiB.
      // (Re-fetch main/s1, s2 via direct streaming won't pin delivery, so pin via 3 distinct prefetched roots.)
      const extraRoots = ['x1.m3u8', 'x2.m3u8'].map(name => f.registry.register(`https://video-weaver.ttvnw.net/live/${name}`))
      const extraUpstream = vi.mocked(upstream)
      const baseImpl = extraUpstream.getMockImplementation()!
      extraUpstream.mockImplementation(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('x1.m3u8')) return new Response('#EXTM3U\n#EXTINF:2,\nx1.ts\n', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
        if (url.endsWith('x2.m3u8')) return new Response('#EXTM3U\n#EXTINF:2,\nx2.ts\n', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
        return baseImpl(input, init)
      })
      for (const rootUrl of [caps2[0]!, ...(await Promise.all(extraRoots.map(async u => {
        const text = await (await f.registry.handle(request(u.replace('http://127.0.0.1:4321', 'app://app')))).text()
        return text.split('\n').find(line => line.startsWith('http://127.0.0.1:4321/media/'))!
      })))]) {
        const res = await f.registry.handle(request(rootUrl.replace('http://127.0.0.1:4321', 'app://app')))
        const reader = res.body!.getReader()
        openReaders.push(reader)
        await reader.read()
      }
      expect(state.prefetchedDeliveryBytes).toBe(64 * 1_048_576)

      // Now 2 concurrent GETs join failing e1.ts prefetch -> shared fallback receives 403 + 64 KiB body,
      // which must be rejected by the 64 MiB budget and bypass cleanly without exceeding 64 MiB.
      const e1AppUrl = caps2[1]!.replace('http://127.0.0.1:4321', 'app://app')
      const eReq1 = f.registry.handle(request(e1AppUrl))
      const eReq2 = f.registry.handle(request(e1AppUrl))
      await Promise.resolve()
      holdErrPrefetch()
      const [eRes1, eRes2] = await Promise.all([eReq1, eReq2])
      expect(state.prefetchedBytes + state.prefetchedInflightBytes + state.prefetchedDeliveryBytes).toBeLessThanOrEqual(64 * 1_048_576)
      expect(eRes1.status).toBe(403)
      expect(eRes2.status).toBe(403)
      expect((await eRes1.arrayBuffer()).byteLength).toBe(64 * 1024)
      expect((await eRes2.arrayBuffer()).byteLength).toBe(64 * 1024)
    } finally {
      holdErrPrefetch()
      for (const reader of openReaders) await reader.cancel().catch(() => {})
      await f.registry.dispose()
      expect(state.prefetchedDeliveryBytes).toBe(0)
    }
  })

  it('coalesces concurrent GET fallbacks into a single upstream request after a failed in-flight prefetch with per-waiter abort isolation', async () => {
    let segAttempts = 0
    const signals: AbortSignal[] = []
    let releasePrefetch!: () => void
    const prefetchGate = new Promise<void>(resolve => { releasePrefetch = resolve })
    let releaseFallback!: () => void
    const fallbackGate = new Promise<void>(resolve => { releaseFallback = resolve })
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\ncoalesce.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      const attempt = ++segAttempts
      if (init.signal) signals.push(init.signal)
      if (attempt === 1) {
        // Prefetch fails with HTTP 404 after consumers have joined.
        await prefetchGate
        return new Response('missing on prefetch', { status: 404 })
      }
      // Single shared fallback fetch serves all surviving waiters.
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        init.signal?.addEventListener('abort', onAbort, { once: true })
        void fallbackGate.then(() => { init.signal?.removeEventListener('abort', onAbort); resolve() })
      })
      return new Response('coalesced-fallback-body', { status: 200, headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const f = fixture(PLAYLIST, {
      config: { ...resolveConfig({}).proxy, requestTimeoutMs: 500 },
      fetchImpl: upstream,
      publicOrigin: 'http://127.0.0.1:4321',
    })
    try {
      const pl = await (await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const segCap = pl.split('\n').find(line => line.startsWith('http://127.0.0.1:4321/media/'))!
      const appUrl = segCap.replace('http://127.0.0.1:4321', 'app://app')
      await vi.waitFor(() => expect(segAttempts).toBe(1))

      // Three concurrent GETs join the failing prefetch; waiter 1 aborts during shared fallback,
      // while waiters 2 & 3 both receive the single coalesced fallback response (only 2 upstream fetches total).
      const abort1 = new AbortController()
      const g1 = f.registry.handle(new Request(appUrl, { signal: abort1.signal }))
      const g2 = f.registry.handle(request(appUrl))
      const g3 = f.registry.handle(request(appUrl))
      await Promise.resolve()

      releasePrefetch()
      await vi.waitFor(() => expect(segAttempts).toBe(2))
      expect(segAttempts).toBe(2)

      // A late-arriving 4th concurrent GET arriving while the shared fallback is still in-flight
      // must join the SAME shared fallback without issuing a 3rd upstream request.
      const g4 = f.registry.handle(request(appUrl))
      await Promise.resolve()
      expect(segAttempts).toBe(2)

      abort1.abort()
      const r1 = await g1
      expect(r1.status).toBe(504)
      expect(signals[1]!.aborted).toBe(false)

      releaseFallback()
      const [r2, r3, r4] = await Promise.all([g2, g3, g4])
      expect(r2.status).toBe(200)
      expect(r3.status).toBe(200)
      expect(r4.status).toBe(200)
      expect(await r2.text()).toBe('coalesced-fallback-body')
      expect(await r3.text()).toBe('coalesced-fallback-body')
      expect(await r4.text()).toBe('coalesced-fallback-body')
      expect(segAttempts).toBe(2)
      const state = f.registry as unknown as { prefetchedDeliveryBytes: number; prefetchedInflightBytes: number }
      expect(state.prefetchedDeliveryBytes).toBe(0)
      expect(state.prefetchedInflightBytes).toBe(0)
    } finally {
      releasePrefetch()
      releaseFallback()
      await f.registry.dispose()
    }
  })

  it('assigns shared fallback 403 failure seq at header arrival and bypasses headerless sharing for specific Accept negotiation headers', async () => {
    let releaseErrPrefetch!: () => void
    const errPrefetchGate = new Promise<void>(resolve => { releaseErrPrefetch = resolve })
    let releaseErrBody!: () => void
    const errBodyGate = new Promise<void>(resolve => { releaseErrBody = resolve })
    let errHeadersSent = false
    let errAttempts = 0
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\ngood.ts\n#EXTINF:2,\nfill.ts\n#EXTINF:2,\nbad.ts\n#EXTINF:2,\nneg.mp4\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('bad.ts')) {
        const attempt = ++errAttempts
        if (attempt === 1) {
          await errPrefetchGate
          return new Response('prefetch miss', { status: 500 })
        }
        errHeadersSent = true
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            await errBodyGate
            controller.enqueue(new TextEncoder().encode('slow-403-error-body'))
            controller.close()
          },
        }), { status: 403, headers: { 'content-type': 'text/plain' } })
      }
      if (url.endsWith('neg.mp4')) {
        const hdrs = new Headers(init.headers as HeadersInit | undefined)
        if (hdrs.get('accept') !== 'video/mp4') {
          return new Response('Not Acceptable', { status: 406 })
        }
        return new Response('mp4-negotiated', { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      return new Response('fresh-200-media', { status: 200, headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch

    const events: Array<{ kind: 'failure' | 'bytes'; seq: number }> = []
    const f = fixture(PLAYLIST, {
      fetchImpl: upstream,
      publicOrigin: 'http://127.0.0.1:4321',
      onFailure: (_failure, _net, meta) => events.push({ kind: 'failure', seq: meta?.seq ?? 0 }),
      onBytes: (_bytes, _net, meta) => events.push({ kind: 'bytes', seq: meta?.responseSeq ?? 0 }),
    })
    try {
      const pl = await (await f.registry.handle(request(f.url.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const [goodCap, _fillCap, badCap, negCap] = pl.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      await vi.waitFor(() => expect(errAttempts).toBe(1))

      // 1. Two concurrent GETs trigger shared fallback on bad.ts -> 403 headers arrive BEFORE good.ts 200.
      const badUrl = badCap!.replace('http://127.0.0.1:4321', 'app://app')
      const b1 = f.registry.handle(request(badUrl))
      const b2 = f.registry.handle(request(badUrl))
      await Promise.resolve()
      releaseErrPrefetch()
      await vi.waitFor(() => expect(errHeadersSent).toBe(true))
      // Ensure 403 failure was recorded immediately at header arrival, before error body completes.
      await vi.waitFor(() => expect(events.some(e => e.kind === 'failure')).toBe(true))

      // Newer good.ts 200 arrives and delivers bytes while bad.ts error body is still pending.
      const goodRes = await f.registry.handle(request(goodCap!.replace('http://127.0.0.1:4321', 'app://app')))
      expect(await goodRes.text()).toBe('fresh-200-media')
      const failureSeq = events.find(e => e.kind === 'failure')!.seq
      const goodBytesSeq = events.find(e => e.kind === 'bytes')!.seq
      expect(goodBytesSeq).toBeGreaterThan(failureSeq)

      // Now finish draining bad.ts's slow 403 error body: must NOT emit a newer failure seq!
      const failureCountBefore = events.filter(e => e.kind === 'failure').length
      releaseErrBody()
      const [br1, br2] = await Promise.all([b1, b2])
      expect(br1.status).toBe(403)
      expect(br2.status).toBe(403)
      expect(await br1.text()).toBe('slow-403-error-body')
      expect(await br2.text()).toBe('slow-403-error-body')
      expect(events.filter(e => e.kind === 'failure')).toHaveLength(failureCountBefore)

      // 2. Concurrent GETs with specific Accept: video/mp4 bypass headerless prefetch/fallback and succeed with 200.
      const negUrl = negCap!.replace('http://127.0.0.1:4321', 'app://app')
      const [nr1, nr2] = await Promise.all([
        f.registry.handle(new Request(negUrl, { headers: { accept: 'video/mp4' } })),
        f.registry.handle(new Request(negUrl, { headers: { accept: 'video/mp4' } })),
      ])
      expect(nr1.status).toBe(200)
      expect(nr2.status).toBe(200)
      expect(await nr1.text()).toBe('mp4-negotiated')
      expect(await nr2.text()).toBe('mp4-negotiated')

      // 3. If a shared fallback 403 error body later throws ECONNRESET after a newer 200 has
      //    delivered media bytes, it must NOT emit a second onFailure with a higher seq.
      let releaseResetPrefetch!: () => void
      const resetPrefetchGate = new Promise<void>(resolve => { releaseResetPrefetch = resolve })
      let failResetBody!: () => void
      const resetBodyGate = new Promise<void>(resolve => { failResetBody = resolve })
      let resetHeadersSent = false
      let resetAttempts = 0
      const baseUpstream = vi.mocked(upstream).getMockImplementation()!
      vi.mocked(upstream).mockImplementation(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('reset.m3u8')) {
          return new Response('#EXTM3U\n#EXTINF:2,\nok2.ts\n#EXTINF:2,\nf1.ts\n#EXTINF:2,\nf2.ts\n#EXTINF:2,\nbadreset.ts\n', {
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          })
        }
        if (url.endsWith('badreset.ts')) {
          const attempt = ++resetAttempts
          if (attempt === 1) {
            await resetPrefetchGate
            return new Response('prefetch miss', { status: 500 })
          }
          resetHeadersSent = true
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              await resetBodyGate
              controller.error(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))
            },
          }), { status: 403, headers: { 'content-type': 'text/plain' } })
        }
        return baseUpstream(input, init)
      })
      const resetPlUrl = f.registry.register('https://video-weaver.ttvnw.net/live/reset.m3u8')
      const resetPl = await (await f.registry.handle(request(resetPlUrl.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const resetCaps = resetPl.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      const ok2Cap = resetCaps[0]!
      const badResetCap = resetCaps[3]!
      await vi.waitFor(() => expect(resetAttempts).toBe(1))

      const badResetUrl = badResetCap.replace('http://127.0.0.1:4321', 'app://app')
      const rReset1 = f.registry.handle(request(badResetUrl))
      const rReset2 = f.registry.handle(request(badResetUrl))
      await Promise.resolve()
      const failuresBeforeReset = events.filter(e => e.kind === 'failure').length
      releaseResetPrefetch()
      await vi.waitFor(() => expect(resetHeadersSent).toBe(true))
      await vi.waitFor(() => expect(events.filter(e => e.kind === 'failure')).toHaveLength(failuresBeforeReset + 1))

      const ok2Res = await f.registry.handle(request(ok2Cap.replace('http://127.0.0.1:4321', 'app://app')))
      expect(await ok2Res.text()).toBe('fresh-200-media')
      const resetFailureSeq = events.filter(e => e.kind === 'failure').at(-1)!.seq
      const ok2BytesSeq = events.filter(e => e.kind === 'bytes').at(-1)!.seq
      expect(ok2BytesSeq).toBeGreaterThan(resetFailureSeq)

      // Now error the slow 403 body stream: consumers get 502, but NO new onFailure event fires.
      failResetBody()
      const [rr1, rr2] = await Promise.all([rReset1, rReset2])
      expect(rr1.status).toBe(502)
      expect(rr2.status).toBe(502)
      expect(events.filter(e => e.kind === 'failure')).toHaveLength(failuresBeforeReset + 1)

      // 4. Non-shared streaming 403 whose error body later TIMES OUT after a newer 200 delivered
      //    media bytes must ALSO NOT emit a second connection-timeout failure on onStreamAbort.
      const timeoutEvents: Array<{ kind: 'failure' | 'bytes'; seq: number; code?: string }> = []
      const timeoutUpstream = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('t.m3u8')) {
          return new Response('#EXTM3U\n#EXTINF:2,\nstall403.ts\n#EXTINF:2,\nhealthy.ts\n#EXT-X-ENDLIST\n', {
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          })
        }
        if (url.endsWith('stall403.ts')) {
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                try { controller.error(new Error('aborted')) } catch { /* Closed. */ }
              }, { once: true })
            },
          }), { status: 403, headers: { 'content-type': 'text/plain' } })
        }
        return new Response('healthy-200-bytes', { status: 200, headers: { 'content-type': 'video/mp2t' } })
      }) as unknown as typeof fetch
      const tf = fixture(PLAYLIST, {
        config: { ...resolveConfig({}).proxy, requestTimeoutMs: 60 },
        fetchImpl: timeoutUpstream,
        publicOrigin: 'http://127.0.0.1:4321',
        onFailure: (failure, _net, meta) => timeoutEvents.push({ kind: 'failure', seq: meta?.seq ?? 0, code: failure.code }),
        onBytes: (_bytes, _net, meta) => timeoutEvents.push({ kind: 'bytes', seq: meta?.responseSeq ?? 0 }),
      })
      try {
        const tplUrl = tf.registry.register('https://video-weaver.ttvnw.net/live/t.m3u8')
        const tpl = await (await tf.registry.handle(request(tplUrl.replace('http://127.0.0.1:4321', 'app://app')))).text()
        const [stall403Cap, healthyCap] = tpl.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
        // Request stall403.ts (403 headers recorded immediately) and begin reading its stalling error body.
        const stall403Res = await tf.registry.handle(request(stall403Cap!.replace('http://127.0.0.1:4321', 'app://app')))
        expect(stall403Res.status).toBe(403)
        expect(timeoutEvents).toEqual([{ kind: 'failure', seq: expect.any(Number), code: 'http-403' }])
        const stall403Drain = stall403Res.arrayBuffer().catch(() => undefined)
        // Newer healthy.ts 200 delivers media bytes with a higher responseSeq.
        const healthyRes = await tf.registry.handle(request(healthyCap!.replace('http://127.0.0.1:4321', 'app://app')))
        expect(await healthyRes.text()).toBe('healthy-200-bytes')
        // Wait for stall403.ts error body to hit its 60ms idle timeout (onStreamAbort).
        await stall403Drain
        // Only the original header-arrival http-403 failure should exist — NO later connection-timeout!
        expect(timeoutEvents.filter(e => e.kind === 'failure')).toHaveLength(1)
        expect(timeoutEvents.find(e => e.kind === 'bytes')!.seq).toBeGreaterThan(timeoutEvents.find(e => e.kind === 'failure')!.seq)
      } finally {
        await tf.registry.dispose()
      }
    } finally {
      releaseErrPrefetch()
      releaseErrBody()
      await f.registry.dispose()
    }
  })

  it('enforces unified 16/64 MiB budget across Mode B direct segments, preserves reservation through final chunk + long backpressure, and aborts on network owner signal', async () => {
    const segSize = 16 * 1_048_576
    const seg1 = new Uint8Array(segSize).fill(0x41)
    const seg2 = new Uint8Array(segSize).fill(0x42)
    const proxyRoute = { kind: 'http' as const, proxyUrl: 'http://proxy.invalid:3128/' }
    const owner = new AbortController()
    const directNetwork = {
      media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 4_000, allowPrivate: false, verifyTls: true, verifyProxyTls: true },
      signal: owner.signal,
      route: async (_url: string, opts?: { resourceKind?: string }) => opts?.resourceKind === 'segment'
        ? { kind: 'direct' as const, allowFallbackOnFailure: true, connectTimeoutMs: 2_000, alternatives: [proxyRoute] }
        : proxyRoute,
    }
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith('live.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nseg-1.ts\n#EXTINF:2,\nseg-2.ts\n#EXT-X-ENDLIST\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('seg-1.ts')) return new Response(seg1, { headers: { 'content-type': 'video/mp2t' } })
      return new Response(seg2, { headers: { 'content-type': 'video/mp2t' } })
    }) as unknown as typeof fetch
    const f = fixture(PLAYLIST, {
      config: { ...resolveConfig({}).proxy, requestTimeoutMs: 4_000 },
      fetchImpl,
      resolve: async () => ['8.8.8.8'],
    })
    const state = f.registry as unknown as {
      prefetchedBytes: number
      prefetchedInflightBytes: number
      prefetchedDeliveryBytes: number
      directFallbackBytes: number
      resources: Map<string, { readers: number }>
    }
    try {
      const rootCap = f.registry.register('https://video-weaver.ttvnw.net/live.m3u8', undefined, directNetwork)
      const rewritten = await (await f.registry.handle(request(rootCap))).text()
      const [cap1, cap2] = capabilities(rewritten)

      // 1. Mode B direct-buffered 16 MiB segment holds full prefetchedDeliveryBytes through chunk 255 & 256, releasing only on EOF pull.
      const r1 = await f.registry.handle(request(cap1!))
      expect(r1.status).toBe(200)
      expect(state.directFallbackBytes).toBe(0)
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      const reader1 = r1.body!.getReader()
      let readBytes = 0
      for (let i = 0; i < 255; i++) {
        const chunk = await reader1.read()
        expect(chunk.done).toBe(false)
        readBytes += chunk.value!.byteLength
      }
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      const lastChunk = await reader1.read()
      expect(lastChunk.done).toBe(false)
      readBytes += lastChunk.value!.byteLength
      expect(readBytes).toBe(segSize)
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      const eof = await reader1.read()
      expect(eof.done).toBe(true)
      expect(state.prefetchedDeliveryBytes).toBe(0)
      expect(state.directFallbackBytes).toBe(0)

      // 2. Owner network.signal abort (while request.signal stays open) immediately releases Mode B delivery bytes & readers.
      const r2 = await f.registry.handle(request(cap2!))
      expect(r2.status).toBe(200)
      expect(state.prefetchedDeliveryBytes).toBe(segSize)
      const reader2 = r2.body!.getReader()
      const first2 = await reader2.read()
      expect(first2.done).toBe(false)
      owner.abort(new Error('gateway-released'))
      expect(state.prefetchedDeliveryBytes).toBe(0)
      expect(state.directFallbackBytes).toBe(0)
      const id2 = cap2!.slice(cap2!.lastIndexOf('/') + 1)
      expect(state.resources.get(id2)?.readers ?? 0).toBe(0)
      await expect(reader2.read()).rejects.toThrow()
    } finally {
      await f.registry.dispose()
    }
  })

  it('clears Mode B upstream timeout after buffering so slow downstream backpressure completes cleanly', async () => {
    const proxyRoute = { kind: 'http' as const, proxyUrl: 'http://proxy.invalid:3128/' }
    // requestTimeoutMs=2_100 allows direct attempt (>=2000ms budget), then we advance fake timers past 2_100ms during downstream read.
    vi.useFakeTimers()
    const directNetwork = {
      media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 2_100, allowPrivate: false, verifyTls: true, verifyProxyTls: true },
      route: async (_url: string, opts?: { resourceKind?: string }) => opts?.resourceKind === 'segment'
        ? { kind: 'direct' as const, allowFallbackOnFailure: true, connectTimeoutMs: 1_000, alternatives: [proxyRoute] }
        : proxyRoute,
    }
    const payload = new Uint8Array(128 * 1024).fill(0x2a)
    const f = fixture(PLAYLIST, {
      config: { ...resolveConfig({}).proxy, requestTimeoutMs: 2_100 },
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        if (String(input).endsWith('live.m3u8')) {
          return new Response('#EXTM3U\n#EXTINF:2,\nslow.ts\n#EXT-X-ENDLIST\n', {
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          })
        }
        return new Response(payload, { headers: { 'content-type': 'video/mp2t' } })
      }) as unknown as typeof fetch,
      resolve: async () => ['8.8.8.8'],
    })
    try {
      const rootCap = f.registry.register('https://video-weaver.ttvnw.net/live.m3u8', undefined, directNetwork)
      const [segCap] = capabilities(await (await f.registry.handle(request(rootCap))).text())
      const res = await f.registry.handle(request(segCap!))
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const c1 = await reader.read()
      expect(c1.value!.byteLength).toBe(64 * 1024)
      // Advance far past the 2_100ms upstream request timeout while consumer pauses.
      await vi.advanceTimersByTimeAsync(10_000)
      const c2 = await reader.read()
      expect(c2.value!.byteLength).toBe(64 * 1024)
      expect((await reader.read()).done).toBe(true)
    } finally {
      vi.useRealTimers()
      await f.registry.dispose()
    }
  })

  it('preserves 206 Range playlist full refetch parity on Mode B directSegmentHold without leaking reservation bytes', async () => {
    const proxyRoute = { kind: 'http' as const, proxyUrl: 'http://proxy.invalid:3128/' }
    const directNetwork = {
      media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 4_000, allowPrivate: false, verifyTls: true, verifyProxyTls: true },
      route: async (_url: string, opts?: { resourceKind?: string }) => opts?.resourceKind === 'segment'
        ? { kind: 'direct' as const, allowFallbackOnFailure: true, connectTimeoutMs: 2_000, alternatives: [proxyRoute] }
        : proxyRoute,
    }
    const partialPlaylist = '#EXTM3U\n#EXTINF:2,\nseg-a.ts\n'
    const fullPlaylist = '#EXTM3U\n#EXTINF:2,\nseg-a.ts\n#EXTINF:2,\nseg-b.ts\n#EXT-X-ENDLIST\n'
    const rangesSeen: Array<string | null> = []
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('outer.m3u8')) {
        // Tagged as #EXTINF so resourceKind='segment', triggering directSegmentHold even though target returns a playlist.
        return new Response('#EXTM3U\n#EXTINF:2,\nmislabeled-playlist\n#EXT-X-ENDLIST\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      const range = new Headers(init?.headers).get('range')
      rangesSeen.push(range)
      if (range) {
        return new Response(partialPlaylist, {
          status: 206,
          headers: { 'content-range': `bytes 0-${partialPlaylist.length - 1}/${fullPlaylist.length}` },
        })
      }
      return new Response(fullPlaylist, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
    }) as unknown as typeof fetch
    const f = fixture(PLAYLIST, {
      config: { ...resolveConfig({}).proxy, requestTimeoutMs: 4_000 },
      fetchImpl,
      resolve: async () => ['8.8.8.8'],
    })
    const state = f.registry as unknown as { directFallbackBytes: number; prefetchedDeliveryBytes: number }
    try {
      const rootCap = f.registry.register('https://video-weaver.ttvnw.net/outer.m3u8', undefined, directNetwork)
      const [childCap] = capabilities(await (await f.registry.handle(request(rootCap))).text())
      const probeRange = `bytes=0-${partialPlaylist.length - 1}`
      const res = await f.registry.handle(new Request(childCap!, { headers: { Range: probeRange } }))
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(capabilities(text)).toHaveLength(2)
      expect(rangesSeen).toEqual([probeRange, null])
      expect(state.directFallbackBytes).toBe(0)
      expect(state.prefetchedDeliveryBytes).toBe(0)
    } finally {
      await f.registry.dispose()
    }
  })

  it('transfers Mode A directSegmentHold atomically into prefetch cache, copies sliced subarrays to exact ArrayBuffers, and evicts idle cache under 64 MiB direct pressure', async () => {
    const segSize = 16 * 1_048_576
    const oversizedBacking = new ArrayBuffer(1024)
    const smallView = new Uint8Array(oversizedBacking, 128, 32).fill(0x77)
    const proxyRoute = { kind: 'http' as const, proxyUrl: 'http://proxy.invalid:3128/' }
    const directNetwork = {
      media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 4_000, allowPrivate: false, verifyTls: true, verifyProxyTls: true },
      route: async (_url: string, opts?: { resourceKind?: string }) => opts?.resourceKind === 'segment'
        ? { kind: 'direct' as const, allowFallbackOnFailure: true, connectTimeoutMs: 2_000, alternatives: [proxyRoute] }
        : proxyRoute,
    }
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith('subarray.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nsliced.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('sliced.ts')) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(smallView)
            controller.close()
          },
        }))
      }
      if (url.endsWith('big.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nb1.ts\n#EXTINF:2,\nb2.ts\n#EXTINF:2,\nb3.ts\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      if (url.endsWith('big2.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:2,\nb4.ts\n#EXTINF:2,\nb5.ts\n#EXT-X-ENDLIST\n', {
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      }
      return new Response(new Uint8Array(segSize).fill(0x66))
    }) as unknown as typeof fetch
    const f = fixture(PLAYLIST, {
      config: { ...resolveConfig({}).proxy, requestTimeoutMs: 4_000 },
      fetchImpl,
      resolve: async () => ['8.8.8.8'],
      publicOrigin: 'http://127.0.0.1:4321',
    })
    const state = f.registry as unknown as {
      prefetched: Map<string, { payload?: { bytes: Uint8Array } }>
      prefetchedBytes: number
      prefetchedInflightBytes: number
      prefetchedDeliveryBytes: number
      directFallbackBytes: number
    }
    try {
      // 1. Sliced subarray single chunk in Mode A prefetch must be copied into an exact-length ArrayBuffer (32 bytes, not 1024).
      const subRoot = f.registry.register('https://video-weaver.ttvnw.net/subarray.m3u8', undefined, directNetwork)
      const subText = await (await f.registry.handle(request(subRoot.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const [slicedCap] = subText.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      const slicedId = slicedCap!.slice(slicedCap!.lastIndexOf('/') + 1)
      await vi.waitFor(() => expect(state.prefetched.get(slicedId)?.payload).toBeDefined())
      const cachedBytes = state.prefetched.get(slicedId)!.payload!.bytes
      expect(cachedBytes.byteLength).toBe(32)
      expect(cachedBytes.buffer.byteLength).toBe(32)
      expect(state.directFallbackBytes).toBe(0)
      expect(state.prefetchedInflightBytes).toBe(0)

      // 2. Unified 64 MiB budget: 3x16 MiB idle prefetched segments (48 MiB) + 2x16 MiB Mode B direct delivery (32 MiB)
      //    evicts idle prefetched cache so total buffered memory NEVER exceeds 64 MiB.
      const bigRoot = f.registry.register('https://video-weaver.ttvnw.net/big.m3u8', undefined, directNetwork)
      await (await f.registry.handle(request(bigRoot.replace('http://127.0.0.1:4321', 'app://app')))).text()
      await vi.waitFor(() => expect(state.prefetchedBytes).toBe(3 * segSize + 32))

      const big2Root = f.registry.register('https://video-weaver.ttvnw.net/big2.m3u8', undefined, directNetwork)
      const big2Text = await (await f.registry.handle(request(big2Root.replace('http://127.0.0.1:4321', 'app://app')))).text()
      const [b4Cap, b5Cap] = big2Text.split('\n').filter(line => line.startsWith('http://127.0.0.1:4321/media/'))
      const r4 = await f.registry.handle(request(b4Cap!.replace('http://127.0.0.1:4321', 'app://app')))
      const r5 = await f.registry.handle(request(b5Cap!.replace('http://127.0.0.1:4321', 'app://app')))
      expect(r4.status).toBe(200)
      expect(r5.status).toBe(200)
      const total = state.prefetchedBytes + state.prefetchedInflightBytes + state.prefetchedDeliveryBytes + state.directFallbackBytes
      expect(total).toBeLessThanOrEqual(64 * 1_048_576)
      expect(state.prefetchedDeliveryBytes).toBe(2 * segSize)
      expect(state.prefetchedBytes).toBeLessThanOrEqual(2 * segSize)
      await r4.body!.cancel()
      await r5.body!.cancel()
      expect(state.prefetchedDeliveryBytes).toBe(0)
    } finally {
      await f.registry.dispose()
    }
  })
})
