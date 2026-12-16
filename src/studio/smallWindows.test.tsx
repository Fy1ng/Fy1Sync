/**
 * Interaction tests for the streamer camera overlay, the secondary preview (.pip),
 * and their non-conflicting coexistence with interactive scrolling danmaku.
 */

import { StrictMode, useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CameraStore, DEFAULT_CAMERA_WINDOW, type CameraConfig } from '../app/camera'
import type { DanmakuEvent } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { setCameraStoreForTests, useCamera } from '../app/useCamera'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { ChatMessage } from '../../server/danmaku/types'
import { primeMediaElement } from '../test/setup'
import { CameraButton } from './CameraButton'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider } from './danmakuActions'
import { DanmakuPanel } from './DanmakuPanel'
import { DanmakuStage } from './DanmakuStage'
import { computePreviewCanvasSize, loadPreviewWindow, PREVIEW_WINDOW_STORAGE_KEY, savePreviewWindow } from './PreviewPip'
import { Studio } from './Studio'
import { CameraOverlay } from '../ui/CameraOverlay'

const sessions: Session[] = []
const danmakuListeners = new Set<(event: DanmakuEvent) => void>()

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function mockRect(node: Element, rect: { left: number; top: number; width: number; height: number }): void {
  vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  } as DOMRect)
}

function installStageSize(width = 1000, height = 600): void {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('streams-primary') || this.classList.contains('danmaku-stage') || this.classList.contains('streams-stage')) {
        return width
      }
      return 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('streams-primary') || this.classList.contains('danmaku-stage') || this.classList.contains('streams-stage')) {
        return height
      }
      return 0
    },
  })
}

beforeEach(() => {
  localStorage.clear()
  danmakuListeners.clear()
  installStageSize(1000, 600)
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
      if (method === 'getStreamSessions') return { ok: true, value: { maxExtraStreams: 4, sessions: [] } }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, autoRecover: true }, sendContext: { room: null, accountId: null, canAttempt: false } } }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: (_room, listener) => {
      danmakuListeners.add(listener)
      return () => { danmakuListeners.delete(listener) }
    },
    subscribeEmbeddedLogin: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  setCameraStoreForTests(null)
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('camera overlay 8-way resize, menu controls, and danmaku coexistence', () => {
  const initialConfig: CameraConfig = {
    crop: { x: 0.05, y: 0.5, w: 0.2, h: 0.2 },
    window: { ...DEFAULT_CAMERA_WINDOW, x: 0.1, y: 0.1, width: 0.2 },
    enabled: true,
    updatedAt: 1,
  }

  function StageHarness({ onWindow }: { onWindow: (next: CameraConfig['window']) => void }) {
    const stageRef = useRef<HTMLDivElement | null>(null)
    const camera = useCamera()
    return (
      <div className="studio">
        <div className="streams-primary" ref={stageRef}>
          <DanmakuStage onReply={() => {}} />
          {camera.config && <CameraOverlay config={camera.config} onWindow={(w) => { camera.setWindow(w); onWindow(w) }} stageRef={stageRef} />}
        </div>
        <CameraButton camera={camera} onFrame={() => {}} stageRef={stageRef} />
        <DanmakuPanel onClose={() => {}} />
      </div>
    )
  }

  it('renders 8 directional handles without a close button, syncs layer switches, and resizes via handles and menu slider', async () => {
    const session = makeSession()
    const store = new CameraStore(null)
    store.set('douyu:6979222', initialConfig)
    setCameraStoreForTests(store)
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
      label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
    })
    primeMediaElement(session.engine.element('commentary'))
    session.flush()

    const updates: CameraConfig['window'][] = []
    const { container } = render(
      <SessionProvider session={session}>
        <ComposerProvider>
          <DanmakuActionsProvider onOpenRecords={() => {}}>
            <StageHarness onWindow={(w) => updates.push(w)} />
          </DanmakuActionsProvider>
        </ComposerProvider>
      </SessionProvider>,
    )

    const overlay = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('.camera-overlay')
      expect(node).not.toBeNull()
      return node!
    })

    // Default floats danmaku over the camera picture, with no close button on the overlay.
    expect(overlay).toHaveAttribute('data-below-danmaku', 'true')
    expect(within(overlay).queryByRole('button')).toBeNull()
    const handles = overlay.querySelectorAll('.camera-handle')
    expect(handles).toHaveLength(8)
    expect(overlay.querySelectorAll('.camera-resize')).toHaveLength(1)

    // Resize from top-left (nw) handle: right edge stays anchored while width grows.
    const nw = overlay.querySelector<HTMLElement>('.camera-handle-nw')!
    fireEvent.pointerDown(nw, { button: 0, pointerId: 1, clientX: 100, clientY: 60 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 40, clientY: 50 })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 50 })
    expect(updates.length).toBeGreaterThan(0)
    const afterNw = updates.at(-1)!
    expect(afterNw.width).toBeCloseTo(0.26, 2)
    expect(afterNw.x + afterNw.width).toBeCloseTo(0.3, 2)

    // Resize and toggle layer from the dock's 主播摄像头 menu.
    fireEvent.click(screen.getByRole('button', { name: '主播摄像头' }))
    const cameraMenu = screen.getByRole('dialog', { name: '主播摄像头' })
    const sizeSlider = within(cameraMenu).getByRole('slider', { name: '小窗大小' })
    fireEvent.change(sizeSlider, { target: { value: '35' } })
    expect(store.get('douyu:6979222')!.window.width).toBeCloseTo(0.35, 2)

    const menuSwitch = within(cameraMenu).getByRole('switch', { name: '摄像头置于弹幕上方' })
    expect(menuSwitch).not.toBeChecked()
    fireEvent.click(menuSwitch)
    await waitFor(() => expect(session.settings.danmaku.danmakuOverCamera).toBe(false))
    expect(overlay).not.toHaveAttribute('data-below-danmaku')
    expect(menuSwitch).toBeChecked()

    fireEvent.click(menuSwitch)
    await waitFor(() => expect(session.settings.danmaku.danmakuOverCamera).toBe(true))
    expect(overlay).toHaveAttribute('data-below-danmaku', 'true')

    const danmakuPanel = screen.getByRole('complementary', { name: '弹幕设置' })
    expect(within(danmakuPanel).queryByRole('switch', { name: /弹幕浮于|摄像头置于/ })).toBeNull()
  })

  it('lets pointer hover pause danmaku over the camera while press-and-drag hands off to move the camera', async () => {
    const session = makeSession()
    const store = new CameraStore(null)
    store.set('douyu:6979222', initialConfig)
    setCameraStoreForTests(store)
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
      label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
    })
    primeMediaElement(session.engine.element('commentary'))
    session.connectDanmaku('6979222')
    session.flush()

    const updates: CameraConfig['window'][] = []
    const { container } = render(
      <SessionProvider session={session}>
        <ComposerProvider>
          <DanmakuActionsProvider onOpenRecords={() => {}}>
            <StageHarness onWindow={(w) => updates.push(w)} />
          </DanmakuActionsProvider>
        </ComposerProvider>
      </SessionProvider>,
    )

    const primary = container.querySelector('.streams-primary')!
    const danmakuHost = container.querySelector('.danmaku-stage')!
    mockRect(primary, { left: 0, top: 0, width: 1000, height: 600 })
    mockRect(danmakuHost, { left: 0, top: 0, width: 1000, height: 600 })

    const overlay = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('.camera-overlay')
      expect(node).not.toBeNull()
      return node!
    })
    mockRect(overlay, { left: 100, top: 60, width: 200, height: 112 })

    // Inject a scrolling danmaku item through the preload boundary and simulate its rendered box over the camera.
    act(() => {
      const msg: ChatMessage = {
        id: 'dm-1', room: '6979222', username: '观众甲', text: '飘过小窗的弹幕',
        color: 0xffffff, level: 1, receivedAt: Date.now(), system: false,
      }
      for (const listener of danmakuListeners) {
        listener({ event: 'state', data: { room: '6979222', state: 'connected' } })
        listener({ event: 'danmaku', data: msg })
      }
    })
    const item = await waitFor(() => {
      const spawned = container.querySelector<HTMLElement>('.danmaku-item')
      expect(spawned).not.toBeNull()
      return spawned!
    })
    mockRect(item, { left: 120, top: 80, width: 140, height: 28 })

    // 1. Hovering the danmaku without dragging pauses it and opens its toolbar.
    fireEvent.pointerOver(item, { clientX: 160, clientY: 90, buttons: 0 })
    expect(screen.getByRole('toolbar', { name: '弹幕操作：飘过小窗的弹幕' })).toBeInTheDocument()
    expect(item).toHaveClass('is-held')

    // 2. Pressing and dragging right on that danmaku releases it, closes the menu, and moves the camera,
    // even when the camera overlay was previously focused and loses focus on pointerdown over the bullet.
    overlay.focus()
    fireEvent.pointerDown(item, { button: 0, pointerId: 7, clientX: 160, clientY: 90 })
    fireEvent.blur(overlay)
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 280, clientY: 150, buttons: 1 })
    expect(screen.queryByRole('toolbar', { name: '弹幕操作：飘过小窗的弹幕' })).toBeNull()
    expect(item).not.toHaveClass('is-held')

    // While dragging, crossing danmaku does not re-open the menu.
    fireEvent.pointerOver(item, { clientX: 280, clientY: 150, buttons: 1 })
    expect(screen.queryByRole('toolbar', { name: '弹幕操作：飘过小窗的弹幕' })).toBeNull()

    fireEvent.pointerUp(window, { pointerId: 7, clientX: 280, clientY: 150 })
    expect(updates.length).toBeGreaterThan(0)
    expect(updates.at(-1)!.x).toBeCloseTo(0.22, 2)
    expect(updates.at(-1)!.y).toBeCloseTo(0.2, 2)

    // 3. A pending danmaku pointer cannot clobber another pointer's active resize gesture.
    const widthBeforeResize = updates.at(-1)!.width
    const se = overlay.querySelector<HTMLElement>('.camera-handle-se')!
    fireEvent.pointerDown(item, { button: 0, pointerId: 21, clientX: 160, clientY: 90 })
    fireEvent.pointerDown(se, { button: 0, pointerId: 22, clientX: 300, clientY: 172 })
    fireEvent.pointerMove(window, { pointerId: 21, clientX: 220, clientY: 130, buttons: 1 })
    fireEvent.pointerMove(window, { pointerId: 22, clientX: 380, clientY: 200, buttons: 1 })
    fireEvent.pointerUp(window, { pointerId: 21, clientX: 220, clientY: 130 })
    fireEvent.pointerUp(window, { pointerId: 22, clientX: 380, clientY: 200 })
    expect(updates.at(-1)!.width).toBeGreaterThan(widthBeforeResize + 0.04)
  })

  it('keeps camera hover and dragging smooth when danmaku hoverPause is turned off', async () => {
    const session = makeSession()
    const store = new CameraStore(null)
    store.set('douyu:6979222', initialConfig)
    setCameraStoreForTests(store)
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
      label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
    })
    primeMediaElement(session.engine.element('commentary'))
    session.connectDanmaku('6979222')
    session.flush()

    const updates: CameraConfig['window'][] = []
    const { container } = render(
      <SessionProvider session={session}>
        <ComposerProvider>
          <DanmakuActionsProvider onOpenRecords={() => {}}>
            <StageHarness onWindow={(w) => updates.push(w)} />
          </DanmakuActionsProvider>
        </ComposerProvider>
      </SessionProvider>,
    )

    const primary = container.querySelector('.streams-primary')!
    const danmakuHost = container.querySelector('.danmaku-stage')!
    mockRect(primary, { left: 0, top: 0, width: 1000, height: 600 })
    mockRect(danmakuHost, { left: 0, top: 0, width: 1000, height: 600 })

    const overlay = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('.camera-overlay')
      expect(node).not.toBeNull()
      return node!
    })
    mockRect(overlay, { left: 100, top: 60, width: 200, height: 112 })
    expect(overlay).toHaveAttribute('data-below-danmaku', 'true')

    const danmakuPanel = screen.getByRole('complementary', { name: '弹幕设置' })
    fireEvent.click(within(danmakuPanel).getByRole('tab', { name: '更多' }))
    const hoverToggle = within(danmakuPanel).getByRole('switch', { name: /鼠标悬停暂停弹幕/ })
    fireEvent.click(hoverToggle)
    await waitFor(() => expect(session.settings.danmaku.hoverPause).toBe(false))
    expect(danmakuHost).toHaveAttribute('data-hover-pause', 'off')

    act(() => {
      const msg: ChatMessage = {
        id: 'dm-2', room: '6979222', username: '观众乙', text: '不暂停的弹幕',
        color: 0xffffff, level: 1, receivedAt: Date.now(), system: false,
      }
      for (const listener of danmakuListeners) {
        listener({ event: 'state', data: { room: '6979222', state: 'connected' } })
        listener({ event: 'danmaku', data: msg })
      }
    })
    const item = await waitFor(() => {
      const spawned = container.querySelector<HTMLElement>('.danmaku-item')
      expect(spawned).not.toBeNull()
      return spawned!
    })
    mockRect(item, { left: 120, top: 80, width: 140, height: 28 })

    // Hovering the danmaku neither holds it nor opens the menu.
    fireEvent.pointerOver(item, { clientX: 160, clientY: 90, buttons: 0 })
    expect(item).not.toHaveClass('is-held')
    expect(screen.queryByRole('toolbar')).toBeNull()

    // With pointer-events disabled on .danmaku-item, the camera body receives hover and drag directly.
    const body = overlay.querySelector<HTMLElement>('.camera-body')!
    fireEvent.pointerMove(body, { clientX: 160, clientY: 90, buttons: 0 })
    expect(overlay).toHaveAttribute('data-pointer-inside', 'true')
    fireEvent.pointerDown(body, { button: 0, pointerId: 9, clientX: 160, clientY: 90 })
    fireEvent.pointerMove(body, { pointerId: 9, clientX: 260, clientY: 150, buttons: 1 })
    fireEvent.pointerUp(body, { pointerId: 9, clientX: 260, clientY: 150 })
    expect(updates.length).toBeGreaterThan(0)
    expect(updates.at(-1)!.x).toBeCloseTo(0.2, 2)
    expect(updates.at(-1)!.y).toBeCloseTo(0.2, 2)
  })
})

describe('secondary preview (.pip) drag, 8-way resize, persistence, and concise hide controls', () => {
  it('swaps on click, drags and resizes in all directions without swapping, persists layout, and uses exact labels', async () => {
    const session = makeSession()
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, {
        kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test',
      })
      primeMediaElement(session.engine.element(role))
    }
    session.flush()

    const { container, unmount } = render(
      <SessionProvider session={session}>
        <Studio />
      </SessionProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))

    const primary = container.querySelector('.streams-primary')!
    const pip = container.querySelector<HTMLElement>('.pip')!
    mockRect(primary, { left: 0, top: 0, width: 1000, height: 600 })
    mockRect(pip, { left: 760, top: 380, width: 220, height: 124 })
    expect(pip.querySelectorAll('.pip-handle')).toHaveLength(8)

    // Tooltip on hide button is strictly "隐藏小画面" with no extra note.
    const hideBtn = screen.getByRole('button', { name: '隐藏小画面' })
    expect(hideBtn).toHaveAttribute('title', '隐藏小画面')
    expect(hideBtn.getAttribute('title')).not.toContain('声音')

    // Plain click swaps mainRole.
    fireEvent.click(screen.getByRole('button', { name: '将解说切换为主画面' }))
    await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))
    fireEvent.click(screen.getByRole('button', { name: '将画面切换为主画面' }))
    await waitFor(() => expect(session.snapshot.mainRole).toBe('official'))

    // Dragging .pip-swap moves .pip, saves to localStorage, and does NOT swap roles!
    const currentSwap = screen.getByRole('button', { name: '将解说切换为主画面' })
    fireEvent.pointerDown(currentSwap, { button: 0, pointerId: 3, clientX: 800, clientY: 420 })
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 300, clientY: 160 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 300, clientY: 160 })
    fireEvent.click(currentSwap)
    expect(session.snapshot.mainRole).toBe('official')

    const savedAfterMove = loadPreviewWindow()
    expect(savedAfterMove).not.toBeNull()
    expect(savedAfterMove!.x).toBeCloseTo(0.26, 2)

    // Resize from north-east (ne) handle and verify persistence across remount.
    const ne = container.querySelector<HTMLElement>('.pip-handle-ne')!
    fireEvent.pointerDown(ne, { button: 0, pointerId: 4, clientX: 480, clientY: 140 })
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 580, clientY: 100 })
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 580, clientY: 100 })

    const savedAfterResize = loadPreviewWindow()!
    expect(savedAfterResize.width).toBeGreaterThan(savedAfterMove!.width + 0.05)
    expect(localStorage.getItem(PREVIEW_WINDOW_STORAGE_KEY)).toBeTruthy()

    // SourcePanel offers concise "显示小画面" switch without "保留声音" subtext.
    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    const sourceDialog = screen.getByRole('dialog', { name: '解说片源' })
    const previewSwitch = within(sourceDialog).getByRole('switch', { name: '显示小画面' })
    expect(previewSwitch).toBeChecked()
    expect(sourceDialog.textContent).not.toContain('保留声音')
    fireEvent.click(previewSwitch)
    expect(container.querySelector('.pip')).toBeNull()
    fireEvent.click(previewSwitch)
    expect(container.querySelector('.pip')).not.toBeNull()

    // Resetting position from SourcePanel clears persisted placement and returns .pip to default CSS positioning.
    const resetBtn = within(sourceDialog).getByRole('button', { name: '重置位置' })
    expect(resetBtn).toBeEnabled()
    fireEvent.click(resetBtn)
    expect(localStorage.getItem(PREVIEW_WINDOW_STORAGE_KEY)).toBeNull()
    expect(container.querySelector<HTMLElement>('.pip')).not.toHaveAttribute('data-placed')
    expect(resetBtn).toBeDisabled()

    unmount()
  })

  it('rescues a persisted .pip trapped under the dock/topbar, prevents dragging into chrome, and supports reset after hiding', async () => {
    const callbacks: ResizeObserverCallback[] = []
    const OriginalResizeObserver = window.ResizeObserver
    window.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver

    let dockHeight = 140
    let topbarHeight = 78
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains('dock')) return dockHeight
        if (this.classList.contains('topbar')) return topbarHeight
        return 0
      },
    })

    try {
      // Simulate a legacy trapped placement persisted deep inside the bottom dock area.
      savePreviewWindow({ x: 0.72, y: 0.85, width: 0.24 })

      const session = makeSession()
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, {
          kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test',
        })
        primeMediaElement(session.engine.element(role))
      }
      session.flush()

      const { container, unmount } = render(
        <SessionProvider session={session}>
          <Studio />
        </SessionProvider>,
      )
      await new Promise((r) => setTimeout(r, 0))

      const pip = container.querySelector<HTMLElement>('.pip')!
      const topbar = container.querySelector<HTMLElement>('.topbar')!
      const dock = container.querySelector<HTMLElement>('.dock')!
      expect(topbar).not.toBeNull()
      expect(dock).not.toBeNull()

      // Rendered box must sit completely above the dock clearance (600 - (140 + 10) = 450px).
      const initialTop = Number.parseFloat(pip.style.top)
      const initialHeight = Number.parseFloat(pip.style.height)
      expect(initialTop + initialHeight).toBeLessThanOrEqual(450.5)
      expect(initialTop).toBeGreaterThanOrEqual(88 - 0.5)

      // Resizing from the south-east corner cannot grow into the dock clearance.
      const se = pip.querySelector<HTMLElement>('.pip-handle-se')!
      fireEvent.pointerDown(se, { button: 0, pointerId: 10, clientX: 960, clientY: 450 })
      fireEvent.pointerMove(window, { pointerId: 10, clientX: 990, clientY: 590 })
      fireEvent.pointerUp(window, { pointerId: 10, clientX: 990, clientY: 590 })
      const afterResizeTop = Number.parseFloat(pip.style.top)
      const afterResizeHeight = Number.parseFloat(pip.style.height)
      expect(afterResizeTop + afterResizeHeight).toBeLessThanOrEqual(450.5)

      // Dragging aggressively downward toward the bottom edge stays clamped above the dock.
      const swapBtn = screen.getByRole('button', { name: '将解说切换为主画面' })
      fireEvent.pointerDown(swapBtn, { button: 0, pointerId: 11, clientX: 800, clientY: 360 })
      fireEvent.pointerMove(window, { pointerId: 11, clientX: 800, clientY: 595 })
      fireEvent.pointerUp(window, { pointerId: 11, clientX: 800, clientY: 595 })
      const afterDownTop = Number.parseFloat(pip.style.top)
      const afterDownHeight = Number.parseFloat(pip.style.height)
      expect(afterDownTop + afterDownHeight).toBeLessThanOrEqual(450.5)
      const savedAfterDown = loadPreviewWindow()!
      expect(savedAfterDown.y * 600 + (savedAfterDown.width * 1000) / (16 / 9)).toBeLessThanOrEqual(450.5)

      // Dragging aggressively upward stays below the topbar clearance (78 + 10 = 88px).
      fireEvent.pointerDown(swapBtn, { button: 0, pointerId: 12, clientX: 800, clientY: 360 })
      fireEvent.pointerMove(window, { pointerId: 12, clientX: 800, clientY: 5 })
      fireEvent.pointerUp(window, { pointerId: 12, clientX: 800, clientY: 5 })
      expect(Number.parseFloat(pip.style.top)).toBeGreaterThanOrEqual(87.5)

      // Place near the bottom safe edge, then simulate the dock folding taller (140 -> 210px).
      fireEvent.pointerDown(swapBtn, { button: 0, pointerId: 13, clientX: 800, clientY: 120 })
      fireEvent.pointerMove(window, { pointerId: 13, clientX: 800, clientY: 560 })
      fireEvent.pointerUp(window, { pointerId: 13, clientX: 800, clientY: 560 })
      dockHeight = 210
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver)
      })
      const shiftedTop = Number.parseFloat(pip.style.top)
      const shiftedHeight = Number.parseFloat(pip.style.height)
      expect(shiftedTop + shiftedHeight).toBeLessThanOrEqual(600 - (210 + 10) + 0.5)

      // Hide button remains actionable, and "重置位置" in 解说片源 restores default placement & visibility.
      fireEvent.click(screen.getByRole('button', { name: '隐藏小画面' }))
      expect(container.querySelector('.pip')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
      const sourceDialog = screen.getByRole('dialog', { name: '解说片源' })
      fireEvent.click(within(sourceDialog).getByRole('button', { name: '重置位置' }))
      expect(localStorage.getItem(PREVIEW_WINDOW_STORAGE_KEY)).toBeNull()
      const restoredPip = container.querySelector<HTMLElement>('.pip')
      expect(restoredPip).not.toBeNull()
      expect(restoredPip).not.toHaveAttribute('data-placed')

      unmount()
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
      window.ResizeObserver = OriginalResizeObserver
    }
  })

  it('allows resetting camera overlay position from the 主播摄像头 menu', async () => {
    const session = makeSession()
    const store = new CameraStore(null)
    store.set('douyu:6979222', {
      crop: { x: 0.05, y: 0.5, w: 0.2, h: 0.2 },
      window: { ...DEFAULT_CAMERA_WINDOW, x: 0.72, y: 0.85, width: 0.36 },
      enabled: false,
      updatedAt: 1,
    })
    setCameraStoreForTests(store)
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
      label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
    })
    primeMediaElement(session.engine.element('commentary'))
    session.flush()

    const safeInsets = { top: 60, bottom: 110 }
    function CameraResetHarness() {
      const stageRef = useRef<HTMLDivElement | null>(null)
      const camera = useCamera()
      return (
        <div className="studio">
          <div className="streams-primary" ref={stageRef}>
            {camera.config && <CameraOverlay config={camera.config} onWindow={camera.setWindow} stageRef={stageRef} safeInsets={safeInsets} />}
          </div>
          <CameraButton camera={camera} onFrame={() => {}} stageRef={stageRef} safeInsets={safeInsets} />
        </div>
      )
    }

    const { container } = render(
      <SessionProvider session={session}>
        <CameraResetHarness />
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '主播摄像头' }))
    const cameraMenu = screen.getByRole('dialog', { name: '主播摄像头' })
    fireEvent.click(within(cameraMenu).getByRole('button', { name: '重置小窗位置' }))

    const resetConfig = store.get('douyu:6979222')!
    expect(resetConfig.enabled).toBe(true)
    expect(resetConfig.window.x).toBeCloseTo(DEFAULT_CAMERA_WINDOW.x, 3)
    expect(resetConfig.window.width).toBeCloseTo(DEFAULT_CAMERA_WINDOW.width, 3)
    expect(resetConfig.window.y * 600).toBeGreaterThanOrEqual(safeInsets.top - 0.5)
    expect(container.querySelector('.camera-overlay')).not.toBeNull()
  })
})

describe('CameraOverlay click-vs-drag quick-switch and official recovery lifecycle', () => {
  const initialConfig: CameraConfig = {
    crop: { x: 0.05, y: 0.5, w: 0.2, h: 0.2 },
    window: { ...DEFAULT_CAMERA_WINDOW, x: 0.1, y: 0.1, width: 0.2 },
    enabled: true,
    updatedAt: 1,
  }

  function setVideoReadyState(video: HTMLVideoElement, readyState: number, eventName: 'waiting' | 'playing'): void {
    Object.defineProperty(video, 'readyState', { configurable: true, value: readyState })
    video.dispatchEvent(new Event(eventName))
  }

  /** Advance fake timers while moving smoothly playing videos forward so Session.observePlayback does not flag a frozen-clock stall. */
  async function advanceSmoothPlayback(session: Session, totalMs: number, stepMs = 400): Promise<void> {
    let remaining = totalMs
    while (remaining > 0) {
      const chunk = Math.min(stepMs, remaining)
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        if (!video.paused && video.readyState >= 3) {
          primeMediaElement(video, { duration: 600, currentTime: video.currentTime + chunk / 1000 })
        }
      }
      await vi.advanceTimersByTimeAsync(chunk)
      remaining -= chunk
    }
  }

  it('distinguishes <4px click from >=4px drag, never triggers on resize handles or danmaku click, and supports keyboard Enter/Space without adding a nested button', async () => {
    const session = makeSession()
    const store = new CameraStore(null)
    store.set('douyu:6979222', initialConfig)
    setCameraStoreForTests(store)
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
      label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
    })
    primeMediaElement(session.engine.element('commentary'))
    session.flush()

    const onWindow = vi.fn()
    const onQuickSwitch = vi.fn()
    function QuickSwitchHarness() {
      const stageRef = useRef<HTMLDivElement | null>(null)
      const camera = useCamera()
      return (
        <div className="studio">
          <div className="streams-primary" ref={stageRef}>
            {camera.config && (
              <CameraOverlay
                config={camera.config}
                onWindow={(w) => { camera.setWindow(w); onWindow(w) }}
                stageRef={stageRef}
                onQuickSwitch={onQuickSwitch}
                quickSwitchHint="画面缓冲中 · 点击切到解说"
                quickSwitchAlert
              />
            )}
          </div>
        </div>
      )
    }

    const { container } = render(
      <SessionProvider session={session}>
        <QuickSwitchHarness />
      </SessionProvider>,
    )

    const overlay = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('.camera-overlay')
      expect(node).not.toBeNull()
      return node!
    })
    const body = overlay.querySelector<HTMLElement>('.camera-body')!

    // Preserves existing DOM invariant: zero nested buttons, all 8 resize handles intact.
    expect(within(overlay).queryByRole('button')).toBeNull()
    expect(overlay.querySelectorAll('.camera-handle')).toHaveLength(8)
    expect(overlay).toHaveAttribute('data-swappable', 'true')
    expect(overlay).toHaveAttribute('data-switch-alert', 'true')
    expect(within(overlay).getByText('画面缓冲中 · 点击切到解说')).toBeInTheDocument()

    // 1. Drag >= 4px moves the overlay and suppresses any trailing click.
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 150, clientY: 90 })
    fireEvent.pointerMove(body, { pointerId: 1, clientX: 210, clientY: 130 })
    fireEvent.pointerUp(body, { pointerId: 1, clientX: 210, clientY: 130 })
    fireEvent.click(body)
    expect(onWindow).toHaveBeenCalledTimes(1)
    expect(onQuickSwitch).not.toHaveBeenCalled()

    await new Promise((resolve) => setTimeout(resolve, 0))

    // 2. Small jitter (< 4px) followed by click invokes quick-switch without committing a move.
    fireEvent.pointerDown(body, { button: 0, pointerId: 2, clientX: 210, clientY: 130 })
    fireEvent.pointerMove(body, { pointerId: 2, clientX: 212, clientY: 131 })
    fireEvent.pointerUp(body, { pointerId: 2, clientX: 212, clientY: 131 })
    fireEvent.click(body)
    expect(onWindow).toHaveBeenCalledTimes(1)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)

    // 3. Resize handle drag never triggers quick-switch.
    const se = overlay.querySelector<HTMLElement>('.camera-handle-se')!
    fireEvent.pointerDown(se, { button: 0, pointerId: 3, clientX: 300, clientY: 200 })
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 340, clientY: 220 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 340, clientY: 220 })
    expect(onWindow).toHaveBeenCalledTimes(2)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)

    // 4. Multi-pointer isolation: a second pointer cannot hijack or terminate pointer 1's active drag,
    // and pointercancel explicitly suppresses any trailing click.
    fireEvent.pointerDown(body, { button: 0, pointerId: 10, clientX: 200, clientY: 120 })
    fireEvent.pointerMove(body, { pointerId: 10, clientX: 240, clientY: 140 })
    fireEvent.pointerDown(body, { button: 0, pointerId: 11, clientX: 210, clientY: 125 })
    fireEvent.pointerUp(body, { pointerId: 11, clientX: 210, clientY: 125 })
    fireEvent.click(body)
    expect(onWindow).toHaveBeenCalledTimes(2)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
    fireEvent.pointerUp(body, { pointerId: 10, clientX: 240, clientY: 140 })
    expect(onWindow).toHaveBeenCalledTimes(3)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 0))

    fireEvent.pointerDown(body, { button: 0, pointerId: 12, clientX: 240, clientY: 140 })
    fireEvent.pointerCancel(body, { pointerId: 12, clientX: 240, clientY: 140 })
    fireEvent.click(body)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 0))

    // 5. Keyboard Enter / Space on focused overlay triggers quick-switch (ignoring repeat) while arrow keys still nudge position.
    fireEvent.keyDown(overlay, { key: 'Enter', code: 'Enter' })
    fireEvent.keyDown(overlay, { key: ' ', code: 'Space' })
    fireEvent.keyDown(overlay, { key: ' ', code: 'Space', repeat: true })
    expect(onQuickSwitch).toHaveBeenCalledTimes(3)
    fireEvent.keyDown(overlay, { key: 'ArrowRight', code: 'ArrowRight' })
    expect(onWindow).toHaveBeenCalledTimes(4)
  })

  it('quick-switches from degraded official via CameraOverlay without remounting <video>, temporarily hides camera and reveals official status badge on PreviewPip, then returns on one-click', async () => {
    vi.useFakeTimers()
    try {
      const session = makeSession()
      const store = new CameraStore(null)
      store.set('douyu:6979222', initialConfig)
      setCameraStoreForTests(store)
      await session.loadSource('official', {
        kind: 'test', url: '/test-sources/official.mp4', input: 'official', label: '官方流', loop: true, viaProxy: false, platform: 'test',
      })
      await session.loadSource('commentary', {
        kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
        label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
      })
      const officialVideo = session.engine.element('official')
      const commentaryVideo = session.engine.element('commentary')
      primeMediaElement(officialVideo, { duration: 600, currentTime: 100 })
      primeMediaElement(commentaryVideo, { duration: 600, currentTime: 100 })
      await session.setPlaying(true)
      session.flush()

      const { container } = render(
        <StrictMode>
          <SessionProvider session={session}>
            <Studio />
          </SessionProvider>
        </StrictMode>,
      )
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })

      // Hide ordinary commentary PreviewPip (typical daily viewing: only CameraOverlay visible).
      fireEvent.click(screen.getByRole('button', { name: '隐藏小画面' }))
      expect(container.querySelector('.pip')).toBeNull()
      expect(container.querySelector('.camera-overlay')).not.toBeNull()

      // Instrument video.remove and engine.mount to prove neither `<video>` is ever disconnected during swap/return!
      const officialRemoveSpy = vi.spyOn(officialVideo, 'remove')
      const commentaryRemoveSpy = vi.spyOn(commentaryVideo, 'remove')
      const mountSpy = vi.spyOn(session.engine, 'mount')

      // Official enters buffering while playing -> CameraOverlay shows alert highlight + hint.
      await act(async () => {
        setVideoReadyState(officialVideo, 2, 'waiting')
        await vi.advanceTimersByTimeAsync(10)
      })
      const overlay = container.querySelector<HTMLElement>('.camera-overlay')!
      expect(overlay).toHaveAttribute('data-switch-alert', 'true')
      expect(within(overlay).getByText('画面缓冲中 · 点击切到解说')).toBeInTheDocument()

      // Click CameraOverlay -> commentary takes main stage, <video> nodes stay continuously connected (0 remove() calls!),
      // CameraOverlay temporarily hides without mutating persisted config, and PreviewPip reveals official badge!
      fireEvent.click(overlay.querySelector<HTMLElement>('.camera-body')!)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })

      expect(session.snapshot.mainRole).toBe('commentary')
      expect(officialRemoveSpy).not.toHaveBeenCalled()
      expect(commentaryRemoveSpy).not.toHaveBeenCalled()
      expect(mountSpy.mock.calls.filter(([, node]) => node === null)).toEqual([])
      expect(officialVideo.isConnected).toBe(true)
      expect(commentaryVideo.isConnected).toBe(true)
      expect(container.querySelector('.theater-main video')).toBe(commentaryVideo)
      expect(container.querySelector('.pip video')).toBe(officialVideo)
      expect(container.querySelector('.camera-overlay')).toBeNull()
      expect(store.get('douyu:6979222')?.enabled).toBe(true)
      const pip = container.querySelector<HTMLElement>('.pip')!
      expect(pip).toHaveAttribute('data-status-tone', 'warn')
      expect(within(pip).getByText('官方画面缓冲中')).toBeInTheDocument()

      // Official recovers smoothly -> after stability window, badge turns ready and one-click return prompt appears.
      await act(async () => {
        setVideoReadyState(officialVideo, 4, 'playing')
        await advanceSmoothPlayback(session, 1600)
      })
      expect(pip).toHaveAttribute('data-status-tone', 'ready')
      expect(within(pip).getByText('官方已恢复 · 点击切回')).toBeInTheDocument()
      const banner = screen.getByRole('status', { name: '官方画面恢复提示' })
      expect(banner).toHaveTextContent('官方画面已恢复流畅')

      // With autoSyncEnabled off, it does not auto-steal the screen; clicking 切回官方画面 restores everything with 0 disconnects.
      await act(async () => { await advanceSmoothPlayback(session, 3000) })
      expect(session.snapshot.mainRole).toBe('commentary')

      fireEvent.click(within(screen.getByRole('status', { name: '官方画面恢复提示' })).getByRole('button', { name: '切回官方画面' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('official')
      expect(officialRemoveSpy).not.toHaveBeenCalled()
      expect(commentaryRemoveSpy).not.toHaveBeenCalled()
      expect(mountSpy.mock.calls.filter(([, node]) => node === null)).toEqual([])
      expect(container.querySelector('.theater-main video')).toBe(officialVideo)
      expect(container.querySelector('.camera-overlay')).not.toBeNull()
      expect(container.querySelector('.pip')).toBeNull()

      // Default-visible PreviewPip can also be closed during quick-switch and restores its visible preference on return.
      fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
      fireEvent.click(within(screen.getByRole('dialog', { name: '解说片源' })).getByRole('switch', { name: '显示小画面' }))
      fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
      expect(container.querySelector('.pip')).not.toBeNull()
      fireEvent.click(container.querySelector<HTMLElement>('.camera-overlay .camera-body')!)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('commentary')
      expect(container.querySelector('.pip')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '隐藏小画面' }))
      expect(container.querySelector('.pip')).toBeNull()
      expect(officialRemoveSpy).not.toHaveBeenCalled()
      expect(commentaryRemoveSpy).not.toHaveBeenCalled()
      await act(async () => {
        session.setMainRole('official')
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(container.querySelector('.pip')).not.toBeNull()

      // Holding a repeatable shortcut key (e.g. Space rebound to seekBack) on focused CameraOverlay
      // quick-switches once and suppresses subsequent repeat events until keyup.
      const seekSpy = vi.spyOn(session, 'seekLinkedPlayback').mockResolvedValue(true)
      await act(async () => {
        session.updateSettings({ shortcuts: { seekBack: ['Space'] } })
        await vi.advanceTimersByTimeAsync(10)
      })
      const refocusedOverlay = container.querySelector<HTMLElement>('.camera-overlay')!
      refocusedOverlay.focus()
      fireEvent.keyDown(refocusedOverlay, { key: ' ', code: 'Space' })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('commentary')
      fireEvent.keyDown(window, { key: ' ', code: 'Space', repeat: true })
      fireEvent.keyDown(window, { key: ' ', code: 'Space', repeat: true })
      expect(seekSpy).not.toHaveBeenCalled()
      fireEvent.keyUp(window, { key: ' ', code: 'Space' })
      fireEvent.keyDown(window, { key: ' ', code: 'Space' })
      expect(seekSpy).toHaveBeenCalledExactlyOnceWith(-5)
    } finally {
      vi.useRealTimers()
    }
  })

  it('auto-returns when opted into auto-sync recovery, and cancels immediately on manual pause, seek, source change, or auth revocation', async () => {
    vi.useFakeTimers()
    try {
      const setupDegradedQuickSwitch = async () => {
        cleanup()
        const session = makeSession()
        const store = new CameraStore(null)
        store.set('douyu:6979222', initialConfig)
        setCameraStoreForTests(store)
        await session.loadSource('official', {
          kind: 'test', url: '/test-sources/official.mp4', input: 'official', label: '官方流', loop: true, viaProxy: false, platform: 'test',
        })
        await session.loadSource('commentary', {
          kind: 'test', url: '/test-sources/commentary.mp4', input: '6979222', sourceRoom: '6979222',
          label: '斗鱼 6979222', loop: true, viaProxy: false, platform: 'douyu',
        })
        const officialVideo = session.engine.element('official')
        const commentaryVideo = session.engine.element('commentary')
        primeMediaElement(officialVideo, { duration: 600, currentTime: 100 })
        primeMediaElement(commentaryVideo, { duration: 600, currentTime: 100 })
        session.setAutoSyncEnabled(true)
        await session.setPlaying(true)
        session.flush()

        const view = render(
          <SessionProvider session={session}>
            <Studio />
          </SessionProvider>,
        )
        await act(async () => {
          setVideoReadyState(officialVideo, 2, 'waiting')
          await vi.advanceTimersByTimeAsync(10)
        })
        const body = view.container.querySelector<HTMLElement>('.camera-overlay .camera-body')!
        fireEvent.click(body)
        await act(async () => { await vi.advanceTimersByTimeAsync(10) })
        expect(session.snapshot.mainRole).toBe('commentary')
        return { session, officialVideo, view }
      }

      // 1. Untouched opted-in viewer smoothly auto-returns after stability (1.5s) + grace delay (2s).
      {
        const { session, officialVideo } = await setupDegradedQuickSwitch()
        await act(async () => {
          setVideoReadyState(officialVideo, 4, 'playing')
          await advanceSmoothPlayback(session, 1600)
        })
        expect(screen.getByRole('status', { name: '官方画面恢复提示' })).toHaveTextContent('官方画面已恢复流畅，即将自动切回')
        expect(session.snapshot.mainRole).toBe('commentary')
        await act(async () => { await advanceSmoothPlayback(session, 2100) })
        expect(session.snapshot.mainRole).toBe('official')
      }

      // 2. Manual pause cancels auto-return completely.
      {
        const { session, officialVideo } = await setupDegradedQuickSwitch()
        await act(async () => {
          await session.setPlaying(false)
          setVideoReadyState(officialVideo, 4, 'playing')
          await advanceSmoothPlayback(session, 5000)
        })
        expect(session.snapshot.mainRole).toBe('commentary')
        expect(screen.queryByRole('status', { name: '官方画面恢复提示' })).toBeNull()
      }

      // 3. Manual seek/timeline drag cancels auto-return completely.
      {
        const { session, officialVideo } = await setupDegradedQuickSwitch()
        await act(async () => {
          await session.seekPlaybackTo('commentary', 80)
          setVideoReadyState(officialVideo, 4, 'playing')
          await advanceSmoothPlayback(session, 5000)
        })
        expect(session.snapshot.mainRole).toBe('commentary')
        expect(screen.queryByRole('status', { name: '官方画面恢复提示' })).toBeNull()
      }

      // 4. Manual source change cancels auto-return completely.
      {
        const { session, officialVideo } = await setupDegradedQuickSwitch()
        await act(async () => {
          await session.loadSource('official', {
            kind: 'test', url: '/test-sources/official-2.mp4', input: 'official-2', label: '官方备用', loop: true, viaProxy: false, platform: 'test',
          })
          primeMediaElement(officialVideo, { duration: 600, currentTime: 100 })
          setVideoReadyState(officialVideo, 4, 'playing')
          await advanceSmoothPlayback(session, 5000)
        })
        expect(session.snapshot.mainRole).toBe('commentary')
        expect(screen.queryByRole('status', { name: '官方画面恢复提示' })).toBeNull()
      }

      // 5. Revoking auto-sync authorization cancels auto-return completely.
      {
        const { session, officialVideo } = await setupDegradedQuickSwitch()
        await act(async () => {
          session.cancelAutoSync()
          setVideoReadyState(officialVideo, 4, 'playing')
          await advanceSmoothPlayback(session, 5000)
        })
        expect(session.snapshot.mainRole).toBe('commentary')
        expect(screen.queryByRole('status', { name: '官方画面恢复提示' })).toBeNull()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Windows PreviewPip 2D canvas mirror lifecycle', () => {
  it('computes preview backing store sizes capped to DPR <= 2, source dimensions, and fallback <= 640px', () => {
    expect(computePreviewCanvasSize(1920, 1080, 240, 135, 1)).toEqual({ width: 240, height: 135 })
    expect(computePreviewCanvasSize(1920, 1080, 240, 135, 3)).toEqual({ width: 480, height: 270 })
    expect(computePreviewCanvasSize(320, 180, 300, 169, 2)).toEqual({ width: 320, height: 180 })
    expect(computePreviewCanvasSize(1920, 1080, 0, 0, 2)).toEqual({ width: 640, height: 360 })
    expect(computePreviewCanvasSize(720, 1280, 0, 0, 2)).toEqual({ width: 360, height: 640 })
  })

  it('keeps parked video off .pip-mount under StrictMode, avoids rAF spin during healthy rVFC, recovers on stall, clears on emptied, and redraws on paused seek and role swap', async () => {
    vi.useFakeTimers()
    const drawImage = vi.fn()
    const fillRect = vi.fn()
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage, fillRect, fillStyle: '#000' } as unknown as CanvasRenderingContext2D)
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelRafSpy = vi.fn()
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy)
    vi.stubGlobal('streamSyncer', { ...window.streamSyncer, platform: 'win32' })

    try {
      const session = makeSession()
      for (const role of ['official', 'commentary'] as const) {
        await session.loadSource(role, {
          kind: 'test', url: `/test-sources/${role}.mp4`, input: role, label: role, loop: true, viaProxy: false, platform: 'test',
        })
        const video = session.engine.element(role)
        primeMediaElement(video, { duration: 120, currentTime: 10 })
        Object.defineProperties(video, {
          videoWidth: { configurable: true, value: 1920 },
          videoHeight: { configurable: true, value: 1080 },
          paused: { configurable: true, value: false },
        })
      }
      const commentary = session.engine.element('commentary')
      const official = session.engine.element('official')
      let commentaryRvfcCb: ((now: number, metadata: VideoFrameCallbackMetadata) => void) | null = null
      let nextRvfcId = 1
      const commentaryRvfcSpy = vi.fn((cb: (now: number, metadata: VideoFrameCallbackMetadata) => void) => {
        commentaryRvfcCb = cb
        return nextRvfcId++
      })
      const commentaryCancelRvfcSpy = vi.fn()
      Object.defineProperty(commentary, 'requestVideoFrameCallback', { configurable: true, value: commentaryRvfcSpy })
      Object.defineProperty(commentary, 'cancelVideoFrameCallback', { configurable: true, value: commentaryCancelRvfcSpy })
      Object.defineProperty(official, 'requestVideoFrameCallback', { configurable: true, value: vi.fn(() => nextRvfcId++) })
      Object.defineProperty(official, 'cancelVideoFrameCallback', { configurable: true, value: vi.fn() })
      session.flush()

      const { container, unmount } = render(
        <StrictMode>
          <SessionProvider session={session}>
            <Studio />
          </SessionProvider>
        </StrictMode>,
      )

      const canvas = container.querySelector<HTMLCanvasElement>('.pip-mount canvas.media-element.pip-preview-canvas')!
      expect(canvas).not.toBeNull()
      expect(canvas).toHaveAttribute('data-role', 'commentary')
      expect(container.querySelector('.pip-mount video')).toBeNull()
      expect(commentary.parentElement?.classList.contains('pip-parked')).toBe(true)
      expect(commentary.parentElement?.classList.contains('is-live')).toBe(false)
      expect(drawImage).toHaveBeenCalledWith(commentary, 0, 0, 640, 360)

      // Healthy rVFC draws frames without spinning rAF at all.
      const rafBeforeHealthy = rafSpy.mock.calls.length
      drawImage.mockClear()
      for (let i = 1; i <= 4; i += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(16) })
        act(() => {
          commentaryRvfcCb?.(performance.now(), { mediaTime: 10 + i / 60, presentedFrames: i } as VideoFrameCallbackMetadata)
        })
      }
      expect(drawImage).toHaveBeenCalledTimes(4)
      expect(rafSpy.mock.calls.length).toBe(rafBeforeHealthy)

      // If rVFC stalls for >= 200ms while playing, stale watchdog re-arms rVFC and activates rAF fallback.
      const rvfcBeforeStall = commentaryRvfcSpy.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(210) })
      expect(commentaryRvfcSpy.mock.calls.length).toBeGreaterThan(rvfcBeforeStall)
      expect(rafSpy.mock.calls.length).toBeGreaterThan(rafBeforeHealthy)

      // Once rVFC resumes, pending rAF fallback is cancelled immediately.
      const cancelBeforeRecover = cancelRafSpy.mock.calls.length
      act(() => {
        commentaryRvfcCb?.(performance.now(), { mediaTime: 11, presentedFrames: 5 } as VideoFrameCallbackMetadata)
      })
      expect(cancelRafSpy.mock.calls.length).toBeGreaterThan(cancelBeforeRecover)

      // Paused `seeked` event still triggers an immediate redraw.
      Object.defineProperty(commentary, 'paused', { configurable: true, value: true })
      act(() => { commentary.dispatchEvent(new Event('pause')) })
      drawImage.mockClear()
      act(() => { commentary.dispatchEvent(new Event('seeked')) })
      expect(drawImage).toHaveBeenCalledTimes(1)

      // Quick pause -> resume (< 200ms after a healthy rVFC) still re-arms the stale watchdog so
      // a stalled rVFC after resume recovers via reregister + rAF fallback instead of freezing.
      Object.defineProperty(commentary, 'paused', { configurable: true, value: false })
      act(() => { commentary.dispatchEvent(new Event('playing')) })
      act(() => {
        commentaryRvfcCb?.(performance.now(), { mediaTime: 12, presentedFrames: 6 } as VideoFrameCallbackMetadata)
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
      Object.defineProperty(commentary, 'paused', { configurable: true, value: true })
      act(() => { commentary.dispatchEvent(new Event('pause')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(80) })
      Object.defineProperty(commentary, 'paused', { configurable: true, value: false })
      const rvfcBeforeQuickResume = commentaryRvfcSpy.mock.calls.length
      const rafBeforeQuickResume = rafSpy.mock.calls.length
      act(() => { commentary.dispatchEvent(new Event('playing')) })
      drawImage.mockClear()
      Object.defineProperty(commentary, 'currentTime', { configurable: true, value: 13 })
      await act(async () => { await vi.advanceTimersByTimeAsync(210) })
      expect(commentaryRvfcSpy.mock.calls.length).toBeGreaterThan(rvfcBeforeQuickResume)
      expect(rafSpy.mock.calls.length).toBeGreaterThan(rafBeforeQuickResume)
      expect(drawImage).toHaveBeenCalledWith(commentary, 0, 0, 640, 360)

      // `emptied` clears the preview canvas to black and cancels pending rVFC.
      fillRect.mockClear()
      const cancelRvfcBeforeEmptied = commentaryCancelRvfcSpy.mock.calls.length
      act(() => { commentary.dispatchEvent(new Event('emptied')) })
      expect(fillRect).toHaveBeenCalledWith(0, 0, 16, 9)
      expect(commentaryCancelRvfcSpy.mock.calls.length).toBeGreaterThan(cancelRvfcBeforeEmptied)

      // Role swap switches the canvas synchronously to official without detaching either `<video>`.
      drawImage.mockClear()
      fireEvent.click(screen.getByRole('button', { name: '将解说切换为主画面' }))
      act(() => { session.flush() })
      expect(session.snapshot.mainRole).toBe('commentary')
      expect(container.querySelector('.pip-mount canvas.media-element')).toHaveAttribute('data-role', 'official')
      expect(official.isConnected).toBe(true)
      expect(commentary.isConnected).toBe(true)
      expect(official.parentElement?.classList.contains('pip-parked')).toBe(true)
      expect(drawImage).toHaveBeenCalledWith(official, 0, 0, 640, 360)

      // Unmount releases canvas backing store before restoring globals/timers.
      unmount()
      expect(canvas.width).toBe(0)
      expect(canvas.height).toBe(0)
    } finally {
      cleanup()
      ctxSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})
