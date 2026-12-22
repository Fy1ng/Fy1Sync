import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { build as viteBuild } from 'vite'
import { resolveConfig } from '../../../../server/config'
import type { ChatMessage, DanmakuState } from '../../../../server/danmaku/types'
import { FollowingService } from '../../../../server/following/service'
import { createRoomMetadataCollector } from '../../../../server/platforms/roomMetadata'
import { SearchImageStore } from '../../../../server/search/imageStore'
import { LiveSearchService } from '../../../../server/search/service'
import { Acquisition } from '../../../../electron/acquisition'
import type { BrowserCookie, LoginPlatform, LoginStatus, PlatformLoginStatus } from '../../../../electron/cookies'
import { SavedRoomsStore } from '../../../../electron/savedRooms'
import { SavedRoomsMonitor } from '../../../../electron/savedRoomsMonitor'
import { PluginAuthBridge } from '../../../../electron/plugins/authBridge'
import { PluginNetworkBridge } from '../../../../electron/plugins/networkBridge'
import { getPluginStreamExtractionHandle, PlatformHostRouter } from '../../../../electron/plugins/platformHost'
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
let builtArchivePath = ''

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const CHANNEL_ID = 'UC1234567890123456789012'
const VIDEO_A = 'videoA12345'
const VIDEO_B = 'videoB67890'
const VIDEO_C = 'videoC99999'

function makeYouTubeLiveInfo(videoId: string, tag: string) {
  return {
    id: videoId,
    channel_id: CHANNEL_ID,
    channel: 'ESL Counter-Strike',
    is_live: true,
    live_status: 'is_live',
    formats: [
      { format_id: '300', protocol: 'm3u8_native', ext: 'mp4', height: 720, fps: 60, vcodec: 'avc1.4D4020', acodec: 'mp4a.40.2', tbr: 2922, url: `https://manifest.googlevideo.com/${tag}/300.m3u8` },
      { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, vcodec: 'avc1.4D402A', acodec: 'mp4a.40.2', tbr: 5552, url: `https://manifest.googlevideo.com/${tag}/301.m3u8` },
      { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: `https://rr1---sn-${tag}.googlevideo.com/videoplayback?itag=140&tag=${tag}` },
      { format_id: '308', protocol: 'https', ext: 'webm', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', tbr: 9000, url: `https://rr1---sn-${tag}.googlevideo.com/videoplayback?itag=308&tag=${tag}` },
      { format_id: '313', protocol: 'https', ext: 'webm', height: 2160, fps: 30, vcodec: 'vp09.00.51.08', acodec: 'none', tbr: 12000, url: `https://rr1---sn-${tag}.googlevideo.com/videoplayback?itag=313&tag=${tag}` },
    ],
  }
}

function makeTempDir(prefix = 'fy1-yt-int-'): string {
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

interface CapturedBufferPrepared {
  url: string
  adaptive?: { videoUrl: string; audioUrl: string; videoContainer: 'webm' | 'mp4'; height: number }
  refreshAdaptive?: (signal: AbortSignal) => Promise<{ videoUrl: string; audioUrl: string } | undefined>
}

function createStubAcquisition(platformHost: PlatformHostRouter) {
  const capturedBufferInputs: CapturedBufferPrepared[] = []
  const capturedPrepares: Array<(hlsOnly?: boolean, resolveOptions?: Record<string, unknown>) => Promise<CapturedBufferPrepared>> = []
  const bufListeners = new Set<(state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void>()
  let routeGenSeq = 0
  const stubBuffer = {
    subscribe: (listener: (state: { role: string; state: string; hasVideo?: boolean; completeSegments?: number; seconds: number }) => void) => {
      bufListeners.add(listener)
      return () => { bufListeners.delete(listener) }
    },
    start: vi.fn(async (role: string, prepare: (hlsOnly?: boolean, resolveOptions?: Record<string, unknown>) => Promise<CapturedBufferPrepared>) => {
      capturedPrepares.push(prepare)
      for (const l of bufListeners) l({ role, state: 'starting', seconds: 0 })
      const prepared = await prepare(false)
      capturedBufferInputs.push(prepared)
      const gen = String(++routeGenSeq)
      const url = `app://app/buffer/session/${role}/${gen}/index.m3u8`
      for (const l of bufListeners) l({ role, state: 'ready', hasVideo: true, completeSegments: 1, seconds: 6 })
      return { url, generation: gen }
    }),
    stop: vi.fn(async () => {}),
    stopGeneration: vi.fn(async () => {}),
  }
  const emptyLogin: PlatformLoginStatus = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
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
    mediaInput: vi.fn(async (url) => ({ url, proxyUrl: url })),
    fetchImpl: vi.fn(async () => new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg1.ts\n', {
      status: 200,
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    })),
    proxy: { ...resolveConfig({}).proxy, hosts: ['*'] },
    dns: async () => ['93.184.216.34'],
    platformHost,
    builtinPlatformsEnabled: false,
  })
  return { acquisition, capturedBufferInputs, capturedPrepares }
}

function makeWatchPageHtml(videoId: string, channelId: string, title: string, chatToken: string): string {
  const player = {
    videoDetails: {
      videoId,
      channelId,
      author: 'ESL Counter-Strike',
      title,
      isLiveContent: true,
      thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${videoId}/hqdefault_live.jpg` }] },
    },
    microformat: {
      playerMicroformatRenderer: {
        liveBroadcastDetails: { isLiveNow: true, startTimestamp: new Date(Date.now() - 120_000).toISOString() },
      },
    },
  }
  const ytcfg = {
    INNERTUBE_API_KEY: 'AIzaSyIntegrationTestKey12345',
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261201.00.00', visitorData: 'vis-int-1' } },
  }
  const initialData = {
    currentVideoEndpoint: { watchEndpoint: { videoId } },
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [{
              videoSecondaryInfoRenderer: {
                owner: {
                  videoOwnerRenderer: {
                    title: { runs: [{ text: 'ESL Counter-Strike' }] },
                    navigationEndpoint: { browseEndpoint: { browseId: channelId } },
                    thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/esl-int-avatar.jpg' }] },
                  },
                },
              },
            }],
          },
        },
        conversationBar: {
          liveChatRenderer: {
            continuations: [{ reloadContinuationData: { continuation: chatToken } }],
          },
        },
      },
    },
  }
  return `<!doctype html><html><script>ytcfg.set(${JSON.stringify(ytcfg)});</script><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script><script>var ytInitialData = ${JSON.stringify(initialData)};</script></html>`
}

function makeFollowingHtml(channels: Array<{ id: string; title: string; handle: string }>, continuation?: string): string {
  const ytcfg = {
    LOGGED_IN: true,
    SESSION_INDEX: '0',
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261201.00.00', visitorData: 'vis-fol' } },
  }
  const listItems: unknown[] = channels.map(ch => ({
    channelRenderer: {
      channelId: ch.id,
      title: { simpleText: ch.title },
      navigationEndpoint: { browseEndpoint: { browseId: ch.id, canonicalBaseUrl: `/${ch.handle}` } },
      thumbnail: { thumbnails: [{ url: `https://yt3.ggpht.com/${ch.id}.jpg` }] },
    },
  }))
  if (continuation) {
    listItems.push({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: continuation } } } })
  }
  const initialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            tabIdentifier: 'FEchannels',
            selected: true,
            content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: listItems } }] } },
          },
        }],
      },
    },
  }
  return `<!doctype html><html><script>ytcfg.set(${JSON.stringify(ytcfg)});</script><script>var ytInitialData = ${JSON.stringify(initialData)};</script></html>`
}

beforeAll(async () => {
  builtSharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-yt-worker-'))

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

  // 2. Build the real `fy1.platform-youtube` `.fy` package via scripts/build-plugins.mjs (including AST isolation guard!).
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
  const builtOutDir = path.join(builtSharedDir, 'platform-youtube')
  builtArchivePath = path.join(builtSharedDir, 'platform-youtube.fy')
  const built = await buildPlugin({
    repoRoot: REPO_ROOT,
    pluginSrcDir: PLUGIN_SRC_DIR,
    dirName: 'platform-youtube',
    outDir: builtOutDir,
    archivePath: builtArchivePath,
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

describe('fy1.platform-youtube Real-Worker Pure-Core Integration (.fy package)', () => {
  it('runs bundled .fy archive end-to-end across real Acquisition (pinning explicit video across switch/reconnect/adaptive refresh), rollover, Main handle provenance, danmaku abort, search, room-metadata, and following with builtinCalls === 0', async () => {
    const userDataDir = makeTempDir('fy1-yt-ud-')
    let authNickname = 'YtTesterA'
    let authRevision = 'rev-1'
    let loggedIn = true
    let ytDlpInvocations = 0
    let channelLiveVideoId = VIDEO_B
    const ytDlpUrls: string[] = []
    let liveChatPolls = 0
    let inFlightChatSignal: AbortSignal | undefined
    const recordedPurposes: {
      chatBootstrap: Array<string | undefined>
      chatPoll: Array<string | undefined>
      search: Array<string | undefined>
      roomMetadata: Array<string | undefined>
      following: Array<string | undefined>
    } = {
      chatBootstrap: [],
      chatPoll: [],
      search: [],
      roomMetadata: [],
      following: [],
    }
    const futureExp = Math.floor(Date.now() / 1000) + 3600
    const makeCookies = (): BrowserCookie[] => [
      { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'yt-int-login-secret', secure: true, httpOnly: true, expirationDate: futureExp },
      { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'yt-int-sapi-0', secure: true, httpOnly: false, expirationDate: futureExp },
      { domain: '.youtube.com', path: '/', name: '__Secure-3PAPISID', value: 'yt-int-sapi-3', secure: true, httpOnly: false, expirationDate: futureExp },
    ]
    const emptyLogin: PlatformLoginStatus = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }

    let emitEventRef: ((topic: string, data: unknown) => void) | undefined
    const authBridge = new PluginAuthBridge({
      emitHostEvent: (topic, data) => emitEventRef?.(topic, data),
      logins: {
        localLoginStatus: async (): Promise<LoginStatus> => ({
          youtube: { ...emptyLogin, loggedIn, ...(loggedIn ? { nickname: authNickname } : {}) },
          twitch: { ...emptyLogin },
          douyu: { ...emptyLogin },
          bilibili: { ...emptyLogin },
          huya: { ...emptyLogin },
          douyin: { ...emptyLogin },
        }),
        loginInProgress: (_p: LoginPlatform) => false,
        readRevision: (p: LoginPlatform) => p === 'youtube' ? authRevision : '0',
        cookieHeader: async () => '',
        twitchAuthorization: async () => '',
        readHuyaSendCredentials: async () => { throw new Error('unused') },
        douyinSigningMaterial: async () => { throw new Error('unused') },
        withYoutubeReadOnlyCookies: async <T>(
          cb: (cookies: BrowserCookie[], controls: { hasPendingWaiters(): boolean; signal: AbortSignal }) => Promise<T>,
        ) => cb(loggedIn ? makeCookies() : [], { hasPendingWaiters: () => false, signal: new AbortController().signal }),
      },
    })

    // URL-sensitive offline yt-dlp fixture:
    // - /watch?v=videoA12345 ALWAYS returns concurrent live stream A (`videoa-r<n>`)
    // - /channel/UC.../live returns concurrent live stream B (and later rolls over to stream C!)
    const toolsBridge = new PluginToolsBridge({
      authBridge,
      offlineYtDlpHandler: async (input) => {
        ytDlpInvocations += 1
        ytDlpUrls.push(input.url)
        if (input.url === `https://www.youtube.com/watch?v=${VIDEO_A}`) {
          return makeYouTubeLiveInfo(VIDEO_A, `videoa-r${ytDlpInvocations}`)
        }
        return makeYouTubeLiveInfo(channelLiveVideoId, `chan-${channelLiveVideoId.toLowerCase()}-r${ytDlpInvocations}`)
      },
    })

    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req, signal) => {
        if (req.url.startsWith('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat')) {
          recordedPurposes.chatPoll.push(req.networkPurpose)
          liveChatPolls += 1
          if (liveChatPolls === 1) {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                continuationContents: {
                  liveChatContinuation: {
                    // Use minimum poll delay so poll 2 starts promptly and hangs in-flight for abort testing.
                    continuations: [{ timedContinuationData: { continuation: 'CHAT-CONT-2', timeoutMs: 1000 } }],
                    actions: [
                      {
                        addChatItemAction: {
                          item: {
                            liveChatTextMessageRenderer: {
                              id: 'yt-live-msg-1',
                              authorName: { simpleText: 'LiveViewer' },
                              authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' }, tooltip: 'Moderator' } }],
                              message: { runs: [{ text: 'Nice clutch! ' }, { emoji: { emojiId: '🔥', isCustomEmoji: false } }] },
                            },
                          },
                        },
                      },
                      {
                        addChatItemAction: {
                          item: {
                            liveChatPaidMessageRenderer: {
                              id: 'yt-live-sc-1',
                              authorName: { simpleText: 'ScSupporter' },
                              purchaseAmountText: { simpleText: '$10.00' },
                              headerBackgroundColor: 0xffffca28,
                              message: { runs: [{ text: 'Go ESL!' }] },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              }),
              dispatched: true,
            }
          }
          // Poll 2 hangs in-flight until aborted by closeSession!
          inFlightChatSignal = signal
          return await new Promise((_resolve, reject) => {
            if (signal.aborted) {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
              return
            }
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            }, { once: true })
          })
        }
        if (req.url.startsWith('https://www.youtube.com/youtubei/v1/search')) {
          recordedPurposes.search.push(req.networkPurpose)
          const body = JSON.parse(String(req.body ?? '{}')) as { params?: string }
          if (body.params === 'EgJAAQ==') {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                contents: {
                  twoColumnSearchResultsRenderer: {
                    primaryContents: {
                      sectionListRenderer: {
                        contents: [{
                          itemSectionRenderer: {
                            contents: [{
                              videoRenderer: {
                                videoId: VIDEO_A,
                                title: { runs: [{ text: 'CS2 Major YouTube Live' }] },
                                badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }],
                                viewCountText: { simpleText: '42,000 watching' },
                                ownerText: {
                                  runs: [{
                                    text: 'ESL CS',
                                    navigationEndpoint: { browseEndpoint: { browseId: CHANNEL_ID, canonicalBaseUrl: '/@eslcs' } },
                                  }],
                                },
                                thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${VIDEO_A}/hqdefault_live.jpg` }] },
                                channelThumbnailSupportedRenderers: {
                                  channelThumbnailWithLinkRenderer: {
                                    thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/esl-search-avatar.jpg' }] },
                                  },
                                },
                              },
                            }],
                          },
                        }],
                      },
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
            bodyText: JSON.stringify({ contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [] } } } } }),
            dispatched: true,
          }
        }
        if (req.url === 'https://www.youtube.com/feed/channels') {
          recordedPurposes.following.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html' },
            setCookies: ['SAPISID=yt-int-sapi-rotated; Domain=.youtube.com; Path=/; Secure'],
            bodyText: makeFollowingHtml([{ id: CHANNEL_ID, title: 'ESL CS', handle: '@eslcs' }], 'FOL-CONT-2'),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://www.youtube.com/youtubei/v1/browse')) {
          recordedPurposes.following.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              onResponseReceivedActions: [{
                appendContinuationItemsAction: {
                  continuationItems: [{
                    channelRenderer: {
                      channelId: 'UC2222222222222222222222',
                      title: { simpleText: 'PGL' },
                      navigationEndpoint: { browseEndpoint: { browseId: 'UC2222222222222222222222', canonicalBaseUrl: '/@PGL' } },
                      thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/pgl.jpg' }] },
                    },
                  }],
                },
              }],
            }),
            dispatched: true,
          }
        }
        if (req.url === `https://www.youtube.com/watch?v=${VIDEO_A}`) {
          recordedPurposes.chatBootstrap.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'text/html' },
            bodyText: makeWatchPageHtml(VIDEO_A, CHANNEL_ID, 'ESL Live Video Title', 'CHAT-CONT-1'),
            dispatched: true,
          }
        }
        if (req.url === 'https://www.youtube.com/@eslcs/live') {
          recordedPurposes.roomMetadata.push(req.networkPurpose)
          return {
            status: 200,
            ok: true,
            url: `https://www.youtube.com/watch?v=${VIDEO_A}`,
            headers: { 'content-type': 'text/html' },
            bodyText: makeWatchPageHtml(VIDEO_A, CHANNEL_ID, 'ESL Channel Live Title', 'CHAT-CONT-1'),
            dispatched: true,
          }
        }
        return null
      },
    })

    const socketBridge = new PluginSocketBridge({ authBridge })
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
    emitEventRef = (topic, data) => manager.emitHostEvent(topic, data)

    const { acquisition, capturedBufferInputs, capturedPrepares } = createStubAcquisition(platformHost)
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
    const savedDir = makeTempDir('fy1-yt-saved-')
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

      // 1. Before installing `.fy`: Acquisition fails with `plugin-required` and zero builtin calls.
      const beforeInstall = await acquisition.resolve(`https://www.youtube.com/watch?v=${VIDEO_A}`, undefined, 'official')
      expect(beforeInstall).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'youtube' },
      })
      expect(platformHost.getInvocationStats().totalBuiltinCalls).toBe(0)

      // 2. Install the REAL bundled `platform-youtube.fy` archive via PluginManager!
      const installed = await manager.installPackageFromFile(builtArchivePath)
      expect(installed.id).toBe('fy1.platform-youtube')
      expect(installed.status).toBe('enabled')

      expect(await platformHost.classifyMediaInput(`yt:${VIDEO_A}`)).toMatchObject({
        matched: true,
        platform: 'youtube',
        roomId: VIDEO_A,
        canonicalUrl: `https://www.youtube.com/watch?v=${VIDEO_A}`,
        source: 'plugin',
      })

      // 3. Real Acquisition E2E — Blocking 1 & Non-Blocking 1:
      // Concurrent live streams A (watch?v=VIDEO_A) and B (/channel/UC.../live) share CHANNEL_ID.
      // Resolve -> switchQuality -> reconnect prepare() -> refreshAdaptive() MUST ALL stay pinned to VIDEO_A!
      const acqInitial = await acquisition.resolve(`https://www.youtube.com/watch?v=${VIDEO_A}`, undefined, 'official')
      expect(acqInitial.ok).toBe(true)
      if (acqInitial.ok) {
        expect(acqInitial.stream).toMatchObject({
          platform: 'youtube',
          channel: VIDEO_A,
          danmakuRoom: `youtube:${VIDEO_A}`,
          sourceRoom: CHANNEL_ID,
          quality: '301',
        })
      }
      expect(capturedBufferInputs[0]?.url).toContain('videoa-r1/301.m3u8')

      // Switch quality to 1440p60 adaptive -> Acquisition passes confirmedRoom = CHANNEL_ID + input = watch?v=VIDEO_A!
      const acqSwitched = await acquisition.switchQuality('official', '308')
      expect(acqSwitched.ok).toBe(true)
      if (acqSwitched.ok) {
        expect(acqSwitched.stream).toMatchObject({
          platform: 'youtube',
          channel: VIDEO_A,
          sourceRoom: CHANNEL_ID,
          quality: '308',
        })
      }
      const extractRunNum = (url: string | undefined): number => {
        const m = url?.match(/videoa-r(\d+)/)
        return m ? Number(m[1]) : -1
      }
      const switchedPrepared = capturedBufferInputs.at(-1)!
      const switchedRun = extractRunNum(switchedPrepared.adaptive?.videoUrl)
      expect(switchedRun).toBeGreaterThan(1)
      expect(switchedPrepared.adaptive?.videoUrl).not.toContain('videob')

      // Reconnect (hlsOnly = false) via captured prepare() -> stays pinned to VIDEO_A and gets fresh signed URL!
      const reconnectedPrepared = await capturedPrepares.at(-1)!(false)
      const reconnectedRun = extractRunNum(reconnectedPrepared.adaptive?.videoUrl)
      expect(reconnectedRun).toBeGreaterThan(switchedRun)
      expect(reconnectedPrepared.adaptive?.videoUrl).not.toBe(switchedPrepared.adaptive?.videoUrl)

      // Adaptive refresh via captured refreshAdaptive() -> stays pinned to VIDEO_A and gets fresh signed URL!
      expect(reconnectedPrepared.refreshAdaptive).toBeTypeOf('function')
      const refreshedAdaptive = await reconnectedPrepared.refreshAdaptive!(new AbortController().signal)
      expect(refreshedAdaptive).toBeDefined()
      const refreshedRun = extractRunNum(refreshedAdaptive?.videoUrl)
      expect(refreshedRun).toBeGreaterThan(reconnectedRun)
      expect(refreshedAdaptive?.videoUrl).not.toBe(reconnectedPrepared.adaptive?.videoUrl)
      expect(ytDlpUrls.length).toBeGreaterThanOrEqual(4)
      expect(ytDlpUrls.every(u => u === `https://www.youtube.com/watch?v=${VIDEO_A}`)).toBe(true)

      // 4. Blocking 2 + Main-side extractionHandleId WeakMap provenance:
      // Channel stream rollover (/channel/UC.../live: VIDEO_B -> VIDEO_C) MUST always run fresh yt-dlp & mint new handleId!
      const rollBefore = await platformHost.resolveStream('youtube', {
        input: `https://www.youtube.com/channel/${CHANNEL_ID}/live`,
        platform: 'youtube',
      })
      expect(rollBefore && rollBefore.ok).toBe(true)
      let handleBeforeRoll = ''
      if (rollBefore && rollBefore.ok) {
        expect(rollBefore.stream.channel).toBe(VIDEO_B)
        handleBeforeRoll = getPluginStreamExtractionHandle(rollBefore.stream) ?? ''
        expect(handleBeforeRoll).toBeTruthy()
        const mainRecord = toolsBridge.resolveHandle(handleBeforeRoll)
        expect(mainRecord).not.toBeNull()
        expect(mainRecord?.pluginId).toBe('fy1.platform-youtube')
        expect(mainRecord?.authRevision).toBe('rev-1')
        expect(mainRecord?.url).toBe(`https://www.youtube.com/channel/${CHANNEL_ID}/live`)
      }

      channelLiveVideoId = VIDEO_C
      const rollAfter = await platformHost.resolveStream('youtube', {
        input: `https://www.youtube.com/channel/${CHANNEL_ID}/live`,
        platform: 'youtube',
      })
      expect(rollAfter && rollAfter.ok).toBe(true)
      if (rollAfter && rollAfter.ok) {
        expect(rollAfter.stream.channel).toBe(VIDEO_C)
        const handleAfterRoll = getPluginStreamExtractionHandle(rollAfter.stream) ?? ''
        expect(handleAfterRoll).toBeTruthy()
        expect(handleAfterRoll).not.toBe(handleBeforeRoll)
        expect(toolsBridge.resolveHandle(handleAfterRoll)?.url).toBe(`https://www.youtube.com/channel/${CHANNEL_ID}/live`)
      }

      // Auth change invalidation updates following source status & tags new handles with rev-2.
      authRevision = 'rev-2'
      authNickname = 'YtTesterB'
      toolsBridge.invalidateAuth('youtube')
      authBridge.notifyAuthChanged('youtube')
      await waitFor(async () => {
        const list = await followingService.listSources()
        return list.find(s => s.platform === 'youtube')?.accountLabel === 'YtTesterB'
      })
      const afterAuthChange = await platformHost.resolveStream('youtube', {
        input: `https://youtu.be/${VIDEO_A}`,
        platform: 'youtube',
      })
      expect(afterAuthChange && afterAuthChange.ok).toBe(true)
      if (afterAuthChange && afterAuthChange.ok) {
        const hRev2 = getPluginStreamExtractionHandle(afterAuthChange.stream)
        expect(hRev2).toBeTruthy()
        expect(toolsBridge.resolveHandle(hRev2!)?.authRevision).toBe('rev-2')
      }

      // 5. Live Chat session (Non-Blocking 3): emits ChatMessages, hangs poll 2 in-flight,
      //    and closeSession MUST abort the in-flight AbortSignal immediately with 0 subsequent requests!
      const chatMessages: ChatMessage[] = []
      const chatStates: DanmakuState[] = []
      const danmakuClient = platformHost.createDanmakuClient('youtube', VIDEO_A, {
        onMessage: (msg) => chatMessages.push(msg),
        onState: (state) => chatStates.push(state),
      })
      expect(danmakuClient).not.toBeNull()
      danmakuClient!.connect()

      await waitFor(() => chatMessages.length >= 2)
      expect(chatStates).toContain('connected')
      expect(chatMessages[0]).toMatchObject({
        id: 'yt-live-msg-1',
        username: 'LiveViewer',
        text: 'Nice clutch! 🔥',
        platform: 'youtube',
        room: `youtube:${VIDEO_A}`,
      })
      expect(chatMessages[1]).toMatchObject({
        id: 'yt-live-sc-1',
        username: 'ScSupporter',
        text: '[SC $10.00] Go ESL!',
        color: 0xffca28,
      })

      // Wait until poll 2 is ACTUALLY in-flight & hanging on Main's PluginNetworkBridge!
      await waitFor(() => inFlightChatSignal !== undefined, 3_000)
      expect(inFlightChatSignal?.aborted).toBe(false)
      expect(platformHost.activeDanmakuSessionCount('fy1.platform-youtube')).toBe(1)

      const pollsBeforeClose = liveChatPolls
      danmakuClient!.close()

      // Verify in-flight poll AbortSignal aborts immediately across worker -> Main net.abort IPC!
      await waitFor(() => inFlightChatSignal?.aborted === true, 2_000)
      expect(platformHost.activeDanmakuSessionCount('fy1.platform-youtube')).toBe(0)
      // Wait past the 1000ms live-chat poll interval to prove 0 further polls occur after closeSession.
      await new Promise(resolve => setTimeout(resolve, 1_200))
      expect(liveChatPolls).toBe(pollsBeforeClose)
      expect(chatMessages).toHaveLength(2)

      // 6. LiveSearchService + opaque SearchImageStore proxy.
      const searchRes = await searchService.search({ query: 'esl', platforms: ['youtube'] })
      expect(searchRes.items).toHaveLength(1)
      expect(searchRes.items[0]).toMatchObject({
        id: `youtube:${VIDEO_A}`,
        platform: 'youtube',
        roomId: VIDEO_A,
        displayRoom: '@eslcs',
        status: 'live',
        viewerCount: 42000,
      })
      expect(searchRes.items[0]!.coverUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(searchRes.items[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      const servedCover = await imageStore.response(new Request(`app://app${searchRes.items[0]!.coverUrl!}`))
      expect(servedCover.status).toBe(200)
      expect(servedCover.headers.get('content-type')).toBe('image/png')

      // 7. SavedRoomsMonitor + createRoomMetadataCollector preserving video vs channel canonical keys!
      const savedVideo = savedStore.save({
        role: 'official',
        input: `https://www.youtube.com/watch?v=${VIDEO_A}`,
        platform: 'youtube',
        label: 'YouTube Video',
      })
      const savedChannel = savedStore.save({
        role: 'commentary',
        input: 'https://www.youtube.com/@eslcs/live',
        platform: 'youtube',
        label: 'YouTube Channel',
      })
      const refreshedVideo = await monitor.refresh({ id: savedVideo.id }, false)
      expect(refreshedVideo.find(r => r.id === savedVideo.id)?.metadata).toMatchObject({
        roomId: CHANNEL_ID,
        url: `https://www.youtube.com/watch?v=${VIDEO_A}`,
        status: 'live',
        title: 'ESL Live Video Title',
      })
      const refreshedChannel = await monitor.refresh({ id: savedChannel.id }, false)
      expect(refreshedChannel.find(r => r.id === savedChannel.id)?.metadata).toMatchObject({
        roomId: CHANNEL_ID,
        url: `https://www.youtube.com/channel/${CHANNEL_ID}/live`,
        status: 'live',
        title: 'ESL Channel Live Title',
      })

      // 8. FollowingService (source status + paginated read + opaque avatars + logged-out error + zero cookie leaks).
      const sources = await followingService.listSources()
      expect(sources).toEqual([
        expect.objectContaining({
          platform: 'youtube',
          loggedIn: true,
          busy: false,
          feedScope: 'all',
          supportsLiveStatus: false,
          accountLabel: 'YtTesterB',
        }),
      ])
      const folRes = await followingService.read({ platform: 'youtube' }, 1)
      expect(folRes.coverage).toBe('all-pages')
      expect(folRes.supportsLiveStatus).toBe(false)
      expect(folRes.channels).toHaveLength(2)
      expect(folRes.channels[0]).toMatchObject({ id: CHANNEL_ID, roomId: '@eslcs', status: 'unknown' })
      expect(folRes.channels[0]!.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)
      expect(JSON.stringify(folRes)).not.toMatch(/yt-int-login-secret|yt-int-sapi/)

      loggedIn = false
      authRevision = 'rev-3'
      authBridge.notifyAuthChanged('youtube')
      await expect(followingService.read({ platform: 'youtube', refresh: true }, 1))
        .rejects.toMatchObject({ code: 'following-login-required' })

      // Verify api networkPurpose across chat/search/metadata/following (non-empty + strictly 'api').
      expect(recordedPurposes.chatBootstrap.length).toBeGreaterThan(0)
      expect(recordedPurposes.chatBootstrap.every(p => p === 'api')).toBe(true)
      expect(recordedPurposes.chatPoll.length).toBeGreaterThan(0)
      expect(recordedPurposes.chatPoll.every(p => p === 'api')).toBe(true)
      expect(recordedPurposes.search.length).toBeGreaterThan(0)
      expect(recordedPurposes.search.every(p => p === 'api')).toBe(true)
      expect(recordedPurposes.roomMetadata.length).toBeGreaterThan(0)
      expect(recordedPurposes.roomMetadata.every(p => p === 'api')).toBe(true)
      expect(recordedPurposes.following.length).toBeGreaterThan(0)
      expect(recordedPurposes.following.every(p => p === 'api')).toBe(true)

      // 9. Pure-core invocation counters: pluginCalls > 0 and builtinCalls === 0 across EVERY capability!
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform.youtube?.builtinCalls).toBe(0)
      expect(stats.byPlatform.youtube?.byCapability.stream?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.youtube?.byCapability.stream?.builtinCalls).toBe(0)
      expect(stats.byPlatform.youtube?.byCapability.danmaku?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.youtube?.byCapability.danmaku?.builtinCalls).toBe(0)
      expect(stats.byPlatform.youtube?.byCapability.search?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.youtube?.byCapability.search?.builtinCalls).toBe(0)
      expect(stats.byPlatform.youtube?.byCapability['room-metadata']?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.youtube?.byCapability['room-metadata']?.builtinCalls).toBe(0)
      expect(stats.byPlatform.youtube?.byCapability.following?.pluginCalls).toBeGreaterThan(0)
      expect(stats.byPlatform.youtube?.byCapability.following?.builtinCalls).toBe(0)

      // 10. Disable plugin -> returns plugin-required with zero builtin fallback!
      await manager.setEnabled('fy1.platform-youtube', false)
      const afterDisable = await acquisition.resolve(`https://www.youtube.com/watch?v=${VIDEO_A}`, undefined, 'official')
      expect(afterDisable).toMatchObject({
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'youtube' },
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
      toolsBridge.dispose()
      authBridge.dispose()
      platformHost.dispose()
    }
  }, 30_000)
})
