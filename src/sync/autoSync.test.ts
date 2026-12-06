import { describe, expect, it, vi } from 'vitest'
import { AutoSyncController, type AutoSyncDeps } from './autoSync'
import type { AppliedRewind, MediaSnapshot, RecognitionOutcome, SourceRole } from '../core/types'
import { NO_REWIND } from '../core/types'

/**
 * A promise the test releases by hand, to hold a run open at a chosen point.
 * Written as a helper because assigning the resolver to a `let` inside the executor
 * leaves TypeScript narrowing it to `null` at every call site.
 */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** A countdown reading the ClockJumpDetector will accept. */
function reading(text: string, seconds: number, mediaTime: number, wallTime: number): RecognitionOutcome {
  return {
    status: 'success',
    reading: {
      text,
      seconds,
      scores: [0.95],
      confidence: 0.95,
      mediaTime,
      wallTime,
      frameIndex: Math.round(mediaTime * 30),
    },
  }
}

/**
 * Emit a decreasing countdown for one role. `wallOffsetMs` shifts the whole stream
 * on the shared wall clock, which is what a delayed source looks like.
 */
function countdown(
  role: SourceRole,
  values: readonly number[],
  wallOffsetMs: number,
  emit: (role: SourceRole, outcome: RecognitionOutcome) => void,
  startMediaTime = 100,
): void {
  values.forEach((value, index) => {
    const text = `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`
    const wall = 1000 + index * 1000 + wallOffsetMs
    const mediaTime = startMediaTime + index
    // Two frames per value so the detector's stability requirement is met.
    emit(role, reading(text, value, mediaTime, wall))
    emit(role, reading(text, value, mediaTime + 0.033, wall + 33))
  })
}

type Positions = Record<SourceRole, number>

function makeDeps(
  overrides: Partial<AutoSyncDeps> = {},
  init: {
    positions?: Positions
    official?: readonly number[]
    commentary?: readonly number[]
    officialWallOffsetMs?: number
    commentaryWallOffsetMs?: number
    seekShortfall?: number
  } = {},
): { deps: AutoSyncDeps; positions: Positions; seeks: Array<{ role: SourceRole; to: number }> } {
  const positions: Positions = { ...(init.positions ?? { official: 500, commentary: 500 }) }
  const initialPositions = { ...positions }
  const seeks: Array<{ role: SourceRole; to: number }> = []
  let readingNow = 1000
  let monoClock = 1000

  const deps: AutoSyncDeps = {
    sample: async (_windowMs, onOutcome) => {
      countdown('official', init.official ?? [119, 118, 117],
        (init.officialWallOffsetMs ?? 0) + (initialPositions.official - positions.official) * 1000, onOutcome)
      countdown(
        'commentary',
        init.commentary ?? [119, 118, 117],
        (init.commentaryWallOffsetMs ?? 0) + (initialPositions.commentary - positions.commentary) * 1000,
        onOutcome,
      )
    },
    snapshot: (role): MediaSnapshot => ({
      role,
      currentTime: positions[role],
      timebase: { kind: 'live', seekableStart: 0, seekableEnd: 600 },
      ready: true,
    }),
    seek: async (role, target) => {
      seeks.push({ role, to: target })
      positions[role] = target - (init.seekShortfall ?? 0)
      return true
    },
    now: () => 1_000,
    monotonicNow: () => monoClock,
    readingClock: () => readingNow,
    sleep: async (ms) => { monoClock += ms },
    ...overrides,
  }
  const sample = deps.sample
  deps.sample = (windowMs, emit, signal) => sample(windowMs, (role, outcome) => {
    // These synthetic sequences are emitted immediately, rather than waiting
    // for their countdown timestamps. Their frame clock models zero transport lag.
    if (!overrides.readingClock && outcome.status === 'success') readingNow = outcome.reading.wallTime
    emit(role, outcome)
  }, signal)
  return { deps, positions, seeks }
}

const applied: AppliedRewind = { ...NO_REWIND }

const healthyPlayback: NonNullable<AutoSyncDeps['playbackState']> = () => ({
  paused: false, seeking: false, ended: false, readyState: 4, busy: false,
  observationRevision: 0, discontinuities: 0,
})

describe('AutoSyncController evidence completion', () => {
  it('finishes normally only after both roles provide at least two continuous jumps', async () => {
    const { deps } = makeDeps({ sample: async (_window, emit, signal) => {
      expect(signal.aborted).toBe(false)
      expect(signal.completed).toBe(false)
      countdown('official', [119, 118, 117], 0, emit)
      expect(signal.completed).toBe(false)
      countdown('commentary', [119, 118], 0, emit)
      expect(signal.completed).toBe(false)
      emit('commentary', reading('1:57', 117, 102, 3000))
      expect(signal.completed).toBe(false)
      emit('commentary', reading('1:57', 117, 102.033, 3033))
      expect(signal.completed).toBe(true)
      expect(signal.aborted).toBe(false)
    } })
    const result = await new AutoSyncController(deps).dryRun(applied)
    expect(result.phase).toBe('done')
    expect(result.estimate?.officialEvents).toBe(2)
    expect(result.estimate?.commentaryEvents).toBe(2)
  })

  it.each(['reverse', 'skip', 'media-gap'] as const)('discards earlier completed evidence on the first %s frame', async kind => {
    const fixture = makeDeps({ sample: async (_window, emit, signal) => {
      countdown('official', [119, 118, 117], 0, emit)
      countdown('commentary', [119, 118, 117], 0, emit)
      expect(signal.completed).toBe(true)
      const seconds = kind === 'reverse' ? 118 : kind === 'skip' ? 114 : 116
      emit('official', reading(`1:${seconds - 60}`, seconds, kind === 'media-gap' ? 120 : 103, 4000))
      expect(signal.completed).toBe(false)
      expect(signal.aborted).toBe(false)
    } })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.phase).toBe('failed')
    expect(fixture.seeks).toEqual([])
  })

  it('uses only the new common countdown epoch when both sources recover after a reverse tick', async () => {
    const { deps } = makeDeps({ sample: async (_window, emit, signal) => {
      countdown('official', [119, 118, 117], 0, emit)
      countdown('commentary', [119, 118, 117], 0, emit)
      expect(signal.completed).toBe(true)
      countdown('official', [118, 117, 116], 0, emit, 103)
      expect(signal.completed).toBe(false)
      countdown('commentary', [118, 117, 116], 0, emit, 103)
      expect(signal.completed).toBe(true)
    } })
    const result = await new AutoSyncController(deps).dryRun(applied)
    expect(result.phase).toBe('done')
    expect(result.estimate?.officialEvents).toBe(2)
    expect(result.estimate?.commentaryEvents).toBe(2)
  })

  it('rechecks playback revisions even if no callback follows a previously sufficient measurement', async () => {
    let revision = 0
    const fixture = makeDeps({
      playbackState: role => ({ ...healthyPlayback(role), observationRevision: revision }),
      sample: async (_window, emit, signal) => {
        countdown('official', [119, 118, 117], 0, emit)
        countdown('commentary', [119, 118, 117], 0, emit)
        expect(signal.completed).toBe(true)
        revision++
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it('does not confuse completion with cancellation or apply after cancellation', async () => {
    let controller: AutoSyncController
    const fixture = makeDeps({ sample: async (_window, emit, signal) => {
      countdown('official', [119, 118, 117], 0, emit)
      countdown('commentary', [119, 118, 117], 0, emit)
      expect(signal.completed).toBe(true)
      controller.cancel(false)
      expect(signal.completed).toBe(false)
      expect(signal.aborted).toBe(true)
    } })
    controller = new AutoSyncController(fixture.deps)
    const result = await controller.run(applied)
    expect(result.failure?.kind).toBe('cancelled')
    expect(fixture.seeks).toEqual([])
  })

  it('invalidates completed evidence when a late low-confidence frame arrives', async () => {
    const fixture = makeDeps({ sample: async (_window, emit, signal) => {
      countdown('official', [119, 118, 117], 0, emit)
      countdown('commentary', [119, 118, 117], 0, emit)
      expect(signal.completed).toBe(true)
      emit('official', { status: 'failed', reason: 'low-confidence' })
      expect(signal.completed).toBe(false)
    } })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it('does not accept stale captured readings merely because their results just arrived', async () => {
    const fixture = makeDeps({ now: () => 10000, readingClock: () => 10000, playbackState: healthyPlayback,
      sample: async (_window, emit, signal) => {
        countdown('official', [119, 118, 117], 0, emit)
        countdown('commentary', [119, 118, 117], 0, emit)
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it('expires a completion while waiting for the sample operation to resolve', async () => {
    let now = 1000
    const fixture = makeDeps({ now: () => now, sample: async (_window, emit, signal) => {
      countdown('official', [119, 118, 117], 0, emit)
      countdown('commentary', [119, 118, 117], 0, emit)
      expect(signal.completed).toBe(true)
      now += 601
      expect(signal.completed).toBe(false)
    } })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it.each([0, 550, 600, 601, -1, -5000, Number.NaN, Infinity, -Infinity])
    ('validates captured age %s ms in the reading clock epoch before accepting completion', async capturedAge => {
      let frameNow = 1000
      const valid = Number.isFinite(capturedAge) && capturedAge >= 0 && capturedAge <= 600
      const fixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
        playbackState: healthyPlayback, sample: async (_window, emit, signal) => {
          const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
            if (outcome.status === 'success') frameNow = outcome.reading.wallTime + capturedAge
            emit(role, outcome)
          }
          countdown('official', [119, 118, 117], 0, deliver)
          countdown('commentary', [119, 118, 117], 0, deliver)
          expect(signal.completed).toBe(valid)
          expect(signal.aborted).toBe(false)
        },
      })
      const result = await new AutoSyncController(fixture.deps).dryRun(applied)
      expect(result.phase).toBe(valid ? 'done' : 'failed')
      if (!valid) expect(result.failure?.kind).toBe('not-ready')
      expect(fixture.seeks).toEqual([])
    })

  it('includes time since delivery in captured age across unrelated clock epochs', async () => {
    let runNow = 1_800_000_000_000, frameNow = 1000
    const fixture = makeDeps({ now: () => runNow, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime + 550
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        runNow += 50
        expect(signal.completed).toBe(true)
        runNow++
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it.each([Number.NaN, Infinity, -Infinity])('rejects a late non-finite frame timestamp %s after completion', async wallTime => {
    let frameNow = 1000
    const fixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        emit('official', reading('1:57', 117, 102.066, wallTime))
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it.each([Number.NaN, Infinity, -Infinity])('rejects a late non-finite mediaTime %s after completion without poisoning baselines', async mediaTime => {
    let frameNow = 1000
    const fixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        emit('official', reading('1:57', 117, mediaTime, frameNow))
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it.each([Number.NaN, Infinity, -Infinity])('rejects a late non-finite confidence %s after completion without refreshing baseline', async confidence => {
    let frameNow = 1000
    const fixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        const base = reading('1:57', 117, 102.066, frameNow)
        emit('official', base.status === 'success' ? { status: 'success', reading: { ...base.reading, confidence } } : base)
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it('recovers cleanly after a transient non-finite timestamp frame while preserving media-gap detection', async () => {
    let frameNow = 1000
    const recoverFixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        emit('official', reading('1:57', 117, Number.NaN, frameNow))
        expect(signal.completed).toBe(false)
        deliver('official', reading('1:57', 117, 102.066, frameNow))
        expect(signal.completed).toBe(true)
      },
    })
    const recovered = await new AutoSyncController(recoverFixture.deps).dryRun(applied)
    expect(recovered.phase).toBe('done')

    frameNow = 1000
    const gapFixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        emit('official', reading('1:57', 117, Number.NaN, frameNow))
        expect(signal.completed).toBe(false)
        // Must compare against the pre-NaN baseline (102.033), so 120 triggers resetEvidence().
        deliver('official', reading('1:57', 117, 120, frameNow))
        expect(signal.completed).toBe(false)
      },
    })
    const gapped = await new AutoSyncController(gapFixture.deps).run(applied)
    expect(gapped.phase).toBe('failed')
    expect(gapFixture.seeks).toEqual([])
  })

  it.each(['reverse', 'skip', 'media-gap'] as const)('still resets common epoch when a non-finite wallTime frame carries a %s break', async kind => {
    let frameNow = 1000
    const fixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        const seconds = kind === 'reverse' ? 118 : kind === 'skip' ? 114 : 117
        const mediaTime = kind === 'media-gap' ? 120 : 102.066
        emit('official', reading(`1:${seconds - 60}`, seconds, mediaTime, Number.NaN))
        expect(signal.completed).toBe(false)
        // A single valid frame after the break must NOT reuse old jumps.
        deliver('official', reading('1:57', 117, 103, frameNow))
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.phase).toBe('failed')
    expect(fixture.seeks).toEqual([])
  })

  it('preserves evidence across a non-finite timestamp frame when estimateOptions.minConfidence exceeds jumpOptions.minConfidence', async () => {
    let frameNow = 1000
    const fixture = makeDeps({
      now: () => 1_800_000_000_000,
      readingClock: () => frameNow,
      estimateOptions: { minConfidence: 0.9 },
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        const mid = reading('1:57', 117, 102.066, Number.NaN)
        emit('official', mid.status === 'success' ? { status: 'success', reading: { ...mid.reading, confidence: 0.8 } } : mid)
        expect(signal.completed).toBe(false)
        deliver('official', reading('1:57', 117, 102.099, frameNow))
        expect(signal.completed).toBe(true)
      },
    })
    const result = await new AutoSyncController(fixture.deps, { jumpOptions: { minConfidence: 0.7 } }).dryRun(applied)
    expect(result.phase).toBe('done')
  })

  it('fails verification instead of confirming alignment when a late non-finite frame arrives during verify', async () => {
    let windows = 0
    let frameNow = 1000
    const fixture = makeDeps({
      now: () => 1_800_000_000_000,
      readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        windows++
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        if (windows > 1) {
          emit('official', reading('1:57', 117, 102.066, Number.NaN))
          expect(signal.completed).toBe(false)
        }
      },
    })
    const result = await new AutoSyncController(fixture.deps, { maxCorrectionPasses: 0 }).run(applied)
    expect(result.failure?.kind).toBe('verify-failed')
    expect(windows).toBe(2)
    expect(fixture.seeks).toEqual([])
  })

  it('rejects a late future frame timestamp instead of clamping its captured age to zero', async () => {
    let frameNow = 1000
    const fixture = makeDeps({ now: () => 1_800_000_000_000, readingClock: () => frameNow,
      sample: async (_window, emit, signal) => {
        const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
          if (outcome.status === 'success') frameNow = outcome.reading.wallTime
          emit(role, outcome)
        }
        countdown('official', [119, 118, 117], 0, deliver)
        countdown('commentary', [119, 118, 117], 0, deliver)
        expect(signal.completed).toBe(true)
        emit('official', reading('1:57', 117, 102.066, frameNow + 1))
        expect(signal.completed).toBe(false)
      },
    })
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.failure?.kind).toBe('not-ready')
    expect(fixture.seeks).toEqual([])
  })

  it('defaults the reading clock to now when frame and run timestamps share an epoch', async () => {
    let now = 1000
    const fixture = makeDeps({ now: () => now, sample: async (_window, emit, signal) => {
      const deliver = (role: SourceRole, outcome: RecognitionOutcome): void => {
        if (outcome.status === 'success') now = outcome.reading.wallTime
        emit(role, outcome)
      }
      countdown('official', [119, 118, 117], 0, deliver)
      countdown('commentary', [119, 118, 117], 0, deliver)
      expect(signal.completed).toBe(true)
    } })
    delete fixture.deps.readingClock
    const result = await new AutoSyncController(fixture.deps).dryRun(applied)
    expect(result.phase).toBe('done')
    expect(result.estimate?.officialEvents).toBe(2)
    expect(result.estimate?.commentaryEvents).toBe(2)
  })

  it('keeps the strict 0.2 second spread requirement for verification with a looser detection configuration', async () => {
    let windows = 0
    const fixture = makeDeps({ estimateOptions: { maxAnchorSpreadSeconds: 5 },
      sample: async (_window, emit, signal) => {
        windows++
        countdown('official', [119, 118, 117], 0, (role, outcome) => {
          if (windows > 1 && outcome.status === 'success' && outcome.reading.seconds === 117) {
            outcome = { ...outcome, reading: { ...outcome.reading, wallTime: outcome.reading.wallTime + 250 } }
          }
          emit(role, outcome)
        })
        countdown('commentary', [119, 118, 117], 0, emit)
        expect(signal.completed).toBe(windows === 1)
      },
    })
    const result = await new AutoSyncController(fixture.deps, { maxCorrectionPasses: 0 }).run(applied)
    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.failure?.message).toContain('画面倒计时不稳定')
    expect(windows).toBe(2)
  })

  it('requires at least two new jumps for verification even after a complete initial sample', async () => {
    let windows = 0
    const fixture = makeDeps({ sample: async (_window, emit, signal) => {
      windows++
      const values = windows === 1 ? [119, 118, 117] : [119, 118]
      countdown('official', values, 0, emit)
      countdown('commentary', values, 0, emit)
      expect(signal.completed).toBe(windows === 1)
    } })
    const result = await new AutoSyncController(fixture.deps, { maxCorrectionPasses: 0 }).run(applied)
    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.failure?.message).toContain('连续跳秒证据不足')
    expect(windows).toBe(2)
  })
})

describe('AutoSyncController', () => {
  it.each(['manual', 'silent'] as const)('uses the pair-holding seek only for %s runs', async mode => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5000 })
    const original = deps.seek
    const normal = vi.fn(original)
    const manual = vi.fn(original)
    deps.seek = normal
    deps.seekManual = manual
    const result = await new AutoSyncController(deps, { settleSeconds: 0 }).run(applied, mode)
    expect(result.phase).toBe('done')
    expect(manual).toHaveBeenCalledTimes(mode === 'manual' ? 1 : 0)
    expect(normal).toHaveBeenCalledTimes(mode === 'silent' ? 1 : 0)
  })

  it('also holds the pair for a manual verification correction', async () => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5000 })
    const original = deps.seek
    let first = true
    deps.seek = vi.fn(original)
    deps.seekManual = vi.fn((role, target) => {
      const landing = first ? target + .5 : target
      first = false
      return original(role, landing)
    })
    const result = await new AutoSyncController(deps, { settleSeconds: 0 }).run(applied)
    expect(result.phase).toBe('done')
    expect(deps.seekManual).toHaveBeenCalledTimes(2)
    expect(deps.seek).not.toHaveBeenCalled()
  })

  it('estimates and applies a rewind when the commentary source lags', async () => {
    // Commentary jumps 5s later on the wall clock -> commentary is behind -> rewind official.
    const { deps, seeks, positions } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('done')
    expect(result.applied).toBe(true)
    expect(result.estimate?.direction).toBe('official')
    expect(result.estimate?.totalOffsetSeconds).toBeCloseTo(5, 2)
    expect(seeks).toEqual([{ role: 'official', to: 495 }])
    expect(positions.official).toBe(495)
    expect(result.divergence).toBe(0)
    expect(controller.phase).toBe('done')
  })

  it('rewinds the commentary source when it runs ahead', async () => {
    const { deps, seeks } = makeDeps({}, { officialWallOffsetMs: 4_000 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.estimate?.direction).toBe('commentary')
    expect(result.estimate?.totalOffsetSeconds).toBeCloseTo(-4, 2)
    expect(seeks).toEqual([{ role: 'commentary', to: 496 }])
  })

  it('reports aligned sources without seeking', async () => {
    const { deps, seeks } = makeDeps()
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('done')
    expect(result.estimate?.direction).toBe('none')
    expect(seeks).toEqual([])
    expect(result.applied).toBe(true)
  })

  it('measures without seeking in dry-run mode', async () => {
    const { deps, seeks } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)

    const result = await controller.dryRun(applied)

    expect(result.dryRun).toBe(true)
    expect(result.applied).toBe(false)
    expect(result.plan?.seeks).toHaveLength(1)
    expect(seeks).toEqual([])
  })

  it('refuses to start when a source is not ready', async () => {
    const { deps } = makeDeps({
      snapshot: (role) =>
        role === 'commentary'
          ? null
          : {
              role,
              currentTime: 10,
              timebase: { kind: 'vod', duration: 100 },
              ready: true,
            },
    })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('failed')
    expect(result.failure).toMatchObject({ kind: 'not-ready', message: '解说尚未就绪' })
  })

  it('fails with no-samples when the window produced no frames', async () => {
    const { deps } = makeDeps({ sample: async () => {} })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.failure?.kind).toBe('no-samples')
    expect(result.samples).toEqual({ official: 0, commentary: 0 })
  })

  it('surfaces the estimator rejection reason and its Chinese text', async () => {
    // Only the official source produces jumps.
    const { deps } = makeDeps({
      sample: async (_windowMs, onOutcome) => {
        countdown('official', [119, 118, 117], 0, onOutcome)
        onOutcome('commentary', { status: 'failed', reason: 'low-confidence' })
      },
    })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.failure).toMatchObject({
      kind: 'rejected',
      reason: 'no-commentary-jump',
      message: '没读到解说的倒计时',
    })
    expect(result.samples.commentary).toBe(1)
    expect(result.jumps.official).toBeGreaterThan(0)
  })

  it('fails when a seek is not confirmed', async () => {
    const { deps } = makeDeps({ seek: async () => false }, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.failure).toMatchObject({ kind: 'seek-failed', message: '画面未能跳转' })
    expect(result.plan).not.toBeNull()
  })

  it('fails verification when the source lands outside tolerance', async () => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5_000, seekShortfall: 1.2 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.applied).toBe(true)
    expect(result.divergence).toBeCloseTo(1.2, 2)
  })

  it('rejects a persistent 0.3s landing error under the tighter visual verification gate', async () => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5_000, seekShortfall: 0.3 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('failed')
    expect(result.divergence).toBeCloseTo(0.3, 2)
  })

  it('does not count the settle delay elapsing on playing sources as divergence', async () => {
    // Verification runs after a settle delay, so by then both elements have advanced.
    // Measured per source that reads as a ~0.5s error on each and fails the gate; the
    // sources are in fact exactly as far apart as the plan asked.
    const { deps, positions } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const advancing: AutoSyncDeps = {
      ...deps,
      sleep: async () => {
        positions.official += 0.5
        positions.commentary += 0.5
      },
    }
    const controller = new AutoSyncController(advancing)

    const result = await controller.run(applied)

    expect(result.phase).toBe('done')
    expect(result.divergence).toBe(0)
    expect(positions).toEqual({ official: 495.5, commentary: 500.5 })
  })

  it('still catches a one-sided jump while both sources are playing', async () => {
    // Only the untouched side lurching counts: an ad break or a stall on the commentary
    // element moves it relative to the official one, which is exactly the failure the
    // gate exists to catch.
    const { deps, positions } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const lurching: AutoSyncDeps = {
      ...deps,
      sleep: async () => {
        positions.official += 0.5
        positions.commentary += 1.4
      },
    }
    const controller = new AutoSyncController(lurching)

    const result = await controller.run(applied)

    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.divergence).toBeCloseTo(0.9, 2)
  })

  it('cancels an in-flight run and revokes auto-apply authorization', async () => {
    const { promise: gate, release } = deferred()
    const { deps, seeks } = makeDeps(
      {
        sample: async (_windowMs, onOutcome) => {
          countdown('official', [119, 118, 117], 0, onOutcome)
          countdown('commentary', [119, 118, 117], 5_000, onOutcome)
          await gate
        },
      },
      { commentaryWallOffsetMs: 5_000 },
    )
    const controller = new AutoSyncController(deps)

    const pending = controller.run(applied)
    controller.cancel()
    release()
    const result = await pending

    expect(result.failure?.kind).toBe('cancelled')
    expect(seeks).toEqual([])
    expect(controller.autoApplyAuthorized).toBe(false)
  })

  it('blocks apply runs while authorization is revoked and allows dry runs', async () => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)
    controller.cancel()

    const blocked = await controller.run(applied)
    expect(blocked.failure).toMatchObject({
      kind: 'unauthorized',
      message: '请点击「自动对齐」恢复',
    })

    const measured = await controller.dryRun(applied)
    expect(measured.phase).toBe('done')

    controller.authorize()
    const allowed = await controller.run(applied)
    expect(allowed.phase).toBe('done')
  })

  it('rejects a second concurrent run', async () => {
    const { promise: gate, release } = deferred()
    const { deps } = makeDeps({
      sample: async (_windowMs, onOutcome) => {
        countdown('official', [119, 118, 117], 0, onOutcome)
        countdown('commentary', [119, 118, 117], 0, onOutcome)
        await gate
      },
    })
    const controller = new AutoSyncController(deps)

    const first = controller.run(applied)
    const second = await controller.run(applied)
    expect(second.failure).toMatchObject({ kind: 'cancelled', message: '正在自动对齐' })
    expect(controller.isRunning).toBe(true)
    expect((await controller.run(applied)).failure?.kind).toBe('cancelled')

    release()
    expect((await first).phase).toBe('done')
  })

  it('carries the already-applied rewind into the estimate', async () => {
    // Official already rewound 5s and the streams now line up: total offset stays 5.
    const { deps, seeks } = makeDeps()
    const controller = new AutoSyncController(deps)

    const result = await controller.run({ official: 5, commentary: 0 })

    expect(result.estimate?.residualSeconds).toBeCloseTo(0, 2)
    expect(result.estimate?.totalOffsetSeconds).toBeCloseTo(5, 2)
    // Nothing to move: the rewind it should carry equals the rewind it carries.
    expect(seeks).toEqual([])
  })

  it('emits phase transitions in order', async () => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)
    const phases: string[] = []
    controller.onPhaseChange((phase) => phases.push(phase))

    await controller.run(applied)

    expect(phases).toEqual(['sampling', 'estimating', 'applying', 'verifying', 'done'])
  })

  it('reports a failed phase to subscribers', async () => {
    const { deps } = makeDeps({ sample: async () => {} })
    const controller = new AutoSyncController(deps)
    const phases: string[] = []
    const unsubscribe = controller.onPhaseChange((phase) => phases.push(phase))

    await controller.run(applied)
    expect(phases).toEqual(['sampling', 'failed'])

    unsubscribe()
    await controller.run(applied)
    expect(phases).toEqual(['sampling', 'failed'])
  })

  it('turns a thrown dependency error into a failure result', async () => {
    const { deps } = makeDeps({
      sample: async () => {
        throw new Error('worker 已退出')
      },
    })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.failure).toMatchObject({ kind: 'seek-failed', message: 'worker 已退出' })
    expect(controller.isRunning).toBe(false)
  })

  it('runs the scheduler on its interval and skips while unauthorized', async () => {
    vi.useFakeTimers()
    try {
      const { deps } = makeDeps()
      const controller = new AutoSyncController(deps, { schedulerIntervalSeconds: 30 })
      const runs = vi.spyOn(controller, 'run')

      controller.startScheduler(() => applied)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(runs).toHaveBeenCalledTimes(1)
      expect(runs).toHaveBeenCalledWith(applied, 'silent')

      controller.cancel()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs).toHaveBeenCalledTimes(1)

      controller.authorize()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(runs).toHaveBeenCalledTimes(2)

      controller.stopScheduler()
      await vi.advanceTimersByTimeAsync(90_000)
      expect(runs).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the scheduler and clears listeners on dispose', async () => {
    vi.useFakeTimers()
    try {
      const { deps } = makeDeps()
      const controller = new AutoSyncController(deps, { schedulerIntervalSeconds: 5 })
      const runs = vi.spyOn(controller, 'run')
      const seen: string[] = []
      controller.onPhaseChange((phase) => seen.push(phase))

      controller.startScheduler(() => applied)
      controller.dispose()
      await vi.advanceTimersByTimeAsync(20_000)

      expect(runs).not.toHaveBeenCalled()
      expect(seen).toEqual([])
      // dispose must not revoke authorization; it is not user intent.
      expect(controller.autoApplyAuthorized).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the last result available for the status panel', async () => {
    const { deps } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)
    expect(controller.result).toBeNull()

    await controller.run(applied)

    expect(controller.result?.phase).toBe('done')
    expect(controller.result?.finishedAt).toBe(1_000)
    expect(controller.result?.jumps.official).toBeGreaterThan(0)
  })
})

describe('AutoSyncController.configure', () => {
  it('applies a new detection window to the next run', async () => {
    const windows: number[] = []
    const { deps } = makeDeps({
      sample: async (windowMs, onOutcome) => {
        windows.push(windowMs)
        countdown('official', [119, 118, 117], 0, onOutcome)
        countdown('commentary', [119, 118, 117], 0, onOutcome)
      },
    })
    const controller = new AutoSyncController(deps, { detectWindowSeconds: 3 })

    await controller.run(applied)
    controller.configure({ detectWindowSeconds: 2 })
    await controller.run(applied)

    expect(windows).toEqual([3_000, 4_000, 2_000, 4_000])
  })

  it('merges the patch instead of replacing the whole option set', async () => {
    const windows: number[] = []
    const { deps } = makeDeps({
      sample: async (windowMs, onOutcome) => {
        windows.push(windowMs)
        countdown('official', [119, 118, 117], 0, onOutcome)
        countdown('commentary', [119, 118, 117], 0, onOutcome)
      },
    })
    const controller = new AutoSyncController(deps, {
      detectWindowSeconds: 2,
      maxDivergenceSeconds: 0.35,
    })

    // Touching only the interval must leave the window and the tolerance alone.
    controller.configure({ schedulerIntervalSeconds: 15 })
    const result = await controller.run(applied)

    expect(windows).toEqual([2_000, 4_000])
    expect(result.phase).toBe('done')
  })

  it('rebuilds a running scheduler so the new interval takes effect at once', async () => {
    vi.useFakeTimers()
    try {
      const { deps } = makeDeps()
      const controller = new AutoSyncController(deps, { schedulerIntervalSeconds: 60 })
      const runs = vi.spyOn(controller, 'run')

      controller.startScheduler(() => applied)
      controller.configure({ schedulerIntervalSeconds: 15 }, () => applied)

      // `setInterval` captured 60s at creation; without the rebuild nothing fires here.
      await vi.advanceTimersByTimeAsync(15_000)
      expect(runs).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(15_000)
      expect(runs).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the old interval in place when no applied getter is supplied', async () => {
    vi.useFakeTimers()
    try {
      const { deps } = makeDeps()
      const controller = new AutoSyncController(deps, { schedulerIntervalSeconds: 60 })
      const runs = vi.spyOn(controller, 'run')

      controller.startScheduler(() => applied)
      // The rebuild needs a rewind getter to hand the next run; without one the
      // controller keeps the timer it already has rather than dropping the schedule.
      controller.configure({ schedulerIntervalSeconds: 15 })

      await vi.advanceTimersByTimeAsync(15_000)
      expect(runs).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(45_000)
      expect(runs).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start a stopped scheduler', async () => {
    vi.useFakeTimers()
    try {
      const { deps } = makeDeps()
      const controller = new AutoSyncController(deps, { schedulerIntervalSeconds: 15 })
      const runs = vi.spyOn(controller, 'run')

      // Automatic sync is off; a settings change must not switch it on behind the user.
      controller.configure({ schedulerIntervalSeconds: 15 }, () => applied)
      await vi.advanceTimersByTimeAsync(60_000)

      expect(runs).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AutoSyncController profile guard', () => {
  it('refuses to spend a detection window without a taught profile', async () => {
    let sampled = false
    const { deps, seeks } = makeDeps(
      {
        hasProfile: () => false,
        sample: async (_windowMs, onOutcome) => {
          sampled = true
          countdown('official', [119, 118, 117], 0, onOutcome)
          countdown('commentary', [119, 118, 117], 5_000, onOutcome)
        },
      },
      { commentaryWallOffsetMs: 5_000 },
    )
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('failed')
    expect(result.failure).toMatchObject({
      kind: 'not-ready',
      message: '倒计时识别尚未就绪，请等待识别完成后重试',
    })
    // The point of the guard: no window spent, no seek issued, nothing blamed on the picture.
    expect(sampled).toBe(false)
    expect(seeks).toEqual([])
    expect(controller.isRunning).toBe(false)
  })

  it('blocks a dry run too, which would otherwise report an empty window', async () => {
    const { deps } = makeDeps({ hasProfile: () => false })
    const controller = new AutoSyncController(deps)

    const result = await controller.dryRun(applied)

    expect(result.failure?.kind).toBe('not-ready')
    expect(result.samples).toEqual({ official: 0, commentary: 0 })
  })

  it('runs normally once a profile is present', async () => {
    const { deps, seeks } = makeDeps({ hasProfile: () => true }, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('done')
    expect(seeks).toEqual([{ role: 'official', to: 495 }])
  })

  it('runs when the caller supplies no profile check at all', async () => {
    // `hasProfile` is optional; omitting it must not read as "no profile".
    const { deps, seeks } = makeDeps({}, { commentaryWallOffsetMs: 5_000 })
    const controller = new AutoSyncController(deps)

    const result = await controller.run(applied)

    expect(result.phase).toBe('done')
    expect(seeks).toEqual([{ role: 'official', to: 495 }])
  })
})

describe('AutoSyncController rate correction', () => {
  function rateDeps(residual: number): ReturnType<typeof makeDeps> & {
    rates: Positions
    changes: Array<{ role: SourceRole; rate: number }>
    rewinds: AppliedRewind[]
    advanceMono: (ms: number) => void
  } {
    const fixture = makeDeps({}, { commentaryWallOffsetMs: residual * 1000 })
    const rates: Positions = { official: 1, commentary: 1 }
    const changes: Array<{ role: SourceRole; rate: number }> = []
    const rewinds: AppliedRewind[] = []
    let monoClock = 1_000
    fixture.deps.monotonicNow = () => monoClock
    fixture.deps.setPlaybackRate = (role, rate) => {
      rates[role] = rate
      changes.push({ role, rate })
    }
    fixture.deps.onAppliedRewind = (rewind) => rewinds.push(rewind)
    fixture.deps.sleep = async (ms) => {
      monoClock += ms
      fixture.positions.official += ms / 1000 * rates.official
      fixture.positions.commentary += ms / 1000 * rates.commentary
    }
    return { ...fixture, rates, changes, rewinds, advanceMono: (ms: number) => { monoClock += ms } }
  }

  it.each([1.99, 1.5, 0.5, -0.5, -1.99])('silently converges from %s seconds using actual media progress without seeking', async (residual) => {
    const fixture = rateDeps(residual)
    const controller = new AutoSyncController(fixture.deps)
    const result = await controller.run(applied, 'silent')

    expect(result.phase).toBe('done')
    expect(result.divergence).toBeLessThanOrEqual(0.1)
    expect(fixture.seeks).toEqual([])
    expect(fixture.rates).toEqual({ official: 1, commentary: 1 })
    expect(fixture.changes.some((change) => change.rate < 1)).toBe(true)
    expect(fixture.changes.every((change) => change.rate >= 0.95 && change.rate <= 1.05)).toBe(true)
    const rewind = result.appliedRewind!
    expect(rewind.official - rewind.commentary).toBeCloseTo(residual, 0)
    expect(fixture.rewinds.at(-1)).toEqual(rewind)
  })

  it('does not nudge a measured residual already inside the deadband', async () => {
    const fixture = rateDeps(0.09)
    const result = await new AutoSyncController(fixture.deps).run(applied, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.changes.every((change) => change.rate === 1)).toBe(true)
    expect(fixture.seeks).toEqual([])
    expect(result.appliedRewind).toEqual(applied)
  })

  it('seeks above the configured threshold and never starts a rate nudge', async () => {
    const fixture = rateDeps(0.6)
    const result = await new AutoSyncController(fixture.deps, { seekThresholdSeconds: 0.5 }).run(applied, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.seeks).toEqual([{ role: 'official', to: 499.4 }])
    expect(fixture.changes.every((change) => change.rate === 1)).toBe(true)
  })

  it('accelerates the lagging carried side to drain rewind headroom instead of slowing forever', async () => {
    const fixture = rateDeps(-0.5)
    const result = await new AutoSyncController(fixture.deps).run({ official: 5, commentary: 0 }, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.changes.some((change) => change.role === 'official' && change.rate > 1)).toBe(true)
    expect(result.appliedRewind?.official).toBeGreaterThanOrEqual(4.4)
    expect(result.appliedRewind?.official).toBeLessThanOrEqual(4.65)
    expect(result.appliedRewind?.commentary).toBe(0)
    expect(fixture.seeks).toEqual([])
  })

  it('drains shared positive lag on both roles by accelerating the lagging side', async () => {
    const fixture = rateDeps(0.5)
    const result = await new AutoSyncController(fixture.deps).run({ official: 5, commentary: 2 }, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.changes.some((change) => change.role === 'commentary' && change.rate > 1)).toBe(true)
    expect(result.appliedRewind?.official).toBe(5)
    expect(result.appliedRewind?.commentary).toBeLessThan(1.65)
    expect(fixture.seeks).toEqual([])
  })

  it('falls back to slowing the leading side when the lagging live stream has no forward headroom', async () => {
    const fixture = rateDeps(-0.5)
    fixture.deps.snapshot = (role) => ({
      role,
      currentTime: fixture.positions[role],
      ready: true,
      timebase: role === 'official'
        ? { kind: 'live', seekableStart: 400, seekableEnd: 503 }
        : { kind: 'vod', duration: 3_600 },
    })
    fixture.deps.liveCeiling = (role) => (role === 'official' ? 500 : null)
    const result = await new AutoSyncController(fixture.deps).run({ official: 5, commentary: 0 }, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.changes.some((change) => change.role === 'commentary' && change.rate < 1)).toBe(true)
    expect(fixture.changes.every((change) => change.role !== 'official' || change.rate === 1)).toBe(true)
    expect(result.appliedRewind?.official).toBe(5)
    expect(result.appliedRewind?.commentary).toBeGreaterThanOrEqual(0.4)
  })

  it('skips redundant silent re-verification when already aligned so a static screen does not flip done to failed', async () => {
    let calls = 0
    const fixture = rateDeps(0)
    fixture.deps.measureFrames = async (request) => {
      calls += 1
      if (calls === 1) {
        return {
          samples: { official: 24, commentary: 24 },
          estimate: {
            status: 'ok',
            residualSeconds: 0.04,
            totalOffsetSeconds: request.appliedOffsetSeconds + 0.04,
            direction: 'none',
            rewindSeconds: 0,
            confidence: 0.95,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 24,
            commentaryEvents: 24,
          },
        }
      }
      return { samples: { official: 0, commentary: 0 }, message: '画面静止，无法匹配' }
    }
    const result = await new AutoSyncController(fixture.deps).run(applied, 'silent')
    expect(result.phase).toBe('done')
    expect(result.failure).toBeNull()
    expect(calls).toBe(1)
  })

  it('fails a stalled pair instead of inferring convergence from elapsed time', async () => {
    const fixture = rateDeps(0.5)
    fixture.deps.sleep = async (ms) => { fixture.advanceMono(ms) }
    const result = await new AutoSyncController(fixture.deps, { rateTimeoutSeconds: 0.2 }).run(applied, 'silent')
    expect(result.failure?.kind).toBe('verify-failed')
    expect(result.divergence).toBe(0.5)
    expect(result.appliedRewind).toEqual(applied)
    expect(fixture.rates).toEqual({ official: 1, commentary: 1 })
    expect(fixture.seeks).toEqual([])
  })

  it.each(['cancel', 'dispose'] as const)('restores both rates immediately on %s and retains partial progress', async (action) => {
    const fixture = rateDeps(0.5)
    const gate = deferred()
    fixture.deps.sleep = async (ms) => {
      fixture.advanceMono(ms)
      fixture.positions.official += ms / 1000 * fixture.rates.official
      fixture.positions.commentary += ms / 1000 * fixture.rates.commentary
      await gate.promise
    }
    const controller = new AutoSyncController(fixture.deps)
    const pending = controller.run(applied, 'silent')
    // Sampling resolves asynchronously before the first nudge poll.
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(fixture.rates.official).toBe(0.95)
    if (action === 'dispose') controller.dispose()
    else controller.cancel(false)
    expect(fixture.rates).toEqual({ official: 1, commentary: 1 })
    gate.release()
    const result = await pending
    expect(result.failure?.kind).toBe('cancelled')
    expect(result.appliedRewind?.official).toBeCloseTo(0.005, 3)
    expect(fixture.rewinds.at(-1)).toEqual(result.appliedRewind)
  })

  it('restores rates when a dependency fails while correcting', async () => {
    const fixture = rateDeps(0.5)
    fixture.deps.sleep = async () => { throw new Error('media disconnected') }
    const result = await new AutoSyncController(fixture.deps).run(applied, 'silent')
    expect(result.failure?.message).toBe('media disconnected')
    expect(fixture.rates).toEqual({ official: 1, commentary: 1 })
  })

  it('hands over to seek if actual source drift grows above the threshold', async () => {
    const fixture = rateDeps(0.5)
    let drifted = false
    fixture.deps.sleep = async (ms) => {
      fixture.advanceMono(ms)
      fixture.positions.official += ms / 1000 * fixture.rates.official
      fixture.positions.commentary += ms / 1000 * fixture.rates.commentary
      if (!drifted) {
        fixture.positions.official += 2
        drifted = true
      }
    }
    const result = await new AutoSyncController(fixture.deps).run(applied, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.seeks.length).toBeGreaterThan(0)
    expect(fixture.rates).toEqual({ official: 1, commentary: 1 })
    expect(result.appliedRewind!.official - result.appliedRewind!.commentary).toBeCloseTo(0.5, 2)
  })

  it.each(['manual', 'silent'] as const)('falls back to seek in %s mode when rate control is unavailable', async mode => {
    const fixture = makeDeps({}, { commentaryWallOffsetMs: 500 })
    const result = await new AutoSyncController(fixture.deps).run(applied, mode)
    expect(result.phase).toBe('done')
    expect(fixture.seeks).toEqual([{ role: 'official', to: 499.5 }])
  })

  it.each([2, 2.01, -2, -2.01])('silently seeks at %s seconds even with an old wider setting', async residual => {
    const fixture = rateDeps(residual)
    const result = await new AutoSyncController(fixture.deps, { seekThresholdSeconds: 5 }).run(applied, 'silent')
    expect(result.phase).toBe('done')
    expect(fixture.seeks).toEqual([{ role: residual > 0 ? 'official' : 'commentary', to: 500 - Math.abs(residual) }])
    expect(fixture.changes.every(change => change.rate === 1)).toBe(true)
    expect(result.appliedRewind![residual > 0 ? 'official' : 'commentary']).toBe(Math.abs(residual))
  })

  it.each([0.2, 0.5, 1.9, -0.2, -0.5, -1.9])('manually seeks at %s seconds without changing speed', async residual => {
    const fixture = rateDeps(residual)
    const result = await new AutoSyncController(fixture.deps, { seekThresholdSeconds: 5 }).run(applied)
    expect(result.phase).toBe('done')
    expect(fixture.seeks).toEqual([{ role: residual > 0 ? 'official' : 'commentary', to: 500 - Math.abs(residual) }])
    expect(fixture.changes.every(change => change.rate === 1)).toBe(true)
  })

  it('does not seek a manually measured residual already inside the verification tolerance', async () => {
    const fixture = rateDeps(0.12)
    const result = await new AutoSyncController(fixture.deps).run(applied)
    expect(result.phase).toBe('done')
    expect(fixture.seeks).toEqual([])
    expect(fixture.changes.every(change => change.rate === 1)).toBe(true)
  })

  it('nudges at or below 0.5 s and seeks strictly above 0.5 s when seekThresholdSeconds is 0.5', async () => {
    const atThreshold = rateDeps(0.5)
    const atResult = await new AutoSyncController(atThreshold.deps, { seekThresholdSeconds: 0.5 }).run(applied, 'silent')
    expect(atResult.phase).toBe('done')
    expect(atThreshold.seeks).toEqual([])
    expect(atThreshold.changes.some(change => change.rate < 1)).toBe(true)

    const aboveThreshold = rateDeps(0.51)
    const aboveResult = await new AutoSyncController(aboveThreshold.deps, { seekThresholdSeconds: 0.5 }).run(applied, 'silent')
    expect(aboveResult.phase).toBe('done')
    expect(aboveThreshold.seeks).toEqual([{ role: 'official', to: 499.49 }])
    expect(aboveThreshold.changes.every(change => change.rate === 1)).toBe(true)
  })

  it('converges silent roles in ~2 s (0.5 s) and ~4 s (1.0 s) using [0.75, 1.25] while narrowing immediately on unmute', async () => {
    // 1. Silent official (0.5 s) -> 0.75x and converges within ~2 s.
    let monoStart = 0
    let monoEnd = 0
    const silentHalf = rateDeps(0.5)
    let nowHalf = 1_000
    silentHalf.deps.monotonicNow = () => nowHalf
    silentHalf.deps.sleep = async ms => {
      nowHalf += ms
      silentHalf.positions.official += (ms / 1000) * silentHalf.rates.official
      silentHalf.positions.commentary += (ms / 1000) * silentHalf.rates.commentary
    }
    silentHalf.deps.isRoleSilent = role => role === 'official'
    silentHalf.deps.onRateNudgeChange = nudging => {
      if (nudging) monoStart = nowHalf
      else monoEnd = nowHalf
    }
    const resHalf = await new AutoSyncController(silentHalf.deps, { seekThresholdSeconds: 0.5 }).run(applied, 'silent')
    expect(resHalf.phase).toBe('done')
    expect(silentHalf.seeks).toEqual([])
    expect(silentHalf.changes.some(c => c.role === 'official' && c.rate === 0.75)).toBe(true)
    expect(silentHalf.changes.every(c => c.rate >= 0.75 && c.rate <= 1.25)).toBe(true)
    expect(monoStart).toBeGreaterThan(0)
    expect(monoEnd - monoStart).toBeGreaterThan(0)
    expect(monoEnd - monoStart).toBeLessThanOrEqual(2_400)

    // Non-finite seekThresholdSeconds passed to controller fails closed to seek instead of nudging.
    const invalidThreshold = rateDeps(0.3)
    const resInvalidThreshold = await new AutoSyncController(
      invalidThreshold.deps,
      { seekThresholdSeconds: Number.NaN },
    ).run(applied, 'silent')
    expect(resInvalidThreshold.phase).toBe('done')
    expect(invalidThreshold.seeks).toHaveLength(1)
    expect(invalidThreshold.changes.every(c => c.rate === 1)).toBe(true)

    // 2. Silent official (1.0 s with 1.0 s threshold) -> converges within <= 4.2 s of nudging.
    const silentOne = rateDeps(1.0)
    let nowOne = 1_000
    let nudgeStarted = 0
    let nudgeEnded = 0
    silentOne.deps.monotonicNow = () => nowOne
    silentOne.deps.sleep = async ms => {
      nowOne += ms
      silentOne.positions.official += (ms / 1000) * silentOne.rates.official
      silentOne.positions.commentary += (ms / 1000) * silentOne.rates.commentary
    }
    silentOne.deps.isRoleSilent = role => role === 'official'
    silentOne.deps.onRateNudgeChange = nudging => {
      if (nudging) nudgeStarted = nowOne
      else nudgeEnded = nowOne
    }
    const resOne = await new AutoSyncController(silentOne.deps, { seekThresholdSeconds: 1.0 }).run(applied, 'silent')
    expect(resOne.phase).toBe('done')
    expect(silentOne.changes.some(c => c.role === 'official' && c.rate === 0.75)).toBe(true)
    expect(nudgeEnded - nudgeStarted).toBeLessThanOrEqual(4_200)

    // 3. Mid-nudge unmute switches rate bounds immediately back into [0.95, 1.05].
    const unmuted = rateDeps(1.0)
    let silentOfficial = true
    let polls = 0
    const ratesAfterUnmute: number[] = []
    unmuted.deps.isRoleSilent = role => role === 'official' && silentOfficial
    const origSleep = unmuted.deps.sleep!
    unmuted.deps.sleep = async ms => {
      if (unmuted.rates.official !== 1) {
        polls += 1
        if (polls === 2) silentOfficial = false
        else if (polls > 2) ratesAfterUnmute.push(unmuted.rates.official)
      }
      await origSleep(ms)
    }
    const resUnmuted = await new AutoSyncController(unmuted.deps, { seekThresholdSeconds: 1.0 }).run(applied, 'silent')
    expect(resUnmuted.phase).toBe('done')
    expect(unmuted.changes.some(c => c.role === 'official' && c.rate === 0.75)).toBe(true)
    expect(ratesAfterUnmute.length).toBeGreaterThan(0)
    expect(ratesAfterUnmute.every(r => r >= 0.95 && r <= 1.05)).toBe(true)
  })
})

describe('AutoSyncController buffer limits', () => {
  it('derives the next seek from current media time after an earlier seek buffered', async () => {
    const fixture = makeDeps({}, { officialWallOffsetMs: 10_000 })
    fixture.deps.seek = async (role, target) => {
      fixture.seeks.push({ role, to: target })
      fixture.positions[role] = target
      fixture.positions.official += 0.5
      fixture.positions.commentary += 0.5
      return true
    }
    const result = await new AutoSyncController(fixture.deps).run({ official: 5, commentary: 0 })
    expect(result.phase).toBe('done')
    expect(result.divergence).toBe(0)
    expect(result.appliedRewind).toEqual({ official: 0, commentary: 5 })
    expect(fixture.seeks).toEqual([{ role: 'official', to: 505 }, { role: 'commentary', to: 495.5 }])
  })

  it('reports a partial clamped seek as failure and retains its actual rewind', async () => {
    const fixture = makeDeps({}, { commentaryWallOffsetMs: 5_000, positions: { official: 2, commentary: 2 } })
    const rewinds: AppliedRewind[] = []
    fixture.deps.onAppliedRewind = (rewind) => rewinds.push(rewind)
    const result = await new AutoSyncController(fixture.deps).run(applied)

    expect(result.phase).toBe('failed')
    expect(result.failure?.kind).toBe('buffer-limit')
    expect(result.applied).toBe(true)
    expect(result.plan?.effectiveOffset).toBe(2)
    expect(result.appliedRewind).toEqual({ official: 2, commentary: 0 })
    expect(rewinds.at(-1)).toEqual(result.appliedRewind)
    expect(fixture.positions.official).toBe(0)
  })
})
