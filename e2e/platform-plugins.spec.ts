import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import {
  connectDanmaku,
  dismissOnboardingIfVisible,
  openDouyuTab,
  openPlayer,
  openSettingsSection,
  openSourceDialog,
  revealOverlay,
  sourceDialog,
} from './helpers'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const bundledPluginsDir = path.join(projectRoot, 'dist', 'plugins')
const bilibiliArchivePath = path.join(bundledPluginsDir, 'platform-bilibili.fy')

const OFFICIAL_BUNDLED_PLUGINS = [
  { id: 'fy1.platform-bilibili', name: '哔哩哔哩平台插件', platformId: 'bilibili' },
  { id: 'fy1.platform-twitch', name: 'Twitch 平台插件', platformId: 'twitch' },
  { id: 'fy1.platform-huya', name: '虎牙平台插件', platformId: 'huya' },
  { id: 'fy1.platform-douyin', name: '抖音平台插件', platformId: 'douyin' },
  { id: 'fy1.platform-youtube', name: 'YouTube 平台插件', platformId: 'youtube' },
  { id: 'fy1.platform-douyu', name: '斗鱼平台插件', platformId: 'douyu' },
  { id: 'fy1.platform-ytdlp-generic', name: '通用网站取流 (yt-dlp)', platformId: 'ytdlp-generic' },
] as const

interface MainPlatformCatalogEntry {
  id: string
  ownerPluginId?: string
  source: 'plugin' | 'builtin' | 'none'
  state: 'ready' | 'dormant' | 'activating' | 'faulted' | 'unavailable'
}

interface MainPlatformStats {
  totalPluginCalls: number
  totalBuiltinCalls: number
  byPlatform: Record<
    string,
    {
      pluginCalls: number
      builtinCalls: number
      byCapability: Record<string, { pluginCalls: number; builtinCalls: number }>
    }
  >
}

function resolveHlsFixtureDir(): string {
  const candidates = [
    path.join(projectRoot, 'dist', 'client', 'test-sources', 'commentary-hls'),
    path.join(projectRoot, 'public', 'test-sources', 'commentary-hls'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.m3u8')) && existsSync(path.join(dir, 'seg-000.ts'))) {
      return dir
    }
  }
  return candidates[0]!
}

function loadLiveHlsFixtureAssets(hlsDir: string): { playlist: string; segments: Record<string, string> } {
  const rawPlaylist = readFileSync(path.join(hlsDir, 'index.m3u8'), 'utf8')
  const livePlaylist = rawPlaylist
    .split(/\r?\n/)
    .filter(line => !line.startsWith('#EXT-X-PLAYLIST-TYPE:') && line.trim() !== '#EXT-X-ENDLIST')
    .join('\n')
  const segments: Record<string, string> = {}
  for (const line of livePlaylist.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    segments[trimmed] = readFileSync(path.join(hlsDir, trimmed)).toString('base64')
  }
  return { playlist: livePlaylist, segments }
}

async function readPlatformStats(application: Awaited<ReturnType<typeof launchApplication>>['application']): Promise<MainPlatformStats> {
  return application.evaluate(() => {
    const main = globalThis as typeof globalThis & {
      __streamSyncerTest?: { getPlatformInvocationStats(): MainPlatformStats }
    }
    return main.__streamSyncerTest!.getPlatformInvocationStats()
  })
}

async function readActiveWorkerIds(application: Awaited<ReturnType<typeof launchApplication>>['application']): Promise<string[]> {
  return application.evaluate(() => {
    const main = globalThis as typeof globalThis & {
      __streamSyncerTest?: { getActivePluginWorkerIds(): string[] }
    }
    return main.__streamSyncerTest!.getActivePluginWorkerIds()
  })
}

async function readPlatformCatalog(application: Awaited<ReturnType<typeof launchApplication>>['application']): Promise<MainPlatformCatalogEntry[]> {
  return application.evaluate(() => {
    const main = globalThis as typeof globalThis & {
      __streamSyncerTest?: { getPlatformCatalog(): MainPlatformCatalogEntry[] }
    }
    return main.__streamSyncerTest!.getPlatformCatalog()
  })
}

async function installBundledOfflineTransportFixture(
  application: Awaited<ReturnType<typeof launchApplication>>['application'],
  hlsAssets: { playlist: string; segments: Record<string, string> },
): Promise<void> {
  await application.evaluate((_electron, mediaPayload) => {
    const main = globalThis as typeof globalThis & {
      __streamSyncerTest?: {
        setPlatformTransportFixture(fixture: {
          net?: (input: { url: string; method?: string; headers?: Record<string, string> }) => Promise<{
            status: number
            ok: boolean
            url: string
            headers: Record<string, string>
            bodyText: string
            dispatched: boolean
          } | null>
          ytdlp?: (input: { url: string; anonymous?: boolean; allowGeneric?: boolean; platform?: string }) => Promise<unknown | undefined>
          media?: (url: string) => Promise<Response | null>
        } | null): void
      }
      __bundledFixtureHits?: { bilibiliNet: string[]; ytdlpUrls: string[]; mediaPaths: string[] }
    }
    main.__bundledFixtureHits = { bilibiliNet: [], ytdlpUrls: [], mediaPaths: [] }
    const segmentBuffers = new Map<string, Uint8Array>()
    for (const [name, b64] of Object.entries(mediaPayload.segments)) {
      segmentBuffers.set(name, new Uint8Array(Buffer.from(b64, 'base64')))
    }
    main.__streamSyncerTest!.setPlatformTransportFixture({
      net: async input => {
        if (input.url.includes('/xlive/web-room/v2/index/getRoomPlayInfo')) {
          main.__bundledFixtureHits!.bilibiliNet.push(input.url)
          const roomId = new URL(input.url).searchParams.get('room_id')
          if (roomId === '7777') {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                code: 0,
                data: {
                  room_id: 7777,
                  short_id: 77,
                  uid: 50001,
                  live_status: 1,
                  playurl_info: {
                    playurl: {
                      g_qn_desc: [{ qn: 10000, desc: '原画' }],
                      stream: [
                        {
                          protocol_name: 'http_hls',
                          format: [
                            {
                              format_name: 'ts',
                              codec: [
                                {
                                  codec_name: 'avc',
                                  current_qn: 10000,
                                  accept_qn: [10000],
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
              }),
              dispatched: true,
            }
          }
        }
        if (input.url.includes('/live_user/v1/Master/info')) {
          main.__bundledFixtureHits!.bilibiliNet.push(input.url)
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ code: 0, data: { info: { uname: '预装B站测试主播' } } }),
            dispatched: true,
          }
        }
        return null
      },
      ytdlp: async input => {
        main.__bundledFixtureHits!.ytdlpUrls.push(input.url)
        if (input.url === 'https://kick.com/xqc' && input.anonymous === true && input.allowGeneric === true) {
          return {
            id: 'xqc',
            title: 'Kick 通用取流离线直播',
            uploader: 'xQc',
            extractor: 'kick:live',
            webpage_url: 'https://kick.com/xqc',
            is_live: true,
            formats: [
              {
                format_id: '1080p60',
                url: 'https://cdn.kick.example.com/live/xqc.m3u8',
                protocol: 'm3u8_native',
                ext: 'mp4',
                height: 1080,
                fps: 60,
                vcodec: 'avc1.64002a',
                acodec: 'mp4a.40.2',
              },
            ],
          }
        }
        return undefined
      },
      media: async rawUrl => {
        const parsed = new URL(rawUrl)
        if (parsed.hostname !== 'd1--cn-gotcha01.bilivideo.com' && parsed.hostname !== 'cdn.kick.example.com') {
          return null
        }
        main.__bundledFixtureHits!.mediaPaths.push(`${parsed.hostname}${parsed.pathname}`)
        if (parsed.pathname === '/live-bvc/7777.m3u8' || parsed.pathname === '/live/xqc.m3u8') {
          return new Response(mediaPayload.playlist, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          })
        }
        const segName = parsed.pathname.split('/').pop() ?? ''
        const bytes = segmentBuffers.get(segName)
        if (bytes) {
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: { 'content-type': 'video/mp2t', 'content-length': String(bytes.byteLength) },
          })
        }
        return new Response(null, { status: 404 })
      },
    })
  }, hlsAssets)
}

test.describe('pure-core platform plugins (fy1.platform-bilibili)', () => {
  test('pure-core prompts plugin-required -> installs platform-bilibili.fy via UI -> plays live room via plugin with cumulative builtinCalls === 0 -> uninstall degrades cleanly', async () => {
    test.setTimeout(150_000)

    // Never silently skip when the built archive or offline HLS fixture is missing.
    expect(existsSync(bilibiliArchivePath), `缺少插件包 ${bilibiliArchivePath}，需要先运行 npm run build:plugins -- --plugin=platform-bilibili`).toBe(true)
    const hlsDir = resolveHlsFixtureDir()
    expect(existsSync(path.join(hlsDir, 'index.m3u8')), `缺少离线 HLS 测试夹具 ${hlsDir}，需要先运行 npm run fixtures`).toBe(true)
    const hlsAssets = loadLiveHlsFixtureAssets(hlsDir)
    expect(Object.keys(hlsAssets.segments).length).toBeGreaterThanOrEqual(4)

    const running = await launchApplication('platform-plugins-bilibili-pure-core', {
      strictOffline: true,
      extraEnv: {
        STREAM_SYNC_DISABLE_BUNDLED_PLUGINS: '1',
      },
    })

    try {
      await openPlayer(running.page)

      // 1. Clean pure-core app: paste Bilibili live URL in Source Dialog -> plugin-required guidance, NO login prompt, cumulative builtinCalls === 0.
      const dialog = await openSourceDialog(running.page)
      await dismissOnboardingIfVisible(running.page)
      await dialog.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      const urlInput = dialog.getByRole('textbox', { name: '直播间链接' })
      await urlInput.fill('https://live.bilibili.com/7777')
      await urlInput.press('Enter')

      const issue = dialog.locator('.source-issue[role="alert"]')
      await expect(issue).toHaveCount(1, { timeout: 15_000 })
      await expect(issue).toBeVisible()
      const goPluginsBtn = issue.getByRole('button', { name: '前往「设置 > 插件」', exact: true })
      await expect(goPluginsBtn).toBeVisible()
      await expect(issue.getByRole('button', { name: /登录.*并重试/ })).toHaveCount(0)

      const statsPreInstall = await readPlatformStats(running.application)
      expect(statsPreInstall.totalBuiltinCalls).toBe(0)

      // 2. Click 「前往「设置 > 插件」」 -> install built `dist/plugins/platform-bilibili.fy` via UI -> verify platform badge & enabled state.
      await running.application.evaluate(({ dialog: electronDialog }, archivePath) => {
        electronDialog.showOpenDialog = async () => ({ canceled: false, filePaths: [archivePath] })
      }, bilibiliArchivePath)

      await goPluginsBtn.click()
      const settings = running.page.getByRole('dialog', { name: '设置', exact: true })
      await expect(settings).toBeVisible({ timeout: 15_000 })
      await expect(settings.getByRole('button', { name: '导入插件包 (.fy)', exact: true })).toBeVisible({ timeout: 10_000 })
      await settings.getByRole('button', { name: '导入插件包 (.fy)', exact: true }).click()

      const card = settings.locator('.plugin-card').filter({ hasText: '哔哩哔哩平台插件' })
      await expect(card).toBeVisible({ timeout: 15_000 })
      await expect(card).toContainText('平台：哔哩哔哩')
      await expect(card).toContainText('插件包')
      await expect(card).toContainText('GPL-3.0-or-later')
      await expect(card.getByRole('switch', { name: '启用插件 哔哩哔哩平台插件' })).toBeChecked()
      await expect(card).toHaveAttribute('data-host-state', 'running', { timeout: 15_000 })

      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(settings).toBeHidden({ timeout: 10_000 })

      // Verify zero built-in calls occurred during plugin installation (never reset cumulative counters!).
      const statsPostInstall = await readPlatformStats(running.application)
      expect(statsPostInstall.totalBuiltinCalls).toBe(0)

      // 3. Configure lowest-layer transport + offline HLS media fixtures (no counter reset!) -> load https://live.bilibili.com/7777 to REAL playback readiness.
      await running.application.evaluate((_electron, mediaPayload) => {
        const main = globalThis as typeof globalThis & {
          __streamSyncerTest?: {
            setPlatformTransportFixture(fixture: {
              net?: (input: { url: string; method?: string; headers?: Record<string, string> }) => Promise<{
                status: number
                ok: boolean
                url: string
                headers: Record<string, string>
                bodyText: string
                dispatched: boolean
              } | null>
              media?: (url: string) => Promise<Response | null>
            } | null): void
          }
          __biliFixtureHits?: string[]
          __biliMediaHits?: string[]
        }
        main.__biliFixtureHits = []
        main.__biliMediaHits = []
        const segmentBuffers = new Map<string, Uint8Array>()
        for (const [name, b64] of Object.entries(mediaPayload.segments)) {
          segmentBuffers.set(name, new Uint8Array(Buffer.from(b64, 'base64')))
        }
        main.__streamSyncerTest!.setPlatformTransportFixture({
          net: async input => {
            main.__biliFixtureHits!.push(input.url)
            if (input.url.includes('/xlive/web-room/v2/index/getRoomPlayInfo')) {
              const roomId = new URL(input.url).searchParams.get('room_id')
              if (roomId === '7777') {
                return {
                  status: 200,
                  ok: true,
                  url: input.url,
                  headers: { 'content-type': 'application/json' },
                  bodyText: JSON.stringify({
                    code: 0,
                    data: {
                      room_id: 7777,
                      short_id: 77,
                      uid: 50001,
                      live_status: 1,
                      playurl_info: {
                        playurl: {
                          g_qn_desc: [{ qn: 10000, desc: '原画' }],
                          stream: [
                            {
                              protocol_name: 'http_hls',
                              format: [
                                {
                                  format_name: 'ts',
                                  codec: [
                                    {
                                      codec_name: 'avc',
                                      current_qn: 10000,
                                      accept_qn: [10000],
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
                  }),
                  dispatched: true,
                }
              }
              return {
                status: 200,
                ok: true,
                url: input.url,
                headers: { 'content-type': 'application/json' },
                bodyText: JSON.stringify({
                  code: 0,
                  data: { room_id: 8888, live_status: 0 },
                }),
                dispatched: true,
              }
            }
            if (input.url.includes('/live_user/v1/Master/info')) {
              return {
                status: 200,
                ok: true,
                url: input.url,
                headers: { 'content-type': 'application/json' },
                bodyText: JSON.stringify({ code: 0, data: { info: { uname: 'E2E测试主播' } } }),
                dispatched: true,
              }
            }
            return null
          },
          media: async rawUrl => {
            const parsed = new URL(rawUrl)
            if (parsed.hostname !== 'd1--cn-gotcha01.bilivideo.com') return null
            main.__biliMediaHits!.push(parsed.pathname)
            if (parsed.pathname === '/live-bvc/7777.m3u8') {
              return new Response(mediaPayload.playlist, {
                status: 200,
                headers: { 'content-type': 'application/vnd.apple.mpegurl' },
              })
            }
            const segName = parsed.pathname.replace(/^\/live-bvc\//, '')
            const bytes = segmentBuffers.get(segName)
            if (bytes) {
              return new Response(new Uint8Array(bytes), {
                status: 200,
                headers: { 'content-type': 'video/mp2t', 'content-length': String(bytes.byteLength) },
              })
            }
            return new Response(null, { status: 404 })
          },
        })
      }, hlsAssets)

      const dialogAfterInstall = await openSourceDialog(running.page)
      const urlInputAfterInstall = dialogAfterInstall.getByRole('textbox', { name: '直播间链接' })

      // 3a. Verify structured `not-live` failure for room 8888 via real UI (plugin owns bilibili, never shows plugin-required).
      await dialogAfterInstall.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      await urlInputAfterInstall.fill('https://live.bilibili.com/8888')
      await urlInputAfterInstall.press('Enter')

      const postInstallIssue = dialogAfterInstall.locator('.source-issue[role="alert"]')
      await expect(postInstallIssue).toHaveCount(1, { timeout: 15_000 })
      await expect(postInstallIssue).toContainText('直播当前未开始或受限制')
      await expect(postInstallIssue.getByRole('button', { name: '前往「设置 > 插件」', exact: true })).toHaveCount(0)

      // 3b. Load live room 7777 into the SAME slot (画面) -> real MediaGateway + FFmpeg + HLS playback readiness!
      await dialogAfterInstall.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      await urlInputAfterInstall.fill('https://live.bilibili.com/7777')
      await urlInputAfterInstall.press('Enter')

      // Assert the real UI loads the room cleanly to `ready`, displays `'E2E测试主播'`, and shows ZERO error alerts!
      const officialChip = running.page.locator('.chip[data-role="official"]')
      await expect(officialChip).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
      await expect(officialChip).toContainText('E2E测试主播')
      await expect(dialogAfterInstall.locator('.source-issue[role="alert"]')).toHaveCount(0)

      // Must click 「开始观看」 (proving a stream actually loaded), NEVER 「跳过」!
      const startWatchBtn = dialogAfterInstall.getByRole('button', { name: '开始观看', exact: true })
      await expect(startWatchBtn).toBeVisible()
      await startWatchBtn.click()
      await expect(sourceDialog(running.page)).toBeHidden()

      // Verify the player actually renders video frames from the plugin-resolved stream!
      await expect
        .poll(
          () =>
            running.page.locator('video[data-role="official"]').evaluate(
              (video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0,
            ),
          { timeout: 20_000 },
        )
        .toBe(true)

      const mediaDelivered = await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & { __biliMediaHits?: string[] }
        const hits = main.__biliMediaHits ?? []
        return hits.includes('/live-bvc/7777.m3u8') && hits.some(p => p.endsWith('.ts'))
      })
      expect(mediaDelivered).toBe(true)

      const statsAfterLoad = await readPlatformStats(running.application)
      expect(statsAfterLoad.byPlatform.bilibili?.pluginCalls).toBeGreaterThanOrEqual(2)
      expect(statsAfterLoad.byPlatform.bilibili?.byCapability.stream?.pluginCalls).toBeGreaterThanOrEqual(2)
      expect(statsAfterLoad.byPlatform.bilibili?.builtinCalls).toBe(0)
      expect(statsAfterLoad.totalBuiltinCalls).toBe(0)

      // 4. Uninstall fy1.platform-bilibili via UI -> verify clean degradation back to plugin-required!
      await revealOverlay(running.page)
      await running.page.getByRole('button', { name: '设置', exact: true }).first().click()
      const uninstallSettings = running.page.getByRole('dialog', { name: '设置', exact: true })
      await expect(uninstallSettings).toBeVisible({ timeout: 10_000 })
      await uninstallSettings.getByRole('tablist', { name: '设置分区' }).getByRole('tab', { name: '插件', exact: true }).click()
      const uninstallCard = uninstallSettings.locator('.plugin-card').filter({ hasText: '哔哩哔哩平台插件' })
      await expect(uninstallCard).toBeVisible({ timeout: 10_000 })
      await uninstallCard.getByRole('button', { name: '移除', exact: true }).click()
      await uninstallCard.getByRole('button', { name: '确认移除', exact: true }).click()
      await expect(uninstallSettings.locator('.plugin-card')).toHaveCount(0, { timeout: 15_000 })
      await expect(uninstallSettings).not.toContainText('宿主状态')
      await expect.poll(() => readActiveWorkerIds(running.application), { timeout: 10_000 }).toEqual([])

      await uninstallSettings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(uninstallSettings).toBeHidden()

      // Load room 7777 again via the real source popover on the empty commentary slot -> must degrade to plugin-required!
      await revealOverlay(running.page)
      await running.page.locator('.chip[data-role="commentary"]').click()
      const commentaryPanel = running.page.getByRole('dialog', { name: '解说片源', exact: true })
      await expect(commentaryPanel).toBeVisible({ timeout: 10_000 })
      await commentaryPanel.getByRole('textbox', { name: '解说链接' }).fill('https://live.bilibili.com/7777')
      await commentaryPanel.getByRole('button', { name: '载入', exact: true }).click()

      const degradedIssue = commentaryPanel.locator('.source-issue[role="alert"]').first()
      await expect(degradedIssue).toBeVisible({ timeout: 15_000 })
      await expect(degradedIssue.getByRole('button', { name: '前往「设置 > 插件」', exact: true })).toBeVisible()
      await expect(degradedIssue.getByRole('button', { name: /登录.*并重试/ })).toHaveCount(0)

      // Cumulative builtinCalls MUST remain strictly 0 across the ENTIRE test lifecycle!
      const finalStats = await readPlatformStats(running.application)
      expect(finalStats.totalBuiltinCalls).toBe(0)
      expect(finalStats.byPlatform.bilibili?.builtinCalls ?? 0).toBe(0)
    } finally {
      await running.close()
    }
  })

  test('7 bundled official plugins out-of-box: cold lazy boot (0 workers) -> selective wake -> disable/plugin-required & search omission -> uninstall/restart dismissed & restore -> ytdlp-generic fallback', async () => {
    test.setTimeout(180_000)

    expect(
      existsSync(path.join(bundledPluginsDir, 'manifest.json')),
      `缺少预装插件清单 ${path.join(bundledPluginsDir, 'manifest.json')}，需要先运行 npm run build 或 npm run build:plugins`,
    ).toBe(true)
    for (const plugin of OFFICIAL_BUNDLED_PLUGINS) {
      const dirName = plugin.id.replace(/^fy1\./, '')
      expect(
        existsSync(path.join(bundledPluginsDir, `${dirName}.fy`)),
        `缺少预装插件包 ${path.join(bundledPluginsDir, `${dirName}.fy`)}，需要先运行 npm run build 或 npm run build:plugins`,
      ).toBe(true)
    }
    const hlsDir = resolveHlsFixtureDir()
    expect(existsSync(path.join(hlsDir, 'index.m3u8')), `缺少离线 HLS 测试夹具 ${hlsDir}，需要先运行 npm run fixtures`).toBe(true)
    const hlsAssets = loadLiveHlsFixtureAssets(hlsDir)

    const running = await launchApplication('platform-plugins-7-bundled-oob', {
      strictOffline: true,
    })

    try {
      await openPlayer(running.page)

      // 1. Cold boot with ZERO manual installation:
      //    all 7 official bundled plugins appear with 「官方预装」 badge; DouyuEx is absent;
      //    0 active platform worker processes exist; all 7 platforms are dormant; host state is idle/standby.
      expect(await readActiveWorkerIds(running.application)).toEqual([])
      const coldCatalog = await readPlatformCatalog(running.application)
      for (const plugin of OFFICIAL_BUNDLED_PLUGINS) {
        const entry = coldCatalog.find(item => item.id === plugin.platformId)
        expect(entry, `冷启动目录应包含 ${plugin.platformId}`).toMatchObject({
          id: plugin.platformId,
          ownerPluginId: plugin.id,
          source: 'plugin',
          state: 'dormant',
        })
      }

      const coldSettings = await openSettingsSection(running.page, '插件')
      await expect(coldSettings.locator('.plugin-card')).toHaveCount(7, { timeout: 15_000 })
      for (const plugin of OFFICIAL_BUNDLED_PLUGINS) {
        const card = coldSettings.locator('.plugin-card').filter({ hasText: plugin.name })
        await expect(card).toHaveCount(1)
        await expect(card).toContainText('官方预装')
        await expect(card).toHaveAttribute('data-host-state', 'idle')
        await expect(card).not.toContainText('待命（按需启动）')
      }
      await expect(coldSettings.locator('.plugin-card').filter({ hasText: 'DouyuEx' })).toHaveCount(0)
      await expect(coldSettings).not.toContainText('宿主状态')
      await coldSettings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(coldSettings).toBeHidden()
      expect(await readActiveWorkerIds(running.application)).toEqual([])

      // 2. Paste https://live.bilibili.com/7777 -> wakes ONLY fy1.platform-bilibili (worker count === 1),
      //    resolves & plays real offline HLS stream to readiness, cumulative totalBuiltinCalls === 0!
      await installBundledOfflineTransportFixture(running.application, hlsAssets)

      const dialog = await openSourceDialog(running.page)
      await dismissOnboardingIfVisible(running.page)
      await dialog.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      await dialog.getByRole('textbox', { name: '直播间链接' }).fill('https://live.bilibili.com/7777')
      await dialog.getByRole('textbox', { name: '直播间链接' }).press('Enter')

      const officialChip = running.page.locator('.chip[data-role="official"]')
      await expect(officialChip).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
      await expect(officialChip).toContainText('预装B站测试主播')
      await expect(dialog.locator('.source-issue[role="alert"]')).toHaveCount(0)

      await dialog.getByRole('button', { name: '开始观看', exact: true }).click()
      await expect(sourceDialog(running.page)).toBeHidden()

      await expect
        .poll(
          () =>
            running.page.locator('video[data-role="official"]').evaluate(
              (video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0,
            ),
          { timeout: 20_000 },
        )
        .toBe(true)

      expect(await readActiveWorkerIds(running.application)).toEqual(['fy1.platform-bilibili'])
      const catalogAfterBili = await readPlatformCatalog(running.application)
      expect(catalogAfterBili.find(p => p.id === 'bilibili')?.state).toBe('ready')
      for (const plugin of OFFICIAL_BUNDLED_PLUGINS.filter(item => item.id !== 'fy1.platform-bilibili')) {
        expect(catalogAfterBili.find(p => p.id === plugin.platformId)?.state).toBe('dormant')
      }
      const statsAfterBili = await readPlatformStats(running.application)
      expect(statsAfterBili.totalBuiltinCalls).toBe(0)
      expect(statsAfterBili.byPlatform.bilibili?.pluginCalls).toBeGreaterThanOrEqual(1)

      // 3. Disable fy1.platform-bilibili in Settings UI:
      //    - pasting https://live.bilibili.com/7777 shows explicit plugin-required (NEVER hijacked by ytdlp-generic)
      //    - opening Live Search dynamically omits the 哔哩哔哩 tab!
      const disableSettings = await openSettingsSection(running.page, '插件')
      const biliToggle = disableSettings.getByRole('switch', { name: '启用插件 哔哩哔哩平台插件' })
      await expect(biliToggle).toBeChecked()
      await biliToggle.locator('..').click()
      await expect(biliToggle).not.toBeChecked({ timeout: 10_000 })
      await disableSettings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(disableSettings).toBeHidden()

      await revealOverlay(running.page)
      await running.page.locator('.chip[data-role="commentary"]').click()
      const commentaryPanel = running.page.getByRole('dialog', { name: '解说片源', exact: true })
      await expect(commentaryPanel).toBeVisible({ timeout: 10_000 })
      await commentaryPanel.getByRole('textbox', { name: '解说链接' }).fill('https://live.bilibili.com/7777')
      await commentaryPanel.getByRole('button', { name: '载入', exact: true }).click()

      const disabledIssue = commentaryPanel.locator('.source-issue[role="alert"]').first()
      await expect(disabledIssue).toBeVisible({ timeout: 15_000 })
      await expect(disabledIssue.getByRole('button', { name: '前往「设置 > 插件」', exact: true })).toBeVisible()
      // Prove ytdlp-generic was NEVER woken or invoked to hijack Bilibili!
      expect(await readActiveWorkerIds(running.application)).toEqual([])
      const ytdlpHitsBeforeKick = await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & { __bundledFixtureHits?: { ytdlpUrls: string[] } }
        return main.__bundledFixtureHits?.ytdlpUrls ?? []
      })
      expect(ytdlpHitsBeforeKick).toEqual([])
      await running.page.keyboard.press('Escape')
      await expect(commentaryPanel).toBeHidden()

      // Open Live Search -> 哔哩哔哩 tab dynamically omitted while other 4 search platforms stay visible!
      await revealOverlay(running.page)
      await running.page.getByRole('button', { name: '搜索直播间', exact: true }).click()
      const searchSheet = running.page.getByRole('dialog', { name: '搜索直播间' })
      await expect(searchSheet).toBeVisible({ timeout: 10_000 })
      await expect(searchSheet.getByRole('tab', { name: '哔哩哔哩', exact: true })).toHaveCount(0)
      for (const label of ['全部', '斗鱼', '虎牙', 'Twitch', 'YouTube']) {
        await expect(searchSheet.getByRole('tab', { name: label, exact: true })).toBeVisible()
      }
      await searchSheet.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(searchSheet).toBeHidden()

      // 4. Uninstall fy1.platform-bilibili -> restart app -> confirm dismissedBundled does NOT resurrect ->
      //    restore bundled plugin in Settings UI -> confirm restored cleanly and resolves room 7777 again!
      const uninstallSettings = await openSettingsSection(running.page, '插件')
      const biliCard = uninstallSettings.locator('.plugin-card').filter({ hasText: '哔哩哔哩平台插件' })
      await biliCard.getByRole('button', { name: '移除', exact: true }).click()
      await biliCard.getByRole('button', { name: '确认移除', exact: true }).click()
      await expect(biliCard).toHaveCount(0, { timeout: 15_000 })
      await expect(uninstallSettings.locator('.plugin-card')).toHaveCount(6)
      await uninstallSettings.getByRole('button', { name: '关闭', exact: true }).click()

      // Verify zero built-in calls throughout disable + Live Search + uninstall before restart.
      expect((await readPlatformStats(running.application)).totalBuiltinCalls).toBe(0)

      await running.restart()
      await openPlayer(running.page)
      expect(await readActiveWorkerIds(running.application)).toEqual([])

      const afterRestartSettings = await openSettingsSection(running.page, '插件')
      await expect(afterRestartSettings.locator('.plugin-card')).toHaveCount(6, { timeout: 15_000 })
      await expect(afterRestartSettings.locator('.plugin-card').filter({ hasText: '哔哩哔哩平台插件' })).toHaveCount(0)
      const restoreSection = afterRestartSettings.getByRole('region', { name: '可恢复的预装插件' })
      await expect(restoreSection).toBeVisible()
      const restoreRow = restoreSection.locator('.plugin-bundled-restore-row').filter({ hasText: '哔哩哔哩平台插件' })
      await expect(restoreRow).toHaveCount(1)
      await restoreRow.getByRole('button', { name: '恢复', exact: true }).click()

      const restoredCard = afterRestartSettings.locator('.plugin-card').filter({ hasText: '哔哩哔哩平台插件' })
      await expect(restoredCard).toHaveCount(1, { timeout: 15_000 })
      await expect(restoredCard).toContainText('官方预装')
      await expect(afterRestartSettings.locator('.plugin-card')).toHaveCount(7)
      await afterRestartSettings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(afterRestartSettings).toBeHidden()

      // Re-install offline transport fixture after restart and verify restored Bilibili resolves & plays again!
      await installBundledOfflineTransportFixture(running.application, hlsAssets)
      const restoredDialog = await openSourceDialog(running.page)
      await restoredDialog.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      await restoredDialog.getByRole('textbox', { name: '直播间链接' }).fill('https://live.bilibili.com/7777')
      await restoredDialog.getByRole('textbox', { name: '直播间链接' }).press('Enter')

      await expect(running.page.locator('.chip[data-role="official"]')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
      await expect(running.page.locator('.chip[data-role="official"]')).toContainText('预装B站测试主播')

      // 5. Paste unknown website https://kick.com/xqc into commentary slot ->
      //    lazily wakes fy1.platform-ytdlp-generic and resolves cleanly via real PluginToolsBridge offline fixture!
      await restoredDialog.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^解说/ }).click()
      await restoredDialog.getByRole('textbox', { name: '直播间链接' }).fill('https://kick.com/xqc')
      await restoredDialog.getByRole('textbox', { name: '直播间链接' }).press('Enter')

      const commentaryChip = running.page.locator('.chip[data-role="commentary"]')
      await expect(commentaryChip).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
      if (await restoredDialog.isVisible().catch(() => false)) {
        await expect(restoredDialog.locator('.source-issue[role="alert"]')).toHaveCount(0)
        const startWatch = restoredDialog.getByRole('button', { name: '开始观看', exact: true })
        if (await startWatch.isVisible().catch(() => false)) {
          await startWatch.click()
        } else {
          await restoredDialog.getByRole('button', { name: '关闭', exact: true }).click()
        }
      }
      await expect(sourceDialog(running.page)).toBeHidden()

      await expect
        .poll(
          () =>
            running.page.locator('video[data-role="commentary"]').evaluate(
              (video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0,
            ),
          { timeout: 20_000 },
        )
        .toBe(true)

      const finalWorkers = await readActiveWorkerIds(running.application)
      expect(finalWorkers).toEqual(['fy1.platform-bilibili', 'fy1.platform-ytdlp-generic'])

      const ytdlpHitsAfterKick = await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & { __bundledFixtureHits?: { ytdlpUrls: string[] } }
        return main.__bundledFixtureHits?.ytdlpUrls ?? []
      })
      expect(ytdlpHitsAfterKick).toEqual(['https://kick.com/xqc'])

      const finalStats = await readPlatformStats(running.application)
      expect(finalStats.totalBuiltinCalls).toBe(0)
      expect(finalStats.byPlatform['ytdlp-generic']?.pluginCalls).toBeGreaterThanOrEqual(1)

      // 6. Verify official bundled fy1.platform-douyu powers the Native Gift Panel out-of-the-box
      //    WITHOUT installing DouyuEx: stays dormant until Douyu room/gift demand, then lazily wakes
      //    and loads backpack + balances + store with ZERO DouyuEx extension slot and totalBuiltinCalls === 0!
      expect(await readActiveWorkerIds(running.application)).not.toContain('fy1.platform-douyu')
      await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & {
          __streamSyncerTest?: {
            setDouyuToolsFixture(): void
            setDouyuRoomFixture(mapping: Record<string, string>): void
            setDouyuRenewalFixture(stock: number, outcome: 'receipt-received' | 'unknown'): void
          }
        }
        main.__streamSyncerTest!.setDouyuToolsFixture()
        main.__streamSyncerTest!.setDouyuRoomFixture({ '288016': '288016' })
        main.__streamSyncerTest!.setDouyuRenewalFixture(5, 'receipt-received')
      })

      const douyuAccountsDialog = await openDouyuTab(running.page, '账号')
      const douyuCard = douyuAccountsDialog.getByRole('group', { name: '斗鱼账号 默认账号', exact: true })
      await douyuCard.getByRole('button', { name: '登录', exact: true }).click()
      await expect(douyuCard).toContainText('已登录', { timeout: 10_000 })
      await douyuAccountsDialog.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(douyuAccountsDialog).toBeHidden()

      await connectDanmaku(running.page, '288016')
      await revealOverlay(running.page)
      await expect(running.page.locator('.dock').getByRole('button', { name: 'DouyuEx', exact: true })).toHaveCount(0)
      const oobGiftBtn = running.page.locator('.dock').getByRole('button', { name: '礼物', exact: true })
      await expect(oobGiftBtn).toBeVisible({ timeout: 10_000 })
      await oobGiftBtn.click()

      const oobGiftPanel = running.page.getByRole('complementary', { name: '斗鱼礼物' })
      await expect(oobGiftPanel).toBeVisible()
      await expect(oobGiftPanel.getByText('18.5 鱼翅')).toBeVisible({ timeout: 15_000 })
      await expect(oobGiftPanel.getByText('3,420 鱼丸')).toBeVisible()
      await expect(oobGiftPanel.getByRole('option', { name: /离线测试荧光棒/ })).toBeVisible()
      await expect(oobGiftPanel.getByRole('option', { name: /离线办卡道具/ })).toBeVisible()
      await expect(oobGiftPanel.getByRole('button', { name: '插件扩展', exact: true })).toHaveCount(0)
      await expect(oobGiftPanel.getByText('有 5 个免费道具今天到期')).toHaveCount(0)

      await oobGiftPanel.getByRole('tab', { name: '礼物商店', exact: true }).click()
      await expect(oobGiftPanel.getByRole('option', { name: /办卡/ })).toBeVisible({ timeout: 10_000 })
      await oobGiftPanel.getByRole('button', { name: '关闭礼物面板', exact: true }).click()
      await expect(oobGiftPanel).toBeHidden()

      expect(await readActiveWorkerIds(running.application)).toContain('fy1.platform-douyu')
      expect((await readPlatformStats(running.application)).totalBuiltinCalls).toBe(0)
    } finally {
      await running.close()
    }
  })
})
