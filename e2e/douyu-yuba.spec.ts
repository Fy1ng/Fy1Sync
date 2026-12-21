import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { installPilotPluginInUi, invoke, openDouyuExTab, openDouyuTab, openPlayer, openTaskForm, pilotPluginBuilt, setCheckedByLabel } from './helpers'

test('本房间鱼吧签到与批量鱼吧签到入口区分, 房间任务通过受限 IPC 并在重启后保持暂停', async ({}, testInfo) => {
  test.skip(!pilotPluginBuilt(), '需要先运行 npm run build:plugins')
  test.setTimeout(90_000)
  const running = await launchApplication('douyu-yuba')
  try {
    await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: {
        setDouyuToolsFixture(): void
        setDouyuRoomFixture(mapping: Record<string, string>): void
      } }
      main.__streamSyncerTest!.setDouyuToolsFixture()
      main.__streamSyncerTest!.setDouyuRoomFixture({ '9999': '9999' })
    })
    await openPlayer(running.page)
    await installPilotPluginInUi(running.page, running.application, 'package')
    const accountsTools = await openDouyuTab(running.page, '账号')
    const account = accountsTools.getByRole('group', { name: '斗鱼账号 默认账号', exact: true })
    await expect(account.getByRole('button', { name: '登录鱼吧', exact: true })).toHaveCount(0)
    const tools = await openDouyuExTab(running.page, '房间与扩展')
    await tools.getByRole('button', { name: '登录鱼吧', exact: true }).click()
    await expect(tools).toContainText('鱼吧页面已关闭')
    const form = await openTaskForm(running.page, 'yuba-sign', '9999', true)
    await form.getByRole('button', { name: '仅添加', exact: true }).click()
    await expect(tools.getByText('已添加', { exact: true })).toBeVisible()
    const task = tools.getByRole('group', { name: '本房间鱼吧签到任务 9999 （默认账号）', exact: true })
    await expect(task).toHaveAttribute('data-status', 'paused')
    await setCheckedByLabel(tools.getByRole('region', { name: '任务房间 9999', exact: true }).getByRole('switch', { name: '离开该房间后继续', exact: true }))
    await task.getByRole('button', { name: '启动', exact: true }).click()
    await expect(task.getByText('已启动', { exact: true })).toBeVisible()
    await expect(tools.getByText('已启动', { exact: true })).toHaveCount(1)
    await expect(task).toContainText('离线鱼吧签到测试完成')
    const state = await invoke(running.page, 'getDouyuTasks', undefined)
    expect(state).toMatchObject({ ok: true, value: { tasks: [{ kind: 'yuba-sign', room: '9999', repeatMinutes: 1440, status: 'queued' }] } })
    if (!state.ok) throw new Error('Task snapshot unavailable')
    expect(state.value.tasks[0]?.nextRunAt).toBeGreaterThan(Date.now())

    const roomForm = await openTaskForm(running.page, 'room-sign', '9999', true)
    await roomForm.getByRole('button', { name: '仅添加', exact: true }).click()
    await expect(tools.getByRole('group', { name: '签到任务 9999 （默认账号）', exact: true })).toHaveAttribute('data-status', 'paused')
    await task.scrollIntoViewIfNeeded()
    await running.page.screenshot({ path: testInfo.outputPath('douyu-yuba-tasks.png'), fullPage: true })

    const batchTools = await openDouyuExTab(running.page, '批量任务')
    await batchTools.getByRole('button', { name: '新建批量任务', exact: true }).click()
    const batchForm = batchTools.getByRole('form', { name: '新建批量任务', exact: true })
    await batchForm.getByRole('combobox', { name: '批量任务类型', exact: true }).selectOption({ label: '批量鱼吧签到' })
    await expect(batchForm.getByRole('combobox', { name: '批量任务类型', exact: true })).toHaveValue('yuba-sign-all')
    await expect(batchForm.getByRole('radiogroup', { name: '目标范围', exact: true })
      .getByRole('radio', { name: '全部关注鱼吧', exact: true })).toBeChecked()
    await expect(batchForm.getByRole('button', { name: '添加并启动', exact: true })).toBeVisible()
    await expect(batchForm.getByRole('button', { name: '仅添加', exact: true })).toBeVisible()
    await setCheckedByLabel(batchForm.getByRole('radiogroup', { name: '目标范围', exact: true })
      .getByRole('radio', { name: '指定鱼吧', exact: true }))
    await expect(batchForm.getByRole('textbox', { name: '鱼吧 ID', exact: true })).toBeVisible()

    await running.restart()
    const restored = await invoke(running.page, 'getDouyuTasks', undefined)
    expect(restored).toMatchObject({ ok: true, value: { retainedRooms: ['9999'], tasks: [
      { kind: 'yuba-sign', status: 'paused', nextRunAt: null, lastRunAt: null },
      { kind: 'room-sign', status: 'paused', nextRunAt: null, lastRunAt: null },
    ] } })
  } finally { await running.close() }
})
