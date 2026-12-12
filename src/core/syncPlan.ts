import {
  MAX_OFFSET_SECONDS,
  OFFSET_DEADBAND_SECONDS,
  resolveOffsetLimits,
  SOURCE_ROLES,
  type AppliedRewind,
  type MediaSnapshot,
  type OffsetLimit,
  type SourceRole,
  type Timebase,
} from './types'

/**
 * Offset semantics (sync design):
 *
 *   offset > 0  official is ahead -> rewind the official source by `offset`
 *   offset < 0  commentary is ahead -> rewind the commentary source by `abs(offset)`
 *   offset = 0  both sources aligned
 *
 * Offsets are applied *incrementally*: each source only moves by the difference
 * between the rewind it should carry and the rewind it already carries. That makes
 * "back to zero" restore the previously undelayed source as the common baseline,
 * makes sign flips restore the baseline before applying the new direction, and makes
 * a first `0 -> 0` change a no-op instead of overwriting user-chosen positions.
 */

export type SeekPlanEntry = {
  role: SourceRole
  from: number
  /** Target after clamping to the source's real seekable range (rounded to ms for display). */
  to: number
  /** Unrounded clamped target passed to MediaEngine so 0.01s no-op thresholds stay exact. */
  exactTo?: number
  /** Target before clamping. */
  requested: number
  clamped: boolean
  /** Seconds of the requested move that the seekable range could not absorb. */
  shortfall: number
  /** Unplanned live lag (seconds) absorbed by advancing a live stream forward without changing `applied`. */
  absorbedLiveLag?: number
}

export type PlanLimit = 'buffer-limit' | 'not-ready'

export type OffsetPlan = {
  requestedOffset: number
  /** Offset actually achieved once every seek is clamped to real ranges. */
  effectiveOffset: number
  seeks: SeekPlanEntry[]
  rewindAfter: AppliedRewind
  limited: boolean
  limitReason?: PlanLimit
  /** Roles that needed to move but had no loaded media. */
  missingRoles: SourceRole[]
}

/** Default safety margin kept behind live seekableEnd when advancing a live stream forward. */
export const DEFAULT_LIVE_SYNC_MARGIN_SECONDS = 3

export type PlanInput = {
  nextOffset: number
  applied: AppliedRewind
  snapshots: Partial<Record<SourceRole, MediaSnapshot>>
  /** Ignore moves smaller than this many seconds. Defaults to 1ms. */
  epsilon?: number
  /** Safe forward ceiling per live role (behind seekableEnd to prevent stalling). */
  liveCeilings?: Partial<Record<SourceRole, number | null>>
  /** Fallback safety margin behind live seekableEnd when `liveCeilings` omits a role. */
  liveMarginSeconds?: number
  /**
   * Opt-in (used by automatic alignment): absorb differential unplanned live lag on the
   * lagging live peer instead of ratcheting the leading role further behind live.
   */
  absorbLiveLag?: boolean
  /** Minimum differential unplanned live lag (seconds) required before absorbing. Defaults to 0. */
  absorbLiveLagMinSeconds?: number
  /**
   * Optional intentional extra lag behind live (e.g. user pause or linked rewind not tracked
   * in `applied`) that unplanned live-lag absorption must preserve for each role.
   */
  liveLagFloors?: Partial<Record<SourceRole, number | null>>
  /** Symmetric or directional maximum offset magnitude in seconds (defaults to `MAX_OFFSET_SECONDS`). */
  maxOffsetSeconds?: OffsetLimit
}

export function clampOffset(offset: number, max: OffsetLimit = MAX_OFFSET_SECONDS): number {
  if (!Number.isFinite(offset)) return 0
  const bounds = resolveOffsetLimits(max)
  return Math.min(bounds.official, Math.max(-bounds.commentary, offset))
}

/** Rewind each source must carry for a given offset. */
export function rewindForOffset(offset: number): AppliedRewind {
  return {
    official: Math.max(offset, 0),
    commentary: Math.max(-offset, 0),
  }
}

export function offsetFromRewind(rewind: AppliedRewind): number {
  return round(rewind.official - rewind.commentary)
}

export function seekableRange(timebase: Timebase): { start: number; end: number } {
  if (timebase.kind === 'vod') {
    const end = Number.isFinite(timebase.duration) ? Math.max(timebase.duration, 0) : 0
    return { start: 0, end }
  }
  const start = Math.max(timebase.seekableStart, 0)
  const end = Math.max(timebase.seekableEnd, start)
  return { start, end }
}

/** Seconds of rewind head-room a source still has. */
export function availableRewind(snapshot: MediaSnapshot): number {
  const { start } = seekableRange(snapshot.timebase)
  return Math.max(snapshot.currentTime - start, 0)
}

function safeLiveEnd(
  range: { start: number; end: number },
  explicitCeiling: number | null | undefined,
  liveMarginSeconds: number | undefined,
): number {
  const margin = liveMarginSeconds ?? DEFAULT_LIVE_SYNC_MARGIN_SECONDS
  return explicitCeiling != null && Number.isFinite(explicitCeiling)
    ? Math.min(range.end, Math.max(range.start, explicitCeiling))
    : Math.max(range.start, range.end - Math.max(0, margin))
}

/**
 * Compute per-role differential unplanned live lag (seconds behind safe live edge beyond
 * carried rewind, intentional lag floors, and any shared unplanned lag on a live peer).
 */
export function differentialUnplannedLiveLag(input: Pick<
  PlanInput,
  'applied' | 'snapshots' | 'liveCeilings' | 'liveMarginSeconds' | 'liveLagFloors'
>): Record<SourceRole, number> {
  const unplanned: Partial<Record<SourceRole, number>> = {}
  for (const role of SOURCE_ROLES) {
    const snapshot = input.snapshots[role]
    if (!snapshot || !snapshot.ready || snapshot.timebase.kind !== 'live') continue
    const range = seekableRange(snapshot.timebase)
    const safeEnd = safeLiveEnd(range, input.liveCeilings?.[role], input.liveMarginSeconds)
    const headroom = Math.max(0, safeEnd - snapshot.currentTime)
    const rawFloor = input.liveLagFloors?.[role]
    const floor = rawFloor != null && Number.isFinite(rawFloor) && rawFloor > 0 ? rawFloor : 0
    unplanned[role] = Math.max(0, headroom - Math.max(0, input.applied[role]) - floor)
  }
  if (unplanned.official !== undefined && unplanned.commentary !== undefined) {
    const shared = Math.min(unplanned.official, unplanned.commentary)
    return {
      official: Math.max(0, unplanned.official - shared),
      commentary: Math.max(0, unplanned.commentary - shared),
    }
  }
  return {
    official: unplanned.official ?? 0,
    commentary: unplanned.commentary ?? 0,
  }
}

export function planOffsetChange(input: PlanInput): OffsetPlan {
  const epsilon = input.epsilon ?? 0.001
  const maxOffset = input.maxOffsetSeconds ?? MAX_OFFSET_SECONDS
  const rawRequested = clampOffset(input.nextOffset, maxOffset)
  let requestedOffset = rawRequested
  let absorbRole: SourceRole | null = null
  let absorbAmount = 0
  let desired = rewindForOffset(rawRequested)

  if (input.absorbLiveLag) {
    const appliedOffset = input.applied.official - input.applied.commentary
    const delta = rawRequested - appliedOffset
    const rawMin = input.absorbLiveLagMinSeconds
    const minAbsorb = rawMin != null && Number.isFinite(rawMin) && rawMin > 0 ? rawMin : 0
    if (Math.abs(delta) >= epsilon) {
      const candidateRole: SourceRole = delta > 0 ? 'commentary' : 'official'
      const diffLag = differentialUnplannedLiveLag(input)
      const available = diffLag[candidateRole]
      if (available >= minAbsorb && available > epsilon) {
        const rawAbsorb = Math.min(Math.abs(delta), available)
        const direction = delta > 0 ? 1 : -1
        const nextRequested = clampOffset(rawRequested - direction * rawAbsorb, maxOffset)
        const actualShift = Math.abs(rawRequested - nextRequested)
        if (actualShift > epsilon && round(actualShift) > 0) {
          requestedOffset = nextRequested
          absorbRole = candidateRole
          absorbAmount = actualShift
        }
      }
    }
    // Preserve deliberate common rewind (`min(applied.official, applied.commentary)`)
    // above the offset-derived rewind pair so partial absorption or residual rewind never
    // unwinds common lag carried equally by both streams.
    const commonRewind = Math.min(Math.max(input.applied.official, 0), Math.max(input.applied.commentary, 0))
    const baseDesired = rewindForOffset(requestedOffset)
    desired = {
      official: commonRewind + baseDesired.official,
      commentary: commonRewind + baseDesired.commentary,
    }
  }

  const seeks: SeekPlanEntry[] = []
  const rewindAfter: AppliedRewind = { ...input.applied }
  const missingRoles: SourceRole[] = []
  let clampedAnywhere = false

  for (const role of SOURCE_ROLES) {
    const currentRewind = input.applied[role]
    const targetRewind = desired[role]
    const roleAbsorb = role === absorbRole ? absorbAmount : 0
    const move = (targetRewind - currentRewind) - roleAbsorb
    if (Math.abs(move) < epsilon) {
      rewindAfter[role] = currentRewind
      continue
    }

    const snapshot = input.snapshots[role]
    if (!snapshot || !snapshot.ready) {
      missingRoles.push(role)
      // Nothing loaded: the rewind cannot be carried by this source.
      rewindAfter[role] = 0
      continue
    }

    const range = seekableRange(snapshot.timebase)
    const requested = snapshot.currentTime - move
    let upperBound = range.end
    if (snapshot.timebase.kind === 'live' && move < 0) {
      const safeEnd = safeLiveEnd(range, input.liveCeilings?.[role], input.liveMarginSeconds)
      // Preserve safety headroom behind live seekableEnd while never snapping backwards.
      upperBound = Math.min(range.end, Math.max(snapshot.currentTime, safeEnd))
    }
    const to = Math.min(upperBound, Math.max(range.start, requested))
    const clamped = Math.abs(to - requested) > epsilon
    if (clamped) clampedAnywhere = true

    const rawActualAbsorbed = roleAbsorb > 0 ? Math.min(roleAbsorb, Math.max(0, to - snapshot.currentTime)) : 0
    const absorbed = rawActualAbsorbed > epsilon ? round(rawActualAbsorbed) : 0
    const effectiveAbsorbed = absorbed > 0 ? rawActualAbsorbed : 0

    seeks.push({
      role,
      from: round(snapshot.currentTime),
      to: round(to),
      exactTo: to,
      requested: round(requested),
      clamped,
      shortfall: round(Math.abs(requested - to)),
      ...(absorbed > 0 ? { absorbedLiveLag: absorbed } : {}),
    })

    // Whatever the range absorbed (beyond unplanned live-lag catch-up) updates carried rewind.
    rewindAfter[role] = round(Math.max(currentRewind + (snapshot.currentTime - to) + effectiveAbsorbed, 0))
  }

  const effectiveOffset = offsetFromRewind(rewindAfter)
  const limited = clampedAnywhere || missingRoles.length > 0
  const plan: OffsetPlan = {
    requestedOffset: round(requestedOffset),
    effectiveOffset,
    seeks,
    rewindAfter,
    limited,
    missingRoles,
  }
  if (missingRoles.length > 0) plan.limitReason = 'not-ready'
  else if (clampedAnywhere) plan.limitReason = 'buffer-limit'
  return plan
}

/** True when a plan reaches the requested offset without clamping. */
export function planIsComplete(plan: OffsetPlan, tolerance = 0.05): boolean {
  return !plan.limited && Math.abs(plan.effectiveOffset - plan.requestedOffset) <= tolerance
}

export function isAligned(offset: number, deadband = OFFSET_DEADBAND_SECONDS): boolean {
  return Math.abs(offset) <= deadband
}

/** UI copy that avoids exposing the algorithm, per the sync design. */
export function describeOffset(offset: number, deadband = OFFSET_DEADBAND_SECONDS): string {
  if (isAligned(offset, deadband)) return '两路已对齐'
  const seconds = Math.abs(offset).toFixed(2)
  return offset > 0 ? `让官方画面后退 ${seconds} 秒` : `让国内解说后退 ${seconds} 秒`
}

/** Snap a raw slider value onto the active step grid. */
export function snapOffset(value: number, step: number, max: OffsetLimit = MAX_OFFSET_SECONDS): number {
  if (!Number.isFinite(value) || step <= 0) return 0
  return round(clampOffset(Math.round(value / step) * step, max))
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}
