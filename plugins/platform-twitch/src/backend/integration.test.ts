import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../../../server/config'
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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..')
const PLUGIN_SRC_DIR = path.resolve(THIS_DIR, '..', '..')

const tempDirs: string[] = []
let builtSharedDir = ''
let builtWorkerPath = ''
let childLauncherPath = ''
let builtTwitchDir = ''

function makeTempDir(prefix = 'fy1-twitch-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 4_000,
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

function writeDevPlugin(manifest: Record<string, unknown>, backendSource: string): string {
  const dir = makeTempDir(`fy1-sibling-${String(manifest.id ?? 'p')}-`)
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(dir, String(manifest.backend ?? 'backend.mjs')), backendSource, 'utf8')
  return dir
}

function createStubAcquisition(platformHost: PlatformHostRouter) {
  const capturedBufferInputs: Array<{ url: string; mediaAccess?: { entry: boolean; scope: { permits: (u: URL, addrs: readonly string[], entry: boolean) => boolean } } }> = []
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
    fetchImpl: vi.fn(async () => new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg1.ts\n', {
      status: 200,
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    })),
    proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
    dns: async () => ['93.184.216.34'],
    platformHost,
    builtinPlatformsEnabled: false,
  })
  return { acquisition, capturedBufferInputs, capturedMediaAccess }
}

const TWITCH_MASTER_M3U8 = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=99999999,CODECS="mp4a.40.2",VIDEO="audio_only"',
  'audio.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
  'source.m3u8?sig=real',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="720p30"',
  '720p30.m3u8?sig=real',
].join('\n')

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

beforeAll(async () => {
  builtSharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-twitch-worker-'))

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

  // 2. Build the real `fy1.platform-twitch` bundle via scripts/build-plugins.mjs (including AST isolation guard!).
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
  builtTwitchDir = path.join(builtSharedDir, 'platform-twitch')
  const archivePath = path.join(builtSharedDir, 'platform-twitch.fy')
  const built = await buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: PLUGIN_SRC_DIR,
    dirName: 'platform-twitch',
    outDir: builtTwitchDir,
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

describe('fy1.platform-twitch Real-Worker Pure-Core Integration', () => {
  it('runs built backend.mjs end-to-end across Acquisition, LiveSearchService, SavedRoomsMonitor, and FollowingService with builtinCalls === 0', async () => {
    const userDataDir = makeTempDir('fy1-twitch-ud-')
    let authNickname = 'TwitchTesterA'
    let authRevision = 'rev-1'
    let authToken: string | null = 'OAuth TEST_TWITCH_TOKEN_0001'
    let receivedGqlAuthHeader: string | undefined
    const recordedNetworkPurposes: Record<string, Array<string | undefined>> = {
      playbackToken: [],
      usher: [],
      search: [],
      roomMetadata: [],
      following: [],
    }

    const authBridge = new PluginAuthBridge({
      offlineAuthHandler: {
        getStatus: (platform) => platform === 'twitch'
          ? { platform: 'twitch', loggedIn: Boolean(authToken), busy: false, revision: authRevision, nickname: authNickname }
          : null,
        getAuthorization: async (platform) => platform === 'twitch' ? authToken : null,
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req) => {
        if (req.url === 'https://gql.twitch.tv/gql') {
          const body = JSON.parse(String(req.body ?? '{}')) as { operationName?: string; query?: string; variables?: Record<string, unknown> }
          if (body.operationName === 'PlaybackAccessToken') {
            recordedNetworkPurposes.playbackToken!.push(req.networkPurpose)
            receivedGqlAuthHeader = req.headers?.Authorization ?? req.headers?.authorization
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                data: {
                  streamPlaybackAccessToken: { value: '{"channel":"esl_csgo"}', signature: 'sig-live-1' },
                  user: { displayName: 'ESL_CSGO' },
                },
              }),
              dispatched: true,
            }
          }
          if (body.operationName === 'FollowedChannels') {
            recordedNetworkPurposes.following!.push(req.networkPurpose)
            const after = body.variables?.after ?? null
            if (!after) {
              return {
                status: 200,
                ok: true,
                url: req.url,
                headers: { 'content-type': 'application/json' },
                bodyText: JSON.stringify({
                  data: {
                    currentUser: {
                      id: '42',
                      follows: {
                        edges: [{
                          node: {
                            id: '100',
                            login: 'esl_csgo',
                            displayName: 'ESL_CSGO',
                            profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
                            broadcastSettings: { title: 'Fallback' },
                            stream: {
                              id: '9001',
                              title: 'IEM Katowice Grand Final',
                              type: 'live',
                              createdAt: new Date(Date.now() - 120_000).toISOString(),
                              viewersCount: 54321,
                            },
                          },
                        }],
                        pageInfo: { hasNextPage: true, endCursor: 'page-2-cursor' },
                      },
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
              bodyText: JSON.stringify({
                data: {
                  currentUser: {
                    id: '42',
                    follows: {
                      edges: [{
                        node: {
                          id: '101',
                          login: 'shroud',
                          displayName: 'shroud',
                          profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/shroud.png',
                          broadcastSettings: { title: 'Offline Channel' },
                          stream: null,
                        },
                      }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              }),
              dispatched: true,
            }
          }
          if (typeof body.query === 'string' && body.query.includes('query SearchFor')) {
            recordedNetworkPurposes.search!.push(req.networkPurpose)
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                data: {
                  searchFor: {
                    channels: {
                      edges: [{
                        item: {
                          id: '100',
                          login: 'esl_csgo',
                          displayName: 'ESL_CSGO',
                          profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
                          broadcastSettings: { title: 'Fallback' },
                          stream: {
                            id: '9001',
                            title: 'CS2 Major Live',
                            viewersCount: 54321,
                            type: 'live',
                            previewImageURL: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_esl_csgo-440x248.jpg',
                            game: { displayName: 'Counter-Strike' },
                          },
                        },
                      }],
                    },
                  },
                },
              }),
              dispatched: true,
            }
          }
          if (typeof body.query === 'string' && body.query.includes('query RoomMetadata')) {
            recordedNetworkPurposes.roomMetadata!.push(req.networkPurpose)
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                data: {
                  user: {
                    id: '100',
                    login: 'esl_csgo',
                    displayName: 'ESL_CSGO',
                    profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
                    broadcastSettings: { title: 'Offline Title' },
                    stream: {
                      id: '9001',
                      title: 'Room Monitor Live Title',
                      type: 'live',
                      createdAt: new Date(Date.now() - 60_000).toISOString(),
                    },
                  },
                },
              }),
              dispatched: true,
            }
          }
        }
        if (req.url.startsWith('https://usher.ttvnw.net/api/channel/hls/esl_csgo.m3u8')) {
          recordedNetworkPurposes.usher!.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: 'https://video-weaver.ttvnw.net/v1/playlist/esl_csgo/master.m3u8',
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
            bodyText: TWITCH_MASTER_M3U8,
            dispatched: true,
          }
        }
        return null
      },
    })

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
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    const { acquisition, capturedBufferInputs, capturedMediaAccess } = createStubAcquisition(platformHost)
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
    const savedDir = makeTempDir('fy1-twitch-saved-')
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

      // 1. BEFORE installing plugin: Acquisition MUST fail with `plugin-required` & zero builtin calls.
      const beforeInstall = await acquisition.resolve('https://www.twitch.tv/esl_csgo', undefined, 'official')
      expect(beforeInstall).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'twitch' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 2. Load the REAL built `fy1.platform-twitch` plugin into its isolated worker!
      const loaded = await manager.loadDevDirectory(builtTwitchDir)
      expect(loaded.id).toBe('fy1.platform-twitch')
      expect(loaded.status).toBe('enabled')

      const catalogEntry = manager.snapshot().platforms?.find(p => p.id === 'twitch')
      expect(catalogEntry).toMatchObject({
        id: 'twitch',
        label: 'Twitch',
        ownerPluginId: 'fy1.platform-twitch',
        source: 'plugin',
        state: 'ready',
      })

      expect(await platformHost.classifyMediaInput('https://www.twitch.tv/ESL_CSGO')).toMatchObject({
        matched: true,
        platform: 'twitch',
        roomId: 'esl_csgo',
        canonicalUrl: 'https://www.twitch.tv/esl_csgo',
        source: 'plugin',
      })

      // 3. Acquisition end-to-end with MediaAccess (mediaScopeId + mediaIsChild: true).
      const acqRes = await acquisition.resolve('https://www.twitch.tv/ESL_CSGO', undefined, 'official')
      expect(acqRes.ok).toBe(true)
      if (acqRes.ok) {
        expect(acqRes.stream.platform).toBe('twitch')
        expect(acqRes.stream.channel).toBe('esl_csgo')
        expect(acqRes.stream.streamerName).toBe('ESL_CSGO')
        expect(acqRes.stream.quality).toBe('chunked')
        expect(acqRes.stream.qualities).toEqual([
          { id: 'chunked', label: '1080p60（原画）', height: 1080, fps: 60 },
          { id: '720p30', label: '720p30', height: 720, fps: 30 },
        ])
      }
      expect(receivedGqlAuthHeader).toBe('OAuth TEST_TWITCH_TOKEN_0001')
      expect(capturedBufferInputs[0]?.url).toBe('https://video-weaver.ttvnw.net/v1/playlist/esl_csgo/source.m3u8?sig=real')
      // Verify Main reconstructed MediaAccess with `entry: false` (mediaIsChild: true) that blocks loopback targets!
      expect(capturedMediaAccess[0]).toBeDefined()
      expect(capturedMediaAccess[0]!.entry).toBe(false)
      expect(capturedMediaAccess[0]!.scope.permits(new URL('http://127.0.0.1/secret.m3u8'), ['127.0.0.1'], false)).toBe(false)

      // 4. LiveSearchService + opaque SearchImageStore proxy.
      const searchRes = await searchService.search({ query: 'eslcs', platforms: ['twitch'] })
      expect(searchRes.items).toHaveLength(1)
      const searchItem = searchRes.items[0]!
      expect(searchItem).toMatchObject({
        id: 'twitch:esl_csgo',
        platform: 'twitch',
        roomId: 'esl_csgo',
        nickname: 'ESL_CSGO',
        title: 'CS2 Major Live',
        category: 'Counter-Strike',
        status: 'live',
        viewerCount: 54321,
      })
      expect(searchItem.coverUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(searchItem.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      const servedCover = await imageStore.response(new Request(`app://app${searchItem.coverUrl!}`))
      expect(servedCover.status).toBe(200)
      expect(servedCover.headers.get('content-type')).toBe('image/png')

      // 5. SavedRoomsMonitor + createRoomMetadataCollector.
      const saved = savedStore.save({
        role: 'official',
        input: 'https://www.twitch.tv/esl_csgo',
        platform: 'twitch',
        label: 'Twitch ESL',
      })
      const refreshed = await monitor.refresh({ id: saved.id }, false)
      expect(refreshed[0]!.metadata).toMatchObject({
        roomId: 'esl_csgo',
        url: 'https://www.twitch.tv/esl_csgo',
        nickname: 'ESL_CSGO',
        title: 'Room Monitor Live Title',
        status: 'live',
        startTimeSource: 'platform',
      })
      expect(refreshed[0]!.metadata?.lastStartedAt).toBeTypeOf('number')

      // 6. FollowingService (source status + paginated read + opaque avatars + auth:changed cache invalidation).
      const sources1 = await followingService.listSources()
      expect(sources1).toEqual([
        expect.objectContaining({
          platform: 'twitch',
          loggedIn: true,
          busy: false,
          feedScope: 'all',
          supportsLiveStatus: true,
          accountLabel: 'TwitchTesterA',
        }),
      ])

      const folRes = await followingService.read({ platform: 'twitch' }, 1)
      expect(folRes.coverage).toBe('all-pages')
      expect(folRes.channels).toHaveLength(2)
      expect(folRes.channels[0]).toMatchObject({
        id: 'esl_csgo',
        platform: 'twitch',
        status: 'live',
        title: 'IEM Katowice Grand Final',
        popularity: 54321,
      })
      expect(folRes.channels[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(folRes.channels[1]).toMatchObject({
        id: 'shroud',
        status: 'offline',
        title: 'Offline Channel',
      })

      // Emit host `auth:changed` event -> plugin clears cached auth status immediately!
      authNickname = 'TwitchTesterB'
      authRevision = 'rev-2'
      manager.emitHostEvent('auth:changed', { platform: 'twitch', revision: 'rev-2', busy: false })
      await waitFor(async () => {
        const list = await followingService.listSources()
        return list.find(s => s.platform === 'twitch')?.accountLabel === 'TwitchTesterB'
      })

      // Logged-out following read surfaces `following-login-required` across worker IPC!
      authToken = null
      authRevision = 'rev-3'
      manager.emitHostEvent('auth:changed', { platform: 'twitch', revision: 'rev-3', busy: false })
      await expect(followingService.read({ platform: 'twitch', refresh: true }, 1))
        .rejects.toMatchObject({ code: 'following-login-required' })

      // Verify media vs api networkPurpose routing across every Twitch network call:
      // PlaybackAccessToken & Usher MUST use 'media' (for Twitch/custom media proxy routing),
      // while search, roomMetadata, and following stay on 'api'.
      expect(recordedNetworkPurposes.playbackToken).toEqual(['media'])
      expect(recordedNetworkPurposes.usher).toEqual(['media'])
      expect(recordedNetworkPurposes.search).toEqual(['api'])
      expect(recordedNetworkPurposes.roomMetadata).toEqual(['api'])
      expect(recordedNetworkPurposes.following).toEqual(['api', 'api'])

      // 7. Verify pure-core invocation counters: pluginCalls > 0 and builtinCalls === 0 for EVERY capability!
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform.twitch?.builtinCalls).toBe(0)
      expect(stats.byPlatform.twitch?.byCapability.stream?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.twitch?.byCapability.stream?.builtinCalls).toBe(0)
      expect(stats.byPlatform.twitch?.byCapability.search?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.twitch?.byCapability.search?.builtinCalls).toBe(0)
      expect(stats.byPlatform.twitch?.byCapability['room-metadata']?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.twitch?.byCapability['room-metadata']?.builtinCalls).toBe(0)
      expect(stats.byPlatform.twitch?.byCapability.following?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.twitch?.byCapability.following?.builtinCalls).toBe(0)

      // 8. Disable plugin -> Acquisition returns `plugin-required` with zero builtin fallback!
      await manager.setEnabled('fy1.platform-twitch', false)
      const afterDisable = await acquisition.resolve('https://www.twitch.tv/esl_csgo', undefined, 'official')
      expect(afterDisable).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'twitch' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      monitor.dispose()
      followingService.dispose()
      searchService.dispose()
      acquisition.dispose()
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 30_000)

  it('coexists with a sibling platform plugin (mocktv) and stays uninterrupted when mocktv crashes or reloads', async () => {
    const userDataDir = makeTempDir('fy1-twitch-coexist-')
    const siblingDir = writeDevPlugin(
      {
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.mocktv-sibling',
        name: 'MockTV Sibling',
        version: '1.0.0',
        backend: 'backend.mjs',
        hostCapabilities: ['platform.v1'],
        platforms: [
          {
            id: 'mocktv',
            label: 'MockTV',
            domains: ['live.mocktv.example'],
            capabilities: ['stream'],
          },
        ],
      },
      `
export function activate(ctx) {
  ctx.handle('crash-now', () => {
    setTimeout(() => process.exit(1), 5);
    return { crashing: true };
  });
  ctx.platform.register({
    id: 'mocktv',
    label: 'MockTV',
    domains: ['live.mocktv.example'],
    capabilities: ['stream'],
    async resolveStream() {
      return {
        ok: true,
        stream: {
          platform: 'mocktv',
          url: 'https://cdn.mocktv.example/live.m3u8',
          kind: 'hls',
          label: 'MockTV',
          channel: 'r1',
          requiresProxy: true,
        },
      };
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
        if (req.url === 'https://gql.twitch.tv/gql') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              data: {
                streamPlaybackAccessToken: { value: 'v', signature: 's' },
                user: { displayName: 'Shroud' },
              },
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://usher.ttvnw.net/api/channel/hls/shroud.m3u8')) {
          return {
            status: 200,
            ok: true,
            url: 'https://video-weaver.ttvnw.net/shroud/master.m3u8',
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
            bodyText: TWITCH_MASTER_M3U8,
            dispatched: true,
          }
        }
        return null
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
      authBridge,
      builtinPlatformsEnabled: false,
      forkWorker: (entry) => forkRealPluginWorker(entry),
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(builtTwitchDir)
      await manager.loadDevDirectory(siblingDir)

      const twitchBefore = manager.snapshot().plugins.find(p => p.id === 'fy1.platform-twitch')
      expect(twitchBefore?.hostState).toBe('running')
      expect(twitchBefore?.crashCount).toBe(0)

      // 1. Reload sibling plugin -> Twitch worker generation & stream resolution stay untouched!
      await manager.reloadPlugin('fy1.mocktv-sibling')
      const afterReload = await platformHost.resolveStream('twitch', { input: 'https://www.twitch.tv/shroud', platform: 'twitch' })
      expect(afterReload).toMatchObject({ ok: true, stream: { platform: 'twitch', channel: 'shroud' } })

      // 2. Crash sibling plugin worker -> wait until PluginManager ACTUALLY observes the sibling crash,
      //    then prove Twitch worker remained completely healthy with zero crashCount!
      await manager.invokePlugin('fy1.mocktv-sibling', 'crash-now', {})
      const siblingAfterCrash = await waitFor(() => {
        const entry = manager.snapshot().plugins.find(p => p.id === 'fy1.mocktv-sibling')
        return entry && ((entry.crashCount ?? 0) > 0 || entry.hostState !== 'running') ? entry : null
      })
      expect(siblingAfterCrash.crashCount ?? 0).toBeGreaterThan(0)

      const afterCrash = await platformHost.resolveStream('twitch', { input: 'https://www.twitch.tv/shroud', platform: 'twitch' })
      expect(afterCrash).toMatchObject({
        ok: true,
        stream: {
          platform: 'twitch',
          channel: 'shroud',
          url: 'https://video-weaver.ttvnw.net/shroud/source.m3u8?sig=real',
        },
      })
      const twitchAfter = manager.snapshot().plugins.find(p => p.id === 'fy1.platform-twitch')
      expect(twitchAfter?.hostState).toBe('running')
      expect(twitchAfter?.crashCount).toBe(0)
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 30_000)
})
