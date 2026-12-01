export interface FrameFingerprint { hashes: (number | null)[]; detail: Float32Array; valid: Uint8Array; luma?: Float32Array }
export interface HashFrame { pts: number; fp: FrameFingerprint }
export interface HashMatch {
  status: 'ok' | 'rejected'; reason?: string; offset?: number; residual?: number; span?: number;
  confidence?: number; temporalCorrelation?: number; uncertainty?: number;
  pairs?: { a: number; b: number; cost: number }[]
}
export function median(values: readonly number[]): number
export function fingerprint(gray: Uint8Array, masks?: { x: number; y: number; width: number; height: number }[]): FrameFingerprint
export function matchFrames(a: HashFrame[], b: HashFrame[], options?: {
  minSpan?: number; stepTolerance?: number; maxCoarse?: number; maxDetail?: number; minTemporalCorrelation?: number; temporalStep?: number;
}): HashMatch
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
