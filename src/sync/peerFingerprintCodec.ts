/**
 * Compact wire codec for ~5fps 64x36 frame fingerprints produced by `frameHashCore.mjs`.
 *
 * Preserves exact 64x36 geometry and 12x15-bit pHash blocks so existing `matchFrames`
 * thresholds remain valid without recalibrating spatial dimensions.
 * Detail residuals (range [-255, 255]) are quantized at 2-level step into signed Int8
 * (max quantization error <= 1/255 ≈ 0.0039, well below `maxDetail = 0.075`).
 */

import { HEIGHT, WIDTH, type FrameFingerprint, type HashFrame } from './frameHashCore.mjs'
import type { PeerFingerprintEncoding } from '../../sync-relay/protocol'

const MAGIC_0 = 0x46 // 'F'
const MAGIC_1 = 0x50 // 'P'
const CODEC_VERSION = 1
const HASH_COUNT = 12
const DETAIL_LENGTH = (WIDTH * HEIGHT) / 4 // 64 * 36 = 2304
const VALID_BITMAP_BYTES = DETAIL_LENGTH / 8 // 288
const NULL_HASH_SENTINEL = 0xffff
const QUANT_STEP = 2

export interface EncodedPeerWindow {
  encoding: PeerFingerprintEncoding
  payloadBase64: string
  frameCount: number
  rawBytes: number
  wireBytes: number
}

function clampInt8(value: number): number {
  return Math.max(-128, Math.min(127, Math.round(value)))
}

export function packFingerprintFrames(frames: readonly HashFrame[]): Uint8Array {
  const count = Math.min(frames.length, 400)
  let totalBytes = 4 // magic(2) + version(1) + flags(1) + frameCount(2) -> 6 bytes header
  totalBytes = 6
  const hasMasks: boolean[] = []
  for (let i = 0; i < count; i++) {
    const valid = frames[i]!.fp.valid
    let masked = false
    for (let p = 0; p < valid.length; p++) {
      if (!valid[p]) { masked = true; break }
    }
    hasMasks.push(masked)
    // pts(8) + flags(1) + hashes(12*2=24) + detail(2304) + optional valid bitmap(288)
    totalBytes += 8 + 1 + HASH_COUNT * 2 + DETAIL_LENGTH + (masked ? VALID_BITMAP_BYTES : 0)
  }

  const buffer = new ArrayBuffer(totalBytes)
  const view = new DataView(buffer)
  const out = new Uint8Array(buffer)
  out[0] = MAGIC_0
  out[1] = MAGIC_1
  out[2] = CODEC_VERSION
  out[3] = 0
  view.setUint16(4, count, true)

  let offset = 6
  for (let i = 0; i < count; i++) {
    const frame = frames[i]!
    const masked = hasMasks[i]!
    view.setFloat64(offset, frame.pts, true)
    offset += 8
    out[offset++] = masked ? 1 : 0
    for (let h = 0; h < HASH_COUNT; h++) {
      const value = frame.fp.hashes[h]
      view.setUint16(offset, value === null || value === undefined ? NULL_HASH_SENTINEL : (value & 0x7fff), true)
      offset += 2
    }
    for (let p = 0; p < DETAIL_LENGTH; p++) {
      const q = clampInt8((frame.fp.detail[p] ?? 0) / QUANT_STEP)
      out[offset++] = q & 0xff
    }
    if (masked) {
      for (let byteIdx = 0; byteIdx < VALID_BITMAP_BYTES; byteIdx++) {
        let bits = 0
        for (let bit = 0; bit < 8; bit++) {
          if (frame.fp.valid[byteIdx * 8 + bit]) bits |= 1 << bit
        }
        out[offset++] = bits
      }
    }
  }
  return out
}

export function unpackFingerprintFrames(bytes: Uint8Array): HashFrame[] {
  if (bytes.length < 6 || bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1 || bytes[2] !== CODEC_VERSION) {
    throw new Error('invalid peer fingerprint payload header')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(4, true)
  if (count > 400) throw new Error('peer fingerprint frame count exceeds limit')

  const frames: HashFrame[] = []
  let offset = 6
  for (let i = 0; i < count; i++) {
    if (offset + 9 + HASH_COUNT * 2 + DETAIL_LENGTH > bytes.length) {
      throw new Error('truncated peer fingerprint payload')
    }
    const pts = view.getFloat64(offset, true)
    offset += 8
    const masked = (bytes[offset++]! & 1) === 1
    const hashes: (number | null)[] = new Array(HASH_COUNT)
    for (let h = 0; h < HASH_COUNT; h++) {
      const raw = view.getUint16(offset, true)
      offset += 2
      hashes[h] = raw === NULL_HASH_SENTINEL ? null : raw
    }
    const detail = new Float32Array(DETAIL_LENGTH)
    for (let p = 0; p < DETAIL_LENGTH; p++) {
      const u = bytes[offset++]!
      const signed = u >= 128 ? u - 256 : u
      detail[p] = signed * QUANT_STEP
    }
    const valid = new Uint8Array(DETAIL_LENGTH)
    if (masked) {
      if (offset + VALID_BITMAP_BYTES > bytes.length) throw new Error('truncated peer fingerprint mask')
      for (let byteIdx = 0; byteIdx < VALID_BITMAP_BYTES; byteIdx++) {
        const bits = bytes[offset++]!
        for (let bit = 0; bit < 8; bit++) {
          valid[byteIdx * 8 + bit] = (bits & (1 << bit)) ? 1 : 0
        }
      }
    } else {
      valid.fill(1)
    }
    const fp: FrameFingerprint = { hashes, detail, valid }
    frames.push({ pts, fp })
  }
  return frames
}

async function compressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  try {
    const stream = new CompressionStream('deflate-raw')
    const writer = stream.writable.getWriter()
    const copy = new Uint8Array(input.byteLength)
    copy.set(input)
    void writer.write(copy)
    void writer.close()
    const reader = stream.readable.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) { chunks.push(value); total += value.byteLength }
    }
    const result = new Uint8Array(total)
    let pos = 0
    for (const chunk of chunks) { result.set(chunk, pos); pos += chunk.byteLength }
    return result
  } catch {
    return null
  }
}

async function decompressDeflateRaw(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unavailable')
  }
  const stream = new DecompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)
  void writer.write(copy)
  void writer.close()
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const maxBytes = 1_500_000
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    if (value) {
      total += value.byteLength
      if (total > maxBytes) throw new Error('decompressed fingerprint exceeds safety limit')
      chunks.push(value)
    }
  }
  const result = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) { result.set(chunk, pos); pos += chunk.byteLength }
  return result
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)))
  }
  return btoa(binary)
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export async function encodePeerWindow(frames: readonly HashFrame[]): Promise<EncodedPeerWindow> {
  const packed = packFingerprintFrames(frames)
  const compressed = await compressDeflateRaw(packed)
  const useCompressed = compressed !== null && compressed.byteLength < packed.byteLength
  const wire = useCompressed ? compressed : packed
  return {
    encoding: useCompressed ? 'q8-64x36-deflate' : 'raw-64x36',
    payloadBase64: bytesToBase64(wire),
    frameCount: Math.min(frames.length, 400),
    rawBytes: packed.byteLength,
    wireBytes: wire.byteLength,
  }
}

export async function decodePeerWindow(encoding: PeerFingerprintEncoding, payloadBase64: string): Promise<HashFrame[]> {
  const wire = base64ToBytes(payloadBase64)
  const packed = encoding === 'q8-64x36-deflate' ? await decompressDeflateRaw(wire) : wire
  return unpackFingerprintFrames(packed)
}
