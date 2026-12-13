import { afterEach, describe, expect, it, vi } from 'vitest'
import { Session } from './session'
import { apiClient } from './apiClient'
import { hlsLoader } from '../media/hlsController'
import { primeMediaElement } from '../test/setup'
import type { AutoSyncRunResult } from '../sync/autoSync'
import type { FrameMeasureRequest, FrameMeasurement } from '../sync/frameHashSampler'

const originalHlsLoader = hlsLoader.load
let session: Session
afterEach(() => {
  session?.dispose()
  hlsLoader.load = originalHlsLoader
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const source = { kind: 'progressive' as const, url: 'https://example.test/source.mp4', label: '测试', input: '测试', loop: false, viaProxy: false }

async function harness(
  position = 100,
  extra?: Partial<ConstructorParameters<typeof Session>[0]>,
) {
  const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
    if (request.signal.aborted) return { samples: { official: 0, commentary: 0 }, message: '画面匹配已取消' }
    const residual = request.fresh ? 0 : 5 - request.appliedOffsetSeconds
    const total = request.appliedOffsetSeconds + residual
    return {
      samples: { official: 24, commentary: 24 },
      estimate: {
        status: 'ok',
        residualSeconds: residual,
        totalOffsetSeconds: total,
        direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
        rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
        confidence: 0.96,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 24,
        commentaryEvents: 24,
      },
    }
  })
  let mono = 10_000
  session = new Session({ measureFrames, monotonicNow: () => mono, ...extra })
  await session.loadSource('official', source)
  await session.loadSource('commentary', source)
  for (const role of ['official', 'commentary'] as const) {
    Object.defineProperty(session.engine.element(role), 'videoWidth', { configurable: true, value: 1920 })
    Object.defineProperty(session.engine.element(role), 'videoHeight', { configurable: true, value: 1080 })
    primeMediaElement(session.engine.element(role), { duration: 600, currentTime: position })
  }
  await session.setPlaying(true)
  // jsdom has no decoder clock. Advance its real test elements during settling.
  vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
    mono += ms
    for (const role of ['official', 'commentary'] as const) {
      const video = session.engine.element(role)
      primeMediaElement(video, { currentTime: video.currentTime + ms / 1000 * video.playbackRate })
    }
  })
  return {
    measureFrames,
    advance: async (ms: number) => {
      mono += ms
      await vi.advanceTimersByTimeAsync(ms)
    },
  }
}

describe('frame-matching synchronization lifecycle', () => {
  it('keeps a verified audio mapping through a peer group seek and wait, then releases it on source change', async () => {
    vi.useFakeTimers()
    const { measureFrames } = await harness()
    session.updateSettings({ recognitionMode: 'audio' })
    session.setAutoSyncEnabled(true)
    expect((await session.syncNow()).phase).toBe('done')
    const measurements = measureFrames.mock.calls.length
    expect((await session.shiftPlaybackGroup(-4)).ok).toBe(true)
    expect(session.flush().autoSync.tracking).toBe(true)
    const wait = session.beginPeerSyncWait(0.5)
    await vi.advanceTimersByTimeAsync(800)
    expect(await wait).toBe(true)
    expect(session.flush().autoSync.tracking).toBe(true)
    expect(measureFrames.mock.calls).toHaveLength(measurements)
    session.beginSourceChange('commentary')
    expect(session.flush().autoSync.tracking).toBe(false)
  })

  it('releases audio tracking on a mode switch and keeps verified frame matches on the timer', async () => {
    vi.useFakeTimers()
    await harness()
    session.updateSettings({ recognitionMode: 'audio' })
    session.setAutoSyncInterval(15)
    session.setAutoSyncEnabled(true)
    expect((await session.syncNow()).phase).toBe('done')
    expect(session.flush().autoSync.tracking).toBe(true)

    const picture = session.engine.element('official')
    primeMediaElement(picture, { currentTime: picture.currentTime + 0.35 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(picture.playbackRate).toBeLessThan(1)

    session.updateSettings({ recognitionMode: 'frame-hash' })
    expect(picture.playbackRate).toBe(1)
    expect(session.flush().autoSync.tracking).toBe(false)
    expect(session.flush().autoSync.lastResult).toBeNull()
    expect((await session.syncNow()).phase).toBe('done')
    expect(session.flush().autoSync.tracking).toBe(false)

    const scheduled = vi.spyOn(session.autoSync, 'run')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(scheduled).toHaveBeenCalledWith(expect.anything(), 'silent')
    session.updateSettings({ recognitionMode: 'audio' })
    expect(session.flush().autoSync.tracking).toBe(false)
  })

  it('keeps audio tracking locked beyond a 15 s frame scheduler interval', async () => {
    vi.useFakeTimers()
    await harness()
    session.updateSettings({ recognitionMode: 'audio' })
    session.setAutoSyncInterval(15)
    session.setAutoSyncEnabled(true)
    expect((await session.syncNow()).phase).toBe('done')
    expect(session.flush().autoSync.tracking).toBe(true)

    const scheduled = vi.spyOn(session.autoSync, 'run')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(scheduled).not.toHaveBeenCalled()
    expect(session.flush().autoSync.tracking).toBe(true)
  })

  it('pauses auto-switch commentary in audio mode without erasing the saved setting and restores on return', async () => {
    vi.useFakeTimers()
    const checkScene = vi.fn(async () => ({ status: 'diverged' as const }))
    const { advance } = await harness(100, { checkScene })
    session.setAutoSwitchCommentary(true)
    session.updateSettings({ recognitionMode: 'audio' })
    expect(session.flush().settings.autoSwitchCommentary).toBe(true)
    expect((await session.syncNow()).phase).toBe('done')
    await advance(3_000)
    expect(checkScene).not.toHaveBeenCalled()
    expect(session.flush().autoSwitchedToCommentary).toBe(false)

    // Returning to frame-hash preserves the saved toggle and resumes scene checks once aligned.
    session.updateSettings({ recognitionMode: 'frame-hash' })
    expect(session.flush().settings.autoSwitchCommentary).toBe(true)
    expect((await session.syncNow()).phase).toBe('done')
    await advance(2_000)
    expect(checkScene).toHaveBeenCalled()
  })

  it('releases audio drift rate ownership cleanly when manual offset takes over', async () => {
    vi.useFakeTimers()
    await harness()
    session.updateSettings({ recognitionMode: 'audio' })
    session.setAutoSyncEnabled(true)
    expect((await session.syncNow()).phase).toBe('done')
    const picture = session.engine.element('official')
    primeMediaElement(picture, { currentTime: picture.currentTime + 0.35 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(picture.playbackRate).toBeLessThan(1)
    expect(session.rateArbiter.snapshot().activePriority.official).toBe('local-nudge')

    await session.applyOffset(2)
    expect(session.flush().autoSync.tracking).toBe(false)
    expect(picture.playbackRate).toBe(1)
    expect(session.rateArbiter.snapshot().localNudge.official).toBe(1)
  })

  it('clears the audio drift lock on disabling autoSyncEnabled and does not block live drift when disabled', async () => {
    vi.useFakeTimers()
    const { advance } = await harness(100)
    session.updateSettings({ recognitionMode: 'audio', liveAutoDriftCatchup: true })
    session.setAutoSyncEnabled(false)

    // 1. Manual audio align with autoSyncEnabled=false must not leave a dormant lock.
    expect((await session.syncNow()).phase).toBe('done')
    expect(session.flush().autoSync.tracking).toBe(false)
    const driftRef = (session as unknown as { drift: { locked: boolean } }).drift
    expect(driftRef.locked).toBe(false)

    // 2. Enable autoSyncEnabled, lock audio tracking, then turn it back off -> lock clears cleanly.
    session.setAutoSyncEnabled(true)
    expect((await session.syncNow()).phase).toBe('done')
    expect(session.flush().autoSync.tracking).toBe(true)
    expect(driftRef.locked).toBe(true)

    session.setAutoSyncEnabled(false)
    expect(session.flush().autoSync.tracking).toBe(false)
    expect(driftRef.locked).toBe(false)

    // Live streams behind safe target must be allowed to enter liveDrift catchup once disabled.
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    let posO = 190
    let posC = 190
    let tail = 200
    for (const [el, pos] of [[official, posO], [commentary, posC]] as const) {
      primeMediaElement(el, { duration: Infinity, seekableStart: 40, seekableEnd: tail, currentTime: pos })
    }
    let sawLiveDrift = false
    for (let step = 0; step < 30; step++) {
      tail += 0.5
      posO += official.playbackRate * 0.5
      posC += commentary.playbackRate * 0.5
      primeMediaElement(official, { duration: Infinity, seekableStart: 40, seekableEnd: tail, currentTime: posO })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 40, seekableEnd: tail, currentTime: posC })
      await advance(500)
      if (official.playbackRate > 1.01 && commentary.playbackRate > 1.01) {
        sawLiveDrift = true
        break
      }
    }
    expect(sawLiveDrift).toBe(true)
  })

  it('keeps carried audio offset within 60 s across a near-limit commentary stall and recovery', async () => {
    vi.useFakeTimers()
    const { advance } = await harness(100, {
      measureFrames: vi.fn(async request => {
        const residual = request.fresh ? 0 : 59.9 - request.appliedOffsetSeconds
        const total = request.appliedOffsetSeconds + residual
        return {
          samples: { official: 24, commentary: 24 },
          estimate: {
            status: 'ok' as const,
            residualSeconds: residual,
            totalOffsetSeconds: total,
            direction: 'official' as const,
            rewindSeconds: Math.abs(total),
            confidence: 0.96,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 24,
            commentaryEvents: 24,
          },
        }
      }),
    })
    session.updateSettings({ recognitionMode: 'audio' })
    session.setAutoSyncEnabled(true)
    session.setSeekThreshold(0.5)
    expect((await session.syncNow()).phase).toBe('done')
    expect(session.flush().offsetSeconds).toBeCloseTo(59.9, 1)

    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    let posO = official.currentTime
    let posC = commentary.currentTime
    await advance(500)

    // Commentary stalls 0.35 s, then resumes while ContinuousSync slows official back into alignment.
    posO += 0.5
    posC += 0.15
    primeMediaElement(official, { currentTime: posO })
    primeMediaElement(commentary, { currentTime: posC })
    await advance(500)
    expect(official.playbackRate).toBeLessThan(1)

    for (let step = 0; step < 45; step++) {
      posO += official.playbackRate * 0.5
      posC += 0.5
      primeMediaElement(official, { currentTime: posO })
      primeMediaElement(commentary, { currentTime: posC })
      await advance(500)
    }
    expect(official.playbackRate).toBe(1)
    expect(Math.abs(session.flush().offsetSeconds)).toBeLessThanOrEqual(60)
    expect(Math.abs(session.flush().requestedOffsetSeconds)).toBeLessThanOrEqual(60)
    expect(session.flush().offsetSeconds).toBeCloseTo(59.9, 1)
  })

  it.each([false, true])('holds both playheads during manual seek and respects a later user pause: %s', async userPauses => {
    await harness()
    const original = session.engine.seek.bind(session.engine)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      await pending
      return original(role, target)
    })
    const run = session.syncNow()
    for (let index = 0; index < 20; index++) await Promise.resolve()
    for (const role of ['official', 'commentary'] as const) expect(session.engine.element(role).paused).toBe(true)
    if (userPauses) await session.setPlaying(false)
    release()
    const result = await run
    for (const role of ['official', 'commentary'] as const) expect(session.engine.element(role).paused).toBe(userPauses)
    expect(result.phase).toBe(userPauses ? 'failed' : 'done')
  })

  it('restores the original playback state when a manual seek throws synchronously', async () => {
    await harness()
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(() => { throw new Error('seek failed') })
    expect((await session.syncNow()).failure?.kind).toBe('seek-failed')
    for (const role of ['official', 'commentary'] as const) expect(session.engine.element(role).paused).toBe(false)
  })

  it('invalidates a running measurement when frame-hash region settings change', async () => {
    const h = await harness()
    let finish!: () => void
    const started = new Promise<void>(resolve => {
      h.measureFrames.mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>(done => { finish = done })
        return { samples: { official: 0, commentary: 0 }, message: '画面匹配已取消' }
      })
    })
    const seek = vi.spyOn(session.engine, 'seek')
    const pending = session.measureOnce()
    await started
    session.updateSettings({ frameHashRegions: { official: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, commentary: { x: 0, y: 0, w: 1, h: 1 } } })
    finish()
    expect((await pending).failure?.kind).toBe('cancelled')
    expect(seek).not.toHaveBeenCalled()
    expect(session.profileFor('official')).toBeNull()
  })

  it('does not apply an offset when frame matching cannot find common frames and recovers on fresh evidence', async () => {
    const h = await harness()
    const seek = vi.spyOn(session.engine, 'seek')
    h.measureFrames.mockResolvedValueOnce({ samples: { official: 10, commentary: 10 }, message: '尚未找到共同画面' })
    const result = await session.syncNow()
    expect(result.failure?.kind).toBe('frame-match')
    expect(result.applied).toBe(false)
    expect(seek).not.toHaveBeenCalled()

    const recovered = await session.syncNow()
    expect(recovered.phase).toBe('done')
    expect(recovered.applied).toBe(true)
    expect(session.flush().notices[0]?.text).toBe('已自动对齐')
  })

  it('ignores a cancelled sampling window that finishes late', async () => {
    const h = await harness()
    await session.measureOnce()
    let finish!: () => void
    const started = new Promise<void>(resolve => {
      h.measureFrames.mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>(done => { finish = done })
        return { samples: { official: 5, commentary: 5 }, message: '尚未找到共同画面' }
      })
    })
    const pending = session.syncNow()
    await started
    session.cancelAutoSync()
    finish()
    expect((await pending).failure?.kind).toBe('cancelled')
    expect(session.flush().autoSync.authorized).toBe(false)
  })

  it('writes actual partial rewind on buffer-limit and preserves the requested target', async () => {
    await harness(2)
    const result = await session.syncNow()
    expect(result.failure?.kind).toBe('buffer-limit')
    expect(session.flush()).toMatchObject({ appliedRewind: { official: 2, commentary: 0 }, requestedOffsetSeconds: 5 })
    expect(session.engine.element('official').currentTime).toBe(0)
  })

  it('writes scheduled results back, so repeating the same manual offset cannot undo them', async () => {
    vi.useFakeTimers()
    await harness()
    session.setAutoSyncInterval(15)
    session.setAutoSyncEnabled(true)
    await vi.advanceTimersByTimeAsync(15_500)
    expect(session.flush().appliedRewind.official).toBe(5)
    const before = session.engine.element('official').currentTime
    await session.applyOffset(5)
    expect(session.engine.element('official').currentTime).toBe(before)
    expect(session.flush().autoSync.authorized).toBe(false)
  })

  it('discards a stale run result after a source replacement and restores rates before replacement', async () => {
    await harness()
    let finish!: (result: AutoSyncRunResult) => void
    vi.spyOn(session.autoSync, 'run').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = session.syncNow()
    session.engine.element('official').playbackRate = 0.95
    session.engine.element('commentary').playbackRate = 1.05
    await session.loadSource('official', { ...source, url: 'https://example.test/new.mp4' })
    expect(session.engine.element('official').playbackRate).toBe(1)
    expect(session.engine.element('commentary').playbackRate).toBe(1)
    finish({ applied: true, appliedRewind: { official: 22, commentary: 0 } } as AutoSyncRunResult)
    await pending
    expect(session.flush().appliedRewind.official).toBe(0)
  })

  it('preserves auto-sync authorization and safe live headroom across linked catch-up after syncNow', async () => {
    await harness(100)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')

    const aligned = await session.syncNow()
    expect(aligned.phase).toBe('done')
    expect(aligned.applied).toBe(true)
    expect(session.flush().autoSync.authorized).toBe(true)
    const offsetBefore = session.flush().offsetSeconds
    // Place both aligned playheads on live windows where commentary lags its safe target (117) by 12 s.
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 180 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 120, currentTime: 105 })

    // Linked catch-up jumps both forward +12 s together while keeping offset and authorization intact.
    expect(await session.syncPlaybackToLive('official')).toBe(true)
    expect(official.currentTime).toBeCloseTo(192, 2)
    expect(commentary.currentTime).toBeCloseTo(117, 2)
    expect(session.flush().offsetSeconds).toBeCloseTo(offsetBefore, 2)
    expect(session.flush().autoSync.authorized).toBe(true)
    // Calling again at the safe target is a no-op instead of pushing into the 3 s safety buffer.
    expect(await session.syncPlaybackToLive('official')).toBe(false)
  })
})

describe('auto-align live-lag recovery prompt and one-click retry', () => {
  async function liveHarness(options: {
    official: { start: number; end: number; current: number }
    commentary: { start: number; end: number; current: number }
    measureFrames: (request: FrameMeasureRequest) => Promise<FrameMeasurement>
  }) {
    let mono = 10_000
    session = new Session({ measureFrames: options.measureFrames, monotonicNow: () => mono })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    for (const role of ['official', 'commentary'] as const) {
      const cfg = options[role]
      Object.defineProperty(session.engine.element(role), 'videoWidth', { configurable: true, value: 1920 })
      Object.defineProperty(session.engine.element(role), 'videoHeight', { configurable: true, value: 1080 })
      primeMediaElement(session.engine.element(role), {
        duration: Infinity,
        seekableStart: cfg.start,
        seekableEnd: cfg.end,
        currentTime: cfg.current,
      })
    }
    await session.setPlaying(true)
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      mono += ms
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        const cfg = options[role]
        primeMediaElement(video, {
          duration: Infinity,
          seekableStart: cfg.start,
          seekableEnd: Math.max(cfg.end, video.currentTime + ms / 1000 * video.playbackRate),
          currentTime: video.currentTime + ms / 1000 * video.playbackRate,
        })
      }
    })
  }

  function okEstimate(residual: number, appliedOffset: number): FrameMeasurement {
    const total = appliedOffset + residual
    return {
      samples: { official: 24, commentary: 24 },
      estimate: {
        status: 'ok',
        residualSeconds: residual,
        totalOffsetSeconds: total,
        direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
        rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
        confidence: 0.96,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 24,
        commentaryEvents: 24,
      },
    }
  }

  it('offers align-live-lag recovery when >60s failure has commentary live lag, then syncs both to live and aligns', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      if (call === 1) {
        return {
          samples: { official: 120, commentary: 120 },
          reason: 'offset-out-of-range',
          measuredResidualSeconds: 75,
          measuredOffsetSeconds: 75,
          message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新',
        }
      }
      const residual = request.fresh ? 0 : 12 - request.appliedOffsetSeconds
      return okEstimate(residual, request.appliedOffsetSeconds)
    })
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 160, current: 100 },
      measureFrames,
    })

    const failed = await session.syncNow()
    expect(failed.failure?.kind).toBe('frame-match')
    const recovery = session.flush().playbackRecovery
    expect(recovery).toMatchObject({
      kind: 'align-live-lag',
      reason: 'offset-out-of-range',
      gapSeconds: 75,
    })
    expect(recovery?.kind === 'align-live-lag' ? recovery.behindSeconds : 0).toBeCloseTo(57, 1)

    const recovered = await session.syncLiveAndAlign()
    expect(recovered.phase).toBe('done')
    expect(recovered.applied).toBe(true)
    expect(measureFrames.mock.calls[1]![0].windowMs).toBeGreaterThanOrEqual(75_000)
    expect(session.engine.element('commentary').currentTime).toBeGreaterThanOrEqual(156.5)
    expect(session.flush().offsetSeconds).toBeCloseTo(12, 1)
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('does not offer align-live-lag when >60s failure occurs with both streams already at live edge or wrong side lagging', async () => {
    const measureFrames = vi.fn(async (): Promise<FrameMeasurement> => ({
      samples: { official: 120, commentary: 120 },
      reason: 'offset-out-of-range',
      measuredResidualSeconds: 75,
      measuredOffsetSeconds: 75,
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新',
    }))
    // Official is ahead by +75 s AND official itself is behind live (commentary already at live edge).
    // Syncing to live would make the gap worse (+95 s), so no live-sync recovery prompt should be offered.
    await liveHarness({
      official: { start: 100, end: 200, current: 177 },
      commentary: { start: 50, end: 150, current: 147 },
      measureFrames,
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('absorbs unilateral commentary live lag directly during syncNow instead of hitting buffer-limit', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      if (call === 1) return okEstimate(45, request.appliedOffsetSeconds)
      return okEstimate(0, request.appliedOffsetSeconds)
    })
    // Official only has 10 s rewind buffer; commentary lagged 40 s behind its safe live target (147).
    await liveHarness({
      official: { start: 187, end: 200, current: 197 },
      commentary: { start: 80, end: 150, current: 107 },
      measureFrames,
    })

    const result = await session.syncNow()
    expect(result.phase).toBe('done')
    expect(result.failure).toBeNull()
    expect(session.engine.element('commentary').currentTime).toBeGreaterThanOrEqual(146.5)
    expect(session.flush().appliedRewind.official).toBeCloseTo(5, 1)
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('offers align-live-lag on buffer-limit when shared live lag prevents automatic absorption, then syncs both to live and retries', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      if (call === 1) return okEstimate(45, request.appliedOffsetSeconds)
      const residual = request.fresh ? 0 : 5 - request.appliedOffsetSeconds
      return okEstimate(residual, request.appliedOffsetSeconds)
    })
    // Both streams share 40 s live lag (e.g. after pause/linked rewind) so autoSync preserves shared lag;
    // official only has 10 s remaining rewind buffer before start=147.
    await liveHarness({
      official: { start: 147, end: 200, current: 157 },
      commentary: { start: 80, end: 150, current: 107 },
      measureFrames,
    })

    const failed = await session.syncNow()
    expect(failed.failure?.kind).toBe('buffer-limit')
    expect(session.flush()).toMatchObject({
      appliedRewind: { official: 10, commentary: 0 },
      requestedOffsetSeconds: 45,
      playbackRecovery: {
        kind: 'align-live-lag',
        reason: 'buffer-limit',
      },
    })

    // Clicking syncLiveAndAlign ignores the partial alignment, jumps BOTH streams to safe live targets, and retries.
    const recovered = await session.syncLiveAndAlign()
    expect(recovered.phase).toBe('done')
    expect(recovered.applied).toBe(true)
    expect(session.engine.element('commentary').currentTime).toBeGreaterThanOrEqual(146.5)
    expect(session.flush().offsetSeconds).toBeCloseTo(5, 1)
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('does not offer align-live-lag on buffer-limit when peer is already at live edge', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> =>
      okEstimate(25, request.appliedOffsetSeconds))
    // Natural 25 s delay: official only has 10 s buffer, commentary is ALREADY at safe live target (147).
    await liveHarness({
      official: { start: 187, end: 200, current: 197 },
      commentary: { start: 80, end: 150, current: 147 },
      measureFrames,
    })

    const failed = await session.syncNow()
    expect(failed.failure?.kind).toBe('buffer-limit')
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('offers align-live-lag on no-match failure when a live stream lags behind live edge and supports dismiss', async () => {
    const measureFrames = vi.fn(async (): Promise<FrameMeasurement> => ({
      samples: { official: 120, commentary: 120 },
      reason: 'no-match',
      message: '未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）',
    }))
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 0, end: 200, current: 110 },
      measureFrames,
    })

    await session.syncNow()
    expect(session.flush().playbackRecovery).toMatchObject({
      kind: 'align-live-lag',
      reason: 'no-match',
    })
    session.dismissPlaybackRecovery()
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('aborts syncLiveAndAlign cleanly without launching syncNow when cancelled mid-live-seek', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> =>
      okEstimate(0, request.appliedOffsetSeconds))
    await liveHarness({
      official: { start: 100, end: 200, current: 199.5 },
      commentary: { start: 50, end: 160, current: 100 },
      measureFrames,
    })
    const originalSeek = session.engine.seek.bind(session.engine)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      await held
      return originalSeek(role, target)
    })

    const running = session.syncLiveAndAlign()
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(session.flush().liveSyncingForAlign).toBe(true)
    session.cancelAutoSync()
    release()
    const result = await running
    expect(result.failure?.kind).toBe('cancelled')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().liveSyncingForAlign).toBe(false)
  })

  it('waits for an in-flight live seek before applying a manual offset so the manual offset uses the post-live baseline', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> =>
      okEstimate(0, request.appliedOffsetSeconds))
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 160, current: 100 },
      measureFrames,
    })
    // Official already carries 10 s rewind (at 187).
    await session.applyOffset(10)
    expect(session.engine.element('official').currentTime).toBeCloseTo(187, 2)

    const originalSeek = session.engine.seek.bind(session.engine)
    let releaseOfficial!: () => void
    const heldOfficial = new Promise<void>(resolve => { releaseOfficial = resolve })
    let releaseCommentary!: () => void
    const heldCommentary = new Promise<void>(resolve => { releaseCommentary = resolve })
    let interceptLive = true
    vi.spyOn(session.engine, 'seek').mockImplementation(async (role, target) => {
      if (interceptLive && role === 'official' && target > 194) {
        await heldOfficial
        return originalSeek(role, target)
      }
      if (interceptLive && role === 'commentary' && target > 150) {
        await heldCommentary
        return originalSeek(role, target)
      }
      return originalSeek(role, target)
    })

    const running = session.syncLiveAndAlign()
    for (let i = 0; i < 10; i++) await Promise.resolve()
    // While official's live seek has NOT settled yet, user applies manual offset +10 s.
    const manual = session.applyOffset(10)
    interceptLive = false
    releaseOfficial()
    releaseCommentary()
    const [result] = await Promise.all([running, manual])
    expect(result.failure?.kind).toBe('cancelled')
    expect(measureFrames).not.toHaveBeenCalled()
    // Official jumped to 197 (applied=0), then manual applyOffset(10) rewound it to 187 (applied=10).
    expect(session.engine.element('official').currentTime).toBeCloseTo(187, 2)
    expect(session.flush()).toMatchObject({ appliedRewind: { official: 10, commentary: 0 }, requestedOffsetSeconds: 10 })
  })

  it.each(['cancel', 'pause', 'suspend', 'source'] as const)('does not issue queued live seeks if %s occurs before playbackDrain runs', async action => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> =>
      okEstimate(0, request.appliedOffsetSeconds))
    await liveHarness({
      official: { start: 100, end: 200, current: 180 },
      commentary: { start: 50, end: 160, current: 100 },
      measureFrames,
    })
    const originalSeek = session.engine.seek.bind(session.engine)
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve })
    const seekSpy = vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      await firstHeld
      return originalSeek(role, target)
    })

    const prior = session.seekPlayback('official', -2)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    const queued = session.syncLiveAndAlign()
    if (action === 'cancel') session.cancelAutoSync()
    if (action === 'pause') await session.setPlaying(false)
    if (action === 'suspend') session.suspend()
    if (action === 'source') await session.loadSource('official', { ...source, url: 'https://example.test/replaced.mp4' })
    releaseFirst()
    await prior
    const result = await queued
    expect(result.failure?.kind).toBe('cancelled')
    expect(seekSpy).toHaveBeenCalledTimes(1)
  })

  it.each([
    { landed: 171, label: 'only 1 s forward' },
    { landed: 193.1, label: '3.9 s short of safe live target' },
  ])('rejects an incomplete live seek landing ($label) and keeps the recovery prompt visible', async ({ landed }) => {
    const measureFrames = vi.fn(async (): Promise<FrameMeasurement> => ({
      samples: { official: 120, commentary: 120 },
      reason: 'offset-out-of-range',
      measuredResidualSeconds: -75,
      measuredOffsetSeconds: -75,
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新',
    }))
    await liveHarness({
      official: { start: 100, end: 200, current: 170 },
      commentary: { start: 50, end: 160, current: 157 },
      measureFrames,
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery?.kind).toBe('align-live-lag')
    measureFrames.mockClear()

    const official = session.engine.element('official')
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: landed })
      return false
    })

    const result = await session.syncLiveAndAlign()
    expect(result.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().notices[0]?.text).toBe('未能同步到最新直播进度，请稍后重试')
    expect(session.flush().playbackRecovery?.kind).toBe('align-live-lag')
  })

  it('does not turn natural live playback during a failed independent live seek into a rewind deduction', async () => {
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 160, current: 157 },
      measureFrames: async request => okEstimate(0, request.appliedOffsetSeconds),
    })
    // Rewind both equally by 10 s (unaligned: net offset 0, each carries 10 s rewind).
    await session.seekPlayback('official', -10)
    await session.seekPlayback('commentary', -10)
    expect(session.flush().appliedRewind).toEqual({ official: 10, commentary: 10 })

    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    // Official's seek fails after 2 s during which live playback & seekableEnd naturally advanced +2 s;
    // commentary reaches its live edge cleanly. Official must keep its full 10 s rewind!
    vi.spyOn(session.engine, 'seek').mockImplementation(async (role, target) => {
      if (role === 'official') {
        primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 189 })
        return false
      }
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 162, currentTime: target })
      return true
    })

    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(false)
    expect(session.flush().appliedRewind).toEqual({ official: 10, commentary: 0 })
  })

  it('rejects align-live-lag on forward VOD clamp, unrecoverable >limit gaps, mixed VOD residual >limit, insufficient peer lag, or equal no-match lag', async () => {
    // 1. Default 180 s retention: >180 s gap with only 5 s live lag -> post-sync gap still 190 s (> 180 s): no prompt.
    await liveHarness({
      official: { start: 100, end: 400, current: 397 },
      commentary: { start: 50, end: 350, current: 342 },
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 195,
        measuredOffsetSeconds: 195,
        limitSeconds: 180,
        message: '两路相差约 195 秒（最多支持 180 秒），请确认是同一局或先追新',
      }),
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 1b. Configured 60 s retention: 75 s gap with only 5 s live lag -> post-sync gap still 70 s (> 60 s): no prompt.
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 150, current: 142 },
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 75,
        measuredOffsetSeconds: 75,
        limitSeconds: 60,
        message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新',
      }),
    })
    session.updateSettings({ bufferRetentionSeconds: 60 })
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 2. Mixed VOD (official rewound 20 s) + live commentary lagging 10 s, residual 185 s -> post-sync total 195 s (> 180 s): no prompt.
    session = new Session({
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 185,
        measuredOffsetSeconds: 205,
        limitSeconds: 180,
        message: '两路相差约 205 秒（最多支持 180 秒），请确认是同一局或先追新',
      }),
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 350, currentTime: 337 })
    await session.setPlaying(true)
    await session.applyOffset(20)
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 2b. Mixed VOD (commentary VOD rewound 30 s) + live official lagging 15 s, residual 185 s ->
    // post-sync total is 170 s (<= 180 s) BUT post-sync playhead residual is 200 s (> 180 s): no prompt.
    session = new Session({
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 185,
        measuredOffsetSeconds: 155,
        limitSeconds: 180,
        message: '两路相差约 185 秒（最多支持 180 秒），请确认是同一局或先追新',
      }),
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 400, currentTime: 382 })
    primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
    await session.setPlaying(true)
    await session.applyOffset(-30)
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 2c. Mixed VOD (commentary VOD carrying 30 s rewind) + live official lagging 20 s on no-match: no prompt.
    session = new Session({
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'no-match',
        message: '未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）',
      }),
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 177 })
    primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
    await session.setPlaying(true)
    await session.applyOffset(-30)
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 3. buffer-limit where shortfall is 35 s but commentary only lags 2 s: no prompt.
    await liveHarness({
      official: { start: 187, end: 200, current: 197 },
      commentary: { start: 80, end: 150, current: 145 },
      measureFrames: async request => okEstimate(45, request.appliedOffsetSeconds),
    })
    const limited = await session.syncNow()
    expect(limited.failure?.kind).toBe('buffer-limit')
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 4. Forward clamp on VOD (official at 90/100 unwinding 20 s hits end at 100) with lagging live commentary: no prompt.
    session = new Session({
      measureFrames: async request => okEstimate(-20, request.appliedOffsetSeconds),
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: 100, currentTime: 100 })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 137 })
    await session.setPlaying(true)
    await session.applyOffset(20)
    // Official moved to 80; advance to 90 so unwinding 20 s asks for 110 > 100 (forward clamp!).
    primeMediaElement(session.engine.element('official'), { duration: 100, currentTime: 90 })
    const forwardClamped = await session.syncNow()
    expect(forwardClamped.failure?.kind).toBe('buffer-limit')
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 5. no-match where both live streams lag equally (20 s each -> differential lag 0): no prompt.
    await liveHarness({
      official: { start: 100, end: 200, current: 177 },
      commentary: { start: 50, end: 150, current: 127 },
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'no-match',
        message: '未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）',
      }),
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
  })

  it('still offers align-live-lag when a forward buffer-limit clamp hits a live stream whose stale rewind can be reset', async () => {
    // Official live stream carries a stale 20 s rewind while already near seekableEnd (unwinding hits forward clamp);
    // commentary live stream lags 20 s behind its safe live target -> syncing both resets the live baseline and recovers!
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 180, current: 157 },
      measureFrames: async request => okEstimate(-20, request.appliedOffsetSeconds),
    })
    await session.applyOffset(20)
    // Simulate official's playhead sitting near the safe live target while still carrying stale applied.official = 20.
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 195.5 })
    const failed = await session.syncNow()
    expect(failed.failure?.kind).toBe('buffer-limit')
    expect(session.flush().playbackRecovery).toMatchObject({ kind: 'align-live-lag', reason: 'buffer-limit' })
  })

  it('refuses syncLiveAndAlign when playback is paused without moving streams, clearing prompt, or re-authorizing', async () => {
    const measureFrames = vi.fn(async (): Promise<FrameMeasurement> => ({
      samples: { official: 120, commentary: 120 },
      reason: 'offset-out-of-range',
      measuredResidualSeconds: 75,
      measuredOffsetSeconds: 75,
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新',
    }))
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 160, current: 100 },
      measureFrames,
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery?.kind).toBe('align-live-lag')
    // Revoke authorization and pause playback before clicking the recovery button.
    session.cancelAutoSync()
    await session.setPlaying(false)
    const seekSpy = vi.spyOn(session.engine, 'seek')

    const result = await session.syncLiveAndAlign()
    expect(result.failure?.kind).toBe('not-ready')
    expect(seekSpy).not.toHaveBeenCalled()
    expect(session.flush().playbackRecovery?.kind).toBe('align-live-lag')
    expect(session.flush().autoSync.authorized).toBe(false)
  })

  it('does not report a stale buffer-limit when the second role live window grows during the first seek', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      return okEstimate(call === 1 ? 10 : 0, request.appliedOffsetSeconds)
    })
    await liveHarness({
      official: { start: 0, end: 110, current: 100 },
      commentary: { start: 0, end: 110, current: 100 },
      measureFrames,
    })
    // Both streams start rewound by 5 s (at 95 s); shrink commentary seekableEnd to 98 s so initial plan looks clamped.
    await session.seekPlayback('official', -5)
    await session.seekPlayback('commentary', -5)
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 98, currentTime: 95 })
    const originalSeek = session.engine.seek.bind(session.engine)
    vi.spyOn(session.engine, 'seek').mockImplementation(async (role, target) => {
      const ok = await originalSeek(role, target)
      if (role === 'official') {
        // Commentary live window grows to 105 s (safe target 102 s) before commentary's forward unwind seek runs.
        primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 105, currentTime: 95 })
      }
      return ok
    })

    const result = await session.syncNow()
    expect(result.phase).toBe('done')
    expect(result.failure).toBeNull()
  })

  it('publishes verification-phase buffer-limit plan and target offset and offers recovery when peer lag covers shortfall', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      // Initial pass asks for 10 s rewind (fits in 15 s buffer); verification reveals another 20 s needed (total 30 s, shortfall 15 s).
      if (call === 1) return okEstimate(10, request.appliedOffsetSeconds)
      return okEstimate(20, request.appliedOffsetSeconds)
    })
    // Both streams share 27 s live lag so differential absorption stays 0 and verification hits buffer-limit at 30 s.
    await liveHarness({
      official: { start: 155, end: 200, current: 170 },
      commentary: { start: 80, end: 150, current: 120 },
      measureFrames,
    })

    const failed = await session.syncNow()
    expect(failed.failure?.kind).toBe('buffer-limit')
    const snap = session.flush()
    expect(snap.requestedOffsetSeconds).toBeCloseTo(30, 1)
    expect(snap.lastPlan?.limitReason).toBe('buffer-limit')
    expect(snap.playbackRecovery).toMatchObject({ kind: 'align-live-lag', reason: 'buffer-limit' })
  })

  it('aborts with not-ready while retaining the recovery prompt if post-seek decoding readiness times out', async () => {
    vi.useFakeTimers()
    const measureFrames = vi.fn(async (): Promise<FrameMeasurement> => ({
      samples: { official: 120, commentary: 120 },
      reason: 'offset-out-of-range',
      measuredResidualSeconds: 75,
      measuredOffsetSeconds: 75,
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新',
    }))
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 160, current: 100 },
      measureFrames,
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery?.kind).toBe('align-live-lag')
    measureFrames.mockClear()
    session.cancelAutoSync()

    const originalSeek = session.engine.seek.bind(session.engine)
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      const ok = await originalSeek(role, target)
      Object.defineProperty(session.engine.element(role), 'readyState', { configurable: true, value: 2 })
      return ok
    })

    const running = session.syncLiveAndAlign()
    await vi.advanceTimersByTimeAsync(5_500)
    const result = await running
    expect(result.failure?.kind).toBe('not-ready')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().autoSync.authorized).toBe(false)
    expect(session.flush().liveSyncingForAlign).toBe(false)
    expect(session.flush().playbackRecovery?.kind).toBe('align-live-lag')
  })

  it('deducts partial live seek progress on segmented buffers both when paused and when playing against a fixed tail', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
    const bufferSource = {
      kind: 'progressive' as const,
      url: 'app://app/buffer/session-1/official/gen-1/index.m3u8',
      label: '本地缓冲测试',
      input: 'https://live.example/official',
      loop: false,
      viaProxy: false,
    }
    session = new Session({ measureFrames: async request => okEstimate(0, request.appliedOffsetSeconds) })
    await session.loadSource('official', bufferSource)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 195.5 })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)
    await session.seekPlayback('official', -10)
    expect(session.flush().appliedRewind.official).toBe(10)

    // Case 1 (playing, held paused during seek): buffer tail stays fixed at 200 while seek fails after moving +0.8 s.
    const official = session.engine.element('official')
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      vi.advanceTimersByTime(1_000)
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 186.3 })
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(false)
    expect(session.flush().appliedRewind.official).toBeCloseTo(9.2, 2)

    // Case 2 (paused): wall clock advances +2 s while sealed tail stays fixed and paused partial seek moves +1.5 s.
    await session.setPlaying(false)
    expect(official.paused).toBe(true)
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      vi.advanceTimersByTime(2_000)
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 187.8 })
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(false)
    expect(session.flush().appliedRewind.official).toBeCloseTo(7.7, 2)

    // Case 3: a newly sealed +2 s segment arriving mid-seek must not fail a seek that lands within 1.5 s live tolerance.
    await session.setPlaying(true)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 194.6 })
    // Prime seal phase (~1.9 s elapsed since last seal at seekableEnd=200), then seal a +2 s segment mid-seek.
    session.flush()
    vi.advanceTimersByTime(1_900)
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      vi.advanceTimersByTime(100)
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 196.4 })
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(true)
    expect(session.flush().appliedRewind.official).toBe(0)

    // Case 4: fixed buffer tail + 1 s wall-clock seal extrapolation with a +0.25 s seek landing within 1.5 s tolerance still succeeds.
    await session.seekPlayback('official', -1.3)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 197.2 })
    session.flush()
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      vi.advanceTimersByTime(1_000)
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 197.45 })
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(true)
    expect(session.flush().appliedRewind.official).toBe(0)

    // Case 5: if playback resumes mid-seek (e.g. HLS recovery calls play()) and naturally advances +1 s
    // alongside +1 s seal extrapolation while seek() fails, gap stayed 1 s -> must fail AND preserve rewind.
    await session.seekPlayback('official', -10)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 196.5 })
    session.flush()
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      await official.play()
      vi.advanceTimersByTime(1_000)
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 197.5 })
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(false)
    expect(session.flush().appliedRewind.official).toBeCloseTo(10, 2)

    // Case 6: if HLS recovery resumes play (+2 s play + +2 s buffer tail) and the user pauses right before
    // seek() returns false, must neither mark success nor zero out appliedRewind.
    await session.setPlaying(true)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 196.1 })
    session.flush()
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      await official.play()
      vi.advanceTimersByTime(2_000)
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 204, currentTime: 198.1 })
      await session.setPlaying(false)
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(false)
    expect(session.flush().appliedRewind.official).toBeCloseTo(10, 2)

    // Case 7: held paused for the entire seek while a +2 s segment seals and seek lands +0.9 s within 1.5 s tolerance -> succeeds.
    await session.setPlaying(true)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 204, currentTime: 199.2 })
    session.flush()
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 206, currentTime: 200.1 })
      return false
    })
    expect(await session.syncPlaybackToLive('official', { immediate: true, independent: true })).toBe(true)
    expect(session.flush().appliedRewind.official).toBe(0)
  })

  it('preserves a retryable playbackRecovery prompt with the actual post-sync failure reason', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      if (call === 1) {
        return {
          samples: { official: 120, commentary: 120 },
          reason: 'no-match',
          message: '未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）',
        }
      }
      if (call === 2) {
        return {
          samples: { official: 120, commentary: 120 },
          reason: 'no-match',
          message: '未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）',
        }
      }
      // Call 3: after live sync, frame match succeeds with 55 s offset that exceeds official's 10 s buffer -> buffer-limit!
      return okEstimate(55, request.appliedOffsetSeconds)
    })
    await liveHarness({
      official: { start: 190, end: 200, current: 170 },
      commentary: { start: 50, end: 160, current: 157 },
      measureFrames,
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery).toMatchObject({ kind: 'align-live-lag', reason: 'no-match' })

    // First retry still returns no-match -> keeps reason: 'no-match' with behindSeconds: 0.
    const retried = await session.syncLiveAndAlign()
    expect(retried.failure?.kind).toBe('frame-match')
    expect(session.flush().playbackRecovery).toEqual({
      kind: 'align-live-lag',
      reason: 'no-match',
      gapSeconds: null,
      behindSeconds: 0,
    })

    // Second retry hits buffer-limit -> updates reason to 'buffer-limit' instead of misreporting frame-match failure.
    const limited = await session.syncLiveAndAlign()
    expect(limited.failure?.kind).toBe('buffer-limit')
    expect(session.flush().playbackRecovery).toMatchObject({
      kind: 'align-live-lag',
      reason: 'buffer-limit',
      behindSeconds: 0,
    })
  })
})

describe('manual sub-GOP smooth fine-tuning and keyframe-snap residual recovery', () => {
  /**
   * Simulates a clean keyframe snap through real `MediaEngine.seekDetailed()` by dispatching
   * exactly one `seeking` and one `seeked` at `landAt` without touching prototype descriptors twice.
   */
  function installKeyframeLandingStub(
    video: HTMLVideoElement,
    onAssign: (requested: number) => { landAt: number; readyStateAfter?: number; seekableStart?: number; seekableEnd?: number } | null,
  ): () => void {
    const ownBefore = Object.getOwnPropertyDescriptor(video, 'currentTime')
    const protoDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'currentTime')!
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => protoDesc.get!.call(video) as number,
      set: (requested: number) => {
        const plan = onAssign(requested)
        if (!plan) {
          protoDesc.set!.call(video, requested)
          return
        }
        const duration = video.duration
        const seekableStart = plan.seekableStart ?? (video.seekable.length ? video.seekable.start(0) : 0)
        const seekableEnd = plan.seekableEnd ?? (video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0)
        primeMediaElement(video, {
          duration,
          seekableStart,
          seekableEnd,
          currentTime: plan.landAt,
        })
        if (plan.readyStateAfter !== undefined) {
          Object.defineProperty(video, 'readyState', { configurable: true, value: plan.readyStateAfter })
        }
        video.dispatchEvent(new Event('seeking'))
        video.dispatchEvent(new Event('seeked'))
        video.dispatchEvent(new Event('timeupdate'))
      },
    })
    return () => {
      if (ownBefore) Object.defineProperty(video, 'currentTime', ownBefore)
      else delete (video as unknown as { currentTime?: number }).currentTime
    }
  }

  async function playingLivePair(options: {
    official?: { start: number; end: number; current: number }
    commentary?: { start: number; end: number; current: number }
  } = {}) {
    let clock = 10_000
    session = new Session({ createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    const o = { start: 100, end: 200, current: 197, ...options.official }
    const c = { start: 50, end: 160, current: 157, ...options.commentary }
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: o.current })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: c.current })
    await session.setPlaying(true)

    const stepPlayback = async (ms: number, stepMs = 100) => {
      let remaining = ms
      while (remaining > 0) {
        const chunk = Math.min(stepMs, remaining)
        remaining -= chunk
        clock += chunk
        for (const [video, cfg] of [[official, o], [commentary, c]] as const) {
          // Real live broadcast edges advance at 1.0x wall clock regardless of local playbackRate.
          cfg.end += chunk / 1000
          if (!video.paused && !video.ended) {
            const nextTime = video.currentTime + (chunk / 1000) * video.playbackRate
            cfg.end = Math.max(cfg.end, nextTime + 3)
            primeMediaElement(video, {
              duration: Infinity,
              seekableStart: cfg.start,
              seekableEnd: cfg.end,
              currentTime: nextTime,
            })
          }
        }
        await vi.advanceTimersByTimeAsync(chunk)
      }
    }

    return { official, commentary, o, c, stepPlayback, advanceClock: (ms: number) => { clock += ms } }
  }

  it('converges sub-GOP manual steps (0.5s, -0.5s) smoothly via playbackRate without seeking on a playing live pair', async () => {
    vi.useFakeTimers()
    const { official, commentary, stepPlayback } = await playingLivePair()
    const seekSpy = vi.spyOn(session.engine, 'seek')

    // +0.5s manual nudge on playing live stream -> direct smooth nudge at 0.75x (official is muted), zero seeks.
    await session.nudgeOffset(0.5)
    expect(seekSpy).not.toHaveBeenCalled()
    expect(official.playbackRate).toBe(0.75)
    expect(commentary.playbackRate).toBe(1)
    expect(session.flush()).toMatchObject({ manualNudging: true, requestedOffsetSeconds: 0.5 })

    await stepPlayback(2_500)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    expect(Math.abs(session.flush().offsetSeconds - 0.5)).toBeLessThanOrEqual(0.05)
    expect(session.flush().notices.filter(n => n.kind !== 'info')).toEqual([])

    // Now unwind -0.25s while official carries 5s rewind headroom -> accelerates muted official at 1.25x without seeking.
    await session.applyOffset(5)
    expect(seekSpy).toHaveBeenCalledTimes(1)
    seekSpy.mockClear()

    await session.nudgeOffset(-0.25)
    expect(seekSpy).not.toHaveBeenCalled()
    expect(official.playbackRate).toBe(1.25)
    expect(session.flush().manualNudging).toBe(true)

    await stepPlayback(2_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(Math.abs(session.flush().offsetSeconds - 4.75)).toBeLessThanOrEqual(0.05)
  })

  it('automatically recovers keyframe-snapped coarse manual seek residuals through real MediaEngine.seekDetailed without false seek-failed toast', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, stepPlayback } = await playingLivePair({
      official: { start: 100, end: 200, current: 196 },
    })

    // Simulate 2s-GOP keyframe snap through real MediaEngine.seekDetailed():
    // requesting -5s (196 -> 191) snaps to keyframe 192 (1s short, ok=false, clean=true, readyState=2).
    let snapped = false
    const restore = installKeyframeLandingStub(official, () => {
      if (snapped) return null
      snapped = true
      return { landAt: 192, readyStateAfter: 2 }
    })

    await session.applyOffset(5)
    restore()
    expect(session.flush()).toMatchObject({
      manualNudging: true,
      requestedOffsetSeconds: 5,
      offsetSeconds: 4,
    })
    // Holds 1x while post-seek decoder is still warming up (readyState=2), then engages 0.95x once advancing.
    expect(official.playbackRate).toBe(1)
    expect(session.flush().notices.some(n => n.text.includes('未能跳转'))).toBe(false)

    // Restore normal readyState as decoder resumes and advance playback to converge the remaining 1s cleanly within ~4s.
    Object.defineProperty(official, 'readyState', { configurable: true, value: 4 })
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: 192 })
    await stepPlayback(200)
    expect(official.playbackRate).toBe(0.75)
    await stepPlayback(4_500)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    expect(Math.abs(session.flush().offsetSeconds - 5)).toBeLessThanOrEqual(0.05)
  })

  it('coalesces repeated manual fine steps, switches to coarse seek above threshold, and preserves peerGroupRate while immediate live jump cancels manualNudge', async () => {
    vi.useFakeTimers()
    const { official, commentary, stepPlayback } = await playingLivePair()
    const seekSpy = vi.spyOn(session.engine, 'seek')

    session.setPeerFollowRate(0.98)
    expect(official.playbackRate).toBe(0.98)
    expect(commentary.playbackRate).toBe(0.98)

    await session.nudgeOffset(0.5)
    expect(official.playbackRate).toBe(0.75)
    await stepPlayback(800)
    expect(session.flush().offsetSeconds).toBeGreaterThan(0.05)

    // Remaining ~0.32 s + 0.15 s = ~0.47 s <= 0.5 s -> coalesces smoothly without seeking.
    await session.nudgeOffset(0.15)
    expect(seekSpy).not.toHaveBeenCalled()
    expect(session.flush()).toMatchObject({ manualNudging: true, requestedOffsetSeconds: 0.65 })

    await stepPlayback(3_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 0.65)).toBeLessThanOrEqual(0.05)
    expect(official.playbackRate).toBe(0.98)
    expect(commentary.playbackRate).toBe(0.98)

    // Step > 0.5 s triggers coarse seek, while <= 0.5 s nudges directly and immediate live jump cancels manualNudge.
    await session.applyOffset(1.4)
    expect(seekSpy).toHaveBeenCalledTimes(1)
    session.clearPeerFollowRate()
    await session.applyOffset(1.9)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 230, currentTime: 225 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 190, currentTime: 185 })
    expect(await session.syncPlaybackToLive('official')).toBe(true)
    expect(session.flush().manualNudging).toBe(false)
    expect(session.flush().liveDriftCatchingUp).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    // Shared headroom is min(227 - 225, 187 - 185) = 2 s: both jumped immediately together.
    expect(official.currentTime).toBeCloseTo(227, 2)
    expect(commentary.currentTime).toBeCloseTo(187, 2)
  })

  it('stops manual nudging cleanly on pause or prolonged stall and restores 1x playback rate', async () => {
    vi.useFakeTimers()
    const { official, stepPlayback, advanceClock } = await playingLivePair()

    await session.nudgeOffset(0.5)
    await stepPlayback(1_000)
    await session.setPlaying(false)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(session.flush().offsetSeconds).toBeGreaterThan(0.15)
    expect(session.flush().offsetSeconds).toBeLessThan(0.35)
    expect(session.flush().requestedOffsetSeconds).toBe(0.5)

    await session.setPlaying(true)
    await session.applyOffset(0.75)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
    for (let i = 0; i < 85; i += 1) {
      advanceClock(100)
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
  })

  it('enforces exclusive localNudge ownership between syncNow and manualNudge in both preemption directions', async () => {
    vi.useFakeTimers()
    let releaseMeasure!: () => void
    let failMeasure = false
    const measureFrames = vi.fn(() => new Promise<FrameMeasurement>(resolve => {
      releaseMeasure = () => resolve(failMeasure
        ? { samples: { official: 0, commentary: 0 }, reason: 'no-match', message: '未找到共同画面' }
        : { samples: { official: 0, commentary: 0 }, reason: 'cancelled', message: '画面匹配已取消' })
    }))
    let clock = 10_000
    session = new Session({ measureFrames, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)

    // Direction A: syncNow called while coarse manual seek is in flight and spawns residual manualNudge.
    let releaseSeek!: () => void
    const seekHeld = new Promise<void>(resolve => { releaseSeek = resolve })
    const origSeek = session.engine.seek.bind(session.engine)
    let snappedOnce = false
    const restoreSnap = installKeyframeLandingStub(official, () => {
      if (snappedOnce) return null
      snappedOnce = true
      return { landAt: 192 }
    })
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      await seekHeld
      return origSeek(role, target)
    })
    const coarse = session.applyOffset(5)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    failMeasure = true
    const syncRun = session.syncNow()
    releaseSeek()
    await coarse
    restoreSnap()
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    releaseMeasure()
    await syncRun
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)

    // Direction B: while autoSync is running, user inputs +0.1s (< 0.12s seek tolerance).
    failMeasure = false
    const runningAuto = session.syncNow()
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const targetBefore = session.flush().offsetSeconds
    await session.applyOffset(targetBefore + 0.1)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
    releaseMeasure()
    await runningAuto
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
  })

  it('prevents a queued playback navigation behind offsetDrain from overwriting a newer manual offset', async () => {
    vi.useFakeTimers()
    const { official } = await playingLivePair({ official: { start: 100, end: 200, current: 196 } })
    let releaseSeek!: () => void
    const held = new Promise<void>(resolve => { releaseSeek = resolve })
    const origSeek = session.engine.seek.bind(session.engine)
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      await held
      return origSeek(role, target)
    })

    const firstOffset = session.applyOffset(5)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const staleNav = session.seekPlayback('official', -2)
    const newerOffset = session.applyOffset(5.5)
    releaseSeek()
    const [, navOk] = await Promise.all([firstOffset, staleNav, newerOffset])
    expect(navOk).toBe(false)
    expect(session.flush().requestedOffsetSeconds).toBe(5.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
  })

  it('does not treat a one-sided stall during manualNudge as convergence and catches post-seek warmup stalls', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, c, stepPlayback, advanceClock } = await playingLivePair({
      official: { start: 100, end: 200, current: 196 },
    })

    await session.nudgeOffset(0.5)
    expect(session.flush().manualNudging).toBe(true)
    for (let i = 0; i < 5; i += 1) {
      advanceClock(100)
      c.end = Math.max(c.end, commentary.currentTime + 3.1)
      primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1)
    for (let i = 0; i < 4; i += 1) {
      advanceClock(100)
      c.end = Math.max(c.end, commentary.currentTime + 3.1)
      primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().offsetSeconds).toBeCloseTo(0.9, 1)
    await stepPlayback(12_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 0.5)).toBeLessThanOrEqual(0.05)

    await session.applyOffset(5)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    for (let i = 0; i < 8; i += 1) {
      advanceClock(100)
      o.end += 0.1
      c.end += 0.1
      primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().offsetSeconds).toBeCloseTo(5.8, 1)
    await stepPlayback(300)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1.25)
    await stepPlayback(4_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(Math.abs(session.flush().offsetSeconds - 5)).toBeLessThanOrEqual(0.05)
  })

  it('unwinds carried rewind to zero before slowing peer when crossing zero offset via manualNudge', async () => {
    vi.useFakeTimers()
    const { official, commentary, stepPlayback } = await playingLivePair({
      official: { start: 100, end: 205, current: 197 },
      commentary: { start: 50, end: 165, current: 162 },
    })

    await session.applyOffset(0.25)
    await stepPlayback(2_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(session.flush().appliedRewind.official).toBeCloseTo(0.25, 1)
    expect(session.flush().appliedRewind.commentary).toBe(0)

    await session.applyOffset(-0.25)
    expect(official.playbackRate).toBe(1.25)
    expect(commentary.playbackRate).toBe(1)
    await stepPlayback(10_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    expect(session.flush().appliedRewind.official).toBeLessThanOrEqual(0.05)
    expect(Math.abs(session.flush().offsetSeconds - (-0.25))).toBeLessThanOrEqual(0.05)
  })

  it('aborts manualNudge without crediting progress on a same-continuity external seeking event', async () => {
    vi.useFakeTimers()
    const { official, advanceClock } = await playingLivePair()
    await session.nudgeOffset(0.5)
    expect(session.flush().manualNudging).toBe(true)
    const beforeApplied = { ...session.flush().appliedRewind }

    // External fast seek completing between polls (bumps nativeSeekRevision only, same continuity).
    official.dispatchEvent(new Event('seeking'))
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: official.currentTime - 0.5 })
    official.dispatchEvent(new Event('seeked'))
    advanceClock(100)
    await vi.advanceTimersByTimeAsync(100)

    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(session.flush().appliedRewind).toEqual(beforeApplied)
  })

  it('does not write back stale rewind from a cancelled autoSync after reviveLocalBuffer zeroes the role', async () => {
    let releaseNudge!: () => void
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 24, commentary: 24 },
      estimate: {
        status: 'ok',
        residualSeconds: 5.0,
        totalOffsetSeconds: request.appliedOffsetSeconds + 5.0,
        direction: 'official',
        rewindSeconds: Math.abs(request.appliedOffsetSeconds + 5.0),
        confidence: 0.96,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 24,
        commentaryEvents: 24,
      },
    }))
    let mono = 10_000
    session = new Session({ measureFrames, monotonicNow: () => mono })
    const localBuf = { ...source, url: 'app://app/buffer/s/official/gen1/index.m3u8' }
    await session.loadSource('official', localBuf)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)

    let snapped = false
    const restoreSnap = installKeyframeLandingStub(official, () => {
      if (snapped) return null
      snapped = true
      return { landAt: 192 }
    })
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(
      (ms: number) => {
        mono += ms
        return new Promise<void>(resolve => { releaseNudge = resolve })
      },
    )
    const syncRun = session.syncNow()
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
    restoreSnap()
    expect(session.flush().appliedRewind.official).toBeCloseTo(4, 1)

    await (session as unknown as { reviveLocalBuffer(role: 'official', d: typeof localBuf): Promise<void> })
      .reviveLocalBuffer('official', localBuf)
    expect(session.flush().appliedRewind.official).toBe(0)

    releaseNudge()
    const result = await syncRun
    expect(result.failure?.kind).toBe('cancelled')
    expect(session.flush().appliedRewind.official).toBe(0)
  })

  it('keeps pure VOD manual coarse seeks on seek-only path without invoking live residual nudging', async () => {
    session = new Session({ createSampler: () => null })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: 600, currentTime: 100 })
    primeMediaElement(commentary, { duration: 600, currentTime: 100 })
    await session.setPlaying(true)

    const origSeek = session.engine.seek.bind(session.engine)
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      primeMediaElement(commentary, { duration: 600, currentTime: 100.6 })
      return origSeek(role, target)
    })
    await session.applyOffset(5)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    expect(session.flush().offsetSeconds).toBeCloseTo(5.6, 2)
  })

  it('waits for an in-flight navigation seek before running a newer manual offset without clobbering requestedOffset', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, stepPlayback } = await playingLivePair({
      official: { start: 100, end: 205, current: 196 },
      commentary: { start: 50, end: 165, current: 157 },
    })

    let releaseNavSeek!: () => void
    const held = new Promise<void>(resolve => { releaseNavSeek = resolve })
    const origSeek = session.engine.seek.bind(session.engine)
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target) => {
      await held
      o.end = Math.max(o.end, target + 10)
      return origSeek(role, target)
    })

    const navPromise = session.seekPlayback('official', -1)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const offsetPromise = session.applyOffset(0.5)
    releaseNavSeek()
    await Promise.all([navPromise, offsetPromise])

    expect(session.flush().requestedOffsetSeconds).toBe(0.5)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.0, 1)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1.25)

    await stepPlayback(3_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    expect(session.flush().requestedOffsetSeconds).toBe(0.5)
    expect(Math.abs(session.flush().offsetSeconds - 0.5)).toBeLessThanOrEqual(0.05)
  })

  it('catches delayed post-seek stalls after 300ms normal playback and pauses rate/boundary exits during single-role stalls', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, c, stepPlayback, advanceClock } = await playingLivePair({
      official: { start: 100, end: 205, current: 196 },
      commentary: { start: 50, end: 165, current: 157 },
    })

    await session.applyOffset(5)
    expect(session.flush().manualNudging).toBe(false)
    await stepPlayback(300)
    for (let i = 0; i < 8; i += 1) {
      advanceClock(100)
      o.end += 0.1
      c.end += 0.1
      primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().offsetSeconds).toBeCloseTo(5.8, 1)
    await stepPlayback(200)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1.25)
    await stepPlayback(4_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 5)).toBeLessThanOrEqual(0.05)

    await session.applyOffset(5.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
    for (let i = 0; i < 13; i += 1) {
      advanceClock(100)
      o.end += 0.1
      c.end += 0.1
      primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime + 0.1 * official.playbackRate })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    for (let i = 0; i < 4; i += 1) {
      advanceClock(100)
      o.end += 0.1
      c.end += 0.1
      primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    await stepPlayback(6_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 5.5)).toBeLessThanOrEqual(0.05)
  })

  it('does not let duplicate autoSync.cancel overwrite a newer manual offset target before cancelled sleep unwinds', async () => {
    vi.useFakeTimers()
    let releaseNudgeSleep!: () => void
    let measureCalls = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      measureCalls += 1
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: measureCalls === 1 ? 5.0 : 1.0,
          totalOffsetSeconds: request.appliedOffsetSeconds + (measureCalls === 1 ? 5.0 : 1.0),
          direction: 'official',
          rewindSeconds: Math.abs(request.appliedOffsetSeconds + (measureCalls === 1 ? 5.0 : 1.0)),
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    })
    let clock = 10_000
    session = new Session({ measureFrames, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    const o = { start: 100, end: 200 }
    const c = { start: 50, end: 160 }
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: 157 })
    await session.setPlaying(true)

    let snapped = false
    const restoreSnap = installKeyframeLandingStub(official, () => {
      if (snapped) return null
      snapped = true
      return { landAt: 192 }
    })
    const autoPriv = session.autoSync as unknown as { sleep(ms: number): Promise<void>; settlePlayback(t: number): Promise<boolean> }
    vi.spyOn(autoPriv, 'settlePlayback').mockResolvedValue(true)
    vi.spyOn(autoPriv, 'sleep').mockImplementation(() => new Promise<void>(resolve => { releaseNudgeSleep = resolve }))

    // Silent mode exercises the rate-nudge verification path (manual 1.0s now uses Pause-to-Rewind).
    const syncRun = session.autoSync.run({ official: 0, commentary: 0 }, 'silent')
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    restoreSnap()
    expect(session.flush().autoSync.nudging).toBe(true)
    expect(session.flush().offsetSeconds).toBeCloseTo(4.0, 1)

    await session.applyOffset(4.1)
    expect(session.flush().requestedOffsetSeconds).toBe(4.1)
    expect(session.flush().manualNudging).toBe(true)
    session.updateSettings({ detectWindowSeconds: 10 })
    session.autoSync.cancel()

    expect(session.flush().requestedOffsetSeconds).toBe(4.1)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)

    releaseNudgeSleep()
    await syncRun
    expect(session.flush().requestedOffsetSeconds).toBe(4.1)
    expect(session.flush().manualNudging).toBe(true)
  })

  it('converges a 1.99s live residual cleanly under peerGroupRate=0.96 clamping without timing out at 45s', async () => {
    vi.useFakeTimers()
    const { official, commentary, stepPlayback } = await playingLivePair({
      official: { start: 100, end: 205, current: 196 },
      commentary: { start: 50, end: 165, current: 157 },
    })

    session.setPeerFollowRate(0.96)
    expect(official.playbackRate).toBe(0.96)
    expect(commentary.playbackRate).toBe(0.96)

    let snapped = false
    const restoreSnap = installKeyframeLandingStub(official, () => {
      if (snapped) return null
      snapped = true
      return { landAt: 192.99 }
    })
    await session.applyOffset(5)
    restoreSnap()
    expect(session.flush().manualNudging).toBe(true)

    await stepPlayback(200)
    expect(official.playbackRate).toBe(0.75)
    expect(commentary.playbackRate).toBe(0.96)

    await stepPlayback(12_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 5)).toBeLessThanOrEqual(0.05)
    expect(official.playbackRate).toBe(0.96)
    expect(commentary.playbackRate).toBe(0.96)
  })

  it('consumes a rejected interrupted navigation seek once and still settles a queued applyOffset without looping', async () => {
    const { official } = await playingLivePair({ official: { start: 100, end: 205, current: 196 } })
    let rejectNav!: (err: Error) => void
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(() => new Promise<boolean>((_resolve, reject) => {
      rejectNav = reject
    }))

    const navPromise = session.seekPlayback('official', -1).catch(() => false)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const offsetPromise = session.applyOffset(0.5)
    rejectNav(new Error('seek aborted'))

    await navPromise
    const plan = await offsetPromise
    expect(plan).toBeDefined()
    expect(session.flush().requestedOffsetSeconds).toBe(0.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)
  })

  it('accounts for relative playback advance during linked navigation play restoration before running a queued applyOffset', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, stepPlayback } = await playingLivePair({
      official: { start: 100, end: 205, current: 196 },
      commentary: { start: 50, end: 165, current: 157 },
    })

    let releaseCommentaryPlay!: () => void
    const playHeld = new Promise<void>(resolve => { releaseCommentaryPlay = resolve })
    const origPlayO = official.play.bind(official)
    const origPlayC = commentary.play.bind(commentary)
    let firstShiftPlay = true
    vi.spyOn(official, 'play').mockImplementation(async () => {
      await origPlayO()
      if (firstShiftPlay) {
        firstShiftPlay = false
        primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime + 0.5 })
      }
    })
    vi.spyOn(commentary, 'play').mockImplementationOnce(async () => {
      await playHeld
      await origPlayC()
    })

    const shiftPromise = session.shiftPlaybackGroup(-1)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    const offsetPromise = session.applyOffset(0)
    releaseCommentaryPlay()
    await Promise.all([shiftPromise, offsetPromise])

    expect(session.flush().requestedOffsetSeconds).toBe(0)
    expect(session.flush().offsetSeconds).toBeCloseTo(-0.5, 1)
    expect(session.flush().manualNudging).toBe(true)
    await stepPlayback(15_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds)).toBeLessThanOrEqual(0.05)
    expect(Math.abs((official.currentTime - 196) - (commentary.currentTime - 157))).toBeLessThanOrEqual(0.08)
  })

  it('captures plausible sub-100ms post-seek stall drift even when a new manual step arrives before the first settle tick', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, c, advanceClock } = await playingLivePair({
      official: { start: 100, end: 205, current: 196 },
      commentary: { start: 50, end: 165, current: 157 },
    })

    await session.applyOffset(5)
    advanceClock(99)
    o.end += 0.099
    c.end += 0.099
    primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.099 })

    await session.nudgeOffset(0.1)
    expect(session.flush().requestedOffsetSeconds).toBeCloseTo(5.1, 3)
    expect(session.flush().offsetSeconds).toBeCloseTo(5.099, 2)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
  })

  it('waits for the sibling seek to settle before releasing applyOffset when one dual-stream seek rejects or throws synchronously', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, c } = await playingLivePair({
      official: { start: 100, end: 205, current: 196 },
      commentary: { start: 50, end: 165, current: 157 },
    })

    // Case 1: linked shiftPlaybackGroup where official rejects immediately while commentary seek is still pending.
    let releaseSiblingLinked!: () => void
    const siblingLinkedHeld = new Promise<void>(resolve => { releaseSiblingLinked = resolve })
    const origSeek = session.engine.seek.bind(session.engine)
    const seekSpy = vi.spyOn(session.engine, 'seek')
      .mockImplementationOnce(async () => Promise.reject(new Error('official seek aborted')))
      .mockImplementationOnce(async (role, target) => {
        await siblingLinkedHeld
        return origSeek(role, target)
      })

    const shiftRun = session.shiftPlaybackGroup(-1).catch(() => null)
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    let offsetSettled = false
    const offsetRun = session.applyOffset(0.5).then(plan => { offsetSettled = true; return plan })
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    expect(offsetSettled).toBe(false)
    expect(session.flush().manualNudging).toBe(false)

    releaseSiblingLinked()
    await Promise.all([shiftRun, offsetRun])
    expect(offsetSettled).toBe(true)
    expect(session.flush().requestedOffsetSeconds).toBe(0.5)
    expect(Math.abs(session.flush().offsetSeconds - 0.5)).toBeLessThanOrEqual(1.6)
    seekSpy.mockRestore()

    // Case 2: independent navigateLiveRoles where official rejects while commentary live seek is still pending.
    session.cancelManualNudge(false)
    o.end = 220; c.end = 180
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: 157 })
    let releaseSiblingLive!: () => void
    const siblingLiveHeld = new Promise<void>(resolve => { releaseSiblingLive = resolve })
    const liveSpy = vi.spyOn(session.engine, 'seek')
      .mockImplementationOnce(async () => Promise.reject(new Error('live official aborted')))
      .mockImplementationOnce(async (role, target) => {
        await siblingLiveHeld
        return origSeek(role, target)
      })

    const liveRun = session.syncPlaybackToLive('official', { immediate: true, independent: true }).catch(() => false)
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    let offset2Settled = false
    const offset2Run = session.applyOffset(0.5).then(plan => { offset2Settled = true; return plan })
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    expect(offset2Settled).toBe(false)
    expect(session.flush().manualNudging).toBe(false)

    releaseSiblingLive()
    await Promise.all([liveRun, offset2Run])
    expect(offset2Settled).toBe(true)
    expect(session.flush().requestedOffsetSeconds).toBe(0.5)
    liveSpy.mockRestore()

    // Case 3: linked shiftPlaybackGroup where official is pending and commentary throws synchronously!
    session.cancelManualNudge(false)
    let releasePendingOfficial!: () => void
    const pendingOfficialHeld = new Promise<void>(resolve => { releasePendingOfficial = resolve })
    const syncThrowSpy = vi.spyOn(session.engine, 'seek')
      .mockImplementationOnce(async (role, target) => {
        await pendingOfficialHeld
        return origSeek(role, target)
      })
      .mockImplementationOnce(() => { throw new Error('sync commentary seek error') })

    const shiftSyncThrow = session.shiftPlaybackGroup(-1).catch(() => null)
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    let offset3Settled = false
    const offset3Run = session.applyOffset(0.5).then(plan => { offset3Settled = true; return plan })
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    expect(offset3Settled).toBe(false)
    expect(session.flush().manualNudging).toBe(false)

    releasePendingOfficial()
    await Promise.all([shiftSyncThrow, offset3Run])
    expect(offset3Settled).toBe(true)
    expect(session.flush().requestedOffsetSeconds).toBe(0.5)
    syncThrowSpy.mockRestore()
  })

  it('rejects mixed VOD/live nudge admission when live usableRewind cannot finish and falls back via one-shot VOD seek if headroom drops mid-run', async () => {
    vi.useFakeTimers()
    let clock = 10_000
    session = new Session({ createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    const vodRates: number[] = []
    const origDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate')
    let vodRate = 1
    Object.defineProperty(official, 'playbackRate', {
      configurable: true,
      get: () => vodRate,
      set: (value: number) => {
        vodRate = value
        vodRates.push(value)
        origDesc?.set?.call(official, value)
      },
    })

    // Official is VOD; commentary is live carrying 0.16s rewind (usableRewind = 0.12s).
    // Requesting +0.20s step (targetOffset = +0.04, neededCorrection = 0.16s > 0.12s) MUST reject direct nudge admission!
    primeMediaElement(official, { duration: 600, currentTime: 100 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 165, currentTime: 157 })
    await session.setPlaying(true)
    await session.applyOffset(-0.16)
    // Wait for -0.16s live nudge on commentary to finish cleanly (commentary is live!).
    for (let i = 0; i < 50; i += 1) {
      clock += 100
      primeMediaElement(official, { duration: 600, currentTime: official.currentTime + 0.1 * official.playbackRate })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: commentary.currentTime + 8, currentTime: commentary.currentTime + 0.1 * commentary.playbackRate })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.flush().manualNudging).toBe(false)
    expect(session.flush().appliedRewind.commentary).toBeCloseTo(0.16, 1)
    expect(vodRates.every(r => r === 1)).toBe(true)

    const seekSpy = vi.spyOn(session.engine, 'seek')
    await session.applyOffset(0.04)
    expect(seekSpy).toHaveBeenCalled()
    expect(vodRates.every(r => r === 1)).toBe(true)
    expect(session.flush().offsetSeconds).toBeCloseTo(0.04, 2)
    seekSpy.mockRestore()

    // Case 2: Mid-run headroom exhaustion on live lagging role (commentary carries 2s rewind, official is VOD).
    // Requesting +0.5s (from -2.0s to -1.5s) admits commentary at 1.05x; when commentary's live ceiling
    // tightens mid-run, manualNudge must exit WITHOUT touching VOD playbackRate and enqueue a one-shot VOD seek fallback.
    await session.applyOffset(-2)
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: commentary.currentTime + 6, currentTime: commentary.currentTime })
    await session.applyOffset(-1.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(commentary.playbackRate).toBe(1.05)
    expect(official.playbackRate).toBe(1)

    // Advance 200ms normally, then pull commentary's live ceiling to currentTime (zero forward headroom!).
    for (let i = 0; i < 2; i += 1) {
      clock += 100
      primeMediaElement(official, { duration: 600, currentTime: official.currentTime + 0.1 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: commentary.currentTime + 6, currentTime: commentary.currentTime + 0.1 * commentary.playbackRate })
      await vi.advanceTimersByTimeAsync(100)
    }
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: commentary.currentTime + 3.05, currentTime: commentary.currentTime })
    clock += 100
    primeMediaElement(official, { duration: 600, currentTime: official.currentTime + 0.1 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: commentary.currentTime + 3.05, currentTime: commentary.currentTime + 0.1 })
    await vi.advanceTimersByTimeAsync(100)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()

    expect(vodRates.every(r => r === 1)).toBe(true)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - (-1.5))).toBeLessThanOrEqual(0.05)
    expect(session.flush().lastPlan?.limited).toBe(false)
  })

  it('absorbs clamped live forward unwind via compensating VOD seek and clears false buffer-limit warning', async () => {
    session = new Session({ createSampler: () => null })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: 600, currentTime: 100 })
    // Rewind live official by 5s while paused (seek path), then pin live seekableEnd so official cannot unwind forward.
    await session.applyOffset(5)
    expect(session.flush().appliedRewind).toEqual({ official: 5, commentary: 0 })
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 195, currentTime: 192 })

    // Non-zero manual adjustment (5 -> 4) compensates on ready VOD commentary and clears buffer-limit.
    const plan = await session.applyOffset(4)
    expect(plan.limited).toBe(false)
    expect(plan.limitReason).toBeUndefined()
    expect(plan.effectiveOffset).toBeCloseTo(4, 2)
    expect(session.flush().appliedRewind).toEqual({ official: 5, commentary: 1 })
    expect(commentary.currentTime).toBeCloseTo(99, 2)
    expect(session.flush().notices.some(n => n.text.includes('缓冲不足'))).toBe(false)

    // Explicit resetOffset() (target 0) still reports buffer-limit instead of silently rewinding VOD.
    const resetPlan = await session.resetOffset()
    expect(resetPlan.limited).toBe(true)
    expect(resetPlan.limitReason).toBe('buffer-limit')
  })

  it('tightens manualDirectNudgeThreshold to 0.50 s across HLS segment sizes (0.50 s nudges, 0.60 s seeks)', async () => {
    vi.useFakeTimers()
    const instances: Array<{ emitLevelLoaded(duration: number): void }> = []
    class FakeHls {
      static isSupported = () => true
      static Events = { MANIFEST_PARSED: 'manifestParsed', LEVEL_LOADED: 'levelLoaded', LEVEL_SWITCHED: 'levelSwitched', ERROR: 'error' }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      handlers = new Map<string, (...args: any[]) => void>()
      levels: unknown[] = []
      media: HTMLVideoElement | null = null
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      destroy = vi.fn()
      constructor() { instances.push(this) }
      on(event: string, handler: (...args: any[]) => void) { this.handlers.set(event, handler) }
      loadSource() {}
      attachMedia(video: HTMLVideoElement) { this.media = video }
      emitLevelLoaded(duration: number) {
        this.handlers.get('levelLoaded')?.('levelLoaded', {
          details: { live: true, totalduration: 100, fragments: [{ start: 100, duration }, { start: 100 + duration, duration }] },
        })
      }
    }
    hlsLoader.load = async () => ({ default: FakeHls }) as unknown as Awaited<ReturnType<typeof hlsLoader.load>>
    let clock = 10_000
    session = new Session({ createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    const hlsSource = { ...source, kind: 'hls' as const, url: 'https://example.test/low-latency.m3u8' }
    await session.loadSource('official', hlsSource)
    await session.loadSource('commentary', hlsSource)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    instances[0]!.emitLevelLoaded(1.0)
    instances[1]!.emitLevelLoaded(1.0)
    await session.setPlaying(true)
    expect(session.flush().media.official.segmentDuration).toBe(1.0)

    const seekSpy = vi.spyOn(session.engine, 'seek')
    // 0.50 s <= 0.50 s -> direct smooth rate nudge (zero seeks).
    await session.applyOffset(0.5)
    expect(seekSpy).not.toHaveBeenCalled()
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)

    // Cancel nudge back to 0, then request 0.60 s (> 0.50 s) -> must seek instead of direct nudging!
    session.cancelManualNudge(false)
    await session.applyOffset(0.6)
    expect(seekSpy).toHaveBeenCalledTimes(1)
    expect(session.flush().offsetSeconds).toBeCloseTo(0.6, 2)
  })

  it('preserves S5 micro-step precision from non-zero baselines and dual-carried-rewind without starting manualNudge or unwinding common lag', async () => {
    vi.useFakeTimers()
    const { official, commentary } = await playingLivePair({
      official: { start: 0, end: 200, current: 100.0004 },
      commentary: { start: 0, end: 200, current: 100 },
    })

    // 1. 100.0004 - 0.01 s -> true S5 no-op: element.currentTime stays 100.0004, zero seeking events, zero manualNudge.
    let seekingEvents = 0
    official.addEventListener('seeking', () => { seekingEvents += 1 })
    await session.applyOffset(0.01)
    expect(official.currentTime).toBeCloseTo(100.0004, 6)
    expect(seekingEvents).toBe(0)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)

    // 1b. 100.0004 - 0.0104 s = 99.99 s (> 0.01 s threshold) -> MUST NOT round 0.0104 to 0.01 and swallow as no-op!
    await session.applyOffset(0.0104)
    expect(official.currentTime).toBeCloseTo(99.99, 6)
    expect(seekingEvents).toBe(1)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)

    // 2. Non-zero baseline 1.10 -> 1.12 (+0.02 s) and 1.10 -> 1.14 (IEEE-754 1.14 - 1.10 > 0.04!):
    // both execute via S5 single-role native seek on a playing live pair with zero manualNudge/settling.
    await session.setPlaying(false)
    await session.applyOffset(1.1)
    await session.setPlaying(true)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.1, 2)

    await session.applyOffset(1.12)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.12, 3)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)

    await session.applyOffset(1.1)
    await session.applyOffset(1.14)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.14, 3)
    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)

    // 3. Dual-carried-rewind { official: 0.20, commentary: 0.40 } (offset = -0.20):
    // -0.19 (+0.01 s) -> S5 no-op; -0.18 (+0.02 s) and -0.16 (+0.04 s) -> single-role net-delta seek
    // without unwinding the 0.20 s common carried lag!
    ;(session as unknown as { applied: { official: number; commentary: number }; requestedOffset: number }).applied = {
      official: 0.2,
      commentary: 0.4,
    }
    ;(session as unknown as { requestedOffset: number }).requestedOffset = -0.2
    const cBefore = commentary.currentTime
    const oBefore = official.currentTime
    let cSeeking = 0
    commentary.addEventListener('seeking', () => { cSeeking += 1 })

    await session.applyOffset(-0.19)
    expect(commentary.currentTime).toBe(cBefore)
    expect(official.currentTime).toBe(oBefore)
    expect(cSeeking).toBe(0)
    expect(session.flush().appliedRewind).toEqual({ official: 0.2, commentary: 0.4 })

    await session.applyOffset(-0.18)
    expect(session.flush().appliedRewind).toEqual({ official: 0.2, commentary: 0.38 })
    expect(session.flush().manualNudging).toBe(false)

    await session.applyOffset(-0.16)
    expect(session.flush().appliedRewind).toEqual({ official: 0.2, commentary: 0.36 })
    expect(session.flush().manualNudging).toBe(false)
  })

  it('aborts manualNudge without crediting progress on a reverse HLS continuity change (3 -> 2) without seeking', async () => {
    vi.useFakeTimers()
    const instances: Array<{ emitCc(cc: number, sn: number): void }> = []
    class FakeHls {
      static isSupported = () => true
      static Events = { MANIFEST_PARSED: 'manifestParsed', LEVEL_LOADED: 'levelLoaded', FRAG_CHANGED: 'fragChanged', ERROR: 'error' }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      handlers = new Map<string, (...args: any[]) => void>()
      levels: unknown[] = []
      media: HTMLVideoElement | null = null
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      destroy = vi.fn()
      constructor() { instances.push(this) }
      on(event: string, handler: (...args: any[]) => void) { this.handlers.set(event, handler) }
      loadSource() {}
      attachMedia(video: HTMLVideoElement) { this.media = video }
      emitCc(cc: number, sn: number) {
        this.handlers.get('fragChanged')?.('fragChanged', { frag: { cc, sn, start: sn * 2, duration: 2 } })
      }
    }
    hlsLoader.load = async () => ({ default: FakeHls }) as unknown as Awaited<ReturnType<typeof hlsLoader.load>>
    let clock = 10_000
    session = new Session({ createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    const hlsSource = { ...source, kind: 'hls' as const, url: 'https://example.test/live-cc.m3u8' }
    await session.loadSource('official', hlsSource)
    await session.loadSource('commentary', hlsSource)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    instances[0]!.emitCc(3, 10)
    await session.setPlaying(true)

    await session.nudgeOffset(0.5)
    expect(session.flush().manualNudging).toBe(true)
    const beforeApplied = { ...session.flush().appliedRewind }

    // Reverse CC 3 -> 2 without dispatching DOM `seeking`: discontinuities stays 0, continuityRevision increments!
    instances[0]!.emitCc(2, 11)
    expect(session.engine.playbackRevisions('official')).toMatchObject({ discontinuities: 0, continuityRevision: 1 })
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 195.5 })
    clock += 100
    await vi.advanceTimersByTimeAsync(100)

    expect(session.flush().manualNudging).toBe(false)
    expect(official.playbackRate).toBe(1)
    expect(session.flush().appliedRewind).toEqual(beforeApplied)
  })

  it('notifies and invalidates offset work on no-seek independent syncPlaybackToLive and forces independent takeover after an unclean timed-out predecessor seek', async () => {
    vi.useFakeTimers()
    await playingLivePair({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 160, current: 157 },
    })

    // 1. No-seek independent syncPlaybackToLive (both already at live edge) still cancels manualNudge,
    // invalidates offset state, clears applied rewind, and notifies subscribers.
    await session.applyOffset(0.5)
    expect(session.flush().manualNudging).toBe(true)
    let notified = 0
    const off = session.subscribe(() => { notified += 1 })
    const moved = await session.syncPlaybackToLive('official', { independent: true })
    await Promise.resolve()
    off()
    expect(moved).toBe(false)
    expect(session.flush().manualNudging).toBe(false)
    expect(session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })
    expect(session.flush().requestedOffsetSeconds).toBe(0)
    expect(notified).toBeGreaterThan(0)

    // 2. Unclean predecessor seek (timed-out offset seek) while syncPlaybackToLive takes over:
    // serialized takeover MUST forbid alignment-preserving mode and jump live roles independently!
    session.dispose()
    const engine = new (await import('../media/mediaEngine')).MediaEngine({ seekTimeoutMs: 25 })
    let clock = 10_000
    session = new Session({ engine, createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const oEl = session.engine.element('official')
    const cEl = session.engine.element('commentary')
    primeMediaElement(oEl, { duration: Infinity, seekableStart: 100, seekableEnd: 210, currentTime: 197 })
    primeMediaElement(cEl, { duration: Infinity, seekableStart: 50, seekableEnd: 170, currentTime: 157 })
    await session.setPlaying(true)

    // Make the first seek on official hang until timeout (no seeked event).
    let hangFirst = true
    const protoDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'currentTime')!
    let oTime = 197
    let oSeeking = false
    Object.defineProperty(oEl, 'currentTime', {
      configurable: true,
      get: () => oTime,
      set: (value: number) => {
        if (hangFirst) {
          hangFirst = false
          oTime = value
          oSeeking = true
          oEl.dispatchEvent(new Event('seeking'))
          return
        }
        oTime = value
        oSeeking = false
        protoDesc.set!.call(oEl, value)
      },
    })
    Object.defineProperty(oEl, 'seeking', { configurable: true, get: () => oSeeking })

    const hangingOffset = session.applyOffset(5)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    // While hangingOffset is mid-seek, trigger non-independent syncPlaybackToLive:
    const takeover = session.syncPlaybackToLive('official', { immediate: true })
    await vi.advanceTimersByTimeAsync(40)
    oSeeking = false
    await Promise.all([hangingOffset, takeover])
    // Because predecessor timed out (clean=false), takeover was forced independent -> autoSync authorization revoked!
    expect(session.flush().autoSync.authorized).toBe(false)
    expect(session.flush().manualNudging).toBe(false)
  })

  it('never rewinds VOD on resetOffset() for sub-deadband live remainder or mid-run manualNudge headroom loss', async () => {
    vi.useFakeTimers()
    let clock = 10_000
    session = new Session({ createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')

    // Case 1: Sub-deadband 0.03 s live rewind pinned at live ceiling + VOD peer.
    // Explicit resetOffset() must NOT enter the net-delta micro-step path to rewind VOD 0.03 s.
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: 600, currentTime: 120 })
    await session.applyOffset(0.03)
    expect(session.flush().appliedRewind).toEqual({ official: 0.03, commentary: 0 })
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 199.97, currentTime: 196.97 })

    const microResetPlan = await session.resetOffset()
    expect(microResetPlan.limited).toBe(true)
    expect(microResetPlan.limitReason).toBe('buffer-limit')
    expect(commentary.currentTime).toBeCloseTo(120, 3)
    expect(session.flush().appliedRewind.commentary).toBe(0)

    // Case 2: resetOffset() from 0.5 s live rewind enters direct manualNudge on live official,
    // then live headroom drops mid-run -> fallback must NOT touch VOD rate or rewind VOD.
    const vodRates: number[] = []
    const rateDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate')!
    Object.defineProperty(commentary, 'playbackRate', {
      configurable: true,
      get: () => rateDesc.get!.call(commentary),
      set: (value: number) => {
        vodRates.push(value)
        rateDesc.set!.call(commentary, value)
      },
    })
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 197 })
    primeMediaElement(commentary, { duration: 600, currentTime: 120 })
    await session.applyOffset(0.5)
    expect(session.flush().appliedRewind).toEqual({ official: 0.5, commentary: 0 })
    await session.setPlaying(true)
    // Give official ample live headroom so resetOffset() enters live 1.25x manualNudge.
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 196.5 })

    const resetPromise = session.resetOffset()
    await resetPromise
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1.25)
    expect(commentary.playbackRate).toBe(1)

    // Advance 200ms normally, then collapse official's live ceiling AND stall official (deltaO = 0)
    // while VOD commentary keeps playing (+0.1 s), forcing `!bothAdvancing`!
    for (let i = 0; i < 2; i += 1) {
      clock += 100
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: official.currentTime + 0.1 * official.playbackRate })
      primeMediaElement(commentary, { duration: 600, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    const stalledOfficial = official.currentTime
    const vodBeforeFallback = commentary.currentTime + 0.1
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: stalledOfficial + 3.05, currentTime: stalledOfficial })
    clock += 100
    // Official stalls at live ceiling (deltaO = 0) while VOD continues advancing (+0.1 s).
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: stalledOfficial + 3.05, currentTime: stalledOfficial })
    primeMediaElement(commentary, { duration: 600, currentTime: vodBeforeFallback })
    await vi.advanceTimersByTimeAsync(100)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()

    expect(vodRates.every(r => r === 1)).toBe(true)
    expect(session.flush().manualNudging).toBe(false)
    expect(commentary.currentTime).toBeCloseTo(vodBeforeFallback, 2)
    expect(session.flush().appliedRewind.commentary).toBe(0)
    expect(session.flush().lastPlan?.limited).toBe(true)
    expect(session.flush().lastPlan?.limitReason).toBe('buffer-limit')
  })

  it('rejects a second native seek that occurs during play() restoration after an active syncNow seek settled', async () => {
    vi.useFakeTimers()
    const makeEstimate = (residual: number, appliedOffsetSeconds: number): FrameMeasurement => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: residual,
        totalOffsetSeconds: appliedOffsetSeconds + residual,
        direction: Math.abs(residual) <= 0.15 ? 'none' : residual > 0 ? 'official' : 'commentary',
        rewindSeconds: Math.abs(residual),
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    })
    const observedAppliedOffsets: number[] = []
    let measureCalls = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      measureCalls += 1
      observedAppliedOffsets.push(request.appliedOffsetSeconds)
      if (measureCalls === 1) return makeEstimate(3, request.appliedOffsetSeconds)
      return makeEstimate(0, request.appliedOffsetSeconds)
    })
    let clock = 10_000
    session = new Session({
      createSampler: () => null,
      measureFrames,
      now: () => clock,
      monotonicNow: () => clock,
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 205, currentTime: 196 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 165, currentTime: 157 })
    await session.setPlaying(true)

    // Hold official.play() restoration after MediaEngine.seekDetailed() settles cleanly (seekDelta=1, nativeSeekDelta=1),
    // then fire a 2nd native seeking+seeked jumping official +2 s (nativeSeekDelta=2) before play() resolves.
    const origPlayO = official.play.bind(official)
    let injectedSecondNativeSeek = false
    vi.spyOn(official, 'play').mockImplementation(async () => {
      if (!injectedSecondNativeSeek) {
        injectedSecondNativeSeek = true
        official.dispatchEvent(new Event('seeking'))
        primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 205, currentTime: official.currentTime + 2 })
        official.dispatchEvent(new Event('seeked'))
      }
      return origPlayO()
    })

    const running = session.syncNow()
    // Advance playback steadily for settle + verification sampling.
    for (let i = 0; i < 60; i += 1) {
      clock += 100
      if (!official.paused) {
        primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 205 + i * 0.1, currentTime: official.currentTime + 0.1 * official.playbackRate })
      }
      if (!commentary.paused) {
        primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 165 + i * 0.1, currentTime: commentary.currentTime + 0.1 * commentary.playbackRate })
      }
      await vi.advanceTimersByTimeAsync(100)
    }
    const result = await running
    expect(injectedSecondNativeSeek).toBe(true)
    expect(result.phase).toBe('done')
    // Because the 2nd native seek during play() restoration contaminated the landing,
    // AutoSyncController MUST NOT have accounted the contaminated landing (~1 s) before verification!
    expect(observedAppliedOffsets[0]).toBe(0)
    expect(observedAppliedOffsets[1]).toBe(0)
  })

  it('refuses peer-relative partial deduction in runLiveRolesInner when the non-planned peer suffers a native seek jump', async () => {
    session = new Session({ createSampler: () => null })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 196 })
    // Make commentary a playing VOD stream (not planned in live jump) and rewind official by 10 s.
    primeMediaElement(commentary, { duration: 600, currentTime: 100 })
    await session.setPlaying(true)
    await session.seekPlayback('official', -10)
    expect(session.flush().appliedRewind.official).toBe(10)

    // Partial live seek on official (+3 s, returns false) while commentary natively seeks forward +1 s.
    // Without peer timeline validation, netMove = 3 - 1 = +2 s would wrongly deduct appliedRewind to 8 s.
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async () => {
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 189 })
      commentary.dispatchEvent(new Event('seeking'))
      primeMediaElement(commentary, { duration: 600, currentTime: 101 })
      commentary.dispatchEvent(new Event('seeked'))
      return false
    })

    const ok = await session.syncPlaybackToLive('official', { immediate: true, independent: true })
    expect(ok).toBe(false)
    // Peer jumped natively -> relative accounting MUST be rejected (appliedRewind stays 10, not corrupted by peer jump).
    expect(session.flush().appliedRewind.official).toBe(10)
  })

  it('fails syncLiveAndAlign with seek-failed instead of aligning on stale appliedRewind after an unclean live seek landing at the edge', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)
    await session.applyOffset(10)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    expect(session.offsetBusy).toBe(false)
    expect(session.flush().appliedRewind.official).toBe(10)
    expect(official.currentTime).toBeCloseTo(187, 2)

    // Inject an extra native `seeking` during official's live seek while landing right at 197:
    // MediaEngine.seekDetailed() settles with ok: true, clean: false (nativeSeekDelta === 2).
    const protoDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'currentTime')!
    let injectDirty = true
    Object.defineProperty(official, 'currentTime', {
      configurable: true,
      get: () => protoDesc.get!.call(official),
      set: (value: number) => {
        if (injectDirty) {
          injectDirty = false
          official.dispatchEvent(new Event('seeking'))
        }
        protoDesc.set!.call(official, value)
      },
    })

    const result = await session.syncLiveAndAlign()
    expect(injectDirty).toBe(false)
    expect(official.currentTime).toBeCloseTo(197, 2)
    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    // Unclean live seek did not falsely zero appliedRewind or launch alignment on a dirty baseline.
    expect(session.flush().appliedRewind.official).toBe(10)
  })

  it('defers runLiveRolesInner rewind clearing until after play() restoration and preserves rewind on a 2nd native seek during play()', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)
    await session.applyOffset(10)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    expect(session.offsetBusy).toBe(false)
    expect(session.flush().appliedRewind.official).toBe(10)

    // Let MediaEngine.seekDetailed() settle cleanly at 197 (seekDelta=1, nativeSeekDelta=1),
    // then inject a 2nd native seeking+seeked jumping official back to 187 during play() restoration!
    const origPlayO = official.play.bind(official)
    let injectedDuringPlay = false
    vi.spyOn(official, 'play').mockImplementation(async () => {
      if (!injectedDuringPlay) {
        injectedDuringPlay = true
        official.dispatchEvent(new Event('seeking'))
        primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 187 })
        official.dispatchEvent(new Event('seeked'))
      }
      return origPlayO()
    })

    const result = await session.syncLiveAndAlign()
    expect(injectedDuringPlay).toBe(true)
    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    // Deferred commit MUST NOT have zeroed appliedRewind before play() restoration re-verification!
    expect(session.flush().appliedRewind.official).toBe(10)
  })

  it('preserves unclean predecessor status during dual-live serialized takeover when both streams already sit at the live edge', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)
    await session.applyOffset(10)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    expect(session.offsetBusy).toBe(false)
    expect(session.flush().appliedRewind.official).toBe(10)

    // Hold official's seekPlaybackTo(197) mid-seek while injecting an extra native `seeking`
    // so it lands right at the live edge (197) with `clean: false` while commentary is also at 157.
    const originalSeek = session.engine.seek.bind(session.engine)
    let releasePredecessor!: () => void
    const heldPredecessor = new Promise<void>(resolve => { releasePredecessor = resolve })
    const protoDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'currentTime')!
    let injectDirty = true
    Object.defineProperty(official, 'currentTime', {
      configurable: true,
      get: () => protoDesc.get!.call(official),
      set: (value: number) => {
        if (injectDirty) {
          injectDirty = false
          official.dispatchEvent(new Event('seeking'))
        }
        protoDesc.set!.call(official, value)
      },
    })
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      await heldPredecessor
      return originalSeek(role, target, opts)
    })

    const prior = session.seekPlaybackTo('official', 197)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const alignPromise = session.syncLiveAndAlign()
    releasePredecessor()
    const [, result] = await Promise.all([prior, alignPromise])
    expect(injectDirty).toBe(false)
    expect(official.currentTime).toBeCloseTo(197, 2)
    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    // No-lag takeover branch MUST NOT wipe appliedRewind or mask the dirty predecessor!
    expect(session.flush().appliedRewind.official).toBe(10)
  })

  it('rejects syncLiveAndAlign and preserves rewind when an unmoved live peer jumps during play() restoration in runLiveRolesInner', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)
    // Official lags at 187 (planned), while commentary sits at 157 (unmoved) with stale carried rewind 1 s.
    ;(session as unknown as { applied: { official: number; commentary: number }; requestedOffset: number }).applied = {
      official: 10,
      commentary: 1,
    }
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 187 })

    // Official seeks cleanly to 197, but unmoved commentary suffers a native seek back 10 s during play() restoration!
    const origPlayC = commentary.play.bind(commentary)
    let jumpedUnmoved = false
    vi.spyOn(commentary, 'play').mockImplementation(async () => {
      if (!jumpedUnmoved) {
        jumpedUnmoved = true
        commentary.dispatchEvent(new Event('seeking'))
        primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 147 })
        commentary.dispatchEvent(new Event('seeked'))
      }
      return origPlayC()
    })

    const result = await session.syncLiveAndAlign()
    expect(jumpedUnmoved).toBe(true)
    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().appliedRewind.commentary).toBe(1)
  })

  it('still runs resetOffset serialized fallback when a delayed tick both exhausts live headroom and pushes error past the seek boundary', async () => {
    vi.useFakeTimers()
    let clock = 10_000
    session = new Session({ createSampler: () => null, now: () => clock, monotonicNow: () => clock })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    const vodRates: number[] = []
    const rateDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate')!
    Object.defineProperty(commentary, 'playbackRate', {
      configurable: true,
      get: () => rateDesc.get!.call(commentary),
      set: (value: number) => {
        vodRates.push(value)
        rateDesc.set!.call(commentary, value)
      },
    })

    // Mixed live official (0.5 s rewind, ample initial headroom) + VOD commentary.
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 204, currentTime: 197 })
    primeMediaElement(commentary, { duration: 600, currentTime: 120 })
    await session.applyOffset(0.5)
    expect(session.flush().appliedRewind).toEqual({ official: 0.5, commentary: 0 })
    await session.setPlaying(true)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 204, currentTime: 196.5 })

    await session.resetOffset()
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1.25)

    // Simulate a single delayed 1.7 s tick: live official stalls at live ceiling (0 headroom)
    // while VOD advances +1.7 s -> |error| jumps from 0.5 s to 2.2 s (>= 2.0 s seek boundary)!
    clock += 1_700
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 199.55, currentTime: 196.5 })
    primeMediaElement(commentary, { duration: 600, currentTime: 121.7 })
    await vi.advanceTimersByTimeAsync(100)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()

    expect(vodRates.every(r => r === 1)).toBe(true)
    expect(session.flush().manualNudging).toBe(false)
    expect(commentary.currentTime).toBeCloseTo(121.7, 2)
    expect(session.flush().appliedRewind.commentary).toBe(0)
    expect(session.flush().lastPlan?.limited).toBe(true)
    expect(session.flush().lastPlan?.limitReason).toBe('buffer-limit')
  })

  it('preserves dirty predecessor state when a waiting syncPlaybackToLive is superseded by syncLiveAndAlign on offsetDrain completion', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)
    await session.applyOffset(10)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    expect(session.offsetBusy).toBe(false)
    expect(session.flush().appliedRewind.official).toBe(10)

    // Hold a dirty offset seek back to 0 (landing at live edge 197 with extra native seeking -> clean=false).
    const originalSeek = session.engine.seek.bind(session.engine)
    let releaseDirtyOffset!: () => void
    const heldDirtyOffset = new Promise<void>(resolve => { releaseDirtyOffset = resolve })
    const protoDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'currentTime')!
    let injectDirty = true
    Object.defineProperty(official, 'currentTime', {
      configurable: true,
      get: () => protoDesc.get!.call(official),
      set: (value: number) => {
        if (injectDirty) {
          injectDirty = false
          official.dispatchEvent(new Event('seeking'))
        }
        protoDesc.set!.call(official, value)
      },
    })
    vi.spyOn(session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      await heldDirtyOffset
      return originalSeek(role, target, opts)
    })

    // 1. Start dirty offset seek; 2. Queue syncPlaybackToLive() waiting on it;
    // 3. Inside offsetDrain completion notify (offsetBusy === false, activeOffsetSeek === null),
    //    launch syncLiveAndAlign() which supersedes the waiting syncPlaybackToLive()!
    const dirtyOffsetPromise = session.resetOffset()
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const firstTakeover = session.syncPlaybackToLive('official', { immediate: true })
    let alignPromise: Promise<AutoSyncRunResult> | null = null
    const off = session.subscribe(() => {
      if (!alignPromise && !session.offsetBusy) {
        alignPromise = session.syncLiveAndAlign()
      }
    })
    releaseDirtyOffset()
    await Promise.all([dirtyOffsetPromise, firstTakeover])
    off()
    expect(alignPromise).not.toBeNull()
    const alignResult = await alignPromise!
    expect(injectDirty).toBe(false)
    expect(official.currentTime).toBeCloseTo(197, 2)
    expect(alignResult.phase).toBe('failed')
    expect(alignResult.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().appliedRewind.official).toBe(10)
  })

  it('rejects syncLiveAndAlign and preserves rewind when a live stream is already mid-seek at baseline (fast path and unmoved play() path)', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)

    let cSeeking = true
    Object.defineProperty(commentary, 'seeking', { configurable: true, get: () => cSeeking })

    // Case A: Both report currentTime at the live edge (fast path lagging.length === 0),
    // but commentary is already mid-seek (`seeking === true`) -> must NOT clear rewind or align.
    ;(session as unknown as { applied: { official: number; commentary: number }; requestedOffset: number }).applied = {
      official: 0,
      commentary: 2,
    }
    const fastResult = await session.syncLiveAndAlign()
    expect(fastResult.phase).toBe('failed')
    expect(fastResult.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().appliedRewind.commentary).toBe(2)

    // Case B: Official lags at 187 (planned), commentary sits at 157 (unmoved) with pre-existing `seeking === true`
    // that clears to `false` (with zero revision change) BEFORE official.play() resolves!
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 187 })
    ;(session as unknown as { applied: { official: number; commentary: number }; requestedOffset: number }).applied = {
      official: 10,
      commentary: 2,
    }
    const origPlayO = official.play.bind(official)
    vi.spyOn(official, 'play').mockImplementationOnce(async () => {
      cSeeking = false
      return origPlayO()
    })
    const unmovedResult = await session.syncLiveAndAlign()
    expect(cSeeking).toBe(false)
    expect(unmovedResult.phase).toBe('failed')
    expect(unmovedResult.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
    expect(session.flush().appliedRewind.commentary).toBe(2)
  })

  it('fails syncLiveAndAlign when a queued predecessor moves official behind the edge and takeover lands short even though pre-queue hadLag was false', async () => {
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => ({
      samples: { official: 40, commentary: 40 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: request.appliedOffsetSeconds,
        direction: 'none',
        rewindSeconds: 0,
        confidence: 0.95,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 40,
        commentaryEvents: 40,
      },
    }))
    session = new Session({ createSampler: () => null, measureFrames })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    // Both streams start right at the live edge (pre-queue hadLag === false!).
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)

    const originalSeek = session.engine.seek.bind(session.engine)
    let releasePredecessor!: () => void
    const heldPredecessor = new Promise<void>(resolve => { releasePredecessor = resolve })
    let seekCall = 0
    vi.spyOn(session.engine, 'seek').mockImplementation(async (role, target, opts) => {
      seekCall += 1
      if (seekCall === 1) {
        // Predecessor seekPlaybackTo('official', 187) settles cleanly at 187 AFTER syncLiveAndAlign queued.
        await heldPredecessor
        return originalSeek(role, target, opts)
      }
      // Takeover live seek back to 197 lands cleanly but partially at 188 (synced=false, unclean=false, still lagging).
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 188 })
      return false
    })

    const prior = session.seekPlaybackTo('official', 187)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    // At queue time official is STILL at 197 (no live lag yet!).
    expect(official.currentTime).toBeCloseTo(197, 2)
    const alignPromise = session.syncLiveAndAlign()
    releasePredecessor()
    const [, alignResult] = await Promise.all([prior, alignPromise])
    expect(seekCall).toBe(2)
    expect(official.currentTime).toBeCloseTo(188, 2)
    expect(alignResult.phase).toBe('failed')
    expect(alignResult.failure?.kind).toBe('seek-failed')
    expect(measureFrames).not.toHaveBeenCalled()
  })

  it('keeps audible commentary strictly within [0.95, 1.05], widens muted official to [0.75, 1.25], and narrows synchronously on unmute or audio switch', async () => {
    vi.useFakeTimers()
    const { official, commentary, stepPlayback } = await playingLivePair()

    // 1. Audible commentary (unmuted, volume=1) stays strictly at 0.95x when nudging -0.5 s.
    await session.applyOffset(-0.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(commentary.playbackRate).toBe(0.95)
    expect(official.playbackRate).toBe(1)
    session.cancelManualNudge(false)

    // Reset back to 0 offset cleanly, then start muted official nudge at 0.75x.
    await session.resetOffset()
    await session.applyOffset(0.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.75)

    // Track the exact playbackRate active at the instant official.muted is cleared (setVolume / switchAudioRole).
    let unmuteObservedRate = NaN
    const origSetMuted = session.engine.setMuted.bind(session.engine)
    const setMutedSpy = vi.spyOn(session.engine, 'setMuted').mockImplementation((role, muted) => {
      if (role === 'official' && !muted && Number.isNaN(unmuteObservedRate)) {
        unmuteObservedRate = official.playbackRate
      }
      origSetMuted(role, muted)
    })

    // Unmuting official mid-nudge must narrow playbackRate to 0.95x BEFORE audio output becomes unmuted!
    session.setVolume('official', 0.6)
    expect(unmuteObservedRate).toBe(0.95)
    expect(official.playbackRate).toBe(0.95)

    // Muting again widens back on subsequent ticks and finishes cleanly.
    session.setMuted('official', true)
    await stepPlayback(200)
    expect(official.playbackRate).toBe(0.75)

    // switchAudioRole() soloing official also narrows official BEFORE unmuting!
    expect(session.flush().manualNudging).toBe(true)
    let switchObservedRate = NaN
    setMutedSpy.mockImplementation((role, muted) => {
      if (role === 'official' && !muted && Number.isNaN(switchObservedRate)) {
        switchObservedRate = official.playbackRate
      }
      origSetMuted(role, muted)
    })
    expect(session.switchAudioRole()).toBe('official')
    expect(switchObservedRate).toBe(0.95)
    expect(official.playbackRate).toBe(0.95)
    setMutedSpy.mockRestore()
    await stepPlayback(12_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 0.5)).toBeLessThanOrEqual(0.05)
  })

  it('caps local nudge rates to [0.95, 1.05] during active LAN cast even when locally muted', async () => {
    vi.useFakeTimers()
    const { official, stepPlayback } = await playingLivePair()

    session.setCastActive(true)
    session.setTransientMute('official', true)
    await session.applyOffset(0.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(0.95)

    // Enabling cast mid-nudge also synchronously narrows an active wide nudge to [0.95, 1.05].
    session.setCastActive(false)
    await stepPlayback(200)
    expect(official.playbackRate).toBe(0.75)
    session.setCastActive(true)
    expect(official.playbackRate).toBe(0.95)
  })

  it('protects live edge during wide 1.25x manual nudge by stepping down in [0.25, 0.5) and switching to slowing peer below 0.25 s', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, c, stepPlayback, advanceClock } = await playingLivePair({
      official: { start: 100, end: 205, current: 197 },
      commentary: { start: 50, end: 165, current: 162 },
    })

    // Seed 2.0 s rewind on muted official via coarse seek, leaving ample headroom (> 1.0 s).
    await session.applyOffset(2.0)
    expect(session.flush().appliedRewind.official).toBeCloseTo(2.0, 2)

    // Unwind -0.5 s -> muted official enters direct nudge at 1.25x.
    await session.applyOffset(1.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBe(1.25)

    // Tighten official's live ceiling into [0.25, 0.5) headroom -> automatically steps speed down to <= 1.05x.
    o.end = official.currentTime + 3.4 // safeEnd = currentTime + 0.4
    advanceClock(100)
    c.end += 0.1
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime + 0.125 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
    await vi.advanceTimersByTimeAsync(100)
    expect(official.playbackRate).toBeGreaterThan(1)
    expect(official.playbackRate).toBeLessThanOrEqual(1.05)

    // Tighten official's live ceiling below 0.25 s -> stops accelerating official and switches to slowing commentary (0.95x).
    o.end = official.currentTime + 3.1 // safeEnd = currentTime + 0.1
    advanceClock(100)
    c.end += 0.1
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime + 0.1 * official.playbackRate })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: c.start, seekableEnd: c.end, currentTime: commentary.currentTime + 0.1 })
    await vi.advanceTimersByTimeAsync(100)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(0.95)

    await stepPlayback(12_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 1.5)).toBeLessThanOrEqual(0.05)
  })

  it('keeps composed peerFollowRate * localNudge within tight live headroom ceiling (0.4s -> <= 1.05x)', async () => {
    vi.useFakeTimers()
    const { official, commentary, o, c, stepPlayback } = await playingLivePair({
      official: { start: 100, end: 205, current: 197 },
      commentary: { start: 50, end: 165, current: 162 },
    })

    // Seed 2.0 s rewind on muted official, then tighten headroom to 0.4 s ([0.25, 0.5) band -> 1.05x ceiling).
    await session.applyOffset(2.0)
    expect(session.flush().appliedRewind.official).toBeCloseTo(2.0, 2)
    o.end = official.currentTime + 3.4 // safeEnd = currentTime + 0.4
    primeMediaElement(official, { duration: Infinity, seekableStart: o.start, seekableEnd: o.end, currentTime: official.currentTime })

    // Unwind -0.5 s while headroom = 0.4 s -> muted official enters nudge capped at <= 1.05x.
    await session.applyOffset(1.5)
    expect(session.flush().manualNudging).toBe(true)
    expect(official.playbackRate).toBeGreaterThan(1)
    expect(official.playbackRate).toBeLessThanOrEqual(1.05)

    // Raising peerFollowRate to 1.04x between polls must NEVER push composed rate to 1.092x!
    session.setPeerFollowRate(1.04)
    expect(official.playbackRate).toBeLessThanOrEqual(1.05)
    expect(commentary.playbackRate).toBe(1.04)

    // Subsequent poll ticks continue respecting the ceiling under 1.04x peer-follow and settle cleanly.
    o.end += 5 // relax live end as stream progresses while staying within test loop
    c.end += 5
    await stepPlayback(1_000)
    expect(official.playbackRate).toBeLessThanOrEqual(1.25)

    session.clearPeerFollowRate()
    await stepPlayback(10_000)
    expect(session.flush().manualNudging).toBe(false)
    expect(Math.abs(session.flush().offsetSeconds - 1.5)).toBeLessThanOrEqual(0.05)
  })

  it('reconciles physically impossible live appliedRewind before manual syncNow and on normal live-edge sync', async () => {
    vi.useFakeTimers()
    let clock = 10_000
    const observedAppliedOffsets: number[] = []
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      observedAppliedOffsets.push(request.appliedOffsetSeconds)
      return {
        samples: { official: 40, commentary: 40 },
        estimate: {
          status: 'ok',
          residualSeconds: 0,
          totalOffsetSeconds: request.appliedOffsetSeconds,
          direction: 'none',
          rewindSeconds: 0,
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 40,
          commentaryEvents: 40,
        },
      }
    })
    session = new Session({
      createSampler: () => null,
      measureFrames,
      now: () => clock,
      monotonicNow: () => clock,
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
    await session.setPlaying(true)

    // Rewind official by 40 s (197 -> 157), then simulate an unrecorded live-edge snap back to 197
    // (only 3 s behind seekableEnd=200, making applied.official=40 physically impossible).
    await session.applyOffset(40)
    await vi.advanceTimersByTimeAsync(0)
    expect(session.flush().appliedRewind.official).toBe(40)
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })

    // Manual syncNow() MUST reconcile applied.official down to <= 3 s before calling measureFrames,
    // preventing stale applied=40 + real residual=30 from falsely failing >60s offset-out-of-range!
    const running = session.syncNow()
    for (let i = 0; i < 20; i += 1) {
      clock += 100
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200 + i * 0.1, currentTime: official.currentTime + 0.1 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160 + i * 0.1, currentTime: commentary.currentTime + 0.1 })
      await vi.advanceTimersByTimeAsync(100)
    }
    const result = await running
    expect(result.phase).toBe('done')
    expect(observedAppliedOffsets[0]).toBeLessThanOrEqual(3)
    expect(session.flush().appliedRewind.official).toBeLessThanOrEqual(3)

    // Repeated alignment-preserving normal syncPlaybackToLive when official's live tail stalls at
    // currentTime MUST preserve alignment and never strip applied rewind to desync the pair!
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 210, currentTime: 207 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 170, currentTime: 167 })
    await session.applyOffset(20)
    await vi.advanceTimersByTimeAsync(0)
    expect(session.flush().appliedRewind.official).toBe(20)
    // Simulate official's tail stalling at 190 while commentary keeps advancing to 180 (both remain aligned).
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 190, currentTime: 187 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 190, currentTime: 167 })
    const commentaryBefore = commentary.currentTime
    await session.syncPlaybackToLive('official', { immediate: true })
    await session.syncPlaybackToLive('official', { immediate: true })
    expect(session.flush().appliedRewind.official).toBe(20)
    expect(commentary.currentTime).toBeCloseTo(commentaryBefore, 2)

    // Independent live sync explicitly clears impossible stale rewind when already at live edge.
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 210, currentTime: 207 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 170, currentTime: 167 })
    await session.syncPlaybackToLive('official', { immediate: true, independent: true })
    expect(session.flush().appliedRewind.official).toBe(0)
  })

  it('cancels an in-flight auto-sync on onMediaReset so stale pre-reset appliedRewind cannot overwrite post-recovery reconciliation', async () => {
    vi.useFakeTimers()
    const { hlsLoader } = await import('../media/hlsController')
    const originalLoad = hlsLoader.load
    const fakeInstances: Array<{
      handlers: Map<string, (...args: unknown[]) => void>
      recoverMediaError: ReturnType<typeof vi.fn>
    }> = []
    class FakeHls {
      static isSupported = () => true
      static Events = {
        MANIFEST_PARSED: 'manifestParsed',
        LEVEL_LOADED: 'levelLoaded',
        LEVEL_SWITCHING: 'levelSwitching',
        LEVEL_SWITCHED: 'levelSwitched',
        FRAG_CHANGED: 'fragChanged',
        ERROR: 'error',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      handlers = new Map<string, (...args: unknown[]) => void>()
      levels: unknown[] = []
      media: HTMLVideoElement | null = null
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      recoverMediaError = vi.fn()
      destroy = vi.fn()
      constructor() { fakeInstances.push(this) }
      on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler) }
      loadSource() {}
      attachMedia(video: HTMLVideoElement) { this.media = video; video.src = 'blob:fake-hls' }
    }
    hlsLoader.load = async () => ({ default: FakeHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)
    let clock = 10_000
    let releaseVerify!: () => void
    let measureCount = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      measureCount += 1
      if (measureCount === 1) {
        return {
          samples: { official: 40, commentary: 40 },
          estimate: {
            status: 'ok',
            residualSeconds: 15,
            totalOffsetSeconds: request.appliedOffsetSeconds + 15,
            direction: 'official',
            rewindSeconds: Math.abs(request.appliedOffsetSeconds + 15),
            confidence: 0.96,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 40,
            commentaryEvents: 40,
          },
        }
      }
      await new Promise<void>(resolve => { releaseVerify = resolve })
      return { samples: { official: 0, commentary: 0 }, reason: 'interrupted', message: 'interrupted' }
    })
    try {
      session = new Session({
        createSampler: () => null,
        measureFrames,
        now: () => clock,
        monotonicNow: () => clock,
      })
      const hlsSource = { ...source, kind: 'hls' as const, url: 'https://example.test/live.m3u8' }
      await session.loadSource('official', hlsSource)
      await session.loadSource('commentary', source)
      const official = session.engine.element('official')
      const commentary = session.engine.element('commentary')
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160, currentTime: 157 })
      await session.setPlaying(true)

      const run = session.syncNow()
      for (let i = 0; i < 12 && measureCount < 2; i += 1) {
        clock += 100
        primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200 + i * 0.1, currentTime: official.currentTime + 0.1 })
        primeMediaElement(commentary, { duration: Infinity, seekableStart: 50, seekableEnd: 160 + i * 0.1, currentTime: commentary.currentTime + 0.1 })
        await vi.advanceTimersByTimeAsync(100)
      }
      expect(measureCount).toBe(2)
      expect(session.flush().appliedRewind.official).toBeCloseTo(15, 0)

      // Fatal MEDIA_ERROR triggers onMediaReset (cancels in-flight syncNow) and recovers at live edge (199 of 202).
      fakeInstances[0]!.handlers.get('error')?.('error', { type: 'mediaError', fatal: true, details: 'fragParsingError' })
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 199 })
      official.dispatchEvent(new Event('playing'))
      releaseVerify()
      const res = await run
      expect(res.failure?.kind).toBe('cancelled')
      // Reconciled post-recovery rewind (<= 3 s) must NOT be overwritten back to pre-reset 15 s!
      expect(session.flush().appliedRewind.official).toBeLessThanOrEqual(3)
    } finally {
      hlsLoader.load = originalLoad
    }
  })

  it('defers media-reset live rewind reconciliation until seeked when onRecovered fires while seeking', async () => {
    const { hlsLoader } = await import('../media/hlsController')
    const originalLoad = hlsLoader.load
    const fakeInstances: Array<{
      handlers: Map<string, (...args: unknown[]) => void>
      recoverMediaError: ReturnType<typeof vi.fn>
    }> = []
    class FakeHls {
      static isSupported = () => true
      static Events = {
        MANIFEST_PARSED: 'manifestParsed',
        LEVEL_LOADED: 'levelLoaded',
        LEVEL_SWITCHING: 'levelSwitching',
        LEVEL_SWITCHED: 'levelSwitched',
        FRAG_CHANGED: 'fragChanged',
        ERROR: 'error',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      handlers = new Map<string, (...args: unknown[]) => void>()
      levels: unknown[] = []
      media: HTMLVideoElement | null = null
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      recoverMediaError = vi.fn()
      destroy = vi.fn()
      constructor() { fakeInstances.push(this) }
      on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler) }
      loadSource() {}
      attachMedia(video: HTMLVideoElement) { this.media = video; video.src = 'blob:fake-hls' }
    }
    hlsLoader.load = async () => ({ default: FakeHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)
    try {
      session = new Session({ createSampler: () => null })
      const hlsSource = { ...source, kind: 'hls' as const, url: 'https://example.test/live.m3u8' }
      await session.loadSource('official', hlsSource)
      const official = session.engine.element('official')
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
      await session.seekPlaybackTo('official', 177)
      expect(session.flush().appliedRewind.official).toBeCloseTo(20, 0)

      // Fatal MEDIA_ERROR triggers onMediaReset, then HLS fires `canplay`/`playing` while `seeking` is still true.
      fakeInstances[0]!.handlers.get('error')?.('error', { type: 'mediaError', fatal: true, details: 'fragParsingError' })
      Object.defineProperty(official, 'seeking', { configurable: true, writable: true, value: true })
      primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 199 })
      official.dispatchEvent(new Event('playing'))
      await Promise.resolve()
      // Still seeking -> reconciliation waits instead of dropping the pending reset flag.
      expect(session.flush().appliedRewind.official).toBeCloseTo(20, 0)

      // Once seeking settles and `seeked` fires, reconciliation clamps the impossible 20 s rewind to <= 3 s.
      Object.defineProperty(official, 'seeking', { configurable: true, writable: true, value: false })
      official.dispatchEvent(new Event('seeked'))
      await Promise.resolve()
      expect(session.flush().appliedRewind.official).toBeLessThanOrEqual(3)
    } finally {
      hlsLoader.load = originalLoad
    }
  })

  it('reconciles stale impossible live rewind on queued unaligned syncPlaybackToLive', async () => {
    session = new Session({ createSampler: () => null })
    await session.loadSource('official', source)
    const official = session.engine.element('official')
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 197 })
    await session.seekPlaybackTo('official', 177)
    expect(session.flush().appliedRewind.official).toBeCloseTo(20, 0)

    // Unrecorded jump back to live edge leaves appliedRewind.official physically impossible.
    primeMediaElement(official, { duration: Infinity, seekableStart: 100, seekableEnd: 202, currentTime: 199 })
    // Queue a seek that becomes stale before dispatch, immediately followed by normal syncPlaybackToLive
    // so syncPlaybackToLiveDetailed executes its queued unaligned no-seek branch.
    const queuedSeek = session.seekPlaybackTo('official', 190)
    const liveSync = session.syncPlaybackToLive('official')
    await Promise.all([queuedSeek, liveSync])
    expect(session.flush().appliedRewind.official).toBeLessThanOrEqual(3)
  })

  it('binds active local buffer retention to the mounted descriptor (next-load isolation) and ignores mismatched staged buffer states', async () => {
    let bufferListener: ((state: import('../../electron/bufferManager').BufferState) => void) | undefined
    let finishSwitch!: (value: unknown) => void
    const switchQualityCalled = new Promise<void>(resolve => {
      vi.stubGlobal('streamSyncer', {
        invoke: vi.fn((method: string) => {
          if (method === 'switchQuality') {
            resolve()
            return new Promise(done => { finishSwitch = done })
          }
          return Promise.resolve({ ok: true, value: {} })
        }),
        subscribeDanmaku: () => () => {},
        subscribeBuffer: (cb: (state: import('../../electron/bufferManager').BufferState) => void) => {
          bufferListener = cb
          return () => { bufferListener = undefined }
        },
      })
    })
    try {
      session = new Session({ createSampler: () => null })
      const bufferedOfficial = {
        ...source,
        url: 'app://app/buffer/s1/official/g1/index.m3u8',
        sourceQuality: '1080',
        sourceQualities: [{ id: '1080', label: '原画' }, { id: '720', label: '超清' }],
        producerId: 101,
        bufferGeneration: 1,
        bufferRetainSeconds: 180,
      }
      const bufferedCommentary = {
        ...source,
        url: 'app://app/buffer/s1/commentary/g1/index.m3u8',
        producerId: 202,
        bufferGeneration: 1,
        bufferRetainSeconds: 300,
      }
      await session.loadSource('official', bufferedOfficial)
      await session.loadSource('commentary', bufferedCommentary)
      primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 400, currentTime: 397 })
      primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 400, currentTime: 397 })

      expect(session.flush().offsetLimits).toEqual({ official: 180, commentary: 300 })
      expect(session.flush().autoAlignLimits).toEqual({ official: 180, commentary: 180 })

      // Changing preference to 60 s does NOT alter mounted buffered streams ("下次生效").
      session.updateSettings({ bufferRetentionSeconds: 60 })
      expect(session.flush().offsetLimits).toEqual({ official: 180, commentary: 300 })

      // Manual offset reaches full 300 s on commentary while clamping at 180 s on official.
      await session.applyOffset(-260)
      expect(session.flush().requestedOffsetSeconds).toBe(-260)
      await session.applyOffset(260)
      expect(session.flush().requestedOffsetSeconds).toBe(180)

      // During an in-flight quality switch (qualityBusy=true), a committed/staged buffer state for g2 (60 s)
      // updates bufferStates BEFORE g2 is mounted — the still-mounted g1 descriptor MUST keep 180 s!
      const pendingSwitch = session.changeSourceQuality('official', '720')
      await switchQualityCalled
      // Identity-less `starting` state (no url, no stream metadata) must also NOT overwrite mounted 180 s descriptor.
      bufferListener?.({
        role: 'official',
        state: 'starting',
        seconds: 0,
        retainSeconds: 30,
      })
      expect(session.flush().offsetLimits).toEqual({ official: 180, commentary: 300 })

      bufferListener?.({
        role: 'official',
        state: 'ready',
        seconds: 4,
        retainSeconds: 60,
        url: 'app://app/buffer/s1/official/g2/index.m3u8',
        stream: { producerId: 101, bufferGeneration: 2, bufferRetainSeconds: 60 },
      })
      expect(session.flush().offsetLimits).toEqual({ official: 180, commentary: 300 })

      // Once quality switch finishes and mounts g2 (60 s), official's effective retention switches cleanly to 60 s.
      finishSwitch({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'direct',
            channel: 'test',
            kind: 'progressive',
            url: 'app://app/buffer/s1/official/g2/index.m3u8',
            label: '测试',
            requiresProxy: false,
            quality: '720',
            qualities: [{ id: '1080', label: '原画' }, { id: '720', label: '超清' }],
            producerId: 101,
            bufferGeneration: 2,
            bufferRetainSeconds: 60,
          },
        },
      })
      await pendingSwitch
      expect(session.flush().offsetLimits).toEqual({ official: 60, commentary: 300 })
      expect(session.flush().autoAlignLimits).toEqual({ official: 60, commentary: 180 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('offers align-live-lag recovery under asymmetric limits even when sign flips to a larger magnitude within the opposite cap, and scales post-live-sync match window', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      if (call === 1) {
        return {
          samples: { official: 120, commentary: 120 },
          reason: 'offset-out-of-range',
          measuredResidualSeconds: 40,
          measuredOffsetSeconds: 40,
          limitSeconds: 30,
          message: '两路相差约 40 秒（最多支持 30 秒），请确认是同一局或先追新',
        }
      }
      const residual = request.fresh ? 0 : -60 - request.appliedOffsetSeconds
      const total = request.appliedOffsetSeconds + residual
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: residual,
          totalOffsetSeconds: total,
          direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
          rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    })
    let mono = 10_000
    session = new Session({ measureFrames, monotonicNow: () => mono })
    await session.loadSource('official', {
      ...source,
      url: 'app://app/buffer/asym/official/g1/index.m3u8',
      bufferRetainSeconds: 30,
    })
    await session.loadSource('commentary', {
      ...source,
      url: 'app://app/buffer/asym/commentary/g1/index.m3u8',
      bufferRetainSeconds: 180,
    })
    for (const role of ['official', 'commentary'] as const) {
      Object.defineProperty(session.engine.element(role), 'videoWidth', { configurable: true, value: 1920 })
      Object.defineProperty(session.engine.element(role), 'videoHeight', { configurable: true, value: 1080 })
    }
    // Official at live edge (397/400), commentary lagging 100 s (297/400):
    // Measured gap is +40 s (> official 30 s limit); syncing commentary to live shifts gap to -60 s,
    // whose magnitude (60) is LARGER than 40 yet strictly within commentary's 180 s limit!
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 360, seekableEnd: 400, currentTime: 397 })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 200, seekableEnd: 400, currentTime: 297 })
    await session.setPlaying(true)
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      mono += ms
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        primeMediaElement(video, {
          duration: Infinity,
          seekableStart: role === 'official' ? 360 : 200,
          seekableEnd: Math.max(400, video.currentTime + ms / 1000 * video.playbackRate),
          currentTime: video.currentTime + ms / 1000 * video.playbackRate,
        })
      }
    })

    const failed = await session.syncNow()
    expect(failed.failure?.kind).toBe('frame-match')
    expect(session.flush().playbackRecovery).toMatchObject({
      kind: 'align-live-lag',
      reason: 'offset-out-of-range',
      gapSeconds: 40,
      limitSeconds: 30,
    })

    const recovered = await session.syncLiveAndAlign()
    expect(recovered.phase).toBe('done')
    expect(recovered.applied).toBe(true)
    // Post-live-sync match window scales to max(autoAlignLimits) + 15 = 195 s!
    expect(measureFrames.mock.calls[1]![0].windowMs).toBeGreaterThanOrEqual(195_000)
    expect(session.flush().offsetSeconds).toBeCloseTo(-60, 1)
  })
})

describe('Pause-to-Rewind Session lifecycle & takeover guards', () => {
  async function livePauseHarness(initialGapSeconds = 1.5, options?: {
    onSleepTick?: (info: { mono: number; holdMs: number; session: Session }) => void | Promise<void>
  }) {
    const officialZeroAt = 100
    const commentaryZeroAt = 100 + initialGapSeconds
    const currentResidual = () => {
      const o = session.engine.element('official').currentTime
      const c = session.engine.element('commentary').currentTime
      return (o - officialZeroAt) - (c - commentaryZeroAt)
    }
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      if (request.signal.aborted) return { samples: { official: 0, commentary: 0 }, message: '画面匹配已取消' }
      const residual = Math.round(currentResidual() * 1000) / 1000
      const total = Math.round((request.appliedOffsetSeconds + residual) * 1000) / 1000
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: residual,
          totalOffsetSeconds: total,
          direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
          rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    })
    let mono = 10_000
    let holdStartedAt: number | null = null
    session = new Session({ measureFrames, monotonicNow: () => mono })
    await session.loadSource('official', { ...source, label: '官方流' })
    await session.loadSource('commentary', { ...source, label: '解说流' })
    for (const role of ['official', 'commentary'] as const) {
      Object.defineProperty(session.engine.element(role), 'videoWidth', { configurable: true, value: 1920 })
      Object.defineProperty(session.engine.element(role), 'videoHeight', { configurable: true, value: 1080 })
      primeMediaElement(session.engine.element(role), { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 100 })
    }
    await session.setPlaying(true)
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      mono += ms
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        if (!video.paused) {
          primeMediaElement(video, {
            duration: Infinity,
            seekableStart: 0,
            seekableEnd: Math.max(200, video.currentTime + 20),
            currentTime: video.currentTime + (ms / 1000) * video.playbackRate,
          })
        }
      }
      if (session.flush().autoSync.holdingRole !== null) {
        holdStartedAt ??= mono - ms
        await options?.onSleepTick?.({ mono, holdMs: mono - holdStartedAt, session })
      } else {
        holdStartedAt = null
      }
    })
    return { measureFrames, currentResidual, getMono: () => mono }
  }

  it('pauses only the leading live stream during manual syncNow without flipping session.playing or calling engine.seek', async () => {
    let sawHoldState = false
    const h = await livePauseHarness(1.5, {
      onSleepTick: ({ session: s }) => {
        if (!sawHoldState) {
          sawHoldState = true
          expect(s.flush().playing).toBe(true)
          expect(s.flush().autoSync.holdingRole).toBe('official')
          expect(s.engine.element('official').paused).toBe(true)
          expect(s.engine.element('commentary').paused).toBe(false)
        }
      },
    })
    const seekSpy = vi.spyOn(session.engine, 'seek')
    const result = await session.syncNow()

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(sawHoldState).toBe(true)
    expect(seekSpy).not.toHaveBeenCalled()
    expect(session.flush().autoSync.holdingRole).toBeNull()
    expect(session.flush().playing).toBe(true)
    expect(session.engine.element('official').paused).toBe(false)
    expect(session.engine.element('commentary').paused).toBe(false)
    expect(Math.abs(h.currentResidual())).toBeLessThanOrEqual(0.15)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.5, 1)
  })

  it('resumes the held stream and commits partial rewind once when the user clicks cancelAutoSync mid-hold', async () => {
    let cancelled = false
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!cancelled && holdMs >= 600) {
          cancelled = true
          s.cancelAutoSync()
        }
      },
    })
    const res = await session.syncNow()
    await Promise.resolve()
    await Promise.resolve()
    expect(res.failure?.kind).toBe('cancelled')
    expect(cancelled).toBe(true)
    expect(session.flush().autoSync.holdingRole).toBeNull()
    expect(session.engine.element('official').paused).toBe(false)
    expect(session.flush().offsetSeconds).toBeCloseTo(0.6, 1)
    expect(session.flush().requestedOffsetSeconds).toBeCloseTo(0.6, 1)
  })

  it('respects user setPlaying(false) mid-hold without racing play() or revoking auto-apply authorization', async () => {
    let userPaused: Promise<void> | null = null
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!userPaused && holdMs >= 600) {
          userPaused = s.setPlaying(false)
        }
      },
    })
    const playSpy = vi.spyOn(session.engine.element('official'), 'play')
    const res = await session.syncNow()
    await userPaused
    await Promise.resolve()
    expect(res.failure?.kind).toBe('cancelled')
    expect(playSpy).not.toHaveBeenCalled()
    expect(session.flush().playing).toBe(false)
    expect(session.engine.element('official').paused).toBe(true)
    expect(session.engine.element('commentary').paused).toBe(true)
    expect(session.flush().autoSync.authorized).toBe(true)
    expect(session.flush().offsetSeconds).toBeCloseTo(0.6, 1)
  })

  it('serializes applyOffset and syncPlaybackToLive mid-hold via automaticSeek handoff without clobbering user targets', async () => {
    // 1. User applyOffset(3.0) mid-hold waits for play() restoration and commits partial hold without overwriting requestedOffset.
    let offsetPromise: Promise<unknown> | null = null
    let releasePlay!: () => void
    let holdPlayDeferred = false
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!offsetPromise && holdMs >= 600) {
          const v = s.engine.element('official')
          const origPlay = v.play.bind(v)
          vi.spyOn(v, 'play').mockImplementationOnce(async () => {
            holdPlayDeferred = true
            await new Promise<void>(resolve => { releasePlay = resolve })
            return origPlay()
          })
          offsetPromise = s.applyOffset(3.0)
          expect(s.flush().requestedOffsetSeconds).toBe(3.0)
          releasePlay()
        }
      },
    })
    const runRes = await session.syncNow()
    expect(runRes.failure?.kind).toBe('cancelled')
    await offsetPromise
    expect(holdPlayDeferred).toBe(true)
    expect(session.engine.element('official').paused).toBe(false)
    expect(session.flush().requestedOffsetSeconds).toBe(3.0)
    expect(session.flush().offsetSeconds).toBeCloseTo(3.0, 1)

    // 2. syncPlaybackToLive mid-hold serializes cleanly and leaves both elements unpaused.
    session.dispose()
    let liveSyncPromise: Promise<boolean> | null = null
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!liveSyncPromise && holdMs >= 400) {
          liveSyncPromise = s.syncPlaybackToLive('official')
        }
      },
    })
    const run2 = await session.syncNow()
    expect(run2.failure?.kind).toBe('cancelled')
    await liveSyncPromise
    expect(session.engine.element('official').paused).toBe(false)
    expect(session.engine.element('commentary').paused).toBe(false)
  })

  it('aborts cleanly on onRecovered(heldRole) without rogue play, never force-resumes on rewindWindowExpired, and yields to Peer Sync / Cast / source replacement', async () => {
    // 1. onRecovered(heldRole) mid-hold must NOT bypass hold with a rogue play(); instead it aborts
    //    the active hold so AutoSync finishes via bounded resume and re-verifies cleanly!
    let recoveredTriggered = false
    await livePauseHarness(1.5, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!recoveredTriggered && holdMs >= 200) {
          recoveredTriggered = true
          // Invoke MediaEngine's recovered listeners directly as HLS/MSE recovery would.
          const listeners = (s.engine as unknown as { recoveredListeners: Set<(role: 'official' | 'commentary') => void> }).recoveredListeners
          for (const listener of listeners) listener('official')
          // Hold must still own playback rather than immediately firing a rogue play() inside onRecovered!
          expect(s.engine.element('official').paused).toBe(true)
        }
      },
    })
    const recoveredRes = await session.syncNow()
    expect(recoveredTriggered).toBe(true)
    expect(recoveredRes.phase, JSON.stringify(recoveredRes)).toBe('done')
    expect(recoveredRes.diagnostics?.pauseHolds[0]?.outcome).toBe('interrupted')
    expect(session.engine.element('official').paused).toBe(false)

    // 2. rewindWindowExpired mid-hold -> NEVER calls play() on expired leading stream and fails with buffer-limit.
    session.dispose()
    let expiredInjected = false
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!expiredInjected && holdMs >= 200) {
          expiredInjected = true
          const origSample = s.engine.playbackSample.bind(s.engine)
          vi.spyOn(s.engine, 'playbackSample').mockImplementation(role => ({
            ...origSample(role),
            ...(role === 'official' ? { rewindWindowExpired: true } : {}),
          }))
        }
      },
    })
    const expiredPlaySpy = vi.spyOn(session.engine.element('official'), 'play')
    const expiredRes = await session.syncNow()
    expect(expiredRes.failure?.kind).toBe('buffer-limit')
    expect(expiredPlaySpy).not.toHaveBeenCalled()
    expect(session.engine.element('official').paused).toBe(true)

    // 2. Cast / Peer Sync active blocks new Pause-to-Rewind holds (falls back to normal seek).
    session.dispose()
    await livePauseHarness(1.5)
    session.setCastActive(true)
    const castSeekSpy = vi.spyOn(session.engine, 'seek')
    const castRes = await session.syncNow()
    expect(castRes.phase, JSON.stringify(castRes)).toBe('done')
    expect(castSeekSpy).toHaveBeenCalled()
    expect(castRes.diagnostics?.pauseHolds.every(h => h.outcome === 'unavailable')).toBe(true)

    session.dispose()
    await livePauseHarness(1.5)
    session.setPeerSyncActive(true)
    const peerSeekSpy = vi.spyOn(session.engine, 'seek')
    const peerRes = await session.syncNow()
    expect(peerRes.phase, JSON.stringify(peerRes)).toBe('done')
    expect(peerSeekSpy).toHaveBeenCalled()
    expect(peerRes.diagnostics?.pauseHolds.every(h => h.outcome === 'unavailable')).toBe(true)

    // 3. Source replacement on held leading role forbids resume; source replacement on peer resumes unaffected leading role!
    session.dispose()
    let replacedLead = false
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!replacedLead && holdMs >= 200) {
          replacedLead = true
          s.beginSourceChange('official')
        }
      },
    })
    const leadReplacePlaySpy = vi.spyOn(session.engine.element('official'), 'play')
    const leadReplaceRes = await session.syncNow()
    expect(leadReplaceRes.failure?.kind).toBe('cancelled')
    expect(leadReplacePlaySpy).not.toHaveBeenCalled()
    expect(session.engine.element('official').paused).toBe(true)

    session.dispose()
    let replacedPeer = false
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!replacedPeer && holdMs >= 200) {
          replacedPeer = true
          s.beginSourceChange('commentary')
        }
      },
    })
    const peerReplaceRes = await session.syncNow()
    expect(peerReplaceRes.failure?.kind).toBe('cancelled')
    expect(session.engine.element('official').paused).toBe(false)
  })

  it('guards H1 dispose-during-resuming, H2 quality-switch-while-held, H3 peer-only windowExpired, H4 pause/reject-during-resuming accounting, and H5 linked-seek requestedOffset sync', async () => {
    // H1: dispose() while play() is pending during resuming MUST resolve handoff.settled and never hang applyOffset!
    let releaseH1Play!: () => void
    await livePauseHarness(1.0)
    const h1v = session.engine.element('official')
    let h1ResumingStarted!: () => void
    const h1WaitResuming = new Promise<void>(resolve => { h1ResumingStarted = resolve })
    vi.spyOn(h1v, 'play').mockImplementationOnce(async () => {
      h1ResumingStarted()
      await new Promise<void>(resolve => { releaseH1Play = resolve })
    })
    const h1Run = session.syncNow()
    await h1WaitResuming
    const h1OffsetPromise = session.applyOffset(2.5)
    session.dispose()
    releaseH1Play()
    await expect(h1OffsetPromise).resolves.toBeDefined()
    await h1Run

    // H2: changeSourceQuality() on held leading role keeps wasPlaying=true so replacement source plays!
    let qualityPromise: Promise<void> | null = null
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!qualityPromise && holdMs >= 300) {
          qualityPromise = s.changeSourceQuality('official', 'low')
        }
      },
    })
    await session.loadSource('official', {
      ...source,
      url: 'app://app/buffer/s1/official/g1/index.m3u8',
      label: '官方流',
      sourceQuality: 'high',
      sourceQualities: [{ id: 'high', label: '高清' }, { id: 'low', label: '流畅' }],
      bufferGeneration: 1,
    })
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 100 })
    await session.setPlaying(true)
    vi.spyOn(apiClient, 'switchQuality').mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'youtube',
          kind: 'progressive',
          url: 'app://app/buffer/s1/official/g2/index.m3u8',
          label: '官方流',
          channel: 'id',
          requiresProxy: false,
          quality: 'low',
          qualities: [{ id: 'high', label: '高清' }, { id: 'low', label: '流畅' }],
          bufferGeneration: 2,
        },
      },
    })
    const h2Run = session.syncNow()
    await h2Run
    await qualityPromise
    expect(session.engine.element('official').paused).toBe(false)
    expect(session.flush().media.official.descriptor?.sourceQuality).toBe('low')

    // H3: peer-only rewindWindowExpired aborts run with buffer-limit YET still resumes healthy leading official!
    session.dispose()
    let peerExpiredInjected = false
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!peerExpiredInjected && holdMs >= 200) {
          peerExpiredInjected = true
          const origSample = s.engine.playbackSample.bind(s.engine)
          vi.spyOn(s.engine, 'playbackSample').mockImplementation(role => ({
            ...origSample(role),
            ...(role === 'commentary' ? { rewindWindowExpired: true } : {}),
          }))
        }
      },
    })
    const h3Res = await session.syncNow()
    expect(h3Res.failure?.kind).toBe('buffer-limit')
    expect(session.engine.element('official').paused).toBe(false)

    // H4a: user setPlaying(false) while hold is in async resuming preserves already-accrued ~1.5s physical rewind!
    session.dispose()
    await livePauseHarness(1.5)
    let h4aPlayStarted!: () => void
    const h4aWaitPlay = new Promise<void>(resolve => { h4aPlayStarted = resolve })
    let releaseH4aPlay!: () => void
    const h4aOfficial = session.engine.element('official')
    vi.spyOn(h4aOfficial, 'play').mockImplementationOnce(async () => {
      h4aPlayStarted()
      await new Promise<void>(resolve => { releaseH4aPlay = resolve })
      throw Object.assign(new Error('interrupted by pause'), { name: 'AbortError' })
    })
    const h4aRun = session.syncNow()
    await h4aWaitPlay
    const h4aPause = session.setPlaying(false)
    releaseH4aPlay()
    await h4aPause
    await h4aRun
    await Promise.resolve()
    expect(session.engine.element('official').paused).toBe(true)
    expect(session.engine.element('commentary').paused).toBe(true)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.5, 1)
    expect(session.flush().requestedOffsetSeconds).toBeCloseTo(1.5, 1)

    // H4b: play() rejection (NotAllowedError) still preserves accrued ~1.5s rewind AND surfaces autoplay error!
    session.dispose()
    await livePauseHarness(1.5)
    vi.spyOn(session.engine.element('official'), 'play').mockRejectedValueOnce(
      Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' }),
    )
    const h4bRes = await session.syncNow()
    expect(h4bRes.failure?.kind).toBe('seek-failed')
    expect(session.flush().media.official.error?.message).toBe('浏览器拒绝了自动播放')
    expect(session.flush().offsetSeconds).toBeCloseTo(1.5, 1)

    // H5: seekLinkedPlayback taking over an active hold syncs requestedOffsetSeconds with committed applied!
    session.dispose()
    let linkedPromise: Promise<boolean> | null = null
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!linkedPromise && holdMs >= 1_200) {
          linkedPromise = s.seekLinkedPlayback(-5)
        }
      },
    })
    const h5Run = await session.syncNow()
    expect(h5Run.failure?.kind).toBe('cancelled')
    expect(await linkedPromise).toBe(true)
    expect(session.flush().offsetSeconds).toBeCloseTo(1.2, 1)
    expect(session.flush().requestedOffsetSeconds).toBeCloseTo(1.2, 1)

    // H5b: syncPlaybackToLive taking over a hold + user setPlaying(false) during resume settlement ->
    // stale() returns early YET requestedOffsetSeconds MUST still match committed applied!
    session.dispose()
    let liveTakeoverPromise: Promise<boolean> | null = null
    let releaseH5bPlay!: () => void
    let h5bPausePromise: Promise<void> | null = null
    await livePauseHarness(2.0, {
      onSleepTick: ({ holdMs, session: s }) => {
        if (!liveTakeoverPromise && holdMs >= 900) {
          const v = s.engine.element('official')
          const origPlay = v.play.bind(v)
          vi.spyOn(v, 'play').mockImplementationOnce(async () => {
            await new Promise<void>(resolve => { releaseH5bPlay = resolve })
            return origPlay()
          })
          liveTakeoverPromise = s.syncPlaybackToLive('official')
          // User pauses while syncPlaybackToLive is waiting on automatic.settled -> triggers stale() early return!
          h5bPausePromise = s.setPlaying(false)
          releaseH5bPlay()
        }
      },
    })
    const h5bRun = await session.syncNow()
    expect(h5bRun.failure?.kind).toBe('cancelled')
    await h5bPausePromise
    expect(await liveTakeoverPromise).toBe(false)
    expect(session.flush().offsetSeconds).toBeCloseTo(0.9, 1)
    expect(session.flush().requestedOffsetSeconds).toBeCloseTo(0.9, 1)
  })
})
