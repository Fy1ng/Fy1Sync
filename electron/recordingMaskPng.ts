/**
 * Minimal, dependency-free PNG generator for FFmpeg camera overlay compositing:
 * 1. Grayscale 8-bit rounded-rectangle alpha mask (`alphamerge`).
 * 2. RGBA 8-bit antialiased translucent rounded border stroke (`overlay`).
 *
 * Uses 4x4 subpixel signed-distance supersampling so corners and strokes match
 * the renderer preview cleanly without needing slow per-frame FFmpeg `geq` math.
 */

import { deflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const payload = Buffer.concat([typeBytes, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(payload), 0)
  return Buffer.concat([len, payload, crc])
}

function encodePng(width: number, height: number, colorType: 0 | 6, rawRows: Buffer): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = colorType // 0 = grayscale, 6 = RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const idat = deflateSync(rawRows, { level: 6 })
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Signed distance to an axis-aligned rounded box centered at (cx, cy) with half-extents (hx, hy). */
function roundedBoxSdf(px: number, py: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(px - cx) - (hx - r)
  const qy = Math.abs(py - cy) - (hy - r)
  const outX = Math.max(qx, 0)
  const outY = Math.max(qy, 0)
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - r
}

const SUBPIXEL_OFFSETS = [0.125, 0.375, 0.625, 0.875] as const

/**
 * Generate an 8-bit grayscale PNG (`colorType=0`) whose pixel values [0..255] act as the
 * alpha plane for FFmpeg `alphamerge`.
 */
export function generateRoundedMaskPng(width: number, height: number, radiusPx: number): Buffer {
  const w = Math.max(2, Math.floor(width))
  const h = Math.max(2, Math.floor(height))
  const r = Math.max(0, Math.min(Math.floor(radiusPx), Math.floor(Math.min(w, h) / 2)))
  const stride = 1 + w
  const rows = Buffer.alloc(stride * h)
  const cx = w / 2
  const cy = h / 2
  const hx = w / 2
  const hy = h / 2

  for (let y = 0; y < h; y++) {
    const rowStart = y * stride
    rows[rowStart] = 0 // filter type: None
    const inCornerBandY = r > 0 && (y < r + 1 || y >= h - r - 1)
    for (let x = 0; x < w; x++) {
      if (!inCornerBandY || (x >= r + 1 && x < w - r - 1)) {
        rows[rowStart + 1 + x] = 255
        continue
      }
      let covered = 0
      for (const oy of SUBPIXEL_OFFSETS) {
        const sy = y + oy
        for (const ox of SUBPIXEL_OFFSETS) {
          if (roundedBoxSdf(x + ox, sy, cx, cy, hx, hy, r) <= 0) covered++
        }
      }
      rows[rowStart + 1 + x] = Math.round((covered / 16) * 255)
    }
  }
  return encodePng(w, h, 0, rows)
}

/**
 * Generate an 8-bit RGBA PNG (`colorType=6`) containing a crisp antialiased translucent white
 * rounded border matching the live camera overlay stroke (`rgba(255, 255, 255, 0.28)`).
 */
export function generateRoundedBorderPng(
  width: number,
  height: number,
  radiusPx: number,
  borderPx: number,
  alphaByte = 72,
): Buffer {
  const w = Math.max(2, Math.floor(width))
  const h = Math.max(2, Math.floor(height))
  const r = Math.max(0, Math.min(Math.floor(radiusPx), Math.floor(Math.min(w, h) / 2)))
  const border = Math.max(1, Math.min(Math.floor(borderPx), Math.floor(Math.min(w, h) / 4)))
  const stride = 1 + w * 4
  const rows = Buffer.alloc(stride * h)
  const cx = w / 2
  const cy = h / 2
  const hx = w / 2
  const hy = h / 2
  const innerMargin = Math.max(r, border) + 2

  for (let y = 0; y < h; y++) {
    const rowStart = y * stride
    rows[rowStart] = 0
    const nearEdgeY = y < innerMargin || y >= h - innerMargin
    for (let x = 0; x < w; x++) {
      if (!nearEdgeY && x >= innerMargin && x < w - innerMargin) {
        continue
      }
      let covered = 0
      for (const oy of SUBPIXEL_OFFSETS) {
        const sy = y + oy
        for (const ox of SUBPIXEL_OFFSETS) {
          const d = roundedBoxSdf(x + ox, sy, cx, cy, hx, hy, r)
          if (d <= 0 && d >= -border) covered++
        }
      }
      if (covered > 0) {
        const p = rowStart + 1 + x * 4
        rows[p] = 255
        rows[p + 1] = 255
        rows[p + 2] = 255
        rows[p + 3] = Math.round((covered / 16) * alphaByte)
      }
    }
  }
  return encodePng(w, h, 6, rows)
}
