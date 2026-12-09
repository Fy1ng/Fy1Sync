import { describe, expect, it } from 'vitest'
import type { PeerRoomMemberSnapshot } from '../../sync-relay/protocol'
import {
  composePeerMappingFromManualMark,
  composePeerMappingFromPairs,
  computeSmartRoomAlignTarget,
  contentDeltaToMediaDelta,
  createRootMapping,
  evaluateRoomSync,
  extrapolatePeerContentTime,
  mediaTimeToContentTime,
  planLocalAlignmentAction,
} from './peerSyncModel'

describe('peerSyncModel', () => {
  it('composes media-time mapping onto room content clock and keeps accuracy across seek and host handover', () => {
    const root = createRootMapping('1:0', 10_000)
    // Peer A's media timeline is offset by +50s relative to host's media timeline: m_A = m_H + 50
    const pairs = Array.from({ length: 20 }, (_, i) => ({ a: 150 + i * 0.2, b: 100 + i * 0.2 }))
    const mappingA = composePeerMappingFromPairs(pairs, '2:0', root, 11_000, 2)

    expect(Math.abs(mediaTimeToContentTime(150, mappingA) - 100)).toBeLessThan(0.05)

    // Peer B matches against Peer A (simulating host having left, mapping through A): m_B = m_A - 30 = m_H + 20
    const pairsBA = Array.from({ length: 20 }, (_, i) => ({ a: 120 + i * 0.2, b: 150 + i * 0.2 }))
    const mappingB = composePeerMappingFromPairs(pairsBA, '3:0', mappingA, 12_000, 1)
    expect(Math.abs(mediaTimeToContentTime(120, mappingB) - 100)).toBeLessThan(0.05)

    // Simulate Peer A seeking back by 6s (mediaTime drops 160 -> 154) without re-matching:
    const members: PeerRoomMemberSnapshot[] = [
      {
        memberId: 'A',
        nickname: 'A',
        joinedAt: 1,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '2:0',
          mediaTime: 154,
          srvWallMs: 20_000,
          rate: 1,
          playing: true,
          backMarginSec: 30,
          forwardMarginSec: 12,
          calibrated: true,
          referenceRole: 'official',
          mapping: mappingA,
        },
      },
      {
        memberId: 'B',
        nickname: 'B',
        joinedAt: 2,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '3:0',
          mediaTime: 124,
          srvWallMs: 20_000,
          rate: 1,
          playing: true,
          backMarginSec: 40,
          forwardMarginSec: 8,
          calibrated: true,
          referenceRole: 'commentary',
          mapping: mappingB,
        },
      },
    ]

    // At srvWallMs = 22_000 (2s later): A is at C = 104 + 2 = 106; B is at C = 104 + 2 = 106 -> aligned!
    const summary = evaluateRoomSync(members, 'A', 'B', 22_000)
    expect(summary.members.find(m => m.memberId === 'B')?.status).toBe('aligned')
    expect(Math.abs(summary.members.find(m => m.memberId === 'B')?.leadSeconds ?? 99)).toBeLessThan(0.05)
    // Collective advance-to-live uses min forwardMarginSec = min(12, 8) = 8s.
    expect(summary.commonForwardMarginSec).toBe(8)
    expect(summary.canAdvanceAll).toBe(true)
  })

  it('supports manual mark calibration, slowest member detection, and stale anchor rejection', () => {
    const root = createRootMapping('1:0', 1_000)
    const markMapping = composePeerMappingFromManualMark(300, 120, '2:0', root, 2_000, 1)
    expect(mediaTimeToContentTime(300, markMapping)).toBe(120)
    expect(contentDeltaToMediaDelta(-5, markMapping)).toBe(-5)

    const members: PeerRoomMemberSnapshot[] = [
      {
        memberId: 'host',
        nickname: 'Host',
        joinedAt: 1,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '1:0',
          mediaTime: 130,
          srvWallMs: 50_000,
          rate: 1,
          playing: true,
          backMarginSec: 50,
          forwardMarginSec: 3,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
      {
        memberId: 'slow',
        nickname: 'Slow',
        joinedAt: 2,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '2:0',
          mediaTime: 302, // C = 122, 8s behind host (130)
          srvWallMs: 50_000,
          rate: 1,
          playing: true,
          backMarginSec: 20,
          forwardMarginSec: 1,
          calibrated: true,
          referenceRole: 'commentary',
          mapping: markMapping,
        },
      },
      {
        memberId: 'stale',
        nickname: 'Stale',
        joinedAt: 3,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '3:0',
          mediaTime: 200,
          srvWallMs: 30_000, // 21s old > 10s limit
          rate: 1,
          playing: true,
          backMarginSec: 20,
          forwardMarginSec: 0,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
    ]

    expect(extrapolatePeerContentTime(members[2]!.anchor, 51_000)).toBeNull()
    const summary = evaluateRoomSync(members, 'host', 'host', 51_000)
    expect(summary.slowestMemberId).toBe('slow')
    expect(summary.slowestContentTime).toBeCloseTo(123, 3)
    expect(summary.members.find(m => m.memberId === 'slow')?.status).toBe('behind')
    expect(summary.members.find(m => m.memberId === 'slow')?.leadSeconds).toBeCloseTo(-8, 3)
    expect(summary.members.find(m => m.memberId === 'stale')?.status).toBe('stale')
    // Common forward margin is min(3, 1) = 1 < 1.5s threshold.
    expect(summary.canAdvanceAll).toBe(false)
  })

  it('plans direct shift, shift-and-wait, wait-only, and cannot-advance accurately', () => {
    expect(planLocalAlignmentAction(-0.3, { backMarginSec: 10, forwardMarginSec: 0 })).toEqual({
      kind: 'already-aligned',
      deltaSeconds: 0,
    })
    expect(planLocalAlignmentAction(-8, { backMarginSec: 20, forwardMarginSec: 0 })).toEqual({
      kind: 'shift',
      deltaSeconds: -8,
    })
    expect(planLocalAlignmentAction(-15, { backMarginSec: 6, forwardMarginSec: 0 })).toEqual({
      kind: 'shift-and-wait',
      seekDeltaSeconds: -6,
      waitSeconds: 9,
      totalDeltaSeconds: -15,
    })
    expect(planLocalAlignmentAction(-10, { backMarginSec: 0.1, forwardMarginSec: 0 })).toEqual({
      kind: 'wait-only',
      waitSeconds: 10,
      totalDeltaSeconds: -10,
    })
    expect(planLocalAlignmentAction(-80, { backMarginSec: 5, forwardMarginSec: 0 })).toEqual({
      kind: 'wait-too-long',
      seekDeltaSeconds: -5,
      remainingSeconds: 75,
    })
    expect(planLocalAlignmentAction(5, { backMarginSec: 20, forwardMarginSec: 1 })).toEqual({
      kind: 'cannot-advance',
      missingSeconds: 4,
      reason: 'behind-live-edge',
    })
    expect(planLocalAlignmentAction(5, { backMarginSec: 20, forwardMarginSec: 8 })).toEqual({
      kind: 'shift',
      deltaSeconds: 5,
    })
  })

  it('fixes mapping slope to 1.0 despite short-window quantization jitter and rejects gross rate mismatches', () => {
    const root = createRootMapping('1:0', 1_000)
    // Construct a 12s pair set with ~1.5% apparent short-window slope drift (0.985) from 5fps edge jitter.
    const jitteredPairs = Array.from({ length: 60 }, (_, i) => {
      const b = 100 + i * 0.2
      const a = 200 + (i * 0.2) * 0.985
      return { a, b }
    })
    // Add two corrupted outlier pairs to ensure robust MAD inlier filtering ignores them.
    jitteredPairs.push({ a: 260, b: 105 }, { a: 140, b: 108 })

    const mapping = composePeerMappingFromPairs(jitteredPairs, '2:0', root, 2_000, 1)
    expect(mapping.slope).toBe(1)

    // 10 minutes later (+600s), fixed slope=1 must produce zero phantom extrapolation drift.
    const cAtOrigin = mediaTimeToContentTime(mapping.originM, mapping)
    const cLater = mediaTimeToContentTime(mapping.originM + 600, mapping)
    expect(cLater - cAtOrigin).toBeCloseTo(600, 6)

    // A genuine extreme speed mismatch (e.g. 1.25x over 12s) must be rejected by the free-slope check.
    const wrongRatePairs = Array.from({ length: 60 }, (_, i) => ({
      a: 200 + i * 0.2 * 1.25,
      b: 100 + i * 0.2,
    }))
    expect(() => composePeerMappingFromPairs(wrongRatePairs, '3:0', root, 3_000, 1)).toThrow(/playback rate/)
  })

  it('deducts per-member lag in evaluateRoomSync so advanceAllToLatest never strands slow peers', () => {
    const root = createRootMapping('1:0', 1_000)
    // Host at C=130 with forwardMargin=10 (max reachable 140); Slow peer at C=122 with forwardMargin=6 (max reachable 128).
    const strandedCase: PeerRoomMemberSnapshot[] = [
      {
        memberId: 'host',
        nickname: 'Host',
        joinedAt: 1,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '1:0',
          mediaTime: 130,
          srvWallMs: 50_000,
          rate: 1,
          playing: true,
          backMarginSec: 40,
          forwardMarginSec: 10,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
      {
        memberId: 'slow',
        nickname: 'Slow',
        joinedAt: 2,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '2:0',
          mediaTime: 122,
          srvWallMs: 50_000,
          rate: 1,
          playing: true,
          backMarginSec: 40,
          forwardMarginSec: 6,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
    ]
    const strandedSummary = evaluateRoomSync(strandedCase, 'host', 'host', 50_000)
    expect(strandedSummary.commonMaxContentTime).toBeCloseTo(128, 3)
    expect(strandedSummary.commonForwardMarginSec).toBe(0)
    expect(strandedSummary.canAdvanceAll).toBe(false)

    // Slow peer at C=125 with forwardMargin=12 (max reachable 137) vs Host at C=130 with forwardMargin=10 (max 140).
    // Shared ceiling is 137 -> safe headroom relative to host (130) is 7s, not min(10, 12)=10s.
    const advanceableCase: PeerRoomMemberSnapshot[] = [
      strandedCase[0]!,
      {
        ...strandedCase[1]!,
        anchor: {
          ...strandedCase[1]!.anchor!,
          mediaTime: 125,
          forwardMarginSec: 12,
        },
      },
    ]
    const advanceableSummary = evaluateRoomSync(advanceableCase, 'host', 'host', 50_000)
    expect(advanceableSummary.commonMaxContentTime).toBeCloseTo(137, 3)
    expect(advanceableSummary.commonForwardMarginSec).toBeCloseTo(7, 3)
    expect(advanceableSummary.canAdvanceAll).toBe(true)
  })

  it('prefers playing peers over a paused host for active reference and computes optimal shared align target', () => {
    const root = createRootMapping('1:0', 1_000)
    const members: PeerRoomMemberSnapshot[] = [
      {
        memberId: 'host',
        nickname: 'PausedHost',
        joinedAt: 1,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '1:0',
          mediaTime: 100,
          srvWallMs: 50_000,
          rate: 1,
          playing: false,
          backMarginSec: 30,
          forwardMarginSec: 20,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
      {
        memberId: 'a',
        nickname: 'A',
        joinedAt: 2,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '2:0',
          mediaTime: 110,
          srvWallMs: 50_000,
          rate: 1,
          playing: true,
          backMarginSec: 30,
          forwardMarginSec: 5,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
      {
        memberId: 'b',
        nickname: 'B',
        joinedAt: 3,
        connected: true,
        anchor: {
          mediaTimelineEpoch: '3:0',
          mediaTime: 118,
          srvWallMs: 50_000,
          rate: 1,
          playing: true,
          backMarginSec: 30,
          forwardMarginSec: 4,
          calibrated: true,
          referenceRole: 'official',
          mapping: root,
        },
      },
    ]

    const summary = evaluateRoomSync(members, 'host', 'a', 50_000)
    expect(summary.playingReferenceMemberId).toBe('a')
    expect(summary.referenceMemberId).toBe('a')
    expect(summary.activePlayingCount).toBe(2)
    expect(summary.slowestContentTime).toBe(110)
    expect(summary.fastestContentTime).toBe(118)
    // Shared ceiling is min(110+5, 118+4) = 115 -> with 0.3s cushion target is 114.7.
    expect(computeSmartRoomAlignTarget(summary)).toEqual({ kind: 'align', targetContentTime: 114.7 })

    // If A and B are already within 0.5s, smart target reports already-aligned.
    const alignedSummary = evaluateRoomSync(
      members.map(m => m.memberId === 'b' ? { ...m, anchor: { ...m.anchor!, mediaTime: 110.3 } } : m),
      'host',
      'a',
      50_000,
    )
    expect(computeSmartRoomAlignTarget(alignedSummary)).toEqual({ kind: 'already-aligned' })
  })
})
