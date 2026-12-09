/**
 * Pure recursive rectangular partition tree (BSP split tree) for the multi-stream video wall.
 *
 * A single immutable tree structure drives:
 * - actual pixel placement of every pane on the stage,
 * - internal single-axis divider drag & 2-axis intersection corner drag,
 * - dynamic per-slot split (right/down) and close-with-merge space reclamation,
 * - SVG/HTML layout thumbnails (so thumbnails and real geometry never diverge).
 */

import type { Bounds, Rect } from './layout'

export type SplitAxis = 'horizontal' | 'vertical'
export type SplitDirectionAction = 'right' | 'down'

export interface SplitLeaf {
  readonly kind: 'leaf'
  readonly id: string
}

export interface SplitBranch {
  readonly kind: 'branch'
  readonly id: string
  readonly axis: SplitAxis
  readonly weights: readonly number[]
  readonly children: readonly SplitNode[]
}

export type SplitNode = SplitLeaf | SplitBranch

export type SplitPresetId =
  | '1x1'
  | '1x2'
  | '2x1'
  | '1x3'
  | 'main2'
  | 'top1_2'
  | '2x2'
  | 'main3'
  | '3x2'
  | 'corner'
  | '3x3'

export interface SplitPreset {
  readonly id: SplitPresetId
  readonly label: string
  readonly group: 'even' | 'featured'
  readonly capacity: number
  readonly create: () => SplitNode
}

export interface SplitDivider {
  readonly key: string
  readonly branchId: string
  readonly index: number
  readonly axis: SplitAxis
  readonly rect: Rect
  readonly branchRect: Rect
  readonly childSizes: readonly number[]
}

export interface SplitIntersection {
  readonly key: string
  readonly x: number
  readonly y: number
  readonly verticalDividers: readonly SplitDivider[]
  readonly horizontalDividers: readonly SplitDivider[]
}

export interface SplitGeometry {
  readonly rects: Readonly<Record<string, Rect>>
  readonly dividers: readonly SplitDivider[]
  readonly intersections: readonly SplitIntersection[]
}

export const MAX_SPLIT_SLOTS = 18
export const MAX_SPLIT_DEPTH = 12
export const DEFAULT_SPLIT_GAP = 6
export const MIN_SLOT_SIZE: Bounds = { w: 180, h: 120 }

const VALID_ID = /^[a-zA-Z0-9_-]{1,48}$/
const EPS = 1e-6

function leaf(id: string): SplitLeaf {
  return { kind: 'leaf', id }
}

function branch(id: string, axis: SplitAxis, weights: readonly number[], children: readonly SplitNode[]): SplitBranch {
  const sum = weights.reduce((acc, value) => acc + value, 0)
  return {
    kind: 'branch',
    id,
    axis,
    weights: weights.map((value) => value / sum),
    children,
  }
}

export const SPLIT_PRESETS: readonly SplitPreset[] = [
  {
    id: '1x1',
    label: '单画面',
    group: 'even',
    capacity: 1,
    create: () => leaf('slot-0'),
  },
  {
    id: '1x2',
    label: '左右两分',
    group: 'even',
    capacity: 2,
    create: () => branch('b-root', 'horizontal', [1, 1], [leaf('slot-0'), leaf('slot-1')]),
  },
  {
    id: '2x1',
    label: '上下两分',
    group: 'even',
    capacity: 2,
    create: () => branch('b-root', 'vertical', [1, 1], [leaf('slot-0'), leaf('slot-1')]),
  },
  {
    id: '1x3',
    label: '三列平分',
    group: 'even',
    capacity: 3,
    create: () => branch('b-root', 'horizontal', [1, 1, 1], [leaf('slot-0'), leaf('slot-1'), leaf('slot-2')]),
  },
  {
    id: 'main2',
    label: '主画面 + 2 小',
    group: 'featured',
    capacity: 3,
    create: () => branch('b-root', 'horizontal', [2, 1], [
      leaf('slot-0'),
      branch('b-right', 'vertical', [1, 1], [leaf('slot-1'), leaf('slot-2')]),
    ]),
  },
  {
    id: 'top1_2',
    label: '上主 + 下 2 小',
    group: 'featured',
    capacity: 3,
    create: () => branch('b-root', 'vertical', [2, 1], [
      leaf('slot-0'),
      branch('b-bottom', 'horizontal', [1, 1], [leaf('slot-1'), leaf('slot-2')]),
    ]),
  },
  {
    id: '2x2',
    label: '四分',
    group: 'even',
    capacity: 4,
    create: () => branch('b-root', 'vertical', [1, 1], [
      branch('b-row-0', 'horizontal', [1, 1], [leaf('slot-0'), leaf('slot-1')]),
      branch('b-row-1', 'horizontal', [1, 1], [leaf('slot-2'), leaf('slot-3')]),
    ]),
  },
  {
    id: 'main3',
    label: '主画面 + 3 小',
    group: 'featured',
    capacity: 4,
    create: () => branch('b-root', 'horizontal', [2, 1], [
      leaf('slot-0'),
      branch('b-right', 'vertical', [1, 1, 1], [leaf('slot-1'), leaf('slot-2'), leaf('slot-3')]),
    ]),
  },
  {
    id: '3x2',
    label: '六分',
    group: 'even',
    capacity: 6,
    create: () => branch('b-root', 'vertical', [1, 1], [
      branch('b-row-0', 'horizontal', [1, 1, 1], [leaf('slot-0'), leaf('slot-1'), leaf('slot-2')]),
      branch('b-row-1', 'horizontal', [1, 1, 1], [leaf('slot-3'), leaf('slot-4'), leaf('slot-5')]),
    ]),
  },
  {
    id: 'corner',
    label: '主画面 + 5 小环绕',
    group: 'featured',
    capacity: 6,
    create: () => branch('b-root', 'vertical', [2, 1], [
      branch('b-top', 'horizontal', [2, 1], [
        leaf('slot-0'),
        branch('b-top-right', 'vertical', [1, 1], [leaf('slot-1'), leaf('slot-2')]),
      ]),
      branch('b-bottom', 'horizontal', [1, 1, 1], [leaf('slot-3'), leaf('slot-4'), leaf('slot-5')]),
    ]),
  },
  {
    id: '3x3',
    label: '九分',
    group: 'even',
    capacity: 9,
    create: () => branch('b-root', 'vertical', [1, 1, 1], [
      branch('b-row-0', 'horizontal', [1, 1, 1], [leaf('slot-0'), leaf('slot-1'), leaf('slot-2')]),
      branch('b-row-1', 'horizontal', [1, 1, 1], [leaf('slot-3'), leaf('slot-4'), leaf('slot-5')]),
      branch('b-row-2', 'horizontal', [1, 1, 1], [leaf('slot-6'), leaf('slot-7'), leaf('slot-8')]),
    ]),
  },
]

const PRESET_MAP: ReadonlyMap<SplitPresetId, SplitPreset> = new Map(
  SPLIT_PRESETS.map((preset) => [preset.id, preset]),
)

export function isSplitPresetId(value: unknown): value is SplitPresetId {
  return typeof value === 'string' && PRESET_MAP.has(value as SplitPresetId)
}

export function getSplitPreset(id: SplitPresetId): SplitPreset {
  return PRESET_MAP.get(id)!
}

export function createPresetTree(id: SplitPresetId): SplitNode {
  return getSplitPreset(id).create()
}

export function listLeaves(node: SplitNode): SplitLeaf[] {
  if (node.kind === 'leaf') return [node]
  const out: SplitLeaf[] = []
  for (const child of node.children) out.push(...listLeaves(child))
  return out
}

export function findBranch(node: SplitNode, branchId: string): SplitBranch | null {
  if (node.kind === 'leaf') return null
  if (node.id === branchId) return node
  for (const child of node.children) {
    const hit = findBranch(child, branchId)
    if (hit) return hit
  }
  return null
}

function collectIds(node: SplitNode, out: Set<string>): void {
  out.add(node.id)
  if (node.kind === 'branch') {
    for (const child of node.children) collectIds(child, out)
  }
}

export function nextUniqueId(tree: SplitNode, prefix: 'slot' | 'b'): string {
  const used = new Set<string>()
  collectIds(tree, used)
  let index = 0
  while (used.has(`${prefix}-${index}`)) index += 1
  return `${prefix}-${index}`
}

/**
 * Validate and normalize an untrusted tree (e.g. from localStorage).
 * Returns null if the tree is malformed, exceeds bounds, or has duplicate ids.
 */
export function normalizeTree(raw: unknown): SplitNode | null {
  const seenLeafIds = new Set<string>()
  const seenBranchIds = new Set<string>()

  const visit = (value: unknown, depth: number): SplitNode | null => {
    if (depth > MAX_SPLIT_DEPTH || !value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (record.kind === 'leaf') {
      if (typeof record.id !== 'string' || !VALID_ID.test(record.id) || seenLeafIds.has(record.id)) return null
      seenLeafIds.add(record.id)
      if (seenLeafIds.size > MAX_SPLIT_SLOTS) return null
      return { kind: 'leaf', id: record.id }
    }
    if (record.kind === 'branch') {
      if (typeof record.id !== 'string' || !VALID_ID.test(record.id) || seenBranchIds.has(record.id)) return null
      if (record.axis !== 'horizontal' && record.axis !== 'vertical') return null
      if (!Array.isArray(record.children) || !Array.isArray(record.weights)) return null
      if (record.children.length === 0 || record.children.length !== record.weights.length) return null
      seenBranchIds.add(record.id)
      const children: SplitNode[] = []
      const weights: number[] = []
      for (let i = 0; i < record.children.length; i += 1) {
        const w = record.weights[i]
        if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) return null
        const child = visit(record.children[i], depth + 1)
        if (!child) return null
        children.push(child)
        weights.push(w)
      }
      if (children.length === 1) return children[0]!
      const total = weights.reduce((acc, w) => acc + w, 0)
      if (!Number.isFinite(total) || total <= 0) return null
      const normalizedWeights = weights.map((w) => w / total)
      if (normalizedWeights.some((w) => !Number.isFinite(w) || w <= 0)) return null
      return {
        kind: 'branch',
        id: record.id,
        axis: record.axis,
        weights: normalizedWeights,
        children,
      }
    }
    return null
  }

  return visit(raw, 0)
}

/** Recursive minimum width/height needed by a subtree at the given gap. */
export function subtreeMinimum(node: SplitNode, gap: number, leafMin: Bounds = MIN_SLOT_SIZE): Bounds {
  if (node.kind === 'leaf') return { w: Math.max(0, leafMin.w), h: Math.max(0, leafMin.h) }
  const childMins = node.children.map((child) => subtreeMinimum(child, gap, leafMin))
  const totalGap = gap * Math.max(0, childMins.length - 1)
  if (node.axis === 'horizontal') {
    return {
      w: childMins.reduce((sum, item) => sum + item.w, 0) + totalGap,
      h: childMins.reduce((max, item) => Math.max(max, item.h), 0),
    }
  }
  return {
    w: childMins.reduce((max, item) => Math.max(max, item.w), 0),
    h: childMins.reduce((sum, item) => sum + item.h, 0) + totalGap,
  }
}

/**
 * Distribute `length` integer pixels across segments according to `weights` and `minimums`.
 * If `sum(minimums) > length`, minimums are scaled down proportionally so every segment stays
 * strictly positive and the total equals `length` (never overflowing a narrow stage).
 */
export function allocateSpan(length: number, weights: readonly number[], minimums: readonly number[]): number[] {
  const count = weights.length
  if (count === 0) return []
  const target = Math.max(count, Math.round(length))
  const rawMinSum = minimums.reduce((sum, v) => sum + Math.max(0, v), 0)
  const effectiveMins = rawMinSum > target && rawMinSum > 0
    ? minimums.map((v) => Math.max(1, Math.floor((Math.max(0, v) / rawMinSum) * target)))
    : minimums.map((v) => Math.max(1, Math.round(v)))
  // Guard rounding overshoot after floor/round.
  let minTotal = effectiveMins.reduce((sum, v) => sum + v, 0)
  for (let i = count - 1; minTotal > target && i >= 0; i -= 1) {
    const trim = Math.min(effectiveMins[i]! - 1, minTotal - target)
    if (trim > 0) {
      effectiveMins[i] = effectiveMins[i]! - trim
      minTotal -= trim
    }
  }

  const sizes = new Array<number>(count).fill(0)
  const active = new Set<number>(weights.map((_, i) => i))
  let remaining = target

  while (active.size > 0) {
    let activeWeightSum = 0
    for (const i of active) activeWeightSum += weights[i]!
    const locked: number[] = []
    for (const i of active) {
      const share = activeWeightSum > 0 ? (remaining * weights[i]!) / activeWeightSum : remaining / active.size
      if (share < effectiveMins[i]!) locked.push(i)
    }
    if (locked.length === 0) {
      const exact = new Map<number, number>()
      let assigned = 0
      for (const i of active) {
        const value = activeWeightSum > 0 ? (remaining * weights[i]!) / activeWeightSum : remaining / active.size
        exact.set(i, value)
        const floored = Math.max(1, Math.floor(value))
        sizes[i] = floored
        assigned += floored
      }
      let leftover = remaining - assigned
      if (leftover > 0) {
        const order = [...active].sort((a, b) => {
          const diff = (exact.get(b)! - sizes[b]!) - (exact.get(a)! - sizes[a]!)
          return Math.abs(diff) > EPS ? diff : a - b
        })
        for (let k = 0; k < leftover && k < order.length; k += 1) {
          sizes[order[k]!] = sizes[order[k]!]! + 1
        }
      } else if (leftover < 0) {
        const order = [...active].sort((a, b) => sizes[b]! - sizes[a]!)
        for (const idx of order) {
          if (leftover >= 0) break
          const reduce = Math.min(sizes[idx]! - 1, -leftover)
          sizes[idx] = sizes[idx]! - reduce
          leftover += reduce
        }
      }
      break
    }
    for (const i of locked) {
      sizes[i] = effectiveMins[i]!
      remaining -= sizes[i]!
      active.delete(i)
    }
  }
  return sizes
}

/**
 * Compute leaf rects, internal single-axis dividers, and 2-axis corner intersections
 * for a stage of `bounds` dimensions.
 */
export function computeSplitGeometry(
  tree: SplitNode,
  bounds: Bounds,
  gap: number = DEFAULT_SPLIT_GAP,
  leafMin: Bounds = MIN_SLOT_SIZE,
): SplitGeometry {
  const width = Math.max(0, Math.round(bounds.w))
  const height = Math.max(0, Math.round(bounds.h))
  const rects: Record<string, Rect> = {}
  const dividers: SplitDivider[] = []
  if (width <= 0 || height <= 0) {
    for (const item of listLeaves(tree)) rects[item.id] = { x: 0, y: 0, w: 0, h: 0 }
    return { rects, dividers, intersections: [] }
  }

  const effectiveGap = Math.max(0, Math.round(gap))

  const place = (node: SplitNode, area: Rect): void => {
    if (node.kind === 'leaf') {
      rects[node.id] = area
      return
    }
    const isHorizontal = node.axis === 'horizontal'
    const span = isHorizontal ? area.w : area.h
    const totalGap = effectiveGap * (node.children.length - 1)
    const usable = Math.max(node.children.length, span - totalGap)
    const mins = node.children.map((child) => {
      const m = subtreeMinimum(child, effectiveGap, leafMin)
      return isHorizontal ? m.w : m.h
    })
    const sizes = allocateSpan(usable, node.weights, mins)
    let cursor = isHorizontal ? area.x : area.y
    for (let i = 0; i < node.children.length; i += 1) {
      const size = sizes[i]!
      const childRect: Rect = isHorizontal
        ? { x: cursor, y: area.y, w: size, h: area.h }
        : { x: area.x, y: cursor, w: area.w, h: size }
      place(node.children[i]!, childRect)
      cursor += size
      if (i < node.children.length - 1) {
        const dividerRect: Rect = isHorizontal
          ? { x: cursor, y: area.y, w: effectiveGap, h: area.h }
          : { x: area.x, y: cursor, w: area.w, h: effectiveGap }
        dividers.push({
          key: `${node.id}:${i}`,
          branchId: node.id,
          index: i,
          axis: node.axis,
          rect: dividerRect,
          branchRect: area,
          childSizes: sizes,
        })
        cursor += effectiveGap
      }
    }
  }

  place(tree, { x: 0, y: 0, w: width, h: height })

  // Detect 4-way crosses and T-junctions where vertical lines (horizontal splits)
  // touch or cross horizontal lines (vertical splits), merging co-located grid crosses
  // so 2x2 has 1 cross and 3x3 has 4 crosses that resize aligned dividers in lockstep.
  const verticalLines = dividers.filter((d) => d.axis === 'horizontal')
  const horizontalLines = dividers.filter((d) => d.axis === 'vertical')
  const groups: Array<{
    xSum: number
    ySum: number
    count: number
    verticalDividers: SplitDivider[]
    horizontalDividers: SplitDivider[]
    vKeys: Set<string>
    hKeys: Set<string>
  }> = []
  const touchSlack = Math.max(2, effectiveGap + 1)

  for (const v of verticalLines) {
    const vx = v.rect.x + v.rect.w / 2
    const vTop = v.rect.y
    const vBottom = v.rect.y + v.rect.h
    for (const h of horizontalLines) {
      const hy = h.rect.y + h.rect.h / 2
      const hLeft = h.rect.x
      const hRight = h.rect.x + h.rect.w
      const touchesX = vx >= hLeft - touchSlack && vx <= hRight + touchSlack
      const touchesY = hy >= vTop - touchSlack && hy <= vBottom + touchSlack
      if (!touchesX || !touchesY) continue

      let group = groups.find((g) => (
        Math.abs(g.xSum / g.count - vx) <= touchSlack
        && Math.abs(g.ySum / g.count - hy) <= touchSlack
      ))
      if (!group) {
        group = {
          xSum: 0,
          ySum: 0,
          count: 0,
          verticalDividers: [],
          horizontalDividers: [],
          vKeys: new Set(),
          hKeys: new Set(),
        }
        groups.push(group)
      }
      group.xSum += vx
      group.ySum += hy
      group.count += 1
      if (!group.vKeys.has(v.key)) {
        group.vKeys.add(v.key)
        group.verticalDividers.push(v)
      }
      if (!group.hKeys.has(h.key)) {
        group.hKeys.add(h.key)
        group.horizontalDividers.push(h)
      }
    }
  }

  const intersections: SplitIntersection[] = groups.map((group) => {
    const vKeys = group.verticalDividers.map((d) => d.key).join('|')
    const hKeys = group.horizontalDividers.map((d) => d.key).join('|')
    return {
      key: `${vKeys}+${hKeys}`,
      x: Math.round(group.xSum / group.count),
      y: Math.round(group.ySum / group.count),
      verticalDividers: group.verticalDividers,
      horizontalDividers: group.horizontalDividers,
    }
  })

  return { rects, dividers, intersections }
}

/**
 * Resize the boundary between `branch.children[index]` and `branch.children[index + 1]`
 * by `deltaPx` relative to a press-time snapshot `baseTree` and `baseSizes`.
 */
export function resizeDivider(
  baseTree: SplitNode,
  branchId: string,
  index: number,
  deltaPx: number,
  bounds: Bounds,
  gap: number = DEFAULT_SPLIT_GAP,
  leafMin: Bounds = MIN_SLOT_SIZE,
): SplitNode {
  if (!Number.isFinite(deltaPx) || deltaPx === 0) return baseTree
  const geom = computeSplitGeometry(baseTree, bounds, gap, leafMin)
  const divider = geom.dividers.find((d) => d.branchId === branchId && d.index === index)
  if (!divider) return baseTree
  const targetBranch = findBranch(baseTree, branchId)
  if (!targetBranch || index < 0 || index >= targetBranch.children.length - 1) return baseTree

  const effectiveGap = Math.max(0, Math.round(gap))
  const isHorizontal = targetBranch.axis === 'horizontal'
  const pairStart = divider.childSizes[index]!
  const pairNext = divider.childSizes[index + 1]!
  const pairTotal = pairStart + pairNext
  if (pairTotal <= 2) return baseTree

  const childMinA = subtreeMinimum(targetBranch.children[index]!, effectiveGap, leafMin)
  const childMinB = subtreeMinimum(targetBranch.children[index + 1]!, effectiveGap, leafMin)
  let minA = Math.max(1, isHorizontal ? childMinA.w : childMinA.h)
  let minB = Math.max(1, isHorizontal ? childMinB.w : childMinB.h)
  if (minA + minB > pairTotal) {
    const scale = pairTotal / (minA + minB)
    minA = Math.max(1, Math.floor(minA * scale))
    minB = Math.max(1, pairTotal - minA)
  }

  const nextA = Math.min(pairTotal - minB, Math.max(minA, Math.round(pairStart + deltaPx)))
  const nextB = pairTotal - nextA
  const nextSizes = [...divider.childSizes]
  nextSizes[index] = nextA
  nextSizes[index + 1] = nextB
  const totalSize = nextSizes.reduce((sum, v) => sum + v, 0)
  if (totalSize <= 0) return baseTree
  const nextWeights = nextSizes.map((v) => v / totalSize)

  const replaceWeights = (node: SplitNode): SplitNode => {
    if (node.kind === 'leaf') return node
    if (node.id === branchId) {
      return { ...node, weights: nextWeights }
    }
    let changed = false
    const nextChildren = node.children.map((child) => {
      const updated = replaceWeights(child)
      if (updated !== child) changed = true
      return updated
    })
    return changed ? { ...node, children: nextChildren } : node
  }

  return replaceWeights(baseTree)
}

/**
 * Compute the allowed `[minDelta, maxDelta]` pixel displacement range for a single divider
 * against `baseTree`, respecting recursive subtree minimums.
 */
function dividerDeltaRange(
  baseTree: SplitNode,
  geom: SplitGeometry,
  branchId: string,
  index: number,
  effectiveGap: number,
  leafMin: Bounds,
): { minDelta: number; maxDelta: number } | null {
  const divider = geom.dividers.find((d) => d.branchId === branchId && d.index === index)
  if (!divider) return null
  const targetBranch = findBranch(baseTree, branchId)
  if (!targetBranch || index < 0 || index >= targetBranch.children.length - 1) return null
  const isHorizontal = targetBranch.axis === 'horizontal'
  const pairStart = divider.childSizes[index]!
  const pairNext = divider.childSizes[index + 1]!
  const pairTotal = pairStart + pairNext
  if (pairTotal <= 2) return null

  const childMinA = subtreeMinimum(targetBranch.children[index]!, effectiveGap, leafMin)
  const childMinB = subtreeMinimum(targetBranch.children[index + 1]!, effectiveGap, leafMin)
  let minA = Math.max(1, isHorizontal ? childMinA.w : childMinA.h)
  let minB = Math.max(1, isHorizontal ? childMinB.w : childMinB.h)
  if (minA + minB > pairTotal) {
    const scale = pairTotal / (minA + minB)
    minA = Math.max(1, Math.floor(minA * scale))
    minB = Math.max(1, pairTotal - minA)
  }
  return {
    minDelta: minA - pairStart,
    maxDelta: (pairTotal - minB) - pairStart,
  }
}

/**
 * Apply a 2-axis drag at an intersection (moves shallower ancestor dividers before descendants,
 * and clamps aligned co-located dividers to the intersection of their valid delta ranges so
 * grid cross lines stay locked together even under asymmetric subtree min-size constraints).
 */
export function resizeIntersection(
  baseTree: SplitNode,
  intersection: Pick<SplitIntersection, 'verticalDividers' | 'horizontalDividers'>,
  dx: number,
  dy: number,
  bounds: Bounds,
  gap: number = DEFAULT_SPLIT_GAP,
  leafMin: Bounds = MIN_SLOT_SIZE,
): SplitNode {
  const depthOf = (node: SplitNode, id: string, depth = 0): number => {
    if (node.kind === 'leaf') return -1
    if (node.id === id) return depth
    for (const child of node.children) {
      const found = depthOf(child, id, depth + 1)
      if (found >= 0) return found
    }
    return -1
  }

  const effectiveGap = Math.max(0, Math.round(gap))
  const clampGroupDelta = (
    tree: SplitNode,
    group: readonly SplitDivider[],
    requested: number,
  ): number => {
    if (!Number.isFinite(requested) || requested === 0 || group.length === 0) return 0
    const geom = computeSplitGeometry(tree, bounds, effectiveGap, leafMin)
    let low = -Infinity
    let high = Infinity
    for (const div of group) {
      const range = dividerDeltaRange(tree, geom, div.branchId, div.index, effectiveGap, leafMin)
      if (!range) continue
      low = Math.max(low, range.minDelta)
      high = Math.min(high, range.maxDelta)
    }
    if (!Number.isFinite(low) || !Number.isFinite(high)) return requested
    if (low > high) return 0
    return Math.min(high, Math.max(low, requested))
  }

  const vMinDepth = intersection.verticalDividers.reduce((m, d) => {
    const dep = depthOf(baseTree, d.branchId)
    return dep >= 0 ? Math.min(m, dep) : m
  }, Infinity)
  const hMinDepth = intersection.horizontalDividers.reduce((m, d) => {
    const dep = depthOf(baseTree, d.branchId)
    return dep >= 0 ? Math.min(m, dep) : m
  }, Infinity)

  const applyAxis = (tree: SplitNode, group: readonly SplitDivider[], requested: number): SplitNode => {
    const delta = clampGroupDelta(tree, group, requested)
    if (delta === 0) return tree
    let current = tree
    for (const div of group) {
      current = resizeDivider(current, div.branchId, div.index, delta, bounds, effectiveGap, leafMin)
    }
    return current
  }

  if (vMinDepth <= hMinDepth) {
    const afterX = applyAxis(baseTree, intersection.verticalDividers, dx)
    return applyAxis(afterX, intersection.horizontalDividers, dy)
  }
  const afterY = applyAxis(baseTree, intersection.horizontalDividers, dy)
  return applyAxis(afterY, intersection.verticalDividers, dx)
}

/**
 * Reset a single divider boundary back to its preset default weight (or equal split if custom).
 * Other sibling boundaries in the same branch keep their positions unless clamped by minimums.
 */
export function resetDivider(
  tree: SplitNode,
  branchId: string,
  index: number,
  presetId: SplitPresetId | null,
): SplitNode {
  const currentBranch = findBranch(tree, branchId)
  if (!currentBranch || index < 0 || index >= currentBranch.children.length - 1) return tree

  const defaultBranch = presetId ? findBranch(createPresetTree(presetId), branchId) : null
  const defaultWeights = defaultBranch && defaultBranch.children.length === currentBranch.children.length
    ? defaultBranch.weights
    : currentBranch.children.map(() => 1 / currentBranch.children.length)

  const pairWeight = currentBranch.weights[index]! + currentBranch.weights[index + 1]!
  const defaultPairSum = defaultWeights[index]! + defaultWeights[index + 1]!
  const nextWeights = [...currentBranch.weights]
  nextWeights[index] = pairWeight * (defaultWeights[index]! / defaultPairSum)
  nextWeights[index + 1] = pairWeight * (defaultWeights[index + 1]! / defaultPairSum)

  const apply = (node: SplitNode): SplitNode => {
    if (node.kind === 'leaf') return node
    if (node.id === branchId) return { ...node, weights: nextWeights }
    let changed = false
    const nextChildren = node.children.map((child) => {
      const updated = apply(child)
      if (updated !== child) changed = true
      return updated
    })
    return changed ? { ...node, children: nextChildren } : node
  }
  return apply(tree)
}

/** Split `leafId` into a 2-child branch `[originalLeaf, newLeaf]` along `right` or `down`. */
export function splitLeaf(
  tree: SplitNode,
  leafId: string,
  direction: SplitDirectionAction,
  explicitNewLeafId?: string,
): { tree: SplitNode; newLeafId: string } | null {
  const leaves = listLeaves(tree)
  if (leaves.length >= MAX_SPLIT_SLOTS) return null
  if (!leaves.some((item) => item.id === leafId)) return null

  const newLeafId = explicitNewLeafId ?? nextUniqueId(tree, 'slot')
  const newBranchId = nextUniqueId(tree, 'b')
  const axis: SplitAxis = direction === 'right' ? 'horizontal' : 'vertical'

  const visit = (node: SplitNode, depth: number): SplitNode | null => {
    if (node.kind === 'leaf') {
      if (node.id !== leafId) return node
      if (depth >= MAX_SPLIT_DEPTH) return null
      return branch(newBranchId, axis, [0.5, 0.5], [node, leaf(newLeafId)])
    }
    let changed = false
    const nextChildren: SplitNode[] = []
    for (const child of node.children) {
      const updated = visit(child, depth + 1)
      if (!updated) return null
      if (updated !== child) changed = true
      nextChildren.push(updated)
    }
    return changed ? { ...node, children: nextChildren } : node
  }

  const next = visit(tree, 0)
  return next ? { tree: next, newLeafId } : null
}

/**
 * Remove `leafId` from `tree`, collapsing single-child branches upward so siblings
 * cleanly reclaim the vacated space. Returns `null` if `leafId` is missing or is the sole leaf.
 */
export function removeLeaf(tree: SplitNode, leafId: string): SplitNode | null {
  if (tree.kind === 'leaf') return null

  let removed = false
  const visit = (node: SplitNode): SplitNode | null => {
    if (node.kind === 'leaf') {
      if (node.id === leafId) {
        removed = true
        return null
      }
      return node
    }
    const keptChildren: SplitNode[] = []
    const keptWeights: number[] = []
    for (let i = 0; i < node.children.length; i += 1) {
      const nextChild = visit(node.children[i]!)
      if (nextChild) {
        keptChildren.push(nextChild)
        keptWeights.push(node.weights[i]!)
      }
    }
    if (keptChildren.length === 0) return null
    if (keptChildren.length === 1) return keptChildren[0]!
    if (keptChildren.length === node.children.length && keptChildren.every((c, i) => c === node.children[i])) {
      return node
    }
    const sum = keptWeights.reduce((acc, v) => acc + v, 0)
    return {
      ...node,
      weights: keptWeights.map((v) => v / sum),
      children: keptChildren,
    }
  }

  const next = visit(tree)
  return removed && next ? next : null
}

/** Compute normalized preview rectangles for a preset or custom tree thumbnail. */
export function thumbnailRects(
  source: SplitPresetId | SplitNode,
  width = 56,
  height = 34,
  gap = 2,
): Array<{ id: string; rect: Rect }> {
  const tree = typeof source === 'string' ? createPresetTree(source) : source
  const geom = computeSplitGeometry(tree, { w: width, h: height }, gap, { w: 1, h: 1 })
  return listLeaves(tree).map((item) => ({ id: item.id, rect: geom.rects[item.id]! }))
}
