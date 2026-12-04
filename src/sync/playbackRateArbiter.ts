/**
 * Single playback-rate arbiter for `Session`.
 *
 * Eliminates mutually-destructive absolute `video.playbackRate = ...` writes between:
 *   1. `liveCatchup` (exclusive 1.25x live tail catch-up on selected roles)
 *   2. `peerGroupRate` (uniform group multiplier applied to all active roles for peer auto-follow)
 *   3. `localNudgeRate[role]` (per-role fine multiplier applied by local `AutoSyncController`)
 *
 * Clearing any layer releases only its own slot and recomputes the effective rate rather than
 * forcing `1.0` and clobbering another active controller.
 */

import { SOURCE_ROLES, type SourceRole } from '../core/types'

export const MIN_ARBITRATED_RATE = 0.92
export const MAX_ARBITRATED_RATE = 1.08
export const MIN_LIVE_CATCHUP_RATE = 0.5
export const MAX_LIVE_CATCHUP_RATE = 2.0

/** Priority slots ordered from highest (exclusive) to lowest (composed). */
export type RateArbiterPriority = 'live-catchup' | 'peer-follow' | 'local-nudge'
export const RATE_ARBITER_PRIORITY_ORDER: readonly RateArbiterPriority[] = [
  'live-catchup',
  'peer-follow',
  'local-nudge',
] as const

export interface RateArbiterSnapshot {
  liveCatchupRoles: SourceRole[]
  liveCatchupRate: number
  liveCatchupByRole: Record<SourceRole, number | null>
  peerGroupRate: number
  localNudge: Record<SourceRole, number>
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

export class PlaybackRateArbiter {
  private readonly liveCatchup: Record<SourceRole, number | null> = { official: null, commentary: null }
  private peerGroupRate = 1
  private readonly localNudge: Record<SourceRole, number> = { official: 1, commentary: 1 }

  constructor(private readonly applyRate: (role: SourceRole, rate: number) => void) {}

  /** Exclusive live-tail catch-up slot across selected roles (e.g. 1.25x). */
  setLiveCatchup(roles: readonly SourceRole[], rate: number): void {
    const validRate = Number.isFinite(rate) && rate > 0
      ? clamp(rate, MIN_LIVE_CATCHUP_RATE, MAX_LIVE_CATCHUP_RATE)
      : 1
    for (const item of SOURCE_ROLES) {
      this.liveCatchup[item] = null
    }
    if (Math.abs(validRate - 1) >= 1e-4) {
      for (const role of roles) {
        this.liveCatchup[role] = validRate
      }
    }
    this.recomputeAll()
  }

  /** Per-role collaborative live-catchup slot (highest priority; rate=1 clears that role). */
  setRoleLiveCatchup(role: SourceRole, rate: number): void {
    const validRate = Number.isFinite(rate) && rate > 0
      ? clamp(rate, MIN_LIVE_CATCHUP_RATE, MAX_LIVE_CATCHUP_RATE)
      : 1
    this.liveCatchup[role] = Math.abs(validRate - 1) >= 1e-4 ? validRate : null
    this.recompute(role)
  }

  clearLiveCatchup(role?: SourceRole): void {
    if (role) {
      if (this.liveCatchup[role] === null) return
      this.liveCatchup[role] = null
      this.recompute(role)
      return
    }
    if (!this.isLiveCatchupActive()) return
    for (const item of SOURCE_ROLES) {
      this.liveCatchup[item] = null
    }
    this.recomputeAll()
  }

  isLiveCatchupActive(role?: SourceRole): boolean {
    if (role) return this.liveCatchup[role] !== null
    return SOURCE_ROLES.some(item => this.liveCatchup[item] !== null)
  }

  activePriority(role: SourceRole): RateArbiterPriority | null {
    if (this.liveCatchup[role] !== null) return 'live-catchup'
    if (Math.abs(this.peerGroupRate - 1) >= 1e-4) return 'peer-follow'
    if (Math.abs(this.localNudge[role] - 1) >= 1e-4) return 'local-nudge'
    return null
  }

  /** Local dual-stream autoSync per-role nudge slot. Setting 1 clears that role's nudge. */
  setLocalNudge(role: SourceRole, rate: number): void {
    this.localNudge[role] = clamp(rate, 0.95, 1.05)
    this.recompute(role)
  }

  clearLocalNudge(role?: SourceRole): void {
    if (role) {
      this.localNudge[role] = 1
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

  /** Reset per-role slots (`liveCatchup` and `localNudge`) and recompute effective rate. */
  resetRole(role: SourceRole): void {
    this.liveCatchup[role] = null
    this.localNudge[role] = 1
    this.recompute(role)
  }

  /** Reset every slot to 1.0 (e.g. on dispose or full reset). */
  resetAll(): void {
    for (const item of SOURCE_ROLES) {
      this.liveCatchup[item] = null
      this.localNudge[item] = 1
    }
    this.peerGroupRate = 1
    this.recomputeAll()
  }

  effectiveRate(role: SourceRole): number {
    const catchup = this.liveCatchup[role]
    if (catchup !== null) return catchup
    return quantizeArbitratedRate(this.peerGroupRate * this.localNudge[role])
  }

  /**
   * Projected inter-stream rate differential (seconds/second) assuming the target role applies
   * `nudgeRate` and the sibling carries no local nudge (`localNudge = 1`) under the current
   * `peerGroupRate`. Returns `0` while exclusive live catch-up is active to signal that local
   * nudging is disallowed (not the live catch-up differential itself).
   */
  projectedNudgeSpeed(_role: SourceRole, nudgeRate: number): number {
    if (this.liveCatchup.official !== null || this.liveCatchup.commentary !== null) return 0
    const clampedNudge = clamp(nudgeRate, 0.95, 1.05)
    const peerEffective = quantizeArbitratedRate(this.peerGroupRate)
    const roleEffective = quantizeArbitratedRate(this.peerGroupRate * clampedNudge)
    return Math.round(Math.abs(roleEffective - peerEffective) * 1000) / 1000
  }

  snapshot(): RateArbiterSnapshot {
    const liveCatchupRoles = SOURCE_ROLES.filter(role => this.liveCatchup[role] !== null)
    const liveCatchupRate = liveCatchupRoles.length > 0 ? (this.liveCatchup[liveCatchupRoles[0]!] ?? 1) : 1
    return {
      liveCatchupRoles,
      liveCatchupRate,
      liveCatchupByRole: { ...this.liveCatchup },
      peerGroupRate: this.peerGroupRate,
      localNudge: { ...this.localNudge },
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
