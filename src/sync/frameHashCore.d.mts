export interface FrameFingerprint { hashes: (number | null)[]; detail: Float32Array; valid: Uint8Array; mean?: number; luma?: Float32Array }
/**
 * `frameId` (when supplied to `FramePairDistanceCache`) MUST be a strictly unique, monotonic
 * positive integer per role whose associated `pts` and `fp` are immutable for that ID's lifetime.
 */
export interface HashFrame { pts: number; fp: FrameFingerprint; frameId?: number }
export interface TimedHashFrame extends HashFrame { wall: number; capturedAt?: number; seq?: number }
export interface HashMatch {
  status: 'ok' | 'rejected'; reason?: string; offset?: number; residual?: number; span?: number;
  confidence?: number; temporalCorrelation?: number; uncertainty?: number;
  pairs?: { a: number; b: number; cost: number }[]
}
export type SceneRelationStatus = 'matched' | 'diverged' | 'drifted' | 'uncertain' | 'insufficient'
export interface SceneLiveEvidence {
  officialSeq: number
  officialCapturedAt: number
  commentarySeq: number
  commentaryCapturedAt: number
}
export interface SceneShiftedEvidence {
  direction: 'official-in-commentary' | 'commentary-in-official'
  tailLatestSeq: number
  tailLatestCapturedAt: number
  matchedCount: number
  spanSeconds: number
  offsetSeconds: number
}
export interface SceneVerifiedMapping {
  delta: number
  uncertainty: number
}
export interface SceneRelation {
  status: SceneRelationStatus
  coarse?: number
  detail?: number
  luma?: number
  budgeted?: boolean
  liveEvidence?: SceneLiveEvidence
  shiftedEvidence?: SceneShiftedEvidence
  verifiedMapping?: SceneVerifiedMapping
}
export interface MaskBox { x: number; y: number; width: number; height: number }
export function median(values: readonly number[]): number
export function fingerprint(gray: Uint8Array, masks?: MaskBox[]): FrameFingerprint
export function detailDistance(a: FrameFingerprint, b: FrameFingerprint): number
export class FramePairDistanceCache {
  readonly capacity: number
  constructor(capacity?: number)
  clear(): void
  clearRole(side: 'a' | 'b' | 'official' | 'commentary'): void
}
export function matchFrames(a: HashFrame[], b: HashFrame[], options?: {
  minSpan?: number; stepTolerance?: number; maxCoarse?: number; maxDetail?: number; maxGap?: number; minTemporalCorrelation?: number; temporalStep?: number; temporalBaselineSeconds?: number; pairCache?: FramePairDistanceCache;
}): HashMatch
export function comparePair(a: FrameFingerprint, b: FrameFingerprint, extraMasks?: MaskBox[]): {
  coarse: number; detail: number; luma: number; cost: number; blocks: number
} | null
export interface SceneThresholds {
  sensitivity: number
  sameCoarse: number
  sameDetail: number
  sameLuma: number
  sameTightDetail: number
  sameTightLuma: number
  shiftedCoarse: number
  shiftedDetail: number
  shiftedLuma: number
  shiftedTightDetail: number
  shiftedTightLuma: number
  divergeCoarse: number
  divergeDetail: number
  divergeStrongDetail: number
  divergeLuma: number
}
export const DEFAULT_SCENE_SENSITIVITY: number
export function resolveSceneThresholds(sensitivity?: number): SceneThresholds
export function evaluateSceneRelation(a: TimedHashFrame[], b: TimedHashFrame[], options?: {
  commentaryMasks?: MaskBox[]
  historyA?: TimedHashFrame[]
  historyB?: TimedHashFrame[]
  appliedOffsetSeconds?: number
  verifiedMapping?: SceneVerifiedMapping | null
  requireVerifiedMapping?: boolean
  sensitivity?: number
  nowWall?: number
  minCapturedAt?: number
  maxWorkMs?: number
  maxCompareCalls?: number
  monotonicNow?: () => number
}): SceneRelation
export interface FrameMapping {
  slope: number
  originB: number
  originA: number
  centerA: number
  mad: number
  driftEstimated: boolean
  epoch?: string | number
}
export interface PlaybackObservation {
  playing: boolean
  media: number
  wallMs: number
  rate: number
  epoch: string | number
}
export function fitMapping(pairs: { a: number; b: number }[], options?: { epoch?: string | number }): FrameMapping
export function playbackResidual(mapping: FrameMapping, a: PlaybackObservation, b: PlaybackObservation): number
export const WIDTH: number
export const HEIGHT: number
export const MAX_SCENE_EXTRA_MASK_AREA: number
