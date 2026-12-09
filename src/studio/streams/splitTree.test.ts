import { describe, expect, it } from 'vitest'
import {
  SPLIT_PRESETS,
  MAX_SPLIT_SLOTS,
  computeSplitGeometry,
  createPresetTree,
  findBranch,
  getSplitPreset,
  listLeaves,
  normalizeTree,
  removeLeaf,
  resetDivider,
  resizeDivider,
  resizeIntersection,
  splitLeaf,
  thumbnailRects,
  type SplitBranch,
  type SplitNode,
} from './splitTree'

describe('splitTree BSP engine', () => {
  it('defines 11 presets with unique leaf ids and full non-overlapping thumbnail coverage', () => {
    expect(SPLIT_PRESETS).toHaveLength(11)
    for (const preset of SPLIT_PRESETS) {
      const tree = createPresetTree(preset.id)
      const leaves = listLeaves(tree)
      expect(leaves).toHaveLength(preset.capacity)
      expect(new Set(leaves.map((l) => l.id)).size).toBe(preset.capacity)
      expect(getSplitPreset(preset.id).id).toBe(preset.id)

      const thumbs = thumbnailRects(preset.id, 100, 60, 0)
      expect(thumbs).toHaveLength(preset.capacity)
      const totalArea = thumbs.reduce((acc, item) => acc + item.rect.w * item.rect.h, 0)
      expect(totalArea).toBeCloseTo(100 * 60, 1)
    }
  })

  it('allocates exact integer pixel rectangles without cracks in both spaced and borderless modes', () => {
    for (const gap of [6, 0]) {
      const tree = createPresetTree('2x2')
      const geom = computeSplitGeometry(tree, { w: 1201, h: 703 }, gap)
      const leaves = listLeaves(tree)
      expect(Object.keys(geom.rects)).toHaveLength(4)

      for (const leaf of leaves) {
        const rect = geom.rects[leaf.id]!
        expect(Number.isInteger(rect.x)).toBe(true)
        expect(Number.isInteger(rect.y)).toBe(true)
        expect(Number.isInteger(rect.w)).toBe(true)
        expect(Number.isInteger(rect.h)).toBe(true)
        expect(rect.w).toBeGreaterThan(0)
        expect(rect.h).toBeGreaterThan(0)
        expect(rect.x + rect.w).toBeLessThanOrEqual(1201)
        expect(rect.y + rect.h).toBeLessThanOrEqual(703)
      }

      // Left column + gap + right column equals exact stage width.
      const r0 = geom.rects['slot-0']!
      const r1 = geom.rects['slot-1']!
      const r2 = geom.rects['slot-2']!
      const r3 = geom.rects['slot-3']!
      expect(r0.w + gap + r1.w).toBe(1201)
      expect(r0.h + gap + r2.h).toBe(703)
      expect(r1.x).toBe(r0.x + r0.w + gap)
      expect(r2.y).toBe(r0.y + r0.h + gap)
      expect(r3.x + r3.w).toBe(1201)
      expect(r3.y + r3.h).toBe(703)
      expect(geom.intersections).toHaveLength(1)
    }
  })

  it('proportionally clamps min sizes on tiny stages so 3x3 never overflows bounds', () => {
    const tree = createPresetTree('3x3')
    const geom = computeSplitGeometry(tree, { w: 240, h: 150 }, 6)
    for (const rect of Object.values(geom.rects)) {
      expect(rect.x).toBeGreaterThanOrEqual(0)
      expect(rect.y).toBeGreaterThanOrEqual(0)
      expect(rect.x + rect.w).toBeLessThanOrEqual(240)
      expect(rect.y + rect.h).toBeLessThanOrEqual(150)
      expect(rect.w).toBeGreaterThan(0)
      expect(rect.h).toBeGreaterThan(0)
    }
    expect(geom.intersections).toHaveLength(4)
  })

  it('resizes a single-axis divider with min-size clamping and resets evenly on resetDivider', () => {
    const tree = createPresetTree('1x2')
    const geom = computeSplitGeometry(tree, { w: 1000, h: 600 }, 6)
    const divider = geom.dividers[0]!
    expect(divider.axis).toBe('horizontal')

    const widened = resizeDivider(tree, divider.branchId, divider.index, 200, { w: 1000, h: 600 }, 6)
    const widenedBranch = findBranch(widened, divider.branchId)!
    expect(widenedBranch.weights[0]!).toBeGreaterThan(0.65)
    expect(widenedBranch.weights[0]! + widenedBranch.weights[1]!).toBeCloseTo(1, 5)

    // Extreme delta must still leave the right slot at least min size.
    const clamped = resizeDivider(tree, divider.branchId, divider.index, 9_999, { w: 1000, h: 600 }, 6)
    const clampedGeom = computeSplitGeometry(clamped, { w: 1000, h: 600 }, 6)
    expect(clampedGeom.rects['slot-1']!.w).toBeGreaterThanOrEqual(150)

    const reset = resetDivider(clamped, divider.branchId, divider.index, '1x2')
    const resetBranch = findBranch(reset, divider.branchId)!
    expect(resetBranch.weights[0]!).toBeCloseTo(0.5, 4)
    expect(resetBranch.weights[1]!).toBeCloseTo(0.5, 4)
  })

  it('resizes both horizontal and vertical axes in lockstep at a 2x2 intersection', () => {
    const tree = createPresetTree('2x2')
    const geom = computeSplitGeometry(tree, { w: 1000, h: 600 }, 6)
    expect(geom.intersections).toHaveLength(1)
    const hit = geom.intersections[0]!
    expect(hit.verticalDividers).toHaveLength(2)
    expect(hit.horizontalDividers).toHaveLength(1)
    const next = resizeIntersection(
      tree,
      hit,
      120,
      -80,
      { w: 1000, h: 600 },
      6,
    )
    const nextGeom = computeSplitGeometry(next, { w: 1000, h: 600 }, 6)
    expect(nextGeom.rects['slot-0']!.w).toBeGreaterThan(geom.rects['slot-0']!.w + 80)
    expect(nextGeom.rects['slot-0']!.h).toBeLessThan(geom.rects['slot-0']!.h - 50)
    // Both top-row and bottom-row column splitters move together so the 4-way cross stays aligned!
    expect(nextGeom.rects['slot-0']!.w).toBe(nextGeom.rects['slot-2']!.w)

    // Even when top-left is split further (stricter min-width than bottom-left), dragging the shared
    // cross far left clamps BOTH rows to the intersection of their valid delta ranges so they stay locked.
    const splitTopLeft = splitLeaf(tree, 'slot-0', 'right')!
    const asymGeom = computeSplitGeometry(splitTopLeft.tree, { w: 1000, h: 600 }, 6)
    const sharedCross = asymGeom.intersections.find((i) => i.verticalDividers.length === 2)!
    expect(sharedCross).toBeDefined()
    const draggedAsym = resizeIntersection(splitTopLeft.tree, sharedCross, -450, 0, { w: 1000, h: 600 }, 6)
    const draggedGeom = computeSplitGeometry(draggedAsym, { w: 1000, h: 600 }, 6)
    expect(draggedGeom.rects['slot-1']!.x).toBe(draggedGeom.rects['slot-3']!.x)
  })

  it('dynamically splits leaves up to MAX_SPLIT_SLOTS and collapses branches on removeLeaf', () => {
    let tree: SplitNode = createPresetTree('1x1')
    const split1 = splitLeaf(tree, 'slot-0', 'right')
    expect(split1).not.toBeNull()
    tree = split1!.tree
    expect(listLeaves(tree)).toHaveLength(2)

    const split2 = splitLeaf(tree, split1!.newLeafId, 'down')
    expect(split2).not.toBeNull()
    tree = split2!.tree
    expect(listLeaves(tree)).toHaveLength(3)

    // Remove the newly split leaf -> sibling collapses back up cleanly.
    const afterRemove = removeLeaf(tree, split2!.newLeafId)
    expect(afterRemove).not.toBeNull()
    expect(listLeaves(afterRemove!)).toHaveLength(2)

    // Cannot remove the sole leaf in a 1x1 tree.
    expect(removeLeaf(createPresetTree('1x1'), 'slot-0')).toBeNull()

    // Enforce MAX_SPLIT_SLOTS cap using balanced splits within MAX_SPLIT_DEPTH.
    let growing: SplitNode = createPresetTree('3x3')
    while (listLeaves(growing).length < MAX_SPLIT_SLOTS) {
      const leaves = listLeaves(growing)
      const target = leaves[leaves.length - 1]!.id
      const res = splitLeaf(growing, target, leaves.length % 2 === 0 ? 'right' : 'down')
      expect(res).not.toBeNull()
      growing = res!.tree
    }
    expect(listLeaves(growing)).toHaveLength(MAX_SPLIT_SLOTS)
    expect(splitLeaf(growing, listLeaves(growing)[0]!.id, 'right')).toBeNull()
  })

  it('rejects malformed, duplicate-leaf, NaN-weight, or over-capacity trees in normalizeTree', () => {
    expect(normalizeTree(null)).toBeNull()
    expect(normalizeTree({ kind: 'leaf', id: '' })).toBeNull()

    const duplicateLeafTree: SplitBranch = {
      kind: 'branch',
      id: 'b-0',
      axis: 'horizontal',
      weights: [0.5, 0.5],
      children: [
        { kind: 'leaf', id: 'slot-0' },
        { kind: 'leaf', id: 'slot-0' },
      ],
    }
    expect(normalizeTree(duplicateLeafTree)).toBeNull()

    const badWeights: SplitBranch = {
      kind: 'branch',
      id: 'b-0',
      axis: 'horizontal',
      weights: [Number.NaN, -1],
      children: [
        { kind: 'leaf', id: 'slot-0' },
        { kind: 'leaf', id: 'slot-1' },
      ],
    }
    expect(normalizeTree(badWeights)).toBeNull()

    const overCap: SplitBranch = {
      kind: 'branch',
      id: 'b-0',
      axis: 'horizontal',
      weights: Array.from({ length: MAX_SPLIT_SLOTS + 1 }, () => 1),
      children: Array.from({ length: MAX_SPLIT_SLOTS + 1 }, (_, i) => ({ kind: 'leaf', id: `slot-${i}` })),
    }
    expect(normalizeTree(overCap)).toBeNull()

    // Single-child branch normalizes cleanly down to its child leaf.
    const collapsed = normalizeTree({
      kind: 'branch',
      id: 'b-0',
      axis: 'horizontal',
      weights: [1],
      children: [{ kind: 'leaf', id: 'slot-0' }],
    })
    expect(collapsed).toEqual({ kind: 'leaf', id: 'slot-0' })
  })
})
