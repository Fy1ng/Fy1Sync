import { describe, expect, it } from 'vitest'
import { estimateRateNudgeSeconds, rateNudgeAction } from './rateNudge'

describe('rateNudgeAction', () => {
  it('requires seek at the exclusive two second rate boundary', () => {
    expect(rateNudgeAction(1.5, 'official').kind).toBe('rate')
    expect(rateNudgeAction(-1.5, 'commentary').kind).toBe('rate')
    expect(rateNudgeAction(1.99, 'official').kind).toBe('rate')
    expect(rateNudgeAction(-1.99, 'commentary').kind).toBe('rate')
    for (const error of [2, -2, 2.01, -2.01]) {
      expect(rateNudgeAction(error, 'official')).toEqual({ kind: 'seek', rate: 1 })
      expect(rateNudgeAction(error, 'official', { seekThresholdSeconds: 5, deadbandSeconds: 5 }))
        .toEqual({ kind: 'seek', rate: 1 })
    }
    expect(rateNudgeAction(0.6, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('seek')
    expect(rateNudgeAction(0.5, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('seek')
  })

  it('restores normal speed inside the inclusive 0.1 second deadband', () => {
    for (const error of [-0.1, 0, 0.1]) {
      expect(rateNudgeAction(error, 'official')).toEqual({ kind: 'aligned', rate: 1 })
    }
  })

  it('never leaves 0.95 through 1.05 and reverses on an overshoot', () => {
    for (const role of ['official', 'commentary'] as const) {
      for (let error = -1.5; error <= 1.5; error += 0.01) {
        const action = rateNudgeAction(error, role)
        expect(action.rate).toBeGreaterThanOrEqual(0.95)
        expect(action.rate).toBeLessThanOrEqual(1.05)
      }
    }
    expect(rateNudgeAction(0.5, 'official').rate).toBe(0.95)
    expect(rateNudgeAction(-0.5, 'official').rate).toBe(1.05)
    expect(rateNudgeAction(-0.5, 'commentary').rate).toBe(0.95)
  })

  it('supports faster bounded proportional gain for tight fine-convergence deadbands', () => {
    expect(rateNudgeAction(0.12, 'official', { deadbandSeconds: 0.04, gain: 0.5 })).toEqual({
      kind: 'rate',
      role: 'official',
      rate: 0.95,
    })
    expect(rateNudgeAction(0.06, 'official', { deadbandSeconds: 0.04, gain: 0.5 })).toEqual({
      kind: 'rate',
      role: 'official',
      rate: 0.97,
    })
    expect(rateNudgeAction(0.04, 'official', { deadbandSeconds: 0.04, gain: 0.5 })).toEqual({
      kind: 'aligned',
      rate: 1,
    })
    // Extreme gain is still strictly clamped to [0.95, 1.05].
    expect(rateNudgeAction(0.5, 'official', { gain: 10 }).rate).toBe(0.95)
    expect(rateNudgeAction(-0.5, 'official', { gain: 10 }).rate).toBe(1.05)
  })

  it('estimates convergence duration conservatively under normal and clamped arbitrated speeds', () => {
    expect(estimateRateNudgeSeconds(0.03, 0.05, { deadbandSeconds: 0.04, gain: 0.5 })).toBe(0)
    expect(estimateRateNudgeSeconds(1.99, 0.05, { deadbandSeconds: 0.04, gain: 0.5 })).toBeGreaterThan(39)
    expect(estimateRateNudgeSeconds(1.99, 0.05, { deadbandSeconds: 0.04, gain: 0.5 })).toBeLessThan(41)
    expect(estimateRateNudgeSeconds(1.99, 0.04, { deadbandSeconds: 0.04, gain: 0.5 })).toBeGreaterThan(49)
    expect(estimateRateNudgeSeconds(1.99, 0.04, { deadbandSeconds: 0.04, gain: 0.5 })).toBeLessThan(51)
    expect(estimateRateNudgeSeconds(1.0, 0, { deadbandSeconds: 0.04, gain: 0.5 })).toBe(Infinity)
  })
})
