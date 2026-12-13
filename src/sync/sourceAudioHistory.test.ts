import { afterEach, expect, it, vi } from 'vitest'
import { AudioSampler } from './audioSampler'
import { AUDIO_RATE, matchAudio } from './audioMatch'
import { SourceAudioHistory } from './sourceAudioHistory'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('reads the contiguous media samples at the playhead after reordering, overlap or a backward seek', () => {
  const h = new SourceAudioHistory()
  const block = (start: number, value: number) => h.append({ start, samples: new Float32Array(AUDIO_RATE).fill(value) })
  block(11, 2)
  block(10, 1)
  block(11.5, 3)
  block(14, 4)
  expect(h.range(12, 8)).toEqual({ first: 10 * AUDIO_RATE, end: 12 * AUDIO_RATE })
  expect(h.range(15, 8)).toEqual({ first: 14 * AUDIO_RATE, end: 15 * AUDIO_RATE })
  expect(h.range(13, 8)).toBeNull()
  expect(h.copy(11.5 * AUDIO_RATE - 1, 11.5 * AUDIO_RATE + 2)).toEqual(new Float32Array([2, 3, 3]))
  h.clear()
  expect(h.range(12, 8)).toBeNull()
})

it('stitches small container PTS jitter across LL-HLS parts without losing phase or accumulating unbounded drift', () => {
  let seed = 42
  const totalSec = 14
  const reference = Float32Array.from({ length: totalSec * AUDIO_RATE }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 2 ** 31 - 1
  })
  const h = new SourceAudioHistory()
  const partSamples = Math.round(0.5 * AUDIO_RATE)
  // Alternate ±18 ms FLV/RTMP container timestamp jitter on every 0.5 s LL-HLS part.
  const jittersMs = [0, 18, -19, 17, -16, 19, -18, 15, -17, 18, -15, 16, -18, 19, -17, 16, -18, 17, -16, 18, -19, 15, -17, 18, -15, 17, -18, 16]
  for (let i = 0; i < jittersMs.length; i++) {
    const start = 100 + i * 0.5 + jittersMs[i]! / 1000
    const slice = reference.slice(i * partSamples, (i + 1) * partSamples)
    h.append({ start, samples: slice })
  }
  const range = h.range(100 + totalSec, 20)
  expect(range).toEqual({ first: 100 * AUDIO_RATE, end: (100 + totalSec) * AUDIO_RATE })
  const stitched = h.copy(range!.first, range!.end)
  // Phase continuity is preserved sample-for-sample across all 28 jittered parts.
  const match = matchAudio(stitched, reference)
  expect(match.ok).toBe(true)
  if (match.ok) {
    expect(Math.abs(match.lag)).toBeLessThan(0.001)
    expect(match.peakRatio).toBeGreaterThan(20)
  }

  // Genuine repeated packet drops exceeding 50 ms cumulative drift must resync rather than drift unboundedly.
  const drifting = new SourceAudioHistory()
  const halfSec = new Float32Array(partSamples).fill(1)
  drifting.append({ start: 10.00, samples: halfSec })
  drifting.append({ start: 10.523, samples: halfSec }) // +23 ms (stitched to 10.50)
  drifting.append({ start: 11.046, samples: halfSec }) // +46 ms vs stitched 11.00 (stitched to 11.00)
  drifting.append({ start: 11.569, samples: halfSec }) // +69 ms vs stitched 11.50 (> 50 ms -> resyncs at 11.569!)
  const afterDrift = drifting.range(12.069, 5)
  expect(afterDrift).toEqual({
    first: Math.round(11.569 * AUDIO_RATE),
    end: Math.round(12.069 * AUDIO_RATE),
  })
})

it('handles full HLS segment replacement of LL-HLS parts and nested overlapping blocks cleanly', () => {
  const h = new SourceAudioHistory()
  const half = AUDIO_RATE / 2
  // Append three 0.5 s LL-HLS parts, then supersede them with one 1.5 s full segment.
  h.append({ start: 10.0, samples: new Float32Array(half).fill(1) })
  h.append({ start: 10.515, samples: new Float32Array(half).fill(2) })
  h.append({ start: 10.985, samples: new Float32Array(half).fill(3) })
  h.append({ start: 10.0, samples: new Float32Array(half * 3).fill(9) })
  const range = h.range(11.5, 5)
  expect(range).toEqual({ first: 10 * AUDIO_RATE, end: 11.5 * AUDIO_RATE })
  expect(h.copy(10.6 * AUDIO_RATE, 10.6 * AUDIO_RATE + 3)).toEqual(new Float32Array([9, 9, 9]))

  // A shorter nested block appended after a longer block must not hide the longer block's tail in range().
  const nested = new SourceAudioHistory()
  nested.append({ start: 20.0, samples: new Float32Array(AUDIO_RATE * 3).fill(1) })
  nested.append({ start: 20.5, samples: new Float32Array(half).fill(2) })
  expect(nested.range(22.8, 5)).toEqual({ first: 20 * AUDIO_RATE, end: Math.floor(22.8 * AUDIO_RATE) })

  // A same-start quality replacement on a short (< 50 ms) block must not falsely concatenate after it.
  const tiny = new SourceAudioHistory()
  const ms40 = Math.round(0.04 * AUDIO_RATE)
  tiny.append({ start: 30.0, samples: new Float32Array(ms40).fill(1) })
  tiny.append({ start: 30.005, samples: new Float32Array(AUDIO_RATE).fill(4) })
  expect(tiny.range(31.0, 5)).toEqual({ first: 30 * AUDIO_RATE, end: 31 * AUDIO_RATE })
})

it('re-stitches out-of-order backfills without silence gaps and prevents stale jittered sub-parts from overwriting replacements', () => {
  const half = AUDIO_RATE / 2
  // 1. Reverse-order backfill (H1): [10.518, 11.018) arrives before [10.000, 10.500).
  const rev = new SourceAudioHistory()
  rev.append({ start: 10.518, samples: new Float32Array(half).fill(2) })
  rev.append({ start: 10.000, samples: new Float32Array(half).fill(1) })
  const revRange = rev.range(11.018, 5)
  expect(revRange).toEqual({
    first: Math.round(10.018 * AUDIO_RATE),
    end: Math.round(11.018 * AUDIO_RATE),
  })
  const revSamples = rev.copy(revRange!.first, revRange!.end)
  // Every single sample must be non-zero (no 18 ms zero-filled silence gap!).
  expect(revSamples.every(v => v === 1 || v === 2)).toBe(true)

  // 2. Hole-fill between two islands (H1): [9.5, 10.0) and [10.518, 11.018) + [11.018, 11.518), then [10.0, 10.5).
  const hole = new SourceAudioHistory()
  hole.append({ start: 9.500, samples: new Float32Array(half).fill(1) })
  hole.append({ start: 10.518, samples: new Float32Array(half).fill(3) })
  hole.append({ start: 11.000, samples: new Float32Array(half).fill(4) })
  hole.append({ start: 10.000, samples: new Float32Array(half).fill(2) })
  const holeRange = hole.range(11.500, 5)
  expect(holeRange).toEqual({ first: Math.round(9.5 * AUDIO_RATE), end: Math.round(11.5 * AUDIO_RATE) })
  const holeSamples = hole.copy(holeRange!.first, holeRange!.end)
  expect(holeSamples.every(v => v >= 1 && v <= 4)).toBe(true)

  // 3a. Full segment replacing jittered LL-HLS parts where last part overhung by +18 ms (H2, no successor):
  const replOnly = new SourceAudioHistory()
  replOnly.append({ start: 10.018, samples: new Float32Array(half).fill(1) })
  replOnly.append({ start: 10.500, samples: new Float32Array(half).fill(2) })
  replOnly.append({ start: 11.000, samples: new Float32Array(half).fill(3) }) // stitched to [11.018, 11.518)
  replOnly.append({ start: 10.000, samples: new Float32Array(half * 3).fill(9) })
  const replOnlyRange = replOnly.range(11.500, 5)
  expect(replOnlyRange).toEqual({ first: 10 * AUDIO_RATE, end: 11.5 * AUDIO_RATE })
  expect(replOnly.copy(10 * AUDIO_RATE, 11.5 * AUDIO_RATE).every(v => v === 9)).toBe(true)

  // 3b. Same replacement with a preceding block AND a succeeding block: predecessor anchors [10.0, 11.5)
  // and the succeeding block shifts -18 ms to close the seam seamlessly without stale overwrite.
  const repl = new SourceAudioHistory()
  repl.append({ start: 9.500, samples: new Float32Array(half).fill(7) })
  repl.append({ start: 10.018, samples: new Float32Array(half).fill(1) })
  repl.append({ start: 10.500, samples: new Float32Array(half).fill(2) })
  repl.append({ start: 11.000, samples: new Float32Array(half).fill(3) }) // stitched to [11.000, 11.500)
  repl.append({ start: 11.518, samples: new Float32Array(half).fill(4) })
  // Now shift a standalone jittered island [20.018..22.018) replaced by [20.000, 21.500) (anchors flush to successor):
  const replSucc = new SourceAudioHistory()
  replSucc.append({ start: 20.018, samples: new Float32Array(half).fill(1) })
  replSucc.append({ start: 20.500, samples: new Float32Array(half).fill(2) })
  replSucc.append({ start: 21.000, samples: new Float32Array(half).fill(3) })
  replSucc.append({ start: 21.500, samples: new Float32Array(half).fill(4) }) // stitched to [21.518, 22.018)
  replSucc.append({ start: 20.000, samples: new Float32Array(half * 3).fill(9) })
  const replSuccRange = replSucc.range(22.018, 5)
  expect(replSuccRange).toEqual({
    first: Math.round(20.018 * AUDIO_RATE),
    end: Math.round(22.018 * AUDIO_RATE),
  })
  expect(replSucc.copy(Math.round(20.018 * AUDIO_RATE), Math.round(21.518 * AUDIO_RATE)).every(v => v === 9)).toBe(true)
  expect(replSucc.copy(Math.round(21.518 * AUDIO_RATE), Math.round(22.018 * AUDIO_RATE)).every(v => v === 4)).toBe(true)

  // Verify repl [9.5..12.0] with predecessor + replacement:
  repl.append({ start: 10.000, samples: new Float32Array(half * 3).fill(9) })
  expect(repl.range(12.000, 5)).toEqual({ first: Math.round(9.5 * AUDIO_RATE), end: 12 * AUDIO_RATE })
  expect(repl.copy(10 * AUDIO_RATE, 11.5 * AUDIO_RATE).every(v => v === 9)).toBe(true)
  expect(repl.copy(11.5 * AUDIO_RATE, 12 * AUDIO_RATE).every(v => v === 4)).toBe(true)

  // 4. Short tail sub-part (<= 50 ms) inside a replaced segment must be replaced, not mistaken for a successor:
  const shortTail = new SourceAudioHistory()
  const ms1460 = Math.round(1.46 * AUDIO_RATE)
  const ms40 = Math.round(0.04 * AUDIO_RATE)
  shortTail.append({ start: 10.000, samples: new Float32Array(ms1460).fill(1) })
  shortTail.append({ start: 11.460, samples: new Float32Array(ms40).fill(2) })
  shortTail.append({ start: 10.000, samples: new Float32Array(half * 3).fill(9) })
  expect(shortTail.range(11.500, 5)).toEqual({ first: 10 * AUDIO_RATE, end: 11.5 * AUDIO_RATE })
  expect(shortTail.copy(10 * AUDIO_RATE, 11.5 * AUDIO_RATE).every(v => v === 9)).toBe(true)
})

function sourceSampler() {
  let seed = 150
  const common = Float32Array.from({ length: 17 * AUDIO_RATE }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 2 ** 31 - 1
  })
  const source = { official: new SourceAudioHistory(), commentary: new SourceAudioHistory() }
  source.official.append({ start: 100, samples: common.slice(AUDIO_RATE) })
  source.commentary.append({ start: 50, samples: common.slice(0, AUDIO_RATE * 16) })
  const video = {
    official: { currentTime: 112, playbackRate: 1.04, readyState: 4 },
    commentary: { currentTime: 62, playbackRate: 1.02, readyState: 4 },
  }
  let beforeReply = () => {}
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    postMessage({ id, a, b }: { id: number; a: Float32Array; b: Float32Array }) {
      const match = matchAudio(a, b)
      beforeReply()
      this.onmessage?.({ data: { id, match } })
    }
    terminate() {}
  })
  const sampler = new AudioSampler({ source, video: role => video[role] as HTMLVideoElement,
    revision: () => 'same-source', paused: () => false, onStatus: () => {} })
  return { sampler, source, video, onReply: (fn: () => void) => { beforeReply = fn } }
}

it('converts a content match into the residual at the current media positions even if the rates change', async () => {
  const { sampler, video, onReply } = sourceSampler()
  try {
    onReply(() => { video.official.currentTime += 0.2; video.official.playbackRate = 0.98 })
    const result = await sampler.measure({ fresh: false, windowMs: 6000, appliedOffsetSeconds: 2, signal: { aborted: false } })
    expect(result.estimate?.residualSeconds).toBeCloseTo(1.2, 3)
    expect(result.estimate?.totalOffsetSeconds).toBeCloseTo(3.2, 3)
    onReply(() => {})
    video.official.currentTime = 111.5
    video.commentary.currentTime = 63
    expect(await sampler.probeResidual()).toBeCloseTo(-0.5, 3)
  } finally { sampler.dispose() }
})

it('rejects an in-flight source match if the timeline is replaced', async () => {
  const { sampler, source, onReply } = sourceSampler()
  try {
    onReply(() => source.official.clear())
    expect(await sampler.probeResidual()).toBeNull()
  } finally { sampler.dispose() }
})

it('resumes accumulating playback-clock audio after a revision change while the buffer is empty', async () => {
  let rev = 'v1'
  let onMessage: ((event: MessageEvent<{ frame: number; a: Float32Array; b: Float32Array }>) => void) | null = null
  const audioTrack = { readyState: 'live', stop() {} }
  const makeVideo = () => ({
    paused: false,
    seeking: false,
    ended: false,
    readyState: 4,
    playbackRate: 1,
    addEventListener() {},
    removeEventListener() {},
    captureStream: () => ({
      getVideoTracks: () => [],
      getAudioTracks: () => [audioTrack],
      getTracks: () => [audioTrack],
      addEventListener() {},
      removeEventListener() {},
    }),
  })
  const videos = { official: makeVideo(), commentary: makeVideo() }
  let workerCalls = 0
  vi.stubGlobal('MediaStream', class { constructor(public tracks: unknown[]) {} })
  vi.stubGlobal('AudioContext', class {
    state = 'running'
    currentTime = 0
    destination = {}
    onstatechange: (() => void) | null = null
    audioWorklet = { addModule: async () => {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    resume = async () => {}
    close = async () => {}
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = {
      set onmessage(fn: typeof onMessage) { onMessage = fn },
      get onmessage() { return onMessage },
      close() {},
    }
    connect() {}
    disconnect() {}
  })
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    postMessage({ id }: { id: number }) {
      workerCalls++
      this.onmessage?.({ data: { id, match: { ok: true, lag: 0.02, peakRatio: 20, frames: 600 } } })
    }
    terminate() {}
  })
  const sampler = new AudioSampler({
    video: role => videos[role] as unknown as HTMLVideoElement,
    revision: () => rev,
    paused: () => false,
    onStatus: () => {},
  })
  try {
    await vi.waitFor(() => expect(onMessage).not.toBeNull())
    // Revision changes while buffer is already empty (e.g. HLS level switch right after `waiting` reset).
    rev = 'v2'
    onMessage!({ data: { frame: 0, a: new Float32Array(4096), b: new Float32Array(4096) } } as MessageEvent)
    // Subsequent contiguous blocks under v2 must be retained instead of dropped forever.
    for (let i = 0; i < 26; i++) {
      onMessage!({ data: { frame: i * 4096, a: new Float32Array(4096), b: new Float32Array(4096) } } as MessageEvent)
    }
    expect(await sampler.probeResidual()).toBeCloseTo(0.02, 3)
    expect(workerCalls).toBe(1)
  } finally {
    sampler.dispose()
  }
})
