/**
 * In-memory room state machine for peer-sync relay.
 *
 * No disk persistence, no account dependency, no IP logging.
 * Supports host disconnect grace periods with deterministic handover,
 * per-client create rate limiting, and idle/lifetime expiration.
 */

import { randomBytes } from 'node:crypto'
import {
  MAX_ROOM_MEMBERS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type ClientToServerMessage,
  type PeerAnchorPayload,
  type PeerRoomMemberSnapshot,
  type SyncErrorCode,
} from './protocol'

const MAX_RECENT_COMMAND_IDS = 64
const ANCHOR_FRESH_MAX_MS = 10_000
const ANCHOR_FUTURE_TOLERANCE_MS = 2_000
const NON_HOST_TARGET_TOLERANCE_SEC = 5
const HOST_TARGET_TOLERANCE_SEC = 60

export interface RoomManagerOptions {
  now?: () => number
  random?: (bytes: number) => Uint8Array
  maxRooms?: number
  maxMembersPerRoom?: number
  disconnectGraceMs?: number
  emptyRoomTtlMs?: number
  maxRoomLifetimeMs?: number
  createRateWindowMs?: number
  maxCreatesPerWindow?: number
  joinFailRateWindowMs?: number
  maxJoinFailuresPerWindow?: number
  maxRateLimitBuckets?: number
  commandRateWindowMs?: number
  maxCommandsPerMemberPerWindow?: number
  maxCommandsPerRoomPerWindow?: number
}

export interface RoomMemberRecord {
  memberId: string
  nickname: string
  reconnectToken: string
  joinedAt: number
  connected: boolean
  disconnectedAt: number | null
  anchor: PeerAnchorPayload | null
}

interface RoomRecord {
  roomCode: string
  createdAt: number
  lastActivityAt: number
  emptySince: number | null
  hostId: string
  revision: number
  members: Map<string, RoomMemberRecord>
  recentCommandIds: Set<string>
  roomCommandTimestamps: number[]
  memberCommandTimestamps: Map<string, number[]>
}

export interface RoomStateView {
  roomCode: string
  hostId: string
  roomRevision: number
  members: PeerRoomMemberSnapshot[]
}

interface RoomSweepResult {
  updated: RoomStateView[]
  destroyed: string[]
}

export type ManagerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: SyncErrorCode; message: string }

const DEFAULTS = {
  maxRooms: 2000,
  maxMembersPerRoom: MAX_ROOM_MEMBERS,
  disconnectGraceMs: 20_000,
  emptyRoomTtlMs: 60_000,
  maxRoomLifetimeMs: 12 * 60 * 60_000,
  createRateWindowMs: 60_000,
  maxCreatesPerWindow: 10,
  joinFailRateWindowMs: 60_000,
  /** Tighter per-IP miss budget to mitigate brute-force guessing on numeric room codes. */
  maxJoinFailuresPerWindow: 8,
  maxRateLimitBuckets: 10_000,
  commandRateWindowMs: 10_000,
  maxCommandsPerMemberPerWindow: 3,
  maxCommandsPerRoomPerWindow: 6,
}

export class RoomManager {
  private readonly now: () => number
  private readonly random: (bytes: number) => Uint8Array
  private readonly maxRooms: number
  private readonly maxMembersPerRoom: number
  private readonly disconnectGraceMs: number
  private readonly emptyRoomTtlMs: number
  private readonly maxRoomLifetimeMs: number
  private readonly createRateWindowMs: number
  private readonly maxCreatesPerWindow: number
  private readonly joinFailRateWindowMs: number
  private readonly maxJoinFailuresPerWindow: number
  private readonly maxRateLimitBuckets: number
  private readonly commandRateWindowMs: number
  private readonly maxCommandsPerMemberPerWindow: number
  private readonly maxCommandsPerRoomPerWindow: number

  private readonly rooms = new Map<string, RoomRecord>()
  private readonly createBuckets = new Map<string, number[]>()
  private readonly joinFailBuckets = new Map<string, number[]>()

  constructor(options: RoomManagerOptions = {}, private readonly onSweep?: (result: RoomSweepResult) => void) {
    this.now = options.now ?? Date.now
    this.random = options.random ?? (bytes => randomBytes(bytes))
    this.maxRooms = options.maxRooms ?? DEFAULTS.maxRooms
    this.maxMembersPerRoom = options.maxMembersPerRoom ?? DEFAULTS.maxMembersPerRoom
    this.disconnectGraceMs = options.disconnectGraceMs ?? DEFAULTS.disconnectGraceMs
    this.emptyRoomTtlMs = options.emptyRoomTtlMs ?? DEFAULTS.emptyRoomTtlMs
    this.maxRoomLifetimeMs = options.maxRoomLifetimeMs ?? DEFAULTS.maxRoomLifetimeMs
    this.createRateWindowMs = options.createRateWindowMs ?? DEFAULTS.createRateWindowMs
    this.maxCreatesPerWindow = options.maxCreatesPerWindow ?? DEFAULTS.maxCreatesPerWindow
    this.joinFailRateWindowMs = options.joinFailRateWindowMs ?? DEFAULTS.joinFailRateWindowMs
    this.maxJoinFailuresPerWindow = options.maxJoinFailuresPerWindow ?? DEFAULTS.maxJoinFailuresPerWindow
    this.maxRateLimitBuckets = options.maxRateLimitBuckets ?? DEFAULTS.maxRateLimitBuckets
    this.commandRateWindowMs = options.commandRateWindowMs ?? DEFAULTS.commandRateWindowMs
    this.maxCommandsPerMemberPerWindow = options.maxCommandsPerMemberPerWindow ?? DEFAULTS.maxCommandsPerMemberPerWindow
    this.maxCommandsPerRoomPerWindow = options.maxCommandsPerRoomPerWindow ?? DEFAULTS.maxCommandsPerRoomPerWindow
  }

  get roomCount(): number { return this.rooms.size }

  createRoom(nickname: string, rateKey: string): ManagerResult<{
    roomCode: string
    memberId: string
    reconnectToken: string
    state: RoomStateView
  }> {
    const now = this.now()
    if (!this.allowCreate(rateKey, now)) {
      return { ok: false, code: 'rate-limited', message: '建房过于频繁，请稍后再试' }
    }
    if (this.rooms.size >= this.maxRooms) {
      this.sweep(now)
      if (this.rooms.size >= this.maxRooms) {
        return { ok: false, code: 'server-busy', message: '当前在线房间数已达上限，请稍后再试' }
      }
    }
    const roomCode = this.generateRoomCode()
    if (!roomCode) {
      return { ok: false, code: 'server-busy', message: '暂时无法分配房间码，请重试' }
    }
    const memberId = this.generateToken(8)
    const reconnectToken = this.generateToken(16)
    const member: RoomMemberRecord = {
      memberId,
      nickname,
      reconnectToken,
      joinedAt: now,
      connected: true,
      disconnectedAt: null,
      anchor: null,
    }
    const room: RoomRecord = {
      roomCode,
      createdAt: now,
      lastActivityAt: now,
      emptySince: null,
      hostId: memberId,
      revision: 1,
      members: new Map([[memberId, member]]),
      recentCommandIds: new Set(),
      roomCommandTimestamps: [],
      memberCommandTimestamps: new Map(),
    }
    this.rooms.set(roomCode, room)
    return { ok: true, value: { roomCode, memberId, reconnectToken, state: this.snapshot(room) } }
  }

  joinRoom(roomCode: string, nickname: string, reconnectToken?: string, rateKey?: string): ManagerResult<{
    roomCode: string
    memberId: string
    reconnectToken: string
    reconnected: boolean
    state: RoomStateView
  }> {
    const now = this.now()
    if (rateKey && this.isJoinRateLimited(rateKey, now)) {
      return { ok: false, code: 'rate-limited', message: '尝试加入房间过于频繁，请稍后再试' }
    }
    const room = this.rooms.get(roomCode)
    if (!room) {
      if (rateKey) this.recordJoinFailure(rateKey, now)
      return { ok: false, code: 'room-not-found', message: '房间不存在或已过期' }
    }
    this.pruneRoomMembers(room, now)
    if (!this.rooms.has(roomCode)) {
      if (rateKey) this.recordJoinFailure(rateKey, now)
      return { ok: false, code: 'room-not-found', message: '房间不存在或已过期' }
    }

    if (reconnectToken) {
      for (const existing of room.members.values()) {
        if (existing.reconnectToken === reconnectToken) {
          existing.connected = true
          existing.disconnectedAt = null
          existing.nickname = nickname
          room.emptySince = null
          room.lastActivityAt = now
          room.revision++
          return {
            ok: true,
            value: {
              roomCode,
              memberId: existing.memberId,
              reconnectToken: existing.reconnectToken,
              reconnected: true,
              state: this.snapshot(room),
            },
          }
        }
      }
    }

    if (room.members.size >= this.maxMembersPerRoom) {
      return { ok: false, code: 'room-full', message: `房间人数已满（最多 ${this.maxMembersPerRoom} 人）` }
    }

    const memberId = this.generateToken(8)
    const nextToken = this.generateToken(16)
    room.members.set(memberId, {
      memberId,
      nickname,
      reconnectToken: nextToken,
      joinedAt: now,
      connected: true,
      disconnectedAt: null,
      anchor: null,
    })
    room.emptySince = null
    room.lastActivityAt = now
    if (!room.members.has(room.hostId)) {
      room.hostId = this.pickNextHost(room) ?? memberId
    }
    room.revision++
    return {
      ok: true,
      value: {
        roomCode,
        memberId,
        reconnectToken: nextToken,
        reconnected: false,
        state: this.snapshot(room),
      },
    }
  }

  updateAnchor(roomCode: string, memberId: string, anchor: PeerAnchorPayload): { roomRevision: number } | null {
    const room = this.rooms.get(roomCode)
    const member = room?.members.get(memberId)
    if (!room || !member) return null
    member.anchor = anchor
    room.lastActivityAt = this.now()
    room.revision++
    return { roomRevision: room.revision }
  }

  setHost(roomCode: string, actorMemberId: string, targetMemberId: string): ManagerResult<RoomStateView> {
    const room = this.rooms.get(roomCode)
    if (!room || !room.members.has(actorMemberId)) {
      return { ok: false, code: 'not-in-room', message: '你尚未加入该房间' }
    }
    if (room.hostId !== actorMemberId) {
      return { ok: false, code: 'not-host', message: '只有房主可以移交基准权限' }
    }
    const target = room.members.get(targetMemberId)
    if (!target || !target.connected) {
      return { ok: false, code: 'target-unavailable', message: '目标成员当前不在线' }
    }
    if (room.hostId !== targetMemberId) {
      room.hostId = targetMemberId
      room.revision++
      room.lastActivityAt = this.now()
    }
    return { ok: true, value: this.snapshot(room) }
  }

  isHost(roomCode: string, memberId: string): boolean {
    const room = this.rooms.get(roomCode)
    return Boolean(room && room.hostId === memberId)
  }

  /**
   * Authorize, rate-limit, deduplicate, and bound-check a room_command before broadcast.
   * `advance-all` stays host-only; `align-to-content` is also allowed for calibrated playing members
   * within the room's active content-time envelope.
   */
  validateRoomCommand(
    roomCode: string,
    memberId: string,
    cmd: Extract<ClientToServerMessage, { type: 'room_command' }>,
  ): ManagerResult<{ broadcast: boolean }> {
    const room = this.rooms.get(roomCode)
    const sender = room?.members.get(memberId)
    if (!room || !sender || !sender.connected) {
      return { ok: false, code: 'not-in-room', message: '当前未加入房间' }
    }
    const isHost = room.hostId === memberId
    if (cmd.kind === 'advance-all' && !isHost) {
      return { ok: false, code: 'not-host', message: '只有房主可以发起全员同步指令' }
    }

    const now = this.now()
    room.roomCommandTimestamps = room.roomCommandTimestamps.filter(ts => now - ts < this.commandRateWindowMs)
    const memberHistory = (room.memberCommandTimestamps.get(memberId) ?? [])
      .filter(ts => now - ts < this.commandRateWindowMs)
    if (memberHistory.length >= this.maxCommandsPerMemberPerWindow
      || room.roomCommandTimestamps.length >= this.maxCommandsPerRoomPerWindow) {
      room.memberCommandTimestamps.set(memberId, memberHistory)
      return { ok: false, code: 'rate-limited', message: '同步指令发送过于频繁，请稍后再试' }
    }

    if (room.recentCommandIds.has(cmd.commandId)) {
      memberHistory.push(now)
      room.memberCommandTimestamps.set(memberId, memberHistory)
      room.roomCommandTimestamps.push(now)
      return { ok: true, value: { broadcast: false } }
    }

    if (cmd.kind === 'align-to-content') {
      if (cmd.targetContentTime === undefined || !Number.isFinite(cmd.targetContentTime)) {
        return { ok: false, code: 'invalid-message', message: '无效的同步目标时间' }
      }
      let minC = Infinity
      let maxReachableC = -Infinity
      let playingCount = 0
      let senderEligible = false
      for (const member of room.members.values()) {
        if (!member.connected || !member.anchor?.calibrated || !member.anchor.mapping || !member.anchor.playing) continue
        const ageMs = now - member.anchor.srvWallMs
        if (!Number.isFinite(ageMs) || ageMs < -ANCHOR_FUTURE_TOLERANCE_MS || ageMs > ANCHOR_FRESH_MAX_MS) continue
        const elapsedSec = Math.max(0, ageMs / 1000)
        const mediaTime = member.anchor.mediaTime + elapsedSec * member.anchor.rate
        const contentTime = member.anchor.mapping.originC
          + member.anchor.mapping.slope * (mediaTime - member.anchor.mapping.originM)
        if (!Number.isFinite(contentTime)) continue
        const slope = Math.abs(member.anchor.mapping.slope) || 1
        const reachable = contentTime + member.anchor.forwardMarginSec * slope
        if (contentTime < minC) minC = contentTime
        if (reachable > maxReachableC) maxReachableC = reachable
        playingCount++
        if (member.memberId === memberId) senderEligible = true
      }

      if (!isHost) {
        if (!senderEligible) {
          return { ok: false, code: 'target-unavailable', message: '请先完成同步标定并保持播放后再发起全员对齐' }
        }
        if (playingCount < 2) {
          return { ok: false, code: 'target-unavailable', message: '暂无其他正在播放的已标定成员可对齐' }
        }
        if (cmd.targetContentTime < minC - NON_HOST_TARGET_TOLERANCE_SEC
          || cmd.targetContentTime > maxReachableC + NON_HOST_TARGET_TOLERANCE_SEC) {
          return { ok: false, code: 'invalid-message', message: '同步目标超出房间有效进度范围' }
        }
      } else if (playingCount >= 1) {
        if (cmd.targetContentTime < minC - HOST_TARGET_TOLERANCE_SEC
          || cmd.targetContentTime > maxReachableC + HOST_TARGET_TOLERANCE_SEC) {
          return { ok: false, code: 'invalid-message', message: '同步目标超出房间有效进度范围' }
        }
      }
    }

    memberHistory.push(now)
    room.memberCommandTimestamps.set(memberId, memberHistory)
    room.roomCommandTimestamps.push(now)
    room.recentCommandIds.add(cmd.commandId)
    while (room.recentCommandIds.size > MAX_RECENT_COMMAND_IDS) {
      const oldest = room.recentCommandIds.values().next().value
      if (oldest === undefined) break
      room.recentCommandIds.delete(oldest)
    }
    room.lastActivityAt = now
    return { ok: true, value: { broadcast: true } }
  }

  hasConnectedMember(roomCode: string, memberId: string): boolean {
    const member = this.rooms.get(roomCode)?.members.get(memberId)
    return Boolean(member?.connected)
  }

  matchesMemberToken(roomCode: string, memberId: string, reconnectToken: string): boolean {
    const member = this.rooms.get(roomCode)?.members.get(memberId)
    return Boolean(member && member.reconnectToken === reconnectToken)
  }

  leaveRoom(roomCode: string, memberId: string): { state: RoomStateView | null; destroyed: boolean } {
    const room = this.rooms.get(roomCode)
    if (!room || !room.members.has(memberId)) return { state: null, destroyed: false }
    room.members.delete(memberId)
    room.memberCommandTimestamps.delete(memberId)
    const now = this.now()
    room.lastActivityAt = now
    if (room.members.size === 0) {
      this.rooms.delete(roomCode)
      return { state: null, destroyed: true }
    }
    if (room.hostId === memberId) {
      room.hostId = this.pickNextHost(room) ?? [...room.members.keys()][0]!
    }
    if (!this.hasAnyConnected(room)) {
      room.emptySince ??= now
    }
    room.revision++
    return { state: this.snapshot(room), destroyed: false }
  }

  markDisconnected(roomCode: string, memberId: string): RoomStateView | null {
    const room = this.rooms.get(roomCode)
    const member = room?.members.get(memberId)
    if (!room || !member) return null
    const now = this.now()
    member.connected = false
    member.disconnectedAt = now
    room.lastActivityAt = now
    if (!this.hasAnyConnected(room)) {
      room.emptySince ??= now
    }
    room.revision++
    return this.snapshot(room)
  }

  /** Reap expired disconnected members (including host handover) and expired rooms. */
  sweep(now = this.now()): RoomSweepResult {
    const updated: RoomStateView[] = []
    const destroyed: string[] = []
    for (const [code, room] of this.rooms) {
      if (now - room.createdAt >= this.maxRoomLifetimeMs) {
        this.rooms.delete(code)
        destroyed.push(code)
        continue
      }
      const changed = this.pruneRoomMembers(room, now)
      if (!this.rooms.has(code)) {
        destroyed.push(code)
        continue
      }
      if (room.emptySince !== null && now - room.emptySince >= this.emptyRoomTtlMs) {
        this.rooms.delete(code)
        destroyed.push(code)
        continue
      }
      if (changed) updated.push(this.snapshot(room))
    }
    this.pruneBucketMap(this.createBuckets, this.createRateWindowMs, now)
    this.pruneBucketMap(this.joinFailBuckets, this.joinFailRateWindowMs, now)
    const result = { updated, destroyed }
    this.onSweep?.(result)
    return result
  }

  getRoomState(roomCode: string): RoomStateView | null {
    const room = this.rooms.get(roomCode)
    return room ? this.snapshot(room) : null
  }

  private pruneRoomMembers(room: RoomRecord, now: number): boolean {
    let changed = false
    for (const [id, member] of room.members) {
      if (!member.connected && member.disconnectedAt !== null && now - member.disconnectedAt >= this.disconnectGraceMs) {
        room.members.delete(id)
        room.memberCommandTimestamps.delete(id)
        changed = true
      }
    }
    if (room.members.size === 0) {
      room.emptySince ??= now
      if (now - room.emptySince >= this.emptyRoomTtlMs) {
        this.rooms.delete(room.roomCode)
        return true
      }
      if (changed) room.revision++
      return changed
    }
    if (!room.members.has(room.hostId)) {
      const next = this.pickNextHost(room) ?? [...room.members.keys()][0]!
      room.hostId = next
      changed = true
    } else if (!room.members.get(room.hostId)!.connected) {
      // Host is still inside grace period: keep hostId until grace expires.
    }
    if (!this.hasAnyConnected(room)) {
      room.emptySince ??= now
    }
    if (changed) room.revision++
    return changed
  }

  private hasAnyConnected(room: RoomRecord): boolean {
    for (const member of room.members.values()) if (member.connected) return true
    return false
  }

  private pickNextHost(room: RoomRecord): string | null {
    const candidates = [...room.members.values()]
      .filter(member => member.connected)
      .sort((a, b) => a.joinedAt - b.joinedAt || a.memberId.localeCompare(b.memberId))
    return candidates[0]?.memberId ?? null
  }

  private snapshot(room: RoomRecord): RoomStateView {
    const members = [...room.members.values()]
      .sort((a, b) => a.joinedAt - b.joinedAt || a.memberId.localeCompare(b.memberId))
      .map<PeerRoomMemberSnapshot>(member => ({
        memberId: member.memberId,
        nickname: member.nickname,
        joinedAt: member.joinedAt,
        connected: member.connected,
        anchor: member.anchor,
      }))
    return {
      roomCode: room.roomCode,
      hostId: room.hostId,
      roomRevision: room.revision,
      members,
    }
  }

  private allowCreate(rateKey: string, now: number): boolean {
    this.ensureBucketCapacity(this.createBuckets, this.createRateWindowMs, now, rateKey)
    const prev = (this.createBuckets.get(rateKey) ?? []).filter(ts => now - ts < this.createRateWindowMs)
    if (prev.length >= this.maxCreatesPerWindow) {
      this.createBuckets.set(rateKey, prev)
      return false
    }
    prev.push(now)
    this.createBuckets.set(rateKey, prev)
    return true
  }

  private isJoinRateLimited(rateKey: string, now: number): boolean {
    const existing = this.joinFailBuckets.get(rateKey)
    if (!existing) return false
    const recent = existing.filter(ts => now - ts < this.joinFailRateWindowMs)
    if (recent.length === 0) {
      this.joinFailBuckets.delete(rateKey)
      return false
    }
    if (recent.length !== existing.length) this.joinFailBuckets.set(rateKey, recent)
    return recent.length >= this.maxJoinFailuresPerWindow
  }

  private recordJoinFailure(rateKey: string, now: number): void {
    this.ensureBucketCapacity(this.joinFailBuckets, this.joinFailRateWindowMs, now, rateKey)
    const recent = (this.joinFailBuckets.get(rateKey) ?? []).filter(ts => now - ts < this.joinFailRateWindowMs)
    recent.push(now)
    this.joinFailBuckets.set(rateKey, recent)
  }

  private pruneBucketMap(buckets: Map<string, number[]>, windowMs: number, now: number): void {
    for (const [key, timestamps] of buckets) {
      const kept = timestamps.filter(ts => now - ts < windowMs)
      if (kept.length === 0) buckets.delete(key)
      else buckets.set(key, kept)
    }
  }

  private ensureBucketCapacity(buckets: Map<string, number[]>, windowMs: number, now: number, incomingKey: string): void {
    if (buckets.has(incomingKey) || buckets.size < this.maxRateLimitBuckets) return
    this.pruneBucketMap(buckets, windowMs, now)
    while (buckets.size >= this.maxRateLimitBuckets) {
      const oldestKey = buckets.keys().next().value
      if (oldestKey === undefined) break
      buckets.delete(oldestKey)
    }
  }

  private generateRoomCode(): string | null {
    for (let attempt = 0; attempt < 32; attempt++) {
      const bytes = this.random(ROOM_CODE_LENGTH)
      let code = ''
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        code += ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]
      }
      if (!this.rooms.has(code)) return code
    }
    return null
  }

  private generateToken(byteLength: number): string {
    return Buffer.from(this.random(byteLength)).toString('hex')
  }
}
