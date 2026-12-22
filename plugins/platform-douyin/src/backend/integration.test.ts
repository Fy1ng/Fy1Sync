import { fork, type ChildProcess } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../../../server/config'
import { DanmakuRelay } from '../../../../server/danmaku/relay'
import type { NetworkWebSocketLike } from '../../../../server/danmaku/types'
import { FeatureApi } from '../../../../server/featureApi'
import { FollowingService } from '../../../../server/following/service'
import { directNetwork } from '../../../../server/networkPolicy'
import { createRoomMetadataCollector } from '../../../../server/platforms/roomMetadata'
import { SearchImageStore } from '../../../../server/search/imageStore'
import { Acquisition } from '../../../../electron/acquisition'
import { registerPlatformRoomFeatures } from '../../../../electron/platformRoomFeatures'
import { SavedRoomsStore } from '../../../../electron/savedRooms'
import { SavedRoomsMonitor } from '../../../../electron/savedRoomsMonitor'
import type { PluginNetResponse } from '../../../../packages/plugin-sdk'
import { PluginAuthBridge } from '../../../../electron/plugins/authBridge'
import { PluginNetworkBridge } from '../../../../electron/plugins/networkBridge'
import { PlatformHostRouter } from '../../../../electron/plugins/platformHost'
import { PluginManager, type PluginWorkerProcessLike } from '../../../../electron/plugins/pluginManager'
import { PluginSocketBridge } from '../../../../electron/plugins/socketBridge'
import { PluginToolsBridge } from '../../../../electron/plugins/toolsBridge'
import { DOUYIN_USER_AGENT } from './constants'
import { douyinProtoField as field, encodeDouyinAck } from './danmakuProtocol'
import {
  DOUYIN_LOGIN_IDENTITY_URL,
  DOUYIN_SIGNING_ORIGIN,
  DOUYIN_SIGNING_TIME_URL,
  douyinCookieFingerprint,
  parseDouyinSigningSnapshot,
} from './httpSigning'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..')
const PLUGIN_SRC_DIR = path.resolve(THIS_DIR, '..', '..')

const tempDirs: string[] = []
let builtSharedDir = ''
let builtWorkerPath = ''
let childLauncherPath = ''
let builtDouyinDir = ''

const IDS = {
  webRoom: '100',
  roomId: '9000000000000000001',
  userUniqueId: '9000000000000000002',
  anchorId: '9000000000000000100',
  messageId: '18446744073709551613',
  logId: '18446744073709551614',
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const joinBytes = (...values: Uint8Array[]): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(values.flatMap(value => [...value]))

function makeTempDir(prefix = 'fy1-douyin-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5_000,
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 15))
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

function createFakeWebSocket() {
  const listeners = new Map<string, Set<(ev: unknown) => void>>()
  const sent: Array<string | Uint8Array> = []
  let closed = false

  const emit = (type: string, event: unknown) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
  }

  const socket: NetworkWebSocketLike = {
    binaryType: 'arraybuffer',
    send(data) {
      if (typeof data === 'string') sent.push(data)
      else if (ArrayBuffer.isView(data)) sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      else sent.push(new Uint8Array(data))
    },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      emit('close', { code, reason, wasClean: true })
    },
    addEventListener(type, listener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
  }

  return {
    socket,
    sent,
    isClosed: () => closed,
    triggerOpen: () => emit('open', {}),
    triggerMessage: (data: Uint8Array) => emit('message', { data }),
  }
}

function makeDouyinSsrPageHtml(nowSec: number): string {
  const room = {
    id_str: IDS.roomId,
    status: 2,
    title: '抖音纯核集成测试直播',
    create_time: nowSec - 120,
    owner: {
      id_str: IDS.anchorId,
      nickname: '集成测试主播',
      avatar_thumb: { url_list: ['https://p3-webcast.douyinpic.com/int-avatar.png'] },
    },
    stream_url: {
      live_core_sdk_data: {
        pull_data: {
          options: {
            qualities: [
              { sdk_key: 'origin', name: '原画', level: 4, resolution: '1920x1080', frame_rate: 60 },
              { sdk_key: 'sd', name: '高清', level: 2, resolution: '1280x720', frame_rate: 30 },
            ],
          },
          stream_data: JSON.stringify({
            data: {
              origin: {
                main: {
                  flv: 'https://pull-flv-l11.douyincdn.com/stage/int-high.flv',
                  hls: 'https://pull-hls-l11.douyincdn.com/stage/int-high.m3u8',
                  sdk_params: JSON.stringify({ VCodec: 'h264' }),
                },
              },
              sd: {
                main: {
                  flv: 'https://pull-flv-l11.douyincdn.com/stage/int-low.flv',
                  hls: 'https://pull-hls-l11.douyincdn.com/stage/int-low.m3u8',
                  sdk_params: JSON.stringify({ VCodec: 'h264' }),
                },
              },
            },
          }),
        },
      },
    },
  }
  const state = { roomStore: { roomInfo: { web_rid: IDS.webRoom, roomId: IDS.roomId, room } } }
  const data = ['$', 'div', null, { state, user_unique_id: IDS.userUniqueId }]
  return `<script>self.__pace_f.push(${JSON.stringify([1, `0:${JSON.stringify(data)}\n`])});</script>`
}

function makeImFetchResponse(): Uint8Array<ArrayBuffer> {
  return joinBytes(
    field(2, 'int-cursor'),
    field(5, 'int-internal'),
    field(8, 15n),
    field(9, 1n),
    field(14, 'wss://webcast5-ws-web-hl.douyin.com/webcast/im/push/v2/'),
  )
}

function makeWsPushFrame(): Uint8Array<ArrayBuffer> {
  const common1 = joinBytes(field(2, BigInt(IDS.messageId)), field(3, BigInt(IDS.roomId)))
  const user1 = joinBytes(field(3, '集成弹幕观众'), field(23, field(6, 20n)))
  const chat = joinBytes(
    field(1, 'WebcastChatMessage'),
    field(2, joinBytes(field(1, common1), field(2, user1), field(3, '纯核插件收到的弹幕'))),
    field(3, BigInt(IDS.messageId)),
  )
  const common2 = joinBytes(field(2, 18446744073709551600n), field(3, BigInt(IDS.roomId)))
  const viewers = joinBytes(
    field(1, 'WebcastRoomUserSeqMessage'),
    field(2, joinBytes(field(1, common2), field(3, 6789n))),
    field(3, 18446744073709551600n),
  )
  const common3 = joinBytes(field(2, 18446744073709551601n), field(3, BigInt(IDS.roomId)))
  const lotteryClue = joinBytes(
    field(1, 'WebcastLotteryEventMessage'),
    field(2, joinBytes(field(1, common3), field(2, 9000000000000000042n), field(3, 1n))),
    field(3, 18446744073709551601n),
  )
  const resp = joinBytes(
    field(1, chat),
    field(1, viewers),
    field(1, lotteryClue),
    field(2, 'int-cursor-2'),
    field(5, 'int-internal-2'),
    field(8, 15n),
    field(9, 1n),
  )
  return joinBytes(
    field(2, BigInt(IDS.logId)),
    field(5, joinBytes(field(1, 'compress_type'), field(2, 'gzip'))),
    field(5, joinBytes(field(1, 'im-internal_ext'), field(2, 'int-ack-ext'))),
    field(6, 'pb'),
    field(7, 'msg'),
    field(8, gzipSync(resp)),
  )
}

function makeTestSigningMaterial(cookieHeader: string, uid = '12345') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const rawPub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from(jwk.y!, 'base64url'),
  ]).toString('base64')
  return parseDouyinSigningSnapshot({
    origin: DOUYIN_SIGNING_ORIGIN,
    accountUid: uid,
    cookieFingerprint: douyinCookieFingerprint(cookieHeader),
    userAgent: DOUYIN_USER_AGENT,
    cryptData: JSON.stringify({
      ec_privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      ec_publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    }),
    serverData: JSON.stringify({
      ticket: 'int-ticket-1',
      ts_sign: 'ts.2.int',
      client_cert: `pub.${rawPub}`,
    }),
  }, Date.now())
}

function createStubAcquisition(platformHost: PlatformHostRouter) {
  const capturedBufferInputs: Array<{ url: string; headers?: Record<string, string> }> = []
  const capturedMediaAccess: Array<{ entry: boolean; scope: { permits: (u: URL, addrs: readonly string[], entry: boolean) => boolean } } | undefined> = []
  const bufListeners = new Set<(state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void>()
  const stubBuffer = {
    subscribe: (listener: (state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void) => {
      bufListeners.add(listener)
      return () => { bufListeners.delete(listener) }
    },
    start: vi.fn(async (role: string, prepare: () => Promise<{ url: string; headers?: Record<string, string> }>) => {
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
      youtube: { ...emptyLogin },
      twitch: { ...emptyLogin },
      douyu: { ...emptyLogin },
      bilibili: { ...emptyLogin },
      huya: { ...emptyLogin },
      douyin: { ...emptyLogin },
    })),
  }
  const acquisition = new Acquisition({
    buffer: stubBuffer as unknown as ConstructorParameters<typeof Acquisition>[0]['buffer'],
    logins: stubLogins as unknown as ConstructorParameters<typeof Acquisition>[0]['logins'],
    runYtDlp: vi.fn(async () => { throw new Error('built-in yt-dlp must not run in pure-core') }),
    mediaInput: vi.fn(async (url, _headers, _network, access) => {
      capturedMediaAccess.push(access)
      return { url, proxyUrl: url }
    }),
    fetchImpl: vi.fn(async () => new Response('ok', { status: 200 })),
    proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
    dns: async () => ['93.184.216.34'],
    platformHost,
    builtinPlatformsEnabled: false,
  })
  return { acquisition, capturedBufferInputs, capturedMediaAccess }
}

beforeAll(async () => {
  builtSharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-douyin-worker-'))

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
  builtDouyinDir = path.join(builtSharedDir, 'platform-douyin')
  const archivePath = path.join(builtSharedDir, 'platform-douyin.fy')
  const built = await buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: PLUGIN_SRC_DIR,
    dirName: 'platform-douyin',
    outDir: builtDouyinDir,
    archivePath,
  })
  expect(built.bytes).toBeGreaterThan(100)
}, 45_000)

afterAll(() => {
  if (builtSharedDir) fs.rmSync(builtSharedDir, { recursive: true, force: true })
})

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('fy1.platform-douyin Real-Worker Pure-Core Integration', () => {
  it('runs built backend.mjs end-to-end across Acquisition, DanmakuRelay, danmakuSend, roomFeatures, SavedRoomsMonitor, and FollowingService with builtinCalls === 0', async () => {
    const userDataDir = makeTempDir('fy1-douyin-ud-')
    const nowSec = Math.floor(Date.now() / 1000)
    const loggedInCookie = 'sessionid=int-session-1; msToken=int-ms-token=; UIFID=int-uifid'
    const signingMaterial = makeTestSigningMaterial(loggedInCookie, '12345')
    let activeCookie: string | null = loggedInCookie
    let activeNickname = '抖音集成测试号'
    let authRevision = 'rev-1'

    const recordedPurposes: Record<string, Array<string | undefined>> = {
      streamPage: [],
      following: [],
      lottery: [],
      chatSend: [],
    }
    const shareCookiesSent: Array<string | undefined> = []
    const wsOpenRequests: Array<{ url: string; headers?: Readonly<Record<string, string>> }> = []
    let fakeWs: ReturnType<typeof createFakeWebSocket> | null = null

    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => ({
          youtube: { ...emptyLogin },
          twitch: { ...emptyLogin },
          douyu: { ...emptyLogin },
          bilibili: { ...emptyLogin },
          huya: { ...emptyLogin },
          douyin: {
            loggedIn: Boolean(activeCookie),
            cookieCount: activeCookie ? 3 : 0,
            authKeysPresent: activeCookie ? ['sessionid'] : [],
            ...(activeNickname ? { nickname: activeNickname } : {}),
            expiresAt: null,
            hasSessionCookies: Boolean(activeCookie),
          },
        }),
        savedUserId: async (platform) => (platform === 'douyin' && activeCookie ? '12345' : undefined),
        loginInProgress: () => false,
        readRevision: (platform) => (platform === 'douyin' ? authRevision : '0'),
        cookieHeader: async (platform) => (platform === 'douyin' ? (activeCookie ?? '') : ''),
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => (activeCookie ? signingMaterial : null),
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req): Promise<PluginNetResponse | null> => {
        if (req.url === 'https://v.douyin.com/NKM8SvW_MGA/') {
          shareCookiesSent.push(req.headers?.Cookie ?? req.headers?.cookie)
          const reflowState = {
            idStr: IDS.roomId,
            status: 4,
            owner: { webRid: IDS.webRoom, nickname: '集成测试主播' },
            streamUrl: {},
          }
          return {
            status: 200,
            ok: true,
            url: `https://webcast.amemv.com/douyin/webcast/reflow/${IDS.roomId}`,
            headers: {},
            bodyText: `<script>self.__rsc_f.push(${JSON.stringify([1, JSON.stringify(reflowState)])});</script>`,
            dispatched: true,
          }
        }
        if (req.url === 'https://live.douyin.com/100') {
          if (req.networkPurpose === 'media') recordedPurposes.streamPage!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: makeDouyinSsrPageHtml(nowSec),
            setCookies: ['ttwid=int-anon-ttwid; Path=/; Secure'],
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/im/fetch/')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: '',
            bodyBytes: makeImFetchResponse(),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/lottery/melon/lottery_info/')) {
          recordedPurposes.lottery!.push(req.networkPurpose)
          expect(req.headers?.Cookie).toBe('ttwid=int-anon-ttwid')
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: {
                lottery_info: {
                  lottery_id_str: '9000000000000000042',
                  room_id_str: IDS.roomId,
                  status: 1,
                  current_time: nowSec,
                  draw_time: nowSec + 120,
                  prize_count: 50,
                  lucky_count: 2,
                  prize_info: { type: 1, name: '集成测试福袋', prize_description: '50 抖币' },
                  conditions: [{ type: 3, content: '纯核福袋口令' }],
                },
              },
            }),
            dispatched: true,
          }
        }
        if (req.url === DOUYIN_SIGNING_TIME_URL) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'bd-ticket-guard-ts': String(nowSec) },
            bodyText: '',
            dispatched: true,
          }
        }
        if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345', nickname: activeNickname } }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/room/chat/')) {
          recordedPurposes.chatSend!.push(req.networkPurpose)
          expect(req.headers?.['bd-ticket-guard-version']).toBe('2')
          expect(req.headers?.Cookie).toContain('bd-web-sign-page-guard=')
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: {
                msg_id_str: '9000000000000000888',
                content: '测试纯核发送',
                room_id_str: IDS.roomId,
              },
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/web/feed/follow/')) {
          recordedPurposes.following!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: {
                data: [
                  {
                    web_rid: '100',
                    room: {
                      status: 2,
                      title: '关注页直播标题',
                      room_view_stats: { display_value: 4321 },
                      owner: {
                        nickname: '集成测试主播',
                        avatar_thumb: { url_list: ['https://p3-webcast.douyinpic.com/int-avatar.png'] },
                      },
                    },
                  },
                ],
              },
            }),
            dispatched: true,
          }
        }
        return null
      },
    })

    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: (input) => {
        wsOpenRequests.push({ url: input.url, headers: input.headers })
        fakeWs = createFakeWebSocket()
        return fakeWs.socket
      },
    })
    const toolsBridge = new PluginToolsBridge({ authBridge })
    const platformHost = new PlatformHostRouter({
      builtinPlatformsEnabled: false,
      networkBridge,
      toolsBridge,
    })

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      networkBridge,
      socketBridge,
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    const { acquisition, capturedBufferInputs, capturedMediaAccess } = createStubAcquisition(platformHost)
    const relay = new DanmakuRelay({ platformHost })
    const featureApi = new FeatureApi()
    const openedUrls: string[] = []
    const roomFeatures = registerPlatformRoomFeatures({
      api: featureApi,
      relay,
      proxy: resolveConfig({}).proxy,
      source: () => null,
      openExternal: async (url) => { openedUrls.push(url) },
      network: () => directNetwork,
      bilibiliCookieHeader: async () => '',
      bilibiliAccount: async () => null,
      enabled: true,
      platformHost,
    })
    const imageStore = new SearchImageStore({
      fetchImpl: async () => new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
      resolve: async () => ['93.184.216.34'],
    })
    const followingService = new FollowingService({
      images: imageStore,
      platformHost,
      builtinPlatformsEnabled: false,
    })
    const savedDir = makeTempDir('fy1-douyin-saved-')
    const savedStore = new SavedRoomsStore(savedDir, {
      isPluginPlatform: (p) => platformHost.hasPlatform(p),
    })
    const collect = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir: savedDir,
      resolveRoom: async () => { throw new Error('built-in resolveRoom must not run') },
      platformHost,
      builtinPlatformsEnabled: false,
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

      // 1. BEFORE install: Acquisition MUST fail with `plugin-required` & zero builtin calls.
      const beforeInstall = await acquisition.resolve('https://live.douyin.com/100', undefined, 'official')
      expect(beforeInstall).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'douyin' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 2. Load the REAL built `fy1.platform-douyin` plugin into its isolated worker!
      const loaded = await manager.loadDevDirectory(builtDouyinDir)
      expect(loaded.id).toBe('fy1.platform-douyin')
      expect(loaded.status).toBe('enabled')

      const catalogEntry = manager.snapshot().platforms?.find(p => p.id === 'douyin')
      expect(catalogEntry).toMatchObject({
        id: 'douyin',
        label: '抖音',
        ownerPluginId: 'fy1.platform-douyin',
        source: 'plugin',
        state: 'ready',
      })

      // Input classification: matches live.douyin.com, douyin:100, mobile share caption, and NEVER steals bare Douyu digits!
      expect(await platformHost.classifyMediaInput('https://live.douyin.com/100')).toMatchObject({
        matched: true, platform: 'douyin', roomId: '100', canonicalUrl: 'https://live.douyin.com/100', source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('douyin:100')).toMatchObject({
        matched: true, platform: 'douyin', roomId: '100', source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('正在直播 https://v.douyin.com/NKM8SvW_MGA/ 快来！')).toMatchObject({
        matched: true, platform: 'douyin', canonicalUrl: 'https://v.douyin.com/NKM8SvW_MGA/', source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('9999')).toMatchObject({
        matched: true, platform: 'douyu', roomId: '9999', pluginRequired: true,
      })

      // 3. Acquisition end-to-end via mobile share caption -> reflow -> current webRoom!
      const acqRes = await acquisition.resolve('正在直播 https://v.douyin.com/NKM8SvW_MGA/ 快来！', undefined, 'official')
      expect(acqRes.ok).toBe(true)
      if (acqRes.ok) {
        expect(acqRes.stream).toMatchObject({
          platform: 'douyin',
          channel: '100',
          sourceRoom: IDS.roomId,
          displayRoom: '100',
          danmakuRoom: 'douyin:100',
          streamerName: '集成测试主播',
          quality: 'origin',
        })
        expect(acqRes.stream.headers).toBeUndefined()
      }
      expect(shareCookiesSent).toEqual([undefined])
      expect(recordedPurposes.streamPage).toEqual(['media'])
      expect(capturedBufferInputs[0]?.url).toBe('https://pull-flv-l11.douyincdn.com/stage/int-high.flv')
      expect(capturedBufferInputs[0]?.headers?.Cookie).toBeUndefined()
      expect(capturedBufferInputs[0]?.headers?.cookie).toBeUndefined()
      expect(capturedMediaAccess[0]?.entry).toBe(false)
      expect(capturedMediaAccess[0]?.scope.permits(new URL('http://127.0.0.1/secret.flv'), ['127.0.0.1'], false)).toBe(false)

      // Direct platformHost.resolveStream confirms FLV/HLS rotation (`lineAttempt: 1`), `cdnLineCount: 2`, and zero Cookie header!
      const rotated = await platformHost.resolveStream('douyin', {
        input: 'https://live.douyin.com/100',
        platform: 'douyin',
        lineAttempt: 1,
      })
      expect(rotated).toMatchObject({
        ok: true,
        stream: {
          platform: 'douyin',
          kind: 'hls',
          cdnLineCount: 2,
          url: 'https://pull-hls-l11.douyincdn.com/stage/int-high.m3u8',
        },
      })
      if (rotated?.ok) {
        expect(rotated.stream.headers).toEqual({ Referer: 'https://live.douyin.com/', 'User-Agent': DOUYIN_USER_AGENT })
      }

      // 4. DanmakuRelay + WS protobuf frames + ACK + querySession + Lottery roomFeatures!
      const receivedEvents: Array<{ event: string; data: unknown }> = []
      const unsubDanmaku = relay.subscribe('douyin:100', {
        write: (event, data) => { receivedEvents.push({ event, data }); return true },
        close: () => {},
      })
      expect(unsubDanmaku).not.toBeNull()

      await waitFor(() => (fakeWs && wsOpenRequests.length === 1 ? fakeWs : null))
      // WS cookie MUST be anonymous ttwid only, NEVER logged-in sessionid!
      expect(wsOpenRequests[0]?.headers?.Cookie).toBe('ttwid=int-anon-ttwid')
      expect(JSON.stringify(wsOpenRequests[0])).not.toContain('int-session-1')

      fakeWs!.triggerOpen()
      await waitFor(() => (fakeWs!.sent.length >= 1 ? true : false))
      expect(Buffer.from(fakeWs!.sent[0] as Uint8Array).toString('hex')).toBe('3a026862')

      fakeWs!.triggerMessage(makeWsPushFrame())
      await waitFor(() => receivedEvents.some(e => e.event === 'danmaku'))
      await waitFor(() => (fakeWs!.sent.length >= 2 ? true : false))
      expect(fakeWs!.sent[1]).toEqual(encodeDouyinAck(IDS.logId, 'int-ack-ext'))
      expect(receivedEvents.find(e => e.event === 'danmaku')?.data).toMatchObject({
        platform: 'douyin',
        room: 'douyin:100',
        text: '纯核插件收到的弹幕',
        username: '集成弹幕观众',
        level: 20,
      })
      expect(receivedEvents.find(e => e.event === 'room-signal')?.data).toMatchObject({
        platform: 'douyin',
        kind: 'viewers',
        room: 'douyin:100',
        count: 6789,
      })

      // queryRoomClient returns active metadata & lottery clues without instanceof DouyinDanmakuClient!
      const queried = await relay.queryRoomClient('douyin:100', 'lottery-metadata')
      expect(queried).toMatchObject({
        webRoom: '100',
        roomId: IDS.roomId,
        userUniqueId: IDS.userUniqueId,
        uniqueId: IDS.userUniqueId,
        ttwid: 'ttwid=int-anon-ttwid',
        lotteryClues: [expect.objectContaining({ lotteryId: '9000000000000000042' })],
      })

      // 5. registerPlatformRoomFeatures -> getDouyinLottery + openDouyinLotteryRoom!
      roomFeatures.select('douyin:100')
      const lotteryRes = await featureApi.invoke('getDouyinLottery', { room: 'douyin:100' })
      expect(lotteryRes).toMatchObject({
        ok: true,
        value: {
          room: 'douyin:100',
          roomId: IDS.roomId,
          status: 'active',
          activity: {
            id: '9000000000000000042',
            commentCommand: '纯核福袋口令',
            prize: { name: '集成测试福袋', count: 50, winners: 2 },
          },
        },
      })
      const openLottery = await featureApi.invoke('openDouyinLotteryRoom', {
        room: 'douyin:100',
        roomId: IDS.roomId,
        activityId: '9000000000000000042',
      })
      expect(openLottery).toEqual({ ok: true, value: { opened: true } })
      expect(openedUrls).toEqual(['https://live.douyin.com/100'])

      // 6. danmakuSend (getState + signed send + auth:changed invalidation)!
      const sendState1 = await platformHost.callDanmakuSend('douyin', 'danmakuSend.getState', {})
      expect(sendState1).toMatchObject({
        handled: true,
        ok: true,
        value: { loggedIn: true, canSend: true, uid: '12345', nickname: '抖音集成测试号' },
      })
      const sendRes = await platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
        room: 'douyin:100',
        text: '测试纯核发送',
        expectedUid: '12345',
      })
      expect(sendRes).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', messageId: '9000000000000000888' },
      })

      // 7. SavedRoomsMonitor + createRoomMetadataCollector!
      const saved = savedStore.save({
        role: 'official',
        input: 'https://live.douyin.com/100',
        platform: 'douyin',
        label: '抖音收藏房间',
      })
      const refreshed = await monitor.refresh({ id: saved.id }, false)
      expect(refreshed[0]!.metadata).toMatchObject({
        roomId: '100',
        url: 'https://live.douyin.com/100',
        nickname: '集成测试主播',
        title: '抖音纯核集成测试直播',
        status: 'live',
        startTimeSource: 'platform',
      })
      expect(refreshed[0]!.metadata?.lastStartedAt).toBeTypeOf('number')

      // 8. FollowingService (source status + live-only read + auth:changed invalidation + logged-out error)!
      const sources1 = await followingService.listSources()
      expect(sources1).toEqual([
        expect.objectContaining({
          platform: 'douyin',
          loggedIn: true,
          busy: false,
          feedScope: 'live-only',
          supportsLiveStatus: true,
          accountLabel: '抖音集成测试号',
        }),
      ])
      const folRes = await followingService.read({ platform: 'douyin' }, 1)
      expect(folRes.feedScope).toBe('live-only')
      expect(folRes.channels).toHaveLength(1)
      expect(folRes.channels[0]).toMatchObject({
        id: '100',
        platform: 'douyin',
        nickname: '集成测试主播',
        title: '关注页直播标题',
        status: 'live',
        popularity: 4321,
      })
      expect(folRes.channels[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)

      // Auth change clears cached state across following + danmakuSend immediately!
      activeCookie = null
      activeNickname = ''
      authRevision = 'rev-2'
      manager.emitHostEvent('auth:changed', { platform: 'douyin', revision: 'rev-2', busy: false })
      await waitFor(async () => {
        const st = await platformHost.callDanmakuSend('douyin', 'danmakuSend.getState', {})
        return st.handled && st.ok && (st.value as { loginState?: string })?.loginState === 'signed-out'
      })
      await expect(followingService.read({ platform: 'douyin', refresh: true }, 1))
        .rejects.toMatchObject({ code: 'following-login-required' })

      // 9. Verify pure-core invocation counters: pluginCalls > 0 and builtinCalls === 0 for EVERY capability!
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform.douyin?.builtinCalls).toBe(0)
      for (const cap of ['stream', 'danmaku', 'danmaku-send', 'room-features', 'room-metadata', 'following']) {
        expect(stats.byPlatform.douyin?.byCapability[cap]?.pluginCalls).toBeGreaterThan(0)
        expect(stats.byPlatform.douyin?.byCapability[cap]?.builtinCalls).toBe(0)
      }

      // 10. Clean teardown: close danmaku session + disable plugin -> ZERO leaked sockets & `plugin-required`!
      unsubDanmaku?.()
      relay.closeIdleRoom('douyin:100')
      await waitFor(() => (socketBridge.activeSocketCount() === 0 && fakeWs!.isClosed() ? true : false))
      expect(socketBridge.activeSocketCount()).toBe(0)

      await manager.setEnabled('fy1.platform-douyin', false)
      const afterDisable = await acquisition.resolve('https://live.douyin.com/100', undefined, 'official')
      expect(afterDisable).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'douyin' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      roomFeatures.dispose()
      featureApi.dispose()
      relay.closeAll()
      monitor.dispose()
      followingService.dispose()
      acquisition.dispose()
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 35_000)

  it('concurrent FollowingService refresh during send prepare and send receipt phases does NOT abort in-flight danmaku send in real worker', async () => {
    const userDataDir = makeTempDir('fy1-douyin-conc-')
    const nowSec = Math.floor(Date.now() / 1000)
    const loggedInCookie = 'sessionid=int-conc-1; msToken=int-ms-token=; UIFID=int-uifid'
    const signingMaterial = makeTestSigningMaterial(loggedInCookie, '12345')
    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }

    const makeDeferred = <T,>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((res) => { resolve = res })
      return { promise, resolve }
    }

    let pageGate: ReturnType<typeof makeDeferred<void>> | null = makeDeferred<void>()
    let pageEntered = makeDeferred<void>()
    let chatGate: ReturnType<typeof makeDeferred<void>> | null = null
    let chatEntered = makeDeferred<void>()
    let chatDispatches = 0
    const seenChatCookies: string[] = []

    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => ({
          youtube: { ...emptyLogin },
          twitch: { ...emptyLogin },
          douyu: { ...emptyLogin },
          bilibili: { ...emptyLogin },
          huya: { ...emptyLogin },
          douyin: { loggedIn: true, cookieCount: 3, authKeysPresent: ['sessionid'], nickname: '并发测试号', expiresAt: null, hasSessionCookies: true },
        }),
        savedUserId: async () => '12345',
        loginInProgress: () => false,
        readRevision: () => 'rev-1',
        cookieHeader: async (platform) => (platform === 'douyin' ? loggedInCookie : ''),
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => signingMaterial,
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req): Promise<PluginNetResponse | null> => {
        if (req.url === DOUYIN_SIGNING_TIME_URL) {
          return { status: 200, ok: true, url: req.url, headers: { 'bd-ticket-guard-ts': String(nowSec) }, bodyText: '', dispatched: true }
        }
        if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
          return { status: 200, ok: true, url: req.url, headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345', nickname: '并发测试号' } }), dispatched: true }
        }
        if (req.url === 'https://live.douyin.com/100') {
          if (pageGate) {
            pageEntered.resolve()
            await pageGate.promise
          }
          return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makeDouyinSsrPageHtml(nowSec), dispatched: true }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/room/chat/')) {
          chatDispatches++
          seenChatCookies.push(req.headers?.Cookie ?? '')
          if (chatGate) {
            chatEntered.resolve()
            await chatGate.promise
          }
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: { msg_id_str: `900000000000000090${chatDispatches}`, content: '并发纯核弹幕', room_id_str: IDS.roomId },
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/web/feed/follow/')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: {
                data: [
                  {
                    web_rid: '100',
                    room: {
                      status: 2,
                      title: '并发关注直播',
                      room_view_stats: { display_value: 777 },
                      owner: { nickname: '集成测试主播' },
                    },
                  },
                ],
              },
            }),
            dispatched: true,
          }
        }
        return null
      },
    })

    const socketBridge = new PluginSocketBridge({ authBridge })
    const toolsBridge = new PluginToolsBridge({ authBridge })
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, networkBridge, toolsBridge })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      networkBridge,
      socketBridge,
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    const followingService = new FollowingService({ platformHost, builtinPlatformsEnabled: false })

    try {
      await manager.start()
      await manager.loadDevDirectory(builtDouyinDir)

      // (a) Refresh following during send prepare phase (holding room page fetch).
      const sendPrepare = platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
        room: 'douyin:100',
        text: '并发纯核弹幕',
        expectedUid: '12345',
      })
      await pageEntered.promise
      const fol1 = await followingService.read({ platform: 'douyin', refresh: true }, 1)
      expect(fol1.channels).toHaveLength(1)
      pageGate.resolve()
      pageGate = null

      expect(await sendPrepare).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', messageId: '9000000000000000901' },
      })
      expect(chatDispatches).toBe(1)
      expect(seenChatCookies[0]).toContain('bd-web-sign-page-guard=')

      // Reset plugin worker instance cleanly so sender cooldown starts fresh without sleeping 5s.
      await manager.setEnabled('fy1.platform-douyin', false)
      await manager.setEnabled('fy1.platform-douyin', true)

      // (b) Refresh following while send is awaiting /webcast/room/chat/ receipt.
      chatGate = makeDeferred<void>()
      chatEntered = makeDeferred<void>()
      const sendReceipt = platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
        room: 'douyin:100',
        text: '并发纯核弹幕',
        expectedUid: '12345',
      })
      await chatEntered.promise
      const fol2 = await followingService.read({ platform: 'douyin', refresh: true }, 1)
      expect(fol2.channels).toHaveLength(1)
      chatGate.resolve()
      chatGate = null

      expect(await sendReceipt).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', messageId: '9000000000000000902' },
      })
      expect(chatDispatches).toBe(2)
      expect(seenChatCookies[1]).toContain('bd-web-sign-page-guard=')
    } finally {
      followingService.dispose()
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 30_000)

  it('closes TOCTOU window via authCheckOnly when auth revision flips or login becomes busy after last getStatus and before chat dispatch', async () => {
    const userDataDir = makeTempDir('fy1-douyin-toctou-')
    const nowSec = Math.floor(Date.now() / 1000)
    const loggedInCookie = 'sessionid=int-toctou-1; msToken=int-ms-token=; UIFID=int-uifid'
    const signingMaterial = makeTestSigningMaterial(loggedInCookie, '12345')
    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }

    let authRevision = 'rev-1'
    let loginBusy = false
    let armedMode: 'none' | 'flip-revision' | 'set-busy' = 'none'
    let statusCallsAfterSendCookie = 0
    let armedForSend = false
    let toctouTriggeredCount = 0
    let chatDispatches = 0
    const seenChatCookies: string[] = []

    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => {
          if (armedForSend && armedMode !== 'none') {
            statusCallsAfterSendCookie++
            // Inside send(), after cookieHeader(SEND_URL), there are 3 auth.getStatus() checks:
            // (1) post-cookie checkContext, (2) pre-request checkContext, (3) beforeDispatch checkContext.
            // Because PluginAuthBridge.getStatus snapshots revision & busy BEFORE awaiting localLoginStatus(),
            // flipping revision/busy on the 3rd call lets beforeDispatch pass with old state, opening the exact
            // TOCTOU window right before worker invokes net.request('/webcast/room/chat/')!
            if (statusCallsAfterSendCookie === 3) {
              toctouTriggeredCount++
              if (armedMode === 'flip-revision') {
                authRevision = 'rev-2'
              } else if (armedMode === 'set-busy') {
                loginBusy = true
              }
              armedForSend = false
            }
          }
          return {
            youtube: { ...emptyLogin },
            twitch: { ...emptyLogin },
            douyu: { ...emptyLogin },
            bilibili: { ...emptyLogin },
            huya: { ...emptyLogin },
            douyin: { loggedIn: true, cookieCount: 3, authKeysPresent: ['sessionid'], nickname: 'TOCTOU测试号', expiresAt: null, hasSessionCookies: true },
          }
        },
        savedUserId: async () => '12345',
        loginInProgress: (platform) => (platform === 'douyin' ? loginBusy : false),
        readRevision: (platform) => (platform === 'douyin' ? authRevision : '0'),
        cookieHeader: async (platform, url) => {
          if (platform !== 'douyin') return ''
          if (url === 'https://live.douyin.com/webcast/room/chat/' && armedMode !== 'none') {
            armedForSend = true
            statusCallsAfterSendCookie = 0
          }
          return loggedInCookie
        },
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => signingMaterial,
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req): Promise<PluginNetResponse | null> => {
        if (req.url === DOUYIN_SIGNING_TIME_URL) {
          return { status: 200, ok: true, url: req.url, headers: { 'bd-ticket-guard-ts': String(nowSec) }, bodyText: '', dispatched: true }
        }
        if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
          return { status: 200, ok: true, url: req.url, headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345', nickname: 'TOCTOU测试号' } }), dispatched: true }
        }
        if (req.url === 'https://live.douyin.com/100') {
          return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makeDouyinSsrPageHtml(nowSec), dispatched: true }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/room/chat/')) {
          chatDispatches++
          seenChatCookies.push(req.headers?.Cookie ?? '')
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: { msg_id_str: '9000000000000000950', content: '有效发送验证', room_id_str: IDS.roomId },
            }),
            dispatched: true,
          }
        }
        return null
      },
    })

    const socketBridge = new PluginSocketBridge({ authBridge })
    const toolsBridge = new PluginToolsBridge({ authBridge })
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, networkBridge, toolsBridge })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      networkBridge,
      socketBridge,
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(builtDouyinDir)

      // Case 1: Auth revision flips strictly between beforeDispatch's getStatus and chat net.request (NO auth:changed event emitted!).
      armedMode = 'flip-revision'
      const revFlipOutcome = await platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
        room: 'douyin:100',
        text: '修订号竞态拦截',
        expectedUid: '12345',
      })
      expect(toctouTriggeredCount).toBe(1)
      expect(chatDispatches).toBe(0)
      expect(revFlipOutcome).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'failed', nextAllowedAt: null },
      })
      if (revFlipOutcome.handled && revFlipOutcome.ok) {
        const msg = (revFlipOutcome.value as { message: string }).message
        expect(msg).toContain('账号状态已变化')
        expect(msg).toContain('未发送弹幕')
        expect(msg).not.toContain('不要重复发送')
      }

      // Case 2: Login turns busy strictly between beforeDispatch's getStatus and chat net.request (NO auth:changed event emitted!).
      armedMode = 'set-busy'
      const busyOutcome = await platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
        room: 'douyin:100',
        text: '登录忙碌竞态拦截',
        expectedUid: '12345',
      })
      expect(toctouTriggeredCount).toBe(2)
      expect(chatDispatches).toBe(0)
      expect(busyOutcome).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'failed', nextAllowedAt: null },
      })
      if (busyOutcome.handled && busyOutcome.ok) {
        const msg = (busyOutcome.value as { message: string }).message
        expect(msg).toContain('账号状态已变化')
        expect(msg).toContain('未发送弹幕')
        expect(msg).not.toContain('不要重复发送')
      }

      // Case 3: Once login is idle again and stable, immediate send succeeds (proving prior pre-dispatch rejections did NOT lock cooldown!)
      // AND signed `bd-web-sign-page-guard=` cookie header is preserved intact through authCheckOnly!
      loginBusy = false
      armedMode = 'none'
      const validOutcome = await platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
        room: 'douyin:100',
        text: '有效发送验证',
        expectedUid: '12345',
      })
      expect(validOutcome).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', messageId: '9000000000000000950' },
      })
      expect(chatDispatches).toBe(1)
      expect(seenChatCookies[0]).toContain('bd-web-sign-page-guard=')
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 30_000)
})
