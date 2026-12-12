import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CameraUpscaler, CameraUpscalerInitError, FrameIntervalTracker, planUpscaleResources, type UpscaleOptions } from './renderer'
import type { GpuContext, GpuDevice, GpuErrorFilter, GpuLimits } from './gpu'
import { spanFitsDevice } from './span'

const mocks = vi.hoisted(() => ({
  infer: vi.fn(),
  invalidate: vi.fn(),
  clean: vi.fn(),
  temporalPrepare: vi.fn(),
  temporalRelease: vi.fn(),
  temporalDispose: vi.fn(),
  models: vi.fn(),
  releaseWorkingSet: vi.fn(),
  spanDispose: vi.fn(),
  failCreate: false as boolean | 'oom',
  failSpanPrepare: false,
  spanPrecision: 'f32' as 'f16' | 'f32',
  deferTemporalCreate: null as null | { onEnter?: () => void; promise: Promise<void> },
  temporalShouldAbortSpy: vi.fn(),
  limits: undefined as GpuLimits | undefined,
}))

vi.mock('./span', async importOriginal => {
  const original = await importOriginal<typeof import('./span')>()
  return {
    ...original,
    SpanModel: {
      create: async (_device: GpuDevice, precision: 'f16' | 'f32' = mocks.spanPrecision) => {
        mocks.models()
        if (mocks.failCreate === 'oom') throw new original.SpanAllocationError('oom', 'SPAN weights OOM')
        if (mocks.failCreate) throw new Error('SPAN pipeline compile failed')
        return {
          precision,
          prepare: () => {
            if (mocks.failSpanPrepare) throw new Error('SPAN prepare failed')
            return { label: 'span', createView: () => ({}), destroy: () => {} }
          },
          encode: mocks.infer,
          releaseWorkingSet: mocks.releaseWorkingSet,
          dispose: mocks.spanDispose,
        }
      },
    },
  }
})

vi.mock('./temporal', async importOriginal => {
  const original = await importOriginal<typeof import('./temporal')>()
  return {
    ...original,
    TemporalCleaner: {
      create: async (_device: GpuDevice, opts?: { shouldAbort?: () => boolean }) => {
        if (mocks.deferTemporalCreate) {
          mocks.deferTemporalCreate.onEnter?.()
          await mocks.deferTemporalCreate.promise
        }
        if (opts?.shouldAbort?.()) {
          mocks.temporalShouldAbortSpy()
          throw new original.TemporalAbortedError()
        }
        return {
          prepare: mocks.temporalPrepare,
          releaseWorkingSet: mocks.temporalRelease,
          invalidate: mocks.invalidate,
          dispose: mocks.temporalDispose,
          encode: (_: unknown, source: unknown) => { mocks.clean(); return source },
        }
      },
    },
  }
})

interface DeviceHarness {
  device: GpuDevice
  context: GpuContext
  listeners: Map<string, Set<(event: { error: { message: string } }) => void>>
  copies: { label: string }[]
  configure: ReturnType<typeof vi.fn>
  unconfigure: ReturnType<typeof vi.fn>
  destroyTexture: ReturnType<typeof vi.fn>
  destroyBuffer: ReturnType<typeof vi.fn>
  deviceDestroy: ReturnType<typeof vi.fn>
  triggerLost: (reason?: string) => void
  triggerUncapturedError: () => void
  pushScopeErrors: (errors: { oom?: string | null; validation?: string | null; gate?: Promise<void>; reject?: Error }) => void
}

function makeDeviceHarness(options: {
  throwOnDispose?: boolean
  features?: string[]
  limits?: GpuLimits
  enableErrorScopes?: boolean
  deferPipeline?: Promise<void>
  onPipelineEnter?: () => void
  mapReadPixels?: Uint8Array<ArrayBuffer>
  deferMapAsync?: Promise<void>
} = {}): DeviceHarness {
  let resolveLost!: (info: { reason: string; message: string }) => void
  const lost = new Promise<{ reason: string; message: string }>(resolve => { resolveLost = resolve })
  const listeners = new Map<string, Set<(event: { error: { message: string } }) => void>>()
  const copies: { label: string }[] = []
  const destroyTexture = vi.fn()
  const destroyBuffer = vi.fn()
  const deviceDestroy = vi.fn(() => { if (options.throwOnDispose) throw new Error('device already lost') })
  const configure = vi.fn()
  const unconfigure = vi.fn(() => { if (options.throwOnDispose) throw new Error('context already lost') })
  const scopeStack: GpuErrorFilter[] = []
  const queuedErrors: Array<{ oom?: string | null; validation?: string | null; gate?: Promise<void>; reject?: Error }> = []
  let activeScopeResult: { oom?: string | null; validation?: string | null; gate?: Promise<void>; reject?: Error } | null = null

  const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() }
  const computePass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: vi.fn(), end: vi.fn() }
  const pipeline = { getBindGroupLayout: vi.fn(() => ({})) }
  const featureSet = new Set(options.features ?? [])

  const device: GpuDevice = {
    features: { has: (name: string) => featureSet.has(name) },
    get limits() { return options.limits ?? mocks.limits },
    lost,
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
    },
    createBuffer: vi.fn(() => ({
      mapAsync: vi.fn(async () => { if (options.deferMapAsync) await options.deferMapAsync }),
      getMappedRange: vi.fn((): ArrayBuffer => (options.mapReadPixels ?? new Uint8Array(new ArrayBuffer(256 * 256 * 4))).buffer),
      unmap: vi.fn(),
      destroy: destroyBuffer,
    })),
    createTexture: vi.fn(({ label }: { label?: string }) => ({
      label: label ?? 'tex',
      createView: vi.fn(() => ({})),
      destroy: destroyTexture,
    })),
    createSampler: vi.fn(() => ({})),
    createShaderModule: vi.fn(() => ({})),
    createRenderPipelineAsync: vi.fn(async () => {
      options.onPipelineEnter?.()
      if (options.deferPipeline) await options.deferPipeline
      return pipeline
    }),
    createComputePipelineAsync: vi.fn(async () => pipeline),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => pass),
      beginComputePass: vi.fn(() => computePass),
      resolveQuerySet: vi.fn(),
      copyBufferToBuffer: vi.fn(),
      copyTextureToTexture: vi.fn(({ texture }: { texture: { label: string } }) => copies.push(texture)),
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

  if (options.enableErrorScopes) {
    device.pushErrorScope = vi.fn((filter: GpuErrorFilter) => {
      if (scopeStack.length === 0) activeScopeResult = queuedErrors.shift() ?? {}
      scopeStack.push(filter)
    })
    device.popErrorScope = vi.fn(async () => {
      const filter = scopeStack.pop()
      const current = activeScopeResult ?? {}
      if (scopeStack.length === 0) activeScopeResult = null
      if (current.gate) await current.gate
      if (current.reject) throw current.reject
      if (filter === 'out-of-memory' && current.oom) return { message: current.oom }
      if (filter === 'validation' && current.validation) return { message: current.validation }
      return null
    })
  }

  const context: GpuContext = {
    configure,
    unconfigure,
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
  }

  return {
    device,
    context,
    listeners,
    copies,
    configure,
    unconfigure,
    destroyTexture,
    destroyBuffer,
    deviceDestroy,
    triggerLost: (reason = 'unknown') => resolveLost({ reason, message: 'GPU reset' }),
    triggerUncapturedError: () => {
      for (const listener of listeners.get('uncapturederror') ?? []) listener({ error: { message: 'OOM' } })
    },
    pushScopeErrors: (errors) => { queuedErrors.push(errors) },
  }
}

function makeVideo(): {
  video: HTMLVideoElement
  setPaused: (paused: boolean) => void
  setSeeking: (seeking: boolean) => void
  setCurrentTime: (time: number) => void
  setReadyState: (state: number) => void
  cancelVfc: ReturnType<typeof vi.fn>
  getCallback: () => VideoFrameRequestCallback | null
} {
  let callback: VideoFrameRequestCallback | null = null
  let paused = false
  let seeking = false
  let currentTime = 0
  let readyState = 4
  const cancelVfc = vi.fn()
  const video = document.createElement('video')
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: 1920 },
    videoHeight: { configurable: true, value: 1080 },
    readyState: { configurable: true, get: () => readyState },
    paused: { configurable: true, get: () => paused },
    seeking: { configurable: true, get: () => seeking },
    currentTime: { configurable: true, get: () => currentTime },
    requestVideoFrameCallback: {
      configurable: true,
      value: vi.fn((cb: VideoFrameRequestCallback) => { callback = cb; return 42 }),
    },
    cancelVideoFrameCallback: { configurable: true, value: cancelVfc },
  })
  return {
    video,
    setPaused: value => { paused = value },
    setSeeking: value => { seeking = value },
    setCurrentTime: value => { currentTime = value },
    setReadyState: value => { readyState = value },
    cancelVfc,
    getCallback: () => callback,
  }
}

let harness: DeviceHarness
let videoCtl: ReturnType<typeof makeVideo>
let canvas: HTMLCanvasElement
let renderer: CameraUpscaler | undefined
const options: UpscaleOptions = { crop: { x: 0, y: 0, width: 226, height: 128 }, cssWidth: 313, cssHeight: 177, dpr: 1, tier: 'quality' }

function installGpu(deviceHarness: DeviceHarness, format = 'rgba8unorm') {
  vi.stubGlobal('navigator', {
    gpu: {
      requestAdapter: vi.fn(async () => ({
        features: deviceHarness.device.features,
        get limits() { return deviceHarness.device.limits },
        info: { vendor: 'test', architecture: 'test', device: 'test', description: 'test' },
        requestDevice: vi.fn(async () => deviceHarness.device),
      })),
      getPreferredCanvasFormat: () => format,
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.failCreate = false
  mocks.failSpanPrepare = false
  mocks.spanPrecision = 'f32'
  mocks.deferTemporalCreate = null
  mocks.limits = undefined
  harness = makeDeviceHarness()
  videoCtl = makeVideo()
  canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
  installGpu(harness)
})

afterEach(() => {
  renderer?.dispose()
  renderer = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const present = (index: number): void => {
  videoCtl.getCallback()!(index * 1000 / 60, { mediaTime: index / 60, presentedFrames: index } as VideoFrameCallbackMetadata)
}

describe('CameraUpscaler device-loss protection (0.7.3 skeleton)', () => {
  it('notifies device-lost, stops the frame loop, and disposes safely even if WebGPU teardown throws', async () => {
    harness = makeDeviceHarness({ throwOnDispose: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness, 'bgra8unorm')
    const onFailure = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { crop: { x: 0, y: 0, width: 320, height: 180 }, cssWidth: 640, cssHeight: 360, dpr: 1, tier: 'performance' },
      onFailure,
    })

    harness.triggerLost('unknown')
    await Promise.resolve()
    await Promise.resolve()

    expect(onFailure).toHaveBeenCalledExactlyOnceWith('device-lost')
    expect(videoCtl.cancelVfc).toHaveBeenCalledWith(42)
    expect(harness.destroyTexture).toHaveBeenCalled()
    expect(() => renderer!.dispose()).not.toThrow()
    expect(harness.device.removeEventListener).toHaveBeenCalledWith('uncapturederror', expect.any(Function))
    expect(mocks.temporalDispose).toHaveBeenCalledTimes(1)
  })

  it('notifies render-error on uncaptured WebGPU errors and halts further submissions', async () => {
    const onFailure = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { crop: { x: 0, y: 0, width: 320, height: 180 }, cssWidth: 640, cssHeight: 360, dpr: 1, tier: 'performance' },
      onFailure,
    })

    harness.triggerUncapturedError()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('render-error')
    expect(videoCtl.cancelVfc).toHaveBeenCalledWith(42)
  })

  it('classifies device-lost during TemporalCleaner pipeline compile as device-lost (not aborted) and leaks zero buffers', async () => {
    let releaseTemporal!: () => void
    let markEntered!: () => void
    const temporalEntered = new Promise<void>(resolve => { markEntered = resolve })
    mocks.deferTemporalCreate = { onEnter: markEntered, promise: new Promise<void>(resolve => { releaseTemporal = resolve }) }
    const onFailure = vi.fn()
    const creating = CameraUpscaler.create({ canvas, video: videoCtl.video, options, onFailure })
    await temporalEntered
    harness.triggerLost('unknown')
    await Promise.resolve()
    releaseTemporal()

    await expect(creating).rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'device-lost' })
    expect(onFailure).not.toHaveBeenCalled()
    expect(mocks.temporalShouldAbortSpy).toHaveBeenCalledTimes(1)
    expect(harness.deviceDestroy).toHaveBeenCalledTimes(1)
  })

  it('aborts cleanly during TemporalCleaner compile without allocating buffers or calling onFailure', async () => {
    let releaseTemporal!: () => void
    let markEntered!: () => void
    const temporalEntered = new Promise<void>(resolve => { markEntered = resolve })
    mocks.deferTemporalCreate = { onEnter: markEntered, promise: new Promise<void>(resolve => { releaseTemporal = resolve }) }
    const abort = new AbortController()
    const onFailure = vi.fn()
    const creating = CameraUpscaler.create({ canvas, video: videoCtl.video, options, signal: abort.signal, onFailure })
    await temporalEntered
    abort.abort()
    releaseTemporal()

    await expect(creating).rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'aborted' })
    expect(onFailure).not.toHaveBeenCalled()
    expect(mocks.temporalShouldAbortSpy).toHaveBeenCalledTimes(1)
  })

  it('classifies sync sampler errors and async pipeline rejections during init as render-error (not aborted), while preserving device-lost', async () => {
    vi.mocked(harness.device.createSampler).mockImplementationOnce(() => { throw new Error('sampler creation failed') })
    await expect(CameraUpscaler.create({ canvas, video: videoCtl.video, options }))
      .rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'render-error' })

    vi.mocked(harness.device.createRenderPipelineAsync).mockRejectedValueOnce(new Error('WGSL compile failed'))
    await expect(CameraUpscaler.create({ canvas, video: videoCtl.video, options }))
      .rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'render-error' })

    // If device.lost fires before pipeline rejection settles, preserve 'device-lost'.
    let rejectPipeline!: (error: Error) => void
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    harness = makeDeviceHarness()
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    vi.mocked(harness.device.createRenderPipelineAsync).mockImplementationOnce(() => {
      markEntered()
      return new Promise((_, reject) => { rejectPipeline = reject })
    })
    const creating = CameraUpscaler.create({ canvas, video: videoCtl.video, options })
    await entered
    harness.triggerLost('unknown')
    await Promise.resolve()
    rejectPipeline(new Error('pipeline cancelled due to device loss'))
    await expect(creating).rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'device-lost' })
  })
})

describe('canvas/context ownership isolation across async races', () => {
  it('prevents a stale instance completing in reverse order from unconfiguring the active canvas context', async () => {
    let releaseOld!: () => void
    let markOldPipeline!: () => void
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve })
    const oldPipelineEntered = new Promise<void>(resolve => { markOldPipeline = resolve })
    const oldHarness = makeDeviceHarness({ deferPipeline: oldGate, onPipelineEnter: markOldPipeline })
    const newHarness = makeDeviceHarness()
    // Both instances share the exact same DOM canvas & GPUCanvasContext!
    const sharedContext = newHarness.context
    vi.spyOn(canvas, 'getContext').mockReturnValue(sharedContext as unknown as RenderingContext)

    let requestCount = 0
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => ({
          features: new Set(),
          info: { vendor: 'test', architecture: 'test', device: 'test', description: 'test' },
          requestDevice: vi.fn(async () => (++requestCount === 1 ? oldHarness.device : newHarness.device)),
        })),
        getPreferredCanvasFormat: () => 'rgba8unorm',
      },
    })

    const oldOnFailure = vi.fn()
    const oldPromise = CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' }, onFailure: oldOnFailure })
    const oldOutcome = oldPromise.then(() => null, error => error)
    await oldPipelineEntered

    const newInstance = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    renderer = newInstance
    expect(sharedContext.configure).toHaveBeenCalledTimes(1)
    expect(sharedContext.unconfigure).not.toHaveBeenCalled()

    // Old initialization now completes AFTER newInstance already configured sharedContext.
    releaseOld()
    expect(await oldOutcome).toBeInstanceOf(CameraUpscalerInitError)
    expect(oldOnFailure).not.toHaveBeenCalled()
    expect(sharedContext.unconfigure).not.toHaveBeenCalled()
    expect(oldHarness.deviceDestroy).toHaveBeenCalledTimes(1)
    expect((canvas as HTMLCanvasElement & { upscaleDiagnostics?: { frames: number } }).upscaleDiagnostics?.frames).toBe(1)

    // Disposing the active owner cleanly unconfigures once.
    newInstance.dispose()
    renderer = undefined
    expect(sharedContext.unconfigure).toHaveBeenCalledTimes(1)
  })

  it('cleans up an already-configured old instance even if a newer request claims the canvas and fails requestDevice', async () => {
    const oldHarness = makeDeviceHarness()
    const sharedContext = oldHarness.context
    vi.spyOn(canvas, 'getContext').mockReturnValue(sharedContext as unknown as RenderingContext)

    let requestCount = 0
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => ({
          features: new Set(),
          info: { vendor: 'test', architecture: 'test', device: 'test', description: 'test' },
          requestDevice: vi.fn(async () => {
            if (++requestCount === 1) return oldHarness.device
            throw new Error('GPU unavailable for second request')
          }),
        })),
        getPreferredCanvasFormat: () => 'rgba8unorm',
      },
    })

    const oldInstance = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    expect(sharedContext.configure).toHaveBeenCalledTimes(1)

    // Newer request claims canvas synchronously, then fails before ever calling configure().
    await expect(CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } }))
      .rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'unsupported' })
    expect(sharedContext.unconfigure).not.toHaveBeenCalled()

    // Disposing oldInstance must STILL unconfigure its own orphaned configuration!
    oldInstance.dispose()
    expect(sharedContext.unconfigure).toHaveBeenCalledTimes(1)
  })
})

describe('unified managed VRAM budget & async OOM fallback', () => {
  it('drops SPAN when SPAN alone fits 256 MiB but SPAN + temporal + stages exceed 256 MiB', () => {
    // 840x472 f16: SPAN total alone <= 256 MiB, yet adding temporal (3x rgba16float) + stages pushes > 256 MiB.
    expect(spanFitsDevice(840, 472, 'f16')).toBe(true)
    const plan = planUpscaleResources('quality', { width: 840, height: 472 }, { width: 1680, height: 944 }, 'f16', undefined, 'queue-latency', { spanReady: true })
    expect(plan.passes).toEqual(['crop', 'temporal', 'easu', 'rcas'])
    expect(plan.effectiveTier).toBe('performance')
    expect(plan.managedBytes).toBeLessThanOrEqual(256 * 1024 * 1024)
  })

  it('skips TemporalCleaner on 4K crops (3840x2160 -> 2560x1440) where crop + temporal + stages exceed 256 MiB, and restores when shrunk', async () => {
    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { crop: { x: 0, y: 0, width: 3840, height: 2160 }, cssWidth: 2560, cssHeight: 1440, dpr: 1, tier: 'quality' },
      onFailure,
      onDowngrade,
    })
    present(1)
    expect(mocks.temporalPrepare).not.toHaveBeenCalled()
    expect(mocks.temporalRelease).toHaveBeenCalled()
    expect(mocks.clean).not.toHaveBeenCalled()
    expect(mocks.models).not.toHaveBeenCalled()
    expect(onFailure).not.toHaveBeenCalled()
    expect(onDowngrade).not.toHaveBeenCalled()
    expect(renderer.diagnostics()).toMatchObject({ tier: 'quality', effectiveTier: 'off', passes: ['crop', 'bilinear'] })

    // Shrinking back within budget seamlessly re-enables both temporal and SPAN.
    renderer.update(options)
    present(2)
    await Promise.resolve()
    present(3)
    expect(mocks.temporalPrepare).toHaveBeenCalledWith({ width: 226, height: 128 })
    expect(mocks.models).toHaveBeenCalledTimes(1)
    expect(renderer.diagnostics()).toMatchObject({ effectiveTier: 'quality', passes: ['crop', 'temporal', 'span', 'bilinear'] })
  })

  it('jointly scales output and crop within tiny explicit budgets, reports actual scale, and allocates zero buffers/textures below minimum overhead', async () => {
    const oneMiB = 1024 * 1024
    const tinyPlan = planUpscaleResources(
      'quality',
      { width: 1920, height: 1080 },
      { width: 2560, height: 1440 },
      'f16',
      undefined,
      'queue-latency',
      { budgetBytes: oneMiB },
    )
    expect(tinyPlan.passes).toEqual(['crop', 'bilinear'])
    expect(tinyPlan.output.width).toBeLessThan(2560)
    expect(tinyPlan.output.height).toBeLessThan(1440)
    // Joint scaling preserves proportional crop/output balance rather than starving crop to tiny dimensions.
    expect(tinyPlan.cropTarget.width).toBeGreaterThan(200)
    expect(tinyPlan.cropTarget.height).toBeGreaterThan(100)
    expect(tinyPlan.scale).toBeCloseTo(Math.max(tinyPlan.output.width / 1920, tinyPlan.output.height / 1080), 5)
    expect(tinyPlan.scale).toBeLessThan(1)
    expect(tinyPlan.managedBytes).toBeLessThanOrEqual(oneMiB)

    // Impossible budget (even with timestamp-query enabled) rejects BEFORE allocating any resident buffers or stage textures.
    const impossiblePlan = planUpscaleResources(
      'performance',
      { width: 226, height: 128 },
      { width: 313, height: 177 },
      'f32',
      undefined,
      'timestamp-query',
      { budgetBytes: 32 },
    )
    expect(impossiblePlan.passes).toEqual([])
    harness = makeDeviceHarness({ features: ['timestamp-query'] })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    await expect(CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      managedBudgetBytes: 32,
    })).rejects.toMatchObject({ name: 'CameraUpscalerInitError', reason: 'render-error' })
    expect(harness.device.createBuffer).not.toHaveBeenCalled()
    expect(harness.device.createTexture).not.toHaveBeenCalled()
    expect(harness.device.createQuerySet).not.toHaveBeenCalled()
  })

  it('recovers from first-frame submit OOM via soft-budget replanning and restores SPAN when shrunk', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true, features: ['shader-f16'] })
    mocks.spanPrecision = 'f16'
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onFailure, onDowngrade })
    for (let i = 0; i < 12; i++) await Promise.resolve()
    present(1)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(renderer.diagnostics().effectiveTier).toBe('quality')
    expect(renderer.diagnostics().passes).toContain('span')

    // Grow crop to 512x288: Scope 1 (allocateForPlan) succeeds; Scope 2 (first-frame submit) reports OOM.
    const mediumOptions: UpscaleOptions = { crop: { x: 0, y: 0, width: 512, height: 288 }, cssWidth: 1024, cssHeight: 576, dpr: 1, tier: 'quality' }
    harness.pushScopeErrors({})
    harness.pushScopeErrors({ oom: 'first-frame submit OOM' })
    renderer.update(mediumOptions)
    present(2)
    for (let i = 0; i < 16; i++) await Promise.resolve()

    expect(onFailure).not.toHaveBeenCalled()
    expect(onDowngrade).not.toHaveBeenCalled()
    expect(renderer.diagnostics().effectiveTier).toBe('performance')
    expect(renderer.diagnostics().passes).toEqual(['crop', 'temporal', 'easu', 'rcas'])
    expect(renderer.diagnostics().presented).toBe(true)

    // Shrinking back to 226x128 fits below the tightened soft budget and restores SPAN!
    renderer.update(options)
    present(3)
    for (let i = 0; i < 16; i++) await Promise.resolve()
    expect(renderer.diagnostics().effectiveTier).toBe('quality')
    expect(renderer.diagnostics().passes).toContain('span')
  })

  it('recovers from async OOM error scope without permanent span-unavailable downgrade and re-enables SPAN when shrunk', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true, features: ['shader-f16'] })
    mocks.spanPrecision = 'f16'
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onFailure, onDowngrade })
    // Flush initial prepare + SpanModel.create, then drive a frame to switch onto the loaded SPAN plan.
    for (let i = 0; i < 12; i++) await Promise.resolve()
    present(1)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(renderer.diagnostics().effectiveTier).toBe('quality')
    expect(renderer.diagnostics().passes).toContain('span')

    // Grow crop to 512x288 and inject an async WebGPU OOM error on SPAN working-set allocation.
    const mediumOptions: UpscaleOptions = { crop: { x: 0, y: 0, width: 512, height: 288 }, cssWidth: 1024, cssHeight: 576, dpr: 1, tier: 'quality' }
    harness.pushScopeErrors({ oom: 'GPU OOM allocating SPAN working set' })
    renderer.update(mediumOptions)
    present(2)
    for (let i = 0; i < 12; i++) await Promise.resolve()

    expect(onFailure).not.toHaveBeenCalled()
    expect(onDowngrade).not.toHaveBeenCalled()
    expect(renderer.diagnostics().effectiveTier).toBe('performance')
    expect(renderer.diagnostics().passes).toEqual(['crop', 'temporal', 'easu', 'rcas'])

    // Shrinking crop below the tightened soft budget seamlessly restores SPAN!
    renderer.update(options)
    present(3)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(renderer.diagnostics().effectiveTier).toBe('quality')
    expect(renderer.diagnostics().passes).toContain('span')
  })

  it('defers SPAN weight loading across delayed 2D handoff when switching down from a near-256 MiB working set', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true, features: ['shader-f16'] })
    mocks.spanPrecision = 'f16'
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    const nearBudgetPlan = planUpscaleResources(
      'quality',
      { width: 3520, height: 2100 },
      { width: 2560, height: 1536 },
      'f16',
      undefined,
      'queue-latency',
    )
    expect(nearBudgetPlan.managedBytes).toBeLessThanOrEqual(256 * 1024 * 1024)
    expect(nearBudgetPlan.passes).toEqual(['crop', 'temporal', 'bilinear'])

    let releaseHandoff!: () => void
    const onBeforeCanvasReconfigure = vi.fn(() => new Promise<void>(resolve => { releaseHandoff = resolve }))
    const nearBudgetOptions: UpscaleOptions = {
      crop: { x: 0, y: 0, width: 3520, height: 2100 },
      cssWidth: 2560,
      cssHeight: 1536,
      dpr: 1,
      tier: 'quality',
    }
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: nearBudgetOptions,
      onBeforeCanvasReconfigure,
    })
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(renderer.diagnostics().presented).toBe(true)
    expect(mocks.models).not.toHaveBeenCalled()

    // Shrink to a small SPAN-eligible crop while 2D handoff is delayed: SPAN weights MUST NOT allocate while
    // the 268,001,444 B working set is still resident!
    const events: string[] = []
    harness.destroyTexture.mockImplementation(() => { events.push('destroy-old-texture') })
    mocks.models.mockImplementation(() => { events.push('span-create') })

    renderer.update(options)
    present(1)
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(onBeforeCanvasReconfigure).toHaveBeenCalledTimes(1)
    expect(mocks.models).not.toHaveBeenCalled()

    // Once 2D handoff commits, old textures are destroyed BEFORE SpanModel.create starts.
    releaseHandoff()
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(mocks.models).toHaveBeenCalledTimes(1)
    expect(events.indexOf('destroy-old-texture')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('span-create')).toBeGreaterThan(events.indexOf('destroy-old-texture'))
    present(2)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(renderer.diagnostics().passes).toContain('span')
  })

  it('handles A -> B -> A resize oscillation during deferred 2D handoff while paused at same mediaTime without reconfiguring canvas', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    videoCtl.setPaused(true)
    videoCtl.setCurrentTime(5)

    let releaseHandoff!: () => void
    const onBeforeCanvasReconfigure = vi.fn(() => new Promise<void>(resolve => { releaseHandoff = resolve }))
    const states: Array<{ presented: boolean; presentationGeneration: number }> = []
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onBeforeCanvasReconfigure,
      onState: diag => states.push({ presented: diag.presented, presentationGeneration: diag.presentationGeneration }),
    })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(renderer.diagnostics().presented).toBe(true)
    expect(renderer.diagnostics().presentationGeneration).toBe(0)
    const widthSetter = vi.spyOn(canvas, 'width', 'set')
    harness.configure.mockClear()

    // Resize A -> B starts handoff; canvas width and configure() must NOT be touched yet.
    renderer.update({ ...options, tier: 'performance', cssWidth: 500, cssHeight: 280 })
    expect(onBeforeCanvasReconfigure).toHaveBeenCalledExactlyOnceWith(1)
    expect(widthSetter).not.toHaveBeenCalled()
    expect(harness.configure).not.toHaveBeenCalled()

    // Oscillate B -> A before handoff finishes.
    renderer.update({ ...options, tier: 'performance' })
    releaseHandoff()
    for (let i = 0; i < 10; i++) await Promise.resolve()

    expect(widthSetter).not.toHaveBeenCalled()
    expect(harness.configure).not.toHaveBeenCalled()
    expect(renderer.diagnostics().presented).toBe(true)
    expect(renderer.diagnostics().presentationGeneration).toBe(1)
    expect(states.at(-1)).toEqual({ presented: true, presentationGeneration: 1 })
  })

  it('reports render-error (instead of stalling paused video) if sync allocation throws after 2D handoff', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    videoCtl.setPaused(true)
    videoCtl.setCurrentTime(5)

    let releaseHandoff!: () => void
    const onFailure = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onBeforeCanvasReconfigure: () => new Promise<void>(resolve => { releaseHandoff = resolve }),
      onFailure,
    })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(renderer.diagnostics().presented).toBe(true)

    renderer.update({ ...options, tier: 'performance', cssWidth: 500, cssHeight: 280 })
    vi.mocked(harness.device.createTexture).mockImplementationOnce(() => { throw new Error('sync texture alloc error') })
    releaseHandoff()
    for (let i = 0; i < 8; i++) await Promise.resolve()

    expect(onFailure).toHaveBeenCalledExactlyOnceWith('render-error')

    // Also verify new-epoch sync allocation failure after A -> B -> A oscillation (dirtyVersion mismatch triggers a fresh epoch).
    renderer.dispose()
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    let releaseOscHandoff!: () => void
    const onFailureOsc = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onBeforeCanvasReconfigure: () => new Promise<void>(resolve => { releaseOscHandoff = resolve }),
      onFailure: onFailureOsc,
    })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    renderer.update({ ...options, tier: 'performance', cssWidth: 500, cssHeight: 280 })
    renderer.update({ ...options, tier: 'performance' })
    vi.mocked(harness.device.createTexture).mockImplementationOnce(() => { throw new Error('new-epoch sync alloc error') })
    releaseOscHandoff()
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(onFailureOsc).toHaveBeenCalledExactlyOnceWith('render-error')
  })

  it('ignores stale first-frame validation errors and rejections after seek or resize', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    let releaseOldScope!: () => void
    const oldScopeGate = new Promise<void>(resolve => { releaseOldScope = resolve })
    // Scope 1 = allocateForPlan (ok), Scope 2 = first-frame validation (deferred with validation error).
    harness.pushScopeErrors({})
    harness.pushScopeErrors({ gate: oldScopeGate, validation: 'stale pre-seek validation error' })

    const onFailure = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onFailure,
    })
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(renderer.diagnostics().presented).toBe(false)

    // Seeking advances snapshotEpoch before oldScopeGate settles.
    videoCtl.video.dispatchEvent(new Event('seeking'))
    releaseOldScope()
    for (let i = 0; i < 12; i++) await Promise.resolve()

    expect(onFailure).not.toHaveBeenCalled()
    expect(renderer.diagnostics().presented).toBe(true)

    // Repeat for a stale scope rejection after resize (prepareEpoch advances).
    renderer.dispose()
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    let releaseRejectedScope!: () => void
    const rejectedGate = new Promise<void>(resolve => { releaseRejectedScope = resolve })
    harness.pushScopeErrors({})
    harness.pushScopeErrors({ gate: rejectedGate, reject: new Error('stale scope rejection') })

    const onFailure2 = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onFailure: onFailure2,
    })
    for (let i = 0; i < 6; i++) await Promise.resolve()
    renderer.update({ ...options, tier: 'performance', cssWidth: 500, cssHeight: 280 })
    present(1)
    releaseRejectedScope()
    for (let i = 0; i < 12; i++) await Promise.resolve()

    expect(onFailure2).not.toHaveBeenCalled()
    expect(renderer.diagnostics().presented).toBe(true)
  })

  it('treats prepare-time GPU validation errors as render-error rather than permanent span-unavailable downgrade', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true, features: ['shader-f16'] })
    mocks.spanPrecision = 'f16'
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onFailure, onDowngrade })
    for (let i = 0; i < 12; i++) await Promise.resolve()
    present(1)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(renderer.diagnostics().passes).toContain('span')

    harness.pushScopeErrors({ validation: 'stage texture validation failure' })
    renderer.update({ ...options, cssWidth: 500, cssHeight: 280 })
    present(2)
    for (let i = 0; i < 12; i++) await Promise.resolve()

    expect(onFailure).toHaveBeenCalledExactlyOnceWith('render-error')
    expect(onDowngrade).not.toHaveBeenCalled()
  })

  it('prioritizes validation over OOM when both occur in the same prepare batch without launching another prepare', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true, features: ['shader-f16'] })
    mocks.spanPrecision = 'f16'
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onFailure, onDowngrade })
    for (let i = 0; i < 12; i++) await Promise.resolve()
    present(1)
    for (let i = 0; i < 12; i++) await Promise.resolve()

    const texturesBefore = vi.mocked(harness.device.createTexture).mock.calls.length
    harness.pushScopeErrors({ oom: 'GPU OOM', validation: 'invalid layout in same batch' })
    renderer.update({ ...options, cssWidth: 500, cssHeight: 280 })
    present(2)
    const texturesAfterPrepare = vi.mocked(harness.device.createTexture).mock.calls.length
    expect(texturesAfterPrepare).toBeGreaterThan(texturesBefore)
    for (let i = 0; i < 12; i++) await Promise.resolve()

    expect(onFailure).toHaveBeenCalledExactlyOnceWith('render-error')
    expect(onDowngrade).not.toHaveBeenCalled()
    // Validation failed the renderer directly without starting an OOM-tightened retry allocation.
    expect(vi.mocked(harness.device.createTexture).mock.calls.length).toBe(texturesAfterPrepare)
  })

  it('reports render-error once with zero unhandled rejections when first-frame submit throws and popped scopes reject', async () => {
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    // Scope 1 = allocateForPlan (ok), Scope 2 = first-frame validation (rejects while queue.submit throws synchronously).
    harness.pushScopeErrors({})
    harness.pushScopeErrors({ reject: new Error('popErrorScope rejected after submit throw') })

    const onFailure = vi.fn()
    vi.mocked(harness.device.queue.submit).mockImplementationOnce(() => { throw new Error('sync submit failure') })
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onFailure,
    })
    for (let i = 0; i < 12; i++) await Promise.resolve()

    expect(onFailure).toHaveBeenCalledExactlyOnceWith('render-error')
  })

  it('drops SPAN cleanly when span.prepare() throws on SPAN+FSR (>2.2x) without reporting SPAN without output', async () => {
    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    // 226x128 -> 600x340 is >2.2x scale (SPAN + FSR candidate).
    const highScaleOptions: UpscaleOptions = { crop: { x: 0, y: 0, width: 226, height: 128 }, cssWidth: 600, cssHeight: 340, dpr: 1, tier: 'quality' }
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: highScaleOptions, onFailure, onDowngrade })
    await Promise.resolve()
    mocks.failSpanPrepare = true
    present(1)

    expect(onFailure).not.toHaveBeenCalled()
    expect(onDowngrade).not.toHaveBeenCalled()
    expect(renderer.diagnostics().effectiveTier).toBe('performance')
    expect(renderer.diagnostics().passes).toEqual(['crop', 'temporal', 'easu', 'rcas'])
    expect(renderer.diagnostics().passes).not.toContain('span')
    expect(renderer.diagnostics().inferenceFrames).toBe(0)
  })
})

describe('camera renderer scheduling, original comparison, seeking, and readback', () => {
  it('runs temporal every decoded frame and SPAN at 30 fps, retaining its matched raw on intervening frames', async () => {
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options })
    await Promise.resolve()
    mocks.infer.mockClear(); mocks.clean.mockClear()
    for (let frame = 1; frame <= 60; frame++) present(frame)
    expect(mocks.clean).toHaveBeenCalledTimes(60)
    expect(mocks.infer).toHaveBeenCalledTimes(30)
    expect(renderer.diagnostics()).toMatchObject({ effectiveTier: 'quality', sourceWidth: 226, sourceHeight: 128, inferenceFrames: 30, presented: true })
  })

  it('holds the exact retained raw/enhanced pair without advancing video processing or changing output geometry', async () => {
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options })
    await Promise.resolve()
    present(1)
    const before = renderer.diagnostics()
    renderer.setCompareOriginal(true)
    expect(harness.copies.at(-1)?.label).toBe('camera-original')
    for (let frame = 2; frame < 20; frame++) present(frame)
    expect(renderer.diagnostics()).toMatchObject({ frames: before.frames, width: before.width, height: before.height, compareOriginal: true })
    renderer.setCompareOriginal(false)
    expect(harness.copies.at(-1)?.label).toBe('camera-bilinear')
    present(20)
    expect(mocks.invalidate).toHaveBeenCalled()
    expect(renderer.diagnostics().frames).toBe(before.frames + 1)
  })

  it('does not stamp stale pre-seek pixels when compare is released between seeking and seeked while paused', async () => {
    videoCtl.setPaused(true)
    videoCtl.setCurrentTime(10)
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    const initialFrames = renderer.diagnostics().frames
    renderer.setCompareOriginal(true)

    // User initiates seek while holding compare, then releases compare BEFORE seeked fires.
    videoCtl.setSeeking(true)
    videoCtl.setCurrentTime(42)
    videoCtl.video.dispatchEvent(new Event('seeking'))
    renderer.setCompareOriginal(false)
    expect(renderer.diagnostics().frames).toBe(initialFrames)
    expect(renderer.diagnostics().lastMediaTime).toBeNull()

    // Once seeked fires, pausedFrame renders the true post-seek frame cleanly.
    videoCtl.setSeeking(false)
    videoCtl.video.dispatchEvent(new Event('seeked'))
    expect(renderer.diagnostics().frames).toBe(initialFrames + 1)
    expect(renderer.diagnostics().lastMediaTime).toBe(42)
  })

  it('caps inference by presentation time even when media playback advances at double speed', async () => {
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options })
    await Promise.resolve()
    mocks.infer.mockClear()
    for (let frame = 1; frame <= 60; frame++) videoCtl.getCallback()!(frame * 1000 / 60, { mediaTime: frame / 30, presentedFrames: frame } as VideoFrameCallbackMetadata)
    expect(mocks.infer).toHaveBeenCalledTimes(30)
  })

  it('does not load or infer SPAN at <=1.2x and reports the actual power-saving path', async () => {
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, cssWidth: 250, cssHeight: 140 } })
    present(1)
    expect(mocks.models).not.toHaveBeenCalled()
    expect(mocks.infer).not.toHaveBeenCalled()
    expect(renderer.diagnostics()).toMatchObject({ tier: 'quality', effectiveTier: 'performance', passes: ['crop', 'temporal', 'easu', 'rcas'] })
  })

  it('invalidates crop/source/seek history but ignores unchanged dimensions and duplicate video frames', async () => {
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    renderer.update({ ...options, tier: 'performance' })
    expect(mocks.invalidate).not.toHaveBeenCalled()
    present(1); present(1)
    expect(mocks.clean).toHaveBeenCalledTimes(2)
    renderer.update({ ...options, tier: 'performance', crop: { ...options.crop, x: 10 } })
    expect(mocks.invalidate).toHaveBeenCalledTimes(1)
    for (const event of ['seeking', 'emptied', 'loadstart', 'loadedmetadata']) videoCtl.video.dispatchEvent(new Event(event))
    expect(mocks.invalidate).toHaveBeenCalledTimes(5)
  })

  it('isolates permanent SpanModel.create failures to quality tier while keeping OOM non-permanent', async () => {
    mocks.failCreate = true
    const onFailure = vi.fn()
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onFailure, onDowngrade })
    await Promise.resolve()
    await Promise.resolve()
    expect(onFailure).not.toHaveBeenCalled()
    expect(onDowngrade).toHaveBeenCalledWith('performance', 'span-unavailable')
    mocks.clean.mockClear()
    present(1)
    present(2)
    expect(mocks.clean).toHaveBeenCalledTimes(2)
    expect(renderer.diagnostics()).toMatchObject({ tier: 'performance', effectiveTier: 'performance', passes: ['crop', 'temporal', 'easu', 'rcas'] })
    renderer.dispose()

    mocks.failCreate = 'oom'
    onDowngrade.mockClear()
    const largeOptions: UpscaleOptions = { crop: { x: 0, y: 0, width: 512, height: 288 }, cssWidth: 1024, cssHeight: 576, dpr: 1, tier: 'quality' }
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: largeOptions, onFailure, onDowngrade })
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(onDowngrade).not.toHaveBeenCalled()
    expect(renderer.diagnostics().tier).toBe('quality')
    expect(renderer.diagnostics().effectiveTier).toBe('performance')

    // Shrinking crop below the failed 512x288 candidate budget retries SpanModel.create and recovers SPAN.
    mocks.failCreate = false
    renderer.update(options)
    present(3)
    for (let i = 0; i < 6; i++) await Promise.resolve()
    present(4)
    expect(renderer.diagnostics().effectiveTier).toBe('quality')
    expect(renderer.diagnostics().passes).toContain('span')
  })

  it('keeps queued readback valid across normal playback frames, recovers from sync createBuffer errors, invalidates on seek, and rejects concurrent readbacks', async () => {
    let releaseMap!: () => void
    const mapGate = new Promise<void>(resolve => { releaseMap = resolve })
    harness = makeDeviceHarness({ deferMapAsync: mapGate })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    // Sync createBuffer failure must release readbackInFlight so subsequent readbacks work.
    vi.mocked(harness.device.createBuffer).mockImplementationOnce(() => { throw new Error('staging buffer OOM') })
    await expect(renderer.readback()).rejects.toThrow('staging buffer OOM')

    const rb1 = renderer.readback()
    await expect(renderer.readback()).rejects.toThrow('already in progress')
    // Advancing normal frames must NOT abort an already-queued GPU readback.
    present(1)
    present(2)
    releaseMap()
    const result = await rb1
    expect(result.width).toBe(313)
    expect(result.height).toBe(177)

    // Seeking mid-readback MUST invalidate the snapshot.
    let releaseMap2!: () => void
    const mapGate2 = new Promise<void>(resolve => { releaseMap2 = resolve })
    harness = makeDeviceHarness({ deferMapAsync: mapGate2 })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    renderer.dispose()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    const rb2 = renderer.readback()
    videoCtl.video.dispatchEvent(new Event('seeking'))
    releaseMap2()
    await expect(rb2).rejects.toThrow('invalidated during readback')

    // Async GPU OOM inside readback's own error scope must reject ONLY that readback without failing the renderer.
    renderer.dispose()
    harness = makeDeviceHarness({ enableErrorScopes: true })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    const onFailure = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas,
      video: videoCtl.video,
      options: { ...options, tier: 'performance' },
      onFailure,
    })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(renderer.diagnostics().presented).toBe(true)
    const framesBefore = renderer.diagnostics().frames

    harness.pushScopeErrors({ oom: 'staging buffer async OOM' })
    await expect(renderer.readback()).rejects.toThrow('Camera readback GPU OOM')
    expect(onFailure).not.toHaveBeenCalled()

    // Dual error (validation + OOM) in readback scope prioritizes validation over OOM.
    harness.pushScopeErrors({ oom: 'staging OOM', validation: 'invalid copy alignment' })
    await expect(renderer.readback()).rejects.toThrow('Camera readback GPU validation error')
    expect(onFailure).not.toHaveBeenCalled()

    // Rendering continues normally and a subsequent readback succeeds!
    present(3)
    expect(renderer.diagnostics().frames).toBe(framesBefore + 1)
    const recovered = await renderer.readback()
    expect(recovered.width).toBe(313)
    expect(recovered.height).toBe(177)
  })

  it('does not falsely downgrade at 60fps under queue-latency IPC overhead without frame drops', async () => {
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    const onDowngrade = vi.fn()
    const pendingDone: (() => void)[] = []
    harness.device.queue.onSubmittedWorkDone = () => new Promise<void>(resolve => { pendingDone.push(resolve) })
    renderer = await CameraUpscaler.create({
      canvas, video: videoCtl.video, options: { ...options, tier: 'performance' }, onDowngrade,
    })
    for (let frame = 1; frame <= 80; frame++) {
      clock = frame * (1000 / 60)
      videoCtl.getCallback()!(clock, { mediaTime: frame / 60, presentedFrames: frame } as VideoFrameCallbackMetadata)
      clock += 25
      while (pendingDone.length) pendingDone.shift()!()
      await Promise.resolve()
    }
    expect(onDowngrade).not.toHaveBeenCalled()
    expect(renderer.diagnostics().tier).toBe('performance')
  })

  it('preserves matched SPAN raw/enhanced pairs across non-infer frames, skips unused original pass on non-SPAN tiers, and immediately restores enhanced output when interaction ends', async () => {
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onDowngrade })
    await Promise.resolve()
    present(1)
    expect(renderer.diagnostics().effectiveTier).toBe('quality')

    // On an intervening non-SPAN frame, `crop` updates for temporal cleaning, while `camera-original`
    // must NOT be re-drawn from the newer frame when entering compare mode.
    const beginPass = vi.mocked(harness.device.createCommandEncoder)
    present(2) // 16.67ms later -> non-infer frame
    const encodersBeforeCompare = beginPass.mock.calls.length
    renderer.setCompareOriginal(true)
    expect(harness.copies.at(-1)?.label).toBe('camera-original')
    const compareEncoder = beginPass.mock.results[encodersBeforeCompare]?.value
    expect(compareEncoder.beginRenderPass).not.toHaveBeenCalled()
    renderer.setCompareOriginal(false)

    // Active drag/resize bypasses heavy SPAN inference and keeps live frames presenting via crop -> original -> canvas.
    mocks.infer.mockClear()
    mocks.clean.mockClear()
    mocks.invalidate.mockClear()
    harness.copies.length = 0
    renderer.setInteracting(true)
    for (let frame = 3; frame <= 10; frame++) present(frame)
    expect(mocks.infer).not.toHaveBeenCalled()
    expect(mocks.clean).not.toHaveBeenCalled()
    expect(harness.copies.at(-1)?.label).toBe('camera-original')
    expect(onDowngrade).not.toHaveBeenCalled()

    // Releasing interaction invalidates stale temporal history and IMMEDIATELY re-renders the enhanced SPAN
    // frame before any subsequent video callback (so pausing right after release never freezes on raw output).
    renderer.setInteracting(false)
    expect(mocks.invalidate).toHaveBeenCalledTimes(1)
    expect(mocks.clean).toHaveBeenCalledTimes(1)
    expect(mocks.infer).toHaveBeenCalledTimes(1)
    expect(harness.copies.at(-1)?.label).toBe('camera-bilinear')
    const enhancedRead = await renderer.readback()
    expect(enhancedRead.width).toBe(313)
    expect(enhancedRead.height).toBe(177)

    // Non-SPAN performance tier skips drawing `camera-original` on normal frames and renders it lazily on demand.
    renderer.dispose()
    harness = makeDeviceHarness()
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    const perfEncoders = vi.mocked(harness.device.createCommandEncoder)
    perfEncoders.mockClear()
    present(11)
    // Only crop + easu + rcas (3 render passes), NOT the unused 4th `original` pass.
    const frameEncoder = perfEncoders.mock.results[0]?.value
    expect(frameEncoder.beginRenderPass).toHaveBeenCalledTimes(3)
    const lazyRaw = await renderer.readback(true)
    expect(lazyRaw.width).toBe(313)
    expect(lazyRaw.height).toBe(177)
  })

  it('prevents GPU-stall dropped callbacks from inflating frameInterval and blinding timestamp-query auto-downgrade', async () => {
    const tracker = new FrameIntervalTracker()
    // 6 clean 60fps frames lock cadence to 16.67 ms.
    for (let i = 0; i < 6; i++) tracker.observe(1000 / 60, 1, false)
    expect(tracker.locked).toBe(true)
    expect(tracker.value).toBeCloseTo(1000 / 60, 2)
    // Stalled 33.3 ms / 50 ms callbacks while GPU is busy MUST NOT raise frameInterval.
    for (let i = 0; i < 30; i++) tracker.observe(i % 2 === 0 ? 50 : 1000 / 30, 1, true)
    expect(tracker.value).toBeCloseTo(1000 / 60, 2)
    // Skipped frames (presentedDelta > 1) never raise frameInterval even when GPU is idle.
    for (let i = 0; i < 20; i++) tracker.observe(1000 / 30, 2, false)
    expect(tracker.value).toBeCloseTo(1000 / 60, 2)
    // A genuine 30fps stream while GPU is healthy adapts cleanly after sustained steady frames.
    for (let i = 0; i < 12; i++) tracker.observe(1000 / 30, 1, false)
    expect(tracker.value).toBeCloseTo(1000 / 30, 2)
    // Returning to a genuine 60fps stream adapts downward promptly.
    for (let i = 0; i < 3; i++) tracker.observe(1000 / 60, 1, false)
    expect(tracker.value).toBeCloseTo(1000 / 60, 2)

    // End-to-end timestamp-query test: 60fps video stalls at 35 ms SPAN GPU time and callbacks slip to 50 ms
    // with presentedDelta === 1; renderer MUST keep frameInterval at ~16.67 ms and auto-downgrade to performance.
    const gpuDurationNs = 35_000_000n
    const tsBuffer = new BigUint64Array([0n, gpuDurationNs]).buffer
    harness = makeDeviceHarness({ features: ['timestamp-query', 'shader-f16'], mapReadPixels: new Uint8Array(tsBuffer) })
    mocks.spanPrecision = 'f16'
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    const onDowngrade = vi.fn()
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options, onDowngrade })
    await Promise.resolve()
    // Warm up 6 clean 60fps callbacks (still pre-stall) then drive 65 stalled 50ms callbacks with 35ms GPU timestamps.
    let now = 0
    let media = 0
    let presented = 0
    for (let i = 0; i < 6; i++) {
      now += 1000 / 60
      media += 1 / 60
      presented += 1
      videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
      await Promise.resolve()
    }
    for (let i = 0; i < 65; i++) {
      now += 50
      media += 0.05
      presented += 1
      videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(renderer.diagnostics().frameInterval).toBeCloseTo(1000 / 60, 1)
    expect(onDowngrade).toHaveBeenCalledWith('performance', 'overload')
    expect(renderer.diagnostics().tier).toBe('performance')
  })

  it('caches stage bind groups for internal texture inputs across repeated frames', async () => {
    renderer = await CameraUpscaler.create({ canvas, video: videoCtl.video, options: { ...options, tier: 'performance' } })
    present(1)
    const afterFirst = vi.mocked(harness.device.createBindGroup).mock.calls.length
    present(2)
    present(3)
    // Only the crop stage (external video texture) creates a fresh bind group per frame (1/frame, not 3/frame).
    expect(vi.mocked(harness.device.createBindGroup).mock.calls.length - afterFirst).toBe(2)
  })

  it('scales frameInterval cleanly with playbackRate (0.5x/2x), calibrates zero-drop 30fps at 27ms GPU, catches cold-start 60fps drops, and isolates stale samples across source resets', async () => {
    // 1. Locked 60fps switching to 0.5x slow motion with 15ms GPU MUST NOT falsely downgrade.
    const slowTsBuf = new BigUint64Array([0n, 15_000_000n]).buffer
    harness = makeDeviceHarness({ features: ['timestamp-query'], mapReadPixels: new Uint8Array(slowTsBuf) })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    let droppedFramesCount = 0
    Object.defineProperty(videoCtl.video, 'getVideoPlaybackQuality', {
      configurable: true,
      value: () => ({ droppedVideoFrames: droppedFramesCount, totalVideoFrames: 0, corruptedVideoFrames: 0, creationTime: 0 }),
    })
    const onDowngradeSlow = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas, video: videoCtl.video, options: { ...options, tier: 'performance' }, onDowngrade: onDowngradeSlow,
    })
    let now = 0
    let media = 0
    let presented = 0
    for (let i = 0; i < 8; i++) {
      now += 1000 / 60
      media += 1 / 60
      presented += 1
      videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
      await Promise.resolve(); await Promise.resolve()
    }
    videoCtl.video.playbackRate = 0.5
    for (let i = 0; i < 65; i++) {
      now += 1000 / 30
      media += 1 / 60
      presented += 1
      videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
      await Promise.resolve(); await Promise.resolve()
    }
    expect(renderer.diagnostics().frameInterval).toBeCloseTo(1000 / 30, 1)
    expect(onDowngradeSlow).not.toHaveBeenCalled()
    renderer.dispose()

    // 2. Cold start on genuine zero-drop 30fps source with 27ms GPU calibrates to 33.33ms without false downgrade.
    const ts27 = new BigUint64Array([0n, 27_000_000n]).buffer
    harness = makeDeviceHarness({ features: ['timestamp-query'], mapReadPixels: new Uint8Array(ts27) })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    videoCtl.video.playbackRate = 1
    droppedFramesCount = 0
    const onDowngrade30 = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas, video: videoCtl.video, options: { ...options, tier: 'performance' }, onDowngrade: onDowngrade30,
    })
    now = 0; media = 0; presented = 0
    for (let i = 0; i < 70; i++) {
      now += 1000 / 30
      media += 1 / 30
      presented += 1
      videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
      await Promise.resolve(); await Promise.resolve()
    }
    expect(renderer.diagnostics().frameInterval).toBeCloseTo(1000 / 30, 1)
    expect(onDowngrade30).not.toHaveBeenCalled()
    renderer.dispose()

    // 3. Cold start on 60fps source stalling to 33.33ms at 20ms GPU (dropping every other frame) MUST stay at 16.67ms and downgrade.
    const ts20 = new BigUint64Array([0n, 20_000_000n]).buffer
    harness = makeDeviceHarness({ features: ['timestamp-query'], mapReadPixels: new Uint8Array(ts20) })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    droppedFramesCount = 0
    const onDowngradeStall = vi.fn()
    renderer = await CameraUpscaler.create({
      canvas, video: videoCtl.video, options: { ...options, tier: 'performance' }, onDowngrade: onDowngradeStall,
    })
    now = 0; media = 0; presented = 0
    for (let i = 0; i < 65; i++) {
      now += 1000 / 30
      media += 1 / 30
      presented += 1
      droppedFramesCount += 1
      videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
      await Promise.resolve(); await Promise.resolve()
    }
    expect(renderer.diagnostics().frameInterval).toBeCloseTo(1000 / 60, 1)
    expect(onDowngradeStall).toHaveBeenCalledWith('off', 'overload')
    renderer.dispose()

    // 4. Stale in-flight GPU callbacks from a previous source are ignored after loadstart/loadedmetadata.
    let releaseOldTimer!: () => void
    const oldTimerGate = new Promise<void>(resolve => { releaseOldTimer = resolve })
    const ts50 = new BigUint64Array([0n, 50_000_000n]).buffer
    harness = makeDeviceHarness({ features: ['timestamp-query'], mapReadPixels: new Uint8Array(ts50), deferMapAsync: oldTimerGate })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)
    renderer = await CameraUpscaler.create({
      canvas, video: videoCtl.video, options: { ...options, tier: 'performance' },
    })
    // Trigger a source reset while the initial 50ms timestamp readback is still pending.
    videoCtl.video.dispatchEvent(new Event('loadstart'))
    releaseOldTimer()
    await Promise.resolve(); await Promise.resolve()
    expect(renderer.diagnostics().samples).toHaveLength(0)
    renderer.dispose()

    // 5. Hidden non-live `.pip-parked` video ignores Chromium's compositor-skip droppedVideoFrames counter.
    const parkedHost = document.createElement('span')
    parkedHost.className = 'pip-parked'
    parkedHost.appendChild(videoCtl.video)
    document.body.appendChild(parkedHost)
    try {
      const ts5 = new BigUint64Array([0n, 5_000_000n]).buffer
      harness = makeDeviceHarness({ features: ['timestamp-query'], mapReadPixels: new Uint8Array(ts5) })
      vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
      installGpu(harness)
      droppedFramesCount = 0
      const onDowngradeParked = vi.fn()
      renderer = await CameraUpscaler.create({
        canvas, video: videoCtl.video, options: { ...options, tier: 'performance' }, onDowngrade: onDowngradeParked,
      })
      now = 0; media = 0; presented = 0
      for (let i = 0; i < 65; i++) {
        now += 1000 / 60
        media += 1 / 60
        presented += 1
        // Simulate Chromium incrementing droppedVideoFrames on every unsubmitted opacity:0 frame.
        droppedFramesCount += 3
        videoCtl.getCallback()!(now, { mediaTime: media, presentedFrames: presented } as VideoFrameCallbackMetadata)
        await Promise.resolve(); await Promise.resolve()
      }
      expect(onDowngradeParked).not.toHaveBeenCalled()
      renderer.dispose()
    } finally {
      parkedHost.remove()
    }
  })

  it('deduplicates 720Hz rAF fallback sub-ticks when audio-clock currentTime advances without a new decoded video frame', async () => {
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const video = document.createElement('video')
    let currentTime = 1.0
    let totalFrames = 100
    Object.defineProperties(video, {
      readyState: { configurable: true, value: 4 },
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 },
      seeking: { configurable: true, value: false },
      paused: { configurable: true, value: false },
      playbackRate: { configurable: true, value: 1 },
      currentTime: { configurable: true, get: () => currentTime },
      requestVideoFrameCallback: { configurable: true, value: undefined },
      getVideoPlaybackQuality: {
        configurable: true,
        value: () => ({ creationTime: 0, totalVideoFrames: totalFrames, droppedVideoFrames: 0, corruptedVideoFrames: 0 }),
      },
    })

    const canvas = document.createElement('canvas')
    const harness = makeDeviceHarness()
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness.context as unknown as RenderingContext)
    installGpu(harness)

    const renderer = await CameraUpscaler.create({
      canvas,
      video,
      options: { crop: { x: 0, y: 0, width: 320, height: 180 }, cssWidth: 320, cssHeight: 180, dpr: 1, tier: 'performance' },
    })
    const submitSpy = vi.mocked(harness.device.queue.submit)
    submitSpy.mockClear()

    // Initial decoded frame (totalFrames = 101) submits once.
    totalFrames = 101
    currentTime = 1.0167
    rafCallbacks.pop()!(1000)
    expect(submitSpy).toHaveBeenCalledTimes(1)

    // Ten consecutive 720Hz VSync ticks (1.39ms apart) interpolate audio-clock currentTime while totalFrames stays 101:
    // ZERO redundant GPU submissions may occur!
    for (let i = 1; i <= 10; i += 1) {
      currentTime = 1.0167 + i * (1 / 720)
      rafCallbacks.pop()!(1000 + i * (1000 / 720))
    }
    expect(submitSpy).toHaveBeenCalledTimes(1)

    // Next decoded video frame (totalFrames = 102) submits immediately.
    totalFrames = 102
    currentTime = 1.0333
    rafCallbacks.pop()!(1000 + 1000 / 60)
    expect(submitSpy).toHaveBeenCalledTimes(2)

    renderer.dispose()

    // 30fps video (33.3ms decoded interval) on a 720Hz display with 15ms GPU time must NOT
    // falsely classify normal 33.3ms intervals as dropped frames or auto-downgrade.
    rafCallbacks.length = 0
    const ts15 = new BigUint64Array([0n, 15_000_000n]).buffer
    const harness30 = makeDeviceHarness({ features: ['timestamp-query'], mapReadPixels: new Uint8Array(ts15) })
    vi.spyOn(canvas, 'getContext').mockReturnValue(harness30.context as unknown as RenderingContext)
    installGpu(harness30)
    const onDowngrade30 = vi.fn()
    const renderer30 = await CameraUpscaler.create({
      canvas,
      video,
      options: { crop: { x: 0, y: 0, width: 320, height: 180 }, cssWidth: 320, cssHeight: 180, dpr: 1, tier: 'performance' },
      onDowngrade: onDowngrade30,
    })
    let clockMs = 2000
    totalFrames = 200
    for (let f = 1; f <= 65; f += 1) {
      // 24 VSync ticks at 720Hz per 30fps video frame (1.389ms each = 33.33ms total).
      for (let sub = 0; sub < 24; sub += 1) {
        clockMs += 1000 / 720
        currentTime = 2.0 + (f * 24 + sub) / 720
        if (sub === 0) totalFrames = 200 + f
        rafCallbacks.pop()!(clockMs)
        await Promise.resolve()
      }
      await Promise.resolve()
    }
    expect(onDowngrade30).not.toHaveBeenCalled()
    renderer30.dispose()
    vi.unstubAllGlobals()
  })
})
