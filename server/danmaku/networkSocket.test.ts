import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNetworkSocket } from './networkSocket'
import { installNetworkPolicy, NetworkPolicy, type NetworkContext, type NetworkRoute } from '../networkPolicy'
import { markProxyConnectFailure } from '../proxyDispatcher'

const mocks = vi.hoisted(() => {
  const sockets: Array<{ binaryType?: string; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; fire(type: string, event?: unknown): void }> = []
  const dispatchers: Array<{ destroy: ReturnType<typeof vi.fn> }> = []
  const dispatcher = () => { const value = { destroy: vi.fn(async () => {}) }; dispatchers.push(value); return value }
  return {
    sockets, dispatchers,
    proxy: vi.fn(function (_options: unknown) { return dispatcher() }),
    pinned: vi.fn((_hostname: string, _addresses: readonly string[]) => dispatcher()),
    websocket: vi.fn(function (_url: string, _options: unknown) {
      const listeners = new Map<string, (event: unknown) => void>()
      const socket = { send: vi.fn(), close: vi.fn(), binaryType: '',
        addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener) },
        fire: (type: string, event = {}) => { listeners.get(type)?.(event) },
      }
      sockets.push(socket)
      return socket
    }),
  }
})

vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), WebSocket: mocks.websocket }))
vi.mock('../proxyDispatcher', async importOriginal => ({ ...await importOriginal<typeof import('../proxyDispatcher')>(), createProxyDispatcher: mocks.proxy }))
vi.mock('../safeFetch', async importOriginal => ({ ...await importOriginal<typeof import('../safeFetch')>(), createPinnedDispatcher: mocks.pinned }))

const douyu = 'wss://danmuproxy.douyu.com:8506/'
const huya = 'wss://cdnws.api.huya.com/'
const direct: NetworkContext = { route: async () => ({ kind: 'direct' }) }
const proxied: NetworkContext = { route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }) }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
afterEach(() => { mocks.sockets.length = 0; mocks.dispatchers.length = 0; vi.clearAllMocks() })

describe('platform danmaku network transport', () => {
  it.each(['wss://broadcastlv.chat.bilibili.com/sub', 'wss://broadcastlv.chat.bilibili.com:2245/sub'])
    ('pins approved Bilibili endpoints and adds only the official origin: %s', async url => {
      const resolve = vi.fn(async () => ['8.8.8.8'])
      const socket = createNetworkSocket(url, 'bilibili', { network: direct, resolve })
      await flush()
      expect(resolve).toHaveBeenCalledExactlyOnceWith('broadcastlv.chat.bilibili.com')
      expect(mocks.pinned).toHaveBeenCalledExactlyOnceWith('broadcastlv.chat.bilibili.com', ['8.8.8.8'])
      expect(mocks.websocket).toHaveBeenCalledWith(url, { dispatcher: mocks.dispatchers[0], headers: { Origin: 'https://live.bilibili.com' } })
      socket.close()
      expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
    })

  it.each(['wss://broadcastlv.chat.bilibili.com.evil.invalid/sub', 'wss://broadcastlv.chat.bilibili.com:80/sub',
    'wss://broadcastlv.chat.bilibili.com/sub?token=synthetic', 'wss://broadcastlv.chat.bilibili.com/'])
    ('rejects unapproved Bilibili addresses before routing or DNS: %s', url => {
      const route = vi.fn(direct.route), resolve = vi.fn(async () => ['8.8.8.8'])
      expect(() => createNetworkSocket(url, 'bilibili', { network: { route }, resolve })).toThrow()
      expect(route).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(mocks.websocket).not.toHaveBeenCalled()
    })

  it('rejects caller-provided Bilibili account headers before routing or DNS', () => {
    const route = vi.fn(direct.route), resolve = vi.fn(async () => ['8.8.8.8'])
    expect(() => createNetworkSocket('wss://broadcastlv.chat.bilibili.com/sub', 'bilibili', {
      network: { route }, resolve, headers: { Cookie: 'SESSDATA=synthetic' },
    })).toThrow()
    expect(route).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
    expect(mocks.websocket).not.toHaveBeenCalled()
  })

  it('allows only the Douyin live push endpoint and an anonymous ttwid handshake', async () => {
    const url = 'wss://webcast100-ws-web-lf.douyin.com/webcast/im/push/v2/?room_id=9000000000000000001&signature=synthetic'
    const resolve = vi.fn(async () => ['8.8.8.8'])
    const socket = createNetworkSocket(url, 'douyin', { network: direct, resolve,
      headers: { Cookie: 'ttwid=synthetic', Origin: 'https://live.douyin.com', Referer: 'https://live.douyin.com/', 'User-Agent': 'fixture' } })
    await flush()
    expect(mocks.websocket).toHaveBeenCalledWith(url, { dispatcher: mocks.dispatchers[0],
      headers: { cookie: 'ttwid=synthetic', origin: 'https://live.douyin.com', referer: 'https://live.douyin.com/', 'user-agent': 'fixture' } })
    expect(resolve).toHaveBeenCalledExactlyOnceWith('webcast100-ws-web-lf.douyin.com')
    socket.close()
  })

  it.each([
    'wss://live.douyin.com/webcast/im/push/v2/',
    'wss://webcast100-ws-web-lf.douyin.com.evil.invalid/webcast/im/push/v2/',
    'wss://webcast100-ws-web-lf.douyin.com/other/',
    'wss://webcast100-ws-web-lf.douyin.com:8506/webcast/im/push/v2/',
  ])('rejects an unapproved Douyin socket before network access: %s', url => {
    expect(() => createNetworkSocket(url, 'douyin', { network: direct })).toThrow()
    expect(mocks.websocket).not.toHaveBeenCalled()
  })

  it.each<Record<string, string>>([
    { Cookie: 'sessionid=synthetic' }, { Cookie: 'ttwid=synthetic; sessionid=synthetic' },
    { Authorization: 'Bearer synthetic' }, { Origin: 'https://other.invalid' }, { 'User-Agent': 'bad\r\nheader' },
    { Referer: 'https://other.invalid/' },
  ])('rejects login credentials or arbitrary headers in Douyin socket requests %#', headers => {
    expect(() => createNetworkSocket('wss://webcast100-ws-web-lf.douyin.com/webcast/im/push/v2/', 'douyin', { headers })).toThrow()
    expect(mocks.websocket).not.toHaveBeenCalled()
  })
  it.each([{ platform: 'douyu', url: douyu }, { platform: 'huya', url: huya }] as const)
    ('uses guarded pinned DNS for direct $platform connections', async ({ platform, url }) => {
      const resolve = vi.fn(async () => ['8.8.8.8'])
      const socket = createNetworkSocket(url, platform, { network: direct, resolve })
      await flush()
      expect(resolve).toHaveBeenCalledExactlyOnceWith(new URL(url).hostname)
      expect(mocks.pinned).toHaveBeenCalledExactlyOnceWith(new URL(url).hostname, ['8.8.8.8'])
      expect(mocks.proxy).not.toHaveBeenCalled()
      expect(mocks.websocket).toHaveBeenCalledWith(url, { dispatcher: mocks.dispatchers[0] })
      socket.close()
      expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
    })

  it('uses HTTP proxy without local target DNS and retains certificate checks', async () => {
    const resolve = vi.fn(async () => { throw new Error('must not resolve locally') })
    const socket = createNetworkSocket(douyu, 'douyu', { network: proxied, resolve })
    await flush()
    expect(resolve).not.toHaveBeenCalled()
    expect(mocks.pinned).not.toHaveBeenCalled()
    expect(mocks.proxy).toHaveBeenCalledExactlyOnceWith({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }, 15_000)
    socket.close()
  })

  it('captures each connection policy and reads changed domestic settings for the next connection', async () => {
    let mode: 'direct' | 'system' = 'direct'
    const resolveProxy = vi.fn(async () => 'PROXY 127.0.0.1:7890')
    installNetworkPolicy(new NetworkPolicy(resolveProxy, () => mode))
    const first = createNetworkSocket(huya, 'huya', { resolve: async () => ['8.8.8.8'] })
    mode = 'system'
    await flush()
    expect(mocks.proxy).not.toHaveBeenCalled()
    expect(resolveProxy).not.toHaveBeenCalled()
    const second = createNetworkSocket(huya, 'huya', { resolve: async () => { throw new Error('local DNS forbidden in proxy branch') } })
    await flush()
    expect(resolveProxy).toHaveBeenCalledWith(huya)
    expect(mocks.proxy).toHaveBeenCalledOnce()
    first.close(); second.close()
  })

  it.each([
    'wss://outside.example:8506/', 'ws://danmuproxy.douyu.com:8506/', 'wss://danmuproxy.douyu.com/',
    'wss://user:password@danmuproxy.douyu.com:8506/', 'wss://danmuproxy.douyu.com:8506/?cookie=secret',
    'wss://danmuproxy.douyu.com:8506/unexpected', 'wss://cdnws.api.huya.com/',
  ])('rejects unexpected endpoints before proxy resolution: %s', url => {
    const route = vi.fn(async (): Promise<NetworkRoute> => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890' }))
    expect(() => createNetworkSocket(url, 'douyu', { network: { route } })).toThrow('弹幕连接地址不在允许范围内')
    expect(route).not.toHaveBeenCalled()
    expect(mocks.websocket).not.toHaveBeenCalled()
  })

  it('rejects invalid direct DNS results before transport creation', async () => {
    const error = vi.fn()
    const socket = createNetworkSocket(douyu, 'douyu', { network: direct, resolve: async () => ['not-an-ip'] })
    socket.addEventListener('error', error)
    await flush()
    expect(error).toHaveBeenCalledWith({ message: '弹幕网络连接失败，请检查出网设置' })
    expect(mocks.websocket).not.toHaveBeenCalled()
  })

  it('buffers listener registration and binaryType, forwards frames and releases on close', async () => {
    const socket = createNetworkSocket(huya, 'huya', { network: proxied })
    const open = vi.fn(), message = vi.fn(), close = vi.fn()
    socket.addEventListener('open', open)
    socket.addEventListener('message', message)
    socket.addEventListener('close', close)
    socket.binaryType = 'blob'
    expect(() => socket.send(new Uint8Array())).toThrow('弹幕连接尚未就绪')
    await flush()
    const transport = mocks.sockets[0]!
    expect(transport.binaryType).toBe('blob')
    transport.fire('open')
    const data = new Uint8Array([1, 2, 3])
    transport.fire('message', { data })
    socket.send(data)
    expect(open).toHaveBeenCalledOnce()
    expect(message).toHaveBeenCalledWith({ data })
    expect(transport.send).toHaveBeenCalledWith(data)
    transport.fire('close', { code: 1000, wasClean: true, reason: 'cookie=private signed?token=private' })
    expect(close).toHaveBeenCalledWith({ code: 1000, wasClean: true, reason: '弹幕连接已断开' })
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
    socket.close()
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
  })

  it('cancels pending routing and DNS before opening a transport', async () => {
    let finishRoute!: (route: NetworkRoute) => void
    const resolve = vi.fn(async () => ['8.8.8.8'])
    const socket = createNetworkSocket(douyu, 'douyu', { network: { route: () => new Promise(yes => { finishRoute = yes }) }, resolve })
    socket.close()
    finishRoute({ kind: 'direct' })
    await flush()
    expect(resolve).not.toHaveBeenCalled()
    expect(mocks.websocket).not.toHaveBeenCalled()
    let finishDns!: (value: string[]) => void
    const duringDns = createNetworkSocket(douyu, 'douyu', { network: direct, resolve: () => new Promise(yes => { finishDns = yes }) })
    await flush()
    duringDns.close()
    finishDns(['8.8.8.8'])
    await flush()
    expect(mocks.websocket).not.toHaveBeenCalled()
  })

  it('masks proxy and TLS errors and releases the dispatcher once', async () => {
    const socket = createNetworkSocket(douyu, 'douyu', { network: proxied })
    const error = vi.fn(), close = vi.fn()
    socket.addEventListener('error', error)
    socket.addEventListener('close', close)
    await flush()
    mocks.sockets[0]!.fire('error', { message: 'certificate cookie=private https://signed.invalid/?token=private' })
    mocks.sockets[0]!.fire('close', { reason: 'private' })
    await flush()
    expect(error).toHaveBeenCalledExactlyOnceWith({ message: '弹幕网络连接失败，请检查出网设置' })
    expect(close).toHaveBeenCalledOnce()
    expect(JSON.stringify([error.mock.calls, close.mock.calls])).not.toContain('private')
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
  })

  it('uses SOCKS5 remote target DNS and falls through declared unsupported candidates only', async () => {
    const resolve = vi.fn(async () => { throw new Error('local DNS forbidden') })
    const socket = createNetworkSocket(huya, 'huya', { resolve, network: { route: async () => ({
      kind: 'unsupported', reason: 'socks4-unsupported', alternatives: [{ kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080' }],
    }) } })
    await flush()
    expect(resolve).not.toHaveBeenCalled()
    expect(mocks.proxy).toHaveBeenCalledWith({ kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080' }, 15_000)
    socket.close()
  })

  it('tries the next PAC candidate only for a proven proxy connection failure before open', async () => {
    const socket = createNetworkSocket(huya, 'huya', { resolve: async () => ['8.8.8.8'], network: { route: async () => ({
      kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080', alternatives: [{ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }, { kind: 'direct' }],
    }) } })
    const open = vi.fn(), error = vi.fn()
    socket.addEventListener('open', open); socket.addEventListener('error', error)
    await flush()
    mocks.sockets[0]!.fire('error', { error: markProxyConnectFailure(Object.assign(new Error('代理连接失败.'), { code: 'ECONNREFUSED' })) })
    await flush()
    expect(mocks.proxy.mock.calls.map(call => (call[0] as NetworkRoute).kind)).toEqual(['socks5', 'http'])
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
    mocks.sockets[1]!.fire('open')
    expect(open).toHaveBeenCalledOnce()
    expect(error).not.toHaveBeenCalled()
    expect(mocks.pinned).not.toHaveBeenCalled()
    socket.close()
    expect(mocks.dispatchers[1]!.destroy).toHaveBeenCalledOnce()
  })

  it.each(['CERT_HAS_EXPIRED', 'UND_ERR_SOCKS5_AUTH_FAILED', 'UND_ERR_SOCKET'])
    ('does not bypass a proxy on %s even with an explicit DIRECT alternative', async code => {
      const socket = createNetworkSocket(huya, 'huya', { resolve: async () => ['8.8.8.8'], network: { route: async () => ({
        kind: 'http', proxyUrl: 'http://127.0.0.1:7890/', alternatives: [{ kind: 'direct' }],
      }) } })
      const error = vi.fn(); socket.addEventListener('error', error)
      await flush()
      mocks.sockets[0]!.fire('error', { error: Object.assign(new Error('private diagnostic'), { code }) })
      await flush()
      expect(mocks.websocket).toHaveBeenCalledOnce()
      expect(mocks.pinned).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledOnce()
    })

  it('does not reconnect through another candidate after a WebSocket has opened', async () => {
    const socket = createNetworkSocket(huya, 'huya', { network: { route: async () => ({
      kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080', alternatives: [{ kind: 'direct' }],
    }) } })
    await flush()
    mocks.sockets[0]!.fire('open')
    mocks.sockets[0]!.fire('error', { error: markProxyConnectFailure(new Error('fixture')) })
    await flush()
    expect(mocks.websocket).toHaveBeenCalledOnce()
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
    socket.close()
  })

  it('bounds pending routing and opening, and cancels every pending dispatcher once', async () => {
    const routing = createNetworkSocket(huya, 'huya', { timeoutMs: 20, network: { route: () => new Promise(() => {}) } })
    const routingError = vi.fn(); routing.addEventListener('error', routingError)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(routingError).toHaveBeenCalledOnce()
    expect(mocks.websocket).not.toHaveBeenCalled()
    const opening = createNetworkSocket(huya, 'huya', { timeoutMs: 20, network: proxied })
    const openingError = vi.fn(); opening.addEventListener('error', openingError)
    await vi.waitFor(() => expect(openingError).toHaveBeenCalledOnce())
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
    routing.close(); opening.close()
    expect(mocks.dispatchers[0]!.destroy).toHaveBeenCalledOnce()
  })

  it('reports unsupported-only proxy policy without opening a direct connection', async () => {
    const socket = createNetworkSocket(huya, 'huya', { network: { route: async () => ({ kind: 'unsupported', reason: 'socks4-unsupported' }) } })
    const error = vi.fn(); socket.addEventListener('error', error)
    await flush()
    expect(error).toHaveBeenCalledOnce()
    expect(mocks.websocket).not.toHaveBeenCalled()
    expect(mocks.pinned).not.toHaveBeenCalled()
  })

  it('forwards named WebSocket limits to direct and proxy dispatchers without clobbering allowH2 and rejects invalid bounds', async () => {
    const resolve = vi.fn(async () => ['8.8.8.8'])
    const directSocket = createNetworkSocket(huya, 'huya', {
      network: direct,
      resolve,
      timeoutMs: 8_000,
      webSocket: { maxPayloadSize: 262_144, maxFragments: 64 },
    })
    await flush()
    expect(mocks.pinned).toHaveBeenCalledExactlyOnceWith('cdnws.api.huya.com', ['8.8.8.8'], {
      timeoutMs: 8_000,
      webSocket: { maxPayloadSize: 262_144, maxFragments: 64 },
    })
    directSocket.close()

    const proxySocket = createNetworkSocket(huya, 'huya', {
      network: proxied,
      timeoutMs: 8_000,
      webSocket: { maxPayloadSize: 262_144, maxFragments: 64 },
    })
    await flush()
    expect(mocks.proxy).toHaveBeenCalledExactlyOnceWith(
      { kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' },
      8_000,
      { webSocket: { maxPayloadSize: 262_144, maxFragments: 64 } },
    )
    proxySocket.close()

    for (const bad of [{ maxPayloadSize: 0 }, { maxPayloadSize: -1 }, { maxFragments: 1.5 }, { maxFragments: Number.NaN }]) {
      expect(() => createNetworkSocket(huya, 'huya', { network: direct, webSocket: bad })).toThrow()
    }
  })
})
