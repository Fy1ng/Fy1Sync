import { bufferUsage, textureUsage, type GpuBuffer, type GpuDevice, type GpuEncoder, type GpuLimits, type GpuPipeline, type GpuTexture } from './gpu'
import type { OutputSize } from './plan'
import { VERTEX_WGSL } from './shaders'

export const TEMPORAL_SETTINGS = { history: 0.65, motionLow: 0.02, motionHigh: 0.09, sceneMean: 0.16, sceneFraction: 0.6 } as const

/** Resident GPU buffers (state uniform 16 B + reset storage 4 B) owned for TemporalCleaner's lifetime. */
export const TEMPORAL_RESIDENT_BYTES = 20
export const TEMPORAL_TEXTURE_COUNT = 3
const RGBA16FLOAT_BYTES_PER_PIXEL = 8
const DEFAULT_MAX_TEXTURE_DIMENSION_2D = 8192

export class TemporalAbortedError extends Error {
  constructor() {
    super('TemporalCleaner initialization aborted')
    this.name = 'TemporalAbortedError'
  }
}

export function temporalMemoryBytes(size: OutputSize): number {
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width < 1 || size.height < 1) return Number.POSITIVE_INFINITY
  const width = Math.round(size.width)
  const height = Math.round(size.height)
  const bytes = width * height * RGBA16FLOAT_BYTES_PER_PIXEL * TEMPORAL_TEXTURE_COUNT
  return Number.isFinite(bytes) ? bytes : Number.POSITIVE_INFINITY
}

export function temporalFitsDevice(
  size: OutputSize,
  limits?: GpuLimits,
  workingSetBudgetBytes = 256 * 1024 * 1024,
): boolean {
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width < 1 || size.height < 1) return false
  const width = Math.round(size.width)
  const height = Math.round(size.height)
  const maxTexture2D = typeof limits?.maxTextureDimension2D === 'number' && Number.isFinite(limits.maxTextureDimension2D) && limits.maxTextureDimension2D > 0
    ? limits.maxTextureDimension2D
    : DEFAULT_MAX_TEXTURE_DIMENSION_2D
  if (width > maxTexture2D || height > maxTexture2D) return false
  return temporalMemoryBytes({ width, height }) + TEMPORAL_RESIDENT_BYTES <= workingSetBudgetBytes
}

/** Scene detection samples only the crop, not the unrelated game picture. */
export const SCENE_WGSL = /* wgsl */ `
struct State { size: vec2u, valid: u32, unused: u32 }
@group(0) @binding(0) var<uniform> state: State;
@group(0) @binding(1) var current: texture_2d<f32>;
@group(0) @binding(2) var previous: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> reset: u32;
var<workgroup> differences: array<f32, 64>;
var<workgroup> changed: array<f32, 64>;
@compute @workgroup_size(64) fn sceneMain(@builtin(local_invocation_index) lane: u32) {
  var total = 0.0;
  var count = 0.0;
  for (var i = lane; i < 576u; i += 64u) {
    let p = min(vec2u((i % 32u * 2u + 1u) * state.size.x / 64u,
      (i / 32u * 2u + 1u) * state.size.y / 36u), state.size - vec2u(1u));
    let d = abs(textureLoad(current, p, 0).rgb - textureLoad(previous, p, 0).rgb);
    total += dot(d, vec3f(1.0 / 3.0));
    count += select(0.0, 1.0, max(max(d.r, d.g), d.b) > 0.12);
  }
  differences[lane] = total;
  changed[lane] = count;
  workgroupBarrier();
  if (lane == 0u) {
    var sum = 0.0;
    var pixels = 0.0;
    for (var i = 0u; i < 64u; i++) { sum += differences[i]; pixels += changed[i]; }
    reset = select(0u, 1u, state.valid == 0u ||
      (sum / 576.0 > ${TEMPORAL_SETTINGS.sceneMean} && pixels / 576.0 >= ${TEMPORAL_SETTINGS.sceneFraction}));
  }
}
`

export const TEMPORAL_WGSL = /* wgsl */ `
struct State { size: vec2u, valid: u32, unused: u32 }
@group(0) @binding(0) var<uniform> state: State;
@group(0) @binding(1) var current: texture_2d<f32>;
@group(0) @binding(2) var previous: texture_2d<f32>;
@group(0) @binding(3) var history: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> reset: u32;
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy);
  let c = textureLoad(current, p, 0).rgb;
  if (reset != 0u) { return vec4f(c, 1.0); }
  var lo = c;
  var hi = c;
  var mean = vec3f(0.0);
  var square = vec3f(0.0);
  var motion = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = clamp(p + vec2i(x, y), vec2i(0), vec2i(state.size) - vec2i(1));
      let n = textureLoad(current, q, 0).rgb;
      let delta = abs(n - textureLoad(previous, q, 0).rgb);
      motion = max(motion, max(max(delta.r, delta.g), delta.b));
      lo = min(lo, n); hi = max(hi, n);
      mean += n; square += n * n;
    }
  }
  mean /= 9.0;
  let sigma = sqrt(max(square / 9.0 - mean * mean, vec3f(0.0)));
  // The variance box cannot cross the current neighborhood's actual edges.
  let bounded = clamp(textureLoad(history, p, 0).rgb,
    max(lo, mean - 1.25 * sigma), min(hi, mean + 1.25 * sigma));
  let weight = ${TEMPORAL_SETTINGS.history} * (1.0 - smoothstep(${TEMPORAL_SETTINGS.motionLow}, ${TEMPORAL_SETTINGS.motionHigh}, motion));
  return vec4f(mix(c, bounded, weight), 1.0);
}
`

export function discontinuity(previousTime: number | null, mediaTime: number): boolean {
  return previousTime !== null && (mediaTime < previousTime || mediaTime - previousTime > 0.15)
}

function safeDestroy(resource: { destroy(): void } | null | undefined): void {
  if (!resource) return
  try { resource.destroy() } catch { /* ignore lost device */ }
}

/** History is GPU-local and advanced once per decoded frame, even on reused SPAN frames. */
export class TemporalCleaner {
  private state: GpuBuffer
  private reset: GpuBuffer
  private previous: GpuTexture | null = null
  private previousView: object | null = null
  private history: GpuTexture[] = []
  private historyViews: object[] = []
  private bindGroups = new WeakMap<GpuTexture, { scene: object; blend: [object, object] }>()
  private size: OutputSize = { width: 0, height: 0 }
  private index = 0
  private valid = false
  private disposed = false

  private constructor(private device: GpuDevice, private scene: GpuPipeline, private blend: GpuPipeline) {
    this.state = device.createBuffer({ size: 16, usage: bufferUsage.UNIFORM | bufferUsage.COPY_DST })
    try {
      this.reset = device.createBuffer({ size: 4, usage: bufferUsage.STORAGE })
    } catch (error) {
      safeDestroy(this.state)
      throw error
    }
  }

  static async create(device: GpuDevice, options?: { shouldAbort?: () => boolean }): Promise<TemporalCleaner> {
    if (options?.shouldAbort?.()) throw new TemporalAbortedError()
    const sceneModule = device.createShaderModule({ label: 'camera-scene', code: SCENE_WGSL })
    const blendModule = device.createShaderModule({ label: 'camera-temporal', code: VERTEX_WGSL + TEMPORAL_WGSL })
    const [scene, blend] = await Promise.all([
      device.createComputePipelineAsync({ label: 'camera-scene', layout: 'auto', compute: { module: sceneModule, entryPoint: 'sceneMain' } }),
      device.createRenderPipelineAsync({ label: 'camera-temporal', layout: 'auto', vertex: { module: blendModule, entryPoint: 'vertexMain' },
        fragment: { module: blendModule, entryPoint: 'fragmentMain', targets: [{ format: 'rgba16float' }] }, primitive: { topology: 'triangle-list' } }),
    ])
    if (options?.shouldAbort?.()) throw new TemporalAbortedError()
    return new TemporalCleaner(device, scene, blend)
  }

  prepare(size: OutputSize): void {
    if (this.disposed) throw new Error('TemporalCleaner disposed')
    if (!Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width < 1 || size.height < 1) {
      throw new Error('Invalid temporal texture size')
    }
    if (this.previous && this.history.length === 2 && size.width === this.size.width && size.height === this.size.height) return
    this.releaseWorkingSet()
    const create = (label: string) => this.device.createTexture({ label, size, format: 'rgba16float',
      usage: textureUsage.RENDER_ATTACHMENT | textureUsage.TEXTURE_BINDING | textureUsage.COPY_SRC | textureUsage.COPY_DST })
    try {
      this.previous = create('camera-previous-raw')
      this.history.push(create('camera-history-a'))
      this.history.push(create('camera-history-b'))
      this.previousView = this.previous.createView()
      this.historyViews = [this.history[0]!.createView(), this.history[1]!.createView()]
      this.size = { width: size.width, height: size.height }
      this.invalidate()
    } catch (error) {
      this.releaseWorkingSet()
      throw error
    }
  }

  invalidate(): void { this.valid = false }

  releaseWorkingSet(): void {
    safeDestroy(this.previous)
    this.previous = null
    this.previousView = null
    for (const texture of this.history) safeDestroy(texture)
    this.history = []
    this.historyViews = []
    this.bindGroups = new WeakMap()
    this.size = { width: 0, height: 0 }
    this.index = 0
    this.valid = false
  }

  encode(encoder: GpuEncoder, current: GpuTexture): GpuTexture {
    if (this.disposed || !this.previous || !this.previousView || this.history.length !== 2 || this.historyViews.length !== 2) {
      throw new Error('TemporalCleaner not prepared')
    }
    const previous = this.previous
    const outputIndex = 1 - this.index
    const output = this.history[outputIndex]!
    let cached = this.bindGroups.get(current)
    if (!cached) {
      const currentView = current.createView()
      const scene = this.device.createBindGroup({
        layout: this.scene.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.state } },
          { binding: 1, resource: currentView },
          { binding: 2, resource: this.previousView },
          { binding: 3, resource: { buffer: this.reset } },
        ],
      })
      const makeBlend = (historyView: object) => this.device.createBindGroup({
        layout: this.blend.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.state } },
          { binding: 1, resource: currentView },
          { binding: 2, resource: this.previousView! },
          { binding: 3, resource: historyView },
          { binding: 4, resource: { buffer: this.reset } },
        ],
      })
      cached = { scene, blend: [makeBlend(this.historyViews[0]!), makeBlend(this.historyViews[1]!)] }
      this.bindGroups.set(current, cached)
    }
    this.device.queue.writeBuffer(this.state, 0, new Uint32Array([this.size.width, this.size.height, Number(this.valid), 0]))
    const detection = encoder.beginComputePass()
    detection.setPipeline(this.scene)
    detection.setBindGroup(0, cached.scene)
    detection.dispatchWorkgroups(1)
    detection.end()
    const blend = encoder.beginRenderPass({ colorAttachments: [{ view: this.historyViews[outputIndex]!, loadOp: 'clear', storeOp: 'store' }] })
    blend.setPipeline(this.blend)
    blend.setBindGroup(0, cached.blend[this.index]!)
    blend.draw(3)
    blend.end()
    encoder.copyTextureToTexture({ texture: current }, { texture: previous }, { ...this.size })
    this.index = outputIndex
    this.valid = true
    return output
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.releaseWorkingSet()
    safeDestroy(this.state)
    safeDestroy(this.reset)
  }
}
