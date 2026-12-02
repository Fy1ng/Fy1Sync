import { afterEach, describe, expect, it, vi } from 'vitest'
import { CameraUpscaler } from './renderer'
import type { GpuContext, GpuDevice, GpuEntry } from './gpu'

function makeWebGpuHarness(options: { throwOnDispose?: boolean } = {}) {
  let resolveLost!: (info: { reason: string; message: string }) => void
  const lost = new Promise<{ reason: string; message: string }>((resolve) => { resolveLost = resolve })
  const listeners = new Map<string, Set<(event: { error: { message: string } }) => void>>()
  const destroyTexture = vi.fn()
  const destroyBuffer = vi.fn()
  const deviceDestroy = vi.fn(() => { if (options.throwOnDispose) throw new Error('device already lost') })
  const unconfigure = vi.fn(() => { if (options.throwOnDispose) throw new Error('context already lost') })

  const device: GpuDevice = {
    features: { has: () => false },
    lost,
    queue: {
      writeBuffer: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
    },
    createBuffer: vi.fn(() => ({ mapAsync: vi.fn(), getMappedRange: vi.fn(), unmap: vi.fn(), destroy: destroyBuffer })),
    createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: destroyTexture })),
    createSampler: vi.fn(() => ({})),
    createShaderModule: vi.fn(() => ({})),
    createRenderPipelineAsync: vi.fn(async () => ({ getBindGroupLayout: vi.fn(() => ({})) })),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => ({ setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() })),
      resolveQuerySet: vi.fn(),
      copyBufferToBuffer: vi.fn(),
      copyTextureToTexture: vi.fn(),
      copyTextureToBuffer: vi.fn(),
      finish: vi.fn(() => ({})),
    })),
    createQuerySet: vi.fn(() => ({ destroy: vi.fn() })),
    importExternalTexture: vi.fn(() => ({})),
    addEventListener: vi.fn((name, listener) => {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name)!.add(listener)
    }),
    removeEventListener: vi.fn((name, listener) => {
      listeners.get(name)?.delete(listener)
    }),
    destroy: deviceDestroy,
  }

  const context: GpuContext = {
    configure: vi.fn(),
    unconfigure,
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
  }

  const gpu: GpuEntry = {
    requestAdapter: vi.fn(async () => ({
      features: { has: () => false },
      info: { vendor: 'test', architecture: 'test', device: 'test', description: 'test' },
      requestDevice: vi.fn(async () => device),
    })),
    getPreferredCanvasFormat: () => 'bgra8unorm',
  }

  Object.defineProperty(navigator, 'gpu', { configurable: true, value: gpu })
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as RenderingContext)
  const video = document.createElement('video')
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: 1920 },
    videoHeight: { configurable: true, value: 1080 },
    readyState: { configurable: true, value: 4 },
    paused: { configurable: true, value: false },
  })
  const cancelVfc = vi.fn()
  Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: vi.fn(() => 42) })
  Object.defineProperty(video, 'cancelVideoFrameCallback', { configurable: true, value: cancelVfc })

  return {
    canvas,
    video,
    device,
    listeners,
    cancelVfc,
    destroyTexture,
    unconfigure,
    deviceDestroy,
    triggerLost: (reason = 'unknown') => resolveLost({ reason, message: 'GPU reset' }),
    triggerUncapturedError: () => {
      for (const listener of listeners.get('uncapturederror') ?? []) listener({ error: { message: 'OOM' } })
    },
  }
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'gpu')
  vi.restoreAllMocks()
})

describe('CameraUpscaler device-loss protection', () => {
  it('notifies device-lost, stops the frame loop, and disposes safely even if WebGPU teardown throws', async () => {
    const h = makeWebGpuHarness({ throwOnDispose: true })
    const onFailure = vi.fn()
    const upscaler = await CameraUpscaler.create({
      canvas: h.canvas,
      video: h.video,
      options: { crop: { x: 0, y: 0, width: 320, height: 180 }, cssWidth: 640, cssHeight: 360, dpr: 1, tier: 'performance' },
      onFailure,
    })

    h.triggerLost('unknown')
    await Promise.resolve()
    await Promise.resolve()

    expect(onFailure).toHaveBeenCalledExactlyOnceWith('device-lost')
    expect(h.cancelVfc).toHaveBeenCalledWith(42)
    expect(h.destroyTexture).toHaveBeenCalled()
    expect(() => upscaler.dispose()).not.toThrow()
    expect(h.device.removeEventListener).toHaveBeenCalledWith('uncapturederror', expect.any(Function))
  })

  it('notifies render-error on uncaptured WebGPU errors and halts further submissions', async () => {
    const h = makeWebGpuHarness()
    const onFailure = vi.fn()
    const upscaler = await CameraUpscaler.create({
      canvas: h.canvas,
      video: h.video,
      options: { crop: { x: 0, y: 0, width: 320, height: 180 }, cssWidth: 640, cssHeight: 360, dpr: 1, tier: 'performance' },
      onFailure,
    })

    h.triggerUncapturedError()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('render-error')
    expect(h.cancelVfc).toHaveBeenCalledWith(42)
    upscaler.dispose()
  })
})
