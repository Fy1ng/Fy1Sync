import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../../../server/config'
import { DanmakuRelay } from '../../../../server/danmaku/relay'
import type { ChatMessage, DanmakuState, NetworkWebSocketLike, RoomSignal } from '../../../../server/danmaku/types'
import type { DouyuAccountsSnapshot } from '../../../../server/douyu/types'
import { FollowingService } from '../../../../server/following/service'
import { createRoomMetadataCollector } from '../../../../server/platforms/roomMetadata'
import { SearchImageStore } from '../../../../server/search/imageStore'
import { LiveSearchService } from '../../../../server/search/service'
import { Acquisition } from '../../../../electron/acquisition'
import type { DouyuAccountManager } from '../../../../electron/douyuAccounts'
import { DouyuTaskManager } from '../../../../electron/douyuTasks'
import { SavedRoomsStore } from '../../../../electron/savedRooms'
import { SavedRoomsMonitor } from '../../../../electron/savedRoomsMonitor'
import { PluginAuthBridge } from '../../../../electron/plugins/authBridge'
import { DouyuPluginBridge } from '../../../../electron/plugins/douyuBridge'
import { PluginNetworkBridge } from '../../../../electron/plugins/networkBridge'
import { PlatformHostRouter } from '../../../../electron/plugins/platformHost'
import { PluginManager, type PluginWorkerProcessLike } from '../../../../electron/plugins/pluginManager'
import { PluginSocketBridge } from '../../../../electron/plugins/socketBridge'
import { PluginToolsBridge } from '../../../../electron/plugins/toolsBridge'
import { decodeFrames, encodeFrame, parseStt, serializeStt, SERVER_MESSAGE_TYPE } from './danmakuProtocol'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..')
const DOUYU_PLUGIN_SRC_DIR = path.resolve(REPO_ROOT, 'plugins', 'platform-douyu')
const DOUYU_EX_SRC_DIR = path.resolve(REPO_ROOT, 'plugins', 'douyu-ex-pilot')

const VALID_COOKIE =
  'acf_uid=10086; dy_did=abcdef0123456789abcdef0123456789; acf_username=auto_user1; acf_auth_wl=validtoken123; acf_ccn=xsrf-token-1'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

const tempDirs: string[] = []
let builtSharedDir = ''
let builtWorkerPath = ''
let childLauncherPath = ''
let builtDouyuArchivePath = ''
let builtDouyuExArchivePath = ''

function makeTempDir(prefix = 'fy1-douyu-coexist-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8_000,
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function forkRealPluginWorker(
  entryPath: string,
  options?: { onChild?: (child: ChildProcess) => void },
): PluginWorkerProcessLike {
  const child = fork(childLauncherPath, [entryPath], {
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env },
  })
  options?.onChild?.(child)
  return {
    postMessage(message: unknown) {
      if (child.connected) child.send(message as Record<string, unknown>)
    },
    kill() {
      return child.kill()
    },
    stderr: child.stderr,
    on(event: 'message' | 'exit', listener: ((value: never) => void)): void {
      if (event === 'message') {
        child.on('message', listener as (msg: unknown) => void)
      } else {
        child.on('exit', (code) => (listener as (c: number) => void)(code ?? 1))
      }
    },
    once(_event: 'exit', listener: (code: number) => void): void {
      child.once('exit', (code) => listener(code ?? 1))
    },
  }
}

function createFakeDouyuAccountManager(cookieValue: string) {
  const snapshotListeners = new Set<(snapshot: DouyuAccountsSnapshot) => void>()
  const eventListeners = new Set<(event: { type: 'invalidated' | 'removed'; accountId: string }) => void>()
  const snapshotData: DouyuAccountsSnapshot = {
    revision: 1,
    activeAccountId: 'default',
    accounts: [
      {
        id: 'default',
        label: '主号',
        uid: '10086',
        active: true,
        busy: false,
        login: {
          loggedIn: true,
          cookieCount: 5,
          authKeysPresent: ['acf_uid', 'acf_auth_wl'],
          expiresAt: null,
          hasSessionCookies: true,
          nickname: '斗鱼测试号',
        },
      },
    ],
  }
  const manager = {
    get activeAccountId() {
      return snapshotData.activeAccountId
    },
    isBusy: () => false,
    snapshot: async () => structuredClone(snapshotData),
    activeLoginStatus: async () => ({
      loggedIn: true,
      cookieCount: 5,
      authKeysPresent: ['acf_uid', 'acf_auth_wl'],
      expiresAt: null,
      hasSessionCookies: true,
      nickname: '斗鱼测试号',
    }),
    cookieHeader: async (accountId: string) => (accountId === 'default' ? cookieValue : ''),
    subscribeSnapshots(listener: (snapshot: DouyuAccountsSnapshot) => void) {
      snapshotListeners.add(listener)
      return () => { snapshotListeners.delete(listener) }
    },
    subscribe(listener: (event: { type: 'invalidated' | 'removed'; accountId: string }) => void) {
      eventListeners.add(listener)
      return () => { eventListeners.delete(listener) }
    },
  }
  return manager as unknown as DouyuAccountManager
}

function createStubAcquisition(platformHost: PlatformHostRouter) {
  const capturedBufferInputs: Array<{ url: string }> = []
  const bufListeners = new Set<(state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void>()
  const stubBuffer = {
    subscribe: (listener: (state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void) => {
      bufListeners.add(listener)
      return () => { bufListeners.delete(listener) }
    },
    start: vi.fn(async (role: string, prepare: () => Promise<{ url: string }>) => {
      for (const l of bufListeners) l({ role, state: 'starting', seconds: 0 })
      capturedBufferInputs.push(await prepare())
      for (const l of bufListeners) l({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
      return { url: `app://app/buffer/session/${role}/1/index.m3u8` }
    }),
    stop: vi.fn(async () => {}),
  }
  const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
  const stubLogins = {
    cookieHeader: vi.fn(async () => ''),
    twitchAuthorization: vi.fn(async () => ''),
    login: vi.fn(async () => ({ cookieCount: 0, authKeysPresent: [] as string[] })),
    logout: vi.fn(async () => {}),
    loginStatus: vi.fn(async () => ({
      youtube: { ...emptyLogin }, twitch: { ...emptyLogin }, douyu: { ...emptyLogin },
      bilibili: { ...emptyLogin }, huya: { ...emptyLogin }, douyin: { ...emptyLogin },
    })),
  }
  const capturedMediaAccess: Array<{ entry: boolean; scope: { permits: (u: URL, addrs: readonly string[], entry: boolean) => boolean } } | undefined> = []
  const acquisition = new Acquisition({
    buffer: stubBuffer as unknown as ConstructorParameters<typeof Acquisition>[0]['buffer'],
    logins: stubLogins as unknown as ConstructorParameters<typeof Acquisition>[0]['logins'],
    runYtDlp: vi.fn(async () => { throw new Error('built-in yt-dlp must not run in pure-core') }),
    mediaInput: vi.fn(async (url, _headers, _network, access) => {
      capturedMediaAccess.push(access)
      return { url, proxyUrl: url }
    }),
    fetchImpl: vi.fn(async () => new Response(new Uint8Array([0x46, 0x4c, 0x56]), {
      status: 200,
      headers: { 'content-type': 'video/x-flv' },
    })),
    proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
    dns: async () => ['93.184.216.34'],
    platformHost,
  })
  return { acquisition, capturedBufferInputs, capturedMediaAccess }
}

class FakeNetworkWebSocket implements NetworkWebSocketLike {
  binaryType = 'arraybuffer'
  readyState = 0
  closed = false
  readonly sentFrames: Array<Record<string, string>> = []
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(
    private readonly onClientFrame: (fields: Record<string, string>, socket: FakeNetworkWebSocket) => void,
  ) {
    // Schedule `open` on a macrotask so `PluginSocketBridge` finishes awaiting
    // `offlineSocketHandler` and attaches its `open`/`message`/`close` listeners first.
    setTimeout(() => {
      if (this.closed) return
      this.readyState = 1
      this.dispatch('open', {})
    }, 5)
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closed) return
    const bytes = typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data)
    const decoded = decodeFrames(bytes)
    for (const raw of decoded.payloads) {
      const parsed = parseStt(raw)
      this.sentFrames.push(parsed)
      this.onClientFrame(parsed, this)
    }
  }

  pushStt(fields: Record<string, string | number>): void {
    if (this.closed) return
    const frame = encodeFrame(serializeStt(fields), SERVER_MESSAGE_TYPE)
    queueMicrotask(() => {
      if (this.closed) return
      this.dispatch('message', { data: new Uint8Array(frame) })
    })
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    queueMicrotask(() => {
      this.dispatch('close', { code, reason, wasClean: true })
    })
  }

  private dispatch(type: string, event: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event)
    }
  }
}

const ROOM_PAGE_HTML = `<!doctype html><html><body><script id="vike_pageContext" type="application/json">${JSON.stringify({
  pageProps: {
    room: {
      roomInfo: {
        roomInfo: {
          rid: 6979222,
          vipId: 6657,
          nickname: '大主播',
        },
      },
    },
  },
})}</script></body></html>`

beforeAll(async () => {
  builtSharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-douyu-coexist-worker-'))

  // 1. Build real pluginWorker runtime.
  const workerDir = path.join(builtSharedDir, 'worker')
  await viteBuild({
    configFile: false,
    logLevel: 'silent',
    root: REPO_ROOT,
    ssr: { noExternal: true },
    build: {
      ssr: path.join(REPO_ROOT, 'electron', 'plugins', 'pluginWorker.ts'),
      outDir: workerDir,
      emptyOutDir: true,
      minify: false,
      sourcemap: false,
      target: 'node24',
      rollupOptions: {
        external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'plugin-worker.cjs', codeSplitting: false },
      },
    },
  })
  builtWorkerPath = path.join(workerDir, 'plugin-worker.cjs')
  childLauncherPath = path.join(workerDir, 'launcher.cjs')
  fs.writeFileSync(
    childLauncherPath,
    `'use strict';
const listeners = new Set();
process.on('message', (data) => {
  for (const fn of [...listeners]) fn({ data });
});
process.parentPort = {
  postMessage(msg) { if (process.connected) process.send(msg); },
  on(event, fn) { if (event === 'message') listeners.add(fn); },
};
require(process.argv[2]);
`,
    'utf8',
  )

  // 2. Build BOTH real `.fy` plugin archives via scripts/build-plugins.mjs (AST boundary checks enforced!).
  const builderUrl = new URL('../../../../scripts/build-plugins.mjs', import.meta.url).href
  const { buildPlugin } = await import(builderUrl) as {
    buildPlugin: (opts: {
      repoRoot: string
      pluginSrcDir: string
      dirName: string
      outDir: string
      archivePath: string
    }) => Promise<{ outDir: string; archivePath: string; bytes: number }>
  }

  builtDouyuArchivePath = path.join(builtSharedDir, 'platform-douyu.fy')
  const builtDouyu = await buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: DOUYU_PLUGIN_SRC_DIR,
    dirName: 'platform-douyu',
    outDir: path.join(builtSharedDir, 'platform-douyu'),
    archivePath: builtDouyuArchivePath,
  })
  expect(builtDouyu.bytes).toBeGreaterThan(100)

  builtDouyuExArchivePath = path.join(builtSharedDir, 'douyu-ex-pilot.fy')
  const builtDouyuEx = await buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: DOUYU_EX_SRC_DIR,
    dirName: 'douyu-ex-pilot',
    outDir: path.join(builtSharedDir, 'douyu-ex-pilot'),
    archivePath: builtDouyuExArchivePath,
  })
  expect(builtDouyuEx.bytes).toBeGreaterThan(100)
}, 60_000)

afterAll(() => {
  if (builtSharedDir) fs.rmSync(builtSharedDir, { recursive: true, force: true })
})

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('fy1.platform-douyu + fy1.douyu-ex-pilot Real-Worker Pure-Core Dual-Plugin Coexistence', () => {
  it('activates both .fy archives simultaneously, delegates cross-plugin resolveRoom with zero builtin calls, exercises every Douyu capability, and enforces bidirectional fault isolation', async () => {
    const userDataDir = makeTempDir('fy1-douyu-ud-')
    const activeChildren = new Map<string, ChildProcess>()

    const recordedPurposes: Record<string, Array<string | undefined>> = {
      roomPage: [],
      encryption: [],
      h5Play: [],
      gateway: [],
      search: [],
      roomMetadata: [],
      following: [],
    }
    const requestedH5PlayCdns: string[] = []
    let activeDanmakuSocket: FakeNetworkWebSocket | null = null
    const gatewaySockets: FakeNetworkWebSocket[] = []
    let holdNextChatRes = false
    let onGatewayChatDispatched: (() => void) | null = null

    const accounts = createFakeDouyuAccountManager(VALID_COOKIE)
    const tasks = new DouyuTaskManager({
      load: () => undefined,
      save: () => {},
      run: async () => ({ status: 'succeeded', message: 'ok' }),
    })
    tasks.setActiveAccount('default')
    tasks.setRoom('6979222')
    tasks.setRuntime({ foreground: true, locked: false, suspended: false })

    const builtInResolveRoomSpy = vi.fn(async () => {
      throw new Error('built-in Douyu resolveRoom must NEVER execute in pure-core mode')
    })

    const authBridge = new PluginAuthBridge({
      offlineAuthHandler: {
        getStatus: (platform) => platform === 'douyu'
          ? { platform: 'douyu', loggedIn: true, busy: false, revision: 'rev-1', nickname: '斗鱼测试号' }
          : null,
        getCookieHeader: async (platform) => (platform === 'douyu' ? VALID_COOKIE : null),
      },
    })

    let managerRef: PluginManager | null = null
    let platformHostRef: PlatformHostRouter | null = null

    let backpackStock = 12
    const douyuBridge = new DouyuPluginBridge({
      userDataDir,
      proxy: resolveConfig({}).proxy,
      accounts,
      tasks,
      resolveRoom: builtInResolveRoomSpy,
      get platformHost() { return platformHostRef ?? undefined },
      emitHostEvent: (topic, data) => {
        managerRef?.emitHostEvent(topic, data)
      },
      offlineBalanceHandler: async () => ({
        uid: '10086',
        checkedAt: Date.now(),
        balances: { YUCHI: 1850, YUWAN: 3420 },
      }),
      offlineNetHandler: async (req) => {
        if (req.url === 'https://www.douyu.com/japi/prop/backpack/web/v5?rid=6979222') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                list: backpackStock > 0
                  ? [
                      {
                        id: 268,
                        name: '粉丝荧光棒',
                        count: backpackStock,
                        propType: 2,
                        isClick: 1,
                        isValuable: 0,
                        met: -1,
                        expiry: 0,
                        price: 10,
                        priceType: 2,
                        intimate: 1,
                        batchInfo: { '1': { batchNum: 1 }, '10': { batchNum: 10 } },
                      },
                    ]
                  : [],
              },
            }),
            dispatched: true,
          }
        }
        if (req.url === 'https://gift.douyucdn.cn/api/gift/v5/web/list?rid=6979222') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                onceLimit: 500000,
                giftList: [
                  {
                    id: 20002,
                    name: '办卡',
                    picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                    basicInfo: { giftType: 0, guardLevel: 0, giftPic: '/card.png' },
                    priceInfo: { priceType: 'YUCHI', price: 600 },
                    donateStatus: 1,
                    defaultSkinId: 9,
                    fansLevel: 0,
                    countLimit: 100,
                    isBatchLimited: 0,
                    startTime: 0,
                    endTime: 0,
                  },
                ],
              },
            }),
            dispatched: true,
          }
        }
        if (req.url === 'https://www.douyu.com/japi/prop/donate/mainsite/v5' && req.method === 'POST') {
          const params = new URLSearchParams(typeof req.body === 'string' ? req.body : '')
          const qty = Number(params.get('propCount') ?? '0')
          backpackStock -= qty
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: { usedProp: { id: 268, propType: 2 }, list: [], messages: [] },
            }),
            dispatched: true,
          }
        }
        throw new Error(`Unexpected external DouyuBridge request in offline test: ${req.url}`)
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      douyuBridge,
      offlineNetHandler: async (req) => {
        // 1. Mobile room page lookup (`6657` short vanity / `6979222` real / `8888` uncached short vanity for stream media check)
        if (
          req.url === 'https://m.douyu.com/6657'
          || req.url === 'https://m.douyu.com/6979222'
          || req.url === 'https://m.douyu.com/8888'
        ) {
          recordedPurposes.roomPage!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            bodyText: ROOM_PAGE_HTML,
            dispatched: true,
          }
        }

        // 2. Encryption seed (shared URL between streamResolver [media] and danmakuSender [api])
        if (req.url.startsWith('https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption')) {
          recordedPurposes.encryption!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                key: 'streamkey123',
                rand_str: 'nonce123',
                enc_time: 2,
                is_special: 0,
                enc_data: 'opaque-enc-data',
                expire_at: 2_000_000_000,
                cpp: {
                  danmu: { key: 'danmukey', key_ver: '1.0' },
                  heartbeat: { key: 'hbkey', key_ver: '1.0' },
                },
              },
            }),
            dispatched: true,
          }
        }

        // 3. H5 Play V1 stream endpoint (MUST use `networkPurpose: 'media'`)
        if (req.url === 'https://www.douyu.com/lapi/live/getH5PlayV1/6979222') {
          recordedPurposes.h5Play!.push(req.networkPurpose)
          const params = new URLSearchParams(typeof req.body === 'string' ? req.body : '')
          const cdn = params.get('cdn') || 'tct-h5'
          requestedH5PlayCdns.push(cdn)
          const host = cdn === 'hw-h5' ? 'hdlhw.douyucdn2.cn' : 'hdltctwk.douyucdn2.cn'
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                rtmp_url: `https://${host}/live`,
                rtmp_live: `6979222_${cdn}.flv?token=sig1`,
                rtmp_cdn: cdn,
                rate: 0,
                cdnsWithName: [
                  { cdn: 'tct-h5', name: '主线路1' },
                  { cdn: 'scdn-p2p', name: '共享线路' },
                  { cdn: 'hw-h5', name: '备用线路2' },
                ],
                multirates: [
                  { name: '原画', rate: 0, bit: 8000 },
                  { name: '高清', rate: 2, bit: 2000 },
                ],
              },
            }),
            dispatched: true,
          }
        }

        // 4. Danmaku send gateway discovery (MUST use `networkPurpose: 'api'`)
        if (req.url.startsWith('https://www.douyu.com/lapi/live/gateway/web/6979222')) {
          recordedPurposes.gateway!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                wss: [{ domain: 'wsproxy.douyu.com', port: 6671 }],
              },
            }),
            dispatched: true,
          }
        }

        // 5. Search (`searchShow` + `searchUser`)
        if (req.url.includes('/japi/search/api/searchShow')) {
          recordedPurposes.search!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                relateShow: [
                  {
                    rid: 6979222,
                    vipId: 6657,
                    roomName: '斗鱼大主播实时直播',
                    nickName: '大主播',
                    cateName: '英雄联盟',
                    isLive: 1,
                    hot: '12.5万',
                    roomSrc: 'https://rpic.douyucdn.cn/live-cover/6979222.png',
                    avatar: 'https://apic.douyucdn.cn/upload/avatar/6979222.png',
                  },
                ],
              },
            }),
            dispatched: true,
          }
        }
        if (req.url.includes('/japi/search/api/searchUser')) {
          recordedPurposes.search!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                relateUser: [
                  {
                    anchorInfo: {
                      rid: 6979222,
                      vipId: 6657,
                      nickName: '大主播',
                      roomName: '斗鱼大主播实时直播',
                      isLive: 1,
                    },
                  },
                ],
              },
            }),
            dispatched: true,
          }
        }

        // 6. Room metadata (`/betard/6979222`)
        if (req.url === 'https://www.douyu.com/betard/6979222') {
          recordedPurposes.roomMetadata!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              room: {
                room_id: 6979222,
                vipId: 6657,
                room_name: '收藏监控实时标题',
                nickname: '大主播',
                show_status: 1,
                videoLoop: 0,
                show_time: Math.floor(Date.now() / 1000) - 90,
                avatar: { middle: 'https://apic.douyucdn.cn/upload/avatar/6979222.png' },
              },
            }),
            dispatched: true,
          }
        }

        // 7. Following (`/wgapi/livenc/liveweb/follow/list`)
        if (req.url.startsWith('https://www.douyu.com/wgapi/livenc/liveweb/follow/list')) {
          recordedPurposes.following!.push(req.networkPurpose)
          const page = Number(new URL(req.url).searchParams.get('page') ?? '1')
          if (page === 1) {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                error: 0,
                data: {
                  nowPage: 1,
                  pageCount: 2,
                  total: 2,
                  list: [
                    {
                      room_id: 6979222,
                      nickname: '大主播',
                      room_name: '关注列表开播中',
                      show_status: 1,
                      videoLoop: 0,
                      online: 34567,
                      show_time: Math.floor(Date.now() / 1000) - 180,
                      avatar_small: 'https://apic.douyucdn.cn/upload/avatar/6979222.png',
                    },
                  ],
                },
              }),
              dispatched: true,
            }
          }
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                nowPage: 2,
                pageCount: 2,
                total: 2,
                list: [
                  {
                    room_id: 100001,
                    nickname: '离线主播',
                    room_name: '明日再播',
                    show_status: 2,
                    videoLoop: 0,
                    online: 0,
                    avatar_small: 'https://apic.douyucdn.cn/upload/avatar/100001.png',
                  },
                ],
              },
            }),
            dispatched: true,
          }
        }

        // 8. Let Douyu gift catalog fall through to douyuBridge (matching real offlineFixtureRouter -> douyuBridge path).
        if (req.url === 'https://gift.douyucdn.cn/api/gift/v5/web/list?rid=6979222') {
          return null
        }

        throw new Error(`Unexpected external NetworkBridge request in offline test: ${req.url}`)
      },
    })

    const socketBridge = new PluginSocketBridge({
      authBridge,
      douyuBridge,
      offlineSocketHandler: (req) => {
        if (req.url.startsWith('wss://danmuproxy.douyu.com:8506')) {
          const sock = new FakeNetworkWebSocket((fields, ws) => {
            if (fields.type === 'loginreq') {
              ws.pushStt({ type: 'loginres', userid: '0', roomgroup: '1' })
            }
          })
          activeDanmakuSocket = sock
          return sock
        }
        if (req.url.startsWith('wss://wsproxy.douyu.com:6671')) {
          const sock = new FakeNetworkWebSocket((fields, ws) => {
            if (fields.type === 'loginreq') {
              ws.pushStt({ type: 'loginres', userid: '10086', username: 'auto_user1', npv: '0' })
            } else if (fields.type === 'livreq') {
              ws.pushStt({ type: 'livres', nonce: 'chal99', its: '1' })
            } else if (fields.type === 'keeplive') {
              ws.pushStt({ type: 'keeplive', tick: fields.tick ?? '0' })
              ws.pushStt({ type: 'initcl', uid: '10086', maxl: '40', cd: '3000' })
              ws.pushStt({ type: 'fdm', uid: '10086', rid: '6979222', list: 'col@A=1@Sul@A=1@S/col@A=2@Sul@A=0@Subl@A=10@S/' })
            } else if (fields.type === 'chatmessage') {
              const notify = onGatewayChatDispatched
              onGatewayChatDispatched = null
              notify?.()
              if (holdNextChatRes) {
                holdNextChatRes = false
                return
              }
              ws.pushStt({
                type: 'chatres',
                uid: '10086',
                rid: '6979222',
                txt: fields.content ?? '',
                cst: fields.cst ?? '',
                res: '288',
                col: fields.col ?? '0',
                cd: '3',
              })
            }
          })
          gatewaySockets.push(sock)
          return sock
        }
        throw new Error(`Unexpected external WebSocket in offline test: ${req.url}`)
      },
    })

    const toolsBridge = new PluginToolsBridge({ authBridge })
    const platformHost = new PlatformHostRouter({
      builtinPlatformsEnabled: false,
      networkBridge,
      toolsBridge,
    })
    platformHostRef = platformHost

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      douyuBridge,
      networkBridge,
      socketBridge,
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry, pluginId) => forkRealPluginWorker(entry, {
        onChild: (child) => {
          if (pluginId) activeChildren.set(pluginId, child)
        },
      }),
    })
    managerRef = manager

    const { acquisition, capturedBufferInputs, capturedMediaAccess } = createStubAcquisition(platformHost)
    const relay = new DanmakuRelay({ platformHost })
    const imageStore = new SearchImageStore({
      fetchImpl: async () => new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
      resolve: async () => ['93.184.216.34'],
    })
    const searchService = new LiveSearchService({
      images: imageStore,
      platformHost,
    })
    const followingService = new FollowingService({
      images: imageStore,
      platformHost,
    })
    const savedDir = makeTempDir('fy1-douyu-saved-')
    const savedStore = new SavedRoomsStore(savedDir, {
      isPluginPlatform: (p) => platformHost.hasPlatform(p),
    })
    const collect = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir: savedDir,
      platformHost,
      fetchImpl: async () => new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
      resolve: async () => ['93.184.216.34'],
    })
    const monitor = new SavedRoomsMonitor({
      store: savedStore,
      collect,
      changed: () => {},
    })

    try {
      await manager.start()

      // 1. BEFORE installing platform-douyu: pure-core Acquisition MUST fail with `plugin-required`.
      const beforeInstall = await acquisition.resolve('https://www.douyu.com/6657', undefined, 'official')
      expect(beforeInstall).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'douyu' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 2. Install BOTH bundled `.fy` archives simultaneously!
      const douyuSummary = await manager.installPackageFromFile(builtDouyuArchivePath)
      const douyuExSummary = await manager.installPackageFromFile(builtDouyuExArchivePath)
      expect(douyuSummary).toMatchObject({ id: 'fy1.platform-douyu', status: 'enabled', hostState: 'running', crashCount: 0 })
      expect(douyuExSummary).toMatchObject({ id: 'fy1.douyu-ex-pilot', status: 'enabled', hostState: 'running', crashCount: 0 })

      const catalogEntry = manager.snapshot().platforms?.find(p => p.id === 'douyu')
      expect(catalogEntry).toMatchObject({
        id: 'douyu',
        label: '斗鱼',
        ownerPluginId: 'fy1.platform-douyu',
        source: 'plugin',
        state: 'ready',
      })

      // 3. Cross-plugin delegation (`fy1.douyu-ex-pilot` -> `ctx.douyu.resolveRoom` -> `fy1.platform-douyu`)
      //    AND native gift RPCs hosted directly inside `fy1.platform-douyu` (using local roomResolver with zero reentrancy!).
      const invCall = await manager.invokePlugin('fy1.douyu-ex-pilot', 'getInventory', {
        accountId: 'default',
        room: '6979222',
      })
      expect(invCall.ok).toBe(true)
      if (invCall.ok) {
        const snapshot = invCall.value as { room: string; items: Array<{ propId: string; name: string; quantity: number }> }
        expect(snapshot.room).toBe('6979222')
        expect(snapshot.items).toEqual([
          expect.objectContaining({ propId: '268', name: '粉丝荧光棒', quantity: 12 }),
        ])
      }

      const platformInv = await manager.invokePlugin('fy1.platform-douyu', 'getInventory', {
        accountId: 'default',
        room: '6979222',
      })
      expect(platformInv.ok).toBe(true)
      if (platformInv.ok) {
        const snapshot = platformInv.value as { room: string; items: Array<{ propId: string; name: string; quantity: number; valueClass: string }> }
        expect(snapshot.room).toBe('6979222')
        expect(snapshot.items).toEqual([
          expect.objectContaining({ propId: '268', name: '粉丝荧光棒', quantity: 12, valueClass: 'verified-free' }),
        ])
      }
      const platformCatalog = await manager.invokePlugin('fy1.platform-douyu', 'getGiftCatalog', { room: '6979222' })
      expect(platformCatalog.ok).toBe(true)
      const platformBalance = await manager.invokePlugin('fy1.platform-douyu', 'getGiftBalance', {
        accountId: 'default',
        room: '6979222',
      })
      expect(platformBalance).toMatchObject({ ok: true })
      if (platformBalance.ok) {
        expect((platformBalance.value as { balances: { YUCHI: number; YUWAN: number } }).balances).toEqual({
          YUCHI: 1850,
          YUWAN: 3420,
        })
      }
      const quickFreeRes = await manager.invokePlugin('fy1.platform-douyu', 'quickSendFreeInventory', {
        accountId: 'default',
        input: { room: '6979222', propId: '268', quantity: 2 },
      })
      expect(quickFreeRes.ok).toBe(true)
      if (quickFreeRes.ok) {
        expect(quickFreeRes.value).toMatchObject({ status: 'completed', confirmedQuantity: 2 })
      }
      expect(backpackStock).toBe(10)
      expect(builtInResolveRoomSpy).not.toHaveBeenCalled()

      // Direct DouyuPluginBridge cross-plugin short-room delegation & reentrant guard!
      const delegatedShort = await douyuBridge.resolveRoom('6657', 'fy1.douyu-ex-pilot')
      expect(delegatedShort).toEqual({
        ok: true,
        identity: {
          room: '6979222',
          inputRoom: '6657',
          displayRoom: '6657',
          streamerName: '大主播',
        },
      })
      await expect(douyuBridge.resolveRoom('6657', 'fy1.platform-douyu'))
        .rejects.toMatchObject({ code: 'reentrant-platform-call' })

      // 4. Stream resolution via Acquisition (`networkPurpose: 'media'`, MediaAccess, CDN line rotation).
      const acqRes = await acquisition.resolve('https://www.douyu.com/8888', undefined, 'official')
      expect(acqRes.ok).toBe(true)
      if (acqRes.ok) {
        expect(acqRes.stream.platform).toBe('douyu')
        expect(acqRes.stream.channel).toBe('6979222')
        expect(acqRes.stream.sourceRoom).toBe('6979222')
        expect(acqRes.stream.danmakuRoom).toBe('6979222')
        expect(acqRes.stream.displayRoom).toBe('6657')
        expect(acqRes.stream.streamerName).toBe('大主播')
      }
      expect(capturedBufferInputs[0]?.url).toBe('https://hdltctwk.douyucdn2.cn/live/6979222_tct-h5.flv?token=sig1')
      expect(capturedMediaAccess[0]?.entry).toBe(false)
      expect(capturedMediaAccess[0]?.scope.permits(new URL('http://127.0.0.1/secret.flv'), ['127.0.0.1'], false)).toBe(false)

      // CDN line rotation (`lineAttempt: 1` selects `hw-h5`; `lineAttempt: 2` wraps to `tct-h5` and NEVER selects `scdn-p2p`!).
      const rotated = await platformHost.resolveStream('douyu', {
        input: '6979222',
        platform: 'douyu',
        lineAttempt: 1,
      })
      expect(rotated?.ok).toBe(true)
      if (rotated?.ok) {
        expect(rotated.stream.url).toBe('https://hdlhw.douyucdn2.cn/live/6979222_hw-h5.flv?token=sig1')
        expect(rotated.stream.douyuWatchCdn).toBe('hw-h5')
        expect(rotated.stream.cdnLineCount).toBe(2)
      }
      const rotatedWrap = await platformHost.resolveStream('douyu', {
        input: '6979222',
        platform: 'douyu',
        lineAttempt: 2,
      })
      expect(rotatedWrap?.ok).toBe(true)
      if (rotatedWrap?.ok) {
        expect(rotatedWrap.stream.douyuWatchCdn).toBe('tct-h5')
        expect(rotatedWrap.stream.cdnLineCount).toBe(2)
      }
      expect(requestedH5PlayCdns).toEqual(['tct-h5', 'tct-h5', 'hw-h5', 'tct-h5'])
      expect(requestedH5PlayCdns).not.toContain('scdn-p2p')
      expect(recordedPurposes.h5Play!.every(p => p === 'media')).toBe(true)
      expect(recordedPurposes.roomPage).toContain('api')
      expect(recordedPurposes.roomPage).toContain('media')

      // 5. STT WebSocket Danmaku end-to-end via real DanmakuRelay + PluginSocketBridge!
      const danmakuStates: DanmakuState[] = []
      const danmakuMessages: ChatMessage[] = []
      const danmakuSignals: RoomSignal[] = []
      const unsubscribe = relay.subscribe('6979222', {
        write: (event, data) => {
          if (event === 'state') danmakuStates.push((data as { state: DanmakuState }).state)
          else if (event === 'danmaku') danmakuMessages.push(data as ChatMessage)
          else if (event === 'room-signal') danmakuSignals.push(data as RoomSignal)
        },
        close: () => {},
      })
      expect(unsubscribe).not.toBeNull()

      await waitFor(() => (danmakuStates.includes('connected') && activeDanmakuSocket ? true : false))
      expect(activeDanmakuSocket!.sentFrames.some(f => f.type === 'loginreq' && f.roomid === '6979222')).toBe(true)
      expect(activeDanmakuSocket!.sentFrames.some(f => f.type === 'joingroup' && f.rid === '6979222')).toBe(true)

      activeDanmakuSocket!.pushStt({
        type: 'chatmsg',
        cid: 'dm-1001',
        uid: '42',
        nn: '水友A',
        txt: '斗鱼插件起飞',
        col: '1',
        brid: '6979222',
        bnn: '铁粉',
        bl: '15',
      })
      activeDanmakuSocket!.pushStt({
        type: 'dgb',
        gfid: '824',
        uid: '43',
        nn: '水友B',
        gfcnt: '3',
      })
      activeDanmakuSocket!.pushStt({
        type: 'rss',
        rid: '6979222',
        ss: '1',
      })

      await waitFor(() => (danmakuMessages.length >= 2 && danmakuSignals.length >= 1 ? true : false))
      expect(danmakuMessages[0]).toMatchObject({
        platform: 'douyu',
        room: '6979222',
        username: '水友A',
        text: '斗鱼插件起飞',
        sender: { uid: '42', fansBadge: { room: '6979222', name: '铁粉', level: 15 } },
      })
      expect(danmakuMessages[1]).toMatchObject({
        platform: 'douyu',
        username: '水友B',
        system: true,
        gift: { kind: 'gift', id: '824', count: 3 },
      })
      expect(danmakuSignals[0]).toMatchObject({
        platform: 'douyu',
        room: '6979222',
        kind: 'live',
        live: true,
      })

      unsubscribe!()
      relay.closeIdleRoom('6979222')
      await waitFor(() => socketBridge.activeSocketCount() === 0)

      // 6. Danmaku Send + Main single write-lane mutual exclusion!
      const stateCall = await platformHost.callDanmakuSend('douyu', 'danmakuSend.getState', { room: '6979222' })
      expect(stateCall).toMatchObject({
        handled: true,
        ok: true,
        value: { platform: 'douyu', loggedIn: true, canSend: true, uid: '10086', activeColor: 0 },
      })

      const colorsCall = await platformHost.callDanmakuSend('douyu', 'danmakuSend.getColors', { room: '6979222' })
      expect(colorsCall.handled && colorsCall.ok).toBe(true)
      const setColorCall = await platformHost.callDanmakuSend('douyu', 'danmakuSend.setColor', { room: '6979222', color: 1 })
      expect(setColorCall).toMatchObject({ handled: true, ok: true, value: { ok: true, activeColor: 1 } })

      // Hold Main's single write-lane -> danmakuSend.send MUST fail fast with `busy` without opening gateway!
      const gatewaysBeforeBusy = gatewaySockets.length
      let releaseBlocker!: () => void
      const blockerStarted = new Promise<void>(resolve => {
        void tasks.runAccountOperation(
          { accountId: 'default', originRoom: '6979222', rooms: ['6979222'] },
          async () => {
            resolve()
            await new Promise<void>(done => { releaseBlocker = done })
            return 'done'
          },
          new AbortController().signal,
        )
      })
      await blockerStarted

      const busySend = await platformHost.callDanmakuSend('douyu', 'danmakuSend.send', {
        room: '6979222',
        text: '并发弹幕',
      })
      expect(busySend).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'waiting-user', detail: { reason: 'busy' } },
      })
      expect(gatewaySockets.length).toBe(gatewaysBeforeBusy)

      // Release write-lane -> danmakuSend.send acquires lease, sends colored message, releases lease cleanly!
      releaseBlocker()
      await waitFor(() => !douyuBridge.hasActiveWrites())

      const okSend = await platformHost.callDanmakuSend('douyu', 'danmakuSend.send', {
        room: '6979222',
        text: '正式弹幕',
      })
      expect(okSend).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'succeeded' },
      })
      expect(douyuBridge.hasActiveWrites()).toBe(false)
      await waitFor(() => socketBridge.activeSocketCount() === 0)
      const sentChat = gatewaySockets.at(-1)?.sentFrames.find(f => f.type === 'chatmessage')
      expect(sentChat).toMatchObject({ content: '正式弹幕', col: '1', ifs: '1', sender: '10086' })

      // Reload `fy1.platform-douyu` -> persisted color 1 survives reload & clears room cooldown for reverse contention test!
      await manager.reloadPlugin('fy1.platform-douyu')
      const stateAfterReload = await platformHost.callDanmakuSend('douyu', 'danmakuSend.getState', { room: '6979222' })
      expect(stateAfterReload).toMatchObject({
        handled: true,
        ok: true,
        value: { activeColor: 1 },
      })

      // Reverse write-lane contention + post-dispatch cancel:
      // While danmakuSend has atomically dispatched `chatmessage` via `sendWithLease` and awaits receipt,
      // Main's write lane MUST stay occupied (`busy` for another account write) until cancelled & closed!
      holdNextChatRes = true
      const dispatchedReady = new Promise<void>(resolve => { onGatewayChatDispatched = resolve })
      const cancelSendAc = new AbortController()
      const inFlightSendPromise = platformHost.callDanmakuSend(
        'douyu',
        'danmakuSend.send',
        { room: '6979222', text: '占道测试弹幕' },
        cancelSendAc.signal,
      )
      await dispatchedReady

      expect(douyuBridge.hasActiveWrites()).toBe(true)
      const contender = await tasks.runAccountOperation(
        { accountId: 'default', originRoom: '6979222', rooms: ['6979222'] },
        async () => 'should-not-run',
        new AbortController().signal,
      )
      expect(contender.status).toBe('busy')

      cancelSendAc.abort()
      await inFlightSendPromise.catch(() => null)
      await waitFor(() => !douyuBridge.hasActiveWrites() && socketBridge.activeSocketCount() === 0)

      // 7. Search via LiveSearchService + opaque SearchImageStore.
      const searchRes = await searchService.search({ query: '大主播', platforms: ['douyu'] })
      expect(searchRes.items).toHaveLength(1)
      expect(searchRes.items[0]).toMatchObject({
        platform: 'douyu',
        roomId: '6979222',
        displayRoom: '6657',
        nickname: '大主播',
        status: 'live',
      })
      expect(searchRes.items[0]!.coverUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(recordedPurposes.search!.every(p => p === 'api')).toBe(true)

      // 8. Room Metadata via SavedRoomsMonitor + createRoomMetadataCollector.
      const saved = savedStore.save({
        role: 'official',
        input: 'https://www.douyu.com/6657',
        platform: 'douyu',
        label: '斗鱼收藏',
      })
      const refreshed = await monitor.refresh({ id: saved.id }, false)
      expect(refreshed[0]!.metadata).toMatchObject({
        roomId: '6979222',
        nickname: '大主播',
        title: '收藏监控实时标题',
        status: 'live',
      })
      expect(recordedPurposes.roomMetadata).toEqual(['api'])

      // 9. Following via FollowingService (status + 2-page read + opaque avatars).
      const sources = await followingService.listSources()
      expect(sources).toEqual([
        expect.objectContaining({
          platform: 'douyu',
          loggedIn: true,
          busy: false,
        }),
      ])
      const folRes = await followingService.read({ platform: 'douyu', accountId: 'default' }, 1)
      expect(folRes.coverage).toBe('all-pages')
      expect(folRes.channels).toHaveLength(2)
      expect(folRes.channels[0]).toMatchObject({ id: '6979222', platform: 'douyu', status: 'live' })
      expect(folRes.channels[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(folRes.channels[1]).toMatchObject({ id: '100001', platform: 'douyu', status: 'offline' })
      expect(recordedPurposes.following).toEqual(['api', 'api'])

      // 10. Pure-core invocation counters: EVERY capability pluginCalls > 0, builtinCalls === 0!
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform.douyu?.builtinCalls).toBe(0)
      for (const cap of ['resolve-room', 'stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following'] as const) {
        expect(stats.byPlatform.douyu?.byCapability[cap]?.pluginCalls).toBeGreaterThan(0)
        expect(stats.byPlatform.douyu?.byCapability[cap]?.builtinCalls).toBe(0)
      }

      // 11. Bidirectional Fault Isolation!
      // 11a. Crash `fy1.douyu-ex-pilot` -> `fy1.platform-douyu` stays healthy & serves streams uninterrupted.
      const exChild = activeChildren.get('fy1.douyu-ex-pilot')
      expect(exChild).toBeDefined()
      exChild!.kill()

      await waitFor(() => {
        const entry = manager.snapshot().plugins.find(p => p.id === 'fy1.douyu-ex-pilot')
        return entry && (entry.crashCount ?? 0) >= 1 ? entry : null
      })

      const douyuDuringExCrash = manager.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')
      expect(douyuDuringExCrash).toMatchObject({ hostState: 'running', crashCount: 0 })
      const streamDuringExCrash = await platformHost.resolveStream('douyu', { input: '6979222', platform: 'douyu' })
      expect(streamDuringExCrash).toMatchObject({ ok: true })

      // Wait for `fy1.douyu-ex-pilot` to auto-recover.
      await waitFor(() => {
        const entry = manager.snapshot().plugins.find(p => p.id === 'fy1.douyu-ex-pilot')
        return entry?.hostState === 'running' ? entry : null
      })
      const exCrashCountAfterRecovery = manager.snapshot().plugins.find(p => p.id === 'fy1.douyu-ex-pilot')?.crashCount ?? 0

      // 11b. Crash `fy1.platform-douyu` -> `fy1.douyu-ex-pilot` stays healthy & serves RPC uninterrupted!
      const douyuChild = activeChildren.get('fy1.platform-douyu')
      expect(douyuChild).toBeDefined()
      douyuChild!.kill()

      await waitFor(() => {
        const entry = manager.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')
        return entry && (entry.crashCount ?? 0) >= 1 ? entry : null
      })

      const exDuringDouyuCrash = manager.snapshot().plugins.find(p => p.id === 'fy1.douyu-ex-pilot')
      expect(exDuringDouyuCrash?.hostState).toBe('running')
      expect(exDuringDouyuCrash?.crashCount).toBe(exCrashCountAfterRecovery)
      const automationsDuringCrash = await manager.invokePlugin('fy1.douyu-ex-pilot', 'getAutomations', {})
      expect(automationsDuringCrash.ok).toBe(true)

      // Wait for `fy1.platform-douyu` to auto-recover and verify cross-plugin delegation & streams resume!
      await waitFor(() => {
        const entry = manager.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')
        return entry?.hostState === 'running' ? entry : null
      })
      const recoveredResolve = await douyuBridge.resolveRoom('6657', 'fy1.douyu-ex-pilot')
      expect(recoveredResolve).toMatchObject({ ok: true, identity: { room: '6979222' } })
      const recoveredStream = await platformHost.resolveStream('douyu', { input: '6979222', platform: 'douyu' })
      expect(recoveredStream).toMatchObject({ ok: true })

      expect(builtInResolveRoomSpy).not.toHaveBeenCalled()
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      relay.closeAll()
      monitor.dispose()
      followingService.dispose()
      searchService.dispose()
      acquisition.dispose()
      await manager.dispose()
      douyuBridge.dispose()
      tasks.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 60_000)
})
