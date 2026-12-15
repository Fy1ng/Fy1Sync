import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { apiClient, type ApiResult } from '../app/apiClient'
import { remember } from '../app/remembered'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import type { PlatformMessageOutcome, PlatformSendState } from '../core/bilibiliMessage'
import { DanmakuLaneAllocator } from '../core/danmakuLanes'
import type { DouyinMessageOutcome, DouyinSendState } from '../core/douyinMessage'
import type { HuyaSendState } from '../core/huyaMessage'
import type { DouyuMessageOutcome } from '../../server/douyu/types'
import { DanmakuLaunchController } from './danmakuLaunch'
import { LAUNCH_ARC_MS, ScrollingLayer } from './danmakuLayer'
import {
  clearQuickDanmakuLayout,
  computeQuickDanmakuPlacedPosition,
  layoutFromStageRect,
  loadQuickDanmakuLayout,
  QUICK_DANMAKU_DEFAULT_WIDTH,
  QUICK_DANMAKU_MAX_SCALE,
  QUICK_DANMAKU_MIN_SCALE,
  resolveQuickDanmakuRenderMetrics,
  saveQuickDanmakuLayout,
  stepQuickDanmakuMove,
  stepQuickDanmakuResize,
} from './quickDanmakuLayout'
import { QUICK_DANMAKU_IDLE_MS } from './QuickDanmakuBar'
import { Studio } from './Studio'

interface MockAnim {
  node: Element
  keyframes: Keyframe[]
  options?: KeyframeAnimationOptions | number
  pause: ReturnType<typeof vi.fn>
  play: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  updatePlaybackRate: ReturnType<typeof vi.fn>
  startTime: number | null
  onfinish: (() => void) | null
  oncancel: (() => void) | null
  playState: string
  effect: null
}

const sessions: Session[] = []
const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
let rafCallbacks: Map<number, FrameRequestCallback> = new Map()
let rafSeq = 0
let animations: MockAnim[] = []
let danmakuListeners: Set<(event: { event: string; data: unknown }) => void> = new Set()

function emitDanmaku(event: string, data: unknown): void {
  for (const listener of danmakuListeners) listener({ event, data })
}

function flushRaf(now = performance.now()): void {
  const pending = [...rafCallbacks.values()]
  rafCallbacks.clear()
  for (const cb of pending) cb(now)
}

const DOUYU_ACCOUNT_SNAPSHOT = {
  activeAccountId: 'acc-1',
  accounts: [{
    id: 'acc-1',
    label: '斗鱼大号',
    uid: '888001',
    busy: false,
    login: { loggedIn: true, canSend: true, missingCredentialFields: [] },
  }],
}

const BILIBILI_READY: PlatformSendState = {
  platform: 'bilibili',
  loggedIn: true,
  canSend: true,
  loginState: 'authenticated',
  uid: '42001',
  nickname: 'B站大号',
  maxLength: 20,
  message: '可发送普通文字弹幕',
}

const HUYA_READY: HuyaSendState = {
  loggedIn: true,
  canSend: true,
  loginState: 'authenticated',
  accountEpoch: 1,
  nextAllowedAt: null,
  uid: '54321',
  nickname: '虎牙大号',
  message: '可发送普通文字弹幕',
}

const DOUYIN_READY: DouyinSendState = {
  loggedIn: true,
  canSend: true,
  loginState: 'authenticated',
  uid: '77701',
  nickname: '抖音大号',
  message: '仅发送普通文字弹幕',
}

let invokeHandlers: Record<string, (payload?: unknown) => Promise<unknown> | unknown> = {}

beforeEach(() => {
  clearQuickDanmakuLayout()
  rafCallbacks = new Map()
  rafSeq = 0
  animations = []
  danmakuListeners = new Set()
  remember('studio:entered', true)
  invokeHandlers = {
    listDouyuAccounts: () => ({ ok: true, value: DOUYU_ACCOUNT_SNAPSHOT }),
    getDouyuTasks: () => ({ ok: true, value: { activeAccountId: 'acc-1', tasks: [] } }),
    getDanmakuFeatures: () => ({ ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } }),
    getSchedule: () => ({ ok: true, value: { matches: [], fetchedAt: 0 } }),
    listSavedRooms: () => ({ ok: true, value: { rooms: [] } }),
    getAppUpdateState: () => ({ ok: true, value: null }),
    sendComposedDouyuMessage: () => ({
      ok: true,
      value: { status: 'succeeded', message: '已发送', nextAllowedAt: null } satisfies DouyuMessageOutcome,
    }),
  }

  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++rafSeq
    rafCallbacks.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafCallbacks.delete(id)
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540)
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: vi.fn(function (this: Element, keyframes: Keyframe[], options?: KeyframeAnimationOptions | number) {
      const animation: MockAnim = {
        node: this,
        keyframes,
        options,
        pause: vi.fn(),
        play: vi.fn(),
        cancel: vi.fn(() => { animation.playState = 'idle' }),
        updatePlaybackRate: vi.fn(),
        startTime: null,
        onfinish: null,
        oncancel: null,
        playState: 'running',
        effect: null,
      }
      animations.push(animation)
      return animation as unknown as Animation
    }),
  })

  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string, payload?: unknown) => {
      const handler = invokeHandlers[method]
      return handler ? await handler(payload) : { ok: true, value: {} }
    }),
    subscribeDanmaku: (_room: string, listener: (event: { event: string; data: unknown }) => void) => {
      danmakuListeners.add(listener)
      return () => { danmakuListeners.delete(listener) }
    },
    subscribeDouyuAccounts: () => () => {},
    subscribeDouyuTasks: () => () => {},
    subscribeFeatures: () => () => {},
    subscribeEmbeddedLogin: () => () => {},
  } as unknown as StreamSyncerBridge)

  vi.spyOn(apiClient, 'getPlatformSendState').mockResolvedValue({ ok: true, value: BILIBILI_READY })
  vi.spyOn(apiClient, 'sendPlatformMessage').mockResolvedValue({
    ok: true,
    value: { status: 'accepted', message: '已受理', nextAllowedAt: null, messageId: 'bili-dm-1' },
  })
  vi.spyOn(apiClient, 'getHuyaSendState').mockResolvedValue({ ok: true, value: HUYA_READY })
  vi.spyOn(apiClient, 'sendHuyaMessage').mockResolvedValue({
    ok: true,
    value: { status: 'accepted', message: '', nextAllowedAt: null, accountEpoch: 1, echoKey: 'huya-echo-1' },
  })
  vi.spyOn(apiClient, 'getDouyinSendState').mockResolvedValue({ ok: true, value: DOUYIN_READY })
  vi.spyOn(apiClient, 'sendDouyinMessage').mockResolvedValue({
    ok: true,
    value: { status: 'accepted', message: '已受理', nextAllowedAt: null, messageId: '90001' },
  })
})

afterEach(() => {
  clearQuickDanmakuLayout()
  cleanup()
  while (sessions.length > 0) sessions.pop()?.dispose()
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', originalAnimate)
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mountStudio(options: {
  room?: string | null
  sidebarVisible?: boolean
  danmakuEnabled?: boolean
} = {}) {
  const session = new Session({
    createSampler: () => null,
    storage: { getItem: () => null, setItem() {} },
  })
  sessions.push(session)
  session.updateSettings({
    sidebarVisible: options.sidebarVisible ?? false,
    danmaku: { ...session.settings.danmaku, enabled: options.danmakuEnabled ?? true },
  })
  if (options.room) {
    session.connectDanmaku(options.room)
    emitDanmaku('state', { room: options.room, state: 'connected' })
  }
  session.flush()
  const view = render(
    <SessionProvider session={session}>
      <Studio />
    </SessionProvider>,
  )
  return { session, ...view }
}

describe('QuickDanmakuBar & launch/boomerang orchestration', () => {
  it('forces a lane for quick-launched self danmaku even when all lanes are saturated', () => {
    const allocator = new DanmakuLaneAllocator({ laneHeight: 30, areaHeight: 60, width: 800, speed: 100 })
    expect(allocator.allocateScroll(0, 200)).toMatchObject({ lane: 0 })
    expect(allocator.allocateScroll(0, 300)).toMatchObject({ lane: 1 })
    // Normal message is dropped while both lanes are busy.
    expect(allocator.allocateScroll(0.5, 100)).toBeNull()
    // Quick-launched self message picks the earliest-clearing lane (lane 0 clears at t=2 vs lane 1 at t=3).
    expect(allocator.allocateScroll(0.5, 100, { force: true })).toMatchObject({ lane: 0, top: 0 })
  })

  it('shows right-edge tab when sidebar is closed on sendable rooms and hides when sidebar opens or room is absent', () => {
    const { session } = mountStudio({ room: null, sidebarVisible: false })
    expect(screen.queryByRole('button', { name: '快捷发弹幕' })).toBeNull()

    act(() => {
      session.connectDanmaku('288016')
      emitDanmaku('state', { room: '288016', state: 'connected' })
      session.flush()
    })
    expect(screen.getByRole('button', { name: '快捷发弹幕' })).toBeInTheDocument()

    act(() => {
      session.updateSettings({ sidebarVisible: true })
      session.flush()
    })
    expect(screen.queryByRole('button', { name: '快捷发弹幕' })).toBeNull()
  })

  it('opens on click or T shortcut, launches Douyu bullet at 0ms into scrolling stage, and deduplicates the server echo', async () => {
    let resolveSend!: (result: { ok: true; value: DouyuMessageOutcome }) => void
    invokeHandlers.sendComposedDouyuMessage = () => new Promise(done => { resolveSend = done })
    invokeHandlers.getDanmakuFeatures = () => ({
      ok: true,
      value: { affixes: { enabled: true, prefix: '[加油] ', suffix: '' }, preferences: {} },
    })

    const { container } = mountStudio({ room: '288016', sidebarVisible: false })
    // Open via T shortcut
    fireEvent.keyDown(window, { code: 'KeyT', key: 't' })
    const input = await screen.findByRole('textbox', { name: '快捷斗鱼弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '6666' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })

    // Optimistic clear & 0ms launch BEFORE IPC resolves!
    expect(input).toHaveValue('')
    const stageBullets = container.querySelectorAll('.danmaku-stage .danmaku-item.is-self')
    expect(stageBullets).toHaveLength(1)
    expect(stageBullets[0]!.textContent).toBe('[加油] 6666')

    // Complete launch arc animation so it hands off into linear scroll.
    const launchAnim = animations.find(a => a.node === stageBullets[0])
    expect(launchAnim).toBeDefined()
    act(() => { launchAnim!.onfinish?.() })

    // Resolve Douyu IPC succeeded and simulate server self-echo arriving afterwards.
    await act(async () => {
      resolveSend({ ok: true, value: { status: 'succeeded', message: '已发送', nextAllowedAt: null } })
    })
    act(() => {
      emitDanmaku('danmaku', {
        room: '288016',
        text: '[加油] 6666',
        username: '斗鱼大号',
        sender: { uid: '888001' },
        receivedAt: Date.now(),
      })
      flushRaf(1000)
    })

    // Still exactly ONE scrolling bullet on screen (zero duplicate!).
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item')).toHaveLength(1)
  })

  it('boomerangs an explicitly failed bullet back into QuickDanmakuBar, reopens if collapsed, and restores draft', async () => {
    let resolveSend!: (result: ApiResult<PlatformMessageOutcome>) => void
    vi.mocked(apiClient.sendPlatformMessage).mockReturnValueOnce(new Promise(done => { resolveSend = done }))

    const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '会被拒收的弹幕' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    expect(input).toHaveValue('')
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item.is-self')).toHaveLength(1)

    // User collapses bar manually before server failure arrives.
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.queryByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })).toBeNull()

    // Server rejects explicitly -> bullet removed from stage, boomerang spawns, bar reopens.
    await act(async () => {
      resolveSend({ ok: true, value: { status: 'failed', message: '发言频率过快', nextAllowedAt: null } })
    })
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item')).toHaveLength(0)
    const boomerangGhost = container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')
    expect(boomerangGhost).not.toBeNull()
    expect(boomerangGhost!.textContent).toBe('会被拒收的弹幕')

    // Finish boomerang landing -> draft restored & error displayed!
    const boomerangAnim = animations.find(a => a.node === boomerangGhost)
    expect(boomerangAnim).toBeDefined()
    act(() => { boomerangAnim!.onfinish?.() })

    const reopenedInput = await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    expect(reopenedInput).toHaveValue('会被拒收的弹幕')
    expect(screen.getByText('发言频率过快')).toBeInTheDocument()
  })

  it('does not overwrite a newer draft on failure boomerang and offers one-click refill instead', async () => {
    let resolveSend!: (result: ApiResult<DouyinMessageOutcome>) => void
    vi.mocked(apiClient.sendDouyinMessage).mockReturnValueOnce(new Promise(done => { resolveSend = done }))

    const { container } = mountStudio({ room: 'douyin:100', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷抖音弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '第一条失败' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    expect(input).toHaveValue('')

    // User already begins typing a second message while first is in-flight.
    fireEvent.change(input, { target: { value: '我正在打的新消息' } })

    await act(async () => {
      resolveSend({ ok: true, value: { status: 'failed', message: '内容未通过审核', nextAllowedAt: null } })
    })
    const boomerangGhost = container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')
    const boomerangAnim = animations.find(a => a.node === boomerangGhost)
    act(() => { boomerangAnim?.onfinish?.() })

    expect(input).toHaveValue('我正在打的新消息')
    // Continuing to type into the new draft must NOT wipe the failed-message recovery action!
    fireEvent.change(input, { target: { value: '我正在打的新消息！' } })
    const refillBtn = screen.getByRole('button', { name: '覆盖重填' })
    fireEvent.click(refillBtn)
    expect(input).toHaveValue('第一条失败')
  })

  it('never boomerangs or auto-refills textbox on waiting-user, and clears uncertain notice when Douyu room echo confirms', async () => {
    vi.mocked(apiClient.sendDouyinMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'waiting-user', message: '未能确认发送结果，请勿重复发送', nextAllowedAt: null },
    })

    const { container } = mountStudio({ room: 'douyin:100', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷抖音弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '结果未知' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })

    await screen.findByText('未能确认发送结果，请勿重复发送')
    expect(container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')).toBeNull()
    // Active input stays empty so pressing Enter cannot accidentally duplicate-send; manual refill is offered.
    expect(input).toHaveValue('')
    expect(screen.getByText(/未确认发送结果（原文：结果未知）/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重填原文' }))
    expect(input).toHaveValue('结果未知')
  })

  it('plays short upward pop-and-fade in launch layer when scrolling danmaku is toggled off', async () => {
    const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false, danmakuEnabled: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '关弹幕也弹一下' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })

    // No scrolling bullet spawned in main stage; pop-fade ghost spawned in launch layer.
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item')).toHaveLength(0)
    const fadeGhost = container.querySelector('.danmaku-launch-layer .danmaku-item.is-quick-fade')
    expect(fadeGhost).not.toBeNull()
    expect(fadeGhost!.textContent).toBe('关弹幕也弹一下')
  })

  it('auto-collapses after 3s empty grace period, cancels when typing, and stays open when pinned', async () => {
    vi.useFakeTimers()
    mountStudio({ room: 'huya:660000', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = screen.getByRole('textbox', { name: '快捷虎牙弹幕内容' })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(input).toBeEnabled()

    // 1) Send -> auto-collapses after 3000ms idle even without moving pointer off Send button.
    fireEvent.change(input, { target: { value: '发完看比赛' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(input).toHaveValue('')
    act(() => { vi.advanceTimersByTime(QUICK_DANMAKU_IDLE_MS - 100) })
    expect(screen.getByRole('textbox', { name: '快捷虎牙弹幕内容' })).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('textbox', { name: '快捷虎牙弹幕内容' })).toBeNull()

    // 2) Reopen, send, and start typing during 3s window -> cancels auto-collapse!
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input2 = screen.getByRole('textbox', { name: '快捷虎牙弹幕内容' })
    fireEvent.change(input2, { target: { value: '第一句' } })
    await act(async () => {
      fireEvent.keyDown(input2, { key: 'Enter', code: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => { vi.advanceTimersByTime(1500) })
    fireEvent.change(input2, { target: { value: '第二句接着打' } })
    act(() => { vi.advanceTimersByTime(QUICK_DANMAKU_IDLE_MS + 1000) })
    expect(screen.getByRole('textbox', { name: '快捷虎牙弹幕内容' })).toHaveValue('第二句接着打')

    // 3) Pin button sits to the left of the input; pinning stays open without adding an "已固定" text badge.
    const pinButton = screen.getByRole('button', { name: '固定展开' })
    expect(pinButton.compareDocumentPosition(input2) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    fireEvent.click(pinButton)
    expect(screen.getByRole('button', { name: '取消固定展开' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('已固定')).toBeNull()
    await act(async () => {
      fireEvent.keyDown(input2, { key: 'Enter', code: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => { vi.advanceTimersByTime(QUICK_DANMAKU_IDLE_MS + 1000) })
    expect(screen.getByRole('textbox', { name: '快捷虎牙弹幕内容' })).toBeInTheDocument()

    // While pinned, clicking outside blank space MUST NOT collapse the bar.
    fireEvent.pointerDown(document.body)
    expect(screen.getByRole('textbox', { name: '快捷虎牙弹幕内容' })).toBeInTheDocument()

    // Unpinning restores outside-click collapse.
    fireEvent.click(screen.getByRole('button', { name: '取消固定展开' }))
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('textbox', { name: '快捷虎牙弹幕内容' })).toBeNull()
  })

  it('preserves Huya draft seamlessly when toggling between QuickDanmakuBar and ChatDrawer', async () => {
    const { session } = mountStudio({ room: 'huya:660000', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const quickInput = await screen.findByRole('textbox', { name: '快捷虎牙弹幕内容' })
    await waitFor(() => expect(quickInput).toBeEnabled())
    fireEvent.change(quickInput, { target: { value: '跨侧栏保留草稿' } })

    act(() => {
      session.updateSettings({ sidebarVisible: true })
      session.flush()
    })
    const drawerInput = await screen.findByRole('textbox', { name: '虎牙弹幕内容' })
    expect(drawerInput).toHaveValue('跨侧栏保留草稿')

    act(() => {
      session.updateSettings({ sidebarVisible: false })
      session.flush()
    })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    expect(await screen.findByRole('textbox', { name: '快捷虎牙弹幕内容' })).toHaveValue('跨侧栏保留草稿')
  })

  it('opens QuickDanmakuBar instead of ChatDrawer when replying to a scrolling danmaku while sidebar is closed', async () => {
    const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    act(() => {
      emitDanmaku('danmaku', {
        room: 'bilibili:600001',
        platform: 'bilibili',
        text: '这波残局太帅了',
        username: '观众甲',
        bilibiliUid: '90001',
        bilibiliDmid: 'dmid-99',
        receivedAt: Date.now(),
      })
      flushRaf(1000)
    })

    const bullet = container.querySelector('.danmaku-stage .danmaku-item')
    expect(bullet).not.toBeNull()
    fireEvent.pointerOver(bullet!, { clientX: 200, clientY: 20 })
    const replyBtn = await screen.findByRole('button', { name: '回复' })
    await waitFor(() => expect(replyBtn).toBeEnabled())
    fireEvent.click(replyBtn)

    // Sidebar stays closed; QuickDanmakuBar opens with Bilibili native reply bar!
    expect(screen.queryByRole('complementary', { name: '弹幕' })).toBeNull()
    expect(await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })).toBeInTheDocument()
    expect(screen.getByText('回复 @观众甲')).toBeInTheDocument()

    // Explicit failure on a Bilibili native reply boomerangs back and restores BOTH text and reply target!
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'failed', message: '回复发送失败', nextAllowedAt: null },
    })
    const input = screen.getByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: '确实太帅了' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    expect(input).toHaveValue('')
    expect(screen.queryByText('回复 @观众甲')).toBeNull()

    await waitFor(() => expect(container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')).not.toBeNull())
    const ghost = container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')
    const boomerangAnim = animations.find(a => a.node === ghost)
    act(() => { boomerangAnim?.onfinish?.() })

    expect(input).toHaveValue('确实太帅了')
    expect(screen.getByText('回复 @观众甲')).toBeInTheDocument()
    expect(screen.getByText('回复发送失败')).toBeInTheDocument()
  })

  it('launches Huya bound optimistic bullet on rAF, boomerangs on explicit failure, and collapses on outside stage click', async () => {
    let resolveHuya!: (result: ApiResult<{ status: 'accepted' | 'failed' | 'waiting-user'; message: string; nextAllowedAt: number | null; accountEpoch: number }>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockReturnValueOnce(new Promise(done => { resolveHuya = done }))

    const { container } = mountStudio({ room: 'huya:660000', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷虎牙弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '虎牙直飞测试' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    expect(input).toHaveValue('')

    // Drain rAF so Session's optimistic Huya bullet spawns via launch choreography.
    act(() => { flushRaf(1000) })
    const bullet = container.querySelector('.danmaku-stage .danmaku-item.is-self')
    expect(bullet).not.toBeNull()
    expect(bullet!.textContent).toBe('虎牙直飞测试')

    // Reject -> captures flying Huya bullet, boomerangs back, retracts from stage, restores draft.
    await act(async () => {
      resolveHuya({ ok: true, value: { status: 'failed', message: '虎牙发送被拒', nextAllowedAt: null, accountEpoch: 1 } })
    })
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item')).toHaveLength(0)
    const ghost = container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')
    expect(ghost).not.toBeNull()
    const boomerangAnim = animations.find(a => a.node === ghost)
    act(() => { boomerangAnim?.onfinish?.() })
    expect(input).toHaveValue('虎牙直飞测试')
    expect(screen.getByText('虎牙发送被拒')).toBeInTheDocument()

    // Clicking outside on the video stage collapses the quick bar immediately.
    const mainStage = container.querySelector('.theater-main')!
    fireEvent.pointerDown(mainStage)
    expect(screen.queryByRole('textbox', { name: '快捷虎牙弹幕内容' })).toBeNull()
  })

  it('focuses the active sidebar composer when pressing T while chat drawer is already open', async () => {
    mountStudio({ room: 'huya:660000', sidebarVisible: true })
    const drawerInput = await screen.findByRole('textbox', { name: '虎牙弹幕内容' })
    await waitFor(() => expect(drawerInput).toBeEnabled())
    expect(document.activeElement).not.toBe(drawerInput)

    fireEvent.keyDown(window, { code: 'KeyT', key: 't' })
    expect(document.activeElement).toBe(drawerInput)
    // Holding KeyT suppresses repeat events so 't' is not inserted into the focused input.
    const repeatEv = new KeyboardEvent('keydown', { code: 'KeyT', key: 't', repeat: true, bubbles: true, cancelable: true })
    drawerInput.dispatchEvent(repeatEv)
    expect(repeatEv.defaultPrevented).toBe(true)
  })

  it('never recreates an echo dedup entry when server echo arrives before IPC confirmation', () => {
    const controller = new DanmakuLaunchController()
    controller.setActiveRoom('288016')
    const launchId = controller.beginLaunch({
      room: '288016',
      platform: 'douyu',
      text: '早到回声',
      restoreText: '早到回声',
      user: '斗鱼大号',
      originRect: null,
    })
    const selfMsg = {
      id: 'm1',
      text: '早到回声',
      user: '斗鱼大号',
      color: '#fff',
      platform: 'douyu' as const,
      room: '288016',
      selfSent: true,
      scheduleTime: 0,
      receivedAt: Date.now(),
    }
    // 1) Self echo arrives BEFORE confirmLaunch and consumes the one-time dedup token.
    expect(controller.matchAndConsumeEchoDedup(selfMsg)).toEqual({ launchId })
    // 2) confirmLaunch arrives later: must NOT recreate the consumed dedup entry.
    controller.confirmLaunch(launchId, { room: '288016', platform: 'douyu', text: '早到回声' })
    // 3) A subsequent message with the exact same text must NOT be swallowed.
    expect(controller.matchAndConsumeEchoDedup({ ...selfMsg, id: 'm2' })).toBeNull()
  })

  it('restores a failed quick-bar draft into ChatDrawer when the user expands the sidebar mid-flight', async () => {
    let resolveSend!: (result: { ok: true; value: DouyuMessageOutcome }) => void
    invokeHandlers.sendComposedDouyuMessage = () => new Promise(done => { resolveSend = done })

    const { session } = mountStudio({ room: '288016', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const quickInput = await screen.findByRole('textbox', { name: '快捷斗鱼弹幕内容' })
    await waitFor(() => expect(quickInput).toBeEnabled())

    fireEvent.change(quickInput, { target: { value: '开侧栏前发的失败弹幕' } })
    fireEvent.keyDown(quickInput, { key: 'Enter', code: 'Enter' })
    expect(quickInput).toHaveValue('')

    // User opens the chat sidebar before IPC resolves -> QuickDanmakuBar unmounts.
    act(() => {
      session.updateSettings({ sidebarVisible: true })
      session.flush()
    })
    const drawerInput = await screen.findByRole('textbox', { name: '弹幕内容' })
    expect(drawerInput).toHaveValue('')

    await act(async () => {
      resolveSend({ ok: true, value: { status: 'failed', message: '斗鱼拒收', nextAllowedAt: null } })
    })
    expect(drawerInput).toHaveValue('开侧栏前发的失败弹幕')
  })

  it('does not attach a failed Bilibili reply draft onto a newer reply target', async () => {
    let resolveSend!: (result: ApiResult<PlatformMessageOutcome>) => void
    vi.mocked(apiClient.sendPlatformMessage).mockReturnValueOnce(new Promise(done => { resolveSend = done }))

    const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    act(() => {
      emitDanmaku('danmaku', {
        room: 'bilibili:600001', platform: 'bilibili', text: '消息甲', username: '观众甲',
        bilibiliUid: '90001', bilibiliDmid: 'dmid-1', receivedAt: Date.now(),
      })
      emitDanmaku('danmaku', {
        room: 'bilibili:600001', platform: 'bilibili', text: '消息乙', username: '观众乙',
        bilibiliUid: '90002', bilibiliDmid: 'dmid-2', receivedAt: Date.now() + 1,
      })
      flushRaf(1000)
    })

    const bullets = container.querySelectorAll('.danmaku-stage .danmaku-item')
    fireEvent.pointerOver(bullets[0]!, { clientX: 200, clientY: 16 })
    fireEvent.click(await screen.findByRole('button', { name: '回复' }))
    const input = await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: '给甲的话' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })

    // While reply to 甲 is in-flight, user starts replying to 乙 (leaving textbox empty).
    fireEvent.pointerOver(bullets[1]!, { clientX: 200, clientY: 46 })
    fireEvent.click(await screen.findByRole('button', { name: '回复' }))
    expect(screen.getByText('回复 @观众乙')).toBeInTheDocument()

    // Reply to 甲 fails -> must NOT dump "给甲的话" onto 乙!
    await act(async () => {
      resolveSend({ ok: true, value: { status: 'failed', message: '发送失败', nextAllowedAt: null } })
    })
    const ghost = container.querySelector('.danmaku-launch-layer .danmaku-item.is-boomerang')
    act(() => { animations.find(a => a.node === ghost)?.onfinish?.() })

    expect(input).toHaveValue('')
    expect(screen.getByText('回复 @观众乙')).toBeInTheDocument()
    // Clicking 覆盖重填 explicitly restores BOTH 甲's text and 甲's reply target.
    fireEvent.click(screen.getByRole('button', { name: '覆盖重填' }))
    expect(input).toHaveValue('给甲的话')
    expect(screen.getByText('回复 @观众甲')).toBeInTheDocument()
  })

  it('keeps the launched bullet lane reserved if scroll speed increases during the launch arc and plays a smooth arc', () => {
    const host = document.createElement('div')
    const layer = new ScrollingLayer<{ id: string }>(host, { laneHeight: 30, areaHeight: 30, width: 400, speed: 120 })
    const makeNode = (text: string) => {
      const el = document.createElement('span')
      el.textContent = text
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        width: 240, height: 24, left: 0, top: 0, right: 240, bottom: 24, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect)
      return el
    }
    const launched = layer.spawn([{
      data: { id: 'self-1' },
      text: '快速发射的长弹幕',
      fontSize: 20,
      build: () => makeNode('快速发射的长弹幕'),
      launch: { launchId: 'ql-1', originX: 300, originY: 300 },
      forceLane: true,
    }], 0)
    expect(launched).toHaveLength(1)

    const launchAnim = animations.find(a => a.node === launched[0]!.node)
    expect(launchAnim).toBeDefined()
    expect(launchAnim!.options).toMatchObject({
      duration: LAUNCH_ARC_MS,
      easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
      fill: 'forwards',
    })
    expect(launchAnim!.keyframes.length).toBeGreaterThanOrEqual(5)
    expect(launchAnim!.keyframes[0]).toMatchObject({ offset: 0 })
    expect(launchAnim!.keyframes.at(-1)).toMatchObject({
      transform: `translate3d(${launched[0]!.from}px, ${launched[0]!.top}px, 0) scale(1)`,
      opacity: 1,
      offset: 1,
    })

    // 10ms into the fixed launch arc, user doubles scroll speed from 120 -> 240 px/s.
    layer.setLayout({ laneHeight: 30, areaHeight: 30, width: 400, speed: 240 }, 10)

    // Near the end of the launch arc (still hasn't landed!), a regular bullet must NOT enter the same lane early.
    const earlyRegular = layer.spawn([{
      data: { id: 'other-1' },
      text: '普通弹幕',
      fontSize: 20,
      build: () => makeNode('普通弹幕'),
    }], LAUNCH_ARC_MS - 40)
    expect(earlyRegular).toHaveLength(0)
  })

  it('preserves waiting-user manual refill notice even when QuickDanmakuBar was collapsed mid-flight', async () => {
    let resolveSend!: (result: ApiResult<DouyinMessageOutcome>) => void
    vi.mocked(apiClient.sendDouyinMessage).mockReturnValueOnce(new Promise(done => { resolveSend = done }))

    mountStudio({ room: 'douyin:100', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷抖音弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.change(input, { target: { value: '收起后才返回未知状态' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    // Collapse before IPC resolves
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.queryByRole('textbox', { name: '快捷抖音弹幕内容' })).toBeNull()

    // waiting-user resolves -> QuickBar reopens AND keeps manual refill banner intact!
    await act(async () => {
      resolveSend({ ok: true, value: { status: 'waiting-user', message: '发送超时未确认', nextAllowedAt: null } })
    })
    const reopened = await screen.findByRole('textbox', { name: '快捷抖音弹幕内容' })
    expect(reopened).toHaveValue('')
    expect(screen.getByText(/未确认发送结果（原文：收起后才返回未知状态）/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重填原文' }))
    expect(reopened).toHaveValue('收起后才返回未知状态')
  })

  it('surfaces a refill banner in ChatDrawer when a quick send fails after user expanded sidebar and typed a new draft', async () => {
    let resolveSend!: (result: { ok: true; value: DouyuMessageOutcome }) => void
    invokeHandlers.sendComposedDouyuMessage = () => new Promise(done => { resolveSend = done })

    const { session } = mountStudio({ room: '288016', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const quickInput = await screen.findByRole('textbox', { name: '快捷斗鱼弹幕内容' })
    await waitFor(() => expect(quickInput).toBeEnabled())

    fireEvent.change(quickInput, { target: { value: '快发失败的旧句子' } })
    fireEvent.keyDown(quickInput, { key: 'Enter', code: 'Enter' })

    // User expands ChatDrawer and starts typing a brand-new message before first send fails.
    act(() => {
      session.updateSettings({ sidebarVisible: true })
      session.flush()
    })
    const drawerInput = await screen.findByRole('textbox', { name: '弹幕内容' })
    fireEvent.change(drawerInput, { target: { value: '侧栏里新打的句子' } })

    await act(async () => {
      resolveSend({ ok: true, value: { status: 'failed', message: '斗鱼频控拒收', nextAllowedAt: null } })
    })
    // New draft is preserved, and ChatDrawer shows explicit recovery banner with 覆盖重填!
    expect(drawerInput).toHaveValue('侧栏里新打的句子')
    expect(screen.getByText(/上一条发送未完成：斗鱼频控拒收/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '覆盖重填' }))
    expect(drawerInput).toHaveValue('快发失败的旧句子')
  })

  it('applies right-edge magnetic snap hysteresis and preserves travel-fraction alignment across sizes', () => {
    const stage = { width: 1280, height: 720 }
    const origin = { left: 862, top: 536, width: 418, height: 74 }

    // Small leftward wobble while sliding vertically along the right edge stays docked right.
    const wobble = stepQuickDanmakuMove(origin, 'right', -18, -120, stage)
    expect(wobble.anchor).toBe('right')
    expect(wobble.left).toBe(862)
    expect(wobble.top).toBe(416)

    // Pulling leftward past the exit hysteresis detaches into free-floating mode.
    const detached = stepQuickDanmakuMove(origin, 'right', -80, -100, stage)
    expect(detached.anchor).toBe('free')
    expect(detached.left).toBe(782)
    expect(detached.top).toBe(436)

    // Moving back within the enter snap distance magnetically re-docks flush right.
    const resnapped = stepQuickDanmakuMove({ left: 782, top: 436, width: 418, height: 74 }, 'free', 68, 0, stage)
    expect(resnapped.anchor).toBe('right')
    expect(resnapped.left).toBe(862)

    // Center-placed layout keeps both expanded panel and collapsed pill centered on resize.
    const centered = layoutFromStageRect({ left: 431, top: 323, width: 418, height: 74 }, stage, 'free', 418, 1)
    expect(centered.x).toBeCloseTo(0.5, 2)
    expect(centered.y).toBeCloseTo(0.5, 2)
    const collapsedPos = computeQuickDanmakuPlacedPosition(centered, { width: 1920, height: 1080 }, { width: 92, height: 40 })
    expect(collapsedPos.left).toBe(Math.round((1920 - 92) / 2))
    expect(collapsedPos.top).toBe(Math.round((1080 - 40) / 2))

    // Narrow viewport safely clamps rendered width/scale without mutating persisted layout.
    const clamped = resolveQuickDanmakuRenderMetrics({ anchor: 'free', width: 700, scale: 1.4 }, { width: 420, height: 300 })
    expect(clamped.width).toBeLessThanOrEqual(404)
    expect(clamped.scale).toBeGreaterThanOrEqual(QUICK_DANMAKU_MIN_SCALE)
    expect(clamped.scale).toBeLessThanOrEqual(QUICK_DANMAKU_MAX_SCALE)
  })

  it('resizes width-only on horizontal edges and scales proportionally on vertical edges and corners', () => {
    const stage = { width: 1280, height: 720 }
    const origin = { left: 400, top: 400, width: 418, height: 74 }

    // Left edge ('w') widens leftward without changing scale and pins the right edge.
    const widerW = stepQuickDanmakuResize(origin, { anchor: 'free', width: 418, scale: 1 }, 'w', -100, 30, stage)
    expect(widerW.scale).toBe(1)
    expect(widerW.width).toBe(518)
    expect(widerW.right).toBe(stage.width - (origin.left + origin.width))
    expect(widerW.top).toBe(origin.top)

    // Right edge ('e') narrows without changing scale and pins the left edge.
    const narrowerE = stepQuickDanmakuResize(origin, { anchor: 'free', width: 418, scale: 1 }, 'e', -80, -40, stage)
    expect(narrowerE.scale).toBe(1)
    expect(narrowerE.width).toBe(338)
    expect(narrowerE.left).toBe(origin.left)

    // Top edge ('n') scales proportionally (both scale & width grow) while pinning bottom edge.
    const tallerN = stepQuickDanmakuResize(origin, { anchor: 'right', width: 418, scale: 1 }, 'n', 0, -18.5, stage)
    expect(tallerN.scale).toBeCloseTo(1.25, 2)
    expect(tallerN.width).toBe(Math.round(418 * tallerN.scale))
    expect(tallerN.right).toBe(0)
    expect(tallerN.bottom).toBe(stage.height - (origin.top + origin.height))

    // Top-left corner ('nw') scales proportionally while pinning bottom-right corner.
    const cornerNW = stepQuickDanmakuResize(origin, { anchor: 'free', width: 418, scale: 1 }, 'nw', -83.6, -10, stage)
    expect(cornerNW.scale).toBeCloseTo(1.2, 2)
    expect(cornerNW.width).toBe(Math.round(418 * cornerNW.scale))
    expect(cornerNW.right).toBe(stage.width - (origin.left + origin.width))
    expect(cornerNW.bottom).toBe(stage.height - (origin.top + origin.height))
  })

  it('supports dragging collapsed tab, moving/resizing expanded bar, persisting layout, and double-click reset', async () => {
    const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    const tab = screen.getByRole('button', { name: '快捷发弹幕' })
    const quickSay = container.querySelector('.quick-say') as HTMLElement
    expect(quickSay.dataset.anchor).toBe('right')

    // 1) Drag collapsed tab leftward -> detaches into free-floating mode WITHOUT opening on trailing click.
    fireEvent.pointerDown(tab, { pointerId: 1, button: 0, clientX: 920, clientY: 420 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 600, clientY: 260 })
    expect(quickSay.dataset.dragging).toBe('true')
    expect(quickSay.dataset.anchor).toBe('free')
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 600, clientY: 260 })
    fireEvent.click(tab)
    expect(screen.queryByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })).toBeNull()
    expect(loadQuickDanmakuLayout()).toMatchObject({ anchor: 'free', width: QUICK_DANMAKU_DEFAULT_WIDTH, scale: 1 })

    // 2) Normal click opens expanded bar at the detached free-floating position with all 8 resize handles.
    fireEvent.click(tab)
    const input = await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    expect(input).toBeInTheDocument()
    expect(container.querySelectorAll('.quick-say-handle')).toHaveLength(8)

    // 3) Resize width via 'w' handle -> widens while keeping scale at 1.
    const wHandle = container.querySelector('.quick-say-handle[data-handle="w"]') as HTMLElement
    fireEvent.pointerDown(wHandle, { pointerId: 2, button: 0, clientX: 300, clientY: 260 })
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 220, clientY: 260 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 220, clientY: 260 })
    const afterW = loadQuickDanmakuLayout()!
    expect(afterW.width).toBe(QUICK_DANMAKU_DEFAULT_WIDTH + 80)
    expect(afterW.scale).toBe(1)

    // 4) Resize proportionally via 'nw' corner handle -> scales both scale and width and updates --qs-scale.
    const nwHandle = container.querySelector('.quick-say-handle[data-handle="nw"]') as HTMLElement
    fireEvent.pointerDown(nwHandle, { pointerId: 3, button: 0, clientX: 220, clientY: 260 })
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 220, clientY: 245 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 220, clientY: 245 })
    const afterNW = loadQuickDanmakuLayout()!
    expect(afterNW.scale).toBeGreaterThan(1.1)
    expect(afterNW.width).toBeGreaterThan(afterW.width)
    expect(Number(quickSay.style.getPropertyValue('--qs-scale'))).toBeCloseTo(afterNW.scale, 2)

    // 5) Drag grip back to the right edge -> snaps right-docked and reduces handles to 5 (hiding e/ne/se).
    const grip = screen.getByRole('button', { name: '拖动移动快捷发弹幕位置' })
    fireEvent.pointerDown(grip, { pointerId: 4, button: 0, clientX: 400, clientY: 260 })
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 950, clientY: 260 })
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 950, clientY: 260 })
    expect(quickSay.dataset.anchor).toBe('right')
    expect(container.querySelectorAll('.quick-say-handle')).toHaveLength(5)
    expect(container.querySelector('.quick-say-handle[data-handle="e"]')).toBeNull()

    // 6) pointercancel mid-drag cleans up dragging attributes without committing a broken move.
    const beforeCancel = loadQuickDanmakuLayout()
    fireEvent.pointerDown(grip, { pointerId: 5, button: 0, clientX: 700, clientY: 260 })
    fireEvent.pointerMove(window, { pointerId: 5, clientX: 400, clientY: 160 })
    expect(container.querySelector('.theater')?.getAttribute('data-window-dragging')).toBe('true')
    fireEvent.pointerCancel(window, { pointerId: 5 })
    expect(container.querySelector('.theater')?.getAttribute('data-window-dragging')).toBeNull()
    expect(quickSay.dataset.dragging).toBeUndefined()
    expect(loadQuickDanmakuLayout()).toEqual(beforeCancel)

    // 7) Double-clicking the grip resets saved position & scale back to default.
    fireEvent.doubleClick(grip)
    expect(loadQuickDanmakuLayout()).toBeNull()
    expect(quickSay.dataset.placed).toBeUndefined()
    expect(quickSay.style.getPropertyValue('--qs-scale')).toBe('1')
  })

  it('guards pointercancel click suppression, narrow-stage saved metrics, multi-pointer isolation, and click-only resize handles', async () => {
    // 1) After a cancelled collapsed-tab drag, the very next click must open immediately (no swallowed click).
    const { container, unmount } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    const tab = screen.getByRole('button', { name: '快捷发弹幕' })
    fireEvent.pointerDown(tab, { pointerId: 10, button: 0, clientX: 920, clientY: 420 })
    fireEvent.pointerMove(window, { pointerId: 10, clientX: 700, clientY: 300 })
    fireEvent.pointerCancel(window, { pointerId: 10 })
    fireEvent.click(tab)
    expect(await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })).toBeInTheDocument()

    // 2) Second pointer cannot hijack an active drag, and its lostpointercapture cannot end pointer 1.
    const grip = screen.getByRole('button', { name: '拖动移动快捷发弹幕位置' })
    const wHandle = container.querySelector('.quick-say-handle[data-handle="w"]') as HTMLElement
    fireEvent.pointerDown(grip, { pointerId: 11, button: 0, clientX: 700, clientY: 300 })
    fireEvent.pointerMove(window, { pointerId: 11, clientX: 500, clientY: 220 })
    fireEvent.pointerDown(wHandle, { pointerId: 12, button: 0, clientX: 500, clientY: 220 })
    fireEvent.lostPointerCapture(wHandle, { pointerId: 12 })
    expect((container.querySelector('.quick-say') as HTMLElement).dataset.dragging).toBe('true')
    fireEvent.pointerUp(window, { pointerId: 11, clientX: 480, clientY: 210 })
    expect((container.querySelector('.quick-say') as HTMLElement).dataset.dragging).toBeUndefined()
    expect(loadQuickDanmakuLayout()?.anchor).toBe('free')
    unmount()

    // 3) Moving (or zero-delta clicking a resize handle) on a narrow stage must preserve saved wide width & scale.
    saveQuickDanmakuLayout({ anchor: 'right', x: 1, y: 0.7, width: 700, scale: 1.3 })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360)
    const narrow = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const narrowGrip = await screen.findByRole('button', { name: '拖动移动快捷发弹幕位置' })
    fireEvent.pointerDown(narrowGrip, { pointerId: 13, button: 0, clientX: 180, clientY: 300 })
    fireEvent.pointerMove(window, { pointerId: 13, clientX: 180, clientY: 220 })
    fireEvent.pointerUp(window, { pointerId: 13, clientX: 180, clientY: 220 })
    expect(loadQuickDanmakuLayout()).toMatchObject({ width: 700, scale: 1.3 })

    // Zero-delta click on a resize handle must NOT commit clamped narrow-stage dimensions.
    const narrowW = narrow.container.querySelector('.quick-say-handle[data-handle="w"]') as HTMLElement
    fireEvent.pointerDown(narrowW, { pointerId: 14, button: 0, clientX: 8, clientY: 220 })
    fireEvent.pointerUp(window, { pointerId: 14, clientX: 8, clientY: 220 })
    expect(loadQuickDanmakuLayout()).toMatchObject({ width: 700, scale: 1.3 })
  })

  it('supports left-edge magnetic snapping, 5 left-docked handles, and never replays entry animation on anchor transitions', async () => {
    const stage = { width: 1280, height: 720 }
    // Unit-level left snap & hysteresis.
    const snappedLeft = stepQuickDanmakuMove({ left: 80, top: 300, width: 418, height: 74 }, 'free', -72, 0, stage)
    expect(snappedLeft).toMatchObject({ anchor: 'left', left: 0, top: 300 })
    const leftWobble = stepQuickDanmakuMove({ left: 0, top: 300, width: 418, height: 74 }, 'left', 18, -60, stage)
    expect(leftWobble).toMatchObject({ anchor: 'left', left: 0, top: 240 })
    const leftDetached = stepQuickDanmakuMove({ left: 0, top: 300, width: 418, height: 74 }, 'left', 60, 0, stage)
    expect(leftDetached).toMatchObject({ anchor: 'free', left: 60, top: 300 })

    // Left-docked resize keeps left edge flush at 0.
    const leftWiderE = stepQuickDanmakuResize({ left: 0, top: 300, width: 418, height: 74 }, { anchor: 'left', width: 418, scale: 1 }, 'e', 90, 0, stage)
    expect(leftWiderE).toMatchObject({ anchor: 'left', left: 0, width: 508, scale: 1 })
    const leftCornerSE = stepQuickDanmakuResize({ left: 0, top: 300, width: 418, height: 74 }, { anchor: 'left', width: 418, scale: 1 }, 'se', 83.6, 0, stage)
    expect(leftCornerSE.anchor).toBe('left')
    expect(leftCornerSE.left).toBe(0)
    expect(leftCornerSE.scale).toBeCloseTo(1.2, 2)

    // Full UI integration: detaching right -> free -> left -> drop must NOT replay panel entry animations!
    const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
    const panel = container.querySelector('.quick-say-panel') as HTMLElement
    const quickSay = container.querySelector('.quick-say') as HTMLElement
    const animCountBeforeDrag = animations.filter(a => a.node === panel).length
    expect(animCountBeforeDrag).toBe(1)

    const grip = screen.getByRole('button', { name: '拖动移动快捷发弹幕位置' })
    fireEvent.pointerDown(grip, { pointerId: 20, button: 0, clientX: 600, clientY: 360 })
    // Detach right -> free
    fireEvent.pointerMove(window, { pointerId: 20, clientX: 400, clientY: 300 })
    expect(quickSay.dataset.anchor).toBe('free')
    // Snap free -> left
    fireEvent.pointerMove(window, { pointerId: 20, clientX: 40, clientY: 300 })
    expect(quickSay.dataset.anchor).toBe('left')
    fireEvent.pointerUp(window, { pointerId: 20, clientX: 40, clientY: 300 })

    // Snap/detach plays pure-transform magnetic glides (zero opacity flashes / entry replays!).
    const dragPanelAnims = animations.filter(a => a.node === panel).slice(animCountBeforeDrag)
    expect(dragPanelAnims.length).toBeGreaterThanOrEqual(2)
    for (const anim of dragPanelAnims) {
      expect(anim.keyframes.every(frame => frame.opacity === undefined)).toBe(true)
      expect(String(anim.keyframes[0]?.transform)).toMatch(/^translate3d\(/)
      expect(anim.keyframes[1]?.transform).toBe('translate3d(0, 0, 0)')
    }
    expect(loadQuickDanmakuLayout()).toMatchObject({ anchor: 'left', x: 0 })
    expect(quickSay.style.left).toBe('0px')
    // Left-docked exposes 5 handles (n, ne, e, se, s) and omits w/nw/sw.
    expect(container.querySelectorAll('.quick-say-handle')).toHaveLength(5)
    expect(container.querySelector('.quick-say-handle[data-handle="w"]')).toBeNull()
    expect(container.querySelector('.quick-say-handle[data-handle="e"]')).not.toBeNull()

    // Symmetrically snapping back to right plays the exact mirrored negative-X -> 0 glide!
    const countBeforeRight = animations.filter(a => a.node === panel).length
    fireEvent.pointerDown(grip, { pointerId: 21, button: 0, clientX: 40, clientY: 300 })
    fireEvent.pointerMove(window, { pointerId: 21, clientX: 300, clientY: 300 })
    expect(quickSay.dataset.anchor).toBe('free')
    fireEvent.pointerMove(window, { pointerId: 21, clientX: 575, clientY: 300 })
    expect(quickSay.dataset.anchor).toBe('right')
    fireEvent.pointerUp(window, { pointerId: 21, clientX: 575, clientY: 300 })
    const rightSnapAnim = animations.filter(a => a.node === panel).slice(countBeforeRight).at(-1)
    expect(rightSnapAnim).toBeDefined()
    expect(rightSnapAnim!.keyframes.every(frame => frame.opacity === undefined)).toBe(true)
    expect(String(rightSnapAnim!.keyframes[0]?.transform)).toMatch(/^translate3d\(-\d+/)
    expect(rightSnapAnim!.keyframes[1]?.transform).toBe('translate3d(0, 0, 0)')
  })

  it('cancels mid-flight boomerang landing and clears recovery when switching accounts via clearContext', () => {
    const controller = new DanmakuLaunchController()
    controller.setActiveRoom('bilibili:600001')
    const landedSpy = vi.fn()
    const fallbackSpy = vi.fn(() => true)
    let triggerStageLanded: (() => void) | null = null
    controller.registerStage({
      onBeginLaunch: () => {},
      onFailLaunch: (_failure, onLanded) => { triggerStageLanded = onLanded },
      onCancelLaunch: () => {},
      onClearRoom: () => {},
    })
    controller.registerQuickBar({
      getTargetRect: () => null,
      prepareForReturn: () => null,
      onBoomerangLanded: landedSpy,
      onUncertainOutcome: () => {},
    })
    const launchId = controller.beginLaunch({
      room: 'bilibili:600001',
      platform: 'bilibili',
      text: '旧账号草稿',
      restoreText: '旧账号草稿',
      user: '旧号',
      originRect: null,
      boundMessageId: 'opt-1',
    })
    controller.settleUncertain({
      launchId,
      room: 'bilibili:600001',
      platform: 'bilibili',
      restoreText: '旧账号草稿',
      reason: '超时',
    })
    expect(controller.getRecovery()).not.toBeNull()

    controller.failLaunch({
      launchId,
      room: 'bilibili:600001',
      platform: 'bilibili',
      restoreText: '旧账号草稿',
      reason: '失败',
      fallbackRestore: fallbackSpy,
    })
    expect(triggerStageLanded).not.toBeNull()

    // Account switches mid-boomerang: must clear recovery AND neutralize late landing callback.
    controller.clearContext('bilibili')
    expect(controller.getRecovery()).toBeNull()
    triggerStageLanded!()
    expect(landedSpy).not.toHaveBeenCalled()
    expect(fallbackSpy).not.toHaveBeenCalled()
  })

  it('keeps second identical Douyin scrolling bullet intact after an earlier off-mode send', async () => {
    const { session, container } = mountStudio({ room: 'douyin:100', sidebarVisible: false, danmakuEnabled: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷抖音弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    // Send A while scrolling danmaku is disabled (off-mode fade only).
    vi.mocked(apiClient.sendDouyinMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'accepted', message: '已受理', nextAllowedAt: null, messageId: '91001' },
    })
    fireEvent.change(input, { target: { value: '冲冲冲' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
    })

    // Re-enable scrolling danmaku and send identical text B.
    act(() => {
      session.updateSettings({ danmaku: { ...session.settings.danmaku, enabled: true } })
      session.flush()
    })
    vi.mocked(apiClient.sendDouyinMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'accepted', message: '已受理', nextAllowedAt: null, messageId: '91002' },
    })
    fireEvent.change(input, { target: { value: '冲冲冲' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item.is-self')).toHaveLength(1)

    // Real echo for B arrives and reconciles onto B's optimistic bullet: B must stay on screen!
    act(() => {
      emitDanmaku('danmaku', {
        room: 'douyin:100',
        platform: 'douyin',
        text: '冲冲冲',
        username: '抖音大号',
        douyinMessageId: '91002',
        receivedAt: Date.now(),
      })
      flushRaf(1000)
    })
    expect(container.querySelectorAll('.danmaku-stage .danmaku-item.is-self')).toHaveLength(1)
  })

  it('ignores stale Bilibili cooldown returned after switching to another account', async () => {
    let resolveOldSend!: (result: ApiResult<PlatformMessageOutcome>) => void
    vi.mocked(apiClient.sendPlatformMessage).mockReturnValueOnce(new Promise(done => { resolveOldSend = done }))

    const { session } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    const oldSend = session.submitBilibiliSend({
      room: 'bilibili:600001',
      expectedUid: '42001',
      nickname: '旧号',
      text: '旧消息',
      displayText: '旧消息',
    })
    // Switch account mid-flight -> clears Bilibili session cooldown.
    session.invalidateBilibiliAccountSession()
    expect(session.bilibiliNextAllowedAt).toBeNull()

    // Stale response arrives with a future cooldown: must NOT lock the new account!
    resolveOldSend({
      ok: true,
      value: { status: 'accepted', message: '已受理', nextAllowedAt: Date.now() + 30_000, messageId: 'old-dm' },
    })
    await oldSend
    expect(session.bilibiliNextAllowedAt).toBeNull()
  })
  it('does not flash unconfirmed notice or break auto-collapse while Douyu send awaits room echo, and still shows refill on terminal non-observation', async () => {
    let echoState: 'pending' | 'observed' | 'not-observed' = 'pending'
    let currentDeliveryId = 'del-echo-1'
    invokeHandlers.sendComposedDouyuMessage = () => ({
      ok: true,
      value: {
        status: 'waiting-user',
        message: '发送结果未确认，请到斗鱼核对',
        nextAllowedAt: null,
        deliveryId: currentDeliveryId,
        detail: { awaitingRoomEcho: true, reason: 'gateway-closed-after-dispatch' },
      } satisfies DouyuMessageOutcome,
    })
    invokeHandlers.getDouyuDelivery = () => ({
      ok: true,
      value: {
        id: currentDeliveryId,
        accountId: 'acc-1',
        room: '288016',
        sentAt: Date.now(),
        deadlineAt: Date.now() + 15_000,
        gateway: 'unknown',
        roomEcho: echoState,
        observedAt: echoState === 'observed' ? Date.now() : null,
        messageId: echoState === 'observed' ? 'dy-echo-1' : null,
      },
    })

    const { session } = mountStudio({ room: '288016', sidebarVisible: false })
    fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
    const input = await screen.findByRole('textbox', { name: '快捷斗鱼弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    vi.useFakeTimers()
    try {
      fireEvent.change(input, { target: { value: '等待回显不闪烁' } })
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
        for (let i = 0; i < 8; i += 1) await Promise.resolve()
      })
      // While awaiting room echo, must NOT flash "未确认发送结果"!
      expect(screen.queryByText(/未确认发送结果/)).toBeNull()
      expect(session.chatHistory()).toMatchObject([{ text: '等待回显不闪烁', optimistic: true }])

      // Echo confirms on poll and real broadcast message arrives: still no unconfirmed banner, and auto-collapse remains armed.
      echoState = 'observed'
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600)
        emitDanmaku('danmaku', {
          id: 'dy-echo-1',
          room: '288016',
          platform: 'douyu',
          text: '等待回显不闪烁',
          username: '斗鱼大号',
          color: 0,
          receivedAt: Date.now(),
        })
        for (let i = 0; i < 8; i += 1) await Promise.resolve()
      })
      expect(screen.queryByText(/未确认发送结果/)).toBeNull()
      expect(session.chatHistory()[0]?.optimistic).toBeUndefined()

      // Auto-collapse fires cleanly after the remaining idle grace without being broken by a transient uncertain state.
      expect(screen.getByRole('textbox', { name: '快捷斗鱼弹幕内容' })).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QUICK_DANMAKU_IDLE_MS)
      })
      expect(screen.queryByRole('textbox', { name: '快捷斗鱼弹幕内容' })).toBeNull()

      // Terminal non-observation MUST still surface manual refill banner and reopen the bar.
      fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
      const input2 = screen.getByRole('textbox', { name: '快捷斗鱼弹幕内容' })
      currentDeliveryId = 'del-echo-2'
      echoState = 'not-observed'
      fireEvent.change(input2, { target: { value: '最终未收到回显' } })
      await act(async () => {
        fireEvent.keyDown(input2, { key: 'Enter', code: 'Enter' })
        for (let i = 0; i < 12; i += 1) await Promise.resolve()
      })
      expect(screen.getByText(/未确认发送结果（原文：最终未收到回显）/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '重填原文' }))
      expect(input2).toHaveValue('最终未收到回显')
    } finally {
      vi.useRealTimers()
    }
  })

  it('morphs directly between small tab and big panel on open/collapse without shell fade, cancels on reopen, and skips ghost on unmount', async () => {
    const { container, unmount } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
    const theater = container.querySelector('.theater') as HTMLElement
    vi.spyOn(theater, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)

    const initialTab = screen.getByRole('button', { name: '快捷发弹幕' })
    vi.spyOn(initialTab, 'getBoundingClientRect').mockReturnValue({
      left: 920, top: 374, width: 40, height: 40, right: 960, bottom: 414, x: 920, y: 374, toJSON: () => ({}),
    } as DOMRect)

    // Mock panel rect on prototype for `.quick-say-panel` so open morph reads live geometry on mount.
    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('theater')) {
        return { left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('quick-say-panel')) {
        return { left: 542, top: 340, width: 418, height: 74, right: 960, bottom: 414, x: 542, y: 340, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('quick-say-tab')) {
        if (this.dataset.expandedTab === 'true' && this.dataset.measureSmall !== 'true') {
          return { left: 866, top: 374, width: 94, height: 40, right: 960, bottom: 414, x: 866, y: 374, toJSON: () => ({}) } as DOMRect
        }
        return { left: 920, top: 374, width: 40, height: 40, right: 960, bottom: 414, x: 920, y: 374, toJSON: () => ({}) } as DOMRect
      }
      return origGetRect.call(this)
    })

    try {
      animations = []
      fireEvent.click(initialTab)
      await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })

      // Open morph: expands directly from 40x40 -> 418x74 with zero shell fade, holds the button
      // face longer into the morph, and delays the composer reveal with pure opacity (no scale).
      const panel = container.querySelector('.quick-say-panel') as HTMLElement
      const form = panel.querySelector('.quick-say-form') as HTMLElement
      const openTabFace = panel.querySelector('.quick-say-morph-tab-face') as HTMLElement | null
      expect(openTabFace).not.toBeNull()

      const openAnim = animations.find(a => a.node === panel)
      expect(openAnim).toBeDefined()
      expect(openAnim!.options).toMatchObject({
        duration: 320,
        easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
      })
      expect(openAnim!.keyframes[0]).toMatchObject({ width: '40px', height: '40px' })
      expect(openAnim!.keyframes[1]).toMatchObject({ width: '418px', height: '74px' })
      expect(openAnim!.keyframes.every(frame => frame.opacity === undefined)).toBe(true)

      const faceAnim = animations.find(a => a.node === openTabFace)
      expect(faceAnim).toBeDefined()
      expect(faceAnim!.keyframes[0]).toMatchObject({ opacity: 1, offset: 0 })
      expect(faceAnim!.keyframes[1]).toMatchObject({ opacity: 0, offset: 0.22 })

      const formAnim = animations.find(a => a.node === form)
      expect(formAnim).toBeDefined()
      expect(formAnim!.keyframes[1]).toMatchObject({ opacity: 0, offset: 0.58 })
      expect(formAnim!.keyframes[2]).toMatchObject({ opacity: 1, offset: 0.94 })
      expect(formAnim!.keyframes.every(frame => frame.transform === undefined)).toBe(true)

      expect(panel.dataset.morphing).toBe('open')
      openAnim!.onfinish?.()
      expect(panel.dataset.morphing).toBeUndefined()
      expect(panel.querySelector('.quick-say-morph-tab-face')).toBeNull()

      // Case 1: pointer NOT over collapsed button rect -> shrinks directly to compact 40x40 button.
      fireEvent.pointerMove(window, { clientX: 400, clientY: 200 })
      animations = []
      fireEvent.click(screen.getByRole('button', { name: '收起快捷发弹幕' }))
      await act(async () => { await Promise.resolve() })

      const ghost = container.querySelector('.quick-say.is-exiting-ghost') as HTMLElement | null
      expect(ghost).not.toBeNull()
      expect(ghost?.getAttribute('aria-hidden')).toBe('true')
      const ghostShell = ghost?.querySelector('.quick-say-panel') as HTMLElement | null
      expect(ghostShell).not.toBeNull()
      expect(ghost?.querySelector('.quick-say-handles')).toBeNull()
      const tabFace1 = ghostShell?.querySelector('.quick-say-morph-tab-face') as HTMLElement | null
      expect(tabFace1).not.toBeNull()
      expect(tabFace1?.dataset.expandedTab).toBeUndefined()

      const tab = container.querySelector('.quick-say-tab') as HTMLElement
      expect(tab.dataset.morphHidden).toBe('true')
      expect(tab.dataset.expandedTab).toBeUndefined()

      const collapseAnim = animations.find(a => a.node === ghostShell)
      expect(collapseAnim).toBeDefined()
      expect(collapseAnim!.options).toMatchObject({
        duration: 340,
        easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
        fill: 'forwards',
      })
      expect(collapseAnim!.keyframes[0]).toMatchObject({ width: '418px', height: '74px' })
      expect(collapseAnim!.keyframes[1]).toMatchObject({ width: '40px', height: '40px' })
      expect(collapseAnim!.keyframes.every(frame => frame.opacity === undefined)).toBe(true)

      // Finish all collapse animations -> tab reveals cleanly with no expanded lock.
      for (const a of animations) a.onfinish?.()
      expect(container.querySelector('.quick-say.is-exiting-ghost')).toBeNull()
      expect(tab.dataset.morphHidden).toBeUndefined()
      expect(tab.dataset.expandedTab).toBeUndefined()

      // Case 2: pointer IS hovering over collapsed button rect -> shrinks directly to expanded 94x40 button.
      fireEvent.click(tab)
      await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
      fireEvent.pointerMove(window, { clientX: 938, clientY: 392 })
      animations = []
      fireEvent.click(screen.getByRole('button', { name: '收起快捷发弹幕' }))
      await act(async () => { await Promise.resolve() })

      const ghost2 = container.querySelector('.quick-say.is-exiting-ghost') as HTMLElement | null
      const ghostShell2 = ghost2?.querySelector('.quick-say-panel') as HTMLElement | null
      const tabFace2 = ghostShell2?.querySelector('.quick-say-morph-tab-face') as HTMLElement | null
      const tab2 = container.querySelector('.quick-say-tab') as HTMLElement
      expect(tabFace2?.dataset.expandedTab).toBe('true')
      expect(tab2.dataset.expandedTab).toBe('true')

      const collapseAnim2 = animations.find(a => a.node === ghostShell2)
      expect(collapseAnim2).toBeDefined()
      expect(collapseAnim2!.keyframes[0]).toMatchObject({ width: '418px', height: '74px' })
      expect(collapseAnim2!.keyframes[1]).toMatchObject({ width: '94px', height: '40px' })
      expect(collapseAnim2!.keyframes.every(frame => frame.opacity === undefined)).toBe(true)

      // Finishing hands off directly in expanded state (zero snap), then releases lock after 2 rAFs.
      for (const a of animations) a.onfinish?.()
      expect(tab2.dataset.morphHidden).toBeUndefined()
      expect(tab2.dataset.expandedTab).toBe('true')
      act(() => { flushRaf(16) })
      expect(tab2.dataset.expandedTab).toBe('true')
      act(() => { flushRaf(32) })
      expect(tab2.dataset.expandedTab).toBeUndefined()

      // Rapid reopen mid-collapse cancels and removes the collapse morph shell cleanly.
      fireEvent.click(tab2)
      await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
      fireEvent.click(screen.getByRole('button', { name: '收起快捷发弹幕' }))
      await act(async () => { await Promise.resolve() })
      expect(container.querySelector('.quick-say.is-exiting-ghost')).not.toBeNull()
      fireEvent.click(container.querySelector('.quick-say-tab') as HTMLElement)
      await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })
      expect(container.querySelector('.quick-say.is-exiting-ghost')).toBeNull()

      // Unmounting the whole component while open must NOT leave a collapse morph ghost behind.
      unmount()
      await act(async () => { await Promise.resolve() })
      expect(theater.querySelector('.quick-say.is-exiting-ghost')).toBeNull()
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('compensates post-measure vertical top shift on open when a saved layout is placed near the bottom', async () => {
    // Save a right-docked layout at y=0.85: for stageH=540, tab (h=40) top=419, panel (h=74) top=391 (delta=+28px).
    saveQuickDanmakuLayout({ anchor: 'right', x: 1, y: 0.85, width: 418, scale: 1 })
    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('theater')) {
        return { left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('quick-say-tab')) {
        return { left: 920, top: 419, width: 40, height: 40, right: 960, bottom: 459, x: 920, y: 419, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('quick-say-panel')) {
        // Stale pre-setElemSize rect (top still at tab's 419 before React flushes expanded height).
        return { left: 542, top: 419, width: 418, height: 74, right: 960, bottom: 493, x: 542, y: 419, toJSON: () => ({}) } as DOMRect
      }
      return origGetRect.call(this)
    })

    try {
      const { container } = mountStudio({ room: 'bilibili:600001', sidebarVisible: false })
      animations = []
      fireEvent.click(screen.getByRole('button', { name: '快捷发弹幕' }))
      await screen.findByRole('textbox', { name: '快捷哔哩哔哩弹幕内容' })

      const panel = container.querySelector('.quick-say-panel') as HTMLElement
      const openAnim = animations.find(a => a.node === panel)
      expect(openAnim).toBeDefined()
      // Predicted post-flush panel top is Math.round(8 + 0.85 * (540 - 16 - 74)) = 391 -> dy = 419 - 391 = +28px!
      expect(openAnim!.keyframes[0]?.transform).toBe('translate3d(0px, 28px, 0)')
      expect(openAnim!.keyframes[1]?.transform).toBe('translate3d(0, 0, 0)')
    } finally {
      rectSpy.mockRestore()
    }
  })
})
