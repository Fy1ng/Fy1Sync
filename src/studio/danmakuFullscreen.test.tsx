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
import { DanmakuStage } from './DanmakuStage'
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
})

describe('fullscreen danmaku compositing stylesheet invariants', () => {
  it('isolates the video host and promotes main and PiP danmaku layers to dedicated compositing layers', () => {
    const renderersCss = readFileSync(resolve(__dirname, 'renderers.css'), 'utf8')
    const studioCss = readFileSync(resolve(__dirname, 'studio.css'), 'utf8')
    const pipCss = readFileSync(resolve(__dirname, 'pip/pip.css'), 'utf8')

    expect(renderersCss).toMatch(/\.danmaku-layer\s*\{[^}]*z-index:\s*5;[^}]*isolation:\s*isolate;[^}]*contain:\s*layout style paint;[^}]*transform:\s*translateZ\(0\);[^}]*backface-visibility:\s*hidden;/s)
    expect(renderersCss).toMatch(/\.danmaku-item\s*\{[^}]*will-change:\s*transform;[^}]*backface-visibility:\s*hidden;/s)
    expect(studioCss).toMatch(/\.studio\s+\.theater-main\s*\{[^}]*z-index:\s*0;[^}]*isolation:\s*isolate;/s)
    expect(studioCss).toMatch(/\.studio\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+\.danmaku-stage\s+\.danmaku-item:not\(\.is-held\)\s*\{[^}]*cursor:\s*none;/s)
    expect(studioCss).toMatch(/\.studio:fullscreen\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+:is\(\.topbar,\s*\.dock\)\s+:is\([^)]*\.capsule[^)]*\.prompt[^)]*\),\s*\.studio:fullscreen\s+\.theater\[data-chrome='off'\]:not\(:has\(\.pop\[data-open\]\)\)\s+\.quick-say\[data-open='false'\]:not\(\[data-dragging='true'\]\)\s+\.quick-say-tab\s*\{[^}]*backdrop-filter:\s*none;/s)
    expect(pipCss).toMatch(/\.pip-page\s+\.pip-video\s*\{[^}]*z-index:\s*0;[^}]*isolation:\s*isolate;/s)
    expect(pipCss).toMatch(/\.pip-page\s+\.pip-danmaku\s*\{[^}]*z-index:\s*1;[^}]*isolation:\s*isolate;[^}]*contain:\s*layout style paint;[^}]*transform:\s*translateZ\(0\);[^}]*backface-visibility:\s*hidden;/s)
  })
})
