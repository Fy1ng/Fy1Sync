/**
 * WYSIWYG horizontal customizer for the player bottom-right dock.
 * Renders a realistic miniature player bottom bar with real icons (built-in controls
 * and plugin-contributed dock icons), supporting direct horizontal pointer drag-and-drop
 * reordering, drag-down-to-hide / drag-up-to-insert, click-to-toggle hidden tray,
 * and keyboard/button precision nudging.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { usePluginHost } from '../plugins/pluginHost'
import { PluginErrorBoundary } from '../plugins/PluginErrorBoundary'
import {
  DEFAULT_DOCK_LAYOUT,
  isDockLayoutCustomized,
  moveVisibleDockItem,
  pluginDockItemId,
  resolveDockItems,
  restoreDockItemAt,
  setDockItemVisible,
  type PluginDockItemDescriptor,
  type ResolvedDockItem,
} from './dockCustomization'
import { Icon } from './kit'
import { applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, scheduleSlotGhost } from './motion'

interface PluginDockMeta {
  descriptors: PluginDockItemDescriptor[]
  iconRenderers: Map<string, { pluginId: string; generation: number; label: string; renderIcon?: () => unknown }>
}

function usePluginDockMeta(): PluginDockMeta {
  const { runtime, playerDockActions } = usePluginHost()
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
    return { descriptors, iconRenderers }
  }, [runtime.plugins, playerDockActions])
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
    case 'builtin:danmaku':
      return (
        <span className="dock-glyph-danmaku">
          <span className="dock-glyph-dm-char">弹</span>
          {!mini && <Icon name="tune" />}
        </span>
      )
    case 'builtin:fullscreen':
      return <Icon name="expand" />
    default:
      return <span className="dock-glyph-pill">{item.label.slice(0, 2)}</span>
  }
}

interface ActivePointerDrag {
  id: string
  pointerId: number
  source: 'bar' | 'tray'
  startX: number
  startY: number
  clientX: number
  clientY: number
  active: boolean
  dropMode: 'none' | 'bar' | 'hide'
  insertIndex: number
  caretX: number | null
}

const DRAG_THRESHOLD_PX = 4

export function DockCustomizer({ compact = false }: { compact?: boolean }): ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const { descriptors: pluginDescriptors, iconRenderers } = usePluginDockMeta()
  const items = useMemo(
    () => resolveDockItems(settings.dockLayout, pluginDescriptors),
    [settings.dockLayout, pluginDescriptors],
  )
  const visibleItems = useMemo(() => items.filter(item => !item.hidden), [items])
  const hiddenItems = useMemo(() => items.filter(item => item.hidden), [items])
  const customized = isDockLayoutCustomized(settings.dockLayout)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [drag, setDrag] = useState<ActivePointerDrag | null>(null)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const barRef = useRef<HTMLDivElement | null>(null)
  const trayRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<ActivePointerDrag | null>(null)
  const justDraggedRef = useRef(false)
  const justDraggedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const layoutRef = useRef(settings.dockLayout)
  layoutRef.current = settings.dockLayout
  const itemsRef = useRef(items)
  itemsRef.current = items
  const visibleItemsRef = useRef(visibleItems)
  visibleItemsRef.current = visibleItems

  useEffect(() => () => {
    if (justDraggedTimerRef.current !== null) {
      clearTimeout(justDraggedTimerRef.current)
      justDraggedTimerRef.current = null
    }
  }, [])

  const handleToggle = useCallback((id: string, visible: boolean): void => {
    session.updateSettings({
      dockLayout: setDockItemVisible(layoutRef.current, id, visible),
    })
  }, [session])

  const handleMoveVisible = useCallback((id: string, targetVisibleIndex: number): void => {
    session.updateSettings({
      dockLayout: moveVisibleDockItem(layoutRef.current, itemsRef.current, id, targetVisibleIndex),
    })
  }, [session])

  const handleRestoreAt = useCallback((id: string, targetVisibleIndex: number): void => {
    session.updateSettings({
      dockLayout: restoreDockItemAt(layoutRef.current, itemsRef.current, id, targetVisibleIndex),
    })
  }, [session])

  const handleReset = useCallback((): void => {
    session.updateSettings({
      dockLayout: { order: [...DEFAULT_DOCK_LAYOUT.order], hidden: [...DEFAULT_DOCK_LAYOUT.hidden] },
    })
  }, [session])

  // Global pointer tracking during an active drag gesture (supports horizontal reorder + cross-zone hide/restore).
  const isTrackingDrag = drag !== null
  useEffect(() => {
    if (!isTrackingDrag) return

    const computeDropTarget = (current: ActivePointerDrag, clientX: number, clientY: number): Pick<ActivePointerDrag, 'dropMode' | 'insertIndex' | 'caretX'> => {
      const trayNode = trayRef.current
      if (current.source === 'bar' && trayNode) {
        const trayRect = trayNode.getBoundingClientRect()
        if (
          trayRect.width > 0
          && clientX >= trayRect.left - 8
          && clientX <= trayRect.right + 8
          && clientY >= trayRect.top - 8
          && clientY <= trayRect.bottom + 12
        ) {
          return { dropMode: 'hide', insertIndex: 0, caretX: null }
        }
      }

      const barNode = barRef.current
      if (barNode) {
        const barRect = barNode.getBoundingClientRect()
        if (
          barRect.width > 0
          && clientX >= barRect.left - 40
          && clientX <= barRect.right + 40
          && clientY >= barRect.top - 52
          && clientY <= barRect.bottom + 42
        ) {
          const scrollLeft = barNode.scrollLeft
          const slotNodes = [...barNode.querySelectorAll<HTMLElement>('[data-dock-slot-id]')]
          const rects = slotNodes.map(node => node.getBoundingClientRect())
          let insertIndex = rects.length
          for (let i = 0; i < rects.length; i++) {
            const rect = rects[i]!
            if (clientX < rect.left + rect.width / 2) {
              insertIndex = i
              break
            }
          }
          if (current.source === 'bar') {
            const fromIdx = visibleItemsRef.current.findIndex(item => item.id === current.id)
            if (fromIdx >= 0 && (insertIndex === fromIdx || insertIndex === fromIdx + 1)) {
              return { dropMode: 'none', insertIndex, caretX: null }
            }
          }
          const maxContentX = Math.max(barRect.width, barNode.scrollWidth)
          let caretX: number
          if (rects.length === 0) {
            caretX = scrollLeft + Math.max(8, barRect.width / 2)
          } else if (insertIndex === 0) {
            caretX = Math.max(0, rects[0]!.left - barRect.left + scrollLeft - 3)
          } else if (insertIndex >= rects.length) {
            caretX = Math.min(maxContentX, rects[rects.length - 1]!.right - barRect.left + scrollLeft + 3)
          } else {
            const prevRight = rects[insertIndex - 1]!.right
            const nextLeft = rects[insertIndex]!.left
            caretX = (prevRight + nextLeft) / 2 - barRect.left + scrollLeft
          }
          return { dropMode: 'bar', insertIndex, caretX }
        }
      }

      return { dropMode: 'none', insertIndex: 0, caretX: null }
    }

    const restoreCursor = (): void => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }

    const updateDragAt = (clientX: number, clientY: number): void => {
      const current = dragRef.current
      if (!current) return
      const dx = clientX - current.startX
      const dy = clientY - current.startY
      const active = current.active || Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX
      if (!active) return
      if (!current.active) {
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'
      }
      const target = computeDropTarget(current, clientX, clientY)
      const next: ActivePointerDrag = {
        ...current,
        active: true,
        clientX,
        clientY,
        ...target,
      }
      dragRef.current = next
      setDrag(next)
    }

    const onPointerMove = (event: PointerEvent): void => {
      const current = dragRef.current
      if (!current || event.pointerId !== current.pointerId) return
      updateDragAt(event.clientX, event.clientY)
    }

    const onBarScroll = (): void => {
      const current = dragRef.current
      if (!current?.active) return
      updateDragAt(current.clientX, current.clientY)
    }

    const finishDrag = (commit: boolean, suppressNextClick: boolean): void => {
      const current = dragRef.current
      dragRef.current = null
      setDrag(null)
      restoreCursor()
      if (!current || !current.active) return
      if (suppressNextClick) {
        justDraggedRef.current = true
        if (justDraggedTimerRef.current !== null) clearTimeout(justDraggedTimerRef.current)
        justDraggedTimerRef.current = setTimeout(() => {
          justDraggedTimerRef.current = null
          justDraggedRef.current = false
        }, 0)
      }
      if (!commit) return
      if (current.dropMode === 'hide' && current.source === 'bar') {
        handleToggle(current.id, false)
        setSelectedId(current.id)
      } else if (current.dropMode === 'bar') {
        if (current.source === 'bar') {
          const fromIdx = visibleItemsRef.current.findIndex(item => item.id === current.id)
          if (fromIdx >= 0) {
            const targetIdx = current.insertIndex > fromIdx ? current.insertIndex - 1 : current.insertIndex
            handleMoveVisible(current.id, targetIdx)
          }
        } else {
          handleRestoreAt(current.id, current.insertIndex)
        }
        setSelectedId(current.id)
      }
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
  }, [isTrackingDrag, handleMoveVisible, handleRestoreAt, handleToggle])

  const beginPointerDrag = (event: React.PointerEvent, id: string, source: 'bar' | 'tray'): void => {
    if (event.button !== 0) return
    if (dragRef.current !== null) return
    const next: ActivePointerDrag = {
      id,
      pointerId: event.pointerId,
      source,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      active: false,
      dropMode: 'none',
      insertIndex: 0,
      caretX: null,
    }
    dragRef.current = next
    setDrag(next)
  }

  const draggedItem = drag?.active ? (items.find(i => i.id === drag.id) ?? null) : null
  const activeInspectId = draggedItem?.id ?? hoveredId ?? selectedId ?? visibleItems[0]?.id ?? hiddenItems[0]?.id ?? null
  const inspectedItem = activeInspectId ? (items.find(item => item.id === activeInspectId) ?? null) : null
  const inspectedVisibleIndex = inspectedItem && !inspectedItem.hidden
    ? visibleItems.findIndex(item => item.id === inspectedItem.id)
    : -1

  const ghostPortalHost = drag?.active && draggedItem && typeof document !== 'undefined'
    ? (rootRef.current?.closest('dialog[open]') ?? rootRef.current?.closest('.studio') ?? document.body)
    : null

  return (
    <div ref={rootRef} className={`dock-customizer${compact ? ' is-compact' : ''}`}>
      <div className="dock-customizer-head">
        <p className="muted">
          {compact
            ? '左右拖动下方图标实时调整顺序；拖到下方隐藏区或点右上角 × 隐藏，点击已隐藏项恢复。'
            : '直接在下方模拟播放器底栏中左右拖动图标调整顺序；向下拖入隐藏区或点击图标右上角 × 隐藏，在播放器底栏右键也可随时调出。'}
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

      {/* WYSIWYG horizontal player dock preview */}
      <div
        className={`dock-stage-preview${drag?.active && drag.dropMode === 'bar' ? ' is-drop-target' : ''}`}
        aria-label="播放器底栏实时预览"
      >
        <div className="dock-stage-timeline" aria-hidden="true">
          <div className="dock-stage-track">
            <span className="dock-stage-fill" />
          </div>
          {!compact && <span className="dock-stage-time num">00:20 / 00:26</span>}
        </div>
        <div className="dock-stage-row">
          {!compact && (
            <div className="dock-stage-ghost-left" aria-hidden="true">
              <span className="dock-stage-play"><Icon name="play" /></span>
              <span className="dock-stage-vol">
                <Icon name="volume" />
                <span className="dock-stage-vol-bar" />
              </span>
            </div>
          )}
          {!compact && (
            <div className="dock-stage-ghost-center" aria-hidden="true">
              <span className="dock-stage-align-pill">自动对齐</span>
            </div>
          )}
          <div
            ref={barRef}
            className="dock-stage-bar"
            role="list"
            aria-label="底栏当前显示按钮"
          >
            {visibleItems.length === 0 ? (
              <span className="dock-stage-empty muted">底栏右侧已隐藏全部按钮，可从下方拖入或点击恢复</span>
            ) : (
              visibleItems.map((item, visibleIndex) => {
                const isDraggingThis = Boolean(drag?.active && drag.id === item.id)
                const isSelected = selectedId === item.id
                return (
                  <div
                    key={item.id}
                    role="listitem"
                    data-dock-slot-id={item.id}
                    className={`dock-stage-slot${isDraggingThis ? ' is-dragging' : ''}${isSelected ? ' is-selected' : ''}${item.kind === 'plugin' ? ' is-plugin' : ''}`}
                    onMouseEnter={() => { if (!drag?.active) setHoveredId(item.id) }}
                    onMouseLeave={() => { if (!drag?.active) setHoveredId(prev => (prev === item.id ? null : prev)) }}
                  >
                    <button
                      type="button"
                      className="dock-stage-btn"
                      aria-label={item.label}
                      aria-pressed={isSelected}
                      title={`${item.label}${item.kind === 'plugin' ? `（插件 · ${item.pluginName ?? item.pluginId}）` : ''} — 拖动排序`}
                      onPointerDown={(event) => beginPointerDrag(event, item.id, 'bar')}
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
                      title={`隐藏 ${item.label}`}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation()
                        handleToggle(item.id, false)
                        setSelectedId(item.id)
                      }}
                    >
                      ×
                    </button>
                  </div>
                )
              })
            )}
            {drag?.active && drag.dropMode === 'bar' && drag.caretX !== null && (
              <span
                className="dock-drop-caret"
                aria-hidden="true"
                style={{ transform: `translate3d(${drag.caretX}px, 0, 0)` }}
              />
            )}
          </div>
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

      {/* Hidden buttons tray + drop-to-hide zone */}
      <div
        ref={trayRef}
        className={`dock-hidden-tray${drag?.active && drag.source === 'bar' ? ' is-hide-armed' : ''}${drag?.active && drag.dropMode === 'hide' ? ' is-drop-hide' : ''}`}
        aria-label="已隐藏的底栏按钮"
      >
        <div className="dock-hidden-head">
          <span className="muted">
            {drag?.active && drag.dropMode === 'hide' && draggedItem
              ? `松开鼠标以隐藏「${draggedItem.label}」`
              : drag?.active && drag.source === 'bar'
                ? '拖到此处松开即可隐藏该按钮'
                : hiddenItems.length > 0
                  ? `已隐藏按钮 (${hiddenItems.length}) — 点击恢复，或向上拖入上方底栏指定位置`
                  : '可将上方不需要的按钮向下拖至此处隐藏，或点击图标右上角 ×'}
          </span>
        </div>
        {hiddenItems.length > 0 && (
          <div className="dock-hidden-list" role="list" aria-label="可恢复按钮列表">
            {hiddenItems.map((item) => {
              const isDraggingThis = Boolean(drag?.active && drag.id === item.id)
              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  data-dock-hidden-id={item.id}
                  className={`dock-hidden-chip${isDraggingThis ? ' is-dragging' : ''}`}
                  aria-label={`恢复显示 ${item.label}`}
                  title={`点击恢复「${item.label}」，或拖入上方底栏指定位置`}
                  onPointerDown={(event) => beginPointerDrag(event, item.id, 'tray')}
                  onMouseEnter={() => { if (!drag?.active) setHoveredId(item.id) }}
                  onMouseLeave={() => { if (!drag?.active) setHoveredId(prev => (prev === item.id ? null : prev)) }}
                  onClick={() => {
                    if (justDraggedRef.current) return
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
              )
            })}
          </div>
        )}
      </div>

      {/* Floating pointer-tracking drag ghost portaled outside backdrop-filter/overflow ancestors */}
      {drag?.active && draggedItem && ghostPortalHost && createPortal(
        <div
          className={`dock-drag-ghost${drag.dropMode === 'hide' ? ' is-hiding' : ''}`}
          aria-hidden="true"
          style={{ left: `${drag.clientX}px`, top: `${drag.clientY}px` }}
        >
          <span className="dock-drag-ghost-icon">
            <DockItemGlyph item={draggedItem} pluginIconMeta={iconRenderers.get(draggedItem.id)} />
          </span>
          <span className="dock-drag-ghost-label">
            {drag.dropMode === 'hide' ? `隐藏 ${draggedItem.label}` : draggedItem.label}
          </span>
        </div>,
        ghostPortalHost,
      )}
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
