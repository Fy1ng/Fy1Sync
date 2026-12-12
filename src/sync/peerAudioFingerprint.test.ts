import { describe, expect, it } from 'vitest'
import { AUDIO_RATE } from './audioMatch'
import { encodePeerAudioFingerprint, matchPeerAudioFingerprint } from './peerAudioFingerprint'

function noise(seconds: number, seed: number): Float32Array {
  return Float32Array.from({ length: seconds * AUDIO_RATE }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 31 - 1
  })
}

function commentary(game: Float32Array, seed: number): Float32Array {
  const voice = noise(game.length / AUDIO_RATE, seed)
  let smooth = 0
  return game.map((sample, i) => {
    smooth = 0.84 * smooth + 0.16 * voice[i]!
    const syllable = Math.max(0, Math.sin(i / 1250) + 0.1)
    return 0.23 * sample + 1.8 * smooth * syllable
  })
}

describe('cross-peer spectral audio calibration in media time', () => {
  const track = noise(19, 71)
  const official = track.subarray(0, 13 * AUDIO_RATE)
  const skip = 43613
  const caster = commentary(track.subarray(skip, skip + 12 * AUDIO_RATE), 278)

  it('identifies a unique shared sound across gain, commentary and unaligned sample grids in either direction', () => {
    for (const [a, aStart, b, bStart, diff] of [
      [official, 811, caster, 36, 811 - 36 + skip / AUDIO_RATE],
      [caster, 36, official, 811, 36 - 811 - skip / AUDIO_RATE],
    ] as const) {
      const payload = encodePeerAudioFingerprint(b, bStart)!
      const pairs = matchPeerAudioFingerprint(a, aStart, payload)!
      expect(pairs.length).toBeGreaterThanOrEqual(8)
      expect(pairs.at(-1)!.a - pairs[0]!.a).toBeGreaterThan(3)
      for (const point of pairs) expect(Math.abs(point.a - point.b - diff)).toBeLessThan(0.04)
    }
  })

  it('rejects silence, stationary tones, unrelated sound and ambiguous repeated sequences', () => {
    const silence = new Float32Array(12 * AUDIO_RATE)
    const tone = silence.map((_, i) => 0.4 * Math.sin(2 * Math.PI * 700 * i / AUDIO_RATE))
    const loop = silence.map((_, i) => official[i % AUDIO_RATE]!)
    expect(encodePeerAudioFingerprint(silence, 0)).toBeNull()
    expect(encodePeerAudioFingerprint(tone, 0)).toBeNull()
    expect(matchPeerAudioFingerprint(official, 123, encodePeerAudioFingerprint(noise(13, 891), 50)!)).toBeNull()
    expect(matchPeerAudioFingerprint(loop, 123, encodePeerAudioFingerprint(loop, 20)!)).toBeNull()
  })

  it('aligns an overlapping tail across a large difference in live head positions', () => {
    const stream = noise(100, 88412)
    const skip = Math.round(45.317 * AUDIO_RATE)
    const first = stream.subarray(0, 52 * AUDIO_RATE)
    const second = stream.subarray(skip, skip + 52 * AUDIO_RATE)
    const pairs = matchPeerAudioFingerprint(first, 400, encodePeerAudioFingerprint(second, 2100)!)
    expect(pairs!.length).toBeGreaterThanOrEqual(8)
    expect(Math.abs(pairs![0]!.a - pairs![0]!.b - (400 - 2100 + skip / AUDIO_RATE))).toBeLessThan(0.03)
    expect(matchPeerAudioFingerprint(first.subarray(0, 48 * AUDIO_RATE), 400, encodePeerAudioFingerprint(second, 2100)!)).toBeNull()
  })

  it('bounds wire data and rejects invalid timestamps and truncated or oversized payloads', () => {
    const full = noise(66, 102)
    const payload = encodePeerAudioFingerprint(full, 9)!
    expect(payload.length).toBeLessThan(36000)
    expect(encodePeerAudioFingerprint(official, Infinity)).toBeNull()
    const wire = Uint8Array.from(atob(payload), c => c.charCodeAt(0))
    new DataView(wire.buffer).setFloat64(4, NaN, true)
    for (const invalid of [btoa(String.fromCharCode(...wire)), payload.slice(0, -4), 'abc!', 'A'.repeat(36000)]) {
      expect(matchPeerAudioFingerprint(official, 22, invalid)).toBeNull()
    }
  })
})
