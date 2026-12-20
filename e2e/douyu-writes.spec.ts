import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { connectDanmaku, installPilotPluginInUi, invoke, openDouyuDesk, openDouyuExTab, openPlayer, pilotPluginBuilt } from './helpers'
import { SETTINGS_KEY } from '../src/app/settings'

test('斗鱼发送与账号任务入口默认启用, 无实验性开关且忽略历史关闭记录', async ({}, testInfo) => {
  test.skip(!pilotPluginBuilt(), '需要先运行 npm run build:plugins')
  test.setTimeout(90_000)
  const running = await launchApplication('douyu-writes-default')
  try {
    await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: {
        setDouyuToolsFixture(): void
        setDouyuRoomFixture(mapping: Record<string, string>): void
      } }
      main.__streamSyncerTest!.setDouyuToolsFixture()
      main.__streamSyncerTest!.setDouyuRoomFixture({ '6657': '6979222' })
    })
    await openPlayer(running.page)
    // Simulate a legacy settings blob that previously had douyuWrites: false.
    await running.page.evaluate(key => {
      const stored = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
      localStorage.setItem(key, JSON.stringify({ ...stored, douyuWrites: false }))
    }, SETTINGS_KEY)
    await openPlayer(running.page)

    expect(await invoke(running.page, 'loginDouyuAccount', { id: 'default' })).toMatchObject({ ok: true })
    await connectDanmaku(running.page, '6657')
    await expect.poll(() => running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: { emitDanmaku(room: string, event: string, data: unknown): number } }
      return main.__streamSyncerTest!.emitDanmaku('6979222', 'state', { room: '6979222', state: 'connected' })
    })).toBe(1)
    await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: { emitDanmaku(room: string, event: string, data: unknown): number } }
      main.__streamSyncerTest!.emitDanmaku('6979222', 'danmaku', {
        id: 'writes-default', text: '默认开启验收', username: '离线观众', sender: { uid: '42', level: 8 },
        color: 0, level: 8, receivedAt: Date.now(), room: '6979222', system: false,
      })
    })

    const drawer = running.page.getByRole('complementary', { name: '弹幕' })
    const row = drawer.getByRole('log', { name: '弹幕列表' }).locator('.msg').filter({ hasText: '默认开启验收' })
    await expect(row).toBeVisible()
    await expect(drawer.getByRole('textbox', { name: '弹幕内容', exact: true })).toBeVisible()
    await expect(drawer.getByRole('note', { name: '斗鱼发弹幕提示' })).toHaveCount(0)
    await expect(row.getByRole('button', { name: /^\+1/ })).toBeVisible()
    await row.getByRole('button', { name: /^更多操作/ }).click()
    const menu = running.page.getByRole('dialog', { name: /^弹幕操作/ })
    await expect(menu.getByRole('button', { name: '收藏', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: '回复', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: '禁言', exact: true })).toBeVisible()
    await running.page.keyboard.press('Escape')

    const desk = await openDouyuDesk(running.page)
    await expect(desk.getByRole('tablist', { name: '斗鱼' })).toHaveCount(0)
    await expect(desk.getByRole('tab', { name: /^关注/ })).toHaveCount(0)
    await expect(desk.getByRole('tab', { name: /^实验性/ })).toHaveCount(0)
    await expect(desk.getByRole('group', { name: '斗鱼账号 默认账号', exact: true })).toBeVisible()
    await installPilotPluginInUi(running.page, running.application, 'package')
    const bagPane = await openDouyuExTab(running.page, '背包')
    await expect(bagPane.getByRole('region', { name: '赠送', exact: true })).toBeVisible()
    await running.page.screenshot({ path: testInfo.outputPath('douyu-writes-default.png'), fullPage: true })

    // Opening the default-enabled UI never dispatches a send by itself.
    const sent = await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: { getDouyuSentFixture(): unknown[] } }
      return main.__streamSyncerTest!.getDouyuSentFixture()
    })
    expect(sent).toEqual([])
  } finally { await running.close() }
})
