/**
 * Offline Electron E2E verification for the synchronized secondary preview popout window:
 * child window hardening (no independent preload bridge, blocked popups/navigation),
 * real viewport layout, live canvas mirroring, role swapping, source unload cleanup,
 * reload orphan prevention, and separation from the enhanced `/pip` window.
 *
 * Note: Same-origin `window.open` + React portal intentionally shares the trusted frontend
 * origin with the Player window; visible-window minimized/occluded decoding behavior without
 * global Chromium media-suspend switches is verified separately in manual visible-window runs.
 */

import { APP_ORIGIN, expect, test, visibleE2eWindows } from './electron'
import { FIXTURES, fixturesReady, invoke, loadBothFixtures, openPlayer, openSourcePanel, revealOverlay } from './helpers'

test.describe('独立副画面弹窗', () => {
  test.skip(!fixturesReady(), '需要 npm run fixtures 生成可丢弃的本地媒体样例')

  test('子窗无独立 preload、导航拦截、真实视口渲染、主副互换、卸载自动关闭、主窗刷新不留孤儿窗且与 /pip 隔离', async ({ page, electronApp }) => {
    await openPlayer(page)
    await loadBothFixtures(page)

    // Ensure commentary keeps audio ownership in main before popping out.
    const initialAudio = await page.evaluate(() => {
      const find = (role: string) => document.querySelector<HTMLVideoElement>(`video.media-element[data-role="${role}"]`)!
      return { officialMuted: find('official').muted, commentaryMuted: find('commentary').muted }
    })
    expect(initialAudio).toEqual({ officialMuted: true, commentaryMuted: false })

    // Open the secondary preview popout from the in-stage PreviewPip button.
    const popoutPromise = electronApp.waitForEvent('window')
    await page.locator('.pip').hover()
    await page.getByRole('button', { name: '弹出到独立窗口', exact: true }).click()
    const popout = await popoutPromise
    await popout.waitForURL(APP_ORIGIN + '/secondary-preview')

    // 1. Child window hardening: no independent preload/Node globals attached on child window, popups blocked.
    const security = await popout.evaluate(() => ({
      streamSyncer: typeof (window as unknown as Record<string, unknown>).streamSyncer,
      require: typeof (window as unknown as Record<string, unknown>).require,
      process: typeof (window as unknown as Record<string, unknown>).process,
      popupBlocked: window.open('https://example.invalid/', '_blank') === null,
    }))
    expect(security).toEqual({
      streamSyncer: 'undefined',
      require: 'undefined',
      process: 'undefined',
      popupBlocked: true,
    })

    // Verify Electron BrowserWindow hardening & non-blocking visibility state.
    const popoutState = await electronApp.evaluate(({ BrowserWindow }) => {
      const all = BrowserWindow.getAllWindows()
      const child = all.find(win => win.webContents.getURL().includes('/secondary-preview'))
      return {
        count: all.length,
        visible: child?.isVisible() ?? null,
        focused: child?.isFocused() ?? null,
        focusable: child?.isFocusable() ?? null,
      }
    })
    expect(popoutState.count).toBe(2)
    if (!visibleE2eWindows) {
      expect(popoutState).toMatchObject({ visible: false, focused: false, focusable: false })
    }

    // 2. Real layout, unified custom title bar & canvas rendering:
    //    #root must not push #secondary-popout-root off-screen, and windowed mode renders one custom titlebar (no stacked floating bar).
    await expect(popout.locator('#secondary-popout-root')).toBeVisible()
    await expect(popout.locator('.popout-titlebar')).toBeVisible()
    await expect(popout.locator('.popout-fs-bar')).toHaveCount(0)
    await expect(popout.locator('.popout-role')).toHaveText('解说')
    if (process.platform !== 'darwin') {
      await expect(popout.getByRole('button', { name: '最小化', exact: true })).toBeVisible()
      await expect(popout.getByRole('button', { name: '最大化', exact: true })).toBeVisible()
      await expect(popout.getByRole('button', { name: '关闭并收回主窗口', exact: true })).toBeVisible()
    }
    const sampleCanvas = () => popout.evaluate(() => {
      const root = document.getElementById('secondary-popout-root')
      const titlebar = document.querySelector<HTMLElement>('.popout-titlebar')
      const canvas = document.querySelector<HTMLCanvasElement>('.popout-canvas')
      if (!root || !titlebar || !canvas) return null
      const rootRect = root.getBoundingClientRect()
      const titlebarRect = titlebar.getBoundingClientRect()
      const canvasRect = canvas.getBoundingClientRect()
      const ctx = canvas.getContext('2d')
      let nonBlack = false
      let hash = 2166136261
      if (ctx && canvas.width > 0 && canvas.height > 0) {
        const sample = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        for (let i = 0; i < sample.length; i += 64) {
          const r = sample[i] ?? 0
          const g = sample[i + 1] ?? 0
          const b = sample[i + 2] ?? 0
          if (r > 2 || g > 2 || b > 2) nonBlack = true
          hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619)
        }
      }
      return {
        rootTop: Math.round(rootRect.top),
        rootHeight: Math.round(rootRect.height),
        titlebarHeight: Math.round(titlebarRect.height),
        canvasTop: Math.round(canvasRect.top),
        canvasWidth: canvas.width,
        canvasHeight: canvas.height,
        canvasVisible: canvasRect.width > 0 && canvasRect.height > 0 && canvasRect.top >= 32,
        nonBlack,
        hash,
      }
    })
    await expect.poll(sampleCanvas, { timeout: 15_000 }).toMatchObject({
      rootTop: 0,
      titlebarHeight: 32,
      canvasTop: 32,
      canvasVisible: true,
      nonBlack: true,
    })

    // Confirm persistent `.pip-parked` keeps the secondary `<video>` connected and never intercepts
    // pointer clicks (non-live `opacity: 0` on Windows to avoid dual-video half-Hz throttling;
    // `.is-live` with near-zero opacity on non-Windows).
    const parkedHitTest = await page.evaluate(() => {
      const parked = document.querySelector<HTMLElement>('.pip-parked')
      if (!parked) return null
      const style = getComputedStyle(parked)
      const topLeftHit = document.elementFromPoint(1, 1)
      const video = parked.querySelector<HTMLVideoElement>('video.media-element')
      return {
        hasLiveClass: parked.classList.contains('is-live'),
        hasConnectedVideo: Boolean(video && video.isConnected),
        pointerEvents: style.pointerEvents,
        opacity: Number.parseFloat(style.opacity),
        interceptsClick: topLeftHit !== null && parked.contains(topLeftHit),
      }
    })
    expect(parkedHitTest).toMatchObject({
      hasLiveClass: process.platform !== 'win32',
      hasConnectedVideo: true,
      pointerEvents: 'none',
      interceptsClick: false,
    })
    if (process.platform === 'win32') {
      expect(parkedHitTest!.opacity).toBe(0)
    } else {
      expect(parkedHitTest!.opacity).toBeGreaterThan(0)
      expect(parkedHitTest!.opacity).toBeLessThanOrEqual(0.01)
    }

    await page.evaluate(() => Promise.all(Array.from(document.querySelectorAll('video')).map(v => v.play().catch(() => {}))))
    const firstFrame = await sampleCanvas()
    await expect.poll(async () => (await sampleCanvas())?.hash, { timeout: 10_000 }).not.toBe(firstFrame?.hash)

    // 3. Swap roles directly from the custom title bar (no hover needed): main switches to commentary, popout mirrors official, audio stays untouched.
    await popout.getByRole('button', { name: '将解说切换为主画面', exact: true }).click()
    await expect(page.locator('.theater-main')).toHaveAttribute('data-role', 'commentary')
    await expect(popout.locator('.popout-role')).toHaveText('画面')
    const afterSwapAudio = await page.evaluate(() => {
      const find = (role: string) => document.querySelector<HTMLVideoElement>(`video.media-element[data-role="${role}"]`)!
      return { officialMuted: find('official').muted, commentaryMuted: find('commentary').muted }
    })
    expect(afterSwapAudio).toEqual({ officialMuted: true, commentaryMuted: false })

    // 4. Separation from /pip enhanced PiP window: opening & closing /pip never closes the secondary popout.
    expect(await invoke(page, 'resolve', { input: FIXTURES.commentary, role: 'commentary' }))
      .toMatchObject({ ok: true, value: { ok: true } })
    const pipPromise = electronApp.waitForEvent('window')
    expect(await invoke(page, 'openEnhancedPip', { id: 'commentary', options: { lowPower: false } }))
      .toMatchObject({ ok: true, value: { streamId: 'commentary' } })
    const pipPage = await pipPromise
    await pipPage.waitForURL(APP_ORIGIN + '/pip')
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(3)
    expect(await invoke(page, 'closeEnhancedPip', undefined)).toMatchObject({ ok: true, value: { phase: 'closed' } })
    await expect.poll(() => pipPage.isClosed()).toBe(true)
    expect(popout.isClosed()).toBe(false)
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2)

    // 4b. Verify renderer-initiated foreign navigation inside the popout is actively prevented by main.
    const blockedNav = electronApp.evaluate(({ BrowserWindow }) => new Promise<{ url: string; prevented: boolean }>((resolve) => {
      const child = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('/secondary-preview'))
      if (!child) { resolve({ url: '', prevented: false }); return }
      child.webContents.once('will-navigate', (event, url) => {
        resolve({ url, prevented: event.defaultPrevented })
      })
    }))
    await popout.evaluate(() => { window.location.assign('app://app/pip') })
    expect(await blockedNav).toEqual({ url: APP_ORIGIN + '/pip', prevented: true })
    expect(popout.url()).toBe(APP_ORIGIN + '/secondary-preview')

    // 5. Unloading the secondary source (now `official`) closes the popout cleanly.
    const officialPanel = await openSourcePanel(page, 'official')
    await officialPanel.getByRole('button', { name: '移除', exact: true }).click()
    await expect(officialPanel).toBeHidden()
    await expect.poll(() => popout.isClosed()).toBe(true)
    await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)

    // 6. Reloading the main window cleanly closes an open popout with zero orphan windows left behind.
    await loadBothFixtures(page)
    const popout2Promise = electronApp.waitForEvent('window')
    await revealOverlay(page)
    await page.locator('.pip').hover()
    await page.getByRole('button', { name: '弹出到独立窗口', exact: true }).click()
    const popout2 = await popout2Promise
    await popout2.waitForURL(APP_ORIGIN + '/secondary-preview')
    await expect(popout2.locator('#secondary-popout-root')).toBeVisible()

    await page.reload()
    await expect(page.locator('.studio')).toBeVisible()
    await expect.poll(() => popout2.isClosed()).toBe(true)
    await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
  })
})
