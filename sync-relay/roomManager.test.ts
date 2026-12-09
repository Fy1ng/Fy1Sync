import { describe, expect, it } from 'vitest'
import { RoomManager } from './roomManager'
import {
  LEGACY_ROOM_CODE_ALPHABET,
  normalizeRoomCode,
  parseAnchorPayload,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type PeerAnchorPayload,
} from './protocol'

function sampleAnchor(overrides: Partial<PeerAnchorPayload> = {}): PeerAnchorPayload {
  return {
    mediaTimelineEpoch: '1:0',
    mediaTime: 120.5,
    srvWallMs: 100_000,
    rate: 1,
    playing: true,
    backMarginSec: 40,
    forwardMarginSec: 5,
    calibrated: true,
    referenceRole: 'official',
    mapping: { originM: 100, originC: 100, slope: 1, mappingRevision: 1 },
    ...overrides,
  }
}

describe('RoomManager', () => {
  it('creates rooms with pure numeric 6-digit codes compatible with v1 clients and enforces create rate limits', () => {
    let clock = 1_000
    const manager = new RoomManager({ now: () => clock, maxCreatesPerWindow: 2, createRateWindowMs: 10_000 })

    const r1 = manager.createRoom('玩家A', 'client-1')
    expect(r1.ok).toBe(true)
    if (!r1.ok) return
    expect(r1.value.roomCode).toHaveLength(ROOM_CODE_LENGTH)
    expect(r1.value.roomCode).toMatch(/^[2-9]{6}$/)
    for (const ch of r1.value.roomCode) {
      expect(ROOM_CODE_ALPHABET).toContain(ch)
      expect(LEGACY_ROOM_CODE_ALPHABET).toContain(ch)
    }
    expect(r1.value.state.hostId).toBe(r1.value.memberId)

    const r2 = manager.createRoom('玩家B', 'client-1')
    expect(r2.ok).toBe(true)

    const r3 = manager.createRoom('玩家C', 'client-1')
    expect(r3).toEqual({ ok: false, code: 'rate-limited', message: '建房过于频繁，请稍后再试' })

    clock += 10_001
    const r4 = manager.createRoom('玩家C', 'client-1')
    expect(r4.ok).toBe(true)
  })

  it('supports reconnect within grace period and hands over host deterministically after timeout', () => {
    let clock = 5_000
    const manager = new RoomManager({ now: () => clock, disconnectGraceMs: 20_000, emptyRoomTtlMs: 60_000 })

    const host = manager.createRoom('房主', 'k1')
    if (!host.ok) throw new Error('expected room')
    clock += 1_000
    const guest1 = manager.joinRoom(host.value.roomCode, '好友1')
    if (!guest1.ok) throw new Error('expected join')
    clock += 1_000
    const guest2 = manager.joinRoom(host.value.roomCode, '好友2')
    if (!guest2.ok) throw new Error('expected join')

    // Host disconnects: stays host inside grace period.
    clock += 500
    const afterDisconnect = manager.markDisconnected(host.value.roomCode, host.value.memberId)
    expect(afterDisconnect?.hostId).toBe(host.value.memberId)
    expect(afterDisconnect?.members.find(m => m.memberId === host.value.memberId)?.connected).toBe(false)

    // Reconnect before timeout restores the same memberId and host role.
    clock += 5_000
    const rejoined = manager.joinRoom(host.value.roomCode, '房主改名', host.value.reconnectToken)
    expect(rejoined.ok).toBe(true)
    if (!rejoined.ok) return
    expect(rejoined.value.reconnected).toBe(true)
    expect(rejoined.value.memberId).toBe(host.value.memberId)
    expect(rejoined.value.state.hostId).toBe(host.value.memberId)

    // Disconnect again and let grace period expire -> guest1 becomes host.
    manager.markDisconnected(host.value.roomCode, host.value.memberId)
    clock += 20_001
    const swept = manager.sweep()
    expect(swept.updated).toHaveLength(1)
    expect(swept.updated[0]!.hostId).toBe(guest1.value.memberId)
    expect(swept.updated[0]!.members.map(m => m.memberId)).toEqual([guest1.value.memberId, guest2.value.memberId])
  })

  it('enforces max members, anchor updates, host transfer, and empty room expiration', () => {
    let clock = 10_000
    const manager = new RoomManager({ now: () => clock, maxMembersPerRoom: 2, disconnectGraceMs: 5_000, emptyRoomTtlMs: 30_000 })

    const host = manager.createRoom('A', 'k1')
    if (!host.ok) throw new Error('expected room')
    const guest = manager.joinRoom(host.value.roomCode, 'B')
    if (!guest.ok) throw new Error('expected join')
    const extra = manager.joinRoom(host.value.roomCode, 'C')
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.code).toBe('room-full')

    const updated = manager.updateAnchor(host.value.roomCode, guest.value.memberId, sampleAnchor())
    expect(updated?.roomRevision).toBeGreaterThan(1)
    expect(manager.getRoomState(host.value.roomCode)?.members.find(m => m.memberId === guest.value.memberId)?.anchor?.mediaTime).toBe(120.5)

    // Only host can transfer host.
    expect(manager.setHost(host.value.roomCode, guest.value.memberId, guest.value.memberId).ok).toBe(false)
    const transferred = manager.setHost(host.value.roomCode, host.value.memberId, guest.value.memberId)
    expect(transferred.ok).toBe(true)
    if (transferred.ok) expect(transferred.value.hostId).toBe(guest.value.memberId)

    // Both disconnect -> empty room reaped after emptyRoomTtlMs.
    manager.markDisconnected(host.value.roomCode, host.value.memberId)
    manager.markDisconnected(host.value.roomCode, guest.value.memberId)
    clock += 30_001
    const swept = manager.sweep()
    expect(swept.destroyed).toContain(host.value.roomCode)
    expect(manager.roomCount).toBe(0)
  })

  it('rate-limits failed join_room attempts per rateKey to block room code enumeration and sweeps buckets', () => {
    let clock = 50_000
    const manager = new RoomManager({
      now: () => clock,
      joinFailRateWindowMs: 10_000,
      maxJoinFailuresPerWindow: 3,
      maxRateLimitBuckets: 4,
    })

    for (let i = 0; i < 3; i++) {
      const miss = manager.joinRoom('234567', 'Probe', undefined, 'attacker-key')
      expect(miss.ok).toBe(false)
      if (!miss.ok) expect(miss.code).toBe('room-not-found')
    }
    const blocked = manager.joinRoom('234567', 'Probe', undefined, 'attacker-key')
    expect(blocked).toEqual({ ok: false, code: 'rate-limited', message: '尝试加入房间过于频繁，请稍后再试' })

    // Different rateKey is unaffected.
    const other = manager.joinRoom('234567', 'Other', undefined, 'benign-key')
    expect(other.ok).toBe(false)
    if (!other.ok) expect(other.code).toBe('room-not-found')

    // After window expires and sweep runs, rate limit clears cleanly.
    clock += 10_001
    manager.sweep()
    const afterWindow = manager.joinRoom('234567', 'Probe', undefined, 'attacker-key')
    expect(afterWindow.ok).toBe(false)
    if (!afterWindow.ok) expect(afterWindow.code).toBe('room-not-found')
  })

  it('verifies matchesMemberToken for in-place same-socket reconnects', () => {
    const manager = new RoomManager()
    const created = manager.createRoom('Solo', 'k1')
    if (!created.ok) throw new Error('expected room')
    expect(manager.matchesMemberToken(created.value.roomCode, created.value.memberId, created.value.reconnectToken)).toBe(true)
    expect(manager.matchesMemberToken(created.value.roomCode, created.value.memberId, 'wrong-token')).toBe(false)
  })

  it('normalizes 6-digit numeric codes (including leading zeros and separators), keeps legacy v1 codes, and rejects malformed inputs', () => {
    expect(normalizeRoomCode('234567')).toBe('234567')
    expect(normalizeRoomCode('012345')).toBe('012345')
    expect(normalizeRoomCode(' 012-345 ')).toBe('012345')
    expect(normalizeRoomCode('234 567')).toBe('234567')
    expect(normalizeRoomCode('K7M3P9')).toBe('K7M3P9')
    expect(normalizeRoomCode('k7m-3p9')).toBe('K7M3P9')

    expect(normalizeRoomCode('12A456')).toBeNull()
    expect(normalizeRoomCode('0O1IL2')).toBeNull()
    expect(normalizeRoomCode('1234567')).toBeNull()
    expect(normalizeRoomCode('12345')).toBeNull()
    expect(normalizeRoomCode('房间码123456')).toBeNull()
    expect(normalizeRoomCode('123456!')).toBeNull()
    expect(normalizeRoomCode('12345!')).toBeNull()
    expect(normalizeRoomCode('１２３４５６')).toBeNull()
    expect(normalizeRoomCode(123456)).toBeNull()
    expect(normalizeRoomCode('   ---   ')).toBeNull()
  })

  it('requires mapping for calibrated anchors and enforces room_command auth, target bounds, dedup, and rate limits', () => {
    expect(parseAnchorPayload({ ...sampleAnchor(), mapping: undefined })).toBeNull()
    expect(parseAnchorPayload({ ...sampleAnchor(), calibrated: false, mapping: undefined })).not.toBeNull()

    let clock = 100_000
    const manager = new RoomManager({
      now: () => clock,
      commandRateWindowMs: 10_000,
      maxCommandsPerMemberPerWindow: 2,
      maxCommandsPerRoomPerWindow: 3,
    })
    const host = manager.createRoom('房主', 'k-host')
    if (!host.ok) throw new Error('expected room')
    const guest = manager.joinRoom(host.value.roomCode, '队员')
    if (!guest.ok) throw new Error('expected join')

    // advance-all remains host-only.
    const denyAdv = manager.validateRoomCommand(host.value.roomCode, guest.value.memberId, {
      type: 'room_command',
      commandId: 'c-adv',
      kind: 'advance-all',
      deltaSeconds: 3,
    })
    expect(denyAdv).toMatchObject({ ok: false, code: 'not-host' })

    // Uncalibrated guest cannot broadcast align-to-content.
    const denyUncal = manager.validateRoomCommand(host.value.roomCode, guest.value.memberId, {
      type: 'room_command',
      commandId: 'c-uncal',
      kind: 'align-to-content',
      targetContentTime: 120,
    })
    expect(denyUncal).toMatchObject({ ok: false, code: 'target-unavailable' })

    // Both publish fresh playing calibrated anchors: host at 130 (fwd 5 -> max 135), guest at 120 (fwd 1 -> max 121).
    manager.updateAnchor(host.value.roomCode, host.value.memberId, sampleAnchor({ mediaTime: 130, srvWallMs: clock, forwardMarginSec: 5 }))
    manager.updateAnchor(host.value.roomCode, guest.value.memberId, sampleAnchor({ mediaTime: 120, srvWallMs: clock, forwardMarginSec: 1 }))

    // Wildly out-of-range target from guest is rejected.
    const denyWild = manager.validateRoomCommand(host.value.roomCode, guest.value.memberId, {
      type: 'room_command',
      commandId: 'c-wild',
      kind: 'align-to-content',
      targetContentTime: 9_999,
    })
    expect(denyWild).toMatchObject({ ok: false, code: 'invalid-message' })

    // Valid target within room content envelope is accepted, duplicate commandId is suppressed.
    const ok1 = manager.validateRoomCommand(host.value.roomCode, guest.value.memberId, {
      type: 'room_command',
      commandId: 'c-1',
      kind: 'align-to-content',
      targetContentTime: 120.7,
    })
    expect(ok1).toEqual({ ok: true, value: { broadcast: true } })

    const dup = manager.validateRoomCommand(host.value.roomCode, guest.value.memberId, {
      type: 'room_command',
      commandId: 'c-1',
      kind: 'align-to-content',
      targetContentTime: 120.7,
    })
    expect(dup).toEqual({ ok: true, value: { broadcast: false } })

    // Third command from guest inside window hits per-member rate limit (max 2).
    const limited = manager.validateRoomCommand(host.value.roomCode, guest.value.memberId, {
      type: 'room_command',
      commandId: 'c-2',
      kind: 'align-to-content',
      targetContentTime: 120.7,
    })
    expect(limited).toMatchObject({ ok: false, code: 'rate-limited' })

    // Host still has 1 remaining room-wide slot (max 3), then 4th hits per-room rate limit.
    const hostOk = manager.validateRoomCommand(host.value.roomCode, host.value.memberId, {
      type: 'room_command',
      commandId: 'c-h1',
      kind: 'align-to-content',
      targetContentTime: 121,
    })
    expect(hostOk).toEqual({ ok: true, value: { broadcast: true } })
    const roomLimited = manager.validateRoomCommand(host.value.roomCode, host.value.memberId, {
      type: 'room_command',
      commandId: 'c-h2',
      kind: 'align-to-content',
      targetContentTime: 121,
    })
    expect(roomLimited).toMatchObject({ ok: false, code: 'rate-limited' })
  })
})
