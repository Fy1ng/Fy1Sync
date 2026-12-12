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
