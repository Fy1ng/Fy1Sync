import { afterEach, describe, expect, it } from 'vitest'
import { SyncRelayServer } from '../sync-relay/server'
import { SYNC_WS_PATH } from '../sync-relay/protocol'
import { PeerSyncService, type PeerSyncFeatureEventData } from './peerSyncService'

describe('PeerSyncService', () => {
  const servers: SyncRelayServer[] = []
  const services: PeerSyncService[] = []

  afterEach(async () => {
    while (services.length) services.pop()!.dispose()
    while (servers.length) await servers.pop()!.dispose()
  })

  it('connects to loopback relay under offlineE2e, validates outbound messages, and relays clock_ping/pong', async () => {
    const server = new SyncRelayServer()
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)

    const events: PeerSyncFeatureEventData[] = []
    const svc = new PeerSyncService({
      appVersion: '0.6.1',
      endpoint: `ws://127.0.0.1:${port}${SYNC_WS_PATH}`,
      offlineE2e: true,
      onEvent: event => events.push(event),
    })
    services.push(svc)

    const connected = await svc.connect()
    expect(connected.state).toBe('connected')

    // Rejects invalid outbound payloads.
    expect(svc.send({ type: 'unknown' }).sent).toBe(false)
    expect(svc.send({ type: 'hello', protocolVersion: 1, appVersion: '0.6.1' }).sent).toBe(false)

    // Forwards valid clock_ping and receives clock_pong.
    expect(svc.send({ type: 'clock_ping', seq: 42 }).sent).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 40))
    const pong = events.find(e => e.kind === 'message' && e.message.type === 'clock_pong')
    expect(pong).toBeDefined()

    svc.disconnect()
    expect(svc.status().state).toBe('disconnected')
  })

  it('blocks non-loopback endpoint when offlineE2e is enabled', async () => {
    const svc = new PeerSyncService({
      appVersion: '0.6.1',
      endpoint: 'wss://sync.fy1ng.cn/v1/sync',
      offlineE2e: true,
    })
    services.push(svc)
    const result = await svc.connect()
    expect(result.state).toBe('error')
    expect(result.error).toContain('离线测试')
  })
})
