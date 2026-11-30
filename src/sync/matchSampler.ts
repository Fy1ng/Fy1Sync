import type { OffsetEstimate } from '../core/offsetEstimator'
import type { SourceRole } from '../core/types'

export interface MatchRequest {
  windowMs: number
  appliedOffsetSeconds: number
  /** Verification must collect new evidence after playback settles. */
  fresh: boolean
  signal: { readonly aborted: boolean }
}

export interface MatchMeasurement {
  estimate?: OffsetEstimate
  message?: string
  samples: Record<SourceRole, number>
}

export interface MatchSampler {
  measure(request: MatchRequest): Promise<MatchMeasurement>
  probeResidual?(): Promise<number | null>
  dispose(): void
}
