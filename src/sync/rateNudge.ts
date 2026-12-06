import type { SourceRole } from '../core/types'

export interface RateNudgeOptions {
  seekThresholdSeconds?: number
  deadbandSeconds?: number
  /** Proportional gain mapping seconds of error to rate offset; defaults to 0.25 (audible) or 2.5 (silent). */
  gain?: number
  /** Whether the target role is currently silent (muted or volume <= 0), unlocking [0.75, 1.25]. */
  silent?: boolean
  /** Optional stricter lower rate bound clamped within the active role bounds. */
  minRate?: number
  /** Optional stricter upper rate bound clamped within the active role bounds. */
  maxRate?: number
}

export type RateNudgeAction =
  | { kind: 'aligned'; rate: 1 }
  | { kind: 'seek'; rate: 1 }
  | { kind: 'rate'; role: SourceRole; rate: number }

/** Silent corrections at or above this boundary always require a seek. */
export const RATE_NUDGE_SEEK_BOUNDARY_SECONDS = 2
export const AUDIBLE_MIN_NUDGE_RATE = 0.95
export const AUDIBLE_MAX_NUDGE_RATE = 1.05
export const SILENT_MIN_NUDGE_RATE = 0.75
export const SILENT_MAX_NUDGE_RATE = 1.25
export const AUDIBLE_DEFAULT_GAIN = 0.25
export const SILENT_DEFAULT_GAIN = 2.5
export const LIVE_NUDGE_MIN_HEADROOM_SECONDS = 0.25
export const LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS = 0.5
export const LIVE_WIDE_NUDGE_FULL_HEADROOM_SECONDS = 1.0

export function rateNudgeSeekThreshold(configured?: number): number {
  if (configured === undefined) return RATE_NUDGE_SEEK_BOUNDARY_SECONDS
  if (!Number.isFinite(configured)) return 0
  return Math.max(0, Math.min(RATE_NUDGE_SEEK_BOUNDARY_SECONDS, configured))
}

/** True when live forward headroom is missing/non-finite or strictly below the 0.25 s floor. */
export function isLiveHeadroomBlocked(headroomSeconds: number): boolean {
  return !Number.isFinite(headroomSeconds) || headroomSeconds < LIVE_NUDGE_MIN_HEADROOM_SECONDS
}

/**
 * Errors strictly above configured thresholds below 2 s require a seek, while
 * errors at or above the 2 s hard ceiling always require a seek.
 */
export function exceedsRateNudgeSeekThreshold(errorSeconds: number, configured?: number): boolean {
  if (!Number.isFinite(errorSeconds)) return true
  const magnitude = Math.abs(errorSeconds)
  if (magnitude >= RATE_NUDGE_SEEK_BOUNDARY_SECONDS) return true
  const threshold = rateNudgeSeekThreshold(configured)
  if (threshold <= 0) return true
  return threshold < RATE_NUDGE_SEEK_BOUNDARY_SECONDS ? magnitude > threshold : false
}

/**
 * Maximum safe acceleration rate (> 1) given remaining forward headroom before the live edge.
 * Halts acceleration below 0.25 s, caps wide speedup to 1.05x below 0.5 s, and smoothly
 * ramps 1.05x -> 1.25x across [0.5 s, 1.0 s] when `silent` is true.
 */
export function maxPositiveNudgeRateForHeadroom(
  headroomSeconds: number,
  silent: boolean,
  isLive: boolean,
): number {
  const ceiling = silent ? SILENT_MAX_NUDGE_RATE : AUDIBLE_MAX_NUDGE_RATE
  if (!isLive) return ceiling
  if (isLiveHeadroomBlocked(headroomSeconds)) {
    return 1
  }
  if (!silent || headroomSeconds < LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS) {
    return AUDIBLE_MAX_NUDGE_RATE
  }
  if (headroomSeconds >= LIVE_WIDE_NUDGE_FULL_HEADROOM_SECONDS) {
    return SILENT_MAX_NUDGE_RATE
  }
  const ratio = (headroomSeconds - LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS)
    / (LIVE_WIDE_NUDGE_FULL_HEADROOM_SECONDS - LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS)
  return Math.round((AUDIBLE_MAX_NUDGE_RATE + ratio * (SILENT_MAX_NUDGE_RATE - AUDIBLE_MAX_NUDGE_RATE)) * 1000) / 1000
}

export interface RoleRateLimits {
  readonly silent: boolean
  readonly isLive: boolean
  readonly headroom: number
  readonly minRate: number
  readonly maxRate: number
  readonly cappedMaxPositive: number
  readonly gain: number
}

/** Resolve unified nudge bounds, headroom cap, and gain for a single role. */
export function resolveRoleRateLimits(options: {
  readonly silent: boolean
  readonly isLive: boolean
  readonly headroomSeconds: number
  readonly audibleGain?: number
  readonly silentGain?: number
  readonly gainOverride?: number
}): RoleRateLimits {
  const { silent, isLive, headroomSeconds } = options
  const minRate = silent ? SILENT_MIN_NUDGE_RATE : AUDIBLE_MIN_NUDGE_RATE
  const cappedMaxPositive = maxPositiveNudgeRateForHeadroom(headroomSeconds, silent, isLive)
  const unblockedCeiling = silent ? SILENT_MAX_NUDGE_RATE : AUDIBLE_MAX_NUDGE_RATE
  const maxRate = cappedMaxPositive > 1 ? cappedMaxPositive : unblockedCeiling
  const gain = options.gainOverride
    ?? (silent ? (options.silentGain ?? SILENT_DEFAULT_GAIN) : (options.audibleGain ?? AUDIBLE_DEFAULT_GAIN))
  return {
    silent,
    isLive,
    headroom: headroomSeconds,
    minRate,
    maxRate,
    cappedMaxPositive,
    gain,
  }
}

/** Return the directional peak rate and maximum offset magnitude for ETA budgeting. */
export function directionalPeakNudge(
  rate: number,
  limits: Pick<RoleRateLimits, 'minRate' | 'maxRate' | 'cappedMaxPositive'>,
): { readonly peakRate: number; readonly maxRateOffset: number } {
  if (rate < 1) {
    return { peakRate: limits.minRate, maxRateOffset: 1 - limits.minRate }
  }
  const positivePeak = limits.cappedMaxPositive > 1 ? limits.cappedMaxPositive : limits.maxRate
  return { peakRate: positivePeak, maxRateOffset: positivePeak - 1 }
}

function resolveRateNudgeConfig(
  options: Pick<RateNudgeOptions, 'gain' | 'silent' | 'minRate' | 'maxRate'>,
): { minRate: number; maxRate: number; gain: number } {
  const silent = Boolean(options.silent)
  const baseMin = silent ? SILENT_MIN_NUDGE_RATE : AUDIBLE_MIN_NUDGE_RATE
  const baseMax = silent ? SILENT_MAX_NUDGE_RATE : AUDIBLE_MAX_NUDGE_RATE
  const minRate = Number.isFinite(options.minRate)
    ? Math.max(baseMin, Math.min(1, options.minRate!))
    : baseMin
  const maxRate = Number.isFinite(options.maxRate)
    ? Math.min(baseMax, Math.max(1, options.maxRate!))
    : baseMax
  const defaultGain = silent ? SILENT_DEFAULT_GAIN : AUDIBLE_DEFAULT_GAIN
  const gain = Number.isFinite(options.gain) && options.gain! > 0
    ? Math.min(10, options.gain!)
    : defaultGain
  return { minRate, maxRate, gain }
}

/** A bounded proportional controller. Its input is measured media-time error. */
export function rateNudgeAction(
  errorSeconds: number,
  role: SourceRole,
  options: RateNudgeOptions = {},
): RateNudgeAction {
  if (exceedsRateNudgeSeekThreshold(errorSeconds, options.seekThresholdSeconds)) {
    return { kind: 'seek', rate: 1 }
  }
  if (Math.abs(errorSeconds) <= (options.deadbandSeconds ?? 0.1)) {
    return { kind: 'aligned', rate: 1 }
  }
  // Keep controlling the original role after a small overshoot, rather than
  // accumulating needless rewind on both sources by changing roles each poll.
  const direction = role === 'official' ? 1 : -1
  const { minRate, maxRate, gain } = resolveRateNudgeConfig(options)
  const rawRate = 1 - errorSeconds * direction * gain
  const clampedRate = Math.max(minRate, Math.min(maxRate, rawRate))
  return { kind: 'rate', role, rate: Math.round(clampedRate * 1000) / 1000 }
}

/**
 * Conservative convergence-time estimate (seconds) to close `errorSeconds` down to
 * `deadbandSeconds` given the actual arbitrated peak inter-stream rate differential.
 */
export function estimateRateNudgeSeconds(
  errorSeconds: number,
  peakDifferential: number,
  options: Pick<RateNudgeOptions, 'deadbandSeconds' | 'gain' | 'silent' | 'minRate' | 'maxRate'> & {
    maxRateOffset?: number
  } = {},
): number {
  const magnitude = Math.abs(errorSeconds)
  const deadband = Math.max(1e-3, options.deadbandSeconds ?? 0.1)
  if (!Number.isFinite(magnitude)) return Infinity
  if (magnitude <= deadband) return 0
  if (!Number.isFinite(peakDifferential) || peakDifferential <= 1e-4) return Infinity
  const { minRate, maxRate, gain } = resolveRateNudgeConfig(options)
  const directionalMax = Number.isFinite(options.maxRateOffset) && options.maxRateOffset! > 0
    ? options.maxRateOffset!
    : Math.max(1 - minRate, maxRate - 1)
  const nominalOffset = Math.max(directionalMax, peakDifferential)
  const effectiveGain = gain * Math.min(1, peakDifferential / nominalOffset)
  const knee = Math.min(magnitude, nominalOffset / gain)
  const linearSeconds = Math.max(0, magnitude - knee) / peakDifferential
  const taperSeconds = knee > deadband ? Math.log(knee / deadband) / effectiveGain : 0
  return linearSeconds + taperSeconds
}
