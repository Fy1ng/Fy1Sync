/**
 * Independent popout window for the synchronized secondary preview (`/secondary-preview`).
 *
 * Uses a controlled same-origin child window opened from the main Studio/Player window so it
 * can be moved freely to a second monitor, resized, or maximized/fullscreened without ever
 * taking over audio ownership or decoding the stream a second time.
 *
 * Trust boundary note:
 * - Same-origin `window.open` + React portal shares the trusted frontend origin and
 *   `window.opener` with the Player window so the child can zero-copy mirror the parent's
 *   `<video>` onto a canvas. It does not claim isolation against compromised same-origin
 *   scripts; instead, the popout carries no preload bridge of its own, is excluded from
 *   `isAppDocument` / IPC trust, limits permissions to main-frame `fullscreen`, and keeps
 *   navigation/redirect/webview/popup guards locked until the window is destroyed.
 *
 * Rendering strategy:
 * - Live canvas mirror (`drawImage` driven by `requestVideoFrameCallback` with an adaptive
 *   `childWindow.requestAnimationFrame` + low-frequency backup timer fallback).
 * - The `<video>` element remains owned exclusively by `Studio` / `MediaEngine` inside the
 *   persistent `.pip-parked` host (with `.is-live` only on non-Windows platforms) while popped out
 *   (never detached or moved into the child document), keeping `FrameHashSampler`, `CameraOverlay`,
 *   quick-switch state, and audio routing intact without relying on global Chromium media-suspend switches.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { WindowState } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { isMacOS } from '../app/platform'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { SEEK_SHORTCUT_STEPS, shortcutActionFor, type ShortcutAction } from '../app/shortcuts'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import type { SourceRole } from '../core/types'
import { AppLogoMark } from './AppLogoMark'
import { Icon } from './kit'
import type { PreviewStatusBadge } from './PreviewPip'
import { ROLE_LABEL } from './sources'
import { nudgeStepFor, startAutoAlign } from './sync'
import { TooltipLayer, TOOLTIP_POPOUT_CSS } from './TooltipLayer'

export const SECONDARY_POPOUT_PATH = '/secondary-preview'
export const SECONDARY_POPOUT_FRAME = 'fy1sync-secondary-preview'
export const SECONDARY_POPOUT_ROOT_ID = 'secondary-popout-root'
export const SECONDARY_POPOUT_READY_EVENT = 'fy1sync:secondary-popout-ready'

const RVFC_STALE_FALLBACK_MS = 120
const MIN_TIME_ONLY_INTERVAL_MS = 15
const BACKUP_TICK_INTERVAL_MS = 250
const BACKUP_TICK_STALE_MS = 220
const FULLSCREEN_BAR_IDLE_MS = 2_000

/**
 * Cap the popout mirror canvas backing store to the actual displayed size × DPR (never exceeding
 * the source video resolution) so small popout windows avoid full-4K/1080p per-frame GPU blits.
 * Falls back to full source resolution when display dimensions are not yet measured (e.g. jsdom).
 */
export function computePopoutCanvasSize(
  videoWidth: number,
  videoHeight: number,
  displayWidth: number,
  displayHeight: number,
  dpr: number,
): { width: number; height: number } {
  const safeVideoW = Math.max(1, Math.round(videoWidth))
  const safeVideoH = Math.max(1, Math.round(videoHeight))
  if (!(displayWidth > 0) || !(displayHeight > 0)) {
    return { width: safeVideoW, height: safeVideoH }
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(4, dpr) : 1
  const targetMaxW = Math.max(64, Math.ceil(displayWidth * safeDpr))
  const targetMaxH = Math.max(64, Math.ceil(displayHeight * safeDpr))
  const scale = Math.min(1, targetMaxW / safeVideoW, targetMaxH / safeVideoH)
  return {
    width: Math.max(1, Math.round(safeVideoW * scale)),
    height: Math.max(1, Math.round(safeVideoH * scale)),
  }
}

const SHIFT_MODIFIER_ACTIONS: ReadonlySet<ShortcutAction> = new Set([
  'seekBack',
  'seekForward',
  'nudgeBack',
  'nudgeForward',
])

const INTERACTIVE_CONTROL_SELECTOR = 'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"]'

export function formatPopoutDocumentTitle(role: SourceRole, titleTag?: string): string {
  const normalized = titleTag?.trim()
  return normalized
    ? `Fy1Sync [${normalized}] - ${ROLE_LABEL[role]}（独立副屏）`
    : `Fy1Sync - ${ROLE_LABEL[role]}（独立副屏）`
}

const INITIAL_WINDOW_STATE: WindowState = {
  maximized: false,
  fullscreen: false,
  focused: true,
}

function isValidWindowState(value: unknown): value is WindowState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (
    typeof record.maximized !== 'boolean'
    || typeof record.fullscreen !== 'boolean'
    || typeof record.focused !== 'boolean'
  ) {
    return false
  }
  return record.titleTag === undefined || typeof record.titleTag === 'string'
}

const POPOUT_STYLES = `
  :root {
    --titlebar-h: 32px;
    --ink: #0d0d0f;
    --smoke: rgb(22 22 25 / 78%);
    --smoke-deep: rgb(16 16 18 / 92%);
    --line-2: rgb(255 255 255 / 16%);
    --chalk: #f3f0ea;
    --ash: #9a9893;
    --drift: #f0b03f;
    --tally: #e05252;
    --ready: #52c987;
    --cjk: 'Studio Sans', -apple-system, 'PingFang SC', 'Microsoft YaHei UI', sans-serif;
    --ease: cubic-bezier(0.2, 0.7, 0.2, 1);
  }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--ink);
    color: var(--chalk);
    font-family: var(--cjk);
    user-select: none;
  }
  :fullscreen {
    user-select: none;
  }
  /* Hide the bootstrap React root from index.html so it never pushes the portal off-screen. */
  #root {
    display: none;
  }
  #${SECONDARY_POPOUT_ROOT_ID} {
    position: fixed;
    inset: 0;
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--ink);
  }
  * { box-sizing: border-box; }
  .popout-shell {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--ink);
  }
  /* Unified custom title bar matching the main Studio / Player window chrome. */
  .popout-titlebar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: var(--titlebar-h);
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 0 0 12px;
    color: var(--ash);
    background: var(--ink);
    font: 500 12px/1 var(--cjk);
    -webkit-app-region: drag;
    user-select: none;
  }
  .popout-titlebar[data-platform='mac'] {
    padding-left: 82px;
    padding-right: 12px;
  }
  .popout-titlebar[data-focused='false'] :is(
    .popout-titlebar-mark,
    .popout-titlebar-name,
    .popout-titlebar-tag,
    .popout-role,
    .popout-titlebar-detail,
    .popout-ad,
    .popout-tool-btn,
    .popout-caption-btn
  ) {
    opacity: 0.5;
  }
  .popout-titlebar-info {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }
  .popout-titlebar-mark {
    display: block;
    width: 18px;
    height: 18px;
    flex: none;
  }
  .popout-titlebar-name {
    color: var(--chalk);
    font-family: 'Studio Display', 'Studio Sans', sans-serif;
    font-size: 14px;
    font-weight: 400;
    font-synthesis: none;
    letter-spacing: 0.02em;
    flex: none;
  }
  .popout-titlebar-tag {
    flex: 0 1 auto;
    min-width: 0;
    padding: 2px 7px;
    border-radius: 4px;
    border: 1px solid rgb(240 176 63 / 42%);
    background: rgb(240 176 63 / 14%);
    color: #f4c66b;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 220px;
  }
  .popout-role {
    flex: none;
    padding: 2px 6px;
    font-size: 11px;
    font-weight: 700;
    line-height: 1.2;
    color: var(--ink);
    background: var(--chalk);
    border-radius: 4px;
  }
  .popout-titlebar-detail {
    color: var(--ash);
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex: 0 1 auto;
  }
  .popout-ad {
    flex: none;
    padding: 2px 6px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.2;
    color: var(--drift);
    background: rgb(240 176 63 / 12%);
    border: 1px solid rgb(240 176 63 / 40%);
    border-radius: 4px;
    white-space: nowrap;
  }
  .popout-titlebar-right {
    display: flex;
    align-items: center;
    height: 100%;
    flex: none;
    margin-left: auto;
    -webkit-app-region: no-drag;
  }
  .popout-titlebar-tools {
    display: flex;
    align-items: center;
    gap: 2px;
    height: 100%;
    padding: 0 6px;
    -webkit-app-region: no-drag;
  }
  .popout-tool-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 24px;
    padding: 0 8px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: #c7c4be;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
    -webkit-app-region: no-drag;
    transition: background 90ms linear, color 90ms linear;
  }
  .popout-tool-btn:hover {
    background: rgb(255 255 255 / 10%);
    color: var(--chalk);
  }
  .popout-tool-btn:active {
    background: rgb(255 255 255 / 18%);
    color: var(--chalk);
  }
  .popout-tool-btn:focus-visible {
    outline: 1px solid var(--chalk);
    outline-offset: -1px;
  }
  .popout-tool-btn .icon {
    display: block;
    width: 13px;
    height: 13px;
    flex: none;
  }
  .popout-titlebar-sep {
    width: 1px;
    height: 14px;
    background: rgb(255 255 255 / 12%);
    flex: none;
    margin: 0 2px;
  }
  .popout-titlebar-controls {
    display: flex;
    height: 100%;
    -webkit-app-region: no-drag;
  }
  .popout-caption-btn {
    display: grid;
    place-items: center;
    width: 46px;
    height: 100%;
    padding: 0;
    color: var(--chalk);
    background: transparent;
    border: 0;
    border-radius: 0;
    cursor: pointer;
    -webkit-app-region: no-drag;
    transition: background 90ms linear;
  }
  .popout-caption-btn svg {
    width: 10px;
    height: 10px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  .popout-caption-btn.is-close svg {
    width: 13px;
    height: 13px;
    stroke-width: 1.7;
    shape-rendering: geometricPrecision;
  }
  .popout-caption-btn:hover {
    background: rgb(255 255 255 / 10%);
  }
  .popout-caption-btn:active {
    background: rgb(255 255 255 / 18%);
  }
  .popout-caption-btn.is-close:hover {
    color: #fff;
    background: #c42b1c;
  }
  .popout-caption-btn.is-close:active {
    background: #b22a1d;
  }
  .popout-caption-btn:focus-visible {
    outline: 1px solid var(--chalk);
    outline-offset: -3px;
  }
  .popout-stage {
    position: absolute;
    top: var(--titlebar-h);
    left: 0;
    right: 0;
    bottom: 0;
    background: #000;
    overflow: hidden;
  }
  /* Hide the 32px custom title bar immediately during HTML or native fullscreen. */
  .popout-shell:fullscreen .popout-titlebar,
  .popout-shell[data-fullscreen='true'] .popout-titlebar {
    display: none;
  }
  .popout-shell:fullscreen .popout-stage,
  .popout-shell[data-fullscreen='true'] .popout-stage {
    top: 0;
  }
  .popout-canvas {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
  }
  /* Fullscreen-only auto-hiding bar rendered inside the fullscreen element. */
  .popout-fs-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 15;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 12px 22px;
    background: linear-gradient(rgb(0 0 0 / 72%), transparent);
    opacity: 0;
    transition: opacity 180ms var(--ease);
    pointer-events: none;
  }
  .popout-fs-bar:focus-within,
  .popout-stage[data-fs-bar-visible='true'] .popout-fs-bar,
  .popout-stage[data-empty='true'] .popout-fs-bar,
  .popout-stage[data-status-notice='true'] .popout-fs-bar {
    opacity: 1;
    pointer-events: auto;
  }
  .popout-fs-bar > * {
    pointer-events: none;
  }
  .popout-fs-bar:focus-within > *,
  .popout-stage[data-fs-bar-visible='true'] .popout-fs-bar > *,
  .popout-stage[data-empty='true'] .popout-fs-bar > *,
  .popout-stage[data-status-notice='true'] .popout-fs-bar > * {
    pointer-events: auto;
  }
  .popout-fs-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .popout-fs-note {
    font-size: 12px;
    color: var(--chalk);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .popout-fs-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .popout-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 30px;
    padding: 0 10px;
    border: 1px solid var(--line-2);
    border-radius: 8px;
    background: var(--smoke-deep);
    color: var(--chalk);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
    transition: background 140ms var(--ease), border-color 140ms var(--ease);
  }
  .popout-btn:hover {
    background: rgb(42 42 46 / 95%);
    border-color: rgb(255 255 255 / 36%);
  }
  .popout-btn:focus-visible {
    outline: 2px solid var(--chalk);
    outline-offset: 2px;
  }
  .popout-btn .icon {
    display: block;
    width: 14px;
    height: 14px;
    flex: none;
  }
  /* Always-visible quick-switch recovery badge kept outside the fullscreen toolbar. */
  .popout-status-badge {
    position: absolute;
    left: 12px;
    bottom: 12px;
    z-index: 6;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--line-2);
    background: var(--smoke-deep);
    color: var(--chalk);
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.2;
    box-shadow: 0 4px 14px rgb(0 0 0 / 50%);
    opacity: 1;
    pointer-events: auto;
    cursor: pointer;
    transition: background 140ms var(--ease), border-color 140ms var(--ease);
  }
  .popout-status-badge[data-tone='warn'] {
    color: var(--drift);
    border-color: rgb(240 176 63 / 48%);
  }
  .popout-status-badge[data-tone='error'] {
    color: var(--tally);
    border-color: rgb(224 82 82 / 52%);
  }
  .popout-status-badge[data-tone='ready'] {
    color: var(--ready);
    border-color: rgb(82 201 135 / 56%);
  }
  .popout-status-badge:hover {
    background: rgb(32 32 36 / 96%);
  }
  .popout-status-badge:focus-visible {
    outline: 2px solid var(--chalk);
    outline-offset: 2px;
  }
  .popout-status-badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }
  .popout-empty,
  .popout-status {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    margin: 0;
    padding: 24px;
    font-size: 13px;
    color: var(--ash);
    text-align: center;
    pointer-events: none;
  }
  .popout-status[data-tone='error'] {
    color: var(--tally);
  }
  .popout-status-pill {
    padding: 6px 14px;
    border-radius: 999px;
    background: var(--smoke-deep);
    border: 1px solid var(--line-2);
    color: inherit;
  }
  ${TOOLTIP_POPOUT_CSS}
  @media (max-width: 560px) {
    .popout-tool-label {
      display: none;
    }
    .popout-tool-btn {
      padding: 0 6px;
    }
    .popout-titlebar-tag {
      max-width: 110px;
    }
  }
  @media (max-width: 380px) {
    .popout-titlebar {
      gap: 6px;
      padding-left: 8px;
    }
    .popout-titlebar-name,
    .popout-titlebar-detail,
    .popout-titlebar-tag,
    .popout-ad {
      display: none;
    }
    .popout-titlebar-tools {
      padding: 0 3px;
      gap: 1px;
    }
    .popout-tool-btn {
      padding: 0 5px;
    }
    .popout-caption-btn {
      width: 36px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .popout-tool-btn,
    .popout-caption-btn,
    .popout-fs-bar,
    .popout-btn,
    .popout-status-badge {
      transition: none;
    }
  }
`

export interface SecondaryPopoutHandle {
  open: boolean
  openPopout: () => boolean
  closePopout: (options?: { suppressDockBack?: boolean }) => void
  focusPopout: () => void
  portal: React.ReactNode
}

/** Cross-realm safe `Element.closest` helper for nodes living in a same-origin child window. */
function targetClosest(target: EventTarget | null, selector: string): Element | null {
  if (!target || typeof target !== 'object') return null
  const candidate = target as { closest?: (query: string) => Element | null }
  return typeof candidate.closest === 'function' ? candidate.closest(selector) : null
}

function isInteractiveActivation(event: KeyboardEvent): boolean {
  if (event.code !== 'Space' && event.key !== ' ' && event.code !== 'Enter' && event.key !== 'Enter') return false
  return targetClosest(event.target, INTERACTIVE_CONTROL_SELECTOR) !== null
}

function ensurePopoutMount(childWindow: Window, title: string): HTMLDivElement | null {
  try {
    const doc = childWindow.document
    if (!doc.body || !doc.head) return null
    doc.title = title
    let style = doc.getElementById('secondary-popout-style') as HTMLStyleElement | null
    if (!style) {
      style = doc.createElement('style')
      style.id = 'secondary-popout-style'
      style.textContent = POPOUT_STYLES
      doc.head.appendChild(style)
    } else if (style.textContent !== POPOUT_STYLES) {
      style.textContent = POPOUT_STYLES
    }
    let mount = doc.getElementById(SECONDARY_POPOUT_ROOT_ID) as HTMLDivElement | null
    if (!mount) {
      mount = doc.createElement('div')
      mount.id = SECONDARY_POPOUT_ROOT_ID
      doc.body.appendChild(mount)
    }
    return mount
  } catch {
    return null
  }
}

function PopoutContent({
  attachmentId,
  isCurrentAttachment,
  role,
  label,
  titleTag,
  empty,
  statusNotice,
  statusTone,
  statusBadge,
  commercialBreak,
  childWindow,
  onSwap,
  onDock,
  onNudge,
}: {
  attachmentId: number
  isCurrentAttachment: (id: number) => boolean
  role: SourceRole
  label: string
  titleTag?: string
  empty: boolean
  statusNotice: string | null
  statusTone: 'info' | 'error'
  statusBadge?: PreviewStatusBadge | null
  commercialBreak: boolean
  childWindow: Window
  onSwap: () => void
  onDock: (attachmentId: number) => void
  onNudge?: (direction: 'early' | 'late', size: number) => void
}): React.ReactNode {
  const mac = isMacOS()
  const session = useSession()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const shellRef = useRef<HTMLDivElement | null>(null)
  const [htmlFullscreen, setHtmlFullscreen] = useState(false)
  const [windowControlsAvailable, setWindowControlsAvailable] = useState(false)
  const [windowState, setWindowState] = useState<WindowState>(INITIAL_WINDOW_STATE)
  const [fsPointerAwake, setFsPointerAwake] = useState(false)
  const [fsBarHovered, setFsBarHovered] = useState(false)
  const [domFocused, setDomFocused] = useState(() => {
    try {
      return typeof childWindow.document.hasFocus === 'function' ? childWindow.document.hasFocus() : true
    } catch {
      return true
    }
  })
  const isMountedRef = useRef(true)
  const closingRequestRef = useRef(false)
  const pushRevisionRef = useRef(0)
  const requestSeqRef = useRef(0)
  const lastAppliedRequestSeqRef = useRef(0)
  const fsIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastFsPointerRef = useRef<{ x: number; y: number } | null>(null)
  const isCurrentAttachmentRef = useRef(isCurrentAttachment)
  isCurrentAttachmentRef.current = isCurrentAttachment
  const windowControlsAvailableRef = useRef(windowControlsAvailable)
  windowControlsAvailableRef.current = windowControlsAvailable
  const windowStateRef = useRef(windowState)
  windowStateRef.current = windowState
  const onNudgeRef = useRef(onNudge)
  onNudgeRef.current = onNudge

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (fsIdleTimerRef.current !== null) {
        clearTimeout(fsIdleTimerRef.current)
        fsIdleTimerRef.current = null
      }
    }
  }, [])

  const applyWindowState = useCallback((next: WindowState): void => {
    setWindowState((previous) =>
      previous.maximized === next.maximized
      && previous.fullscreen === next.fullscreen
      && previous.focused === next.focused
      && previous.titleTag === next.titleTag
        ? previous
        : next,
    )
  }, [])

  useEffect(() => {
    let live = true
    const requestAttachmentId = attachmentId
    const reqPushRevision = pushRevisionRef.current
    const reqSeq = ++requestSeqRef.current
    const off = apiClient.subscribeFeatures((event) => {
      if (!live || !isCurrentAttachmentRef.current(requestAttachmentId)) return
      if (event.topic !== 'secondary-popout-window-state') return
      if (event.data === null) {
        pushRevisionRef.current += 1
        setWindowControlsAvailable(false)
        return
      }
      if (isValidWindowState(event.data)) {
        pushRevisionRef.current += 1
        setWindowControlsAvailable(true)
        applyWindowState(event.data)
      }
    })
    void apiClient.feature('getSecondaryPopoutWindowState', undefined).then((result) => {
      if (
        !live
        || !isCurrentAttachmentRef.current(requestAttachmentId)
        || pushRevisionRef.current !== reqPushRevision
        || reqSeq < lastAppliedRequestSeqRef.current
      ) {
        return
      }
      lastAppliedRequestSeqRef.current = reqSeq
      if (!result.ok || result.value === null) {
        setWindowControlsAvailable(false)
        return
      }
      if (isValidWindowState(result.value)) {
        setWindowControlsAvailable(true)
        applyWindowState(result.value)
      }
    })
    return () => {
      live = false
      off()
    }
  }, [applyWindowState, attachmentId])

  const effectiveTitleTag = windowState.titleTag ?? titleTag
  const effectiveFocused = windowControlsAvailable ? windowState.focused : domFocused
  const isFullscreen = htmlFullscreen || (windowControlsAvailable && windowState.fullscreen)
  const fsBarVisible = isFullscreen && (fsPointerAwake || fsBarHovered)

  const clearFsIdleTimer = useCallback((): void => {
    if (fsIdleTimerRef.current !== null) {
      clearTimeout(fsIdleTimerRef.current)
      fsIdleTimerRef.current = null
    }
  }, [])

  const scheduleFsBarHide = useCallback((): void => {
    clearFsIdleTimer()
    fsIdleTimerRef.current = setTimeout(() => {
      fsIdleTimerRef.current = null
      setFsPointerAwake(false)
    }, FULLSCREEN_BAR_IDLE_MS)
  }, [clearFsIdleTimer])

  useEffect(() => {
    // Entering or leaving fullscreen always starts with the overlay bar tucked away until pointer motion or focus.
    clearFsIdleTimer()
    lastFsPointerRef.current = null
    setFsPointerAwake(false)
    setFsBarHovered(false)
  }, [clearFsIdleTimer, isFullscreen])

  useEffect(() => {
    try {
      childWindow.document.title = formatPopoutDocumentTitle(role, effectiveTitleTag)
    } catch { /* Window closing. */ }
  }, [childWindow, effectiveTitleTag, role])

  useEffect(() => {
    const onFocus = (): void => setDomFocused(true)
    const onBlur = (): void => setDomFocused(false)
    try {
      setDomFocused(typeof childWindow.document.hasFocus === 'function' ? childWindow.document.hasFocus() : true)
      childWindow.addEventListener('focus', onFocus)
      childWindow.addEventListener('blur', onBlur)
    } catch {
      return
    }
    return () => {
      try {
        childWindow.removeEventListener('focus', onFocus)
        childWindow.removeEventListener('blur', onBlur)
      } catch { /* Window may be closed. */ }
    }
  }, [childWindow])

  useEffect(() => {
    let doc: Document
    try {
      doc = childWindow.document
    } catch {
      return
    }
    const syncFullscreen = (): void => {
      try {
        setHtmlFullscreen(Boolean(doc.fullscreenElement))
      } catch {
        setHtmlFullscreen(false)
      }
    }
    syncFullscreen()
    doc.addEventListener('fullscreenchange', syncFullscreen)
    return () => {
      try { doc.removeEventListener('fullscreenchange', syncFullscreen) } catch { /* Window may be closed. */ }
    }
  }, [childWindow])

  const runWindowControl = useCallback(async (action: 'minimize' | 'toggle-maximize'): Promise<void> => {
    const requestAttachmentId = attachmentId
    const reqPushRevision = pushRevisionRef.current
    const reqSeq = ++requestSeqRef.current
    const result = await apiClient.feature('controlSecondaryPopoutWindow', { action })
    if (
      !isMountedRef.current
      || !isCurrentAttachmentRef.current(requestAttachmentId)
      || pushRevisionRef.current !== reqPushRevision
      || reqSeq < lastAppliedRequestSeqRef.current
    ) {
      return
    }
    if (result.ok && isValidWindowState(result.value)) {
      lastAppliedRequestSeqRef.current = reqSeq
      setWindowControlsAvailable(true)
      applyWindowState(result.value)
    }
  }, [applyWindowState, attachmentId])

  const handleCaptionClose = useCallback(async (): Promise<void> => {
    const requestAttachmentId = attachmentId
    if (closingRequestRef.current) return
    closingRequestRef.current = true
    try {
      const result = await apiClient.feature('controlSecondaryPopoutWindow', { action: 'close' })
      if (!isMountedRef.current || !isCurrentAttachmentRef.current(requestAttachmentId)) return
      if (!result.ok) {
        onDock(requestAttachmentId)
        return
      }
      try {
        if (childWindow.closed) onDock(requestAttachmentId)
      } catch {
        onDock(requestAttachmentId)
      }
    } finally {
      closingRequestRef.current = false
    }
  }, [attachmentId, childWindow, onDock])

  const toggleFullscreen = useCallback(async (): Promise<void> => {
    const requestAttachmentId = attachmentId
    let doc: Document
    try {
      doc = childWindow.document
    } catch {
      return
    }
    const inHtmlFullscreen = Boolean(doc.fullscreenElement)
    const inNativeFullscreen = windowControlsAvailableRef.current && windowStateRef.current.fullscreen
    if (inHtmlFullscreen || inNativeFullscreen) {
      if (inHtmlFullscreen) {
        try {
          await doc.exitFullscreen?.()
        } catch { /* Continue checking native fullscreen exit. */ }
      }
      if (!isMountedRef.current || !isCurrentAttachmentRef.current(requestAttachmentId)) return
      const stillNativeFullscreen = windowControlsAvailableRef.current && windowStateRef.current.fullscreen
      if (inNativeFullscreen || stillNativeFullscreen) {
        const reqPushRevision = pushRevisionRef.current
        const reqSeq = ++requestSeqRef.current
        const result = await apiClient.feature('controlSecondaryPopoutWindow', { action: 'exit-fullscreen' })
        if (
          !isMountedRef.current
          || !isCurrentAttachmentRef.current(requestAttachmentId)
          || pushRevisionRef.current !== reqPushRevision
          || reqSeq < lastAppliedRequestSeqRef.current
        ) {
          return
        }
        if (result.ok && isValidWindowState(result.value)) {
          lastAppliedRequestSeqRef.current = reqSeq
          setWindowControlsAvailable(true)
          applyWindowState(result.value)
        }
      }
      return
    }
    try {
      await shellRef.current?.requestFullscreen?.()
    } catch { /* Ignore fullscreen denial in restricted environments. */ }
  }, [applyWindowState, attachmentId, childWindow])

  // Support core playback, alignment, and popout fullscreen shortcuts while focused on the popout window.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!session.settings.shortcutsEnabled || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
      if (event.isComposing || event.keyCode === 229) return
      if (isInteractiveActivation(event)) return
      if (targetClosest(event.target, 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"]')) return
      const { shortcuts, smallStepSeconds, largeStepSeconds } = session.settings
      const action = shortcutActionFor(shortcuts, event.code)
      if (!action) return
      if (event.shiftKey && !SHIFT_MODIFIER_ACTIONS.has(action)) return
      const step = nudgeStepFor(event.shiftKey, smallStepSeconds, largeStepSeconds)
      const seekStep = event.shiftKey ? SEEK_SHORTCUT_STEPS.shift : SEEK_SHORTCUT_STEPS.normal
      const seek = (seconds: number): void => {
        const media = session.snapshot.media
        if (media.official.status === 'empty' && media.commentary.status === 'empty') return
        void session.seekLinkedPlayback(seconds)
      }
      switch (action) {
        case 'toggleFullscreen':
          event.preventDefault()
          if (!event.repeat) void toggleFullscreen()
          break
        case 'togglePlayback':
          event.preventDefault()
          if (!event.repeat) void session.togglePlaying()
          break
        case 'seekBack':
          event.preventDefault()
          seek(-seekStep)
          break
        case 'seekForward':
          event.preventDefault()
          seek(seekStep)
          break
        case 'nudgeBack':
          event.preventDefault()
          onNudgeRef.current?.('late', step)
          break
        case 'nudgeForward':
          event.preventDefault()
          onNudgeRef.current?.('early', step)
          break
        case 'autoAlign':
          event.preventDefault()
          startAutoAlign(session)
          break
      }
    }
    const ignoreFiles = (event: DragEvent): void => {
      if (!event.dataTransfer?.types.includes('Files') && !event.dataTransfer?.files.length) return
      event.preventDefault()
      event.stopPropagation()
    }
    try {
      childWindow.addEventListener('keydown', onKey)
      childWindow.addEventListener('dragover', ignoreFiles, true)
      childWindow.addEventListener('drop', ignoreFiles, true)
    } catch {
      return
    }
    return () => {
      try {
        childWindow.removeEventListener('keydown', onKey)
        childWindow.removeEventListener('dragover', ignoreFiles, true)
        childWindow.removeEventListener('drop', ignoreFiles, true)
      } catch { /* Window may already be closed. */ }
    }
  }, [childWindow, session, toggleFullscreen])

  // Mirror the synchronized <video> frame-by-frame onto the popout canvas without re-decoding.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d', { alpha: false }) ?? canvas.getContext('2d')
    if (!ctx) return
    const video = session.engine.element(role)
    let cancelled = false
    let rafId: number | null = null
    let rvfcId: number | null = null
    let backupTimer: ReturnType<typeof setInterval> | null = null
    let lastRvfcMs = 0
    let lastDrawWallMs = 0
    let lastTickWallMs = 0
    let lastBlank = false
    let lastWidth = 0
    let lastHeight = 0
    let lastMediaTime = -1
    let lastFrameCount = -1
    let lastFrameCountAdvanceMs = 0

    const readVideoFrameCount = (): number => {
      if (typeof video.getVideoPlaybackQuality === 'function') {
        try {
          const quality = video.getVideoPlaybackQuality()
          if (quality && typeof quality.totalVideoFrames === 'number' && Number.isFinite(quality.totalVideoFrames)) {
            return quality.totalVideoFrames
          }
        } catch { /* Ignore unsupported playback quality queries. */ }
      }
      const webkitDecoded = (video as HTMLVideoElement & { webkitDecodedFrameCount?: unknown }).webkitDecodedFrameCount
      return typeof webkitDecoded === 'number' && Number.isFinite(webkitDecoded) ? webkitDecoded : -1
    }

    const clearToBlack = (): void => {
      if (canvas.width !== 16 || canvas.height !== 9) {
        canvas.width = 16
        canvas.height = 9
      }
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    }

    const draw = (force = false, explicitFrameCount?: number): void => {
      if (cancelled) return
      if (empty || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        if (force || !lastBlank) {
          clearToBlack()
          lastBlank = true
          lastWidth = 0
          lastHeight = 0
          lastMediaTime = -1
          lastFrameCount = -1
        }
        return
      }
      const now = performance.now()
      const { width, height } = computePopoutCanvasSize(
        video.videoWidth,
        video.videoHeight,
        canvas.clientWidth,
        canvas.clientHeight,
        childWindow.devicePixelRatio || 1,
      )
      const mediaTime = video.currentTime
      const frameCount = explicitFrameCount ?? readVideoFrameCount()
      const dimensionsChanged = lastBlank || width !== lastWidth || height !== lastHeight
      const frameCountChanged = frameCount >= 0 && frameCount !== lastFrameCount
      const mediaTimeChanged = mediaTime !== lastMediaTime

      if (!force && !dimensionsChanged) {
        if (!frameCountChanged && !mediaTimeChanged) return
        // On 144Hz/240Hz monitors, `video.currentTime` interpolates via the audio clock on every
        // display VSync even when no new video frame was decoded. When `totalVideoFrames` is
        // actively advancing, skip intermediate sub-ticks until the frame counter increments.
        if (!frameCountChanged && frameCount > 0 && lastFrameCountAdvanceMs > 0
          && now - lastFrameCountAdvanceMs < RVFC_STALE_FALLBACK_MS) {
          return
        }
        // Cap time-only redraws to ~60fps to avoid high-refresh spin when frame counters are flat.
        if (!frameCountChanged && lastDrawWallMs > 0 && now - lastDrawWallMs < MIN_TIME_ONLY_INTERVAL_MS) {
          return
        }
      }

      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        if (frameCountChanged && frameCount > 0) {
          lastFrameCountAdvanceMs = now
        }
        lastBlank = false
        lastWidth = width
        lastHeight = height
        lastMediaTime = mediaTime
        lastFrameCount = frameCount
        lastDrawWallMs = now
      } catch { /* Transient decode/teardown states must not terminate the mirror loop. */ }
    }

    let staleTimer: ReturnType<typeof setTimeout> | null = null
    let lastRvfcRegisterMs = -Infinity
    const hasRvfc = (): boolean => typeof video.requestVideoFrameCallback === 'function'
    const isRvfcFresh = (now = performance.now()): boolean =>
      hasRvfc() && lastRvfcMs > 0 && now - lastRvfcMs < RVFC_STALE_FALLBACK_MS
    const cancelRaf = (): void => {
      if (rafId !== null) {
        try { childWindow.cancelAnimationFrame(rafId) } catch { /* Window may be closed. */ }
        rafId = null
      }
    }
    const clearStaleTimer = (): void => {
      if (staleTimer !== null) {
        clearTimeout(staleTimer)
        staleTimer = null
      }
    }
    const reregisterRvfc = (): void => {
      if (cancelled || !hasRvfc()) return
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(rvfcId) } catch { /* Ignore detached element. */ }
        rvfcId = null
      }
      scheduleFrame()
    }
    const armRvfcStaleDeadline = (): void => {
      clearStaleTimer()
      if (cancelled || !hasRvfc()) return
      staleTimer = setTimeout(() => {
        staleTimer = null
        if (cancelled) return
        try {
          if (childWindow.closed || childWindow.document.visibilityState === 'hidden') return
        } catch {
          return
        }
        if (!isRvfcFresh()) {
          // If the browser silently dropped the pending rVFC handle while playing, re-arm it alongside rAF fallback.
          if (!video.paused) reregisterRvfc()
          pollFallback()
          if (!video.paused) scheduleRaf()
        }
      }, RVFC_STALE_FALLBACK_MS)
    }

    const scheduleFrame = (): void => {
      if (cancelled || rvfcId !== null) return
      if (typeof video.requestVideoFrameCallback === 'function') {
        try {
          lastRvfcRegisterMs = performance.now()
          rvfcId = video.requestVideoFrameCallback((_now, metadata) => {
            rvfcId = null
            if (cancelled) return
            lastRvfcMs = performance.now()
            // Once healthy rVFC takes over after initial mount, cancel fallback rAF so 360-720Hz displays do not spin idly.
            if (lastTickWallMs > 0) cancelRaf()
            armRvfcStaleDeadline()
            const presented = typeof metadata?.presentedFrames === 'number' ? metadata.presentedFrames : undefined
            draw(true, presented)
            scheduleFrame()
          })
        } catch {
          rvfcId = null
        }
      }
    }

    const pollFallback = (): boolean => {
      if (cancelled) return false
      const now = performance.now()
      lastTickWallMs = now
      const rvfcFresh = isRvfcFresh(now)
      if (!rvfcFresh) {
        draw(false)
      }
      return rvfcFresh
    }

    const scheduleRaf = (): void => {
      if (cancelled || rafId !== null) return
      try {
        rafId = childWindow.requestAnimationFrame(tick)
      } catch {
        rafId = null
      }
    }

    const tick = (): void => {
      rafId = null
      if (cancelled) return
      const rvfcFresh = pollFallback()
      if (rvfcFresh) {
        armRvfcStaleDeadline()
        return
      }
      if (!video.paused) scheduleRaf()
    }

    const onVideoUpdate = (event: Event): void => {
      // Reloading a stream or resuming from pause can leave a silently dropped pending rVFC handle.
      if (event.type === 'loadeddata' || event.type === 'canplay' || event.type === 'playing') {
        const now = performance.now()
        if (rvfcId === null) {
          scheduleFrame()
          if (!video.paused) armRvfcStaleDeadline()
        } else if (!video.paused && !isRvfcFresh(now) && now - lastRvfcRegisterMs >= RVFC_STALE_FALLBACK_MS) {
          reregisterRvfc()
          armRvfcStaleDeadline()
        }
        if (!video.paused && !isRvfcFresh(now)) {
          scheduleRaf()
        }
      }
      draw(true)
    }
    const onPopoutResize = (): void => {
      draw(true)
    }
    const events = ['loadedmetadata', 'loadeddata', 'canplay', 'resize', 'seeked', 'playing', 'pause', 'emptied'] as const
    for (const name of events) video.addEventListener(name, onVideoUpdate)
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onPopoutResize) : null
    resizeObserver?.observe(canvas)
    try { childWindow.addEventListener('resize', onPopoutResize) } catch { /* Ignore closed window. */ }

    draw(true)
    scheduleFrame()
    if (!video.paused) armRvfcStaleDeadline()
    scheduleRaf()
    // Low-frequency watchdog re-registers stale rVFC handles even while rAF fallback is running,
    // and continues polling decoded frames if both rVFC and shared-process rAF pause transiently.
    backupTimer = setInterval(() => {
      if (cancelled) return
      try {
        if (childWindow.closed || childWindow.document.visibilityState === 'hidden') return
      } catch {
        return
      }
      const now = performance.now()
      if (isRvfcFresh(now)) return
      if (!video.paused && now - lastRvfcRegisterMs >= 1_000) {
        reregisterRvfc()
      }
      if (now - lastTickWallMs >= BACKUP_TICK_STALE_MS) {
        if (!video.paused && now - lastRvfcRegisterMs >= RVFC_STALE_FALLBACK_MS) reregisterRvfc()
        pollFallback()
        if (!video.paused) scheduleRaf()
      }
    }, BACKUP_TICK_INTERVAL_MS)

    return () => {
      cancelled = true
      for (const name of events) video.removeEventListener(name, onVideoUpdate)
      resizeObserver?.disconnect()
      try { childWindow.removeEventListener('resize', onPopoutResize) } catch { /* Ignore closed window. */ }
      clearStaleTimer()
      if (backupTimer !== null) clearInterval(backupTimer)
      cancelRaf()
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(rvfcId) } catch { /* Ignore detached element. */ }
      }
      // Explicitly release the canvas backing store / GPU texture on unmount.
      try {
        canvas.width = 0
        canvas.height = 0
      } catch { /* Ignore closed document. */ }
    }
  }, [childWindow, empty, role, session])

  const detailText = label || '同步副画面（音频由主窗口控制）'
  const hasCustomCaptionClose = !mac && windowControlsAvailable

  return (
    <div
      ref={shellRef}
      className="popout-shell"
      data-fullscreen={isFullscreen ? 'true' : undefined}
      data-focused={effectiveFocused ? 'true' : 'false'}
    >
      <header
        className="popout-titlebar"
        data-focused={effectiveFocused ? 'true' : 'false'}
        data-platform={mac ? 'mac' : 'other'}
        aria-label="独立副画面标题栏"
      >
        <div className="popout-titlebar-info">
          <AppLogoMark className="popout-titlebar-mark" />
          <span className="popout-titlebar-name">Fy1Sync</span>
          {effectiveTitleTag && (
            <span className="popout-titlebar-tag" title={effectiveTitleTag}>{effectiveTitleTag}</span>
          )}
          <span className="popout-role">{ROLE_LABEL[role]}</span>
          <span className="popout-titlebar-detail" title={detailText}>{detailText}</span>
          {commercialBreak && (
            <span className="popout-ad" title={TWITCH_COMMERCIAL_BREAK_NOTICE}>广告时段</span>
          )}
        </div>
        <div
          className="popout-titlebar-right"
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div className="popout-titlebar-tools" role="toolbar" aria-label="独立副画面控制">
            {!empty && (
              <button
                type="button"
                className="popout-tool-btn"
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur()
                  onSwap()
                }}
                aria-label={`将${ROLE_LABEL[role]}切换为主画面`}
                title="与主画面互换"
              >
                <Icon name="swap" />
                <span className="popout-tool-label">互换主副</span>
              </button>
            )}
            <button
              type="button"
              className="popout-tool-btn"
              onClick={(event) => {
                if (event.detail > 0) event.currentTarget.blur()
                void toggleFullscreen()
              }}
              aria-label={isFullscreen ? '退出全屏' : '全屏'}
              title={isFullscreen ? '退出全屏' : '全屏显示'}
            >
              <Icon name={isFullscreen ? 'shrink' : 'expand'} />
              <span className="popout-tool-label">{isFullscreen ? '退出全屏' : '全屏'}</span>
            </button>
            {!hasCustomCaptionClose && (
              <button
                type="button"
                className="popout-tool-btn"
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur()
                  onDock(attachmentId)
                }}
                aria-label="收回主窗口"
                title="关闭独立窗口并收回小画面"
              >
                <Icon name="dockBack" />
                <span className="popout-tool-label">收回主窗口</span>
              </button>
            )}
          </div>
          {hasCustomCaptionClose && (
            <>
              <span className="popout-titlebar-sep" aria-hidden="true" />
              <div className="popout-titlebar-controls">
                <button
                  type="button"
                  className="popout-caption-btn"
                  aria-label="最小化"
                  title="最小化"
                  onClick={(event) => {
                    if (event.detail > 0) event.currentTarget.blur()
                    void runWindowControl('minimize')
                  }}
                >
                  <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" /></svg>
                </button>
                <button
                  type="button"
                  className="popout-caption-btn"
                  aria-label={windowState.maximized ? '向下还原' : '最大化'}
                  title={windowState.maximized ? '向下还原' : '最大化'}
                  onClick={(event) => {
                    if (event.detail > 0) event.currentTarget.blur()
                    void runWindowControl('toggle-maximize')
                  }}
                >
                  {windowState.maximized
                    ? <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" /></svg>
                    : <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5h9v9h-9z" /></svg>}
                </button>
                <button
                  type="button"
                  className="popout-caption-btn is-close"
                  aria-label="关闭并收回主窗口"
                  title="关闭并收回主窗口"
                  onClick={(event) => {
                    if (event.detail > 0) event.currentTarget.blur()
                    void handleCaptionClose()
                  }}
                >
                  <Icon name="dockBack" />
                </button>
              </div>
            </>
          )}
        </div>
      </header>
      <div
        className="popout-stage"
        data-role={role}
        data-focused={effectiveFocused ? 'true' : 'false'}
        data-empty={empty ? 'true' : undefined}
        data-status-notice={statusNotice ? 'true' : undefined}
        data-status-tone={statusBadge?.tone}
        data-fs-bar-visible={fsBarVisible ? 'true' : undefined}
        onPointerMove={(event) => {
          if (!isFullscreen) return
          const prev = lastFsPointerRef.current
          if (prev && prev.x === event.clientX && prev.y === event.clientY) return
          lastFsPointerRef.current = { x: event.clientX, y: event.clientY }
          const inTopZone = targetClosest(event.target, '.popout-fs-bar') !== null || event.clientY <= 56
          setFsPointerAwake(true)
          if (inTopZone) {
            setFsBarHovered(true)
            clearFsIdleTimer()
          } else {
            setFsBarHovered(false)
            scheduleFsBarHide()
          }
        }}
        onPointerLeave={() => {
          if (!isFullscreen) return
          clearFsIdleTimer()
          lastFsPointerRef.current = null
          setFsPointerAwake(false)
          setFsBarHovered(false)
        }}
        onPointerDown={(event) => {
          // Clicking the video surface drops focus from toolbar buttons so fullscreen chrome can auto-hide.
          if (targetClosest(event.target, '.popout-fs-bar, .popout-titlebar, button')) return
          try {
            const active = childWindow.document.activeElement as { blur?: () => void } | null
            active?.blur?.()
          } catch { /* Ignore closed document. */ }
        }}
        onDoubleClick={(event) => {
          if (targetClosest(event.target, '.popout-fs-bar, .popout-titlebar, button')) return
          void toggleFullscreen()
        }}
      >
        <canvas ref={canvasRef} className="popout-canvas" aria-label={`${ROLE_LABEL[role]}独立画面`} />
        {empty && <p className="popout-empty" role="status">当前没有副画面片源，可在主窗口载入后自动显示</p>}
        {!empty && statusNotice && (
          <p className="popout-status" data-tone={statusTone} role="status">
            <span className="popout-status-pill">{statusNotice}</span>
          </p>
        )}
        {!empty && statusBadge && (
          <button
            type="button"
            className="popout-status-badge"
            data-tone={statusBadge.tone}
            onClick={(event) => {
              event.stopPropagation()
              if (event.detail > 0) event.currentTarget.blur()
              onSwap()
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            aria-label={statusBadge.title ?? statusBadge.text}
            title={statusBadge.title ?? statusBadge.text}
          >
            <span className="popout-status-badge-dot" aria-hidden="true" />
            <span>{statusBadge.text}</span>
          </button>
        )}
        {isFullscreen && (
          <div
            className="popout-fs-bar"
            role="toolbar"
            aria-label="全屏副画面控制"
            onPointerEnter={() => {
              setFsBarHovered(true)
              clearFsIdleTimer()
            }}
            onPointerLeave={() => {
              setFsBarHovered(false)
              if (fsPointerAwake) scheduleFsBarHide()
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <div className="popout-fs-meta">
              <span className="popout-role">{ROLE_LABEL[role]}</span>
              {effectiveTitleTag && <span className="popout-titlebar-tag">{effectiveTitleTag}</span>}
              <span className="popout-fs-note">{detailText}</span>
              {commercialBreak && (
                <span className="popout-ad" title={TWITCH_COMMERCIAL_BREAK_NOTICE}>广告时段</span>
              )}
            </div>
            <div className="popout-fs-actions">
              {!empty && (
                <button
                  type="button"
                  className="popout-btn"
                  onClick={(event) => {
                    if (event.detail > 0) event.currentTarget.blur()
                    onSwap()
                  }}
                  aria-label={`将${ROLE_LABEL[role]}切换为主画面`}
                  title="与主画面互换"
                >
                  <Icon name="swap" />
                  <span>互换主副</span>
                </button>
              )}
              <button
                type="button"
                className="popout-btn"
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur()
                  void toggleFullscreen()
                }}
                aria-label="退出全屏"
                title="退出全屏"
              >
                <Icon name="shrink" />
                <span>退出全屏</span>
              </button>
              <button
                type="button"
                className="popout-btn"
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur()
                  onDock(attachmentId)
                }}
                aria-label="收回主窗口"
                title="关闭独立窗口并收回小画面"
              >
                <Icon name="dockBack" />
                <span>收回主窗口</span>
              </button>
            </div>
          </div>
        )}
      </div>
      <TooltipLayer targetWindow={childWindow} />
    </div>
  )
}

interface AttachedPopout {
  id: number
  win: Window
  mount: HTMLDivElement
  cleanupListeners: () => void
}

/**
 * Manages the lifecycle of the optional secondary preview popout window from the Studio/Player page.
 */
export function useSecondaryPopout(options: {
  role: SourceRole
  label: string
  empty: boolean
  statusBadge?: PreviewStatusBadge | null
  onSwap: () => void
  onDockBack: () => void
  onNudge?: (direction: 'early' | 'late', size: number) => void
}): SecondaryPopoutHandle {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const [popout, setPopout] = useState<AttachedPopout | null>(null)
  const [pendingOpen, setPendingOpen] = useState(false)
  const [titleTag, setTitleTag] = useState<string | undefined>(undefined)
  const titleTagRef = useRef<string | undefined>(undefined)
  titleTagRef.current = titleTag
  // Managed strictly by attach/detach lifecycle transitions (never overwritten during render)
  // so high-priority external-store re-renders cannot resurrect a detached attachmentId.
  const popoutRef = useRef<AttachedPopout | null>(null)
  const attachmentSeqRef = useRef(0)
  const pendingRef = useRef<{ win: Window; cleanup: () => void } | null>(null)
  const closingFromCode = useRef(false)
  const onDockBackRef = useRef(options.onDockBack)
  onDockBackRef.current = options.onDockBack
  const roleRef = useRef(options.role)
  roleRef.current = options.role

  const isCurrentAttachment = useCallback((id: number): boolean => popoutRef.current?.id === id, [])

  useEffect(() => {
    let live = true
    const off = apiClient.subscribeWindowState((state) => {
      if (live) setTitleTag(state.titleTag)
    })
    void apiClient.getWindowState().then((result) => {
      if (live && result.ok && result.value && typeof result.value === 'object') {
        setTitleTag((result.value as { titleTag?: string }).titleTag)
      }
    })
    return () => {
      live = false
      off()
    }
  }, [])

  const clearPending = useCallback((): void => {
    pendingRef.current?.cleanup()
    pendingRef.current = null
  }, [])

  const detach = useCallback((notifyDockBack: boolean, expectedId?: number): void => {
    if (expectedId !== undefined) {
      const current = popoutRef.current
      if (!current || current.id !== expectedId) return
      popoutRef.current = null
      current.cleanupListeners()
      setPopout(null)
      if (notifyDockBack) onDockBackRef.current()
      return
    }
    clearPending()
    setPendingOpen(false)
    const current = popoutRef.current
    if (!current) {
      if (notifyDockBack) onDockBackRef.current()
      return
    }
    popoutRef.current = null
    current.cleanupListeners()
    setPopout(null)
    if (notifyDockBack) onDockBackRef.current()
  }, [clearPending])

  const closeAttachment = useCallback((expectedId: number): void => {
    const current = popoutRef.current
    if (!current || current.id !== expectedId) return
    popoutRef.current = null
    current.cleanupListeners()
    setPopout(null)
    closingFromCode.current = true
    try {
      if (!current.win.closed) current.win.close()
    } catch { /* Window may already be gone. */ } finally {
      closingFromCode.current = false
    }
    onDockBackRef.current()
  }, [])

  const closePopout = useCallback((options?: { suppressDockBack?: boolean }): void => {
    const pendingWin = pendingRef.current?.win ?? null
    clearPending()
    setPendingOpen(false)
    const current = popoutRef.current
    const target = current?.win ?? pendingWin
    popoutRef.current = null
    current?.cleanupListeners()
    setPopout(null)
    if (!target) return
    closingFromCode.current = true
    try {
      if (!target.closed) target.close()
    } catch { /* Window may already be gone. */ } finally {
      closingFromCode.current = false
    }
    if (!options?.suppressDockBack) onDockBackRef.current()
  }, [clearPending])

  const focusPopout = useCallback((): void => {
    const current = popoutRef.current
    const target = current?.win ?? pendingRef.current?.win ?? null
    if (!target) return
    if (target.closed) {
      if (current) detach(true, current.id)
      else detach(true)
      return
    }
    try { target.focus() } catch { /* Ignore focus errors. */ }
  }, [detach])

  const openPopout = useCallback((): boolean => {
    const existing = popoutRef.current?.win ?? pendingRef.current?.win ?? null
    if (existing && !existing.closed) {
      try { existing.focus() } catch { /* Ignore focus errors. */ }
      return true
    }
    clearPending()
    setPendingOpen(false)
    let child: Window | null = null
    try {
      child = window.open(
        SECONDARY_POPOUT_PATH,
        SECONDARY_POPOUT_FRAME,
        'width=640,height=360,resizable=yes,menubar=no,toolbar=no,location=no,status=no',
      )
    } catch {
      return false
    }
    if (!child || child.closed) return false

    const isCommittedPopout = (win: Window, staleDoc?: Document | null): boolean => {
      try {
        return !win.closed
          && (!staleDoc || win.document !== staleDoc)
          && win.location.pathname.replace(/\/+$/, '') === SECONDARY_POPOUT_PATH
          && win.document.body !== null
      } catch {
        return false
      }
    }

    const watchPending = (
      target: Window,
      pendingOptions: { staleDoc?: Document | null; dockBackOnClose: boolean },
    ): void => {
      clearPending()
      const tryMount = (): void => {
        let isClosed = true
        try { isClosed = target.closed } catch { isClosed = true }
        if (isClosed) {
          clearPending()
          setPendingOpen(false)
          if (pendingOptions.dockBackOnClose) onDockBackRef.current()
          return
        }
        if (isCommittedPopout(target, pendingOptions.staleDoc)) {
          attachCommitted(target)
        }
      }
      const onReady = (): void => tryMount()
      window.addEventListener(SECONDARY_POPOUT_READY_EVENT, onReady)
      try { target.addEventListener('load', onReady) } catch { /* Ignore cross-state attach error. */ }
      const poll = setInterval(tryMount, 50)
      const timeout = setTimeout(() => {
        if (pendingRef.current?.win === target) {
          clearPending()
          setPendingOpen(false)
          closingFromCode.current = true
          try { if (!target.closed) target.close() } catch { /* Ignore stalled child close error. */ } finally {
            closingFromCode.current = false
          }
          if (pendingOptions.dockBackOnClose) onDockBackRef.current()
        }
      }, 15_000)
      pendingRef.current = {
        win: target,
        cleanup: () => {
          window.removeEventListener(SECONDARY_POPOUT_READY_EVENT, onReady)
          try { target.removeEventListener('load', onReady) } catch { /* Ignore closed window. */ }
          clearInterval(poll)
          clearTimeout(timeout)
        },
      }
      setPendingOpen(true)
    }

    function attachCommitted(win: Window): boolean {
      if (win.closed) return false
      const mount = ensurePopoutMount(win, formatPopoutDocumentTitle(roleRef.current, titleTagRef.current))
      if (!mount) return false
      clearPending()
      setPendingOpen(false)
      const attachmentId = ++attachmentSeqRef.current
      const mountedDoc = mount.ownerDocument
      const onUnload = (): void => {
        if (popoutRef.current?.id !== attachmentId) return
        if (closingFromCode.current) {
          detach(false, attachmentId)
          return
        }
        let isClosed = true
        try { isClosed = win.closed } catch { isClosed = true }
        if (isClosed) {
          detach(true, attachmentId)
          return
        }
        // Same-route child reload or `window.open` named-window reuse unloads the old Document
        // while keeping `win.closed === false`. Re-arm pending mount against `mountedDoc` so the
        // new `/secondary-preview` Document re-attaches cleanly instead of stranding a blank orphan.
        popoutRef.current = null
        cleanupListeners()
        setPopout(null)
        watchPending(win, { staleDoc: mountedDoc, dockBackOnClose: true })
      }
      function cleanupListeners(): void {
        try {
          win.removeEventListener('unload', onUnload)
          win.removeEventListener('pagehide', onUnload)
        } catch { /* Ignore closed window. */ }
      }
      try {
        // Listen only to actual document teardown (`unload`/`pagehide`), never `beforeunload`,
        // because `beforeunload` fires before main-process `will-navigate` cancels a blocked navigation.
        win.addEventListener('unload', onUnload)
        win.addEventListener('pagehide', onUnload)
      } catch { /* Ignore closing window. */ }
      const next: AttachedPopout = { id: attachmentId, win, mount, cleanupListeners }
      popoutRef.current = next
      setPopout(next)
      return true
    }

    if (isCommittedPopout(child)) {
      return attachCommitted(child)
    }

    // In Electron, `window.open('/secondary-preview', ...)` initially returns the transient
    // `about:blank` WindowProxy while `app://app/secondary-preview` navigates asynchronously.
    // Wait for the child route's ready handshake (or load/poll fallback) before portaling in.
    watchPending(child, { dockBackOnClose: false })
    return true
  }, [clearPending, detach])

  // Watch for user closing the popout via OS/caption close action, even if unload was skipped.
  useEffect(() => {
    if (!popout) return
    const timer = setInterval(() => {
      if (popout.win.closed) detach(true, popout.id)
    }, 500)
    return () => clearInterval(timer)
  }, [detach, popout])

  // Close the popout automatically if the main window reloads or unmounts.
  useEffect(() => {
    const closeOnExit = (): void => {
      const current = popoutRef.current
      const target = current?.win ?? pendingRef.current?.win ?? null
      clearPending()
      current?.cleanupListeners()
      popoutRef.current = null
      if (!target) return
      closingFromCode.current = true
      try {
        if (!target.closed) target.close()
      } catch { /* Ignore shutdown errors. */ } finally {
        closingFromCode.current = false
      }
    }
    window.addEventListener('beforeunload', closeOnExit)
    window.addEventListener('pagehide', closeOnExit)
    return () => {
      window.removeEventListener('beforeunload', closeOnExit)
      window.removeEventListener('pagehide', closeOnExit)
      closeOnExit()
    }
  }, [clearPending])

  // Close the popout automatically whenever the secondary source is unloaded (`empty`).
  // Quality switches and reconnects stay in `loading`/`error` and keep the window open.
  useEffect(() => {
    if ((popout || pendingOpen || pendingRef.current) && options.empty) {
      closePopout()
    }
  }, [closePopout, options.empty, pendingOpen, popout])

  const activePopout = popout && !options.empty ? popout : null
  const isOpen = (activePopout !== null || pendingOpen) && !options.empty

  useEffect(() => {
    session.setSecondaryPopoutActive(isOpen)
    return () => {
      session.setSecondaryPopoutActive(false)
    }
  }, [isOpen, session])

  const roleMedia = snapshot.media[options.role]
  const qualityBusy = snapshot.qualityBusy[options.role]
  const statusTone: 'info' | 'error' = roleMedia.status === 'error' ? 'error' : 'info'
  const statusNotice = options.empty
    ? null
    : qualityBusy
      ? '正在切换画质…'
      : roleMedia.status === 'error'
        ? (roleMedia.error?.message || '副画面连接中断，正在尝试恢复')
        : roleMedia.status === 'loading' && !roleMedia.firstFrame
          ? '正在载入副画面…'
          : null

  const commercialBreak = isCommercialBreakActive({
    platform: roleMedia.descriptor?.platform,
    status: roleMedia.status,
    commercialBreak: snapshot.buffers[options.role]?.commercialBreak,
    bufferSeconds: snapshot.buffers[options.role]?.seconds,
    currentTime: roleMedia.currentTime,
    timebase: roleMedia.timebase,
  })

  const portal = activePopout
    ? createPortal(
      <PopoutContent
        key={activePopout.id}
        attachmentId={activePopout.id}
        isCurrentAttachment={isCurrentAttachment}
        role={options.role}
        label={options.label}
        titleTag={titleTag}
        empty={options.empty}
        statusNotice={statusNotice}
        statusTone={statusTone}
        statusBadge={options.statusBadge}
        commercialBreak={commercialBreak}
        childWindow={activePopout.win}
        onSwap={options.onSwap}
        onDock={closeAttachment}
        onNudge={options.onNudge}
      />,
      activePopout.mount,
    )
    : null

  return {
    open: isOpen,
    openPopout,
    closePopout,
    focusPopout,
    portal,
  }
}
