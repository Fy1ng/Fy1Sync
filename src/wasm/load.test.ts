import { beforeEach, describe, expect, it, vi } from 'vitest'

const initMock = vi.fn()
const tightenCameraMock = vi.fn()
class MockBasicClockRecognizer {
  push = vi.fn()
  reset = vi.fn()
  reset_timing = vi.fn()
  free = vi.fn()
  set_roi = vi.fn()
  set_search_roi = vi.fn()
  set_roi_preserving_layout = vi.fn()
}

vi.mock('./pkg/stream_syncer_wasm.js', () => ({
  default: (...args: unknown[]) => initMock(...args),
  BasicClockRecognizer: MockBasicClockRecognizer,
  tighten_camera: tightenCameraMock,
}))
vi.mock('./pkg/stream_syncer_wasm_bg.wasm?url', () => ({ default: 'mock-wasm-url' }))

describe('WASM singleton initialization', () => {
  beforeEach(() => {
    vi.resetModules()
    initMock.mockReset()
    tightenCameraMock.mockReset()
  })

  it('shares one initialization promise across concurrent engine and camera loads', async () => {
    let resolveInit!: () => void
    initMock.mockImplementation(() => new Promise<void>((resolve) => { resolveInit = resolve }))
    const { loadWasmEngine, loadCameraTighten } = await import('./load')

    const engineA = loadWasmEngine()
    const engineB = loadWasmEngine()
    const camera = loadCameraTighten()
    await Promise.resolve()
    expect(initMock).toHaveBeenCalledTimes(1)

    resolveInit()
    const [a, b, fn] = await Promise.all([engineA, engineB, camera])
    expect(typeof a.createBasicClockRecognizer).toBe('function')
    expect(typeof b.createBasicClockRecognizer).toBe('function')
    expect(fn).toBe(tightenCameraMock)
    expect(initMock).toHaveBeenCalledTimes(1)
  })

  it('clears the cached initialization promise after a transient failure so callers can retry', async () => {
    initMock
      .mockRejectedValueOnce(new Error('transient fetch error'))
      .mockResolvedValueOnce(undefined)
    const { loadWasmEngine, loadCameraTighten } = await import('./load')

    await expect(loadCameraTighten()).rejects.toThrow('transient fetch error')
    expect(initMock).toHaveBeenCalledTimes(1)

    const [engine, fn] = await Promise.all([loadWasmEngine(), loadCameraTighten()])
    expect(typeof engine.createBasicClockRecognizer).toBe('function')
    expect(fn).toBe(tightenCameraMock)
    expect(initMock).toHaveBeenCalledTimes(2)
  })

  it('clears cache after concurrent failures and supports retry for both callers', async () => {
    let rejectInit!: (reason?: unknown) => void
    initMock
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectInit = reject }))
      .mockResolvedValueOnce(undefined)
    const { loadWasmEngine, loadCameraTighten } = await import('./load')

    const p1 = loadWasmEngine()
    const p2 = loadCameraTighten()
    await Promise.resolve()
    expect(initMock).toHaveBeenCalledTimes(1)

    rejectInit(new Error('network offline'))
    await expect(p1).rejects.toThrow('network offline')
    await expect(p2).rejects.toThrow('network offline')

    const [engine, fn] = await Promise.all([loadWasmEngine(), loadCameraTighten()])
    expect(typeof engine.createBasicClockRecognizer).toBe('function')
    expect(fn).toBe(tightenCameraMock)
    expect(initMock).toHaveBeenCalledTimes(2)
  })
})
