/**
 * Wire protocol for the standalone peer-sync relay (`sync-relay/`).
 *
 * Shared by the relay server, Electron main process transport, and renderer
 * room controller. All runtime validators reject malformed or oversized input.
 */

export const SYNC_PROTOCOL_VERSION = 1
export const SYNC_MIN_PROTOCOL_VERSION = 1
export const SYNC_MAX_PROTOCOL_VERSION = 1
export const SYNC_WS_PATH = '/v1/sync'
export const SYNC_CLOSE_PROTOCOL_UNSUPPORTED = 4001

export const ROOM_CODE_LENGTH = 6
/** 8 digits (`2-9`) for newly created numeric room codes; stays compatible with existing v1 clients. */
export const ROOM_CODE_ALPHABET = '23456789'
/** Legacy v1 alphanumeric alphabet accepted during transition alongside standard 6-digit numeric codes. */
export const LEGACY_ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const NUMERIC_ROOM_CODE_PATTERN = /^[0-9]+$/

export const MAX_ROOM_MEMBERS = 16
export const MAX_NICKNAME_LENGTH = 24
export const MAX_EPOCH_LENGTH = 96
export const MAX_ID_LENGTH = 64
export const MAX_FINGERPRINT_BASE64_LENGTH = 220_000
/** 256 KiB hard frame cap; fits an on-demand adaptive 45-60s quantized 64x36 window safely. */
export const MAX_WS_MESSAGE_BYTES = 262_144

export type SyncErrorCode =
  | 'protocol-unsupported'
  | 'invalid-message'
  | 'hello-required'
  | 'room-not-found'
  | 'room-full'
  | 'not-in-room'
  | 'not-host'
  | 'rate-limited'
  | 'target-unavailable'
  | 'server-busy'

export type PeerReferenceRole = 'official' | 'commentary'
export type PeerMatchMethod = 'frame-hash' | 'audio'
export type PeerFingerprintEncoding = 'q8-64x36-deflate' | 'raw-64x36' | 'audio-spectral-v1'

export interface PeerRoomMappingPayload {
  originM: number
  originC: number
  slope: number
  mappingRevision: number
}

export interface PeerAnchorPayload {
  mediaTimelineEpoch: string
  mediaTime: number
  srvWallMs: number
  rate: number
  playing: boolean
  backMarginSec: number
  forwardMarginSec: number
  calibrated: boolean
  referenceRole: PeerReferenceRole | null
  /** Advertised only while the member opts into sharing spectral fingerprints. */
  audioFingerprint?: true
  mapping?: PeerRoomMappingPayload
}

export interface PeerRoomMemberSnapshot {
  memberId: string
  nickname: string
  joinedAt: number
  connected: boolean
  anchor: PeerAnchorPayload | null
}

export type PeerRoomCommandKind = 'align-to-content' | 'advance-all'

export type ClientToServerMessage =
  | { type: 'hello'; protocolVersion: number; appVersion: string }
  | { type: 'clock_ping'; seq: number }
  | { type: 'create_room'; nickname: string }
  | { type: 'join_room'; roomCode: string; nickname: string; reconnectToken?: string }
  | { type: 'leave_room' }
  | { type: 'anchor_update'; anchor: PeerAnchorPayload }
  | { type: 'set_host'; memberId: string }
  | { type: 'request_fingerprint'; requestId: string; targetMemberId: string; maxSeconds?: number; method?: 'audio' }
  | {
    type: 'fingerprint_response'
    requestId: string
    toMemberId: string
    ok: boolean
    mediaTimelineEpoch?: string
    encoding?: PeerFingerprintEncoding
    payloadBase64?: string
    frameCount?: number
    reason?: string
  }
  | {
    type: 'room_command'
    commandId: string
    kind: PeerRoomCommandKind
    targetContentTime?: number
    deltaSeconds?: number
  }
  | {
    type: 'manual_mark'
    markId: string
    mediaTimelineEpoch: string
    mediaTime: number
    srvWallMs: number
  }

export type ServerToClientMessage =
  | { type: 'welcome'; protocolVersion: number; serverNowMs: number; audioFingerprint?: true }
  | { type: 'clock_pong'; seq: number; serverNowMs: number }
  | {
    type: 'room_joined'
    roomCode: string
    memberId: string
    reconnectToken: string
    hostId: string
    roomRevision: number
    members: PeerRoomMemberSnapshot[]
  }
  | {
    type: 'room_state'
    roomCode: string
    hostId: string
    roomRevision: number
    members: PeerRoomMemberSnapshot[]
  }
  | {
    type: 'anchor_patch'
    roomCode: string
    memberId: string
    roomRevision: number
    anchor: PeerAnchorPayload
  }
  // Older v1 relays omit roomCode; the controller also binds each request to its local room context.
  | { type: 'fingerprint_request'; roomCode?: string; requestId: string; fromMemberId: string; maxSeconds: number; method?: 'audio' }
  | {
    type: 'fingerprint_response'
    roomCode?: string
    requestId: string
    fromMemberId: string
    ok: boolean
    mediaTimelineEpoch?: string
    encoding?: PeerFingerprintEncoding
    payloadBase64?: string
    frameCount?: number
    reason?: string
  }
  | {
    type: 'room_command'
    commandId: string
    fromMemberId: string
    kind: PeerRoomCommandKind
    targetContentTime?: number
    deltaSeconds?: number
    issuedAtMs: number
  }
  | {
    type: 'manual_mark'
    markId: string
    fromMemberId: string
    mediaTimelineEpoch: string
    mediaTime: number
    srvWallMs: number
  }
  | {
    type: 'error'
    code: SyncErrorCode
    message: string
    minVersion?: number
    maxVersion?: number
  }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown, min = -1e12, max = 1e12): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function safeId(value: unknown, maxLen = MAX_ID_LENGTH): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen && /^[A-Za-z0-9._:-]+$/.test(value)
}

export function normalizeRoomCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/[\s-]+/g, '').toUpperCase()
  if (cleaned.length !== ROOM_CODE_LENGTH) return null
  if (NUMERIC_ROOM_CODE_PATTERN.test(cleaned)) return cleaned
  for (const ch of cleaned) {
    if (!LEGACY_ROOM_CODE_ALPHABET.includes(ch)) return null
  }
  return cleaned
}

export function sanitizeNickname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_NICKNAME_LENGTH)
  return cleaned.length > 0 ? cleaned : null
}

function parseMapping(raw: unknown): PeerRoomMappingPayload | undefined | null {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return null
  if (!finite(raw.originM, -1e9, 1e9) || !finite(raw.originC, -1e9, 1e9)
    || !finite(raw.slope, 0.5, 2) || !finite(raw.mappingRevision, 0, 1e9)
    || !Number.isInteger(raw.mappingRevision)) {
    return null
  }
  return {
    originM: raw.originM,
    originC: raw.originC,
    slope: raw.slope,
    mappingRevision: raw.mappingRevision,
  }
}

export function parseAnchorPayload(raw: unknown): PeerAnchorPayload | null {
  if (!isRecord(raw)) return null
  if (typeof raw.mediaTimelineEpoch !== 'string' || raw.mediaTimelineEpoch.length === 0
    || raw.mediaTimelineEpoch.length > MAX_EPOCH_LENGTH || /[\x00-\x1f\x7f]/.test(raw.mediaTimelineEpoch)) {
    return null
  }
  if (!finite(raw.mediaTime, -1e8, 1e8) || !finite(raw.srvWallMs, 0, 1e15)
    || !finite(raw.rate, 0.25, 4) || typeof raw.playing !== 'boolean'
    || !finite(raw.backMarginSec, 0, 86_400) || !finite(raw.forwardMarginSec, 0, 86_400)
    || typeof raw.calibrated !== 'boolean') {
    return null
  }
  const role = raw.referenceRole === null || raw.referenceRole === 'official' || raw.referenceRole === 'commentary'
    ? raw.referenceRole : undefined
  if (role === undefined) return null
  const mapping = parseMapping(raw.mapping)
  if (mapping === null) return null
  if (raw.calibrated && !mapping) return null
  return {
    mediaTimelineEpoch: raw.mediaTimelineEpoch,
    mediaTime: raw.mediaTime,
    srvWallMs: raw.srvWallMs,
    rate: raw.rate,
    playing: raw.playing,
    backMarginSec: raw.backMarginSec,
    forwardMarginSec: raw.forwardMarginSec,
    calibrated: raw.calibrated,
    referenceRole: role,
    ...(raw.audioFingerprint === true ? { audioFingerprint: true } : {}),
    ...(mapping ? { mapping } : {}),
  }
}

export function parseClientMessage(raw: unknown): ClientToServerMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null
  switch (raw.type) {
    case 'hello': {
      if (!finite(raw.protocolVersion, 0, 10_000) || !Number.isInteger(raw.protocolVersion)) return null
      const appVersion = typeof raw.appVersion === 'string'
        ? raw.appVersion.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32) : ''
      return { type: 'hello', protocolVersion: raw.protocolVersion, appVersion }
    }
    case 'clock_ping': {
      if (!finite(raw.seq, 0, 1e9) || !Number.isInteger(raw.seq)) return null
      return { type: 'clock_ping', seq: raw.seq }
    }
    case 'create_room': {
      const nickname = sanitizeNickname(raw.nickname)
      if (!nickname) return null
      return { type: 'create_room', nickname }
    }
    case 'join_room': {
      const roomCode = normalizeRoomCode(raw.roomCode)
      const nickname = sanitizeNickname(raw.nickname)
      if (!roomCode || !nickname) return null
      let reconnectToken: string | undefined
      if (raw.reconnectToken !== undefined) {
        if (!safeId(raw.reconnectToken, 96)) return null
        reconnectToken = raw.reconnectToken
      }
      return { type: 'join_room', roomCode, nickname, ...(reconnectToken ? { reconnectToken } : {}) }
    }
    case 'leave_room':
      return { type: 'leave_room' }
    case 'anchor_update': {
      const anchor = parseAnchorPayload(raw.anchor)
      return anchor ? { type: 'anchor_update', anchor } : null
    }
    case 'set_host': {
      if (!safeId(raw.memberId)) return null
      return { type: 'set_host', memberId: raw.memberId }
    }
    case 'request_fingerprint': {
      if (!safeId(raw.requestId) || !safeId(raw.targetMemberId)) return null
      const maxSeconds = raw.maxSeconds === undefined ? 60
        : finite(raw.maxSeconds, 5, 75) ? raw.maxSeconds : null
      if (maxSeconds === null || (raw.method !== undefined && raw.method !== 'audio')) return null
      return { type: 'request_fingerprint', requestId: raw.requestId, targetMemberId: raw.targetMemberId, maxSeconds,
        ...(raw.method === 'audio' ? { method: 'audio' } : {}) }
    }
    case 'fingerprint_response': {
      if (!safeId(raw.requestId) || !safeId(raw.toMemberId) || typeof raw.ok !== 'boolean') return null
      if (!raw.ok) {
        const reason = typeof raw.reason === 'string' ? raw.reason.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) : 'unavailable'
        return { type: 'fingerprint_response', requestId: raw.requestId, toMemberId: raw.toMemberId, ok: false, reason }
      }
      if (typeof raw.mediaTimelineEpoch !== 'string' || raw.mediaTimelineEpoch.length === 0
        || raw.mediaTimelineEpoch.length > MAX_EPOCH_LENGTH || /[\x00-\x1f\x7f]/.test(raw.mediaTimelineEpoch)) {
        return null
      }
      if (raw.encoding !== 'q8-64x36-deflate' && raw.encoding !== 'raw-64x36' && raw.encoding !== 'audio-spectral-v1') return null
      if (typeof raw.payloadBase64 !== 'string' || raw.payloadBase64.length === 0
        || raw.payloadBase64.length > MAX_FINGERPRINT_BASE64_LENGTH
        || !/^[A-Za-z0-9+/=]+$/.test(raw.payloadBase64)) {
        return null
      }
      if (raw.encoding !== 'audio-spectral-v1' && (!finite(raw.frameCount, 1, 400) || !Number.isInteger(raw.frameCount))) return null
      return {
        type: 'fingerprint_response',
        requestId: raw.requestId,
        toMemberId: raw.toMemberId,
        ok: true,
        mediaTimelineEpoch: raw.mediaTimelineEpoch,
        encoding: raw.encoding,
        payloadBase64: raw.payloadBase64,
        ...(raw.encoding === 'audio-spectral-v1' ? {} : { frameCount: raw.frameCount as number }),
      }
    }
    case 'room_command': {
      if (!safeId(raw.commandId)) return null
      if (raw.kind === 'align-to-content') {
        if (!finite(raw.targetContentTime, -1e9, 1e9)) return null
        return { type: 'room_command', commandId: raw.commandId, kind: raw.kind, targetContentTime: raw.targetContentTime }
      }
      if (raw.kind === 'advance-all') {
        if (!finite(raw.deltaSeconds, 0.1, 180)) return null
        return { type: 'room_command', commandId: raw.commandId, kind: raw.kind, deltaSeconds: raw.deltaSeconds }
      }
      return null
    }
    case 'manual_mark': {
      if (!safeId(raw.markId)) return null
      if (typeof raw.mediaTimelineEpoch !== 'string' || raw.mediaTimelineEpoch.length === 0
        || raw.mediaTimelineEpoch.length > MAX_EPOCH_LENGTH || /[\x00-\x1f\x7f]/.test(raw.mediaTimelineEpoch)) {
        return null
      }
      if (!finite(raw.mediaTime, -1e8, 1e8) || !finite(raw.srvWallMs, 0, 1e15)) return null
      return {
        type: 'manual_mark',
        markId: raw.markId,
        mediaTimelineEpoch: raw.mediaTimelineEpoch,
        mediaTime: raw.mediaTime,
        srvWallMs: raw.srvWallMs,
      }
    }
    default:
      return null
  }
}
