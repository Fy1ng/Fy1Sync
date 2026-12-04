/// <reference lib="webworker" />
/** Initialization is shared and requests retain their generation and FIFO order. */
import { createWorkerEngine, type WorkerEngine } from './backend'
import type { WorkerRequest, WorkerResponse } from './protocol'

export const MAX_WASM_INIT_RETRIES = 2

export function createRecognitionWorkerHandler(
  postMessage: (response: WorkerResponse) => void,
  initEngine: () => Promise<WorkerEngine> = () => createWorkerEngine({
    report: (backend, reason) => console.info('[识别 Worker] 后端:', backend, reason ?? ''),
  }),
  maxRetries = MAX_WASM_INIT_RETRIES,
): (request: WorkerRequest) => Promise<void> {
  let engine: WorkerEngine | null = null
  let queue = Promise.resolve()

  async function resolveEngine(): Promise<WorkerEngine> {
    if (engine) return engine
    let resolved: WorkerEngine | null = null
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      resolved = await initEngine()
      if (resolved.backend === 'wasm') break
    }
    engine = resolved!
    return engine
  }

  return (request: WorkerRequest) => {
    queue = queue.then(async () => {
      const response = (await resolveEngine()).handle(request)
      if (response) postMessage(response)
    }).catch((error: unknown) => {
      postMessage({
        type: 'error',
        generation: request.generation,
        message: error instanceof Error ? error.message : String(error),
      })
    })
    return queue
  }
}

if (
  typeof self !== 'undefined'
  && typeof self.addEventListener === 'function'
  && typeof self.postMessage === 'function'
) {
  const handle = createRecognitionWorkerHandler((response) => self.postMessage(response))
  self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
    void handle(event.data)
  })
}
