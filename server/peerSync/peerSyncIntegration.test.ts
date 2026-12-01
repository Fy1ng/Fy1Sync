/**
 * Full loopback WebSocket integration test:
 * real SyncRelayServer + two real PeerSyncService (Undici WS under offlineE2e) +
 * RendererClockSync + quantized 64x36 fingerprint wire exchange + frameHashCore.matchFrames +
 * room content clock mapping composition + host disconnect handover.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { SyncRelayServer } from '../../sync-relay/server'
import { SYNC_WS_PATH, type ServerToClientMessage } from '../../sync-relay/protocol'
import { PeerSyncService, type PeerSyncFeatureEventData } from '../../electron/peerSyncService'
import { fingerprint, HEIGHT, matchFrames, WIDTH, type HashFrame } from '../../src/sync/frameHashCore.mjs'
import { decodePeerWindow, encodePeerWindow } from '../../src/sync/peerFingerprintCodec'
import { encodePeerAudioFingerprint, matchPeerAudioFingerprint } from '../../src/sync/peerAudioFingerprint'
import { AUDIO_RATE } from '../../src/sync/audioMatch'
import { RendererClockSync } from '../../src/sync/clockSync'
import {
  composePeerMappingFromPairs,
  createRootMapping,
  evaluateRoomSync,
  mediaTimeToContentTime,
} from '../../src/sync/peerSyncModel'

function syntheticGray(t: number): Uint8Array {
  const gray = new Uint8Array(WIDTH * HEIGHT)
  const cx = WIDTH * 0.25 + ((t * 19) % (WIDTH * 0.5))
  const cy = HEIGHT * 0.25 + ((t * 13) % (HEIGHT * 0.5))
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const base = 115 + 48 * Math.sin(x * 0.13 + t * 1.7) + 42 * Math.cos(y * 0.15 - t * 1.4)
      const dx = x - cx
      const dy = y - cy
      const spot = dx * dx + dy * dy < 120 ? 55 : 0
      gray[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(base + spot)))
    }
  }
  return gray
}

function waitForMessage<T extends ServerToClientMessage['type']>(
  events: PeerSyncFeatureEventData[],
  type: T,
  predicate?: (msg: Extract<ServerToClientMessage, { type: T }>) => boolean,
  timeoutMs = 3_000,
): Promise<Extract<ServerToClientMessage, { type: T }>> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      for (const item of events) {
        if (item.kind === 'message' && item.message.type === type) {
          const typed = item.message as Extract<ServerToClientMessage, { type: T }>
          if (!predicate || predicate(typed)) {
            resolve(typed)
            return
          }
        }
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timed out waiting for WS message: ${type}`))
        return
      }
      setTimeout(check, 15)
    }
    check()
  })
}

describe('PeerSync full loopback WebSocket integration', () => {
  const servers: SyncRelayServer[] = []
  const services: PeerSyncService[] = []

  afterEach(async () => {
    while (services.length) services.pop()!.dispose()
    while (servers.length) await servers.pop()!.dispose()
  })

  it('completes real WS room join, NTP clock calibration, fingerprint transfer, mapping, and host handover', async () => {
    let serverClock = 500_000
    const server = new SyncRelayServer({ now: () => serverClock, disconnectGraceMs: 2_000 })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const endpoint = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`

    const eventsA: PeerSyncFeatureEventData[] = []
    const eventsB: PeerSyncFeatureEventData[] = []
    const svcA = new PeerSyncService({ appVersion: '0.6.1', endpoint, offlineE2e: true, onEvent: e => eventsA.push(e) })
    const svcB = new PeerSyncService({ appVersion: '0.6.1', endpoint, offlineE2e: true, onEvent: e => eventsB.push(e) })
    services.push(svcA, svcB)

    expect((await svcA.connect()).state).toBe('connected')
    expect((await svcB.connect()).state).toBe('connected')

    // Renderer-driven NTP round-trip clock calibration on B.
    const clockB = new RendererClockSync()
    const t0 = 1_200
    svcB.send({ type: 'clock_ping', seq: 1 })
    const pong = await waitForMessage(eventsB, 'clock_pong', m => m.seq === 1)
    clockB.record(t0, t0 + 14, pong.serverNowMs)
    expect(clockB.state().calibrated).toBe(true)

    // Host A creates room; Guest B joins room.
    svcA.send({ type: 'create_room', nickname: 'HostA' })
    const joinedA = await waitForMessage(eventsA, 'room_joined')
    svcB.send({ type: 'join_room', roomCode: joinedA.roomCode, nickname: 'GuestB' })
    const joinedB = await waitForMessage(eventsB, 'room_joined')

    // Host A publishes its root mapping anchor at mediaTime = 120s -> B receives compact anchor_patch.
    const rootA = createRootMapping('official:1:0', serverClock)
    svcA.send({
      type: 'anchor_update',
      anchor: {
        mediaTimelineEpoch: 'official:1:0',
        mediaTime: 120,
        srvWallMs: serverClock,
        rate: 1,
        playing: true,
        backMarginSec: 50,
        forwardMarginSec: 10,
        calibrated: true,
        referenceRole: 'official',
        mapping: { originM: rootA.originM, originC: rootA.originC, slope: rootA.slope, mappingRevision: rootA.mappingRevision },
      },
    })
    const patchFromA = await waitForMessage(eventsB, 'anchor_patch', p => p.memberId === joinedA.memberId && p.anchor.calibrated)
    expect(patchFromA.anchor.mediaTime).toBe(120)

    // Guest B requests fingerprints from Host A over real loopback WS.
    svcB.send({ type: 'request_fingerprint', requestId: 'fp-e2e-1', targetMemberId: joinedA.memberId, maxSeconds: 12 })
    const reqAtA = await waitForMessage(eventsA, 'fingerprint_request', m => m.requestId === 'fp-e2e-1')

    // Host A generates 12s @ 5fps frames (pts 108..120) and sends delta-coded compressed window over WS.
    const framesA: HashFrame[] = []
    const framesB: HashFrame[] = []
    for (let k = 0; k < 60; k++) {
      const contentT = k * 0.2
      framesA.push({ pts: 108 + contentT, fp: fingerprint(syntheticGray(contentT)) })
      // Guest B is watching a stream whose local media timeline is +200s relative to A.
      framesB.push({ pts: 308 + contentT, fp: fingerprint(syntheticGray(contentT)) })
    }
    const encoded = await encodePeerWindow(framesA)
    svcA.send({
      type: 'fingerprint_response',
      requestId: reqAtA.requestId,
      toMemberId: reqAtA.fromMemberId,
      ok: true,
      mediaTimelineEpoch: 'official:1:0',
      encoding: encoded.encoding,
      payloadBase64: encoded.payloadBase64,
      frameCount: encoded.frameCount,
    })

    const resAtB = await waitForMessage(eventsB, 'fingerprint_response', m => m.requestId === 'fp-e2e-1')
    expect(resAtB.ok).toBe(true)
    const decodedA = await decodePeerWindow(resAtB.encoding!, resAtB.payloadBase64!)
    const match = matchFrames(framesB, decodedA, { stepTolerance: 0.25, maxDetail: 0.075, minSpan: 1.5, temporalStep: 3 })
    expect(match.status).toBe('ok')

    // Compose B's room content clock mapping via fitMapping.
    const mappingB = composePeerMappingFromPairs(match.pairs!, 'commentary:1:0', rootA, serverClock, 1)
    expect(Math.abs(mediaTimeToContentTime(320, mappingB) - 120)).toBeLessThan(0.05)

    // B is playing at mediaTime = 326s -> C_B = 126s -> 6s ahead of Host A (120s).
    const anchorB = {
      mediaTimelineEpoch: 'commentary:1:0',
      mediaTime: 326,
      srvWallMs: serverClock,
      rate: 1,
      playing: true,
      backMarginSec: 40,
      forwardMarginSec: 12,
      calibrated: true,
      referenceRole: 'commentary' as const,
      mapping: { originM: mappingB.originM, originC: mappingB.originC, slope: mappingB.slope, mappingRevision: mappingB.mappingRevision },
    }
    svcB.send({ type: 'anchor_update', anchor: anchorB })
    const patchFromB = await waitForMessage(eventsA, 'anchor_patch', p => p.memberId === joinedB.memberId && p.anchor.calibrated)
    expect(patchFromB.anchor.mediaTime).toBe(326)

    const membersAtB = joinedB.members.map(m =>
      m.memberId === joinedA.memberId ? { ...m, anchor: patchFromA.anchor }
        : m.memberId === joinedB.memberId ? { ...m, anchor: anchorB } : m,
    )
    const summary = evaluateRoomSync(membersAtB, joinedB.hostId, joinedB.memberId, serverClock)
    const selfEval = summary.members.find(m => m.isSelf)
    expect(selfEval?.status).toBe('ahead')
    expect(selfEval?.leadSeconds).toBeCloseTo(6, 1)

    // Host A drops unexpectedly -> grace period expires -> B inherits host and keeps its existing room mapping!
    svcA.dispose()
    await waitForMessage(eventsB, 'room_state', s => s.members.find(m => m.memberId === joinedA.memberId)?.connected === false)
    serverClock += 2_500
    server.sweepNow()
    const afterHandover = await waitForMessage(eventsB, 'room_state', s => s.hostId === joinedB.memberId)
    expect(afterHandover.hostId).toBe(joinedB.memberId)
    expect(afterHandover.members.find(m => m.memberId === joinedB.memberId)?.anchor?.calibrated).toBe(true)
  })

  it('calibrates independent audio media timelines through a real relay using spectral fingerprints', async () => {
    const server = new SyncRelayServer()
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const endpoint = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`
    const hostEvents: PeerSyncFeatureEventData[] = [], guestEvents: PeerSyncFeatureEventData[] = []
    const host = new PeerSyncService({ appVersion: 'test', endpoint, offlineE2e: true, onEvent: e => hostEvents.push(e) })
    const guest = new PeerSyncService({ appVersion: 'test', endpoint, offlineE2e: true, onEvent: e => guestEvents.push(e) })
    services.push(host, guest)
    expect((await host.connect()).audioFingerprint).toBe(true)
    expect((await guest.connect()).audioFingerprint).toBe(true)
    host.send({ type: 'create_room', nickname: 'Host' })
    const room = await waitForMessage(hostEvents, 'room_joined')
    guest.send({ type: 'join_room', roomCode: room.roomCode, nickname: 'Guest' })
    await waitForMessage(guestEvents, 'room_joined')
    const root = createRootMapping('host', 100_000)
    host.send({ type: 'anchor_update', anchor: { mediaTimelineEpoch: 'host', mediaTime: 110, srvWallMs: 100_000, rate: 1.04,
      playing: true, backMarginSec: 10, forwardMarginSec: 5, calibrated: true, referenceRole: 'official', mapping: root, audioFingerprint: true } })
    const { anchor } = await waitForMessage(guestEvents, 'anchor_patch')
    expect(anchor.audioFingerprint).toBe(true)
    guest.send({ type: 'request_fingerprint', requestId: 'spectrum', targetMemberId: room.memberId, method: 'audio' })
    const req = await waitForMessage(hostEvents, 'fingerprint_request')
    expect(req.method).toBe('audio')

    let seed = 173
    const event = Float32Array.from({ length: AUDIO_RATE * 15 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2 ** 31 - 1
    })
    const shift = 23_123
    const payload = encodePeerAudioFingerprint(event.subarray(0, 12 * AUDIO_RATE), 100)!
    expect(host.send({ type: 'fingerprint_response', requestId: req.requestId, toMemberId: req.fromMemberId, ok: true,
      mediaTimelineEpoch: 'host', encoding: 'audio-spectral-v1', payloadBase64: payload }).sent).toBe(true)
    const res = await waitForMessage(guestEvents, 'fingerprint_response')
    expect(res.encoding).toBe('audio-spectral-v1')
    const pairs = matchPeerAudioFingerprint(event.subarray(shift), 73, res.payloadBase64!)!
    const mapping = composePeerMappingFromPairs(pairs, 'guest', anchor.mapping!, 100_000, 1)
    expect(Math.abs(mediaTimeToContentTime(83, mapping) - (110 + shift / AUDIO_RATE))).toBeLessThan(0.04)
  })

  it('calibrates a guest lagging 42s behind host over real WS using a 60s adaptive window with fixed slope=1', async () => {
    const serverClock = 800_000
    const server = new SyncRelayServer({ now: () => serverClock })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const endpoint = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`

    const eventsA: PeerSyncFeatureEventData[] = []
    const eventsB: PeerSyncFeatureEventData[] = []
    const svcA = new PeerSyncService({ appVersion: '0.6.1', endpoint, offlineE2e: true, onEvent: e => eventsA.push(e) })
    const svcB = new PeerSyncService({ appVersion: '0.6.1', endpoint, offlineE2e: true, onEvent: e => eventsB.push(e) })
    services.push(svcA, svcB)

    expect((await svcA.connect()).state).toBe('connected')
    expect((await svcB.connect()).state).toBe('connected')

    svcA.send({ type: 'create_room', nickname: 'Host60' })
    const joinedA = await waitForMessage(eventsA, 'room_joined')
    svcB.send({ type: 'join_room', roomCode: joinedA.roomCode, nickname: 'LagGuest42' })
    const joinedB = await waitForMessage(eventsB, 'room_joined')
    expect(joinedB.roomCode).toBe(joinedA.roomCode)

    // Guest omits maxSeconds -> protocol defaults to 60s.
    svcB.send({ type: 'request_fingerprint', requestId: 'fp-wide-1', targetMemberId: joinedA.memberId })
    const reqAtA = await waitForMessage(eventsA, 'fingerprint_request', m => m.requestId === 'fp-wide-1')
    expect(reqAtA.maxSeconds).toBe(60)

    // Host has content [100..160), Guest is 42s behind with content [58..118) -> 18s overlap [100..118).
    const hostFrames: HashFrame[] = []
    const guestFrames: HashFrame[] = []
    for (let k = 0; k < 300; k++) {
      const tHost = 100 + k * 0.2
      const tGuest = 58 + k * 0.2
      hostFrames.push({ pts: 100 + tHost, fp: fingerprint(syntheticGray(tHost)) })
      guestFrames.push({ pts: 400 + tGuest, fp: fingerprint(syntheticGray(tGuest)) })
    }
    const encoded = await encodePeerWindow(hostFrames)
    expect(svcA.send({
      type: 'fingerprint_response',
      requestId: reqAtA.requestId,
      toMemberId: reqAtA.fromMemberId,
      ok: true,
      mediaTimelineEpoch: 'official:1:0',
      encoding: encoded.encoding,
      payloadBase64: encoded.payloadBase64,
      frameCount: encoded.frameCount,
    }).sent).toBe(true)

    const resAtB = await waitForMessage(eventsB, 'fingerprint_response', m => m.requestId === 'fp-wide-1')
    expect(resAtB.ok).toBe(true)
    const decodedHost = await decodePeerWindow(resAtB.encoding!, resAtB.payloadBase64!)
    const match = matchFrames(guestFrames, decodedHost, { stepTolerance: 0.25, maxDetail: 0.075, minSpan: 1.5, temporalStep: 3 })
    expect(match.status).toBe('ok')

    const rootA = createRootMapping('official:1:0', serverClock)
    const mappingB = composePeerMappingFromPairs(match.pairs!, 'official:1:0', rootA, serverClock, 1)
    expect(mappingB.slope).toBe(1)
    // At content t=118: host media = 218 (C = 218), guest media = 518 -> C(518) must equal 218!
    expect(Math.abs(mediaTimeToContentTime(518, mappingB) - 218)).toBeLessThan(0.1)
  })
})
