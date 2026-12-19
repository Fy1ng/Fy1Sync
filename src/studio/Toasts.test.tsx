import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Notice } from '../app/session'
import { FeedbackEntryProvider } from '../ui/feedbackEntry'
import { NotificationRack, SESSION_NOTICE_LIFETIME_MS, type PersistentNotice } from './NotificationCenter'
import { Toasts } from './Toasts'

function matchingRules(relativePath: string, matcher: (selector: string) => boolean): string {
  const css = readFileSync(join(process.cwd(), relativePath), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  return [...css.matchAll(/[^{}]*\{[^{}]*\}/g)]
    .map(match => match[0])
    .filter(rule => matcher(rule.split('{')[0]!))
    .join('\n')
}

const state = vi.hoisted(() => ({ notices: [] as Notice[], session: { dismissNotice: vi.fn() } }))
vi.mock('../app/SessionContext', () => ({ useSession: () => state.session, useSessionSnapshot: () => state }))
afterEach(() => { cleanup(); vi.useRealTimers(); state.session.dismissNotice.mockClear() })

describe('error notifications', () => {
  it('does not add a diagnostic action to warnings or errors without additional details', () => {
    state.notices = [
      { id: 3, kind: 'warn', text: '缓冲不足，未完全调整', at: 3 },
      { id: 2, kind: 'error', text: '读取失败', at: 2, detail: { message: '读取失败' } },
      { id: 1, kind: 'info', text: '已载入', at: 1 },
    ]
    render(<Toasts />)
    expect(screen.getAllByRole('button', { name: '关闭提示' })).toHaveLength(3)
    expect(screen.queryByRole('button', { name: '查看原始错误' })).toBeNull()
  })

  it('hides raw error and feedback actions for danmaku platform business filters while preserving them for technical failures', () => {
    const onOpenFeedback = vi.fn()
    state.notices = [
      {
        id: 4,
        kind: 'warn',
        text: '弹幕触发哔哩哔哩全站敏感词，已被平台过滤未上屏（属于平台官方风控，非软件故障）。不会自动重发。',
        at: 4,
        detail: { reason: 'silent-filtered', status: 200, platformCode: 0, filterType: 'global-keyword' },
      },
      {
        id: 3,
        kind: 'warn',
        text: '发送过于频繁，请稍后再试。不会自动重发。',
        at: 3,
        detail: { reason: 'rate-limited', status: 429, retryAfter: '12' },
      },
      {
        id: 2,
        kind: 'warn',
        text: '弹幕超出当前直播间字数限制。不会自动重发。',
        at: 2,
        detail: { reason: 'length-exceeded', status: 200, platformCode: 1003212 },
      },
    ]
    const { rerender } = render(
      <FeedbackEntryProvider onOpenFeedback={onOpenFeedback}>
        <Toasts />
      </FeedbackEntryProvider>,
    )
    const rack = screen.getByRole('region', { name: '通知栏' })
    expect(within(rack).getByText(/全站敏感词.*非软件故障/)).toBeInTheDocument()
    expect(within(rack).queryByRole('button', { name: '查看原始错误' })).toBeNull()
    expect(within(rack).queryByRole('button', { name: '反馈问题' })).toBeNull()

    state.notices = [
      {
        id: 5,
        kind: 'warn',
        text: '未能确认发送结果。请先到官方直播间核对，不要重复发送。',
        at: 5,
        detail: { reason: 'http-rejected', status: 502, statusText: 'Bad Gateway' },
      },
    ]
    rerender(
      <FeedbackEntryProvider onOpenFeedback={onOpenFeedback}>
        <Toasts />
      </FeedbackEntryProvider>,
    )
    expect(screen.getByRole('button', { name: '查看原始错误' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '反馈问题' }))
    expect(onOpenFeedback).toHaveBeenCalledOnce()
  })

  it('keeps an expanded warning available while its original fields are being read', () => {
    vi.useFakeTimers()
    state.notices = [{ id: 1, kind: 'warn', text: '读取失败', at: 1, detail: { status: 429 } }]
    render(<Toasts />)
    fireEvent.click(screen.getByRole('button', { name: '查看原始错误' }))
    act(() => { vi.advanceTimersByTime(10000) })
    expect(state.session.dismissNotice).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '收起原始错误' }))
    act(() => { vi.advanceTimersByTime(SESSION_NOTICE_LIFETIME_MS.warn - 1) })
    expect(state.session.dismissNotice).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(state.session.dismissNotice).toHaveBeenCalledWith(1)
  })

  it('pauses info and warn countdowns independently for pointer hover and keyboard focus', () => {
    vi.useFakeTimers()
    state.notices = [{ id: 1, kind: 'info', text: '暂未对上，请稍后再试', at: 1 }]
    const { container } = render(<Toasts />)
    const card = container.querySelector<HTMLElement>('.toast')!
    act(() => { vi.advanceTimersByTime(1500) })
    fireEvent.pointerEnter(card)
    fireEvent.focus(screen.getByRole('button', { name: '关闭提示' }))
    expect(card).toHaveAttribute('data-held', 'true')
    act(() => { vi.advanceTimersByTime(10000) })
    expect(state.session.dismissNotice).not.toHaveBeenCalled()

    // Leaving with pointer must keep the countdown held while keyboard focus remains inside the card.
    fireEvent.pointerLeave(card)
    expect(card).toHaveAttribute('data-held', 'true')
    act(() => { vi.advanceTimersByTime(10000) })
    expect(state.session.dismissNotice).not.toHaveBeenCalled()

    // Blurring outside the card resumes from the exact remaining 2000 ms.
    fireEvent.blur(screen.getByRole('button', { name: '关闭提示' }), { relatedTarget: document.body })
    expect(card).toHaveAttribute('data-held', 'false')
    act(() => { vi.advanceTimersByTime(1999) })
    expect(state.session.dismissNotice).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(state.session.dismissNotice).toHaveBeenCalledWith(1)
  })

  it('refreshes lifetime on duplicate arrival without prematurely dismissing, and ignores resurfaced older IDs', () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    const initial: Notice[] = [{ id: 1, kind: 'warn', text: '暂未对上', at: 1 }]
    const { rerender } = render(<NotificationRack sessionNotices={initial} onDismissSessionNotice={dismiss} />)

    // 8s elapsed on id:1 (1s remaining), then identical id:2 arrives -> refreshes to full 9s.
    act(() => { vi.advanceTimersByTime(8000) })
    rerender(
      <NotificationRack
        sessionNotices={[
          { id: 2, kind: 'warn', text: '暂未对上', at: 8001 },
          { id: 1, kind: 'warn', text: '暂未对上', at: 1 },
        ]}
        onDismissSessionNotice={dismiss}
      />,
    )
    act(() => { vi.advanceTimersByTime(2000) })
    expect(dismiss).not.toHaveBeenCalled()

    // External dismissal of head id:2 resurfaces older id:1 (< maxHeadId) -> must NOT refresh another 9s.
    rerender(
      <NotificationRack
        sessionNotices={[{ id: 1, kind: 'warn', text: '暂未对上', at: 1 }]}
        onDismissSessionNotice={dismiss}
      />,
    )
    act(() => { vi.advanceTimersByTime(6999) })
    expect(dismiss).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(dismiss).toHaveBeenCalledWith(1)
  })

  it('dismisses all duplicate IDs in a group on click and expires hidden overflow notices cleanly', () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    const notices: Notice[] = [
      { id: 5, kind: 'error', text: '错误 A', at: 5 },
      { id: 4, kind: 'error', text: '错误 B', at: 4 },
      { id: 3, kind: 'info', text: '重复提示', at: 3 },
      { id: 2, kind: 'info', text: '重复提示', at: 2 },
      { id: 1, kind: 'info', text: '被挤出的提示', at: 1 },
    ]
    render(<NotificationRack sessionNotices={notices} onDismissSessionNotice={dismiss} />)
    expect(screen.getAllByRole('button', { name: '关闭提示' })).toHaveLength(3)

    // Clicking dismiss on the deduplicated card removes both id:3 and id:2.
    fireEvent.click(screen.getAllByRole('button', { name: '关闭提示' })[2]!)
    expect(dismiss).toHaveBeenCalledWith(3)
    expect(dismiss).toHaveBeenCalledWith(2)

    // Hidden overflow notice id:1 still expires after its info lifetime.
    act(() => { vi.advanceTimersByTime(SESSION_NOTICE_LIFETIME_MS.info - 1) })
    expect(dismiss).not.toHaveBeenCalledWith(1)
    act(() => { vi.advanceTimersByTime(1) })
    expect(dismiss).toHaveBeenCalledWith(1)
  })

  it('keeps different causes with the same summary separate and displays the latest notices', () => {
    state.notices = [4, 3, 2, 1].map(id => ({ id, kind: 'error', text: '读取失败', at: id, detail: { status: 500 + id } }))
    render(<Toasts />)
    const buttons = screen.getAllByRole('button', { name: '查看原始错误' })
    expect(buttons).toHaveLength(3)
    fireEvent.click(buttons[0]!)
    expect(screen.getByRole('region', { name: '原始错误信息' }).textContent).toContain('504')
  })

  it('preserves remaining countdown and expanded details across modal portals, and picks reverse-DOM-order top modal', async () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    const notices: Notice[] = [{ id: 1, kind: 'warn', text: '连接波动', at: 1, detail: { status: 502 } }]
    render(<NotificationRack sessionNotices={notices} onDismissSessionNotice={dismiss} keepLiveRegionMounted />)

    act(() => { vi.advanceTimersByTime(3000) })
    fireEvent.click(screen.getByRole('button', { name: '查看原始错误' }))
    expect(screen.getByRole('region', { name: '原始错误信息' })).toBeInTheDocument()

    // Two dialogs in DOM order [first, second]; open second first, then first within the SAME synchronous task.
    const first = document.createElement('dialog')
    const second = document.createElement('dialog')
    document.body.append(first, second)
    try {
      await act(async () => {
        second.setAttribute('open', '')
        first.setAttribute('open', '')
      })
      const region = screen.getByRole('region', { name: '通知栏' })
      expect(first).toContainElement(region)
      // Expanded raw error panel stays open across the portal move.
      expect(screen.getByRole('region', { name: '原始错误信息' })).toBeInTheDocument()

      // Closing the top modal falls back cleanly to the underlying modal.
      await act(async () => { first.removeAttribute('open') })
      expect(second).toContainElement(screen.getByRole('region', { name: '通知栏' }))

      // Collapsing raw error resumes from the remaining 6000 ms (9000 - 3000).
      fireEvent.click(screen.getByRole('button', { name: '收起原始错误' }))
      act(() => { vi.advanceTimersByTime(5999) })
      expect(dismiss).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismiss).toHaveBeenCalledWith(1)
    } finally {
      first.remove()
      second.remove()
    }
  })

  it('announces the first notice via a mounted polite live region and does not re-announce on modal portal moves', async () => {
    const dismiss = vi.fn()
    const { rerender } = render(<NotificationRack sessionNotices={[]} onDismissSessionNotice={dismiss} keepLiveRegionMounted />)
    const liveRegionBefore = document.querySelector('[aria-live="polite"]')!
    expect(liveRegionBefore).toBeInTheDocument()
    expect(liveRegionBefore).toHaveTextContent('')

    rerender(
      <NotificationRack
        sessionNotices={[{ id: 1, kind: 'info', text: '已对齐到解说进度', at: 1 }]}
        onDismissSessionNotice={dismiss}
        keepLiveRegionMounted
      />,
    )
    const liveRegionAfter = document.querySelector('[aria-live="polite"]')!
    expect(liveRegionAfter).toBe(liveRegionBefore)
    expect(liveRegionAfter).toHaveTextContent('通知：已对齐到解说进度')

    const sheet = document.createElement('dialog')
    sheet.setAttribute('open', '')
    try {
      await act(async () => { document.body.append(sheet) })
      const movedRegion = sheet.querySelector('[aria-live="polite"]')
      expect(movedRegion).toBeInTheDocument()
      expect(movedRegion).toHaveTextContent('')
    } finally {
      sheet.remove()
    }
  })

  it('announces simultaneous batch arrivals together, defers announcements across inert modal switches, and avoids re-announcing alert cards on portal moves', async () => {
    const dismiss = vi.fn()
    const liveNotice = {
      key: 'room:1',
      id: 'room-1',
      at: 1,
      platform: 'douyu',
      name: '测试主播',
      title: '决赛直播',
      avatarUrl: null,
      spent: 0,
      since: 1,
      pointerHeld: false,
      focusHeld: false,
    }
    const fullscreenAlert: PersistentNotice = {
      id: 'fullscreen-error',
      kind: 'error',
      role: 'alert',
      text: '无法切换全屏',
      dismissLabel: '关闭全屏错误提示',
      onDismiss: vi.fn(),
    }

    const { rerender } = render(
      <NotificationRack sessionNotices={[]} onDismissSessionNotice={dismiss} keepLiveRegionMounted />,
    )

    // Simultaneous batch: live notice + session warning + alert card.
    rerender(
      <NotificationRack
        liveNotices={[liveNotice]}
        sessionNotices={[{ id: 1, kind: 'warn', text: '暂未对上', at: 1 }]}
        persistentNotices={[fullscreenAlert]}
        onDismissSessionNotice={dismiss}
        keepLiveRegionMounted
      />,
    )
    const polite = document.querySelector('[aria-live="polite"]')!
    const assertive = document.querySelector('[aria-live="assertive"]')!
    expect(polite).toHaveTextContent('通知：测试主播（斗鱼）已开播：决赛直播；通知：暂未对上')
    expect(assertive).toHaveTextContent('警告：无法切换全屏')
    expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'off')

    // Open a modal dialog in the SAME synchronous commit as a brand-new notice arrival:
    // the new notice must NOT be swallowed in the now-inert old host, and the existing alert must NOT re-announce.
    const sheet = document.createElement('dialog')
    sheet.setAttribute('open', '')
    try {
      await act(async () => {
        document.body.append(sheet)
        rerender(
          <NotificationRack
            liveNotices={[liveNotice]}
            sessionNotices={[
              { id: 2, kind: 'info', text: '模态内新通知', at: 2 },
              { id: 1, kind: 'warn', text: '暂未对上', at: 1 },
            ]}
            persistentNotices={[fullscreenAlert]}
            onDismissSessionNotice={dismiss}
            keepLiveRegionMounted
          />,
        )
      })
      expect(sheet.querySelector('[aria-live="polite"]')).toHaveTextContent('通知：模态内新通知')
      expect(sheet.querySelector('[aria-live="assertive"]')).toHaveTextContent('')

      // Same-task close-and-reopen of an underlying modal lifts it to the top even though the open set is unchanged.
      const upper = document.createElement('dialog')
      upper.setAttribute('open', '')
      await act(async () => { document.body.append(upper) })
      expect(upper).toContainElement(screen.getByRole('region', { name: '通知栏' }))
      try {
        await act(async () => {
          sheet.removeAttribute('open')
          sheet.setAttribute('open', '')
          rerender(
            <NotificationRack
              liveNotices={[liveNotice]}
              sessionNotices={[
                { id: 3, kind: 'info', text: '重开下层模态后的通知', at: 3 },
                { id: 2, kind: 'info', text: '模态内新通知', at: 2 },
                { id: 1, kind: 'warn', text: '暂未对上', at: 1 },
              ]}
              persistentNotices={[fullscreenAlert]}
              onDismissSessionNotice={dismiss}
              keepLiveRegionMounted
            />,
          )
        })
        expect(sheet).toContainElement(screen.getByRole('region', { name: '通知栏' }))
        expect(sheet.querySelector('[aria-live="polite"]')).toHaveTextContent('通知：重开下层模态后的通知')
      } finally {
        upper.remove()
      }
    } finally {
      sheet.remove()
    }
  })

  it('keeps active countdown bar animationDelay stable across unrelated re-renders', () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    const { container, rerender } = render(
      <NotificationRack
        sessionNotices={[{ id: 1, kind: 'warn', text: '网络波动', at: 1 }]}
        onDismissSessionNotice={dismiss}
      />,
    )
    const barBefore = container.querySelector<HTMLElement>('.notice-time')!
    expect(barBefore.style.animationDelay).toBe('0ms')

    // Advance 2s and trigger an unrelated re-render (a second notice arrives): card 1's animationDelay stays '0ms'.
    act(() => { vi.advanceTimersByTime(2000) })
    rerender(
      <NotificationRack
        sessionNotices={[
          { id: 2, kind: 'info', text: '其他提示', at: 2000 },
          { id: 1, kind: 'warn', text: '网络波动', at: 1 },
        ]}
        onDismissSessionNotice={dismiss}
      />,
    )
    const bars = container.querySelectorAll<HTMLElement>('.notice-time')
    expect(bars[1]!.style.animationDelay).toBe('0ms')

    // Hovering after 2s freezes spent at 2000ms; leaving resumes at -2000ms and stays -2000ms across later re-renders.
    const card1 = container.querySelectorAll<HTMLElement>('.toast')[1]!
    fireEvent.pointerEnter(card1)
    expect(container.querySelectorAll<HTMLElement>('.notice-time')[1]!.style.animationDelay).toBe('-2000ms')
    fireEvent.pointerLeave(card1)
    act(() => { vi.advanceTimersByTime(1500) })
    rerender(
      <NotificationRack
        sessionNotices={[
          { id: 3, kind: 'info', text: '第三条提示', at: 3500 },
          { id: 1, kind: 'warn', text: '网络波动', at: 1 },
        ]}
        onDismissSessionNotice={dismiss}
      />,
    )
    expect(container.querySelectorAll<HTMLElement>('.notice-time')[1]!.style.animationDelay).toBe('-2000ms')
  })

  it('scopes fixed toast button sizing and pointer-events cleanly in the unified top-right notification bar', () => {
    const style = document.createElement('style')
    style.textContent = [
      matchingRules('src/ui/errorDetails.css', selector => selector.includes('.error-details')),
      matchingRules('src/studio/studio.css', selector =>
        selector.includes('.notice-center') || selector.includes('.toast') || selector.includes('.live-notice'),
      ),
    ].join('\n')
    document.head.append(style)
    try {
      const persistent: PersistentNotice[] = [{
        id: 'fullscreen-error',
        kind: 'error',
        role: 'alert',
        text: '无法切换全屏',
        detail: { code: 'fullscreen-unsupported' },
        dismissLabel: '关闭全屏错误提示',
        onDismiss: vi.fn(),
      }]
      const { container } = render(
        <div className="studio">
          <NotificationRack
            persistentNotices={persistent}
            sessionNotices={[{ id: 1, kind: 'error', text: '读取失败', at: 1, detail: { status: 503 } }]}
            liveNotices={[{
              key: 'room:1',
              id: 'room-1',
              at: 1,
              platform: 'douyu',
              name: '测试主播',
              title: '开播了',
              avatarUrl: null,
              spent: 0,
              since: 1,
              pointerHeld: false,
              focusHeld: false,
            }]}
            onDismissSessionNotice={vi.fn()}
          />
        </div>,
      )
      const stack = container.querySelector<HTMLElement>('.notice-center')!
      const liveCard = container.querySelector<HTMLElement>('.live-notice')!
      const sessionCard = container.querySelectorAll<HTMLElement>('.toast')[1]!
      expect(getComputedStyle(stack).pointerEvents).toBe('none')
      expect(getComputedStyle(liveCard).pointerEvents).toBe('auto')
      expect(getComputedStyle(sessionCard).pointerEvents).toBe('auto')

      const dismiss = screen.getByRole('button', { name: '关闭提示' })
      const toggles = screen.getAllByRole('button', { name: '查看原始错误' })
      expect(toggles).toHaveLength(2)
      const toastBody = sessionCard.querySelector(':scope > span')!
      expect(getComputedStyle(toastBody).minWidth).toBe('0px')
      expect(dismiss).toHaveClass('toast-dismiss')
      expect(getComputedStyle(dismiss).width).toBe('22px')
      expect(getComputedStyle(dismiss).height).toBe('22px')
      expect(getComputedStyle(dismiss).flex).toBe('0 0 auto')
      for (const toggle of toggles) {
        expect(toggle).toHaveClass('error-details-toggle')
        expect(toggle).not.toHaveClass('toast-dismiss')
        expect(getComputedStyle(toggle).width).not.toBe('22px')
        expect(getComputedStyle(toggle).height).not.toBe('22px')
        expect(getComputedStyle(toggle).whiteSpace).toBe('nowrap')
      }
      fireEvent.click(toggles[1]!)
      const copyButton = screen.getByRole('button', { name: '复制错误信息' })
      expect(copyButton).not.toHaveClass('toast-dismiss')
      expect(getComputedStyle(copyButton).width).not.toBe('22px')
      expect(getComputedStyle(copyButton).height).not.toBe('22px')

      const expandedContainerRules = matchingRules('src/studio/studio.css', selector =>
        selector.includes('.toasts:has(.error-details-panel)') || selector.includes('.notice-center:has(.error-details-panel)'),
      )
      expect(expandedContainerRules).toContain('z-index: 95')
      const expandedToastRules = matchingRules('src/studio/studio.css', selector => selector.includes('.studio .toast:has(.error-details-panel)'))
      expect(expandedToastRules).toContain('align-items: flex-start')
      expect(expandedToastRules).toContain('max-width: 100%')
    } finally {
      style.remove()
    }
  })

  it('raises --notice-clearance below modal sheet headers and dynamically tracks floating stream headers inside .extra-streams', async () => {
    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 960 })
    const sheet = document.createElement('dialog')
    sheet.className = 'sheet is-wide'
    sheet.setAttribute('open', '')
    const sheetHead = document.createElement('header')
    sheetHead.className = 'sheet-head'
    sheetHead.getBoundingClientRect = () => ({ left: 150, top: 86, right: 1130, bottom: 138, width: 980, height: 52, x: 150, y: 86, toJSON() { return {} } })
    sheet.appendChild(sheetHead)
    document.body.appendChild(sheet)

    // Mirror real ExtraStreams DOM: .streams-stage > .streams-primary + .extra-streams > .xs-window > .xs-head
    const stage = document.createElement('div')
    stage.className = 'streams-stage'
    const primary = document.createElement('div')
    primary.className = 'streams-primary'
    const container = document.createElement('div')
    container.className = 'extra-streams'
    const floating = document.createElement('section')
    floating.className = 'xs-window'
    const xsHead = document.createElement('header')
    xsHead.className = 'xs-head'
    let headRect = { left: 40, top: 420, right: 424, bottom: 456, width: 384, height: 36, x: 40, y: 420, toJSON() { return {} } }
    xsHead.getBoundingClientRect = () => headRect
    floating.appendChild(xsHead)
    container.appendChild(floating)
    stage.appendChild(primary)
    stage.appendChild(container)
    document.body.appendChild(stage)

    try {
      // 1) With an open modal sheet at 1280x960, notifications clear .sheet-head (bottom 138 + 4 = 142px).
      const view = render(
        <NotificationRack
          sessionNotices={[{ id: 1, kind: 'info', text: '画面已载入', at: 1 }]}
          onDismissSessionNotice={vi.fn()}
        />,
      )
      const inModal = sheet.querySelector<HTMLElement>('.notice-center')!
      expect(inModal).not.toBeNull()
      expect(Number.parseInt(inModal.style.getPropertyValue('--notice-clearance'), 10)).toBeGreaterThanOrEqual(142)

      // 2) After closing the modal sheet, a floating window parked out of the lane leaves default 52px clearance.
      sheet.remove()
      view.rerender(
        <NotificationRack
          sessionNotices={[{ id: 2, kind: 'info', text: '解说已载入', at: 2 }]}
          onDismissSessionNotice={vi.fn()}
        />,
      )
      const onStage = view.container.querySelector<HTMLElement>('.notice-center')!
      expect(Number.parseInt(onStage.style.getPropertyValue('--notice-clearance'), 10)).toBe(52)

      // 3) Dragging the floating .xs-window inside .extra-streams into the top-right lane (even at top=200 where 3 toasts collide)
      // dynamically updates --notice-clearance via MutationObserver without needing a React re-render.
      headRect = { left: 880, top: 200, right: 1264, bottom: 236, width: 384, height: 36, x: 880, y: 200, toJSON() { return {} } }
      floating.setAttribute('style', 'left: 880px; top: 200px;')
      await waitFor(() => {
        expect(Number.parseInt(onStage.style.getPropertyValue('--notice-clearance'), 10)).toBeGreaterThanOrEqual(240)
      })

      // 4) Non-dialog DOM churn inside .streams-primary (e.g. danmaku bullets) triggers neither dialog[open] rescans nor clearance recomputation.
      const qsaSpy = vi.spyOn(document, 'querySelectorAll')
      const bullet = document.createElement('div')
      bullet.className = 'danmaku-item'
      bullet.textContent = '弹幕测试'
      primary.appendChild(bullet)
      await Promise.resolve()
      await Promise.resolve()
      expect(qsaSpy.mock.calls.filter(([selector]) => selector === 'dialog[open]' || selector.includes('.xs-head'))).toHaveLength(0)
      qsaSpy.mockRestore()
    } finally {
      sheet.remove()
      stage.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    }
  })

  it('recalculates clearance when an expanded error card grows into a lower floating header or across stacked right-lane windows', async () => {
    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    const prevResizeObserver = globalThis.ResizeObserver
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 720 })

    const resizeCallbacks = new Set<ResizeObserverCallback>()
    class MockResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(): void { resizeCallbacks.add(this.cb) }
      unobserve(): void {}
      disconnect(): void { resizeCallbacks.delete(this.cb) }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    const stage = document.createElement('div')
    stage.className = 'streams-stage'
    const container = document.createElement('div')
    container.className = 'extra-streams'

    const win1 = document.createElement('section')
    win1.className = 'xs-window'
    const head1 = document.createElement('header')
    head1.className = 'xs-head'
    let rect1 = { left: 900, top: 300, right: 1252, bottom: 332, width: 352, height: 32, x: 900, y: 300, toJSON() { return {} } }
    head1.getBoundingClientRect = () => rect1
    win1.appendChild(head1)
    container.appendChild(win1)
    stage.appendChild(container)
    document.body.appendChild(stage)

    try {
      const view = render(
        <NotificationRack
          sessionNotices={[{ id: 10, kind: 'warn', text: '网络异常', at: 10, detail: { code: 'E_NET', message: 'timeout' } }]}
          onDismissSessionNotice={vi.fn()}
        />,
      )
      const rack = view.container.querySelector<HTMLElement>('.notice-center')!
      let rackScrollHeight = 64
      Object.defineProperty(rack, 'scrollHeight', { configurable: true, get: () => rackScrollHeight })

      // 1) Initial short toast at top=52 stays well above a floating header at y=300..332.
      expect(Number.parseInt(rack.style.getPropertyValue('--notice-clearance'), 10)).toBe(52)

      // 2) Expanding error details grows the card (ResizeObserver fires) so the rack clears y=300..332 -> >= 336px.
      rackScrollHeight = 320
      for (const cb of [...resizeCallbacks]) cb([], {} as ResizeObserver)
      await waitFor(() => {
        expect(Number.parseInt(rack.style.getPropertyValue('--notice-clearance'), 10)).toBeGreaterThanOrEqual(336)
      })

      // 3) Stacked right-lane floating windows (y=240..272 and y=344..376 on 1280x720) both clear even past 50% viewport height.
      rackScrollHeight = 140
      rect1 = { left: 900, top: 240, right: 1252, bottom: 272, width: 352, height: 32, x: 900, y: 240, toJSON() { return {} } }
      const win2 = document.createElement('section')
      win2.className = 'xs-window'
      const head2 = document.createElement('header')
      head2.className = 'xs-head'
      head2.getBoundingClientRect = () => ({ left: 900, top: 344, right: 1252, bottom: 376, width: 352, height: 32, x: 900, y: 344, toJSON() { return {} } })
      win2.appendChild(head2)
      container.appendChild(win2)
      await waitFor(() => {
        expect(Number.parseInt(rack.style.getPropertyValue('--notice-clearance'), 10)).toBeGreaterThanOrEqual(380)
      })
    } finally {
      stage.remove()
      globalThis.ResizeObserver = prevResizeObserver
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    }
  })
})
