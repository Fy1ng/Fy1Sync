import { describe, expect, it, vi } from 'vitest'
import { AUDIO_BIN_HZ, AUDIO_RATE, blockSpectrumDbfs, matchAudio, SPECTRUM_FLOOR_DBFS, type LagCurve } from './audioMatch'

vi.mock('../core/buildMode', () => ({ DEBUG_BUILD: true }))

function noise(seconds: number, seed: number): Float32Array {
  return Float32Array.from({ length: seconds * AUDIO_RATE }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 31 - 1
  })
}

describe('monitor spectrum on the matching clock', () => {
  it('places two tones at their actual frequencies and preserves their independent levels', () => {
    const samples = Float32Array.from({ length: 4096 }, (_, i) =>
      0.5 * Math.sin(2 * Math.PI * 1000 * i / AUDIO_RATE) + 0.125 * Math.sin(2 * Math.PI * 2000 * i / AUDIO_RATE))
    const levels = blockSpectrumDbfs(samples)
    expect(levels.indexOf(Math.max(...levels)) * AUDIO_BIN_HZ).toBe(1000)
    expect(levels[1000 / AUDIO_BIN_HZ]).toBeCloseTo(-6.02, 2)
    expect(levels[2000 / AUDIO_BIN_HZ]).toBeCloseTo(-18.06, 2)
  })
  it('uses single-sided scaling at DC and Nyquist and a finite floor for silence', () => {
    const samples = Float32Array.from({ length: 4096 }, (_, i) => 0.25 + (i % 2 ? -0.5 : 0.5))
    const levels = blockSpectrumDbfs(samples)
    expect(levels[0]).toBeCloseTo(-12.04, 2)
    expect(levels.at(-1)).toBeCloseTo(-6.02, 2)
    expect((levels.length - 1) * AUDIO_BIN_HZ).toBe(AUDIO_RATE / 2)
    expect(blockSpectrumDbfs(new Float32Array(4096)).every(db => db === SPECTRUM_FLOOR_DBFS)).toBe(true)
  })
})

describe('audio delay on the presentation clock', () => {
  const input = noise(14, 5), count = AUDIO_RATE * 10, shift = 21733
  it('measures either lead despite an independent voice-over and gain change', () => {
    const extra = noise(10, 817)
    const a = input.subarray(shift, shift + count)
    const b = extra.map((v, i) => v * 0.6 + input[i]! * 0.25)
    for (const [x, y, sign] of [[a, b, 1], [b, a, -1]] as const) {
      const curves: LagCurve[] = []
      const match = matchAudio(x, y, curve => curves.push(curve))
      expect(match.ok && match.lag).toBeCloseTo(sign * shift / AUDIO_RATE, 3)
      const curve = curves[0]!
      expect(curve.points.length).toBeLessThanOrEqual(200)
      expect(Math.abs(curve.peakLag - sign * shift / AUDIO_RATE)).toBeLessThan(0.02)
      expect(curve.points).toContainEqual({ lag: curve.peakLag, strength: 1 })
      expect(curve.runnerStrength).toBeCloseTo(1 / curve.peakRatio)
    }
  })
  it('accepts fresh aligned evidence and rejects silence, repetition and unrelated audio', () => {
    const a = input.subarray(0, count)
    const loop = Float32Array.from({ length: count }, (_, i) => a[i % AUDIO_RATE]!)
    const match = matchAudio(a, a)
    expect(match.ok && match.lag).toBe(0)
    for (const [x, y] of [[a, new Float32Array(count)], [loop, loop], [a, noise(10, 558)]] as const) {
      expect(matchAudio(x, y).ok).toBe(false)
    }
  })
})
