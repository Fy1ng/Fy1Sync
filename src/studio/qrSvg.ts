/**
 * Minimal zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, ECC Level L,
 * Versions 1–6, up to 134 UTF-8 bytes) outputting an inline SVG data/path matrix.
 */

export interface QrMatrix {
  version: number
  size: number
  /** Row-major boolean grid (`true` = dark module). */
  modules: boolean[]
}

interface VersionSpec {
  version: number
  size: number
  dataCodewords: number
  blocks: number
  ecPerBlock: number
  alignments: readonly number[]
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, blocks: 1, ecPerBlock: 7, alignments: [] },
  { version: 2, size: 25, dataCodewords: 34, blocks: 1, ecPerBlock: 10, alignments: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, blocks: 1, ecPerBlock: 15, alignments: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, blocks: 1, ecPerBlock: 20, alignments: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, blocks: 1, ecPerBlock: 26, alignments: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, blocks: 2, ecPerBlock: 18, alignments: [6, 34] },
]

// Precompute GF(256) log/antilog tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D).
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let value = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = value
    GF_LOG[value] = i
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!
      next[j + 1]! ^= gfMul(poly[j]!, factor)
    }
    poly = next
  }
  return poly
}

function rsEncode(data: Uint8Array, ecLength: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLength)
  const remainder = new Uint8Array(ecLength)
  for (const byte of data) {
    const factor = byte ^ remainder[0]!
    remainder.copyWithin(0, 1)
    remainder[ecLength - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLength; j++) {
        remainder[j]! ^= gfMul(gen[j + 1]!, factor)
      }
    }
  }
  return remainder
}

export function qrFormatBitsLevelL(mask: number): number {
  const data = (0b01 << 3) | (mask & 0b111)
  let bits = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((bits >>> i) & 1) bits ^= 0x537 << (i - 10)
  }
  return ((data << 10) | bits) ^ 0x5412
}

function selectVersion(byteLength: number): VersionSpec {
  // Byte mode overhead for Versions 1–9: 4 mode bits + 8 length bits = 12 bits (+ 4 terminator bits = 2 bytes).
  for (const spec of VERSIONS) {
    if (byteLength + 2 <= spec.dataCodewords) return spec
  }
  throw new Error('QR payload exceeds supported Version 6 (134 bytes) limit')
}

function encodeDataCodewords(bytes: Uint8Array, totalDataCodewords: number): Uint8Array {
  const bits: number[] = []
  const pushBits = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  // Byte mode indicator (0100) + 8-bit character count (Versions 1–9).
  pushBits(0b0100, 4)
  pushBits(bytes.length, 8)
  for (const byte of bytes) pushBits(byte, 8)

  const capacityBits = totalDataCodewords * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(totalDataCodewords)
  let out = 0
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]!
    codewords[out++] = byte
  }
  const padBytes = [0xec, 0x11]
  let padIndex = 0
  while (out < totalDataCodewords) {
    codewords[out++] = padBytes[padIndex++ & 1]!
  }
  return codewords
}

function buildFinalCodewords(spec: VersionSpec, data: Uint8Array): Uint8Array {
  const blockDataLen = spec.dataCodewords / spec.blocks
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  for (let b = 0; b < spec.blocks; b++) {
    const slice = data.subarray(b * blockDataLen, (b + 1) * blockDataLen)
    dataBlocks.push(slice)
    ecBlocks.push(rsEncode(slice, spec.ecPerBlock))
  }
  const result = new Uint8Array(spec.dataCodewords + spec.blocks * spec.ecPerBlock)
  let cursor = 0
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < spec.blocks; b++) result[cursor++] = dataBlocks[b]![i]!
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) result[cursor++] = ecBlocks[b]![i]!
  }
  return result
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0
    case 1: return row % 2 === 0
    case 2: return col % 3 === 0
    case 3: return (row + col) % 3 === 0
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    default: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: boolean[], size: number): number {
  let score = 0
  const at = (r: number, c: number) => modules[r * size + c]!

  // Rule 1: runs of 5+ same-colored modules in rows and columns.
  for (let r = 0; r < size; r++) {
    let runColor = at(r, 0)
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (at(r, c) === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = at(r, c)
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  for (let c = 0; c < size; c++) {
    let runColor = at(0, c)
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (at(r, c) === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = at(r, c)
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }

  // Rule 2: 2x2 blocks of same color.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = at(r, c)
      if (color === at(r, c + 1) && color === at(r + 1, c) && color === at(r + 1, c + 1)) {
        score += 3
      }
    }
  }

  // Rule 4: dark module balance around 50%.
  let dark = 0
  for (const cell of modules) if (cell) dark++
  const percent = (dark * 100) / (size * size)
  const k = Math.floor(Math.abs(percent - 50) / 5)
  score += k * 10
  return score
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const size = spec.size
  const dataCodewords = encodeDataCodewords(bytes, spec.dataCodewords)
  const codewords = buildFinalCodewords(spec, dataCodewords)

  const baseModules = new Array<boolean>(size * size).fill(false)
  const isFunction = new Array<boolean>(size * size).fill(false)
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    baseModules[r * size + c] = dark
    isFunction[r * size + c] = true
  }

  // Finder patterns + separators.
  const placeFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6
          || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        )
        setFn(r, c, dark)
      }
    }
  }
  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Alignment patterns (Versions 2–6).
  for (const rCenter of spec.alignments) {
    for (const cCenter of spec.alignments) {
      if (isFunction[rCenter * size + cCenter]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFn(rCenter + dr, cCenter + dc, dist !== 1)
        }
      }
    }
  }

  // Reserve format info areas + fixed dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, false)
    setFn(size - 1 - i, 8, false)
  }
  setFn(size - 8, 8, true)

  // Place data bits in upward/downward 2-column zigzags.
  let bitIndex = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step
      for (const dc of [0, -1]) {
        const c = col + dc
        if (isFunction[row * size + c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1
          bitIndex++
        }
        baseModules[row * size + c] = dark
      }
    }
    upward = !upward
  }

  const writeFormat = (modules: boolean[], mask: number) => {
    const bits = qrFormatBitsLevelL(mask)
    const bit = (index: number) => ((bits >>> index) & 1) === 1
    // Top-left copy (MSB = bit 14 at (8,0), LSB = bit 0 at (0,8)).
    const tlCoords: [number, number][] = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ]
    for (let i = 0; i < 15; i++) {
      const [r, c] = tlCoords[i]!
      modules[r * size + c] = bit(14 - i)
    }
    // Split copy (bottom-left column 8: bit 14..8; top-right row 8: bit 7..0).
    for (let i = 0; i < 7; i++) {
      modules[(size - 1 - i) * size + 8] = bit(14 - i)
    }
    for (let i = 0; i < 8; i++) {
      modules[8 * size + (size - 8 + i)] = bit(7 - i)
    }
  }

  let bestMask = 0
  let bestScore = Infinity
  let bestModules = baseModules
  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.slice()
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r * size + c] && maskCondition(mask, r, c)) {
          candidate[r * size + c] = !candidate[r * size + c]
        }
      }
    }
    writeFormat(candidate, mask)
    const score = penaltyScore(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
      bestModules = candidate
    }
  }
  void bestMask
  return { version: spec.version, size, modules: bestModules }
}

/** Build a compact single-`<path>` SVG string with a 4-module white quiet zone. */
export function buildQrSvgPath(matrix: QrMatrix, quietZone = 4): { viewBox: string; pathData: string } {
  const total = matrix.size + quietZone * 2
  const parts: string[] = []
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r * matrix.size + c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }
  return {
    viewBox: `0 0 ${total} ${total}`,
    pathData: parts.join(''),
  }
}
