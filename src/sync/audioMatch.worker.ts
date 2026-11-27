import { matchAudio } from './audioMatch'

self.onmessage = ({ data }: MessageEvent<{ id: number; a: Float32Array; b: Float32Array }>) => {
  self.postMessage({ id: data.id, match: matchAudio(data.a, data.b) })
}
