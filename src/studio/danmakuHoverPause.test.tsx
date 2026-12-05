import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider } from './danmakuActions'
import { DanmakuPanel } from './DanmakuPanel'
import { DanmakuStage } from './DanmakuStage'
import { ChatDrawer } from './ChatDrawer'
import { PlatformComposerProvider } from './platformComposerContext'
import { SourceLoaderProvider } from './sources'

const sessions: Session[] = []
let nextFrame: FrameRequestCallback | null = null
const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')

interface MockAnimation {
  pause: ReturnType<typeof vi.fn>
  play: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  updatePlaybackRate: ReturnType<typeof vi.fn>
  startTime: number | null
  onfinish: (() => void) | null
  effect: null
}

let animations: MockAnimation[] = []

beforeEach(() => {
  nextFrame = null
  animations = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { nextFrame = callback; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(450)
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: vi.fn(() => {
      const animation: MockAnimation = {
        pause: vi.fn(),
        play: vi.fn(),
        cancel: vi.fn(),
        updatePlaybackRate: vi.fn(),
        startTime: null,
        onfinish: null,
        effect: null,
      }
      animations.push(animation)
      return animation as unknown as Animation
    }),
  })
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => ({
      ok: true,
      value: method === 'listDouyuAccounts'
        ? { activeAccountId: null, accounts: [] }
        : method === 'getDouyuTasks'
          ? { activeAccountId: null, tasks: [] }
          : method === 'getDanmakuFeatures'
            ? { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} }
            : {},
    })),
    subscribeDanmaku: () => () => {},
  } as unknown as StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  while (sessions.length) sessions.pop()?.dispose()
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', originalAnimate)
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function createSession() {
  const session = new Session({
    createSampler: () => null,
    storage: { getItem: () => null, setItem() {} },
  })
  sessions.push(session)
  session.connectDanmaku('huya:660000')
  session.flush()
  return session
}

async function mountStageAndPanel() {
  const session = createSession()
  const view = render(
    <SessionProvider session={session}>
      <SourceLoaderProvider>
        <ComposerProvider>
          <DanmakuActionsProvider onOpenRecords={() => {}}>
            <DanmakuStage onReply={() => {}} />
            <DanmakuPanel onClose={() => {}} />
          </DanmakuActionsProvider>
        </ComposerProvider>
      </SourceLoaderProvider>
    </SessionProvider>,
  )
  await act(async () => { await Promise.resolve() })
  act(() => {
    session.pushDanmaku({ text: '悬停开关测试弹幕', user: '测试观众', color: '#fff', platform: 'huya' })
    nextFrame?.(100)
    session.flush()
  })
  return { session, view }
}

describe('danmaku hoverPause toggle', () => {
  it('releases any held danmaku when turned off, ignores hover events while off, and re-enables cleanly', async () => {
    const { session, view } = await mountStageAndPanel()
    const stage = view.container.querySelector<HTMLElement>('.danmaku-stage')!
    const item = screen.getByText('悬停开关测试弹幕')
    const toggle = screen.getByRole('switch', { name: /鼠标悬停暂停弹幕/ })
    const run = animations[0]!

    expect(toggle).toBeChecked()
    expect(stage).toHaveAttribute('data-hover-pause', 'on')

    // Default behavior: hovering holds the scrolling item and opens its toolbar.
    fireEvent.pointerOver(item, { clientX: 200, clientY: 80, buttons: 0 })
    expect(run.pause).toHaveBeenCalledTimes(1)
    expect(item).toHaveClass('is-held')
    expect(screen.getByRole('toolbar', { name: '弹幕操作：悬停开关测试弹幕' })).toBeInTheDocument()

    // Turning off hoverPause immediately resumes the held danmaku and closes its menu.
    act(() => {
      fireEvent.click(toggle)
      session.flush()
    })
    expect(toggle).not.toBeChecked()
    expect(session.settings.danmaku.hoverPause).toBe(false)
    expect(stage).toHaveAttribute('data-hover-pause', 'off')
    expect(run.play).toHaveBeenCalledTimes(1)
    expect(item).not.toHaveClass('is-held')
    expect(screen.queryByRole('toolbar', { name: '弹幕操作：悬停开关测试弹幕' })).toBeNull()

    // While hoverPause is off, pointer hover/move/out on danmaku items have no effect.
    fireEvent.pointerOver(item, { clientX: 220, clientY: 80, buttons: 0 })
    fireEvent.pointerMove(item, { clientX: 240, clientY: 80, buttons: 0 })
    fireEvent.pointerOut(item, { clientX: 260, clientY: 80, buttons: 0 })
    expect(run.pause).toHaveBeenCalledTimes(1)
    expect(item).not.toHaveClass('is-held')
    expect(screen.queryByRole('toolbar', { name: '弹幕操作：悬停开关测试弹幕' })).toBeNull()

    // Turning hoverPause back on restores hover pause and menu behavior.
    act(() => {
      fireEvent.click(toggle)
      session.flush()
    })
    expect(toggle).toBeChecked()
    expect(session.settings.danmaku.hoverPause).toBe(true)
    expect(stage).toHaveAttribute('data-hover-pause', 'on')

    fireEvent.pointerOver(item, { clientX: 220, clientY: 80, buttons: 0 })
    expect(run.pause).toHaveBeenCalledTimes(2)
    expect(item).toHaveClass('is-held')
    expect(screen.getByRole('toolbar', { name: '弹幕操作：悬停开关测试弹幕' })).toBeInTheDocument()
  })

  it('cancels a pending leave timer and releases immediately when hoverPause is turned off', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { session } = await mountStageAndPanel()
    const item = screen.getByText('悬停开关测试弹幕')
    const run = animations[0]!

    fireEvent.pointerOver(item, { clientX: 200, clientY: 80, buttons: 0 })
    fireEvent.pointerOut(item, { clientX: 260, clientY: 80, buttons: 0 })
    expect(run.pause).toHaveBeenCalledTimes(1)
    expect(run.play).not.toHaveBeenCalled()

    act(() => {
      session.updateDanmakuSettings({ hoverPause: false })
      session.flush()
    })
    expect(run.play).toHaveBeenCalledTimes(1)
    expect(item).not.toHaveClass('is-held')
    expect(screen.queryByRole('toolbar')).toBeNull()

    act(() => { vi.advanceTimersByTime(500) })
    expect(run.play).toHaveBeenCalledTimes(1)
  })

  it('upgrades on-screen optimistic Huya bullet in-place when real echo arrives under full lanes (Regression 3) and closes hover/drawer menus on retraction', async () => {
    let danmakuListener: ((event: { event: string; data: unknown }) => void) | null = null
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn(async (method: string) => ({
        ok: true,
        value: method === 'listDouyuAccounts'
          ? { activeAccountId: null, accounts: [] }
          : method === 'getDouyuTasks'
            ? { activeAccountId: null, tasks: [] }
            : method === 'getDanmakuFeatures'
              ? { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} }
              : method === 'getHuyaSendState'
                ? { loggedIn: true, canSend: true, loginState: 'ready', accountEpoch: 1, nextAllowedAt: null, uid: '54321', nickname: '测试虎牙', message: '' }
                : {},
      })),
      subscribeDanmaku: (_room: string, listener: (event: { event: string; data: unknown }) => void) => {
        danmakuListener = listener
        return () => { danmakuListener = null }
      },
    } as unknown as StreamSyncerBridge)

    const session = createSession()
    // Constrain overlay to 1 lane so a second message on the same tick hits freeLanes() === 0 deterministically.
    session.updateDanmakuSettings({ maxLines: 1 })
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <ComposerProvider>
            <PlatformComposerProvider>
              <DanmakuActionsProvider onOpenRecords={() => {}}>
                <DanmakuStage onReply={() => {}} />
                <ChatDrawer onClose={() => {}} onOpenSettings={() => {}} onOpenRecords={() => {}} />
              </DanmakuActionsProvider>
            </PlatformComposerProvider>
          </ComposerProvider>
        </SourceLoaderProvider>
      </SessionProvider>,
    )
    await act(async () => { await Promise.resolve() })
    act(() => { danmakuListener?.({ event: 'state', data: { room: 'huya:660000', state: 'connected' } }) })

    // 1) Optimistic bullet spawns and occupies the ONLY lane at t=100ms.
    let tempId!: string
    act(() => {
      tempId = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '满轨道测试', user: '本地名', accountEpoch: 1 })!
      nextFrame?.(100)
    })
    const stageNode = () => document.querySelector<HTMLElement>('.danmaku-stage .danmaku-item')
    expect(stageNode()).not.toBeNull()
    expect(stageNode()!.textContent).toBe('满轨道测试')

    // 2) Real broadcast arrives at t=110ms while lane 0 is STILL occupied (freeLanes === 0 -> real overlaySpawned stays false!).
    act(() => {
      danmakuListener?.({
        event: 'danmaku',
        data: {
          room: 'huya:660000',
          platform: 'huya',
          text: '满轨道测试',
          username: '服务端真名',
          receivedAt: 10_000,
          huyaChat: { kind: 'text', bulletColor: 0xff6600 },
          huyaDeliveryToken: 55,
          huyaAccountEpoch: 1,
          huyaEchoKey: 'ek-full-lane',
        },
      })
      nextFrame?.(110)
    })
    expect(session.chatCount()).toBe(1)

    // 3) confirmHuyaOptimisticSend fires: MUST keep real chat row (1 row, chatTotal=1) AND upgrade on-screen temp bullet in-place instead of deleting it!
    act(() => {
      session.confirmHuyaOptimisticSend({ localId: tempId, accountEpoch: 1, echoKey: 'ek-full-lane' })
    })
    expect(session.chatHistory()).toHaveLength(1)
    expect(session.chatHistory()[0]?.optimisticHuya).toBeUndefined()
    expect(session.chatHistory()[0]?.user).toBe('服务端真名')
    expect(session.chatCount()).toBe(1)
    expect(stageNode()).not.toBeNull()
    expect(stageNode()!.style.color).toBe('rgb(255, 102, 0)')

    // 4) Retracting a hovered optimistic bullet immediately releases hover and closes toolbar.
    act(() => {
      session.updateDanmakuSettings({ maxLines: 4 })
      session.flush()
    })
    let temp2!: string
    act(() => {
      temp2 = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '撤回悬停弹幕', user: '本地名', accountEpoch: 1 })!
      nextFrame?.(500)
    })
    const bullet = Array.from(document.querySelectorAll<HTMLElement>('.danmaku-stage .danmaku-item'))
      .find(el => el.textContent === '撤回悬停弹幕')!
    fireEvent.pointerOver(bullet, { clientX: 200, clientY: 80, buttons: 0 })
    expect(screen.getByRole('toolbar', { name: '弹幕操作：撤回悬停弹幕' })).toBeInTheDocument()
    act(() => {
      session.retractHuyaOptimisticSend(temp2)
    })
    expect(screen.queryByRole('toolbar', { name: '弹幕操作：撤回悬停弹幕' })).toBeNull()
    expect(Array.from(document.querySelectorAll<HTMLElement>('.danmaku-stage .danmaku-item'))
      .find(el => el.textContent === '撤回悬停弹幕')).toBeUndefined()
  })
})
