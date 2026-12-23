import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig, type ProxyConfig } from '../server/config'
import { DanmakuRelay } from '../server/danmaku/relay'
import type { DanmakuClient } from '../server/danmaku/types'
import type { NetworkContext } from '../server/networkPolicy'
import type { HuyaOnTvSnapshot } from '../server/platforms/huyaOnTv'
import type {
  PluginNetSocketAuthGuard,
  PluginNetSocketHandle,
  PluginNetStreamHandle,
} from '../packages/plugin-sdk'
import { HuyaRoomClient, type HuyaDanmakuNetDeps, type HuyaRoomClientDeps } from '../plugins/platform-huya/src/backend/danmakuClient'
import { HuyaMessageSender } from '../plugins/platform-huya/src/backend/danmakuSender'
import { resolveHuyaRoomIdentity } from '../plugins/platform-huya/src/backend/streamResolver'
import { installMainTestHook, resolveIsolatedUserDataDir } from './isolatedUserData'
import {
  HUYA_FIXTURE_PRESENTER_UID,
  HUYA_FIXTURE_ROOM,
  HUYA_FIXTURE_SUB_SID,
  HUYA_FIXTURE_TOP_SID,
  HuyaMessageFixtures,
} from './huyaMessageFixtures'
import { PluginAuthBridge } from './plugins/authBridge'
import { PluginNetworkBridge } from './plugins/networkBridge'
import { OFFLINE_LAYER_PRIORITY, PluginOfflineFixtureRouter } from './plugins/offlineFixtureRouter'
import { PluginSocketBridge, type PluginSocketWireEvent } from './plugins/socketBridge'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  vi.useRealTimers()
})

interface OfflineHuyaWiringOptions {
  readonly packaged: boolean
  readonly offlineE2e: boolean
  readonly proxy: ProxyConfig
  readonly cookieHeader: (url?: string) => Promise<string>
  readonly readCredentials?: () => Promise<unknown>
  readonly isLoginBusy: () => boolean
  readonly network: () => NetworkContext
  readonly onTvSnapshot?: (snapshot: HuyaOnTvSnapshot) => void
  readonly now?: () => number
}

function createOfflineHuyaWiring(options: OfflineHuyaWiringOptions) {
  const activeFixture = !options.packaged && options.offlineE2e ? new HuyaMessageFixtures({ now: options.now }) : null
  const router = !options.packaged && options.offlineE2e ? new PluginOfflineFixtureRouter() : null
  if (router && activeFixture) {
    router.registerLayer('huya', {
      net: (input, signal) => activeFixture.pluginNetRequest(input, signal),
      stream: async (input, signal) => {
        const chunks = activeFixture.openPluginSliceStream(input.url, signal)
        if (!chunks) return null
        return {
          status: 200,
          ok: true,
          url: input.url,
          headers: { 'content-type': 'application/octet-stream' },
          chunks,
        }
      },
      socket: input => (new URL(input.url).hostname === 'cdnws.api.huya.com' ? activeFixture.openPluginSocket() : null),
      auth: {
        getStatus: platform => (platform === 'huya' ? activeFixture.pluginAuthStatus() : null),
        getRevisionSync: platform => (platform === 'huya' ? activeFixture.pluginAuthRevision() : null),
        getCredentialRevisionSync: platform => (platform === 'huya' ? activeFixture.pluginCredentialRevision() : null),
        getCookieHeader: async (platform, url) => (platform === 'huya' ? activeFixture.header(url) : undefined),
        getPlatformCredentials: async (platform, scope) => (platform === 'huya' ? activeFixture.pluginCredentialSnapshot(scope) : undefined),
      },
    }, OFFLINE_LAYER_PRIORITY.platformSend)
  }

  const logins = {
    localLoginStatus: async () => { throw new Error('Live localLoginStatus forbidden in offline mode') },
    loginInProgress: () => options.isLoginBusy(),
    readRevision: () => '0',
    cookieHeader: async (_platform: string, url?: string) => options.cookieHeader(url),
    twitchAuthorization: async () => { throw new Error('Live twitchAuthorization forbidden in offline mode') },
    readHuyaSendCredentials: async () => (options.readCredentials ? options.readCredentials() : options.cookieHeader('https://cdnws.api.huya.com/')) as never,
    douyinSigningMaterial: async () => { throw new Error('Live douyinSigningMaterial forbidden in offline mode') },
    withYoutubeReadOnlyCookies: async () => { throw new Error('Live withYoutubeReadOnlyCookies forbidden in offline mode') },
  }

  const authBridge = new PluginAuthBridge({
    logins: logins as never,
    ...(router ? { offlineAuthHandler: router.authHandler } : {}),
    offlineFailClosed: options.packaged && options.offlineE2e,
  })
  const networkBridge = new PluginNetworkBridge({
    proxy: options.proxy,
    authBridge,
    network: () => options.network(),
    mediaNetwork: () => options.network(),
    ...(router ? {
      offlineNetHandler: router.netHandler,
      offlineStreamHandler: router.streamHandler,
    } : {}),
    offlineFailClosed: options.offlineE2e,
    now: options.now,
  })
  const socketBridge = new PluginSocketBridge({
    authBridge,
    network: () => options.network(),
    ...(router ? { offlineSocketHandler: router.socketHandler } : {}),
    offlineFailClosed: options.offlineE2e,
  })

  const ownerKey = 'fy1.platform-huya:1'
  const net: HuyaDanmakuNetDeps = {
    request(input, signal) {
      const reqId = signal ? `huya-req-${Math.random().toString(36).slice(2)}` : undefined
      const onAbort = reqId ? () => networkBridge.abortRequest(ownerKey, reqId) : undefined
      if (signal && onAbort) {
        if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
      }
      return networkBridge.request(ownerKey, 1, {
        ...input,
        ...(reqId ? { requestId: reqId } : {}),
      }).finally(() => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      })
    },
    async openStream(input, signal): Promise<PluginNetStreamHandle> {
      const reqId = signal ? `huya-stream-${Math.random().toString(36).slice(2)}` : undefined
      const onAbort = reqId ? () => networkBridge.abortStreamOpen(ownerKey, reqId) : undefined
      if (signal && onAbort) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const opened = await networkBridge.openStream(ownerKey, input, reqId).finally(() => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      })
      const close = () => { void networkBridge.closeStream(ownerKey, opened.streamId) }
      if (signal) {
        if (signal.aborted) close()
        else signal.addEventListener('abort', close, { once: true })
      }
      return {
        ...opened,
        async readChunk() {
          const pulled = await networkBridge.pullStream(ownerKey, opened.streamId)
          return pulled.done ? null : pulled.chunk
        },
        close,
      }
    },
    async openSocket(input): Promise<PluginNetSocketHandle> {
      const openListeners = new Set<() => void>()
      const messageListeners = new Set<(data: string | Uint8Array) => void>()
      const closeListeners = new Set<(event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void>()
      const errorListeners = new Set<(message: string) => void>()
      let opened = false
      const pendingEvents: PluginSocketWireEvent[] = []
      const dispatch = (evt: PluginSocketWireEvent) => {
        if (evt.kind === 'open') {
          opened = true
          for (const l of [...openListeners]) l()
        } else if (evt.kind === 'message') {
          for (const l of [...messageListeners]) l(evt.data)
        } else if (evt.kind === 'close') {
          for (const l of [...closeListeners]) l({ code: evt.code, reason: evt.reason, wasClean: evt.wasClean })
        } else if (evt.kind === 'error') {
          for (const l of [...errorListeners]) l(evt.message)
        }
      }
      const { socketId } = await socketBridge.openSocket(
        ownerKey,
        'fy1.platform-huya',
        1,
        input,
        ['cdnws.api.huya.com'],
        evt => {
          if (evt.kind === 'open' && openListeners.size === 0) {
            opened = true
            pendingEvents.push(evt)
            return
          }
          dispatch(evt)
        },
      )
      return {
        socketId,
        send: data => socketBridge.send(ownerKey, socketId, data),
        sendWithAuth: async (data, guard: PluginNetSocketAuthGuard) => socketBridge.sendWithAuth(ownerKey, socketId, data, guard),
        close: (code, reason) => socketBridge.close(ownerKey, socketId, code, reason),
        onOpen(listener) {
          openListeners.add(listener)
          if (opened) queueMicrotask(() => { if (openListeners.has(listener)) listener() })
          return () => { openListeners.delete(listener) }
        },
        onMessage(listener) {
          messageListeners.add(listener)
          return () => { messageListeners.delete(listener) }
        },
        onClose(listener) {
          closeListeners.add(listener)
          return () => { closeListeners.delete(listener) }
        },
        onError(listener) {
          errorListeners.add(listener)
          return () => { errorListeners.delete(listener) }
        },
      }
    },
  }

  const auth = {
    getStatus: (platform: string) => authBridge.getStatus(platform),
    getCookieHeader: (platform: string, url: string, opts?: { readonly accountId?: string }) =>
      authBridge.getCookieHeader(platform, url, opts),
    getPlatformCredentials: <T = unknown>(platform: string, scope?: string) =>
      authBridge.getPlatformCredentials(platform, scope) as Promise<T | null>,
  }

  const huyaMessages = new HuyaMessageSender({ net, auth, now: options.now })
  const relayHuyaDeps: HuyaRoomClientDeps = {
    net,
    selfIdentity: () => huyaMessages.verifiedIdentity(),
    currentAccountEpoch: () => huyaMessages.currentAccountEpoch(),
    now: options.now,
    ...(options.onTvSnapshot ? { onTv: { onSnapshot: options.onTvSnapshot } } : {}),
  }

  return {
    fixture: activeFixture,
    net,
    huyaMessages,
    relayHuyaDeps,
    dispose() {
      huyaMessages.dispose()
      socketBridge.dispose()
      networkBridge.dispose()
      authBridge.dispose()
    },
  }
}

describe('Huya offline production wiring isolation (M2 / M3 / M5)', () => {
  it('isolates ALL 3 real HuyaRoomClient sub-clients (cdnws, slice, onTv) pre-enable while keeping send fail-closed with zero real network/storage access', async () => {
    vi.useFakeTimers()
    let clock = 100_000
    vi.setSystemTime(clock)

    // Poison global fetch and all live callbacks to prove zero live calls occur.
    const poisonedFetch = vi.fn(() => { throw new Error('Live global fetch forbidden in offline mode') })
    globalThis.fetch = poisonedFetch as unknown as typeof fetch
    const liveCookieHeader = vi.fn(async () => { throw new Error('Real cookie store forbidden in offline mode') })
    const liveNetwork = vi.fn(() => { throw new Error('Live OS network proxy lookup forbidden in offline mode') })
    const onTvSnapshots: HuyaOnTvSnapshot[] = []

    const wiring = createOfflineHuyaWiring({
      packaged: false,
      offlineE2e: true,
      proxy: resolveConfig({}).proxy,
      cookieHeader: liveCookieHeader,
      isLoginBusy: () => false,
      network: liveNetwork,
      onTvSnapshot: snapshot => onTvSnapshots.push(snapshot),
      now: () => clock,
    })

    expect(wiring.fixture).not.toBeNull()
    expect(wiring.fixture!.enabled).toBe(false)

    // 1) Pre-enable send path stays strictly fail-closed and touches zero cookies or network.
    expect(await wiring.huyaMessages.state()).toMatchObject({
      loggedIn: false,
      canSend: false,
      loginState: 'signed-out',
    })
    expect(await wiring.huyaMessages.send({
      room: `huya:${HUYA_FIXTURE_ROOM}`,
      expectedUid: '54321',
      expectedEpoch: 1,
      text: '未启用夹具不得发送',
    })).toMatchObject({ status: 'waiting-user', nextAllowedAt: null })
    expect(wiring.fixture!.snapshot()).toMatchObject({
      enabled: false,
      sendCookieReads: 0,
      sendSocketOpens: 0,
      sent: [],
    })

    // 2) Pre-enable receive path wires real DanmakuRelay -> real HuyaRoomClient (cdnws + slice + onTv) completely offline.
    const relay = new DanmakuRelay({
      createClient: (_platform, room, events) => new HuyaRoomClient(room, events as never, {
        ...wiring.relayHuyaDeps,
        onTv: {
          onSnapshot: snapshot => {
            onTvSnapshots.push(snapshot)
            events.onExtra?.('huya-on-tv', snapshot)
          },
        },
      }) as unknown as DanmakuClient,
    })
    const events: Array<{ event: string; data: unknown }> = []
    const release = relay.subscribe(`huya:${HUYA_FIXTURE_ROOM}`, {
      write: (event, data) => { events.push({ event, data }) },
      close: () => {},
    })
    expect(release).not.toBeNull()

    // Flush microtasks so cdnws registration (16->17), slice signature+padding packet, and OnTV poll all settle.
    await vi.advanceTimersByTimeAsync(50)
    expect(relay.stateOf(`huya:${HUYA_FIXTURE_ROOM}`)).toBe('connected')
    expect(onTvSnapshots.some(s => s.status === 'none' && s.room === `huya:${HUYA_FIXTURE_ROOM}`)).toBe(true)
    expect(events.some(e => e.event === 'huya-on-tv' && (e.data as HuyaOnTvSnapshot).status === 'none')).toBe(true)

    // Also inspect real HuyaRoomClient diagnostics directly using the exact wiring.relayHuyaDeps to prove BOTH cdnws and slice reach 'connected'.
    const directClient = new HuyaRoomClient(HUYA_FIXTURE_ROOM, { onMessage: () => {}, onState: () => {} }, wiring.relayHuyaDeps)
    directClient.connect()
    await vi.advanceTimersByTimeAsync(50)
    expect(directClient.diagnostics.sources.cdnws.state).toBe('connected')
    expect(directClient.diagnostics.sources.slice.state).toBe('connected')

    // Advance > 135s (beyond cdnws INBOUND_TIMEOUT_MS) and verify heartbeats keep BOTH transports healthy!
    for (let step = 0; step < 3; step++) {
      clock += 60_000
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(relay.stateOf(`huya:${HUYA_FIXTURE_ROOM}`)).toBe('connected')
    expect(directClient.diagnostics.sources.cdnws.state).toBe('connected')
    expect(directClient.diagnostics.sources.slice.state).toBe('connected')
    const snap = wiring.fixture!.snapshot()
    expect(snap.receiveSocketOpens).toBe(2)
    expect(snap.receiveHeartbeats).toBeGreaterThanOrEqual(4)
    expect(snap.sliceSignalRequests).toBe(2)
    expect(snap.sliceStreamOpens).toBe(2)
    expect(snap.onTvPanelReads).toBeGreaterThanOrEqual(2)

    // Clean close tears down cleanly with zero leaked timers/network.
    directClient.close()
    release!()
    relay.closeIdleRoom(`huya:${HUYA_FIXTURE_ROOM}`)
    expect(relay.roomCount).toBe(0)
    wiring.dispose()

    // Absolute zero live calls!
    expect(poisonedFetch).not.toHaveBeenCalled()
    expect(liveCookieHeader).not.toHaveBeenCalled()
    expect(liveNetwork).not.toHaveBeenCalled()
  })

  it('verifies full outgoing TARS+MD5 wire shape and zero send-path side effects on room-locked / missing-channel / unverified-cookie (M3)', async () => {
    const poisonedFetch = vi.fn(() => { throw new Error('Live fetch forbidden') })
    globalThis.fetch = poisonedFetch as unknown as typeof fetch

    const wiring = createOfflineHuyaWiring({
      packaged: false,
      offlineE2e: true,
      proxy: resolveConfig({}).proxy,
      cookieHeader: async () => { throw new Error('Real cookie store forbidden') },
      isLoginBusy: () => false,
      network: () => { throw new Error('Live network forbidden') },
    })
    const fixture = wiring.fixture!

    // 1) Accepted scenario verifies full TARS + MD5 + distinct synthetic IDs (100001 / 100002 / 100003).
    fixture.enable('accepted')
    expect(await wiring.huyaMessages.state(undefined, true)).toMatchObject({ loggedIn: true, canSend: true, uid: '54321', accountEpoch: 1 })
    const accepted = await wiring.huyaMessages.send({
      room: `huya:${HUYA_FIXTURE_ROOM}`,
      expectedUid: '54321',
      expectedEpoch: 1,
      text: '完整线协议校验',
    })
    expect(accepted).toMatchObject({ status: 'accepted', message: '', accountEpoch: 1, diagnostic: { reason: 'receipt-received', rpcCode: 0, platformCode: 0 } })
    expect(typeof accepted.echoKey).toBe('string')
    expect(fixture.snapshot().sent).toEqual([{
      room: HUYA_FIXTURE_ROOM,
      text: '完整线协议校验',
      uid: '54321',
      topSid: String(HUYA_FIXTURE_TOP_SID),
      subSid: String(HUYA_FIXTURE_SUB_SID),
      presenterUid: String(HUYA_FIXTURE_PRESENTER_UID),
      requestId: 1,
      verifiedCookie: true,
    }])
    expect(fixture.snapshot().verifyRequests).toBe(1)

    // 2) room-locked and missing-channel MUST have 0 sendCookieReads and 0 sendSocketOpens (M3)!
    for (const [scenario, expectedStatus, expectedReason] of [
      ['room-locked', 'waiting-user', 'room-locked'],
      ['missing-channel', 'failed', 'channel-unavailable'],
    ] as const) {
      wiring.dispose()
      const fresh = createOfflineHuyaWiring({
        packaged: false,
        offlineE2e: true,
        proxy: resolveConfig({}).proxy,
        cookieHeader: async () => { throw new Error('Real cookie store forbidden') },
        isLoginBusy: () => false,
        network: () => { throw new Error('Live network forbidden') },
      })
      fresh.fixture!.enable(scenario)
      const outcome = await fresh.huyaMessages.send({
        room: `huya:${HUYA_FIXTURE_ROOM}`,
        expectedUid: '54321',
        expectedEpoch: 1,
        text: '不得打开WS',
      })
      expect(outcome).toMatchObject({
        status: expectedStatus,
        nextAllowedAt: null,
        diagnostic: { reason: expectedReason },
      })
      const snap = fresh.fixture!.snapshot()
      expect(snap.roomPageReads).toBe(1)
      expect(snap.sendCookieReads).toBe(0)
      expect(snap.sendSocketOpens).toBe(0)
      expect(snap.sent).toEqual([])
      fresh.dispose()
    }

    // 3) unverified-cookie blocks send before WS socket creation.
    const unverified = createOfflineHuyaWiring({
      packaged: false,
      offlineE2e: true,
      proxy: resolveConfig({}).proxy,
      cookieHeader: async () => { throw new Error('Real cookie store forbidden') },
      isLoginBusy: () => false,
      network: () => { throw new Error('Live network forbidden') },
    })
    unverified.fixture!.enable('unverified-cookie')
    expect(await unverified.huyaMessages.state(undefined, true)).toMatchObject({ loggedIn: true, canSend: false })
    expect(await unverified.huyaMessages.send({
      room: `huya:${HUYA_FIXTURE_ROOM}`,
      expectedUid: '54321',
      expectedEpoch: 1,
      text: '未校验作用域',
    })).toMatchObject({ status: 'waiting-user', nextAllowedAt: null, detail: { code: 'huya-send-cookie-unavailable' } })
    expect(unverified.fixture!.snapshot().sendSocketOpens).toBe(0)
    unverified.dispose()

    // 4) hold-after-verify pauses after VerifyCookieReq so cancellation aborts before sendMessage dispatches!
    const held = createOfflineHuyaWiring({
      packaged: false,
      offlineE2e: true,
      proxy: resolveConfig({}).proxy,
      cookieHeader: async () => { throw new Error('Real cookie store forbidden') },
      isLoginBusy: () => false,
      network: () => { throw new Error('Live network forbidden') },
    })
    held.fixture!.enable('hold-after-verify')
    const abortCtrl = new AbortController()
    const inFlight = held.huyaMessages.send({
      room: `huya:${HUYA_FIXTURE_ROOM}`,
      expectedUid: '54321',
      expectedEpoch: 1,
      text: '中途中止测试',
    }, abortCtrl.signal)
    await vi.waitFor(() => expect(held.fixture!.snapshot().verifyRequests).toBe(1))
    abortCtrl.abort()
    held.fixture!.releasePendingVerify()
    expect(await inFlight).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(held.fixture!.snapshot().sent).toEqual([])
    held.dispose()

    expect(poisonedFetch).not.toHaveBeenCalled()
  })

  it('enforces H3 strict offline launcher guard against custom executable/appDir, live flags, and real profile overlap', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { assertStrictOfflineLaunch } = await import('../e2e/offlineGuard')

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-h3-guard-'))
    try {
      const fakeProject = path.join(tmp, 'workspace')
      const fakeMain = path.join(fakeProject, 'dist', 'electron', 'main.cjs')
      const fakeDataRoot = path.join(fakeProject, 'e2e', '.data')
      const fakeDataDir = path.join(fakeDataRoot, 'run-123456')
      const fakeAppData = path.join(tmp, 'Roaming')
      const fakeLocalAppData = path.join(tmp, 'Local')
      const fakeHome = path.join(tmp, 'Home')
      fs.mkdirSync(path.dirname(fakeMain), { recursive: true })
      fs.writeFileSync(fakeMain, '// stub')
      fs.mkdirSync(fakeDataRoot, { recursive: true })
      fs.mkdirSync(path.join(fakeAppData, 'Fy1Sync'), { recursive: true })
      fs.mkdirSync(path.join(fakeAppData, 'Stream Syncer'), { recursive: true })
      fs.mkdirSync(fakeLocalAppData, { recursive: true })
      fs.mkdirSync(fakeHome, { recursive: true })

      const baseEnv: NodeJS.ProcessEnv = {
        APPDATA: fakeAppData,
        LOCALAPPDATA: fakeLocalAppData,
      }

      // Valid workspace e2e/.data succeeds and strips forbidden inherited child env keys (including NODE_OPTIONS / NODE_PATH).
      const ok = assertStrictOfflineLaunch({
        projectRoot: fakeProject,
        dataRoot: fakeDataRoot,
        dataDir: fakeDataDir,
        env: {
          ...baseEnv,
          ELECTRON_RUN_AS_NODE: '1',
          NODE_OPTIONS: '--require=evil.js',
          NODE_PATH: path.join(tmp, 'evil-modules'),
          STREAM_SYNC_USER_DATA_DIR: path.join(fakeAppData, 'Fy1Sync'),
          STREAM_SYNC_DATA_DIR: path.join(fakeAppData, 'Fy1Sync'),
        },
        homedir: fakeHome,
      })
      expect(ok.sanitizedEnv.STREAM_SYNC_OFFLINE_E2E).toBe('1')
      expect(ok.sanitizedEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
      expect(ok.sanitizedEnv.NODE_OPTIONS).toBeUndefined()
      expect(ok.sanitizedEnv.NODE_PATH).toBeUndefined()
      expect(ok.sanitizedEnv.STREAM_SYNC_USER_DATA_DIR).toBeUndefined()
      expect(ok.sanitizedEnv.STREAM_SYNC_DATA_DIR).toBeUndefined()
      expect(ok.mainEntry).toBe(fakeMain)

      // Windows case-insensitive stripping removes lowercase node_options / node_path from inherited env.
      const okWinCase = assertStrictOfflineLaunch({
        projectRoot: fakeProject,
        dataRoot: fakeDataRoot,
        dataDir: fakeDataDir,
        env: { ...baseEnv, node_options: '--require=evil.js', node_path: path.join(tmp, 'evil') },
        homedir: fakeHome,
        platform: 'win32',
      })
      expect(okWinCase.sanitizedEnv.node_options).toBeUndefined()
      expect(okWinCase.sanitizedEnv.node_path).toBeUndefined()

      // Refuses liveNetwork, live test env vars, custom executable, and custom app dir.
      expect(() => assertStrictOfflineLaunch({
        projectRoot: fakeProject, dataRoot: fakeDataRoot, dataDir: fakeDataDir, env: baseEnv, homedir: fakeHome, liveNetwork: true,
      })).toThrow(/liveNetwork/)
      for (const forbidden of [
        { STREAM_SYNC_LIVE_TESTS: '1' },
        { STREAM_SYNC_YOUTUBE_ADAPTIVE: '1' },
        { STREAM_SYNC_E2E_EXECUTABLE: 'C:\\Program Files\\Fy1Sync\\Fy1Sync.exe' },
        { STREAM_SYNC_E2E_APP_DIR: path.join(tmp, 'stale-dist') },
      ]) {
        expect(() => assertStrictOfflineLaunch({
          projectRoot: fakeProject, dataRoot: fakeDataRoot, dataDir: fakeDataDir, env: { ...baseEnv, ...forbidden }, homedir: fakeHome,
        })).toThrow()
      }

      // Refuses forbidden extraEnv overrides (live flags, custom binaries/app dirs, offline bypass, data-dir overrides, node hooks).
      const forbiddenExtras: Record<string, string>[] = [
        { STREAM_SYNC_LIVE_TESTS: '1' },
        { STREAM_SYNC_YOUTUBE_ADAPTIVE: '1' },
        { STREAM_SYNC_E2E_EXECUTABLE: 'C:\\Program Files\\Fy1Sync\\Fy1Sync.exe' },
        { STREAM_SYNC_E2E_APP_DIR: path.join(tmp, 'stale-dist') },
        { STREAM_SYNC_OFFLINE_E2E: '0' },
        { STREAM_SYNC_E2E: '0' },
        { STREAM_SYNC_USER_DATA_DIR: path.join(fakeAppData, 'Fy1Sync') },
        { STREAM_SYNC_DATA_DIR: path.join(fakeAppData, 'Fy1Sync') },
        { NODE_OPTIONS: '--require=evil.js' },
      ]
      for (const badExtra of forbiddenExtras) {
        expect(() => assertStrictOfflineLaunch({
          projectRoot: fakeProject, dataRoot: fakeDataRoot, dataDir: fakeDataDir, env: baseEnv, extraEnv: badExtra, homedir: fakeHome,
        })).toThrow(/forbidden extraEnv/)
      }
      // Windows case-insensitive env matching rejects lowercase live flags in both env and extraEnv.
      expect(() => assertStrictOfflineLaunch({
        projectRoot: fakeProject, dataRoot: fakeDataRoot, dataDir: fakeDataDir,
        env: { ...baseEnv, stream_sync_live_tests: '1' }, homedir: fakeHome, platform: 'win32',
      })).toThrow(/live test/)
      expect(() => assertStrictOfflineLaunch({
        projectRoot: fakeProject, dataRoot: fakeDataRoot, dataDir: fakeDataDir,
        env: baseEnv, extraEnv: { stream_sync_live_tests: '1' }, homedir: fakeHome, platform: 'win32',
      })).toThrow(/forbidden extraEnv/)

      // Benign extraEnv keys are preserved in sanitizedEnv while STREAM_SYNC_OFFLINE_E2E stays forced to '1'.
      const withBenign = assertStrictOfflineLaunch({
        projectRoot: fakeProject, dataRoot: fakeDataRoot, dataDir: fakeDataDir,
        env: baseEnv, extraEnv: { STREAM_SYNC_WINDOW_TAG: '测试 · 虎牙发弹幕' }, homedir: fakeHome,
      })
      expect(withBenign.sanitizedEnv.STREAM_SYNC_WINDOW_TAG).toBe('测试 · 虎牙发弹幕')
      expect(withBenign.sanitizedEnv.STREAM_SYNC_OFFLINE_E2E).toBe('1')

      // Refuses dataRoot overlapping APPDATA, APPDATA/Fy1Sync, APPDATA/Stream Syncer, or an ancestor of APPDATA.
      for (const badRoot of [
        fakeAppData,
        path.join(fakeAppData, 'Fy1Sync'),
        path.join(fakeAppData, 'Stream Syncer', 'nested'),
        tmp, // ancestor of APPDATA!
      ]) {
        expect(() => assertStrictOfflineLaunch({
          projectRoot: fakeProject, dataRoot: badRoot, dataDir: path.join(badRoot, 'run-1'), env: baseEnv, homedir: fakeHome,
        })).toThrow(/overlapping real user profile/)
      }

      // Refuses a symlink / junction pointing into real APPDATA/Fy1Sync!
      const linkRoot = path.join(fakeProject, 'e2e', 'linked-appdata')
      fs.symlinkSync(path.join(fakeAppData, 'Fy1Sync'), linkRoot, 'junction')
      expect(() => assertStrictOfflineLaunch({
        projectRoot: fakeProject, dataRoot: linkRoot, dataDir: path.join(linkRoot, 'run-1'), env: baseEnv, homedir: fakeHome,
      })).toThrow(/overlapping real user profile/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('fails closed in packaged + offlineE2e mode without exposing fixtures, touching live callbacks, or installing __streamSyncerTest', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const poisonedFetch = vi.fn(() => { throw new Error('Live global fetch forbidden in packaged offline mode') })
    globalThis.fetch = poisonedFetch as unknown as typeof fetch

    const liveCookieHeader = vi.fn(async () => 'udb_uid=54321; udb_biztoken=live-token; guid=live-guid')
    const liveNetwork = vi.fn(() => ({ route: async () => ({ kind: 'direct' as const }) }))
    const liveReadCredentials = vi.fn(async () => { throw new Error('Real readCredentials forbidden in packaged offline mode') })

    const wiring = createOfflineHuyaWiring({
      packaged: true,
      offlineE2e: true,
      proxy: resolveConfig({}).proxy,
      cookieHeader: liveCookieHeader,
      readCredentials: liveReadCredentials,
      isLoginBusy: () => false,
      network: liveNetwork,
    })

    expect(wiring.fixture).toBeNull()
    await expect(resolveHuyaRoomIdentity(HUYA_FIXTURE_ROOM, { net: wiring.net }, new AbortController().signal)).rejects.toThrow(/离线/)
    await expect(wiring.net.openSocket!({ url: 'wss://cdnws.api.huya.com/', platform: 'huya' })).rejects.toThrow(/离线/)
    await expect(wiring.net.request({ url: 'https://wup.huya.com', method: 'POST', platform: 'huya' }, new AbortController().signal)).rejects.toThrow(/离线/)
    await expect(wiring.net.openStream!({ url: 'https://slice.offline.huya.com/live', platform: 'huya' }, new AbortController().signal)).rejects.toThrow(/离线/)

    // Both state() and send() must fail closed with ZERO calls to live cookies, network, or fetch.
    const state = await wiring.huyaMessages.state(undefined, true)
    expect(state).toMatchObject({ loggedIn: false, canSend: false, loginState: 'unavailable', detail: { code: 'huya-state-error' } })
    const sent = await wiring.huyaMessages.send({
      room: `huya:${HUYA_FIXTURE_ROOM}`,
      expectedUid: '54321',
      expectedEpoch: 1,
      text: '打包离线测试',
    })
    expect(sent).toMatchObject({ status: 'failed', nextAllowedAt: null })
    wiring.dispose()

    expect(liveCookieHeader).not.toHaveBeenCalled()
    expect(liveReadCredentials).not.toHaveBeenCalled()
    expect(liveNetwork).not.toHaveBeenCalled()
    expect(poisonedFetch).not.toHaveBeenCalled()

    // Packaged offline BrowserLoginImport MUST fail closed at entrypoint before calling reader/discover/verify!
    const { BrowserLoginImport } = await import('./browserLoginImport')
    const discover = vi.fn(async () => [{
      id: '11111111-1111-1111-1111-111111111111',
      browser: 'chrome' as const,
      browserName: 'Chrome',
      name: 'Default',
      directory: 'C:/fake/Default',
      database: 'C:/fake/Default/Network/Cookies',
      isDefault: true,
    }])
    const read = vi.fn(async () => ({ cookies: [], skipped: 0 }))
    const verify = vi.fn(async () => ({ uid: '42', username: 'should-not-run' }))
    const offlineImport = new BrowserLoginImport({
      supported: true,
      offlineDisabled: true,
      discover,
      read,
      verify,
      write: async () => ({}),
    })
    expect(await offlineImport.sources()).toEqual({ supported: false, profiles: [] })
    await expect(offlineImport.scan({
      requestId: '11111111-1111-1111-1111-111111111111',
      profileId: '22222222-2222-2222-2222-222222222222',
      platforms: ['huya'],
    })).rejects.toThrow()
    await expect(offlineImport.previewManual({
      requestId: '11111111-1111-1111-1111-111111111111',
      platform: 'huya',
      rawText: 'udb_uid=54321; udb_biztoken=tok',
    })).rejects.toThrow()
    expect(discover).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()

    // Packaged + E2E must NEVER install globalThis.__streamSyncerTest.
    const packagedTarget: Record<string, unknown> = {}
    const packagedFactory = vi.fn(() => ({ marker: true }))
    expect(installMainTestHook(packagedTarget, { e2e: true, packaged: true }, packagedFactory)).toBe(false)
    expect('__streamSyncerTest' in packagedTarget).toBe(false)
    expect(packagedFactory).not.toHaveBeenCalled()

    const nonE2eTarget: Record<string, unknown> = {}
    expect(installMainTestHook(nonE2eTarget, { e2e: false, packaged: false }, packagedFactory)).toBe(false)
    expect('__streamSyncerTest' in nonE2eTarget).toBe(false)
    expect(packagedFactory).not.toHaveBeenCalled()

    const devE2eTarget: Record<string, unknown> = {}
    expect(installMainTestHook(devE2eTarget, { e2e: true, packaged: false }, packagedFactory)).toBe(true)
    expect('__streamSyncerTest' in devE2eTarget).toBe(true)
    expect(packagedFactory).toHaveBeenCalledTimes(1)

    // Verify electron/main.ts wires __streamSyncerTest exclusively through installMainTestHook(..., { e2e, packaged: app.isPackaged }).
    const mainSource = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.ts'), 'utf8')
    expect(mainSource).toContain('installMainTestHook(globalThis as Record<string, unknown>, { e2e, packaged: app.isPackaged }')
    expect(mainSource).not.toMatch(/if\s*\(\s*e2e\s*\)\s*Object\.assign\s*\(\s*globalThis\s*,\s*\{\s*__streamSyncerTest/)

    // Packaged/dev offline E2E MUST isolate userData BEFORE cookie migration or storage access!
    const defaultDir = 'C:\\Users\\Test\\AppData\\Roaming\\Fy1Sync'
    const identityRealpath = (p: string) => p
    expect(resolveIsolatedUserDataDir({}, defaultDir, {
      disposableRoot: 'C:\\tmp',
      createDisposableDir: () => 'C:\\tmp\\unused',
      realpath: identityRealpath,
      platform: 'win32',
    })).toEqual({ path: null, disposable: false })

    const createSpy = vi.fn((root: string) => path.win32.join(root, 'fy1sync-offline-abc'))
    const autoDisposable = resolveIsolatedUserDataDir(
      { STREAM_SYNC_E2E: '1', STREAM_SYNC_OFFLINE_E2E: '1' },
      defaultDir,
      { disposableRoot: 'C:\\tmp', createDisposableDir: createSpy, realpath: identityRealpath, platform: 'win32' },
    )
    expect(autoDisposable).toEqual({ path: path.win32.resolve('C:\\tmp\\fy1sync-offline-abc'), disposable: true })
    expect(createSpy).toHaveBeenCalledOnce()

    // Reject colliding, nested, `..fixtures` segment, or Windows junction/alias pointing into defaultDir.
    for (const bad of [defaultDir.toLowerCase(), `${defaultDir}\\sub`, `${defaultDir}\\..fixtures`]) {
      expect(() => resolveIsolatedUserDataDir(
        { STREAM_SYNC_E2E: '1', STREAM_SYNC_OFFLINE_E2E: '1', STREAM_SYNC_USER_DATA_DIR: bad },
        defaultDir,
        { disposableRoot: 'C:\\tmp', createDisposableDir: () => 'C:\\tmp\\unused', realpath: identityRealpath, platform: 'win32' },
      )).toThrow()
    }
    // Windows junction / 8.3 alias on an existing ancestor (even when leaf subdir doesn't exist yet) MUST be caught!
    const aliasRealpath = (p: string) => {
      const normalized = p.toLowerCase()
      if (normalized === 'c:\\alias\\link') return defaultDir
      if (normalized === 'c:\\alias\\link\\nested-uncreated') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return p
    }
    expect(() => resolveIsolatedUserDataDir(
      { STREAM_SYNC_OFFLINE_E2E: '1', STREAM_SYNC_USER_DATA_DIR: 'C:\\alias\\link\\nested-uncreated' },
      defaultDir,
      { disposableRoot: 'C:\\tmp', createDisposableDir: () => 'C:\\tmp\\unused', realpath: aliasRealpath, homedir: 'C:\\Users\\Test', platform: 'win32' },
    )).toThrow()

    // Legacy `Stream Syncer` profile root (logical, sibling, APPDATA/LOCALAPPDATA, or alias) MUST ALSO be protected!
    const legacyDir = 'C:\\Users\\Test\\AppData\\Roaming\\Stream Syncer'
    for (const badLegacy of [legacyDir, `${legacyDir}\\sub`, `${legacyDir}\\..fixtures`]) {
      expect(() => resolveIsolatedUserDataDir(
        { STREAM_SYNC_OFFLINE_E2E: '1', STREAM_SYNC_USER_DATA_DIR: badLegacy, APPDATA: 'C:\\Users\\Test\\AppData\\Roaming' },
        defaultDir,
        { disposableRoot: 'C:\\tmp', createDisposableDir: () => 'C:\\tmp\\unused', realpath: identityRealpath, homedir: 'C:\\Users\\Test', platform: 'win32' },
      )).toThrow()
    }
    // Non-ENOENT realpath errors (e.g. EACCES/ELOOP on an unreadable junction) MUST fail closed instead of falling back to lexical comparison!
    const eaccesRealpath = (p: string) => {
      if (p.toLowerCase().includes('locked-junction')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      return p
    }
    expect(() => resolveIsolatedUserDataDir(
      { STREAM_SYNC_OFFLINE_E2E: '1', STREAM_SYNC_USER_DATA_DIR: 'C:\\tmp\\locked-junction' },
      defaultDir,
      { disposableRoot: 'C:\\tmp', createDisposableDir: () => 'C:\\tmp\\unused', realpath: eaccesRealpath, homedir: 'C:\\Users\\Test', platform: 'win32' },
    )).toThrow()
    // Standard Windows Temp under LOCALAPPDATA\Temp remains allowed while LOCALAPPDATA\Stream Syncer is blocked!
    expect(resolveIsolatedUserDataDir(
      { STREAM_SYNC_OFFLINE_E2E: '1', LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' },
      defaultDir,
      {
        disposableRoot: 'C:\\Users\\Test\\AppData\\Local\\Temp',
        createDisposableDir: r => path.win32.join(r, 'fy1sync-offline-ok'),
        realpath: identityRealpath,
        homedir: 'C:\\Users\\Test',
        platform: 'win32',
      },
    )).toEqual({ path: path.win32.resolve('C:\\Users\\Test\\AppData\\Local\\Temp\\fy1sync-offline-ok'), disposable: true })

    // Disposable temp root overlapping defaultDir MUST fail BEFORE allocating any directory!
    const forbiddenCreate = vi.fn(() => `${defaultDir}\\should-never-run`)
    expect(() => resolveIsolatedUserDataDir(
      { STREAM_SYNC_OFFLINE_E2E: '1' },
      defaultDir,
      { disposableRoot: `${defaultDir}\\..fixtures`, createDisposableDir: forbiddenCreate, realpath: identityRealpath, platform: 'win32' },
    )).toThrow()
    expect(forbiddenCreate).not.toHaveBeenCalled()

    expect(() => resolveIsolatedUserDataDir(
      { STREAM_SYNC_E2E: '1', STREAM_SYNC_OFFLINE_E2E: '1' },
      defaultDir,
      { disposableRoot: 'C:\\tmp', createDisposableDir: () => { throw new Error('mkdtemp failed') }, realpath: identityRealpath, platform: 'win32' },
    )).toThrow()

    expect(mainSource.indexOf('resolveIsolatedUserDataDir(')).toBeGreaterThan(-1)
    expect(mainSource.indexOf('resolveIsolatedUserDataDir(')).toBeLessThan(mainSource.indexOf('migrateLegacyCookieDirectory('))
    // STREAM_SYNC_OFFLINE_E2E=1 MUST independently enable offlineE2e even without STREAM_SYNC_E2E=1!
    expect(mainSource).toContain("const offlineE2e = process.env.STREAM_SYNC_OFFLINE_E2E === '1'")
  })

  it('converges identical tag 20 across send receipt and dual-source offline cdnws+slice broadcasts with verified cross-source deduplication', async () => {
    let clock = 50_000
    const wiring = createOfflineHuyaWiring({
      packaged: false,
      offlineE2e: true,
      proxy: resolveConfig({}).proxy,
      cookieHeader: async () => '',
      isLoginBusy: () => false,
      network: () => { throw new Error('must not touch live network') },
      now: () => clock,
    })
    wiring.fixture!.enable('accepted')
    const relay = new DanmakuRelay({
      createClient: (_platform, room, events) => new HuyaRoomClient(room, events as never, wiring.relayHuyaDeps) as unknown as DanmakuClient,
    })
    const received: Array<{ event: string; data: unknown; meta?: { deliveryToken: number; accountEpoch: number | null; echoKey?: string } }> = []
    const observed: unknown[] = []
    relay.observe(event => { if (event.type === 'message') observed.push(event.message) })
    const release = relay.subscribe(`huya:${HUYA_FIXTURE_ROOM}`, {
      write: (event, data, meta) => {
        received.push({ event, data, meta })
        return event === 'danmaku'
      },
      close: () => {},
    })
    // Also attach a direct HuyaRoomClient to the same offline fixture so we assert BOTH cdnws and slice decoded the echo + 1 cross-source dedup!
    const directMessages: Array<{ msg: unknown; meta?: { echoKey?: string } }> = []
    const directClient = new HuyaRoomClient(HUYA_FIXTURE_ROOM, {
      onMessage: (msg, meta) => { directMessages.push({ msg, meta }) },
      onState: () => {},
    }, wiring.relayHuyaDeps)
    directClient.connect()
    try {
      await vi.waitFor(() => {
        expect(relay.stateOf(`huya:${HUYA_FIXTURE_ROOM}`)).toBe('connected')
        expect(directClient.diagnostics.sources.cdnws.state).toBe('connected')
        expect(directClient.diagnostics.sources.slice.state).toBe('connected')
      })
      const state = await wiring.huyaMessages.state(undefined, true)
      expect(state).toMatchObject({ loggedIn: true, canSend: true, accountEpoch: 1 })
      const outcome = await wiring.huyaMessages.send({
        room: `huya:${HUYA_FIXTURE_ROOM}`,
        expectedUid: '54321',
        expectedEpoch: state.accountEpoch,
        text: '双源回显收敛测试',
      })
      expect(outcome).toMatchObject({ status: 'accepted', message: '', accountEpoch: 1 })
      expect(outcome.echoKey).toBeTruthy()
      await vi.waitFor(() => {
        expect(received.filter(e => e.event === 'danmaku')).toHaveLength(1)
        expect(directClient.diagnostics.sources.cdnws.chats).toBe(1)
        expect(directClient.diagnostics.sources.slice.chats).toBe(1)
      })
      expect(directClient.diagnostics.crossSourceDuplicates).toBe(1)
      expect(directClient.diagnostics.coverage.bothChats).toBe(1)
      expect(directMessages).toHaveLength(1)
      expect(directMessages[0]!.meta?.echoKey).toBe(outcome.echoKey)
      const danmakuEvents = received.filter(e => e.event === 'danmaku')
      expect(danmakuEvents).toHaveLength(1)
      expect(danmakuEvents[0]!.meta?.echoKey).toBe(outcome.echoKey)
      expect(danmakuEvents[0]!.data).not.toHaveProperty('huyaEchoKey')
      expect(observed).toHaveLength(1)
      expect(observed[0]).not.toHaveProperty('huyaEchoKey')
    } finally {
      directClient.close()
      release?.()
      relay.closeAll()
      wiring.dispose()
    }
  })
})
