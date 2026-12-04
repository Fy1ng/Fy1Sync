import { types as utilTypes } from 'node:util'
import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails, WebContents, WindowOpenHandlerResponse } from 'electron'
import type { ApiResult } from '../src/app/apiClient'
import { mainWindowChrome } from './applicationMenu'
import type { WindowState } from './contracts'
import type { SecondaryPopoutWindowControlAction } from './featureContracts'
import { isPlayerDocument, isSecondaryPopoutDocument, SECONDARY_POPOUT_PATH } from './security'
import { formatWindowTitle } from './windowControls'

export { isPlayerDocument, isSecondaryPopoutDocument, SECONDARY_POPOUT_PATH }
export type { SecondaryPopoutWindowControlAction }
export const SECONDARY_POPOUT_URL = `app://app${SECONDARY_POPOUT_PATH}`
export const SECONDARY_POPOUT_FRAME = 'fy1sync-secondary-preview'
export const SECONDARY_POPOUT_DEFAULT_SIZE = { width: 640, height: 360 } as const
export const SECONDARY_POPOUT_MIN_SIZE = { width: 280, height: 160 } as const
const DEFAULT_CLOSE_FORCE_DESTROY_MS = 1_500
// Windows DWM expands maximized standard-frame windows outward by ~8px (up to ~24px at high DPI),
// which slightly overhangs into adjacent monitors even when legitimately maximized.
const MAXIMIZED_FRAME_SLACK_PX = 32
const ICONIC_COORDINATE_FLOOR = -30_000
const POPOUT_WINDOW_CONTROL_ACTIONS = new Set<string>(['minimize', 'toggle-maximize', 'exit-fullscreen', 'close'])

export function parsePopoutWindowControlAction(args: unknown): SecondaryPopoutWindowControlAction | null {
  try {
    if (!args || typeof args !== 'object' || utilTypes.isProxy(args) || Array.isArray(args)) return null
    const proto = Object.getPrototypeOf(args) as object | null
    if (proto !== Object.prototype && proto !== null) return null
    const keys = Reflect.ownKeys(args)
    if (keys.length !== 1 || keys[0] !== 'action') return null
    const descriptor = Object.getOwnPropertyDescriptor(args, 'action')
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string') return null
    return POPOUT_WINDOW_CONTROL_ACTIONS.has(descriptor.value)
      ? (descriptor.value as SecondaryPopoutWindowControlAction)
      : null
  } catch {
    return null
  }
}

function sameWindowState(a: WindowState | null, b: WindowState | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.maximized === b.maximized
    && a.fullscreen === b.fullscreen
    && a.focused === b.focused
    && a.titleTag === b.titleTag
}

export function formatSecondaryPopoutTitle(titleTag?: string, suffix = '副画面'): string {
  const normalized = titleTag?.trim()
  if (suffix === '副画面') return formatWindowTitle('popout', normalized || undefined)
  return normalized ? `Fy1Sync [${normalized}] - ${suffix}` : `Fy1Sync - ${suffix}`
}

function applyTagToPopoutDocumentTitle(rawTitle: string, titleTag?: string): string {
  const normalized = titleTag?.trim()
  if (!normalized) return rawTitle
  const prefix = `Fy1Sync [${normalized}]`
  if (rawTitle === prefix || rawTitle.startsWith(`${prefix} - `)) return rawTitle
  if (rawTitle.startsWith('Fy1Sync - ')) {
    return `${prefix} - ${rawTitle.slice('Fy1Sync - '.length)}`
  }
  return formatSecondaryPopoutTitle(normalized)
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

export interface DisplayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DisplayInfo {
  id?: number
  workArea: DisplayRect
}

export interface ScreenLike {
  getAllDisplays(): readonly DisplayInfo[]
  getPrimaryDisplay(): DisplayInfo
  getDisplayMatching?(rect: DisplayRect): DisplayInfo
  on?(event: 'display-removed' | 'display-metrics-changed', listener: () => void): void
  removeListener?(event: 'display-removed' | 'display-metrics-changed', listener: () => void): void
}

export interface PopoutBoundsStore {
  get(): DisplayRect | null
  set(rect: DisplayRect | null): void
}

export function createPopoutBoundsStore(): PopoutBoundsStore {
  let saved: DisplayRect | null = null
  return {
    get: () => (saved ? { ...saved } : null),
    set: (rect) => { saved = rect ? { ...rect } : null },
  }
}

function validRect(rect: Partial<DisplayRect> | null | undefined): rect is DisplayRect {
  return !!rect
    && typeof rect.x === 'number' && Number.isFinite(rect.x)
    && typeof rect.y === 'number' && Number.isFinite(rect.y)
    && typeof rect.width === 'number' && Number.isFinite(rect.width) && rect.width > 0
    && typeof rect.height === 'number' && Number.isFinite(rect.height) && rect.height > 0
}

function intersectionArea(a: DisplayRect, b: DisplayRect): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  return x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0
}

function centerDistanceSq(a: DisplayRect, b: DisplayRect): number {
  const dx = (a.x + a.width / 2) - (b.x + b.width / 2)
  const dy = (a.y + a.height / 2) - (b.y + b.height / 2)
  return dx * dx + dy * dy
}

function pickTargetDisplay(bounds: DisplayRect, displays: readonly DisplayInfo[]): DisplayInfo | null {
  const usable = displays.filter(display => validRect(display?.workArea))
  if (usable.length === 0) return null
  let best = usable[0]!
  let bestOverlap = intersectionArea(bounds, best.workArea)
  for (let index = 1; index < usable.length; index += 1) {
    const candidate = usable[index]!
    const overlap = intersectionArea(bounds, candidate.workArea)
    if (overlap > bestOverlap) {
      best = candidate
      bestOverlap = overlap
    }
  }
  if (bestOverlap > 0) return best
  let nearest = usable[0]!
  let bestDistance = centerDistanceSq(bounds, nearest.workArea)
  for (let index = 1; index < usable.length; index += 1) {
    const candidate = usable[index]!
    const distance = centerDistanceSq(bounds, candidate.workArea)
    if (distance < bestDistance) {
      nearest = candidate
      bestDistance = distance
    }
  }
  return nearest
}

/**
 * Clamps a popout window rectangle so both its size and full frame remain inside
 * a visible display work area even after a secondary monitor disconnects or scales.
 */
export function clampBoundsToDisplays(
  bounds: DisplayRect,
  displays: readonly DisplayInfo[],
  minSize: { width: number; height: number } = SECONDARY_POPOUT_MIN_SIZE,
): DisplayRect {
  const fallbackWidth = Math.max(minSize.width, Math.round(Number.isFinite(bounds.width) ? bounds.width : SECONDARY_POPOUT_DEFAULT_SIZE.width))
  const fallbackHeight = Math.max(minSize.height, Math.round(Number.isFinite(bounds.height) ? bounds.height : SECONDARY_POPOUT_DEFAULT_SIZE.height))
  const normalized: DisplayRect = {
    x: Number.isFinite(bounds.x) ? Math.round(bounds.x) : 0,
    y: Number.isFinite(bounds.y) ? Math.round(bounds.y) : 0,
    width: fallbackWidth,
    height: fallbackHeight,
  }
  const target = pickTargetDisplay(normalized, displays)
  if (!target) return normalized
  const area = target.workArea
  const minW = Math.min(minSize.width, Math.max(1, Math.floor(area.width)))
  const minH = Math.min(minSize.height, Math.max(1, Math.floor(area.height)))
  const width = Math.min(Math.max(normalized.width, minW), Math.floor(area.width))
  const height = Math.min(Math.max(normalized.height, minH), Math.floor(area.height))
  const maxX = Math.floor(area.x + area.width - width)
  const maxY = Math.floor(area.y + area.height - height)
  const x = Math.min(Math.max(normalized.x, Math.floor(area.x)), maxX)
  const y = Math.min(Math.max(normalized.y, Math.floor(area.y)), maxY)
  return { x, y, width, height }
}

/**
 * Picks safe initial bounds for opening the secondary preview popout:
 * restores the last remembered bounds if valid, otherwise prefers an available
 * secondary display (centered) and falls back to the primary display work area.
 */
export function chooseInitialPopoutBounds(options: {
  lastBounds?: DisplayRect | null
  ownerBounds?: DisplayRect | null
  displays: readonly DisplayInfo[]
  primaryDisplay?: DisplayInfo | null
  override?: Partial<DisplayRect>
}): DisplayRect {
  const usable = options.displays.filter(display => validRect(display?.workArea))
  const allDisplays = usable.length > 0 ? usable : (options.primaryDisplay && validRect(options.primaryDisplay.workArea) ? [options.primaryDisplay] : [])
  const width = typeof options.override?.width === 'number' && Number.isFinite(options.override.width)
    ? options.override.width
    : options.lastBounds?.width ?? SECONDARY_POPOUT_DEFAULT_SIZE.width
  const height = typeof options.override?.height === 'number' && Number.isFinite(options.override.height)
    ? options.override.height
    : options.lastBounds?.height ?? SECONDARY_POPOUT_DEFAULT_SIZE.height

  if (typeof options.override?.x === 'number' && Number.isFinite(options.override.x)
    && typeof options.override?.y === 'number' && Number.isFinite(options.override.y)) {
    return clampBoundsToDisplays({ x: options.override.x, y: options.override.y, width, height }, allDisplays)
  }

  if (validRect(options.lastBounds)) {
    return clampBoundsToDisplays({ ...options.lastBounds, width, height }, allDisplays)
  }

  const ownerDisplay = validRect(options.ownerBounds) ? pickTargetDisplay(options.ownerBounds, allDisplays) : null
  const secondaryDisplay = ownerDisplay
    ? allDisplays.find(display => display !== ownerDisplay && (display.id === undefined || ownerDisplay.id === undefined || display.id !== ownerDisplay.id))
    : allDisplays.length > 1
      ? allDisplays.find(display => display !== options.primaryDisplay && (display.id === undefined || options.primaryDisplay?.id === undefined || display.id !== options.primaryDisplay.id))
      : null
  const preferred = secondaryDisplay ?? ownerDisplay ?? options.primaryDisplay ?? allDisplays[0] ?? null
  if (!preferred || !validRect(preferred.workArea)) {
    return { x: 0, y: 0, width: Math.round(width), height: Math.round(height) }
  }
  const area = preferred.workArea
  const centered: DisplayRect = {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  }
  return clampBoundsToDisplays(centered, allDisplays)
}

function sameRect(a: DisplayRect, b: DisplayRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function isMaximizedOnVisibleDisplay(bounds: DisplayRect, displays: readonly DisplayInfo[]): boolean {
  const target = pickTargetDisplay(bounds, displays)
  if (!target) return false
  const area = target.workArea
  const boundsArea = bounds.width * bounds.height
  if (boundsArea <= 0) return false
  const overlap = intersectionArea(bounds, area)
  if (overlap < boundsArea * 0.7) return false
  return bounds.x >= area.x - MAXIMIZED_FRAME_SLACK_PX
    && bounds.y >= area.y - MAXIMIZED_FRAME_SLACK_PX
    && bounds.x + bounds.width <= area.x + area.width + MAXIMIZED_FRAME_SLACK_PX
    && bounds.y + bounds.height <= area.y + area.height + MAXIMIZED_FRAME_SLACK_PX
}

export interface SecondaryPopoutWindowOptions {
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
  onWindowStateChange?: (state: WindowState | null) => void
  overrideBrowserWindowOptions?: Partial<BrowserWindowConstructorOptions>
}

export interface SecondaryPopoutController {
  isPopoutOpenDetails: (details: { url: string; frameName?: string }) => boolean
  windowOpenHandler: (details: HandlerDetails) => WindowOpenHandlerResponse | null
  attachCreatedWindow: (win: BrowserWindow, details?: { url: string; frameName?: string }) => void
  rejectUnexpectedWindow: (win: BrowserWindow) => void
  currentWindow: () => BrowserWindow | null
  getWindowState: () => WindowState | null
  invokeWindowControl: (action: SecondaryPopoutWindowControlAction) => ApiResult<WindowState>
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
 * controlled same-origin popout window for the synchronized secondary preview (`/secondary-preview`).
 *
 * Trust model note:
 * - The child window uses same-origin `window.open` + React portal so the parent Player can
 *   zero-copy mirror its already-synchronized `<video>` onto a canvas without re-decoding or
 *   altering audio ownership. Because same-origin `window.opener` is shared with the Player,
 *   the popout shares the Player's trusted frontend boundary (it is NOT isolated against
 *   compromised same-origin scripts).
 * - Defense-in-depth guarantees enforced here: the child window attaches no preload script,
 *   its own `WebContents` is excluded from `isAppDocument` and IPC trust, its permission
 *   exception is strictly scoped to main-frame `fullscreen`, and navigation/redirect/webview/
 *   popup guards remain active for the child's entire lifetime until `closed` / `destroyed`.
 */
export function createSecondaryPopoutController(
  ownerContents: WebContents,
  options: SecondaryPopoutWindowOptions,
): SecondaryPopoutController {
  const boundsStore = options.boundsStore ?? createPopoutBoundsStore()
  let activeWindow: BrowserWindow | null = null
  let detachActiveHooks: (() => void) | null = null
  let disposed = false
  let lastReportedActive = false
  let lastReportedWindowState: WindowState | null | undefined = undefined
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

  const readWindowState = (win: BrowserWindow): WindowState => {
    const titleTag = options.titleTag?.trim()
    return {
      maximized: typeof win.isMaximized === 'function' ? Boolean(win.isMaximized()) : false,
      fullscreen: typeof win.isFullScreen === 'function' ? Boolean(win.isFullScreen()) : false,
      focused: typeof win.isFocused === 'function' ? Boolean(win.isFocused()) : false,
      ...(titleTag ? { titleTag } : {}),
    }
  }

  const emitWindowState = (next: WindowState | null): void => {
    if (lastReportedWindowState !== undefined && sameWindowState(lastReportedWindowState, next)) return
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
    if (active) {
      try {
        if ('backgroundThrottling' in ownerContents && !ownerContents.isDestroyed()) {
          ownerContents.backgroundThrottling = false
        }
      } catch { /* Ignore destroyed owner contents. */ }
    }
    if (active !== lastReportedActive) {
      lastReportedActive = active
      try { options.onActiveChange?.(active) } catch { /* Isolate observer callbacks. */ }
    }
    notifyWindowActivity()
  }

  const readDisplays = (): { displays: readonly DisplayInfo[]; primary: DisplayInfo | null } => {
    if (!options.screen) return { displays: [], primary: null }
    try {
      const displays = options.screen.getAllDisplays()
      const primary = options.screen.getPrimaryDisplay()
      return { displays, primary }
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
    if (saved) {
      boundsStore.set(clampBoundsToDisplays(saved, displays))
    }
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) return
      if (typeof win.isFullScreen === 'function' && win.isFullScreen()) return
      const current = win.getBounds()
      if (!validRect(current)) return
      const maximized = typeof win.isMaximized === 'function' && win.isMaximized()
      if (maximized) {
        // Ignore Windows' -8px invisible resize border overhanging into adjacent monitors
        // while the display hosting the maximized window is still connected and valid.
        if (isMaximizedOnVisibleDisplay(current, displays)) return
        win.unmaximize()
        const latestSaved = boundsStore.get()
        const fallback = latestSaved ? clampBoundsToDisplays(latestSaved, displays) : clampBoundsToDisplays(current, displays)
        win.setBounds(fallback)
        return
      }
      const latestSaved = boundsStore.get()
      const sourceRect = current.x <= ICONIC_COORDINATE_FLOOR || current.y <= ICONIC_COORDINATE_FLOOR
        ? (latestSaved ?? current)
        : current
      const clamped = clampBoundsToDisplays(sourceRect, displays)
      if (!sameRect(current, clamped)) {
        win.setBounds(clamped)
      }
    } catch { /* Window may be tearing down during display transitions. */ }
  }

  const releaseActiveHooks = (): void => {
    const release = detachActiveHooks
    detachActiveHooks = null
    try { release?.() } catch { /* Ignore cleanup races on destroyed windows. */ }
  }

  const maybeReleaseGuardIfDestroyed = (win: BrowserWindow): void => {
    const guard = securityGuards.get(win)
    if (!guard) return
    let winGone = false
    let contentsGone = false
    try { winGone = win.isDestroyed() } catch { winGone = true }
    try { contentsGone = guard.contents.isDestroyed() } catch { contentsGone = true }
    if (winGone && contentsGone) {
      guard.release()
    }
  }

  const clearClosingEntry = (win: BrowserWindow): void => {
    const entry = closingWindows.get(win)
    if (!entry) return
    closingWindows.delete(win)
    if (entry.timer !== null) clearTimeout(entry.timer)
    try { entry.release() } catch { /* Ignore closed listener cleanup race. */ }
  }

  const forceDestroyWindow = (win: BrowserWindow): void => {
    clearClosingEntry(win)
    try {
      if (!win.isDestroyed() && typeof win.destroy === 'function') {
        win.destroy()
      }
    } catch { /* Window may already be destroyed. */ }
    maybeReleaseGuardIfDestroyed(win)
  }

  /**
   * Installs lifetime navigation, redirect, webview, and popup guards on a child BrowserWindow.
   * Guards stay attached until `win` emits `closed` or cached `contents` emits `destroyed` —
   * never removed during `close()`, replacement, or `dispose()`.
   * Returns false (after force-destroying the window) if guards cannot be established safely.
   */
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
      // Only an active, non-disposed popout may reload `/secondary-preview`; any closing,
      // replaced, or disposed window blocks every navigation unconditionally.
      if (!disposed && activeWindow === win && isSecondaryPopoutDocument(url)) return
      event.preventDefault()
    }
    const blockWebview = (event: { preventDefault(): void }): void => event.preventDefault()

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      if (securityGuards.get(win)?.release === release) {
        securityGuards.delete(win)
      }
      if (typeof contents.removeListener === 'function') {
        try { contents.removeListener('will-navigate', blockNavigation) } catch { /* Destroyed contents. */ }
        try { contents.removeListener('will-redirect', blockNavigation) } catch { /* Destroyed contents. */ }
        try { contents.removeListener('will-attach-webview', blockWebview) } catch { /* Destroyed contents. */ }
        try { contents.removeListener('destroyed', release) } catch { /* Destroyed contents. */ }
      }
      if (typeof win.removeListener === 'function') {
        try { win.removeListener('closed', release) } catch { /* Destroyed window. */ }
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

  /**
   * Unified, idempotent transition into the closing state for every close path:
   * OS close button, renderer `window.close()`, controller `close()`, replacement, and `dispose()`.
   */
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
        // Reserve the closing entry first so a synchronous `close` event does not re-enter.
        closingWindows.set(win, { timer: null, release: () => {} })
        try { win.close() } catch { /* Fall through to force destroy. */ }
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
          try { win.removeListener('closed', onClosed) } catch { /* Destroyed window. */ }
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
    if (!isInPlace || !isPlayerDocument(url)) {
      close(false)
    }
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
      try { ownerContents.removeListener('did-start-navigation', onOwnerNavigation) } catch { /* Ignore destroyed owner. */ }
      try { ownerContents.removeListener('render-process-gone', onOwnerGone) } catch { /* Ignore destroyed owner. */ }
      try { ownerContents.removeListener('destroyed', onOwnerDestroyed) } catch { /* Ignore destroyed owner. */ }
    }
  }

  const dispose = (): void => {
    disposed = true
    detachOwnerHooks()
    close(true)
  }

  const isPopoutOpenDetails = (details: { url: string; frameName?: string }): boolean =>
    details.frameName === SECONDARY_POPOUT_FRAME && isSecondaryPopoutDocument(details.url)

  const windowOpenHandler = (details: HandlerDetails): WindowOpenHandlerResponse | null => {
    if (!isPopoutOpenDetails(details)) {
      return null
    }
    if (!isOwnerAllowed()) {
      return { action: 'deny' }
    }
    // Single instance: invalidate stale permits and close any existing popout cleanly before opening a replacement.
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
    const initialBounds = displays.length > 0 || primary
      ? chooseInitialPopoutBounds({
          lastBounds: boundsStore.get(),
          ownerBounds: readOwnerBounds(),
          displays,
          primaryDisplay: primary,
          override: {
            x: safeOverride.x,
            y: safeOverride.y,
            width: safeOverride.width,
            height: safeOverride.height,
          },
        })
      : {
          width: safeOverride.width ?? SECONDARY_POPOUT_DEFAULT_SIZE.width,
          height: safeOverride.height ?? SECONDARY_POPOUT_DEFAULT_SIZE.height,
          ...(typeof safeOverride.x === 'number' ? { x: safeOverride.x } : {}),
          ...(typeof safeOverride.y === 'number' ? { y: safeOverride.y } : {}),
        }

    const baseOptions: BrowserWindowConstructorOptions = {
      ...safeOverride,
      ...initialBounds,
      ...mainWindowChrome(options.platform ?? process.platform),
      minWidth: SECONDARY_POPOUT_MIN_SIZE.width,
      minHeight: SECONDARY_POPOUT_MIN_SIZE.height,
      show: !options.hiddenTestWindows,
      autoHideMenuBar: true,
      title: formatSecondaryPopoutTitle(options.titleTag),
      backgroundColor: '#0d0d0f',
      ...(options.icon ? { icon: options.icon } : {}),
      ...(options.hiddenTestWindows ? { skipTaskbar: true, focusable: false, fullscreenable: false } : {}),
      // Never inherit or attach a preload script on the popout child window.
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        backgroundThrottling: false,
        // Electron's window.open child WebContents starts at a 0x0 viewport when offscreen: true;
        // hiddenTestWindows still stays invisible via show: false, skipTaskbar: true, focusable: false.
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
    // Always lock down navigation/redirect/webview/popup guards as the very first step.
    if (!installSecurityGuards(win)) return

    // Consume the one-time creation permit atomically before validating generation and ownership.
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
      try { win.setTitle(formatSecondaryPopoutTitle(titleTag)) } catch { /* Ignore destroyed window. */ }
    }

    const onPageTitleUpdated = (event: { preventDefault(): void }, nextTitle: string): void => {
      if (!titleTag) return
      const tagged = applyTagToPopoutDocumentTitle(nextTitle, titleTag)
      if (tagged !== nextTitle) {
        event.preventDefault()
        try { win.setTitle?.(tagged) } catch { /* Ignore closing race. */ }
      }
    }

    const recordBounds = (): void => {
      if (activeWindow !== win || win.isDestroyed() || typeof win.getBounds !== 'function') return
      try {
        if ((typeof win.isMinimized === 'function' && win.isMinimized())
          || (typeof win.isMaximized === 'function' && win.isMaximized())
          || (typeof win.isFullScreen === 'function' && win.isFullScreen())) {
          return
        }
        const rect = win.getBounds()
        if (validRect(rect) && rect.x > ICONIC_COORDINATE_FLOOR && rect.y > ICONIC_COORDINATE_FLOOR) {
          const { displays } = readDisplays()
          boundsStore.set(displays.length > 0 ? clampBoundsToDisplays(rect, displays) : rect)
        }
      } catch { /* Ignore transient window destruction. */ }
    }

    const onDisplayChanged = (): void => ensureActiveWindowVisible()
    const onWindowRestoredOrUnfullscreened = (): void => {
      ensureActiveWindowVisible()
      recordBounds()
      notifyWindowActivity()
    }
    const onWindowClose = (): void => {
      // OS close button or renderer `window.close()` converges into the same closing state
      // without recursively invoking `win.close()`.
      beginClosingWindow(win, { force: false, callClose: false })
    }
    const onWindowStateEvent = (): void => {
      if (activeWindow !== win) return
      try {
        if (win.isDestroyed()) return
        emitWindowState(readWindowState(win))
      } catch { /* Ignore destroyed window race. */ }
    }
    const activityEvents = ['focus', 'blur', 'minimize', 'hide', 'maximize', 'enter-full-screen', 'enter-html-full-screen'] as const
    const recoveryEvents = ['restore', 'show', 'unmaximize', 'leave-full-screen', 'leave-html-full-screen'] as const
    const windowStateEvents = [
      'maximize', 'unmaximize',
      'enter-full-screen', 'leave-full-screen',
      'enter-html-full-screen', 'leave-html-full-screen',
      'focus', 'blur',
    ] as const
    const winEmitter: NodeJS.EventEmitter = win

    if (typeof win.on === 'function') {
      win.on('close', onWindowClose)
      win.on('moved', recordBounds)
      win.on('resized', recordBounds)
      if (titleTag) win.on('page-title-updated', onPageTitleUpdated)
      for (const eventName of recoveryEvents) winEmitter.on(eventName, onWindowRestoredOrUnfullscreened)
      for (const eventName of activityEvents) winEmitter.on(eventName, notifyWindowActivity)
      for (const eventName of windowStateEvents) winEmitter.on(eventName, onWindowStateEvent)
    }
    options.screen?.on?.('display-removed', onDisplayChanged)
    options.screen?.on?.('display-metrics-changed', onDisplayChanged)
    detachActiveHooks = () => {
      // Detach only active-lifecycle business hooks here; security guards stay attached
      // until `win` emits `closed` or `contents` emits `destroyed`.
      if (typeof win.removeListener === 'function') {
        try { win.removeListener('close', onWindowClose) } catch { /* Destroyed window. */ }
        try { win.removeListener('moved', recordBounds) } catch { /* Destroyed window. */ }
        try { win.removeListener('resized', recordBounds) } catch { /* Destroyed window. */ }
        if (titleTag) {
          try { win.removeListener('page-title-updated', onPageTitleUpdated) } catch { /* Destroyed window. */ }
        }
        for (const eventName of recoveryEvents) {
          try { winEmitter.removeListener(eventName, onWindowRestoredOrUnfullscreened) } catch { /* Destroyed window. */ }
        }
        for (const eventName of activityEvents) {
          try { winEmitter.removeListener(eventName, notifyWindowActivity) } catch { /* Destroyed window. */ }
        }
        for (const eventName of windowStateEvents) {
          try { winEmitter.removeListener(eventName, onWindowStateEvent) } catch { /* Destroyed window. */ }
        }
      }
      options.screen?.removeListener?.('display-removed', onDisplayChanged)
      options.screen?.removeListener?.('display-metrics-changed', onDisplayChanged)
    }

    // Clamp immediately after creation in case OS/window.open features placed it off-screen.
    ensureActiveWindowVisible()
    recordBounds()
    syncActiveState()
    if (activeWindow === win) {
      try {
        if (!win.isDestroyed()) emitWindowState(readWindowState(win))
      } catch { /* Ignore destroyed window race. */ }
    }

    if (typeof win.once === 'function') {
      win.once('closed', () => {
        clearClosingEntry(win)
        if (activeWindow === win) {
          activeWindow = null
          releaseActiveHooks()
          emitWindowState(null)
          syncActiveState()
        } else {
          notifyWindowActivity()
        }
      })
    }
  }

  const getWindowState = (): WindowState | null => {
    const win = activeWindow
    if (!win) return null
    try {
      if (win.isDestroyed()) return null
      return readWindowState(win)
    } catch {
      return null
    }
  }

  const invokeWindowControl = (action: SecondaryPopoutWindowControlAction): ApiResult<WindowState> => {
    if (!POPOUT_WINDOW_CONTROL_ACTIONS.has(action)) {
      return { ok: false, code: 'invalid-arguments', message: '窗口控制参数无效' }
    }
    const win = activeWindow
    if (!win) return { ok: false, code: 'not-available', message: '副画面窗口已关闭或不可用' }
    let destroyed = false
    try { destroyed = win.isDestroyed() } catch { destroyed = true }
    if (destroyed) {
      beginClosingWindow(win, { force: true, callClose: false })
      return { ok: false, code: 'not-available', message: '副画面窗口已关闭或不可用' }
    }
    if (action === 'close') {
      const snapshot = readWindowState(win)
      close(false)
      return { ok: true, value: snapshot }
    }
    if (action === 'minimize') {
      win.minimize()
    } else if (action === 'toggle-maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'exit-fullscreen') {
      if (typeof win.isFullScreen === 'function' && win.isFullScreen() && typeof win.setFullScreen === 'function') {
        win.setFullScreen(false)
      }
    }
    if (activeWindow !== win) {
      return { ok: false, code: 'not-available', message: '副画面窗口已关闭或不可用' }
    }
    try {
      if (win.isDestroyed()) {
        beginClosingWindow(win, { force: true, callClose: false })
        return { ok: false, code: 'not-available', message: '副画面窗口已关闭或不可用' }
      }
      const next = readWindowState(win)
      emitWindowState(next)
      return { ok: true, value: next }
    } catch {
      return { ok: false, code: 'not-available', message: '副画面窗口已关闭或不可用' }
    }
  }

  return {
    isPopoutOpenDetails,
    windowOpenHandler,
    attachCreatedWindow,
    rejectUnexpectedWindow,
    currentWindow: () => (activeWindow && !activeWindow.isDestroyed() ? activeWindow : null),
    getWindowState,
    invokeWindowControl,
    close,
    dispose,
    isPopoutContents: (contents) => {
      if (!contents || !activeWindow) return false
      try {
        if (contents.isDestroyed() || activeWindow.isDestroyed()) return false
        const guarded = securityGuards.get(activeWindow)
        return guarded ? guarded.contents === contents : activeWindow.webContents === contents
      } catch {
        return false
      }
    },
  }
}
