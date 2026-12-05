import manifest from './models/live-action-span.json'
import { bufferUsage, textureUsage, type Descriptor, type GpuBuffer, type GpuDevice, type GpuEncoder, type GpuLimits, type GpuPipeline, type GpuTexture } from './gpu'

export type SpanPrecision = 'f16' | 'f32'
export type SpanOutputFormat = 'rgba16float'
type Layer = typeof manifest.layers[number]

export const SPAN_MODEL = manifest
const WEIGHTS_URL = new URL('./models/live-action-span.bin', import.meta.url).href

export class SpanAllocationError extends Error {
  constructor(readonly kind: 'oom' | 'validation' | 'aborted', message: string) {
    super(message)
    this.name = 'SpanAllocationError'
  }
}

const SPAN_LAST_USES = manifest.layers.map((layer, index) => Math.max(
  index + 1,
  ...manifest.layers.filter(next => next.residual === layer.index).map(next => next.index),
  manifest.concat.includes(index) ? 20 : 0,
))

const SPAN_BUFFER_CHANNELS: readonly number[] = (() => {
  const channels = [3]
  const live: { until: number; channels: number }[] = []
  for (const layer of manifest.layers) {
    const recycled = live.find(value => value.until < layer.index && value.channels === layer.outputChannels)
    if (recycled) recycled.until = SPAN_LAST_USES[layer.index]!
    else {
      live.push({ until: SPAN_LAST_USES[layer.index]!, channels: layer.outputChannels })
      channels.push(layer.outputChannels)
    }
  }
  return channels
})()

export const DEFAULT_GPU_LIMITS = {
  maxStorageBufferBindingSize: 128 * 1024 * 1024,
  maxBufferSize: 256 * 1024 * 1024,
  maxTextureDimension2D: 8192,
  maxComputeWorkgroupsPerDimension: 65535,
} as const

/**
 * Per-instance application-declared managed GPU resource budget (excluding browser swapchain
 * drawables and driver internal scratch). Oversized crops seamlessly fall back to lighter paths.
 */
export const UPSCALE_MANAGED_VRAM_BUDGET_BYTES = 256 * 1024 * 1024
export const SPAN_WORKING_SET_BUDGET_BYTES = UPSCALE_MANAGED_VRAM_BUDGET_BYTES

export interface SpanMemoryBudget {
  pixels: number
  scalarBytes: number
  maxFeatureBufferBytes: number
  concatReadBytes: number
  featureBufferBytes: number
  uniformBytes: number
  weightsBytes: number
  maxStorageBindingBytes: number
  outputTextureBytes: number
  workingSetBytes: number
  totalBytes: number
  workgroupsX: number
  outputWidth: number
  outputHeight: number
}

function align4(bytes: number): number {
  return Math.ceil(bytes / 4) * 4
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function safeDestroy(resource: { destroy(): void } | null | undefined): void {
  if (!resource) return
  try { resource.destroy() } catch { /* ignore lost device */ }
}

export function spanWeightsBytes(precision: SpanPrecision): number {
  return align4(manifest.parameters * (precision === 'f16' ? 2 : 4))
}

export function spanMemoryBudget(width: number, height: number, precision: SpanPrecision): SpanMemoryBudget {
  const safeW = Number.isFinite(width) && width >= 1 ? Math.round(width) : 0
  const safeH = Number.isFinite(height) && height >= 1 ? Math.round(height) : 0
  const pixels = safeW * safeH
  const scalarBytes = precision === 'f16' ? 2 : 4
  const weightsBytes = spanWeightsBytes(precision)
  const uniformBytes = manifest.layers.length * 16
  let maxFeatureBufferBytes = 0
  let featureBufferBytes = 0
  for (const channels of SPAN_BUFFER_CHANNELS) {
    const size = align4(pixels * channels * scalarBytes)
    featureBufferBytes += size
    if (size > maxFeatureBufferBytes) maxFeatureBufferBytes = size
  }
  // Concat layer reads 4 x 48 = 192 channels across 4 separate storage bindings.
  const concatReadBytes = align4(pixels * manifest.channels * scalarBytes) * manifest.concat.length
  const maxStorageBindingBytes = Math.max(maxFeatureBufferBytes, weightsBytes)
  const outputWidth = safeW * manifest.scale
  const outputHeight = safeH * manifest.scale
  const outputTextureBytes = outputWidth * outputHeight * 8
  const workingSetBytes = featureBufferBytes + outputTextureBytes + uniformBytes
  return {
    pixels,
    scalarBytes,
    maxFeatureBufferBytes,
    concatReadBytes,
    featureBufferBytes,
    uniformBytes,
    weightsBytes,
    maxStorageBindingBytes,
    outputTextureBytes,
    workingSetBytes,
    totalBytes: workingSetBytes + weightsBytes,
    workgroupsX: Math.ceil(pixels / 32),
    outputWidth,
    outputHeight,
  }
}

export function spanFitsDevice(
  width: number,
  height: number,
  precision: SpanPrecision,
  limits?: GpuLimits,
  workingSetBudgetBytes = SPAN_WORKING_SET_BUDGET_BYTES,
): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return false
  const budget = spanMemoryBudget(Math.round(width), Math.round(height), precision)
  if (!Number.isFinite(budget.totalBytes)) return false
  const maxStorageBinding = positiveLimit(limits?.maxStorageBufferBindingSize, DEFAULT_GPU_LIMITS.maxStorageBufferBindingSize)
  const maxBuffer = positiveLimit(limits?.maxBufferSize, DEFAULT_GPU_LIMITS.maxBufferSize)
  const maxTexture2D = positiveLimit(limits?.maxTextureDimension2D, DEFAULT_GPU_LIMITS.maxTextureDimension2D)
  const maxWorkgroups = positiveLimit(limits?.maxComputeWorkgroupsPerDimension, DEFAULT_GPU_LIMITS.maxComputeWorkgroupsPerDimension)
  return budget.maxStorageBindingBytes <= maxStorageBinding
    && budget.maxStorageBindingBytes <= maxBuffer
    && budget.totalBytes <= workingSetBudgetBytes
    && budget.workgroupsX <= maxWorkgroups
    && budget.outputWidth <= maxTexture2D
    && budget.outputHeight <= maxTexture2D
}

/** Lossless on disk; conversion to IEEE binary16 happens only for the f16 device path. */
export function spanWeights(binary: ArrayBuffer): Float32Array {
  const header = new DataView(binary)
  if (binary.byteLength !== manifest.bytes || header.getUint32(0, true) !== 0x314e5053
    || header.getUint32(4, true) !== 1 || header.getUint32(8, true) !== manifest.layers.length
    || header.getUint32(12, true) !== manifest.parameters) throw new Error('Invalid SPAN weights')
  return new Float32Array(binary, 16)
}

export function spanHalf(values: Float32Array): Uint16Array {
  const bits = new Uint32Array(values.buffer, values.byteOffset, values.length)
  const result = new Uint16Array(values.length)
  for (let i = 0; i < values.length; i++) {
    const value = bits[i]!, sign = (value >>> 16) & 0x8000
    const exponent = ((value >>> 23) & 255) - 127
    const fraction = value & 0x7fffff
    if (exponent > 15) result[i] = sign | 0x7c00 | (exponent === 128 && fraction ? 0x200 : 0)
    else if (exponent < -25) result[i] = sign
    else {
      const shift = exponent < -14 ? -exponent - 1 : 13
      const significand = exponent < -14 ? fraction | 0x800000 : fraction
      const truncated = significand >>> shift
      const remainder = significand & ((1 << shift) - 1)
      const rounded = truncated + Number(remainder > 2 ** (shift - 1) || (remainder === 2 ** (shift - 1) && (truncated & 1) !== 0))
      result[i] = sign | ((exponent < -14 ? 0 : (exponent + 15) << 10) + rounded)
    }
  }
  return result
}

function prelude(precision: SpanPrecision): string {
  return `${precision === 'f16' ? 'enable f16;\n' : ''}alias Scalar = ${precision};\nalias Quad = vec4<Scalar>;\n`
}

/** Implicit GEMM: 32 pixels x all output channels. Float32 accumulation bounds half-path drift. */
export function spanConvWgsl(layer: Layer, precision: SpanPrecision): string {
  const groups = layer.outputChannels / 4
  const concat = layer.inputChannels === 192
  const attention = layer.activation === 'attention'
  return prelude(precision) + /* wgsl */ `
struct Params { width: u32, height: u32, weightOffset: u32, biasOffset: u32 }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source: array<Scalar>;
@group(0) @binding(2) var<storage, read> weights: array<Quad>;
@group(0) @binding(3) var<storage, read_write> destination: array<Quad>;
${attention ? '@group(0) @binding(4) var<storage, read> residual: array<Quad>;' : ''}
${concat ? `@group(0) @binding(4) var<storage, read> concat1: array<Scalar>;
@group(0) @binding(5) var<storage, read> concat2: array<Scalar>;
@group(0) @binding(6) var<storage, read> concat3: array<Scalar>;` : ''}
var<workgroup> tileSource: array<Quad, 384>;
var<workgroup> tileWeights: array<Quad, ${48 * groups}>;
fn sourceValue(pixel: u32, channel: u32) -> Scalar {
  ${concat ? `let offset = pixel * 48u + channel % 48u;
  if (channel < 48u) { return source[offset]; }
  if (channel < 96u) { return concat1[offset]; }
  if (channel < 144u) { return concat2[offset]; }
  return concat3[offset];` : `return source[pixel * ${layer.inputChannels}u + channel];`}
}
fn loadInput(pixel: u32, k: u32) -> Scalar {
  if (pixel >= params.width * params.height || k >= ${layer.inputChannels * layer.kernel ** 2}u) { return Scalar(0); }
  let kernelPixel = k / ${layer.inputChannels}u;
  let x = i32(pixel % params.width) + i32(kernelPixel % ${layer.kernel}u) - ${Math.floor(layer.kernel / 2)};
  let y = i32(pixel / params.width) + i32(kernelPixel / ${layer.kernel}u) - ${Math.floor(layer.kernel / 2)};
  if (x < 0 || y < 0 || x >= i32(params.width) || y >= i32(params.height)) { return Scalar(0); }
  return sourceValue(u32(y) * params.width + u32(x), k % ${layer.inputChannels}u);
}
fn activate(value: vec4f, pixel: u32, group: u32) -> Quad {
  ${attention ? `return Quad((value + vec4f(residual[pixel * ${groups}u + group])) * (vec4f(1) / (vec4f(1) + exp(-value)) - vec4f(0.5)));`
    : layer.activation === 'silu' ? 'return Quad(value / (vec4f(1) + exp(-value)));' : 'return Quad(value);'}
}
@compute @workgroup_size(8, ${groups}, 1)
fn main(@builtin(workgroup_id) workgroup: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lane: u32) {
  var sum0 = vec4f(0); var sum1 = vec4f(0);
  var sum2 = vec4f(0); var sum3 = vec4f(0);
  for (var start = 0u; start < ${layer.inputChannels * layer.kernel ** 2}u; start += 48u) {
    for (var entry = lane; entry < 384u; entry += ${8 * groups}u) {
      let k = start + entry / 8u;
      let pixel = workgroup.x * 32u + (entry % 8u) * 4u;
      tileSource[entry] = Quad(loadInput(pixel, k), loadInput(pixel + 1u, k), loadInput(pixel + 2u, k), loadInput(pixel + 3u, k));
    }
    for (var entry = lane; entry < ${48 * groups}u; entry += ${8 * groups}u) {
      let k = start + entry / ${groups}u;
      var value = Quad(Scalar(0));
      if (k < ${layer.inputChannels * layer.kernel ** 2}u) { value = weights[params.weightOffset / 4u + k * ${groups}u + entry % ${groups}u]; }
      tileWeights[entry] = value;
    }
    workgroupBarrier();
    for (var k = 0u; k < 48u; k++) {
      let a = vec4f(tileSource[k * 8u + local.x]);
      let b = vec4f(tileWeights[k * ${groups}u + local.y]);
      sum0 = fma(vec4f(a.x), b, sum0); sum1 = fma(vec4f(a.y), b, sum1);
      sum2 = fma(vec4f(a.z), b, sum2); sum3 = fma(vec4f(a.w), b, sum3);
    }
    workgroupBarrier();
  }
  let bias = vec4f(weights[params.biasOffset / 4u + local.y]);
  let pixel = workgroup.x * 32u + local.x * 4u;
  if (pixel < params.width * params.height) { destination[pixel * ${groups}u + local.y] = activate(sum0 + bias, pixel, local.y); }
  if (pixel + 1u < params.width * params.height) { destination[(pixel + 1u) * ${groups}u + local.y] = activate(sum1 + bias, pixel + 1u, local.y); }
  if (pixel + 2u < params.width * params.height) { destination[(pixel + 2u) * ${groups}u + local.y] = activate(sum2 + bias, pixel + 2u, local.y); }
  if (pixel + 3u < params.width * params.height) { destination[(pixel + 3u) * ${groups}u + local.y] = activate(sum3 + bias, pixel + 3u, local.y); }
}
`
}

function inputWgsl(precision: SpanPrecision): string {
  return prelude(precision) + /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> destination: array<Scalar>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(source);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let value = textureLoad(source, vec2i(id.xy), 0).rgb;
  let offset = (id.y * size.x + id.x) * 3u;
  destination[offset] = Scalar(value.r); destination[offset + 1u] = Scalar(value.g); destination[offset + 2u] = Scalar(value.b);
}
`
}

export function spanShuffleWgsl(precision: SpanPrecision, format: SpanOutputFormat = 'rgba16float'): string {
  return prelude(precision) + /* wgsl */ `
@group(0) @binding(0) var<storage, read> source: array<Quad>;
@group(0) @binding(1) var destination: texture_storage_2d<${format}, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(destination);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let pixel = (id.y / 2u) * (size.x / 2u) + id.x / 2u;
  let subpixel = (id.y % 2u) * 2u + id.x % 2u;
  let color = vec3f(f32(source[pixel * 3u][subpixel]), f32(source[pixel * 3u + 1u][subpixel]), f32(source[pixel * 3u + 2u][subpixel]));
  textureStore(destination, vec2i(id.xy), vec4f(clamp(color, vec3f(0), vec3f(1)), 1));
}
`
}

interface Dispatch { pipeline: GpuPipeline; bindGroup: object }

export interface SpanCreateOptions {
  signal?: AbortSignal
  shouldAbort?: () => boolean
}

/** The exported graph, with only elementwise activation/attention and concat-load fusion. */
export class SpanModel {
  readonly precision: SpanPrecision
  private readonly pipelines = new Map<string, GpuPipeline>()
  private readonly weights: GpuBuffer
  private buffers: GpuBuffer[] = []
  private uniforms: GpuBuffer[] = []
  private dispatches: Dispatch[] = []
  private input: GpuBuffer | null = null
  private output: GpuTexture | null = null
  private shuffle: Dispatch | null = null
  private width = 0
  private height = 0
  private outputFormat: SpanOutputFormat = 'rgba16float'
  private disposed = false

  private constructor(private readonly device: GpuDevice, precision: SpanPrecision, weights: GpuBuffer) {
    this.precision = precision
    this.weights = weights
  }

  static async create(
    device: GpuDevice,
    precision: SpanPrecision = device.features.has('shader-f16') ? 'f16' : 'f32',
    options?: SpanCreateOptions,
  ): Promise<SpanModel> {
    const aborted = () => Boolean(options?.signal?.aborted) || Boolean(options?.shouldAbort?.())
    if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')
    if (precision === 'f16' && !device.features.has('shader-f16')) throw new Error('SPAN f16 feature was not enabled')
    const response = options?.signal ? await fetch(WEIGHTS_URL, { signal: options.signal }) : await fetch(WEIGHTS_URL)
    if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')
    if (!response.ok) throw new Error(`SPAN weights unavailable: ${response.status}`)
    const binary = await response.arrayBuffer()
    if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')
    const digest = await crypto.subtle.digest('SHA-256', binary)
    if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')
    const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
    if (hash !== manifest.sha256) throw new Error('SPAN weights checksum mismatch')
    const values = spanWeights(binary)
    if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')

    const data = precision === 'f16' ? spanHalf(values) : values
    const useScopes = typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function'
    let weightsBuffer: GpuBuffer | null = null
    let validationPromise: Promise<{ message: string } | null> | null = null
    let oomPromise: Promise<{ message: string } | null> | null = null
    let transferred = false
    let model: SpanModel
    try {
      if (useScopes) {
        device.pushErrorScope!('out-of-memory')
        device.pushErrorScope!('validation')
      }
      try {
        weightsBuffer = device.createBuffer({ label: 'span-weights', size: data.byteLength, usage: bufferUsage.STORAGE | bufferUsage.COPY_DST })
        device.queue.writeBuffer(weightsBuffer, 0, data)
      } finally {
        if (useScopes) {
          validationPromise = device.popErrorScope!()
          oomPromise = device.popErrorScope!()
        }
      }
      if (useScopes) {
        const [oomError, validationError] = await Promise.all([oomPromise!, validationPromise!])
        if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')
        if (validationError) throw new SpanAllocationError('validation', `SPAN weights allocation invalid: ${validationError.message}`)
        if (oomError) throw new SpanAllocationError('oom', `SPAN weights allocation OOM: ${oomError.message}`)
      }
      model = new SpanModel(device, precision, weightsBuffer!)
      transferred = true
    } finally {
      if (useScopes) {
        void oomPromise?.catch(() => {})
        void validationPromise?.catch(() => {})
      }
      if (!transferred) {
        safeDestroy(weightsBuffer)
        weightsBuffer = null
      }
    }
    try {
      const sources = new Map<string, string>([
        ['input', inputWgsl(precision)],
        ['rgba16float', spanShuffleWgsl(precision, 'rgba16float')],
      ])
      for (const layer of manifest.layers) sources.set(model.key(layer), spanConvWgsl(layer, precision))
      await Promise.all(Array.from(sources, async ([name, code]) => {
        const module = device.createShaderModule({ label: `span-${name}-${precision}`, code })
        const pipeline = await device.createComputePipelineAsync({ label: `span-${name}-${precision}`, layout: 'auto', compute: { module, entryPoint: 'main' } })
        if (!aborted()) model.pipelines.set(name, pipeline)
      }))
      if (aborted()) throw new SpanAllocationError('aborted', 'SPAN creation aborted')
      return model
    } catch (error) {
      model.dispose()
      throw error
    }
  }

  private key(layer: Layer): string { return `${layer.inputChannels}-${layer.outputChannels}-${layer.kernel}-${layer.activation}` }

  prepare(width: number, height: number, format: SpanOutputFormat = 'rgba16float'): GpuTexture {
    if (this.disposed) throw new Error('SPAN disposed')
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error('Invalid SPAN input size')
    if (!spanFitsDevice(width, height, this.precision, this.device.limits)) throw new Error('SPAN input exceeds GPU limits')
    if (this.output && this.width === width && this.height === height && this.outputFormat === format) return this.output
    this.release()
    try {
      this.width = width; this.height = height; this.outputFormat = format
      const scalarBytes = this.precision === 'f16' ? 2 : 4
      const allocate = (channels: number) => {
        const buffer = this.device.createBuffer({ label: `span-${channels}-features`, size: align4(width * height * channels * scalarBytes), usage: bufferUsage.STORAGE | bufferUsage.COPY_SRC })
        this.buffers.push(buffer)
        return buffer
      }
      this.input = allocate(3)
      const outputs: GpuBuffer[] = []
      const live: { buffer: GpuBuffer; until: number; channels: number }[] = []
      for (const layer of manifest.layers) {
        const recycled = live.find(value => value.until < layer.index && value.channels === layer.outputChannels)
        const target = recycled?.buffer ?? allocate(layer.outputChannels)
        if (recycled) recycled.until = SPAN_LAST_USES[layer.index]!
        else live.push({ buffer: target, until: SPAN_LAST_USES[layer.index]!, channels: layer.outputChannels })
        outputs.push(target)
        const uniform = this.device.createBuffer({ label: `span-conv-${layer.index}`, size: 16, usage: bufferUsage.UNIFORM | bufferUsage.COPY_DST })
        this.uniforms.push(uniform)
        this.device.queue.writeBuffer(uniform, 0, new Uint32Array([width, height, layer.weightsOffset, layer.biasOffset]))
        const pipeline = this.pipelines.get(this.key(layer))!
        const sources = layer.inputChannels === 192 ? manifest.concat.map(index => outputs[index]!) : [layer.index === 0 ? this.input : outputs[layer.index - 1]!]
        const entries: Descriptor[] = [
          { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: sources[0]! } },
          { binding: 2, resource: { buffer: this.weights } }, { binding: 3, resource: { buffer: target } },
        ]
        if (layer.residual >= 0) entries.push({ binding: 4, resource: { buffer: outputs[layer.residual]! } })
        if (sources.length > 1) for (let i = 1; i < sources.length; i++) entries.push({ binding: i + 3, resource: { buffer: sources[i]! } })
        this.dispatches.push({ pipeline, bindGroup: this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }) })
      }
      this.output = this.device.createTexture({ label: 'span-pixel-shuffle', size: { width: width * 2, height: height * 2 }, format,
        usage: textureUsage.STORAGE_BINDING | textureUsage.TEXTURE_BINDING | textureUsage.COPY_SRC })
      const pipeline = this.pipelines.get(format)!
      this.shuffle = { pipeline, bindGroup: this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: outputs[21]! } }, { binding: 1, resource: this.output.createView() },
      ] }) }
      return this.output
    } catch (error) {
      this.releaseWorkingSet()
      throw error
    }
  }

  encode(encoder: GpuEncoder, source: GpuTexture, timestampWrites?: Descriptor): void {
    if (this.disposed || !this.input || !this.shuffle) throw new Error('SPAN not prepared')
    const inputPipeline = this.pipelines.get('input')!
    const pass = encoder.beginComputePass({ label: `span-${this.precision}`, ...(timestampWrites ? { timestampWrites } : {}) })
    pass.setPipeline(inputPipeline)
    pass.setBindGroup(0, this.device.createBindGroup({ layout: inputPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: source.createView() }, { binding: 1, resource: { buffer: this.input } },
    ] }))
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8))
    for (const dispatch of this.dispatches) {
      pass.setPipeline(dispatch.pipeline)
      pass.setBindGroup(0, dispatch.bindGroup)
      pass.dispatchWorkgroups(Math.ceil(this.width * this.height / 32))
    }
    pass.setPipeline(this.shuffle.pipeline)
    pass.setBindGroup(0, this.shuffle.bindGroup)
    pass.dispatchWorkgroups(Math.ceil(this.width * 2 / 8), Math.ceil(this.height * 2 / 8))
    pass.end()
  }

  releaseWorkingSet(): void {
    this.release()
    this.width = 0
    this.height = 0
  }

  private release(): void {
    for (const buffer of this.buffers) safeDestroy(buffer)
    for (const uniform of this.uniforms) safeDestroy(uniform)
    safeDestroy(this.output)
    this.buffers = []; this.uniforms = []; this.dispatches = []
    this.input = null; this.output = null; this.shuffle = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.release()
    safeDestroy(this.weights)
  }
}
