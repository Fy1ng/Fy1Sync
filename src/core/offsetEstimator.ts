import {
  MAX_OFFSET_SECONDS,
  MIN_SYNC_CONFIDENCE,
  OFFSET_DEADBAND_SECONDS,
  offsetLimitForDirection,
  resolveOffsetLimits,
  type ClockJumpEvent,
  type OffsetLimit,
} from './types'

/**
 * Converts countdown jumps from both sources into a signed delay estimate.
 *
 * Two streams five seconds apart rarely show the same countdown number inside one
 * 2-3s window, so jumps are not paired by text. Each jump is instead converted into a
 * "countdown zero anchor": the wall-clock time at which that stream would reach 0:00.
 *
 *   anchorMs = wallTimeMs + toSeconds * 1000
 *   residual = (commentaryAnchor - officialAnchor) / 1000
 *
 * The anchor uses the browser's high-resolution clock because it is the only timeline
 * the two media elements share. A stalled or paused source makes its anchors diverge,
 * which the spread check below rejects.
 */

export type OffsetRejection =
  | 'no-official-jump'
  | 'no-commentary-jump'
  | 'unstable-official'
  | 'unstable-commentary'
  | 'low-confidence'
  | 'out-of-range'

export type OffsetEstimate = {
  status: 'ok'
  /** Additional offset needed on top of the offset already applied. */
  residualSeconds: number
  /** Total offset the player should carry after this estimate. */
  totalOffsetSeconds: number
  /** Which source should be rewound to reach `totalOffsetSeconds`. */
  direction: 'official' | 'commentary' | 'none'
  rewindSeconds: number
  confidence: number
  officialAnchorSpread: number
  commentaryAnchorSpread: number
  officialEvents: number
  commentaryEvents: number
}

export type OffsetResult = OffsetEstimate | { status: 'rejected'; reason: OffsetRejection }

export type EstimateOptions = {
  /** Offset already applied to the player, in seconds. */
  appliedOffsetSeconds?: number
  /** Maximum accepted anchor spread within one source, in seconds. */
  maxAnchorSpreadSeconds?: number
  minConfidence?: number
  maxOffsetSeconds?: OffsetLimit
  deadbandSeconds?: number
}

/** Wall-clock milliseconds at which a stream showing this jump reaches 0:00. */
export function clockAnchorMs(event: Pick<ClockJumpEvent, 'wallTime' | 'toSeconds'>): number {
  return event.wallTime + event.toSeconds * 1000
}

export function median(values: readonly number[]): number {
  if (values.length === 0 || values.some((value) => Number.isNaN(value))) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  if (sorted.length % 2 === 1) return sorted[middle]!
  return (sorted[middle - 1]! + sorted[middle]!) / 2
}

function spread(values: readonly number[]): number {
  if (values.some((value) => !Number.isFinite(value))) return Number.NaN
  if (values.length < 2) return 0
  let min = values[0]!
  let max = values[0]!
  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }
  return max - min
}

export function estimateOffset(
  officialEvents: readonly ClockJumpEvent[],
  commentaryEvents: readonly ClockJumpEvent[],
  options: EstimateOptions = {},
): OffsetResult {
  const applied = options.appliedOffsetSeconds ?? 0
  const maxSpread = options.maxAnchorSpreadSeconds ?? 0.35
  const minConfidence = options.minConfidence ?? MIN_SYNC_CONFIDENCE
  const maxOffset = options.maxOffsetSeconds ?? MAX_OFFSET_SECONDS
  const deadband = options.deadbandSeconds ?? OFFSET_DEADBAND_SECONDS

  if (officialEvents.length === 0) return { status: 'rejected', reason: 'no-official-jump' }
  if (commentaryEvents.length === 0) return { status: 'rejected', reason: 'no-commentary-jump' }

  const officialAnchors = officialEvents.map(clockAnchorMs)
  const commentaryAnchors = commentaryEvents.map(clockAnchorMs)
  if (officialAnchors.some((anchor) => !Number.isFinite(anchor))) {
    return { status: 'rejected', reason: 'unstable-official' }
  }
  if (commentaryAnchors.some((anchor) => !Number.isFinite(anchor))) {
    return { status: 'rejected', reason: 'unstable-commentary' }
  }
  const officialSpread = spread(officialAnchors) / 1000
  const commentarySpread = spread(commentaryAnchors) / 1000

  if (!Number.isFinite(officialSpread) || !(officialSpread <= maxSpread)) {
    return { status: 'rejected', reason: 'unstable-official' }
  }
  if (!Number.isFinite(commentarySpread) || !(commentarySpread <= maxSpread)) {
    return { status: 'rejected', reason: 'unstable-commentary' }
  }

  let confidence = Infinity
  for (const event of [...officialEvents, ...commentaryEvents]) {
    if (!Number.isFinite(event.confidence)) {
      return { status: 'rejected', reason: 'low-confidence' }
    }
    confidence = Math.min(confidence, event.confidence)
  }
  if (!Number.isFinite(confidence) || !(confidence >= minConfidence)) {
    return { status: 'rejected', reason: 'low-confidence' }
  }

  const residual = (median(commentaryAnchors) - median(officialAnchors)) / 1000
  const total = applied + residual
  const directionalMax = offsetLimitForDirection(total, maxOffset)
  if (!Number.isFinite(residual) || !Number.isFinite(total) || !(Math.abs(total) <= directionalMax)) {
    return { status: 'rejected', reason: 'out-of-range' }
  }

  const aligned = Number.isFinite(deadband) && Math.abs(total) <= deadband
  return {
    status: 'ok',
    residualSeconds: round(residual),
    totalOffsetSeconds: round(total),
    direction: aligned ? 'none' : total > 0 ? 'official' : 'commentary',
    rewindSeconds: aligned ? 0 : round(Math.abs(total)),
    confidence: round(confidence),
    officialAnchorSpread: round(officialSpread),
    commentaryAnchorSpread: round(commentarySpread),
    officialEvents: officialEvents.length,
    commentaryEvents: commentaryEvents.length,
  }
}

export const OFFSET_REJECTION_TEXT: Record<OffsetRejection, string> = {
  'no-official-jump': '没读到画面的倒计时',
  'no-commentary-jump': '没读到解说的倒计时',
  'unstable-official': '画面倒计时不稳定',
  'unstable-commentary': '解说倒计时不稳定',
  'low-confidence': '没能确认倒计时，请检查选框',
  'out-of-range': '两路相差超过 60 秒，请确认是同一局或先追新',
}

export function offsetRejectionText(reason: OffsetRejection, maxOffset: OffsetLimit = MAX_OFFSET_SECONDS): string {
  if (reason !== 'out-of-range') return OFFSET_REJECTION_TEXT[reason]
  const bounds = resolveOffsetLimits(maxOffset)
  const official = Math.round(bounds.official)
  const commentary = Math.round(bounds.commentary)
  if (official !== commentary) {
    return `两路相差超过支持范围（画面最多 ${official} 秒，解说最多 ${commentary} 秒），请确认是同一局或先追新`
  }
  return `两路相差超过 ${official} 秒，请确认是同一局或先追新`
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}
