/**
 * Split-screen layout presets, options, and full watch-scene combos UI rendered inside
 * the "同屏观看" popover. Thumbnails are generated directly from `splitTree.ts` so every
 * preview matches the real partition geometry.
 */

import { useState } from 'react'
import { Icon, Segmented, Switch } from '../kit'
import { SPLIT_PRESETS, thumbnailRects, type SplitNode, type SplitPresetId } from './splitTree'
import type { SplitViewMode, SplitWorkspaceState } from './workspaceState'
import { sanitizeComboName, type WatchCombo } from './combos'

export function LayoutThumb({
  source,
  primarySlotId,
  secondarySlotId,
  width = 48,
  height = 30,
}: {
  source: SplitPresetId | SplitNode
  primarySlotId?: string
  secondarySlotId?: string | null
  width?: number
  height?: number
}): React.ReactNode {
  const items = thumbnailRects(source, width, height, 2)
  const mainId = primarySlotId ?? items[0]?.id
  return (
    <svg
      className="xs-thumb"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      aria-hidden="true"
    >
      {items.map(({ id, rect }) => {
        const tone = id === mainId
          ? 'is-primary'
          : id === secondarySlotId
            ? 'is-secondary'
            : 'is-slot'
        return (
          <rect
            key={id}
            className={`xs-thumb-cell ${tone}`}
            x={rect.x}
            y={rect.y}
            width={Math.max(1, rect.w)}
            height={Math.max(1, rect.h)}
            rx={2}
          />
        )
      })}
    </svg>
  )
}

export interface PendingPresetOverflow {
  readonly presetId: SplitPresetId
  readonly presetLabel: string
  readonly overflowCount: number
}

export function SplitLayoutPanel({
  workspace,
  secondaryAvailable,
  pendingOverflow,
  combos,
  restoringComboId,
  comboNotice,
  onViewModeChange,
  onSelectPreset,
  onConfirmOverflow,
  onCancelOverflow,
  onToggleBorderless,
  onToggleSecondaryInSplit,
  onSaveCombo,
  onApplyCombo,
  onOverwriteCombo,
  onRenameCombo,
  onDeleteCombo,
}: {
  workspace: SplitWorkspaceState
  secondaryAvailable: boolean
  pendingOverflow: PendingPresetOverflow | null
  combos: readonly WatchCombo[]
  restoringComboId: string | null
  comboNotice: string | null
  onViewModeChange: (mode: SplitViewMode) => void
  onSelectPreset: (presetId: SplitPresetId) => void
  onConfirmOverflow: () => void
  onCancelOverflow: () => void
  onToggleBorderless: (borderless: boolean) => void
  onToggleSecondaryInSplit: (enabled: boolean) => void
  onSaveCombo: (name: string) => void
  onApplyCombo: (combo: WatchCombo) => void
  onOverwriteCombo: (combo: WatchCombo) => void
  onRenameCombo: (id: string, name: string) => void
  onDeleteCombo: (id: string) => void
}): React.ReactNode {
  const [tab, setTab] = useState<'layout' | 'combos'>('layout')
  const [newComboName, setNewComboName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')

  const evenPresets = SPLIT_PRESETS.filter((preset) => preset.group === 'even')
  const featuredPresets = SPLIT_PRESETS.filter((preset) => preset.group === 'featured')

  const handleSave = (): void => {
    const clean = sanitizeComboName(newComboName)
    if (!clean) return
    onSaveCombo(clean)
    setNewComboName('')
  }

  const commitRename = (id: string): void => {
    const clean = sanitizeComboName(editingName)
    if (clean) onRenameCombo(id, clean)
    setEditingId(null)
    setEditingName('')
  }

  return (
    <div className="xs-panel-section">
      <Segmented
        label="同屏管理分区"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'layout', label: '分屏布局' },
          { value: 'combos', label: combos.length > 0 ? `观赛组合 (${combos.length})` : '观赛组合' },
        ]}
      />

      {tab === 'layout' ? (
        <div className="xs-layout-tab">
          <Segmented
            label="显示形态"
            value={workspace.viewMode}
            onChange={onViewModeChange}
            options={[
              { value: 'wall', label: '平铺分屏' },
              { value: 'floating', label: '悬浮窗' },
            ]}
          />

          {workspace.viewMode === 'wall' && (
            <>
              <div className="xs-preset-group">
                <p className="xs-preset-heading">平分布局</p>
                <div className="xs-preset-grid" role="group" aria-label="平分布局预设">
                  {evenPresets.map((preset) => {
                    const active = workspace.presetId === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`xs-preset-btn ${active ? 'is-active' : ''}`.trim()}
                        aria-pressed={active}
                        title={active ? `${preset.label}（再次点击重置分割比例）` : preset.label}
                        onClick={() => onSelectPreset(preset.id)}
                      >
                        <LayoutThumb source={preset.id} />
                        <span>{preset.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="xs-preset-group">
                <p className="xs-preset-heading">大带小布局</p>
                <div className="xs-preset-grid" role="group" aria-label="大带小布局预设">
                  {featuredPresets.map((preset) => {
                    const active = workspace.presetId === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`xs-preset-btn ${active ? 'is-active' : ''}`.trim()}
                        aria-pressed={active}
                        title={active ? `${preset.label}（再次点击重置分割比例）` : preset.label}
                        onClick={() => onSelectPreset(preset.id)}
                      >
                        <LayoutThumb source={preset.id} />
                        <span>{preset.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {pendingOverflow && (
                <div className="xs-overflow-confirm" role="alert">
                  <p>
                    切换到「{pendingOverflow.presetLabel}」将关闭多出的 {pendingOverflow.overflowCount} 路同屏直播间。
                  </p>
                  <div className="xs-overflow-actions">
                    <button type="button" className="btn-solid small" onClick={onConfirmOverflow}>确认切换</button>
                    <button type="button" className="btn-quiet small" onClick={onCancelOverflow}>取消</button>
                  </div>
                </div>
              )}

              <div className="xs-layout-switches">
                <Switch
                  label="无边界模式"
                  detail="移除分屏格子之间的间隙"
                  checked={workspace.borderless}
                  onChange={onToggleBorderless}
                />
                <Switch
                  label="同步副画面并入分屏"
                  detail={secondaryAvailable ? '将已载入的同步副画面放入分屏格（默认不并入）' : '载入两路同步画面后可并入分屏'}
                  checked={workspace.secondaryInSplit && secondaryAvailable}
                  disabled={!secondaryAvailable}
                  onChange={onToggleSecondaryInSplit}
                />
              </div>
            </>
          )}

          {workspace.viewMode === 'floating' && (
            <p className="muted xs-floating-hint">
              额外直播间以独立悬浮窗自由摆放，可拖动标题栏移动位置、拖动右下角调整尺寸。
            </p>
          )}
        </div>
      ) : (
        <div className="xs-combos-tab">
          <div className="link-row">
            <input
              value={newComboName}
              maxLength={48}
              spellCheck={false}
              aria-label="观赛组合名称"
              placeholder="输入组合名称，如：决赛主副+选手视角"
              onChange={(event) => setNewComboName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  handleSave()
                }
              }}
            />
            <button
              type="button"
              className="btn-solid"
              disabled={!sanitizeComboName(newComboName)}
              onClick={handleSave}
            >
              保存当前现场
            </button>
          </div>

          {comboNotice && <p className="muted xs-combo-notice" role="status">{comboNotice}</p>}

          {combos.length === 0 ? (
            <p className="muted xs-combo-empty">
              暂无已保存的观赛组合。调整好分屏布局、主副画面与额外视角后，点击上方即可保存一键复用。
            </p>
          ) : (
            <div className="xs-combo-list" role="list" aria-label="已保存观赛组合">
              {combos.map((combo) => {
                const extraCount = combo.slots.filter((s) => s.kind === 'extra').length
                const syncedCount = Number(combo.synced.official !== null) + Number(combo.synced.commentary !== null)
                const primaryId = combo.slots.find((s) => s.kind === 'primary')?.slotId
                const secondaryId = combo.secondaryInSplit ? combo.slots.find((s) => s.kind === 'secondary')?.slotId ?? null : null
                const busy = restoringComboId === combo.id
                const editing = editingId === combo.id
                return (
                  <div key={combo.id} className="xs-combo-card" role="listitem">
                    <LayoutThumb
                      source={combo.tree}
                      primarySlotId={primaryId}
                      secondarySlotId={secondaryId}
                      width={52}
                      height={32}
                    />
                    <div className="xs-combo-meta">
                      {editing ? (
                        <input
                          className="xs-combo-rename"
                          value={editingName}
                          autoFocus
                          maxLength={48}
                          aria-label="重命名观赛组合"
                          onChange={(event) => setEditingName(event.target.value)}
                          onBlur={() => commitRename(combo.id)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              commitRename(combo.id)
                            } else if (event.key === 'Escape') {
                              event.stopPropagation()
                              setEditingId(null)
                            }
                          }}
                        />
                      ) : (
                        <strong className="xs-combo-name" title={combo.name}>{combo.name}</strong>
                      )}
                      <span className="xs-combo-desc">
                        {combo.slots.length} 格 · {syncedCount + extraCount} 路直播
                        {combo.secondaryInSplit ? ' · 含同步副屏' : ''}
                      </span>
                    </div>
                    <div className="xs-combo-actions">
                      <button
                        type="button"
                        className="btn-solid small"
                        disabled={busy}
                        onClick={() => onApplyCombo(combo)}
                      >
                        {busy ? '恢复中' : '应用'}
                      </button>
                      <button
                        type="button"
                        className="btn-quiet small"
                        title="用当前分屏与直播间覆盖此组合"
                        onClick={() => onOverwriteCombo(combo)}
                      >
                        更新
                      </button>
                      <button
                        type="button"
                        className="btn-quiet small"
                        title="重命名组合"
                        onClick={() => { setEditingId(combo.id); setEditingName(combo.name) }}
                      >
                        改名
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`删除组合 ${combo.name}`}
                        title="删除组合"
                        onClick={() => onDeleteCombo(combo.id)}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
