/**
 * Imperceptible background micro-rate anti-drift controller for live streams.
 *
 * Pure state machine with zero DOM or timer ownership, driven by `Session`'s existing
 * 500 ms playback observation loop:
 *
 * - Single / unaligned live streams: when lag stays >= 2.5 s for 1.5 s (and <= 15 s) with
 *   healthy forward buffer cushion above the GOP-adaptive starvation floor, silently nudge
 *   playback to 1.04x until lag drops <= 0.5 s.
 * - Aligned dual live streams: evaluate shared lag `min(lagOfficial, lagCommentary)` only.
 *   Never accelerate a single lagging stream out of sync; when both streams collectively lag
 *   >= 2.5 s (and <= 15 s), run BOTH at identical 1.04x lockstep and brake BOTH simultaneously
 *   to 1.00x upon reaching <= 0.5 s, hitting either role's starvation floor, or encountering
 *   any stall, performance drop, or higher-priority controller.
 * - Aligned mixed live + VOD pairs: strictly disabled.
 * - Intentional user rewind or prolonged pause (>= 3 s): tracked as `manualHoldback` so the
 *   player never fights a user watching a replay, clearing automatically on "追新", reload,
 *   or returning within 1.5 s of the live edge.
 */

import { SOURCE_ROLES, type SourceRole } from '../core/types'

/** Fixed gentle micro-speedup gear: virtually imperceptible with pitch preservation. */
export const LIVE_DRIFT_CATCHUP_RATE = 1.04
/** Lag threshold to begin confirmation window for background drift catch-up. */
export const LIVE_DRIFT_ENTER_SECONDS = 2.5
/** Hysteresis exit line once drift has been absorbed cleanly. */
export const LIVE_DRIFT_EXIT_SECONDS = 0.5
/** Sustained lag confirmation duration before activating 1.04x. */
export const LIVE_DRIFT_CONFIRM_MS = 1_500
/** Upper lag boundary: larger gaps are left to user-initiated immediate "追新". */
export const LIVE_DRIFT_MAX_LAG_SECONDS = 15
/** Extra forward buffer cushion required above `starveFloorSeconds` before entering catch-up. */
export const LIVE_DRIFT_ENTRY_FLOOR_CUSHION_SECONDS = 0.5
/** Cooldown after braking on starvation, stall, or decoder/thread pressure. */
export const LIVE_DRIFT_STARVE_COOLDOWN_MS = 5_000
/** Short cooldown after cleanly completing a catch-up pass. */
export const LIVE_DRIFT_COMPLETE_COOLDOWN_MS = 2_000
/** Returning within this lag clears an active manual holdback. */
export const LIVE_DRIFT_MANUAL_HOLDBACK_CLEAR_LAG_SECONDS = 1.5
/** Manual pauses at or above this duration mark manual holdback upon resume. */
export const LIVE_DRIFT_PAUSE_HOLDBACK_MS = 3_000
/** Recent local decode/thread stall backoff horizon. */
export const LIVE_DRIFT_PERF_BACKOFF_MS = 15_000
/** Scheduling gap larger than this resets pending confirmation without counting sleep time. */
const MAX_CONFIRM_STEP_GAP_MS = 2_000

export type LiveDriftMode = 'idle' | 'lockstep' | 'independent'

export interface LiveDriftRoleInput {
  eligible: boolean
  isLive: boolean
  perfConstrained: boolean
  lagSeconds: number | null
  bufferAheadSeconds: number | null
  starveFloorSeconds: number
}

export interface LiveDriftStepInput {
  nowMs: number
  enabled: boolean
  globallySuspended: boolean
  globalPerfSuspended?: boolean
  pairAligned: boolean
  bothLive: boolean
  roles: Record<SourceRole, LiveDriftRoleInput>
}

export interface LiveDriftDecision {
  rates: Record<SourceRole, number>
  activeRoles: SourceRole[]
  mode: LiveDriftMode
  completedRoles: SourceRole[]
  changed: boolean
}

function isFiniteNonNegative(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export class LiveDriftCatchupController {
  private mode: LiveDriftMode = 'idle'
  private readonly active: Record<SourceRole, boolean> = { official: false, commentary: false }
  private readonly manualHoldback: Record<SourceRole, boolean> = { official: false, commentary: false }
  private readonly roleConfirmSince: Record<SourceRole, number | null> = { official: null, commentary: null }
  private readonly roleCooldownUntil: Record<SourceRole, number> = { official: -Infinity, commentary: -Infinity }
  private lockstepConfirmSince: number | null = null
  private lockstepCooldownUntil = -Infinity
  private lastStepAtMs: number | null = null

  get isActive(): boolean {
    return this.active.official || this.active.commentary
  }

  get currentMode(): LiveDriftMode {
    return this.mode
  }

  isRoleActive(role: SourceRole): boolean {
    return this.active[role]
  }

  isManualHoldback(role: SourceRole): boolean {
    return this.manualHoldback[role]
  }

  /** Mark intentional rewind/long-pause holdback; immediately drops any active drift speed. */
  markManualHoldback(roles: readonly SourceRole[]): boolean {
    const wasActive = this.activeSnapshot()
    for (const role of roles) {
      this.manualHoldback[role] = true
      this.roleConfirmSince[role] = null
      this.active[role] = false
    }
    if (this.mode === 'lockstep' && roles.length > 0) {
      this.deactivateAll()
    } else if (!this.active.official && !this.active.commentary) {
      this.mode = 'idle'
    }
    this.lockstepConfirmSince = null
    return this.activeChanged(wasActive)
  }

  clearManualHoldback(roles?: readonly SourceRole[]): void {
    const target = roles ?? SOURCE_ROLES
    for (const role of target) {
      this.manualHoldback[role] = false
    }
  }

  /** Suspend active drift catch-up (e.g. while autoSync, peerSync, cast, seek, or pause takes over). */
  suspend(nowMs?: number, cooldownMs = 0): boolean {
    const wasActive = this.activeSnapshot()
    this.deactivateAll()
    this.clearConfirmTimers()
    this.lastStepAtMs = null
    if (nowMs !== undefined && Number.isFinite(nowMs) && cooldownMs > 0) {
      const until = nowMs + cooldownMs
      this.lockstepCooldownUntil = Math.max(this.lockstepCooldownUntil, until)
      for (const role of SOURCE_ROLES) {
        this.roleCooldownUntil[role] = Math.max(this.roleCooldownUntil[role], until)
      }
    }
    return this.activeChanged(wasActive)
  }

  /** Reset all state for one role (e.g. source load/unload/buffer revival). */
  resetRole(role: SourceRole): boolean {
    const wasActive = this.activeSnapshot()
    this.manualHoldback[role] = false
    this.roleConfirmSince[role] = null
    this.roleCooldownUntil[role] = -Infinity
    this.active[role] = false
    if (this.mode === 'lockstep') {
      this.deactivateAll()
    } else if (!this.active.official && !this.active.commentary) {
      this.mode = 'idle'
    }
    this.lockstepConfirmSince = null
    this.lockstepCooldownUntil = -Infinity
    return this.activeChanged(wasActive)
  }

  /** Full reset (dispose/reset). */
  resetAll(): boolean {
    const wasActive = this.activeSnapshot()
    this.deactivateAll()
    this.clearConfirmTimers()
    for (const role of SOURCE_ROLES) {
      this.manualHoldback[role] = false
      this.roleCooldownUntil[role] = -Infinity
    }
    this.lockstepCooldownUntil = -Infinity
    this.lastStepAtMs = null
    return this.activeChanged(wasActive)
  }

  step(input: LiveDriftStepInput): LiveDriftDecision {
    const wasActive = this.activeSnapshot()
    const { nowMs, enabled, globallySuspended, globalPerfSuspended, pairAligned, bothLive, roles } = input

    if (!Number.isFinite(nowMs)) {
      this.deactivateAll()
      this.clearConfirmTimers()
      this.lastStepAtMs = null
      return this.buildDecision(wasActive, [])
    }

    const schedulingGap = this.lastStepAtMs !== null
      && (nowMs < this.lastStepAtMs || nowMs - this.lastStepAtMs > MAX_CONFIRM_STEP_GAP_MS)
    if (schedulingGap) {
      this.clearConfirmTimers()
    }
    this.lastStepAtMs = nowMs

    if (!enabled || globallySuspended) {
      const hadActive = this.isActive
      this.deactivateAll()
      this.clearConfirmTimers()
      if (globalPerfSuspended || (hadActive && globallySuspended)) {
        const until = nowMs + (globalPerfSuspended ? LIVE_DRIFT_STARVE_COOLDOWN_MS : LIVE_DRIFT_COMPLETE_COOLDOWN_MS)
        this.lockstepCooldownUntil = Math.max(this.lockstepCooldownUntil, until)
        for (const role of SOURCE_ROLES) {
          this.roleCooldownUntil[role] = Math.max(this.roleCooldownUntil[role], until)
        }
      }
      return this.buildDecision(wasActive, [])
    }

    // Clear manual holdback naturally once playback has returned near the live edge.
    if (pairAligned && bothLive) {
      const lagO = roles.official.lagSeconds
      const lagC = roles.commentary.lagSeconds
      if (isFiniteNonNegative(lagO) && isFiniteNonNegative(lagC)) {
        if (Math.min(lagO, lagC) <= LIVE_DRIFT_MANUAL_HOLDBACK_CLEAR_LAG_SECONDS) {
          this.manualHoldback.official = false
          this.manualHoldback.commentary = false
        }
      }
    } else if (!pairAligned) {
      for (const role of SOURCE_ROLES) {
        const info = roles[role]
        if (info.isLive && isFiniteNonNegative(info.lagSeconds)
          && info.lagSeconds <= LIVE_DRIFT_MANUAL_HOLDBACK_CLEAR_LAG_SECONDS) {
          this.manualHoldback[role] = false
        }
      }
    }

    if (pairAligned) {
      // Mixed live + VOD aligned pair must never run background drift catch-up.
      if (!bothLive) {
        this.deactivateAll()
        this.clearConfirmTimers()
        return this.buildDecision(wasActive, [])
      }
      if (this.mode === 'independent') {
        this.deactivateAll()
        this.clearConfirmTimers()
      }
      const completed = this.stepLockstep(nowMs, roles)
      return this.buildDecision(wasActive, completed)
    }

    if (this.mode === 'lockstep') {
      this.deactivateAll()
      this.clearConfirmTimers()
    }
    const completed = this.stepIndependent(nowMs, roles)
    return this.buildDecision(wasActive, completed)
  }

  private stepLockstep(nowMs: number, roles: Record<SourceRole, LiveDriftRoleInput>): SourceRole[] {
    const o = roles.official
    const c = roles.commentary
    const perfBlocked = o.perfConstrained || c.perfConstrained
    const blocked = perfBlocked
      || !o.eligible || !c.eligible
      || this.manualHoldback.official || this.manualHoldback.commentary
      || !isFiniteNonNegative(o.lagSeconds) || !isFiniteNonNegative(c.lagSeconds)
      || !isFiniteNonNegative(o.bufferAheadSeconds) || !isFiniteNonNegative(c.bufferAheadSeconds)

    if (blocked) {
      const wasLockstep = this.mode === 'lockstep'
      this.deactivateAll()
      this.lockstepConfirmSince = null
      if (perfBlocked || wasLockstep) {
        this.lockstepCooldownUntil = Math.max(this.lockstepCooldownUntil, nowMs + LIVE_DRIFT_STARVE_COOLDOWN_MS)
      }
      return []
    }

    const sharedLag = Math.min(o.lagSeconds!, c.lagSeconds!)
    const floorO = Math.max(0, Number.isFinite(o.starveFloorSeconds) ? o.starveFloorSeconds : 1.5)
    const floorC = Math.max(0, Number.isFinite(c.starveFloorSeconds) ? c.starveFloorSeconds : 1.5)
    const starved = o.bufferAheadSeconds! <= floorO || c.bufferAheadSeconds! <= floorC
    const entryBufferOk = o.bufferAheadSeconds! > floorO + LIVE_DRIFT_ENTRY_FLOOR_CUSHION_SECONDS
      && c.bufferAheadSeconds! > floorC + LIVE_DRIFT_ENTRY_FLOOR_CUSHION_SECONDS

    if (this.mode === 'lockstep') {
      if (starved) {
        this.deactivateAll()
        this.lockstepConfirmSince = null
        this.lockstepCooldownUntil = Math.max(this.lockstepCooldownUntil, nowMs + LIVE_DRIFT_STARVE_COOLDOWN_MS)
        return []
      }
      if (sharedLag > LIVE_DRIFT_MAX_LAG_SECONDS) {
        this.deactivateAll()
        this.lockstepConfirmSince = null
        return []
      }
      if (sharedLag <= LIVE_DRIFT_EXIT_SECONDS) {
        this.deactivateAll()
        this.lockstepConfirmSince = null
        this.lockstepCooldownUntil = Math.max(this.lockstepCooldownUntil, nowMs + LIVE_DRIFT_COMPLETE_COOLDOWN_MS)
        return ['official', 'commentary']
      }
      return []
    }

    if (nowMs < this.lockstepCooldownUntil) {
      this.lockstepConfirmSince = null
      return []
    }

    if (sharedLag >= LIVE_DRIFT_ENTER_SECONDS && sharedLag <= LIVE_DRIFT_MAX_LAG_SECONDS && entryBufferOk) {
      this.lockstepConfirmSince ??= nowMs
      if (nowMs - this.lockstepConfirmSince >= LIVE_DRIFT_CONFIRM_MS) {
        this.mode = 'lockstep'
        this.active.official = true
        this.active.commentary = true
        this.lockstepConfirmSince = null
      }
    } else {
      this.lockstepConfirmSince = null
    }
    return []
  }

  private stepIndependent(nowMs: number, roles: Record<SourceRole, LiveDriftRoleInput>): SourceRole[] {
    const completed: SourceRole[] = []
    for (const role of SOURCE_ROLES) {
      const info = roles[role]
      const perfBlocked = info.perfConstrained
      const blocked = perfBlocked
        || !info.eligible
        || this.manualHoldback[role]
        || !isFiniteNonNegative(info.lagSeconds)
        || !isFiniteNonNegative(info.bufferAheadSeconds)

      if (blocked) {
        const wasRoleActive = this.active[role]
        this.active[role] = false
        this.roleConfirmSince[role] = null
        if (perfBlocked || wasRoleActive) {
          this.roleCooldownUntil[role] = Math.max(this.roleCooldownUntil[role], nowMs + LIVE_DRIFT_STARVE_COOLDOWN_MS)
        }
        continue
      }

      const lag = info.lagSeconds!
      const floor = Math.max(0, Number.isFinite(info.starveFloorSeconds) ? info.starveFloorSeconds : 1.5)
      const starved = info.bufferAheadSeconds! <= floor
      const entryBufferOk = info.bufferAheadSeconds! > floor + LIVE_DRIFT_ENTRY_FLOOR_CUSHION_SECONDS

      if (this.active[role]) {
        if (starved) {
          this.active[role] = false
          this.roleConfirmSince[role] = null
          this.roleCooldownUntil[role] = Math.max(this.roleCooldownUntil[role], nowMs + LIVE_DRIFT_STARVE_COOLDOWN_MS)
        } else if (lag > LIVE_DRIFT_MAX_LAG_SECONDS) {
          this.active[role] = false
          this.roleConfirmSince[role] = null
        } else if (lag <= LIVE_DRIFT_EXIT_SECONDS) {
          this.active[role] = false
          this.roleConfirmSince[role] = null
          this.roleCooldownUntil[role] = Math.max(this.roleCooldownUntil[role], nowMs + LIVE_DRIFT_COMPLETE_COOLDOWN_MS)
          completed.push(role)
        }
        continue
      }

      if (nowMs < this.roleCooldownUntil[role]) {
        this.roleConfirmSince[role] = null
        continue
      }

      if (lag >= LIVE_DRIFT_ENTER_SECONDS && lag <= LIVE_DRIFT_MAX_LAG_SECONDS && entryBufferOk) {
        this.roleConfirmSince[role] ??= nowMs
        if (nowMs - this.roleConfirmSince[role]! >= LIVE_DRIFT_CONFIRM_MS) {
          this.active[role] = true
          this.roleConfirmSince[role] = null
        }
      } else {
        this.roleConfirmSince[role] = null
      }
    }

    this.mode = this.active.official || this.active.commentary ? 'independent' : 'idle'
    return completed
  }

  private deactivateAll(): void {
    this.mode = 'idle'
    this.active.official = false
    this.active.commentary = false
  }

  private clearConfirmTimers(): void {
    this.lockstepConfirmSince = null
    this.roleConfirmSince.official = null
    this.roleConfirmSince.commentary = null
  }

  private activeSnapshot(): Record<SourceRole, boolean> {
    return { official: this.active.official, commentary: this.active.commentary }
  }

  private activeChanged(previous: Record<SourceRole, boolean>): boolean {
    return previous.official !== this.active.official || previous.commentary !== this.active.commentary
  }

  private buildDecision(previous: Record<SourceRole, boolean>, completedRoles: SourceRole[]): LiveDriftDecision {
    const activeRoles = SOURCE_ROLES.filter(role => this.active[role])
    return {
      rates: {
        official: this.active.official ? LIVE_DRIFT_CATCHUP_RATE : 1,
        commentary: this.active.commentary ? LIVE_DRIFT_CATCHUP_RATE : 1,
      },
      activeRoles,
      mode: this.mode,
      completedRoles,
      changed: this.activeChanged(previous),
    }
  }
}
