/**
 * The studio's own rules: which side a pasted link goes to, how the crossfader splits two
 * volumes, and which way "回退画面 / 快进画面" moves the offset. Mounted under StrictMode for
 * the same reason the player always has been — the media mounts must survive a remount.
 */

import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { apiClient } from '../app/apiClient'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Session } from '../app/session'
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../app/settings'
import { SessionProvider } from '../app/SessionContext'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { EmbeddedLoginState } from '../../electron/embeddedLoginContracts'
import { primeMediaElement } from '../test/setup'
import { sourceDanmakuRoom } from '../core/sourceDanmaku'
import { parseRoomInput, roomFromInput, sourceTitle, SourceLoaderProvider } from './sources'
import { shouldKeepParkedVideoLive, Studio } from './Studio'
import { balanceOf, volumesFor } from './transport'
import { AutoAlign, startAutoAlign } from './sync'
import { Intake } from './Intake'
import { pluginHost } from '../plugins/pluginHost'
import { douyuLiveStore } from './douyu/useDouyu'
import { giftSessionStore } from './gifts/giftSessionStore'
import * as douyuPilotFrontend from '../../plugins/douyu-ex-pilot/src/frontend/index'
import * as platformDouyuFrontend from '../../plugins/platform-douyu/src/frontend/index'

const sessions: Session[] = []
const embeddedLoginListeners = new Set<(state: EmbeddedLoginState | null) => void>()
const featureListeners = new Set<Parameters<NonNullable<StreamSyncerBridge['subscribeFeatures']>>[0]>()
let mockEnhancedPipState: Record<string, unknown> = { phase: 'closed', streamId: null, audioOwner: 'main' }
let mockEnhancedPipHandler: (() => Promise<unknown>) | null = null

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function renderStudio(session: Session): ReturnType<typeof render> {
  return render(<StrictMode><SessionProvider session={session}><Studio /></SessionProvider></StrictMode>)
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
  giftSessionStore.resetForTest()
  embeddedLoginListeners.clear()
  featureListeners.clear()
  mockEnhancedPipState = { phase: 'closed', streamId: null, audioOwner: 'main' }
  mockEnhancedPipHandler = null
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      if (method === 'getEnhancedPip') {
        if (mockEnhancedPipHandler) return await mockEnhancedPipHandler()
        return { ok: true, value: mockEnhancedPipState }
      }
      if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: (listener) => {
      featureListeners.add(listener)
      return () => { featureListeners.delete(listener) }
    },
    subscribeEmbeddedLogin: (listener) => {
      embeddedLoginListeners.add(listener)
      return () => { embeddedLoginListeners.delete(listener) }
    },
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  giftSessionStore.resetForTest()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.unstubAllGlobals()
})

describe('typed rooms', () => {
  it('leaves a bare number to the viewer and reads a platform prefix', () => {
    expect(parseRoomInput('6979222')).toEqual({ room: '6979222', platform: null })
    expect(parseRoomInput('b 21452505')).toEqual({ room: '21452505', platform: 'bilibili' })
    expect(parseRoomInput('斗鱼9999')).toEqual({ room: '9999', platform: 'douyu' })
    expect(parseRoomInput('虎牙 660000')).toEqual({ room: '660000', platform: 'huya' })
    expect(parseRoomInput('huya:kpl')).toEqual({ room: 'kpl', platform: 'huya' })
    expect(parseRoomInput('hy lpl')).toEqual({ room: 'lpl', platform: 'huya' })
    expect(parseRoomInput('kpl')).toEqual({ room: 'kpl', platform: null })
    expect(parseRoomInput('huya:room-name')).toEqual({ room: 'room-name', platform: 'huya' })
    expect(parseRoomInput('huya-room')).toEqual({ room: 'huya-room', platform: null })
    expect(parseRoomInput('room-name')).toEqual({ room: 'room-name', platform: null })
    expect(parseRoomInput('huya ' + 'a'.repeat(65))).toBeNull()
    expect(parseRoomInput('https://www.huya.com/kpl')).toBeNull()
    expect(parseRoomInput('https://www.douyu.com/9999')).toBeNull()
  })

  it('names a room by what was typed, not by the id it resolved to', () => {
    expect(roomFromInput('https://www.douyu.com/9999')).toBe('9999')
    expect(roomFromInput('https://www.douyu.com/topic/xyz?rid=288016')).toBe('288016')
    expect(roomFromInput('https://live.bilibili.com/21452505?spm=1')).toBe('21452505')
    expect(roomFromInput('https://m.huya.com/kpl?from=share')).toBe('kpl')
    expect(roomFromInput('https://www.huya.com/room-name')).toBe('room-name')
    expect(sourceTitle({ kind: 'hls', url: 'x', input: 'huya.com/kpl', label: '虎牙 660000', loop: false, viaProxy: false, platform: 'huya', sourceRoom: '660000' })).toBe('虎牙 kpl')
    const douyu = { kind: 'hls' as const, url: 'x', input: 'douyu.com/9999', label: '斗鱼 6979222', loop: false, viaProxy: true, platform: 'douyu' as const, sourceRoom: '6979222' }
    expect(sourceTitle(douyu)).toBe('斗鱼 9999')
    expect(sourceTitle({ ...douyu, input: 'douyu.com/6979222', displayRoom: '6657' })).toBe('斗鱼 6657')
    expect(sourceTitle({ ...douyu, input: 'douyu.com/6979222', displayRoom: '6657', streamerName: '玩机器丶Machine' })).toBe('斗鱼 玩机器丶Machine')
    // Display-only displayRoom must never hijack Huya danmaku subscription key when canonical sourceRoom is absent.
    expect(sourceDanmakuRoom({
      kind: 'hls', url: 'x', input: 'https://www.huya.com/123', label: '虎牙 456',
      loop: false, viaProxy: false, platform: 'huya', displayRoom: '456',
    })).toEqual({ key: 'huya:123', name: '456', platform: 'huya' })
  })

  it('does not say the platform twice', () => {
    expect(sourceTitle({ kind: 'hls', url: 'x', input: 'https://www.youtube.com/watch?v=a', label: 'YouTube 直播', loop: false, viaProxy: false, platform: 'youtube' }))
      .toBe('YouTube 直播')
  })
})

describe('the balance slider', () => {
  it('plays both at full in the middle and silences the far side at each end', () => {
    expect(volumesFor(0)).toEqual({ official: 1, commentary: 1 })
    expect(volumesFor(1)).toEqual({ official: 0, commentary: 1 })
    expect(volumesFor(-1)).toEqual({ official: 1, commentary: 0 })
    expect(volumesFor(0.25)).toEqual({ official: 0.75, commentary: 1 })
  })

  it('reads back the position it set', () => {
    for (const position of [-1, -0.4, 0, 0.3, 1]) {
      const { official, commentary } = volumesFor(position)
      expect(balanceOf(official, commentary)).toBeCloseTo(position, 2)
    }
  })
})

describe('the studio', () => {
  it('opens native-login cards above settings and keeps the login visible when settings closes', async () => {
    renderStudio(makeSession())
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const settings = await screen.findByRole('dialog', { name: '设置' })
    fireEvent.click(within(within(settings).getByRole('tablist', { name: '设置分区' })).getByRole('tab', { name: '账号' }))
    fireEvent.click(within(within(settings).getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '哔哩哔哩' }))
    expect(await screen.findByText('哔哩哔哩账号')).toBeInTheDocument()
    const login = vi.spyOn(apiClient, 'login').mockResolvedValue({ ok: false, code: 'login-cancelled', message: '登录已取消' })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    await waitFor(() => expect(login).toHaveBeenCalledWith('bilibili'))
    act(() => {
      for (const listener of embeddedLoginListeners) listener({ id: 'settings-login', platform: 'bilibili', purpose: 'login', phase: 'loading' })
    })
    expect(screen.getByRole('dialog', { name: '哔哩哔哩登录' })).toBeInTheDocument()
    fireEvent.click(settings.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!)
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
    expect(screen.getByRole('dialog', { name: '哔哩哔哩登录' })).toBeInTheDocument()
    act(() => { for (const listener of embeddedLoginListeners) listener(null) })
    expect(screen.queryByRole('dialog', { name: '哔哩哔哩登录' })).toBeNull()
  })

  it('starts repeated alignment requests without an adapting notice', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role))
    }
    session.flush()
    vi.spyOn(session, 'syncNow').mockResolvedValue({} as Awaited<ReturnType<Session['syncNow']>>)
    const notice = vi.spyOn(session, 'notice')
    startAutoAlign(session)
    startAutoAlign(session)
    await flush()
    expect(notice).not.toHaveBeenCalled()
    expect(session.syncNow).toHaveBeenCalledTimes(2)
  })

  it('keeps the player chrome hidden during shortcut, pointer-leave and scheduled alignment runs', async () => {
    vi.useFakeTimers()
    try {
      let releaseSample!: () => void
      const session = new Session({
        measureFrames: () => new Promise(resolve => {
          releaseSample = () => resolve({ samples: { official: 0, commentary: 0 }, message: '已取消' })
        }),
      })
      sessions.push(session)
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
          input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
        primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
      }
      await session.setPlaying(true)
      session.flush()

      const { container } = renderStudio(session)
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      const theater = container.querySelector('main.theater') as HTMLElement
      // Let the initial 3.2 s idle timer hide the chrome.
      await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
      expect(theater).toHaveAttribute('data-chrome', 'off')

      // Pressing shortcut A (even when focus sits inside .theater) must not reveal chrome.
      theater.tabIndex = -1
      theater.focus()
      await act(async () => {
        fireEvent.keyDown(theater, { code: 'KeyA', key: 'a', bubbles: true })
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(session.snapshot.autoSync.phase).toBe('sampling')
      expect(theater).toHaveAttribute('data-chrome', 'off')

      // Moving pointer into theater reveals chrome; while aligning is active, neither idle nor leaving auto-hides it.
      fireEvent.pointerMove(theater)
      expect(theater).toHaveAttribute('data-chrome', 'on')
      await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
      expect(theater).toHaveAttribute('data-chrome', 'on')
      fireEvent.pointerLeave(theater)
      expect(theater).toHaveAttribute('data-chrome', 'on')

      // Once alignment ends, the normal idle auto-hide resumes cleanly.
      await act(async () => {
        session.cancelAutoSync()
        releaseSample?.()
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(theater).toHaveAttribute('data-chrome', 'on')
      await act(async () => { await vi.advanceTimersByTimeAsync(3300) })
      expect(theater).toHaveAttribute('data-chrome', 'off')

      // Scheduled periodic alignment also runs without waking the dock or topbar.
      session.setAutoSyncInterval(15)
      session.setAutoSyncEnabled(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(15_100) })
      expect(session.snapshot.autoSync.phase).toBe('sampling')
      expect(theater).toHaveAttribute('data-chrome', 'off')
      session.cancelAutoSync()
      releaseSample?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens frame-matching settings directly from the alignment options menu', async () => {
    const session = makeSession()
    renderStudio(session)
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    fireEvent.click(screen.getByRole('button', { name: '调整匹配区域' }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    expect(within(dialog).getByRole('tabpanel', { name: '画面匹配' })).toBeInTheDocument()
  })

  it('keeps Intake open until both pictures are ready, allowing manual entry via the start button with one source', async () => {
    const session = makeSession()
    let presentCommentary!: () => void
    let presentOfficial!: () => void
    Object.defineProperty(session.engine.element('commentary'), 'requestVideoFrameCallback', {
      configurable: true, value: (callback: () => void) => { presentCommentary = callback; return 1 },
    })
    Object.defineProperty(session.engine.element('official'), 'requestVideoFrameCallback', {
      configurable: true, value: (callback: () => void) => { presentOfficial = callback; return 2 },
    })
    renderStudio(session)
    await flush()
    await act(async () => {
      await session.loadSource('commentary', { kind: 'progressive', url: 'https://example.test/commentary.mp4',
        input: 'commentary.mp4', label: '解说', loop: false, viaProxy: false })
      primeMediaElement(session.engine.element('commentary'))
      session.flush()
    })
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
    act(() => { presentCommentary(); session.flush() })
    expect(session.snapshot.media.commentary.firstFrame).toBe(true)
    expect(session.snapshot.media.official.status).toBe('empty')
    // Single stream alone does not auto-close Intake; user may click 开始观看 or add the other stream.
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开始观看' })).toBeInTheDocument()

    await act(async () => {
      await session.loadSource('official', { kind: 'progressive', url: 'https://example.test/official.mp4',
        input: 'official.mp4', label: '画面', loop: false, viaProxy: false })
      primeMediaElement(session.engine.element('official'))
      session.flush()
    })
    act(() => { presentOfficial(); session.flush() })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '添加直播间' })).not.toBeInTheDocument())
  })

  it('keeps alignment and its shortcut disabled until both synchronization buffers are ready', async () => {
    let publish!: Parameters<typeof apiClient.subscribeBuffer>[0]
    const subscribe = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => { publish = listener; return () => {} })
    try {
      const session = makeSession()
      const sync = vi.spyOn(session, 'syncNow').mockResolvedValue({} as Awaited<ReturnType<Session['syncNow']>>)
      render(<SessionProvider session={session}><AutoAlign /></SessionProvider>)
      await act(async () => {
        for (const role of ['official', 'commentary'] as const) {
          await session.loadSource(role, { kind: 'progressive', url: `app://app/buffer/${role}/index.m3u8`,
            input: role, label: role, loop: false, viaProxy: false })
          primeMediaElement(session.engine.element(role), { duration: Infinity, seekableEnd: 2 })
          publish({ role, state: 'buffering', hasVideo: true, completeSegments: 1, seconds: 2 })
        }
        session.flush()
      })
      expect(screen.getByRole('button', { name: '准备中' })).toBeDisabled()
      act(() => startAutoAlign(session))
      expect(sync).not.toHaveBeenCalled()
      await act(async () => {
        expect(await session.autoSync.dryRun({ official: 0, commentary: 0 })).toMatchObject({
          applied: false, failure: { kind: 'not-ready', message: '请等待两路播放和缓冲就绪' },
        })
      })
      act(() => {
        publish({ role: 'official', state: 'ready', hasVideo: true, completeSegments: 2, seconds: 4 })
        session.flush()
      })
      expect(screen.getByRole('button', { name: '准备中' })).toBeDisabled()
      act(() => {
        publish({ role: 'commentary', state: 'ready', hasVideo: true, completeSegments: 2, seconds: 4 })
        session.flush()
      })
      expect(screen.getByRole('button', { name: '自动对齐' })).toBeEnabled()
      expect(screen.queryByText('适配中')).toBeNull()
      expect(screen.queryByText(/对不准时可手动微调/)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '自动对齐' }))
      expect(sync).toHaveBeenCalledTimes(1)
    } finally { subscribe.mockRestore() }
  })

  it('keeps an explicitly reopened source dialog available while an existing picture is visible', async () => {
    const session = makeSession()
    let present!: () => void
    Object.defineProperty(session.engine.element('commentary'), 'requestVideoFrameCallback', {
      configurable: true, value: (callback: () => void) => { present = callback; return 1 },
    })
    await session.loadSource('commentary', { kind: 'progressive', url: 'https://example.test/commentary.mp4',
      input: 'commentary.mp4', label: '解说', loop: false, viaProxy: false })
    primeMediaElement(session.engine.element('commentary'))
    present()
    session.flush()
    const close = vi.fn()
    render(<SessionProvider session={session}><SourceLoaderProvider>
      <Intake onClose={close} onSchedule={() => {}} />
    </SourceLoaderProvider></SessionProvider>)
    await flush()
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '开始观看' }))
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('opens on the paste screen when nothing is loaded', async () => {
    renderStudio(makeSession())
    await flush()
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
    expect(screen.getByLabelText('直播间链接')).toBeInTheDocument()
  })

  it.each(['intake', 'player'] as const)('ignores file drops across the %s and prevents file navigation', async mode => {
    const session = makeSession()
    const load = vi.spyOn(session, 'loadSource')
    const resolve = vi.spyOn(apiClient, 'resolve')
    try {
      const { container } = renderStudio(session)
      await flush()
      if (mode === 'player') fireEvent.click(screen.getByRole('button', { name: '跳过' }))
      const targets = [container.querySelector('video')!, document.body]
      if (mode === 'intake') targets.push(screen.getByRole('textbox', { name: '直播间链接' }))
      for (const target of targets) {
        const dataTransfer = { types: ['Files'], files: [new File(['video'], 'dropped.mp4', { type: 'video/mp4' })] }
        expect(fireEvent.dragOver(target, { dataTransfer })).toBe(false)
        expect(fireEvent.drop(target, { dataTransfer })).toBe(false)
      }
      expect(load).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(session.snapshot.media.official.status).toBe('empty')
      expect(session.snapshot.media.commentary.status).toBe('empty')
      expect(screen.queryByText(/已拖入|dropped.mp4/)).toBeNull()
      expect(screen.queryByRole('dialog', { name: '添加直播间' }) !== null).toBe(mode === 'intake')
    } finally {
      load.mockRestore()
      resolve.mockRestore()
    }
  })

  it('leaves text drag events alone and releases file guards on unmount', async () => {
    const { unmount } = renderStudio(makeSession())
    await flush()
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ['text/plain'], files: [] } })).toBe(true)
    unmount()
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ['Files'], files: [] } })).toBe(true)
  })

  it('mounts both media elements and keeps them through a StrictMode remount', async () => {
    const { container } = renderStudio(makeSession())
    await flush()
    const roles = [...container.querySelectorAll('video')].map((video) => video.dataset.role).sort()
    expect(roles).toEqual(['commentary', 'official'])
  })

  it('fuses the main/secondary swap button between source chips and restores a hidden preview from the chip popover', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test' })
    }
    session.flush()
    renderStudio(session)
    await flush()

    const hidePreview = { name: '隐藏小画面' }
    const officialChip = screen.getByRole('button', { name: /^画面：/ })
    const commentaryChip = screen.getByRole('button', { name: /^解说：/ })
    const swapButton = screen.getByRole('button', { name: '切换主副画面' })
    expect(swapButton).toBeEnabled()
    expect(swapButton).toHaveAttribute('title', '切换主副画面')
    expect(officialChip.closest('.chip-wrap')?.nextElementSibling).toBe(swapButton)
    expect(swapButton.nextElementSibling).toBe(commentaryChip.closest('.chip-wrap'))
    expect(screen.queryByRole('button', { name: '显示小画面' })).not.toBeInTheDocument()

    // Clicking the middle fused swap button toggles main and secondary roles cleanly
    // while both sides keep their fixed-width 主/副 badge so the middle button never shifts.
    expect(officialChip).toHaveAttribute('data-main', 'true')
    expect(commentaryChip).toHaveAttribute('data-main', 'false')
    expect(within(officialChip).getByText('主')).toHaveClass('chip-main', 'is-main')
    expect(within(commentaryChip).getByText('副')).toHaveClass('chip-main', 'is-secondary')

    fireEvent.click(swapButton)
    await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))
    expect(officialChip).toHaveAttribute('data-main', 'false')
    expect(commentaryChip).toHaveAttribute('data-main', 'true')
    expect(within(officialChip).getByText('副')).toHaveClass('chip-main', 'is-secondary')
    expect(within(commentaryChip).getByText('主')).toHaveClass('chip-main', 'is-main')

    fireEvent.click(swapButton)
    await waitFor(() => expect(session.snapshot.mainRole).toBe('official'))
    expect(within(officialChip).getByText('主')).toHaveClass('chip-main', 'is-main')
    expect(within(commentaryChip).getByText('副')).toHaveClass('chip-main', 'is-secondary')

    // Hiding the secondary preview no longer inserts a topbar "显示小画面" button; it is restored via the popover switch.
    fireEvent.click(screen.getByRole('button', hidePreview))
    expect(screen.queryByRole('button', hidePreview)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '显示小画面' })).not.toBeInTheDocument()

    fireEvent.click(commentaryChip)
    expect(commentaryChip).toHaveAttribute('aria-expanded', 'true')
    const panel = screen.getByRole('dialog', { name: '解说片源' })
    const previewSwitch = within(panel).getByRole('switch', { name: '显示小画面' })
    expect(previewSwitch).not.toBeChecked()
    fireEvent.click(previewSwitch)
    expect(screen.getByRole('button', { name: '将解说切换为主画面' })).toBeVisible()

    // Removing one side disables the middle swap button without breaking the capsule.
    fireEvent.click(within(panel).getByRole('button', { name: '移除' }))
    await waitFor(() => expect(commentaryChip).toHaveAttribute('data-status', 'empty'))
    expect(screen.getByRole('button', { name: '切换主副画面' })).toBeDisabled()
  })

  it('can be skipped into an empty player, with a way back to adding sources', async () => {
    renderStudio(makeSession())
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    expect(screen.queryByRole('dialog', { name: '添加直播间' })).toBeNull()
    // Manual alignment controls are hidden by default; auto-align stays disabled until both sides load.
    expect(screen.queryByRole('button', { name: '回退画面' })).toBeNull()
    expect(screen.queryByRole('button', { name: '回退解说' })).toBeNull()
    expect(screen.getByRole('button', { name: '准备中' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '添加直播间' }))
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
  })

  it('hides manual adjustment controls by default, syncs both switches, and keeps keyboard nudging active while hidden', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test' })
    }
    session.flush()
    const apply = vi.spyOn(session, 'applyOffset').mockResolvedValue({} as Awaited<ReturnType<Session['applyOffset']>>)
    renderStudio(session)
    await flush()

    // Hidden by default in the dock, while keyboard shortcuts still nudge alignment.
    expect(screen.queryByRole('group', { name: '对齐' })).toBeNull()
    expect(screen.queryByRole('button', { name: '回退画面' })).toBeNull()
    expect(screen.queryByRole('button', { name: '回退解说' })).toBeNull()
    expect(screen.queryByRole('button', { name: /未调整/ })).toBeNull()
    expect(screen.getByRole('button', { name: '对齐选项' })).toBeInTheDocument()

    fireEvent.keyDown(window, { code: 'Comma' })
    await waitFor(() => expect(apply).toHaveBeenCalledWith(session.settings.largeStepSeconds))

    // Turning on from 对齐选项 shows the manual adjustment capsule immediately.
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    const menuToggle = screen.getByRole('switch', { name: /^显示手动调整按钮/ })
    expect(menuToggle).not.toBeChecked()
    await act(async () => { fireEvent.click(menuToggle) })
    expect(menuToggle).toBeChecked()
    expect(session.settings.showManualAdjustControls).toBe(true)
    expect(screen.getByRole('group', { name: '对齐' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '回退画面' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '回退解说' })).toBeEnabled()
    // Turning off from 对齐选项 hides the capsule again and settings does not duplicate the switch.
    await act(async () => { fireEvent.click(menuToggle) })
    expect(menuToggle).not.toBeChecked()
    expect(session.settings.showManualAdjustControls).toBe(false)
    expect(screen.queryByRole('group', { name: '对齐' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))

    await act(async () => { session.updateSettings({ sidebarVisible: false }) })
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const settingsDialog = screen.getByRole('dialog', { name: '设置' })
    fireEvent.click(within(settingsDialog).getByRole('tab', { name: '通用' }))
    expect(within(settingsDialog).queryByRole('switch', { name: /^显示手动调整按钮/ })).toBeNull()
    fireEvent.click(within(settingsDialog).getByRole('button', { name: '关闭' }))

    expect(screen.queryByRole('group', { name: '对齐' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    expect(screen.getByRole('switch', { name: /^显示手动调整按钮/ })).not.toBeChecked()

    // Cross-window settings updates (e.g. from StartWindow SettingsSheet) sync live via StorageEvent.
    await act(async () => {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, showManualAdjustControls: true }))
      window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY }))
    })
    expect(screen.getByRole('group', { name: '对齐' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: /^显示手动调整按钮/ })).toBeChecked()
  })

  it('asks which platform a bare room number belongs to as soon as it is typed', async () => {
    renderStudio(makeSession())
    await flush()
    const field = screen.getByLabelText('直播间链接')
    const add = screen.getByRole('button', { name: '添加' })
    // 画面 is selected by default so the input is ready immediately.
    expect(screen.getByRole('radio', { name: /画面/ })).toBeChecked()
    expect(field).toBeEnabled()
    fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
    expect(screen.getByRole('radio', { name: /解说/ })).toBeChecked()
    expect(field).toBeEnabled()
    fireEvent.change(field, { target: { value: '6979222' } })
    const ask = screen.getByRole('radiogroup', { name: '选择房间号所属平台' })
    expect(ask).toHaveTextContent('6979222')
    // No platform yet: nothing to add.
    expect(add).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: '哔哩哔哩' }))
    expect(screen.getByRole('radio', { name: '哔哩哔哩' })).toHaveAttribute('aria-checked', 'true')
    expect(add).toBeEnabled()
    expect(screen.getByRole('radio', { name: '斗鱼' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '虎牙' })).toBeInTheDocument()
  })

  it('fills the side the viewer picked, not the side the link suggests', async () => {
    const session = makeSession()
    renderStudio(session)
    await flush()
    vi.spyOn(apiClient, 'loginStatus').mockResolvedValue({
      ok: true,
      value: {
        youtube: { loggedIn: true, cookieCount: 3, authKeysPresent: ['LOGIN_INFO'], expiresAt: null, hasSessionCookies: false },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
        douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
        bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      },
    })
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: { code: 'not-live', message: '未开播' } } })
    // 画面 is picked first; a YouTube link would once have gone there anyway, so use 解说.
    fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
    expect(screen.getByRole('radio', { name: /解说/ })).toHaveAttribute('aria-checked', 'true')
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(resolve).toHaveBeenCalled())
    expect(resolve.mock.calls[0]![2]).toBe('commentary')
  })

  it('closes the paste screen on Escape even with nothing loaded', async () => {
    renderStudio(makeSession())
    await flush()
    fireEvent.keyDown(screen.getByLabelText('直播间链接'), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '添加直播间' })).toBeNull()
  })

  it('回退解说 holds the voice back and 回退画面 holds the picture back', async () => {
    const session = makeSession()
    session.updateSettings({ showManualAdjustControls: true })
    // Both sides present: an offset only means something between two sources.
    for (const role of ['official', 'commentary'] as const) {
      void session.loadSource(role, { kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test' })
    }
    const apply = vi.spyOn(session, 'applyOffset')
    renderStudio(session)
    await flush()

    fireEvent.click(screen.getByRole('button', { name: '回退解说' }))
    await waitFor(() => expect(apply).toHaveBeenCalled())
    expect(apply.mock.calls.at(-1)![0]).toBeLessThan(0)

    apply.mockClear()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '回退画面' }))
    fireEvent.click(screen.getByRole('button', { name: '回退画面' }))
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2))
    expect(apply.mock.calls.at(-1)![0]).toBeGreaterThan(apply.mock.calls[0]![0] as number)
  })

  it('seeks both streams together on ←/→, nudges the alignment on , and ., and respects the shortcuts toggle', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test' })
    }
    session.flush()
    const seek = vi.spyOn(session, 'seekLinkedPlayback').mockResolvedValue(true)
    const singleSeek = vi.spyOn(session, 'seekPlayback')
    const apply = vi.spyOn(session, 'applyOffset')
    renderStudio(session)
    await flush()

    fireEvent.keyDown(window, { code: 'ArrowLeft' })
    expect(seek.mock.calls).toEqual([[-5]])
    fireEvent.keyDown(window, { code: 'ArrowRight', shiftKey: true })
    expect(seek).toHaveBeenLastCalledWith(30)
    await act(async () => session.swapRoles())
    fireEvent.keyDown(window, { code: 'ArrowLeft' })
    expect(seek).toHaveBeenLastCalledWith(-5)
    expect(seek).toHaveBeenCalledTimes(3)
    expect(singleSeek).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()

    // , is 回退画面: the picture is held back, a positive offset.
    fireEvent.keyDown(window, { code: 'Comma' })
    await waitFor(() => expect(apply).toHaveBeenCalled())
    expect(apply.mock.calls.at(-1)![0]).toBe(session.settings.largeStepSeconds)
    await flush()
    const last = Number(apply.mock.calls.at(-1)![0])
    fireEvent.keyDown(window, { code: 'Period', shiftKey: true })
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2))
    expect(Number(apply.mock.calls.at(-1)![0]) - last).toBe(-session.settings.smallStepSeconds)
    await flush()
    const next = Number(apply.mock.calls.at(-1)![0])
    fireEvent.keyDown(window, { code: 'BracketLeft', shiftKey: true })
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(3))
    expect(Number(apply.mock.calls.at(-1)![0]) - next).toBe(session.settings.smallStepSeconds)
    await flush()
    const previous = Number(apply.mock.calls.at(-1)![0])
    fireEvent.keyDown(window, { code: 'BracketRight' })
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(4))
    expect(Number(apply.mock.calls.at(-1)![0]) - previous).toBe(-session.settings.largeStepSeconds)

    await act(async () => session.updateSettings({
      shortcuts: { ...session.settings.shortcuts, seekBack: ['KeyJ'], nudgeForward: ['KeyK'] },
      smallStepSeconds: 0.25, largeStepSeconds: 10,
    }))
    fireEvent.keyDown(window, { code: 'ArrowLeft', shiftKey: true })
    fireEvent.keyDown(window, { code: 'Period', shiftKey: true })
    expect(seek).toHaveBeenCalledTimes(3)
    expect(apply).toHaveBeenCalledTimes(4)
    fireEvent.keyDown(window, { code: 'KeyJ', shiftKey: true })
    expect(seek).toHaveBeenLastCalledWith(-30)
    const beforeFine = Number(apply.mock.calls.at(-1)![0])
    fireEvent.keyDown(window, { code: 'KeyK', shiftKey: true })
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(5))
    expect(Number(apply.mock.calls.at(-1)![0]) - beforeFine).toBe(-0.25)

    // Turning off shortcutsEnabled blocks shortcut dispatch until re-enabled.
    await act(async () => session.updateSettings({ shortcutsEnabled: false }))
    fireEvent.keyDown(window, { code: 'KeyJ', shiftKey: true })
    fireEvent.keyDown(window, { code: 'KeyK', shiftKey: true })
    expect(seek).toHaveBeenCalledTimes(4)
    expect(apply).toHaveBeenCalledTimes(5)
  })

  it('keeps paired streams aligned and autoSync authorized when pressing ←/→, and reloads the active main stream on KeyR with guards', async () => {
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'progressive', url: 'https://example.test/official.mp4', input: 'https://live.bilibili.com/1001',
      label: '哔哩哔哩 1001', loop: false, viaProxy: false, platform: 'bilibili', sourceRoom: '1001',
    })
    await session.loadSource('commentary', {
      kind: 'progressive', url: 'https://example.test/commentary.mp4', input: '6979222',
      label: '斗鱼 6979222', loop: false, viaProxy: false, platform: 'douyu', sourceRoom: '6979222',
    })
    const official = session.engine.element('official')
    const commentary = session.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 97 })
    session.setAutoSyncEnabled(true)
    await session.applyOffset(10, { fromAuto: true })
    session.flush()

    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          kind: 'progressive',
          url: 'https://example.test/reloaded.mp4',
          label: '哔哩哔哩 1001',
          platform: 'bilibili',
          channel: '1001',
          requiresProxy: false,
          sourceRoom: '1001',
        },
      },
    })

    renderStudio(session)
    await flush()

    // Pressing ← moves BOTH streams together (-5 s), preserving offset = 10 s and autoSync authorization.
    await act(async () => {
      fireEvent.keyDown(window, { code: 'ArrowLeft' })
      await flush()
    })
    await waitFor(() => expect(official.currentTime).toBeCloseTo(182, 2))
    expect(commentary.currentTime).toBeCloseTo(92, 2)
    expect(session.flush().offsetSeconds).toBeCloseTo(10, 2)
    expect(session.flush().autoSync.authorized).toBe(true)

    // KeyR is blocked by input focus, IME composition, modifier chords, and repeat events.
    render(<input aria-label="刷新守卫输入" />)
    const input = screen.getByRole('textbox', { name: '刷新守卫输入' })
    input.focus()
    fireEvent.keyDown(input, { code: 'KeyR' })
    input.blur()
    const composing = new KeyboardEvent('keydown', { code: 'KeyR', isComposing: true, bubbles: true, cancelable: true })
    window.dispatchEvent(composing)
    fireEvent.keyDown(window, { code: 'KeyR', ctrlKey: true })
    fireEvent.keyDown(window, { code: 'KeyR', shiftKey: true })
    fireEvent.keyDown(window, { code: 'KeyR', repeat: true })
    await flush()
    expect(resolveSpy).not.toHaveBeenCalled()

    // A clean KeyR press reloads the current mainRole ('official') once without starting any polling loop.
    await act(async () => {
      fireEvent.keyDown(window, { code: 'KeyR' })
      await flush()
    })
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    expect(resolveSpy).toHaveBeenLastCalledWith('https://live.bilibili.com/1001', 'bilibili', 'official', undefined, true, undefined, undefined, true)

    // Swapping mainRole to commentary and rebinding reloadMain immediately reloads commentary via the new key.
    await act(async () => {
      session.swapRoles()
      session.updateSettings({ shortcuts: { reloadMain: ['KeyU'] } })
      await flush()
    })
    fireEvent.keyDown(window, { code: 'KeyR' })
    await flush()
    expect(resolveSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.keyDown(window, { code: 'KeyU' })
      await flush()
    })
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2))
    expect(resolveSpy).toHaveBeenLastCalledWith('6979222', 'douyu', 'commentary', undefined, true, undefined, undefined, true)
  })

  it('consumes a recorded key before player dispatch and immediately uses the new binding and tooltip', async () => {
    const session = makeSession()
    renderStudio(session)
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    const danmaku = screen.getByRole('button', { name: '弹' })
    expect(danmaku).toHaveAttribute('title', '弹幕（D）')
    expect(danmaku).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const dialog = screen.getByRole('dialog', { name: '设置' })
    fireEvent.click(within(dialog).getByRole('tab', { name: '快捷键' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '全屏：修改 F' }))
    expect(fireEvent.keyDown(window, { code: 'KeyD' })).toBe(false)
    expect(within(dialog).getByText('D 已被「开关弹幕」占用')).toBeInTheDocument()
    expect(danmaku).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '开关弹幕：修改 D' }))
    await act(async () => { fireEvent.keyDown(window, { key: 'j', code: 'KeyK' }) })
    expect(danmaku).toHaveAttribute('title', '弹幕（K）')
    expect(danmaku).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
    fireEvent.keyDown(window, { code: 'KeyD' })
    expect(danmaku).toHaveAttribute('aria-pressed', 'true')
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyK' }) })
    expect(danmaku).toHaveAttribute('aria-pressed', 'false')
    await act(async () => session.updateSettings({ shortcuts: { ...session.settings.shortcuts, toggleDanmaku: [] } }))
    expect(danmaku).toHaveAttribute('title', '弹幕')
    fireEvent.keyDown(window, { code: 'KeyK' })
    expect(danmaku).toHaveAttribute('aria-pressed', 'false')
  })

  it('mutes individual streams and switches solo audio via shortcuts while keeping volume tooltips in sync', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    renderStudio(session)
    await flush()

    const officialButton = (): HTMLElement => screen.getByRole('button', { name: /^(?:取消)?画面静音$/ })
    const commentaryButton = (): HTMLElement => screen.getByRole('button', { name: /^(?:取消)?解说静音$/ })

    // Default: official muted (0), commentary audible (1).
    expect(officialButton()).toHaveAttribute('aria-pressed', 'true')
    expect(officialButton()).toHaveAttribute('title', '取消画面静音（1）')
    expect(commentaryButton()).toHaveAttribute('aria-pressed', 'false')
    expect(commentaryButton()).toHaveAttribute('title', '解说静音（2）')

    // Key 1 unmutes official to 0.6 and leaves commentary untouched.
    await act(async () => { fireEvent.keyDown(window, { code: 'Digit1' }) })
    await flush()
    expect(session.engine.element('official').muted).toBe(false)
    expect(session.engine.element('official').volume).toBeCloseTo(0.6, 3)
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(officialButton()).toHaveAttribute('aria-pressed', 'false')
    expect(officialButton()).toHaveAttribute('title', '画面静音（1）')

    // Held repeat events are consumed without flickering mute state.
    let repeatEvent: KeyboardEvent | undefined
    await act(async () => {
      repeatEvent = new KeyboardEvent('keydown', { code: 'Digit1', repeat: true, cancelable: true })
      window.dispatchEvent(repeatEvent)
    })
    await flush()
    expect(repeatEvent?.defaultPrevented).toBe(true)
    expect(session.engine.element('official').muted).toBe(false)

    // Key 2 mutes commentary while keeping official audible.
    await act(async () => { fireEvent.keyDown(window, { code: 'Digit2' }) })
    await flush()
    expect(session.engine.element('commentary').muted).toBe(true)
    expect(session.engine.element('official').muted).toBe(false)
    expect(commentaryButton()).toHaveAttribute('aria-pressed', 'true')
    expect(commentaryButton()).toHaveAttribute('title', '取消解说静音（2）')

    // Key S switches solo audio from official to commentary and back again.
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyS' }) })
    await flush()
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(session.engine.element('commentary').volume).toBeCloseTo(1, 3)
    expect(session.engine.element('official').muted).toBe(true)
    expect(session.engine.element('official').volume).toBeCloseTo(0.6, 3)
    expect(officialButton()).toHaveAttribute('aria-pressed', 'true')
    expect(commentaryButton()).toHaveAttribute('aria-pressed', 'false')

    await act(async () => { fireEvent.keyDown(window, { code: 'KeyS' }) })
    await flush()
    expect(session.engine.element('official').muted).toBe(false)
    expect(session.engine.element('commentary').muted).toBe(true)

    // Rebinding updates tooltips and dispatch; disabling shortcuts hides suffixes and blocks keys.
    await act(async () => session.updateSettings({
      shortcuts: { toggleOfficialMute: ['KeyM'], toggleCommentaryMute: [], switchAudioSource: ['KeyQ'] },
    }))
    await flush()
    expect(officialButton()).toHaveAttribute('title', '画面静音（M）')
    expect(commentaryButton()).toHaveAttribute('title', '取消解说静音')
    await act(async () => { fireEvent.keyDown(window, { code: 'Digit1' }) })
    expect(session.engine.element('official').muted).toBe(false)
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyM' }) })
    await flush()
    expect(session.engine.element('official').muted).toBe(true)
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyQ' }) })
    await flush()
    expect(session.engine.element('commentary').muted).toBe(false)

    // Unloading official leaves only commentary playable: switch shortcut becomes a no-op.
    await act(async () => { session.unloadSource('official') })
    await flush()
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyQ' }) })
    await flush()
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(session.engine.element('official').muted).toBe(true)

    await act(async () => session.updateSettings({ shortcutsEnabled: false }))
    await flush()
    expect(officialButton()).toHaveAttribute('title', '取消画面静音')
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyM' }) })
    expect(session.engine.element('official').muted).toBe(true)

    // Clicking the dock mute button still toggles mute through Session even when shortcuts are off.
    await act(async () => { fireEvent.click(officialButton()) })
    await flush()
    expect(session.engine.element('official').muted).toBe(false)
    expect(session.engine.element('official').volume).toBeCloseTo(0.6, 3)
  })

  it('blocks audio shortcuts when focus falls back to document.body while modals are open, and resumes after close', async () => {
    const session = makeSession()
    renderStudio(session)
    await flush()

    // Initial Intake overlay is aria-modal="true" and has no focused input until a role is chosen.
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toHaveAttribute('aria-modal', 'true')
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await act(async () => {
      fireEvent.keyDown(document.body, { code: 'Digit1' })
      fireEvent.keyDown(document.body, { code: 'Digit2' })
    })
    await flush()
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(session.engine.element('official').muted).toBe(true)
    expect(session.engine.element('commentary').muted).toBe(false)

    // Closing Intake restores shortcuts dispatched from document.body.
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    await flush()
    await act(async () => { fireEvent.keyDown(document.body, { code: 'Digit1' }) })
    await flush()
    expect(session.settings.muted.official).toBe(false)
    expect(session.engine.element('official').muted).toBe(false)

    // Load both sources so S would switch if not blocked by a modal <dialog open>.
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()

    // Opening Settings (<dialog open>) blocks shortcuts even when focus drops back to document.body.
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const settingsDialog = await screen.findByRole('dialog', { name: '设置' })
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await act(async () => {
      fireEvent.keyDown(document.body, { code: 'Digit1' })
      fireEvent.keyDown(document.body, { code: 'Digit2' })
      fireEvent.keyDown(document.body, { code: 'KeyS' })
    })
    await flush()
    expect(session.settings.muted).toEqual({ official: false, commentary: false })

    // Closing Settings restores shortcuts on document.body immediately.
    fireEvent.click(within(settingsDialog).getByRole('button', { name: '关闭' }))
    await flush()

    // Child-owned or standalone native <dialog open> also blocks shortcuts when focus is on body.
    const externalDialog = document.createElement('dialog')
    externalDialog.setAttribute('open', '')
    document.body.appendChild(externalDialog)
    try {
      await act(async () => { fireEvent.keyDown(document.body, { code: 'KeyS' }) })
      await flush()
      expect(session.settings.muted).toEqual({ official: false, commentary: false })
    } finally {
      externalDialog.remove()
    }

    await act(async () => { fireEvent.keyDown(document.body, { code: 'KeyS' }) })
    await flush()
    expect(session.settings.muted).toEqual({ official: false, commentary: true })
  })

  it('disables main-window audio shortcuts while enhanced PiP owns audio and shows a notice until released', async () => {
    mockEnhancedPipState = { phase: 'ready', streamId: 'commentary', audioOwner: 'pip', options: { lowPower: false } }
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    renderStudio(session)
    await waitFor(() => expect(session.pipAudioOwner).toBe('pip'))

    for (const code of ['Digit1', 'Digit2', 'KeyS']) {
      await act(async () => { fireEvent.keyDown(window, { code }) })
    }
    await flush()
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(session.settings.volume).toEqual({ official: 0, commentary: 1 })
    expect(session.settings.audioRole).toBe('commentary')
    expect(screen.getByText('当前声音由增强画中画小窗控制')).toBeInTheDocument()

    // Non-audio shortcuts remain unaffected while enhanced PiP owns audio.
    await act(async () => { fireEvent.keyDown(window, { code: 'KeyD' }) })
    await flush()
    expect(session.settings.danmaku.enabled).toBe(false)

    // Releasing audio ownership back to main restores all three audio shortcuts.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'pip', data: { phase: 'closed', streamId: null, audioOwner: 'main', options: { lowPower: false } } })
      }
    })
    await flush()
    expect(session.pipAudioOwner).toBe('main')

    await act(async () => { fireEvent.keyDown(window, { code: 'KeyS' }) })
    await flush()
    expect(session.settings.audioRole).toBe('official')
    expect(session.settings.muted).toEqual({ official: false, commentary: true })

    // Taking ownership again via live pip event re-blocks audio shortcuts immediately.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'pip', data: { phase: 'ready', streamId: 'commentary', audioOwner: 'pip', options: { lowPower: false } } })
      }
    })
    await flush()
    expect(session.pipAudioOwner).toBe('pip')
    await act(async () => { fireEvent.keyDown(window, { code: 'Digit1' }) })
    await flush()
    expect(session.settings.muted).toEqual({ official: false, commentary: true })
  })

  it('ignores IME composing events before matching audio shortcuts or calling preventDefault', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    renderStudio(session)
    await flush()

    for (const code of ['Digit1', 'Digit2', 'KeyS']) {
      const composingEvent = new KeyboardEvent('keydown', { code, isComposing: true, bubbles: true, cancelable: true })
      const keyCode229Event = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true })
      Object.defineProperty(keyCode229Event, 'keyCode', { value: 229 })
      await act(async () => {
        document.body.dispatchEvent(composingEvent)
        document.body.dispatchEvent(keyCode229Event)
      })
      expect(composingEvent.defaultPrevented).toBe(false)
      expect(keyCode229Event.defaultPrevented).toBe(false)
    }
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(session.settings.audioRole).toBe('commentary')
  })

  it('blocks audio shortcuts while a Popover or the danmaku tuning panel is open, even from body or the trigger button', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    renderStudio(session)
    await flush()

    // Opening the LAN cast Popover blocks shortcuts fired from both the trigger button and document.body.
    const castTrigger = screen.getByRole('button', { name: '局域网投屏' })
    fireEvent.click(castTrigger)
    await flush()
    expect(castTrigger).toHaveAttribute('aria-expanded', 'true')
    castTrigger.focus()
    await act(async () => {
      fireEvent.keyDown(castTrigger, { code: 'Digit2' })
      fireEvent.keyDown(document.body, { code: 'Digit1' })
      fireEvent.keyDown(document.body, { code: 'KeyS' })
    })
    await flush()
    expect(session.settings.muted).toEqual({ official: true, commentary: false })

    // Closing the Popover restores shortcuts on document.body immediately.
    fireEvent.click(castTrigger)
    await flush()
    expect(castTrigger).toHaveAttribute('aria-expanded', 'false')
    await act(async () => { fireEvent.keyDown(document.body, { code: 'Digit2' }) })
    await flush()
    expect(session.settings.muted.commentary).toBe(true)

    // Opening the 弹幕设置 float panel also blocks shortcuts from both trigger and document.body.
    const tuneTrigger = screen.getByRole('button', { name: '弹幕设置' })
    fireEvent.click(tuneTrigger)
    await flush()
    tuneTrigger.focus()
    await act(async () => {
      fireEvent.keyDown(tuneTrigger, { code: 'Digit2' })
      fireEvent.keyDown(document.body, { code: 'Digit1' })
      fireEvent.keyDown(document.body, { code: 'KeyS' })
    })
    await flush()
    expect(session.settings.muted).toEqual({ official: true, commentary: true })

    // Closing 弹幕设置 restores audio shortcuts cleanly.
    fireEvent.click(screen.getByRole('button', { name: '关闭弹幕设置' }))
    await flush()
    await act(async () => { fireEvent.keyDown(document.body, { code: 'Digit2' }) })
    await flush()
    expect(session.settings.muted.commentary).toBe(false)
  })

  it('keeps the core player dock free of the gift button without platform-douyu, and restores full dock behavior once fy1.platform-douyu mounts', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    renderStudio(session)
    await flush()

    // Even when a Douyu room is connected, clean core without platform-douyu has no dock gift button.
    act(() => { session.connectDanmaku('6657'); session.flush() })
    await flush()
    expect(screen.queryByRole('button', { name: '礼物' })).toBeNull()

    // Mount the official Douyu platform plugin via RendererPluginHost.
    pluginHost.setImporter(async () => platformDouyuFrontend)
    try {
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'idle',
          crashCount: 0,
          plugins: [{
            id: 'fy1.platform-douyu',
            name: '斗鱼平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/fixture/platform-douyu',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: true,
            frontendEntry: 'frontend.mjs',
            styles: [],
            hostState: 'idle',
            installedAt: 1,
            updatedAt: 1,
          }],
        })
        await flush()
      })

      // Dormant lazy platform plugin must not wake its backend via getGiftExecutionState on mount.
      const mountPluginInvokes = vi.mocked(window.streamSyncer!.invoke).mock.calls
        .filter(([rawMethod, rawArgs]) => rawMethod === 'pluginInvoke' && (rawArgs as { method?: string })?.method === 'getGiftExecutionState')
      expect(mountPluginInvokes).toHaveLength(0)

      // Non-Douyu room hides the plugin dock gift button.
      act(() => { session.connectDanmaku('huya:660000'); session.flush() })
      await flush()
      expect(screen.queryByRole('button', { name: '礼物' })).toBeNull()

      // Connecting a Douyu room reveals the dock gift button.
      act(() => { session.connectDanmaku('6657'); session.flush() })
      await flush()
      const giftTrigger = screen.getByRole('button', { name: '礼物' })

      // Opening 弹幕设置 then clicking blank space outside closes 弹幕设置 cleanly.
      fireEvent.click(screen.getByRole('button', { name: '弹幕设置' }))
      await flush()
      expect(screen.getByRole('complementary', { name: '弹幕设置' })).toBeInTheDocument()
      fireEvent.pointerDown(document.body)
      await flush()
      expect(screen.queryByRole('complementary', { name: '弹幕设置' })).toBeNull()

      // Opening 弹幕设置 then 礼物 closes 弹幕设置 cleanly; clicking blank space outside closes 礼物.
      fireEvent.click(screen.getByRole('button', { name: '弹幕设置' }))
      await flush()
      expect(screen.getByRole('complementary', { name: '弹幕设置' })).toBeInTheDocument()

      fireEvent.click(giftTrigger)
      await flush()
      expect(screen.queryByRole('complementary', { name: '弹幕设置' })).toBeNull()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()

      fireEvent.pointerDown(document.body)
      await flush()
      expect(screen.queryByRole('complementary', { name: '斗鱼礼物' })).toBeNull()

      fireEvent.click(giftTrigger)
      await flush()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()

      // Single-key shortcuts are suppressed while 斗鱼礼物 is open.
      expect(session.settings.muted).toEqual({ official: true, commentary: false })
      await act(async () => {
        fireEvent.keyDown(document.body, { code: 'Digit1' })
        fireEvent.keyDown(document.body, { code: 'Digit2' })
      })
      await flush()
      expect(session.settings.muted).toEqual({ official: true, commentary: false })

      // Pressing Escape immediately after opening (even from the dock trigger or body) closes 斗鱼礼物.
      fireEvent.keyDown(giftTrigger, { key: 'Escape' })
      await flush()
      expect(screen.queryByRole('complementary', { name: '斗鱼礼物' })).toBeNull()

      // Reopen, then switching away from Douyu while idle closes the floating panel, hides the button, and restores shortcuts.
      fireEvent.click(giftTrigger)
      await flush()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()
      act(() => { session.connectDanmaku('bilibili:21452505'); session.flush() })
      await flush()
      expect(screen.queryByRole('complementary', { name: '斗鱼礼物' })).toBeNull()
      expect(screen.queryByRole('button', { name: '礼物' })).toBeNull()
      await act(async () => { fireEvent.keyDown(document.body, { code: 'Digit2' }) })
      await flush()
      expect(session.settings.muted.commentary).toBe(true)
    } finally {
      act(() => {
        pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [] })
      })
    }
  })

  it('skips getOperationState on dormant or faulted platform gift plugins and reconciles when backend is already running', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    const now = Date.now()
    invoke.mockImplementation((async (rawMethod: string, rawArgs: unknown) => {
      if (rawMethod === 'pluginInvoke' && (rawArgs as { method?: string })?.method === 'getGiftExecutionState') {
        return {
          ok: true,
          value: {
            operationId: 'op-rehydrate-1',
            status: 'running',
            accountId: 'acc-1',
            room: '6657',
            label: '荧光棒 ×1',
            result: null,
            updatedAt: now,
          },
        }
      }
      return original(rawMethod as never, rawArgs as never)
    }) as StreamSyncerBridge['invoke'])

    pluginHost.setImporter(async () => platformDouyuFrontend)
    const session = makeSession()
    renderStudio(session)
    await flush()

    const countGiftStatePolls = () => invoke.mock.calls.filter(
      ([rawMethod, rawArgs]) => rawMethod === 'pluginInvoke' && (rawArgs as { method?: string })?.method === 'getGiftExecutionState',
    ).length

    try {
      // 1. Dormant (`idle`) backend must NOT be woken by mount-time operation reconciliation.
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'idle',
          crashCount: 0,
          plugins: [{
            id: 'fy1.platform-douyu',
            name: '斗鱼平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/fixture/platform-douyu',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: true,
            frontendEntry: 'frontend.mjs',
            styles: [],
            hostState: 'idle',
            installedAt: 1,
            updatedAt: 1,
          }],
        })
        await flush()
      })
      expect(countGiftStatePolls()).toBe(0)
      expect(giftSessionStore.getSnapshot().activeOperation).toBeNull()

      // 2. Faulted backend must also NOT trigger operation polling.
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'faulted',
          crashCount: 3,
          plugins: [{
            id: 'fy1.platform-douyu',
            name: '斗鱼平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/fixture/platform-douyu',
            enabled: true,
            status: 'enabled',
            generation: 2,
            hasBackend: true,
            hasFrontend: true,
            frontendEntry: 'frontend.mjs',
            styles: [],
            hostState: 'faulted',
            installedAt: 1,
            updatedAt: 1,
          }],
        })
        await flush()
      })
      expect(countGiftStatePolls()).toBe(0)
      expect(giftSessionStore.getSnapshot().activeOperation).toBeNull()

      // 3. Running backend (e.g. renderer reload while a gift send is already in flight) MUST reconcile state.
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'running',
          crashCount: 0,
          plugins: [{
            id: 'fy1.platform-douyu',
            name: '斗鱼平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/fixture/platform-douyu',
            enabled: true,
            status: 'enabled',
            generation: 3,
            hasBackend: true,
            hasFrontend: true,
            frontendEntry: 'frontend.mjs',
            styles: [],
            hostState: 'running',
            installedAt: 1,
            updatedAt: 1,
          }],
        })
        await flush()
      })
      await waitFor(() => expect(countGiftStatePolls()).toBeGreaterThanOrEqual(1))
      await waitFor(() => {
        expect(giftSessionStore.getSnapshot().activeOperation).toMatchObject({
          operationId: 'op-rehydrate-1',
          status: 'running',
          roomId: '6657',
        })
      })
    } finally {
      act(() => {
        pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [] })
      })
    }
  })

  it('prefers official fy1.platform-douyu gift provider over a legacy un-upgraded fy1.douyu-ex-pilot duplicate provider in real RendererPluginHost', async () => {
    const legacyLoadSnapshot = vi.fn(async () => ({
      checkedAt: Date.now(),
      balances: { status: 'ready' as const, items: [] },
      backpack: { status: 'ready' as const, items: [] },
      store: { status: 'idle' as const, items: [] },
    }))
    const legacyDouyuExFrontend = {
      activate(ctx: Parameters<typeof platformDouyuFrontend.activate>[0]) {
        ctx.slots.registerGiftProvider({
          id: 'douyu-native-gift',
          platform: 'douyu',
          label: '旧版斗鱼',
          order: 10,
          resolveContext: (player) => player.douyuRoom
            ? {
                platform: 'douyu',
                platformLabel: '旧版斗鱼',
                roomId: player.douyuRoom,
                roomLabel: `旧版房间 ${player.douyuRoom}`,
                accountId: 'acc-1',
                accountLabel: '主号',
                sessionIdentity: null,
                loggedIn: true,
                ready: true,
                canGift: true,
                blockReason: null,
                contextKey: `legacy:${player.douyuRoom}`,
                loginTarget: { section: 'accounts', target: { account: 'douyu' } },
              }
            : null,
          loadSnapshot: legacyLoadSnapshot,
          previewGift: async () => { throw new Error('unexpected') },
          executePlan: async () => { throw new Error('unexpected') },
          cancelPlan: async () => ({ cancelled: false }),
        })
      },
      deactivate() {},
    }

    pluginHost.setImporter(async (url) => (
      url.includes('fy1.platform-douyu') ? platformDouyuFrontend : legacyDouyuExFrontend
    ))
    try {
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'running',
          crashCount: 0,
          plugins: [
            {
              id: 'fy1.douyu-ex-pilot',
              name: 'DouyuEx 旧版',
              version: '0.1.0',
              source: 'installed',
              sourcePath: '/fixture/douyu-ex-legacy',
              enabled: true,
              status: 'enabled',
              generation: 1,
              hasBackend: true,
              hasFrontend: true,
              frontendEntry: 'frontend.mjs',
              styles: [],
              hostState: 'running',
              installedAt: 1,
              updatedAt: 1,
            },
            {
              id: 'fy1.platform-douyu',
              name: '斗鱼平台插件',
              version: '1.0.1',
              source: 'installed',
              origin: 'bundled',
              sourcePath: '/fixture/platform-douyu',
              enabled: true,
              status: 'enabled',
              generation: 1,
              hasBackend: true,
              hasFrontend: true,
              frontendEntry: 'frontend.mjs',
              styles: [],
              hostState: 'idle',
              installedAt: 2,
              updatedAt: 2,
            },
          ],
        })
        await flush()
      })

      const providers = pluginHost.getSnapshot().giftProviders
      expect(providers.map(p => p.pluginId)).toEqual(['fy1.platform-douyu', 'fy1.douyu-ex-pilot'])

      const session = makeSession()
      session.connectDanmaku('6657')
      session.flush()
      renderStudio(session)
      await flush()

      fireEvent.click(screen.getByRole('button', { name: '礼物' }))
      await flush()
      // NativeGiftPanel title comes from official platform-douyu (`斗鱼礼物`), NOT legacy (`旧版斗鱼礼物`).
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()
      expect(screen.queryByRole('complementary', { name: '旧版斗鱼礼物' })).toBeNull()
      expect(legacyLoadSnapshot).not.toHaveBeenCalled()
    } finally {
      act(() => {
        pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [] })
      })
    }
  })

  it('keeps plugin GiftPanel mounted to display final receipt if danmaku room disconnects mid-execution and blocks Settings while busy', async () => {
    let resolveExecute!: (value: unknown) => void
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    const now = Date.now()
    invoke.mockImplementation((async (rawMethod: string, rawArgs: unknown) => {
      const isPlugin = rawMethod === 'pluginInvoke'
      const method = isPlugin ? (rawArgs as { method: string }).method : rawMethod
      if (method === 'getDanmakuFeatures') {
        return { ok: true, value: { preferences: {}, affixes: { enabled: false, prefix: '', suffix: '' }, favoriteCount: 0 } }
      }
      if (method === 'listDouyuAccounts') {
        return {
          ok: true,
          value: {
            activeAccountId: 'acc-1',
            revision: 1,
            accounts: [{
              id: 'acc-1',
              label: '浮影Fying',
              active: true,
              busy: false,
              uid: '1001',
              login: { loggedIn: true, nickname: '浮影Fying', expiresAt: now + 3_600_000, hasSessionCookies: true, cookieCount: 4, authKeysPresent: ['acf_uid'] },
            }],
          },
        }
      }
      if (method === 'getDouyuTasks') {
        return {
          ok: true,
          value: { activeAccountId: 'acc-1', currentRoom: '6657', retainedRooms: [], runtime: { foreground: true, locked: false, suspended: false }, tasks: [] },
        }
      }
      if (method === 'getInventory') {
        return {
          ok: true,
          value: {
            accountId: 'acc-1',
            room: '6657',
            checkedAt: now,
            items: [{
              propId: 'p-glow', name: '荧光棒', quantity: 5, propType: 1, isValuable: false,
              expiration: { kind: 'permanent', expiresAt: null, dayBucket: null }, rawPrice: 100,
              unitValue: { currency: 'YUWAN', amountMinor: 100, scale: 1 }, totalValue: { currency: 'YUWAN', amountMinor: 500, scale: 1 },
              intimacyPerUnit: 1, intimacyTotal: 5, batchSupported: true, canGift: true, unavailableReason: null,
            }],
            totals: { quantity: 5, knownValue: [{ currency: 'YUWAN', amountMinor: 500, scale: 1 }], unvaluedItems: 0, knownIntimacy: 5, unknownIntimacyItems: 0 },
            message: '',
          },
        }
      }
      if (method === 'previewInventoryGift') {
        return {
          ok: true,
          value: {
            id: 'inv-disconnect', accountId: 'acc-1', room: '6657', kind: 'inventory',
            createdAt: now, expiresAt: now + 60_000, intervalMs: 1_000, totalQuantity: 1, totalOperations: 1, repeat: 1,
            budget: null, balanceBefore: null,
            rows: [{ propId: 'p-glow', giftId: null, name: '荧光棒', quantity: 1, repeat: 1, stock: 5, expiresAt: null, unitPrice: null, total: null }],
            excludedItems: [], message: '',
          },
        }
      }
      if (method === 'executeGiftPlan') {
        return await new Promise<unknown>((resolve) => { resolveExecute = resolve })
      }
      return original(rawMethod as never, rawArgs as never)
    }) as StreamSyncerBridge['invoke'])

    pluginHost.setImporter(async (url) => (
      url.includes('fy1.platform-douyu') ? platformDouyuFrontend : douyuPilotFrontend
    ))
    try {
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'running',
          crashCount: 0,
          plugins: [
            {
              id: 'fy1.platform-douyu',
              name: '斗鱼平台插件',
              version: '1.0.0',
              source: 'installed',
              origin: 'bundled',
              sourcePath: '/fixture/platform-douyu',
              enabled: true,
              status: 'enabled',
              generation: 1,
              hasBackend: true,
              hasFrontend: true,
              frontendEntry: 'frontend.mjs',
              styles: [],
              installedAt: 1,
              updatedAt: 1,
            },
            {
              id: 'fy1.douyu-ex-pilot',
              name: 'DouyuEx 增强试点',
              version: '0.1.0',
              source: 'dev',
              sourcePath: '/fixture/douyu-ex-pilot',
              enabled: true,
              status: 'enabled',
              generation: 1,
              hasBackend: true,
              hasFrontend: true,
              frontendEntry: 'frontend.mjs',
              styles: [],
              installedAt: 1,
              updatedAt: 1,
            },
          ],
        })
        await flush()
      })

      const session = makeSession()
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
          input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
        primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
      }
      session.connectDanmaku('6657')
      session.flush()
      renderStudio(session)
      await flush()

      fireEvent.click(screen.getByRole('button', { name: '礼物' }))
      await screen.findByRole('option', { name: /荧光棒/ })
      fireEvent.click(screen.getByRole('button', { name: '核对并赠送' }))
      await screen.findByRole('region', { name: '赠送确认单' })
      fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))
      await waitFor(() => expect(screen.getByRole('button', { name: '关闭礼物面板' })).toBeDisabled())

      // Attempting to open Settings or DouyuEx Pokeball while gifting is in flight is blocked without unmounting NativeGiftPanel.
      fireEvent.click(screen.getByRole('button', { name: '设置' }))
      fireEvent.click(screen.getByRole('button', { name: 'DouyuEx' }))
      await flush()
      expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
      expect(screen.queryByRole('complementary', { name: 'DouyuEx 快捷面板' })).toBeNull()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()

      // Disconnecting the Douyu danmaku room mid-flight MUST NOT unmount GiftPanel or discard the pending receipt.
      act(() => { session.disconnectDanmaku(); session.flush() })
      await flush()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()

      await act(async () => {
        resolveExecute({
          ok: true,
          value: {
            planId: 'inv-disconnect',
            status: 'waiting-user',
            reason: 'account-changed',
            submittedQuantity: 1,
            confirmedQuantity: 0,
            rows: [{ propId: 'p-glow', giftId: null, name: '荧光棒', quantity: 1, repetition: 1, status: 'unknown', message: '请核对' }],
            message: '',
          },
        })
        await Promise.resolve()
      })

      // Receipt stays visible even though danmakuRoom is now null, until the viewer explicitly dismisses it.
      expect(await screen.findByRole('region', { name: '赠送结果' })).toBeInTheDocument()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '关闭礼物面板' }))
      await flush()
      expect(screen.queryByRole('complementary', { name: '斗鱼礼物' })).toBeNull()
    } finally {
      act(() => {
        pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [] })
      })
    }
  })

  it('pins active gift operation to originating platform provider when switching to another platform mid-execution', async () => {
    let resolveExecuteA!: (value: unknown) => void
    const cancelA = vi.fn(async () => ({ cancelled: true }))
    const cancelB = vi.fn(async () => ({ cancelled: true }))
    const now = Date.now()
    const multiPlatformFrontend = {
      activate(ctx: Parameters<typeof douyuPilotFrontend.activate>[0]) {
        ctx.slots.registerGiftProvider({
          id: 'douyu-mock',
          platform: 'douyu',
          label: '斗鱼',
          order: 10,
          resolveContext: (player) => player.douyuRoom ? {
            platform: 'douyu',
            platformLabel: '斗鱼',
            roomId: player.douyuRoom,
            accountId: 'acc-a',
            accountLabel: '账号A',
            loggedIn: true,
            ready: true,
            canGift: true,
            contextKey: `douyu:${player.douyuRoom}`,
          } : null,
          loadSnapshot: async () => ({
            checkedAt: now,
            balances: { status: 'ready', items: [] },
            backpack: {
              status: 'ready',
              items: [{
                id: 'p-1', name: '有价道具A', stock: 2, valueClass: 'valuable', canGift: true, batchSupported: true,
              }],
            },
            store: { status: 'idle', items: [] },
          }),
          previewGift: async (req) => ({
            planId: 'plan-a',
            kind: 'inventory',
            targetRoomId: req.target.roomId,
            accountId: 'acc-a',
            title: '确认赠送背包道具',
            requiresPaymentAccent: true,
            rows: [{ itemId: 'p-1', source: 'inventory', name: '有价道具A', quantity: 1, repeat: 1 }],
            totalQuantity: 1,
            totalOperations: 1,
            expiresAt: now + 60_000,
          }),
          executePlan: () => new Promise((resolve) => { resolveExecuteA = (v) => resolve(v as never) }),
          cancelPlan: cancelA,
        })
        ctx.slots.registerGiftProvider({
          id: 'bilibili-mock',
          platform: 'bilibili',
          label: 'B站',
          order: 20,
          resolveContext: (player) => player.chatRoom?.startsWith('bilibili:') ? {
            platform: 'bilibili',
            platformLabel: 'B站',
            roomId: player.chatRoom.slice('bilibili:'.length),
            accountId: 'acc-b',
            accountLabel: '账号B',
            loggedIn: true,
            ready: true,
            canGift: true,
            contextKey: `bilibili:${player.chatRoom}`,
          } : null,
          loadSnapshot: async () => ({
            checkedAt: now,
            balances: { status: 'ready', items: [] },
            backpack: { status: 'ready', items: [] },
            store: { status: 'idle', items: [] },
          }),
          previewGift: async () => { throw new Error('unexpected B preview') },
          executePlan: async () => { throw new Error('unexpected B execute') },
          cancelPlan: cancelB,
        })
      },
    }

    pluginHost.setImporter(async () => multiPlatformFrontend)
    try {
      await act(async () => {
        pluginHost.applyRuntimeSnapshot({
          safeMode: false,
          hostState: 'running',
          crashCount: 0,
          plugins: [{
            id: 'fy1.multi-gift-test',
            name: 'Multi Gift',
            version: '0.1.0',
            source: 'dev',
            sourcePath: '/fixture/multi-gift',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: false,
            hasFrontend: true,
            frontendEntry: 'frontend.mjs',
            styles: [],
            installedAt: 1,
            updatedAt: 1,
          }],
        })
        await flush()
      })

      const session = makeSession()
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
          input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
        primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
      }
      session.connectDanmaku('6657')
      session.flush()
      renderStudio(session)
      await flush()

      fireEvent.click(screen.getByRole('button', { name: '礼物' }))
      await screen.findByRole('option', { name: /有价道具A/ })
      fireEvent.click(screen.getByRole('button', { name: '核对并赠送' }))
      await screen.findByRole('region', { name: '赠送确认单' })
      fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))
      await waitFor(() => expect(screen.getByRole('button', { name: '停止剩余' })).toBeEnabled())

      // Switch to Bilibili room while Douyu execution is still running -> active provider MUST stay pinned to Douyu!
      act(() => { session.connectDanmaku('bilibili:21452505'); session.flush() })
      await flush()
      expect(screen.getByRole('complementary', { name: '斗鱼礼物' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '停止剩余' }))
      await flush()
      expect(cancelA).toHaveBeenCalledWith('plan-a')
      expect(cancelB).not.toHaveBeenCalled()

      await act(async () => {
        resolveExecuteA({
          operationId: 'plan-a',
          status: 'cancelled',
          rows: [],
          submittedQuantity: 0,
          confirmedQuantity: 0,
          message: '已停止',
        })
        await Promise.resolve()
      })
      expect(await screen.findByRole('region', { name: '赠送结果' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '知道了' }))
      await flush()
      expect(screen.getByRole('complementary', { name: 'B站礼物' })).toBeInTheDocument()
    } finally {
      act(() => {
        pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [] })
      })
    }
  })

  it('prevents stale DouyuLiveStore refresh response from overwriting a newer pushed tasks room', async () => {
    let resolveTasks!: (value: unknown) => void
    const taskListeners = new Set<(state: unknown) => void>()
    const bridge = window.streamSyncer!
    const prevSubTasks = bridge.subscribeDouyuTasks
    bridge.subscribeDouyuTasks = ((listener: (state: unknown) => void) => {
      taskListeners.add(listener)
      return () => { taskListeners.delete(listener) }
    }) as StreamSyncerBridge['subscribeDouyuTasks']
    const invoke = vi.mocked(bridge.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (method: string, args: unknown) => {
      if (method === 'listDouyuAccounts') {
        return { ok: true, value: { activeAccountId: 'acc-1', revision: 1, accounts: [] } }
      }
      if (method === 'getDouyuTasks') {
        return await new Promise<unknown>((resolve) => { resolveTasks = resolve })
      }
      return original(method as never, args as never)
    }) as StreamSyncerBridge['invoke'])

    const unsub = douyuLiveStore.subscribe(() => {})
    try {
      await flush()
      // Push newer room 200 BEFORE the initial refresh for room 100 settles.
      for (const listener of taskListeners) {
        listener({
          activeAccountId: 'acc-1',
          currentRoom: '200',
          retainedRooms: [],
          runtime: { foreground: true, locked: false, suspended: false },
          tasks: [],
        })
      }
      expect(douyuLiveStore.getSnapshot().tasks?.currentRoom).toBe('200')

      // Now let the older refresh read resolve with stale room 100 -> must NOT overwrite 200!
      resolveTasks({
        ok: true,
        value: {
          activeAccountId: 'acc-1',
          currentRoom: '100',
          retainedRooms: [],
          runtime: { foreground: true, locked: false, suspended: false },
          tasks: [],
        },
      })
      await flush()
      expect(douyuLiveStore.getSnapshot().tasks?.currentRoom).toBe('200')
    } finally {
      unsub()
      bridge.subscribeDouyuTasks = prevSubTasks
    }
  })

  it('defers audio shortcuts while initial getEnhancedPip ownership is still pending on boot', async () => {
    const pipResolvers: Array<(value: unknown) => void> = []
    mockEnhancedPipHandler = () => new Promise(resolve => { pipResolvers.push(resolve) })
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    renderStudio(session)
    expect(session.pipAudioOwner).toBe('pending')

    // Before getEnhancedPip resolves, pressing audio shortcuts must not write persisted audio settings.
    await act(async () => {
      fireEvent.keyDown(window, { code: 'Digit1' })
      fireEvent.keyDown(window, { code: 'Digit2' })
      fireEvent.keyDown(window, { code: 'KeyS' })
    })
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(session.settings.volume).toEqual({ official: 0, commentary: 1 })
    expect(session.settings.audioRole).toBe('commentary')

    // Once getEnhancedPip resolves as owned by PiP, pressing audio shortcuts still blocks and notifies.
    await act(async () => {
      for (const resolve of pipResolvers) {
        resolve({ ok: true, value: { phase: 'ready', streamId: 'commentary', audioOwner: 'pip', options: { lowPower: false } } })
      }
      await flush()
    })
    expect(session.pipAudioOwner).toBe('pip')
    await act(async () => { fireEvent.keyDown(window, { code: 'Digit2' }) })
    await flush()
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(screen.getByText('当前声音由增强画中画小窗控制')).toBeInTheDocument()
  })

  it('preserves native Space activation on focused buttons and rejects Shift+audio shortcut chords', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
        input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()
    const seek = vi.spyOn(session, 'seekLinkedPlayback').mockResolvedValue(true)
    renderStudio(session)
    await flush()

    // Shift+Digit1 / Shift+Digit2 / Shift+KeyS must not trigger audio shortcuts or consume the key.
    for (const code of ['Digit1', 'Digit2', 'KeyS']) {
      const shifted = new KeyboardEvent('keydown', { code, shiftKey: true, bubbles: true, cancelable: true })
      await act(async () => { document.body.dispatchEvent(shifted) })
      expect(shifted.defaultPrevented).toBe(false)
    }
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(session.settings.audioRole).toBe('commentary')

    // Legitimate Shift+ArrowRight (30 s linked seek) still works.
    await act(async () => { fireEvent.keyDown(window, { code: 'ArrowRight', shiftKey: true }) })
    expect(seek).toHaveBeenLastCalledWith(30)

    // Even if an audio shortcut is rebound to Space, pressing Space on a focused button keeps native activation.
    await act(async () => session.updateSettings({ shortcuts: { toggleOfficialMute: ['Space'] } }))
    await flush()
    const castButton = screen.getByRole('button', { name: '局域网投屏' })
    castButton.focus()
    const spaceOnButton = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
    await act(async () => { castButton.dispatchEvent(spaceOnButton) })
    expect(spaceOnButton.defaultPrevented).toBe(false)
    expect(session.settings.muted.official).toBe(true)

    // Pressing Space on document.body still dispatches the bound shortcut.
    await act(async () => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }) })
    await flush()
    expect(session.settings.muted.official).toBe(false)
  })

  it('wakes hidden player chrome instead of treating Space on a focused button as silent autoAlign', async () => {
    vi.useFakeTimers()
    try {
      const session = makeSession()
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
          input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
        primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
      }
      session.updateSettings({ shortcuts: { autoAlign: ['Space'] } })
      await session.setPlaying(true)
      session.flush()

      const { container } = renderStudio(session)
      await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
      const theater = container.querySelector('main.theater') as HTMLElement
      expect(theater).toHaveAttribute('data-chrome', 'off')

      const castButton = screen.getByRole('button', { name: '局域网投屏' })
      castButton.focus()
      const spaceOnButton = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
      await act(async () => {
        castButton.dispatchEvent(spaceOnButton)
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(spaceOnButton.defaultPrevented).toBe(false)
      expect(session.snapshot.autoSync.phase).toBe('idle')
      expect(theater).toHaveAttribute('data-chrome', 'on')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reveals hidden player chrome briefly when an audio shortcut fires from window', async () => {
    vi.useFakeTimers()
    try {
      const session = makeSession()
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, { kind: 'progressive', url: `https://example.test/${role}.mp4`,
          input: `${role}.mp4`, label: role, loop: false, viaProxy: false })
        primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
      }
      await session.setPlaying(true)
      session.flush()

      const { container } = renderStudio(session)
      await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
      const theater = container.querySelector('main.theater') as HTMLElement
      expect(theater).toHaveAttribute('data-chrome', 'off')

      await act(async () => {
        fireEvent.keyDown(window, { code: 'KeyS' })
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(session.engine.element('official').muted).toBe(false)
      expect(session.engine.element('commentary').muted).toBe(true)
      expect(theater).toHaveAttribute('data-chrome', 'on')

      await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
      expect(theater).toHaveAttribute('data-chrome', 'off')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not dispatch shortcuts from editable fields, dialogs, modifier chords or embedded login', async () => {
    const session = makeSession()
    renderStudio(session)
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    render(<>
      <input aria-label="输入框" />
      <div tabIndex={0} contentEditable="plaintext-only" data-testid="editable" />
      <div role="dialog"><button type="button">对话框内按钮</button></div>
    </>)
    const code = 'KeyD'
    for (const target of [screen.getByRole('textbox', { name: '输入框' }), screen.getByTestId('editable'), screen.getByRole('button', { name: '对话框内按钮' })]) {
      target.focus()
      fireEvent.keyDown(target, { code })
      expect(session.settings.danmaku.enabled).toBe(true)
    }
    for (const modifiers of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      fireEvent.keyDown(window, { code, ...modifiers })
      expect(session.settings.danmaku.enabled).toBe(true)
    }
    act(() => {
      for (const listener of embeddedLoginListeners) listener({ id: 'shortcut-guard', platform: 'bilibili', purpose: 'login', phase: 'loading' })
    })
    fireEvent.keyDown(window, { code })
    expect(session.settings.danmaku.enabled).toBe(true)
  })

  it('sends a dragged time line through the session, for the main picture only', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      void session.loadSource(role, { kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test' })
    }
    await flush()
    primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
    const seekTo = vi.spyOn(session, 'seekPlaybackTo').mockResolvedValue(true)
    const raw = vi.spyOn(session.engine, 'seek')
    renderStudio(session)
    await flush()

    const line = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(line)
    fireEvent.change(line, { target: { value: '40' } })
    fireEvent.pointerUp(line)
    expect(seekTo).toHaveBeenCalledWith('official', 40)
    expect(raw).not.toHaveBeenCalled()
  })

  it('puts a lone commentary on the big screen and gives it back when the picture arrives', async () => {
    const session = makeSession()
    renderStudio(session)
    await flush()
    await act(async () => {
      await session.loadSource('commentary', { kind: 'test', url: '/test-sources/commentary.mp4', input: 'c', label: 'c', loop: true, viaProxy: false, platform: 'test' })
    })
    await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))
    await act(async () => {
      await session.loadSource('official', { kind: 'test', url: '/test-sources/official.mp4', input: 'o', label: 'o', loop: true, viaProxy: false, platform: 'test' })
    })
    await waitFor(() => expect(session.snapshot.mainRole).toBe('official'))
  })

  it('says which side waits, not a signed number', async () => {
    const session = makeSession()
    session.updateSettings({ showManualAdjustControls: true })
    renderStudio(session)
    await flush()
    expect(screen.getByRole('button', { name: /未调整/ })).toBeInTheDocument()
  })

  it('opens the CS2 schedule from the top bar whether chat is open or closed and loads a picked stream into official', async () => {
    const now = Date.now()
    const streamUrl = 'https://www.twitch.tv/pgl_cs2'
    const originalFeature = apiClient.feature.bind(apiClient)
    const feature = vi.spyOn(apiClient, 'feature').mockImplementation(((method: string, args: unknown) => {
      if (method === 'getCs2Schedule') {
        return Promise.resolve({
          ok: true,
          value: {
            fetchedAt: now,
            source: 'liquipedia',
            attribution: '赛程数据来自 Liquipedia（CC-BY-SA 3.0）',
            stale: false,
            matches: [{
              id: 'topbar-schedule-match',
              startsAt: now - 600_000,
              state: 'live',
              teams: [{ name: 'G2 Esports', short: 'G2', logo: null }, { name: 'Natus Vincere', short: 'NAVI', logo: null }],
              score: [1, 0],
              bestOf: 3,
              streams: [{ platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: streamUrl, missing: null, videoId: null }],
              tournament: { name: 'PGL Masters Bucharest 2026', stage: 'Playoffs', tier: 1, url: 'https://liquipedia.net/counterstrike/PGL/2026/Masters', logo: null },
            }],
          },
        })
      }
      if (method === 'getStreamTitles') return Promise.resolve({ ok: true, value: [] })
      if (method === 'setCs2ScheduleFocus') return Promise.resolve({ ok: true, value: undefined })
      return originalFeature(method as never, args as never)
    }) as typeof apiClient.feature)
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: { code: 'not-live', message: '未开播' } } })
    try {
      const session = makeSession()
      const { container } = renderStudio(session)
      await flush()
      // While 添加直播间 covers the player, only its own CS2 赛程 entry is exposed to assistive queries.
      expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: /^CS2 赛程/ })).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: '跳过' }))

      await act(async () => {
        await session.loadSource('official', {
          kind: 'test', url: '/test-sources/official.mp4', input: 'official', label: 'official', loop: true, viaProxy: false, platform: 'test',
        })
        session.connectDanmaku('288016')
        session.updateSettings({ sidebarVisible: false })
        session.flush()
      })

      const studio = container.querySelector('.studio') as HTMLElement
      const topbar = container.querySelector('header.topbar') as HTMLElement
      expect(studio).toHaveAttribute('data-chat', 'closed')
      expect(topbar.querySelector('.topbar-tools')).not.toBeNull()
      expect(within(topbar).getByRole('button', { name: '设置' })).toBeVisible()
      const expandBtn = within(studio).getByRole('button', { name: '展开弹幕' })
      expect(expandBtn).toHaveClass('drawer-expand')
      expect(expandBtn).toBeVisible()

      const openSchedule = () => within(topbar).getByRole('button', { name: 'CS2 赛程' })
      expect(openSchedule()).toBeVisible()
      expect(openSchedule()).toHaveAttribute('title', 'CS2 赛程')

      fireEvent.click(openSchedule())
      const closedChatSheet = await screen.findByRole('dialog', { name: '赛程' })
      expect(within(closedChatSheet).getByRole('listitem', { name: 'G2 Esports 对 Natus Vincere' })).toBeInTheDocument()
      fireEvent.click(within(closedChatSheet).getByRole('button', { name: '关闭' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '赛程' })).toBeNull())

      await act(async () => {
        session.updateSettings({ sidebarVisible: true })
        session.flush()
      })
      expect(studio).toHaveAttribute('data-chat', 'open')
      expect(topbar.querySelector('.topbar-tools')).toBeNull()
      expect(openSchedule()).toBeVisible()

      fireEvent.click(openSchedule())
      const openChatSheet = await screen.findByRole('dialog', { name: '赛程' })
      const pick = await within(openChatSheet).findByRole('button', { name: '在 Twitch 观看 G2 Esports 对 Natus Vincere（pgl_cs2）' })
      fireEvent.click(pick)
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '赛程' })).toBeNull())
      await waitFor(() => expect(resolve).toHaveBeenCalled())
      expect(resolve.mock.calls[0]!.slice(0, 3)).toEqual([streamUrl, 'twitch', 'official'])
    } finally {
      feature.mockRestore()
      resolve.mockRestore()
    }
  })

  it('toggles auto-switch commentary from the align menu, keeps both videos connected via .pip-parked, and arbitrates S5 quick-switch & Volume UI', async () => {
    const session = makeSession()
    session.updateSettings({
      volume: { official: 0.7, commentary: 0.9 },
      muted: { official: false, commentary: false },
    })
    const { container } = renderStudio(session)
    await flush()

    // 1. Align options popover exposes the master auto-switch toggle and quick sensitivity selector once enabled.
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    const toggle = screen.getByRole('switch', { name: '画面不一致时自动切解说' })
    expect(toggle).not.toBeChecked()
    expect(screen.queryByRole('radiogroup', { name: '切换灵敏度' })).toBeNull()
    await act(async () => { fireEvent.click(toggle) })
    expect(session.settings.autoSwitchCommentary).toBe(true)
    const quickSensitivity = screen.getByRole('radiogroup', { name: '切换灵敏度' })
    expect(within(quickSensitivity).getByRole('radio', { name: '标准' })).toBeChecked()
    expect(within(quickSensitivity).queryByRole('radio', { name: '自定义' })).toBeNull()
    await act(async () => { fireEvent.click(within(quickSensitivity).getByRole('radio', { name: '灵敏' })) })
    expect(session.settings.autoSwitchSensitivity.preset).toBe('sensitive')
    expect(screen.queryByRole('button', { name: '微调参数' })).toBeNull()
    await act(async () => { fireEvent.click(within(quickSensitivity).getByRole('radio', { name: '标准' })) })
    expect(session.settings.autoSwitchSensitivity.preset).toBe('balanced')

    // 2. Load both sources, hide the secondary preview -> secondary video stays connected in `.pip-parked`
    // across auto-switch to commentary and return to official (zero unmount/detach).
    await act(async () => {
      await session.loadSource('official', { kind: 'test', url: '/test-sources/official.mp4', input: 'o', label: 'o', loop: true, viaProxy: false, platform: 'test' })
      await session.loadSource('commentary', { kind: 'test', url: '/test-sources/commentary.mp4', input: 'c', label: 'c', loop: true, viaProxy: false, platform: 'test' })
      primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
      primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
      session.flush()
    })
    const hideBtn = screen.getByRole('button', { name: '隐藏小画面' })
    fireEvent.click(hideBtn)
    await flush()
    const officialVideo = session.engine.element('official')
    const commentaryVideo = session.engine.element('commentary')
    expect(officialVideo.isConnected).toBe(true)
    expect(commentaryVideo.isConnected).toBe(true)
    expect(commentaryVideo.parentElement?.classList.contains('pip-parked')).toBe(true)
    // Dual-stream hidden preview stays live-painted so Chromium keeps driving rVFC frame matching.
    expect(commentaryVideo.parentElement?.classList.contains('is-live')).toBe(true)

    // Low-power PiP disables live-paint on the hidden parked host.
    await act(async () => {
      session.setPresentationReduced(true)
      session.flush()
    })
    expect(commentaryVideo.parentElement?.classList.contains('is-live')).toBe(false)
    await act(async () => {
      session.setPresentationReduced(false)
      session.flush()
    })
    expect(commentaryVideo.parentElement?.classList.contains('is-live')).toBe(true)

    // Simulate auto-switch taking over mainRole to commentary & returning to official.
    await act(async () => {
      session.setMainRole('commentary', { source: 'auto-switch' })
      session.flush()
    })
    expect(officialVideo.isConnected).toBe(true)
    expect(commentaryVideo.isConnected).toBe(true)
    expect(officialVideo.parentElement?.classList.contains('pip-parked')).toBe(true)
    expect(commentaryVideo.parentElement?.classList.contains('theater-main')).toBe(true)

    // 3. S5 quick-switch takes ownership cleanly without mutating audio, and return releases ownership cleanly.
    await act(async () => {
      session.setMainRole('official')
      session.flush()
    })
    const muteSpy = vi.spyOn(session.engine, 'setMuted')
    let token: number | null = null
    await act(async () => {
      token = session.enterCameraQuickSwitch()
      session.flush()
    })
    expect(token).not.toBeNull()
    expect(session.snapshot.mainRole).toBe('commentary')
    expect(session.snapshot.mainRoleOwner).toBe('quick-switch')
    expect(muteSpy).not.toHaveBeenCalled()
    await act(async () => {
      session.returnCameraQuickSwitch(token)
      session.flush()
    })
    expect(session.snapshot.mainRole).toBe('official')
    expect(session.snapshot.mainRoleOwner).toBe('default')
    expect(container.querySelector('.pip-parked')).not.toBeNull()
  })

  it('reflects autoSwitchMutedOfficial in transport Volume UI without overwriting persisted mute or LAN cast transientMuted', async () => {
    const session = makeSession()
    session.updateSettings({
      autoSwitchCommentary: true,
      volume: { official: 0.8, commentary: 0.9 },
      muted: { official: false, commentary: false },
    })
    renderStudio(session)
    await flush()
    await act(async () => {
      await session.loadSource('official', { kind: 'test', url: '/test-sources/official.mp4', input: 'o', label: 'o', loop: true, viaProxy: false, platform: 'test' })
      await session.loadSource('commentary', { kind: 'test', url: '/test-sources/commentary.mp4', input: 'c', label: 'c', loop: true, viaProxy: false, platform: 'test' })
      primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
      primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
      Object.defineProperty(session.engine.element('commentary'), 'webkitAudioDecodedByteCount', { configurable: true, value: 4096 })
      await session.setPlaying(true)
      // Step the real auto-switch controller into commentary ownership so Volume UI exercises real autoSwitchMutedOfficial.
      const internal = session as unknown as {
        autoSwitch: { markAligned: () => void; step: (input: Record<string, unknown>) => unknown }
        handleAutoSwitchAction: (a: unknown) => void
      }
      internal.autoSwitch.markAligned()
      let switchAction: unknown = { type: 'none' }
      for (let t = 10_000; t <= 17_000; t += 500) {
        switchAction = internal.autoSwitch.step({
          at: t, relation: 'diverged', mainRole: 'official', enabled: true,
          backToOfficial: true, playable: true, canAutoRealign: false, suppressed: false,
        })
        if ((switchAction as { type?: string })?.type === 'switch') break
      }
      internal.handleAutoSwitchAction(switchAction)
      session.flush()
    })
    expect(session.snapshot.autoSwitchMutedOfficial).toBe(true)
    const officialMuteBtn = screen.getByRole('button', { name: '取消画面静音' })
    expect(officialMuteBtn).toHaveAttribute('aria-pressed', 'true')
    expect(officialMuteBtn.getAttribute('title')).toContain('自动切至解说期间暂静音')

    // First click on Volume mute button clears autoSwitchMutedOfficial and restores sound immediately without mutating persisted settings.
    await act(async () => {
      fireEvent.click(officialMuteBtn)
      session.flush()
    })
    expect(session.snapshot.autoSwitchMutedOfficial).toBe(false)
    expect(session.engine.element('official').muted).toBe(false)
    expect(session.settings.muted.official).toBe(false)
    expect(screen.getByRole('button', { name: '画面静音' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('places a collapse button to the left of 收藏直播间, collapses/expands the upper toolbar, closes open topbar popovers, and persists state', async () => {
    window.localStorage.removeItem('stream-syncer:topbar-collapsed')
    try {
      const session = makeSession()
      const { container, unmount } = renderStudio(session)
      await flush()
      fireEvent.click(screen.getByRole('button', { name: '跳过' }))
      await flush()

      const topbar = container.querySelector('header.topbar') as HTMLElement
      const sources = topbar.querySelector('.topbar-sources') as HTMLElement
      const directButtons = Array.from(sources.children).filter((el): el is HTMLButtonElement => el.tagName === 'BUTTON')
      const collapseIndex = directButtons.findIndex(btn => btn.getAttribute('aria-label') === '收起顶部工具栏')
      const favIndex = directButtons.findIndex(btn => btn.getAttribute('aria-label') === '收藏直播间')
      expect(collapseIndex).toBeGreaterThanOrEqual(0)
      expect(favIndex).toBe(collapseIndex + 1)
      expect(topbar).not.toHaveAttribute('data-collapsed')
      expect(container.querySelector('.topbar-expand')).toBeNull()

      // Open a topbar popover (同屏观看) then click collapse: popover closes and topbar collapses.
      fireEvent.click(within(topbar).getByRole('button', { name: '同屏观看其他直播间' }))
      const addStreamDialog = screen.getByRole('dialog', { name: '同屏观看' })
      expect(addStreamDialog).toHaveAttribute('data-open', 'true')

      fireEvent.click(directButtons[collapseIndex]!)
      expect(topbar).toHaveAttribute('data-collapsed', 'true')
      expect(topbar).toHaveAttribute('aria-hidden', 'true')
      expect(topbar).toHaveAttribute('inert')
      expect(addStreamDialog).not.toHaveAttribute('data-open')
      expect(window.localStorage.getItem('stream-syncer:topbar-collapsed')).toBe('true')

      const expandBtn = screen.getByRole('button', { name: '展开顶部工具栏' })
      expect(expandBtn).toHaveClass('topbar-expand')
      expect(expandBtn).toHaveAttribute('title', '展开顶部工具栏')

      // Collapsed state persists across remount (`studio:entered` is already remembered so Intake does not block).
      unmount()
      const remounted = renderStudio(session)
      await flush()
      const remountedTopbar = remounted.container.querySelector('header.topbar') as HTMLElement
      expect(remountedTopbar).toHaveAttribute('data-collapsed', 'true')
      const remountedExpand = screen.getByRole('button', { name: '展开顶部工具栏' })

      // Expanding restores the topbar and clears persisted collapse flag.
      fireEvent.click(remountedExpand)
      expect(remountedTopbar).not.toHaveAttribute('data-collapsed')
      expect(remountedTopbar).not.toHaveAttribute('aria-hidden')
      expect(remountedTopbar).not.toHaveAttribute('inert')
      expect(remounted.container.querySelector('.topbar-expand')).toBeNull()
      expect(window.localStorage.getItem('stream-syncer:topbar-collapsed')).toBeNull()
    } finally {
      window.localStorage.removeItem('stream-syncer:topbar-collapsed')
    }
  })

  it('keeps the collapsed topbar expand handle visible while keyboard-focused during playback', async () => {
    window.localStorage.removeItem('stream-syncer:topbar-collapsed')
    vi.useFakeTimers()
    try {
      const session = makeSession()
      const { container } = renderStudio(session)
      await act(async () => {
        await session.loadSource('official', {
          kind: 'test', url: '/test-sources/official.mp4', input: 'official', label: 'official', loop: true, viaProxy: false, platform: 'test',
        })
        await session.setPlaying(true)
        session.flush()
      })
      const dismissIntake = screen.queryByRole('button', { name: /^(跳过|开始观看)$/ })
      if (dismissIntake) fireEvent.click(dismissIntake)

      const theater = container.querySelector('main.theater') as HTMLElement
      const collapseBtn = screen.getByRole('button', { name: '收起顶部工具栏' })
      fireEvent.click(collapseBtn, { detail: 0 })

      const expandBtn = screen.getByRole('button', { name: '展开顶部工具栏' })
      fireEvent.focus(expandBtn)
      await act(async () => { vi.advanceTimersByTime(4000) })
      expect(theater).toHaveAttribute('data-chrome', 'on')

      fireEvent.blur(expandBtn)
      await act(async () => { vi.advanceTimersByTime(3500) })
      expect(theater).toHaveAttribute('data-chrome', 'off')
    } finally {
      vi.useRealTimers()
      window.localStorage.removeItem('stream-syncer:topbar-collapsed')
    }
  })

  it('decides parked video live-paint policy cleanly across platforms, dual-stream sync, camera, popout, and split-screen states', () => {
    const base = {
      secondaryPopoutOpen: false,
      showPreview: false,
      secondaryInSplit: false,
      otherEmpty: false,
      mainEmpty: false,
      pipPresentationReduced: false,
      otherRole: 'commentary' as const,
      framing: false,
      cameraOverlayActive: true,
    }
    // Windows keeps hidden dual-stream and camera-only parked video off the live composited layer to avoid half-Hz throttling.
    expect(shouldKeepParkedVideoLive({ ...base, windows: true })).toBe(false)
    expect(shouldKeepParkedVideoLive({ ...base, windows: true, cameraOverlayActive: false })).toBe(false)
    // macOS / Linux retain live paint for dual-stream rVFC matching and parked camera capture.
    expect(shouldKeepParkedVideoLive({ ...base, windows: false })).toBe(true)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, cameraOverlayActive: false })).toBe(true)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, cameraOverlayActive: false, pipPresentationReduced: true })).toBe(false)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, cameraOverlayActive: true, pipPresentationReduced: true })).toBe(true)
    // Windows keeps framing and independent secondary popout off the live composited layer too
    // (non-live `.pip-parked` still drives 60fps rVFC + canvas capture without triggering Chromium's
    // dual-video half-refresh throttling); macOS / Linux retain live paint for both.
    expect(shouldKeepParkedVideoLive({ ...base, windows: true, framing: true })).toBe(false)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, framing: true })).toBe(true)
    expect(shouldKeepParkedVideoLive({ ...base, windows: true, secondaryPopoutOpen: true })).toBe(false)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, secondaryPopoutOpen: true })).toBe(true)
    // When secondary video is already mounted in PreviewPip, split-screen, or empty, parked host never paints live.
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, showPreview: true })).toBe(false)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, secondaryInSplit: true })).toBe(false)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, otherEmpty: true })).toBe(false)
    // Non-Windows keeps hidden official video live for dual-stream frame matching unless presentation is reduced.
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, otherRole: 'official' })).toBe(true)
    expect(shouldKeepParkedVideoLive({ ...base, windows: false, otherRole: 'official', pipPresentationReduced: true })).toBe(false)
  })

  it.each([
    { platform: 'win32' as const, expectLiveDuringCamera: false },
    { platform: 'darwin' as const, expectLiveDuringCamera: true },
    { platform: 'linux' as const, expectLiveDuringCamera: true },
  ])('on $platform keeps parked commentary video live during framing and avoids live-layer promotion on Windows', async ({ platform, expectLiveDuringCamera }) => {
    vi.stubGlobal('streamSyncer', { ...window.streamSyncer, platform })
    const session = makeSession()
    renderStudio(session)
    const commentary = session.engine.element('commentary')
    Object.defineProperties(commentary, {
      videoWidth: { configurable: true, value: 1280 },
      videoHeight: { configurable: true, value: 720 },
    })
    await act(async () => {
      await session.loadSource('official', { kind: 'test', url: '/test-sources/official.mp4', input: 'o', label: 'o', loop: true, viaProxy: false, platform: 'test' })
      await session.loadSource('commentary', { kind: 'test', url: '/test-sources/commentary.mp4', input: `cam-${platform}`, label: 'c', loop: true, viaProxy: false, platform: 'test' })
      primeMediaElement(session.engine.element('official'), { duration: 120, currentTime: 5 })
      primeMediaElement(commentary, { duration: 120, currentTime: 5 })
      session.flush()
    })

    fireEvent.click(screen.getByRole('button', { name: '隐藏小画面' }))
    const parkedHost = commentary.parentElement
    expect(parkedHost).toHaveClass('pip-parked')
    expect(parkedHost?.classList.contains('is-live')).toBe(expectLiveDuringCamera)

    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    try {
      fireEvent.click(screen.getByRole('button', { name: '框选主播摄像头' }))
      const dialog = await screen.findByRole('dialog', { name: '摄像头小窗' })
      expect(parkedHost?.classList.contains('is-live')).toBe(expectLiveDuringCamera)

      fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '摄像头小窗' })).toBeNull())
    } finally {
      ctxSpy.mockRestore()
    }

    expect(screen.getByRole('button', { name: '主播摄像头' })).toHaveClass('is-on')
    expect(commentary.isConnected).toBe(true)
    expect(commentary.parentElement).toBe(parkedHost)
    expect(parkedHost?.classList.contains('is-live')).toBe(expectLiveDuringCamera)
  })

  it.each([
    { platform: 'win32' as const, expectCanvasMirror: true },
    { platform: 'darwin' as const, expectCanvasMirror: false },
    { platform: 'linux' as const, expectCanvasMirror: false },
  ])('on $platform mounts PreviewPip via canvas mirror on Windows and keeps videos connected across swaps', async ({ platform, expectCanvasMirror }) => {
    vi.stubGlobal('streamSyncer', { ...window.streamSyncer, platform })
    const drawImage = vi.fn()
    const fillRect = vi.fn()
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage, fillRect, fillStyle: '#000' } as unknown as CanvasRenderingContext2D)
    try {
      const session = makeSession()
      const { container } = renderStudio(session)
      const official = session.engine.element('official')
      const commentary = session.engine.element('commentary')
      for (const video of [official, commentary]) {
        Object.defineProperties(video, {
          videoWidth: { configurable: true, value: 1280 },
          videoHeight: { configurable: true, value: 720 },
        })
      }
      await act(async () => {
        await session.loadSource('official', { kind: 'test', url: '/test-sources/official.mp4', input: 'o', label: 'o', loop: true, viaProxy: false, platform: 'test' })
        await session.loadSource('commentary', { kind: 'test', url: '/test-sources/commentary.mp4', input: 'c', label: 'c', loop: true, viaProxy: false, platform: 'test' })
        primeMediaElement(official, { duration: 120, currentTime: 5 })
        primeMediaElement(commentary, { duration: 120, currentTime: 5 })
        session.flush()
      })

      if (expectCanvasMirror) {
        expect(container.querySelector('.pip-mount canvas.media-element[data-role="commentary"]')).not.toBeNull()
        expect(container.querySelector('.pip-mount video')).toBeNull()
        expect(commentary.parentElement?.classList.contains('pip-parked')).toBe(true)
        expect(commentary.parentElement?.classList.contains('is-live')).toBe(false)
      } else {
        expect(container.querySelector('.pip-mount canvas')).toBeNull()
        expect(container.querySelector('.pip-mount video[data-role="commentary"]')).toBe(commentary)
      }

      // Swap roles: videos relocate cleanly without detaching and mirror switches to official.
      fireEvent.click(screen.getByRole('button', { name: '将解说切换为主画面' }))
      await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))
      expect(commentary.isConnected).toBe(true)
      expect(official.isConnected).toBe(true)
      expect(container.querySelector('.theater-main video')).toBe(commentary)
      if (expectCanvasMirror) {
        expect(container.querySelector('.pip-mount canvas.media-element[data-role="official"]')).not.toBeNull()
        expect(container.querySelector('.pip-mount video')).toBeNull()
        expect(official.parentElement?.classList.contains('pip-parked')).toBe(true)
        expect(official.parentElement?.classList.contains('is-live')).toBe(false)
      } else {
        expect(container.querySelector('.pip-mount video[data-role="official"]')).toBe(official)
      }
    } finally {
      ctxSpy.mockRestore()
    }
  })

  it('syncs Studio dock fullscreen state with native OS fullscreen and exits via windowControl on KeyF or button click without key-repeat oscillation', async () => {
    const windowListeners = new Set<(state: { maximized: boolean; fullscreen: boolean; focused: boolean }) => void>()
    const subSpy = vi.spyOn(apiClient, 'subscribeWindowState').mockImplementation((listener) => {
      windowListeners.add(listener)
      return () => { windowListeners.delete(listener) }
    })
    const getSpy = vi.spyOn(apiClient, 'getWindowState').mockResolvedValue({
      ok: true, value: { maximized: false, fullscreen: false, focused: true },
    })
    const ctrlSpy = vi.spyOn(apiClient, 'windowControl').mockImplementation(async (action) => {
      if (action === 'exit-fullscreen') {
        for (const listener of windowListeners) listener({ maximized: false, fullscreen: false, focused: true })
      }
      return { ok: true, value: { maximized: false, fullscreen: false, focused: true } }
    })
    const reqSpy = vi.spyOn(Element.prototype, 'requestFullscreen').mockResolvedValue(undefined)

    try {
      const session = makeSession()
      renderStudio(session)
      await flush()
      fireEvent.click(screen.getByRole('button', { name: '跳过' }))

      expect(screen.getByRole('button', { name: '全屏' })).toHaveAttribute('aria-pressed', 'false')

      // Native fullscreen push flips the dock button to 退出全屏.
      act(() => {
        for (const listener of windowListeners) listener({ maximized: false, fullscreen: true, focused: true })
      })
      const exitBtn = screen.getByRole('button', { name: '退出全屏' })
      expect(exitBtn).toHaveAttribute('aria-pressed', 'true')

      // Repeated KeyF is ignored; non-repeated KeyF exits native fullscreen without calling requestFullscreen().
      fireEvent.keyDown(window, { code: 'KeyF', key: 'f', repeat: true })
      expect(ctrlSpy).not.toHaveBeenCalled()
      fireEvent.keyDown(window, { code: 'KeyF', key: 'f', repeat: false })
      await waitFor(() => expect(ctrlSpy).toHaveBeenCalledExactlyOnceWith('exit-fullscreen'))
      expect(reqSpy).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: '全屏' })).toHaveAttribute('aria-pressed', 'false')

      // Clicking 退出全屏 button during native fullscreen also exits via IPC.
      act(() => {
        for (const listener of windowListeners) listener({ maximized: false, fullscreen: true, focused: true })
      })
      fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
      await waitFor(() => expect(ctrlSpy).toHaveBeenCalledTimes(2))
      expect(reqSpy).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: '全屏' })).toHaveAttribute('aria-pressed', 'false')
    } finally {
      subSpy.mockRestore()
      getSpy.mockRestore()
      ctrlSpy.mockRestore()
      reqSpy.mockRestore()
    }
  })

  it('toggles fullscreen when double-clicking the main video stage while ignoring controls, overlays, drags, and split-wall mode', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, {
        kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test',
      })
    }
    session.connectDanmaku('288016')
    session.flush()

    const { container } = renderStudio(session)
    await flush()

    const studio = container.querySelector('.studio') as HTMLElement
    const theaterMain = container.querySelector('.theater-main') as HTMLElement
    const officialVideo = session.engine.element('official')
    expect(theaterMain.contains(officialVideo)).toBe(true)

    let fsElement: Element | null = null
    const originalFsDesc = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fsElement,
    })
    const requestFullscreen = vi.fn(async function (this: Element) {
      fsElement = this
      document.dispatchEvent(new Event('fullscreenchange'))
    })
    const exitFullscreen = vi.fn(async () => {
      fsElement = null
      document.dispatchEvent(new Event('fullscreenchange'))
    })
    const originalExitDesc = Object.getOwnPropertyDescriptor(document, 'exitFullscreen')
    Object.defineProperty(studio, 'requestFullscreen', { configurable: true, value: requestFullscreen })
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen })

    try {
      // 1. Double-clicking the main stage enters fullscreen; double-clicking the video inside exits fullscreen.
      fireEvent.doubleClick(theaterMain)
      expect(requestFullscreen).toHaveBeenCalledTimes(1)
      expect(fsElement).toBe(studio)

      fireEvent.doubleClick(officialVideo)
      expect(exitFullscreen).toHaveBeenCalledTimes(1)
      expect(fsElement).toBeNull()

      // 2. Modifier keys and interactive sibling controls do not toggle fullscreen.
      fireEvent.doubleClick(theaterMain, { ctrlKey: true })
      fireEvent.doubleClick(screen.getByRole('button', { name: '播放' }))
      fireEvent.doubleClick(screen.getByRole('button', { name: '收藏直播间' }))
      fireEvent.doubleClick(screen.getByRole('button', { name: '将解说切换为主画面' }))
      expect(requestFullscreen).toHaveBeenCalledTimes(1)

      // 3. First click dismissing an open floating panel (弹幕设置) must not escalate into fullscreen on rapid double-click.
      fireEvent.click(screen.getByRole('button', { name: '弹幕设置' }))
      expect(screen.getByRole('complementary', { name: '弹幕设置' })).toBeInTheDocument()
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 1, clientX: 200, clientY: 200 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 1, clientX: 200, clientY: 200 })
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 1, clientX: 200, clientY: 200 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 2, clientX: 200, clientY: 200 })
      fireEvent.doubleClick(theaterMain, { button: 0, clientX: 200, clientY: 200 })
      expect(screen.queryByRole('complementary', { name: '弹幕设置' })).toBeNull()
      expect(requestFullscreen).toHaveBeenCalledTimes(1)

      // 4. Dragging across the video stage suppresses double-click fullscreen.
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 2, clientX: 100, clientY: 100 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 1, clientX: 100, clientY: 100 })
      fireEvent.pointerMove(theaterMain, { button: 0, pointerId: 2, clientX: 130, clientY: 100 })
      fireEvent.pointerUp(theaterMain, { button: 0, pointerId: 2, clientX: 130, clientY: 100 })
      fireEvent.doubleClick(theaterMain, { button: 0, clientX: 130, clientY: 100 })
      expect(requestFullscreen).toHaveBeenCalledTimes(1)

      // 5. Clicking the main stage once, then immediately double-clicking a floating control (隐藏小画面)
      //    whose first click unmounts PreviewPip and exposes .theater-main for click 2, must not trigger fullscreen.
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 3, clientX: 200, clientY: 200 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 1, clientX: 200, clientY: 200 })
      fireEvent.pointerUp(theaterMain, { button: 0, pointerId: 3, clientX: 200, clientY: 200 })
      const hidePreviewBtn = screen.getByRole('button', { name: '隐藏小画面' })
      fireEvent.mouseDown(hidePreviewBtn, { button: 0, detail: 1, clientX: 220, clientY: 220 })
      fireEvent.click(hidePreviewBtn)
      expect(screen.queryByRole('button', { name: '隐藏小画面' })).toBeNull()
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 3, clientX: 220, clientY: 220 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 2, clientX: 220, clientY: 220 })
      fireEvent.doubleClick(theaterMain, { button: 0, clientX: 220, clientY: 220 })
      expect(requestFullscreen).toHaveBeenCalledTimes(1)

      // 5b. First click dismissing an open unpinned QuickDanmakuBar must not escalate into fullscreen on rapid double-click.
      await act(async () => { session.updateSettings({ sidebarVisible: false }); session.flush() })
      fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
      expect(container.querySelector('.quick-say[data-open="true"]')).not.toBeNull()
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 4, clientX: 240, clientY: 240 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 1, clientX: 240, clientY: 240 })
      fireEvent.pointerDown(theaterMain, { button: 0, pointerId: 4, clientX: 240, clientY: 240 })
      fireEvent.mouseDown(theaterMain, { button: 0, detail: 2, clientX: 240, clientY: 240 })
      fireEvent.doubleClick(theaterMain, { button: 0, clientX: 240, clientY: 240 })
      expect(container.querySelector('.quick-say[data-open="true"]')).toBeNull()
      expect(requestFullscreen).toHaveBeenCalledTimes(1)

      // 6. Restore preview, join wall split mode, and verify wall split disables main-stage double-click fullscreen.
      const commentaryChip = screen.getByRole('button', { name: /^解说：/ })
      fireEvent.click(commentaryChip)
      const commentaryPanel = screen.getByRole('dialog', { name: '解说片源' })
      fireEvent.click(within(commentaryPanel).getByRole('switch', { name: '显示小画面' }))
      fireEvent.click(commentaryChip)
      fireEvent.click(screen.getByRole('button', { name: '并入分屏' }))
      await waitFor(() => expect(container.querySelector('.streams-stage[data-split="wall"]')).not.toBeNull())
      fireEvent.doubleClick(theaterMain)
      expect(requestFullscreen).toHaveBeenCalledTimes(1)
    } finally {
      if (originalFsDesc) Object.defineProperty(document, 'fullscreenElement', originalFsDesc)
      else Reflect.deleteProperty(document, 'fullscreenElement')
      if (originalExitDesc) Object.defineProperty(document, 'exitFullscreen', originalExitDesc)
      else Reflect.deleteProperty(document, 'exitFullscreen')
    }
  })

  it('auto-collapses the chat drawer on fullscreen without mutating sidebarVisible, restores on exit, and honors manual fullscreen toggles', async () => {
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'test', url: '/test-sources/official.mp4', input: 'official', label: 'official', loop: true, viaProxy: false, platform: 'test',
    })
    session.connectDanmaku('288016')
    session.updateSettings({ sidebarVisible: true })
    session.flush()

    const { container } = renderStudio(session)
    await flush()

    const studio = container.querySelector('.studio') as HTMLElement
    let fsElement: Element | null = null
    const originalFsDesc = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fsElement,
    })
    const setFullscreen = (active: boolean): void => {
      act(() => {
        fsElement = active ? studio : null
        document.dispatchEvent(new Event('fullscreenchange'))
      })
    }

    try {
      expect(studio).toHaveAttribute('data-chat', 'open')
      expect(session.settings.sidebarVisible).toBe(true)

      // 1. Entering fullscreen auto-collapses the sidebar without overwriting persisted sidebarVisible.
      setFullscreen(true)
      expect(studio).toHaveAttribute('data-chat', 'closed')
      expect(session.settings.sidebarVisible).toBe(true)
      expect(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? '{}').sidebarVisible).toBe(true)
      expect(screen.getByRole('button', { name: '展开弹幕' })).toBeVisible()
      expect(screen.getByRole('button', { name: '快捷发弹幕' })).toBeVisible()

      // 2. Exiting fullscreen with no manual sidebar changes automatically restores the sidebar.
      setFullscreen(false)
      expect(studio).toHaveAttribute('data-chat', 'open')
      expect(session.settings.sidebarVisible).toBe(true)

      // 3. During fullscreen, pressing the toggleSidebar shortcut (KeyC) manually opens it,
      //    and pressing KeyC again closes it and persists the manual choice past fullscreen exit.
      setFullscreen(true)
      expect(studio).toHaveAttribute('data-chat', 'closed')

      await act(async () => { fireEvent.keyDown(window, { code: 'KeyC' }); session.flush() })
      expect(studio).toHaveAttribute('data-chat', 'open')
      expect(session.settings.sidebarVisible).toBe(true)

      await act(async () => { fireEvent.keyDown(window, { code: 'KeyC' }); session.flush() })
      expect(studio).toHaveAttribute('data-chat', 'closed')
      expect(session.settings.sidebarVisible).toBe(false)

      setFullscreen(false)
      expect(studio).toHaveAttribute('data-chat', 'closed')
      expect(session.settings.sidebarVisible).toBe(false)

      // 4. Starting windowed with sidebarVisible=false stays closed across fullscreen,
      //    and manually clicking 展开弹幕 during fullscreen keeps it open on exit.
      setFullscreen(true)
      expect(studio).toHaveAttribute('data-chat', 'closed')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '展开弹幕' })); session.flush() })
      expect(studio).toHaveAttribute('data-chat', 'open')
      expect(session.settings.sidebarVisible).toBe(true)

      setFullscreen(false)
      expect(studio).toHaveAttribute('data-chat', 'open')
      expect(session.settings.sidebarVisible).toBe(true)
    } finally {
      if (originalFsDesc) Object.defineProperty(document, 'fullscreenElement', originalFsDesc)
      else Reflect.deleteProperty(document, 'fullscreenElement')
    }
  })
})
