import { afterEach, describe, expect, it } from 'vitest'
import { SyncRelayServer } from '../../sync-relay/server'
import { SYNC_PROTOCOL_VERSION, SYNC_WS_PATH } from '../../sync-relay/protocol'
import { createPeerSyncSocket, DEFAULT_SYNC_RELAY_URL, resolveSyncRelayEndpoint } from './syncSocket'

describe('syncSocket', () => {
  const servers: SyncRelayServer[] = []

  afterEach(async () => {
    while (servers.length) await servers.pop()!.dispose()
  })

  it('validates environment overrides strictly and blocks non-loopback WS under offlineE2e', () => {
    expect(resolveSyncRelayEndpoint(undefined)).toBe('wss://friend.fy1ng.cn/v1/sync')
    expect(resolveSyncRelayEndpoint('wss://custom.example.com')).toBe('wss://custom.example.com/v1/sync')
    expect(resolveSyncRelayEndpoint('wss://custom.example.com/v1/sync')).toBe('wss://custom.example.com/v1/sync')
    expect(resolveSyncRelayEndpoint('ws://127.0.0.1:5082')).toBe('ws://127.0.0.1:5082/v1/sync')
    // Non-loopback ws:// or arbitrary path or credentials fall back to default.
    expect(resolveSyncRelayEndpoint('ws://evil.example.com:5082/v1/sync')).toBe(DEFAULT_SYNC_RELAY_URL)
    expect(resolveSyncRelayEndpoint('wss://user:pass@custom.example.com/v1/sync')).toBe(DEFAULT_SYNC_RELAY_URL)
    expect(resolveSyncRelayEndpoint('wss://custom.example.com/other')).toBe(DEFAULT_SYNC_RELAY_URL)

    expect(() => createPeerSyncSocket('wss://friend.fy1ng.cn/v1/sync', { offlineE2e: true })).toThrow('离线测试')
    expect(() => createPeerSyncSocket('ws://example.com:5082/v1/sync')).toThrow('仅支持加密连接')
  })

  it('allows loopback relay connections under offlineE2e and exchanges messages', async () => {
    const server = new SyncRelayServer()
    servers.push(server)
    const { port } = await server.start('127.0.0.1', 0)

    const socket = createPeerSyncSocket(`ws://127.0.0.1:${port}${SYNC_WS_PATH}`, { offlineE2e: true })
    const welcome = await new Promise<string>((resolve, reject) => {
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ type: 'hello', protocolVersion: SYNC_PROTOCOL_VERSION, appVersion: '0.6.1' }))
      })
      socket.addEventListener('message', event => resolve(String(event.data)))
      socket.addEventListener('error', event => reject(new Error(event.message)))
    })
    expect(JSON.parse(welcome).type).toBe('welcome')
    socket.close()
  })
})
