/**
 * Where each extra stream's window sits. Rectangles are in pixels of the theater; a stored
 * rectangle is clamped on the way out rather than rewritten, so a window shrunk by a narrow
 * moment comes back to its size when the theater grows again.
 */

import type { StageInsets } from '../../ui/floatingWindow'

export interface Rect { x: number; y: number; w: number; h: number }
export interface Bounds { w: number; h: number }
export type Layout = Record<string, Rect>

export const MIN_SIZE = { w: 220, h: 160 } as const
export const DEFAULT_SIZE = { w: 352, h: 262 } as const
/** Enough for the backend's default of 16 extra streams with room to spare. */
export const MAX_ENTRIES = 32
const STORAGE_KEY = 'studio.extraStreams.layout.v1'
const CASCADE = 28
const TOP_CLEARANCE = 64
const EDGE = 20

const nonNegative = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

function resolveBounds(bounds: Bounds, insets?: StageInsets): { left: number; top: number; right: number; bottom: number; w: number; h: number } {
  let left = nonNegative(insets?.left)
  let right = nonNegative(insets?.right)
  let top = nonNegative(insets?.top)
  let bottom = nonNegative(insets?.bottom)

  const minW = Math.min(MIN_SIZE.w, bounds.w)
  const maxHorizontal = Math.max(0, bounds.w - minW)
  if (left + right > maxHorizontal && left + right > 0) {
    const scale = maxHorizontal / (left + right)
    left *= scale
    right *= scale
  }

  const minH = Math.min(MIN_SIZE.h, bounds.h)
  const maxVertical = Math.max(0, bounds.h - minH)
  if (top + bottom > maxVertical && top + bottom > 0) {
    const scale = maxVertical / (top + bottom)
    top *= scale
    bottom *= scale
  }

  const safeRight = Math.max(left, bounds.w - right)
  const safeBottom = Math.max(top, bounds.h - bottom)
  return { left, top, right: safeRight, bottom: safeBottom, w: Math.max(0, safeRight - left), h: Math.max(0, safeBottom - top) }
}

export type SplitDirection = 'side-by-side' | 'stacked'
export type StreamLayoutMode = SplitDirection | 'custom' | 'floating'
export interface StreamLayoutPreference { mode: StreamLayoutMode; direction: SplitDirection; ratio: number }

const PREFERENCE_KEY = 'studio.extraStreams.view.v1'
const DEFAULT_PREFERENCE: StreamLayoutPreference = { mode: 'side-by-side', direction: 'side-by-side', ratio: 0.5 }
const DIVIDER_SIZE = 8

type Arrangement = { kind: 'single' } | { kind: 'floating' } | {
  kind: 'split'; direction: SplitDirection; divider: number; ratio: number; min: number; max: number; streamShare: number
}

export function arrangeStreams(preference: StreamLayoutPreference, count: number, bounds: Bounds): Arrangement {
  if (!count) return { kind: 'single' }
  if (preference.mode === 'floating') return { kind: 'floating' }
  const custom = preference.mode === 'custom'
  const direction = preference.mode === 'custom' ? preference.direction : preference.mode
  const axis = direction === 'side-by-side' ? 'w' : 'h'
  const divider = custom ? DIVIDER_SIZE : 0
  const space = bounds[axis] - divider
  const min = space > 0 ? Math.min(0.5, MIN_SIZE[axis] / space) : 0.5
  const max = 1 - min
  const ratio = custom ? Math.min(max, Math.max(min, preference.ratio)) : 0.5
  return { kind: 'split', direction, divider, ratio, min, max, streamShare: 1 / count }
}

export function selectLayoutMode(preference: StreamLayoutPreference, mode: StreamLayoutMode): StreamLayoutPreference {
  return { ...preference, mode, direction: mode === 'side-by-side' || mode === 'stacked' ? mode : preference.direction }
}

/** Keep a rectangle inside the usable theater area. A zero-sized theater (not yet measured) clamps nothing. */
export function clampRect(rect: Rect, bounds: Bounds, insets?: StageInsets): Rect {
  if (bounds.w <= 0 || bounds.h <= 0) return rect
  const safe = resolveBounds(bounds, insets)
  const w = Math.min(Math.max(rect.w, Math.min(MIN_SIZE.w, safe.w)), safe.w)
  const h = Math.min(Math.max(rect.h, Math.min(MIN_SIZE.h, safe.h)), safe.h)
  return {
    x: Math.min(Math.max(rect.x, safe.left), Math.max(safe.left, safe.right - w)),
    y: Math.min(Math.max(rect.y, safe.top), Math.max(safe.top, safe.bottom - h)),
    w,
    h,
  }
}

/** The nth new window steps down and left from the top right, below the top bar. */
export function defaultRect(index: number, bounds: Bounds, insets?: StageInsets): Rect {
  const step = (index % 6) * CASCADE
  const { w, h } = DEFAULT_SIZE
  const x = bounds.w > 0 ? bounds.w - w - EDGE - step : EDGE + step
  const topStart = Math.max(TOP_CLEARANCE, nonNegative(insets?.top))
  return clampRect({ x, y: topStart + step, w, h }, bounds, insets)
}

/** Move by a pointer delta, then keep it inside. */
export function movedRect(start: Rect, dx: number, dy: number, bounds: Bounds, insets?: StageInsets): Rect {
  return clampRect({ ...start, x: start.x + dx, y: start.y + dy }, bounds, insets)
}

/** Grow or shrink from the bottom-right corner; the top-left corner stays put. */
export function resizedRect(start: Rect, dx: number, dy: number, bounds: Bounds, insets?: StageInsets): Rect {
  let w = Math.max(MIN_SIZE.w, start.w + dx)
  let h = Math.max(MIN_SIZE.h, start.h + dy)
  if (bounds.w > 0 && bounds.h > 0) {
    const safe = resolveBounds(bounds, insets)
    w = Math.min(w, Math.max(0, safe.right - Math.max(start.x, safe.left)))
    h = Math.min(h, Math.max(0, safe.bottom - Math.max(start.y, safe.top)))
  }
  return clampRect({ ...start, w, h }, bounds, insets)
}

const isRect = (value: unknown): value is Rect => {
  if (!value || typeof value !== 'object') return false
  const rect = value as Record<string, unknown>
  return ['x', 'y', 'w', 'h'].every((key) => typeof rect[key] === 'number' && Number.isFinite(rect[key]))
}

function storage(): Storage | null {
  try { return window.localStorage } catch { return null }
}

export function readLayoutPreference(store: Storage | null = storage()): StreamLayoutPreference {
  try {
    const saved = JSON.parse(store?.getItem(PREFERENCE_KEY) ?? 'null') as Partial<StreamLayoutPreference> | null
    const { mode, direction, ratio } = saved ?? {}
    return selectLayoutMode({
      ...DEFAULT_PREFERENCE,
      direction: direction === 'stacked' ? direction : 'side-by-side',
      ratio: typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : DEFAULT_PREFERENCE.ratio,
    }, mode === 'stacked' || mode === 'custom' || mode === 'floating' ? mode : DEFAULT_PREFERENCE.mode)
  } catch {
    return { ...DEFAULT_PREFERENCE }
  }
}

export function writeLayoutPreference(preference: StreamLayoutPreference, store: Storage | null = storage()): void {
  try { store?.setItem(PREFERENCE_KEY, JSON.stringify(preference)) } catch { /* Privacy mode or quota. */ }
}

export function readLayout(): Layout {
  try {
    const raw = storage()?.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const layout: Layout = {}
    for (const [id, rect] of Object.entries(parsed).slice(-MAX_ENTRIES)) {
      if (/^stream-[a-f0-9]{32}$/.test(id) && isRect(rect)) layout[id] = { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
    }
    return layout
  } catch {
    return {}
  }
}

export function writeLayout(layout: Layout): void {
  try { storage()?.setItem(STORAGE_KEY, JSON.stringify(boundLayout(layout))) } catch { /* Quota or privacy mode: positions just do not persist. */ }
}

/** Keep the most recently inserted entries when over the cap. */
export function boundLayout(layout: Layout): Layout {
  const entries = Object.entries(layout)
  return entries.length <= MAX_ENTRIES ? layout : Object.fromEntries(entries.slice(-MAX_ENTRIES))
}

/** Drop the windows of streams that are gone. Returns the same object when nothing changed. */
export function pruneLayout(layout: Layout, live: ReadonlySet<string>): Layout {
  const kept = Object.entries(layout).filter(([id]) => live.has(id))
  return kept.length === Object.keys(layout).length ? layout : Object.fromEntries(kept)
}
