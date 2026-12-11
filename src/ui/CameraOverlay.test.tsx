import { createRef } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CAMERA_WINDOW, type CameraConfig } from '../app/camera'
import { CameraOverlay } from './CameraOverlay'

const context = vi.hoisted(() => ({
  video: null as unknown as HTMLVideoElement,
  compare: vi.fn(),
  setInteraction: vi.fn(),
  lastUpscaleArgs: null as null | { cssWidth: number; cssHeight: number; deferResize?: boolean },
  notifyFallbackPainted: vi.fn(),
  rafCallback: null as null | (() => void),
  rafActive: false,
  canvas: { current: null as HTMLCanvasElement | null },
  displayCanvas: { current: null as HTMLCanvasElement | null },
  needsFallbackPaint: false,
  state: {
    supported: true,
    mode: 'webgpu' as '2d' | 'webgpu',
    tier: 'quality' as 'off' | 'performance' | 'quality',
    reason: 'active',
    sourceWidth: 226,
    sourceHeight: 128,
    outputWidth: 312,
    outputHeight: 177,
    scale: 312 / 226,
    effectiveTier: 'quality' as 'off' | 'performance' | 'quality',
    compareOriginal: false,
  },
}))

vi.mock('../app/SessionContext', () => ({
  useSession: () => ({ engine: { element: () => context.video } }),
  useSessionSnapshot: () => ({
    settings: { danmaku: { danmakuOverCamera: true } },
    media: { commentary: { descriptor: { input: 'fixture' } } },
  }),
}))
vi.mock('../app/hooks', () => ({
  useAnimationFrame: (callback: () => void, active: boolean) => {
    context.rafCallback = active ? callback : null
    context.rafActive = active
  },
}))
vi.mock('./useCameraUpscale', () => ({
  useCameraUpscale: (_config: CameraConfig, cssWidth: number, cssHeight: number, deferResize?: boolean) => {
    context.lastUpscaleArgs = { cssWidth, cssHeight, deferResize }
    return {
      canvas: context.canvas,
      displayCanvas: context.displayCanvas,
      canvasKey: '0:quality:g:1',
      active: true,
      needsFallbackPaint: context.needsFallbackPaint,
      notifyFallbackPainted: context.notifyFallbackPainted,
      state: context.state,
      setCompareOriginal: context.compare,
      setInteraction: context.setInteraction,
    }
  },
}))

const config: CameraConfig = {
  crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.2 }, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 1,
}

function mount(extra: { onQuickSwitch?: (keyCode?: string) => void } = {}) {
  const stageRef = createRef<HTMLDivElement>()
  stageRef.current = document.createElement('div')
  Object.defineProperties(stageRef.current, { clientWidth: { value: 1440 }, clientHeight: { value: 810 } })
  const onWindow = vi.fn()
  const onUpscaleState = vi.fn()
  const view = render(
    <CameraOverlay
      config={config}
      stageRef={stageRef}
      onWindow={onWindow}
      onUpscaleState={onUpscaleState}
      onQuickSwitch={extra.onQuickSwitch}
    />,
  )
  const overlay = screen.getByRole('group', { name: /主播摄像头小窗/ })
  const body = overlay.querySelector<HTMLElement>('.camera-body')!
  return { ...view, overlay, body, onWindow, onUpscaleState, stageRef }
}

class FakePointerEvent extends MouseEvent {
  readonly pointerId: number
  readonly pointerType: string
  readonly isPrimary: boolean
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
    this.pointerType = init.pointerType ?? 'mouse'
    this.isPrimary = init.isPrimary ?? true
  }
}

beforeEach(() => {
  vi.stubGlobal('PointerEvent', FakePointerEvent)
  context.video = document.createElement('video')
  Object.defineProperties(context.video, {
    videoWidth: { configurable: true, value: 1920 },
    videoHeight: { configurable: true, value: 1080 },
    readyState: { configurable: true, value: 4 },
  })
  context.state = {
    supported: true,
    mode: 'webgpu',
    tier: 'quality',
    reason: 'active',
    sourceWidth: 226,
    sourceHeight: 128,
    outputWidth: 312,
    outputHeight: 177,
    scale: 312 / 226,
    effectiveTier: 'quality',
    compareOriginal: false,
  }
  context.needsFallbackPaint = false
  context.rafCallback = null
  context.rafActive = false
  context.compare.mockReset()
  context.setInteraction.mockReset()
  context.lastUpscaleArgs = null
  context.notifyFallbackPainted.mockReset()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('camera overlay square corners, drag, and S5 quick-switch without original comparison', () => {
  it('renders zero rounded corners even with legacy persisted radius and never triggers compareOriginal on press or KeyO', () => {
    const legacyConfig = { ...config, window: { ...config.window, radius: 14 } }
    const stageRef = { current: document.createElement('div') }
    Object.defineProperties(stageRef.current, { clientWidth: { value: 1440 }, clientHeight: { value: 810 } })
    const onWindow = vi.fn()
    const onUpscaleState = vi.fn()
    render(<CameraOverlay config={legacyConfig} stageRef={stageRef} onWindow={onWindow} onUpscaleState={onUpscaleState} />)
    const overlay = screen.getByRole('group', { name: /主播摄像头小窗/ })
    const body = overlay.querySelector('.camera-body') as HTMLElement

    expect(body.style.borderRadius).toBe('0px')
    expect((overlay.querySelector('.camera-canvas') as HTMLElement).style.borderRadius).toBe('0px')
    expect((overlay.querySelector('.camera-canvas-gpu') as HTMLElement).style.borderRadius).toBe('0px')

    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    expect(overlay).toHaveFocus()
    expect(context.compare).not.toHaveBeenCalled()
    expect(overlay.querySelector('.camera-canvas-gpu')).toBeVisible()
    expect(overlay.querySelector('.camera-canvas:not(.camera-canvas-gpu)')).not.toBeVisible()
    fireEvent.pointerUp(body, { pointerId: 1, clientX: 100, clientY: 100 })
    expect(onWindow).not.toHaveBeenCalled()
    expect(onUpscaleState).toHaveBeenLastCalledWith(context.state)

    for (const shiftKey of [false, true]) {
      const keyEvent = new KeyboardEvent('keydown', { key: shiftKey ? 'O' : 'o', code: 'KeyO', shiftKey, bubbles: true, cancelable: true })
      fireEvent(overlay, keyEvent)
      expect(keyEvent.defaultPrevented).toBe(false)
      expect(context.compare).not.toHaveBeenCalled()
    }
  })

  it('distinguishes click quick-switch from >=4px drag and ignores resize handle clicks', () => {
    vi.useFakeTimers()
    const onQuickSwitch = vi.fn()
    const { overlay, body, onWindow } = mount({ onQuickSwitch })

    // 1. Stationary click (even after >= 220ms) -> triggers quick-switch without any original comparison.
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(context.compare).not.toHaveBeenCalled()
    fireEvent.pointerUp(body, { pointerId: 1, clientX: 101, clientY: 101 })
    const click1 = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click1, 'pointerId', { value: 1 })
    fireEvent(body, click1)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)

    act(() => { vi.advanceTimersByTime(10) })

    // 2. Drag >= 4px moves window and suppresses trailing click.
    fireEvent.pointerDown(body, { button: 0, pointerId: 2, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(body, { pointerId: 2, clientX: 172, clientY: 100 })
    fireEvent.pointerUp(body, { pointerId: 2, clientX: 172, clientY: 100 })
    const dragClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(dragClick, 'pointerId', { value: 2 })
    fireEvent(body, dragClick)
    expect(onWindow).toHaveBeenCalledWith(expect.objectContaining({ x: config.window.x + 0.05 }))
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)

    // 3. Resize handle does not trigger quick-switch or compare.
    fireEvent.pointerDown(overlay.querySelector('.camera-resize')!, { button: 0, pointerId: 3, clientX: 100, clientY: 100 })
    fireEvent.pointerUp(overlay.querySelector('.camera-resize')!, { pointerId: 3, clientX: 100, clientY: 100 })
    expect(context.compare).not.toHaveBeenCalled()
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
  })

  it.each(['cancel', 'capture', 'blur', 'window'] as const)('cancels an active drag cleanly after %s without triggering quick-switch', (reason) => {
    const onQuickSwitch = vi.fn()
    const { overlay, body, onWindow } = mount({ onQuickSwitch })
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    if (reason === 'cancel') fireEvent.pointerCancel(body, { pointerId: 1 })
    if (reason === 'capture') fireEvent.lostPointerCapture(body, { pointerId: 1 })
    if (reason === 'blur') fireEvent.blur(overlay)
    if (reason === 'window') fireEvent.blur(window)
    const cancelledClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(cancelledClick, 'pointerId', { value: 1 })
    fireEvent(body, cancelledClick)
    expect(onQuickSwitch).not.toHaveBeenCalled()
    expect(onWindow).not.toHaveBeenCalled()
  })

  it('handles multi-pointer interleaving with and without click.pointerId, including second finger releasing outside overlay', () => {
    vi.useFakeTimers()
    const onQuickSwitch = vi.fn()
    const { body } = mount({ onQuickSwitch })

    // Pointer 10 presses; pointer 11 presses on body and releases outside (window pointerup), no click from 11.
    fireEvent.pointerDown(body, { button: 0, pointerId: 10, clientX: 100, clientY: 100 })
    fireEvent.pointerDown(body, { button: 0, pointerId: 11, clientX: 120, clientY: 110 })
    fireEvent.pointerUp(window, { pointerId: 11, clientX: 500, clientY: 500 })
    // Unattributed click while pointer 10 is active or overlapping is rejected.
    fireEvent.click(body)
    expect(onQuickSwitch).not.toHaveBeenCalled()
    // Ignored pointer 11 click with pointerId is rejected.
    const click11 = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click11, 'pointerId', { value: 11 })
    fireEvent(body, click11)
    expect(onQuickSwitch).not.toHaveBeenCalled()

    // Pointer 10 finishes a valid short tap with matching pointerId -> succeeds!
    fireEvent.pointerUp(body, { pointerId: 10, clientX: 101, clientY: 100 })
    const click10 = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click10, 'pointerId', { value: 10 })
    fireEvent(body, click10)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
  })

  it('keeps GPU canvas visible during delayed RAF 2D fallback paint until video becomes ready and paints 2D', () => {
    Object.defineProperty(context.video, 'readyState', { configurable: true, value: 1 })
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as RenderingContext)
    context.needsFallbackPaint = true
    const { overlay } = mount()

    // Initial layout pass skipped 2D draw because readyState < 2: GPU canvas remains visible and handoff NOT confirmed!
    expect(overlay.querySelector('.camera-canvas-gpu')).toBeVisible()
    expect(drawImage).not.toHaveBeenCalled()
    expect(context.notifyFallbackPainted).not.toHaveBeenCalled()
    expect(context.rafActive).toBe(true)

    // Next RAF tick finds video ready -> paints 2D -> confirms fallback painted!
    Object.defineProperty(context.video, 'readyState', { configurable: true, value: 4 })
    act(() => { context.rafCallback?.() })
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect(context.notifyFallbackPainted).toHaveBeenCalledTimes(1)
  })

  it('updates screen aspect after loadedmetadata and resize when mounted before video dimensions exist', () => {
    Object.defineProperties(context.video, {
      videoWidth: { configurable: true, value: 0 },
      videoHeight: { configurable: true, value: 0 },
    })
    const { overlay } = mount()
    const widthPx = config.window.width * 1440
    const initialHeight = widthPx / ((config.crop.w / config.crop.h) * (16 / 9))
    expect(Number.parseFloat(overlay.style.height)).toBeCloseTo(initialHeight, 2)

    Object.defineProperties(context.video, {
      videoWidth: { configurable: true, value: 720 },
      videoHeight: { configurable: true, value: 1280 },
    })
    act(() => { context.video.dispatchEvent(new Event('loadedmetadata')) })
    const portraitHeight = widthPx / ((config.crop.w / config.crop.h) * (720 / 1280))
    expect(Number.parseFloat(overlay.style.height)).toBeCloseTo(portraitHeight, 2)

    Object.defineProperties(context.video, {
      videoWidth: { configurable: true, value: 1280 },
      videoHeight: { configurable: true, value: 960 },
    })
    act(() => { context.video.dispatchEvent(new Event('resize')) })
    const fourByThreeHeight = widthPx / ((config.crop.w / config.crop.h) * (1280 / 960))
    expect(Number.parseFloat(overlay.style.height)).toBeCloseTo(fourByThreeHeight, 2)
  })
  it('gates steady-state 2D fallback draws to new decoded video frames instead of redrawing on every display tick', () => {
    context.state = { ...context.state, mode: '2d', tier: 'off', effectiveTier: 'off' }
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as RenderingContext)
    let rvfcCb: ((now: number, meta: VideoFrameCallbackMetadata) => void) | null = null
    Object.defineProperty(context.video, 'requestVideoFrameCallback', {
      configurable: true,
      value: vi.fn((cb: (now: number, meta: VideoFrameCallbackMetadata) => void) => {
        rvfcCb = cb
        return 1
      }),
    })
    Object.defineProperty(context.video, 'cancelVideoFrameCallback', {
      configurable: true,
      value: vi.fn(),
    })

    mount()
    // Initial layout paint draws once; rAF loop stays inactive because rVFC drives 2D frames.
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect(context.rafActive).toBe(false)

    // Only a fresh rVFC frame triggers a new draw.
    act(() => { rvfcCb?.(100, { mediaTime: 1, presentedFrames: 2 } as VideoFrameCallbackMetadata) })
    expect(drawImage).toHaveBeenCalledTimes(2)
  })

  it('coalesces move-drag translate3d to animation frames, skips layout reads while dragging, and defers upscale resize until handle release', () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const { overlay, body, onWindow } = mount()
    const handles = overlay.querySelector<HTMLElement>('.camera-handles')!
    const gbcrSpy = vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue({
      left: 28, top: 600, right: 344, bottom: 718, width: 316, height: 118, x: 28, y: 600, toJSON: () => ({}),
    } as DOMRect)

    // Move drag: multiple pointermove bursts before rAF produce a single translate3d write and zero layout reads.
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 650 })
    gbcrSpy.mockClear()
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 120, clientY: 640 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 145, clientY: 625 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 172, clientY: 610 })
    expect(context.setInteraction).toHaveBeenCalledWith({ dragging: true, resizing: false })
    expect(gbcrSpy).not.toHaveBeenCalled()
    expect(body.style.transform).toBe('')
    expect(rafQueue).toHaveLength(1)

    act(() => { rafQueue.shift()!(16) })
    expect(body.style.transform).toMatch(/^translate3d\(72px, -40px, 0\)$/)
    expect(handles.style.transform).toBe(body.style.transform)

    fireEvent.pointerUp(window, { pointerId: 1, clientX: 172, clientY: 610 })
    expect(body.style.transform).toBe('')
    expect(handles.style.transform).toBe('')
    expect(context.setInteraction).toHaveBeenLastCalledWith({ dragging: false, resizing: false })
    expect(onWindow).toHaveBeenCalledTimes(1)

    // Resize drag: sets deferResize=true & keeps settled dimensions stable for useCameraUpscale until pointerup.
    // Default camera starts at the bottom-left corner, so drag the top-right (ne) handle outward.
    const initialCssWidth = context.lastUpscaleArgs!.cssWidth
    const ne = overlay.querySelector<HTMLElement>('.camera-handle-ne')!
    fireEvent.pointerDown(ne, { button: 0, pointerId: 2, clientX: 344, clientY: 600 })
    expect(context.setInteraction).toHaveBeenLastCalledWith({ dragging: true, resizing: true })
    expect(context.lastUpscaleArgs?.deferResize).toBe(true)
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 544, clientY: 500 })
    act(() => { while (rafQueue.length) rafQueue.shift()!(32) })
    expect(Number.parseFloat(overlay.style.width)).toBeGreaterThan(initialCssWidth + 100)
    expect(context.lastUpscaleArgs?.cssWidth).toBe(initialCssWidth)
    expect(context.lastUpscaleArgs?.deferResize).toBe(true)

    fireEvent.pointerUp(window, { pointerId: 2, clientX: 544, clientY: 500 })
    expect(context.setInteraction).toHaveBeenLastCalledWith({ dragging: false, resizing: false })
    expect(context.lastUpscaleArgs?.deferResize).toBe(false)
  })

  it('drives steady-state 2D fallback via requestVideoFrameCallback instead of spinning requestAnimationFrame', () => {
    context.state = { ...context.state, mode: '2d', tier: 'off', reason: 'off', effectiveTier: 'off' }
    let vfcCb: VideoFrameRequestCallback | null = null
    const requestVfc = vi.fn((cb: VideoFrameRequestCallback) => { vfcCb = cb; return 1 })
    const cancelVfc = vi.fn()
    Object.defineProperties(context.video, {
      requestVideoFrameCallback: { configurable: true, value: requestVfc },
      cancelVideoFrameCallback: { configurable: true, value: cancelVfc },
    })
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as RenderingContext)

    const view = mount()
    expect(context.rafActive).toBe(false)
    expect(requestVfc).toHaveBeenCalledTimes(1)
    const initialDraws = drawImage.mock.calls.length

    act(() => { vfcCb?.(16, { mediaTime: 1, presentedFrames: 1 } as VideoFrameCallbackMetadata) })
    expect(drawImage).toHaveBeenCalledTimes(initialDraws + 1)
    expect(requestVfc).toHaveBeenCalledTimes(2)

    view.unmount()
    expect(cancelVfc).toHaveBeenCalledWith(1)
  })
})
