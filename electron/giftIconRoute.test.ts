import { describe, expect, it, vi } from 'vitest'
import { GiftIconProxy, normalizeGiftIconTarget } from './giftIconRoute'

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const PUBLIC_RESOLVE = async () => ['93.184.216.34']

function makeRequest(targetUrl: string, method = 'GET', origin = 'app://app'): Request {
  return new Request(`${origin}/gift-icon?url=${encodeURIComponent(targetUrl)}`, { method })
}

describe('normalizeGiftIconTarget', () => {
  it('accepts trusted platform CDN HTTPS URLs and classifies platform referer', () => {
    expect(normalizeGiftIconTarget('https://gfs-op.douyucdn.cn/dygift/2026/a.png')).toEqual({
      url: 'https://gfs-op.douyucdn.cn/dygift/2026/a.png',
      hostname: 'gfs-op.douyucdn.cn',
      platform: 'douyu',
      referer: 'https://www.douyu.com/',
    })
    expect(normalizeGiftIconTarget('https://i0.hdslb.com/bfs/live/gift.webp')).toMatchObject({
      platform: 'bilibili',
      referer: 'https://live.bilibili.com/',
    })
    expect(normalizeGiftIconTarget('https://static-cdn.jtvnw.net/bits/dark/1.png')).toEqual({
      url: 'https://static-cdn.jtvnw.net/bits/dark/1.png',
      hostname: 'static-cdn.jtvnw.net',
      platform: 'twitch',
    })
  })

  it.each([
    'http://gfs-op.douyucdn.cn/a.png',
    'https://gfs-op.douyucdn.cn:8443/a.png',
    'https://user:pass@gfs-op.douyucdn.cn/a.png',
    'https://gfs-op.douyucdn.cn/a.png#frag',
    'https://evil-douyucdn.cn/a.png',
    'https://douyucdn.cn.evil.test/a.png',
    'https://127.0.0.1/a.png',
    'https://example.com/a.png',
    'javascript:alert(1)',
    `https://gfs-op.douyucdn.cn/${'a'.repeat(1024)}.png`,
  ])('rejects untrusted or malformed icon URL %s', (bad) => {
    expect(normalizeGiftIconTarget(bad)).toBeNull()
  })
})

describe('GiftIconProxy', () => {
  it('returns 404 without network calls in offline mode or for invalid requests', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const offline = new GiftIconProxy({ offline: true, fetchImpl, resolve: PUBLIC_RESOLVE })
    const res = await offline.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/a.png'))
    expect(res.status).toBe(404)
    expect(fetchImpl).not.toHaveBeenCalled()

    const online = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })
    expect((await online.response(makeRequest('https://evil.test/a.png'))).status).toBe(404)
    expect((await online.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/a.png', 'POST'))).status).toBe(404)
    expect((await online.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/a.png', 'GET', 'https://app'))).status).toBe(404)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('fetches once, verifies magic bytes, deduplicates concurrent flights, and serves from cache', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      await gate
      const headers = new Headers(init?.headers)
      expect(headers.get('referer')).toBe('https://www.douyu.com/')
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const proxy = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })
    const url = 'https://gfs-op.douyucdn.cn/dygift/glowstick.png'

    const p1 = proxy.response(makeRequest(url))
    const p2 = proxy.response(makeRequest(url))
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(r1.headers.get('content-type')).toBe('image/png')
    expect(r1.headers.get('x-content-type-options')).toBe('nosniff')
    expect(fetchImpl).toHaveBeenCalledOnce()

    // Subsequent call hits LRU cache without hitting network.
    const r3 = await proxy.response(makeRequest(url))
    expect(r3.status).toBe(200)
    expect(new Uint8Array(await r3.arrayBuffer())).toEqual(PNG_BYTES)
    expect(fetchImpl).toHaveBeenCalledOnce()
    proxy.dispose()
  })

  it('rejects non-image bodies, SVG/HTML content-types, and oversized payloads', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }))
      .mockResolvedValueOnce(new Response('not an image', { status: 200, headers: { 'content-type': 'image/png' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(513 * 1024), { status: 200, headers: { 'content-type': 'image/png' } }))
      .mockResolvedValueOnce(new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'text/html' } }))

    const proxy = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/1.svg'))).status).toBe(502)
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/2.png'))).status).toBe(502)
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/3.png'))).status).toBe(502)
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/4.png'))).status).toBe(502)
    proxy.dispose()
  })

  it.each([
    ['loopback IPv4', ['127.0.0.1']],
    ['loopback IPv6', ['::1']],
    ['RFC1918 private IPv4', ['10.0.0.5']],
    ['link-local metadata IP', ['169.254.169.254']],
    ['mixed public + loopback rebinding', ['93.184.216.34', '127.0.0.1']],
  ])('blocks DNS resolution to %s before invoking transport', async (_label, addresses) => {
    const fetchImpl = vi.fn<typeof fetch>()
    const proxy = new GiftIconProxy({ fetchImpl, resolve: async () => addresses })
    const res = await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/rebind.png'))
    expect(res.status).toBe(502)
    expect(fetchImpl).not.toHaveBeenCalled()
    proxy.dispose()
  })
})
