import { describe, expect, it } from 'vitest'
import { applyDrag, resizeRoi, resolveHandle, type Handle } from './RoiWindow'
import type { RoiRect } from '../../core/profileSchema'

const MINIMUM = { w: 1 / 1920, h: 1 / 1080 }
const START: RoiRect = { x: 0.3, y: 0.4, w: 0.2, h: 0.2 }
const edges = (roi: RoiRect): number[] => [roi.x, roi.y, roi.x + roi.w, roi.y + roi.h].map(value => +value.toFixed(6))

describe('applyDrag', () => {
  it('moves only the dragged edge', () => {
    expect(edges(applyDrag(START, 'e', 0.1, 0.3, MINIMUM))).toEqual([0.3, 0.4, 0.6, 0.6])
    expect(edges(applyDrag(START, 'w', -0.1, 0.3, MINIMUM))).toEqual([0.2, 0.4, 0.5, 0.6])
    expect(edges(applyDrag(START, 'n', 0.3, -0.1, MINIMUM))).toEqual([0.3, 0.3, 0.5, 0.6])
    expect(edges(applyDrag(START, 's', 0.3, 0.1, MINIMUM))).toEqual([0.3, 0.4, 0.5, 0.7])
    expect(edges(applyDrag(START, 'se', 0.1, 0.1, MINIMUM))).toEqual([0.3, 0.4, 0.6, 0.7])
    expect(edges(applyDrag(START, 'nw', -0.1, -0.1, MINIMUM))).toEqual([0.2, 0.3, 0.5, 0.6])
  })

  // Dragging on past the picture's edge used to push the opposite edge the other way.
  it.each<[Handle, number, number, number[]]>([
    ['e', 0.5, 0, [0.3, 0.4, 1, 0.6]],
    ['e', 5, 0, [0.3, 0.4, 1, 0.6]],
    ['w', -0.3, 0, [0, 0.4, 0.5, 0.6]],
    ['w', -5, 0, [0, 0.4, 0.5, 0.6]],
    ['n', 0, -0.4, [0.3, 0, 0.5, 0.6]],
    ['n', 0, -5, [0.3, 0, 0.5, 0.6]],
    ['s', 0, 0.4, [0.3, 0.4, 0.5, 1]],
    ['s', 0, 5, [0.3, 0.4, 0.5, 1]],
    ['se', 5, 5, [0.3, 0.4, 1, 1]],
    ['nw', -5, -5, [0, 0, 0.5, 0.6]],
    ['ne', 5, -5, [0.3, 0, 1, 0.6]],
    ['sw', -5, 5, [0, 0.4, 0.5, 1]],
  ])('stops the %s handle at the edge of the picture and leaves the other sides alone (%d, %d)', (handle, dx, dy, expected) => {
    expect(edges(applyDrag(START, handle, dx, dy, MINIMUM))).toEqual(expected)
  })

  it('keeps one picture pixel when an edge is dragged across the opposite one', () => {
    const east = applyDrag(START, 'e', -0.9, 0, MINIMUM)
    expect(east.x).toBeCloseTo(0.3, 6)
    expect(east.w).toBeCloseTo(MINIMUM.w, 9)
    const west = applyDrag(START, 'w', 0.9, 0, MINIMUM)
    expect(west.x + west.w).toBeCloseTo(0.5, 6)
    expect(west.w).toBeCloseTo(MINIMUM.w, 9)
    const south = applyDrag(START, 's', 0, -0.9, MINIMUM)
    expect(south.y).toBeCloseTo(0.4, 6)
    expect(south.h).toBeCloseTo(MINIMUM.h, 9)
  })

  it('slides a moved box along the edge without changing its size', () => {
    expect(edges(applyDrag(START, 'move', 5, 0, MINIMUM))).toEqual([0.8, 0.4, 1, 0.6])
    expect(edges(applyDrag(START, 'move', -5, -5, MINIMUM))).toEqual([0, 0, 0.2, 0.2])
  })
})

describe('resizeRoi', () => {
  it('grows from the right and bottom until the picture ends, never to the left or up', () => {
    const near: RoiRect = { x: 0.7, y: 0.75, w: 0.2, h: 0.2 }
    expect(edges(resizeRoi(near, 0.05, 0, MINIMUM))).toEqual([0.7, 0.75, 0.95, 0.95])
    expect(edges(resizeRoi(near, 0.5, 0, MINIMUM))).toEqual([0.7, 0.75, 1, 0.95])
    expect(edges(resizeRoi(near, 0, 0.5, MINIMUM))).toEqual([0.7, 0.75, 0.9, 1])
    expect(resizeRoi(near, -5, 0, MINIMUM).w).toBeCloseTo(MINIMUM.w, 9)
  })
})

describe('resolveHandle on collapsed boxes', () => {
  const content = { width: 960, height: 540 }

  it('redirects a west handle drag to the east handle when a tiny box is pulled right', () => {
    const collapsed: RoiRect = { x: 0.3, y: 0.4, w: MINIMUM.w, h: 0.2 }
    expect(resolveHandle('w', collapsed, content, 0.15, 0)).toBe('e')
    expect(edges(applyDrag(collapsed, resolveHandle('w', collapsed, content, 0.15, 0), 0.15, 0, MINIMUM)))
      .toEqual([0.3, 0.4, +(0.3 + MINIMUM.w + 0.15).toFixed(6), 0.6])
    expect(resolveHandle('w', collapsed, content, -0.1, 0)).toBe('w')
  })

  it('resolves all directions from a 1x1 pixel collapsed box and leaves normal boxes untouched', () => {
    const dot: RoiRect = { x: 0.5, y: 0.5, w: MINIMUM.w, h: MINIMUM.h }
    expect(resolveHandle('nw', dot, content, 0.2, 0.2)).toBe('se')
    expect(resolveHandle('se', dot, content, -0.2, -0.2)).toBe('nw')
    expect(resolveHandle('sw', dot, content, 0.2, -0.2)).toBe('ne')
    expect(resolveHandle('w', START, content, 0.1, 0)).toBe('w')
  })
})
