import { createRef } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CAMERA_WINDOW, type CameraConfig } from '../app/camera'
import type { Session, SessionSnapshot } from '../app/session'
import { DEFAULT_SETTINGS } from '../app/settings'
import type { GpuContext, GpuDevice } from '../media/upscale/gpu'
import { CameraOverlay } from './CameraOverlay'

const harness = vi.hoisted(() => ({
  session: null as unknown as Session,
  snapshot: null as unknown as SessionSnapshot,
  rafCallback: null as null | (() => void),
  rafActive: false,
}))

vi.mock('../app/SessionContext', () => ({
  useSession: () => harness.session,
  useSessionSnapshot: () => harness.snapshot,
}))

vi.mock('../app/hooks', () => ({
  useAnimationFrame: (callback: () => void, active: boolean) => {
    harness.rafCallback = active ? callback : null
    harness.rafActive = active
  },
}))

vi.mock('../media/upscale/temporal', async importOriginal => {
  const original = await importOriginal<typeof import('../media/upscale/temporal')>()
  return {
    ...original,
    TemporalCleaner: {
      create: async () => ({
        prepare: vi.fn(),
        releaseWorkingSet: vi.fn(),
        invalidate: vi.fn(),
        dispose: vi.fn(),
        encode: (_: unknown, source: unknown) => source,
      }),
    },
  }
})

describe('CameraOverlay + useCameraUpscale + CameraUpscaler 2D handoff ordering', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    harness.rafCallback = null
    harness.rafActive = false
  })

  it('orders delayed RAF 2D draw, DOM visibility switch to 2D, and GPU backing-size resize strictly', async () => {
    const events: string[] = []
    let readyState = 4
    let nextVfcId = 1
    const vfcCallbacks = new Map<number, VideoFrameRequestCallback>()
    const fireVideoFrames = (now: number, metadata: VideoFrameCallbackMetadata): void => {
      const pending = [...vfcCallbacks.entries()]
      vfcCallbacks.clear()
      for (const [, cb] of pending) cb(now, metadata)
    }
    const video = document.createElement('video')
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 },
      readyState: { configurable: true, get: () => readyState },
      paused: { configurable: true, value: false },
      seeking: { configurable: true, value: false },
      currentTime: { configurable: true, value: 1 },
      requestVideoFrameCallback: {
        configurable: true,
        value: vi.fn((cb: VideoFrameRequestCallback) => {
          const id = nextVfcId++
          vfcCallbacks.set(id, cb)
          return id
        }),
      },
      cancelVideoFrameCallback: {
        configurable: true,
        value: vi.fn((id: number) => { vfcCallbacks.delete(id) }),
      },
    })

    harness.session = {
      engine: {
        element: () => video,
        playbackRevisions: () => ({ generation: 1, observationRevision: 1, discontinuities: 0, seekRevision: 0 }),
      },
      notice: vi.fn(),
      updateSettings: vi.fn(),
    } as unknown as Session
    harness.snapshot = {
      settings: { ...DEFAULT_SETTINGS, cameraUpscale: 'performance', danmaku: { ...DEFAULT_SETTINGS.danmaku, danmakuOverCamera: true } },
      pipPresentationReduced: false,
      media: { commentary: { descriptor: { input: 'fixture-handoff' } } },
    } as unknown as SessionSnapshot

    const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() }
    const pipeline = { getBindGroupLayout: vi.fn(() => ({})) }
    const device: GpuDevice = {
      features: { has: () => false },
      lost: new Promise(() => {}),
      queue: { writeBuffer: vi.fn(), writeTexture: vi.fn(), submit: vi.fn(), onSubmittedWorkDone: vi.fn(() => Promise.resolve()) },
      createBuffer: vi.fn(() => ({ mapAsync: vi.fn(), getMappedRange: vi.fn(() => new ArrayBuffer(16)), unmap: vi.fn(), destroy: vi.fn() })),
      createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createRenderPipelineAsync: vi.fn(async () => pipeline),
      createComputePipelineAsync: vi.fn(async () => pipeline),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: vi.fn(() => pass),
        beginComputePass: vi.fn(),
        resolveQuerySet: vi.fn(),
        copyBufferToBuffer: vi.fn(),
        copyTextureToTexture: vi.fn(),
        copyTextureToBuffer: vi.fn(),
        finish: vi.fn(() => ({})),
      })),
      createQuerySet: vi.fn(() => ({ destroy: vi.fn() })),
      importExternalTexture: vi.fn(() => ({})),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      destroy: vi.fn(),
    }
    const webgpuContext: GpuContext = {
      configure: vi.fn(),
      unconfigure: vi.fn(),
      getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
    }
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => ({
          features: device.features,
          info: { vendor: 'test', architecture: 'test', device: 'test', description: 'test' },
          requestDevice: vi.fn(async () => device),
        })),
        getPreferredCanvasFormat: () => 'rgba8unorm',
      },
    })

    const drawImage = vi.fn(() => { events.push('2d-drawImage') })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string) => {
      if (type === 'webgpu') return webgpuContext as unknown as RenderingContext
      if (type === '2d') return { drawImage } as unknown as RenderingContext
      return null
    })

    const stageRef = createRef<HTMLDivElement>()
    stageRef.current = document.createElement('div')
    Object.defineProperties(stageRef.current, { clientWidth: { value: 1440 }, clientHeight: { value: 810 } })

    const baseConfig: CameraConfig = {
      crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
      window: DEFAULT_CAMERA_WINDOW,
      enabled: true,
      updatedAt: 1,
    }
    const view = render(<CameraOverlay config={baseConfig} stageRef={stageRef} onWindow={vi.fn()} />)
    const overlay = screen.getByRole('group', { name: /主播摄像头小窗/ })

    await waitFor(() => expect(overlay).toHaveAttribute('data-upscale-mode', 'webgpu'))
    const gpuCanvas = overlay.querySelector<HTMLCanvasElement>('.camera-canvas-gpu')!
    const fallbackCanvas = overlay.querySelector<HTMLCanvasElement>('.camera-canvas:not(.camera-canvas-gpu)')!
    expect(gpuCanvas).toBeVisible()
    expect(fallbackCanvas).not.toBeVisible()

    // Instrument backing width setter on the live GPU canvas and observe DOM visibility commit.
    const widthDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!
    let visibilityAtWidthSet: { gpu: string; fallback: string } | null = null
    Object.defineProperty(gpuCanvas, 'width', {
      configurable: true,
      get() { return widthDesc.get!.call(this) },
      set(next: number) {
        visibilityAtWidthSet = { gpu: this.style.visibility, fallback: fallbackCanvas.style.visibility }
        events.push(`gpu-width-set:${next}`)
        widthDesc.set!.call(this, next)
      },
    })
    const observer = new MutationObserver(() => {
      if (gpuCanvas.style.visibility === 'hidden' && fallbackCanvas.style.visibility === '') {
        events.push('dom-switched-to-2d')
      }
    })
    observer.observe(gpuCanvas, { attributes: true, attributeFilter: ['style'] })
    drawImage.mockClear()
    events.length = 0

    // Resize camera window, trigger prepareResources while readyState=4, then drop readyState=1 before
    // React commits painting-2d so initial useLayoutEffect skips drawImage and waits for delayed RAF!
    const largerConfig: CameraConfig = {
      ...baseConfig,
      window: { ...baseConfig.window, width: 0.44 },
    }
    view.rerender(<CameraOverlay config={largerConfig} stageRef={stageRef} onWindow={vi.fn()} />)
    act(() => {
      readyState = 4
      fireVideoFrames(200, { mediaTime: 2.0, presentedFrames: 3 } as VideoFrameCallbackMetadata)
      readyState = 1
    })

    // Layout effect saw readyState=1 -> ZERO 2D draw, GPU canvas STILL visible, ZERO gpu-width-set!
    expect(drawImage).not.toHaveBeenCalled()
    expect(gpuCanvas).toBeVisible()
    expect(events.filter(e => e.startsWith('gpu-width-set'))).toEqual([])
    expect(harness.rafActive).toBe(true)

    // Now video becomes ready and RAF ticks -> 2D draws, DOM switches to 2D, THEN GPU width is resized!
    readyState = 4
    await act(async () => {
      harness.rafCallback?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(events.some(e => e.startsWith('gpu-width-set:'))).toBe(true))

    const drawIdx = events.indexOf('2d-drawImage')
    const domIdx = events.indexOf('dom-switched-to-2d')
    const widthIdx = events.findIndex(e => e.startsWith('gpu-width-set:'))
    expect(drawIdx).toBeGreaterThanOrEqual(0)
    expect(domIdx).toBeGreaterThan(drawIdx)
    expect(widthIdx).toBeGreaterThan(domIdx)
    expect(visibilityAtWidthSet).toEqual({ gpu: 'hidden', fallback: '' })

    // Once new generation presents, GPU canvas becomes visible again.
    await waitFor(() => expect(overlay).toHaveAttribute('data-upscale-mode', 'webgpu'))
    expect(gpuCanvas).toBeVisible()
    observer.disconnect()
  })
})
