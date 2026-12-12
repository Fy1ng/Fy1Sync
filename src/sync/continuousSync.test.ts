import { describe, expect, it, vi } from 'vitest'
import { ContinuousSync } from './continuousSync'

describe('continuous alignment after content lock', () => {
  it.each([-0.4, 0.4])('corrects a single-source stall of %s without a seek or another matching window', drift => {
    let rate = 1, accounted = 0, picture = 101 + drift, commentary = 56
    const tracking = new ContinuousSync(value => { rate = value }, seconds => { accounted += seconds })
    tracking.lock(45, 0, 0)
    for (let at = 500; at <= 20_000; at += 500) {
      expect(tracking.tick(picture, commentary, at, 2, 2)).toBeNull()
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
    expect(tracking.tick(39.6, 20, 500, 0.1, 2)).toBeNull()
    expect(write).not.toHaveBeenCalled()
    expect(tracking.tick(42.6, 23, 3500, 0.1, 2)).toBe('drift')
    tracking.lock(20, 0, 3500)
    expect(tracking.tick(45, 20, 4000, 1, 2)).toBeNull()
    expect(tracking.tick(45.5, 20.5, 4500, 1, 2)).toBe('drift')
    expect(tracking.tick(55, 35, 34_000, 1, 2)).toBeNull()
    expect(tracking.tick(55, 35, 94_000, 1, 2)).toBe('stale')
  })

  it('pauses probes and preserves confirmation budget while rate-nudging under playback-clock capture', async () => {
    let rate = 1
    const tracking = new ContinuousSync(value => { rate = value }, vi.fn(), {
      confirmTimeoutMs: 30_000,
      canProbeAtRate: () => false,
    })
    tracking.lock(10, 0, 0)
    let t = 500
    let picture = 50.25
    let commentary = 40
    expect(tracking.tick(picture, commentary, t, 2, 2)).toBeNull()
    expect(rate).toBeLessThan(1)
    const measure = vi.fn(async () => 0)
    await tracking.probe(t, measure, () => picture - commentary)
    expect(measure).not.toHaveBeenCalled()

    // Keep slight ongoing drift past the 30 s nominal confirmation TTL so nudging stays active,
    // then let commentary catch back up so rate settles to 1 around 33 s.
    while (t < 32_000) {
      t += 500
      picture += rate * 0.5
      commentary += 0.49
      expect(tracking.tick(picture, commentary, t, 2, 2)).toBeNull()
    }
    while (rate !== 1 && t < 45_000) {
      t += 500
      picture += rate * 0.5
      commentary += 0.5
      expect(tracking.tick(picture, commentary, t, 2, 2)).toBeNull()
    }
    expect(rate).toBe(1)
    // Refill grace protects the window right after rate settles back to 1 before stale can trigger.
    expect(tracking.tick(picture + 5, commentary + 5, t + 5000, 2, 2)).toBeNull()
    expect(await tracking.probe(t + 6500, measure, () => picture - commentary)).toBe(true)
    expect(measure).toHaveBeenCalledTimes(1)
  })

  it('conserves carried offset across a post-lock commentary stall and subsequent rate recovery', () => {
    let rate = 1
    let carried = 59.9
    let picture = 100
    let commentary = 40.1
    const tracking = new ContinuousSync(value => { rate = value }, seconds => { carried += seconds })
    tracking.lock(picture - commentary, 0, 0)
    expect(tracking.tick(picture, commentary, 500, 2, 0.5)).toBeNull()
    expect(carried).toBeCloseTo(59.9, 6)

    // Commentary stalls by 0.35 s while rate === 1, then resumes; ContinuousSync slows picture to recover.
    picture += 0.5
    commentary += 0.15
    expect(tracking.tick(picture, commentary, 1000, 2, 0.5)).toBeNull()
    expect(carried).toBeCloseTo(59.55, 3)
    expect(rate).toBeLessThan(1)

    for (let at = 1500; at <= 25_000; at += 500) {
      picture += rate * 0.5
      commentary += 0.5
      expect(tracking.tick(picture, commentary, at, 2, 0.5)).toBeNull()
    }
    expect(rate).toBe(1)
    expect(carried).toBeLessThanOrEqual(60)
    expect(carried).toBeCloseTo(59.9, 1)
  })
})
