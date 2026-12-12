import { isNonPaintedParkedVideo } from '../playbackDiagnostics'
import { DegradeController } from './degrade'
import { FSR_WGSL } from './fsr'
import {
  bufferUsage,
  gpuEntry,
  textureUsage,
  type Descriptor,
  type GpuBuffer,
  type GpuContext,
  type GpuDevice,
  type GpuEncoder,
  type GpuLimits,
  type GpuPipeline,
  type GpuQuerySet,
  type GpuTexture,
} from './gpu'
import { outputSize, passPlan, type OutputSize, type PassPlanConstraints, type PixelCrop, type UpscalePass, type UpscaleTier } from './plan'
import { BILINEAR_WGSL, CROP_WGSL, LOAD_WGSL, VERTEX_WGSL } from './shaders'
import {
  DEFAULT_GPU_LIMITS,
  SpanAllocationError,
  SpanModel,
  UPSCALE_MANAGED_VRAM_BUDGET_BYTES,
  spanFitsDevice,
  spanMemoryBudget,
  spanWeightsBytes,
  type SpanPrecision,
} from './span'
import {
  TEMPORAL_RESIDENT_BYTES,
  TemporalAbortedError,
  TemporalCleaner,
  discontinuity,
  temporalFitsDevice,
  temporalMemoryBytes,
} from './temporal'

export interface UpscaleOptions {
  crop: PixelCrop
  cssWidth: number
  cssHeight: number
  dpr: number
  tier: Exclude<UpscaleTier, 'off'>
}

export interface TimingStats { count: number; p50: number; p95: number; max: number }

export interface UpscaleDiagnostics {
  tier: UpscaleTier
  effectiveTier: UpscaleTier
  passes: string[]
  sourceWidth: number
  sourceHeight: number
  scale: number
  width: number
  height: number
  frames: number
  inferenceFrames: number
  presented: boolean
  presentationGeneration: number
  lastMediaTime: number | null
  compareOriginal: boolean
  precision: 'f16' | 'f32' | null
  timing: 'timestamp-query' | 'queue-latency'
  gpu: TimingStats
  samples: number[]
  lifetime: TimingStats
  /** Lifetime 0.1 ms buckets, with the last bucket collecting >= 1000 ms. */
  histogram: number[]
  frameInterval: number
  adapter: { vendor: string; architecture: string; device: string; description: string } | null
}

export type DowngradeReason = 'overload' | 'span-unavailable'
export type UpscaleInitFailureReason = 'unsupported' | 'device-lost' | 'render-error' | 'aborted'

export class CameraUpscalerInitError extends Error {
  constructor(readonly reason: UpscaleInitFailureReason, message: string) {
    super(message)
    this.name = 'CameraUpscalerInitError'
  }
}

export interface CreateOptions {
  canvas: HTMLCanvasElement
  video: HTMLVideoElement
  options: UpscaleOptions
  signal?: AbortSignal
  /** Optional override for per-instance managed GPU resource budget (primarily for testing). */
  managedBudgetBytes?: number
  /**
   * Invoked when the GPU canvas is currently presented and needs a backing-size resize or
   * context reconfigure (which clears the WebGPU drawing buffer per spec). Resolve once the
   * caller has painted and committed the 2D fallback canvas on screen.
   */
  onBeforeCanvasReconfigure?: (nextPresentationGeneration: number) => Promise<void> | void
  onState?: (state: UpscaleDiagnostics) => void
  onDowngrade?: (tier: 'performance' | 'off', reason?: DowngradeReason) => void
  onFailure?: (reason: 'device-lost' | 'render-error') => void
}

interface Stage { name: string; pipeline: GpuPipeline; target: GpuTexture; size: OutputSize; uniform: GpuBuffer; bindGroups: WeakMap<GpuTexture, object> }
interface TimerSlot { query: GpuQuerySet; resolve: GpuBuffer; read: GpuBuffer; pending: boolean }
interface ValidationToken { presentationGen: number; prepareEpoch: number; snapshotEpoch: number }

const DEFAULT_FRAME_INTERVAL_MS = 1000 / 60
const MIN_NATIVE_INTERVAL_MS = 4
const MAX_NATIVE_INTERVAL_MS = 100
const MIN_EFFECTIVE_INTERVAL_MS = 4
const MAX_EFFECTIVE_INTERVAL_MS = 250
const INITIAL_CADENCE_FRAMES = 6
const FAST_CADENCE_FRAMES = 3
const SLOW_CADENCE_FRAMES = 12

function intervalNear(a: number, b: number, tolerance = 0.15): boolean {
  return Math.abs(a - b) <= Math.max(a, b) * tolerance
}

function readDroppedVideoFrames(video: HTMLVideoElement): number | null {
  if (isNonPaintedParkedVideo(video)) return null
  if (typeof video.getVideoPlaybackQuality !== 'function') return null
  const dropped = video.getVideoPlaybackQuality()?.droppedVideoFrames
  return typeof dropped === 'number' && Number.isFinite(dropped) && dropped >= 0 ? dropped : null
}

function readTotalVideoFrames(video: HTMLVideoElement): number | null {
  if (typeof video.getVideoPlaybackQuality !== 'function') return null
  const total = video.getVideoPlaybackQuality()?.totalVideoFrames
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null
}

/**
 * Tracks the video source's true native frame interval (in media time, independent of playbackRate)
 * without letting GPU-stall drops inflate the budget and blind `DegradeController`.
 */
export class FrameIntervalTracker {
  private current = DEFAULT_FRAME_INTERVAL_MS
  private isLocked = false
  private steadyStreak = 0
  private steadySum = 0
  private fastStreak = 0
  private fastSum = 0
  private slowStreak = 0
  private slowSum = 0

  get value(): number { return this.current }
  get locked(): boolean { return this.isLocked }

  resetSource(): void {
    this.current = DEFAULT_FRAME_INTERVAL_MS
    this.isLocked = false
    this.resetContinuity()
  }

  resetContinuity(): void {
    this.steadyStreak = 0
    this.steadySum = 0
    this.fastStreak = 0
    this.fastSum = 0
    this.slowStreak = 0
    this.slowSum = 0
  }

  observe(nativeDeltaMs: number, effectivePresentedDelta: number, gpuBusy: boolean): number {
    if (effectivePresentedDelta !== 1 || !Number.isFinite(nativeDeltaMs) || nativeDeltaMs < MIN_NATIVE_INTERVAL_MS || nativeDeltaMs > MAX_NATIVE_INTERVAL_MS) {
      this.fastStreak = 0
      this.fastSum = 0
      this.slowStreak = 0
      this.slowSum = 0
      return this.current
    }

    if (nativeDeltaMs < this.current * 0.88) {
      this.slowStreak = 0
      this.slowSum = 0
      this.steadyStreak = 0
      this.steadySum = 0
      const mean = this.fastStreak > 0 ? this.fastSum / this.fastStreak : nativeDeltaMs
      if (this.fastStreak > 0 && intervalNear(nativeDeltaMs, mean)) {
        this.fastStreak++
        this.fastSum += nativeDeltaMs
      } else {
        this.fastStreak = 1
        this.fastSum = nativeDeltaMs
      }
      if (this.fastStreak >= FAST_CADENCE_FRAMES) {
        this.current = Math.max(MIN_NATIVE_INTERVAL_MS, this.fastSum / this.fastStreak)
        this.isLocked = true
        this.fastStreak = 0
        this.fastSum = 0
      }
      return this.current
    }

    if (nativeDeltaMs <= this.current * 1.15) {
      this.fastStreak = 0
      this.fastSum = 0
      this.slowStreak = 0
      this.slowSum = 0
      if (!this.isLocked) {
        const mean = this.steadyStreak > 0 ? this.steadySum / this.steadyStreak : nativeDeltaMs
        if (this.steadyStreak > 0 && intervalNear(nativeDeltaMs, mean)) {
          this.steadyStreak++
          this.steadySum += nativeDeltaMs
        } else {
          this.steadyStreak = 1
          this.steadySum = nativeDeltaMs
        }
        if (this.steadyStreak >= INITIAL_CADENCE_FRAMES) {
          this.current = Math.min(MAX_NATIVE_INTERVAL_MS, Math.max(MIN_NATIVE_INTERVAL_MS, this.steadySum / this.steadyStreak))
          this.isLocked = true
          this.steadyStreak = 0
          this.steadySum = 0
        }
      }
      return this.current
    }

    // Slower cadence: never allow GPU backpressure drops to inflate the frame budget.
    this.fastStreak = 0
    this.fastSum = 0
    this.steadyStreak = 0
    this.steadySum = 0
    if (gpuBusy) {
      this.slowStreak = 0
      this.slowSum = 0
      return this.current
    }
    const mean = this.slowStreak > 0 ? this.slowSum / this.slowStreak : nativeDeltaMs
    if (this.slowStreak > 0 && intervalNear(nativeDeltaMs, mean)) {
      this.slowStreak++
      this.slowSum += nativeDeltaMs
    } else {
      this.slowStreak = 1
      this.slowSum = nativeDeltaMs
    }
    const required = this.isLocked ? SLOW_CADENCE_FRAMES : INITIAL_CADENCE_FRAMES
    if (this.slowStreak >= required) {
      this.current = Math.min(MAX_NATIVE_INTERVAL_MS, Math.max(MIN_NATIVE_INTERVAL_MS, this.slowSum / this.slowStreak))
      this.isLocked = true
      this.slowStreak = 0
      this.slowSum = 0
    }
    return this.current
  }
}

export interface UpscaleResourcePlan {
  scale: number
  effectiveTier: UpscaleTier
  passes: UpscalePass[]
  cropTarget: OutputSize
  output: OutputSize
  managedBytes: number
  wantsSpan: boolean
  spanCandidateBytes: number | null
}

export interface PlanResourceOptions {
  budgetBytes?: number
  spanUnavailable?: boolean
  spanReady?: boolean
  spanResident?: boolean
  spanLoading?: boolean
  spanSoftBudgetBytes?: number
  temporalSoftBudgetBytes?: number
  fsrSoftBudgetBytes?: number
}

const STAGE_UNIFORM_BYTES = 48
const TIMER_SLOT_COUNT = 3
const TIMER_BYTES_PER_SLOT = 32
const CROP_BYTES_PER_PIXEL = 8

/**
 * Three independent ownership tables separate:
 * 1. `latestCanvasClaim`: which `create()` request currently has authority to drive `canvas`.
 * 2. `activeContextConfigurer`: which instance last succeeded `context.configure()` (only it may `unconfigure()`).
 * 3. `activeCanvasDiagnostics`: which instance installed `upscaleDiagnostics` / `readUpscalePixels` on `canvas`.
 */
const latestCanvasClaim = new WeakMap<HTMLCanvasElement, symbol>()
const activeContextConfigurer = new WeakMap<object, symbol>()
const activeCanvasDiagnostics = new WeakMap<HTMLCanvasElement, symbol>()

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function safeDestroy(resource: { destroy(): void } | null | undefined): void {
  if (!resource) return
  try { resource.destroy() } catch { /* ignore lost device */ }
}

function clampToDimension(size: OutputSize, maxDim: number): OutputSize {
  const safeW = Number.isFinite(size.width) && size.width >= 1 ? Math.round(size.width) : 1
  const safeH = Number.isFinite(size.height) && size.height >= 1 ? Math.round(size.height) : 1
  const limit = Math.max(1, Math.floor(maxDim))
  const longest = Math.max(safeW, safeH)
  if (longest <= limit) return { width: safeW, height: safeH }
  const ratio = limit / longest
  return {
    width: Math.min(limit, Math.max(1, Math.round(safeW * ratio))),
    height: Math.min(limit, Math.max(1, Math.round(safeH * ratio))),
  }
}

/**
 * Single deterministic planner for managed GPU working-set allocations (crop texture, temporal
 * textures + resident buffers, SPAN feature/output/uniform/weight buffers, stage textures/uniforms,
 * and timestamp query buffers). Browser swapchain drawables and driver internal scratch are outside
 * application-declared allocations.
 */
export function planUpscaleResources(
  tier: UpscaleTier,
  rawCrop: OutputSize,
  rawOutput: OutputSize,
  precision: SpanPrecision,
  limits?: GpuLimits,
  timing: 'timestamp-query' | 'queue-latency' = 'queue-latency',
  options?: PlanResourceOptions,
): UpscaleResourcePlan {
  const maxTexture2D = positiveLimit(limits?.maxTextureDimension2D, DEFAULT_GPU_LIMITS.maxTextureDimension2D)
  const safeRawCrop: OutputSize = {
    width: Number.isFinite(rawCrop.width) && rawCrop.width >= 1 ? Math.round(rawCrop.width) : 1,
    height: Number.isFinite(rawCrop.height) && rawCrop.height >= 1 ? Math.round(rawCrop.height) : 1,
  }
  const output = clampToDimension(rawOutput, Math.min(2560, maxTexture2D))
  const reportedScale = Math.max(output.width / safeRawCrop.width, output.height / safeRawCrop.height)
  const cropTarget = clampToDimension(safeRawCrop, maxTexture2D)

  if (tier === 'off') {
    return { scale: reportedScale, effectiveTier: 'off', passes: [], cropTarget, output, managedBytes: 0, wantsSpan: false, spanCandidateBytes: null }
  }

  const budgetBytes = positiveLimit(options?.budgetBytes, UPSCALE_MANAGED_VRAM_BUDGET_BYTES)
  const spanLimit = Math.min(budgetBytes, positiveLimit(options?.spanSoftBudgetBytes, budgetBytes))
  const temporalLimit = Math.min(budgetBytes, positiveLimit(options?.temporalSoftBudgetBytes, budgetBytes))
  const fsrLimit = Math.min(budgetBytes, positiveLimit(options?.fsrSoftBudgetBytes, budgetBytes))
  const fixedResidentBytes = TEMPORAL_RESIDENT_BYTES + (timing === 'timestamp-query' ? TIMER_SLOT_COUNT * TIMER_BYTES_PER_SLOT : 0)
  const weightsBytes = spanWeightsBytes(precision)

  const evaluate = (
    targetCrop: OutputSize,
    constraints: PassPlanConstraints,
    reserveWeights: boolean,
    targetOutput: OutputSize = output,
  ) => {
    const plan = passPlan(tier, targetCrop, targetOutput, constraints)
    const usesSpan = plan.passes.includes('span')
    const usesTemporal = plan.passes.includes('temporal')
    const usesEasu = plan.passes.includes('easu')
    const cropBytes = targetCrop.width * targetCrop.height * CROP_BYTES_PER_PIXEL
    const temporalBytes = usesTemporal ? temporalMemoryBytes(targetCrop) : 0
    const spanBudget = usesSpan ? spanMemoryBudget(targetCrop.width, targetCrop.height, precision) : null
    const spanWeights = (usesSpan || reserveWeights || options?.spanResident || options?.spanLoading) ? weightsBytes : 0
    const spanWorkingSet = spanBudget ? spanBudget.workingSetBytes : 0
    const stageCount = usesEasu ? 4 : 3
    // `original` (4 Bpp) + either `easu` (8 Bpp) + `rcas` (4 Bpp) or `bilinear` (4 Bpp)
    const stageTextureBytes = targetOutput.width * targetOutput.height * (usesEasu ? 16 : 8)
    const stageUniformBytes = stageCount * STAGE_UNIFORM_BYTES
    const managedBytes = fixedResidentBytes + cropBytes + temporalBytes + spanWeights + spanWorkingSet + stageTextureBytes + stageUniformBytes
    return { plan, usesSpan, usesTemporal, usesEasu, managedBytes }
  }

  // 1. Check whether SPAN fits unified budget & device limits (for quality tier with > 1.2x scaling).
  let wantsSpan = false
  let spanCandidateBytes: number | null = null
  if (tier === 'quality' && reportedScale > 1.2 && !options?.spanUnavailable) {
    const spanCandidates: PassPlanConstraints[] = [
      { spanAllowed: true, temporalAllowed: true, fsrAllowed: true },
      { spanAllowed: true, temporalAllowed: true, fsrAllowed: false },
    ]
    for (const constraints of spanCandidates) {
      const candidate = evaluate(cropTarget, constraints, true)
      if (!candidate.usesSpan) continue
      const fsrOk = !candidate.usesEasu || candidate.managedBytes <= fsrLimit
      if (
        spanFitsDevice(cropTarget.width, cropTarget.height, precision, limits, spanLimit)
        && temporalFitsDevice(cropTarget, limits, temporalLimit)
        && candidate.managedBytes <= spanLimit
        && candidate.managedBytes <= budgetBytes
        && fsrOk
      ) {
        wantsSpan = true
        spanCandidateBytes = candidate.managedBytes
        if (options?.spanReady) {
          return {
            scale: reportedScale,
            effectiveTier: candidate.plan.effectiveTier,
            passes: candidate.plan.passes,
            cropTarget,
            output,
            managedBytes: candidate.managedBytes,
            wantsSpan: true,
            spanCandidateBytes,
          }
        }
        break
      }
    }
  }

  // 2. Non-SPAN (or async SPAN loading fallback) deterministic ladder under the exact same budget ledger.
  const fallbackCandidates: PassPlanConstraints[] = [
    { spanAllowed: false, temporalAllowed: true, fsrAllowed: true },
    { spanAllowed: false, temporalAllowed: true, fsrAllowed: false },
    { spanAllowed: false, temporalAllowed: false, fsrAllowed: true },
    { spanAllowed: false, temporalAllowed: false, fsrAllowed: false },
  ]
  for (const constraints of fallbackCandidates) {
    const candidate = evaluate(cropTarget, constraints, wantsSpan)
    const temporalOk = !candidate.usesTemporal || (
      temporalFitsDevice(cropTarget, limits, temporalLimit)
      && candidate.managedBytes <= temporalLimit
    )
    const fsrOk = !candidate.usesEasu || candidate.managedBytes <= fsrLimit
    if (temporalOk && fsrOk && candidate.managedBytes <= budgetBytes) {
      return {
        scale: reportedScale,
        effectiveTier: candidate.plan.effectiveTier,
        passes: candidate.plan.passes,
        cropTarget,
        output,
        managedBytes: candidate.managedBytes,
        wantsSpan,
        spanCandidateBytes,
      }
    }
  }

  // 3. Extreme crop or tiny budget: jointly scale crop and output proportionally to stay strictly within budget,
  // or return an empty pass plan so allocateForPlan falls back cleanly to 2D without over-allocating.
  // Note: CROP_WGSL still samples UV-normalized `options.crop`, so when `cropTarget` is clamped below
  // `rawCrop`, the `original` comparison output includes this pre-downsampling step.
  const fixedOverhead = fixedResidentBytes
    + ((options?.spanResident || options?.spanLoading) ? weightsBytes : 0)
    + 3 * STAGE_UNIFORM_BYTES
  const availablePixelBytes = budgetBytes - fixedOverhead
  if (availablePixelBytes < CROP_BYTES_PER_PIXEL + 8) {
    return {
      scale: reportedScale,
      effectiveTier: 'off',
      passes: [],
      cropTarget: { width: 1, height: 1 },
      output: { width: 1, height: 1 },
      managedBytes: fixedOverhead,
      wantsSpan: false,
      spanCandidateBytes: null,
    }
  }
  const totalPixelBytes = cropTarget.width * cropTarget.height * CROP_BYTES_PER_PIXEL + output.width * output.height * 8
  const jointScale = totalPixelBytes > availablePixelBytes ? Math.sqrt(availablePixelBytes / totalPixelBytes) : 1
  const scaledCrop: OutputSize = {
    width: Math.max(1, Math.floor(cropTarget.width * jointScale)),
    height: Math.max(1, Math.floor(cropTarget.height * jointScale)),
  }
  const scaledOutput: OutputSize = {
    width: Math.max(1, Math.floor(output.width * jointScale)),
    height: Math.max(1, Math.floor(output.height * jointScale)),
  }
  while (scaledCrop.width * scaledCrop.height * CROP_BYTES_PER_PIXEL + scaledOutput.width * scaledOutput.height * 8 > availablePixelBytes) {
    const outArea = scaledOutput.width * scaledOutput.height
    const cropArea = scaledCrop.width * scaledCrop.height
    if (outArea >= cropArea && (scaledOutput.width > 1 || scaledOutput.height > 1)) {
      if (scaledOutput.width >= scaledOutput.height && scaledOutput.width > 1) scaledOutput.width--
      else if (scaledOutput.height > 1) scaledOutput.height--
    } else if (scaledCrop.width >= scaledCrop.height && scaledCrop.width > 1) {
      scaledCrop.width--
    } else if (scaledCrop.height > 1) {
      scaledCrop.height--
    } else {
      break
    }
  }
  const minimal = evaluate(scaledCrop, { spanAllowed: false, temporalAllowed: false, fsrAllowed: false }, false, scaledOutput)
  const actualScale = Math.max(scaledOutput.width / safeRawCrop.width, scaledOutput.height / safeRawCrop.height)
  return {
    scale: actualScale,
    effectiveTier: minimal.plan.effectiveTier,
    passes: minimal.plan.passes,
    cropTarget: scaledCrop,
    output: scaledOutput,
    managedBytes: minimal.managedBytes,
    wantsSpan: false,
    spanCandidateBytes: null,
  }
}

export async function probeWebGpu(): Promise<boolean> {
  try { return Boolean(await gpuEntry()?.requestAdapter({ powerPreference: 'high-performance' })) } catch { return false }
}

const EASU_WGSL = LOAD_WGSL + FSR_WGSL + /* wgsl */ `
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  return vec4f(easu(floor(position.xy)), 1.0);
}
`
const RCAS_WGSL = LOAD_WGSL + FSR_WGSL + /* wgsl */ `
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  return vec4f(rcas(vec2i(position.xy)), 1.0);
}
`

function stats(samples: readonly number[]): TimingStats {
  if (!samples.length) return { count: 0, p50: 0, p95: 0, max: 0 }
  const sorted = [...samples].sort((a, b) => a - b)
  return { count: sorted.length, p50: sorted[Math.floor((sorted.length - 1) * 0.5)]!, p95: sorted[Math.floor((sorted.length - 1) * 0.95)]!, max: sorted.at(-1)! }
}

/** Owns only presentation resources, never the commentary element or recognition frames. */
export class CameraUpscaler {
  private readonly owner: symbol
  private options: UpscaleOptions
  private readonly device: GpuDevice
  private readonly context: GpuContext
  private readonly format: string
  private sampler: object | null = null
  private readonly pipelines = new Map<string, GpuPipeline>()
  private stages: Stage[] = []
  private stageTextures: GpuTexture[] = []
  private stageBuffers: GpuBuffer[] = []
  private timers: TimerSlot[] = []
  private controller: DegradeController
  private temporal: TemporalCleaner | null = null
  private span: SpanModel | null = null
  private loadingSpan = false
  private spanUnavailable = false
  private spanOutput: GpuTexture | null = null
  private spanAbortController: AbortController | null = null
  private planned: UpscaleResourcePlan = {
    scale: 0, effectiveTier: 'off', passes: [], cropTarget: { width: 1, height: 1 }, output: { width: 1, height: 1 }, managedBytes: 0, wantsSpan: false, spanCandidateBytes: null,
  }
  private readonly managedBudgetBytes: number
  private spanSoftBudgetBytes = Number.POSITIVE_INFINITY
  private temporalSoftBudgetBytes = Number.POSITIVE_INFINITY
  private fsrSoftBudgetBytes = Number.POSITIVE_INFINITY
  private currentManagedBytes = 0
  private disposed = false
  private initialized = false
  private creating = true
  private failed = false
  private failureReason: 'device-lost' | 'render-error' | null = null
  private dirty = true
  private dirtyVersion = 0
  private prepareEpoch = 0
  private prepareState: 'idle' | 'preparing' | 'ready' = 'idle'
  private snapshotEpoch = 0
  private presentationGeneration = 0
  private presented = false
  private validatingToken: ValidationToken | null = null
  private configuredContext = false
  private pendingCallbackFrame: { now: number; mediaTime: number; droppedFrame: boolean } | null = null
  private compareOriginal = false
  private originalValid = false
  private interacting = false
  private bypassedSpanDuringInteraction = false
  private readonly textureViews = new WeakMap<GpuTexture, object>()
  private callback = 0
  private usesVideoCallback = false
  private frames = 0
  private inferenceFrames = 0
  private hasOutput = false
  private nextInference = -Infinity
  private lastProcessedTime: number | null = null
  private readonly cadence = new FrameIntervalTracker()
  private sourceEpoch = 0
  private lastMeasuredGpuMs: number | null = null
  private previousMediaTime: number | null = null
  private previousPresented = 0
  private previousDroppedQualityFrames: number | null = null
  private previousCallbackNow: number | null = null
  private lastFallbackVideoFrames: number | null = null
  private lastFallbackFrameAdvanceNow = -Infinity
  private lastFallbackProcessNow = -Infinity
  private inFlightQueueSubmissions = 0
  private readbackInFlight = false
  private activeReadbackBuffer: GpuBuffer | null = null
  private published = 0
  private samples: number[] = []
  private histogram = new Array<number>(10001).fill(0)
  private measured = 0
  private maximum = 0
  private adapter: UpscaleDiagnostics['adapter']
  private readonly limits: GpuLimits
  private readonly timing: UpscaleDiagnostics['timing']
  private listenersAttached = false

  private readonly onAbort = (): void => { this.dispose() }
  private readonly onUncapturedError = (): void => { this.fail('render-error') }
  private readonly invalidate = (): void => {
    this.temporal?.invalidate()
    this.hasOutput = false
    this.originalValid = false
    this.bypassedSpanDuringInteraction = false
    this.snapshotEpoch++
    this.lastProcessedTime = null
    this.previousCallbackNow = null
    this.lastFallbackVideoFrames = null
    this.lastFallbackFrameAdvanceNow = -Infinity
    this.lastFallbackProcessNow = -Infinity
    this.nextInference = -Infinity
  }
  private readonly onSeeking = (): void => {
    this.invalidate()
    this.previousMediaTime = null
    this.previousDroppedQualityFrames = null
    this.cadence.resetContinuity()
  }
  private readonly onSourceReset = (): void => {
    this.invalidate()
    this.sourceEpoch++
    this.previousMediaTime = null
    this.previousPresented = 0
    this.previousDroppedQualityFrames = null
    this.lastMeasuredGpuMs = null
    this.cadence.resetSource()
    this.controller.resetWindow()
  }
  private readonly metadataChanged = (): void => {
    this.onSourceReset()
    this.dirty = true
    this.dirtyVersion++
  }
  private readonly pausedFrame = (): void => {
    if (this.config.video.paused && !this.config.video.seeking) {
      this.frame(performance.now(), this.config.video.currentTime)
    }
  }
  private readonly onVideoPause = (): void => {
    if (this.bypassedSpanDuringInteraction && !this.interacting && !this.config.video.seeking) {
      this.frame(performance.now(), this.config.video.currentTime)
    }
  }

  /** Pure field assignment — all fallible GPU allocations and listeners live in `attach()` / `initialize()`. */
  private constructor(
    private readonly config: CreateOptions,
    owner: symbol,
    device: GpuDevice,
    context: GpuContext,
    format: string,
    adapter: UpscaleDiagnostics['adapter'],
    limits: GpuLimits,
  ) {
    this.owner = owner
    this.options = config.options
    this.device = device
    this.context = context
    this.format = format
    this.adapter = adapter
    this.limits = limits
    this.managedBudgetBytes = positiveLimit(config.managedBudgetBytes, UPSCALE_MANAGED_VRAM_BUDGET_BYTES)
    this.controller = new DegradeController(this.options.tier)
    this.timing = device.features.has('timestamp-query') ? 'timestamp-query' : 'queue-latency'
  }

  private isClaimActive(): boolean {
    return !this.config.signal?.aborted && latestCanvasClaim.get(this.config.canvas) === this.owner
  }

  private canOperate(): boolean {
    return !this.disposed && !this.failed && this.isClaimActive()
  }

  private checkInitAlive(): void {
    if (this.disposed || !this.isClaimActive()) {
      throw new CameraUpscalerInitError('aborted', 'WebGPU initialization aborted')
    }
    if (this.failed) {
      throw new CameraUpscalerInitError(this.failureReason ?? 'device-lost', 'WebGPU device lost during initialization')
    }
  }

  private hasErrorScopes(): boolean {
    return typeof this.device.pushErrorScope === 'function' && typeof this.device.popErrorScope === 'function'
  }

  private attach(): void {
    this.config.signal?.addEventListener('abort', this.onAbort, { once: true })
    this.checkInitAlive()
    this.sampler = this.device.createSampler({ minFilter: 'linear', magFilter: 'linear' })
    this.device.lost
      .then(({ reason }) => { if (!this.disposed && reason !== 'destroyed') this.fail('device-lost') })
      .catch(() => { if (!this.disposed) this.fail('device-lost') })
    this.device.addEventListener('uncapturederror', this.onUncapturedError)
    this.config.video.addEventListener('seeking', this.onSeeking)
    for (const event of ['emptied', 'loadstart']) this.config.video.addEventListener(event, this.onSourceReset)
    this.config.video.addEventListener('loadedmetadata', this.metadataChanged)
    this.config.video.addEventListener('seeked', this.pausedFrame)
    this.config.video.addEventListener('loadeddata', this.pausedFrame)
    this.config.video.addEventListener('pause', this.onVideoPause)
    this.listenersAttached = true
  }

  static async create(config: CreateOptions): Promise<CameraUpscaler> {
    if (config.signal?.aborted) throw new CameraUpscalerInitError('aborted', 'WebGPU initialization aborted')
    const owner = Symbol('camera-upscaler')
    latestCanvasClaim.set(config.canvas, owner)
    const claimAlive = () => !config.signal?.aborted && latestCanvasClaim.get(config.canvas) === owner

    let device: GpuDevice | null = null
    let renderer: CameraUpscaler | null = null
    const cleanupEarlyAbort = () => {
      if (renderer) renderer.dispose()
      else if (device) { safeDestroy(device); device = null }
    }
    config.signal?.addEventListener('abort', cleanupEarlyAbort, { once: true })

    try {
      const gpu = gpuEntry()
      if (!gpu) throw new CameraUpscalerInitError('unsupported', 'WebGPU unavailable')
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' })
      if (!claimAlive()) throw new CameraUpscalerInitError('aborted', 'WebGPU initialization aborted')
      if (!adapter) throw new CameraUpscalerInitError('unsupported', 'WebGPU adapter unavailable')
      const requiredFeatures = ['timestamp-query', 'shader-f16'].filter(feature => adapter.features.has(feature))
      try {
        device = await adapter.requestDevice({ requiredFeatures })
      } catch (error) {
        if (!claimAlive()) throw new CameraUpscalerInitError('aborted', 'WebGPU initialization aborted')
        throw new CameraUpscalerInitError('unsupported', error instanceof Error ? error.message : 'WebGPU device unavailable')
      }
      if (!claimAlive()) {
        safeDestroy(device)
        device = null
        throw new CameraUpscalerInitError('aborted', 'WebGPU initialization aborted')
      }
      const context = config.canvas.getContext('webgpu') as unknown as GpuContext | null
      if (!context) {
        safeDestroy(device)
        device = null
        throw new CameraUpscalerInitError('unsupported', 'WebGPU canvas unavailable')
      }
      const info = adapter.info
      const limits: GpuLimits = {
        maxStorageBufferBindingSize: device.limits?.maxStorageBufferBindingSize ?? adapter.limits?.maxStorageBufferBindingSize,
        maxBufferSize: device.limits?.maxBufferSize ?? adapter.limits?.maxBufferSize,
        maxTextureDimension2D: device.limits?.maxTextureDimension2D ?? adapter.limits?.maxTextureDimension2D,
        maxComputeWorkgroupsPerDimension: device.limits?.maxComputeWorkgroupsPerDimension ?? adapter.limits?.maxComputeWorkgroupsPerDimension,
      }
      renderer = new CameraUpscaler(
        config,
        owner,
        device,
        context,
        gpu.getPreferredCanvasFormat(),
        info ? { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description } : null,
        limits,
      )
      config.signal?.removeEventListener('abort', cleanupEarlyAbort)
      renderer.attach()
      await renderer.initialize()
      renderer.checkInitAlive()

      Object.defineProperties(config.canvas, {
        upscaleDiagnostics: { configurable: true, get: () => renderer!.diagnostics() },
        readUpscalePixels: { configurable: true, value: (original?: boolean) => renderer!.readback(original) },
      })
      activeCanvasDiagnostics.set(config.canvas, owner)

      renderer.initialized = true
      renderer.frame(performance.now(), config.video.currentTime)
      renderer.checkInitAlive()
      renderer.creating = false
      renderer.schedule()
      return renderer
    } catch (error) {
      config.signal?.removeEventListener('abort', cleanupEarlyAbort)
      // Classify BEFORE dispose() clears latestCanvasClaim so genuine init errors are not misclassified as 'aborted'.
      const wasAborted = !claimAlive() || (renderer !== null && renderer.disposed)
      const recordedFailure = renderer?.failed ? (renderer.failureReason ?? 'device-lost') : null
      let classified: CameraUpscalerInitError
      if (error instanceof CameraUpscalerInitError) {
        classified = error
      } else if (wasAborted) {
        classified = new CameraUpscalerInitError('aborted', 'WebGPU initialization aborted')
      } else if (recordedFailure) {
        classified = new CameraUpscalerInitError(recordedFailure, error instanceof Error ? error.message : 'WebGPU device lost during initialization')
      } else {
        classified = new CameraUpscalerInitError('render-error', error instanceof Error ? error.message : 'WebGPU initialization failed')
      }
      if (renderer) renderer.dispose()
      else {
        safeDestroy(device)
        if (latestCanvasClaim.get(config.canvas) === owner) latestCanvasClaim.delete(config.canvas)
      }
      throw classified
    }
  }

  private async initialize(): Promise<void> {
    const minimumRequiredBytes = TEMPORAL_RESIDENT_BYTES
      + (this.timing === 'timestamp-query' ? TIMER_SLOT_COUNT * TIMER_BYTES_PER_SLOT : 0)
      + 3 * STAGE_UNIFORM_BYTES
      + CROP_BYTES_PER_PIXEL
      + 8
    if (this.managedBudgetBytes < minimumRequiredBytes) {
      throw new CameraUpscalerInitError('render-error', 'Managed VRAM budget below minimum required pipeline overhead')
    }
    const sources = [
      { name: 'crop', wgsl: CROP_WGSL, format: 'rgba16float' },
      { name: 'bilinear', wgsl: BILINEAR_WGSL, format: this.format },
      { name: 'easu', wgsl: EASU_WGSL, format: 'rgba16float' },
      { name: 'rcas', wgsl: RCAS_WGSL, format: this.format },
    ]
    await Promise.all(sources.map(async ({ name, wgsl, format }) => {
      const module = this.device.createShaderModule({ label: `camera-${name}`, code: VERTEX_WGSL + wgsl })
      const pipeline = await this.device.createRenderPipelineAsync({
        label: `camera-${name}`, layout: 'auto', vertex: { module, entryPoint: 'vertexMain' },
        fragment: { module, entryPoint: 'fragmentMain', targets: [{ format }] }, primitive: { topology: 'triangle-list' },
      })
      if (this.canOperate()) this.pipelines.set(name, pipeline)
    }))
    this.checkInitAlive()

    let cleaner: TemporalCleaner | null = null
    try {
      cleaner = await TemporalCleaner.create(this.device, {
        shouldAbort: () => this.disposed || this.failed || !this.isClaimActive(),
      })
    } catch (error) {
      if (error instanceof TemporalAbortedError) {
        // Distinguish real cancellation/supersession from device-lost/render-error recorded during compile.
        this.checkInitAlive()
      }
      this.checkInitAlive()
      throw error
    }
    if (!this.canOperate()) {
      try { cleaner.dispose() } catch { /* ignore lost device */ }
      this.checkInitAlive()
    }
    this.temporal = cleaner

    if (this.timing === 'timestamp-query') {
      for (let i = 0; i < TIMER_SLOT_COUNT; i++) {
        this.checkInitAlive()
        let query: GpuQuerySet | null = null
        let resolve: GpuBuffer | null = null
        let read: GpuBuffer | null = null
        try {
          query = this.device.createQuerySet({ type: 'timestamp', count: 2 })
          resolve = this.device.createBuffer({ size: 16, usage: bufferUsage.QUERY_RESOLVE | bufferUsage.COPY_SRC })
          read = this.device.createBuffer({ size: 16, usage: bufferUsage.MAP_READ | bufferUsage.COPY_DST })
          this.timers.push({ query, resolve, read, pending: false })
        } catch (error) {
          safeDestroy(read)
          safeDestroy(resolve)
          safeDestroy(query)
          throw error
        }
      }
    }
    this.checkInitAlive()
  }

  update(options: UpscaleOptions): void {
    if (!this.canOperate()) return
    const previous = this.options
    if (options.tier !== previous.tier) {
      this.controller = new DegradeController(options.tier)
      this.lastMeasuredGpuMs = null
      this.spanUnavailable = false
      this.spanSoftBudgetBytes = Number.POSITIVE_INFINITY
      this.temporalSoftBudgetBytes = Number.POSITIVE_INFINITY
      this.fsrSoftBudgetBytes = Number.POSITIVE_INFINITY
    }
    const cropChanged = (['x', 'y', 'width', 'height'] as const).some(key => previous.crop[key] !== options.crop[key])
    const changed = cropChanged || options.tier !== previous.tier || options.cssWidth !== previous.cssWidth
      || options.cssHeight !== previous.cssHeight || options.dpr !== previous.dpr
    if (cropChanged) this.invalidate()
    this.options = options
    if (changed) {
      this.dirty = true
      this.dirtyVersion++
    }
    if (this.config.video.paused && !this.config.video.seeking) {
      this.frame(performance.now(), this.config.video.currentTime)
    }
  }

  private cancelActiveReadback(): void {
    if (this.activeReadbackBuffer) {
      safeDestroy(this.activeReadbackBuffer)
      this.activeReadbackBuffer = null
    }
    this.readbackInFlight = false
  }

  private releaseStages(): void {
    this.cancelActiveReadback()
    this.snapshotEpoch++
    for (const buffer of this.stageBuffers) safeDestroy(buffer)
    for (const texture of this.stageTextures) safeDestroy(texture)
    this.stages = []
    this.stageBuffers = []
    this.stageTextures = []
    this.hasOutput = false
    this.originalValid = false
    this.bypassedSpanDuringInteraction = false
  }

  private releaseGpuWorkingSets(): void {
    this.releaseStages()
    try { this.temporal?.releaseWorkingSet() } catch { /* ignore lost device */ }
    try { this.span?.releaseWorkingSet?.() } catch { /* ignore lost device */ }
    this.spanOutput = null
    this.currentManagedBytes = 0
  }

  private downgradeSpanUnavailable(): void {
    this.spanUnavailable = true
    this.dirty = true
    this.dirtyVersion++
    if (this.controller.force('performance')) {
      if (this.canOperate()) {
        this.config.onState?.(this.diagnostics())
        this.config.onDowngrade?.('performance', 'span-unavailable')
      }
    } else if (this.canOperate()) {
      this.config.onState?.(this.diagnostics())
    }
  }

  private currentPrecision(): SpanPrecision {
    return this.span?.precision ?? (this.device.features.has('shader-f16') ? 'f16' : 'f32')
  }

  private computePlan(): UpscaleResourcePlan {
    const { options } = this
    const maxTexture2D = positiveLimit(this.limits.maxTextureDimension2D, DEFAULT_GPU_LIMITS.maxTextureDimension2D)
    const rawCrop = { width: Math.max(1, Math.round(options.crop.width)), height: Math.max(1, Math.round(options.crop.height)) }
    const output = outputSize(options.cssWidth, options.cssHeight, options.dpr, Math.min(2560, maxTexture2D))
    return planUpscaleResources(
      this.controller.tier,
      rawCrop,
      output,
      this.currentPrecision(),
      this.limits,
      this.timing,
      {
        budgetBytes: this.managedBudgetBytes,
        spanUnavailable: this.spanUnavailable,
        spanReady: Boolean(this.span),
        spanResident: Boolean(this.span),
        spanLoading: this.loadingSpan,
        spanSoftBudgetBytes: this.spanSoftBudgetBytes,
        temporalSoftBudgetBytes: this.temporalSoftBudgetBytes,
        fsrSoftBudgetBytes: this.fsrSoftBudgetBytes,
      },
    )
  }

  private startSpanLoad(attemptedManagedBytes: number): void {
    if (this.span || this.loadingSpan || this.spanUnavailable || !this.canOperate()) return
    this.loadingSpan = true
    this.spanAbortController?.abort()
    const abort = new AbortController()
    this.spanAbortController = abort
    const precision = this.currentPrecision()
    void SpanModel.create(this.device, precision, {
      signal: abort.signal,
      shouldAbort: () => this.disposed || this.failed || !this.isClaimActive(),
    }).then(model => {
      this.loadingSpan = false
      if (this.spanAbortController === abort) this.spanAbortController = null
      if (!this.canOperate()) {
        try { model.dispose() } catch { /* ignore lost device */ }
        return
      }
      this.span = model
      this.dirty = true
      this.dirtyVersion++
      this.nextInference = -Infinity
      if (this.prepareState !== 'preparing' && this.config.video.paused && !this.config.video.seeking) {
        this.frame(performance.now(), this.config.video.currentTime)
      }
    }).catch((error: unknown) => {
      this.loadingSpan = false
      if (this.spanAbortController === abort) this.spanAbortController = null
      if (!this.canOperate()) return
      if (error instanceof SpanAllocationError && error.kind === 'aborted') return
      if (error instanceof SpanAllocationError && error.kind === 'oom') {
        // Record the failing candidate's total managed budget so smaller crops can retry SPAN without infinite loops.
        this.spanSoftBudgetBytes = Math.min(this.spanSoftBudgetBytes, Math.max(0, attemptedManagedBytes - 1))
        this.dirty = true
        this.dirtyVersion++
        if (this.prepareState !== 'preparing') this.prepareResources(true)
        return
      }
      this.downgradeSpanUnavailable()
    })
  }

  private tightenSoftBudgetForOom(plan: UpscaleResourcePlan): boolean {
    const ceiling = Math.max(0, plan.managedBytes - 1)
    if (plan.passes.includes('span')) {
      this.spanSoftBudgetBytes = Math.min(this.spanSoftBudgetBytes, ceiling)
      return true
    }
    if (plan.passes.includes('temporal')) {
      this.temporalSoftBudgetBytes = Math.min(this.temporalSoftBudgetBytes, ceiling)
      return true
    }
    if (plan.passes.includes('easu')) {
      this.fsrSoftBudgetBytes = Math.min(this.fsrSoftBudgetBytes, ceiling)
      return true
    }
    return false
  }

  private wakeAfterPrepare(): void {
    if (!this.canOperate() || this.prepareState !== 'ready' || this.dirty) return
    if (this.config.video.readyState < 2 || !this.config.video.videoWidth || this.config.video.seeking) return
    const pending = this.pendingCallbackFrame
    this.pendingCallbackFrame = null
    if (pending) {
      this.frame(pending.now, pending.mediaTime, pending.droppedFrame)
    } else if (this.config.video.paused || !this.presented) {
      this.frame(performance.now(), this.config.video.currentTime)
    }
  }

  private prepareResources(wakeOnSyncReady = false): void {
    if (!this.canOperate()) return
    const epoch = ++this.prepareEpoch
    const startDirtyVersion = this.dirtyVersion
    try {
      const plan = this.computePlan()

      const sizeChanged = this.config.canvas.width !== plan.output.width || this.config.canvas.height !== plan.output.height
      const needsConfigure = !this.configuredContext || activeContextConfigurer.get(this.context) !== this.owner
      const needsCanvasReset = sizeChanged || needsConfigure

      if (needsCanvasReset && this.presented) {
        const nextGen = this.presentationGeneration + 1
        const handoff = this.config.onBeforeCanvasReconfigure?.(nextGen)
        if (handoff && typeof (handoff as Promise<void>).then === 'function') {
          this.prepareState = 'preparing'
          void (handoff as Promise<void>).then(() => {
            if (!this.canOperate()) return
            // Adopt the display handoff generation BEFORE checking dirtyVersion so A -> B -> A oscillation
            // never strands the UI on stale generation N.
            this.presentationGeneration = Math.max(this.presentationGeneration, nextGen)
            this.presented = false
            this.validatingToken = null
            if (epoch !== this.prepareEpoch) return
            if (this.dirtyVersion !== startDirtyVersion) {
              this.prepareState = 'idle'
              this.prepareResources(true)
              return
            }
            this.allocateForPlan(epoch, startDirtyVersion, plan, true)
          }).catch(() => {
            if (!this.canOperate() || epoch !== this.prepareEpoch) return
            this.prepareState = 'idle'
            this.fail('render-error')
          })
          return
        }
        this.presentationGeneration = nextGen
        this.presented = false
        this.validatingToken = null
        this.config.onState?.(this.diagnostics())
      }

      this.allocateForPlan(epoch, startDirtyVersion, plan, wakeOnSyncReady)
    } catch {
      if (epoch === this.prepareEpoch && this.canOperate()) {
        this.prepareState = 'idle'
        this.fail('render-error')
      }
    }
  }

  private allocateForPlan(epoch: number, startDirtyVersion: number, initialPlan: UpscaleResourcePlan, wakeOnSyncReady = false): void {
    if (!this.canOperate() || epoch !== this.prepareEpoch) return
    let plan = initialPlan

    // Retire unused working sets BEFORE allocating new GPU memory.
    this.releaseStages()
    if (!plan.passes.includes('span')) {
      this.spanOutput = null
      try { this.span?.releaseWorkingSet?.() } catch { /* ignore */ }
    }
    if (!plan.passes.includes('temporal')) {
      try { this.temporal?.releaseWorkingSet?.() } catch { /* ignore */ }
    }
    if (plan.passes.length === 0) {
      this.planned = plan
      this.currentManagedBytes = 0
      this.prepareState = 'idle'
      this.fail('render-error')
      return
    }

    const useScopes = this.hasErrorScopes()
    let validationPromise: Promise<{ message: string } | null> | null = null
    let oomPromise: Promise<{ message: string } | null> | null = null
    let spanPrepareThrew = false

    const allocateCore = () => {
      if (plan.passes.includes('temporal')) {
        this.temporal!.prepare(plan.cropTarget)
      }
      if (plan.passes.includes('span')) {
        try {
          this.spanOutput = this.span!.prepare(plan.cropTarget.width, plan.cropTarget.height)
        } catch {
          spanPrepareThrew = true
          this.spanOutput = null
          try { this.span?.releaseWorkingSet?.() } catch { /* ignore */ }
          // Cap below the SPAN working-set footprint for this crop size so re-planning cannot pick another
          // SPAN variant (e.g. SPAN+bilinear after SPAN+FSR failed) while still allowing smaller crops later.
          const failedSpanTotal = spanMemoryBudget(plan.cropTarget.width, plan.cropTarget.height, this.currentPrecision()).totalBytes
          this.spanSoftBudgetBytes = Math.min(this.spanSoftBudgetBytes, Math.max(0, failedSpanTotal - 1))
          plan = this.computePlan()
          if (!plan.passes.includes('temporal')) {
            try { this.temporal?.releaseWorkingSet?.() } catch { /* ignore */ }
          } else {
            this.temporal!.prepare(plan.cropTarget)
          }
        }
      }
      if (plan.passes.includes('span') && !this.spanOutput) {
        throw new Error('SPAN pass planned without prepared output texture')
      }

      if (!this.canOperate()) return
      const sizeChanged = this.config.canvas.width !== plan.output.width || this.config.canvas.height !== plan.output.height
      if (sizeChanged) {
        this.config.canvas.width = plan.output.width
        this.config.canvas.height = plan.output.height
      }
      if (!this.configuredContext || activeContextConfigurer.get(this.context) !== this.owner) {
        this.context.configure({
          device: this.device,
          format: this.format,
          alphaMode: 'opaque',
          usage: textureUsage.RENDER_ATTACHMENT | textureUsage.COPY_DST,
        })
        activeContextConfigurer.set(this.context, this.owner)
        this.configuredContext = true
      }

      const { options } = this
      const add = (name: string, size: OutputSize, inputSize: OutputSize, pipelineName = name): void => {
        const final = pipelineName === 'bilinear' || pipelineName === 'rcas'
        const target = this.device.createTexture({
          label: `camera-${name}`,
          size,
          format: final ? this.format : 'rgba16float',
          usage: textureUsage.RENDER_ATTACHMENT | textureUsage.TEXTURE_BINDING | textureUsage.COPY_SRC,
        })
        this.stageTextures.push(target)
        const uniform = this.device.createBuffer({ size: STAGE_UNIFORM_BYTES, usage: bufferUsage.UNIFORM | bufferUsage.COPY_DST })
        this.stageBuffers.push(uniform)
        const pipeline = this.pipelines.get(pipelineName)
        if (!pipeline) throw new Error(`Missing camera pipeline: ${pipelineName}`)
        this.stages.push({ name, pipeline, target, size, uniform, bindGroups: new WeakMap() })
        this.device.queue.writeBuffer(uniform, 0, new Float32Array([
          options.crop.width, options.crop.height, size.width, size.height, inputSize.width, inputSize.height,
          options.crop.x, options.crop.y, this.config.video.videoWidth, this.config.video.videoHeight,
        ]))
      }

      add('crop', plan.cropTarget, { width: this.config.video.videoWidth, height: this.config.video.videoHeight })
      add('original', plan.output, plan.cropTarget, 'bilinear')
      const input = this.spanOutput ? { width: plan.cropTarget.width * 2, height: plan.cropTarget.height * 2 } : plan.cropTarget
      if (plan.passes.includes('easu')) {
        add('easu', plan.output, input)
        add('rcas', plan.output, plan.output)
      } else {
        add('bilinear', plan.output, input)
      }
    }

    if (useScopes) {
      this.device.pushErrorScope!('out-of-memory')
      this.device.pushErrorScope!('validation')
    }
    let syncError: unknown = null
    try {
      allocateCore()
    } catch (error) {
      syncError = error
      this.releaseGpuWorkingSets()
    } finally {
      if (useScopes) {
        validationPromise = this.device.popErrorScope!()
        oomPromise = this.device.popErrorScope!()
      }
    }

    if (syncError) {
      if (useScopes) void Promise.all([oomPromise, validationPromise]).catch(() => {})
      this.prepareState = 'idle'
      if (epoch === this.prepareEpoch && this.canOperate()) {
        this.fail('render-error')
      }
      return
    }

    this.planned = plan
    this.currentManagedBytes = plan.managedBytes
    this.nextInference = -Infinity

    if (!useScopes) {
      this.prepareState = 'ready'
      this.dirty = false
      // Launch SPAN weight allocation only AFTER previous stages/working sets have retired so peak VRAM stays <= budget.
      if (plan.wantsSpan && !this.span) this.startSpanLoad(plan.spanCandidateBytes ?? plan.managedBytes)
      if (spanPrepareThrew && this.canOperate()) this.config.onState?.(this.diagnostics())
      if (wakeOnSyncReady) this.wakeAfterPrepare()
      return
    }

    this.prepareState = 'preparing'
    void Promise.all([oomPromise!, validationPromise!]).then(([oomError, validationError]) => {
      if (epoch !== this.prepareEpoch || !this.canOperate()) return
      // Prioritize validation errors over OOM so a real validation failure is never masked by an OOM budget retry.
      if (validationError) {
        this.releaseGpuWorkingSets()
        this.prepareState = 'idle'
        this.fail('render-error')
        return
      }
      if (oomError) {
        this.releaseGpuWorkingSets()
        this.prepareState = 'idle'
        if (this.tightenSoftBudgetForOom(plan)) {
          this.dirty = true
          this.dirtyVersion++
          this.prepareResources(true)
        } else {
          this.fail('render-error')
        }
        return
      }
      if (this.dirtyVersion !== startDirtyVersion) {
        this.dirty = true
        this.prepareState = 'idle'
        this.prepareResources(true)
        return
      }
      this.dirty = false
      this.prepareState = 'ready'
      // Launch SPAN weight allocation only AFTER the new working set is verified and old buffers/readbacks are retired.
      if (plan.wantsSpan && !this.span) this.startSpanLoad(plan.spanCandidateBytes ?? plan.managedBytes)
      this.wakeAfterPrepare()
    }).catch(() => {
      if (epoch === this.prepareEpoch && this.canOperate()) this.fail('render-error')
    })
  }

  private playbackRate(): number {
    const rate = this.config.video.playbackRate
    return Number.isFinite(rate) && rate > 0 ? rate : 1
  }

  private effectiveFrameInterval(nativeIntervalMs = this.cadence.value): number {
    return Math.min(MAX_EFFECTIVE_INTERVAL_MS, Math.max(MIN_EFFECTIVE_INTERVAL_MS, nativeIntervalMs / this.playbackRate()))
  }

  private isGpuBusyForCadence(candidateNativeMs: number, verifiedZeroDrops: boolean): boolean {
    const gpuMs = this.lastMeasuredGpuMs
    const currentEffective = this.effectiveFrameInterval()
    const candidateEffective = this.effectiveFrameInterval(candidateNativeMs)
    if (this.timing === 'queue-latency') {
      if (this.inFlightQueueSubmissions >= 2) return true
      if (gpuMs === null) return false
      if (!this.cadence.locked && verifiedZeroDrops && candidateNativeMs <= 42) {
        return gpuMs >= Math.max(candidateEffective * 1.1, currentEffective * 1.5)
      }
      return gpuMs >= Math.max(currentEffective * 1.5, currentEffective + 8)
    }
    if (gpuMs === null) return false
    // Only trust a candidate slower cadence above the current budget during initial calibration when
    // playback quality telemetry explicitly confirms zero dropped video frames.
    if (!this.cadence.locked && verifiedZeroDrops && candidateNativeMs <= 42) {
      return gpuMs >= candidateEffective * 0.9
    }
    return gpuMs >= currentEffective * 0.75
  }

  private schedule(): void {
    if (!this.canOperate() || this.controller.tier === 'off') return
    const video = this.config.video
    this.usesVideoCallback = typeof video.requestVideoFrameCallback === 'function'
    if (this.usesVideoCallback) this.callback = video.requestVideoFrameCallback((now, metadata) => {
      this.callback = 0
      let droppedFrame = false
      const droppedTotal = readDroppedVideoFrames(video)
      const hasQualityMetrics = droppedTotal !== null && this.previousDroppedQualityFrames !== null
      const droppedQualityDelta = hasQualityMetrics && droppedTotal >= this.previousDroppedQualityFrames!
        ? droppedTotal - this.previousDroppedQualityFrames!
        : 0
      if (this.previousMediaTime !== null) {
        const presentedDelta = metadata.presentedFrames - this.previousPresented
        const nativeDeltaMs = (metadata.mediaTime - this.previousMediaTime) * 1000
        const currentNative = this.cadence.value
        const currentEffective = this.effectiveFrameInterval(currentNative)
        if (
          presentedDelta > 1
          || droppedQualityDelta > 0
          || (this.previousCallbackNow !== null && now - this.previousCallbackNow > currentEffective * 1.5)
          || (this.cadence.locked && nativeDeltaMs > currentNative * 1.5)
        ) {
          droppedFrame = true
        }
        const effectivePresentedDelta = presentedDelta + droppedQualityDelta
        const verifiedZeroDrops = hasQualityMetrics && droppedQualityDelta === 0
        this.cadence.observe(nativeDeltaMs, effectivePresentedDelta, this.isGpuBusyForCadence(nativeDeltaMs, verifiedZeroDrops))
      }
      this.previousMediaTime = metadata.mediaTime
      this.previousPresented = metadata.presentedFrames
      this.previousDroppedQualityFrames = droppedTotal
      this.previousCallbackNow = now
      this.frame(now, metadata.mediaTime, droppedFrame)
      this.schedule()
    })
    else this.callback = requestAnimationFrame(now => {
      this.callback = 0
      // Track rAF delivery cadence on every callback (baseline semantics) so 30fps video intervals
      // (33.3ms) are never misclassified as dropped frames against the default 16.67ms * 1.5 floor.
      const droppedFrame = this.previousCallbackNow !== null && now - this.previousCallbackNow > this.effectiveFrameInterval() * 1.5
      this.previousCallbackNow = now
      const mediaTime = video.currentTime
      const needsImmediate = this.dirty || !this.hasOutput || !this.presented
      const totalFrames = readTotalVideoFrames(video)
      const frameCountChanged = totalFrames !== null && totalFrames !== this.lastFallbackVideoFrames
      const frameCounterActive = totalFrames !== null && totalFrames > 0
        && this.lastFallbackFrameAdvanceNow > -Infinity
        && now - this.lastFallbackFrameAdvanceNow < 150
      const minFallbackIntervalMs = Math.max(12, this.effectiveFrameInterval() * 0.8)
      // On 360Hz/540Hz/720Hz displays, audio-clock interpolation nudges `video.currentTime` on
      // every VSync even when no new video frame was decoded. Skip redundant sub-ticks when the
      // decoded frame counter is advancing or within the bounded fallback cadence.
      const skipRedundantSubTick = !needsImmediate && (
        (!frameCountChanged && frameCounterActive)
        || (!frameCountChanged && this.lastFallbackProcessNow > -Infinity && now - this.lastFallbackProcessNow < minFallbackIntervalMs)
      )
      if (!skipRedundantSubTick) {
        this.lastFallbackProcessNow = now
        if (frameCountChanged && totalFrames !== null && totalFrames > 0) {
          this.lastFallbackFrameAdvanceNow = now
        }
        this.lastFallbackVideoFrames = totalFrames
        this.frame(now, mediaTime, droppedFrame)
      }
      this.schedule()
    })
  }

  private viewOf(texture: GpuTexture): object {
    let view = this.textureViews.get(texture)
    if (!view) {
      view = texture.createView()
      this.textureViews.set(texture, view)
    }
    return view
  }

  private draw(encoder: GpuEncoder, stage: Stage, source: GpuTexture | null, timestampWrites?: Descriptor): void {
    let bindGroup: object
    if (source) {
      let cached = stage.bindGroups.get(source)
      if (!cached) {
        cached = this.device.createBindGroup({
          layout: stage.pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: stage.uniform } },
            { binding: 1, resource: this.viewOf(source) },
          ],
        })
        stage.bindGroups.set(source, cached)
      }
      bindGroup = cached
    } else {
      bindGroup = this.device.createBindGroup({
        layout: stage.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: stage.uniform } },
          { binding: 1, resource: this.device.importExternalTexture({ source: this.config.video }) },
          { binding: 2, resource: this.sampler! },
        ],
      })
    }
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: this.viewOf(stage.target), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      ...(timestampWrites ? { timestampWrites } : {}),
    })
    pass.setPipeline(stage.pipeline)
    pass.setBindGroup(0, bindGroup)
    pass.draw(3)
    pass.end()
  }

  private frame(now: number, mediaTime: number, droppedFrame = false): void {
    if (!this.canOperate() || !this.initialized || this.controller.tier === 'off'
      || this.config.video.readyState < 2 || !this.config.video.videoWidth || this.config.video.seeking) return
    if (this.prepareState === 'preparing') {
      this.pendingCallbackFrame = { now, mediaTime, droppedFrame }
      return
    }
    if (!this.dirty && this.hasOutput && this.presented && (this.compareOriginal || mediaTime === this.lastProcessedTime)) return
    try {
      const changed = this.dirty
      if (discontinuity(this.lastProcessedTime, mediaTime)) {
        this.invalidate()
        droppedFrame = false
      }
      if (this.dirty || this.prepareState !== 'ready') {
        this.prepareResources()
        if (this.dirty || this.prepareState !== 'ready' || !this.stages.length) {
          this.pendingCallbackFrame = { now, mediaTime, droppedFrame }
          return
        }
      }
      const useFirstFrameScope = !this.presented && this.hasErrorScopes()
      const currentToken: ValidationToken = {
        presentationGen: this.presentationGeneration,
        prepareEpoch: this.prepareEpoch,
        snapshotEpoch: this.snapshotEpoch,
      }
      const startValidation = useFirstFrameScope && (
        !this.validatingToken
        || this.validatingToken.presentationGen !== currentToken.presentationGen
        || this.validatingToken.prepareEpoch !== currentToken.prepareEpoch
        || this.validatingToken.snapshotEpoch !== currentToken.snapshotEpoch
      )
      if (startValidation) {
        this.validatingToken = currentToken
        this.device.pushErrorScope!('out-of-memory')
        this.device.pushErrorScope!('validation')
      }

      const bypassSpan = this.interacting && this.presented && !this.compareOriginal
        && Boolean(this.spanOutput) && this.stages.length >= 2
      if (bypassSpan) {
        const encoder = this.device.createCommandEncoder()
        const crop = this.stages[0]!
        const direct = this.stages[1]!
        this.draw(encoder, crop, null)
        this.draw(encoder, direct, crop.target)
        encoder.copyTextureToTexture({ texture: direct.target }, { texture: this.context.getCurrentTexture() }, { ...direct.size })
        this.device.queue.submit([encoder.finish()])
        this.bypassedSpanDuringInteraction = true
        this.originalValid = true
        this.hasOutput = true
        this.frames++
        this.lastProcessedTime = mediaTime
        return
      }

      const infer = Boolean(this.spanOutput) && (!this.hasOutput || now >= this.nextInference - 0.5)
      const refresh = !this.spanOutput || infer
      let validationPromise: Promise<{ message: string } | null> | null = null
      let oomPromise: Promise<{ message: string } | null> | null = null
      const timer = refresh ? this.timers.find(slot => !slot.pending) : undefined
      const started = performance.now()
      let submitted = false

      try {
        const encoder = this.device.createCommandEncoder()
        const crop = this.stages[0]!
        this.draw(encoder, crop, null, timer ? { querySet: timer.query, beginningOfPassWriteIndex: 0 } : undefined)
        let source = this.planned.passes.includes('temporal') ? this.temporal!.encode(encoder, crop.target) : crop.target
        if (infer) {
          this.span!.encode(encoder, source)
          source = this.spanOutput!
          this.nextInference = now + 1000 / 30
          this.inferenceFrames++
        }
        if (refresh) {
          // Keep the matched raw pair on SPAN inference frames (subsequent non-infer frames overwrite
          // `crop.target` for temporal cleaning); non-SPAN tiers rasterize `original` lazily on demand.
          if (this.compareOriginal || infer) {
            this.draw(encoder, this.stages[1]!, crop.target)
            this.originalValid = true
          } else {
            this.originalValid = false
          }
          for (let i = 2; i < this.stages.length; i++) {
            const stage = this.stages[i]!
            this.draw(encoder, stage, source, timer && i === this.stages.length - 1 ? { querySet: timer.query, endOfPassWriteIndex: 1 } : undefined)
            source = stage.target
          }
        }
        const final = this.compareOriginal ? this.stages[1]! : this.stages.at(-1)!
        encoder.copyTextureToTexture({ texture: final.target }, { texture: this.context.getCurrentTexture() }, { ...final.size })
        if (timer) {
          timer.pending = true
          encoder.resolveQuerySet(timer.query, 0, 2, timer.resolve, 0)
          encoder.copyBufferToBuffer(timer.resolve, 0, timer.read, 0, 16)
        }
        this.device.queue.submit([encoder.finish()])
        submitted = true
      } finally {
        if (startValidation) {
          validationPromise = this.device.popErrorScope!()
          oomPromise = this.device.popErrorScope!()
          if (!submitted) {
            if (this.validatingToken === currentToken) this.validatingToken = null
            void oomPromise.catch(() => {})
            void validationPromise.catch(() => {})
          }
        }
      }

      if (!submitted) return
      if (refresh) {
        this.hasOutput = true
        this.bypassedSpanDuringInteraction = false
      }
      this.frames++
      this.lastProcessedTime = mediaTime

      if (startValidation) {
        const validationPlan = this.planned
        const isStale = () => currentToken.presentationGen !== this.presentationGeneration
          || currentToken.prepareEpoch !== this.prepareEpoch
          || currentToken.snapshotEpoch !== this.snapshotEpoch
        void Promise.all([oomPromise!, validationPromise!]).then(([oomError, validationError]) => {
          if (this.validatingToken === currentToken) this.validatingToken = null
          if (!this.canOperate()) return
          if (isStale()) {
            if (!this.presented && this.prepareState === 'ready' && !this.dirty
              && this.config.video.readyState >= 2 && this.config.video.videoWidth > 0 && !this.config.video.seeking) {
              this.frame(performance.now(), this.config.video.currentTime)
            }
            return
          }
          if (validationError) {
            this.fail('render-error')
            return
          }
          if (oomError) {
            this.releaseGpuWorkingSets()
            this.prepareState = 'idle'
            if (this.tightenSoftBudgetForOom(validationPlan)) {
              this.dirty = true
              this.dirtyVersion++
              this.prepareResources(true)
            } else {
              this.fail('render-error')
            }
            return
          }
          this.presented = true
          this.published = performance.now()
          this.config.onState?.(this.diagnostics())
        }).catch(() => {
          if (this.validatingToken === currentToken) this.validatingToken = null
          if (!this.canOperate() || isStale()) return
          this.fail('render-error')
        })
      } else if (!this.hasErrorScopes()) {
        this.presented = true
      }

      const sampleSourceEpoch = this.sourceEpoch
      if (timer) {
        const timerDropped = droppedFrame
        void timer.read.mapAsync(1).then(() => {
          const times = new BigUint64Array(timer.read.getMappedRange())
          const duration = Number(times[1]! - times[0]!) / 1e6
          timer.read.unmap()
          timer.pending = false
          this.record(duration, { droppedFrame: timerDropped, sourceEpoch: sampleSourceEpoch })
        }).catch(() => { timer.pending = false })
      }
      else if (refresh && this.timing === 'queue-latency') {
        const queueDepth = ++this.inFlightQueueSubmissions
        const effectiveInterval = this.effectiveFrameInterval()
        const budgetInterval = infer ? Math.max(effectiveInterval, 1000 / 30) : effectiveInterval
        void this.device.queue.onSubmittedWorkDone().then(() => {
          this.inFlightQueueSubmissions = Math.max(0, this.inFlightQueueSubmissions - 1)
          this.record(performance.now() - started, { budgetInterval, droppedFrame, queueDepth, sourceEpoch: sampleSourceEpoch })
        }).catch(() => {
          this.inFlightQueueSubmissions = Math.max(0, this.inFlightQueueSubmissions - 1)
        })
      }
      if (this.presented && (changed || this.frames === 1 || now - this.published >= 1000)) {
        this.published = now
        this.config.onState?.(this.diagnostics())
      }
    } catch { this.fail('render-error') }
  }

  setInteracting(active: boolean): void {
    if (!this.canOperate() || this.interacting === active) return
    this.interacting = active
    if (!active && this.bypassedSpanDuringInteraction) {
      this.temporal?.invalidate()
      this.nextInference = -Infinity
      this.lastProcessedTime = null
      this.previousCallbackNow = null
      if (this.initialized && this.prepareState === 'ready' && !this.dirty
        && !this.config.video.seeking && this.config.video.readyState >= 2 && this.config.video.videoWidth > 0) {
        this.frame(performance.now(), this.config.video.currentTime)
      }
    }
  }

  setCompareOriginal(active: boolean): void {
    if (!this.canOperate() || this.compareOriginal === active) return
    this.compareOriginal = active
    if (!active) this.previousCallbackNow = null
    if (this.hasOutput && this.prepareState === 'ready' && !this.dirty) {
      if (!active && this.config.video.paused && this.lastProcessedTime !== this.config.video.currentTime) {
        if (!this.config.video.seeking) this.frame(performance.now(), this.config.video.currentTime)
      } else {
        try {
          const stage = active ? this.stages[1]! : this.stages.at(-1)!
          const encoder = this.device.createCommandEncoder()
          if (active && !this.originalValid && this.stages[0] && this.stages[1]) {
            this.draw(encoder, this.stages[1]!, this.stages[0]!.target)
            this.originalValid = true
          }
          encoder.copyTextureToTexture({ texture: stage.target }, { texture: this.context.getCurrentTexture() }, { ...stage.size })
          this.device.queue.submit([encoder.finish()])
        } catch { this.fail('render-error'); return }
      }
    } else if (!active && !this.hasOutput && !this.config.video.seeking
      && this.config.video.readyState >= 2 && this.config.video.videoWidth > 0) {
      this.frame(performance.now(), this.config.video.currentTime)
    }
    if (this.canOperate()) this.config.onState?.(this.diagnostics())
  }

  private record(milliseconds: number, context?: { budgetInterval?: number; droppedFrame: boolean; queueDepth?: number; sourceEpoch?: number }): void {
    if (!this.canOperate() || !Number.isFinite(milliseconds) || milliseconds < 0) return
    if (context?.sourceEpoch !== undefined && context.sourceEpoch !== this.sourceEpoch) return
    this.lastMeasuredGpuMs = milliseconds
    this.samples.push(milliseconds)
    if (this.samples.length > 600) this.samples.shift()
    this.measured++
    this.maximum = Math.max(this.maximum, milliseconds)
    const bucket = Math.min(10000, Math.floor(milliseconds * 10))
    this.histogram[bucket] = (this.histogram[bucket] ?? 0) + 1
    const frameInterval = this.effectiveFrameInterval()
    const downgrade = this.timing === 'queue-latency'
      ? this.controller.observe(milliseconds, context?.budgetInterval ?? frameInterval, {
          timing: 'queue-latency',
          droppedFrame: context?.droppedFrame ?? false,
          queueDepth: context?.queueDepth ?? 1,
        })
      : this.controller.observe(milliseconds, frameInterval, {
          timing: 'timestamp-query',
          droppedFrame: context?.droppedFrame ?? false,
        })
    if (downgrade === 'performance' || downgrade === 'off') {
      this.lastMeasuredGpuMs = null
      this.dirty = true
      this.dirtyVersion++
      this.config.onState?.(this.diagnostics())
      this.config.onDowngrade?.(downgrade, 'overload')
    }
  }

  diagnostics(): UpscaleDiagnostics {
    const percentile = (ratio: number): number => {
      let count = 0
      for (let i = 0; i < this.histogram.length; i++) {
        count += this.histogram[i]!
        if (count > (this.measured - 1) * ratio) return (i + 0.5) / 10
      }
      return 0
    }
    return {
      tier: this.controller.tier,
      effectiveTier: this.planned.effectiveTier,
      passes: [...this.planned.passes],
      sourceWidth: Math.max(1, Math.round(this.options.crop.width)),
      sourceHeight: Math.max(1, Math.round(this.options.crop.height)),
      scale: this.planned.scale,
      width: this.config.canvas.width,
      height: this.config.canvas.height,
      frames: this.frames,
      inferenceFrames: this.inferenceFrames,
      presented: this.presented,
      presentationGeneration: this.presentationGeneration,
      lastMediaTime: this.lastProcessedTime,
      compareOriginal: this.compareOriginal,
      precision: this.spanOutput && this.span ? this.span.precision : null,
      timing: this.timing,
      gpu: stats(this.samples),
      samples: [...this.samples],
      lifetime: { count: this.measured, p50: this.measured ? percentile(0.5) : 0, p95: this.measured ? percentile(0.95) : 0, max: this.maximum },
      histogram: [...this.histogram],
      frameInterval: this.effectiveFrameInterval(),
      adapter: this.adapter ? { ...this.adapter } : null,
    }
  }

  async readback(original = this.compareOriginal): Promise<{ width: number; height: number; pixels: number[] }> {
    const stage = original || this.bypassedSpanDuringInteraction ? this.stages[1] : this.stages.at(-1)
    if (!this.canOperate() || !this.hasOutput || !stage) throw new Error('Camera output unavailable')
    if (this.readbackInFlight) throw new Error('Camera readback already in progress')
    const { width, height } = stage.size
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256
    const readbackBytes = bytesPerRow * height
    if (this.currentManagedBytes + readbackBytes > this.managedBudgetBytes) {
      throw new Error('Camera readback exceeds managed VRAM budget')
    }
    const expectedEpoch = this.snapshotEpoch
    this.readbackInFlight = true
    const useScopes = this.hasErrorScopes()
    let buffer: GpuBuffer | null = null
    let validationPromise: Promise<{ message: string } | null> | null = null
    let oomPromise: Promise<{ message: string } | null> | null = null
    try {
      if (useScopes) {
        this.device.pushErrorScope!('out-of-memory')
        this.device.pushErrorScope!('validation')
      }
      try {
        buffer = this.device.createBuffer({ size: readbackBytes, usage: bufferUsage.COPY_DST | bufferUsage.MAP_READ })
        this.activeReadbackBuffer = buffer
        const encoder = this.device.createCommandEncoder()
        if (original && !this.originalValid && this.stages[0] && this.stages[1]) {
          this.draw(encoder, this.stages[1]!, this.stages[0]!.target)
          this.originalValid = true
        }
        encoder.copyTextureToBuffer({ texture: stage.target }, { buffer, bytesPerRow, rowsPerImage: height }, { width, height })
        this.device.queue.submit([encoder.finish()])
      } finally {
        if (useScopes) {
          validationPromise = this.device.popErrorScope!()
          oomPromise = this.device.popErrorScope!()
        }
      }
      if (useScopes) {
        const [oomError, validationError] = await Promise.all([oomPromise!, validationPromise!])
        if (validationError) throw new Error(`Camera readback GPU validation error: ${validationError.message}`)
        if (oomError) throw new Error(`Camera readback GPU OOM: ${oomError.message}`)
        if (!this.canOperate() || this.snapshotEpoch !== expectedEpoch || this.activeReadbackBuffer !== buffer) {
          throw new Error('Camera output invalidated during readback')
        }
      }
      await buffer!.mapAsync(1)
      if (!this.canOperate() || this.snapshotEpoch !== expectedEpoch || this.activeReadbackBuffer !== buffer) {
        try { buffer!.unmap() } catch { /* ignore */ }
        throw new Error('Camera output invalidated during readback')
      }
      const mapped = new Uint8Array(buffer!.getMappedRange())
      const pixels = new Uint8Array(width * height * 4)
      for (let y = 0; y < height; y++) pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4)
      if (this.format.startsWith('bgra')) for (let i = 0; i < pixels.length; i += 4) { const red = pixels[i]!; pixels[i] = pixels[i + 2]!; pixels[i + 2] = red }
      buffer!.unmap()
      return { width, height, pixels: Array.from(pixels) }
    } finally {
      if (useScopes) {
        void oomPromise?.catch(() => {})
        void validationPromise?.catch(() => {})
      }
      if (buffer === null) {
        this.readbackInFlight = false
      } else if (this.activeReadbackBuffer === buffer) {
        this.activeReadbackBuffer = null
        this.readbackInFlight = false
      }
      safeDestroy(buffer)
    }
  }

  private stopLoop(): void {
    const handle = this.callback
    this.callback = 0
    if (handle) {
      try {
        if (this.usesVideoCallback) this.config.video.cancelVideoFrameCallback?.(handle)
        else cancelAnimationFrame(handle)
      } catch { /* ignore detached video */ }
    }
    if (this.listenersAttached) {
      this.config.video.removeEventListener('seeking', this.onSeeking)
      for (const event of ['emptied', 'loadstart']) this.config.video.removeEventListener(event, this.onSourceReset)
      this.config.video.removeEventListener('loadedmetadata', this.metadataChanged)
      this.config.video.removeEventListener('seeked', this.pausedFrame)
      this.config.video.removeEventListener('loadeddata', this.pausedFrame)
      this.config.video.removeEventListener('pause', this.onVideoPause)
    }
  }

  private fail(reason: 'device-lost' | 'render-error'): void {
    if (this.disposed || this.failed) return
    this.failed = true
    this.failureReason = reason
    this.presented = false
    this.validatingToken = null
    this.prepareEpoch++
    this.prepareState = 'idle'
    this.spanAbortController?.abort()
    this.spanAbortController = null
    this.stopLoop()
    this.releaseGpuWorkingSets()
    if (!this.creating && this.isClaimActive()) {
      this.config.onFailure?.(reason)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.presented = false
    this.validatingToken = null
    this.prepareEpoch++
    this.prepareState = 'idle'
    this.pendingCallbackFrame = null
    this.config.signal?.removeEventListener('abort', this.onAbort)
    this.spanAbortController?.abort()
    this.spanAbortController = null
    this.stopLoop()
    try { this.device.removeEventListener?.('uncapturederror', this.onUncapturedError) } catch { /* ignore */ }
    this.releaseStages()
    try { this.temporal?.dispose() } catch { /* ignore lost device */ }
    this.temporal = null
    try { this.span?.dispose() } catch { /* ignore lost device */ }
    this.span = null
    this.spanOutput = null
    this.currentManagedBytes = 0
    for (const timer of this.timers) {
      safeDestroy(timer.read)
      safeDestroy(timer.resolve)
      safeDestroy(timer.query)
    }
    this.timers = []
    if (activeContextConfigurer.get(this.context) === this.owner) {
      activeContextConfigurer.delete(this.context)
      try { this.context.unconfigure() } catch { /* ignore lost device */ }
    }
    this.configuredContext = false
    if (activeCanvasDiagnostics.get(this.config.canvas) === this.owner) {
      activeCanvasDiagnostics.delete(this.config.canvas)
      try {
        Reflect.deleteProperty(this.config.canvas, 'upscaleDiagnostics')
        Reflect.deleteProperty(this.config.canvas, 'readUpscalePixels')
      } catch { /* ignore */ }
    }
    if (latestCanvasClaim.get(this.config.canvas) === this.owner) {
      latestCanvasClaim.delete(this.config.canvas)
    }
    safeDestroy(this.device)
  }
}
