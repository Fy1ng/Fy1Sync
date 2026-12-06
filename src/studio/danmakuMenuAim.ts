/**
 * Pure geometry helpers for the scrolling-danmaku hover toolbar ("Safe Triangle" / Menu Aim).
 *
 * Adapted from classic horizontal cascade menu-aim (Windows / Amazon dropdowns) rotated 90° for
 * a horizontal toolbar positioned below or above a held scrolling danmaku line:
 * - While the pointer stays within the toolbar's horizontal span on a long danmaku, the toolbar
 *   stays anchored so both diagonal and L-shaped paths reach the rightmost actions cleanly.
 * - Once the pointer leaves the held danmaku, a virtual triangle from the last held pointer
 *   position to the toolbar's two facing corners protects the diagonal path against crossing
 *   adjacent danmaku lines or premature dismissal.
 */

export interface AimPoint {
  x: number
  y: number
}

export interface AimRect {
  left: number
  right: number
  top: number
  bottom: number
}

export type MenuPlacement = 'below' | 'above'

const TRIANGLE_PAD_X = 16
const MIN_APEX_GAP = 6
const MENU_EDGE_TOLERANCE = 4
const DIRECTION_REVERSAL_TOLERANCE = 4

function cross(o: AimPoint, a: AimPoint, b: AimPoint): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
}

export function isValidRect(rect: AimRect | null | undefined): rect is AimRect {
  return Boolean(rect && rect.right > rect.left && rect.bottom > rect.top)
}

export function isPointInRect(point: AimPoint, rect: AimRect, pad = 0): boolean {
  return (
    point.x >= rect.left - pad
    && point.x <= rect.right + pad
    && point.y >= rect.top - pad
    && point.y <= rect.bottom + pad
  )
}

export function isPointInTriangle(point: AimPoint, a: AimPoint, b: AimPoint, c: AimPoint): boolean {
  if (Math.abs(cross(a, b, c)) < 1e-6) return false
  const d1 = cross(point, a, b)
  const d2 = cross(point, b, c)
  const d3 = cross(point, c, a)
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

/**
 * Scheme A horizontal lock: once the toolbar is open and measured, do not chase horizontal
 * pointer motion along a long danmaku while the pointer is already inside the toolbar's own
 * horizontal bounds; only follow if the user deliberately slides past the left/right edges.
 */
export function shouldMenuFollowPointerX(pointerClientX: number, menuRect: AimRect | null): boolean {
  if (!isValidRect(menuRect)) return true
  return pointerClientX < menuRect.left || pointerClientX > menuRect.right
}

/**
 * Returns true while `point` lies inside the safe aiming corridor from `anchor` toward the
 * facing edge of `menuRect` (or already touches the padded `menuRect` itself).
 */
export function isPointInSafeCorridor(
  anchor: AimPoint,
  point: AimPoint,
  menuRect: AimRect | null,
  placement: MenuPlacement,
): boolean {
  if (!isValidRect(menuRect)) return false
  if (isPointInRect(point, menuRect, MENU_EDGE_TOLERANCE)) return true

  if (placement === 'below') {
    const baseY = menuRect.top
    if (anchor.y > baseY + MENU_EDGE_TOLERANCE || point.y < anchor.y) return false
    const apex: AimPoint = { x: anchor.x, y: Math.min(anchor.y, baseY - MIN_APEX_GAP) }
    const leftCorner: AimPoint = { x: menuRect.left - TRIANGLE_PAD_X, y: baseY }
    const rightCorner: AimPoint = { x: menuRect.right + TRIANGLE_PAD_X, y: baseY }
    return isPointInTriangle(point, apex, leftCorner, rightCorner)
  }

  const baseY = menuRect.bottom
  if (anchor.y < baseY - MENU_EDGE_TOLERANCE || point.y > anchor.y) return false
  const apex: AimPoint = { x: anchor.x, y: Math.max(anchor.y, baseY + MIN_APEX_GAP) }
  const leftCorner: AimPoint = { x: menuRect.left - TRIANGLE_PAD_X, y: baseY }
  const rightCorner: AimPoint = { x: menuRect.right + TRIANGLE_PAD_X, y: baseY }
  return isPointInTriangle(point, apex, leftCorner, rightCorner)
}

/**
 * Returns true if the pointer moved sharply back away from the menu compared to its previous
 * sample, allowing immediate dismissal when the user changes their mind mid-corridor.
 */
export function isMovingAwayFromMenu(
  previous: AimPoint,
  current: AimPoint,
  placement: MenuPlacement,
): boolean {
  if (placement === 'below') return current.y < previous.y - DIRECTION_REVERSAL_TOLERANCE
  return current.y > previous.y + DIRECTION_REVERSAL_TOLERANCE
}
