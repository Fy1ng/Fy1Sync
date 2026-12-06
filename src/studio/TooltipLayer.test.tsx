import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipLayer } from './TooltipLayer'

function setBox(el: Element, rect: Partial<DOMRect>): void {
  const full = {
    left: rect.left ?? 100,
    top: rect.top ?? 100,
    right: (rect.left ?? 100) + (rect.width ?? 80),
    bottom: (rect.top ?? 100) + (rect.height ?? 32),
    width: rect.width ?? 80,
    height: rect.height ?? 32,
    x: rect.left ?? 100,
    y: rect.top ?? 100,
    toJSON: () => ({}),
  } as DOMRect
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(full)
}

describe('TooltipLayer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('replaces native title tooltips on hover, suppresses title="" while hovered, and restores title on leave/unmount', () => {
    const { getByRole, unmount } = render(
      <div>
        <button type="button" title="画面：虎牙 完美世界电竞频道一；解说：斗鱼 玩机器丶Machine">恢复上次</button>
        <div data-testid="blank">空白</div>
        <TooltipLayer />
      </div>,
    )
    const button = getByRole('button', { name: '恢复上次' })
    const tip = getByRole('tooltip', { hidden: true })
    setBox(button, { left: 200, top: 80, width: 96, height: 32 })

    // At rest, native title stays intact for accessibility & existing contracts.
    expect(button.getAttribute('title')).toBe('画面：虎牙 完美世界电竞频道一；解说：斗鱼 玩机器丶Machine')
    expect(tip.dataset.visible).toBeUndefined()

    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 220, clientY: 96 })
    // Native tooltip is immediately suppressed while hovered.
    expect(button.getAttribute('title')).toBe('')
    expect(tip.dataset.visible).toBeUndefined()

    act(() => { vi.advanceTimersByTime(340) })
    expect(tip.dataset.visible).toBe('true')
    expect(tip.textContent).toBe('画面：虎牙 完美世界电竞频道一；解说：斗鱼 玩机器丶Machine')
    expect(button.getAttribute('aria-describedby')).toBe(tip.id)

    // Leaving restores the original title attribute and hides the custom tooltip.
    fireEvent.pointerMove(document.body, { pointerType: 'mouse', buttons: 0, clientX: 10, clientY: 10 })
    expect(button.getAttribute('title')).toBe('画面：虎牙 完美世界电竞频道一；解说：斗鱼 玩机器丶Machine')
    expect(button.hasAttribute('aria-describedby')).toBe(false)
    expect(tip.dataset.visible).toBeUndefined()

    // Hover again and unmount directly: cleanup must restore title.
    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 220, clientY: 96 })
    expect(button.getAttribute('title')).toBe('')
    unmount()
    expect(button.isConnected).toBe(false)
  })

  it('supports disabled buttons via document.elementFromPoint hit-testing', () => {
    const { container, getByRole } = render(
      <div data-testid="wrapper">
        <button type="button" disabled title="暂无可恢复的直播间">恢复上次</button>
        <TooltipLayer />
      </div>,
    )
    const wrapper = container.firstElementChild as HTMLElement
    const disabledBtn = getByRole('button', { name: '恢复上次' })
    const tip = getByRole('tooltip', { hidden: true })
    setBox(disabledBtn, { left: 300, top: 100, width: 90, height: 30 })

    const origEfp = document.elementFromPoint
    document.elementFromPoint = vi.fn((x: number, y: number) => (x >= 300 && x <= 390 && y >= 100 && y <= 130 ? disabledBtn : wrapper))
    try {
      fireEvent.pointerMove(wrapper, { pointerType: 'mouse', buttons: 0, clientX: 320, clientY: 112 })
      expect(disabledBtn.getAttribute('title')).toBe('')
      act(() => { vi.advanceTimersByTime(340) })
      expect(tip.dataset.visible).toBe('true')
      expect(tip.textContent).toBe('暂无可恢复的直播间')

      fireEvent.pointerMove(wrapper, { pointerType: 'mouse', buttons: 0, clientX: 10, clientY: 10 })
      expect(disabledBtn.getAttribute('title')).toBe('暂无可恢复的直播间')
      expect(tip.dataset.visible).toBeUndefined()
    } finally {
      document.elementFromPoint = origEfp
    }
  })

  it('updates live tooltip text when React changes title (e.g. Shift hold) while keeping modifier keys non-dismissive', async () => {
    const { getByRole, rerender } = render(
      <div>
        <button type="button" title="回退 0.5s">回退</button>
        <TooltipLayer />
      </div>,
    )
    const button = getByRole('button', { name: '回退' })
    const tip = getByRole('tooltip', { hidden: true })
    setBox(button, { left: 100, top: 100, width: 60, height: 32 })

    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 120, clientY: 110 })
    act(() => { vi.advanceTimersByTime(340) })
    expect(tip.textContent).toBe('回退 0.5s')

    // Pressing Shift does NOT dismiss the visible tooltip.
    fireEvent.keyDown(document, { key: 'Shift' })
    expect(tip.dataset.visible).toBe('true')

    // React updates the title attribute while hovered -> MutationObserver re-suppresses and live-updates tooltip.
    rerender(
      <div>
        <button type="button" title="回退 2.0s">回退</button>
        <TooltipLayer />
      </div>,
    )
    await act(async () => { await Promise.resolve() })
    expect(button.getAttribute('title')).toBe('')
    expect(tip.textContent).toBe('回退 2.0s')

    // Non-modifier keys dismiss immediately.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(tip.dataset.visible).toBeUndefined()
  })

  it('dismisses on pointerdown, scroll, and blur', () => {
    const { getByRole } = render(
      <div>
        <button type="button" title="设置">设置</button>
        <TooltipLayer />
      </div>,
    )
    const button = getByRole('button', { name: '设置' })
    const tip = getByRole('tooltip', { hidden: true })
    setBox(button, { left: 50, top: 50, width: 40, height: 40 })

    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 70, clientY: 70 })
    act(() => { vi.advanceTimersByTime(340) })
    expect(tip.dataset.visible).toBe('true')

    fireEvent.pointerDown(button)
    expect(tip.dataset.visible).toBeUndefined()

    // Leave and re-enter, then blur window.
    fireEvent.pointerMove(document.body, { pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5 })
    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 70, clientY: 70 })
    act(() => { vi.advanceTimersByTime(340) })
    expect(tip.dataset.visible).toBe('true')

    fireEvent(window, new Event('blur'))
    expect(tip.dataset.visible).toBeUndefined()
    expect(button.getAttribute('title')).toBe('设置')
  })

  it('hides immediately and does not restore stale title when React clears title to "" while hovered', async () => {
    const { getByRole, rerender } = render(
      <div>
        <button type="button" title="旧提示">操作</button>
        <TooltipLayer />
      </div>,
    )
    const button = getByRole('button', { name: '操作' })
    const tip = getByRole('tooltip', { hidden: true })
    setBox(button, { left: 80, top: 80, width: 64, height: 32 })

    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 100, clientY: 96 })
    act(() => { vi.advanceTimersByTime(340) })
    expect(tip.dataset.visible).toBe('true')
    expect(tip.textContent).toBe('旧提示')

    rerender(
      <div>
        <button type="button" title="">操作</button>
        <TooltipLayer />
      </div>,
    )
    await act(async () => { await Promise.resolve() })
    expect(tip.dataset.visible).toBeUndefined()

    // Leaving must NOT resurrect the cleared title.
    fireEvent.pointerMove(document.body, { pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5 })
    expect(button.getAttribute('title')).toBe('')
  })
})
