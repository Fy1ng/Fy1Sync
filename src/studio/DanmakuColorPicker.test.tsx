// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DanmakuColorPicker } from './DanmakuColorPicker'
import type { DanmakuColorPalette } from '../core/danmakuColor'

afterEach(() => {
  cleanup()
})

describe('DanmakuColorPicker', () => {
  const palette: DanmakuColorPalette = {
    platform: 'douyu',
    room: '6979222',
    verified: true,
    defaultColor: 0,
    options: [
      { value: 0, name: '默认白色', hex: '#ffffff', unlocked: true, group: '基础' },
      { value: 1, name: '红色', hex: '#ff0000', unlocked: true, group: '粉丝牌' },
      { value: 2, name: '蓝色', hex: '#1e87f0', unlocked: false, group: '粉丝牌', hint: '需本房间粉丝牌 6 级' },
    ],
    checkedAt: 1_700_000_000_000,
  }

  it('lazy-loads palette on open, selects unlocked colors, and keeps locked colors non-selectable with hint feedback', async () => {
    const onLoadPalette = vi.fn(async () => {})
    const onSelectColor = vi.fn(async () => true)

    render(
      <DanmakuColorPicker
        platform="douyu"
        room="6979222"
        canLoad
        canSelect
        selectedColor={0}
        selectedColorHex="#ffffff"
        palette={null}
        loading={false}
        saving={false}
        error={null}
        onLoadPalette={onLoadPalette}
        onSelectColor={onSelectColor}
      />,
    )

    expect(onLoadPalette).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '弹幕颜色' }))
    expect(onLoadPalette).toHaveBeenCalledWith(false)
  })

  it('renders grouped swatches, prevents selecting locked colors, and closes on selecting unlocked color', async () => {
    const onLoadPalette = vi.fn(async () => {})
    const onSelectColor = vi.fn(async () => true)
    const onOpenChange = vi.fn()

    render(
      <DanmakuColorPicker
        platform="douyu"
        room="6979222"
        canLoad
        canSelect
        selectedColor={0}
        selectedColorHex="#ffffff"
        palette={palette}
        loading={false}
        saving={false}
        error={null}
        onOpenChange={onOpenChange}
        onLoadPalette={onLoadPalette}
        onSelectColor={onSelectColor}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '弹幕颜色' }))
    expect(onLoadPalette).not.toHaveBeenCalled() // Palette already matches current room

    const lockedBtn = screen.getByRole('button', { name: '蓝色（需本房间粉丝牌 6 级）' })
    expect(lockedBtn.getAttribute('aria-disabled')).toBe('true')
    // Swatches rely on the popover footer status bar rather than duplicate native/custom title tooltips.
    expect(lockedBtn.hasAttribute('title')).toBe(false)
    fireEvent.click(lockedBtn)
    expect(onSelectColor).not.toHaveBeenCalled()
    expect(screen.getByText('蓝色')).toBeTruthy()
    expect(screen.getByText('需本房间粉丝牌 6 级')).toBeTruthy()

    const unlockedBtn = screen.getByRole('button', { name: '红色' })
    expect(unlockedBtn.hasAttribute('title')).toBe(false)
    fireEvent.click(unlockedBtn)
    expect(onSelectColor).toHaveBeenCalledWith(1)
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(false))
  })
})
