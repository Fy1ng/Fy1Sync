import init, { BasicClockRecognizer, tighten_camera } from './pkg/stream_syncer_wasm.js'
import wasmUrl from './pkg/stream_syncer_wasm_bg.wasm?url'
import type { WasmEngine } from '../recognition/backend'

let initPromise: Promise<unknown> | null = null

function ensureWasmInitialized(): Promise<unknown> {
  if (!initPromise) {
    const pending = Promise.resolve()
      .then(() => init({ module_or_path: wasmUrl }))
      .catch((error) => {
        if (initPromise === pending) initPromise = null
        throw error
      })
    initPromise = pending
  }
  return initPromise
}

export async function loadWasmEngine(): Promise<WasmEngine> {
  await ensureWasmInitialized()
  return {
    createBasicClockRecognizer: (templates) => {
      const basic = new BasicClockRecognizer(templates)
      return {
        push: (...args) => basic.push(...args),
        reset: () => basic.reset(),
        resetTiming: () => basic.reset_timing(),
        free: () => basic.free(),
        setRoi: roi => basic.set_roi(roi),
        setSearchRoi: roi => basic.set_search_roi(roi),
        setRoiPreservingCache: roi => basic.set_roi_preserving_layout(roi),
      }
    },
  }
}

/** Camera workers load the matching RGBA detector and WASM from the same frontend bundle. */
export async function loadCameraTighten(): Promise<(frames: Uint8Array, width: number, height: number, rough: string) => string> {
  await ensureWasmInitialized()
  return tighten_camera
}
