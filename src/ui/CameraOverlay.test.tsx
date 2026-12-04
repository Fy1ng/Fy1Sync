import { createRef } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CAMERA_WINDOW, type CameraConfig } from '../app/camera'
import { CameraOverlay } from './CameraOverlay'

const context = vi.hoisted(() => ({
  video: null as unknown as HTMLVideoElement,
  compare: vi.fn(),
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
  useCameraUpscale: () => ({
    canvas: context.canvas,
    displayCanvas: context.displayCanvas,
    canvasKey: '0:quality:g:1',
    active: true,
    needsFallbackPaint: context.needsFallbackPaint,
    notifyFallbackPainted: context.notifyFallbackPainted,
    state: context.state,
    setCompareOriginal: context.compare,
  }),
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
  context.notifyFallbackPainted.mockReset()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('camera original comparison and S5 quick-switch coexistence', () => {
  it('holds the GPU comparison on the body without changing either canvas visibility or position when quick-switch is absent', () => {
    const { overlay, body, onWindow, onUpscaleState } = mount()
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    expect(context.compare).toHaveBeenLastCalledWith(true)
    expect(overlay).toHaveFocus()
    expect(overlay.querySelector('.camera-canvas-gpu')).toBeVisible()
    expect(overlay.querySelector('.camera-canvas:not(.camera-canvas-gpu)')).not.toBeVisible()
    fireEvent.pointerUp(body, { pointerId: 1, clientX: 100, clientY: 100 })
    expect(context.compare).toHaveBeenLastCalledWith(false)
    expect(onWindow).not.toHaveBeenCalled()
    expect(onUpscaleState).toHaveBeenLastCalledWith(context.state)
  })

  it('preserves dragging, releases active pointer comparison once drag threshold is crossed, and ignores resize handle and Shift+O', () => {
    vi.useFakeTimers()
    const onQuickSwitch = vi.fn()
    const { overlay, body, onWindow } = mount({ onQuickSwitch })
    // Hold >= 220ms to enter pointer comparison, then drag >= 4px -> comparison releases immediately while click stays suppressed.
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    act(() => { vi.advanceTimersByTime(220) })
    expect(context.compare).toHaveBeenLastCalledWith(true)
    fireEvent.pointerMove(body, { pointerId: 1, clientX: 172, clientY: 100 })
    expect(context.compare).toHaveBeenLastCalledWith(false)
    fireEvent.pointerUp(body, { pointerId: 1, clientX: 172, clientY: 100 })
    const dragClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(dragClick, 'pointerId', { value: 1 })
    fireEvent(body, dragClick)
    expect(onWindow).toHaveBeenCalledWith(expect.objectContaining({ x: config.window.x + 0.05 }))
    expect(onQuickSwitch).not.toHaveBeenCalled()

    context.compare.mockClear()
    fireEvent.pointerDown(overlay.querySelector('.camera-resize')!, { button: 0, pointerId: 2, clientX: 100, clientY: 100 })
    expect(context.compare).not.toHaveBeenCalledWith(true)
    fireEvent.pointerUp(overlay.querySelector('.camera-resize')!, { pointerId: 2, clientX: 100, clientY: 100 })

    // Shift+O must not activate comparison or consume the shortcut.
    context.compare.mockClear()
    const shiftO = new KeyboardEvent('keydown', { key: 'O', code: 'KeyO', shiftKey: true, bubbles: true, cancelable: true })
    fireEvent(overlay, shiftO)
    expect(shiftO.defaultPrevented).toBe(false)
    expect(context.compare).not.toHaveBeenCalledWith(true)
  })

  it('keeps the comparison held until both pointer and O are released', () => {
    const { overlay, body } = mount()
    fireEvent.pointerDown(body, { button: 0, pointerId: 1 })
    fireEvent.keyDown(overlay, { key: 'o', code: 'KeyO' })
    fireEvent.keyUp(overlay, { key: 'o', code: 'KeyO' })
    expect(context.compare).toHaveBeenLastCalledWith(true)
    fireEvent.pointerUp(body, { pointerId: 1 })
    expect(context.compare).toHaveBeenLastCalledWith(false)
    fireEvent.keyDown(overlay, { key: 'o', code: 'KeyO' })
    expect(context.compare).toHaveBeenLastCalledWith(true)
    fireEvent.keyUp(overlay, { key: 'o', code: 'KeyO' })
    expect(context.compare).toHaveBeenLastCalledWith(false)
  })

  it.each(['cancel', 'capture', 'blur', 'window'] as const)('restores presentation after %s', (reason) => {
    const { overlay, body } = mount()
    fireEvent.pointerDown(body, { button: 0, pointerId: 1 })
    if (reason === 'cancel') fireEvent.pointerCancel(body, { pointerId: 1 })
    if (reason === 'capture') fireEvent.lostPointerCapture(body, { pointerId: 1 })
    if (reason === 'blur') fireEvent.blur(overlay)
    if (reason === 'window') fireEvent.blur(window)
    expect(context.compare).toHaveBeenLastCalledWith(false)
  })

  it('distinguishes <220ms quick-switch click, >=220ms long-press compare, >=4px drag, and timestamp fallback when onQuickSwitch is active', () => {
    vi.useFakeTimers()
    const onQuickSwitch = vi.fn()
    const { body, onWindow } = mount({ onQuickSwitch })

    // 1. Quick click (< 220ms, < 4px) -> triggers quick-switch with zero compare flash!
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    expect(context.compare).not.toHaveBeenCalledWith(true)
    act(() => { vi.advanceTimersByTime(80) })
    fireEvent.pointerUp(body, { pointerId: 1, clientX: 101, clientY: 101 })
    const click1 = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click1, 'pointerId', { value: 1 })
    fireEvent(body, click1)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
    expect(context.compare).not.toHaveBeenCalledWith(true)

    act(() => { vi.advanceTimersByTime(10) })

    // 2. Stationary long press (>= 220ms) -> enters compare-original and suppresses trailing click!
    fireEvent.pointerDown(body, { button: 0, pointerId: 2, clientX: 100, clientY: 100 })
    act(() => { vi.advanceTimersByTime(220) })
    expect(context.compare).toHaveBeenLastCalledWith(true)
    fireEvent.pointerUp(body, { pointerId: 2, clientX: 100, clientY: 100 })
    expect(context.compare).toHaveBeenLastCalledWith(false)
    const click2 = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click2, 'pointerId', { value: 2 })
    fireEvent(body, click2)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)

    act(() => { vi.advanceTimersByTime(10) })

    // 3. Drag >= 4px before 220ms cancels hold timer without comparing or switching.
    context.compare.mockClear()
    fireEvent.pointerDown(body, { button: 0, pointerId: 3, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(body, { pointerId: 3, clientX: 150, clientY: 100 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(context.compare).not.toHaveBeenCalledWith(true)
    fireEvent.pointerUp(body, { pointerId: 3, clientX: 150, clientY: 100 })
    fireEvent.click(body)
    expect(onWindow).toHaveBeenCalledTimes(1)
    expect(onQuickSwitch).toHaveBeenCalledTimes(1)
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

  it('retains click suppression when mode leaves webgpu mid-hold and ignores KeyO outside webgpu mode', () => {
    vi.useFakeTimers()
    const onQuickSwitch = vi.fn()
    const { rerender, overlay, body, stageRef } = mount({ onQuickSwitch })

    fireEvent.pointerDown(body, { button: 0, pointerId: 20, clientX: 100, clientY: 100 })
    act(() => { vi.advanceTimersByTime(220) })
    expect(context.compare).toHaveBeenLastCalledWith(true)

    // Mode drops to 2d mid-hold: comparison clears, yet releasing pointer 20 must STILL suppress quick-switch!
    context.state = { ...context.state, mode: '2d', tier: 'off', effectiveTier: 'off' }
    rerender(<CameraOverlay config={config} stageRef={stageRef} onWindow={vi.fn()} onQuickSwitch={onQuickSwitch} />)
    fireEvent.pointerUp(body, { pointerId: 20, clientX: 100, clientY: 100 })
    const click20 = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click20, 'pointerId', { value: 20 })
    fireEvent(body, click20)
    expect(onQuickSwitch).not.toHaveBeenCalled()

    // KeyO in 2d mode must not consume the event or invoke compare(true).
    context.compare.mockClear()
    const keyEvent = new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', bubbles: true, cancelable: true })
    fireEvent(overlay, keyEvent)
    expect(keyEvent.defaultPrevented).toBe(false)
    expect(context.compare).not.toHaveBeenCalledWith(true)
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
})
