/**
 * Customizable player bottom-right dock layout model.
 * Unifies built-in player controls and plugin-contributed dock buttons into one
 * ordered, toggleable list while preserving user preferences across plugin reloads
 * or temporary disables.
 */

export const BUILTIN_DOCK_ITEMS = [
  { id: 'builtin:quality', label: '清晰度', description: '切换视频清晰度与编码档位' },
  { id: 'builtin:camera', label: '摄像头小窗', description: '框选并叠加主播摄像头画面' },
  { id: 'builtin:capture', label: '录制与截图', description: '截图、回看录制与录像导出' },
  { id: 'builtin:pip', label: '画中画', description: '切换系统画中画悬浮播放' },
  { id: 'builtin:cast', label: '局域网投屏', description: '将当前直播画面投屏到其他设备' },
  { id: 'builtin:gift', label: '礼物', description: '打开原生礼物面板；当前直播间所属平台支持送礼时显示' },
  { id: 'builtin:danmaku', label: '弹幕', description: '开关弹幕显示与打开弹幕设置面板' },
  { id: 'builtin:fullscreen', label: '全屏', description: '进入或退出全屏播放' },
] as const

export type BuiltinDockItemId = (typeof BUILTIN_DOCK_ITEMS)[number]['id']

export interface DockLayoutSettings {
  /** Saved relative order of dock item IDs (`builtin:<id>` or `plugin:<pluginId>:<slotId>`). */
  order: string[]
  /** Dock item IDs explicitly hidden by the user. */
  hidden: string[]
}

export const DEFAULT_DOCK_LAYOUT: DockLayoutSettings = {
  order: [],
  hidden: [],
}

export interface PluginDockItemDescriptor {
  readonly dockId: string
  readonly key: string
  readonly pluginId: string
  readonly pluginName: string
  readonly label: string
  readonly description?: string
  readonly defaultOrder: number
}

export interface ResolvedDockItem {
  readonly id: string
  readonly kind: 'builtin' | 'plugin'
  readonly label: string
  readonly description?: string
  readonly pluginId?: string
  readonly pluginName?: string
  readonly pluginKey?: string
  readonly hidden: boolean
}

const VALID_DOCK_ID_RE = /^(?:builtin:[a-z0-9-]+|plugin:[a-z0-9._-]+:[a-zA-Z0-9._-]+)$/
const MAX_STORED_DOCK_IDS = 128

/** Legacy plugin dock button IDs migrated cleanly to built-in native slots. */
const LEGACY_DOCK_ID_MAP: Readonly<Record<string, BuiltinDockItemId>> = {
  'plugin:fy1.douyu-ex-pilot:douyu-gift': 'builtin:gift',
}

export function pluginDockItemId(pluginId: string, slotId: string): string {
  return `plugin:${pluginId}:${slotId}`
}

export function isBuiltinDockItemId(id: string): id is BuiltinDockItemId {
  return BUILTIN_DOCK_ITEMS.some(item => item.id === id)
}

export function normalizeDockLayout(raw: unknown): DockLayoutSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { order: [], hidden: [] }
  }
  const obj = raw as { order?: unknown; hidden?: unknown }
  const sanitizeList = (value: unknown): string[] => {
    if (!Array.isArray(value)) return []
    // If both the canonical new ID and a legacy alias exist, the canonical new ID takes precedence in position.
    const explicitCanonical = new Set<string>()
    for (const item of value) {
      if (typeof item === 'string' && Object.values(LEGACY_DOCK_ID_MAP).includes(item as BuiltinDockItemId)) {
        explicitCanonical.add(item)
      }
    }
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of value) {
      if (typeof item !== 'string' || item.length > 160 || !VALID_DOCK_ID_RE.test(item)) continue
      const mapped = LEGACY_DOCK_ID_MAP[item]
      if (mapped && explicitCanonical.has(mapped)) continue
      const effective = mapped ?? item
      if (seen.has(effective)) continue
      seen.add(effective)
      result.push(effective)
      if (result.length >= MAX_STORED_DOCK_IDS) break
    }
    return result
  }
  return {
    order: sanitizeList(obj.order),
    hidden: sanitizeList(obj.hidden),
  }
}

/**
 * Resolve the effective ordered list of active dock items (built-ins + active plugins).
 * - Preserves saved relative order for all active IDs present in `layout.order`.
 * - Inserts newly registered plugin buttons right before `builtin:gift` / `builtin:danmaku`.
 * - Optional `excludeBuiltins` hides conditional built-in controls (such as `builtin:gift` when no
 *   gift provider plugin is installed) from both the player dock and DockCustomizer without erasing
 *   saved layout preferences.
 */
export function resolveDockItems(
  layout: DockLayoutSettings,
  pluginItems: readonly PluginDockItemDescriptor[],
  options?: { readonly excludeBuiltins?: ReadonlySet<BuiltinDockItemId> },
): ResolvedDockItem[] {
  const excludedBuiltins = options?.excludeBuiltins
  const hiddenSet = new Set(layout.hidden)
  const activeById = new Map<string, ResolvedDockItem>()

  for (const builtin of BUILTIN_DOCK_ITEMS) {
    if (excludedBuiltins?.has(builtin.id)) continue
    activeById.set(builtin.id, {
      id: builtin.id,
      kind: 'builtin',
      label: builtin.label,
      description: builtin.description,
      hidden: hiddenSet.has(builtin.id),
    })
  }

  const sortedPlugins = [...pluginItems].sort((a, b) => a.defaultOrder - b.defaultOrder || a.dockId.localeCompare(b.dockId))
  for (const plugin of sortedPlugins) {
    if (activeById.has(plugin.dockId)) continue
    activeById.set(plugin.dockId, {
      id: plugin.dockId,
      kind: 'plugin',
      label: plugin.label,
      description: plugin.description,
      pluginId: plugin.pluginId,
      pluginName: plugin.pluginName,
      pluginKey: plugin.key,
      hidden: hiddenSet.has(plugin.dockId),
    })
  }

  if (layout.order.length === 0) {
    const orderedIds: string[] = [
      'builtin:quality',
      'builtin:camera',
      'builtin:capture',
      'builtin:pip',
      'builtin:cast',
      ...sortedPlugins.map(item => item.dockId),
      'builtin:gift',
      'builtin:danmaku',
      'builtin:fullscreen',
    ]
    return orderedIds
      .map(id => activeById.get(id))
      .filter((item): item is ResolvedDockItem => item !== undefined)
  }

  const orderedIds: string[] = []
  const placed = new Set<string>()
  for (const id of layout.order) {
    if (!activeById.has(id) || placed.has(id)) continue
    orderedIds.push(id)
    placed.add(id)
  }

  // Insert newly discovered plugin items right before `builtin:gift` or `builtin:danmaku` (or at the end).
  const newPluginIds = sortedPlugins
    .map(item => item.dockId)
    .filter(id => !placed.has(id))
  if (newPluginIds.length > 0) {
    const giftIdx = orderedIds.indexOf('builtin:gift')
    const danmakuIdx = orderedIds.indexOf('builtin:danmaku')
    const anchorIdx = giftIdx >= 0 ? giftIdx : danmakuIdx
    if (anchorIdx >= 0) {
      orderedIds.splice(anchorIdx, 0, ...newPluginIds)
    } else {
      orderedIds.push(...newPluginIds)
    }
    for (const id of newPluginIds) placed.add(id)
  }

  // Insert any missing built-ins near their canonical neighbors.
  const builtinCanonical = BUILTIN_DOCK_ITEMS.map(item => item.id).filter(id => activeById.has(id))
  for (let i = 0; i < builtinCanonical.length; i++) {
    const id = builtinCanonical[i]!
    if (placed.has(id)) continue
    let inserted = false
    for (let next = i + 1; next < builtinCanonical.length; next++) {
      const nextIdx = orderedIds.indexOf(builtinCanonical[next]!)
      if (nextIdx >= 0) {
        orderedIds.splice(nextIdx, 0, id)
        inserted = true
        break
      }
    }
    if (!inserted) orderedIds.push(id)
    placed.add(id)
  }

  return orderedIds
    .map(id => activeById.get(id))
    .filter((item): item is ResolvedDockItem => item !== undefined)
}

export function setDockItemVisible(
  layout: DockLayoutSettings,
  itemId: string,
  visible: boolean,
): DockLayoutSettings {
  const hiddenSet = new Set(layout.hidden)
  if (visible) hiddenSet.delete(itemId)
  else hiddenSet.add(itemId)
  return {
    order: [...layout.order],
    hidden: [...hiddenSet],
  }
}

export function reorderDockItem(
  layout: DockLayoutSettings,
  activeOrderedIds: readonly string[],
  itemId: string,
  targetIndex: number,
): DockLayoutSettings {
  const fromIndex = activeOrderedIds.indexOf(itemId)
  if (fromIndex < 0) return layout
  const clampedTarget = Math.max(0, Math.min(activeOrderedIds.length - 1, targetIndex))
  if (fromIndex === clampedTarget) return layout

  const nextActive = [...activeOrderedIds]
  const [moved] = nextActive.splice(fromIndex, 1)
  nextActive.splice(clampedTarget, 0, moved!)

  // Preserve inactive (e.g., disabled plugin) IDs in stored order after active ones.
  const activeSet = new Set(nextActive)
  const inactivePreserved = layout.order.filter(id => !activeSet.has(id))

  return {
    order: [...nextActive, ...inactivePreserved],
    hidden: [...layout.hidden],
  }
}

/**
 * Reorder a currently visible dock button to `targetVisibleIndex` among visible buttons,
 * keeping interleaved hidden buttons anchored in their slots and preserving inactive plugins.
 */
export function moveVisibleDockItem(
  layout: DockLayoutSettings,
  resolvedItems: readonly ResolvedDockItem[],
  itemId: string,
  targetVisibleIndex: number,
): DockLayoutSettings {
  const visibleIds = resolvedItems.filter(item => !item.hidden).map(item => item.id)
  const fromVisible = visibleIds.indexOf(itemId)
  if (fromVisible < 0) return layout
  const clampedTarget = Math.max(0, Math.min(visibleIds.length - 1, targetVisibleIndex))
  if (fromVisible === clampedTarget) return layout

  const nextVisible = [...visibleIds]
  const [moved] = nextVisible.splice(fromVisible, 1)
  nextVisible.splice(clampedTarget, 0, moved!)

  let visibleCursor = 0
  const nextActive = resolvedItems.map(item => (item.hidden ? item.id : nextVisible[visibleCursor++]!))
  const activeSet = new Set(nextActive)
  const inactivePreserved = layout.order.filter(id => !activeSet.has(id))

  return {
    order: [...nextActive, ...inactivePreserved],
    hidden: [...layout.hidden],
  }
}

/**
 * Make a hidden dock item visible AND insert it at `targetVisibleIndex` among currently visible items
 * (0 = before first visible item, `visibleCount` = after last visible item).
 */
export function restoreDockItemAt(
  layout: DockLayoutSettings,
  resolvedItems: readonly ResolvedDockItem[],
  itemId: string,
  targetVisibleIndex: number,
): DockLayoutSettings {
  const targetItem = resolvedItems.find(item => item.id === itemId)
  if (!targetItem) return layout
  if (!targetItem.hidden) {
    const visibleCount = resolvedItems.filter(item => !item.hidden).length
    return moveVisibleDockItem(layout, resolvedItems, itemId, Math.min(targetVisibleIndex, Math.max(0, visibleCount - 1)))
  }

  const baseItems = resolvedItems.filter(item => item.id !== itemId)
  const baseOrder = baseItems.map(item => item.id)
  const visiblePositions: number[] = []
  baseItems.forEach((item, idx) => {
    if (!item.hidden) visiblePositions.push(idx)
  })

  const clamped = Math.max(0, Math.min(visiblePositions.length, targetVisibleIndex))
  let insertAt: number
  if (visiblePositions.length === 0) {
    insertAt = 0
  } else if (clamped < visiblePositions.length) {
    insertAt = visiblePositions[clamped]!
  } else {
    insertAt = visiblePositions[visiblePositions.length - 1]! + 1
  }

  const nextActive = [...baseOrder]
  nextActive.splice(insertAt, 0, itemId)
  const activeSet = new Set(nextActive)
  const inactivePreserved = layout.order.filter(id => !activeSet.has(id))
  const nextHidden = layout.hidden.filter(id => id !== itemId)

  return {
    order: [...nextActive, ...inactivePreserved],
    hidden: nextHidden,
  }
}

export function isDockLayoutCustomized(layout: DockLayoutSettings): boolean {
  return layout.order.length > 0 || layout.hidden.length > 0
}
