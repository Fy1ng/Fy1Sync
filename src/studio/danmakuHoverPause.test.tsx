import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider } from './danmakuActions'
import { DanmakuPanel } from './DanmakuPanel'
import { DanmakuStage } from './DanmakuStage'
import { isMovingAwayFromMenu, isPointInSafeCorridor, shouldMenuFollowPointerX } from './danmakuMenuAim'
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
    fireEvent.click(screen.getByRole('tab', { name: '更多' }))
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

  it('renders rectangular is-self border across all 4 platforms and extends animation/lane width via ScrollingLayer.refit on late upgrade', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const renderersCss = fs.readFileSync(path.join(process.cwd(), 'src/studio/renderers.css'), 'utf8')
    const studioCss = fs.readFileSync(path.join(process.cwd(), 'src/studio/studio.css'), 'utf8')
    expect(renderersCss).toMatch(/\.danmaku-item\.is-self\s*\{[^}]*border:\s*1\.5px solid currentColor;[^}]*border-radius:\s*0;/s)
    expect(studioCss).toMatch(/\.studio\s+\.danmaku-stage:not\(\[data-hover-pause='off'\]\)\s+\.danmaku-item\.is-self:hover\s*\{[^}]*border-radius:\s*0;/s)

    let danmakuListener: ((event: { event: string; data: unknown }) => void) | null = null
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn(async (method: string) => ({
        ok: true,
        value: method === 'listDouyuAccounts'
          ? {
              revision: 1,
              activeAccountId: 'default',
              accounts: [{
                id: 'default', label: '我', uid: '42', active: true, busy: false,
                login: { loggedIn: true, cookieCount: 1, authKeysPresent: ['acf_uid'], expiresAt: null, hasSessionCookies: false },
              }],
            }
          : method === 'getPlatformSendState'
            ? { platform: 'bilibili', loggedIn: true, canSend: true, loginState: 'authenticated', uid: '12345', nickname: 'B站自己号', message: '' }
            : { activeAccountId: null, accounts: [], tasks: [], affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} },
      })),
      subscribeDanmaku: (_room: string, listener: (event: { event: string; data: unknown }) => void) => {
        danmakuListener = listener
        return () => { danmakuListener = null }
      },
    } as unknown as StreamSyncerBridge)

    // Instrument HTMLElement.animate + KeyframeEffect + getBoundingClientRect so we verify real refit width & lane timing growth!
    const effectMocks: Array<{ keyframes: Keyframe[]; duration: number; setKeyframes: ReturnType<typeof vi.fn>; updateTiming: ReturnType<typeof vi.fn> }> = []
    class FakeKeyframeEffect {
      keyframes: Keyframe[]
      duration: number
      setKeyframes = vi.fn((next: Keyframe[]) => { this.keyframes = next })
      updateTiming = vi.fn((timing: { duration?: number }) => { if (typeof timing.duration === 'number') this.duration = timing.duration })
      constructor(keyframes: Keyframe[], duration: number) {
        this.keyframes = keyframes
        this.duration = duration
        effectMocks.push(this)
      }
    }
    vi.stubGlobal('KeyframeEffect', FakeKeyframeEffect)
    const origAnimateDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
    const origRect = HTMLElement.prototype.getBoundingClientRect
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value(keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
        const duration = typeof options === 'number' ? options : (typeof options?.duration === 'number' ? options.duration : 1000)
        const effect = new FakeKeyframeEffect(Array.isArray(keyframes) ? keyframes : [], duration)
        return { effect, timeline: null, startTime: 0, playState: 'running', pause: vi.fn(), play: vi.fn(), cancel: vi.fn(), updatePlaybackRate: vi.fn(), onfinish: null } as unknown as Animation
      },
    })
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains('danmaku-item')) {
        const w = this.classList.contains('is-self') ? 100 : 80
        return { width: w, height: 24, top: 0, left: 0, right: w, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      return origRect.call(this)
    }

    try {
      const session = createSession()
      session.updateDanmakuSettings({ maxLines: 4, speed: 100 })
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <ComposerProvider>
              <PlatformComposerProvider>
                <DanmakuActionsProvider onOpenRecords={() => {}}>
                  <DanmakuStage onReply={() => {}} />
                </DanmakuActionsProvider>
              </PlatformComposerProvider>
            </ComposerProvider>
          </SourceLoaderProvider>
        </SessionProvider>,
      )
      await act(async () => { await Promise.resolve() })

      // 1) Douyu self vs other (ComposerProvider syncs active account uid=42 automatically from listDouyuAccounts!)
      await act(async () => {
        session.connectDanmaku('288016')
        danmakuListener?.({ event: 'state', data: { room: '288016', state: 'connected' } })
        session.flush()
        await Promise.resolve()
      })
      act(() => {
        danmakuListener?.({ event: 'danmaku', data: { room: '288016', platform: 'douyu', text: '斗鱼自己', username: '我', sender: { uid: '42' }, receivedAt: 1000 } })
        danmakuListener?.({ event: 'danmaku', data: { room: '288016', platform: 'douyu', text: '斗鱼别人', username: '他', sender: { uid: '99' }, receivedAt: 1000 } })
        nextFrame?.(100)
      })
      const douyuItems = Array.from(document.querySelectorAll<HTMLElement>('.danmaku-stage .danmaku-item'))
      expect(douyuItems.find(n => n.textContent === '斗鱼自己')?.classList.contains('is-self')).toBe(true)
      expect(douyuItems.find(n => n.textContent === '斗鱼别人')?.classList.contains('is-self')).toBe(false)

      // 1b) Batched same-room disconnect + reconnect while ComposerProvider stays mounted MUST re-sync Douyu self UID via roomGeneration!
      await act(async () => {
        session.disconnectDanmaku()
        session.connectDanmaku('288016')
        danmakuListener?.({ event: 'state', data: { room: '288016', state: 'connected' } })
        session.flush()
        await Promise.resolve()
      })
      act(() => {
        danmakuListener?.({ event: 'danmaku', data: { room: '288016', platform: 'douyu', text: '重连后自己', username: '我', sender: { uid: '42' }, receivedAt: 1005 } })
        nextFrame?.(150)
      })
      expect(Array.from(document.querySelectorAll<HTMLElement>('.danmaku-stage .danmaku-item'))
        .find(n => n.textContent === '重连后自己')?.classList.contains('is-self')).toBe(true)

      // 2) Bilibili self vs other (PlatformComposerProvider syncs uid=12345 automatically from getPlatformSendState!)
      await act(async () => {
        session.connectDanmaku('bilibili:21452505')
        danmakuListener?.({ event: 'state', data: { room: 'bilibili:21452505', state: 'connected' } })
        session.flush()
        await Promise.resolve()
      })
      act(() => {
        danmakuListener?.({ event: 'danmaku', data: { room: 'bilibili:21452505', platform: 'bilibili', text: 'B站自己', username: '我', bilibiliUid: '12345', bilibiliDmid: 'dm1', receivedAt: 1000 } })
        danmakuListener?.({ event: 'danmaku', data: { room: 'bilibili:21452505', platform: 'bilibili', text: 'B站别人', username: '他', bilibiliUid: '67890', bilibiliDmid: 'dm2', receivedAt: 1000 } })
        nextFrame?.(200)
      })
      const biliItems = Array.from(document.querySelectorAll<HTMLElement>('.danmaku-stage .danmaku-item'))
      expect(biliItems.find(n => n.textContent === 'B站自己')?.classList.contains('is-self')).toBe(true)
      expect(biliItems.find(n => n.textContent === 'B站别人')?.classList.contains('is-self')).toBe(false)

      // 3) Huya optimistic + inline real echo
      act(() => {
        session.connectDanmaku('huya:660000')
        danmakuListener?.({ event: 'state', data: { room: 'huya:660000', state: 'connected' } })
        session.flush()
      })
      act(() => {
        session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '虎牙乐观', user: '我', accountEpoch: 1 })
        danmakuListener?.({ event: 'danmaku', data: { room: 'huya:660000', platform: 'huya', text: '虎牙别人', username: '他', receivedAt: 1000 } })
        nextFrame?.(300)
      })
      const huyaItems = Array.from(document.querySelectorAll<HTMLElement>('.danmaku-stage .danmaku-item'))
      expect(huyaItems.find(n => n.textContent === '虎牙乐观')?.classList.contains('is-self')).toBe(true)
      expect(huyaItems.find(n => n.textContent === '虎牙别人')?.classList.contains('is-self')).toBe(false)

      // 4) Douyin WS-first late upgrade on a 1-lane stage: verifies is-self class, KeyframeEffect refit width (-104px), duration growth, AND extended lane release!
      effectMocks.length = 0
      act(() => {
        session.connectDanmaku('douyin:100')
        danmakuListener?.({ event: 'state', data: { room: 'douyin:100', state: 'connected' } })
        session.updateDanmakuSettings({ maxLines: 1, speed: 100 })
        session.flush()
      })
      const handle = session.beginDouyinSend('douyin:100')!
      act(() => {
        danmakuListener?.({
          event: 'danmaku',
          data: { id: 'douyin:555:8888', room: 'douyin:100', platform: 'douyin', text: '抖音延迟边框', username: '我', receivedAt: 1000, douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true } },
        })
        nextFrame?.(1000)
      })
      const dyNode = document.querySelector<HTMLElement>('.danmaku-stage .danmaku-item')!
      expect(dyNode.textContent).toBe('抖音延迟边框')
      expect(dyNode.classList.contains('is-self')).toBe(false)
      const effectBefore = effectMocks.at(-1)!
      const initialDuration = effectBefore.duration

      // Late HTTP receipt upgrades flying node -> width grows from 80+4=84 to 100+4=104 (+20px at 100px/s => +200ms duration & +0.2s lane release).
      act(() => {
        session.finishDouyinSend(handle, { messageId: '8888' })
      })
      expect(dyNode.classList.contains('is-self')).toBe(true)
      expect(effectBefore.setKeyframes).toHaveBeenCalledTimes(1)
      expect(effectBefore.keyframes[1]?.transform).toBe('translate3d(-104px, 0px, 0)')
      expect(effectBefore.duration).toBeGreaterThan(initialDuration)

      // Before refit: 84px / 100px/s -> lane would free at t=1840ms. After +20px refit -> extends clearTime to t=2040ms!
      // At t=1950ms the lane MUST still be busy (only 1 item), proving refit extended lane release; at t=2050ms it frees!
      act(() => {
        danmakuListener?.({
          event: 'danmaku',
          data: { id: 'douyin:555:8889', room: 'douyin:100', platform: 'douyin', text: '紧随其后被延后', username: '路人', receivedAt: 1950, douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true } },
        })
        nextFrame?.(1950)
      })
      expect(document.querySelectorAll('.danmaku-stage .danmaku-item')).toHaveLength(1)
      act(() => {
        danmakuListener?.({
          event: 'danmaku',
          data: { id: 'douyin:555:8890', room: 'douyin:100', platform: 'douyin', text: '释放后进入', username: '路人', receivedAt: 2050, douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true } },
        })
        nextFrame?.(2050)
      })
      expect(document.querySelectorAll('.danmaku-stage .danmaku-item')).toHaveLength(2)
    } finally {
      if (origAnimateDesc) Object.defineProperty(HTMLElement.prototype, 'animate', origAnimateDesc)
      else delete (HTMLElement.prototype as { animate?: unknown }).animate
      HTMLElement.prototype.getBoundingClientRect = origRect
      vi.unstubAllGlobals()
    }
  })

  it('locks menu horizontally within toolbar width (Scheme A), protects diagonal paths across sibling danmaku via Safe Triangle, and switches promptly outside or on stall', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // 1. Pure geometry checks for both below and above placements.
    const belowRect = { left: 176, right: 480, top: 120, bottom: 156 }
    expect(shouldMenuFollowPointerX(200, belowRect)).toBe(false)
    expect(shouldMenuFollowPointerX(420, belowRect)).toBe(false)
    expect(shouldMenuFollowPointerX(510, belowRect)).toBe(true)
    expect(shouldMenuFollowPointerX(120, belowRect)).toBe(true)
    expect(isPointInSafeCorridor({ x: 200, y: 100 }, { x: 350, y: 112 }, belowRect, 'below')).toBe(true)
    expect(isPointInSafeCorridor({ x: 200, y: 100 }, { x: 560, y: 112 }, belowRect, 'below')).toBe(false)
    expect(isPointInSafeCorridor({ x: 200, y: 100 }, { x: 220, y: 80 }, belowRect, 'below')).toBe(false)
    expect(isMovingAwayFromMenu({ x: 300, y: 112 }, { x: 300, y: 104 }, 'below')).toBe(true)
    const aboveRect = { left: 176, right: 480, top: 340, bottom: 376 }
    expect(isPointInSafeCorridor({ x: 200, y: 396 }, { x: 350, y: 384 }, aboveRect, 'above')).toBe(true)
    expect(isPointInSafeCorridor({ x: 200, y: 396 }, { x: 350, y: 420 }, aboveRect, 'above')).toBe(false)
    expect(isMovingAwayFromMenu({ x: 300, y: 384 }, { x: 300, y: 392 }, 'above')).toBe(true)

    // 2. End-to-end DanmakuStage test with two stacked danmaku items.
    const session = createSession()
    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <ComposerProvider>
            <DanmakuActionsProvider onOpenRecords={() => {}}>
              <DanmakuStage onReply={() => {}} />
            </DanmakuActionsProvider>
          </ComposerProvider>
        </SourceLoaderProvider>
      </SessionProvider>,
    )
    await act(async () => { await Promise.resolve() })
    act(() => {
      session.pushDanmaku({ text: '第一行超长弹幕用来测试L形和斜向移动', user: '观众A', color: '#fff', platform: 'huya' })
      session.pushDanmaku({ text: '第二行路过弹幕', user: '观众B', color: '#fff', platform: 'huya' })
      nextFrame?.(100)
      session.flush()
    })

    const item1 = screen.getByText('第一行超长弹幕用来测试L形和斜向移动')
    const item2 = screen.getByText('第二行路过弹幕')
    const origRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement): DOMRect {
      if (this.classList.contains('dm-menu')) {
        const left = Number.parseFloat(this.style.left) || 176
        const top = Number.parseFloat(this.style.top) || 60
        return { x: left, y: top, left, top, right: left + 304, bottom: top + 36, width: 304, height: 36, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('danmaku-stage')) {
        return { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450, toJSON: () => ({}) } as DOMRect
      }
      return origRect.call(this)
    }

    try {
      // Hover item1 at (200, 12) -> toolbar opens at left = 176..480, top = ~30..66.
      fireEvent.pointerOver(item1, { clientX: 200, clientY: 12, buttons: 0 })
      const menu1 = screen.getByRole('toolbar', { name: '弹幕操作：第一行超长弹幕用来测试L形和斜向移动' })
      const initialLeft = menu1.style.left
      const menuTop = Number.parseFloat(menu1.style.top)

      // L-shaped move horizontally within toolbar width [176, 480] does NOT drag the toolbar away.
      fireEvent.pointerMove(item1, { clientX: 410, clientY: 12, buttons: 0 })
      expect(menu1.style.left).toBe(initialLeft)

      // Sliding deliberately outside toolbar width (540 > 480) updates toolbar position.
      fireEvent.pointerMove(item1, { clientX: 540, clientY: 12, buttons: 0 })
      expect(menu1.style.left).not.toBe(initialLeft)

      // Reset cleanly to left = 176..480 by re-hovering item1 at x = 200.
      fireEvent.pointerOver(item2, { clientX: 60, clientY: 8, buttons: 0 })
      fireEvent.pointerOver(item1, { clientX: 200, clientY: 12, buttons: 0 })
      const resetMenu = screen.getByRole('toolbar', { name: '弹幕操作：第一行超长弹幕用来测试L形和斜向移动' })
      expect(resetMenu).toBeInTheDocument()

      // Diagonal move out of item1 across item2 inside Safe Triangle MUST keep item1's toolbar locked.
      fireEvent.pointerOut(item1, { clientX: 260, clientY: menuTop - 8, buttons: 0 })
      fireEvent.pointerOver(item2, { clientX: 330, clientY: menuTop - 4, buttons: 0 })
      expect(screen.getByRole('toolbar', { name: '弹幕操作：第一行超长弹幕用来测试L形和斜向移动' })).toBeInTheDocument()
      expect(screen.queryByRole('toolbar', { name: '弹幕操作：第二行路过弹幕' })).toBeNull()

      // Continuing into the toolbar cancels leave cleanly (even past 350ms).
      fireEvent.pointerEnter(resetMenu, { clientX: 380, clientY: menuTop + 10 })
      act(() => { vi.advanceTimersByTime(400) })
      expect(screen.getByRole('toolbar', { name: '弹幕操作：第一行超长弹幕用来测试L形和斜向移动' })).toBeInTheDocument()

      // Leaving menu and re-entering item1, then pausing on item2 inside Safe Triangle for 300ms hands off to item2.
      fireEvent.pointerLeave(resetMenu, { clientX: 200, clientY: 12 })
      fireEvent.pointerOver(item1, { clientX: 200, clientY: 12, buttons: 0 })
      fireEvent.pointerOut(item1, { clientX: 240, clientY: menuTop - 8, buttons: 0 })
      fireEvent.pointerOver(item2, { clientX: 260, clientY: menuTop - 4, buttons: 0 })
      expect(screen.getByRole('toolbar', { name: '弹幕操作：第一行超长弹幕用来测试L形和斜向移动' })).toBeInTheDocument()
      act(() => { vi.advanceTimersByTime(320) })
      expect(screen.getByRole('toolbar', { name: '弹幕操作：第二行路过弹幕' })).toBeInTheDocument()

      // Moving far outside the Safe Triangle onto item1 switches IMMEDIATELY (0ms).
      fireEvent.pointerOut(item2, { clientX: 700, clientY: 8, buttons: 0 })
      fireEvent.pointerOver(item1, { clientX: 700, clientY: 8, buttons: 0 })
      expect(screen.getByRole('toolbar', { name: '弹幕操作：第一行超长弹幕用来测试L形和斜向移动' })).toBeInTheDocument()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect
    }
  })
})
