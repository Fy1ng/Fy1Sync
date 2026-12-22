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

  it('queues bursts of 46 concurrent distinct icons with bounded upstream concurrency and zero 429s', async () => {
    let active = 0
    let maxActive = 0
    const gates: Array<() => void> = []
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise<void>(resolve => { gates.push(resolve) })
      active -= 1
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const proxy = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })

    const pending = Array.from({ length: 46 }, (_, i) =>
      proxy.response(makeRequest(`https://gfs-op.douyucdn.cn/dygift/store-${i}.png`)),
    )

    // Drain queued waves as upstream responses complete.
    for (let wave = 0; wave < 20; wave++) {
      await new Promise(resolve => setTimeout(resolve, 5))
      const releaseWave = gates.splice(0, gates.length)
      for (const release of releaseWave) release()
      if (fetchImpl.mock.calls.length === 46 && gates.length === 0) break
    }

    const responses = await Promise.all(pending)
    expect(responses.every(r => r.status === 200)).toBe(true)
    expect(responses.filter(r => r.status === 429)).toHaveLength(0)
    expect(fetchImpl).toHaveBeenCalledTimes(46)
    expect(maxActive).toBeGreaterThan(0)
    expect(maxActive).toBeLessThanOrEqual(12)
    proxy.dispose()
  })

  it('drops aborted queued callers before they reach upstream without disrupting active fetches', async () => {
    const releases: Array<() => void> = []
    const seenUrls: string[] = []
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      seenUrls.push(String(input))
      await new Promise<void>(resolve => { releases.push(resolve) })
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const proxy = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })

    // Saturate active slots (12 active), then enqueue one extra request that aborts before starting.
    const activeReqs = Array.from({ length: 12 }, (_, i) =>
      proxy.response(makeRequest(`https://gfs-op.douyucdn.cn/dygift/active-${i}.png`)),
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const abortCtrl = new AbortController()
    const queuedReq = proxy.response(new Request(
      `app://app/gift-icon?url=${encodeURIComponent('https://gfs-op.douyucdn.cn/dygift/aborted-queued.png')}`,
      { method: 'GET', signal: abortCtrl.signal },
    ))
    abortCtrl.abort()
    const queuedRes = await queuedReq
    expect(queuedRes.status).toBe(502)

    for (const release of releases.splice(0)) release()
    const results = await Promise.all(activeReqs)
    expect(results.every(r => r.status === 200)).toBe(true)
    expect(seenUrls.some(u => u.includes('aborted-queued.png'))).toBe(false)
    proxy.dispose()
  })

  it('accepts valid AVIF gift icons matching detectImageMimeType', async () => {
    const avifBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, // ....ftyp
      0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00, // avif....
    ])
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(avifBytes, { status: 200, headers: { 'content-type': 'image/avif' } }),
    )
    const proxy = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })
    const res = await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/item.avif'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/avif')
    proxy.dispose()
  })

  it('aborts an active fetch when its sole waiter aborts and allows a fresh subsequent fetch', async () => {
    let firstAborted = false
    let calls = 0
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      calls += 1
      if (calls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            firstAborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      }
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const proxy = new GiftIconProxy({ fetchImpl, resolve: PUBLIC_RESOLVE })
    const url = 'https://gfs-op.douyucdn.cn/dygift/reopen-race.png'

    const ctrl = new AbortController()
    const first = proxy.response(new Request(`app://app/gift-icon?url=${encodeURIComponent(url)}`, { signal: ctrl.signal }))
    await new Promise(resolve => setTimeout(resolve, 10))
    ctrl.abort()
    // Immediately request the same URL before the aborted promise settles: must NOT attach to the doomed flight!
    const second = proxy.response(makeRequest(url))

    const [r1, r2] = await Promise.all([first, second])
    expect(firstAborted).toBe(true)
    expect(r1.status).toBe(502)
    expect(r2.status).toBe(200)
    expect(calls).toBe(2)
    proxy.dispose()
  })

  it('reports sanitized failure outcomes via onFailure without emitting on cache or 200 hits', async () => {
    const failures: Array<{ outcome: string; host?: string; status?: number }> = []
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }))
      .mockResolvedValueOnce(new Response('not image', { status: 200, headers: { 'content-type': 'image/png' } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    const proxy = new GiftIconProxy({
      fetchImpl,
      resolve: PUBLIC_RESOLVE,
      onFailure: (ev) => { failures.push({ outcome: ev.outcome, host: ev.host, status: ev.status }) },
    })
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/ok.png'))).status).toBe(200)
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/ok.png'))).status).toBe(200)
    expect(failures).toHaveLength(0)

    expect((await proxy.response(makeRequest('https://evil.test/x.png'))).status).toBe(404)
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/bad-mime.png'))).status).toBe(502)
    expect((await proxy.response(makeRequest('https://gfs-op.douyucdn.cn/dygift/err-503.png'))).status).toBe(502)
    expect(failures).toEqual([
      { outcome: '404-invalid-target', host: undefined, status: undefined },
      { outcome: 'mime-rejected', host: 'gfs-op.douyucdn.cn', status: undefined },
      { outcome: 'upstream-status', host: 'gfs-op.douyucdn.cn', status: 503 },
    ])
    proxy.dispose()
  })
})
