import type { RoiRect } from '../core/profileSchema'
import type { SourceRole } from '../core/types'
import { DEFAULT_SCENE_SENSITIVITY, type SceneRelationStatus } from './frameHashCore.mjs'

export const BASELINE_MATCH_MS = 1500
/** Long enough to ignore ~4 s instant replays and brief cutaways without ping-ponging. */
export const DIVERGE_SWITCH_MS = 6000
export const RECOVER_SWITCH_MS = 3000
/** Minimum dwell time after an automatic role switch before reversing direction. */
export const MIN_DWELL_MS = 5000
/** Extra divergence confirmation required if another auto-switch happened recently. */
export const RESWITCH_HYSTERESIS_MS = 3000
export const PINGPONG_WINDOW_MS = 20_000
/** Cooldown after timeline transitions (seek, offset change, stall, reconnect, quality switch). */
export const RESET_COOLDOWN_MS = 3000
export const MAX_STEP_MS = 1000
/** Backoff and attempt budget for background drift realignment within one auto-switch episode. */
export const REALIGN_RETRY_COOLDOWN_MS = 15_000
export const MAX_AUTO_REALIGN_ATTEMPTS = 2
/** Unified area ceiling for dynamic scene masks across projection and worker comparison. */
export const MAX_SCENE_EXTRA_MASK_AREA = 0.45

export type AutoSwitchSensitivityPreset = 'conservative' | 'balanced' | 'sensitive' | 'custom'
export type AutoSwitchFixedPreset = Exclude<AutoSwitchSensitivityPreset, 'custom'>

export interface AutoSwitchSensitivitySettings {
  preset: AutoSwitchSensitivityPreset
  /** Custom visual divergence sensitivity (0 = most conservative, 50 = standard, 100 = most sensitive). */
  visual: number
  /** Custom continuous divergence duration before switching to commentary, seconds. */
  divergeSeconds: number
  /** Custom continuous recovery duration before returning to official / realigning, seconds. */
  recoverSeconds: number
}

export interface AutoSwitchTimingConfig {
  divergeSwitchMs: number
  recoverSwitchMs: number
  minDwellMs: number
  reswitchHysteresisMs: number
}

export interface ResolvedAutoSwitchSensitivity extends AutoSwitchTimingConfig {
  preset: AutoSwitchSensitivityPreset
  visual: number
  divergeSeconds: number
  recoverSeconds: number
}

export const AUTO_SWITCH_VISUAL_MIN = 0
export const AUTO_SWITCH_VISUAL_MAX = 100
export const AUTO_SWITCH_VISUAL_STEP = 5
export const AUTO_SWITCH_DIVERGE_MIN_SECONDS = 2
export const AUTO_SWITCH_DIVERGE_MAX_SECONDS = 15
export const AUTO_SWITCH_RECOVER_MIN_SECONDS = 1
export const AUTO_SWITCH_RECOVER_MAX_SECONDS = 10
export const AUTO_SWITCH_SECONDS_STEP = 0.5

export const AUTO_SWITCH_SENSITIVITY_PRESETS: Record<
  AutoSwitchFixedPreset,
  { visual: number; divergeSeconds: number; recoverSeconds: number }
> = {
  conservative: { visual: 25, divergeSeconds: 9, recoverSeconds: 4 },
  balanced: { visual: DEFAULT_SCENE_SENSITIVITY, divergeSeconds: DIVERGE_SWITCH_MS / 1000, recoverSeconds: RECOVER_SWITCH_MS / 1000 },
  sensitive: { visual: 75, divergeSeconds: 3.5, recoverSeconds: 2 },
}

export const DEFAULT_AUTO_SWITCH_SENSITIVITY: AutoSwitchSensitivitySettings = {
  preset: 'balanced',
  ...AUTO_SWITCH_SENSITIVITY_PRESETS.balanced,
}

function clampSteppedNumber(value: unknown, min: number, max: number, step: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.min(max, Math.max(min, value))
  const snapped = Math.round(clamped / step) * step
  return Math.min(max, Math.max(min, Math.round(snapped * 100) / 100))
}

export function normalizeAutoSwitchSensitivity(raw: unknown): AutoSwitchSensitivitySettings {
  const stored = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<AutoSwitchSensitivitySettings>
  const preset: AutoSwitchSensitivityPreset =
    stored.preset === 'conservative'
    || stored.preset === 'balanced'
    || stored.preset === 'sensitive'
    || stored.preset === 'custom'
      ? stored.preset
      : DEFAULT_AUTO_SWITCH_SENSITIVITY.preset
  const visual = typeof stored.visual === 'number' && Number.isFinite(stored.visual)
    ? Math.min(AUTO_SWITCH_VISUAL_MAX, Math.max(AUTO_SWITCH_VISUAL_MIN, Math.round(stored.visual)))
    : DEFAULT_AUTO_SWITCH_SENSITIVITY.visual
  return {
    preset,
    visual,
    divergeSeconds: clampSteppedNumber(
      stored.divergeSeconds,
      AUTO_SWITCH_DIVERGE_MIN_SECONDS,
      AUTO_SWITCH_DIVERGE_MAX_SECONDS,
      AUTO_SWITCH_SECONDS_STEP,
      DEFAULT_AUTO_SWITCH_SENSITIVITY.divergeSeconds,
    ),
    recoverSeconds: clampSteppedNumber(
      stored.recoverSeconds,
      AUTO_SWITCH_RECOVER_MIN_SECONDS,
      AUTO_SWITCH_RECOVER_MAX_SECONDS,
      AUTO_SWITCH_SECONDS_STEP,
      DEFAULT_AUTO_SWITCH_SENSITIVITY.recoverSeconds,
    ),
  }
}

export function resolveAutoSwitchSensitivity(
  settings?: Partial<AutoSwitchSensitivitySettings> | null,
): ResolvedAutoSwitchSensitivity {
  const normalized = normalizeAutoSwitchSensitivity(settings)
  const effective = normalized.preset === 'custom'
    ? {
        visual: normalized.visual,
        divergeSeconds: normalized.divergeSeconds,
        recoverSeconds: normalized.recoverSeconds,
      }
    : AUTO_SWITCH_SENSITIVITY_PRESETS[normalized.preset]
  const divergeSwitchMs = Math.round(effective.divergeSeconds * 1000)
  const recoverSwitchMs = Math.round(effective.recoverSeconds * 1000)
  const minDwellMs = Math.max(1500, Math.min(MIN_DWELL_MS, Math.round((divergeSwitchMs * 5) / 6)))
  const reswitchHysteresisMs = Math.max(1000, Math.min(5000, Math.round(divergeSwitchMs * 0.5)))
  return {
    preset: normalized.preset,
    visual: effective.visual,
    divergeSeconds: effective.divergeSeconds,
    recoverSeconds: effective.recoverSeconds,
    divergeSwitchMs,
    recoverSwitchMs,
    minDwellMs,
    reswitchHysteresisMs,
  }
}

const DEFAULT_TIMING: AutoSwitchTimingConfig = {
  divergeSwitchMs: DIVERGE_SWITCH_MS,
  recoverSwitchMs: RECOVER_SWITCH_MS,
  minDwellMs: MIN_DWELL_MS,
  reswitchHysteresisMs: RESWITCH_HYSTERESIS_MS,
}

function normalizeTiming(timing?: Partial<AutoSwitchTimingConfig>): AutoSwitchTimingConfig {
  if (!timing) return DEFAULT_TIMING
  const positiveOr = (value: number | undefined, fallback: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
  return {
    divergeSwitchMs: positiveOr(
      timing.divergeSwitchMs,
      DIVERGE_SWITCH_MS,
      AUTO_SWITCH_DIVERGE_MIN_SECONDS * 1000,
      AUTO_SWITCH_DIVERGE_MAX_SECONDS * 1000,
    ),
    recoverSwitchMs: positiveOr(
      timing.recoverSwitchMs,
      RECOVER_SWITCH_MS,
      AUTO_SWITCH_RECOVER_MIN_SECONDS * 1000,
      AUTO_SWITCH_RECOVER_MAX_SECONDS * 1000,
    ),
    minDwellMs: positiveOr(timing.minDwellMs, MIN_DWELL_MS, 1000, 15_000),
    reswitchHysteresisMs: positiveOr(timing.reswitchHysteresisMs, RESWITCH_HYSTERESIS_MS, 0, 10_000),
  }
}

export const DRIFT_REMINDER_TOAST = '比赛画面已恢复但两路已错开，请点击「自动对齐」后再切回主画面'

export type AutoSwitchAction =
  | { type: 'none' }
  | { type: 'switch'; role: SourceRole; toast: string }
  | { type: 'realign'; token: number; episodeId: number; startCooldownEpoch: number }
  | { type: 'notify'; toast: string }

export type RealignOutcome = 'not-started' | 'cancelled' | 'failed' | 'succeeded'

export interface AutoSwitchStepInput {
  /** Current monotonic action timestamp (ms) used for cooldowns, dwell, and retry backoff. */
  at: number
  /** Capture timestamp (ms, same monotonic clock) of the scene evidence used for continuous duration accumulation. */
  evidenceAt?: number
  relation: SceneRelationStatus
  mainRole: SourceRole
  enabled: boolean
  backToOfficial: boolean
  playable: boolean
  /** True when automatic alignment is enabled, authorized, and ready to realign drifted streams. */
  canAutoRealign?: boolean
  /** Suppresses automatic main/secondary swaps (e.g. while S5 quick-switch or enhanced PiP is active). */
  suppressed?: boolean
  /** Optional custom confirmation/hysteresis durations derived from sensitivity settings. */
  timing?: Partial<AutoSwitchTimingConfig>
}

interface RealignState {
  token: number
  episodeId: number
  inFlight: boolean
  lastFinishedAt: number
  attempts: number
}

/**
 * Project a full-frame rectangle (such as the saved commentary camera crop) into the
 * proportional coordinate space of a `frameHashRegions` crop. Oversized crops are ignored
 * so they can never starve the comparison of visible blocks.
 */
export function projectCropToRegion(crop: RoiRect | null | undefined, region: RoiRect): RoiRect | null {
  if (!crop || region.w <= 0 || region.h <= 0) return null
  const x0 = Math.max(crop.x, region.x)
  const y0 = Math.max(crop.y, region.y)
  const x1 = Math.min(crop.x + crop.w, region.x + region.w)
  const y1 = Math.min(crop.y + crop.h, region.y + region.h)
  if (x1 <= x0 || y1 <= y0) return null
  const round = (v: number): number => Math.round(v * 1e6) / 1e6
  const projected: RoiRect = {
    x: round((x0 - region.x) / region.w),
    y: round((y0 - region.y) / region.h),
    w: round((x1 - x0) / region.w),
    h: round((y1 - y0) / region.h),
  }
  if (projected.w * projected.h >= MAX_SCENE_EXTRA_MASK_AREA) return null
  return projected
}

/**
 * Hysteresis state machine for switching between official and commentary pictures when
 * aligned streams diverge (e.g. caster opens a stats page or intermission game).
 *
 * Observation resets (`resetObservation`) are strictly decoupled from switch ownership
 * (`resetAll` / `disable` / `onManualRoleChange` / `onExternalTakeover`), so stalls,
 * reconnects, buffer revivals, or quality switches never strand the viewer on commentary.
 */
export class AutoSwitchCommentaryController {
  private alignedBaseline = false
  private autoSwitchedValue = false
  private switchEpisodeId = 0
  private manualOverride = false

  private lastEvidenceAt: number | null = null
  private baselineSince: number | null = null
  private matchedRecoverSince: number | null = null
  private driftedRecoverSince: number | null = null
  private overrideClearSince: number | null = null
  private divergedMs = 0
  private divergedLastAt: number | null = null

  private lastAutoSwitchAt: number | null = null
  private cooldownUntil = Number.NEGATIVE_INFINITY
  private observationCooldownEpoch = 0
  private driftNotified = false
  private realignTokenSeq = 0
  private realignState: RealignState | null = null

  get autoSwitched(): boolean {
    return this.autoSwitchedValue
  }

  get hasAlignedBaseline(): boolean {
    return this.alignedBaseline
  }

  get episodeId(): number {
    return this.switchEpisodeId
  }

  get cooldownEpoch(): number {
    return this.observationCooldownEpoch
  }

  inCooldown(at: number): boolean {
    return at < this.cooldownUntil
  }

  /**
   * Record that alignment succeeded for the current stream pair without wiping return ownership.
   * When `expectedCooldownEpoch` is provided, preserves any newer observation cooldown installed
   * after the alignment run began.
   */
  markAligned(options: { clearCooldown?: boolean; expectedCooldownEpoch?: number } = {}): void {
    this.alignedBaseline = true
    this.driftNotified = false
    this.clearTimers()
    const shouldClearCooldown = options.clearCooldown !== false
      && (options.expectedCooldownEpoch === undefined || options.expectedCooldownEpoch === this.observationCooldownEpoch)
    if (shouldClearCooldown) {
      this.cooldownUntil = Number.NEGATIVE_INFINITY
    }
  }

  /**
   * Invalidate scene observation and arm a settle cooldown after timeline transitions (stall,
   * reconnect, buffer revival, quality switch, seek, offset nudge, crop edit).
   *
   * Strictly preserves `autoSwitchedValue`, `switchEpisodeId`, `lastAutoSwitchAt`, `manualOverride`,
   * and episode `realignState`, and never shortens an existing longer cooldown when `cooldownMs === 0`.
   */
  resetObservation(at: number, cooldownMs = RESET_COOLDOWN_MS): void {
    this.alignedBaseline = false
    this.driftNotified = false
    this.clearTimers()
    if (cooldownMs > 0) {
      const target = at + cooldownMs
      if (target > this.cooldownUntil) {
        this.cooldownUntil = target
      }
      this.observationCooldownEpoch += 1
    }
  }

  /**
   * Full reset clearing both observation state and auto-switch ownership (used on committed source
   * replacement, source unload, or session disposal).
   */
  resetAll(at: number, cooldownMs = 0): void {
    this.alignedBaseline = false
    this.autoSwitchedValue = false
    this.manualOverride = false
    this.lastAutoSwitchAt = null
    this.driftNotified = false
    this.realignState = null
    this.clearTimers()
    this.cooldownUntil = cooldownMs > 0 ? at + cooldownMs : Number.NEGATIVE_INFINITY
    this.observationCooldownEpoch += 1
  }

  /** Disable auto-switch completely and relinquish any active ownership. */
  disable(): void {
    this.alignedBaseline = false
    this.autoSwitchedValue = false
    this.manualOverride = false
    this.lastAutoSwitchAt = null
    this.driftNotified = false
    this.realignState = null
    this.clearTimers()
    this.cooldownUntil = Number.NEGATIVE_INFINITY
    this.observationCooldownEpoch += 1
  }

  /** Clear transient accumulation while paused, seeking, suppressed, interrupted, or re-aligning. */
  clearTimers(): void {
    this.lastEvidenceAt = null
    this.baselineSince = null
    this.matchedRecoverSince = null
    this.driftedRecoverSince = null
    this.overrideClearSince = null
    this.divergedMs = 0
    this.divergedLastAt = null
  }

  /** Respect a viewer's explicit picture switch during an active divergence episode. */
  onManualRoleChange(nextRole: SourceRole): void {
    if (this.autoSwitchedValue && nextRole === 'official') {
      this.manualOverride = true
    }
    this.autoSwitchedValue = false
    this.lastAutoSwitchAt = null
    this.driftNotified = false
    this.realignState = null
    this.clearTimers()
  }

  /** Relinquish auto-switch ownership to another controller (e.g. S5 quick-switch or empty-slot fallback). */
  onExternalTakeover(): void {
    this.autoSwitchedValue = false
    this.lastAutoSwitchAt = null
    this.driftNotified = false
    this.realignState = null
    this.clearTimers()
  }

  /**
   * Unconditionally settle the in-flight state of a background realign token for the active episode,
   * and separately gate `markAligned()` via `allowMarkAligned` + `startCooldownEpoch`.
   */
  onRealignOutcome(
    token: number,
    outcome: RealignOutcome,
    at: number,
    options: { allowMarkAligned?: boolean; startCooldownEpoch?: number } = {},
  ): void {
    const active = this.realignState
    if (!active || active.token !== token || active.episodeId !== this.switchEpisodeId) return
    active.inFlight = false
    if (outcome === 'not-started') {
      active.attempts = Math.max(0, active.attempts - 1)
      return
    }
    // Preserve attempts & backoff for this episode even on silent no-op `succeeded` so persistent
    // `drifted` scenes cannot bypass backoff or attempt limits.
    active.lastFinishedAt = at
    if (outcome === 'succeeded' && options.allowMarkAligned) {
      this.markAligned({
        clearCooldown: true,
        ...(options.startCooldownEpoch !== undefined ? { expectedCooldownEpoch: options.startCooldownEpoch } : {}),
      })
    }
  }

  step(input: AutoSwitchStepInput): AutoSwitchAction {
    if (!input.enabled) {
      this.disable()
      return { type: 'none' }
    }
    if (!input.playable || input.suppressed || input.at < this.cooldownUntil) {
      this.clearTimers()
      return { type: 'none' }
    }

    const evidenceAt = input.evidenceAt ?? input.at
    if (
      this.lastEvidenceAt !== null
      && (evidenceAt < this.lastEvidenceAt || evidenceAt - this.lastEvidenceAt > MAX_STEP_MS)
    ) {
      // Gap > MAX_STEP_MS or non-monotonic jump: clear all continuous accumulation and re-anchor at 0 ms.
      this.clearTimers()
    }
    const prevEvidenceAt = this.lastEvidenceAt
    this.lastEvidenceAt = evidenceAt
    const timing = normalizeTiming(input.timing)

    switch (input.relation) {
      case 'matched': {
        this.divergedMs = 0
        this.divergedLastAt = null
        this.driftedRecoverSince = null
        this.driftNotified = false

        if (!this.alignedBaseline) {
          if (this.baselineSince === null) {
            this.baselineSince = evidenceAt
          } else if (evidenceAt - this.baselineSince >= BASELINE_MATCH_MS) {
            this.alignedBaseline = true
          }
        } else {
          this.baselineSince = null
        }

        return this.advanceMatchedRecovery(input.at, evidenceAt, input.mainRole, input.backToOfficial, timing)
      }
      case 'drifted': {
        // Streams carry the same broadcast at a shifted playhead: never switch to commentary,
        // and never credit `drifted` toward `matched` recovery or `manualOverride` clearing.
        this.divergedMs = 0
        this.divergedLastAt = null
        this.baselineSince = null
        this.matchedRecoverSince = null
        this.overrideClearSince = null

        if (this.manualOverride) {
          this.driftedRecoverSince = null
          return { type: 'none' }
        }
        if (this.autoSwitchedValue && input.mainRole === 'commentary' && input.backToOfficial) {
          if (this.driftedRecoverSince === null) {
            this.driftedRecoverSince = evidenceAt
            return { type: 'none' }
          }
          if (evidenceAt - this.driftedRecoverSince < timing.recoverSwitchMs) {
            return { type: 'none' }
          }
          this.driftedRecoverSince = null

          const state = this.realignState && this.realignState.episodeId === this.switchEpisodeId
            ? this.realignState
            : null

          if (input.canAutoRealign) {
            if (state?.inFlight) return { type: 'none' }
            const attempts = state?.attempts ?? 0
            const lastFinishedAt = state?.lastFinishedAt ?? Number.NEGATIVE_INFINITY
            if (attempts < MAX_AUTO_REALIGN_ATTEMPTS) {
              if (attempts > 0 && input.at - lastFinishedAt < REALIGN_RETRY_COOLDOWN_MS) {
                return { type: 'none' }
              }
              const token = ++this.realignTokenSeq
              this.realignState = {
                token,
                episodeId: this.switchEpisodeId,
                inFlight: true,
                lastFinishedAt,
                attempts: attempts + 1,
              }
              return {
                type: 'realign',
                token,
                episodeId: this.switchEpisodeId,
                startCooldownEpoch: this.observationCooldownEpoch,
              }
            }
            if (!this.driftNotified) {
              this.driftNotified = true
              return { type: 'notify', toast: DRIFT_REMINDER_TOAST }
            }
            return { type: 'none' }
          }

          if (!this.driftNotified) {
            this.driftNotified = true
            return { type: 'notify', toast: DRIFT_REMINDER_TOAST }
          }
          return { type: 'none' }
        }
        this.driftedRecoverSince = null
        return { type: 'none' }
      }
      case 'diverged': {
        this.baselineSince = null
        this.matchedRecoverSince = null
        this.driftedRecoverSince = null
        this.overrideClearSince = null
        this.driftNotified = false

        if (this.alignedBaseline && !this.manualOverride && input.mainRole === 'official') {
          if (this.divergedLastAt === null) {
            // Anchor first qualifying sample with 0 ms elapsed (never pre-credit 500 ms).
            this.divergedLastAt = evidenceAt
            return { type: 'none' }
          }
          const dt = Math.max(0, Math.min(MAX_STEP_MS, evidenceAt - this.divergedLastAt))
          this.divergedLastAt = evidenceAt
          this.divergedMs += dt

          const recentSwitch = this.lastAutoSwitchAt !== null && input.at - this.lastAutoSwitchAt < PINGPONG_WINDOW_MS
          const requiredMs = recentSwitch ? timing.divergeSwitchMs + timing.reswitchHysteresisMs : timing.divergeSwitchMs
          const dwellSatisfied = this.lastAutoSwitchAt === null || input.at - this.lastAutoSwitchAt >= timing.minDwellMs
          if (this.divergedMs >= requiredMs && dwellSatisfied) {
            this.divergedMs = 0
            this.divergedLastAt = null
            this.autoSwitchedValue = true
            this.switchEpisodeId += 1
            this.realignState = null
            this.lastAutoSwitchAt = input.at
            return { type: 'switch', role: 'commentary', toast: '检测到画面不一致，已切换至解说画面' }
          }
        } else {
          this.divergedMs = 0
          this.divergedLastAt = null
        }
        return { type: 'none' }
      }
      case 'uncertain':
      case 'insufficient': {
        // Strict continuity for baseline, matched recovery, drifted recovery, and manual override clearing.
        this.baselineSince = null
        this.matchedRecoverSince = null
        this.driftedRecoverSince = null
        this.overrideClearSince = null
        if (this.divergedMs > 0) {
          const decayOrigin = this.divergedLastAt ?? prevEvidenceAt
          const dt = decayOrigin !== null ? Math.max(0, Math.min(MAX_STEP_MS, evidenceAt - decayOrigin)) : 0
          this.divergedMs = Math.max(0, this.divergedMs - dt * 0.5)
          this.divergedLastAt = this.divergedMs > 0 ? evidenceAt : null
        } else {
          this.divergedLastAt = null
        }
        return { type: 'none' }
      }
    }
  }

  private advanceMatchedRecovery(
    actionAt: number,
    evidenceAt: number,
    mainRole: SourceRole,
    backToOfficial: boolean,
    timing: AutoSwitchTimingConfig,
  ): AutoSwitchAction {
    if (this.manualOverride) {
      this.matchedRecoverSince = null
      if (this.overrideClearSince === null) {
        this.overrideClearSince = evidenceAt
        return { type: 'none' }
      }
      if (evidenceAt - this.overrideClearSince >= timing.recoverSwitchMs) {
        this.manualOverride = false
        this.overrideClearSince = null
      }
      return { type: 'none' }
    }
    this.overrideClearSince = null

    if (this.autoSwitchedValue && mainRole === 'commentary') {
      if (this.matchedRecoverSince === null) {
        this.matchedRecoverSince = evidenceAt
        return { type: 'none' }
      }
      const elapsed = evidenceAt - this.matchedRecoverSince
      if (!backToOfficial) {
        if (elapsed >= timing.recoverSwitchMs) {
          this.autoSwitchedValue = false
          this.matchedRecoverSince = null
          this.realignState = null
        }
        return { type: 'none' }
      }
      const dwellSatisfied = this.lastAutoSwitchAt === null || actionAt - this.lastAutoSwitchAt >= timing.minDwellMs
      if (elapsed >= timing.recoverSwitchMs && dwellSatisfied) {
        this.autoSwitchedValue = false
        this.matchedRecoverSince = null
        this.realignState = null
        this.lastAutoSwitchAt = actionAt
        return {
          type: 'switch',
          role: 'official',
          toast: '画面已恢复一致，已切回主画面',
        }
      }
      return { type: 'none' }
    }
    this.matchedRecoverSince = null
    return { type: 'none' }
  }
}
