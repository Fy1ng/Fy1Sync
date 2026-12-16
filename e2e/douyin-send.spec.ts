import { expect, test } from './electron'
import { connectDanmaku, fixturesReady, invoke, openPlayer } from './helpers'
import type { DouyinSendFixtureScenario } from '../electron/douyinMessageFixtures'

test.beforeEach(async () => { test.skip(!fixturesReady(), '需要本地合成媒体素材.') })
for (const scenario of ['accepted','challenge','unknown','logged-out','token-unavailable','http-forbidden','rate-limited'] as const) {
  test(`抖音手动 HTTP 发送经过真实 IPC 和本地签名, 离线场景 ${scenario}`, async ({ page, electronApp }) => {
    await electronApp.evaluate((_electron, selected: DouyinSendFixtureScenario) => {
      (globalThis as typeof globalThis & { __streamSyncerTest: { setDouyinSendFixture(value: DouyinSendFixtureScenario): void } }).__streamSyncerTest.setDouyinSendFixture(selected)
    }, scenario)
    await openPlayer(page)
    // A call without the current window's connected subscription is refused before HTTP.
    expect(await invoke(page,'sendDouyinMessage',{ room:'douyin:100',expectedUid:'12345',text:'不得发送' }))
      .toMatchObject({ ok:false,code:'room-not-subscribed' })
    await connectDanmaku(page,'douyin:100')
    const composer = page.getByRole('form',{ name:'抖音弹幕发送' })
    const input = composer.getByRole('textbox',{ name:'抖音弹幕内容' })
    const read = () => electronApp.evaluate(() =>
      (globalThis as typeof globalThis & { __streamSyncerTest: { getDouyinSendFixture(): { scenario: string; tokenRequests:number; sent:Array<{ room:string; text:string; signed:boolean }> } } })
        .__streamSyncerTest.getDouyinSendFixture())
    if (scenario === 'logged-out') {
      await expect(input).toBeDisabled()
      await expect(composer.getByRole('button',{ name:'登录抖音',exact:true })).toBeVisible()
      expect((await read()).sent).toEqual([])
      return
    }
    await expect(input).toBeEnabled()
    expect((await read()).tokenRequests).toBe(0)
    await input.fill('本地发送验证 + & 😀')
    await input.press('Enter')
    const notices = page.locator('.notice-center')
    const log = page.getByRole('log', { name: '弹幕列表' })
    if (scenario === 'token-unavailable') {
      await expect(notices.locator('.toast.is-warn')).toContainText('未发送弹幕，请检查网络后重试')
      await expect(log.getByText('本地发送验证 + & 😀', { exact: true })).toHaveCount(0)
      await expect(input).toHaveValue('本地发送验证 + & 😀')
      await expect(composer.getByRole('button',{ name:'重新登录抖音' })).toHaveCount(0)
      expect((await read()).sent).toEqual([])
      expect((await read()).tokenRequests).toBe(1)
      return
    }
    await expect.poll(async () => (await read()).sent.length).toBe(1)
    const report = await read()
    expect(report.tokenRequests).toBe(1)
    expect(report.sent).toEqual([{ room:'9000000000000000001',text:'本地发送验证 + & 😀',signed:true,ticketSigned:false,pageGuard:false }])
    if (scenario === 'accepted') {
      await expect(input).toHaveValue('')
      await expect(composer.getByText(/[1-5]s/)).toBeVisible()
      await expect(log.getByText('本地发送验证 + & 😀', { exact: true })).toHaveCount(1)
      await expect(notices.locator('.toast.is-warn, .toast.is-error')).toHaveCount(0)
    } else {
      const warn = notices.locator('.toast.is-warn')
      await expect(warn).toBeVisible()
      await expect(warn).toContainText(scenario === 'challenge' ? '官方直播间完成验证' : scenario === 'http-forbidden' ? '拒绝了此次发送' : scenario === 'rate-limited' ? '发送过于频繁' : '未能确认发送结果')
      await expect(log.getByText('本地发送验证 + & 😀', { exact: true })).toHaveCount(0)
      await expect(input).toHaveValue('本地发送验证 + & 😀')
    }
    await input.press('Enter')
    expect((await read()).sent).toHaveLength(1)
    await page.screenshot({ path:test.info().outputPath(`douyin-send-${scenario}.png`) })
  })
}
