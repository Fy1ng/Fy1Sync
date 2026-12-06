/**
 * Stage-relative positioning, right-edge magnetic snapping, and width/proportional-scale
 * resizing math for the floating quick-danmaku bar.
 *
 * Positions are persisted as normalized travel fractions `[0, 1]` over the stage's usable
 * slack so toggling between collapsed tab and expanded panel, displaying transient reply/error
 * banners, entering fullscreen, or resizing the window never clips the bar out of view.
 */

import type { ResizeHandle, StageSize } from '../ui/floatingWindow'

export type QuickDanmakuAnchor = 'left' | 'right' | 'free'

export interface QuickDanmakuLayout {
  /** `'left'` / `'right'` dock flush to that stage edge; `'free'` floats with rounded corners anywhere inside the stage. */
  anchor: QuickDanmakuAnchor
  /** Normalized horizontal travel fraction `[0, 1]` used when `anchor === 'free'`. */
  x: number
  /** Normalized vertical travel fraction `[0, 1]` inside the stage. */
  y: number
  /** Expanded panel outer width in CSS pixels. */
  width: number
  /** Proportional UI scale factor for typography, padding, input height and controls. */
  scale: number
}

export interface StageRect {
  left: number
  top: number
  width: number
  height: number
}

export interface QuickDanmakuResizePreview {
  anchor: QuickDanmakuAnchor
  width: number
  scale: number
  left?: number
  right?: number
  top?: number
  bottom?: number
}

export type QuickDanmakuLayoutStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>

export const QUICK_DANMAKU_LAYOUT_STORAGE_KEY = 'studio.quickDanmakuLayout.v1'
export const QUICK_DANMAKU_DEFAULT_WIDTH = 418
export const QUICK_DANMAKU_BASE_MIN_WIDTH = 296
export const QUICK_DANMAKU_BASE_MAX_WIDTH = 760
export const QUICK_DANMAKU_MIN_SCALE = 0.8
export const QUICK_DANMAKU_MAX_SCALE = 1.45
export const QUICK_DANMAKU_STAGE_MARGIN = 8
/** Distance from the stage's left or right edge within which a free-floating bar snaps flush to that edge. */
export const QUICK_DANMAKU_SNAP_ENTER_PX = 16
/** Pull away from a docked edge needed to detach into free-floating mode. */
export const QUICK_DANMAKU_SNAP_EXIT_PX = 24

export const LEFT_DOCKED_RESIZE_HANDLES: readonly ResizeHandle[] = ['n', 'ne', 'e', 'se', 's']
export const RIGHT_DOCKED_RESIZE_HANDLES: readonly ResizeHandle[] = ['nw', 'n', 'w', 'sw', 's']

const clampNum = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

const clamp01 = (value: number): number => clampNum(value, 0, 1)

function defaultStorage(): QuickDanmakuLayoutStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function minWidthForScale(scale: number): number {
  return Math.round(QUICK_DANMAKU_BASE_MIN_WIDTH * clampNum(scale, QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE))
}

export function maxWidthForScale(scale: number): number {
  return Math.round(QUICK_DANMAKU_BASE_MAX_WIDTH * Math.max(1, clampNum(scale, QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE)))
}

export function normalizeQuickDanmakuLayout(raw: unknown): QuickDanmakuLayout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Partial<QuickDanmakuLayout>
  if (candidate.anchor !== 'left' && candidate.anchor !== 'right' && candidate.anchor !== 'free') return null
  if (
    typeof candidate.x !== 'number' || !Number.isFinite(candidate.x)
    || typeof candidate.y !== 'number' || !Number.isFinite(candidate.y)
    || typeof candidate.width !== 'number' || !Number.isFinite(candidate.width)
    || typeof candidate.scale !== 'number' || !Number.isFinite(candidate.scale)
  ) {
    return null
  }
  const scale = Math.round(clampNum(candidate.scale, QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE) * 1000) / 1000
  const width = Math.round(clampNum(candidate.width, minWidthForScale(scale), maxWidthForScale(scale)))
  const x = candidate.anchor === 'right'
    ? 1
    : candidate.anchor === 'left'
      ? 0
      : Math.round(clamp01(candidate.x) * 10000) / 10000
  return {
    anchor: candidate.anchor,
    x,
    y: Math.round(clamp01(candidate.y) * 10000) / 10000,
    width,
    scale,
  }
}

export function loadQuickDanmakuLayout(storage: QuickDanmakuLayoutStorage | null = defaultStorage()): QuickDanmakuLayout | null {
  try {
    const raw = storage?.getItem(QUICK_DANMAKU_LAYOUT_STORAGE_KEY)
    return raw ? normalizeQuickDanmakuLayout(JSON.parse(raw) as unknown) : null
  } catch {
    return null
  }
}

export function saveQuickDanmakuLayout(
  layout: QuickDanmakuLayout,
  storage: QuickDanmakuLayoutStorage | null = defaultStorage(),
): void {
  const normalized = normalizeQuickDanmakuLayout(layout)
  if (!normalized) return
  try {
    storage?.setItem(QUICK_DANMAKU_LAYOUT_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // Full or blocked storage must not interrupt playback.
  }
}

export function clearQuickDanmakuLayout(storage: QuickDanmakuLayoutStorage | null = defaultStorage()): void {
  try {
    storage?.removeItem?.(QUICK_DANMAKU_LAYOUT_STORAGE_KEY)
  } catch {
    // Blocked storage must not interrupt playback.
  }
}

/**
 * Clamp persisted width and scale to fit the live stage width without overwriting the user's
 * stored preferences when the window is temporarily narrowed.
 */
export function resolveQuickDanmakuRenderMetrics(
  layout: Pick<QuickDanmakuLayout, 'anchor' | 'width' | 'scale'>,
  stage: StageSize,
): { width: number; scale: number } {
  const baseScale = clampNum(layout.scale, QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE)
  if (stage.width <= 0) {
    return {
      width: clampNum(Math.round(layout.width), minWidthForScale(baseScale), maxWidthForScale(baseScale)),
      scale: baseScale,
    }
  }
  const marginX = layout.anchor === 'free' ? QUICK_DANMAKU_STAGE_MARGIN * 2 : QUICK_DANMAKU_STAGE_MARGIN
  const maxOuterW = Math.max(180, stage.width - marginX)
  const scale = clampNum(Math.min(baseScale, maxOuterW / QUICK_DANMAKU_BASE_MIN_WIDTH), QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE)
  const minW = Math.min(maxOuterW, minWidthForScale(scale))
  const maxW = Math.min(maxOuterW, maxWidthForScale(scale))
  const width = Math.round(clampNum(layout.width, minW, Math.max(minW, maxW)))
  return { width, scale }
}

/** Compute clamped stage-local pixel coordinates for a placed bar or collapsed tab. */
export function computeQuickDanmakuPlacedPosition(
  layout: Pick<QuickDanmakuLayout, 'anchor' | 'x' | 'y'>,
  stage: StageSize,
  elementSize: { width: number; height: number },
): { left?: number; right?: number; top: number } {
  const availY = Math.max(0, stage.height - QUICK_DANMAKU_STAGE_MARGIN * 2 - elementSize.height)
  const top = Math.round(QUICK_DANMAKU_STAGE_MARGIN + clamp01(layout.y) * availY)
  if (layout.anchor === 'right') {
    return { right: 0, top }
  }
  if (layout.anchor === 'left') {
    return { left: 0, top }
  }
  const availX = Math.max(0, stage.width - QUICK_DANMAKU_STAGE_MARGIN * 2 - elementSize.width)
  const left = Math.round(QUICK_DANMAKU_STAGE_MARGIN + clamp01(layout.x) * availX)
  return { left, top }
}

/** Convert a concrete stage-local box back into normalized persisted layout coordinates. */
export function layoutFromStageRect(
  rect: StageRect,
  stage: StageSize,
  anchor: QuickDanmakuAnchor,
  width: number,
  scale: number,
): QuickDanmakuLayout {
  const availX = Math.max(0, stage.width - QUICK_DANMAKU_STAGE_MARGIN * 2 - rect.width)
  const availY = Math.max(0, stage.height - QUICK_DANMAKU_STAGE_MARGIN * 2 - rect.height)
  const x = anchor === 'right'
    ? 1
    : anchor === 'left'
      ? 0
      : (availX > 0 ? clamp01((rect.left - QUICK_DANMAKU_STAGE_MARGIN) / availX) : 0.5)
  const y = availY > 0 ? clamp01((rect.top - QUICK_DANMAKU_STAGE_MARGIN) / availY) : 1
  return normalizeQuickDanmakuLayout({ anchor, x, y, width, scale }) ?? {
    anchor,
    x: anchor === 'right' ? 1 : anchor === 'left' ? 0 : 0.5,
    y: 1,
    width: QUICK_DANMAKU_DEFAULT_WIDTH,
    scale: 1,
  }
}

/**
 * Step a free-drag movement gesture with magnetic left/right edge docking hysteresis so vertical
 * sliding along either edge stays flush while pulling inward detaches cleanly.
 */
export function stepQuickDanmakuMove(
  originRect: StageRect,
  currentAnchor: QuickDanmakuAnchor,
  dxPx: number,
  dyPx: number,
  stage: StageSize,
): { anchor: QuickDanmakuAnchor; left: number; top: number } {
  const rawLeft = originRect.left + dxPx
  const rawTop = originRect.top + dyPx
  const distFromLeft = rawLeft
  const distFromRight = stage.width - (rawLeft + originRect.width)

  let anchor: QuickDanmakuAnchor
  if (currentAnchor === 'right') {
    if (distFromRight <= QUICK_DANMAKU_SNAP_EXIT_PX) anchor = 'right'
    else if (distFromLeft <= QUICK_DANMAKU_SNAP_ENTER_PX) anchor = 'left'
    else anchor = 'free'
  } else if (currentAnchor === 'left') {
    if (distFromLeft <= QUICK_DANMAKU_SNAP_EXIT_PX) anchor = 'left'
    else if (distFromRight <= QUICK_DANMAKU_SNAP_ENTER_PX) anchor = 'right'
    else anchor = 'free'
  } else if (distFromLeft <= QUICK_DANMAKU_SNAP_ENTER_PX && distFromRight <= QUICK_DANMAKU_SNAP_ENTER_PX) {
    anchor = distFromLeft <= distFromRight ? 'left' : 'right'
  } else if (distFromRight <= QUICK_DANMAKU_SNAP_ENTER_PX) {
    anchor = 'right'
  } else if (distFromLeft <= QUICK_DANMAKU_SNAP_ENTER_PX) {
    anchor = 'left'
  } else {
    anchor = 'free'
  }

  const maxTop = Math.max(QUICK_DANMAKU_STAGE_MARGIN, stage.height - QUICK_DANMAKU_STAGE_MARGIN - originRect.height)
  const top = Math.round(clampNum(rawTop, QUICK_DANMAKU_STAGE_MARGIN, maxTop))

  if (anchor === 'right') {
    const left = Math.round(Math.max(0, stage.width - originRect.width))
    return { anchor, left, top }
  }
  if (anchor === 'left') {
    return { anchor, left: 0, top }
  }
  const maxLeft = Math.max(QUICK_DANMAKU_STAGE_MARGIN, stage.width - QUICK_DANMAKU_STAGE_MARGIN - originRect.width)
  const left = Math.round(clampNum(rawLeft, QUICK_DANMAKU_STAGE_MARGIN, maxLeft))
  return { anchor, left, top }
}

/**
 * Step a resize gesture on the expanded quick-danmaku bar:
 * - Left/right edges (`w`, `e`) adjust width only while keeping the opposite edge anchored.
 * - Top/bottom edges (`n`, `s`) and corners (`nw`, `ne`, `sw`, `se`) proportionally scale the
 *   whole bar (width, typography, input height, controls) while keeping the opposite edge/corner fixed.
 */
export function stepQuickDanmakuResize(
  originRect: StageRect,
  originMeta: Pick<QuickDanmakuLayout, 'anchor' | 'width' | 'scale'>,
  handle: ResizeHandle,
  dxPx: number,
  dyPx: number,
  stage: StageSize,
): QuickDanmakuResizePreview {
  const anchor = originMeta.anchor
  const originScale = clampNum(originMeta.scale, QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE)
  const originWidth = Math.max(1, originRect.width)
  const originHeight = Math.max(1, originRect.height)
  const originRight = originRect.left + originWidth
  const originBottom = originRect.top + originHeight
  const unitHeight = originHeight / originScale

  if (handle === 'w' || handle === 'e') {
    const roomW = handle === 'w'
      ? Math.max(1, originRight - QUICK_DANMAKU_STAGE_MARGIN)
      : Math.max(1, stage.width - QUICK_DANMAKU_STAGE_MARGIN - (anchor === 'left' ? 0 : originRect.left))
    const stageCapW = Math.max(1, stage.width - (anchor === 'free' ? QUICK_DANMAKU_STAGE_MARGIN * 2 : QUICK_DANMAKU_STAGE_MARGIN))
    const maxW = Math.min(roomW, stageCapW, maxWidthForScale(originScale))
    const minW = Math.min(maxW, minWidthForScale(originScale))
    const nextWidth = Math.round(clampNum(originWidth + (handle === 'e' ? dxPx : -dxPx), minW, maxW))

    if (handle === 'w') {
      return {
        anchor,
        width: nextWidth,
        scale: originScale,
        right: anchor === 'right' ? 0 : Math.round(Math.max(0, stage.width - originRight)),
        top: Math.round(originRect.top),
      }
    }
    return {
      anchor,
      width: nextWidth,
      scale: originScale,
      left: anchor === 'left' ? 0 : Math.round(originRect.left),
      top: Math.round(originRect.top),
    }
  }

  if (handle === 'n' || handle === 's') {
    const outY = handle === 's' ? dyPx : -dyPx
    const roomH = handle === 's'
      ? Math.max(1, stage.height - QUICK_DANMAKU_STAGE_MARGIN - originRect.top)
      : Math.max(1, originBottom - QUICK_DANMAKU_STAGE_MARGIN)
    const roomW = anchor === 'right'
      ? Math.max(1, originRight - QUICK_DANMAKU_STAGE_MARGIN)
      : anchor === 'left'
        ? Math.max(1, stage.width - QUICK_DANMAKU_STAGE_MARGIN)
        : Math.max(1, stage.width - QUICK_DANMAKU_STAGE_MARGIN * 2)

    const maxScaleByH = roomH / unitHeight
    const maxScaleByW = (Math.min(roomW, maxWidthForScale(QUICK_DANMAKU_MAX_SCALE)) / originWidth) * originScale
    const maxScale = clampNum(Math.min(QUICK_DANMAKU_MAX_SCALE, maxScaleByH, maxScaleByW), QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE)
    const nextScale = Math.round(clampNum((originHeight + outY) / unitHeight, QUICK_DANMAKU_MIN_SCALE, maxScale) * 1000) / 1000

    const maxW = Math.min(roomW, maxWidthForScale(nextScale))
    const minW = Math.min(maxW, minWidthForScale(nextScale))
    const nextWidth = Math.round(clampNum(originWidth * (nextScale / originScale), minW, maxW))

    const vertical = handle === 'n'
      ? { bottom: Math.round(Math.max(0, stage.height - originBottom)) }
      : { top: Math.round(originRect.top) }
    const horizontal = anchor === 'right'
      ? { right: 0 }
      : anchor === 'left'
        ? { left: 0 }
        : {
            left: Math.round(clampNum(
              originRect.left + originWidth / 2 - nextWidth / 2,
              QUICK_DANMAKU_STAGE_MARGIN,
              Math.max(QUICK_DANMAKU_STAGE_MARGIN, stage.width - QUICK_DANMAKU_STAGE_MARGIN - nextWidth),
            )),
          }

    return { anchor, width: nextWidth, scale: nextScale, ...horizontal, ...vertical }
  }

  // Corner handles (`nw`, `ne`, `sw`, `se`): proportional scale keeping opposite corner anchored.
  const isEast = handle.includes('e')
  const isSouth = handle.includes('s')
  const outX = (isEast ? 1 : -1) * dxPx
  const outY = (isSouth ? 1 : -1) * dyPx
  const scaleDeltaX = (outX / originWidth) * originScale
  const scaleDeltaY = (outY / originHeight) * originScale
  const scaleDelta = Math.abs(scaleDeltaX) >= Math.abs(scaleDeltaY) ? scaleDeltaX : scaleDeltaY

  const roomW = isEast
    ? Math.max(1, stage.width - QUICK_DANMAKU_STAGE_MARGIN - (anchor === 'left' ? 0 : originRect.left))
    : Math.max(1, originRight - QUICK_DANMAKU_STAGE_MARGIN)
  const roomH = isSouth
    ? Math.max(1, stage.height - QUICK_DANMAKU_STAGE_MARGIN - originRect.top)
    : Math.max(1, originBottom - QUICK_DANMAKU_STAGE_MARGIN)

  const maxScaleByW = (Math.min(roomW, maxWidthForScale(QUICK_DANMAKU_MAX_SCALE)) / originWidth) * originScale
  const maxScaleByH = roomH / unitHeight
  const maxScale = clampNum(Math.min(QUICK_DANMAKU_MAX_SCALE, maxScaleByW, maxScaleByH), QUICK_DANMAKU_MIN_SCALE, QUICK_DANMAKU_MAX_SCALE)
  const nextScale = Math.round(clampNum(originScale + scaleDelta, QUICK_DANMAKU_MIN_SCALE, maxScale) * 1000) / 1000

  const maxW = Math.min(roomW, maxWidthForScale(nextScale))
  const minW = Math.min(maxW, minWidthForScale(nextScale))
  const nextWidth = Math.round(clampNum(originWidth * (nextScale / originScale), minW, maxW))

  const horizontal = isEast
    ? { left: anchor === 'left' ? 0 : Math.round(originRect.left) }
    : { right: anchor === 'right' ? 0 : Math.round(Math.max(0, stage.width - originRight)) }
  const vertical = isSouth
    ? { top: Math.round(originRect.top) }
    : { bottom: Math.round(Math.max(0, stage.height - originBottom)) }

  return { anchor, width: nextWidth, scale: nextScale, ...horizontal, ...vertical }
}
