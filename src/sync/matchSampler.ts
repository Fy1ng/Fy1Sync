import type { OffsetEstimate } from '../core/offsetEstimator'
import type { SourceRole } from '../core/types'

export type MatchFailureReason =
  | 'offset-out-of-range'
  | 'no-match'
  | 'ambiguous-sequence'
  | 'static-sequence'
  | 'inconsistent-motion'
  | 'not-playable'
  | 'interrupted'
  | 'cancelled'
  | 'worker-error'

/** Opaque token issued by `FrameHashSampler.beginFreshPreCapture()` to reuse clean settle-phase frames. */
export interface FreshCaptureBoundary {
  readonly __brand: 'FreshCaptureBoundary'
}

export interface MatchRequest {
  windowMs: number
  appliedOffsetSeconds: number
  /** Verification must collect new evidence after playback settles. */
  fresh: boolean
  freshBoundary?: FreshCaptureBoundary | null
  signal: { readonly aborted: boolean }
}

export interface MatchMeasurement {
  estimate?: OffsetEstimate
  message?: string
  reason?: MatchFailureReason
  /** Signed playhead gap (official ahead of commentary) when out of range. */
  measuredResidualSeconds?: number
  /** Signed total offset when out of range. */
  measuredOffsetSeconds?: number
  /** Active directional offset cap (seconds) that was exceeded when `reason === 'offset-out-of-range'`. */
  limitSeconds?: number
  samples: Record<SourceRole, number>
}

export interface MatchSampler {
  measure(request: MatchRequest): Promise<MatchMeasurement>
  probeResidual?(): Promise<number | null>
  dispose(): void
}
