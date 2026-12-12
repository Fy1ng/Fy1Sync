import { encodePeerAudioFingerprint, matchPeerAudioFingerprint } from './peerAudioFingerprint'

export interface PeerAudioJob { samples: Float32Array; start: number; payload?: string }
export type PeerAudioResult = string | { a: number; b: number }[] | null

self.onmessage = ({ data }: MessageEvent<PeerAudioJob>) => {
  const result = data.payload === undefined
    ? encodePeerAudioFingerprint(data.samples, data.start)
    : matchPeerAudioFingerprint(data.samples, data.start, data.payload)
  self.postMessage(result)
}
