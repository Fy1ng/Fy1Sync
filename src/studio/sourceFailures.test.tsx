import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { pluginHost } from '../plugins/pluginHost'
import { Intake } from './Intake'
import { deriveProblemActions, resolveUiSourceInput, SourceIssue, SourceLoaderProvider, useSourceLoader } from './sources'
import { ToolUpdateProgressCollapse } from './ToolUpdateProgress'
import { FeedbackEntryProvider } from '../ui/feedbackEntry'
import { translateHlsError } from '../media/hlsController'

const sessions: Session[] = []
beforeEach(() => {
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async () => ({ ok: true, value: { presets: [] } })) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
})
afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  for (const session of sessions.splice(0)) session.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function submit() {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  render(<SessionProvider session={session}><SourceLoaderProvider>
    <Intake onClose={() => {}} onSchedule={() => {}} />
  </SourceLoaderProvider></SessionProvider>)
  fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
  const field = screen.getByLabelText('直播间链接')
  fireEvent.change(field, { target: { value: 'https://www.douyu.com/6657' } })
  fireEvent.submit(field.closest('form')!)
}

describe('source failure explanations', () => {
  it('shows a DNS failure returned at the API boundary with DNS-specific help', async () => {
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: false, code: 'dns-failed', message: '域名解析失败' })
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('域名解析失败，请检查网络与 DNS 设置后重新载入')
    expect(screen.queryByText(/媒体地址未通过安全检查/)).not.toBeInTheDocument()
  })
  it.each([
    ['proxy' as const, 'proxy-unreachable', '无法连接取流代理', '请在「设置 > 通用 > 网络」检查代理设置'],
    ['connect' as const, 'tls-certificate', '服务器证书校验失败.', '请检查系统时间和网络证书设置'],
    ['playback-not-ready' as const, 'media-format-invalid', '媒体格式无效或返回的内容不是可播放视频.', '请切换画质或使用其他可播放片源'],
  ])('shows %s/%s and its relevant next step', async (stage, reason, message, hint) => {
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: {
      code: 'upstream-error', stage, reason, message,
    } } })
    submit()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(message)
    expect(alert).toHaveTextContent(hint)
    expect(screen.queryByText(/媒体地址未通过安全检查/)).not.toBeInTheDocument()
  })

  it('offers in-place yt-dlp update and network settings on YouTube extraction failure and retries after updating', async () => {
    const onOpenSettings = vi.fn()
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    vi.spyOn(session, 'loadSource').mockResolvedValue(undefined)
    const resolve = vi.spyOn(apiClient, 'resolve')
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: false,
          failure: {
            code: 'upstream-error',
            stage: 'resolve',
            reason: 'upstream-error',
            message: '暂时无法获取 YouTube 直播',
            hint: '请确认代理可用，也可更新 yt-dlp 或登录 YouTube 后重试',
            detail: { code: 'extractor-failed' },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'youtube',
            kind: 'hls',
            url: 'app://app/media/yt',
            label: 'YouTube 直播',
            channel: 'abcdefghijk',
            requiresProxy: false,
          },
        },
      })
    const updateYtdlp = vi.spyOn(apiClient, 'updateYtdlp').mockResolvedValue({
      ok: true,
      value: {
        tools: [],
        provider: { available: false, source: 'none', version: '' },
        externalYtdlp: false,
        fixturesAvailable: false,
        bundledAvailable: true,
        update: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, message: '已更新' },
      },
    })

    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={onOpenSettings}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )
    expect(screen.getByRole('button', { name: 'CS2 赛程' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)

    const updateBtn = await screen.findByRole('button', { name: '更新 yt-dlp 并重试' })
    const netBtn = screen.getByRole('button', { name: '网络设置' })
    const rawBtn = screen.getByRole('button', { name: '查看原始错误' })
    expect(updateBtn.parentElement).toBe(netBtn.parentElement)
    expect(updateBtn.parentElement).toBe(rawBtn.parentElement)

    fireEvent.click(netBtn)
    expect(onOpenSettings).toHaveBeenCalledWith({ section: 'general', general: 'network' })

    fireEvent.click(updateBtn)
    await waitFor(() => expect(updateYtdlp).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]![0]).toBe('https://www.youtube.com/watch?v=abcdefghijk')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('opens decoding settings from codec/format errors', async () => {
    const onOpenSettings = vi.fn()
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'playback-not-ready',
          reason: 'media-codec-unsupported',
          message: '当前媒体编码不受支持，请切换画质或片源',
        },
      },
    })
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={onOpenSettings}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://example.com/live.m3u8' } })
    fireEvent.submit(field.closest('form')!)

    const decodeBtn = await screen.findByRole('button', { name: '兼容与解码设置' })
    fireEvent.click(decodeBtn)
    expect(onOpenSettings).toHaveBeenCalledWith({ section: 'general', general: 'playback', focusCompat: expect.any(Number) })
  })

  it('distinguishes HLS buffer stalls from decode errors when offering decoding settings', () => {
    const fakeHls = { ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' } } as unknown as Parameters<typeof translateHlsError>[0]
    const idleLoad = { busy: false, staleBuffer: null, problem: null, notes: [], login: null, signedIn: false, loggingIn: false, updatingTool: false }

    for (const details of ['bufferStalledError', 'bufferNudgeOnStall', 'bufferSeekOverHole', 'bufferFullError', 'fragGap']) {
      const nonFatalStall = translateHlsError(fakeHls, { fatal: false, type: 'mediaError', details })
      expect(deriveProblemActions(null, nonFatalStall, idleLoad)).toMatchObject({ canOpenDecoding: false, canRetryPlain: true })

      const fatalStall = translateHlsError(fakeHls, { fatal: true, type: 'mediaError', details })
      expect(deriveProblemActions(null, fatalStall, idleLoad)).toMatchObject({ canOpenDecoding: false, canRetryPlain: true })
    }

    const networkError = translateHlsError(fakeHls, { fatal: true, type: 'networkError', details: 'fragLoadError' })
    expect(deriveProblemActions(null, networkError, idleLoad)).toMatchObject({ canOpenDecoding: false, canRetryPlain: true })

    const nativeNetworkError = { fatal: true, message: '媒体读取失败', detail: { type: 'MediaError', code: 2 } }
    expect(deriveProblemActions(null, nativeNetworkError, idleLoad)).toMatchObject({ canOpenDecoding: false, canRetryPlain: true })

    const nativeDecodeError = { fatal: true, message: '媒体解码失败', detail: { type: 'MediaError', code: 3 } }
    expect(deriveProblemActions(null, nativeDecodeError, idleLoad)).toMatchObject({ canOpenDecoding: true, canRetryPlain: true })

    const otherError = translateHlsError(fakeHls, { fatal: true, type: 'otherError', details: 'internalException' })
    expect(deriveProblemActions(null, otherError, idleLoad)).toMatchObject({ canOpenDecoding: false, canRetryPlain: true })

    const decodeError = translateHlsError(fakeHls, { fatal: true, type: 'mediaError', details: 'bufferAppendError' })
    expect(deriveProblemActions(null, decodeError, idleLoad)).toMatchObject({ canOpenDecoding: true, canRetryPlain: true })
  })

  it('shows 反馈问题 on SourceIssue only for technical failures and hides it for self-explanatory not-live outcomes', async () => {
    const onOpenFeedback = vi.fn()
    const invoke = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { ok: false, failure: { code: 'not-live', message: '直播当前未开始' } } })
      .mockResolvedValueOnce({ ok: true, value: { ok: false, failure: { code: 'upstream-error', message: '解析服务返回异常', detail: { status: 502 } } } })
    vi.stubGlobal('streamSyncer', {
      invoke: invoke as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
    } satisfies StreamSyncerBridge)
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    function Trigger() {
      const loader = useSourceLoader()
      return <>
        <button type="button" onClick={() => void loader.loadInput('official', 'https://live.bilibili.com/6')}>载入</button>
        <SourceIssue role="official" />
      </>
    }

    render(
      <SessionProvider session={session}>
        <FeedbackEntryProvider onOpenFeedback={onOpenFeedback}>
          <SourceLoaderProvider>
            <Trigger />
          </SourceLoaderProvider>
        </FeedbackEntryProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    expect(await screen.findByText('直播当前未开始')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '反馈问题' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    expect(await screen.findByText('解析服务返回异常')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '反馈问题' }))
    expect(onOpenFeedback).toHaveBeenCalledExactlyOnceWith({
      summary: '解析服务返回异常',
      detail: expect.objectContaining({ code: 'upstream-error', detail: expect.objectContaining({ detail: { status: 502 } }) }),
    })
  })

  it('renders live yt-dlp progress bar, transfer speed, and cancel control when updating from a load failure', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    vi.spyOn(apiClient, 'loginStatus').mockResolvedValue({
      ok: true,
      value: {
        youtube: { loggedIn: true, cookieCount: 4, authKeysPresent: ['LOGIN_INFO'], expiresAt: null, hasSessionCookies: false },
      } as never,
    })
    const resolve = vi.spyOn(apiClient, 'resolve')
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: false,
          failure: {
            code: 'upstream-error',
            stage: 'resolve',
            reason: 'upstream-error',
            message: '暂时无法获取 YouTube 直播',
            hint: '请确认代理可用，也可更新 yt-dlp 或登录 YouTube 后重试',
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'youtube',
            kind: 'hls',
            url: 'app://app/media/yt',
            label: 'YouTube 直播',
            channel: 'abcdefghijk',
            requiresProxy: false,
          },
        },
      })
    let finishUpdate!: () => void
    vi.spyOn(apiClient, 'updateYtdlp').mockImplementation(() => new Promise(res => {
      finishUpdate = () => res({
        ok: true,
        value: {
          tools: [],
          provider: { available: false, source: 'none', version: '' },
          externalYtdlp: false,
          fixturesAvailable: false,
          bundledAvailable: true,
          update: { phase: 'ready', downloadedBytes: 20_971_520, totalBytes: 20_971_520, downloadedVersion: '2026.12.06', message: '已更新' },
        },
      })
    }))
    let pollPhase: 'downloading' | 'ready' = 'downloading'
    vi.spyOn(apiClient, 'getToolsStatus').mockImplementation(async () => ({
      ok: true,
      value: {
        tools: [],
        provider: { available: false, source: 'none', version: '' },
        externalYtdlp: false,
        fixturesAvailable: false,
        bundledAvailable: true,
        update: pollPhase === 'downloading'
          ? {
              phase: 'downloading',
              downloadedBytes: 10_485_760,
              totalBytes: 20_971_520,
              bytesPerSecond: 2_621_440,
              downloadedVersion: '2026.12.06',
              message: '正在下载并校验…',
            }
          : {
              phase: 'ready',
              downloadedBytes: 20_971_520,
              totalBytes: 20_971_520,
              downloadedVersion: '2026.12.06',
              message: '已更新',
            },
      },
    }))
    const cancelSpy = vi.spyOn(apiClient, 'cancelYtdlpUpdate')
      .mockResolvedValueOnce({ ok: false, code: 'ipc-failed', message: 'IPC 暂时不可用' })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          tools: [],
          provider: { available: false, source: 'none', version: '' },
          externalYtdlp: false,
          fixturesAvailable: false,
          bundledAvailable: true,
          update: { phase: 'cancelled', downloadedBytes: 0, totalBytes: 0, message: '已取消' },
        },
      })

    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)

    const updateBtn = await screen.findByRole('button', { name: '更新 yt-dlp 并重试' })
    fireEvent.click(updateBtn)

    const progressbar = await screen.findByRole('progressbar', { name: 'yt-dlp 更新进度' })
    await waitFor(() => expect(progressbar).toHaveAttribute('aria-valuenow', '50'))
    expect(screen.getByText('正在下载 yt-dlp 2026.12.06')).toBeInTheDocument()
    expect(screen.getByText('10.0 MB / 20.0 MB')).toBeInTheDocument()
    expect(screen.getByText('2.50 MB/s')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '正在更新 yt-dlp…' })).toBeDisabled()

    // First cancel returns { ok: false }: button must re-enable so the user can retry cancellation.
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: '取消' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(2))

    // Once polling sees a terminal phase, progress UI and cancel control must hide immediately even before updateYtdlp resolves.
    pollPhase = 'ready'
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: 'yt-dlp 更新进度' })).toBeNull())
    expect(screen.queryByRole('button', { name: /取消/ })).toBeNull()
    expect(screen.getByRole('button', { name: '正在重试…' })).toBeDisabled()

    finishUpdate()
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: 'yt-dlp 更新进度' })).toBeNull())
  })

  it('keeps an inert non-semantic ghost while collapsing with motion enabled and cleans up on transitionend', () => {
    const origAnimate = HTMLElement.prototype.animate
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    })
    try {
      const update = {
        phase: 'downloading' as const,
        downloadedBytes: 5_242_880,
        totalBytes: 10_485_760,
        bytesPerSecond: 1_048_576,
        downloadedVersion: '2026.12.12',
        message: '正在下载…',
      }
      const { container, rerender } = render(
        <ToolUpdateProgressCollapse open={false} update={null} compact />,
      )
      const collapse = container.querySelector('.tool-update-collapse') as HTMLElement
      expect(collapse).toHaveAttribute('data-open', 'false')
      expect(collapse.querySelector('.tool-update-card')).toBeNull()

      rerender(<ToolUpdateProgressCollapse open update={update} onCancel={() => {}} compact />)
      expect(collapse).toHaveAttribute('data-open', 'true')
      expect(screen.getByRole('progressbar', { name: 'yt-dlp 更新进度' })).toHaveAttribute('aria-valuenow', '50')
      expect(screen.getByRole('button', { name: '取消' })).toBeEnabled()

      rerender(<ToolUpdateProgressCollapse open={false} update={update} onCancel={() => {}} compact />)
      expect(collapse).toHaveAttribute('data-open', 'false')
      // Interactive roles disappear immediately, while the inert decorative card holds height during collapse.
      expect(screen.queryByRole('progressbar', { name: 'yt-dlp 更新进度' })).toBeNull()
      expect(screen.queryByRole('button', { name: /取消/ })).toBeNull()
      expect(collapse.querySelector('.tool-update-card')).not.toBeNull()
      expect(collapse.querySelector('.tool-update-collapse-inner')).toHaveAttribute('aria-hidden', 'true')

      const transitionEnd = new Event('transitionend', { bubbles: true })
      Object.defineProperty(transitionEnd, 'propertyName', { value: 'grid-template-rows' })
      fireEvent(collapse, transitionEnd)
      expect(collapse.querySelector('.tool-update-card')).toBeNull()
    } finally {
      if (origAnimate === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, 'animate')
      } else {
        Object.defineProperty(HTMLElement.prototype, 'animate', {
          configurable: true,
          writable: true,
          value: origAnimate,
        })
      }
    }
  })

  it('offers network settings and plain retry (never yt-dlp update) for YouTube network, TLS, and HTTP 403/429 failures', () => {
    const idleLoad = { busy: false, staleBuffer: null, problem: null, notes: [], login: null, signedIn: false, loggingIn: false, updatingTool: false }
    for (const [stage, reason] of [
      ['connect', 'connection-timeout'],
      ['connect', 'connection-failed'],
      ['connect', 'tls-failed'],
      ['connect', 'tls-certificate'],
      ['connect', 'dns-failed'],
      ['http', 'http-403'],
      ['http', 'http-429'],
      ['resolve', 'connection-timeout'],
    ] as const) {
      const actions = deriveProblemActions({
        code: 'upstream-error',
        stage,
        reason,
        platform: 'youtube',
        message: '连接失败',
      }, null, idleLoad)
      expect(actions).toMatchObject({
        canOpenNetwork: true,
        canUpdateYtDlp: false,
        canRetryPlain: true,
      })
    }
  })

  it('prioritizes missing-plugin guidance ahead of YouTube login and yt-dlp prompts in pure-core mode', async () => {
    const onOpenSettings = vi.fn()
    const loginStatusSpy = vi.spyOn(apiClient, 'loginStatus')
    const resolveSpy = vi.spyOn(apiClient, 'resolve')
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'idle',
      crashCount: 0,
      plugins: [],
      platforms: [],
      builtinPlatformsEnabled: false,
    })

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={onOpenSettings}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('YouTube 需要先安装或启用对应的 .fy 平台插件')
    const pluginsBtn = screen.getByRole('button', { name: '前往「设置 > 插件」' })
    expect(screen.queryByRole('button', { name: /登录 YouTube/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '更新 yt-dlp 并重试' })).toBeNull()
    expect(loginStatusSpy).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()

    fireEvent.click(pluginsBtn)
    expect(onOpenSettings).toHaveBeenCalledWith({ section: 'plugins', pluginId: '__manage__' })
  })

  it('surfaces missing-plugin guidance when backend resolve returns plugin-required and routes 7th platform URLs dynamically', async () => {
    const onOpenSettings = vi.fn()
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: false,
        failure: {
          code: 'plugin-required',
          requiredPlatform: 'mocktv',
          message: 'MockTV 需要先安装或启用对应的 .fy 平台插件',
        },
      },
    })
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'running',
      crashCount: 0,
      plugins: [],
      builtinPlatformsEnabled: true,
      platforms: [
        {
          id: 'mocktv',
          label: 'MockTV',
          ownerPluginId: 'fy1.mocktv',
          ownerGeneration: 1,
          source: 'plugin',
          state: 'ready',
          domains: ['live.mocktv.example', '*.mocktv.example'],
          mediaHosts: [],
          capabilities: ['stream'],
        },
      ],
    })

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={onOpenSettings}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://live.mocktv.example/room99' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy.mock.calls[0]?.[0]).toBe('https://live.mocktv.example/room99')
    expect(resolveSpy.mock.calls[0]?.[1]).toBe('mocktv')

    expect(await screen.findByRole('alert')).toHaveTextContent('MockTV 需要先安装或启用对应的 .fy 平台插件')
    fireEvent.click(screen.getByRole('button', { name: '前往「设置 > 插件」' }))
    expect(onOpenSettings).toHaveBeenCalledWith({ section: 'plugins', pluginId: '__manage__' })

    const actions = deriveProblemActions(
      { code: 'plugin-required', platform: 'youtube', message: 'YouTube 需要先安装或启用对应的 .fy 平台插件' },
      null,
      { busy: false, staleBuffer: null, problem: null, notes: [], login: 'youtube', signedIn: false, loggingIn: false, updatingTool: false },
    )
    expect(actions).toEqual({
      canOpenPlugins: true,
      canLoginRetry: false,
      canUpdateYtDlp: false,
      canOpenNetwork: false,
      canOpenDecoding: false,
      canRetryPlain: true,
    })
  })

  it('waits for cold-start pluginHost catalog before classifying 7th platforms or checking pure-core plugin-required ahead of YouTube login', async () => {
    let resolveCatalog!: (value: unknown) => void
    const invoke = vi.fn((method: string) => {
      if (method === 'getPluginsState') {
        return new Promise((resolve) => { resolveCatalog = resolve })
      }
      if (method === 'resolve') {
        return Promise.resolve({
          ok: true,
          value: {
            ok: false,
            failure: { code: 'not-live', message: 'MockTV 当前未开播' },
          },
        })
      }
      return Promise.resolve({ ok: true, value: { presets: [] } })
    })
    vi.stubGlobal('streamSyncer', {
      invoke: invoke as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: () => () => {},
    } satisfies StreamSyncerBridge)

    const loginStatusSpy = vi.spyOn(apiClient, 'loginStatus')
    const resolveSpy = vi.spyOn(apiClient, 'resolve')

    // Start pluginHost cold (getPluginsState still in flight).
    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={vi.fn()}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    // Submit both a YouTube URL (official) and a 7th-platform URL (commentary) BEFORE initial catalog arrives.
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/@example.ts' } })
    fireEvent.submit(field.closest('form')!)

    fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
    fireEvent.change(field, { target: { value: 'https://live.mocktv.example/room99' } })
    fireEvent.submit(field.closest('form')!)

    // Neither loginStatus nor resolve may fire before the cold-start catalog settles!
    expect(loginStatusSpy).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()

    resolveCatalog({
      ok: true,
      value: {
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          {
            id: 'mocktv',
            label: 'MockTV',
            ownerPluginId: 'fy1.mocktv',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: ['live.mocktv.example'],
            mediaHosts: [],
            capabilities: ['stream'],
          },
        ],
      },
    })

    // YouTube handle ending in `.ts` must still wait for catalog and surface plugin-required (never YouTube login);
    // MockTV must resolve as 'mocktv' (never 'direct').
    const alerts = await screen.findAllByRole('alert')
    expect(alerts.some(el => el.textContent?.includes('YouTube 需要先安装或启用对应的 .fy 平台插件'))).toBe(true)
    expect(loginStatusSpy).not.toHaveBeenCalled()
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy.mock.calls[0]?.[0]).toBe('https://live.mocktv.example/room99')
    expect(resolveSpy.mock.calls[0]?.[1]).toBe('mocktv')
    expect(resolveSpy.mock.calls[0]?.[2]).toBe('commentary')
  })

  it('does not block explicit direct media URLs on cold-start pluginHost catalog', async () => {
    vi.spyOn(apiClient, 'feature').mockImplementation((method) => {
      if (method === 'getPluginsState') return new Promise(() => {})
      return Promise.resolve({ ok: true, value: null })
    })
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: { ok: false, failure: { code: 'upstream-error', message: '直链暂时不可用' } },
    })

    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={vi.fn()}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://cdn.example.com/live/stream.m3u8' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy.mock.calls[0]?.[0]).toBe('https://cdn.example.com/live/stream.m3u8')
    expect(resolveSpy.mock.calls[0]?.[1]).toBe('direct')
  })

  it('defers cold-start unsupported-page rejections until pluginHost catalog resolves so custom subdomain plugins match on first submit', async () => {
    let resolvePluginsState!: (value: { ok: true; value: unknown }) => void
    vi.spyOn(apiClient, 'feature').mockImplementation((method) => {
      if (method === 'getPluginsState') {
        return new Promise((resolve) => { resolvePluginsState = resolve as typeof resolvePluginsState })
      }
      return Promise.resolve({ ok: true, value: null })
    })
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: { ok: false, failure: { code: 'upstream-error', message: 'stubbed stop after match' } },
    })

    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={vi.fn()}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://player.twitch.tv/?channel=shroud' } })
    fireEvent.submit(field.closest('form')!)

    // Must NOT fail early with `Twitch 链接里没有频道名` while catalog is still initializing.
    expect(screen.queryByRole('alert')).toBeNull()
    expect(resolveSpy).not.toHaveBeenCalled()

    resolvePluginsState({
      ok: true,
      value: {
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        platforms: [{
          id: 'custom-twitch-player',
          label: 'Twitch Player',
          ownerPluginId: 'ext.twitch-player',
          ownerGeneration: 1,
          source: 'plugin',
          state: 'ready',
          domains: ['player.twitch.tv'],
          mediaHosts: [],
          capabilities: ['stream'],
        }],
        builtinPlatformsEnabled: false,
      },
    })

    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy.mock.calls[0]?.[0]).toBe('https://player.twitch.tv/?channel=shroud')
    expect(resolveSpy.mock.calls[0]?.[1]).toBe('custom-twitch-player')

    // R2-B2: resolveUiSourceInput routes Douyin share caption to active generic fallback in pure-core mode.
    const shareFallback = resolveUiSourceInput(
      '主播正在直播 https://v.douyin.com/abCD123/。',
      undefined,
      undefined,
      {
        builtinPlatformsEnabled: false,
        platforms: [{
          id: 'ytdlp-generic',
          label: '通用取流',
          ownerPluginId: 'fy1.platform-ytdlp-generic',
          ownerGeneration: 1,
          source: 'plugin',
          state: 'ready',
          domains: [],
          mediaHosts: [],
          capabilities: ['stream'],
          isFallback: true,
        }],
      },
    )
    expect(shareFallback).toMatchObject({
      ok: true,
      missingPlugin: false,
      parsed: {
        platform: 'ytdlp-generic',
        url: 'https://v.douyin.com/abCD123/',
      },
    })
  })

  it('treats dormant dedicated and fallback platform plugins as healthy (never showing false plugin-required in pure-core mode)', async () => {
    const dormantSnapshot = {
      builtinPlatformsEnabled: false,
      platforms: [
        {
          id: 'bilibili',
          label: '哔哩哔哩',
          ownerPluginId: 'fy1.platform-bilibili',
          ownerGeneration: 0,
          source: 'plugin' as const,
          state: 'dormant' as const,
          domains: ['live.bilibili.com'],
          mediaHosts: ['*.hdslb.com'],
          capabilities: ['stream' as const],
        },
        {
          id: 'ytdlp-generic',
          label: '通用取流',
          ownerPluginId: 'fy1.platform-ytdlp-generic',
          ownerGeneration: 0,
          source: 'plugin' as const,
          state: 'dormant' as const,
          domains: [],
          mediaHosts: [],
          capabilities: ['stream' as const],
          isFallback: true,
        },
      ],
    }

    const biliResolved = resolveUiSourceInput('https://live.bilibili.com/777', undefined, undefined, dormantSnapshot)
    expect(biliResolved).toMatchObject({
      ok: true,
      missingPlugin: false,
      parsed: { platform: 'bilibili', url: 'https://live.bilibili.com/777' },
    })

    const kickResolved = resolveUiSourceInput('https://kick.com/xqc', undefined, undefined, dormantSnapshot)
    expect(kickResolved).toMatchObject({
      ok: true,
      missingPlugin: false,
      parsed: { platform: 'ytdlp-generic', url: 'https://kick.com/xqc' },
    })

    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'bilibili',
          url: 'https://cdn.bili.example/live.mp4',
          kind: 'progressive',
          label: '哔哩哔哩 / 777',
          channel: '777',
          requiresProxy: true,
        },
      },
    })
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'idle',
      crashCount: 0,
      plugins: [],
      ...dormantSnapshot,
    })

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={() => {}}>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/777' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy.mock.calls[0]?.[0]).toBe('https://live.bilibili.com/777')
    expect(resolveSpy.mock.calls[0]?.[1]).toBe('bilibili')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
