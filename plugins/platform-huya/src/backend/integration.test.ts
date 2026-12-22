import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../../../server/config'
import { DanmakuRelay } from '../../../../server/danmaku/relay'
import type { NetworkWebSocketLike } from '../../../../server/danmaku/types'
import { FollowingService } from '../../../../server/following/service'
import { createRoomMetadataCollector } from '../../../../server/platforms/roomMetadata'
import { SearchImageStore } from '../../../../server/search/imageStore'
import { LiveSearchService } from '../../../../server/search/service'
import { Acquisition } from '../../../../electron/acquisition'
import { SavedRoomsStore } from '../../../../electron/savedRooms'
import { SavedRoomsMonitor } from '../../../../electron/savedRoomsMonitor'
import { PluginAuthBridge } from '../../../../electron/plugins/authBridge'
import { PluginNetworkBridge } from '../../../../electron/plugins/networkBridge'
import { PlatformHostRouter } from '../../../../electron/plugins/platformHost'
import { PluginManager, type PluginWorkerProcessLike } from '../../../../electron/plugins/pluginManager'
import { PluginSocketBridge } from '../../../../electron/plugins/socketBridge'
import { PluginToolsBridge } from '../../../../electron/plugins/toolsBridge'
import type { PluginNetResponse } from '../../../../packages/plugin-sdk'
import type { HuyaSendCredentialSnapshot } from './danmakuSender'
import { HUYA_WS_CMD } from './danmakuSendProtocol'
import {
  HUYA_WUP_SUBSCRIBE_FUNC,
  HUYA_WUP_SUBSCRIBE_SERVANT,
  HuyaTarsReader,
  HuyaTarsWriter,
} from './wup'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..')
const PLUGIN_SRC_DIR = path.resolve(THIS_DIR, '..', '..')

const tempDirs: string[] = []
let builtSharedDir = ''
let builtWorkerPath = ''
let childLauncherPath = ''
let builtHuyaDir = ''

function makeTempDir(prefix = 'fy1-huya-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5_000,
  onTimeout?: () => Promise<string> | string,
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 15))
  }
  const extra = onTimeout ? ` (${await onTimeout()})` : ''
  throw new Error(`waitFor timed out after ${timeoutMs}ms${extra}`)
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

function createStubAcquisition(platformHost: PlatformHostRouter) {
  const capturedBufferInputs: Array<{ url: string; headers?: Record<string, string>; inputContainer?: string }> = []
  const bufListeners = new Set<(state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void>()
  const stubBuffer = {
    subscribe: (listener: (state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void) => {
      bufListeners.add(listener)
      return () => { bufListeners.delete(listener) }
    },
    start: vi.fn(async (role: string, prepare: () => Promise<{ url: string; headers?: Record<string, string>; inputContainer?: string }>) => {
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
    mediaInput: vi.fn(async (url, headers, _network, access) => {
      capturedMediaAccess.push(access)
      return { url, headers, proxyUrl: url }
    }),
    fetchImpl: vi.fn(async () => new Response('', { status: 200 })),
    proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
    dns: async () => ['93.184.216.34'],
    platformHost,
    builtinPlatformsEnabled: false,
  })
  return { acquisition, capturedBufferInputs, capturedMediaAccess }
}

// ---------------------------------------------------------------------------
// Binary Fixture Builders (Real Huya Tars/WUP + zlib Slice Protocol)
// ---------------------------------------------------------------------------

const VALID_FM = Buffer.from('DWq8BcJ3h6DJt6TY_$0_$1_$2_$3').toString('base64')
const PAGE_ANTI_CODE = `wsSecret=0123456789abcdef0123456789abcdef&wsTime=7fffffff&fm=${encodeURIComponent(VALID_FM)}&ctype=huya_live&fs=bgct&t=100`
const WUP_ANTI_CODE = `wsSecret=fedcba9876543210fedcba9876543210&wsTime=7fffffff&fm=${encodeURIComponent(VALID_FM)}&ctype=tars_mp&fs=bgct&t=103`
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

function frameWup(body: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, Buffer.from(body)]))
}

function buildTokenWupRsp(token: string): Uint8Array<ArrayBuffer> {
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10); rsp.string(0, token); rsp.head(0, 11)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8); payload.int(0, 1); payload.string(0, 'tRsp'); payload.bytes(1, rsp.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3); packet.int(4, 1); packet.string(5, 'liveui'); packet.string(6, 'getCdnTokenInfoEx'); packet.bytes(7, payload.finish())
  return frameWup(packet.finish())
}

function buildChatSignalWupRsp(presenterUid: bigint): Uint8Array<ArrayBuffer> {
  const wsTimeHex = Math.floor(Date.now() / 1000).toString(16)
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10)
  rsp.int64(0, presenterUid)
  rsp.string(1, `chat-${presenterUid}`)
  rsp.int(2, 2)
  rsp.string(3, `wsSecret=0123456789abcdef0123456789abcdef&wsTime=${wsTimeHex}`)
  rsp.int(4, 600)
  rsp.string(5, 'chat.cdn.huya.com/huyalive')
  rsp.string(6, '100')
  rsp.string(7, '200')
  rsp.head(0, 11)
  const status = new HuyaTarsWriter(); status.int(0, 0)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8); payload.int(0, 2); payload.string(0, ''); payload.bytes(1, status.finish()); payload.string(0, 'tRsp'); payload.bytes(1, rsp.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3); packet.int(2, 0); packet.int(3, 0); packet.int(4, 1); packet.string(5, 'mediaui'); packet.string(6, 'getP2PStreamInfo'); packet.bytes(7, payload.finish()); packet.int(8, 0)
  return frameWup(packet.finish())
}

function buildOnTvWupRsp(presenterUid: bigint): Uint8Array<ArrayBuffer> {
  const endSec = BigInt(Math.floor(Date.now() / 1000) + 180)
  const panel = new HuyaTarsWriter()
  panel.head(0, 10)
  panel.int(0, 1)
  panel.head(2, 10)
  panel.int64(0, 7777n)
  panel.head(1, 10)
  panel.string(0, 'LPL 上电视福利')
  panel.head(1, 10); panel.string(0, '限定手办'); panel.head(0, 11)
  panel.int64(3, presenterUid)
  panel.int(5, 0)
  panel.int(7, 2)
  panel.head(0, 11)
  panel.head(2, 10)
  panel.int64(0, 7777n)
  panel.int64(3, 180n)
  panel.int64(5, endSec)
  panel.head(0, 11)
  panel.head(0, 11)
  panel.head(0, 11)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8); payload.int(0, 1); payload.string(0, 'tRsp'); payload.bytes(1, panel.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3); packet.int(4, 1); packet.string(5, 'revenueui'); packet.string(6, 'getOnTVPanel'); packet.bytes(7, payload.finish())
  return frameWup(packet.finish())
}

function buildSubscribeWupRsp(requestId: number, startSec: number): Uint8Array<ArrayBuffer> {
  const ret = new HuyaTarsWriter(); ret.int(0, 0)
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10)
  rsp.string(0, 'ok')
  rsp.head(1, 9); rsp.int(0, 2)
  // Item 1: live
  rsp.head(0, 10)
  rsp.int64(0, 888001n); rsp.int64(1, 0n); rsp.string(2, '姿态Zz1tai'); rsp.string(3, 'zitai')
  rsp.string(4, 'https://huyaimg.msstatic.com/avatar/660000.jpg'); rsp.int(5, 660000); rsp.int(9, 1)
  rsp.string(11, '英雄联盟'); rsp.string(12, 'LPL季后赛'); rsp.int(14, 98765); rsp.int(15, startSec)
  rsp.head(0, 11)
  // Item 2: offline
  rsp.head(0, 10)
  rsp.int64(0, 888002n); rsp.int64(1, 0n); rsp.string(2, '休息主播'); rsp.string(3, '')
  rsp.string(4, 'https://huyaimg.msstatic.com/avatar/660001.jpg'); rsp.int(5, 660001); rsp.int(9, 0)
  rsp.string(11, '主机游戏'); rsp.string(12, '明天播'); rsp.int(14, 0); rsp.int(15, 0)
  rsp.head(0, 11)
  rsp.int(2, 2); rsp.int(3, 20); rsp.int(4, 0)
  rsp.head(0, 11)

  const payload = new HuyaTarsWriter()
  payload.head(0, 8); payload.int(0, 2); payload.string(0, ''); payload.bytes(1, ret.finish()); payload.string(0, 'tRsp'); payload.bytes(1, rsp.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3); packet.int(2, 0); packet.int(3, 0); packet.int(4, requestId)
  packet.string(5, HUYA_WUP_SUBSCRIBE_SERVANT); packet.string(6, HUYA_WUP_SUBSCRIBE_FUNC); packet.bytes(7, payload.finish())
  return frameWup(packet.finish())
}

function buildHuyaRoomPage(opts: { room: number; presenterUid: number; signable?: boolean; startSec?: number }): string {
  const startSec = opts.startSec ?? Math.floor(Date.now() / 1000) - 120
  const roomData = {
    state: 'ON',
    profileRoom: opts.room,
    uid: opts.presenterUid,
    topSid: 10010,
    subSid: 20020,
    nick: '姿态 &amp; Zz1tai',
    introduction: 'LPL 季后赛解说',
    liveStartTime: startSec,
  }
  const profileInfo = {
    uid: opts.presenterUid,
    nick: '姿态 &amp; Zz1tai',
    avatar180: 'https://huyaimg.msstatic.com/avatar/660000.jpg',
  }
  const streamObj = {
    data: [{
      gameLiveInfo: {
        profileRoom: opts.room,
        uid: opts.presenterUid,
        lChannelId: 10010,
        lSubChannelId: 20020,
        nick: '姿态 &amp; Zz1tai',
        introduction: 'LPL 季后赛解说',
      },
      gameStreamInfoList: [{
        sCdnType: 'TX',
        sStreamName: `12345-${opts.room}-0-0-0-0`,
        iWebPriorityRate: 100,
        sFlvUrl: 'http://tx.flv.huya.com/src',
        sFlvUrlSuffix: 'flv',
        sFlvAntiCode: opts.signable === false ? 'unsignable-no-fm' : PAGE_ANTI_CODE,
        lPresenterUid: opts.presenterUid,
      }],
    }],
    vMultiStreamInfo: [
      { sDisplayName: '原画', iBitRate: 0 },
      { sDisplayName: '蓝光8M', iBitRate: 8000 },
    ],
  }
  return `<!doctype html><html><head><script>
    var TT_ROOM_DATA = ${JSON.stringify(roomData)};
    var TT_PROFILE_INFO = ${JSON.stringify(profileInfo)};
    var hyPlayerConfig = { stream: ${JSON.stringify(streamObj)} };
  </script></head><body></body></html>`
}

function buildRegRsp(presenterUid: bigint): Uint8Array<ArrayBuffer> {
  const rsp = new HuyaTarsWriter()
  rsp.int(0, 0)
  rsp.head(1, 9); rsp.int(0, 2); rsp.string(0, `live:${presenterUid}`); rsp.string(0, `chat:${presenterUid}`)
  const outer = new HuyaTarsWriter()
  outer.int(0, 17); outer.bytes(1, rsp.finish())
  return new Uint8Array(outer.finish())
}

function buildChatPayload(opts: { uid: bigint; nick: string; content: string; rawMessageId?: string }): Uint8Array<ArrayBuffer> {
  const b = new HuyaTarsWriter()
  b.head(0, 10); b.int64(0, opts.uid); b.string(2, opts.nick); b.head(0, 11)
  b.string(3, opts.content)
  if (opts.rawMessageId) b.string(20, opts.rawMessageId)
  return new Uint8Array(b.finish())
}

function buildPushItem(uri: number, body: Uint8Array, pushId: bigint): Uint8Array<ArrayBuffer> {
  const msg = new HuyaTarsWriter()
  msg.int(1, uri); msg.bytes(2, body); msg.int64(5, pushId)
  return new Uint8Array(msg.finish())
}

function buildWsPush(uri: number, body: Uint8Array, pushId: bigint): Uint8Array<ArrayBuffer> {
  const outer = new HuyaTarsWriter()
  outer.int(0, 7); outer.bytes(1, buildPushItem(uri, body, pushId))
  return new Uint8Array(outer.finish())
}

function buildSliceChunk(sequence: number, pushItem: Uint8Array): Uint8Array {
  const compressed = deflateSync(pushItem)
  const blockHead = Buffer.alloc(15)
  blockHead[0] = 0xc8; blockHead[1] = 0; blockHead[2] = 3
  blockHead.writeUInt16LE(0, 3)
  blockHead.writeUInt16LE(1, 5)
  blockHead.writeUInt32LE(sequence, 7)
  blockHead.writeUInt16LE(48, 11)
  blockHead.writeUInt16LE(compressed.length, 13)
  const block = Buffer.concat([blockHead, compressed, Buffer.alloc(4)])
  const pktSize = 18 + block.length
  const pktHead = Buffer.alloc(18)
  pktHead.writeUInt16LE(pktSize, 8)
  pktHead.writeUInt32LE(pktSize - 10, 10)
  pktHead.writeUInt32LE(514_595, 14)
  return new Uint8Array(Buffer.concat([pktHead, block]))
}

function buildVerifyCookieRsp(validate: number): Uint8Array<ArrayBuffer> {
  const body = new HuyaTarsWriter(); body.int(0, validate)
  const outer = new HuyaTarsWriter(); outer.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP); outer.bytes(1, body.finish())
  return new Uint8Array(outer.finish())
}

function buildWsWupRsp(requestId: number, servant: string, func: string, tRsp: Uint8Array): Uint8Array<ArrayBuffer> {
  const ret = new HuyaTarsWriter(); ret.int(0, 0)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8); payload.int(0, 2); payload.string(0, ''); payload.bytes(1, ret.finish()); payload.string(0, 'tRsp'); payload.bytes(1, tRsp)
  const packet = new HuyaTarsWriter()
  packet.int(1, 3); packet.int(4, requestId); packet.string(5, servant); packet.string(6, func); packet.bytes(7, payload.finish())
  const outer = new HuyaTarsWriter()
  outer.int(0, HUYA_WS_CMD.WUP_RSP); outer.bytes(1, frameWup(packet.finish()))
  return new Uint8Array(outer.finish())
}

function inspectWsFrame(data: Uint8Array): { cmd: number; requestId?: number; func?: string } {
  const outer = new HuyaTarsReader(data)
  let cmd = -1
  let body: Uint8Array | undefined
  while (!outer.done) {
    const [tag, type] = outer.head()
    if (tag === 0) cmd = Number(outer.int(type))
    else if (tag === 1) body = outer.bytes(type)
    else outer.skip(type)
  }
  if (cmd !== HUYA_WS_CMD.WUP_REQ || !body || body.length < 4) return { cmd }
  const pkt = new HuyaTarsReader(body.subarray(4))
  let requestId: number | undefined
  let func: string | undefined
  while (!pkt.done) {
    const [tag, type] = pkt.head()
    if (tag === 4) requestId = Number(pkt.int(type))
    else if (tag === 6) func = pkt.string(type)
    else pkt.skip(type)
  }
  return { cmd, requestId, func }
}

class MockNetworkWebSocket implements NetworkWebSocketLike {
  binaryType = 'arraybuffer'
  closed = false
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(private readonly onSend: (bytes: Uint8Array, ws: MockNetworkWebSocket) => void) {
    setTimeout(() => this.emit('open', {}), 0)
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) { set = new Set(); this.listeners.set(type, set) }
    set.add(listener)
  }

  send(data: string | ArrayBufferView | ArrayBuffer): void {
    if (this.closed) return
    const bytes = typeof data === 'string'
      ? new TextEncoder().encode(data)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data)
    this.onSend(bytes, this)
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    this.emit('close', { code, reason, wasClean: true })
  }

  emit(type: string, event: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }
}

beforeAll(async () => {
  builtSharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-huya-worker-'))

  // 1. Build the real pluginWorker runtime into temp dir.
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

  // 2. Build the real `fy1.platform-huya` bundle via scripts/build-plugins.mjs (runs AST dependency guard!).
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
  builtHuyaDir = path.join(builtSharedDir, 'platform-huya')
  const archivePath = path.join(builtSharedDir, 'platform-huya.fy')
  const built = await buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: PLUGIN_SRC_DIR,
    dirName: 'platform-huya',
    outDir: builtHuyaDir,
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

describe('fy1.platform-huya Real-Worker Pure-Core Integration', () => {
  it('runs built backend.mjs end-to-end across Acquisition (WUP + anonymous yt-dlp), DanmakuRelay (WS + Slice + OnTV + echo-meta), danmakuSend, LiveSearchService, SavedRoomsMonitor, and FollowingService with builtinCalls === 0 and zero leaked handles', async () => {
    const userDataDir = makeTempDir('fy1-huya-ud-')
    const startSec = Math.floor(Date.now() / 1000) - 120

    let scopeTrusted = true
    let authRev = 'rev-1'
    let credRev = 1

    const recordedPurposes = {
      streamPage: [] as Array<string | undefined>,
      streamWup: [] as Array<string | undefined>,
      search: [] as Array<string | undefined>,
      roomMetadata: [] as Array<string | undefined>,
      following: [] as Array<string | undefined>,
    }
    let wupSawCookie = false
    let wupBodyWasUint8Array = false
    let followingBodyWasUint8Array = false
    const ytDlpRequests: Array<{ url: string; platform?: string; anonymous?: boolean }> = []

    const authBridge = new PluginAuthBridge({
      offlineAuthHandler: {
        getStatus: (platform) => platform === 'huya'
          ? {
              platform: 'huya',
              loggedIn: true,
              busy: false,
              revision: authRev,
              nickname: '虎牙老铁',
              uid: '42000',
              ...(scopeTrusted ? {} : { scopeUntrusted: true, missingCredentialFields: ['cookie_scope'] }),
            }
          : null,
        getCookieHeader: async (platform) => platform === 'huya' ? 'udb_uid=42000; udb_biztoken=SECRET_BIZ' : null,
        getPlatformCredentials: async (platform): Promise<HuyaSendCredentialSnapshot | null> => {
          if (platform !== 'huya') return null
          return {
            checkLoginHeader: 'udb_uid=42000; udb_biztoken=SECRET_BIZ',
            sendHeader: 'udb_uid=42000; udb_biztoken=SECRET_BIZ; guid=guid-int-1',
            hasCheckAuth: true,
            hasSendAuth: true,
            scopeTrusted,
            cookieUid: '42000',
            expiresAtMs: Date.now() + 3_600_000,
            credentialRevision: credRev,
            fileRevision: 1,
            savedIdentity: { username: '虎牙老铁', uid: '42000', nicknameVerified: true },
          }
        },
      },
    })

    // Controllable async stream queue for HTTP Slice danmaku
    const sliceQueue: Array<Uint8Array | null> = []
    const sliceWaiters: Array<(val: Uint8Array | null) => void> = []
    const pushSlicePacket = (chunk: Uint8Array | null) => {
      const waiter = sliceWaiters.shift()
      if (waiter) waiter(chunk)
      else sliceQueue.push(chunk)
    }
    let sliceStreamOpened = false
    let sliceStreamAborted = false

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req): Promise<PluginNetResponse | null> => {
        // 1. Stream / Danmaku / Metadata / Send room pages
        if (req.url === 'https://www.huya.com/660000' || req.url === 'https://www.huya.com/lpl') {
          if (req.networkPurpose === 'media') recordedPurposes.streamPage.push(req.networkPurpose)
          else recordedPurposes.roomMetadata.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html' },
            bodyText: buildHuyaRoomPage({ room: 660000, presenterUid: 888001, signable: true, startSec }),
            dispatched: true,
          }
        }
        // Unsignable room -> forces anonymous yt-dlp fallback
        if (req.url === 'https://www.huya.com/770000') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html' },
            bodyText: buildHuyaRoomPage({ room: 770000, presenterUid: 888002, signable: false, startSec }),
            dispatched: true,
          }
        }
        // 2. Binary WUP endpoints (`https://wup.huya.com`)
        if (req.url === 'https://wup.huya.com' || req.url === 'https://wup.huya.com/') {
          const buf = req.body instanceof Uint8Array ? Buffer.from(req.body) : Buffer.alloc(0)
          const rawStr = buf.toString('utf8')
          if (rawStr.includes('getCdnTokenInfoEx')) {
            recordedPurposes.streamWup.push(req.networkPurpose)
            wupBodyWasUint8Array = req.body instanceof Uint8Array
            if (req.headers?.Cookie || req.headers?.cookie) wupSawCookie = true
            if (rawStr.includes('12345-770000')) {
              return { status: 503, ok: false, url: req.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
            }
            return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildTokenWupRsp(WUP_ANTI_CODE), dispatched: true }
          }
          if (rawStr.includes('getP2PStreamInfo')) {
            return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildChatSignalWupRsp(888001n), dispatched: true }
          }
          if (rawStr.includes('getOnTVPanel')) {
            return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildOnTvWupRsp(888001n), dispatched: true }
          }
        }
        // 3. Following binary WUP (`https://cdnws.api.huya.com/`)
        if (req.url === 'https://cdnws.api.huya.com/') {
          recordedPurposes.following.push(req.networkPurpose)
          followingBodyWasUint8Array = req.body instanceof Uint8Array
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: '',
            bodyBytes: buildSubscribeWupRsp(1, startSec),
            dispatched: true,
          }
        }
        // 4. Huya sender checkLogin & match team medal config
        if (req.url.includes('do=checkLogin')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }),
            dispatched: true,
          }
        }
        if (req.url.includes('queryTeamMedalConfig')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ status: 200, data: null }),
            dispatched: true,
          }
        }
        // 5. Search API (`search.cdn.huya.com`)
        if (req.url.startsWith('https://search.cdn.huya.com/')) {
          recordedPurposes.search.push(req.networkPurpose)
          if (req.url.includes('&v=4&')) {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                response: {
                  '3': {
                    docs: [{
                      room_id: 660000,
                      game_nick: '姿态Zz1tai',
                      game_introduction: 'LPL 季后赛解说',
                      gameName: '英雄联盟',
                      game_total_count: '9.8万',
                      game_screenshot: 'https://live-cover.msstatic.com/huyalive/660000.jpg',
                      game_imgUrl: 'https://huyaimg.msstatic.com/avatar/660000.jpg',
                    }],
                  },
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
            bodyText: JSON.stringify({ response: { '1': { docs: [] } } }),
            dispatched: true,
          }
        }
        return null
      },
      offlineStreamHandler: async (req, signal) => {
        if (!req.url.includes('.slice')) return null
        sliceStreamOpened = true
        signal.addEventListener('abort', () => {
          sliceStreamAborted = true
          while (sliceWaiters.length > 0) sliceWaiters.shift()!(null)
        }, { once: true })
        async function* generateChunks(): AsyncGenerator<Uint8Array> {
          while (!signal.aborted) {
            const next = sliceQueue.length > 0
              ? sliceQueue.shift()!
              : await new Promise<Uint8Array | null>(resolve => sliceWaiters.push(resolve))
            if (next === null || signal.aborted) break
            yield next
          }
        }
        return {
          status: 200,
          ok: true,
          url: req.url,
          headers: { 'content-type': 'application/octet-stream' },
          chunks: generateChunks(),
        }
      },
    })

    // Controllable WS sockets: distinguish danmaku receive socket (cmd 16) vs sender/color RPC sockets (cmd 10/3)
    let danmakuReceiveWs: MockNetworkWebSocket | null = null
    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: (req) => {
        if (!req.url.startsWith('wss://cdnws.api.huya.com')) return null
        return new MockNetworkWebSocket((bytes, ws) => {
          const info = inspectWsFrame(bytes)
          if (info.cmd === 16) {
            danmakuReceiveWs = ws
            setTimeout(() => ws.emit('message', { data: buildRegRsp(888001n) }), 0)
            return
          }
          if (info.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
            setTimeout(() => ws.emit('message', { data: buildVerifyCookieRsp(0) }), 0)
            return
          }
          if (info.cmd === HUYA_WS_CMD.WUP_REQ && info.requestId !== undefined) {
            if (info.func === 'getBadgeItem') {
              const rsp = new HuyaTarsWriter()
              rsp.head(0, 10); rsp.int64(5, 777n); rsp.head(0, 11)
              setTimeout(() => ws.emit('message', { data: buildWsWupRsp(info.requestId!, 'liveui', 'getBadgeItem', rsp.finish()) }), 0)
            } else if (info.func === 'queryBadgeInfoList') {
              const rsp = new HuyaTarsWriter()
              rsp.head(0, 10)
              rsp.head(0, 9); rsp.int(0, 1)
              rsp.head(0, 10); rsp.int64(1, 777n); rsp.int(4, 6); rsp.head(0, 11)
              rsp.int64(1, 777n)
              rsp.head(0, 11)
              setTimeout(() => ws.emit('message', { data: buildWsWupRsp(info.requestId!, 'liveui', 'queryBadgeInfoList', rsp.finish()) }), 0)
            } else if (info.func === 'getFansSign') {
              const rsp = new HuyaTarsWriter()
              rsp.head(0, 10); rsp.int(0, 0); rsp.head(0, 11)
              setTimeout(() => ws.emit('message', { data: buildWsWupRsp(info.requestId!, 'wupui', 'getFansSign', rsp.finish()) }), 0)
            } else if (info.func === 'sendMessage') {
              const rsp = new HuyaTarsWriter()
              rsp.head(0, 10)
              rsp.int(0, 0)
              rsp.head(1, 10)
              rsp.head(0, 10); rsp.int64(0, 42000n); rsp.string(2, '虎牙老铁'); rsp.head(0, 11)
              rsp.int64(1, 10010n); rsp.int64(2, 20020n); rsp.string(3, '测试发送弹幕'); rsp.int64(11, 888001n); rsp.string(20, 'receipt-msg-999')
              rsp.head(0, 11)
              rsp.head(0, 11)
              setTimeout(() => ws.emit('message', { data: buildWsWupRsp(info.requestId!, 'liveui', 'sendMessage', rsp.finish()) }), 0)
            }
          }
        })
      },
    })

    const toolsBridge = new PluginToolsBridge({
      authBridge,
      offlineYtDlpHandler: async (input) => {
        ytDlpRequests.push({ url: input.url, platform: input.platform, anonymous: input.anonymous })
        return {
          is_live: true,
          formats: [{
            url: 'https://tx.flv.huya.com/src/ytdlp-770000.flv?wsSecret=abcdef0123456789abcdef0123456789&wsTime=7fffffff',
            ext: 'flv',
            vcodec: 'avc1.64002a',
          }],
        }
      },
    })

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
    const imageStore = new SearchImageStore({
      fetchImpl: async () => new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
      resolve: async () => ['93.184.216.34'],
    })
    const searchService = new LiveSearchService({
      images: imageStore,
      platformHost,
      builtinPlatformsEnabled: false,
    })
    const followingService = new FollowingService({
      images: imageStore,
      platformHost,
      builtinPlatformsEnabled: false,
    })
    const savedDir = makeTempDir('fy1-huya-saved-')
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

      // 1. BEFORE installing plugin: Acquisition fails with `plugin-required`, zero builtin calls
      const beforeInstall = await acquisition.resolve('https://www.huya.com/660000', undefined, 'official')
      expect(beforeInstall).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'huya' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 2. Load the REAL built `fy1.platform-huya` plugin into its isolated worker!
      const loaded = await manager.loadDevDirectory(builtHuyaDir)
      expect(loaded.id).toBe('fy1.platform-huya')
      expect(loaded.status).toBe('enabled')

      expect(manager.snapshot().platforms?.find(p => p.id === 'huya')).toMatchObject({
        id: 'huya',
        label: '虎牙',
        ownerPluginId: 'fy1.platform-huya',
        source: 'plugin',
        state: 'ready',
      })

      expect(await platformHost.classifyMediaInput('https://www.huya.com/lpl')).toMatchObject({
        matched: true,
        platform: 'huya',
        roomId: 'lpl',
        canonicalUrl: 'https://www.huya.com/lpl',
        source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('huya:660000')).toMatchObject({
        matched: true,
        platform: 'huya',
        roomId: '660000',
        source: 'plugin',
      })

      // 3a. Acquisition primary path: HTML + binary WUP POST (`networkPurpose: 'media'`, no cookie on WUP/media)
      const acqPrimary = await acquisition.resolve('https://www.huya.com/660000', undefined, 'official')
      expect(acqPrimary.ok).toBe(true)
      if (acqPrimary.ok) {
        expect(acqPrimary.stream.platform).toBe('huya')
        expect(acqPrimary.stream.channel).toBe('660000')
        expect(acqPrimary.stream.danmakuRoom).toBe('huya:660000')
        expect(acqPrimary.stream.sourceRoom).toBe('660000')
        // Buffered FLV output is served to player as local HLS buffer while raw upstream input is signed FLV.
        expect(acqPrimary.stream.kind).toBe('hls')
        expect(acqPrimary.stream.streamerName).toBe('姿态 & Zz1tai')
      }
      expect(wupBodyWasUint8Array).toBe(true)
      expect(wupSawCookie).toBe(false)
      expect(recordedPurposes.streamPage).toEqual(['media'])
      expect(recordedPurposes.streamWup).toEqual(['media'])
      expect(capturedBufferInputs[0]?.inputContainer).toBe('flv')
      expect(capturedBufferInputs[0]?.url).toContain('.flv?')
      expect(capturedBufferInputs[0]?.url).toContain('t=103')
      expect(capturedBufferInputs[0]?.headers?.Cookie).toBeUndefined()
      expect(capturedMediaAccess[0]?.entry).toBe(false)
      expect(capturedMediaAccess[0]?.scope.permits(new URL('http://127.0.0.1/x.flv'), ['127.0.0.1'], false)).toBe(false)

      // 3b. Acquisition anonymous yt-dlp fallback path
      const acqYtDlp = await acquisition.resolve('https://www.huya.com/770000', undefined, 'official')
      expect(acqYtDlp.ok).toBe(true)
      expect(ytDlpRequests).toEqual([{
        url: 'https://www.huya.com/770000',
        platform: 'huya',
        anonymous: true,
      }])
      expect(capturedBufferInputs[1]?.url).toContain('ytdlp-770000.flv')

      // 4. danmakuSend (state + normal-room colors over WS) + DanmakuRelay (WS + HTTP Slice + OnTV + echo-meta)
      const sendStateRes = await platformHost.callDanmakuSend('huya', 'danmakuSend.getState', { refresh: true })
      expect(sendStateRes).toMatchObject({
        handled: true,
        ok: true,
        value: { loggedIn: true, canSend: true, uid: '42000', nickname: '虎牙老铁', accountEpoch: 1 },
      })

      const colorsRes = await platformHost.callDanmakuSend('huya', 'danmakuSend.getColors', { room: 'huya:660000', refresh: true })
      expect(colorsRes.handled && colorsRes.ok).toBe(true)
      if (colorsRes.handled && colorsRes.ok) {
        const palette = colorsRes.value as { verified: boolean; options: Array<{ value: number; unlocked: boolean }> }
        expect(palette.verified).toBe(true)
        expect(palette.options.find(o => o.value === 0x22cece)?.unlocked).toBe(true)
        expect(palette.options.find(o => o.value === 0xff706e)?.unlocked).toBe(false)
      }

      const relayEvents: Array<{ event: string; data: unknown; meta?: unknown }> = []
      const unsubRelay = relay.subscribe('huya:660000', {
        write: (event, data, meta) => {
          relayEvents.push({ event, data, meta })
          return true
        },
        close: () => {},
      })
      expect(unsubRelay).toBeTruthy()

      // Wait until WS connects, OnTV snapshot arrives, AND HTTP Slice stream opens!
      await waitFor(() =>
        danmakuReceiveWs
        && sliceStreamOpened
        && relayEvents.some(e => e.event === 'state' && (e.data as { state?: string }).state === 'connected')
        && relayEvents.some(e => e.event === 'huya-on-tv' && (e.data as { status?: string }).status === 'active'),
      )

      const onTvEvt = relayEvents.find(
        e => e.event === 'huya-on-tv' && (e.data as { status?: string }).status === 'active',
      )!.data as { room: string; status: string; activity: { id: string } }
      expect(onTvEvt).toMatchObject({ room: 'huya:660000', status: 'active', activity: { id: '7777' } })

      // WS pushes self chat (WITHOUT rawMessageId) + viewer signal
      danmakuReceiveWs!.emit('message', {
        data: buildWsPush(1400, buildChatPayload({ uid: 42000n, nick: '虎牙老铁', content: '测试发送弹幕' }), 70001n),
      })
      const viewerBody = new HuyaTarsWriter(); viewerBody.int(0, 54321)
      danmakuReceiveWs!.emit('message', {
        data: buildWsPush(8006, viewerBody.finish(), 70099n),
      })

      await waitFor(() =>
        relayEvents.some(e => e.event === 'danmaku' && (e.data as { text?: string }).text === '测试发送弹幕')
        && relayEvents.some(e => e.event === 'room-signal' && (e.data as { count?: number }).count === 54321),
      )
      const firstChatEvt = relayEvents.find(e => e.event === 'danmaku' && (e.data as { text?: string }).text === '测试发送弹幕')!
      const liveMeta = firstChatEvt.meta as { deliveryToken: number; accountEpoch: number }
      expect(liveMeta).toMatchObject({ accountEpoch: 1 })
      expect(liveMeta.deliveryToken).toBeGreaterThan(0)

      // HTTP Slice pushes BOTH a unique message AND a duplicate of pushId 70001 carrying `rawMessageId: 'receipt-msg-999'`!
      pushSlicePacket(buildSliceChunk(1, buildPushItem(1400, buildChatPayload({ uid: 99n, nick: '路人', content: 'HTTP分片专属弹幕' }), 70002n)))
      pushSlicePacket(buildSliceChunk(2, buildPushItem(1400, buildChatPayload({ uid: 42000n, nick: '虎牙老铁', content: '测试发送弹幕', rawMessageId: 'receipt-msg-999' }), 70001n)))

      await waitFor(
        () =>
          relayEvents.some(e => e.event === 'danmaku' && (e.data as { text?: string }).text === 'HTTP分片专属弹幕')
          && relayEvents.some(e => e.event === 'huya-echo-meta'),
        3_000,
        async () => JSON.stringify({
          events: relayEvents.map(e => ({ event: e.event, data: e.data, meta: e.meta })),
          diag: await relay.queryRoomClient('huya:660000', 'diagnostics'),
        }),
      )
      // Verify deduplication: '测试发送弹幕' was delivered ONLY ONCE!
      expect(relayEvents.filter(e => e.event === 'danmaku' && (e.data as { text?: string }).text === '测试发送弹幕')).toHaveLength(1)
      const echoMetaEvt = relayEvents.find(e => e.event === 'huya-echo-meta')!.data as {
        room: string; deliveryToken: number; accountEpoch: number; echoKey: string
      }
      expect(echoMetaEvt).toMatchObject({
        room: 'huya:660000',
        deliveryToken: liveMeta.deliveryToken,
        accountEpoch: 1,
      })

      // Send danmaku via `danmakuSend.send` -> returned HMAC `echoKey` MUST match `huya-echo-meta` from live relay!
      const sendRes = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '测试发送弹幕',
        expectedUid: '42000',
        expectedEpoch: 1,
        color: 0x22cece,
      })
      expect(sendRes).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', echoKey: echoMetaEvt.echoKey },
      })

      // Clean teardown: unsubscribe & close idle room -> ZERO leaked sockets, streams, or sessions!
      unsubRelay!()
      relay.closeIdleRoom('huya:660000')
      await waitFor(() =>
        socketBridge.activeSocketCount() === 0
        && networkBridge.activeStreamCount() === 0
        && platformHost.activeDanmakuSessionCount() === 0
        && sliceStreamAborted,
      )

      // 5. LiveSearchService + opaque SearchImageStore proxy
      const searchRes = await searchService.search({ query: '姿态', platforms: ['huya'] })
      expect(searchRes.items).toHaveLength(1)
      expect(searchRes.items[0]).toMatchObject({
        id: 'huya:660000',
        platform: 'huya',
        roomId: '660000',
        nickname: '姿态Zz1tai',
        status: 'live',
        viewerCount: 98_000,
      })
      expect(searchRes.items[0]!.coverUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(searchRes.items[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      const servedCover = await imageStore.response(new Request(`app://app${searchRes.items[0]!.coverUrl!}`))
      expect(servedCover.status).toBe(200)
      expect(recordedPurposes.search).toEqual(['api', 'api'])

      // 6. SavedRoomsMonitor + createRoomMetadataCollector
      const saved = savedStore.save({
        role: 'official',
        input: 'https://www.huya.com/660000',
        platform: 'huya',
        label: '虎牙姿态',
      })
      const refreshed = await monitor.refresh({ id: saved.id }, false)
      expect(refreshed[0]!.metadata).toMatchObject({
        roomId: '660000',
        url: 'https://www.huya.com/660000',
        nickname: '姿态 & Zz1tai',
        title: 'LPL 季后赛解说',
        status: 'live',
        startTimeSource: 'platform',
      })
      expect(refreshed[0]!.metadata?.lastStartedAt).toBe(startSec * 1000)

      // 7. FollowingService (binary WUP + auth:changed + scopeUntrusted across worker IPC!)
      const sources1 = await followingService.listSources()
      expect(sources1).toEqual([
        expect.objectContaining({
          platform: 'huya',
          loggedIn: true,
          busy: false,
          feedScope: 'all',
          supportsLiveStatus: true,
          accountLabel: '虎牙老铁',
        }),
      ])
      const folRes = await followingService.read({ platform: 'huya' }, 1)
      expect(followingBodyWasUint8Array).toBe(true)
      expect(recordedPurposes.following).toEqual(['api'])
      expect(folRes.coverage).toBe('all-pages')
      expect(folRes.channels).toHaveLength(2)
      expect(folRes.channels[0]).toMatchObject({
        id: '660000',
        platform: 'huya',
        status: 'live',
        popularity: 98765,
      })
      expect(folRes.channels[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)

      // Flip scopeTrusted=false + emit `auth:changed` -> status reflects `scopeUntrusted: true` & read rejects with `following-scope-untrusted`!
      scopeTrusted = false
      authRev = 'rev-2'
      credRev = 2
      manager.emitHostEvent('auth:changed', { platform: 'huya', revision: 'rev-2', busy: false })
      await waitFor(async () => {
        const list = await followingService.listSources()
        return list.find(s => s.platform === 'huya')?.scopeUntrusted === true
      })
      await expect(followingService.read({ platform: 'huya', refresh: true }, 1))
        .rejects.toMatchObject({ code: 'following-scope-untrusted' })

      // 8. Pure-core invocation counters: pluginCalls > 0 and builtinCalls === 0 for EVERY SINGLE capability!
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform.huya?.builtinCalls).toBe(0)
      for (const cap of ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following'] as const) {
        expect(stats.byPlatform.huya?.byCapability[cap]?.pluginCalls).toBeGreaterThan(0)
        expect(stats.byPlatform.huya?.byCapability[cap]?.builtinCalls).toBe(0)
      }

      // 9. Disable plugin -> Acquisition returns `plugin-required` with zero builtin fallback and zero leaks!
      await manager.setEnabled('fy1.platform-huya', false)
      const afterDisable = await acquisition.resolve('https://www.huya.com/660000', undefined, 'official')
      expect(afterDisable).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'huya' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      expect(socketBridge.activeSocketCount()).toBe(0)
      expect(networkBridge.activeStreamCount()).toBe(0)
      expect(platformHost.activeDanmakuSessionCount()).toBe(0)
    } finally {
      relay.closeAll()
      monitor.dispose()
      followingService.dispose()
      searchService.dispose()
      acquisition.dispose()
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      toolsBridge.dispose()
      platformHost.dispose()
    }
  }, 40_000)

  it('preserves authoritative accountEpoch across login/logout/worker-reload, cancels in-flight send on login start without cooldown, closes late-resolving openSocket handles, and guards auth status cache generation', async () => {
    const userDataDir = makeTempDir('fy1-huya-epoch-')
    const startSec = Math.floor(Date.now() / 1000) - 60

    let loggedIn = false
    let busy = false
    let authRev = 'rev-0'
    let credRev = 1
    let nickname = '虎牙老铁'
    let holdGetStatus: (() => void) | null = null
    let heldGetStatusStarted = false

    const publishedHuyaAccounts: Array<{ accountEpoch: number }> = []
    let managerRef: PluginManager | null = null
    const authBridge = new PluginAuthBridge({
      emitHostEvent: (topic, data) => managerRef?.emitHostEvent(topic, data),
      offlineAuthHandler: {
        getStatus: async (platform) => {
          if (platform !== 'huya') return null
          if (holdGetStatus) {
            heldGetStatusStarted = true
            const snapshotNick = nickname
            await new Promise<void>(resolve => {
              const release = holdGetStatus!
              holdGetStatus = () => { release(); resolve() }
            })
            return { platform: 'huya', loggedIn, busy, revision: authRev, nickname: snapshotNick, uid: '42000' }
          }
          return {
            platform: 'huya',
            loggedIn,
            busy,
            revision: authRev,
            ...(loggedIn ? { nickname, uid: '42000' } : {}),
          }
        },
        getCookieHeader: async (platform) => platform === 'huya' && loggedIn ? 'udb_uid=42000; udb_biztoken=SECRET_BIZ' : null,
        getPlatformCredentials: async (platform): Promise<HuyaSendCredentialSnapshot | null> => {
          if (platform !== 'huya') return null
          return {
            checkLoginHeader: loggedIn ? 'udb_uid=42000; udb_biztoken=SECRET_BIZ' : '',
            sendHeader: loggedIn ? 'udb_uid=42000; udb_biztoken=SECRET_BIZ; guid=guid-epoch' : '',
            hasCheckAuth: loggedIn,
            hasSendAuth: loggedIn,
            scopeTrusted: true,
            cookieUid: loggedIn ? '42000' : null,
            expiresAtMs: loggedIn ? Date.now() + 3_600_000 : null,
            credentialRevision: credRev,
            fileRevision: 1,
            ...(loggedIn ? { savedIdentity: { username: nickname, uid: '42000', nicknameVerified: true } } : {}),
          }
        },
      },
    })

    // Mirrors Main's `notifyPluginAuthChanged('huya', detail)` publishing authoritative `huya-account`
    const notifyHuyaAuth = (detail?: Record<string, unknown>) => {
      const accountEpoch = authBridge.notifyAuthChanged('huya', detail)
      publishedHuyaAccounts.push({ accountEpoch })
      return accountEpoch
    }

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req): Promise<PluginNetResponse | null> => {
        if (req.url === 'https://www.huya.com/660000') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html' },
            bodyText: buildHuyaRoomPage({ room: 660000, presenterUid: 888001, signable: true, startSec }),
            dispatched: true,
          }
        }
        if (req.url === 'https://wup.huya.com' || req.url === 'https://wup.huya.com/') {
          const rawStr = req.body instanceof Uint8Array ? Buffer.from(req.body).toString('utf8') : ''
          if (rawStr.includes('getP2PStreamInfo')) {
            return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildChatSignalWupRsp(888001n), dispatched: true }
          }
          if (rawStr.includes('getOnTVPanel')) {
            return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildOnTvWupRsp(888001n), dispatched: true }
          }
        }
        if (req.url.includes('do=checkLogin')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify(loggedIn ? { isLogined: true, uid: '42000', userNick: nickname } : { isLogined: false, uid: 0 }),
            dispatched: true,
          }
        }
        if (req.url.includes('queryTeamMedalConfig')) {
          return { status: 200, ok: true, url: req.url, headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify({ status: 200, data: null }), dispatched: true }
        }
        return null
      },
      offlineStreamHandler: async (req, signal) => {
        if (!req.url.includes('.slice')) return null
        return {
          status: 200,
          ok: true,
          url: req.url,
          headers: {},
          chunks: (async function* () {
            await new Promise<void>(resolve => {
              if (signal.aborted) { resolve(); return }
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
          })(),
        }
      },
    })

    let danmakuReceiveWs: MockNetworkWebSocket | null = null
    let delayVerify = false
    let releaseDelayedVerify: (() => void) | null = null
    let sendMessageWrites = 0
    let delayOpenSocket = false
    let releaseDelayedOpen: ((ws: NetworkWebSocketLike) => void) | null = null

    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: async (req) => {
        if (!req.url.startsWith('wss://cdnws.api.huya.com')) return null
        if (delayOpenSocket) {
          return await new Promise<NetworkWebSocketLike>(resolve => {
            releaseDelayedOpen = resolve
          })
        }
        return new MockNetworkWebSocket((bytes, ws) => {
          const info = inspectWsFrame(bytes)
          if (info.cmd === 16) {
            danmakuReceiveWs = ws
            setTimeout(() => ws.emit('message', { data: buildRegRsp(888001n) }), 0)
            return
          }
          if (info.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
            if (delayVerify) {
              releaseDelayedVerify = () => ws.emit('message', { data: buildVerifyCookieRsp(0) })
            } else {
              setTimeout(() => ws.emit('message', { data: buildVerifyCookieRsp(0) }), 0)
            }
            return
          }
          if (info.cmd === HUYA_WS_CMD.WUP_REQ && info.requestId !== undefined && info.func === 'sendMessage') {
            sendMessageWrites++
            const rsp = new HuyaTarsWriter()
            rsp.head(0, 10)
            rsp.int(0, 0)
            rsp.head(1, 10)
            rsp.head(0, 10); rsp.int64(0, 42000n); rsp.string(2, nickname); rsp.head(0, 11)
            rsp.int64(1, 10010n); rsp.int64(2, 20020n); rsp.string(3, '重载后弹幕'); rsp.int64(11, 888001n); rsp.string(20, 'reload-msg-777')
            rsp.head(0, 11)
            rsp.head(0, 11)
            setTimeout(() => ws.emit('message', { data: buildWsWupRsp(info.requestId!, 'liveui', 'sendMessage', rsp.finish()) }), 0)
          }
        })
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
    managerRef = manager
    const relay = new DanmakuRelay({ platformHost })
    const imageStore = new SearchImageStore({
      fetchImpl: async () => new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
      resolve: async () => ['93.184.216.34'],
    })
    const followingService = new FollowingService({
      images: imageStore,
      platformHost,
      builtinPlatformsEnabled: false,
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(builtHuyaDir)

      // 1. Login start (1->2) -> Login finish (2->3)
      busy = true
      expect(notifyHuyaAuth({ busy: true })).toBe(2)
      busy = false
      loggedIn = true
      authRev = 'rev-1'
      credRev = 2
      expect(notifyHuyaAuth()).toBe(3)

      const stateAfterLogin = await platformHost.callDanmakuSend('huya', 'danmakuSend.getState', { refresh: true })
      expect(stateAfterLogin).toMatchObject({ handled: true, ok: true, value: { loggedIn: true, canSend: true, accountEpoch: 3 } })

      // 2. Logout start (3->4) -> Logout finish (4->5) -> Re-login start (5->6) -> Re-login finish (6->7)
      busy = true
      expect(notifyHuyaAuth({ busy: true })).toBe(4)
      busy = false
      loggedIn = false
      authRev = 'rev-2'
      credRev = 3
      expect(notifyHuyaAuth()).toBe(5)

      busy = true
      expect(notifyHuyaAuth({ busy: true })).toBe(6)
      busy = false
      loggedIn = true
      authRev = 'rev-3'
      credRev = 4
      expect(notifyHuyaAuth()).toBe(7)
      expect(publishedHuyaAccounts.map(e => e.accountEpoch)).toEqual([2, 3, 4, 5, 6, 7])

      // 3. REAL worker reload! Fresh worker MUST adopt authoritative accountEpoch === 7 (NEVER reset to 1!)
      await manager.reloadPlugin('fy1.platform-huya')

      // Stale epoch 6 MUST be rejected with authoritative accountEpoch 7
      const staleSend = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '旧纪元弹幕',
        expectedUid: '42000',
        expectedEpoch: 6,
      })
      expect(staleSend).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'failed', accountEpoch: 7 },
      })
      expect(sendMessageWrites).toBe(0)

      // Fresh epoch 7 send succeeds AND matches live DanmakuRelay echo accountEpoch === 7 & echoKey!
      const relayEvents: Array<{ event: string; data: unknown; meta?: unknown }> = []
      const unsubRelay = relay.subscribe('huya:660000', {
        write: (event, data, meta) => { relayEvents.push({ event, data, meta }); return true },
        close: () => {},
      })
      await waitFor(() => danmakuReceiveWs && relayEvents.some(e => e.event === 'state' && (e.data as { state?: string }).state === 'connected'))

      const reloadedSend = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '重载后弹幕',
        expectedUid: '42000',
        expectedEpoch: 7,
      })
      expect(reloadedSend).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', accountEpoch: 7 },
      })
      const reloadedEchoKey = (reloadedSend as { ok: true; value: { echoKey: string } }).value.echoKey
      expect(reloadedEchoKey).toBeTruthy()
      expect(sendMessageWrites).toBe(1)

      // Live echo from WS after worker reload carries identical accountEpoch (7) and echoKey!
      danmakuReceiveWs!.emit('message', {
        data: buildWsPush(1400, buildChatPayload({ uid: 42000n, nick: nickname, content: '重载后弹幕', rawMessageId: 'reload-msg-777' }), 71001n),
      })
      await waitFor(() => relayEvents.some(e => e.event === 'danmaku' && (e.data as { text?: string }).text === '重载后弹幕'))
      const liveReloadEvt = relayEvents.find(e => e.event === 'danmaku' && (e.data as { text?: string }).text === '重载后弹幕')!
      expect(liveReloadEvt.meta).toMatchObject({ accountEpoch: 7, echoKey: reloadedEchoKey })

      unsubRelay!()
      relay.closeIdleRoom('huya:660000')
      await waitFor(() => socketBridge.activeSocketCount() === 0 && networkBridge.activeStreamCount() === 0)

      // 4. Blocking 2 (real worker): In-flight send cancelled by login start during delayed verify
      // Reload once to clear 5s send cooldown cleanly while retaining authoritative accountEpoch === 7!
      await manager.reloadPlugin('fy1.platform-huya')
      delayVerify = true
      releaseDelayedVerify = null
      sendMessageWrites = 0

      const inflightSend = platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '登录开始取消',
        expectedUid: '42000',
        expectedEpoch: 7,
      })
      await waitFor(() => releaseDelayedVerify !== null)
      busy = true
      expect(notifyHuyaAuth({ busy: true })).toBe(8)
      releaseDelayedVerify!()

      const cancelledOutcome = await inflightSend
      expect(cancelledOutcome).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'failed', accountEpoch: 8, nextAllowedAt: null },
      })
      expect(sendMessageWrites).toBe(0)
      await waitFor(() => socketBridge.activeSocketCount() === 0)

      // Finish login (8->9)
      busy = false
      authRev = 'rev-4'
      credRev = 5
      expect(notifyHuyaAuth()).toBe(9)
      delayVerify = false

      // 5. Blocking 3 (real worker): Late-resolving openSocket during cancelled color query MUST close without restarting worker
      delayOpenSocket = true
      releaseDelayedOpen = null
      const colorAbort = new AbortController()
      const pendingColors = platformHost.callDanmakuSend('huya', 'danmakuSend.getColors', { room: 'huya:660000', refresh: true }, colorAbort.signal)
      await waitFor(() => releaseDelayedOpen !== null)
      colorAbort.abort()
      await pendingColors

      let lateCloseCalls = 0
      let lateSentFrames = 0
      const lateWs: NetworkWebSocketLike = {
        binaryType: 'arraybuffer',
        addEventListener() {},
        send() { lateSentFrames++ },
        close() { lateCloseCalls++ },
      }
      releaseDelayedOpen!(lateWs)
      await waitFor(() => lateCloseCalls === 1 && socketBridge.activeSocketCount() === 0)
      expect(lateCloseCalls).toBe(1)
      expect(lateSentFrames).toBe(0)
      delayOpenSocket = false

      // 6. Non-Blocking 2: authCacheGen prevents stale in-flight getStatus from poisoning cachedAuthStatus across auth:changed
      nickname = '旧昵称'
      holdGetStatus = () => {}
      const staleStatusCall = followingService.listSources()
      await waitFor(() => heldGetStatusStarted)
      nickname = '新昵称'
      authRev = 'rev-5'
      notifyHuyaAuth() // bumps authCacheGen mid-flight!
      const releaseHeld = holdGetStatus!
      holdGetStatus = null
      releaseHeld()
      await staleStatusCall

      const freshSources = await followingService.listSources()
      expect(freshSources.find(s => s.platform === 'huya')?.accountLabel).toBe('新昵称')
    } finally {
      relay.closeAll()
      followingService.dispose()
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      toolsBridge.dispose()
      platformHost.dispose()
    }
  }, 45_000)

  it('enforces single-authority accountEpoch across built-in sync + verify-failure recovery + direct post-reload send, consistent authBridge getStatus snapshots, and atomic Main-side socket.sendWithAuth TOCTOU blocking', async () => {
    const userDataDir = makeTempDir('fy1-huya-toctou-')
    const startSec = Math.floor(Date.now() / 1000) - 60

    // Part A: Verify PluginAuthBridge.getStatus never mixes stale pre-await loggedIn=true with newer post-await busy/epoch
    let releaseLocalStatus: (() => void) | null = null
    let loginsBusy = false
    let loginsRev = 'rev-a'
    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
    const consistencyBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => {
          await new Promise<void>(resolve => { releaseLocalStatus = resolve })
          return {
            youtube: { ...emptyLogin }, twitch: { ...emptyLogin }, douyu: { ...emptyLogin },
            bilibili: { ...emptyLogin }, douyin: { ...emptyLogin },
            huya: { loggedIn: true, cookieCount: 2, authKeysPresent: ['udb_uid', 'udb_biztoken'], expiresAt: null, hasSessionCookies: true, nickname: 'OldNick' },
          }
        },
        loginInProgress: () => loginsBusy,
        readRevision: () => loginsRev,
        credentialRevision: () => 1,
        cookieHeader: async () => '',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => ({
          checkLoginHeader: '', sendHeader: '', hasCheckAuth: false, hasSendAuth: false,
          scopeTrusted: false, cookieUid: null, expiresAtMs: null, credentialRevision: 1, fileRevision: 1,
        }),
        douyinSigningMaterial: async () => null,
        withYoutubeReadOnlyCookies: async <T>(cb: (cookies: unknown[]) => Promise<T> | T) => cb([]),
      } as unknown as NonNullable<ConstructorParameters<typeof PluginAuthBridge>[0]>['logins'],
    })
    const pendingConsistentStatus = consistencyBridge.getStatus('huya')
    await waitFor(() => releaseLocalStatus !== null)
    // Auth changes mid-flight while localLoginStatus is awaiting!
    loginsBusy = true
    loginsRev = 'rev-b'
    const bumpedEpoch = consistencyBridge.notifyAuthChanged('huya', { busy: true })
    expect(bumpedEpoch).toBe(2)
    releaseLocalStatus!()
    const snapshot = await pendingConsistentStatus
    expect(snapshot).toMatchObject({
      platform: 'huya',
      loggedIn: false,
      busy: true,
      revision: 'rev-b',
      accountEpoch: 2,
    })
    consistencyBridge.dispose()

    // Part B: Real isolated worker tests for external built-in epoch sync, verify-fail recovery, and Main-side sendWithAuth TOCTOU
    let liveBusy = false
    let liveRev = 'rev-11'
    let liveCredRev = 20
    let credReadCount = 0
    let toctouHook: (() => void) | null = null
    let verifyValidate = 0
    let sendFramesWritten = 0

    let managerRef: PluginManager | null = null
    const authBridge = new PluginAuthBridge({
      emitHostEvent: (topic, data) => managerRef?.emitHostEvent(topic, data),
      offlineAuthHandler: {
        getStatus: async (platform) => platform === 'huya'
          ? { platform: 'huya', loggedIn: !liveBusy, busy: liveBusy, revision: liveRev, nickname: '虎牙老铁', uid: '42000' }
          : null,
        getRevisionSync: (platform) => platform === 'huya'
          ? { revision: liveRev, busy: liveBusy }
          : null,
        getCredentialRevisionSync: (platform) => platform === 'huya' ? liveCredRev : null,
        getCookieHeader: async (platform) => platform === 'huya' ? 'udb_uid=42000; udb_biztoken=SECRET_BIZ' : null,
        getPlatformCredentials: async (platform): Promise<HuyaSendCredentialSnapshot | null> => {
          if (platform !== 'huya') return null
          credReadCount++
          const result: HuyaSendCredentialSnapshot = {
            checkLoginHeader: 'udb_uid=42000; udb_biztoken=SECRET_BIZ',
            sendHeader: 'udb_uid=42000; udb_biztoken=SECRET_BIZ; guid=guid-toctou',
            hasCheckAuth: true,
            hasSendAuth: true,
            scopeTrusted: true,
            cookieUid: '42000',
            expiresAtMs: Date.now() + 3_600_000,
            credentialRevision: liveCredRev,
            fileRevision: 1,
            savedIdentity: { username: '虎牙老铁', uid: '42000', nicknameVerified: true },
          }
          // After worker receives its 2nd credential read (inside `beforeWrite`), mutate live Main auth state
          // BEFORE the worker's `socket-send-auth` IPC arrives at Main!
          if (toctouHook && credReadCount % 2 === 0) {
            const hook = toctouHook
            toctouHook = null
            hook()
          }
          return result
        },
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req): Promise<PluginNetResponse | null> => {
        if (req.url === 'https://www.huya.com/660000') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html' },
            bodyText: buildHuyaRoomPage({ room: 660000, presenterUid: 888001, signable: true, startSec }),
            dispatched: true,
          }
        }
        if (req.url.includes('do=checkLogin')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }),
            dispatched: true,
          }
        }
        return null
      },
    })

    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: (req) => {
        if (!req.url.startsWith('wss://cdnws.api.huya.com')) return null
        return new MockNetworkWebSocket((bytes, ws) => {
          const info = inspectWsFrame(bytes)
          if (info.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
            setTimeout(() => ws.emit('message', { data: buildVerifyCookieRsp(verifyValidate) }), 0)
            return
          }
          if (info.cmd === HUYA_WS_CMD.WUP_REQ && info.requestId !== undefined && info.func === 'sendMessage') {
            sendFramesWritten++
            const rsp = new HuyaTarsWriter()
            rsp.head(0, 10); rsp.int(0, 0)
            rsp.head(1, 10)
            rsp.head(0, 10); rsp.int64(0, 42000n); rsp.string(2, '虎牙老铁'); rsp.head(0, 11)
            rsp.int64(1, 10010n); rsp.int64(2, 20020n); rsp.string(3, '原子校验弹幕'); rsp.int64(11, 888001n); rsp.string(20, `toctou-msg-${sendFramesWritten}`)
            rsp.head(0, 11); rsp.head(0, 11)
            setTimeout(() => ws.emit('message', { data: buildWsWupRsp(info.requestId!, 'liveui', 'sendMessage', rsp.finish()) }), 0)
          }
        })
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
    managerRef = manager

    try {
      await manager.start()

      // 1. Built-in sender advanced accountEpoch to 11 before hot-swap -> authBridge syncs without regression!
      authBridge.syncExternalAccountEpoch('huya', 11)
      expect(authBridge.getAccountEpochSync('huya')).toBe(11)

      await manager.loadDevDirectory(builtHuyaDir)

      // 2. Reload plugin and send DIRECTLY (without calling getState first) -> hydrates epoch 11 without self-cancelling!
      await manager.reloadPlugin('fy1.platform-huya')
      const firstDirect = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '原子校验弹幕',
        expectedUid: '42000',
        expectedEpoch: 11,
      })
      expect(firstDirect).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', accountEpoch: 11 },
      })
      expect(sendFramesWritten).toBe(1)

      // 3. Reload to clear 5s cooldown, then verify WS verify failure does NOT locally bump accountEpoch AND recovers cleanly!
      await manager.reloadPlugin('fy1.platform-huya')
      verifyValidate = -1
      const verifyFailed = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '原子校验弹幕',
        expectedUid: '42000',
        expectedEpoch: 11,
      })
      expect(verifyFailed).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'waiting-user', accountEpoch: 11, diagnostic: { reason: 'verify-cookie-failed' } },
      })
      expect(authBridge.getAccountEpochSync('huya')).toBe(11)
      expect(sendFramesWritten).toBe(1)

      // Recovery on the very next send without re-login!
      verifyValidate = 0
      const recovered = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '原子校验弹幕',
        expectedUid: '42000',
        expectedEpoch: 11,
      })
      expect(recovered).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', accountEpoch: 11 },
      })
      expect(sendFramesWritten).toBe(2)

      // 4a. True Main-side TOCTOU (busy flips true AFTER worker's last credential RPC returns, BEFORE Main runs socket-send-auth!)
      await manager.reloadPlugin('fy1.platform-huya')
      credReadCount = 0
      toctouHook = () => { liveBusy = true }
      const blockedByBusy = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '原子校验弹幕',
        expectedUid: '42000',
        expectedEpoch: 11,
      })
      expect(blockedByBusy).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'failed', accountEpoch: 11, nextAllowedAt: null },
      })
      expect(sendFramesWritten).toBe(2) // ZERO frames written on socket!

      // 4b. True Main-side TOCTOU (credentialRevision bumps AFTER worker's last credential RPC returns, BEFORE Main runs socket-send-auth!)
      liveBusy = false
      credReadCount = 0
      toctouHook = () => { liveCredRev = 21 }
      const blockedByCredRev = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '原子校验弹幕',
        expectedUid: '42000',
        expectedEpoch: 11,
      })
      expect(blockedByCredRev).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'failed', accountEpoch: 11, nextAllowedAt: null },
      })
      expect(sendFramesWritten).toBe(2) // STILL ZERO frames written!

      // 4c. Because zero cooldown was consumed, an immediate subsequent valid send succeeds right away!
      const afterToctouSuccess = await platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
        room: 'huya:660000',
        text: '原子校验弹幕',
        expectedUid: '42000',
        expectedEpoch: 11,
      })
      expect(afterToctouSuccess).toMatchObject({
        handled: true,
        ok: true,
        value: { status: 'accepted', accountEpoch: 11 },
      })
      expect(sendFramesWritten).toBe(3)
      await waitFor(() => socketBridge.activeSocketCount() === 0)
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      toolsBridge.dispose()
      platformHost.dispose()
    }
  }, 45_000)
})
