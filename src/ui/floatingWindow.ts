/**
 * Stage-relative geometry for aspect-locked floating windows (camera overlay and secondary
 * preview). Coordinates are stored as fractions of the stage so window resizes, fullscreen
 * and sidebar toggles preserve proportional placement.
 */

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

export const RESIZE_HANDLES: readonly ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** Fired when a small window begins dragging or resizing so any held danmaku menu releases immediately. */
export const RELEASE_DANMAKU_HOVER_EVENT = 'studio:release-danmaku-hover'

/** Minimum pointer movement in pixels before a press over danmaku or preview becomes a window drag. */
export const DRAG_THRESHOLD_PX = 4

export interface StageSize {
  width: number
  height: number
}

export interface AspectWindow {
  /** Top-left position as fractions of stage width and height. */
  x: number
  y: number
  /** Width as a fraction of stage width; height follows `aspect`. */
  width: number
}

export interface WidthBounds {
  min: number
  max: number
}

export interface StageInsets {
  top?: number
  right?: number
  bottom?: number
  left?: number
}

interface SafeArea {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

const clampNum = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

const nonNegative = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/**
 * Resolve usable stage bounds in pixels after subtracting overlay chrome insets.
 * On very small stages where chrome insets would leave less room than the minimum window
 * size, insets scale down proportionally so the window remains visible and manipulable.
 */
function resolveSafeArea(
  stage: StageSize,
  safeAspect: number,
  bounds: WidthBounds,
  insets?: StageInsets,
): SafeArea {
  let left = nonNegative(insets?.left)
  let right = nonNegative(insets?.right)
  let top = nonNegative(insets?.top)
  let bottom = nonNegative(insets?.bottom)

  const minW = Math.min(stage.width, Math.max(1, bounds.min * stage.width))
  const maxHorizontal = Math.max(0, stage.width - minW)
  if (left + right > maxHorizontal && left + right > 0) {
    const scale = maxHorizontal / (left + right)
    left *= scale
    right *= scale
  }

  const minH = Math.min(stage.height * 0.95, Math.max(1, (bounds.min * stage.width) / safeAspect))
  const maxVertical = Math.max(0, stage.height - minH)
  if (top + bottom > maxVertical && top + bottom > 0) {
    const scale = maxVertical / (top + bottom)
    top *= scale
    bottom *= scale
  }

  const safeRight = Math.max(left, stage.width - right)
  const safeBottom = Math.max(top, stage.height - bottom)
  return {
    left,
    top,
    right: safeRight,
    bottom: safeBottom,
    width: Math.max(0, safeRight - left),
    height: Math.max(0, safeBottom - top),
  }
}

/** Clamp an aspect-locked window so its entire box stays inside the usable stage area. */
export function clampAspectWindow<W extends AspectWindow>(
  win: W,
  stage: StageSize,
  aspect: number,
  bounds: WidthBounds = { min: 0.08, max: 0.6 },
  insets?: StageInsets,
): W {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
  const baseWidth = Number.isFinite(win.width) ? clampNum(win.width, bounds.min, bounds.max) : bounds.min
  const baseX = Number.isFinite(win.x) ? clampNum(win.x, 0, 0.95) : 0
  const baseY = Number.isFinite(win.y) ? clampNum(win.y, 0, 0.95) : 0
  if (stage.width <= 0 || stage.height <= 0) {
    return { ...win, x: baseX, y: baseY, width: baseWidth }
  }
  const safe = resolveSafeArea(stage, safeAspect, bounds, insets)
  const maxH = Math.min(0.95 * stage.height, safe.height)
  const desiredW = Math.min(baseWidth * stage.width, safe.width)
  const desiredH = desiredW / safeAspect
  // Shrink to fit when a tall aspect ratio or small safe area would exceed available height.
  const wPx = desiredH > maxH ? maxH * safeAspect : desiredW
  const hPx = desiredH > maxH ? maxH : desiredH
  const leftPx = clampNum(baseX * stage.width, safe.left, Math.max(safe.left, safe.right - wPx))
  const topPx = clampNum(baseY * stage.height, safe.top, Math.max(safe.top, safe.bottom - hPx))
  return {
    ...win,
    width: wPx / stage.width,
    x: leftPx / stage.width,
    y: topPx / stage.height,
  }
}

/**
 * Resize an aspect-locked window from any of the 8 edges or corners.
 *
 * Corner drags keep the opposite corner anchored; edge drags keep the opposite edge anchored
 * and expand symmetrically around the perpendicular center. Hitting a stage or safe-area edge
 * stops growth rather than sliding the anchored edge.
 */
export function resizeAspectWindow<W extends AspectWindow>(
  origin: W,
  handle: ResizeHandle,
  dxPx: number,
  dyPx: number,
  stage: StageSize,
  aspect: number,
  bounds: WidthBounds = { min: 0.08, max: 0.6 },
  insets?: StageInsets,
): W {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
  if (stage.width <= 0 || stage.height <= 0) return origin

  const stageW = stage.width
  const stageH = stage.height
  const safe = resolveSafeArea(stage, safeAspect, bounds, insets)
  const left0 = origin.x * stageW
  const top0 = origin.y * stageH
  const w0 = origin.width * stageW
  const h0 = w0 / safeAspect
  const right0 = left0 + w0
  const bottom0 = top0 + h0
  const cx0 = left0 + w0 / 2
  const cy0 = top0 + h0 / 2

  const maxH = Math.min(0.95 * stageH, safe.height)
  const maxWByStage = Math.min(bounds.max * stageW, maxH * safeAspect, safe.width)
  const minW = Math.min(bounds.min * stageW, maxWByStage)

  let left = left0
  let top = top0
  let w = w0

  if (handle === 'e') {
    const maxW = Math.max(minW, Math.min(maxWByStage, Math.max(0, safe.right - left0)))
    w = clampNum(w0 + dxPx, minW, maxW)
    const h = w / safeAspect
    left = left0
    top = clampNum(cy0 - h / 2, safe.top, Math.max(safe.top, safe.bottom - h))
  } else if (handle === 'w') {
    const maxW = Math.max(minW, Math.min(maxWByStage, Math.max(0, right0 - safe.left)))
    w = clampNum(w0 - dxPx, minW, maxW)
    const h = w / safeAspect
    left = right0 - w
    top = clampNum(cy0 - h / 2, safe.top, Math.max(safe.top, safe.bottom - h))
  } else if (handle === 's') {
    const maxW = Math.max(minW, Math.min(maxWByStage, Math.max(0, safe.bottom - top0) * safeAspect))
    w = clampNum((h0 + dyPx) * safeAspect, minW, maxW)
    top = top0
    left = clampNum(cx0 - w / 2, safe.left, Math.max(safe.left, safe.right - w))
  } else if (handle === 'n') {
    const maxW = Math.max(minW, Math.min(maxWByStage, Math.max(0, bottom0 - safe.top) * safeAspect))
    w = clampNum((h0 - dyPx) * safeAspect, minW, maxW)
    const h = w / safeAspect
    top = bottom0 - h
    left = clampNum(cx0 - w / 2, safe.left, Math.max(safe.left, safe.right - w))
  } else {
    const signX = handle.includes('e') ? 1 : -1
    const signY = handle.includes('s') ? 1 : -1
    const outX = signX * dxPx
    const outY = signY * dyPx * safeAspect
    const deltaW = Math.abs(outX) >= Math.abs(outY) ? outX : outY
    const roomX = handle.includes('e') ? Math.max(0, safe.right - left0) : Math.max(0, right0 - safe.left)
    const roomY = (handle.includes('s') ? Math.max(0, safe.bottom - top0) : Math.max(0, bottom0 - safe.top)) * safeAspect
    const maxW = Math.max(minW, Math.min(maxWByStage, roomX, roomY))
    w = clampNum(w0 + deltaW, minW, maxW)
    const h = w / safeAspect
    left = handle.includes('e') ? left0 : right0 - w
    top = handle.includes('s') ? top0 : bottom0 - h
  }

  return clampAspectWindow(
    { ...origin, x: left / stageW, y: top / stageH, width: w / stageW },
    stage,
    safeAspect,
    bounds,
    insets,
  )
}
