import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import { createDesktopService, type DesktopService } from '../server/api'
import { BilibiliDanmakuSender } from '../plugins/platform-bilibili/src/backend/danmakuSender'
import { HuyaRoomClient } from '../plugins/platform-huya/src/backend/danmakuClient'
import { PluginAuthBridge } from './plugins/authBridge'
import { PluginNetworkBridge } from './plugins/networkBridge'
import { createStubPlatformHost } from './plugins/testPluginHost'
import type { ProxyConfig } from '../server/config'
import { installIpcHandlers, trustedSender, type IpcHandlerOptions } from './ipc'
import type { FeatureEvent } from './featureContracts'
import { CONTENT_SECURITY_POLICY, allowsAppPermission, isAppDocument, isAppOrigin } from './security'
import type { BufferState } from './bufferManager'
import type { DouyuTasksSnapshot } from '../server/douyu/types'
import { PipManager } from './pipManager'

function windowFixture(id = 1, url = 'app://app/') {
  return Object.assign(new EventEmitter(), { id, mainFrame: { url }, isDestroyed: () => false, send: vi.fn() }) as unknown as WebContents
}
function eventFor(contents: WebContents) { return { sender: contents, senderFrame: contents.mainFrame } as IpcMainInvokeEvent }
function fixture(options: IpcHandlerOptions = {}) {
  const contents = windowFixture()
  const event = { sender: contents, senderFrame: contents.mainFrame } as IpcMainInvokeEvent
  const handlers = new Map<string, (...args: any[]) => any>()
  const ipc = { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) } as unknown as IpcMain
  const release = vi.fn()
  const subscribe = vi.fn((_room: string, subscriber: { write: (event: string, data: unknown) => void }) => {
    subscriber.write('state', { state: 'connecting' })
    return release
  })
  let bufferListener: ((state: BufferState) => void) | undefined
  const bufferRelease = vi.fn()
  let taskListener: ((state: DouyuTasksSnapshot) => void) | undefined
  const taskRelease = vi.fn()
  let featureListener: ((event: FeatureEvent) => void) | undefined
  const featureRelease = vi.fn()
  const setRoom = vi.fn()
  const resolveRoom = vi.fn(async (room: string) => ({ ok: true, identity: { room, inputRoom: room } }))
  const resolveHuyaRoom = vi.fn(async (room: string) => ({ room: room === 'kpl' ? '660002' : room, presenterUid: 42n, topSid: 43n, subSid: 44n }))
  const reconnect = vi.fn(() => true)
  const service = { resolveDouyuRoom: resolveRoom, resolveHuyaRoom, invoke: vi.fn(async () => ({ ok: true, value: {} })), relay: { subscribe, reconnectRoom: reconnect, stateOf: () => 'connected' }, dispose: vi.fn(),
    subscribeBuffer: (listener: (state: BufferState) => void) => { bufferListener = listener; return bufferRelease },
    subscribeDouyuTasks: (listener: (state: DouyuTasksSnapshot) => void) => { taskListener = listener; return taskRelease },
    subscribeFeatures: (listener: (event: FeatureEvent) => void) => { featureListener = listener; return featureRelease },
    setDouyuRoom: setRoom,
  } as unknown as DesktopService
  const installed = installIpcHandlers(ipc, contents, service, options)
  return { resolveRoom, resolveHuyaRoom, contents, event, handlers, release, subscribe, reconnect, service, installed,
    bufferRelease, emitBuffer: (state: BufferState) => bufferListener?.(state),
    taskRelease, setRoom, emitTasks: (state: DouyuTasksSnapshot) => taskListener?.(state),
    featureRelease, emitFeatures: (event: FeatureEvent) => featureListener?.(event),
    callFrom: (window: WebContents, channel: string, ...args: unknown[]) => handlers.get('stream-syncer:' + channel)!(eventFor(window), ...args),
    call: (channel: string, ...args: unknown[]) => handlers.get('stream-syncer:' + channel)!(event, ...args),
  }
}

describe('app origin and document boundary', async () => {
  it('canonicalizes Bilibili subscriptions without granting the Douyu task room', async () => {
    const select = vi.fn()
    const resolveBilibiliRoom = vi.fn(async () => '21452505')
    const fixtureState = fixture({ resolveBilibiliRoom, onMainRoomChanged: select })
    try {
      await fixtureState.call('subscribe', '8888', '1')
      expect(await fixtureState.call('subscribe', 'bilibili:25', '2')).toEqual({
        ok: true, value: { ok: true, room: 'bilibili:21452505' },
      })
      expect(resolveBilibiliRoom).toHaveBeenCalledWith('25')
      expect(fixtureState.subscribe).toHaveBeenLastCalledWith('bilibili:21452505', expect.any(Object))
      expect(select).toHaveBeenLastCalledWith('bilibili:21452505')
      expect(fixtureState.setRoom).toHaveBeenLastCalledWith(null)
      await fixtureState.call('unsubscribe', '2')
      expect(select).toHaveBeenLastCalledWith('8888')
    } finally { fixtureState.installed.dispose() }
  })

  it('requires the latest connected main-window Douyin subscription and revokes send permission on room changes', async () => {
    const f = fixture(), input = { room:'douyin:100', expectedUid:'12345', text:'测试' }
    expect(await f.call('invoke','sendDouyinMessage',input)).toMatchObject({ code:'room-not-subscribed' })
    expect(f.service.invoke).not.toHaveBeenCalled()
    await f.call('subscribe','douyin:100','1')
    expect(await f.call('invoke','sendDouyinMessage',input)).toMatchObject({ ok:true })
    const context = vi.mocked(f.service.invoke).mock.calls[0]![2]!
    expect(context.isCurrent?.()).toBe(true)
    await f.call('subscribe','douyin:200','2')
    // An older surviving subscription must not permit a stale composer to write.
    expect(context.isCurrent?.()).toBe(false)
    expect(await f.call('invoke','sendDouyinMessage',input)).toMatchObject({ code:'room-not-subscribed' })
    const next = { ...input, room:'douyin:200' }
    expect(await f.call('invoke','sendDouyinMessage',next)).toMatchObject({ ok:true })
    const current = vi.mocked(f.service.invoke).mock.calls.at(-1)![2]!
    f.contents.emit('did-start-navigation',{},'https://example.com/',false,true)
    expect(current.isCurrent?.()).toBe(false)
    f.installed.dispose()
  })
  it('rejects a disconnected or additional window before invoking the Douyin sender', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents:[extra],allowMethod:() => true,allowRoom:() => true })
    const input = { room:'douyin:100',expectedUid:'12345',text:'测试' }
    await f.callFrom(extra,'subscribe','douyin:100','1')
    expect(await f.callFrom(extra,'invoke','sendDouyinMessage',input)).toMatchObject({ code:'room-not-subscribed' })
    await f.call('subscribe','douyin:100','2')
    vi.spyOn(f.service.relay,'stateOf').mockReturnValue('reconnecting')
    expect(await f.call('invoke','sendDouyinMessage',input)).toMatchObject({ code:'room-not-subscribed' })
    expect(f.service.invoke).not.toHaveBeenCalled()
    f.installed.dispose()
  })
  it('enforces the shared main-window connected-room guard for sendPlatformMessage on Bilibili rooms', async () => {
    const extra = windowFixture(2)
    const resolveBilibiliRoom = vi.fn(async (room: string) => room === '6' ? '600001' : room)
    const f = fixture({ extraContents: [extra], allowMethod: () => true, allowRoom: () => true, resolveBilibiliRoom })
    const input = { room: 'bilibili:600001', expectedUid: '42001', text: '测试弹幕' }
    expect(await f.call('invoke', 'sendPlatformMessage', input)).toMatchObject({ code: 'room-not-subscribed' })
    expect(await f.call('invoke', 'sendPlatformMessage', { ...input, room: 'huya:123' })).toMatchObject({ code: 'invalid-arguments' })
    await f.callFrom(extra, 'subscribe', 'bilibili:6', '1')
    expect(await f.callFrom(extra, 'invoke', 'sendPlatformMessage', input)).toMatchObject({ code: 'room-not-subscribed' })
    await f.call('subscribe', 'bilibili:6', '2')
    expect(await f.call('invoke', 'sendPlatformMessage', input)).toMatchObject({ ok: true })
    const context = vi.mocked(f.service.invoke).mock.calls[0]![2]!
    expect(context.isCurrent?.()).toBe(true)
    vi.spyOn(f.service.relay, 'stateOf').mockReturnValueOnce('reconnecting')
    expect(await f.call('invoke', 'sendPlatformMessage', input)).toMatchObject({ code: 'room-not-subscribed' })
    await f.call('subscribe', 'bilibili:600002', '3')
    expect(context.isCurrent?.()).toBe(false)
    expect(context.signal?.aborted).toBe(true)
    expect(await f.call('invoke', 'sendPlatformMessage', input)).toMatchObject({ code: 'room-not-subscribed' })
    await f.call('unsubscribe', '3')
    expect(context.isCurrent?.()).toBe(false)
    expect(await f.call('invoke', 'sendPlatformMessage', input)).toMatchObject({ ok: true })
    const nextContext = vi.mocked(f.service.invoke).mock.calls.at(-1)![2]!
    expect(nextContext.signal?.aborted).toBe(false)
    f.contents.emit('destroyed')
    expect(nextContext.signal?.aborted).toBe(true)
    f.installed.dispose()
  })

  it.each([
    ['proxy', 'switch'],
    ['proxy', 'unsubscribe'],
    ['DNS', 'switch'],
    ['DNS', 'unsubscribe'],
  ] as const)('never starts the Bilibili POST when %s lookup is pending on %s', async (stage, action) => {
    let enterLookup!: () => void
    let releaseLookup!: () => void
    let releaseRoom!: (room: string) => void
    const entered = new Promise<void>(resolve => { enterLookup = resolve })
    const lookup = new Promise<void>(resolve => { releaseLookup = resolve })
    const roomLookup = new Promise<string>(resolve => { releaseRoom = resolve })
    const f = fixture({ resolveBilibiliRoom: async room => room === '600002' ? roomLookup : room })
    const proxy: ProxyConfig = {
      enabled: true, hosts: [], allowNonStandardPorts: false, maxRedirects: 0, requestTimeoutMs: 1000,
    }
    const post = vi.fn(() => Response.json({ code: 0, data: {} }))
    const authBridge = new PluginAuthBridge({
      offlineAuthHandler: {
        getStatus: () => ({ platform: 'bilibili', loggedIn: true, busy: false, revision: 'rev-1', accountEpoch: 1, uid: '42001' }),
        getRevisionSync: () => ({ revision: 'rev-1', busy: false }),
        getCookieHeader: async () => 'SESSDATA=synthetic; DedeUserID=42001; bili_jct=synthetic-csrf',
      },
    })
    const networkBridge = new PluginNetworkBridge({
      proxy,
      authBridge,
      network: () => ({ route: async url => {
        if (stage === 'proxy' && url.endsWith('/msg/send')) {
          enterLookup()
          await lookup
        }
        return { kind: 'direct' }
      } }),
      resolve: async host => {
        if (stage === 'DNS' && host === 'api.live.bilibili.com') {
          enterLookup()
          await lookup
        }
        return ['93.184.216.34']
      },
      fetchImpl: async (_url, init) => init?.method === 'POST' ? post()
        : Response.json({ code: 0, data: { isLogin: true, mid: 42001 } }),
    })
    const ownerKey = 'test.bilibili-ipc:1'
    const sender = new BilibiliDanmakuSender({
      net: {
        request(input, signal) {
          const reqId = signal ? `bili-ipc-${Math.random().toString(36).slice(2)}` : undefined
          const onAbort = reqId ? () => networkBridge.abortRequest(ownerKey, reqId) : undefined
          if (signal && onAbort) {
            if (signal.aborted) return Promise.reject(Object.assign(new Error('请求已取消'), { code: 'aborted', dispatched: false }))
            signal.addEventListener('abort', onAbort, { once: true })
          }
          return networkBridge.request(ownerKey, 1, {
            ...input,
            ...(reqId ? { requestId: reqId } : {}),
          }).finally(() => {
            if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          })
        },
      },
      auth: {
        getStatus: platform => authBridge.getStatus(platform),
        getCookieHeader: (platform, url, options) => authBridge.getCookieHeader(platform, url, options),
        getAuthorization: (platform, url) => authBridge.getAuthorization(platform, url),
        getPlatformCredentials: <T = unknown>(platform: string, scope?: string) =>
          authBridge.getPlatformCredentials(platform, scope) as Promise<T | null>,
      },
    })
    const platformHost = createStubPlatformHost({
      bilibili: {
        danmakuSend: {
          getState: (req, signal) => sender.getState(req, signal),
          send: (req, signal) => sender.send(req, signal),
        },
      },
    }, { networkBridge })
    const desktop = createDesktopService({ proxy, platformHost, dataDir: '', registerMedia: vi.fn() })
    vi.mocked(f.service.invoke).mockImplementation(desktop.invoke)
    try {
      await f.call('subscribe', 'bilibili:600001', '1')
      const send = f.call('invoke', 'sendPlatformMessage', { room: 'bilibili:600001', expectedUid: '42001', text: '测试弹幕' })
      await entered
      const transition = action === 'switch'
        ? f.call('subscribe', 'bilibili:600002', '2')
        : f.call('unsubscribe', '1')
      expect(vi.mocked(f.service.invoke).mock.calls[0]![2]?.signal?.aborted).toBe(true)
      await expect(send).resolves.toMatchObject({
        ok: true, value: { status: 'failed', message: expect.stringContaining('未发送弹幕'), nextAllowedAt: null },
      })
      releaseRoom('600002')
      await transition
      releaseLookup()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(post).not.toHaveBeenCalled()
    } finally {
      releaseRoom('600002')
      releaseLookup()
      sender.dispose()
      desktop.dispose()
      platformHost.dispose()
      networkBridge.dispose()
      authBridge.dispose()
      f.installed.dispose()
    }
  })

  it('releases playback observations on main-frame navigation and registered-window destruction', () => {
    const released = vi.fn()
    const f = fixture({ onWindowReleased: released })
    f.contents.emit('did-start-navigation', {}, 'app://app/', false, true)
    expect(released).toHaveBeenCalledWith(1)
    const extra = windowFixture(2)
    f.installed.registerWindow(extra)
    extra.emit('destroyed')
    expect(released).toHaveBeenCalledWith(2)
    f.installed.dispose()
  })

  it.each(['fullscreen', 'clipboard-sanitized-write'])('allows %s only for the trusted main application document', (permission) => {
    const context = { trustedWindow: true, documentUrl: 'app://app/', requestingUrl: 'app://app/', requestingOrigin: 'app://app', isMainFrame: true }
    expect(allowsAppPermission(permission, context)).toBe(true)
    for (const rejected of ['media', 'geolocation', 'notifications', 'clipboard-read', 'deprecated-sync-clipboard-read', 'clipboard-write', 'automatic-fullscreen', 'unknown']) {
      expect(allowsAppPermission(rejected, context)).toBe(false)
    }
    for (const overrides of [
      { trustedWindow: false }, { isMainFrame: false }, { isMainFrame: undefined },
      { documentUrl: 'https://example.com/' }, { requestingUrl: 'app://app/media/id' },
      { requestingUrl: 'https://example.com/' }, { requestingUrl: undefined },
      { requestingOrigin: 'https://example.com' },
    ]) expect(allowsAppPermission(permission, { ...context, ...overrides })).toBe(false)
  })
  it('trusts only the fixed privileged origin', async () => {
    expect(isAppOrigin('app://app/assets/app.js')).toBe(true)
    for (const raw of ['https://app/', 'app://evil/', 'app://app.evil/', 'app://app:80/', 'app://user@app/', 'file:///index.html', 'invalid']) expect(isAppOrigin(raw)).toBe(false)
  })
  it('permits only app document routes to receive IPC', async () => {
    for (const raw of ['app://app/', 'app://app/index.html', 'app://app/pip', 'app://app/pip/', 'app://app/start', 'app://app/start/', 'app://app/player', 'app://app/player/']) expect(isAppDocument(raw)).toBe(true)
    for (const raw of ['app://app/admin', 'app://app/admin/', 'app://app/media/id', 'app://app/assets/app.js', 'app://app/api/health', 'https://example.com/']) expect(isAppDocument(raw)).toBe(false)
  })
  it('supports dual primary start/player windows while scoping workspace commands and task rooms to player', async () => {
    const start = windowFixture(10, 'app://app/start')
    const player = windowFixture(11, 'app://app/player')
    const pip = windowFixture(12, 'app://app/pip')
    const closeIdleRoom = vi.fn()
    const f = fixture()
    ;(f.service.relay as unknown as { closeIdleRoom: typeof closeIdleRoom }).closeIdleRoom = closeIdleRoom
    f.installed.registerWindow(start, { role: 'start' })
    f.installed.registerWindow(player, { role: 'player' })
    f.installed.registerWindow(pip)

    // Both start and player receive ordinary feature events; only player receives workspace-command.
    f.emitFeatures({ topic: 'workspace', data: { mode: 'split' } })
    expect(start.send).toHaveBeenCalledWith('stream-syncer:features', { topic: 'workspace', data: { mode: 'split' } })
    expect(player.send).toHaveBeenCalledWith('stream-syncer:features', { topic: 'workspace', data: { mode: 'split' } })
    expect(pip.send).not.toHaveBeenCalled()

    vi.mocked(start.send).mockClear()
    vi.mocked(player.send).mockClear()
    f.emitFeatures({ topic: 'workspace-command', data: { id: '1', action: { kind: 'open-player' } } })
    expect(player.send).toHaveBeenCalledWith('stream-syncer:features', { topic: 'workspace-command', data: { id: '1', action: { kind: 'open-player' } } })
    expect(start.send).not.toHaveBeenCalled()

    // Start Menu cannot invoke playback-owning methods or open/close danmaku subscriptions.
    for (const method of ['resolve', 'switchQuality', 'stopBuffer', 'openStreamSession', 'openEnhancedPip', 'beginGifRecording', 'sendDouyinMessage', 'activateDouyuRoom']) {
      expect(await f.callFrom(start, 'invoke', method, {})).toMatchObject({ ok: false, code: 'forbidden' })
    }
    expect(await f.callFrom(start, 'subscribe', 'douyin:100', '1')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await f.callFrom(start, 'unsubscribe', '1')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await f.callFrom(start, 'invoke', 'health', undefined)).toMatchObject({ ok: true })
    expect(await f.callFrom(start, 'invoke', 'setCaptureEnabled', { enabled: true })).toMatchObject({ ok: true })

    for (const method of [
      'getCastState', 'scanCastDevices', 'startCast', 'pushCastDevice', 'reportCastAnchor', 'stopCast',
      'getCastFirewallStatus', 'allowCastFirewall', 'removeCastFirewall',
      'peerSyncConnect', 'peerSyncDisconnect', 'peerSyncSend', 'peerSyncStatus', 'getBilibiliEmoteCatalog',
    ]) {
      expect(await f.callFrom(start, 'invoke', method, undefined)).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.callFrom(player, 'invoke', method, undefined)).toMatchObject({ ok: true })
    }
    for (const method of ['reorderSavedRooms', 'setSavedRoomNotify', 'setSavedRoomsPanelOpen']) {
      expect(await f.callFrom(start, 'invoke', method, undefined)).toMatchObject({ ok: true })
      expect(await f.callFrom(player, 'invoke', method, undefined)).toMatchObject({ ok: true })
    }
    for (const owner of [start, player]) {
      expect(await f.callFrom(owner, 'invoke', 'setNetworkPreferences', { patch: { domesticRouting: 'direct' } })).toMatchObject({ ok: true })
    }

    // Renderer crash/exit immediately clears subscriptions, closes idle rooms, and stays locked until recovery commits.
    await f.callFrom(player, 'subscribe', '288016', '2')
    player.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(closeIdleRoom).toHaveBeenCalledWith('288016')
    expect(await f.callFrom(player, 'subscribe', '6979222', '3')).toMatchObject({ ok: false, code: 'forbidden' })
    closeIdleRoom.mockClear()

    // After recovery navigation commits an allowed app document, destroying the player window closes idle rooms.
    player.emit('did-navigate', {}, 'app://app/player')
    expect(await f.callFrom(player, 'subscribe', '6979222', '3')).toMatchObject({ ok: true })
    player.emit('destroyed')
    expect(closeIdleRoom).toHaveBeenCalledWith('6979222')
    f.installed.dispose()
  })
  it('uses a CSP without remote scripts, frames, JS eval or wildcard sources', async () => {
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'none'")
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'")
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/(?:^|[\s'])unsafe-eval|https?:|\*/)
    expect(CONTENT_SECURITY_POLICY.split('; ').find((part) => part.startsWith('script-src')))
      .toBe("script-src 'self' 'wasm-unsafe-eval'")
  })
  it('rejects a different webContents even if it claims the same URL', async () => {
    const f = fixture()
    expect(trustedSender(f.event, f.contents)).toBe(true)
    expect(trustedSender({ ...f.event, sender: {} } as IpcMainInvokeEvent, f.contents)).toBe(false)
    f.installed.dispose()
  })
  it('rejects same-origin subframes and stale frames', async () => {
    const f = fixture()
    expect(trustedSender({ ...f.event, senderFrame: { url: 'app://app/' } } as IpcMainInvokeEvent, f.contents)).toBe(false)
    Object.assign(f.contents.mainFrame, { url: 'app://app/media/untrusted' })
    expect(trustedSender(f.event, f.contents)).toBe(false)
    f.installed.dispose()
  })
  it('rejects destroyed windows', async () => {
    const f = fixture()
    vi.spyOn(f.contents, 'isDestroyed').mockReturnValue(true)
    expect(trustedSender(f.event, f.contents)).toBe(false)
    f.installed.dispose()
  })
})

describe('Huya read-only subscription boundary', () => {
  it('keeps a Douyin web room separate from same-number Douyu tasks and subscriptions', async () => {
    const f = fixture()
    await f.call('subscribe', '100', '1')
    expect(await f.call('subscribe', 'douyin:100', '2')).toEqual({ ok: true, value: { ok: true, room: 'douyin:100' } })
    expect(f.setRoom.mock.calls).toEqual([['100'], [null]])
    expect(f.resolveRoom).toHaveBeenCalledTimes(1)
    expect(f.resolveHuyaRoom).not.toHaveBeenCalled()
    expect(f.subscribe).toHaveBeenLastCalledWith('douyin:100', expect.any(Object))
    expect(f.installed.emitDanmaku('douyin:100', 'danmaku', { platform: 'douyin' })).toBe(1)
    expect(await f.call('invoke', 'reconnectDanmaku', { room: 'douyin:100' })).toEqual({ ok: true, value: { room: 'douyin:100' } })
    expect(f.reconnect).toHaveBeenCalledExactlyOnceWith('douyin:100')
    expect(await f.call('invoke', 'reconnectDanmaku', { room: 'douyin:200' })).toMatchObject({ code: 'room-not-subscribed' })
    expect(await f.call('invoke', 'reconnectDanmaku', { room: '100' })).toEqual({ ok: true, value: { room: '100' } })
    expect(f.reconnect.mock.calls).toEqual([['douyin:100'], ['100']])
    expect(await f.call('invoke', 'activateDouyuRoom', { room: 'douyin:100' })).toMatchObject({ code: 'invalid-arguments' })
    f.installed.dispose()
  })

  it.each(['douyin:', 'douyin:0', 'douyin:001', 'douyin:100/path', 'douyin:' + '1'.repeat(21)])
    ('rejects malformed Douyin subscription %s', async room => {
      const f = fixture()
      expect(await f.call('subscribe', room, '1')).toMatchObject({ code: 'bad-room' })
      expect(f.subscribe).not.toHaveBeenCalled()
      f.installed.dispose()
    })
  it('canonicalizes aliases and never assigns a Huya room to Douyu tasks or activation', async () => {
    const f = fixture()
    await f.call('subscribe', '100', '1')
    expect(f.setRoom).toHaveBeenLastCalledWith('100')
    expect(await f.call('subscribe', 'huya:kpl', '2')).toEqual({ ok: true, value: { ok: true, room: 'huya:660002' } })
    expect(f.resolveHuyaRoom).toHaveBeenCalledWith('kpl')
    expect(f.resolveRoom).toHaveBeenCalledTimes(1)
    expect(f.subscribe).toHaveBeenLastCalledWith('huya:660002', expect.any(Object))
    expect(f.setRoom.mock.calls).toEqual([['100'], [null]])
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '660002' })).toMatchObject({ code: 'room-not-subscribed' })
    expect(await f.call('invoke', 'activateDouyuRoom', { room: 'huya:660002' })).toMatchObject({ code: 'invalid-arguments' })
    expect(f.installed.emitDanmaku('660002', 'danmaku', {})).toBe(0)
    expect(f.installed.emitDanmaku('huya:660002', 'danmaku', {})).toBe(1)
    await f.call('unsubscribe', '2')
    expect(f.setRoom).toHaveBeenLastCalledWith('100')
    f.installed.dispose()
  })

  it('preserves bare numeric Douyu IDs and accepts explicit Douyu room keys', async () => {
    const f = fixture()
    await f.call('subscribe', 'douyu:100', '1')
    await f.call('subscribe', '100', '2')
    expect(f.resolveRoom.mock.calls).toEqual([['100'], ['100']])
    expect(f.subscribe.mock.calls.map(call => call[0])).toEqual(['100', '100'])
    expect(f.resolveHuyaRoom).not.toHaveBeenCalled()
    expect(f.setRoom).toHaveBeenCalledExactlyOnceWith('100')
    f.installed.dispose()
  })

  it.each(['huya:', 'huya:a/b', 'huya:a?token=x', 'huya:https://huya.com/kpl', 'huya:中文', 'huya:a\n', 'huya:' + 'a'.repeat(65), 'twitch:123'])('rejects invalid platform room input %j before lookup', async room => {
    const f = fixture()
    expect(await f.call('subscribe', room, '1')).toMatchObject({ code: 'bad-room' })
    expect(f.resolveHuyaRoom).not.toHaveBeenCalled()
    expect(f.resolveRoom).not.toHaveBeenCalled()
    expect(f.subscribe).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('checks grants both before and after alias lookup using namespaced identities', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowRoom: (_id, room) => room === 'huya:kpl' })
    expect(await f.callFrom(extra, 'subscribe', 'huya:kpl', '1')).toMatchObject({ code: 'forbidden' })
    expect(f.resolveHuyaRoom).toHaveBeenCalledOnce()
    expect(f.subscribe).not.toHaveBeenCalled()
    expect(await f.callFrom(extra, 'subscribe', 'huya:117736', '2')).toMatchObject({ code: 'forbidden' })
    expect(f.resolveHuyaRoom).toHaveBeenCalledOnce()
    f.installed.dispose()
  })

  it('keeps the per-window cap across platforms and reserves pending subscriptions', async () => {
    const f = fixture()
    for (let i = 1; i <= 15; i++) await f.call('subscribe', String(i), String(i))
    let settle!: (value: Awaited<ReturnType<typeof f.resolveHuyaRoom>>) => void
    f.resolveHuyaRoom.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const pending = f.call('subscribe', 'huya:kpl', '16')
    expect(await f.call('subscribe', 'huya:117736', '17')).toMatchObject({ code: 'subscription-limit' })
    expect(await f.call('subscribe', 'huya:117736', '16')).toMatchObject({ code: 'subscription-limit' })
    await f.call('unsubscribe', '16')
    settle({ room: '660002', presenterUid: 42n, topSid: 43n, subSid: 44n })
    expect(await pending).toMatchObject({ code: 'subscription-cancelled' })
    expect(f.subscribe).toHaveBeenCalledTimes(15)
    f.installed.dispose()
  })

  it('sanitizes upstream failures and rejects invalid canonical Huya identities', async () => {
    const f = fixture()
    f.resolveHuyaRoom.mockRejectedValueOnce(new Error('Cookie=secret token=secret raw-frame'))
    const failed = await f.call('subscribe', 'huya:kpl', '1')
    expect(failed).toMatchObject({ code: 'upstream-error' })
    expect(JSON.stringify(failed)).not.toMatch(/secret|raw-frame/)
    expect(failed).toHaveProperty('detail.message', expect.stringMatching(/^Cookie=\s*\[redacted\]$/))
    f.resolveHuyaRoom.mockResolvedValueOnce({ room: 'douyu:100', presenterUid: 1n, topSid: 1n, subSid: 1n })
    expect(await f.call('subscribe', 'huya:kpl', '1')).toMatchObject({ code: 'upstream-error' })
    expect(f.subscribe).not.toHaveBeenCalled()
    f.installed.dispose()
  })
})

describe('IPC routing and subscription lifecycle', async () => {
  it('delivers task summaries only to app documents and unsubscribes on disposal', () => {
    const f = fixture()
    const state: DouyuTasksSnapshot = { activeAccountId: 'default', currentRoom: null, retainedRooms: [], tasks: [], runtime: { foreground: true, locked: false, suspended: false } }
    f.emitTasks(state)
    expect(f.contents.send).toHaveBeenCalledWith('stream-syncer:douyu-tasks', state)
    vi.mocked(f.contents.send).mockClear()
    Object.assign(f.contents.mainFrame, { url: 'https://untrusted.invalid/' })
    f.emitTasks(state)
    expect(f.contents.send).not.toHaveBeenCalled()
    f.installed.dispose()
    expect(f.taskRelease).toHaveBeenCalledOnce()
    Object.assign(f.contents.mainFrame, { url: 'app://app/' })
    f.emitTasks(state)
    expect(f.contents.send).not.toHaveBeenCalled()
  })
  it('delivers buffer summaries only to a trusted app document and releases on disposal', async () => {
    const f = fixture()
    const state: BufferState = { role: 'official', state: 'buffering', seconds: 3.5 }
    f.emitBuffer(state)
    expect(f.contents.send).toHaveBeenCalledWith('stream-syncer:buffer', state)
    f.contents.send = vi.fn()
    Object.assign(f.contents.mainFrame, { url: 'app://app/buffer/untrusted' })
    f.emitBuffer(state)
    expect(f.contents.send).not.toHaveBeenCalled()
    f.installed.dispose()
    expect(f.bufferRelease).toHaveBeenCalledOnce()
  })
  it('forwards only trusted invokes to the validated service', async () => {
    const f = fixture()
    await f.call('invoke', 'health', undefined)
    expect(f.service.invoke).toHaveBeenCalledWith('health', undefined, { senderId: 1 })
    Object.assign(f.contents.mainFrame, { url: 'https://example.com/' })
    expect(await f.call('invoke', 'health', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
    expect(f.service.invoke).toHaveBeenCalledTimes(1)
    f.installed.dispose()
  })
  it('denies decoder writes from untrusted frames before reaching storage', async () => {
    const f = fixture()
    const invoke = f.handlers.get('stream-syncer:invoke')!
    expect(await invoke({ ...f.event, senderFrame: { url: 'app://app/' } }, 'setDecoderPreferences', { mode: 'software' }))
      .toMatchObject({ ok: false, code: 'forbidden' })
    expect(f.service.invoke).not.toHaveBeenCalled()
    expect(await f.call('invoke', 'setDecoderPreferences', { mode: 'software' })).toMatchObject({ ok: true })
    expect(f.service.invoke).toHaveBeenCalledExactlyOnceWith('setDecoderPreferences', { mode: 'software' }, { senderId: 1 })
    f.installed.dispose()
  })
  it('delivers relay events with isolated subscription identifiers', async () => {
    const f = fixture()
    expect(await f.call('subscribe', '288016', '1')).toMatchObject({ ok: true })
    expect(f.contents.send).toHaveBeenCalledWith('stream-syncer:danmaku', { subscriptionId: '1', event: 'state', data: { state: 'connecting' } })
    expect(f.installed.emitDanmaku('other-room', 'danmaku', {})).toBe(0)
    expect(f.installed.emitDanmaku('288016', 'danmaku', { text: '测试' })).toBe(1)
    f.installed.dispose()
  })
  it('rejects malformed room IDs and subscription IDs before opening upstream', async () => {
    const f = fixture()
    for (const room of ['', 'abc', 'evil.com/1', '../1', '1'.repeat(17), null, {}]) expect(await f.call('subscribe', room, '1')).toMatchObject({ ok: false })
    for (const id of ['', '../1', '1'.repeat(13), null]) expect(await f.call('subscribe', '288016', id)).toMatchObject({ ok: false })
    expect(f.subscribe).not.toHaveBeenCalled()
    f.installed.dispose()
  })
  it('rejects duplicate subscription IDs and limits subscriptions', async () => {
    const f = fixture()
    for (let n = 0; n < 16; n++) expect(await f.call('subscribe', '288016', String(n))).toMatchObject({ ok: true })
    expect(await f.call('subscribe', '288016', '0')).toMatchObject({ ok: false, code: 'subscription-limit' })
    expect(await f.call('subscribe', '288016', '99')).toMatchObject({ ok: false, code: 'subscription-limit' })
    f.installed.dispose()
    expect(f.release).toHaveBeenCalledTimes(16)
  })
  it('reports room-cap exhaustion without registering a subscriber', async () => {
    const f = fixture()
    f.subscribe.mockReturnValueOnce(null as never)
    expect(await f.call('subscribe', '288016', '1')).toMatchObject({ ok: false, code: 'room-limit' })
    expect(f.installed.emitDanmaku('288016', 'danmaku', {})).toBe(0)
    expect(f.setRoom).not.toHaveBeenCalled()
    f.installed.dispose()
  })
  it('releases once when unsubscribed repeatedly', async () => {
    const f = fixture()
    await f.call('subscribe', '288016', '1')
    f.call('unsubscribe', '1')
    f.call('unsubscribe', '1')
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.installed.emitDanmaku('288016', 'danmaku', {})).toBe(0)
    expect(f.setRoom.mock.calls).toEqual([['288016'], [null]])
    f.installed.dispose()
  })
  it('cleans subscriptions on document reload and renderer destruction', async () => {
    const f = fixture()
    await f.call('subscribe', '288016', '1')
    f.contents.emit('did-start-navigation', {}, 'app://app/admin', false, true)
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.setRoom).toHaveBeenLastCalledWith(null)
    // While navigation has not committed an allowed app document, the old document stays locked (H2).
    expect(await f.call('subscribe', '288016', '2')).toMatchObject({ ok: false, code: 'forbidden' })
    f.contents.emit('did-navigate', {}, 'app://app/')
    expect(await f.call('subscribe', '288016', '2')).toMatchObject({ ok: true })
    f.contents.emit('destroyed')
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(f.setRoom.mock.calls).toEqual([['288016'], [null], ['288016'], [null]])
    f.installed.dispose()
    expect(f.handlers.size).toBe(0)
  })
  it('does not cancel on hash navigation or a subframe navigation', async () => {
    const f = fixture()
    await f.call('subscribe', '288016', '1')
    f.contents.emit('did-start-navigation', {}, 'app://app/#settings', true, true)
    f.contents.emit('did-start-navigation', {}, 'app://app/', false, false)
    expect(f.release).not.toHaveBeenCalled()
    f.installed.dispose()
  })
  it('refuses subscription mutation from untrusted frames', async () => {
    const f = fixture()
    await f.call('subscribe', '288016', '1')
    Object.assign(f.contents.mainFrame, { url: 'https://evil.example/' })
    expect(await f.call('subscribe', '288016', '2')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await f.call('unsubscribe', '1')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(f.release).not.toHaveBeenCalled()
    f.installed.dispose()
  })
})


describe('pending canonical-room subscription isolation', () => {
  it('keeps the newest connected room when an older lookup finishes or unsubscribes', async () => {
    const f = fixture()
    let settle!: (value: any) => void
    f.resolveRoom.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const older = f.call('subscribe', '100', '1')
    await f.call('subscribe', '200', '2')
    settle({ ok: true, identity: { room: '100', inputRoom: '100' } })
    expect(await older).toMatchObject({ ok: true })
    expect(f.setRoom.mock.calls).toEqual([['200']])
    await f.call('unsubscribe', '1')
    expect(f.setRoom.mock.calls).toEqual([['200']])
    await f.call('unsubscribe', '2')
    expect(f.setRoom.mock.calls).toEqual([['200'], [null]])
    f.installed.dispose()
  })

  it('keeps an existing room when a new relay cannot be opened', async () => {
    const f = fixture()
    await f.call('subscribe', '100', '1')
    f.subscribe.mockReturnValueOnce(null as never)
    expect(await f.call('subscribe', '200', '2')).toMatchObject({ ok: false, code: 'room-limit' })
    expect(f.setRoom.mock.calls).toEqual([['100']])
    f.installed.dispose()
    expect(f.setRoom).toHaveBeenLastCalledWith(null)
  })

  it.each(['cancel', 'navigation', 'destroy', 'dispose', 'untrusted'])('does not open a ghost relay after %s', async action => {
    const f = fixture()
    let settle!: (value: any) => void
    f.resolveRoom.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const pending = f.call('subscribe', '6657', '1')
    if (action === 'cancel') await f.call('unsubscribe', '1')
    if (action === 'navigation') f.contents.emit('did-start-navigation', {}, 'app://app/admin', false, true)
    if (action === 'destroy') f.contents.emit('destroyed')
    if (action === 'dispose') f.installed.dispose()
    if (action === 'untrusted') Object.assign(f.contents.mainFrame, { url: 'https://evil.invalid/' })
    settle({ ok: true, identity: { room: '6979222', inputRoom: '6657' } })
    expect(await pending).toMatchObject({ ok: false, code: 'subscription-cancelled' })
    expect(f.subscribe).not.toHaveBeenCalled()
    expect(f.contents.send).not.toHaveBeenCalled()
    expect(f.setRoom).not.toHaveBeenCalled()
    f.installed.dispose()
  })
  it('reserves pending IDs and capacity before resolution', async () => {
    const f = fixture()
    const waiters: Array<(value: any) => void> = []
    f.resolveRoom.mockImplementation(() => new Promise(resolve => waiters.push(resolve)))
    const requests = Array.from({ length: 16 }, (_, n) => f.call('subscribe', '6657', String(n)))
    expect(await f.call('subscribe', '6657', '0')).toMatchObject({ ok: false, code: 'subscription-limit' })
    expect(await f.call('subscribe', '6657', '99')).toMatchObject({ ok: false, code: 'subscription-limit' })
    f.installed.dispose()
    waiters.forEach(resolve => resolve({ ok: true, identity: { room: '6979222', inputRoom: '6657' } }))
    await Promise.all(requests)
    expect(f.subscribe).not.toHaveBeenCalled()
  })
  it('does not let a cancelled ID consume a replacement or deliver stale callbacks', async () => {
    const f = fixture()
    let settle!: (value: any) => void
    f.resolveRoom.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const pending = f.call('subscribe', '6657', '1')
    await f.call('unsubscribe', '1')
    f.resolveRoom.mockResolvedValueOnce({ ok: true, identity: { room: '6979222', inputRoom: '6979222' } })
    await f.call('subscribe', '6979222', '1')
    settle({ ok: true, identity: { room: '6979222', inputRoom: '6657' } })
    expect(await pending).toMatchObject({ ok: false })
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    expect(f.installed.emitDanmaku('6979222', 'danmaku', {})).toBe(1)
    const subscriber = f.subscribe.mock.calls[0]![1]
    await f.call('unsubscribe', '1')
    vi.mocked(f.contents.send).mockClear()
    subscriber.write('danmaku', { text: 'late' })
    expect(f.contents.send).not.toHaveBeenCalled()
    f.installed.dispose()
  })
  it('subscribes alias and canonical inputs to the same room and reports final identity', async () => {
    const f = fixture()
    f.resolveRoom.mockImplementation(async inputRoom => ({ ok: true, identity: { room: '6979222', inputRoom } }))
    for (const [room, id] of [['6657', '1'], ['6979222', '2']]) expect(await f.call('subscribe', room, id)).toMatchObject({ ok: true, value: { room: '6979222' } })
    expect(f.subscribe.mock.calls.map(call => call[0])).toEqual(['6979222', '6979222'])
    expect(f.setRoom.mock.calls).toEqual([['6979222']])
    expect(f.contents.send).toHaveBeenCalledWith('stream-syncer:danmaku', { subscriptionId: '1', event: 'state', data: { room: '6979222', state: 'connecting' } })
    f.installed.dispose()
  })
})

describe('explicit multi-window IPC authority', () => {
  it('denies unregistered and ungranted windows before any service call or notification', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra] })
    expect(await f.callFrom(extra, 'invoke', 'health', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await f.callFrom(extra, 'subscribe', '100', '1')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await f.callFrom(extra, 'unsubscribe', '1')).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await f.callFrom(windowFixture(3), 'invoke', 'health', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
    f.emitFeatures({ topic: 'account', data: { accountId: 'default' } })
    f.emitBuffer({ role: 'official', state: 'buffering', seconds: 1 })
    f.emitTasks({ activeAccountId: 'default', currentRoom: null, retainedRooms: [], tasks: [], runtime: { foreground: true, locked: false, suspended: false } })
    expect(extra.send).not.toHaveBeenCalled()
    expect(f.contents.send).toHaveBeenCalledTimes(3)
    expect(f.service.invoke).not.toHaveBeenCalled()
    expect(f.resolveRoom).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('requires the registered instance and current main frame even with a permissive method grant', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowMethod: () => true })
    const invoke = f.handlers.get('stream-syncer:invoke')!
    expect(await f.callFrom(windowFixture(2), 'invoke', 'health', undefined)).toMatchObject({ code: 'forbidden' })
    expect(await invoke({ ...eventFor(extra), senderFrame: { url: 'app://app/' } }, 'health', undefined)).toMatchObject({ code: 'forbidden' })
    Object.assign(extra.mainFrame, { url: 'https://untrusted.invalid/' })
    expect(await f.callFrom(extra, 'invoke', 'health', undefined)).toMatchObject({ code: 'forbidden' })
    expect(f.service.invoke).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('constructs immutable caller context from the window, ignoring renderer context claims', async () => {
    const extra = windowFixture(2)
    const allowMethod = vi.fn((id, method) => id === 2 && method === 'reportDouyuPlayback')
    const f = fixture({ extraContents: [extra], allowMethod })
    const args = { room: '100', playing: true, senderId: 1 }
    await f.callFrom(extra, 'invoke', 'reportDouyuPlayback', args, { senderId: 1 })
    expect(f.service.invoke).toHaveBeenCalledExactlyOnceWith('reportDouyuPlayback', args, { senderId: 2 })
    expect(Object.isFrozen(vi.mocked(f.service.invoke).mock.calls[0]![2])).toBe(true)
    expect(allowMethod).toHaveBeenCalledWith(2, 'reportDouyuPlayback', args)
    expect(await f.callFrom(extra, 'invoke', 'listDouyuAccounts', undefined)).toMatchObject({ code: 'forbidden' })
    f.installed.dispose()
  })

  it('fails closed when a permission callback throws', async () => {
    const extra = windowFixture(2)
    const fail = () => { throw new Error('private backend failure') }
    const f = fixture({ extraContents: [extra], allowMethod: fail, allowRoom: fail, allowEvent: fail })
    expect(await f.callFrom(extra, 'invoke', 'health', undefined)).toMatchObject({ code: 'forbidden' })
    expect(await f.callFrom(extra, 'subscribe', '100', '1')).toMatchObject({ code: 'forbidden' })
    f.emitFeatures({ topic: 'pip', data: {} })
    expect(extra.send).not.toHaveBeenCalled()
    expect(f.contents.send).toHaveBeenCalledOnce()
    f.installed.dispose()
  })

  it('keeps equal subscription IDs and relay callbacks local to their owners', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowRoom: (id, room) => id === 2 && room === '200' })
    await f.call('subscribe', '100', '1')
    await f.callFrom(extra, 'subscribe', '200', '1')
    vi.mocked(f.contents.send).mockClear()
    vi.mocked(extra.send).mockClear()
    expect(f.installed.emitDanmaku('100', 'danmaku', { text: 'main' })).toBe(1)
    expect(extra.send).not.toHaveBeenCalled()
    expect(f.installed.emitDanmaku('200', 'danmaku', { text: 'extra' })).toBe(1)
    expect(f.contents.send).toHaveBeenCalledExactlyOnceWith('stream-syncer:danmaku', { subscriptionId: '1', event: 'danmaku', data: { text: 'main' } })
    expect(extra.send).toHaveBeenCalledExactlyOnceWith('stream-syncer:danmaku', { subscriptionId: '1', event: 'danmaku', data: { text: 'extra' } })
    await f.callFrom(extra, 'unsubscribe', '1')
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.installed.emitDanmaku('100', 'danmaku', {})).toBe(1)
    expect(f.installed.emitDanmaku('200', 'danmaku', {})).toBe(0)
    f.installed.dispose()
    expect(f.release).toHaveBeenCalledTimes(2)
  })

  it('applies room grants both before lookup and to the canonical identity', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowRoom: (id, room) => id === 2 && room === '100' })
    expect(await f.callFrom(extra, 'subscribe', '200', '1')).toMatchObject({ code: 'forbidden' })
    expect(f.resolveRoom).not.toHaveBeenCalled()
    f.resolveRoom.mockResolvedValueOnce({ ok: true, identity: { room: '999', inputRoom: '100' } })
    expect(await f.callFrom(extra, 'subscribe', 'https://www.douyu.com/100', '1')).toMatchObject({ code: 'forbidden' })
    expect(f.subscribe).not.toHaveBeenCalled()
    expect(extra.send).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('does not let one window consume another window subscription capacity', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowRoom: () => true })
    for (let id = 0; id < 16; id++) await f.call('subscribe', '100', String(id))
    expect(await f.callFrom(extra, 'subscribe', '100', '0')).toMatchObject({ ok: true })
    expect(await f.call('subscribe', '100', '99')).toMatchObject({ code: 'subscription-limit' })
    f.installed.dispose()
    expect(f.release).toHaveBeenCalledTimes(17)
  })

  it('sends only explicitly permitted global events to additional windows and rechecks permission', () => {
    const extra = windowFixture(2)
    let permitted = true
    const f = fixture({ extraContents: [extra], allowEvent: (id, event) => permitted && id === 2 && event.topic === 'pip' })
    const event = { topic: 'pip', data: { phase: 'ready' } }
    f.emitFeatures(event)
    f.emitFeatures({ topic: 'accounts', data: {} })
    f.emitBuffer({ role: 'official', state: 'buffering', seconds: 2 })
    expect(extra.send).toHaveBeenCalledExactlyOnceWith('stream-syncer:features', event)
    permitted = false
    f.emitFeatures(event)
    expect(extra.send).toHaveBeenCalledTimes(1)
    f.installed.dispose()
    f.emitFeatures(event)
    expect(extra.send).toHaveBeenCalledTimes(1)
    expect(f.featureRelease).toHaveBeenCalledOnce()
  })

  it.each(['navigation', 'destroy', 'unregister'])('clears only the affected window on %s', async action => {
    const extra = windowFixture(2)
    const f = fixture({ allowRoom: () => true, allowMethod: () => true })
    const unregister = f.installed.registerWindow(extra)
    expect(f.handlers.size).toBe(3)
    expect(f.installed.registerWindow(extra)).toBe(unregister)
    expect(extra.listenerCount('did-start-navigation')).toBe(1)
    await f.call('subscribe', '100', '1')
    await f.callFrom(extra, 'subscribe', '200', '1')
    if (action === 'navigation') extra.emit('did-start-navigation', {}, 'app://app/', false, true)
    if (action === 'destroy') extra.emit('destroyed')
    if (action === 'unregister') { unregister(); unregister() }
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.installed.emitDanmaku('100', 'danmaku', {})).toBe(1)
    expect(f.installed.emitDanmaku('200', 'danmaku', {})).toBe(0)
    expect(f.setRoom).toHaveBeenLastCalledWith('100')
    if (action !== 'navigation') {
      expect(extra.listenerCount('did-start-navigation')).toBe(0)
      expect(await f.callFrom(extra, 'invoke', 'health', undefined)).toMatchObject({ code: 'forbidden' })
    }
    expect(await f.call('invoke', 'health', undefined)).toMatchObject({ ok: true })
    f.installed.dispose()
    f.installed.dispose()
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(f.contents.listenerCount('did-start-navigation')).toBe(0)
    expect(f.bufferRelease).toHaveBeenCalledOnce()
    expect(f.taskRelease).toHaveBeenCalledOnce()
    expect(f.featureRelease).toHaveBeenCalledOnce()
  })

  it('rejects a duplicate window identity and does not resurrect a released registration', async () => {
    const extra = windowFixture(2)
    const f = fixture({ allowRoom: () => true, allowMethod: () => true })
    const unregister = f.installed.registerWindow(extra)
    expect(() => f.installed.registerWindow(windowFixture(2))).toThrow(/already owns/)
    let settle!: (value: any) => void
    f.resolveRoom.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const pending = f.callFrom(extra, 'subscribe', '100', '1')
    unregister()
    f.installed.registerWindow(extra)
    await f.callFrom(extra, 'subscribe', '200', '1')
    settle({ ok: true, identity: { room: '100', inputRoom: '100' } })
    expect(await pending).toMatchObject({ code: 'subscription-cancelled' })
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    expect(f.installed.emitDanmaku('200', 'danmaku', {})).toBe(1)
    f.installed.dispose()
  })

  it.each(['navigation', 'unregister', 'permission'])('discards a late invoke response after %s', async action => {
    const extra = windowFixture(2)
    let allowed = true
    const f = fixture({ allowMethod: () => allowed })
    const unregister = f.installed.registerWindow(extra)
    let settle!: (value: any) => void
    vi.mocked(f.service.invoke).mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const pending = f.callFrom(extra, 'invoke', 'health', undefined)
    if (action === 'navigation') extra.emit('did-start-navigation', {}, 'app://app/', false, true)
    if (action === 'unregister') unregister()
    if (action === 'permission') allowed = false
    settle({ ok: true, value: { privateData: 'stale account data' } })
    expect(await pending).toEqual(expect.objectContaining({ ok: false, code: 'forbidden' }))
    expect(await pending).not.toHaveProperty('value')
    f.installed.dispose()
  })

  it('releases a relay returned after a synchronous window destruction', async () => {
    const f = fixture()
    f.subscribe.mockImplementationOnce(() => { f.contents.emit('destroyed'); return f.release })
    expect(await f.call('subscribe', '100', '1')).toMatchObject({ code: 'subscription-cancelled' })
    expect(f.release).toHaveBeenCalledOnce()
    expect(f.setRoom).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('finishes all cleanup even if a relay or task-room cleanup fails', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowRoom: () => true })
    await f.call('subscribe', '100', '1')
    await f.callFrom(extra, 'subscribe', '200', '1')
    f.release.mockImplementation(() => { throw new Error('closed relay') })
    f.setRoom.mockImplementation(() => { throw new Error('closed task service') })
    expect(() => f.installed.dispose()).not.toThrow()
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(f.handlers.size).toBe(0)
    expect(f.contents.listenerCount('did-start-navigation')).toBe(0)
    expect(extra.listenerCount('did-start-navigation')).toBe(0)
  })
})

describe('canonical room activation ownership', () => {
  it.each(['huya', 'bilibili'] as const)('keeps %s PiP chat isolated from the main selection and Douyu sender', async platform => {
    const pip = windowFixture(2, 'app://app/pip')
    const selected = vi.fn()
    const manager = new PipManager({
      createWindow: () => ({ id: 2, load: async () => {}, show: () => {}, close: () => {}, resize: () => {}, onClosed: () => () => {} }),
      source: () => ({ platform, sourceRoom: '100', channel: '100', label: platform,
        url: '/test-sources/official.mp4', kind: 'progressive', requiresProxy: false }),
      sendContext: () => ({ accountId: 'fixture', canAttempt: true }),
    })
    const f = fixture({ extraContents: [pip], onMainRoomChanged: selected, resolveBilibiliRoom: async room => room,
      allowMethod: (id, method, args) => manager.permits(id, method, args),
      allowRoom: (id, room) => manager.permitsRoom(id, room) })
    try {
      await manager.open('official')
      await f.call('subscribe', '200', '1')
      expect(await f.callFrom(pip, 'subscribe', `${platform}:100`, '1')).toMatchObject({ ok: true })
      expect(selected).toHaveBeenCalledExactlyOnceWith('200')
      expect(f.setRoom).toHaveBeenCalledExactlyOnceWith('200')
      expect(await f.callFrom(pip, 'subscribe', '100', '2')).toMatchObject({ code: 'forbidden' })
      expect(await f.callFrom(pip, 'invoke', 'activateDouyuRoom', { room: '100' })).toMatchObject({ code: 'forbidden' })
      expect(await f.callFrom(pip, 'invoke', 'sendComposedDouyuMessage', { room: '100' })).toMatchObject({ code: 'forbidden' })
      expect(f.service.invoke).not.toHaveBeenCalled()
      expect(f.installed.emitDanmaku(`${platform}:100`, 'danmaku', { text: 'fixture' })).toBe(1)
      await f.callFrom(pip, 'unsubscribe', '1')
      expect(selected).toHaveBeenCalledTimes(1)
    } finally { manager.dispose(); f.installed.dispose() }
  })

  it('keeps PiP subscriptions and activation from switching the main task room', async () => {
    const pip = windowFixture(2, 'app://app/pip')
    const f = fixture({ extraContents: [pip], allowMethod: () => true, allowRoom: () => true })
    await f.call('subscribe', '100', '1')
    await f.callFrom(pip, 'subscribe', '200', '1')
    expect(f.setRoom).toHaveBeenCalledExactlyOnceWith('100')
    expect(await f.callFrom(pip, 'invoke', 'activateDouyuRoom', { room: '200' })).toMatchObject({ code: 'room-changed' })
    expect(f.setRoom).toHaveBeenCalledTimes(1)
    expect(f.installed.emitDanmaku('200', 'danmaku', { text: 'PiP room' })).toBe(1)
    await f.call('unsubscribe', '1')
    expect(f.setRoom).toHaveBeenLastCalledWith(null)
    expect(await f.callFrom(pip, 'invoke', 'activateDouyuRoom', { room: '200' })).toMatchObject({ code: 'room-changed' })
    f.installed.dispose()
  })

  it('allows same-room PiP activation without changing main selection order', async () => {
    const pip = windowFixture(2, 'app://app/pip')
    const f = fixture({ extraContents: [pip], allowMethod: () => true, allowRoom: () => true })
    await f.call('subscribe', '100', '1')
    await f.call('subscribe', '200', '2')
    await f.callFrom(pip, 'subscribe', '200', '1')
    expect(await f.callFrom(pip, 'invoke', 'activateDouyuRoom', { room: '200' })).toEqual({ ok: true, value: { room: '200' } })
    expect(f.setRoom).toHaveBeenCalledTimes(2)
    await f.call('unsubscribe', '2')
    expect(f.setRoom).toHaveBeenLastCalledWith('100')
    expect(await f.callFrom(pip, 'invoke', 'activateDouyuRoom', { room: '200' })).toMatchObject({ code: 'room-changed' })
    expect(f.service.invoke).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('activates only established canonical subscriptions and remembers explicit selection', async () => {
    const f = fixture()
    f.resolveRoom.mockResolvedValueOnce({ ok: true, identity: { room: '6979222', inputRoom: '6657' } })
    await f.call('subscribe', '6657', '1')
    await f.call('subscribe', '200', '2')
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '6657' })).toMatchObject({ code: 'room-not-subscribed' })
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '6979222' })).toEqual({ ok: true, value: { room: '6979222' } })
    expect(f.setRoom).toHaveBeenLastCalledWith('6979222')
    await f.call('unsubscribe', '2')
    expect(f.setRoom).toHaveBeenCalledTimes(3)
    await f.call('unsubscribe', '1')
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '6979222' })).toMatchObject({ code: 'room-not-subscribed' })
    expect(f.service.invoke).not.toHaveBeenCalled()
    f.installed.dispose()
  })

  it('cannot activate another window subscription or a pending subscription', async () => {
    const extra = windowFixture(2)
    const f = fixture({ extraContents: [extra], allowMethod: () => true, allowRoom: () => true })
    await f.callFrom(extra, 'subscribe', '200', '1')
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '200' })).toMatchObject({ code: 'room-not-subscribed' })
    let settle!: (value: any) => void
    f.resolveRoom.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    const pending = f.call('subscribe', '100', '1')
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '100' })).toMatchObject({ code: 'room-not-subscribed' })
    settle({ ok: true, identity: { room: '100', inputRoom: '100' } })
    await pending
    expect(await f.call('invoke', 'activateDouyuRoom', { room: '100', senderId: 2 })).toMatchObject({ code: 'invalid-arguments' })
    f.installed.dispose()
  })
})

describe('Huya dynamic Player IPC authorization and H2 navigation lock', () => {
  it('authorizes Huya sends on the active connected Player subscription (single-window) and keeps sendPlatformMessage rejecting huya:', async () => {
    let relayState = 'connected'
    const f = fixture()
    ;(f.service.relay as unknown as { stateOf: () => string }).stateOf = () => relayState
    const input = { room: 'huya:660002', expectedUid: '54321', expectedEpoch: 1, text: '测试弹幕' }
    try {
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: false, code: 'room-not-subscribed' })
      expect(await f.call('invoke', 'sendHuyaMessage', { ...input, room: 'douyin:660002' })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await f.call('invoke', 'sendPlatformMessage', input)).toMatchObject({ ok: false, code: 'invalid-arguments' })

      // Canonicalizes short alias 'huya:kpl' -> 'huya:660002' and authorizes sendHuyaMessage with live signal & isCurrent.
      expect(await f.call('subscribe', 'huya:kpl', '1')).toMatchObject({ ok: true, value: { room: 'huya:660002' } })
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: true })
      const ctx = vi.mocked(f.service.invoke).mock.calls[0]![2]!
      expect(ctx.isCurrent?.()).toBe(true)
      expect(ctx.signal?.aborted).toBe(false)

      // Disconnected relay revokes send permission.
      relayState = 'reconnecting'
      expect(ctx.isCurrent?.()).toBe(false)
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: false, code: 'room-not-subscribed' })
      relayState = 'connected'

      // Unsubscribing aborts signal and revokes send permission.
      await f.call('unsubscribe', '1')
      expect(ctx.signal?.aborted).toBe(true)
      expect(ctx.isCurrent?.()).toBe(false)
    } finally {
      f.installed.dispose()
    }
  })

  it('supports null-initialized split-window dynamic Player registration, rejects Start and Restricted windows, and handles Player close/reopen', async () => {
    const handlers = new Map<string, (...args: any[]) => any>()
    const ipc = {
      handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
      removeHandler: (name: string) => handlers.delete(name),
    } as unknown as IpcMain
    const release = vi.fn()
    let pendingSend: { resolve: (v: unknown) => void; signal?: AbortSignal; isCurrent?: () => boolean } | undefined
    const service = {
      resolveDouyuRoom: vi.fn(async (room: string) => ({ ok: true, identity: { room, inputRoom: room } })),
      resolveHuyaRoom: vi.fn(async (room: string) => ({ room, presenterUid: 100003n, topSid: 100001n, subSid: 100002n })),
      invoke: vi.fn(async (method: unknown, _args: unknown, ctx?: { isCurrent?: () => boolean; signal?: AbortSignal }) => {
        if (method === 'sendHuyaMessage' && pendingSend === undefined) {
          return await new Promise(resolve => { pendingSend = { resolve, signal: ctx?.signal, isCurrent: ctx?.isCurrent } })
        }
        return { ok: true, value: { method } }
      }),
      relay: { subscribe: vi.fn(() => release), reconnectRoom: vi.fn(() => true), stateOf: () => 'connected', closeIdleRoom: vi.fn() },
      dispose: vi.fn(),
    } as unknown as DesktopService

    // Exact production main.ts initialization: installIpcHandlers(ipcMain, null, ...)
    const installed = installIpcHandlers(ipc, null, service, { allowMethod: () => true, allowRoom: () => true })
    const startWin = windowFixture(10, 'app://app/start')
    const player1 = windowFixture(11, 'app://app/player')
    const pipWin = windowFixture(12, 'app://app/pip')
    const call = (win: WebContents, channel: string, ...args: unknown[]) =>
      handlers.get(`stream-syncer:${channel}`)!(eventFor(win), ...args)
    const input = { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '分窗测试' }

    try {
      installed.registerWindow(startWin, { role: 'start' })
      const unregisterPlayer1 = installed.registerWindow(player1, { role: 'player' })
      installed.registerWindow(pipWin, { role: 'restricted' })

      // Start window can read state but is strictly denied sendHuyaMessage and subscribe.
      expect(await call(startWin, 'invoke', 'getHuyaSendState', undefined)).toMatchObject({ ok: true })
      expect(await call(startWin, 'invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await call(startWin, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: false, code: 'forbidden' })

      // Player 1 subscribes and starts an in-flight sendHuyaMessage.
      expect(await call(player1, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: true })
      // Restricted (PiP) window is STILL refused sendHuyaMessage even when allowMethod/allowRoom return true.
      expect(await call(pipWin, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: true })
      expect(await call(pipWin, 'invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: false, code: 'room-not-subscribed' })

      const inFlight = call(player1, 'invoke', 'sendHuyaMessage', input)
      await vi.waitFor(() => expect(pendingSend).toBeDefined())
      expect(pendingSend!.signal?.aborted).toBe(false)
      expect(pendingSend!.isCurrent?.()).toBe(true)

      // Closing Player 1 aborts the in-flight send signal and revokes currency.
      unregisterPlayer1()
      expect(pendingSend!.signal?.aborted).toBe(true)
      expect(pendingSend!.isCurrent?.()).toBe(false)
      pendingSend!.resolve({ ok: true, value: { status: 'failed' } })
      expect(await inFlight).toMatchObject({ ok: false, code: 'forbidden' })

      // Reopening a new Player 2 window registers dynamically and succeeds cleanly.
      const player2 = windowFixture(13, 'app://app/player')
      installed.registerWindow(player2, { role: 'player' })
      expect(await call(player2, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: true })
      expect(await call(player2, 'invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: true })
    } finally {
      installed.dispose()
    }
  })

  it('keeps old document locked across failed navigation + did-stop-loading until a valid app did-navigate commits (H2)', async () => {
    const f = fixture()
    const input = { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '导航锁测试' }
    try {
      await f.call('subscribe', 'huya:660000', '1')
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: true })
      const firstCtx = vi.mocked(f.service.invoke).mock.calls[0]![2]!
      expect(firstCtx.isCurrent?.()).toBe(true)

      // Same-document hash and subframe navigations must NOT lock or cancel subscriptions.
      f.contents.emit('did-start-navigation', {}, 'app://app/#chat', true, true)
      f.contents.emit('did-start-navigation', {}, 'https://subframe.invalid/', false, false)
      expect(firstCtx.isCurrent?.()).toBe(true)
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: true })

      // Cross-document main-frame navigation starts -> aborts sendRoom & locks window.
      f.contents.emit('did-start-navigation', {}, 'app://app/player', false, true)
      expect(firstCtx.signal?.aborted).toBe(true)
      expect(firstCtx.isCurrent?.()).toBe(false)
      expect(await f.call('invoke', 'getHuyaSendState', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.call('subscribe', 'huya:660000', '2')).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: false, code: 'forbidden' })

      // Failed/cancelled navigation emits did-fail-load and did-stop-loading WITHOUT did-navigate -> old document MUST stay locked!
      f.contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'app://app/player', true)
      f.contents.emit('did-stop-loading')
      expect(await f.call('invoke', 'getHuyaSendState', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.call('subscribe', 'huya:660000', '2')).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: false, code: 'forbidden' })

      // Committing a non-app URL (e.g. chrome-error:// or external origin) MUST stay locked!
      f.contents.emit('did-navigate', {}, 'chrome-error://chromewebdata/')
      expect(await f.call('invoke', 'getHuyaSendState', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.call('subscribe', 'huya:660000', '2')).toMatchObject({ ok: false, code: 'forbidden' })

      // Only a committed did-navigate to an allowed app document unlocks IPC and bumps generation.
      Object.assign(f.contents.mainFrame, { url: 'app://app/player' })
      f.contents.emit('did-navigate', {}, 'app://app/player')
      expect(firstCtx.isCurrent?.()).toBe(false)
      expect(await f.call('subscribe', 'huya:660000', '2')).toMatchObject({ ok: true })
      expect(await f.call('invoke', 'sendHuyaMessage', input)).toMatchObject({ ok: true })
    } finally {
      f.installed.dispose()
    }
  })

  it('targets huyaDeliveryToken/huyaEchoKey/huya-echo-meta strictly to live player subscribers, keeping PiP, recent replay, and observeRaw clean', async () => {
    const { DanmakuRelay } = await import('../server/danmaku/relay')
    let ports: Partial<Record<'cdnws' | 'slice', import('../plugins/platform-huya/src/backend/danmakuClient').HuyaDanmakuEvents>> = {}
    const decodedMeta = new WeakMap<import('../plugins/platform-huya/src/backend/danmakuProtocol').HuyaChatMessage, { echoKey: string; accountEpoch: number }>()
    const observedRaw: Array<import('../server/danmaku/types').ChatMessage> = []
    const relay = new DanmakuRelay({
      createClient: (_platform, room, events) => new HuyaRoomClient(room, events as never, {
        net: { request: () => { throw new Error('unused net') } },
        decodedMeta,
        currentAccountEpoch: () => 1,
        createSource: (source, callbacks) => {
          ports[source] = callbacks
          return { get state() { return 'connected' as const }, connect: vi.fn(), close: vi.fn(), diagnostics: { requests: 1 } }
        },
      }) as unknown as import('../server/danmaku/types').DanmakuClient,
    })
    relay.observe(event => { if (event.type === 'message') observedRaw.push(event.message) })

    const handlers = new Map<string, (...args: any[]) => any>()
    const ipc = {
      handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
      removeHandler: (name: string) => handlers.delete(name),
    } as unknown as IpcMain
    const service = {
      resolveDouyuRoom: vi.fn(async (room: string) => ({ ok: true, identity: { room, inputRoom: room } })),
      resolveHuyaRoom: vi.fn(async (room: string) => ({ room, presenterUid: 100003n, topSid: 100001n, subSid: 100002n })),
      invoke: vi.fn(async () => ({ ok: true, value: {} })),
      relay,
      dispose: vi.fn(),
    } as unknown as DesktopService
    const installed = installIpcHandlers(ipc, null, service, { allowMethod: () => true, allowRoom: () => true })
    const player1 = windowFixture(21, 'app://app/player')
    const pipWin = windowFixture(22, 'app://app/pip')
    const player2 = windowFixture(23, 'app://app/player')
    const call = (win: WebContents, channel: string, ...args: unknown[]) =>
      handlers.get(`stream-syncer:${channel}`)!(eventFor(win), ...args)
    try {
      installed.registerWindow(player1, { role: 'player' })
      installed.registerWindow(pipWin, { role: 'restricted' })
      installed.registerWindow(player2, { role: 'player' })

      expect(await call(player1, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: true })
      expect(await call(pipWin, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: true })

      // 1) cdnws delivers message first (no echoKey yet) to live player1 + restricted pipWin.
      const msg1: import('../plugins/platform-huya/src/backend/danmakuProtocol').HuyaChatMessage = {
        id: 'huya:660000:1400:701',
        platform: 'huya',
        room: '660000',
        text: '测试实况',
        username: '本人昵称',
        color: 0,
        level: 0,
        system: false,
        receivedAt: 1_000,
      }
      ports.cdnws!.onObservedMessage?.(msg1)
      ports.cdnws!.onMessage(msg1)

      // 2) player2 subscribes AFTER msg1 was emitted -> receives room.recent replay ONLY.
      expect(await call(player2, 'subscribe', 'huya:660000', '1')).toMatchObject({ ok: true })

      // 3) slice delivers duplicate with same id + echoKey -> triggers targeted huya-echo-meta!
      const msg1Dup = { ...msg1 }
      decodedMeta.set(msg1Dup, { echoKey: 'ek-701', accountEpoch: 1 })
      ports.slice!.onObservedMessage?.(msg1Dup)
      ports.slice!.onMessage(msg1Dup)

      const callsOf = (win: WebContents) => vi.mocked(win.send).mock.calls.map(([, payload]) => payload as { event: string; data: Record<string, unknown> })
      const p1Events = callsOf(player1)
      const pipEvents = callsOf(pipWin)
      const p2Events = callsOf(player2)

      // player1 got live danmaku WITH huyaDeliveryToken/huyaAccountEpoch + targeted huya-echo-meta!
      const p1Danmaku = p1Events.find(e => e.event === 'danmaku')!
      expect(typeof p1Danmaku.data.huyaDeliveryToken).toBe('number')
      expect(p1Danmaku.data.huyaAccountEpoch).toBe(1)
      expect(p1Danmaku.data.huyaEchoKey).toBeUndefined()
      const p1Meta = p1Events.filter(e => e.event === 'huya-echo-meta')
      expect(p1Meta).toHaveLength(1)
      expect(p1Meta[0]!.data).toEqual({
        room: 'huya:660000',
        huyaDeliveryToken: p1Danmaku.data.huyaDeliveryToken,
        huyaEchoKey: 'ek-701',
        huyaAccountEpoch: 1,
      })

      // pipWin (restricted) received 100% clean ChatMessage and ZERO huya-echo-meta!
      const pipDanmaku = pipEvents.find(e => e.event === 'danmaku')!
      expect(pipDanmaku.data).not.toHaveProperty('huyaDeliveryToken')
      expect(pipDanmaku.data).not.toHaveProperty('huyaEchoKey')
      expect(pipDanmaku.data).not.toHaveProperty('huyaAccountEpoch')
      expect(pipEvents.filter(e => e.event === 'huya-echo-meta')).toHaveLength(0)

      // player2 (late subscriber via room.recent replay) received clean ChatMessage and ZERO huya-echo-meta!
      const p2Danmaku = p2Events.find(e => e.event === 'danmaku')!
      expect(p2Danmaku.data).not.toHaveProperty('huyaDeliveryToken')
      expect(p2Danmaku.data).not.toHaveProperty('huyaEchoKey')
      expect(p2Danmaku.data).not.toHaveProperty('huyaAccountEpoch')
      expect(p2Events.filter(e => e.event === 'huya-echo-meta')).toHaveLength(0)

      // observeRaw (recording pipeline) stays 100% clean!
      expect(observedRaw).toHaveLength(1)
      expect(observedRaw[0]).not.toHaveProperty('huyaDeliveryToken')
      expect(observedRaw[0]).not.toHaveProperty('huyaEchoKey')
      expect(observedRaw[0]).not.toHaveProperty('huyaAccountEpoch')
    } finally {
      installed.dispose()
      relay.closeAll()
    }
  })
  it('batches ordinary relay danmaku on a 16ms / 64-item bound, flushes before control events, and discards on unsubscribe or revoked grant', async () => {
    vi.useFakeTimers()
    try {
      let allowExtra = true
      const extra = windowFixture(2)
      const f = fixture({ extraContents: [extra], allowRoom: (id, room) => id === 2 && room === '200' && allowExtra })
      await f.call('subscribe', '100', '1')
      await f.callFrom(extra, 'subscribe', '200', '1')
      const mainWrite = f.subscribe.mock.calls[0]![1].write as (event: string, data: unknown) => boolean
      const extraWrite = f.subscribe.mock.calls[1]![1].write as (event: string, data: unknown) => boolean
      vi.mocked(f.contents.send).mockClear()
      vi.mocked(extra.send).mockClear()

      // 1) Multiple ordinary danmaku within 16ms coalesce into ONE danmaku-batch IPC call.
      expect(mainWrite('danmaku', { text: 'a' })).toBe(true)
      expect(mainWrite('danmaku', { text: 'b' })).toBe(true)
      expect(mainWrite('danmaku', { text: 'c' })).toBe(true)
      expect(f.contents.send).not.toHaveBeenCalled()
      vi.advanceTimersByTime(16)
      expect(f.contents.send).toHaveBeenCalledTimes(1)
      expect(f.contents.send).toHaveBeenCalledWith('stream-syncer:danmaku-batch', {
        subscriptionId: '1',
        items: [
          { event: 'danmaku', data: { text: 'a' } },
          { event: 'danmaku', data: { text: 'b' } },
          { event: 'danmaku', data: { text: 'c' } },
        ],
      })
      expect(extra.send).not.toHaveBeenCalled()

      // 2) 64-item cap flushes immediately without waiting 16ms.
      vi.mocked(f.contents.send).mockClear()
      for (let i = 0; i < 63; i++) mainWrite('danmaku', { i })
      expect(f.contents.send).not.toHaveBeenCalled()
      mainWrite('danmaku', { i: 63 })
      expect(f.contents.send).toHaveBeenCalledTimes(1)
      expect(vi.mocked(f.contents.send).mock.calls[0]![0]).toBe('stream-syncer:danmaku-batch')
      expect((vi.mocked(f.contents.send).mock.calls[0]![1] as { items: unknown[] }).items).toHaveLength(64)

      // 3) Control event flushes pending batch first to keep strict FIFO ordering.
      vi.mocked(f.contents.send).mockClear()
      mainWrite('danmaku', { text: 'before-state-1' })
      mainWrite('danmaku', { text: 'before-state-2' })
      mainWrite('state', { room: '100', state: 'reconnecting' })
      expect(f.contents.send).toHaveBeenCalledTimes(2)
      expect(vi.mocked(f.contents.send).mock.calls[0]![0]).toBe('stream-syncer:danmaku-batch')
      expect(vi.mocked(f.contents.send).mock.calls[1]).toEqual([
        'stream-syncer:danmaku',
        { subscriptionId: '1', event: 'state', data: { room: '100', state: 'reconnecting' } },
      ])

      // 4) Permission revoked before flush drops queued items on extra window.
      extraWrite('danmaku', { text: 'secret-1' })
      extraWrite('danmaku', { text: 'secret-2' })
      allowExtra = false
      vi.advanceTimersByTime(16)
      expect(extra.send).not.toHaveBeenCalled()

      // 5) Unsubscribe mid-batch discards queued items with zero trailing sends.
      vi.mocked(f.contents.send).mockClear()
      mainWrite('danmaku', { text: 'stale-after-unsub' })
      await f.call('unsubscribe', '1')
      vi.advanceTimersByTime(50)
      expect(f.contents.send).not.toHaveBeenCalled()

      f.installed.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces strict Player-only, subscribed/connected room guards, and color forwarding for danmaku color IPC methods', async () => {
    const playerWin = windowFixture(1)
    const startWin = windowFixture(11)
    const pipWin = windowFixture(12)
    const sendBili = vi.fn(async () => ({ status: 'accepted' as const, message: '', nextAllowedAt: null }))
    const setBiliColor = vi.fn(async () => ({ status: 'succeeded' as const, color: 65532, message: '已切换' }))
    const getBiliColors = vi.fn(async (_req: { room: string }, _signal?: AbortSignal) => ({
      platform: 'bilibili' as const, room: 'bilibili:600001', verified: true, defaultColor: 16777215, options: [], checkedAt: 1,
    }))
    const sendHuya = vi.fn(async () => ({ status: 'accepted' as const, message: '', nextAllowedAt: null, accountEpoch: 1 }))
    const getHuyaColors = vi.fn(async () => ({
      platform: 'huya' as const, room: 'huya:660000', verified: true, defaultColor: -1, options: [], checkedAt: 1,
    }))

    const { resolveConfig } = await import('../server/config')
    let relayState: 'connecting' | 'connected' = 'connected'
    const relay = {
      roomCount: 0,
      subscribe: vi.fn(() => () => {}),
      closeIdleRoom: vi.fn(),
      reconnectRoom: vi.fn(() => true),
      stateOf: vi.fn(() => relayState),
      closeAll: vi.fn(),
    }
    const platformHost = createStubPlatformHost({
      bilibili: {
        danmakuSend: {
          getState: vi.fn(async () => ({ platform: 'bilibili' as const, loggedIn: true, canSend: true, message: '' })),
          send: sendBili,
          getColors: getBiliColors,
          setColor: setBiliColor,
        },
      },
      huya: {
        danmakuSend: {
          getState: vi.fn(async () => ({ loggedIn: true, canSend: true, accountEpoch: 1, nextAllowedAt: null, message: '' })),
          send: sendHuya,
          getColors: getHuyaColors,
        },
      },
    })
    const desktop = createDesktopService({
      dataDir: 'unused',
      proxy: resolveConfig({}).proxy,
      relay: relay as unknown as import('../server/danmaku/relay').DanmakuRelay,
      registerMedia: url => url,
      platformHost,
      resolveHuyaRoom: async () => ({ room: '660000', presenterUid: 1n, topSid: 2n, subSid: 3n }),
    })
    const handlers = new Map<string, (...args: any[]) => any>()
    const ipc = { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) } as unknown as IpcMain
    const installed = installIpcHandlers(ipc, playerWin, desktop, {
      resolveBilibiliRoom: async room => room,
      allowMethod: () => true,
      allowRoom: () => true,
    })
    installed.registerWindow(startWin, { role: 'start' })
    installed.registerWindow(pipWin, { role: 'restricted' })
    const callFrom = (window: WebContents, channel: string, ...args: unknown[]) =>
      handlers.get('stream-syncer:' + channel)!(eventFor(window), ...args)
    try {
      // Start and restricted/PiP windows are strictly forbidden from all 4 danmaku color methods.
      for (const win of [startWin, pipWin]) {
        expect(await callFrom(win, 'invoke', 'getDouyuDanmakuColors', { accountId: 'a', room: '100' })).toMatchObject({ ok: false, code: 'forbidden' })
        expect(await callFrom(win, 'invoke', 'getHuyaDanmakuColors', { room: 'huya:660000' })).toMatchObject({ ok: false, code: 'forbidden' })
        expect(await callFrom(win, 'invoke', 'getBilibiliDanmakuColors', { room: 'bilibili:600001' })).toMatchObject({ ok: false, code: 'forbidden' })
        expect(await callFrom(win, 'invoke', 'setBilibiliDanmakuColor', { room: 'bilibili:600001', expectedUid: '42001', color: 65532 })).toMatchObject({ ok: false, code: 'forbidden' })
      }

      // Unsubscribed Player calls fail closed.
      expect(await callFrom(playerWin, 'invoke', 'getBilibiliDanmakuColors', { room: 'bilibili:600001' })).toMatchObject({ ok: false, code: 'room-not-subscribed' })
      expect(await callFrom(playerWin, 'invoke', 'setBilibiliDanmakuColor', { room: 'bilibili:600001', expectedUid: '42001', color: 65532 })).toMatchObject({ ok: false, code: 'room-not-subscribed' })

      // Subscribed & connected Bilibili room succeeds and forwards color cleanly.
      expect(await callFrom(playerWin, 'subscribe', 'bilibili:600001', '1')).toMatchObject({ ok: true })
      expect(await callFrom(playerWin, 'invoke', 'getBilibiliDanmakuColors', { room: 'bilibili:600001' })).toMatchObject({ ok: true })
      expect(await callFrom(playerWin, 'invoke', 'setBilibiliDanmakuColor', { room: 'bilibili:600001', expectedUid: '42001', color: 65532 })).toMatchObject({ ok: true })
      expect(setBiliColor).toHaveBeenCalledWith(
        { room: 'bilibili:600001', expectedUid: '42001', color: 65532 },
        expect.any(AbortSignal),
      )
      expect(await callFrom(playerWin, 'invoke', 'sendPlatformMessage', { room: 'bilibili:600001', expectedUid: '42001', text: '彩色', color: 65532 })).toMatchObject({ ok: true })
      expect(sendBili).toHaveBeenCalledWith(
        { room: 'bilibili:600001', expectedUid: '42001', text: '彩色', color: 65532 },
        expect.any(AbortSignal),
      )

      // Disconnected room blocks setBilibiliDanmakuColor while allowing subscribed read.
      relayState = 'connecting'
      expect(await callFrom(playerWin, 'invoke', 'setBilibiliDanmakuColor', { room: 'bilibili:600001', expectedUid: '42001', color: 16777215 })).toMatchObject({ ok: false, code: 'room-not-subscribed' })
      expect(await callFrom(playerWin, 'invoke', 'getBilibiliDanmakuColors', { room: 'bilibili:600001' })).toMatchObject({ ok: true })

      // Subscribed & connected Huya room forwards color including -1 and 0, rejects invalid color.
      relayState = 'connected'
      expect(await callFrom(playerWin, 'subscribe', 'huya:660000', '2')).toMatchObject({ ok: true })
      expect(await callFrom(playerWin, 'invoke', 'getHuyaDanmakuColors', { room: 'huya:660000' })).toMatchObject({ ok: true })
      expect(await callFrom(playerWin, 'invoke', 'sendHuyaMessage', { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '虎牙彩色', color: 0x66ff99 })).toMatchObject({ ok: true })
      expect(await callFrom(playerWin, 'invoke', 'sendHuyaMessage', { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '默认白', color: -1 })).toMatchObject({ ok: true })
      expect(await callFrom(playerWin, 'invoke', 'sendHuyaMessage', { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '非法', color: -2 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(sendHuya).toHaveBeenNthCalledWith(
        1,
        { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '虎牙彩色', color: 0x66ff99 },
        expect.any(AbortSignal),
      )
      expect(sendHuya).toHaveBeenNthCalledWith(
        2,
        { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '默认白', color: -1 },
        expect.any(AbortSignal),
      )

      // Unsubscribing aborts an in-flight room color read and rejects its late result.
      let capturedSignal: AbortSignal | undefined
      let resolveSlowColors!: (value: unknown) => void
      getBiliColors.mockImplementationOnce((_req: { room: string }, signal?: AbortSignal) => {
        capturedSignal = signal
        return new Promise(resolve => { resolveSlowColors = resolve }) as never
      })
      const inFlightRead = callFrom(playerWin, 'invoke', 'getBilibiliDanmakuColors', { room: 'bilibili:600001' })
      await vi.waitFor(() => expect(capturedSignal).toBeDefined())
      expect(capturedSignal!.aborted).toBe(false)
      expect(await callFrom(playerWin, 'unsubscribe', '1')).toMatchObject({ ok: true })
      expect(capturedSignal!.aborted).toBe(true)
      resolveSlowColors({ platform: 'bilibili', room: 'bilibili:600001', verified: true, defaultColor: 16777215, options: [], checkedAt: 1 })
      expect(await inFlightRead).toMatchObject({ ok: false, code: 'subscription-cancelled' })
    } finally {
      installed.dispose()
      desktop.dispose()
      platformHost.dispose()
    }
  })

  it('separates Bilibili room format validation from plugin ownership when wired solely through PlatformHostRouter (B3)', async () => {
    const { PlatformHostRouter } = await import('./plugins/platformHost')

    // 1. Missing/disabled platform-bilibili -> valid `bilibili:25` returns `plugin-required` (NOT `bad-room`),
    // while malformed `bilibili:abc` fails format validation with `bad-room` and 0 resolveRoom calls!
    const missingHost = new PlatformHostRouter()
    const missingResolveRoomSpy = vi.fn(async () => ({ ok: false as const, code: 'not-available', message: 'unexpected' }))
    missingHost.bindTransport({
      callPlatform: missingResolveRoomSpy,
      openDanmakuSession: async () => ({ ok: true, value: {} }),
      closeDanmakuSession: async () => {},
      queryDanmakuSession: async () => ({ ok: true, value: null }),
    })
    const missingFixture = fixture({ platformHost: missingHost })
    try {
      expect(await missingFixture.call('subscribe', 'bilibili:25', '1')).toMatchObject({
        ok: false,
        code: 'plugin-required',
      })
      expect(await missingFixture.call('subscribe', 'bilibili:abc', '2')).toMatchObject({
        ok: false,
        code: 'bad-room',
      })
      expect(missingResolveRoomSpy).not.toHaveBeenCalled()
      expect(missingFixture.subscribe).not.toHaveBeenCalled()
    } finally {
      missingFixture.installed.dispose()
      missingHost.dispose()
    }

    // 2. While static catalog is still preparing (`deferCatalogReady: true`), `bilibili:25` waits for catalog
    // readiness and normalizes through the installed Bilibili plugin, while `bilibili:abc` is rejected immediately
    // with `bad-room` and 0 plugin `resolveRoom` calls in BOTH catalog-pending AND plugin-ready states!
    const deferredHost = new PlatformHostRouter({ deferCatalogReady: true, readyTimeoutMs: 5_000 })
    const resolveRoomSpy = vi.fn(async (_pluginId: string, _gen: number, platformId: string, op: string, args: unknown) => {
      if (platformId === 'bilibili' && op === 'resolveRoom' && (args as { input?: string })?.input === '25') {
        return {
          ok: true as const,
          value: { roomId: '21452505', canonicalRoom: 'bilibili:21452505', displayRoom: '25' },
        }
      }
      return { ok: false as const, code: 'not-available', message: 'unexpected' }
    })
    deferredHost.bindTransport({
      callPlatform: resolveRoomSpy,
      openDanmakuSession: async () => ({ ok: true, value: {} }),
      closeDanmakuSession: async () => {},
      queryDanmakuSession: async () => ({ ok: true, value: null }),
    })
    let markCatalogWaiting!: () => void
    const catalogWaiting = new Promise<void>(resolve => { markCatalogWaiting = resolve })
    const origWhenCatalogPrepared = deferredHost.whenCatalogPrepared.bind(deferredHost)
    vi.spyOn(deferredHost, 'whenCatalogPrepared').mockImplementation((sig, ms) => {
      markCatalogWaiting()
      return origWhenCatalogPrepared(sig, ms)
    })
    const deferredFixture = fixture({ platformHost: deferredHost })
    try {
      // Malformed room rejected while catalog is pending — 0 resolveRoom calls!
      expect(await deferredFixture.call('subscribe', 'bilibili:abc', '2')).toMatchObject({
        ok: false,
        code: 'bad-room',
      })
      expect(resolveRoomSpy).not.toHaveBeenCalled()

      const pendingSub = deferredFixture.call('subscribe', 'bilibili:25', '1')
      // Deterministically wait until IPC handler enters `platformHost.whenCatalogPrepared(...)`!
      await catalogWaiting
      expect(resolveRoomSpy).not.toHaveBeenCalled()

      deferredHost.beginPluginActivation('fy1.platform-bilibili', 1, [{
        id: 'bilibili',
        label: '哔哩哔哩',
        domains: ['live.bilibili.com'],
        capabilities: ['stream', 'danmaku'],
      }])
      deferredHost.registerPlatformDescriptor('fy1.platform-bilibili', 1, {
        id: 'bilibili',
        label: '哔哩哔哩',
        domains: ['live.bilibili.com'],
        mediaHosts: [],
        socketHosts: [],
        capabilities: ['stream', 'danmaku'],
        methods: {
          matchInput: false,
          resolveRoom: true,
          resolveStream: true,
          danmaku: true,
          danmakuQuery: false,
          danmakuSend: false,
          danmakuSendColors: false,
          danmakuSendSetColor: false,
          search: false,
          roomMetadata: false,
          following: false,
          followingStatus: false,
          roomFeatures: false,
        },
      }, false)
      deferredHost.completePluginActivation('fy1.platform-bilibili', 1, true)
      deferredHost.markCatalogPrepared()

      expect(await pendingSub).toEqual({
        ok: true,
        value: { ok: true, room: 'bilibili:21452505' },
      })
      expect(resolveRoomSpy).toHaveBeenCalledTimes(1)
      expect(deferredFixture.subscribe).toHaveBeenLastCalledWith('bilibili:21452505', expect.any(Object))

      // Malformed room STILL rejected as `bad-room` with 0 additional plugin resolveRoom calls when plugin is ready!
      expect(await deferredFixture.call('subscribe', 'bilibili:abc', '3')).toMatchObject({
        ok: false,
        code: 'bad-room',
      })
      expect(resolveRoomSpy).toHaveBeenCalledTimes(1)
    } finally {
      deferredFixture.installed.dispose()
      deferredHost.dispose()
    }
  })
})
