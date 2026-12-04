import { describe, expect, it } from 'vitest'
import type { SourceRole } from '../core/types'
import { PlaybackRateArbiter, RATE_ARBITER_PRIORITY_ORDER } from './playbackRateArbiter'

describe('PlaybackRateArbiter', () => {
  it('composes peerGroupRate and localNudge multiplicatively without clobbering on release', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    // Peer auto-follow slows both streams down to 0.96x.
    arbiter.setPeerGroupRate(0.96)
    expect(applied).toEqual({ official: 0.96, commentary: 0.96 })

    // Local AutoSync nudges commentary to 1.04x relative -> composed rate = 0.96 * 1.04 = 0.998.
    arbiter.setLocalNudge('commentary', 1.04)
    expect(applied.official).toBe(0.96)
    expect(applied.commentary).toBeCloseTo(0.998, 3)

    // Local AutoSync finishes and releases its slot (sets 1): peerGroupRate 0.96x MUST survive!
    arbiter.setLocalNudge('official', 1)
    arbiter.setLocalNudge('commentary', 1)
    expect(applied).toEqual({ official: 0.96, commentary: 0.96 })

    // Clearing peerGroupRate restores 1.0x cleanly.
    arbiter.clearPeerGroupRate()
    expect(applied).toEqual({ official: 1, commentary: 1 })
  })

  it('gives liveCatchup exclusive priority and restores underlying peerGroupRate when finished', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    arbiter.setPeerGroupRate(1.03)
    expect(applied).toEqual({ official: 1.03, commentary: 1.03 })

    arbiter.setLiveCatchup(['official', 'commentary'], 1.25)
    expect(applied).toEqual({ official: 1.25, commentary: 1.25 })
    expect(arbiter.isLiveCatchupActive()).toBe(true)
    expect(arbiter.activePriority('official')).toBe('live-catchup')

    arbiter.clearLiveCatchup()
    expect(applied).toEqual({ official: 1.03, commentary: 1.03 })
    expect(arbiter.isLiveCatchupActive()).toBe(false)
    expect(arbiter.activePriority('official')).toBe('peer-follow')
  })

  it('supports per-role collaborative live-catchup priority slots without clobbering the peer role', () => {
    expect(RATE_ARBITER_PRIORITY_ORDER).toEqual(['live-catchup', 'peer-follow', 'local-nudge'])
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    arbiter.setPeerGroupRate(0.98)
    arbiter.setRoleLiveCatchup('official', 1.25)
    expect(applied).toEqual({ official: 1.25, commentary: 0.98 })
    expect(arbiter.isLiveCatchupActive('official')).toBe(true)
    expect(arbiter.isLiveCatchupActive('commentary')).toBe(false)
    expect(arbiter.snapshot().activePriority).toEqual({ official: 'live-catchup', commentary: 'peer-follow' })

    // Releasing only official's live-catchup restores official to peerGroupRate without touching commentary.
    arbiter.clearLiveCatchup('official')
    expect(applied).toEqual({ official: 0.98, commentary: 0.98 })
    expect(arbiter.isLiveCatchupActive()).toBe(false)
  })

  it('clamps extreme combined multipliers safely within [0.92, 1.08]', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    arbiter.setPeerGroupRate(1.04)
    arbiter.setLocalNudge('official', 1.05)
    expect(applied.official).toBeLessThanOrEqual(1.08)

    arbiter.setPeerGroupRate(0.96)
    arbiter.setLocalNudge('official', 0.95)
    expect(applied.official).toBeGreaterThanOrEqual(0.92)
  })

  it('prevents local-nudge release from clobbering active live-catchup and restores drifted rate on release', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1.05 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    // Releasing local-nudge restores 1x even if an element rate drifted without an active claim.
    arbiter.clearLocalNudge()
    expect(applied).toEqual({ official: 1, commentary: 1 })

    arbiter.setLocalNudge('official', 0.95)
    expect(applied.official).toBe(0.95)
    arbiter.setLiveCatchup(['official'], 1.25)
    expect(applied.official).toBe(1.25)

    // Stale auto-sync cleanup releasing local-nudge must not drop live-catchup back to 1x.
    arbiter.setLocalNudge('official', 1)
    expect(applied.official).toBe(1.25)
    arbiter.setLocalNudge('official', 1.05)
    expect(applied.official).toBe(1.25)

    // Releasing live-catchup hands back to the remaining local-nudge claim.
    arbiter.clearLiveCatchup()
    expect(applied.official).toBe(1.05)

    arbiter.resetRole('official')
    expect(applied.official).toBe(1)
  })

  it('reports projected inter-stream nudge speed accurately under peerGroupRate clamping, quantization, and liveCatchup', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })
    expect(arbiter.projectedNudgeSpeed('official', 0.95)).toBeCloseTo(0.05, 4)

    // peerGroupRate 0.96 * 0.95 = 0.912 clamps to 0.92 -> 0.04 s/s differential; accelerating gives 0.048 s/s.
    arbiter.setPeerGroupRate(0.96)
    expect(arbiter.projectedNudgeSpeed('official', 0.95)).toBeCloseTo(0.04, 4)
    expect(arbiter.projectedNudgeSpeed('commentary', 1.05)).toBeCloseTo(0.048, 4)

    // Projected differential must match quantized effectiveRate() when peerGroupRate has >3 decimals.
    arbiter.setPeerGroupRate(1.0314)
    expect(arbiter.projectedNudgeSpeed('official', 1)).toBe(0)
    arbiter.setLocalNudge('official', 0.95)
    expect(arbiter.projectedNudgeSpeed('official', 0.95)).toBeCloseTo(
      Math.abs(applied.official - applied.commentary),
      6,
    )

    // Exclusive live catch-up blocks local nudge differential.
    arbiter.setLiveCatchup(['official'], 1.25)
    expect(arbiter.projectedNudgeSpeed('official', 0.95)).toBe(0)
  })
})
