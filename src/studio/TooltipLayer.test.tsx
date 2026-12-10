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

  it('resets stale right-edge coordinates before measuring so the next tooltip does not jump on first pointermove', () => {
    const { getByRole } = render(
      <div>
        <button type="button" title="设置">设置</button>
        <button type="button" title="等待两路播放和缓冲就绪">准备中</button>
        <TooltipLayer />
      </div>,
    )
    const settingsBtn = getByRole('button', { name: '设置' })
    const waitBtn = getByRole('button', { name: '准备中' })
    const tip = getByRole('tooltip', { hidden: true }) as HTMLDivElement

    setBox(settingsBtn, { left: 928, top: 14, width: 36, height: 36 })
    setBox(waitBtn, { left: 380, top: 700, width: 78, height: 52 })

    // Simulate browser shrink-to-fit: measuring while `left` is still near the right edge
    // squeezes the text into a narrow, multi-line box; resetting `left: 0px` yields full width.
    Object.defineProperty(tip, 'offsetWidth', {
      configurable: true,
      get: () => {
        const leftPx = Number.parseFloat(tip.style.left) || 0
        const natural = tip.textContent === '设置' ? 46 : 156
        return Math.min(natural, Math.max(40, window.innerWidth - leftPx))
      },
    })
    Object.defineProperty(tip, 'offsetHeight', {
      configurable: true,
      get: () => {
        const leftPx = Number.parseFloat(tip.style.left) || 0
        if (tip.textContent !== '设置' && window.innerWidth - leftPx < 156) return 65
        return 31
      },
    })

    // First hover the right-edge button so `tip.style.left` lands near the right viewport border.
    fireEvent.pointerOver(settingsBtn, { pointerType: 'mouse', buttons: 0, clientX: 946, clientY: 32 })
    act(() => { vi.advanceTimersByTime(340) })
    expect(Number.parseFloat(tip.style.left)).toBeGreaterThan(800)

    // Leave, then hover the bottom-center button with longer text.
    fireEvent.pointerMove(document.body, { pointerType: 'mouse', buttons: 0, clientX: 2, clientY: 2 })
    act(() => { vi.advanceTimersByTime(400) })

    fireEvent.pointerOver(waitBtn, { pointerType: 'mouse', buttons: 0, clientX: 410, clientY: 720 })
    act(() => { vi.advanceTimersByTime(340) })

    const initialLeft = tip.style.left
    const initialTop = tip.style.top
    // Centered for full 156px width and placed above using unwrapped 31px height.
    expect(initialLeft).toBe(`${Math.round(380 + 78 / 2 - 156 / 2)}px`)
    expect(initialTop).toBe(`${Math.round(700 - 8 - 31)}px`)

    // Moving the mouse inside the same button must not shift the tooltip.
    fireEvent.pointerMove(waitBtn, { pointerType: 'mouse', buttons: 0, clientX: 411, clientY: 720 })
    fireEvent.pointerMove(waitBtn, { pointerType: 'mouse', buttons: 0, clientX: 415, clientY: 722 })
    expect(tip.style.left).toBe(initialLeft)
    expect(tip.style.top).toBe(initialTop)
  })

  it('uses untransformed offset dimensions instead of enter-scaled getBoundingClientRect and stays fixed on same-host pointermove', () => {
    const { getByRole } = render(
      <div>
        <button type="button" title="播放统计信息（Alt+I）">统计</button>
        <TooltipLayer />
      </div>,
    )
    const button = getByRole('button', { name: '统计' })
    const tip = getByRole('tooltip', { hidden: true }) as HTMLDivElement
    setBox(button, { left: 400, top: 700, width: 36, height: 36 })

    Object.defineProperty(tip, 'offsetWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(tip, 'offsetHeight', { configurable: true, get: () => 32 })
    // Simulate `.studio-tooltip` pre-visible `transform: scale(0.985)` shrinking bounding rect.
    vi.spyOn(tip, 'getBoundingClientRect').mockImplementation(() => {
      const scale = tip.dataset.visible === 'true' ? 1 : 0.985
      return {
        left: 0,
        top: 0,
        right: 200 * scale,
        bottom: 32 * scale,
        width: 200 * scale,
        height: 32 * scale,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    })

    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 418, clientY: 718 })
    act(() => { vi.advanceTimersByTime(340) })

    const expectedLeft = `${Math.round(400 + 36 / 2 - 200 / 2)}px`
    const expectedTop = `${Math.round(700 - 8 - 32)}px`
    expect(tip.style.left).toBe(expectedLeft)
    expect(tip.style.top).toBe(expectedTop)

    // Even if the hovered button slightly scales (e.g. `:hover` transform), moving the mouse
    // over the same button with unchanged text must not twitch the visible tooltip.
    setBox(button, { left: 398, top: 698, width: 40, height: 40 })
    fireEvent.pointerMove(button, { pointerType: 'mouse', buttons: 0, clientX: 419, clientY: 718 })
    expect(tip.style.left).toBe(expectedLeft)
    expect(tip.style.top).toBe(expectedTop)
  })

  it('ignores unrelated sibling container scrolls so live chat auto-scroll never leaks native tooltips', () => {
    const { getByRole, getByTestId } = render(
      <div>
        <div data-testid="chat-scroller" style={{ overflowY: 'auto', height: 100 }} />
        <div data-testid="ancestor-scroller" style={{ overflowY: 'auto', height: 100 }}>
          <button type="button" title="弹幕颜色（当前：默认白色）">弹幕颜色</button>
        </div>
        <TooltipLayer />
      </div>,
    )
    const chatScroller = getByTestId('chat-scroller')
    const ancestorScroller = getByTestId('ancestor-scroller')
    const button = getByRole('button', { name: '弹幕颜色' })
    const tip = getByRole('tooltip', { hidden: true })
    setBox(button, { left: 240, top: 300, width: 36, height: 36 })

    fireEvent.pointerOver(button, { pointerType: 'mouse', buttons: 0, clientX: 258, clientY: 318 })
    act(() => { vi.advanceTimersByTime(340) })
    expect(tip.dataset.visible).toBe('true')
    expect(button.getAttribute('title')).toBe('')

    // Unrelated chat list auto-scrolling must NOT hide the custom tooltip or restore native title.
    fireEvent.scroll(chatScroller)
    expect(tip.dataset.visible).toBe('true')
    expect(button.getAttribute('title')).toBe('')

    // Scrolling an ancestor of the hovered button hides the custom tooltip without leaking native title under the cursor.
    fireEvent.scroll(ancestorScroller)
    expect(tip.dataset.visible).toBeUndefined()
    expect(button.getAttribute('title')).toBe('')
  })
})
