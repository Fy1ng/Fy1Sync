import { describe, expect, it } from 'vitest'
import {
  estimateRateNudgeSeconds,
  exceedsRateNudgeSeekThreshold,
  isLiveHeadroomBlocked,
  maxPositiveNudgeRateForHeadroom,
  rateNudgeAction,
  rateNudgeSeekThreshold,
} from './rateNudge'

describe('rateNudgeAction', () => {
  it('requires seek at the exclusive two second rate boundary and above stricter thresholds', () => {
    expect(rateNudgeAction(1.5, 'official').kind).toBe('rate')
    expect(rateNudgeAction(-1.5, 'commentary').kind).toBe('rate')
    expect(rateNudgeAction(1.99, 'official').kind).toBe('rate')
    expect(rateNudgeAction(-1.99, 'commentary').kind).toBe('rate')
    for (const error of [2, -2, 2.01, -2.01]) {
      expect(rateNudgeAction(error, 'official')).toEqual({ kind: 'seek', rate: 1 })
      expect(rateNudgeAction(error, 'official', { seekThresholdSeconds: 5, deadbandSeconds: 5 }))
        .toEqual({ kind: 'seek', rate: 1 })
    }
    expect(rateNudgeAction(0.5, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('rate')
    expect(rateNudgeAction(-0.5, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('rate')
    expect(rateNudgeAction(0.51, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('seek')
    expect(rateNudgeAction(-0.51, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('seek')
    expect(rateNudgeAction(0.6, 'official', { seekThresholdSeconds: 0.5 }).kind).toBe('seek')
    expect(rateNudgeAction(1.0, 'official', { seekThresholdSeconds: 1 }).kind).toBe('rate')
    expect(rateNudgeAction(1.01, 'official', { seekThresholdSeconds: 1 }).kind).toBe('seek')
  })

  it('restores normal speed inside the inclusive 0.1 second deadband', () => {
    for (const error of [-0.1, 0, 0.1]) {
      expect(rateNudgeAction(error, 'official')).toEqual({ kind: 'aligned', rate: 1 })
    }
  })

  it('never leaves 0.95 through 1.05 for audible streams even with extreme gain or explicit overrides', () => {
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
    // Audible streams refuse wider min/max overrides.
    expect(rateNudgeAction(0.5, 'official', { silent: false, minRate: 0.75, maxRate: 1.25 }).rate).toBe(0.95)
    expect(rateNudgeAction(-0.5, 'official', { silent: false, minRate: 0.75, maxRate: 1.25 }).rate).toBe(1.05)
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

  it('widens silent role nudge bounds to [0.75, 1.25] with smooth taper and respects headroom caps', () => {
    expect(rateNudgeAction(0.5, 'official', { silent: true, deadbandSeconds: 0.04 })).toEqual({
      kind: 'rate',
      role: 'official',
      rate: 0.75,
    })
    expect(rateNudgeAction(-0.5, 'official', { silent: true, deadbandSeconds: 0.04 })).toEqual({
      kind: 'rate',
      role: 'official',
      rate: 1.25,
    })
    expect(rateNudgeAction(-0.5, 'commentary', { silent: true, deadbandSeconds: 0.04 })).toEqual({
      kind: 'rate',
      role: 'commentary',
      rate: 0.75,
    })
    expect(rateNudgeAction(0.06, 'official', { silent: true, deadbandSeconds: 0.04 })).toEqual({
      kind: 'rate',
      role: 'official',
      rate: 0.85,
    })
    expect(rateNudgeAction(-0.5, 'official', { silent: true, maxRate: 1.15 })).toEqual({
      kind: 'rate',
      role: 'official',
      rate: 1.15,
    })

    expect(maxPositiveNudgeRateForHeadroom(0.2, true, true)).toBe(1)
    expect(maxPositiveNudgeRateForHeadroom(0.4, true, true)).toBe(1.05)
    expect(maxPositiveNudgeRateForHeadroom(0.75, true, true)).toBe(1.15)
    expect(maxPositiveNudgeRateForHeadroom(1.0, true, true)).toBe(1.25)
    expect(maxPositiveNudgeRateForHeadroom(0.4, false, true)).toBe(1.05)
    expect(maxPositiveNudgeRateForHeadroom(0.1, true, false)).toBe(1.25)

    // Non-finite seek threshold / live headroom values fail closed instead of relaxing bounds.
    expect(rateNudgeSeekThreshold(undefined)).toBe(2)
    expect(rateNudgeSeekThreshold(NaN)).toBe(0)
    expect(rateNudgeSeekThreshold(Infinity)).toBe(0)
    expect(exceedsRateNudgeSeekThreshold(0.2, NaN)).toBe(true)
    expect(rateNudgeAction(0.2, 'official', { seekThresholdSeconds: NaN }).kind).toBe('seek')
    expect(isLiveHeadroomBlocked(NaN)).toBe(true)
    expect(isLiveHeadroomBlocked(Infinity)).toBe(true)
    expect(isLiveHeadroomBlocked(0.24)).toBe(true)
    expect(isLiveHeadroomBlocked(0.25)).toBe(false)
    expect(maxPositiveNudgeRateForHeadroom(NaN, true, true)).toBe(1)
  })

  it('estimates convergence duration conservatively under audible and silent wide speeds', () => {
    expect(estimateRateNudgeSeconds(0.03, 0.05, { deadbandSeconds: 0.04, gain: 0.5 })).toBe(0)
    expect(estimateRateNudgeSeconds(1.99, 0.05, { deadbandSeconds: 0.04, gain: 0.5 })).toBeGreaterThan(39)
    expect(estimateRateNudgeSeconds(1.99, 0.05, { deadbandSeconds: 0.04, gain: 0.5 })).toBeLessThan(41)
    expect(estimateRateNudgeSeconds(1.99, 0.04, { deadbandSeconds: 0.04, gain: 0.5 })).toBeGreaterThan(49)
    expect(estimateRateNudgeSeconds(1.99, 0.04, { deadbandSeconds: 0.04, gain: 0.5 })).toBeLessThan(51)
    expect(estimateRateNudgeSeconds(1.0, 0, { deadbandSeconds: 0.04, gain: 0.5 })).toBe(Infinity)

    // Silent wide bounds close 0.5 s within ~2 s and 1.0 s within ~4 s.
    expect(estimateRateNudgeSeconds(0.5, 0.25, { silent: true, deadbandSeconds: 0.04 })).toBeLessThanOrEqual(2.05)
    expect(estimateRateNudgeSeconds(1.0, 0.25, { silent: true, deadbandSeconds: 0.04 })).toBeLessThanOrEqual(4.05)
    expect(estimateRateNudgeSeconds(0.5, 0.25, { silent: true, deadbandSeconds: 0.1 })).toBeLessThan(1.8)
    expect(estimateRateNudgeSeconds(1.0, 0.25, { silent: true, deadbandSeconds: 0.1 })).toBeLessThan(3.8)
  })
})
