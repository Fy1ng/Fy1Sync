import type { SourceRole } from '../core/types'
import type { RoiRect } from '../core/profileSchema'
import type { FrameFingerprint, HashFrame, HashMatch } from './frameHashCore.mjs'

export interface FrameHashConfig { regions: Record<SourceRole, RoiRect>; masks: RoiRect[] }
export type HashRequest =
  | { type: 'reset'; role?: SourceRole; preserveHistory?: boolean }
  | { type: 'fresh'; since: number }
  | { type: 'frame'; id: number; role: SourceRole; pts: number; wall: number; epoch: string; seq?: number; width: number; height: number; pixels: Uint8ClampedArray; masks: RoiRect[] }
  | { type: 'match'; id: number; fresh: boolean }
  | { type: 'export-peer-window'; id: number; role: SourceRole; maxSeconds: number }
  | { type: 'match-peer'; id: number; role: SourceRole; remoteFrames: HashFrame[] }
export type HashResponse =
  | { type: 'ack'; id?: number; role: SourceRole; epoch?: string; seq?: number }
  | { type: 'result'; id: number; match: HashMatch; counts: Record<SourceRole, number>; historySpan: Record<SourceRole, number>; coarse: boolean }
  | { type: 'peer-window'; id: number; role: SourceRole; frames: { pts: number; fp: FrameFingerprint }[] }
  | { type: 'peer-match'; id: number; match: HashMatch; localSpan: number }
  | { type: 'error'; message: string }
