/**
 * Tests for popping out the synchronized secondary preview into an independent window
 * (e.g., to drag onto a second monitor for dual-stream alignment verification), including
 * S5 single-mount video continuity, quick-switch state machine coordination, always-visible
 * off-toolbar status badges, split `/player` window mode, and linked keyboard shortcuts.
 */

import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CameraStore, DEFAULT_CAMERA_WINDOW } from '../app/camera'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { setCameraStoreForTests } from '../app/useCamera'
import type { StreamSyncerBridge, WindowState } from '../../electron/contracts'
import type { FeatureEvent } from '../../electron/featureContracts'
import type { WindowMode } from '../../electron/workspaceContracts'
import { primeMediaElement } from '../test/setup'
import { loadPreviewWindow, PREVIEW_WINDOW_STORAGE_KEY, savePreviewWindow } from './PreviewPip'
import { computePopoutCanvasSize, SECONDARY_POPOUT_FRAME, SECONDARY_POPOUT_PATH, SECONDARY_POPOUT_READY_EVENT, SECONDARY_POPOUT_ROOT_ID, useSecondaryPopout } from './SecondaryPopout'
import { Studio } from './Studio'

const sessions: Session[] = []

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

interface FakePopoutWindow {
  window: Window
  document: Document
  focus: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  triggerUserClose: () => void
  simulateSameRouteReload: () => Document
  drawImageSpy: ReturnType<typeof vi.fn>
  cancelRafSpy: ReturnType<typeof vi.fn>
  flushRaf: () => void
  listenerCount: (type: string) => number
  getCanvas: () => HTMLCanvasElement | null
}

function createFakePopoutWindow(options: { asyncCommit?: boolean; hasFocus?: boolean } = {}): FakePopoutWindow & { commitNavigation: () => void } {
  const buildChildDocument = (): Document => {
    const doc = document.implementation.createHTMLDocument('Fy1Sync - 副画面')
    const bootstrapRoot = doc.createElement('div')
    bootstrapRoot.id = 'root'
    doc.body.appendChild(bootstrapRoot)
    Object.defineProperty(doc, 'defaultView', { configurable: true, value: window })
    doc.hasFocus = () => options.hasFocus ?? true
    const originalCreateElement = doc.createElement.bind(doc)
    doc.createElement = ((tagName: string, createOptions?: ElementCreationOptions) => {
      const el = originalCreateElement(tagName, createOptions)
      if (tagName.toLowerCase() === 'canvas') {
        lastCanvas = el as HTMLCanvasElement
        ;(el as HTMLCanvasElement).getContext = (() => ({
          drawImage: drawImageSpy,
          fillRect: fillRectSpy,
          fillStyle: '#000',
        })) as unknown as HTMLCanvasElement['getContext']
      }
      return el
    }) as Document['createElement']
    return doc
  }

  let closed = false
  let pathname = options.asyncCommit ? 'blank' : SECONDARY_POPOUT_PATH
  let href = options.asyncCommit ? 'about:blank' : `app://app${SECONDARY_POPOUT_PATH}`
  const listeners = new Map<string, Set<EventListener>>()
  const drawImageSpy = vi.fn()
  const fillRectSpy = vi.fn()
  let lastCanvas: HTMLCanvasElement | null = null
  let childDoc: Document = buildChildDocument()
  let rafSeq = 0
  const rafQueue = new Map<number, FrameRequestCallback>()

  const dispatch = (type: string): void => {
    for (const listener of [...(listeners.get(type) ?? [])]) {
      listener(new Event(type))
    }
  }

  const focus = vi.fn()
  const close = vi.fn(() => {
    if (closed) return
    closed = true
    dispatch('beforeunload')
    dispatch('unload')
  })

  const cancelRafSpy = vi.fn((id: number) => { rafQueue.delete(id) })
  const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = ++rafSeq
    rafQueue.set(id, cb)
    return id
  })

  const fakeWin = {
    get document() { return childDoc },
    location: {
      get pathname() { return pathname },
      get href() { return href },
    },
    get closed() { return closed },
    focus,
    close,
    addEventListener: (type: string, listener: EventListener) => {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(listener)
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent: (event: Event) => {
      for (const listener of [...(listeners.get(event.type) ?? [])]) {
        listener(event)
      }
      return !event.defaultPrevented
    },
    requestAnimationFrame,
    cancelAnimationFrame: cancelRafSpy,
  } as unknown as Window

  return {
    window: fakeWin,
    get document() { return childDoc },
    focus,
    close,
    drawImageSpy,
    cancelRafSpy,
    flushRaf: () => {
      const pending = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of pending) cb(performance.now())
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    getCanvas: () => lastCanvas,
    commitNavigation: () => {
      pathname = SECONDARY_POPOUT_PATH
      href = `app://app${SECONDARY_POPOUT_PATH}`
      window.dispatchEvent(new Event(SECONDARY_POPOUT_READY_EVENT))
    },
    simulateSameRouteReload: () => {
      dispatch('pagehide')
      dispatch('unload')
      childDoc = buildChildDocument()
      pathname = SECONDARY_POPOUT_PATH
      href = `app://app${SECONDARY_POPOUT_PATH}`
      window.dispatchEvent(new Event(SECONDARY_POPOUT_READY_EVENT))
      return childDoc
    },
    triggerUserClose: () => {
      closed = true
      dispatch('beforeunload')
      dispatch('unload')
    },
  }
}

function setVideoReadyState(video: HTMLVideoElement, readyState: number, eventName: 'waiting' | 'playing'): void {
  Object.defineProperty(video, 'readyState', { configurable: true, value: readyState })
  video.dispatchEvent(new Event(eventName))
}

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
  installStageSize(1000, 600)
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
      if (method === 'getStreamSessions') return { ok: true, value: { maxExtraStreams: 4, sessions: [] } }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } }
      if (method === 'reportPlayerReady') return { ok: true, value: [] }
      if (method === 'reportPlayerWorkspace') return { ok: true, value: {} }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: () => () => {},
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

async function mountDualSources(options: { strict?: boolean; windowMode?: WindowMode; playing?: boolean } = {}) {
  const session = makeSession()
  for (const role of ['official', 'commentary'] as const) {
    await session.loadSource(role, {
      kind: 'test',
      url: `/test-sources/${role}.mp4`,
      input: role === 'commentary' ? '6979222' : role,
      sourceRoom: role === 'commentary' ? '6979222' : undefined,
      label: role === 'official' ? '官方流' : '解说流',
      loop: true,
      viaProxy: false,
      platform: role === 'commentary' ? 'douyu' : 'test',
    })
    const video = session.engine.element(role)
    primeMediaElement(video, { duration: 600, currentTime: 100 })
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 720 })
  }
  if (options.playing) await session.setPlaying(true)
  session.flush()
  const tree = (
    <SessionProvider session={session}>
      <Studio windowMode={options.windowMode} />
    </SessionProvider>
  )
  const rendered = render(options.strict ? <StrictMode>{tree}</StrictMode> : tree)
  return { session, ...rendered }
}

describe('secondary preview popout window', () => {
  it('pops out from PreviewPip without taking audio, hides #root so portal fills viewport, mirrors video, swaps roles, and docks back cleanly', async () => {
    const fakePopout = createFakePopoutWindow()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { session, container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    // Commentary audio stays active in main session before and after popping out.
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(session.engine.element('official').muted).toBe(true)

    const popoutButton = screen.getByRole('button', { name: '弹出到独立窗口' })
    expect(popoutButton).toHaveAttribute('title', '弹出到独立窗口（可拖至副屏）')
    fireEvent.click(popoutButton)

    expect(openSpy).toHaveBeenCalledWith(
      SECONDARY_POPOUT_PATH,
      SECONDARY_POPOUT_FRAME,
      expect.stringContaining('resizable=yes'),
    )

    // Injected CSS must neutralize index.html's #root height:100% and pin the portal mount full-bleed.
    const injectedCss = fakePopout.document.getElementById('secondary-popout-style')?.textContent ?? ''
    expect(injectedCss).toContain('#root {\n    display: none;\n  }')
    expect(injectedCss).toContain(`#${SECONDARY_POPOUT_ROOT_ID} {`)
    expect(injectedCss).toContain('position: fixed;')

    // In-stage .pip hides while the secondary <video> stays mounted in the persistent live-painted parked host.
    expect(container.querySelector('.pip')).toBeNull()
    const parked = container.querySelector('.pip-parked.is-live')
    expect(parked).not.toBeNull()
    expect(parked?.contains(session.engine.element('commentary'))).toBe(true)

    // Topbar shows quick dock-back button and MUST NOT render a dead "显示小画面" button while popped out.
    const topbarDockBtn = screen.getByRole('button', { name: '收回独立小画面' })
    expect(topbarDockBtn).toBeVisible()
    expect(screen.queryByRole('button', { name: '显示小画面' })).toBeNull()

    // Audio ownership is untouched (unlike Enhanced PiP).
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(session.engine.element('official').muted).toBe(true)

    // Popout renders the mirrored canvas with exact role badge and controls.
    const popoutScope = within(fakePopout.document.body)
    expect(popoutScope.getByText('解说')).toBeInTheDocument()
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(
      session.engine.element('commentary'),
      0,
      0,
      1280,
      720,
    )

    // Swapping from inside the popout swaps main/secondary roles and seamlessly mirrors the other stream.
    fakePopout.drawImageSpy.mockClear()
    fireEvent.click(popoutScope.getByRole('button', { name: '将解说切换为主画面' }))
    await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))
    await waitFor(() => expect(popoutScope.getByText('画面')).toBeInTheDocument())
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(
      session.engine.element('official'),
      0,
      0,
      1280,
      720,
    )

    // Swapping via the topbar fused swap button keeps the topbar dock-back button active and clicking it docks cleanly.
    fireEvent.click(screen.getByRole('button', { name: '切换主副画面' }))
    await waitFor(() => expect(session.snapshot.mainRole).toBe('official'))
    await waitFor(() => expect(popoutScope.getByText('解说')).toBeInTheDocument())
    const dockBackAfterSwap = screen.getByRole('button', { name: '收回独立小画面' })
    expect(dockBackAfterSwap).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '切换主副画面' }))
    await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))

    // Clicking 收回独立小画面 right beside the fused capsule closes the popout, releases resources, and restores PreviewPip.
    const mirroredCanvas = fakePopout.getCanvas()!
    fireEvent.click(screen.getByRole('button', { name: '收回独立小画面' }))
    expect(fakePopout.close).toHaveBeenCalledOnce()
    await waitFor(() => expect(container.querySelector('.pip')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '收回独立小画面' })).toBeNull()
    expect(fakePopout.cancelRafSpy).toHaveBeenCalled()
    expect(mirroredCanvas.width).toBe(0)
    expect(mirroredCanvas.height).toBe(0)
    expect(fakePopout.listenerCount('beforeunload')).toBe(0)
    expect(fakePopout.listenerCount('unload')).toBe(0)
    expect(fakePopout.listenerCount('keydown')).toBe(0)

    unmount()
  })

  it('preserves S5 single-mount zero-remove continuity under StrictMode, shows always-visible quick-switch badge off-toolbar without hover/focus, and clears quick-switch via unified swap', async () => {
    vi.useFakeTimers()
    try {
      const store = new CameraStore(null)
      store.set('douyu:6979222', {
        crop: { x: 0.05, y: 0.5, w: 0.2, h: 0.2 },
        window: { ...DEFAULT_CAMERA_WINDOW, x: 0.1, y: 0.1, width: 0.2 },
        enabled: true,
        updatedAt: 1,
      })
      setCameraStoreForTests(store)

      const firstPopout = createFakePopoutWindow({ hasFocus: false })
      const secondPopout = createFakePopoutWindow({ hasFocus: false })
      const openSpy = vi.spyOn(window, 'open')
        .mockReturnValueOnce(firstPopout.window)
        .mockReturnValueOnce(secondPopout.window)

      // Phase 1: Complete initial StrictMode mount replay and verify connected videos + persistent `.pip-parked`.
      const { session, container, unmount } = await mountDualSources({ strict: true, playing: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })

      const officialVideo = session.engine.element('official')
      const commentaryVideo = session.engine.element('commentary')
      const parkedNode = container.querySelector<HTMLElement>('.pip-parked')!
      expect(parkedNode).not.toBeNull()
      expect(parkedNode).not.toHaveClass('is-live')
      expect(officialVideo.isConnected).toBe(true)
      expect(commentaryVideo.isConnected).toBe(true)
      expect(container.querySelector('.theater-main video')).toBe(officialVideo)
      expect(container.querySelector('.pip video')).toBe(commentaryVideo)
      expect(container.querySelector('.camera-overlay')).not.toBeNull()

      // Phase 2: Instrument spies AFTER initial StrictMode replay; assert ZERO `remove()` and ZERO `mount(role, null)` across all interactions.
      const officialRemoveSpy = vi.spyOn(officialVideo, 'remove')
      const commentaryRemoveSpy = vi.spyOn(commentaryVideo, 'remove')
      const mountSpy = vi.spyOn(session.engine, 'mount')

      // 2a. Open popout while mainRole === 'official'.
      fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(container.querySelector('.pip')).toBeNull()
      expect(container.querySelector('.pip-parked')).toBe(parkedNode)
      expect(parkedNode).toHaveClass('is-live')
      expect(parkedNode.contains(commentaryVideo)).toBe(true)

      // 2b. Swap inside popout -> mainRole becomes 'commentary', CameraOverlay hides per Studio rules.
      const popoutScope = within(firstPopout.document.body)
      fireEvent.click(popoutScope.getByRole('button', { name: '将解说切换为主画面' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('commentary')
      expect(container.querySelector('.camera-overlay')).toBeNull()
      expect(container.querySelector('.theater-main video')).toBe(commentaryVideo)
      expect(parkedNode.contains(officialVideo)).toBe(true)

      // 2c. Swap back inside popout -> mainRole returns to 'official', CameraOverlay becomes visible and swappable again.
      fireEvent.click(popoutScope.getByRole('button', { name: '将画面切换为主画面' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('official')
      const cameraOverlay = container.querySelector<HTMLElement>('.camera-overlay')
      expect(cameraOverlay).not.toBeNull()
      expect(cameraOverlay).toHaveAttribute('data-swappable', 'true')

      // 2d. Official buffers -> trigger S5 CameraOverlay quick-switch on main stage while popout is unfocused and unhovered.
      await act(async () => {
        setVideoReadyState(officialVideo, 2, 'waiting')
        await vi.advanceTimersByTimeAsync(10)
      })
      fireEvent.click(cameraOverlay!.querySelector<HTMLElement>('.camera-body')!)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('commentary')
      expect(container.querySelector('.pip')).toBeNull()
      expect(parkedNode.contains(officialVideo)).toBe(true)

      // Popout displays the official quick-switch badge OUTSIDE the custom titlebar, with no stacked `.popout-fs-bar` in windowed mode.
      const popoutStage = firstPopout.document.querySelector<HTMLElement>('.popout-stage')!
      const popoutTitlebar = firstPopout.document.querySelector<HTMLElement>('.popout-titlebar')!
      const warnBadge = firstPopout.document.querySelector<HTMLButtonElement>('.popout-status-badge')!
      expect(popoutStage).toHaveAttribute('data-focused', 'false')
      expect(popoutTitlebar).not.toBeNull()
      expect(firstPopout.document.querySelector('.popout-fs-bar')).toBeNull()
      expect(warnBadge).not.toBeNull()
      expect(popoutTitlebar.contains(warnBadge)).toBe(false)
      expect(warnBadge).toHaveAttribute('data-tone', 'warn')
      expect(warnBadge).toHaveTextContent('官方画面缓冲中')
      const styleText = firstPopout.document.getElementById('secondary-popout-style')?.textContent ?? ''
      expect(styleText).toMatch(/\.popout-status-badge\s*\{[^}]*opacity:\s*1;/)

      // 2e. Official recovers smoothly -> badge upgrades to ready and main prompt appears.
      await act(async () => {
        setVideoReadyState(officialVideo, 4, 'playing')
        await advanceSmoothPlayback(session, 1600)
      })
      const readyBadge = firstPopout.document.querySelector<HTMLButtonElement>('.popout-status-badge')!
      expect(readyBadge).toHaveAttribute('data-tone', 'ready')
      expect(readyBadge).toHaveTextContent('官方已恢复 · 点击切回')
      expect(screen.getByRole('status', { name: '官方画面恢复提示' })).toBeInTheDocument()

      // Clicking the off-toolbar badge routes through unified `handleSwapRoles`, returns official to main, and clears quick-switch prompt.
      fireEvent.click(readyBadge)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('official')
      expect(screen.queryByRole('status', { name: '官方画面恢复提示' })).toBeNull()
      expect(firstPopout.document.querySelector('.popout-status-badge')).toBeNull()

      // 2f. Dock back -> reopen -> dock back; persistent `.pip-parked` stays the exact same node throughout.
      fireEvent.click(popoutScope.getByRole('button', { name: '收回主窗口' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(firstPopout.close).toHaveBeenCalledOnce()
      expect(container.querySelector('.pip')).not.toBeNull()
      expect(container.querySelector('.pip-parked')).toBe(parkedNode)
      expect(parkedNode).not.toHaveClass('is-live')

      fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(openSpy).toHaveBeenCalledTimes(2)
      expect(container.querySelector('.pip-parked')).toBe(parkedNode)
      expect(parkedNode).toHaveClass('is-live')

      // Assert zero video detachments/removals across the entire Phase 2 interaction sequence.
      expect(officialRemoveSpy).not.toHaveBeenCalled()
      expect(commentaryRemoveSpy).not.toHaveBeenCalled()
      expect(mountSpy.mock.calls.filter(([, node]) => node === null)).toEqual([])
      expect(officialVideo.isConnected).toBe(true)
      expect(commentaryVideo.isConnected).toBe(true)

      // Phase 3: Real unmount closes active popout and detaches both roles cleanly once each.
      mountSpy.mockClear()
      unmount()
      expect(secondPopout.close).toHaveBeenCalledOnce()
      const unmountNullCalls = mountSpy.mock.calls.filter(([, node]) => node === null).map(([role]) => role).sort()
      expect(unmountNullCalls).toEqual(['commentary', 'official'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears active quick-switch state when using the popout toolbar swap button and supports split /player mode', async () => {
    vi.useFakeTimers()
    try {
      const store = new CameraStore(null)
      store.set('douyu:6979222', {
        crop: { x: 0.05, y: 0.5, w: 0.2, h: 0.2 },
        window: { ...DEFAULT_CAMERA_WINDOW, x: 0.1, y: 0.1, width: 0.2 },
        enabled: true,
        updatedAt: 1,
      })
      setCameraStoreForTests(store)

      const fakePopout = createFakePopoutWindow()
      vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

      const { session, container, unmount } = await mountDualSources({ windowMode: 'split', playing: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      // Split `/player` renders the Start Menu home button in the topbar.
      expect(screen.getByRole('button', { name: '开始菜单' })).toBeInTheDocument()

      // Pop out from split `/player` window, then quick-switch from CameraOverlay.
      fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const officialVideo = session.engine.element('official')
      await act(async () => {
        setVideoReadyState(officialVideo, 2, 'waiting')
        await vi.advanceTimersByTimeAsync(10)
      })
      fireEvent.click(container.querySelector<HTMLElement>('.camera-overlay .camera-body')!)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('commentary')

      // Recover official so the prompt banner appears, then swap via popout toolbar button.
      await act(async () => {
        setVideoReadyState(officialVideo, 4, 'playing')
        await advanceSmoothPlayback(session, 1600)
      })
      expect(screen.getByRole('status', { name: '官方画面恢复提示' })).toBeInTheDocument()

      const popoutScope = within(fakePopout.document.body)
      fireEvent.click(popoutScope.getByRole('button', { name: '将画面切换为主画面' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(session.snapshot.mainRole).toBe('official')
      expect(screen.queryByRole('status', { name: '官方画面恢复提示' })).toBeNull()

      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes the popout window automatically when the main studio unmounts', async () => {
    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    expect(fakePopout.close).not.toHaveBeenCalled()

    unmount()
    expect(fakePopout.close).toHaveBeenCalledOnce()
  })

  it('closes the popout and releases rAF/rVFC/canvas cleanly when the secondary source is unloaded', async () => {
    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { session, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    const commentaryVideo = session.engine.element('commentary') as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number
      cancelVideoFrameCallback?: (id: number) => void
    }
    const rvfcSpy = vi.fn(() => 42)
    const cancelRvfcSpy = vi.fn()
    commentaryVideo.requestVideoFrameCallback = rvfcSpy
    commentaryVideo.cancelVideoFrameCallback = cancelRvfcSpy

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    expect(rvfcSpy).toHaveBeenCalledOnce()
    const mirroredCanvas = fakePopout.getCanvas()!

    // Unloading only the secondary source (while official stays ready) must close the popout.
    act(() => { session.unloadSource('commentary') })
    await waitFor(() => expect(fakePopout.close).toHaveBeenCalledOnce())
    expect(cancelRvfcSpy).toHaveBeenCalledWith(42)
    expect(fakePopout.cancelRafSpy).toHaveBeenCalled()
    expect(mirroredCanvas.width).toBe(0)
    expect(mirroredCanvas.height).toBe(0)
    expect(fakePopout.listenerCount('keydown')).toBe(0)

    unmount()
  })

  it('restores the in-stage PreviewPip automatically when the user closes the OS popout window', async () => {
    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    expect(container.querySelector('.pip')).toBeNull()

    // Simulate closing via OS close button.
    act(() => { fakePopout.triggerUserClose() })
    await waitFor(() => expect(container.querySelector('.pip')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '收回独立小画面' })).toBeNull()

    unmount()
  })

  it('offers popout/dock/reset from SourceChip, warns if blocked, and docks cleanly when resetting position', async () => {
    savePreviewWindow({ x: 0.2, y: 0.2, width: 0.25 })
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    const { session, container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    const noticeSpy = vi.spyOn(session, 'notice')
    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    const dialog = screen.getByRole('dialog', { name: '解说片源' })
    fireEvent.click(within(dialog).getByRole('button', { name: '弹出到独立窗口' }))
    expect(noticeSpy).toHaveBeenCalledWith('warn', '无法弹出副画面独立窗口，请重试')
    expect(container.querySelector('.pip')).not.toBeNull()

    // Now allow window.open and verify docking back from "重置位置" in SourceChip.
    const fakePopout = createFakePopoutWindow()
    openSpy.mockReturnValue(fakePopout.window)
    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    const dialog2 = screen.getByRole('dialog', { name: '解说片源' })
    fireEvent.click(within(dialog2).getByRole('button', { name: '弹出到独立窗口' }))
    expect(container.querySelector('.pip')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    const dialog3 = screen.getByRole('dialog', { name: '解说片源' })
    fireEvent.click(within(dialog3).getByRole('button', { name: '重置位置' }))
    expect(fakePopout.close).toHaveBeenCalledOnce()
    expect(localStorage.getItem(PREVIEW_WINDOW_STORAGE_KEY)).toBeNull()
    expect(loadPreviewWindow()).toBeNull()
    await waitFor(() => expect(container.querySelector('.pip')).not.toBeNull())

    unmount()
  })

  it('waits for asynchronous Electron route commit without flashing hidden PreviewPip', async () => {
    const fakePopout = createFakePopoutWindow({ asyncCommit: true })
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    // Hide the in-stage preview first.
    fireEvent.click(screen.getByRole('button', { name: '隐藏小画面' }))
    expect(container.querySelector('.pip')).toBeNull()

    // Pop out via SourceChip while async commit is still pending: in-stage .pip must not flash back.
    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    const dialog = screen.getByRole('dialog', { name: '解说片源' })
    fireEvent.click(within(dialog).getByRole('button', { name: '弹出到独立窗口' }))
    expect(container.querySelector('.pip')).toBeNull()

    act(() => { fakePopout.commitNavigation() })
    await waitFor(() => expect(within(fakePopout.document.body).getByText('解说').isConnected).toBe(true))
    expect(container.querySelector('.pip')).toBeNull()

    // Switching "显示小画面" back on from SourceChip docks the popout cleanly.
    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    const dialog2 = screen.getByRole('dialog', { name: '解说片源' })
    fireEvent.click(within(dialog2).getByRole('switch', { name: '显示小画面' }))
    expect(fakePopout.close).toHaveBeenCalledOnce()
    await waitFor(() => expect(container.querySelector('.pip')).not.toBeNull())

    unmount()
  })

  it('handles toolbar double-click isolation, linked seek shortcuts, IME/shift/repeat guards, and quality resize/reconnect recovery', async () => {
    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { session, container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    const commentaryVideo = session.engine.element('commentary') as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number
      cancelVideoFrameCallback?: (id: number) => void
    }
    let rvfcCb: (() => void) | null = null
    const rvfcSpy = vi.fn((cb: () => void) => { rvfcCb = cb; return 99 })
    commentaryVideo.requestVideoFrameCallback = rvfcSpy
    commentaryVideo.cancelVideoFrameCallback = vi.fn()

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const popoutScope = within(fakePopout.document.body)
    const shell = fakePopout.document.querySelector<HTMLElement>('.popout-shell')!
    const titlebar = fakePopout.document.querySelector<HTMLElement>('.popout-titlebar')!
    const requestFullscreen = vi.fn(async () => {})
    shell.requestFullscreen = requestFullscreen

    // Double-clicking a toolbar button or the custom titlebar must NOT trigger canvas fullscreen.
    const swapBtn = popoutScope.getByRole('button', { name: '将解说切换为主画面' })
    fireEvent.doubleClick(swapBtn)
    fireEvent.doubleClick(titlebar)
    expect(requestFullscreen).not.toHaveBeenCalled()

    // Double-clicking the video canvas triggers popout fullscreen on `.popout-shell`.
    const canvas = fakePopout.getCanvas()!
    fireEvent.doubleClick(canvas)
    expect(requestFullscreen).toHaveBeenCalledOnce()

    // Shortcuts: KeyF toggles fullscreen (ignoring repeat & Shift+KeyF), Space toggles playback (ignoring repeat & IME),
    // ArrowRight / Shift+ArrowRight invoke `seekLinkedPlayback` (aligned with main Studio).
    requestFullscreen.mockClear()
    const togglePlayingSpy = vi.spyOn(session, 'togglePlaying').mockResolvedValue()
    const seekLinkedSpy = vi.spyOn(session, 'seekLinkedPlayback').mockResolvedValue(true)
    act(() => {
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', shiftKey: true, cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', repeat: true, cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', isComposing: true, cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', repeat: true, cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', cancelable: true }))
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', shiftKey: true, cancelable: true }))
    })
    expect(requestFullscreen).toHaveBeenCalledOnce()
    expect(togglePlayingSpy).toHaveBeenCalledOnce()
    expect(seekLinkedSpy.mock.calls).toEqual([[5], [30]])

    // Simulate quality switch / reconnect: video empties then recovers at 1920x1080 and re-arms rVFC.
    fakePopout.drawImageSpy.mockClear()
    rvfcSpy.mockClear()
    Object.defineProperty(commentaryVideo, 'readyState', { configurable: true, value: 0 })
    Object.defineProperty(commentaryVideo, 'videoWidth', { configurable: true, value: 0 })
    Object.defineProperty(commentaryVideo, 'videoHeight', { configurable: true, value: 0 })
    act(() => { commentaryVideo.dispatchEvent(new Event('emptied')) })
    expect(canvas.width).toBe(16)
    expect(canvas.height).toBe(9)

    // Recovery arrives with higher 1080p resolution.
    Object.defineProperty(commentaryVideo, 'readyState', { configurable: true, value: 4 })
    Object.defineProperty(commentaryVideo, 'videoWidth', { configurable: true, value: 1920 })
    Object.defineProperty(commentaryVideo, 'videoHeight', { configurable: true, value: 1080 })
    act(() => {
      commentaryVideo.dispatchEvent(new Event('resize'))
      commentaryVideo.dispatchEvent(new Event('loadeddata'))
    })
    expect(canvas.width).toBe(1920)
    expect(canvas.height).toBe(1080)
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(commentaryVideo, 0, 0, 1920, 1080)

    // When rVFC fires, canvas mirrors smoothly and re-schedules.
    fakePopout.drawImageSpy.mockClear()
    act(() => { rvfcCb?.() })
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(commentaryVideo, 0, 0, 1920, 1080)
    expect(rvfcSpy).toHaveBeenCalled()

    // When rVFC is stale (>120ms) and video advances, childWindow.rAF mirrors new frames while skipping unchanged ticks.
    Object.defineProperty(commentaryVideo, 'paused', { configurable: true, value: false })
    Object.defineProperty(commentaryVideo, 'currentTime', { configurable: true, writable: true, value: 1.04 })
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 500)
    fakePopout.drawImageSpy.mockClear()
    act(() => { fakePopout.flushRaf() })
    expect(fakePopout.drawImageSpy).toHaveBeenCalledTimes(1)
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(commentaryVideo, 0, 0, 1920, 1080)
    act(() => { fakePopout.flushRaf() })
    expect(fakePopout.drawImageSpy).toHaveBeenCalledTimes(1)
    nowSpy.mockRestore()

    expect(container.querySelector('.pip-parked.is-live')?.contains(commentaryVideo)).toBe(true)

    unmount()
  })

  it('re-mounts the React portal seamlessly on child same-route reload without leaving a blank orphan window', async () => {
    const fakePopout = createFakePopoutWindow()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    expect(within(fakePopout.document.body).getByText('解说')).toBeInTheDocument()

    // Re-invoking open while already active focuses the existing window without re-navigating.
    fireEvent.click(screen.getByRole('button', { name: /^解说：/ }))
    expect(openSpy).toHaveBeenCalledTimes(1)

    // Simulate same-route reload inside the child window (unload with `closed === false` -> fresh document commit).
    fakePopout.drawImageSpy.mockClear()
    let reloadedDoc!: Document
    act(() => {
      reloadedDoc = fakePopout.simulateSameRouteReload()
    })

    await waitFor(() => expect(within(reloadedDoc.body).getByText('解说')).toBeInTheDocument())
    expect(container.querySelector('.pip')).toBeNull()
    expect(fakePopout.close).not.toHaveBeenCalled()
    expect(fakePopout.drawImageSpy).toHaveBeenCalled()

    unmount()
    expect(fakePopout.close).toHaveBeenCalledOnce()
  })

  it('keeps secondary playback exempt from pipPresentationReduced while open, skips sub-frame 240Hz ticks, and renders STREAM_SYNC_WINDOW_TAG', async () => {
    let windowStateListener: ((state: { maximized: boolean; fullscreen: boolean; focused: boolean; titleTag?: string }) => void) | null = null
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn(async (method: string) => {
        if (method === 'getWindowState') {
          return { ok: true, value: { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 副画面弹窗' } }
        }
        if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
        if (method === 'getEmbeddedLogin') return { ok: true, value: null }
        if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
        if (method === 'getStreamSessions') return { ok: true, value: { maxExtraStreams: 4, sessions: [] } }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } }
        return { ok: true, value: { presets: [] } }
      }) as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: () => () => {},
      subscribeEmbeddedLogin: () => () => {},
      subscribeWindowState: (listener) => {
        windowStateListener = listener
        return () => { windowStateListener = null }
      },
    } satisfies StreamSyncerBridge)

    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { session, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    const commentaryVideo = session.engine.element('commentary')
    let totalFrames = 10
    commentaryVideo.getVideoPlaybackQuality = () => ({
      creationTime: 0,
      totalVideoFrames: totalFrames,
      droppedVideoFrames: 0,
      corruptedVideoFrames: 0,
    })

    // Enable /pip low-power mode before opening the secondary popout.
    act(() => {
      session.setPresentationReduced(true)
      session.flush()
    })
    expect(session.snapshot.pipPresentationReduced).toBe(true)

    // Opening the secondary popout keeps `pipPresentationReduced` false so frame sync/observation is not throttled.
    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    await waitFor(() => expect(session.snapshot.pipPresentationReduced).toBe(false))

    // Verify STREAM_SYNC_WINDOW_TAG is shown in both the custom popout bar and document.title.
    const popoutScope = within(fakePopout.document.body)
    expect(await popoutScope.findByText('测试 · 副画面弹窗')).toBeInTheDocument()
    expect(fakePopout.document.title).toBe('Fy1Sync [测试 · 副画面弹窗] - 解说（独立副屏）')

    // Verify focus/blur updates `data-focused` on `.popout-stage`.
    const stage = fakePopout.document.querySelector('.popout-stage')!
    act(() => { fakePopout.window.dispatchEvent(new Event('blur')) })
    expect(stage).toHaveAttribute('data-focused', 'false')
    act(() => { fakePopout.window.dispatchEvent(new Event('focus')) })
    expect(stage).toHaveAttribute('data-focused', 'true')
    expect(windowStateListener).not.toBeNull()

    // Simulate 240Hz rAF ticks: first decoded frame advance (`totalFrames = 11`) draws once.
    let fakeNow = 1_000
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    Object.defineProperty(commentaryVideo, 'paused', { configurable: true, value: false })
    Object.defineProperty(commentaryVideo, 'currentTime', { configurable: true, writable: true, value: 2.0 })
    totalFrames = 11
    fakePopout.drawImageSpy.mockClear()
    act(() => { fakePopout.flushRaf() })
    expect(fakePopout.drawImageSpy).toHaveBeenCalledTimes(1)

    // Next three 240Hz VSync ticks nudge `currentTime` via audio clock while `totalFrames` stays 11:
    // none of them should trigger redundant `drawImage`.
    for (const step of [1, 2, 3]) {
      fakeNow = 1_000 + step * 4.17
      commentaryVideo.currentTime = 2.0 + step * 0.00417
      act(() => { fakePopout.flushRaf() })
    }
    expect(fakePopout.drawImageSpy).toHaveBeenCalledTimes(1)

    // Once the decoder presents frame 12, rAF draws immediately.
    fakeNow = 1_016.7
    totalFrames = 12
    commentaryVideo.currentTime = 2.0167
    act(() => { fakePopout.flushRaf() })
    expect(fakePopout.drawImageSpy).toHaveBeenCalledTimes(2)
    nowSpy.mockRestore()

    // Closing the secondary popout restores `/pip` low-power presentation reduction.
    fireEvent.click(popoutScope.getByRole('button', { name: '收回主窗口' }))
    await waitFor(() => expect(session.snapshot.pipPresentationReduced).toBe(true))

    unmount()
  })

  it('renders unified Windows/macOS custom title bar controls, syncs window state pushes, and distinguishes null vs malformed payloads', async () => {
    const featureListeners = new Set<(event: FeatureEvent) => void>()
    const popoutControlCalls: Array<unknown> = []
    let currentPopoutState: WindowState | null = {
      maximized: false,
      fullscreen: false,
      focused: true,
      titleTag: '测试 · 统一标题栏',
    }
    const stubDesktopBridge = (platform: 'win32' | 'darwin') => {
      vi.stubGlobal('streamSyncer', {
        platform,
        invoke: vi.fn(async (method: string, args: unknown) => {
          if (method === 'getWindowState') {
            return { ok: true, value: { maximized: false, fullscreen: false, focused: true, titleTag: '测试 · 统一标题栏' } }
          }
          if (method === 'getSecondaryPopoutWindowState') {
            return { ok: true, value: currentPopoutState }
          }
          if (method === 'controlSecondaryPopoutWindow') {
            popoutControlCalls.push(args)
            const action = (args as { action?: string })?.action
            if (action === 'toggle-maximize' && currentPopoutState) {
              currentPopoutState = { ...currentPopoutState, maximized: !currentPopoutState.maximized }
              return { ok: true, value: currentPopoutState }
            }
            if (currentPopoutState) return { ok: true, value: currentPopoutState }
            return { ok: false, code: 'not-available', message: 'closed' }
          }
          if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
          if (method === 'getEmbeddedLogin') return { ok: true, value: null }
          if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
          if (method === 'getStreamSessions') return { ok: true, value: { maxExtraStreams: 4, sessions: [] } }
          if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } }
          if (method === 'reportPlayerReady') return { ok: true, value: [] }
          if (method === 'reportPlayerWorkspace') return { ok: true, value: {} }
          return { ok: true, value: { presets: [] } }
        }) as StreamSyncerBridge['invoke'],
        subscribeDanmaku: () => () => {},
        subscribeFeatures: (listener) => {
          featureListeners.add(listener)
          return () => { featureListeners.delete(listener) }
        },
        subscribeEmbeddedLogin: () => () => {},
      } satisfies StreamSyncerBridge)
    }

    // 1. Windows: custom titlebar includes brand, tag, role, business tools, and Windows caption buttons; no dual top bar.
    stubDesktopBridge('win32')
    const winPopout = createFakePopoutWindow()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(winPopout.window)
    const { container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const winScope = within(winPopout.document.body)
    expect(await winScope.findByRole('button', { name: '最小化' })).toBeInTheDocument()
    expect(winScope.getByRole('button', { name: '最大化' })).toBeInTheDocument()
    expect(winScope.getByRole('button', { name: '关闭并收回主窗口' })).toBeInTheDocument()
    expect(winScope.queryByRole('button', { name: '收回主窗口' })).toBeNull()
    expect(winPopout.document.querySelector('.popout-titlebar')).toHaveAttribute('data-platform', 'other')
    expect(winPopout.document.querySelector('svg.popout-titlebar-mark')).toHaveAttribute('aria-hidden', 'true')
    expect(winPopout.document.querySelector('.popout-fs-bar')).toBeNull()
    expect(winScope.getByText('Fy1Sync')).toBeInTheDocument()
    expect(winScope.getByText('测试 · 统一标题栏')).toBeInTheDocument()

    // Minimize & maximize/restore actions invoke Player-only feature and update caption glyph label.
    fireEvent.click(winScope.getByRole('button', { name: '最小化' }))
    fireEvent.click(winScope.getByRole('button', { name: '最大化' }))
    await waitFor(() => expect(winScope.getByRole('button', { name: '向下还原' })).toBeInTheDocument())
    expect(popoutControlCalls).toEqual([{ action: 'minimize' }, { action: 'toggle-maximize' }])

    // Malformed feature payload is ignored cleanly on its own without mutating window state or caption buttons.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'secondary-popout-window-state', data: { presets: [] } })
      }
    })
    expect(winPopout.document.querySelector('.popout-titlebar')).toHaveAttribute('data-focused', 'true')
    expect(winScope.getByRole('button', { name: '向下还原' })).toBeInTheDocument()

    // Subsequent valid push event updates unfocused dimming and restore/maximize glyph.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'secondary-popout-window-state', data: { maximized: false, fullscreen: false, focused: false, titleTag: '测试 · 统一标题栏' } })
      }
    })
    expect(winPopout.document.querySelector('.popout-titlebar')).toHaveAttribute('data-focused', 'false')
    expect(winScope.getByRole('button', { name: '最大化' })).toBeInTheDocument()

    // Valid `null` hides desktop caption buttons without unconditionally docking back or closing the window.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'secondary-popout-window-state', data: null })
      }
    })
    expect(winScope.queryByRole('button', { name: '最小化' })).toBeNull()
    expect(winScope.getByRole('button', { name: '收回主窗口' })).toBeInTheDocument()
    expect(container.querySelector('.pip')).toBeNull()
    expect(winPopout.close).not.toHaveBeenCalled()

    unmount()
    openSpy.mockRestore()

    // 2. macOS: reserves traffic-light space (`data-platform="mac"`) and never draws Windows caption buttons.
    stubDesktopBridge('darwin')
    const macPopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(macPopout.window)
    const macRender = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const macScope = within(macPopout.document.body)
    await waitFor(() => expect(macPopout.document.querySelector('.popout-titlebar')).toHaveAttribute('data-platform', 'mac'))
    expect(macScope.queryByRole('button', { name: '最小化' })).toBeNull()
    expect(macScope.queryByRole('button', { name: '最大化' })).toBeNull()
    expect(macScope.queryByRole('button', { name: '关闭并收回主窗口' })).toBeNull()
    expect(macScope.getByRole('button', { name: '收回主窗口' })).toBeInTheDocument()
    macRender.unmount()
  })

  it('handles HTML-only, native-only, and combined fullscreen exits identically via exit button, double-click, and KeyF', async () => {
    const featureListeners = new Set<(event: FeatureEvent) => void>()
    const callOrder: string[] = []
    let popoutState: WindowState = { maximized: false, fullscreen: false, focused: true }

    vi.stubGlobal('streamSyncer', {
      platform: 'win32',
      invoke: vi.fn(async (method: string, args: unknown) => {
        if (method === 'getSecondaryPopoutWindowState') return { ok: true, value: popoutState }
        if (method === 'controlSecondaryPopoutWindow') {
          const action = (args as { action?: string })?.action
          callOrder.push(`ipc:${action}`)
          if (action === 'exit-fullscreen') {
            popoutState = { ...popoutState, fullscreen: false }
          }
          return { ok: true, value: popoutState }
        }
        if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
        if (method === 'getEmbeddedLogin') return { ok: true, value: null }
        if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
        if (method === 'getStreamSessions') return { ok: true, value: { maxExtraStreams: 4, sessions: [] } }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } }
        return { ok: true, value: { presets: [] } }
      }) as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: (listener) => {
        featureListeners.add(listener)
        return () => { featureListeners.delete(listener) }
      },
      subscribeEmbeddedLogin: () => () => {},
    } satisfies StreamSyncerBridge)

    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)
    const { unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const popoutScope = within(fakePopout.document.body)
    await popoutScope.findByRole('button', { name: '最小化' })

    const shell = fakePopout.document.querySelector<HTMLElement>('.popout-shell')!
    let activeFullscreenEl: Element | null = null
    Object.defineProperty(fakePopout.document, 'fullscreenElement', {
      configurable: true,
      get: () => activeFullscreenEl,
    })
    const requestFullscreen = vi.fn(async () => {
      callOrder.push('html:request')
      activeFullscreenEl = shell
      fakePopout.document.dispatchEvent(new Event('fullscreenchange'))
    })
    const exitFullscreen = vi.fn(async () => {
      callOrder.push('html:exit')
      activeFullscreenEl = null
      fakePopout.document.dispatchEvent(new Event('fullscreenchange'))
    })
    shell.requestFullscreen = requestFullscreen
    fakePopout.document.exitFullscreen = exitFullscreen

    // Case 1: HTML-only fullscreen renders `.popout-fs-bar` inside `.popout-shell` and exits via `exitFullscreen()` only.
    activeFullscreenEl = shell
    act(() => { fakePopout.document.dispatchEvent(new Event('fullscreenchange')) })
    expect(shell).toHaveAttribute('data-fullscreen', 'true')
    const fsBar = fakePopout.document.querySelector<HTMLElement>('.popout-fs-bar')!
    expect(fsBar).not.toBeNull()
    expect(shell.contains(fsBar)).toBe(true)
    callOrder.length = 0
    fireEvent.click(within(fsBar).getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(shell).not.toHaveAttribute('data-fullscreen'))
    expect(callOrder).toEqual(['html:exit'])

    // Case 2: Native-only fullscreen (`windowState.fullscreen === true`, `fullscreenElement === null`)
    // exits via `exit-fullscreen` IPC and NEVER calls `requestFullscreen()` across button, double-click, and KeyF.
    const emitNativeFullscreen = (enabled: boolean) => {
      popoutState = { ...popoutState, fullscreen: enabled }
      act(() => {
        for (const listener of featureListeners) {
          listener({ topic: 'secondary-popout-window-state', data: popoutState })
        }
      })
    }
    emitNativeFullscreen(true)
    expect(shell).toHaveAttribute('data-fullscreen', 'true')
    expect(fakePopout.document.querySelector('.popout-fs-bar')).not.toBeNull()
    callOrder.length = 0
    fireEvent.click(within(fakePopout.document.querySelector<HTMLElement>('.popout-fs-bar')!).getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(shell).not.toHaveAttribute('data-fullscreen'))
    expect(callOrder).toEqual(['ipc:exit-fullscreen'])

    emitNativeFullscreen(true)
    callOrder.length = 0
    fireEvent.doubleClick(fakePopout.getCanvas()!)
    await waitFor(() => expect(shell).not.toHaveAttribute('data-fullscreen'))
    expect(callOrder).toEqual(['ipc:exit-fullscreen'])

    emitNativeFullscreen(true)
    callOrder.length = 0
    act(() => {
      fakePopout.window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', cancelable: true }))
    })
    await waitFor(() => expect(shell).not.toHaveAttribute('data-fullscreen'))
    expect(callOrder).toEqual(['ipc:exit-fullscreen'])
    expect(requestFullscreen).not.toHaveBeenCalled()

    // Case 3: Combined HTML + Native fullscreen exits HTML first, then invokes `exit-fullscreen` IPC.
    emitNativeFullscreen(true)
    activeFullscreenEl = shell
    act(() => { fakePopout.document.dispatchEvent(new Event('fullscreenchange')) })
    callOrder.length = 0
    fireEvent.click(within(fakePopout.document.querySelector<HTMLElement>('.popout-fs-bar')!).getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(shell).not.toHaveAttribute('data-fullscreen'))
    expect(callOrder).toEqual(['html:exit', 'ipc:exit-fullscreen'])

    unmount()
  })

  it('prevents a stale async caption-close failure from Popout A from closing a newly opened Popout B and docks at most once per instance', async () => {
    let resolveCloseA!: (result: { ok: false; code: string; message: string }) => void
    let resolveCloseB!: (result: { ok: true; value: WindowState }) => void
    let closeCalls = 0
    vi.stubGlobal('streamSyncer', {
      platform: 'win32',
      invoke: vi.fn((method: string, args: unknown) => {
        if (method === 'getSecondaryPopoutWindowState') {
          return Promise.resolve({ ok: true, value: { maximized: false, fullscreen: false, focused: true } })
        }
        if (method === 'controlSecondaryPopoutWindow' && (args as { action?: string })?.action === 'close') {
          closeCalls += 1
          if (closeCalls === 1) {
            return new Promise((resolve) => { resolveCloseA = resolve })
          }
          return new Promise((resolve) => { resolveCloseB = resolve })
        }
        if (method === 'getToolsStatus') return Promise.resolve({ ok: true, value: { tools: [], fixturesAvailable: false } })
        if (method === 'getEmbeddedLogin') return Promise.resolve({ ok: true, value: null })
        if (method === 'loginStatus') return Promise.resolve({ ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } })
        if (method === 'getStreamSessions') return Promise.resolve({ ok: true, value: { maxExtraStreams: 4, sessions: [] } })
        if (method === 'getEnhancedPip') return Promise.resolve({ ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } })
        return Promise.resolve({ ok: true, value: { presets: [] } })
      }) as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: () => () => {},
      subscribeEmbeddedLogin: () => () => {},
    } satisfies StreamSyncerBridge)

    const popoutA = createFakePopoutWindow()
    const popoutB = createFakePopoutWindow()
    vi.spyOn(window, 'open')
      .mockReturnValueOnce(popoutA.window)
      .mockReturnValueOnce(popoutB.window)

    const { container, unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    // 1. Open Popout A and click caption close (leaving its IPC promise pending).
    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const scopeA = within(popoutA.document.body)
    const closeBtnA = await scopeA.findByRole('button', { name: '关闭并收回主窗口' })
    fireEvent.click(closeBtnA)
    expect(closeCalls).toBe(1)

    // 2. Before Popout A's IPC fails, user docks A back via topbar and immediately opens Popout B.
    fireEvent.click(screen.getByRole('button', { name: '收回独立小画面' }))
    expect(popoutA.close).toHaveBeenCalledOnce()
    await waitFor(() => expect(container.querySelector('.pip')).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const scopeB = within(popoutB.document.body)
    const closeBtnB = await scopeB.findByRole('button', { name: '关闭并收回主窗口' })
    expect(container.querySelector('.pip')).toBeNull()

    // 3. Now Popout A's stale caption-close IPC settles with failure: Popout B MUST stay alive and untouched.
    await act(async () => {
      resolveCloseA({ ok: false, code: 'not-available', message: 'stale-popout-a' })
      await Promise.resolve()
    })
    expect(popoutB.close).not.toHaveBeenCalled()
    expect(container.querySelector('.pip')).toBeNull()
    expect(within(popoutB.document.body).getByText('解说')).toBeInTheDocument()

    // 4. Interleaved caption close + native unload on Popout B closes cleanly without duplicate dock-back errors.
    fireEvent.click(closeBtnB)
    expect(closeCalls).toBe(2)
    act(() => { popoutB.triggerUserClose() })
    await act(async () => {
      resolveCloseB({ ok: true, value: { maximized: false, fullscreen: false, focused: true } })
      await Promise.resolve()
    })
    await waitFor(() => expect(container.querySelector('.pip')).not.toBeNull())
    expect(popoutB.close).not.toHaveBeenCalled()

    unmount()
  })

  it('invokes onDockBack at most once per popout instance across interleaved caption-close, unload, and closed-poll paths', async () => {
    vi.useFakeTimers()
    try {
      let resolveClose!: (result: { ok: false; code: string; message: string }) => void
      vi.stubGlobal('streamSyncer', {
        platform: 'win32',
        invoke: vi.fn((method: string, args: unknown) => {
          if (method === 'getSecondaryPopoutWindowState') {
            return Promise.resolve({ ok: true, value: { maximized: false, fullscreen: false, focused: true } })
          }
          if (method === 'controlSecondaryPopoutWindow' && (args as { action?: string })?.action === 'close') {
            return new Promise((resolve) => { resolveClose = resolve })
          }
          return Promise.resolve({ ok: true, value: { presets: [] } })
        }) as StreamSyncerBridge['invoke'],
        subscribeDanmaku: () => () => {},
        subscribeFeatures: () => () => {},
        subscribeEmbeddedLogin: () => () => {},
      } satisfies StreamSyncerBridge)

      const fakePopout = createFakePopoutWindow()
      vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

      const session = makeSession()
      const onDockBack = vi.fn()
      function Harness() {
        const popout = useSecondaryPopout({
          role: 'commentary',
          label: '解说流',
          empty: false,
          onSwap: () => {},
          onDockBack,
        })
        return (
          <>
            <button type="button" onClick={() => popout.openPopout()}>open-popout</button>
            {popout.portal}
          </>
        )
      }

      const { unmount } = render(
        <SessionProvider session={session}>
          <Harness />
        </SessionProvider>,
      )

      fireEvent.click(screen.getByRole('button', { name: 'open-popout' }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const scope = within(fakePopout.document.body)
      fireEvent.click(scope.getByRole('button', { name: '关闭并收回主窗口' }))

      // Interleave native OS close + synchronous external-store re-render before state commit + 500ms closed poll + late failed IPC fallback.
      act(() => {
        fakePopout.triggerUserClose()
        // Trigger a synchronous `useSyncExternalStore` update before React finishes committing `setPopout(null)`
        // to ensure render never resurrects the invalidated `attachmentId` in `popoutRef`.
        session.notice('info', 'sync-rerender-during-close')
        session.flush()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
        resolveClose({ ok: false, code: 'not-available', message: 'already-closed' })
        await Promise.resolve()
      })
      expect(onDockBack).toHaveBeenCalledTimes(1)

      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores stale window-control responses arriving after newer null or fullscreen-exit state pushes', async () => {
    const featureListeners = new Set<(event: FeatureEvent) => void>()
    let resolveMaximize!: (result: { ok: true; value: WindowState }) => void
    let resolveExitFs!: (result: { ok: true; value: WindowState }) => void
    const initialState: WindowState = { maximized: false, fullscreen: false, focused: true }

    vi.stubGlobal('streamSyncer', {
      platform: 'win32',
      invoke: vi.fn((method: string, args: unknown) => {
        if (method === 'getSecondaryPopoutWindowState') return Promise.resolve({ ok: true, value: initialState })
        if (method === 'controlSecondaryPopoutWindow') {
          const action = (args as { action?: string })?.action
          if (action === 'toggle-maximize') {
            return new Promise((resolve) => { resolveMaximize = resolve })
          }
          if (action === 'exit-fullscreen') {
            return new Promise((resolve) => { resolveExitFs = resolve })
          }
        }
        if (method === 'getToolsStatus') return Promise.resolve({ ok: true, value: { tools: [], fixturesAvailable: false } })
        if (method === 'getEmbeddedLogin') return Promise.resolve({ ok: true, value: null })
        if (method === 'loginStatus') return Promise.resolve({ ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } })
        if (method === 'getStreamSessions') return Promise.resolve({ ok: true, value: { maxExtraStreams: 4, sessions: [] } })
        if (method === 'getEnhancedPip') return Promise.resolve({ ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } })
        return Promise.resolve({ ok: true, value: { presets: [] } })
      }) as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: (listener) => {
        featureListeners.add(listener)
        return () => { featureListeners.delete(listener) }
      },
      subscribeEmbeddedLogin: () => () => {},
    } satisfies StreamSyncerBridge)

    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)
    const { unmount } = await mountDualSources()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const scope = within(fakePopout.document.body)
    const shell = fakePopout.document.querySelector<HTMLElement>('.popout-shell')!

    // 1. Start native fullscreen, request exit-fullscreen (deferred), then receive newer `fullscreen: false` push:
    //    late response returning stale `fullscreen: true` MUST NOT flip the UI back into fullscreen.
    await scope.findByRole('button', { name: '最大化' })
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'secondary-popout-window-state', data: { maximized: false, fullscreen: true, focused: true } })
      }
    })
    expect(shell).toHaveAttribute('data-fullscreen', 'true')
    fireEvent.click(within(fakePopout.document.querySelector<HTMLElement>('.popout-fs-bar')!).getByRole('button', { name: '退出全屏' }))
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'secondary-popout-window-state', data: { maximized: false, fullscreen: false, focused: true } })
      }
    })
    expect(shell).not.toHaveAttribute('data-fullscreen')
    await act(async () => {
      resolveExitFs({ ok: true, value: { maximized: false, fullscreen: true, focused: true } })
      await Promise.resolve()
    })
    expect(shell).not.toHaveAttribute('data-fullscreen')

    // 2. Start toggle-maximize (deferred), then receive closing `null` push:
    //    late maximize response MUST NOT re-enable caption buttons on a closing window.
    fireEvent.click(scope.getByRole('button', { name: '最大化' }))
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'secondary-popout-window-state', data: null })
      }
    })
    expect(scope.queryByRole('button', { name: '最小化' })).toBeNull()
    await act(async () => {
      resolveMaximize({ ok: true, value: { maximized: true, fullscreen: false, focused: true } })
      await Promise.resolve()
    })
    expect(scope.queryByRole('button', { name: '最小化' })).toBeNull()
    expect(scope.queryByRole('button', { name: '向下还原' })).toBeNull()

    unmount()
  })

  it('auto-hides the fullscreen control bar when the cursor rests on the canvas and keeps it visible in the top reveal zone', async () => {
    vi.useFakeTimers()
    try {
      const featureListeners = new Set<(event: FeatureEvent) => void>()
      vi.stubGlobal('streamSyncer', {
        platform: 'win32',
        invoke: vi.fn(async (method: string) => {
          if (method === 'getSecondaryPopoutWindowState') {
            return { ok: true, value: { maximized: false, fullscreen: false, focused: true } }
          }
          if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
          if (method === 'getEmbeddedLogin') return { ok: true, value: null }
          if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: false }, youtube: { loggedIn: false }, bilibili: { loggedIn: false }, huya: { loggedIn: false } } }
          if (method === 'getStreamSessions') return { ok: true, value: { maxExtraStreams: 4, sessions: [] } }
          if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null, audioOwner: 'main', recoveryRevision: 0, options: { lowPower: false, recoverStalls: true, width: 480, height: 270 }, sendContext: { room: null, accountId: null, canAttempt: false } } }
          return { ok: true, value: { presets: [] } }
        }) as StreamSyncerBridge['invoke'],
        subscribeDanmaku: () => () => {},
        subscribeFeatures: (listener) => {
          featureListeners.add(listener)
          return () => { featureListeners.delete(listener) }
        },
        subscribeEmbeddedLogin: () => () => {},
      } satisfies StreamSyncerBridge)

      const fakePopout = createFakePopoutWindow()
      vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)
      const { unmount } = await mountDualSources()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })

      fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })

      // Injected CSS must NEVER pin `.popout-fs-bar` open via whole-stage `:hover`.
      const css = fakePopout.document.getElementById('secondary-popout-style')?.textContent ?? ''
      expect(css).not.toContain('.popout-stage:hover .popout-fs-bar')
      expect(css).toContain('.popout-fs-bar:focus-within')
      expect(css).toContain(".popout-stage[data-fs-bar-visible='true'] .popout-fs-bar")

      const stage = fakePopout.document.querySelector<HTMLElement>('.popout-stage')!
      act(() => {
        for (const listener of featureListeners) {
          listener({ topic: 'secondary-popout-window-state', data: { maximized: false, fullscreen: true, focused: true } })
        }
      })

      // Entering fullscreen starts with the overlay bar hidden even if the cursor rests on the canvas.
      expect(stage).not.toHaveAttribute('data-fs-bar-visible')

      // Moving the cursor on the canvas reveals the bar transiently, then auto-hides after 2s of stillness.
      fireEvent.pointerMove(stage, { clientX: 400, clientY: 300 })
      expect(stage).toHaveAttribute('data-fs-bar-visible', 'true')
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
      expect(stage).not.toHaveAttribute('data-fs-bar-visible')

      // Moving into the top reveal zone keeps the bar visible indefinitely until the pointer moves away.
      fireEvent.pointerMove(stage, { clientX: 300, clientY: 20 })
      expect(stage).toHaveAttribute('data-fs-bar-visible', 'true')
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(stage).toHaveAttribute('data-fs-bar-visible', 'true')

      // Moving back to the middle of the canvas resumes 2s idle auto-hide.
      fireEvent.pointerMove(stage, { clientX: 300, clientY: 320 })
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
      expect(stage).not.toHaveAttribute('data-fs-bar-visible')

      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps mirror canvas backing store to display size x DPR and redraws on resize while paused', async () => {
    expect(computePopoutCanvasSize(3840, 2160, 480, 270, 1)).toEqual({ width: 480, height: 270 })
    expect(computePopoutCanvasSize(3840, 2160, 480, 270, 2)).toEqual({ width: 960, height: 540 })
    expect(computePopoutCanvasSize(1280, 720, 1920, 1080, 2)).toEqual({ width: 1280, height: 720 })
    expect(computePopoutCanvasSize(1920, 1080, 0, 0, 1)).toEqual({ width: 1920, height: 1080 })

    const fakePopout = createFakePopoutWindow()
    Object.defineProperty(fakePopout.window, 'devicePixelRatio', { configurable: true, value: 1.5 })
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

    const { session, unmount } = await mountDualSources()
    const commentaryVideo = session.engine.element('commentary')
    Object.defineProperty(commentaryVideo, 'videoWidth', { configurable: true, value: 3840 })
    Object.defineProperty(commentaryVideo, 'videoHeight', { configurable: true, value: 2160 })
    Object.defineProperty(commentaryVideo, 'paused', { configurable: true, value: true })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
    const canvas = fakePopout.document.querySelector<HTMLCanvasElement>('.popout-canvas')!
    let clientW = 480
    let clientH = 270
    Object.defineProperties(canvas, {
      clientWidth: { configurable: true, get: () => clientW },
      clientHeight: { configurable: true, get: () => clientH },
    })

    // Trigger resize while paused -> backing store updates to 480*1.5 = 720x405 and redraws immediately.
    fakePopout.drawImageSpy.mockClear()
    act(() => { fakePopout.window.dispatchEvent(new Event('resize')) })
    expect(canvas.width).toBe(720)
    expect(canvas.height).toBe(405)
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(commentaryVideo, 0, 0, 720, 405)

    // Resizing larger updates the backing store proportionally even while paused.
    clientW = 800
    clientH = 450
    fakePopout.drawImageSpy.mockClear()
    act(() => { fakePopout.window.dispatchEvent(new Event('resize')) })
    expect(canvas.width).toBe(1200)
    expect(canvas.height).toBe(675)
    expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(commentaryVideo, 0, 0, 1200, 675)

    unmount()
  })

  it('stops childWindow rAF idle spin while rVFC is healthy and re-arms fallback + rVFC when rVFC stalls', async () => {
    vi.useFakeTimers()
    try {
      const fakePopout = createFakePopoutWindow()
      vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)

      const { session, unmount } = await mountDualSources()
      const commentaryVideo = session.engine.element('commentary')
      Object.defineProperty(commentaryVideo, 'videoWidth', { configurable: true, value: 1920 })
      Object.defineProperty(commentaryVideo, 'videoHeight', { configurable: true, value: 1080 })
      Object.defineProperty(commentaryVideo, 'paused', { configurable: true, value: false })
      let rvfcCb: ((now: number, metadata: VideoFrameCallbackMetadata) => void) | null = null
      let nextRvfcId = 1
      const rvfcSpy = vi.fn((cb: (now: number, metadata: VideoFrameCallbackMetadata) => void) => {
        rvfcCb = cb
        return nextRvfcId++
      })
      const cancelRvfcSpy = vi.fn()
      Object.defineProperty(commentaryVideo, 'requestVideoFrameCallback', { configurable: true, value: rvfcSpy })
      Object.defineProperty(commentaryVideo, 'cancelVideoFrameCallback', { configurable: true, value: cancelRvfcSpy })

      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))

      // Healthy rVFC fires -> initial mount tick observes fresh rVFC and stops re-scheduling rAF (0Hz idle spin).
      const rafSpy = fakePopout.window.requestAnimationFrame as unknown as ReturnType<typeof vi.fn>
      act(() => {
        rvfcCb?.(performance.now(), { mediaTime: 1, presentedFrames: 1 } as VideoFrameCallbackMetadata)
        fakePopout.flushRaf()
      })
      const rafCountWhileHealthy = rafSpy.mock.calls.length
      for (let i = 2; i <= 5; i += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(16) })
        act(() => {
          rvfcCb?.(performance.now(), { mediaTime: 1 + i / 60, presentedFrames: i } as VideoFrameCallbackMetadata)
        })
      }
      expect(rafSpy.mock.calls.length).toBe(rafCountWhileHealthy)

      // Once rVFC stops for >= 120ms, the stale deadline timer re-registers rVFC and re-arms fallback rAF.
      const rvfcCountBeforeStall = rvfcSpy.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(130) })
      expect(rvfcSpy.mock.calls.length).toBeGreaterThan(rvfcCountBeforeStall)
      expect(rafSpy.mock.calls.length).toBeGreaterThan(rafCountWhileHealthy)

      // Path A: Even while fallback rAF keeps running and updating lastTickWallMs, a dropped handle
      // re-registers via the backup watchdog after >= 1s.
      const rvfcBeforeFallbackSpin = rvfcSpy.mock.calls.length
      for (let step = 0; step < 6; step += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(200) })
        act(() => { fakePopout.flushRaf() })
      }
      expect(rvfcSpy.mock.calls.length).toBeGreaterThan(rvfcBeforeFallbackSpin)

      // Path B: Handle dropped during pause re-registers promptly when playback resumes (`playing`).
      Object.defineProperty(commentaryVideo, 'paused', { configurable: true, value: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(300) })
      const rvfcBeforeResume = rvfcSpy.mock.calls.length
      Object.defineProperty(commentaryVideo, 'paused', { configurable: true, value: false })
      act(() => { commentaryVideo.dispatchEvent(new Event('playing')) })
      expect(rvfcSpy.mock.calls.length).toBeGreaterThan(rvfcBeforeResume)

      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps .pip-parked off .is-live on Windows while secondary popout still mirrors live frames across role swap', async () => {
    vi.stubGlobal('streamSyncer', { ...window.streamSyncer, platform: 'win32' })
    const fakePopout = createFakePopoutWindow()
    vi.spyOn(window, 'open').mockReturnValue(fakePopout.window)
    const previewCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage: vi.fn(), fillRect: vi.fn(), fillStyle: '#000' } as unknown as CanvasRenderingContext2D)

    try {
      const { session, container, unmount } = await mountDualSources()
      const official = session.engine.element('official')
      const commentary = session.engine.element('commentary')
      await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

      fireEvent.click(screen.getByRole('button', { name: '弹出到独立窗口' }))
      const parked = container.querySelector<HTMLElement>('.pip-parked')!
      expect(parked).not.toBeNull()
      expect(parked.classList.contains('is-live')).toBe(false)
      expect(parked.contains(commentary)).toBe(true)
      expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(commentary, 0, 0, 1280, 720)

      // Swap roles from inside the popout: parked host stays non-live and popout switches to official.
      fakePopout.drawImageSpy.mockClear()
      fireEvent.click(within(fakePopout.document.body).getByRole('button', { name: '将解说切换为主画面' }))
      await waitFor(() => expect(session.snapshot.mainRole).toBe('commentary'))
      expect(parked.classList.contains('is-live')).toBe(false)
      expect(parked.contains(official)).toBe(true)
      expect(fakePopout.drawImageSpy).toHaveBeenCalledWith(official, 0, 0, 1280, 720)

      unmount()
    } finally {
      previewCtxSpy.mockRestore()
    }
  })
})
