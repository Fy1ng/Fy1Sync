import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Notice } from '../app/session'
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
})
