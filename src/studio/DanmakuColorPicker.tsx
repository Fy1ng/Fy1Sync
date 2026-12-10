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

function hexLuminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!match) return 255
  const r = parseInt(match[1]!, 16)
  const g = parseInt(match[2]!, 16)
  const b = parseInt(match[3]!, 16)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

function isLightHex(hex: string): boolean {
  return hexLuminance(hex) > 155
}

/**
 * Live input text color styling for the selected danmaku color.
 * Default white keeps native `--chalk`; custom colors tint text & caret directly
 * while preserving readability even for unusually dark 24-bit RGB values.
 */
export function danmakuInputTextStyle(
  platform: DanmakuColorPlatform,
  selectedColor: number,
  selectedColorHex: string,
): React.CSSProperties | undefined {
  if (selectedColor === defaultDanmakuColor(platform)) return undefined
  const dark = hexLuminance(selectedColorHex) < 55
  return {
    color: selectedColorHex,
    caretColor: dark ? 'var(--chalk)' : selectedColorHex,
    textShadow: dark
      ? '0 0 6px rgb(255 255 255 / 55%), 0 0 1px rgb(255 255 255 / 80%)'
      : '0 1px 2px rgb(0 0 0 / 45%)',
  }
}

function optionAriaLabel(option: DanmakuColorOption): string {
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
  const [hoveredValue, setHoveredValue] = useState<number | null>(null)
  const [blockedHint, setBlockedHint] = useState<string | null>(null)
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
    setHoveredValue(null)
    setBlockedHint(null)
  }, [room, platform, closePopover])

  useEffect(() => {
    onOpenChange?.(pop.open)
  }, [pop.open, onOpenChange])

  useEffect(() => {
    if (!pop.open) {
      setHoveredValue(null)
      setBlockedHint(null)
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
  const hoveredOption = hoveredValue !== null
    ? effectivePalette.options.find(option => option.value === hoveredValue) ?? null
    : null
  const isCustomColor = selectedColor !== defaultDanmakuColor(platform)
  const selectedName = selectedOption?.name ?? (isCustomColor ? selectedColorHex.toUpperCase() : '默认白色')
  const triggerTitle = `弹幕颜色（当前：${selectedName}）`

  const focusOption: DanmakuColorOption = hoveredOption ?? selectedOption ?? {
    value: selectedColor,
    name: selectedName,
    hex: selectedColorHex,
    unlocked: true,
  }

  const statusOverride = error
    ? { text: error, warn: true }
    : saving
      ? { text: '正在切换弹幕颜色…', warn: false }
      : loading
        ? { text: '正在读取可用颜色…', warn: false }
        : blockedHint
          ? { text: blockedHint, warn: false }
          : !canLoad
            ? { text: '请先登录并连接弹幕房间后读取可用颜色', warn: false }
            : !hoveredOption && effectivePalette.notice
              ? { text: effectivePalette.notice, warn: false }
              : null

  const focusBadge = !focusOption.unlocked
    ? { text: focusOption.hint || '暂未解锁', tone: 'locked' as const }
    : focusOption.value === selectedColor
      ? { text: '当前已选', tone: 'selected' as const }
      : { text: '可用', tone: 'unlocked' as const }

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
        <svg className="icon say-color-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 2.75a7.25 7.25 0 1 0 0 14.5h1.2a1.8 1.8 0 0 0 1.25-3.1 1.65 1.65 0 0 1 1.15-2.85h1.15a2.5 2.5 0 0 0 2.5-2.5C17.25 5.45 14 2.75 10 2.75Z" />
          <circle cx="6.7" cy="9" r="0.95" fill="currentColor" stroke="none" />
          <circle cx="9.2" cy="6.4" r="0.95" fill="currentColor" stroke="none" />
          <circle cx="12.6" cy="6.9" r="0.95" fill="currentColor" stroke="none" />
        </svg>
        <span className="say-color-bead" style={{ backgroundColor: selectedColorHex }} aria-hidden="true" />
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
          <div className="dm-color-groups" onPointerLeave={() => { setHoveredValue(null); setBlockedHint(null) }}>
            {groupedOptions.map(group => (
              <div key={group.name} className="dm-color-group">
                {groupedOptions.length > 1 && <div className="dm-color-group-label">{group.name}</div>}
                <div className="dm-color-grid" role="group" aria-label={`${group.name}颜色`}>
                  {group.options.map(option => {
                    const isSelected = option.value === selectedColor
                    const locked = !option.unlocked
                    const disabled = locked || saving || !canSelect
                    const label = optionAriaLabel(option)
                    const light = isLightHex(option.hex)
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className={`dm-color-swatch${isSelected ? ' is-selected' : ''}${locked ? ' is-locked' : ''}${light ? ' is-light' : ''}`}
                        style={{ backgroundColor: option.hex }}
                        aria-pressed={isSelected}
                        aria-disabled={disabled}
                        aria-label={label}
                        onPointerEnter={() => { setHoveredValue(option.value); setBlockedHint(null) }}
                        onFocus={() => { setHoveredValue(option.value); setBlockedHint(null) }}
                        onBlur={() => setHoveredValue(current => current === option.value ? null : current)}
                        onClick={() => {
                          if (locked) {
                            setHoveredValue(option.value)
                            setBlockedHint(null)
                            return
                          }
                          if (saving || !canSelect) {
                            if (!canSelect) setBlockedHint('请先登录并连接弹幕房间后切换颜色')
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
                        {isSelected && !locked && (
                          <svg className="dm-color-check" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <path d="M2.4 6.2L4.9 8.7L9.6 3.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        )}
                        {locked && (
                          <span className="dm-color-lock" aria-hidden="true">
                            <svg viewBox="0 0 12 12" fill="none">
                              <rect x="2.5" y="5.5" width="7" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.25" />
                              <path d="M4.2 5.5V4a1.8 1.8 0 0 1 3.6 0v1.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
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
          <div className={`dm-color-foot${statusOverride?.warn ? ' is-warn' : ''}`} aria-live="polite">
            {statusOverride ? (
              <span className="dm-color-foot-msg">{statusOverride.text}</span>
            ) : (
              <>
                <span className="dm-color-foot-preview">
                  <span className="dm-color-foot-chip" style={{ backgroundColor: focusOption.hex }} aria-hidden="true" />
                  <span className="dm-color-foot-name">{focusOption.name}</span>
                </span>
                <span className={`dm-color-foot-badge is-${focusBadge.tone}`}>{focusBadge.text}</span>
              </>
            )}
          </div>
        </div>
      </Popover>
    </>
  )
}
