import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SPAN_MODEL, SpanAllocationError, SpanModel, spanConvWgsl, spanFitsDevice, spanHalf, spanMemoryBudget, spanWeights } from './span'
import type { Descriptor, GpuDevice, GpuEncoder, GpuLimits, GpuTexture } from './gpu'

const binary = readFileSync(path.resolve('src/media/upscale/models/live-action-span.bin'))
const arrayBuffer = () => new Uint8Array(binary).buffer

afterEach(() => vi.unstubAllGlobals())

describe('SPAN real model asset', () => {
  it('retains all 410700 parameters, with a lossless pinned payload and HWIO order', () => {
    expect(createHash('sha256').update(binary).digest('hex')).toBe(SPAN_MODEL.sha256)
    const weights = spanWeights(arrayBuffer())
    expect(weights).toHaveLength(410700)
    expect(weights[0]).toBe(-0.02657477557659149)
    expect(weights[1]).toBe(0.08440247178077698)
    expect(weights[1295]).toBe(0.06659043580293655)
    expect(SPAN_MODEL.layers).toHaveLength(22)
    expect(SPAN_MODEL.layers.filter(layer => layer.activation === 'attention').map(layer => layer.residual)).toEqual([0, 3, 6, 9, 12, 15])
    expect(SPAN_MODEL.concat).toEqual([0, 19, 3, 16])
    expect(SPAN_MODEL.depthToSpace).toBe('CRD')
    expect(SPAN_MODEL.clip).toEqual([0, 1])
  })

  it('rejects a wrong header or incomplete export', () => {
    expect(() => spanWeights(arrayBuffer().slice(0, 32))).toThrow()
    const bad = arrayBuffer()
    new DataView(bad).setUint32(4, 2, true)
    expect(() => spanWeights(bad)).toThrow('Invalid SPAN weights')
  })

  it('rounds normal, subnormal, ties and special values to binary16', () => {
    expect(Array.from(spanHalf(new Float32Array([
      0, -0, 1, -2, 65504, Infinity, -Infinity, NaN,
      2 ** -14, 2 ** -24, 2 ** -25, 3 * 2 ** -25,
      1 + 2 ** -11, 1 + 3 * 2 ** -11, -1 - 3 * 2 ** -11,
    ])))).toEqual([0, 0x8000, 0x3c00, 0xc000, 0x7bff, 0x7c00, 0xfc00, 0x7e00,
      0x400, 1, 0, 2, 0x3c00, 0x3c02, 0xbc02])
  })
})

describe('SPAN resource graph', () => {
  const mockDevice = (half = false, limits?: GpuLimits) => {
    const buffers: { destroy: ReturnType<typeof vi.fn>; label: string }[] = []
    const bindings: Descriptor[][] = []
    const createTexture = vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() }))
    const createShaderModule = vi.fn((_descriptor: Descriptor) => ({}))
    const createComputePipelineAsync = vi.fn(async (_descriptor: Descriptor) => ({ getBindGroupLayout: () => ({}) }))
    const device = {
      features: new Set(half ? ['shader-f16'] : []),
      limits,
      queue: { writeBuffer: vi.fn() },
      createBuffer: (descriptor: Descriptor) => {
        const buffer = { label: String(descriptor.label), destroy: vi.fn() }
        buffers.push(buffer)
        return buffer
      },
      createTexture,
      createShaderModule,
      createComputePipelineAsync,
      createBindGroup: (descriptor: Descriptor) => { bindings.push(descriptor.entries as Descriptor[]); return {} },
    } as unknown as GpuDevice
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => arrayBuffer() })))
    vi.stubGlobal('crypto', webcrypto)
    return { device, buffers, bindings, createTexture, createShaderModule, createComputePipelineAsync }
  }

  it('encodes all convolutions without source/destination aliasing, skips unused rgba32float pipelines, and releases owned memory', async () => {
    const { device, buffers, bindings, createTexture, createShaderModule, createComputePipelineAsync } = mockDevice()
    const model = await SpanModel.create(device)
    expect(model.precision).toBe('f32')
    const shaderLabels = createShaderModule.mock.calls.map(([descriptor]: [Descriptor]) => String(descriptor.label))
    const pipelineLabels = createComputePipelineAsync.mock.calls.map(([descriptor]: [Descriptor]) => String(descriptor.label))
    expect(shaderLabels.some(label => label.includes('rgba32float'))).toBe(false)
    expect(pipelineLabels.some(label => label.includes('rgba32float'))).toBe(false)
    expect(shaderLabels).toContain('span-rgba16float-f32')
    const output = model.prepare(17, 9)
    expect(createTexture).toHaveBeenLastCalledWith(expect.objectContaining({ size: { width: 34, height: 18 }, format: 'rgba16float' }))
    expect(model.prepare(17, 9, 'rgba16float')).toBe(output)
    const convolutions = bindings.filter(entries => entries.some(entry => entry.binding === 3))
    expect(convolutions).toHaveLength(22)
    for (const entries of convolutions) {
      const destination = (entries.find(entry => entry.binding === 3)!.resource as { buffer: object }).buffer
      for (const entry of entries.filter(entry => entry.binding !== 3 && entry.binding !== 0 && entry.binding !== 2)) {
        expect((entry.resource as { buffer: object }).buffer).not.toBe(destination)
      }
    }
    const dispatches: number[][] = []
    const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: (...args: number[]) => dispatches.push(args), end: vi.fn() }
    const encoder = { beginComputePass: () => pass } as unknown as GpuEncoder
    const sourceCreateView = vi.fn(() => ({}))
    const sourceTex = { createView: sourceCreateView, destroy: () => {} } as GpuTexture
    const bindingsBeforeEncode = bindings.length
    model.encode(encoder, sourceTex)
    model.encode(encoder, sourceTex)
    expect(sourceCreateView).toHaveBeenCalledTimes(1)
    expect(bindings.length).toBe(bindingsBeforeEncode + 1)
    expect(dispatches).toHaveLength(48)
    expect(dispatches[0]).toEqual([3, 2])
    expect(dispatches[1]).toEqual([3, 2])
    expect(dispatches[21]).toEqual([3])
    expect(dispatches[22]).toEqual([3, 2])
    expect(dispatches[23]).toEqual([5, 3])
    model.releaseWorkingSet()
    const featureBuffers = buffers.filter(buffer => buffer.label !== 'span-weights')
    expect(featureBuffers.every(buffer => buffer.destroy.mock.calls.length === 1)).toBe(true)
    expect(buffers.find(buffer => buffer.label === 'span-weights')!.destroy).not.toHaveBeenCalled()
    // Re-preparing recreates input buffer and invalidates cached input bind groups.
    model.prepare(17, 9)
    const bindingsAfterReprepare = bindings.length
    model.encode(encoder, sourceTex)
    expect(sourceCreateView).toHaveBeenCalledTimes(2)
    expect(bindings.length).toBe(bindingsAfterReprepare + 1)
    model.dispose()
    expect(buffers.find(buffer => buffer.label === 'span-weights')!.destroy).toHaveBeenCalledTimes(1)
  })

  it('keeps generated WGSL workgroup storage within WebGPU 16 KiB minimum limit in both f16 and f32', () => {
    for (const precision of ['f16', 'f32'] as const) {
      const scalarBytes = precision === 'f16' ? 2 : 4
      for (const layer of SPAN_MODEL.layers) {
        const wgsl = spanConvWgsl(layer, precision)
        let workgroupBytes = 0
        for (const match of wgsl.matchAll(/var<workgroup>\s+\w+:\s*array<(Scalar|Quad),\s*(\d+)>/g)) {
          const elemBytes = match[1] === 'Quad' ? scalarBytes * 4 : scalarBytes
          workgroupBytes += elemBytes * Number(match[2])
        }
        expect(workgroupBytes).toBeGreaterThan(0)
        expect(workgroupBytes).toBeLessThanOrEqual(16 * 1024)
      }
    }
  })

  it('rejects oversized inputs against WebGPU storage/buffer/workgroup/VRAM limits without allocating', async () => {
    const hdF32 = spanMemoryBudget(1280, 720, 'f32')
    expect(hdF32.uniformBytes).toBe(SPAN_MODEL.layers.length * 16)
    expect(hdF32.maxFeatureBufferBytes).toBeGreaterThan(128 * 1024 * 1024)
    expect(spanFitsDevice(1280, 720, 'f32')).toBe(false)
    expect(spanFitsDevice(1920, 1080, 'f16')).toBe(false)
    expect(spanFitsDevice(226, 128, 'f32')).toBe(true)
    expect(spanFitsDevice(640, 360, 'f16')).toBe(true)
    expect(spanFitsDevice(226, 128, 'f32', { maxStorageBufferBindingSize: 1024 * 1024 })).toBe(false)
    expect(spanFitsDevice(226, 128, 'f32', { maxTextureDimension2D: 256 })).toBe(false)
    expect(spanFitsDevice(226, 128, 'f32', { maxComputeWorkgroupsPerDimension: 100 })).toBe(false)

    const { device, buffers } = mockDevice(false, { maxStorageBufferBindingSize: 128 * 1024 * 1024 })
    const model = await SpanModel.create(device)
    const before = buffers.length
    expect(() => model.prepare(1920, 1080)).toThrow('SPAN input exceeds GPU limits')
    expect(buffers).toHaveLength(before)
    model.dispose()
  })

  it('requires enabled shader-f16, classifies weights OOM separately, and rejects corrupted weights before allocating', async () => {
    const { device, buffers } = mockDevice()
    await expect(SpanModel.create(device, 'f16')).rejects.toThrow('feature was not enabled')

    const oomScopes: string[] = []
    device.pushErrorScope = (filter) => { oomScopes.push(filter) }
    device.popErrorScope = async () => (oomScopes.pop() === 'out-of-memory' ? { message: 'weights OOM' } : null)
    await expect(SpanModel.create(device)).rejects.toMatchObject({ name: 'SpanAllocationError', kind: 'oom' })
    expect(buffers).toHaveLength(1)
    expect(buffers[0]!.destroy).toHaveBeenCalledTimes(1)

    // Simultaneous validation + OOM on weights allocation prioritizes validation over OOM and destroys weights.
    const dual = mockDevice()
    const dualScopes: string[] = []
    dual.device.pushErrorScope = (filter) => { dualScopes.push(filter) }
    dual.device.popErrorScope = async () => {
      const filter = dualScopes.pop()
      return filter === 'validation' ? { message: 'invalid weights usage' } : { message: 'weights OOM' }
    }
    await expect(SpanModel.create(dual.device)).rejects.toMatchObject({ name: 'SpanAllocationError', kind: 'validation' })
    expect(dual.buffers).toHaveLength(1)
    expect(dual.buffers[0]!.destroy).toHaveBeenCalledTimes(1)

    const fresh = mockDevice()
    const corrupted = arrayBuffer()
    const bytes = new Uint8Array(corrupted)
    bytes[100] = bytes[100]! ^ 1
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => corrupted })))
    await expect(SpanModel.create(fresh.device)).rejects.toThrow('checksum mismatch')
    expect(fresh.buffers).toHaveLength(0)

    const abortController = new AbortController()
    abortController.abort()
    await expect(SpanModel.create(fresh.device, 'f32', { signal: abortController.signal })).rejects.toBeInstanceOf(SpanAllocationError)

    // Scope pop rejection must still explicitly destroy the allocated weights buffer.
    const scopeReject = mockDevice()
    scopeReject.device.pushErrorScope = () => {}
    scopeReject.device.popErrorScope = async () => { throw new Error('popErrorScope rejected on lost device') }
    await expect(SpanModel.create(scopeReject.device)).rejects.toThrow('popErrorScope rejected')
    expect(scopeReject.buffers).toHaveLength(1)
    expect(scopeReject.buffers[0]!.destroy).toHaveBeenCalledTimes(1)

    // Synchronous writeBuffer failure while popErrorScope rejects must destroy weights and avoid unhandled rejections.
    const syncWriteFail = mockDevice()
    syncWriteFail.device.pushErrorScope = () => {}
    syncWriteFail.device.popErrorScope = () => Promise.reject(new Error('scope rejected after write error'))
    vi.mocked(syncWriteFail.device.queue.writeBuffer).mockImplementationOnce(() => { throw new Error('writeBuffer failed') })
    await expect(SpanModel.create(syncWriteFail.device)).rejects.toThrow('writeBuffer failed')
    expect(syncWriteFail.buffers).toHaveLength(1)
    expect(syncWriteFail.buffers[0]!.destroy).toHaveBeenCalledTimes(1)
  })
})
