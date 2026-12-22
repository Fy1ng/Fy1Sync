import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { brotliCompressSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../../../server/config'
import { createDesktopService } from '../../../../server/api'
import { FeatureApi } from '../../../../server/featureApi'
import { DanmakuRelay } from '../../../../server/danmaku/relay'
import type { ChatMessage, NetworkWebSocketLike, RoomSignal } from '../../../../server/danmaku/types'
import { FollowingService } from '../../../../server/following/service'
import { resolveStream, type ResolverDeps, type ResolvedStream } from '../../../../server/platforms'
import { createRoomMetadataCollector } from '../../../../server/platforms/roomMetadata'
import { SearchImageStore } from '../../../../server/search/imageStore'
import { LiveSearchService } from '../../../../server/search/service'
import { Acquisition } from '../../../../electron/acquisition'
import { registerPlatformRoomFeatures } from '../../../../electron/platformRoomFeatures'
import { SavedRoomsStore } from '../../../../electron/savedRooms'
import { SavedRoomsMonitor } from '../../../../electron/savedRoomsMonitor'
import { PluginAuthBridge } from '../../../../electron/plugins/authBridge'
import { PluginNetworkBridge } from '../../../../electron/plugins/networkBridge'
import { PlatformHostRouter } from '../../../../electron/plugins/platformHost'
import { PluginManager, type PluginWorkerProcessLike } from '../../../../electron/plugins/pluginManager'
import { PluginSocketBridge } from '../../../../electron/plugins/socketBridge'
import { bilibiliPacket, decodeBilibiliPackets, type BilibiliRoomInsightsSnapshot } from './danmakuClient'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const PLUGIN_SRC_DIR = path.join(REPO_ROOT, 'plugins', 'platform-bilibili')

const tempDirs: string[] = []
let builtWorkerDir = ''
let builtWorkerPath = ''
let childLauncherPath = ''
let builtArchivePath = ''
let builtPluginOutDir = ''

function makeTempDir(prefix = 'fy1-bili-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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
        child.on('exit', code => (listener as (c: number) => void)(code ?? 1))
      }
    },
    once(_event: 'exit', listener: (code: number) => void): void {
      child.once('exit', code => listener(code ?? 1))
    },
  }
}

function createFakeWebSocket(): NetworkWebSocketLike & {
  readonly sent: Array<string | Uint8Array>
  closedCount: number
  openNow(): void
  receive(data: string | Uint8Array): void
} {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const emit = (type: string, event: unknown) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
  }
  const sent: Array<string | Uint8Array> = []
  let closedCount = 0
  return {
    binaryType: 'arraybuffer',
    sent,
    get closedCount() {
      return closedCount
    },
    addEventListener(type, listener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    send(data) {
      if (typeof data === 'string') sent.push(data)
      else if (data instanceof Uint8Array) sent.push(new Uint8Array(data))
      else if (ArrayBuffer.isView(data)) sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      else sent.push(new Uint8Array(data))
    },
    close(code = 1000, reason = '') {
      closedCount += 1
      queueMicrotask(() => emit('close', { code, reason, wasClean: true }))
    },
    openNow() {
      emit('open', {})
    },
    receive(data) {
      emit('message', { data })
    },
  }
}

function wrapBrotli(inner: Uint8Array): Uint8Array {
  const compressed = brotliCompressSync(inner)
  const packet = Buffer.alloc(16 + compressed.length)
  packet.writeUInt32BE(packet.length, 0)
  packet.writeUInt16BE(16, 4)
  packet.writeUInt16BE(3, 6)
  packet.writeUInt32BE(5, 8)
  packet.writeUInt32BE(1, 12)
  compressed.copy(packet, 16)
  return new Uint8Array(packet)
}

function makeStubResolverDeps(): ResolverDeps {
  return {
    fetchJson: async () => {
      throw new Error('built-in fetchJson must NEVER run in pure-core mode')
    },
    fetchText: async () => {
      throw new Error('built-in fetchText must NEVER run in pure-core mode')
    },
    proxify: (url: string) => url,
  }
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 6_000,
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

beforeAll(async () => {
  builtWorkerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-bili-worker-'))
  builtPluginOutDir = path.join(builtWorkerDir, 'plugin-out')
  builtArchivePath = path.join(builtWorkerDir, 'platform-bilibili.fy')

  // 1. Build real plugin bundle + `.fy` archive with AST boundary guard enforcement.
  const builderModule = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs')).href
  )) as {
    buildPlugin: (options: {
      repoRoot: string
      pluginSrcDir: string
      dirName: string
      outDir: string
      archivePath: string
    }) => Promise<unknown>
  }
  await builderModule.buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: PLUGIN_SRC_DIR,
    dirName: 'platform-bilibili',
    outDir: builtPluginOutDir,
    archivePath: builtArchivePath,
  })

  // 2. Compile real `electron/plugins/pluginWorker.ts`.
  await viteBuild({
    configFile: false,
    logLevel: 'silent',
    root: REPO_ROOT,
    ssr: { noExternal: true },
    build: {
      ssr: path.join(REPO_ROOT, 'electron', 'plugins', 'pluginWorker.ts'),
      outDir: builtWorkerDir,
      emptyOutDir: false,
      minify: false,
      sourcemap: false,
      target: 'node24',
      rollupOptions: {
        external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'plugin-worker.cjs', codeSplitting: false },
      },
    },
  })
  builtWorkerPath = path.join(builtWorkerDir, 'plugin-worker.cjs')
  childLauncherPath = path.join(builtWorkerDir, 'launcher.cjs')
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
}, 45_000)

afterAll(() => {
  if (builtWorkerDir) fs.rmSync(builtWorkerDir, { recursive: true, force: true })
})

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('fy1.platform-bilibili Real-Worker Pure-Core End-to-End Integration', () => {
  it('runs ALL 7 Bilibili capabilities through the built .fy worker with builtinCalls === 0 and degrades cleanly when uninstalled/disabled', async () => {
    const userDataDir = makeTempDir('fy1-bili-ud-')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    const socketsOpened: Array<{ url: string; ws: ReturnType<typeof createFakeWebSocket> }> = []
    let authRev = '1'
    let navCalls = 0
    let sendReplyNotice = ''
    let searchRateLimitCode: number | null = null

    let emitHostEventImpl: ((topic: string, data: unknown) => void) | undefined
    const authBridge = new PluginAuthBridge({
      emitHostEvent: (topic, data) => emitHostEventImpl?.(topic, data),
      logins: {
        localLoginStatus: async () => ({
          youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          bilibili: {
            loggedIn: true,
            cookieCount: 3,
            authKeysPresent: ['SESSDATA', 'DedeUserID', 'bili_jct'],
            expiresAt: null,
            hasSessionCookies: true,
            nickname: '纯核心测试号',
          },
        }),
        loginInProgress: () => false,
        readRevision: () => authRev,
        cookieHeader: async () => 'SESSDATA=valid_sess; DedeUserID=10086; bili_jct=valid_csrf_token',
        savedUserId: async () => '10086',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => ({
          hasCheckAuth: false,
          hasSendAuth: false,
          scopeTrusted: false,
          credentialRevision: 0,
          expiresAtMs: null,
          cookieUid: null,
          sendHeader: '',
          missingFields: [],
        }),
        douyinSigningMaterial: async () => null,
        withYoutubeReadOnlyCookies: async <T>(cb: (cookies: unknown[]) => Promise<T> | T) => cb([]),
      } as unknown as NonNullable<ConstructorParameters<typeof PluginAuthBridge>[0]>['logins'],
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async req => {
        const json = (body: unknown, status = 200) => ({
          status,
          ok: status >= 200 && status < 300,
          url: req.url,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify(body),
          dispatched: true,
        })

        if (req.url.includes('/xlive/web-room/v2/index/getRoomPlayInfo')) {
          return json({
            code: 0,
            data: {
              room_id: 7777,
              short_id: 77,
              uid: 50001,
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [
                    { qn: 400, desc: '蓝光' },
                    { qn: 10000, desc: '原画' },
                  ],
                  stream: [
                    {
                      protocol_name: 'http_hls',
                      format: [
                        {
                          format_name: 'fmp4',
                          codec: [
                            {
                              codec_name: 'avc',
                              current_qn: 10000,
                              accept_qn: [400, 10000],
                              base_url: '/live-bvc/7777.m3u8',
                              url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: 'expires=999' }],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          })
        }
        if (req.url.includes('/live_user/v1/Master/info')) {
          return json({ code: 0, data: { info: { uname: '纯核心B站主播' } } })
        }
        if (req.url.includes('/room/v1/Room/room_init')) {
          return json({
            code: 0,
            data: { room_id: 7777, short_id: 77, live_status: 1, live_time: Math.floor(Date.now() / 1000) - 600, uid: 50001 },
          })
        }
        if (req.url.includes('/x/frontend/finger/spi')) {
          return json({ code: 0, data: { b_3: 'BUVID3-INT-TEST', b_4: 'BUVID4-INT' } })
        }
        if (req.url.includes('/x/web-interface/nav')) {
          navCalls++
          return json({
            code: 0,
            data: {
              isLogin: true,
              mid: 10086,
              uname: '纯核心测试号',
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          })
        }
        if (req.url.includes('/xlive/web-room/v1/index/getDanmuInfo')) {
          return json({
            code: 0,
            data: {
              token: 'int-danmu-token',
              host_list: [{ host: 'broadcastlv.chat.bilibili.com', wss_port: 443 }],
            },
          })
        }
        if (req.url.includes('/xlive/web-room/v1/index/getInfoByUser')) {
          return json({ code: 0, data: { property: { danmu: { length: 30, color: 0xffffff } } } })
        }
        if (req.url.includes('/xlive/web-room/v1/dM/GetDMConfigByGroup')) {
          return json({
            code: 0,
            data: {
              group: [
                {
                  name: '普',
                  sort: 1,
                  color: [
                    { color: '16777215', name: '白色', status: 1 },
                    { color: '5816798', name: '青蓝', status: 1 },
                  ],
                },
              ],
            },
          })
        }
        if (req.url.includes('/xlive/web-room/v1/dM/AjaxSetConfig')) {
          return json({ code: 0 })
        }
        if (req.url.includes('/msg/send')) {
          return json({
            code: 0,
            message: sendReplyNotice,
            msg: sendReplyNotice,
            data: { mode_info: { extra: JSON.stringify({ id_str: 'int_dm_1' }) } },
          })
        }
        if (req.url.includes('/x/web-interface/wbi/search/type')) {
          if (searchRateLimitCode !== null) {
            return json({ code: searchRateLimitCode, message: '风控频控测试' })
          }
          return json({
            code: 0,
            data: {
              result: {
                live_room: [
                  {
                    roomid: 7777,
                    short_id: 77,
                    live_status: 1,
                    uname: '纯核心B站主播',
                    title: '纯核心直播间',
                    cate_name: '英雄联盟',
                    user_cover: 'https://i0.hdslb.com/bfs/live/cover7777.jpg',
                    uface: 'https://i0.hdslb.com/bfs/face/avatar7777.jpg',
                    watched_show: { num: 9999, text_small: '9999' },
                  },
                ],
                live_user: [],
              },
            },
          })
        }
        if (req.url.includes('/xlive/web-room/v1/index/getInfoByRoom')) {
          return json({
            code: 0,
            data: {
              room_info: { room_id: 7777, live_status: 1, title: '元数据刷新标题', live_start_time: Math.floor(Date.now() / 1000) - 300 },
              anchor_info: { base_info: { uname: '纯核心B站主播', face: 'https://i0.hdslb.com/bfs/face/avatar7777.jpg' } },
            },
          })
        }
        if (req.url.includes('/xlive/web-ucenter/user/following')) {
          return json({
            code: 0,
            data: {
              totalPage: 1,
              list: [
                {
                  roomid: 7777,
                  uname: '纯核心B站主播',
                  title: '关注列表开播中',
                  live_status: 1,
                  face: 'https://i0.hdslb.com/bfs/face/avatar7777.jpg',
                  area_name_v2: '英雄联盟',
                  record_live_time: Math.floor(Date.now() / 1000) - 300,
                },
              ],
            },
          })
        }
        if (req.url.includes('/xlive/lottery-interface/v1/Anchor/Check')) {
          return json({
            code: 0,
            data: {
              id: 8001,
              room_id: 7777,
              award_name: '测试奖品',
              award_num: 1,
              join_type: 0,
              require_type: 0,
              danmu: '参与抽奖',
              lot_status: 0,
              current_time: Math.floor(Date.now() / 1000),
              time: 120,
              status: 1,
            },
          })
        }
        if (req.url.includes('/xlive/web-ucenter/v2/emoticon/GetEmoticons')) {
          return json({
            code: 0,
            data: {
              data: [
                {
                  pkg_name: '默认表情',
                  pkg_type: 1,
                  emoticons: [
                    { emoticon_id: 1, emoji: '[赞]', url: 'https://i0.hdslb.com/bfs/emote/zan.png', emoticon_unique: 'official_1', perm: 1 },
                  ],
                },
              ],
            },
          })
        }
        return null
      },
    })

    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: input => {
        const ws = createFakeWebSocket()
        socketsOpened.push({ url: input.url, ws })
        setTimeout(() => ws.openNow(), 5)
        return ws
      },
    })

    const platformHost = new PlatformHostRouter({
      builtinPlatformsEnabled: false,
      networkBridge,
    })

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      networkBridge,
      socketBridge,
      authBridge,
      builtinPlatformsEnabled: false,
      forkWorker: entry => forkRealPluginWorker(entry),
    })
    emitHostEventImpl = (topic, data) => manager.emitHostEvent(topic, data)

    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
    const makeAcquisition = () => {
      const capturedBufferInputs: Array<{ url: string }> = []
      const bufListeners = new Set<(state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void>()
      const stubBuffer = {
        subscribe: (listener: (state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void) => {
          bufListeners.add(listener)
          return () => {
            bufListeners.delete(listener)
          }
        },
        start: vi.fn(async (role: string, prepare: () => Promise<{ url: string }>) => {
          for (const l of bufListeners) l({ role, state: 'starting', seconds: 0 })
          capturedBufferInputs.push(await prepare())
          for (const l of bufListeners) l({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
          return { url: `app://app/buffer/session/${role}/1/index.m3u8` }
        }),
        stop: vi.fn(async () => {}),
      }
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
        runYtDlp: vi.fn(async () => {
          throw new Error('built-in yt-dlp must not run')
        }),
        fetchImpl: vi.fn(async () => new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg1.ts\n', { status: 200 })),
        proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
        dns: async () => ['93.184.216.34'],
        platformHost,
        builtinPlatformsEnabled: false,
      })
      return { acquisition, capturedBufferInputs }
    }

    try {
      await manager.start()

      // A. BEFORE installing fy1.platform-bilibili -> pure-core MUST return plugin-required with 0 builtin calls!
      const preAcq = makeAcquisition()
      try {
        const preRes = await preAcq.acquisition.resolve('https://live.bilibili.com/7777', undefined, 'official')
        expect(preRes.ok).toBe(false)
        if (!preRes.ok) {
          expect(preRes.failure.code).toBe('plugin-required')
          expect(preRes.failure.requiredPlatform).toBe('bilibili')
        }
        expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      } finally {
        preAcq.acquisition.dispose()
      }

      // B. Install real built `platform-bilibili.fy` archive!
      const installed = await manager.installPackageFromFile(builtArchivePath)
      expect(installed).toMatchObject({
        id: 'fy1.platform-bilibili',
        name: '哔哩哔哩平台插件',
        enabled: true,
        status: 'enabled',
      })
      expect(platformHost.isPluginOwned('bilibili')).toBe(true)

      // 1. Stream resolution via Acquisition & resolveStream
      const acq = makeAcquisition()
      try {
        const acqRes = await acq.acquisition.resolve('https://live.bilibili.com/7777', undefined, 'official')
        expect(acqRes.ok).toBe(true)
        if (acqRes.ok) {
          expect(acqRes.stream.platform).toBe('bilibili')
          expect(acqRes.stream.streamerName).toBe('纯核心B站主播')
          expect(acqRes.stream.danmakuRoom).toBe('bilibili:7777')
          expect(acqRes.stream.sourceRoom).toBe('7777')
          expect(acq.capturedBufferInputs[0]?.url).toBe('https://d1--cn-gotcha01.bilivideo.com/live-bvc/7777.m3u8?expires=999')
        }
      } finally {
        acq.acquisition.dispose()
      }

      // 2. Canonical room resolution + DanmakuRelay (Brotli frame + SC + signal + querySession room-insights)
      const roomRes = await platformHost.resolveRoom('bilibili', '77')
      expect(roomRes).toEqual({
        handled: true,
        ok: true,
        resolution: { roomId: '7777', canonicalRoom: 'bilibili:7777', displayRoom: '77', url: 'https://live.bilibili.com/7777' },
      })

      const relay = new DanmakuRelay({ platformHost })
      const relayEvents: Array<{ event: string; data: unknown }> = []
      const unsub = relay.subscribe('bilibili:7777', {
        write: (event, data) => {
          relayEvents.push({ event, data })
        },
        close: () => {},
      })!
      try {
        await waitFor(() => socketsOpened.length === 1 && socketsOpened[0]!.ws.sent.length >= 1)
        const ws = socketsOpened[0]!.ws
        let authOp = 0
        decodeBilibiliPackets(ws.sent[0] as Uint8Array, op => {
          authOp = op
        })
        expect(authOp).toBe(7)

        // Reply auth OK -> connected
        ws.receive(bilibiliPacket(8, JSON.stringify({ code: 0 })))
        await waitFor(() => relayEvents.some(e => e.event === 'state' && (e.data as { state?: string }).state === 'connected'))

        // Send brotli-compressed DANMU_MSG + WATCHED_CHANGE
        const f1 = bilibiliPacket(
          5,
          JSON.stringify({
            cmd: 'DANMU_MSG',
            info: [
              [0, 1, 25, 0xffffff, Date.now(), 0, 0, '', 0, 0, 0, '', 0, {}, '{}', { extra: '{"id_str":"w1"}' }],
              '纯核心弹幕到达',
              [10086, '弹幕观众', 0],
            ],
          }),
        )
        const f2 = bilibiliPacket(5, JSON.stringify({ cmd: 'WATCHED_CHANGE', data: { num: 3210 } }))
        ws.receive(wrapBrotli(new Uint8Array(Buffer.concat([f1, f2]))))

        await waitFor(() => relayEvents.some(e => e.event === 'danmaku'))
        await waitFor(() => relayEvents.some(e => e.event === 'room-signal'))
        const dm = relayEvents.find(e => e.event === 'danmaku')!.data as ChatMessage
        expect(dm).toMatchObject({ platform: 'bilibili', room: 'bilibili:7777', text: '纯核心弹幕到达', username: '弹幕观众' })
        const sig = relayEvents.find(e => e.event === 'room-signal')!.data as RoomSignal
        expect(sig).toMatchObject({ platform: 'bilibili', kind: 'watched', count: 3210 })

        const insights = (await relay.queryRoomClient('bilibili:7777', 'room-insights')) as BilibiliRoomInsightsSnapshot
        expect(insights).toMatchObject({ room: 'bilibili:7777', messages: 1, users: 1 })
        expect(insights.metrics.watched?.count).toBe(3210)
      } finally {
        unsub()
        relay.closeAll()
      }

      // 3. Danmaku send + colors via createDesktopService (pure-core)
      const desktop = createDesktopService({
        dataDir: userDataDir,
        proxy: resolveConfig({}).proxy,
        registerMedia: () => '',
        platformHost,
        builtinPlatformsEnabled: false,
      })
      try {
        const sendState = await desktop.invoke('getPlatformSendState', { room: 'bilibili:7777' })
        expect(sendState).toMatchObject({ ok: true, value: { platform: 'bilibili', loggedIn: true, canSend: true, uid: '10086', maxLength: 30 } })

        const colors = await desktop.invoke('getBilibiliDanmakuColors', { room: 'bilibili:7777' })
        expect(colors).toMatchObject({ ok: true, value: { platform: 'bilibili', verified: true } })

        const setColor = await desktop.invoke(
          'setBilibiliDanmakuColor',
          { room: 'bilibili:7777', expectedUid: '10086', color: 0x58c0de },
          { isCurrent: () => true },
        )
        expect(setColor).toMatchObject({ ok: true, value: { status: 'succeeded', color: 0x58c0de } })

        const sent = await desktop.invoke(
          'sendPlatformMessage',
          { room: 'bilibili:7777', text: '纯核心发弹幕', expectedUid: '10086' },
          { isCurrent: () => true },
        )
        expect(sent).toMatchObject({ ok: true, value: { status: 'accepted', messageId: 'int_dm_1' } })

        // Broadcast auth:changed via PluginAuthBridge -> invalidates worker caches + cooldowns!
        const navBefore = navCalls
        authRev = '2'
        authBridge.notifyAuthChanged('bilibili')
        await new Promise(r => setTimeout(r, 80))

        // After auth:changed invalidation, cooldown cleared & silent filter 'f' is classified!
        sendReplyNotice = 'f'
        const filtered = await desktop.invoke(
          'sendPlatformMessage',
          { room: 'bilibili:7777', text: '测试敏感词', expectedUid: '10086' },
          { isCurrent: () => true },
        )
        expect(filtered).toMatchObject({
          ok: true,
          value: { status: 'failed', diagnostic: { reason: 'silent-filtered', filterType: 'global-keyword' } },
        })
        expect(navCalls).toBeGreaterThan(navBefore)
      } finally {
        desktop.dispose()
      }

      // 4. LiveSearchService
      const imageStore = new SearchImageStore({
        fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
        resolve: async () => ['93.184.216.34'],
      })
      const searchService = new LiveSearchService({
        images: imageStore,
        platformHost,
        builtinPlatformsEnabled: false,
      })
      const searchRes = await searchService.search({ query: '英雄联盟', platforms: ['bilibili'] })
      expect(searchRes.items).toHaveLength(1)
      expect(searchRes.items[0]).toMatchObject({ platform: 'bilibili', roomId: '7777', nickname: '纯核心B站主播' })
      expect(searchRes.items[0]!.coverUrl).toMatch(/^\/search-image\/[a-f0-9]+$/)

      // 4b. Typed search error code preservation across real worker IPC (-412 / -352 -> 'rate-limited', NOT 'unavailable')
      searchRateLimitCode = -412
      try {
        const limitedRes = await searchService.search({ query: '频控测试412', platforms: ['bilibili'], refresh: true })
        expect(limitedRes.items).toHaveLength(0)
        expect(limitedRes.platforms[0]).toMatchObject({
          platform: 'bilibili',
          ok: false,
          errorCode: 'rate-limited',
        })
        searchRateLimitCode = -352
        const limitedRes352 = await searchService.search({ query: '频控测试352', platforms: ['bilibili'], refresh: true })
        expect(limitedRes352.platforms[0]).toMatchObject({
          platform: 'bilibili',
          ok: false,
          errorCode: 'rate-limited',
        })
      } finally {
        searchRateLimitCode = null
      }

      // 5. SavedRoomsMonitor + createRoomMetadataCollector
      const savedDir = makeTempDir('fy1-bili-saved-')
      const savedStore = new SavedRoomsStore(savedDir, { isPluginPlatform: p => platformHost.hasPlatform(p) })
      const saved = savedStore.save({ role: 'official', input: 'https://live.bilibili.com/7777', platform: 'bilibili', label: '收藏B站' })
      const collector = createRoomMetadataCollector({
        proxy: resolveConfig({}).proxy,
        userDataDir: savedDir,
        resolveRoom: async () => {
          throw new Error('built-in resolveRoom must not run')
        },
        platformHost,
        builtinPlatformsEnabled: false,
        fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
        resolve: async () => ['93.184.216.34'],
      })
      const monitor = new SavedRoomsMonitor({ store: savedStore, collect: collector, changed: () => {} })
      try {
        const refreshed = await monitor.refresh({ id: saved.id }, false)
        expect(refreshed[0]?.metadata).toMatchObject({
          roomId: '7777',
          nickname: '纯核心B站主播',
          title: '元数据刷新标题',
          status: 'live',
          startTimeSource: 'platform',
        })
      } finally {
        monitor.dispose()
      }

      // 6. FollowingService
      const followingService = new FollowingService({
        images: imageStore,
        platformHost,
        builtinPlatformsEnabled: false,
      })
      const sources = await followingService.listSources()
      expect(sources.some(s => s.platform === 'bilibili' && s.loggedIn)).toBe(true)
      const followed = await followingService.read({ platform: 'bilibili' }, 1)
      expect(followed.channels).toHaveLength(1)
      expect(followed.channels[0]).toMatchObject({ roomId: '7777', nickname: '纯核心B站主播', status: 'live' })

      // 7. Room features via real registerPlatformRoomFeatures + BilibiliLotteryService lifecycle (0 builtin calls!)
      const featureApi = new FeatureApi()
      const roomFeatureRelay = new DanmakuRelay({ platformHost })
      const openedExternalUrls: string[] = []
      let activeCommentaryRoom = '7777'
      const makeBiliSource = (room: string): ResolvedStream => ({
        platform: 'bilibili',
        channel: room,
        sourceRoom: room,
        danmakuRoom: `bilibili:${room}`,
        url: 'https://d1--cn-gotcha01.bilivideo.com/live-bvc/7777.m3u8',
        kind: 'hls',
        label: '原画',
        requiresProxy: false,
        qualities: [],
      })
      const roomFeatures = registerPlatformRoomFeatures({
        api: featureApi,
        relay: roomFeatureRelay,
        proxy: resolveConfig({}).proxy,
        source: role => (role === 'commentary' ? makeBiliSource(activeCommentaryRoom) : null),
        openExternal: async url => {
          openedExternalUrls.push(url)
        },
        network: () => ({ route: async () => ({ kind: 'direct' as const }) }),
        bilibiliCookieHeader: async () => {
          throw new Error('built-in bilibiliCookieHeader must not run when plugin owns bilibili')
        },
        bilibiliAccount: async () => {
          throw new Error('built-in bilibiliAccount must not run when plugin owns bilibili')
        },
        enabled: true,
        platformHost,
      })
      try {
        const senderCtx = { senderId: 42 }
        // 7a. Initial lottery read registers watch in BilibiliLotteryService with reminders=false.
        const firstSnap = await featureApi.invoke(
          'readBilibiliLottery',
          { slot: 'commentary', watchId: 'w1', input: '7777', reminders: false },
          senderCtx,
        )
        expect(firstSnap).toMatchObject({ ok: true, value: { room: '7777', phase: 'ongoing', activity: { id: '8001' }, reminder: false } })

        // 7b. Toggle reminders ON on registered watch -> next poll fires reminder strictly ONCE.
        const toggled = await featureApi.invoke(
          'setBilibiliLotteryReminders',
          { slot: 'commentary', watchId: 'w1', enabled: true },
          senderCtx,
        )
        expect(toggled).toEqual({ ok: true, value: { enabled: true } })
        const remindedOnce = await featureApi.invoke(
          'readBilibiliLottery',
          { slot: 'commentary', watchId: 'w1', input: '7777', reminders: false },
          senderCtx,
        )
        expect(remindedOnce).toMatchObject({ ok: true, value: { room: '7777', phase: 'ongoing', reminder: true } })

        // 7c. Repeat poll on same watch & fresh watch after stop BOTH suppress duplicate reminder!
        const repeatSameWatch = await featureApi.invoke(
          'readBilibiliLottery',
          { slot: 'commentary', watchId: 'w1', input: '7777', reminders: false },
          senderCtx,
        )
        expect(repeatSameWatch).toMatchObject({ ok: true, value: { room: '7777', reminder: false } })
        await featureApi.invoke('stopBilibiliLottery', { slot: 'commentary', watchId: 'w1' }, senderCtx)
        const repeatNewWatch = await featureApi.invoke(
          'readBilibiliLottery',
          { slot: 'commentary', watchId: 'w2', input: '7777', reminders: true },
          senderCtx,
        )
        expect(repeatNewWatch).toMatchObject({ ok: true, value: { room: '7777', phase: 'ongoing', reminder: false } })

        // 7d. Open official room validates watch + activityId and invokes openExternal.
        const opened = await featureApi.invoke(
          'openBilibiliLotteryRoom',
          { slot: 'commentary', watchId: 'w2', room: '7777', activityId: '8001' },
          senderCtx,
        )
        expect(opened).toEqual({ ok: true, value: { opened: true } })
        expect(openedExternalUrls).toEqual(['https://live.bilibili.com/7777'])

        // 7e. Room switch invalidates watch and rejects stale open/read with room-changed/cancelled.
        activeCommentaryRoom = '8888'
        roomFeatures.sourceChanged('commentary')
        expect(
          await featureApi.invoke(
            'openBilibiliLotteryRoom',
            { slot: 'commentary', watchId: 'w2', room: '7777', activityId: '8001' },
            senderCtx,
          ),
        ).toMatchObject({ ok: false, code: 'room-changed' })
        expect(
          await featureApi.invoke(
            'readBilibiliLottery',
            { slot: 'commentary', watchId: 'w2', input: '7777', reminders: false },
            senderCtx,
          ),
        ).toMatchObject({ ok: false, code: 'room-changed' })
        expect(
          await featureApi.invoke(
            'readBilibiliLottery',
            { slot: 'commentary', watchId: 'w2', input: '8888', reminders: false },
            senderCtx,
          ),
        ).toMatchObject({ ok: false, code: 'cancelled' })

        // 7f. Watch evidence and emote catalog delegate cleanly with 0 builtin calls.
        roomFeatures.select('bilibili:7777')
        const watch = await featureApi.invoke('getBilibiliWatchEvidence', { room: 'bilibili:7777' }, senderCtx)
        expect(watch).toMatchObject({ ok: true, value: { platform: 'bilibili', room: '7777', accountRef: 'bilibili:10086' } })
        const emotes = await featureApi.invoke('getBilibiliEmoteCatalog', { room: 'bilibili:7777' }, senderCtx)
        expect(emotes).toMatchObject({ ok: true, value: { platform: 'bilibili', room: '7777' } })
      } finally {
        roomFeatures.dispose()
        roomFeatureRelay.closeAll()
        featureApi.dispose()
      }

      // 8. Pure-core invocation stats proof: pluginCalls > 0 AND builtinCalls === 0 for EVERY capability!
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform.bilibili?.builtinCalls).toBe(0)
      for (const cap of ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following', 'room-features']) {
        expect(stats.byPlatform.bilibili?.byCapability[cap]?.pluginCalls).toBeGreaterThan(0)
        expect(stats.byPlatform.bilibili?.byCapability[cap]?.builtinCalls).toBe(0)
      }

      // C. AFTER disabling fy1.platform-bilibili -> degrades cleanly back to plugin-required with 0 builtin calls!
      await manager.setEnabled('fy1.platform-bilibili', false)
      expect(platformHost.isPluginOwned('bilibili')).toBe(false)
      const postDisable = await resolveStream(
        'https://live.bilibili.com/7777',
        makeStubResolverDeps(),
        undefined,
        { platformHost, builtinPlatformsEnabled: false },
      )
      expect(postDisable.ok).toBe(false)
      if (!postDisable.ok) {
        expect(postDisable.failure.code).toBe('plugin-required')
        expect(postDisable.failure.requiredPlatform).toBe('bilibili')
      }
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
    }
  }, 45_000)
})
