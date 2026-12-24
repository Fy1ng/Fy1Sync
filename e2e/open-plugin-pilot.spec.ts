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
  openDouyuExTab,
  openDouyuTab,
  openPlayer,
  openSettingsSection,
  pilotPluginBuilt,
  revealOverlay,
  setPlaying,
} from './helpers'

test.describe('open plugin host, unified Plugins tab, dock customization, settings search & DouyuEx', () => {
  test.skip(!pilotPluginBuilt(), '需要先运行 npm run build:plugins')

  test('clean core omits DouyuEx; importing .fy mounts unified 插件 -> DouyuEx, Pokeball popover, dock customizer & settings search', async ({}, testInfo) => {
    test.setTimeout(150_000)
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

      // 1. Clean core 账号 -> 斗鱼 is flat (no nested 关注/plugin tabs); player dock has no DouyuEx Pokeball,
      //    while built-in 礼物 button IS already available out-of-the-box via official bundled fy1.platform-douyu!
      const cleanDesk = await openDouyuDesk(running.page)
      await expect(cleanDesk.getByRole('tablist', { name: '斗鱼' })).toHaveCount(0)
      await expect(cleanDesk.getByRole('tab', { name: '关注', exact: true })).toHaveCount(0)
      await expect(cleanDesk.getByRole('group', { name: '斗鱼账号 默认账号', exact: true })).toBeVisible()

      const cleanPlugins = await openSettingsSection(running.page, '插件')
      await expect(cleanPlugins).toContainText('开放插件模式')
      await expect(cleanPlugins).not.toContainText('宿主状态')
      await expect(cleanPlugins.getByRole('button', { name: '加载本地开发目录', exact: true })).toHaveCount(0)
      await expect(cleanPlugins.locator('.plugin-card').filter({ hasText: 'DouyuEx' })).toHaveCount(0)
      const pluginListSearch = cleanPlugins.getByRole('searchbox', { name: '搜索已安装插件' })
      await expect(pluginListSearch).toBeVisible()
      await pluginListSearch.fill('斗鱼')
      await expect(cleanPlugins.locator('.plugin-card')).toHaveCount(1)
      await expect(cleanPlugins.locator('.plugin-card').first()).toContainText('斗鱼平台插件')
      await pluginListSearch.press('Escape')
      await expect(pluginListSearch).toHaveValue('')
      await expect(cleanPlugins.locator('.plugin-card')).toHaveCount(7)
      await cleanPlugins.getByRole('button', { name: '关闭', exact: true }).click()

      if (fixturesReady()) {
        await loadBothFixtures(running.page)
        await setPlaying(running.page, false)
        await connectDanmaku(running.page, '288016')
        await revealOverlay(running.page)
        await expect(running.page.locator('.dock').getByRole('button', { name: 'DouyuEx', exact: true })).toHaveCount(0)
        // Native 礼物 button is provided out-of-the-box by bundled fy1.platform-douyu (with NO DouyuEx extension yet).
        const oobGiftBtn = running.page.locator('.dock').getByRole('button', { name: '礼物', exact: true })
        await expect(oobGiftBtn).toBeVisible()
        await oobGiftBtn.click()
        const oobGiftPanel = running.page.getByRole('complementary', { name: '斗鱼礼物' })
        await expect(oobGiftPanel).toBeVisible()
        await expect(oobGiftPanel).toContainText('请先登录斗鱼账号')
        await expect(oobGiftPanel.getByRole('button', { name: '插件扩展', exact: true })).toHaveCount(0)
        await oobGiftPanel.getByRole('button', { name: '关闭礼物面板', exact: true }).click()
        await expect(oobGiftPanel).toBeHidden()
      }

      // 2. Import `.fy` archive through real 设置 -> 插件 -> 插件管理 UI.
      const pluginsPane = await installPilotPluginInUi(running.page, running.application, 'package')
      const douyuExCard = pluginsPane.locator('.plugin-card').filter({ hasText: 'DouyuEx' })
      await expect(douyuExCard).toContainText('插件包')
      await expect(douyuExCard).toContainText('MIT')
      await expect(douyuExCard).toHaveAttribute('data-generation', '1')
      await expect(douyuExCard).not.toContainText('#1')
      await running.page.screenshot({ path: testInfo.outputPath('plugins-installed.png') })

      // Verify Option A logs placement: host logs directly under toolbar, card logs inline inside card.
      const hostSection = pluginsPane.getByRole('region', { name: '插件宿主与导入' })
      await hostSection.getByRole('button', { name: '查看宿主日志', exact: true }).click()
      const hostLogs = hostSection.getByRole('region', { name: '插件运行日志' })
      await expect(hostLogs).toBeVisible()
      await running.page.screenshot({ path: testInfo.outputPath('plugins-host-logs.png') })

      await douyuExCard.scrollIntoViewIfNeeded()
      await douyuExCard.getByRole('button', { name: '日志', exact: true }).click()
      await expect(hostSection.getByRole('region', { name: '插件运行日志' })).toHaveCount(0)
      const cardLogs = douyuExCard.getByRole('region', { name: '插件运行日志' })
      await expect(cardLogs).toBeVisible()
      await running.page.screenshot({ path: testInfo.outputPath('plugins-card-logs.png') })
      await cardLogs.getByRole('button', { name: '收起', exact: true }).click()
      await expect(cardLogs).toHaveCount(0)

      // Login Douyu account so plugin tabs & quick panels are ready.
      const accountsDesk = await openDouyuTab(running.page, '账号')
      const accountCard = accountsDesk.getByRole('group', { name: '斗鱼账号 默认账号', exact: true })
      await accountCard.getByRole('button', { name: '登录', exact: true }).click()
      await expect(accountCard).toContainText('已登录')

      // Verify 账号 -> 斗鱼 STILL stays flat (zero nested tabs) and top Settings tabs stay strictly 6 core tabs!
      await expect(accountsDesk.getByRole('tablist', { name: '斗鱼' })).toHaveCount(0)
      await expect(accountsDesk.getByRole('tablist', { name: '设置分区' }).getByRole('tab')).toHaveCount(6)

      // 3. Unified 设置 -> 插件 -> DouyuEx workbench & settings search!
      const searchBox = accountsDesk.getByRole('searchbox', { name: '搜索设置项' })
      await searchBox.fill('小淳')
      const searchList = accountsDesk.getByRole('listbox', { name: '设置搜索结果' })
      await expect(searchList).toBeVisible()
      await running.page.screenshot({ path: testInfo.outputPath('settings-search.png') })
      await searchList.getByRole('option', { name: /关于与致谢/ }).click()
      await expect(accountsDesk).toContainText('致谢原版 DouyuEx')
      await expect(accountsDesk.getByRole('link', { name: /前往原版 DouyuEx GitHub 仓库/ })).toHaveAttribute('href', 'https://github.com/qianjiachun/douyuEx')
      await running.page.evaluate(async () => {
        await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
      })
      // Verify sliding indicator lands directly under 关于与致谢 and aside plugin count stays single-line.
      const subtabAligned = await running.page.evaluate(() => {
        const activeBtn = document.querySelector<HTMLElement>('.douyuex-subtabs [role="tab"][aria-selected="true"]')
        const indicator = document.querySelector<HTMLElement>('.douyuex-subtab-indicator')
        const asideCount = document.querySelector<HTMLElement>('.plugin-aside-count')
        if (!activeBtn || !indicator || !asideCount) return null
        const btnRect = activeBtn.getBoundingClientRect()
        const indRect = indicator.getBoundingClientRect()
        const asideRect = asideCount.getBoundingClientRect()
        return {
          leftDiff: Math.abs((indRect.left - btnRect.left) - 10),
          rightDiff: Math.abs((btnRect.right - indRect.right) - 10),
          asideHeight: asideRect.height,
        }
      })
      expect(subtabAligned).not.toBeNull()
      expect(subtabAligned!.leftDiff).toBeLessThan(4)
      expect(subtabAligned!.rightDiff).toBeLessThan(4)
      expect(subtabAligned!.asideHeight).toBeLessThan(28)
      await running.page.screenshot({ path: testInfo.outputPath('settings-plugins-douyuex.png') })

      // Verify 批量任务 persistence across restart & 粉丝牌 read via UtilityProcess.
      const batchSettings = await openDouyuExTab(running.page, '批量任务')
      await batchSettings.getByRole('button', { name: '新建批量任务', exact: true }).click()
      const form = batchSettings.getByRole('form', { name: '新建批量任务' })
      await form.getByLabel('批量任务类型').selectOption('points-sign')
      await form.getByRole('button', { name: '仅添加', exact: true }).click()
      await expect(batchSettings.getByRole('group', { name: /积分签到/ })).toBeVisible()

      await openDouyuExTab(running.page, '粉丝牌')
      await batchSettings.getByRole('button', { name: '读取 默认账号 的粉丝牌', exact: true }).click()
      await expect(batchSettings.locator('.badges').getByRole('checkbox')).toHaveCount(2, { timeout: 10_000 })

      // 4. Verify Pokeball button & DanmakuPanel-style floating popover + right-click dock customizer!
      if (fixturesReady()) {
        await batchSettings.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(running.page.locator('.sheet-exit-backdrop')).toHaveCount(0)
        await revealOverlay(running.page)

        const pokeballBtn = running.page.locator('.dock').getByRole('button', { name: 'DouyuEx', exact: true })
        await expect(pokeballBtn).toBeVisible()
        await pokeballBtn.click()
        const exPanel = running.page.getByRole('complementary', { name: 'DouyuEx 快捷面板' })
        await expect(exPanel).toBeVisible()
        await expect(exPanel.getByRole('button', { name: /一键签到/ })).toBeEnabled()
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('player-douyuex-panel.png') })

        // Switch tabs inside DouyuEx floating panel to 一键续牌 & 扩展功能.
        const panelTabs = exPanel.getByRole('tablist', { name: 'DouyuEx 功能分区' })
        await panelTabs.getByRole('tab', { name: '一键续牌', exact: true }).click()
        await expect(exPanel.getByRole('button', { name: '读取并预览一键续牌', exact: true })).toBeEnabled()
        await panelTabs.getByRole('tab', { name: '扩展功能', exact: true }).click()
        await expect(exPanel.getByRole('switch', { name: /自动钓鱼/ })).toBeVisible()

        // 4b. Open the Native Gift Panel from built-in dock `礼物` button (closing DouyuEx Pokeball cleanly)
        // and inspect 4-col backpack grid, live balance, expiring banner, ⚡ 扩展, 礼物商店, and embedded confirmation sheet.
        const giftBtn = running.page.locator('.dock').getByRole('button', { name: '礼物', exact: true })
        await expect(giftBtn).toBeVisible()
        await giftBtn.click()
        await expect(exPanel).toBeHidden()
        const giftPanel = running.page.getByRole('complementary', { name: '斗鱼礼物' })
        await expect(giftPanel).toBeVisible()
        await expect(giftPanel.getByText('18.5 鱼翅')).toBeVisible({ timeout: 10_000 })
        await expect(giftPanel.getByText('3,420 鱼丸')).toBeVisible()
        const backpackGrid = giftPanel.getByRole('listbox', { name: '背包可赠道具' })
        const glowstickCard = backpackGrid.getByRole('option', { name: /离线测试荧光棒/ })
        await expect(glowstickCard).toBeVisible()
        await expect(glowstickCard).toContainText('免费')
        await expect(glowstickCard).not.toContainText('需确认')
        await expect(backpackGrid.getByRole('option', { name: /离线办卡道具/ })).toBeVisible()
        await expect(giftPanel.getByText('有 5 个免费道具今天到期')).toBeVisible()
        await expect(giftPanel.getByRole('button', { name: '赠送 ×1' })).toBeVisible()
        // Verify ALL backpack card icons really decoded through `app://app/gift-icon` (naturalWidth === 16, zero fallbacks).
        await expect.poll(async () => backpackGrid.evaluate((grid) => {
          const imgs = Array.from(grid.querySelectorAll<HTMLImageElement>('img.ngp-art-img'))
          const fallbacks = grid.querySelectorAll('.ngp-art-fallback').length
          return {
            count: imgs.length,
            decoded: imgs.filter(img => img.complete && img.naturalWidth === 16 && img.naturalHeight === 16).length,
            fallbacks,
          }
        }), { timeout: 10_000 }).toEqual({ count: 2, decoded: 2, fallbacks: 0 })
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('player-native-gift-backpack.png') })

        // Verify valuable backpack item switches primary CTA to 核对并赠送 and opens embedded confirmation overlay.
        await backpackGrid.getByRole('option', { name: /离线办卡道具/ }).click()
        await expect(giftPanel.getByRole('button', { name: '核对并赠送' })).toBeVisible()
        await giftPanel.getByRole('button', { name: '核对并赠送' }).click()
        const confirmSheet = giftPanel.getByRole('region', { name: '赠送确认单' })
        await expect(confirmSheet).toBeVisible({ timeout: 10_000 })
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('player-native-gift-confirm.png') })
        await confirmSheet.getByRole('button', { name: '取消', exact: true }).click()
        await expect(confirmSheet).toBeHidden()

        // Switch to 礼物商店: lazy-loads 24-gift catalog (>16 burst) and verifies ALL 24 icons decode through bounded GiftIconProxy queue!
        await giftPanel.getByRole('tab', { name: '礼物商店', exact: true }).click()
        const storeGrid = giftPanel.getByRole('listbox', { name: '可购礼物' })
        await expect(storeGrid.getByRole('option', { name: /赞/ })).toBeVisible({ timeout: 10_000 })
        await expect(storeGrid.getByRole('option', { name: /办卡/ })).toBeVisible()
        await expect(storeGrid.getByRole('option')).toHaveCount(24)
        await expect(giftPanel.getByRole('button', { name: '核对并赠送' })).toBeVisible()
        await giftPanel.locator('.ngp-body').evaluate((el) => { el.scrollTop = el.scrollHeight })
        await expect.poll(async () => storeGrid.evaluate((grid) => {
          const imgs = Array.from(grid.querySelectorAll<HTMLImageElement>('img.ngp-art-img'))
          const fallbacks = grid.querySelectorAll('.ngp-art-fallback').length
          return {
            count: imgs.length,
            decoded: imgs.filter(img => img.complete && img.naturalWidth === 16 && img.naturalHeight === 16).length,
            fallbacks,
          }
        }), { timeout: 15_000 }).toEqual({ count: 24, decoded: 24, fallbacks: 0 })
        await giftPanel.locator('.ngp-body').evaluate((el) => { el.scrollTop = 0 })
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('player-native-gift-store.png') })

        // Close and immediately reopen NativeGiftPanel -> ZERO skeleton screen flash, cached items & balances appear immediately!
        await giftPanel.getByRole('button', { name: '关闭礼物面板', exact: true }).click()
        await expect(giftPanel).toBeHidden()
        await giftBtn.click()
        await expect(giftPanel).toBeVisible()
        await expect(giftPanel.locator('.ngp-skeleton-grid')).toHaveCount(0)
        await expect(giftPanel.getByRole('option', { name: /离线测试荧光棒/ })).toBeVisible()
        await expect(giftPanel.getByText('18.5 鱼翅')).toBeVisible()

        // Open ⚡ 扩展 drawer inside NativeGiftPanel.
        await giftPanel.getByRole('button', { name: '插件扩展', exact: true }).click()
        const extDrawer = giftPanel.getByRole('region', { name: '礼物插件扩展' })
        await expect(extDrawer).toBeVisible()
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('player-native-gift-ext.png') })
        await extDrawer.getByRole('button', { name: '关闭插件扩展', exact: true }).click()

        // Right-click bottom dock directly while NativeGiftPanel is open:
        // verifies shared float-panel ghost cancellation + horizontal WYSIWYG customizer!
        await running.page.locator('.dock-right').click({ button: 'right' })
        await expect(giftPanel).toBeHidden()
        const dockPop = running.page.getByRole('complementary', { name: '自定义底栏按钮' })
        await expect(dockPop).toBeVisible()
        await expect(dockPop.locator('.dock-stage-ghost-left')).toHaveCount(0)
        await expect(dockPop.locator('.dock-stage-timeline')).toHaveCount(0)
        await expect(dockPop.locator('.dock-stage-remove').first()).not.toHaveAttribute('title')
        await expect(dockPop.locator('.dock-stage-remove svg').first()).toBeVisible()
        await expect(running.page.locator('.float-panel.is-exiting-ghost')).toHaveCount(0)
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('player-dock-customizer.png') })

        // Hide DouyuEx from the horizontal bar, then restore it from the hidden tray.
        await dockPop.getByRole('button', { name: '隐藏底栏按钮 DouyuEx', exact: true }).click({ force: true })
        await expect(pokeballBtn).toHaveCount(0)
        const restoreChip = dockPop.getByRole('listitem', { name: '恢复显示 DouyuEx', exact: true })
        await expect(restoreChip).toBeVisible()
        await restoreChip.click()
        await expect(pokeballBtn).toBeVisible()

        // Open full horizontal WYSIWYG dock customizer inside 设置 -> 通用 -> 播放与对齐 -> 底部控制栏
        // and verify cross-platform 开播提醒 sits right below it, with only right-dock buttons & centered SVG ×!
        await dockPop.getByRole('button', { name: '在设置中打开', exact: true }).click()
        const dockSection = running.page.getByRole('region', { name: '底部控制栏', exact: true })
        await expect(dockSection).toBeVisible()
        await expect(dockSection.locator('.dock-stage-ghost-left')).toHaveCount(0)
        await expect(dockSection.locator('.dock-stage-remove').first()).not.toHaveAttribute('title')
        const liveNotifySection = running.page.getByRole('region', { name: '开播提醒', exact: true })
        await expect(liveNotifySection).toBeVisible()
        await expect(liveNotifySection.getByRole('switch', { name: /开播时发送系统通知/ })).toBeVisible()
        await dockSection.scrollIntoViewIfNeeded()
        // Hover camera slot and its × badge so the red centered SVG × (with zero tooltip) is captured.
        const camSlot = dockSection.locator('[data-dock-slot-id="builtin:camera"]')
        await camSlot.hover()
        await camSlot.locator('.dock-stage-remove').hover()
        await expect(running.page.locator('.app-tooltip')).toHaveCount(0)
        await running.page.evaluate(async () => {
          await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
        })
        await running.page.screenshot({ path: testInfo.outputPath('settings-dock-horizontal.png') })

        // Verify equal center-to-center spacing for the coupled 弹幕+设置 control in BOTH the real
        // player dock and the horizontal customizer bar.
        const dockBar = dockSection.getByRole('list', { name: '底栏当前显示按钮' })
        const realDockSpacing = await running.page.locator('.dock-right').evaluate((dockRight) => {
          const centerX = (el: Element): number => {
            const r = el.getBoundingClientRect()
            return r.left + r.width / 2
          }
          const dmToggle = dockRight.querySelector('.dm-switch .dm-toggle')!
          const dmTune = dockRight.querySelector('.dm-switch .dm-tune-btn')!
          const fullscreenBtn = dockRight.querySelector('.dm-switch + .icon-btn')!
          return {
            dmGap: Math.abs(centerX(dmTune) - centerX(dmToggle)),
            normalGap: Math.abs(centerX(fullscreenBtn) - centerX(dmTune)),
          }
        })
        const customizerSpacing = await dockBar.evaluate((bar) => {
          const centerX = (el: Element): number => {
            const r = el.getBoundingClientRect()
            return r.left + r.width / 2
          }
          const dmCells = bar.querySelectorAll('[data-dock-slot-id="builtin:danmaku"] .dock-glyph-dm-cell')
          const camBtn = bar.querySelector('[data-dock-slot-id="builtin:camera"] .dock-stage-btn')!
          const capBtn = bar.querySelector('[data-dock-slot-id="builtin:capture"] .dock-stage-btn')!
          return {
            dmCellCount: dmCells.length,
            dmGap: dmCells.length === 2 ? Math.abs(centerX(dmCells[1]!) - centerX(dmCells[0]!)) : -1,
            normalGap: Math.abs(centerX(capBtn) - centerX(camBtn)),
          }
        })
        expect(customizerSpacing.dmCellCount).toBe(2)
        expect(Math.abs(realDockSpacing.dmGap - realDockSpacing.normalGap)).toBeLessThanOrEqual(1)
        expect(Math.abs(customizerSpacing.dmGap - customizerSpacing.normalGap)).toBeLessThanOrEqual(1)

        // Helper: record 8 consecutive rAF frames across mouse.up() and assert zero out-of-bounds
        // overshoot, zero sibling overlap/collision, and zero reverse bounce on settled siblings.
        const recordPostReleaseFrames = async (
          barLoc: typeof dockSection,
          draggedId: string,
        ) => {
          const midDrag = await barLoc.evaluate((bar) => {
            const barRect = bar.getBoundingClientRect()
            const snap = [...bar.querySelectorAll<HTMLElement>('[data-dock-slot-id]')].map((node) => {
              const r = node.getBoundingClientRect()
              return {
                id: node.dataset.dockSlotId ?? '',
                left: r.left - barRect.left,
                right: r.right - barRect.left,
              }
            })
            const w = window as unknown as {
              __dockFrames?: Array<Array<{ id: string; left: number; right: number }>>
              __dockFramesDone?: boolean
            }
            w.__dockFrames = []
            w.__dockFramesDone = false
            const step = (): void => {
              const curBarLeft = bar.getBoundingClientRect().left
              w.__dockFrames!.push(
                [...bar.querySelectorAll<HTMLElement>('[data-dock-slot-id]')].map((node) => {
                  const r = node.getBoundingClientRect()
                  return {
                    id: node.dataset.dockSlotId ?? '',
                    left: r.left - curBarLeft,
                    right: r.right - curBarLeft,
                  }
                }),
              )
              if (w.__dockFrames!.length < 8) {
                requestAnimationFrame(step)
              } else {
                w.__dockFramesDone = true
              }
            }
            requestAnimationFrame(step)
            return { barWidth: Math.max(barRect.width, bar.scrollWidth), snap }
          })
          await running.page.mouse.up()
          await running.page.waitForFunction(
            () => (window as unknown as { __dockFramesDone?: boolean }).__dockFramesDone === true,
          )
          const frames = await running.page.evaluate(() => {
            const w = window as unknown as {
              __dockFrames?: Array<Array<{ id: string; left: number; right: number }>>
              __dockFramesDone?: boolean
            }
            const collected = w.__dockFrames ?? []
            delete w.__dockFrames
            delete w.__dockFramesDone
            return collected
          })
          const finalSnap = await barLoc.evaluate(async (bar) => {
            await Promise.all(bar.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {})))
            const barLeft = bar.getBoundingClientRect().left
            return [...bar.querySelectorAll<HTMLElement>('[data-dock-slot-id]')].map((node) => {
              const r = node.getBoundingClientRect()
              return { id: node.dataset.dockSlotId ?? '', left: r.left - barLeft, right: r.right - barLeft }
            })
          })
          const midById = new Map(midDrag.snap.map((item) => [item.id, item]))
          const finalById = new Map(finalSnap.map((item) => [item.id, item.left]))
          const midDraggedLeft = midById.get(draggedId)!.left
          const finalDraggedLeft = finalById.get(draggedId)!
          const releasedOnSlot = Math.abs(midDraggedLeft - finalDraggedLeft) <= 2
          const allowedMinDragLeft = Math.min(midDraggedLeft, finalDraggedLeft) - 2
          const allowedMaxDragLeft = Math.max(midDraggedLeft, finalDraggedLeft) + 2

          expect(frames).toHaveLength(8)
          for (const frame of frames) {
            const byLeft = [...frame].sort((a, b) => a.left - b.left)
            for (const item of byLeft) {
              // Zero out-of-bounds fly-out past bar edges.
              expect(item.left).toBeGreaterThanOrEqual(-1)
              expect(item.right).toBeLessThanOrEqual(midDrag.barWidth + 1)
              if (item.id === draggedId) {
                // Dragged item must settle monotonically between mid-drag X and final resting X (never overshoot!).
                expect(item.left).toBeGreaterThanOrEqual(allowedMinDragLeft)
                expect(item.left).toBeLessThanOrEqual(allowedMaxDragLeft)
              } else {
                // Already-displaced siblings must stay rock-solid with zero reverse bounce.
                expect(Math.abs(item.left - midById.get(item.id)!.left)).toBeLessThanOrEqual(2)
              }
            }
            // Non-dragged siblings must NEVER collide/overlap on any frame; when released on-slot,
            // every button including the dragged one must have zero overlap on every frame.
            const checkOverlapList = releasedOnSlot ? byLeft : byLeft.filter((item) => item.id !== draggedId)
            for (let i = 0; i < checkOverlapList.length - 1; i++) {
              expect(checkOverlapList[i]!.right).toBeLessThanOrEqual(checkOverlapList[i + 1]!.left + 1)
            }
          }
          // After settle finishes, every adjacent pair (including the dragged item) must have zero overlap.
          const finalByLeft = [...finalSnap].sort((a, b) => a.left - b.left)
          for (let i = 0; i < finalByLeft.length - 1; i++) {
            expect(finalByLeft[i]!.right).toBeLessThanOrEqual(finalByLeft[i + 1]!.left + 1)
          }
        }

        const exSlotBtn = dockSection.locator('[data-dock-slot-id="plugin:fy1.douyu-ex-pilot:douyu-ex"] .dock-stage-btn')
        const firstSlotBtn = dockSection.locator('[data-dock-slot-id="builtin:quality"] .dock-stage-btn')
        const exBox = await exSlotBtn.boundingBox()
        const firstBox = await firstSlotBtn.boundingBox()
        expect(exBox).not.toBeNull()
        expect(firstBox).not.toBeNull()
        await running.page.mouse.move(exBox!.x + exBox!.width / 2, exBox!.y + exBox!.height / 2)
        await running.page.mouse.down()
        await running.page.mouse.move(firstBox!.x + 4, firstBox!.y + firstBox!.height / 2, { steps: 10 })
        // In-bar horizontal reorder only: zero floating drag ghost and zero drop caret.
        await expect(running.page.locator('.dock-drag-ghost')).toHaveCount(0)
        await expect(dockSection.locator('.dock-drop-caret')).toHaveCount(0)
        await expect(dockBar).toHaveClass(/is-reordering/)
        await dockBar.evaluate(async (bar) => {
          await Promise.all(bar.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {})))
        })
        await recordPostReleaseFrames(dockBar, 'plugin:fy1.douyu-ex-pilot:douyu-ex')

        // Verify DouyuEx is now the leftmost slot on the horizontal bar.
        const firstAfterDrag = await dockSection.locator('[data-dock-slot-id]').first().getAttribute('data-dock-slot-id')
        expect(firstAfterDrag).toBe('plugin:fy1.douyu-ex-pilot:douyu-ex')

        // Also drag wider coupled 弹幕+设置 slot (78px) slightly off-center left past 礼物/投屏 and verify
        // smooth settle with zero sibling bounce or collision, then reset defaults cleanly.
        await dockBar.evaluate(async (bar) => {
          await Promise.all(bar.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {})))
        })
        const dmSlotBtn = dockSection.locator('[data-dock-slot-id="builtin:danmaku"] .dock-stage-btn')
        const dmBox = await dmSlotBtn.boundingBox()
        expect(dmBox).not.toBeNull()
        await running.page.mouse.move(dmBox!.x + dmBox!.width / 2, dmBox!.y + dmBox!.height / 2)
        await running.page.mouse.down()
        await running.page.mouse.move(dmBox!.x + dmBox!.width / 2 - 72, dmBox!.y + dmBox!.height / 2, { steps: 8 })
        await dockBar.evaluate(async (bar) => {
          await Promise.all(bar.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {})))
        })
        await recordPostReleaseFrames(dockBar, 'builtin:danmaku')
        const slotIdsAfterDmDrag = await dockSection.locator('[data-dock-slot-id]').evaluateAll(
          (nodes) => nodes.map((node) => node.getAttribute('data-dock-slot-id')),
        )
        expect(slotIdsAfterDmDrag.indexOf('builtin:danmaku')).toBeLessThan(slotIdsAfterDmDrag.indexOf('builtin:gift'))

        await dockSection.getByRole('button', { name: '恢复默认', exact: true }).click()
        const firstAfterReset = await dockSection.locator('[data-dock-slot-id]').first().getAttribute('data-dock-slot-id')
        expect(firstAfterReset).toBe('builtin:quality')
        await running.page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '关闭', exact: true }).click()
      }

      // 5. Hot reload bumps generation (1 -> 2) without exposing `#2` badge and keeps plugin operational.
      const reloadPane = await openSettingsSection(running.page, '插件')
      await reloadPane.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: '插件管理', exact: true }).click()
      const reloadCard = reloadPane.locator('.plugin-card').filter({ hasText: 'DouyuEx' })
      await reloadCard.getByRole('button', { name: '热重载', exact: true }).click()
      await expect(reloadCard).toHaveAttribute('data-generation', '2', { timeout: 15_000 })
      await expect(reloadCard).not.toContainText('#2')
      await expect(reloadPane).toContainText('已热重载「DouyuEx」')
      await expect(reloadCard).toHaveAttribute('data-host-state', 'running', { timeout: 15_000 })

      // 6. Real Electron restart preserves installed plugin AND saved automation data.
      await running.restart()
      await openPlayer(running.page)
      const afterRestart = await openDouyuExTab(running.page, '批量任务')
      await expect(afterRestart.getByRole('group', { name: /积分签到/ })).toBeVisible({ timeout: 15_000 })

      // 7. Launch with `--safe-mode` pauses plugins and shows recovery banner.
      await running.restart(['--safe-mode'])
      await openPlayer(running.page)
      const safePlugins = await openSettingsSection(running.page, '插件')
      await expect(safePlugins.getByRole('alert')).toContainText('当前处于插件安全模式')
      await expect(safePlugins.getByRole('button', { name: '退出安全模式并重启', exact: true })).toBeVisible()
      await expect(safePlugins).not.toContainText('宿主状态')
      await expect(safePlugins.locator('.plugin-card').filter({ hasText: 'DouyuEx' })).toHaveAttribute('data-host-state', 'idle')
      await expect(safePlugins.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: 'DouyuEx', exact: true })).toHaveCount(0)

      // 8. Return to normal boot, disable plugin (tab vanishes), then uninstall.
      await running.restart([])
      await openPlayer(running.page)
      const managePane = await openSettingsSection(running.page, '插件')
      await managePane.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: '插件管理', exact: true }).click()
      const manageCard = managePane.locator('.plugin-card').filter({ hasText: 'DouyuEx' })
      await expect(manageCard).toBeVisible({ timeout: 15_000 })
      const toggle = managePane.getByRole('switch', { name: '启用插件 DouyuEx' })
      await expect(toggle).toBeChecked()
      await toggle.locator('..').click()
      await expect(toggle).not.toBeChecked({ timeout: 10_000 })
      await expect(manageCard).toHaveAttribute('data-host-state', 'idle', { timeout: 10_000 })
      await expect(managePane.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: 'DouyuEx', exact: true })).toHaveCount(0)

      await manageCard.getByRole('button', { name: '移除', exact: true }).click()
      await manageCard.getByRole('button', { name: '确认移除', exact: true }).click()
      await expect(manageCard).toHaveCount(0)
      if (await managePane.locator('.plugin-card').count() === 0) {
        await expect(managePane).toContainText('尚未安装任何插件')
      }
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
      const devCard = pane.locator('.plugin-card').filter({ hasText: 'DouyuEx' })
      await expect(devCard).toContainText('开发目录')
      await expect(pane.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: 'DouyuEx', exact: true })).toBeVisible()

      await devCard.getByRole('button', { name: '移除', exact: true }).click()
      await devCard.getByRole('button', { name: '确认移除', exact: true }).click()
      await expect(devCard).toHaveCount(0)

      expect(existsSync(path.join(dir, 'plugin.json'))).toBe(true)
      expect(existsSync(path.join(dir, 'backend.mjs'))).toBe(true)
      expect(existsSync(path.join(dir, 'frontend.mjs'))).toBe(true)
    } finally {
      await running.close()
    }
  })

  test('opening a .fy file on launch displays confirmation modal and installs plugin on confirm', async ({}, testInfo) => {
    test.setTimeout(90_000)
    const { archive } = builtPilotPluginPaths()
    const running = await launchApplication('open-plugin-pilot-fy-open', { extraArgs: [archive] })
    try {
      const prompt = running.page.getByRole('dialog', { name: '安装插件', exact: true })
      await expect(prompt).toBeVisible({ timeout: 15_000 })
      await expect(prompt).toContainText('DouyuEx')
      await expect(prompt).toContainText('douyu-ex-pilot.fy')
      await expect(prompt.getByRole('button', { name: '确认安装', exact: true })).toBeVisible()
      await running.page.evaluate(async () => {
        await Promise.all(document.getAnimations().map(anim => anim.finished.catch(() => {})))
      })
      await running.page.screenshot({ path: testInfo.outputPath('plugin-install-prompt.png') })

      await prompt.getByRole('button', { name: '确认安装', exact: true }).click()
      await expect(prompt).toBeHidden({ timeout: 15_000 })

      const settings = running.page.getByRole('dialog', { name: '设置', exact: true })
      await expect(settings).toBeVisible({ timeout: 15_000 })
      await expect(settings.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: 'DouyuEx', exact: true })).toBeVisible({ timeout: 15_000 })
    } finally {
      await running.close()
    }
  })

  test('dragging a .fy file over the window shows top-layer drop guidance above Settings and dropping opens self-drawn confirmation modal', async ({}, testInfo) => {
    test.setTimeout(90_000)
    const { archive } = builtPilotPluginPaths()
    const running = await launchApplication('open-plugin-pilot-fy-drop')
    try {
      await openPlayer(running.page)
      // Open Settings -> 插件 first to verify the drop guide floats ABOVE an open modal <dialog>.
      await openSettingsSection(running.page, '插件')

      // Simulate dragging a file into the window -> guidance overlay becomes visible in Top Layer.
      await running.page.evaluate(() => {
        const dt = new DataTransfer()
        dt.items.add(new File(['stub'], 'douyu-ex-pilot.fy', { type: 'application/octet-stream' }))
        const enter = new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt })
        window.dispatchEvent(enter)
        const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
        window.dispatchEvent(over)
      })

      const guide = running.page.locator('.plugin-drop-guide')
      await expect(guide).toBeVisible()
      await expect(guide).toContainText('松开即可导入插件包')
      const isTopLayer = await guide.evaluate(node => node.matches(':popover-open'))
      expect(isTopLayer).toBe(true)
      await running.page.screenshot({ path: testInfo.outputPath('plugin-drop-guide-overlay.png') })

      // Leaving window hides guidance cleanly.
      await running.page.evaluate(() => {
        const leave = new DragEvent('dragleave', { bubbles: true, cancelable: true, relatedTarget: null })
        window.dispatchEvent(leave)
      })
      await expect(guide).toHaveCount(0)

      // Dropping a `.fy` file triggers Fy1Sync's self-drawn confirmation dialog (above Settings), then installs cleanly.
      await running.page.evaluate((archivePath) => {
        const file = new File(['stub'], 'douyu-ex-pilot.fy', { type: 'application/octet-stream' })
        Object.defineProperty(file, 'path', { value: archivePath, configurable: true })
        const dt = new DataTransfer()
        dt.items.add(file)
        const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
        window.dispatchEvent(drop)
      }, archive)

      const prompt = running.page.getByRole('dialog', { name: '安装插件', exact: true })
      await expect(prompt).toBeVisible({ timeout: 15_000 })
      await expect(prompt).toContainText('DouyuEx')
      await expect(prompt).toContainText('douyu-ex-pilot.fy')
      await prompt.getByRole('button', { name: '确认安装', exact: true }).click()
      await expect(prompt).toBeHidden({ timeout: 15_000 })

      const settings = running.page.getByRole('dialog', { name: '设置', exact: true })
      await expect(settings.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: 'DouyuEx', exact: true })).toBeVisible({ timeout: 15_000 })
    } finally {
      await running.close()
    }
  })
})
