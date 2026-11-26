import { describe, expect, it } from 'vitest'
import { RendererClockSync } from './clockSync'

describe('RendererClockSync', () => {
  it('picks minimum-RTT sample to reject network jitter spikes and maps renderer performance.now() to server clock', () => {
    const sync = new RendererClockSync({ windowSize: 6, smoothingAlpha: 0.5 })
    // True server offset is +1_000_000 ms.
    // Sample 1: high asymmetric spike (RTT 240ms)
    sync.record(100, 340, 1_000_180)
    // Sample 2: tight RTT 20ms (midpoint 510 -> offset 1_000_000)
    const best = sync.record(500, 520, 1_000_510)
    expect(best?.rttMs).toBe(20)
    expect(sync.state().bestRttMs).toBe(20)
    // Sample 3: another noisy spike (RTT 180ms) must not override best sample
    sync.record(900, 1080, 1_001_050)

    const mapped = sync.toServerMs(2_000)
    // Within ~20ms of true server clock 1_002_000
    expect(Math.abs(mapped - 1_002_000)).toBeLessThan(30)
  })

  it('rejects negative or excessive RTT samples and resets cleanly', () => {
    const sync = new RendererClockSync({ maxAcceptedRttMs: 1_000 })
    expect(sync.record(500, 400, 1_000)).toBeNull()
    expect(sync.record(100, 1_500, 2_000)).toBeNull()
    expect(sync.state().calibrated).toBe(false)

    sync.record(100, 120, 50_110)
    expect(sync.state().calibrated).toBe(true)
    expect(sync.toServerMs(200)).toBe(50_200)

    sync.reset()
    expect(sync.state().calibrated).toBe(false)
    expect(sync.state().sampleCount).toBe(0)
  })
})
