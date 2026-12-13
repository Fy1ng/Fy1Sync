/**
 * Secondary picture preview on the main stage: shows whichever synchronized source is not on
 * the big screen.
 *
 * Clicking without dragging swaps the main and secondary roles; dragging moves the preview,
 * and dragging any of the 8 edges or corners resizes it proportionally. Until moved or
 * resized, CSS keeps it in the bottom-right corner clearing the dock; once customized, its
 * stage-relative position and width persist across reloads.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createChatAnimationDeferrer } from '../app/hooks'
import { useSession } from '../app/SessionContext'
import { TWITCH_COMMERCIAL_BREAK_BADGE, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import type { SourceRole } from '../core/types'
import {
  clampAspectWindow,
  DRAG_THRESHOLD_PX,
  RELEASE_DANMAKU_HOVER_EVENT,
  RESIZE_HANDLES,
  resizeAspectWindow,
  type AspectWindow,
  type ResizeHandle,
  type StageInsets,
} from '../ui/floatingWindow'
import { Icon } from './kit'
import {
  canAnimateElement,
  cancelSlotGhost,
  EASE_EXIT,
  EASE_OUT,
  scheduleSlotGhost,
  snapshotVisualToCanvas,
} from './motion'
import { ROLE_LABEL } from './sources'

export const PREVIEW_WINDOW_STORAGE_KEY = 'studio.previewWindow.v1'
export const PREVIEW_WIDTH_BOUNDS = { min: 0.12, max: 0.6 } as const

const PREVIEW_RVFC_STALE_MS = 200
const PREVIEW_MIN_TIME_ONLY_INTERVAL_MS = 15
const PREVIEW_BACKUP_INTERVAL_MS = 250
const PREVIEW_RVFC_RETRY_MS = 1_000
const PREVIEW_FALLBACK_MAX_DIM = 640

/**
 * Compute the backing-store size for the in-stage secondary preview mirror canvas.
 * Preserves the source video's exact aspect ratio (so `.media-element`'s `object-fit: contain`
 * never stretches), caps DPR at 2x, and never exceeds the source video resolution.
 */
export function computePreviewCanvasSize(
  videoWidth: number,
  videoHeight: number,
  displayWidth: number,
  displayHeight: number,
  dpr: number,
): { width: number; height: number } {
  const safeVideoW = Math.max(1, Math.round(videoWidth))
  const safeVideoH = Math.max(1, Math.round(videoHeight))
  if (!(displayWidth > 0) || !(displayHeight > 0)) {
    const scale = Math.min(1, PREVIEW_FALLBACK_MAX_DIM / safeVideoW, PREVIEW_FALLBACK_MAX_DIM / safeVideoH)
    return {
      width: Math.max(1, Math.round(safeVideoW * scale)),
      height: Math.max(1, Math.round(safeVideoH * scale)),
    }
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(2, dpr) : 1
  const targetMaxW = Math.max(64, Math.ceil(displayWidth * safeDpr))
  const targetMaxH = Math.max(64, Math.ceil(displayHeight * safeDpr))
  const scale = Math.min(1, targetMaxW / safeVideoW, targetMaxH / safeVideoH)
  return {
    width: Math.max(1, Math.round(safeVideoW * scale)),
    height: Math.max(1, Math.round(safeVideoH * scale)),
  }
}

export type PreviewStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>

export interface PreviewStatusBadge {
  text: string
  tone: 'warn' | 'error' | 'ready'
  title?: string
}

function defaultStorage(): PreviewStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function normalizePreviewWindow(raw: unknown): AspectWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { x, y, width } = raw as Partial<AspectWindow>
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number') return null
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width)) return null
  return clampAspectWindow({ x, y, width }, { width: 0, height: 0 }, 16 / 9, PREVIEW_WIDTH_BOUNDS)
}

export function loadPreviewWindow(storage: PreviewStorage | null = defaultStorage()): AspectWindow | null {
  try {
    const raw = storage?.getItem(PREVIEW_WINDOW_STORAGE_KEY)
    return raw ? normalizePreviewWindow(JSON.parse(raw) as unknown) : null
  } catch {
    return null
  }
}

export function savePreviewWindow(win: AspectWindow, storage: PreviewStorage | null = defaultStorage()): void {
  const normalized = normalizePreviewWindow(win)
  if (!normalized) return
  try {
    storage?.setItem(PREVIEW_WINDOW_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // Full or blocked storage must not interrupt playback.
  }
}

export function clearPreviewWindow(storage: PreviewStorage | null = defaultStorage()): void {
  try {
    storage?.removeItem?.(PREVIEW_WINDOW_STORAGE_KEY)
  } catch {
    // Blocked storage must not interrupt playback.
  }
}

export function PreviewPip({
  role,
  mountRef,
  mirrorCanvas = false,
  stageRef,
  fitStage = false,
  safeInsets,
  resetToken = 0,
  shouldSuppressExitGhost,
  commercialBreak = false,
  statusBadge = null,
  onSwap,
  onJoinSplit,
  onPopout,
  onHide,
  onPlacedChange,
}: {
  role: SourceRole
  mountRef: (node: HTMLDivElement | null) => void
  /** Render a 2D canvas mirror of the parked `<video>` instead of mounting `<video>` directly. */
  mirrorCanvas?: boolean
  stageRef: React.RefObject<HTMLDivElement | null>
  fitStage?: boolean
  safeInsets?: StageInsets
  resetToken?: number
  /** Evaluated synchronously on unmount so popping out to a desktop window skips the hide ghost. */
  shouldSuppressExitGhost?: () => boolean
  commercialBreak?: boolean
  statusBadge?: PreviewStatusBadge | null
  onSwap: () => void
  onJoinSplit?: () => void
  onPopout?: () => void
  onHide: () => void
  onPlacedChange?: (placed: boolean) => void
}): React.ReactNode {
  const session = useSession()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const swapRef = useRef<HTMLButtonElement | null>(null)
  const mirrorCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [stage, setStage] = useState({ width: 0, height: 0 })
  const [saved, setSaved] = useState<AspectWindow | null>(() => loadPreviewWindow())
  const [draft, setDraft] = useState<AspectWindow | null>(null)
  const prevResetToken = useRef(resetToken)
  const pendingResetRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null)
  const windowAnimationsRef = useRef<Set<Animation>>(new Set())
  const roleRef = useRef(role)
  roleRef.current = role
  const suppressExitGhostRef = useRef(shouldSuppressExitGhost)
  suppressExitGhostRef.current = shouldSuppressExitGhost
  const suppressClick = useRef(false)
  const suppressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const gesture = useRef<{
    mode: 'move' | ResizeHandle
    pointerId: number
    x: number
    y: number
    origin: AspectWindow
    started: boolean
    next: AspectWindow | null
    frame: number | null
  } | null>(null)

  const cancelWindowAnimations = useCallback(() => {
    for (const anim of windowAnimationsRef.current) {
      try { anim.cancel() } catch { /* Ignore finished animations. */ }
    }
    windowAnimationsRef.current.clear()
    if (rootRef.current) rootRef.current.style.transformOrigin = ''
  }, [])

  const trackWindowAnimation = useCallback((anim: Animation, clearOrigin = false): void => {
    windowAnimationsRef.current.add(anim)
    const forget = (): void => {
      windowAnimationsRef.current.delete(anim)
      if (clearOrigin && windowAnimationsRef.current.size === 0 && rootRef.current) {
        rootRef.current.style.transformOrigin = ''
      }
    }
    anim.onfinish = forget
    anim.oncancel = forget
  }, [])

  const clearStageDragging = useCallback(() => {
    stageRef.current?.removeAttribute('data-window-dragging')
    rootRef.current?.removeAttribute('data-dragging')
  }, [stageRef])

  useEffect(() => () => {
    cancelWindowAnimations()
    if (gesture.current?.frame != null) cancelAnimationFrame(gesture.current.frame)
    if (suppressTimer.current !== null) clearTimeout(suppressTimer.current)
    gesture.current = null
    clearStageDragging()
  }, [cancelWindowAnimations, clearStageDragging])

  // Enter animation + StrictMode-safe hide exit ghost (snaps one static frame without detaching `<video>`).
  useLayoutEffect(() => {
    const stageNode = stageRef.current
    const node = rootRef.current
    cancelSlotGhost(stageNode, 'pip')
    if (node && canAnimateElement(node)) {
      cancelWindowAnimations()
      trackWindowAnimation(node.animate(
        [
          { opacity: 0, transform: 'scale(0.92) translateY(8px)' },
          { opacity: 1, transform: 'scale(1) translateY(0)' },
        ],
        { duration: 170, easing: EASE_OUT },
      ))
    }
    return () => {
      cancelWindowAnimations()
      if (suppressExitGhostRef.current?.() || !stageNode || !stageNode.isConnected || !node) return
      const s = stageNode.getBoundingClientRect()
      const p = node.getBoundingClientRect()
      if (s.width <= 0 || s.height <= 0 || p.width <= 0 || p.height <= 0) return
      const left = p.left - s.left
      const top = p.top - s.top
      const width = p.width
      const height = p.height
      const labelText = ROLE_LABEL[roleRef.current]
      const frame = snapshotVisualToCanvas(session.engine.element(roleRef.current), width, height)
      scheduleSlotGhost(stageNode, 'pip', () => {
        const ghost = document.createElement('div')
        ghost.className = 'floating-exit-ghost pip-exit-ghost'
        ghost.setAttribute('aria-hidden', 'true')
        ;(ghost as HTMLElement & { inert?: boolean }).inert = true
        ghost.style.left = `${left}px`
        ghost.style.top = `${top}px`
        ghost.style.width = `${width}px`
        ghost.style.height = `${height}px`
        if (frame) {
          frame.className = 'media-element'
          ghost.appendChild(frame)
        }
        const badge = document.createElement('span')
        badge.className = 'pip-label'
        badge.textContent = labelText
        ghost.appendChild(badge)
        stageNode.appendChild(ghost)
        if (!canAnimateElement(ghost)) {
          ghost.remove()
          return null
        }
        const anim = ghost.animate(
          [
            { opacity: 1, transform: 'scale(1) translateY(0)' },
            { opacity: 0, transform: 'scale(0.92) translateY(6px)' },
          ],
          { duration: 150, easing: EASE_EXIT, fill: 'forwards' },
        )
        return { root: ghost, animations: [anim], timeoutMs: 150 }
      })
    }
  }, [cancelWindowAnimations, session, stageRef, trackWindowAnimation])

  useLayoutEffect(() => {
    if (prevResetToken.current === resetToken) return
    prevResetToken.current = resetToken
    cancelWindowAnimations()
    if (gesture.current?.frame != null) cancelAnimationFrame(gesture.current.frame)
    gesture.current = null
    const node = rootRef.current
    if (node) {
      node.style.transform = ''
      if (saved !== null) {
        const rect = node.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          pendingResetRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        }
      }
    }
    clearStageDragging()
    setDraft(null)
    setSaved(null)
    onPlacedChange?.(false)
  }, [cancelWindowAnimations, clearStageDragging, onPlacedChange, resetToken, saved])

  // After `saved` clears back to default corner layout, glide smoothly from the pre-reset rect.
  useLayoutEffect(() => {
    if (saved !== null || !pendingResetRectRef.current) return
    const before = pendingResetRectRef.current
    pendingResetRectRef.current = null
    const node = rootRef.current
    if (!node || !canAnimateElement(node)) return
    const after = node.getBoundingClientRect()
    if (after.width <= 0 || after.height <= 0) return
    const dx = before.left - after.left
    const dy = before.top - after.top
    const sx = before.width / after.width
    const sy = before.height / after.height
    if (Math.hypot(dx, dy) <= 1 && Math.abs(sx - 1) <= 0.01 && Math.abs(sy - 1) <= 0.01) return
    cancelWindowAnimations()
    node.style.transformOrigin = 'top left'
    trackWindowAnimation(node.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
        { transform: 'translate(0, 0) scale(1, 1)' },
      ],
      { duration: 240, easing: EASE_OUT },
    ), true)
  }, [saved, cancelWindowAnimations, trackWindowAnimation])

  // Mirror the parked secondary `<video>` onto a 2D canvas on Windows so Viz only composites
  // one active `<video>` frame sink in the main window (avoiding dual-video half-refresh throttling).
  useLayoutEffect(() => {
    if (!mirrorCanvas) return
    const canvas = mirrorCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d', { alpha: false }) ?? canvas.getContext('2d')
    if (!ctx) return
    const video = session.engine.element(role)

    let cancelled = false
    let rafId: number | null = null
    let rvfcId: number | null = null
    let staleTimer: ReturnType<typeof setTimeout> | null = null
    let backupTimer: ReturnType<typeof setInterval> | null = null
    let lastRvfcMs = 0
    let lastRvfcRegisterMs = -Infinity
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

    const resetDrawnState = (blank: boolean): void => {
      lastBlank = blank
      lastWidth = 0
      lastHeight = 0
      lastMediaTime = -1
      lastFrameCount = -1
      lastFrameCountAdvanceMs = 0
      lastDrawWallMs = 0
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
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        if (force || !lastBlank) {
          clearToBlack()
          resetDrawnState(true)
        }
        return
      }
      const now = performance.now()
      const { width, height } = computePreviewCanvasSize(
        video.videoWidth,
        video.videoHeight,
        canvas.clientWidth,
        canvas.clientHeight,
        window.devicePixelRatio || 1,
      )
      const mediaTime = video.currentTime
      const frameCount = explicitFrameCount ?? readVideoFrameCount()
      const dimensionsChanged = lastBlank || width !== lastWidth || height !== lastHeight
      const frameCountChanged = frameCount >= 0 && frameCount !== lastFrameCount
      const mediaTimeChanged = mediaTime !== lastMediaTime

      if (!force && !dimensionsChanged) {
        if (!frameCountChanged && !mediaTimeChanged) return
        if (!frameCountChanged && frameCount > 0 && lastFrameCountAdvanceMs > 0
          && now - lastFrameCountAdvanceMs < PREVIEW_RVFC_STALE_MS) {
          return
        }
        if (!frameCountChanged && lastDrawWallMs > 0 && now - lastDrawWallMs < PREVIEW_MIN_TIME_ONLY_INTERVAL_MS) {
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

    const hasRvfc = (): boolean => typeof video.requestVideoFrameCallback === 'function'
    const isDocumentHidden = (): boolean => typeof document !== 'undefined' && document.hidden
    const isRvfcFresh = (now = performance.now()): boolean =>
      hasRvfc() && lastRvfcMs > 0 && now - lastRvfcMs < PREVIEW_RVFC_STALE_MS

    const cancelRaf = (): void => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const clearStaleTimer = (): void => {
      if (staleTimer !== null) {
        clearTimeout(staleTimer)
        staleTimer = null
      }
    }

    const stopBackupTimer = (): void => {
      if (backupTimer !== null) {
        clearInterval(backupTimer)
        backupTimer = null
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

    const tick = (): void => {
      rafId = null
      if (cancelled || isDocumentHidden() || video.paused) {
        stopBackupTimer()
        return
      }
      const rvfcFresh = pollFallback()
      if (rvfcFresh) {
        stopBackupTimer()
        armRvfcStaleDeadline()
        return
      }
      scheduleRaf()
    }

    const scheduleRaf = (): void => {
      if (cancelled || rafId !== null || isDocumentHidden() || video.paused) return
      rafId = requestAnimationFrame(tick)
    }

    const startBackupTimer = (): void => {
      if (cancelled || backupTimer !== null || isDocumentHidden() || video.paused) return
      backupTimer = setInterval(() => {
        if (cancelled || isDocumentHidden() || video.paused) {
          stopBackupTimer()
          cancelRaf()
          return
        }
        const now = performance.now()
        if (isRvfcFresh(now)) {
          stopBackupTimer()
          cancelRaf()
          armRvfcStaleDeadline()
          return
        }
        if (hasRvfc() && now - lastRvfcRegisterMs >= PREVIEW_RVFC_RETRY_MS) {
          reregisterRvfc()
        }
        if (now - lastTickWallMs >= PREVIEW_RVFC_STALE_MS) {
          pollFallback()
          scheduleRaf()
        }
      }, PREVIEW_BACKUP_INTERVAL_MS)
    }

    const armRvfcStaleDeadline = (): void => {
      clearStaleTimer()
      if (cancelled || !hasRvfc() || isDocumentHidden() || video.paused) return
      staleTimer = setTimeout(() => {
        staleTimer = null
        if (cancelled || isDocumentHidden() || video.paused) return
        if (!isRvfcFresh()) {
          reregisterRvfc()
          pollFallback()
          scheduleRaf()
          startBackupTimer()
        }
      }, PREVIEW_RVFC_STALE_MS)
    }

    const scheduleFrame = (): void => {
      if (cancelled || rvfcId !== null || !hasRvfc()) return
      try {
        lastRvfcRegisterMs = performance.now()
        rvfcId = video.requestVideoFrameCallback((_now, metadata) => {
          rvfcId = null
          if (cancelled) return
          lastRvfcMs = performance.now()
          cancelRaf()
          stopBackupTimer()
          const presented = typeof metadata?.presentedFrames === 'number' ? metadata.presentedFrames : undefined
          draw(true, presented)
          scheduleFrame()
          if (!video.paused && !isDocumentHidden()) armRvfcStaleDeadline()
        })
      } catch {
        rvfcId = null
      }
    }

    const onVideoUpdate = (event: Event): void => {
      if (event.type === 'emptied') {
        clearToBlack()
        resetDrawnState(true)
        cancelRaf()
        clearStaleTimer()
        stopBackupTimer()
        if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
          try { video.cancelVideoFrameCallback(rvfcId) } catch { /* Ignore detached element. */ }
          rvfcId = null
        }
        lastRvfcMs = 0
        lastRvfcRegisterMs = -Infinity
        return
      }
      if (event.type === 'pause') {
        lastRvfcMs = 0
        cancelRaf()
        clearStaleTimer()
        stopBackupTimer()
        draw(true)
        return
      }
      if (event.type === 'loadeddata' || event.type === 'canplay' || event.type === 'playing') {
        if (!video.paused && !isDocumentHidden()) {
          const now = performance.now()
          if (hasRvfc()) {
            if (rvfcId === null) {
              scheduleFrame()
            } else if (!isRvfcFresh(now) && now - lastRvfcRegisterMs >= PREVIEW_RVFC_STALE_MS) {
              reregisterRvfc()
            }
            armRvfcStaleDeadline()
          } else {
            scheduleRaf()
            startBackupTimer()
          }
        }
      }
      draw(true)
    }

    const onVisibilityChange = (): void => {
      if (isDocumentHidden()) {
        cancelRaf()
        clearStaleTimer()
        stopBackupTimer()
        return
      }
      draw(true)
      if (!video.paused) {
        if (hasRvfc()) {
          const now = performance.now()
          if (rvfcId === null) {
            scheduleFrame()
          } else if (!isRvfcFresh(now) && now - lastRvfcRegisterMs >= PREVIEW_RVFC_STALE_MS) {
            reregisterRvfc()
          }
          armRvfcStaleDeadline()
        } else {
          scheduleRaf()
          startBackupTimer()
        }
      }
    }

    const onResize = (): void => {
      draw(true)
    }

    const events = ['loadedmetadata', 'loadeddata', 'canplay', 'resize', 'seeked', 'playing', 'pause', 'emptied'] as const
    for (const name of events) video.addEventListener(name, onVideoUpdate)
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null
    resizeObserver?.observe(canvas)
    window.addEventListener('resize', onResize)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)

    draw(true)
    if (hasRvfc()) {
      scheduleFrame()
      if (!video.paused && !isDocumentHidden()) armRvfcStaleDeadline()
    } else if (!video.paused && !isDocumentHidden()) {
      scheduleRaf()
      startBackupTimer()
    }

    return () => {
      cancelled = true
      for (const name of events) video.removeEventListener(name, onVideoUpdate)
      resizeObserver?.disconnect()
      window.removeEventListener('resize', onResize)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
      clearStaleTimer()
      stopBackupTimer()
      cancelRaf()
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(rvfcId) } catch { /* Ignore detached element. */ }
      }
      try {
        canvas.width = 0
        canvas.height = 0
      } catch { /* Ignore torn-down element. */ }
    }
  }, [mirrorCanvas, role, session])

  useEffect(() => {
    const node = stageRef.current
    if (!node) return
    const measure = (): void => {
      const width = node.clientWidth
      const height = node.clientHeight
      setStage(current => (current.width === width && current.height === height ? current : { width, height }))
    }
    const deferrer = createChatAnimationDeferrer(() => stageRef.current, measure)
    measure()
    if (typeof ResizeObserver === 'undefined') return () => deferrer.cancel()
    const observer = new ResizeObserver(deferrer.runOrDefer)
    observer.observe(node)
    return () => { deferrer.cancel(); observer.disconnect() }
  }, [stageRef])

  const aspect = (() => {
    const video = session.engine.element(role)
    return video?.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9
  })()

  const active = draft ?? (saved && (fitStage || stage.width > 0)
    ? clampAspectWindow(saved, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets)
    : saved)

  const measureCurrentWindow = useCallback((): AspectWindow => {
    if (active) return active
    const stageNode = stageRef.current
    const pipNode = rootRef.current
    if (stageNode && pipNode) {
      const s = stageNode.getBoundingClientRect()
      const p = pipNode.getBoundingClientRect()
      if (s.width > 0 && s.height > 0 && p.width > 0) {
        return clampAspectWindow(
          { x: (p.left - s.left) / s.width, y: (p.top - s.top) / s.height, width: p.width / s.width },
          { width: s.width, height: s.height },
          aspect,
          PREVIEW_WIDTH_BOUNDS,
          safeInsets,
        )
      }
    }
    return clampAspectWindow({ x: 0.76, y: 0.68, width: 0.22 }, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets)
  }, [active, aspect, safeInsets, stage, stageRef])

  const commit = useCallback((next: AspectWindow) => {
    setSaved(next)
    savePreviewWindow(next)
    onPlacedChange?.(true)
  }, [onPlacedChange])

  const markDragging = useCallback((): void => {
    stageRef.current?.setAttribute('data-window-dragging', 'true')
    rootRef.current?.setAttribute('data-dragging', 'true')
    window.dispatchEvent(new Event(RELEASE_DANMAKU_HOVER_EVENT))
  }, [stageRef])

  const stepGesture = useCallback((clientX: number, clientY: number): void => {
    const state = gesture.current
    if (!state || stage.width <= 0 || stage.height <= 0) return
    const dxPx = clientX - state.x
    const dyPx = clientY - state.y

    if (!state.started) {
      if (Math.hypot(dxPx, dyPx) < DRAG_THRESHOLD_PX) return
      state.started = true
      suppressClick.current = true
      try { swapRef.current?.setPointerCapture?.(state.pointerId) } catch { /* Window listeners remain active. */ }
      markDragging()
      setDraft(state.origin)
    }

    const next = state.mode === 'move'
      ? clampAspectWindow({ x: state.origin.x + dxPx / stage.width, y: state.origin.y + dyPx / stage.height, width: state.origin.width }, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets)
      : resizeAspectWindow(state.origin, state.mode, dxPx, dyPx, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets)
    state.next = next

    if (state.mode === 'move') {
      const node = rootRef.current
      if (node) {
        node.style.transform = `translate(${(next.x - state.origin.x) * stage.width}px, ${(next.y - state.origin.y) * stage.height}px)`
      }
      return
    }
    state.frame ??= requestAnimationFrame(() => {
      state.frame = null
      if (gesture.current === state && state.next) setDraft(state.next)
    })
  }, [aspect, markDragging, safeInsets, stage])

  const finishGesture = useCallback((): void => {
    const state = gesture.current
    if (!state) return
    gesture.current = null
    if (state.frame !== null) cancelAnimationFrame(state.frame)
    if (rootRef.current) rootRef.current.style.transform = ''
    clearStageDragging()
    setDraft(null)
    if (state.started && state.next) {
      commit(state.next)
      if (suppressTimer.current !== null) clearTimeout(suppressTimer.current)
      suppressTimer.current = setTimeout(() => { suppressClick.current = false; suppressTimer.current = null }, 0)
    }
  }, [clearStageDragging, commit])

  // Window-level listeners ensure fast pointer flicks past the 4px threshold never drop the drag.
  useEffect(() => {
    if (stage.width <= 0 || stage.height <= 0) return
    const onMove = (event: PointerEvent): void => {
      if (gesture.current && gesture.current.pointerId === event.pointerId) {
        stepGesture(event.clientX, event.clientY)
      }
    }
    const onEnd = (event: PointerEvent): void => {
      if (gesture.current && gesture.current.pointerId === event.pointerId) {
        finishGesture()
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
    }
  }, [finishGesture, stage.height, stage.width, stepGesture])

  const beginMove = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0 || stage.width <= 0 || stage.height <= 0) return
    // Synchronously cancel enter/reset WAAPI transforms BEFORE measuring baseline geometry.
    cancelWindowAnimations()
    gesture.current = {
      mode: 'move',
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin: measureCurrentWindow(),
      started: false,
      next: null,
      frame: null,
    }
  }

  const beginResize = (handle: ResizeHandle) => (event: React.PointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || stage.width <= 0 || stage.height <= 0) return
    event.preventDefault()
    event.stopPropagation()
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* Synthetic pointer in tests. */ }
    cancelWindowAnimations()
    const origin = measureCurrentWindow()
    markDragging()
    setDraft(origin)
    gesture.current = {
      mode: handle,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin,
      started: true,
      next: origin,
      frame: null,
    }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (stage.width <= 0 || stage.height <= 0) return
    if (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '_') {
      const grow = event.key === '+' || event.key === '='
      const step = event.shiftKey ? 0.04 : 0.015
      event.preventDefault()
      event.stopPropagation()
      cancelWindowAnimations()
      const current = measureCurrentWindow()
      commit(clampAspectWindow({ ...current, width: current.width + (grow ? step : -step) }, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets))
      return
    }
    if (event.altKey) {
      const step = event.shiftKey ? 0.04 : 0.015
      const widthDelta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? step
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -step : 0
      if (!widthDelta) return
      event.preventDefault()
      event.stopPropagation()
      cancelWindowAnimations()
      const current = measureCurrentWindow()
      commit(clampAspectWindow({ ...current, width: current.width + widthDelta }, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets))
      return
    }
    const step = event.shiftKey ? 0.05 : 0.01
    const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
    const d = delta[event.key]
    if (!d) return
    event.preventDefault()
    event.stopPropagation()
    cancelWindowAnimations()
    const current = measureCurrentWindow()
    commit(clampAspectWindow({ ...current, x: current.x + d[0], y: current.y + d[1] }, stage, aspect, PREVIEW_WIDTH_BOUNDS, safeInsets))
  }

  const placed = active && stage.width > 0 && stage.height > 0
    ? {
        left: `${active.x * stage.width}px`,
        top: `${active.y * stage.height}px`,
        width: `${active.width * stage.width}px`,
        height: `${(active.width * stage.width) / aspect}px`,
        right: 'auto',
        bottom: 'auto',
        aspectRatio: 'auto',
      } satisfies React.CSSProperties
    : undefined

  return (
    <div
      ref={rootRef}
      className="pip"
      data-tour="preview-pip"
      data-role={role}
      data-placed={placed ? 'true' : undefined}
      data-status-tone={statusBadge?.tone}
      style={placed}
      onKeyDown={onKeyDown}
    >
      <button
        ref={swapRef}
        type="button"
        className="pip-swap"
        onPointerDown={beginMove}
        onLostPointerCapture={finishGesture}
        onClick={(event) => {
          if (suppressClick.current) {
            suppressClick.current = false
            event.preventDefault()
            return
          }
          onSwap()
        }}
        aria-label={`将${ROLE_LABEL[role]}切换为主画面`}
        title={statusBadge?.title ?? statusBadge?.text ?? '切换为主画面'}
      >
        <span className="pip-mount" ref={mirrorCanvas ? undefined : mountRef}>
          {mirrorCanvas && (
            <canvas
              ref={mirrorCanvasRef}
              className="media-element pip-preview-canvas"
              data-role={role}
              aria-hidden="true"
            />
          )}
        </span>
        {commercialBreak && (
          <span className="pip-ad-badge" title={TWITCH_COMMERCIAL_BREAK_NOTICE}>{TWITCH_COMMERCIAL_BREAK_BADGE}</span>
        )}
        {statusBadge && (
          <span
            className="pip-status-badge"
            data-tone={statusBadge.tone}
            data-offset={commercialBreak || undefined}
            title={statusBadge.title ?? statusBadge.text}
          >
            {statusBadge.text}
          </span>
        )}
        <span className="pip-label">{ROLE_LABEL[role]}</span>
      </button>
      <div className="pip-actions">
        {onJoinSplit && (
          <button
            type="button"
            className="pip-action pip-split"
            onClick={onJoinSplit}
            aria-label="并入分屏"
            title="将同步副画面并入分屏"
          >
            <Icon name="layout" />
          </button>
        )}
        {onPopout && (
          <button
            type="button"
            className="pip-action pip-popout"
            onClick={onPopout}
            aria-label="弹出到独立窗口"
            title="弹出到独立窗口（可拖至副屏）"
          >
            <Icon name="popout" />
          </button>
        )}
        <button type="button" className="pip-action pip-hide" onClick={onHide} aria-label="隐藏小画面" title="隐藏小画面">
          <Icon name="close" />
        </button>
      </div>
      <div className="pip-handles" aria-hidden="true">
        {RESIZE_HANDLES.map((handle) => (
          <span
            key={handle}
            className={`pip-handle pip-handle-${handle}${handle === 'se' ? ' pip-resize' : ''}`}
            data-handle={handle}
            onPointerDown={beginResize(handle)}
            onLostPointerCapture={finishGesture}
          />
        ))}
      </div>
    </div>
  )
}
