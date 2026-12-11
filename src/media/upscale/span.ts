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
  // 3x3 conv layers dispatch 8x8 2D tiles; 1x1 concat dispatches 64-pixel 1D tiles; shuffle dispatches 8x8 on 2x output.
  const workgroupsX = Math.max(
    Math.ceil(pixels / 64),
    Math.ceil(outputWidth / 8),
    Math.ceil(outputHeight / 8),
  )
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
    workgroupsX,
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

function activationFnWgsl(layer: Layer, groups: number): string {
  if (layer.activation === 'attention') {
    return `fn activate(value: vec4f, pixel: u32, group: u32) -> Quad {
  return Quad((value + vec4f(residual[pixel * ${groups}u + group])) * (vec4f(1) / (vec4f(1) + exp(-value)) - vec4f(0.5)));
}`
  }
  if (layer.activation === 'silu') {
    return `fn activate(value: vec4f, _pixel: u32, _group: u32) -> Quad {
  return Quad(value / (vec4f(1) + exp(-value)));
}`
  }
  return `fn activate(value: vec4f, _pixel: u32, _group: u32) -> Quad {
  return Quad(value);
}`
}

/**
 * 2D halo-tiled (3x3) and vectorized Quad (1x1 concat) SPAN convolution kernels.
 * Keeps workgroup storage <= 7.2 KiB in both f16 and f32 (well under WebGPU's 16 KiB minimum limit)
 * while accumulating packed vec4<f16> taps into vec4f outer accumulators to bound half-path drift.
 */
export function spanConvWgsl(layer: Layer, precision: SpanPrecision): string {
  const groups = layer.outputChannels / 4
  const attention = layer.activation === 'attention'
  const useF16Tap = precision === 'f16'
  const activateFn = activationFnWgsl(layer, groups)

  if (layer.inputChannels === 3 && layer.kernel === 3 && layer.outputChannels % 12 === 0) {
    const wgY = groups / 3
    const threads = 16 * wgY
    const weightQuads = 27 * groups
    return prelude(precision) + /* wgsl */ `
struct Params { width: u32, height: u32, weightOffset: u32, biasOffset: u32 }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source: array<Scalar>;
@group(0) @binding(2) var<storage, read> weights: array<Quad>;
@group(0) @binding(3) var<storage, read_write> destination: array<Quad>;
${attention ? '@group(0) @binding(4) var<storage, read> residual: array<Quad>;' : ''}
var<workgroup> halo: array<Scalar, 300>;
var<workgroup> tileW: array<Quad, ${weightQuads}>;
${activateFn}
@compute @workgroup_size(16, ${wgY}, 1)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lane: u32) {
  let w = params.width; let h = params.height;
  let wi = i32(w); let hi = i32(h);
  let ox0 = i32(wg.x * 8u) - 1; let oy0 = i32(wg.y * 8u) - 1;
  for (var e = lane; e < 100u; e += ${threads}u) {
    let hy = e / 10u; let hx = e - hy * 10u;
    let sx = ox0 + i32(hx); let sy = oy0 + i32(hy);
    let dst = e * 3u;
    if (sx >= 0 && sy >= 0 && sx < wi && sy < hi) {
      let off = (u32(sy) * w + u32(sx)) * 3u;
      halo[dst] = source[off]; halo[dst + 1u] = source[off + 1u]; halo[dst + 2u] = source[off + 2u];
    } else {
      halo[dst] = Scalar(0); halo[dst + 1u] = Scalar(0); halo[dst + 2u] = Scalar(0);
    }
  }
  let wb0 = params.weightOffset / 4u;
  for (var e = lane; e < ${weightQuads}u; e += ${threads}u) { tileW[e] = weights[wb0 + e]; }
  workgroupBarrier();
  let row = local.x / 2u; let colBase = (local.x & 1u) * 4u; let g0 = local.y * 3u;
  var c0_0 = vec4f(0); var c0_1 = vec4f(0); var c0_2 = vec4f(0);
  var c1_0 = vec4f(0); var c1_1 = vec4f(0); var c1_2 = vec4f(0);
  var c2_0 = vec4f(0); var c2_1 = vec4f(0); var c2_2 = vec4f(0);
  var c3_0 = vec4f(0); var c3_1 = vec4f(0); var c3_2 = vec4f(0);
  for (var dy = 0u; dy < 3u; dy++) {
    let hRow = (row + dy) * 10u + colBase;
    for (var dx = 0u; dx < 3u; dx++) {
      let tap = dy * 3u + dx;
      for (var ch = 0u; ch < 3u; ch++) {
        let a0 = vec4f(f32(halo[(hRow + dx) * 3u + ch]));
        let a1 = vec4f(f32(halo[(hRow + dx + 1u) * 3u + ch]));
        let a2 = vec4f(f32(halo[(hRow + dx + 2u) * 3u + ch]));
        let a3 = vec4f(f32(halo[(hRow + dx + 3u) * 3u + ch]));
        let wb = (tap * 3u + ch) * ${groups}u + g0;
        let b0 = vec4f(tileW[wb]); let b1 = vec4f(tileW[wb + 1u]); let b2 = vec4f(tileW[wb + 2u]);
        c0_0 = fma(a0, b0, c0_0); c0_1 = fma(a0, b1, c0_1); c0_2 = fma(a0, b2, c0_2);
        c1_0 = fma(a1, b0, c1_0); c1_1 = fma(a1, b1, c1_1); c1_2 = fma(a1, b2, c1_2);
        c2_0 = fma(a2, b0, c2_0); c2_1 = fma(a2, b1, c2_1); c2_2 = fma(a2, b2, c2_2);
        c3_0 = fma(a3, b0, c3_0); c3_1 = fma(a3, b1, c3_1); c3_2 = fma(a3, b2, c3_2);
      }
    }
  }
  let gy = wg.y * 8u + row;
  if (gy >= h) { return; }
  let gx0 = wg.x * 8u + colBase;
  let bb = params.biasOffset / 4u + g0;
  let bias0 = vec4f(weights[bb]); let bias1 = vec4f(weights[bb + 1u]); let bias2 = vec4f(weights[bb + 2u]);
  ${[0, 1, 2, 3].map(p => `if (gx0 + ${p}u < w) {
    let px = gy * w + gx0 + ${p}u; let d = px * ${groups}u + g0;
    destination[d] = activate(c${p}_0 + bias0, px, g0);
    destination[d + 1u] = activate(c${p}_1 + bias1, px, g0 + 1u);
    destination[d + 2u] = activate(c${p}_2 + bias2, px, g0 + 2u);
  }`).join('\n  ')}
}
`
  }

  if (layer.inputChannels === 192 && layer.kernel === 1 && layer.outputChannels % 12 === 0) {
    const wgY = groups / 3
    const threads = 16 * wgY
    const wStepQuads = 16 * groups
    const innerStep = useF16Tap
      ? `var t0_0 = Quad(Scalar(0)); var t0_1 = Quad(Scalar(0)); var t0_2 = Quad(Scalar(0));
    var t1_0 = Quad(Scalar(0)); var t1_1 = Quad(Scalar(0)); var t1_2 = Quad(Scalar(0));
    var t2_0 = Quad(Scalar(0)); var t2_1 = Quad(Scalar(0)); var t2_2 = Quad(Scalar(0));
    var t3_0 = Quad(Scalar(0)); var t3_1 = Quad(Scalar(0)); var t3_2 = Quad(Scalar(0));
    for (var q = 0u; q < 4u; q++) {
      let a0 = tileSrc[p0 * 4u + q]; let a1 = tileSrc[(p0 + 1u) * 4u + q];
      let a2 = tileSrc[(p0 + 2u) * 4u + q]; let a3 = tileSrc[(p0 + 3u) * 4u + q];
      ${(['x', 'y', 'z', 'w'] as const).map((ch, s) => `{
        let wb = (q * 4u + ${s}u) * ${groups}u + g0;
        let b0 = tileW[wb]; let b1 = tileW[wb + 1u]; let b2 = tileW[wb + 2u];
        let s0 = Quad(a0.${ch}); let s1 = Quad(a1.${ch}); let s2 = Quad(a2.${ch}); let s3 = Quad(a3.${ch});
        t0_0 = fma(s0, b0, t0_0); t0_1 = fma(s0, b1, t0_1); t0_2 = fma(s0, b2, t0_2);
        t1_0 = fma(s1, b0, t1_0); t1_1 = fma(s1, b1, t1_1); t1_2 = fma(s1, b2, t1_2);
        t2_0 = fma(s2, b0, t2_0); t2_1 = fma(s2, b1, t2_1); t2_2 = fma(s2, b2, t2_2);
        t3_0 = fma(s3, b0, t3_0); t3_1 = fma(s3, b1, t3_1); t3_2 = fma(s3, b2, t3_2);
      }`).join('\n      ')}
    }
    c0_0 += vec4f(t0_0); c0_1 += vec4f(t0_1); c0_2 += vec4f(t0_2);
    c1_0 += vec4f(t1_0); c1_1 += vec4f(t1_1); c1_2 += vec4f(t1_2);
    c2_0 += vec4f(t2_0); c2_1 += vec4f(t2_1); c2_2 += vec4f(t2_2);
    c3_0 += vec4f(t3_0); c3_1 += vec4f(t3_1); c3_2 += vec4f(t3_2);`
      : `for (var q = 0u; q < 4u; q++) {
      let a0 = tileSrc[p0 * 4u + q]; let a1 = tileSrc[(p0 + 1u) * 4u + q];
      let a2 = tileSrc[(p0 + 2u) * 4u + q]; let a3 = tileSrc[(p0 + 3u) * 4u + q];
      ${(['x', 'y', 'z', 'w'] as const).map((ch, s) => `{
        let wb = (q * 4u + ${s}u) * ${groups}u + g0;
        let b0 = tileW[wb]; let b1 = tileW[wb + 1u]; let b2 = tileW[wb + 2u];
        let s0 = vec4f(a0.${ch}); let s1 = vec4f(a1.${ch}); let s2 = vec4f(a2.${ch}); let s3 = vec4f(a3.${ch});
        c0_0 = fma(s0, b0, c0_0); c0_1 = fma(s0, b1, c0_1); c0_2 = fma(s0, b2, c0_2);
        c1_0 = fma(s1, b0, c1_0); c1_1 = fma(s1, b1, c1_1); c1_2 = fma(s1, b2, c1_2);
        c2_0 = fma(s2, b0, c2_0); c2_1 = fma(s2, b1, c2_1); c2_2 = fma(s2, b2, c2_2);
        c3_0 = fma(s3, b0, c3_0); c3_1 = fma(s3, b1, c3_1); c3_2 = fma(s3, b2, c3_2);
      }`).join('\n      ')}
    }`
    return prelude(precision) + /* wgsl */ `
struct Params { width: u32, height: u32, weightOffset: u32, biasOffset: u32 }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source: array<Quad>;
@group(0) @binding(2) var<storage, read> weights: array<Quad>;
@group(0) @binding(3) var<storage, read_write> destination: array<Quad>;
@group(0) @binding(4) var<storage, read> concat1: array<Quad>;
@group(0) @binding(5) var<storage, read> concat2: array<Quad>;
@group(0) @binding(6) var<storage, read> concat3: array<Quad>;
var<workgroup> tileSrc: array<Quad, 256>;
var<workgroup> tileW: array<Quad, ${wStepQuads}>;
${activateFn}
@compute @workgroup_size(16, ${wgY}, 1)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lane: u32) {
  let total = params.width * params.height;
  let basePixel = wg.x * 64u;
  let p0 = local.x * 4u; let g0 = local.y * 3u;
  let wBase = params.weightOffset / 4u;
  var c0_0 = vec4f(0); var c0_1 = vec4f(0); var c0_2 = vec4f(0);
  var c1_0 = vec4f(0); var c1_1 = vec4f(0); var c1_2 = vec4f(0);
  var c2_0 = vec4f(0); var c2_1 = vec4f(0); var c2_2 = vec4f(0);
  var c3_0 = vec4f(0); var c3_1 = vec4f(0); var c3_2 = vec4f(0);
  for (var step = 0u; step < 12u; step++) {
    let part = step / 3u;
    let qStart = (step - part * 3u) * 4u;
    for (var e = lane; e < 256u; e += ${threads}u) {
      let p = e / 4u; let q = e - p * 4u;
      let gp = basePixel + p;
      var v = Quad(Scalar(0));
      if (gp < total) {
        let off = gp * 12u + qStart + q;
        if (part == 0u) { v = source[off]; }
        else if (part == 1u) { v = concat1[off]; }
        else if (part == 2u) { v = concat2[off]; }
        else { v = concat3[off]; }
      }
      tileSrc[e] = v;
    }
    let wOff = wBase + step * ${wStepQuads}u;
    for (var e = lane; e < ${wStepQuads}u; e += ${threads}u) { tileW[e] = weights[wOff + e]; }
    workgroupBarrier();
    ${innerStep}
    workgroupBarrier();
  }
  let bb = params.biasOffset / 4u + g0;
  let bias0 = vec4f(weights[bb]); let bias1 = vec4f(weights[bb + 1u]); let bias2 = vec4f(weights[bb + 2u]);
  let gp0 = basePixel + p0;
  ${[0, 1, 2, 3].map(p => `if (gp0 + ${p}u < total) {
    let px = gp0 + ${p}u; let d = px * ${groups}u + g0;
    destination[d] = activate(c${p}_0 + bias0, px, g0);
    destination[d + 1u] = activate(c${p}_1 + bias1, px, g0 + 1u);
    destination[d + 2u] = activate(c${p}_2 + bias2, px, g0 + 2u);
  }`).join('\n  ')}
}
`
  }

  if (layer.inputChannels === 48 && layer.kernel === 3 && layer.outputChannels % 12 === 0) {
    const wgY = groups / 3
    const threads = 16 * wgY
    const innerTap = useF16Tap
      ? `var t0_0 = Quad(Scalar(0)); var t0_1 = Quad(Scalar(0)); var t0_2 = Quad(Scalar(0));
      var t1_0 = Quad(Scalar(0)); var t1_1 = Quad(Scalar(0)); var t1_2 = Quad(Scalar(0));
      var t2_0 = Quad(Scalar(0)); var t2_1 = Quad(Scalar(0)); var t2_2 = Quad(Scalar(0));
      var t3_0 = Quad(Scalar(0)); var t3_1 = Quad(Scalar(0)); var t3_2 = Quad(Scalar(0));
      for (var q = 0u; q < 4u; q++) {
        let a0 = halo[hBase + q]; let a1 = halo[hBase + 4u + q];
        let a2 = halo[hBase + 8u + q]; let a3 = halo[hBase + 12u + q];
        ${(['x', 'y', 'z', 'w'] as const).map((ch, s) => `{
          let wb = wOff + (q * 4u + ${s}u) * ${groups}u + g0;
          let b0 = weights[wb]; let b1 = weights[wb + 1u]; let b2 = weights[wb + 2u];
          let s0 = Quad(a0.${ch}); let s1 = Quad(a1.${ch}); let s2 = Quad(a2.${ch}); let s3 = Quad(a3.${ch});
          t0_0 = fma(s0, b0, t0_0); t0_1 = fma(s0, b1, t0_1); t0_2 = fma(s0, b2, t0_2);
          t1_0 = fma(s1, b0, t1_0); t1_1 = fma(s1, b1, t1_1); t1_2 = fma(s1, b2, t1_2);
          t2_0 = fma(s2, b0, t2_0); t2_1 = fma(s2, b1, t2_1); t2_2 = fma(s2, b2, t2_2);
          t3_0 = fma(s3, b0, t3_0); t3_1 = fma(s3, b1, t3_1); t3_2 = fma(s3, b2, t3_2);
        }`).join('\n        ')}
      }
      c0_0 += vec4f(t0_0); c0_1 += vec4f(t0_1); c0_2 += vec4f(t0_2);
      c1_0 += vec4f(t1_0); c1_1 += vec4f(t1_1); c1_2 += vec4f(t1_2);
      c2_0 += vec4f(t2_0); c2_1 += vec4f(t2_1); c2_2 += vec4f(t2_2);
      c3_0 += vec4f(t3_0); c3_1 += vec4f(t3_1); c3_2 += vec4f(t3_2);`
      : `for (var q = 0u; q < 4u; q++) {
        let a0 = halo[hBase + q]; let a1 = halo[hBase + 4u + q];
        let a2 = halo[hBase + 8u + q]; let a3 = halo[hBase + 12u + q];
        ${(['x', 'y', 'z', 'w'] as const).map((ch, s) => `{
          let wb = wOff + (q * 4u + ${s}u) * ${groups}u + g0;
          let b0 = weights[wb]; let b1 = weights[wb + 1u]; let b2 = weights[wb + 2u];
          let s0 = vec4f(a0.${ch}); let s1 = vec4f(a1.${ch}); let s2 = vec4f(a2.${ch}); let s3 = vec4f(a3.${ch});
          c0_0 = fma(s0, b0, c0_0); c0_1 = fma(s0, b1, c0_1); c0_2 = fma(s0, b2, c0_2);
          c1_0 = fma(s1, b0, c1_0); c1_1 = fma(s1, b1, c1_1); c1_2 = fma(s1, b2, c1_2);
          c2_0 = fma(s2, b0, c2_0); c2_1 = fma(s2, b1, c2_1); c2_2 = fma(s2, b2, c2_2);
          c3_0 = fma(s3, b0, c3_0); c3_1 = fma(s3, b1, c3_1); c3_2 = fma(s3, b2, c3_2);
        }`).join('\n        ')}
      }`
    return prelude(precision) + /* wgsl */ `
struct Params { width: u32, height: u32, weightOffset: u32, biasOffset: u32 }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source: array<Quad>;
@group(0) @binding(2) var<storage, read> weights: array<Quad>;
@group(0) @binding(3) var<storage, read_write> destination: array<Quad>;
${attention ? '@group(0) @binding(4) var<storage, read> residual: array<Quad>;' : ''}
var<workgroup> halo: array<Quad, 400>;
${activateFn}
@compute @workgroup_size(16, ${wgY}, 1)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lane: u32) {
  let w = params.width; let h = params.height;
  let wi = i32(w); let hi = i32(h);
  let ox0 = i32(wg.x * 8u) - 1; let oy0 = i32(wg.y * 8u) - 1;
  let row = local.x / 2u; let colBase = (local.x & 1u) * 4u; let g0 = local.y * 3u;
  let wBase = params.weightOffset / 4u;
  var c0_0 = vec4f(0); var c0_1 = vec4f(0); var c0_2 = vec4f(0);
  var c1_0 = vec4f(0); var c1_1 = vec4f(0); var c1_2 = vec4f(0);
  var c2_0 = vec4f(0); var c2_1 = vec4f(0); var c2_2 = vec4f(0);
  var c3_0 = vec4f(0); var c3_1 = vec4f(0); var c3_2 = vec4f(0);
  for (var chunk = 0u; chunk < 3u; chunk++) {
    let qStart = chunk * 4u;
    for (var e = lane; e < 400u; e += ${threads}u) {
      let hp = e / 4u; let q = e - hp * 4u;
      let hy = hp / 10u; let hx = hp - hy * 10u;
      let sx = ox0 + i32(hx); let sy = oy0 + i32(hy);
      var v = Quad(Scalar(0));
      if (sx >= 0 && sy >= 0 && sx < wi && sy < hi) {
        v = source[(u32(sy) * w + u32(sx)) * 12u + qStart + q];
      }
      halo[e] = v;
    }
    workgroupBarrier();
    for (var tap = 0u; tap < 9u; tap++) {
      let dy = tap / 3u; let dx = tap - dy * 3u;
      let hBase = ((row + dy) * 10u + colBase + dx) * 4u;
      let wOff = wBase + (tap * 48u + chunk * 16u) * ${groups}u;
      ${innerTap}
    }
    workgroupBarrier();
  }
  let gy = wg.y * 8u + row;
  if (gy >= h) { return; }
  let gx0 = wg.x * 8u + colBase;
  let bb = params.biasOffset / 4u + g0;
  let bias0 = vec4f(weights[bb]); let bias1 = vec4f(weights[bb + 1u]); let bias2 = vec4f(weights[bb + 2u]);
  ${[0, 1, 2, 3].map(p => `if (gx0 + ${p}u < w) {
    let px = gy * w + gx0 + ${p}u; let d = px * ${groups}u + g0;
    destination[d] = activate(c${p}_0 + bias0, px, g0);
    destination[d + 1u] = activate(c${p}_1 + bias1, px, g0 + 1u);
    destination[d + 2u] = activate(c${p}_2 + bias2, px, g0 + 2u);
  }`).join('\n  ')}
}
`
  }

  throw new Error(`Unsupported SPAN layer geometry: ${layer.inputChannels}->${layer.outputChannels} k=${layer.kernel}`)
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

interface Dispatch { pipeline: GpuPipeline; bindGroup: object; workgroupsX: number; workgroupsY?: number }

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
  private inputBindGroups = new WeakMap<GpuTexture, object>()
  private output: GpuTexture | null = null
  private shuffle: { pipeline: GpuPipeline; bindGroup: object } | null = null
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
        if (layer.inputChannels === 192) {
          this.dispatches.push({ pipeline, bindGroup: this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }), workgroupsX: Math.ceil((width * height) / 64) })
        } else {
          this.dispatches.push({ pipeline, bindGroup: this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }), workgroupsX: Math.ceil(width / 8), workgroupsY: Math.ceil(height / 8) })
        }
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
    let inputBindGroup = this.inputBindGroups.get(source)
    if (!inputBindGroup) {
      inputBindGroup = this.device.createBindGroup({
        layout: inputPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: source.createView() },
          { binding: 1, resource: { buffer: this.input } },
        ],
      })
      this.inputBindGroups.set(source, inputBindGroup)
    }
    const pass = encoder.beginComputePass({ label: `span-${this.precision}`, ...(timestampWrites ? { timestampWrites } : {}) })
    pass.setPipeline(inputPipeline)
    pass.setBindGroup(0, inputBindGroup)
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8))
    for (const dispatch of this.dispatches) {
      pass.setPipeline(dispatch.pipeline)
      pass.setBindGroup(0, dispatch.bindGroup)
      if (dispatch.workgroupsY !== undefined) pass.dispatchWorkgroups(dispatch.workgroupsX, dispatch.workgroupsY)
      else pass.dispatchWorkgroups(dispatch.workgroupsX)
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
    this.input = null; this.inputBindGroups = new WeakMap(); this.output = null; this.shuffle = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.release()
    safeDestroy(this.weights)
  }
}
