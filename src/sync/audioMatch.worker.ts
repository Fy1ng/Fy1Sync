import { matchAudio, type LagCurve } from './audioMatch'
import { DEBUG_BUILD } from '../core/buildMode'

self.onmessage = ({ data }: MessageEvent<{ id: number; a: Float32Array; b: Float32Array }>) => {
  let curve: LagCurve | null = null
  const onCurve = DEBUG_BUILD ? (value: LagCurve) => { curve = value } : undefined
  const match = matchAudio(data.a, data.b, onCurve)
  self.postMessage(DEBUG_BUILD ? { id: data.id, match, curve } : { id: data.id, match })
}
