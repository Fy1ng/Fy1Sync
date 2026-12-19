import { mkdir } from 'node:fs/promises'
import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { openDouyuTab, openPlayer, openSettings, openSettingsSection } from './helpers'

test('账号分区将五平台及斗鱼子页放在同一侧栏并记住选择', async ({}, testInfo) => {
  const running = await launchApplication('settings-accounts')
  try {
    await running.application.evaluate(() => {
      if (process.env.STREAM_SYNC_OFFLINE_E2E !== '1') throw new Error('Account navigation requires a disposable offline profile')
    })
    await openPlayer(running.page)
    const general = await openSettings(running.page, '播放与对齐')
    const sections = general.getByRole('tablist', { name: '设置分区', exact: true })
    await expect(sections.getByRole('tab')).toHaveText(['通用', '账号', '弹幕记录', '房间数据', '画面匹配'])
    await expect(general.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab')).toHaveText(['播放与对齐', '录制与截图', '网络', '快捷键', '关于与维护'])
    for (const name of ['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch']) {
      await expect(general.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name, exact: true })).toHaveCount(0)
    }
    const settings = await openDouyuTab(running.page, '账号')
    const platforms = settings.getByRole('tablist', { name: '账号平台', exact: true })
    for (const name of ['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch']) await expect(platforms.getByRole('tab', { name, exact: true })).toBeVisible()
    const nested = settings.getByRole('tablist', { name: '斗鱼', exact: true })
    await expect(nested.getByRole('tab')).toHaveText(['账号', '关注', '房间任务', '批量任务', '背包', '粉丝牌'])
    expect(await platforms.evaluate(node => {
      const sidebar = node.closest('.side-nav')
      const subnav = node.closest('.settings')?.querySelector('[role="tablist"][aria-label="斗鱼"]')
      return !!sidebar && subnav?.closest('.side-nav') === sidebar
    })).toBe(true)
    await expect(settings.locator('.side-nav')).toHaveCount(1)
    await mkdir(testInfo.outputDir, { recursive: true })
    await running.page.screenshot({ path: testInfo.outputPath('accounts-douyu-navigation.png'), fullPage: true, animations: 'disabled' })
    await openDouyuTab(running.page, '背包')
    await openSettings(running.page, '哔哩哔哩')
    await expect(nested).toHaveCount(0)
    await expect(settings.getByRole('region', { name: '哔哩哔哩账号', exact: true })).toBeVisible()
    await openSettings(running.page, '虎牙')
    await expect(settings.getByRole('region', { name: '虎牙账号', exact: true })).toBeVisible()
    await openSettings(running.page)
    await expect(platforms.getByRole('tab', { name: 'YouTube', exact: true })).toHaveAttribute('aria-selected', 'true')
    await openSettings(running.page, '斗鱼')
    await expect(nested.getByRole('tab', { name: '背包', exact: true })).toHaveAttribute('aria-selected', 'true')
    await openSettings(running.page, '虎牙')
    await running.page.screenshot({ path: testInfo.outputPath('accounts-huya-navigation.png'), fullPage: true, animations: 'disabled' })
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    // Reopen the saved section without requesting a platform through the helper.
    await running.page.getByRole('button', { name: '设置', exact: true }).first().click()
    await expect(settings).toBeVisible()
    await expect(sections.getByRole('tab', { name: '账号', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(platforms.getByRole('tab', { name: '虎牙', exact: true })).toHaveAttribute('aria-selected', 'true')
    await openSettingsSection(running.page, '通用')
    await expect(settings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '播放与对齐', exact: true })).toHaveAttribute('aria-selected', 'true')
  } finally { await running.close() }
})

test('首页卡片点击范围覆盖整卡, 非导航键不误亮焦点框, 且通用设置分页渲染清晰', async ({}, testInfo) => {
  const running = await launchApplication('settings-ui-polish')
  try {
    const skip = running.page.getByRole('button', { name: '跳过引导', exact: true })
    if (await skip.isVisible({ timeout: 1_500 }).catch(() => false)) {
      await skip.click()
      await expect(skip).toBeHidden()
    }

    // 1. Start Menu defaults to 画面 selected, and card hit area covers the full visible card box.
    const officialCard = running.page.locator('.slot[data-role="official"]')
    const officialBtn = officialCard.locator('.slot-pick')
    await expect(officialCard).toBeVisible()
    await expect(officialBtn).toHaveAttribute('aria-checked', 'true')
    await expect(running.page.getByRole('textbox', { name: '直播间链接' })).toBeEnabled()
    const cardBox = await officialCard.boundingBox()
    const btnBox = await officialBtn.boundingBox()
    expect(cardBox).not.toBeNull()
    expect(btnBox).not.toBeNull()
    expect(Math.abs(btnBox!.x - cardBox!.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(btnBox!.y - cardBox!.y)).toBeLessThanOrEqual(1)
    expect(Math.abs(btnBox!.width - cardBox!.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(btnBox!.height - cardBox!.height)).toBeLessThanOrEqual(1)

    const commentaryCard = running.page.locator('.slot[data-role="commentary"]')
    const commentaryBox = await commentaryCard.boundingBox()
    expect(commentaryBox).not.toBeNull()
    // Clicking near the bottom-right corner selects 解说.
    await running.page.mouse.click(commentaryBox!.x + commentaryBox!.width - 4, commentaryBox!.y + commentaryBox!.height - 4)
    await expect(commentaryCard.locator('.slot-pick')).toHaveAttribute('aria-checked', 'true')

    // Clicking near the outer top-left corner of the 画面 card switches selection back to 画面.
    await running.page.mouse.click(cardBox!.x + 3, cardBox!.y + 3)
    await expect(officialBtn).toHaveAttribute('aria-checked', 'true')

    await mkdir('.runtime-cache', { recursive: true })
    await mkdir(testInfo.outputDir, { recursive: true })
    await running.page.screenshot({ path: '.runtime-cache/phase2-verify-start.png', animations: 'disabled' })

    // 2. Non-navigation keys (CapsLock, Shift, Enter) do not surface keyboard focus rings after pointer clicks.
    const settings = await openSettings(running.page, '播放与对齐')
    const playbackTab = settings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '播放与对齐', exact: true })
    await playbackTab.click()
    for (const key of ['CapsLock', 'Shift', 'Enter']) {
      await running.page.keyboard.press(key)
      expect(await running.page.evaluate(() => document.documentElement.dataset.keyboardNav ?? null)).toBeNull()
      expect(await playbackTab.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('none')
    }
    await running.page.screenshot({ path: '.runtime-cache/phase2-verify-playback.png', animations: 'disabled' })

    // Tab activates keyboard-nav outlines; a pointer click clears them immediately.
    await running.page.keyboard.press('Tab')
    expect(await running.page.evaluate(() => document.documentElement.dataset.keyboardNav ?? null)).toBe('true')
    await settings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '网络', exact: true }).click()
    expect(await running.page.evaluate(() => document.documentElement.dataset.keyboardNav ?? null)).toBeNull()
    await expect(settings.getByRole('combobox', { name: '取流连接方式' })).toBeVisible()
    await running.page.screenshot({ path: '.runtime-cache/phase2-verify-network.png', animations: 'disabled' })

    // 3. Shortcut settings render structured keycaps and clear/add controls cleanly.
    await settings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '快捷键', exact: true }).click()
    await expect(settings.locator('.shortcut-chip')).toHaveCount(16)
    await expect(settings.locator('.shortcut-add').first()).toBeVisible()
    await running.page.screenshot({ path: '.runtime-cache/phase2-verify-shortcuts.png', animations: 'disabled' })
  } finally { await running.close() }
})
