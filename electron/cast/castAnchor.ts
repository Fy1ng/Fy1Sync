import type { BufferRoleSnapshot, BufferSegmentSnapshot } from '../bufferManager'

export interface CastRoleAnchor {
  generation: string
  sequence: number
  inSegmentOffset: number
  cc: number
}

export type NegativeOffsetStrategy = 'direct' | 'advance-audio-segment'

export interface CastAlignmentOptions {
  /**
   * How to handle negative `videoOffset - audioOffset` deltas:
   * - `direct`: pass a negative `-itsoffset` directly to FFmpeg's audio input.
   * - `advance-audio-segment`: advance audio start by one segment (if available and
   *   continuous) so `-itsoffset` stays non-negative and avoids negative initial PTS.
   */
  negativeOffsetStrategy?: NegativeOffsetStrategy
}

export interface CastAlignmentPlan {
  videoGeneration: string
  audioGeneration: string
  videoStartSequence: number
  audioStartSequence: number
  /** Audio `-itsoffset` in seconds applied to the audio input relative to video start. */
  audioItsoffsetSeconds: number
  /** Expected `(videoElapsed - audioElapsed)` in seconds from the chosen start pair. */
  expectedDeltaSeconds: number
  strategyUsed: NegativeOffsetStrategy
}

export type CastAlignmentFailureReason =
  | 'missing-snapshot'
  | 'generation-mismatch'
  | 'invalid-anchor'
  | 'segment-not-found'

export type CastAlignmentResult =
  | { ok: true; plan: CastAlignmentPlan }
  | { ok: false; reason: CastAlignmentFailureReason }

export type CastDriftDecision =
  | { rebuild: false; driftSeconds: number }
  | {
    rebuild: true
    reason: 'generation-changed' | 'discontinuity' | 'segment-unavailable' | 'anchor-drift'
    driftSeconds?: number
  }

/**
 * Tracks a running muxer's fixed timeline origin for one source role across BufferManager's
 * 180s sliding-window segment evictions. Evicting older segments advances `currentSequence`
 * and accumulates their exact EXTINF durations into `elapsedSeconds`, so elapsed time from
 * the muxer's real start remains strictly continuous with zero jump across evictions.
 */
export interface CastOriginTracker {
  readonly generation: string
  readonly baseSequence: number
  currentSequence: number
  elapsedSeconds: number
  discontinuityCrossed: boolean
  broken: boolean
  readonly knownDurations: Map<number, number>
  readonly knownDiscontinuities: Set<number>
}

export function createOriginTracker(
  generation: string,
  startSequence: number,
  initialSnapshot?: BufferRoleSnapshot | null,
): CastOriginTracker {
  const tracker: CastOriginTracker = {
    generation,
    baseSequence: startSequence,
    currentSequence: startSequence,
    elapsedSeconds: 0,
    discontinuityCrossed: false,
    broken: false,
    knownDurations: new Map(),
    knownDiscontinuities: new Set(),
  }
  if (initialSnapshot) observeOriginSnapshot(tracker, initialSnapshot)
  return tracker
}

export function observeOriginSnapshot(
  tracker: CastOriginTracker,
  snapshot: BufferRoleSnapshot | null,
): void {
  if (!snapshot || snapshot.generation !== tracker.generation || tracker.broken) return
  for (const segment of snapshot.segments) {
    if (segment.sequence < tracker.currentSequence) continue
    tracker.knownDurations.set(segment.sequence, segment.duration)
    if (segment.discontinuity && segment.sequence > tracker.baseSequence) {
      tracker.knownDiscontinuities.add(segment.sequence)
    }
  }
  const earliest = snapshot.segments[0]?.sequence
  if (earliest === undefined) return
  while (tracker.currentSequence < earliest) {
    const duration = tracker.knownDurations.get(tracker.currentSequence)
    if (duration === undefined) {
      tracker.broken = true
      return
    }
    if (tracker.knownDiscontinuities.has(tracker.currentSequence)) {
      tracker.discontinuityCrossed = true
    }
    tracker.elapsedSeconds = (Math.round((tracker.elapsedSeconds + duration) * 1_000_000) / 1_000_000) || 0
    tracker.knownDurations.delete(tracker.currentSequence)
    tracker.knownDiscontinuities.delete(tracker.currentSequence)
    tracker.currentSequence += 1
  }
  if (tracker.knownDiscontinuities.has(tracker.currentSequence)) {
    tracker.discontinuityCrossed = true
  }
}

export function measureElapsedFromOrigin(
  tracker: CastOriginTracker,
  snapshot: BufferRoleSnapshot | null,
  targetSequence: number,
  targetOffset: number,
): { ok: true; elapsed: number } | { ok: false; reason: 'generation-changed' | 'discontinuity' | 'segment-unavailable' } {
  if (!snapshot) return { ok: false, reason: 'segment-unavailable' }
  if (snapshot.generation !== tracker.generation) return { ok: false, reason: 'generation-changed' }
  observeOriginSnapshot(tracker, snapshot)
  if (tracker.broken) return { ok: false, reason: 'segment-unavailable' }
  if (tracker.discontinuityCrossed) return { ok: false, reason: 'discontinuity' }
  const relative = measureElapsedFromStart(
    snapshot.segments,
    tracker.currentSequence,
    targetSequence,
    targetOffset,
  )
  if (!relative.ok) return relative
  const elapsed = (Math.round((tracker.elapsedSeconds + relative.elapsed) * 1_000_000) / 1_000_000) || 0
  return { ok: true, elapsed }
}

function validAnchor(anchor: CastRoleAnchor): boolean {
  return (
    typeof anchor.generation === 'string'
    && anchor.generation.length > 0
    && Number.isSafeInteger(anchor.sequence)
    && anchor.sequence >= 0
    && Number.isFinite(anchor.inSegmentOffset)
    && anchor.inSegmentOffset >= 0
    && Number.isSafeInteger(anchor.cc)
    && anchor.cc >= 0
  )
}

function findSegmentIndex(segments: readonly BufferSegmentSnapshot[], sequence: number): number {
  return segments.findIndex(segment => segment.sequence === sequence)
}

function clampOffset(offset: number, duration: number): number {
  return Math.min(duration, Math.max(0, offset))
}

/**
 * Compute starting segment sequences and audio `-itsoffset` from a synchronized pair of
 * renderer playback anchors.
 *
 * When FFmpeg muxes two piped inputs without `-copyts`, packet timestamps of both inputs
 * start aligned at `t = 0`. If video starts at `videoStartSequence` and audio starts at
 * `audioStartSequence`, the anchor instants appear at `t_v = videoOffset` and
 * `t_a = audioOffset`. Shifting the audio input by `delta = t_v - t_a` aligns the two
 * anchor instants in the output stream.
 */
export function planCastAlignment(
  videoSnapshot: BufferRoleSnapshot | null,
  audioSnapshot: BufferRoleSnapshot | null,
  videoAnchor: CastRoleAnchor,
  audioAnchor: CastRoleAnchor,
  options: CastAlignmentOptions = {},
): CastAlignmentResult {
  if (!videoSnapshot || !audioSnapshot) return { ok: false, reason: 'missing-snapshot' }
  if (!validAnchor(videoAnchor) || !validAnchor(audioAnchor)) return { ok: false, reason: 'invalid-anchor' }
  if (videoSnapshot.generation !== videoAnchor.generation || audioSnapshot.generation !== audioAnchor.generation) {
    return { ok: false, reason: 'generation-mismatch' }
  }

  const videoIndex = findSegmentIndex(videoSnapshot.segments, videoAnchor.sequence)
  const audioIndex = findSegmentIndex(audioSnapshot.segments, audioAnchor.sequence)
  if (videoIndex < 0 || audioIndex < 0) return { ok: false, reason: 'segment-not-found' }

  const videoSeg = videoSnapshot.segments[videoIndex]!
  const audioSeg = audioSnapshot.segments[audioIndex]!
  const videoOffset = clampOffset(videoAnchor.inSegmentOffset, videoSeg.duration)
  const audioOffset = clampOffset(audioAnchor.inSegmentOffset, audioSeg.duration)

  const requestedStrategy = options.negativeOffsetStrategy ?? 'advance-audio-segment'
  let videoStartSequence = videoAnchor.sequence
  let audioStartSequence = audioAnchor.sequence
  let delta = videoOffset - audioOffset
  let strategyUsed: NegativeOffsetStrategy = 'direct'

  if (delta < 0 && requestedStrategy === 'advance-audio-segment') {
    const nextAudioSeg = audioSnapshot.segments[audioIndex + 1]
    if (nextAudioSeg && !nextAudioSeg.discontinuity) {
      audioStartSequence = nextAudioSeg.sequence
      delta = videoOffset + (audioSeg.duration - audioOffset)
      strategyUsed = 'advance-audio-segment'
    }
  }

  const rounded = (Math.round(delta * 1_000_000) / 1_000_000) || 0
  return {
    ok: true,
    plan: {
      videoGeneration: videoSnapshot.generation,
      audioGeneration: audioSnapshot.generation,
      videoStartSequence,
      audioStartSequence,
      audioItsoffsetSeconds: rounded,
      expectedDeltaSeconds: rounded,
      strategyUsed,
    },
  }
}

/**
 * Sum EXTINF durations between `startSequence` and `targetSequence` (exclusive of target,
 * plus `targetOffset`). Returns null if any required segment is missing or if a
 * discontinuity occurred strictly after `startSequence`.
 */
function measureElapsedFromStart(
  segments: readonly BufferSegmentSnapshot[],
  startSequence: number,
  targetSequence: number,
  targetOffset: number,
): { ok: true; elapsed: number } | { ok: false; reason: 'discontinuity' | 'segment-unavailable' } {
  const startIndex = findSegmentIndex(segments, startSequence)
  const targetIndex = findSegmentIndex(segments, targetSequence)
  if (startIndex < 0 || targetIndex < 0) return { ok: false, reason: 'segment-unavailable' }

  const low = Math.min(startIndex, targetIndex)
  const high = Math.max(startIndex, targetIndex)
  for (let i = low + 1; i <= high; i++) {
    if (segments[i]!.discontinuity) return { ok: false, reason: 'discontinuity' }
  }

  let elapsed = 0
  if (targetIndex >= startIndex) {
    for (let i = startIndex; i < targetIndex; i++) elapsed += segments[i]!.duration
  } else {
    for (let i = targetIndex; i < startIndex; i++) elapsed -= segments[i]!.duration
  }
  const targetSeg = segments[targetIndex]!
  elapsed += clampOffset(targetOffset, targetSeg.duration)
  return { ok: true, elapsed }
}

/**
 * Evaluate whether a freshly sampled renderer anchor pair has drifted away from the
 * active muxer's alignment beyond `thresholdSeconds`, or crossed a generation/discontinuity
 * boundary requiring a clean muxer rebuild.
 */
export function evaluateAnchorDrift(
  activePlan: CastAlignmentPlan,
  videoSnapshot: BufferRoleSnapshot | null,
  audioSnapshot: BufferRoleSnapshot | null,
  newVideoAnchor: CastRoleAnchor,
  newAudioAnchor: CastRoleAnchor,
  thresholdSeconds = 0.25,
  origins?: { video?: CastOriginTracker | null; audio?: CastOriginTracker | null },
): CastDriftDecision {
  if (!videoSnapshot || !audioSnapshot) return { rebuild: true, reason: 'segment-unavailable' }
  if (
    videoSnapshot.generation !== activePlan.videoGeneration
    || audioSnapshot.generation !== activePlan.audioGeneration
    || newVideoAnchor.generation !== activePlan.videoGeneration
    || newAudioAnchor.generation !== activePlan.audioGeneration
  ) {
    return { rebuild: true, reason: 'generation-changed' }
  }

  const videoElapsed = origins?.video
    ? measureElapsedFromOrigin(
      origins.video,
      videoSnapshot,
      newVideoAnchor.sequence,
      newVideoAnchor.inSegmentOffset,
    )
    : measureElapsedFromStart(
      videoSnapshot.segments,
      activePlan.videoStartSequence,
      newVideoAnchor.sequence,
      newVideoAnchor.inSegmentOffset,
    )
  if (!videoElapsed.ok) return { rebuild: true, reason: videoElapsed.reason }

  const audioElapsed = origins?.audio
    ? measureElapsedFromOrigin(
      origins.audio,
      audioSnapshot,
      newAudioAnchor.sequence,
      newAudioAnchor.inSegmentOffset,
    )
    : measureElapsedFromStart(
      audioSnapshot.segments,
      activePlan.audioStartSequence,
      newAudioAnchor.sequence,
      newAudioAnchor.inSegmentOffset,
    )
  if (!audioElapsed.ok) return { rebuild: true, reason: audioElapsed.reason }

  const currentDelta = videoElapsed.elapsed - audioElapsed.elapsed
  const driftSeconds = (Math.round((currentDelta - activePlan.expectedDeltaSeconds) * 1_000_000) / 1_000_000) || 0
  if (Math.abs(driftSeconds) > thresholdSeconds) {
    return { rebuild: true, reason: 'anchor-drift', driftSeconds }
  }
  return { rebuild: false, driftSeconds }
}
