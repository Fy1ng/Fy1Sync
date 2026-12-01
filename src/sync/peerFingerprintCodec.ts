/**
 * Compact wire codec for ~5fps 64x36 frame fingerprints produced by `frameHashCore.mjs`.
 *
 * Version 2 applies lossless inter-frame delta coding (mod-256 wrap-around) to the
 * quantized Int8 detail planes before deflate-raw compression, drastically shrinking
 * wire payloads on mostly-static broadcast HUDs/backgrounds with zero extra quantization
 * loss relative to Version 1.
 * Version 3 additionally carries a configurable quantization step in header byte 3 so
 * wide 45-60s windows stay safely within the relay's 256 KiB message cap.
 * All v1, v2, and v3 payloads are decoded and strictly validated.
 */

import { HEIGHT, WIDTH, type FrameFingerprint, type HashFrame } from './frameHashCore.mjs'
import { MAX_FINGERPRINT_BASE64_LENGTH, type PeerFingerprintEncoding } from '../../sync-relay/protocol'

const MAGIC_0 = 0x46 // 'F'
const MAGIC_1 = 0x50 // 'P'
const CODEC_VERSION_V1 = 1
const CODEC_VERSION_V2 = 2
const CODEC_VERSION_V3 = 3
const HASH_COUNT = 12
const DETAIL_LENGTH = (WIDTH * HEIGHT) / 4 // 64 * 36 = 2304
const VALID_BITMAP_BYTES = DETAIL_LENGTH / 8 // 288
const NULL_HASH_SENTINEL = 0xffff
const DEFAULT_QUANT_STEP = 2
const MAX_QUANT_STEP = 16
export const MAX_PEER_FINGERPRINT_FRAMES = 400
export const MAX_DECOMPRESSED_FINGERPRINT_BYTES = 1_500_000
const MAX_BASE64_INPUT_LENGTH = Math.ceil(MAX_DECOMPRESSED_FINGERPRINT_BYTES * 4 / 3) + 4
const MAX_ABS_PTS = 1e9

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

function downsampleFramesGapSafe(
  frames: readonly HashFrame[],
  targetIntervalSec = 0.36,
  maxGapSec = 0.45,
): HashFrame[] {
  if (frames.length <= 16) return [...frames]
  const kept: HashFrame[] = [frames[0]!]
  for (let i = 1; i < frames.length - 1; i++) {
    const cur = frames[i]!
    const prev = kept[kept.length - 1]!
    const next = frames[i + 1]!
    if (cur.pts - prev.pts >= targetIntervalSec || next.pts - prev.pts > maxGapSec) {
      kept.push(cur)
    }
  }
  const last = frames[frames.length - 1]!
  if (kept[kept.length - 1] !== last) kept.push(last)
  return kept
}

export function packFingerprintFrames(
  frames: readonly HashFrame[],
  options: { quantStep?: number } = {},
): Uint8Array {
  const quantStep = options.quantStep ?? DEFAULT_QUANT_STEP
  if (!Number.isInteger(quantStep) || quantStep < 1 || quantStep > MAX_QUANT_STEP) {
    throw new Error('invalid peer fingerprint quantization step')
  }
  const count = Math.min(frames.length, MAX_PEER_FINGERPRINT_FRAMES)
  let totalBytes = 6
  const hasMasks: boolean[] = []
  for (let i = 0; i < count; i++) {
    const frame = frames[i]!
    if (!Number.isFinite(frame.pts) || Math.abs(frame.pts) > MAX_ABS_PTS || (i > 0 && frame.pts <= frames[i - 1]!.pts)) {
      throw new Error('invalid peer fingerprint timestamp')
    }
    const valid = frame.fp.valid
    let masked = false
    for (let p = 0; p < valid.length; p++) {
      if (!valid[p]) { masked = true; break }
    }
    hasMasks.push(masked)
    totalBytes += 8 + 1 + HASH_COUNT * 2 + DETAIL_LENGTH + (masked ? VALID_BITMAP_BYTES : 0)
  }

  const buffer = new ArrayBuffer(totalBytes)
  const view = new DataView(buffer)
  const out = new Uint8Array(buffer)
  out[0] = MAGIC_0
  out[1] = MAGIC_1
  out[2] = quantStep === DEFAULT_QUANT_STEP ? CODEC_VERSION_V2 : CODEC_VERSION_V3
  out[3] = quantStep === DEFAULT_QUANT_STEP ? 0 : quantStep
  view.setUint16(4, count, true)

  const prevQuant = new Uint8Array(DETAIL_LENGTH)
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
      const curU8 = clampInt8((frame.fp.detail[p] ?? 0) / quantStep) & 0xff
      if (i === 0) {
        out[offset++] = curU8
      } else {
        // Exact invertible mod-256 delta: static pixels encode as 0 for high deflate compression.
        out[offset++] = (curU8 - prevQuant[p]!) & 0xff
      }
      prevQuant[p] = curU8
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
  if (bytes.byteLength > MAX_DECOMPRESSED_FINGERPRINT_BYTES) {
    throw new Error('peer fingerprint payload exceeds safety limit')
  }
  if (bytes.length < 6 || bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1) {
    throw new Error('invalid peer fingerprint payload header')
  }
  const version = bytes[2]!
  if (version !== CODEC_VERSION_V1 && version !== CODEC_VERSION_V2 && version !== CODEC_VERSION_V3) {
    throw new Error('unsupported peer fingerprint payload version')
  }
  const quantStep = version === CODEC_VERSION_V3 ? bytes[3]! : DEFAULT_QUANT_STEP
  if (version !== CODEC_VERSION_V3 && bytes[3] !== 0) {
    throw new Error('invalid peer fingerprint header flags')
  }
  if (quantStep < 1 || quantStep > MAX_QUANT_STEP) {
    throw new Error('invalid peer fingerprint quantization step')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(4, true)
  if (count > MAX_PEER_FINGERPRINT_FRAMES) throw new Error('peer fingerprint frame count exceeds limit')

  const frames: HashFrame[] = []
  const prevQuant = new Uint8Array(DETAIL_LENGTH)
  const useDelta = version === CODEC_VERSION_V2 || version === CODEC_VERSION_V3
  let prevPts = -Infinity
  let offset = 6
  for (let i = 0; i < count; i++) {
    if (offset + 9 + HASH_COUNT * 2 + DETAIL_LENGTH > bytes.length) {
      throw new Error('truncated peer fingerprint payload')
    }
    const pts = view.getFloat64(offset, true)
    offset += 8
    if (!Number.isFinite(pts) || Math.abs(pts) > MAX_ABS_PTS || (i > 0 && pts <= prevPts)) {
      throw new Error('invalid peer fingerprint timestamp')
    }
    prevPts = pts
    const masked = (bytes[offset++]! & 1) === 1
    const hashes: (number | null)[] = new Array(HASH_COUNT)
    for (let h = 0; h < HASH_COUNT; h++) {
      const raw = view.getUint16(offset, true)
      offset += 2
      hashes[h] = raw === NULL_HASH_SENTINEL ? null : (raw & 0x7fff)
    }
    const detail = new Float32Array(DETAIL_LENGTH)
    for (let p = 0; p < DETAIL_LENGTH; p++) {
      const encodedByte = bytes[offset++]!
      const curU8 = useDelta && i > 0
        ? (prevQuant[p]! + encodedByte) & 0xff
        : encodedByte
      prevQuant[p] = curU8
      const signed = curU8 >= 128 ? curU8 - 256 : curU8
      detail[p] = signed * quantStep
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
  if (offset !== bytes.length) {
    throw new Error('trailing bytes in peer fingerprint payload')
  }
  return frames
}

async function runTransformStream(
  stream: CompressionStream | DecompressionStream,
  input: Uint8Array,
  maxOutputBytes: number,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)

  // Attach a catch handler immediately so corrupt compressed inputs never leak unhandled rejections.
  const writeTask = (async () => {
    await writer.write(copy)
    await writer.close()
  })()
  writeTask.catch(() => {})

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxOutputBytes) {
          throw new Error('decompressed fingerprint exceeds safety limit')
        }
        chunks.push(value)
      }
    }
    await writeTask
  } catch (err) {
    await reader.cancel().catch(() => {})
    await writer.abort().catch(() => {})
    throw err instanceof Error ? err : new Error('fingerprint stream processing failed')
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
    try { writer.releaseLock() } catch { /* ignore */ }
  }

  const result = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) { result.set(chunk, pos); pos += chunk.byteLength }
  return result
}

async function compressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  try {
    return await runTransformStream(
      new CompressionStream('deflate-raw'),
      input,
      Math.max(input.byteLength + 64_000, MAX_DECOMPRESSED_FINGERPRINT_BYTES),
    )
  } catch {
    return null
  }
}

async function decompressDeflateRaw(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unavailable')
  }
  if (input.byteLength === 0 || input.byteLength > MAX_DECOMPRESSED_FINGERPRINT_BYTES) {
    throw new Error('compressed fingerprint exceeds safety limit')
  }
  return runTransformStream(
    new DecompressionStream('deflate-raw'),
    input,
    MAX_DECOMPRESSED_FINGERPRINT_BYTES,
  )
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
  if (typeof base64 !== 'string' || base64.length === 0 || base64.length > MAX_BASE64_INPUT_LENGTH) {
    throw new Error('invalid base64 fingerprint length')
  }
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('invalid base64 fingerprint characters')
  }
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function encodeSinglePass(frames: readonly HashFrame[], quantStep: number): Promise<EncodedPeerWindow> {
  const packed = packFingerprintFrames(frames, { quantStep })
  const compressed = await compressDeflateRaw(packed)
  const useCompressed = compressed !== null && compressed.byteLength < packed.byteLength
  const wire = useCompressed ? compressed : packed
  return {
    encoding: useCompressed ? 'q8-64x36-deflate' : 'raw-64x36',
    payloadBase64: bytesToBase64(wire),
    frameCount: Math.min(frames.length, MAX_PEER_FINGERPRINT_FRAMES),
    rawBytes: packed.byteLength,
    wireBytes: wire.byteLength,
  }
}

export async function encodePeerWindow(
  frames: readonly HashFrame[],
  options: { maxBase64Length?: number } = {},
): Promise<EncodedPeerWindow> {
  const maxBase64Length = options.maxBase64Length ?? MAX_FINGERPRINT_BASE64_LENGTH
  const bounded = frames.length > MAX_PEER_FINGERPRINT_FRAMES
    ? frames.slice(frames.length - MAX_PEER_FINGERPRINT_FRAMES)
    : frames

  // Tier 1: full cadence, lossless v2 quantStep=2.
  const t1 = await encodeSinglePass(bounded, 2)
  if (t1.payloadBase64.length <= maxBase64Length) return t1

  // Tier 2: full cadence, quantStep=4 (error <= 0.008, well inside 0.075 match tolerance).
  const t2 = await encodeSinglePass(bounded, 4)
  if (t2.payloadBase64.length <= maxBase64Length) return t2

  // Tier 3: gap-safe ~2.5fps cadence preserving full 45-60s span, quantStep=4.
  const decimated = downsampleFramesGapSafe(bounded, 0.36, 0.45)
  const t3 = await encodeSinglePass(decimated, 4)
  if (t3.payloadBase64.length <= maxBase64Length) return t3

  // Tier 4: gap-safe ~2.5fps cadence preserving full 45-60s span, quantStep=8 (error <= 0.015).
  let candidate = await encodeSinglePass(decimated, 8)
  if (candidate.payloadBase64.length <= maxBase64Length) return candidate

  // Last-resort fallback for extreme high-entropy noise: trim oldest frames while keeping >= 8 frames.
  let slice = decimated
  while (slice.length > 8 && candidate.payloadBase64.length > maxBase64Length) {
    const ratio = maxBase64Length / candidate.payloadBase64.length
    const nextLen = Math.max(8, Math.min(slice.length - 1, Math.floor(slice.length * ratio * 0.92)))
    slice = slice.slice(slice.length - nextLen)
    candidate = await encodeSinglePass(slice, 8)
  }
  return candidate
}

export async function decodePeerWindow(encoding: PeerFingerprintEncoding, payloadBase64: string): Promise<HashFrame[]> {
  if (encoding !== 'q8-64x36-deflate' && encoding !== 'raw-64x36') {
    throw new Error('unsupported peer fingerprint encoding')
  }
  const wire = base64ToBytes(payloadBase64)
  if (wire.byteLength > MAX_DECOMPRESSED_FINGERPRINT_BYTES) {
    throw new Error('peer fingerprint payload exceeds safety limit')
  }
  const packed = encoding === 'q8-64x36-deflate' ? await decompressDeflateRaw(wire) : wire
  return unpackFingerprintFrames(packed)
}
