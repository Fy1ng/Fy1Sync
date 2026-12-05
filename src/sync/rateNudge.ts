import type { SourceRole } from '../core/types'

export interface RateNudgeOptions {
  seekThresholdSeconds?: number
  deadbandSeconds?: number
  /** Proportional gain mapping seconds of error to rate offset; defaults to 0.25. */
  gain?: number
}

export type RateNudgeAction =
  | { kind: 'aligned'; rate: 1 }
  | { kind: 'seek'; rate: 1 }
  | { kind: 'rate'; role: SourceRole; rate: number }

/** Silent corrections at or above this boundary always require a seek. */
export const RATE_NUDGE_SEEK_BOUNDARY_SECONDS = 2

export function rateNudgeSeekThreshold(configured?: number): number {
  return Number.isFinite(configured)
    ? Math.max(0, Math.min(RATE_NUDGE_SEEK_BOUNDARY_SECONDS, configured!))
    : RATE_NUDGE_SEEK_BOUNDARY_SECONDS
}

/** A bounded proportional controller. Its input is measured media-time error. */
export function rateNudgeAction(
  errorSeconds: number,
  role: SourceRole,
  options: RateNudgeOptions = {},
): RateNudgeAction {
  if (!Number.isFinite(errorSeconds) || Math.abs(errorSeconds) >= rateNudgeSeekThreshold(options.seekThresholdSeconds)) {
    return { kind: 'seek', rate: 1 }
  }
  if (Math.abs(errorSeconds) <= (options.deadbandSeconds ?? 0.1)) {
    return { kind: 'aligned', rate: 1 }
  }
  // Keep controlling the original role after a small overshoot, rather than
  // accumulating needless rewind on both sources by changing roles each poll.
  const direction = role === 'official' ? 1 : -1
  const gain = Number.isFinite(options.gain) && options.gain! > 0 ? Math.min(1, options.gain!) : 0.25
  const adjustment = Math.max(-0.05, Math.min(0.05, errorSeconds * direction * gain))
  return { kind: 'rate', role, rate: Math.max(0.95, Math.min(1.05, 1 - adjustment)) }
}

/**
 * Conservative convergence-time estimate (seconds) to close `errorSeconds` down to
 * `deadbandSeconds` given the actual arbitrated peak inter-stream rate differential.
 */
export function estimateRateNudgeSeconds(
  errorSeconds: number,
  peakDifferential: number,
  options: Pick<RateNudgeOptions, 'deadbandSeconds' | 'gain'> = {},
): number {
  const magnitude = Math.abs(errorSeconds)
  const deadband = Math.max(1e-3, options.deadbandSeconds ?? 0.1)
  if (!Number.isFinite(magnitude)) return Infinity
  if (magnitude <= deadband) return 0
  if (!Number.isFinite(peakDifferential) || peakDifferential <= 1e-4) return Infinity
  const gain = Number.isFinite(options.gain) && options.gain! > 0 ? Math.min(1, options.gain!) : 0.25
  const effectiveGain = gain * Math.min(1, peakDifferential / 0.05)
  const knee = Math.min(magnitude, 0.05 / gain)
  const linearSeconds = Math.max(0, magnitude - knee) / peakDifferential
  const taperSeconds = knee > deadband ? Math.log(knee / deadband) / effectiveGain : 0
  return linearSeconds + taperSeconds
}
