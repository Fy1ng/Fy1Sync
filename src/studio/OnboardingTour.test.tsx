import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OnboardingBootstrap } from '../../electron/onboardingBootstrap'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { ONBOARDING_HANDOFF_KEY, readOnboardingRecord, saveOnboardingRecord, writeOnboardingHandoff } from '../app/onboarding'
import { SETTINGS_KEY } from '../app/settings'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { pluginHost } from '../plugins/pluginHost'
import { primeMediaElement } from '../test/setup'
import { Studio } from './Studio'
import { StartWindow } from './StartWindow'

const sessions: Session[] = []
let mockBootstrap: OnboardingBootstrap | null = { firstLaunchEligible: true }
const openPlayerSpy = vi.fn(async () => ({ ok: true as const, value: { presented: true } }))
const openStartSpy = vi.fn(async () => ({ ok: true as const, value: { presented: true } }))

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function stubElementRects(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('hidden') || this.classList.contains('is-tour-hidden') || this.closest('[hidden], .is-tour-hidden')) {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    }
    return { top: 120, left: 120, right: 320, bottom: 180, width: 200, height: 60, x: 120, y: 120, toJSON: () => ({}) } as DOMRect
  })
}

async function loadReadyStream(session: Session, role: 'official' | 'commentary'): Promise<void> {
  await act(async () => {
    await session.loadSource(role, {
      kind: 'progressive',
      url: `https://example.test/${role}.mp4`,
      input: `https://example.test/${role}.mp4`,
      label: role === 'official' ? '官方流' : '解说流',
      loop: false,
      viaProxy: false,
    })
    const video = session.engine.element(role)
    primeMediaElement(video)
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 })
    video.dispatchEvent(new Event('loadeddata'))
    session.flush()
  })
}

beforeEach(() => {
  pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
  localStorage.clear()
  sessionStorage.clear()
  mockBootstrap = { firstLaunchEligible: true }
  openPlayerSpy.mockClear()
  openStartSpy.mockClear()
  stubElementRects()
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getOnboardingBootstrap') {
        return mockBootstrap ? { ok: true, value: mockBootstrap } : { ok: true, value: { presets: [] } }
      }
      if (method === 'openPlayerWindow') return openPlayerSpy()
      if (method === 'openStartMenu') return openStartSpy()
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main' } }
      if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false }, douyin: { loggedIn: false }, twitch: { loggedIn: false } } }
      if (method === 'getOnlineUpdateState') {
        return {
          ok: true,
          value: {
            currentAppVersion: '0.7.3',
            phase: 'idle',
            source: 'github',
            availableSources: ['github'],
            application: { kind: 'application', phase: 'idle', downloadedBytes: 0, totalBytes: 0 },
          },
        }
      }
      if (method === 'getWorkspaceState') {
        return {
          ok: true,
          value: {
            mode: 'split',
            startOpen: true,
            playerOpen: false,
            playerPresented: false,
            restoring: false,
            restoreProblem: null,
            slots: {
              official: { status: 'empty', busy: false, loggingIn: false, updatingTool: false, firstFrame: false, descriptor: null, problem: null, notes: [], login: null, signedIn: false, mediaError: null },
              commentary: { status: 'empty', busy: false, loggingIn: false, updatingTool: false, firstFrame: false, descriptor: null, problem: null, notes: [], login: null, signedIn: false, mediaError: null },
            },
          },
        }
      }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: () => () => {},
    subscribeEmbeddedLogin: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('interactive onboarding tour (extended Variant B) & two-stream Intake flow', () => {
  it('keeps Intake open with styled Skip/Start button after only 1 stream loads, and auto-enters player only once BOTH official and commentary are ready', async () => {
    saveOnboardingRecord({ status: 'completed' })
    const session = makeSession()
    render(<StrictMode><SessionProvider session={session}><Studio /></SessionProvider></StrictMode>)

    const skipBtn = screen.getByRole('button', { name: '跳过' })
    expect(skipBtn).toHaveClass('btn-glass')

    // Load official only -> Intake MUST remain open, button becomes styled `开始观看`.
    await loadReadyStream(session, 'official')
    act(() => { session.connectDanmaku('huya:825801'); session.flush() })
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
    // Right-hand ChatDrawer must stay hidden while 添加直播间 is visible!
    expect(screen.queryByRole('complementary', { name: '弹幕' })).toBeNull()
    const startBtn = screen.getByRole('button', { name: '开始观看' })
    expect(startBtn).toHaveClass('btn-solid')

    // Home Intake exposes 设置 in its own top-right bar before entering the player.
    expect(within(screen.getByRole('dialog', { name: '添加直播间' })).getByRole('button', { name: '设置' })).toBeInTheDocument()

    // Load commentary as well -> BOTH ready -> Intake auto-closes into player, and ChatDrawer now appears!
    await loadReadyStream(session, 'commentary')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '添加直播间' })).toBeNull())
    const drawer = screen.getByRole('complementary', { name: '弹幕' })
    expect(drawer).toBeInTheDocument()
    // Collapse button sits left of room title, and 设置 sits rightmost in the drawer header.
    const header = drawer.querySelector('.drawer-head')!
    const collapseBtn = within(drawer).getByRole('button', { name: '收起弹幕' })
    const titleEl = header.querySelector('.drawer-title')!
    const settingsBtn = within(drawer).getByRole('button', { name: '设置' })
    expect(Boolean(collapseBtn.compareDocumentPosition(titleEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    const headerButtons = [...header.querySelectorAll('button')]
    expect(headerButtons[headerButtons.length - 1]).toBe(settingsBtn)

    // Clicking collapse retracts the drawer cleanly (inert during slide-right, then unmounts) and reveals the right-edge expand button.
    fireEvent.click(collapseBtn)
    act(() => { session.flush() })
    const studioEl = document.querySelector('.studio') as HTMLElement
    expect(studioEl).toHaveAttribute('data-chat', 'closed')
    const slot = studioEl.querySelector('.drawer-slot') as HTMLElement
    expect(slot).toHaveAttribute('aria-hidden', 'true')
    expect(slot.querySelector('.drawer')).not.toBeNull()
    const expandBtn = screen.getByRole('button', { name: '展开弹幕' })
    expect(expandBtn).toHaveClass('drawer-expand')
    await waitFor(() => expect(slot.querySelector('.drawer')).toBeNull(), { timeout: 1000 })

    // Clicking the right-edge expand button slides the chat drawer back open.
    fireEvent.click(expandBtn)
    act(() => { session.flush() })
    expect(studioEl).toHaveAttribute('data-chat', 'open')
    expect(screen.getByRole('complementary', { name: '弹幕' })).toBeInTheDocument()
  })

  it('auto-starts interactive Stage 1 on clean first launch, locks input on Step 2 -> jumps to CS2 赛程 teaser -> guides inside 赛程 dialog -> unlocks for commentary & runs Stage 2', async () => {
    const now = Date.now()
    const streamUrl = 'https://www.twitch.tv/pgl'
    const schedulePayload = {
      fetchedAt: now,
      source: 'liquipedia' as const,
      attribution: '赛程数据来自 Liquipedia（CC-BY-SA 3.0）',
      matches: [{
        id: 'major-live-1',
        startsAt: now - 300_000,
        state: 'live' as const,
        teams: [
          { name: 'MOUZ', short: 'MOUZ', logo: null },
          { name: 'Team Vitality', short: 'Vitality', logo: null },
        ],
        score: [1, 0] as [number, number],
        bestOf: 3,
        tournament: {
          name: 'PGL Major Singapore 2026',
          stage: 'Round 4',
          tier: 1 as const,
          major: true,
          url: 'https://liquipedia.net/counterstrike/PGL/2026/Singapore/Stage_3#Round_4',
          logo: null,
        },
        streams: [
          { platform: 'twitch' as const, entry: 'PGL', channel: 'pgl', url: streamUrl, missing: null, videoId: null },
        ],
      }],
    }
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation((async (method: string) => {
      if (method === 'getOnboardingBootstrap') return { ok: true, value: mockBootstrap }
      if (method === 'getCs2Schedule') return { ok: true, value: schedulePayload }
      if (method === 'getStreamTitles') {
        return {
          ok: true,
          value: [{ platform: 'twitch', channel: 'pgl', videoId: null, title: '[A] MOUZ vs Vitality PGL Major', stage: 'A', live: true }],
        }
      }
      if (method === 'getOnlineUpdateState') {
        return {
          ok: true,
          value: {
            enabled: false,
            activePrompt: null,
            application: { kind: 'application', phase: 'idle', downloadedBytes: 0, totalBytes: 0 },
          },
        }
      }
      if (method === 'getDanmakuFeatures') {
        return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } }
      }
      return { ok: true, value: {} }
    }) as typeof apiClient.feature)
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: { ok: false, failure: { code: 'not-live', message: '未开播' } },
    })

    try {
      const session = makeSession()
      render(<StrictMode><SessionProvider session={session}><Studio /></SessionProvider></StrictMode>)

      // Step 1: 画面 is selected by default and input is temporarily locked for the CS2 赛程 teaser.
      expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()
      expect(screen.getByRole('radio', { name: /画面/ })).toBeChecked()

      const input = screen.getByRole('textbox', { name: '直播间链接' }) as HTMLInputElement
      expect(input).toHaveAttribute('readonly')
      fireEvent.change(input, { target: { value: '6979222' } })
      expect(input.value).toBe('')

      // Clicking the locked input jumps straight to Step 2: "或许……还可以更简单：" pointing at CS2 赛程.
      fireEvent.click(input)
      expect(await screen.findByText('或许……还可以更简单：')).toBeInTheDocument()

      // Clicking CS2 赛程 opens the ScheduleSheet dialog with prefetched live titles already settled on frame 0 AND renders Step 4 inside that dialog.
      fireEvent.click(screen.getByRole('button', { name: /^CS2 赛程/ }))
      const scheduleDialog = await screen.findByRole('dialog', { name: '赛程' })
      expect(within(scheduleDialog).getByText('[A] MOUZ vs Vitality PGL Major')).toBeInTheDocument()
      expect(await within(scheduleDialog).findByText('挑选一路想看的比赛直播')).toBeInTheDocument()
      // Floating guide ring inside 赛程 hugs the watch buttons with balanced breathing room (+5px pad, not oversized +8px).
      const floatingRing = scheduleDialog.querySelector('.onboarding-ring') as HTMLElement | null
      expect(floatingRing).not.toBeNull()
      expect(floatingRing!.style.width).toBe('210px')
      expect(floatingRing!.style.height).toBe('70px')

      // Fallback button ("没有想看的，手动填") closes 赛程 and unlocks the Intake input for manual entry.
      fireEvent.click(within(scheduleDialog).getByRole('button', { name: '没有想看的，手动填' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '赛程' })).toBeNull())
      expect(await screen.findByText('自由添加「画面」与「解说」')).toBeInTheDocument()
      const unlockedInput = screen.getByRole('textbox', { name: '直播间链接' }) as HTMLInputElement
      expect(unlockedInput).not.toHaveAttribute('readonly')
      fireEvent.change(unlockedInput, { target: { value: '6979222' } })
      expect(unlockedInput.value).toBe('6979222')
      expect(screen.getByRole('radiogroup', { name: '选择房间号所属平台' })).toBeInTheDocument()

      // Step back to Step 3, reopen 赛程, and pick a real match stream -> advances to Step 5 ("再加一路「解说」间").
      fireEvent.click(screen.getByRole('button', { name: '上一步' }))
      expect(await screen.findByText('或许……还可以更简单：')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /^CS2 赛程/ }))
      const scheduleDialog2 = await screen.findByRole('dialog', { name: '赛程' })
      expect(await within(scheduleDialog2).findByText('挑选一路想看的比赛直播')).toBeInTheDocument()
      const watchBtn = await within(scheduleDialog2).findByRole('button', { name: /在 Twitch 观看 MOUZ 对 Team Vitality/ })
      fireEvent.click(watchBtn)
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '赛程' })).toBeNull())
      expect(resolveSpy).toHaveBeenCalled()
      expect(await screen.findByText(/再加一路「解说」间|自由添加「画面」与「解说」/)).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '我自己继续添加' }))
      expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
      expect(readOnboardingRecord()).toMatchObject({ status: 'pending-player' })
      expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()

      // Load only 1 stream -> Intake stays open -> viewer clicks 开始观看 button to enter player -> Stage 2 starts!
      await loadReadyStream(session, 'official')
      expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '开始观看' }))

      expect(await screen.findByText('一键「自动对齐」与精细微调')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '下一步' }))
      expect(screen.getByText('两路声音分开控制')).toBeInTheDocument()

      // Native DOM `change` (slider commit) advances cleanly, auto-skipping camera step when only official is loaded!
      const slider = screen.getByRole('slider', { name: '解说音量' })
      await act(async () => {
        slider.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(await screen.findByText('副画面小窗、画质与弹幕控制')).toBeInTheDocument()
      expect(screen.getByText('3 / 4')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '下一步' }))
      expect(screen.getByText('换源、账号与「设置」中心')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '完成引导' }))

      expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
      expect(readOnboardingRecord()).toMatchObject({ status: 'completed' })
    } finally {
      featureSpy.mockRestore()
      resolveSpy.mockRestore()
    }
  })

  it('guides camera framing seamlessly inside 摄像头小窗 when commentary is ready (both fallback skip and save flows)', async () => {
    saveOnboardingRecord({ status: 'pending-player' })
    mockBootstrap = { firstLaunchEligible: false }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)

    const session = makeSession()
    render(<StrictMode><SessionProvider session={session}><Studio /></SessionProvider></StrictMode>)

    // Load both official and commentary -> Intake auto-closes -> Stage 2 starts with camera steps enabled.
    await loadReadyStream(session, 'official')
    await loadReadyStream(session, 'commentary')
    Object.defineProperty(session.engine.element('commentary'), 'videoHeight', { configurable: true, value: 720 })

    expect(await screen.findByText('一键「自动对齐」与精细微调')).toBeInTheDocument()
    expect(screen.getByText('1 / 6')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    expect(screen.getByText('两路声音分开控制')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))

    // Dedicated Stage 2 camera step spotlights 框选主播摄像头.
    expect(screen.getByText('抠出主播摄像头浮窗')).toBeInTheDocument()
    expect(screen.getByText('3 / 6')).toBeInTheDocument()

    // Clicking the real 框选主播摄像头 icon opens 摄像头小窗 with non-overlapping top guide banner inside the dialog.
    fireEvent.click(screen.getByRole('button', { name: '框选主播摄像头' }))
    const framingDialog = await screen.findByRole('dialog', { name: '摄像头小窗' })
    expect(await within(framingDialog).findByText('框选主播摄像头并一键「贴边」')).toBeInTheDocument()
    expect(within(framingDialog).getByRole('region', { name: /新手引导/ })).toHaveClass('is-dialog-banner')

    // Clicking fallback button closes 摄像头小窗 cleanly and advances to 副画面小窗、画质与弹幕控制.
    fireEvent.click(within(framingDialog).getByRole('button', { name: '暂不框选，继续' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '摄像头小窗' })).toBeNull())
    expect(await screen.findByText('副画面小窗、画质与弹幕控制')).toBeInTheDocument()

    // Step back to 抠出主播摄像头浮窗, reopen 摄像头小窗, and click real 保存 -> saves camera & advances cleanly!
    fireEvent.click(screen.getByRole('button', { name: '上一步' }))
    expect(await screen.findByText('抠出主播摄像头浮窗')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '框选主播摄像头' }))
    const framingDialog2 = await screen.findByRole('dialog', { name: '摄像头小窗' })
    const saveBtn = await within(framingDialog2).findByRole('button', { name: '保存' })
    await waitFor(() => expect(saveBtn).toBeEnabled())
    fireEvent.click(saveBtn)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '摄像头小窗' })).toBeNull())
    expect(await screen.findByText('副画面小窗、画质与弹幕控制')).toBeInTheDocument()
  })

  it('never interrupts existing users when localStorage or main process reports prior usage', async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ sidebarVisible: true }))
    const session1 = makeSession()
    const view1 = render(<SessionProvider session={session1}><Studio /></SessionProvider>)
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
    expect(readOnboardingRecord()?.status).toBe('existing-user')
    view1.unmount()

    localStorage.clear()
    mockBootstrap = { firstLaunchEligible: false }
    const session2 = makeSession()
    render(<SessionProvider session={session2}><Studio /></SessionProvider>)
    await waitFor(() => expect(readOnboardingRecord()?.status).toBe('existing-user'))
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
  })

  it('preserves pending-player Stage 2 resumption across restart even when main reports firstLaunchEligible=false', async () => {
    saveOnboardingRecord({ status: 'pending-player' })
    mockBootstrap = { firstLaunchEligible: false }
    const session = makeSession()
    render(<SessionProvider session={session}><Studio /></SessionProvider>)

    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
    await loadReadyStream(session, 'official')
    expect(await screen.findByText('一键「自动对齐」与精细微调')).toBeInTheDocument()
  })

  it('supports manual replay from both Intake footer and Settings > 关于, preserves Intake draft across player steps, and handles Escape & native dialog pause', async () => {
    saveOnboardingRecord({ status: 'completed' })
    const session = makeSession()
    render(<SessionProvider session={session}><Studio /></SessionProvider>)
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()

    // 画面 is selected by default; type a draft directly without clicking 画面 first before starting manual replay.
    expect(screen.getByRole('radio', { name: /画面/ })).toBeChecked()
    fireEvent.change(screen.getByRole('textbox', { name: '直播间链接' }), { target: { value: 'https://www.douyu.com/9999' } })
    fireEvent.click(screen.getByRole('button', { name: '新手引导' }))
    expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()

    // Walk all Stage 1 steps into Stage 2 -> Intake hides cleanly without losing draft.
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    fireEvent.click(screen.getByRole('button', { name: '看播放控制栏' }))
    expect(screen.getByText('一键「自动对齐」与精细微调')).toBeInTheDocument()
    expect(document.querySelector('.intake.is-tour-hidden')).not.toBeNull()

    // Held Escape skips ONLY tour and keeps Intake open with the exact draft intact!
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Escape', repeat: true })
    fireEvent.keyUp(window, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
    expect(screen.getByRole('dialog', { name: '添加直播间' })).toBeInTheDocument()
    expect((screen.getByRole('textbox', { name: '直播间链接' }) as HTMLInputElement).value).toBe('https://www.douyu.com/9999')

    // Reopen from Settings > 通用 > 关于与维护 > 重新查看新手引导 and verify native <dialog open> pauses tour.
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const settings = await screen.findByRole('dialog', { name: '设置' })
    fireEvent.click(within(settings).getByRole('tab', { name: '关于与维护' }))
    fireEvent.click(await within(settings).findByRole('button', { name: '重新查看新手引导' }))

    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
    expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()

    const nativeDialog = document.createElement('dialog')
    nativeDialog.setAttribute('open', '')
    document.body.appendChild(nativeDialog)
    await waitFor(() => expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull())
    nativeDialog.remove()
    expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()
  })

  it('hands off split-window manual replay cleanly between /start and /player with priority over pending-player', async () => {
    saveOnboardingRecord({ status: 'completed' })
    const startSession = makeSession()
    const startView = render(<SessionProvider session={startSession}><StartWindow /></SessionProvider>)

    fireEvent.click(screen.getByRole('button', { name: '新手引导' }))
    expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    fireEvent.click(screen.getByRole('button', { name: '看播放控制栏' }))

    await waitFor(() => expect(openPlayerSpy).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()
    expect(localStorage.getItem(ONBOARDING_HANDOFF_KEY)).not.toBeNull()
    startView.unmount()

    saveOnboardingRecord({ status: 'pending-player' })
    const playerSession = makeSession()
    render(<SessionProvider session={playerSession}><Studio windowMode="split" /></SessionProvider>)
    expect(await screen.findByText('一键「自动对齐」与精细微调')).toBeInTheDocument()
    expect(localStorage.getItem(ONBOARDING_HANDOFF_KEY)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '上一步' }))
    await waitFor(() => expect(openStartSpy).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('region', { name: /新手引导/ })).toBeNull()

    cleanup()
    const startSession2 = makeSession()
    render(<SessionProvider session={startSession2}><StartWindow /></SessionProvider>)
    expect(await screen.findByText('自由添加「画面」与「解说」')).toBeInTheDocument()
  })

  it('round-trips writeOnboardingHandoff cleanly', () => {
    const h = writeOnboardingHandoff({
      targetWindow: 'player',
      mode: 'manual',
      step: 'first',
      restoreStartOnExit: true,
    })
    expect(h.version).toBe(1)
    expect(localStorage.getItem(ONBOARDING_HANDOFF_KEY)).toContain(h.id)
  })

  it('re-measures floating ring inside 赛程 after tab-switch panel animation settles so the ring never stays shifted downward', async () => {
    const now = Date.now()
    const multiTabSchedule = {
      fetchedAt: now,
      source: 'liquipedia' as const,
      attribution: '赛程数据来自 Liquipedia（CC-BY-SA 3.0）',
      matches: [
        {
          id: 'tab1-match',
          startsAt: now - 300_000,
          state: 'live' as const,
          teams: [{ name: 'Alliance', short: null, logo: null }, { name: 'Coinstep', short: null, logo: null }],
          score: [1, 0] as [number, number],
          bestOf: 3,
          tournament: { name: 'Event Alpha', stage: null, tier: 1 as const, url: 'https://liquipedia.net/counterstrike/Event_Alpha', logo: null },
          streams: [{ platform: 'twitch' as const, entry: 'Alpha', channel: 'alpha', url: 'https://www.twitch.tv/alpha', missing: null, videoId: null }],
        },
        {
          id: 'tab2-match',
          startsAt: now + 3_600_000,
          state: 'upcoming' as const,
          teams: [{ name: 'Lynn Vision', short: null, logo: null }, { name: 'Ex-Alter Ego', short: null, logo: null }],
          score: null,
          bestOf: 3,
          tournament: { name: 'Event Beta', stage: null, tier: 3 as const, url: 'https://liquipedia.net/counterstrike/Event_Beta', logo: null },
          streams: [{ platform: 'twitch' as const, entry: 'Beta', channel: 'beta', url: 'https://www.twitch.tv/beta', missing: null, videoId: null }],
        },
      ],
    }

    let tab2AnimOffset = 0
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('hidden') || this.classList.contains('is-tour-hidden') || this.closest('[hidden], .is-tour-hidden')) {
        return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (this.getAttribute('data-tour') === 'schedule-watch') {
        const top = 220.4 + tab2AnimOffset
        return { top, left: 600.3, right: 720.3, bottom: top + 28, width: 120, height: 28, x: 600.3, y: top, toJSON: () => ({}) } as DOMRect
      }
      return { top: 60, left: 60, right: 1000, bottom: 760, width: 940, height: 700, x: 60, y: 60, toJSON: () => ({}) } as DOMRect
    })

    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation((async (method: string) => {
      if (method === 'getOnboardingBootstrap') return { ok: true, value: mockBootstrap }
      if (method === 'getCs2Schedule') return { ok: true, value: multiTabSchedule }
      if (method === 'getStreamTitles') return { ok: true, value: [] }
      if (method === 'getOnlineUpdateState') {
        return { ok: true, value: { enabled: false, activePrompt: null, application: { kind: 'application', phase: 'idle', downloadedBytes: 0, totalBytes: 0 } } }
      }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } }
      return { ok: true, value: {} }
    }) as typeof apiClient.feature)

    try {
      const session = makeSession()
      render(<SessionProvider session={session}><Studio /></SessionProvider>)
      // Walk to Step 3 inside 赛程 dialog (Step 1 is already the locked input teaser with 画面 pre-selected).
      expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()
      fireEvent.click(await screen.findByRole('textbox', { name: '直播间链接' }))
      fireEvent.click(await screen.findByRole('button', { name: /^CS2 赛程/ }))
      const dialog = await screen.findByRole('dialog', { name: '赛程' })
      expect(await within(dialog).findByText('挑选一路想看的比赛直播')).toBeInTheDocument()

      // Wait for initial mount settle loop (>360ms) to finish before switching tabs.
      await new Promise(resolve => setTimeout(resolve, 420))

      // Simulate SideTabs 150ms translateY(4px -> 0) WAAPI animation on switching to Event Beta.
      tab2AnimOffset = 4
      fireEvent.click(within(dialog).getByRole('tab', { name: /Event Beta/ }))
      await waitFor(() => {
        const ring = dialog.querySelector('.onboarding-ring') as HTMLElement | null
        expect(ring?.style.top).toBe('219px') // Math.round(220.4 + 4 - 5) while panel is at translateY(4px)
      })

      // Step through mid-frame to final translateY(0) immediately on next animation frames without slow-CI sleep races.
      tab2AnimOffset = 1.6
      await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
      tab2AnimOffset = 0
      await waitFor(() => {
        const ring = dialog.querySelector('.onboarding-ring') as HTMLElement | null
        expect(ring?.style.top).toBe('215px') // Math.round(220.4) - 5 at dpr=1
        expect(ring?.style.left).toBe('595px') // Math.round(600.3) - 5 at dpr=1
        expect(ring?.style.width).toBe('130px')
        expect(ring?.style.height).toBe('38px')
      }, { timeout: 600 })
    } finally {
      featureSpy.mockRestore()
    }
  })

  it('keeps top/bottom/left/right device-pixel padding identical at 150% DPI even on fractional target coordinates', async () => {
    const prevDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 })
    const now = Date.now()
    const oneTabSchedule = {
      fetchedAt: now,
      source: 'liquipedia' as const,
      attribution: '赛程数据来自 Liquipedia（CC-BY-SA 3.0）',
      matches: [{
        id: 'dpi-match',
        startsAt: now + 3_600_000,
        state: 'upcoming' as const,
        teams: [{ name: 'Alliance', short: null, logo: null }, { name: 'Coinstep', short: null, logo: null }],
        score: null,
        bestOf: 3,
        tournament: { name: 'Svenska Cupen 2026', stage: 'Group A', tier: 3 as const, url: 'https://liquipedia.net/counterstrike/Svenska_Cupen/2026', logo: null },
        streams: [{ platform: 'twitch' as const, entry: 'Svenska', channel: 'svenska', url: 'https://www.twitch.tv/svenska', missing: null, videoId: null }],
      }],
    }
    const rawRect = { top: 271.5833435058594, left: 642.4896240234375, width: 58.177085876464844, height: 28 }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('hidden') || this.classList.contains('is-tour-hidden') || this.closest('[hidden], .is-tour-hidden')) {
        return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (this.getAttribute('data-tour') === 'schedule-watch') {
        return {
          ...rawRect,
          right: rawRect.left + rawRect.width,
          bottom: rawRect.top + rawRect.height,
          x: rawRect.left,
          y: rawRect.top,
          toJSON: () => ({}),
        } as DOMRect
      }
      return { top: 60, left: 60, right: 1000, bottom: 760, width: 940, height: 700, x: 60, y: 60, toJSON: () => ({}) } as DOMRect
    })
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation((async (method: string) => {
      if (method === 'getOnboardingBootstrap') return { ok: true, value: mockBootstrap }
      if (method === 'getCs2Schedule') return { ok: true, value: oneTabSchedule }
      if (method === 'getStreamTitles') return { ok: true, value: [] }
      if (method === 'getOnlineUpdateState') {
        return { ok: true, value: { enabled: false, activePrompt: null, application: { kind: 'application', phase: 'idle', downloadedBytes: 0, totalBytes: 0 } } }
      }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } }
      return { ok: true, value: {} }
    }) as typeof apiClient.feature)

    try {
      const session = makeSession()
      render(<SessionProvider session={session}><Studio /></SessionProvider>)
      expect(await screen.findByText('第 1 步：准备添加比赛「画面」？')).toBeInTheDocument()
      fireEvent.click(await screen.findByRole('textbox', { name: '直播间链接' }))
      fireEvent.click(await screen.findByRole('button', { name: /^CS2 赛程/ }))
      const dialog = await screen.findByRole('dialog', { name: '赛程' })
      await within(dialog).findByText('挑选一路想看的比赛直播')

      const ring = dialog.querySelector('.onboarding-ring') as HTMLElement
      const rTop = Number.parseFloat(ring.style.top)
      const rLeft = Number.parseFloat(ring.style.left)
      const rWidth = Number.parseFloat(ring.style.width)
      const rHeight = Number.parseFloat(ring.style.height)
      const dpr = 1.5
      // Verify exact integer device-pixel symmetry on all four sides (8 device px each).
      expect(Math.round(rawRect.top * dpr) - Math.round(rTop * dpr)).toBe(8)
      expect(Math.round((rTop + rHeight) * dpr) - Math.round((rawRect.top + rawRect.height) * dpr)).toBe(8)
      expect(Math.round(rawRect.left * dpr) - Math.round(rLeft * dpr)).toBe(8)
      expect(Math.round((rLeft + rWidth) * dpr) - Math.round((rawRect.left + rawRect.width) * dpr)).toBe(8)
    } finally {
      featureSpy.mockRestore()
      if (prevDpr) Object.defineProperty(window, 'devicePixelRatio', prevDpr)
      else Reflect.deleteProperty(window, 'devicePixelRatio')
    }
  })
})
