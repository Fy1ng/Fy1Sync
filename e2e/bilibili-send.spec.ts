import { expect, test } from './electron'
import { connectDanmaku, fixturesReady, invoke, openPlayer } from './helpers'
import type { BilibiliFixtureSentRecord, BilibiliSendFixtureScenario } from '../electron/bilibiliMessageFixtures'

test.beforeEach(async () => { test.skip(!fixturesReady(), '需要本地合成媒体素材.') })

for (const scenario of [
  'accepted',
  'accepted-no-mode-info',
  'silent-filtered',
  'csrf-invalid',
  'rate-limited',
  'length-exceeded',
  'unknown',
  'logged-out',
  'missing-csrf',
  'limit-unavailable',
] as const) {
  test(`哔哩哔哩 HTTP 发弹幕经过真实 IPC 与协议连接, 离线场景 ${scenario}`, async ({ page, electronApp }) => {
    await electronApp.evaluate((_electron, selected: BilibiliSendFixtureScenario) => {
      (globalThis as typeof globalThis & {
        __streamSyncerTest: { setBilibiliSendFixture(value: BilibiliSendFixtureScenario): void }
      }).__streamSyncerTest.setBilibiliSendFixture(selected)
    }, scenario)

    await openPlayer(page)
    // A call without the current window's connected subscription is refused before HTTP.
    expect(await invoke(page, 'sendPlatformMessage', { room: 'bilibili:600001', expectedUid: '42001', text: '不得发送' }))
      .toMatchObject({ ok: false, code: 'room-not-subscribed' })

    // Short room id '6' resolves to canonical 'bilibili:600001' and completes binary op=7 -> op=8 handshake.
    await connectDanmaku(page, 'bilibili:6')

    const composer = page.getByRole('form', { name: '哔哩哔哩弹幕发送' })
    const input = composer.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    const read = () => electronApp.evaluate(() =>
      (globalThis as typeof globalThis & {
        __streamSyncerTest: {
          getBilibiliSendFixture(): { scenario: string; roomInfoRequests: number; sent: BilibiliFixtureSentRecord[] }
        }
      }).__streamSyncerTest.getBilibiliSendFixture())

    if (scenario === 'logged-out') {
      await expect(input).toBeDisabled()
      await expect(composer.getByRole('button', { name: '登录哔哩哔哩', exact: true })).toBeVisible()
      expect((await read()).sent).toEqual([])
      return
    }

    if (scenario === 'missing-csrf') {
      await expect(input).toBeDisabled()
      await expect(composer.getByRole('button', { name: '重新登录哔哩哔哩', exact: true })).toBeVisible()
      await expect(composer).toContainText('bili_jct')
      expect((await read()).sent).toEqual([])
      return
    }

    await expect(input).toBeEnabled()
    expect((await read()).roomInfoRequests).toBeGreaterThanOrEqual(1)

    await input.fill('本地B站测试 😀')
    await input.press('Enter')

    await expect.poll(async () => (await read()).sent.length).toBe(1)
    const report = await read()
    expect(report.sent).toEqual([{
      room: '600001',
      text: '本地B站测试 😀',
      csrf: 'synthetic-offline-csrf',
    }])

    const notices = page.locator('.notice-center')
    const log = page.getByRole('log', { name: '弹幕列表' })
    if (scenario === 'accepted' || scenario === 'accepted-no-mode-info' || scenario === 'limit-unavailable') {
      await expect(input).toHaveValue('')
      await expect(composer.getByText(/[1-5]s/)).toBeVisible()
      await expect(log.getByText('本地B站测试 😀', { exact: true })).toHaveCount(1)
      await expect(notices.locator('.toast.is-warn, .toast.is-error')).toHaveCount(0)
    } else {
      const warn = notices.locator('.toast.is-warn')
      await expect(warn).toBeVisible()
      if (scenario === 'silent-filtered') await expect(warn).toContainText('已被平台过滤')
      if (scenario === 'csrf-invalid') await expect(warn).toContainText('CSRF')
      if (scenario === 'rate-limited') await expect(warn).toContainText('频率过快')
      if (scenario === 'length-exceeded') await expect(warn).toContainText('字数限制')
      if (scenario === 'unknown') await expect(warn).toContainText('未能确认发送结果')
      await expect(log.getByText('本地B站测试 😀', { exact: true })).toHaveCount(0)
      await expect(input).toHaveValue('本地B站测试 😀')
    }

    // Immediate second submit during the 5s cooldown must not dispatch another request
    // (length-exceeded intentionally skips cooldown so users can edit and resend immediately).
    if (scenario !== 'length-exceeded') {
      await input.press('Enter')
      expect((await read()).sent).toHaveLength(1)
    }
  })
}

test('哔哩哔哩支持 +1 复读、整图表情排除与原生回复', async ({ page, electronApp }) => {
  await electronApp.evaluate(() => {
    (globalThis as typeof globalThis & {
      __streamSyncerTest: { setBilibiliSendFixture(value: BilibiliSendFixtureScenario): void }
    }).__streamSyncerTest.setBilibiliSendFixture('accepted')
  })

  await openPlayer(page)
  await connectDanmaku(page, 'bilibili:6')

  const composer = page.getByRole('form', { name: '哔哩哔哩弹幕发送' })
  const input = composer.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
  await expect(input).toBeEnabled()

  // Inject one regular DANMU_MSG (with uid + dmid) and one whole-image emote DANMU_MSG through the real binary op=5 path.
  await electronApp.evaluate(() => {
    const hook = (globalThis as typeof globalThis & {
      __streamSyncerTest: {
        emitBilibiliFixtureDanmaku(input: { uid: string; username: string; text: string; dmid: string; wholeImage?: boolean }): number
      }
    }).__streamSyncerTest
    hook.emitBilibiliFixtureDanmaku({ uid: '90001', username: '热心观众', text: '打得好啊', dmid: 'dmid_normal_01' })
    hook.emitBilibiliFixtureDanmaku({ uid: '90002', username: '表情观众', text: '点赞大图', dmid: 'dmid_img_02', wholeImage: true })
  })

  const drawer = page.getByRole('complementary', { name: '弹幕', exact: true })
  await expect(drawer.getByText('哔哩哔哩表情目录')).toHaveCount(0)
  await expect(composer.getByRole('button', { name: '选择表情', exact: true })).toBeVisible()
  await expect(drawer.getByText('打得好啊')).toBeVisible()
  await expect(drawer.getByText('表情观众')).toBeVisible()

  // Whole-image emote must not offer +1.
  await expect(drawer.getByRole('button', { name: '+1：点赞大图' })).toHaveCount(0)

  // Open row menu on regular message -> click "回复" -> send native reply with reply_mid & replay_dmid.
  await drawer.getByRole('button', { name: '更多操作：打得好啊' }).click()
  await page.getByRole('button', { name: '回复', exact: true }).click()
  await expect(composer).toContainText('回复 @热心观众')
  await input.fill('确实精彩')
  await input.press('Enter')

  const read = () => electronApp.evaluate(() =>
    (globalThis as typeof globalThis & {
      __streamSyncerTest: { getBilibiliSendFixture(): { sent: BilibiliFixtureSentRecord[] } }
    }).__streamSyncerTest.getBilibiliSendFixture())

  await expect.poll(async () => (await read()).sent.length).toBe(1)
  expect((await read()).sent[0]).toEqual({
    room: '600001',
    text: '确实精彩',
    csrf: 'synthetic-offline-csrf',
    replyMid: '90001',
    replyAttr: '0',
    replayDmid: 'dmid_normal_01',
  })
  await expect(composer).not.toContainText('回复 @热心观众')

  // Verify +1 button exists and becomes enabled again once the 5s cooldown clears.
  const plusOne = drawer.getByRole('button', { name: '+1：打得好啊' })
  await expect(plusOne).toBeDisabled()
  await expect(plusOne).toBeEnabled({ timeout: 8_000 })
  await plusOne.click()

  await expect.poll(async () => (await read()).sent.length).toBe(2)
  expect((await read()).sent[1]).toEqual({
    room: '600001',
    text: '打得好啊',
    csrf: 'synthetic-offline-csrf',
  })
})
