import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider } from './danmakuActions'
import { ScrollingLayer } from './danmakuLayer'
import { DanmakuStage, DEFAULT_MAX_ACTIVE_DANMAKU } from './DanmakuStage'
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
  playState: AnimationPlayState
  timeline?: { currentTime: number | null }
  effect: null
  keyframes: Keyframe[]
  options: KeyframeAnimationOptions | number | undefined
}

let animations: MockAnimation[] = []
let timelineCurrentTime: number | null | undefined = undefined

function installMockAnimate(): void {
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: vi.fn((keyframes: Keyframe[], options?: KeyframeAnimationOptions | number) => {
      const animation: MockAnimation = {
        pause: vi.fn(),
        play: vi.fn(),
        cancel: vi.fn(),
        updatePlaybackRate: vi.fn(),
        startTime: null,
        onfinish: null,
        playState: 'running',
        ...(timelineCurrentTime !== undefined ? { timeline: { currentTime: timelineCurrentTime } } : {}),
        effect: null,
        keyframes,
        options,
      }
      animations.push(animation)
      return animation as unknown as Animation
    }),
  })
}

beforeEach(() => {
  nextFrame = null
  animations = []
  timelineCurrentTime = undefined
  installMockAnimate()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { nextFrame = callback; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => {})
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ScrollingLayer resilience across fullscreen and layout transitions', () => {
  it('does not delay lane availability after a transient zero-width layout measurement', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const layer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 34,
      width: 1920,
      speed: 160,
    })

    const entry = (text: string) => ({
      data: text,
      text,
      fontSize: 24,
      build: () => {
        const node = document.createElement('span')
        node.className = 'danmaku-item'
        node.textContent = text
        return node
      },
    })

    // Fill the single lane at t = 10s (width ~ 100px -> clears in < 1s).
    layer.spawn([entry('第一条')], 10_000)
    expect(layer.items).toHaveLength(1)

    // Simulate a transient 0-width measurement during fullscreen transition, then recover to 1920px.
    layer.setLayout({ laneHeight: 34, areaHeight: 34, width: 0, speed: 160 }, 10_500)
    layer.setLayout({ laneHeight: 34, areaHeight: 34, width: 1920, speed: 160 }, 10_600)

    // At t = 12s the first item has already cleared the right edge; a zero-width bounce must not
    // have delayed the lane by 1920 / 160 = 12 seconds.
    layer.spawn([entry('恢复后立即出现')], 12_000)
    expect(layer.items).toHaveLength(2)
    expect(layer.items[1]?.data).toBe('恢复后立即出现')
    host.remove()
  })

  it('still delays busy lanes when width genuinely narrows to a positive value', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const layer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 34,
      width: 1920,
      speed: 200,
    })

    const entry = (text: string) => ({
      data: text,
      text,
      fontSize: 20,
      build: () => {
        const node = document.createElement('span')
        node.className = 'danmaku-item'
        node.textContent = text
        return node
      },
    })

    layer.spawn([entry('测试')], 10_000)
    // Shrinking by 600px at 200px/s delays busy lanes by 3 seconds.
    layer.setLayout({ laneHeight: 34, areaHeight: 34, width: 1320, speed: 200 }, 10_100)
    layer.spawn([entry('应被延迟')], 11_000)
    expect(layer.items).toHaveLength(1)
    layer.spawn([entry('延迟后可放行')], 14_000)
    expect(layer.items).toHaveLength(2)
    host.remove()
  })

  it('never sets visibility: hidden during spawn and aligns startTime with animation timeline', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    timelineCurrentTime = 42_500

    let visibilityDuringMeasure: string | null = null
    const layer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 102,
      width: 1920,
      speed: 180,
    })

    layer.spawn([{
      data: '对齐时间轴',
      text: '对齐时间轴',
      fontSize: 24,
      build: () => {
        const node = document.createElement('span')
        node.className = 'danmaku-item'
        node.textContent = '对齐时间轴'
        vi.spyOn(node, 'getBoundingClientRect').mockImplementation(() => {
          visibilityDuringMeasure = node.style.visibility
          return { width: 120, height: 28, top: 0, left: 0, right: 120, bottom: 28, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
        })
        return node
      },
    }], 40_000)

    expect(visibilityDuringMeasure).toBe('')
    expect(layer.items).toHaveLength(1)
    expect(layer.items[0]?.node.style.visibility).toBe('')
    expect(animations[0]?.startTime).toBe(42_500)
    host.remove()
  })

  it('sweeps animations whose playState is finished even if onfinish has not fired, without removing held items', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const layer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 102,
      width: 1280,
      speed: 180,
    })

    const entry = (text: string) => ({
      data: text,
      text,
      fontSize: 24,
      build: () => {
        const node = document.createElement('span')
        node.className = 'danmaku-item'
        node.textContent = text
        return node
      },
    })

    layer.spawn([entry('已完成'), entry('悬停中')], 1_000)
    expect(host.querySelectorAll('.danmaku-item')).toHaveLength(2)
    layer.hold(layer.items[1]!)
    animations[0]!.playState = 'finished'
    animations[1]!.playState = 'finished'

    layer.sweep()
    expect(layer.items).toHaveLength(1)
    expect(layer.items[0]?.data).toBe('悬停中')
    expect(host.querySelectorAll('.danmaku-item')).toHaveLength(1)
    host.remove()
  })

  it('prevents quick-launched self danmaku from overlapping bullets in the landing zone, saturated rooms, or hover-paused lanes', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const entry = (text: string, extra?: { launch?: { launchId: string; originX: number; originY: number }; forceLane?: boolean }) => ({
      data: text,
      text,
      fontSize: 24,
      build: () => {
        const node = document.createElement('span')
        node.className = 'danmaku-item'
        node.textContent = text
        return node
      },
      ...extra,
    })

    // 1. Two-lane stage: bullet A enters lane 0 at t=10s (width=1280, speed=200px/s, itemWidth~100px -> clears right edge at t=10.5s).
    // At t=10.6s, lane 0's allocator freeAt <= now (looks "free" at right edge), yet A's tail at landing (t=10.94s) is at ~1192px,
    // which overlaps idealLandX (~1112px). Quick-launched self bullet MUST skip lane 0 and take clear lane 1!
    const twoLane = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 68,
      width: 1280,
      speed: 200,
    })
    twoLane.spawn([entry('已有弹幕A')], 10_000)
    expect(twoLane.items[0]?.lane).toBe(0)
    const selfTwo = twoLane.spawn([
      entry('我发的弹幕', { launch: { launchId: 'ql-1', originX: 1180, originY: 180 }, forceLane: true }),
    ], 10_600)
    expect(selfTwo).toHaveLength(1)
    expect(selfTwo[0]?.lane).toBe(1)

    // 2. Single-lane saturated stage: every lane is occupied inside the arc / landing zone.
    // Self bullet MUST skip the mid-screen arc and scroll cleanly behind the existing bullet's tail (>= 24px gap).
    const oneLane = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 34,
      width: 1280,
      speed: 200,
    })
    const existing = oneLane.spawn([entry('占满轨道弹幕')], 10_000)[0]!
    const selfOne = oneLane.spawn([
      entry('饱和房间自发弹幕', { launch: { launchId: 'ql-2', originX: 1180, originY: 180 }, forceLane: true }),
    ], 10_200)[0]!
    const existingTailAtNow = existing.from - 0.2 * 200 + existing.width
    expect(selfOne.launchAnim).toBeNull()
    expect(selfOne.from).toBeGreaterThanOrEqual(Math.max(1280, Math.ceil(existingTailAtNow + 24)))

    // 2b. Mid-arc crossing prevention & back-to-back launches on a single lane:
    // Second rapid launch while the first is still arcing MUST fall back to right-edge scroll-in behind the first.
    const rapidLayer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 34,
      width: 1280,
      speed: 200,
    })
    const firstArc = rapidLayer.spawn([
      entry('连续发射一', { launch: { launchId: 'ql-r1', originX: 1180, originY: 180 }, forceLane: true }),
    ], 10_000)[0]!
    expect(firstArc.launchAnim).not.toBeNull()
    const secondRapid = rapidLayer.spawn([
      entry('连续发射二', { launch: { launchId: 'ql-r2', originX: 1180, originY: 180 }, forceLane: true }),
    ], 10_050)[0]!
    expect(secondRapid.launchAnim).toBeNull()
    expect(secondRapid.from).toBeGreaterThanOrEqual(1280)

    // 3. Hover-paused bullet in lane 0: quick-launch skips the held lane even after wall time passes.
    const hoverLayer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 68,
      width: 1280,
      speed: 200,
    })
    const hovered = hoverLayer.spawn([entry('悬停住的弹幕')], 10_000)[0]!
    hoverLayer.hold(hovered)
    const selfAfterHold = hoverLayer.spawn([
      entry('避开悬停轨道', { launch: { launchId: 'ql-3', originX: 1180, originY: 180 }, forceLane: true }),
    ], 20_000)[0]!
    expect(selfAfterHold.lane).toBe(1)

    // 4. Soft concurrency cap (`maxActiveItems`) bounds regular bullets while still admitting forceLane self bullets.
    const cappedLayer = new ScrollingLayer<string>(host, {
      laneHeight: 34,
      areaHeight: 340,
      maxActiveItems: 2,
      width: 1280,
      speed: 200,
    })
    const batch = cappedLayer.spawn([
      entry('普通1'),
      entry('普通2'),
      entry('普通3'),
      entry('我的自发', { forceLane: true }),
    ], 1_000)
    expect(batch.map(i => i.data)).toEqual(['普通1', '普通2', '我的自发'])
    host.remove()
  })
})

describe('DanmakuStage fullscreen measurement recovery', () => {
  it('re-measures stage width on fullscreenchange and recovers from a transient zero-size stage', async () => {
    let stageWidth = 0
    let stageHeight = 0
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => stageWidth)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => stageHeight)

    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    sessions.push(session)
    session.connectDanmaku('huya:660000')
    session.flush()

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

    // Stage starts at 0x0, then becomes 1920x1080 as fullscreen settles without ResizeObserver firing.
    stageWidth = 1920
    stageHeight = 1080
    act(() => {
      document.dispatchEvent(new Event('fullscreenchange'))
      session.pushDanmaku({ text: '全屏恢复弹幕', user: '观众', color: '#fff', platform: 'huya' })
      nextFrame?.(2_000)
      session.flush()
    })

    expect(screen.getByText('全屏恢复弹幕')).toBeInTheDocument()
    expect(animations).toHaveLength(1)
    expect(animations[0]?.keyframes[0]).toEqual({ transform: 'translate3d(1920px, 0px, 0)' })
  })

  it('skips DOM bullet mounting while document.hidden is true while keeping chat history drained, then resumes on visibility restore', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(720)
    let hidden = true
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)

    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    sessions.push(session)
    session.connectDanmaku('huya:660000')
    session.flush()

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
      session.pushDanmaku({ text: '后台时收到的弹幕', user: '观众A', color: '#fff', platform: 'huya' })
      nextFrame?.(2_000)
      // Also push a second message while hidden WITHOUT any background RAF tick (simulating Chromium suspended RAF).
      session.pushDanmaku({ text: '后台停帧积压弹幕', user: '观众A2', color: '#fff', platform: 'huya' })
      session.flush()
    })
    expect(screen.queryByText('后台时收到的弹幕')).toBeNull()
    expect(session.chatHistory().some(m => m.text === '后台时收到的弹幕')).toBe(true)

    hidden = false
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      // Visibility restore flushes the suspended-RAF backlog into chat history without bursting onto the video stage.
      session.flush()
    })
    expect(screen.queryByText('后台停帧积压弹幕')).toBeNull()
    expect(session.chatHistory().some(m => m.text === '后台停帧积压弹幕')).toBe(true)

    act(() => {
      session.pushDanmaku({ text: '恢复前台后的弹幕', user: '观众B', color: '#fff', platform: 'huya' })
      nextFrame?.(3_000)
      session.flush()
    })
    expect(screen.getByText('恢复前台后的弹幕')).toBeInTheDocument()
    hiddenSpy.mockRestore()
  })

  it('spaces main-stage danmaku rAF scheduling (~60Hz active / ~30Hz disabled) instead of spinning at 360-720Hz while keeping chat drained', async () => {
    vi.useFakeTimers()
    try {
      const rafCallbacks: FrameRequestCallback[] = []
      const rafSpy = vi.fn((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb)
        return rafCallbacks.length
      })
      vi.stubGlobal('requestAnimationFrame', rafSpy)
      vi.stubGlobal('cancelAnimationFrame', vi.fn())
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280)
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(720)

      const session = new Session({
        createSampler: () => null,
        storage: { getItem: () => null, setItem() {} },
      })
      sessions.push(session)
      session.connectDanmaku('huya:660000')
      session.flush()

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

      // Mount schedules 1 initial rAF; invoking it does NOT synchronously re-queue another rAF (zero 720Hz spin).
      const beforeCount = rafSpy.mock.calls.length
      const firstCb = rafCallbacks.at(-1)!
      act(() => { firstCb(100) })
      expect(rafSpy.mock.calls.length).toBe(beforeCount)

      // Active scrolling danmaku re-arms rAF after ~16ms.
      act(() => { vi.advanceTimersByTime(10) })
      expect(rafSpy.mock.calls.length).toBe(beforeCount)
      act(() => { vi.advanceTimersByTime(8) })
      expect(rafSpy.mock.calls.length).toBe(beforeCount + 1)

      // With scrolling danmaku disabled, scheduling drops to ~33ms yet still drains chat history cleanly.
      act(() => {
        session.updateSettings({ danmaku: { enabled: false } })
        session.flush()
      })
      const afterDisableCount = rafSpy.mock.calls.length
      const disableCb = rafCallbacks.at(-1)!
      act(() => { disableCb(200) })
      act(() => { vi.advanceTimersByTime(20) })
      expect(rafSpy.mock.calls.length).toBe(afterDisableCount)
      act(() => { vi.advanceTimersByTime(15) })
      expect(rafSpy.mock.calls.length).toBe(afterDisableCount + 1)
      act(() => {
        session.pushDanmaku({ text: '关弹幕仍进聊天栏', user: '观众', color: '#fff', platform: 'huya' })
        rafCallbacks.at(-1)!(300)
        session.flush()
      })
      expect(session.chatHistory().some(m => m.text === '关弹幕仍进聊天栏')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds concurrent scrolling bullets to DEFAULT_MAX_ACTIVE_DANMAKU in default mode while keeping merged counts working', async () => {
    let nextFrame: FrameRequestCallback | null = null
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      nextFrame = cb
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1920)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(4000)

    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    sessions.push(session)
    session.updateSettings({ danmaku: { area: 'full', fontSize: 18, maxLines: 0 }, performanceMode: false })
    session.connectDanmaku('huya:660000')
    session.flush()

    const { container } = render(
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
      for (let i = 0; i < DEFAULT_MAX_ACTIVE_DANMAKU + 30; i += 1) {
        session.pushDanmaku({ text: `高密弹幕-${i}`, user: `u${i}`, color: '#fff', platform: 'huya' })
      }
      nextFrame?.(1_000)
      session.flush()
    })

    expect(container.querySelectorAll('.danmaku-item').length).toBe(DEFAULT_MAX_ACTIVE_DANMAKU)
  })
})

describe('fullscreen danmaku compositing stylesheet invariants', () => {
  it('isolates the video host, drops idle backdrop-filter across windowed and fullscreen modes, and isolates danmaku items', () => {
    const renderersCss = readFileSync(resolve(__dirname, 'renderers.css'), 'utf8')
    const studioCss = readFileSync(resolve(__dirname, 'studio.css'), 'utf8')
    const pipCss = readFileSync(resolve(__dirname, 'pip/pip.css'), 'utf8')

    expect(renderersCss).toMatch(/\.danmaku-layer\s*\{[^}]*z-index:\s*5;[^}]*isolation:\s*isolate;[^}]*contain:\s*layout style paint;[^}]*transform:\s*translateZ\(0\);[^}]*backface-visibility:\s*hidden;/s)
    expect(renderersCss).toMatch(/\.danmaku-item\s*\{[^}]*text-shadow:\s*0 1px 2px rgb\(0 0 0 \/ 92%\);[^}]*contain:\s*layout style;[^}]*will-change:\s*transform;[^}]*backface-visibility:\s*hidden;/s)
    expect(studioCss).toMatch(/\.studio\s+\.theater-main\s*\{[^}]*z-index:\s*0;[^}]*isolation:\s*isolate;/s)
    expect(studioCss).toMatch(/\.studio\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+\.danmaku-stage\s+\.danmaku-item:not\(\.is-held\)\s*\{[^}]*cursor:\s*none;/s)
    expect(studioCss).toMatch(/\.studio\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+:is\(\.topbar,\s*\.dock\)\s+:is\([^)]*\.capsule[^)]*\.prompt[^)]*\),\s*\.studio\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+\.quick-say\[data-open='false'\]:not\(\[data-dragging='true'\]\)\s+\.quick-say-tab\s*\{[^}]*backdrop-filter:\s*none;/s)
    expect(studioCss).toMatch(/\.studio\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+\.pip:not\(\[data-dragging='true'\]\)\s+\.pip-action\s*\{[^}]*backdrop-filter:\s*none;/s)
    expect(pipCss).toMatch(/\.pip-page\s+\.pip-video\s*\{[^}]*z-index:\s*0;[^}]*isolation:\s*isolate;/s)
    expect(pipCss).toMatch(/\.pip-page\s+\.pip-danmaku\s*\{[^}]*z-index:\s*1;[^}]*isolation:\s*isolate;[^}]*contain:\s*layout style paint;[^}]*transform:\s*translateZ\(0\);[^}]*backface-visibility:\s*hidden;/s)
    expect(pipCss).toMatch(/\.pip-page\s+\.pip-dm\s*\{[^}]*contain:\s*layout style;[^}]*will-change:\s*transform;[^}]*backface-visibility:\s*hidden;/s)
  })
})
