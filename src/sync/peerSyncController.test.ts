import { afterEach, describe, expect, it } from 'vitest'
import { MediaEngine } from '../media/mediaEngine'
import { primeMediaElement } from '../test/setup'
import type { MediaDescriptor } from '../core/types'
import { Session } from '../app/session'
import type { SettingsStorage } from '../app/settings'
import type { FeatureEvent } from '../../electron/featureContracts'
import { RoomManager } from '../../sync-relay/roomManager'
import {
  SYNC_PROTOCOL_VERSION,
  type ClientToServerMessage,
  type ServerToClientMessage,
} from '../../sync-relay/protocol'
import { PeerSyncController, type PeerSyncApiTransport } from './peerSyncController'

function descriptor(label: string): MediaDescriptor {
  return {
    kind: 'progressive',
    url: 'https://example.test/stream.mp4',
    input: 'https://example.test/stream.mp4',
    label,
    loop: false,
    viaProxy: false,
  }
}

function memoryStorage(): SettingsStorage {
  const map = new Map<string, string>()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) }
}

/**
 * In-memory multi-client relay hub exercising the real `RoomManager` state machine
 * and exact wire protocol without opening OS sockets in jsdom.
 */
class InMemoryRelayHub {
  readonly manager: RoomManager
  private serverNow = 1_000_000
  private readonly clients = new Map<string, {
    roomCode: string | null
    memberId: string | null
    listeners: Set<(event: FeatureEvent) => void>
  }>()

  constructor() {
    this.manager = new RoomManager({ now: () => this.serverNow, disconnectGraceMs: 5_000 })
  }

  advance(ms: number): void {
    this.serverNow += ms
  }

  now(): number {
    return this.serverNow
  }

  createTransport(clientId: string): PeerSyncApiTransport {
    const record = { roomCode: null as string | null, memberId: null as string | null, listeners: new Set<(event: FeatureEvent) => void>() }
    this.clients.set(clientId, record)
    const emit = (message: ServerToClientMessage) => {
      for (const listener of record.listeners) {
        listener({ topic: 'peer-sync', data: { kind: 'message', message } })
      }
    }
    const broadcastRoom = (roomCode: string, message: ServerToClientMessage, excludeMemberId?: string) => {
      for (const other of this.clients.values()) {
        if (other.roomCode !== roomCode || !other.memberId) continue
        if (excludeMemberId && other.memberId === excludeMemberId) continue
        for (const listener of other.listeners) {
          listener({ topic: 'peer-sync', data: { kind: 'message', message } })
        }
      }
    }

    return {
      connect: async () => {
        const status = { state: 'connected' as const, endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: SYNC_PROTOCOL_VERSION, error: null }
        for (const listener of record.listeners) listener({ topic: 'peer-sync', data: { kind: 'status', status } })
        emit({ type: 'welcome', protocolVersion: SYNC_PROTOCOL_VERSION, serverNowMs: this.serverNow })
        return { ok: true, value: status }
      },
      disconnect: async () => {
        if (record.roomCode && record.memberId) {
          const { state } = this.manager.leaveRoom(record.roomCode, record.memberId)
          if (state) {
            broadcastRoom(state.roomCode, { type: 'room_state', ...state })
          }
          record.roomCode = null
          record.memberId = null
        }
        return { ok: true, value: { disconnected: true } }
      },
      subscribe: listener => {
        record.listeners.add(listener)
        return () => record.listeners.delete(listener)
      },
      send: async (msg: ClientToServerMessage) => {
        switch (msg.type) {
          case 'clock_ping':
            emit({ type: 'clock_pong', seq: msg.seq, serverNowMs: this.serverNow })
            break
          case 'create_room': {
            const res = this.manager.createRoom(msg.nickname, clientId)
            if (!res.ok) { emit({ type: 'error', code: res.code, message: res.message }); break }
            record.roomCode = res.value.roomCode
            record.memberId = res.value.memberId
            emit({
              type: 'room_joined',
              roomCode: res.value.roomCode,
              memberId: res.value.memberId,
              reconnectToken: res.value.reconnectToken,
              hostId: res.value.state.hostId,
              roomRevision: res.value.state.roomRevision,
              members: res.value.state.members,
            })
            break
          }
          case 'join_room': {
            const res = this.manager.joinRoom(msg.roomCode, msg.nickname, msg.reconnectToken)
            if (!res.ok) { emit({ type: 'error', code: res.code, message: res.message }); break }
            record.roomCode = res.value.roomCode
            record.memberId = res.value.memberId
            emit({
              type: 'room_joined',
              roomCode: res.value.roomCode,
              memberId: res.value.memberId,
              reconnectToken: res.value.reconnectToken,
              hostId: res.value.state.hostId,
              roomRevision: res.value.state.roomRevision,
              members: res.value.state.members,
            })
            broadcastRoom(res.value.roomCode, { type: 'room_state', ...res.value.state }, res.value.memberId)
            break
          }
          case 'leave_room':
            if (record.roomCode && record.memberId) {
              const { state } = this.manager.leaveRoom(record.roomCode, record.memberId)
              if (state) broadcastRoom(state.roomCode, { type: 'room_state', ...state })
              record.roomCode = null
              record.memberId = null
            }
            break
          case 'anchor_update':
            if (record.roomCode && record.memberId) {
              const updated = this.manager.updateAnchor(record.roomCode, record.memberId, msg.anchor)
              if (updated) {
                broadcastRoom(record.roomCode, {
                  type: 'anchor_patch',
                  roomCode: record.roomCode,
                  memberId: record.memberId,
                  roomRevision: updated.roomRevision,
                  anchor: msg.anchor,
                }, record.memberId)
              }
            }
            break
          case 'manual_mark':
            if (record.roomCode && record.memberId) {
              broadcastRoom(record.roomCode, {
                type: 'manual_mark',
                markId: msg.markId,
                fromMemberId: record.memberId,
                mediaTimelineEpoch: msg.mediaTimelineEpoch,
                mediaTime: msg.mediaTime,
                srvWallMs: msg.srvWallMs,
              })
            }
            break
          case 'room_command':
            if (record.roomCode && record.memberId && this.manager.isHost(record.roomCode, record.memberId)) {
              broadcastRoom(record.roomCode, {
                type: 'room_command',
                commandId: msg.commandId,
                fromMemberId: record.memberId,
                kind: msg.kind,
                ...(msg.targetContentTime !== undefined ? { targetContentTime: msg.targetContentTime } : {}),
                ...(msg.deltaSeconds !== undefined ? { deltaSeconds: msg.deltaSeconds } : {}),
                issuedAtMs: this.serverNow,
              })
            }
            break
          case 'set_host':
            if (record.roomCode && record.memberId) {
              const res = this.manager.setHost(record.roomCode, record.memberId, msg.memberId)
              if (res.ok) broadcastRoom(res.value.roomCode, { type: 'room_state', ...res.value })
            }
            break
          case 'request_fingerprint':
            emit({ type: 'fingerprint_response', requestId: msg.requestId, fromMemberId: msg.targetMemberId, ok: false, reason: 'short-window' })
            break
          default:
            break
        }
        return { ok: true, value: { sent: true } }
      },
    }
  }
}

const cleanup: Array<() => void> = []

afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

describe('PeerSyncController two-peer workflow', () => {
  it('calibrates via manual mark, aligns ahead peer without re-matching, and collectively advances to live', async () => {
    const hub = new InMemoryRelayHub()
    const engineA = new MediaEngine()
    const engineB = new MediaEngine()
    const sessionA = new Session({ engine: engineA, storage: memoryStorage(), now: () => hub.now() })
    const sessionB = new Session({ engine: engineB, storage: memoryStorage(), now: () => hub.now() })
    cleanup.push(() => sessionA.dispose(), () => sessionB.dispose())

    await sessionA.loadSource('official', descriptor('官方A'))
    await sessionB.loadSource('commentary', descriptor('主播B'))
    // Both have ample rewind & forward margins (duration 600s, currentTime 100s vs 200s).
    primeMediaElement(engineA.element('official'), { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 600 })
    primeMediaElement(engineB.element('commentary'), { duration: 600, currentTime: 200, seekableStart: 0, seekableEnd: 600 })
    await sessionA.setPlaying(true)
    await sessionB.setPlaying(true)

    let perfA = 500
    let perfB = 8_000
    const ctrlA = new PeerSyncController(sessionA, { transport: hub.createTransport('A'), perfNow: () => perfA })
    const ctrlB = new PeerSyncController(sessionB, { transport: hub.createTransport('B'), perfNow: () => perfB })
    cleanup.push(() => ctrlA.dispose(), () => ctrlB.dispose())

    expect(await ctrlA.createRoom('房主A')).toBe(true)
    const code = ctrlA.snapshot.roomCode!
    expect(code).toHaveLength(6)
    expect(ctrlA.snapshot.calibrated).toBe(true)

    expect(await ctrlB.joinRoom(code, '好友B')).toBe(true)
    expect(ctrlB.snapshot.inRoom).toBe(true)

    // Both tap manual mark when seeing the same frame (A at 100s, B at 200s).
    await ctrlA.sendManualMark()
    await ctrlB.sendManualMark()
    expect(ctrlB.snapshot.calibrated).toBe(true)

    // Now suppose B is 8s ahead of A (B jumped to 208s while A is at 100s).
    primeMediaElement(engineB.element('commentary'), { currentTime: 208 })
    await ctrlB.publishAnchorNow()
    await Promise.resolve()

    const bEvalBefore = ctrlB.snapshot.summary.members.find(m => m.isSelf)
    expect(bEvalBefore?.status).toBe('ahead')
    expect(bEvalBefore?.leadSeconds).toBeCloseTo(8, 1)

    // B clicks "立即对齐" -> B rewinds by 8s to 200s and stays calibrated (no re-match needed!).
    await ctrlB.alignToReference()
    expect(engineB.element('commentary').currentTime).toBeCloseTo(200, 1)
    expect(ctrlB.snapshot.calibrated).toBe(true)
    const bEvalAfter = ctrlB.snapshot.summary.members.find(m => m.isSelf)
    expect(bEvalAfter?.status).toBe('aligned')

    // Host clicks "全员追最新" -> both A and B advance together while staying aligned.
    expect(ctrlA.snapshot.summary.canAdvanceAll).toBe(true)
    const beforeA = engineA.element('official').currentTime
    const beforeB = engineB.element('commentary').currentTime
    // Restrict forward margin to 10s each so advance delta is bounded.
    primeMediaElement(engineA.element('official'), { duration: 110, currentTime: beforeA, seekableStart: 0, seekableEnd: 110 })
    primeMediaElement(engineB.element('commentary'), { duration: 210, currentTime: beforeB, seekableStart: 0, seekableEnd: 210 })
    await ctrlA.publishAnchorNow()
    await ctrlB.publishAnchorNow()
    await ctrlA.advanceAllToLatest()
    await new Promise(resolve => setTimeout(resolve, 20))

    const movedA = engineA.element('official').currentTime - beforeA
    const movedB = engineB.element('commentary').currentTime - beforeB
    expect(movedA).toBeGreaterThan(5)
    expect(Math.abs(movedA - movedB)).toBeLessThan(0.2)
  })

  it('auto-follows gently via PlaybackRateArbiter without clobbering local nudge, guards forward buffer, and pauses on manual seek', async () => {
    const hub = new InMemoryRelayHub()
    const engineA = new MediaEngine()
    const engineB = new MediaEngine()
    const sessionA = new Session({ engine: engineA, storage: memoryStorage(), now: () => hub.now() })
    const sessionB = new Session({ engine: engineB, storage: memoryStorage(), now: () => hub.now() })
    cleanup.push(() => sessionA.dispose(), () => sessionB.dispose())

    await sessionA.loadSource('official', descriptor('官方A'))
    await sessionB.loadSource('official', descriptor('官方B'))
    await sessionB.loadSource('commentary', descriptor('解说B'))
    primeMediaElement(engineA.element('official'), { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 600 })
    primeMediaElement(engineB.element('official'), { duration: 600, currentTime: 200, seekableStart: 0, seekableEnd: 600 })
    primeMediaElement(engineB.element('commentary'), { duration: 600, currentTime: 190, seekableStart: 0, seekableEnd: 600 })
    await sessionA.setPlaying(true)
    await sessionB.setPlaying(true)

    const ctrlA = new PeerSyncController(sessionA, { transport: hub.createTransport('A2'), perfNow: () => 1_000 })
    const ctrlB = new PeerSyncController(sessionB, { transport: hub.createTransport('B2'), perfNow: () => 2_000 })
    cleanup.push(() => ctrlA.dispose(), () => ctrlB.dispose())

    await ctrlA.createRoom('房主')
    await ctrlB.joinRoom(ctrlA.snapshot.roomCode!, '队友')
    await ctrlA.sendManualMark()
    await ctrlB.sendManualMark()

    // B is 1.5s ahead of A (official=201.5 vs A=100) -> enable auto-follow -> uniform 0.97x across both roles.
    primeMediaElement(engineB.element('official'), { duration: 600, currentTime: 201.5, seekableStart: 0, seekableEnd: 600 })
    await ctrlB.publishAnchorNow()
    ctrlB.setAutoFollowEnabled(true)
    expect(ctrlB.snapshot.activeFollowRate).toBeCloseTo(0.97, 3)
    expect(engineB.element('official').playbackRate).toBeCloseTo(0.97, 3)
    expect(engineB.element('commentary').playbackRate).toBeCloseTo(0.97, 3)

    // Local AutoSync nudges commentary to 1.03x and then releases to 1.0x: peer follow 0.97x must stay intact!
    sessionB.rateArbiter.setLocalNudge('commentary', 1.03)
    expect(engineB.element('commentary').playbackRate).toBeCloseTo(0.97 * 1.03, 3)
    sessionB.rateArbiter.setLocalNudge('commentary', 1)
    expect(engineB.element('commentary').playbackRate).toBeCloseTo(0.97, 3)

    // B falls 1.5s behind A WITH zero forward margin -> must NOT speed up into live edge.
    primeMediaElement(engineB.element('official'), { duration: 198.5, currentTime: 198.5, seekableStart: 0, seekableEnd: 198.5 })
    ctrlB.evaluateAutoFollow()
    expect(ctrlB.snapshot.activeFollowRate).toBe(1)
    expect(engineB.element('official').playbackRate).toBe(1)

    // B is 1.5s ahead again -> auto-follow resumes 0.97x, then manual seek pauses auto-follow & resets rate to 1.0x.
    primeMediaElement(engineB.element('official'), { duration: 600, currentTime: 201.5, seekableStart: 0, seekableEnd: 600 })
    ctrlB.evaluateAutoFollow()
    expect(ctrlB.snapshot.activeFollowRate).toBeCloseTo(0.97, 3)

    await sessionB.seekPlayback('official', -2)
    expect(ctrlB.snapshot.autoFollowPausedByUser).toBe(true)
    expect(ctrlB.snapshot.activeFollowRate).toBe(1)
    expect(engineB.element('official').playbackRate).toBe(1)
    expect(engineB.element('commentary').playbackRate).toBe(1)
  })
})
