import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { dismissOnboardingIfVisible, openPlayer, openSourceDialog, sourceDialog } from './helpers'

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

test.describe('pure-core platform plugins (fy1.platform-bilibili)', () => {
  test.skip(!existsSync(bilibiliArchivePath), '需要先运行 npm run build:plugins -- --plugin=platform-bilibili')

  test('pure-core prompts plugin-required -> installs platform-bilibili.fy via UI -> resolves stream via plugin with builtinCalls === 0 -> uninstall degrades cleanly', async () => {
    test.setTimeout(150_000)
    const running = await launchApplication('platform-plugins-bilibili-pure-core', {
      extraEnv: {
        STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS: '1',
      },
    })

    try {
      await openPlayer(running.page)

      // 1. Clean pure-core app: paste Bilibili live URL in Source Dialog -> plugin-required guidance, NO login prompt, builtinCalls === 0.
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

      const statsBefore = await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & {
          __streamSyncerTest?: { getPlatformInvocationStats(): MainPlatformStats }
        }
        return main.__streamSyncerTest!.getPlatformInvocationStats()
      })
      expect(statsBefore.totalBuiltinCalls).toBe(0)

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

      // 3. Configure lowest-layer transport fixtures -> load https://live.bilibili.com/7777 -> resolves via fy1.platform-bilibili with builtinCalls === 0!
      await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & {
          __streamSyncerTest?: {
            resetPlatformInvocationStats(): void
            setPlatformTransportFixture(fixture: {
              net?: (input: { url: string; method?: string; headers?: Record<string, string> }) => Promise<{
                status: number
                ok: boolean
                url: string
                headers: Record<string, string>
                bodyText: string
                dispatched: boolean
              } | null>
            } | null): void
          }
          __biliFixtureHits?: string[]
        }
        main.__biliFixtureHits = []
        main.__streamSyncerTest!.resetPlatformInvocationStats()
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
                                  format_name: 'fmp4',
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
        })
      })

      const dialogAfterInstall = await openSourceDialog(running.page)
      const urlInputAfterInstall = dialogAfterInstall.getByRole('textbox', { name: '直播间链接' })

      // 3a. Verify structured `not-live` failure for room 8888 via real UI (proves plugin owns bilibili, never shows plugin-required).
      await dialogAfterInstall.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      await urlInputAfterInstall.fill('https://live.bilibili.com/8888')
      await urlInputAfterInstall.press('Enter')

      const postInstallIssue = dialogAfterInstall.locator('.source-issue[role="alert"]')
      await expect(postInstallIssue).toHaveCount(1, { timeout: 15_000 })
      await expect(postInstallIssue).toContainText('直播当前未开始或受限制')
      await expect(postInstallIssue.getByRole('button', { name: '前往「设置 > 插件」', exact: true })).toHaveCount(0)

      // 3b. Verify live room 7777 resolves FULL stream + anchor name via fy1.platform-bilibili worker on commentary slot!
      await dialogAfterInstall.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^解说/ }).click()
      await urlInputAfterInstall.fill('https://live.bilibili.com/7777')
      await urlInputAfterInstall.press('Enter')

      await expect
        .poll(
          async () =>
            running.application.evaluate(() => {
              const main = globalThis as typeof globalThis & { __biliFixtureHits?: string[] }
              const hits = main.__biliFixtureHits ?? []
              return {
                playInfo: hits.some(u => u.includes('/xlive/web-room/v2/index/getRoomPlayInfo') && u.includes('room_id=7777')),
                anchor: hits.some(u => u.includes('/live_user/v1/Master/info') && u.includes('uid=50001')),
              }
            }),
          { timeout: 15_000 },
        )
        .toEqual({ playInfo: true, anchor: true })

      const statsAfter = await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & {
          __streamSyncerTest?: { getPlatformInvocationStats(): MainPlatformStats }
        }
        return main.__streamSyncerTest!.getPlatformInvocationStats()
      })
      expect(statsAfter.byPlatform.bilibili?.pluginCalls).toBeGreaterThanOrEqual(2)
      expect(statsAfter.byPlatform.bilibili?.byCapability.stream?.pluginCalls).toBeGreaterThanOrEqual(2)
      expect(statsAfter.byPlatform.bilibili?.builtinCalls).toBe(0)
      expect(statsAfter.totalBuiltinCalls).toBe(0)

      // 4. Uninstall fy1.platform-bilibili via UI -> verify clean degradation back to plugin-required!
      await dialogAfterInstall.getByRole('button', { name: /^(跳过|开始观看)$/ }).click()
      await expect(sourceDialog(running.page)).toBeHidden()

      await running.page.locator('main.theater').hover({ position: { x: 20, y: 80 } })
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

      const dialogAfterUninstall = await openSourceDialog(running.page)
      await dialogAfterUninstall.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: /^画面/ }).click()
      const urlInputFinal = dialogAfterUninstall.getByRole('textbox', { name: '直播间链接' })
      await urlInputFinal.fill('https://live.bilibili.com/7777')
      await urlInputFinal.press('Enter')

      const degradedIssue = dialogAfterUninstall.locator('.source-issue[role="alert"]').first()
      await expect(degradedIssue).toBeVisible({ timeout: 15_000 })
      await expect(degradedIssue.getByRole('button', { name: '前往「设置 > 插件」', exact: true })).toBeVisible()
      await expect(degradedIssue.getByRole('button', { name: /登录.*并重试/ })).toHaveCount(0)

      const finalStats = await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & {
          __streamSyncerTest?: { getPlatformInvocationStats(): MainPlatformStats }
        }
        return main.__streamSyncerTest!.getPlatformInvocationStats()
      })
      expect(finalStats.totalBuiltinCalls).toBe(0)
    } finally {
      await running.close()
    }
  })
})
