/**
 * Visual customizer for the player bottom-right dock: show/hide and reorder
 * both built-in player controls and plugin-contributed dock buttons.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { usePluginHost } from '../plugins/pluginHost'
import {
  DEFAULT_DOCK_LAYOUT,
  isDockLayoutCustomized,
  pluginDockItemId,
  reorderDockItem,
  resolveDockItems,
  setDockItemVisible,
  type PluginDockItemDescriptor,
} from './dockCustomization'
import { Icon, Switch } from './kit'
import { applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, scheduleSlotGhost } from './motion'

function usePluginDockDescriptors(): PluginDockItemDescriptor[] {
  const { runtime, playerDockActions } = usePluginHost()
  return useMemo(() => {
    const names = new Map<string, string>()
    for (const plugin of runtime.plugins) names.set(plugin.id, plugin.name)
    return playerDockActions.map((item, idx) => ({
      dockId: pluginDockItemId(item.pluginId, item.contribution.id),
      key: item.key,
      pluginId: item.pluginId,
      pluginName: names.get(item.pluginId) ?? item.pluginId,
      label: item.contribution.label,
      description: item.contribution.description,
      defaultOrder: item.contribution.order ?? (100 + idx),
    }))
  }, [runtime.plugins, playerDockActions])
}

export function DockCustomizer({ compact = false }: { compact?: boolean }): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const pluginDescriptors = usePluginDockDescriptors()
  const items = useMemo(
    () => resolveDockItems(settings.dockLayout, pluginDescriptors),
    [settings.dockLayout, pluginDescriptors],
  )
  const orderedIds = useMemo(() => items.map(item => item.id), [items])
  const customized = isDockLayoutCustomized(settings.dockLayout)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)

  const handleToggle = (id: string, visible: boolean): void => {
    session.updateSettings({
      dockLayout: setDockItemVisible(settings.dockLayout, id, visible),
    })
  }

  const handleMove = (id: string, targetIndex: number): void => {
    session.updateSettings({
      dockLayout: reorderDockItem(settings.dockLayout, orderedIds, id, targetIndex),
    })
  }

  const handleReset = (): void => {
    session.updateSettings({
      dockLayout: { order: [...DEFAULT_DOCK_LAYOUT.order], hidden: [...DEFAULT_DOCK_LAYOUT.hidden] },
    })
  }

  return (
    <div className={`dock-customizer${compact ? ' is-compact' : ''}`}>
      <div className="dock-customizer-head">
        <p className="muted">
          拖拽或点击上下按钮调整顺序，关闭开关可隐藏对应底栏按钮；支持在底栏右键随时调出此面板。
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
      <ul className="dock-customizer-list" aria-label="底栏按钮顺序与显示">
        {items.map((item, index) => {
          const isDragging = draggingId === item.id
          const isOver = dragOverId === item.id && draggingId !== null && draggingId !== item.id
          return (
            <li
              key={item.id}
              className={`dock-customizer-row${item.hidden ? ' is-hidden' : ''}${isDragging ? ' is-dragging' : ''}${isOver ? ' is-drag-over' : ''}`}
              draggable
              onDragStart={(event) => {
                setDraggingId(item.id)
                try {
                  event.dataTransfer.effectAllowed = 'move'
                  event.dataTransfer.setData('text/plain', item.id)
                } catch { /* jsdom fallback */ }
              }}
              onDragOver={(event) => {
                event.preventDefault()
                if (draggingId && draggingId !== item.id) setDragOverId(item.id)
              }}
              onDragLeave={() => {
                if (dragOverId === item.id) setDragOverId(null)
              }}
              onDrop={(event) => {
                event.preventDefault()
                const sourceId = draggingId || event.dataTransfer?.getData('text/plain')
                setDraggingId(null)
                setDragOverId(null)
                if (sourceId && sourceId !== item.id) {
                  handleMove(sourceId, index)
                }
              }}
              onDragEnd={() => {
                setDraggingId(null)
                setDragOverId(null)
              }}
            >
              <span className="dock-customizer-grip" aria-hidden="true" title="拖拽排序">⋮⋮</span>
              <div className="dock-customizer-info">
                <div className="dock-customizer-title">
                  <span>{item.label}</span>
                  {item.kind === 'plugin' && (
                    <span className="plugin-source-tag">插件 · {item.pluginName ?? item.pluginId}</span>
                  )}
                </div>
                {!compact && item.description && (
                  <span className="muted dock-customizer-desc">{item.description}</span>
                )}
              </div>
              <div className="dock-customizer-actions">
                <button
                  type="button"
                  className="btn-quiet small dock-move-btn"
                  disabled={index === 0}
                  aria-label={`上移 ${item.label}`}
                  title="上移"
                  onClick={() => handleMove(item.id, index - 1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="btn-quiet small dock-move-btn"
                  disabled={index === items.length - 1}
                  aria-label={`下移 ${item.label}`}
                  title="下移"
                  onClick={() => handleMove(item.id, index + 1)}
                >
                  ↓
                </button>
                <Switch
                  checked={!item.hidden}
                  label=""
                  ariaLabel={`显示底栏按钮 ${item.label}`}
                  onChange={(checked) => handleToggle(item.id, checked)}
                />
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export function DockCustomizePopover({
  onClose,
  onOpenSettings,
}: {
  onClose: () => void
  onOpenSettings: () => void
}): React.ReactNode {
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
