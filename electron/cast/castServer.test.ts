import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CastMuxer } from './castMuxer'
import { CastServer } from './castServer'

const dirs: string[] = []
const servers: CastServer[] = []

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

describe('CastServer security and endpoints', () => {
  it('enforces token, method, path whitelist, byte Range, Safari /watch page, /live.ts, and clean port shutdown', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-srv-'))
    dirs.push(dir)
    const playlistPath = path.join(dir, 'index.m3u8')
    const segPath = path.join(dir, 'segment_0_000000000.ts')
    await writeFile(playlistPath, '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.0,\nsegment_0_000000000.ts\n')
    await writeFile(segPath, Buffer.from('0123456789ABCDEF'))

    const fakeFmp4 = {
      mimeType: 'video/mp4; codecs="avc1.64002a, mp4a.40.2"',
      waitUntilReady: async () => true,
      subscribe: (sub: { write: (c: Buffer) => void; end: () => void }) => {
        sub.write(Buffer.from('FMP4-INIT'))
        sub.write(Buffer.from('FMP4-FRAG'))
        sub.end()
        return () => {}
      },
    }

    const fakeMuxer = {
      fmp4: fakeFmp4,
      outputSnapshot: () => ({
        muxId: 'm1',
        directory: dir,
        outputContainer: 'mpegts' as const,
        compatibility: {
          videoCodec: 'h264',
          audioCodec: 'aac',
          videoContainer: 'mpegts' as const,
          audioContainer: 'mpegts' as const,
          supportsTsOutput: true,
          supportsFmp4Output: true,
          recommendedOutput: 'mpegts' as const,
        },
        playlistPath,
        segments: [{ sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, filePath: segPath }],
        nextSequence: 1,
        removedDiscontinuities: 0,
        totalEmittedDurationSeconds: 10,
        lastSegmentEndPdtMs: 1_700_000_010_000,
      }),
      async *streamCompleteTsSegments() {
        yield Buffer.from('TS-SEG-1')
        yield Buffer.from('TS-SEG-2')
      },
    } as unknown as CastMuxer

    const server = new CastServer({
      bindAddress: '127.0.0.1',
      netmask: '255.0.0.0',
      getMuxer: () => fakeMuxer,
    })
    servers.push(server)
    const endpoints = await server.start()

    // Rejects wrong token & traversal & non-GET/HEAD
    expect((await fetch(`http://127.0.0.1:${endpoints.port}/cast/wrong/index.m3u8`)).status).toBe(404)
    expect((await fetch(`${endpoints.baseUrl}/../secret.txt`)).status).toBe(404)
    expect((await fetch(endpoints.hlsUrl, { method: 'POST' })).status).toBe(405)

    // Serves HLS playlist without wildcard CORS and counts the polling client as connected
    const hlsRes = await fetch(endpoints.hlsUrl)
    expect(hlsRes.status).toBe(200)
    expect(hlsRes.headers.get('access-control-allow-origin')).toBeNull()
    expect(hlsRes.headers.get('cache-control')).toBe('no-store')
    expect(await hlsRes.text()).toContain('segment_0_000000000.ts')
    expect(server.stats.activeClients).toBe(1)
    expect(server.stats.connectedAddresses).toEqual(['127.0.0.1'])

    // Serves segment with Range 206 and rejects invalid Range 416
    const rangeRes = await fetch(`${endpoints.baseUrl}/segment_0_000000000.ts`, { headers: { range: 'bytes=2-5' } })
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('content-range')).toBe('bytes 2-5/16')
    expect(await rangeRes.text()).toBe('2345')

    const badRange = await fetch(`${endpoints.baseUrl}/segment_0_000000000.ts`, { headers: { range: 'bytes=999-1000' } })
    expect(badRange.status).toBe(416)

    // Serves Safari /watch relay page with AirPlay picker hook, strict CSP, exact codec check,
    // rebuild 503 patience, paused QuotaExceededError guard, and iOS EventSource.CLOSED reconnect
    const watchRes = await fetch(endpoints.watchUrl)
    expect(watchRes.status).toBe(200)
    expect(watchRes.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(watchRes.headers.get('content-security-policy')).toContain("media-src 'self' blob:")
    const html = await watchRes.text()
    expect(html).toContain('x-webkit-airplay="allow"')
    expect(html).toContain('webkitShowPlaybackTargetPicker')
    expect(html).not.toContain("'video/mp4; codecs=\"avc1.64002a, mp4a.40.2\"', 'video/mp4'")
    expect(html).toContain('x-cast-status')
    expect(html).toContain('EventSource.CLOSED')
    expect(html).toContain('pausedQuotaDropped')

    // Streams complete-segment /live.ts
    const tsRes = await fetch(endpoints.tsUrl!)
    expect(tsRes.status).toBe(200)
    expect(tsRes.headers.get('content-type')).toBe('video/mp2t')
    expect(await tsRes.text()).toBe('TS-SEG-1TS-SEG-2')

    // Streams low-latency fragmented MP4 /live.mp4 with exact MSE MIME & source segment duration headers
    const mp4Res = await fetch(endpoints.mp4Url)
    expect(mp4Res.status).toBe(200)
    expect(mp4Res.headers.get('content-type')).toBe('video/mp4')
    expect(mp4Res.headers.get('x-cast-mime')).toBe('video/mp4; codecs="avc1.64002a, mp4a.40.2"')
    expect(mp4Res.headers.get('x-cast-seg-duration')).toBe('2.00')
    expect(await mp4Res.text()).toBe('FMP4-INITFMP4-FRAG')

    // Real-time SSE /events + /telemetry progress and instant bye disconnect
    const telemetries: Array<{ edgeLagSeconds: number; state: string } | null> = []
    const server2 = new CastServer({
      bindAddress: '127.0.0.1',
      netmask: '255.0.0.0',
      getMuxer: () => fakeMuxer,
      onClientTelemetry: t => telemetries.push(t ? { edgeLagSeconds: t.edgeLagSeconds, state: t.state } : null),
    })
    servers.push(server2)
    const ep2 = await server2.start()

    const sseAbort = new AbortController()
    const sseRes = await fetch(`${ep2.baseUrl}/events`, { signal: sseAbort.signal })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    expect(server2.stats.activeClients).toBe(1)

    const telRes = await fetch(`${ep2.baseUrl}/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'playing', pdtMs: 1_700_000_005_500 }),
    })
    expect(telRes.status).toBe(204)
    expect(telemetries.at(-1)).toEqual({ edgeLagSeconds: 4.5, state: 'playing' })

    // Sending bye beacon drops presence and telemetry immediately without waiting for TTL
    const byeRes = await fetch(`${ep2.baseUrl}/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'bye' }),
    })
    expect(byeRes.status).toBe(204)
    expect(server2.stats.activeClients).toBe(0)
    expect(telemetries.at(-1)).toBeNull()
    sseAbort.abort()

    // Closes cleanly and immediately refuses new connections
    await server.close()
    await expect(fetch(endpoints.hlsUrl)).rejects.toThrow()
  })

  it('clears sseClientIps on SSE close/bye so later HLS polling counts the client, protects /events & /telemetry concurrency, and marks rebuilding 503', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-srv2-'))
    dirs.push(dir)
    const playlistPath = path.join(dir, 'index.m3u8')
    await writeFile(playlistPath, '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.0,\nsegment_0_000000000.ts\n')

    let rebuilding = false
    const fakeMuxer = {
      fmp4: {
        mimeType: 'video/mp4; codecs="hvc1.1.6.L120.90, mp4a.40.2"',
        waitUntilReady: async () => !rebuilding,
        subscribe: () => () => {},
      },
      outputSnapshot: () => rebuilding ? null : ({
        muxId: 'm2',
        directory: dir,
        outputContainer: 'mpegts' as const,
        compatibility: {
          videoCodec: 'h264',
          audioCodec: 'aac',
          videoContainer: 'mpegts' as const,
          audioContainer: 'mpegts' as const,
          supportsTsOutput: true,
          supportsFmp4Output: true,
          recommendedOutput: 'mpegts' as const,
        },
        playlistPath,
        segments: [],
        nextSequence: 0,
        removedDiscontinuities: 0,
        totalEmittedDurationSeconds: 0,
        lastSegmentEndPdtMs: null,
      }),
      async *streamCompleteTsSegments() {
        yield Buffer.alloc(4 * 1024 * 1024, 0x47)
      },
    } as unknown as CastMuxer

    const server = new CastServer({
      bindAddress: '127.0.0.1',
      netmask: '255.0.0.0',
      maxConcurrentRequests: 1,
      getMuxer: () => (rebuilding ? null : fakeMuxer),
      getPhase: () => (rebuilding ? 'rebuilding' : 'active'),
    })
    servers.push(server)
    const ep = await server.start()

    // Open an SSE connection -> occupies the single concurrency slot so /telemetry & /events return 503 busy
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${ep.baseUrl}/events`, { signal: sseAbort.signal })
    expect(sseRes.status).toBe(200)
    expect(server.stats.activeClients).toBe(1)

    const busyTel = await fetch(`${ep.baseUrl}/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'playing', seekableLagSeconds: 1.2 }),
    })
    expect(busyTel.status).toBe(503)
    expect(busyTel.headers.get('x-cast-status')).toBe('busy')

    const busySse = await fetch(`${ep.baseUrl}/events`)
    expect(busySse.status).toBe(503)
    expect(busySse.headers.get('x-cast-status')).toBe('busy')

    // Close SSE -> sseClientIps must be cleaned so subsequent plain HLS polling counts the client!
    sseAbort.abort()
    await sseRes.body?.cancel().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(server.stats.activeClients).toBe(0)

    const hlsRes = await fetch(ep.hlsUrl)
    expect(hlsRes.status).toBe(200)
    expect(server.stats.activeClients).toBe(1)

    // Rebuilding state returns 503 with x-cast-status: rebuilding + retry-after
    rebuilding = true
    const rebuildRes = await fetch(ep.mp4Url)
    expect(rebuildRes.status).toBe(503)
    expect(rebuildRes.headers.get('x-cast-status')).toBe('rebuilding')
    expect(rebuildRes.headers.get('retry-after')).toBe('1')
  })

  it('disconnects stalled /live.ts clients when drain times out', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-ts-drain-'))
    dirs.push(dir)
    const playlistPath = path.join(dir, 'index.m3u8')
    await writeFile(playlistPath, '#EXTM3U\n#EXT-X-VERSION:3\n')

    let yielded = 0
    let resolveServerAbort!: () => void
    const serverAborted = new Promise<void>(resolve => { resolveServerAbort = resolve })
    const fakeMuxer = {
      fmp4: { mimeType: 'video/mp4; codecs="avc1.64002a, mp4a.40.2"', waitUntilReady: async () => true, subscribe: () => () => {} },
      outputSnapshot: () => ({
        muxId: 'm3',
        directory: dir,
        outputContainer: 'mpegts' as const,
        compatibility: {
          videoCodec: 'h264',
          audioCodec: 'aac',
          videoContainer: 'mpegts' as const,
          audioContainer: 'mpegts' as const,
          supportsTsOutput: true,
          supportsFmp4Output: true,
          recommendedOutput: 'mpegts' as const,
        },
        playlistPath,
        segments: [],
        nextSequence: 0,
        removedDiscontinuities: 0,
        totalEmittedDurationSeconds: 0,
        lastSegmentEndPdtMs: null,
      }),
      async *streamCompleteTsSegments(signal: AbortSignal) {
        signal.addEventListener('abort', () => resolveServerAbort(), { once: true })
        const big = Buffer.alloc(1024 * 1024, 0x47)
        while (!signal.aborted && yielded < 200) {
          yielded += 1
          yield big
        }
      },
    } as unknown as CastMuxer

    const server = new CastServer({
      bindAddress: '127.0.0.1',
      netmask: '255.0.0.0',
      tsDrainTimeoutMs: 120,
      getMuxer: () => fakeMuxer,
    })
    servers.push(server)
    const ep = await server.start()

    // Open a raw TCP socket, send GET /live.ts, and pause reading so the kernel TCP window
    // fills and forces server backpressure -> tsDrainTimeoutMs / buffer cap aborts & disconnects it.
    const net = await import('node:net')
    const pathname = new URL(ep.tsUrl!).pathname
    const sock = net.createConnection({ host: '127.0.0.1', port: ep.port }, () => {
      sock.pause()
      sock.write(`GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1:${ep.port}\r\nConnection: close\r\n\r\n`)
    })
    sock.on('error', () => {})

    try {
      await Promise.race([
        serverAborted,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('/live.ts did not time out stalled client')), 3000)),
      ])
      expect(yielded).toBeGreaterThan(0)
      expect(yielded).toBeLessThan(200)
    } finally {
      sock.destroy()
    }
  })

  it('refuses binding 0.0.0.0', async () => {
    const server = new CastServer({
      bindAddress: '0.0.0.0',
      netmask: '0.0.0.0',
      getMuxer: () => null,
    })
    await expect(server.start()).rejects.toThrow(/0\.0\.0\.0/)
  })
})
