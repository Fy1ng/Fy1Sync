import { describe, expect, it } from 'vitest'
import { buildQrSvgPath, encodeQrMatrix, qrFormatBitsLevelL } from './qrSvg'

describe('qrSvg zero-dependency ISO/IEC 18004 QR generator', () => {
  it('computes exact ISO/IEC 18004 ECC Level L format bits', () => {
    // Reference values from ISO/IEC 18004 Annex C Table C.1 for Error Correction Level L (masks 0..7):
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(qrFormatBitsLevelL)).toEqual([
      0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
    ])
  })

  it('encodes LAN cast URLs into valid Version 4/5 QR matrices with finder patterns and dark module', () => {
    const url = 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch'
    const matrix = encodeQrMatrix(url)
    expect(matrix.version).toBe(4)
    expect(matrix.size).toBe(33)
    const at = (r: number, c: number) => matrix.modules[r * matrix.size + c]

    // Top-left 7x7 finder corners and 3x3 center
    expect(at(0, 0)).toBe(true)
    expect(at(0, 6)).toBe(true)
    expect(at(6, 0)).toBe(true)
    expect(at(3, 3)).toBe(true)
    expect(at(1, 1)).toBe(false)
    // Separator around top-left finder
    expect(at(7, 0)).toBe(false)
    expect(at(0, 7)).toBe(false)
    // Fixed dark module at (size - 8, 8)
    expect(at(matrix.size - 8, 8)).toBe(true)

    const svg = buildQrSvgPath(matrix, 4)
    expect(svg.viewBox).toBe('0 0 41 41')
    expect(svg.pathData.length).toBeGreaterThan(200)
  })

  it('supports up to Version 6 (134 bytes) and rejects oversized payloads', () => {
    const v6 = encodeQrMatrix('a'.repeat(130))
    expect(v6.version).toBe(6)
    expect(v6.size).toBe(41)
    expect(() => encodeQrMatrix('a'.repeat(135))).toThrow()
  })
})
