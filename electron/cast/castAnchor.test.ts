import { describe, expect, it } from 'vitest'
import type { BufferRoleSnapshot } from '../bufferManager'
import {
  createOriginTracker,
  evaluateAnchorDrift,
  measureElapsedFromOrigin,
  observeOriginSnapshot,
  planCastAlignment,
  type CastRoleAnchor,
} from './castAnchor'

function makeSnapshot(
  role: 'official' | 'commentary',
  generation: string,
  durations: number[],
  startSeq = 10,
  discontinuities: number[] = [],
): BufferRoleSnapshot {
  return {
    role,
    generation,
    directory: `/tmp/${role}`,
    nextSequence: startSeq + durations.length,
    removedDiscontinuities: 0,
    segments: durations.map((duration, index) => ({
      sequence: startSeq + index,
      uri: `segment_0_${String(startSeq + index).padStart(9, '0')}.ts`,
      duration,
      discontinuity: discontinuities.includes(startSeq + index),
    })),
  }
}

describe('castAnchor', () => {
  it('computes positive -itsoffset directly when video offset exceeds audio offset', () => {
    const videoSnap = makeSnapshot('official', 'gen-v', [2, 2, 2, 2], 10)
    const audioSnap = makeSnapshot('commentary', 'gen-a', [2, 2, 2, 2], 20)
    const videoAnchor: CastRoleAnchor = { generation: 'gen-v', sequence: 11, inSegmentOffset: 1.62, cc: 0 }
    const audioAnchor: CastRoleAnchor = { generation: 'gen-a', sequence: 22, inSegmentOffset: 0.25, cc: 0 }

    const result = planCastAlignment(videoSnap, audioSnap, videoAnchor, audioAnchor)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan).toMatchObject({
      videoStartSequence: 11,
      audioStartSequence: 22,
      audioItsoffsetSeconds: 1.37,
      expectedDeltaSeconds: 1.37,
      strategyUsed: 'direct',
    })
  })

  it('advances audio start segment by default when raw delta is negative and next segment is continuous', () => {
    const videoSnap = makeSnapshot('official', 'gen-v', [2, 2, 2, 2], 10)
    const audioSnap = makeSnapshot('commentary', 'gen-a', [2.04, 2.0, 2.0, 2.0], 20)
    const videoAnchor: CastRoleAnchor = { generation: 'gen-v', sequence: 11, inSegmentOffset: 0.25, cc: 0 }
    const audioAnchor: CastRoleAnchor = { generation: 'gen-a', sequence: 20, inSegmentOffset: 1.62, cc: 0 }

    const result = planCastAlignment(videoSnap, audioSnap, videoAnchor, audioAnchor, {
      negativeOffsetStrategy: 'advance-audio-segment',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan).toMatchObject({
      videoStartSequence: 11,
      audioStartSequence: 21,
      // 0.25 + (2.04 - 1.62) = 0.67
      audioItsoffsetSeconds: 0.67,
      expectedDeltaSeconds: 0.67,
      strategyUsed: 'advance-audio-segment',
    })
  })

  it('falls back to direct negative -itsoffset when next audio segment has a discontinuity or is not yet sealed', () => {
    const videoSnap = makeSnapshot('official', 'gen-v', [2, 2], 10)
    const audioSnap = makeSnapshot('commentary', 'gen-a', [2, 2], 20, [21])
    const videoAnchor: CastRoleAnchor = { generation: 'gen-v', sequence: 10, inSegmentOffset: 0.25, cc: 0 }
    const audioAnchor: CastRoleAnchor = { generation: 'gen-a', sequence: 20, inSegmentOffset: 1.62, cc: 0 }

    const result = planCastAlignment(videoSnap, audioSnap, videoAnchor, audioAnchor, {
      negativeOffsetStrategy: 'advance-audio-segment',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan).toMatchObject({
      videoStartSequence: 10,
      audioStartSequence: 20,
      audioItsoffsetSeconds: -1.37,
      strategyUsed: 'direct',
    })
  })

  it('keeps direct negative -itsoffset when requested explicitly', () => {
    const videoSnap = makeSnapshot('official', 'gen-v', [2, 2], 10)
    const audioSnap = makeSnapshot('commentary', 'gen-a', [2, 2], 20)
    const videoAnchor: CastRoleAnchor = { generation: 'gen-v', sequence: 10, inSegmentOffset: 0.25, cc: 0 }
    const audioAnchor: CastRoleAnchor = { generation: 'gen-a', sequence: 20, inSegmentOffset: 1.62, cc: 0 }

    const result = planCastAlignment(videoSnap, audioSnap, videoAnchor, audioAnchor, {
      negativeOffsetStrategy: 'direct',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.audioStartSequence).toBe(20)
    expect(result.plan.audioItsoffsetSeconds).toBe(-1.37)
  })

  it('rejects mismatched generation or evicted segment', () => {
    const videoSnap = makeSnapshot('official', 'gen-v2', [2, 2], 10)
    const audioSnap = makeSnapshot('commentary', 'gen-a', [2, 2], 20)
    expect(planCastAlignment(
      videoSnap,
      audioSnap,
      { generation: 'gen-v1', sequence: 10, inSegmentOffset: 0.5, cc: 0 },
      { generation: 'gen-a', sequence: 20, inSegmentOffset: 0.5, cc: 0 },
    )).toEqual({ ok: false, reason: 'generation-mismatch' })

    expect(planCastAlignment(
      videoSnap,
      audioSnap,
      { generation: 'gen-v2', sequence: 9, inSegmentOffset: 0.5, cc: 0 },
      { generation: 'gen-a', sequence: 20, inSegmentOffset: 0.5, cc: 0 },
    )).toEqual({ ok: false, reason: 'segment-not-found' })
  })

  it('evaluates anchor drift across segment boundaries and triggers rebuild only past threshold or on discontinuity/generation change', () => {
    const videoSnap = makeSnapshot('official', 'gen-v', [2, 2, 2, 2, 2], 10)
    const audioSnap = makeSnapshot('commentary', 'gen-a', [2, 2, 2, 2, 2], 20)
    const planRes = planCastAlignment(
      videoSnap,
      audioSnap,
      { generation: 'gen-v', sequence: 10, inSegmentOffset: 1.2, cc: 0 },
      { generation: 'gen-a', sequence: 20, inSegmentOffset: 0.4, cc: 0 },
    )
    expect(planRes.ok).toBe(true)
    if (!planRes.ok) return

    // Both advanced by 4.1s -> drift ~ 0
    expect(evaluateAnchorDrift(
      planRes.plan,
      videoSnap,
      audioSnap,
      { generation: 'gen-v', sequence: 12, inSegmentOffset: 1.3, cc: 0 },
      { generation: 'gen-a', sequence: 22, inSegmentOffset: 0.5, cc: 0 },
      0.25,
    )).toEqual({ rebuild: false, driftSeconds: 0 })

    // Official rewound by 0.6s -> drift = -0.6s -> rebuild
    expect(evaluateAnchorDrift(
      planRes.plan,
      videoSnap,
      audioSnap,
      { generation: 'gen-v', sequence: 12, inSegmentOffset: 0.7, cc: 0 },
      { generation: 'gen-a', sequence: 22, inSegmentOffset: 0.5, cc: 0 },
      0.25,
    )).toEqual({ rebuild: true, reason: 'anchor-drift', driftSeconds: -0.6 })

    // Discontinuity in audio between seq 20 and seq 22 -> rebuild
    const discAudioSnap = makeSnapshot('commentary', 'gen-a', [2, 2, 2, 2, 2], 20, [22])
    expect(evaluateAnchorDrift(
      planRes.plan,
      videoSnap,
      discAudioSnap,
      { generation: 'gen-v', sequence: 12, inSegmentOffset: 1.3, cc: 0 },
      { generation: 'gen-a', sequence: 22, inSegmentOffset: 0.5, cc: 1 },
      0.25,
    )).toEqual({ rebuild: true, reason: 'discontinuity' })

    // Generation changed -> rebuild
    const newGenVideoSnap = makeSnapshot('official', 'gen-v-new', [2, 2, 2, 2, 2], 10)
    expect(evaluateAnchorDrift(
      planRes.plan,
      newGenVideoSnap,
      audioSnap,
      { generation: 'gen-v-new', sequence: 12, inSegmentOffset: 1.3, cc: 0 },
      { generation: 'gen-a', sequence: 22, inSegmentOffset: 0.5, cc: 0 },
      0.25,
    )).toEqual({ rebuild: true, reason: 'generation-changed' })
  })

  it('preserves continuous elapsed time and drift detection across 180s sliding-window segment evictions', () => {
    // Build a 240s stream of 3s segments (80 segments), sliding a 180s (60-segment) window.
    const makeWindow = (role: 'official' | 'commentary', gen: string, firstSeq: number, count: number): BufferRoleSnapshot => ({
      role,
      generation: gen,
      directory: `/tmp/${role}`,
      nextSequence: firstSeq + count,
      removedDiscontinuities: 0,
      segments: Array.from({ length: count }, (_, idx) => ({
        sequence: firstSeq + idx,
        uri: `segment_0_${String(firstSeq + idx).padStart(9, '0')}.ts`,
        duration: 3,
      })),
    })

    const vInitial = makeWindow('official', 'gen-v', 0, 60)
    const aInitial = makeWindow('commentary', 'gen-a', 10, 60)
    const planRes = planCastAlignment(
      vInitial,
      aInitial,
      { generation: 'gen-v', sequence: 0, inSegmentOffset: 1.2, cc: 0 },
      { generation: 'gen-a', sequence: 10, inSegmentOffset: 0.4, cc: 0 },
    )
    expect(planRes.ok).toBe(true)
    if (!planRes.ok) return

    const vOrigin = createOriginTracker('gen-v', planRes.plan.videoStartSequence, vInitial)
    const aOrigin = createOriginTracker('gen-a', planRes.plan.audioStartSequence, aInitial)

    // Slide the 180s buffer window forward past segment 0..24 (75s evicted)
    let vSnap = vInitial
    let aSnap = aInitial
    for (let evicted = 1; evicted <= 25; evicted++) {
      vSnap = makeWindow('official', 'gen-v', evicted, 60)
      aSnap = makeWindow('commentary', 'gen-a', 10 + evicted, 60)
      observeOriginSnapshot(vOrigin, vSnap)
      observeOriginSnapshot(aOrigin, aSnap)
    }

    expect(vOrigin.currentSequence).toBe(25)
    expect(vOrigin.elapsedSeconds).toBeCloseTo(75, 5)

    // Video at seq 70 + 1.5s = 211.5s from muxer origin; audio at seq 80 + 0.7s = 210.7s -> delta = +0.8s == expectedDeltaSeconds
    const vMeasured = measureElapsedFromOrigin(vOrigin, vSnap, 70, 1.5)
    expect(vMeasured).toEqual({ ok: true, elapsed: 211.5 })
    expect(evaluateAnchorDrift(
      planRes.plan,
      vSnap,
      aSnap,
      { generation: 'gen-v', sequence: 70, inSegmentOffset: 1.5, cc: 0 },
      { generation: 'gen-a', sequence: 80, inSegmentOffset: 0.7, cc: 0 },
      0.35,
      { video: vOrigin, audio: aOrigin },
    )).toEqual({ rebuild: false, driftSeconds: 0 })

    // Real user offset change (-1.0s) after eviction is still caught accurately
    expect(evaluateAnchorDrift(
      planRes.plan,
      vSnap,
      aSnap,
      { generation: 'gen-v', sequence: 70, inSegmentOffset: 0.5, cc: 0 },
      { generation: 'gen-a', sequence: 80, inSegmentOffset: 0.7, cc: 0 },
      0.35,
      { video: vOrigin, audio: aOrigin },
    )).toEqual({ rebuild: true, reason: 'anchor-drift', driftSeconds: -1 })
  })
})
