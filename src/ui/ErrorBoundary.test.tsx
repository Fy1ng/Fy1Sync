import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { ErrorBoundary } from './ErrorBoundary'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('names the preference reset action that is available in the crash screen', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  function Broken(): never { throw new Error('test render failure') }
  try {
    render(<ErrorBoundary><Broken /></ErrorBoundary>)
    const crash = screen.getByRole('alert')
    const reset = within(crash).getByRole('button', { name: '清除偏好并刷新' })
    expect(crash).toHaveTextContent(`点击「${reset.textContent}」`)
    expect(crash).not.toHaveTextContent('在设置里清除')
  } finally { log.mockRestore() }
})

it('submits a scrubbed crash report directly to GitHub from the crash fallback screen', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const invoke = vi.fn(async () => ({ ok: true as const, value: { opened: true, skipped: false, truncated: false } }))
  vi.stubGlobal('streamSyncer', {
    platform: 'win32',
    invoke: invoke as unknown as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
  function Broken(): never {
    throw new Error('Render crash at D:\\Secret\\page.tsx https://evil.test/live/KEY.m3u8')
  }
  try {
    render(<ErrorBoundary><Broken /></ErrorBoundary>)
    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 上反馈' }))
    expect(await screen.findByText(/已打开 GitHub 反馈页，脱敏崩溃信息也已复制到剪贴板/)).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith('openFeedbackIssue', {
      report: expect.stringContaining('渲染界面异常崩溃'),
    })
    const sentReport = ((invoke.mock.calls[0] as unknown[])[1] as { report: string }).report
    expect(sentReport).not.toMatch(/Secret|page\.tsx|evil\.test|KEY\.m3u8/)
  } finally { log.mockRestore() }
})
