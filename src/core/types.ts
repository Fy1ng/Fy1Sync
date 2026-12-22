/** Shared domain types for Stream Sync Player. */

import type { QualityOption as SourceQualityOption, VideoCodec } from '../../server/platforms/types'

/** The two media roles the app aligns. */
export type SourceRole = 'official' | 'commentary'

export const SOURCE_ROLES: readonly SourceRole[] = ['official', 'commentary']

/** Shared floor for automatic clock recognition and every sync consumer. */
export const MIN_SYNC_CONFIDENCE = 0.82

/** How a media URL should be handed to the player. */
export type MediaKind = 'progressive' | 'hls' | 'file' | 'test'

/** A resolved, playable media descriptor. */
export type MediaDescriptor = {
  kind: MediaKind
  /** URL actually given to the <video> element or hls.js. */
  url: string
  /** Raw user input, kept for display and diagnostics. */
  input: string
  label: string
  /** Sanitized broadcaster/channel display name for UI labels. */
  streamerName?: string
  /** Preferred vanity/short room ID for UI labels (never used as authoritative stream/danmaku identity). */
  displayRoom?: string
  /** Built-in test sources loop so long sessions stay usable. */
  loop: boolean
  /** True when `url` points at this app's own media proxy. */
  viaProxy: boolean
  /** Platform that produced this descriptor, when it came from an adapter. */
  platform?: PlatformId
  /** Resolver quality choices restart acquisition; they are not hls.js ABR levels. */
  sourceQualities?: SourceQualityOption[]
  sourceQuality?: string
  /** Actual video codec of the attached rendition when it requires codec-aware verification. */
  videoCodec?: VideoCodec
  /** Actual audio codec when the attached rendition carries Dolby E-AC-3 audio. */
  audioCodec?: 'eac3'
  /** Local buffer generation of the attached stream; unchanged on buffer-preserving no-ops. */
  bufferGeneration?: number
  /** Local DVR retention window (seconds) active on the attached stream when locally buffered. */
  bufferRetainSeconds?: number
  /** Immutable Acquisition producer identity; constant across internal reconnects and URL/codec rotations. */
  producerId?: number
  /** True when this local buffer publishes sub-second LL-HLS partial segments. */
  lowLatency?: boolean
  /** Latest sanitized resolver/downgrade notes bound to this attached rendition. */
  sourceNotes?: string[]
  /** Confirmed room of this video, independent of the danmaku subscription. */
  sourceRoom?: string
  sourceChannel?: string
  /** Stable, opaque local-file identity for clock-region memories; never a blob URL. */
  recognitionSourceKey?: string
  /** Platform-qualified chat identity. Never infer it from another platform's room id. */
  danmakuRoom?: string
  /** User-supplied HTTP headers for a direct stream, kept in session for saving/editing. */
  directHeaders?: Record<string, string>
  /** True when `label` was explicitly named by the user rather than derived from hostname. */
  customLabel?: boolean
}

export type BuiltinPlatformId = 'youtube' | 'twitch' | 'douyu' | 'bilibili' | 'huya' | 'douyin' | 'direct' | 'file' | 'test'
export type PlatformId = BuiltinPlatformId | (string & {})

/** Public sender facts received from Douyu. */
export interface DouyuSenderMetadata {
  uid?: string
  level?: number
  nobleLevel?: number
  fansBadge?: { room: string; name: string; level: number }
}

/** One real dgb event. Gift and backpack prop ids belong to separate namespaces. */
export interface DouyuGiftMetadata {
  kind: 'gift' | 'prop'
  id: string
  /** The event's gfcnt, never multiplied by cumulative hits or batch counters. */
  count: number
}

/** Whether a media element behaves as a fixed recording or a moving live edge. */
export type Timebase =
  | { kind: 'vod'; duration: number }
  | { kind: 'live'; seekableStart: number; seekableEnd: number }

/** A snapshot of one media element, used by the sync planner. */
export type MediaSnapshot = {
  role: SourceRole
  /** Current playhead in media time. */
  currentTime: number
  timebase: Timebase
  /** False when no media is loaded; planner skips the source. */
  ready: boolean
}

/** Rewind currently applied to each source, in seconds. */
export type AppliedRewind = Record<SourceRole, number>

export const NO_REWIND: AppliedRewind = { official: 0, commentary: 0 }

/** Legacy default manual sync limit for standalone utility callers that omit an explicit limit. */
export const MAX_OFFSET_SECONDS = 60
/** Default local DVR buffer retention window, in seconds (3 minutes). */
export const DEFAULT_BUFFER_RETENTION_SECONDS = 180
/** Minimum configurable local DVR buffer retention window, in seconds. */
export const MIN_BUFFER_RETENTION_SECONDS = 30
/** Maximum configurable local DVR buffer retention window, in seconds (10 minutes). */
export const MAX_BUFFER_RETENTION_SECONDS = 600
/** Quick-select presets for local DVR buffer retention, in seconds. */
export const BUFFER_RETENTION_PRESETS = [60, 180, 300, 600] as const
/** Upper bound for automatic frame-hash alignment & history search, in seconds. */
export const MAX_AUTO_ALIGN_OFFSET_SECONDS = 180

/** Symmetric or per-direction offset magnitude limit (`official` = positive offset, `commentary` = negative offset). */
export type OffsetLimit = number | Readonly<Record<SourceRole, number>>

/** Clamp and round a persisted/UI buffer retention value into [MIN, MAX] integer seconds. */
export function normalizeBufferRetentionSeconds(
  value: unknown,
  fallback = DEFAULT_BUFFER_RETENTION_SECONDS,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(MAX_BUFFER_RETENTION_SECONDS, Math.max(MIN_BUFFER_RETENTION_SECONDS, Math.round(value)))
}

/** Strict IPC-boundary check for user-supplied buffer retention seconds. */
export function isValidBufferRetentionSeconds(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= MIN_BUFFER_RETENTION_SECONDS
    && value <= MAX_BUFFER_RETENTION_SECONDS
}

/** Derive automatic frame-hash alignment offset ceiling from a buffer retention duration. */
export function autoAlignMaxOffsetForRetention(retentionSeconds: number): number {
  return Math.min(MAX_AUTO_ALIGN_OFFSET_SECONDS, normalizeBufferRetentionSeconds(retentionSeconds))
}

/** Normalize a symmetric or directional offset limit into finite positive per-role bounds. */
export function resolveOffsetLimits(limit: OffsetLimit | null | undefined = MAX_OFFSET_SECONDS): Record<SourceRole, number> {
  if (limit == null) {
    return { official: MAX_OFFSET_SECONDS, commentary: MAX_OFFSET_SECONDS }
  }
  if (typeof limit === 'number') {
    const safe = Number.isFinite(limit) && limit > 0 ? limit : MAX_OFFSET_SECONDS
    return { official: safe, commentary: safe }
  }
  const official = Number.isFinite(limit.official) && limit.official > 0 ? limit.official : MAX_OFFSET_SECONDS
  const commentary = Number.isFinite(limit.commentary) && limit.commentary > 0 ? limit.commentary : MAX_OFFSET_SECONDS
  return { official, commentary }
}

/** Maximum allowed magnitude for a signed offset (`>= 0` delays official, `< 0` delays commentary). */
export function offsetLimitForDirection(offset: number, limit: OffsetLimit = MAX_OFFSET_SECONDS): number {
  const bounds = resolveOffsetLimits(limit)
  return offset >= 0 ? bounds.official : bounds.commentary
}

/** Non-negative overshoot beyond the directional offset limit (0 when within bounds). */
export function offsetOvershoot(offset: number, limit: OffsetLimit = MAX_OFFSET_SECONDS): number {
  if (!Number.isFinite(offset)) return Number.POSITIVE_INFINITY
  const cap = offsetLimitForDirection(offset, limit)
  return Math.max(0, Math.abs(offset) - cap)
}

/** Below this absolute offset the two sources count as aligned. */
export const OFFSET_DEADBAND_SECONDS = 0.1

/** One countdown reading produced by the recognition pipeline. */
export type ClockReading = {
  /** Recognised countdown text, e.g. `00:45`. */
  text: string
  /** Countdown value in seconds, parsed from `text`. */
  seconds: number
  /** Per-character match scores. */
  scores: number[]
  /** Combined confidence in [0, 1]. */
  confidence: number
  /** Media time of the sampled frame. */
  mediaTime: number
  /** High-resolution browser timestamp of the sampled frame. */
  wallTime: number
  frameIndex: number
}

/** A confirmed `n -> n-1` countdown transition. */
export type ClockJumpEvent = {
  source: SourceRole
  from: string
  to: string
  /** Countdown seconds after the jump. */
  toSeconds: number
  /** Media time at which the new value first appeared. */
  mediaTime: number
  wallTime: number
  confidence: number
  frameIndex: number
}

/** Structured recognition failure reasons surfaced to the UI. */
export type RecognitionFailure =
  | 'no-profile'
  | 'profile-incomplete'
  | 'insufficient-templates'
  | 'blank-frame'
  | 'no-candidates'
  | 'low-confidence'
  | 'invalid-format'
  | 'decode-failed'
  | 'canvas-tainted'
  | 'no-video-frame'

export type RecognitionOutcome =
  | { status: 'success'; reading: ClockReading }
  | { status: 'absent' }
  | { status: 'indeterminate'; reason: string }
  | { status: 'failed'; reason: RecognitionFailure; detail?: string }
