/**
 * Room content clock, media-time mapping composition, anchor extrapolation,
 * slowest-member alignment, collective advance-to-live, and pause-wait planning.
 *
 * Pure module with zero DOM/network dependencies.
 * Accuracy target: <= 0.5s (aligned threshold).
 */

import { fitMapping } from './frameHashCore.mjs'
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
export const PEER_FOLLOW_MAX_RATE_ERROR_SECONDS = 3.0
export const PEER_FOLLOW_MIN_FORWARD_BUFFER_SECONDS = 0.6

export type PeerFollowDecision =
  | { kind: 'idle'; rate: 1 }
  | { kind: 'nudge'; rate: number; direction: 'slow-down' | 'speed-up' }
  | { kind: 'insufficient-forward-buffer'; rate: 1 }
  | { kind: 'too-far'; rate: 1; leadSeconds: number }

/**
 * Pure controller for optional gentle auto-follow (Phase 3).
 * Uses bounded uniform group rate adjustments [0.96, 1.04] inside (0.5s, 3.0s],
 * protects live edge headroom on catch-up, and never forces disruptive jumps > 3s.
 */
export function computePeerFollowDecision(
  leadSeconds: number,
  forwardMarginSec: number,
  options: { deadbandSec?: number; maxRateErrorSec?: number; minForwardBufferSec?: number } = {},
): PeerFollowDecision {
  const deadband = options.deadbandSec ?? PEER_ALIGNED_THRESHOLD_SECONDS
  const maxErr = options.maxRateErrorSec ?? PEER_FOLLOW_MAX_RATE_ERROR_SECONDS
  const minFwd = options.minForwardBufferSec ?? PEER_FOLLOW_MIN_FORWARD_BUFFER_SECONDS
  if (!Number.isFinite(leadSeconds) || Math.abs(leadSeconds) <= deadband) {
    return { kind: 'idle', rate: 1 }
  }
  if (Math.abs(leadSeconds) > maxErr) {
    return { kind: 'too-far', rate: 1, leadSeconds }
  }
  if (leadSeconds > 0) {
    // Ahead of reference: slow down gently [0.96, 0.99].
    const delta = Math.max(0.01, Math.min(0.04, leadSeconds * 0.02))
    const rate = Math.round((1 - delta) * 1000) / 1000
    return { kind: 'nudge', rate, direction: 'slow-down' }
  }
  // Behind reference: speed up only if forward buffer headroom exists.
  if (forwardMarginSec < minFwd) {
    return { kind: 'insufficient-forward-buffer', rate: 1 }
  }
  const delta = Math.max(0.01, Math.min(0.04, Math.abs(leadSeconds) * 0.02))
  const rate = Math.round((1 + delta) * 1000) / 1000
  return { kind: 'nudge', rate, direction: 'speed-up' }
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
  slowestMemberId: string | null
  slowestContentTime: number | null
  /** Minimum forward margin across active calibrated members; enables collective catch-up. */
  commonForwardMarginSec: number
  canAdvanceAll: boolean
  members: MemberSyncEvaluation[]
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
 * `fitMapping` yields: m_A = originA + slope_AB * (m_B - originB).
 * Given peer B's room mapping: C(m_B) = originC_B + slope_B * (m_B - originM_B),
 * solving for C(m_A) yields:
 *   C(m_A) = originC_A + slope_A * (m_A - originM_A)
 * where:
 *   originM_A = originA
 *   originC_A = originC_B + slope_B * (originB - originM_B)
 *   slope_A   = slope_B / slope_AB
 */
export function composePeerMappingFromPairs(
  pairs: { a: number; b: number }[],
  localEpoch: string,
  peerMapping: PeerRoomMappingPayload,
  nowMs: number,
  nextRevision: number,
): LocalPeerMapping {
  const fitted = fitMapping(pairs, { epoch: localEpoch })
  const slopeAB = Number.isFinite(fitted.slope) && fitted.slope > 0.5 && fitted.slope < 2 ? fitted.slope : 1
  const slopeA = peerMapping.slope / slopeAB
  const originCA = peerMapping.originC + peerMapping.slope * (fitted.originB - peerMapping.originM)
  return {
    mediaTimelineEpoch: localEpoch,
    originM: fitted.originA,
    originC: originCA,
    slope: slopeA,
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

  let referenceMemberId: string | null = null
  let referenceContentTime: number | null = null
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

  let slowestMemberId: string | null = null
  let slowestContentTime: number | null = null
  let commonForward = Infinity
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
      commonForward = Math.min(commonForward, forwardMarginSec)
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

  const commonForwardMarginSec = activePlayingCount > 0 && Number.isFinite(commonForward) ? commonForward : 0
  return {
    referenceMemberId,
    referenceContentTime,
    slowestMemberId,
    slowestContentTime,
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
