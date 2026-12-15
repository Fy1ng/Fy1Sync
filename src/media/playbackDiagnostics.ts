import type { SourceRole } from '../core/types'

export type BufferPhase = 'starting' | 'buffering' | 'ready' | 'stalled' | 'reconnecting' | 'failed' | 'stopped'
type FragmentPhase = 'loading' | 'loaded' | 'buffered'
export type PlaybackDiagnosticCategory = 'production' | 'fetch' | 'playback' | 'thread' | 'unknown'
export type PlaybackSmoothnessIssue = 'smooth' | 'source-low-fps' | 'frame-drops' | 'media-stalled' | 'thread-busy' | 'inactive'

export interface PlaybackSmoothnessDiagnosis {
  kind: PlaybackSmoothnessIssue
  hint: string
  presentedFps: number | null
  dropRate: number | null
  frameIntervalP95Ms: number | null
}

export interface PlaybackDiagnosticInput {
  at: number
  currentTime: number
  paused: boolean
  seeking: boolean
  ended: boolean
  readyState: number
  buffered: number[][]
  seekableStart?: number | null
  seekableEnd: number | null
  playlistStart?: number | null
  playlistEnd: number | null
  fragment: { phase: FragmentPhase; elapsedMs: number; start?: number; end?: number; loadMs?: number | null } | null
  error: { type: string; details: string; ageMs?: number } | null
  droppedFrames: number | null
  /** True when the video is intentionally mounted in a non-painted parked host (`.pip-parked` without `.is-live`). */
  droppedFramesSuppressed?: boolean
  totalVideoFrames?: number | null
  presentedFps?: number | null
  frameIntervalP95Ms?: number | null
  playbackRate?: number | null
  declaredFps?: number | null
  timerLateMs: number
  localBuffer: { state: BufferPhase; seconds: number; completeSegments?: number } | null
  observing: boolean
}

export interface PlaybackDiagnosticSnapshot {
  at: number
  intervalMs: number | null
  currentTime: number
  mediaProgress: number | null
  paused: boolean
  seeking: boolean
  ended: boolean
  readyState: number
  observing: boolean
  bufferAhead: number
  bufferedStart: number | null
  bufferedEnd: number | null
  nextBufferedStart: number | null
  seekableStart: number | null
  seekableEnd: number | null
  seekableUnchangedMs: number | null
  playlistStart: number | null
  playlistEnd: number | null
  playlistUnchangedMs: number | null
  fragment: { phase: FragmentPhase; elapsedMs: number; start: number | null; end: number | null; loadMs: number | null } | null
  error: { type: string | null; details: string | null; ageMs: number } | null
  droppedFramesDelta: number | null
  totalVideoFrames?: number | null
  totalVideoFramesDelta?: number | null
  presentedFps?: number | null
  frameIntervalP95Ms?: number | null
  playbackRate?: number | null
  declaredFps?: number | null
  sampleWindowMs?: number | null
  smoothness?: PlaybackSmoothnessIssue
  timerLateMs: number
  localBuffer: { state: BufferPhase; seconds: number; completeSegments: number | null } | null
}

export interface PlaybackStallSummary {
  durationMs: number
  category: PlaybackDiagnosticCategory
  hint: string
  ongoing: boolean
  /** Wall-clock timestamp (ms, same clock as `record` input `at`) when the stall started. */
  startedAt?: number
  /** Wall-clock timestamp (ms) when the stall ended, or `null` while ongoing. */
  endedAt?: number | null
}

interface Stall extends PlaybackStallSummary {
  start: PlaybackDiagnosticSnapshot
  end: PlaybackDiagnosticSnapshot | null
}

interface RoleDiagnostics {
  samples: PlaybackDiagnosticSnapshot[]
  latest: PlaybackDiagnosticSnapshot | null
  droppedFrames: number | null
  droppedFramesAt: number | null
  windowDroppedFramesDelta: number | null
  windowDroppedStartAt: number | null
  windowDroppedEndAt: number | null
  totalVideoFrames: number | null
  totalVideoFramesAt: number | null
  windowTotalVideoFramesDelta: number | null
  windowTotalStartAt: number | null
  windowTotalEndAt: number | null
  seekableChangedAt: number | null
  playlistChangedAt: number | null
  lastStall: Stall | null
  recoveryStart: PlaybackDiagnosticSnapshot | null
  latestSmoothness: PlaybackSmoothnessDiagnosis | null
}

const BUFFER_PHASES = new Set(['starting', 'buffering', 'ready', 'stalled', 'reconnecting', 'failed', 'stopped'])
const FRAGMENT_PHASES = new Set(['loading', 'loaded', 'buffered'])
const ERROR_TYPES = new Set(['networkError', 'mediaError', 'keySystemError', 'muxError', 'otherError'])
const ERROR_DETAILS = new Set([
  'manifestLoadError', 'manifestLoadTimeOut', 'manifestParsingError', 'manifestIncompatibleCodecsError',
  'levelEmptyError', 'levelLoadError', 'levelLoadTimeOut', 'levelParsingError', 'levelSwitchError',
  'audioTrackLoadError', 'audioTrackLoadTimeOut', 'subtitleTrackLoadError', 'subtitleTrackLoadTimeOut',
  'fragLoadError', 'fragLoadTimeOut', 'fragDecryptError', 'fragParsingError', 'fragGap', 'remuxAllocError',
  'keyLoadError', 'keyLoadTimeOut', 'bufferAddCodecError', 'bufferIncompatibleCodecsError',
  'bufferAppendError', 'bufferAppendingError', 'bufferStalledError', 'bufferFullError', 'bufferSeekOverHole',
  'bufferNudgeOnStall', 'assetListLoadError', 'assetListLoadTimeout', 'assetListParsingError',
  'interstitialAssetItemError', 'internalException', 'aborted', 'attachMediaError', 'unknown',
])
const HINTS: Record<PlaybackDiagnosticCategory, string> = {
  production: '直播数据未继续更新',
  fetch: '播放器未收到新数据',
  playback: '已收到数据但画面未更新',
  thread: '应用繁忙，未能判断',
  unknown: '暂未找到原因',
}

const finite = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const nonnegative = (value: number | null | undefined): number | null => {
  const number = finite(value)
  return number === null ? null : Math.max(0, number)
}
const emptyRole = (): RoleDiagnostics => ({
  samples: [],
  latest: null,
  droppedFrames: null,
  droppedFramesAt: null,
  windowDroppedFramesDelta: null,
  windowDroppedStartAt: null,
  windowDroppedEndAt: null,
  totalVideoFrames: null,
  totalVideoFramesAt: null,
  windowTotalVideoFramesDelta: null,
  windowTotalStartAt: null,
  windowTotalEndAt: null,
  seekableChangedAt: null,
  playlistChangedAt: null,
  lastStall: null,
  recoveryStart: null,
  latestSmoothness: null,
})

/** Distant ranges do not count as data available at the playhead. */
export function playbackBufferAt(buffered: number[][], currentTime: number): {
  bufferAhead: number; bufferedStart: number | null; bufferedEnd: number | null; nextBufferedStart: number | null
} {
  let bufferedStart: number | null = null
  let bufferedEnd: number | null = null
  let nextBufferedStart: number | null = null
  for (const range of buffered) {
    const start = finite(range[0])
    const end = finite(range[1])
    if (start === null || end === null || end < start) continue
    if (currentTime >= start && currentTime <= end) { bufferedStart = start; bufferedEnd = end }
    if (start > currentTime && (nextBufferedStart === null || start < nextBufferedStart)) nextBufferedStart = start
  }
  return { bufferAhead: Math.max(0, (bufferedEnd ?? currentTime) - currentTime),
    bufferedStart, bufferedEnd, nextBufferedStart }
}

export function classifyPlaybackStall(snapshot: PlaybackDiagnosticSnapshot): PlaybackDiagnosticCategory {
  if (snapshot.timerLateMs >= 1000) return 'thread'
  if (!snapshot.observing || snapshot.paused || snapshot.seeking || snapshot.ended) return 'unknown'
  const stopped = snapshot.mediaProgress !== null && snapshot.mediaProgress < 0.1
  if (!stopped) return 'unknown'
  const fragment = snapshot.fragment
  const atFragment = fragment?.start !== null && fragment?.start !== undefined && fragment.end !== null
    && snapshot.currentTime >= fragment.start && snapshot.currentTime <= fragment.end
  if (snapshot.bufferAhead >= 0.5 || (atFragment && fragment?.phase === 'loaded' && fragment.elapsedMs >= 1500)) return 'playback'
  if (!snapshot.localBuffer) return 'unknown'
  const edge = Math.max(snapshot.seekableEnd ?? -Infinity, snapshot.playlistEnd ?? -Infinity)
  const start = Math.max(snapshot.seekableStart ?? -Infinity, snapshot.playlistStart ?? -Infinity)
  const inWindow = snapshot.currentTime >= start
  const requestPending = fragment?.phase === 'loading' && fragment.elapsedMs >= 1500
    && (atFragment || (fragment.start === null && fragment.end === null))
  const requestFailed = snapshot.error?.type === 'networkError'
    && snapshot.error.ageMs <= 5000 && fragment?.phase !== 'buffered'
    && (snapshot.error.details === 'fragLoadError' || snapshot.error.details === 'fragLoadTimeOut')
  if (inWindow && edge > snapshot.currentTime + 0.5 && (requestPending || requestFailed)) return 'fetch'
  const ages = [snapshot.seekableUnchangedMs, snapshot.playlistUnchangedMs].filter((age): age is number => age !== null)
  if (inWindow && ages.length > 0 && ages.every(age => age >= 1500) && edge <= snapshot.currentTime + 0.5) return 'production'
  return 'unknown'
}

export interface SmoothnessWindowSpans {
  windowMs?: number | null
  droppedWindowMs?: number | null
  totalFramesWindowMs?: number | null
}

/**
 * Distinguish steady low-fps streams (e.g. 30 fps) from local frame-drop judder on high-fps
 * streams and true media clock stalls, without false positives during pause, seek, or slow-mo.
 */
export function classifyPlaybackSmoothness(
  snapshot: PlaybackDiagnosticSnapshot,
  windowOrSpans?: number | SmoothnessWindowSpans | null,
): PlaybackSmoothnessDiagnosis {
  const spans: SmoothnessWindowSpans = typeof windowOrSpans === 'number'
    ? { windowMs: windowOrSpans }
    : (windowOrSpans ?? {})
  const presentedFps = nonnegative(snapshot.presentedFps)
  const frameIntervalP95Ms = nonnegative(snapshot.frameIntervalP95Ms)
  const fallbackWindowMs = nonnegative(spans.windowMs) ?? nonnegative(snapshot.sampleWindowMs) ?? nonnegative(snapshot.intervalMs)
  const droppedWindowMs = nonnegative(spans.droppedWindowMs) ?? fallbackWindowMs
  const totalWindowMs = nonnegative(spans.totalFramesWindowMs) ?? fallbackWindowMs
  const droppedWindowSec = droppedWindowMs !== null && droppedWindowMs > 0 ? droppedWindowMs / 1000 : null
  const totalWindowSec = totalWindowMs !== null && totalWindowMs > 0 ? totalWindowMs / 1000 : null
  const dropped = nonnegative(snapshot.droppedFramesDelta)
  const totalDelta = nonnegative(snapshot.totalVideoFramesDelta)

  let dropRate: number | null = null
  if (dropped !== null && totalDelta !== null && totalDelta > 0) {
    if (
      droppedWindowSec !== null
      && totalWindowSec !== null
      && droppedWindowSec !== totalWindowSec
    ) {
      // Counters observed over different spans must always be compared by rate, never divided raw.
      const dropsPerSec = dropped / droppedWindowSec
      const totalPerSec = totalDelta / totalWindowSec
      dropRate = totalPerSec > 0 ? Math.min(1, dropsPerSec / totalPerSec) : null
    } else {
      dropRate = Math.min(1, dropped / totalDelta)
    }
  } else if (dropped !== null && presentedFps !== null && droppedWindowSec !== null) {
    const estimatedTotal = presentedFps * droppedWindowSec + dropped
    dropRate = estimatedTotal > 0 ? Math.min(1, dropped / estimatedTotal) : null
  }

  if (!snapshot.observing || snapshot.paused || snapshot.seeking || snapshot.ended) {
    return { kind: 'inactive', hint: '未处于连续播放', presentedFps, dropRate, frameIntervalP95Ms }
  }
  if (snapshot.timerLateMs >= 1000) {
    return { kind: 'thread-busy', hint: '应用线程繁忙，画面节奏可能受影响', presentedFps, dropRate, frameIntervalP95Ms }
  }

  const rawRate = finite(snapshot.playbackRate)
  const rate = rawRate !== null && rawRate > 0 ? rawRate : 1
  const progressInterval = nonnegative(snapshot.intervalMs)
  const mediaStalled = snapshot.mediaProgress !== null && (
    progressInterval === null || progressInterval >= 400
      ? snapshot.mediaProgress < 0.1
      : snapshot.mediaProgress < (progressInterval / 1000) * rate * 0.2
  )
  if (mediaStalled) {
    const stallCategory = classifyPlaybackStall(snapshot)
    const hint = stallCategory === 'unknown' ? '媒体播放时间停滞' : HINTS[stallCategory]
    return { kind: 'media-stalled', hint, presentedFps, dropRate, frameIntervalP95Ms }
  }

  // Require real playback/frame evidence before claiming smooth or steady low-fps presentation.
  const hasEvidence = snapshot.mediaProgress !== null
    || presentedFps !== null
    || totalDelta !== null
    || frameIntervalP95Ms !== null
    || (dropped !== null && dropped > 0)
  if (!hasEvidence) {
    return { kind: 'inactive', hint: '正在采样…', presentedFps, dropRate, frameIntervalP95Ms }
  }

  const decodedFps = totalDelta !== null && totalWindowSec !== null ? totalDelta / totalWindowSec : null
  const declaredFps = nonnegative(snapshot.declaredFps)
  const normalizedPresentedFps = presentedFps !== null ? presentedFps / rate : null
  const normalizedDecodedFps = decodedFps !== null ? decodedFps / rate : null
  const expectedSourceFps = declaredFps !== null && declaredFps > 0 ? declaredFps : normalizedDecodedFps
  const highFpsSource = expectedSourceFps !== null && expectedSourceFps >= 45

  // Catch both reported drops and silent/uniform drops across all high-fps tiers (60/120 fps etc.).
  const highDropRate = dropRate !== null && dropRate >= 0.05 && (dropped ?? 0) >= 2
  const heavyDropsPerSec = dropped !== null && droppedWindowSec !== null && dropped / droppedWindowSec >= 4
  const highFpsUnderpresented = highFpsSource
    && normalizedPresentedFps !== null
    && normalizedPresentedFps < expectedSourceFps! * 0.8
  const steadySourceUnderpresented = !highFpsSource
    && expectedSourceFps !== null
    && expectedSourceFps >= 20
    && normalizedPresentedFps !== null
    && normalizedPresentedFps < expectedSourceFps * 0.7

  // Scale the P95 jitter threshold by expected presented frame interval so slow playback (e.g. 24 fps @ 0.5x = 83.3 ms) is never flagged.
  const targetPresentedFps = Math.max(5, (expectedSourceFps ?? normalizedPresentedFps ?? 30) * rate)
  const expectedIntervalMs = 1000 / targetPresentedFps
  const jitterThresholdMs = Math.max(40, expectedIntervalMs * 2.2)
  const severeJitter = frameIntervalP95Ms !== null && frameIntervalP95Ms >= jitterThresholdMs

  if (highDropRate || heavyDropsPerSec || highFpsUnderpresented || steadySourceUnderpresented || severeJitter) {
    return {
      kind: 'frame-drops',
      hint: highFpsSource ? '源流为高帧率，但本机呈现掉帧或节奏抖动' : '本机画面呈现掉帧或帧间隔抖动',
      presentedFps,
      dropRate,
      frameIntervalP95Ms,
    }
  }

  const lowDeclared = declaredFps !== null && declaredFps > 0 && declaredFps <= 36
  const lowDecoded = normalizedDecodedFps !== null && normalizedDecodedFps > 0 && normalizedDecodedFps <= 36
  const lowPresentedStable = normalizedPresentedFps !== null
    && normalizedPresentedFps > 0
    && normalizedPresentedFps <= 36
    && !highFpsSource
  if (lowDeclared || lowDecoded || lowPresentedStable) {
    const approxFps = Math.max(1, Math.round(normalizedPresentedFps ?? expectedSourceFps ?? 30))
    return {
      kind: 'source-low-fps',
      hint: `源流约 ${approxFps} fps，本机呈现稳定（非本机掉帧）`,
      presentedFps,
      dropRate,
      frameIntervalP95Ms,
    }
  }

  return { kind: 'smooth', hint: '播放流畅', presentedFps, dropRate, frameIntervalP95Ms }
}

/**
 * Chromium skips compositor frame submission for intentionally hidden `opacity: 0` parked
 * `<video>` elements (`.pip-parked` without `.is-live`), counting those unsubmitted frames
 * in `getVideoPlaybackQuality().droppedVideoFrames` even though decoding and rVFC stay at
 * full frame rate. Detect this host state so drop diagnostics do not mistake parked hiding
 * for real decode/render frame drops.
 */
export function isNonPaintedParkedVideo(video: HTMLVideoElement | null | undefined): boolean {
  const list = video?.parentElement?.classList
  return Boolean(list && list.contains('pip-parked') && !list.contains('is-live'))
}

/** Bounded renderer-only evidence. Incoming third-party objects are never retained. */
export class PlaybackDiagnostics {
  private readonly roles: Record<SourceRole, RoleDiagnostics> = { official: emptyRole(), commentary: emptyRole() }
  private origin: number | null = null

  record(role: SourceRole, input: PlaybackDiagnosticInput): void {
    if (!Number.isFinite(input.at) || !Number.isFinite(input.currentTime)) return
    this.origin ??= input.at
    const state = this.roles[role]
    const at = Math.max(0, input.at - this.origin)
    const previous = state.latest
    if (previous && at <= previous.at) return
    const seekableEnd = finite(input.seekableEnd)
    const playlistEnd = finite(input.playlistEnd)
    if (seekableEnd === null) state.seekableChangedAt = null
    else if (state.seekableChangedAt === null || previous?.seekableEnd === null || seekableEnd > (previous?.seekableEnd ?? -Infinity) + 0.01) state.seekableChangedAt = at
    if (playlistEnd === null) state.playlistChangedAt = null
    else if (state.playlistChangedAt === null || previous?.playlistEnd === null || playlistEnd > (previous?.playlistEnd ?? -Infinity) + 0.01) state.playlistChangedAt = at

    const suppressedDrops = input.droppedFramesSuppressed === true
    const dropped = suppressedDrops ? null : nonnegative(input.droppedFrames)
    let stepDroppedDelta: number | null = null
    let stepDroppedSpanMs: number | null = null
    if (suppressedDrops) {
      // Clear drop baseline and pending window delta while parked non-painted so returning to a
      // visible host never attributes accumulated parked skips as a sudden drop spike.
      state.droppedFrames = null
      state.droppedFramesAt = null
      state.windowDroppedFramesDelta = null
      state.windowDroppedStartAt = null
      state.windowDroppedEndAt = null
    } else if (dropped !== null) {
      if (state.droppedFrames !== null && state.droppedFramesAt !== null) {
        stepDroppedDelta = Math.max(0, dropped - state.droppedFrames)
        stepDroppedSpanMs = Math.max(0, at - state.droppedFramesAt)
        state.windowDroppedFramesDelta = (state.windowDroppedFramesDelta ?? 0) + stepDroppedDelta
        state.windowDroppedStartAt ??= state.droppedFramesAt
        state.windowDroppedEndAt = at
      }
      state.droppedFrames = dropped
      state.droppedFramesAt = at
    }

    const totalFrames = input.totalVideoFrames !== undefined ? nonnegative(input.totalVideoFrames) : undefined
    let stepTotalFramesDelta: number | null = null
    let stepTotalSpanMs: number | null = null
    if (totalFrames !== undefined && totalFrames !== null) {
      if (state.totalVideoFrames !== null && state.totalVideoFramesAt !== null) {
        stepTotalFramesDelta = Math.max(0, totalFrames - state.totalVideoFrames)
        stepTotalSpanMs = Math.max(0, at - state.totalVideoFramesAt)
        state.windowTotalVideoFramesDelta = (state.windowTotalVideoFramesDelta ?? 0) + stepTotalFramesDelta
        state.windowTotalStartAt ??= state.totalVideoFramesAt
        state.windowTotalEndAt = at
      }
      state.totalVideoFrames = totalFrames
      state.totalVideoFramesAt = at
    }

    const last = state.samples.at(-1)
    const willSave = !last || at - last.at >= 1000
    const stepIntervalMs = previous ? at - previous.at : null
    const presentedFps = input.presentedFps !== undefined ? nonnegative(input.presentedFps) : undefined
    const frameIntervalP95Ms = input.frameIntervalP95Ms !== undefined ? nonnegative(input.frameIntervalP95Ms) : undefined
    const playbackRate = input.playbackRate !== undefined ? nonnegative(input.playbackRate) : undefined
    const declaredFps = input.declaredFps !== undefined ? nonnegative(input.declaredFps) : undefined

    const baseSnapshot: Omit<PlaybackDiagnosticSnapshot, 'droppedFramesDelta'> = {
      at,
      intervalMs: stepIntervalMs,
      currentTime: input.currentTime,
      mediaProgress: previous ? input.currentTime - previous.currentTime : null,
      paused: input.paused === true,
      seeking: input.seeking === true,
      ended: input.ended === true,
      readyState: Math.min(4, Math.max(0, finite(input.readyState) ?? 0)),
      observing: input.observing === true,
      ...playbackBufferAt(input.buffered, input.currentTime),
      seekableStart: finite(input.seekableStart),
      seekableEnd,
      seekableUnchangedMs: state.seekableChangedAt === null ? null : at - state.seekableChangedAt,
      playlistStart: finite(input.playlistStart),
      playlistEnd,
      playlistUnchangedMs: state.playlistChangedAt === null ? null : at - state.playlistChangedAt,
      fragment: input.fragment && FRAGMENT_PHASES.has(input.fragment.phase)
        ? {
            phase: input.fragment.phase,
            elapsedMs: nonnegative(input.fragment.elapsedMs) ?? 0,
            start: finite(input.fragment.start),
            end: finite(input.fragment.end),
            loadMs: nonnegative(input.fragment.loadMs),
          }
        : null,
      error: input.error
        ? {
            type: ERROR_TYPES.has(input.error.type) ? input.error.type : null,
            details: ERROR_DETAILS.has(input.error.details) ? input.error.details : null,
            ageMs: nonnegative(input.error.ageMs) ?? 0,
          }
        : null,
      ...(presentedFps !== undefined ? { presentedFps } : {}),
      ...(frameIntervalP95Ms !== undefined ? { frameIntervalP95Ms } : {}),
      ...(playbackRate !== undefined ? { playbackRate } : {}),
      ...(declaredFps !== undefined ? { declaredFps } : {}),
      timerLateMs: nonnegative(input.timerLateMs) ?? 0,
      localBuffer: input.localBuffer && BUFFER_PHASES.has(input.localBuffer.state)
        ? {
            state: input.localBuffer.state,
            seconds: nonnegative(input.localBuffer.seconds) ?? 0,
            completeSegments: nonnegative(input.localBuffer.completeSegments),
          }
        : null,
    }

    // `state.latest` always carries consistent single-step deltas aligned with `intervalMs` / `mediaProgress`.
    const stepWindowMs = stepTotalSpanMs ?? stepDroppedSpanMs ?? stepIntervalMs
    const latestHasTelemetry = presentedFps !== undefined
      || frameIntervalP95Ms !== undefined
      || totalFrames !== undefined
      || declaredFps !== undefined
    const latestSnapshot: PlaybackDiagnosticSnapshot = {
      ...baseSnapshot,
      droppedFramesDelta: stepDroppedDelta,
      ...(totalFrames !== undefined ? { totalVideoFrames: totalFrames, totalVideoFramesDelta: stepTotalFramesDelta } : {}),
      ...(latestHasTelemetry ? { sampleWindowMs: stepWindowMs } : {}),
    }
    const latestSmoothness = classifyPlaybackSmoothness(latestSnapshot, {
      windowMs: stepIntervalMs,
      droppedWindowMs: stepDroppedSpanMs ?? stepIntervalMs,
      totalFramesWindowMs: stepTotalSpanMs ?? stepIntervalMs,
    })
    if (latestHasTelemetry) {
      latestSnapshot.smoothness = latestSmoothness.kind
    }

    state.latest = latestSnapshot
    state.latestSmoothness = latestSmoothness

    if (willSave) {
      // Exported samples accumulate deltas across unsaved sub-second ticks and preserve each counter's true observed span.
      const savedTotalSpanMs = state.windowTotalStartAt !== null && state.windowTotalEndAt !== null
        ? Math.max(0, state.windowTotalEndAt - state.windowTotalStartAt)
        : null
      const savedDroppedSpanMs = state.windowDroppedStartAt !== null && state.windowDroppedEndAt !== null
        ? Math.max(0, state.windowDroppedEndAt - state.windowDroppedStartAt)
        : null
      const savedWindowMs = savedTotalSpanMs ?? savedDroppedSpanMs ?? (last ? at - last.at : stepIntervalMs)
      const includeTotal = totalFrames !== undefined || state.windowTotalVideoFramesDelta !== null
      const savedHasTelemetry = latestHasTelemetry || includeTotal
      const savedSnapshot: PlaybackDiagnosticSnapshot = {
        ...baseSnapshot,
        droppedFramesDelta: state.windowDroppedFramesDelta,
        ...(includeTotal
          ? {
              totalVideoFrames: totalFrames ?? state.totalVideoFrames,
              totalVideoFramesDelta: state.windowTotalVideoFramesDelta,
            }
          : {}),
        ...(savedHasTelemetry ? { sampleWindowMs: savedWindowMs } : {}),
      }
      const savedSmoothness = classifyPlaybackSmoothness(savedSnapshot, {
        windowMs: last ? at - last.at : stepIntervalMs,
        droppedWindowMs: savedDroppedSpanMs ?? (last ? at - last.at : stepIntervalMs),
        totalFramesWindowMs: savedTotalSpanMs ?? (last ? at - last.at : stepIntervalMs),
      })
      if (savedHasTelemetry) {
        savedSnapshot.smoothness = savedSmoothness.kind
      }
      state.samples.push(savedSnapshot)
      state.windowDroppedFramesDelta = null
      state.windowDroppedStartAt = null
      state.windowDroppedEndAt = null
      state.windowTotalVideoFramesDelta = null
      state.windowTotalStartAt = null
      state.windowTotalEndAt = null
      if (state.samples.length > 120) state.samples.shift()
    }

    // Also expire old samples after a scheduling gap, without fabricating missing seconds.
    while (state.samples.length && at - state.samples[0]!.at >= 120_000) state.samples.shift()
    if (state.lastStall?.ongoing) {
      if (latestSnapshot.mediaProgress !== null && latestSnapshot.mediaProgress >= 0.1 && latestSnapshot.observing
        && !latestSnapshot.paused && !latestSnapshot.seeking && !latestSnapshot.ended) state.recoveryStart ??= latestSnapshot
      else state.recoveryStart = null
      state.lastStall.durationMs = (state.recoveryStart ?? latestSnapshot).at - state.lastStall.start.at
      this.updateEvidence(state.lastStall, latestSnapshot)
    }
  }

  startStall(role: SourceRole): void {
    const state = this.roles[role]
    if (!state.latest || state.lastStall?.ongoing) return
    // Detection confirms a preceding no-progress window, so preserve that window's baseline.
    let start = state.latest
    for (let index = state.samples.length - 1; index >= 0; index--) {
      const sample = state.samples[index]!
      if (state.latest.at - sample.at > 1500 || Math.abs(sample.currentTime - state.latest.currentTime) >= 0.1) break
      start = sample
    }
    const category = classifyPlaybackStall(state.latest)
    state.recoveryStart = null
    state.lastStall = { start, end: null, durationMs: state.latest.at - start.at, category, hint: HINTS[category], ongoing: true }
  }

  endStall(role: SourceRole): void {
    const state = this.roles[role]
    const stall = state.lastStall
    if (!stall?.ongoing || !state.latest) return
    this.updateEvidence(stall, state.latest)
    stall.end = state.recoveryStart ?? state.latest
    stall.durationMs = Math.max(0, stall.end.at - stall.start.at)
    stall.ongoing = false
    state.recoveryStart = null
  }

  private updateEvidence(stall: Stall, snapshot: PlaybackDiagnosticSnapshot): void {
    const category = classifyPlaybackStall(snapshot)
    if (category === 'thread' || stall.category === 'unknown') {
      stall.category = category
      stall.hint = HINTS[category]
    }
  }

  reset(role: SourceRole): void { this.roles[role] = emptyRole() }

  summary(role: SourceRole): PlaybackStallSummary | null {
    const stall = this.roles[role].lastStall
    if (!stall) return null
    const origin = this.origin
    return {
      durationMs: stall.durationMs,
      category: stall.category,
      hint: stall.hint,
      ongoing: stall.ongoing,
      ...(origin !== null
        ? {
            startedAt: origin + stall.start.at,
            endedAt: stall.end ? origin + stall.end.at : null,
          }
        : {}),
    }
  }

  smoothness(role: SourceRole): PlaybackSmoothnessDiagnosis | null {
    const diagnosis = this.roles[role].latestSmoothness
    return diagnosis ? { ...diagnosis } : null
  }

  latest(role: SourceRole): PlaybackDiagnosticSnapshot | null {
    const latest = this.roles[role].latest
    return latest ? JSON.parse(JSON.stringify(latest)) : null
  }

  export(): { version: 1; official: { samples: PlaybackDiagnosticSnapshot[]; lastStall: Stall | null }; commentary: { samples: PlaybackDiagnosticSnapshot[]; lastStall: Stall | null } } {
    // All stored properties were picked explicitly in record; return an independent copy.
    return JSON.parse(JSON.stringify({ version: 1,
      official: { samples: this.roles.official.samples, lastStall: this.roles.official.lastStall },
      commentary: { samples: this.roles.commentary.samples, lastStall: this.roles.commentary.lastStall },
    }))
  }
}
