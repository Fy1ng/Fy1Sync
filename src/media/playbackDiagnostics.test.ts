import { describe, expect, it } from 'vitest'
import {
  classifyPlaybackSmoothness,
  isNonPaintedParkedVideo,
  PlaybackDiagnostics,
  playbackBufferAt,
  type PlaybackDiagnosticInput,
} from './playbackDiagnostics'

const sample = (at: number, fields: Partial<PlaybackDiagnosticInput> = {}): PlaybackDiagnosticInput => ({
  at, currentTime: 10, paused: false, seeking: false, ended: false, readyState: 2,
  buffered: [[0, 10]], seekableStart: 0, seekableEnd: 10, playlistStart: 0, playlistEnd: 10,
  fragment: null, error: null, droppedFrames: 0, timerLateMs: 0,
  localBuffer: { state: 'ready', seconds: 10, completeSegments: 5 }, observing: true, ...fields,
})

function stalled(fields: Partial<PlaybackDiagnosticInput> = {}) {
  const diagnostics = new PlaybackDiagnostics()
  diagnostics.record('official', sample(0, fields))
  diagnostics.record('official', sample(1500, fields))
  diagnostics.startStall('official')
  return diagnostics
}

describe('bounded playback diagnostics', () => {
  it('stores at most one sample a second and keeps the latest 120 seconds per role', () => {
    const diagnostics = new PlaybackDiagnostics()
    for (let at = 0; at <= 130_000; at += 500) {
      diagnostics.record('official', sample(at, { currentTime: at / 1000 }))
      diagnostics.record('commentary', sample(at, { currentTime: 100 + at / 1000 }))
    }
    const data = diagnostics.export()
    expect(data.official.samples).toHaveLength(120)
    expect(data.commentary.samples).toHaveLength(120)
    expect(data.official.samples[0]!.at).toBe(11_000)
    expect(data.official.samples.at(-1)!.at).toBe(130_000)
    expect(data.official.samples.at(-1)!.mediaProgress).toBe(0.5)
    expect(data.commentary.samples.at(-1)!.currentTime).toBe(230)
  })

  it('expires samples across timer gaps without inventing progress', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(2000))
    diagnostics.record('official', sample(202_000, { timerLateMs: 199_500 }))
    expect(diagnostics.export().official.samples).toHaveLength(1)
    expect(diagnostics.export().official.samples[0]).toMatchObject({ at: 200_000, intervalMs: 200_000, timerLateMs: 199_500 })
  })

  it('retains the latest stall boundaries after its history falls out of the ring', () => {
    const diagnostics = stalled()
    diagnostics.record('official', sample(3500, { currentTime: 11, droppedFrames: 4 }))
    diagnostics.endStall('official')
    const stall = diagnostics.export().official.lastStall
    expect(stall).toMatchObject({ durationMs: 3500, ongoing: false,
      start: { at: 0, currentTime: 10 }, end: { at: 3500, currentTime: 11, droppedFramesDelta: 4 } })
    diagnostics.record('official', sample(150_000, { currentTime: 150 }))
    expect(diagnostics.export().official.lastStall).toEqual(stall)
    expect(diagnostics.summary('official')).toMatchObject({ durationMs: 3500, ongoing: false })
    diagnostics.reset('official')
    expect(diagnostics.summary('official')).toBeNull()
    expect(diagnostics.export().official.samples).toEqual([])
  })

  it('takes only the current buffered segment and exposes the next segment across a hole', () => {
    expect(playbackBufferAt([[0, 10], [20, 80]], 9)).toEqual({ bufferAhead: 1, bufferedStart: 0, bufferedEnd: 10, nextBufferedStart: 20 })
    expect(playbackBufferAt([[0, 10], [20, 80]], 15)).toEqual({ bufferAhead: 0, bufferedStart: null, bufferedEnd: null, nextBufferedStart: 20 })
    expect(playbackBufferAt([[0, 10], [20, 80]], 10.1).bufferAhead).toBe(0)
  })

  it('keeps the first sustained progress snapshot as the end instead of adding the confirmation wait', () => {
    const diagnostics = stalled()
    diagnostics.record('official', sample(2000, { currentTime: 10.5 }))
    diagnostics.record('official', sample(2500, { currentTime: 11 }))
    diagnostics.endStall('official')
    expect(diagnostics.export().official.lastStall).toMatchObject({ durationMs: 2000, end: { at: 2000, currentTime: 10.5 } })
  })

  it('tracks playlist and seekable progress even when retained seconds and segment counts are constant', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(0))
    diagnostics.record('official', sample(2000, { seekableEnd: 12, playlistEnd: 12 }))
    diagnostics.record('official', sample(3000, { seekableEnd: 12, playlistEnd: 12 }))
    expect(diagnostics.export().official.samples.at(-1)).toMatchObject({ seekableUnchangedMs: 1000, playlistUnchangedMs: 1000 })
  })
})

describe('evidence-based stall hints', () => {
  it('reports stalled local production only with exhausted data and unchanged edges', () => {
    const diagnostics = stalled()
    expect(diagnostics.summary('official')).toMatchObject({ category: 'production', hint: '直播数据未继续更新' })
    expect(stalled({ localBuffer: null }).summary('official')!.category).toBe('unknown')
    expect(stalled({ seekableEnd: null, playlistEnd: null }).summary('official')!.category).toBe('unknown')
  })

  it('reports local data not fetched only when a pending or failed request supports it', () => {
    expect(stalled({ seekableEnd: 20, playlistEnd: 20, fragment: { phase: 'loading', elapsedMs: 2000 } })
      .summary('official')).toMatchObject({ category: 'fetch', hint: '播放器未收到新数据' })
    expect(stalled({ seekableEnd: 20, playlistEnd: 20, error: { type: 'networkError', details: 'fragLoadError' } })
      .summary('official')!.category).toBe('fetch')
    expect(stalled({ seekableEnd: 20, playlistEnd: 20 }).summary('official')!.category).toBe('unknown')
    expect(stalled({ seekableStart: 11, seekableEnd: 20, playlistEnd: 20, fragment: { phase: 'loading', elapsedMs: 2000 } })
      .summary('official')!.category).toBe('unknown')
    expect(stalled({ seekableEnd: 30, playlistEnd: 30, fragment: { phase: 'loading', elapsedMs: 2000, start: 20, end: 22 } })
      .summary('official')!.category).toBe('unknown')
    expect(stalled({ seekableEnd: 20, playlistEnd: 20, error: { type: 'networkError', details: 'fragLoadError', ageMs: 6000 } })
      .summary('official')!.category).toBe('unknown')
  })

  it('reports data at the playhead or an unfinished append without claiming a decoding root cause', () => {
    expect(stalled({ buffered: [[0, 15]], readyState: 4 }).summary('official'))
      .toMatchObject({ category: 'playback', hint: '已收到数据但画面未更新' })
    expect(stalled({ fragment: { phase: 'loaded', elapsedMs: 2000, start: 9, end: 11 } }).summary('official')!.category).toBe('playback')
    expect(stalled({ seekableEnd: 30, playlistEnd: 30, fragment: { phase: 'loaded', elapsedMs: 2000, start: 20, end: 22 } })
      .summary('official')!.category).toBe('unknown')
    expect(stalled({ buffered: [[0, 9], [20, 80]], seekableEnd: 80, playlistEnd: 80 })
      .summary('official')!.category).toBe('unknown')
  })

  it('prioritizes a late renderer timer over apparent playback failure', () => {
    const diagnostics = stalled({ buffered: [[0, 30]], timerLateMs: 1200 })
    expect(diagnostics.summary('official')).toMatchObject({ category: 'thread', hint: '应用繁忙，未能判断' })
    diagnostics.record('official', sample(2500, { currentTime: 11 }))
    diagnostics.endStall('official')
    expect(diagnostics.summary('official')!.category).toBe('thread')
  })

  it.each([{ paused: true }, { seeking: true }, { ended: true }, { observing: false }])('excludes deliberate playback boundaries: %o', fields => {
    expect(stalled({ ...fields, buffered: [[0, 30]] }).summary('official')!.category).toBe('unknown')
  })

  it('does not classify a progressing media clock from full buffers or dropped frames alone', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(0, { buffered: [[0, 30]] }))
    diagnostics.record('official', sample(1500, { buffered: [[0, 30]], currentTime: 11.5, droppedFrames: 10 }))
    diagnostics.startStall('official')
    expect(diagnostics.summary('official')!.category).toBe('unknown')
  })
})

describe('diagnostic export allowlist', () => {
  it('omits addresses, credentials, paths and arbitrary third-party fields at every level', () => {
    const secret = 'https://private.invalid/room?token=secret'
    const input = { ...sample(1000), descriptor: { url: secret, label: 'Private room' }, cookie: 'secret-cookie',
      path: 'C:\\Users\\private\\secret', headers: { Authorization: 'secret-token' },
      fragment: { phase: 'loading' as const, elapsedMs: 50, url: secret, headers: { Cookie: 'secret' } },
      error: { type: secret, details: secret, response: { url: secret } },
      localBuffer: { state: 'ready' as const, seconds: 10, reason: secret, failure: { message: secret } },
    }
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', input)
    diagnostics.startStall('official')
    diagnostics.record('official', { ...input, at: 2500 })
    diagnostics.endStall('official')
    const data = diagnostics.export()
    const text = JSON.stringify(data)
    for (const field of ['https:', 'private', 'secret', 'Cookie', 'Authorization', 'descriptor', 'url', 'headers', 'response', 'failure', 'reason', 'path']) expect(text).not.toContain(field)
    expect(data.official.samples[0]!.at).toBe(0)
    expect(data.official.samples[0]!.error).toEqual({ type: null, details: null, ageMs: 0 })
    expect(data.official.samples[0]!.fragment).toEqual({ phase: 'loading', elapsedMs: 50, start: null, end: null, loadMs: null })
    expect(data.commentary).toEqual({ samples: [], lastStall: null })
    data.official.samples[0]!.currentTime = 900
    expect(diagnostics.export().official.samples[0]!.currentTime).toBe(10)
  })

  it('keeps known error enums and discards unexpected enum-like strings', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(0, { error: { type: 'networkError', details: 'fragLoadTimeOut' } }))
    diagnostics.record('official', sample(1000, { error: { type: 'secretRoom', details: 'accountToken' } }))
    expect(diagnostics.export().official.samples.map(item => item.error)).toEqual([
      { type: 'networkError', details: 'fragLoadTimeOut', ageMs: 0 }, { type: null, details: null, ageMs: 0 },
    ])
  })
})

describe('sub-second dropped frame accumulation', () => {
  it('accumulates all half-second dropped frames accurately across 1s saved snapshots without loss', () => {
    const diagnostics = new PlaybackDiagnostics()
    const timeline: Array<{ at: number; currentTime: number; droppedFrames: number; totalVideoFrames: number }> = [
      { at: 0, currentTime: 10.0, droppedFrames: 0, totalVideoFrames: 0 },
      { at: 500, currentTime: 10.5, droppedFrames: 4, totalVideoFrames: 30 },
      { at: 1000, currentTime: 11.0, droppedFrames: 4, totalVideoFrames: 60 },
      { at: 1500, currentTime: 11.5, droppedFrames: 9, totalVideoFrames: 90 },
      { at: 2000, currentTime: 12.0, droppedFrames: 12, totalVideoFrames: 120 },
      { at: 2500, currentTime: 12.5, droppedFrames: 12, totalVideoFrames: 150 },
      { at: 3000, currentTime: 13.0, droppedFrames: 12, totalVideoFrames: 180 },
      { at: 3500, currentTime: 13.5, droppedFrames: 15, totalVideoFrames: 210 },
      { at: 4000, currentTime: 14.0, droppedFrames: 17, totalVideoFrames: 240 },
    ]
    for (const point of timeline) {
      diagnostics.record('official', sample(point.at, {
        currentTime: point.currentTime,
        buffered: [[0, point.currentTime + 5]],
        droppedFrames: point.droppedFrames,
        totalVideoFrames: point.totalVideoFrames,
      }))
    }
    const samples = diagnostics.export().official.samples
    expect(samples.map(item => item.at)).toEqual([0, 1000, 2000, 3000, 4000])
    expect(samples.map(item => item.droppedFramesDelta)).toEqual([null, 4, 8, 0, 5])
    const summedDrops = samples.reduce((sum, item) => sum + (item.droppedFramesDelta ?? 0), 0)
    expect(summedDrops).toBe(17)
    expect(samples.map(item => item.totalVideoFramesDelta)).toEqual([null, 60, 60, 60, 60])
  })

  it('preserves prior half-second drops across null gaps and counter resets without negative deltas', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(0, { currentTime: 10, droppedFrames: 10 }))
    diagnostics.record('official', sample(500, { currentTime: 10.5, droppedFrames: 14 }))
    // Counter temporarily unavailable at the 1s boundary: the +4 from the first half-second must survive.
    diagnostics.record('official', sample(1000, { currentTime: 11.0, droppedFrames: null }))
    diagnostics.record('official', sample(1500, { currentTime: 11.5, droppedFrames: 17 }))
    // Counter resets to 1 at 2000ms: the +3 from 1500ms survives, and next drops accumulate from 1.
    diagnostics.record('official', sample(2000, { currentTime: 12.0, droppedFrames: 1 }))
    diagnostics.record('official', sample(2500, { currentTime: 12.5, droppedFrames: 3 }))
    diagnostics.record('official', sample(3000, { currentTime: 13.0, droppedFrames: 6 }))
    const samples = diagnostics.export().official.samples
    expect(samples.map(item => item.droppedFramesDelta)).toEqual([null, 4, 3, 5])
    expect(samples.every(item => item.droppedFramesDelta === null || item.droppedFramesDelta >= 0)).toBe(true)
  })
})

describe('playback smoothness discrimination', () => {
  it('distinguishes steady 30fps sources from local frame drops and media stalls', () => {
    const diagnostics = new PlaybackDiagnostics()
    // Scenario 1: Source is 30fps with zero dropped frames and steady ~33.3ms interval.
    diagnostics.record('official', sample(0, {
      currentTime: 10.0, buffered: [[0, 20]],
      droppedFrames: 0, totalVideoFrames: 0, presentedFps: 30, frameIntervalP95Ms: 34, playbackRate: 1,
    }))
    diagnostics.record('official', sample(500, {
      currentTime: 10.5, buffered: [[0, 20]],
      droppedFrames: 0, totalVideoFrames: 15, presentedFps: 30, frameIntervalP95Ms: 34, playbackRate: 1,
    }))
    diagnostics.record('official', sample(1000, {
      currentTime: 11.0, buffered: [[0, 20]],
      droppedFrames: 0, totalVideoFrames: 30, presentedFps: 30, frameIntervalP95Ms: 34, playbackRate: 1,
    }))
    expect(diagnostics.smoothness('official')).toMatchObject({ kind: 'source-low-fps', dropRate: 0 })
    expect(diagnostics.export().official.samples.at(-1)).toMatchObject({
      smoothness: 'source-low-fps',
      presentedFps: 30,
      frameIntervalP95Ms: 34,
      totalVideoFramesDelta: 30,
      droppedFramesDelta: 0,
    })

    // Scenario 2: Source is 60fps, media clock progresses normally, but local presentation drops frames.
    diagnostics.reset('official')
    diagnostics.record('official', sample(2000, {
      currentTime: 20.0, buffered: [[0, 30]],
      droppedFrames: 0, totalVideoFrames: 0, presentedFps: 60, frameIntervalP95Ms: 17, playbackRate: 1, declaredFps: 60,
    }))
    diagnostics.record('official', sample(2500, {
      currentTime: 20.5, buffered: [[0, 30]],
      droppedFrames: 9, totalVideoFrames: 30, presentedFps: 42, frameIntervalP95Ms: 49, playbackRate: 1, declaredFps: 60,
    }))
    diagnostics.record('official', sample(3000, {
      currentTime: 21.0, buffered: [[0, 30]],
      droppedFrames: 18, totalVideoFrames: 60, presentedFps: 42, frameIntervalP95Ms: 50, playbackRate: 1, declaredFps: 60,
    }))
    expect(diagnostics.smoothness('official')).toMatchObject({ kind: 'frame-drops', dropRate: 0.3 })
    expect(diagnostics.export().official.samples.at(-1)?.smoothness).toBe('frame-drops')

    // Scenario 3: Both official and commentary media clocks stall.
    diagnostics.reset('official')
    diagnostics.reset('commentary')
    for (const role of ['official', 'commentary'] as const) {
      diagnostics.record(role, sample(4000, {
        currentTime: 30.0, buffered: [[0, 40]],
        droppedFrames: 0, totalVideoFrames: 100, presentedFps: 0, playbackRate: 1,
      }))
      diagnostics.record(role, sample(5000, {
        currentTime: 30.0, buffered: [[0, 40]],
        droppedFrames: 0, totalVideoFrames: 100, presentedFps: 0, playbackRate: 1,
      }))
      expect(diagnostics.smoothness(role)?.kind).toBe('media-stalled')
      expect(diagnostics.export()[role].samples.at(-1)?.smoothness).toBe('media-stalled')
    }
  })

  it('detects silent frame drops on 60fps streams without false positives during 0.5x slow playback', () => {
    const silentDrops = classifyPlaybackSmoothness({
      at: 1000, intervalMs: 1000, sampleWindowMs: 1000, currentTime: 11, mediaProgress: 1,
      paused: false, seeking: false, ended: false, readyState: 4, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: 0, totalVideoFramesDelta: 60,
      presentedFps: 35, frameIntervalP95Ms: 48, playbackRate: 1, declaredFps: 60,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(silentDrops.kind).toBe('frame-drops')

    const slowMotion = classifyPlaybackSmoothness({
      at: 1000, intervalMs: 1000, sampleWindowMs: 1000, currentTime: 10.5, mediaProgress: 0.5,
      paused: false, seeking: false, ended: false, readyState: 4, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: 0, totalVideoFramesDelta: 30,
      presentedFps: 30, frameIntervalP95Ms: 34, playbackRate: 0.5, declaredFps: 60,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(slowMotion.kind).toBe('smooth')

    // Uniform silent frame drops: 60fps stream presenting evenly at 30fps (1x) or 37.5fps (1.25x) with 0 reported drops.
    const uniformHalfFps = classifyPlaybackSmoothness({
      at: 1000, intervalMs: 1000, sampleWindowMs: 1000, currentTime: 11, mediaProgress: 1,
      paused: false, seeking: false, ended: false, readyState: 4, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: 0, totalVideoFramesDelta: 60,
      presentedFps: 30, frameIntervalP95Ms: 33.3, playbackRate: 1, declaredFps: 60,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(uniformHalfFps.kind).toBe('frame-drops')

    const uniformCatchupDrops = classifyPlaybackSmoothness({
      at: 1000, intervalMs: 1000, sampleWindowMs: 1000, currentTime: 11.25, mediaProgress: 1.25,
      paused: false, seeking: false, ended: false, readyState: 4, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: 0, totalVideoFramesDelta: 75,
      presentedFps: 37.5, frameIntervalP95Ms: 26.7, playbackRate: 1.25, declaredFps: 60,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(uniformCatchupDrops.kind).toBe('frame-drops')

    // Steady 24fps at 0.5x has a normal 83.3ms presentation interval and must not be flagged as frame drops.
    const slow24fps = classifyPlaybackSmoothness({
      at: 1000, intervalMs: 1000, sampleWindowMs: 1000, currentTime: 10.5, mediaProgress: 0.5,
      paused: false, seeking: false, ended: false, readyState: 4, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: 0, totalVideoFramesDelta: 12,
      presentedFps: 12, frameIntervalP95Ms: 83.3, playbackRate: 0.5, declaredFps: 24,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(slow24fps.kind).toBe('source-low-fps')

    // 120fps source presenting evenly at 60fps with 0 reported drops must still be caught as frame-drops.
    const dropped120fps = classifyPlaybackSmoothness({
      at: 1000, intervalMs: 1000, sampleWindowMs: 1000, currentTime: 11, mediaProgress: 1,
      paused: false, seeking: false, ended: false, readyState: 4, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: 0, totalVideoFramesDelta: 120,
      presentedFps: 60, frameIntervalP95Ms: 16.7, playbackRate: 1, declaredFps: 120,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(dropped120fps.kind).toBe('frame-drops')

    // Declared 30fps without any actual clock or frame evidence must stay inactive rather than claiming steady playback.
    const noEvidence30fps = classifyPlaybackSmoothness({
      at: 0, intervalMs: null, sampleWindowMs: null, currentTime: 0, mediaProgress: null,
      paused: false, seeking: false, ended: false, readyState: 2, observing: true,
      bufferAhead: 5, bufferedStart: 0, bufferedEnd: 5, nextBufferedStart: null,
      seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
      playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
      fragment: null, error: null, droppedFramesDelta: null, totalVideoFramesDelta: null,
      presentedFps: null, frameIntervalP95Ms: null, playbackRate: 1, declaredFps: 30,
      timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
    })
    expect(noEvidence30fps.kind).toBe('inactive')
  })

  it('uses independent counter spans when totalFrames stops early and keeps latest() consistent with smoothness()', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(0, { currentTime: 10.0, totalVideoFrames: 0, droppedFrames: 0 }))
    diagnostics.record('official', sample(400, { currentTime: 10.4, totalVideoFrames: 48, droppedFrames: 0 }))
    // Over the full 1000ms span only 2 frames dropped while totalFrames ran at 120fps over [0, 400ms]: must stay smooth.
    diagnostics.record('official', sample(1000, { currentTime: 11.0, droppedFrames: 2 }))
    expect(diagnostics.latest('official')?.smoothness ?? diagnostics.smoothness('official')?.kind).toBe('smooth')
    expect(diagnostics.smoothness('official')?.kind).toBe('smooth')
    expect(diagnostics.export().official.samples.at(-1)?.smoothness).toBe('smooth')

    // Even minor span differences (920ms totalFrames vs 1000ms droppedFrames) must compare by rate (4.6% < 5%, not 2/40 = 5%).
    const closeSpans = classifyPlaybackSmoothness(
      {
        at: 1000, intervalMs: 1000, sampleWindowMs: 920, currentTime: 11, mediaProgress: 1,
        paused: false, seeking: false, ended: false, readyState: 4, observing: true,
        bufferAhead: 5, bufferedStart: 0, bufferedEnd: 16, nextBufferedStart: null,
        seekableStart: 0, seekableEnd: 20, seekableUnchangedMs: 0,
        playlistStart: 0, playlistEnd: 20, playlistUnchangedMs: 0,
        fragment: null, error: null, droppedFramesDelta: 2, totalVideoFramesDelta: 40,
        presentedFps: 42, frameIntervalP95Ms: 24, playbackRate: 1,
        timerLateMs: 0, localBuffer: { state: 'ready', seconds: 20, completeSegments: 10 },
      },
      { windowMs: 1000, droppedWindowMs: 1000, totalFramesWindowMs: 920 },
    )
    expect(closeSpans.dropRate).toBeCloseTo(0.046, 3)
    expect(closeSpans.kind).toBe('smooth')
  })

  it('preserves accumulated totalVideoFrames across omitted 1s saves and tracks true counter spans across null gaps', () => {
    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('official', sample(0, { currentTime: 10, totalVideoFrames: 0, droppedFrames: 0 }))
    diagnostics.record('official', sample(500, { currentTime: 10.5, totalVideoFrames: 30, droppedFrames: 0 }))
    // Omit totalVideoFrames at the 1s boundary: the 30 frames observed in [0, 500] must still be saved with span 500ms.
    diagnostics.record('official', sample(1000, { currentTime: 11.0, droppedFrames: 0 }))
    const firstSaved = diagnostics.export().official.samples[1]!
    expect(firstSaved.totalVideoFramesDelta).toBe(30)
    expect(firstSaved.sampleWindowMs).toBe(500)

    // Across a null gap from 500ms to 2500ms (2000ms), 60 frames is 30fps (source-low-fps), not 60fps.
    diagnostics.record('official', sample(1500, { currentTime: 11.5, totalVideoFrames: null, droppedFrames: 0 }))
    diagnostics.record('official', sample(2000, { currentTime: 12.0, totalVideoFrames: null, droppedFrames: 0 }))
    diagnostics.record('official', sample(2500, { currentTime: 12.5, totalVideoFrames: 90, droppedFrames: 0, presentedFps: 30 }))
    diagnostics.record('official', sample(3000, { currentTime: 13.0, totalVideoFrames: 105, droppedFrames: 0, presentedFps: 30 }))
    const recovered = diagnostics.export().official.samples.at(-1)!
    expect(recovered.totalVideoFramesDelta).toBe(75)
    expect(recovered.sampleWindowMs).toBe(2500)
    expect(recovered.smoothness).toBe('source-low-fps')
  })

  it('suppresses fake compositor-skip dropped frames on non-painted parked videos without causing a post-unhide spike', () => {
    const parked = document.createElement('span')
    parked.className = 'pip-parked'
    const video = document.createElement('video')
    parked.appendChild(video)
    expect(isNonPaintedParkedVideo(video)).toBe(true)
    parked.classList.add('is-live')
    expect(isNonPaintedParkedVideo(video)).toBe(false)

    const diagnostics = new PlaybackDiagnostics()
    diagnostics.record('commentary', sample(0, { currentTime: 10, totalVideoFrames: 0, droppedFrames: 0 }))
    diagnostics.record('commentary', sample(1000, { currentTime: 11, totalVideoFrames: 60, droppedFrames: 0 }))
    // Parked non-painted: Chromium counts ~75% of frames as dropped; diagnostics must stay smooth and clear baseline.
    diagnostics.record('commentary', sample(2000, {
      currentTime: 12, totalVideoFrames: 120, droppedFrames: null, droppedFramesSuppressed: true, presentedFps: 60,
    }))
    expect(diagnostics.smoothness('commentary')?.kind).toBe('smooth')
    // Returning to a visible host with 450 accumulated hidden drops establishes a fresh baseline with zero fake spike.
    diagnostics.record('commentary', sample(3000, {
      currentTime: 13, totalVideoFrames: 180, droppedFrames: 450, droppedFramesSuppressed: false, presentedFps: 60,
    }))
    expect(diagnostics.smoothness('commentary')?.kind).toBe('smooth')
    expect(diagnostics.export().commentary.samples.at(-1)?.droppedFramesDelta).toBeNull()
    diagnostics.record('commentary', sample(4000, {
      currentTime: 14, totalVideoFrames: 240, droppedFrames: 451, droppedFramesSuppressed: false, presentedFps: 60,
    }))
    expect(diagnostics.smoothness('commentary')?.kind).toBe('smooth')
    expect(diagnostics.export().commentary.samples.at(-1)?.droppedFramesDelta).toBe(1)
  })
})
