import { describe, expect, it, vi } from 'vitest'
import { ContinuousSync } from './continuousSync'

describe('continuous alignment after content lock', () => {
  it.each([-0.4, 0.4])('corrects a single-source stall of %s without a seek or another matching window', drift => {
    let rate = 1, accounted = 0, picture = 101 + drift, commentary = 56
    const tracking = new ContinuousSync(value => { rate = value }, seconds => { accounted += seconds })
    tracking.lock(45, 0, 0)
    for (let at = 500; at <= 20_000; at += 500) {
      expect(tracking.tick(picture, commentary, at, 2, 2)).toBe(false)
      if (at === 500) expect((rate - 1) * drift).toBeLessThan(0)
      picture += rate * 0.5
      commentary += 0.5
    }
    expect(Math.abs(picture - commentary - 45)).toBeLessThan(0.04)
    expect(Math.abs(accounted - drift)).toBeLessThan(0.04)
    expect(rate).toBe(1)
  })

  it('recalibrates on repeatable recent evidence even with unchanged clocks, ignoring ambiguous and obsolete probes', async () => {
    const write = vi.fn()
    const tracking = new ContinuousSync(write, vi.fn())
    tracking.lock(31, 0, 0)
    const measure = (time: number, residual: number | null) => tracking.probe(time, async () => residual, () => 31)
    for (const [time, residual] of [[2000, 0.3], [4000, null], [6000, 0.3]] as const) {
      await measure(time, residual)
      tracking.tick(50, 19, time, 1, 2)
      expect(write).not.toHaveBeenCalled()
    }
    await measure(8000, 0.31)
    tracking.tick(50, 19, 8000, 1, 2)
    expect(write).toHaveBeenLastCalledWith(0.96)
    let complete!: (lag: number) => void
    const old = tracking.probe(10_000, () => new Promise(resolve => { complete = resolve }), () => 31)
    tracking.clear()
    complete(1)
    await old
    expect(tracking.locked).toBe(false)
    expect(write).toHaveBeenLastCalledWith(1)
  })

  it('respects the live edge, confirms large clock jumps and requests a fresh lock when evidence expires', () => {
    const write = vi.fn()
    const tracking = new ContinuousSync(write, vi.fn())
    tracking.lock(20, 0, 0)
    expect(tracking.tick(39.6, 20, 500, 0.1, 2)).toBe(false)
    expect(write).not.toHaveBeenCalled()
    expect(tracking.tick(42.6, 23, 3500, 0.1, 2)).toBe(true)
    tracking.lock(20, 0, 3500)
    expect(tracking.tick(45, 20, 4000, 1, 2)).toBe(false)
    expect(tracking.tick(45.5, 20.5, 4500, 1, 2)).toBe(true)
    expect(tracking.tick(55, 35, 34_000, 1, 2)).toBe(true)
  })
})
