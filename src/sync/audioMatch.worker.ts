import { matchAudio, type LagCurve } from './audioMatch'

self.onmessage = ({ data }: MessageEvent<{ id: number; a: Float32Array; b: Float32Array }>) => {
  let curve: LagCurve | null = null
  const match = matchAudio(data.a, data.b, value => { curve = value })
  self.postMessage({ id: data.id, match, curve })
}
