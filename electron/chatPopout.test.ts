import { EventEmitter } from 'node:events'
import type { BrowserWindow, HandlerDetails, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { installExternalNavigation } from './externalNavigation'
import {
  allowsAppPermission,
  isAppDocument,
  isChatPopoutDocument,
  isPlayerDocument,
} from './security'
import {
  CHAT_POPOUT_FRAME,
  CHAT_POPOUT_URL,
  createChatPopoutController,
  formatChatPopoutTitle,
  parseChatPopoutWindowControlAction,
  type ChatPopoutController,
} from './chatPopout'
import { createPopoutBoundsStore, type DisplayInfo, type DisplayRect, type ScreenLike } from './secondaryPopout'
import type { ChatPopoutWindowState } from './contracts'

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
    mainFrame: { get url() { return mainFrameUrl } },
    getURL: () => currentUrl,
    isDestroyed: () => destroyed,
    setWindowOpenHandler: (fn: (details: HandlerDetails) => unknown) => { handler = fn },
  }) as unknown as WebContents
  const ownerWin = {
    isDestroyed: () => destroyed,
    getBounds: () => ({ ...ownerBounds }),
  } as unknown as BrowserWindow
  return {
    contents,
    events,
    ownerWin,
    setUrl: (nextUrl: string) => { currentUrl = nextUrl; mainFrameUrl = nextUrl },
    destroy: () => { destroyed = true; events.emit('destroyed') },
    invokePopup: (urlValue: string, frameName = '') => handler?.({ url: urlValue, frameName } as HandlerDetails),
  }
}

function childWindowFixture(
  initialBounds: DisplayRect = { x: 1180, y: 140, width: 360, height: 640 },
  options: { hangOnClose?: boolean } = {},
) {
  const winEvents = new EventEmitter()
  const wcEvents = new EventEmitter()
  let winDestroyed = false
  let contentsDestroyed = false
  let minimized = false
  let maximized = false
  let fullscreen = false
  let focused = true
  let alwaysOnTop = false
  let title = 'Fy1Sync - 弹幕悬浮窗'
  let bounds: DisplayRect = { ...initialBounds }
  let childPopupHandler: ((details: HandlerDetails) => unknown) | undefined

  const webContents = Object.assign(wcEvents, {
    isDestroyed: () => contentsDestroyed,
    setWindowOpenHandler: vi.fn((fn: (details: HandlerDetails) => unknown) => { childPopupHandler = fn }),
  }) as unknown as WebContents

  const setBounds = vi.fn((next: DisplayRect) => { bounds = { ...next } })
  const setTitle = vi.fn((next: string) => { title = next })
  const minimize = vi.fn(() => { minimized = true })
  const restore = vi.fn(() => { minimized = false })
  const show = vi.fn()
  const focus = vi.fn(() => { focused = true })
  const maximize = vi.fn(() => { maximized = true })
  const unmaximize = vi.fn(() => { maximized = false })
  const setAlwaysOnTop = vi.fn((flag: boolean) => { alwaysOnTop = flag })
  const destroy = vi.fn(() => {
    if (winDestroyed && contentsDestroyed) return
    winDestroyed = true
    contentsDestroyed = true
    winEvents.emit('closed')
    wcEvents.emit('destroyed')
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
    isAlwaysOnTop: () => alwaysOnTop,
    getBounds: () => ({ ...bounds }),
    setBounds,
    setTitle,
    getTitle: () => title,
    minimize,
    restore,
    show,
    focus,
    maximize,
    unmaximize,
    setAlwaysOnTop,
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
    minimize,
    restore,
    show,
    focus,
    maximize,
    unmaximize,
    setAlwaysOnTop,
    destroy,
    close,
    getCurrentBounds: () => ({ ...bounds }),
    moveTo: (next: DisplayRect) => { bounds = { ...next }; winEvents.emit('moved') },
    childPopup: (url: string) => childPopupHandler?.({ url, frameName: '' } as HandlerDetails),
  }
}

function screenFixture(initialDisplays: DisplayInfo[]) {
  const events = new EventEmitter()
  const displays = initialDisplays.map((d) => ({ ...d, workArea: { ...d.workArea } }))
  const screen: ScreenLike = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0]!,
    on: (event, listener) => { events.on(event, listener) },
    removeListener: (event, listener) => { events.removeListener(event, listener) },
  }
  return { screen, events }
}

function openAndAttach(
  controller: ChatPopoutController,
  child: ReturnType<typeof childWindowFixture>,
) {
  const details = { url: CHAT_POPOUT_URL, frameName: CHAT_POPOUT_FRAME }
  const response = controller.windowOpenHandler(details as HandlerDetails)
  expect(response).toMatchObject({ action: 'allow', outlivesOpener: false })
  controller.attachCreatedWindow(child.win, details)
  return response
}

describe('chat popout security boundary & controller', () => {
  it('enforces exact /chat-popout document & clipboard permission scopes while excluding it from app/player trust', () => {
    expect(isChatPopoutDocument('app://app/chat-popout')).toBe(true)
    expect(isChatPopoutDocument('app://app/chat-popout/')).toBe(true)
    expect(isChatPopoutDocument('app://app/chat-popout?x=1')).toBe(false)
    expect(isChatPopoutDocument('app://app/secondary-preview')).toBe(false)
    expect(isChatPopoutDocument('https://example.invalid/chat-popout')).toBe(false)

    expect(isAppDocument('app://app/chat-popout')).toBe(false)
    expect(isPlayerDocument('app://app/chat-popout')).toBe(false)

    // Only main-frame clipboard-sanitized-write is granted on /chat-popout.
    expect(allowsAppPermission('clipboard-sanitized-write', {
      trustedWindow: true,
      documentUrl: 'app://app/chat-popout',
      requestingUrl: 'app://app/chat-popout',
      requestingOrigin: 'app://app',
      isMainFrame: true,
    })).toBe(true)
    expect(allowsAppPermission('clipboard-sanitized-write', {
      trustedWindow: true,
      documentUrl: 'app://app/chat-popout',
      requestingUrl: 'app://app/chat-popout',
      requestingOrigin: 'app://app',
      isMainFrame: false,
    })).toBe(false)
    expect(allowsAppPermission('fullscreen', {
      trustedWindow: true,
      documentUrl: 'app://app/chat-popout',
      requestingUrl: 'app://app/chat-popout',
      requestingOrigin: 'app://app',
      isMainFrame: true,
    })).toBe(false)
    expect(allowsAppPermission('notifications', {
      trustedWindow: true,
      documentUrl: 'app://app/chat-popout',
      requestingUrl: 'app://app/chat-popout',
      requestingOrigin: 'app://app',
      isMainFrame: true,
    })).toBe(false)
    expect(allowsAppPermission('clipboard-sanitized-write', {
      trustedWindow: true,
      documentUrl: 'app://app/secondary-preview',
      requestingUrl: 'app://app/secondary-preview',
      requestingOrigin: 'app://app',
      isMainFrame: true,
    })).toBe(false)
  })

  it('allows only /chat-popout + fy1sync-chat-popout with hardened zero-preload webPreferences', () => {
    const owner = ownerFixture()
    const controller = createChatPopoutController(owner.contents, {
      hiddenTestWindows: false,
      overrideBrowserWindowOptions: {
        webPreferences: { preload: '/evil.cjs', nodeIntegration: true, sandbox: false },
      },
    })
    const openExternal = vi.fn(async () => {})
    installExternalNavigation(owner.contents, openExternal, undefined, undefined, controller.windowOpenHandler)

    const allowed = owner.invokePopup(CHAT_POPOUT_URL, CHAT_POPOUT_FRAME) as {
      action: string
      outlivesOpener?: boolean
      overrideBrowserWindowOptions?: { webPreferences?: Record<string, unknown> }
    }
    expect(allowed.action).toBe('allow')
    expect(allowed.outlivesOpener).toBe(false)
    expect(allowed.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
    })
    expect(allowed.overrideBrowserWindowOptions?.webPreferences).not.toHaveProperty('preload')

    // Wrong frame, wrong route, or external URL are denied.
    expect(owner.invokePopup(CHAT_POPOUT_URL, '_blank')).toEqual({ action: 'deny' })
    expect(owner.invokePopup('app://app/secondary-preview', CHAT_POPOUT_FRAME)).toEqual({ action: 'deny' })
    expect(owner.invokePopup('https://example.invalid/', CHAT_POPOUT_FRAME)).toEqual({ action: 'deny' })
  })

  it('toggles and remembers alwaysOnTop across reopen, clamps persisted bounds, and handles focus/minimize/maximize/close', () => {
    const owner = ownerFixture('app://app/player')
    const { screen } = screenFixture([{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }])
    const boundsStore = createPopoutBoundsStore()
    const stateHistory: Array<ChatPopoutWindowState | null> = []
    const controller = createChatPopoutController(owner.contents, {
      hiddenTestWindows: false,
      titleTag: '测试',
      screen,
      ownerWindow: () => owner.ownerWin,
      boundsStore,
      onWindowStateChange: (state) => stateHistory.push(state),
    })

    const child1 = childWindowFixture()
    openAndAttach(controller, child1)
    expect(formatChatPopoutTitle('测试')).toBe('Fy1Sync [测试] - 弹幕悬浮窗')
    expect(controller.getWindowState()?.alwaysOnTop).toBe(false)

    // Toggle alwaysOnTop ON and move bounds.
    const pinned = controller.invokeWindowControl('toggle-always-on-top')
    expect(pinned.ok && pinned.value.alwaysOnTop).toBe(true)
    expect(child1.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating')
    child1.moveTo({ x: 1400, y: 120, width: 400, height: 700 })

    // Minimize -> focus restores + shows + focuses.
    expect(controller.invokeWindowControl('minimize').ok).toBe(true)
    expect(controller.invokeWindowControl('focus').ok).toBe(true)
    expect(child1.restore).toHaveBeenCalledOnce()
    expect(child1.focus).toHaveBeenCalledOnce()

    // Toggle maximize on and off.
    expect(controller.invokeWindowControl('toggle-maximize').ok).toBe(true)
    expect(child1.maximize).toHaveBeenCalledOnce()
    expect(controller.invokeWindowControl('toggle-maximize').ok).toBe(true)
    expect(child1.unmaximize).toHaveBeenCalledOnce()

    // Close and reopen -> remembers alwaysOnTop = true and persisted bounds.
    expect(controller.invokeWindowControl('close').ok).toBe(true)
    expect(controller.currentWindow()).toBeNull()
    expect(stateHistory.at(-1)).toBeNull()

    const child2 = childWindowFixture()
    const reopenResponse = openAndAttach(controller, child2) as {
      overrideBrowserWindowOptions?: { x?: number; y?: number; width?: number; height?: number }
    }
    expect(child2.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating')
    expect(reopenResponse.overrideBrowserWindowOptions).toMatchObject({ x: 1400, y: 120, width: 400, height: 700 })
  })

  it('retains navigation/redirect/webview/popup guards across hung close windows and cleans up on owner navigation', () => {
    vi.useFakeTimers()
    try {
      const owner = ownerFixture('app://app/player')
      const controller = createChatPopoutController(owner.contents, {
        hiddenTestWindows: true,
        closeTimeoutMs: 500,
      })

      const hung = childWindowFixture({ x: 200, y: 120, width: 360, height: 640 }, { hangOnClose: true })
      openAndAttach(controller, hung)
      expect(controller.isPopoutContents(hung.webContents)).toBe(true)

      // Foreign navigation and child popups are blocked even while active.
      const foreignNav = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: foreignNav }, 'https://example.invalid/')
      expect(foreignNav).toHaveBeenCalledOnce()
      expect(hung.childPopup('https://example.invalid/')).toEqual({ action: 'deny' })

      // Owner navigating away to /start initiates close and keeps guards locked during hang.
      owner.events.emit('did-start-navigation', {}, 'app://app/start', true, true)
      expect(hung.close).toHaveBeenCalledOnce()
      expect(controller.currentWindow()).toBeNull()

      const duringCloseSameRoute = vi.fn()
      hung.wcEvents.emit('will-navigate', { preventDefault: duringCloseSameRoute }, CHAT_POPOUT_URL)
      expect(duringCloseSameRoute).toHaveBeenCalledOnce()

      vi.advanceTimersByTime(600)
      expect(hung.destroy).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates control action arguments strictly against prototypes, Proxies, and unknown keys', () => {
    expect(parseChatPopoutWindowControlAction({ action: 'toggle-always-on-top' })).toBe('toggle-always-on-top')
    expect(parseChatPopoutWindowControlAction({ action: 'focus' })).toBe('focus')
    expect(parseChatPopoutWindowControlAction({ action: 'close' })).toBe('close')
    expect(parseChatPopoutWindowControlAction({ action: 'toggle-fullscreen' })).toBeNull()
    expect(parseChatPopoutWindowControlAction({ action: 'focus', extra: 1 })).toBeNull()
    expect(parseChatPopoutWindowControlAction(new Proxy({ action: 'focus' }, {}))).toBeNull()
    expect(parseChatPopoutWindowControlAction(null)).toBeNull()
    expect(parseChatPopoutWindowControlAction(['focus'])).toBeNull()
  })
})
