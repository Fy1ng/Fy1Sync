import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Notice } from '../app/session'
import { ErrorText } from '../ui/ErrorDetails'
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
    act(() => { vi.advanceTimersByTime(9000) })
    expect(state.session.dismissNotice).toHaveBeenCalledWith(1)
  })
  it('keeps different causes with the same summary separate and displays the latest notices', () => {
    state.notices = [4, 3, 2, 1].map(id => ({ id, kind: 'error', text: '读取失败', at: id, detail: { status: 500 + id } }))
    render(<Toasts />)
    const buttons = screen.getAllByRole('button', { name: '查看原始错误' })
    expect(buttons).toHaveLength(3)
    fireEvent.click(buttons[0]!)
    expect(screen.getByRole('region', { name: '原始错误信息' }).textContent).toContain('504')
  })
  it('scopes fixed toast button sizing to the dismiss button so raw-error toggles keep text width', () => {
    const style = document.createElement('style')
    style.textContent = [
      matchingRules('src/ui/errorDetails.css', selector => selector.includes('.error-details')),
      matchingRules('src/studio/studio.css', selector => selector.includes('.toast')),
    ].join('\n')
    document.head.append(style)
    try {
      state.notices = [{ id: 1, kind: 'error', text: '读取失败', at: 1, detail: { status: 503 } }]
      const { container } = render(
        <div className="studio">
          <Toasts />
          <p className="toast is-error floating-error" role="alert">
            <ErrorText error={{ code: 'fullscreen-unsupported' }} message="无法切换全屏" />
          </p>
        </div>,
      )
      const dismiss = screen.getByRole('button', { name: '关闭提示' })
      const toggles = screen.getAllByRole('button', { name: '查看原始错误' })
      expect(toggles).toHaveLength(2)
      const toastBody = container.querySelector('.toasts .toast > span')!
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
      fireEvent.click(toggles[0]!)
      const copyButton = screen.getByRole('button', { name: '复制错误信息' })
      expect(copyButton).not.toHaveClass('toast-dismiss')
      expect(getComputedStyle(copyButton).width).not.toBe('22px')
      expect(getComputedStyle(copyButton).height).not.toBe('22px')
      const expandedContainerRules = matchingRules('src/studio/studio.css', selector => selector.includes('.toasts:has(.error-details-panel)'))
      expect(expandedContainerRules).toContain('z-index: 45')
      const expandedToastRules = matchingRules('src/studio/studio.css', selector => selector.includes('.studio .toast:has(.error-details-panel)'))
      expect(expandedToastRules).toContain('align-items: flex-start')
    } finally {
      style.remove()
    }
  })
})
