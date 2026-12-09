import { types as utilTypes } from 'node:util'
import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails, WebContents, WindowOpenHandlerResponse } from 'electron'
import type { ApiResult } from '../src/app/apiClient'
import { mainWindowChrome } from './applicationMenu'
import type { ChatPopoutWindowState } from './contracts'
import type { ChatPopoutWindowControlAction } from './featureContracts'
import {
  chooseInitialPopoutBounds,
  clampBoundsToDisplays,
  createPopoutBoundsStore,
  type DisplayInfo,
  type DisplayRect,
  type PopoutBoundsStore,
  type ScreenLike,
} from './secondaryPopout'
import { CHAT_POPOUT_PATH, isChatPopoutDocument, isPlayerDocument } from './security'
import { formatWindowTitle } from './windowControls'

export { CHAT_POPOUT_PATH, isChatPopoutDocument }
export type { ChatPopoutWindowControlAction }
export const CHAT_POPOUT_URL = `app://app${CHAT_POPOUT_PATH}`
export const CHAT_POPOUT_FRAME = 'fy1sync-chat-popout'
export const CHAT_POPOUT_DEFAULT_SIZE = { width: 360, height: 640 } as const
export const CHAT_POPOUT_MIN_SIZE = { width: 280, height: 340 } as const

const DEFAULT_CLOSE_FORCE_DESTROY_MS = 1_500
const MAXIMIZED_FRAME_SLACK_PX = 32
const ICONIC_COORDINATE_FLOOR = -30_000
const CHAT_POPOUT_CONTROL_ACTIONS = new Set<string>([
  'minimize',
  'toggle-maximize',
  'toggle-always-on-top',
  'focus',
  'close',
])

export function parseChatPopoutWindowControlAction(args: unknown): ChatPopoutWindowControlAction | null {
  try {
    if (!args || typeof args !== 'object' || utilTypes.isProxy(args) || Array.isArray(args)) return null
    const proto = Object.getPrototypeOf(args) as object | null
    if (proto !== Object.prototype && proto !== null) return null
    const keys = Reflect.ownKeys(args)
    if (keys.length !== 1 || keys[0] !== 'action') return null
    const descriptor = Object.getOwnPropertyDescriptor(args, 'action')
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string') return null
    return CHAT_POPOUT_CONTROL_ACTIONS.has(descriptor.value)
      ? (descriptor.value as ChatPopoutWindowControlAction)
      : null
  } catch {
    return null
  }
}

function sameChatWindowState(a: ChatPopoutWindowState | null, b: ChatPopoutWindowState | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.maximized === b.maximized
    && a.fullscreen === b.fullscreen
    && a.focused === b.focused
    && a.alwaysOnTop === b.alwaysOnTop
    && a.titleTag === b.titleTag
}

export function formatChatPopoutTitle(titleTag?: string, suffix = '弹幕悬浮窗'): string {
  const normalized = titleTag?.trim()
  if (suffix === '弹幕悬浮窗') return formatWindowTitle('chat-popout', normalized || undefined)
  return normalized ? `Fy1Sync [${normalized}] - ${suffix}` : `Fy1Sync - ${suffix}`
}

function applyTagToChatPopoutTitle(rawTitle: string, titleTag?: string): string {
  const normalized = titleTag?.trim()
  if (!normalized) return rawTitle
  const prefix = `Fy1Sync [${normalized}]`
  if (rawTitle === prefix || rawTitle.startsWith(`${prefix} - `)) return rawTitle
  if (rawTitle.startsWith('Fy1Sync - ')) {
    return `${prefix} - ${rawTitle.slice('Fy1Sync - '.length)}`
  }
  return formatChatPopoutTitle(normalized)
}

function hasTrustedPlayerOwnerUrl(contents: WebContents): boolean {
  let checked = false
  const mainFrameUrl = (contents as { mainFrame?: { url?: unknown } | null }).mainFrame?.url
  if (typeof mainFrameUrl === 'string' && mainFrameUrl.length > 0) {
    checked = true
    if (!isPlayerDocument(mainFrameUrl)) return false
  }
  if (typeof contents.getURL === 'function') {
    const currentUrl = contents.getURL()
    checked = true
    if (!isPlayerDocument(currentUrl)) return false
  }
  return checked
}

function validRect(rect: Partial<DisplayRect> | null | undefined): rect is DisplayRect {
  return !!rect
    && typeof rect.x === 'number' && Number.isFinite(rect.x)
    && typeof rect.y === 'number' && Number.isFinite(rect.y)
    && typeof rect.width === 'number' && Number.isFinite(rect.width) && rect.width > 0
    && typeof rect.height === 'number' && Number.isFinite(rect.height) && rect.height > 0
}

function sameRect(a: DisplayRect, b: DisplayRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function isMaximizedOnVisibleDisplay(bounds: DisplayRect, displays: readonly DisplayInfo[]): boolean {
  const usable = displays.filter((d) => validRect(d?.workArea))
  const area = usable.find((d) => {
    const x1 = Math.max(bounds.x, d.workArea.x)
    const y1 = Math.max(bounds.y, d.workArea.y)
    const x2 = Math.min(bounds.x + bounds.width, d.workArea.x + d.workArea.width)
    const y2 = Math.min(bounds.y + bounds.height, d.workArea.y + d.workArea.height)
    const overlap = x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0
    return overlap >= bounds.width * bounds.height * 0.7
  })?.workArea
  if (!area) return false
  return bounds.x >= area.x - MAXIMIZED_FRAME_SLACK_PX
    && bounds.y >= area.y - MAXIMIZED_FRAME_SLACK_PX
    && bounds.x + bounds.width <= area.x + area.width + MAXIMIZED_FRAME_SLACK_PX
    && bounds.y + bounds.height <= area.y + area.height + MAXIMIZED_FRAME_SLACK_PX
}

export interface ChatPopoutWindowOptions {
  hiddenTestWindows: boolean
  icon?: string
  titleTag?: string
  platform?: NodeJS.Platform
  closeTimeoutMs?: number
  screen?: ScreenLike
  ownerWindow?: () => BrowserWindow | null
  boundsStore?: PopoutBoundsStore
  isAuthorizedOwner?: () => boolean
  getOwnerGeneration?: () => number
  onActiveChange?: (active: boolean) => void
  onWindowActivity?: () => void
  onWindowStateChange?: (state: ChatPopoutWindowState | null) => void
  overrideBrowserWindowOptions?: Partial<BrowserWindowConstructorOptions>
}

export interface ChatPopoutController {
  isPopoutOpenDetails: (details: { url: string; frameName?: string }) => boolean
  windowOpenHandler: (details: HandlerDetails) => WindowOpenHandlerResponse | null
  attachCreatedWindow: (win: BrowserWindow, details?: { url: string; frameName?: string }) => void
  rejectUnexpectedWindow: (win: BrowserWindow) => void
  currentWindow: () => BrowserWindow | null
  getWindowState: () => ChatPopoutWindowState | null
  invokeWindowControl: (action: ChatPopoutWindowControlAction) => ApiResult<ChatPopoutWindowState>
  close: (force?: boolean) => void
  dispose: () => void
  isPopoutContents: (contents: WebContents | null | undefined) => boolean
}

interface PendingCreationPermit {
  ownerGen: number
  externalGen: number | null
  url: string
  frameName: string
}

interface SecurityGuardEntry {
  contents: WebContents
  release: () => void
}

interface ClosingEntry {
  timer: ReturnType<typeof setTimeout> | null
  release: () => void
}

/**
 * Allows an authorized, presented Player document (`/` or `/player`) to open at most one
 * controlled same-origin floating danmaku popout window (`/chat-popout`).
 *
 * Security & trust model mirrors `electron/secondaryPopout.ts`:
 * - Preload-free sandboxed child window excluded from `isAppDocument` and IPC trust;
 * - Window controls (`minimize`, `toggle-maximize`, `toggle-always-on-top`, `focus`, `close`)
 *   are strictly proxied through the authorized owner window's IPC;
 * - Navigation, redirect, webview, and popup guards remain active until `closed` / `destroyed`.
 */
export function createChatPopoutController(
  ownerContents: WebContents,
  options: ChatPopoutWindowOptions,
): ChatPopoutController {
  const boundsStore = options.boundsStore ?? createPopoutBoundsStore()
  let activeWindow: BrowserWindow | null = null
  let detachActiveHooks: (() => void) | null = null
  let disposed = false
  let lastReportedActive = false
  let lastReportedWindowState: ChatPopoutWindowState | null | undefined = undefined
  let rememberedAlwaysOnTop = false
  let ownerGeneration = 0
  let pendingPermit: PendingCreationPermit | null = null
  const closeTimeoutMs = typeof options.closeTimeoutMs === 'number' && options.closeTimeoutMs >= 0
    ? options.closeTimeoutMs
    : DEFAULT_CLOSE_FORCE_DESTROY_MS
  const closingWindows = new Map<BrowserWindow, ClosingEntry>()
  const securityGuards = new Map<BrowserWindow, SecurityGuardEntry>()

  const invalidatePermits = (): void => {
    ownerGeneration += 1
    pendingPermit = null
  }

  const notifyWindowActivity = (): void => {
    try { options.onWindowActivity?.() } catch { /* Isolate observer callbacks. */ }
  }

  const readWindowState = (win: BrowserWindow): ChatPopoutWindowState => {
    const titleTag = options.titleTag?.trim()
    const alwaysOnTop = typeof win.isAlwaysOnTop === 'function' ? Boolean(win.isAlwaysOnTop()) : rememberedAlwaysOnTop
    return {
      maximized: typeof win.isMaximized === 'function' ? Boolean(win.isMaximized()) : false,
      fullscreen: typeof win.isFullScreen === 'function' ? Boolean(win.isFullScreen()) : false,
      focused: typeof win.isFocused === 'function' ? Boolean(win.isFocused()) : false,
      alwaysOnTop,
      ...(titleTag ? { titleTag } : {}),
    }
  }

  const emitWindowState = (next: ChatPopoutWindowState | null): void => {
    if (lastReportedWindowState !== undefined && sameChatWindowState(lastReportedWindowState, next)) return
    lastReportedWindowState = next ? { ...next } : null
    try { options.onWindowStateChange?.(next ? { ...next } : null) } catch { /* Isolate observer callbacks. */ }
  }

  const isOwnerAllowed = (): boolean => {
    if (disposed) return false
    try {
      if (ownerContents.isDestroyed()) return false
      if (!hasTrustedPlayerOwnerUrl(ownerContents)) return false
      if (options.isAuthorizedOwner && options.isAuthorizedOwner() !== true) return false
      return true
    } catch {
      return false
    }
  }

  const syncActiveState = (): void => {
    const active = activeWindow !== null && !activeWindow.isDestroyed()
    if (active !== lastReportedActive) {
      lastReportedActive = active
      try { options.onActiveChange?.(active) } catch { /* Isolate observer callbacks. */ }
    }
    notifyWindowActivity()
  }

  const readDisplays = (): { displays: readonly DisplayInfo[]; primary: DisplayInfo | null } => {
    if (!options.screen) return { displays: [], primary: null }
    try {
      return { displays: options.screen.getAllDisplays(), primary: options.screen.getPrimaryDisplay() }
    } catch {
      return { displays: [], primary: null }
    }
  }

  const readOwnerBounds = (): DisplayRect | null => {
    try {
      const owner = options.ownerWindow?.()
      if (!owner || owner.isDestroyed() || typeof owner.getBounds !== 'function') return null
      const rect = owner.getBounds()
      return validRect(rect) ? rect : null
    } catch {
      return null
    }
  }

  const ensureActiveWindowVisible = (): void => {
    const win = activeWindow
    if (!win || win.isDestroyed() || typeof win.getBounds !== 'function' || typeof win.setBounds !== 'function') return
    const { displays } = readDisplays()
    if (displays.length === 0) return
    const saved = boundsStore.get()
    if (saved) boundsStore.set(clampBoundsToDisplays(saved, displays, CHAT_POPOUT_MIN_SIZE))
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) return
      const current = win.getBounds()
      if (!validRect(current)) return
      if (typeof win.isMaximized === 'function' && win.isMaximized()) {
        if (isMaximizedOnVisibleDisplay(current, displays)) return
        win.unmaximize()
        const latestSaved = boundsStore.get()
        win.setBounds(clampBoundsToDisplays(latestSaved ?? current, displays, CHAT_POPOUT_MIN_SIZE))
        return
      }
      const latestSaved = boundsStore.get()
      const sourceRect = current.x <= ICONIC_COORDINATE_FLOOR || current.y <= ICONIC_COORDINATE_FLOOR
        ? (latestSaved ?? current)
        : current
      const clamped = clampBoundsToDisplays(sourceRect, displays, CHAT_POPOUT_MIN_SIZE)
      if (!sameRect(current, clamped)) win.setBounds(clamped)
    } catch { /* Window tearing down. */ }
  }

  const releaseActiveHooks = (): void => {
    const release = detachActiveHooks
    detachActiveHooks = null
    try { release?.() } catch { /* Ignore cleanup races. */ }
  }

  const maybeReleaseGuardIfDestroyed = (win: BrowserWindow): void => {
    const guard = securityGuards.get(win)
    if (!guard) return
    let winGone = false
    let contentsGone = false
    try { winGone = win.isDestroyed() } catch { winGone = true }
    try { contentsGone = guard.contents.isDestroyed() } catch { contentsGone = true }
    if (winGone && contentsGone) guard.release()
  }

  const clearClosingEntry = (win: BrowserWindow): void => {
    const entry = closingWindows.get(win)
    if (!entry) return
    closingWindows.delete(win)
    if (entry.timer !== null) clearTimeout(entry.timer)
    try { entry.release() } catch { /* Ignore cleanup races. */ }
  }

  const forceDestroyWindow = (win: BrowserWindow): void => {
    clearClosingEntry(win)
    try {
      if (!win.isDestroyed() && typeof win.destroy === 'function') win.destroy()
    } catch { /* Already destroyed. */ }
    maybeReleaseGuardIfDestroyed(win)
  }

  const installSecurityGuards = (win: BrowserWindow): boolean => {
    if (securityGuards.has(win)) return true
    let contents: WebContents
    try {
      contents = win.webContents
      if (!contents || contents.isDestroyed()) {
        forceDestroyWindow(win)
        return false
      }
    } catch {
      forceDestroyWindow(win)
      return false
    }

    const blockNavigation = (event: { preventDefault(): void }, url: string): void => {
      if (!disposed && activeWindow === win && isChatPopoutDocument(url)) return
      event.preventDefault()
    }
    const blockWebview = (event: { preventDefault(): void }): void => event.preventDefault()

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      if (securityGuards.get(win)?.release === release) securityGuards.delete(win)
      if (typeof contents.removeListener === 'function') {
        try { contents.removeListener('will-navigate', blockNavigation) } catch { /* Destroyed. */ }
        try { contents.removeListener('will-redirect', blockNavigation) } catch { /* Destroyed. */ }
        try { contents.removeListener('will-attach-webview', blockWebview) } catch { /* Destroyed. */ }
        try { contents.removeListener('destroyed', release) } catch { /* Destroyed. */ }
      }
      if (typeof win.removeListener === 'function') {
        try { win.removeListener('closed', release) } catch { /* Destroyed. */ }
      }
    }

    try {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('will-navigate', blockNavigation)
      contents.on('will-redirect', blockNavigation)
      contents.on('will-attach-webview', blockWebview)
      securityGuards.set(win, { contents, release })
      if (typeof win.once === 'function') win.once('closed', release)
      if (typeof contents.once === 'function') contents.once('destroyed', release)
      return true
    } catch {
      release()
      forceDestroyWindow(win)
      return false
    }
  }

  const beginClosingWindow = (win: BrowserWindow, closeOptions: { force: boolean; callClose: boolean }): void => {
    const wasActive = activeWindow === win
    if (wasActive) {
      activeWindow = null
      releaseActiveHooks()
      emitWindowState(null)
      syncActiveState()
    }

    let alreadyDestroyed = false
    try { alreadyDestroyed = win.isDestroyed() } catch { alreadyDestroyed = true }
    if (alreadyDestroyed) {
      clearClosingEntry(win)
      maybeReleaseGuardIfDestroyed(win)
      return
    }

    if (closeOptions.force) {
      const hadClosingEntry = closingWindows.has(win)
      if (!hadClosingEntry && closeOptions.callClose) {
        closingWindows.set(win, { timer: null, release: () => {} })
        try { win.close() } catch { /* Fall through. */ }
      }
      forceDestroyWindow(win)
      return
    }

    if (!closingWindows.has(win)) {
      const onClosed = (): void => {
        clearClosingEntry(win)
        notifyWindowActivity()
      }
      if (typeof win.once === 'function') win.once('closed', onClosed)
      const release = (): void => {
        if (typeof win.removeListener === 'function') {
          try { win.removeListener('closed', onClosed) } catch { /* Destroyed. */ }
        }
      }
      closingWindows.set(win, { timer: null, release })
    }

    if (closeOptions.callClose) {
      try {
        win.close()
      } catch {
        forceDestroyWindow(win)
        return
      }
      let destroyedAfterClose = false
      try { destroyedAfterClose = win.isDestroyed() } catch { destroyedAfterClose = true }
      if (destroyedAfterClose) {
        clearClosingEntry(win)
        maybeReleaseGuardIfDestroyed(win)
        return
      }
    }

    const existing = closingWindows.get(win)
    if (existing && existing.timer === null) {
      const timer = setTimeout(() => {
        forceDestroyWindow(win)
        notifyWindowActivity()
      }, closeTimeoutMs)
      timer.unref?.()
      existing.timer = timer
    }
  }

  const close = (force = false): void => {
    invalidatePermits()
    const current = activeWindow
    if (force) {
      const targets = new Set<BrowserWindow>(closingWindows.keys())
      if (current) targets.add(current)
      for (const target of targets) {
        beginClosingWindow(target, { force: true, callClose: !closingWindows.has(target) })
      }
    } else if (current) {
      beginClosingWindow(current, { force: false, callClose: true })
    }
  }

  const onOwnerNavigation = (_event: unknown, url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (!isMainFrame) return
    if (!isInPlace || !isPlayerDocument(url)) close(false)
  }
  const onOwnerGone = (): void => close(true)
  const onOwnerDestroyed = (): void => close(true)
  if (typeof ownerContents.on === 'function') {
    ownerContents.on('did-start-navigation', onOwnerNavigation)
    ownerContents.on('render-process-gone', onOwnerGone)
  }
  if (typeof ownerContents.once === 'function') {
    ownerContents.once('destroyed', onOwnerDestroyed)
  }
  const detachOwnerHooks = (): void => {
    if (typeof ownerContents.removeListener === 'function') {
      try { ownerContents.removeListener('did-start-navigation', onOwnerNavigation) } catch { /* Destroyed. */ }
      try { ownerContents.removeListener('render-process-gone', onOwnerGone) } catch { /* Destroyed. */ }
      try { ownerContents.removeListener('destroyed', onOwnerDestroyed) } catch { /* Destroyed. */ }
    }
  }

  const dispose = (): void => {
    disposed = true
    detachOwnerHooks()
    close(true)
  }

  const isPopoutOpenDetails = (details: { url: string; frameName?: string }): boolean =>
    details.frameName === CHAT_POPOUT_FRAME && isChatPopoutDocument(details.url)

  const windowOpenHandler = (details: HandlerDetails): WindowOpenHandlerResponse | null => {
    if (!isPopoutOpenDetails(details)) return null
    if (!isOwnerAllowed()) return { action: 'deny' }
    close(false)

    const externalGen = options.getOwnerGeneration ? options.getOwnerGeneration() : null
    pendingPermit = {
      ownerGen: ownerGeneration,
      externalGen,
      url: details.url,
      frameName: details.frameName ?? '',
    }

    const { displays, primary } = readDisplays()
    const {
      webPreferences: _ignoredWebPreferences,
      titleBarStyle: _ignoredTitleBarStyle,
      frame: _ignoredFrame,
      thickFrame: _ignoredThickFrame,
      trafficLightPosition: _ignoredTrafficLightPosition,
      titleBarOverlay: _ignoredTitleBarOverlay,
      ...safeOverride
    } = options.overrideBrowserWindowOptions ?? {}

    const ownerBounds = readOwnerBounds()
    const savedBounds = boundsStore.get()
    const defaultOverride = savedBounds
      ? {
          x: safeOverride.x,
          y: safeOverride.y,
          width: safeOverride.width,
          height: safeOverride.height,
        }
      : ownerBounds
        ? {
            x: safeOverride.x ?? ownerBounds.x + ownerBounds.width - CHAT_POPOUT_DEFAULT_SIZE.width - 24,
            y: safeOverride.y ?? ownerBounds.y + 48,
            width: safeOverride.width ?? CHAT_POPOUT_DEFAULT_SIZE.width,
            height: safeOverride.height ?? Math.min(CHAT_POPOUT_DEFAULT_SIZE.height, Math.max(CHAT_POPOUT_MIN_SIZE.height, ownerBounds.height - 96)),
          }
        : {
            x: safeOverride.x,
            y: safeOverride.y,
            width: safeOverride.width ?? CHAT_POPOUT_DEFAULT_SIZE.width,
            height: safeOverride.height ?? CHAT_POPOUT_DEFAULT_SIZE.height,
          }

    const initialBounds = displays.length > 0 || primary
      ? clampBoundsToDisplays(
          chooseInitialPopoutBounds({
            lastBounds: savedBounds,
            ownerBounds,
            displays,
            primaryDisplay: primary,
            override: defaultOverride,
          }),
          displays.length > 0 ? displays : (primary ? [primary] : []),
          CHAT_POPOUT_MIN_SIZE,
        )
      : {
          width: defaultOverride.width ?? savedBounds?.width ?? CHAT_POPOUT_DEFAULT_SIZE.width,
          height: defaultOverride.height ?? savedBounds?.height ?? CHAT_POPOUT_DEFAULT_SIZE.height,
          ...(typeof (defaultOverride.x ?? savedBounds?.x) === 'number' ? { x: defaultOverride.x ?? savedBounds?.x } : {}),
          ...(typeof (defaultOverride.y ?? savedBounds?.y) === 'number' ? { y: defaultOverride.y ?? savedBounds?.y } : {}),
        }

    const baseOptions: BrowserWindowConstructorOptions = {
      ...safeOverride,
      ...initialBounds,
      ...mainWindowChrome(options.platform ?? process.platform),
      minWidth: CHAT_POPOUT_MIN_SIZE.width,
      minHeight: CHAT_POPOUT_MIN_SIZE.height,
      alwaysOnTop: rememberedAlwaysOnTop,
      show: !options.hiddenTestWindows,
      autoHideMenuBar: true,
      title: formatChatPopoutTitle(options.titleTag),
      backgroundColor: '#0d0d0f',
      ...(options.icon ? { icon: options.icon } : {}),
      ...(options.hiddenTestWindows ? { skipTaskbar: true, focusable: false, fullscreenable: false } : {}),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        backgroundThrottling: false,
        offscreen: false,
      },
    }
    return {
      action: 'allow',
      outlivesOpener: false,
      overrideBrowserWindowOptions: baseOptions,
    }
  }

  const rejectUnexpectedWindow = (win: BrowserWindow): void => {
    installSecurityGuards(win)
    beginClosingWindow(win, { force: true, callClose: false })
  }

  const attachCreatedWindow = (win: BrowserWindow, details?: { url: string; frameName?: string }): void => {
    if (activeWindow === win) return
    if (!installSecurityGuards(win)) return

    const permit = pendingPermit
    pendingPermit = null
    const externalGenValid = !options.getOwnerGeneration
      || (permit !== null && options.getOwnerGeneration() === permit.externalGen)
    const detailsValid = !details
      || (permit !== null && details.url === permit.url && (details.frameName ?? '') === permit.frameName)
    if (
      disposed
      || permit === null
      || permit.ownerGen !== ownerGeneration
      || !externalGenValid
      || !detailsValid
      || !isOwnerAllowed()
    ) {
      beginClosingWindow(win, { force: true, callClose: false })
      return
    }

    if (activeWindow && !activeWindow.isDestroyed()) {
      beginClosingWindow(activeWindow, { force: false, callClose: true })
    } else {
      releaseActiveHooks()
    }
    clearClosingEntry(win)
    activeWindow = win

    const titleTag = options.titleTag?.trim()
    if (titleTag && typeof win.setTitle === 'function') {
      try { win.setTitle(formatChatPopoutTitle(titleTag)) } catch { /* Closing race. */ }
    }
    if (rememberedAlwaysOnTop && typeof win.setAlwaysOnTop === 'function') {
      try { win.setAlwaysOnTop(true, 'floating') } catch { /* Closing race. */ }
    }

    const onPageTitleUpdated = (event: { preventDefault(): void }, nextTitle: string): void => {
      if (!titleTag) return
      const tagged = applyTagToChatPopoutTitle(nextTitle, titleTag)
      if (tagged !== nextTitle) {
        event.preventDefault()
        try { win.setTitle?.(tagged) } catch { /* Closing race. */ }
      }
    }

    const recordNormalBounds = (): void => {
      if (activeWindow !== win || win.isDestroyed()) return
      try {
        if (typeof win.isMinimized === 'function' && win.isMinimized()) return
        if (typeof win.isMaximized === 'function' && win.isMaximized()) return
        if (typeof win.isFullScreen === 'function' && win.isFullScreen()) return
        const current = win.getBounds()
        if (!validRect(current) || current.x <= ICONIC_COORDINATE_FLOOR || current.y <= ICONIC_COORDINATE_FLOOR) return
        const { displays } = readDisplays()
        boundsStore.set(displays.length > 0 ? clampBoundsToDisplays(current, displays, CHAT_POPOUT_MIN_SIZE) : current)
      } catch { /* Closing race. */ }
    }

    const publishState = (): void => {
      if (activeWindow !== win || win.isDestroyed()) return
      try {
        emitWindowState(readWindowState(win))
        notifyWindowActivity()
      } catch { /* Closing race. */ }
    }

    const onClose = (): void => {
      recordNormalBounds()
      beginClosingWindow(win, { force: false, callClose: false })
    }
    const onClosed = (): void => {
      if (activeWindow === win) {
        activeWindow = null
        releaseActiveHooks()
        emitWindowState(null)
        syncActiveState()
      }
      clearClosingEntry(win)
    }

    const emitter: NodeJS.EventEmitter = win
    const stateEvents = ['maximize', 'unmaximize', 'focus', 'blur', 'minimize', 'restore', 'show', 'hide', 'always-on-top-changed'] as const
    const boundsEvents = ['move', 'moved', 'resize', 'resized'] as const
    for (const eventName of stateEvents) emitter.on(eventName, publishState)
    for (const eventName of boundsEvents) emitter.on(eventName, recordNormalBounds)
    win.on('page-title-updated', onPageTitleUpdated)
    win.on('close', onClose)
    win.once('closed', onClosed)

    const onDisplayChanged = (): void => ensureActiveWindowVisible()
    options.screen?.on?.('display-removed', onDisplayChanged)
    options.screen?.on?.('display-metrics-changed', onDisplayChanged)

    detachActiveHooks = () => {
      for (const eventName of stateEvents) {
        try { emitter.removeListener(eventName, publishState) } catch { /* Destroyed. */ }
      }
      for (const eventName of boundsEvents) {
        try { emitter.removeListener(eventName, recordNormalBounds) } catch { /* Destroyed. */ }
      }
      try { win.removeListener('page-title-updated', onPageTitleUpdated) } catch { /* Destroyed. */ }
      try { win.removeListener('close', onClose) } catch { /* Destroyed. */ }
      try { win.removeListener('closed', onClosed) } catch { /* Destroyed. */ }
      try { options.screen?.removeListener?.('display-removed', onDisplayChanged) } catch { /* Destroyed. */ }
      try { options.screen?.removeListener?.('display-metrics-changed', onDisplayChanged) } catch { /* Destroyed. */ }
    }

    syncActiveState()
    publishState()
  }

  const currentWindow = (): BrowserWindow | null => {
    if (!activeWindow || activeWindow.isDestroyed()) return null
    return activeWindow
  }

  const getWindowState = (): ChatPopoutWindowState | null => {
    const win = currentWindow()
    if (!win) return null
    try { return readWindowState(win) } catch { return null }
  }

  const invokeWindowControl = (action: ChatPopoutWindowControlAction): ApiResult<ChatPopoutWindowState> => {
    if (!CHAT_POPOUT_CONTROL_ACTIONS.has(action)) {
      return { ok: false, code: 'invalid-arguments', message: '弹幕悬浮窗控制参数无效' }
    }
    const win = currentWindow()
    if (!win) return { ok: false, code: 'not-available', message: '弹幕悬浮窗未打开' }
    try {
      if (action === 'close') {
        const lastState = readWindowState(win)
        beginClosingWindow(win, { force: false, callClose: true })
        return { ok: true, value: lastState }
      }
      if (action === 'minimize') {
        win.minimize()
      } else if (action === 'toggle-maximize') {
        if (win.isMaximized()) win.unmaximize()
        else win.maximize()
      } else if (action === 'toggle-always-on-top') {
        const nextTop = !(typeof win.isAlwaysOnTop === 'function' ? win.isAlwaysOnTop() : rememberedAlwaysOnTop)
        rememberedAlwaysOnTop = nextTop
        if (typeof win.setAlwaysOnTop === 'function') {
          win.setAlwaysOnTop(nextTop, 'floating')
        }
      } else if (action === 'focus') {
        if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore()
        if (typeof win.show === 'function') win.show()
        if (typeof win.focus === 'function') win.focus()
      }
      const next = readWindowState(win)
      emitWindowState(next)
      notifyWindowActivity()
      return { ok: true, value: next }
    } catch {
      return { ok: false, code: 'not-available', message: '弹幕悬浮窗控制失败' }
    }
  }

  const isPopoutContents = (contents: WebContents | null | undefined): boolean => {
    if (!contents) return false
    const win = currentWindow()
    if (!win) return false
    try {
      return win.webContents === contents
    } catch {
      return false
    }
  }

  return {
    isPopoutOpenDetails,
    windowOpenHandler,
    attachCreatedWindow,
    rejectUnexpectedWindow,
    currentWindow,
    getWindowState,
    invokeWindowControl,
    close,
    dispose,
    isPopoutContents,
  }
}
