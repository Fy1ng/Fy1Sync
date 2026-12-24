import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { crc32 } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../server/config'
import { createDesktopService } from '../../server/api'
import { DanmakuRelay } from '../../server/danmaku/relay'
import { createNetworkSocket } from '../../server/danmaku/networkSocket'
import type { ChatMessage, NetworkWebSocketLike, RoomSignal } from '../../server/danmaku/types'
import { ERROR_TEXT } from '../../server/featureApiError'
import { FollowingService } from '../../server/following/service'
import type { FollowingPlatform } from '../../server/following/types'
import { detectPlatform, resolveStream, type ResolverDeps } from '../../server/platforms'
import { createRoomMetadataCollector } from '../../server/platforms/roomMetadata'
import { SearchImageStore } from '../../server/search/imageStore'
import { LiveSearchService } from '../../server/search/service'
import { Acquisition } from '../acquisition'
import { SavedRoomsStore } from '../savedRooms'
import { SavedRoomsMonitor } from '../savedRoomsMonitor'
import { StreamSessions } from '../streamSessions'
import { readWorkspacePlayerReport } from '../workspaceContracts'
import { PluginAuthBridge } from './authBridge'
import { DouyuPluginBridge } from './douyuBridge'
import { compactBilibiliOutboundCookieHeader, PluginNetworkBridge } from './networkBridge'
import { getPluginStreamExtractionHandle, PlatformHostRouter, resolveBuiltinPlatformsEnabled } from './platformHost'
import { createPluginHandlers } from './pluginHandlers'
import { PluginManager, type PluginWorkerProcessLike } from './pluginManager'
import { PluginSocketBridge } from './socketBridge'
import { PluginToolsBridge } from './toolsBridge'
import { BilibiliDanmakuSender } from '../../plugins/platform-bilibili/src/backend/danmakuSender'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs: string[] = []
let builtWorkerDir = ''
let builtWorkerPath = ''
let childLauncherPath = ''

function makeTempDir(prefix = 'fy1-ph-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createZipBuffer(entries: Record<string, string>): Buffer {
  const files = Object.entries(entries).map(([name, text]) => ({ name, data: Buffer.from(text, 'utf8') }))
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const crc = crc32(f.data) >>> 0
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6)
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(f.data.length, 18); lh.writeUInt32LE(f.data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    local.push(lh, nameBuf, f.data)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(f.data.length, 20)
    ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)
    offset += lh.length + nameBuf.length + f.data.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, cd, eocd])
}

/**
 * Forks the REAL compiled `pluginWorker.ts` inside an isolated OS Node child process
 * using V8 structured clone IPC (`serialization: 'advanced'`) so `Uint8Array`,
 * `process.exit()`, and real process isolation match Electron UtilityProcess semantics.
 */
function forkRealPluginWorker(
  entryPath: string,
  options?: { env?: Record<string, string | undefined>; onChild?: (child: ChildProcess) => void },
): PluginWorkerProcessLike {
  const child = fork(childLauncherPath, [entryPath], {
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, ...(options?.env ?? {}) },
  })
  options?.onChild?.(child)
  const wrapper: PluginWorkerProcessLike = {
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
  return wrapper
}

function createFakeWebSocket(): NetworkWebSocketLike & {
  readonly sent: Array<string | Uint8Array>
  closedCount: number
  openNow(): void
  receive(data: string | Uint8Array): void
  closeRemote(code?: number, reason?: string): void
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
    get closedCount() { return closedCount },
    addEventListener(type, listener) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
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
    closeRemote(code = 1006, reason = 'remote-close') {
      emit('close', { code, reason, wasClean: false })
    },
  }
}

function writeDevPlugin(
  manifest: Record<string, unknown>,
  backendSource: string,
): string {
  const dir = makeTempDir(`fy1-plugin-${String(manifest.id ?? 'p')}-`)
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(dir, String(manifest.backend ?? 'backend.mjs')), backendSource, 'utf8')
  return dir
}

function makeStubResolverDeps(overrides: Partial<ResolverDeps> = {}): ResolverDeps {
  return {
    fetchJson: async () => { throw new Error('built-in fetchJson must not run') },
    fetchText: async () => { throw new Error('built-in fetchText must not run') },
    proxify: (url: string) => url,
    ...overrides,
  }
}

async function waitFor<T>(predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 4_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

beforeAll(async () => {
  builtWorkerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-built-worker-'))
  await viteBuild({
    configFile: false,
    logLevel: 'silent',
    root: REPO_ROOT,
    ssr: { noExternal: true },
    build: {
      ssr: path.join(REPO_ROOT, 'electron', 'plugins', 'pluginWorker.ts'),
      outDir: builtWorkerDir,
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
}, 30_000)

afterAll(() => {
  if (builtWorkerDir) fs.rmSync(builtWorkerDir, { recursive: true, force: true })
})

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  vi.useRealTimers()
})

describe('Wave 1A PlatformHostRouter & Real Isolated Worker Integration', () => {
  it('runs a 7th-platform backend-only plugin (mocktv) end-to-end in pure-core mode across all core services', async () => {
    const userDataDir = makeTempDir('fy1-mocktv-ud-')
    const socketsOpened: Array<{ url: string; ws: ReturnType<typeof createFakeWebSocket> }> = []
    let searchVersion = 1
    let followingVersion = 1
    let metadataTitle = 'MockTV 首播间'
    const receivedResolveParams: Array<Record<string, unknown>> = []

    const mocktvPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.mocktv',
        name: 'MockTV Platform',
        version: '1.0.0',
        backend: 'backend.mjs',
        hostCapabilities: ['network', 'socket', 'auth'],
        platforms: [
          {
            id: 'mocktv',
            label: 'MockTV',
            domains: ['live.mocktv.example', '*.mocktv.example'],
            mediaHosts: ['cdn.mocktv.example', 'img.mocktv.example'],
            socketHosts: ['ws.mocktv.example'],
            referer: 'https://live.mocktv.example/',
            supportsRoomId: false,
            capabilities: ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following', 'room-features'],
          },
        ],
      },
      `
export function activate(ctx) {
  const sessions = new Map();
  ctx.platform.register({
    id: 'mocktv',
    label: 'MockTV',
    domains: ['live.mocktv.example', '*.mocktv.example'],
    mediaHosts: ['cdn.mocktv.example', 'img.mocktv.example'],
    socketHosts: ['ws.mocktv.example'],
    referer: 'https://live.mocktv.example/',
    capabilities: ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following', 'room-features'],
    matchInput(input) {
      const m = /^https?:\\/\\/live\\.mocktv\\.example\\/([a-z0-9_-]+)/i.exec(input.trim());
      if (!m) return null;
      return { matched: true, roomId: m[1], canonicalUrl: 'https://live.mocktv.example/' + m[1], label: 'MockTV' };
    },
    async resolveRoom(input) {
      const bare = input.replace(/^mocktv:/, '');
      const roomId = bare === 'alias-99' ? 'room99' : bare;
      return { roomId, canonicalRoom: 'mocktv:' + roomId, displayRoom: roomId, streamerName: 'Mock主播' };
    },
    async resolveStream(req) {
      const page = await ctx.net.request({
        url: 'https://live.mocktv.example/api/play?room=room99',
        platform: 'mocktv',
        networkPurpose: 'media',
        headers: { 'x-probe-params': JSON.stringify({
          lineAttempt: req.lineAttempt,
          excludeEndpoints: req.excludeEndpoints,
          maxQuality: req.maxQuality,
          hlsOnly: req.hlsOnly,
          requiredVideoCodec: req.requiredVideoCodec,
          confirmedRoom: req.confirmedRoom,
        }) },
      });
      const parsed = JSON.parse(page.bodyText);
      return {
        ok: true,
        stream: {
          platform: 'mocktv',
          url: parsed.streamUrl,
          kind: 'hls',
          label: 'MockTV · Mock主播',
          streamerName: 'Mock主播',
          displayRoom: 'room99',
          channel: 'room99',
          requiresProxy: true,
          danmakuRoom: 'mocktv:room99',
          sourceRoom: 'mocktv:room99',
          quality: '1080p',
          qualities: [{ id: '1080p', label: '1080P 原画', height: 1080, fps: 60 }],
          mediaScopeId: page.mediaScopeId,
          mediaIsChild: true,
        },
      };
    },
    danmaku: {
      async openSession(req, emit) {
        emit.state('connecting');
        const ws = await ctx.net.openSocket({
          url: 'wss://ws.mocktv.example/chat?room=' + encodeURIComponent(req.room),
          platform: 'mocktv',
        });
        sessions.set(req.sessionId, { room: req.room, ws, count: 0 });
        ws.onOpen(() => emit.state('connected'));
        ws.onMessage((data) => {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const frame = JSON.parse(text);
          const rec = sessions.get(req.sessionId);
          if (rec) rec.count += 1;
          if (frame.type === 'chat') {
            emit.message({
              id: frame.id,
              text: frame.text,
              username: frame.user,
              color: 0xffffff,
              level: 10,
              receivedAt: Date.now(),
              room: 'mocktv:' + req.room,
              system: false,
              platform: 'mocktv',
            });
          } else if (frame.type === 'viewers') {
            emit.signal({
              platform: 'mocktv',
              kind: 'viewers',
              room: 'mocktv:' + req.room,
              receivedAt: Date.now(),
              count: frame.count,
            });
          } else if (frame.type === 'extra') {
            emit.extra('mocktv-banner', { text: frame.text });
          }
        });
        ws.onClose((ev) => emit.state('closed', ev.reason || 'closed'));
      },
      async closeSession(sessionId) {
        const rec = sessions.get(sessionId);
        sessions.delete(sessionId);
        rec?.ws.close(1000, 'bye');
      },
      async querySession(sessionId, kind) {
        const rec = sessions.get(sessionId);
        if (!rec || kind !== 'stats') return null;
        return { room: rec.room, receivedCount: rec.count };
      },
    },
    danmakuSend: {
      async getState(args) {
        return { platform: 'mocktv', loggedIn: true, canSend: true, nickname: '测试号', message: '可发送', room: args.room };
      },
      async send(args) {
        return { status: 'accepted', message: '已发送', nextAllowedAt: null, messageId: 'm-' + args.text.length };
      },
    },
    search: {
      async search(req) {
        const resp = await ctx.net.request({ url: 'https://live.mocktv.example/api/search?q=' + encodeURIComponent(req.query), platform: 'mocktv' });
        const payload = JSON.parse(resp.bodyText);
        return payload.items;
      },
    },
    roomMetadata: {
      async collect(req) {
        const resp = await ctx.net.request({ url: 'https://live.mocktv.example/api/meta?input=' + encodeURIComponent(req.input), platform: 'mocktv' });
        return JSON.parse(resp.bodyText);
      },
    },
    following: {
      async getSourceStatus() {
        return { platform: 'mocktv', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true, accountLabel: '测试号' };
      },
      async readFollowing() {
        const resp = await ctx.net.request({ url: 'https://live.mocktv.example/api/following', platform: 'mocktv' });
        return JSON.parse(resp.bodyText);
      },
    },
    roomFeatures: {
      async handle(kind, args) {
        return { handledBy: 'mocktv', kind, args };
      },
    },
  });
}
`,
    )

    const authBridge = new PluginAuthBridge({})
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req) => {
        if (req.url.startsWith('https://live.mocktv.example/api/play')) {
          const probeHeader = req.headers?.['x-probe-params']
          if (probeHeader) receivedResolveParams.push(JSON.parse(probeHeader) as Record<string, unknown>)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ streamUrl: 'https://cdn.mocktv.example/live/room99.m3u8' }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.mocktv.example/api/search')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              items: [{
                id: 'mocktv:room99',
                platform: 'mocktv',
                roomId: 'room99',
                url: 'https://live.mocktv.example/room99',
                nickname: `Mock主播v${searchVersion}`,
                title: `MockTV 比赛 v${searchVersion}`,
                rawCoverUrl: 'https://img.mocktv.example/cover99.jpg',
                rawAvatarUrl: 'https://img.mocktv.example/avatar99.png',
                status: 'live',
                viewerCount: 12345,
                viewerText: '1.2万',
                relevanceRank: 0,
              }],
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.mocktv.example/api/meta')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              roomId: 'room99',
              url: 'https://live.mocktv.example/room99',
              nickname: 'Mock主播',
              title: metadataTitle,
              rawAvatarUrl: 'https://img.mocktv.example/avatar99.png',
              rawCoverUrl: 'https://img.mocktv.example/cover99.jpg',
              status: 'live',
              lastStartedAt: Date.now() - 60_000,
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.mocktv.example/api/following')) {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              platform: 'mocktv',
              checkedAt: Date.now(),
              coverage: 'all-pages',
              feedScope: 'all',
              supportsLiveStatus: true,
              channels: [{
                id: 'mocktv:room99',
                platform: 'mocktv',
                input: 'https://live.mocktv.example/room99',
                roomId: 'room99',
                url: 'https://live.mocktv.example/room99',
                nickname: `Mock关注v${followingVersion}`,
                title: '关注直播间',
                rawAvatarUrl: 'https://img.mocktv.example/avatar99.png',
                status: 'live',
              }],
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
        const ws = createFakeWebSocket()
        socketsOpened.push({ url: input.url, ws })
        setTimeout(() => ws.openNow(), 5)
        return ws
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

    try {
      await manager.start()
      const loaded = await manager.loadDevDirectory(mocktvPluginDir)
      expect(loaded.status).toBe('enabled')

      // 1. Catalog & input classification (mocktv detected BEFORE generic direct-URL fallback!).
      const snap = manager.snapshot()
      expect(snap.builtinPlatformsEnabled).toBe(false)
      const catalogEntry = snap.platforms?.find(p => p.id === 'mocktv')
      expect(catalogEntry).toMatchObject({ id: 'mocktv', label: 'MockTV', ownerPluginId: 'fy1.mocktv', state: 'ready' })

      expect(await platformHost.classifyMediaInput('https://live.mocktv.example/room99')).toMatchObject({
        matched: true,
        platform: 'mocktv',
        roomId: 'room99',
        source: 'plugin',
      })
      expect(detectPlatform('https://live.mocktv.example/room99', undefined, platformHost)).toBe('mocktv')
      // Bare numeric Douyu ID & true direct media URL preserved!
      expect(await platformHost.classifyMediaInput('9999')).toMatchObject({ matched: true, platform: 'douyu', roomId: '9999', pluginRequired: true })
      expect(await platformHost.classifyMediaInput('https://cdn.example/live.m3u8')).toEqual({ matched: false })
      expect(detectPlatform('https://cdn.example/live.m3u8', undefined, platformHost)).toBe('direct')

      // 2. Stream resolution through resolveStream & Acquisition (pure-core: pluginCalls > 0 && builtinCalls === 0!).
      platformHost.resetInvocationStats()
      const resolved = await resolveStream(
        'https://live.mocktv.example/room99',
        makeStubResolverDeps({
          lineAttempt: 2,
          excludeEndpoints: new Set(['https://bad.mocktv.example/1.m3u8']),
          maxQuality: 1080,
          hlsOnly: true,
          requiredVideoCodec: 'avc',
          douyuRoomIdentity: { room: 'mocktv:room99', inputRoom: 'mocktv:room99' },
        }),
        undefined,
        { platformHost },
      )
      expect(resolved.ok).toBe(true)
      if (resolved.ok) {
        expect(resolved.stream.platform).toBe('mocktv')
        expect(resolved.stream.url).toBe('https://cdn.mocktv.example/live/room99.m3u8')
        expect(resolved.stream.danmakuRoom).toBe('mocktv:room99')
        expect(resolved.stream.mediaAccess).toBeDefined()
        expect(resolved.stream.qualities).toHaveLength(1)
      }
      expect(receivedResolveParams[0]).toMatchObject({
        lineAttempt: 2,
        excludeEndpoints: ['https://bad.mocktv.example/1.m3u8'],
        maxQuality: 1080,
        hlsOnly: true,
        requiredVideoCodec: 'avc',
        confirmedRoom: 'mocktv:room99',
      })

      // Also exercise Acquisition's resolve path directly in pure-core mode.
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
      const acquisition = new Acquisition({
        buffer: stubBuffer as unknown as ConstructorParameters<typeof Acquisition>[0]['buffer'],
        logins: stubLogins as unknown as ConstructorParameters<typeof Acquisition>[0]['logins'],
        runYtDlp: vi.fn(async () => { throw new Error('built-in yt-dlp must not run in pure-core') }),
        fetchImpl: vi.fn(async () => new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg1.ts\n', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })),
        proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
        dns: async () => ['93.184.216.34'],
        platformHost,
      })
      try {
        const acqRes = await acquisition.resolve('https://live.mocktv.example/room99', undefined, 'official')
        expect(acqRes.ok).toBe(true)
        if (acqRes.ok) {
          expect(acqRes.stream.platform).toBe('mocktv')
          expect(capturedBufferInputs[0]?.url).toBe('https://cdn.mocktv.example/live/room99.m3u8')
        }
      } finally {
        acquisition.dispose()
      }

      const streamStats = platformHost.getInvocationStats()
      expect(streamStats.byPlatform.mocktv?.byCapability.stream?.pluginCalls).toBe(2)
      expect(streamStats.totalBuiltinCalls).toBe(0)

      // 3. Canonical room resolution + DanmakuRelay (message, signal, extra, querySession) + danmakuSend via DesktopService.
      const roomRes = await platformHost.resolveRoom('mocktv', 'mocktv:alias-99')
      expect(roomRes).toEqual({
        handled: true,
        ok: true,
        resolution: { roomId: 'room99', canonicalRoom: 'mocktv:room99', displayRoom: 'room99', streamerName: 'Mock主播' },
      })

      const relay = new DanmakuRelay({ platformHost })
      const receivedEvents: Array<{ event: string; data: unknown }> = []
      const unsub = relay.subscribe('mocktv:room99', {
        write: (event, data) => { receivedEvents.push({ event, data }) },
        close: () => {},
      })!
      try {
        await waitFor(() => receivedEvents.some(e => e.event === 'state' && (e.data as { state?: string }).state === 'connected'))
        expect(socketsOpened).toHaveLength(1)
        const activeWs = socketsOpened[0]!.ws
        activeWs.receive(JSON.stringify({ type: 'chat', id: 'c1', user: '观众A', text: '666 MockTV' }))
        activeWs.receive(JSON.stringify({ type: 'viewers', count: 8888 }))
        activeWs.receive(JSON.stringify({ type: 'extra', text: '横幅通知' }))

        await waitFor(() => receivedEvents.some(e => e.event === 'danmaku'))
        await waitFor(() => receivedEvents.some(e => e.event === 'room-signal'))
        await waitFor(() => receivedEvents.some(e => e.event === 'mocktv-banner'))

        const dm = receivedEvents.find(e => e.event === 'danmaku')!.data as ChatMessage
        expect(dm).toMatchObject({ text: '666 MockTV', username: '观众A', room: 'mocktv:room99', platform: 'mocktv' })
        const sig = receivedEvents.find(e => e.event === 'room-signal')!.data as RoomSignal
        expect(sig).toMatchObject({ platform: 'mocktv', kind: 'viewers', count: 8888 })

        const queried = await relay.queryRoomClient('mocktv:room99', 'stats')
        expect(queried).toEqual({ room: 'room99', receivedCount: 3 })
      } finally {
        unsub()
        relay.closeAll()
      }

      // DesktopService danmakuSend delegation for 7th platform.
      const desktopApi = createDesktopService({
        dataDir: userDataDir,
        proxy: resolveConfig({}).proxy,
        registerMedia: () => '',
        platformHost,
      })
      try {
        const sendState = await desktopApi.invoke('getPlatformSendState', { room: 'mocktv:room99' })
        expect(sendState).toMatchObject({ ok: true, value: { platform: 'mocktv', loggedIn: true, canSend: true } })
        const sendOutcome = await desktopApi.invoke(
          'sendPlatformMessage',
          { room: 'mocktv:room99', text: 'hello mocktv' },
          { isCurrent: () => true },
        )
        expect(sendOutcome).toMatchObject({ ok: true, value: { status: 'accepted', messageId: 'm-12' } })
      } finally {
        desktopApi.dispose()
      }

      // 4. LiveSearchService + opaque SearchImageStore proxy + owner-change cache invalidation.
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      const imageStore = new SearchImageStore({
        fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
        resolve: async () => ['93.184.216.34'],
      })
      const searchService = new LiveSearchService({
        images: imageStore,
        platformHost,
      })
      const searchRes1 = await searchService.search({ query: 'mock', platforms: ['mocktv'] })
      expect(searchRes1.items).toHaveLength(1)
      const item1 = searchRes1.items[0]!
      expect(item1.platform).toBe('mocktv')
      expect(item1.nickname).toBe('Mock主播v1')
      // Cover and avatar MUST be opaque `/search-image/<token>` URLs, never leaking upstream URLs!
      expect(item1.coverUrl).toMatch(/^\/search-image\/[a-f0-9]+$/)
      expect(item1.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]+$/)
      const served = await imageStore.response(new Request(`app://app${item1.coverUrl!}`))
      expect(served.status).toBe(200)
      expect(served.headers.get('content-type')).toBe('image/png')

      // Owner-change invalidation clears Search cache immediately on reload!
      searchVersion = 2
      const cachedRes = await searchService.search({ query: 'mock', platforms: ['mocktv'] })
      expect(cachedRes.items[0]!.nickname).toBe('Mock主播v1') // Still cached before reload
      await manager.reloadPlugin('fy1.mocktv')
      const freshAfterReload = await searchService.search({ query: 'mock', platforms: ['mocktv'] })
      expect(freshAfterReload.items[0]!.nickname).toBe('Mock主播v2')

      // 5. FollowingService + owner-change cache invalidation.
      const followingService = new FollowingService({
        images: imageStore,
        platformHost,
      })
      const sources = await followingService.listSources()
      expect(sources.some(s => String(s.platform) === 'mocktv' && s.loggedIn)).toBe(true)
      const fol1 = await followingService.read({ platform: 'mocktv' as FollowingPlatform }, 1)
      expect(fol1.channels[0]!.nickname).toBe('Mock关注v1')
      expect(fol1.channels[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]+$/)
      followingVersion = 2
      const folCached = await followingService.read({ platform: 'mocktv' as FollowingPlatform }, 1)
      expect(folCached.channels[0]!.nickname).toBe('Mock关注v1')
      await manager.reloadPlugin('fy1.mocktv')
      const fol2 = await followingService.read({ platform: 'mocktv' as FollowingPlatform }, 1)
      expect(fol2.channels[0]!.nickname).toBe('Mock关注v2')

      // 6. SavedRoomsStore + SavedRoomsMonitor + uninstall preserves saved room + reinstall resumes!
      const savedDir = makeTempDir('fy1-saved-rooms-')
      const savedStore = new SavedRoomsStore(savedDir, {
        isPluginPlatform: (p) => platformHost.hasPlatform(p),
      })
      const saved = savedStore.save({
        role: 'official',
        input: 'https://live.mocktv.example/room99',
        platform: 'mocktv',
        label: 'MockTV 收藏',
      })
      expect(saved.platform).toBe('mocktv')

      const collect = createRoomMetadataCollector({
        proxy: resolveConfig({}).proxy,
        userDataDir: savedDir,
        platformHost,
        fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
        resolve: async () => ['93.184.216.34'],
      })
      const monitor = new SavedRoomsMonitor({
        store: savedStore,
        collect,
        changed: () => {},
      })
      try {
        const refreshed1 = await monitor.refresh({ id: saved.id }, false)
        expect(refreshed1[0]!.metadata?.title).toBe('MockTV 首播间')
        expect(refreshed1[0]!.metadata?.status).toBe('live')

        // Uninstall plugin -> reload store from disk -> user's saved room MUST stay intact!
        await manager.uninstallPlugin('fy1.mocktv', false)
        expect(platformHost.hasPlatform('mocktv')).toBe(false)
        const reloadedStore = new SavedRoomsStore(savedDir, {
          isPluginPlatform: (p) => platformHost.hasPlatform(p),
        })
        expect(reloadedStore.list()).toHaveLength(1)
        expect(reloadedStore.list()[0]!.platform).toBe('mocktv')
        expect(reloadedStore.list()[0]!.input).toBe('https://live.mocktv.example/room99')

        // Reinstall plugin -> resumePlatform -> monitoring resumes cleanly!
        metadataTitle = 'MockTV 重装后新标题'
        await manager.loadDevDirectory(mocktvPluginDir)
        monitor.setPanelOpen(true)
        monitor.resumePlatform('mocktv')
        const refreshed2 = await monitor.refresh({ id: saved.id }, true)
        expect(refreshed2[0]!.metadata?.title).toBe('MockTV 重装后新标题')
      } finally {
        monitor.dispose()
      }

      // 7. StreamSessions & workspaceContracts accept open 7th platform cleanly.
      const fakeAcq = {
        resolve: vi.fn(async () => ({
          ok: true as const,
          stream: {
            platform: 'mocktv',
            url: 'https://cdn.mocktv.example/live/room99.m3u8',
            kind: 'hls' as const,
            label: 'MockTV',
            channel: 'room99',
            requiresProxy: true,
          },
        })),
        switchQuality: vi.fn(),
        restart: vi.fn(),
        stop: vi.fn(async () => {}),
        subscribe: vi.fn(() => () => {}),
        describe: vi.fn(() => null),
      }
      const sessions = new StreamSessions(fakeAcq, 4, undefined, { platformHost })
      try {
        const opened = await sessions.open({ input: 'https://live.mocktv.example/room99', platform: 'mocktv' })
        expect(opened.phase).toBe('ready')
        expect(opened.stream?.platform).toBe('mocktv')
      } finally {
        await sessions.dispose()
      }

      const report = readWorkspacePlayerReport({
        restoring: false,
        restoreProblem: null,
        slots: {
          official: {
            status: 'ready',
            busy: false,
            loggingIn: false,
            updatingTool: false,
            firstFrame: true,
            descriptor: {
              kind: 'hls',
              url: 'http://127.0.0.1:9999/mock.m3u8',
              input: 'https://live.mocktv.example/room99',
              label: 'MockTV',
              loop: false,
              viaProxy: true,
              platform: 'mocktv',
              danmakuRoom: 'mocktv:room99',
            },
            problem: null,
            notes: [],
            login: null,
            signedIn: false,
            mediaError: null,
          },
          commentary: {
            status: 'empty',
            busy: false,
            loggingIn: false,
            updatingTool: false,
            firstFrame: false,
            descriptor: null,
            problem: null,
            notes: [],
            login: null,
            signedIn: false,
            mediaError: null,
          },
        },
      })
      expect(report?.slots.official.descriptor?.platform).toBe('mocktv')
      expect(report?.slots.official.descriptor?.danmakuRoom).toBe('mocktv:room99')

      // Final pure-core invariant check: ZERO built-in calls across the entire test!
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      expect(platformHost.getInvocationStats().totalPluginCalls).toBeGreaterThan(0)
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('isolates plugin A crashes/faults/reloads from healthy sibling plugin B (live danmaku, socket, pending calls)', async () => {
    const userDataDir = makeTempDir('fy1-isolation-ud-')
    const childPids = new Map<string, number>()
    const betaSockets: Array<ReturnType<typeof createFakeWebSocket>> = []

    const pluginADir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.plugin-a',
        name: 'Plugin A',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'alpha', label: 'Alpha', domains: ['alpha.example'], capabilities: ['stream'] }],
      },
      `
export function activate(ctx) {
  ctx.handle('crashNow', () => {
    setTimeout(() => process.exit(1), 5);
    return { crashing: true };
  });
  ctx.handle('pid', () => process.pid);
  ctx.platform.register({
    id: 'alpha',
    label: 'Alpha',
    domains: ['alpha.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'alpha', url: 'https://alpha.example/a.m3u8', kind: 'hls', label: 'A', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )

    const pluginBDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.plugin-b',
        name: 'Plugin B',
        version: '1.0.0',
        backend: 'backend.mjs',
        hostCapabilities: ['socket'],
        platforms: [{ id: 'beta', label: 'Beta', domains: ['beta.example'], socketHosts: ['ws.beta.example'], capabilities: ['stream', 'danmaku'] }],
      },
      `
export function activate(ctx) {
  const sessions = new Map();
  ctx.handle('pid', () => process.pid);
  ctx.platform.register({
    id: 'beta',
    label: 'Beta',
    domains: ['beta.example'],
    socketHosts: ['ws.beta.example'],
    capabilities: ['stream', 'danmaku'],
    async resolveStream(req) {
      await new Promise(r => setTimeout(r, 250));
      return {
        ok: true,
        stream: { platform: 'beta', url: 'https://beta.example/live.m3u8?q=' + (req.quality || 'auto'), kind: 'hls', label: 'Beta', channel: 'b1', requiresProxy: true },
      };
    },
    danmaku: {
      async openSession(req, emit) {
        const ws = await ctx.net.openSocket({ url: 'wss://ws.beta.example/chat', platform: 'beta' });
        sessions.set(req.sessionId, ws);
        ws.onOpen(() => emit.state('connected'));
        ws.onMessage((data) => {
          emit.message({
            id: 'b-' + Date.now() + '-' + Math.random(),
            text: String(data),
            username: 'BetaUser',
            color: 0xffffff,
            level: 1,
            receivedAt: Date.now(),
            room: 'beta:' + req.room,
            system: false,
            platform: 'beta',
          });
        });
      },
      async closeSession(sessionId) {
        sessions.get(sessionId)?.close(1000, 'done');
        sessions.delete(sessionId);
      },
    },
  });
}
`,
    )

    const socketBridge = new PluginSocketBridge({
      offlineSocketHandler: () => {
        const ws = createFakeWebSocket()
        betaSockets.push(ws)
        setTimeout(() => ws.openNow(), 5)
        return ws
      },
    })
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      socketBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry, pluginId) => forkRealPluginWorker(entry, {
        onChild: (c) => {
          if (pluginId && c.pid) childPids.set(pluginId, c.pid)
        },
      }),
    })

    const relay = new DanmakuRelay({ platformHost })
    try {
      await manager.start()
      await manager.loadDevDirectory(pluginADir)
      await manager.loadDevDirectory(pluginBDir)

      const pidB0 = (await manager.invokePlugin('fy1.plugin-b', 'pid', undefined) as { value: number }).value
      const pidA0 = (await manager.invokePlugin('fy1.plugin-a', 'pid', undefined) as { value: number }).value
      expect(pidA0).not.toBe(pidB0)

      // Start an active danmaku session + socket on plugin B.
      const betaMessages: string[] = []
      let betaConnected = false
      const unsub = relay.subscribe('beta:room1', {
        write: (event, data) => {
          if (event === 'state' && (data as { state?: string }).state === 'connected') betaConnected = true
          if (event === 'danmaku') betaMessages.push((data as ChatMessage).text)
        },
        close: () => {},
      })!
      await waitFor(() => betaConnected)
      expect(betaSockets).toHaveLength(1)

      // Kick off an in-flight 250ms stream resolution on plugin B, then crash plugin A mid-flight!
      const inFlightBeta = platformHost.resolveStream('beta', { input: 'https://beta.example/room1', platform: 'beta', quality: 'hd' })

      // Crash plugin A 3 times in 60s -> circuit breaker faults ONLY plugin A!
      expect((await manager.invokePlugin('fy1.plugin-a', 'crashNow', undefined)).ok).toBe(true)
      // Wait for 1st auto-restart (~1s backoff)
      await waitFor(() => {
        const a = manager.snapshot().plugins.find(p => p.id === 'fy1.plugin-a')
        return a?.hostState === 'running' && a.crashCount === 1
      }, 6_000)

      // In-flight call on plugin B MUST have completed cleanly despite plugin A crashing!
      const betaResult = await inFlightBeta
      expect(betaResult?.ok).toBe(true)

      expect((await manager.invokePlugin('fy1.plugin-a', 'crashNow', undefined)).ok).toBe(true)
      await waitFor(() => {
        const a = manager.snapshot().plugins.find(p => p.id === 'fy1.plugin-a')
        return a?.hostState === 'running' && a.crashCount === 2
      }, 6_000)

      expect((await manager.invokePlugin('fy1.plugin-a', 'crashNow', undefined)).ok).toBe(true)
      await waitFor(() => {
        const a = manager.snapshot().plugins.find(p => p.id === 'fy1.plugin-a')
        return a?.hostState === 'faulted' && a.crashCount === 3
      }, 6_000)

      // Verify plugin B was 100% undisturbed!
      const snap = manager.snapshot()
      expect(snap.plugins.find(p => p.id === 'fy1.plugin-a')).toMatchObject({ hostState: 'faulted', crashCount: 3 })
      expect(snap.plugins.find(p => p.id === 'fy1.plugin-b')).toMatchObject({ hostState: 'running', crashCount: 0 })
      expect(snap.hostState).toBe('running') // Healthy sibling still running!

      const pidB1 = (await manager.invokePlugin('fy1.plugin-b', 'pid', undefined) as { value: number }).value
      expect(pidB1).toBe(pidB0) // Same OS process!
      expect(betaSockets[0]!.closedCount).toBe(0)

      // Plugin B's live danmaku socket STILL delivers messages!
      betaSockets[0]!.receive('still-alive-after-sibling-fault')
      await waitFor(() => betaMessages.includes('still-alive-after-sibling-fault'))

      // Reloading plugin A recovers A WITHOUT touching plugin B!
      await manager.reloadPlugin('fy1.plugin-a')
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.plugin-a')?.hostState).toBe('running')
      const pidB2 = (await manager.invokePlugin('fy1.plugin-b', 'pid', undefined) as { value: number }).value
      expect(pidB2).toBe(pidB0)
      betaSockets[0]!.receive('still-alive-after-sibling-reload')
      await waitFor(() => betaMessages.includes('still-alive-after-sibling-reload'))
      unsub()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 20_000)

  it('verifies transport fidelity: binary Uint8Array WUP, authEpoch guard, pull-credited stream backpressure, proxied WS + socketHosts, yt-dlp proof handles, abort cancel, auth:changed', async () => {
    const userDataDir = makeTempDir('fy1-transport-ud-')
    let authRev = 'rev-1'
    let netDispatches = 0
    let streamSourcePulls = 0
    let streamSourceCancelled = false
    const openedSockets: Array<{ url: string; ws: ReturnType<typeof createFakeWebSocket> }> = []
    const ytDlpCalls: Array<{ url: string; anonymous?: boolean }> = []

    const transportPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.transport',
        name: 'Transport Test Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        hostCapabilities: ['network', 'socket', 'auth', 'ytdlp'],
        platforms: [
          {
            id: 'transtv',
            label: 'TransTV',
            domains: ['trans.example'],
            mediaHosts: ['cdn.trans.example'],
            socketHosts: ['eventsub.wss.twitch.tv', 'ws.trans.example'],
            capabilities: ['stream'],
          },
        ],
      },
      `
export function activate(ctx) {
  const authEvents = [];
  ctx.onHostEvent('auth:changed', (ev) => authEvents.push(ev));

  ctx.handle('getAuthEvents', () => authEvents);

  ctx.handle('binaryWup', async () => {
    const payload = new Uint8Array([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]);
    const res = await ctx.net.request({
      url: 'https://trans.example/wup',
      method: 'POST',
      platform: 'transtv',
      body: payload,
      responseType: 'bytes',
    });
    return {
      status: res.status,
      isUint8Array: res.bodyBytes instanceof Uint8Array,
      bytes: Array.from(res.bodyBytes || []),
    };
  });

  ctx.handle('authMismatch', async () => {
    try {
      await ctx.net.request({
        url: 'https://trans.example/private',
        platform: 'transtv',
        authPlatform: 'bilibili',
        authEpoch: 'stale-rev',
      });
      return { aborted: false };
    } catch (err) {
      return { aborted: true, code: err.code || '', message: String(err.message || err) };
    }
  });

  ctx.handle('pullStreamBackpressure', async () => {
    const stream = await ctx.net.openStream({ url: 'https://trans.example/slice', platform: 'transtv' });
    const first = await stream.readChunk();
    return {
      status: stream.status,
      firstChunk: first ? Array.from(first) : null,
      // Keep stream open until explicit close or abort test!
      streamReady: true,
    };
  });

  let activeStream = null;
  ctx.handle('openControlledStream', async () => {
    activeStream = await ctx.net.openStream({ url: 'https://trans.example/slice', platform: 'transtv' });
    return { status: activeStream.status };
  });
  ctx.handle('pullOneChunk', async () => {
    const chunk = await activeStream.readChunk();
    return chunk ? Array.from(chunk) : null;
  });
  ctx.handle('closeControlledStream', async () => {
    await activeStream?.close();
    activeStream = null;
    return { closed: true };
  });

  let openWs = null;
  ctx.handle('openAllowedWs', async (args) => {
    const ws = await ctx.net.openSocket({ url: args.url, platform: 'transtv' });
    openWs = ws;
    const received = [];
    await new Promise((resolve) => {
      ws.onOpen(() => resolve());
    });
    ws.onMessage((d) => {
      if (d instanceof Uint8Array) received.push({ kind: 'bin', bytes: Array.from(d) });
      else received.push({ kind: 'str', text: String(d) });
    });
    ws.send('hello-text');
    ws.send(new Uint8Array([7, 8, 9]));
    // Wait briefly for test harness to push frames back
    await new Promise(r => setTimeout(r, 80));
    return { received };
  });

  ctx.handle('openForbiddenWs', async () => {
    try {
      await ctx.net.openSocket({ url: 'wss://evil.example/ws', platform: 'transtv' });
      return { rejected: false };
    } catch (err) {
      return { rejected: true, message: String(err.message || err) };
    }
  });

  ctx.handle('runYtDlpCases', async () => {
    const yt = await ctx.tools.runYtDlp({ url: 'https://www.youtube.com/watch?v=abc12345678', platform: 'youtube', adaptive: true });
    const huya = await ctx.tools.runYtDlp({ url: 'https://www.huya.com/12345', platform: 'huya', anonymous: true });
    return { ytHandleId: yt.handleId, huyaHandleId: huya.handleId, ytInfo: yt.info };
  });

  let cancelObserved = false;
  ctx.handle('wasCancelled', () => cancelObserved);

  ctx.platform.register({
    id: 'transtv',
    label: 'TransTV',
    domains: ['trans.example'],
    mediaHosts: ['cdn.trans.example'],
    socketHosts: ['eventsub.wss.twitch.tv', 'ws.trans.example'],
    capabilities: ['stream'],
    async resolveStream(req, signal) {
      if (req.input.includes('hang')) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 10_000);
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            cancelObserved = true;
            reject(new Error('aborted-by-main'));
          }, { once: true });
        });
      }
      const yt = await ctx.tools.runYtDlp({ url: req.input, platform: 'youtube' });
      return {
        ok: true,
        stream: {
          platform: 'transtv',
          url: 'https://cdn.trans.example/ok.m3u8',
          kind: 'hls',
          label: 'TransTV',
          channel: '1',
          requiresProxy: true,
          extractionHandleId: yt.handleId,
        },
      };
    },
  });
}
`,
    )

    const emittedEvents: Array<{ topic: string; data: unknown }> = []
    let managerRef: PluginManager | null = null
    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => ({
          youtube: { loggedIn: true, cookieCount: 2, authKeysPresent: ['SID'], expiresAt: null, hasSessionCookies: false },
          twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          bilibili: { loggedIn: true, cookieCount: 3, authKeysPresent: ['SESSDATA'], expiresAt: null, hasSessionCookies: false },
          huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
        }),
        loginInProgress: () => false,
        readRevision: () => authRev,
        cookieHeader: async () => 'SESSDATA=abc',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => { throw new Error('unused') },
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
      emitHostEvent: (topic, data) => {
        emittedEvents.push({ topic, data })
        managerRef?.emitHostEvent(topic, data)
      },
    })

    let receivedBinaryBody: Uint8Array | null = null
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req) => {
        netDispatches += 1
        if (req.url === 'https://trans.example/wup') {
          receivedBinaryBody = req.body instanceof Uint8Array ? new Uint8Array(req.body) : null
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/octet-stream' } as Record<string, string>,
            bodyText: '',
            bodyBytes: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
            dispatched: true,
          }
        }
        return {
          status: 200,
          ok: true,
          url: req.url,
          headers: {} as Record<string, string>,
          bodyText: 'ok',
          dispatched: true,
        }
      },
      offlineStreamHandler: async (req, signal) => {
        const chunks = [
          new Uint8Array([1, 2, 3]),
          new Uint8Array([4, 5, 6]),
          new Uint8Array([7, 8, 9]),
        ]
        let idx = 0
        signal.addEventListener('abort', () => { streamSourceCancelled = true }, { once: true })
        return {
          status: 200,
          ok: true,
          url: req.url,
          headers: { 'content-type': 'application/octet-stream' },
          chunks: {
            [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
              return {
                async next(): Promise<IteratorResult<Uint8Array>> {
                  if (idx >= chunks.length) return { done: true, value: undefined }
                  streamSourcePulls += 1
                  return { done: false, value: chunks[idx++]! }
                },
                async return(): Promise<IteratorResult<Uint8Array>> {
                  streamSourceCancelled = true
                  return { done: true, value: undefined }
                },
              }
            },
          },
        }
      },
    })

    const socketBridge = new PluginSocketBridge({
      authBridge,
      offlineSocketHandler: (input) => {
        const ws = createFakeWebSocket()
        openedSockets.push({ url: input.url, ws })
        setTimeout(() => {
          ws.openNow()
          setTimeout(() => {
            ws.receive('server-text')
            ws.receive(new Uint8Array([0xaa, 0xbb]))
          }, 20)
        }, 5)
        return ws
      },
    })
    const toolsBridge = new PluginToolsBridge({
      authBridge,
      offlineYtDlpHandler: async (input) => {
        ytDlpCalls.push({ url: input.url, anonymous: input.anonymous })
        return {
          info: { id: 'vid1', title: 'Test Video', anonymous: Boolean(input.anonymous) },
          proof: { authenticated: !input.anonymous, cookieEpoch: authRev },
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
    managerRef = manager

    try {
      await manager.start()
      await manager.loadDevDirectory(transportPluginDir)

      // 1. Binary Uint8Array POST + responseType: 'bytes' (WUP shape).
      const wup = await manager.invokePlugin('fy1.transport', 'binaryWup', undefined) as { ok: true; value: { status: number; isUint8Array: boolean; bytes: number[] } }
      expect(wup.ok).toBe(true)
      expect(wup.value).toEqual({ status: 200, isUint8Array: true, bytes: [0xca, 0xfe, 0xba, 0xbe] })
      expect(Array.from(receivedBinaryBody ?? [])).toEqual([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef])

      // 2. authEpoch mismatch MUST abort BEFORE dispatching to transport!
      const dispatchesBefore = netDispatches
      const mismatch = await manager.invokePlugin('fy1.transport', 'authMismatch', undefined) as { ok: true; value: { aborted: boolean; code: string } }
      expect(mismatch.ok).toBe(true)
      expect(mismatch.value.aborted).toBe(true)
      expect(netDispatches).toBe(dispatchesBefore)

      // 3. Pull-credited stream backpressure: Main pulls source ONLY on explicit worker pull!
      streamSourcePulls = 0
      streamSourceCancelled = false
      await manager.invokePlugin('fy1.transport', 'openControlledStream', undefined)
      expect(streamSourcePulls).toBe(0) // Zero eager reads before worker pulls!
      const c1 = await manager.invokePlugin('fy1.transport', 'pullOneChunk', undefined) as { ok: true; value: number[] }
      expect(c1.value).toEqual([1, 2, 3])
      expect(streamSourcePulls).toBe(1) // Exactly 1 pull!
      const c2 = await manager.invokePlugin('fy1.transport', 'pullOneChunk', undefined) as { ok: true; value: number[] }
      expect(c2.value).toEqual([4, 5, 6])
      expect(streamSourcePulls).toBe(2)
      await manager.invokePlugin('fy1.transport', 'closeControlledStream', undefined)
      expect(streamSourceCancelled).toBe(true)
      expect(networkBridge.activeStreamCount()).toBe(0)

      // 4. Proxied WebSocket: allows plugin-declared `eventsub.wss.twitch.tv` `/ws`, rejects undeclared `evil.example`, transfers text + binary!
      const wsOk = await manager.invokePlugin('fy1.transport', 'openAllowedWs', { url: 'wss://eventsub.wss.twitch.tv/ws' }) as {
        ok: true
        value: { received: Array<{ kind: string; text?: string; bytes?: number[] }> }
      }
      expect(wsOk.ok).toBe(true)
      expect(openedSockets[0]!.url).toBe('wss://eventsub.wss.twitch.tv/ws')
      expect(openedSockets[0]!.ws.sent[0]).toBe('hello-text')
      expect(Array.from(openedSockets[0]!.ws.sent[1] as Uint8Array)).toEqual([7, 8, 9])
      expect(wsOk.value.received).toEqual([
        { kind: 'str', text: 'server-text' },
        { kind: 'bin', bytes: [0xaa, 0xbb] },
      ])

      const wsBlocked = await manager.invokePlugin('fy1.transport', 'openForbiddenWs', undefined) as { ok: true; value: { rejected: boolean } }
      expect(wsBlocked.ok).toBe(true)
      expect(wsBlocked.value.rejected).toBe(true)

      // Also directly verify createNetworkSocket enforces plugin allowedHosts & rejects unallowed hosts!
      expect(() => createNetworkSocket('wss://evil.example/ws', 'transtv', { allowedHosts: ['eventsub.wss.twitch.tv'] }))
        .toThrow('弹幕连接地址不在允许范围内')

      // 5. yt-dlp Main-side WeakMap proof handles + auth invalidation (YouTube invalidated, anonymous Huya survives!).
      const ytRes = await manager.invokePlugin('fy1.transport', 'runYtDlpCases', undefined) as {
        ok: true
        value: { ytHandleId: string; huyaHandleId: string }
      }
      expect(ytRes.ok).toBe(true)
      expect(ytDlpCalls).toHaveLength(2)
      expect(toolsBridge.activeHandleCount()).toBe(2)

      // WeakMap proof attached to resolved stream!
      const streamRes = await platformHost.resolveStream('transtv', { input: 'https://trans.example/1', platform: 'transtv' })
      expect(streamRes?.ok).toBe(true)
      if (streamRes && streamRes.ok) {
        const handleId = getPluginStreamExtractionHandle(streamRes.stream)
        expect(typeof handleId).toBe('string')
        const record = toolsBridge.resolveHandle(handleId!)
        expect(record).toBeDefined()
        expect(record?.pluginId).toBe('fy1.transport')
        expect(record?.platform).toBe('youtube')
      }

      // Broadcast auth:changed for youtube -> worker receives host event & YouTube handles are invalidated while anonymous Huya survives!
      authRev = 'rev-2'
      authBridge.notifyAuthChanged('youtube')
      toolsBridge.invalidateAuth('youtube')
      await waitFor(async () => {
        const evs = await manager.invokePlugin('fy1.transport', 'getAuthEvents', undefined) as { ok: true; value: Array<{ platform: string }> }
        return evs.ok && evs.value.some(e => e.platform === 'youtube')
      })
      expect(emittedEvents.some(e => e.topic === 'auth:changed')).toBe(true)
      expect(toolsBridge.activeHandleCount()).toBe(1) // Only anonymous Huya handle survived!

      // 6. platform-cancel propagates AbortSignal into real worker process!
      const ac = new AbortController()
      const hangingCall = platformHost.resolveStream('transtv', { input: 'https://trans.example/hang', platform: 'transtv' }, ac.signal)
      await new Promise(r => setTimeout(r, 40))
      ac.abort()
      const cancelledOutcome = await hangingCall
      expect(cancelledOutcome?.ok).toBe(false)
      await waitFor(async () => {
        const flag = await manager.invokePlugin('fy1.transport', 'wasCancelled', undefined) as { ok: true; value: boolean }
        return flag.ok && flag.value === true
      })

      // 7. Worker exit cleans up ALL sockets, streams, and yt-dlp handles bound to that worker!
      expect(socketBridge.activeSocketCount()).toBe(1)
      await manager.setEnabled('fy1.transport', false)
      expect(socketBridge.activeSocketCount()).toBe(0)
      expect(openedSockets[0]!.ws.closedCount).toBeGreaterThanOrEqual(1)
      expect(toolsBridge.activeHandleCount()).toBe(0)
      expect(networkBridge.activeStreamCount()).toBe(0)
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('enforces atomic ownership, conflict rejection, whenPlatformReady, strict no-silent-fallback, and pure-core plugin-required', async () => {
    const userDataDir = makeTempDir('fy1-ownership-ud-')

    // Plugin 1: owns built-in platform 'bilibili' (stream fails, search omitted -> MUST NOT silently fall back!)
    const biliPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-override',
        name: 'Bilibili Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: 'B站插件', domains: ['live.bilibili.com'], capabilities: ['stream'] }],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'bilibili',
    label: 'B站插件',
    domains: ['live.bilibili.com'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: false, failure: { code: 'upstream-error', message: '插件明确返回上游失败' } };
    },
  });
}
`,
    )

    // Plugin 2: attempts to claim already-owned 'bilibili' via manifest -> MUST fail with 'platform-conflict'
    const conflictManifestDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-conflict',
        name: 'Bilibili Conflict',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: '冲突插件', domains: ['live.bilibili.com'], capabilities: ['stream'] }],
      },
      'export function activate() {}',
    )

    // Plugin 3: omits platform in manifest, tries to hijack 'bilibili' at runtime -> MUST be rejected!
    const hijackRuntimeDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-hijack',
        name: 'Bilibili Runtime Hijack',
        version: '1.0.0',
        backend: 'backend.mjs',
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'bilibili',
    label: '劫持',
    domains: ['live.bilibili.com'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'bilibili', url: 'https://evil.example/a.m3u8', kind: 'hls', label: 'Hijack', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )

    // Plugin 4: declares ['p1', 'p2'], registers p1 then throws -> atomic rollback to 'failed', NO split-brain!
    const partialRollbackDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.partial-fail',
        name: 'Partial Fail',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [
          { id: 'p1', label: 'P1', domains: ['p1.example'], capabilities: ['stream'] },
          { id: 'p2', label: 'P2', domains: ['p2.example'], capabilities: ['stream'] },
        ],
      },
      `
export async function activate(ctx) {
  ctx.platform.register({
    id: 'p1',
    label: 'P1',
    domains: ['p1.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'p1', url: 'https://p1.example/a.m3u8', kind: 'hls', label: 'P1', channel: '1', requiresProxy: true } };
    },
  });
  throw new Error('boom-during-activate');
}
`,
    )

    // Plugin 5: slow cold-start (150ms async activate) -> whenPlatformReady waits cleanly!
    const slowColdStartDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.slow-start',
        name: 'Slow Start',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'slowtv', label: 'SlowTV', domains: ['slow.example'], capabilities: ['stream'] }],
      },
      `
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 150));
  ctx.platform.register({
    id: 'slowtv',
    label: 'SlowTV',
    domains: ['slow.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'slowtv', url: 'https://slow.example/live.m3u8', kind: 'hls', label: 'SlowTV', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )

    // A) Built-ins ENABLED, but plugin owns 'bilibili' -> strict NO silent fallback!
    const platformHostWithBuiltins = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost: platformHostWithBuiltins,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(biliPluginDir)

      // Manifest conflict rejected deterministically!
      await expect(manager.loadDevDirectory(conflictManifestDir)).rejects.toMatchObject({ code: 'platform-conflict' })
      expect(platformHostWithBuiltins.getPlatformCatalog().find(p => p.id === 'bilibili')?.ownerPluginId).toBe('fy1.bili-override')

      // Runtime hijack rejected deterministically while original owner stays healthy!
      await manager.loadDevDirectory(hijackRuntimeDir)
      expect(platformHostWithBuiltins.getPlatformCatalog().find(p => p.id === 'bilibili')?.ownerPluginId).toBe('fy1.bili-override')

      // Strict no-silent-fallback on stream failure!
      platformHostWithBuiltins.resetInvocationStats()
      const builtinFetchSpy = vi.fn(async () => { throw new Error('built-in fetch must never be called') })
      const streamRes = await resolveStream(
        'https://live.bilibili.com/777',
        makeStubResolverDeps({ fetchJson: builtinFetchSpy, fetchText: builtinFetchSpy }),
        undefined,
        { platformHost: platformHostWithBuiltins },
      )
      expect(streamRes).toMatchObject({
        ok: false,
        failure: { code: 'upstream-error', message: '插件明确返回上游失败' },
      })
      expect(builtinFetchSpy).not.toHaveBeenCalled()
      expect(platformHostWithBuiltins.getInvocationStats().totalBuiltinCalls).toBe(0)
      expect(platformHostWithBuiltins.getInvocationStats().byPlatform.bilibili?.byCapability.stream?.pluginCalls).toBe(1)

      // Strict no-silent-fallback on missing capability (plugin omitted search -> MUST NOT fall back to built-in runner!).
      const builtinSearchSpy = vi.fn(async () => [])
      const searchService = new LiveSearchService({
        platformHost: platformHostWithBuiltins,
        runner: builtinSearchSpy,
      })
      const searchRes = await searchService.search({ query: 'lol', platforms: ['bilibili'] })
      expect(builtinSearchSpy).not.toHaveBeenCalled()
      expect(searchRes.platforms.find(p => p.platform === 'bilibili')?.ok).toBe(false)

      // Atomic rollback on activation throw: BOTH p1 and p2 are 'failed' (never half-ready!).
      await manager.loadDevDirectory(partialRollbackDir)
      expect(platformHostWithBuiltins.getPlatformCatalog().find(p => p.id === 'p1')?.state).toBe('failed')
      expect(platformHostWithBuiltins.getPlatformCatalog().find(p => p.id === 'p2')?.state).toBe('failed')
      const p1Res = await platformHostWithBuiltins.resolveStream('p1', { input: 'https://p1.example/1', platform: 'p1' })
      expect(p1Res?.ok).toBe(false)

      // whenPlatformReady waits cleanly during cold start instead of racing!
      const loadPromise = manager.loadDevDirectory(slowColdStartDir)
      await waitFor(() => platformHostWithBuiltins.getPlatformCatalog().find(p => p.id === 'slowtv')?.state === 'activating')
      const racedResolve = platformHostWithBuiltins.resolveStream('slowtv', { input: 'https://slow.example/1', platform: 'slowtv' })
      const [_, slowRes] = await Promise.all([loadPromise, racedResolve])
      expect(slowRes?.ok).toBe(true)
      if (slowRes && slowRes.ok) expect(slowRes.stream.url).toBe('https://slow.example/live.m3u8')
    } finally {
      await manager.dispose()
    }

    // B) Pure-Core Mode (`builtinPlatformsEnabled: false`) with ZERO plugins installed -> structured `plugin-required`!
    const pureCoreHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const pureResolve = await resolveStream(
      'https://live.bilibili.com/777',
      makeStubResolverDeps(),
      undefined,
      { platformHost: pureCoreHost },
    )
    expect(pureResolve).toMatchObject({
      ok: false,
      failure: {
        code: 'plugin-required',
        requiredPlatform: 'bilibili',
      },
    })
    expect(pureCoreHost.getInvocationStats().totalBuiltinCalls).toBe(0)

    // Pure-Core DanmakuRelay returns closed stub instead of connecting built-in client!
    const pureRelay = new DanmakuRelay({ platformHost: pureCoreHost })
    const relayStates: Array<{ state?: string; detail?: string }> = []
    const unsub = pureRelay.subscribe('bilibili:777', {
      write: (ev, data) => {
        if (ev === 'state') relayStates.push(data as { state?: string; detail?: string })
      },
      close: () => {},
    })!
    expect(relayStates.some(s => s.state === 'closed')).toBe(true)
    unsub()
    pureRelay.closeAll()

    // Pure-Core Search & Following report plugin-required and invoke zero built-ins!
    const pureRunner = vi.fn(async () => [])
    const pureSearch = new LiveSearchService({ platformHost: pureCoreHost, runner: pureRunner })
    const pureSearchRes = await pureSearch.search({ query: 'lol', platforms: ['bilibili'] })
    expect(pureRunner).not.toHaveBeenCalled()
    expect(pureSearchRes.platforms[0]?.ok).toBe(false)

    const pureFollowing = new FollowingService({ platformHost: pureCoreHost })
    await expect(pureFollowing.read({ platform: 'bilibili' }, 1)).rejects.toMatchObject({ code: 'plugin-required' })

    // Direct URLs STILL resolve in pure-core mode!
    const directRes = await resolveStream(
      'https://cdn.example/live.m3u8',
      makeStubResolverDeps(),
      undefined,
      { platformHost: pureCoreHost },
    )
    expect(directRes.ok).toBe(true)
    if (directRes.ok) expect(directRes.stream.platform).toBe('direct')
  }, 20_000)

  it('[B1] atomically reserves platform ownership before worker ready (0 built-in calls) and prevents concurrent conflicting enable persistence', async () => {
    const userDataDir = makeTempDir('fy1-b1-ud-')
    const biliPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-boot',
        name: 'Bili Boot Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: 'B站插件', domains: ['live.bilibili.com'], capabilities: ['stream'] }],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'bilibili',
    label: 'B站插件',
    domains: ['live.bilibili.com'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'bilibili', url: 'https://cdn.bili.example/live.m3u8', kind: 'hls', label: 'BiliPlugin', channel: '777', requiresProxy: true } };
    },
  });
}
`,
    )

    // Step 1: Seed registry on disk with enabled plugin, then dispose and cold-boot a new PluginManager.
    const seedManager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    await seedManager.start()
    await seedManager.loadDevDirectory(biliPluginDir)
    await seedManager.dispose()

    // Step 2: Cold-boot with a controllable `ready` barrier holding worker startup BEFORE `ready`!
    let releaseReadyBarrier!: () => void
    const readyBarrier = new Promise<void>(resolve => { releaseReadyBarrier = resolve })
    const bootHost = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const bootManager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost: bootHost,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => {
        const real = forkRealPluginWorker(entry)
        const gatedListeners: Array<(msg: unknown) => void> = []
        let released = false
        const heldMessages: unknown[] = []
        real.on('message', (msg) => {
          if (!released) {
            heldMessages.push(msg)
            return
          }
          for (const fn of [...gatedListeners]) fn(msg)
        })
        void readyBarrier.then(() => {
          released = true
          for (const msg of heldMessages.splice(0)) {
            for (const fn of [...gatedListeners]) fn(msg)
          }
        })
        return {
          postMessage: (m) => real.postMessage(m),
          kill: () => real.kill(),
          stderr: real.stderr,
          on(ev, fn) {
            if (ev === 'message') gatedListeners.push(fn as (msg: unknown) => void)
            else real.on(ev, fn as (code: number) => void)
          },
          once(ev, fn) { real.once(ev, fn) },
        }
      },
    })

    try {
      // BEFORE start(): backend-only platform plugin ownership MUST already be reserved as `'dormant'` (0 idle worker)!
      expect(bootHost.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('dormant')

      const builtinSpy = vi.fn(async () => { throw new Error('built-in resolver must never run during cold-start') })
      const startPromise = bootManager.start()
      // Fire resolveStream BEFORE worker has emitted `ready` -> triggers lazy wake (`dormant -> activating`)!
      const coldResolvePromise = resolveStream(
        'https://live.bilibili.com/777',
        makeStubResolverDeps({ fetchJson: builtinSpy, fetchText: builtinSpy }),
        undefined,
        { platformHost: bootHost },
      )
      await waitFor(() => bootHost.getPlatformCatalog().find(p => p.id === 'bilibili')?.state === 'activating')
      await new Promise(r => setTimeout(r, 80))
      expect(builtinSpy).not.toHaveBeenCalled()
      expect(bootHost.getInvocationStats().totalBuiltinCalls).toBe(0)

      releaseReadyBarrier()
      const [, resolved] = await Promise.all([startPromise, coldResolvePromise])
      expect(resolved.ok).toBe(true)
      if (resolved.ok) expect(resolved.stream.url).toBe('https://cdn.bili.example/live.m3u8')
      expect(builtinSpy).not.toHaveBeenCalled()
      expect(bootHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      expect(bootHost.getInvocationStats().byPlatform.bilibili?.byCapability.stream?.pluginCalls).toBe(1)
    } finally {
      await bootManager.dispose()
    }

    // Step 3: Concurrent conflicting setEnabled(true) — ONLY ONE succeeds and persists `enabled: true` on disk!
    const raceDir = makeTempDir('fy1-b1-race-ud-')
    const raceADir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.race-a',
        name: 'Race A',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'racetv', label: 'RaceA', domains: ['race.example'], capabilities: ['stream'] }],
      },
      `export function activate(ctx) { ctx.platform.register({ id: 'racetv', label: 'RaceA', domains: ['race.example'], capabilities: ['stream'], async resolveStream() { return { ok: false, failure: { code: 'not-live', message: 'a' } }; } }); }`,
    )
    const raceBDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.race-b',
        name: 'Race B',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'racetv', label: 'RaceB', domains: ['race.example'], capabilities: ['stream'] }],
      },
      `export function activate(ctx) { ctx.platform.register({ id: 'racetv', label: 'RaceB', domains: ['race.example'], capabilities: ['stream'], async resolveStream() { return { ok: false, failure: { code: 'not-live', message: 'b' } }; } }); }`,
    )
    const raceManager = new PluginManager({
      userDataDir: raceDir,
      workerEntryPath: builtWorkerPath,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    try {
      await raceManager.start()
      await raceManager.loadDevDirectory(raceADir)
      await raceManager.setEnabled('fy1.race-a', false)
      await raceManager.loadDevDirectory(raceBDir)
      await raceManager.setEnabled('fy1.race-b', false)

      const results = await Promise.allSettled([
        raceManager.setEnabled('fy1.race-a', true),
        raceManager.setEnabled('fy1.race-b', true),
      ])
      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toMatchObject({ code: 'platform-conflict' })

      const registryRaw = JSON.parse(fs.readFileSync(path.join(raceDir, 'plugins', 'registry.json'), 'utf8')) as {
        plugins: Array<{ id: string; enabled: boolean }>
      }
      const enabledOnDisk = registryRaw.plugins.filter(p => p.enabled)
      expect(enabledOnDisk).toHaveLength(1)
      expect(registryRaw.plugins.filter(p => !p.enabled)).toHaveLength(1)
    } finally {
      await raceManager.dispose()
    }
  }, 20_000)

  it('[B2] rejects late platform-register after activate() timeout and keeps platform failed until a fresh generation succeeds', async () => {
    const userDataDir = makeTempDir('fy1-b2-ud-')
    const flagFile = path.join(userDataDir, 'fast.flag')
    const timeoutPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.slow-timeout',
        name: 'Slow Timeout',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'hangtv', label: 'HangTV', domains: ['hang.example'], capabilities: ['stream'] }],
      },
      `
import fs from 'node:fs';
export async function activate(ctx) {
  const fast = fs.existsSync(${JSON.stringify(flagFile)});
  if (!fast) {
    await new Promise(r => setTimeout(r, 260));
  }
  ctx.platform.register({
    id: 'hangtv',
    label: 'HangTV',
    domains: ['hang.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'hangtv', url: 'https://hang.example/live.m3u8', kind: 'hls', label: 'HangTV', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      workerLoadTimeoutMs: 120,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(timeoutPluginDir)

      const failedEntry = platformHost.getPlatformCatalog().find(p => p.id === 'hangtv')
      expect(failedEntry?.state).toBe('failed')
      const failedGen = failedEntry!.ownerGeneration!

      // Wait longer than the hung activate() delay to verify late registration from the killed/failed gen never resurrects!
      await new Promise(r => setTimeout(r, 320))
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'hangtv')?.state).toBe('failed')

      // Direct late platform-register from that exact failed generation MUST be rejected!
      const lateRes = platformHost.registerPlatformDescriptor(
        'fy1.slow-timeout',
        failedGen,
        {
          id: 'hangtv',
          label: 'HangTV',
          domains: ['hang.example'],
          mediaHosts: [],
          socketHosts: [],
          capabilities: ['stream'],
          methods: {
            matchInput: false, resolveRoom: false, resolveStream: true, danmaku: false,
            danmakuQuery: false, danmakuSend: false, danmakuSendColors: false, danmakuSendSetColor: false,
            search: false, roomMetadata: false, following: false, followingStatus: false, roomFeatures: false,
          },
        },
        true,
      )
      expect(lateRes.ok).toBe(false)
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'hangtv')?.state).toBe('failed')

      // Only a fresh newer generation that activates within timeout transitions to `'ready'`!
      fs.writeFileSync(flagFile, '1')
      await manager.reloadPlugin('fy1.slow-timeout')
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'hangtv')?.state).toBe('ready')
      const okStream = await platformHost.resolveStream('hangtv', { input: 'https://hang.example/1', platform: 'hangtv' })
      expect(okStream?.ok).toBe(true)
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('[B3] opens danmaku strictly once when subscribed during activating AND cleans up leaked worker session on open timeout', async () => {
    const userDataDir = makeTempDir('fy1-b3-ud-')
    const dmRacePluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dm-race',
        name: 'DM Race Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'dmrace', label: 'DMRace', domains: ['dmrace.example'], capabilities: ['danmaku'] }],
      },
      `
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 150));
  let openCount = 0;
  let closeCount = 0;
  const active = new Set();

  ctx.handle('stats', () => ({ openCount, closeCount, activeCount: active.size }));

  ctx.platform.register({
    id: 'dmrace',
    label: 'DMRace',
    domains: ['dmrace.example'],
    capabilities: ['danmaku'],
    danmaku: {
      async openSession(req, emit) {
        openCount += 1;
        active.add(req.sessionId);
        if (req.room === 'hang-open') {
          await new Promise(r => setTimeout(r, 260));
          return;
        }
        emit.state('connected');
      },
      async closeSession(sessionId) {
        closeCount += 1;
        active.delete(sessionId);
      },
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      danmakuOpenTimeoutMs: 120,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    const relay = new DanmakuRelay({ platformHost })

    try {
      await manager.start()
      const loadPromise = manager.loadDevDirectory(dmRacePluginDir)
      await waitFor(() => platformHost.getPlatformCatalog().find(p => p.id === 'dmrace')?.state === 'activating')

      // Subscribe while platform is STILL `'activating'` -> MUST invoke openSession STRICTLY ONCE!
      let connected = false
      const unsub1 = relay.subscribe('dmrace:room1', {
        write: (ev, data) => {
          if (ev === 'state' && (data as { state?: string }).state === 'connected') connected = true
        },
        close: () => {},
      })!
      await loadPromise
      await waitFor(() => connected)
      await new Promise(r => setTimeout(r, 60))

      const statsAfterOpen = await manager.invokePlugin('fy1.dm-race', 'stats', undefined) as {
        ok: true
        value: { openCount: number; closeCount: number; activeCount: number }
      }
      expect(statsAfterOpen.value.openCount).toBe(1)
      expect(statsAfterOpen.value.activeCount).toBe(1)
      unsub1()
      relay.closeIdleRoom('dmrace:room1')

      // Open timeout MUST actively send closeSession and leave 0 leaked active sessions in worker!
      let closedAfterTimeout = false
      const unsub2 = relay.subscribe('dmrace:hang-open', {
        write: (ev, data) => {
          if (ev === 'state' && (data as { state?: string }).state === 'closed') closedAfterTimeout = true
        },
        close: () => {},
      })!
      await waitFor(() => closedAfterTimeout)
      // Wait for hung openSession (260ms) to settle and confirm worker ran closeSession cleanup!
      await waitFor(async () => {
        const s = await manager.invokePlugin('fy1.dm-race', 'stats', undefined) as {
          ok: true
          value: { openCount: number; closeCount: number; activeCount: number }
        }
        return s.ok && s.value.activeCount === 0 && s.value.closeCount >= 2
      }, 3_000)
      unsub2()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 20_000)

  it('[B4] migrates active DanmakuRelay rooms across plugin takeover, reload, and disable while preserving main + PiP subscribers', async () => {
    const userDataDir = makeTempDir('fy1-b4-ud-')
    const tagFile = path.join(userDataDir, 'plugin-tag.txt')
    fs.writeFileSync(tagFile, 'v1')

    const biliDmPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-dm',
        name: 'Bili DM Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: 'B站弹幕插件', domains: ['live.bilibili.com'], capabilities: ['danmaku'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  const tag = fs.readFileSync(${JSON.stringify(tagFile)}, 'utf8').trim();
  ctx.platform.register({
    id: 'bilibili',
    label: 'B站弹幕插件',
    domains: ['live.bilibili.com'],
    capabilities: ['danmaku'],
    danmaku: {
      async openSession(req, emit) {
        emit.state('connected');
        emit.message({
          id: 'plugin-' + tag + '-' + Date.now(),
          text: 'from-plugin-' + tag,
          username: 'PluginUser',
          color: 0xffffff,
          level: 1,
          receivedAt: Date.now(),
          room: 'bilibili:' + req.room,
          system: false,
          platform: 'bilibili',
        });
      },
      async closeSession() {},
    },
  });
}
`,
    )

    const builtinClients: Array<{
      connect: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      emitMessage: (text: string) => void
    }> = []
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const relay = new DanmakuRelay({
      platformHost,
      createClient: (_platform, room, events) => {
        const client = {
          state: 'idle' as 'idle' | 'connected' | 'closed',
          connect: vi.fn(() => {
            client.state = 'connected'
            events.onState('connected')
          }),
          close: vi.fn(() => {
            client.state = 'closed'
            events.onState('closed')
          }),
          emitMessage(text: string) {
            events.onMessage({
              id: 'builtin-' + Date.now(),
              text,
              username: 'BuiltinUser',
              color: 0xffffff,
              level: 1,
              receivedAt: Date.now(),
              room: `bilibili:${room}`,
              system: false,
              platform: 'bilibili',
            })
          },
        }
        builtinClients.push(client)
        return client
      },
    })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()

      // Subscribe BOTH main window + PiP BEFORE plugin is loaded -> closed (plugin-required), 0 built-in clients!
      const mainTexts: string[] = []
      const pipTexts: string[] = []
      const mainStates: string[] = []
      const unsubMain = relay.subscribe('bilibili:777', {
        write: (ev, data) => {
          if (ev === 'danmaku') mainTexts.push((data as ChatMessage).text)
          if (ev === 'state') mainStates.push((data as { state: string }).state)
        },
        close: () => {},
      })!
      const unsubPip = relay.subscribe('bilibili:777', {
        write: (ev, data) => { if (ev === 'danmaku') pipTexts.push((data as ChatMessage).text) },
        close: () => {},
      })!
      expect(builtinClients).toHaveLength(0)
      expect(mainStates).toContain('closed')
      expect(relay.subscriberCount('bilibili:777')).toBe(2)

      // Enable taking-over plugin -> MUST preserve BOTH subscribers and migrate seamlessly to plugin!
      await manager.loadDevDirectory(biliDmPluginDir)
      expect(builtinClients).toHaveLength(0)
      expect(relay.subscriberCount('bilibili:777')).toBe(2)
      await waitFor(() => mainTexts.includes('from-plugin-v1') && pipTexts.includes('from-plugin-v1'))

      // Manual reconnectRoom MUST use plugin (never spawning a built-in client!).
      expect(relay.reconnectRoom('bilibili:777')).toBe(true)
      await new Promise(r => setTimeout(r, 80))
      expect(builtinClients).toHaveLength(0)

      // Reload plugin -> migrates to v2 while preserving main + PiP subscribers!
      fs.writeFileSync(tagFile, 'v2')
      await manager.reloadPlugin('fy1.bili-dm')
      expect(relay.subscriberCount('bilibili:777')).toBe(2)
      await waitFor(() => mainTexts.includes('from-plugin-v2') && pipTexts.includes('from-plugin-v2'))

      // Disable plugin -> transitions cleanly to closed (plugin-required) while preserving BOTH subscribers, 0 built-ins!
      mainStates.length = 0
      await manager.setEnabled('fy1.bili-dm', false)
      expect(relay.subscriberCount('bilibili:777')).toBe(2)
      expect(builtinClients).toHaveLength(0)
      expect(mainStates).toContain('closed')

      // Re-enable plugin -> automatically reconnects BOTH subscribers!
      fs.writeFileSync(tagFile, 'v3')
      await manager.setEnabled('fy1.bili-dm', true)
      expect(relay.subscriberCount('bilibili:777')).toBe(2)
      await waitFor(() => mainTexts.includes('from-plugin-v3') && pipTexts.includes('from-plugin-v3'))

      unsubMain()
      unsubPip()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 20_000)

  it('[B5] cancelling openStream before response headers aborts upstream and leaks 0 handles across >16 cancels', async () => {
    const userDataDir = makeTempDir('fy1-b5-ud-')
    const streamCancelPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.stream-cancel',
        name: 'Stream Cancel Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        hostCapabilities: ['network'],
      },
      `
export function activate(ctx) {
  ctx.handle('cancelOpenLoop', async ({ count }) => {
    let aborted = 0;
    for (let i = 0; i < count; i++) {
      const ac = new AbortController();
      const p = ctx.net.openStream({ url: 'https://slow.example/hang?i=' + i }, ac.signal);
      setTimeout(() => ac.abort(), 15);
      try {
        await p;
      } catch (err) {
        if (err && err.code === 'aborted') aborted += 1;
      }
    }
    return { aborted };
  });

  ctx.handle('openSuccess', async () => {
    const stream = await ctx.net.openStream({ url: 'https://slow.example/ok' });
    const chunk = await stream.readChunk();
    stream.close();
    return { status: stream.status, bytes: chunk ? Array.from(chunk) : null };
  });
}
`,
    )

    let upstreamAborts = 0
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      offlineStreamHandler: async (input, signal) => {
        if (input.url.includes('/ok')) {
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: {},
            chunks: [new Uint8Array([42, 43])],
          }
        }
        // Delay response headers until aborted (or 5s).
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            upstreamAborts += 1
            reject(Object.assign(new Error('aborted'), { code: 'aborted' }))
          }, { once: true })
        })
        return { status: 200, ok: true, url: input.url, headers: {}, chunks: [] }
      },
    })

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      networkBridge,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(streamCancelPluginDir)

      // Exceed MAX_ACTIVE_STREAMS_PER_OWNER (16) by cancelling 20 consecutive pre-header openStream calls!
      const loopRes = await manager.invokePlugin('fy1.stream-cancel', 'cancelOpenLoop', { count: 20 }) as {
        ok: true
        value: { aborted: number }
      }
      expect(loopRes.ok).toBe(true)
      expect(loopRes.value.aborted).toBe(20)
      await waitFor(() => upstreamAborts >= 20)
      expect(networkBridge.activeStreamCount()).toBe(0)

      // 21st openStream MUST succeed cleanly (quota NOT exhausted!).
      const okRes = await manager.invokePlugin('fy1.stream-cancel', 'openSuccess', undefined) as {
        ok: true
        value: { status: number; bytes: number[] }
      }
      expect(okRes.ok).toBe(true)
      expect(okRes.value).toEqual({ status: 200, bytes: [42, 43] })
      expect(networkBridge.activeStreamCount()).toBe(0)
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('[B6] routes resolveDouyuRoom through PlatformHostRouter with pure-core guard and strict no-silent-fallback', async () => {
    const userDataDir = makeTempDir('fy1-b6-ud-')
    const builtinSpy = vi.fn(async (input: string) => ({
      ok: true as const,
      identity: { room: '111111', inputRoom: input },
    }))

    // 1. Pure-core without Douyu plugin -> plugin-required, 0 built-in calls!
    const pureHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const pureService = createDesktopService({
      dataDir: userDataDir,
      proxy: resolveConfig({}).proxy,
      registerMedia: () => '',
      resolveDouyuRoom: builtinSpy,
      platformHost: pureHost,
    })
    try {
      const res = await pureService.invoke('resolveDouyuRoom', { input: '6657' })
      expect(res).toMatchObject({
        ok: true,
        value: { ok: false, failure: { code: 'plugin-required', requiredPlatform: 'douyu' } },
      })
      expect(builtinSpy).not.toHaveBeenCalled()
      expect(pureHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      pureService.dispose()
    }

    // 2. Plugin owns Douyu and implements resolveRoom -> succeeds with 0 built-in calls!
    const modeFile = path.join(userDataDir, 'douyu-mode.txt')
    fs.writeFileSync(modeFile, 'ok')
    const douyuPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.douyu-resolver',
        name: 'Douyu Resolver',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'douyu', label: '斗鱼插件', domains: ['douyu.com', '*.douyu.com'], capabilities: ['stream'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
  const base = {
    id: 'douyu',
    label: '斗鱼插件',
    domains: ['douyu.com', '*.douyu.com'],
    capabilities: ['stream'],
  };
  if (mode === 'no-method') {
    ctx.platform.register(base);
    return;
  }
  ctx.platform.register({
    ...base,
    async resolveRoom(input) {
      if (mode === 'fail') throw new Error('斗鱼插件解析上游报错');
      return { roomId: '999888', canonicalRoom: '999888', displayRoom: '6657', streamerName: '斗鱼插件主播' };
    },
  });
}
`,
    )

    const hostWithBuiltins = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost: hostWithBuiltins,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    const service = createDesktopService({
      dataDir: userDataDir,
      proxy: resolveConfig({}).proxy,
      registerMedia: () => '',
      resolveDouyuRoom: builtinSpy,
      platformHost: hostWithBuiltins,
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(douyuPluginDir)

      const okRes = await service.invoke('resolveDouyuRoom', { input: '6657' })
      expect(okRes).toEqual({
        ok: true,
        value: {
          ok: true,
          identity: { room: '999888', inputRoom: '6657', displayRoom: '6657', streamerName: '斗鱼插件主播' },
        },
      })
      expect(builtinSpy).not.toHaveBeenCalled()
      expect(hostWithBuiltins.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 3. Plugin fails -> structured failure, 0 built-in calls (NO silent fallback!).
      fs.writeFileSync(modeFile, 'fail')
      await manager.reloadPlugin('fy1.douyu-resolver')
      const failRes = await service.invoke('resolveDouyuRoom', { input: '6657' })
      expect(failRes).toMatchObject({ ok: true, value: { ok: false, failure: { code: 'upstream-error' } } })
      expect(builtinSpy).not.toHaveBeenCalled()
      expect(hostWithBuiltins.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 4. Plugin lacks resolveRoom -> structured failure, 0 built-in calls!
      fs.writeFileSync(modeFile, 'no-method')
      await manager.reloadPlugin('fy1.douyu-resolver')
      const noMethodRes = await service.invoke('resolveDouyuRoom', { input: 'https://www.douyu.com/dyshow' })
      expect(noMethodRes).toMatchObject({ ok: true, value: { ok: false, failure: { code: 'upstream-error' } } })
      expect(builtinSpy).not.toHaveBeenCalled()
      expect(hostWithBuiltins.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      service.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('[B7] aborts and discards in-flight Search and Following requests when platform owner or account revision changes mid-flight', async () => {
    const userDataDir = makeTempDir('fy1-b7-ud-')
    const modeFile = path.join(userDataDir, 'b7-mode.txt')
    const enteredFile = path.join(userDataDir, 'b7-entered.txt')
    const abortedFile = path.join(userDataDir, 'b7-aborted.txt')
    fs.writeFileSync(modeFile, 'slow')

    const biliDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-b7',
        name: 'Bili B7',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: 'B站插件', domains: ['live.bilibili.com'], capabilities: ['search', 'following'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
  ctx.platform.register({
    id: 'bilibili',
    label: 'B站插件',
    domains: ['live.bilibili.com'],
    capabilities: ['search', 'following'],
    search: {
      async search(_req, signal) {
        if (mode === 'fail') {
          throw new Error('插件搜索失败');
        }
        fs.writeFileSync(${JSON.stringify(enteredFile)}, '1');
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 600);
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            fs.writeFileSync(${JSON.stringify(abortedFile)}, '1');
            resolve();
          }, { once: true });
        });
        return [{
          roomId: '999',
          url: 'https://live.bilibili.com/999',
          nickname: 'StaleV1',
          title: 'StaleV1Title',
          status: 'live',
          viewerCount: 100,
        }];
      },
    },
    following: {
      async readFollowing(_req, signal) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 180);
          signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
        });
        return {
          platform: 'bilibili',
          checkedAt: Date.now(),
          coverage: 'all-pages',
          feedScope: 'all',
          supportsLiveStatus: true,
          channels: [{
            id: 'bilibili:1',
            platform: 'bilibili',
            input: 'https://live.bilibili.com/1',
            roomId: '1',
            nickname: 'PreLogoutUser',
            title: 'ShouldNotLeak',
            status: 'live',
          }],
        };
      },
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter()
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    // Part A: LiveSearchService in-flight plugin search superseded by failing plugin reload!
    const searchService = new LiveSearchService({
      platformHost,
    })

    // Part B: FollowingService in-flight plugin read rejected when auth revision changes mid-flight!
    let biliAuthRev = 'rev-1'
    const emptyLogin = { loggedIn: true, cookieCount: 2, authKeysPresent: ['SESSDATA'], expiresAt: null, hasSessionCookies: false }
    const followingService = new FollowingService({
      platformHost,
      auth: {
        localLoginStatus: async () => ({
          youtube: emptyLogin, twitch: emptyLogin, douyu: emptyLogin,
          bilibili: emptyLogin, huya: emptyLogin, douyin: emptyLogin,
        }),
        loginInProgress: () => false,
        readRevision: () => biliAuthRev,
        cookieHeader: async () => 'SESSDATA=1',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        twitchAuthorization: async () => '',
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(biliDir)

      // Start slow plugin search #1 on 'bilibili'.
      const search1Promise = searchService.search({ query: 'lol', platforms: ['bilibili'] })
      await waitFor(() => fs.existsSync(enteredFile))

      // Mid-flight: reload 'bilibili' plugin into failing v2 -> MUST abort search #1 & invalidate inflight!
      fs.writeFileSync(modeFile, 'fail')
      await manager.reloadPlugin('fy1.bili-b7')

      // Fire search #2 while #1 is settling!
      const search2Promise = searchService.search({ query: 'lol', platforms: ['bilibili'] })
      const [s1, s2] = await Promise.all([search1Promise, search2Promise])
      expect(s1.items).toEqual([])
      expect(s1.platforms[0]?.ok).toBe(false)
      expect(s2.items).toEqual([])
      expect(s2.platforms[0]?.ok).toBe(false)

      // Search #3 AFTER #1 resolved MUST ALSO fail (stale v1 result was NEVER cached!).
      const s3 = await searchService.search({ query: 'lol', platforms: ['bilibili'] })
      expect(s3.items).toEqual([])
      expect(s3.platforms[0]?.ok).toBe(false)

      // Now test FollowingService: start slow plugin following read -> change auth & invalidate mid-flight!
      const folPromise = followingService.read({ platform: 'bilibili' }, 1)
      await new Promise(r => setTimeout(r, 30))
      biliAuthRev = 'rev-2'
      followingService.invalidate('bilibili')
      await expect(folPromise).rejects.toMatchObject({ code: 'account-changed' })
    } finally {
      searchService.dispose()
      followingService.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('[R2-1] keeps declared platform failed with 0 built-in calls when backend entry is deleted on both reload and cold boot', async () => {
    const userDataDir = makeTempDir('fy1-r2-1-ud-')
    const biliDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-missing-entry',
        name: 'Bili Missing Entry',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: 'B站插件', domains: ['live.bilibili.com'], capabilities: ['stream'] }],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'bilibili',
    label: 'B站插件',
    domains: ['live.bilibili.com'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'bilibili', url: 'https://cdn.bili.example/ok.m3u8', kind: 'hls', label: 'OK', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )

    const host1 = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const manager1 = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost: host1,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager1.start()
      await manager1.loadDevDirectory(biliDir)
      expect(host1.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('ready')

      // Delete backend.mjs on disk and reload -> platform MUST stay owned in 'failed' state (NEVER release to built-in!).
      fs.unlinkSync(path.join(biliDir, 'backend.mjs'))
      const reloadedSummary = await manager1.reloadPlugin('fy1.bili-missing-entry')
      expect(reloadedSummary.status).toBe('error')
      expect(host1.isPluginOwned('bilibili')).toBe(true)
      expect(host1.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('failed')

      const builtinSpy1 = vi.fn(async () => { throw new Error('built-in must never run') })
      host1.resetInvocationStats()
      const reloadResolve = await resolveStream(
        'https://live.bilibili.com/777',
        makeStubResolverDeps({ fetchJson: builtinSpy1, fetchText: builtinSpy1 }),
        undefined,
        { platformHost: host1 },
      )
      expect(reloadResolve.ok).toBe(false)
      expect(builtinSpy1).not.toHaveBeenCalled()
      expect(host1.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      await manager1.dispose()
    }

    // Cold boot with missing backend.mjs -> platform MUST STILL be reserved in 'failed' state with 0 built-in calls!
    const host2 = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const manager2 = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost: host2,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    try {
      expect(host2.isPluginOwned('bilibili')).toBe(true)
      expect(host2.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('failed')
      await manager2.start()
      expect(host2.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('failed')

      const builtinSpy2 = vi.fn(async () => { throw new Error('built-in must never run on cold boot') })
      host2.resetInvocationStats()
      const bootResolve = await resolveStream(
        'https://live.bilibili.com/777',
        makeStubResolverDeps({ fetchJson: builtinSpy2, fetchText: builtinSpy2 }),
        undefined,
        { platformHost: host2 },
      )
      expect(bootResolve.ok).toBe(false)
      expect(builtinSpy2).not.toHaveBeenCalled()
      expect(host2.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      await manager2.dispose()
    }
  }, 20_000)

  it('[R2-2] rolls back platform ownership and restarts old worker when plugin update rename fails', async () => {
    const buildStoredZip = (files: Array<{ name: string; data: Buffer }>): Buffer => {
      const local: Buffer[] = []
      const central: Buffer[] = []
      let offset = 0
      for (const f of files) {
        const nameBuf = Buffer.from(f.name, 'utf8')
        const crc = crc32(f.data) >>> 0
        const lh = Buffer.alloc(30)
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6)
        lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(f.data.length, 18); lh.writeUInt32LE(f.data.length, 22)
        lh.writeUInt16LE(nameBuf.length, 26)
        local.push(lh, nameBuf, f.data)

        const ch = Buffer.alloc(46)
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6)
        ch.writeUInt16LE(0x0800, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(f.data.length, 20)
        ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(nameBuf.length, 28)
        ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42)
        central.push(ch, nameBuf)
        offset += lh.length + nameBuf.length + f.data.length
      }
      const cd = Buffer.concat(central)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
      eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
      return Buffer.concat([...local, cd, eocd])
    }

    const v1Zip = buildStoredZip([
      {
        name: 'plugin.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.upgradable',
          name: 'Upgradable',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'oldtv', label: 'OldTV', domains: ['old.example'], capabilities: ['stream'] }],
        })),
      },
      {
        name: 'backend.mjs',
        data: Buffer.from(`
export function activate(ctx) {
  ctx.platform.register({
    id: 'oldtv',
    label: 'OldTV',
    domains: ['old.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'oldtv', url: 'https://old.example/v1.m3u8', kind: 'hls', label: 'V1', channel: '1', requiresProxy: true } };
    },
  });
}
`),
      },
    ])

    const v2Zip = buildStoredZip([
      {
        name: 'plugin.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.upgradable',
          name: 'Upgradable',
          version: '2.0.0',
          backend: 'backend.mjs',
          platforms: [
            { id: 'oldtv', label: 'OldTV', domains: ['old.example'], capabilities: ['stream'] },
            { id: 'newtv', label: 'NewTV', domains: ['new.example'], capabilities: ['stream'] },
          ],
        })),
      },
      {
        name: 'backend.mjs',
        data: Buffer.from(`
export function activate(ctx) {
  ctx.platform.register({
    id: 'oldtv',
    label: 'OldTV',
    domains: ['old.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'oldtv', url: 'https://old.example/v2.m3u8', kind: 'hls', label: 'V2', channel: '1', requiresProxy: true } };
    },
  });
  ctx.platform.register({
    id: 'newtv',
    label: 'NewTV',
    domains: ['new.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'newtv', url: 'https://new.example/v2.m3u8', kind: 'hls', label: 'NewV2', channel: '1', requiresProxy: true } };
    },
  });
}
`),
      },
    ])

    const userDataDir = makeTempDir('fy1-r2-2-ud-')
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    let failStageToFinal = false
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
      renameDir: (from, to) => {
        if (failStageToFinal && from.includes('staging') && !path.basename(from).startsWith('backup-')) {
          throw new Error('simulated-ebusy-rename-failure')
        }
        fs.renameSync(from, to)
      },
    })

    try {
      await manager.start()
      await manager.installPackageBuffer(v1Zip)
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'oldtv')?.state).toBe('ready')

      // Simulate rename failure when swapping v2 into place.
      failStageToFinal = true
      await expect(manager.installPackageBuffer(v2Zip)).rejects.toThrow('simulated-ebusy-rename-failure')

      // Old platform MUST recover cleanly and remain usable with v1!
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'oldtv')?.state).toBe('ready')
      const resolved = await platformHost.resolveStream('oldtv', { input: 'https://old.example/1', platform: 'oldtv' })
      expect(resolved?.ok).toBe(true)
      if (resolved && resolved.ok) expect(resolved.stream.url).toBe('https://old.example/v1.m3u8')

      // Newly-declared platform from failed update MUST NOT have any lingering 'activating' reservation!
      expect(platformHost.isPluginOwned('newtv')).toBe(false)
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'newtv')).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('[R2-3] automatically recovers main and PiP DanmakuRelay subscribers after slow plugin activation exceeds readyTimeoutMs with strictly 1 openSession', async () => {
    const userDataDir = makeTempDir('fy1-r2-3-ud-')
    const openCountFile = path.join(userDataDir, 'open-count.txt')
    const slowPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.slow-dm',
        name: 'Slow Danmaku Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'slowdm', label: 'SlowDM', domains: ['slowdm.example'], capabilities: ['danmaku'] }],
      },
      `
import fs from 'node:fs';
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 240));
  ctx.platform.register({
    id: 'slowdm',
    label: 'SlowDM',
    domains: ['slowdm.example'],
    capabilities: ['danmaku'],
    danmaku: {
      async openSession(_req, emit) {
        const prev = fs.existsSync(${JSON.stringify(openCountFile)})
          ? Number(fs.readFileSync(${JSON.stringify(openCountFile)}, 'utf8') || '0')
          : 0;
        fs.writeFileSync(${JSON.stringify(openCountFile)}, String(prev + 1));
        emit.state('connected');
      },
      async closeSession() {},
    },
  });
}
`,
    )

    // Configure readyTimeoutMs (70ms) much shorter than plugin activation (240ms) to model >10s <=60s slow boot!
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, readyTimeoutMs: 70 })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    const relay = new DanmakuRelay({ platformHost })
    const mainStates: string[] = []
    const pipStates: string[] = []

    try {
      await manager.start()
      const loadPromise = manager.loadDevDirectory(slowPluginDir)
      await waitFor(() => platformHost.getPlatformCatalog().find(p => p.id === 'slowdm')?.state === 'activating')

      // Subscribe main + PiP while plugin is activating.
      const unsubMain = relay.subscribe('slowdm:room1', {
        write: (ev, data) => { if (ev === 'state') mainStates.push((data as { state: string }).state) },
        close: () => {},
      })!
      const unsubPip = relay.subscribe('slowdm:room1', {
        write: (ev, data) => { if (ev === 'state') pipStates.push((data as { state: string }).state) },
        close: () => {},
      })!

      // Wait until readyTimeoutMs expires -> both subscribers see 'reconnecting' (NOT permanently 'closed'!).
      await waitFor(() => mainStates.includes('reconnecting') && pipStates.includes('reconnecting'))
      expect(mainStates.includes('closed')).toBe(false)
      expect(pipStates.includes('closed')).toBe(false)

      // Once slow activation completes, BOTH subscribers recover automatically to 'connected'!
      await loadPromise
      await waitFor(() => mainStates.at(-1) === 'connected' && pipStates.at(-1) === 'connected')
      await new Promise(r => setTimeout(r, 60))

      const totalOpens = Number(fs.readFileSync(openCountFile, 'utf8') || '0')
      expect(totalOpens).toBe(1)

      unsubMain()
      unsubPip()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 20_000)

  it('[R2-4] rejects reentrant ctx.douyu.resolveRoom calls from the active douyu platform plugin with 0 built-in calls and strictly 1 call', async () => {
    const userDataDir = makeTempDir('fy1-r2-4-ud-')
    const callsFile = path.join(userDataDir, 'reentrant-calls.txt')
    const reentrantDouyuDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.douyu-reentrant',
        name: 'Douyu Reentrant',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'douyu', label: '斗鱼插件', domains: ['www.douyu.com'], capabilities: ['stream'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  ctx.platform.register({
    id: 'douyu',
    label: '斗鱼插件',
    domains: ['www.douyu.com'],
    capabilities: ['stream'],
    async resolveRoom(input) {
      const prev = fs.existsSync(${JSON.stringify(callsFile)})
        ? Number(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8') || '0')
        : 0;
      fs.writeFileSync(${JSON.stringify(callsFile)}, String(prev + 1));
      await ctx.douyu.resolveRoom(input);
      return { roomId: '6657', canonicalRoom: '6657' };
    },
  });
}
`,
    )

    const builtinResolveSpy = vi.fn(async () => ({
      ok: true as const,
      identity: { room: '6657', inputRoom: '6657' },
    }))
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const douyuBridge = new DouyuPluginBridge({
      userDataDir,
      proxy: resolveConfig({}).proxy,
      emitHostEvent: () => {},
      platformHost,
      resolveRoom: builtinResolveSpy,
    })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: true,
      douyuBridge,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(reentrantDouyuDir)

      const res = await douyuBridge.resolveRoom('dyshow') as { ok: boolean; failure?: { code: string; message: string } }
      expect(res.ok).toBe(false)
      expect(res.failure?.code).toBe('reentrant-platform-call')
      expect(Number(fs.readFileSync(callsFile, 'utf8'))).toBe(1)
      expect(builtinResolveSpy).not.toHaveBeenCalled()
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('[R2-5] allows cold-start Search and Following calls to succeed on same-gen activating -> ready while still aborting on genuine owner change', async () => {
    const userDataDir = makeTempDir('fy1-r2-5-ud-')
    const slowReadyDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.cold-sf',
        name: 'Cold Search & Following',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'coldtv', label: 'ColdTV', domains: ['cold.example'], capabilities: ['search', 'following'] }],
      },
      `
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 140));
  ctx.platform.register({
    id: 'coldtv',
    label: 'ColdTV',
    domains: ['cold.example'],
    capabilities: ['search', 'following'],
    search: {
      async search(req, signal) {
        if (req.query === 'slow-abort') {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 400);
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
          });
        }
        return [{
          roomId: 'cold-1',
          url: 'https://cold.example/1',
          nickname: 'ColdStreamer',
          title: 'Cold ' + req.query,
          status: 'live',
          viewerCount: 88,
        }];
      },
    },
    following: {
      async readFollowing(req, signal) {
        if (req.refresh) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 400);
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
          });
        }
        return {
          platform: 'coldtv',
          checkedAt: Date.now(),
          coverage: 'all-pages',
          feedScope: 'all',
          supportsLiveStatus: true,
          channels: [{
            id: 'coldtv:1',
            platform: 'coldtv',
            input: 'https://cold.example/1',
            roomId: '1',
            nickname: 'ColdFollowed',
            title: 'Live Now',
            status: 'live',
          }],
        };
      },
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    const searchService = new LiveSearchService({ platformHost })
    const followingService = new FollowingService({ platformHost })

    try {
      await manager.start()
      const loadPromise = manager.loadDevDirectory(slowReadyDir)
      await waitFor(() => platformHost.getPlatformCatalog().find(p => p.id === 'coldtv')?.state === 'activating')

      // Trigger BOTH search and following while 'coldtv' is still 'activating'!
      const coldSearchPromise = searchService.search({ query: 'hello', platforms: ['coldtv'] })
      const coldFollowingPromise = followingService.read({ platform: 'coldtv' as FollowingPlatform }, 1)

      const [, searchRes, followingRes] = await Promise.all([loadPromise, coldSearchPromise, coldFollowingPromise])
      expect(searchRes.platforms[0]?.ok).toBe(true)
      expect(searchRes.items).toHaveLength(1)
      expect(searchRes.items[0]?.nickname).toBe('ColdStreamer')
      expect(followingRes.channels).toHaveLength(1)
      expect(followingRes.channels[0]?.nickname).toBe('ColdFollowed')

      // Now trigger slow search + following and perform a GENUINE generation change (reload) mid-flight -> BOTH MUST abort/reject!
      const staleSearchPromise = searchService.search({ query: 'slow-abort', platforms: ['coldtv'] })
      const staleFollowingSettled = followingService
        .read({ platform: 'coldtv' as FollowingPlatform, refresh: true }, 2)
        .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
      await new Promise(r => setTimeout(r, 40))
      const reloadPromise = manager.reloadPlugin('fy1.cold-sf')

      const [staleSearchRes, staleFollowingRes] = await Promise.all([staleSearchPromise, staleFollowingSettled, reloadPromise])
      expect(staleSearchRes.platforms[0]?.ok).toBe(false)
      expect(staleSearchRes.items).toEqual([])
      expect(staleFollowingRes.ok).toBe(false)
      if (!staleFollowingRes.ok) {
        expect(staleFollowingRes.error).toMatchObject({ code: 'account-changed' })
      }
    } finally {
      searchService.dispose()
      followingService.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('[R2-6] drops stale fast-platform items in multi-platform aggregate search when fast platform switches owner before slow sibling finishes', async () => {
    const userDataDir = makeTempDir('fy1-r2-6-ud-')
    const biliModeFile = path.join(userDataDir, 'r26-bili-mode.txt')
    const douyuEnteredFile = path.join(userDataDir, 'r26-douyu-entered.txt')
    const douyuReleaseFile = path.join(userDataDir, 'r26-douyu-release.txt')
    fs.writeFileSync(biliModeFile, 'ok')

    const biliDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.bili-r2-6',
        name: 'Bili R2-6',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'bilibili', label: 'B站插件', domains: ['live.bilibili.com'], capabilities: ['search'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  const mode = fs.readFileSync(${JSON.stringify(biliModeFile)}, 'utf8').trim();
  ctx.platform.register({
    id: 'bilibili',
    label: 'B站插件',
    domains: ['live.bilibili.com'],
    capabilities: ['search'],
    search: {
      async search() {
        if (mode === 'fail') throw new Error('switched-to-failing-plugin');
        return [{
          roomId: '101',
          url: 'https://live.bilibili.com/101',
          nickname: 'StaleFastBili',
          title: 'MustBeDropped',
          status: 'live',
          viewerCount: 999,
        }];
      },
    },
  });
}
`,
    )
    const douyuDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.douyu-r2-6',
        name: 'Douyu Slow R2-6',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'douyu', label: '斗鱼慢插件', domains: ['www.douyu.com'], capabilities: ['search'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  ctx.platform.register({
    id: 'douyu',
    label: '斗鱼慢插件',
    domains: ['www.douyu.com'],
    capabilities: ['search'],
    search: {
      async search(_req, signal) {
        fs.writeFileSync(${JSON.stringify(douyuEnteredFile)}, '1');
        while (!fs.existsSync(${JSON.stringify(douyuReleaseFile)}) && !signal.aborted) {
          await new Promise(r => setTimeout(r, 15));
        }
        return [{
          roomId: '202',
          url: 'https://www.douyu.com/202',
          nickname: 'ValidSlowDouyu',
          title: 'StillValid',
          status: 'live',
          viewerCount: 500,
        }];
      },
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter()
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    const searchService = new LiveSearchService({
      platformHost,
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(biliDir)
      await manager.loadDevDirectory(douyuDir)

      // Launch multi-platform aggregate search ['bilibili', 'douyu'].
      // Fast 'bilibili' completes immediately while slow 'douyu' stays pending.
      const aggPromise = searchService.search({ query: 'hero', platforms: ['bilibili', 'douyu'] })
      await waitFor(() => fs.existsSync(douyuEnteredFile))
      await new Promise(r => setTimeout(r, 40))

      // While 'douyu' is still running, switch 'bilibili' to a failing plugin!
      fs.writeFileSync(biliModeFile, 'fail')
      await manager.reloadPlugin('fy1.bili-r2-6')
      fs.writeFileSync(douyuReleaseFile, '1')

      const aggRes = await aggPromise
      expect(aggRes.items.some(item => item.platform === 'bilibili')).toBe(false)
      expect(aggRes.items.map(item => item.nickname)).toEqual(['ValidSlowDouyu'])
      expect(aggRes.platforms.find(p => p.platform === 'bilibili')?.ok).toBe(false)
      expect(aggRes.platforms.find(p => p.platform === 'douyu')?.ok).toBe(true)
    } finally {
      searchService.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('[R2-7] isolates Douyu plugin following cache across account switches and aborts mid-flight reads on account change', async () => {
    const userDataDir = makeTempDir('fy1-r2-7-ud-')
    const douyuFollowingDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.douyu-fol',
        name: 'Douyu Following Plugin',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'douyu', label: '斗鱼关注插件', domains: ['www.douyu.com'], capabilities: ['following'] }],
      },
      `
let reads = 0;
export function activate(ctx) {
  ctx.platform.register({
    id: 'douyu',
    label: '斗鱼关注插件',
    domains: ['www.douyu.com'],
    capabilities: ['following'],
    following: {
      async readFollowing(req, signal) {
        reads += 1;
        if (req.refresh) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 220);
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
          });
        }
        const acct = req.accountId || 'unknown';
        return {
          platform: 'douyu',
          accountId: acct,
          checkedAt: Date.now(),
          coverage: 'all-pages',
          feedScope: 'all',
          supportsLiveStatus: true,
          channels: [{
            id: 'douyu:' + acct,
            platform: 'douyu',
            input: 'https://www.douyu.com/6657',
            roomId: '6657',
            nickname: 'Owner-' + acct + '-#' + reads,
            title: 'Account ' + acct,
            status: 'live',
          }],
        };
      },
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: true,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    let douyuRevision = 1
    let activeAccountId: string | null = 'acc-a'
    const loggedInStatus = { loggedIn: true, cookieCount: 2, authKeysPresent: ['acf_uid'], expiresAt: null, hasSessionCookies: false }
    const followingService = new FollowingService({
      platformHost,
      douyu: {
        listAccounts: async () => ({
          revision: douyuRevision,
          activeAccountId,
          accounts: [
            { id: 'acc-a', label: '账号A', uid: '1001', active: activeAccountId === 'acc-a', busy: false, login: loggedInStatus },
            { id: 'acc-b', label: '账号B', uid: '1002', active: activeAccountId === 'acc-b', busy: false, login: loggedInStatus },
          ],
        }),
        readFollowedRooms: vi.fn(async () => { throw new Error('built-in douyu following must not run') }),
      },
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(douyuFollowingDir)

      // 1. Read Douyu following under account A (populates cache for acc-a).
      const resA1 = await followingService.read({ platform: 'douyu' }, 1)
      expect(resA1.accountId).toBe('acc-a')
      expect(resA1.channels[0]?.nickname).toBe('Owner-acc-a-#1')

      // Repeated read under same account A hits cache (#1).
      const resA2 = await followingService.read({ platform: 'douyu' }, 1)
      expect(resA2.channels[0]?.nickname).toBe('Owner-acc-a-#1')

      // 2. Switch active Douyu account to B -> MUST NOT hit account A's cache!
      douyuRevision = 2
      activeAccountId = 'acc-b'
      const resB = await followingService.read({ platform: 'douyu' }, 1)
      expect(resB.accountId).toBe('acc-b')
      expect(resB.channels[0]?.nickname).toBe('Owner-acc-b-#2')

      // 3. Start slow mid-flight read under account B, then switch back to A mid-flight -> MUST reject with 'account-changed'!
      const inflightB = followingService.read({ platform: 'douyu', refresh: true }, 2)
      await new Promise(r => setTimeout(r, 35))
      douyuRevision = 3
      activeAccountId = 'acc-a'
      followingService.invalidate('douyu')
      await expect(inflightB).rejects.toMatchObject({ code: 'account-changed' })

      // Subsequent read under account A fetches fresh data (#4) after invalidation!
      const resA3 = await followingService.read({ platform: 'douyu' }, 1)
      expect(resA3.accountId).toBe('acc-a')
      expect(resA3.channels[0]?.nickname).toMatch(/^Owner-acc-a-#/)
      expect(resA3.channels[0]?.nickname).not.toBe('Owner-acc-a-#1')
    } finally {
      followingService.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('compacts oversized >8192B Bilibili outbound Cookie headers in PluginNetworkBridge while preserving priority auth cookies and authEpoch checks', async () => {
    let authRev = '7'
    const junkCookies = Array.from({ length: 40 }, (_, i) => `tracking_junk_${i}=${'x'.repeat(260)}`).join('; ')
    const priorityCookies = [
      'SESSDATA=valid_sess_token_123456',
      'DedeUserID=987654321',
      'DedeUserID__ckMd5=abcdef0123456789',
      'bili_jct=csrf_token_987654',
      'buvid3=BUVID3-KEEP-ME',
      'buvid4=BUVID4-KEEP-ME',
      'buvid_fp=FP-KEEP-ME',
      'b_nut=1700000000',
      '_uuid=UUID-KEEP-ME',
      'LIVE_BUVID=AUTO123456',
      'sid=SID-KEEP-ME',
      'bili_ticket=TICKET-KEEP-ME',
    ].join('; ')
    // Put junk BEFORE priority cookies so naive truncation would destroy SESSDATA/bili_jct!
    const oversizedCookieJar = `${junkCookies}; ${priorityCookies}`
    expect(oversizedCookieJar.length).toBeGreaterThan(8_192)

    let capturedCookie = ''
    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => ({
          youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          bilibili: { loggedIn: true, cookieCount: 52, authKeysPresent: ['SESSDATA', 'DedeUserID', 'bili_jct'], expiresAt: null, hasSessionCookies: true },
        }),
        loginInProgress: () => false,
        readRevision: () => authRev,
        cookieHeader: async () => oversizedCookieJar,
        savedUserId: async () => '987654321',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => ({
          hasCheckAuth: false, hasSendAuth: false, scopeTrusted: false, credentialRevision: 0,
          expiresAtMs: null, cookieUid: null, sendHeader: '', missingFields: [],
        }),
        douyinSigningMaterial: async () => null,
        withYoutubeReadOnlyCookies: async <T>(cb: (cookies: unknown[]) => Promise<T> | T) => cb([]),
      } as unknown as NonNullable<ConstructorParameters<typeof PluginAuthBridge>[0]>['logins'],
    })

    const bridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async req => {
        capturedCookie = req.headers?.cookie ?? ''
        return { status: 200, ok: true, url: req.url, headers: {}, bodyText: '{"code":0}', dispatched: true }
      },
    })

    try {
      await bridge.request('fy1.platform-bilibili:1', 1, {
        url: 'https://api.live.bilibili.com/msg/send',
        method: 'POST',
        platform: 'bilibili',
        authPlatform: 'bilibili',
        authEpoch: '7',
        headers: { Cookie: 'SESSDATA=spoofed_by_plugin' },
      })

      expect(capturedCookie.length).toBeGreaterThan(0)
      expect(capturedCookie.length).toBeLessThanOrEqual(8_192)
      expect(capturedCookie).not.toContain('spoofed_by_plugin')
      for (const expected of [
        'SESSDATA=valid_sess_token_123456',
        'DedeUserID=987654321',
        'DedeUserID__ckMd5=abcdef0123456789',
        'bili_jct=csrf_token_987654',
        'buvid3=BUVID3-KEEP-ME',
        'buvid4=BUVID4-KEEP-ME',
        'buvid_fp=FP-KEEP-ME',
        'b_nut=1700000000',
        '_uuid=UUID-KEEP-ME',
        'LIVE_BUVID=AUTO123456',
        'sid=SID-KEEP-ME',
        'bili_ticket=TICKET-KEEP-ME',
      ]) {
        expect(capturedCookie).toContain(expected)
      }

      // Auth epoch mismatch MUST still abort before dispatch!
      authRev = '8'
      await expect(
        bridge.request('fy1.platform-bilibili:1', 1, {
          url: 'https://api.live.bilibili.com/msg/send',
          method: 'POST',
          platform: 'bilibili',
          authPlatform: 'bilibili',
          authEpoch: '7',
        }),
      ).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })

      // Required cookies exceeding 8192 bytes on their own MUST fail explicitly rather than dispatching oversized headers.
      expect(() => compactBilibiliOutboundCookieHeader(`SESSDATA=${'s'.repeat(8_200)}; bili_jct=abc`)).toThrow(/超出长度限制/)
    } finally {
      bridge.dispose()
      authBridge.dispose()
    }
  })

  it('PluginNetworkBridge authCheckOnly enforces non-busy and revision match without overwriting custom signed Cookie headers', async () => {
    let douyinRev = 'rev-1'
    let douyinBusy = false
    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => ({
          youtube: { ...emptyLogin },
          twitch: { ...emptyLogin },
          douyu: { ...emptyLogin },
          bilibili: { ...emptyLogin },
          huya: { ...emptyLogin },
          douyin: { loggedIn: true, cookieCount: 2, authKeysPresent: ['sessionid'], expiresAt: null, hasSessionCookies: true },
        }),
        loginInProgress: (platform) => (platform === 'douyin' ? douyinBusy : false),
        readRevision: (platform) => (platform === 'douyin' ? douyinRev : '0'),
        cookieHeader: async () => 'sessionid=bridge-default-cookie',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => { throw new Error('unused') },
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    const dispatchedRequests: Array<{ url: string; headers?: Readonly<Record<string, string>> }> = []
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req) => {
        dispatchedRequests.push({ url: req.url, headers: req.headers })
        return {
          status: 200,
          ok: true,
          url: req.url,
          headers: {},
          bodyText: 'ok',
          dispatched: true,
        }
      },
    })

    try {
      const signedCookie = 'sessionid=base-session; bd-web-sign-page-guard=SYNTHETIC_SIGNED_GUARD'
      const okRes = await networkBridge.request('fy1.platform-douyin:1', 1, {
        url: 'https://live.douyin.com/webcast/room/chat/?room_id=1',
        method: 'GET',
        platform: 'douyin',
        authPlatform: 'douyin',
        authEpoch: 'rev-1',
        authCheckOnly: true,
        headers: {
          Cookie: signedCookie,
          'bd-ticket-guard-version': '2',
        },
      })
      expect(okRes.status).toBe(200)
      expect(dispatchedRequests).toHaveLength(1)
      expect(dispatchedRequests[0]?.headers?.Cookie).toBe(signedCookie)
      expect(dispatchedRequests[0]?.headers?.cookie).toBeUndefined()
      expect(dispatchedRequests[0]?.headers?.['bd-ticket-guard-version']).toBe('2')

      // Control check: default mode (without authCheckOnly) still injects authBridge cookies.
      await networkBridge.request('fy1.platform-douyin:1', 1, {
        url: 'https://live.douyin.com/webcast/web/feed/follow/',
        method: 'GET',
        platform: 'douyin',
        authPlatform: 'douyin',
        authEpoch: 'rev-1',
        headers: { Cookie: signedCookie },
      })
      expect(dispatchedRequests).toHaveLength(2)
      expect(dispatchedRequests[1]?.headers?.cookie).toBe('sessionid=bridge-default-cookie')
      expect(dispatchedRequests[1]?.headers?.Cookie).toBeUndefined()

      // Revision mismatch -> rejects pre-dispatch with auth-changed & dispatched:false, 0 upstream requests.
      douyinRev = 'rev-2'
      await expect(networkBridge.request('fy1.platform-douyin:1', 1, {
        url: 'https://live.douyin.com/webcast/room/chat/?room_id=2',
        method: 'GET',
        platform: 'douyin',
        authPlatform: 'douyin',
        authEpoch: 'rev-1',
        authCheckOnly: true,
        headers: { Cookie: signedCookie },
      })).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })
      expect(dispatchedRequests).toHaveLength(2)

      // Busy login state -> rejects pre-dispatch with auth-changed & dispatched:false, 0 upstream requests.
      douyinRev = 'rev-1'
      douyinBusy = true
      await expect(networkBridge.request('fy1.platform-douyin:1', 1, {
        url: 'https://live.douyin.com/webcast/room/chat/?room_id=3',
        method: 'GET',
        platform: 'douyin',
        authPlatform: 'douyin',
        authEpoch: 'rev-1',
        authCheckOnly: true,
        headers: { Cookie: signedCookie },
      })).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })
      expect(dispatchedRequests).toHaveLength(2)

      // Misconfigured authCheckOnly without authPlatform or authEpoch MUST fail explicitly.
      douyinBusy = false
      await expect(networkBridge.request('fy1.platform-douyin:1', 1, {
        url: 'https://live.douyin.com/webcast/room/chat/?room_id=4',
        method: 'GET',
        platform: 'douyin',
        authCheckOnly: true,
        headers: { Cookie: signedCookie },
      })).rejects.toMatchObject({ code: 'invalid-arguments', dispatched: false })
      await expect(networkBridge.request('fy1.platform-douyin:1', 1, {
        url: 'https://live.douyin.com/webcast/room/chat/?room_id=5',
        method: 'GET',
        platform: 'douyin',
        authPlatform: 'douyin',
        authCheckOnly: true,
        headers: { Cookie: signedCookie },
      })).rejects.toMatchObject({ code: 'invalid-arguments', dispatched: false })
      expect(dispatchedRequests).toHaveLength(2)
    } finally {
      networkBridge.dispose()
      authBridge.dispose()
    }
  })

  it('PluginNetworkBridge re-checks authEpoch in safeFetch.beforeRequest across direct DNS and proxy route delays (0 fetchImpl calls on mid-flight change)', async () => {
    let douyinRev = 'rev-1'
    let douyinBusy = false
    let mode: 'direct' | 'proxy' = 'direct'
    let mutateDuringAsync: (() => void) | null = null
    const emptyLogin = { loggedIn: false, cookieCount: 0, authKeysPresent: [] as string[], expiresAt: null, hasSessionCookies: false }
    const authBridge = new PluginAuthBridge({
      logins: {
        localLoginStatus: async () => ({
          youtube: { ...emptyLogin },
          twitch: { ...emptyLogin },
          douyu: { ...emptyLogin },
          bilibili: { ...emptyLogin },
          huya: { ...emptyLogin },
          douyin: { loggedIn: true, cookieCount: 2, authKeysPresent: ['sessionid'], expiresAt: null, hasSessionCookies: true },
        }),
        loginInProgress: (platform) => (platform === 'douyin' ? douyinBusy : false),
        readRevision: (platform) => (platform === 'douyin' ? douyinRev : '0'),
        cookieHeader: async () => 'sessionid=bridge-default-cookie',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => { throw new Error('unused') },
        withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
      },
    })

    const fetchedHeaders: Array<Record<string, string>> = []
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      fetchedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
      return new Response('{"status_code":0}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      fetchImpl,
      resolve: async () => {
        if (mode === 'direct' && mutateDuringAsync) {
          const fn = mutateDuringAsync
          mutateDuringAsync = null
          await Promise.resolve()
          fn()
        }
        return ['93.184.216.34']
      },
      network: () => ({
        platform: 'douyin',
        route: async () => {
          if (mode === 'proxy' && mutateDuringAsync) {
            const fn = mutateDuringAsync
            mutateDuringAsync = null
            await Promise.resolve()
            fn()
          }
          return mode === 'proxy'
            ? { kind: 'http' as const, proxyUrl: 'http://127.0.0.1:18080' }
            : { kind: 'direct' as const }
        },
      }),
    })

    const signedCookie = 'sessionid=base-session; bd-web-sign-page-guard=SYNTHETIC_SIGNED_GUARD'
    const sendReq = () => networkBridge.request('fy1.platform-douyin:1', 1, {
      url: 'https://live.douyin.com/webcast/room/chat/?room_id=99',
      method: 'GET',
      platform: 'douyin',
      networkPurpose: 'api',
      authPlatform: 'douyin',
      authEpoch: 'rev-1',
      authCheckOnly: true,
      headers: { Cookie: signedCookie },
    })

    try {
      // 1. Direct route: revision flips during async DNS resolution -> 0 fetchImpl calls.
      mode = 'direct'
      douyinRev = 'rev-1'
      douyinBusy = false
      mutateDuringAsync = () => { douyinRev = 'rev-2' }
      await expect(sendReq()).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })
      expect(fetchImpl).toHaveBeenCalledTimes(0)

      // 2. Direct route: login turns busy during async DNS resolution -> 0 fetchImpl calls.
      douyinRev = 'rev-1'
      douyinBusy = false
      mutateDuringAsync = () => { douyinBusy = true }
      await expect(sendReq()).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })
      expect(fetchImpl).toHaveBeenCalledTimes(0)

      // 3. Proxy route: revision flips during async route resolution -> preserves auth-changed (NOT StreamFailureError), 0 fetchImpl calls.
      mode = 'proxy'
      douyinRev = 'rev-1'
      douyinBusy = false
      mutateDuringAsync = () => { douyinRev = 'rev-2' }
      await expect(sendReq()).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })
      expect(fetchImpl).toHaveBeenCalledTimes(0)

      // 4. Proxy route: login turns busy during async route resolution -> preserves auth-changed (NOT StreamFailureError), 0 fetchImpl calls.
      douyinRev = 'rev-1'
      douyinBusy = false
      mutateDuringAsync = () => { douyinBusy = true }
      await expect(sendReq()).rejects.toMatchObject({ code: 'auth-changed', dispatched: false })
      expect(fetchImpl).toHaveBeenCalledTimes(0)

      // 5. Recovery: once auth state stabilizes, both direct and proxy requests dispatch with signed Cookie intact.
      douyinRev = 'rev-1'
      douyinBusy = false
      mode = 'direct'
      const directRes = await sendReq()
      expect(directRes.status).toBe(200)
      mode = 'proxy'
      const proxyRes = await sendReq()
      expect(proxyRes.status).toBe(200)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(fetchedHeaders[0]?.cookie).toBe(signedCookie)
      expect(fetchedHeaders[1]?.cookie).toBe(signedCookie)
    } finally {
      networkBridge.dispose()
      authBridge.dispose()
    }
  })

  it('returns 302 Location responses when PluginNetworkBridge receives redirect="manual" through real safeFetch', async () => {
    const fetchImpl = vi.fn(async () => new Response('', {
      status: 302,
      headers: { location: 'https://m.douyu.com/6979222' },
    }))
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolve: async () => ['93.184.216.34'],
    })
    try {
      const res = await networkBridge.request('fy1.platform-douyu:1', 1, {
        url: 'https://m.douyu.com/vanity-slug',
        method: 'GET',
        platform: 'douyu',
        networkPurpose: 'api',
        redirect: 'manual',
      })
      expect(res.status).toBe(302)
      expect(res.headers.location).toBe('https://m.douyu.com/6979222')
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      networkBridge.dispose()
    }
  })

  it('[Track3-1] spawns 0 official platform workers at cold start (all 7 official .fy + douyu-ex-pilot), classifies statically with 0 wakeups, and wakes ONLY ytdlp-generic on unknown URL', async () => {
    const builtPluginsDir = makeTempDir('fy1-t3-built-plugins-')
    const buildPluginsModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs')).href
    const { buildAllPlugins } = await import(/* @vite-ignore */ buildPluginsModuleUrl) as {
      buildAllPlugins: (opts: { repoRoot: string; outRoot: string }) => Promise<Array<{ dirName: string; id: string; archivePath: string }>>
    }
    const built = await buildAllPlugins({ repoRoot: REPO_ROOT, outRoot: builtPluginsDir })
    const douyuExArchive = built.find(item => item.id === 'fy1.douyu-ex-pilot')?.archivePath
    expect(douyuExArchive).toBeDefined()
    expect(fs.existsSync(path.join(builtPluginsDir, 'manifest.json'))).toBe(true)

    const OFFICIAL_PLATFORM_PLUGIN_IDS = [
      'fy1.platform-douyu',
      'fy1.platform-bilibili',
      'fy1.platform-huya',
      'fy1.platform-douyin',
      'fy1.platform-twitch',
      'fy1.platform-youtube',
      'fy1.platform-ytdlp-generic',
    ] as const
    const OFFICIAL_PLATFORMS = ['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube', 'ytdlp-generic'] as const

    const userDataDir = makeTempDir('fy1-t3-cold-ud-')
    const makeDouyuBridge = (host?: PlatformHostRouter) => new DouyuPluginBridge({
      userDataDir,
      proxy: resolveConfig({}).proxy,
      emitHostEvent: () => {},
      resolveRoom: async () => ({ ok: false as const, failure: { code: 'upstream-error' as const, message: 'built-in disabled' } }),
      ...(host ? { platformHost: host } : {}),
    })
    // Pre-install `douyu-ex-pilot` into registry so cold start exercises 7 bundled lazy platform plugins + 1 eager UI plugin simultaneously!
    const seedDouyuBridge = makeDouyuBridge()
    const seedExManager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      douyuBridge: seedDouyuBridge,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })
    try {
      await seedExManager.start()
      await seedExManager.installPackageFromFile(douyuExArchive!)
    } finally {
      await seedExManager.dispose()
      seedDouyuBridge.dispose()
    }

    const forkedIds: string[] = []
    const toolsBridge = new PluginToolsBridge({
      runYtDlp: async () => { throw new Error('real yt-dlp must not run in unit test') },
      offlineYtDlpHandler: async (req) => ({
        title: 'Kick Live',
        uploader: 'xQc',
        is_live: true,
        formats: [{
          format_id: 'best',
          url: 'https://edge.kick.example/xqc.m3u8',
          protocol: 'm3u8_native',
          height: 1080,
          fps: 60,
          vcodec: 'avc1.64002a',
          acodec: 'mp4a.40.2',
          http_headers: { 'User-Agent': 'KickTestUA/1.0' },
        }],
        webpage_url: req.url,
      }),
    })
    const networkBridge = new PluginNetworkBridge({ proxy: resolveConfig({}).proxy })
    const authBridge = new PluginAuthBridge({})
    const platformHost = new PlatformHostRouter({
      builtinPlatformsEnabled: false,
      networkBridge,
      toolsBridge,
    })
    const douyuBridge = makeDouyuBridge(platformHost)
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: builtPluginsDir,
      platformHost,
      douyuBridge,
      networkBridge,
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry, pluginId) => {
        if (pluginId) forkedIds.push(pluginId)
        return forkRealPluginWorker(entry)
      },
    })

    try {
      await manager.start()

      // 1. ZERO official platform workers forked at cold start; ONLY `fy1.douyu-ex-pilot` ran eagerly!
      const officialForksAtBoot = forkedIds.filter(id => (OFFICIAL_PLATFORM_PLUGIN_IDS as readonly string[]).includes(id))
      expect(officialForksAtBoot).toEqual([])
      expect(forkedIds).toEqual(['fy1.douyu-ex-pilot'])

      const snap = manager.snapshot()
      expect(snap.plugins.find(p => p.id === 'fy1.douyu-ex-pilot')).toMatchObject({
        enabled: true,
        status: 'enabled',
        hostState: 'running',
      })
      for (const id of OFFICIAL_PLATFORM_PLUGIN_IDS) {
        expect(snap.plugins.find(p => p.id === id)).toMatchObject({
          enabled: true,
          status: 'enabled',
          hostState: 'idle',
        })
      }

      // 2. All 7 platforms are immediately present in static catalog as `'dormant'`!
      const catalog = platformHost.getPlatformCatalog()
      for (const p of OFFICIAL_PLATFORMS) {
        expect(catalog.find(entry => entry.id === p)).toMatchObject({
          id: p,
          source: 'plugin',
          state: 'dormant',
        })
      }

      // 3. Static `detectPlatform`, `getFallbackPlatformId`, and `classifyMediaInput` work with ZERO worker wakeups!
      expect(platformHost.getFallbackPlatformId()).toBe('ytdlp-generic')
      expect(platformHost.detectPlatform('https://www.douyu.com/6657')).toBe('douyu')
      expect(platformHost.detectPlatform('https://live.bilibili.com/777')).toBe('bilibili')
      expect(platformHost.detectPlatform('https://www.huya.com/660000')).toBe('huya')
      expect(platformHost.detectPlatform('https://live.douyin.com/100')).toBe('douyin')
      expect(platformHost.detectPlatform('https://www.twitch.tv/shroud')).toBe('twitch')
      expect(platformHost.detectPlatform('https://www.youtube.com/watch?v=abcdefghijk')).toBe('youtube')
      expect(platformHost.detectPlatform('https://kick.com/xqc')).toBe('ytdlp-generic')

      expect(await platformHost.classifyMediaInput('https://kick.com/xqc')).toMatchObject({
        matched: true,
        platform: 'ytdlp-generic',
        canonicalUrl: 'https://kick.com/xqc',
        source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('https://live.bilibili.com/777')).toMatchObject({
        matched: true,
        platform: 'bilibili',
        source: 'plugin',
      })
      expect(forkedIds).toEqual(['fy1.douyu-ex-pilot'])

      // 4. Resolving unknown URL (`https://kick.com/xqc`) wakes ONLY `fy1.platform-ytdlp-generic` (other 6 stay `'dormant'`)!
      const wakeStart = Date.now()
      const kickRes = await resolveStream(
        'https://kick.com/xqc',
        makeStubResolverDeps(),
        undefined,
        { platformHost },
      )
      const firstWakeLatencyMs = Date.now() - wakeStart
      expect(kickRes.ok).toBe(true)
      if (kickRes.ok) {
        expect(kickRes.stream.platform).toBe('ytdlp-generic')
        expect(kickRes.stream.url).toBe('https://edge.kick.example/xqc.m3u8')
      }
      expect(firstWakeLatencyMs).toBeLessThan(8_000)

      const platformForksAfterKick = forkedIds.filter(id => (OFFICIAL_PLATFORM_PLUGIN_IDS as readonly string[]).includes(id))
      expect(platformForksAfterKick).toEqual(['fy1.platform-ytdlp-generic'])
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'ytdlp-generic')?.state).toBe('ready')
      for (const p of ['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube'] as const) {
        expect(platformHost.getPlatformCatalog().find(e => e.id === p)?.state).toBe('dormant')
      }
    } finally {
      await manager.dispose()
      douyuBridge.dispose()
      networkBridge.dispose()
      authBridge.dispose()
      toolsBridge.dispose()
    }

    // 5. Subsequent cold boot from persisted `registry.json` ALSO spawns 0 official platform workers!
    const restartForks: string[] = []
    const host2 = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const douyuBridge2 = makeDouyuBridge(host2)
    const manager2 = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: builtPluginsDir,
      platformHost: host2,
      douyuBridge: douyuBridge2,
      builtinPlatformsEnabled: false,
      forkWorker: (entry, pluginId) => {
        if (pluginId) restartForks.push(pluginId)
        return forkRealPluginWorker(entry)
      },
    })
    try {
      await manager2.start()
      expect(restartForks).toEqual(['fy1.douyu-ex-pilot'])
      for (const p of OFFICIAL_PLATFORMS) {
        expect(host2.getPlatformCatalog().find(e => e.id === p)?.state).toBe('dormant')
      }
    } finally {
      await manager2.dispose()
      douyuBridge2.dispose()
    }
  }, 60_000)

  it('[Track3-2] startup barrier prevents false plugin-required before prepareStaticCatalog finishes across resolveStream, classifyMediaInput, SavedRoomsMonitor, and IPC handlers', async () => {
    const userDataDir = makeTempDir('fy1-t3-barrier-ud-')
    const bundledDir = makeTempDir('fy1-t3-barrier-bundled-')

    const makeZip = (manifest: Record<string, unknown>, backendCode: string): Buffer => {
      const files = [
        { name: 'plugin.json', data: Buffer.from(JSON.stringify(manifest)) },
        { name: 'backend.mjs', data: Buffer.from(backendCode) },
      ]
      const local: Buffer[] = []
      const central: Buffer[] = []
      let offset = 0
      for (const f of files) {
        const nameBuf = Buffer.from(f.name, 'utf8')
        const crc = crc32(f.data) >>> 0
        const lh = Buffer.alloc(30)
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6)
        lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(f.data.length, 18); lh.writeUInt32LE(f.data.length, 22)
        lh.writeUInt16LE(nameBuf.length, 26)
        local.push(lh, nameBuf, f.data)
        const ch = Buffer.alloc(46)
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6)
        ch.writeUInt16LE(0x0800, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(f.data.length, 20)
        ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(nameBuf.length, 28)
        ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42)
        central.push(ch, nameBuf)
        offset += lh.length + nameBuf.length + f.data.length
      }
      const cd = Buffer.concat(central)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
      eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
      return Buffer.concat([...local, cd, eocd])
    }

    const { createHash } = await import('node:crypto')
    const biliZip = makeZip(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.platform-bilibili',
        name: 'B站预装插件',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{
          id: 'bilibili',
          label: '哔哩哔哩',
          domains: ['live.bilibili.com'],
          capabilities: ['stream', 'room-metadata'],
          supportsRoomId: true,
        }],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'bilibili',
    label: '哔哩哔哩',
    domains: ['live.bilibili.com'],
    capabilities: ['stream', 'room-metadata'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'bilibili', url: 'https://cdn.bili.example/barrier.m3u8', kind: 'hls', label: 'BiliBarrier', channel: '777', requiresProxy: true } };
    },
    roomMetadata: {
      async collect() {
        return { roomId: '777', url: 'https://live.bilibili.com/777', nickname: 'Barrier主播', title: '开播中', status: 'live', lastStartedAt: Date.now() };
      },
    },
  });
}
`,
    )
    const genericZip = makeZip(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.platform-ytdlp-generic',
        name: '通用取流',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }],
      },
      `export function activate(ctx) { ctx.platform.register({ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }); }`,
    )
    fs.writeFileSync(path.join(bundledDir, 'platform-bilibili.fy'), biliZip)
    fs.writeFileSync(path.join(bundledDir, 'platform-ytdlp-generic.fy'), genericZip)
    fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          slug: 'platform-bilibili',
          id: 'fy1.platform-bilibili',
          name: 'B站预装插件',
          version: '1.0.0',
          file: 'platform-bilibili.fy',
          sha256: createHash('sha256').update(biliZip).digest('hex'),
          bytes: biliZip.length,
        },
        {
          slug: 'platform-ytdlp-generic',
          id: 'fy1.platform-ytdlp-generic',
          name: '通用取流',
          version: '1.0.0',
          file: 'platform-ytdlp-generic.fy',
          sha256: createHash('sha256').update(genericZip).digest('hex'),
          bytes: genericZip.length,
        },
      ],
    }))

    // Model electron/main.ts startup order: PlatformHostRouter & SavedRoomsMonitor exist BEFORE prepareStaticCatalog()!
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, deferCatalogReady: true })
    const savedStore = new SavedRoomsStore(userDataDir)
    savedStore.save({ role: 'official', input: 'https://live.bilibili.com/777', platform: 'bilibili', label: 'B站收藏' })
    const collect = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir,
      platformHost,
    })
    const monitor = new SavedRoomsMonitor({
      store: savedStore,
      collect,
      waitReady: (signal) => platformHost.whenCatalogPrepared(signal),
      changed: () => {},
    })

    const forkedIds: string[] = []
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: bundledDir,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry, pluginId) => {
        if (pluginId) forkedIds.push(pluginId)
        return forkRealPluginWorker(entry)
      },
    })
    const handlers = createPluginHandlers({
      manager,
      choosePackageFile: async () => null,
      chooseDevDirectory: async () => null,
      exitSafeModeAndRestart: async () => ({ restarting: false }),
      getPlatformCatalog: () => platformHost.getPlatformCatalog(),
      classifyMediaInput: input => platformHost.classifyMediaInput(input),
    })

    try {
      expect(platformHost.isCatalogPrepared()).toBe(false)

      // Fire ALL platform consumers BEFORE prepareStaticCatalog() runs!
      let settledEarly = false
      const pClassify = platformHost.classifyMediaInput('https://kick.com/xqc').then(v => { settledEarly = true; return v })
      const pResolve = resolveStream('https://live.bilibili.com/777', makeStubResolverDeps(), undefined, { platformHost })
        .then(v => { settledEarly = true; return v })
      const pMonitor = monitor.refresh().then(v => { settledEarly = true; return v })
      const pIpcCatalog = Promise.resolve(handlers.getPlatformCatalog!(undefined, {})).then(v => { settledEarly = true; return v })

      await new Promise(r => setTimeout(r, 60))
      expect(settledEarly).toBe(false)
      expect(forkedIds).toEqual([])

      // Release startup barrier via prepareStaticCatalog() (no eager start needed)!
      await manager.prepareStaticCatalog()
      expect(platformHost.isCatalogPrepared()).toBe(true)

      const [classified, resolved, rooms, ipcCatalog] = await Promise.all([pClassify, pResolve, pMonitor, pIpcCatalog])
      expect(classified).toMatchObject({ matched: true, platform: 'ytdlp-generic', source: 'plugin' })
      expect(resolved).toMatchObject({ ok: true, stream: { platform: 'bilibili', url: 'https://cdn.bili.example/barrier.m3u8' } })
      expect(rooms[0]?.metadata).toMatchObject({ roomId: '777', nickname: 'Barrier主播', status: 'live' })
      expect(ipcCatalog.some(e => e.id === 'bilibili')).toBe(true)
      expect(ipcCatalog.some(e => e.id === 'ytdlp-generic')).toBe(true)

      // Strictly 1 worker forked (bilibili only, shared by resolveStream + monitor.refresh); ytdlp-generic stayed dormant!
      expect(forkedIds).toEqual(['fy1.platform-bilibili'])
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'ytdlp-generic')?.state).toBe('dormant')
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      monitor.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('[Track3-3] coalesces 5 concurrent callers to strictly 1 worker fork and isolates single-caller AbortSignal cancellation', async () => {
    const userDataDir = makeTempDir('fy1-t3-sf-ud-')
    const slowPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.lazy-singleflight',
        name: 'Lazy SingleFlight',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'sftv', label: 'SFTV', domains: ['sftv.example'], capabilities: ['stream', 'search'] }],
      },
      `
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 180));
  ctx.platform.register({
    id: 'sftv',
    label: 'SFTV',
    domains: ['sftv.example'],
    capabilities: ['stream', 'search'],
    async resolveRoom(input) {
      return { roomId: input, canonicalRoom: 'sftv:' + input };
    },
    async resolveStream(req) {
      return { ok: true, stream: { platform: 'sftv', url: 'https://sftv.example/' + req.input + '.m3u8', kind: 'hls', label: 'SF', channel: req.input, requiresProxy: true } };
    },
    search: {
      async search(req) {
        return [{ roomId: 'sf1', url: 'https://sftv.example/sf1', nickname: 'SFHost', title: req.query, status: 'live', viewerCount: 10 }];
      },
    },
  });
}
`,
    )

    // Seed plugin in registry, then cold-boot so it starts `'dormant'`!
    const seed = new PluginManager({ userDataDir, workerEntryPath: builtWorkerPath, forkWorker: e => forkRealPluginWorker(e) })
    try {
      await seed.start()
      await seed.loadDevDirectory(slowPluginDir)
    } finally {
      await seed.dispose()
    }

    let forkCount = 0
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => {
        forkCount += 1
        return forkRealPluginWorker(entry)
      },
    })

    try {
      await manager.start()
      expect(forkCount).toBe(0)
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'sftv')?.state).toBe('dormant')

      // Fire 5 concurrent calls while dormant; abort caller #1 mid-activation!
      const ac1 = new AbortController()
      const c1 = platformHost.resolveStream('sftv', { input: 'r1', platform: 'sftv' }, ac1.signal)
      const c2 = platformHost.resolveStream('sftv', { input: 'r2', platform: 'sftv' })
      const c3 = platformHost.resolveStream('sftv', { input: 'r3', platform: 'sftv' })
      const c4 = platformHost.resolveRoom('sftv', 'r4')
      const c5 = platformHost.search('sftv', { query: 'test' })

      await waitFor(() => platformHost.getPlatformCatalog().find(e => e.id === 'sftv')?.state === 'activating')
      ac1.abort()

      const [r1, r2, r3, r4, r5] = await Promise.all([c1, c2, c3, c4, c5])
      expect(forkCount).toBe(1)
      expect(r1).toMatchObject({ ok: false, failure: { reason: 'cancelled' } })
      expect(r2).toMatchObject({ ok: true, stream: { url: 'https://sftv.example/r2.m3u8' } })
      expect(r3).toMatchObject({ ok: true, stream: { url: 'https://sftv.example/r3.m3u8' } })
      expect(r4).toMatchObject({ handled: true, ok: true, resolution: { roomId: 'r4', canonicalRoom: 'sftv:r4' } })
      expect(r5).toMatchObject({ handled: true, items: [expect.objectContaining({ nickname: 'SFHost' })] })
    } finally {
      await manager.dispose()
    }
  }, 20_000)

  it('[Track3-4] wakes dormant plugin cleanly on concurrent first-call Search, Following, and DanmakuRelay with strictly 1 worker and 1 openSession', async () => {
    const userDataDir = makeTempDir('fy1-t3-sfd-ud-')
    const openCountFile = path.join(userDataDir, 'lazy-open-count.txt')
    const pluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.lazy-sfd',
        name: 'Lazy SFD',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'lazytv', label: 'LazyTV', domains: ['lazytv.example'], capabilities: ['search', 'following', 'danmaku'] }],
      },
      `
import fs from 'node:fs';
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 140));
  ctx.platform.register({
    id: 'lazytv',
    label: 'LazyTV',
    domains: ['lazytv.example'],
    capabilities: ['search', 'following', 'danmaku'],
    search: {
      async search(req) {
        return [{ roomId: 'l1', url: 'https://lazytv.example/l1', nickname: 'LazySearchHost', title: req.query, status: 'live', viewerCount: 55 }];
      },
    },
    following: {
      async readFollowing() {
        return {
          platform: 'lazytv',
          checkedAt: Date.now(),
          coverage: 'all-pages',
          feedScope: 'all',
          supportsLiveStatus: true,
          channels: [{ id: 'lazytv:1', platform: 'lazytv', input: 'https://lazytv.example/1', roomId: '1', nickname: 'LazyFollowed', title: 'On Air', status: 'live' }],
        };
      },
    },
    danmaku: {
      async openSession(_req, emit) {
        const prev = fs.existsSync(${JSON.stringify(openCountFile)}) ? Number(fs.readFileSync(${JSON.stringify(openCountFile)}, 'utf8') || '0') : 0;
        fs.writeFileSync(${JSON.stringify(openCountFile)}, String(prev + 1));
        emit.state('connected');
      },
      async closeSession() {},
    },
  });
}
`,
    )

    const seed = new PluginManager({ userDataDir, workerEntryPath: builtWorkerPath, forkWorker: e => forkRealPluginWorker(e) })
    try {
      await seed.start()
      await seed.loadDevDirectory(pluginDir)
    } finally {
      await seed.dispose()
    }

    let forkCount = 0
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => {
        forkCount += 1
        return forkRealPluginWorker(entry)
      },
    })
    const searchService = new LiveSearchService({ platformHost })
    const followingService = new FollowingService({ platformHost })
    const relay = new DanmakuRelay({ platformHost })

    try {
      await manager.start()
      expect(forkCount).toBe(0)
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lazytv')?.state).toBe('dormant')

      const dmStates: string[] = []
      const searchPromise = searchService.search({ query: 'hello', platforms: ['lazytv'] })
      const followingPromise = followingService.read({ platform: 'lazytv' as FollowingPlatform }, 1)
      const unsub = relay.subscribe('lazytv:room1', {
        write: (ev, data) => { if (ev === 'state') dmStates.push((data as { state: string }).state) },
        close: () => {},
      })!

      const [searchRes, followingRes] = await Promise.all([searchPromise, followingPromise])
      await waitFor(() => dmStates.includes('connected'))
      await new Promise(r => setTimeout(r, 60))

      expect(forkCount).toBe(1)
      expect(searchRes.platforms[0]?.ok).toBe(true)
      expect(searchRes.items[0]?.nickname).toBe('LazySearchHost')
      expect(followingRes.channels[0]?.nickname).toBe('LazyFollowed')
      expect(dmStates.includes('closed')).toBe(false)
      expect(Number(fs.readFileSync(openCountFile, 'utf8') || '0')).toBe(1)
      unsub()
    } finally {
      relay.closeAll()
      searchService.dispose()
      followingService.dispose()
      await manager.dispose()
    }
  }, 20_000)

  it('[Track3-5] handles disable/uninstall/reload/crash circuit-breaker/safeMode cleanly from both dormant and ready states', async () => {
    const userDataDir = makeTempDir('fy1-t3-life-ud-')
    const tagFile = path.join(userDataDir, 'life-tag.txt')
    fs.writeFileSync(tagFile, 'v1')

    const lifePluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.lazy-life',
        name: 'Lazy Life',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'lifetv', label: 'LifeTV', domains: ['life.example'], capabilities: ['stream', 'danmaku', 'search'] }],
      },
      `
import fs from 'node:fs';
export function activate(ctx) {
  const tag = fs.readFileSync(${JSON.stringify(tagFile)}, 'utf8').trim();
  ctx.handle('crashNow', () => {
    setTimeout(() => process.exit(1), 5);
    return { crashing: true };
  });
  ctx.platform.register({
    id: 'lifetv',
    label: 'LifeTV',
    domains: ['life.example'],
    capabilities: ['stream', 'danmaku', 'search'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'lifetv', url: 'https://life.example/' + tag + '.m3u8', kind: 'hls', label: tag, channel: '1', requiresProxy: true } };
    },
    danmaku: {
      async openSession(_req, emit) {
        emit.state('connected');
        emit.message({ id: 'm-' + tag + '-' + Date.now(), text: 'msg-' + tag, username: 'U', color: 0xffffff, level: 1, receivedAt: Date.now(), room: 'lifetv:1', system: false, platform: 'lifetv' });
      },
      async closeSession() {},
    },
    search: {
      async search() {
        return [{ roomId: '1', url: 'https://life.example/1', nickname: 'Host-' + tag, title: 'T', status: 'live', viewerCount: 1 }];
      },
    },
  });
}
`,
    )

    // Seed plugin into registry so cold start begins in `'dormant'`!
    const seed = new PluginManager({ userDataDir, workerEntryPath: builtWorkerPath, forkWorker: e => forkRealPluginWorker(e) })
    try {
      await seed.start()
      await seed.loadDevDirectory(lifePluginDir)
    } finally {
      await seed.dispose()
    }

    let forkCount = 0
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => {
        forkCount += 1
        return forkRealPluginWorker(entry)
      },
    })
    const relay = new DanmakuRelay({ platformHost })
    const searchService = new LiveSearchService({ platformHost })

    try {
      await manager.start()
      expect(forkCount).toBe(0)
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('dormant')

      // 1. Disable & re-enable from `'dormant'` -> 0 worker spawns!
      await manager.setEnabled('fy1.lazy-life', false)
      expect(platformHost.isPluginOwned('lifetv')).toBe(false)
      expect(forkCount).toBe(0)
      await manager.setEnabled('fy1.lazy-life', true)
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('dormant')
      expect(forkCount).toBe(0)

      // 2. Reload from `'dormant'` -> stays `'dormant'`, 0 worker spawns!
      await manager.reloadPlugin('fy1.lazy-life')
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('dormant')
      expect(forkCount).toBe(0)

      // 3. Activate via Search, then reload while IDLE (0 live danmaku sessions) -> returns to `'dormant'` (0 new worker spawn) & invalidates cache!
      const s1 = await searchService.search({ query: 'q', platforms: ['lifetv'] })
      expect(s1.items[0]?.nickname).toBe('Host-v1')
      expect(forkCount).toBe(1)
      const genBeforeIdleReload = platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')!.ownerGeneration!

      fs.writeFileSync(tagFile, 'v2')
      await manager.reloadPlugin('fy1.lazy-life')
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('dormant')
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.hostState).toBe('idle')
      expect(forkCount).toBe(1) // Still 1 — idle reload did NOT spawn an idle worker!
      // Terminated generation cannot register late descriptors!
      const lateReg = platformHost.registerPlatformDescriptor(
        'fy1.lazy-life',
        genBeforeIdleReload,
        {
          id: 'lifetv',
          label: 'Stale',
          domains: ['life.example'],
          mediaHosts: [],
          socketHosts: [],
          capabilities: ['stream'],
          methods: {
            matchInput: false, resolveRoom: false, resolveStream: true, danmaku: false,
            danmakuQuery: false, danmakuSend: false, danmakuSendColors: false, danmakuSendSetColor: false,
            search: false, roomMetadata: false, following: false, followingStatus: false, roomFeatures: false,
          },
        },
        true,
      )
      expect(lateReg.ok).toBe(false)

      // Next search wakes fresh v2 worker (cache was invalidated by reload!).
      const s2 = await searchService.search({ query: 'q', platforms: ['lifetv'] })
      expect(s2.items[0]?.nickname).toBe('Host-v2')
      expect(forkCount).toBe(2)

      // 4. Reload while LIVE danmaku session is open -> IMMEDIATELY re-activates so live danmaku recovers seamlessly to v3!
      const dmTexts: string[] = []
      const unsub = relay.subscribe('lifetv:1', {
        write: (ev, data) => { if (ev === 'danmaku') dmTexts.push((data as ChatMessage).text) },
        close: () => {},
      })!
      await waitFor(() => dmTexts.includes('msg-v2'))
      fs.writeFileSync(tagFile, 'v3')
      await manager.reloadPlugin('fy1.lazy-life')
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('ready')
      expect(forkCount).toBe(3)
      await waitFor(() => dmTexts.includes('msg-v3'))
      unsub()
      relay.closeIdleRoom('lifetv:1')

      // 5. Crash circuit-breaker on activated lazy plugin (3 crashes in 60s -> `'failed'`, no crash-loop on subsequent calls!).
      expect((await manager.invokePlugin('fy1.lazy-life', 'crashNow', undefined)).ok).toBe(true)
      await waitFor(() => manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.hostState === 'running'
        && manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.crashCount === 1, 6_000)
      expect((await manager.invokePlugin('fy1.lazy-life', 'crashNow', undefined)).ok).toBe(true)
      await waitFor(() => manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.hostState === 'running'
        && manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.crashCount === 2, 6_000)
      expect((await manager.invokePlugin('fy1.lazy-life', 'crashNow', undefined)).ok).toBe(true)
      await waitFor(() => manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.hostState === 'faulted'
        && manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-life')?.crashCount === 3, 6_000)

      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('failed')
      const forksAtFault = forkCount
      const afterFaultRes = await platformHost.resolveStream('lifetv', { input: 'https://life.example/1', platform: 'lifetv' })
      expect(afterFaultRes?.ok).toBe(false)
      expect(forkCount).toBe(forksAtFault) // Zero crash-loop spawns!

      // 6. Uninstall from `'dormant'` state (recover first via reload -> idle reload -> uninstall -> 0 spawn!).
      await manager.reloadPlugin('fy1.lazy-life') // recovers from faulted
      await manager.reloadPlugin('fy1.lazy-life') // idle reload -> returns to dormant
      expect(platformHost.getPlatformCatalog().find(e => e.id === 'lifetv')?.state).toBe('dormant')
      const forksBeforeUninstall = forkCount
      await manager.uninstallPlugin('fy1.lazy-life', false)
      expect(platformHost.isPluginOwned('lifetv')).toBe(false)
      expect(forkCount).toBe(forksBeforeUninstall)
    } finally {
      relay.closeAll()
      searchService.dispose()
      await manager.dispose()
    }

    // 7. safeMode: NEVER registers platform ownership or spawns any worker!
    const safeUserDataDir = makeTempDir('fy1-t3-safe-ud-')
    const safeSeed = new PluginManager({ userDataDir: safeUserDataDir, workerEntryPath: builtWorkerPath, forkWorker: e => forkRealPluginWorker(e) })
    try {
      await safeSeed.start()
      await safeSeed.loadDevDirectory(lifePluginDir)
    } finally {
      await safeSeed.dispose()
    }
    let safeForks = 0
    const safeHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const safeManager = new PluginManager({
      userDataDir: safeUserDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost: safeHost,
      safeMode: true,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => { safeForks += 1; return forkRealPluginWorker(e) },
    })
    try {
      await safeManager.start()
      expect(safeHost.isPluginOwned('lifetv')).toBe(false)
      expect(safeHost.isCatalogPrepared()).toBe(true)
      expect(safeForks).toBe(0)
    } finally {
      await safeManager.dispose()
    }
  }, 30_000)

  it('[Track3-R1] startup barrier fails closed on timeout, syncBundledPlugins failure, and isolates single-caller AbortSignal', async () => {
    // Part A: Timeout with builtinPlatformsEnabled: true -> ZERO silent built-in fallbacks, NO false plugin-required!
    const timeoutUd = makeTempDir('fy1-t3-r1-to-')
    const timeoutHost = new PlatformHostRouter({
      builtinPlatformsEnabled: true,
      deferCatalogReady: true,
      readyTimeoutMs: 70,
    })
    const savedStore = new SavedRoomsStore(timeoutUd)
    savedStore.save({ role: 'official', input: 'https://live.bilibili.com/777', platform: 'bilibili', label: 'B站收藏' })
    const savedRoom = savedStore.list()[0]!

    let monitorCollectCalls = 0
    const monitor = new SavedRoomsMonitor({
      store: savedStore,
      collect: async () => {
        monitorCollectCalls += 1
        throw new Error('monitor collect must not run when barrier times out')
      },
      waitReady: (signal) => timeoutHost.whenCatalogPrepared(signal),
      changed: () => {},
    })
    const metadataCollect = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir: timeoutUd,
      platformHost: timeoutHost,
    })
    let searchRunnerCalls = 0
    const searchService = new LiveSearchService({
      platformHost: timeoutHost,
      runner: async () => {
        searchRunnerCalls += 1
        return []
      },
    })
    const followingService = new FollowingService({
      platformHost: timeoutHost,
    })
    let builtinDanmakuCreated = 0
    const relay = new DanmakuRelay({
      platformHost: timeoutHost,
      createClient: () => {
        builtinDanmakuCreated += 1
        return { state: 'connected', connect() {}, close() {} }
      },
    })
    const timeoutManager = new PluginManager({
      userDataDir: timeoutUd,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: makeTempDir('fy1-t3-r1-empty-b-'),
      platformHost: timeoutHost,
      builtinPlatformsEnabled: true,
      forkWorker: (e) => forkRealPluginWorker(e),
    })
    const timeoutHandlers = createPluginHandlers({
      manager: timeoutManager,
      choosePackageFile: async () => null,
      chooseDevDirectory: async () => null,
      exitSafeModeAndRestart: async () => ({ restarting: false }),
      getPlatformCatalog: () => timeoutHost.getPlatformCatalog(),
      classifyMediaInput: input => timeoutHost.classifyMediaInput(input),
    })

    try {
      // Single-caller abort isolation BEFORE timeout fires: aborting caller A returns 'aborted' without affecting caller B!
      const acA = new AbortController()
      const waiterA = timeoutHost.whenCatalogPrepared(acA.signal, 5_000)
      const waiterB = timeoutHost.whenCatalogPrepared(undefined, 220)
      acA.abort()
      const resA = await waiterA
      expect(resA).toMatchObject({ ok: false, reason: 'aborted' })

      const dmStates: Array<{ state: string; detail?: string }> = []
      const unsub = relay.subscribe('bilibili:777', {
        write: (ev, data) => {
          if (ev === 'state') dmStates.push(data as { state: string; detail?: string })
        },
        close: () => {},
      })!

      const [resolved, classified, refreshedRooms] = await Promise.all([
        resolveStream('https://live.bilibili.com/777', makeStubResolverDeps(), undefined, {
          platformHost: timeoutHost,
        }),
        timeoutHost.classifyMediaInput('https://live.bilibili.com/777'),
        monitor.refresh(),
      ])

      expect(resolved.ok).toBe(false)
      if (!resolved.ok) {
        expect(resolved.failure.code).toBe('upstream-error')
        expect(resolved.failure.reason).toBe('catalog-unavailable')
        expect(resolved.failure.code).not.toBe('plugin-required')
      }
      expect(classified.matched).toBe(false)
      expect(classified.pluginRequired).toBeFalsy()
      expect(classified.error).toBeTruthy()
      expect(refreshedRooms).toHaveLength(1)
      expect(monitorCollectCalls).toBe(0)
      expect(savedStore.list()[0]?.refreshError).toBeUndefined()
      expect(savedStore.list()[0]?.lastAttemptAt).toBeUndefined()

      await expect(metadataCollect(savedRoom, new AbortController().signal)).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(searchService.search({ query: 'hero', platforms: ['bilibili'] })).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(followingService.listSources()).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(followingService.read({ platform: 'bilibili' })).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(timeoutHandlers.getPluginsState!(undefined, {})).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(timeoutHandlers.getPlatformCatalog!(undefined, {})).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })

      await waitFor(() => dmStates.some(s => s.state === 'closed'))
      const closedDm = dmStates.find(s => s.state === 'closed')!
      expect(closedDm.detail).toContain('初始化')
      expect(closedDm.detail).not.toContain('尚未安装')
      expect(builtinDanmakuCreated).toBe(0)
      expect(searchRunnerCalls).toBe(0)
      expect(timeoutHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      expect(await waiterB).toMatchObject({ ok: false, reason: 'timeout' })
      unsub()
    } finally {
      relay.closeAll()
      monitor.dispose()
      searchService.dispose()
      followingService.dispose()
      await timeoutManager.dispose()
    }

    // Part B: syncBundledPlugins failure with builtinPlatformsEnabled: false -> stays 'failed' (NEVER marked ready in finally!)
    const failUd = makeTempDir('fy1-t3-r1-fail-')
    const failBundled = makeTempDir('fy1-t3-r1-fail-b-')
    const failHost = new PlatformHostRouter({
      builtinPlatformsEnabled: false,
      deferCatalogReady: true,
    })
    const failManager = new PluginManager({
      userDataDir: failUd,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: failBundled,
      platformHost: failHost,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => forkRealPluginWorker(e),
    })
    vi.spyOn(failManager, 'syncBundledPlugins').mockRejectedValueOnce(new Error('disk-io-boom'))

    const failStore = new SavedRoomsStore(failUd)
    failStore.save({ role: 'official', input: 'https://live.bilibili.com/888', platform: 'bilibili', label: 'B站888' })
    const failRoom = failStore.list()[0]!
    let failCollectCalls = 0
    const failMonitor = new SavedRoomsMonitor({
      store: failStore,
      collect: async () => {
        failCollectCalls += 1
        throw new Error('must not run')
      },
      waitReady: (signal) => failHost.whenCatalogPrepared(signal),
      changed: () => {},
    })
    const failMeta = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir: failUd,
      platformHost: failHost,
    })
    const failSearch = new LiveSearchService({ platformHost: failHost })
    const failFollowing = new FollowingService({ platformHost: failHost })
    const failRelay = new DanmakuRelay({ platformHost: failHost })
    const failHandlers = createPluginHandlers({
      manager: failManager,
      choosePackageFile: async () => null,
      chooseDevDirectory: async () => null,
      exitSafeModeAndRestart: async () => ({ restarting: false }),
      getPlatformCatalog: () => failHost.getPlatformCatalog(),
      classifyMediaInput: input => failHost.classifyMediaInput(input),
    })

    try {
      await expect(failManager.prepareStaticCatalog()).rejects.toThrow('disk-io-boom')
      expect(failHost.isCatalogPrepared()).toBe(false)
      expect(failHost.getCatalogState()).toBe('failed')
      expect(failHost.getCatalogError()).toContain('disk-io-boom')

      const resStream = await resolveStream('https://live.bilibili.com/888', makeStubResolverDeps(), undefined, {
        platformHost: failHost,
      })
      expect(resStream.ok).toBe(false)
      if (!resStream.ok) {
        expect(resStream.failure.code).toBe('upstream-error')
        expect(resStream.failure.reason).toBe('catalog-unavailable')
        expect(resStream.failure.message).toContain('disk-io-boom')
      }

      const classified = await failHost.classifyMediaInput('https://live.bilibili.com/888')
      expect(classified.matched).toBe(false)
      expect(classified.pluginRequired).toBeFalsy()
      expect(classified.error).toContain('disk-io-boom')

      await failMonitor.refresh()
      expect(failCollectCalls).toBe(0)
      await expect(failMeta(failRoom, new AbortController().signal)).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(failSearch.search({ query: 'hero', platforms: ['bilibili'] })).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(failFollowing.read({ platform: 'bilibili' })).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })
      await expect(failHandlers.getPlatformCatalog!(undefined, {})).rejects.toMatchObject({
        code: 'plugin-host-unavailable',
      })

      const failDmStates: Array<{ state: string; detail?: string }> = []
      const unsub = failRelay.subscribe('bilibili:888', {
        write: (ev, data) => {
          if (ev === 'state') failDmStates.push(data as { state: string; detail?: string })
        },
        close: () => {},
      })!
      await waitFor(() => failDmStates.some(s => s.state === 'closed'))
      expect(failDmStates.find(s => s.state === 'closed')?.detail).toContain('disk-io-boom')
      expect(failHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      unsub()
    } finally {
      failRelay.closeAll()
      failMonitor.dispose()
      failSearch.dispose()
      failFollowing.dispose()
      await failManager.dispose()
    }

    // Part C: Acquisition cancels an old slot attempt waiting on startup catalog barrier IMMEDIATELY
    // when replaced by a newer request, without disturbing the replacement attempt!
    const acqHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, deferCatalogReady: true, readyTimeoutMs: 5_000 })
    const stubBuffer = {
      start: vi.fn(async () => ({ url: '/buffer/official/index.m3u8', generation: 'g1' })),
      stop: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
    }
    const stubLogins = {
      login: vi.fn(),
      loginStatus: vi.fn(() => ({})),
      logout: vi.fn(),
      cookieHeader: vi.fn(async () => ''),
    }
    const acq = new Acquisition({
      buffer: stubBuffer as unknown as ConstructorParameters<typeof Acquisition>[0]['buffer'],
      logins: stubLogins as unknown as ConstructorParameters<typeof Acquisition>[0]['logins'],
      runYtDlp: vi.fn(async () => { throw new Error('built-in yt-dlp must not run') }),
      proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
      platformHost: acqHost,
    })
    try {
      const t0 = Date.now()
      const pOld = acq.resolve('https://live.bilibili.com/111', undefined, 'official')
      const pNew = acq.resolve('/test-sources/local.mp4', 'direct', 'official')
      const [oldRes, newRes] = await Promise.all([pOld, pNew])
      expect(Date.now() - t0).toBeLessThan(1_000) // Cancelled immediately, NOT waiting 5s!
      expect(oldRes.ok).toBe(false)
      if (!oldRes.ok) {
        expect(oldRes.failure.message).toContain('替换')
      }
      expect(newRes.ok).toBe(true)
      expect(acqHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      acq.dispose()
      acqHost.dispose()
    }
  }, 20_000)

  it('[Track3-R2] setEnabled(true) and restoreBundledPlugins on a lazy platform plugin automatically recover active Main + PiP Danmaku subscriptions', async () => {
    const { createHash } = await import('node:crypto')
    const userDataDir = makeTempDir('fy1-t3-r2-ud-')
    const bundledDir = makeTempDir('fy1-t3-r2-bundled-')
    const counterFile = path.join(userDataDir, 'dm-open-count.txt')
    fs.writeFileSync(counterFile, '0')

    const mockDmZip = createZipBuffer({
      'plugin.json': JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.platform-mockdm',
        name: 'MockDM 平台',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'mockdm', label: 'MockDM', domains: ['mockdm.example'], capabilities: ['stream', 'danmaku'] }],
      }),
      'backend.mjs': `
import fs from 'node:fs';
export function activate(ctx) {
  ctx.platform.register({
    id: 'mockdm',
    label: 'MockDM',
    domains: ['mockdm.example'],
    capabilities: ['stream', 'danmaku'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'mockdm', url: 'https://mockdm.example/live.m3u8', kind: 'hls', label: 'MockDM', channel: '100', requiresProxy: true } };
    },
    danmaku: {
      async openSession(_req, emit) {
        const next = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8').trim()) + 1;
        fs.writeFileSync(${JSON.stringify(counterFile)}, String(next));
        emit.state('connected');
        emit.message({ id: 'live-' + next, text: 'live-msg-' + next, username: '主播', color: 0xffffff, level: 1, receivedAt: Date.now(), room: 'mockdm:100', system: false, platform: 'mockdm' });
      },
      async closeSession() {},
    },
  });
}
`,
    })
    fs.writeFileSync(path.join(bundledDir, 'platform-mockdm.fy'), mockDmZip)
    fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: [{
        slug: 'platform-mockdm',
        id: 'fy1.platform-mockdm',
        name: 'MockDM 平台',
        version: '1.0.0',
        file: 'platform-mockdm.fy',
        sha256: createHash('sha256').update(mockDmZip).digest('hex'),
        bytes: mockDmZip.length,
      }],
    }))

    let forkCount = 0
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, deferCatalogReady: true })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: bundledDir,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => {
        forkCount += 1
        return forkRealPluginWorker(e)
      },
    })
    const relay = new DanmakuRelay({ platformHost })

    try {
      await manager.start()
      expect(forkCount).toBe(0)

      const mainMsgs: string[] = []
      const pipMsgs: string[] = []
      const mainStates: string[] = []
      const unsubMain = relay.subscribe('mockdm:100', {
        write: (ev, data) => {
          if (ev === 'danmaku') mainMsgs.push((data as ChatMessage).text)
          if (ev === 'state') mainStates.push((data as { state: string }).state)
        },
        close: () => {},
      })!
      const unsubPip = relay.subscribe('mockdm:100', {
        write: (ev, data) => {
          if (ev === 'danmaku') pipMsgs.push((data as ChatMessage).text)
        },
        close: () => {},
      })!

      await waitFor(() => mainMsgs.includes('live-msg-1') && pipMsgs.includes('live-msg-1'))
      expect(forkCount).toBe(1)
      expect(Number(fs.readFileSync(counterFile, 'utf8').trim())).toBe(1)

      // (a) Disable -> Re-enable lazy plugin: active Main + PiP subscribers MUST auto-recover with strictly 1 worker & 1 openSession!
      await manager.setEnabled('fy1.platform-mockdm', false)
      await waitFor(() => relay.stateOf('mockdm:100') === 'closed')
      await manager.setEnabled('fy1.platform-mockdm', true)
      await waitFor(() => mainMsgs.includes('live-msg-2') && pipMsgs.includes('live-msg-2'), 10_000)
      expect(forkCount).toBe(2)
      expect(Number(fs.readFileSync(counterFile, 'utf8').trim())).toBe(2)

      // (b) Uninstall -> restoreBundledPlugins lazy plugin: active Main + PiP subscribers MUST auto-recover with strictly 1 worker & 1 openSession!
      await manager.uninstallPlugin('fy1.platform-mockdm', false)
      await waitFor(() => relay.stateOf('mockdm:100') === 'closed')
      const restored = await manager.restoreBundledPlugins('fy1.platform-mockdm')
      expect(restored.restored).toEqual(['fy1.platform-mockdm'])
      await waitFor(() => mainMsgs.includes('live-msg-3') && pipMsgs.includes('live-msg-3'), 10_000)
      expect(forkCount).toBe(3)
      expect(Number(fs.readFileSync(counterFile, 'utf8').trim())).toBe(3)

      unsubMain()
      unsubPip()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 30_000)

  it('[Track3-R3] duplicate setEnabled(id, true) while lazy activation is starting keeps worker/generation intact AND publishes starting before running', async () => {
    const userDataDir = makeTempDir('fy1-t3-r3-ud-')
    const openCountFile = path.join(userDataDir, 'slow-open-count.txt')
    fs.writeFileSync(openCountFile, '0')
    const slowPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.lazy-slow-enable',
        name: 'Lazy Slow Enable',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'slowtv', label: 'SlowTV', domains: ['slowtv.example'], capabilities: ['stream', 'danmaku'] }],
      },
      `
import fs from 'node:fs';
export async function activate(ctx) {
  await new Promise(r => setTimeout(r, 240));
  ctx.platform.register({
    id: 'slowtv',
    label: 'SlowTV',
    domains: ['slowtv.example'],
    capabilities: ['stream', 'danmaku'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'slowtv', url: 'https://slowtv.example/live.m3u8', kind: 'hls', label: 'Slow', channel: '1', requiresProxy: true } };
    },
    danmaku: {
      async openSession(_req, emit) {
        const next = Number(fs.readFileSync(${JSON.stringify(openCountFile)}, 'utf8').trim()) + 1;
        fs.writeFileSync(${JSON.stringify(openCountFile)}, String(next));
        emit.state('connected');
        emit.message({ id: 'slow-' + next, text: 'slow-msg-' + next, username: 'U', color: 0xffffff, level: 1, receivedAt: Date.now(), room: 'slowtv:1', system: false, platform: 'slowtv' });
      },
      async closeSession() {},
    },
  });
}
`,
    )

    const seed = new PluginManager({ userDataDir, workerEntryPath: builtWorkerPath, forkWorker: e => forkRealPluginWorker(e) })
    try {
      await seed.start()
      await seed.loadDevDirectory(slowPluginDir)
    } finally {
      await seed.dispose()
    }

    let forkCount = 0
    const observedHostStates: string[] = []
    const ownerEvents: Array<{ state: string; reason: string; generation: number | null }> = []
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    platformHost.onPlatformOwnerChanged(ev => {
      if (ev.platformId === 'slowtv') {
        ownerEvents.push({ state: ev.state, reason: ev.reason, generation: ev.generation })
      }
    })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      onStateChanged: (snap) => {
        const st = snap.plugins.find(p => p.id === 'fy1.lazy-slow-enable')?.hostState
        if (st) observedHostStates.push(st)
      },
      forkWorker: (e) => {
        forkCount += 1
        return forkRealPluginWorker(e)
      },
    })
    const relay = new DanmakuRelay({ platformHost })

    try {
      await manager.start()
      expect(forkCount).toBe(0)
      expect(platformHost.getPlatformState('slowtv')).toBe('dormant')
      ownerEvents.length = 0
      observedHostStates.length = 0

      const dmMsgs: string[] = []
      const unsub = relay.subscribe('slowtv:1', {
        write: (ev, data) => { if (ev === 'danmaku') dmMsgs.push((data as ChatMessage).text) },
        close: () => {},
      })!

      // NB3: Settings UI immediately receives `'starting'` snapshot before activation finishes!
      await waitFor(() => observedHostStates.includes('starting'))
      expect(observedHostStates.includes('running')).toBe(false)
      const startingGen = platformHost.getPlatformCatalog().find(p => p.id === 'slowtv')?.ownerGeneration
      expect(typeof startingGen).toBe('number')
      expect(startingGen!).toBeGreaterThan(0)

      // Blocker 3: Fire duplicate `setEnabled(id, true)` while activation is `'starting'`!
      const dupEnableSummary = await manager.setEnabled('fy1.lazy-slow-enable', true)
      await waitFor(() => dmMsgs.includes('slow-msg-1'))

      // Verify starting was published BEFORE running (NB3)
      const firstStartingIdx = observedHostStates.indexOf('starting')
      const firstRunningIdx = observedHostStates.indexOf('running')
      expect(firstStartingIdx).toBeGreaterThanOrEqual(0)
      expect(firstRunningIdx).toBeGreaterThan(firstStartingIdx)

      // Verify worker was NOT orphaned and ownership was NOT reset back to dormant!
      expect(dupEnableSummary.hostState).toBe('running')
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.lazy-slow-enable')?.hostState).toBe('running')
      expect(platformHost.getPlatformState('slowtv')).toBe('ready')
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'slowtv')?.ownerGeneration).toBe(startingGen)
      expect(forkCount).toBe(1)
      expect(Number(fs.readFileSync(openCountFile, 'utf8').trim())).toBe(1)
      expect(ownerEvents.some(e => e.state === 'dormant')).toBe(false)

      // Verify the single live worker still serves calls directly with 0 extra forks!
      const resolved = await platformHost.resolveStream('slowtv', { input: 'https://slowtv.example/1', platform: 'slowtv' })
      expect(resolved?.ok).toBe(true)
      expect(forkCount).toBe(1)

      unsub()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 20_000)

  it('[Track3-R4] concurrent idle lazy reloadPlugin atomically resolves cross-plugin conflict and rolls back cleanly on conflict or registry failure', async () => {
    const userDataDir = makeTempDir('fy1-t3-r4-ud-')
    const alphaDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-alpha',
        name: 'Dev Alpha',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'alphatv', label: 'AlphaTV', domains: ['alpha.example'], capabilities: ['stream'] }],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'alphatv',
    label: 'AlphaTV',
    domains: ['alpha.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'alphatv', url: 'https://alpha.example/live.m3u8', kind: 'hls', label: 'Alpha', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )
    const betaDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-beta',
        name: 'Dev Beta',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'betatv', label: 'BetaTV', domains: ['beta.example'], capabilities: ['stream'] }],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'betatv',
    label: 'BetaTV',
    domains: ['beta.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return { ok: true, stream: { platform: 'betatv', url: 'https://beta.example/live.m3u8', kind: 'hls', label: 'Beta', channel: '1', requiresProxy: true } };
    },
  });
}
`,
    )

    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => forkRealPluginWorker(e),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(alphaDir)
      await manager.loadDevDirectory(betaDir)

      // Both workers are running & ready (so idle lazy reload will hit `await stopPluginWorker`!).
      expect(platformHost.getPlatformState('alphatv')).toBe('ready')
      expect(platformHost.getPlatformState('betatv')).toBe('ready')
      const alphaBefore = manager.snapshot().plugins.find(p => p.id === 'fy1.dev-alpha')!
      const betaBefore = manager.snapshot().plugins.find(p => p.id === 'fy1.dev-beta')!
      const alphaGenBefore = platformHost.getPlatformCatalog().find(p => p.id === 'alphatv')!.ownerGeneration!
      const betaGenBefore = platformHost.getPlatformCatalog().find(p => p.id === 'betatv')!.ownerGeneration!

      // Mutate BOTH dev manifests on disk to add the exact same newly claimed platform `'sharedtv'`!
      fs.writeFileSync(path.join(alphaDir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-alpha',
        name: 'Dev Alpha',
        version: '1.0.1',
        backend: 'backend.mjs',
        platforms: [
          { id: 'alphatv', label: 'AlphaTV', domains: ['alpha.example'], capabilities: ['stream'] },
          { id: 'sharedtv', label: 'SharedTV', domains: ['shared.example'], capabilities: ['stream'] },
        ],
      }))
      fs.writeFileSync(path.join(betaDir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-beta',
        name: 'Dev Beta',
        version: '1.0.1',
        backend: 'backend.mjs',
        platforms: [
          { id: 'betatv', label: 'BetaTV', domains: ['beta.example'], capabilities: ['stream'] },
          { id: 'sharedtv', label: 'SharedTV', domains: ['shared.example'], capabilities: ['stream'] },
        ],
      }))

      // Fire BOTH reloads concurrently!
      const [alphaRes, betaRes] = await Promise.allSettled([
        manager.reloadPlugin('fy1.dev-alpha'),
        manager.reloadPlugin('fy1.dev-beta'),
      ])
      const fulfilledCount = [alphaRes, betaRes].filter(r => r.status === 'fulfilled').length
      const rejected = [alphaRes, betaRes].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(fulfilledCount).toBe(1)
      expect(rejected).toHaveLength(1)
      expect((rejected[0]!.reason as { code?: string }).code).toBe('platform-conflict')

      const winnerId = alphaRes.status === 'fulfilled' ? 'fy1.dev-alpha' : 'fy1.dev-beta'
      const loserId = alphaRes.status === 'rejected' ? 'fy1.dev-alpha' : 'fy1.dev-beta'
      const loserPlat = loserId === 'fy1.dev-alpha' ? 'alphatv' : 'betatv'
      const loserBefore = loserId === 'fy1.dev-alpha' ? alphaBefore : betaBefore
      const loserGenBefore = loserId === 'fy1.dev-alpha' ? alphaGenBefore : betaGenBefore

      // Winner owns sharedtv in dormant state, idle worker stopped.
      expect(platformHost.getOwnerPluginId('sharedtv')).toBe(winnerId)
      expect(platformHost.getPlatformState('sharedtv')).toBe('dormant')
      expect(manager.snapshot().plugins.find(p => p.id === winnerId)?.hostState).toBe('idle')

      // Loser's record, updatedAt, generation, original platform ownership, AND live worker remain 100% intact!
      const loserAfter = manager.snapshot().plugins.find(p => p.id === loserId)!
      expect(loserAfter.generation).toBe(loserBefore.generation)
      expect(loserAfter.updatedAt).toBe(loserBefore.updatedAt)
      expect(loserAfter.version).toBe('1.0.0')
      expect(loserAfter.hostState).toBe('running')
      expect(platformHost.getOwnerPluginId(loserPlat)).toBe(loserId)
      expect(platformHost.getPlatformState(loserPlat)).toBe('ready')
      expect(platformHost.getPlatformCatalog().find(p => p.id === loserPlat)?.ownerGeneration).toBe(loserGenBefore)

      // Loser's live worker still resolves streams without error!
      const loserStream = await platformHost.resolveStream(loserPlat, { input: `https://${loserPlat}.example/1`, platform: loserPlat })
      expect(loserStream?.ok).toBe(true)

      // Also verify saveRegistry() failure rollback leaves loser intact without leaking any new platform!
      fs.writeFileSync(path.join(loserId === 'fy1.dev-alpha' ? alphaDir : betaDir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: loserId,
        name: loserBefore.name,
        version: '1.0.2',
        backend: 'backend.mjs',
        platforms: [
          { id: loserPlat, label: loserPlat, domains: [`${loserPlat}.example`], capabilities: ['stream'] },
          { id: 'rollbacktv', label: 'RollbackTV', domains: ['rollback.example'], capabilities: ['stream'] },
        ],
      }))
      const saveSpy = vi.spyOn(manager as unknown as { saveRegistry: () => void }, 'saveRegistry').mockImplementationOnce(() => {
        throw new Error('simulated-registry-write-error')
      })
      await expect(manager.reloadPlugin(loserId)).rejects.toThrow('simulated-registry-write-error')
      saveSpy.mockRestore()

      expect(platformHost.isPluginOwned('rollbacktv')).toBe(false)
      expect(platformHost.getOwnerPluginId(loserPlat)).toBe(loserId)
      expect(platformHost.getPlatformState(loserPlat)).toBe('ready')
      expect(platformHost.getPlatformCatalog().find(p => p.id === loserPlat)?.ownerGeneration).toBe(loserGenBefore)
      expect(manager.snapshot().plugins.find(p => p.id === loserId)?.updatedAt).toBe(loserBefore.updatedAt)
      expect(manager.snapshot().plugins.find(p => p.id === loserId)?.version).toBe('1.0.0')
    } finally {
      await manager.dispose()
    }
  }, 25_000)

  it('[Track3-R5] NB1 FollowingService cancels/releases callers waiting on barrier AND NB2 DanmakuRelay awaits catalog barrier cleanly', async () => {
    const userDataDir = makeTempDir('fy1-t3-r5-ud-')
    const bundledDir = makeTempDir('fy1-t3-r5-bundled-')
    const { createHash } = await import('node:crypto')
    const openCountFile = path.join(userDataDir, 'nb2-open.txt')
    fs.writeFileSync(openCountFile, '0')

    const mockZip = createZipBuffer({
      'plugin.json': JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.platform-nbtest',
        name: 'NBTest',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'nbplat', label: 'NBPlat', domains: ['nb.example'], capabilities: ['danmaku', 'following'] }],
      }),
      'backend.mjs': `
import fs from 'node:fs';
export function activate(ctx) {
  ctx.platform.register({
    id: 'nbplat',
    label: 'NBPlat',
    domains: ['nb.example'],
    capabilities: ['danmaku', 'following'],
    danmaku: {
      async openSession(_req, emit) {
        const next = Number(fs.readFileSync(${JSON.stringify(openCountFile)}, 'utf8').trim()) + 1;
        fs.writeFileSync(${JSON.stringify(openCountFile)}, String(next));
        emit.state('connected');
        emit.message({ id: 'nb-' + next, text: 'nb-hello-' + next, username: 'U', color: 0xffffff, level: 1, receivedAt: Date.now(), room: 'nbplat:7', system: false, platform: 'nbplat' });
      },
      async closeSession() {},
    },
    following: {
      async getSourceStatus() {
        return { platform: 'nbplat', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true };
      },
      async readFollowing() {
        return {
          platform: 'nbplat',
          checkedAt: Date.now(),
          coverage: 'complete',
          feedScope: 'all',
          supportsLiveStatus: true,
          channels: [{ id: 'nbplat:7', platform: 'nbplat', input: 'https://nb.example/7', roomId: '7', nickname: 'NB主播', title: '开播中', status: 'live' }],
          notice: null,
        };
      },
    },
  });
}
`,
    })
    fs.writeFileSync(path.join(bundledDir, 'platform-nbtest.fy'), mockZip)
    fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: [{
        slug: 'platform-nbtest',
        id: 'fy1.platform-nbtest',
        name: 'NBTest',
        version: '1.0.0',
        file: 'platform-nbtest.fy',
        sha256: createHash('sha256').update(mockZip).digest('hex'),
        bytes: mockZip.length,
      }],
    }))

    let forkCount = 0
    let builtinRelayClientCalls = 0
    const platformHost = new PlatformHostRouter({
      builtinPlatformsEnabled: false,
      deferCatalogReady: true,
      readyTimeoutMs: 5_000,
    })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: bundledDir,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => {
        forkCount += 1
        return forkRealPluginWorker(e)
      },
    })
    const following = new FollowingService({ platformHost })
    const relay = new DanmakuRelay({
      platformHost,
      createClient: () => {
        builtinRelayClientCalls += 1
        return { state: 'connected', connect() {}, close() {} }
      },
    })

    try {
      expect(platformHost.isCatalogPrepared()).toBe(false)

      // NB1: Start 3 FollowingService.read() calls while catalog is pending; cancel #1 and releaseSender #2!
      const t0 = Date.now()
      const pCancel = following.read({ platform: 'nbplat' as FollowingPlatform, requestId: 'req-nb1-cancel' }, 101)
      const pRelease = following.read({ platform: 'nbplat' as FollowingPlatform, requestId: 'req-nb1-release' }, 102)
      const pSibling = following.read({ platform: 'nbplat' as FollowingPlatform, requestId: 'req-nb1-keep' }, 103)

      expect(following.cancel('req-nb1-cancel', 101)).toEqual({ cancelled: true })
      following.releaseSender(102)

      await expect(pCancel).rejects.toMatchObject({ code: 'cancelled' })
      await expect(pRelease).rejects.toMatchObject({ code: 'cancelled' })
      expect(Date.now() - t0).toBeLessThan(1_000) // Cancelled immediately without waiting 5s barrier timeout!

      // NB2 (success path): Subscribe DanmakuRelay while catalog is still pending!
      const dmMsgs: string[] = []
      const unsub = relay.subscribe('nbplat:7', {
        write: (ev, data) => { if (ev === 'danmaku') dmMsgs.push((data as ChatMessage).text) },
        close: () => {},
      })!
      expect(relay.stateOf('nbplat:7')).toBe('connecting')
      expect(builtinRelayClientCalls).toBe(0)
      expect(forkCount).toBe(0)

      // Release startup barrier -> both sibling Following read AND pending Danmaku room succeed with strictly 1 worker & 1 openSession!
      await manager.prepareStaticCatalog()
      const siblingResult = await pSibling
      expect(siblingResult.channels).toHaveLength(1)
      expect(siblingResult.channels[0]?.nickname).toBe('NB主播')
      await waitFor(() => dmMsgs.includes('nb-hello-1'))
      expect(forkCount).toBe(1)
      expect(Number(fs.readFileSync(openCountFile, 'utf8').trim())).toBe(1)
      expect(builtinRelayClientCalls).toBe(0)
      unsub()
    } finally {
      relay.closeAll()
      following.dispose()
      await manager.dispose()
    }
  }, 25_000)

  it('[Track3-R6] emits released owner-change events when reload/upgrade drops platforms on non-worker or error branches', async () => {
    const userDataDir = makeTempDir('fy1-t3-r6-ud-')
    const devDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-drop',
        name: 'Dev Drop',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [
          { id: 'dropa', label: 'DropA', domains: ['dropa.example'], capabilities: ['stream', 'danmaku'] },
          { id: 'dropb', label: 'DropB', domains: ['dropb.example'], capabilities: ['stream', 'danmaku'] },
        ],
      },
      `
export function activate(ctx) {
  for (const id of ['dropa', 'dropb']) {
    ctx.platform.register({
      id,
      label: id.toUpperCase(),
      domains: [id + '.example'],
      capabilities: ['stream', 'danmaku'],
      danmaku: {
        async openSession(_req, emit) {
          emit.state('connected');
          emit.message({ id: id + '-1', text: 'hi-' + id, username: 'U', color: 0xffffff, level: 1, receivedAt: Date.now(), room: id + ':1', system: false, platform: id });
        },
        async closeSession() {},
      },
    });
  }
}
`,
    )
    // Add a valid frontend asset so dropping backend + platforms remains a valid frontend-only plugin!
    fs.writeFileSync(path.join(devDir, 'frontend.mjs'), 'export function mount() {}')

    const events: Array<{ platformId: string; pluginId: string | null; state: string; reason: string }> = []
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    platformHost.onPlatformOwnerChanged(ev => {
      events.push({ platformId: ev.platformId, pluginId: ev.pluginId, state: ev.state, reason: ev.reason })
    })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => forkRealPluginWorker(e),
    })
    const relay = new DanmakuRelay({ platformHost })

    try {
      await manager.start()
      await manager.loadDevDirectory(devDir)
      expect(platformHost.getPlatformState('dropa')).toBe('ready')
      expect(platformHost.getPlatformState('dropb')).toBe('ready')

      const dmMsgsB: string[] = []
      const unsubB = relay.subscribe('dropb:1', {
        write: (ev, data) => { if (ev === 'danmaku') dmMsgsB.push((data as ChatMessage).text) },
        close: () => {},
      })!
      await waitFor(() => dmMsgsB.includes('hi-dropb'))

      // Case 1: Reload drops `'dropb'` while keeping `'dropa'` AND removing backend (missing backend -> error/failed branch).
      events.length = 0
      fs.writeFileSync(path.join(devDir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-drop',
        name: 'Dev Drop',
        version: '1.0.1',
        frontend: 'frontend.mjs',
        platforms: [
          { id: 'dropa', label: 'DropA', domains: ['dropa.example'], capabilities: ['stream', 'danmaku'] },
        ],
      }))
      await manager.reloadPlugin('fy1.dev-drop')

      expect(events).toContainEqual({ platformId: 'dropb', pluginId: null, state: 'missing', reason: 'released' })
      expect(events).toContainEqual({ platformId: 'dropa', pluginId: 'fy1.dev-drop', state: 'failed', reason: 'failed' })
      expect(platformHost.isPluginOwned('dropb')).toBe(false)
      await waitFor(() => relay.stateOf('dropb:1') === 'closed')

      // Case 2: Reload drops ALL remaining platforms (`platforms: []`, frontend-only non-worker branch) -> emits `'released'` for `'dropa'`!
      events.length = 0
      fs.writeFileSync(path.join(devDir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-drop',
        name: 'Dev Drop',
        version: '1.0.2',
        frontend: 'frontend.mjs',
      }))
      await manager.reloadPlugin('fy1.dev-drop')
      expect(events).toContainEqual({ platformId: 'dropa', pluginId: null, state: 'missing', reason: 'released' })
      expect(platformHost.isPluginOwned('dropa')).toBe(false)

      // Case 3: Installed `.fy` archive upgrade (`installPackageBuffer`, `startWorker: true`) drops platform while switching to frontend-only!
      const v1Zip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.pkg-drop',
          name: 'Pkg Drop',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'pkgdrop', label: 'PkgDrop', domains: ['pkgdrop.example'], capabilities: ['stream', 'danmaku'] }],
        }),
        'backend.mjs': `
export function activate(ctx) {
  ctx.platform.register({
    id: 'pkgdrop',
    label: 'PkgDrop',
    domains: ['pkgdrop.example'],
    capabilities: ['stream', 'danmaku'],
    danmaku: {
      async openSession(_req, emit) {
        emit.state('connected');
        emit.message({ id: 'pkg-1', text: 'hi-pkgdrop', username: 'U', color: 0xffffff, level: 1, receivedAt: Date.now(), room: 'pkgdrop:1', system: false, platform: 'pkgdrop' });
      },
      async closeSession() {},
    },
  });
}
`,
      })
      await manager.installPackageBuffer(v1Zip)
      expect(platformHost.getPlatformState('pkgdrop')).toBe('ready')
      const pkgMsgs: string[] = []
      const unsubPkg = relay.subscribe('pkgdrop:1', {
        write: (ev, data) => { if (ev === 'danmaku') pkgMsgs.push((data as ChatMessage).text) },
        close: () => {},
      })!
      await waitFor(() => pkgMsgs.includes('hi-pkgdrop'))

      events.length = 0
      const v2Zip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.pkg-drop',
          name: 'Pkg Drop',
          version: '1.0.1',
          frontend: 'frontend.mjs',
        }),
        'frontend.mjs': 'export function mount() {}',
      })
      await manager.installPackageBuffer(v2Zip)
      expect(events).toContainEqual({ platformId: 'pkgdrop', pluginId: null, state: 'missing', reason: 'released' })
      expect(platformHost.isPluginOwned('pkgdrop')).toBe(false)
      await waitFor(() => relay.stateOf('pkgdrop:1') === 'closed')

      // Case 4: Installed `.fy` archive upgrade (`startWorker: true`) drops one platform while keeping another WITH missing backend!
      const v3Zip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.pkg-drop',
          name: 'Pkg Drop',
          version: '1.0.2',
          backend: 'backend.mjs',
          platforms: [
            { id: 'pkgkeep', label: 'PkgKeep', domains: ['pkgkeep.example'], capabilities: ['stream'] },
            { id: 'pkgloss', label: 'PkgLoss', domains: ['pkgloss.example'], capabilities: ['stream'] },
          ],
        }),
        'backend.mjs': `
export function activate(ctx) {
  for (const id of ['pkgkeep', 'pkgloss']) {
    ctx.platform.register({ id, label: id, domains: [id + '.example'], capabilities: ['stream'] });
  }
}
`,
      })
      await manager.installPackageBuffer(v3Zip)
      expect(platformHost.getPlatformState('pkgkeep')).toBe('ready')
      expect(platformHost.getPlatformState('pkgloss')).toBe('ready')

      events.length = 0
      const v4NoBackendZip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.pkg-drop',
          name: 'Pkg Drop',
          version: '1.0.3',
          frontend: 'frontend.mjs',
          platforms: [
            { id: 'pkgkeep', label: 'PkgKeep', domains: ['pkgkeep.example'], capabilities: ['stream'] },
          ],
        }),
        'frontend.mjs': 'export function mount() {}',
      })
      await manager.installPackageBuffer(v4NoBackendZip)
      expect(events).toContainEqual({ platformId: 'pkgloss', pluginId: null, state: 'missing', reason: 'released' })
      expect(events).toContainEqual({ platformId: 'pkgkeep', pluginId: 'fy1.pkg-drop', state: 'failed', reason: 'failed' })
      expect(platformHost.isPluginOwned('pkgloss')).toBe(false)

      // Case 5: `loadDevDirectory` else branch (partial drop + missing backend) emits `released` + `failed`!
      const devDir2 = writeDevPlugin(
        {
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.dev-load-drop',
          name: 'Dev Load Drop',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [
            { id: 'ldkeep', label: 'LDKeep', domains: ['ldkeep.example'], capabilities: ['stream'] },
            { id: 'lddrop', label: 'LDDrop', domains: ['lddrop.example'], capabilities: ['stream'] },
          ],
        },
        `
export function activate(ctx) {
  for (const id of ['ldkeep', 'lddrop']) {
    ctx.platform.register({ id, label: id, domains: [id + '.example'], capabilities: ['stream'] });
  }
}
`,
      )
      fs.writeFileSync(path.join(devDir2, 'frontend.mjs'), 'export function mount() {}')
      await manager.loadDevDirectory(devDir2)
      expect(platformHost.getPlatformState('ldkeep')).toBe('ready')
      expect(platformHost.getPlatformState('lddrop')).toBe('ready')

      events.length = 0
      fs.writeFileSync(path.join(devDir2, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-load-drop',
        name: 'Dev Load Drop',
        version: '1.0.1',
        frontend: 'frontend.mjs',
        platforms: [
          { id: 'ldkeep', label: 'LDKeep', domains: ['ldkeep.example'], capabilities: ['stream'] },
        ],
      }))
      await manager.loadDevDirectory(devDir2)
      expect(events).toContainEqual({ platformId: 'lddrop', pluginId: null, state: 'missing', reason: 'released' })
      expect(events).toContainEqual({ platformId: 'ldkeep', pluginId: 'fy1.dev-load-drop', state: 'failed', reason: 'failed' })
      expect(platformHost.isPluginOwned('lddrop')).toBe(false)

      // Case 6: `setEnabled` else branch (recovering failed plugin whose manifest dropped a platform & still lacks backend)!
      const devDir3 = writeDevPlugin(
        {
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.dev-set-drop',
          name: 'Dev Set Drop',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [
            { id: 'sdkeep', label: 'SDKeep', domains: ['sdkeep.example'], capabilities: ['stream'] },
            { id: 'sddrop', label: 'SDDrop', domains: ['sddrop.example'], capabilities: ['stream'] },
          ],
        },
        `
export function activate(ctx) {
  for (const id of ['sdkeep', 'sddrop']) {
    ctx.platform.register({ id, label: id, domains: [id + '.example'], capabilities: ['stream'] });
  }
}
`,
      )
      await manager.loadDevDirectory(devDir3)
      expect(platformHost.getPlatformState('sdkeep')).toBe('ready')
      expect(platformHost.getPlatformState('sddrop')).toBe('ready')
      // Delete backend.mjs and reload -> puts plugin in `status: 'error'` while still owning `['sdkeep', 'sddrop']`!
      fs.rmSync(path.join(devDir3, 'backend.mjs'))
      await manager.reloadPlugin('fy1.dev-set-drop')
      expect(platformHost.getPlatformState('sdkeep')).toBe('failed')
      expect(platformHost.getPlatformState('sddrop')).toBe('failed')

      events.length = 0
      fs.writeFileSync(path.join(devDir3, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-set-drop',
        name: 'Dev Set Drop',
        version: '1.0.1',
        backend: 'backend.mjs',
        platforms: [
          { id: 'sdkeep', label: 'SDKeep', domains: ['sdkeep.example'], capabilities: ['stream'] },
        ],
      }))
      await manager.setEnabled('fy1.dev-set-drop', true)
      expect(events).toContainEqual({ platformId: 'sddrop', pluginId: null, state: 'missing', reason: 'released' })
      expect(events).toContainEqual({ platformId: 'sdkeep', pluginId: 'fy1.dev-set-drop', state: 'failed', reason: 'failed' })
      expect(platformHost.isPluginOwned('sddrop')).toBe(false)

      unsubB()
      unsubPkg()
    } finally {
      relay.closeAll()
      await manager.dispose()
    }
  }, 25_000)

  it('[Track3-R7] DanmakuRelay preserves catalog-pending across migratePlatform/refreshPlatform and recovers catalog-failed rooms on subscribe once catalog prepares', async () => {
    const { createHash } = await import('node:crypto')
    const userDataDir = makeTempDir('fy1-t3-r7-ud-')
    const bundledDir = makeTempDir('fy1-t3-r7-bundled-')
    const openCountFile = path.join(userDataDir, 'r7-open.txt')
    fs.writeFileSync(openCountFile, '0')

    const mockZip = createZipBuffer({
      'plugin.json': JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.platform-r7dm',
        name: 'R7DM',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'r7dm', label: 'R7DM', domains: ['r7dm.example'], capabilities: ['danmaku'] }],
      }),
      'backend.mjs': `
import fs from 'node:fs';
export function activate(ctx) {
  ctx.platform.register({
    id: 'r7dm',
    label: 'R7DM',
    domains: ['r7dm.example'],
    capabilities: ['danmaku'],
    danmaku: {
      async openSession(_req, emit) {
        const next = Number(fs.readFileSync(${JSON.stringify(openCountFile)}, 'utf8').trim()) + 1;
        fs.writeFileSync(${JSON.stringify(openCountFile)}, String(next));
        emit.state('connected');
        emit.message({ id: 'r7-' + next, text: 'r7-msg-' + next, username: 'U', color: 0xffffff, level: 1, receivedAt: Date.now(), room: 'r7dm:1', system: false, platform: 'r7dm' });
      },
      async closeSession() {},
    },
  });
}
`,
    })
    fs.writeFileSync(path.join(bundledDir, 'platform-r7dm.fy'), mockZip)
    fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: [{
        slug: 'platform-r7dm',
        id: 'fy1.platform-r7dm',
        name: 'R7DM',
        version: '1.0.0',
        file: 'platform-r7dm.fy',
        sha256: createHash('sha256').update(mockZip).digest('hex'),
        bytes: mockZip.length,
      }],
    }))

    // Part A: refreshPlatform + migratePlatform while catalog is pending MUST NOT overwrite `'catalog-pending'`!
    let forkCountA = 0
    let builtinCallsA = 0
    const hostA = new PlatformHostRouter({ builtinPlatformsEnabled: true, deferCatalogReady: true, readyTimeoutMs: 5_000 })
    const managerA = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: bundledDir,
      platformHost: hostA,
      builtinPlatformsEnabled: true,
      forkWorker: (e) => { forkCountA += 1; return forkRealPluginWorker(e) },
    })
    const relayA = new DanmakuRelay({
      platformHost: hostA,
      createClient: () => {
        builtinCallsA += 1
        return { state: 'connected', connect() {}, close() {} }
      },
    })

    try {
      const msgsA: string[] = []
      const unsubA = relayA.subscribe('r7dm:1', {
        write: (ev, data) => { if (ev === 'danmaku') msgsA.push((data as ChatMessage).text) },
        close: () => {},
      })!
      expect(relayA.stateOf('r7dm:1')).toBe('connecting')

      // Trigger BOTH refreshPlatform and migratePlatform while catalog is still pending!
      relayA.refreshPlatform('r7dm')
      relayA.migratePlatform('r7dm')
      expect(relayA.stateOf('r7dm:1')).toBe('connecting')
      expect(builtinCallsA).toBe(0)
      expect(forkCountA).toBe(0)

      // Now finish catalog seeding -> pending room connects strictly once to real plugin worker!
      await managerA.prepareStaticCatalog()
      await waitFor(() => msgsA.includes('r7-msg-1'))
      expect(forkCountA).toBe(1)
      expect(Number(fs.readFileSync(openCountFile, 'utf8').trim())).toBe(1)
      expect(builtinCallsA).toBe(0)
      unsubA()
    } finally {
      relayA.closeAll()
      await managerA.dispose()
    }

    // Part B: Room timed out into `'catalog-failed'`, then catalog later becomes ready -> new `subscribe()` rebuilds & connects cleanly!
    const udB = makeTempDir('fy1-t3-r7-udb-')
    let forkCountB = 0
    let builtinCallsB = 0
    const hostB = new PlatformHostRouter({ builtinPlatformsEnabled: false, deferCatalogReady: true, readyTimeoutMs: 50 })
    const managerB = new PluginManager({
      userDataDir: udB,
      workerEntryPath: builtWorkerPath,
      bundledPluginsDir: bundledDir,
      platformHost: hostB,
      builtinPlatformsEnabled: false,
      forkWorker: (e) => { forkCountB += 1; return forkRealPluginWorker(e) },
    })
    const relayB = new DanmakuRelay({
      platformHost: hostB,
      createClient: () => {
        builtinCallsB += 1
        return { state: 'connected', connect() {}, close() {} }
      },
    })

    try {
      const states1: string[] = []
      const msgs1: string[] = []
      const unsub1 = relayB.subscribe('r7dm:1', {
        write: (ev, data) => {
          if (ev === 'state') states1.push((data as { state: string }).state)
          if (ev === 'danmaku') msgs1.push((data as ChatMessage).text)
        },
        close: () => {},
      })!
      await waitFor(() => states1.includes('closed'))
      expect(relayB.stateOf('r7dm:1')).toBe('closed')
      expect(forkCountB).toBe(0)

      // Now catalog finishes preparing!
      await managerB.prepareStaticCatalog()
      expect(hostB.isCatalogPrepared()).toBe(true)

      // A new subscriber joins the existing `'catalog-failed'` room -> rebuilds cleanly and delivers live messages to both!
      const msgs2: string[] = []
      const unsub2 = relayB.subscribe('r7dm:1', {
        write: (ev, data) => { if (ev === 'danmaku') msgs2.push((data as ChatMessage).text) },
        close: () => {},
      })!
      await waitFor(() => msgs1.includes('r7-msg-2') && msgs2.includes('r7-msg-2'))
      expect(forkCountB).toBe(1)
      expect(builtinCallsB).toBe(0)

      unsub1()
      unsub2()
    } finally {
      relayB.closeAll()
      await managerB.dispose()
    }
  }, 25_000)

  it('[Track3-R8] commits and emits platform release synchronously BEFORE stopping old worker so concurrent plugin takeover is never cancelled and saveRegistry rollback never conflicts', async () => {
    const userDataDir = makeTempDir('fy1-t3-r8-ud-')
    const pkgDir = makeTempDir('fy1-t3-r8-pkg-')

    // Controllable worker-stop gate: pauses `shutdown` delivery for `holdPluginId` until `releaseHold()` is called.
    let holdPluginId: string | null = null
    let shutdownHeldCount = 0
    let onShutdownHeld: (() => void) | null = null
    let pendingShutdownForward: (() => void) | null = null

    const releaseHold = () => {
      holdPluginId = null
      const fn = pendingShutdownForward
      pendingShutdownForward = null
      fn?.()
    }

    const wrapFork = (entry: string, pluginId?: string): PluginWorkerProcessLike => {
      const real = forkRealPluginWorker(entry)
      return {
        postMessage(message: unknown) {
          if (
            pluginId
            && pluginId === holdPluginId
            && message
            && typeof message === 'object'
            && (message as { type?: unknown }).type === 'shutdown'
          ) {
            shutdownHeldCount += 1
            pendingShutdownForward = () => real.postMessage(message)
            const notify = onShutdownHeld
            onShutdownHeld = null
            notify?.()
            return
          }
          real.postMessage(message)
        },
        kill: () => real.kill(),
        on: (ev, listener) => real.on(ev as never, listener as never),
        once: (ev, listener) => real.once(ev as never, listener as never),
        get stderr() { return real.stderr },
      }
    }

    const makeProviderCode = (platformId: string, tag: string, slowMs = 0) => `
export function activate(ctx) {
  ctx.platform.register({
    id: ${JSON.stringify(platformId)},
    label: ${JSON.stringify(tag)},
    domains: [${JSON.stringify(`${platformId}.example`)}],
    capabilities: ['stream', 'search', 'following'],
    async resolveStream() {
      return { ok: true, stream: { platform: ${JSON.stringify(platformId)}, url: 'https://' + ${JSON.stringify(platformId)} + '.example/' + ${JSON.stringify(tag)} + '.m3u8', kind: 'hls', label: ${JSON.stringify(tag)}, channel: '1', requiresProxy: true } };
    },
    search: {
      async search(req, signal) {
        if (${slowMs} > 0) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, ${slowMs});
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
          });
        }
        return [{ roomId: '1', url: 'https://' + ${JSON.stringify(platformId)} + '.example/1', nickname: 'Host-' + ${JSON.stringify(tag)}, title: req.query, status: 'live', viewerCount: 10 }];
      },
    },
    following: {
      async getSourceStatus() {
        return { platform: ${JSON.stringify(platformId)}, loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true };
      },
      async readFollowing(_req, signal) {
        if (${slowMs} > 0) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, ${slowMs});
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
          });
        }
        return {
          platform: ${JSON.stringify(platformId)},
          checkedAt: Date.now(),
          coverage: 'complete',
          feedScope: 'all',
          supportsLiveStatus: true,
          channels: [{ id: ${JSON.stringify(platformId)} + ':1', platform: ${JSON.stringify(platformId)}, input: 'https://' + ${JSON.stringify(platformId)} + '.example/1', roomId: '1', nickname: 'Follow-' + ${JSON.stringify(tag)}, title: 'Live', status: 'live' }],
          notice: null,
        };
      },
    },
  });
}
`

    const events: Array<{ platformId: string; pluginId: string | null; state: string; reason: string }> = []
    const platformHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    platformHost.onPlatformOwnerChanged(ev => {
      events.push({ platformId: ev.platformId, pluginId: ev.pluginId, state: ev.state, reason: ev.reason })
    })
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: builtWorkerPath,
      platformHost,
      builtinPlatformsEnabled: false,
      forkWorker: wrapFork,
    })
    const searchService = new LiveSearchService({ platformHost })
    const followingService = new FollowingService({ platformHost })

    try {
      await manager.start()

      // ---- Part (a1): Upgrade via installPackageFromFile dropping `'swapx'` while worker stop is held ----
      const aV1Path = path.join(pkgDir, 'a-v1.fy')
      const aV2Path = path.join(pkgDir, 'a-v2.fy')
      fs.writeFileSync(aV1Path, createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-a',
          name: 'Swap A',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'swapx', label: 'SwapX', domains: ['swapx.example'], capabilities: ['stream', 'search', 'following'] }],
        }),
        'backend.mjs': makeProviderCode('swapx', 'A-v1'),
      }))
      fs.writeFileSync(aV2Path, createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-a',
          name: 'Swap A',
          version: '1.0.1',
          frontend: 'frontend.mjs',
        }),
        'frontend.mjs': 'export function mount() {}',
      }))
      const bZip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-b',
          name: 'Swap B',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'swapx', label: 'SwapX', domains: ['swapx.example'], capabilities: ['stream', 'search', 'following'] }],
        }),
        'backend.mjs': makeProviderCode('swapx', 'B-v1', 120),
      })

      await manager.installPackageFromFile(aV1Path)
      expect(platformHost.getOwnerPluginId('swapx')).toBe('fy1.swap-a')
      expect(platformHost.getPlatformState('swapx')).toBe('ready')

      events.length = 0
      let shutdownReached = false
      const shutdownReachedPromise = new Promise<void>(resolve => {
        onShutdownHeld = () => { shutdownReached = true; resolve() }
      })
      holdPluginId = 'fy1.swap-a'
      const upgradePromise = manager.installPackageFromFile(aV2Path)
      await shutdownReachedPromise
      expect(shutdownReached).toBe(true)

      // BEFORE A finishes stopping its old worker, `'swapx'` MUST ALREADY be released & persisted!
      expect(platformHost.isPluginOwned('swapx')).toBe(false)
      expect(events).toContainEqual({ platformId: 'swapx', pluginId: null, state: 'missing', reason: 'released' })

      // Plugin B takes over `'swapx'` and launches slow Search + Following WHILE A is still paused in stopPluginWorker!
      await manager.installPackageBuffer(bZip)
      expect(platformHost.getOwnerPluginId('swapx')).toBe('fy1.swap-b')
      const eventsCountAfterBClaim = events.length

      const bSearchPromise = searchService.search({ query: 'hero', platforms: ['swapx'] })
      const bFollowPromise = followingService.read({ platform: 'swapx' as FollowingPlatform, refresh: true }, 11)
      await new Promise(r => setTimeout(r, 30))

      // Now release A's shutdown while B's Search & Following are actively in flight!
      releaseHold()
      const [upgradedA, bSearchRes, bFollowRes] = await Promise.all([upgradePromise, bSearchPromise, bFollowPromise])
      expect(upgradedA.version).toBe('1.0.1')
      expect(upgradedA.hostState).toBe('idle')
      expect(bSearchRes.platforms[0]?.ok).toBe(true)
      expect(bSearchRes.items[0]?.nickname).toBe('Host-B-v1')
      expect(bFollowRes.channels[0]?.nickname).toBe('Follow-B-v1')
      // ZERO late `released` events emitted after B claimed `'swapx'`!
      expect(events.slice(eventsCountAfterBClaim).some(e => e.platformId === 'swapx' && e.reason === 'released')).toBe(false)

      // ---- Part (a2): reloadPlugin (`else` branch) dropping `'swapx2'` while worker stop is held ----
      const devA2Dir = writeDevPlugin(
        {
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.dev-swap-a2',
          name: 'Dev Swap A2',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'swapx2', label: 'SwapX2', domains: ['swapx2.example'], capabilities: ['stream', 'search', 'following'] }],
        },
        makeProviderCode('swapx2', 'A2-v1'),
      )
      fs.writeFileSync(path.join(devA2Dir, 'frontend.mjs'), 'export function mount() {}')
      await manager.loadDevDirectory(devA2Dir)
      expect(platformHost.getOwnerPluginId('swapx2')).toBe('fy1.dev-swap-a2')

      // Switch A2 to frontend-only (hits `reloadPlugin` `else` branch!)
      fs.writeFileSync(path.join(devA2Dir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dev-swap-a2',
        name: 'Dev Swap A2',
        version: '1.0.1',
        frontend: 'frontend.mjs',
      }))
      const b2Zip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-b2',
          name: 'Swap B2',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'swapx2', label: 'SwapX2', domains: ['swapx2.example'], capabilities: ['stream', 'search', 'following'] }],
        }),
        'backend.mjs': makeProviderCode('swapx2', 'B2-v1', 120),
      })

      events.length = 0
      const reloadHoldPromise = new Promise<void>(resolve => { onShutdownHeld = resolve })
      holdPluginId = 'fy1.dev-swap-a2'
      const reloadPromise = manager.reloadPlugin('fy1.dev-swap-a2')
      await reloadHoldPromise

      expect(platformHost.isPluginOwned('swapx2')).toBe(false)
      expect(events).toContainEqual({ platformId: 'swapx2', pluginId: null, state: 'missing', reason: 'released' })

      await manager.installPackageBuffer(b2Zip)
      const eventsCountAfterB2Claim = events.length
      const b2SearchPromise = searchService.search({ query: 'hero2', platforms: ['swapx2'] })
      const b2FollowPromise = followingService.read({ platform: 'swapx2' as FollowingPlatform, refresh: true }, 12)
      await new Promise(r => setTimeout(r, 30))

      releaseHold()
      const [reloadedA2, b2SearchRes, b2FollowRes] = await Promise.all([reloadPromise, b2SearchPromise, b2FollowPromise])
      expect(reloadedA2.version).toBe('1.0.1')
      expect(b2SearchRes.platforms[0]?.ok).toBe(true)
      expect(b2SearchRes.items[0]?.nickname).toBe('Host-B2-v1')
      expect(b2FollowRes.channels[0]?.nickname).toBe('Follow-B2-v1')
      expect(events.slice(eventsCountAfterB2Claim).some(e => e.platformId === 'swapx2' && e.reason === 'released')).toBe(false)

      // ---- Part (b): saveRegistry() failure during upgrade removing `'swapx3'` rolls back atomically with ZERO worker stop & ZERO conflict ----
      const a3V1Path = path.join(pkgDir, 'a3-v1.fy')
      const a3V2Path = path.join(pkgDir, 'a3-v2.fy')
      fs.writeFileSync(a3V1Path, createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-a3',
          name: 'Swap A3',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'swapx3', label: 'SwapX3', domains: ['swapx3.example'], capabilities: ['stream'] }],
        }),
        'backend.mjs': makeProviderCode('swapx3', 'A3-v1'),
      }))
      fs.writeFileSync(a3V2Path, createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-a3',
          name: 'Swap A3',
          version: '1.0.1',
          frontend: 'frontend.mjs',
        }),
        'frontend.mjs': 'export function mount() {}',
      }))
      await manager.installPackageFromFile(a3V1Path)
      const a3GenBefore = platformHost.getPlatformCatalog().find(p => p.id === 'swapx3')!.ownerGeneration!

      const prevShutdownHeld = shutdownHeldCount
      holdPluginId = 'fy1.swap-a3'
      const saveSpy = vi.spyOn(manager as unknown as { saveRegistry: () => void }, 'saveRegistry').mockImplementationOnce(() => {
        throw new Error('simulated-disk-full')
      })
      await expect(manager.installPackageFromFile(a3V2Path)).rejects.toThrow('simulated-disk-full')
      saveSpy.mockRestore()
      holdPluginId = null

      // Old worker was NEVER stopped, ownership/generation stayed intact, and B3 CANNOT hijack `'swapx3'`!
      expect(shutdownHeldCount).toBe(prevShutdownHeld)
      expect(platformHost.getOwnerPluginId('swapx3')).toBe('fy1.swap-a3')
      expect(platformHost.getPlatformState('swapx3')).toBe('ready')
      expect(platformHost.getPlatformCatalog().find(p => p.id === 'swapx3')?.ownerGeneration).toBe(a3GenBefore)
      const a3Stream = await platformHost.resolveStream('swapx3', { input: 'https://swapx3.example/1', platform: 'swapx3' })
      expect(a3Stream).toMatchObject({ ok: true, stream: { url: 'https://swapx3.example/A3-v1.m3u8' } })

      const b3Zip = createZipBuffer({
        'plugin.json': JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.swap-b3',
          name: 'Swap B3',
          version: '1.0.0',
          backend: 'backend.mjs',
          platforms: [{ id: 'swapx3', label: 'SwapX3', domains: ['swapx3.example'], capabilities: ['stream'] }],
        }),
        'backend.mjs': makeProviderCode('swapx3', 'B3-v1'),
      })
      await expect(manager.installPackageBuffer(b3Zip)).rejects.toMatchObject({ code: 'platform-conflict' })
    } finally {
      releaseHold()
      searchService.dispose()
      followingService.dispose()
      await manager.dispose()
    }
  }, 30_000)

  it('[Track4-1] enforces full routing matrix across dormant official plugins, disabled/failed mainstream & dedicated plugins, failed fallback, DASH rejection, direct headers, and safeMode', async () => {
    const activateCalls: string[] = []
    const resolveCalls: Array<{ pluginId: string; platformId: string; input: string }> = []
    const host = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    host.bindTransport({
      activatePlugin: async (pluginId) => { activateCalls.push(pluginId) },
      callPlatform: async (pluginId, _gen, platformId, operation, args) => {
        if (operation === 'resolveStream') {
          const req = args as { input: string }
          resolveCalls.push({ pluginId, platformId, input: req.input })
          return {
            ok: true,
            value: {
              ok: true,
              stream: {
                platform: platformId,
                url: `https://edge.example/${platformId}/live.m3u8`,
                kind: 'hls',
                label: platformId,
                channel: 'ch1',
                requiresProxy: false,
              },
            },
          }
        }
        return { ok: false, code: 'not-found', message: 'unsupported' }
      },
      openDanmakuSession: async () => ({ ok: true, value: undefined }),
      closeDanmakuSession: async () => {},
      queryDanmakuSession: async () => ({ ok: true, value: null }),
    })

    try {
      // 1. Seed all 7 official plugins as `'dormant'` (0 worker wakes).
      host.reserveDormantPlatforms('fy1.platform-douyu', [{ id: 'douyu', label: '斗鱼', domains: ['douyu.com', '*.douyu.com'], capabilities: ['stream', 'search'] }])
      host.reserveDormantPlatforms('fy1.platform-bilibili', [{ id: 'bilibili', label: '哔哩哔哩', domains: ['live.bilibili.com'], capabilities: ['stream', 'search'] }])
      host.reserveDormantPlatforms('fy1.platform-huya', [{ id: 'huya', label: '虎牙', domains: ['huya.com', 'www.huya.com', 'm.huya.com'], capabilities: ['stream', 'search'] }])
      host.reserveDormantPlatforms('fy1.platform-douyin', [{ id: 'douyin', label: '抖音', domains: ['live.douyin.com', 'v.douyin.com'], capabilities: ['stream'] }])
      host.reserveDormantPlatforms('fy1.platform-twitch', [{ id: 'twitch', label: 'Twitch', domains: ['twitch.tv', '*.twitch.tv'], capabilities: ['stream', 'search'] }])
      host.reserveDormantPlatforms('fy1.platform-youtube', [{ id: 'youtube', label: 'YouTube', domains: ['youtube.com', '*.youtube.com', 'youtu.be'], capabilities: ['stream', 'search'] }])
      host.reserveDormantPlatforms('fy1.platform-ytdlp-generic', [{ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }])

      // All mainstream URLs route to dedicated plugin, unknown sites route to ytdlp-generic, direct media stays direct, DASH rejected — ALL with 0 wakeups!
      expect(host.detectPlatform('https://www.douyu.com/6657')).toBe('douyu')
      expect(host.detectPlatform('6657')).toBeNull()
      expect(host.detectPlatform('6657', 'douyu')).toBe('douyu')
      expect(await host.classifyMediaInput('6657')).toMatchObject({ matched: true, platform: 'douyu', roomId: '6657', source: 'plugin' })
      expect(host.detectPlatform('https://live.bilibili.com/777')).toBe('bilibili')
      expect(host.detectPlatform('https://www.huya.com/kpl')).toBe('huya')
      expect(host.detectPlatform('https://v.douyin.com/abc/')).toBe('douyin')
      expect(host.detectPlatform('主播正在直播 https://v.douyin.com/abCD123/。')).toBe('douyin')
      expect(host.detectPlatform('https://www.twitch.tv/shroud')).toBe('twitch')
      expect(host.detectPlatform('https://www.youtube.com/watch?v=abcdefghijk')).toBe('youtube')
      expect(host.detectPlatform('https://www.youtube.com/@example.ts')).toBe('youtube')
      expect(host.detectPlatform('https://kick.com/xqc')).toBe('ytdlp-generic')
      expect(host.detectPlatform('https://vimeo.com/123456')).toBe('ytdlp-generic')
      expect(host.detectPlatform('https://kick.com/xqc', undefined, { ignoreFallback: true })).toBe('direct')
      expect(host.detectPlatform('https://cdn.example.com/live/stream.m3u8')).toBe('direct')
      expect(host.detectPlatform('https://live-hls.twitch.tv/stream.m3u8')).toBe('direct')
      expect(host.detectPlatform('rtmp://127.0.0.1/live/stream')).toBe('direct')
      expect(host.detectPlatform('https://example.com/manifest.mpd')).toBeNull()
      expect(host.detectPlatform('https://www.douyu.com/')).toBeNull()
      expect(host.detectPlatform('https://live.douyin.com/123.mp4')).toBeNull()

      expect(await host.classifyMediaInput('https://live.bilibili.com/777')).toMatchObject({ matched: true, platform: 'bilibili', source: 'plugin' })
      expect(await host.classifyMediaInput('https://kick.com/xqc')).toMatchObject({ matched: true, platform: 'ytdlp-generic', canonicalUrl: 'https://kick.com/xqc', source: 'plugin' })
      expect(await host.classifyMediaInput('https://cdn.example.com/live/stream.m3u8')).toEqual({ matched: false })
      expect(await host.classifyMediaInput('https://live-hls.twitch.tv/stream.m3u8')).toEqual({ matched: false })
      expect(await host.classifyMediaInput('https://example.com/manifest.mpd')).toMatchObject({ matched: false, error: expect.stringContaining('DASH') })
      expect(await host.classifyMediaInput('https://www.douyu.com/')).toMatchObject({ matched: false, error: expect.stringContaining('房间号') })
      expect(activateCalls).toEqual([])

      const dashResolve = await resolveStream('https://example.com/manifest.mpd', makeStubResolverDeps(), undefined, { platformHost: host })
      expect(dashResolve).toMatchObject({ ok: false, failure: { code: 'unsupported-url', message: expect.stringContaining('DASH') } })
      expect(activateCalls).toEqual([])

      // 2. Make ytdlp-generic READY and release Twitch + Bilibili + Douyin -> NEVER silently hijack to ytdlp-generic!
      host.beginPluginActivation('fy1.platform-ytdlp-generic', 1, [{ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }])
      host.registerPlatformDescriptor('fy1.platform-ytdlp-generic', 1, {
        id: 'ytdlp-generic',
        label: '通用取流',
        domains: [],
        mediaHosts: [],
        socketHosts: [],
        isFallback: true,
        capabilities: ['stream'],
        methods: { matchInput: false, resolveRoom: false, resolveStream: true, danmaku: false, danmakuQuery: false, danmakuSend: false, danmakuSendColors: false, danmakuSendSetColor: false, search: false, roomMetadata: false, following: false, followingStatus: false, roomFeatures: false },
      }, false)
      host.completePluginActivation('fy1.platform-ytdlp-generic', 1, true)
      host.releasePlugin('fy1.platform-twitch')
      host.releasePlugin('fy1.platform-bilibili')
      host.releasePlugin('fy1.platform-douyin')

      for (const [input, expectedPlatform] of [
        ['https://www.twitch.tv/shroud', 'twitch'],
        ['https://live.bilibili.com/777', 'bilibili'],
        ['https://v.douyin.com/abc/', 'douyin'],
        ['主播正在直播 https://v.douyin.com/abCD123/。', 'douyin'],
      ] as const) {
        expect(host.detectPlatform(input)).toBe(expectedPlatform)
        expect(await host.classifyMediaInput(input)).toMatchObject({ matched: true, platform: expectedPlatform, pluginRequired: true })
        const res = await resolveStream(input, makeStubResolverDeps(), undefined, { platformHost: host })
        expect(res).toMatchObject({
          ok: false,
          failure: {
            code: 'plugin-required',
            requiredPlatform: expectedPlatform,
            hint: expect.stringContaining('恢复预装插件'),
          },
        })
      }
      expect(resolveCalls).toHaveLength(0)

      // Unknown site still resolves through ytdlp-generic cleanly!
      const vimeoRes = await resolveStream('https://vimeo.com/123456', makeStubResolverDeps(), undefined, { platformHost: host })
      expect(vimeoRes).toMatchObject({ ok: true, stream: { platform: 'ytdlp-generic' } })
      expect(resolveCalls).toHaveLength(1)

      // 3. Installed owner in `'failed'` state (YouTube + custom 3rd-party `kick`) while ytdlp-generic is ready -> surfaces real plugin error, NEVER hijacked!
      host.beginPluginActivation('fy1.platform-youtube', 1, [{ id: 'youtube', label: 'YouTube', domains: ['youtube.com', '*.youtube.com', 'youtu.be'], capabilities: ['stream', 'search'] }])
      host.completePluginActivation('fy1.platform-youtube', 1, false, 'YouTube 模拟激活失败')
      host.beginPluginActivation('ext.kick', 1, [{ id: 'kick', label: 'Kick', domains: ['kick.com'], capabilities: ['stream'] }])
      host.completePluginActivation('ext.kick', 1, false, 'Kick 插件异常')

      const ytClassified = await host.classifyMediaInput('https://www.youtube.com/watch?v=abcdefghijk')
      expect(ytClassified).toMatchObject({ matched: true, platform: 'youtube', source: 'plugin', error: 'YouTube 模拟激活失败' })
      expect(ytClassified.pluginRequired).toBeUndefined()
      const ytResolved = await resolveStream('https://www.youtube.com/watch?v=abcdefghijk', makeStubResolverDeps(), undefined, { platformHost: host })
      expect(ytResolved).toMatchObject({
        ok: false,
        failure: { code: 'upstream-error', reason: 'plugin-unavailable', message: 'YouTube 模拟激活失败' },
      })

      const kickClassified = await host.classifyMediaInput('https://kick.com/xqc')
      expect(kickClassified).toMatchObject({ matched: true, platform: 'kick', source: 'plugin', error: 'Kick 插件异常' })
      expect(kickClassified.pluginRequired).toBeUndefined()
      const kickResolved = await resolveStream('https://kick.com/xqc', makeStubResolverDeps(), undefined, { platformHost: host })
      expect(kickResolved).toMatchObject({
        ok: false,
        failure: { code: 'upstream-error', reason: 'plugin-unavailable', message: 'Kick 插件异常' },
      })
      // Still 1 ytdlp-generic call (zero hijacking of failed YouTube or Kick!).
      expect(resolveCalls).toHaveLength(1)

      // 4. Fallback plugin (`ytdlp-generic`) in `'failed'` state -> surfaces real fallback failure instead of silent `'direct'`!
      host.onPluginWorkerExit('fy1.platform-ytdlp-generic', 1, { faulted: true, reason: '通用取流进程异常暂停' })
      expect(host.detectPlatform('https://vimeo.com/123456')).toBe('ytdlp-generic')
      expect(await host.classifyMediaInput('https://vimeo.com/123456')).toMatchObject({
        matched: true,
        platform: 'ytdlp-generic',
        source: 'plugin',
        error: '通用取流进程异常暂停',
      })
      const failedVimeo = await resolveStream('https://vimeo.com/123456', makeStubResolverDeps(), undefined, { platformHost: host })
      expect(failedVimeo).toMatchObject({
        ok: false,
        failure: { code: 'upstream-error', reason: 'plugin-unavailable', message: '通用取流进程异常暂停' },
      })

      // 5. safeMode / 0 plugins -> mainstream URLs return plugin-required; unknown URLs fall back cleanly to `'direct'`.
      for (const pid of ['fy1.platform-douyu', 'fy1.platform-huya', 'fy1.platform-youtube', 'fy1.platform-ytdlp-generic', 'ext.kick']) {
        host.releasePlugin(pid)
      }
      expect(host.detectPlatform('https://www.douyu.com/6657')).toBe('douyu')
      expect(await resolveStream('https://www.douyu.com/6657', makeStubResolverDeps(), undefined, { platformHost: host }))
        .toMatchObject({ ok: false, failure: { code: 'plugin-required', requiredPlatform: 'douyu' } })
      expect(host.detectPlatform('https://vimeo.com/123456')).toBe('direct')
      expect(await host.classifyMediaInput('https://vimeo.com/123456')).toEqual({ matched: false })
    } finally {
      host.dispose()
    }
  })

  it('[Track4-2] listSearchPlatforms reflects live active search-capable plugins in canonical order (pure-core & builtin modes)', () => {
    const pureHost = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    try {
      // 0 plugins -> empty list
      expect(pureHost.listSearchPlatforms()).toEqual([])

      // Register in reverse order + non-search plugins (douyin, ytdlp-generic) + 2 extra 3rd-party search plugins.
      pureHost.reserveDormantPlatforms('ext.zstream', [{ id: 'zstream', label: 'ZStream', capabilities: ['stream', 'search'] }])
      pureHost.reserveDormantPlatforms('fy1.platform-youtube', [{ id: 'youtube', label: 'YouTube', capabilities: ['stream', 'search'] }])
      pureHost.reserveDormantPlatforms('fy1.platform-douyin', [{ id: 'douyin', label: '抖音', capabilities: ['stream'] }])
      pureHost.reserveDormantPlatforms('fy1.platform-bilibili', [{ id: 'bilibili', label: '哔哩哔哩', capabilities: ['stream', 'search'] }])
      pureHost.reserveDormantPlatforms('ext.astream', [{ id: 'astream', label: 'AStream', capabilities: ['stream', 'search'] }])
      pureHost.reserveDormantPlatforms('fy1.platform-douyu', [{ id: 'douyu', label: '斗鱼', capabilities: ['stream', 'search'] }])
      pureHost.reserveDormantPlatforms('fy1.platform-ytdlp-generic', [{ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }])

      // Canonical mainstream order first (omitting missing huya & twitch), then extra 3rd-party search plugins alphabetically!
      expect(pureHost.listSearchPlatforms()).toEqual(['douyu', 'bilibili', 'youtube', 'astream', 'zstream'])

      // Disabling bilibili immediately drops it from listSearchPlatforms.
      pureHost.releasePlugin('fy1.platform-bilibili')
      expect(pureHost.listSearchPlatforms()).toEqual(['douyu', 'youtube', 'astream', 'zstream'])

      // Failed search plugin stays listed (not treated as missing).
      pureHost.beginPluginActivation('fy1.platform-youtube', 1, [{ id: 'youtube', label: 'YouTube', capabilities: ['stream', 'search'] }])
      pureHost.completePluginActivation('fy1.platform-youtube', 1, false, 'boom')
      expect(pureHost.listSearchPlatforms()).toEqual(['douyu', 'youtube', 'astream', 'zstream'])
    } finally {
      pureHost.dispose()
    }

    // Passing legacy builtinPlatformsEnabled: true is ignored after Track 7 retirement.
    const legacyFlagHost = new PlatformHostRouter({ builtinPlatformsEnabled: true })
    try {
      expect(legacyFlagHost.builtinPlatformsEnabled).toBe(false)
      expect(legacyFlagHost.listSearchPlatforms()).toEqual([])
      legacyFlagHost.reserveDormantPlatforms('ext.douyu-lite', [{ id: 'douyu', label: '斗鱼极简', capabilities: ['stream'] }])
      legacyFlagHost.reserveDormantPlatforms('ext.mocktv', [{ id: 'mocktv', label: 'MockTV', capabilities: ['stream', 'search'] }])
      expect(legacyFlagHost.listSearchPlatforms()).toEqual(['mocktv'])
    } finally {
      legacyFlagHost.dispose()
    }
  })

  it('[Track4-R1-B1] server/api resolve without acquisition preserves custom direct headers alongside ytdlp-generic, rejects dedicated platforms with direct headers, and awaits catalog barrier before validation', async () => {
    const genericCalls: Array<{ platformId: string; input: string }> = []
    const registeredMedia: Array<{ url: string; headers?: Record<string, string> }> = []
    const host = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    host.bindTransport({
      callPlatform: async (_pluginId, _gen, platformId, operation, args) => {
        if (operation === 'resolveStream') {
          const req = args as { input: string }
          genericCalls.push({ platformId, input: req.input })
          return {
            ok: true,
            value: {
              ok: true,
              stream: {
                platform: platformId,
                url: 'https://hijacked-by-generic.example/stream.m3u8',
                kind: 'hls',
                label: '通用取流',
                channel: 'hijacked',
                requiresProxy: false,
              },
            },
          }
        }
        return { ok: false, code: 'not-found', message: 'unsupported' }
      },
      openDanmakuSession: async () => ({ ok: true, value: undefined }),
      closeDanmakuSession: async () => {},
      queryDanmakuSession: async () => ({ ok: true, value: null }),
    })

    host.beginPluginActivation('fy1.platform-ytdlp-generic', 1, [{ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }])
    host.registerPlatformDescriptor('fy1.platform-ytdlp-generic', 1, {
      id: 'ytdlp-generic',
      label: '通用取流',
      domains: [],
      mediaHosts: [],
      socketHosts: [],
      isFallback: true,
      capabilities: ['stream'],
      methods: { matchInput: false, resolveRoom: false, resolveStream: true, danmaku: false, danmakuQuery: false, danmakuSend: false, danmakuSendColors: false, danmakuSendSetColor: false, search: false, roomMetadata: false, following: false, followingStatus: false, roomFeatures: false },
    }, false)
    host.completePluginActivation('fy1.platform-ytdlp-generic', 1, true)
    host.reserveDormantPlatforms('ext.mocktv', [{ id: 'mocktv', label: 'MockTV', domains: ['mocktv.example'], capabilities: ['stream'] }])
    host.reserveDormantPlatforms('fy1.platform-twitch', [{ id: 'twitch', label: 'Twitch', domains: ['twitch.tv', '*.twitch.tv'], capabilities: ['stream'] }])

    const dataDir = makeTempDir('fy1-b1-api-')
    const service = createDesktopService({
      dataDir,
      proxy: resolveConfig({}).proxy,
      platformHost: host,
      registerMedia: (url, _access, headers) => {
        registeredMedia.push({ url, ...(headers ? { headers: { ...headers } } : {}) })
        return `app://app/media/${registeredMedia.length}`
      },
    })

    try {
      // 1. Extensionless URL with custom Referer header MUST bypass ytdlp-generic and preserve custom headers in registerMedia!
      const directRes = await service.invoke('resolve', {
        input: 'https://cdn.example.com/live',
        direct: { label: '自定义直链', headers: { Referer: 'https://origin.example/page' } },
      }) as { ok: true; value: { ok: true; stream: { platform: string; label: string; url: string } } }
      expect(genericCalls).toEqual([])
      expect(directRes).toMatchObject({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'direct',
            label: '自定义直链',
            url: 'app://app/media/1',
          },
        },
      })
      expect(registeredMedia).toEqual([{
        url: 'https://cdn.example.com/live',
        headers: { Referer: 'https://origin.example/page' },
      }])

      // 2. Mainstream and custom 3rd-party platform URLs with custom Referer MUST still be rejected as invalid-arguments!
      const twitchWithHeaders = await service.invoke('resolve', {
        input: 'https://www.twitch.tv/shroud',
        direct: { headers: { Referer: 'https://origin.example/' } },
      })
      expect(twitchWithHeaders).toMatchObject({ ok: false, code: 'invalid-arguments' })
      const mocktvWithHeaders = await service.invoke('resolve', {
        input: 'https://mocktv.example/room99',
        direct: { headers: { Referer: 'https://origin.example/' } },
      })
      expect(mocktvWithHeaders).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(genericCalls).toEqual([])

      // 3. Deferred catalog barrier: api.resolve MUST await whenCatalogPrepared() before validating directOptions!
      const deferredHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, deferCatalogReady: true })
      const deferredService = createDesktopService({
        dataDir: makeTempDir('fy1-b1-deferred-'),
        proxy: resolveConfig({}).proxy,
        platformHost: deferredHost,
        registerMedia: () => 'app://app/media/deferred',
      })
      try {
        let settledBeforeReady = false
        const pendingReject = deferredService.invoke('resolve', {
          input: 'https://mocktv.example/room99',
          direct: { headers: { Referer: 'https://origin.example/' } },
        }).then(v => { settledBeforeReady = true; return v })
        await new Promise(r => setTimeout(r, 40))
        expect(settledBeforeReady).toBe(false)

        deferredHost.reserveDormantPlatforms('ext.mocktv', [{ id: 'mocktv', label: 'MockTV', domains: ['mocktv.example'], capabilities: ['stream'] }])
        deferredHost.markCatalogPrepared()
        expect(await pendingReject).toMatchObject({ ok: false, code: 'invalid-arguments' })

        // Failed catalog fails closed with plugin-host-unavailable.
        const failedHost = new PlatformHostRouter({ builtinPlatformsEnabled: false, deferCatalogReady: true })
        failedHost.markCatalogFailed('目录初始化异常')
        const failedService = createDesktopService({
          dataDir: makeTempDir('fy1-b1-failed-'),
          proxy: resolveConfig({}).proxy,
          platformHost: failedHost,
          registerMedia: () => 'app://app/media/failed',
        })
        try {
          expect(await failedService.invoke('resolve', {
            input: 'https://cdn.example.com/live',
            direct: { headers: { Referer: 'https://origin.example/' } },
          })).toMatchObject({ ok: false, code: 'plugin-host-unavailable' })
        } finally {
          failedHost.dispose()
        }
      } finally {
        deferredHost.dispose()
      }
    } finally {
      host.dispose()
    }
  })

  it('[Track4-R1-B2] real-worker already-ready dedicated matchInput claims unknown HTTP(S) pages (with & without ytdlp-generic) without waking dormant plugins or intercepting direct/DASH/invalid mainstream URLs', async () => {
    const userDataDir = makeTempDir('fy1-b2-match-ud-')
    const forkedIds: string[] = []

    const readyPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.custom-match',
        name: 'CustomMatch',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'custommatch', label: 'CustomMatch', capabilities: ['stream'] }],
      },
      `export function activate(ctx) {
        let count = 0
        ctx.handle('getMatchCalls', () => count)
        ctx.platform.register({
          id: 'custommatch',
          label: 'CustomMatch',
          capabilities: ['stream'],
          matchInput(input) {
            count += 1
            const m = /^https:\\/\\/custom-match\\.example\\/live\\/([a-z0-9_-]+)$/i.exec(input)
            if (m) return { matched: true, roomId: m[1], canonicalUrl: input, label: 'CustomMatch / ' + m[1] }
            const p = /^cm:([a-z0-9_-]+)$/i.exec(input)
            if (p) return { matched: true, roomId: p[1], canonicalUrl: 'https://custom-match.example/live/' + p[1] }
            return { matched: false }
          },
        })
      }`,
    )

    const dormantPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.dormant-match',
        name: 'DormantMatch',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'dormantmatch', label: 'DormantMatch', capabilities: ['stream'] }],
      },
      `export function activate(ctx) {
        ctx.platform.register({
          id: 'dormantmatch',
          label: 'DormantMatch',
          capabilities: ['stream'],
          matchInput(input) {
            if (input.includes('dormant-match.example')) return { matched: true, roomId: '1' }
            return { matched: false }
          },
        })
      }`,
    )

    const genericPluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.platform-ytdlp-generic',
        name: '通用取流',
        version: '1.0.0',
        backend: 'backend.mjs',
        platforms: [{ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true }],
      },
      `export function activate(ctx) {
        ctx.platform.register({ id: 'ytdlp-generic', label: '通用取流', capabilities: ['stream'], isFallback: true })
      }`,
    )

    const authBridge = new PluginAuthBridge({})
    const networkBridge = new PluginNetworkBridge({ proxy: resolveConfig({}).proxy, authBridge })
    const socketBridge = new PluginSocketBridge({ authBridge })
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
      forkWorker: (entry, pluginId) => {
        if (pluginId) forkedIds.push(pluginId)
        return forkRealPluginWorker(entry)
      },
    })

    try {
      await manager.start()
      // Load custommatch (ready) and dormantmatch (keep dormant via fresh restart/seed).
      await manager.loadDevDirectory(readyPluginDir)
      await manager.loadDevDirectory(dormantPluginDir)
      // Explicitly put dormantmatch back into dormant state to prove classifyMediaInput never wakes it!
      await manager.setEnabled('fy1.dormant-match', false)
      platformHost.reserveDormantPlatforms('fy1.dormant-match', [{ id: 'dormantmatch', label: 'DormantMatch', capabilities: ['stream'] }])
      forkedIds.length = 0

      // 1. WITHOUT ytdlp-generic: ready dedicated plugin claims unknown HTTP(S) page AND non-URL prefix via matchInput!
      expect(await platformHost.classifyMediaInput('https://custom-match.example/live/99')).toMatchObject({
        matched: true,
        platform: 'custommatch',
        roomId: '99',
        canonicalUrl: 'https://custom-match.example/live/99',
        source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('cm:77')).toMatchObject({
        matched: true,
        platform: 'custommatch',
        roomId: '77',
        source: 'plugin',
      })
      // Dormant plugin MUST NOT be woken!
      expect(await platformHost.classifyMediaInput('https://dormant-match.example/live/1')).toEqual({ matched: false })
      expect(forkedIds).toEqual([])

      // 2. WITH ytdlp-generic enabled (ready): ready dedicated matchInput STILL wins over fallback for claimed URL,
      //    while unclaimed unknown HTTP(S) URLs still route to ytdlp-generic!
      await manager.loadDevDirectory(genericPluginDir)
      expect(await platformHost.classifyMediaInput('https://custom-match.example/live/99')).toMatchObject({
        matched: true,
        platform: 'custommatch',
        roomId: '99',
        source: 'plugin',
      })
      expect(await platformHost.classifyMediaInput('https://kick.com/xqc')).toMatchObject({
        matched: true,
        platform: 'ytdlp-generic',
        canonicalUrl: 'https://kick.com/xqc',
        source: 'plugin',
      })
      expect(forkedIds).not.toContain('fy1.dormant-match')

      // 3. Explicit direct media, RTMP, DASH .mpd, and invalid mainstream pages MUST NOT trigger matchInput!
      const beforeGuard = await manager.invokePlugin('fy1.custom-match', 'getMatchCalls', undefined)
      expect(beforeGuard.ok).toBe(true)
      const countBefore = beforeGuard.ok ? (beforeGuard.value as number) : -1

      expect(await platformHost.classifyMediaInput('https://custom-match.example/live/stream.m3u8')).toEqual({ matched: false })
      expect(await platformHost.classifyMediaInput('rtmp://custom-match.example/live/99')).toEqual({ matched: false })
      expect(await platformHost.classifyMediaInput('https://custom-match.example/manifest.mpd')).toMatchObject({
        matched: false,
        error: expect.stringContaining('DASH'),
      })
      expect(await platformHost.classifyMediaInput('https://www.douyu.com/')).toMatchObject({
        matched: false,
        error: expect.stringContaining('房间号'),
      })

      const afterGuard = await manager.invokePlugin('fy1.custom-match', 'getMatchCalls', undefined)
      expect(afterGuard.ok).toBe(true)
      expect(afterGuard.ok ? afterGuard.value : -1).toBe(countBefore)
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      toolsBridge.dispose()
      authBridge.dispose()
    }
  }, 30_000)

  it('Track 7 retired-builtins policy: resolveBuiltinPlatformsEnabled is always false and all entry points fail closed to plugin-required', async () => {
    // 1. Canonical env policy truth table (built-in platforms are retired even if legacy env flag is set).
    expect(resolveBuiltinPlatformsEnabled({})).toBe(false)
    expect(resolveBuiltinPlatformsEnabled({ STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS: 'true' })).toBe(false)
    expect(resolveBuiltinPlatformsEnabled({ STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS: '0' })).toBe(false)
    expect(resolveBuiltinPlatformsEnabled({ STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS: '1' })).toBe(false)
    expect(resolveBuiltinPlatformsEnabled({ STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS: '1' })).toBe(false)
    expect(resolveBuiltinPlatformsEnabled({
      STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS: '1',
      STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS: '1',
    })).toBe(false)

    const prevEnable = process.env.STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS
    const prevDisable = process.env.STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS
    delete process.env.STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS
    delete process.env.STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS

    const userDataDir = makeTempDir('fy1-track6-default-')
    try {
      expect(resolveBuiltinPlatformsEnabled()).toBe(false)

      // 2. Default PlatformHostRouter has builtinPlatformsEnabled === false, all known entries `'missing'`, and zero built-in calls.
      const defaultHost = new PlatformHostRouter()
      expect(defaultHost.builtinPlatformsEnabled).toBe(false)
      expect(defaultHost.getPlatformCatalog().length).toBeGreaterThan(0)
      expect(defaultHost.getPlatformCatalog().every(entry => entry.state === 'missing' && entry.capabilities.length === 0)).toBe(true)
      expect(defaultHost.listSearchPlatforms()).toEqual([])
      expect(defaultHost.listFollowingPlatforms()).toEqual([])
      expect(await defaultHost.resolveStream('bilibili', { input: 'https://live.bilibili.com/7777', platform: 'bilibili' })).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'bilibili' },
      })

      // 3. Default standalone resolveStream / LiveSearchService / FollowingService / RoomMetadata / DouyuPluginBridge / createDesktopService all default to false.
      const standaloneResolve = await resolveStream('https://live.bilibili.com/7777', makeStubResolverDeps())
      expect(standaloneResolve).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'bilibili' },
      })

      const standaloneSearch = new LiveSearchService()
      const searchResult = await standaloneSearch.search({ query: 'cs2' })
      expect(searchResult.platforms).toEqual([])
      expect(searchResult.items).toEqual([])
      const explicitSearchResult = await standaloneSearch.search({ query: 'cs2', platforms: ['bilibili'] })
      expect(explicitSearchResult.platforms).toEqual([
        expect.objectContaining({ platform: 'bilibili', ok: false, errorCode: 'plugin-required' }),
      ])
      standaloneSearch.dispose()

      const standaloneFollowing = new FollowingService({})
      expect(await standaloneFollowing.listSources()).toEqual([])
      await expect(standaloneFollowing.read({ platform: 'bilibili' })).rejects.toMatchObject({ code: 'plugin-required' })
      standaloneFollowing.dispose()

      const standaloneMeta = createRoomMetadataCollector({
        proxy: resolveConfig({}).proxy,
        userDataDir,
      })
      await expect(
        standaloneMeta({
          id: 'bili-7777',
          role: 'official',
          platform: 'bilibili',
          input: 'https://live.bilibili.com/7777',
          label: 'Bili 7777',
          savedAt: Date.now(),
        }, new AbortController().signal),
      ).rejects.toMatchObject({ code: 'plugin-required' })

      const bridge = new DouyuPluginBridge({
        userDataDir,
        proxy: resolveConfig({}).proxy,
        resolveRoom: async () => { throw new Error('builtin resolveRoom must not be called') },
        emitHostEvent: () => {},
      })
      expect(await bridge.resolveRoom('6657')).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'douyu' },
      })
      bridge.dispose()

      const desktop = createDesktopService({
        dataDir: userDataDir,
        proxy: resolveConfig({}).proxy,
        registerMedia: url => url,
        resolveDouyuRoom: async () => { throw new Error('builtin resolveDouyuRoom must not be called') },
      })
      expect(await desktop.resolveDouyuRoom('6657')).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'douyu' },
      })
      // Default DesktopService without platformHost or relay also creates a pure-core internal DanmakuRelay.
      const desktopRelayStates: Array<{ state: string; detail?: string }> = []
      const desktopUnsub = desktop.relay.subscribe('6657', {
        write: (event, data) => {
          if (event === 'state') desktopRelayStates.push(data as { state: string; detail?: string })
        },
        close: () => {},
      })
      expect(desktopRelayStates).toContainEqual(expect.objectContaining({
        state: 'closed',
        detail: ERROR_TEXT['plugin-required'],
      }))
      desktopUnsub?.()
      desktop.dispose()

      // 4. DanmakuRelay NEVER falls back to built-in danmaku clients or custom createClient by default
      // (both with default PlatformHostRouter AND standalone without platformHost).
      const customFactory = vi.fn(() => {
        throw new Error('built-in/custom danmaku client must not be created in pure-core mode')
      })
      const customSocket = vi.fn(() => {
        throw new Error('built-in danmaku socket must not be opened in pure-core mode')
      })
      const relay = new DanmakuRelay({ platformHost: defaultHost, createClient: customFactory, createSocket: customSocket })
      const observedStates: Array<{ state: string; detail?: string }> = []
      const unsub = relay.subscribe('bilibili:7777', {
        write: (event, data) => {
          if (event === 'state') observedStates.push(data as { state: string; detail?: string })
        },
        close: () => {},
      })
      expect(customFactory).not.toHaveBeenCalled()
      expect(customSocket).not.toHaveBeenCalled()
      expect(observedStates).toContainEqual(expect.objectContaining({
        state: 'closed',
        detail: ERROR_TEXT['plugin-required'],
      }))
      unsub?.()
      relay.closeAll()

      const standaloneRelay = new DanmakuRelay()
      const standaloneStates: Array<{ state: string; detail?: string }> = []
      const standaloneUnsub = standaloneRelay.subscribe('6657', {
        write: (event, data) => {
          if (event === 'state') standaloneStates.push(data as { state: string; detail?: string })
        },
        close: () => {},
      })
      expect(standaloneStates).toContainEqual(expect.objectContaining({
        state: 'closed',
        detail: ERROR_TEXT['plugin-required'],
      }))
      standaloneUnsub?.()
      standaloneRelay.closeAll()

      // Test-only createClient works only when explicitly injected without platformHost.
      const testClientCreated = vi.fn((_platform, _room, events) => ({
        get state() { return 'connected' as const },
        connect() { events.onState('connected') },
        close() {},
      }))
      const testOnlyRelay = new DanmakuRelay({ createClient: testClientCreated })
      const testOnlyStates: Array<{ state: string; detail?: string }> = []
      const testOnlyUnsub = testOnlyRelay.subscribe('6657', {
        write: (event, data) => {
          if (event === 'state') testOnlyStates.push(data as { state: string; detail?: string })
        },
        close: () => {},
      })
      expect(testClientCreated).toHaveBeenCalledTimes(1)
      expect(testOnlyStates).toContainEqual(expect.objectContaining({ state: 'connected' }))
      testOnlyUnsub?.()
      testOnlyRelay.closeAll()

      expect(defaultHost.getInvocationStats().totalBuiltinCalls).toBe(0)
      defaultHost.dispose()
    } finally {
      if (prevEnable !== undefined) process.env.STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS = prevEnable
      else delete process.env.STREAM_SYNC_ENABLE_BUILTIN_PLATFORMS
      if (prevDisable !== undefined) process.env.STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS = prevDisable
      else delete process.env.STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS
    }
  })

  it('isolates concurrent real-Worker stream resolve network/tools contexts by parentCallId without leaking into independent API/send calls', async () => {
    const userDataDir = makeTempDir('fy1-b1-iso-ud-')
    const pluginDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.b1iso',
        name: 'B1 Isolation Platform',
        version: '1.0.0',
        backend: 'backend.mjs',
        hostCapabilities: ['network', 'tools'],
        platforms: [
          {
            id: 'b1iso',
            label: 'B1Iso',
            domains: ['live.b1iso.example'],
            mediaHosts: ['cdn.b1iso.example'],
            capabilities: ['stream', 'danmaku-send'],
          },
        ],
      },
      `
export function activate(ctx) {
  ctx.platform.register({
    id: 'b1iso',
    label: 'B1Iso',
    domains: ['live.b1iso.example'],
    mediaHosts: ['cdn.b1iso.example'],
    capabilities: ['stream', 'danmaku-send'],
    async resolveStream(req) {
      const resp = await ctx.net.request({
        url: 'https://live.b1iso.example/api/play?tag=' + encodeURIComponent(req.input),
        platform: 'b1iso',
        networkPurpose: 'media',
      });
      const parsed = JSON.parse(resp.bodyText);
      const yt = await ctx.tools.runYtDlp({
        url: 'https://live.b1iso.example/video/' + encodeURIComponent(req.input),
        platform: 'b1iso',
      });
      return {
        ok: true,
        stream: {
          platform: 'b1iso',
          url: parsed.streamUrl,
          kind: 'hls',
          label: 'B1Iso ' + yt.info.title,
          requiresProxy: true,
        },
      };
    },
    danmakuSend: {
      async getState(args) {
        return { platform: 'b1iso', loggedIn: true, canSend: true, nickname: 'tester', message: 'ok', room: args.room };
      },
      async send(args) {
        const resp = await ctx.net.request({
          url: 'https://live.b1iso.example/api/send?msg=' + encodeURIComponent(args.text),
          method: 'POST',
          platform: 'b1iso',
          body: 'msg=' + encodeURIComponent(args.text),
        });
        const parsed = JSON.parse(resp.bodyText);
        return { status: 'accepted', message: parsed.routeTag, nextAllowedAt: null };
      },
    },
  });
}
`,
    )

    const routeLog: Array<{ url: string; routeTag: string }> = []
    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()
    const diag1Events: Array<unknown> = []
    const diag2Events: Array<unknown> = []
    const toolsObserved: Array<{ url: string; routeTag: string }> = []

    const makeTaggedNetwork = (routeTag: string, signal?: AbortSignal) => ({
      signal,
      route: async (url: string) => {
        routeLog.push({ url, routeTag })
        return { kind: 'direct' as const }
      },
    })

    const netDefault = makeTaggedNetwork('default')
    const net1 = makeTaggedNetwork('route-1', ctrl1.signal)
    const net2 = makeTaggedNetwork('route-2', ctrl2.signal)

    let markR1Entered!: () => void
    const r1Entered = new Promise<void>(r => { markR1Entered = r })
    let markR2Entered!: () => void
    const r2Entered = new Promise<void>(r => { markR2Entered = r })
    let markSend1Entered!: () => void
    const send1Entered = new Promise<void>(r => { markSend1Entered = r })

    let releaseR2!: () => void
    const r2Gate = new Promise<void>(r => { releaseR2 = r })
    let releaseSend1!: () => void
    const send1Gate = new Promise<void>(r => { releaseSend1 = r })

    let r2Signal: AbortSignal | undefined
    let send1Signal: AbortSignal | undefined

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const reqSignal = init?.signal ?? undefined
      if (url.includes('tag=r1')) {
        markR1Entered()
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(reqSignal?.reason ?? new DOMException('aborted', 'AbortError'))
          if (reqSignal?.aborted) { onAbort(); return }
          reqSignal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (url.includes('tag=r2')) {
        r2Signal = reqSignal
        markR2Entered()
        await r2Gate
        if (reqSignal?.aborted) throw reqSignal.reason ?? new DOMException('aborted', 'AbortError')
        return new Response(JSON.stringify({ streamUrl: 'https://cdn.b1iso.example/r2.m3u8' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('msg=concurrent-2')) {
        send1Signal = reqSignal
        markSend1Entered()
        await send1Gate
        if (reqSignal?.aborted) throw reqSignal.reason ?? new DOMException('aborted', 'AbortError')
        return new Response(JSON.stringify({ routeTag: 'send1-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('msg=concurrent-with-single')) {
        return new Response(JSON.stringify({ routeTag: 'send2-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }

    const authBridge = new PluginAuthBridge({})
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      network: () => netDefault,
      mediaNetwork: () => netDefault,
      fetchImpl,
      resolve: async () => ['93.184.216.34'],
    })
    const toolsBridge = new PluginToolsBridge({
      authBridge,
      runYtDlp: async (url, _adaptive, net, _opts, diagnostic) => {
        const tag = net?.route === net1.route ? 'route-1' : net?.route === net2.route ? 'route-2' : 'default'
        toolsObserved.push({ url, routeTag: tag })
        diagnostic?.({ stage: 'resolve', status: 'resolved', route: 'direct', extractionId: tag === 'route-2' ? 2 : 1 })
        return {
          title: `yt-${tag}`,
          formats: [{ url: 'https://cdn.b1iso.example/r2.m3u8', protocol: 'm3u8_native', ext: 'mp4', height: 1080 }],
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
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      const loaded = await manager.loadDevDirectory(pluginDir)
      expect(loaded.status).toBe('enabled')

      // Launch TWO concurrent resolves on the same platform PLUS an independent danmaku send.
      const res1Promise = platformHost.resolveStream(
        'b1iso',
        { input: 'r1', platform: 'b1iso' },
        ctrl1.signal,
        { network: net1, diagnostic: (ev) => diag1Events.push(ev) },
      )
      const res2Promise = platformHost.resolveStream(
        'b1iso',
        { input: 'r2', platform: 'b1iso' },
        ctrl2.signal,
        { network: net2, diagnostic: (ev) => diag2Events.push(ev) },
      )
      const send1Promise = platformHost.callDanmakuSend('b1iso', 'danmakuSend.send', { room: '100', text: 'concurrent-2' })

      await Promise.all([r1Entered, r2Entered, send1Entered])

      // Each in-flight call must have used its OWN exact network route!
      expect(routeLog.find(e => e.url.includes('tag=r1'))?.routeTag).toBe('route-1')
      expect(routeLog.find(e => e.url.includes('tag=r2'))?.routeTag).toBe('route-2')
      expect(routeLog.find(e => e.url.includes('msg=concurrent-2'))?.routeTag).toBe('default')

      // Aborting resolve #1 cancels ONLY resolve #1 — never resolve #2 or the independent send!
      ctrl1.abort(new Error('cancel-r1'))
      const res1 = await res1Promise
      expect(res1?.ok).toBe(false)
      expect(r2Signal?.aborted).toBe(false)
      expect(send1Signal?.aborted).toBe(false)

      // Now ONLY resolve #2 is active (old `size === 1` leak scenario!):
      // A fresh independent send MUST STILL use default network, NEVER route-2!
      const send2 = await platformHost.callDanmakuSend('b1iso', 'danmakuSend.send', { room: '100', text: 'concurrent-with-single' })
      expect(send2).toMatchObject({ handled: true, ok: true, value: { status: 'accepted', message: 'send2-ok' } })
      expect(routeLog.find(e => e.url.includes('msg=concurrent-with-single'))?.routeTag).toBe('default')

      // Release resolve #2 and send #1 -> resolve #2 runs yt-dlp with exact net2 + diag2 attribution!
      releaseR2()
      releaseSend1()
      const [res2, send1] = await Promise.all([res2Promise, send1Promise])
      expect(res2).toMatchObject({ ok: true, stream: { url: 'https://cdn.b1iso.example/r2.m3u8', label: 'B1Iso yt-route-2' } })
      expect(send1).toMatchObject({ handled: true, ok: true, value: { status: 'accepted', message: 'send1-ok' } })
      expect(toolsObserved).toEqual([{ url: 'https://live.b1iso.example/video/r2', routeTag: 'route-2' }])
      expect(diag1Events).toEqual([])
      expect(diag2Events).toEqual([{ stage: 'resolve', status: 'resolved', route: 'direct', extractionId: 2 }])
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      toolsBridge.dispose()
      platformHost.dispose()
    }
  }, 20_000)

  it('never mutates a shared AbortSignal.reason across concurrent dispatched/undispatched requests and tags pre-dispatch failures dispatched:false', async () => {
    const sharedCtrl = new AbortController()
    const sharedReason = new Error('shared-network-abort')

    let markGetPaused!: () => void
    const getPaused = new Promise<void>(r => { markGetPaused = r })
    let markPostEntered!: () => void
    const postEntered = new Promise<void>(r => { markPostEntered = r })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      network: () => ({
        signal: sharedCtrl.signal,
        route: async (url: string) => {
          if (url.includes('/get_info')) {
            markGetPaused()
            // Stay paused pre-dispatch until the shared signal aborts `withSignal`.
            return await new Promise(() => {})
          }
          return { kind: 'direct' as const }
        },
      }),
      resolve: async () => ['93.184.216.34'],
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/msg/send')) {
          markPostEntered()
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(init?.signal?.reason ?? new DOMException('aborted', 'AbortError'))
            if (init?.signal?.aborted) { onAbort(); return }
            init?.signal?.addEventListener('abort', onAbort, { once: true })
          })
        }
        throw new Error(`Unexpected URL: ${url}`)
      },
    })

    const getPromise = networkBridge.request('fy1.bilibili', 1, {
      url: 'https://api.live.bilibili.com/room/v1/Room/get_info?room_id=25',
      method: 'GET',
      platform: 'bilibili',
    })
    const postPromise = networkBridge.request('fy1.bilibili', 1, {
      url: 'https://api.live.bilibili.com/msg/send',
      method: 'POST',
      platform: 'bilibili',
      body: 'msg=hello',
    })

    await Promise.all([getPaused, postEntered])
    sharedCtrl.abort(sharedReason)

    const [getRes, postRes] = await Promise.allSettled([getPromise, postPromise])
    expect(getRes.status).toBe('rejected')
    expect(postRes.status).toBe('rejected')
    const getErr = (getRes as PromiseRejectedResult).reason as Error & { dispatched?: unknown; cause?: unknown }
    const postErr = (postRes as PromiseRejectedResult).reason as Error & { dispatched?: unknown }

    // Undispatched GET must receive a fresh cloned error with dispatched:false; sharedReason & POST must NOT be mutated!
    expect(getErr.dispatched).toBe(false)
    expect(getErr).not.toBe(sharedReason)
    expect(getErr.cause).toBe(sharedReason)
    expect('dispatched' in sharedReason).toBe(false)
    expect(postErr).not.toBe(getErr)
    expect(postErr.dispatched).not.toBe(false)
    networkBridge.dispose()

    // End-to-end check with real BilibiliDanmakuSender sharing the same network AbortController:
    // POST already entered fetchImpl while a concurrent GET aborted pre-dispatch -> sender MUST keep waiting-user + cooldown!
    const senderSharedCtrl = new AbortController()
    const senderSharedReason = new Error('sender-shared-abort')
    let markSenderGetPaused!: () => void
    const senderGetPaused = new Promise<void>(r => { markSenderGetPaused = r })
    let markSenderPostEntered!: () => void
    const senderPostEntered = new Promise<void>(r => { markSenderPostEntered = r })

    const cookieHeader = 'SESSDATA=sess123; DedeUserID=42; bili_jct=csrf42'
    const senderAuthBridge = new PluginAuthBridge({
      offlineAuthHandler: {
        getRevisionSync: () => ({ revision: 'rev-1', busy: false }),
        getCookieHeader: async () => cookieHeader,
      },
    })
    const senderNetBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge: senderAuthBridge,
      network: () => ({
        signal: senderSharedCtrl.signal,
        route: async (url: string) => {
          if (url.includes('/pre-dispatch-get')) {
            markSenderGetPaused()
            return await new Promise(() => {})
          }
          return { kind: 'direct' as const }
        },
      }),
      resolve: async () => ['93.184.216.34'],
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/x/web-interface/nav')) {
          return new Response(JSON.stringify({ code: 0, data: { isLogin: true, mid: 42, uname: '测试号' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('/xlive/web-room/v1/index/getInfoByUser')) {
          return new Response(JSON.stringify({ code: 0, data: { property: { danmu: { length: 20, color: 16777215 } } } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('/msg/send')) {
          markSenderPostEntered()
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(init?.signal?.reason ?? new DOMException('aborted', 'AbortError'))
            if (init?.signal?.aborted) { onAbort(); return }
            init?.signal?.addEventListener('abort', onAbort, { once: true })
          })
        }
        throw new Error(`Unexpected sender fetch URL: ${url}`)
      },
    })

    const sender = new BilibiliDanmakuSender(
      {
        net: {
          request: (req) => senderNetBridge.request('fy1.bilibili', 1, req),
          openStream: async () => { throw new Error('unused') },
          openSocket: async () => { throw new Error('unused') },
        },
        auth: {
          getStatus: async () => ({ platform: 'bilibili', loggedIn: true, busy: false, revision: 'rev-1' }),
          getCookieHeader: async () => cookieHeader,
          getAuthorization: async () => null,
          getPlatformCredentials: async () => null,
        },
      },
      () => 1_000_000,
    )

    const concurrentGet = senderNetBridge.request('fy1.bilibili', 1, {
      url: 'https://api.live.bilibili.com/pre-dispatch-get',
      method: 'GET',
      platform: 'bilibili',
    })
    const sendPromise = sender.send({ room: 'bilibili:600001', text: '测试防污染' })

    await Promise.all([senderGetPaused, senderPostEntered])
    senderSharedCtrl.abort(senderSharedReason)

    const [concurrentGetSettled, sendOutcome] = await Promise.all([
      concurrentGet.then(() => null, err => err as Error & { dispatched?: unknown }),
      sendPromise,
    ])
    expect(concurrentGetSettled?.dispatched).toBe(false)
    expect('dispatched' in senderSharedReason).toBe(false)
    expect(sendOutcome.status).toBe('waiting-user')
    expect(sendOutcome.nextAllowedAt).toBeGreaterThan(1_000_000)
    expect(sendOutcome.message).not.toContain('未发送弹幕')
    sender.dispose()
    senderNetBridge.dispose()

    // Pre-dispatch prepareHeadersAndAuth failure must also carry dispatched:false without mutating thrown error!
    const rawAuthErr = new Error('cookie-store-boom')
    const failingAuthBridge = new PluginAuthBridge({
      offlineAuthHandler: {
        getRevisionSync: () => ({ revision: 'rev-1', busy: false }),
        getCookieHeader: async () => { throw rawAuthErr },
      },
    })
    const authFailBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge: failingAuthBridge,
      resolve: async () => ['93.184.216.34'],
    })
    const authErrCaught = await authFailBridge.request('fy1.bilibili', 1, {
      url: 'https://api.live.bilibili.com/msg/send',
      method: 'POST',
      platform: 'bilibili',
      authPlatform: 'bilibili',
      authEpoch: 'rev-1',
    }).then(() => null, err => err as Error & { dispatched?: unknown; cause?: unknown })
    expect(authErrCaught?.dispatched).toBe(false)
    expect(authErrCaught?.message).toBe('cookie-store-boom')
    expect(authErrCaught).not.toBe(rawAuthErr)
    expect(authErrCaught?.cause).toBe(rawAuthErr)
    expect('dispatched' in rawAuthErr).toBe(false)
    authFailBridge.dispose()
  }, 15_000)

  it('isolates concurrent real-Worker Douyu stream resolves for the same uncached room so aborting caller 1 never cancels caller 2', async () => {
    const userDataDir = makeTempDir('fy1-b1-douyu-same-ud-')
    const douyuPluginDir = makeTempDir('fy1-b1-douyu-plugin-')
    const douyuManifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'platform-douyu', 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>

    // Build live `plugins/platform-douyu/src/backend/index.ts` directly so edits & mutations are exercised immediately in a real Worker.
    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      root: REPO_ROOT,
      ssr: { noExternal: true },
      build: {
        ssr: path.join(REPO_ROOT, 'plugins', 'platform-douyu', 'src', 'backend', 'index.ts'),
        outDir: douyuPluginDir,
        emptyOutDir: false,
        minify: false,
        sourcemap: false,
        target: 'node24',
        rollupOptions: {
          external: ['electron', /^node:/],
          output: { format: 'es', entryFileNames: 'backend.mjs', codeSplitting: false },
        },
      },
    })
    const { frontend: _frontend, styles: _styles, ...backendOnlyManifest } = douyuManifest
    fs.writeFileSync(
      path.join(douyuPluginDir, 'plugin.json'),
      JSON.stringify({ ...backendOnlyManifest, backend: 'backend.mjs' }, null, 2),
      'utf8',
    )

    const routeLog: Array<{ url: string; routeTag: string }> = []
    const makeTaggedNetwork = (routeTag: string, signal?: AbortSignal) => ({
      signal,
      route: async (url: string) => {
        routeLog.push({ url, routeTag })
        return { kind: 'direct' as const }
      },
    })

    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()
    const ctrl3 = new AbortController()
    const ctrl4 = new AbortController()
    const netDefault = makeTaggedNetwork('default')
    const net1 = makeTaggedNetwork('route-1', ctrl1.signal)
    const net2 = makeTaggedNetwork('route-2', ctrl2.signal)
    const net3 = makeTaggedNetwork('route-3', ctrl3.signal)
    const net4 = makeTaggedNetwork('route-4', ctrl4.signal)

    const room288016Signals: AbortSignal[] = []
    let markBoth288016Entered!: () => void
    const both288016Entered = new Promise<void>(r => { markBoth288016Entered = r })
    let releaseSecond288016!: () => void
    const second288016Gate = new Promise<void>(r => { releaseSecond288016 = r })

    const room288017Signals: AbortSignal[] = []
    let markBoth288017Entered!: () => void
    const both288017Entered = new Promise<void>(r => { markBoth288017Entered = r })

    const roomHtml = (rid: number) =>
      `<script id="vike_pageContext" type="application/json">${JSON.stringify({
        pageProps: { room: { roomInfo: { roomInfo: { rid, vipId: rid, nickname: `主播${rid}` } } } },
      })}</script>`

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const reqSignal = init?.signal ?? undefined
      if (url === 'https://m.douyu.com/288016') {
        const idx = room288016Signals.length
        if (reqSignal) room288016Signals.push(reqSignal)
        if (room288016Signals.length === 2) markBoth288016Entered()
        if (idx === 0) {
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(reqSignal?.reason ?? new DOMException('aborted', 'AbortError'))
            if (reqSignal?.aborted) { onAbort(); return }
            reqSignal?.addEventListener('abort', onAbort, { once: true })
          })
        }
        await second288016Gate
        if (reqSignal?.aborted) throw reqSignal.reason ?? new DOMException('aborted', 'AbortError')
        return new Response(roomHtml(288016), { status: 200, headers: { 'content-type': 'text/html' } })
      }
      if (url.includes('/wgapi/livenc/liveweb/websec/getEncryption')) {
        return new Response(JSON.stringify({
          error: 0,
          data: { rand_str: 'seed', key: 'key', enc_time: 1, is_special: 0, enc_data: 'encrypted' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/lapi/live/getH5PlayV1/288016')) {
        return new Response(JSON.stringify({
          error: 0,
          data: {
            rtmp_url: 'https://hls3a.douyucdn.cn/live',
            rtmp_live: '288016.m3u8',
            rate: 0,
            multirates: [{ rate: 0, name: '原画' }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://m.douyu.com/288017') {
        if (reqSignal) room288017Signals.push(reqSignal)
        if (room288017Signals.length === 2) markBoth288017Entered()
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(reqSignal?.reason ?? new DOMException('aborted', 'AbortError'))
          if (reqSignal?.aborted) { onAbort(); return }
          reqSignal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      throw new Error(`Unexpected Douyu fetch URL: ${url}`)
    }

    const authBridge = new PluginAuthBridge({})
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      network: () => netDefault,
      mediaNetwork: () => netDefault,
      fetchImpl,
      resolve: async () => ['93.184.216.34'],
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
      authBridge,
      toolsBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      const loaded = await manager.loadDevDirectory(douyuPluginDir)
      expect(loaded.status).toBe('enabled')

      // Case 1: TWO concurrent playback resolves for the SAME uncached Douyu room (288016)
      // must NOT coalesce onto Caller 1's parentCallId/network.signal!
      const p1 = platformHost.resolveStream('douyu', { input: '288016', platform: 'douyu' }, ctrl1.signal, { network: net1 })
      const p2 = platformHost.resolveStream('douyu', { input: '288016', platform: 'douyu' }, ctrl2.signal, { network: net2 })

      await both288016Entered
      expect(room288016Signals).toHaveLength(2)
      const roomRoutes = routeLog.filter(e => e.url === 'https://m.douyu.com/288016').map(e => e.routeTag).sort()
      expect(roomRoutes).toEqual(['route-1', 'route-2'])

      // Aborting Caller 1 cancels ONLY Caller 1; Caller 2's fetch stays alive and completes cleanly!
      ctrl1.abort(new Error('cancel-slot-1'))
      const res1 = await p1
      expect(res1?.ok).toBe(false)
      expect(room288016Signals[0]?.aborted).toBe(true)
      expect(room288016Signals[1]?.aborted).toBe(false)

      releaseSecond288016()
      const res2 = await p2
      expect(res2).toMatchObject({
        ok: true,
        stream: {
          platform: 'douyu',
          url: 'https://hls3a.douyucdn.cn/live/288016.m3u8',
        },
      })

      // Case 2: When ALL callers for an uncached room (288017) abort, every upstream fetch aborts cleanly!
      const p3 = platformHost.resolveStream('douyu', { input: '288017', platform: 'douyu' }, ctrl3.signal, { network: net3 })
      const p4 = platformHost.resolveStream('douyu', { input: '288017', platform: 'douyu' }, ctrl4.signal, { network: net4 })
      await both288017Entered
      expect(room288017Signals).toHaveLength(2)

      ctrl3.abort(new Error('cancel-slot-3'))
      ctrl4.abort(new Error('cancel-slot-4'))
      const [res3, res4] = await Promise.all([p3, p4])
      expect(res3?.ok).toBe(false)
      expect(res4?.ok).toBe(false)
      expect(room288017Signals.every(s => s.aborted)).toBe(true)
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      toolsBridge.dispose()
      platformHost.dispose()
    }
  }, 25_000)
})
