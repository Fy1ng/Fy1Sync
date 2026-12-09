/**
 * Room content clock, media-time mapping composition, anchor extrapolation,
 * slowest-member alignment, collective advance-to-live, and pause-wait planning.
 *
 * Pure module with zero DOM/network dependencies.
 * Accuracy target: <= 0.5s (aligned threshold).
 */

import { fitMapping, median } from './frameHashCore.mjs'
import type {
  PeerAnchorPayload,
  PeerRoomMappingPayload,
  PeerRoomMemberSnapshot,
} from '../../sync-relay/protocol'

export const PEER_ALIGNED_THRESHOLD_SECONDS = 0.5
export const PEER_ANCHOR_STALE_MS = 10_000
export const PEER_MIN_ADVANCE_ALL_SECONDS = 1.5
export const PEER_MAX_PAUSE_WAIT_SECONDS = 45
export const PEER_DRIFT_RECHECK_THRESHOLD_SECONDS = 0.4
/** Reject matches whose unconstrained free slope diverges wildly from nominal 1.0x live playback. */
export const PEER_MAX_FREE_SLOPE_DEVIATION = 0.08
const PEER_TRANSLATION_INLIER_FLOOR_SECONDS = 0.25

/** A buffered stream can advance more slowly than wall time across a segment boundary. */
export function isContinuousPlaybackPosition(previous: number, current: number, elapsedMs: number, rate: number): boolean {
  const advance = current - previous
  return advance >= -0.25 && advance <= Math.max(0, elapsedMs) / 1000 * rate + 0.75
}

export interface LocalPeerMapping extends PeerRoomMappingPayload {
  mediaTimelineEpoch: string
  source: 'root' | 'fingerprint' | 'manual-mark'
  updatedAtMs: number
}

export interface MemberSyncEvaluation {
  memberId: string
  nickname: string
  isHost: boolean
  isSelf: boolean
  connected: boolean
  status: 'aligned' | 'ahead' | 'behind' | 'paused' | 'uncalibrated' | 'stale' | 'offline'
  /** Positive means ahead of room reference; negative means behind room reference. */
  leadSeconds: number | null
  contentTime: number | null
  backMarginSec: number
  forwardMarginSec: number
}

export interface RoomSyncSummary {
  referenceMemberId: string | null
  referenceContentTime: number | null
  /** Active playing reference member (prefers host when playing, otherwise first playing calibrated peer). */
  playingReferenceMemberId: string | null
  playingReferenceContentTime: number | null
  slowestMemberId: string | null
  slowestContentTime: number | null
  fastestContentTime: number | null
  activePlayingCount: number
  /** Shared safe maximum content time reachable by every active calibrated member without stalling. */
  commonMaxContentTime: number | null
  /** Shared advance headroom relative to `referenceContentTime` after deducting per-member lag. */
  commonForwardMarginSec: number
  canAdvanceAll: boolean
  members: MemberSyncEvaluation[]
}

export type SmartRoomAlignTarget =
  | { kind: 'no-peers' }
  | { kind: 'already-aligned' }
  | { kind: 'align'; targetContentTime: number }

/**
 * Compute the optimal shared room content target across all online, fresh, calibrated, playing members:
 * - Already within aligned threshold -> no-op
 * - Otherwise picks the freshest point every active member can reach without stalling at live edge
 *   (slow peers with forward buffer advance; live-edge slowest stays put; faster peers rewind).
 */
export function computeSmartRoomAlignTarget(
  summary: RoomSyncSummary,
  options: { alignedThresholdSec?: number; liveEdgeCushionSec?: number } = {},
): SmartRoomAlignTarget {
  const threshold = options.alignedThresholdSec ?? PEER_ALIGNED_THRESHOLD_SECONDS
  const cushion = options.liveEdgeCushionSec ?? 0.3
  if (summary.activePlayingCount < 2
    || summary.slowestContentTime === null
    || summary.fastestContentTime === null
    || summary.commonMaxContentTime === null) {
    return { kind: 'no-peers' }
  }
  if (summary.fastestContentTime - summary.slowestContentTime <= threshold) {
    return { kind: 'already-aligned' }
  }
  const targetContentTime = Math.max(
    summary.slowestContentTime,
    Math.min(summary.fastestContentTime, summary.commonMaxContentTime - cushion),
  )
  return { kind: 'align', targetContentTime }
}

export type AlignExecutionPlan =
  | { kind: 'already-aligned'; deltaSeconds: number }
  | { kind: 'shift'; deltaSeconds: number }
  | { kind: 'shift-and-wait'; seekDeltaSeconds: number; waitSeconds: number; totalDeltaSeconds: number }
  | { kind: 'wait-only'; waitSeconds: number; totalDeltaSeconds: number }
  | { kind: 'cannot-advance'; missingSeconds: number; reason: 'behind-live-edge' }
  | { kind: 'wait-too-long'; seekDeltaSeconds: number; remainingSeconds: number }

/** Initialize the room's content clock from the first ready host's timeline. */
export function createRootMapping(mediaTimelineEpoch: string, nowMs: number, revision = 1): LocalPeerMapping {
  return {
    mediaTimelineEpoch,
    originM: 0,
    originC: 0,
    slope: 1,
    mappingRevision: revision,
    source: 'root',
    updatedAtMs: nowMs,
  }
}

/**
 * Compose local media timeline A onto room content clock C using matched pairs
 * between local media A (`pair.a`) and calibrated peer B (`pair.b`).
 *
 * Same-match live broadcasts share nominal playback speed (`slope = 1.0`). Short-window
 * free linear regression amplifies ~5fps quantization jitter into ±1-3s/min phantom drift,
 * so we fix `slope = 1.0`, robustly estimate pure translation (`a - b`) with MAD inlier
 * filtering, and use unconstrained free-slope deviation strictly as an outlier rejection check.
 */
export function composePeerMappingFromPairs(
  pairs: { a: number; b: number }[],
  localEpoch: string,
  peerMapping: PeerRoomMappingPayload,
  nowMs: number,
  nextRevision: number,
): LocalPeerMapping {
  const finitePairs = pairs.filter(p => Number.isFinite(p.a) && Number.isFinite(p.b))
  if (finitePairs.length < 8) throw new Error('insufficient mapping evidence')

  const rawDeltas = finitePairs.map(p => p.a - p.b)
  const coarseDelta = median(rawDeltas)
  const mad = median(rawDeltas.map(d => Math.abs(d - coarseDelta)))
  const inlierTolerance = Math.max(PEER_TRANSLATION_INLIER_FLOOR_SECONDS, mad * 3)
  const inliers = finitePairs.filter(p => Math.abs((p.a - p.b) - coarseDelta) <= inlierTolerance)
  if (inliers.length < 8) throw new Error('insufficient mapping evidence')

  // Use unconstrained slope solely as an outlier/rate-mismatch detector, never as an extrapolation multiplier.
  const fitted = fitMapping(inliers, { epoch: localEpoch })
  if (fitted.driftEstimated && (!Number.isFinite(fitted.slope) || Math.abs(fitted.slope - 1) > PEER_MAX_FREE_SLOPE_DEVIATION)) {
    throw new Error('inconsistent peer playback rate')
  }

  const delta = median(inliers.map(p => p.a - p.b))
  const originB = median(inliers.map(p => p.b))
  const originA = originB + delta
  const originCA = peerMapping.originC + peerMapping.slope * (originB - peerMapping.originM)
  return {
    mediaTimelineEpoch: localEpoch,
    originM: originA,
    originC: originCA,
    slope: 1,
    mappingRevision: nextRevision,
    source: 'fingerprint',
    updatedAtMs: nowMs,
  }
}

/**
 * Establish a mapping from a manual mark pair ("tap together on the same match event").
 * Records media times directly so subsequent pauses or seeks do not invalidate the mark.
 */
export function composePeerMappingFromManualMark(
  localMediaTime: number,
  peerMediaTime: number,
  localEpoch: string,
  peerMapping: PeerRoomMappingPayload,
  nowMs: number,
  nextRevision: number,
): LocalPeerMapping {
  const originCA = peerMapping.originC + peerMapping.slope * (peerMediaTime - peerMapping.originM)
  return {
    mediaTimelineEpoch: localEpoch,
    originM: localMediaTime,
    originC: originCA,
    slope: peerMapping.slope,
    mappingRevision: nextRevision,
    source: 'manual-mark',
    updatedAtMs: nowMs,
  }
}

/** Map a local media time onto the room content clock. */
export function mediaTimeToContentTime(mediaTime: number, mapping: PeerRoomMappingPayload): number {
  return mapping.originC + mapping.slope * (mediaTime - mapping.originM)
}

/** Convert a desired room content time delta back into a local media time delta. */
export function contentDeltaToMediaDelta(contentDelta: number, mapping: PeerRoomMappingPayload): number {
  return mapping.slope !== 0 ? contentDelta / mapping.slope : contentDelta
}

/**
 * Extrapolate a member's current room content time at calibrated server timestamp `nowSrvMs`.
 * Returns `null` when uncalibrated, missing mapping, or stale beyond `maxStaleMs`.
 */
export function extrapolatePeerContentTime(
  anchor: PeerAnchorPayload | null | undefined,
  nowSrvMs: number,
  maxStaleMs = PEER_ANCHOR_STALE_MS,
): { mediaTime: number; contentTime: number; ageMs: number } | null {
  if (!anchor || !anchor.calibrated || !anchor.mapping) return null
  const ageMs = nowSrvMs - anchor.srvWallMs
  if (!Number.isFinite(ageMs) || ageMs < -2_000 || ageMs > maxStaleMs) return null
  const clampedElapsedSec = Math.max(0, ageMs / 1000)
  const mediaTime = anchor.playing ? anchor.mediaTime + clampedElapsedSec * anchor.rate : anchor.mediaTime
  const contentTime = mediaTimeToContentTime(mediaTime, anchor.mapping)
  return { mediaTime, contentTime, ageMs }
}

/** Evaluate all room members relative to the reference member (host by default). */
export function evaluateRoomSync(
  members: readonly PeerRoomMemberSnapshot[],
  hostId: string,
  selfMemberId: string,
  nowSrvMs: number,
  options: {
    referenceMemberId?: string
    alignedThresholdSec?: number
    maxStaleMs?: number
  } = {},
): RoomSyncSummary {
  const threshold = options.alignedThresholdSec ?? PEER_ALIGNED_THRESHOLD_SECONDS
  const maxStaleMs = options.maxStaleMs ?? PEER_ANCHOR_STALE_MS
  const preferredRef = options.referenceMemberId ?? hostId

  const extrapolated = new Map<string, { mediaTime: number; contentTime: number; ageMs: number } | null>()
  for (const member of members) {
    extrapolated.set(
      member.memberId,
      member.connected ? extrapolatePeerContentTime(member.anchor, nowSrvMs, maxStaleMs) : null,
    )
  }

  let playingReferenceMemberId: string | null = null
  let playingReferenceContentTime: number | null = null
  const preferredPlaying = members.find(m =>
    m.memberId === preferredRef && m.connected && Boolean(m.anchor?.playing) && extrapolated.get(m.memberId) !== null,
  )
  if (preferredPlaying) {
    playingReferenceMemberId = preferredPlaying.memberId
    playingReferenceContentTime = extrapolated.get(preferredPlaying.memberId)!.contentTime
  } else {
    const fallbackPlaying = members.find(m =>
      m.connected && Boolean(m.anchor?.playing) && extrapolated.get(m.memberId) !== null,
    )
    if (fallbackPlaying) {
      playingReferenceMemberId = fallbackPlaying.memberId
      playingReferenceContentTime = extrapolated.get(fallbackPlaying.memberId)!.contentTime
    }
  }

  let referenceMemberId: string | null = playingReferenceMemberId
  let referenceContentTime: number | null = playingReferenceContentTime
  if (referenceMemberId === null) {
    const preferred = members.find(m => m.memberId === preferredRef && m.connected && extrapolated.get(m.memberId) !== null)
    if (preferred) {
      referenceMemberId = preferred.memberId
      referenceContentTime = extrapolated.get(preferred.memberId)!.contentTime
    } else {
      const fallback = members.find(m => m.connected && extrapolated.get(m.memberId) !== null)
      if (fallback) {
        referenceMemberId = fallback.memberId
        referenceContentTime = extrapolated.get(fallback.memberId)!.contentTime
      }
    }
  }

  let slowestMemberId: string | null = null
  let slowestContentTime: number | null = null
  let fastestContentTime: number | null = null
  let commonMaxReachable = Infinity
  let activePlayingCount = 0

  const evaluations: MemberSyncEvaluation[] = members.map(member => {
    const isHost = member.memberId === hostId
    const isSelf = member.memberId === selfMemberId
    const anchor = member.anchor
    const backMarginSec = anchor?.backMarginSec ?? 0
    const forwardMarginSec = anchor?.forwardMarginSec ?? 0

    if (!member.connected) {
      return {
        memberId: member.memberId,
        nickname: member.nickname,
        isHost,
        isSelf,
        connected: false,
        status: 'offline',
        leadSeconds: null,
        contentTime: null,
        backMarginSec,
        forwardMarginSec,
      }
    }

    if (!anchor || !anchor.calibrated || !anchor.mapping) {
      return {
        memberId: member.memberId,
        nickname: member.nickname,
        isHost,
        isSelf,
        connected: true,
        status: 'uncalibrated',
        leadSeconds: null,
        contentTime: null,
        backMarginSec,
        forwardMarginSec,
      }
    }

    const pos = extrapolated.get(member.memberId)
    if (!pos) {
      return {
        memberId: member.memberId,
        nickname: member.nickname,
        isHost,
        isSelf,
        connected: true,
        status: 'stale',
        leadSeconds: null,
        contentTime: null,
        backMarginSec,
        forwardMarginSec,
      }
    }

    const leadSeconds = referenceContentTime !== null ? pos.contentTime - referenceContentTime : 0
    if (anchor.playing) {
      activePlayingCount++
      if (slowestContentTime === null || pos.contentTime < slowestContentTime) {
        slowestContentTime = pos.contentTime
        slowestMemberId = member.memberId
      }
      if (fastestContentTime === null || pos.contentTime > fastestContentTime) {
        fastestContentTime = pos.contentTime
      }
      const memberSlope = Math.abs(anchor.mapping.slope) || 1
      const maxReachableC = pos.contentTime + forwardMarginSec * memberSlope
      commonMaxReachable = Math.min(commonMaxReachable, maxReachableC)
    }

    let status: MemberSyncEvaluation['status']
    if (!anchor.playing) status = 'paused'
    else if (Math.abs(leadSeconds) <= threshold) status = 'aligned'
    else status = leadSeconds > 0 ? 'ahead' : 'behind'

    return {
      memberId: member.memberId,
      nickname: member.nickname,
      isHost,
      isSelf,
      connected: true,
      status,
      leadSeconds,
      contentTime: pos.contentTime,
      backMarginSec,
      forwardMarginSec,
    }
  })

  const commonMaxContentTime = activePlayingCount > 0 && Number.isFinite(commonMaxReachable)
    ? commonMaxReachable : null
  const commonForwardMarginSec = commonMaxContentTime !== null && playingReferenceContentTime !== null
    ? Math.max(0, commonMaxContentTime - playingReferenceContentTime)
    : 0
  return {
    referenceMemberId,
    referenceContentTime,
    playingReferenceMemberId,
    playingReferenceContentTime,
    slowestMemberId,
    slowestContentTime,
    fastestContentTime,
    activePlayingCount,
    commonMaxContentTime,
    commonForwardMarginSec,
    canAdvanceAll: activePlayingCount >= 2 && commonForwardMarginSec >= PEER_MIN_ADVANCE_ALL_SECONDS,
    members: evaluations,
  }
}

/**
 * Plan how to apply a signed media-time shift `deltaSeconds` given local buffer margins.
 * Positive = seek forward; negative = rewind (falling back to pause-wait when rewind buffer is short).
 */
export function planLocalAlignmentAction(
  deltaSeconds: number,
  margins: { backMarginSec: number; forwardMarginSec: number },
  options: {
    alignedThresholdSec?: number
    maxPauseWaitSec?: number
  } = {},
): AlignExecutionPlan {
  const threshold = options.alignedThresholdSec ?? PEER_ALIGNED_THRESHOLD_SECONDS
  const maxPauseWait = options.maxPauseWaitSec ?? PEER_MAX_PAUSE_WAIT_SECONDS
  if (!Number.isFinite(deltaSeconds) || Math.abs(deltaSeconds) <= threshold) {
    return { kind: 'already-aligned', deltaSeconds: 0 }
  }
  if (deltaSeconds > 0) {
    if (margins.forwardMarginSec >= deltaSeconds - 0.15) {
      return { kind: 'shift', deltaSeconds: Math.min(deltaSeconds, margins.forwardMarginSec) }
    }
    return {
      kind: 'cannot-advance',
      missingSeconds: Math.max(0, deltaSeconds - margins.forwardMarginSec),
      reason: 'behind-live-edge',
    }
  }

  // Negative delta: rewind.
  const needBack = Math.abs(deltaSeconds)
  if (margins.backMarginSec >= needBack - 0.1) {
    return { kind: 'shift', deltaSeconds: -Math.min(needBack, margins.backMarginSec) }
  }
  const seekBack = margins.backMarginSec >= 0.25 ? margins.backMarginSec : 0
  const remaining = Math.max(0, needBack - seekBack)
  if (remaining > maxPauseWait) {
    return { kind: 'wait-too-long', seekDeltaSeconds: -seekBack, remainingSeconds: remaining }
  }
  if (seekBack > 0) {
    return {
      kind: 'shift-and-wait',
      seekDeltaSeconds: -seekBack,
      waitSeconds: remaining,
      totalDeltaSeconds: deltaSeconds,
    }
  }
  return { kind: 'wait-only', waitSeconds: remaining, totalDeltaSeconds: deltaSeconds }
}

/** Apply a manual relative offset (e.g. -0.5s / +0.5s) to an existing room mapping. */
export function adjustMappingOffset(
  mapping: LocalPeerMapping,
  deltaContentSeconds: number,
  nowMs: number,
): LocalPeerMapping {
  return {
    ...mapping,
    originC: mapping.originC + deltaContentSeconds,
    mappingRevision: mapping.mappingRevision + 1,
    updatedAtMs: nowMs,
  }
}
