import { afterEach, describe, expect, it, vi } from 'vitest'
import { Session } from './session'
import { primeMediaElement } from '../test/setup'
import type { AutoSyncRunResult } from '../sync/autoSync'
import type { FrameMeasureRequest, FrameMeasurement } from '../sync/frameHashSampler'

let session: Session
afterEach(() => { session?.dispose(); vi.useRealTimers(); vi.restoreAllMocks() })
const source = { kind: 'progressive' as const, url: 'https://example.test/source.mp4', label: '测试', input: '测试', loop: false, viaProxy: false }

async function harness(position = 100) {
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
  session = new Session({ measureFrames })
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
    for (const role of ['official', 'commentary'] as const) {
      const video = session.engine.element(role)
      primeMediaElement(video, { currentTime: video.currentTime + ms / 1000 * video.playbackRate })
    }
  })
  return { measureFrames }
}

describe('frame-matching synchronization lifecycle', () => {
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
    session = new Session({ measureFrames: options.measureFrames })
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
          message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间',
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
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间',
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

  it('offers align-live-lag on buffer-limit with peer live lag and clears partial rewind before retrying', async () => {
    let call = 0
    const measureFrames = vi.fn(async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      call += 1
      if (call === 1) return okEstimate(45, request.appliedOffsetSeconds)
      const residual = request.fresh ? 0 : 5 - request.appliedOffsetSeconds
      return okEstimate(residual, request.appliedOffsetSeconds)
    })
    // Official only has 10 s rewind buffer; commentary lagged 40 s behind its safe live target (147).
    await liveHarness({
      official: { start: 187, end: 200, current: 197 },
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
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间',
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

  it('rejects align-live-lag on forward VOD clamp, unrecoverable >60 s gaps, mixed VOD residual >60 s, insufficient peer lag, or equal no-match lag', async () => {
    // 1. >60 s with only 5 s live lag -> post-sync gap still 70 s (> 60 s): no prompt.
    await liveHarness({
      official: { start: 100, end: 200, current: 197 },
      commentary: { start: 50, end: 150, current: 142 },
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 75,
        measuredOffsetSeconds: 75,
        message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间',
      }),
    })
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 2. Mixed VOD (official rewound 20 s) + live commentary lagging 10 s, residual 65 s -> post-sync total 75 s (> 60 s): no prompt.
    session = new Session({
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 65,
        measuredOffsetSeconds: 85,
        message: '两路相差约 85 秒（最多支持 60 秒），请确认是同一局或先同步时间',
      }),
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 137 })
    await session.setPlaying(true)
    await session.applyOffset(20)
    await session.syncNow()
    expect(session.flush().playbackRecovery).toBeNull()
    session.dispose()

    // 2b. Mixed VOD (commentary VOD rewound 30 s) + live official lagging 15 s, residual 65 s ->
    // post-sync total is 50 s (<= 60 s) BUT post-sync playhead residual is 80 s (> 60 s): no prompt.
    session = new Session({
      measureFrames: async () => ({
        samples: { official: 120, commentary: 120 },
        reason: 'offset-out-of-range',
        measuredResidualSeconds: 65,
        measuredOffsetSeconds: 35,
        message: '两路相差约 65 秒（最多支持 60 秒），请确认是同一局或先同步时间',
      }),
    })
    await session.loadSource('official', source)
    await session.loadSource('commentary', source)
    primeMediaElement(session.engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 182 })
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
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间',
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
    await liveHarness({
      official: { start: 182, end: 200, current: 197 },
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
      message: '两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间',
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
