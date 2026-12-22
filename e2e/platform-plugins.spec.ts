import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { dismissOnboardingIfVisible, openPlayer, openSourceDialog, revealOverlay, sourceDialog } from './helpers'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const bilibiliArchivePath = path.join(projectRoot, 'dist', 'plugins', 'platform-bilibili.fy')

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
        STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS: '1',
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
      await expect(settings).toContainText('宿主状态：运行中', { timeout: 15_000 })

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
      await expect(uninstallSettings).toContainText('宿主状态：空闲', { timeout: 10_000 })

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
})
