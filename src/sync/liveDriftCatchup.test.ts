import { describe, expect, it } from 'vitest'
import {
  LIVE_DRIFT_CATCHUP_RATE,
  LIVE_DRIFT_COMPLETE_COOLDOWN_MS,
  LIVE_DRIFT_CONFIRM_MS,
  LIVE_DRIFT_STARVE_COOLDOWN_MS,
  LiveDriftCatchupController,
  type LiveDriftRoleInput,
  type LiveDriftStepInput,
} from './liveDriftCatchup'

function liveRole(overrides: Partial<LiveDriftRoleInput> = {}): LiveDriftRoleInput {
  return {
    eligible: true,
    isLive: true,
    perfConstrained: false,
    lagSeconds: 0,
    bufferAheadSeconds: 10,
    starveFloorSeconds: 2.5,
    ...overrides,
  }
}

function inactiveRole(): LiveDriftRoleInput {
  return {
    eligible: false,
    isLive: false,
    perfConstrained: false,
    lagSeconds: null,
    bufferAheadSeconds: null,
    starveFloorSeconds: 1.5,
  }
}

function stepInput(overrides: Partial<LiveDriftStepInput> = {}): LiveDriftStepInput {
  return {
    nowMs: 0,
    enabled: true,
    globallySuspended: false,
    globalPerfSuspended: false,
    pairAligned: false,
    bothLive: false,
    roles: {
      official: liveRole(),
      commentary: inactiveRole(),
    },
    ...overrides,
  }
}

describe('LiveDriftCatchupController', () => {
  it('activates 1.04x for a single live stream after 1.5 s sustained >= 2.5 s lag and exits at <= 0.5 s', () => {
    const ctrl = new LiveDriftCatchupController()

    // Below 2.5 s threshold stays idle.
    let decision = ctrl.step(stepInput({
      nowMs: 1_000,
      roles: { official: liveRole({ lagSeconds: 2.4 }), commentary: inactiveRole() },
    }))
    expect(decision.rates).toEqual({ official: 1, commentary: 1 })
    expect(decision.mode).toBe('idle')

    // Enters confirmation window at >= 2.5 s; still 1.0x until 1.5 s elapsed.
    for (const nowMs of [1_500, 2_000, 2_500]) {
      decision = ctrl.step(stepInput({
        nowMs,
        roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
      }))
      expect(decision.rates.official).toBe(1)
    }

    // Reaches 1.5 s confirmation -> activates 1.04x.
    decision = ctrl.step(stepInput({
      nowMs: 1_500 + LIVE_DRIFT_CONFIRM_MS,
      roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
    }))
    expect(decision.rates).toEqual({ official: LIVE_DRIFT_CATCHUP_RATE, commentary: 1 })
    expect(decision.mode).toBe('independent')
    expect(decision.changed).toBe(true)

    // Hysteresis keeps 1.04x running between 0.5 s and 2.5 s.
    decision = ctrl.step(stepInput({
      nowMs: 3_500,
      roles: { official: liveRole({ lagSeconds: 1.2 }), commentary: inactiveRole() },
    }))
    expect(decision.rates.official).toBe(LIVE_DRIFT_CATCHUP_RATE)
    expect(decision.changed).toBe(false)

    // Exits cleanly once lag drops <= 0.5 s and reports official as completed.
    decision = ctrl.step(stepInput({
      nowMs: 4_000,
      roles: { official: liveRole({ lagSeconds: 0.45 }), commentary: inactiveRole() },
    }))
    expect(decision.rates).toEqual({ official: 1, commentary: 1 })
    expect(decision.mode).toBe('idle')
    expect(decision.completedRoles).toEqual(['official'])
    expect(decision.changed).toBe(true)

    // Completion cooldown prevents immediate re-trigger for 2 s.
    decision = ctrl.step(stepInput({
      nowMs: 4_000 + LIVE_DRIFT_COMPLETE_COOLDOWN_MS - 100,
      roles: { official: liveRole({ lagSeconds: 3.2 }), commentary: inactiveRole() },
    }))
    expect(decision.rates.official).toBe(1)
  })

  it('runs lockstep 1.04x on aligned dual live streams only when BOTH lag, never on single-role desync', () => {
    const ctrl = new LiveDriftCatchupController()

    // Official lags 6 s, commentary is at live edge (0.2 s) -> sharedLag = 0.2 s -> MUST NOT accelerate!
    for (let t = 0; t <= 4_000; t += 500) {
      const d = ctrl.step(stepInput({
        nowMs: t,
        pairAligned: true,
        bothLive: true,
        roles: {
          official: liveRole({ lagSeconds: 6.0 }),
          commentary: liveRole({ lagSeconds: 0.2 }),
        },
      }))
      expect(d.rates).toEqual({ official: 1, commentary: 1 })
      expect(d.mode).toBe('idle')
    }

    // Both streams collectively lag (official 8 s, commentary 3.5 s -> sharedLag = 3.5 s).
    for (const nowMs of [4_500, 5_000, 5_500]) {
      const d = ctrl.step(stepInput({
        nowMs,
        pairAligned: true,
        bothLive: true,
        roles: {
          official: liveRole({ lagSeconds: 8.0 }),
          commentary: liveRole({ lagSeconds: 3.5 }),
        },
      }))
      expect(d.rates).toEqual({ official: 1, commentary: 1 })
    }
    let decision = ctrl.step(stepInput({
      nowMs: 6_000,
      pairAligned: true,
      bothLive: true,
      roles: {
        official: liveRole({ lagSeconds: 8.0 }),
        commentary: liveRole({ lagSeconds: 3.5 }),
      },
    }))
    expect(decision.rates).toEqual({ official: LIVE_DRIFT_CATCHUP_RATE, commentary: LIVE_DRIFT_CATCHUP_RATE })
    expect(decision.mode).toBe('lockstep')

    // Once the leading stream (commentary) reaches <= 0.5 s, BOTH brake simultaneously!
    decision = ctrl.step(stepInput({
      nowMs: 6_500,
      pairAligned: true,
      bothLive: true,
      roles: {
        official: liveRole({ lagSeconds: 5.0 }),
        commentary: liveRole({ lagSeconds: 0.4 }),
      },
    }))
    expect(decision.rates).toEqual({ official: 1, commentary: 1 })
    expect(decision.mode).toBe('idle')
    expect(decision.completedRoles).toEqual(['official', 'commentary'])
  })

  it('strictly disables background anti-drift for aligned mixed live + VOD pairs', () => {
    const ctrl = new LiveDriftCatchupController()
    for (let t = 0; t <= 5_000; t += 500) {
      const d = ctrl.step(stepInput({
        nowMs: t,
        pairAligned: true,
        bothLive: false,
        roles: {
          official: liveRole({ lagSeconds: 6.0 }),
          commentary: inactiveRole(),
        },
      }))
      expect(d.rates).toEqual({ official: 1, commentary: 1 })
      expect(d.mode).toBe('idle')
    }
  })

  it('enforces 15 s upper lag cap, buffer starvation floor + 5 s cooldown, and perf constraint backoff', () => {
    const ctrl = new LiveDriftCatchupController()

    // Lag > 15 s is left to user-initiated immediate "追新".
    for (let t = 0; t <= 4_000; t += 500) {
      const d = ctrl.step(stepInput({
        nowMs: t,
        roles: { official: liveRole({ lagSeconds: 16.0 }), commentary: inactiveRole() },
      }))
      expect(d.rates.official).toBe(1)
    }

    // Entry requires bufferAhead > floor + 0.5 s (floor 2.5 -> need > 3.0 s).
    for (let t = 4_500; t <= 7_000; t += 500) {
      const d = ctrl.step(stepInput({
        nowMs: t,
        roles: {
          official: liveRole({ lagSeconds: 3.2, bufferAheadSeconds: 2.9, starveFloorSeconds: 2.5 }),
          commentary: inactiveRole(),
        },
      }))
      expect(d.rates.official).toBe(1)
    }

    // Healthy buffer enters 1.04x after 1.5 s.
    for (const t of [7_500, 8_000, 8_500, 9_000]) {
      ctrl.step(stepInput({
        nowMs: t,
        roles: {
          official: liveRole({ lagSeconds: 3.2, bufferAheadSeconds: 4.0, starveFloorSeconds: 2.5 }),
          commentary: inactiveRole(),
        },
      }))
    }
    expect(ctrl.isRoleActive('official')).toBe(true)

    // Hitting starve floor (<= 2.5 s) brakes immediately and starts a 5 s starve cooldown.
    let decision = ctrl.step(stepInput({
      nowMs: 9_500,
      roles: {
        official: liveRole({ lagSeconds: 2.8, bufferAheadSeconds: 2.5, starveFloorSeconds: 2.5 }),
        commentary: inactiveRole(),
      },
    }))
    expect(decision.rates.official).toBe(1)
    expect(decision.completedRoles).toEqual([])

    // During 5 s cooldown, even healthy buffer cannot start confirmation.
    for (let t = 10_000; t < 9_500 + LIVE_DRIFT_STARVE_COOLDOWN_MS; t += 500) {
      decision = ctrl.step(stepInput({
        nowMs: t,
        roles: { official: liveRole({ lagSeconds: 3.5, bufferAheadSeconds: 8.0 }), commentary: inactiveRole() },
      }))
      expect(decision.rates.official).toBe(1)
    }

    // Perf constraint immediately blocks & brakes.
    const perfCtrl = new LiveDriftCatchupController()
    for (const t of [0, 500, 1_000, 1_500]) {
      perfCtrl.step(stepInput({
        nowMs: t,
        roles: { official: liveRole({ lagSeconds: 4.0 }), commentary: inactiveRole() },
      }))
    }
    expect(perfCtrl.isRoleActive('official')).toBe(true)
    decision = perfCtrl.step(stepInput({
      nowMs: 2_000,
      roles: { official: liveRole({ lagSeconds: 4.0, perfConstrained: true }), commentary: inactiveRole() },
    }))
    expect(decision.rates.official).toBe(1)
  })

  it('respects manualHoldback until explicit clear or returning within 1.5 s of the live edge', () => {
    const ctrl = new LiveDriftCatchupController()
    ctrl.markManualHoldback(['official'])

    // Stays suppressed while user stays behind live edge.
    for (let t = 0; t <= 4_000; t += 500) {
      const d = ctrl.step(stepInput({
        nowMs: t,
        roles: { official: liveRole({ lagSeconds: 6.0 }), commentary: inactiveRole() },
      }))
      expect(d.rates.official).toBe(1)
    }
    expect(ctrl.isManualHoldback('official')).toBe(true)

    // Returning within 1.5 s clears manualHoldback automatically.
    ctrl.step(stepInput({
      nowMs: 4_500,
      roles: { official: liveRole({ lagSeconds: 1.4 }), commentary: inactiveRole() },
    }))
    expect(ctrl.isManualHoldback('official')).toBe(false)

    // Subsequent natural drift >= 2.5 s for 1.5 s now engages 1.04x.
    let decision = ctrl.step(stepInput({
      nowMs: 5_000,
      roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
    }))
    for (const t of [5_500, 6_000, 6_500]) {
      decision = ctrl.step(stepInput({
        nowMs: t,
        roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
      }))
    }
    expect(decision.rates.official).toBe(LIVE_DRIFT_CATCHUP_RATE)
  })

  it('resets pending confirmation across scheduling gaps (> 2 s) so sleep time is never counted as sustained lag', () => {
    const ctrl = new LiveDriftCatchupController()
    ctrl.step(stepInput({
      nowMs: 1_000,
      roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
    }))
    // 5 s timer stall/sleep gap -> must restart confirmation from 6_000, NOT activate immediately.
    let decision = ctrl.step(stepInput({
      nowMs: 6_000,
      roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
    }))
    expect(decision.rates.official).toBe(1)

    for (const t of [6_500, 7_000]) {
      decision = ctrl.step(stepInput({
        nowMs: t,
        roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
      }))
      expect(decision.rates.official).toBe(1)
    }
    decision = ctrl.step(stepInput({
      nowMs: 7_500,
      roles: { official: liveRole({ lagSeconds: 3.0 }), commentary: inactiveRole() },
    }))
    expect(decision.rates.official).toBe(LIVE_DRIFT_CATCHUP_RATE)
  })
})
