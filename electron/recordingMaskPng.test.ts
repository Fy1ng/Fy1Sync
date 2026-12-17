import { describe, expect, it } from 'vitest'
import { generateRoundedBorderPng, generateRoundedMaskPng } from './recordingMaskPng'

describe('recordingMaskPng', () => {
  it('generates a valid grayscale rounded mask PNG with exact IHDR dimensions', () => {
    const png = generateRoundedMaskPng(120, 80, 12)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(120)
    expect(png.readUInt32BE(20)).toBe(80)
    expect(png[25]).toBe(0) // grayscale
  })

  it('generates a valid RGBA rounded border PNG with exact IHDR dimensions', () => {
    const png = generateRoundedBorderPng(120, 80, 12, 2)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.readUInt32BE(16)).toBe(120)
    expect(png.readUInt32BE(20)).toBe(80)
    expect(png[25]).toBe(6) // RGBA
  })
})
