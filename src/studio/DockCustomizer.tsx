/**
 * WYSIWYG horizontal customizer for the player bottom-right dock.
 * Renders a realistic miniature player bottom bar with real icons (built-in controls
 * and plugin-contributed dock icons), supporting direct in-bar horizontal sliding
 * reorder with smooth animations, one-click hide/restore, and keyboard nudging.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { usePluginHost } from '../plugins/pluginHost'
import { PluginErrorBoundary } from '../plugins/PluginErrorBoundary'
import {
  DEFAULT_DOCK_LAYOUT,
  isDockLayoutCustomized,
  moveVisibleDockItem,
  pluginDockItemId,
  resolveDockItems,
  setDockItemVisible,
  type BuiltinDockItemId,
  type PluginDockItemDescriptor,
  type ResolvedDockItem,
} from './dockCustomization'
import { Icon } from './kit'
import { applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, EASE_OUT, scheduleSlotGhost } from './motion'

interface PluginDockMeta {
  descriptors: PluginDockItemDescriptor[]
  iconRenderers: Map<string, { pluginId: string; generation: number; label: string; renderIcon?: () => unknown }>
  hasGiftProviders: boolean
}

function usePluginDockMeta(): PluginDockMeta {
  const { runtime, playerDockActions, giftProviders } = usePluginHost()
  return useMemo(() => {
    const names = new Map<string, string>()
    for (const plugin of runtime.plugins) names.set(plugin.id, plugin.name)
    const descriptors: PluginDockItemDescriptor[] = []
    const iconRenderers = new Map<string, { pluginId: string; generation: number; label: string; renderIcon?: () => unknown }>()
    playerDockActions.forEach((item, idx) => {
      const dockId = pluginDockItemId(item.pluginId, item.contribution.id)
      descriptors.push({
        dockId,
        key: item.key,
        pluginId: item.pluginId,
        pluginName: names.get(item.pluginId) ?? item.pluginId,
        label: item.contribution.label,
        description: item.contribution.description,
        defaultOrder: item.contribution.order ?? (100 + idx),
      })
      iconRenderers.set(dockId, {
        pluginId: item.pluginId,
        generation: item.generation,
        label: item.contribution.label,
        renderIcon: item.contribution.renderIcon,
      })
    })
    return { descriptors, iconRenderers, hasGiftProviders: giftProviders.length > 0 }
  }, [runtime.plugins, playerDockActions, giftProviders.length])
}

function DockItemGlyph({
  item,
  pluginIconMeta,
  mini = false,
}: {
  item: ResolvedDockItem
  pluginIconMeta?: { pluginId: string; generation: number; label: string; renderIcon?: () => unknown }
  mini?: boolean
}): ReactNode {
  if (item.kind === 'plugin') {
    if (pluginIconMeta?.renderIcon) {
      let rendered: ReactNode = null
      try {
        rendered = pluginIconMeta.renderIcon() as ReactNode
      } catch {
        rendered = null
      }
      if (rendered) {
        return (
          <PluginErrorBoundary
            pluginId={pluginIconMeta.pluginId}
            generation={pluginIconMeta.generation}
            label={pluginIconMeta.label}
            fallback={<span className="dock-glyph-pill">{item.label.slice(0, 2)}</span>}
          >
            <span className={`dock-glyph-plugin${mini ? ' is-mini' : ''}`}>{rendered}</span>
          </PluginErrorBoundary>
        )
      }
    }
    return <span className="dock-glyph-pill">{item.label.slice(0, 2)}</span>
  }

  switch (item.id) {
    case 'builtin:quality':
      return <span className="dock-glyph-pill">原画</span>
    case 'builtin:camera':
      return <Icon name="user" />
    case 'builtin:capture':
      return <Icon name="camera" />
    case 'builtin:pip':
      return <Icon name="pip" />
    case 'builtin:cast':
      return <Icon name="cast" />
    case 'builtin:gift':
      return <Icon name="gift" />
    case 'builtin:danmaku':
      return (
        <span className={`dock-glyph-danmaku${mini ? ' is-mini' : ''}`}>
          <span className="dock-glyph-dm-cell dock-glyph-dm-char">弹</span>
          {!mini && (
            <span className="dock-glyph-dm-cell">
              <Icon name="tune" />
            </span>
          )}
        </span>
      )
    case 'builtin:fullscreen':
      return <Icon name="expand" />
    default:
      return <span className="dock-glyph-pill">{item.label.slice(0, 2)}</span>
  }
}

interface SlotMeasure {
  id: string
  left: number
  width: number
}

interface ActiveBarDrag {
  id: string
  pointerId: number
  startContentX: number
  lastClientX: number
  fromIndex: number
  slots: readonly SlotMeasure[]
  gap: number
  minOffset: number
  maxOffset: number
  targetLefts: readonly number[]
  active: boolean
  offsetX: number
  toIndex: number
  /** Held across microtask-deferred store updates so transforms clear in the exact commit that reorders DOM. */
  committingOrderKey?: string
}

interface PendingFlip {
  expectedOrderKey: string | null
  rects: Map<string, number>
}

const DRAG_THRESHOLD_PX = 4
const SLIDE_SETTLE_MS = 170

export function DockCustomizer({ compact = false }: { compact?: boolean }): ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const { descriptors: pluginDescriptors, iconRenderers, hasGiftProviders } = usePluginDockMeta()
  const excludeBuiltins = useMemo<ReadonlySet<BuiltinDockItemId> | undefined>(
    () => (hasGiftProviders ? undefined : new Set<BuiltinDockItemId>(['builtin:gift'])),
    [hasGiftProviders],
  )
  const items = useMemo(
    () => resolveDockItems(settings.dockLayout, pluginDescriptors, { excludeBuiltins }),
    [settings.dockLayout, pluginDescriptors, excludeBuiltins],
  )
  const visibleItems = useMemo(() => items.filter(item => !item.hidden), [items])
  const hiddenItems = useMemo(() => items.filter(item => item.hidden), [items])
  const customized = isDockLayoutCustomized(settings.dockLayout)
  const visibleOrderKey = visibleItems.map(item => item.id).join('|')

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [drag, setDrag] = useState<ActiveBarDrag | null>(null)
  const [settleSeq, setSettleSeq] = useState(0)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const barRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<ActiveBarDrag | null>(null)
  const pendingFlipRef = useRef<PendingFlip | null>(null)
  const activeAnimsRef = useRef<WeakMap<HTMLElement, Animation>>(new WeakMap())
  const justDraggedRef = useRef(false)
  const justDraggedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const layoutRef = useRef(settings.dockLayout)
  layoutRef.current = settings.dockLayout
  const itemsRef = useRef(items)
  itemsRef.current = items
  const visibleOrderKeyRef = useRef(visibleOrderKey)
  visibleOrderKeyRef.current = visibleOrderKey

  // Drop drag transforms atomically in the exact render where the committed order lands.
  const effectiveDrag = drag && (!drag.committingOrderKey || drag.committingOrderKey !== visibleOrderKey)
    ? drag
    : null

  useEffect(() => () => {
    if (justDraggedTimerRef.current !== null) {
      clearTimeout(justDraggedTimerRef.current)
      justDraggedTimerRef.current = null
    }
  }, [])

  // Safety cleanup: clear committing drag state once the expected order lands (or on timeout fallback).
  const committingKey = drag?.committingOrderKey
  useEffect(() => {
    if (!committingKey) return
    if (committingKey === visibleOrderKey) {
      setDrag(prev => (prev?.committingOrderKey === committingKey ? null : prev))
      return
    }
    const timer = setTimeout(() => {
      pendingFlipRef.current = null
      setDrag(prev => (prev?.committingOrderKey === committingKey ? null : prev))
    }, 80)
    return () => clearTimeout(timer)
  }, [committingKey, visibleOrderKey])

  const captureSlotLefts = useCallback((expectedOrderKey: string | null = null): void => {
    const barNode = barRef.current
    if (!barNode) return
    const rects = new Map<string, number>()
    for (const node of barNode.querySelectorAll<HTMLElement>('[data-dock-slot-id]')) {
      const id = node.dataset.dockSlotId
      if (id) rects.set(id, node.getBoundingClientRect().left)
    }
    pendingFlipRef.current = { expectedOrderKey, rects }
  }, [])

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current
    if (!pending) return
    if (pending.expectedOrderKey !== null && pending.expectedOrderKey !== visibleOrderKey) {
      return
    }
    pendingFlipRef.current = null
    if (pending.rects.size === 0) return
    const barNode = barRef.current
    if (!barNode) return
    for (const node of barNode.querySelectorAll<HTMLElement>('[data-dock-slot-id]')) {
      const id = node.dataset.dockSlotId
      if (!id) continue
      const prevLeft = pending.rects.get(id)
      if (prevLeft === undefined) continue
      activeAnimsRef.current.get(node)?.cancel()
      activeAnimsRef.current.delete(node)
      const deltaX = prevLeft - node.getBoundingClientRect().left
      if (Math.abs(deltaX) > 0.5 && canAnimateElement(node)) {
        const anim = node.animate(
          [
            { transform: `translate3d(${deltaX}px, 0, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: SLIDE_SETTLE_MS, easing: EASE_OUT },
        )
        activeAnimsRef.current.set(node, anim)
      }
    }
  }, [visibleOrderKey, settleSeq])

  const handleToggle = useCallback((id: string, visible: boolean): void => {
    captureSlotLefts()
    session.updateSettings({
      dockLayout: setDockItemVisible(layoutRef.current, id, visible),
    })
  }, [session, captureSlotLefts])

  const handleMoveVisible = useCallback((id: string, targetVisibleIndex: number): void => {
    captureSlotLefts()
    session.updateSettings({
      dockLayout: moveVisibleDockItem(layoutRef.current, itemsRef.current, id, targetVisibleIndex),
    })
  }, [session, captureSlotLefts])

  const handleReset = useCallback((): void => {
    captureSlotLefts()
    session.updateSettings({
      dockLayout: { order: [...DEFAULT_DOCK_LAYOUT.order], hidden: [...DEFAULT_DOCK_LAYOUT.hidden] },
    })
  }, [session, captureSlotLefts])

  // Global pointer tracking for strictly horizontal in-bar sliding reorder.
  const isTrackingDrag = drag !== null && !drag.committingOrderKey
  useEffect(() => {
    if (!isTrackingDrag) return

    const restoreCursor = (): void => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }

    const updateDragAt = (clientX: number): void => {
      const current = dragRef.current
      const barNode = barRef.current
      if (!current || !barNode) return
      const barRect = barNode.getBoundingClientRect()
      const pointerContentX = clientX - barRect.left + barNode.scrollLeft
      const rawOffsetX = pointerContentX - current.startContentX
      const active = current.active || Math.abs(rawOffsetX) >= DRAG_THRESHOLD_PX
      if (!active) return
      if (!current.active) {
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'
      }
      const offsetX = Math.max(current.minOffset, Math.min(current.maxOffset, rawOffsetX))
      const draggedLeft = current.slots[current.fromIndex]!.left + offsetX
      let toIndex = current.fromIndex
      let bestDist = Infinity
      for (let k = 0; k < current.targetLefts.length; k++) {
        const dist = Math.abs(draggedLeft - current.targetLefts[k]!)
        if (dist < bestDist) {
          bestDist = dist
          toIndex = k
        }
      }
      const next: ActiveBarDrag = {
        ...current,
        lastClientX: clientX,
        active: true,
        offsetX,
        toIndex,
      }
      dragRef.current = next
      setDrag(next)
    }

    const onPointerMove = (event: PointerEvent): void => {
      const current = dragRef.current
      if (!current || event.pointerId !== current.pointerId) return
      updateDragAt(event.clientX)
    }

    const onBarScroll = (): void => {
      const current = dragRef.current
      if (!current?.active) return
      updateDragAt(current.lastClientX)
    }

    const finishDrag = (commit: boolean, suppressNextClick: boolean): void => {
      const current = dragRef.current
      if (!current) return
      dragRef.current = null
      restoreCursor()
      if (!current.active) {
        setDrag(null)
        return
      }
      if (suppressNextClick) {
        justDraggedRef.current = true
        if (justDraggedTimerRef.current !== null) clearTimeout(justDraggedTimerRef.current)
        justDraggedTimerRef.current = setTimeout(() => {
          justDraggedTimerRef.current = null
          justDraggedRef.current = false
        }, 0)
      }
      if (commit && current.toIndex !== current.fromIndex) {
        const reorderedIds = current.slots.map(slot => slot.id)
        const [movedId] = reorderedIds.splice(current.fromIndex, 1)
        if (movedId) reorderedIds.splice(current.toIndex, 0, movedId)
        const expectedOrderKey = reorderedIds.join('|')
        captureSlotLefts(expectedOrderKey)
        // Hold transforms across the microtask gap until the reordered snapshot lands in DOM.
        setDrag({ ...current, committingOrderKey: expectedOrderKey })
        session.updateSettings({
          dockLayout: moveVisibleDockItem(layoutRef.current, itemsRef.current, current.id, current.toIndex),
        })
        setSelectedId(current.id)
        return
      }
      captureSlotLefts(visibleOrderKeyRef.current)
      setDrag(null)
      setSettleSeq(seq => seq + 1)
      if (commit) setSelectedId(current.id)
    }

    const onPointerUp = (event: PointerEvent): void => {
      const current = dragRef.current
      if (!current || event.pointerId !== current.pointerId) return
      finishDrag(true, true)
    }
    const onPointerCancel = (event: PointerEvent): void => {
      const current = dragRef.current
      if (!current || event.pointerId !== current.pointerId) return
      finishDrag(false, false)
    }
    const onBlur = (): void => finishDrag(false, false)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (!dragRef.current?.active) return
      event.preventDefault()
      event.stopPropagation()
      finishDrag(false, false)
    }

    const barNode = barRef.current
    barNode?.addEventListener('scroll', onBarScroll, { passive: true })
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('blur', onBlur)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      restoreCursor()
      barNode?.removeEventListener('scroll', onBarScroll)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [isTrackingDrag, session, captureSlotLefts])

  const beginBarDrag = (event: React.PointerEvent, id: string): void => {
    if (event.button !== 0) return
    if (dragRef.current !== null) return
    const barNode = barRef.current
    if (!barNode) return
    const barRect = barNode.getBoundingClientRect()
    const scrollLeft = barNode.scrollLeft
    const slotNodes = [...barNode.querySelectorAll<HTMLElement>('[data-dock-slot-id]')]
    const slots: SlotMeasure[] = slotNodes
      .map(node => {
        const slotId = node.dataset.dockSlotId
        if (!slotId) return null
        const rect = node.getBoundingClientRect()
        return { id: slotId, left: rect.left - barRect.left + scrollLeft, width: rect.width }
      })
      .filter((entry): entry is SlotMeasure => entry !== null)
    const fromIndex = slots.findIndex(slot => slot.id === id)
    if (fromIndex < 0 || slots.length <= 1) return

    const gap = slots.length >= 2
      ? Math.max(0, slots[1]!.left - (slots[0]!.left + slots[0]!.width))
      : 6
    const baseLeft = slots[0]!.left
    const others = slots.filter((_, idx) => idx !== fromIndex)
    const targetLefts: number[] = []
    let cursor = baseLeft
    for (let k = 0; k < slots.length; k++) {
      targetLefts.push(cursor)
      if (k < others.length) {
        cursor += others[k]!.width + gap
      }
    }
    const startLeft = slots[fromIndex]!.left
    const minOffset = targetLefts[0]! - startLeft
    const maxOffset = targetLefts[targetLefts.length - 1]! - startLeft

    const next: ActiveBarDrag = {
      id,
      pointerId: event.pointerId,
      startContentX: event.clientX - barRect.left + scrollLeft,
      lastClientX: event.clientX,
      fromIndex,
      slots,
      gap,
      minOffset,
      maxOffset,
      targetLefts,
      active: false,
      offsetX: 0,
      toIndex: fromIndex,
    }
    dragRef.current = next
    setDrag(next)
  }

  const draggedItem = effectiveDrag?.active ? (items.find(i => i.id === effectiveDrag.id) ?? null) : null
  const activeInspectId = draggedItem?.id ?? hoveredId ?? selectedId ?? visibleItems[0]?.id ?? hiddenItems[0]?.id ?? null
  const inspectedItem = activeInspectId ? (items.find(item => item.id === activeInspectId) ?? null) : null
  const inspectedVisibleIndex = inspectedItem && !inspectedItem.hidden
    ? visibleItems.findIndex(item => item.id === inspectedItem.id)
    : -1

  return (
    <div ref={rootRef} className={`dock-customizer${compact ? ' is-compact' : ''}`}>
      <div className="dock-customizer-head">
        <p className="muted">
          {compact
            ? '左右拖动下方按钮实时调整顺序；点右上角 × 隐藏，点已隐藏项恢复。'
            : '左右拖动下方右侧控制栏按钮实时调整顺序；点击图标右上角 × 或下方按钮可隐藏，在播放器底栏右键也可随时调出。'}
        </p>
        <button
          type="button"
          className="btn-quiet small"
          disabled={!customized}
          onClick={handleReset}
        >
          恢复默认
        </button>
      </div>

      {/* Horizontal sortable right-dock buttons bar (no simulated left controls) */}
      <div
        className="dock-stage-preview"
        aria-label="播放器底栏实时预览"
      >
        <div
          ref={barRef}
          className={`dock-stage-bar${effectiveDrag?.active ? ' is-reordering' : ''}`}
          role="list"
          aria-label="底栏当前显示按钮"
        >
          {visibleItems.length === 0 ? (
            <span className="dock-stage-empty muted">底栏右侧已隐藏全部按钮，可点击下方按钮恢复</span>
          ) : (
            visibleItems.map((item, visibleIndex) => {
              const isDraggingThis = Boolean(effectiveDrag?.active && effectiveDrag.id === item.id)
              const isSelected = selectedId === item.id
              let slotTransform: string | undefined
              if (effectiveDrag?.active) {
                if (isDraggingThis) {
                  slotTransform = `translate3d(${effectiveDrag.offsetX}px, 0, 0)`
                } else {
                  const step = effectiveDrag.slots[effectiveDrag.fromIndex]!.width + effectiveDrag.gap
                  let shiftX = 0
                  if (effectiveDrag.fromIndex < effectiveDrag.toIndex && visibleIndex > effectiveDrag.fromIndex && visibleIndex <= effectiveDrag.toIndex) {
                    shiftX = -step
                  } else if (effectiveDrag.toIndex < effectiveDrag.fromIndex && visibleIndex >= effectiveDrag.toIndex && visibleIndex < effectiveDrag.fromIndex) {
                    shiftX = step
                  }
                  slotTransform = `translate3d(${shiftX}px, 0, 0)`
                }
              }
              return (
                <div
                  key={item.id}
                  role="listitem"
                  data-dock-slot-id={item.id}
                  className={`dock-stage-slot${isDraggingThis ? ' is-dragging' : ''}${isSelected ? ' is-selected' : ''}${item.kind === 'plugin' ? ' is-plugin' : ''}`}
                  style={slotTransform ? { transform: slotTransform } : undefined}
                  onMouseEnter={() => { if (!effectiveDrag?.active) setHoveredId(item.id) }}
                  onMouseLeave={() => { if (!effectiveDrag?.active) setHoveredId(prev => (prev === item.id ? null : prev)) }}
                >
                  <button
                    type="button"
                    className="dock-stage-btn"
                    aria-label={item.label}
                    aria-pressed={isSelected}
                    title={effectiveDrag?.active ? undefined : `${item.label}${item.kind === 'plugin' ? `（插件 · ${item.pluginName ?? item.pluginId}）` : ''} — 左右拖动排序`}
                    onPointerDown={(event) => beginBarDrag(event, item.id)}
                    onClick={() => {
                      if (justDraggedRef.current) return
                      setSelectedId(item.id)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowLeft' && visibleIndex > 0) {
                        event.preventDefault()
                        handleMoveVisible(item.id, visibleIndex - 1)
                        setSelectedId(item.id)
                      } else if (event.key === 'ArrowRight' && visibleIndex < visibleItems.length - 1) {
                        event.preventDefault()
                        handleMoveVisible(item.id, visibleIndex + 1)
                        setSelectedId(item.id)
                      } else if (event.key === 'Delete' || event.key === 'Backspace') {
                        event.preventDefault()
                        handleToggle(item.id, false)
                        setSelectedId(item.id)
                      }
                    }}
                  >
                    <DockItemGlyph item={item} pluginIconMeta={iconRenderers.get(item.id)} />
                  </button>
                  <button
                    type="button"
                    className="dock-stage-remove"
                    aria-label={`隐藏底栏按钮 ${item.label}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      handleToggle(item.id, false)
                      setSelectedId(item.id)
                    }}
                  >
                    <svg viewBox="0 0 8 8" width="8" height="8" fill="none" aria-hidden="true">
                      <path d="M1.5 1.5L6.5 6.5M6.5 1.5L1.5 6.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* Selected / hovered button inspector with precision keyboard/click controls */}
      {inspectedItem && (
        <div className="dock-stage-inspector" aria-label="当前按钮操作">
          <div className="dock-inspector-info">
            <span className="dock-inspector-glyph" aria-hidden="true">
              <DockItemGlyph item={inspectedItem} pluginIconMeta={iconRenderers.get(inspectedItem.id)} mini />
            </span>
            <strong className="dock-inspector-name">{inspectedItem.label}</strong>
            {inspectedItem.kind === 'plugin' && (
              <span className="plugin-source-tag">插件 · {inspectedItem.pluginName ?? inspectedItem.pluginId}</span>
            )}
            {!compact && inspectedItem.description && (
              <span className="muted dock-inspector-desc">{inspectedItem.description}</span>
            )}
          </div>
          <div className="dock-inspector-actions">
            {!inspectedItem.hidden ? (
              <>
                <button
                  type="button"
                  className="btn-quiet small dock-move-btn"
                  disabled={inspectedVisibleIndex <= 0}
                  aria-label={`左移 ${inspectedItem.label}`}
                  title="向左移动一格"
                  onClick={() => handleMoveVisible(inspectedItem.id, inspectedVisibleIndex - 1)}
                >
                  ←
                </button>
                <button
                  type="button"
                  className="btn-quiet small dock-move-btn"
                  disabled={inspectedVisibleIndex < 0 || inspectedVisibleIndex >= visibleItems.length - 1}
                  aria-label={`右移 ${inspectedItem.label}`}
                  title="向右移动一格"
                  onClick={() => handleMoveVisible(inspectedItem.id, inspectedVisibleIndex + 1)}
                >
                  →
                </button>
                <button
                  type="button"
                  className="btn-quiet small"
                  aria-label={`隐藏 ${inspectedItem.label}`}
                  onClick={() => handleToggle(inspectedItem.id, false)}
                >
                  隐藏
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn-solid small"
                aria-label={`恢复显示 ${inspectedItem.label}`}
                onClick={() => handleToggle(inspectedItem.id, true)}
              >
                恢复显示
              </button>
            )}
          </div>
        </div>
      )}

      {/* Hidden buttons tray */}
      <div
        className="dock-hidden-tray"
        aria-label="已隐藏的底栏按钮"
      >
        <div className="dock-hidden-head">
          <span className="muted">
            {hiddenItems.length > 0
              ? `已隐藏按钮 (${hiddenItems.length}) — 点击即可恢复显示`
              : '点击上方图标右上角 × 或下方「隐藏」按钮可将不常用按钮收到此处'}
          </span>
        </div>
        {hiddenItems.length > 0 && (
          <div className="dock-hidden-list" role="list" aria-label="可恢复按钮列表">
            {hiddenItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="listitem"
                data-dock-hidden-id={item.id}
                className="dock-hidden-chip"
                aria-label={`恢复显示 ${item.label}`}
                title={`点击恢复「${item.label}」`}
                onMouseEnter={() => { if (!drag?.active) setHoveredId(item.id) }}
                onMouseLeave={() => { if (!drag?.active) setHoveredId(prev => (prev === item.id ? null : prev)) }}
                onClick={() => {
                  handleToggle(item.id, true)
                  setSelectedId(item.id)
                }}
              >
                <span className="dock-hidden-plus" aria-hidden="true">+</span>
                <span className="dock-hidden-glyph" aria-hidden="true">
                  <DockItemGlyph item={item} pluginIconMeta={iconRenderers.get(item.id)} mini />
                </span>
                <span>{item.label}</span>
                {item.kind === 'plugin' && (
                  <span className="dock-hidden-plugin-tag">{item.pluginName ?? item.pluginId}</span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function DockCustomizePopover({
  onClose,
  onOpenSettings,
}: {
  onClose: () => void
  onOpenSettings: () => void
}): ReactNode {
  const panelRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const node = panelRef.current
      const target = event.target
      if (!node || !(target instanceof Element)) return
      if (node.contains(target)) return
      if (document.querySelector('dialog[open]')) return
      onCloseRef.current()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]')) return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // Cancel any outgoing float-panel ghost on mount and animate our own exit in the shared slot.
  useLayoutEffect(() => {
    const node = panelRef.current
    const host = node?.closest<HTMLElement>('.theater') ?? null
    cancelSlotGhost(host, 'float-panel')
    return () => {
      if (!node || !host || !host.isConnected || !canAnimateElement(node)) return
      const { clone, scrollPairs } = cloneVisualSubtree(node)
      clone.classList.add('is-exiting-ghost')
      scheduleSlotGhost(host, 'float-panel', () => {
        host.appendChild(clone)
        applyScrollOffsets(scrollPairs)
        const anim = clone.animate(
          [
            { opacity: 1, transform: 'translateY(0) scale(1)' },
            { opacity: 0, transform: 'translateY(6px) scale(0.98)' },
          ],
          { duration: 130, easing: EASE_EXIT, fill: 'forwards' },
        )
        return { root: clone, animations: [anim], timeoutMs: 130 }
      })
    }
  }, [])

  return (
    <aside
      ref={panelRef}
      className="float-panel dock-customize-panel"
      aria-label="自定义底栏按钮"
      data-popover-open="true"
    >
      <header className="float-head">
        <h2>自定义底栏</h2>
        <div className="float-head-actions">
          <button
            type="button"
            className="btn-quiet small"
            onClick={() => { onClose(); onOpenSettings() }}
          >
            在设置中打开
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭自定义底栏">
            <Icon name="close" />
          </button>
        </div>
      </header>
      <div className="float-body">
        <DockCustomizer compact />
      </div>
    </aside>
  )
}
