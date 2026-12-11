import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { FeatureEvent } from '../../../electron/featureContracts'
import type { OnlineUpdateItemState, OnlineUpdateState } from '../../../electron/onlineUpdateContracts'
import type { ApiResult } from '../../app/apiClient'
import { AppUpdateSettings, StartupUpdatePrompt } from './AppUpdate'
import { extractPrimaryReleaseNotes } from './releaseNotes'

const empty: OnlineUpdateItemState = {
  phase: 'unavailable', mode: 'full', fallbackReason: null, version: null, notes: null, downloadedBytes: 0, totalBytes: null,
  message: '尚未读取签名清单.',
}
const base: OnlineUpdateState = {
  phase: 'idle', source: 'gitcode', availableSources: ['gitcode', 'github'], currentAppVersion: '0.2.0',
  checkedAt: null, application: empty, message: '手动检查签名更新.',
}
const available: OnlineUpdateState = {
  ...base, checkedAt: Date.UTC(2026, 10, 1),
  application: { ...empty, phase: 'available', version: '0.3.0', totalBytes: 20_971_520,
    notes: '完整应用更新内容\n<script>not executable</script>', message: '有可用完整应用更新.' },
}
const success = <T,>(value: T): ApiResult<T> => ({ ok: true, value })
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const invoke = vi.fn<(method: string, args: unknown) => Promise<unknown>>()
const listeners = new Set<(event: FeatureEvent) => void>()
const handlers = new Map<string, (args: unknown) => unknown>()
let current: OnlineUpdateState

function publish(state: OnlineUpdateState) {
  current = state
  act(() => { for (const listener of listeners) listener({ topic: 'online-update', data: state }) })
}
const calls = (method: string) => invoke.mock.calls.filter(call => call[0] === method)
const update = () => within(screen.getByRole('region', { name: '应用更新' }))

beforeEach(() => {
  current = structuredClone(base)
  handlers.clear()
  listeners.clear()
  invoke.mockReset()
  invoke.mockImplementation(async (method, args) => {
    if (handlers.has(method)) return handlers.get(method)!(args)
    switch (method) {
      case 'getOnlineUpdateState':
      case 'checkOnlineUpdate':
      case 'cancelOnlineUpdate': return success(structuredClone(current))
      case 'setOnlineUpdateSource':
        current = { ...current, source: (args as { source: 'github' | 'gitcode' }).source }
        return success(structuredClone(current))
      case 'downloadOnlineUpdate': {
        current = { ...current, application: { ...current.application, phase: 'ready', message: '下载已完成.' } }
        return success(structuredClone(current))
      }
      case 'applyOnlineUpdate': return success({ accepted: false })
      default: return { ok: false, code: 'unknown-method', message: method }
    }
  })
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'],
    subscribeFeatures(listener: (event: FeatureEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('signed online update settings', () => {
  it.each(['available', 'ready', 'downloading', 'error'] as const)('offers one application action for phase %s', async applicationPhase => {
    current = { ...available, application: { ...available.application, phase: applicationPhase } }
    render(<AppUpdateSettings />)
    const expectedLabel = applicationPhase === 'ready' ? '退出并安装' : '更新到 0.3.0'
    const action = await screen.findByRole('button', { name: expectedLabel })
    expect(update().getAllByRole('button', { name: /^(?:更新到 |退出并安装|重启并更新)/ })).toHaveLength(1)
    expect(screen.queryByText('已是最新版本')).toBeNull()
    if (applicationPhase === 'downloading') {
      expect(action).toBeDisabled()
      expect(screen.getByRole('button', { name: '取消下载' })).toBeEnabled()
    } else {
      const method = applicationPhase === 'ready' ? 'applyOnlineUpdate' : 'downloadOnlineUpdate'
      fireEvent.click(action)
      await waitFor(() => expect(calls(method)).toEqual([[method, { kind: 'application' }]]))
    }
  })

  it('reports the latest version once when application is current', async () => {
    current = { ...available, application: { ...available.application, phase: 'current' } }
    render(<AppUpdateSettings />)
    await screen.findByText('已是最新版本')
    expect(screen.getAllByText('已是最新版本')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^更新到 / })).toBeNull()
  })

  it('does not call an incompatible application update current', async () => {
    current = {
      ...available, source: 'gitcode',
      application: { ...available.application, phase: 'incompatible', message: '此来源没有安装包，请尝试其他来源' },
    }
    render(<AppUpdateSettings />)
    await screen.findByText('在线更新不适用于当前应用')
    expect(screen.getByText('此来源没有安装包，请尝试其他来源')).toBeInTheDocument()
    expect(screen.queryByText('已是最新版本')).toBeNull()
    expect(screen.queryByRole('button', { name: /^更新到 / })).toBeNull()
    expect(screen.getByRole('link', { name: '从发布页下载完整应用' })).toHaveAttribute('href', 'https://gitcode.com/Fy1ng/Fy1Sync/releases')
  })

  it('preserves a download or verification failure and retries the application update', async () => {
    current = structuredClone(available)
    handlers.set('downloadOnlineUpdate', () => {
      current = { ...available, phase: 'error', message: '更新下载或校验失败，请重试', errorDetail: { code: 'hash-mismatch', expectedBytes: 20_971_520 } }
      return success(current)
    })
    render(<AppUpdateSettings />)
    fireEvent.click(await screen.findByRole('button', { name: '更新到 0.3.0' }))
    const failure = await screen.findByText('更新下载或校验失败，请重试')
    fireEvent.click(within(failure).getByRole('button', { name: '查看原始错误' }))
    expect(within(failure).getByRole('region', { name: '原始错误信息' })).toHaveTextContent('hash-mismatch')
    expect(screen.queryByText('已是最新版本')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '更新到 0.3.0' }))
    await waitFor(() => expect(calls('downloadOnlineUpdate')).toEqual([
      ['downloadOnlineUpdate', { kind: 'application' }], ['downloadOnlineUpdate', { kind: 'application' }],
    ]))
  })

  it('renders application channel error details and manual release page link when overall phase is idle', async () => {
    const failedApplication = { ...empty, phase: 'error' as const, message: '完整更新校验失败', errorDetail: { code: 'application-signature', exitCode: 2 } }
    current = { ...base, source: 'gitcode', application: failedApplication }
    render(<AppUpdateSettings />)
    const applicationError = within(await screen.findByText('完整应用更新失败：完整更新校验失败'))
    fireEvent.click(applicationError.getByRole('button', { name: '查看原始错误' }))
    expect(applicationError.getByRole('region', { name: '原始错误信息' })).toHaveTextContent('application-signature')
    expect(update().queryByRole('button', { name: /^更新到 / })).toBeNull()
    expect(update().getByRole('link', { name: '从发布页下载完整应用' })).toHaveAttribute('href', 'https://gitcode.com/Fy1ng/Fy1Sync/releases')
  })

  it('retains failed update response fields while rereading state and exposes them beside the error', async () => {
    handlers.set('checkOnlineUpdate', () => ({ ok: false, code: 'signature-invalid', message: '更新校验失败', detail: { manifestRevision: 7, stderr: 'invalid signature', exitCode: 2 } }))
    render(<AppUpdateSettings />)
    const check = screen.getByRole('button', { name: '检查更新' })
    await waitFor(() => expect(check).toBeEnabled())
    fireEvent.click(check)
    const alert = await screen.findByRole('alert')
    fireEvent.click(within(alert).getByRole('button', { name: '查看原始错误' }))
    const original = within(alert).getByRole('region', { name: '原始错误信息' })
    expect(original).toHaveTextContent('signature-invalid')
    expect(original).toHaveTextContent('manifestRevision')
    expect(original).toHaveTextContent('invalid signature')
    expect(original).toHaveTextContent('exitCode')
    expect(calls('getOnlineUpdateState')).toHaveLength(2)
  })

  it('reads local state on mount without checking, downloading or installing', async () => {
    const initial = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('getOnlineUpdateState', () => initial.promise)
    render(<AppUpdateSettings />)
    const select = screen.getByRole('combobox', { name: '更新来源' })
    expect(select).toHaveValue('gitcode')
    expect(Array.from(select.querySelectorAll('option')).map(option => option.value)).toEqual(['gitcode', 'github'])
    await act(async () => initial.resolve(success(structuredClone(base))))
    expect(await screen.findByText('0.2.0')).toBeInTheDocument()
    expect(screen.queryByText('通信接口版本')).toBeNull()
    expect(screen.queryByRole('button', { name: '回退界面' })).toBeNull()
    expect(select).toHaveValue('gitcode')
    expect(screen.getByRole('button', { name: '检查更新' })).toBeEnabled()
    expect(invoke).toHaveBeenCalledExactlyOnceWith('getOnlineUpdateState', undefined)
    expect(screen.queryByRole('button', { name: /^更新到 / })).toBeNull()
    expect(screen.getByText('尚未检查更新')).toBeInTheDocument()
  })

  it('saves only the selected source and locks duplicate changes until it is saved', async () => {
    const saved = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('setOnlineUpdateSource', () => saved.promise)
    render(<AppUpdateSettings />)
    const select = await screen.findByRole('combobox', { name: '更新来源' })
    await waitFor(() => expect(select).toBeEnabled())
    fireEvent.change(select, { target: { value: 'github' } })
    fireEvent.change(select, { target: { value: 'github' } })
    expect(select).toBeDisabled()
    expect(select).toHaveValue('gitcode')
    expect(calls('setOnlineUpdateSource')).toEqual([['setOnlineUpdateSource', { source: 'github' }]])
    await act(async () => saved.resolve(success({ ...base, source: 'github' })))
    expect(select).toHaveValue('github')
    expect(select).toBeEnabled()
    expect(calls('checkOnlineUpdate')).toHaveLength(0)
    expect(calls('downloadOnlineUpdate')).toHaveLength(0)
  })

  it('checks manually, prevents a second check and displays text-only release notes', async () => {
    const checked = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('checkOnlineUpdate', () => checked.promise)
    render(<AppUpdateSettings />)
    await screen.findByText('0.2.0')
    const button = screen.getByRole('button', { name: '检查更新' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: '正在检查…' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: '更新来源' })).toBeDisabled()
    expect(calls('checkOnlineUpdate')).toHaveLength(1)
    await act(async () => checked.resolve(success(available)))
    expect(update().getAllByRole('button', { name: /^更新到 / })).toHaveLength(1)
    expect(update().getByRole('button', { name: '更新到 0.3.0' })).toBeEnabled()
    expect(update().getByText('下载后需退出应用并打开安装向导')).toBeInTheDocument()
    fireEvent.click(update().getByText('更新说明'))
    expect(update().getByText(/<script>not executable<\/script>/)).toHaveTextContent('完整应用更新内容')
    expect(document.querySelector('script')).toBeNull()
    expect(calls('downloadOnlineUpdate')).toHaveLength(0)
  })

  it('does not apply a downloaded application update without another click', async () => {
    current = structuredClone(available)
    render(<AppUpdateSettings />)
    fireEvent.click(await screen.findByRole('button', { name: '更新到 0.3.0' }))
    await screen.findByText('已下载并校验')
    const apply = screen.getByRole('button', { name: '退出并安装' })
    expect(screen.getByText('将结束播放、退出应用并打开安装向导')).toBeInTheDocument()
    expect(calls('downloadOnlineUpdate')).toEqual([['downloadOnlineUpdate', { kind: 'application' }]])
    expect(calls('applyOnlineUpdate')).toHaveLength(0)
    fireEvent.click(apply)
    await screen.findByText('操作已取消')
    expect(calls('applyOnlineUpdate')).toEqual([['applyOnlineUpdate', { kind: 'application' }]])
    expect(apply).toBeEnabled()
  })

  it('keeps cancellation available during a pending download and ignores the old download response', async () => {
    current = structuredClone(available)
    const download = deferred<ApiResult<OnlineUpdateState>>()
    const cancelled = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('downloadOnlineUpdate', () => download.promise)
    handlers.set('cancelOnlineUpdate', () => cancelled.promise)
    render(<AppUpdateSettings />)
    fireEvent.click(await screen.findByRole('button', { name: '更新到 0.3.0' }))
    const progress: OnlineUpdateState = {
      ...available,
      application: { ...available.application, phase: 'downloading', downloadedBytes: 10_485_760, message: '正在下载安装包.' },
    }
    publish(progress)
    expect(update().getByRole('progressbar', { name: '更新下载进度' })).toHaveAttribute('value', '50')
    expect(update().getByText('10.0 MB / 20.0 MB')).toBeInTheDocument()
    expect(update().getByRole('button', { name: '更新到 0.3.0' })).toBeDisabled()
    const cancel = screen.getByRole('button', { name: '取消下载' })
    expect(cancel.parentElement).toBe(screen.getByRole('progressbar').parentElement)
    expect(cancel).toBeEnabled()
    fireEvent.click(cancel)
    fireEvent.click(cancel)
    expect(calls('cancelOnlineUpdate')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '正在取消…' })).toBeDisabled()
    await act(async () => cancelled.resolve(success(available)))
    await act(async () => download.resolve(success(progress)))
    expect(update().getByRole('button', { name: '更新到 0.3.0' })).toBeEnabled()
    expect(screen.getByText('已取消下载')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(calls('applyOnlineUpdate')).toHaveLength(0)
  })

  it('shows an existing download after reopening and can cancel it without a local download request', async () => {
    current = { ...available, application: { ...available.application, phase: 'downloading', downloadedBytes: 4_194_304 } }
    render(<AppUpdateSettings />)
    const button = await screen.findByRole('button', { name: '取消下载' })
    expect(button).toBeEnabled()
    expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: '更新来源' })).toBeDisabled()
    expect(update().getByText('4.0 MB / 20.0 MB')).toBeInTheDocument()
    fireEvent.click(button)
    await waitFor(() => expect(calls('cancelOnlineUpdate')).toHaveLength(1))
    expect(calls('downloadOnlineUpdate')).toHaveLength(0)
  })

  it('shows a completed download instead of reporting cancellation after verification finished', async () => {
    current = { ...available, application: { ...available.application, phase: 'downloading' } }
    handlers.set('cancelOnlineUpdate', () => success({ ...available, application: { ...available.application, phase: 'ready' } }))
    render(<AppUpdateSettings />)
    fireEvent.click(await screen.findByRole('button', { name: '取消下载' }))
    expect(await screen.findByText('已下载并校验')).toBeInTheDocument()
    expect(screen.queryByText('已取消下载')).toBeNull()
  })

  it('allows retrying cancellation when the first cancel request fails', async () => {
    current = { ...available, application: { ...available.application, phase: 'downloading' } }
    handlers.set('cancelOnlineUpdate', () => ({ ok: false, code: 'fixture', message: '取消请求未完成.' }))
    render(<AppUpdateSettings />)
    fireEvent.click(await screen.findByRole('button', { name: '取消下载' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('取消请求未完成.')
    await waitFor(() => expect(screen.getByRole('button', { name: '取消下载' })).toBeEnabled())
    handlers.set('cancelOnlineUpdate', () => success(available))
    fireEvent.click(screen.getByRole('button', { name: '取消下载' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '取消下载' })).toBeNull())
    expect(update().getByRole('button', { name: '更新到 0.3.0' })).toBeEnabled()
    expect(calls('cancelOnlineUpdate')).toHaveLength(2)
  })

  it('exposes the release page link when an update check fails (e.g. unpublished 404) and hides it while rechecking', async () => {
    current = {
      ...base,
      phase: 'error',
      message: '所选来源尚未发布在线更新清单。已保留原版本，可切换来源或前往发布页下载安装包。',
      errorDetail: { status: 404, statusText: 'Not Found' },
    }
    render(<AppUpdateSettings />)
    expect(await screen.findByRole('link', { name: '从发布页下载完整应用' })).toHaveAttribute('href', 'https://gitcode.com/Fy1ng/Fy1Sync/releases')
    const checked = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('checkOnlineUpdate', () => checked.promise)
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
    expect(screen.queryByRole('link', { name: '从发布页下载完整应用' })).toBeNull()
    await act(async () => checked.resolve(success({ ...current, source: 'github' })))
    expect(screen.getByRole('link', { name: '从发布页下载完整应用' })).toHaveAttribute('href', 'https://github.com/Fy1ng/Fy1Sync/releases')
  })

  it('does not invent usable sources for an unconfigured build', async () => {
    current = { ...base, phase: 'unconfigured', availableSources: [] }
    render(<AppUpdateSettings />)
    expect(await screen.findByText('此版本不支持在线更新')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: '更新来源' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /^更新到 / })).toBeNull()
    expect(screen.getByRole('link', { name: '从发布页下载完整应用' })).toHaveAttribute('href', 'https://gitcode.com/Fy1ng/Fy1Sync/releases')
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('ignores a late initial snapshot after a newer main-process event', async () => {
    const initial = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('getOnlineUpdateState', () => initial.promise)
    render(<AppUpdateSettings />)
    publish({ ...available, source: 'github' })
    expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('github')
    await act(async () => initial.resolve(success(base)))
    expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('github')
    expect(update().getByRole('button', { name: '更新到 0.3.0' })).toBeEnabled()
  })

  it('does not overwrite a newer pushed state with an older operation result', async () => {
    const checked = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('checkOnlineUpdate', () => checked.promise)
    render(<AppUpdateSettings />)
    await screen.findByText('0.2.0')
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
    publish({ ...available, application: { ...available.application, phase: 'ready' } })
    await act(async () => checked.resolve(success(base)))
    expect(update().getByRole('button', { name: '退出并安装' })).toBeEnabled()
    expect(screen.getByText('已下载并校验')).toBeInTheDocument()
    expect(calls('applyOnlineUpdate')).toHaveLength(0)
  })

  it('rereads state after a transport failure without losing a ready installer or switching sources', async () => {
    current = { ...available, source: 'gitcode', application: { ...available.application, phase: 'ready' } }
    handlers.set('checkOnlineUpdate', () => { throw new Error('Offline fixture transport error') })
    render(<AppUpdateSettings />)
    const check = await screen.findByRole('button', { name: '检查更新' })
    await waitFor(() => expect(check).toBeEnabled())
    fireEvent.click(check)
    await screen.findByRole('alert')
    await waitFor(() => expect(calls('getOnlineUpdateState')).toHaveLength(2))
    expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('gitcode')
    expect(update().getByRole('button', { name: '退出并安装' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '检查更新' })).toBeEnabled()
    expect(calls('setOnlineUpdateSource')).toHaveLength(0)
  })

  it('allows a local status retry when the initial read fails', async () => {
    handlers.set('getOnlineUpdateState', () => ({ ok: false, code: 'fixture', message: '无法读取更新状态.' }))
    render(<AppUpdateSettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取更新状态.')
    handlers.delete('getOnlineUpdateState')
    fireEvent.click(screen.getByRole('button', { name: '重新读取状态' }))
    expect(await screen.findByText('0.2.0')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(calls('getOnlineUpdateState')).toHaveLength(2)
    expect(calls('checkOnlineUpdate')).toHaveLength(0)
  })

  it('recovers from a failed source save using main state and leaves refresh manual', async () => {
    handlers.set('setOnlineUpdateSource', () => ({ ok: false, code: 'save-failed', message: '来源未能保存.' }))
    render(<AppUpdateSettings />)
    await screen.findByText('0.2.0')
    fireEvent.change(screen.getByRole('combobox', { name: '更新来源' }), { target: { value: 'github' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('来源未能保存.')
    await waitFor(() => expect(screen.getByRole('combobox', { name: '更新来源' })).toBeEnabled())
    expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('gitcode')
    expect(calls('checkOnlineUpdate')).toHaveLength(0)
    expect(calls('downloadOnlineUpdate')).toHaveLength(0)
  })

  it('ignores a previous StrictMode mount response and unsubscribes on unmount', async () => {
    const oldRead = deferred<ApiResult<OnlineUpdateState>>()
    let reads = 0
    handlers.set('getOnlineUpdateState', () => ++reads === 1 ? oldRead.promise : success({ ...available, source: 'github' }))
    const view = render(<StrictMode><AppUpdateSettings /></StrictMode>)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('github'))
    expect(listeners.size).toBe(1)
    await act(async () => oldRead.resolve(success(base)))
    expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('github')
    view.unmount()
    expect(listeners.size).toBe(0)
  })

  it('prevents duplicate installation while native confirmation is open', async () => {
    current = { ...available, application: { ...available.application, phase: 'ready' } }
    const confirmation = deferred<ApiResult<{ accepted: boolean }>>()
    handlers.set('applyOnlineUpdate', () => confirmation.promise)
    render(<AppUpdateSettings />)
    const button = await screen.findByRole('button', { name: '退出并安装' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(button).toBeDisabled()
    expect(update().getAllByRole('button', { name: /^(?:更新到 |退出并安装|重启并更新)/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled()
    expect(calls('applyOnlineUpdate')).toHaveLength(1)
    await act(async () => confirmation.resolve(success({ accepted: true })))
    expect(screen.queryByText('操作已取消')).toBeNull()
  })

  it('does not let unrelated feature events replace update state', async () => {
    render(<AppUpdateSettings />)
    await screen.findByText('0.2.0')
    act(() => { for (const listener of listeners) listener({ topic: 'cs2-schedule', data: { type: 'logos-updated' } }) })
    expect(screen.getByRole('combobox', { name: '更新来源' })).toHaveValue('gitcode')
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})

describe('startup and periodic update prompt', () => {
  function emitStartupUpdate(state: OnlineUpdateState) {
    act(() => {
      for (const listener of listeners) listener({ topic: 'startup-update', data: state })
    })
  }

  it('extracts primary changelog highlights while stripping boilerplate delivery sections', () => {
    const blocks = extractPrimaryReleaseNotes([
      '# Fy1Sync 0.8.0',
      '',
      '## 更新内容',
      '',
      '- 品牌视觉与界面交互焕新:',
      '  - 重绘暗色电竞工作室风格应用图标.',
      '  - 新增悬浮 **快捷发弹幕** 栏与 `Alt+I` 统计浮窗.',
      '- 优化直播追帧稳定性.',
      '',
      '## 更新方式',
      '',
      'Windows x64 安装版可在启动提示中查看新版.',
    ].join('\n'))

    expect(blocks).toEqual([
      {
        kind: 'list',
        items: [
          {
            text: '品牌视觉与界面交互焕新:',
            children: [
              '重绘暗色电竞工作室风格应用图标.',
              '新增悬浮 **快捷发弹幕** 栏与 `Alt+I` 统计浮窗.',
            ],
          },
          {
            text: '优化直播追帧稳定性.',
            children: [],
          },
        ],
      },
    ])
  })

  it('preserves meaningful extra sections such as upgrade notices', () => {
    const blocks = extractPrimaryReleaseNotes([
      '## 更新内容',
      '',
      '- 恢复默认单窗口播放.',
      '',
      '## 从 0.7.0 升级',
      '',
      '请先检查更新获取修复.',
    ].join('\n'))

    expect(blocks).toEqual([
      { kind: 'list', items: [{ text: '恢复默认单窗口播放.', children: [] }] },
      { kind: 'heading', text: '从 0.7.0 升级' },
      { kind: 'paragraph', text: '请先检查更新获取修复.' },
    ])
  })

  it('displays formatted primary release notes safely inside the modal and strips boilerplate', () => {
    render(<StartupUpdatePrompt />)
    emitStartupUpdate({
      ...available,
      application: {
        ...available.application,
        version: '0.9.0',
        notes: [
          '## 更新内容',
          '',
          '- 核心体验升级:',
          '  - 新增 **30 分钟** 定时检查与 `Alt+I` 诊断浮窗',
          '  - <script>window.__xss=1</script> 纯文本防御校验',
          '',
          '## 更新方式',
          '',
          'Windows x64 安装版请前往发布页或关于页下载.',
        ].join('\n'),
      },
    })

    const dialog = screen.getByRole('dialog', { name: '发现新版本' })
    expect(within(dialog).getByText('0.2.0')).toBeInTheDocument()
    expect(within(dialog).getByText('0.9.0')).toBeInTheDocument()
    const notesRegion = within(dialog).getByRole('region', { name: '主要更新内容' })
    expect(within(notesRegion).getByText('核心体验升级:')).toBeInTheDocument()
    expect(within(notesRegion).getByText('30 分钟').tagName).toBe('STRONG')
    expect(within(notesRegion).getByText('Alt+I').tagName).toBe('CODE')
    expect(within(notesRegion).getByText(/<script>window\.__xss=1<\/script>/)).toBeInTheDocument()
    expect(document.querySelector('script')).toBeNull()
    expect(within(notesRegion).queryByText(/Windows x64 安装版请前往发布页/)).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: '稍后' }))
    expect(screen.queryByRole('dialog', { name: '发现新版本' })).toBeNull()
  })

  it('omits the release notes box cleanly when notes are missing, blank, or boilerplate-only', () => {
    render(<StartupUpdatePrompt />)
    emitStartupUpdate({
      ...available,
      application: { ...available.application, version: '0.9.0', notes: '   ' },
    })

    const dialog = screen.getByRole('dialog', { name: '发现新版本' })
    expect(within(dialog).getByText('0.9.0')).toBeInTheDocument()
    expect(within(dialog).queryByRole('region', { name: '主要更新内容' })).toBeNull()

    emitStartupUpdate({
      ...available,
      application: { ...available.application, version: '0.9.1', notes: '## 下载选择\n\n仅下载说明' },
    })
    expect(within(dialog).getByText('0.9.1')).toBeInTheDocument()
    expect(within(dialog).queryByRole('region', { name: '主要更新内容' })).toBeNull()
  })

  it('preserves nested list hierarchy across blank lines and parses malformed long headings linearly', () => {
    const blocks = extractPrimaryReleaseNotes([
      '## 更新内容',
      '',
      '- 分组一:',
      '',
      '  - 子项一',
      '',
      '  - 子项二',
    ].join('\n'))
    expect(blocks).toEqual([
      { kind: 'list', items: [{ text: '分组一:', children: ['子项一', '子项二'] }] },
    ])

    const malformed = `## ${' '.repeat(4000)}a\u2028b\n\n- 正常条目`
    const parsed = extractPrimaryReleaseNotes(malformed)
    expect(parsed).toHaveLength(2)
    expect(parsed[1]).toEqual({ kind: 'list', items: [{ text: '正常条目', children: [] }] })
  })

  it('supports in-modal incremental download, progress, hide-without-cancelling, auto-fallback banner, and restart CTA', async () => {
    const coreAvailable: OnlineUpdateState = {
      ...available,
      application: {
        ...available.application,
        phase: 'available',
        mode: 'core',
        fallbackReason: null,
        version: '0.9.1',
        totalBytes: 9_961_472,
        notes: '## 更新内容\n\n- 支持应用内增量快速更新',
      },
    }
    const downloadReq = deferred<ApiResult<OnlineUpdateState>>()
    handlers.set('downloadOnlineUpdate', () => downloadReq.promise)
    handlers.set('applyOnlineUpdate', () => Promise.resolve(success({ accepted: true })))

    render(<StartupUpdatePrompt />)
    emitStartupUpdate(coreAvailable)

    const dialog = screen.getByRole('dialog', { name: '发现新版本' })
    expect(within(dialog).getByText('增量更新')).toBeInTheDocument()
    const downloadBtn = within(dialog).getByRole('button', { name: '立即更新（9.5 MB）' })
    expect(within(dialog).getByRole('link', { name: '打开发布页' })).toHaveAttribute('href', 'https://gitcode.com/Fy1ng/Fy1Sync/releases')

    // Trigger download directly inside modal
    fireEvent.click(downloadBtn)
    expect(calls('downloadOnlineUpdate')).toEqual([['downloadOnlineUpdate', { kind: 'application' }]])

    // Live progress pushed via online-update topic
    publish({
      ...coreAvailable,
      application: { ...coreAvailable.application, phase: 'downloading', downloadedBytes: 4_718_592 },
    })
    expect(within(dialog).getByRole('progressbar', { name: '更新下载进度' })).toBeInTheDocument()
    expect(within(dialog).getByText('4.5 MB / 9.5 MB')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '取消下载' })).toBeEnabled()

    // Dismissing with "稍后" hides modal WITHOUT cancelling the active download
    fireEvent.click(within(dialog).getByRole('button', { name: '稍后' }))
    expect(screen.queryByRole('dialog', { name: '发现新版本' })).toBeNull()
    expect(calls('cancelOnlineUpdate')).toHaveLength(0)

    // Reopen when core update is ready -> shows "重启并更新"
    const coreReady: OnlineUpdateState = {
      ...coreAvailable,
      application: { ...coreAvailable.application, phase: 'ready', downloadedBytes: 9_961_472 },
    }
    await act(async () => downloadReq.resolve(success(coreReady)))
    emitStartupUpdate(coreReady)
    const readyDialog = screen.getByRole('dialog', { name: '发现新版本' })
    const restartBtn = within(readyDialog).getByRole('button', { name: '重启并更新' })
    fireEvent.click(restartBtn)
    await waitFor(() => expect(calls('applyOnlineUpdate')).toEqual([['applyOnlineUpdate', { kind: 'application' }]]))

    // Auto-fallback to full NSIS shows fallback banner and full-installer CTA
    publish({
      ...coreAvailable,
      application: {
        ...coreAvailable.application,
        phase: 'available',
        mode: 'full',
        totalBytes: 197_132_288,
        fallbackReason: '本次更新包含底层运行环境或组件升级，已自动切换为完整安装包',
      },
    })
    expect(within(readyDialog).getByText('完整安装包')).toBeInTheDocument()
    expect(within(readyDialog).getByText('本次更新包含底层运行环境或组件升级，已自动切换为完整安装包')).toBeInTheDocument()
    expect(within(readyDialog).getByRole('button', { name: '完整更新（188.0 MB）' })).toBeEnabled()
  })

  it('keeps incompatible portable/non-Windows modal to release-page link only', () => {
    render(<StartupUpdatePrompt />)
    emitStartupUpdate({
      ...available,
      application: { ...available.application, phase: 'incompatible', mode: 'full', version: '0.9.1' },
    })
    const dialog = screen.getByRole('dialog', { name: '发现新版本' })
    expect(within(dialog).getByRole('link', { name: '打开发布页' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: /立即更新|完整更新|重启并更新|退出并安装/ })).toBeNull()
  })
})
