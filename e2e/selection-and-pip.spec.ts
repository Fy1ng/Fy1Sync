import { test } from '@playwright/test'
import { APP_ORIGIN, expect, launchApplication } from './electron'
import { connectDanmaku, openPlayer, setPlaying } from './helpers'
import { DEFAULT_DANMAKU_PREFERENCES } from '../src/core/danmakuProcessing'

test('主界面应用全局禁选、白名单真实选区、深色原生主题并保持剪贴板只写不读', async () => {
  const running = await launchApplication('selection-policy-and-dark-theme')
  try {
    const themeSource = await running.application.evaluate(({ nativeTheme }) => nativeTheme.themeSource)
    expect(themeSource).toBe('dark')

    await openPlayer(running.page)
    await connectDanmaku(running.page)
    await setPlaying(running.page, false)

    await expect.poll(() => running.application.evaluate(() =>
      (globalThis as typeof globalThis & { __streamSyncerTest: { emitDanmaku(room: string, event: string, data: unknown): number } })
        .__streamSyncerTest.emitDanmaku('288016', 'state', { room: '288016', state: 'connected' }))).toBe(1)
    await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest: { emitDanmaku(room: string, event: string, data: unknown): number } }
      main.__streamSyncerTest.emitDanmaku('288016', 'danmaku', {
        id: 'sel-1', room: '288016', text: '可复制弹幕测试文本', username: '测试观众', color: 0, level: 1, receivedAt: Date.now(), system: false,
      })
    })

    const msgText = running.page.locator('.drawer .msg-text', { hasText: '可复制弹幕测试文本' })
    await expect(msgText).toBeVisible()

    const styles = await running.page.evaluate(() => {
      const titleName = document.querySelector('.titlebar-name')!
      const msg = document.querySelector('.drawer .msg-text')!
      const moreBtn = document.querySelector('.drawer .msg-more')!
      return {
        body: getComputedStyle(document.body).userSelect,
        titleName: getComputedStyle(titleName).userSelect,
        msgText: getComputedStyle(msg).userSelect,
        moreBtn: getComputedStyle(moreBtn).userSelect,
      }
    })
    expect(styles).toEqual({
      body: 'none',
      titleName: 'none',
      msgText: 'text',
      moreBtn: 'none',
    })

    // Dragging across non-selectable chrome produces no selection.
    const titleBox = (await running.page.locator('.titlebar-name').boundingBox())!
    await running.page.mouse.move(titleBox.x + 2, titleBox.y + titleBox.height / 2)
    await running.page.mouse.down()
    await running.page.mouse.move(titleBox.x + titleBox.width - 2, titleBox.y + titleBox.height / 2)
    await running.page.mouse.up()
    expect(await running.page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')

    // Dragging across whitelisted chat drawer danmaku text creates a real selection.
    const msgBox = (await msgText.boundingBox())!
    await running.page.mouse.move(msgBox.x + 2, msgBox.y + msgBox.height / 2)
    await running.page.mouse.down()
    await running.page.mouse.move(msgBox.x + Math.min(msgBox.width - 2, 160), msgBox.y + msgBox.height / 2)
    await running.page.mouse.up()
    expect(await running.page.evaluate(() => (window.getSelection()?.toString() ?? '').trim())).toContain('可复制弹幕')

    // Entering HTML fullscreen must preserve user-select: none on the fullscreen root and scrolling stage danmaku
    // (overriding Chromium's UA `:fullscreen { user-select: text; }` rule).
    await running.page.evaluate(() => window.getSelection()?.removeAllRanges())
    await running.page.keyboard.press('f')
    await expect.poll(() => running.page.evaluate(() => document.fullscreenElement?.classList.contains('studio') ?? false)).toBe(true)

    await running.application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest: { emitDanmaku(room: string, event: string, data: unknown): number } }
      main.__streamSyncerTest.emitDanmaku('288016', 'danmaku', {
        id: 'sel-fs-1', room: '288016', text: '全屏飘屏禁选测试弹幕', username: '全屏观众', color: 0, level: 1, receivedAt: Date.now(), system: false,
      })
    })
    const stageItem = running.page.locator('.danmaku-stage .danmaku-item', { hasText: '全屏飘屏禁选测试弹幕' })
    await expect(stageItem).toBeVisible()
    await stageItem.hover({ force: true })
    const hoverMenu = running.page.getByRole('toolbar', { name: '弹幕操作：全屏飘屏禁选测试弹幕', exact: true })
    await expect(hoverMenu).toBeVisible()

    const fsStyles = await stageItem.evaluate((item) => {
      const fsEl = document.fullscreenElement!
      const menuUser = document.querySelector('.dm-menu-user')!
      return {
        fullscreenRoot: getComputedStyle(fsEl).userSelect,
        stageItem: getComputedStyle(item).userSelect,
        menuUser: getComputedStyle(menuUser).userSelect,
      }
    })
    expect(fsStyles).toEqual({
      fullscreenRoot: 'none',
      stageItem: 'none',
      menuUser: 'none',
    })

    const stageBox = (await stageItem.boundingBox())!
    await running.page.mouse.move(stageBox.x + 4, stageBox.y + stageBox.height / 2)
    await running.page.mouse.down()
    await running.page.mouse.move(stageBox.x + Math.min(stageBox.width - 4, 180), stageBox.y + stageBox.height / 2, { steps: 6 })
    await running.page.mouse.up()
    expect(await running.page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')

    await running.page.keyboard.press('f')
    await expect.poll(() => running.page.evaluate(() => document.fullscreenElement === null)).toBe(true)

    // Verify About version facts are selectable while labels stay non-selectable.
    await running.page.locator('.drawer').getByRole('button', { name: '设置', exact: true }).click()
    const settings = running.page.getByRole('dialog', { name: '设置', exact: true })
    await expect(settings).toBeVisible()
    await settings.getByRole('tab', { name: '通用', exact: true }).click()
    await settings.getByRole('tab', { name: '关于与维护', exact: true }).click()
    await expect(settings.locator('.about-version-facts dd').first()).toBeVisible()
    const aboutSelect = await settings.evaluate(root => ({
      dialog: getComputedStyle(root).userSelect,
      dt: getComputedStyle(root.querySelector('.about-version-facts dt')!).userSelect,
      dd: getComputedStyle(root.querySelector('.about-version-facts dd')!).userSelect,
    }))
    expect(aboutSelect).toEqual({ dialog: 'none', dt: 'none', dd: 'text' })

    const dtBox = (await settings.locator('.about-version-facts dt').first().boundingBox())!
    await running.page.evaluate(() => window.getSelection()?.removeAllRanges())
    await running.page.mouse.move(dtBox.x + 2, dtBox.y + dtBox.height / 2)
    await running.page.mouse.down()
    await running.page.mouse.move(dtBox.x + dtBox.width - 2, dtBox.y + dtBox.height / 2)
    await running.page.mouse.up()
    expect(await running.page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')

    const ddBox = (await settings.locator('.about-version-facts dd').first().boundingBox())!
    await running.page.mouse.move(ddBox.x + 2, ddBox.y + ddBox.height / 2)
    await running.page.mouse.down()
    await running.page.mouse.move(ddBox.x + Math.min(ddBox.width - 2, 120), ddBox.y + ddBox.height / 2)
    await running.page.mouse.up()
    expect(await running.page.evaluate(() => (window.getSelection()?.toString() ?? '').trim().length)).toBeGreaterThan(0)

    const clipboardCheck = await running.page.evaluate(async () => {
      const hasRead = typeof navigator.clipboard?.readText === 'function'
      const hasWrite = typeof navigator.clipboard?.writeText === 'function'
      const readPerm = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName }).then(
        status => status.state,
        () => 'unsupported',
      )
      const writePerm = await navigator.permissions.query({ name: 'clipboard-write' as PermissionName }).then(
        status => status.state,
        () => 'unsupported',
      )
      let readOutcome: { ok: boolean; name?: string }
      try {
        await navigator.clipboard.readText()
        readOutcome = { ok: true }
      } catch (error) {
        readOutcome = { ok: false, name: error instanceof Error ? error.name : undefined }
      }
      return { hasRead, hasWrite, readPerm, writePerm, readOutcome }
    })
    expect(clipboardCheck.hasRead).toBe(true)
    expect(clipboardCheck.hasWrite).toBe(true)
    expect(clipboardCheck.readPerm).toBe('denied')
    expect(clipboardCheck.writePerm).toBe('granted')
    expect(clipboardCheck.readOutcome).toEqual({ ok: false, name: 'NotAllowedError' })
  } finally {
    await running.close()
  }
})

type PipScenario =
  | 'dual-diagnostics'
  | 'blocked-with-diagnostic'
  | 'opening-blocked-no-diagnostics'
  | 'idle-ready'

test('PiP 最小 240x105 内容区下双诊断、无诊断溢出禁发提示与空闲穿透均正确工作', async () => {
  const running = await launchApplication('pip-240x105-diagnostics-layout')
  try {
    const openTestPip = async (scenario: PipScenario) => {
      const nextWindow = running.application.waitForEvent('window')
      await running.application.evaluate(({ BrowserWindow }) => {
        const win = new BrowserWindow({
          show: false,
          useContentSize: true,
          width: 240,
          height: 105,
          minWidth: 240,
          minHeight: 105,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            offscreen: true,
          },
        })
        win.webContents.setFrameRate(60)
        win.webContents.startPainting()
        void win.loadURL('about:blank')
      })
      const pipPage = await nextWindow
      await pipPage.setViewportSize({ width: 240, height: 105 })

      await pipPage.addInitScript(({ mode, defaultPrefs }) => {
        const blocked = mode === 'blocked-with-diagnostic' || mode === 'opening-blocked-no-diagnostics'
        const sendContext = blocked
          ? { accountId: null, room: '9999', canAttempt: false }
          : { accountId: 'acc-1', room: '9999', canAttempt: true }
        const phase = mode === 'opening-blocked-no-diagnostics' ? 'opening' : 'ready'
        const state = {
          phase,
          streamId: 'official',
          source: {
            platform: 'douyu',
            url: '/test-sources/official.mp4',
            kind: 'progressive',
            label: '测试',
            channel: 'x',
            requiresProxy: false,
            sourceRoom: '9999',
          },
          options: { lowPower: true, recoverStalls: true, width: 240, height: 105 },
          audioOwner: 'pip',
          recoveryRevision: 0,
          recoveryAttempts: 0,
          message: mode === 'opening-blocked-no-diagnostics' ? '正在载入画面' : null,
          sendContext,
        }
        const failPrefs = mode === 'dual-diagnostics' || mode === 'blocked-with-diagnostic'
        ;(window as unknown as { streamSyncer: unknown }).streamSyncer = {
          platform: 'win32',
          async invoke(method: string) {
            if (method === 'getEnhancedPip') return { ok: true, value: state }
            if (method === 'reportEnhancedPip') return { ok: true, value: state }
            if (method === 'getDanmakuFeatures') {
              if (!failPrefs) {
                return {
                  ok: true,
                  value: { preferences: defaultPrefs },
                }
              }
              return {
                ok: false,
                code: 'PIP_PREF_503',
                message: '弹幕设置读取失败',
                detail: {
                  status: 503,
                  source: 'danmaku-prefs',
                  trace: 'pref-diag-trace-001',
                  lines: Array.from({ length: 24 }, (_, idx) => `diagnostic-line-${idx + 1}-detail-payload`),
                },
              }
            }
            if (method === 'activateDouyuRoom') return { ok: true, value: { room: '9999' } }
            if (method === 'sendComposedDouyuMessage') {
              return {
                ok: false,
                code: 'PIP_SEND_502',
                message: '发送失败，请重试',
                detail: {
                  status: 502,
                  source: 'send-bar',
                  trace: 'send-diag-trace-002',
                  lines: Array.from({ length: 16 }, (_, idx) => `send-error-line-${idx + 1}`),
                },
              }
            }
            return { ok: true, value: state }
          },
          subscribeDanmaku(_room: string, listener: (event: { event: string; data: unknown }) => void) {
            setTimeout(() => {
              listener({ event: 'state', data: { room: '9999', state: 'connected' } })
            }, 0)
            return () => {}
          },
          subscribeBuffer: () => () => {},
          subscribeWindowState: () => () => {},
          subscribeDouyuAccounts: () => () => {},
          subscribeDouyuTasks: () => () => {},
          subscribeFeatures: () => () => {},
          subscribeEmbeddedLogin: () => () => {},
        }
      }, { mode: scenario, defaultPrefs: DEFAULT_DANMAKU_PREFERENCES })

      await pipPage.goto(APP_ORIGIN + '/pip')
      const expectedPhase = scenario === 'opening-blocked-no-diagnostics' ? 'opening' : 'ready'
      await expect(pipPage.locator('.pip-page')).toHaveAttribute('data-phase', expectedPhase)
      return pipPage
    }

    const dragSelectVisibleCode = async (page: Awaited<ReturnType<typeof openTestPip>>) => {
      const target = await page.evaluate(() => {
        const scroll = document.querySelector('.pip-scroll-region')!
        const code = document.querySelector('.error-details-code')!
        const textNode = code.firstChild!
        const full = textNode.textContent ?? ''
        const token = 'PIP_PREF_503'
        const idx = full.indexOf(token)
        if (idx < 0) throw new Error('Diagnostic token missing in .error-details-code')
        const probe = document.createRange()
        probe.setStart(textNode, idx)
        probe.setEnd(textNode, idx + token.length)
        const initialRect = probe.getBoundingClientRect()
        const scrollRect = scroll.getBoundingClientRect()
        // Scroll the token line cleanly into the center of .pip-scroll-region.
        scroll.scrollTop += (initialRect.top + initialRect.height / 2) - (scrollRect.top + scrollRect.height / 2)
        const tokenRect = probe.getBoundingClientRect()
        const y = tokenRect.top + tokenRect.height / 2
        const startX = Math.max(scrollRect.left + 2, tokenRect.left - 2)
        const endX = Math.min(scrollRect.right - 14, tokenRect.right + 2)
        window.getSelection()?.removeAllRanges()
        const hit = document.elementFromPoint(startX + 4, y)
        return { y, startX, endX, hitCode: Boolean(hit?.closest('.error-details-code')) }
      })
      expect(target.hitCode).toBe(true)
      await page.mouse.move(target.startX, target.y)
      await page.mouse.down()
      await page.mouse.move(target.endX, target.y, { steps: 6 })
      await page.mouse.up()
      return page.evaluate(() => (window.getSelection()?.toString() ?? '').trim())
    }

    // Scenario A: expand long preference diagnostic first, then send and verify outcome scrolls into view automatically,
    // then expand both diagnostics simultaneously at 240x105 (single scroll layer).
    const dualPage = await openTestPip('dual-diagnostics')
    try {
      const input = dualPage.getByLabel('发送弹幕', { exact: true })
      const sendBtn = dualPage.getByRole('button', { name: '发送', exact: true })
      const muteBtn = dualPage.getByRole('button', { name: '静音', exact: true })
      const toggles = dualPage.getByRole('button', { name: '查看原始错误', exact: true })

      // Expand the long preference diagnostic first and reset scroll to top before sending.
      await expect(toggles).toHaveCount(1)
      await toggles.first().click()
      await expect(dualPage.locator('.error-details-code')).toHaveCount(1)
      await dualPage.evaluate(() => { document.querySelector('.pip-scroll-region')!.scrollTop = 0 })

      await input.fill('测试弹幕')
      await sendBtn.click()
      await expect(dualPage.locator('.pip-outcome')).toBeVisible()

      // Send outcome must automatically scroll into .pip-scroll-region's visible viewport even under a long expanded diagnostic.
      await expect.poll(() => dualPage.evaluate(() => {
        const scroll = document.querySelector('.pip-scroll-region')!
        const scrollRect = scroll.getBoundingClientRect()
        const outcomeRect = document.querySelector('.pip-outcome')!.getBoundingClientRect()
        return scroll.scrollTop > 0 && outcomeRect.top >= scrollRect.top - 1 && outcomeRect.bottom <= scrollRect.bottom + 1
      })).toBe(true)

      await expect(toggles).toHaveCount(1)
      await toggles.first().click()
      await expect(dualPage.locator('.error-details-code')).toHaveCount(2)

      // Real mouse wheel over .pip-scroll-region scrolls the single scroll layer from top.
      const scrollBox = (await dualPage.locator('.pip-scroll-region').boundingBox())!
      await dualPage.evaluate(() => { document.querySelector('.pip-scroll-region')!.scrollTop = 0 })
      await dualPage.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2)
      await dualPage.mouse.wheel(0, 140)
      await expect.poll(() => dualPage.evaluate(() => document.querySelector('.pip-scroll-region')!.scrollTop)).toBeGreaterThan(0)

      // Real mouse drag selects diagnostic text inside .error-details-code.
      const dragged = await dragSelectVisibleCode(dualPage)
      expect(dragged.length).toBeGreaterThan(0)

      const layout = await dualPage.evaluate(() => {
        const controls = document.querySelector('.pip-controls')!.getBoundingClientRect()
        const scroll = document.querySelector('.pip-scroll-region')!
        const scrollRect = scroll.getBoundingClientRect()
        const footer = document.querySelector('.pip-send-footer')!.getBoundingClientRect()
        const sendRow = document.querySelector('.pip-send-row')!.getBoundingClientRect()
        const mute = document.querySelector('button[aria-label="静音"]')!.getBoundingClientRect()
        const send = document.querySelector('.pip-send-btn')!.getBoundingClientRect()
        const hitMute = document.elementFromPoint(mute.left + mute.width / 2, mute.top + mute.height / 2)
        const hitSend = document.elementFromPoint(send.left + send.width / 2, send.top + send.height / 2)
        const codes = [...document.querySelectorAll('.error-details-code')].map(node => ({
          maxHeight: getComputedStyle(node).maxHeight,
          overflowY: getComputedStyle(node).overflowY,
          userSelect: getComputedStyle(node).userSelect,
          nestedScroll: node.scrollHeight > node.clientHeight + 1,
        }))
        return {
          controlsBottom: controls.bottom,
          scrollTopEdge: scrollRect.top,
          scrollBottomEdge: scrollRect.bottom,
          scrollClientHeight: scroll.clientHeight,
          scrollHeight: scroll.scrollHeight,
          footerTop: footer.top,
          footerBottom: footer.bottom,
          sendRowBottom: sendRow.bottom,
          muteClickable: Boolean(hitMute?.closest('button[aria-label="静音"]')),
          sendClickable: Boolean(hitSend?.closest('.pip-send-btn')),
          codes,
          btnUserSelect: getComputedStyle(document.querySelector('button[aria-label="静音"]')!).userSelect,
        }
      })

      expect(layout.controlsBottom).toBeLessThanOrEqual(layout.scrollTopEdge + 0.5)
      expect(layout.scrollBottomEdge).toBeLessThanOrEqual(layout.footerTop + 0.5)
      expect(layout.footerBottom).toBeLessThanOrEqual(105.5)
      expect(layout.sendRowBottom).toBeLessThanOrEqual(105.5)
      expect(layout.scrollClientHeight).toBeGreaterThan(0)
      expect(layout.scrollHeight).toBeGreaterThan(layout.scrollClientHeight)
      expect(layout.muteClickable).toBe(true)
      expect(layout.sendClickable).toBe(true)
      expect(layout.btnUserSelect).toBe('none')
      expect(layout.codes).toEqual([
        { maxHeight: 'none', overflowY: 'visible', userSelect: 'text', nestedScroll: false },
        { maxHeight: 'none', overflowY: 'visible', userSelect: 'text', nestedScroll: false },
      ])

      // Real clicks on both top controls and bottom send bar succeed while both diagnostics are expanded.
      await muteBtn.click()
      await expect(dualPage.getByRole('button', { name: '取消静音', exact: true })).toHaveAttribute('aria-pressed', 'true')
      await sendBtn.click()
      await expect(input).toHaveValue('测试弹幕')
    } finally {
      await dualPage.close()
    }

    // Scenario B: blocked send hint (.pip-send-block) + expanded status diagnostic at 240x105.
    const blockedPage = await openTestPip('blocked-with-diagnostic')
    try {
      await expect(blockedPage.locator('.pip-send-block')).toHaveText('未登录斗鱼账号')
      const toggle = blockedPage.getByRole('button', { name: '查看原始错误', exact: true }).first()
      await toggle.click()
      await expect(blockedPage.locator('.error-details-code').first()).toBeVisible()

      const scrollBox = (await blockedPage.locator('.pip-scroll-region').boundingBox())!
      await blockedPage.evaluate(() => { document.querySelector('.pip-scroll-region')!.scrollTop = 0 })
      await blockedPage.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2)
      await blockedPage.mouse.wheel(0, 120)
      await expect.poll(() => blockedPage.evaluate(() => document.querySelector('.pip-scroll-region')!.scrollTop)).toBeGreaterThan(0)

      const dragged = await dragSelectVisibleCode(blockedPage)
      expect(dragged.length).toBeGreaterThan(0)

      const layout = await blockedPage.evaluate(() => {
        const scroll = document.querySelector('.pip-scroll-region')!
        const scrollRect = scroll.getBoundingClientRect()
        const sendRow = document.querySelector('.pip-send-row')!.getBoundingClientRect()
        const mute = document.querySelector('button[aria-label="静音"]')!.getBoundingClientRect()
        const hitMute = document.elementFromPoint(mute.left + mute.width / 2, mute.top + mute.height / 2)
        return {
          scrollClientHeight: scroll.clientHeight,
          scrollHeight: scroll.scrollHeight,
          scrollBottom: scrollRect.bottom,
          sendRowTop: sendRow.top,
          sendRowBottom: sendRow.bottom,
          muteClickable: Boolean(hitMute?.closest('button[aria-label="静音"]')),
        }
      })

      expect(layout.scrollClientHeight).toBeGreaterThan(0)
      expect(layout.scrollHeight).toBeGreaterThan(layout.scrollClientHeight)
      expect(layout.scrollBottom).toBeLessThanOrEqual(layout.sendRowTop + 5)
      expect(layout.sendRowTop).toBeGreaterThanOrEqual(0)
      expect(layout.sendRowBottom).toBeLessThanOrEqual(105.5)
      expect(layout.muteClickable).toBe(true)

      await blockedPage.getByRole('button', { name: '静音', exact: true }).click()
      await expect(blockedPage.getByRole('button', { name: '取消静音', exact: true })).toHaveAttribute('aria-pressed', 'true')
    } finally {
      await blockedPage.close()
    }

    // Scenario C: no diagnostics, but loading status + blocked send hint overflow 29px middle area and remain wheel-scrollable.
    const noDiagBlockedPage = await openTestPip('opening-blocked-no-diagnostics')
    try {
      await expect(noDiagBlockedPage.locator('.pip-status')).toContainText('正在载入画面')
      await expect(noDiagBlockedPage.locator('.pip-send-block')).toHaveText('未登录斗鱼账号')
      await expect(noDiagBlockedPage.locator('.error-details')).toHaveCount(0)
      await expect(noDiagBlockedPage.locator('.pip-scroll-region')).toHaveAttribute('data-scrollable', 'true')

      const pointerEvents = await noDiagBlockedPage.evaluate(() => getComputedStyle(document.querySelector('.pip-scroll-region')!).pointerEvents)
      expect(pointerEvents).toBe('auto')

      const scrollBox = (await noDiagBlockedPage.locator('.pip-scroll-region').boundingBox())!
      await noDiagBlockedPage.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2)
      await noDiagBlockedPage.mouse.wheel(0, 120)
      await expect.poll(() => noDiagBlockedPage.evaluate(() => document.querySelector('.pip-scroll-region')!.scrollTop)).toBeGreaterThan(0)
    } finally {
      await noDiagBlockedPage.close()
    }

    // Scenario D: idle ready state with no errors and no overflow keeps middle region click-through (pointer-events: none).
    const idlePage = await openTestPip('idle-ready')
    try {
      await expect(idlePage.locator('.pip-status')).toHaveCount(0)
      await expect(idlePage.locator('.pip-send-block')).toHaveCount(0)
      const idleState = await idlePage.evaluate(() => {
        const scroll = document.querySelector('.pip-scroll-region')!
        return {
          scrollable: scroll.getAttribute('data-scrollable'),
          pointerEvents: getComputedStyle(scroll).pointerEvents,
        }
      })
      expect(idleState).toEqual({ scrollable: null, pointerEvents: 'none' })
    } finally {
      await idlePage.close()
    }
  } finally {
    await running.close()
  }
})
