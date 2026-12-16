/** Real Electron E2E verification for the decoupled Start Menu + Player dual-window lifecycle. */

import { mkdir, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { APP_ORIGIN, visibleE2eWindows } from './electron'
import { FIXTURES, fixturesReady, invoke, openSettings } from './helpers'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const testDataRoot = process.env.STREAM_SYNC_E2E_DATA_ROOT || path.join(projectRoot, 'e2e', '.data')

async function launchSplitApp(extraEnv: Record<string, string> = {}) {
  const dataDir = path.join(testDataRoot, 'split-' + randomUUID().slice(0, 10))
  await mkdir(dataDir, { recursive: true })
  const tempDir = path.join(dataDir, 'temp')
  await mkdir(tempDir)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value
  }
  Object.assign(env, {
    STREAM_SYNC_E2E: '1',
    STREAM_SYNC_E2E_VISIBLE: visibleE2eWindows ? '1' : '0',
    STREAM_SYNC_OFFLINE_E2E: '1',
    STREAM_SYNC_WINDOW_MODE: 'split',
    STREAM_SYNC_USER_DATA_DIR: path.join(dataDir, 'userData'),
    STREAM_SYNC_DATA_DIR: path.join(dataDir, 'data'),
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    ...extraEnv,
  })
  const application = await _electron.launch({
    args: [path.join(projectRoot, 'dist', 'electron', 'main.cjs'), '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    cwd: projectRoot,
    env,
    timeout: 30_000,
  })
  const startPage = await application.firstWindow({ timeout: 30_000 })
  await startPage.waitForURL(APP_ORIGIN + '/start', { timeout: 30_000 })
  await startPage.waitForFunction(() => typeof window.streamSyncer?.invoke === 'function')
  const skipOnboarding = startPage.getByRole('button', { name: '跳过引导', exact: true })
  if (await skipOnboarding.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await skipOnboarding.click()
    await expect(skipOnboarding).toBeHidden()
  }
  return {
    application,
    startPage,
    async close() {
      try {
        await application.close()
      } finally {
        if (path.dirname(path.resolve(dataDir)) === path.resolve(testDataRoot)) {
          await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
        }
      }
    },
  }
}

async function windowPaths(application: ElectronApplication): Promise<string[]> {
  return application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .filter(win => !win.isDestroyed())
      .map(win => new URL(win.webContents.getURL()).pathname)
      .sort(),
  )
}

test.describe('双窗口分离（开始菜单 + 播放画面）', () => {
  test('启动进入开始菜单，打开/关闭播放窗口释放拉流与画中画并保留开始菜单，支持测试标题标签', async () => {
    test.skip(!fixturesReady(), '需要 npm run fixtures 生成本地测试片源')
    const running = await launchSplitApp({ STREAM_SYNC_WINDOW_TAG: '测试 · 双窗' })
    try {
      const { application, startPage } = running
      expect(await windowPaths(application)).toEqual(['/start'])
      await expect(startPage.locator('.titlebar-name')).toHaveText('Fy1Sync')
      await expect(startPage.locator('.titlebar-tag')).toHaveText('测试 · 双窗')
      await expect(startPage.locator('.titlebar-detail')).toHaveText('开始菜单')
      await expect(startPage.getByRole('heading', { name: '添加直播间' })).toBeVisible()
      // Start Menu cannot directly create playback resources or open PiP windows.
      expect(await invoke(startPage, 'resolve', { input: FIXTURES.official, role: 'official' })).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await invoke(startPage, 'openEnhancedPip', { id: 'official' })).toMatchObject({ ok: false, code: 'forbidden' })

      // Submitting a fixture stream from Start Menu opens an independent Player Window.
      const playerPromise = application.waitForEvent('window')
      await startPage.getByRole('radio', { name: /^画面/ }).click()
      await startPage.getByRole('textbox', { name: '直播间链接' }).fill(FIXTURES.official)
      await startPage.getByRole('button', { name: '添加', exact: true }).click()

      const playerPage: Page = await playerPromise
      await playerPage.waitForURL(APP_ORIGIN + '/player', { timeout: 30_000 })
      await expect(playerPage.locator('.titlebar-tag')).toHaveText('测试 · 双窗')
      await expect(playerPage.locator('.titlebar-detail')).toHaveText('播放画面')
      await expect(playerPage.getByRole('dialog', { name: '添加直播间' })).toHaveCount(0)
      await expect(playerPage.getByRole('button', { name: '开始菜单', exact: true })).toBeVisible()
      await expect.poll(() =>
        playerPage.locator('video[data-role="official"]').evaluate(v => (v as HTMLVideoElement).readyState),
      { timeout: 20_000 }).toBeGreaterThanOrEqual(2)

      // Start Menu reflects live ready slot and exposes "切换到播放画面".
      await expect(startPage.getByRole('button', { name: '切换到播放画面' }).first()).toBeVisible()
      expect(await windowPaths(application)).toEqual(['/player', '/start'])

      // Register a main-process stream and open Enhanced PiP from Player Window.
      expect(await invoke(playerPage, 'resolve', { input: FIXTURES.official, role: 'official' })).toMatchObject({ ok: true, value: { ok: true } })
      const pipPromise = application.waitForEvent('window')
      expect(await invoke(playerPage, 'openEnhancedPip', { id: 'official', options: { lowPower: true } })).toMatchObject({ ok: true })
      const pipPage = await pipPromise
      await pipPage.waitForURL(APP_ORIGIN + '/pip', { timeout: 20_000 })
      await expect(pipPage.locator('.pip-page')).toHaveAttribute('data-phase', 'ready', { timeout: 20_000 })
      expect(await windowPaths(application)).toEqual(['/pip', '/player', '/start'])

      // PiP mutes Player Window only, never Start Menu.
      const audioStates = await application.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map(win => ({
          path: new URL(win.webContents.getURL()).pathname,
          muted: win.webContents.isAudioMuted(),
        })),
      )
      expect(audioStates.find(w => w.path === '/player')?.muted).toBe(true)
      expect(audioStates.find(w => w.path === '/start')?.muted).toBe(false)
      expect(audioStates.find(w => w.path === '/pip')?.muted).toBe(false)

      // Start an active GIF recording in Player Window to verify Player close aborts and clears capture jobs.
      expect(await invoke(playerPage, 'setCaptureEnabled', { enabled: true })).toMatchObject({ ok: true })
      expect(await invoke(playerPage, 'beginGifRecording', { fps: 2, seconds: 2, width: 320 })).toMatchObject({ ok: true, value: { phase: 'recording' } })

      // Closing Player Window stops streams, PiP, and GIF capture jobs while keeping Start Menu running!
      await application.evaluate(({ BrowserWindow }) => {
        const player = BrowserWindow.getAllWindows().find(win => new URL(win.webContents.getURL()).pathname === '/player')
        player?.close()
      })
      await expect.poll(() => playerPage.isClosed()).toBe(true)
      await expect.poll(() => pipPage.isClosed()).toBe(true)
      expect(startPage.isClosed()).toBe(false)
      expect(await windowPaths(application)).toEqual(['/start'])
      expect(await invoke(startPage, 'health', undefined)).toMatchObject({ ok: true, value: { ok: true } })
      await expect.poll(() => invoke(startPage, 'getEnhancedPip', undefined)).toMatchObject({ ok: true, value: { phase: 'closed' } })
      await expect.poll(() => invoke(startPage, 'getStreamPlayback', { id: 'official' })).toMatchObject({ ok: true, value: null })
      await expect.poll(() => invoke(startPage, 'getCaptureState', undefined)).toMatchObject({ ok: true, value: { recordings: [] } })
      await expect(startPage.getByRole('button', { name: '打开播放窗口', exact: true })).toBeVisible()

      // Reopening Player Window from Start Menu works cleanly again.
      const reopenedPromise = application.waitForEvent('window')
      await startPage.getByRole('button', { name: '打开播放窗口', exact: true }).click()
      const reopenedPlayer = await reopenedPromise
      await reopenedPlayer.waitForURL(APP_ORIGIN + '/player', { timeout: 20_000 })
      expect(await windowPaths(application)).toEqual(['/player', '/start'])

      // Closing Start Menu while Player is open keeps Player alive; clicking 开始菜单 reopens Start Menu.
      await application.evaluate(({ BrowserWindow }) => {
        const start = BrowserWindow.getAllWindows().find(win => new URL(win.webContents.getURL()).pathname === '/start')
        start?.close()
      })
      await expect.poll(() => startPage.isClosed()).toBe(true)
      expect(reopenedPlayer.isClosed()).toBe(false)
      expect(await windowPaths(application)).toEqual(['/player'])

      const restartedMenuPromise = application.waitForEvent('window')
      await reopenedPlayer.getByRole('button', { name: '开始菜单', exact: true }).click()
      const restartedMenu = await restartedMenuPromise
      await restartedMenu.waitForURL(APP_ORIGIN + '/start', { timeout: 20_000 })
      expect(await windowPaths(application)).toEqual(['/player', '/start'])
    } finally {
      await running.close()
    }
  })

  test('两窗同时编辑网络设置，自动保存后跨窗同步且保留另一窗未失焦的输入', async () => {
    const running = await launchSplitApp()
    try {
      const { application, startPage } = running
      const playerPromise = application.waitForEvent('window')
      await startPage.getByRole('button', { name: '打开播放窗口', exact: true }).click()
      const playerPage = await playerPromise
      await playerPage.waitForURL(APP_ORIGIN + '/player')
      await startPage.getByRole('button', { name: '设置', exact: true }).click()
      const start = startPage.getByRole('dialog', { name: '设置', exact: true })
      await start.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '网络', exact: true }).click()
      const player = await openSettings(playerPage, '网络')

      // 播放窗切到「为 YouTube / Twitch 单独指定代理」，开始菜单实时同步，再在播放窗输入未失焦的草稿
      await player.getByRole('combobox', { name: '取流连接方式' }).selectOption('platform-proxy')
      await expect(start.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('platform-proxy')
      const playerYt = player.getByRole('textbox', { name: 'YouTube 专用代理地址' })
      await playerYt.fill('http://127.0.0.1:17891')

      // 开始菜单切换开关自动保存，播放窗实时同步开关状态，同时保留尚未提交的 YouTube 代理输入
      await expect(start.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).toBeChecked()
      await start.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ }).locator('..').click()
      await expect(player.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).not.toBeChecked()
      await expect(playerYt).toHaveValue('http://127.0.0.1:17891')

      // 播放窗按回车提交 YouTube 代理，开始菜单同步显示
      await playerYt.press('Enter')
      await expect(start.getByRole('textbox', { name: 'YouTube 专用代理地址' })).toHaveValue('http://127.0.0.1:17891')
      expect(await invoke(startPage, 'getNetworkPreferences', undefined)).toMatchObject({
        ok: true,
        value: { media: { platformProxyEnabled: true, twitchDirectSegments: false, youtubeProxyUrl: 'http://127.0.0.1:17891' } },
      })
    } finally {
      await running.close()
    }
  })

  test('开始菜单内触发内嵌登录卡片仅挂载在开始菜单窗口内且可正常关闭', async () => {
    const running = await launchSplitApp()
    try {
      const { application, startPage } = running
      await application.evaluate(() => {
        const hook = (globalThis as typeof globalThis & { __streamSyncerTest?: { setEmbeddedLoginFixture(): void } }).__streamSyncerTest
        hook?.setEmbeddedLoginFixture()
      })
      await startPage.getByRole('button', { name: '设置', exact: true }).click()
      const settings = startPage.getByRole('dialog', { name: '设置', exact: true })
      await settings.getByRole('tab', { name: '账号', exact: true }).click()
      await settings.getByRole('tab', { name: '哔哩哔哩', exact: true }).click()
      const account = settings.getByRole('region', { name: '哔哩哔哩账号', exact: true })
      await account.getByRole('button', { name: '登录', exact: true }).click()

      const loginDialog = startPage.getByRole('dialog', { name: '哔哩哔哩登录', exact: true })
      await expect(loginDialog).toBeVisible()
      await expect.poll(async () => {
        const state = await invoke(startPage, 'getEmbeddedLogin', undefined)
        return state.ok && state.value?.platform === 'bilibili' && state.value.phase === 'ready'
      }).toBe(true)

      await loginDialog.getByRole('button', { name: '关闭哔哩哔哩登录', exact: true }).click()
      await expect(loginDialog).toBeHidden()
      expect(await invoke(startPage, 'getEmbeddedLogin', undefined)).toEqual({ ok: true, value: null })
    } finally {
      await running.close()
    }
  })
})
