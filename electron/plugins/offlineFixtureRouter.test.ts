import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../../server/config'
import type { NetworkWebSocketLike } from '../../server/danmaku/types'
import { PluginAuthBridge } from './authBridge'
import { DouyuPluginBridge } from './douyuBridge'
import { PluginNetworkBridge } from './networkBridge'
import { OFFLINE_LAYER_PRIORITY, PluginOfflineFixtureRouter } from './offlineFixtureRouter'
import { createSavedRoomOfflineNetHandler } from './savedRoomOfflineAdapter'
import { PluginSocketBridge } from './socketBridge'
import { PluginToolsBridge } from './toolsBridge'
import type { SavedRoomMetadata } from '../featureContracts'

function makeNoopSocket(): NetworkWebSocketLike {
  return {
    binaryType: 'arraybuffer',
    send() {},
    close() {},
    addEventListener() {},
  }
}

describe('PluginOfflineFixtureRouter & fail-closed offline bridges', () => {
  it('composes prioritized layers without clobbering sibling platform fixtures', async () => {
    const router = new PluginOfflineFixtureRouter()
    const hits: string[] = []

    router.registerLayer('douyu', {
      net: async (input) => {
        if (input.url === 'https://m.douyu.com/288016') {
          hits.push('douyu')
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: 'douyu-html', dispatched: true }
        }
        return null
      },
      socket: (input) => (input.url.includes('danmuproxy.douyu.com') ? makeNoopSocket() : null),
    }, OFFLINE_LAYER_PRIORITY.douyu)

    router.registerLayer('huya', {
      net: async (input) => {
        if (input.url === 'https://www.huya.com/660000') {
          hits.push('huya')
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: 'huya-html', dispatched: true }
        }
        return null
      },
      auth: {
        getStatus: (platform) => platform === 'huya'
          ? { platform: 'huya', loggedIn: true, busy: false, revision: '2', uid: '54321' }
          : null,
      },
    }, OFFLINE_LAYER_PRIORITY.platformSend)

    // Registering a top-priority transport layer overrides matching URLs without wiping douyu or huya layers!
    router.registerLayer('transport', {
      net: async (input) => {
        if (input.url === 'https://www.huya.com/660000') {
          hits.push('transport-override')
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: 'override-html', dispatched: true }
        }
        return null
      },
    }, OFFLINE_LAYER_PRIORITY.transport)

    const sig = new AbortController().signal
    const r1 = await router.netHandler({ url: 'https://m.douyu.com/288016', method: 'GET' }, sig)
    expect(r1?.bodyText).toBe('douyu-html')

    const r2 = await router.netHandler({ url: 'https://www.huya.com/660000', method: 'GET' }, sig)
    expect(r2?.bodyText).toBe('override-html')

    // Removing the transport layer restores huya immediately while keeping douyu intact.
    router.unregisterLayer('transport')
    const r3 = await router.netHandler({ url: 'https://www.huya.com/660000', method: 'GET' }, sig)
    expect(r3?.bodyText).toBe('huya-html')

    const authStatus = await router.authHandler.getStatus?.('huya')
    expect(authStatus).toMatchObject({ platform: 'huya', loggedIn: true, uid: '54321' })
    expect(await router.authHandler.getStatus?.('bilibili')).toBeNull()
    expect(hits).toEqual(['douyu', 'transport-override', 'huya'])
  })

  it('enforces strict fail-closed rejection on unmatched net, stream, socket, ytdlp, and douyuBridge calls', async () => {
    const fetchSpy = vi.fn(async () => new Response('must-not-run', { status: 200 }))
    const resolveSpy = vi.fn(async () => ['93.184.216.34'])
    const ytdlpSpy = vi.fn(async () => ({ id: 'should-not-run' }))

    const router = new PluginOfflineFixtureRouter()
    const authBridge = new PluginAuthBridge({ offlineAuthHandler: router.authHandler })
    const douyuBridge = new DouyuPluginBridge({
      userDataDir: 'C:/nonexistent-offline-test',
      proxy: resolveConfig({}).proxy,
      resolveRoom: async () => ({ ok: false, code: 'invalid' } as never),
      emitHostEvent: () => {},
      fetchImpl: fetchSpy as unknown as typeof fetch,
      offlineFailClosed: true,
    })
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      douyuBridge,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      resolve: resolveSpy,
      offlineNetHandler: router.netHandler,
      offlineStreamHandler: router.streamHandler,
      offlineFailClosed: true,
    })
    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: router.socketHandler,
      offlineFailClosed: true,
    })
    const toolsBridge = new PluginToolsBridge({
      authBridge,
      runYtDlp: ytdlpSpy,
      offlineYtDlpHandler: router.ytdlpHandler,
      offlineFailClosed: true,
    })

    // 1. Unmatched HTTP net.request fails closed without touching fetch or DNS
    await expect(
      networkBridge.request('test:1', 1, { url: 'https://api.live.bilibili.com/unmocked', method: 'GET' }),
    ).rejects.toThrow('默认离线测试禁止插件网络请求')

    // 2. Unmatched Douyu HTTP request fails closed inside DouyuPluginBridge without touching fetch
    await expect(
      networkBridge.request('test:1', 1, { url: 'https://www.douyu.com/unmocked', method: 'GET', platform: 'douyu' }),
    ).rejects.toThrow('默认离线测试禁止斗鱼插件网络请求')

    // 3. Unmatched openStream fails closed without touching fetch or DNS
    await expect(
      networkBridge.openStream('test:1', { url: 'https://slice.huya.com/unmocked', method: 'GET' }),
    ).rejects.toThrow('默认离线测试禁止插件流式请求')

    // 4. Unmatched openSocket fails closed without opening a real WebSocket
    await expect(
      socketBridge.openSocket(
        'test:1',
        'fy1.test',
        1,
        { url: 'wss://broadcastlv.chat.bilibili.com:2245/sub', platform: 'bilibili' },
        ['*.chat.bilibili.com'],
        () => {},
      ),
    ).rejects.toThrow('默认离线测试禁止插件 WebSocket 连接')

    // 5. Unmatched runYtDlp fails closed without invoking external yt-dlp runner
    await expect(
      toolsBridge.runYtDlp('fy1.platform-ytdlp-generic', 1, {
        url: 'https://kick.com/unmocked',
        anonymous: true,
        allowGeneric: true,
        platform: 'ytdlp-generic',
      }),
    ).rejects.toThrow('默认离线测试禁止插件调用外部 yt-dlp')

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(ytdlpSpy).not.toHaveBeenCalled()

    networkBridge.dispose()
    socketBridge.dispose()
    toolsBridge.dispose()
    douyuBridge.dispose()
    authBridge.dispose()
  })

  it('synthesizes Douyu and YouTube saved-room wire responses and returns 503 when fixture is null', async () => {
    const map = new Map<string, SavedRoomMetadata | null>()
    map.set('100', {
      roomId: '100',
      url: 'https://www.douyu.com/100',
      nickname: '测试主播',
      title: '缓存中的直播标题',
      avatarUrl: null,
      coverUrl: null,
      status: 'offline',
      lastStartedAt: Date.now() - 3_600_000,
      startTimeSource: 'platform',
      collectedAt: Date.now(),
    })
    map.set('We5j4c4AcDg', {
      roomId: 'UC1234567890123456789012',
      url: 'https://www.youtube.com/channel/UC1234567890123456789012/live',
      nickname: 'YouTube 测试主播',
      title: 'YouTube 当前直播标题',
      avatarUrl: null,
      coverUrl: null,
      status: 'live',
      lastStartedAt: Date.now() - 60_000,
      startTimeSource: 'platform',
      collectedAt: Date.now(),
    })

    const handler = createSavedRoomOfflineNetHandler(map)
    const sig = new AbortController().signal

    const douyuMobile = await handler({ url: 'https://m.douyu.com/100', method: 'GET' }, sig)
    expect(douyuMobile?.ok).toBe(true)
    expect(douyuMobile?.bodyText).toContain('"rid":100')

    const douyuBetard = await handler({ url: 'https://www.douyu.com/betard/100', method: 'GET' }, sig)
    expect(douyuBetard?.ok).toBe(true)
    expect(JSON.parse(douyuBetard!.bodyText)).toMatchObject({
      room: { room_id: 100, show_status: 2, videoLoop: 0, nickname: '测试主播', room_name: '缓存中的直播标题' },
    })

    const ytWatch = await handler({ url: 'https://www.youtube.com/watch?v=We5j4c4AcDg', method: 'GET' }, sig)
    expect(ytWatch?.ok).toBe(true)
    expect(ytWatch?.bodyText).toContain('ytInitialPlayerResponse')
    expect(ytWatch?.bodyText).toContain('YouTube 当前直播标题')

    // Clearing a fixture to null explicitly returns HTTP 503 (never falls through to network!)
    map.set('100', null)
    const failedBetard = await handler({ url: 'https://www.douyu.com/betard/100', method: 'GET' }, sig)
    expect(failedBetard?.ok).toBe(false)
    expect(failedBetard?.status).toBe(503)
  })

  it('does not leave PluginAuthBridge stuck busy after notifyAuthChanged({ busy: true }) -> notifyAuthChanged() when offlineHandler falls through to real logins', async () => {
    let busy = false
    let rev = '1'
    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
    const router = new PluginOfflineFixtureRouter()
    // Simulate douyin saved-login mode where offline auth returns null so real LoginManager handles auth.
    router.registerLayer('douyin', {
      auth: {
        getStatus: () => null,
        getRevisionSync: () => null,
      },
    }, OFFLINE_LAYER_PRIORITY.platformSend)

    const authBridge = new PluginAuthBridge({
      offlineAuthHandler: router.authHandler,
      logins: {
        localLoginStatus: async () => ({
          youtube: { ...emptyLogin },
          twitch: { ...emptyLogin },
          douyu: { ...emptyLogin },
          bilibili: { ...emptyLogin },
          huya: { ...emptyLogin },
          douyin: { ...emptyLogin, loggedIn: true, cookieCount: 1, authKeysPresent: ['sessionid'] },
        }),
        loginInProgress: () => busy,
        readRevision: () => rev,
        cookieHeader: async () => 'sessionid=saved',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => null,
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    busy = true
    authBridge.notifyAuthChanged('douyin', { busy: true })
    expect(authBridge.getRevisionSync('douyin').busy).toBe(true)

    busy = false
    rev = '2'
    authBridge.notifyAuthChanged('douyin')
    expect(authBridge.getRevisionSync('douyin')).toEqual({ revision: '2', busy: false })
    const status = await authBridge.getStatus('douyin')
    expect(status).toMatchObject({ platform: 'douyin', loggedIn: true, busy: false, revision: '2' })

    authBridge.dispose()
  })
})
