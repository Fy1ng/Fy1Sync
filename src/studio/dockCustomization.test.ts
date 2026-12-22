import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DOCK_LAYOUT,
  isDockLayoutCustomized,
  moveVisibleDockItem,
  normalizeDockLayout,
  pluginDockItemId,
  reorderDockItem,
  resolveDockItems,
  restoreDockItemAt,
  setDockItemVisible,
  type PluginDockItemDescriptor,
} from './dockCustomization'

const PLUGIN_ITEMS: PluginDockItemDescriptor[] = [
  {
    dockId: pluginDockItemId('fy1.douyu-ex-pilot', 'douyu-ex'),
    key: 'fy1.douyu-ex-pilot:douyu-ex',
    pluginId: 'fy1.douyu-ex-pilot',
    pluginName: 'DouyuEx',
    label: 'DouyuEx',
    defaultOrder: 10,
  },
  {
    dockId: pluginDockItemId('fy1.demo', 'quick-tool'),
    key: 'fy1.demo:quick-tool',
    pluginId: 'fy1.demo',
    pluginName: 'Demo',
    label: '快捷工具',
    defaultOrder: 20,
  },
]

describe('dockCustomization', () => {
  it('places plugin buttons right before builtin:gift and builtin:danmaku by default', () => {
    const resolved = resolveDockItems(DEFAULT_DOCK_LAYOUT, PLUGIN_ITEMS)
    expect(resolved.map(i => i.id)).toEqual([
      'builtin:quality',
      'builtin:camera',
      'builtin:capture',
      'builtin:pip',
      'builtin:cast',
      'plugin:fy1.douyu-ex-pilot:douyu-ex',
      'plugin:fy1.demo:quick-tool',
      'builtin:gift',
      'builtin:danmaku',
      'builtin:fullscreen',
    ])
    expect(resolved.every(i => !i.hidden)).toBe(true)
    expect(isDockLayoutCustomized(DEFAULT_DOCK_LAYOUT)).toBe(false)
  })

  it('excludes conditional builtins like builtin:gift cleanly when no gift provider is installed', () => {
    const clean = resolveDockItems(DEFAULT_DOCK_LAYOUT, [], {
      excludeBuiltins: new Set(['builtin:gift']),
    })
    expect(clean.map(i => i.id)).toEqual([
      'builtin:quality',
      'builtin:camera',
      'builtin:capture',
      'builtin:pip',
      'builtin:cast',
      'builtin:danmaku',
      'builtin:fullscreen',
    ])
  })

  it('migrates legacy plugin:fy1.douyu-ex-pilot:douyu-gift layout entries to builtin:gift with canonical precedence', () => {
    expect(normalizeDockLayout({
      order: ['builtin:quality', 'plugin:fy1.douyu-ex-pilot:douyu-gift', 'builtin:danmaku'],
      hidden: ['plugin:fy1.douyu-ex-pilot:douyu-gift'],
    })).toEqual({
      order: ['builtin:quality', 'builtin:gift', 'builtin:danmaku'],
      hidden: ['builtin:gift'],
    })

    // Canonical builtin:gift wins position if both legacy alias and canonical ID are stored.
    expect(normalizeDockLayout({
      order: ['plugin:fy1.douyu-ex-pilot:douyu-gift', 'builtin:quality', 'builtin:gift'],
      hidden: [],
    })).toEqual({
      order: ['builtin:quality', 'builtin:gift'],
      hidden: [],
    })
  })

  it('reorders items, hides items, and preserves custom positions across temporary plugin disable', () => {
    const initial = resolveDockItems(DEFAULT_DOCK_LAYOUT, PLUGIN_ITEMS).map(i => i.id)
    const reordered = reorderDockItem(DEFAULT_DOCK_LAYOUT, initial, 'plugin:fy1.douyu-ex-pilot:douyu-ex', 0)
    const hiddenLayout = setDockItemVisible(reordered, 'plugin:fy1.demo:quick-tool', false)
    expect(isDockLayoutCustomized(hiddenLayout)).toBe(true)

    const withPlugins = resolveDockItems(hiddenLayout, PLUGIN_ITEMS)
    expect(withPlugins[0]?.id).toBe('plugin:fy1.douyu-ex-pilot:douyu-ex')
    expect(withPlugins.find(i => i.id === 'plugin:fy1.demo:quick-tool')?.hidden).toBe(true)

    // Temporarily disable plugin -> only built-ins render, but moving a built-in keeps saved plugin slot in order.
    const withoutPlugins = resolveDockItems(hiddenLayout, [])
    expect(withoutPlugins.some(i => i.kind === 'plugin')).toBe(false)
    const afterBuiltinMove = reorderDockItem(hiddenLayout, withoutPlugins.map(i => i.id), 'builtin:pip', 0)

    // Re-enable plugin -> hidden flag and saved order entry still apply!
    const restored = resolveDockItems(afterBuiltinMove, PLUGIN_ITEMS)
    expect(restored[0]?.id).toBe('builtin:pip')
    expect(restored.find(i => i.id === 'plugin:fy1.demo:quick-tool')?.hidden).toBe(true)
  })

  it('inserts newly installed plugin buttons before builtin:gift (or builtin:danmaku when gift is excluded) when a custom order already exists', () => {
    const existing = {
      order: ['builtin:fullscreen', 'builtin:quality', 'builtin:danmaku', 'builtin:cast'],
      hidden: [],
    }
    const withGift = resolveDockItems(existing, [PLUGIN_ITEMS[0]!]).map(i => i.id)
    expect(withGift.indexOf('plugin:fy1.douyu-ex-pilot:douyu-ex')).toBe(withGift.indexOf('builtin:gift') - 1)
    expect(withGift.indexOf('builtin:gift')).toBe(withGift.indexOf('builtin:danmaku') - 1)

    const withoutGift = resolveDockItems(existing, [PLUGIN_ITEMS[0]!], {
      excludeBuiltins: new Set(['builtin:gift']),
    }).map(i => i.id)
    expect(withoutGift.indexOf('plugin:fy1.douyu-ex-pilot:douyu-ex')).toBe(withoutGift.indexOf('builtin:danmaku') - 1)
  })

  it('sanitizes malformed stored dock layout blobs safely', () => {
    const cleaned = normalizeDockLayout({
      order: ['builtin:quality', '../evil', 'builtin:quality', 123, 'plugin:demo:btn-1'],
      hidden: ['plugin:demo:btn-1', '', 'bad id with spaces'],
    })
    expect(cleaned).toEqual({
      order: ['builtin:quality', 'plugin:demo:btn-1'],
      hidden: ['plugin:demo:btn-1'],
    })
    expect(normalizeDockLayout(null)).toEqual({ order: [], hidden: [] })
  })

  it('moves visible buttons past interleaved hidden slots without getting stuck and preserves hidden positions', () => {
    // Hide camera & capture right after quality so hidden items sit between quality and pip.
    let layout = setDockItemVisible(DEFAULT_DOCK_LAYOUT, 'builtin:camera', false)
    layout = setDockItemVisible(layout, 'builtin:capture', false)
    const before = resolveDockItems(layout, PLUGIN_ITEMS)
    expect(before.filter(i => !i.hidden).map(i => i.id).slice(0, 3)).toEqual([
      'builtin:quality',
      'builtin:pip',
      'builtin:cast',
    ])

    // Move quality right by 1 visible slot -> MUST land right after pip, not stuck behind hidden camera!
    const moved = moveVisibleDockItem(layout, before, 'builtin:quality', 1)
    const after = resolveDockItems(moved, PLUGIN_ITEMS)
    expect(after.filter(i => !i.hidden).map(i => i.id).slice(0, 3)).toEqual([
      'builtin:pip',
      'builtin:quality',
      'builtin:cast',
    ])
    expect(after.find(i => i.id === 'builtin:camera')?.hidden).toBe(true)
    expect(after.find(i => i.id === 'builtin:capture')?.hidden).toBe(true)
  })

  it('restores a hidden item directly into a chosen horizontal visible slot', () => {
    const layout = setDockItemVisible(DEFAULT_DOCK_LAYOUT, 'plugin:fy1.douyu-ex-pilot:douyu-ex', false)
    const before = resolveDockItems(layout, PLUGIN_ITEMS)
    expect(before.find(i => i.id === 'plugin:fy1.douyu-ex-pilot:douyu-ex')?.hidden).toBe(true)

    // Drop hidden DouyuEx at visible index 1 (right between quality and camera).
    const restored = restoreDockItemAt(layout, before, 'plugin:fy1.douyu-ex-pilot:douyu-ex', 1)
    const after = resolveDockItems(restored, PLUGIN_ITEMS)
    expect(after.find(i => i.id === 'plugin:fy1.douyu-ex-pilot:douyu-ex')?.hidden).toBe(false)
    expect(after.filter(i => !i.hidden).map(i => i.id).slice(0, 3)).toEqual([
      'builtin:quality',
      'plugin:fy1.douyu-ex-pilot:douyu-ex',
      'builtin:camera',
    ])

    // Restoring at the very end when all items are hidden works cleanly.
    const allHidden = { order: [], hidden: before.map(i => i.id) }
    const emptyResolved = resolveDockItems(allHidden, PLUGIN_ITEMS)
    const singleRestored = restoreDockItemAt(allHidden, emptyResolved, 'builtin:fullscreen', 0)
    expect(resolveDockItems(singleRestored, PLUGIN_ITEMS).filter(i => !i.hidden).map(i => i.id)).toEqual([
      'builtin:fullscreen',
    ])
  })
})
