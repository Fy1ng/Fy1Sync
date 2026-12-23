import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { FeatureEvent } from '../../electron/featureContracts'
import { createEmptyWorkspaceSlots, type WorkspaceSnapshot } from '../../electron/workspaceContracts'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { SETTINGS_KEY, loadSettings } from '../app/settings'
import { pluginHost } from '../plugins/pluginHost'
import { primeMediaElement } from '../test/setup'
import { StartWindow } from './StartWindow'
import { Studio } from './Studio'
import { resetSavedRooms } from './savedRooms'

const sessions: Session[] = []
const featureListeners = new Set<(event: FeatureEvent) => void>()

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function makeWorkspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    mode: 'split',
    startOpen: true,
    playerOpen: false,
    playerPresented: false,
    restoring: false,
    restoreProblem: null,
    slots: createEmptyWorkspaceSlots(),
    ...overrides,
  }
}

beforeEach(() => {
  pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
  featureListeners.clear()
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() }
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
      if (method === 'reportPlayerReady') return { ok: true, value: [] }
      if (method === 'reportPlayerWorkspace') return { ok: true, value: makeWorkspace({ playerOpen: true }) }
      if (method === 'presentPlayerWindow') return { ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true }) }
      if (method === 'completePlayerCommand') return { ok: true, value: { accepted: true } }
      return { ok: true, value: {} }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: (listener) => {
      featureListeners.add(listener)
      return () => { featureListeners.delete(listener) }
    },
    subscribeEmbeddedLogin: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  resetSavedRooms()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('decoupled Start Menu and Player windows', () => {
  it('validates input locally before dispatching to Player and reflects live player slot state', async () => {
    const featureSpy = vi.spyOn(apiClient, 'feature')
    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)

    expect(screen.getByRole('heading', { name: '添加直播间' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设置' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^CS2 赛程/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '收藏夹' })).toBeInTheDocument()

    // Invalid URL fails locally without creating a player window.
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('哔哩哔哩链接缺少房间号')
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.anything())

    // Valid stream dispatches to Player Window.
    featureSpy.mockImplementation(async (method, args) => {
      if (method === 'dispatchPlayerAction') return { ok: true, value: { ok: true } } as never
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      return { ok: true, value: args } as never
    })
    fireEvent.change(field, { target: { value: 'https://www.douyu.com/6979222' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'official',
      input: 'https://www.douyu.com/6979222',
    }))

    // Live workspace updates from main update slot cards and show the switch-to-player pill.
    const nextSlots = createEmptyWorkspaceSlots()
    nextSlots.official = {
      ...nextSlots.official,
      status: 'ready',
      firstFrame: true,
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: 'https://www.douyu.com/6979222',
        label: '斗鱼 6979222',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceRoom: '6979222',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: nextSlots }) })
      }
    })
    expect(screen.getByText('斗鱼 6979222')).toBeInTheDocument()
    const switchButtons = screen.getAllByRole('button', { name: '切换到播放画面' })
    expect(switchButtons.length).toBeGreaterThanOrEqual(1)
    fireEvent.click(switchButtons[0]!)
    expect(featureSpy).toHaveBeenCalledWith('openPlayerWindow', undefined)
  })

  it('supports login-and-retry directly inside Start Menu when player reports login-required', async () => {
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      if (method === 'dispatchPlayerAction') return { ok: true, value: { ok: true } } as never
      return { ok: true, value: {} } as never
    })
    const loginSpy = vi.spyOn(apiClient, 'login').mockResolvedValue({ ok: true, value: { platform: 'bilibili', cookieCount: 2, authKeysPresent: ['SESSDATA'], expiresAt: null, hasSessionCookies: true } } as never)

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))

    const failedSlots = createEmptyWorkspaceSlots()
    failedSlots.official = {
      ...failedSlots.official,
      problem: { message: '需要登录哔哩哔哩', code: 'login-required', platform: 'bilibili' },
      login: 'bilibili',
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: false, slots: failedSlots }) })
      }
    })

    const btn = await screen.findByRole('button', { name: '登录哔哩哔哩并重试' })
    fireEvent.click(btn)
    await waitFor(() => expect(loginSpy).toHaveBeenCalledWith('bilibili'))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', { kind: 'retry', role: 'official' }))
  })

  it('renders Player in split mode without auto-opening Intake, exposes 开始菜单 button, and executes queued workspace commands', async () => {
    const session = makeSession()
    const queuedCommand = {
      id: 'cmd-1',
      action: { kind: 'load-input' as const, role: 'official' as const, input: '/test-sources/official.mp4' },
    }
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'reportPlayerReady') return { ok: true, value: [queuedCommand] } as never
      if (method === 'presentPlayerWindow') return { ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true }) } as never
      if (method === 'completePlayerCommand') return { ok: true, value: { accepted: true } } as never
      if (method === 'reportPlayerWorkspace') return { ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true }) } as never
      if (method === 'openStartMenu') return { ok: true, value: makeWorkspace({ startOpen: true, playerOpen: true }) } as never
      return { ok: true, value: {} } as never
    })

    render(<SessionProvider session={session}><Studio windowMode="split" /></SessionProvider>)

    // Intake overlay does not auto-open in split mode.
    expect(screen.queryByRole('dialog', { name: '添加直播间' })).toBeNull()

    // Topbar exposes the Start Menu shortcut.
    fireEvent.click(screen.getByRole('button', { name: '开始菜单' }))
    expect(featureSpy).toHaveBeenCalledWith('openStartMenu', undefined)

    // Queued load-input executes, presents the player window, and completes the command once ready.
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('presentPlayerWindow', undefined))
    await act(async () => {
      primeMediaElement(session.engine.element('official'))
      session.flush()
    })
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('completePlayerCommand', { id: 'cmd-1', ok: true }))
    expect(featureSpy).toHaveBeenCalledWith('reportPlayerWorkspace', expect.objectContaining({
      slots: expect.objectContaining({
        official: expect.objectContaining({ status: 'ready' }),
      }),
    }))
  })

  it('executes a queued command exactly once under React StrictMode double-mount', async () => {
    const session = makeSession()
    const queuedCommand = {
      id: 'cmd-strict-1',
      action: { kind: 'load-input' as const, role: 'official' as const, input: '/test-sources/official.mp4' },
    }
    let completed = false
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'reportPlayerReady') return { ok: true, value: completed ? [] : [queuedCommand] } as never
      if (method === 'presentPlayerWindow') return { ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true }) } as never
      if (method === 'completePlayerCommand') {
        completed = true
        return { ok: true, value: { accepted: true } } as never
      }
      if (method === 'reportPlayerWorkspace') return { ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true }) } as never
      return { ok: true, value: {} } as never
    })

    render(
      <StrictMode>
        <SessionProvider session={session}><Studio windowMode="split" /></SessionProvider>
      </StrictMode>,
    )

    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('presentPlayerWindow', undefined))
    await act(async () => {
      primeMediaElement(session.engine.element('official'))
      session.flush()
    })
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('completePlayerCommand', { id: 'cmd-strict-1', ok: true }))
    const completions = featureSpy.mock.calls.filter(([method]) => method === 'completePlayerCommand')
    expect(completions).toHaveLength(1)
  })

  it('preserves concurrent distinct setting and shortcut updates across two window sessions sharing localStorage', () => {
    localStorage.removeItem(SETTINGS_KEY)
    const startSession = makeSession()
    const playerSession = makeSession()

    // Start Menu toggles preferAdaptive & rebinds togglePlayback; before a storage event reaches Player,
    // Player adjusts commentary volume & rebinds toggleFullscreen (including taking a conflicting key while
    // preserving the other window's second binding on the previous owner).
    startSession.updateSettings({ preferAdaptive: false, shortcuts: { togglePlayback: ['Space', 'KeyP'] } })
    playerSession.setVolume('commentary', 0.4)
    playerSession.updateSettings({ shortcuts: { toggleFullscreen: ['Space'] } })

    const stored = loadSettings()
    expect(stored.preferAdaptive).toBe(false)
    expect(stored.volume.commentary).toBe(0.4)
    expect(stored.shortcuts.togglePlayback).toEqual(['KeyP'])
    expect(stored.shortcuts.toggleFullscreen).toEqual(['Space'])
    expect(playerSession.settings.preferAdaptive).toBe(false)
    localStorage.removeItem(SETTINGS_KEY)
  })

  it('allows cancel-load before playerOpen and allows retry during buffer reconnecting while local busy is active', async () => {
    let bufferListener: ((state: import('../../electron/bufferManager').BufferState) => void) | undefined
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation((listener) => {
      bufferListener = listener
      return () => { bufferListener = undefined }
    })
    const pendingLoad: Array<(value: { ok: true; value: { ok: boolean } }) => void> = []
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation((method, args) => {
      if (method === 'getWorkspaceState') return Promise.resolve({ ok: true, value: makeWorkspace() } as never)
      if (method === 'dispatchPlayerAction' && (args as { kind?: string })?.kind === 'load-input') {
        return new Promise(resolve => { pendingLoad.push(resolve as never) }) as never
      }
      if (method === 'dispatchPlayerAction') return Promise.resolve({ ok: true, value: { ok: true } } as never)
      return Promise.resolve({ ok: true, value: {} } as never)
    })

    const session = makeSession()
    render(<SessionProvider session={session}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.douyu.com/6979222' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    // Even before playerOpen becomes true, clicking 取消载入 dispatches cancel-load so queued commands abort.
    fireEvent.click(await screen.findByRole('button', { name: '取消载入' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', { kind: 'cancel-load', role: 'official' }))
    pendingLoad.splice(0).forEach(resolve => resolve({ ok: true, value: { ok: false } }))

    // Start another load while playerOpen is true and buffer enters reconnecting: 重试 must still dispatch retry.
    fireEvent.change(field, { target: { value: 'https://www.douyu.com/6979222' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: false }) })
      }
      bufferListener?.({
        role: 'official',
        state: 'reconnecting',
        seconds: 0,
        attempt: 1,
        failure: { stage: 'stall', code: 'upstream-stalled', message: '拉流中断，正在重试' },
      })
    })
    const retryBtn = await screen.findByRole('button', { name: '重试' })
    expect(retryBtn).toBeEnabled()
    fireEvent.click(retryBtn)
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', { kind: 'retry', role: 'official' }))
    pendingLoad.splice(0).forEach(resolve => resolve({ ok: true, value: { ok: true } }))
  })

  it('does not reload a redacted RTMP origin-only descriptor from workspace snapshot on retry', async () => {
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      return { ok: true, value: { ok: true } } as never
    })
    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))

    const rtmpSlots = createEmptyWorkspaceSlots()
    rtmpSlots.official = {
      ...rtmpSlots.official,
      status: 'error',
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: 'rtmps://edge.example.com:8443/',
        label: 'RTMP 主舞台',
        loop: false,
        viaProxy: false,
        platform: 'direct',
      },
      problem: { message: 'RTMP 连接中断', code: 'connection-failed' },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: false, playerPresented: false, slots: rtmpSlots }) })
      }
    })
    const retryBtn = await screen.findByRole('button', { name: '重试' })
    fireEvent.click(retryBtn)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.objectContaining({ kind: 'load-input' }))
  })

  it('hosts saved-room live notices and session notices in the unified top-right bar and syncs system notice preference', async () => {
    const featureSpy = vi.spyOn(apiClient, 'feature')
    const session = makeSession()
    render(<SessionProvider session={session}><StartWindow /></SessionProvider>)

    expect(featureSpy).toHaveBeenCalledWith('setSavedRoomSystemNotice', { enabled: session.snapshot.settings.savedRoomSystemNotice })

    act(() => {
      for (const listener of featureListeners) {
        listener({
          topic: 'saved-room-live',
          data: {
            id: 'fav-1',
            platform: 'douyu',
            name: '收藏主播',
            title: '决赛直播中',
            avatarUrl: null,
            url: 'https://www.douyu.com/6657',
            at: Date.now(),
          },
        })
      }
      session.notice('warn', '暂未对上，若两路差几十秒请多播一会儿再试')
      session.flush()
    })

    const region = screen.getByRole('region', { name: '通知栏' })
    expect(region).toContainElement(screen.getByRole('status', { name: '收藏主播（斗鱼）已开播' }))
    expect(region).toHaveTextContent('暂未对上，若两路差几十秒请多播一会儿再试')
  })

  it('hands off local updatingTool state once the player finishes updating and begins reloading', async () => {
    let finishDispatch!: () => void
    const origFeature = apiClient.feature.bind(apiClient)
    vi.spyOn(apiClient, 'feature').mockImplementation((method, args) => {
      if (method === 'dispatchPlayerAction' && (args as { kind?: string })?.kind === 'update-tool-and-retry') {
        return new Promise(resolve => {
          finishDispatch = () => resolve({ ok: true, value: { ok: true } } as never)
        })
      }
      return origFeature(method, args as never)
    })
    vi.spyOn(apiClient, 'getToolsStatus').mockResolvedValue({
      ok: true,
      value: {
        tools: [],
        provider: { available: false, source: 'none', version: '' },
        externalYtdlp: false,
        fixturesAvailable: false,
        bundledAvailable: true,
        update: {
          phase: 'downloading',
          downloadedBytes: 5_242_880,
          totalBytes: 10_485_760,
          bytesPerSecond: 1_048_576,
          downloadedVersion: '2026.12.06',
          message: '正在下载并校验…',
        },
      },
    })

    const session = makeSession()
    render(<SessionProvider session={session}><StartWindow /></SessionProvider>)
    const failedSlots = createEmptyWorkspaceSlots()
    failedSlots.official = {
      ...failedSlots.official,
      problem: {
        message: '暂时无法获取 YouTube 直播',
        code: 'upstream-error',
        platform: 'youtube',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: failedSlots }) })
      }
    })

    const updateBtn = await screen.findByRole('button', { name: '更新 yt-dlp 并重试' })
    fireEvent.click(updateBtn)
    expect(await screen.findByRole('progressbar', { name: 'yt-dlp 更新进度' })).toBeInTheDocument()

    // Player starts updating -> StartWindow hands off local updatingTool to remote updatingTool.
    const updatingSlots = createEmptyWorkspaceSlots()
    updatingSlots.official = { ...failedSlots.official, updatingTool: true }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: updatingSlots }) })
      }
    })
    expect(screen.getByRole('progressbar', { name: 'yt-dlp 更新进度' })).toBeInTheDocument()

    // Player finishes updating and enters reload (busy=true, updatingTool=false) while dispatchPlayerAction is still pending:
    // progress bar and global cancel button must disappear immediately.
    const reloadingSlots = createEmptyWorkspaceSlots()
    reloadingSlots.official = { ...failedSlots.official, updatingTool: false, busy: true }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: reloadingSlots }) })
      }
    })
    expect(screen.queryByRole('progressbar', { name: 'yt-dlp 更新进度' })).toBeNull()
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()

    await act(async () => { finishDispatch() })
  })

  it('preserves retryable login platform after a local StartWindow login failure and clears stale errors on remote source switch', async () => {
    const loginSpy = vi.spyOn(apiClient, 'login').mockResolvedValueOnce({
      ok: false,
      code: 'login-incomplete',
      message: 'Twitch 登录未完成，原账号已保留',
    })
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      return { ok: true, value: { ok: true } } as never
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))

    const failedSlots = createEmptyWorkspaceSlots()
    failedSlots.official = {
      ...failedSlots.official,
      status: 'error',
      sourceRevision: 2,
      login: 'twitch',
      problem: {
        message: 'Twitch 登录已失效',
        code: 'login-required',
        platform: 'twitch',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: failedSlots }) })
      }
    })

    // First login attempt fails locally; the retry button must remain available (not blanked out by own.problem).
    fireEvent.click(await screen.findByRole('button', { name: '登录 Twitch 并重试' }))
    expect(await screen.findByText(/Twitch 登录未完成/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登录 Twitch 并重试' })).toBeEnabled()
    expect(loginSpy).toHaveBeenCalledExactlyOnceWith('twitch')

    // Player independently switches to a different stream/revision -> stale local login error clears immediately.
    const switchedSlots = createEmptyWorkspaceSlots()
    switchedSlots.official = {
      ...switchedSlots.official,
      status: 'ready',
      sourceRevision: 3,
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/g3/index.m3u8',
        input: 'https://www.douyu.com/288016',
        label: '斗鱼 288016',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: switchedSlots }) })
      }
    })
    await waitFor(() => expect(screen.queryByText(/Twitch 登录未完成/)).toBeNull())
  })

  it('uses guarded reload-after-import when logging in from StartWindow on a playing stream and ignores stale completions', async () => {
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      return { ok: true, value: { ok: true } } as never
    })
    let resolveFirstLogin!: (value: { ok: true; value: { cookieCount: number; authKeysPresent: string[] } }) => void
    let resolveSecondLogin!: (value: { ok: false; code: string; message: string }) => void
    const loginSpy = vi.spyOn(apiClient, 'login')
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirstLogin = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecondLogin = resolve }))

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))

    const playingSlots = createEmptyWorkspaceSlots()
    playingSlots.official = {
      ...playingSlots.official,
      status: 'ready',
      sourceRevision: 5,
      login: 'twitch',
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/g5/index.m3u8',
        input: 'https://www.twitch.tv/eslcs',
        label: 'Twitch eslcs',
        loop: false,
        viaProxy: true,
        platform: 'twitch',
        sourceQuality: '720p60',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: playingSlots }) })
      }
    })

    // Rapid double-click on 登录 Twitch must only dispatch one login request (re-entrancy guard).
    const loginBtn = await screen.findByRole('button', { name: '登录 Twitch' })
    fireEvent.click(loginBtn)
    fireEvent.click(loginBtn)
    expect(loginSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirstLogin({ ok: true, value: { cookieCount: 1, authKeysPresent: ['auth-token'] } })
    })
    await waitFor(() => {
      expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
        kind: 'reload-after-import',
        role: 'official',
        platform: 'twitch',
        expectedSourceRevision: 5,
        expectedUrl: 'app://app/buffer/official/g5/index.m3u8',
        expectedQuality: '720p60',
      })
    })
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.objectContaining({ kind: 'retry' }))

    // Start a second login on revision 5, then Player switches to revision 6 before login fails:
    // the stale failure must NOT overwrite the new stream's state or dispatch reload/retry.
    const callsBeforeSecond = featureSpy.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: '登录 Twitch' }))
    expect(loginSpy).toHaveBeenCalledTimes(2)

    const nextSlots = createEmptyWorkspaceSlots()
    nextSlots.official = {
      ...playingSlots.official,
      sourceRevision: 6,
      login: null,
      descriptor: {
        ...playingSlots.official.descriptor!,
        url: 'app://app/buffer/official/g6/index.m3u8',
        sourceQuality: '1080p60',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: nextSlots }) })
      }
    })

    await act(async () => {
      resolveSecondLogin({ ok: false, code: 'login-incomplete', message: '旧登录失败不应覆盖新流' })
    })
    expect(screen.queryByText(/旧登录失败不应覆盖新流/)).toBeNull()
    expect(featureSpy.mock.calls.slice(callsBeforeSecond).filter(([m]) => m === 'dispatchPlayerAction')).toHaveLength(0)
  })

  it('clears a local StartWindow login failure and dispatches guarded reload-after-import after browser import on the error card', async () => {
    const profile = { id: 'e'.repeat(32), browser: 'edge' as const, browserName: 'Microsoft Edge', name: '个人', isDefault: true }
    vi.spyOn(apiClient, 'listBrowserImportProfiles').mockResolvedValue({ ok: true, value: { supported: true, profiles: [profile] } })
    vi.spyOn(apiClient, 'listDouyuAccounts').mockResolvedValue({ ok: true, value: { accounts: [], activeAccountId: null, revision: 0 } })
    vi.spyOn(apiClient, 'previewBrowserLogins').mockImplementation(async args => ({
      ok: true,
      value: {
        id: args.requestId,
        profile,
        expiresAt: Date.now() + 300000,
        accounts: [{ id: 't'.repeat(32), platform: 'twitch', state: 'ready', username: 'test-twitch', cookieCount: 2 }],
      },
    }))
    vi.spyOn(apiClient, 'importBrowserLogins').mockResolvedValue({
      ok: true,
      value: { outcomes: [{ platform: 'twitch', imported: true, message: '已导入账号' }] },
    })
    vi.spyOn(apiClient, 'login').mockResolvedValueOnce({
      ok: false,
      code: 'login-incomplete',
      message: 'Twitch 登录未完成，原账号已保留',
    })
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      return { ok: true, value: { ok: true } } as never
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))

    const playingSlots = createEmptyWorkspaceSlots()
    playingSlots.official = {
      ...playingSlots.official,
      status: 'ready',
      sourceRevision: 7,
      login: 'twitch',
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/g7/index.m3u8',
        input: 'https://www.twitch.tv/eslcs',
        label: 'Twitch eslcs',
        loop: false,
        viaProxy: true,
        platform: 'twitch',
        sourceQuality: '720p60',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: playingSlots }) })
      }
    })

    // 1. Trigger local login failure in StartWindow on a playing anonymous Twitch stream.
    fireEvent.click(await screen.findByRole('button', { name: '登录 Twitch' }))
    expect(await screen.findByText(/Twitch 登录未完成/)).toBeInTheDocument()

    // 2. Click 从浏览器导入 directly on the error card and finish import -> must clear error AND reload Player stream.
    fireEvent.click(await screen.findByRole('button', { name: '从浏览器导入' }))
    await screen.findByRole('dialog', { name: '从浏览器导入 Twitch 账号' })
    await waitFor(() => expect(screen.getByRole('button', { name: '识别账号' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '识别账号' }))
    fireEvent.click(await screen.findByRole('button', { name: '导入账号' }))

    await waitFor(() => {
      expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
        kind: 'reload-after-import',
        role: 'official',
        platform: 'twitch',
        expectedSourceRevision: 7,
        expectedUrl: 'app://app/buffer/official/g7/index.m3u8',
        expectedQuality: '720p60',
      })
    })
    await waitFor(() => expect(screen.queryByText(/Twitch 登录未完成/)).toBeNull())
  })

  it('ignores a stale pre-playerOpen browser-import callback if Player opens and loads a different healthy stream mid-import', async () => {
    const profile = { id: 'e'.repeat(32), browser: 'edge' as const, browserName: 'Microsoft Edge', name: '个人', isDefault: true }
    vi.spyOn(apiClient, 'listBrowserImportProfiles').mockResolvedValue({ ok: true, value: { supported: true, profiles: [profile] } })
    vi.spyOn(apiClient, 'listDouyuAccounts').mockResolvedValue({ ok: true, value: { accounts: [], activeAccountId: null, revision: 0 } })
    vi.spyOn(apiClient, 'previewBrowserLogins').mockImplementation(async args => ({
      ok: true,
      value: {
        id: args.requestId,
        profile,
        expiresAt: Date.now() + 300000,
        accounts: [{ id: 't'.repeat(32), platform: 'twitch', state: 'ready', username: 'test-twitch', cookieCount: 2 }],
      },
    }))
    vi.spyOn(apiClient, 'importBrowserLogins').mockResolvedValue({
      ok: true,
      value: { outcomes: [{ platform: 'twitch', imported: true, message: '已导入账号' }] },
    })
    vi.spyOn(apiClient, 'login').mockResolvedValueOnce({
      ok: false,
      code: 'login-incomplete',
      message: 'Twitch 登录未完成',
    })
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method, args) => {
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      if (method === 'dispatchPlayerAction' && (args as { kind?: string })?.kind === 'load-input') {
        return { ok: true, value: { ok: false } } as never
      }
      return { ok: true, value: { ok: true } } as never
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))

    // Pre-playerOpen state: user submits Twitch (sets asked.current), gets login-required slot without sourceRevision.
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.twitch.tv/eslcs' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', expect.objectContaining({ kind: 'load-input', role: 'official' })))

    const preOpenSlots = createEmptyWorkspaceSlots()
    preOpenSlots.official = {
      ...preOpenSlots.official,
      status: 'empty',
      login: 'twitch',
      problem: null,
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: false, slots: preOpenSlots }) })
      }
    })

    // Trigger local login failure so SourceIssue renders 从浏览器导入 without a sourceRevision.
    fireEvent.click(await screen.findByRole('button', { name: '登录 Twitch' }))
    expect(await screen.findByText(/Twitch 登录未完成/)).toBeInTheDocument()

    // Open 从浏览器导入 (captures pre-playerOpen state), then before clicking 导入账号, Player opens with another healthy stream!
    fireEvent.click(await screen.findByRole('button', { name: '从浏览器导入' }))
    await screen.findByRole('dialog', { name: '从浏览器导入 Twitch 账号' })
    await waitFor(() => expect(screen.getByRole('button', { name: '识别账号' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '识别账号' }))
    const importBtn = await screen.findByRole('button', { name: '导入账号' })

    const newerSlots = createEmptyWorkspaceSlots()
    newerSlots.official = {
      ...newerSlots.official,
      status: 'ready',
      sourceRevision: 1,
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/g1/index.m3u8',
        input: 'https://www.douyu.com/288016',
        label: '斗鱼 288016',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
      },
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: true, slots: newerSlots }) })
      }
    })

    const callsBeforeImport = featureSpy.mock.calls.length
    fireEvent.click(importBtn)
    await waitFor(() => expect(screen.getByText(/已导入账号/)).toBeInTheDocument())
    expect(featureSpy.mock.calls.slice(callsBeforeImport).filter(([m]) => m === 'dispatchPlayerAction')).toHaveLength(0)
  })

  function createStrictFeatureMock(
    overrides: Partial<Record<string, (args: unknown) => Promise<unknown>>>,
  ) {
    return vi.spyOn(apiClient, 'feature').mockImplementation(async (method, args) => {
      const handler = overrides[method]
      if (handler) return await handler(args) as never
      if (method === 'getWorkspaceState') return { ok: true, value: makeWorkspace() } as never
      if (method === 'setSavedRoomSystemNotice') return { ok: true, value: undefined } as never
      if (method === 'getPendingPluginInstall') return { ok: true, value: null } as never
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'getOnboardingBootstrap') return { ok: true, value: { completed: true } } as never
      if (method === 'getCs2Schedule') return { ok: true, value: { matches: [], updatedAt: 0 } } as never
      if (method === 'getAppUpdateState') return { ok: true, value: { phase: 'idle' } } as never
      if (method === 'getDanmakuFeatures') return { ok: true, value: { room: null } } as never
      if (method === 'getPluginLogs') return { ok: true, value: [] } as never
      throw new Error(`Unexpected apiClient.feature call: ${method} (${JSON.stringify(args)})`)
    })
  }

  it('shows missing-plugin guidance in StartWindow for pure-core mode and opens SettingsSheet directly to plugins section', async () => {
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'idle',
      crashCount: 0,
      plugins: [],
      platforms: [],
      builtinPlatformsEnabled: false,
    })
    const featureSpy = createStrictFeatureMock({
      getPluginsState: async () => ({ ok: true, value: pluginHost.getSnapshot().runtime }),
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('YouTube 需要先安装或启用对应的 .fy 平台插件')
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.anything())
    expect(screen.queryByRole('button', { name: /登录 YouTube/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '前往「设置 > 插件」' }))
    const settingsDialog = await screen.findByRole('dialog', { name: '设置' })
    expect(settingsDialog).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '插件' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: '导入插件包 (.fy)' })).toBeInTheDocument()
  })

  it('classifies dynamic 7th platform URLs through StartWindow -> Player with exact mocktv platform id and renders remote plugin-required guidance', async () => {
    pluginHost.applyRuntimeSnapshot({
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
    })
    const dispatchedActions: unknown[] = []
    const featureSpy = createStrictFeatureMock({
      dispatchPlayerAction: async (args) => {
        dispatchedActions.push(args)
        return { ok: true, value: { ok: true } }
      },
    })

    const startView = render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://live.mocktv.example/room99' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    await waitFor(() => expect(dispatchedActions).toEqual([{
      kind: 'load-input',
      role: 'official',
      input: 'https://live.mocktv.example/room99',
    }]))

    // Remote Player reporting plugin-required must show plugin button without offering login retry.
    const failedSlots = createEmptyWorkspaceSlots()
    failedSlots.official = {
      ...failedSlots.official,
      problem: { message: '哔哩哔哩 需要先安装或启用对应的 .fy 平台插件', code: 'plugin-required', platform: 'bilibili' },
      login: 'bilibili',
    }
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'workspace', data: makeWorkspace({ playerOpen: true, playerPresented: false, slots: failedSlots }) })
      }
    })
    expect(await screen.findByRole('button', { name: '前往「设置 > 插件」' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /登录哔哩哔哩/ })).toBeNull()
    startView.unmount()

    // Execute the exact dispatched load-input command inside split-mode Player Studio and verify
    // the exact 7th-platform ID 'mocktv' (NOT 'direct') reaches apiClient.resolve.
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: false,
        failure: { code: 'not-live', message: 'MockTV 当前未开播' },
      },
    })
    featureSpy.mockRestore()
    createStrictFeatureMock({
      reportPlayerReady: async () => ({ ok: true, value: [{ id: 'cmd-mocktv-1', action: dispatchedActions[0] }] }),
      presentPlayerWindow: async () => ({ ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true }) }),
      reportPlayerWorkspace: async () => ({ ok: true, value: makeWorkspace({ playerOpen: true }) }),
      completePlayerCommand: async () => ({ ok: true, value: { accepted: true } }),
    })

    render(<SessionProvider session={makeSession()}><Studio windowMode="split" /></SessionProvider>)
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy.mock.calls[0]?.[0]).toBe('https://live.mocktv.example/room99')
    expect(resolveSpy.mock.calls[0]?.[1]).toBe('mocktv')
    expect(resolveSpy.mock.calls[0]?.[2]).toBe('official')
  })

  it('waits for cold-start pluginHost catalog in StartWindow even when a platform URL ends with a media extension like @example.ts, while explicit direct streams proceed immediately', async () => {
    let resolvePluginsState!: (value: unknown) => void
    const featureSpy = createStrictFeatureMock({
      getPluginsState: () => new Promise((resolve) => { resolvePluginsState = resolve }),
      dispatchPlayerAction: async () => ({ ok: true, value: { ok: true } }),
    })

    pluginHost.resetForTest()
    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/@example.ts' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    // Must wait for initial plugin catalog instead of skipping wait because of `.ts` suffix.
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.anything())

    // Explicit direct media URL on commentary slot must NOT wait for pluginHost catalog.
    fireEvent.click(screen.getByRole('radio', { name: /^解说/ }))
    fireEvent.change(field, { target: { value: 'https://cdn.example.com/live/stream.m3u8' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'commentary',
      input: 'https://cdn.example.com/live/stream.m3u8',
    }))

    resolvePluginsState({
      ok: true,
      value: {
        safeMode: false,
        hostState: 'idle',
        crashCount: 0,
        plugins: [],
        platforms: [],
        builtinPlatformsEnabled: false,
      },
    })

    expect(await screen.findByRole('alert')).toHaveTextContent('YouTube 需要先安装或启用对应的 .fy 平台插件')
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.objectContaining({ role: 'official' }))
  })

  it('replays locally intercepted missing-plugin submission B instead of remote retry of A when player is already open', async () => {
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'idle',
      crashCount: 0,
      plugins: [],
      platforms: [],
      builtinPlatformsEnabled: false,
    })
    const activeSlots = createEmptyWorkspaceSlots()
    activeSlots.official = {
      ...activeSlots.official,
      status: 'ready',
      firstFrame: true,
      sourceRevision: 4,
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/g4/index.m3u8',
        input: 'https://www.douyu.com/6979222',
        label: '斗鱼 6979222',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
      },
    }
    const featureSpy = createStrictFeatureMock({
      getWorkspaceState: async () => ({ ok: true, value: makeWorkspace({ playerOpen: true, playerPresented: true, slots: activeSlots }) }),
      dispatchPlayerAction: async () => ({ ok: true, value: { ok: true } }),
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    await waitFor(() => expect(screen.getByText('斗鱼 6979222')).toBeInTheDocument())

    // Player is already open with Douyu A; user submits YouTube B while plugin is missing.
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('YouTube 需要先安装或启用对应的 .fy 平台插件')
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.anything())

    // User installs/enables YouTube plugin and clicks 重试 -> must dispatch load-input for B, NOT remote retry of A!
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          {
            id: 'youtube',
            label: 'YouTube',
            ownerPluginId: 'fy1.youtube',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: ['youtube.com', 'youtu.be'],
            mediaHosts: [],
            capabilities: ['stream'],
          },
        ],
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'official',
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
    }))
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', { kind: 'retry', role: 'official' })
  })

  it('does not attach a login recovery button on plain IPC/transport failures in StartWindow', async () => {
    createStrictFeatureMock({
      dispatchPlayerAction: async () => ({ ok: false, code: 'busy', message: '已有操作正在执行，请稍后重试' }),
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/123456' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('已有操作正在执行，请稍后重试')
    expect(screen.queryByRole('button', { name: /登录哔哩哔哩/ })).toBeNull()
  })

  it('blocks unowned mainstream URLs with plugin-required even when ytdlp-generic is enabled, routes unknown websites to fallback, and preserves custom direct headers', async () => {
    const fallbackPlatform = {
      id: 'ytdlp-generic',
      label: '通用取流',
      ownerPluginId: 'fy1.platform-ytdlp-generic',
      ownerGeneration: 1,
      source: 'plugin' as const,
      state: 'ready' as const,
      domains: [],
      mediaHosts: [],
      capabilities: ['stream' as const],
      isFallback: true,
    }
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'running',
      crashCount: 0,
      plugins: [],
      platforms: [fallbackPlatform],
      builtinPlatformsEnabled: false,
    })
    const featureSpy = createStrictFeatureMock({
      dispatchPlayerAction: async () => ({ ok: true, value: { ok: true } }),
    })

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })

    // 1. Pure-core + ONLY fallback plugin: disabled/uninstalled mainstream Twitch URL MUST show explicit `plugin-required` (NEVER hijacked to ytdlp-generic).
    fireEvent.change(field, { target: { value: 'https://twitch.tv/shroud' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    const twitchAlert = await screen.findByRole('alert')
    expect(twitchAlert).toHaveTextContent('Twitch 需要先安装或启用对应的 .fy 平台插件')
    expect(twitchAlert).toHaveTextContent('恢复预装插件')
    expect(featureSpy).not.toHaveBeenCalledWith('dispatchPlayerAction', expect.objectContaining({ input: 'https://twitch.tv/shroud' }))

    // 2. Unknown website URL (`kick.com`) routes cleanly to `ytdlp-generic` without plugin-required block.
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    fireEvent.change(field, { target: { value: 'https://kick.com/xqc' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'official',
      input: 'https://kick.com/xqc',
    }))
    expect(screen.queryByRole('alert')).toBeNull()

    // 3. Extensionless HTTP direct URL with custom Referer header stays `'direct'` and preserves headers on dispatch!
    fireEvent.change(field, { target: { value: 'http://cdn.example.com/live' } })
    fireEvent.click(screen.getByRole('button', { name: '纯流选项' }))
    const refererInput = screen.getByRole('textbox', { name: '直链 Referer' })
    fireEvent.change(refererInput, { target: { value: 'https://origin.example/page' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'commentary',
      input: 'http://cdn.example.com/live',
      direct: { headers: { Referer: 'https://origin.example/page' } },
    }))

    // 4. After removing the fallback plugin, Twitch URL still shows pure-core `plugin-required` alert.
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'idle',
        crashCount: 0,
        plugins: [],
        platforms: [],
        builtinPlatformsEnabled: false,
      })
    })
    fireEvent.change(field, { target: { value: 'https://twitch.tv/shroud' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Twitch 需要先安装或启用对应的 .fy 平台插件')
  })

  it('waits for cold-start pluginHost catalog before rejecting potential custom plugin subdomains in StartWindow, while explicit direct URLs dispatch immediately', async () => {
    let resolvePluginsState!: (value: { ok: true; value: unknown }) => void
    const featureSpy = createStrictFeatureMock({
      getPluginsState: () => new Promise((resolve) => { resolvePluginsState = resolve as typeof resolvePluginsState }),
      dispatchPlayerAction: async () => ({ ok: true, value: { ok: true } }),
    })

    pluginHost.resetForTest()
    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)

    render(<SessionProvider session={makeSession()}><StartWindow /></SessionProvider>)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })

    // 1. Explicit direct media dispatches immediately without waiting for delayed getPluginsState.
    fireEvent.change(field, { target: { value: 'https://cdn.example.com/live/stream.m3u8' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'official',
      input: 'https://cdn.example.com/live/stream.m3u8',
    }))

    // 2. Subdomain initially classified as `unsupported-page` waits for catalog and succeeds on first submit.
    fireEvent.change(field, { target: { value: 'https://player.twitch.tv/?channel=shroud' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => {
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
    })

    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('dispatchPlayerAction', {
      kind: 'load-input',
      role: 'commentary',
      input: 'https://player.twitch.tv/?channel=shroud',
    }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
