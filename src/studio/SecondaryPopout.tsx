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
 *   persistent `.pip-parked.is-live` host while popped out (never detached or moved into the
 *   child document), keeping `FrameHashSampler`, `CameraOverlay`, quick-switch state, and
 *   audio routing intact without relying on global Chromium media-suspend switches.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { SEEK_SHORTCUT_STEPS, shortcutActionFor, type ShortcutAction } from '../app/shortcuts'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import type { SourceRole } from '../core/types'
import { Icon } from './kit'
import type { PreviewStatusBadge } from './PreviewPip'
import { ROLE_LABEL } from './sources'
import { nudgeStepFor, startAutoAlign } from './sync'

export const SECONDARY_POPOUT_PATH = '/secondary-preview'
export const SECONDARY_POPOUT_FRAME = 'fy1sync-secondary-preview'
export const SECONDARY_POPOUT_ROOT_ID = 'secondary-popout-root'
export const SECONDARY_POPOUT_READY_EVENT = 'fy1sync:secondary-popout-ready'

const RVFC_STALE_FALLBACK_MS = 120
const MIN_TIME_ONLY_INTERVAL_MS = 15
const BACKUP_TICK_INTERVAL_MS = 33
const BACKUP_TICK_STALE_MS = 45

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

const POPOUT_STYLES = `
  :root {
    --ink: #0d0d0f;
    --smoke: rgb(22 22 25 / 78%);
    --smoke-deep: rgb(16 16 18 / 92%);
    --line-2: rgb(255 255 255 / 16%);
    --chalk: #f3f0ea;
    --ash: #9a9893;
    --drift: #f0b03f;
    --tally: #e05252;
    --ready: #52c987;
    --cjk: 'Studio Sans', 'Microsoft YaHei UI', 'PingFang SC', sans-serif;
    --ease: cubic-bezier(0.2, 0.7, 0.2, 1);
  }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #000;
    color: var(--chalk);
    font-family: var(--cjk);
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
    background: #000;
  }
  * { box-sizing: border-box; }
  .popout-stage {
    position: relative;
    width: 100%;
    height: 100%;
    background: #000;
    overflow: hidden;
  }
  .popout-canvas {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
  }
  .popout-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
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
  .popout-stage:hover .popout-bar,
  .popout-stage:focus-within .popout-bar,
  .popout-stage[data-empty='true'] .popout-bar,
  .popout-stage[data-status-notice='true'] .popout-bar {
    opacity: 1;
  }
  .popout-bar > * {
    pointer-events: auto;
  }
  .popout-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .popout-role {
    flex: none;
    padding: 2px 8px;
    font-size: 11px;
    font-weight: 700;
    color: var(--ink);
    background: var(--chalk);
    border-radius: 4px;
  }
  .popout-stage[data-focused='false'] .popout-role {
    opacity: 0.72;
  }
  .popout-tag {
    flex: none;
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
    max-width: 240px;
  }
  .popout-note {
    font-size: 12px;
    color: var(--chalk);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .popout-ad {
    flex: none;
    padding: 2px 7px;
    font-size: 11px;
    font-weight: 600;
    color: var(--drift);
    background: var(--smoke-deep);
    border: 1px solid rgb(240 176 63 / 40%);
    border-radius: 4px;
  }
  .popout-actions {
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
  /* Always-visible quick-switch recovery badge kept outside the auto-hiding top toolbar. */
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
`

export interface SecondaryPopoutHandle {
  open: boolean
  openPopout: () => boolean
  closePopout: () => void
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
  onDock: () => void
  onNudge?: (direction: 'early' | 'late', size: number) => void
}): React.ReactNode {
  const session = useSession()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [focused, setFocused] = useState(() => {
    try {
      return typeof childWindow.document.hasFocus === 'function' ? childWindow.document.hasFocus() : true
    } catch {
      return true
    }
  })
  const onNudgeRef = useRef(onNudge)
  onNudgeRef.current = onNudge

  useEffect(() => {
    try {
      childWindow.document.title = formatPopoutDocumentTitle(role, titleTag)
    } catch { /* Window closing. */ }
  }, [childWindow, role, titleTag])

  useEffect(() => {
    const onFocus = (): void => setFocused(true)
    const onBlur = (): void => setFocused(false)
    try {
      setFocused(typeof childWindow.document.hasFocus === 'function' ? childWindow.document.hasFocus() : true)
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
        setFullscreen(Boolean(doc.fullscreenElement))
      } catch {
        setFullscreen(false)
      }
    }
    syncFullscreen()
    doc.addEventListener('fullscreenchange', syncFullscreen)
    return () => {
      try { doc.removeEventListener('fullscreenchange', syncFullscreen) } catch { /* Window may be closed. */ }
    }
  }, [childWindow])

  const toggleFullscreen = useCallback((): void => {
    try {
      const doc = childWindow.document
      if (doc.fullscreenElement) {
        void doc.exitFullscreen?.().catch(() => {})
      } else {
        void stageRef.current?.requestFullscreen?.().catch(() => {})
      }
    } catch { /* Ignore fullscreen denial in restricted environments. */ }
  }, [childWindow])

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
          if (!event.repeat) toggleFullscreen()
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
      const width = video.videoWidth
      const height = video.videoHeight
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

    const scheduleFrame = (): void => {
      if (cancelled || rvfcId !== null) return
      if (typeof video.requestVideoFrameCallback === 'function') {
        try {
          rvfcId = video.requestVideoFrameCallback((_now, metadata) => {
            rvfcId = null
            if (cancelled) return
            lastRvfcMs = performance.now()
            const presented = typeof metadata?.presentedFrames === 'number' ? metadata.presentedFrames : undefined
            draw(true, presented)
            scheduleFrame()
          })
        } catch {
          rvfcId = null
        }
      }
    }

    const pollFallback = (): void => {
      if (cancelled) return
      const now = performance.now()
      lastTickWallMs = now
      const hasRvfc = typeof video.requestVideoFrameCallback === 'function'
      const rvfcFresh = hasRvfc && lastRvfcMs > 0 && now - lastRvfcMs < RVFC_STALE_FALLBACK_MS
      if (!rvfcFresh) {
        draw(false)
      }
    }

    const tick = (): void => {
      if (cancelled) return
      pollFallback()
      try {
        rafId = childWindow.requestAnimationFrame(tick)
      } catch {
        rafId = null
      }
    }

    const onVideoUpdate = (event: Event): void => {
      // Reloading a stream during quality switch or reconnect can cancel a pending rVFC handle.
      if ((event.type === 'loadeddata' || event.type === 'canplay' || event.type === 'playing') && rvfcId === null) {
        scheduleFrame()
      }
      draw(true)
    }
    const events = ['loadedmetadata', 'loadeddata', 'canplay', 'resize', 'seeked', 'playing', 'pause', 'emptied'] as const
    for (const name of events) video.addEventListener(name, onVideoUpdate)

    draw(true)
    scheduleFrame()
    try {
      rafId = childWindow.requestAnimationFrame(tick)
    } catch {
      rafId = null
    }
    // Backup timer continues polling decoded frames if shared-process rAF pauses transiently.
    backupTimer = setInterval(() => {
      if (cancelled) return
      try {
        if (childWindow.closed || childWindow.document.visibilityState === 'hidden') return
      } catch {
        return
      }
      if (performance.now() - lastTickWallMs >= BACKUP_TICK_STALE_MS) {
        pollFallback()
      }
    }, BACKUP_TICK_INTERVAL_MS)

    return () => {
      cancelled = true
      for (const name of events) video.removeEventListener(name, onVideoUpdate)
      if (backupTimer !== null) clearInterval(backupTimer)
      if (rafId !== null) {
        try { childWindow.cancelAnimationFrame(rafId) } catch { /* Window may be closed. */ }
      }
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

  return (
    <div
      ref={stageRef}
      className="popout-stage"
      data-role={role}
      data-focused={focused ? 'true' : 'false'}
      data-empty={empty ? 'true' : undefined}
      data-status-notice={statusNotice ? 'true' : undefined}
      data-status-tone={statusBadge?.tone}
      onPointerDown={(event) => {
        // Clicking the video surface drops focus from toolbar buttons so chrome can auto-hide.
        if (targetClosest(event.target, '.popout-bar, button')) return
        try {
          const active = childWindow.document.activeElement as { blur?: () => void } | null
          active?.blur?.()
        } catch { /* Ignore closed document. */ }
      }}
      onDoubleClick={(event) => {
        if (targetClosest(event.target, '.popout-bar, button')) return
        toggleFullscreen()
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
      <header
        className="popout-bar"
        role="toolbar"
        aria-label="独立副画面控制"
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <div className="popout-meta">
          <span className="popout-role">{ROLE_LABEL[role]}</span>
          {titleTag && <span className="popout-tag">{titleTag}</span>}
          <span className="popout-note">{label || '同步副画面（音频由主窗口控制）'}</span>
          {commercialBreak && (
            <span className="popout-ad" title={TWITCH_COMMERCIAL_BREAK_NOTICE}>广告时段</span>
          )}
        </div>
        <div className="popout-actions">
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
              toggleFullscreen()
            }}
            aria-label={fullscreen ? '退出全屏' : '全屏'}
            title={fullscreen ? '退出全屏' : '全屏显示'}
          >
            <Icon name={fullscreen ? 'shrink' : 'expand'} />
            <span>{fullscreen ? '退出全屏' : '全屏'}</span>
          </button>
          <button
            type="button"
            className="popout-btn"
            onClick={onDock}
            aria-label="收回主窗口"
            title="关闭独立窗口并收回小画面"
          >
            <Icon name="dockBack" />
            <span>收回主窗口</span>
          </button>
        </div>
      </header>
    </div>
  )
}

interface AttachedPopout {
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
  const popoutRef = useRef<AttachedPopout | null>(null)
  popoutRef.current = popout
  const pendingRef = useRef<{ win: Window; cleanup: () => void } | null>(null)
  const closingFromCode = useRef(false)
  const onDockBackRef = useRef(options.onDockBack)
  onDockBackRef.current = options.onDockBack
  const roleRef = useRef(options.role)
  roleRef.current = options.role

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

  const detach = useCallback((notifyDockBack: boolean): void => {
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

  const closePopout = useCallback((): void => {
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
    onDockBackRef.current()
  }, [clearPending])

  const focusPopout = useCallback((): void => {
    const target = popoutRef.current?.win ?? pendingRef.current?.win ?? null
    if (!target) return
    if (target.closed) {
      detach(true)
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
      const mountedDoc = mount.ownerDocument
      const onUnload = (): void => {
        if (popoutRef.current?.win !== win) return
        if (closingFromCode.current) {
          detach(false)
          return
        }
        let isClosed = true
        try { isClosed = win.closed } catch { isClosed = true }
        if (isClosed) {
          detach(true)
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
      const next: AttachedPopout = { win, mount, cleanupListeners }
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

  // Watch for user closing the popout via OS titlebar close button, even if unload was skipped.
  useEffect(() => {
    if (!popout) return
    const timer = setInterval(() => {
      if (popout.win.closed) detach(true)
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
        onDock={closePopout}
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
