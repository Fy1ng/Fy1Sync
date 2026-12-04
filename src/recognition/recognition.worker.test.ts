import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BASIC_CLOCK_PROFILE } from '../core/activeProfile'
import { createWorkerEngine } from './backend'
import { RecognitionClient, type WorkerLike } from './client'
import type { ConfiguredMessage, WorkerRequest, WorkerResponse } from './protocol'

const callLog: string[] = []
const initMock = vi.fn()
class MockBasicClockRecognizer {
  push = vi.fn((_rgba: Uint8Array, _w: number, _h: number, mediaTime: number) => {
    callLog.push(`push:${mediaTime}`)
    return JSON.stringify({ outcome: { status: 'failed', reason: 'blank-frame' } })
  })
  reset = vi.fn(() => {
    callLog.push('reset')
  })
  reset_timing = vi.fn(() => {
    callLog.push('reset_timing')
  })
  free = vi.fn()
  set_roi = vi.fn()
  set_search_roi = vi.fn()
  set_roi_preserving_layout = vi.fn()
}

vi.mock('../wasm/pkg/stream_syncer_wasm.js', () => ({
  default: (...args: unknown[]) => initMock(...args),
  BasicClockRecognizer: MockBasicClockRecognizer,
  tighten_camera: vi.fn(),
}))
vi.mock('../wasm/pkg/stream_syncer_wasm_bg.wasm?url', () => ({ default: 'mock-wasm-url' }))
vi.mock('./basicTemplates', () => ({
  createBasicClockTemplates: () => Object.fromEntries(
    [...'0123456789:'].map(char => [char, ['A'.repeat(256)]]),
  ),
}))

describe('recognition worker bounded WASM init retry via RecognitionClient', () => {
  beforeEach(() => {
    vi.resetModules()
    initMock.mockReset()
    callLog.length = 0
  })

  async function createClientHarness() {
    const { createRecognitionWorkerHandler } = await import('./recognition.worker')
    const { loadWasmEngine } = await import('../wasm/load')
    const createdWorkers: Array<{ terminated: boolean; pending: Promise<void>[] }> = []
    const configured: ConfiguredMessage[] = []
    const errors: string[] = []

    const client = new RecognitionClient({
      createWorker: (): WorkerLike => {
        const messageListeners = new Set<(event: MessageEvent<WorkerResponse>) => void>()
        const errorListeners = new Set<(event: Event) => void>()
        const record = { terminated: false, pending: [] as Promise<void>[] }
        createdWorkers.push(record)
        const handle = createRecognitionWorkerHandler(
          (response) => {
            if (record.terminated) return
            const event = { data: response } as MessageEvent<WorkerResponse>
            for (const listener of messageListeners) listener(event)
          },
          () => createWorkerEngine({ load: loadWasmEngine }),
        )
        return {
          postMessage: (request: WorkerRequest) => {
            record.pending.push(handle(request))
          },
          terminate: () => {
            record.terminated = true
          },
          addEventListener: (type: 'message' | 'error', listener: never) => {
            if (type === 'message') messageListeners.add(listener)
            else errorListeners.add(listener)
          },
          removeEventListener: (type: 'message' | 'error', listener: never) => {
            if (type === 'message') messageListeners.delete(listener)
            else errorListeners.delete(listener)
          },
        }
      },
      onConfigured: (msg) => configured.push(msg),
      onError: (msg) => errors.push(msg),
    })

    return { client, createdWorkers, configured, errors }
  }

  it('recovers from transient WASM init failure inside the first configure without destroying the worker', async () => {
    initMock
      .mockRejectedValueOnce(new Error('transient wasm fetch failure'))
      .mockResolvedValueOnce(undefined)
    const { client, createdWorkers, configured, errors } = await createClientHarness()

    client.configure({ ...BASIC_CLOCK_PROFILE })
    await Promise.all(createdWorkers[0]!.pending)

    expect(initMock).toHaveBeenCalledTimes(2)
    expect(createdWorkers).toHaveLength(1)
    expect(createdWorkers[0]!.terminated).toBe(false)
    expect(errors).toEqual([])
    expect(configured).toHaveLength(1)
    expect(configured[0]!.ready).toBe(true)
    client.dispose()
  })

  it('stops retrying at MAX_WASM_INIT_RETRIES and surfaces error via RecognitionClient', async () => {
    initMock.mockRejectedValue(new Error('persistent wasm load failure'))
    const { client, createdWorkers, configured, errors } = await createClientHarness()

    client.configure({ ...BASIC_CLOCK_PROFILE })
    await Promise.all(createdWorkers[0]!.pending)

    // 1 initial attempt + 2 retries = 3 total init calls.
    expect(initMock).toHaveBeenCalledTimes(3)
    expect(configured).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('persistent wasm load failure')
    expect(createdWorkers[0]!.terminated).toBe(true)
    client.dispose()
  })

  it('preserves strict FIFO ordering across queued configure, frame, cancel, and frame requests during init retry', async () => {
    let releaseFirstFailure!: () => void
    const firstAttempt = new Promise<void>((_, reject) => {
      releaseFirstFailure = () => reject(new Error('transient init blip'))
    })
    initMock
      .mockReturnValueOnce(firstAttempt)
      .mockResolvedValueOnce(undefined)

    const { createRecognitionWorkerHandler } = await import('./recognition.worker')
    const { loadWasmEngine } = await import('../wasm/load')
    const responses: WorkerResponse[] = []
    const handle = createRecognitionWorkerHandler(
      (response) => responses.push(response),
      () => createWorkerEngine({ load: loadWasmEngine }),
    )

    const p1 = handle({ type: 'configure', generation: 1, profile: { ...BASIC_CLOCK_PROFILE } })
    const p2 = handle({
      type: 'frame',
      generation: 1,
      role: 'official',
      frameIndex: 1,
      mediaTime: 10,
      wallTime: 1000,
      width: 4,
      height: 4,
      pixels: new ArrayBuffer(4 * 4 * 4),
      wantDebug: false,
    })
    const p3 = handle({ type: 'cancel', generation: 1, resetTiming: true })
    const p4 = handle({
      type: 'frame',
      generation: 1,
      role: 'official',
      frameIndex: 2,
      mediaTime: 20,
      wallTime: 2000,
      width: 4,
      height: 4,
      pixels: new ArrayBuffer(4 * 4 * 4),
      wantDebug: false,
    })

    releaseFirstFailure()
    await Promise.all([p1, p2, p3, p4])

    expect(initMock).toHaveBeenCalledTimes(2)
    expect(callLog).toEqual(['push:10', 'reset', 'push:20'])
    expect(responses.map((r) => (r.type === 'result' ? `result:${r.frameIndex}` : r.type))).toEqual([
      'configured',
      'result:1',
      'result:2',
    ])
  })
})
