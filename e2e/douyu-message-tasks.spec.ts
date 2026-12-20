import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { installPilotPluginInUi, invoke, openDouyuExTab, openPlayer, openTaskForm, pilotPluginBuilt, setCheckedByLabel } from './helpers'
import type { DouyuMessageInput, DouyuTaskView } from '../server/douyu/types'

test('延迟循环发送按次数和颜色执行, 未知结果停止, 重启保留配置并暂停', async ({}, testInfo) => {
  test.skip(!pilotPluginBuilt(), '需要先运行 npm run build:plugins')
  test.setTimeout(90_000)
  const running = await launchApplication('douyu-message-tasks')
  const sent = () => running.application.evaluate(() => {
    const main = globalThis as typeof globalThis & { __streamSyncerTest?: { getDouyuSentFixture(): DouyuMessageInput[] } }
    return main.__streamSyncerTest!.getDouyuSentFixture()
  })
  const current = async (): Promise<DouyuTaskView | undefined> => {
    const state = await invoke(running.page, 'getDouyuTasks', undefined)
    if (!state.ok) throw new Error('Task state unavailable')
    return state.value.tasks[0]
  }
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
    await installPilotPluginInUi(running.page, running.application, 'package')
    expect(await invoke(running.page, 'loginDouyuAccount', { id: 'default' })).toMatchObject({ ok: true })
    const form = await openTaskForm(running.page, 'message-loop', '6657')
    const tools = await openDouyuExTab(running.page, '房间与扩展')
    await tools.getByLabel('发送内容', { exact: true }).fill('离线循环提醒 @/')
    await tools.getByLabel('发送间隔（秒）', { exact: true }).fill('1')
    await tools.getByLabel('启动延迟（秒）', { exact: true }).fill('1')
    await tools.getByLabel('发送次数', { exact: true }).fill('3')
    await setCheckedByLabel(tools.getByLabel('发送颜色 蓝', { exact: true }))
    await form.getByRole('button', { name: '仅添加', exact: true }).click()
    await expect(tools.getByText('已添加', { exact: true })).toBeVisible()
    const row = tools.getByRole('group', { name: '发送任务 6979222 （默认账号）', exact: true })
    await expect(row).toHaveAttribute('data-status', 'paused')
    expect(await current()).toMatchObject({ kind: 'message-loop', completedRuns: 0, lastRunAt: null,
      message: { text: '离线循环提醒 @/', colors: [0, 2], intervalSeconds: 1, initialDelaySeconds: 1, maxRuns: 3 } })
    expect(await sent()).toHaveLength(0)
    await setCheckedByLabel(tools.getByRole('region', { name: '任务房间 6979222', exact: true }).getByRole('switch', { name: '离开该房间后继续', exact: true }))
    await row.getByRole('button', { name: '启动', exact: true }).click()
    await expect(row.getByText('已启动', { exact: true })).toBeVisible()
    await expect(tools.getByText('已启动', { exact: true })).toHaveCount(1)
    await expect.poll(async () => (await current())?.status).toBe('succeeded')
    await expect(row).toContainText('已发送 3 / 3')
    expect((await sent()).map(value => ({ room: value.room, color: value.color, text: value.text }))).toEqual([
      { room: '6979222', color: 0, text: '离线循环提醒 @/' },
      { room: '6979222', color: 2, text: '离线循环提醒 @/' },
      { room: '6979222', color: 0, text: '离线循环提醒 @/' },
    ])
    expect((await current())?.nextRunAt).toBeNull()
    await running.page.waitForTimeout(1200)
    expect(await sent()).toHaveLength(3)
    await row.scrollIntoViewIfNeeded()
    await running.page.screenshot({ path: testInfo.outputPath('message-task-completed.png'), fullPage: true })

    await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: { setDouyuSendFixtureOutcome(value: 'waiting-user'): void } }
      main.__streamSyncerTest!.setDouyuSendFixtureOutcome('waiting-user')
    })
    await row.getByRole('button', { name: '启动', exact: true }).click()
    await expect.poll(async () => (await current())?.status).toBe('waiting-user')
    expect(await current()).toMatchObject({ completedRuns: 0, nextRunAt: null })
    await expect(row).toContainText('离线发送结果待核对')
    await running.page.waitForTimeout(1200)
    expect(await sent()).toHaveLength(4)

    await running.restart()
    expect(await current()).toMatchObject({ kind: 'message-loop', status: 'paused', completedRuns: 0, nextRunAt: null, lastRunAt: null,
      message: { text: '离线循环提醒 @/', colors: [0, 2], intervalSeconds: 1, initialDelaySeconds: 1, maxRuns: 3 } })
  } finally { await running.close() }
})
