import { describe, expect, it } from 'vitest'
import { outputSize, passPlan } from './plan'

describe('camera output sizing', () => {
  it('computes physical canvas size from CSS dimensions and DPR with a 2560px cap', () => {
    expect(outputSize(320, 180, 1)).toEqual({ width: 320, height: 180 })
    expect(outputSize(320, 180, 1.5)).toEqual({ width: 480, height: 270 })
    expect(outputSize(1600, 900, 2)).toEqual({ width: 2560, height: 1440 })
    expect(outputSize(900, 1600, 2)).toEqual({ width: 1440, height: 2560 })
    expect(outputSize(Number.NaN, 0, 0)).toEqual({ width: 1, height: 1 })
  })

  it('guards against finite-multiplication overflow in outputSize', () => {
    expect(outputSize(1e308, 5e307, 2)).toEqual({ width: 2560, height: 1280 })
    expect(outputSize(100, 100, 1e308)).toEqual({ width: 2560, height: 2560 })
    expect(outputSize(1e308, 1e308, 1e308)).toEqual({ width: 2560, height: 2560 })
  })

  it('does no SR on an equal-size or downscaled crop', () => {
    expect(passPlan('performance', { width: 640, height: 480 }, { width: 640, height: 480 }).passes).toEqual(['crop', 'temporal', 'bilinear'])
    expect(passPlan('quality', { width: 640, height: 480 }, { width: 320, height: 240 })).toEqual({ scale: 0.5, effectiveTier: 'off', passes: ['crop', 'temporal', 'bilinear'] })
    expect(passPlan('off', { width: 100, height: 100 }, { width: 400, height: 400 }).passes).toEqual([])
  })

  it('skips SPAN at up to 1.2x and resamples its full 2x output', () => {
    const crop = { width: 100, height: 100 }
    expect(passPlan('quality', crop, { width: 120, height: 120 })).toEqual({ scale: 1.2, effectiveTier: 'performance', passes: ['crop', 'temporal', 'easu', 'rcas'] })
    expect(passPlan('quality', crop, { width: 121, height: 121 }).effectiveTier).toBe('quality')
    expect(passPlan('quality', crop, { width: 150, height: 150 }).passes).toEqual(['crop', 'temporal', 'span', 'bilinear'])
    expect(passPlan('quality', crop, { width: 300, height: 300 }).passes).toEqual(['crop', 'temporal', 'span', 'easu', 'rcas'])
    expect(passPlan('performance', crop, { width: 300, height: 300 }).passes).toEqual(['crop', 'temporal', 'easu', 'rcas'])
  })

  it('upscales when either output axis exceeds its source axis', () => {
    expect(passPlan('quality', { width: 200, height: 100 }, { width: 100, height: 150 }).passes).toContain('span')
  })

  it('supports independent SPAN, temporal, and FSR budget constraints', () => {
    expect(passPlan('quality', { width: 1920, height: 1080 }, { width: 2560, height: 1440 }, { spanAllowed: false }))
      .toEqual({ scale: 2560 / 1920, effectiveTier: 'performance', passes: ['crop', 'temporal', 'easu', 'rcas'] })
    expect(passPlan('quality', { width: 3840, height: 2160 }, { width: 2560, height: 1440 }, { spanAllowed: false, temporalAllowed: false }))
      .toEqual({ scale: 2560 / 3840, effectiveTier: 'off', passes: ['crop', 'bilinear'] })
    expect(passPlan('performance', { width: 1920, height: 1080 }, { width: 2560, height: 1440 }, { temporalAllowed: false, fsrAllowed: false }))
      .toEqual({ scale: 2560 / 1920, effectiveTier: 'off', passes: ['crop', 'bilinear'] })
  })
})
