import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { MAX_WS_MESSAGE_BYTES, SYNC_CLOSE_PROTOCOL_UNSUPPORTED, SYNC_PROTOCOL_VERSION, SYNC_WS_PATH, type ServerToClientMessage } from './protocol'
import { SyncRelayServer } from './server'

function connectClient(url: string, headers?: Record<string, string>): Promise<{
  ws: WebSocket
  nextMessage: () => Promise<ServerToClientMessage>
  closed: Promise<{ code: number; reason: string }>
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined)
    const queue: ServerToClientMessage[] = []
    const waiters: ((msg: ServerToClientMessage) => void)[] = []
    const closed = new Promise<{ code: number; reason: string }>(res => {
      ws.once('close', (code, reason) => res({ code, reason: reason.toString('utf8') }))
    })
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerToClientMessage
      const waiter = waiters.shift()
      if (waiter) waiter(msg)
      else queue.push(msg)
    })
    ws.once('error', reject)
    ws.once('open', () => {
      ws.off('error', reject)
      resolve({
        ws,
        closed,
        nextMessage: () => {
          const immediate = queue.shift()
          if (immediate) return Promise.resolve(immediate)
          return new Promise<ServerToClientMessage>(res => waiters.push(res))
        },
      })
    })
  })
}

describe('SyncRelayServer', () => {
  const servers: SyncRelayServer[] = []

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()!.dispose()
    }
  })

  it('serves /healthz, rejects unsupported protocol versions, and relays room lifecycle messages', async () => {
    const server = new SyncRelayServer()
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)

    const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ ok: true, protocolVersion: SYNC_PROTOCOL_VERSION, rooms: 0, connections: 0 })

    // Unsupported protocol version gets explicit error + close 4001.
    const oldClient = await connectClient(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`)
    oldClient.ws.send(JSON.stringify({ type: 'hello', protocolVersion: 99, appVersion: '0.0.1' }))
    const errMsg = await oldClient.nextMessage()
    expect(errMsg.type).toBe('error')
    if (errMsg.type === 'error') expect(errMsg.code).toBe('protocol-unsupported')
    const closeInfo = await oldClient.closed
    expect(closeInfo.code).toBe(SYNC_CLOSE_PROTOCOL_UNSUPPORTED)

    // Two valid clients: create, join, clock ping, fingerprint request/response, manual mark, room command.
    const a = await connectClient(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`)
    const b = await connectClient(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`)
    a.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    b.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    expect(await a.nextMessage()).toMatchObject({ type: 'welcome', audioFingerprint: true })
    expect((await b.nextMessage()).type).toBe('welcome')

    a.ws.send(JSON.stringify({ type: 'clock_ping', seq: 7 }))
    const pong = await a.nextMessage()
    expect(pong.type).toBe('clock_pong')
    if (pong.type === 'clock_pong') expect(pong.seq).toBe(7)

    a.ws.send(JSON.stringify({ type: 'create_room', nickname: 'Alice' }))
    const created = await a.nextMessage()
    expect(created.type).toBe('room_joined')
    if (created.type !== 'room_joined') return
    expect(created.roomCode).toMatch(/^[2-9]{6}$/)

    // Valid 6-digit numeric code with leading zero passes protocol parsing and returns room-not-found (not invalid-message).
    b.ws.send(JSON.stringify({ type: 'join_room', roomCode: '012345', nickname: 'Bob' }))
    const notFound = await b.nextMessage()
    expect(notFound).toMatchObject({ type: 'error', code: 'room-not-found' })

    // Mixed invalid code is rejected at protocol layer.
    b.ws.send(JSON.stringify({ type: 'join_room', roomCode: '12A456', nickname: 'Bob' }))
    const invalidCode = await b.nextMessage()
    expect(invalidCode).toMatchObject({ type: 'error', code: 'invalid-message' })

    b.ws.send(JSON.stringify({ type: 'join_room', roomCode: created.roomCode, nickname: 'Bob' }))
    const joined = await b.nextMessage()
    const stateForA = await a.nextMessage()
    expect(joined.type).toBe('room_joined')
    expect(stateForA.type).toBe('room_state')
    if (joined.type !== 'room_joined') return

    // On-demand fingerprint request/response routed directly between members.
    b.ws.send(JSON.stringify({ type: 'request_fingerprint', requestId: 'req-1', targetMemberId: created.memberId, maxSeconds: 20 }))
    const fpReq = await a.nextMessage()
    expect(fpReq).toEqual({ type: 'fingerprint_request', roomCode: created.roomCode, requestId: 'req-1', fromMemberId: joined.memberId, maxSeconds: 20 })

    a.ws.send(JSON.stringify({
      type: 'fingerprint_response',
      requestId: 'req-1',
      toMemberId: joined.memberId,
      ok: true,
      mediaTimelineEpoch: '1:0',
      encoding: 'q8-64x36-deflate',
      payloadBase64: Buffer.from('test-payload').toString('base64'),
      frameCount: 10,
    }))
    const fpRes = await b.nextMessage()
    expect(fpRes.type).toBe('fingerprint_response')
    if (fpRes.type === 'fingerprint_response') {
      expect(fpRes.roomCode).toBe(created.roomCode)
      expect(fpRes.ok).toBe(true)
      expect(fpRes.frameCount).toBe(10)
    }

    // Only host can send advance-all.
    b.ws.send(JSON.stringify({ type: 'room_command', commandId: 'cmd-deny', kind: 'advance-all', deltaSeconds: 5 }))
    const denied = await b.nextMessage()
    expect(denied.type).toBe('error')
    if (denied.type === 'error') expect(denied.code).toBe('not-host')

    a.ws.send(JSON.stringify({ type: 'room_command', commandId: 'cmd-ok', kind: 'advance-all', deltaSeconds: 5 }))
    const cmdA = await a.nextMessage()
    const cmdB = await b.nextMessage()
    expect(cmdA.type).toBe('room_command')
    expect(cmdB.type).toBe('room_command')

    // Calibrated playing guest can broadcast bounded align-to-content; out-of-range targets are rejected.
    const nowMs = Date.now()
    const makeAnchor = (mediaTime: number) => ({
      mediaTimelineEpoch: 'official:1:0',
      mediaTime,
      srvWallMs: nowMs,
      rate: 1,
      playing: true,
      backMarginSec: 30,
      forwardMarginSec: 2,
      calibrated: true,
      referenceRole: 'official' as const,
      mapping: { originM: 0, originC: 0, slope: 1, mappingRevision: 1 },
    })
    a.ws.send(JSON.stringify({ type: 'anchor_update', anchor: makeAnchor(130) }))
    b.ws.send(JSON.stringify({ type: 'anchor_update', anchor: makeAnchor(120) }))
    expect((await b.nextMessage()).type).toBe('anchor_patch')
    expect((await a.nextMessage()).type).toBe('anchor_patch')

    b.ws.send(JSON.stringify({ type: 'room_command', commandId: 'cmd-wild', kind: 'align-to-content', targetContentTime: 9000 }))
    expect(await b.nextMessage()).toMatchObject({ type: 'error', code: 'invalid-message' })

    b.ws.send(JSON.stringify({ type: 'room_command', commandId: 'cmd-align-guest', kind: 'align-to-content', targetContentTime: 121.5 }))
    expect(await a.nextMessage()).toMatchObject({ type: 'room_command', commandId: 'cmd-align-guest', targetContentTime: 121.5 })
    expect(await b.nextMessage()).toMatchObject({ type: 'room_command', commandId: 'cmd-align-guest', targetContentTime: 121.5 })

    a.ws.close()
    b.ws.close()
  })

  it('ignores spoofed X-Forwarded-For by default and uses rightmost proxy header only when trustProxy is true', async () => {
    // Default trustProxy=false: spoofed X-Forwarded-For headers must share the same remoteAddress bucket.
    const directServer = new SyncRelayServer({ maxCreatesPerWindow: 1, createRateWindowMs: 60_000 })
    servers.push(directServer)
    const { port: directPort } = await directServer.start('127.0.0.1', 0)

    const c1 = await connectClient(`ws://127.0.0.1:${directPort}${SYNC_WS_PATH}`, { 'x-forwarded-for': '1.1.1.1' })
    const c2 = await connectClient(`ws://127.0.0.1:${directPort}${SYNC_WS_PATH}`, { 'x-forwarded-for': '2.2.2.2' })
    c1.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    c2.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    await c1.nextMessage()
    await c2.nextMessage()

    c1.ws.send(JSON.stringify({ type: 'create_room', nickname: 'One' }))
    expect((await c1.nextMessage()).type).toBe('room_joined')
    c2.ws.send(JSON.stringify({ type: 'create_room', nickname: 'Two' }))
    const blocked = await c2.nextMessage()
    expect(blocked.type).toBe('error')
    if (blocked.type === 'error') expect(blocked.code).toBe('rate-limited')
    c1.ws.close()
    c2.ws.close()

    // trustProxy=true: rightmost proxy-appended IP is authoritative; client-prepended spoofed IPs share the same key.
    const proxiedServer = new SyncRelayServer({ trustProxy: true, maxCreatesPerWindow: 1, createRateWindowMs: 60_000 })
    servers.push(proxiedServer)
    const { port: proxiedPort } = await proxiedServer.start('127.0.0.1', 0)

    const p1 = await connectClient(`ws://127.0.0.1:${proxiedPort}${SYNC_WS_PATH}`, { 'x-forwarded-for': '9.9.9.9, 203.0.113.10' })
    const p2 = await connectClient(`ws://127.0.0.1:${proxiedPort}${SYNC_WS_PATH}`, { 'x-forwarded-for': '8.8.8.8, 203.0.113.10' })
    const p3 = await connectClient(`ws://127.0.0.1:${proxiedPort}${SYNC_WS_PATH}`, { 'x-forwarded-for': '203.0.113.11' })
    for (const p of [p1, p2, p3]) {
      p.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
      await p.nextMessage()
    }
    p1.ws.send(JSON.stringify({ type: 'create_room', nickname: 'P1' }))
    expect((await p1.nextMessage()).type).toBe('room_joined')
    p2.ws.send(JSON.stringify({ type: 'create_room', nickname: 'P2' }))
    const p2Err = await p2.nextMessage()
    expect(p2Err.type).toBe('error')
    if (p2Err.type === 'error') expect(p2Err.code).toBe('rate-limited')
    p3.ws.send(JSON.stringify({ type: 'create_room', nickname: 'P3' }))
    expect((await p3.nextMessage()).type).toBe('room_joined')
    p1.ws.close()
    p2.ws.close()
    p3.ws.close()
  })

  it('enforces per-IP max connections, hello handshake timeout, join brute-force limits, and safe same-socket reconnect', async () => {
    const server = new SyncRelayServer({
      maxConnectionsPerIp: 2,
      helloTimeoutMs: 120,
      maxJoinFailuresPerWindow: 2,
      joinFailRateWindowMs: 60_000,
    })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const url = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`

    // Client 1 connects and completes hello.
    const c1 = await connectClient(url)
    c1.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    expect((await c1.nextMessage()).type).toBe('welcome')

    // Client 2 connects without sending hello -> fills the 2-per-IP limit.
    const silent = await connectClient(url)
    // Client 3 from the same IP must be rejected with HTTP 429 during upgrade.
    await expect(connectClient(url)).rejects.toThrow(/429/)

    // Silent client times out waiting for hello and is closed automatically.
    const timeoutMsg = await silent.nextMessage()
    expect(timeoutMsg.type).toBe('error')
    if (timeoutMsg.type === 'error') expect(timeoutMsg.code).toBe('hello-required')
    const timeoutClose = await silent.closed
    expect(timeoutClose.code).toBe(1008)

    // Sole member resending join_room with its own reconnectToken on the same socket must NOT destroy its room.
    c1.ws.send(JSON.stringify({ type: 'create_room', nickname: 'SoloHost' }))
    const created = await c1.nextMessage()
    expect(created.type).toBe('room_joined')
    if (created.type !== 'room_joined') return

    c1.ws.send(JSON.stringify({
      type: 'join_room',
      roomCode: created.roomCode,
      nickname: 'SoloHostRenamed',
      reconnectToken: created.reconnectToken,
    }))
    const rejoined = await c1.nextMessage()
    expect(rejoined.type).toBe('room_joined')
    if (rejoined.type === 'room_joined') {
      expect(rejoined.roomCode).toBe(created.roomCode)
      expect(rejoined.memberId).toBe(created.memberId)
    }

    // Brute-force invalid join_room attempts hit rate-limited after maxJoinFailuresPerWindow.
    const prober = await connectClient(url)
    prober.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    await prober.nextMessage()
    for (let i = 0; i < 2; i++) {
      prober.ws.send(JSON.stringify({ type: 'join_room', roomCode: '234567', nickname: 'Probe' }))
      const miss = await prober.nextMessage()
      expect(miss.type).toBe('error')
      if (miss.type === 'error') expect(miss.code).toBe('room-not-found')
    }
    prober.ws.send(JSON.stringify({ type: 'join_room', roomCode: '234567', nickname: 'Probe' }))
    const limited = await prober.nextMessage()
    expect(limited.type).toBe('error')
    if (limited.type === 'error') expect(limited.code).toBe('rate-limited')

    c1.ws.close()
    prober.ws.close()
  })

  it.each([
    { name: 'binary', data: Buffer.from('fixture'), responseType: 'error' },
    { name: 'text', data: JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION }), responseType: 'welcome' },
  ])('closes on the first excess $name message without queuing further replies', async ({ data, responseType }) => {
    const server = new SyncRelayServer({ now: () => 1_000, maxMessagesPerSecond: 3 })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const client = await connectClient(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`)
    const replies: string[] = []
    client.ws.on('message', raw => replies.push(JSON.parse(raw.toString()).type))
    for (let i = 0; i < 6; i++) client.ws.send(data)
    expect(await client.closed).toMatchObject({ code: 1008 })
    expect(replies).toEqual([responseType, responseType, responseType])
  })

  it('counts WebSocket pings before replying with pongs', async () => {
    const server = new SyncRelayServer({ now: () => 1_000, maxMessagesPerSecond: 2 })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const client = await connectClient(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`)
    const pongs: string[] = []
    client.ws.on('pong', data => pongs.push(data.toString()))
    client.ws.ping('first')
    client.ws.ping('second')
    client.ws.ping('excess')
    expect(await client.closed).toMatchObject({ code: 1008 })
    expect(pongs).toEqual(['first', 'second'])
  })

  it('shares the rate budget across connections from one IP, including receiver-rejected oversized messages', async () => {
    const server = new SyncRelayServer({ now: () => 1_000, trustProxy: true, maxMessagesPerIpPerSecond: 2 })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const url = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`
    const headers = { 'x-real-ip': '203.0.113.10' }
    const oversize = await connectClient(url, headers)
    oversize.ws.send('x'.repeat(MAX_WS_MESSAGE_BYTES + 1))
    expect(await oversize.closed).toMatchObject({ code: 1009 })

    const client = await connectClient(url, headers)
    client.ws.send('{')
    expect(await client.nextMessage()).toMatchObject({ type: 'error', code: 'invalid-message' })
    client.ws.send(Buffer.from('fixture'))
    expect(await client.closed).toMatchObject({ code: 1008 })

    const other = await connectClient(url, { 'x-real-ip': '203.0.113.11' })
    other.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION }))
    expect(await other.nextMessage()).toMatchObject({ type: 'welcome' })
  })

  it('closes after repeated invalid JSON across rate windows without replying to the last violation', async () => {
    let now = 1_000
    const server = new SyncRelayServer({ now: () => now })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const client = await connectClient(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`)
    const replies: string[] = []
    client.ws.on('message', raw => replies.push(JSON.parse(raw.toString()).type))
    for (let i = 0; i < 7; i++) {
      now += 1_000
      client.ws.send('{')
      expect(await client.nextMessage()).toMatchObject({ type: 'error', code: 'invalid-message' })
    }
    now += 1_000
    client.ws.send('{')
    expect(await client.closed).toMatchObject({ code: 1008 })
    expect(replies).toHaveLength(7)
  })

  it.each(['scheduled sweep', 'room capacity sweep'])('notifies all connected members and clears their membership on %s', async trigger => {
    let now = 1_000
    const server = new SyncRelayServer({ now: () => now, maxRoomLifetimeMs: 10_000, maxRooms: 1 })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const url = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`
    const host = await connectClient(url)
    const guest = await connectClient(url)
    for (const client of [host, guest]) {
      client.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION }))
      expect(await client.nextMessage()).toMatchObject({ type: 'welcome' })
    }
    host.ws.send(JSON.stringify({ type: 'create_room', nickname: 'Host' }))
    const created = await host.nextMessage()
    if (created.type !== 'room_joined') throw new Error('expected room_joined')
    guest.ws.send(JSON.stringify({ type: 'join_room', roomCode: created.roomCode, nickname: 'Guest' }))
    expect(await guest.nextMessage()).toMatchObject({ type: 'room_joined' })
    expect(await host.nextMessage()).toMatchObject({ type: 'room_state' })

    now += 10_000
    if (trigger === 'scheduled sweep') {
      server.sweepNow()
    } else {
      const next = await connectClient(url)
      next.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION }))
      expect(await next.nextMessage()).toMatchObject({ type: 'welcome' })
      next.ws.send(JSON.stringify({ type: 'create_room', nickname: 'Next' }))
      expect(await next.nextMessage()).toMatchObject({ type: 'room_joined' })
    }
    for (const client of [host, guest]) {
      expect(await client.nextMessage()).toEqual({ type: 'error', code: 'room-not-found', message: '房间已过期，已退出当前房间' })
      client.ws.send(JSON.stringify({
        type: 'anchor_update',
        anchor: { mediaTimelineEpoch: 'official:1:0', mediaTime: 100, srvWallMs: now, rate: 1, playing: true,
          backMarginSec: 40, forwardMarginSec: 5, calibrated: false, referenceRole: 'official' },
      }))
      expect(await client.nextMessage()).toMatchObject({ type: 'error', code: 'not-in-room' })
    }
  })

  it('drops and terminates backed-up recipients past maxSocketBufferedBytes on fingerprint_response forwarding', async () => {
    const server = new SyncRelayServer({ maxSocketBufferedBytes: 256 })
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)
    const url = `ws://127.0.0.1:${port}${SYNC_WS_PATH}`

    const sender = await connectClient(url)
    const slow = await connectClient(url)
    sender.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    slow.ws.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
    await sender.nextMessage()
    await slow.nextMessage()

    sender.ws.send(JSON.stringify({ type: 'create_room', nickname: 'Sender' }))
    const created = await sender.nextMessage()
    if (created.type !== 'room_joined') throw new Error('expected room_joined')

    slow.ws.send(JSON.stringify({ type: 'join_room', roomCode: created.roomCode, nickname: 'SlowPeer' }))
    const joined = await slow.nextMessage()
    await sender.nextMessage()
    if (joined.type !== 'room_joined') throw new Error('expected room_joined')

    // Simulate a stalled receiver whose server-side WebSocket bufferedAmount exceeds maxSocketBufferedBytes.
    const internalSockets = (server as unknown as { memberSockets: Map<string, { socket: WebSocket }> }).memberSockets
    const slowServerSocket = internalSockets.get(`${created.roomCode}:${joined.memberId}`)!.socket
    Object.defineProperty(slowServerSocket, 'bufferedAmount', { configurable: true, get: () => 1024 })

    sender.ws.send(JSON.stringify({
      type: 'fingerprint_response',
      requestId: 'fp-backpressure',
      toMemberId: joined.memberId,
      ok: true,
      mediaTimelineEpoch: 'official:1:0',
      encoding: 'q8-64x36-deflate',
      payloadBase64: Buffer.from('A'.repeat(2048)).toString('base64'),
      frameCount: 10,
    }))

    // Slow backed-up socket must be terminated instead of buffering unbounded fingerprint payloads.
    const slowClose = await slow.closed
    expect(slowClose.code).toBe(1006)
    sender.ws.close()
  })
})
