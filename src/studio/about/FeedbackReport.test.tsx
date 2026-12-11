import { Blob as NodeBlob } from 'node:buffer'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { FeedbackContext } from '../../../electron/feedbackContracts'
import { DEFAULT_SETTINGS } from '../../app/settings'
import { FeedbackReport } from './FeedbackReport'

const { exportPlaybackDiagnostics, settings } = vi.hoisted(() => ({
  exportPlaybackDiagnostics: vi.fn(),
  settings: { current: null as unknown },
}))

vi.mock('../../app/SessionContext', () => ({
  useSession: () => ({ exportPlaybackDiagnostics }),
  useSessionSnapshot: () => ({ settings: settings.current }),
}))

const sampleContext: FeedbackContext = {
  schemaVersion: 1,
  generatedAt: 1_700_000_000_000,
  app: {
    version: '0.9.0',
    electron: '44.0.0',
    node: '22.14.0',
    platform: 'win32',
    arch: 'x64',
    osRelease: '10.0.19045',
    packaged: true,
  },
  acquisition: {
    schemaVersion: 1,
    generatedAt: 1_700_000_000_000,
    app: { version: '0.9.0', electron: '44.0.0', node: '22.14.0', platform: 'win32', arch: 'x64', packaged: true },
    tools: {
      status: 'ok',
      items: [{ name: 'ffmpeg', available: true, source: 'bundled', version: '8.1.3' }],
      provider: { available: true, source: 'bundled', version: '1.2.2' },
    },
    login: { youtube: false, douyu: false },
    attempts: [{
      id: 1,
      startedAt: 100,
      endedAt: 110,
      role: 'official',
      operation: 'open',
      status: 'failed',
      droppedEvents: 0,
      events: [{ at: 110, stage: 'complete', status: 'failed', code: 'youtube-hls-missing' }],
    }],
    droppedAttempts: 0,
    limits: { maxAttempts: 20, maxEventsPerAttempt: 64 },
  },
  decoder: { mode: 'auto', directComposition: 'auto', hardwareAccelerationDisabled: false, hardwareAccelerationReason: null },
  network: { domesticRouting: 'direct', mediaRouting: 'platform', systemProxyType: 'direct', hasCustomProxy: false, hasPlatformProxy: false },
  login: { douyu: false, bilibili: true, huya: false, douyin: false, youtube: false, twitch: false },
  log: {
    available: true,
    text: '2026-12-12T00:00:00.000Z [INFO] boot-healthy',
    truncated: false,
    lineCount: 1,
  },
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

function stubBridge(impl?: (method: string, args: unknown) => Promise<unknown>) {
  const invoke = vi.fn(async (method: string, args?: unknown) => {
    if (impl) return impl(method, args)
    if (method === 'getFeedbackContext') return { ok: true, value: structuredClone(sampleContext) }
    if (method === 'openFeedbackIssue') return { ok: true, value: { opened: true, skipped: false, truncated: false } }
    if (method === 'openFeedbackLogFolder') return { ok: true, value: { opened: true, target: 'file' } }
    return { ok: false, code: 'unknown-method', message: method }
  })
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
  return invoke
}

function stubClipboard(writeText = vi.fn().mockResolvedValue(undefined)) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

function stubDownload() {
  vi.stubGlobal('Blob', NodeBlob)
  const create = vi.fn((_blob: Blob) => 'blob:feedback-txt')
  const revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = revoke })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  return { create, revoke, click }
}

beforeEach(() => {
  settings.current = structuredClone(DEFAULT_SETTINGS)
  exportPlaybackDiagnostics.mockReset().mockReturnValue({
    version: 1,
    official: { samples: [], lastStall: null },
    commentary: { samples: [], lastStall: null },
  })
})

afterEach(() => {
  cleanup()
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('FeedbackReport', () => {
  it('loads and previews sanitized report, toggles recent log without redundant IPC, and refreshes cleanly', async () => {
    const invoke = stubBridge()
    render(<FeedbackReport />)

    const preview = await screen.findByLabelText('反馈内容预览')
    expect(preview).toHaveTextContent('Fy1Sync: 0.9.0')
    expect(preview).toHaveTextContent('youtube-hls-missing')
    expect(preview).toHaveTextContent('boot-healthy')
    expect(invoke.mock.calls.filter(([m]) => m === 'getFeedbackContext')).toHaveLength(1)

    const logCheckbox = screen.getByRole('checkbox', { name: '附上最近日志' })
    expect(logCheckbox).toBeChecked()
    fireEvent.click(logCheckbox)
    expect(preview).not.toHaveTextContent('boot-healthy')
    expect(invoke.mock.calls.filter(([m]) => m === 'getFeedbackContext')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(invoke.mock.calls.filter(([m]) => m === 'getFeedbackContext')).toHaveLength(2))
  })

  it('opens GitHub issue with exact preview text and honestly reflects clipboard and truncation outcomes', async () => {
    const writeText = stubClipboard()
    const invoke = stubBridge(async method => {
      if (method === 'getFeedbackContext') return { ok: true, value: structuredClone(sampleContext) }
      if (method === 'openFeedbackIssue') return { ok: true, value: { opened: true, skipped: false, truncated: true, truncationKind: 'log-tail' } }
      return { ok: true, value: {} }
    })
    render(<FeedbackReport />)
    const preview = await screen.findByLabelText('反馈内容预览')
    const previewText = preview.textContent ?? ''

    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 上反馈' }))
    expect(await screen.findByText(/链接中已保留最新部分，完整内容已复制到剪贴板/)).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledExactlyOnceWith(previewText)
    expect(invoke).toHaveBeenCalledWith('openFeedbackIssue', {
      report: previewText,
      version: '0.9.0',
      os: 'Windows 10.0.19045 (x64)',
    })

    // Summary truncation uses accurate summary wording instead of claiming newest log lines were kept.
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { opened: true, skipped: false, truncated: true, truncationKind: 'summary' } }))
    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 上反馈' }))
    expect(await screen.findByText(/链接中仅保留部分摘要，完整内容已复制到剪贴板/)).toBeInTheDocument()

    // Clipboard failure must not falsely claim copied.
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 上反馈' }))
    expect(await screen.findByText(/未能自动复制，请点「复制反馈内容」手动补充/)).toBeInTheDocument()
  })

  it('saves exact preview text as Fy1Sync-feedback.txt and releases object URL on failure', async () => {
    stubBridge()
    const { create, revoke, click } = stubDownload()
    click.mockImplementationOnce(() => { throw new Error('download failed PRIVATE') })
    render(<FeedbackReport />)
    const preview = await screen.findByLabelText('反馈内容预览')
    const previewText = preview.textContent ?? ''

    fireEvent.click(screen.getByRole('button', { name: '保存为文本文件' }))
    expect(await screen.findByText('保存文本文件失败，请重试')).toBeInTheDocument()
    expect(screen.queryByText(/PRIVATE/)).toBeNull()
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:feedback-txt')

    fireEvent.click(screen.getByRole('button', { name: '保存为文本文件' }))
    expect(await screen.findByText('反馈内容已保存为文本文件')).toBeInTheDocument()
    const blob = create.mock.calls[1]![0] as unknown as Blob
    expect(blob.type).toContain('text/plain')
    expect(await blob.text()).toBe(previewText)
    expect(click.mock.instances[1]).toHaveProperty('download', 'Fy1Sync-feedback.txt')
    expect(revoke).toHaveBeenCalledTimes(2)
  })

  it('copies exact preview text and reveals local log file even if context loading failed', async () => {
    const writeText = stubClipboard()
    let failContext = true
    const invoke = stubBridge(async method => {
      if (method === 'getFeedbackContext') {
        return failContext
          ? { ok: false, code: 'unavailable', message: '诊断读取失败' }
          : { ok: true, value: structuredClone(sampleContext) }
      }
      if (method === 'openFeedbackLogFolder') return { ok: true, value: { opened: true, target: 'file' } }
      return { ok: true, value: {} }
    })

    render(<FeedbackReport />)
    expect(await screen.findByText('诊断读取失败')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在 GitHub 上反馈' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '打开日志文件' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '打开日志文件' }))
    expect(await screen.findByText('已在文件管理器中定位本地日志文件')).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith('openFeedbackLogFolder', undefined)

    failContext = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    const preview = await screen.findByLabelText('反馈内容预览')
    fireEvent.click(screen.getByRole('button', { name: '复制反馈内容' }))
    expect(await screen.findByText('反馈内容已复制到剪贴板')).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledExactlyOnceWith(preview.textContent)
  })

  it('guards against duplicate GitHub clicks while pending, handles offline skip and IPC failures, and ignores late mount responses after unmount', async () => {
    const writeText = stubClipboard()
    let finishIssue!: (val: unknown) => void
    const invoke = stubBridge(async method => {
      if (method === 'getFeedbackContext') return { ok: true, value: structuredClone(sampleContext) }
      if (method === 'openFeedbackIssue') return new Promise(resolve => { finishIssue = resolve })
      return { ok: true, value: {} }
    })

    const view = render(<FeedbackReport />)
    await screen.findByLabelText('反馈内容预览')

    const githubBtn = screen.getByRole('button', { name: '在 GitHub 上反馈' })
    fireEvent.click(githubBtn)
    fireEvent.click(githubBtn)
    await waitFor(() => expect(invoke.mock.calls.filter(([m]) => m === 'openFeedbackIssue')).toHaveLength(1))
    expect(screen.getByRole('button', { name: '正在打开…' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: '附上最近日志' })).toBeDisabled()

    await act(async () => {
      finishIssue({ ok: true, value: { opened: false, skipped: true, truncated: false } })
    })
    expect(await screen.findByText(/当前为离线模式，反馈链接已就绪，完整内容已复制到剪贴板/)).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledTimes(1)

    // IPC failure preserves clipboard fallback guidance when copy succeeded.
    invoke.mockImplementationOnce(async () => ({ ok: false, code: 'unavailable', message: '无法打开浏览器' }))
    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 上反馈' }))
    expect(await screen.findByText('无法打开浏览器')).toBeInTheDocument()
    expect(screen.getByText(/完整内容已复制到剪贴板，可手动前往 GitHub 提交/)).toBeInTheDocument()

    view.unmount()

    // Unmounting while initial getFeedbackContext is pending settles cleanly without calling exportPlaybackDiagnostics.
    let resolveLate!: (val: unknown) => void
    stubBridge(async method => {
      if (method === 'getFeedbackContext') return new Promise(resolve => { resolveLate = resolve })
      return { ok: true, value: {} }
    })
    exportPlaybackDiagnostics.mockClear()
    const lateView = render(<FeedbackReport />)
    lateView.unmount()
    await act(async () => {
      resolveLate({ ok: true, value: structuredClone(sampleContext) })
    })
    expect(exportPlaybackDiagnostics).not.toHaveBeenCalled()
  })

  it.each([
    ['empty object', {}],
    ['non-string app.version', { ...sampleContext, app: { ...sampleContext.app, version: 123 } }],
  ])('handles malformed getFeedbackContext payload (%s) gracefully without crashing', async (_label, payload) => {
    stubBridge(async method => (method === 'getFeedbackContext' ? { ok: true, value: payload } : { ok: true, value: {} }))
    render(<FeedbackReport />)
    expect(await screen.findByText('诊断内容格式异常，请重试')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在 GitHub 上反馈' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '打开日志文件' })).toBeEnabled()
  })
})
