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

  it('orders priority peer-follow > local-nudge > live-drift and suppresses liveDrift across both roles when higher layers claim', () => {
    expect(RATE_ARBITER_PRIORITY_ORDER).toEqual(['peer-follow', 'local-nudge', 'live-drift'])
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    // Background liveDrift accelerates both streams to 1.04x in lockstep.
    arbiter.setLiveDrift(['official', 'commentary'], 1.04)
    expect(applied).toEqual({ official: 1.04, commentary: 1.04 })
    expect(arbiter.isLiveDriftActive()).toBe(true)
    expect(arbiter.snapshot().activePriority).toEqual({ official: 'live-drift', commentary: 'live-drift' })

    // Peer auto-follow preempts liveDrift immediately and never multiplies with it.
    arbiter.setPeerGroupRate(0.98)
    expect(applied).toEqual({ official: 0.98, commentary: 0.98 })
    expect(arbiter.isLiveDriftActive()).toBe(false)
    expect(arbiter.activePriority('official')).toBe('peer-follow')
    expect(arbiter.activePriority('commentary')).toBe('peer-follow')

    // Clearing liveDrift while peer-follow is active must NOT touch peerGroupRate.
    arbiter.clearLiveDrift()
    expect(applied).toEqual({ official: 0.98, commentary: 0.98 })

    arbiter.clearPeerGroupRate()
    expect(applied).toEqual({ official: 1, commentary: 1 })
  })

  it('suppresses liveDrift on BOTH roles whenever either role has an active localNudge', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => { applied[role] = rate })

    arbiter.setLiveDrift(['official', 'commentary'], 1.04)
    expect(applied).toEqual({ official: 1.04, commentary: 1.04 })

    // A local nudge on official MUST drop commentary from 1.04x to 1.00x too so it never races ahead.
    arbiter.setLocalNudge('official', 0.95)
    expect(applied).toEqual({ official: 0.95, commentary: 1 })
    expect(arbiter.isLiveDriftActive()).toBe(false)
    expect(arbiter.isLiveDriftActive('commentary')).toBe(false)
    expect(arbiter.snapshot().activePriority).toEqual({ official: 'local-nudge', commentary: null })

    // Updating or clearing liveDrift while localNudge is active never writes over localNudge.
    arbiter.setRoleLiveDrift('official', 1.04)
    expect(applied).toEqual({ official: 0.95, commentary: 1 })
    arbiter.clearLiveDrift('official')
    expect(applied).toEqual({ official: 0.95, commentary: 1 })

    // Releasing localNudge restores remaining liveDrift slot on commentary.
    arbiter.clearLocalNudge('official')
    expect(applied).toEqual({ official: 1, commentary: 1.04 })
    expect(arbiter.isLiveDriftActive('commentary')).toBe(true)

    arbiter.resetRole('commentary')
    expect(applied).toEqual({ official: 1, commentary: 1 })
  })

  it('avoids redundant applyRate writes when liveDrift slot is unchanged', () => {
    const writes: Array<[SourceRole, number]> = []
    const arbiter = new PlaybackRateArbiter((role, rate) => { writes.push([role, rate]) })

    arbiter.setRoleLiveDrift('official', 1.04)
    arbiter.setRoleLiveDrift('official', 1.04)
    arbiter.setLiveDrift(['official'], 1.04)
    expect(writes).toEqual([['official', 1.04]])

    arbiter.setRoleLiveDrift('commentary', 1)
    arbiter.clearLiveDrift('commentary')
    expect(writes).toEqual([['official', 1.04]])

    arbiter.clearLiveDrift('official')
    arbiter.clearLiveDrift('official')
    expect(writes).toEqual([['official', 1.04], ['official', 1]])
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

  it('reports projected inter-stream nudge speed accurately under peerGroupRate clamping, quantization, and liveDrift', () => {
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

    // Lowest-priority liveDrift yields to localNudge, so projected differential is unaffected.
    arbiter.clearPeerGroupRate()
    arbiter.clearLocalNudge()
    arbiter.setLiveDrift(['official', 'commentary'], 1.04)
    expect(arbiter.projectedNudgeSpeed('official', 0.95)).toBeCloseTo(0.05, 4)
  })

  it('unlocks [0.75, 1.25] only for wide silent roles, keeps audible roles within [0.95, 1.05], and narrows synchronously on unmute', () => {
    const writes: Array<[SourceRole, number]> = []
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => {
      applied[role] = rate
      writes.push([role, rate])
    })

    // Default fail-closed bounds clamp wide attempts on both roles to [0.95, 1.05].
    arbiter.setLocalNudge('official', 1.25)
    arbiter.setLocalNudge('commentary', 0.75)
    expect(applied).toEqual({ official: 1.05, commentary: 0.95 })
    expect(arbiter.projectedNudgeSpeed('official', 1.25)).toBeCloseTo(0.05, 4)

    // Unlocking silent wide mode on official lets it run [0.75, 1.25] while commentary stays audible.
    arbiter.setRoleWideLocalNudge('official', true)
    arbiter.setLocalNudge('official', 1.25)
    expect(applied.official).toBe(1.25)
    expect(applied.commentary).toBe(0.95)
    expect(arbiter.projectedNudgeSpeed('official', 1.25)).toBeCloseTo(0.25, 4)
    expect(arbiter.projectedNudgeSpeed('commentary', 0.75)).toBeCloseTo(0.05, 4)

    // Mid-nudge unmute synchronously narrows official back to 1.05 without waiting for another poll.
    writes.length = 0
    arbiter.setRoleWideLocalNudge('official', false)
    expect(applied.official).toBe(1.05)
    expect(writes).toEqual([['official', 1.05]])
    expect(arbiter.snapshot().localNudge.official).toBe(1.05)

    // Slow wide nudge (0.75x) also narrows synchronously to 0.95x on unmute and preserves peer-follow composition.
    arbiter.setRoleWideLocalNudge('official', true)
    arbiter.setLocalNudge('official', 0.75)
    expect(applied.official).toBe(0.75)
    arbiter.setPeerGroupRate(0.96)
    expect(applied.official).toBe(0.75)
    expect(arbiter.projectedNudgeSpeed('official', 0.75)).toBeCloseTo(0.21, 4)
    expect(arbiter.projectedNudgeSpeed('official', 1.25)).toBeCloseTo(0.24, 4)

    arbiter.setRoleWideLocalNudge('official', false)
    expect(applied.official).toBe(0.92)
    expect(applied.commentary).toBe(0.92)
  })

  it('enforces composed live headroom ceilings across peerGroupRate updates and clears on release', () => {
    const applied: Record<SourceRole, number> = { official: 1, commentary: 1 }
    const arbiter = new PlaybackRateArbiter((role, rate) => {
      applied[role] = rate
    })

    arbiter.setRoleWideLocalNudge('official', true)
    arbiter.setRoleLocalNudgeCeiling('official', 1.05)
    arbiter.setLocalNudge('official', 1.05)
    expect(applied.official).toBe(1.05)

    // Updating peerGroupRate between polls must still honor the active headroom ceiling (1.05, not 1.092).
    arbiter.setPeerGroupRate(1.04)
    expect(applied.official).toBe(1.05)
    expect(applied.commentary).toBe(1.04)
    expect(arbiter.projectedNudgeSpeed('official', 1.05)).toBeCloseTo(0.01, 4)

    // When headroom collapses (ceiling 1.0 <= peer 1.04), positive projection stops reporting catch-up speed.
    arbiter.setRoleLocalNudgeCeiling('official', 1.0)
    expect(applied.official).toBe(1)
    expect(arbiter.projectedNudgeSpeed('official', 1.05)).toBe(0)

    // Releasing the local nudge clears the headroom ceiling so peer-follow resumes cleanly on both roles.
    arbiter.clearLocalNudge('official')
    expect(applied.official).toBe(1.04)
    expect(applied.commentary).toBe(1.04)
  })
})
