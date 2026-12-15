import { describe, expect, it, vi } from 'vitest'
import type { GpuDevice, GpuEncoder } from './gpu'
import {
  discontinuity,
  SCENE_WGSL,
  TEMPORAL_RESIDENT_BYTES,
  TEMPORAL_WGSL,
  TemporalAbortedError,
  TemporalCleaner,
  temporalFitsDevice,
  temporalMemoryBytes,
} from './temporal'

describe('camera temporal history', () => {
  it('resets on backwards time and long frame gaps but not normal 30/60 fps or a repeated still', () => {
    expect(discontinuity(null, 30)).toBe(false)
    expect(discontinuity(30, 30)).toBe(false)
    expect(discontinuity(30, 30 + 1 / 60)).toBe(false)
    expect(discontinuity(30, 30 + 1 / 30)).toBe(false)
    expect(discontinuity(30, 29.99)).toBe(true)
    expect(discontinuity(30, 30.2)).toBe(true)
  })

  it('accounts for all 3 rgba16float textures in temporal VRAM budget and device limits', () => {
    expect(temporalMemoryBytes({ width: 3840, height: 2160 })).toBe(3840 * 2160 * 8 * 3)
    expect(temporalMemoryBytes({ width: 0, height: 100 })).toBe(Number.POSITIVE_INFINITY)
    expect(temporalFitsDevice({ width: 1920, height: 1080 })).toBe(true)
    expect(temporalFitsDevice({ width: 3840, height: 2160 }, undefined, 128 * 1024 * 1024)).toBe(false)
    expect(temporalFitsDevice({ width: 3840, height: 2160 }, { maxTextureDimension2D: 2048 })).toBe(false)
    expect(TEMPORAL_RESIDENT_BYTES).toBe(20)
  })

  it('advances ping-pong history, invalidates explicitly, releases working set, and reallocates only on crop dimensions', async () => {
    const buffers: { destroy: ReturnType<typeof vi.fn> }[] = []
    const textures: { createView: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }[] = []
    const writeBuffer = vi.fn()
    const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: vi.fn(), draw: vi.fn(), end: vi.fn() }
    const pipeline = { getBindGroupLayout: () => ({}) }
    const createBindGroup = vi.fn(() => ({}))
    const device = {
      createShaderModule: () => ({}), createComputePipelineAsync: async () => pipeline, createRenderPipelineAsync: async () => pipeline,
      createBindGroup, queue: { writeBuffer },
      createBuffer: () => { const buffer = { destroy: vi.fn() }; buffers.push(buffer); return buffer },
      createTexture: () => { const texture = { createView: vi.fn(() => ({})), destroy: vi.fn() }; textures.push(texture); return texture },
    } as unknown as GpuDevice
    const encoder = { beginComputePass: () => pass, beginRenderPass: () => pass, copyTextureToTexture: vi.fn() } as unknown as GpuEncoder
    const cleaner = await TemporalCleaner.create(device)
    cleaner.prepare({ width: 226, height: 128 })
    const currentCreateView = vi.fn(() => ({}))
    const current = { createView: currentCreateView, destroy: () => {} }
    const first = cleaner.encode(encoder, current)
    expect(writeBuffer.mock.calls.at(-1)![2]).toEqual(new Uint32Array([226, 128, 0, 0]))
    const second = cleaner.encode(encoder, current)
    expect(first).not.toBe(second)
    expect(writeBuffer.mock.calls.at(-1)![2]).toEqual(new Uint32Array([226, 128, 1, 0]))
    // Subsequent frames reuse cached views and bind groups instead of reallocating per frame.
    expect(currentCreateView).toHaveBeenCalledTimes(1)
    expect(createBindGroup).toHaveBeenCalledTimes(3)
    cleaner.prepare({ width: 226, height: 128 })
    expect(textures).toHaveLength(3)
    cleaner.invalidate()
    cleaner.encode(encoder, current)
    expect(writeBuffer.mock.calls.at(-1)![2][2]).toBe(0)
    expect(createBindGroup).toHaveBeenCalledTimes(3)
    cleaner.prepare({ width: 227, height: 128 })
    expect(textures).toHaveLength(6)
    expect(textures.slice(0, 3).every(texture => texture.destroy.mock.calls.length === 1)).toBe(true)
    cleaner.encode(encoder, current)
    expect(createBindGroup).toHaveBeenCalledTimes(6)
    cleaner.releaseWorkingSet()
    expect(textures.slice(3, 6).every(texture => texture.destroy.mock.calls.length === 1)).toBe(true)
    cleaner.dispose()
    expect(textures.every(texture => texture.destroy.mock.calls.length === 1)).toBe(true)
    expect(buffers.every(buffer => buffer.destroy.mock.calls.length === 1)).toBe(true)
  })

  it('skips buffer allocation when aborted during pipeline compilation and rolls back partial texture creation', async () => {
    const createBuffer = vi.fn(() => ({ destroy: vi.fn() }))
    let resolvePipeline!: (value: object) => void
    const pipelinePromise = new Promise<object>(resolve => { resolvePipeline = resolve })
    let aborted = false
    const device = {
      createShaderModule: () => ({}),
      createComputePipelineAsync: () => pipelinePromise,
      createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
      createBuffer,
      createTexture: vi.fn(),
    } as unknown as GpuDevice
    const creating = TemporalCleaner.create(device, { shouldAbort: () => aborted })
    aborted = true
    resolvePipeline({ getBindGroupLayout: () => ({}) })
    await expect(creating).rejects.toBeInstanceOf(TemporalAbortedError)
    expect(createBuffer).not.toHaveBeenCalled()

    const createdTextures: { destroy: ReturnType<typeof vi.fn> }[] = []
    let textureCalls = 0
    const failingDevice = {
      createShaderModule: () => ({}),
      createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
      createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
      createBuffer: () => ({ destroy: vi.fn() }),
      createTexture: () => {
        textureCalls++
        if (textureCalls === 2) throw new Error('OOM on second temporal texture')
        const texture = { createView: () => ({}), destroy: vi.fn() }
        createdTextures.push(texture)
        return texture
      },
    } as unknown as GpuDevice
    const cleaner = await TemporalCleaner.create(failingDevice)
    expect(() => cleaner.prepare({ width: 320, height: 180 })).toThrow('OOM on second temporal texture')
    expect(createdTextures).toHaveLength(1)
    expect(createdTextures[0]!.destroy).toHaveBeenCalledTimes(1)
    cleaner.dispose()
  })

  it('rejects crop scene cuts and neighborhood motion before history mixing, without block-grid filtering', () => {
    expect(SCENE_WGSL).toContain('state.valid == 0u')
    expect(SCENE_WGSL).toContain('sum / 576.0 > 0.16')
    expect(TEMPORAL_WGSL).toContain('if (reset != 0u) { return vec4f(c, 1.0); }')
    expect(TEMPORAL_WGSL).toContain('smoothstep(0.02, 0.09, motion)')
    expect(TEMPORAL_WGSL).toContain('max(lo, mean - 1.25 * sigma)')
    expect(TEMPORAL_WGSL).not.toMatch(/%\s*8|\/\s*8[.u]/)
  })
})
