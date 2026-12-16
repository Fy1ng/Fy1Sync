/** Strict offline Electron E2E tests for Huya plain-text danmaku sending (single-window & split-window /start -> /player). */
import { test as baseTest, expect, type ElectronApplication, type Page } from '@playwright/test'
import type { HuyaFixtureSentRecord, HuyaSendFixtureScenario } from '../electron/huyaMessageFixtures'
import { APP_ORIGIN, launchApplication } from './electron'
import { connectDanmaku, dismissOnboardingIfVisible, FIXTURES, fixturesReady, invoke, openPlayer } from './helpers'

interface HuyaFixtureSnapshot {
  enabled: boolean
  scenario: HuyaSendFixtureScenario
  identityReads: number
  roomPageReads: number
  sendCookieReads: number
  sendSocketOpens: number
  verifyRequests: number
  sent: HuyaFixtureSentRecord[]
}

const strictOfflineTest = baseTest.extend<{ electronApp: ElectronApplication; page: Page }>({
  electronApp: async ({}, use, testInfo) => {
    const running = await launchApplication(testInfo.title, { strictOffline: true })
    try {
      await use(running.application)
    } finally {
      await running.close()
    }
  },
  page: async ({ electronApp }, use) => {
    await use(await electronApp.firstWindow({ timeout: 30_000 }))
  },
})

async function setHuyaFixture(app: ElectronApplication, scenario: HuyaSendFixtureScenario): Promise<void> {
  await app.evaluate((_electron, selected: HuyaSendFixtureScenario) => {
    (globalThis as typeof globalThis & {
      __streamSyncerTest: { setHuyaSendFixture(value: HuyaSendFixtureScenario): void }
    }).__streamSyncerTest.setHuyaSendFixture(selected)
  }, scenario)
}

async function readHuyaFixture(app: ElectronApplication): Promise<HuyaFixtureSnapshot> {
  return app.evaluate(() =>
    (globalThis as typeof globalThis & {
      __streamSyncerTest: { getHuyaSendFixture(): HuyaFixtureSnapshot }
    }).__streamSyncerTest.getHuyaSendFixture())
}

strictOfflineTest.beforeEach(async () => {
  strictOfflineTest.skip(!fixturesReady(), '需要本地合成媒体素材.')
})

for (const scenario of [
  'accepted',
  'verify-cookie-failed',
  'bind-phone',
  'rate-limited',
  'platform-rejected',
  'room-locked',
  'missing-channel',
  'unverified-cookie',
  'unknown',
  'logged-out',
] as const) {
  strictOfflineTest(`虎牙 WebSocket 发弹幕经过真实 IPC 与协议连接（单窗），离线场景 ${scenario}`, async ({ page, electronApp }) => {
    await setHuyaFixture(electronApp, scenario)
    await openPlayer(page)

    // Unsubscribed call is refused at IPC before reaching sender/WS.
    expect(await invoke(page, 'sendHuyaMessage', { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '不得发送' }))
      .toMatchObject({ ok: false, code: 'room-not-subscribed' })

    // Connect Huya danmaku room via real IPC + HuyaRoomClient (cdnws + slice + onTv all offline).
    await connectDanmaku(page, 'huya:660000')

    const composer = page.getByRole('form', { name: '虎牙弹幕发送' })
    const input = composer.getByRole('textbox', { name: '虎牙弹幕内容' })

    if (scenario === 'logged-out') {
      await expect(input).toBeDisabled()
      await expect(composer.getByRole('button', { name: '登录虎牙', exact: true })).toBeVisible()
      expect((await readHuyaFixture(electronApp)).sent).toEqual([])
      return
    }

    if (scenario === 'unverified-cookie') {
      await expect(input).toBeDisabled()
      await expect(composer.getByRole('button', { name: '重新登录虎牙', exact: true })).toBeVisible()
      await expect(composer).toContainText('域名作用域')
      expect((await readHuyaFixture(electronApp)).sendSocketOpens).toBe(0)
      return
    }

    await expect(input).toBeEnabled()
    const beforeSend = await readHuyaFixture(electronApp)
    await input.fill('本地虎牙测试 😀')
    await input.press('Enter')

    const notices = page.locator('.notice-center')
    const status = notices.locator('.toast.is-warn')
    if (scenario === 'accepted') {
      await expect(input).toHaveValue('')
      await expect.poll(async () => (await readHuyaFixture(electronApp)).sent.length).toBe(1)
      await expect(notices.locator('.toast.is-warn, .toast.is-error')).toHaveCount(0)
    } else {
      await expect(status).toBeVisible()
    }
    if (scenario === 'room-locked' || scenario === 'missing-channel') {
      // Wait for post-rejection state() refresh to complete so we can distinguish its 1 cookie read from send()'s 0 reads.
      await expect.poll(async () => (await readHuyaFixture(electronApp)).identityReads).toBeGreaterThanOrEqual(beforeSend.identityReads + 2)
    }
    const report = await readHuyaFixture(electronApp)

    if (scenario === 'room-locked') {
      await expect(status).toContainText('房间已上锁')
      // send() increments identityReads (+1) with 0 sendCookieReads; each state() refresh increments both by +1.
      expect(report.sendCookieReads - beforeSend.sendCookieReads).toBe((report.identityReads - beforeSend.identityReads) - 1)
      expect(report.roomPageReads).toBe(beforeSend.roomPageReads + 1)
      expect(report.sendSocketOpens).toBe(0)
      expect(report.verifyRequests).toBe(0)
      expect(report.sent).toEqual([])
      await expect(input).toHaveValue('本地虎牙测试 😀')
      return
    }

    if (scenario === 'missing-channel') {
      await expect(status).toContainText('发送频道信息不完整')
      expect(report.sendCookieReads - beforeSend.sendCookieReads).toBe((report.identityReads - beforeSend.identityReads) - 1)
      expect(report.roomPageReads).toBe(beforeSend.roomPageReads + 1)
      expect(report.sendSocketOpens).toBe(0)
      expect(report.verifyRequests).toBe(0)
      expect(report.sent).toEqual([])
      await expect(input).toHaveValue('本地虎牙测试 😀')
      return
    }

    if (scenario === 'verify-cookie-failed') {
      await expect(status).toContainText('未确认登录')
      expect(report.verifyRequests).toBe(1)
      expect(report.sent).toEqual([])
      await expect(input).toHaveValue('本地虎牙测试 😀')
      return
    }

    expect(report.sent).toEqual([{
      room: '660000',
      text: '本地虎牙测试 😀',
      uid: '54321',
      topSid: '100001',
      subSid: '100002',
      presenterUid: '100003',
      requestId: 1,
      verifiedCookie: true,
    }])

    if (scenario === 'accepted') {
      await expect(status).toHaveCount(0)
      await expect(input).toHaveValue('')
      await expect(composer.getByText(/[1-5]s/)).toBeVisible()
      // 1) First wait until BOTH real-echo-only markers are rendered (non-optimistic chat row + 0xff6600 broadcast bullet color).
      const log = page.getByRole('log', { name: '弹幕列表' })
      const stageBullets = page.locator('.danmaku-stage .danmaku-item', { hasText: '本地虎牙测试 😀' })
      await expect(log.locator('.msg:not([data-optimistic])', { hasText: '本地虎牙测试 😀' })).toHaveCount(1)
      await expect(page.locator('.danmaku-stage .danmaku-item[style*="255, 102, 0"]', { hasText: '本地虎牙测试 😀' })).toHaveCount(1)
      // 2) Only AFTER real echo settlement is confirmed, assert total matching chat rows and floating bullets are EACH exactly 1.
      await expect(log.getByText('本地虎牙测试 😀', { exact: true })).toHaveCount(1)
      await expect(stageBullets).toHaveCount(1)
      await expect(stageBullets.first()).toHaveCSS('color', 'rgb(255, 102, 0)')
    } else {
      if (scenario === 'bind-phone') await expect(status).toContainText('绑定手机号')
      if (scenario === 'rate-limited') await expect(status).toContainText('过于频繁')
      if (scenario === 'platform-rejected') await expect(status).toContainText('未受理')
      if (scenario === 'unknown') await expect(status).toContainText('未能确认发送结果')
      await expect(input).toHaveValue('本地虎牙测试 😀')
    }

    // Immediate second submit during the 5s cooldown must not dispatch another WS send.
    await input.press('Enter')
    expect((await readHuyaFixture(electronApp)).sent).toHaveLength(1)
  })
}

baseTest('虎牙分窗（/start -> /player）动态 Player 授权、关闭中途中止与重开恢复（严格离线）', async () => {
  baseTest.skip(!fixturesReady(), '需要本地合成媒体素材.')
  const running = await launchApplication('huya-split-window', {
    strictOffline: true,
    windowMode: 'split',
    extraEnv: { STREAM_SYNC_WINDOW_TAG: '测试 · 虎牙发弹幕' },
  })
  try {
    const { application, page: startPage } = running
    await startPage.waitForURL(APP_ORIGIN + '/start', { timeout: 30_000 })
    await setHuyaFixture(application, 'accepted')

    // Start Menu window may read state, but is strictly forbidden from sendHuyaMessage.
    const startState = await invoke(startPage, 'getHuyaSendState', { refresh: true }) as { ok: boolean; value?: { canSend?: boolean; uid?: string; accountEpoch?: number } }
    expect(startState).toMatchObject({ ok: true, value: { canSend: true, uid: '54321' } })
    const epoch1 = startState.value!.accountEpoch!
    expect(await invoke(startPage, 'sendHuyaMessage', { room: 'huya:660000', expectedUid: '54321', expectedEpoch: epoch1, text: '开始菜单越权' }))
      .toMatchObject({ ok: false, code: 'forbidden' })

    const openSplitPlayer = async (): Promise<Page> => {
      await dismissOnboardingIfVisible(startPage)
      const playerPromise = application.waitForEvent('window')
      await startPage.getByRole('radio', { name: /^画面/ }).click()
      await dismissOnboardingIfVisible(startPage)
      await startPage.getByRole('textbox', { name: '直播间链接' }).fill(FIXTURES.official)
      await startPage.getByRole('button', { name: '添加', exact: true }).click()
      const playerPage = await playerPromise
      await playerPage.waitForURL(APP_ORIGIN + '/player', { timeout: 30_000 })
      await playerPage.waitForFunction(() => typeof window.streamSyncer?.invoke === 'function')
      return playerPage
    }

    // 1) First Player window connects huya:660000 and sends cleanly via dynamic Player IPC context.
    const player1 = await openSplitPlayer()
    await connectDanmaku(player1, 'huya:660000')
    const composer1 = player1.getByRole('form', { name: '虎牙弹幕发送' })
    const input1 = composer1.getByRole('textbox', { name: '虎牙弹幕内容' })
    await expect(input1).toBeEnabled()
    await input1.fill('分窗第一条')
    await input1.press('Enter')
    await expect(input1).toHaveValue('')
    await expect.poll(async () => (await readHuyaFixture(application)).sent.length).toBe(1)
    await expect(composer1.getByRole('status')).toHaveCount(0)

    // 2) Hold-after-verify: close Player window mid-flight -> aborts before sendMessage dispatches!
    await setHuyaFixture(application, 'hold-after-verify')
    const holdState = await invoke(player1, 'getHuyaSendState', { refresh: true }) as { ok: boolean; value?: { accountEpoch?: number; nextAllowedAt?: number | null } }
    // Global 5s send cooldown intentionally persists across account invalidations; wait for it to clear before testing mid-flight abort.
    const cooldownWaitMs = holdState.value?.nextAllowedAt ? Math.max(0, holdState.value.nextAllowedAt - Date.now() + 100) : 0
    if (cooldownWaitMs > 0) await player1.waitForTimeout(cooldownWaitMs)
    const pendingSend = invoke(player1, 'sendHuyaMessage', { room: 'huya:660000', expectedUid: '54321', expectedEpoch: holdState.value!.accountEpoch!, text: '关闭前中止' }).catch(() => null)
    await expect.poll(async () => (await readHuyaFixture(application)).verifyRequests).toBe(1)
    await player1.close()
    await application.evaluate(() => {
      (globalThis as typeof globalThis & { __streamSyncerTest: { releaseHuyaPendingVerify(): number } }).__streamSyncerTest.releaseHuyaPendingVerify()
    })
    await pendingSend
    expect((await readHuyaFixture(application)).sent).toEqual([])

    // 3) Reopen a fresh Player window from Start Menu -> dynamic registration succeeds cleanly!
    await setHuyaFixture(application, 'accepted')
    const player2 = await openSplitPlayer()
    await connectDanmaku(player2, 'huya:660000')
    const composer2 = player2.getByRole('form', { name: '虎牙弹幕发送' })
    const input2 = composer2.getByRole('textbox', { name: '虎牙弹幕内容' })
    await expect(input2).toBeEnabled()
    await input2.fill('重开窗口恢复发送')
    await input2.press('Enter')
    await expect(input2).toHaveValue('')
    await expect.poll(async () => (await readHuyaFixture(application)).sent.length).toBe(1)
    await expect(composer2.getByRole('status')).toHaveCount(0)
  } finally {
    await running.close()
  }
})
