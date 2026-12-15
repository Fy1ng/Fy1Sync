import type { OffsetLimit, SourceRole } from '../core/types'
import type { RoiRect } from '../core/profileSchema'
import type { FrameFingerprint, HashFrame, HashMatch, SceneRelation, SceneVerifiedMapping } from './frameHashCore.mjs'

export interface FrameHashConfig {
  regions: Record<SourceRole, RoiRect>
  masks: RoiRect[]
  commentaryCameraCrop?: RoiRect | null
  /** Optional visual scene sensitivity (0..100, default 50) forwarded to `evaluateSceneRelation`. */
  sceneSensitivity?: number
  /** Optional symmetric or directional automatic alignment offset limit (seconds, capped at 180 s). */
  maxOffsetSeconds?: OffsetLimit
}
export type HashRequest =
  | { type: 'reset'; role?: SourceRole; preserveHistory?: boolean }
  | { type: 'configure'; maxHistorySeconds: number }
  | { type: 'fresh'; since: number }
  | { type: 'frame'; id: number; role: SourceRole; pts: number; wall: number; capturedAt?: number; epoch: string; seq?: number; width: number; height: number; pixels: Uint8ClampedArray; masks: RoiRect[] }
  | { type: 'match'; id: number; fresh: boolean }
  | {
      type: 'scene'
      id: number
      commentaryMasks: RoiRect[]
      appliedOffsetSeconds?: number
      nowWall?: number
      minCapturedAt?: number
      requireVerifiedMapping?: boolean
      sensitivity?: number
      verifiedMapping?: SceneVerifiedMapping | null
      verifiedMappingHistoryGen?: Record<SourceRole, number>
    }
  | { type: 'export-peer-window'; id: number; role: SourceRole; maxSeconds: number }
  | { type: 'match-peer'; id: number; role: SourceRole; remoteFrames: HashFrame[] }
export type HashResponse =
  | { type: 'ack'; id?: number; role: SourceRole; epoch?: string; seq?: number; accepted?: boolean }
  | { type: 'result'; id: number; match: HashMatch; counts: Record<SourceRole, number>; historySpan: Record<SourceRole, number>; coarse: boolean; historyGen?: Record<SourceRole, number> }
  | { type: 'scene'; id: number; relation: SceneRelation; historyGen?: Record<SourceRole, number> }
  | { type: 'peer-window'; id: number; role: SourceRole; frames: { pts: number; fp: FrameFingerprint }[] }
  | { type: 'peer-match'; id: number; match: HashMatch; localSpan: number }
  | { type: 'error'; message: string }
