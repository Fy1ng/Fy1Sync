import { describe, expect, it } from 'vitest'
import { deflateRawSync } from 'node:zlib'
import { MAX_FINGERPRINT_BASE64_LENGTH } from '../../sync-relay/protocol'
import { fingerprint, HEIGHT, matchFrames, WIDTH, type HashFrame } from './frameHashCore.mjs'
import {
  bytesToBase64,
  decodePeerWindow,
  encodePeerWindow,
  packFingerprintFrames,
  unpackFingerprintFrames,
} from './peerFingerprintCodec'

function syntheticFrame(t: number, noise = 0): Uint8Array {
  const gray = new Uint8Array(WIDTH * HEIGHT)
  const cx = (WIDTH * 0.2) + ((t * 17) % (WIDTH * 0.6))
  const cy = (HEIGHT * 0.2) + ((t * 11) % (HEIGHT * 0.6))
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const wave = 110 + 50 * Math.sin(x * 0.12 + t * 1.9) + 45 * Math.cos(y * 0.16 - t * 1.3)
      const dx = x - cx
      const dy = y - cy
      const blob = dx * dx + dy * dy < 140 ? 60 : 0
      const jitter = noise
        ? (((x * 73856093 ^ y * 19349663 ^ Math.floor(t * 1000) * 83492791) & 255) - 128) * noise
        : 0
      gray[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(wave + blob + jitter)))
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
      // Verify forward compatibility with optional `luma` plane on FrameFingerprint.
      fpB.luma = new Float32Array(16)
      framesA.push({ pts: 100 + contentT, fp: fpA })
      framesB.push({ pts: 240 + contentT + 4.2, fp: fpB })
    }

    const encoded = await encodePeerWindow(framesB)
    expect(encoded.frameCount).toBe(50)
    expect(encoded.wireBytes).toBeGreaterThan(0)
    expect(encoded.payloadBase64.length).toBeLessThan(MAX_FINGERPRINT_BASE64_LENGTH)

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

  it('adaptively fits a 60s window inside the 220KB base64 limit and matches a peer lagging 42s behind', async () => {
    const hostFrames: HashFrame[] = []
    const laggedPeerFrames: HashFrame[] = []
    for (let k = 0; k < 300; k++) {
      const hostContentT = 100 + k * 0.2 // [100..160)
      hostFrames.push({ pts: 500 + hostContentT, fp: fingerprint(syntheticFrame(hostContentT, 0.12)) })
      const peerContentT = 58 + k * 0.2 // [58..118) -> 42s behind host, 18s overlap [100..118)
      laggedPeerFrames.push({ pts: 200 + peerContentT, fp: fingerprint(syntheticFrame(peerContentT, 0.12)) })
    }

    const encoded = await encodePeerWindow(hostFrames)
    expect(encoded.payloadBase64.length).toBeLessThanOrEqual(MAX_FINGERPRINT_BASE64_LENGTH)

    const decodedHost = await decodePeerWindow(encoded.encoding, encoded.payloadBase64)
    expect(decodedHost.length).toBeGreaterThanOrEqual(100)
    const span = decodedHost.at(-1)!.pts - decodedHost[0]!.pts
    expect(span).toBeGreaterThanOrEqual(55)

    const match = matchFrames(laggedPeerFrames, decodedHost, {
      stepTolerance: 0.25,
      maxDetail: 0.075,
      minSpan: 1.5,
      temporalStep: 3,
    })
    expect(match.status).toBe('ok')
    // Expected offset = ptsPeer - ptsHost = (200 + t) - (500 + t) = -300.0
    expect(Math.abs((match.offset ?? 0) - (-300))).toBeLessThan(0.05)
  })

  it('rejects non-finite, non-monotonic pts, trailing bytes, corrupted deflate streams, and zip bombs cleanly', async () => {
    const validFrames: HashFrame[] = [
      { pts: 10, fp: fingerprint(syntheticFrame(0)) },
      { pts: 10.2, fp: fingerprint(syntheticFrame(0.2)) },
    ]
    const packed = packFingerprintFrames(validFrames)

    // Corrupt frame 1 pts to NaN.
    const nanBytes = new Uint8Array(packed)
    new DataView(nanBytes.buffer).setFloat64(6, Number.NaN, true)
    expect(() => unpackFingerprintFrames(nanBytes)).toThrow(/timestamp/)

    // Corrupt frame 1 pts to Infinity.
    const infBytes = new Uint8Array(packed)
    new DataView(infBytes.buffer).setFloat64(6, Number.POSITIVE_INFINITY, true)
    expect(() => unpackFingerprintFrames(infBytes)).toThrow(/timestamp/)

    // Corrupt frame 2 pts to be <= frame 1 pts (non-monotonic).
    const nonMonoBytes = new Uint8Array(packed)
    const frame2Offset = 6 + 8 + 1 + 24 + 2304
    new DataView(nonMonoBytes.buffer).setFloat64(frame2Offset, 10, true)
    expect(() => unpackFingerprintFrames(nonMonoBytes)).toThrow(/timestamp/)

    // Trailing garbage bytes are rejected.
    const trailing = new Uint8Array(packed.length + 4)
    trailing.set(packed)
    expect(() => unpackFingerprintFrames(trailing)).toThrow(/trailing/)

    // Corrupt deflate bytes must reject cleanly without unhandled rejections.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const badDeflate = bytesToBase64(new Uint8Array([0xff, 0xfe, 0xfd, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]))
      await expect(decodePeerWindow('q8-64x36-deflate', badDeflate)).rejects.toThrow()

      // Deflate zip bomb expanding past 1.5MB safety ceiling must abort cleanly.
      const hugeZeros = new Uint8Array(2_000_000)
      const bomb = deflateRawSync(hugeZeros)
      await expect(decodePeerWindow('q8-64x36-deflate', bytesToBase64(bomb))).rejects.toThrow(/safety limit/)

      // Give microtasks a turn to ensure no stray unhandled rejection surfaces.
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
