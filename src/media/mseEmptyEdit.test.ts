import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.resetModules()
})

function probeHarness(outcome: number | 'error' | 'timeout') {
  const append = vi.fn()
  class Probe extends EventTarget {
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event('sourceopen')))
    }
    addSourceBuffer() {
      const buffer = new EventTarget()
      return Object.assign(buffer, {
        buffered: { length: 1, start: () => outcome },
        appendBuffer: (bytes: Uint8Array) => {
          append(bytes.length)
          if (outcome === 'timeout') return
          queueMicrotask(() => buffer.dispatchEvent(new Event(outcome === 'error' ? 'error' : 'updateend')))
        },
      })
    }
  }
  vi.stubGlobal('MediaSource', Probe)
  const release = vi.fn()
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:edit-probe'
    static override revokeObjectURL = release
  })
  const detach = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  return { append, release, detach }
}

it.each([[0, false], [3.978, true]] as const)('detects a buffered start of %f and shares the result', async (start, applies) => {
  const { append, release, detach } = probeHarness(start)
  const { mseAppliesEmptyEdit } = await import('./mseEmptyEdit')
  expect(append).not.toHaveBeenCalled()
  const first = mseAppliesEmptyEdit()
  expect(mseAppliesEmptyEdit()).toBe(first)
  await expect(first).resolves.toBe(applies)
  expect(append).toHaveBeenCalledTimes(1)
  expect(append.mock.calls[0]![0]).toBeGreaterThan(100)
  expect(release).toHaveBeenCalledExactlyOnceWith('blob:edit-probe')
  expect(detach).toHaveBeenCalledTimes(1)
})

it.each(['error', 'timeout'] as const)('releases the temporary media resource on %s', async outcome => {
  vi.useFakeTimers()
  const { release, detach } = probeHarness(outcome)
  const { mseAppliesEmptyEdit } = await import('./mseEmptyEdit')
  const result = expect(mseAppliesEmptyEdit()).rejects.toThrow('MSE')
  await vi.advanceTimersByTimeAsync(3001)
  await result
  expect(release).toHaveBeenCalledTimes(1)
  expect(detach).toHaveBeenCalledTimes(1)
})
