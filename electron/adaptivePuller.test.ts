import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdaptivePullError, pullAdaptive, type AdaptivePullOptions, type AdaptiveSource } from './adaptivePuller'
import { StreamFailureError } from '../server/networkFailure'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'

const source: AdaptiveSource = {
  videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO',
  audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO',
  videoContainer: 'webm', height: 1440,
}
const publicDns = vi.fn(async (_hostname: string) => ['142.250.0.1'])
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

function response(text: string, head = '100', status = 200): Response {
  return new Response(text, { status, headers: { 'x-head-seqnum': head } })
}
function sink(chunks: string[] = []): Writable {
  return new Writable({ write(chunk: Buffer, _encoding, callback) { chunks.push(chunk.toString()); callback() } })
}
function harness(fetcher: typeof fetch, extra: Partial<AdaptivePullOptions> = {}) {
  const controller = new AbortController()
  const video: string[] = [], audio: string[] = []
  const pending = pullAdaptive(source, {
    video: sink(video), audio: sink(audio), signal: controller.signal,
    resolve: publicDns, fetchImpl: fetcher, ...extra,
  }).catch((error: unknown) => error)
  return { controller, video, audio, pending }
}
async function flush() { await vi.advanceTimersByTimeAsync(0) }

describe('adaptive sq acquisition', () => {
  it('discovers the current head when an old broadcast has evicted sq zero', async () => {
    vi.useFakeTimers()
    const calls: number[] = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      calls.push(sq)
      return sq === 0 ? response('evicted old segment', '100', 404) : response(`media-${sq}`, '100')
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    expect(calls.slice(0, 2)).toEqual([0, 0])
    expect([...calls.slice(2)].sort((a, b) => a - b)).toEqual([98, 98, 99, 99, 100, 100])
    expect(h.video).toEqual(['media-98', 'media-99', 'media-100'])
    expect(h.audio).toEqual(['media-98', 'media-99', 'media-100'])
    h.controller.abort()
    await h.pending
  })

  it('does not accept a 404 media segment as successful even when it advertises a head', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      return response('not media', '100', sq === 0 ? 200 : 404)
    }) as typeof fetch
    const h = harness(fetcher)
    await vi.advanceTimersByTimeAsync(1600)
    expect(await h.pending).toMatchObject({ code: 'adaptive-request-failed', status: 404 })
    expect(h.video).toEqual([])
    expect(h.audio).toEqual([])
  })
  it('starts two behind the probed head and paces both streams using advancing head headers', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const calls: { sq: number; track: string; at: number }[] = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'v' : 'a'
      calls.push({ sq, track, at: Date.now() - start })
      return response(`${track}${sq}`, String(100 + Math.floor((Date.now() - start) / 5000)))
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    expect(calls).toHaveLength(8)
    expect(calls.filter(call => call.track === 'v')).toEqual([
      { sq: 0, track: 'v', at: 0 }, { sq: 98, track: 'v', at: 0 },
      { sq: 99, track: 'v', at: 0 }, { sq: 100, track: 'v', at: 0 },
    ])
    expect(calls.filter(call => call.track === 'a')).toEqual([
      { sq: 0, track: 'a', at: 0 }, { sq: 98, track: 'a', at: 0 },
      { sq: 99, track: 'a', at: 0 }, { sq: 100, track: 'a', at: 0 },
    ])
    expect(h.video).toEqual(['v98', 'v99', 'v100'])
    expect(h.audio).toEqual(['a98', 'a99', 'a100'])
    await vi.advanceTimersByTimeAsync(4999)
    expect(calls).toHaveLength(8)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.slice(8)).toEqual([{ sq: 101, track: 'v', at: 5000 }, { sq: 101, track: 'a', at: 5000 }])
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.video).toEqual(['v98', 'v99', 'v100', 'v101', 'v102'])
    expect(h.audio).toEqual(['a98', 'a99', 'a100', 'a101', 'a102'])
    h.controller.abort()
    expect(await h.pending).toMatchObject({ code: 'adaptive-aborted' })
  })

  it('tracks a head jump and catches up without skipping any sq bytes', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input)), sq = Number(url.searchParams.get('sq'))
      return response(String(sq), sq === 0 ? '10' : '12')
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    expect(h.video).toEqual(['8', '9', '10', '11', '12'])
    expect(h.audio).toEqual(['8', '9', '10', '11', '12'])
    h.controller.abort()
    await h.pending
  })

  it('never starts with a negative sq when the live head is young', async () => {
    vi.useFakeTimers()
    const calls: number[] = []
    const h = harness(vi.fn(async (input: string | URL | Request) => {
      calls.push(Number(new URL(String(input)).searchParams.get('sq')))
      return response('bytes', '1')
    }) as typeof fetch)
    await flush()
    expect(calls.slice(0, 2)).toEqual([0, 0])
    expect([...calls.slice(2)].sort((a, b) => a - b)).toEqual([0, 0, 1, 1])
    h.controller.abort()
    await h.pending
  })

  it('retries the same sq at most three times before asking the owner to reconnect', async () => {
    vi.useFakeTimers()
    const calls: { track: string; sq: number }[] = []
    const h = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      calls.push({ track: url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'v' : 'a', sq: Number(url.searchParams.get('sq')) })
      return response('upstream includes PRIVATE_COOKIE https://secret.invalid/', '100', 503)
    }) as typeof fetch)
    await flush()
    expect(calls.filter(c => c.track === 'v').map(c => c.sq)).toEqual([0])
    expect(calls.filter(c => c.track === 'a').map(c => c.sq)).toEqual([0])
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.filter(c => c.track === 'v').map(c => c.sq)).toEqual([0, 0])
    expect(calls.filter(c => c.track === 'a').map(c => c.sq)).toEqual([0, 0])
    await vi.advanceTimersByTimeAsync(1000)
    const error = await h.pending
    const videoCalls = calls.filter(c => c.track === 'v').map(c => c.sq)
    const audioCalls = calls.filter(c => c.track === 'a').map(c => c.sq)
    expect(videoCalls.length === 3 || audioCalls.length === 3).toBe(true)
    expect(videoCalls.length).toBeLessThanOrEqual(3)
    expect(audioCalls.length).toBeLessThanOrEqual(3)
    expect(videoCalls.every(sq => sq === 0)).toBe(true)
    expect(audioCalls.every(sq => sq === 0)).toBe(true)
    expect(error).toMatchObject({ code: 'adaptive-request-failed', status: 503 })
    expect(String(error)).not.toMatch(/PRIVATE|https:/)
  })

  it.each([403, 410])('immediately hands HTTP %i to the owner for URL/token re-resolution', async (status) => {
    const fetcher = vi.fn(async () => response('PRIVATE_TOKEN', '100', status)) as typeof fetch
    const h = harness(fetcher)
    expect(await h.pending).toMatchObject({ code: 'adaptive-expired', status })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('cancels the other stream when one stream expires mid-run', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const h = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input)), sq = Number(url.searchParams.get('sq'))
      calls.push(`${url.searchParams.get('token')}:${sq}`)
      return response('bytes', '100', sq === 98 && url.searchParams.get('token') === 'PRIVATE_AUDIO' ? 403 : 200)
    }) as typeof fetch)
    await flush()
    expect(await h.pending).toMatchObject({ code: 'adaptive-expired', status: 403 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(calls).toHaveLength(4)
  })

  it('waits for pipe backpressure with bounded prefetch and without same-stream sq reordering', async () => {
    vi.useFakeTimers()
    const writes: string[] = []
    let release: (() => void) | undefined
    const video = new Writable({ highWaterMark: 1, write(chunk: Buffer, _encoding, callback) {
      writes.push(chunk.toString())
      release = callback
    } })
    const calls: string[] = []
    const h = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input)), sq = Number(url.searchParams.get('sq'))
      const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'v' : 'a'
      calls.push(`${track}${sq}`)
      return response(`${track}${sq}`, sq === 0 ? '10' : '12')
    }) as typeof fetch, { video })
    await flush()
    expect(writes).toEqual(['v8'])
    // Bounded prefetch starts at most two advertised segments ahead while write is blocked.
    expect(calls.filter(call => call.startsWith('v'))).toEqual(['v0', 'v8', 'v9', 'v10'])
    expect(h.audio).toEqual(['a8', 'a9', 'a10', 'a11', 'a12'])
    release!()
    await flush()
    expect(writes).toEqual(['v8', 'v9'])
    expect(calls.filter(call => call.startsWith('v'))).toEqual(['v0', 'v8', 'v9', 'v10', 'v11'])
    h.controller.abort()
    await h.pending
    release!()
  })

  it('reports pipe failures as a fixed code without exposing diagnostics', async () => {
    const video = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('https://signed.invalid/?token=PRIVATE')) } })
    const h = harness(vi.fn(async () => response('bytes')) as typeof fetch, { video })
    const error = await h.pending
    expect(error).toBeInstanceOf(AdaptivePullError)
    expect(error).toMatchObject({ code: 'adaptive-pipe-failed' })
    expect(String(error)).not.toMatch(/PRIVATE|https:/)
  })

  it('times out stalled DNS operations and gives up after three bounded requests', async () => {
    vi.useFakeTimers()
    const resolve = vi.fn(() => new Promise<string[]>(() => {}))
    const fetcher = vi.fn() as typeof fetch
    const h = harness(fetcher, { resolve, requestTimeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(1800)
    expect(await h.pending).toMatchObject({ code: 'adaptive-request-failed' })
    expect(resolve).toHaveBeenCalledTimes(6)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('cancels discovery and bounds each stalled media track to three body reads', async () => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ type: 'bytes', cancel }), {
      headers: { 'x-head-seqnum': '100' },
    })) as typeof fetch
    const h = harness(fetcher, { requestTimeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(1800)
    expect(await h.pending).toMatchObject({ code: 'adaptive-request-failed' })
    expect(fetcher).toHaveBeenCalledTimes(8)
    expect(cancel).toHaveBeenCalledTimes(8)
  })

  it('bounds streamed body bytes even without Content-Length', async () => {
    const h = harness(vi.fn(async () => response('12345')) as typeof fetch, { maxSegmentBytes: 4 })
    expect(await h.pending).toMatchObject({ code: 'adaptive-segment-too-large' })
    expect(h.video).toEqual([])
    expect(h.audio).toEqual([])
  })

  it.each(['', '-1', 'NaN', '9007199254740992'])('rejects invalid head %j without forwarding upstream body', async head => {
    const fetcher = vi.fn(async () => response('PRIVATE', head)) as typeof fetch
    const h = harness(fetcher)
    expect(await h.pending).toMatchObject({ code: 'adaptive-invalid-head' })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(h.video).toEqual([])
  })

  it.each([
    'http://r1.example.googlevideo.com/video',
    'https://googlevideo.com/video',
    'https://r1.example.googlevideo.com.evil.invalid/video',
    'https://user:PRIVATE@r1.example.googlevideo.com/video',
    'https://r1.example.googlevideo.com:8443/video',
  ])('refuses unsafe source %s before DNS or request', async videoUrl => {
    const fetcher = vi.fn() as typeof fetch
    const error = await pullAdaptive({ ...source, videoUrl }, {
      video: sink(), audio: sink(), signal: new AbortController().signal, resolve: publicDns, fetchImpl: fetcher,
    }).catch(error => error)
    expect(error).toMatchObject({ code: 'adaptive-unsafe-url' })
    expect(fetcher).not.toHaveBeenCalled()
    expect(publicDns).not.toHaveBeenCalled()
  })

  it('refuses DNS that resolves an allowlisted CDN to an invalid address', async () => {
    const fetcher = vi.fn() as typeof fetch
    const h = harness(fetcher, { resolve: async () => ['invalid-address'] })
    expect(await h.pending).toMatchObject({ code: 'adaptive-unsafe-url' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(['https://example.com/PRIVATE', 'http://r2.example.googlevideo.com/PRIVATE'])('validates redirect %s before sending a second request', async location => {
    const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location } })) as typeof fetch
    const h = harness(fetcher)
    expect(await h.pending).toMatchObject({ code: 'adaptive-unsafe-url' })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('validates each HTTPS CDN redirect and sends only fixed minimal headers', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://r2.example.googlevideo.com/video' } })) as typeof fetch
    const h = harness(fetcher)
    expect(await h.pending).toMatchObject({ code: 'adaptive-unsafe-url' })
    expect(fetcher).toHaveBeenCalledTimes(8)
    expect(publicDns).toHaveBeenCalledTimes(8)
    for (const [, init] of vi.mocked(fetcher).mock.calls) {
      expect(init).toMatchObject({ redirect: 'manual', headers: { Accept: '*/*' } })
      expect(init?.headers).toEqual({ Accept: '*/*' })
    }
  })

  it('follows a public HTTPS CDN redirect after checking its DNS', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.hostname.startsWith('r1.')) return new Response(null, {
        status: 302, headers: { location: `https://r2.example.googlevideo.com/video?sq=${url.searchParams.get('sq')}` },
      })
      return response('redirected')
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    expect(h.video).toEqual(['redirected', 'redirected', 'redirected'])
    expect(h.audio).toEqual(['redirected', 'redirected', 'redirected'])
    const dnsHosts = publicDns.mock.calls.map(call => call[0])
    expect(dnsHosts).toHaveLength(16)
    expect(dnsHosts.filter(host => host === 'r1.example.googlevideo.com')).toHaveLength(8)
    expect(dnsHosts.filter(host => host === 'r2.example.googlevideo.com')).toHaveLength(8)
    h.controller.abort()
    await h.pending
  })

  it('honours cancellation during the initial probe without retries', async () => {
    const fetcher = vi.fn(async () => new Promise<Response>(() => {})) as typeof fetch
    const h = harness(fetcher)
    h.controller.abort()
    expect(await h.pending).toMatchObject({ code: 'adaptive-aborted' })
    expect(fetcher).toHaveBeenCalledTimes(0)
  })

  it('discovers the live head from headers without reading an unused media body', async () => {
    vi.useFakeTimers()
    const probes: Array<{ read: ReturnType<typeof vi.spyOn>; cancel: ReturnType<typeof vi.spyOn> }> = []
    const h = harness(vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      if (sq === 0) {
        const probe = response('unused historical segment')
        probes.push({ read: vi.spyOn(probe.body!, 'getReader'), cancel: vi.spyOn(probe.body!, 'cancel') })
        return probe
      }
      return response(`segment-${sq}`)
    }) as typeof fetch)
    await flush()
    expect(probes).toHaveLength(2)
    for (const probe of probes) {
      expect(probe.read).not.toHaveBeenCalled()
      expect(probe.cancel).toHaveBeenCalledOnce()
    }
    expect(h.video).toEqual(['segment-98', 'segment-99', 'segment-100'])
    h.controller.abort()
    await h.pending
  })

  it('subtracts request and download latency from pacing so cadence does not drift slower than realtime', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const startedAt: { sq: number; track: string; at: number }[] = []
    const timedSource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO&dur=2.000',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO&dur=2.000',
      videoContainer: 'webm', height: 1440,
    }
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'v' : 'a'
      startedAt.push({ sq, track, at: Date.now() - start })
      // Simulate 1200ms download latency on sq=100 (head=100) so only 800ms should remain before sq=101.
      if (sq === 100) await new Promise(resolve => setTimeout(resolve, 1200))
      const head = 100 + Math.floor((Date.now() - start) / 2000)
      return response(`${track}${sq}`, String(head))
    }) as typeof fetch
    const controller = new AbortController()
    const video: string[] = [], audio: string[] = []
    const pending = pullAdaptive(timedSource, {
      video: sink(video), audio: sink(audio), signal: controller.signal,
      resolve: publicDns, fetchImpl: fetcher,
    }).catch((error: unknown) => error)
    await flush()
    // dur=2.000 starts 4 behind head (96..100 = 5 segments = 10s initial cushion).
    expect(startedAt.filter(call => call.track === 'v').map(call => call.sq)).toEqual([0, 96, 97, 98, 99, 100])
    await vi.advanceTimersByTimeAsync(1200)
    expect(video).toEqual(['v96', 'v97', 'v98', 'v99', 'v100'])
    await vi.advanceTimersByTimeAsync(799)
    expect(startedAt.some(call => call.sq === 101)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(startedAt.filter(call => call.sq === 101)).toEqual([
      { sq: 101, track: 'v', at: 2000 },
      { sq: 101, track: 'a', at: 2000 },
    ])
    controller.abort()
    await pending
  })

  it('adapts initial behind-head cushion and cadence for 1s segments via URL dur', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const calls: { sq: number; track: string; at: number }[] = []
    const lowLatencySource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO&dur=1.000',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO&dur=1.000',
      videoContainer: 'webm', height: 1440,
    }
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'v' : 'a'
      calls.push({ sq, track, at: Date.now() - start })
      return response(`${track}${sq}`, String(100 + Math.floor((Date.now() - start) / 1000)))
    }) as typeof fetch
    const controller = new AbortController()
    const video: string[] = [], audio: string[] = []
    const pending = pullAdaptive(lowLatencySource, {
      video: sink(video), audio: sink(audio), signal: controller.signal,
      resolve: publicDns, fetchImpl: fetcher,
    }).catch((error: unknown) => error)
    await flush()
    expect(video).toEqual(['v92', 'v93', 'v94', 'v95', 'v96', 'v97', 'v98', 'v99', 'v100'])
    await vi.advanceTimersByTimeAsync(999)
    expect(calls.some(call => call.sq === 101)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.filter(call => call.sq === 101)).toEqual([
      { sq: 101, track: 'v', at: 1000 },
      { sq: 101, track: 'a', at: 1000 },
    ])
    controller.abort()
    await pending
  })

  it('estimates segment duration from x-head-time-millis headers (both initial ratio and advancing deltas)', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const calls: { sq: number; at: number }[] = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      const elapsed = Date.now() - start
      calls.push({ sq, at: elapsed })
      const head = 100 + Math.floor(elapsed / 2000)
      return new Response(`seg-${sq}`, {
        status: 200,
        headers: { 'x-head-seqnum': String(head), 'x-head-time-millis': String(head * 2000) },
      })
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    // 200000 / 100 = 2000ms -> 4 segments behind head (96..100).
    expect(h.video).toEqual(['seg-96', 'seg-97', 'seg-98', 'seg-99', 'seg-100'])
    await vi.advanceTimersByTimeAsync(1999)
    expect(calls.some(call => call.sq === 101)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.video).toEqual(['seg-96', 'seg-97', 'seg-98', 'seg-99', 'seg-100', 'seg-101'])
    h.controller.abort()
    await h.pending
  })

  it('adapts segment duration from epoch-scale x-head-time-millis deltas when dur is absent', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const epochBase = 1_700_000_000_000
    const calls: { sq: number; at: number }[] = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      const elapsed = Date.now() - start
      calls.push({ sq, at: elapsed })
      const head = 100 + Math.floor(elapsed / 2000)
      return new Response(`seg-${sq}`, {
        status: 200,
        headers: { 'x-head-seqnum': String(head), 'x-head-time-millis': String(epochBase + head * 2000) },
      })
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    // Epoch ratio is out of bounds so initial cadence starts at 5000ms (98..100).
    expect(h.video).toEqual(['seg-98', 'seg-99', 'seg-100'])
    // After 5000ms, head has advanced to 102 with delta 4000ms / 2 = 2000ms.
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.video).toEqual(['seg-98', 'seg-99', 'seg-100', 'seg-101', 'seg-102'])
    await vi.advanceTimersByTimeAsync(1999)
    expect(calls.some(call => call.sq === 103)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.video).toContain('seg-103')
    h.controller.abort()
    await h.pending
  })

  it('adapts segment duration from wall-clock x-head-seqnum increments when neither dur nor x-head-time-millis is present', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      const elapsed = Date.now() - start
      const head = 100 + Math.floor(elapsed / 2000)
      return response(`seg-${sq}`, String(head))
    }) as typeof fetch
    const h = harness(fetcher)
    await flush()
    expect(h.video).toEqual(['seg-98', 'seg-99', 'seg-100'])
    // After the initial 5000ms fallback wait, head jumped by 2 (100 -> 102) so estimate shrinks to 2500ms.
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.video).toEqual(['seg-98', 'seg-99', 'seg-100', 'seg-101', 'seg-102'])
    // Next fetch happens at +2500ms (t=7500ms) instead of waiting another full 5000ms.
    await vi.advanceTimersByTimeAsync(2500)
    expect(h.video).toContain('seg-103')
    h.controller.abort()
    await h.pending
  })

  it('short-polls a not-yet-published 404 (sq > head) until available without terminating ffmpeg', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    let earlyHits = 0
    const timedSource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO&dur=2.000',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO&dur=2.000',
      videoContainer: 'webm', height: 1440,
    }
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      const elapsed = Date.now() - start
      // Delay sq=101 publication by 1500ms after the 2000ms mark (published at t=3500ms).
      const head = elapsed < 3500 ? 100 : 101
      if (sq > head) {
        earlyHits++
        return response('not published yet', String(head), 404)
      }
      return response(`seg-${sq}`, String(head), 200)
    }) as typeof fetch
    const controller = new AbortController()
    const video: string[] = [], audio: string[] = []
    const pending = pullAdaptive(timedSource, {
      video: sink(video), audio: sink(audio), signal: controller.signal,
      resolve: publicDns, fetchImpl: fetcher,
    }).catch((error: unknown) => error)
    await flush()
    expect(video).toEqual(['seg-96', 'seg-97', 'seg-98', 'seg-99', 'seg-100'])
    await vi.advanceTimersByTimeAsync(3600)
    expect(earlyHits).toBeGreaterThanOrEqual(4)
    expect(video).toEqual(['seg-96', 'seg-97', 'seg-98', 'seg-99', 'seg-100', 'seg-101'])
    expect(audio).toEqual(['seg-96', 'seg-97', 'seg-98', 'seg-99', 'seg-100', 'seg-101'])
    controller.abort()
    expect(await pending).toMatchObject({ code: 'adaptive-aborted' })
  })

  it('bounds short-polling for a permanently stuck future segment (404 with sq > head)', async () => {
    vi.useFakeTimers()
    const timedSource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO&dur=2.000',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO&dur=2.000',
      videoContainer: 'webm', height: 1440,
    }
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      return sq > 100 ? response('still unavailable', '100', 404) : response(`seg-${sq}`, '100', 200)
    }) as typeof fetch
    const controller = new AbortController()
    const video: string[] = [], audio: string[] = []
    const pending = pullAdaptive(timedSource, {
      video: sink(video), audio: sink(audio), signal: controller.signal,
      resolve: publicDns, fetchImpl: fetcher,
    }).catch((error: unknown) => error)
    await flush()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await pending).toMatchObject({ code: 'adaptive-request-failed', status: 404 })
  })

  it('prefetches advertised segments in parallel after warm-up and aborts stalled body reads via idle timeout', async () => {
    vi.useFakeTimers()
    let inflightVideo = 0
    let maxInflightVideo = 0
    let stalledOnce = false
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('probe', '100')
      if (isVideo && sq >= 99) {
        inflightVideo++
        maxInflightVideo = Math.max(maxInflightVideo, inflightVideo)
        try {
          if (sq === 100 && !stalledOnce) {
            stalledOnce = true
            await new Promise(resolve => setTimeout(resolve, 40))
            return new Response(new ReadableStream({
              type: 'bytes',
              start(controller) { controller.enqueue(new TextEncoder().encode('partial')) },
            }), { status: 200, headers: { 'x-head-seqnum': '100' } })
          }
          await new Promise(resolve => setTimeout(resolve, 40))
        } finally {
          inflightVideo--
        }
      }
      return response(`${isVideo ? 'v' : 'a'}${sq}`, '100')
    }) as typeof fetch
    const h = harness(fetcher, { requestTimeoutMs: 5000, bodyIdleTimeoutMs: 200 })
    await flush()
    await vi.advanceTimersByTimeAsync(600)
    expect(maxInflightVideo).toBeGreaterThanOrEqual(2)
    expect(h.video).toEqual(['v98', 'v99', 'v100'])
    expect(h.audio).toEqual(['a98', 'a99', 'a100'])
    h.controller.abort()
    await h.pending
  })

  it('hedges a slow live segment with a parallel backup request and cancels the slow one', async () => {
    vi.useFakeTimers()
    let slowAborted = false
    let video99Calls = 0
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('probe', '100')
      if (isVideo && sq === 99) {
        video99Calls++
        if (video99Calls === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              slowAborted = true
              reject(new DOMException('aborted', 'AbortError'))
            }, { once: true })
          })
        }
        return response('v99-hedged', '100')
      }
      return response(`${isVideo ? 'v' : 'a'}${sq}`, '100')
    }) as typeof fetch
    const h = harness(fetcher, { requestTimeoutMs: 5000, headersTimeoutMs: 4000, hedgeDelayMs: 200 })
    await flush()
    await vi.advanceTimersByTimeAsync(250)
    expect(video99Calls).toBe(2)
    expect(slowAborted).toBe(true)
    expect(h.video).toEqual(['v98', 'v99-hedged', 'v100'])
    h.controller.abort()
    await h.pending
  })

  it('proactively refreshes signed URLs before expire without interrupting the stream', async () => {
    vi.useFakeTimers()
    const baseNow = 1_700_000_000_000
    vi.setSystemTime(baseNow)
    const expiringSoon = Math.floor((baseNow + 5 * 60_000) / 1000)
    const freshExpire = Math.floor((baseNow + 6 * 3600_000) / 1000)
    const expiringSource: AdaptiveSource = {
      videoUrl: `https://r1.example.googlevideo.com/videoplayback?token=OLD_VIDEO&expire=${expiringSoon}&dur=2.000`,
      audioUrl: `https://r1.example.googlevideo.com/videoplayback?token=OLD_AUDIO&expire=${expiringSoon}&dur=2.000`,
      videoContainer: 'webm', height: 1440,
    }
    const refreshSource = vi.fn(async (): Promise<AdaptiveSource> => ({
      videoUrl: `https://r2.example.googlevideo.com/videoplayback?token=NEW_VIDEO&expire=${freshExpire}&dur=2.000`,
      audioUrl: `https://r2.example.googlevideo.com/videoplayback?token=NEW_AUDIO&expire=${freshExpire}&dur=2.000`,
      videoContainer: 'webm', height: 1440,
    }))
    const seenTokens: string[] = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const token = url.searchParams.get('token') ?? ''
      seenTokens.push(`${token}:${sq}`)
      const elapsed = Date.now() - baseNow
      const head = 100 + Math.floor(elapsed / 2000)
      return response(`${token}:${sq}`, String(head))
    }) as typeof fetch
    const controller = new AbortController()
    const video: string[] = [], audio: string[] = []
    const pending = pullAdaptive(expiringSource, {
      video: sink(video), audio: sink(audio), signal: controller.signal,
      resolve: publicDns, fetchImpl: fetcher, refreshSource,
    }).catch((error: unknown) => error)
    await flush()
    await vi.advanceTimersByTimeAsync(2000)
    expect(refreshSource).toHaveBeenCalledOnce()
    expect(seenTokens.some(entry => entry.startsWith('NEW_VIDEO:'))).toBe(true)
    expect(seenTokens.some(entry => entry.startsWith('NEW_AUDIO:'))).toBe(true)
    controller.abort()
    await pending
  })

  it('preserves StreamFailureError from safeFetch instead of wrapping it as adaptive-request-failed', async () => {
    vi.useFakeTimers()
    const proxyFailure = new StreamFailureError({ stage: 'proxy', code: 'proxy-unreachable', message: '无法连接取流代理' })
    const h = harness(vi.fn(async () => { throw proxyFailure }) as typeof fetch)
    await vi.advanceTimersByTimeAsync(2_000)
    const error = await h.pending
    expect(error).toBeInstanceOf(StreamFailureError)
    expect(error).toMatchObject({ failure: { stage: 'proxy', code: 'proxy-unreachable' } })
  })

  it('classifies direct-route DNS lookup and TLS/timeout transport failures as StreamFailureError instead of unsafe-url or generic failure', async () => {
    vi.useFakeTimers()
    // 1. OS DNS failure must surface as connect/dns-failed, NOT adaptive-unsafe-url.
    const dnsHarness = harness(vi.fn() as typeof fetch, {
      resolve: async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) },
    })
    await vi.advanceTimersByTimeAsync(2_000)
    const dnsError = await dnsHarness.pending
    expect(dnsError).toBeInstanceOf(StreamFailureError)
    expect(dnsError).toMatchObject({ failure: { stage: 'connect', code: 'dns-failed' } })

    // 2. Direct TLS cert, TLS handshake reset, and timeout preserve their exact StreamFailureError codes.
    for (const [causeCode, expectedCode] of [
      ['CERT_HAS_EXPIRED', 'tls-certificate'],
      ['ERR_TLS_HANDSHAKE_TIMEOUT', 'tls-failed'],
      ['ETIMEDOUT', 'connection-timeout'],
      ['ECONNRESET', 'connection-failed'],
    ] as const) {
      const transportHarness = harness(vi.fn(async () => {
        throw new TypeError('fetch failed', { cause: { code: causeCode } })
      }) as typeof fetch)
      await vi.advanceTimersByTimeAsync(2_000)
      const transportError = await transportHarness.pending
      expect(transportError).toBeInstanceOf(StreamFailureError)
      expect(transportError).toMatchObject({ failure: { stage: 'connect', code: expectedCode } })
    }
  })

  it('never lets a pending 404 hedge backup abort an in-flight primary download that succeeds', async () => {
    vi.useFakeTimers()
    let primaryAborted = false
    let video99Calls = 0
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('probe', '100')
      if (isVideo && sq === 99) {
        video99Calls++
        if (video99Calls === 1) {
          init?.signal?.addEventListener('abort', () => { primaryAborted = true }, { once: true })
          await new Promise<void>(resolve => setTimeout(resolve, 350))
          return response('v99-primary-complete', '100')
        }
        // Backup hits a lagging edge node returning 404 pending (sq > head) before primary finishes.
        return response('not published yet on edge', '98', 404)
      }
      return response(`${isVideo ? 'v' : 'a'}${sq}`, '100')
    }) as typeof fetch
    const h = harness(fetcher, { requestTimeoutMs: 5000, headersTimeoutMs: 4000, hedgeDelayMs: 200 })
    await flush()
    await vi.advanceTimersByTimeAsync(400)
    expect(video99Calls).toBe(2)
    expect(primaryAborted).toBe(false)
    expect(h.video).toEqual(['v98', 'v99-primary-complete', 'v100'])
    h.controller.abort()
    await h.pending
  })

  it('never lets a late primary pending 404 abort a hedged backup download that succeeds, and settles pending only when both confirm pending', async () => {
    vi.useFakeTimers()
    let backupAborted = false
    let video99Calls = 0
    let video101Calls = 0
    const start = Date.now()
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('probe', '100')
      if (isVideo && sq === 99) {
        video99Calls++
        if (video99Calls === 1) {
          // Primary returns pending AFTER backup already launched at t=200ms.
          await new Promise<void>(resolve => setTimeout(resolve, 250))
          return response('lagging primary edge', '98', 404)
        }
        init?.signal?.addEventListener('abort', () => { backupAborted = true }, { once: true })
        await new Promise<void>(resolve => setTimeout(resolve, 150))
        return response('v99-backup-complete', '100')
      }
      if (isVideo && sq === 101) {
        video101Calls++
        const elapsed = Date.now() - start
        if (elapsed < 5600) {
          // Both primary and backup slow enough to overlap and both report pending 404.
          await new Promise<void>(resolve => setTimeout(resolve, video101Calls === 1 ? 240 : 20))
          return response('not published yet', '100', 404)
        }
        return response('v101-ready', '101')
      }
      const head = Date.now() - start >= 5600 ? '101' : '100'
      return response(`${isVideo ? 'v' : 'a'}${sq}`, head)
    }) as typeof fetch
    const h = harness(fetcher, { requestTimeoutMs: 5000, headersTimeoutMs: 4000, hedgeDelayMs: 200 })
    await flush()
    await vi.advanceTimersByTimeAsync(450)
    expect(video99Calls).toBe(2)
    expect(backupAborted).toBe(false)
    expect(h.video).toEqual(['v98', 'v99-backup-complete', 'v100'])
    await vi.advanceTimersByTimeAsync(6000)
    expect(video101Calls).toBeGreaterThanOrEqual(3)
    expect(h.video).toEqual(['v98', 'v99-backup-complete', 'v100', 'v101-ready'])
    h.controller.abort()
    await h.pending
  })

  it('probes video and audio heads in parallel and starts from their safe common head without 404s when audio lags by 2 segments', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const statuses: Array<{ track: string; sq: number; status: number; at: number }> = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'video' : 'audio'
      // Simulate parallel 100ms probe latency so a sequential probe would take 200ms instead of 100ms.
      if (sq === 0) await new Promise<void>(resolve => setTimeout(resolve, 100))
      const trackHead = track === 'video' ? 102 : 100
      const status = sq === 0 ? 404 : (sq > trackHead ? 404 : 200)
      statuses.push({ track, sq, status, at: Date.now() - start })
      return response(`${track}-${sq}`, String(trackHead), status)
    }) as typeof fetch
    const progressEvents: Array<{ track: string; sq: number; head: number }> = []
    const h = harness(fetcher, {
      progress: event => { progressEvents.push({ track: event.track, sq: event.sq, head: event.head }) },
    })
    await vi.advanceTimersByTimeAsync(100)
    // Both probes launched in parallel and finished at t=100ms (no extra cold-start RTT).
    expect(statuses.filter(entry => entry.sq === 0)).toEqual([
      { track: 'video', sq: 0, status: 404, at: 100 },
      { track: 'audio', sq: 0, status: 404, at: 100 },
    ])
    // Common safe head is Math.min(102, 100) = 100 -> start = 98; ZERO media 404s on either track!
    expect(progressEvents.find(event => event.track === 'probe')).toEqual({ track: 'probe', sq: 0, head: 100 })
    const mediaRequests = statuses.filter(entry => entry.sq > 0)
    expect(mediaRequests.every(entry => entry.status === 200)).toBe(true)
    expect(h.video).toEqual(['video-98', 'video-99', 'video-100', 'video-101', 'video-102'])
    expect(h.audio).toEqual(['audio-98', 'audio-99', 'audio-100'])
    h.controller.abort()
    await h.pending
  })

  it('keeps per-track duration estimation isolated when video and audio heads skew across different probe latencies', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const calls: Array<{ track: string; sq: number; at: number }> = []
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'video' : 'audio'
      // Audio probe returns fast at t=0 (head=100); video probe returns 1200ms later (head=102).
      // Cross-track mixing would falsely compute (1200ms / 2) = 600ms segment duration!
      if (sq === 0 && track === 'video') await new Promise<void>(resolve => setTimeout(resolve, 1200))
      const elapsed = Date.now() - start
      calls.push({ track, sq, at: elapsed })
      const baseHead = track === 'video' ? 102 : 100
      return response(`${track}-${sq}`, String(baseHead))
    }) as typeof fetch
    const h = harness(fetcher)
    await vi.advanceTimersByTimeAsync(1200)
    expect(h.audio).toEqual(['audio-98', 'audio-99', 'audio-100'])
    // Audio must pace at the default 5000ms cadence (not a corrupted 600ms cadence!).
    await vi.advanceTimersByTimeAsync(4999)
    expect(calls.some(call => call.track === 'audio' && call.sq === 101)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.some(call => call.track === 'audio' && call.sq === 101)).toBe(true)
    h.controller.abort()
    await h.pending
  })

  it('preserves confirmed pending when sibling hedge leg hits round timeout, while still honoring external abort and terminal 403', async () => {
    vi.useFakeTimers()
    // Case 1: Primary returns pending 404 for sq=101 while backup hangs past round timeout;
    // round timeout must preserve pending (not burn normal retry budget) and succeed once sq=101 publishes.
    let v101Attempts = 0
    let hungBackupAborted = false
    let published101 = false
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (isVideo && sq === 101) {
        v101Attempts++
        if (v101Attempts === 1) {
          // Primary is slow enough for backup to launch, then primary confirms pending 404.
          await new Promise<void>(resolve => setTimeout(resolve, 120))
          return response('not published yet', '100', 404)
        }
        if (v101Attempts === 2) {
          // Backup hangs until the per-round timeout (300ms) aborts it.
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              hungBackupAborted = true
              reject(new DOMException('Aborted', 'AbortError'))
            }, { once: true })
          })
        }
        if (!published101) {
          // Second round (must still be attempt=0, NOT attempt=1, so hedgeDelayMs applies & normal retries aren't exhausted):
          published101 = true
          return response('v101-ready', '101')
        }
        return response('v101-ready', '101')
      }
      if (!isVideo && sq >= 101) {
        return response('not published yet', '100', 404)
      }
      return response(`${isVideo ? 'v' : 'a'}${sq}`, published101 ? '101' : '100')
    }) as typeof fetch
    const h = harness(fetcher, {
      hedgeDelayMs: 100,
      requestTimeoutMs: 300,
      headersTimeoutMs: 0,
      bodyIdleTimeoutMs: 0,
      prefetch: 0,
      network: { route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 300, stallTimeoutMs: 0, startupTimeoutMs: 0, reconnectAttempts: 1 } },
    })
    await flush()
    expect(h.video).toEqual(['v98', 'v99', 'v100'])
    // Wait for sq=101 pacing (5000ms) + round timeout (300ms) + pending poll (500ms).
    await vi.advanceTimersByTimeAsync(6200)
    expect(hungBackupAborted).toBe(true)
    // Because reconnectAttempts=1, burning normal retry budget on round timeout would have failed the puller!
    expect(h.video).toEqual(['v98', 'v99', 'v100', 'v101-ready'])
    h.controller.abort()
    expect(await h.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 2: Primary confirms pending 404, then backup hits terminal 403 -> terminal error must NOT be swallowed.
    let v101TerminalCalls = 0
    const terminalFetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (isVideo && sq === 101) {
        v101TerminalCalls++
        if (v101TerminalCalls === 1) {
          await new Promise<void>(resolve => setTimeout(resolve, 120))
          return response('not published yet', '100', 404)
        }
        await new Promise<void>(resolve => setTimeout(resolve, 50))
        return response('expired', '100', 403)
      }
      return response(`${isVideo ? 'v' : 'a'}${sq}`, '100')
    }) as typeof fetch
    const hTerm = harness(terminalFetcher, { hedgeDelayMs: 100, requestTimeoutMs: 500, headersTimeoutMs: 0, bodyIdleTimeoutMs: 0, prefetch: 0 })
    await flush()
    await vi.advanceTimersByTimeAsync(5300)
    expect(await hTerm.pending).toMatchObject({ code: 'adaptive-expired', status: 403 })
  })

  it('aligns to the first common readable sq before writing when large dual-track skew evicts naive start, and fails cleanly when no overlap exists', async () => {
    vi.useFakeTimers()
    // Case 1: Video head=120 (only 110..120 retained, <=109 evicted 404), Audio head=112 (100..112 retained).
    // With dur=2.000, behindHead=4 -> naive start=108 is evicted on video. Puller must align to sq=112 before writing anything.
    const skewedSource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO&dur=2.000',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO&dur=2.000',
      videoContainer: 'webm',
      height: 1440,
    }
    const video: string[] = []
    const audio: string[] = []
    const controller = new AbortController()
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (isVideo) {
        if (sq === 0 || sq < 110) return response('evicted', '120', 404)
        return response(`v${sq}`, '120', 200)
      }
      if (sq === 0 || sq > 112) return response('not ready', '112', 404)
      return response(`a${sq}`, '112', 200)
    }) as typeof fetch
    const pending = pullAdaptive(skewedSource, {
      video: sink(video),
      audio: sink(audio),
      signal: controller.signal,
      fetchImpl: fetcher,
      resolve: async () => ['8.8.8.8'],
      prefetch: 0,
    }).catch(error => error)
    await vi.advanceTimersByTimeAsync(200)
    expect(video[0]).toBe('v112')
    expect(audio[0]).toBe('a112')
    controller.abort()
    expect(await pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 1b: Transient edge-lag 404 on an advertised initial sq is re-read once before advancing (no segment skipped).
    let v108Hits = 0
    const vLag: string[] = []
    const aLag: string[] = []
    const lagCtrl = new AbortController()
    const lagPending = pullAdaptive(skewedSource, {
      video: sink(vLag),
      audio: sink(aLag),
      signal: lagCtrl.signal,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (sq === 0) return response('evicted', '112', 404)
        if (isVideo && sq === 108) {
          v108Hits++
          if (v108Hits === 1) return response('edge lag 404', '112', 404)
        }
        return response(`${isVideo ? 'v' : 'a'}${sq}`, '112', 200)
      }) as typeof fetch,
      resolve: async () => ['8.8.8.8'],
      prefetch: 0,
    }).catch(error => error)
    await vi.advanceTimersByTimeAsync(200)
    expect(v108Hits).toBe(2)
    expect(vLag[0]).toBe('v108')
    expect(aLag[0]).toBe('a108')
    lagCtrl.abort()
    expect(await lagPending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 2: Zero overlap (video only retains >=130, audio permanently capped at 112) -> fails cleanly with 404 and zero writes.
    const videoNoOverlap: string[] = []
    const audioNoOverlap: string[] = []
    const noOverlapCtrl = new AbortController()
    const noOverlapPending = pullAdaptive(skewedSource, {
      video: sink(videoNoOverlap),
      audio: sink(audioNoOverlap),
      signal: noOverlapCtrl.signal,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (isVideo) return sq < 130 ? response('evicted', '135', 404) : response(`v${sq}`, '135', 200)
        return sq === 0 || sq > 112 ? response('not ready', '112', 404) : response(`a${sq}`, '112', 200)
      }) as typeof fetch,
      resolve: async () => ['8.8.8.8'],
      prefetch: 0,
    }).catch(error => error)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await noOverlapPending).toMatchObject({ code: 'adaptive-request-failed', status: 404 })
    expect(videoNoOverlap).toEqual([])
    expect(audioNoOverlap).toEqual([])

    // Case 3: Advertised tip edge-lag 404 while intermediate overlap [101..103] IS readable on both tracks:
    // start=100 is evicted on video (head=104), tip sq=104 returns 404 twice, bounded overlap search recovers at sq=103!
    const vOverlap: string[] = []
    const aOverlap: string[] = []
    const overlapCtrl = new AbortController()
    const overlapPending = pullAdaptive(skewedSource, {
      video: sink(vOverlap),
      audio: sink(aOverlap),
      signal: overlapCtrl.signal,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (sq === 0) return response('evicted', '104', 404)
        if (sq === 104) return response('tip edge lag', '104', 404)
        if (isVideo && sq <= 100) return response('evicted', '104', 404)
        return response(`${isVideo ? 'v' : 'a'}${sq}`, '104', 200)
      }) as typeof fetch,
      resolve: async () => ['8.8.8.8'],
      prefetch: 0,
    }).catch(error => error)
    await vi.advanceTimersByTimeAsync(500)
    expect(vOverlap[0]).toBe('v103')
    expect(aOverlap[0]).toBe('a103')
    overlapCtrl.abort()
    expect(await overlapPending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 4: Skewed heads (fast videoHead=112, slow audioHead=104) where fast track transiently 404s on sq=104
    // while [101..103] are readable on BOTH tracks: single-point 404 on 104 (<112) must NOT prune [101..103]!
    const vSkewedTip: string[] = []
    const aSkewedTip: string[] = []
    const skewedTipCtrl = new AbortController()
    const skewedTipPending = pullAdaptive(skewedSource, {
      video: sink(vSkewedTip),
      audio: sink(aSkewedTip),
      signal: skewedTipCtrl.signal,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        const trackHead = isVideo ? '112' : '104'
        if (sq === 0) return response('evicted', trackHead, 404)
        if (isVideo && (sq <= 100 || sq === 104)) return response('single-point 404', trackHead, 404)
        if (!isVideo && sq > 104) return response('not ready', trackHead, 404)
        return response(`${isVideo ? 'v' : 'a'}${sq}`, trackHead, 200)
      }) as typeof fetch,
      resolve: async () => ['8.8.8.8'],
      prefetch: 0,
    }).catch(error => error)
    await vi.advanceTimersByTimeAsync(600)
    expect(vSkewedTip[0]).toBe('v103')
    expect(aSkewedTip[0]).toBe('a103')
    skewedTipCtrl.abort()
    expect(await skewedTipPending).toMatchObject({ code: 'adaptive-aborted' })
  })

  it('maintains independent per-track duration estimates when video and audio run at different segment cadences', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const calls: Array<{ track: string; sq: number; at: number }> = []
    const mixedCadenceSource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO&dur=2.000',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO',
      videoContainer: 'webm',
      height: 1440,
    }
    const video: string[] = []
    const audio: string[] = []
    const controller = new AbortController()
    const pending = pullAdaptive(mixedCadenceSource, {
      video: sink(video),
      audio: sink(audio),
      signal: controller.signal,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const track = url.searchParams.get('token') === 'PRIVATE_VIDEO' ? 'video' : 'audio'
        const elapsed = Date.now() - start
        calls.push({ track, sq, at: elapsed })
        // Video emits 2s header cadence; audio has NO dur param and emits 5s header cadence.
        const headers: Record<string, string> = {
          'x-head-seqnum': '100',
          ...(track === 'video' ? { 'x-head-time-millis': String(sq === 0 ? 200_000 : 200_000) } : { 'x-head-time-millis': String(500_000) }),
        }
        return new Response(`${track}-${sq}`, { status: 200, headers })
      }) as typeof fetch,
      resolve: async () => ['8.8.8.8'],
      prefetch: 0,
    }).catch(error => error)
    await flush()
    expect(video).toEqual(['video-96', 'video-97', 'video-98', 'video-99', 'video-100'])
    expect(audio).toEqual(['audio-96', 'audio-97', 'audio-98', 'audio-99', 'audio-100'])
    // Video (2s cadence) requests sq=101 at t=2000ms while audio (5s cadence) must NOT request sq=101 yet!
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls.some(call => call.track === 'video' && call.sq === 101)).toBe(true)
    expect(calls.some(call => call.track === 'audio' && call.sq === 101)).toBe(false)
    // Audio requests sq=101 at t=5000ms (independent 5s cadence).
    await vi.advanceTimersByTimeAsync(3000)
    expect(calls.some(call => call.track === 'audio' && call.sq === 101)).toBe(true)
    controller.abort()
    await pending
  })

  it('rejects HTTP 206 partial content and truncated Content-Length media responses without writing to either pipe', async () => {
    vi.useFakeTimers()
    // Case 1: HTTP 206 Partial Content is rejected (never written as a complete segment).
    const h206 = harness(vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      if (sq === 0) return response('', '100', 404)
      return new Response('partial-bytes', { status: 206, headers: { 'x-head-seqnum': '100', 'content-range': 'bytes 0-12/100' } })
    }) as typeof fetch, { prefetch: 0 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(await h206.pending).toMatchObject({ code: 'adaptive-request-failed', status: 206 })
    expect(h206.video).toEqual([])
    expect(h206.audio).toEqual([])

    // Case 2: HTTP 200 with Content-Length: 20 that truncates at 5 bytes is rejected without writing.
    const hTrunc = harness(vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      if (sq === 0) return response('', '100', 404)
      return new Response(new ReadableStream({
        type: 'bytes',
        start(stream) {
          stream.enqueue(new TextEncoder().encode('12345'))
          stream.close()
        },
      }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '20' } })
    }) as typeof fetch, { prefetch: 0 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(await hTrunc.pending).toMatchObject({ code: 'adaptive-request-failed' })
    expect(hTrunc.video).toEqual([])
    expect(hTrunc.audio).toEqual([])
  })

  it('enforces peak-aware shared maxTotalInflightBytes including multi-chunk copy peaks, rejects non-BYOB streams before read(), and preempts speculative legs', async () => {
    const encoder = new TextEncoder()
    const respondByob = (controller: ReadableByteStreamController, data: Uint8Array<ArrayBuffer>) => {
      if (controller.byobRequest?.view) {
        const view = new Uint8Array(controller.byobRequest.view.buffer, controller.byobRequest.view.byteOffset, controller.byobRequest.view.byteLength)
        const n = Math.min(view.byteLength, data.byteLength)
        view.set(data.subarray(0, n))
        controller.byobRequest.respond(n)
        return n
      }
      controller.enqueue(data)
      return data.byteLength
    }
    const makeChunkedByteStream = (parts: string[]) => {
      const encoded = parts.map(part => encoder.encode(part))
      let idx = 0
      let offset = 0
      return new ReadableStream({
        type: 'bytes',
        pull(controller) {
          if (idx >= encoded.length) { controller.close(); return }
          const current = encoded[idx]!
          const written = respondByob(controller, current.subarray(offset))
          offset += written
          if (offset >= current.byteLength) { idx++; offset = 0 }
          if (idx >= encoded.length) controller.close()
        },
      })
    }

    // Case 1: Two simultaneous required tracks (8 + 8 = 16 > 12) fail cleanly with zero writes.
    const hBoth = harness(vi.fn(async (input: string | URL | Request) => {
      const sq = Number(new URL(String(input)).searchParams.get('sq'))
      if (sq === 0) return response('', '100', 404)
      return new Response(makeChunkedByteStream(['12345678']), { status: 200, headers: { 'x-head-seqnum': '100' } })
    }) as typeof fetch, { maxSegmentBytes: 10, maxTotalInflightBytes: 12, prefetch: 0 })
    expect(await hBoth.pending).toMatchObject({ code: 'adaptive-segment-too-large' })
    expect(hBoth.video).toEqual([])
    expect(hBoth.audio).toEqual([])

    // Case 2a: Unknown-length multi-chunk BYOB responses write verified chunks directly without a 2x concat copy
    // (8B + 4B = 12B <= 14B succeeds with zero concat peak!), while known Content-Length multi-chunk BYOB reads
    // straight into one pre-allocated 8-byte buffer (8 + 4 + 1 = 13 <= 14) and succeeds.
    vi.useFakeTimers()
    const hUnknownMultiChunk = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (!isVideo) return response('abcd', '100', 200)
      return new Response(makeChunkedByteStream(['1234', '5678']), { status: 200, headers: { 'x-head-seqnum': '100' } })
    }) as typeof fetch, { maxSegmentBytes: 10, maxTotalInflightBytes: 14, prefetch: 0 })
    await flush()
    expect(hUnknownMultiChunk.video.join('')).toBe('12345678'.repeat(3))
    expect(hUnknownMultiChunk.audio.join('')).toBe('abcd'.repeat(3))
    hUnknownMultiChunk.controller.abort()
    expect(await hUnknownMultiChunk.pending).toMatchObject({ code: 'adaptive-aborted' })

    const hKnownMultiChunk = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (!isVideo) return new Response('abcd', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '4' } })
      return new Response(makeChunkedByteStream(['1234', '5678']), {
        status: 200,
        headers: { 'x-head-seqnum': '100', 'content-length': '8' },
      })
    }) as typeof fetch, { maxSegmentBytes: 10, maxTotalInflightBytes: 14, prefetch: 0 })
    await flush()
    expect(hKnownMultiChunk.video).toEqual(['12345678', '12345678', '12345678'])
    hKnownMultiChunk.controller.abort()
    expect(await hKnownMultiChunk.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 2b: Single-chunk known-length responses zero-copy wrap (8 + 4 + 1 = 13 <= 14) and succeed.
    const hSingleChunk = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      return new Response(isVideo ? '12345678' : 'abcd', {
        status: 200,
        headers: { 'x-head-seqnum': '100', 'content-length': isVideo ? '8' : '4' },
      })
    }) as typeof fetch, { maxSegmentBytes: 10, maxTotalInflightBytes: 14, prefetch: 0 })
    await flush()
    expect(hSingleChunk.video).toEqual(['12345678', '12345678', '12345678'])
    hSingleChunk.controller.abort()
    expect(await hSingleChunk.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 3: Under tight budget (16 bytes), speculative backup hedge leg holds 12 bytes,
    // then required primary needs 10 bytes (12 + 10 > 16) -> backup MUST be preempted, cancelled,
    // and freed BEFORE primary even calls reader.read() (true peak live bytes <= 16!).
    let v99Calls = 0
    let backupChunkHeld = false
    let backupAbortedByBudget = false
    let backupCancelledAt = -1
    let primaryReadStartedAt = -1
    let primaryWrittenAt = -1
    let liveBytes3 = 0
    let peakLiveBytes3 = 0
    let stepSeq = 0
    const hHedgeBudget = harness(vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (isVideo && sq === 99) {
        v99Calls++
        if (v99Calls === 1) {
          // Primary delays headers until backup is already holding 12 bytes, then uses BYOB pull() to prove
          // reader.read() is NOT even called until backup has cancelled and released its 12 bytes!
          await new Promise<void>(resolve => setTimeout(resolve, 150))
          let primaryDone = false
          return new Response(new ReadableStream({
            type: 'bytes',
            pull(controller) {
              if (primaryDone) { controller.close(); return }
              primaryDone = true
              primaryReadStartedAt = ++stepSeq
              liveBytes3 += 10
              peakLiveBytes3 = Math.max(peakLiveBytes3, liveBytes3)
              respondByob(controller, encoder.encode('1234567890'))
              controller.close()
            },
          }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '10' } })
        }
        // Speculative backup launches at t=100ms, immediately reserves 12/16 bytes, delivers 8 bytes, then stalls.
        let backupSent = false
        return new Response(new ReadableStream({
          type: 'bytes',
          pull(controller) {
            if (backupSent) return
            backupSent = true
            backupChunkHeld = true
            liveBytes3 += 12
            peakLiveBytes3 = Math.max(peakLiveBytes3, liveBytes3)
            respondByob(controller, encoder.encode('BACKUP88'))
            init?.signal?.addEventListener('abort', () => {
              backupAbortedByBudget = true
            }, { once: true })
          },
          cancel() {
            if (backupCancelledAt < 0) {
              liveBytes3 -= 12
              backupCancelledAt = ++stepSeq
            }
          },
        }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '12' } })
      }
      return new Response(isVideo ? 'vseg' : 'aseg', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '4' } })
    }) as typeof fetch, {
      maxSegmentBytes: 12,
      maxTotalInflightBytes: 16,
      hedgeDelayMs: 100,
      headersTimeoutMs: 0,
      bodyIdleTimeoutMs: 0,
      prefetch: 0,
      progress: event => {
        if (event.track === 'video' && event.sq === 99 && event.phase === 'received' && primaryWrittenAt < 0) {
          primaryWrittenAt = ++stepSeq
        }
        if (event.track === 'video' && event.sq === 99 && event.phase === 'written') {
          liveBytes3 -= 10
        }
      },
    })
    await vi.advanceTimersByTimeAsync(250)
    expect(v99Calls).toBe(2)
    expect(backupChunkHeld).toBe(true)
    expect(backupAbortedByBudget).toBe(true)
    expect(backupCancelledAt).toBeGreaterThan(0)
    expect(primaryReadStartedAt).toBeGreaterThan(backupCancelledAt)
    expect(primaryWrittenAt).toBeGreaterThan(primaryReadStartedAt)
    expect(peakLiveBytes3).toBeLessThanOrEqual(16)
    expect(hHedgeBudget.video).toEqual(['vseg', '1234567890', 'vseg'])
    hHedgeBudget.controller.abort()
    expect(await hHedgeBudget.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 4: Under tight budget (14 bytes) with prefetch=1, a required primary segment preempts
    // a speculative prefetch holding budget and waits for its reader to cancel & release BEFORE acquiring.
    let prefetch100Calls = 0
    let prefetchAborted = false
    let prefetchCancelSeq = -1
    let primary99Seq = -1
    let seq4 = 0
    const hPrefetchBudget = harness(vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (!isVideo) return new Response('a1', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '2' } })
      if (sq === 99) {
        // Required sq=99 requests 10 bytes after speculative prefetch sq=100 already reserved 8 bytes (8 + 10 > 14).
        await new Promise<void>(resolve => setTimeout(resolve, 40))
        return new Response('PRIMARY99!', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '10' } })
      }
      if (sq === 100) {
        prefetch100Calls++
        if (prefetch100Calls === 1) {
          let prefSent = false
          return new Response(new ReadableStream({
            type: 'bytes',
            pull(controller) {
              if (prefSent) return
              prefSent = true
              respondByob(controller, encoder.encode('PREF66'))
              init?.signal?.addEventListener('abort', () => {
                prefetchAborted = true
              }, { once: true })
            },
            cancel() {
              if (prefetchCancelSeq < 0) prefetchCancelSeq = ++seq4
            },
          }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '8' } })
        }
        return new Response('PROMO100', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '8' } })
      }
      return new Response('v98!', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '4' } })
    }) as typeof fetch, {
      maxSegmentBytes: 12,
      maxTotalInflightBytes: 14,
      hedgeDelayMs: 0,
      headersTimeoutMs: 0,
      bodyIdleTimeoutMs: 0,
      prefetch: 1,
      progress: event => {
        if (event.track === 'video' && event.sq === 99 && event.phase === 'received' && primary99Seq < 0) {
          primary99Seq = ++seq4
        }
      },
    })
    await vi.advanceTimersByTimeAsync(120)
    expect(prefetchAborted).toBe(true)
    expect(prefetchCancelSeq).toBeGreaterThan(0)
    expect(primary99Seq).toBeGreaterThan(prefetchCancelSeq)
    expect(prefetch100Calls).toBe(2)
    expect(hPrefetchBudget.video).toEqual(['v98!', 'PRIMARY99!', 'PROMO100'])
    hPrefetchBudget.controller.abort()
    expect(await hPrefetchBudget.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 5: Once an in-flight prefetch is promoted to required, another track's tight required allocation
    // MUST preempt only still-speculative prefetches, NEVER the promoted segment.
    let v99PromotedCalls = 0
    let v99PromotedAborted = false
    let v100SpecAborted = false
    let releaseV99!: () => void
    const hPromoted = harness(vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (!isVideo && sq === 99) {
        // Audio waits until video has promoted sq=99 AND prefetched speculative sq=100 (holding 6 + 4 = 10 bytes),
        // then audio needs 6 bytes (10 + 6 > 14): must preempt ONLY speculative v100, NOT promoted v99!
        await new Promise<void>(resolve => setTimeout(resolve, 60))
        return new Response('AUDIO6', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '6' } })
      }
      if (!isVideo) return new Response('a2', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '2' } })
      if (sq === 99) {
        v99PromotedCalls++
        let sentV99 = false
        return new Response(new ReadableStream({
          type: 'bytes',
          pull(controller) {
            if (sentV99) return
            sentV99 = true
            respondByob(controller, encoder.encode('PROMO'))
            releaseV99 = () => {
              try {
                respondByob(controller, encoder.encode('6'))
                controller.close()
              } catch { /* closed */ }
            }
            init?.signal?.addEventListener('abort', () => {
              v99PromotedAborted = true
            }, { once: true })
          },
        }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '6' } })
      }
      if (sq === 100) {
        let sentV100 = false
        return new Response(new ReadableStream({
          type: 'bytes',
          pull(controller) {
            if (sentV100) return
            sentV100 = true
            if (!v100SpecAborted) {
              respondByob(controller, encoder.encode('SPE'))
              init?.signal?.addEventListener('abort', () => {
                v100SpecAborted = true
              }, { once: true })
            } else {
              respondByob(controller, encoder.encode('SPEC'))
              controller.close()
            }
          },
        }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '4' } })
      }
      return new Response('v2', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '2' } })
    }) as typeof fetch, {
      maxSegmentBytes: 12,
      maxTotalInflightBytes: 14,
      hedgeDelayMs: 0,
      headersTimeoutMs: 0,
      bodyIdleTimeoutMs: 0,
      prefetch: 2,
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(v100SpecAborted).toBe(true)
    expect(v99PromotedAborted).toBe(false)
    expect(v99PromotedCalls).toBe(1)
    releaseV99()
    await vi.advanceTimersByTimeAsync(50)
    expect(hPromoted.video).toEqual(['v2', 'PROMO6', 'SPEC'])
    expect(hPromoted.audio).toEqual(['a2', 'AUDIO6', 'a2'])
    hPromoted.controller.abort()
    expect(await hPromoted.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 6: Concurrent reclaim waiter: cap=32, speculative backup holds 24 bytes,
    // both video AND audio simultaneously request 10 bytes (24 + 10 > 32, 10 + 10 = 20 <= 32).
    // The second track MUST wait for the in-progress reclaim instead of falsely throwing adaptive-segment-too-large!
    let v99ConcCalls = 0
    let concBackupAborted = false
    const hConcReclaim = harness(vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (isVideo && sq === 99) {
        v99ConcCalls++
        if (v99ConcCalls === 1) {
          await new Promise<void>(resolve => setTimeout(resolve, 150))
          return new Response('VIDEO_10_B', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '10' } })
        }
        let sentConcBackup = false
        return new Response(new ReadableStream({
          type: 'bytes',
          pull(controller) {
            if (sentConcBackup) return
            sentConcBackup = true
            respondByob(controller, encoder.encode('BACKUP_24_BYTES_HOLDING!'))
            init?.signal?.addEventListener('abort', () => { concBackupAborted = true }, { once: true })
          },
        }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '24' } })
      }
      if (!isVideo && sq === 99) {
        await new Promise<void>(resolve => setTimeout(resolve, 150))
        return new Response('AUDIO_10_B', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '10' } })
      }
      return new Response(isVideo ? 'v2' : 'a2', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '2' } })
    }) as typeof fetch, {
      maxSegmentBytes: 24,
      maxTotalInflightBytes: 32,
      hedgeDelayMs: 100,
      headersTimeoutMs: 0,
      bodyIdleTimeoutMs: 0,
      prefetch: 0,
    })
    await vi.advanceTimersByTimeAsync(250)
    expect(concBackupAborted).toBe(true)
    expect(hConcReclaim.video).toEqual(['v2', 'VIDEO_10_B', 'v2'])
    expect(hConcReclaim.audio).toEqual(['a2', 'AUDIO_10_B', 'a2'])
    hConcReclaim.controller.abort()
    expect(await hConcReclaim.pending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 7: Two simultaneous unknown-length BYOB initial segments (10 + 10 = 20 <= 32)
    // when maxSegmentBytes === maxTotalInflightBytes === 32 MUST both succeed AND keep peak live bytes
    // (including V8's simultaneous old+new ArrayBuffer during transfer(readLen) shrink!) strictly <= 32!
    let liveBytes7 = 0
    let peakBytes7 = 0
    let maxByobView7 = 0
    let transferShrinks7 = 0
    const origTransfer = (ArrayBuffer.prototype as ArrayBuffer & { transfer?: (newByteLength?: number) => ArrayBuffer }).transfer
    if (typeof origTransfer === 'function') {
      ;(ArrayBuffer.prototype as ArrayBuffer & { transfer?: (newByteLength?: number) => ArrayBuffer }).transfer = function (newByteLength?: number) {
        const oldLen = this.byteLength
        const targetLen = newByteLength ?? oldLen
        if (oldLen > 0 && targetLen > 0 && targetLen < oldLen && oldLen <= 32) {
          transferShrinks7++
          // V8 allocates the new backing store and copies BEFORE detaching the old buffer.
          peakBytes7 = Math.max(peakBytes7, liveBytes7 + targetLen)
          liveBytes7 = liveBytes7 - oldLen + targetLen
        }
        return origTransfer.call(this, newByteLength)
      }
    }
    try {
      const makeTrackedUnknownByteStream = (text: string) => {
        const payload = encoder.encode(text)
        let offset = 0
        return new ReadableStream({
          type: 'bytes',
          pull(controller) {
            const viewLen = controller.byobRequest?.view?.buffer.byteLength ?? 0
            if (viewLen > 0) maxByobView7 = Math.max(maxByobView7, viewLen)
            if (offset >= payload.byteLength) {
              // EOF read view is live during the read call and immediately discarded on { done: true }.
              peakBytes7 = Math.max(peakBytes7, liveBytes7 + viewLen)
              controller.close()
              controller.byobRequest?.respond(0)
              return
            }
            liveBytes7 += viewLen
            peakBytes7 = Math.max(peakBytes7, liveBytes7)
            const written = respondByob(controller, payload.subarray(offset))
            offset += written
          },
        })
      }
      const writtenEvents7: Array<{ track: string; sq: number; bytes: number }> = []
      const hUnknownPair = harness(vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (sq === 0) return response('', '100', 404)
        return new Response(makeTrackedUnknownByteStream(isVideo ? 'VID_10BYTE' : 'AUD_10BYTE'), { status: 200, headers: { 'x-head-seqnum': '100' } })
      }) as typeof fetch, {
        maxSegmentBytes: 32,
        maxTotalInflightBytes: 32,
        hedgeDelayMs: 0,
        headersTimeoutMs: 0,
        bodyIdleTimeoutMs: 0,
        prefetch: 0,
        progress: event => {
          if (event.phase === 'written') {
            liveBytes7 -= event.bytes
            writtenEvents7.push({ track: event.track, sq: event.sq, bytes: event.bytes })
          }
        },
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(hUnknownPair.video.join('')).toBe('VID_10BYTE'.repeat(3))
      expect(hUnknownPair.audio.join('')).toBe('AUD_10BYTE'.repeat(3))
      expect(writtenEvents7.filter(e => e.track === 'video').map(e => e.bytes)).toEqual([10, 10, 10])
      expect(writtenEvents7.filter(e => e.track === 'audio').map(e => e.bytes)).toEqual([10, 10, 10])
      expect(maxByobView7).toBeLessThanOrEqual(16)
      if (typeof origTransfer === 'function') expect(transferShrinks7).toBeGreaterThan(0)
      expect(peakBytes7).toBeLessThanOrEqual(32)
      hUnknownPair.controller.abort()
      expect(await hUnknownPair.pending).toMatchObject({ code: 'adaptive-aborted' })

      // Case 7b: Dual simultaneous unknown-length 12-byte segments (12 + 12 = 24 <= 32) under maxSegmentBytes = 12,
      // maxTotalInflightBytes = 32: even when the second track splits across multiple BYOB chunks (e.g. 5+7 or 10+2),
      // verified chunks write directly in order without a 2x concat allocation -> both tracks deliver all 3 segments
      // while peak live bytes stays strictly <= 32!
      liveBytes7 = 0
      peakBytes7 = 0
      const writtenEvents7b: Array<{ track: string; sq: number; bytes: number }> = []
      const hDual12 = harness(vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (sq === 0) return response('', '100', 404)
        return new Response(makeTrackedUnknownByteStream(isVideo ? 'VID_12_BYTES' : 'AUD_12_BYTES'), {
          status: 200,
          headers: { 'x-head-seqnum': '100' },
        })
      }) as typeof fetch, {
        maxSegmentBytes: 12,
        maxTotalInflightBytes: 32,
        hedgeDelayMs: 0,
        headersTimeoutMs: 0,
        bodyIdleTimeoutMs: 0,
        prefetch: 0,
        progress: event => {
          if (event.phase === 'written') {
            liveBytes7 -= event.bytes
            writtenEvents7b.push({ track: event.track, sq: event.sq, bytes: event.bytes })
          }
        },
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(hDual12.video.join('')).toBe('VID_12_BYTES'.repeat(3))
      expect(hDual12.audio.join('')).toBe('AUD_12_BYTES'.repeat(3))
      expect(writtenEvents7b.filter(e => e.track === 'video').map(e => e.bytes)).toEqual([12, 12, 12])
      expect(writtenEvents7b.filter(e => e.track === 'audio').map(e => e.bytes)).toEqual([12, 12, 12])
      expect(peakBytes7).toBeLessThanOrEqual(32)
      hDual12.controller.abort()
      expect(await hDual12.pending).toMatchObject({ code: 'adaptive-aborted' })
    } finally {
      if (typeof origTransfer === 'function') {
        ;(ArrayBuffer.prototype as ArrayBuffer & { transfer?: (newByteLength?: number) => ArrayBuffer }).transfer = origTransfer
      }
    }

    // Case 8a: Non-BYOB response stream is cancelled immediately BEFORE read()/pull() is ever invoked,
    // so an unbounded 4096-byte slab is NEVER allocated under a 20-byte hard cap.
    let nonByobPullCalled = false
    let nonByobCancelled = false
    const hNonByob = harness(vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const sq = Number(url.searchParams.get('sq'))
      const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
      if (sq === 0) return response('', '100', 404)
      if (!isVideo) return new Response('a2', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '2' } })
      return new Response(new ReadableStream({
        pull(stream) {
          nonByobPullCalled = true
          const slab = new ArrayBuffer(4096)
          const view = new Uint8Array(slab, 16, 8)
          view.set(encoder.encode('POOLED_8'))
          stream.enqueue(view)
          stream.close()
        },
        cancel() {
          nonByobCancelled = true
        },
      }, { highWaterMark: 0 }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '8' } })
    }) as typeof fetch, { maxSegmentBytes: 12, maxTotalInflightBytes: 20, prefetch: 0 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(await hNonByob.pending).toMatchObject({ code: 'adaptive-request-failed' })
    expect(nonByobCancelled).toBe(true)
    expect(nonByobPullCalled).toBe(false)
    expect(hNonByob.video).toEqual([])

    // Case 8b: BYOB byte stream reads into our exact pre-allocated unpooled ArrayBuffer(8)
    // (never retains a shared slab: written Buffer.buffer.byteLength === 8).
    const writtenBuffers: Buffer[] = []
    const pooledSource: AdaptiveSource = {
      videoUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_VIDEO',
      audioUrl: 'https://r1.example.googlevideo.com/videoplayback?token=PRIVATE_AUDIO',
      videoContainer: 'webm',
      height: 1440,
    }
    const pooledCtrl = new AbortController()
    const pooledPending = pullAdaptive(pooledSource, {
      video: new Writable({ write(chunk: Buffer, _enc, cb) { writtenBuffers.push(chunk); cb() } }),
      audio: new Writable({ write(_chunk, _enc, cb) { cb() } }),
      signal: pooledCtrl.signal,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (sq === 0) return response('', '100', 404)
        if (!isVideo) return new Response('a2', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '2' } })
        return new Response(new ReadableStream({
          type: 'bytes',
          start(stream) {
            const slab = new ArrayBuffer(4096)
            const view = new Uint8Array(slab, 16, 8)
            view.set(encoder.encode('POOLED_8'))
            stream.enqueue(view)
            stream.close()
          },
        }), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '8' } })
      }) as typeof fetch,
      resolve: async () => ['8.8.8.8'],
      maxSegmentBytes: 12,
      maxTotalInflightBytes: 20,
      prefetch: 0,
    }).catch(error => error)
    await vi.advanceTimersByTimeAsync(50)
    expect(writtenBuffers.length).toBeGreaterThan(0)
    expect(writtenBuffers[0]!.toString('utf8')).toBe('POOLED_8')
    expect(writtenBuffers[0]!.byteLength).toBe(8)
    expect(writtenBuffers[0]!.buffer.byteLength).toBe(8)
    pooledCtrl.abort()
    expect(await pooledPending).toMatchObject({ code: 'adaptive-aborted' })

    // Case 8c: Lying BYOB response claiming Content-Length: 8 while sending 9 bytes is ALWAYS rejected,
    // even when maxTotalInflightBytes === 8 (never skips EOF probe when budget is saturated).
    const makeLyingByob = () => makeChunkedByteStream(['123456789'])
    for (const [cap, expectedCode] of [[11, 'adaptive-request-failed'], [9, 'adaptive-segment-too-large'], [8, 'adaptive-segment-too-large']] as const) {
      const hLying = harness(vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const sq = Number(url.searchParams.get('sq'))
        const isVideo = url.searchParams.get('token') === 'PRIVATE_VIDEO'
        if (sq === 0) return response('', '100', 404)
        if (!isVideo) return new Response('a', { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '1' } })
        return new Response(makeLyingByob(), { status: 200, headers: { 'x-head-seqnum': '100', 'content-length': '8' } })
      }) as typeof fetch, { maxSegmentBytes: 8, maxTotalInflightBytes: cap, prefetch: 0 })
      await vi.advanceTimersByTimeAsync(2000)
      expect(await hLying.pending).toMatchObject({ code: expectedCode })
      expect(hLying.video).toEqual([])
    }
  })
})
