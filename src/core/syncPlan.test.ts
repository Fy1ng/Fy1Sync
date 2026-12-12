import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LIVE_SYNC_MARGIN_SECONDS,
  availableRewind,
  clampOffset,
  describeOffset,
  isAligned,
  offsetFromRewind,
  planIsComplete,
  planOffsetChange,
  rewindForOffset,
  snapOffset,
} from './syncPlan'
import { NO_REWIND, type MediaSnapshot, type SourceRole } from './types'

function vod(role: SourceRole, currentTime: number, duration = 600): MediaSnapshot {
  return { role, currentTime, ready: true, timebase: { kind: 'vod', duration } }
}

function live(
  role: SourceRole,
  currentTime: number,
  seekableStart: number,
  seekableEnd: number,
): MediaSnapshot {
  return { role, currentTime, ready: true, timebase: { kind: 'live', seekableStart, seekableEnd } }
}

describe('rewindForOffset', () => {
  it('rewinds the official source for positive offsets', () => {
    expect(rewindForOffset(5)).toEqual({ official: 5, commentary: 0 })
  })

  it('rewinds the commentary source for negative offsets', () => {
    expect(rewindForOffset(-2.5)).toEqual({ official: 0, commentary: 2.5 })
  })

  it('round-trips through offsetFromRewind', () => {
    expect(offsetFromRewind(rewindForOffset(3.25))).toBe(3.25)
    expect(offsetFromRewind(rewindForOffset(-3.25))).toBe(-3.25)
  })
})

describe('planOffsetChange', () => {
  it('moves only the official source back for a positive offset', () => {
    const plan = planOffsetChange({
      nextOffset: 5,
      applied: NO_REWIND,
      snapshots: { official: vod('official', 100), commentary: vod('commentary', 100) },
    })
    expect(plan.seeks).toHaveLength(1)
    expect(plan.seeks[0]).toMatchObject({ role: 'official', from: 100, to: 95, clamped: false })
    expect(plan.effectiveOffset).toBe(5)
    expect(plan.rewindAfter).toEqual({ official: 5, commentary: 0 })
    expect(planIsComplete(plan)).toBe(true)
  })

  it('moves only the commentary source back for a negative offset', () => {
    const plan = planOffsetChange({
      nextOffset: -4,
      applied: NO_REWIND,
      snapshots: { official: vod('official', 50), commentary: vod('commentary', 50) },
    })
    expect(plan.seeks).toHaveLength(1)
    expect(plan.seeks[0]).toMatchObject({ role: 'commentary', from: 50, to: 46 })
    expect(plan.effectiveOffset).toBe(-4)
  })

  it('is a no-op for a first 0 -> 0 change so user-chosen positions survive', () => {
    const plan = planOffsetChange({
      nextOffset: 0,
      applied: NO_REWIND,
      snapshots: { official: vod('official', 12), commentary: vod('commentary', 88) },
    })
    expect(plan.seeks).toEqual([])
    expect(plan.effectiveOffset).toBe(0)
  })

  it('restores the previously undelayed source when returning to zero', () => {
    // Official carries a 3s rewind; commentary was never delayed.
    const plan = planOffsetChange({
      nextOffset: 0,
      applied: { official: 3, commentary: 0 },
      snapshots: { official: vod('official', 97), commentary: vod('commentary', 100) },
    })
    expect(plan.seeks).toHaveLength(1)
    // Official moves forward 3s to rejoin the commentary baseline.
    expect(plan.seeks[0]).toMatchObject({ role: 'official', from: 97, to: 100 })
    expect(plan.rewindAfter).toEqual({ official: 0, commentary: 0 })
  })

  it('restores the baseline before applying the opposite direction', () => {
    const plan = planOffsetChange({
      nextOffset: -2,
      applied: { official: 3, commentary: 0 },
      snapshots: { official: vod('official', 97), commentary: vod('commentary', 100) },
    })
    const byRole = Object.fromEntries(plan.seeks.map((seek) => [seek.role, seek]))
    expect(byRole.official).toMatchObject({ from: 97, to: 100 })
    expect(byRole.commentary).toMatchObject({ from: 100, to: 98 })
    expect(plan.effectiveOffset).toBe(-2)
    expect(plan.rewindAfter).toEqual({ official: 0, commentary: 2 })
  })

  it('does not accumulate rewind when the same offset is re-applied', () => {
    const plan = planOffsetChange({
      nextOffset: 5,
      applied: { official: 5, commentary: 0 },
      snapshots: { official: vod('official', 95), commentary: vod('commentary', 100) },
    })
    expect(plan.seeks).toEqual([])
    expect(plan.effectiveOffset).toBe(5)
  })

  it('maps live sources through their own seekable range', () => {
    const plan = planOffsetChange({
      nextOffset: 6,
      applied: NO_REWIND,
      snapshots: {
        official: live('official', 1_000, 940, 1_002),
        commentary: live('commentary', 500, 440, 502),
      },
    })
    expect(plan.seeks[0]).toMatchObject({ role: 'official', from: 1_000, to: 994, clamped: false })
    expect(plan.limited).toBe(false)
  })

  it('clamps to the seekable start and reports the shortfall', () => {
    const plan = planOffsetChange({
      nextOffset: 30,
      applied: NO_REWIND,
      snapshots: {
        official: live('official', 1_000, 990, 1_002),
        commentary: live('commentary', 500, 440, 502),
      },
    })
    expect(plan.seeks[0]).toMatchObject({ to: 990, requested: 970, clamped: true, shortfall: 20 })
    expect(plan.limited).toBe(true)
    expect(plan.limitReason).toBe('buffer-limit')
    expect(plan.effectiveOffset).toBe(10)
    expect(planIsComplete(plan)).toBe(false)
  })

  it('flags a missing source instead of planning an impossible seek', () => {
    const plan = planOffsetChange({
      nextOffset: 4,
      applied: NO_REWIND,
      snapshots: { commentary: vod('commentary', 30) },
    })
    expect(plan.seeks).toEqual([])
    expect(plan.missingRoles).toEqual(['official'])
    expect(plan.limitReason).toBe('not-ready')
    expect(plan.effectiveOffset).toBe(0)
  })

  it('clamps requested offsets to the +/-60s manual range', () => {
    const plan = planOffsetChange({
      nextOffset: 90,
      applied: NO_REWIND,
      snapshots: { official: vod('official', 300), commentary: vod('commentary', 300) },
    })
    expect(plan.requestedOffset).toBe(60)
    expect(plan.seeks[0]?.to).toBe(240)
  })

  it('keeps the default live safety margin when unwinding a live source forward', () => {
    const plan = planOffsetChange({
      nextOffset: 0,
      applied: { official: 10, commentary: 0 },
      snapshots: {
        official: live('official', 92, 0, 100),
        commentary: live('commentary', 97, 0, 100),
      },
    })
    expect(plan.seeks[0]).toMatchObject({
      role: 'official',
      from: 92,
      to: 100 - DEFAULT_LIVE_SYNC_MARGIN_SECONDS,
      requested: 102,
      clamped: true,
      shortfall: 5,
    })
    expect(plan.limited).toBe(true)
    expect(plan.limitReason).toBe('buffer-limit')
    expect(plan.rewindAfter.official).toBe(5)
  })

  it('respects explicit liveCeilings and never snaps backwards if already past the safe ceiling', () => {
    const clamped = planOffsetChange({
      nextOffset: 0,
      applied: { official: 8, commentary: 0 },
      snapshots: {
        official: live('official', 90, 0, 100),
        commentary: live('commentary', 95, 0, 100),
      },
      liveCeilings: { official: 95 },
    })
    expect(clamped.seeks[0]).toMatchObject({ from: 90, to: 95, requested: 98, clamped: true, shortfall: 3 })

    const alreadyAhead = planOffsetChange({
      nextOffset: 0,
      applied: { official: 2, commentary: 0 },
      snapshots: {
        official: live('official', 97, 0, 100),
        commentary: live('commentary', 95, 0, 100),
      },
      liveCeilings: { official: 95 },
    })
    expect(alreadyAhead.seeks[0]).toMatchObject({ from: 97, to: 97, requested: 99, clamped: true, shortfall: 2 })
  })

  it('preserves unrounded exactTo targets for sub-millisecond seek deltas alongside rounded display fields', () => {
    const plan = planOffsetChange({
      nextOffset: 0.01,
      applied: NO_REWIND,
      snapshots: {
        official: vod('official', 100.0004),
        commentary: vod('commentary', 100),
      },
    })
    expect(plan.seeks).toHaveLength(1)
    expect(plan.seeks[0]?.to).toBe(99.99)
    expect(plan.seeks[0]?.exactTo).toBeCloseTo(99.9904, 6)
    expect(Math.abs(100.0004 - plan.seeks[0]!.exactTo!)).toBeCloseTo(0.01, 6)
  })

  it('absorbs differential unplanned live lag forward instead of ratcheting peer rewind', () => {
    // Official already rewound 6 s; commentary stalled 8 s behind its live ceiling (147).
    // Visual sync measures residual +8 s -> totalOffset +14 s.
    const plan = planOffsetChange({
      nextOffset: 14,
      applied: { official: 6, commentary: 0 },
      snapshots: {
        official: live('official', 191, 100, 200),
        commentary: live('commentary', 139, 80, 150),
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(plan.limited).toBe(false)
    expect(plan.requestedOffset).toBe(6)
    expect(plan.effectiveOffset).toBe(6)
    expect(plan.rewindAfter).toEqual({ official: 6, commentary: 0 })
    expect(plan.seeks).toHaveLength(1)
    expect(plan.seeks[0]).toMatchObject({
      role: 'commentary',
      from: 139,
      to: 147,
      absorbedLiveLag: 8,
      clamped: false,
    })

    // Without absorbLiveLag (default), manual offset behavior stays identical.
    const manual = planOffsetChange({
      nextOffset: 14,
      applied: { official: 6, commentary: 0 },
      snapshots: {
        official: live('official', 191, 100, 200),
        commentary: live('commentary', 139, 80, 150),
      },
      liveCeilings: { official: 197, commentary: 147 },
    })
    expect(manual.requestedOffset).toBe(14)
    expect(manual.rewindAfter).toEqual({ official: 14, commentary: 0 })
    expect(manual.seeks).toHaveLength(1)
    expect(manual.seeks[0]?.role).toBe('official')
  })

  it('splits partial live-lag absorption across forward catch-up and remaining peer rewind', () => {
    const plan = planOffsetChange({
      nextOffset: 14,
      applied: { official: 6, commentary: 0 },
      snapshots: {
        official: live('official', 191, 100, 200),
        commentary: live('commentary', 142, 80, 150), // only 5 s unplanned lag behind ceiling 147
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(plan.limited).toBe(false)
    expect(plan.requestedOffset).toBe(9)
    expect(plan.effectiveOffset).toBe(9)
    expect(plan.rewindAfter).toEqual({ official: 9, commentary: 0 })
    expect(plan.seeks.find(s => s.role === 'commentary')).toMatchObject({
      from: 142,
      to: 147,
      absorbedLiveLag: 5,
    })
    expect(plan.seeks.find(s => s.role === 'official')).toMatchObject({
      from: 191,
      to: 188,
    })
  })

  it('preserves common rewind, shared live lag, explicit liveLagFloors, and sign flips', () => {
    // Common rewind {6, 6} with shared 5 s unplanned lag and commentary extra 4 s stall:
    // only the 4 s differential lag is absorbed, leaving common rewind {6, 6} intact.
    const common = planOffsetChange({
      nextOffset: 4,
      applied: { official: 6, commentary: 6 },
      snapshots: {
        official: live('official', 186, 100, 200), // 11 s behind 197 = 6 applied + 5 unplanned
        commentary: live('commentary', 132, 80, 150), // 15 s behind 147 = 6 applied + 9 unplanned
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(common.requestedOffset).toBe(0)
    expect(common.rewindAfter).toEqual({ official: 6, commentary: 6 })
    expect(common.seeks).toHaveLength(1)
    expect(common.seeks[0]).toMatchObject({ role: 'commentary', from: 132, to: 136, absorbedLiveLag: 4 })

    // Common rewind {6, 6} with NO differential lag (both equally 3 s behind live): requesting +4
    // must rewind official to 10 rather than unwinding commentary's 6 s common rewind down to 2.
    const commonEqual = planOffsetChange({
      nextOffset: 4,
      applied: { official: 6, commentary: 6 },
      snapshots: {
        official: live('official', 188, 100, 200), // 9 s behind 197 = 6 applied + 3 unplanned
        commentary: live('commentary', 138, 80, 150), // 9 s behind 147 = 6 applied + 3 unplanned
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(commonEqual.requestedOffset).toBe(4)
    expect(commonEqual.rewindAfter).toEqual({ official: 10, commentary: 6 })
    expect(commonEqual.seeks).toHaveLength(1)
    expect(commonEqual.seeks[0]).toMatchObject({ role: 'official', from: 188, to: 184 })

    // Partial absorption with common rewind {6, 6}: commentary has 2 s differential lag and
    // requested offset is +4 -> commentary absorbs 2 s (staying at 6), official rewinds 2 s (to 8).
    const commonPartial = planOffsetChange({
      nextOffset: 4,
      applied: { official: 6, commentary: 6 },
      snapshots: {
        official: live('official', 188, 100, 200), // 9 s behind 197 = 6 applied + 3 unplanned
        commentary: live('commentary', 136, 80, 150), // 11 s behind 147 = 6 applied + 5 unplanned (diff=2)
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(commonPartial.requestedOffset).toBe(2)
    expect(commonPartial.rewindAfter).toEqual({ official: 8, commentary: 6 })
    expect(commonPartial.seeks.find(s => s.role === 'commentary')).toMatchObject({ from: 136, to: 138, absorbedLiveLag: 2 })
    expect(commonPartial.seeks.find(s => s.role === 'official')).toMatchObject({ from: 188, to: 186 })

    // Explicit liveLagFloors protects deliberate user pause/linked-rewind even against a VOD peer.
    const floored = planOffsetChange({
      nextOffset: 8,
      applied: NO_REWIND,
      snapshots: {
        official: vod('official', 100),
        commentary: live('commentary', 137, 80, 150), // 10 s behind ceiling 147
      },
      liveCeilings: { commentary: 147 },
      liveLagFloors: { commentary: 10 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(floored.requestedOffset).toBe(8)
    expect(floored.rewindAfter).toEqual({ official: 8, commentary: 0 })
    expect(floored.seeks).toHaveLength(1)
    expect(floored.seeks[0]?.role).toBe('official')

    // Sign flip from negative to positive: commentary carries 3 s rewind and 5 s unplanned lag;
    // requesting +5 s (delta +8 s) absorbs 5 s live lag and unwinds 3 s commentary rewind in one forward seek.
    const flipped = planOffsetChange({
      nextOffset: 5,
      applied: { official: 0, commentary: 3 },
      snapshots: {
        official: live('official', 197, 100, 200),
        commentary: live('commentary', 139, 80, 150), // 8 s behind 147 = 3 applied + 5 unplanned
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(flipped.requestedOffset).toBe(0)
    expect(flipped.rewindAfter).toEqual({ official: 0, commentary: 0 })
    expect(flipped.seeks).toHaveLength(1)
    expect(flipped.seeks[0]).toMatchObject({ role: 'commentary', from: 139, to: 147, absorbedLiveLag: 5 })

    // Below absorbLiveLagMinSeconds or equal to epsilon does not absorb.
    const belowMin = planOffsetChange({
      nextOffset: 5,
      applied: NO_REWIND,
      snapshots: {
        official: live('official', 197, 100, 200),
        commentary: live('commentary', 146.2, 80, 150), // 0.8 s < 1 s min
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(belowMin.requestedOffset).toBe(5)
    expect(belowMin.seeks.every(s => s.absorbedLiveLag === undefined)).toBe(true)

    const atEpsilon = planOffsetChange({
      nextOffset: 1,
      applied: NO_REWIND,
      snapshots: {
        official: live('official', 197, 100, 200),
        commentary: live('commentary', 146.75, 80, 150), // exactly epsilon = 0.25 behind 147
      },
      liveCeilings: { official: 197, commentary: 147 },
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 0,
      epsilon: 0.25,
    })
    expect(atEpsilon.requestedOffset).toBe(1)
    expect(atEpsilon.seeks).toHaveLength(1)
    expect(atEpsilon.seeks[0]?.role).toBe('official')
  })
})

describe('helpers', () => {
  it('clamps and snaps slider values', () => {
    expect(clampOffset(120)).toBe(60)
    expect(clampOffset(-120)).toBe(-60)
    expect(clampOffset(Number.NaN)).toBe(0)
    expect(snapOffset(3.26, 0.5)).toBe(3.5)
    expect(snapOffset(3.26, 0.05)).toBe(3.25)
  })

  it('reports available rewind head-room', () => {
    expect(availableRewind(live('official', 1_000, 940, 1_002))).toBe(60)
    expect(availableRewind(vod('official', 4))).toBe(4)
  })

  it('treats small offsets as aligned', () => {
    expect(isAligned(0.08)).toBe(true)
    expect(isAligned(-0.08)).toBe(true)
    expect(isAligned(0.2)).toBe(false)
  })

  it('describes offsets without exposing the algorithm', () => {
    expect(describeOffset(3.42)).toBe('让官方画面后退 3.42 秒')
    expect(describeOffset(-1.18)).toBe('让国内解说后退 1.18 秒')
    expect(describeOffset(0.05)).toBe('两路已对齐')
  })

  it('supports directional OffsetLimit bounds in clampOffset, snapOffset, and planOffsetChange', () => {
    const asymmetric = { official: 30, commentary: 300 }
    expect(clampOffset(120, asymmetric)).toBe(30)
    expect(clampOffset(120, null as unknown as number)).toBe(60)
    expect(clampOffset(-240, asymmetric)).toBe(-240)
    expect(clampOffset(-450, asymmetric)).toBe(-300)
    expect(snapOffset(45, 0.5, asymmetric)).toBe(30)
    expect(snapOffset(-299.8, 0.5, asymmetric)).toBe(-300)

    const planPos = planOffsetChange({
      nextOffset: 100,
      applied: NO_REWIND,
      snapshots: { official: vod('official', 400), commentary: vod('commentary', 400) },
      maxOffsetSeconds: asymmetric,
    })
    expect(planPos.requestedOffset).toBe(30)
    expect(planPos.rewindAfter).toEqual({ official: 30, commentary: 0 })

    const planNeg = planOffsetChange({
      nextOffset: -240,
      applied: NO_REWIND,
      snapshots: { official: vod('official', 400), commentary: vod('commentary', 400) },
      maxOffsetSeconds: asymmetric,
    })
    expect(planNeg.requestedOffset).toBe(-240)
    expect(planNeg.rewindAfter).toEqual({ official: 0, commentary: 240 })

    // Live lag absorption respects directional limits above legacy 60 s:
    // nextOffset=-200 (within commentary 300 s cap), official lagging 30 s -> absorbs 30 s -> requestedOffset=-170.
    const absorbed = planOffsetChange({
      nextOffset: -200,
      applied: NO_REWIND,
      snapshots: {
        official: live('official', 367, 100, 400),
        commentary: live('commentary', 397, 100, 400),
      },
      liveCeilings: { official: 397, commentary: 397 },
      maxOffsetSeconds: asymmetric,
      absorbLiveLag: true,
      absorbLiveLagMinSeconds: 1,
    })
    expect(absorbed.requestedOffset).toBe(-170)
    expect(absorbed.rewindAfter).toEqual({ official: 0, commentary: 170 })
    expect(absorbed.seeks.find(s => s.role === 'official')).toMatchObject({ to: 397, absorbedLiveLag: 30 })
  })
})
