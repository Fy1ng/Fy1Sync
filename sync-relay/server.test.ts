import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { SYNC_CLOSE_PROTOCOL_UNSUPPORTED, SYNC_PROTOCOL_VERSION, SYNC_WS_PATH, type ServerToClientMessage } from './protocol'
import { SyncRelayServer } from './server'

function connectClient(url: string): Promise<{
  ws: WebSocket
  nextMessage: () => Promise<ServerToClientMessage>
  closed: Promise<{ code: number; reason: string }>
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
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
    expect((await a.nextMessage()).type).toBe('welcome')
    expect((await b.nextMessage()).type).toBe('welcome')

    a.ws.send(JSON.stringify({ type: 'clock_ping', seq: 7 }))
    const pong = await a.nextMessage()
    expect(pong.type).toBe('clock_pong')
    if (pong.type === 'clock_pong') expect(pong.seq).toBe(7)

    a.ws.send(JSON.stringify({ type: 'create_room', nickname: 'Alice' }))
    const created = await a.nextMessage()
    expect(created.type).toBe('room_joined')
    if (created.type !== 'room_joined') return

    b.ws.send(JSON.stringify({ type: 'join_room', roomCode: created.roomCode, nickname: 'Bob' }))
    const joined = await b.nextMessage()
    const stateForA = await a.nextMessage()
    expect(joined.type).toBe('room_joined')
    expect(stateForA.type).toBe('room_state')
    if (joined.type !== 'room_joined') return

    // On-demand fingerprint request/response routed directly between members.
    b.ws.send(JSON.stringify({ type: 'request_fingerprint', requestId: 'req-1', targetMemberId: created.memberId, maxSeconds: 20 }))
    const fpReq = await a.nextMessage()
    expect(fpReq).toEqual({ type: 'fingerprint_request', requestId: 'req-1', fromMemberId: joined.memberId, maxSeconds: 20 })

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
      expect(fpRes.ok).toBe(true)
      expect(fpRes.frameCount).toBe(10)
    }

    // Only host can send room_command.
    b.ws.send(JSON.stringify({ type: 'room_command', commandId: 'cmd-deny', kind: 'advance-all', deltaSeconds: 5 }))
    const denied = await b.nextMessage()
    expect(denied.type).toBe('error')
    if (denied.type === 'error') expect(denied.code).toBe('not-host')

    a.ws.send(JSON.stringify({ type: 'room_command', commandId: 'cmd-ok', kind: 'advance-all', deltaSeconds: 5 }))
    const cmdA = await a.nextMessage()
    const cmdB = await b.nextMessage()
    expect(cmdA.type).toBe('room_command')
    expect(cmdB.type).toBe('room_command')

    a.ws.close()
    b.ws.close()
  })
})
