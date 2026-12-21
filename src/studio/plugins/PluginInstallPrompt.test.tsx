import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { PluginPackagePreview, PluginSummary } from '../../../packages/plugin-sdk'
import { pluginHost } from '../../plugins/pluginHost'
import { PluginInstallPrompt } from './PluginInstallPrompt'

let pending: PluginPackagePreview | null = null
let featureListener: ((ev: { topic: string; data: unknown }) => void) | null = null
let invoke: ReturnType<typeof vi.fn>

const validPreview = (patch: Partial<PluginPackagePreview> = {}): PluginPackagePreview => ({
  requestId: 'req-1',
  filePath: 'C:\\Downloads\\douyu-ex-pilot.fy',
  fileName: 'douyu-ex-pilot.fy',
  fileSize: 168_375,
  valid: true,
  manifest: {
    id: 'fy1.douyu-ex-pilot',
    name: 'DouyuEx 斗鱼增强',
    version: '0.1.0',
    description: '斗鱼一键签到与粉丝牌续牌',
    author: 'Fy1Sync',
    license: 'MIT',
    hasBackend: true,
    hasFrontend: true,
  },
  ...patch,
})

const installedPlugin: PluginSummary = {
  id: 'fy1.douyu-ex-pilot',
  name: 'DouyuEx 斗鱼增强',
  version: '0.1.0',
  source: 'installed',
  sourcePath: 'C:\\data\\plugins\\installed\\fy1.douyu-ex-pilot',
  enabled: true,
  status: 'enabled',
  generation: 1,
  hasBackend: true,
  hasFrontend: true,
  styles: ['styles.css'],
  installedAt: 1,
  updatedAt: 1,
}

beforeEach(() => {
  pluginHost.resetForTest()
  pending = null
  featureListener = null
  invoke = vi.fn(async (method: string) => {
    if (method === 'getPendingPluginInstall') return { ok: true, value: pending }
    if (method === 'dismissPendingPluginInstall') {
      pending = null
      return { ok: true, value: { cleared: true } }
    }
    if (method === 'confirmPendingPluginInstall') {
      pending = null
      return { ok: true, value: { status: 'installed', plugin: installedPlugin } }
    }
    return { ok: true, value: null }
  })
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeDouyuAccounts: () => () => {},
    subscribeDouyuTasks: () => () => {},
    subscribeFeatures: (listener) => {
      featureListener = listener as (ev: { topic: string; data: unknown }) => void
      return () => {}
    },
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  vi.unstubAllGlobals()
})

describe('PluginInstallPrompt', () => {
  it('displays .fy preview on arrival and installs cleanly on confirmation', async () => {
    const onInstalled = vi.fn()
    pending = validPreview()
    render(<PluginInstallPrompt onInstalled={onInstalled} />)

    const dialog = await screen.findByRole('dialog', { name: '安装插件' })
    expect(dialog).toHaveTextContent('DouyuEx 斗鱼增强')
    expect(dialog).toHaveTextContent('douyu-ex-pilot.fy')
    expect(dialog).toHaveTextContent('MIT')

    fireEvent.click(screen.getByRole('button', { name: '确认安装' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('confirmPendingPluginInstall', { requestId: 'req-1' })
      expect(onInstalled).toHaveBeenCalledWith(installedPlugin, false)
    })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '安装插件' })).toBeNull())
  })

  it('shows update indicator for already-installed plugins and supports cancel dismissal', async () => {
    render(<PluginInstallPrompt />)
    pending = validPreview({
      requestId: 'req-2',
      existing: { version: '0.0.9', source: 'installed', enabled: true },
    })
    featureListener?.({ topic: 'plugin-install-prompt', data: { revision: 1, requestId: 'req-2' } })

    const dialog = await screen.findByRole('dialog', { name: '更新插件' })
    expect(dialog).toHaveTextContent('将覆盖 v0.0.9')
    expect(screen.getByRole('button', { name: '确认更新' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('dismissPendingPluginInstall', { requestId: 'req-2' })
    })
    expect(screen.queryByRole('dialog', { name: '更新插件' })).toBeNull()
  })

  it('shows clear error dialog when an invalid .fy file is opened', async () => {
    pending = {
      requestId: 'req-bad',
      filePath: 'C:\\Downloads\\broken.fy',
      fileName: 'broken.fy',
      fileSize: 64,
      valid: false,
      error: '插件包不是有效的 .fy / ZIP 归档',
    }
    render(<PluginInstallPrompt />)

    const dialog = await screen.findByRole('dialog', { name: '无法打开插件包' })
    expect(dialog).toHaveTextContent('插件包不是有效的 .fy / ZIP 归档')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('dismissPendingPluginInstall', { requestId: 'req-bad' })
    })
  })

  it('remounts Sheet without preserving Confirm focus and shows queued next package after confirm', async () => {
    const secondPreview = validPreview({
      requestId: 'req-next',
      fileName: 'second-plugin.fy',
      filePath: 'C:\\Downloads\\second-plugin.fy',
      manifest: {
        id: 'fy1.second',
        name: '第二个插件',
        version: '2.0.0',
        hasBackend: false,
        hasFrontend: true,
      },
    })
    pending = validPreview({ requestId: 'req-first' })
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getPendingPluginInstall') return { ok: true, value: pending }
      if (method === 'confirmPendingPluginInstall') {
        pending = secondPreview
        featureListener?.({ topic: 'plugin-install-prompt', data: { revision: 2, requestId: 'req-next' } })
        return { ok: true, value: { status: 'installed', plugin: installedPlugin } }
      }
      return { ok: true, value: { cleared: true } }
    })

    render(<PluginInstallPrompt />)
    await screen.findByRole('dialog', { name: '安装插件' })
    const firstConfirmBtn = screen.getByRole('button', { name: '确认安装' })
    firstConfirmBtn.focus()
    expect(document.activeElement).toBe(firstConfirmBtn)

    fireEvent.click(firstConfirmBtn)
    await waitFor(() => {
      const nextDialog = screen.getByRole('dialog', { name: '安装插件' })
      expect(nextDialog).toHaveTextContent('第二个插件')
      expect(nextDialog).toHaveTextContent('second-plugin.fy')
    })
    const secondConfirmBtn = screen.getByRole('button', { name: '确认安装' })
    expect(secondConfirmBtn).not.toBe(firstConfirmBtn)
    expect(document.activeElement).not.toBe(secondConfirmBtn)
  })

  it('shows full-window drop guidance on file drag, ignores non-file drags, and opens self-drawn confirmation modal on .fy drop', async () => {
    const onDropError = vi.fn()
    const onDropNotice = vi.fn()
    const filePathMap = new WeakMap<File, string>()
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'getPendingPluginInstall') return { ok: true, value: pending }
      if (method === 'openPluginPackagePrompt') {
        const filePath = (args as { filePath?: string } | null)?.filePath ?? ''
        pending = validPreview({
          requestId: 'req-drop-1',
          filePath,
          fileName: 'douyu-ex-pilot.fy',
        })
        return { ok: true, value: { status: 'opened' } }
      }
      return { ok: true, value: null }
    })
    vi.stubGlobal('streamSyncer', {
      invoke: invoke as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
      subscribeFeatures: (listener) => {
        featureListener = listener as (ev: { topic: string; data: unknown }) => void
        return () => {}
      },
      getFilePath: (file: File) => filePathMap.get(file) ?? null,
    } satisfies StreamSyncerBridge)

    render(<PluginInstallPrompt onDropError={onDropError} onDropNotice={onDropNotice} />)

    // 1. Internal non-file drag (e.g. text/plain) must NOT show drop guidance.
    const textDrag = new Event('dragenter', { bubbles: true, cancelable: true })
    Object.defineProperty(textDrag, 'dataTransfer', { value: { types: ['text/plain'], items: [] } })
    window.dispatchEvent(textDrag)
    expect(screen.queryByText('松开即可导入插件包')).toBeNull()

    // 2. External file drag shows guidance, survives child element crossings, and hides cleanly on leave.
    const enter1 = new Event('dragenter', { bubbles: true, cancelable: true })
    Object.defineProperty(enter1, 'dataTransfer', { value: { types: ['Files'], items: [{ kind: 'file' }] } })
    window.dispatchEvent(enter1)
    expect(await screen.findByText('松开即可导入插件包')).toBeInTheDocument()

    const enter2 = new Event('dragenter', { bubbles: true, cancelable: true })
    Object.defineProperty(enter2, 'dataTransfer', { value: { types: ['Files'], items: [{ kind: 'file' }] } })
    window.dispatchEvent(enter2)

    const leaveChild = new Event('dragleave', { bubbles: true, cancelable: true })
    Object.defineProperty(leaveChild, 'relatedTarget', { value: document.body })
    window.dispatchEvent(leaveChild)
    expect(screen.getByText('松开即可导入插件包')).toBeInTheDocument()

    const leaveWindow = new Event('dragleave', { bubbles: true, cancelable: true })
    Object.defineProperty(leaveWindow, 'relatedTarget', { value: null })
    window.dispatchEvent(leaveWindow)
    await waitFor(() => expect(screen.queryByText('松开即可导入插件包')).toBeNull())

    // 3. Dropping an unsupported file reports an error and never calls openPluginPackagePrompt.
    const txtFile = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    filePathMap.set(txtFile, 'C:\\Downloads\\notes.txt')
    const badDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(badDrop, 'dataTransfer', { value: { types: ['Files'], files: [txtFile] } })
    window.dispatchEvent(badDrop)
    expect(onDropError).toHaveBeenCalledWith('仅支持拖入 .fy 或 .zip 格式的插件包')
    expect(invoke).not.toHaveBeenCalledWith('openPluginPackagePrompt', expect.anything())

    // 4. Dropping a `.fy` file calls openPluginPackagePrompt and opens the Fy1Sync confirmation modal.
    const fyFile = new File(['zip'], 'douyu-ex-pilot.fy', { type: 'application/octet-stream' })
    filePathMap.set(fyFile, 'C:\\Downloads\\douyu-ex-pilot.fy')
    const goodDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(goodDrop, 'dataTransfer', { value: { types: ['Files'], files: [fyFile] } })
    window.dispatchEvent(goodDrop)

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('openPluginPackagePrompt', { filePath: 'C:\\Downloads\\douyu-ex-pilot.fy' })
    })
    const dialog = await screen.findByRole('dialog', { name: '安装插件' })
    expect(dialog).toHaveTextContent('DouyuEx 斗鱼增强')
    expect(dialog).toHaveTextContent('douyu-ex-pilot.fy')
  })

  it('preserves case-sensitive paths on non-Windows and reports partial unresolved or truncated multi-file drops', async () => {
    const onDropError = vi.fn()
    const filePathMap = new WeakMap<File, string>()
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getPendingPluginInstall') return { ok: true, value: null }
      if (method === 'openPluginPackagePrompt') return { ok: true, value: { status: 'queued' } }
      return { ok: true, value: null }
    })
    vi.stubGlobal('streamSyncer', {
      platform: 'linux',
      invoke: invoke as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
      subscribeFeatures: () => () => {},
      getFilePath: (file: File) => filePathMap.get(file) ?? null,
    } satisfies StreamSyncerBridge)

    render(<PluginInstallPrompt onDropError={onDropError} />)

    const files: File[] = []
    const upper = new File(['a'], 'A.fy', { type: 'application/octet-stream' })
    const lower = new File(['b'], 'a.fy', { type: 'application/octet-stream' })
    filePathMap.set(upper, '/tmp/A.fy')
    filePathMap.set(lower, '/tmp/a.fy')
    files.push(upper, lower)

    // One archive whose local path cannot be resolved.
    files.push(new File(['u'], 'virtual.fy', { type: 'application/octet-stream' }))

    // Add 15 more distinct valid archives (total 17 distinct -> 16 processed + 1 truncated).
    for (let i = 0; i < 15; i += 1) {
      const f = new File([String(i)], `extra-${i}.fy`, { type: 'application/octet-stream' })
      filePathMap.set(f, `/tmp/extra-${i}.fy`)
      files.push(f)
    }

    const multiDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(multiDrop, 'dataTransfer', { value: { types: ['Files'], files } })
    window.dispatchEvent(multiDrop)

    await waitFor(() => {
      const promptCalls = invoke.mock.calls.filter(([method]) => method === 'openPluginPackagePrompt')
      expect(promptCalls).toHaveLength(16)
      expect(promptCalls.slice(0, 2).map(([, args]) => (args as { filePath: string }).filePath)).toEqual([
        '/tmp/A.fy',
        '/tmp/a.fy',
      ])
    })
    expect(onDropError).toHaveBeenCalledWith('有 1 个插件包无法获取本地路径，已跳过')
    expect(onDropError).toHaveBeenCalledWith('单次最多处理 16 个插件包，其余 1 个已跳过')
  })

  it('ignores malformed or empty catch-all payloads from getPendingPluginInstall without opening a modal', async () => {
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getPendingPluginInstall') return { ok: true, value: {} }
      return { ok: true, value: null }
    })
    render(<PluginInstallPrompt />)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('getPendingPluginInstall', undefined))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
