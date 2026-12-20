import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DOCK_LAYOUT,
  isDockLayoutCustomized,
  normalizeDockLayout,
  pluginDockItemId,
  reorderDockItem,
  resolveDockItems,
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
    dockId: pluginDockItemId('fy1.douyu-ex-pilot', 'douyu-gift'),
    key: 'fy1.douyu-ex-pilot:douyu-gift',
    pluginId: 'fy1.douyu-ex-pilot',
    pluginName: 'DouyuEx',
    label: '斗鱼礼物',
    defaultOrder: 20,
  },
]

describe('dockCustomization', () => {
  it('places plugin buttons right before builtin:danmaku by default', () => {
    const resolved = resolveDockItems(DEFAULT_DOCK_LAYOUT, PLUGIN_ITEMS)
    expect(resolved.map(i => i.id)).toEqual([
      'builtin:quality',
      'builtin:camera',
      'builtin:capture',
      'builtin:pip',
      'builtin:cast',
      'plugin:fy1.douyu-ex-pilot:douyu-ex',
      'plugin:fy1.douyu-ex-pilot:douyu-gift',
      'builtin:danmaku',
      'builtin:fullscreen',
    ])
    expect(resolved.every(i => !i.hidden)).toBe(true)
    expect(isDockLayoutCustomized(DEFAULT_DOCK_LAYOUT)).toBe(false)
  })

  it('reorders items, hides items, and preserves custom positions across temporary plugin disable', () => {
    const initial = resolveDockItems(DEFAULT_DOCK_LAYOUT, PLUGIN_ITEMS).map(i => i.id)
    const reordered = reorderDockItem(DEFAULT_DOCK_LAYOUT, initial, 'plugin:fy1.douyu-ex-pilot:douyu-ex', 0)
    const hiddenLayout = setDockItemVisible(reordered, 'plugin:fy1.douyu-ex-pilot:douyu-gift', false)
    expect(isDockLayoutCustomized(hiddenLayout)).toBe(true)

    const withPlugins = resolveDockItems(hiddenLayout, PLUGIN_ITEMS)
    expect(withPlugins[0]?.id).toBe('plugin:fy1.douyu-ex-pilot:douyu-ex')
    expect(withPlugins.find(i => i.id === 'plugin:fy1.douyu-ex-pilot:douyu-gift')?.hidden).toBe(true)

    // Temporarily disable plugin -> only built-ins render, but moving a built-in keeps saved plugin slot in order.
    const withoutPlugins = resolveDockItems(hiddenLayout, [])
    expect(withoutPlugins.some(i => i.kind === 'plugin')).toBe(false)
    const afterBuiltinMove = reorderDockItem(hiddenLayout, withoutPlugins.map(i => i.id), 'builtin:pip', 0)

    // Re-enable plugin -> hidden flag and saved order entry still apply!
    const restored = resolveDockItems(afterBuiltinMove, PLUGIN_ITEMS)
    expect(restored[0]?.id).toBe('builtin:pip')
    expect(restored.find(i => i.id === 'plugin:fy1.douyu-ex-pilot:douyu-gift')?.hidden).toBe(true)
  })

  it('inserts newly installed plugin buttons before builtin:danmaku when a custom order already exists', () => {
    const existing = {
      order: ['builtin:fullscreen', 'builtin:quality', 'builtin:danmaku', 'builtin:cast'],
      hidden: [],
    }
    const resolved = resolveDockItems(existing, [PLUGIN_ITEMS[0]!])
    const ids = resolved.map(i => i.id)
    expect(ids.indexOf('plugin:fy1.douyu-ex-pilot:douyu-ex')).toBe(ids.indexOf('builtin:danmaku') - 1)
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
})
