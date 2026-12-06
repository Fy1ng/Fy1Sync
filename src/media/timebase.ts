/**
 * Timebase reading and seek clamping.
 *
 * Manual sync rewinds a source by up to 60 s, which only works if we know how far
 * back that source can actually go. VODs answer with `duration`; live streams
 * answer with the last `seekable` range, whose start creeps forward as segments
 * expire. Every seek target is clamped against that range, so a rewind request
 * larger than the DVR window is reported as a partial move instead of silently
 * snapping to the window edge and reporting success.
 */

import type { Timebase } from '../core/types'
import { DEFAULT_LIVE_SYNC_MARGIN_SECONDS } from '../core/syncPlan'

/** Live streams report Infinity, but some report a very large finite duration. */
const LIVE_DURATION_THRESHOLD = 4 * 3600
/** Seeks land within a keyframe/audio-frame boundary; anything closer counts as "there". */
export const SEEK_TOLERANCE_SECONDS = 0.12
/** How close to the seekable end still counts as watching live for backend sync/recovery checks. */
export const LIVE_EDGE_TOLERANCE_SECONDS = 1.5
/** UI lag badge enters "落后 x 秒 · 追新" at or above this threshold (after segment-cycle smoothing). */
export const LIVE_UI_LAG_ENTER_SECONDS = 4
/** UI lag badge exits back to normal "追新" once smoothed lag falls at or below this threshold. */
export const LIVE_UI_LAG_EXIT_SECONDS = 1.5

export interface TimebaseSource {
  duration: number
  seekable: TimeRanges
}

export function lastSeekableRange(
  seekable: TimeRanges,
): { start: number; end: number } | null {
  if (seekable.length === 0) return null
  const index = seekable.length - 1
  const start = seekable.start(index)
  const end = seekable.end(index)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  return { start, end }
}

/**
 * Classify a media element. `isLiveHint` comes from hls.js, which knows from the
 * playlist whether the stream is live before `duration` settles.
 */
export function readTimebase(source: TimebaseSource, isLiveHint?: boolean): Timebase | null {
  const range = lastSeekableRange(source.seekable)
  const duration = source.duration
  const looksLive =
    isLiveHint ?? (!Number.isFinite(duration) || duration > LIVE_DURATION_THRESHOLD)

  if (looksLive) {
    if (!range) return null
    return { kind: 'live', seekableStart: range.start, seekableEnd: range.end }
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    // Metadata has not arrived yet; a seekable range is still better than nothing.
    return range ? { kind: 'live', seekableStart: range.start, seekableEnd: range.end } : null
  }
  return { kind: 'vod', duration }
}

/** Earliest reachable media time. */
export function seekFloor(timebase: Timebase): number {
  return timebase.kind === 'vod' ? 0 : timebase.seekableStart
}

/** Latest reachable media time. */
export function seekCeiling(timebase: Timebase): number {
  return timebase.kind === 'vod' ? timebase.duration : timebase.seekableEnd
}

/** Media time that means "live" for this source. */
export function liveEdge(timebase: Timebase): number {
  return seekCeiling(timebase)
}

export function isNearLiveEdge(
  currentTime: number,
  timebase: Timebase,
  tolerance = LIVE_EDGE_TOLERANCE_SECONDS,
  options?: LiveSyncTargetOptions,
): boolean {
  if (options) return liveLagBehindTarget(currentTime, timebase, options) <= tolerance
  return liveEdge(timebase) - currentTime <= tolerance
}

export interface ClampedSeek {
  target: number
  /** True when the request had to be trimmed to fit the window. */
  clamped: boolean
  /** Seconds that could not be honoured (always >= 0). */
  shortfall: number
}

/** Clamp an absolute seek target into the reachable window. */
export function clampSeek(target: number, timebase: Timebase): ClampedSeek {
  const floor = seekFloor(timebase)
  const ceiling = seekCeiling(timebase)
  if (target < floor) return { target: floor, clamped: true, shortfall: floor - target }
  if (target > ceiling) return { target: ceiling, clamped: true, shortfall: target - ceiling }
  return { target, clamped: false, shortfall: 0 }
}

/**
 * Behind the newest segment when hls.js has no sync point and no buffered range is known.
 */
const LIVE_FALLBACK_BEHIND_SECONDS = 6
/** Default safety margin kept ahead of the playhead when syncing to the buffered live tail. */
export const LIVE_SYNC_MARGIN_SECONDS = DEFAULT_LIVE_SYNC_MARGIN_SECONDS
/** Conservative default margin for local copy-muxed HLS buffers before segment duration is known. */
export const LIVE_LOCAL_BUFFER_MARGIN_SECONDS = 4.5
/** Bounds when adapting the live sync margin to the observed HLS segment duration (up to 8 s GOP). */
export const LIVE_MIN_ADAPTIVE_MARGIN_SECONDS = 2.5
export const LIVE_MAX_ADAPTIVE_MARGIN_SECONDS = 13
/** Bounds when adapting the live sync margin to LL-HLS sub-second part targets (~0.5 s parts -> 1.5–2.0 s). */
export const LIVE_LLHLS_MIN_MARGIN_SECONDS = 1.5
export const LIVE_LLHLS_MAX_MARGIN_SECONDS = 2.5
const LIVE_LLHLS_MIN_FLOOR_SECONDS = 0.8

export interface LiveSyncTargetOptions {
  bufferedEnd?: number | null
  livePosition?: number | null
  currentTime?: number | null
  localBuffer?: boolean
  /** Observed recent HLS segment duration in seconds (from hls.js LEVEL_LOADED). */
  segmentDuration?: number | null
  /** Observed LL-HLS partial segment target duration in seconds when low-latency mode is active. */
  partTargetSeconds?: number | null
  marginSeconds?: number
  /** Seconds elapsed since the newest live segment sealed (for phase extrapolation). */
  sealElapsedSeconds?: number | null
}

/** Expected segment sealing cadence in seconds for live phase extrapolation. */
export function liveSegmentCycleSeconds(
  options: Pick<LiveSyncTargetOptions, 'localBuffer' | 'segmentDuration'> = {},
): number {
  if (options.segmentDuration != null && Number.isFinite(options.segmentDuration) && options.segmentDuration > 0) {
    return Math.max(1, Math.min(8, options.segmentDuration))
  }
  return options.localBuffer ? 4 : 2
}

/**
 * Safety margin kept behind the live buffered tail so playback survives the next
 * segment sealing cycle (and an occasional half-targetduration playlist reload miss)
 * without running dry and stalling.
 */
export function liveSyncMarginSeconds(
  options: Pick<LiveSyncTargetOptions, 'localBuffer' | 'segmentDuration' | 'partTargetSeconds' | 'marginSeconds'> = {},
): number {
  if (options.marginSeconds != null && Number.isFinite(options.marginSeconds) && options.marginSeconds >= 0) {
    return options.marginSeconds
  }
  if (options.partTargetSeconds != null && Number.isFinite(options.partTargetSeconds) && options.partTargetSeconds > 0) {
    const adapted = Math.round((options.partTargetSeconds * 3 + 0.25) * 100) / 100
    return Math.max(LIVE_LLHLS_MIN_MARGIN_SECONDS, Math.min(LIVE_LLHLS_MAX_MARGIN_SECONDS, adapted))
  }
  if (options.segmentDuration != null && Number.isFinite(options.segmentDuration) && options.segmentDuration > 0) {
    const adapted = options.segmentDuration * 1.5 + 0.5
    return Math.max(LIVE_MIN_ADAPTIVE_MARGIN_SECONDS, Math.min(LIVE_MAX_ADAPTIVE_MARGIN_SECONDS, adapted))
  }
  return options.localBuffer ? LIVE_LOCAL_BUFFER_MARGIN_SECONDS : LIVE_SYNC_MARGIN_SECONDS
}

/**
 * Minimum buffered headroom preserved ahead of the playhead during background drift catch-up
 * and segment-seal phase extrapolation. Once headroom reaches this floor, catch-up stops
 * cleanly at 1x instead of draining to a stall.
 */
export function liveCatchupFloorSeconds(
  options: Pick<LiveSyncTargetOptions, 'localBuffer' | 'segmentDuration' | 'partTargetSeconds' | 'marginSeconds'> = {},
): number {
  const margin = liveSyncMarginSeconds(options)
  if (margin <= 0.5) return Math.max(0.2, margin * 0.5)
  if (options.partTargetSeconds != null && Number.isFinite(options.partTargetSeconds) && options.partTargetSeconds > 0) {
    return Math.max(LIVE_LLHLS_MIN_FLOOR_SECONDS, Math.min(margin - 0.25, margin - options.partTargetSeconds * 1.5))
  }
  const cycle = options.segmentDuration != null && Number.isFinite(options.segmentDuration) && options.segmentDuration > 0
    ? Math.max(1, Math.min(8, options.segmentDuration))
    : (options.localBuffer ? 2.5 : 1.5)
  return Math.max(1.5, Math.min(margin - 0.25, margin - cycle))
}

/**
 * Where conservative headless live playback rejoins when no buffered range is supplied.
 */
export function latestPlayableTime(timebase: Timebase, livePosition: number | null = null): number | null {
  if (timebase.kind !== 'live') return null
  const target = livePosition !== null && Number.isFinite(livePosition) ? Math.min(livePosition, timebase.seekableEnd)
    : timebase.seekableEnd - LIVE_FALLBACK_BEHIND_SECONDS
  return Math.max(timebase.seekableStart, target)
}

/**
 * Target media time for live catch-up ("追新"): lands behind the real buffered tail
 * (or the local buffer's sealed live edge) with enough safety margin to survive the next
 * keyframe-sealed segment without stalling, and never moves backwards behind `currentTime`.
 */
export function liveSyncTarget(timebase: Timebase, options: LiveSyncTargetOptions = {}): number | null {
  if (timebase.kind !== 'live') return null
  const margin = liveSyncMarginSeconds(options)
  const { seekableStart, seekableEnd } = timebase
  const hasBuffered = options.bufferedEnd != null && Number.isFinite(options.bufferedEnd)
    && options.bufferedEnd > seekableStart
  const bufferedTarget = hasBuffered ? Math.min(seekableEnd, options.bufferedEnd! - margin) : null
  const edgeTarget = seekableEnd - margin
  const nearEdgeWindow = Math.max(4, margin)
  const nearEdge = bufferedTarget !== null && seekableEnd - options.bufferedEnd! <= nearEdgeWindow

  let target: number
  if (options.localBuffer) {
    target = nearEdge ? bufferedTarget! : edgeTarget
  } else if (nearEdge) {
    target = bufferedTarget!
  } else if (bufferedTarget !== null) {
    const fallback = latestPlayableTime(timebase, options.livePosition ?? null) ?? edgeTarget
    target = Math.min(edgeTarget, Math.max(bufferedTarget, fallback))
  } else {
    target = options.livePosition != null && Number.isFinite(options.livePosition)
      ? Math.min(options.livePosition, edgeTarget)
      : edgeTarget
  }

  // Between segment seals on segmented live streams, extrapolate the safe target forward
  // at 1x based on elapsed time since the last seal, capped at one sealing cycle and the
  // starve floor so neither hard jumps nor 1.25x catch-up either stall or immediately fall
  // behind when the next segment seals.
  const hasSubSecondParts = options.partTargetSeconds != null && Number.isFinite(options.partTargetSeconds) && options.partTargetSeconds > 0
  const segmented = !hasSubSecondParts && (
    options.localBuffer
    || (options.segmentDuration != null && Number.isFinite(options.segmentDuration) && options.segmentDuration > 0)
  )
  const sealElapsed = options.sealElapsedSeconds
  if (segmented && sealElapsed != null && Number.isFinite(sealElapsed) && sealElapsed > 0) {
    const cycle = liveSegmentCycleSeconds(options)
    const floor = liveCatchupFloorSeconds(options)
    const ceilingEnd = nearEdge ? Math.min(seekableEnd, options.bufferedEnd!) : seekableEnd
    const safeCap = Math.max(target, ceilingEnd - floor)
    target = Math.min(safeCap, target + Math.min(sealElapsed, cycle))
  }

  const bounded = Math.max(seekableStart, Math.min(seekableEnd, target))
  if (options.currentTime != null && Number.isFinite(options.currentTime) && bounded < options.currentTime) {
    return Math.min(seekableEnd, options.currentTime)
  }
  return bounded
}

/** Seconds the playhead sits behind the safe live sync target; 0 for VODs or when caught up. */
export function liveLagBehindTarget(
  currentTime: number,
  timebase: Timebase,
  options: LiveSyncTargetOptions = {},
): number {
  const target = liveSyncTarget(timebase, { ...options, currentTime })
  if (target === null) return 0
  return Math.max(0, target - currentTime)
}

/**
 * Right-end upper bound for the timeline progress bar & slider in live mode:
 * aligns 100% width with the main stream's own safe live point without shrinking
 * backwards when playback sits ahead of the safe margin or on freshly started buffers.
 */
export function liveTimelineEnd(
  timebase: Timebase,
  currentTime: number,
  options: LiveSyncTargetOptions = {},
): number {
  const floor = seekFloor(timebase)
  const fallback = Math.max(seekCeiling(timebase), floor + 0.1)
  if (timebase.kind !== 'live') return fallback
  const safeTarget = liveSyncTarget(timebase, { ...options, currentTime })
  const safeCurrent = Number.isFinite(currentTime) ? currentTime : floor
  if (safeTarget === null) return Math.max(safeCurrent, floor + 0.1)
  return Math.max(safeTarget, safeCurrent, floor + 0.1)
}

export interface LiveLagIndicatorState {
  active: boolean
  scopeKey: string
}

/**
 * Hysteresis latch for the UI "落后 x 秒 · 追新" badge:
 * enters at >= 4 s and returns to normal at <= 1.5 s, resetting cleanly on scope changes.
 */
export function nextLiveLagIndicatorState(
  previous: LiveLagIndicatorState,
  lagSeconds: number,
  scopeKey: string,
  thresholds: { enterSeconds?: number; exitSeconds?: number } = {},
): LiveLagIndicatorState {
  const enter = thresholds.enterSeconds ?? LIVE_UI_LAG_ENTER_SECONDS
  const exit = thresholds.exitSeconds ?? LIVE_UI_LAG_EXIT_SECONDS
  const safeLag = Number.isFinite(lagSeconds) ? Math.max(0, lagSeconds) : 0
  const wasActive = previous.scopeKey === scopeKey && previous.active
  const active = wasActive ? safeLag > exit : safeLag >= enter
  return { active, scopeKey }
}

/**
 * Clamp an explicit user seek on the timeline. Unlike conservative startup sync, the user may
 * seek freely into buffered live media up to the safe live sync target without snapping back
 * behind `currentTime` or pushing the playhead into an immediate stall at the sealed tail.
 */
export function clampLiveUserSeek(
  target: number,
  timebase: Timebase,
  options: LiveSyncTargetOptions = {},
): ClampedSeek {
  const next = clampSeek(target, timebase)
  if (timebase.kind !== 'live') return next
  const syncCeiling = liveSyncTarget(timebase, options) ?? timebase.seekableEnd
  const ceiling = options.currentTime != null && Number.isFinite(options.currentTime)
    ? Math.min(timebase.seekableEnd, Math.max(syncCeiling, options.currentTime))
    : syncCeiling
  if (next.target <= ceiling) return next
  return { target: ceiling, clamped: true, shortfall: next.shortfall + next.target - ceiling }
}

/**
 * Legacy helper kept for headless callers that do not pass buffered state.
 */
export function clampPlayableSeek(target: number, timebase: Timebase, livePosition: number | null = null): ClampedSeek {
  const next = clampSeek(target, timebase)
  const ceiling = latestPlayableTime(timebase, livePosition)
  if (ceiling === null || next.target <= ceiling) return next
  return { target: ceiling, clamped: true, shortfall: next.shortfall + next.target - ceiling }
}

/**
 * Plan a rewind of `seconds` from `from`. Positive `seconds` moves backwards.
 * The shortfall is what the caller reports as "DVR window too short".
 */
export function planRewind(from: number, seconds: number, timebase: Timebase): ClampedSeek {
  return clampSeek(from - seconds, timebase)
}

export function seekReached(currentTime: number, target: number, tolerance = SEEK_TOLERANCE_SECONDS): boolean {
  return Math.abs(currentTime - target) <= tolerance
}

/** Seconds the playhead sits behind live; 0 for VODs. */
export function latencyBehindEdge(currentTime: number, timebase: Timebase): number {
  if (timebase.kind === 'vod') return 0
  return Math.max(0, timebase.seekableEnd - currentTime)
}

/** Length of the reachable window, i.e. the maximum possible rewind. */
export function windowSeconds(timebase: Timebase): number {
  return Math.max(0, seekCeiling(timebase) - seekFloor(timebase))
}
