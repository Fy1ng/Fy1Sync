import { AUDIO_RATE, transformWindow } from './audioMatch'
import { base64ToBytes, bytesToBase64 } from './peerFingerprintCodec'

const FFT_SIZE = 1024
const HOP = 320
const STEP_SECONDS = HOP / AUDIO_RATE
const MAX_SAMPLES = 65 * AUDIO_RATE
const MAX_FRAMES = Math.floor(MAX_SAMPLES / HOP)
const BLOCK_FRAMES = 25 // independent half-second intervals for time correspondences
const MIN_BLOCKS = 8
const MIN_OVERLAP = BLOCK_FRAMES * MIN_BLOCKS
const MAGIC = 0x31464150 // PAF1, little endian
const HEADER_BYTES = 14 // magic, media PTS of first feature, frame count
const BYTES_PER_FRAME = 8
const MAX_PAYLOAD = 4 * Math.ceil((HEADER_BYTES + BYTES_PER_FRAME * MAX_FRAMES) / 3)

// 33 logarithmic bands, from 156 Hz to 7.4 kHz. Adjacent band pairs encode
// 32 bits describing how their relative energies changed since the last hop.
const EDGES = Int32Array.from({ length: 34 }, (_, i) => Math.round(10 * (475 / 10) ** (i / 33)))

interface Fingerprint {
  start: number
  signs: Uint32Array
  masks: Uint32Array
}

function validTime(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= 1e9
}

function fingerprint(samples: Float32Array, start: number): Fingerprint | null {
  if (!validTime(start)) return null
  const skip = Math.max(0, samples.length - MAX_SAMPLES)
  const frames = Math.floor((samples.length - skip - FFT_SIZE) / HOP)
  if (frames < MIN_OVERLAP) return null
  const signs = new Uint32Array(frames), masks = new Uint32Array(frames)
  const real = new Float64Array(FFT_SIZE), imag = new Float64Array(FFT_SIZE)
  const energy = new Float64Array(33), previous = new Float64Array(33)
  let activeFrames = 0
  for (let t = 0; t <= frames; t++) {
    transformWindow(samples, skip + t * HOP, real, imag)
    let maxPower = 0
    for (let band = 0; band < energy.length; band++) {
      let power = 0
      for (let k = EDGES[band]!; k < EDGES[band + 1]!; k++) {
        power += real[k]! ** 2 + imag[k]! ** 2
      }
      energy[band] = power / (EDGES[band + 1]! - EDGES[band]!)
      maxPower = Math.max(maxPower, energy[band]!)
    }
    const floor = Math.max(1e-8, maxPower * 1e-5)
    for (let band = 0; band < energy.length; band++) energy[band] = Math.log(Math.max(floor, energy[band]!))
    if (t > 0 && maxPower > 1e-6) {
      let sign = 0, mask = 0
      for (let b = 0; b < 32; b++) {
        const gradient = (energy[b + 1]! - previous[b + 1]!) - (energy[b]! - previous[b]!)
        if (Math.abs(gradient) < 0.09) continue
        mask |= 1 << b
        if (gradient > 0) sign |= 1 << b
      }
      if (popcount(mask) >= 5) {
        signs[t - 1] = sign
        masks[t - 1] = mask
        activeFrames++
      }
    }
    previous.set(energy)
  }
  if (activeFrames < MIN_OVERLAP / 2) return null
  return { start: start + (skip + HOP + FFT_SIZE / 2) / AUDIO_RATE, signs, masks }
}

/** Only spectral change bits, reliability masks and media time leave the client. */
export function encodePeerAudioFingerprint(samples: Float32Array, start: number): string | null {
  const fp = fingerprint(samples, start)
  if (!fp) return null
  const bytes = new Uint8Array(HEADER_BYTES + fp.signs.length * BYTES_PER_FRAME)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, MAGIC, true)
  view.setFloat64(4, fp.start, true)
  view.setUint16(12, fp.signs.length, true)
  for (let i = 0; i < fp.signs.length; i++) {
    const offset = HEADER_BYTES + i * BYTES_PER_FRAME
    view.setUint32(offset, fp.signs[i]!, true)
    view.setUint32(offset + 4, fp.masks[i]!, true)
  }
  return bytesToBase64(bytes)
}

function decode(payload: string): Fingerprint | null {
  if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD) return null
  let bytes: Uint8Array
  try { bytes = base64ToBytes(payload) } catch { return null }
  const count = (bytes.byteLength - HEADER_BYTES) / BYTES_PER_FRAME
  if (!Number.isInteger(count) || count < MIN_OVERLAP || count > MAX_FRAMES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const start = view.getFloat64(4, true)
  if (view.getUint32(0, true) !== MAGIC || view.getUint16(12, true) !== count || !validTime(start)) return null
  const signs = new Uint32Array(count), masks = new Uint32Array(count)
  for (let i = 0; i < count; i++) {
    const offset = HEADER_BYTES + i * BYTES_PER_FRAME
    signs[i] = view.getUint32(offset, true)
    masks[i] = view.getUint32(offset + 4, true)
  }
  return { start, signs, masks }
}

function popcount(word: number): number {
  word -= (word >>> 1) & 0x55555555
  word = (word & 0x33333333) + ((word >>> 2) & 0x33333333)
  return Math.imul((word + (word >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

// A score of zero means chance agreement. Require enough comparable, changing
// bands so that silence or a single coincident transient cannot win a search.
function similarity(a: Fingerprint, b: Fingerprint, first: number, end: number, shift: number, stride: number): number {
  let bits = 0, errors = 0
  for (let i = first; i < end; i += stride) {
    const j = i + shift
    const mask = a.masks[i]! & b.masks[j]!
    bits += popcount(mask)
    errors += popcount((a.signs[i]! ^ b.signs[j]!) & mask)
  }
  return bits >= 5 * (end - first) / stride ? 1 - 2 * errors / bits : -1
}

/** a = local media PTS, b = remote media PTS for the same sound. */
export function matchPeerAudioFingerprint(samples: Float32Array, start: number, payload: string): { a: number; b: number }[] | null {
  const b = decode(payload)
  if (!b) return null
  const a = fingerprint(samples, start)
  if (!a) return null
  const firstShift = MIN_OVERLAP - a.signs.length, lastShift = b.signs.length - MIN_OVERLAP
  const scores = new Float64Array(lastShift - firstShift + 1)
  let winner = 0
  for (let shift = firstShift; shift <= lastShift; shift++) {
    const first = Math.max(0, -shift), end = Math.min(a.signs.length, b.signs.length - shift)
    const index = shift - firstShift
    scores[index] = similarity(a, b, first, end, shift, 2)
    if (scores[index]! > scores[winner]!) winner = index
  }
  const peak = scores[winner]!
  if (peak < 0.14) return null
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - winner) > 3 && scores[i]! > peak * 0.83) return null
  }

  const shift = firstShift + winner
  const first = Math.max(0, -shift), end = Math.min(a.signs.length, b.signs.length - shift)
  const pairs: { a: number; b: number }[] = []
  for (let i = first; i + BLOCK_FRAMES <= end; i += BLOCK_FRAMES) {
    let bestShift = shift, bestScore = -1
    for (let near = shift - 1; near <= shift + 1; near++) {
      if (i + near < 0 || i + near + BLOCK_FRAMES > b.signs.length) continue
      const score = similarity(a, b, i, i + BLOCK_FRAMES, near, 1)
      if (score > bestScore) { bestScore = score; bestShift = near }
    }
    if (bestScore >= 0.10) {
      const center = i + (BLOCK_FRAMES - 1) / 2
      pairs.push({ a: a.start + center * STEP_SECONDS, b: b.start + (center + bestShift) * STEP_SECONDS })
    }
  }
  return pairs.length >= MIN_BLOCKS ? pairs : null
}
