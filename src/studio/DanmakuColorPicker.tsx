import { useEffect, useMemo, useRef, useState } from 'react'
import {
  buildDefaultDanmakuColorPalette,
  defaultDanmakuColor,
  type DanmakuColorOption,
  type DanmakuColorPalette,
  type DanmakuColorPlatform,
} from '../core/danmakuColor'
import { Popover, usePopover } from './kit'

export interface ColorPopoverControl {
  isOpen: () => boolean
  close: () => void
}

function isLightHex(hex: string): boolean {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!match) return true
  const r = parseInt(match[1]!, 16)
  const g = parseInt(match[2]!, 16)
  const b = parseInt(match[3]!, 16)
  return (0.299 * r + 0.587 * g + 0.114 * b) > 155
}

function optionTooltip(option: DanmakuColorOption): string {
  if (option.unlocked) return option.name
  return option.hint ? `${option.name}（${option.hint}）` : `${option.name}（暂未解锁）`
}

export function DanmakuColorPicker({
  platform,
  room,
  canLoad,
  canSelect,
  selectedColor,
  selectedColorHex,
  palette,
  loading,
  saving,
  error,
  controlRef,
  onOpenChange,
  onLoadPalette,
  onSelectColor,
}: {
  platform: DanmakuColorPlatform
  room: string
  canLoad: boolean
  canSelect: boolean
  selectedColor: number
  selectedColorHex: string
  palette: DanmakuColorPalette | null
  loading: boolean
  saving: boolean
  error: string | null
  controlRef?: React.RefObject<ColorPopoverControl | null>
  onOpenChange?: (open: boolean) => void
  onLoadPalette: (refresh?: boolean) => Promise<void>
  onSelectColor: (color: number) => Promise<boolean>
}): React.ReactNode {
  const pop = usePopover()
  const { close: closePopover } = pop
  const [hoveredLabel, setHoveredLabel] = useState<string | null>(null)
  const openStateRef = useRef(pop.open)
  openStateRef.current = pop.open

  useEffect(() => {
    if (!controlRef) return
    controlRef.current = {
      isOpen: () => {
        if (openStateRef.current) return true
        const panel = typeof document !== 'undefined' ? document.getElementById(pop.popover.id) : null
        return Boolean(panel && typeof panel.matches === 'function' && panel.matches(':popover-open'))
      },
      close: () => closePopover(),
    }
    return () => { controlRef.current = null }
  }, [controlRef, closePopover, pop.popover.id])

  useEffect(() => {
    closePopover()
    setHoveredLabel(null)
  }, [room, platform, closePopover])

  useEffect(() => {
    onOpenChange?.(pop.open)
  }, [pop.open, onOpenChange])

  useEffect(() => {
    if (!pop.open) {
      setHoveredLabel(null)
      return
    }
    if (canLoad && (!palette || palette.room !== room)) {
      void onLoadPalette(false)
    }
  }, [pop.open, canLoad, palette, room, onLoadPalette])

  const effectivePalette = useMemo<DanmakuColorPalette>(() => {
    if (palette && palette.room === room && palette.options.length > 0) return palette
    return buildDefaultDanmakuColorPalette(platform, room)
  }, [palette, platform, room])

  const groupedOptions = useMemo(() => {
    const groups: Array<{ name: string; options: DanmakuColorOption[] }> = []
    const byName = new Map<string, DanmakuColorOption[]>()
    for (const option of effectivePalette.options) {
      const groupName = option.group || '基础'
      let list = byName.get(groupName)
      if (!list) {
        list = []
        byName.set(groupName, list)
        groups.push({ name: groupName, options: list })
      }
      list.push(option)
    }
    return groups
  }, [effectivePalette])

  const selectedOption = effectivePalette.options.find(option => option.value === selectedColor)
  const isCustomColor = selectedColor !== defaultDanmakuColor(platform)
  const selectedName = selectedOption?.name ?? (isCustomColor ? selectedColorHex.toUpperCase() : '默认白色')
  const triggerTitle = `弹幕颜色（当前：${selectedName}）`

  const footerText = error
    ? error
    : saving
      ? '正在切换弹幕颜色…'
      : loading
        ? '正在读取可用颜色…'
        : hoveredLabel
          ?? (!canLoad ? '请先登录并连接弹幕房间后读取可用颜色' : effectivePalette.notice ?? `当前：${selectedName}`)

  return (
    <>
      <button
        type="button"
        className={`icon-btn say-color-btn${isCustomColor ? ' is-colored' : ''}`}
        aria-label="弹幕颜色"
        title={triggerTitle}
        style={isCustomColor ? ({ '--dm-color-accent': selectedColorHex } as React.CSSProperties) : undefined}
        {...pop.trigger}
      >
        <span className="say-color-dot" style={{ backgroundColor: selectedColorHex }} aria-hidden="true" />
      </button>
      <Popover {...pop.popover} className="dm-color-pop" label="弹幕颜色选择器">
        <div className="dm-color-picker">
          <div className="dm-color-head">
            <span className="dm-color-title">弹幕颜色</span>
            <button
              type="button"
              className="link-btn dm-color-refresh"
              aria-label="刷新弹幕颜色"
              disabled={!canLoad || loading || saving}
              onClick={() => { void onLoadPalette(true) }}
            >
              {loading ? '读取中…' : '刷新'}
            </button>
          </div>
          <div className="dm-color-groups" onPointerLeave={() => setHoveredLabel(null)}>
            {groupedOptions.map(group => (
              <div key={group.name} className="dm-color-group">
                {groupedOptions.length > 1 && <div className="dm-color-group-label">{group.name}</div>}
                <div className="dm-color-grid" role="group" aria-label={`${group.name}颜色`}>
                  {group.options.map(option => {
                    const isSelected = option.value === selectedColor
                    const locked = !option.unlocked
                    const disabled = locked || saving || !canSelect
                    const label = optionTooltip(option)
                    const light = isLightHex(option.hex)
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className={`dm-color-swatch${isSelected ? ' is-selected' : ''}${locked ? ' is-locked' : ''}`}
                        aria-pressed={isSelected}
                        aria-disabled={disabled}
                        aria-label={label}
                        title={label}
                        onPointerEnter={() => setHoveredLabel(label)}
                        onFocus={() => setHoveredLabel(label)}
                        onBlur={() => setHoveredLabel(current => current === label ? null : current)}
                        onClick={() => {
                          if (locked) {
                            setHoveredLabel(label)
                            return
                          }
                          if (saving || !canSelect) {
                            if (!canSelect) setHoveredLabel('请先登录并连接弹幕房间后切换颜色')
                            return
                          }
                          if (option.value === selectedColor) {
                            closePopover()
                            return
                          }
                          void onSelectColor(option.value).then(ok => {
                            if (ok) closePopover()
                          })
                        }}
                      >
                        <span
                          className={`dm-color-chip${light ? ' is-light' : ''}`}
                          style={{ backgroundColor: option.hex }}
                          aria-hidden="true"
                        >
                          {isSelected && !locked && (
                            <svg className="dm-color-check" viewBox="0 0 12 12" fill="none">
                              <path d="M2.5 6.2L5 8.7L9.5 3.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          )}
                        </span>
                        {locked && (
                          <span className="dm-color-lock" aria-hidden="true">
                            <svg viewBox="0 0 12 12" fill="none">
                              <rect x="2.5" y="5.5" width="7" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
                              <path d="M4.2 5.5V4a1.8 1.8 0 0 1 3.6 0v1.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                            </svg>
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          <div className={`dm-color-foot${error ? ' is-warn' : ''}`} aria-live="polite">
            <span>{footerText}</span>
          </div>
        </div>
      </Popover>
    </>
  )
}
