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

export interface RateArbiterSnapshot {
  liveCatchupRoles: SourceRole[]
  liveCatchupRate: number
  peerGroupRate: number
  localNudge: Record<SourceRole, number>
  effective: Record<SourceRole, number>
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(min, Math.min(max, value))
}

export class PlaybackRateArbiter {
  private liveCatchupRoles = new Set<SourceRole>()
  private liveCatchupRate = 1
  private peerGroupRate = 1
  private readonly localNudge: Record<SourceRole, number> = { official: 1, commentary: 1 }

  constructor(private readonly applyRate: (role: SourceRole, rate: number) => void) {}

  /** Exclusive live-tail catch-up slot (e.g. 1.25x). */
  setLiveCatchup(roles: readonly SourceRole[], rate: number): void {
    this.liveCatchupRoles = new Set(roles)
    this.liveCatchupRate = Number.isFinite(rate) && rate > 0 ? rate : 1
    this.recomputeAll()
  }

  clearLiveCatchup(): void {
    if (this.liveCatchupRoles.size === 0) return
    this.liveCatchupRoles.clear()
    this.liveCatchupRate = 1
    this.recomputeAll()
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

  /** Reset every slot to 1.0 (e.g. on dispose or full reset). */
  resetAll(): void {
    this.liveCatchupRoles.clear()
    this.liveCatchupRate = 1
    this.peerGroupRate = 1
    this.localNudge.official = 1
    this.localNudge.commentary = 1
    this.recomputeAll()
  }

  effectiveRate(role: SourceRole): number {
    if (this.liveCatchupRoles.has(role)) return this.liveCatchupRate
    const combined = this.peerGroupRate * this.localNudge[role]
    if (Math.abs(combined - 1) < 1e-4) return 1
    return Math.round(clamp(combined, MIN_ARBITRATED_RATE, MAX_ARBITRATED_RATE) * 1000) / 1000
  }

  snapshot(): RateArbiterSnapshot {
    return {
      liveCatchupRoles: [...this.liveCatchupRoles],
      liveCatchupRate: this.liveCatchupRate,
      peerGroupRate: this.peerGroupRate,
      localNudge: { ...this.localNudge },
      effective: {
        official: this.effectiveRate('official'),
        commentary: this.effectiveRate('commentary'),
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
