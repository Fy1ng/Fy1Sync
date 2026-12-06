/**
 * Single playback-rate arbiter for `Session`.
 *
 * Eliminates mutually-destructive absolute `video.playbackRate = ...` writes between:
 *   1. `peerGroupRate` (uniform group multiplier [0.96, 1.04] applied to all active roles for peer auto-follow)
 *   2. `localNudge[role]` (per-role fine multiplier [0.95, 1.05] for audible roles or [0.75, 1.25] for silent roles)
 *   3. `liveDrift[role]` (lowest-priority gentle micro-speedup [1.0, 1.08] for background live anti-drift)
 *
 * Higher-priority layers (`peerGroupRate` and `localNudge`) compose multiplicatively within
 * `[0.92, 1.08]` for audible roles (or `[0.75, 1.25]` for silent roles) and always suppress
 * `liveDrift` across both roles so background drift catch-up never stacks on top of peer follow
 * or alignment nudging.
 *
 * Clearing any layer releases only its own slot and recomputes the effective rate rather than
 * forcing `1.0` and clobbering another active controller.
 */

import { SOURCE_ROLES, type SourceRole } from '../core/types'

export const MIN_ARBITRATED_RATE = 0.92
export const MAX_ARBITRATED_RATE = 1.08
export const MIN_LOCAL_NUDGE_RATE = 0.95
export const MAX_LOCAL_NUDGE_RATE = 1.05
export const MIN_WIDE_LOCAL_NUDGE_RATE = 0.75
export const MAX_WIDE_LOCAL_NUDGE_RATE = 1.25
export const MIN_WIDE_ARBITRATED_RATE = 0.75
export const MAX_WIDE_ARBITRATED_RATE = 1.25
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

function quantizeArbitratedRate(
  raw: number,
  min = MIN_ARBITRATED_RATE,
  max = MAX_ARBITRATED_RATE,
): number {
  if (!Number.isFinite(raw) || Math.abs(raw - 1) < 1e-4) return 1
  return Math.round(clamp(raw, min, max) * 1000) / 1000
}

function normalizeLiveDriftRate(rate: number): number | null {
  if (!Number.isFinite(rate) || rate <= 1) return null
  const clamped = quantizeArbitratedRate(clamp(rate, MIN_LIVE_DRIFT_RATE, MAX_LIVE_DRIFT_RATE))
  return Math.abs(clamped - 1) >= 1e-4 ? clamped : null
}

export class PlaybackRateArbiter {
  private peerGroupRate = 1
  private readonly localNudge: Record<SourceRole, number> = { official: 1, commentary: 1 }
  private readonly wideLocalNudge: Record<SourceRole, boolean> = { official: false, commentary: false }
  private readonly localNudgePositiveCeiling: Record<SourceRole, number | null> = { official: null, commentary: null }
  private readonly liveDrift: Record<SourceRole, number | null> = { official: null, commentary: null }

  constructor(private readonly applyRate: (role: SourceRole, rate: number) => void) {}

  private localNudgeBounds(role: SourceRole): {
    min: number
    max: number
    composedMin: number
    composedMax: number
  } {
    if (this.wideLocalNudge[role]) {
      return {
        min: MIN_WIDE_LOCAL_NUDGE_RATE,
        max: MAX_WIDE_LOCAL_NUDGE_RATE,
        composedMin: MIN_WIDE_ARBITRATED_RATE,
        composedMax: MAX_WIDE_ARBITRATED_RATE,
      }
    }
    return {
      min: MIN_LOCAL_NUDGE_RATE,
      max: MAX_LOCAL_NUDGE_RATE,
      composedMin: MIN_ARBITRATED_RATE,
      composedMax: MAX_ARBITRATED_RATE,
    }
  }

  /**
   * Enable or disable wide local nudge bounds [0.75, 1.25] for a silent role.
   * Disabling immediately narrows any active nudge back into [0.95, 1.05] and
   * updates the media element synchronously when the effective rate changes.
   */
  setRoleWideLocalNudge(role: SourceRole, wide: boolean): void {
    const nextWide = Boolean(wide)
    if (this.wideLocalNudge[role] === nextWide) return
    const previousEffective = this.effectiveRate(role)
    this.wideLocalNudge[role] = nextWide
    const { min, max } = this.localNudgeBounds(role)
    this.localNudge[role] = clamp(this.localNudge[role], min, max)
    if (this.effectiveRate(role) !== previousEffective) {
      this.recompute(role)
    }
  }

  isRoleWideLocalNudge(role: SourceRole): boolean {
    return this.wideLocalNudge[role]
  }

  localNudgeRange(role: SourceRole): { min: number; max: number } {
    const { min, max } = this.localNudgeBounds(role)
    return { min, max }
  }

  /**
   * Optional composed positive effective-rate ceiling for `role` while accelerating (`localNudge > 1`).
   * Ensures `peerGroupRate * localNudge` never pushes past a tight live-edge headroom budget.
   */
  setRoleLocalNudgeCeiling(role: SourceRole, ceiling: number | null): void {
    const normalized = ceiling === null
      ? null
      : (Number.isFinite(ceiling)
        ? Math.round(Math.max(1, Math.min(MAX_WIDE_ARBITRATED_RATE, ceiling)) * 1000) / 1000
        : 1)
    if (this.localNudgePositiveCeiling[role] === normalized) return
    const previousEffective = this.effectiveRate(role)
    this.localNudgePositiveCeiling[role] = normalized
    if (this.localNudge[role] > 1 + 1e-4 && this.effectiveRate(role) !== previousEffective) {
      this.recompute(role)
    }
  }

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
  setLocalNudge(role: SourceRole, rate: number, options?: { maxEffectiveRate?: number | null }): void {
    const hadHigher = this.hasHigherPriorityClaim()
    const { min, max } = this.localNudgeBounds(role)
    const clamped = clamp(rate, min, max)
    this.localNudge[role] = clamped
    if (Math.abs(clamped - 1) < 1e-4) {
      this.localNudgePositiveCeiling[role] = null
    } else if (options?.maxEffectiveRate !== undefined) {
      const c = options.maxEffectiveRate
      this.localNudgePositiveCeiling[role] = c === null
        ? null
        : (Number.isFinite(c) ? Math.round(Math.max(1, Math.min(MAX_WIDE_ARBITRATED_RATE, c)) * 1000) / 1000 : 1)
    }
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
      this.localNudgePositiveCeiling[role] = null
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
      this.localNudgePositiveCeiling[item] = null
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
    this.localNudgePositiveCeiling[role] = null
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
      this.localNudgePositiveCeiling[item] = null
      this.liveDrift[item] = null
    }
    this.peerGroupRate = 1
    this.recomputeAll()
  }

  effectiveRate(role: SourceRole): number {
    if (this.hasHigherPriorityClaim()) {
      const { composedMin, composedMax } = this.localNudgeBounds(role)
      const ceiling = this.localNudgePositiveCeiling[role]
      const effectiveComposedMax = ceiling !== null && this.localNudge[role] > 1 + 1e-4
        ? Math.max(composedMin, Math.min(composedMax, ceiling))
        : composedMax
      return quantizeArbitratedRate(this.peerGroupRate * this.localNudge[role], composedMin, effectiveComposedMax)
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
  projectedNudgeSpeed(
    role: SourceRole,
    nudgeRate: number,
    options?: { maxEffectiveRate?: number | null },
  ): number {
    const { min, max, composedMin, composedMax } = this.localNudgeBounds(role)
    const clampedNudge = clamp(nudgeRate, min, max)
    const peerEffective = quantizeArbitratedRate(this.peerGroupRate)
    const rawCeiling = options?.maxEffectiveRate !== undefined
      ? options.maxEffectiveRate
      : this.localNudgePositiveCeiling[role]
    const ceiling = rawCeiling !== null && rawCeiling !== undefined && clampedNudge > 1 + 1e-4
      ? (Number.isFinite(rawCeiling) ? Math.round(Math.max(1, Math.min(MAX_WIDE_ARBITRATED_RATE, rawCeiling)) * 1000) / 1000 : 1)
      : composedMax
    const effectiveComposedMax = Math.max(composedMin, Math.min(composedMax, ceiling))
    const roleEffective = quantizeArbitratedRate(this.peerGroupRate * clampedNudge, composedMin, effectiveComposedMax)
    const signedSpeed = clampedNudge > 1 + 1e-4
      ? Math.max(0, roleEffective - peerEffective)
      : clampedNudge < 1 - 1e-4
        ? Math.max(0, peerEffective - roleEffective)
        : 0
    return Math.round(signedSpeed * 1000) / 1000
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
