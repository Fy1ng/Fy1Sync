import { describe, expect, it } from 'vitest'
import { AutoSyncController, type AutoSyncDeps } from './autoSync'
import type { AppliedRewind, SourceRole } from '../core/types'

function livePair(options: { seekDelay?: number; landingError?: number; falseSeek?: boolean; frozenAfterSeek?: boolean;
  contentShift?: number; neverResume?: boolean; interruptVerification?: boolean; staleLastFrames?: boolean;
  respectCompleted?: boolean } = {}) {
  const positions = { official: 500, commentary: 500 }
  const rates = { official: 1, commentary: 1 }
  const revisions = { official: 0, commentary: 0 }
  const stalls = { official: 0, commentary: 0 }
  const seeks: Array<{ role: SourceRole; to: number }> = []
  const rewinds: AppliedRewind[] = []
  const sampleDurations: number[] = []
  const rateChanges: Array<{ role: SourceRole; rate: number }> = []
  let now = 1000, windows = 0
  const advance = async (ms: number) => {
    for (const role of ['official', 'commentary'] as const) {
      positions[role] += Math.max(0, now + ms - Math.max(now, stalls[role])) / 1000 * rates[role]
    }
    now += ms
  }
  const deps: AutoSyncDeps = {
    now: () => now,
    monotonicNow: () => now,
    sleep: advance,
    snapshot: role => ({ role, currentTime: positions[role], ready: true,
      timebase: { kind: 'live', seekableStart: 400, seekableEnd: 1000 } }),
    playbackState: role => ({ paused: false, seeking: false, ended: false, readyState: now < stalls[role] ? 2 : 4,
      busy: false, observationRevision: revisions[role], discontinuities: 0 }),
    setPlaybackRate: (role, rate) => { rates[role] = rate; rateChanges.push({ role, rate }) },
    onAppliedRewind: rewind => rewinds.push(rewind),
    seek: async (role, to) => {
      seeks.push({ role, to })
      revisions[role]++
      positions[role] = to + (options.landingError ?? 0)
      stalls[role] = now + (options.seekDelay ?? 0)
      await advance(options.seekDelay ?? 0)
      if (options.neverResume) stalls[role] = Infinity
      return !options.falseSeek
    },
    sample: async (ms, emit, signal) => {
      windows++
      const startedAt = now
      for (let elapsed = 0; elapsed < ms && !signal.aborted && !(options.respectCompleted && signal.completed); elapsed += 50) {
        for (const role of ['official', 'commentary'] as const) {
          if (now < stalls[role] || (options.staleLastFrames && windows > 1 && elapsed >= 2500)) continue
          const zeroAt = (role === 'official' ? 600 : 605)
            + (seeks.length && role === 'commentary' ? options.contentShift ?? 0 : 0)
          const seconds = options.frozenAfterSeek && seeks.length ? 80 : Math.floor(zeroAt - positions[role] + 1e-7)
          emit(role, { status: 'success', reading: { text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
            seconds, confidence: .95, scores: [.95], mediaTime: positions[role], wallTime: now, frameIndex: now / 50 } })
        }
        if (options.interruptVerification && windows > 1 && elapsed === 1000) {
          revisions.official++
          positions.official += 2
        }
        await advance(50)
      }
      sampleDurations.push(now - startedAt)
    },
  }
  return { deps, positions, rates, seeks, rewinds, sampleDurations, rateChanges, windows: () => windows,
    error: () => positions.official - positions.commentary + 5 + (seeks.length ? options.contentShift ?? 0 : 0) }
}

describe('live visual verification', () => {
  it('detects, seeks and verifies with performance frame timestamps and Date-style run timestamps', async () => {
    const pair = livePair({ respectCompleted: true })
    const frameClock = pair.deps.now!
    pair.deps.readingClock = frameClock
    pair.deps.now = () => 1_800_000_000_000 + frameClock()
    const result = await new AutoSyncController(pair.deps, { detectWindowSeconds: 12, verificationWindowSeconds: 12 })
      .run({ official: 0, commentary: 0 })
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(result.startedAt).toBe(1_800_000_001_000)
    expect(result.finishedAt).toBeGreaterThan(result.startedAt)
    expect(pair.windows()).toBe(2)
    expect(pair.sampleDurations.every(duration => duration < 3000)).toBe(true)
    expect(pair.seeks).toHaveLength(1)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('rejects stale verification captures even when fresh results arrive under different clock epochs', async () => {
    const pair = livePair({ respectCompleted: true })
    const frameClock = pair.deps.now!
    pair.deps.now = () => 1_800_000_000_000 + frameClock()
    pair.deps.readingClock = () => frameClock() + (pair.windows() > 1 ? 601 : 0)
    const result = await new AutoSyncController(pair.deps, { maxCorrectionPasses: 0 })
      .run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('verify-failed')
    expect(pair.windows()).toBe(2)
    expect(pair.seeks).toHaveLength(1)
    expect(pair.sampleDurations[1]).toBe(4000)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('ends detection and each verification window as soon as fresh two-tick evidence agrees', async () => {
    const pair = livePair({ respectCompleted: true })
    const result = await new AutoSyncController(pair.deps, { detectWindowSeconds: 12, verificationWindowSeconds: 12 })
      .run({ official: 0, commentary: 0 })
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.windows()).toBe(2)
    expect(pair.sampleDurations[0]).toBeGreaterThanOrEqual(2000)
    expect(pair.sampleDurations.every(duration => duration >= 1000 && duration < 3000)).toBe(true)
    expect(result.estimate?.officialEvents).toBeGreaterThanOrEqual(2)
    expect(result.estimate?.commentaryEvents).toBeGreaterThanOrEqual(2)
    expect(result.divergence).toBeLessThanOrEqual(.15)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('corrects peer progress during a delayed live seek, then verifies fresh clock ticks', async () => {
    const pair = livePair({ seekDelay: 700 })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.windows()).toBeGreaterThanOrEqual(3)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
    expect(result.divergence).toBeLessThanOrEqual(.15)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(pair.rewinds.at(-1)).toEqual(result.appliedRewind)
  })

  it('uses visual evidence to recover a nearby live landing rejected by the seek tolerance', async () => {
    const pair = livePair({ landingError: .45, falseSeek: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
  })

  it('catches changed displayed content even when currentTime reached the requested target', async () => {
    const pair = livePair({ contentShift: .65 })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.windows()).toBeGreaterThanOrEqual(3)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
    expect(pair.seeks.length).toBeGreaterThanOrEqual(2)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('allows a silent small visual correction after a large initial seek', async () => {
    const pair = livePair({ contentShift: .65, respectCompleted: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(1)
    expect(pair.rateChanges.some(change => change.rate !== 1)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
  })

  it.each([.2, .5, 1.9])('uses only seeks for a manual %s second verification correction', async contentShift => {
    const pair = livePair({ contentShift, respectCompleted: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(2)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
    expect(pair.rewinds.at(-1)).toEqual(result.appliedRewind)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
  })

  it.each([1.99, 2, 2.01])('enforces the silent rate boundary on a fresh %s second verification correction', async contentShift => {
    const pair = livePair({ contentShift, respectCompleted: true })
    const result = await new AutoSyncController(pair.deps, { seekThresholdSeconds: 5 })
      .run({ official: 0, commentary: 0 }, 'silent')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(contentShift < 2 ? 1 : 2)
    expect(pair.rateChanges.some(change => change.rate !== 1)).toBe(contentShift < 2)
    expect(pair.rewinds.at(-1)).toEqual(result.appliedRewind)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(.15)
  })

  it('does not claim success when a landed stream only displays a frozen clock', async () => {
    const pair = livePair({ frozenAfterSeek: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.failure?.message).toContain('复核未通过')
    expect(pair.windows()).toBe(4)
    expect(pair.seeks).toHaveLength(1)
  })

  it('bounds a live seek that never resumes and restores playback rates', async () => {
    const pair = livePair({ neverResume: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.failure?.message).toContain('暂停或缓冲')
    expect(pair.windows()).toBe(1)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
  })

  it('rejects earlier good jumps when the decoder stops delivering frames at the end of verification', async () => {
    const pair = livePair({ staleLastFrames: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('verify-failed')
    expect(pair.windows()).toBe(4)
    expect(pair.seeks).toHaveLength(1)
  })

  it('discards verification across repeated timeline discontinuities without looping forever', async () => {
    const pair = livePair({ interruptVerification: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('verify-failed')
    expect(pair.windows()).toBe(4)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
  })

  it('does not apply another correction after cancellation during fresh verification', async () => {
    const pair = livePair({ seekDelay: 500 })
    const original = pair.deps.sample
    const controller = new AutoSyncController(pair.deps)
    pair.deps.sample = async (...args) => {
      if (pair.windows() === 1) controller.cancel()
      await original(...args)
    }
    const result = await controller.run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('cancelled')
    expect(pair.seeks).toHaveLength(1)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(controller.autoApplyAuthorized).toBe(false)
  })

  it('does not relax an unconfirmed VOD seek merely because live recovery exists', async () => {
    const pair = livePair({ landingError: .45, falseSeek: true })
    const snapshot = pair.deps.snapshot
    pair.deps.snapshot = role => ({ ...snapshot(role)!, timebase: { kind: 'vod', duration: 1000 } })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 })
    expect(result.failure?.kind).toBe('seek-failed')
    expect(pair.windows()).toBe(1)
  })
})

describe('manual auto-sync sub-GOP keyframe-snap convergence', () => {
  function keyframeLivePair(options: {
    initialGapSeconds: number
    gopSeconds?: number
    snapMode?: 'nearest' | 'ceil' | 'floor' | 'stay'
    pauseAfterRatePolls?: number
    seekingStuck?: boolean
    liveCeiling?: (role: SourceRole) => number | null
  }) {
    const gop = options.gopSeconds ?? 2
    const positions = { official: 500, commentary: 500 }
    const rates = { official: 1, commentary: 1 }
    const revisions = { official: 0, commentary: 0 }
    const paused = { official: false, commentary: false }
    const seeking = { official: false, commentary: false }
    const seeks: Array<{ role: SourceRole; from: number; to: number; landed: number; confirmed: boolean }> = []
    const rewinds: AppliedRewind[] = []
    const rateChanges: Array<{ role: SourceRole; rate: number }> = []
    const nudgeEvents: boolean[] = []
    let now = 1000
    let ratePolls = 0

    const snapToKeyframe = (current: number, target: number): number => {
      if (options.snapMode === 'stay') return current
      if (options.snapMode === 'ceil') return Math.ceil(target / gop) * gop
      if (options.snapMode === 'floor') return Math.floor(target / gop) * gop
      return Math.round(target / gop) * gop
    }

    const advance = async (ms: number) => {
      if (rates.official !== 1 || rates.commentary !== 1) {
        ratePolls += 1
        if (options.pauseAfterRatePolls !== undefined && ratePolls >= options.pauseAfterRatePolls) {
          paused.official = true
          paused.commentary = true
        }
      }
      for (const role of ['official', 'commentary'] as const) {
        if (!paused[role]) positions[role] += (ms / 1000) * rates[role]
      }
      now += ms
    }

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 400, seekableEnd: 1000 },
      }),
      liveCeiling: options.liveCeiling,
      playbackState: role => ({
        paused: paused[role],
        seeking: seeking[role],
        ended: false,
        readyState: 4,
        busy: false,
        observationRevision: revisions[role],
        discontinuities: 0,
      }),
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateChanges.push({ role, rate })
      },
      onAppliedRewind: rewind => rewinds.push(rewind),
      onRateNudgeChange: nudging => nudgeEvents.push(nudging),
      seek: async (role, to) => {
        revisions[role]++
        const from = positions[role]
        if (options.seekingStuck) {
          seeking[role] = true
          seeks.push({ role, from, to, landed: from, confirmed: false })
          return false
        }
        const landed = snapToKeyframe(from, to)
        positions[role] = landed
        const confirmed = Math.abs(landed - to) <= 0.12
        seeks.push({ role, from, to, landed, confirmed })
        return confirmed
      },
      sample: async (ms, emit, signal) => {
        for (let elapsed = 0; elapsed < ms && !signal.aborted && !signal.completed; elapsed += 50) {
          for (const role of ['official', 'commentary'] as const) {
            const zeroAt = role === 'official' ? 600 : 600 + options.initialGapSeconds
            const seconds = Math.floor(zeroAt - positions[role] + 1e-7)
            emit(role, {
              status: 'success',
              reading: {
                text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
                seconds,
                confidence: 0.95,
                scores: [0.95],
                mediaTime: positions[role],
                wallTime: now,
                frameIndex: now / 50,
              },
            })
          }
          await advance(50)
        }
      },
    }

    return {
      deps,
      positions,
      rates,
      seeks,
      rewinds,
      rateChanges,
      nudgeEvents,
      advanceClock: (ms: number) => { now += ms },
      error: () => positions.official - positions.commentary + options.initialGapSeconds,
    }
  }

  it('converges a manual alignment after a 2s-GOP keyframe snap leaves ~1s residual instead of looping seek', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 5.0, gopSeconds: 2, snapMode: 'ceil' })
    const controller = new AutoSyncController(pair.deps, { seekThresholdSeconds: 1.0 })
    const result = await controller.run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(result.failure).toBeNull()
    expect(pair.seeks).toHaveLength(1)
    expect(pair.seeks[0]!.confirmed).toBe(false)
    expect(Math.abs(pair.seeks[0]!.landed - pair.seeks[0]!.to)).toBeGreaterThan(0.5)
    expect(pair.rateChanges.some(change => change.rate !== 1)).toBe(true)
    expect(pair.rateChanges.every(change => change.rate >= 0.95 && change.rate <= 1.05)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(pair.nudgeEvents).toEqual([true, false])
    expect(controller.isRateNudging).toBe(false)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
    expect(result.divergence).toBeLessThanOrEqual(0.15)
  })

  it('closes a >1.0s keyframe snap residual in manual mode even when silent seekThresholdSeconds is 1.0s', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 5.3, gopSeconds: 2, snapMode: 'ceil' })
    const result = await new AutoSyncController(pair.deps, { seekThresholdSeconds: 1.0 })
      .run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(1)
    expect(pair.seeks[0]!.landed - pair.seeks[0]!.to).toBeGreaterThan(1.0)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
  })

  it('recovers when a manual sub-GOP initial seek snaps back to the starting keyframe with zero movement', async () => {
    // 0.9s gap -> live seek snaps right back to current keyframe (zero movement, confirmed=false).
    const pair = keyframeLivePair({ initialGapSeconds: 0.9, gopSeconds: 2, snapMode: 'stay' })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(1)
    expect(pair.seeks[0]!.landed).toBe(pair.seeks[0]!.from)
    expect(pair.seeks[0]!.confirmed).toBe(false)
    expect(pair.rateChanges.some(change => change.rate < 1)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
  })

  it('recovers a manual alignment when post-seek decoder warmup stall creates ~0.7s settle drift', async () => {
    const pair = livePair({ seekDelay: 700, respectCompleted: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(1)
    expect(pair.rateChanges.some(change => change.rate !== 1)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
  })

  it('aborts manual rate nudging immediately when playback is paused and restores 1x rates', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 5.0, gopSeconds: 2, snapMode: 'ceil', pauseAfterRatePolls: 3 })
    const controller = new AutoSyncController(pair.deps)
    const result = await controller.run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.failure?.message).toContain('暂停')
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(controller.isRateNudging).toBe(false)
    expect(pair.nudgeEvents).toEqual([true, false])
  })

  it('still fails with seek-failed when a sub-GOP live seek hangs in seeking state', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 0.9, gopSeconds: 2, seekingStuck: true })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('seek-failed')
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
  })

  it('switches cleanly from accelerating lagging role to slowing peer when live headroom tightens mid-nudge', async () => {
    let ceiling = 505
    const pair = keyframeLivePair({
      initialGapSeconds: 3.1, // floor snap overshoots official backward by ~1s -> accelerates official at 1.05x
      gopSeconds: 2,
      snapMode: 'floor',
      liveCeiling: role => (role === 'official' ? ceiling : 1000),
    })
    const origSleep = pair.deps.sleep!
    let switched = false
    pair.deps.sleep = async ms => {
      await origSleep(ms)
      if (!switched && pair.rates.official > 1) {
        // Pull official's safe live ceiling within 0.1s so headroom check forces switch to slowing commentary.
        ceiling = pair.positions.official + 0.1
        switched = true
      }
    }
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.rateChanges.some(change => change.role === 'official' && change.rate > 1)).toBe(true)
    expect(pair.rateChanges.some(change => change.role === 'commentary' && change.rate < 1)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
    // Final plan rewindAfter/effectiveOffset must stay aligned with final post-nudge appliedRewind.
    expect(result.plan?.rewindAfter).toEqual(result.appliedRewind)
    expect(result.plan?.effectiveOffset).toBeCloseTo(
      (result.appliedRewind?.official ?? 0) - (result.appliedRewind?.commentary ?? 0),
      3,
    )
  })

  it('closes a partially-moved live verification seek in the same pass even with maxCorrectionPasses=1', async () => {
    const pair = livePair({ contentShift: 0.9, respectCompleted: true })
    const origSeek = pair.deps.seek
    let seekCount = 0
    pair.deps.seek = async (role, to) => {
      seekCount += 1
      if (seekCount === 1) return origSeek(role, to)
      // Second (verification) seek only moves 0.2s toward target and returns false (partial keyframe snap).
      const from = pair.positions[role]
      const partial = from + Math.sign(to - from) * 0.2
      pair.seeks.push({ role, to })
      pair.positions[role] = partial
      return false
    }
    const result = await new AutoSyncController(pair.deps, { maxCorrectionPasses: 1 })
      .run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.rateChanges.some(change => change.rate !== 1)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
    expect(result.plan?.rewindAfter).toEqual(result.appliedRewind)
  })

  it('aborts rate nudging on an external same-continuity nativeSeekRevision change without crediting the jump', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 5.0, gopSeconds: 2, snapMode: 'ceil' })
    let nativeSeekRev = 0
    const origPlaybackState = pair.deps.playbackState!
    pair.deps.playbackState = role => ({
      ...origPlaybackState(role),
      seekRevision: 0,
      nativeSeekRevision: role === 'official' ? nativeSeekRev : 0,
    })
    const origSleep = pair.deps.sleep!
    let injected = false
    pair.deps.sleep = async ms => {
      await origSleep(ms)
      if (!injected && pair.rates.official !== 1) {
        // Simulate an external native seek jumping official backward by 0.9s between polls without discontinuity.
        injected = true
        nativeSeekRev += 1
        pair.positions.official -= 0.9
      }
    }
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
  })

  it('keeps pure VOD manual alignment on seek-only path without invoking live keyframe rate fallback', async () => {
    const pair = livePair({ contentShift: 0.65, respectCompleted: true })
    const origSnap = pair.deps.snapshot
    pair.deps.snapshot = role => ({ ...origSnap(role)!, timebase: { kind: 'vod', duration: 1000 } })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase).toBe('done')
    expect(pair.seeks).toHaveLength(2)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('does not issue a stale seek after an external same-continuity nativeSeekRevision jump already resolved a silent rate nudge', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 0.5, gopSeconds: 2, snapMode: 'ceil' })
    let nativeSeekRev = 0
    const origPlaybackState = pair.deps.playbackState!
    pair.deps.playbackState = role => ({
      ...origPlaybackState(role),
      seekRevision: 0,
      nativeSeekRevision: role === 'official' ? nativeSeekRev : 0,
    })
    const origSleep = pair.deps.sleep!
    let injected = false
    pair.deps.sleep = async ms => {
      await origSleep(ms)
      if (!injected && pair.rates.official !== 1) {
        injected = true
        nativeSeekRev += 1
        // External native seek resolves the remaining 0.5s gap directly without discontinuity.
        pair.positions.official -= 0.5
      }
    }

    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(0)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
  })

  it('recovers a post-seek decoder warmup stall after an exact verification seek within maxCorrectionPasses=1', async () => {
    const positions = { official: 500, commentary: 500 }
    const rates = { official: 1, commentary: 1 }
    const stalls = { official: 0, commentary: 0 }
    const seeks: Array<{ role: SourceRole; to: number }> = []
    const rateChanges: Array<{ role: SourceRole; rate: number }> = []
    let now = 1000
    let seekCount = 0
    let contentShift = 0
    const advance = async (ms: number) => {
      for (const role of ['official', 'commentary'] as const) {
        positions[role] += Math.max(0, now + ms - Math.max(now, stalls[role])) / 1000 * rates[role]
      }
      now += ms
    }
    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 400, seekableEnd: Math.max(1000, positions[role] + 20) },
      }),
      playbackState: role => ({
        paused: false,
        seeking: false,
        ended: false,
        readyState: now < stalls[role] ? 2 : 4,
        busy: false,
        observationRevision: seekCount,
        discontinuities: 0,
      }),
      setPlaybackRate: (role, rate) => { rates[role] = rate; rateChanges.push({ role, rate }) },
      seek: async (role, to) => {
        seekCount += 1
        seeks.push({ role, to })
        positions[role] = to
        if (seekCount === 1) {
          contentShift = 3.0
        } else if (seekCount === 2) {
          stalls[role] = now + 700
        }
        return true
      },
      sample: async (ms, emit, signal) => {
        for (let elapsed = 0; elapsed < ms && !signal.aborted && !signal.completed; elapsed += 50) {
          for (const role of ['official', 'commentary'] as const) {
            if (now < stalls[role]) continue
            const zeroAt = (role === 'official' ? 600 : 605) + (role === 'commentary' ? contentShift : 0)
            const seconds = Math.floor(zeroAt - positions[role] + 1e-7)
            emit(role, {
              status: 'success',
              reading: {
                text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
                seconds,
                confidence: 0.95,
                scores: [0.95],
                mediaTime: positions[role],
                wallTime: now,
                frameIndex: now / 50,
              },
            })
          }
          await advance(50)
        }
      },
    }

    const result = await new AutoSyncController(deps, { maxCorrectionPasses: 1 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(seeks).toHaveLength(2)
    expect(rateChanges.some(change => change.rate !== 1)).toBe(true)
    expect(rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(positions.official - positions.commentary + 5 + contentShift)).toBeLessThanOrEqual(0.15)
  })

  it('does not trigger live rate fallback on a VOD role in a mixed VOD/live pair', async () => {
    const pair = livePair({ respectCompleted: true })
    const origSnap = pair.deps.snapshot
    pair.deps.snapshot = role => ({
      ...origSnap(role)!,
      timebase: role === 'official'
        ? { kind: 'vod', duration: 1000 }
        : { kind: 'live', seekableStart: 400, seekableEnd: 1000 },
    })
    const origSeek = pair.deps.seek
    let seekCount = 0
    pair.deps.seek = async (role, to) => {
      seekCount += 1
      const ok = await origSeek(role, to)
      if (seekCount === 1) pair.positions.commentary += 0.6
      return ok
    }

    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks).toHaveLength(2)
    expect(pair.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('reports actual achieved rewind rather than unexecuted plan targets when initial silent nudge times out', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 0.5, gopSeconds: 2, snapMode: 'ceil' })
    const origSleep = pair.deps.sleep!
    pair.deps.sleep = async ms => {
      // Freeze media progression while monotonic clock advances so the timeout fires cleanly.
      if (pair.rates.official !== 1 || pair.rates.commentary !== 1) {
        pair.advanceClock(ms)
        return
      }
      await origSleep(ms)
    }

    const result = await new AutoSyncController(pair.deps, { rateTimeoutSeconds: 0.2 }).run({ official: 0, commentary: 0 }, 'silent')
    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('verify-failed')
    expect(pair.seeks).toHaveLength(0)
    expect(result.plan?.seeks).toEqual([])
    expect(result.plan?.rewindAfter).toEqual(result.appliedRewind)
    expect(result.plan?.effectiveOffset).toBeCloseTo(
      (result.appliedRewind?.official ?? 0) - (result.appliedRewind?.commentary ?? 0),
      3,
    )
    expect(Math.abs(result.plan?.effectiveOffset ?? 1)).toBeLessThan(0.05)
  })

  it('scales convergence budget under clamped arbitrated speed and falls back to seek when speed cannot meet budget', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 1.99, gopSeconds: 2, snapMode: 'ceil' })
    const origSetRate = pair.deps.setPlaybackRate!
    pair.deps.setPlaybackRate = (role, rate) => {
      const clamped = Math.max(0.92, Math.min(1.08, 0.96 * rate))
      origSetRate(role, clamped)
      const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
      pair.rates[peer] = 0.96
    }
    pair.deps.effectiveNudgeSpeed = (_role, rate) => Math.abs(Math.max(0.92, Math.min(1.08, 0.96 * rate)) - 0.96)
    const converged = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(converged.phase, JSON.stringify(converged)).toBe('done')
    expect(pair.seeks).toHaveLength(0)
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)

    const pairZero = livePair({ contentShift: 1.0, respectCompleted: true })
    pairZero.deps.effectiveNudgeSpeed = () => 0
    const fellBack = await new AutoSyncController(pairZero.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(fellBack.phase, JSON.stringify(fellBack)).toBe('done')
    expect(pairZero.seeks).toHaveLength(2)
    expect(pairZero.rateChanges.every(change => change.rate === 1)).toBe(true)
  })

  it('discards an external seekRevision jump during post-seek settling instead of undoing it with a stale rate nudge', async () => {
    const positions = { official: 500, commentary: 500 }
    const rates = { official: 1, commentary: 1 }
    const seekRevs = { official: 0, commentary: 0 }
    const rateChanges: Array<{ role: SourceRole; rate: number }> = []
    let now = 1000
    let seekCount = 0
    let contentShift = 0
    let injectedJump = false
    const advance = async (ms: number) => {
      for (const role of ['official', 'commentary'] as const) {
        positions[role] += (ms / 1000) * rates[role]
      }
      now += ms
      if (seekCount === 2 && !injectedJump) {
        injectedJump = true
        seekRevs.official += 1
        positions.official -= 0.7
      }
    }
    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 400, seekableEnd: Math.max(1000, positions[role] + 20) },
      }),
      playbackState: role => ({
        paused: false,
        seeking: false,
        ended: false,
        readyState: 4,
        busy: false,
        observationRevision: seekCount,
        discontinuities: 0,
        seekRevision: seekRevs[role],
      }),
      setPlaybackRate: (role, rate) => { rates[role] = rate; rateChanges.push({ role, rate }) },
      seek: async (role, to) => {
        seekCount += 1
        positions[role] = to
        if (seekCount === 1) {
          contentShift = 3.0
        } else if (seekCount === 2) {
          positions[role] = to + 0.7
        }
        return true
      },
      sample: async (ms, emit, signal) => {
        for (let elapsed = 0; elapsed < ms && !signal.aborted && !signal.completed; elapsed += 50) {
          for (const role of ['official', 'commentary'] as const) {
            const zeroAt = (role === 'official' ? 600 : 605) + (role === 'commentary' ? contentShift : 0)
            const seconds = Math.floor(zeroAt - positions[role] + 1e-7)
            emit(role, {
              status: 'success',
              reading: {
                text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
                seconds,
                confidence: 0.95,
                scores: [0.95],
                mediaTime: positions[role],
                wallTime: now,
                frameIndex: now / 50,
              },
            })
          }
          await advance(50)
        }
      },
    }

    const result = await new AutoSyncController(deps, { maxCorrectionPasses: 2 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(rateChanges.every(change => change.rate === 1)).toBe(true)
    expect(Math.abs(positions.official - positions.commentary + 5 + contentShift)).toBeLessThanOrEqual(0.15)
  })

  it('never switches rate nudging onto a VOD role when a live peer lacks forward headroom in a mixed VOD/live pair', async () => {
    const positions = { official: 500, commentary: 500 }
    const rates = { official: 1, commentary: 1 }
    const rateChanges: Array<{ role: SourceRole; rate: number }> = []
    const seeks: Array<{ role: SourceRole; to: number }> = []
    let now = 1000
    let seekCount = 0
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: role === 'official'
          ? { kind: 'vod', duration: 1000 }
          : { kind: 'live', seekableStart: 400, seekableEnd: positions.commentary + 3.3 },
      }),
      liveCeiling: role => role === 'commentary' ? positions.commentary + 0.3 : null,
      playbackState: () => ({
        paused: false,
        seeking: false,
        ended: false,
        readyState: 4,
        busy: false,
        observationRevision: seekCount,
        discontinuities: 0,
      }),
      setPlaybackRate: (role, rate) => { rates[role] = rate; rateChanges.push({ role, rate }) },
      seek: async (role, to) => {
        seekCount += 1
        seeks.push({ role, to })
        positions[role] = seekCount === 1 ? to - 0.5 : to
        return seekCount !== 1
      },
      sample: async (ms, emit, signal) => {
        for (let elapsed = 0; elapsed < ms && !signal.aborted && !signal.completed; elapsed += 50) {
          for (const role of ['official', 'commentary'] as const) {
            const zeroAt = role === 'official' ? 605 : 600
            const seconds = Math.floor(zeroAt - positions[role] + 1e-7)
            emit(role, {
              status: 'success',
              reading: {
                text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
                seconds,
                confidence: 0.95,
                scores: [0.95],
                mediaTime: positions[role],
                wallTime: now,
                frameIndex: now / 50,
              },
            })
          }
          await advance(50)
        }
      },
    }

    const limitedResult = await new AutoSyncController(deps, { maxCorrectionPasses: 2 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(rateChanges.filter(c => c.role === 'official').every(c => c.rate === 1)).toBe(true)
    expect(limitedResult.failure?.kind).toBe('buffer-limit')

    positions.official = 500
    positions.commentary = 500
    rateChanges.length = 0
    seeks.length = 0
    seekCount = 0
    deps.liveCeiling = role => role === 'commentary' ? positions.commentary + 0.6 : null
    const result = await new AutoSyncController(deps, { maxCorrectionPasses: 2 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(rateChanges.filter(c => c.role === 'official').every(c => c.rate === 1)).toBe(true)
    expect(result.phase, JSON.stringify(result)).toBe('done')
  })

  it('enforces 45 s default and 65 s scaled monotonic deadlines under heavily throttled 15 s sleeps instead of poll counting', async () => {
    // Case 1: Default 45 s deadline -> under 15 s throttled sleeps, times out after 3 sleeps (45 s elapsed), NOT 450 polls.
    const pair45 = keyframeLivePair({ initialGapSeconds: 0.5, gopSeconds: 2, snapMode: 'ceil' })
    const origSleep45 = pair45.deps.sleep!
    let nudgeSleeps45 = 0
    pair45.deps.sleep = async ms => {
      if (pair45.rates.official !== 1 || pair45.rates.commentary !== 1) {
        nudgeSleeps45 += 1
        pair45.advanceClock(15_000)
        return
      }
      await origSleep45(ms)
    }
    const res45 = await new AutoSyncController(pair45.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(res45.phase).toBe('failed')
    expect(res45.failure?.kind).toBe('verify-failed')
    expect(nudgeSleeps45).toBe(3)
    expect(pair45.rates).toEqual({ official: 1, commentary: 1 })

    // Case 2: Clamped peerGroupRate=0.96 (0.04 s/s on 1.99 s gap) scales budget up to ~55-65 s ->
    // under 15 s throttled sleeps, times out on the 4th or 5th sleep (<= 65 s elapsed), never running hundreds of polls.
    const pair65 = keyframeLivePair({ initialGapSeconds: 1.99, gopSeconds: 2, snapMode: 'ceil' })
    pair65.deps.effectiveNudgeSpeed = () => 0.04
    const origSleep65 = pair65.deps.sleep!
    let nudgeSleeps65 = 0
    pair65.deps.sleep = async ms => {
      if (pair65.rates.official !== 1 || pair65.rates.commentary !== 1) {
        nudgeSleeps65 += 1
        pair65.advanceClock(15_000)
        return
      }
      await origSleep65(ms)
    }
    const res65 = await new AutoSyncController(pair65.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(res65.phase).toBe('failed')
    expect(res65.failure?.kind).toBe('verify-failed')
    expect(nudgeSleeps65).toBeGreaterThanOrEqual(4)
    expect(nudgeSleeps65).toBeLessThanOrEqual(5)
    expect(pair65.rates).toEqual({ official: 1, commentary: 1 })
  })

  it('caps throttled settlePlayback single-step stability credit at 1 s and bounds total settle wait at 8 s monotonic', async () => {
    const pair = livePair({ seekDelay: 0, respectCompleted: true })
    const origSleep = pair.deps.sleep!
    let settleSleeps = 0
    pair.deps.sleep = async ms => {
      // Once the initial seek has run and before the 2nd sample window starts, we are inside settlePlayback:
      // simulate a heavily throttled timer waking every 2.5 s (> 1 s single-step cap).
      if (pair.seeks.length === 1 && pair.windows() === 1) {
        settleSleeps += 1
        pair.positions.official += 2.5
        pair.positions.commentary += 2.5
        await origSleep(2_500)
        return
      }
      await origSleep(ms)
    }
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('verify-failed')
    // 8 s monotonic deadline with 2.5 s sleeps stops at 4 sleeps (10 s >= 8 s), never claiming settle stability from 1 oversized wake.
    expect(settleSleeps).toBeLessThanOrEqual(4)
    expect(pair.windows()).toBe(1)
  })

  it('aborts rate nudging on a reverse CC continuityRevision bump without seeking and preserves unrounded exactTo targets', async () => {
    // 1. Reverse CC (continuityRevision increments without discontinuities or seeking) aborts rate nudge cleanly.
    const pair = keyframeLivePair({ initialGapSeconds: 5.0, gopSeconds: 2, snapMode: 'ceil' })
    let continuityRev = 0
    const origState = pair.deps.playbackState!
    pair.deps.playbackState = role => ({
      ...origState(role),
      continuityRevision: role === 'official' ? continuityRev : 0,
      nativeSeekRevision: 0,
    })
    const origSleep = pair.deps.sleep!
    let injected = false
    pair.deps.sleep = async ms => {
      await origSleep(ms)
      if (!injected && pair.rates.official !== 1) {
        injected = true
        continuityRev += 1
        pair.positions.official -= 0.9
      }
    }
    const res = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(res.phase, JSON.stringify(res)).toBe('done')
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)

    // 2. Unrounded exactTo target is forwarded to seek instead of a 3-decimal rounded value.
    const fracPair = livePair({ respectCompleted: true })
    fracPair.positions.official = 500.0004
    fracPair.positions.commentary = 500.0004
    await new AutoSyncController(fracPair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(fracPair.seeks.length).toBeGreaterThanOrEqual(1)
    expect(fracPair.seeks[0]!.to % 0.001).not.toBeCloseTo(0, 6)
  })

  it('recovers a 0.5~2s keyframe snap residual in silent mode under 0.5s seekThresholdSeconds using wide silent speed', async () => {
    const pair = keyframeLivePair({ initialGapSeconds: 0.9, gopSeconds: 2, snapMode: 'stay' })
    pair.deps.isRoleSilent = role => role === 'official'
    const result = await new AutoSyncController(pair.deps, { seekThresholdSeconds: 0.5 }).run({ official: 0, commentary: 0 }, 'silent')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    // Tried initial seek once (0.9 > 0.5), snapped back to start keyframe, then fell back to 0.75x rate nudge instead of looping seek.
    expect(pair.seeks).toHaveLength(1)
    expect(pair.rateChanges.some(change => change.role === 'official' && change.rate === 0.75)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
  })

  it('throttles wide silent >1.05x acceleration down as live headroom tightens and switches to slowing peer below 0.25s', async () => {
    let ceiling = 505
    const pair = keyframeLivePair({
      initialGapSeconds: 3.1, // floor snap overshoots official backward by ~1s -> official needs forward catch-up
      gopSeconds: 2,
      snapMode: 'floor',
      liveCeiling: role => (role === 'official' ? ceiling : 1000),
    })
    pair.deps.isRoleSilent = role => role === 'official'
    const origSleep = pair.deps.sleep!
    let stage = 0
    const ratesDuringTightBand: number[] = []
    pair.deps.sleep = async ms => {
      await origSleep(ms)
      if (stage === 0 && pair.rates.official > 1.05) {
        // Pull headroom into [0.25, 0.5) -> must immediately step speed down to <= 1.05x!
        ceiling = pair.positions.official + 0.4
        stage = 1
      } else if (stage === 1) {
        if (pair.rates.official > 1) ratesDuringTightBand.push(pair.rates.official)
        if (ratesDuringTightBand.length >= 2) {
          // Collapse headroom below 0.25 s -> must switch to slowing audible commentary (0.95x).
          ceiling = pair.positions.official + 0.1
          stage = 2
        }
      }
    }
    const result = await new AutoSyncController(pair.deps, { seekThresholdSeconds: 0.5 }).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.rateChanges.some(change => change.role === 'official' && change.rate === 1.25)).toBe(true)
    expect(ratesDuringTightBand.some(r => r > 1 && r <= 1.05)).toBe(true)
    expect(pair.rateChanges.some(change => change.role === 'commentary' && change.rate === 0.95)).toBe(true)
    expect(pair.rates).toEqual({ official: 1, commentary: 1 })
    expect(Math.abs(pair.error())).toBeLessThanOrEqual(0.15)
  })

  it('does not bypass the 0.5s seek threshold on pass >= 1 in silent mode when no seek has executed', async () => {
    let windowIndex = 0
    const positions = { official: 495, commentary: 495 }
    const rates = { official: 1, commentary: 1 }
    const seeks: Array<{ role: SourceRole; to: number }> = []
    const changes: Array<{ role: SourceRole; rate: number }> = []
    let nowMs = 1_000
    const formatClock = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
    const deps: AutoSyncDeps = {
      now: () => nowMs,
      monotonicNow: () => nowMs,
      sleep: async ms => {
        nowMs += ms
        positions.official += (ms / 1000) * rates.official
        positions.commentary += (ms / 1000) * rates.commentary
      },
      snapshot: role => ({
        role,
        ready: true,
        currentTime: positions[role],
        timebase: { kind: 'live', seekableStart: 400, seekableEnd: 700 },
      }),
      seek: async (role, to) => {
        seeks.push({ role, to })
        positions[role] = to
        return true
      },
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        changes.push({ role, rate })
      },
      isRoleSilent: role => role === 'official',
      sample: async (ms, emit, signal) => {
        windowIndex += 1
        // Window 1 (Stage A): 0.35 s <= 0.5 s -> nudges cleanly without seeking.
        // Window 2 (pass 0): 0.30 s <= 0.5 s -> nudges again without seeking.
        // Window 3 (pass 1): external shift leaves 0.70 s (> 0.5 s) -> MUST seek because no live seek has executed yet!
        // Window 4 (pass 2): aligned after pass 1 seek.
        const zeroOffsets = { official: 600, commentary: windowIndex === 1 ? 600.35 : windowIndex === 2 ? 600.30 : windowIndex === 3 ? 600.70 : 600 }
        const startOffset = windowIndex <= 3 ? { official: positions.official, commentary: positions.commentary } : { official: positions.official, commentary: positions.commentary }
        for (let elapsed = 0; elapsed < ms && !signal.aborted && !signal.completed; elapsed += 100) {
          for (const role of ['official', 'commentary'] as const) {
            const relPos = positions[role] - startOffset[role]
            const virtualTime = role === 'official' ? 500 + relPos : 500 + relPos
            const seconds = Math.floor(zeroOffsets[role] - virtualTime + 1e-7)
            emit(role, {
              status: 'success',
              reading: {
                text: formatClock(seconds),
                seconds,
                confidence: 0.99,
                scores: [0.99],
                mediaTime: positions[role],
                wallTime: nowMs,
                frameIndex: nowMs / 100,
              },
            })
          }
          positions.official += 0.1 * rates.official
          positions.commentary += 0.1 * rates.commentary
          nowMs += 100
        }
      },
    }

    const result = await new AutoSyncController(deps, {
      seekThresholdSeconds: 0.5,
      maxCorrectionPasses: 2,
    }).run({ official: 0, commentary: 0 }, 'silent')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    // Windows: Stage A (0.35s nudge) -> pass 0 (0.30s nudge) -> pass 1 (0.70s seek!) -> pass 2 (aligned).
    expect(windowIndex).toBe(4)
    expect(seeks).toHaveLength(1)
    expect(seeks[0]!.role).toBe('official')
    expect(changes.length).toBeGreaterThan(0)
  })

  it('treats non-finite live seekableEnd headroom as blocked and switches to slowing peer instead of accelerating at 1.25x', async () => {
    const positions = { official: 494, commentary: 495 }
    const rates = { official: 1, commentary: 1 }
    const changes: Array<{ role: SourceRole; rate: number }> = []
    let nowMs = 1_000
    const formatClock = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
    const deps: AutoSyncDeps = {
      now: () => nowMs,
      monotonicNow: () => nowMs,
      sleep: async ms => {
        nowMs += ms
        positions.official += (ms / 1000) * rates.official
        positions.commentary += (ms / 1000) * rates.commentary
      },
      snapshot: role => ({
        role,
        ready: true,
        currentTime: positions[role],
        timebase: {
          kind: 'live',
          seekableStart: 400,
          seekableEnd: role === 'official' ? Number.NaN : 700,
        },
      }),
      seek: async () => true,
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        changes.push({ role, rate })
      },
      isRoleSilent: role => role === 'official',
      sample: async (ms, emit, signal) => {
        for (let elapsed = 0; elapsed < ms && !signal.aborted && !signal.completed; elapsed += 100) {
          for (const role of ['official', 'commentary'] as const) {
            const zeroAt = role === 'official' ? 600 : 599.2
            const seconds = Math.floor(zeroAt - positions[role] + 1e-7)
            emit(role, {
              status: 'success',
              reading: {
                text: formatClock(seconds),
                seconds,
                confidence: 0.99,
                scores: [0.99],
                mediaTime: positions[role],
                wallTime: nowMs,
                frameIndex: nowMs / 100,
              },
            })
          }
          positions.official += 0.1 * rates.official
          positions.commentary += 0.1 * rates.commentary
          nowMs += 100
        }
      },
    }

    const result = await new AutoSyncController(deps, {
      seekThresholdSeconds: 1.0,
    }).run({ official: 2, commentary: 0 }, 'silent')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    // Official's NaN headroom must NEVER trigger >1x acceleration; switches to slowing commentary cleanly.
    expect(changes.some(c => c.role === 'official' && c.rate > 1)).toBe(false)
    expect(changes.some(c => c.role === 'commentary' && c.rate < 1)).toBe(true)
  })
})

describe('unplanned live-lag absorption in AutoSyncController', () => {
  function absorbPair(options: {
    officialPos: number
    commentaryPos: number
    officialLiveEnd: number
    commentaryLiveEnd: number
    officialStart?: number
    commentaryStart?: number
    naturalDelaySeconds: number
    landingDelta?: Partial<Record<SourceRole, number>>
    canAbsorbLiveLag?: (role: SourceRole) => boolean
    liveLagFloor?: (role: SourceRole) => number
  }) {
    const positions = { official: options.officialPos, commentary: options.commentaryPos }
    const liveEnds = { official: options.officialLiveEnd, commentary: options.commentaryLiveEnd }
    const starts = { official: options.officialStart ?? 0, commentary: options.commentaryStart ?? 0 }
    const rates = { official: 1, commentary: 1 }
    const seeks: Array<{ role: SourceRole; from: number; to: number }> = []
    let now = 10_000
    const advance = async (ms: number) => {
      const dt = ms / 1000
      positions.official += dt * rates.official
      positions.commentary += dt * rates.commentary
      liveEnds.official += dt
      liveEnds.commentary += dt
      now += ms
    }
    // Live content time at `pos` on role:
    // Official content at live edge `officialLiveEnd` equals commentary content at `commentaryLiveEnd - naturalDelay`.
    // Wait: positive offset means official is AHEAD of commentary by `naturalDelay` seconds, so official must rewind.
    // Specifically: clock(official) = (officialLiveEnd - positions.official) vs clock(commentary) = (commentaryLiveEnd - positions.commentary) + naturalDelay
    // Actually easier: broadcast event time T appears on official at `pos = officialBase + T` and on commentary at `pos = commentaryBase + T + naturalDelay`.
    // Let's anchor broadcast time so at initial live edge: officialLiveEnd -> T=0, commentaryLiveEnd -> T=-naturalDelay.
    const officialZeroAt = liveEnds.official
    const commentaryZeroAt = liveEnds.commentary + options.naturalDelaySeconds
    const currentResidual = () => {
      // Broadcast time currently displayed on each stream:
      // T_o = positions.official - officialZeroAt
      // T_c = positions.commentary - commentaryZeroAt
      // residual = T_o - T_c (positive => official is ahead of commentary => need official rewind or commentary forward)
      return (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)
    }
    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: starts[role], seekableEnd: liveEnds[role] },
      }),
      liveCeiling: role => liveEnds[role] - 3,
      absorbUnplannedLiveLag: true,
      canAbsorbLiveLag: options.canAbsorbLiveLag,
      liveLagFloor: options.liveLagFloor,
      playbackState: () => ({ paused: false, seeking: false, ended: false, readyState: 4, busy: false, observationRevision: 0, discontinuities: 0 }),
      setPlaybackRate: (role, rate) => { rates[role] = rate },
      seek: async (role, to) => {
        const from = positions[role]
        seeks.push({ role, from, to })
        positions[role] = to + (options.landingDelta?.[role] ?? 0)
        return true
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(500)
        const residual = currentResidual()
        const total = req.appliedOffsetSeconds + residual
        return {
          samples: { official: 24, commentary: 24 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: Math.round(total * 1000) / 1000,
            direction: total > 0.1 ? 'official' : total < -0.1 ? 'commentary' : 'none',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 24,
            commentaryEvents: 24,
          },
        }
      },
    }
    return { deps, positions, liveEnds, rates, seeks, currentResidual }
  }

  it('absorbs repeated commentary unplanned live lag without ratcheting official appliedRewind', async () => {
    // Official naturally 6 s ahead of commentary. Initial aligned state:
    // official at liveCeiling - 6 (applied=6), commentary at liveCeiling (applied=0).
    const pair = absorbPair({
      officialPos: 191,
      commentaryPos: 147,
      officialLiveEnd: 200,
      commentaryLiveEnd: 150,
      naturalDelaySeconds: 6,
    })
    let applied: AppliedRewind = { official: 6, commentary: 0 }
    const ctrl = new AutoSyncController(pair.deps)

    // Repeat 3 Douyu stalls of 8 s each (live edge advances 8 s while commentary stays frozen).
    for (let round = 0; round < 3; round += 1) {
      pair.liveEnds.official += 8
      pair.liveEnds.commentary += 8
      pair.positions.official += 8
      // commentary stayed stuck during its 8 s stall!
      const result = await ctrl.run(applied, 'silent')
      expect(result.phase, JSON.stringify(result)).toBe('done')
      expect(result.appliedRewind).toBeDefined()
      applied = result.appliedRewind!
      // Official rewind must stay at ~6 s rather than ratcheting 6 -> 14 -> 22 -> 30!
      expect(applied.official).toBeCloseTo(6, 1)
      expect(applied.commentary).toBe(0)
      expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
    }
    expect(pair.seeks.every(s => s.role === 'commentary')).toBe(true)
  })

  it('executes forward absorption before peer rewind and never spills live keyframe overshoot onto unmoved peer', async () => {
    // Official has only 3 s rewind headroom (would hit buffer-limit without absorption on a 10 s gap);
    // commentary lagged 8 s behind its live ceiling (147).
    // Residual is +10 s -> absorb 8 s on commentary first, keyframe snaps +0.4 s past liveCeiling (+8.4 s actual),
    // leaving official to rewind ONLY 1.6 s (applied.official === 1.6, never inflated to 2.0!).
    const pair = absorbPair({
      officialPos: 197,
      commentaryPos: 139,
      officialLiveEnd: 200,
      commentaryLiveEnd: 150,
      officialStart: 194,
      naturalDelaySeconds: 2,
      landingDelta: { commentary: 0.4 },
    })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(pair.seeks[0]?.role).toBe('commentary')
    expect(result.appliedRewind?.official).toBeCloseTo(1.6, 2)
    expect(result.appliedRewind?.commentary).toBe(0)
    expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('allows silent rate nudge to accelerate an anchor stream with unplanned live lag instead of slowing official', async () => {
    // Official aligned at applied=6; commentary suffers a small 1.2 s micro-stall (<= 2.0 s seek threshold).
    // Silent mode should accelerate commentary (rate > 1) down to the 0.25 s live-edge safety handoff
    // rather than slowing official for the full 1.2 s (which would ratchet applied.official to 7.2).
    const pair = absorbPair({
      officialPos: 191,
      commentaryPos: 145.8,
      officialLiveEnd: 200,
      commentaryLiveEnd: 150,
      naturalDelaySeconds: 6,
    })
    const rateLog: Array<{ role: SourceRole; rate: number }> = []
    const origSetRate = pair.deps.setPlaybackRate!
    pair.deps.setPlaybackRate = (role, rate) => {
      rateLog.push({ role, rate })
      origSetRate(role, rate)
    }
    const result = await new AutoSyncController(pair.deps).run({ official: 6, commentary: 0 }, 'silent')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(rateLog.some(entry => entry.role === 'commentary' && entry.rate > 1)).toBe(true)
    // Absorbed ~0.95 s via commentary 1.05x acceleration; official rewind stays near 6 s instead of 7.2 s.
    expect(result.appliedRewind?.official).toBeLessThanOrEqual(6.3)
    expect(result.appliedRewind?.commentary).toBe(0)
    expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('respects canAbsorbLiveLag and liveLagFloor guards', async () => {
    // 1. canAbsorbLiveLag returns false for commentary (e.g. commercial break / peer reference) -> falls back to official rewind.
    const blocked = absorbPair({
      officialPos: 197,
      commentaryPos: 139,
      officialLiveEnd: 200,
      commentaryLiveEnd: 150,
      naturalDelaySeconds: 2,
      canAbsorbLiveLag: role => role !== 'commentary',
    })
    const blockedRes = await new AutoSyncController(blocked.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(blockedRes.phase).toBe('done')
    expect(blocked.seeks.every(s => s.role === 'official')).toBe(true)
    expect(blockedRes.appliedRewind?.official).toBeCloseTo(10, 1)

    // 2. liveLagFloor protects deliberate user lag on commentary -> does not absorb below the floor.
    const floored = absorbPair({
      officialPos: 197,
      commentaryPos: 139,
      officialLiveEnd: 200,
      commentaryLiveEnd: 150,
      naturalDelaySeconds: 2,
      liveLagFloor: role => (role === 'commentary' ? 8 : 0),
    })
    const flooredRes = await new AutoSyncController(floored.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(flooredRes.phase).toBe('done')
    expect(floored.seeks.every(s => s.role === 'official')).toBe(true)
    expect(flooredRes.appliedRewind?.official).toBeCloseTo(10, 1)
  })

  it('converges via rate nudge after a live seek settles with clean:false (e.g. HLS bufferSeekOverHole) instead of looping on coarse seeks', async () => {
    const positions = { official: 196, commentary: 160 }
    const rates = { official: 1, commentary: 1 }
    let now = 10_000
    const rateLog: Array<{ role: SourceRole; rate: number }> = []
    let seekCalls = 0
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    // Official starts 4.6 s ahead of commentary; Stage A seeks official back to 191.4,
    // snaps to keyframe 192.0 (+0.6 s residual) with clean:false (simulated HLS hole-skip).
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 4.6
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 100, seekableEnd: positions[role] + 4 },
      }),
      playbackState: () => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0, discontinuities: 0, playbackRate: 1,
      }),
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateLog.push({ role, rate })
      },
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        seekCalls += 1
        // Keyframe snap 0.6 s late + HLS hole-skip marks outcome clean:false while settled:true.
        positions[role] = target + 0.6
        return { ok: false, dispatched: true, settled: true, clean: false, generation: 1, reason: 'ambiguous' }
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    // Only the initial Stage A coarse seek ran; verification pass converged the 0.6 s residual smoothly by rate!
    expect(seekCalls).toBe(1)
    expect(rateLog.some(entry => entry.role === 'official' && entry.rate < 1)).toBe(true)
    expect(Math.abs(currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('uses one fast in-buffer verification seek when Stage A hits clean:false with a large audible residual (>= 1 s) instead of crawling for 25+ s', async () => {
    const positions = { official: 196, commentary: 160 }
    const rates = { official: 1, commentary: 1 }
    let now = 10_000
    let seekCalls = 0
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 8.0
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 100, seekableEnd: positions[role] + 4 },
      }),
      playbackState: () => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0, discontinuities: 0, playbackRate: 1,
      }),
      isRoleSilent: () => false,
      setPlaybackRate: (role, rate) => { rates[role] = rate },
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        seekCalls += 1
        if (seekCalls === 1) {
          // Stage A jumps into unbuffered HLS segment and hits hole-skip leaving a large 1.5 s residual.
          positions[role] = target + 1.5
          return { ok: false, dispatched: true, settled: true, clean: false, generation: 1, reason: 'ambiguous' }
        }
        // In-buffer verification seek lands cleanly on target.
        positions[role] = target
        return { ok: true, dispatched: true, settled: true, clean: true, generation: 1, reason: 'landed' }
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(seekCalls).toBe(2)
    // Converged via fast verification seek in ~2-3 s instead of ~29 s audible rate crawl.
    expect(now - 10_000).toBeLessThan(6_000)
    expect(Math.abs(currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('does not poison a cleanly sought live role into imprecise rate-nudge mode when only the peer had a timeline jump', async () => {
    const positions = { official: 196, commentary: 160 }
    const rates = { official: 1, commentary: 1 }
    let now = 10_000
    let peerDiscontinuities = 0
    let seekCalls = 0
    const rateLog: Array<{ role: SourceRole; rate: number }> = []
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 5.0
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 100, seekableEnd: positions[role] + 4 },
      }),
      playbackState: role => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0,
        discontinuities: role === 'commentary' ? peerDiscontinuities : 0,
        playbackRate: 1,
      }),
      isRoleSilent: () => false,
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateLog.push({ role, rate })
      },
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        seekCalls += 1
        positions[role] = target
        if (seekCalls === 1) {
          // Official landed cleanly, while commentary (peer) jumped by 0.8 s mid-seek!
          peerDiscontinuities += 1
          positions.commentary -= 0.8
        }
        return { ok: true, dispatched: true, settled: true, clean: true, generation: 1, reason: 'landed' }
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(seekCalls).toBe(2)
    expect(rateLog.every(entry => entry.rate === 1)).toBe(true)
    expect(Math.abs(currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('keeps rate-nudge fallback after Stage A clean:false when the verification seek is clamped by live buffer limits', async () => {
    const positions = { official: 196, commentary: 160 }
    const rates = { official: 1, commentary: 1 }
    let officialSeekableStart = 100
    let now = 10_000
    let seekCalls = 0
    const rateLog: Array<{ role: SourceRole; rate: number }> = []
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 8.0
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: {
          kind: 'live',
          seekableStart: role === 'official' ? officialSeekableStart : 100,
          seekableEnd: positions[role] + 4,
        },
      }),
      playbackState: () => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0, discontinuities: 0, playbackRate: 1,
      }),
      isRoleSilent: () => false,
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateLog.push({ role, rate })
      },
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        seekCalls += 1
        // Stage A hits clean:false leaving a 1.5 s residual, and the live window rolls forward so
        // rewinding official another 1.5 s would be clamped by seekableStart.
        positions[role] = target + 1.5
        officialSeekableStart = positions[role] - 0.3
        return { ok: false, dispatched: true, settled: true, clean: false, generation: 1, reason: 'ambiguous' }
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(seekCalls).toBe(1)
    expect(rateLog.some(entry => entry.role === 'official' && entry.rate < 1)).toBe(true)
    expect(Math.abs(currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('preserves confirmed target keyframe-miss imprecision even when the peer simultaneously has a timeline jump', async () => {
    const positions = { official: 196, commentary: 160 }
    const rates = { official: 1, commentary: 1 }
    let now = 10_000
    let peerDiscontinuities = 0
    let seekCalls = 0
    const rateLog: Array<{ role: SourceRole; rate: number }> = []
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 5.0
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 100, seekableEnd: positions[role] + 4 },
      }),
      playbackState: role => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0,
        discontinuities: role === 'commentary' ? peerDiscontinuities : 0,
        playbackRate: 1,
      }),
      isRoleSilent: () => false,
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateLog.push({ role, rate })
      },
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        seekCalls += 1
        // Target settles cleanly yet misses its keyframe landing by +0.65 s, while the peer
        // simultaneously has a discontinuity. Must record impreciseLiveRoles instead of re-seeking.
        positions[role] = target + 0.65
        peerDiscontinuities += 1
        return { ok: false, dispatched: true, settled: true, clean: true, generation: 1, reason: 'keyframe-miss' }
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(seekCalls).toBe(1)
    expect(rateLog.some(entry => entry.role === 'official' && entry.rate < 1)).toBe(true)
    expect(Math.abs(currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('falls back to rate-nudge when a Stage A clean:false verification seek becomes clamped only upon replanning', async () => {
    const positions = { official: 196, commentary: 160 }
    const rates = { official: 1, commentary: 1 }
    let now = 10_000
    let seekCalls = 0
    let postStageASnapshotCalls = 0
    const rateLog: Array<{ role: SourceRole; rate: number }> = []
    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 8.0
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => {
        if (role === 'official' && seekCalls === 1) {
          postStageASnapshotCalls += 1
        }
        // First verification snapshot sees an unclamped seekableStart (passes initial plannedSeekReachable),
        // then the live window rolls forward before per-role replanning clamps the seek.
        const dynamicStart = role === 'official' && seekCalls === 1 && postStageASnapshotCalls >= 3
          ? positions.official - 0.3
          : 100
        return {
          role,
          currentTime: positions[role],
          ready: true,
          timebase: {
            kind: 'live',
            seekableStart: dynamicStart,
            seekableEnd: positions[role] + 4,
          },
        }
      },
      playbackState: () => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0, discontinuities: 0, playbackRate: 1,
      }),
      isRoleSilent: () => false,
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateLog.push({ role, rate })
      },
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        seekCalls += 1
        positions[role] = target + 1.5
        return { ok: false, dispatched: true, settled: true, clean: false, generation: 1, reason: 'ambiguous' }
      },
      sample: async () => {},
      measureFrames: async req => {
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(seekCalls).toBe(1)
    expect(rateLog.some(entry => entry.role === 'official' && entry.rate < 1)).toBe(true)
    expect(Math.abs(currentResidual())).toBeLessThanOrEqual(0.15)
  })

  it('arms settle pre-capture on clean progress, discards it on stall, and preserves non-overlapping rewind accounting', async () => {
    const positions = { official: 196, commentary: 160 }
    let now = 10_000
    let stallOnceDuringSettle = true
    let settleStep = 0
    const beginCalls: number[] = []
    let endCalls = 0
    const receivedBoundaries: Array<unknown> = []
    const appliedOffsetsDuringVerify: number[] = []
    const advance = async (ms: number) => {
      now += ms
      if (stallOnceDuringSettle && settleStep === 2) {
        // Stall official for 100 ms during settle to force stability reset and pre-capture invalidation.
        positions.commentary += ms / 1000
        stallOnceDuringSettle = false
        return
      }
      positions.official += ms / 1000
      positions.commentary += ms / 1000
    }
    const officialZeroAt = 196
    const commentaryZeroAt = 160 + 4.0
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: async ms => {
        settleStep += 1
        await advance(ms)
      },
      snapshot: role => ({
        role,
        currentTime: positions[role],
        ready: true,
        timebase: { kind: 'live', seekableStart: 100, seekableEnd: positions[role] + 4 },
      }),
      playbackState: () => ({
        paused: false, seeking: false, ended: false, readyState: 4, busy: false,
        observationRevision: 0, discontinuities: 0, playbackRate: 1,
      }),
      beginFreshPreCapture: () => {
        const id = beginCalls.length + 1
        beginCalls.push(id)
        return { __brand: 'FreshCaptureBoundary', id } as unknown as ReturnType<NonNullable<AutoSyncDeps['beginFreshPreCapture']>>
      },
      endFreshPreCapture: () => { endCalls += 1 },
      setPlaybackRate: () => {},
      seek: async () => false,
      seekManualDetailed: async (role, target) => {
        positions[role] = target
        settleStep = 0
        return { ok: true, dispatched: true, settled: true, clean: true, generation: 1, reason: 'landed' }
      },
      sample: async () => {},
      measureFrames: async req => {
        if (req.fresh) {
          receivedBoundaries.push(req.freshBoundary ?? null)
          appliedOffsetsDuringVerify.push(req.appliedOffsetSeconds)
        }
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    const result = await new AutoSyncController(deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(result.phase, JSON.stringify(result)).toBe('done')
    // First boundary (id=1) was armed on step 1, invalidated on step 2 stall, and a fresh boundary (id=2) was armed after recovery.
    expect(beginCalls).toEqual([1, 2])
    expect(endCalls).toBeGreaterThanOrEqual(2)
    expect(receivedBoundaries[0]).toEqual({ __brand: 'FreshCaptureBoundary', id: 2 })
    // The 0.1 s stall drift during settle was already accounted before fresh verification started (4.0 + 0.1 = 4.1 s).
    expect(appliedOffsetsDuringVerify[0]).toBeCloseTo(4.1, 2)
  })
})

describe('small-offset routing, Scheme A overshoot handoff, and verification retry separation', () => {
  function asymmetricLivePair(options: {
    initialGapSeconds: number
    gopSeconds?: number
    snapMode?: 'nearest' | 'ceil' | 'floor' | 'stay' | 'exact'
    silentRole?: SourceRole | 'both' | 'none'
    officialSeekableStart?: number
    commentarySeekableStart?: number
    officialLiveHeadroom?: number
    commentaryLiveHeadroom?: number
    officialKind?: 'live' | 'vod'
    commentaryKind?: 'live' | 'vod'
    effectiveNudgeSpeed?: (role: SourceRole, rate: number) => number
    failVerifyCount?: number
  }) {
    const gop = options.gopSeconds ?? 2
    const positions = { official: 500, commentary: 500 }
    const rates = { official: 1, commentary: 1 }
    const seeks: Array<{ role: SourceRole; from: number; to: number; landed: number; confirmed: boolean }> = []
    const rateChanges: Array<{ role: SourceRole; rate: number }> = []
    const beginPreCaptureCalls: number[] = []
    const verifyBoundaries: Array<unknown> = []
    let now = 10_000
    let verifyCalls = 0
    let remainingVerifyFails = options.failVerifyCount ?? 0

    // Positive initialGapSeconds means official is ahead; negative means commentary is ahead.
    const officialZeroAt = 500
    const commentaryZeroAt = 500 + options.initialGapSeconds
    const currentResidual = () => (positions.official - officialZeroAt) - (positions.commentary - commentaryZeroAt)

    const snap = (current: number, target: number): number => {
      if (options.snapMode === 'exact') return target
      if (options.snapMode === 'stay') return current
      if (options.snapMode === 'ceil') return Math.ceil(target / gop) * gop
      if (options.snapMode === 'floor') return Math.floor(target / gop) * gop
      return Math.round(target / gop) * gop
    }

    const advance = async (ms: number) => {
      positions.official += (ms / 1000) * rates.official
      positions.commentary += (ms / 1000) * rates.commentary
      now += ms
    }

    const deps: AutoSyncDeps = {
      now: () => now,
      monotonicNow: () => now,
      readingClock: () => now,
      sleep: advance,
      snapshot: role => {
        const kind = role === 'official' ? (options.officialKind ?? 'live') : (options.commentaryKind ?? 'live')
        if (kind === 'vod') {
          return { role, currentTime: positions[role], ready: true, timebase: { kind: 'vod', duration: 1000 } }
        }
        const headroom = role === 'official'
          ? (options.officialLiveHeadroom ?? 3)
          : (options.commentaryLiveHeadroom ?? 3)
        return {
          role,
          currentTime: positions[role],
          ready: true,
          timebase: {
            kind: 'live',
            seekableStart: role === 'official' ? (options.officialSeekableStart ?? 400) : (options.commentarySeekableStart ?? 400),
            seekableEnd: positions[role] + headroom + 3,
          },
        }
      },
      liveCeiling: role => {
        const kind = role === 'official' ? (options.officialKind ?? 'live') : (options.commentaryKind ?? 'live')
        if (kind === 'vod') return null
        const headroom = role === 'official'
          ? (options.officialLiveHeadroom ?? 3)
          : (options.commentaryLiveHeadroom ?? 3)
        return positions[role] + headroom
      },
      playbackState: () => ({
        paused: false,
        seeking: false,
        ended: false,
        readyState: 4,
        busy: false,
        observationRevision: 0,
        discontinuities: 0,
        playbackRate: 1,
      }),
      isRoleSilent: role => {
        if (options.silentRole === 'both') return true
        if (options.silentRole === 'none') return false
        return role === (options.silentRole ?? 'official')
      },
      ...(options.effectiveNudgeSpeed ? { effectiveNudgeSpeed: options.effectiveNudgeSpeed } : {}),
      setPlaybackRate: (role, rate) => {
        rates[role] = rate
        rateChanges.push({ role, rate })
      },
      beginFreshPreCapture: () => {
        const id = beginPreCaptureCalls.length + 1
        beginPreCaptureCalls.push(id)
        return { __brand: 'FreshCaptureBoundary', id } as unknown as ReturnType<NonNullable<AutoSyncDeps['beginFreshPreCapture']>>
      },
      endFreshPreCapture: () => {},
      seek: async () => false,
      seekManualDetailed: async (role, to) => {
        const from = positions[role]
        const landed = snap(from, to)
        positions[role] = landed
        const confirmed = Math.abs(landed - to) <= 0.12
        seeks.push({ role, from, to, landed, confirmed })
        return {
          ok: confirmed,
          dispatched: true,
          settled: true,
          clean: true,
          generation: 1,
          reason: confirmed ? 'landed' : 'keyframe-miss',
        }
      },
      sample: async () => {},
      measureMatch: async req => {
        if (req.fresh) {
          verifyCalls += 1
          verifyBoundaries.push(req.freshBoundary ?? null)
          if (remainingVerifyFails > 0) {
            remainingVerifyFails -= 1
            await advance(600)
            return {
              samples: { official: 24, commentary: 24 },
              reason: 'no-match',
              message: '暂未对上',
              freshContinuation: { __brand: 'FreshCaptureBoundary', cont: verifyCalls } as unknown as ReturnType<NonNullable<AutoSyncDeps['beginFreshPreCapture']>>,
              diagnostics: { elapsedMs: 600, polls: 4, path: 'fine', rejectionReason: 'no-candidates' },
            }
          }
        }
        await advance(400)
        const residual = currentResidual()
        const total = Math.round((req.appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          diagnostics: { elapsedMs: 400, polls: 2, path: 'fine', pairs: 30, spanSeconds: 1.5, residualSeconds: 0.01 },
          estimate: {
            status: 'ok',
            residualSeconds: Math.round(residual * 1000) / 1000,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.96,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 30,
            commentaryEvents: 30,
          },
        }
      },
    }

    return {
      deps,
      positions,
      rates,
      seeks,
      rateChanges,
      beginPreCaptureCalls,
      verifyBoundaries,
      currentResidual,
      elapsedMs: () => now - 10_000,
    }
  }

  it('uses Scheme A bounded overshoot handoff to flip a 1.5s audible keyframe snap onto the silent peer and converge in <10s', async () => {
    // Audible commentary is 1.5s ahead of silent official on a 2s GOP stream (ceil snap).
    // Stage A seeks commentary -1.5s (498.5 -> ceil snaps to 500.0!).
    // Scheme A overshoots commentary past keyframe (496.65 -> ceil lands at 498.0 -> +0.5s on silent official!),
    // then silent official converges at 0.75x in ~2s instead of ~30s audible 0.95x crawl.
    const pair = asymmetricLivePair({ initialGapSeconds: -1.5, gopSeconds: 2, snapMode: 'ceil', silentRole: 'official' })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
    expect(result.diagnostics?.overshootHandoffsUsed).toBe(1)
    expect(result.diagnostics?.seeks.some(s => s.stage === 'overshoot-handoff' && s.role === 'commentary')).toBe(true)
    expect(pair.rateChanges.some(c => c.role === 'official' && c.rate === 0.75)).toBe(true)
    expect(pair.rateChanges.some(c => c.role === 'commentary' && c.rate !== 1)).toBe(false)
    expect(pair.elapsedMs()).toBeLessThan(10_000)
    expect(result.appliedRewind).toBeDefined()
    expect(Math.abs((result.appliedRewind!.official - result.appliedRewind!.commentary) - (-1.5))).toBeLessThanOrEqual(0.1)
  })

  it('recovers a 2.5s gap on a 4s-GOP audible stream via Scheme A overshoot instead of failing with seek-failed', async () => {
    // 4s GOP ceil snap: Stage A seeks commentary -2.5s (497.5 -> ceil snaps to 500.0, zero movement!).
    // Extended sub-GOP recovery admits 2.5s (< 4s) for Scheme A overshoot (2.5 + 2.6 = 5.1s -> lands at 496.0),
    // flipping residual onto silent official (direct silent seek +/or 0.75x nudge) -> done in <12s!
    const pair = asymmetricLivePair({ initialGapSeconds: -2.5, gopSeconds: 4, snapMode: 'ceil', silentRole: 'official' })
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
    expect(result.diagnostics?.overshootHandoffsUsed).toBe(1)
    expect(pair.rateChanges.some(c => c.role === 'official' && c.rate === 0.75)).toBe(true)
    expect(pair.rateChanges.some(c => c.role === 'commentary' && c.rate !== 1)).toBe(false)
    expect(pair.elapsedMs()).toBeLessThan(12_000)
  })

  it('handles wide overshoot floor snap (>=2s flipped onto silent peer) by seeking silent peer directly without oscillating commentary', async () => {
    // 2s GOP floor snap: commentary 1.5s ahead -> Stage A seeks 498.5 -> floor lands 498.0 (+0.5s? Wait: floor(498.5/2)*2=498.0!).
    // Use custom snap: Stage A stays at 500 (ceil), overshoot seek floors to 496.0 (-4.0s -> +2.5s on silent official!).
    const pair = asymmetricLivePair({ initialGapSeconds: -1.5, gopSeconds: 2, snapMode: 'exact', silentRole: 'official' })
    let seekIndex = 0
    pair.deps.seekManualDetailed = async (role, to) => {
      seekIndex += 1
      const from = pair.positions[role]
      let landed = to
      if (seekIndex === 1 && role === 'commentary') {
        landed = from // Stage A sub-GOP snap stay
      } else if (seekIndex === 2 && role === 'commentary') {
        landed = from - 4.0 // Overshoot floor-snaps 4s back -> +2.5s flipped onto silent official!
      } else if (role === 'official') {
        landed = Math.ceil(to / 2) * 2 // Silent official lands near keyframe, leaving small silent nudge
      }
      pair.positions[role] = landed
      const confirmed = Math.abs(landed - to) <= 0.12
      pair.seeks.push({ role, from, to, landed, confirmed })
      return { ok: confirmed, dispatched: true, settled: true, clean: true, generation: 1, reason: confirmed ? 'landed' : 'keyframe-miss' }
    }
    const result = await new AutoSyncController(pair.deps).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
    expect(result.diagnostics?.overshootHandoffsUsed).toBe(1)
    // Commentary sought twice (Stage A + 1 overshoot), silent official sought once directly (no commentary oscillation).
    expect(pair.seeks.filter(s => s.role === 'commentary')).toHaveLength(2)
    expect(pair.seeks.filter(s => s.role === 'official')).toHaveLength(1)
    expect(pair.elapsedMs()).toBeLessThan(12_000)
  })

  it('guards Scheme A against looping when overshoot also stays put and skips it when peer is audible, VOD, low-DVR, or silent-mode', async () => {
    // 1. Even if overshoot ALSO snaps with zero movement ('stay'), Scheme A tries at most ONCE and falls back to rate nudge.
    const stayPair = asymmetricLivePair({ initialGapSeconds: -1.2, gopSeconds: 2, snapMode: 'stay', silentRole: 'official' })
    const stayRes = await new AutoSyncController(stayPair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(stayRes.phase, JSON.stringify(stayRes)).toBe('done')
    expect(stayRes.diagnostics?.overshootHandoffsUsed).toBe(1)
    expect(stayPair.seeks).toHaveLength(2)
    expect(stayPair.rateChanges.some(c => c.role === 'commentary' && c.rate === 0.95)).toBe(true)

    // 2. Both audible -> Scheme A does NOT trigger.
    const audiblePair = asymmetricLivePair({ initialGapSeconds: -1.2, gopSeconds: 2, snapMode: 'ceil', silentRole: 'none' })
    const audibleRes = await new AutoSyncController(audiblePair.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(audibleRes.phase).toBe('done')
    expect(audibleRes.diagnostics?.overshootHandoffsUsed).toBe(0)
    expect(audiblePair.seeks).toHaveLength(1)

    // 3. Peer is VOD -> Scheme A does NOT trigger.
    const vodPeer = asymmetricLivePair({ initialGapSeconds: -1.2, gopSeconds: 2, snapMode: 'ceil', silentRole: 'official', officialKind: 'vod' })
    const vodRes = await new AutoSyncController(vodPeer.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(vodRes.phase).toBe('done')
    expect(vodRes.diagnostics?.overshootHandoffsUsed).toBe(0)

    // 4. Peer lacks backward DVR headroom -> Scheme A does NOT trigger.
    const lowDvr = asymmetricLivePair({ initialGapSeconds: -1.2, gopSeconds: 2, snapMode: 'ceil', silentRole: 'official', officialSeekableStart: 499 })
    const lowDvrRes = await new AutoSyncController(lowDvr.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(lowDvrRes.phase).toBe('done')
    expect(lowDvrRes.diagnostics?.overshootHandoffsUsed).toBe(0)

    // 5. Silent background mode -> Scheme A never triggers extra seeks.
    const silentMode = asymmetricLivePair({ initialGapSeconds: -1.2, gopSeconds: 2, snapMode: 'ceil', silentRole: 'official' })
    const silentRes = await new AutoSyncController(silentMode.deps).run({ official: 0, commentary: 0 }, 'silent')
    expect(silentRes.phase).toBe('done')
    expect(silentRes.diagnostics?.overshootHandoffsUsed).toBe(0)
    expect(silentMode.seeks).toHaveLength(0)

    // 6. Clamped silent peer speed (< 0.08 s/s) -> Scheme A does NOT trigger.
    const clampedPeer = asymmetricLivePair({
      initialGapSeconds: -1.2,
      gopSeconds: 2,
      snapMode: 'ceil',
      silentRole: 'official',
      effectiveNudgeSpeed: () => 0.04,
    })
    const clampedRes = await new AutoSyncController(clampedPeer.deps).run({ official: 0, commentary: 0 }, 'manual')
    expect(clampedRes.phase).toBe('done')
    expect(clampedRes.diagnostics?.overshootHandoffsUsed).toBe(0)
  })

  it('prefers materially faster silent rate-nudge roles and relaxes applied headroom floor to 0.25s', async () => {
    // Case 1: Official (silent) carries rewind=3.0 and has 1.1s forward headroom for a -0.8s residual
    // (1.1 < 0.8 + 0.5 old threshold, >= 0.8 + 0.25 new threshold) -> accelerates silent official at 1.25x instead of slowing audible commentary!
    const drainPair = asymmetricLivePair({
      initialGapSeconds: -0.8,
      silentRole: 'official',
      officialLiveHeadroom: 1.1,
    })
    const drainRes = await new AutoSyncController(drainPair.deps).run({ official: 3.0, commentary: 0 }, 'silent')
    expect(drainRes.phase, JSON.stringify(drainRes)).toBe('done')
    expect(drainPair.rateChanges.some(c => c.role === 'official' && c.rate > 1.05)).toBe(true)
    expect(drainPair.rateChanges.some(c => c.role === 'commentary' && c.rate !== 1)).toBe(false)

    // Case 2: Official (silent) is ahead by +1.0s while audible commentary carries rewind=3.0 with plenty of headroom ->
    // slows silent official at 0.75x (~4s) instead of accelerating audible commentary at 1.05x (~20s)!
    const speedPair = asymmetricLivePair({
      initialGapSeconds: 1.0,
      silentRole: 'official',
      commentaryLiveHeadroom: 4.0,
    })
    const speedRes = await new AutoSyncController(speedPair.deps).run({ official: 0, commentary: 3.0 }, 'silent')
    expect(speedRes.phase, JSON.stringify(speedRes)).toBe('done')
    expect(speedPair.rateChanges.some(c => c.role === 'official' && c.rate === 0.75)).toBe(true)
    expect(speedPair.rateChanges.some(c => c.role === 'commentary' && c.rate !== 1)).toBe(false)
    expect(speedPair.elapsedMs()).toBeLessThan(8_000)
  })

  it('separates verification match-retry budget from correction budget, preserves freshContinuation, and pre-captures on post-correction passes', async () => {
    // Stage A snaps with 0.8s residual; first 2 verification windows fail with no-match (returning freshContinuation),
    // 3rd verification measures 0.8s -> MUST STILL have full correction budget (correctionsUsed=0 < 2),
    // correct via silent nudge, pre-capture on post-correction settle, and verify to done!
    const pair = asymmetricLivePair({
      initialGapSeconds: 0.8,
      gopSeconds: 2,
      snapMode: 'stay',
      silentRole: 'official',
      failVerifyCount: 2,
    })
    const result = await new AutoSyncController(pair.deps, { maxCorrectionPasses: 2 }).run({ official: 0, commentary: 0 }, 'manual')

    expect(result.phase, JSON.stringify(result)).toBe('done')
    expect(Math.abs(pair.currentResidual())).toBeLessThanOrEqual(0.15)
    expect(result.diagnostics?.verifyRetriesUsed).toBe(2)
    expect(result.diagnostics?.correctionsUsed).toBe(1)
    expect(result.diagnostics?.verifyAttempts).toBe(4)
    expect(result.diagnostics?.initialMatchMs).toBeGreaterThanOrEqual(0)
    expect(result.diagnostics?.verifyTotalMs).toBeGreaterThan(0)
    // Verify retry 2 and 3 received the preserved freshContinuation tokens from prior failed attempts!
    expect(pair.verifyBoundaries[1]).toEqual({ __brand: 'FreshCaptureBoundary', cont: 1 })
    expect(pair.verifyBoundaries[2]).toEqual({ __brand: 'FreshCaptureBoundary', cont: 2 })
    // Cross-pass beginFreshPreCapture ran both on pass 0 AND after the post-correction nudge!
    expect(pair.beginPreCaptureCalls.length).toBeGreaterThanOrEqual(2)
  })

  it('reconstructs targetOffset after sampling drift (H1), uses settled fallback residual on overshoot stay (H2), and re-checks silent status before Case C peer seek (H4)', async () => {
    // H1: Commentary lags 0.22s during verification sampling; Scheme A overshoot snaps -4.0s ->
    // Case C must seek official by exact post-progressRewind residual (2.72s, NOT double-counted 2.94s)
    // and converge cleanly even under maxCorrectionPasses=1!
    const h1 = asymmetricLivePair({ initialGapSeconds: -1.5, gopSeconds: 2, snapMode: 'exact', silentRole: 'official' })
    let h1SeekNum = 0
    h1.deps.seekManualDetailed = async (role, to) => {
      h1SeekNum += 1
      const from = h1.positions[role]
      let landed = to
      if (h1SeekNum === 1 && role === 'commentary') landed = from // Stage A stay
      else if (h1SeekNum === 2 && role === 'commentary') landed = from - 4.0 // Overshoot snaps -4s
      h1.positions[role] = landed
      const ok = Math.abs(landed - to) <= 0.12
      h1.seeks.push({ role, from, to, landed, confirmed: ok })
      return { ok, dispatched: true, settled: true, clean: true, generation: 1, reason: ok ? 'landed' : 'keyframe-miss' }
    }
    const origMeasureH1 = h1.deps.measureMatch!
    let h1VerifySampled = false
    h1.deps.measureMatch = async req => {
      if (req.fresh && !h1VerifySampled) {
        h1VerifySampled = true
        // Simulate commentary progressing 0.22s slower than official during the fresh verify sample!
        h1.positions.commentary -= 0.22
      }
      return origMeasureH1(req)
    }
    const h1Res = await new AutoSyncController(h1.deps, { maxCorrectionPasses: 1 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(h1Res.phase, JSON.stringify(h1Res)).toBe('done')
    expect(Math.abs(h1.currentResidual())).toBeLessThanOrEqual(0.15)

    // H2: Overshoot stays put while peer advances 0.35s during seek recovery -> fallback rate nudge must
    // use settled residual (not stale pre-seek -1.5s) and converge cleanly under maxCorrectionPasses=1!
    const h2 = asymmetricLivePair({ initialGapSeconds: -1.5, gopSeconds: 2, snapMode: 'stay', silentRole: 'official' })
    let h2SeekNum = 0
    h2.deps.seekManualDetailed = async (role, to) => {
      h2SeekNum += 1
      const from = h2.positions[role]
      if (h2SeekNum === 2) {
        // Official advances 0.35s while commentary's overshoot seek settles back at `from`.
        h2.positions.official += 0.35
      }
      h2.seeks.push({ role, from, to, landed: from, confirmed: false })
      return { ok: false, dispatched: true, settled: true, clean: true, generation: 1, reason: 'keyframe-miss' }
    }
    const h2Res = await new AutoSyncController(h2.deps, { maxCorrectionPasses: 1 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(h2Res.phase, JSON.stringify(h2Res)).toBe('done')
    expect(Math.abs(h2.currentResidual())).toBeLessThanOrEqual(0.15)

    // H4: User unmutes official mid-overshoot -> Case C must NOT directly seek the now-audible official!
    const h4 = asymmetricLivePair({ initialGapSeconds: -1.5, gopSeconds: 2, snapMode: 'exact', silentRole: 'official' })
    let officialSilent = true
    h4.deps.isRoleSilent = role => role === 'official' && officialSilent
    let h4SeekNum = 0
    h4.deps.seekManualDetailed = async (role, to) => {
      h4SeekNum += 1
      const from = h4.positions[role]
      let landed = to
      if (h4SeekNum === 1 && role === 'commentary') {
        landed = from
      } else if (h4SeekNum === 2 && role === 'commentary') {
        landed = from - 4.0 // leaves +2.5s on official
        officialSilent = false // user unmutes official before Case C runs!
      }
      h4.positions[role] = landed
      const ok = Math.abs(landed - to) <= 0.12
      h4.seeks.push({ role, from, to, landed, confirmed: ok })
      return { ok, dispatched: true, settled: true, clean: true, generation: 1, reason: ok ? 'landed' : 'keyframe-miss' }
    }
    const h4Res = await new AutoSyncController(h4.deps, { maxCorrectionPasses: 1 }).run({ official: 0, commentary: 0 }, 'manual')
    // Must NOT have dispatched a Case C direct seek on the unmuted official during the overshoot pass!
    expect(h4.seeks.filter(s => s.role === 'official')).toHaveLength(0)
    expect(h4Res.diagnostics?.overshootHandoffsUsed).toBe(1)
  })

  it('enforces verification retry time budget inclusively (M1) and rejects unplannable 2-4s snaps immediately (M2)', async () => {
    // M1: A single 26 s failed verify attempt exceeds the 24 s retry cap and stops without scheduling a second 26 s retry.
    const m1 = asymmetricLivePair({ initialGapSeconds: 0.8, gopSeconds: 2, snapMode: 'stay', silentRole: 'official' })
    let verifyAttempts = 0
    const origMeasureM1 = m1.deps.measureMatch!
    m1.deps.measureMatch = async req => {
      if (req.fresh) {
        verifyAttempts += 1
        await m1.deps.sleep!(26_000)
        return { samples: { official: 10, commentary: 10 }, reason: 'no-match', message: '暂未对上' }
      }
      return origMeasureM1(req)
    }
    const m1Res = await new AutoSyncController(m1.deps, { maxCorrectionPasses: 2 }).run({ official: 0, commentary: 0 }, 'manual')
    expect(m1Res.failure?.kind).toBe('verify-failed')
    expect(verifyAttempts).toBe(1)
    expect(m1Res.diagnostics?.verifyRetriesUsed).toBe(0)

    // M2: 2.5 s snap when applied=27 s and maxOffset=30 s (27 + 2.5 + 3.2 > 30) cannot be overshot -> fails fast with seek-failed!
    const m2 = asymmetricLivePair({ initialGapSeconds: -2.5, gopSeconds: 4, snapMode: 'stay', silentRole: 'official' })
    m2.deps.maxOffsetSeconds = () => 30
    const m2Res = await new AutoSyncController(m2.deps, { maxCorrectionPasses: 2 }).run({ official: 0, commentary: 27 }, 'manual')
    expect(m2Res.failure?.kind).toBe('seek-failed')
    expect(m2.seeks).toHaveLength(1)
  })
})
