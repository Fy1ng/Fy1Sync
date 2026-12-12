import { afterEach, describe, expect, it, vi } from 'vitest'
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
import * as peerFingerprintCodec from './peerFingerprintCodec'
import { fingerprint, WIDTH, HEIGHT } from './frameHashCore.mjs'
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
            if (record.roomCode && record.memberId) {
              const check = this.manager.validateRoomCommand(record.roomCode, record.memberId, msg)
              if (!check.ok) {
                emit({ type: 'error', code: check.code, message: check.message })
              } else if (check.value.broadcast) {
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
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.removeItem('fy1sync.peerSync.matchMethod.v1')
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

async function startFingerprintCalibration(audio = false) {
  const engine = new MediaEngine()
  const session = new Session({ engine, storage: memoryStorage() })
  cleanup.push(() => session.dispose())
  await session.loadSource('official', descriptor('本端'))
  primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120, seekableStart: 0, seekableEnd: 600 })
  await session.setPlaying(true)

  const listeners = new Set<(event: FeatureEvent) => void>()
  const sent: ClientToServerMessage[] = []
  const roomCode = '234567'
  const peerAnchor = {
    mediaTimelineEpoch: 'official:1:0', mediaTime: 100, srvWallMs: 1_000_000, rate: 1, playing: true,
    backMarginSec: 100, forwardMarginSec: 5, calibrated: true, referenceRole: 'official' as const,
    mapping: { originM: 0, originC: 0, slope: 1, mappingRevision: 1 },
    ...(audio ? { audioFingerprint: true as const } : {}),
  }
  const roomJoined = {
    type: 'room_joined' as const, roomCode, hostId: 'host', memberId: 'guest', reconnectToken: 'guest-token', roomRevision: 1,
    members: [
      { memberId: 'host', nickname: '房主', joinedAt: 1, connected: true, anchor: peerAnchor },
      { memberId: 'other', nickname: '队友', joinedAt: 2, connected: true, anchor: peerAnchor },
      { memberId: 'guest', nickname: '本端', joinedAt: 3, connected: true, anchor: null },
    ],
  }
  const emit = (message: ServerToClientMessage) => {
    for (const listener of listeners) listener({ topic: 'peer-sync', data: { kind: 'message', message } })
  }
  const emitConnection = (state: 'connected' | 'disconnected', audioSupport = false) => {
    const status = { state, protocolVersion: SYNC_PROTOCOL_VERSION, endpoint: 'ws://127.0.0.1:5082/v1/sync', error: null,
      ...(audioSupport ? { audioFingerprint: true as const } : {}) }
    for (const listener of listeners) listener({ topic: 'peer-sync', data: { kind: 'status', status } })
  }
  const transport: PeerSyncApiTransport = {
    connect: async () => ({
      ok: true,
      value: { state: 'connected', endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: SYNC_PROTOCOL_VERSION, error: null,
        ...(audio ? { audioFingerprint: true as const } : {}) },
    }),
    send: async msg => {
      sent.push(msg)
      if (msg.type === 'clock_ping') emit({ type: 'clock_pong', seq: msg.seq, serverNowMs: 1_000_000 })
      if (msg.type === 'join_room') emit(roomJoined)
      return { ok: true, value: { sent: true } }
    },
    disconnect: async () => ({ ok: true, value: { disconnected: true } }),
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const controller = new PeerSyncController(session, { transport, perfNow: () => 1_000 })
  cleanup.push(() => controller.dispose())
  if (audio) {
    vi.spyOn(session, 'peerAudioUnavailable').mockReturnValue(false)
    controller.setMatchMethod('audio')
  }
  await controller.joinRoom(roomCode, '本端')
  const request = sent.find(msg => msg.type === 'request_fingerprint')
  expect(request?.targetMemberId).toBe('host')
  if (!request) throw new Error('expected a fingerprint request')
  const response: Extract<ServerToClientMessage, { type: 'fingerprint_response' }> = {
    type: 'fingerprint_response', roomCode, requestId: request.requestId, fromMemberId: 'host', ok: true,
    mediaTimelineEpoch: peerAnchor.mediaTimelineEpoch, encoding: 'raw-64x36', payloadBase64: 'AA==', frameCount: 10,
  }
  const result = {
    match: { status: 'ok' as const, pairs: Array.from({ length: 10 }, (_, i) => ({ a: 110 + i, b: 90 + i, cost: 0 })) },
    localSpan: 9,
  }
  const expirePeerEpoch = () => emit({
    type: 'anchor_patch', roomCode, memberId: 'host', roomRevision: 2,
    anchor: { ...peerAnchor, mediaTimelineEpoch: 'official:2:0' },
  })
  return { session, engine, controller, sent, emit, emitConnection, response, result, expirePeerEpoch, roomJoined }
}

describe('PeerSyncController fingerprint calibration', () => {
  it('calibrates from spectral fingerprints, revokes pending audio exports on opt-out and rejects mixed methods', async () => {
    const { session, controller, sent, emit, response, result } = await startFingerprintCalibration(true)
    expect(sent.find(msg => msg.type === 'request_fingerprint')).toMatchObject({ method: 'audio' })
    expect(sent.findLast(msg => msg.type === 'anchor_update')?.anchor.audioFingerprint).toBe(true)
    const match = vi.spyOn(session, 'matchPeerAudioFingerprint').mockResolvedValue(result.match.pairs)
    const visual = vi.spyOn(session, 'matchPeerFingerprints')
    emit({ ...response, encoding: 'audio-spectral-v1', payloadBase64: 'YXVkaW8=' })
    await vi.waitFor(() => expect(controller.snapshot.calibrated).toBe(true))
    expect(match).toHaveBeenCalledWith('YXVkaW8=')
    expect(visual).not.toHaveBeenCalled()
    expect(controller.snapshot.statusText).toContain('共同声音')
    expect(sent.findLast(msg => msg.type === 'anchor_update')?.anchor.mapping).toMatchObject({ originM: 114.5, originC: 94.5 })

    const exporting = deferred<string | null>()
    const share = vi.spyOn(session, 'exportPeerAudioFingerprint').mockReturnValue(exporting.promise)
    const request = { type: 'fingerprint_request' as const, roomCode: '234567', requestId: 'sharing', fromMemberId: 'host',
      maxSeconds: 40, method: 'audio' as const }
    emit(request)
    expect(share).toHaveBeenCalledWith(40)
    controller.setMatchMethod('frame-hash')
    exporting.resolve('YXVkaW8=')
    await exporting.promise
    expect(sent.some(msg => msg.type === 'fingerprint_response' && msg.ok && msg.requestId === 'sharing')).toBe(false)
    emit({ ...request, requestId: 'after-opt-out' })
    expect(share).toHaveBeenCalledTimes(1)
    expect(sent.findLast(msg => msg.type === 'fingerprint_response')).toMatchObject({ ok: false, reason: 'method-unavailable' })
  })

  it('never sends audio through a legacy relay and can return to visual calibration', async () => {
    const { controller, sent, emit, roomJoined } = await startFingerprintCalibration()
    controller.setMatchMethod('audio')
    emit({ type: 'room_state', roomCode: roomJoined.roomCode, roomRevision: 2, hostId: 'host', members: roomJoined.members })
    expect(controller.snapshot.relaySupportsAudio).toBe(false)
    expect(sent.some(msg => msg.type === 'request_fingerprint' && msg.method === 'audio')).toBe(false)
    controller.setMatchMethod('frame-hash')
    expect(sent.filter(msg => msg.type === 'request_fingerprint')).toHaveLength(2)
  })

  it('encodes a concurrent audio window once for two members, then serves a different window', async () => {
    const { session, emit, sent } = await startFingerprintCalibration(true)
    const first = deferred<string | null>()
    const encode = vi.spyOn(session, 'exportPeerAudioFingerprint').mockReturnValueOnce(first.promise).mockResolvedValueOnce('Qg==')
    const request = { type: 'fingerprint_request' as const, method: 'audio' as const, maxSeconds: 60, fromMemberId: 'host', requestId: 'host-60' }
    emit(request)
    emit({ ...request, fromMemberId: 'other', requestId: 'other-30', maxSeconds: 30 })
    emit({ ...request, fromMemberId: 'other', requestId: 'other-60' })
    expect(encode.mock.calls).toEqual([[60]])
    first.resolve('QQ==')
    await vi.waitFor(() => expect(sent.filter(msg => msg.type === 'fingerprint_response')).toHaveLength(3))
    expect(encode.mock.calls).toEqual([[60], [30]])
    for (const [requestId, toMemberId, payloadBase64] of [['host-60', 'host', 'QQ=='], ['other-60', 'other', 'QQ=='], ['other-30', 'other', 'Qg==']]) {
      expect(sent).toContainEqual(expect.objectContaining({ type: 'fingerprint_response', ok: true, requestId, toMemberId, payloadBase64 }))
    }
  })

  it('drops only the response for the member who switched away from audio during a shared export', async () => {
    const { session, emit, sent, roomJoined } = await startFingerprintCalibration(true)
    const first = deferred<string | null>()
    vi.spyOn(session, 'exportPeerAudioFingerprint').mockReturnValue(first.promise)
    const request = { type: 'fingerprint_request' as const, method: 'audio' as const, maxSeconds: 60, fromMemberId: 'host', requestId: 'first' }
    emit(request)
    emit({ ...request, fromMemberId: 'other', requestId: 'second' })
    const anchor = { ...roomJoined.members[0]!.anchor!, audioFingerprint: undefined }
    emit({ type: 'anchor_patch', roomCode: roomJoined.roomCode, memberId: 'host', roomRevision: 2, anchor })
    first.resolve('QQ==')
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: 'fingerprint_response', ok: true, requestId: 'second' })))
    expect(sent.some(msg => msg.type === 'fingerprint_response' && msg.requestId === 'first')).toBe(false)
  })

  it('drops an in-flight audio response after reconnecting to a relay without audio support', async () => {
    const { session, emit, emitConnection, sent, roomJoined } = await startFingerprintCalibration(true)
    const first = deferred<string | null>()
    vi.spyOn(session, 'exportPeerAudioFingerprint').mockReturnValue(first.promise)
    emit({ type: 'fingerprint_request', method: 'audio', maxSeconds: 60, fromMemberId: 'host', requestId: 'old-connection' })
    emitConnection('disconnected')
    emitConnection('connected')
    emit(roomJoined)
    first.resolve('QQ==')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sent.some(msg => msg.type === 'fingerprint_response' && msg.requestId === 'old-connection')).toBe(false)
  })

  it('identifies an unsupported reference track without requesting or exporting a fingerprint', async () => {
    const { session, controller, emit, sent, response, roomJoined } = await startFingerprintCalibration(true)
    emit({ type: 'room_state', roomCode: roomJoined.roomCode, roomRevision: 2, hostId: 'host',
      members: roomJoined.members.filter(m => m.memberId !== 'other') })
    emit({ ...response, ok: false, reason: 'unsupported-audio' })
    expect(controller.snapshot.statusText).toContain('队友的参考流没有')
    vi.mocked(session.peerAudioUnavailable).mockReturnValue(true)
    const share = vi.spyOn(session, 'exportPeerAudioFingerprint')
    emit({ type: 'fingerprint_request', method: 'audio', fromMemberId: 'host', maxSeconds: 60, requestId: 'unsupported' })
    expect(share).not.toHaveBeenCalled()
    expect(sent.findLast(msg => msg.type === 'fingerprint_response')).toMatchObject({ ok: false, reason: 'unsupported-audio' })
    emit({ type: 'room_state', roomCode: roomJoined.roomCode, roomRevision: 3, hostId: 'host', members: roomJoined.members })
    expect(sent.filter(msg => msg.type === 'request_fingerprint')).toHaveLength(1)
  })

  it('can calibrate against another member when the host has no supported audio track', async () => {
    const { session, controller, emit, sent, response, result } = await startFingerprintCalibration(true)
    emit({ ...response, ok: false, reason: 'unsupported-audio' })
    const alternative = sent.findLast(msg => msg.type === 'request_fingerprint')!
    expect(alternative).toMatchObject({ targetMemberId: 'other', method: 'audio' })
    vi.spyOn(session, 'matchPeerAudioFingerprint').mockResolvedValue(result.match.pairs)
    emit({ ...response, fromMemberId: 'other', requestId: alternative.requestId, encoding: 'audio-spectral-v1' })
    await vi.waitFor(() => expect(controller.snapshot.calibrated).toBe(true))
  })

  it('keeps the room root without sending audio recheck requests against other calibrated members', async () => {
    const { controller, emit, sent, roomJoined } = await startFingerprintCalibration(true)
    emit({ type: 'error', code: 'room-not-found', message: 'expired' })
    const self = roomJoined.members.find(m => m.memberId === 'guest')!
    emit({ ...roomJoined, hostId: 'guest', members: [self] })
    expect(controller.snapshot).toMatchObject({ calibrated: true, isHost: true })
    const beforeRequests = sent.filter(msg => msg.type === 'request_fingerprint').length
    emit({ type: 'room_state', roomCode: roomJoined.roomCode, roomRevision: 2, hostId: 'guest', members: roomJoined.members })
    const initialAnchor = sent.findLast(msg => msg.type === 'anchor_update')!.anchor.mapping
    expect(initialAnchor).toEqual({ originM: 0, originC: 0, slope: 1, mappingRevision: 1 })
    expect(sent.filter(msg => msg.type === 'request_fingerprint')).toHaveLength(beforeRequests)
    await controller.publishAnchorNow()
    expect(sent.findLast(msg => msg.type === 'anchor_update')!.anchor.mapping).toEqual(initialAnchor)
  })

  it('ignores a response from another member, room or source and accepts the matching response', async () => {
    const { session, controller, emit, response, result } = await startFingerprintCalibration()
    const decode = vi.spyOn(peerFingerprintCodec, 'decodePeerWindow').mockResolvedValueOnce([])
    const match = vi.spyOn(session, 'matchPeerFingerprints').mockResolvedValueOnce(result)

    emit({ ...response, fromMemberId: 'other' })
    emit({ ...response, roomCode: '345678' })
    emit({ ...response, mediaTimelineEpoch: 'official:2:0' })
    expect(decode).not.toHaveBeenCalled()
    expect(controller.snapshot.matching).toBe(true)

    emit(response)
    await vi.waitFor(() => expect(controller.snapshot.matching).toBe(false))
    expect(match).toHaveBeenCalledOnce()
    expect(controller.snapshot.calibrated).toBe(true)
  })

  it.each(['peer source change', 'local source change', 'leaving the room', 'switching rooms'])(
    'discards a result after %s during fingerprint decoding', async change => {
      const { session, engine, controller, emit, response, result, expirePeerEpoch, roomJoined, sent } = await startFingerprintCalibration()
      const decoding = deferred<Awaited<ReturnType<typeof peerFingerprintCodec.decodePeerWindow>>>()
      const decode = vi.spyOn(peerFingerprintCodec, 'decodePeerWindow').mockReturnValueOnce(decoding.promise)
      const match = vi.spyOn(session, 'matchPeerFingerprints').mockResolvedValueOnce(result)

      emit(response)
      expect(decode).toHaveBeenCalledOnce()
      expect(controller.snapshot.matching).toBe(true)
      if (change === 'peer source change') {
        expirePeerEpoch()
      } else if (change === 'local source change') {
        const oldEpoch = session.peerPlaybackReading()?.mediaTimelineEpoch
        await session.loadSource('official', descriptor('切换后的本端画面'))
        primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120, seekableStart: 0, seekableEnd: 600 })
        await session.setPlaying(true)
        expect(session.peerPlaybackReading()?.mediaTimelineEpoch).not.toBe(oldEpoch)
      } else if (change === 'leaving the room') {
        await controller.leaveRoom()
      } else {
        emit({ ...roomJoined, roomCode: '345678', members: [{ ...roomJoined.members[2]! }] })
        expect(controller.snapshot.roomCode).toBe('345678')
      }
      decoding.resolve([])
      await decoding.promise
      expect(match).not.toHaveBeenCalled()
      expect(controller.snapshot.matching).toBe(false)
      expect(controller.snapshot.calibrated).toBe(false)
      expect(sent.some(msg => msg.type === 'anchor_update' && msg.anchor.calibrated)).toBe(false)
    },
  )

  it('discards a match when the peer changes source after decoding', async () => {
    const { session, controller, emit, response, result, expirePeerEpoch, sent } = await startFingerprintCalibration()
    const matching = deferred<Awaited<ReturnType<Session['matchPeerFingerprints']>>>()
    vi.spyOn(peerFingerprintCodec, 'decodePeerWindow').mockResolvedValueOnce([])
    const match = vi.spyOn(session, 'matchPeerFingerprints').mockReturnValueOnce(matching.promise)

    emit(response)
    await vi.waitFor(() => expect(match).toHaveBeenCalledOnce())
    expirePeerEpoch()
    matching.resolve(result)
    await matching.promise
    expect(controller.snapshot.matching).toBe(false)
    expect(controller.snapshot.calibrated).toBe(false)
    expect(sent.some(msg => msg.type === 'anchor_update' && msg.anchor.calibrated)).toBe(false)
  })

  it.each(['continuous', 'jump'])('rechecks a %s discontinuity without confusing it with a source replacement', async transition => {
    const { session, engine, controller, emit, response, result, sent } = await startFingerprintCalibration()
    vi.spyOn(peerFingerprintCodec, 'decodePeerWindow').mockResolvedValue([])
    vi.spyOn(session, 'matchPeerFingerprints').mockResolvedValue(result)
    emit(response)
    await vi.waitFor(() => expect(controller.snapshot.matching).toBe(false))
    expect(controller.snapshot.calibrated).toBe(true)
    const previousAnchor = sent.findLast(msg => msg.type === 'anchor_update')?.anchor
    const initialEpoch = session.peerPlaybackReading()?.mediaTimelineEpoch
    const readRevisions = engine.playbackRevisions.bind(engine)
    vi.spyOn(engine, 'playbackRevisions').mockImplementation(role => ({ ...readRevisions(role), discontinuities: 1 }))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: transition === 'continuous' ? 120.2 : 40 })
    session.flush()
    const anchor = sent.findLast(msg => msg.type === 'anchor_update')?.anchor
    expect(anchor?.mediaTimelineEpoch).not.toBe(initialEpoch)
    expect(controller.snapshot.calibrated).toBe(transition === 'continuous')
    if (transition === 'continuous') {
      expect(anchor?.mapping).toEqual(previousAnchor?.mapping)
      expect(controller.snapshot.summary.members.find(member => member.isSelf)?.status).toBe('aligned')
    }
    const recheck = sent.findLast(msg => msg.type === 'request_fingerprint')
    expect(recheck?.requestId).not.toBe(response.requestId)
    expect(controller.snapshot.matching).toBe(true)
    emit({ ...response, requestId: recheck!.requestId, ok: false, reason: 'short-window' })
    expect(controller.snapshot.matching).toBe(false)
    if (transition === 'continuous') {
      expect(controller.snapshot.calibrated).toBe(true)
    } else {
      expect(controller.snapshot.calibrated).toBe(false)
      expect(controller.snapshot.statusText).toContain('正在自动重试标定')
    }
  })

  it('hard-invalidates an established mapping and drops a pending response after changing the local source', async () => {
    const { session, engine, controller, emit, response, result, sent } = await startFingerprintCalibration()
    const decode = vi.spyOn(peerFingerprintCodec, 'decodePeerWindow').mockResolvedValueOnce([])
    const match = vi.spyOn(session, 'matchPeerFingerprints').mockResolvedValueOnce(result)
    emit(response)
    await vi.waitFor(() => expect(controller.snapshot.matching).toBe(false))
    expect(controller.snapshot.calibrated).toBe(true)
    const readRevisions = engine.playbackRevisions.bind(engine)
    vi.spyOn(engine, 'playbackRevisions').mockImplementation(role => ({ ...readRevisions(role), discontinuities: 1 }))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120.2 })
    session.flush()
    const recheck = sent.findLast(msg => msg.type === 'request_fingerprint')!
    const decoding = deferred<Awaited<ReturnType<typeof peerFingerprintCodec.decodePeerWindow>>>()
    decode.mockReturnValueOnce(decoding.promise)
    emit({ ...response, requestId: recheck.requestId })
    expect(decode).toHaveBeenCalledTimes(2)

    await session.loadSource('official', descriptor('换源'))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120 })
    await session.setPlaying(true)
    session.flush()
    decoding.resolve([])
    await decoding.promise
    expect(controller.snapshot.calibrated).toBe(false)
    expect(match).toHaveBeenCalledOnce()
    expect(sent.findLast(msg => msg.type === 'anchor_update')?.anchor.calibrated).toBe(false)
  })

  it.each(['enough frames', 'timeout', 'leave'])('waits for a short outgoing fingerprint window until %s', async outcome => {
    vi.useFakeTimers()
    const { session, controller, emit, response, sent } = await startFingerprintCalibration()
    const fp = fingerprint(new Uint8Array(WIDTH * HEIGHT))
    const readyFrames = Array.from({ length: 8 }, (_, i) => ({ pts: 110 + i / 5, fp }))
    const exportFrames = vi.spyOn(session, 'exportPeerFingerprints').mockResolvedValue([])
    vi.spyOn(peerFingerprintCodec, 'encodePeerWindow').mockResolvedValue({
      encoding: 'q8-64x36-deflate', payloadBase64: 'AA==', frameCount: 8, rawBytes: 1, wireBytes: 1,
    })
    vi.spyOn(session, 'isPeerFingerprintCaptureActive').mockReturnValue(true)
    emit({ type: 'fingerprint_request', roomCode: response.roomCode, requestId: 'from-host', fromMemberId: 'host', maxSeconds: 60 })
    await vi.advanceTimersByTimeAsync(0)
    expect(exportFrames).toHaveBeenCalledOnce()
    expect(sent.some(msg => msg.type === 'fingerprint_response')).toBe(false)
    if (outcome === 'enough frames') {
      exportFrames.mockResolvedValue(readyFrames)
      await vi.advanceTimersByTimeAsync(250)
      expect(sent.find(msg => msg.type === 'fingerprint_response')).toMatchObject({ requestId: 'from-host', ok: true, frameCount: 8 })
    } else if (outcome === 'leave') {
      await controller.leaveRoom()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(exportFrames).toHaveBeenCalledOnce()
      expect(sent.some(msg => msg.type === 'fingerprint_response')).toBe(false)
    } else {
      await vi.advanceTimersByTimeAsync(1_999)
      expect(sent.some(msg => msg.type === 'fingerprint_response')).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(sent.find(msg => msg.type === 'fingerprint_response')).toMatchObject({ requestId: 'from-host', ok: false, reason: 'short-window' })
    }
  })

  it('exits an active expired room and preserves the notice after a late anchor is rejected', async () => {
    const { controller, emit, sent } = await startFingerprintCalibration()
    expect(controller.snapshot.inRoom).toBe(true)
    expect(controller.snapshot.matching).toBe(true)
    emit({ type: 'error', code: 'room-not-found', message: '房间已过期，已退出当前房间' })
    emit({ type: 'error', code: 'not-in-room', message: '当前未加入房间' })
    const sentBefore = sent.length
    await controller.publishAnchorNow()
    expect(sent).toHaveLength(sentBefore)
    expect(controller.snapshot).toMatchObject({
      connectionState: 'connected', inRoom: false, roomCode: null, memberId: null, hostId: null,
      calibrated: false, matching: false, error: '房间不存在或已过期，已退出当前房间，请重新创建或加入',
    })
  })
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
    expect(code).toMatch(/^[2-9]{6}$/)
    expect(ctrlA.snapshot.calibrated).toBe(true)

    expect(await ctrlB.joinRoom('12A456', '好友B')).toBe(false)
    expect(ctrlB.snapshot.error).toBe('请输入 6 位数字房间码')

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

  it('guards anchors until NTP calibration completes, deduplicates calibration bursts, and requests a 60s fingerprint window', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    cleanup.push(() => session.dispose())
    await session.loadSource('official', descriptor('官方'))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120, seekableStart: 0, seekableEnd: 600 })
    await session.setPlaying(true)

    const listeners = new Set<(event: FeatureEvent) => void>()
    const sent: ClientToServerMessage[] = []
    let disconnectCount = 0
    const emit = (data: FeatureEvent['data']) => {
      for (const l of listeners) l({ topic: 'peer-sync', data })
    }

    const transport: PeerSyncApiTransport = {
      connect: async () => {
        const status = { state: 'connected' as const, endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null }
        emit({ kind: 'status', status })
        emit({ kind: 'message', message: { type: 'welcome', protocolVersion: 1, serverNowMs: 9_000_000 } })
        return { ok: true, value: status }
      },
      send: async msg => {
        sent.push(msg)
        if (msg.type === 'create_room') {
          emit({
            kind: 'message',
            message: {
              type: 'room_joined',
              roomCode: '234567',
              memberId: 'm-host',
              reconnectToken: 'tok-host',
              hostId: 'm-host',
              roomRevision: 1,
              members: [{ memberId: 'm-host', nickname: '房主', joinedAt: 1, connected: true, anchor: null }],
            },
          })
        }
        return { ok: true, value: { sent: true } }
      },
      disconnect: async () => {
        disconnectCount++
        return { ok: true, value: { disconnected: true } }
      },
      subscribe: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const ctrl = new PeerSyncController(session, { transport, perfNow: () => Date.now() })
    cleanup.push(() => ctrl.dispose())

    vi.useFakeTimers()
    try {
      await ctrl.createRoom('房主')
      // Only ONE calibration ping burst should be started on connect (not doubled by welcome + ensureConnected).
      const initialPings = sent.filter(m => m.type === 'clock_ping')
      expect(initialPings).toHaveLength(1)

      // Before clock_pong arrives, no skewed Date.now() anchor_update may be published.
      expect(sent.some(m => m.type === 'anchor_update')).toBe(false)

      // Deliver the first clock_pong -> calibrated NTP server clock flushes pending anchor_update immediately!
      const pingSeq = (initialPings[0] as Extract<ClientToServerMessage, { type: 'clock_ping' }>).seq
      emit({ kind: 'message', message: { type: 'clock_pong', seq: pingSeq, serverNowMs: 9_000_050 } })
      await Promise.resolve()

      const anchors = sent.filter((m): m is Extract<ClientToServerMessage, { type: 'anchor_update' }> => m.type === 'anchor_update')
      expect(anchors.length).toBeGreaterThanOrEqual(1)
      expect(Math.abs(anchors[0]!.anchor.srvWallMs - 9_000_050)).toBeLessThan(20)

      // Add a calibrated peer and let periodic drift recheck fire -> requests a 60s window automatically.
      emit({
        kind: 'message',
        message: {
          type: 'room_state',
          roomCode: '234567',
          hostId: 'm-host',
          roomRevision: 2,
          members: [
            { memberId: 'm-host', nickname: '房主', joinedAt: 1, connected: true, anchor: anchors[0]!.anchor },
            {
              memberId: 'm-peer',
              nickname: '队友',
              joinedAt: 2,
              connected: true,
              anchor: { ...anchors[0]!.anchor, mediaTime: 100 },
            },
          ],
        },
      })
      await vi.advanceTimersByTimeAsync(180_000)
      const fpReq = sent.find((m): m is Extract<ClientToServerMessage, { type: 'request_fingerprint' }> => m.type === 'request_fingerprint')
      expect(fpReq?.maxSeconds).toBe(60)
    } finally {
      vi.useRealTimers()
    }

    // Disposing an active connected controller notifies the main process to close the WebSocket.
    ctrl.dispose()
    expect(disconnectCount).toBe(1)
  })

  it('protects host authoritative mapping from non-host manual_mark, avoids originC mutation on edge failure, and clears dead room on room-not-found', async () => {
    const hub = new InMemoryRelayHub()
    const engineHost = new MediaEngine()
    const engineGuest = new MediaEngine()
    const sessionHost = new Session({ engine: engineHost, storage: memoryStorage(), now: () => hub.now() })
    const sessionGuest = new Session({ engine: engineGuest, storage: memoryStorage(), now: () => hub.now() })
    cleanup.push(() => sessionHost.dispose(), () => sessionGuest.dispose())

    await sessionHost.loadSource('official', descriptor('官方Host'))
    await sessionGuest.loadSource('official', descriptor('官方Guest'))
    primeMediaElement(engineHost.element('official'), { duration: 600, currentTime: 0, seekableStart: 0, seekableEnd: 600 })
    primeMediaElement(engineGuest.element('official'), { duration: 600, currentTime: 250, seekableStart: 0, seekableEnd: 600 })
    await sessionHost.setPlaying(true)
    await sessionGuest.setPlaying(true)

    const ctrlHost = new PeerSyncController(sessionHost, { transport: hub.createTransport('H'), perfNow: () => 5_000 })
    const ctrlGuest = new PeerSyncController(sessionGuest, { transport: hub.createTransport('G'), perfNow: () => 5_000 })
    cleanup.push(() => ctrlHost.dispose(), () => ctrlGuest.dispose())

    await ctrlHost.createRoom('房主')
    const code = ctrlHost.snapshot.roomCode!
    await ctrlGuest.joinRoom(code, '访客')

    // Record host's root mapping before any nudge or manual_mark.
    const hostAnchorBefore = ctrlHost.snapshot.summary.members.find(m => m.isSelf)
    expect(hostAnchorBefore?.contentTime).toBeCloseTo(0, 1)

    // Nudge backward at mediaTime=0 (buffer start edge) -> must NOT corrupt originC!
    await ctrlHost.nudgeRelative(-0.5)
    expect(ctrlHost.snapshot.statusText).toContain('起点')
    const hostAnchorAfterNudge = ctrlHost.snapshot.summary.members.find(m => m.isSelf)
    expect(hostAnchorAfterNudge?.contentTime).toBeCloseTo(0, 1)

    // Calibrate guest first, then guest sends a bogus manual_mark while host also taps manual_mark:
    // Host's authoritative root mapping MUST remain untouched!
    primeMediaElement(engineHost.element('official'), { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 600 })
    await ctrlHost.publishAnchorNow()
    await ctrlHost.sendManualMark()
    await ctrlGuest.sendManualMark()
    expect(ctrlGuest.snapshot.calibrated).toBe(true)

    // Now guest moves to a wildly different time and taps manual_mark, then host taps manual_mark.
    primeMediaElement(engineGuest.element('official'), { duration: 600, currentTime: 400, seekableStart: 0, seekableEnd: 600 })
    await ctrlGuest.sendManualMark()
    await ctrlHost.sendManualMark()
    // Host contentTime at mediaTime=100 must STILL be 100 (root mapping untouched, NOT overwritten to 250!).
    expect(ctrlHost.snapshot.summary.members.find(m => m.isSelf)?.contentTime).toBeCloseTo(100, 1)

    // Simulate relay restart wiping the room and returning room-not-found on reconnect:
    const listeners = new Set<(event: FeatureEvent) => void>()
    const deadTransport: PeerSyncApiTransport = {
      connect: async () => {
        const status = { state: 'connected' as const, endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null }
        for (const l of listeners) l({ topic: 'peer-sync', data: { kind: 'status', status } })
        for (const l of listeners) l({ topic: 'peer-sync', data: { kind: 'message', message: { type: 'welcome', protocolVersion: 1, serverNowMs: 100_000 } } })
        return { ok: true, value: status }
      },
      send: async msg => {
        if (msg.type === 'clock_ping') {
          for (const l of listeners) l({ topic: 'peer-sync', data: { kind: 'message', message: { type: 'clock_pong', seq: msg.seq, serverNowMs: 100_000 } } })
        } else if (msg.type === 'create_room') {
          for (const l of listeners) {
            l({
              topic: 'peer-sync',
              data: {
                kind: 'message',
                message: {
                  type: 'room_joined',
                  roomCode: '777888',
                  memberId: 'm1',
                  reconnectToken: 'tok1',
                  hostId: 'm1',
                  roomRevision: 1,
                  members: [{ memberId: 'm1', nickname: '房主', joinedAt: 1, connected: true, anchor: null }],
                },
              },
            })
          }
        }
        return { ok: true, value: { sent: true } }
      },
      disconnect: async () => ({ ok: true, value: { disconnected: true } }),
      subscribe: l => { listeners.add(l); return () => listeners.delete(l) },
    }
    const ctrlZombie = new PeerSyncController(sessionHost, { transport: deadTransport, perfNow: () => 5_000 })
    cleanup.push(() => ctrlZombie.dispose())
    await ctrlZombie.createRoom('房主')
    expect(ctrlZombie.snapshot.inRoom).toBe(true)

    // Server replies room-not-found after restart -> local dead room state is wiped cleanly.
    for (const l of listeners) {
      l({
        topic: 'peer-sync',
        data: { kind: 'message', message: { type: 'error', code: 'room-not-found', message: '房间不存在或已过期' } },
      })
    }
    expect(ctrlZombie.snapshot.inRoom).toBe(false)
    expect(ctrlZombie.snapshot.roomCode).toBeNull()
    expect(ctrlZombie.snapshot.error).toContain('房间不存在')
  })

  it('auto-reconnects with reconnectToken after unexpected drop and advances lagged peer safely without cannot-advance', async () => {
    const hub = new InMemoryRelayHub()
    const engineA = new MediaEngine()
    const engineB = new MediaEngine()
    const sessionA = new Session({ engine: engineA, storage: memoryStorage(), now: () => hub.now() })
    const sessionB = new Session({ engine: engineB, storage: memoryStorage(), now: () => hub.now() })
    cleanup.push(() => sessionA.dispose(), () => sessionB.dispose())

    await sessionA.loadSource('official', descriptor('Host'))
    await sessionB.loadSource('official', descriptor('Slow'))
    // Host at 130 (max 140, fwd 10s); Slow peer at 225 mapped to C=125 (5s behind, max 237 -> C_max 137, fwd 12s).
    primeMediaElement(engineA.element('official'), { duration: 140, currentTime: 130, seekableStart: 0, seekableEnd: 140 })
    primeMediaElement(engineB.element('official'), { duration: 237, currentTime: 225, seekableStart: 0, seekableEnd: 237 })
    await sessionA.setPlaying(true)
    await sessionB.setPlaying(true)

    const ctrlA = new PeerSyncController(sessionA, { transport: hub.createTransport('ADV-A'), perfNow: () => 1_000 })
    const ctrlB = new PeerSyncController(sessionB, { transport: hub.createTransport('ADV-B'), perfNow: () => 1_000 })
    cleanup.push(() => ctrlA.dispose(), () => ctrlB.dispose())

    await ctrlA.createRoom('房主')
    await ctrlB.joinRoom(ctrlA.snapshot.roomCode!, '慢端')
    // Align calibration marks at A=130 <-> B=230, then move B back to 225 (5s behind A).
    primeMediaElement(engineB.element('official'), { duration: 237, currentTime: 230, seekableStart: 0, seekableEnd: 237 })
    await ctrlA.sendManualMark()
    await ctrlB.sendManualMark()
    primeMediaElement(engineB.element('official'), { duration: 237, currentTime: 225, seekableStart: 0, seekableEnd: 237 })
    await ctrlA.publishAnchorNow()
    await ctrlB.publishAnchorNow()

    expect(ctrlA.snapshot.summary.commonForwardMarginSec).toBeCloseTo(7, 1)
    expect(ctrlA.snapshot.summary.canAdvanceAll).toBe(true)
    await ctrlA.advanceAllToLatest()
    await new Promise(resolve => setTimeout(resolve, 20))

    // Both A and B must land aligned around C=136.7 (A=136.7, B=236.7) without B hitting cannot-advance!
    expect(engineA.element('official').currentTime).toBeCloseTo(136.7, 0)
    expect(engineB.element('official').currentTime).toBeCloseTo(236.7, 0)
    expect(ctrlB.snapshot.statusText).not.toContain('对齐最慢成员')

    // Verify unexpected disconnect triggers automatic reconnect using saved reconnectToken.
    vi.useFakeTimers()
    try {
      const listeners = new Set<(event: FeatureEvent) => void>()
      const sent: ClientToServerMessage[] = []
      const emit = (data: FeatureEvent['data']) => {
        for (const l of listeners) l({ topic: 'peer-sync', data })
      }
      const reconnTransport: PeerSyncApiTransport = {
        connect: async () => {
          const status = { state: 'connected' as const, endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null }
          emit({ kind: 'status', status })
          emit({ kind: 'message', message: { type: 'welcome', protocolVersion: 1, serverNowMs: 200_000 } })
          return { ok: true, value: status }
        },
        send: async msg => {
          sent.push(msg)
          if (msg.type === 'clock_ping') {
            emit({ kind: 'message', message: { type: 'clock_pong', seq: msg.seq, serverNowMs: 200_000 } })
          } else if (msg.type === 'create_room') {
            emit({
              kind: 'message',
              message: {
                type: 'room_joined',
                roomCode: '345678',
                memberId: 'm-rec',
                reconnectToken: 'tok-rec',
                hostId: 'm-rec',
                roomRevision: 1,
                members: [{ memberId: 'm-rec', nickname: '房主', joinedAt: 1, connected: true, anchor: null }],
              },
            })
          }
          return { ok: true, value: { sent: true } }
        },
        disconnect: async () => ({ ok: true, value: { disconnected: true } }),
        subscribe: l => { listeners.add(l); return () => listeners.delete(l) },
      }

      const ctrlR = new PeerSyncController(sessionA, { transport: reconnTransport, perfNow: () => 2_000 })
      cleanup.push(() => ctrlR.dispose())
      await ctrlR.createRoom('房主')
      expect(ctrlR.snapshot.inRoom).toBe(true)

      // Simulate unexpected remote close (e.g. relay 1012 restart).
      emit({
        kind: 'status',
        status: { state: 'error', endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: 'service restart' },
      })
      await vi.advanceTimersByTimeAsync(3_100)

      expect(sent).toContainEqual({
        type: 'join_room',
        roomCode: '345678',
        nickname: '房主',
        reconnectToken: 'tok-rec',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('smart alignToReference auto-aligns whole room when non-host is behind live edge or host clicks, uses live margins, and skips paused host', async () => {
    const hub = new InMemoryRelayHub()
    const engineHost = new MediaEngine()
    const engineA = new MediaEngine()
    const engineB = new MediaEngine()
    const sessionHost = new Session({ engine: engineHost, storage: memoryStorage(), now: () => hub.now() })
    const sessionA = new Session({ engine: engineA, storage: memoryStorage(), now: () => hub.now() })
    const sessionB = new Session({ engine: engineB, storage: memoryStorage(), now: () => hub.now() })
    cleanup.push(() => sessionHost.dispose(), () => sessionA.dispose(), () => sessionB.dispose())

    await sessionHost.loadSource('official', descriptor('Host'))
    await sessionA.loadSource('official', descriptor('GuestA'))
    await sessionB.loadSource('official', descriptor('GuestB'))
    primeMediaElement(engineHost.element('official'), { duration: 140, currentTime: 130, seekableStart: 0, seekableEnd: 140 })
    primeMediaElement(engineA.element('official'), { duration: 120, currentTime: 120, seekableStart: 0, seekableEnd: 120 })
    primeMediaElement(engineB.element('official'), { duration: 135, currentTime: 126, seekableStart: 0, seekableEnd: 135 })
    await sessionHost.setPlaying(true)
    await sessionA.setPlaying(true)
    await sessionB.setPlaying(true)

    const ctrlHost = new PeerSyncController(sessionHost, { transport: hub.createTransport('SH'), perfNow: () => 1_000 })
    const ctrlA = new PeerSyncController(sessionA, { transport: hub.createTransport('SA'), perfNow: () => 1_000 })
    const ctrlB = new PeerSyncController(sessionB, { transport: hub.createTransport('SB'), perfNow: () => 1_000 })
    cleanup.push(() => ctrlHost.dispose(), () => ctrlA.dispose(), () => ctrlB.dispose())

    await ctrlHost.createRoom('房主')
    const code = ctrlHost.snapshot.roomCode!
    await ctrlA.joinRoom(code, '慢端A')
    await ctrlB.joinRoom(code, '中端B')

    // Calibrate A and B on identical timeline (100 <-> 100).
    primeMediaElement(engineHost.element('official'), { duration: 140, currentTime: 100, seekableStart: 0, seekableEnd: 140 })
    primeMediaElement(engineA.element('official'), { duration: 120, currentTime: 100, seekableStart: 0, seekableEnd: 120 })
    primeMediaElement(engineB.element('official'), { duration: 135, currentTime: 100, seekableStart: 0, seekableEnd: 135 })
    await ctrlHost.sendManualMark()
    await ctrlA.sendManualMark()
    await ctrlHost.sendManualMark()
    await ctrlB.sendManualMark()

    // Scenario 1: Host at 130 (fwd 10), A at 120 (live edge, fwd 0), B at 126 (fwd 9).
    // Even if A's cached anchor previously had fwd=5, live reading has fwd=0 -> A must NOT compute unreachable target.
    primeMediaElement(engineHost.element('official'), { duration: 140, currentTime: 130, seekableStart: 0, seekableEnd: 140 })
    primeMediaElement(engineA.element('official'), { duration: 125, currentTime: 120, seekableStart: 0, seekableEnd: 125 })
    primeMediaElement(engineB.element('official'), { duration: 135, currentTime: 126, seekableStart: 0, seekableEnd: 135 })
    await ctrlHost.publishAnchorNow()
    await ctrlA.publishAnchorNow()
    await ctrlB.publishAnchorNow()
    // Shrink A's live forward margin to 0.1s right before clicking align (without publishing first!).
    primeMediaElement(engineA.element('official'), { duration: 120.1, currentTime: 120, seekableStart: 0, seekableEnd: 120.1 })

    await ctrlA.alignToReference()
    await new Promise(resolve => setTimeout(resolve, 20))
    // All three land at 120! A stays at 120 without hitting cannot-advance, Host & B rewind to 120.
    expect(engineA.element('official').currentTime).toBeCloseTo(120, 1)
    expect(engineHost.element('official').currentTime).toBeCloseTo(120, 1)
    expect(engineB.element('official').currentTime).toBeCloseTo(120, 1)
    expect(ctrlA.snapshot.statusText).toContain('已通知房间成员同步')

    // Scenario 2: Host pauses at 100 while A plays at 110 (fwd 0) and B plays at 115 (fwd 10).
    // B clicks align -> aligns locally to playing reference A (110), NOT paused host (100); paused host is untouched.
    primeMediaElement(engineHost.element('official'), { duration: 140, currentTime: 100, seekableStart: 0, seekableEnd: 140 })
    await sessionHost.setPlaying(false)
    primeMediaElement(engineA.element('official'), { duration: 110, currentTime: 110, seekableStart: 0, seekableEnd: 110 })
    primeMediaElement(engineB.element('official'), { duration: 125, currentTime: 115, seekableStart: 0, seekableEnd: 125 })
    await ctrlHost.publishAnchorNow()
    await ctrlA.publishAnchorNow()
    await ctrlB.publishAnchorNow()

    await ctrlHost.alignToReference()
    expect(ctrlHost.snapshot.statusText).toContain('恢复播放')

    await ctrlB.alignToReference()
    expect(engineB.element('official').currentTime).toBeCloseTo(110, 1)
    expect(engineHost.element('official').currentTime).toBeCloseTo(100, 1)

    // Scenario 3: Host resumes at 120 (fwd 10) while A is at 110 (fwd 5 -> max 115) and B is at 116 (fwd 10).
    // Host clicks align -> optimal shared target is 114.7 (A advances +4.7s, Host & B rewind to 114.7).
    primeMediaElement(engineHost.element('official'), { duration: 130, currentTime: 120, seekableStart: 0, seekableEnd: 130 })
    await sessionHost.setPlaying(true)
    primeMediaElement(engineA.element('official'), { duration: 115, currentTime: 110, seekableStart: 0, seekableEnd: 115 })
    primeMediaElement(engineB.element('official'), { duration: 126, currentTime: 116, seekableStart: 0, seekableEnd: 126 })
    await ctrlHost.publishAnchorNow()
    await ctrlA.publishAnchorNow()
    await ctrlB.publishAnchorNow()

    await ctrlHost.alignToReference()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(engineHost.element('official').currentTime).toBeCloseTo(114.7, 1)
    expect(engineA.element('official').currentTime).toBeCloseTo(114.7, 1)
    expect(engineB.element('official').currentTime).toBeCloseTo(114.7, 1)
  })

  it('degrades gracefully when an older relay rejects non-host room_command with not-host', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    cleanup.push(() => session.dispose())
    await session.loadSource('official', descriptor('Guest'))
    primeMediaElement(engine.element('official'), { duration: 120, currentTime: 120, seekableStart: 0, seekableEnd: 120 })
    await session.setPlaying(true)

    const listeners = new Set<(event: FeatureEvent) => void>()
    const emit = (message: ServerToClientMessage) => {
      for (const l of listeners) l({ topic: 'peer-sync', data: { kind: 'message', message } })
    }
    const hostAnchor = {
      mediaTimelineEpoch: 'official:1:0', mediaTime: 130, srvWallMs: 1_000_000, rate: 1, playing: true,
      backMarginSec: 30, forwardMarginSec: 5, calibrated: true, referenceRole: 'official' as const,
      mapping: { originM: 0, originC: 0, slope: 1, mappingRevision: 1 },
    }
    const transport: PeerSyncApiTransport = {
      connect: async () => ({
        ok: true,
        value: { state: 'connected', endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null },
      }),
      send: async msg => {
        if (msg.type === 'clock_ping') emit({ type: 'clock_pong', seq: msg.seq, serverNowMs: 1_000_000 })
        if (msg.type === 'join_room') {
          emit({
            type: 'room_joined',
            roomCode: '234567',
            hostId: 'host',
            memberId: 'guest',
            reconnectToken: 'tok',
            roomRevision: 1,
            members: [
              { memberId: 'host', nickname: '房主', joinedAt: 1, connected: true, anchor: hostAnchor },
              { memberId: 'guest', nickname: '队员', joinedAt: 2, connected: true, anchor: null },
            ],
          })
        }
        if (msg.type === 'room_command') {
          emit({ type: 'error', code: 'not-host', message: '只有房主可以发起全员同步指令' })
        }
        return { ok: true, value: { sent: true } }
      },
      disconnect: async () => ({ ok: true, value: { disconnected: true } }),
      subscribe: l => { listeners.add(l); return () => listeners.delete(l) },
    }

    const ctrl = new PeerSyncController(session, { transport, perfNow: () => 1_000 })
    cleanup.push(() => ctrl.dispose())
    await ctrl.joinRoom('234567', '队员')
    // Calibrate guest via manual mark at 120 <-> 120 so guest is 10s behind host (130) with fwd=0.
    emit({ type: 'manual_mark', markId: 'm1', fromMemberId: 'host', mediaTimelineEpoch: 'official:1:0', mediaTime: 120, srvWallMs: 1_000_000 })
    await ctrl.sendManualMark()
    expect(ctrl.snapshot.calibrated).toBe(true)

    await ctrl.alignToReference()
    expect(ctrl.snapshot.inRoom).toBe(true)
    expect(ctrl.snapshot.error).toBeNull()
    expect(ctrl.snapshot.statusText).toContain('请让房主点击「立即对齐」')

    // Subsequent unrelated not-host error must NOT be misclassified after pendingNonHostAlignCommand cleared.
    emit({ type: 'error', code: 'not-host', message: '只有房主可以移交基准权限' })
    expect(ctrl.snapshot.error).toBe('只有房主可以移交基准权限')
  })

  it('retries uncalibrated fingerprint matching every 12s without anchor events and rotates away from failed/paused targets', async () => {
    vi.useFakeTimers()
    try {
      const engine = new MediaEngine()
      const session = new Session({ engine, storage: memoryStorage() })
      cleanup.push(() => session.dispose())
      await session.loadSource('official', descriptor('本端'))
      primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120, seekableStart: 0, seekableEnd: 600 })
      await session.setPlaying(true)

      let perfNowMs = 1_000
      const listeners = new Set<(event: FeatureEvent) => void>()
      const requests: Array<Extract<ClientToServerMessage, { type: 'request_fingerprint' }>> = []
      const emit = (message: ServerToClientMessage) => {
        for (const l of listeners) l({ topic: 'peer-sync', data: { kind: 'message', message } })
      }
      const makeAnchor = (playing: boolean) => ({
        mediaTimelineEpoch: 'official:1:0', mediaTime: 100, srvWallMs: 1_000_000, rate: 1, playing,
        backMarginSec: 50, forwardMarginSec: 5, calibrated: true, referenceRole: 'official' as const,
        mapping: { originM: 0, originC: 0, slope: 1, mappingRevision: 1 },
      })
      const transport: PeerSyncApiTransport = {
        connect: async () => ({
          ok: true,
          value: { state: 'connected', endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null },
        }),
        send: async msg => {
          if (msg.type === 'clock_ping') emit({ type: 'clock_pong', seq: msg.seq, serverNowMs: 1_000_000 })
          if (msg.type === 'join_room') {
            emit({
              type: 'room_joined',
              roomCode: '234567',
              hostId: 'host',
              memberId: 'guest',
              reconnectToken: 'tok',
              roomRevision: 1,
              members: [
                { memberId: 'host', nickname: '暂停房主', joinedAt: 1, connected: true, anchor: makeAnchor(false) },
                { memberId: 'peer-play', nickname: '播放队友', joinedAt: 2, connected: true, anchor: makeAnchor(true) },
                { memberId: 'guest', nickname: '本端', joinedAt: 3, connected: true, anchor: null },
              ],
            })
          }
          if (msg.type === 'request_fingerprint') requests.push(msg)
          return { ok: true, value: { sent: true } }
        },
        disconnect: async () => ({ ok: true, value: { disconnected: true } }),
        subscribe: l => { listeners.add(l); return () => listeners.delete(l) },
      }

      const ctrl = new PeerSyncController(session, { transport, perfNow: () => perfNowMs })
      cleanup.push(() => ctrl.dispose())
      await ctrl.joinRoom('234567', '本端')

      // Initial pick prefers playing peer over paused host.
      expect(requests).toHaveLength(1)
      expect(requests[0]!.targetMemberId).toBe('peer-play')

      // First attempt fails with short-window; NO new anchor_patch arrives.
      emit({
        type: 'fingerprint_response',
        roomCode: '234567',
        requestId: requests[0]!.requestId,
        fromMemberId: 'peer-play',
        ok: false,
        reason: 'short-window',
      })
      expect(ctrl.snapshot.matching).toBe(false)

      // Advance 12s via heartbeat loop alone -> automatically retries and rotates to the other calibrated peer!
      perfNowMs += 12_500
      await vi.advanceTimersByTimeAsync(1_000)
      expect(requests).toHaveLength(2)
      expect(requests[1]!.targetMemberId).toBe('host')
    } finally {
      vi.useRealTimers()
    }
  })
})
