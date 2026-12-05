/**
 * Shared media timeline stamp comparison used across `AutoSyncController` and `Session`
 * so settle watches, rate nudges, sampling windows, and seek captures all validate the
 * exact same set of timeline discontinuity and seek signals.
 */

export interface TimelineStamp {
  generation?: number
  discontinuities: number
  continuityRevision?: number
  seekRevision?: number
  nativeSeekRevision?: number
  seeking?: boolean
}

export interface TimelineCompareOptions {
  /** Allow an active engine seek (plus its native `seeking` and crossed continuity) on the target role. */
  allowActiveSeek?: boolean
  /** When false, skip checking `before.seeking` / `after.seeking` (e.g. only comparing revision counters). Defaults to true. */
  requireNotSeeking?: boolean
}

/**
 * Returns true if any unexpected timeline jump, reload, continuity change (including reverse CC),
 * or external/unexpected seek occurred between `before` and `after`.
 */
export function hasTimelineJump(
  before: TimelineStamp,
  after: TimelineStamp,
  options: TimelineCompareOptions = {},
): boolean {
  const requireNotSeeking = options.requireNotSeeking ?? true
  if (requireNotSeeking && (before.seeking || after.seeking)) return true
  if (before.generation !== undefined && after.generation !== undefined && after.generation !== before.generation) {
    return true
  }

  const hasSeekRev = before.seekRevision !== undefined && after.seekRevision !== undefined
  const seekDelta = hasSeekRev ? after.seekRevision! - before.seekRevision! : 0
  const hasNativeSeekRev = before.nativeSeekRevision !== undefined && after.nativeSeekRevision !== undefined
  const nativeSeekDelta = hasNativeSeekRev ? after.nativeSeekRevision! - before.nativeSeekRevision! : 0
  const continuityChanged =
    after.discontinuities !== before.discontinuities
    || (before.continuityRevision !== undefined
      && after.continuityRevision !== undefined
      && after.continuityRevision !== before.continuityRevision)

  if (!options.allowActiveSeek) {
    return seekDelta !== 0 || nativeSeekDelta !== 0 || continuityChanged
  }

  // On an actively sought target role: enforce exact revision deltas (1 when MediaEngine
  // dispatched the seek, or 0 if a test mock bypassed MediaEngine while still catching
  // any unexpected extra native `seeking` event such as one arriving during play() restore).
  if (hasSeekRev && (seekDelta < 0 || seekDelta > 1)) return true
  if (hasNativeSeekRev) {
    if (hasSeekRev) {
      if (nativeSeekDelta !== seekDelta) return true
    } else if (nativeSeekDelta < 0 || nativeSeekDelta > 1) {
      return true
    }
  }
  if (continuityChanged && hasSeekRev && seekDelta !== 1) {
    return true
  }
  return false
}
