import { describe, expect, it } from 'vitest'
import { fingerprint, HEIGHT, matchFrames, WIDTH, type HashFrame } from './frameHashCore.mjs'
import { decodePeerWindow, encodePeerWindow } from './peerFingerprintCodec'

function syntheticFrame(t: number): Uint8Array {
  const gray = new Uint8Array(WIDTH * HEIGHT)
  const cx = (WIDTH * 0.2) + ((t * 17) % (WIDTH * 0.6))
  const cy = (HEIGHT * 0.2) + ((t * 11) % (HEIGHT * 0.6))
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const wave = 110 + 50 * Math.sin(x * 0.12 + t * 1.9) + 45 * Math.cos(y * 0.16 - t * 1.3)
      const dx = x - cx
      const dy = y - cy
      const blob = dx * dx + dy * dy < 140 ? 60 : 0
      gray[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(wave + blob)))
    }
  }
  return gray
}

describe('peerFingerprintCodec', () => {
  it('round-trips ~5fps 64x36 frames and matches cleanly under existing frameHashCore thresholds', async () => {
    const framesA: HashFrame[] = []
    const framesB: HashFrame[] = []
    // 10s @ 5fps with a known 4.2s media-time offset between peers A and B.
    for (let k = 0; k < 50; k++) {
      const contentT = k * 0.2
      const fpA = fingerprint(syntheticFrame(contentT))
      const fpB = fingerprint(syntheticFrame(contentT), [{ x: 0, y: 0.75, width: 0.2, height: 0.25 }])
      framesA.push({ pts: 100 + contentT, fp: fpA })
      framesB.push({ pts: 240 + contentT + 4.2, fp: fpB })
    }

    const encoded = await encodePeerWindow(framesB)
    expect(encoded.frameCount).toBe(50)
    expect(encoded.wireBytes).toBeGreaterThan(0)
    expect(encoded.payloadBase64.length).toBeLessThan(220_000)

    const decodedB = await decodePeerWindow(encoded.encoding, encoded.payloadBase64)
    expect(decodedB).toHaveLength(50)

    // Use the exact coarse history parameters from frameHash.worker.ts.
    const match = matchFrames(framesA, decodedB, {
      stepTolerance: 0.25,
      maxDetail: 0.075,
      minSpan: 1.5,
      temporalStep: 3,
    })
    expect(match.status).toBe('ok')
    // Expected offset = ptsA - ptsB = 100 - 244.2 = -144.2
    expect(Math.abs((match.offset ?? 0) - (-144.2))).toBeLessThan(0.05)
  })
})
