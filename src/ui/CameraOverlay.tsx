/**
 * Streamer camera overlay: a crop of the commentary picture drawn on the stage.
 *
 * Canvas, not a second <video>: the commentary element is the one MediaEngine owns and
 * syncs, and a second element would decode the stream twice and drift. Drawing a sub-rect
 * of the existing element preserves the original video for sync and recognition.
 * WebGPU optionally upscales that crop; the fallback retains the original 2D drawing.
 *
 * By default the visual picture sits beneath the scrolling danmaku layer while the 8 edge
 * and corner resize handles sit above it:
 * - Edges and corners always resize cleanly without being interrupted by passing danmaku.
 * - Hovering a danmaku over the camera body still pauses it and opens its action menu.
 * - Pressing and dragging anywhere on the camera body — even starting right on a danmaku
 *   text — releases the danmaku and drags the camera window smoothly.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { useAnimationFrame } from '../app/hooks'
import type { CameraConfig, CameraWindow } from '../app/camera'
import { normalizeWindow } from '../app/camera'
import {
  clampAspectWindow,
  DRAG_THRESHOLD_PX,
  RELEASE_DANMAKU_HOVER_EVENT,
  RESIZE_HANDLES,
  resizeAspectWindow,
  type ResizeHandle,
  type StageInsets,
} from './floatingWindow'
import {
  canAnimateElement,
  cancelSlotGhost,
  EASE_EXIT,
  EASE_OUT,
  scheduleSlotGhost,
  snapshotVisualToCanvas,
} from '../studio/motion'
import { useCameraUpscale, type CameraUpscaleState } from './useCameraUpscale'

const CAMERA_WIDTH_BOUNDS = { min: 0.08, max: 0.6 } as const

function hasOpenModalOrPopover(): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"], [data-popover-open="true"]')) {
    return true
  }
  try {
    return document.querySelector('[role="dialog"]:popover-open') !== null
  } catch {
    return false
  }
}

interface Props {
  config: CameraConfig
  onWindow: (window: CameraWindow) => void
  /** The stage the overlay is placed in; positions are fractions of its box. */
  stageRef: React.RefObject<HTMLDivElement | null>
  fitStage?: boolean
  safeInsets?: StageInsets
  /** Increments on explicit 重置小窗位置 so the overlay glides back smoothly without affecting drag. */
  resetToken?: number
  onUpscaleState?: (state: CameraUpscaleState) => void
  /** Clicking without dragging (>= 4px threshold) or pressing Enter/Space swaps commentary to main. */
  onQuickSwitch?: (keyCode?: string) => void
  /** Compact status/action pill displayed over the camera crop. */
  quickSwitchHint?: string | null
  /** Highlight the overlay when the official stream is buffering, stalled, reconnecting or errored. */
  quickSwitchAlert?: boolean
}

export function CameraOverlay({
  config,
  onWindow,
  stageRef,
  fitStage = false,
  safeInsets,
  resetToken = 0,
  onUpscaleState,
  onQuickSwitch,
  quickSwitchHint = null,
  quickSwitchAlert = false,
}: Props): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const belowDanmaku = snapshot.settings.danmaku.danmakuOverCamera
  const commentaryDescriptor = snapshot.media?.commentary?.descriptor
  const video = session.engine.element('commentary')
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const canvas2dCtxRef = useRef<{ canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null>(null)
  const last2dFrameRef = useRef<{
    target: HTMLCanvasElement
    video: HTMLVideoElement
    videoWidth: number
    videoHeight: number
    width: number
    height: number
    cropKey: string
    mediaTime: number
    frameCount: number
    frameCountAtMs: number
    drawWallMs: number
  } | null>(null)
  const lastRvfc2dMsRef = useRef(0)
  const [stage, setStage] = useState({ width: 0, height: 0 })
  const [draft, setDraft] = useState<CameraWindow | null>(null)
  const box = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const handlesRef = useRef<HTMLDivElement | null>(null)
  const windowAnimationsRef = useRef<Set<Animation>>(new Set())
  const wasVisibleRef = useRef(false)
  const prevResetTokenRef = useRef(resetToken)
  const lastRenderedBoxRef = useRef<{
    left: number
    top: number
    width: number
    height: number
    border: number
    belowDanmaku: boolean
    crop: CameraConfig['crop']
  } | null>(null)
  const authorizedClick = useRef<{ pointerId: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const suppressedAcceptedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ignoredPointers = useRef<Set<number>>(new Set())
  const multiPointerOverlapTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDanmaku = useRef<{ pointerId: number; x: number; y: number; origin: CameraWindow } | null>(null)
  const drag = useRef<{
    mode: 'move' | ResizeHandle
    pointerId: number
    x: number
    y: number
    origin: CameraWindow
    /** True once a resize starts or a move crosses `DRAG_THRESHOLD_PX`. */
    started: boolean
    /** Where the window would land now; committed on release. */
    next: CameraWindow | null
    frame: number | null
  } | null>(null)

  const clearAuthorizedClick = useCallback(() => {
    if (authorizedClick.current) {
      clearTimeout(authorizedClick.current.timer)
      authorizedClick.current = null
    }
  }, [])

  const armSuppressedAccepted = useCallback(() => {
    clearAuthorizedClick()
    if (suppressedAcceptedTimer.current !== null) clearTimeout(suppressedAcceptedTimer.current)
    suppressedAcceptedTimer.current = setTimeout(() => {
      suppressedAcceptedTimer.current = null
    }, 0)
  }, [clearAuthorizedClick])

  const armMultiPointerOverlap = useCallback(() => {
    if (multiPointerOverlapTimer.current !== null) clearTimeout(multiPointerOverlapTimer.current)
    multiPointerOverlapTimer.current = setTimeout(() => {
      multiPointerOverlapTimer.current = null
    }, 0)
  }, [])

  const cancelWindowAnimations = useCallback(() => {
    for (const anim of windowAnimationsRef.current) {
      try { anim.cancel() } catch { /* Ignore finished animations. */ }
    }
    windowAnimationsRef.current.clear()
    if (bodyRef.current) bodyRef.current.style.transformOrigin = ''
    if (handlesRef.current) handlesRef.current.style.transformOrigin = ''
  }, [])

  const trackWindowAnimation = useCallback((anim: Animation, clearOriginOnDone?: HTMLElement): void => {
    windowAnimationsRef.current.add(anim)
    const forget = (): void => {
      windowAnimationsRef.current.delete(anim)
      if (clearOriginOnDone && windowAnimationsRef.current.size === 0) {
        clearOriginOnDone.style.transformOrigin = ''
      }
    }
    anim.onfinish = forget
    anim.oncancel = forget
  }, [])

  const spawnCameraExitGhost = useCallback((stageNode: HTMLDivElement | null) => {
    const snap = lastRenderedBoxRef.current
    if (!stageNode || !stageNode.isConnected || !snap || snap.width <= 0 || snap.height <= 0) return
    const currentVideo = session.engine.element('commentary')
    let frame: HTMLCanvasElement | null = null
    if (currentVideo && currentVideo.readyState >= 2 && currentVideo.videoWidth > 0 && currentVideo.videoHeight > 0) {
      frame = snapshotVisualToCanvas(currentVideo, snap.width, snap.height, {
        sx: snap.crop.x * currentVideo.videoWidth,
        sy: snap.crop.y * currentVideo.videoHeight,
        sw: Math.max(1, snap.crop.w * currentVideo.videoWidth),
        sh: Math.max(1, snap.crop.h * currentVideo.videoHeight),
      })
    } else if (canvas.current && canvas.current.width > 0 && canvas.current.height > 0) {
      frame = snapshotVisualToCanvas(canvas.current, snap.width, snap.height)
    }
    scheduleSlotGhost(stageNode, 'camera', () => {
      const ghost = document.createElement('div')
      ghost.className = 'floating-exit-ghost camera-exit-ghost'
      ghost.setAttribute('aria-hidden', 'true')
      ;(ghost as HTMLElement & { inert?: boolean }).inert = true
      ghost.style.left = `${snap.left}px`
      ghost.style.top = `${snap.top}px`
      ghost.style.width = `${snap.width}px`
      ghost.style.height = `${snap.height}px`
      ghost.style.borderRadius = '0px'
      ghost.style.zIndex = snap.belowDanmaku ? '4' : '8'
      if (frame) {
        frame.className = 'camera-canvas'
        frame.style.borderRadius = '0px'
        ghost.appendChild(frame)
      }
      stageNode.appendChild(ghost)
      if (!canAnimateElement(ghost)) {
        ghost.remove()
        return null
      }
      const anim = ghost.animate(
        [
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.92)' },
        ],
        { duration: 150, easing: EASE_EXIT, fill: 'forwards' },
      )
      return { root: ghost, animations: [anim], timeoutMs: 150 }
    })
  }, [session])

  const clearStageDragging = useCallback(() => {
    stageRef.current?.removeAttribute('data-window-dragging')
    box.current?.removeAttribute('data-dragging')
  }, [stageRef])

  useEffect(() => () => {
    cancelWindowAnimations()
    if (drag.current?.frame != null) cancelAnimationFrame(drag.current.frame)
    clearAuthorizedClick()
    if (suppressedAcceptedTimer.current !== null) clearTimeout(suppressedAcceptedTimer.current)
    if (multiPointerOverlapTimer.current !== null) clearTimeout(multiPointerOverlapTimer.current)
    ignoredPointers.current.clear()
    drag.current = null
    clearStageDragging()
    setInteractionRef.current?.({ dragging: false, resizing: false })
  }, [cancelWindowAnimations, clearAuthorizedClick, clearStageDragging])

  useEffect(() => {
    const node = stageRef.current
    if (!node) return
    const measure = (): void => setStage({ width: node.clientWidth, height: node.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [stageRef])

  const aspect = config.crop.h > 0 ? (config.crop.w / config.crop.h) : 16 / 9
  const readVideoAspect = useCallback((): number => (
    video && video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : 16 / 9
  ), [video])
  const [trackedVideoAspect, setTrackedVideoAspect] = useState<number>(readVideoAspect)
  useEffect(() => {
    const sync = (): void => {
      const next = readVideoAspect()
      setTrackedVideoAspect(previous => (previous === next ? previous : next))
    }
    sync()
    if (!video) return
    video.addEventListener('loadedmetadata', sync)
    video.addEventListener('resize', sync)
    return () => {
      video.removeEventListener('loadedmetadata', sync)
      video.removeEventListener('resize', sync)
    }
  }, [video, readVideoAspect, commentaryDescriptor])
  const liveVideoAspect = video && video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : null
  const videoAspect = liveVideoAspect ?? trackedVideoAspect
  // Crop fractions are of the video frame, so the on-screen aspect is crop aspect x frame aspect.
  const screenAspect = aspect * videoAspect
  const settledWin = fitStage || (stage.width > 0 && stage.height > 0)
    ? clampWindow(config.window, stage, screenAspect, safeInsets)
    : config.window
  const win = draft ?? settledWin
  const widthPx = win.width * stage.width
  const heightPx = widthPx / screenAspect
  const settledWidthPx = settledWin.width * stage.width
  const settledHeightPx = settledWidthPx / screenAspect
  const upscale = useCameraUpscale(config, settledWidthPx, settledHeightPx, draft !== null)
  const setInteractionRef = useRef(upscale.setInteraction)
  setInteractionRef.current = upscale.setInteraction
  const { mode, tier, reason, effectiveTier, scale } = upscale.state
  const { displayCanvas, needsFallbackPaint, notifyFallbackPainted } = upscale
  const setDisplayCanvas = useCallback((node: HTMLCanvasElement | null) => {
    canvas.current = node
    if (!node || canvas2dCtxRef.current?.canvas !== node) {
      canvas2dCtxRef.current = null
      last2dFrameRef.current = null
    }
    if (displayCanvas) displayCanvas.current = node
  }, [displayCanvas])

  useEffect(() => {
    onUpscaleState?.(upscale.state)
  }, [onUpscaleState, upscale.state])

  const readVideoFrameCount = (el: HTMLVideoElement): number => {
    if (typeof el.getVideoPlaybackQuality === 'function') {
      try {
        const quality = el.getVideoPlaybackQuality()
        if (quality && typeof quality.totalVideoFrames === 'number' && Number.isFinite(quality.totalVideoFrames)) {
          return quality.totalVideoFrames
        }
      } catch { /* Ignore unsupported playback quality queries. */ }
    }
    const webkitDecoded = (el as HTMLVideoElement & { webkitDecodedFrameCount?: unknown }).webkitDecodedFrameCount
    return typeof webkitDecoded === 'number' && Number.isFinite(webkitDecoded) ? webkitDecoded : -1
  }

  const draw2dFallback = useCallback((force = false, explicitFrameCount?: number): boolean => {
    const target = canvas.current
    const currentVideo = session.engine.element('commentary')
    if (!target || !currentVideo || currentVideo.readyState < 2 || !currentVideo.videoWidth) return false
    const { crop } = config
    const sx = crop.x * currentVideo.videoWidth
    const sy = crop.y * currentVideo.videoHeight
    const sw = Math.max(1, crop.w * currentVideo.videoWidth)
    const sh = Math.max(1, crop.h * currentVideo.videoHeight)
    // Preserve the legacy backing store and cap whenever GPU presentation is inactive.
    const width = Math.round(Math.min(sw, 960))
    const height = Math.round(width * (sh / sw))
    const cropKey = `${crop.x},${crop.y},${crop.w},${crop.h}`
    const mediaTime = currentVideo.currentTime
    const frameCount = explicitFrameCount ?? readVideoFrameCount(currentVideo)
    const now = performance.now()
    const prev = last2dFrameRef.current

    if (
      !force
      && prev
      && prev.target === target
      && prev.video === currentVideo
      && prev.videoWidth === currentVideo.videoWidth
      && prev.videoHeight === currentVideo.videoHeight
      && prev.width === width
      && prev.height === height
      && target.width === width
      && target.height === height
      && prev.cropKey === cropKey
    ) {
      const frameCountChanged = frameCount >= 0 && frameCount !== prev.frameCount
      const mediaTimeChanged = mediaTime !== prev.mediaTime
      if (!frameCountChanged && !mediaTimeChanged) return false
      // On 120Hz/240Hz monitors, `currentTime` interpolates via the audio clock between decoded
      // video frames. Skip intermediate display ticks while `totalVideoFrames` is actively advancing.
      if (!frameCountChanged && frameCount > 0 && prev.frameCountAtMs > 0 && now - prev.frameCountAtMs < 200) {
        return false
      }
      if (!frameCountChanged && prev.drawWallMs > 0 && now - prev.drawWallMs < 15) {
        return false
      }
    }
    if (target.width !== width || target.height !== height) {
      target.width = width
      target.height = height
    }
    let ctx = canvas2dCtxRef.current?.canvas === target ? canvas2dCtxRef.current.ctx : null
    if (!ctx) {
      ctx = target.getContext('2d', { alpha: false }) ?? target.getContext('2d')
      if (!ctx) return false
      canvas2dCtxRef.current = { canvas: target, ctx }
    }
    ctx.drawImage(currentVideo, sx, sy, sw, sh, 0, 0, width, height)
    const frameCountAdvanced = frameCount > 0 && (!prev || prev.video !== currentVideo || frameCount !== prev.frameCount)
    last2dFrameRef.current = {
      target,
      video: currentVideo,
      videoWidth: currentVideo.videoWidth,
      videoHeight: currentVideo.videoHeight,
      width,
      height,
      cropKey,
      mediaTime,
      frameCount,
      frameCountAtMs: frameCountAdvanced ? now : (prev?.video === currentVideo ? prev.frameCountAtMs : 0),
      drawWallMs: now,
    }
    return true
  }, [config, session])

  // Paint 2D synchronously right after DOM mount/switch or during a background reconfigure handoff.
  useLayoutEffect(() => {
    if (!config.enabled || stage.width <= 0 || (mode === 'webgpu' && !needsFallbackPaint)) return
    if (draw2dFallback(true) && needsFallbackPaint) notifyFallbackPainted?.()
  }, [config.enabled, stage.width, mode, needsFallbackPaint, draw2dFallback, notifyFallbackPainted])

  const steady2dActive = config.enabled && stage.width > 0 && mode !== 'webgpu' && !needsFallbackPaint
  const hasRvfc2d = Boolean(video && typeof video.requestVideoFrameCallback === 'function')

  // In steady-state 2D mode, drive canvas blits from decoded video frames via rVFC (plus media
  // lifecycle events and a lightweight stale-rVFC watchdog) instead of redrawing on every 144Hz/240Hz rAF.
  useEffect(() => {
    if (!steady2dActive || !video) return
    let cancelled = false
    let rvfcId: number | null = null
    let watchdog: ReturnType<typeof setInterval> | null = null

    const scheduleFrame = (): void => {
      if (cancelled || rvfcId !== null || typeof video.requestVideoFrameCallback !== 'function') return
      try {
        rvfcId = video.requestVideoFrameCallback((_now, metadata) => {
          rvfcId = null
          if (cancelled) return
          lastRvfc2dMsRef.current = performance.now()
          const presented = typeof metadata?.presentedFrames === 'number' ? metadata.presentedFrames : undefined
          draw2dFallback(true, presented)
          scheduleFrame()
        })
      } catch {
        rvfcId = null
      }
    }

    const onVideoEvent = (event: Event): void => {
      if ((event.type === 'loadeddata' || event.type === 'canplay' || event.type === 'playing') && rvfcId === null) {
        scheduleFrame()
      }
      draw2dFallback(true)
    }
    const events = ['loadedmetadata', 'loadeddata', 'canplay', 'resize', 'seeked', 'playing'] as const
    for (const name of events) video.addEventListener(name, onVideoEvent)

    scheduleFrame()
    if (hasRvfc2d) {
      watchdog = setInterval(() => {
        if (cancelled) return
        if (performance.now() - lastRvfc2dMsRef.current >= 250) {
          if (rvfcId !== null && !video.paused && typeof video.cancelVideoFrameCallback === 'function') {
            try { video.cancelVideoFrameCallback(rvfcId) } catch { /* Ignore detached video. */ }
            rvfcId = null
          }
          if (rvfcId === null) scheduleFrame()
          draw2dFallback(false)
        }
      }, 250)
    }

    return () => {
      cancelled = true
      for (const name of events) video.removeEventListener(name, onVideoEvent)
      if (watchdog !== null) clearInterval(watchdog)
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(rvfcId) } catch { /* Ignore detached video. */ }
      }
    }
  }, [steady2dActive, video, hasRvfc2d, draw2dFallback, commentaryDescriptor])

  // Keep rAF retries active during `needsFallbackPaint` WebGPU handoff (where readyState may settle
  // without a fresh rVFC) and as a frame-gated fallback when rVFC is unavailable.
  useAnimationFrame(() => {
    if (needsFallbackPaint) {
      if (draw2dFallback(true)) notifyFallbackPainted?.()
      return
    }
    draw2dFallback(false)
  }, config.enabled && (Boolean(needsFallbackPaint) || (mode !== 'webgpu' && !hasRvfc2d)))

  const applyTranslate = (tx: number, ty: number): void => {
    const value = tx === 0 && ty === 0 ? '' : `translate3d(${tx}px, ${ty}px, 0)`
    if (bodyRef.current) bodyRef.current.style.transform = value
    if (handlesRef.current) handlesRef.current.style.transform = value
  }

  const markDragging = useCallback((): void => {
    stageRef.current?.setAttribute('data-window-dragging', 'true')
    box.current?.setAttribute('data-dragging', 'true')
    window.dispatchEvent(new Event(RELEASE_DANMAKU_HOVER_EVENT))
  }, [stageRef])

  const stepGesture = useCallback((clientX: number, clientY: number): void => {
    const state = drag.current
    if (!state || stage.width <= 0 || stage.height <= 0) return
    const dxPx = clientX - state.x
    const dyPx = clientY - state.y
    if (!state.started) {
      if (Math.hypot(dxPx, dyPx) < DRAG_THRESHOLD_PX) return
      state.started = true
      armSuppressedAccepted()
      try { bodyRef.current?.setPointerCapture?.(state.pointerId) } catch { /* Window listeners stay active. */ }
      markDragging()
      setInteractionRef.current?.({ dragging: true, resizing: state.mode !== 'move' })
    }
    const next = state.mode === 'move'
      ? clampWindow({ ...state.origin, x: state.origin.x + dxPx / stage.width, y: state.origin.y + dyPx / stage.height }, stage, screenAspect, safeInsets)
      : clampWindow(resizeAspectWindow(state.origin, state.mode, dxPx, dyPx, stage, screenAspect, CAMERA_WIDTH_BOUNDS, safeInsets), stage, screenAspect, safeInsets)
    state.next = next
    if (state.mode === 'move') {
      state.frame ??= requestAnimationFrame(() => {
        state.frame = null
        if (drag.current === state && state.next) {
          applyTranslate((state.next.x - state.origin.x) * stage.width, (state.next.y - state.origin.y) * stage.height)
        }
      })
      return
    }
    state.frame ??= requestAnimationFrame(() => {
      state.frame = null
      if (drag.current === state && state.next) setDraft(state.next)
    })
  }, [armSuppressedAccepted, markDragging, safeInsets, screenAspect, stage])

  const end = useCallback((pointerId: number, cancelled = false, releasePoint?: { x: number; y: number }): void => {
    if (ignoredPointers.current.has(pointerId)) {
      ignoredPointers.current.delete(pointerId)
      armMultiPointerOverlap()
      return
    }
    const state = drag.current
    if (!state || state.pointerId !== pointerId) return
    if (!cancelled && !state.started && releasePoint && Math.hypot(releasePoint.x - state.x, releasePoint.y - state.y) >= DRAG_THRESHOLD_PX) {
      stepGesture(releasePoint.x, releasePoint.y)
    }

    drag.current = null
    if (state.frame !== null) cancelAnimationFrame(state.frame)
    // Left and top take over from the transform before the next paint, so nothing jumps.
    applyTranslate(0, 0)
    clearStageDragging()
    setDraft(null)
    setInteractionRef.current?.({ dragging: false, resizing: false })
    if (state.started || cancelled) {
      armSuppressedAccepted()
    } else if (state.mode === 'move') {
      clearAuthorizedClick()
      authorizedClick.current = {
        pointerId,
        timer: setTimeout(() => { authorizedClick.current = null }, 0),
      }
    }
    if (state.started && state.next) onWindow(state.next)
  }, [armMultiPointerOverlap, armSuppressedAccepted, clearAuthorizedClick, clearStageDragging, onWindow, stepGesture])

  const cancelActiveDrag = useCallback(() => {
    pendingDanmaku.current = null
    if (drag.current) {
      end(drag.current.pointerId, true)
    }
  }, [end])

  // Element blur happens naturally when pressing a danmaku bullet floating over a focused camera
  // before the handoff drag crosses the threshold; only cancel an already-active drag here, while
  // window blur cancels both active drags and pending danmaku handoffs.
  const cancelOverlayDragOnBlur = useCallback(() => {
    if (drag.current) {
      end(drag.current.pointerId, true)
    }
  }, [end])

  useEffect(() => {
    window.addEventListener('blur', cancelActiveDrag)
    return () => window.removeEventListener('blur', cancelActiveDrag)
  }, [cancelActiveDrag])

  const visible = config.enabled && stage.width > 0
  const leftPx = win.x * stage.width
  const topPx = win.y * stage.height

  // Coordinate enter fade-scale, hide exit ghost (covering both `config.enabled: false` and unmount),
  // and smooth WAAPI FLIP glide on explicit `重置小窗位置`, animating body & handles while keeping
  // the outer `.camera-overlay` stacking-context-free (`z-index: auto`).
  useLayoutEffect(() => {
    const stageNode = stageRef.current
    const wasVisible = wasVisibleRef.current
    const resetChanged = prevResetTokenRef.current !== resetToken
    prevResetTokenRef.current = resetToken

    if (visible) {
      cancelSlotGhost(stageNode, 'camera')
      const body = bodyRef.current
      const handles = handlesRef.current
      if (!wasVisible) {
        cancelWindowAnimations()
        for (const el of [body, handles]) {
          if (!el || !canAnimateElement(el)) continue
          trackWindowAnimation(el.animate(
            [
              { opacity: 0, transform: 'scale(0.92)' },
              { opacity: 1, transform: 'scale(1)' },
            ],
            { duration: 170, easing: EASE_OUT },
          ))
        }
      } else if (resetChanged && !drag.current && lastRenderedBoxRef.current) {
        const prev = lastRenderedBoxRef.current
        const dx = prev.left - leftPx
        const dy = prev.top - topPx
        const sx = widthPx > 0 ? prev.width / widthPx : 1
        const sy = heightPx > 0 ? prev.height / heightPx : 1
        if (Math.hypot(dx, dy) > 1 || Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01) {
          cancelWindowAnimations()
          for (const el of [body, handles]) {
            if (!el || !canAnimateElement(el)) continue
            el.style.transformOrigin = 'top left'
            trackWindowAnimation(el.animate(
              [
                { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
                { transform: 'translate(0, 0) scale(1, 1)' },
              ],
              { duration: 240, easing: EASE_OUT },
            ), el)
          }
        }
      }
      wasVisibleRef.current = true
      lastRenderedBoxRef.current = {
        left: leftPx,
        top: topPx,
        width: widthPx,
        height: heightPx,
        border: win.border,
        belowDanmaku,
        crop: config.crop,
      }
    } else if (wasVisible) {
      wasVisibleRef.current = false
      cancelWindowAnimations()
      spawnCameraExitGhost(stageNode)
      lastRenderedBoxRef.current = null
    }
  }, [
    visible,
    resetToken,
    leftPx,
    topPx,
    widthPx,
    heightPx,
    win.border,
    belowDanmaku,
    config.crop,
    stageRef,
    cancelWindowAnimations,
    trackWindowAnimation,
    spawnCameraExitGhost,
  ])

  useLayoutEffect(() => {
    const stageNode = stageRef.current
    return () => {
      if (wasVisibleRef.current) {
        spawnCameraExitGhost(stageNode)
      }
    }
  }, [stageRef, spawnCameraExitGhost])

  const begin = (gestureMode: 'move' | ResizeHandle) => (event: React.PointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return
    if (drag.current) {
      if (gestureMode === 'move' && event.pointerId !== drag.current.pointerId) {
        ignoredPointers.current.add(event.pointerId)
        armMultiPointerOverlap()
      }
      return
    }
    cancelWindowAnimations()
    pendingDanmaku.current = null
    event.stopPropagation()
    if (gestureMode !== 'move') {
      event.preventDefault()
      armSuppressedAccepted()
      try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* Synthetic pointer in tests. */ }
      markDragging()
      setInteractionRef.current?.({ dragging: true, resizing: true })
      setDraft(win)
      drag.current = {
        mode: gestureMode,
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        origin: win,
        started: true,
        next: null,
        frame: null,
      }
      return
    }
    box.current?.focus({ preventScroll: true })
    drag.current = {
      mode: 'move',
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin: win,
      started: false,
      next: null,
      frame: null,
    }
  }

  // Keep hover affordance steady and hand off press-and-drag when a scrolling danmaku sits over the camera body.
  const latestWin = useRef(win)
  useLayoutEffect(() => {
    latestWin.current = win
  }, [win])
  useEffect(() => {
    const stageNode = stageRef.current
    if (!stageNode || !config.enabled || stage.width <= 0) return

    const insideCamera = (clientX: number, clientY: number): boolean => {
      const rect = box.current?.getBoundingClientRect()
      return !!rect && rect.width > 0 && rect.height > 0
        && clientX >= rect.left && clientX <= rect.right
        && clientY >= rect.top && clientY <= rect.bottom
    }

    const syncPointerInside = (event: PointerEvent): void => {
      if (drag.current?.started) return
      const overlayNode = box.current
      if (!overlayNode) return
      const target = event.target
      const overCameraDom = target instanceof Node && overlayNode.contains(target)
      const inside = overCameraDom || (
        !(target instanceof Element && target.closest('.pip, .extra-streams, .dm-menu') !== null)
        && insideCamera(event.clientX, event.clientY)
      )
      if (inside) {
        if (!overlayNode.hasAttribute('data-pointer-inside')) overlayNode.setAttribute('data-pointer-inside', 'true')
      } else if (overlayNode.hasAttribute('data-pointer-inside')) {
        overlayNode.removeAttribute('data-pointer-inside')
      }
    }

    const clearPointerInside = (): void => {
      box.current?.removeAttribute('data-pointer-inside')
    }

    const onWindowMove = (event: PointerEvent): void => {
      const pending = pendingDanmaku.current
      if (pending && event.pointerId === pending.pointerId) {
        if (drag.current || (event.pointerType === 'mouse' && (event.buttons & 1) === 0)) {
          pendingDanmaku.current = null
          return
        }
        if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < DRAG_THRESHOLD_PX) return
        pendingDanmaku.current = null
        armSuppressedAccepted()
        markDragging()
        setInteractionRef.current?.({ dragging: true, resizing: false })
        try { bodyRef.current?.setPointerCapture?.(event.pointerId) } catch { /* Fallback window listeners stay active. */ }
        drag.current = {
          mode: 'move',
          pointerId: event.pointerId,
          x: pending.x,
          y: pending.y,
          origin: pending.origin,
          started: true,
          next: null,
          frame: null,
        }
        stepGesture(event.clientX, event.clientY)
        return
      }
      if (drag.current && drag.current.pointerId === event.pointerId) {
        stepGesture(event.clientX, event.clientY)
      }
    }

    const onWindowEnd = (event: PointerEvent): void => {
      if (pendingDanmaku.current && event.pointerId === pendingDanmaku.current.pointerId) {
        pendingDanmaku.current = null
      }
      if (ignoredPointers.current.has(event.pointerId)) {
        ignoredPointers.current.delete(event.pointerId)
        armMultiPointerOverlap()
        return
      }
      if (drag.current && drag.current.pointerId === event.pointerId) {
        const cancelled = event.type === 'pointercancel'
        end(event.pointerId, cancelled, cancelled ? undefined : { x: event.clientX, y: event.clientY })
      }
    }

    const onStagePointerDown = (event: PointerEvent): void => {
      if (!belowDanmaku || event.button !== 0 || drag.current || pendingDanmaku.current) return
      const target = event.target
      if (!(target instanceof Element) || !target.closest('.danmaku-item') || target.closest('.dm-menu')) return
      if (!insideCamera(event.clientX, event.clientY)) return
      cancelWindowAnimations()
      pendingDanmaku.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, origin: latestWin.current }
    }

    stageNode.addEventListener('pointermove', syncPointerInside, { passive: true })
    stageNode.addEventListener('pointerleave', clearPointerInside)
    stageNode.addEventListener('pointerdown', onStagePointerDown)
    window.addEventListener('pointermove', onWindowMove, { passive: true })
    window.addEventListener('pointerup', onWindowEnd)
    window.addEventListener('pointercancel', onWindowEnd)
    return () => {
      pendingDanmaku.current = null
      clearPointerInside()
      stageNode.removeEventListener('pointermove', syncPointerInside)
      stageNode.removeEventListener('pointerleave', clearPointerInside)
      stageNode.removeEventListener('pointerdown', onStagePointerDown)
      window.removeEventListener('pointermove', onWindowMove)
      window.removeEventListener('pointerup', onWindowEnd)
      window.removeEventListener('pointercancel', onWindowEnd)
    }
  }, [armMultiPointerOverlap, armSuppressedAccepted, belowDanmaku, cancelWindowAnimations, config.enabled, end, markDragging, stage.width, stageRef, stepGesture])

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (
      onQuickSwitch
      && !event.repeat
      && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
      && (event.key === 'Enter' || event.key === ' ' || event.code === 'Space')
    ) {
      if (hasOpenModalOrPopover()) return
      event.preventDefault()
      event.stopPropagation()
      onQuickSwitch(event.code || (event.key === ' ' ? 'Space' : event.key))
      return
    }
    if (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '_') {
      const grow = event.key === '+' || event.key === '='
      const step = event.shiftKey ? 0.04 : 0.015
      event.preventDefault()
      event.stopPropagation()
      cancelWindowAnimations()
      onWindow(clampWindow({ ...win, width: win.width + (grow ? step : -step) }, stage, screenAspect, safeInsets))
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
      onWindow(clampWindow({ ...win, width: win.width + widthDelta }, stage, screenAspect, safeInsets))
      return
    }
    const step = event.shiftKey ? 0.05 : 0.01
    const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
    const d = delta[event.key]
    if (!d) return
    event.preventDefault()
    event.stopPropagation()
    cancelWindowAnimations()
    onWindow(clampWindow({ ...win, x: win.x + d[0], y: win.y + d[1] }, stage, screenAspect, safeInsets))
  }

  if (!config.enabled || stage.width <= 0) return null
  const bodyTitle = quickSwitchHint
    ? (quickSwitchAlert ? quickSwitchHint : `${quickSwitchHint}，拖动可移动`)
    : onQuickSwitch
      ? '点击切到解说主画面，拖动可移动'
      : undefined
  return (
    <div
      ref={box}
      className="camera-overlay"
      data-below-danmaku={belowDanmaku || undefined}
      data-swappable={onQuickSwitch ? 'true' : undefined}
      data-switch-alert={quickSwitchAlert ? 'true' : undefined}
      data-upscale-mode={mode}
      data-upscale-tier={tier}
      data-upscale-reason={reason}
      data-upscale-effective-tier={effectiveTier}
      data-upscale-scale={scale}
      role="group"
      aria-label={onQuickSwitch
        ? '主播摄像头小窗，点击切到解说主画面，拖动移动，四边或四角缩放，方向键微调'
        : '主播摄像头小窗，拖动移动，四边或四角缩放，方向键微调'}
      tabIndex={0}
      style={{
        left: `${win.x * stage.width}px`,
        top: `${win.y * stage.height}px`,
        width: `${widthPx}px`,
        height: `${heightPx}px`,
      }}
      onKeyDown={onKeyDown}
      onBlur={cancelOverlayDragOnBlur}
    >
      <div
        ref={bodyRef}
        className="camera-body"
        title={bodyTitle}
        style={{
          borderRadius: '0px',
        }}
        onPointerDown={begin('move')}
        onPointerUp={(event) => end(event.pointerId, false, { x: event.clientX, y: event.clientY })}
        onPointerCancel={(event) => end(event.pointerId, true)}
        onLostPointerCapture={(event) => end(event.pointerId, true)}
        onClick={(event) => {
          const rawPointerId = 'pointerId' in event.nativeEvent ? (event.nativeEvent as PointerEvent).pointerId : undefined
          const clickPointerId = typeof rawPointerId === 'number' && rawPointerId > 0 ? rawPointerId : null
          if (clickPointerId !== null) {
            if (authorizedClick.current?.pointerId === clickPointerId) {
              clearAuthorizedClick()
              if (!onQuickSwitch) return
              event.stopPropagation()
              onQuickSwitch()
              return
            }
            event.preventDefault()
            return
          }
          if (
            drag.current !== null
            || ignoredPointers.current.size > 0
            || multiPointerOverlapTimer.current !== null
            || suppressedAcceptedTimer.current !== null
          ) {
            event.preventDefault()
            return
          }
          if (authorizedClick.current !== null) clearAuthorizedClick()
          if (!onQuickSwitch) return
          event.stopPropagation()
          onQuickSwitch()
        }}
      >
        <canvas ref={setDisplayCanvas} className="camera-canvas" style={{ visibility: mode === 'webgpu' ? 'hidden' : undefined, borderRadius: '0px' }} />
        {upscale.active && <canvas key={upscale.canvasKey} ref={upscale.canvas} className="camera-canvas camera-canvas-gpu"
          style={{ visibility: mode === 'webgpu' ? undefined : 'hidden', borderRadius: '0px' }} />}
        {quickSwitchHint && (
          <span className="camera-switch-badge" data-alert={quickSwitchAlert ? 'true' : undefined}>
            {quickSwitchHint}
          </span>
        )}
      </div>
      <div ref={handlesRef} className="camera-handles" aria-hidden="true">
        {RESIZE_HANDLES.map((handle) => (
          <span
            key={handle}
            className={`camera-handle camera-handle-${handle}${handle === 'se' ? ' camera-resize' : ''}`}
            data-handle={handle}
            onPointerDown={begin(handle)}
            onPointerUp={(event) => end(event.pointerId, false, { x: event.clientX, y: event.clientY })}
            onPointerCancel={(event) => end(event.pointerId, true)}
            onLostPointerCapture={(event) => end(event.pointerId, true)}
          />
        ))}
      </div>
    </div>
  )
}

/** Keep the whole window inside the usable stage area. */
export function clampWindow(
  win: CameraWindow,
  stage: { width: number; height: number },
  screenAspect: number,
  safeInsets?: StageInsets,
): CameraWindow {
  const next = normalizeWindow(win)
  return clampAspectWindow(next, stage, screenAspect, CAMERA_WIDTH_BOUNDS, safeInsets)
}
