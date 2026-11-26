import { describe, expect, it } from 'vitest'
import type { SourceRole } from '../core/types'
import { PlaybackRateArbiter } from './playbackRateArbiter'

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

    arbiter.clearLiveCatchup()
    expect(applied).toEqual({ official: 1.03, commentary: 1.03 })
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
})
