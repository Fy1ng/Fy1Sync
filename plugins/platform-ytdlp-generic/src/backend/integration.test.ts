import { fork, type ChildProcess } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build as viteBuild } from 'vite'
import { buildFfmpegArgs } from '../../../../electron/bufferManager'
import { resolveConfig } from '../../../../server/config'
import { StreamFailureError } from '../../../../server/networkFailure'
import { resolveStream } from '../../../../server/platforms'
import { PluginAuthBridge } from '../../../../electron/plugins/authBridge'
import { PluginNetworkBridge } from '../../../../electron/plugins/networkBridge'
import { PlatformHostRouter } from '../../../../electron/plugins/platformHost'
import { PluginManager, type PluginWorkerProcessLike } from '../../../../electron/plugins/pluginManager'
import { PluginSocketBridge } from '../../../../electron/plugins/socketBridge'
import { PluginToolsBridge } from '../../../../electron/plugins/toolsBridge'
import { classifyYtDlpGenericTarget } from '../../../../electron/ytdlp'
import type { PluginNetRequest, PluginNetResponse, PluginYtDlpRunRequest } from '../../../../packages/plugin-sdk'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const tempDirs: string[] = []
let builtWorkerPath = ''
let childLauncherPath = ''
let genericArchivePath = ''
let twitchArchivePath = ''

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function forkRealPluginWorker(entryPath: string): PluginWorkerProcessLike {
  const child: ChildProcess = fork(childLauncherPath, [entryPath], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const messageListeners = new Set<(msg: unknown) => void>()
  const exitListeners = new Set<(code: number) => void>()
  child.on('message', (msg) => {
    for (const listener of messageListeners) listener(msg)
  })
  child.on('exit', (code) => {
    for (const listener of exitListeners) listener(code ?? 1)
  })
  return {
    postMessage(message: unknown) {
      if (child.connected) child.send(message as Record<string, unknown>)
    },
    on(event: 'message' | 'exit', listener: ((msg: unknown) => void) | ((code: number) => void)) {
      if (event === 'message') messageListeners.add(listener as (msg: unknown) => void)
      else exitListeners.add(listener as (code: number) => void)
    },
    once(_event: 'exit', listener: (code: number) => void) {
      const wrapped = (code: number) => {
        exitListeners.delete(wrapped)
        listener(code)
      }
      exitListeners.add(wrapped)
    },
    kill() {
      try { return child.kill() } catch { return false }
    },
  }
}

describe('fy1.platform-ytdlp-generic real-worker pure-core & priority integration', () => {
  beforeAll(async () => {
    const workerDir = makeTempDir('fy1-ytdlp-generic-worker-')
    await viteBuild({
      root: REPO_ROOT,
      configFile: false,
      logLevel: 'silent',
      build: {
        outDir: workerDir,
        emptyOutDir: true,
        ssr: path.join(REPO_ROOT, 'electron', 'plugins', 'pluginWorker.ts'),
        target: 'node22',
        rollupOptions: {
          output: { entryFileNames: 'plugin-worker.cjs', format: 'cjs' },
        },
      },
    })
    builtWorkerPath = path.join(workerDir, 'plugin-worker.cjs')
    childLauncherPath = path.join(workerDir, 'worker-launcher.cjs')
    fs.writeFileSync(childLauncherPath, `
      const { EventEmitter } = require('node:events')
      const parentPort = new EventEmitter()
      parentPort.postMessage = (msg) => { if (process.send) process.send(msg) }
      process.on('message', (data) => parentPort.emit('message', { data }))
      process.parentPort = parentPort
      require(process.argv[2])
    `, 'utf8')

    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs'), '--plugin=platform-ytdlp-generic'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    })
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs'), '--plugin=platform-twitch'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    })
    genericArchivePath = path.join(REPO_ROOT, 'dist', 'plugins', 'platform-ytdlp-generic.fy')
    twitchArchivePath = path.join(REPO_ROOT, 'dist', 'plugins', 'platform-twitch.fy')
    expect(fs.existsSync(genericArchivePath)).toBe(true)
    expect(fs.existsSync(twitchArchivePath)).toBe(true)
  }, 60_000)

  afterAll(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('acts as anonymous pure-core fallback for unknown and unowned sites while yielding to dedicated plugins and direct media', async () => {
    const userDataDir = makeTempDir('fy1-ytdlp-generic-data-')
    const ytdlpCalls: PluginYtDlpRunRequest[] = []
    const authBridge = new PluginAuthBridge({})
    const toolsBridge = new PluginToolsBridge({
      authBridge,
      offlineYtDlpHandler: async (input) => {
        ytdlpCalls.push(input)
        if (!classifyYtDlpGenericTarget(input.url)) {
          // Throw real StreamFailureError (no top-level `.code`) to verify PluginManager preserves `failure.code`!
          throw new StreamFailureError({ stage: 'resolve', code: 'host-not-allowed', message: '目标地址不允许通过通用匿名模式提取' })
        }
        if (input.url.includes('vimeo.com')) {
          return {
            id: 'vimeo-777',
            title: 'Separated Vimeo',
            uploader: 'VimeoHost',
            extractor_key: 'Vimeo',
            formats: [
              { format_id: 'v-1080', url: 'https://cdn.vimeo.example/video.mp4', protocol: 'https', ext: 'mp4', height: 1080, fps: 30, tbr: 4200, vcodec: 'vp9', acodec: 'none' },
              { format_id: 'a-aac', url: 'https://cdn.vimeo.example/audio.m4a', protocol: 'https', ext: 'm4a', tbr: 128, vcodec: 'none', acodec: 'mp4a.40.2' },
            ],
          }
        }
        return {
          id: input.url.includes('twitch.tv') ? 'shroud-live' : 'xqc-kick',
          title: 'Anonymous Fallback Live',
          uploader: input.url.includes('twitch.tv') ? 'shroud' : 'xQc',
          extractor_key: input.url.includes('twitch.tv') ? 'TwitchStream' : 'Kick',
          is_live: true,
          formats: [
            {
              format_id: '1080p60',
              url: input.url.includes('twitch.tv')
                ? 'https://fallback-edge.example/twitch-1080p.m3u8'
                : 'https://fallback-edge.example/kick-1080p.m3u8',
              protocol: 'm3u8_native',
              height: 1080,
              fps: 60,
              tbr: 6000,
              vcodec: 'avc1.64002a',
              acodec: 'mp4a.40.2',
              http_headers: {
                'User-Agent': 'GenericUA/1.0',
                Cookie: 'must_not_leak=1',
              },
            },
          ],
        }
      },
    })

    const twitchNetCalls: string[] = []
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      offlineNetHandler: async (req: PluginNetRequest): Promise<PluginNetResponse | null> => {
        if (req.url === 'https://gql.twitch.tv/gql') {
          twitchNetCalls.push(req.url)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              data: {
                streamPlaybackAccessToken: {
                  value: '{"channel":"shroud"}',
                  signature: 'sig-dedicated-twitch',
                },
              },
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://usher.ttvnw.net/api/channel/hls/shroud.m3u8')) {
          twitchNetCalls.push(req.url)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
            bodyText: [
              '#EXTM3U',
              '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)",AUTOSELECT=YES,DEFAULT=YES',
              '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked",FRAME-RATE=60.000',
              'https://dedicated-twitch-cdn.example/shroud/1080p60.m3u8',
            ].join('\n'),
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
      forkWorker: forkRealPluginWorker,
    })

    const resolverDeps = {
      fetchText: async () => { throw new Error('unexpected core fetch') },
      fetchJson: async () => { throw new Error('unexpected core json') },
      proxify: (u: string) => u,
    }

    try {
      await manager.start()

      // 1. Clean pure-core with NO plugins: Twitch URL returns plugin-required, 0 built-in calls.
      const beforeInstall = await resolveStream('https://www.twitch.tv/shroud', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(beforeInstall.ok).toBe(false)
      if (!beforeInstall.ok) expect(beforeInstall.failure.code).toBe('plugin-required')

      // 2. Install ONLY `platform-ytdlp-generic.fy`.
      await manager.installPackageFromFile(genericArchivePath)
      expect(platformHost.getFallbackPlatformId()).toBe('ytdlp-generic')

      // 2a. Explicit direct media URLs remain `'direct'` (never hijacked by fallback).
      expect(platformHost.detectPlatform('https://cdn.example.com/live/index.m3u8')).toBe('direct')
      expect(platformHost.detectPlatform('rtmp://live.example.com/app/stream')).toBe('direct')

      // 2b. Unknown website URL (`kick.com`) routes to `ytdlp-generic` via real worker.
      expect(platformHost.detectPlatform('https://kick.com/xqc')).toBe('ytdlp-generic')
      const kickRes = await resolveStream('https://kick.com/xqc', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(kickRes.ok).toBe(true)
      if (!kickRes.ok) return
      expect(kickRes.stream.platform).toBe('ytdlp-generic')
      expect(kickRes.stream.url).toBe('https://fallback-edge.example/kick-1080p.m3u8')
      expect(kickRes.stream.headers).toEqual({ 'User-Agent': 'GenericUA/1.0' })
      expect(ytdlpCalls.at(-1)).toMatchObject({
        url: 'https://kick.com/xqc',
        anonymous: true,
        allowGeneric: true,
        adaptive: false,
      })

      // 2c. Disabled/uninstalled mainstream URLs (Twitch, Bilibili, Douyin + share caption, YouTube, Huya, Douyu)
      //     MUST NEVER be silently hijacked to `ytdlp-generic` — they return explicit `plugin-required` with 0 yt-dlp calls!
      const ytdlpCountBeforeMainstream = ytdlpCalls.length
      expect(platformHost.detectPlatform('https://www.twitch.tv/shroud')).toBe('twitch')
      expect(platformHost.detectPlatform('twitch.tv/shroud')).toBe('twitch')
      expect(platformHost.detectPlatform('https://live.bilibili.com/777')).toBe('bilibili')
      expect(platformHost.detectPlatform('https://www.youtube.com/watch?v=abcdefghijk')).toBe('youtube')
      expect(platformHost.detectPlatform('https://www.huya.com/kpl')).toBe('huya')
      expect(platformHost.detectPlatform('https://www.douyu.com/6657')).toBe('douyu')
      expect(platformHost.detectPlatform('kick.com/xqc')).toBe('ytdlp-generic')

      const douyinShareText = '主播正在直播 https://v.douyin.com/abCD123/。'
      expect(platformHost.detectPlatform(douyinShareText)).toBe('douyin')
      expect(await platformHost.classifyMediaInput(douyinShareText)).toMatchObject({
        matched: true,
        platform: 'douyin',
        pluginRequired: true,
      })
      for (const mainstreamUrl of [
        'https://www.twitch.tv/shroud',
        'twitch.tv/shroud',
        'https://www.twitch.tv/videos/123456?t=42s',
        'https://live.bilibili.com/777',
        douyinShareText,
      ]) {
        const res = await resolveStream(mainstreamUrl, resolverDeps, undefined, {
          platformHost,
          builtinPlatformsEnabled: false,
        })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.failure.code).toBe('plugin-required')
      }
      expect(ytdlpCalls.length).toBe(ytdlpCountBeforeMainstream)

      // Bare-domain unknown website routes cleanly to `ytdlp-generic` with lossless normalized URL.
      const bareKick = await resolveStream('kick.com/xqc', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(bareKick.ok).toBe(true)
      if (!bareKick.ok) return
      expect(bareKick.stream.platform).toBe('ytdlp-generic')
      expect(ytdlpCalls.at(-1)?.url).toBe('https://kick.com/xqc')

      // R2-B1: Explicit direct media URLs stay `'direct'` in both HTTPS and bare-domain forms (0 yt-dlp calls).
      const ytdlpCountBeforeDirect = ytdlpCalls.length
      expect(platformHost.detectPlatform('cdn.example.org/live.m3u8')).toBe('direct')
      expect(platformHost.detectPlatform('https://cdn.example.org/live.m3u8')).toBe('direct')
      expect(platformHost.detectPlatform('cdn.example.org/clip.mp4')).toBe('direct')
      expect(platformHost.detectPlatform('https://live-hls.twitch.tv/stream.m3u8')).toBe('direct')
      expect(await platformHost.classifyMediaInput('cdn.example.org/live.m3u8')).toEqual({ matched: false })
      expect(await platformHost.classifyMediaInput('cdn.example.org/clip.mp4')).toEqual({ matched: false })
      expect(await platformHost.classifyMediaInput('https://live-hls.twitch.tv/stream.m3u8')).toEqual({ matched: false })
      const bareDirectRes = await resolveStream('cdn.example.org/live.m3u8', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(bareDirectRes.ok).toBe(true)
      if (!bareDirectRes.ok) return
      expect(bareDirectRes.stream.platform).toBe('direct')
      expect(bareDirectRes.stream.url).toBe('https://cdn.example.org/live.m3u8')
      expect(bareDirectRes.stream.kind).toBe('hls')
      expect(ytdlpCalls.length).toBe(ytdlpCountBeforeDirect)

      // 2d. Separated progressive Vimeo stream produces BufferManager-compatible dual-input (`audioUrl`, NO YouTube-only `adaptive`).
      const vimeoRes = await resolveStream('https://vimeo.com/777', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(vimeoRes.ok).toBe(true)
      if (!vimeoRes.ok) return
      expect(vimeoRes.stream.adaptive).toBeUndefined()
      expect(vimeoRes.stream.audioUrl).toBe('https://cdn.vimeo.example/audio.m4a')
      const vimeoFfmpeg = buildFfmpegArgs({
        url: vimeoRes.stream.url,
        audioUrl: vimeoRes.stream.audioUrl,
        videoCodec: vimeoRes.stream.videoCodec,
        inputContainer: vimeoRes.stream.inputContainer,
      }, '/tmp/buf', 1)
      expect(vimeoFfmpeg).toContain('https://cdn.vimeo.example/video.mp4')
      expect(vimeoFfmpeg).toContain('https://cdn.vimeo.example/audio.m4a')

      // 2e. Private/SSRF address throws real StreamFailureError -> PluginManager preserves `host-not-allowed` across IPC!
      const ssrfRes = await resolveStream('http://127.0.0.1:8080/internal', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(ssrfRes.ok).toBe(false)
      if (!ssrfRes.ok) {
        expect(ssrfRes.failure.code).toBe('restricted')
        expect(ssrfRes.failure.reason).toBe('host-not-allowed')
      }

      // 3. Install dedicated `platform-twitch.fy` alongside `platform-ytdlp-generic.fy`:
      // dedicated Twitch MUST immediately take precedence over generic fallback!
      await manager.installPackageFromFile(twitchArchivePath)
      expect(platformHost.detectPlatform('https://www.twitch.tv/shroud')).toBe('twitch')
      expect(platformHost.detectPlatform('https://kick.com/xqc')).toBe('ytdlp-generic')

      const ytdlpCountBeforeTwitch = ytdlpCalls.length
      const twitchDedicated = await resolveStream('https://www.twitch.tv/shroud', resolverDeps, undefined, {
        platformHost,
        builtinPlatformsEnabled: false,
      })
      expect(twitchDedicated.ok).toBe(true)
      if (!twitchDedicated.ok) return
      expect(twitchDedicated.stream.platform).toBe('twitch')
      expect(twitchDedicated.stream.url).toBe('https://dedicated-twitch-cdn.example/shroud/1080p60.m3u8')
      expect(ytdlpCalls.length).toBe(ytdlpCountBeforeTwitch)
      expect(twitchNetCalls.length).toBeGreaterThanOrEqual(2)

      // Cumulative pure-core check: 0 built-in calls across the entire lifecycle.
      const stats = platformHost.getInvocationStats()
      expect(stats.totalBuiltinCalls).toBe(0)
      expect(stats.byPlatform['ytdlp-generic']?.byCapability.stream?.pluginCalls).toBeGreaterThanOrEqual(3)
      expect(stats.byPlatform.twitch?.byCapability.stream?.pluginCalls).toBeGreaterThanOrEqual(1)
    } finally {
      await manager.dispose()
      networkBridge.dispose()
      socketBridge.dispose()
      toolsBridge.dispose()
      authBridge.dispose()
    }
  }, 30_000)
})
