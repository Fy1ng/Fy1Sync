/**
 * Single playback-rate arbiter for `Session`.
 *
 * Eliminates mutually-destructive absolute `video.playbackRate = ...` writes between:
 *   1. `peerGroupRate` (uniform group multiplier [0.96, 1.04] applied to all active roles for peer auto-follow)
 *   2. `localNudge[role]` (per-role fine multiplier [0.95, 1.05] applied by local `AutoSyncController` / manual sub-GOP nudge)
 *   3. `liveDrift[role]` (lowest-priority gentle micro-speedup [1.0, 1.08] for background live anti-drift)
 *
 * Higher-priority layers (`peerGroupRate` and `localNudge`) compose multiplicatively within
 * `[0.92, 1.08]` and always suppress `liveDrift` across both roles so background drift catch-up
 * never stacks on top of peer follow or alignment nudging.
 *
 * Clearing any layer releases only its own slot and recomputes the effective rate rather than
 * forcing `1.0` and clobbering another active controller.
 */

import { SOURCE_ROLES, type SourceRole } from '../core/types'

export const MIN_ARBITRATED_RATE = 0.92
export const MAX_ARBITRATED_RATE = 1.08
export const MIN_LIVE_DRIFT_RATE = 1.0
export const MAX_LIVE_DRIFT_RATE = MAX_ARBITRATED_RATE

/** Priority slots ordered from highest to lowest. */
export type RateArbiterPriority = 'peer-follow' | 'local-nudge' | 'live-drift'
export const RATE_ARBITER_PRIORITY_ORDER: readonly RateArbiterPriority[] = [
  'peer-follow',
  'local-nudge',
  'live-drift',
] as const

export interface RateArbiterSnapshot {
  peerGroupRate: number
  localNudge: Record<SourceRole, number>
  liveDriftRoles: SourceRole[]
  liveDriftRate: number
  liveDriftByRole: Record<SourceRole, number | null>
  effective: Record<SourceRole, number>
  activePriority: Record<SourceRole, RateArbiterPriority | null>
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(min, Math.min(max, value))
}

function quantizeArbitratedRate(raw: number): number {
  if (!Number.isFinite(raw) || Math.abs(raw - 1) < 1e-4) return 1
  return Math.round(clamp(raw, MIN_ARBITRATED_RATE, MAX_ARBITRATED_RATE) * 1000) / 1000
}

function normalizeLiveDriftRate(rate: number): number | null {
  if (!Number.isFinite(rate) || rate <= 1) return null
  const clamped = quantizeArbitratedRate(clamp(rate, MIN_LIVE_DRIFT_RATE, MAX_LIVE_DRIFT_RATE))
  return Math.abs(clamped - 1) >= 1e-4 ? clamped : null
}

export class PlaybackRateArbiter {
  private peerGroupRate = 1
  private readonly localNudge: Record<SourceRole, number> = { official: 1, commentary: 1 }
  private readonly liveDrift: Record<SourceRole, number | null> = { official: null, commentary: null }

  constructor(private readonly applyRate: (role: SourceRole, rate: number) => void) {}

  private hasHigherPriorityClaim(): boolean {
    if (Math.abs(this.peerGroupRate - 1) >= 1e-4) return true
    return SOURCE_ROLES.some(role => Math.abs(this.localNudge[role] - 1) >= 1e-4)
  }

  /** Lowest-priority background live anti-drift slot across selected roles (e.g. 1.04x). */
  setLiveDrift(roles: readonly SourceRole[], rate: number): void {
    const normalized = normalizeLiveDriftRate(rate)
    const next: Record<SourceRole, number | null> = { official: null, commentary: null }
    if (normalized !== null) {
      for (const role of roles) next[role] = normalized
    }
    const changedRoles = SOURCE_ROLES.filter(role => this.liveDrift[role] !== next[role])
    if (changedRoles.length === 0) return
    for (const role of changedRoles) {
      this.liveDrift[role] = next[role]
    }
    if (!this.hasHigherPriorityClaim()) {
      for (const role of changedRoles) this.recompute(role)
    }
  }

  /** Per-role lowest-priority live anti-drift slot (rate <= 1 clears that role). */
  setRoleLiveDrift(role: SourceRole, rate: number): void {
    const normalized = normalizeLiveDriftRate(rate)
    if (this.liveDrift[role] === normalized) return
    this.liveDrift[role] = normalized
    if (!this.hasHigherPriorityClaim()) {
      this.recompute(role)
    }
  }

  clearLiveDrift(role?: SourceRole): void {
    if (role) {
      if (this.liveDrift[role] === null) return
      this.liveDrift[role] = null
      if (!this.hasHigherPriorityClaim()) this.recompute(role)
      return
    }
    const hadAny = SOURCE_ROLES.some(item => this.liveDrift[item] !== null)
    if (!hadAny) return
    const clearedRoles = SOURCE_ROLES.filter(item => this.liveDrift[item] !== null)
    for (const item of clearedRoles) {
      this.liveDrift[item] = null
    }
    if (!this.hasHigherPriorityClaim()) {
      for (const item of clearedRoles) this.recompute(item)
    }
  }

  /** True when live anti-drift is actively driving playback rate (claimed and not suppressed). */
  isLiveDriftActive(role?: SourceRole): boolean {
    if (this.hasHigherPriorityClaim()) return false
    if (role) return this.liveDrift[role] !== null
    return SOURCE_ROLES.some(item => this.liveDrift[item] !== null)
  }

  activePriority(role: SourceRole): RateArbiterPriority | null {
    if (Math.abs(this.peerGroupRate - 1) >= 1e-4) return 'peer-follow'
    if (Math.abs(this.localNudge[role] - 1) >= 1e-4) return 'local-nudge'
    if (!this.hasHigherPriorityClaim() && this.liveDrift[role] !== null) return 'live-drift'
    return null
  }

  /** Local dual-stream autoSync / manual per-role nudge slot. Setting 1 clears that role's nudge. */
  setLocalNudge(role: SourceRole, rate: number): void {
    const hadHigher = this.hasHigherPriorityClaim()
    this.localNudge[role] = clamp(rate, 0.95, 1.05)
    const hasHigherNow = this.hasHigherPriorityClaim()
    // Any local nudge suppresses liveDrift across BOTH roles so sibling never races ahead.
    if (hadHigher !== hasHigherNow && SOURCE_ROLES.some(item => this.liveDrift[item] !== null)) {
      this.recomputeAll()
      return
    }
    this.recompute(role)
  }

  clearLocalNudge(role?: SourceRole): void {
    if (role) {
      const hadHigher = this.hasHigherPriorityClaim()
      this.localNudge[role] = 1
      const hasHigherNow = this.hasHigherPriorityClaim()
      if (hadHigher !== hasHigherNow && SOURCE_ROLES.some(item => this.liveDrift[item] !== null)) {
        this.recomputeAll()
        return
      }
      this.recompute(role)
      return
    }
    for (const item of SOURCE_ROLES) {
      this.localNudge[item] = 1
    }
    this.recomputeAll()
  }

  /** Peer auto-follow uniform multiplier across all active roles. */
  setPeerGroupRate(rate: number): void {
    this.peerGroupRate = clamp(rate, 0.96, 1.04)
    this.recomputeAll()
  }

  clearPeerGroupRate(): void {
    if (this.peerGroupRate === 1) return
    this.peerGroupRate = 1
    this.recomputeAll()
  }

  /** Reset per-role slots (`localNudge` and `liveDrift`) and recompute effective rate. */
  resetRole(role: SourceRole): void {
    const hadHigher = this.hasHigherPriorityClaim()
    this.localNudge[role] = 1
    this.liveDrift[role] = null
    const hasHigherNow = this.hasHigherPriorityClaim()
    if (hadHigher !== hasHigherNow && SOURCE_ROLES.some(item => this.liveDrift[item] !== null)) {
      this.recomputeAll()
      return
    }
    this.recompute(role)
  }

  /** Reset every slot to 1.0 (e.g. on dispose or full reset). */
  resetAll(): void {
    for (const item of SOURCE_ROLES) {
      this.localNudge[item] = 1
      this.liveDrift[item] = null
    }
    this.peerGroupRate = 1
    this.recomputeAll()
  }

  effectiveRate(role: SourceRole): number {
    if (this.hasHigherPriorityClaim()) {
      return quantizeArbitratedRate(this.peerGroupRate * this.localNudge[role])
    }
    const drift = this.liveDrift[role]
    if (drift !== null) return drift
    return 1
  }

  /**
   * Projected inter-stream rate differential (seconds/second) assuming the target role applies
   * `nudgeRate` and the sibling carries no local nudge (`localNudge = 1`) under the current
   * `peerGroupRate`. `liveDrift` always yields to `localNudge`, so it never affects the differential.
   */
  projectedNudgeSpeed(_role: SourceRole, nudgeRate: number): number {
    const clampedNudge = clamp(nudgeRate, 0.95, 1.05)
    const peerEffective = quantizeArbitratedRate(this.peerGroupRate)
    const roleEffective = quantizeArbitratedRate(this.peerGroupRate * clampedNudge)
    return Math.round(Math.abs(roleEffective - peerEffective) * 1000) / 1000
  }

  snapshot(): RateArbiterSnapshot {
    const suppressed = this.hasHigherPriorityClaim()
    const liveDriftRoles = suppressed ? [] : SOURCE_ROLES.filter(role => this.liveDrift[role] !== null)
    const liveDriftRate = liveDriftRoles.length > 0 ? (this.liveDrift[liveDriftRoles[0]!] ?? 1) : 1
    return {
      peerGroupRate: this.peerGroupRate,
      localNudge: { ...this.localNudge },
      liveDriftRoles,
      liveDriftRate,
      liveDriftByRole: { ...this.liveDrift },
      effective: {
        official: this.effectiveRate('official'),
        commentary: this.effectiveRate('commentary'),
      },
      activePriority: {
        official: this.activePriority('official'),
        commentary: this.activePriority('commentary'),
      },
    }
  }

  private recomputeAll(): void {
    for (const role of SOURCE_ROLES) this.recompute(role)
  }

  private recompute(role: SourceRole): void {
    try {
      this.applyRate(role, this.effectiveRate(role))
    } catch {
      // A detached or unloaded media element must not block updating the other role.
    }
  }
}
