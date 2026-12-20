import { existsSync } from 'node:fs'
import path from 'node:path'
import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import {
  builtPilotPluginPaths,
  connectDanmaku,
  fixturesReady,
  installPilotPluginInUi,
  loadBothFixtures,
  openDouyuDesk,
  openDouyuTab,
  openPlayer,
  openSettingsSection,
  pilotPluginBuilt,
  revealOverlay,
  setPlaying,
} from './helpers'

test.describe('open plugin host & DouyuEx pilot plugin', () => {
  test.skip(!pilotPluginBuilt(), '需要先运行 npm run build:plugins')

  test('clean core omits detached DouyuEx modules; importing .fy1plugin restores UI/backend, persists across restart, hot-reloads, disables and uninstalls cleanly', async ({}, testInfo) => {
    test.setTimeout(120_000)
    const running = await launchApplication('open-plugin-pilot-pkg')
    try {
      await running.application.evaluate(() => {
        const main = globalThis as typeof globalThis & { __streamSyncerTest?: {
          setDouyuToolsFixture(): void
          setDouyuRoomFixture(mapping: Record<string, string>): void
          setDouyuRenewalFixture(stock: number, outcome: 'receipt-received' | 'unknown'): void
        } }
        main.__streamSyncerTest!.setDouyuToolsFixture()
        main.__streamSyncerTest!.setDouyuRoomFixture({ '288016': '288016', '6979222': '6979222' })
        main.__streamSyncerTest!.setDouyuRenewalFixture(5, 'receipt-received')
      })

      await openPlayer(running.page)

      // 1. Clean core has ZERO detached DouyuEx tabs and NO player dock gift trigger.
      const cleanDesk = await openDouyuDesk(running.page)
      const douyuTabs = cleanDesk.getByRole('tablist', { name: '斗鱼' })
      await expect(douyuTabs.getByRole('tab', { name: '账号', exact: true })).toBeVisible()
      await expect(douyuTabs.getByRole('tab', { name: '关注', exact: true })).toBeVisible()
      await expect(douyuTabs.getByRole('tab', { name: '房间任务', exact: true })).toBeVisible()
      await expect(douyuTabs.getByRole('tab', { name: '批量任务', exact: true })).toHaveCount(0)
      await expect(douyuTabs.getByRole('tab', { name: '背包', exact: true })).toHaveCount(0)
      await expect(douyuTabs.getByRole('tab', { name: '粉丝牌', exact: true })).toHaveCount(0)

      // Lazy worker check: host stays idle before any backend plugin is installed.
      const cleanPlugins = await openSettingsSection(running.page, '插件')
      await expect(cleanPlugins).toContainText('开放插件模式')
      await expect(cleanPlugins).toContainText('宿主状态：空闲')
      await cleanPlugins.getByRole('button', { name: '关闭', exact: true }).click()

      if (fixturesReady()) {
        await loadBothFixtures(running.page)
        await setPlaying(running.page, false)
        await connectDanmaku(running.page, '288016')
        await revealOverlay(running.page)
        await expect(running.page.locator('.dock').getByRole('button', { name: '礼物', exact: true })).toHaveCount(0)
      }

      // 2. Import `.fy1plugin` archive through real Settings -> Plugins UI.
      const pluginsPane = await installPilotPluginInUi(running.page, running.application, 'package')
      await expect(pluginsPane.locator('.plugin-card')).toContainText('插件包')
      await expect(pluginsPane.locator('.plugin-card')).toContainText('#1')
      await running.page.screenshot({ path: testInfo.outputPath('plugins-installed.png') })

      // 3. All 3 DouyuEx sub-tabs appear and communicate with the real UtilityProcess plugin backend.
      const accountsDesk = await openDouyuTab(running.page, '账号')
      const accountCard = accountsDesk.getByRole('group', { name: '斗鱼账号 默认账号', exact: true })
      await accountCard.getByRole('button', { name: '登录', exact: true }).click()
      await expect(accountCard).toContainText('已登录')

      await expect(douyuTabs.getByRole('tab', { name: '批量任务', exact: true })).toBeVisible()
      await expect(douyuTabs.getByRole('tab', { name: '背包', exact: true })).toBeVisible()
      await expect(douyuTabs.getByRole('tab', { name: '粉丝牌', exact: true })).toBeVisible()

      // Create an automation task through the real plugin UI and verify UtilityProcess persistence across restart.
      await openDouyuTab(running.page, '批量任务')
      await accountsDesk.getByRole('button', { name: '新建批量任务', exact: true }).click()
      const form = accountsDesk.getByRole('form', { name: '新建批量任务' })
      await form.getByLabel('批量任务类型').selectOption('points-sign')
      await form.getByRole('button', { name: '仅添加', exact: true }).click()
      await expect(accountsDesk.getByRole('group', { name: /积分签到/ })).toBeVisible()

      // Verify fan-badge tab reads real targets from offline fixture via UtilityProcess -> Main DouyuPluginBridge.
      await openDouyuTab(running.page, '粉丝牌')
      await accountsDesk.getByRole('button', { name: '读取 默认账号 的粉丝牌', exact: true }).click()
      await expect(accountsDesk.locator('.badges').getByRole('checkbox')).toHaveCount(2, { timeout: 10_000 })

      // Verify player dock gift trigger & floating panel mount when fixtures are present.
      if (fixturesReady()) {
        await accountsDesk.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(running.page.locator('.sheet-exit-backdrop')).toHaveCount(0)
        await revealOverlay(running.page)
        const giftBtn = running.page.locator('.dock').getByRole('button', { name: '礼物', exact: true })
        await expect(giftBtn).toBeVisible()
        await giftBtn.click()
        const giftPanel = running.page.getByRole('complementary', { name: '斗鱼礼物' })
        await expect(giftPanel).toBeVisible()
        await expect(giftPanel).toContainText('离线测试荧光棒', { timeout: 10_000 })
        await running.page.screenshot({ path: testInfo.outputPath('player-gift-panel.png') })
        await giftPanel.getByRole('button', { name: '关闭礼物面板', exact: true }).click()
        await expect(giftPanel).toBeHidden()
      }

      // 4. Hot reload bumps generation (#1 -> #2) and keeps plugin operational without restarting app.
      const reloadPane = await openSettingsSection(running.page, '插件')
      await reloadPane.locator('.plugin-card').getByRole('button', { name: '热重载', exact: true }).click()
      await expect(reloadPane.locator('.plugin-card')).toContainText('#2', { timeout: 15_000 })
      await expect(reloadPane).toContainText('宿主状态：运行中')

      // 5. Real Electron restart preserves installed plugin AND saved plugin automation data.
      await running.restart()
      await openPlayer(running.page)
      const afterRestartDesk = await openDouyuTab(running.page, '批量任务')
      await expect(afterRestartDesk.getByRole('group', { name: /积分签到/ })).toBeVisible({ timeout: 15_000 })

      // 6. Launch with `--safe-mode` pauses plugins and shows recovery banner without deleting registration.
      await running.restart(['--safe-mode'])
      await openPlayer(running.page)
      const safePlugins = await openSettingsSection(running.page, '插件')
      await expect(safePlugins.getByRole('alert')).toContainText('当前处于插件安全模式')
      await expect(safePlugins.getByRole('button', { name: '退出安全模式并重启', exact: true })).toBeVisible()
      await expect(safePlugins).toContainText('宿主状态：空闲')
      await running.page.screenshot({ path: testInfo.outputPath('plugins-safe-mode.png') })
      const safeDesk = await openDouyuDesk(running.page)
      await expect(safeDesk.getByRole('tablist', { name: '斗鱼' }).getByRole('tab', { name: '背包', exact: true })).toHaveCount(0)

      // 7. Return to normal boot, disable plugin (UI vanishes), then uninstall (host returns to idle).
      await running.restart([])
      await openPlayer(running.page)
      const managePane = await openSettingsSection(running.page, '插件')
      await expect(managePane.locator('.plugin-card')).toContainText('DouyuEx 增强试点', { timeout: 15_000 })
      const toggle = managePane.getByRole('switch', { name: '启用插件 DouyuEx 增强试点' })
      await expect(toggle).toBeChecked()
      await toggle.locator('..').click()
      await expect(toggle).not.toBeChecked({ timeout: 10_000 })
      await expect(managePane).toContainText('宿主状态：空闲')

      const disabledDesk = await openDouyuDesk(running.page)
      await expect(disabledDesk.getByRole('tablist', { name: '斗鱼' }).getByRole('tab', { name: '背包', exact: true })).toHaveCount(0)

      const removePane = await openSettingsSection(running.page, '插件')
      await removePane.locator('.plugin-card').getByRole('button', { name: '移除', exact: true }).click()
      await removePane.locator('.plugin-card').getByRole('button', { name: '确认移除', exact: true }).click()
      await expect(removePane.locator('.plugin-card')).toHaveCount(0)
      await expect(removePane).toContainText('尚未安装任何插件')
    } finally {
      await running.close()
    }
  })

  test('loading a local dev directory works end-to-end and uninstalling never deletes developer files', async () => {
    test.setTimeout(60_000)
    const { dir } = builtPilotPluginPaths()
    const running = await launchApplication('open-plugin-pilot-dev')
    try {
      await openPlayer(running.page)
      const pane = await installPilotPluginInUi(running.page, running.application, 'dev')
      await expect(pane.locator('.plugin-card')).toContainText('开发目录')

      const desk = await openDouyuDesk(running.page)
      await expect(desk.getByRole('tablist', { name: '斗鱼' }).getByRole('tab', { name: '粉丝牌', exact: true })).toBeVisible()

      const removePane = await openSettingsSection(running.page, '插件')
      await removePane.locator('.plugin-card').getByRole('button', { name: '移除', exact: true }).click()
      await removePane.locator('.plugin-card').getByRole('button', { name: '确认移除', exact: true }).click()
      await expect(removePane.locator('.plugin-card')).toHaveCount(0)

      // Developer's local directory MUST remain untouched on disk!
      expect(existsSync(path.join(dir, 'plugin.json'))).toBe(true)
      expect(existsSync(path.join(dir, 'backend.mjs'))).toBe(true)
      expect(existsSync(path.join(dir, 'frontend.mjs'))).toBe(true)
    } finally {
      await running.close()
    }
  })
})
