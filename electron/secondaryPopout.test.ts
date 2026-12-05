import { EventEmitter } from 'node:events'
import type { BrowserWindow, HandlerDetails, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { installExternalNavigation } from './externalNavigation'
import { allowsAppPermission, isAppDocument, isPlayerDocument } from './security'
import {
  chooseInitialPopoutBounds,
  clampBoundsToDisplays,
  createPopoutBoundsStore,
  createSecondaryPopoutController,
  formatSecondaryPopoutTitle,
  isSecondaryPopoutDocument,
  parsePopoutWindowControlAction,
  SECONDARY_POPOUT_FRAME,
  SECONDARY_POPOUT_URL,
  type DisplayInfo,
  type DisplayRect,
  type ScreenLike,
  type SecondaryPopoutController,
} from './secondaryPopout'
import type { WindowState } from './contracts'

function ownerFixture(
  url = 'app://app/',
  ownerBounds: DisplayRect = { x: 100, y: 100, width: 1440, height: 900 },
) {
  const events = new EventEmitter()
  let destroyed = false
  let currentUrl = url
  let mainFrameUrl = url
  let handler: ((details: HandlerDetails) => unknown) | undefined
  const contents = Object.assign(events, {
    backgroundThrottling: false,
    mainFrame: {
      get url() { return mainFrameUrl },
    },
    getURL: () => currentUrl,
    isDestroyed: () => destroyed,
    setWindowOpenHandler: (fn: (details: HandlerDetails) => unknown) => { handler = fn },
  }) as unknown as WebContents & { backgroundThrottling: boolean }
  const ownerWin = {
    isDestroyed: () => destroyed,
    getBounds: () => ({ ...ownerBounds }),
  } as unknown as BrowserWindow
  return {
    contents,
    events,
    ownerWin,
    setUrl: (nextUrl: string) => {
      currentUrl = nextUrl
      mainFrameUrl = nextUrl
    },
    setSplitUrls: (nextGetUrl: string, nextMainFrameUrl: string) => {
      currentUrl = nextGetUrl
      mainFrameUrl = nextMainFrameUrl
    },
    destroy: () => { destroyed = true; events.emit('destroyed') },
    invokePopup: (urlValue: string, frameName = '') => handler?.({ url: urlValue, frameName } as HandlerDetails),
  }
}

function childWindowFixture(
  initialBounds: DisplayRect = { x: 100, y: 100, width: 640, height: 360 },
  options: { hangOnClose?: boolean; throwOnGuardInstall?: boolean; manualDestroyEvents?: boolean } = {},
) {
  const winEvents = new EventEmitter()
  const wcEvents = new EventEmitter()
  let winDestroyed = false
  let contentsDestroyed = false
  let minimized = false
  let maximized = false
  let fullscreen = false
  let focused = false
  let title = 'Fy1Sync - 副画面'
  let bounds: DisplayRect = { ...initialBounds }
  let childPopupHandler: ((details: HandlerDetails) => unknown) | undefined
  const webContents = Object.assign(wcEvents, {
    isDestroyed: () => contentsDestroyed,
    setFrameRate: vi.fn(),
    startPainting: vi.fn(),
    setWindowOpenHandler: vi.fn((fn: (details: HandlerDetails) => unknown) => {
      if (options.throwOnGuardInstall) throw new Error('guard-install-failed')
      childPopupHandler = fn
    }),
  }) as unknown as WebContents
  const setBounds = vi.fn((next: DisplayRect) => { bounds = { ...next } })
  const setTitle = vi.fn((next: string) => { title = next })
  const minimize = vi.fn(() => { minimized = true })
  const maximize = vi.fn(() => { maximized = true })
  const unmaximize = vi.fn(() => { maximized = false })
  const setFullScreen = vi.fn((next: boolean) => { fullscreen = next })
  const emitClosed = () => {
    winDestroyed = true
    winEvents.emit('closed')
  }
  const emitContentsDestroyed = () => {
    contentsDestroyed = true
    wcEvents.emit('destroyed')
  }
  const destroy = vi.fn(() => {
    if (winDestroyed && contentsDestroyed) return
    winDestroyed = true
    contentsDestroyed = true
    if (!options.manualDestroyEvents) {
      winEvents.emit('closed')
      wcEvents.emit('destroyed')
    }
  })
  const close = vi.fn(() => {
    if (winDestroyed) return
    winEvents.emit('close')
    if (options.hangOnClose) return
    winDestroyed = true
    contentsDestroyed = true
    winEvents.emit('closed')
    wcEvents.emit('destroyed')
  })
  const win = Object.assign(winEvents, {
    webContents,
    isDestroyed: () => winDestroyed,
    isMinimized: () => minimized,
    isMaximized: () => maximized,
    isFullScreen: () => fullscreen,
    isFocused: () => focused,
    getBounds: () => ({ ...bounds }),
    setBounds,
    setTitle,
    getTitle: () => title,
    minimize,
    maximize,
    unmaximize,
    setFullScreen,
    destroy,
    close,
  }) as unknown as BrowserWindow
  return {
    win,
    winEvents,
    webContents,
    wcEvents,
    setBounds,
    setTitle,
    getTitle: () => title,
    minimize,
    maximize,
    unmaximize,
    setFullScreen,
    destroy,
    close,
    emitClosed,
    emitContentsDestroyed,
    triggerNativeClose: (hang = false) => {
      if (winDestroyed) return
      winEvents.emit('close')
      if (hang) return
      winDestroyed = true
      contentsDestroyed = true
      winEvents.emit('closed')
      wcEvents.emit('destroyed')
    },
    getCurrentBounds: () => ({ ...bounds }),
    moveTo: (next: DisplayRect) => { bounds = { ...next }; winEvents.emit('moved') },
    setBoundsRaw: (next: DisplayRect) => { bounds = { ...next } },
    setState: (state: { minimized?: boolean; maximized?: boolean; fullscreen?: boolean; focused?: boolean }) => {
      if (state.minimized !== undefined) minimized = state.minimized
      if (state.maximized !== undefined) maximized = state.maximized
      if (state.fullscreen !== undefined) fullscreen = state.fullscreen
      if (state.focused !== undefined) focused = state.focused
    },
    childPopup: (url: string) => childPopupHandler?.({ url, frameName: '' } as HandlerDetails),
  }
}

function openAndAttach(
  controller: SecondaryPopoutController,
  child: ReturnType<typeof childWindowFixture>,
  details: { url: string; frameName: string } = { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME },
) {
  const response = controller.windowOpenHandler(details as HandlerDetails)
  expect(response).toMatchObject({ action: 'allow', outlivesOpener: false })
  controller.attachCreatedWindow(child.win, details)
  return response
}

function screenFixture(initialDisplays: DisplayInfo[]) {
  const events = new EventEmitter()
  let displays = initialDisplays.map(d => ({ ...d, workArea: { ...d.workArea } }))
  const screen: ScreenLike = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0]!,
    on: (event, listener) => { events.on(event, listener) },
    removeListener: (event, listener) => { events.removeListener(event, listener) },
  }
  return {
    screen,
    events,
    setDisplays: (next: DisplayInfo[]) => {
      displays = next.map(d => ({ ...d, workArea: { ...d.workArea } }))
    },
    emit: (event: 'display-removed' | 'display-metrics-changed') => { events.emit(event) },
  }
}

describe('secondary preview popout window boundary', () => {
  it('allows only the exact same-origin /secondary-preview route and frameName with hardened preload-free webPreferences', () => {
    const owner = ownerFixture()
    const controller = createSecondaryPopoutController(owner.contents, {
      hiddenTestWindows: false,
      overrideBrowserWindowOptions: {
        // Attempted caller webPreferences override must never inject preload or weaken sandbox.
        webPreferences: { preload: '/evil.cjs', nodeIntegration: true, sandbox: false },
      },
    })
    const openExternal = vi.fn(async () => {})
    installExternalNavigation(owner.contents, openExternal, undefined, undefined, controller.windowOpenHandler)

    const allowed = owner.invokePopup(SECONDARY_POPOUT_URL, SECONDARY_POPOUT_FRAME) as {
      action: string
      outlivesOpener?: boolean
      overrideBrowserWindowOptions?: {
        show?: boolean
        webPreferences?: Record<string, unknown>
      }
    }
    expect(allowed.action).toBe('allow')
    expect(allowed.outlivesOpener).toBe(false)
    expect(allowed.overrideBrowserWindowOptions?.show).toBe(true)
    expect(allowed.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
      offscreen: false,
    })
    // No preload script is attached: the popout child WebContents has no preload bridge of its own.
    expect(allowed.overrideBrowserWindowOptions?.webPreferences).not.toHaveProperty('preload')

    // Wrong frameName, wrong route, or external URL remain denied.
    expect(owner.invokePopup(SECONDARY_POPOUT_URL, '_blank')).toEqual({ action: 'deny' })
    expect(owner.invokePopup('app://app/pip', SECONDARY_POPOUT_FRAME)).toEqual({ action: 'deny' })
    expect(owner.invokePopup('app://app/', SECONDARY_POPOUT_FRAME)).toEqual({ action: 'deny' })
    expect(owner.invokePopup('https://example.invalid/', SECONDARY_POPOUT_FRAME)).toEqual({ action: 'deny' })

    // Strict details check matches both exact route and frameName.
    expect(controller.isPopoutOpenDetails({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })).toBe(true)
    expect(controller.isPopoutOpenDetails({ url: SECONDARY_POPOUT_URL, frameName: '_blank' })).toBe(false)
    expect(controller.isPopoutOpenDetails({ url: 'app://app/pip', frameName: SECONDARY_POPOUT_FRAME })).toBe(false)
  })

  it('supports both single-window `/` and split-window `/player` owners while denying `/start`, `/pip`, unauthorized, or unpresented owners', () => {
    expect(isPlayerDocument('app://app/')).toBe(true)
    expect(isPlayerDocument('app://app/index.html')).toBe(true)
    expect(isPlayerDocument('app://app/player')).toBe(true)
    expect(isPlayerDocument('app://app/player/')).toBe(true)
    expect(isPlayerDocument('app://app/start')).toBe(false)
    expect(isPlayerDocument('app://app/start/')).toBe(false)
    expect(isPlayerDocument('app://app/pip')).toBe(false)
    expect(isPlayerDocument('app://app/secondary-preview')).toBe(false)
    expect(isPlayerDocument('https://example.invalid/player')).toBe(false)

    // Split-window `/player` owner is allowed and respects in-place hash changes while closing on exit/reload.
    let authorized = false
    const splitOwner = ownerFixture('app://app/player')
    const splitCtrl = createSecondaryPopoutController(splitOwner.contents, {
      hiddenTestWindows: false,
      isAuthorizedOwner: () => authorized,
    })

    // Unpresented / unauthorized Player is rejected even on `/player`.
    expect(splitCtrl.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toEqual({ action: 'deny' })

    authorized = true
    const child = childWindowFixture()
    openAndAttach(splitCtrl, child)
    expect(splitCtrl.currentWindow()).toBe(child.win)

    // In-place hash change on `/player` keeps the popout open.
    splitOwner.events.emit('did-start-navigation', {}, 'app://app/player#stage', true, true)
    expect(child.close).not.toHaveBeenCalled()
    expect(splitCtrl.currentWindow()).toBe(child.win)

    // Navigating away to `/start` closes the popout immediately.
    splitOwner.events.emit('did-start-navigation', {}, 'app://app/start', true, true)
    expect(child.close).toHaveBeenCalledOnce()
    expect(splitCtrl.currentWindow()).toBeNull()

    // `/start`, `/pip`, mismatched mainFrame vs getURL, destroyed, or disposed owners are all denied.
    for (const badUrl of ['app://app/start', 'app://app/start/', 'app://app/pip', 'https://example.invalid/']) {
      const badOwner = ownerFixture(badUrl)
      const badCtrl = createSecondaryPopoutController(badOwner.contents, { hiddenTestWindows: false })
      expect(badCtrl.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
        .toEqual({ action: 'deny' })
    }

    const mismatchOwner = ownerFixture('app://app/player')
    mismatchOwner.setSplitUrls('app://app/player', 'app://app/start')
    const mismatchCtrl = createSecondaryPopoutController(mismatchOwner.contents, { hiddenTestWindows: false })
    expect(mismatchCtrl.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toEqual({ action: 'deny' })

    const destroyed = ownerFixture('app://app/player')
    const destroyedCtrl = createSecondaryPopoutController(destroyed.contents, { hiddenTestWindows: false })
    destroyed.destroy()
    expect(destroyedCtrl.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toEqual({ action: 'deny' })

    splitCtrl.dispose()
    expect(splitCtrl.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toEqual({ action: 'deny' })
  })

  it('retains navigation, redirect, webview, and popup guards throughout hung close windows (controller close, OS close, and replacement) until closed/destroyed', () => {
    vi.useFakeTimers()
    try {
      const owner = ownerFixture('app://app/player')
      const controller = createSecondaryPopoutController(owner.contents, {
        hiddenTestWindows: true,
        closeTimeoutMs: 500,
      })

      // 1. Controller close(false) while child hangs on close: active/fullscreen revoked immediately,
      //    but ALL navigations (including same-route reload) stay blocked until actual destruction.
      const hung = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { hangOnClose: true })
      openAndAttach(controller, hung)
      expect(controller.currentWindow()).toBe(hung.win)
      expect(controller.isPopoutContents(hung.webContents)).toBe(true)

      // While active, same-route reload is allowed and foreign navigation is blocked.
      const activeSameRoute = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: activeSameRoute }, SECONDARY_POPOUT_URL)
      expect(activeSameRoute).not.toHaveBeenCalled()
      const activeForeign = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: activeForeign }, 'https://example.invalid/')
      expect(activeForeign).toHaveBeenCalledOnce()

      controller.close(false)
      expect(hung.close).toHaveBeenCalledOnce()
      expect(hung.win.isDestroyed()).toBe(false)
      expect(controller.currentWindow()).toBeNull()
      expect(controller.isPopoutContents(hung.webContents)).toBe(false)

      // During the pre-destroy closing window, EVERY navigation/redirect/webview/popup MUST stay blocked.
      const navExternal = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: navExternal }, 'https://example.invalid/')
      expect(navExternal).toHaveBeenCalledOnce()
      const navPip = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: navPip }, 'app://app/pip')
      expect(navPip).toHaveBeenCalledOnce()
      const navSameRouteWhileClosing = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: navSameRouteWhileClosing }, SECONDARY_POPOUT_URL)
      expect(navSameRouteWhileClosing).toHaveBeenCalledOnce()
      const redirectWhileClosing = vi.fn()
      hung.wcEvents.emit('will-redirect', { preventDefault: redirectWhileClosing }, 'app://app/start')
      expect(redirectWhileClosing).toHaveBeenCalledOnce()
      const webviewWhileClosing = vi.fn()
      hung.wcEvents.emit('will-attach-webview', { preventDefault: webviewWhileClosing })
      expect(webviewWhileClosing).toHaveBeenCalledOnce()
      expect(hung.childPopup('https://example.invalid/')).toEqual({ action: 'deny' })

      // After timeout, force-destroy tears down the hung child and ONLY THEN releases security listeners.
      vi.advanceTimersByTime(500)
      expect(hung.destroy).toHaveBeenCalledOnce()
      expect(hung.win.isDestroyed()).toBe(true)
      expect(hung.wcEvents.listenerCount('will-navigate')).toBe(0)
      expect(hung.wcEvents.listenerCount('will-redirect')).toBe(0)
      expect(hung.wcEvents.listenerCount('will-attach-webview')).toBe(0)

      // 2. Native OS / renderer `window.close()` while hanging (bypassing controller.close()):
      //    must converge into the exact same closing state without recursing win.close(),
      //    revoke active/fullscreen, keep guards active, and arm the force-destroy timer.
      const activeChanges: boolean[] = []
      const nativeCtrl = createSecondaryPopoutController(owner.contents, {
        hiddenTestWindows: true,
        closeTimeoutMs: 400,
        onActiveChange: (active) => activeChanges.push(active),
      })
      const nativeHung = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { hangOnClose: true })
      openAndAttach(nativeCtrl, nativeHung)
      expect(activeChanges).toEqual([true])

      nativeHung.triggerNativeClose(true)
      expect(nativeHung.close).not.toHaveBeenCalled()
      expect(nativeCtrl.currentWindow()).toBeNull()
      expect(nativeCtrl.isPopoutContents(nativeHung.webContents)).toBe(false)
      expect(activeChanges).toEqual([true, false])

      const nativeNav = vi.fn()
      nativeHung.wcEvents.emit('will-navigate', { preventDefault: nativeNav }, SECONDARY_POPOUT_URL)
      expect(nativeNav).toHaveBeenCalledOnce()
      const nativeRedirect = vi.fn()
      nativeHung.wcEvents.emit('will-redirect', { preventDefault: nativeRedirect }, 'https://example.invalid/')
      expect(nativeRedirect).toHaveBeenCalledOnce()
      const nativeWebview = vi.fn()
      nativeHung.wcEvents.emit('will-attach-webview', { preventDefault: nativeWebview })
      expect(nativeWebview).toHaveBeenCalledOnce()

      vi.advanceTimersByTime(399)
      expect(nativeHung.destroy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(nativeHung.destroy).toHaveBeenCalledOnce()
      expect(nativeHung.wcEvents.listenerCount('will-navigate')).toBe(0)
      expect(nativeHung.wcEvents.listenerCount('will-redirect')).toBe(0)
      expect(nativeHung.wcEvents.listenerCount('will-attach-webview')).toBe(0)

      // 3. Replacement while the previous child is hung: old child stays guarded while new child runs independently.
      const firstHung = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { hangOnClose: true })
      openAndAttach(nativeCtrl, firstHung)
      const replacement = childWindowFixture()
      openAndAttach(nativeCtrl, replacement)
      expect(firstHung.close).toHaveBeenCalledOnce()
      expect(firstHung.win.isDestroyed()).toBe(false)
      expect(nativeCtrl.currentWindow()).toBe(replacement.win)
      expect(nativeCtrl.isPopoutContents(firstHung.webContents)).toBe(false)
      expect(nativeCtrl.isPopoutContents(replacement.webContents)).toBe(true)

      const oldChildNav = vi.fn()
      firstHung.wcEvents.emit('will-navigate', { preventDefault: oldChildNav }, 'https://example.invalid/')
      expect(oldChildNav).toHaveBeenCalledOnce()
      const newChildNav = vi.fn()
      replacement.wcEvents.emit('will-navigate', { preventDefault: newChildNav }, 'https://example.invalid/')
      expect(newChildNav).toHaveBeenCalledOnce()

      nativeCtrl.dispose()
      expect(firstHung.destroy).toHaveBeenCalledOnce()
      expect(replacement.win.isDestroyed()).toBe(true)
      controller.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces one-time creation permits, generation checks, guard failure teardown, and both closed/destroyed cleanup orders', () => {
    let externalGen = 1
    let authorized = true
    const owner = ownerFixture('app://app/player')
    const controller = createSecondaryPopoutController(owner.contents, {
      hiddenTestWindows: true,
      isAuthorizedOwner: () => authorized,
      getOwnerGeneration: () => externalGen,
    })

    // 1. Direct attach without a prior windowOpenHandler permit is immediately locked down and destroyed.
    const unpermitted = childWindowFixture()
    controller.attachCreatedWindow(unpermitted.win)
    expect(unpermitted.destroy).toHaveBeenCalledOnce()
    expect(controller.currentWindow()).toBeNull()

    // 2. Late attach after same-route owner reload invalidates the permit and force-destroys the child.
    expect(controller.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toMatchObject({ action: 'allow' })
    owner.events.emit('did-start-navigation', {}, 'app://app/player', false, true)
    const lateReloadChild = childWindowFixture()
    controller.attachCreatedWindow(lateReloadChild.win, { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })
    expect(lateReloadChild.destroy).toHaveBeenCalledOnce()
    expect(controller.currentWindow()).toBeNull()

    // 3. Late attach after external generation bump or owner authorization loss is force-destroyed.
    expect(controller.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toMatchObject({ action: 'allow' })
    externalGen = 2
    const staleGenChild = childWindowFixture()
    controller.attachCreatedWindow(staleGenChild.win, { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })
    expect(staleGenChild.destroy).toHaveBeenCalledOnce()

    // 4. Duplicate attach for the same window is idempotent; second window cannot reuse a consumed permit.
    const goodChild = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { manualDestroyEvents: true })
    openAndAttach(controller, goodChild)
    controller.attachCreatedWindow(goodChild.win)
    expect(controller.currentWindow()).toBe(goodChild.win)
    expect(goodChild.wcEvents.listenerCount('will-navigate')).toBe(1)

    const replayChild = childWindowFixture()
    controller.attachCreatedWindow(replayChild.win)
    expect(replayChild.destroy).toHaveBeenCalledOnce()
    expect(controller.currentWindow()).toBe(goodChild.win)

    // 5. Security guard cleanup works regardless of event order: `destroyed` before `closed`.
    goodChild.emitContentsDestroyed()
    expect(goodChild.wcEvents.listenerCount('will-navigate')).toBe(0)
    expect(goodChild.wcEvents.listenerCount('will-redirect')).toBe(0)
    expect(goodChild.wcEvents.listenerCount('will-attach-webview')).toBe(0)
    goodChild.emitClosed()
    expect(controller.currentWindow()).toBeNull()

    // 6. Security guard cleanup works in reverse order: `closed` before `destroyed`.
    const goodChild2 = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { manualDestroyEvents: true })
    openAndAttach(controller, goodChild2)
    goodChild2.emitClosed()
    expect(goodChild2.wcEvents.listenerCount('will-navigate')).toBe(0)
    expect(goodChild2.wcEvents.listenerCount('will-redirect')).toBe(0)
    expect(goodChild2.wcEvents.listenerCount('will-attach-webview')).toBe(0)
    goodChild2.emitContentsDestroyed()

    // 7. Guard installation failure never leaves an unprotected child alive.
    const brokenGuardChild = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { throwOnGuardInstall: true })
    expect(controller.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toMatchObject({ action: 'allow' })
    controller.attachCreatedWindow(brokenGuardChild.win, { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })
    expect(brokenGuardChild.destroy).toHaveBeenCalledOnce()
    expect(controller.currentWindow()).toBeNull()

    // 8. Unexpected child window helper locks down and destroys immediately.
    const unexpected = childWindowFixture()
    controller.rejectUnexpectedWindow(unexpected.win)
    expect(unexpected.destroy).toHaveBeenCalledOnce()

    // 9. Single-window crash (`render-process-gone`) force-destroys active child, and controller stays reusable after recovery.
    const preCrash = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { hangOnClose: true })
    openAndAttach(controller, preCrash)
    owner.events.emit('render-process-gone')
    expect(preCrash.destroy).toHaveBeenCalledOnce()
    expect(controller.currentWindow()).toBeNull()

    externalGen = 3
    const postRecovery = childWindowFixture()
    openAndAttach(controller, postRecovery)
    expect(controller.currentWindow()).toBe(postRecovery.win)

    // 10. Closing/unauthorized owner rejects new popouts and late attach after dispose is destroyed.
    authorized = false
    expect(controller.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails))
      .toEqual({ action: 'deny' })
    authorized = true
    controller.dispose()
    const postDispose = childWindowFixture()
    controller.attachCreatedWindow(postDispose.win)
    expect(postDispose.destroy).toHaveBeenCalledOnce()
  })

  it('keeps /secondary-preview outside IPC app documents, preserves main clipboard permission, and scopes popout to fullscreen', () => {
    expect(isSecondaryPopoutDocument(SECONDARY_POPOUT_URL)).toBe(true)
    expect(isSecondaryPopoutDocument(`${SECONDARY_POPOUT_URL}/`)).toBe(true)
    expect(isSecondaryPopoutDocument('app://app/secondary-preview/extra')).toBe(false)
    expect(isSecondaryPopoutDocument('https://example.invalid/secondary-preview')).toBe(false)

    // Never an IPC-trusted app document.
    expect(isAppDocument(SECONDARY_POPOUT_URL)).toBe(false)
    // Existing app documents retain both fullscreen and clipboard-sanitized-write.
    for (const appDoc of ['app://app/', 'app://app/player', 'app://app/start', 'app://app/pip']) {
      expect(isAppDocument(appDoc)).toBe(true)
      const mainCtx = {
        trustedWindow: true,
        documentUrl: appDoc,
        requestingUrl: appDoc,
        requestingOrigin: 'app://app',
        isMainFrame: true,
      }
      expect(allowsAppPermission('fullscreen', mainCtx)).toBe(true)
      expect(allowsAppPermission('clipboard-sanitized-write', mainCtx)).toBe(true)
      expect(allowsAppPermission('media', mainCtx)).toBe(false)
    }

    // Fullscreen permission is granted only when trustedWindow is true and URL matches /secondary-preview.
    const ctx = {
      trustedWindow: true,
      documentUrl: SECONDARY_POPOUT_URL,
      requestingUrl: SECONDARY_POPOUT_URL,
      requestingOrigin: 'app://app',
      isMainFrame: true,
    }
    expect(allowsAppPermission('fullscreen', ctx)).toBe(true)
    expect(allowsAppPermission('clipboard-sanitized-write', ctx)).toBe(false)
    expect(allowsAppPermission('media', ctx)).toBe(false)
    expect(allowsAppPermission('notifications', ctx)).toBe(false)
    expect(allowsAppPermission('fullscreen', { ...ctx, trustedWindow: false })).toBe(false)
    expect(allowsAppPermission('fullscreen', { ...ctx, isMainFrame: false })).toBe(false)
    // Cross-document mismatch between /secondary-preview and /pip or /player is denied.
    expect(allowsAppPermission('fullscreen', { ...ctx, requestingUrl: 'app://app/pip' })).toBe(false)
    expect(allowsAppPermission('fullscreen', { ...ctx, documentUrl: 'app://app/player', requestingUrl: SECONDARY_POPOUT_URL })).toBe(false)
  })

  it('clamps off-screen or oversized bounds to visible displays and prefers a secondary monitor', () => {
    const primary: DisplayInfo = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
    const secondary: DisplayInfo = { id: 2, workArea: { x: 1920, y: 0, width: 1280, height: 720 } }

    // Initial open with dual monitors prefers centering on the secondary display.
    const dualInitial = chooseInitialPopoutBounds({
      ownerBounds: { x: 100, y: 80, width: 1440, height: 900 },
      displays: [primary, secondary],
      primaryDisplay: primary,
    })
    expect(dualInitial).toEqual({ x: 2240, y: 180, width: 640, height: 360 })

    // Window positioned way beyond a disconnected right monitor is pulled back onto primary.
    const pulledBack = clampBoundsToDisplays({ x: 2400, y: 900, width: 800, height: 450 }, [primary])
    expect(pulledBack.x).toBeGreaterThanOrEqual(0)
    expect(pulledBack.y).toBeGreaterThanOrEqual(0)
    expect(pulledBack.x + pulledBack.width).toBeLessThanOrEqual(1920)
    expect(pulledBack.y + pulledBack.height).toBeLessThanOrEqual(1040)

    // Oversized bounds shrink to fit inside a compact display work area.
    const compact: DisplayInfo = { id: 3, workArea: { x: 0, y: 0, width: 600, height: 320 } }
    const fitted = clampBoundsToDisplays({ x: -200, y: -100, width: 1200, height: 900 }, [compact])
    expect(fitted).toEqual({ x: 0, y: 0, width: 600, height: 320 })
  })

  it('clamps active popout back into visible display on monitor disconnect, cleans up screen listeners, and preserves bounds across recreated split Player instances', () => {
    const primary: DisplayInfo = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
    const secondary: DisplayInfo = { id: 2, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    const scr = screenFixture([primary, secondary])
    const sharedBounds = createPopoutBoundsStore()
    const owner1 = ownerFixture('app://app/player', { x: 80, y: 60, width: 1440, height: 900 })
    const controller1 = createSecondaryPopoutController(owner1.contents, {
      hiddenTestWindows: false,
      screen: scr.screen,
      ownerWindow: () => owner1.ownerWin,
      boundsStore: sharedBounds,
    })

    // First open lands centered on secondary display.
    const openResp = controller1.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails) as {
      action: string
      overrideBrowserWindowOptions?: { x?: number; y?: number; width?: number; height?: number }
    }
    expect(openResp.action).toBe('allow')
    expect(openResp.overrideBrowserWindowOptions).toMatchObject({ x: 2560, y: 340, width: 640, height: 360 })

    // Attach popout moved onto the secondary display.
    const child = childWindowFixture({ x: 2560, y: 340, width: 640, height: 360 })
    controller1.attachCreatedWindow(child.win, { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })
    child.moveTo({ x: 2800, y: 200, width: 720, height: 405 })
    expect(scr.events.listenerCount('display-removed')).toBe(1)
    expect(scr.events.listenerCount('display-metrics-changed')).toBe(1)

    // Destroy old split Player controller; a recreated Player controller reuses remembered bounds on the secondary monitor.
    controller1.dispose()
    expect(scr.events.listenerCount('display-removed')).toBe(0)
    expect(scr.events.listenerCount('display-metrics-changed')).toBe(0)

    const owner2 = ownerFixture('app://app/player', { x: 80, y: 60, width: 1440, height: 900 })
    const controller2 = createSecondaryPopoutController(owner2.contents, {
      hiddenTestWindows: false,
      screen: scr.screen,
      ownerWindow: () => owner2.ownerWin,
      boundsStore: sharedBounds,
    })
    const reopenedOnSecond = controller2.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails) as {
      action: string
      overrideBrowserWindowOptions?: { x?: number; y?: number; width?: number; height?: number }
    }
    expect(reopenedOnSecond.overrideBrowserWindowOptions).toMatchObject({ x: 2800, y: 200, width: 720, height: 405 })
    const child2 = childWindowFixture({ x: 2800, y: 200, width: 720, height: 405 })
    controller2.attachCreatedWindow(child2.win, { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })

    // Secondary monitor disconnects: active popout is immediately pulled back inside primary workArea.
    scr.setDisplays([primary])
    scr.emit('display-removed')
    expect(child2.setBounds).toHaveBeenCalled()
    const recovered = child2.getCurrentBounds()
    expect(recovered.x).toBeGreaterThanOrEqual(0)
    expect(recovered.y).toBeGreaterThanOrEqual(0)
    expect(recovered.x + recovered.width).toBeLessThanOrEqual(1920)
    expect(recovered.y + recovered.height).toBeLessThanOrEqual(1040)

    controller2.close()
    expect(scr.events.listenerCount('display-removed')).toBe(0)
    expect(scr.events.listenerCount('display-metrics-changed')).toBe(0)

    // Reopening after monitor disconnect also clamps remembered bounds safely inside primary.
    const reopenResp = controller2.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails) as {
      action: string
      overrideBrowserWindowOptions?: { x?: number; y?: number; width?: number; height?: number }
    }
    const reopened = reopenResp.overrideBrowserWindowOptions!
    expect(reopened.x!).toBeGreaterThanOrEqual(0)
    expect(reopened.x! + reopened.width!).toBeLessThanOrEqual(1920)
    expect(reopened.y! + reopened.height!).toBeLessThanOrEqual(1040)
    controller2.dispose()
  })

  it('preserves Windows maximized -8px border across dual monitors and rescues fullscreen/minimized windows after monitor hot-unplug', () => {
    const primary: DisplayInfo = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
    const secondary: DisplayInfo = { id: 2, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    const scr = screenFixture([primary, secondary])
    const owner = ownerFixture()
    const controller = createSecondaryPopoutController(owner.contents, {
      hiddenTestWindows: false,
      screen: scr.screen,
      ownerWindow: () => owner.ownerWin,
    })

    // 1. Maximized on secondary monitor with Windows' -8px DWM border overhanging into primary (x = 1912):
    //    `display-metrics-changed` must NOT unmaximize or shrink the window while secondary stays connected.
    const child = childWindowFixture({ x: 2400, y: 260, width: 640, height: 360 })
    openAndAttach(controller, child)
    child.setState({ maximized: true })
    child.setBoundsRaw({ x: 1912, y: -8, width: 1936, height: 1056 })
    child.setBounds.mockClear()
    child.unmaximize.mockClear()

    scr.emit('display-metrics-changed')
    expect(child.unmaximize).not.toHaveBeenCalled()
    expect(child.setBounds).not.toHaveBeenCalled()

    // Disconnecting the secondary monitor while maximized DOES unmaximize and rescue back onto primary.
    scr.setDisplays([primary])
    scr.emit('display-removed')
    expect(child.unmaximize).toHaveBeenCalledOnce()
    expect(child.setBounds).toHaveBeenCalled()
    expect(child.getCurrentBounds().x).toBeGreaterThanOrEqual(0)
    expect(child.getCurrentBounds().x + child.getCurrentBounds().width).toBeLessThanOrEqual(1920)

    // 2. Reconnect secondary monitor, enter HTML fullscreen on secondary, unplug secondary, then exit fullscreen.
    scr.setDisplays([primary, secondary])
    child.moveTo({ x: 2500, y: 220, width: 720, height: 405 })
    child.setState({ fullscreen: true })
    child.setBoundsRaw({ x: 1920, y: 0, width: 1920, height: 1080 })
    child.setBounds.mockClear()

    scr.setDisplays([primary])
    scr.emit('display-removed')
    expect(child.setBounds).not.toHaveBeenCalled()

    child.setState({ fullscreen: false })
    child.setBoundsRaw({ x: 2500, y: 220, width: 720, height: 405 })
    child.winEvents.emit('leave-html-full-screen')
    expect(child.setBounds).toHaveBeenCalled()
    expect(child.getCurrentBounds().x + child.getCurrentBounds().width).toBeLessThanOrEqual(1920)

    // 3. Reconnect secondary monitor, minimize popout on secondary, unplug secondary, then restore.
    scr.setDisplays([primary, secondary])
    child.moveTo({ x: 2600, y: 300, width: 640, height: 360 })
    child.setState({ minimized: true })
    child.setBoundsRaw({ x: -32000, y: -32000, width: 160, height: 28 })
    child.setBounds.mockClear()

    scr.setDisplays([primary])
    scr.emit('display-removed')
    expect(child.setBounds).not.toHaveBeenCalled()

    child.setState({ minimized: false })
    child.setBoundsRaw({ x: 2600, y: 300, width: 640, height: 360 })
    child.winEvents.emit('restore')
    expect(child.setBounds).toHaveBeenCalled()
    expect(child.getCurrentBounds().x).toBeGreaterThanOrEqual(0)
    expect(child.getCurrentBounds().x + child.getCurrentBounds().width).toBeLessThanOrEqual(1920)

    controller.dispose()
  })

  it('applies STREAM_SYNC_WINDOW_TAG to native popout titles and syncs focus/backgroundThrottling callbacks', () => {
    const owner = ownerFixture('app://app/player')
    owner.contents.backgroundThrottling = true
    const activeChanges: boolean[] = []
    let activityCalls = 0
    const controller = createSecondaryPopoutController(owner.contents, {
      hiddenTestWindows: false,
      titleTag: '测试 · 副画面弹窗',
      onActiveChange: (active) => activeChanges.push(active),
      onWindowActivity: () => { activityCalls += 1 },
    })

    expect(formatSecondaryPopoutTitle('测试 · 副画面弹窗')).toBe('Fy1Sync [测试 · 副画面弹窗] - 副画面')
    const openResp = controller.windowOpenHandler({ url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME } as HandlerDetails) as {
      action: string
      overrideBrowserWindowOptions?: { title?: string }
    }
    expect(openResp.overrideBrowserWindowOptions?.title).toBe('Fy1Sync [测试 · 副画面弹窗] - 副画面')

    const child = childWindowFixture()
    controller.attachCreatedWindow(child.win, { url: SECONDARY_POPOUT_URL, frameName: SECONDARY_POPOUT_FRAME })
    expect(owner.contents.backgroundThrottling).toBe(false)
    expect(activeChanges).toEqual([true])
    expect(child.getTitle()).toBe('Fy1Sync [测试 · 副画面弹窗] - 副画面')

    // Untagged document title updates are rewritten to preserve the test instance tag.
    const preventUntagged = vi.fn()
    child.winEvents.emit('page-title-updated', { preventDefault: preventUntagged }, 'Fy1Sync - 解说（独立副屏）')
    expect(preventUntagged).toHaveBeenCalledOnce()
    expect(child.getTitle()).toBe('Fy1Sync [测试 · 副画面弹窗] - 解说（独立副屏）')

    // Already-tagged document titles pass through cleanly without redundant rewrite loops.
    const preventTagged = vi.fn()
    child.winEvents.emit('page-title-updated', { preventDefault: preventTagged }, 'Fy1Sync [测试 · 副画面弹窗] - 画面（独立副屏）')
    expect(preventTagged).not.toHaveBeenCalled()

    // Focus/blur transitions notify runtime foreground tracking.
    const beforeFocusCalls = activityCalls
    child.setState({ focused: true })
    child.winEvents.emit('focus')
    child.setState({ focused: false })
    child.winEvents.emit('blur')
    expect(activityCalls).toBe(beforeFocusCalls + 2)

    controller.dispose()
    expect(activeChanges).toEqual([true, false])
    expect(child.winEvents.listenerCount('focus')).toBe(0)
    expect(child.winEvents.listenerCount('blur')).toBe(0)
    expect(child.winEvents.listenerCount('page-title-updated')).toBe(0)
  })

  it('applies unified mainWindowChrome per platform and strips caller chrome/preload overrides', () => {
    const cases: Array<{ platform: NodeJS.Platform; expected: Record<string, unknown>; absent?: string[] }> = [
      { platform: 'win32', expected: { titleBarStyle: 'hidden', frame: true, thickFrame: true }, absent: ['trafficLightPosition', 'titleBarOverlay'] },
      { platform: 'darwin', expected: { titleBarStyle: 'hidden', frame: true, trafficLightPosition: { x: 12, y: 9 } }, absent: ['thickFrame', 'titleBarOverlay'] },
      { platform: 'linux', expected: { titleBarStyle: 'hidden', frame: true }, absent: ['thickFrame', 'trafficLightPosition', 'titleBarOverlay'] },
    ]
    for (const item of cases) {
      const owner = ownerFixture('app://app/player')
      const controller = createSecondaryPopoutController(owner.contents, {
        hiddenTestWindows: false,
        platform: item.platform,
        overrideBrowserWindowOptions: {
          frame: false,
          titleBarStyle: 'default',
          thickFrame: false,
          trafficLightPosition: { x: 99, y: 99 },
          titleBarOverlay: true,
          webPreferences: { preload: '/evil.cjs', nodeIntegration: true },
        },
      })
      const resp = controller.windowOpenHandler({
        url: SECONDARY_POPOUT_URL,
        frameName: SECONDARY_POPOUT_FRAME,
      } as HandlerDetails) as {
        action: string
        outlivesOpener?: boolean
        overrideBrowserWindowOptions?: Record<string, unknown> & { webPreferences?: Record<string, unknown> }
      }
      expect(resp.action).toBe('allow')
      expect(resp.outlivesOpener).toBe(false)
      expect(resp.overrideBrowserWindowOptions).toMatchObject({
        ...item.expected,
        autoHideMenuBar: true,
        backgroundColor: '#0d0d0f',
      })
      for (const key of item.absent ?? []) {
        expect(resp.overrideBrowserWindowOptions).not.toHaveProperty(key)
      }
      expect(resp.overrideBrowserWindowOptions?.webPreferences).not.toHaveProperty('preload')
      expect(resp.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: false,
      })
      controller.dispose()
    }
  })

  it('strictly validates popout window control action payloads without invoking getters or accepting proxies/extra fields', () => {
    expect(parsePopoutWindowControlAction({ action: 'minimize' })).toBe('minimize')
    expect(parsePopoutWindowControlAction({ action: 'toggle-maximize' })).toBe('toggle-maximize')
    expect(parsePopoutWindowControlAction({ action: 'exit-fullscreen' })).toBe('exit-fullscreen')
    expect(parsePopoutWindowControlAction({ action: 'close' })).toBe('close')
    const nullProto = Object.assign(Object.create(null), { action: 'close' })
    expect(parsePopoutWindowControlAction(nullProto)).toBe('close')

    let getterRan = false
    const withGetter = Object.defineProperty({}, 'action', {
      enumerable: true,
      get() {
        getterRan = true
        return 'close'
      },
    })
    class CustomPayload { action = 'close' }
    const sym = Symbol('extra')
    const invalidInputs: unknown[] = [
      undefined,
      null,
      'close',
      123,
      [],
      ['close'],
      {},
      { action: 'destroy' },
      { action: 'enter-fullscreen' },
      { action: 'close', windowId: 1 },
      { action: 'close', [sym]: true },
      Object.create({ action: 'close' }),
      new CustomPayload(),
      new Proxy({ action: 'close' }, {}),
      withGetter,
    ]
    for (const payload of invalidInputs) {
      expect(parsePopoutWindowControlAction(payload)).toBeNull()
    }
    expect(getterRan).toBe(false)
  })

  it('handles minimize, toggle-maximize, exit-fullscreen, hung-close security retention, deduplicated state pushes, and never leaks stale null onto a newer popout', () => {
    vi.useFakeTimers()
    try {
      const owner = ownerFixture('app://app/player')
      const stateEvents: Array<WindowState | null> = []
      const controller = createSecondaryPopoutController(owner.contents, {
        hiddenTestWindows: false,
        titleTag: '测试 · 自绘标题栏',
        closeTimeoutMs: 1_500,
        onWindowStateChange: (state) => stateEvents.push(state),
      })

      // Before any popout exists, queries return null and controls return not-available.
      expect(controller.getWindowState()).toBeNull()
      expect(controller.invokeWindowControl('minimize')).toMatchObject({ ok: false, code: 'not-available' })

      const first = childWindowFixture({ x: 100, y: 100, width: 640, height: 360 }, { hangOnClose: true })
      first.setState({ focused: true })
      openAndAttach(controller, first)
      expect(stateEvents).toEqual([
        { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 自绘标题栏' },
      ])
      expect(controller.getWindowState()).toEqual({
        maximized: false,
        fullscreen: false,
        focused: true,
        titleTag: '测试 · 自绘标题栏',
      })

      // Repeated unchanged state events are deduplicated.
      first.winEvents.emit('focus')
      expect(stateEvents).toHaveLength(1)

      // Minimize, toggle-maximize (maximize & unmaximize), and exit-fullscreen update and emit state.
      expect(controller.invokeWindowControl('minimize')).toEqual({
        ok: true,
        value: { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 自绘标题栏' },
      })
      expect(first.minimize).toHaveBeenCalledOnce()

      expect(controller.invokeWindowControl('toggle-maximize')).toEqual({
        ok: true,
        value: { maximized: true, fullscreen: false, focused: true, titleTag: '测试 · 自绘标题栏' },
      })
      expect(first.maximize).toHaveBeenCalledOnce()
      expect(stateEvents.at(-1)).toMatchObject({ maximized: true })

      expect(controller.invokeWindowControl('toggle-maximize')).toEqual({
        ok: true,
        value: { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 自绘标题栏' },
      })
      expect(first.unmaximize).toHaveBeenCalledOnce()
      expect(stateEvents.at(-1)).toMatchObject({ maximized: false })

      // Native fullscreen entry via window event and exit via `exit-fullscreen`.
      first.setState({ fullscreen: true })
      first.winEvents.emit('enter-full-screen')
      expect(stateEvents.at(-1)).toMatchObject({ fullscreen: true })

      expect(controller.invokeWindowControl('exit-fullscreen')).toEqual({
        ok: true,
        value: { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 自绘标题栏' },
      })
      expect(first.setFullScreen).toHaveBeenCalledExactlyOnceWith(false)
      expect(stateEvents.at(-1)).toMatchObject({ fullscreen: false })

      // Calling exit-fullscreen when already not fullscreen is a safe no-op.
      first.setFullScreen.mockClear()
      expect(controller.invokeWindowControl('exit-fullscreen')).toMatchObject({ ok: true, value: { fullscreen: false } })
      expect(first.setFullScreen).not.toHaveBeenCalled()

      // Closing via `invokeWindowControl('close')` routes through `beginClosingWindow`:
      // emits `null`, detaches all 8 state listeners, preserves lifetime security guards while hung,
      // and rejects further control calls immediately.
      const closeRes = controller.invokeWindowControl('close')
      expect(closeRes).toEqual({
        ok: true,
        value: { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 自绘标题栏' },
      })
      expect(first.close).toHaveBeenCalledOnce()
      expect(controller.currentWindow()).toBeNull()
      expect(controller.getWindowState()).toBeNull()
      expect(stateEvents.at(-1)).toBeNull()
      expect(controller.invokeWindowControl('minimize')).toMatchObject({ ok: false, code: 'not-available' })
      for (const evt of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'enter-html-full-screen', 'leave-html-full-screen', 'focus', 'blur']) {
        expect(first.winEvents.listenerCount(evt)).toBe(0)
      }
      // Hung closing window still blocks all navigation until actual destruction.
      const blockedHungNav = { preventDefault: vi.fn() }
      first.wcEvents.emit('will-navigate', blockedHungNav, SECONDARY_POPOUT_URL)
      expect(blockedHungNav.preventDefault).toHaveBeenCalledOnce()

      // Open replacement popout B while popout A is still hung in closing state.
      const second = childWindowFixture()
      second.setState({ focused: true })
      openAndAttach(controller, second)
      expect(stateEvents.at(-1)).toEqual({
        maximized: false,
        fullscreen: false,
        focused: true,
        titleTag: '测试 · 自绘标题栏',
      })
      const countBeforeFirstDestruction = stateEvents.length

      // When popout A's force-destroy timer fires and emits `closed`, it MUST NOT emit stale `null` over popout B.
      vi.advanceTimersByTime(1_500)
      expect(first.destroy).toHaveBeenCalledOnce()
      expect(stateEvents).toHaveLength(countBeforeFirstDestruction)
      expect(controller.currentWindow()).toBe(second.win)
      expect(controller.getWindowState()).toEqual({
        maximized: false,
        fullscreen: false,
        focused: true,
        titleTag: '测试 · 自绘标题栏',
      })

      controller.dispose()
      expect(stateEvents.at(-1)).toBeNull()
      for (const evt of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'enter-html-full-screen', 'leave-html-full-screen', 'focus', 'blur']) {
        expect(second.winEvents.listenerCount(evt)).toBe(0)
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
