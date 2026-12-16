import { test, expect } from './electron'
import { connectDanmaku, disconnectDanmaku, invoke, openPlayer } from './helpers'

test('数字靓号显示原输入并经主进程解析连接实际弹幕房间', async ({ page, electronApp }) => {
  await electronApp.evaluate(() => {
    const main = globalThis as typeof globalThis & { __streamSyncerTest?: { setDouyuRoomFixture(mapping: Record<string, string | null>): void } }
    main.__streamSyncerTest!.setDouyuRoomFixture({ '6657': '6979222', '6979222': '6979222', '999999999999': null })
  })
  await openPlayer(page)
  expect(await invoke(page, 'resolveDouyuRoom', { input: '6657' })).toMatchObject({ ok: true, value: { ok: true, identity: { room: '6979222', inputRoom: '6657' } } })
  expect(await invoke(page, 'resolveDouyuRoom', { input: 'https://www.douyu.com/topic/x?rid=6657' })).toMatchObject({ ok: true, value: { ok: true, identity: { room: '6979222' } } })
  expect(await invoke(page, 'resolveDouyuRoom', { input: '999999999999' })).toMatchObject({ ok: true, value: { ok: false, failure: { code: 'room-not-found' } } })
  await connectDanmaku(page, '6657')
  await expect.poll(() => electronApp.evaluate(() => {
    const main = globalThis as typeof globalThis & { __streamSyncerTest?: { emitDanmaku(room: string, event: string, data: unknown): number } }
    return main.__streamSyncerTest!.emitDanmaku('6979222', 'state', { room: '6979222', state: 'connected' })
  })).toBe(1)
  await expect(page.locator('.drawer-title')).toHaveText('房间 6657')
  await page.locator('.drawer-room-trigger').click()
  const roomPanel = page.getByRole('dialog', { name: '弹幕房间', exact: true })
  await expect(roomPanel).toBeVisible()
  await expect(roomPanel).toContainText('房间 6657')
  await page.keyboard.press('Escape')
  // The browser closes a popover on its own task; opening the panel again while this one is
  // still on its way out found it "visible", skipped the click and then saw it disappear.
  await expect(roomPanel).toBeHidden()
  await disconnectDanmaku(page)
  // A commentary fixture remains loaded, so disconnecting keeps the chat drawer open in its idle room-switcher state while tearing down the 6979222 subscription.
  await expect(page.locator('.drawer-title')).toHaveText('弹幕')
  await expect(page.getByRole('log', { name: '弹幕列表' })).toContainText('载入直播间后显示弹幕')
  await expect.poll(() => electronApp.evaluate(() => {
    const main = globalThis as typeof globalThis & { __streamSyncerTest?: { emitDanmaku(room: string, event: string, data: unknown): number } }
    return main.__streamSyncerTest!.emitDanmaku('6979222', 'danmaku', { room: '6979222', text: 'DISCONNECTED_PROBE', username: 'probe', color: 0, platform: 'douyu' })
  })).toBe(0)
})
