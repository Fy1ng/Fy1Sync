/** Real Electron E2E checks for live room search entry points across start screen and player. */

import type { Page } from '@playwright/test'
import { expect, launchApplication, test } from './electron'
import { closeSourceDialog, failOnPageError, revealOverlay, sourceDialog } from './helpers'

async function dismissOnboarding(page: Page): Promise<void> {
  const skip = page.getByRole('button', { name: '跳过引导', exact: true })
  if (await skip.isVisible({ timeout: 2_500 }).catch(() => false)) {
    await skip.click()
    await expect(skip).toBeHidden()
  }
}

test.describe('内置直播间搜索入口', () => {
  test('单窗口模式：首页、播放器顶栏、画面/解说换台浮层及同屏浮层均可唤起搜索并锁定目标', async ({}, testInfo) => {
    const running = await launchApplication('single-live-search', { windowMode: 'single' })
    try {
      const { page } = running
      failOnPageError(page)
      await expect(page.locator('.studio')).toBeVisible()
      await dismissOnboarding(page)

      // 1. Home Intake has CS2 赛程, 搜索直播间, 收藏夹
      const intake = sourceDialog(page)
      await expect(intake).toBeVisible()
      await expect(intake.getByRole('button', { name: /CS2 赛程/ })).toBeVisible()
      await expect(intake.getByRole('button', { name: /搜索直播间/ })).toBeVisible()
      await expect(intake.getByRole('button', { name: /收藏夹/ })).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('01-intake.png') })

      // Open 搜索直播间 from Intake
      await intake.getByRole('button', { name: /搜索直播间/ }).click()
      const sheet = page.getByRole('dialog', { name: '搜索直播间' })
      await expect(sheet).toBeVisible()
      await expect(sheet.getByRole('searchbox', { name: '搜索直播间关键词' })).toBeVisible()
      // Exactly 5 platforms + 全部; no 抖音
      for (const label of ['全部', '斗鱼', '虎牙', '哔哩哔哩', 'Twitch', 'YouTube']) {
        await expect(sheet.getByRole('tab', { name: label })).toBeVisible()
      }
      await expect(sheet.getByRole('tab', { name: /抖音/ })).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('02-search-idle.png') })
      await sheet.getByRole('button', { name: '关闭' }).click()
      await expect(sheet).toBeHidden()

      // 2. Enter player view & verify topbar magnifying glass
      await closeSourceDialog(page)
      await revealOverlay(page)
      const topSearchBtn = page.getByRole('button', { name: '搜索直播间', exact: true })
      await expect(topSearchBtn).toBeVisible()
      await topSearchBtn.click()
      await expect(sheet).toBeVisible()
      await expect(sheet.getByText(/当前目标/)).toHaveCount(0)
      await sheet.getByRole('button', { name: '关闭' }).click()
      await expect(sheet).toBeHidden()

      // 3. Open 画面 source chip popover -> 搜索直播间 locks target to 画面
      await revealOverlay(page)
      await page.locator('.chip[data-role="official"]').click()
      const officialPop = page.getByRole('dialog', { name: '画面片源' })
      await expect(officialPop).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('03-source-popover.png') })
      await officialPop.getByRole('button', { name: '搜索直播间' }).click()
      await expect(sheet).toBeVisible()
      await expect(sheet.getByText('当前目标：载入到「画面」')).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('04-search-locked-official.png') })
      await sheet.getByRole('button', { name: '关闭' }).click()
      await expect(sheet).toBeHidden()

      // 4. Open + 同屏观看 popover -> 搜索直播间 locks target to 同屏观看
      await revealOverlay(page)
      await page.getByRole('button', { name: '同屏观看其他直播间' }).click()
      const extraPop = page.locator('.xs-add')
      await expect(extraPop).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('05-extra-popover.png') })
      await extraPop.getByRole('button', { name: '搜索直播间' }).click()
      await expect(sheet).toBeVisible()
      await expect(sheet.getByText('当前目标：添加到「同屏观看」')).toBeVisible()
      await sheet.getByRole('button', { name: '关闭' }).click()
      await expect(sheet).toBeHidden()
    } finally {
      await running.close()
    }
  })

  test('独立开始窗口模式：首页独立入口可正常唤起搜索直播间', async ({}, testInfo) => {
    const running = await launchApplication('split-live-search', { windowMode: 'split' })
    try {
      const { page } = running
      failOnPageError(page)
      await dismissOnboarding(page)
      const searchEntry = page.getByRole('button', { name: /搜索直播间/ })
      await expect(searchEntry).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('06-split-start.png') })
      await searchEntry.click()
      const sheet = page.getByRole('dialog', { name: '搜索直播间' })
      await expect(sheet).toBeVisible()
      await expect(sheet.getByRole('searchbox', { name: '搜索直播间关键词' })).toBeVisible()
      await sheet.getByRole('button', { name: '关闭' }).click()
      await expect(sheet).toBeHidden()
    } finally {
      await running.close()
    }
  })
})
