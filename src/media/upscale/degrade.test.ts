import { describe, expect, it } from 'vitest'
import { DegradeController } from './degrade'

describe('camera load adaptation', () => {
  it('steps down after sustained overload and a full high-ratio window', () => {
    const controller = new DegradeController('quality')
    for (let i = 0; i < 59; i++) expect(controller.observe(20, 1000 / 60)).toBeNull()
    expect(controller.observe(20, 1000 / 60)).toBe('performance')
    for (let i = 0; i < 59; i++) expect(controller.observe(20, 1000 / 60)).toBeNull()
    expect(controller.observe(20, 1000 / 60)).toBe('off')
  })

  it('does not mistake isolated spikes or a short burst for sustained load', () => {
    const controller = new DegradeController('quality')
    for (let i = 0; i < 120; i++) expect(controller.observe(i % 10 === 0 ? 100 : 1, 16)).toBeNull()
    for (let i = 0; i < 30; i++) expect(controller.observe(30, 16)).toBeNull()
    expect(controller.tier).toBe('quality')
  })

  it('never upgrades and ignores invalid measurements', () => {
    const controller = new DegradeController('performance')
    expect(controller.observe(Number.NaN, 16)).toBeNull()
    expect(controller.observe(100, 0)).toBeNull()
    for (let i = 0; i < 60; i++) controller.observe(20, 16)
    expect(controller.tier).toBe('off')
    for (let i = 0; i < 1000; i++) expect(controller.observe(0.1, 16)).toBeNull()
    expect(controller.tier).toBe('off')
  })

  it('compares against the actual source interval', () => {
    const controller = new DegradeController('quality')
    for (let i = 0; i < 120; i++) expect(controller.observe(20, 1000 / 30)).toBeNull()
    expect(controller.tier).toBe('quality')
  })

  it('ignores normal 60fps IPC queue-latency without frame drops, but downgrades on real drops or severe stalls', () => {
    const steady = new DegradeController('quality')
    for (let i = 0; i < 120; i++) {
      expect(steady.observe(28, 1000 / 60, { timing: 'queue-latency', droppedFrame: false, queueDepth: 1 })).toBeNull()
    }
    expect(steady.tier).toBe('quality')

    const dropping = new DegradeController('quality')
    for (let i = 0; i < 59; i++) {
      expect(dropping.observe(30, 1000 / 60, { timing: 'queue-latency', droppedFrame: true, queueDepth: 1 })).toBeNull()
    }
    expect(dropping.observe(30, 1000 / 60, { timing: 'queue-latency', droppedFrame: true, queueDepth: 1 })).toBe('performance')

    const stalled = new DegradeController('performance')
    for (let i = 0; i < 59; i++) {
      expect(stalled.observe(65, 1000 / 60, { timing: 'queue-latency', droppedFrame: false, queueDepth: 1 })).toBeNull()
    }
    expect(stalled.observe(65, 1000 / 60, { timing: 'queue-latency', droppedFrame: false, queueDepth: 1 })).toBe('off')

    const forced = new DegradeController('quality')
    expect(forced.force('performance')).toBe(true)
    expect(forced.tier).toBe('performance')
    expect(forced.force('quality')).toBe(false)
    expect(forced.tier).toBe('performance')
  })

  it('still downgrades when sustained overload has occasional single-frame clock jitter dips, without downgrading recovered bursts', () => {
    // 90% overloaded (1 dip every 10 frames) previously reset consecutive=0 forever and never downgraded.
    const jittery = new DegradeController('quality')
    let downgraded: string | null = null
    for (let i = 0; i < 65; i++) {
      const ms = i % 10 === 5 ? 16.4 : 18.8
      downgraded = jittery.observe(ms, 1000 / 60, { timing: 'timestamp-query', droppedFrame: false })
      if (downgraded) break
    }
    expect(downgraded).toBe('performance')

    // A burst that has already recovered for 12 frames MUST NOT downgrade even if full window is still 80% overloaded.
    const recovered = new DegradeController('quality')
    for (let i = 0; i < 48; i++) expect(recovered.observe(20, 1000 / 60)).toBeNull()
    for (let i = 0; i < 12; i++) expect(recovered.observe(2, 1000 / 60)).toBeNull()
    expect(recovered.tier).toBe('quality')

    // Near-budget GPU time (>85%) coinciding with dropped frames triggers overload, whereas light GPU time (<85%) does not.
    const nearBudgetDropping = new DegradeController('quality')
    for (let i = 0; i < 59; i++) {
      expect(nearBudgetDropping.observe(15, 1000 / 60, { timing: 'timestamp-query', droppedFrame: true })).toBeNull()
    }
    expect(nearBudgetDropping.observe(15, 1000 / 60, { timing: 'timestamp-query', droppedFrame: true })).toBe('performance')

    const lightDropping = new DegradeController('quality')
    for (let i = 0; i < 120; i++) {
      expect(lightDropping.observe(8, 1000 / 60, { timing: 'timestamp-query', droppedFrame: true })).toBeNull()
    }
    expect(lightDropping.tier).toBe('quality')
  })
})
