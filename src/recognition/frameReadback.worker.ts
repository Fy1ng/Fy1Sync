/// <reference lib="webworker" />
import { FrameReadback, type ReadbackWorkerMessage } from './frameReadback'

const readback = new FrameReadback()
let cancelledUpToId = 0
self.addEventListener('message', (event: MessageEvent<ReadbackWorkerMessage>) => {
  const data = event.data
  if ('type' in data) {
    if (data.type === 'cancel') cancelledUpToId = Math.max(cancelledUpToId, data.upToId)
    return
  }
  if (data.id <= cancelledUpToId) {
    data.source.close()
    return
  }
  const result = readback.read(data)
  self.postMessage(result, result.ok ? [result.pixels.buffer] : [])
})
