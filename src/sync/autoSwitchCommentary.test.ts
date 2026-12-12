import { describe, expect, it } from 'vitest'
import {
  AUTO_SWITCH_SENSITIVITY_PRESETS,
  AutoSwitchCommentaryController,
  BASELINE_MATCH_MS,
  DIVERGE_SWITCH_MS,
  DRIFT_REMINDER_TOAST,
  MAX_AUTO_REALIGN_ATTEMPTS,
  MAX_SCENE_EXTRA_MASK_AREA,
  MAX_STEP_MS,
  MIN_DWELL_MS,
  normalizeAutoSwitchSensitivity,
  PINGPONG_WINDOW_MS,
  projectCropToRegion,
  REALIGN_RETRY_COOLDOWN_MS,
  RECOVER_SWITCH_MS,
  RESET_COOLDOWN_MS,
  resolveAutoSwitchSensitivity,
  RESWITCH_HYSTERESIS_MS,
  type AutoSwitchStepInput,
} from './autoSwitchCommentary'
import {
  comparePair,
  DEFAULT_SCENE_SENSITIVITY,
  evaluateSceneRelation,
  fingerprint,
  HEIGHT,
  resolveSceneThresholds,
  WIDTH,
  type TimedHashFrame,
} from './frameHashCore.mjs'

function makePatternGray(fn: (x: number, y: number) => number): Uint8Array {
  const out = new Uint8Array(WIDTH * HEIGHT)
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      out[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(fn(x, y))))
    }
  }
  return out
}

function makeDynamicFrame(
  tSec: number,
  phase: number,
  opts: {
    wallMs?: number
    seq?: number
    brightShift?: number
    differentScene?: boolean
    flatLuma?: number
  } = {},
): TimedHashFrame {
  const shift = opts.brightShift ?? 0
  const gray = makePatternGray((x, y) => {
    if (opts.flatLuma !== undefined) return opts.flatLuma
    const nx = x / WIDTH
    const ny = y / HEIGHT
    if (opts.differentScene) {
      return 128 + 90 * Math.cos((nx * 9 - ny * 7) * Math.PI + phase * 1.7) * Math.sin((ny * 5 + phase) * Math.PI)
    }
    const wave1 = Math.sin((nx * 6 + phase * 0.65) * Math.PI) * 58
    const wave2 = Math.cos((ny * 4.5 - phase * 0.45) * Math.PI) * 46
    const movingBar = Math.abs(nx - ((phase * 0.13) % 1)) < 0.08 ? 42 : -12
    return 128 + shift + wave1 + wave2 + movingBar
  })
  const fp = fingerprint(gray, [])
  const wallMs = opts.wallMs ?? Math.round(tSec * 1000)
  return {
    pts: tSec,
    wall: wallMs,
    capturedAt: wallMs,
    ...(opts.seq !== undefined ? { seq: opts.seq } : {}),
    fp,
  }
}

describe('projectCropToRegion', () => {
  it('projects a commentary camera crop into a subregion and drops oversized masks >= 0.45', () => {
    expect(projectCropToRegion(null, { x: 0, y: 0, w: 1, h: 1 })).toBeNull()
    expect(projectCropToRegion({ x: 0.75, y: 0.65, w: 0.2, h: 0.25 }, { x: 0, y: 0, w: 1, h: 1 }))
      .toEqual({ x: 0.75, y: 0.65, w: 0.2, h: 0.25 })
    expect(projectCropToRegion({ x: 0.5, y: 0.5, w: 0.25, h: 0.25 }, { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }))
      .toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 })
    // Area 0.45 hits MAX_SCENE_EXTRA_MASK_AREA ceiling and is dropped.
    expect(MAX_SCENE_EXTRA_MASK_AREA).toBe(0.45)
    expect(projectCropToRegion({ x: 0, y: 0, w: 0.9, h: 0.5 }, { x: 0, y: 0, w: 1, h: 1 })).toBeNull()
    // Area 0.42 is allowed so large webcam overlays still get masked.
    expect(projectCropToRegion({ x: 0, y: 0, w: 0.7, h: 0.6 }, { x: 0, y: 0, w: 1, h: 1 }))
      .toEqual({ x: 0, y: 0, w: 0.7, h: 0.6 })
  })
})

describe('AutoSwitchCommentaryController', () => {
  const baseInput = (patch: Partial<AutoSwitchStepInput>): AutoSwitchStepInput => ({
    at: 0,
    relation: 'matched',
    mainRole: 'official',
    enabled: true,
    backToOfficial: true,
    playable: true,
    canAutoRealign: false,
    suppressed: false,
    ...patch,
  })

  it('requires baseline, zero-precredit 6s divergence to switch, ignores 4s cutaways, and honors 5s dwell + 3s recovery', () => {
    const ctrl = new AutoSwitchCommentaryController()
    // 1. Establish baseline: first matched at t=0 anchors 0 ms, reaches 1500 ms at t=1500.
    expect(ctrl.step(baseInput({ at: 0, relation: 'matched' }))).toEqual({ type: 'none' })
    expect(ctrl.hasAlignedBaseline).toBe(false)
    expect(ctrl.step(baseInput({ at: 500, relation: 'matched' }))).toEqual({ type: 'none' })
    expect(ctrl.step(baseInput({ at: 1000, relation: 'matched' }))).toEqual({ type: 'none' })
    expect(ctrl.hasAlignedBaseline).toBe(false)
    expect(ctrl.step(baseInput({ at: BASELINE_MATCH_MS, relation: 'matched' }))).toEqual({ type: 'none' })
    expect(ctrl.hasAlignedBaseline).toBe(true)

    // 2. Brief 4 s replay cutaway must NOT switch.
    for (let t = 2000; t <= 6000; t += 500) {
      expect(ctrl.step(baseInput({ at: t, relation: 'diverged' }))).toEqual({ type: 'none' })
    }
    expect(ctrl.autoSwitched).toBe(false)
    // Matched resets diverged accumulation.
    expect(ctrl.step(baseInput({ at: 6500, relation: 'matched' }))).toEqual({ type: 'none' })

    // 3. Sustained 6 s divergence: first diverged sample at 7000 anchors 0 ms (zero pre-credit!),
    // so at 12500 (5500 ms elapsed) it still has NOT switched, and switches at 13000 (6000 ms elapsed).
    for (let t = 7000; t < 7000 + DIVERGE_SWITCH_MS; t += 500) {
      expect(ctrl.step(baseInput({ at: t, relation: 'diverged' }))).toEqual({ type: 'none' })
    }
    const switched = ctrl.step(baseInput({ at: 7000 + DIVERGE_SWITCH_MS, relation: 'diverged' }))
    expect(switched.type).toBe('switch')
    if (switched.type === 'switch') expect(switched.role).toBe('commentary')
    expect(ctrl.autoSwitched).toBe(true)

    // 4. Matched recovery requires BOTH 3 s continuous matched AND 5 s minimum dwell after switch (at 13000 -> dwell until 18000).
    for (let t = 13500; t < 13000 + MIN_DWELL_MS; t += 500) {
      expect(ctrl.step(baseInput({ at: t, mainRole: 'commentary', relation: 'matched' }))).toEqual({ type: 'none' })
    }
    const returned = ctrl.step(baseInput({ at: 13000 + MIN_DWELL_MS, mainRole: 'commentary', relation: 'matched' }))
    expect(returned.type).toBe('switch')
    if (returned.type === 'switch') expect(returned.role).toBe('official')
    expect(ctrl.autoSwitched).toBe(false)

    // 5. Within PINGPONG_WINDOW_MS (20 s), re-switching needs DIVERGE_SWITCH_MS + RESWITCH_HYSTERESIS_MS (9 s).
    const startReswitch = 18500
    expect(startReswitch - 18000).toBeLessThan(PINGPONG_WINDOW_MS)
    for (let t = startReswitch; t < startReswitch + DIVERGE_SWITCH_MS + RESWITCH_HYSTERESIS_MS; t += 500) {
      expect(ctrl.step(baseInput({ at: t, mainRole: 'official', relation: 'diverged' }))).toEqual({ type: 'none' })
    }
    const reswitched = ctrl.step(baseInput({
      at: startReswitch + DIVERGE_SWITCH_MS + RESWITCH_HYSTERESIS_MS,
      mainRole: 'official',
      relation: 'diverged',
    }))
    expect(reswitched.type).toBe('switch')
  })

  it('enforces strict continuous timers (interrupted by uncertain/insufficient/drifted/gap > MAX_STEP_MS)', () => {
    const ctrl = new AutoSwitchCommentaryController()
    ctrl.markAligned()
    // Switch to commentary cleanly.
    for (let t = 0; t <= DIVERGE_SWITCH_MS; t += 500) {
      ctrl.step(baseInput({ at: t, relation: 'diverged' }))
    }
    expect(ctrl.autoSwitched).toBe(true)

    // Advance past dwell, accumulate 2500 ms matched, then 1 uncertain sample resets matchedRecoverSince completely!
    let t = DIVERGE_SWITCH_MS + MIN_DWELL_MS + 1000
    for (let i = 0; i < 6; i++, t += 500) {
      // 0, 500, 1000, 1500, 2000, 2500 ms -> not yet 3000 ms
      expect(ctrl.step(baseInput({ at: t, mainRole: 'commentary', relation: 'matched' }))).toEqual({ type: 'none' })
    }
    // Uncertain interrupts strict continuity.
    expect(ctrl.step(baseInput({ at: t, mainRole: 'commentary', relation: 'uncertain' }))).toEqual({ type: 'none' })
    t += 500
    // Must accumulate a FULL 3000 ms again (not just 500 ms).
    for (let elapsed = 0; elapsed < RECOVER_SWITCH_MS; elapsed += 500, t += 500) {
      expect(ctrl.step(baseInput({ at: t, mainRole: 'commentary', relation: 'matched' }))).toEqual({ type: 'none' })
    }
    const back = ctrl.step(baseInput({ at: t, mainRole: 'commentary', relation: 'matched' }))
    expect(back.type).toBe('switch')

    // Gap > MAX_STEP_MS also clears accumulation.
    ctrl.markAligned()
    expect(ctrl.step(baseInput({ at: 50_000, relation: 'diverged' }))).toEqual({ type: 'none' })
    expect(ctrl.step(baseInput({ at: 50_500, relation: 'diverged' }))).toEqual({ type: 'none' })
    // Gap of MAX_STEP_MS + 100 clears divergedMs and re-anchors at 0.
    expect(ctrl.step(baseInput({ at: 50_500 + MAX_STEP_MS + 100, relation: 'diverged' }))).toEqual({ type: 'none' })
    const anchor = 50_500 + MAX_STEP_MS + 100
    for (let dt = 500; dt < DIVERGE_SWITCH_MS; dt += 500) {
      expect(ctrl.step(baseInput({ at: anchor + dt, relation: 'diverged' }))).toEqual({ type: 'none' })
    }
    expect(ctrl.step(baseInput({ at: anchor + DIVERGE_SWITCH_MS, relation: 'diverged' })).type).toBe('switch')
  })

  it('decouples resetObservation from autoSwitched ownership and never shortens an active cooldown', () => {
    const ctrl = new AutoSwitchCommentaryController()
    ctrl.markAligned()
    for (let t = 0; t <= DIVERGE_SWITCH_MS; t += 500) {
      ctrl.step(baseInput({ at: t, relation: 'diverged' }))
    }
    expect(ctrl.autoSwitched).toBe(true)
    const episodeBefore = ctrl.episodeId

    // Stall/reconnect calls resetObservation -> preserves autoSwitched & episodeId, installs 3s cooldown.
    const stallAt = 15_000
    ctrl.resetObservation(stallAt, RESET_COOLDOWN_MS)
    expect(ctrl.autoSwitched).toBe(true)
    expect(ctrl.episodeId).toBe(episodeBefore)
    expect(ctrl.inCooldown(stallAt + 1000)).toBe(true)

    // Crop edit calls resetObservation(now, 0) -> MUST NOT shorten the active 3 s stall cooldown!
    ctrl.resetObservation(stallAt + 1000, 0)
    expect(ctrl.inCooldown(stallAt + 2500)).toBe(true)
    expect(ctrl.inCooldown(stallAt + RESET_COOLDOWN_MS)).toBe(false)

    // Once cooldown expires and matched sustains 3 s, reliably switches back to official!
    const resumeAt = stallAt + RESET_COOLDOWN_MS
    for (let dt = 0; dt < RECOVER_SWITCH_MS; dt += 500) {
      expect(ctrl.step(baseInput({ at: resumeAt + dt, mainRole: 'commentary', relation: 'matched' }))).toEqual({ type: 'none' })
    }
    const returned = ctrl.step(baseInput({ at: resumeAt + RECOVER_SWITCH_MS, mainRole: 'commentary', relation: 'matched' }))
    expect(returned.type).toBe('switch')
    if (returned.type === 'switch') expect(returned.role).toBe('official')
  })

  it('bounds episode realign attempts, enforces retry backoff even after no-op succeeded, refunds not-started, and protects newer cooldowns', () => {
    const ctrl = new AutoSwitchCommentaryController()
    ctrl.markAligned()
    for (let t = 0; t <= DIVERGE_SWITCH_MS; t += 500) {
      ctrl.step(baseInput({ at: t, relation: 'diverged' }))
    }
    expect(ctrl.autoSwitched).toBe(true)

    const feedDrifted = (startAt: number) => {
      let action = ctrl.step(baseInput({ at: startAt, mainRole: 'commentary', relation: 'drifted', canAutoRealign: true }))
      for (let dt = 500; dt <= RECOVER_SWITCH_MS; dt += 500) {
        action = ctrl.step(baseInput({ at: startAt + dt, mainRole: 'commentary', relation: 'drifted', canAutoRealign: true }))
      }
      return action
    }

    // Attempt 1 starts, then settles as 'not-started' -> refunded!
    const r0 = feedDrifted(20_000)
    expect(r0.type).toBe('realign')
    if (r0.type === 'realign') {
      ctrl.onRealignOutcome(r0.token, 'not-started', 23_100)
    }

    // Attempt 1 (real) starts, a newer stall cooldown arrives during run, then finishes 'succeeded' ->
    // newer cooldown MUST NOT be cleared because startCooldownEpoch mismatches!
    const r1 = feedDrifted(24_000)
    expect(r1.type).toBe('realign')
    if (r1.type === 'realign') {
      ctrl.resetObservation(27_200, RESET_COOLDOWN_MS)
      ctrl.onRealignOutcome(r1.token, 'succeeded', 27_500, {
        allowMarkAligned: true,
        startCooldownEpoch: r1.startCooldownEpoch,
      })
      expect(ctrl.inCooldown(29_000)).toBe(true)
    }

    // Even after 'succeeded', persistent 'drifted' MUST obey REALIGN_RETRY_COOLDOWN_MS (15 s).
    expect(feedDrifted(31_000)).toEqual({ type: 'none' })

    // After 15 s retry cooldown, attempt 2 fires.
    const r2 = feedDrifted(27_500 + REALIGN_RETRY_COOLDOWN_MS)
    expect(r2.type).toBe('realign')
    if (r2.type === 'realign') {
      ctrl.onRealignOutcome(r2.token, 'failed', 27_500 + REALIGN_RETRY_COOLDOWN_MS + 3500)
    }

    // Budget MAX_AUTO_REALIGN_ATTEMPTS (2) exhausted -> emits DRIFT_REMINDER_TOAST once!
    expect(MAX_AUTO_REALIGN_ATTEMPTS).toBe(2)
    const reminder = feedDrifted(70_000)
    expect(reminder).toEqual({ type: 'notify', toast: DRIFT_REMINDER_TOAST })
    // Subsequent drifted windows do not spam toast.
    expect(feedDrifted(80_000)).toEqual({ type: 'none' })
  })

  it('respects manual override (cleared only by 3s continuous matched, never drifted) and silent release when backToOfficial is false', () => {
    const ctrl = new AutoSwitchCommentaryController()
    ctrl.markAligned()
    for (let t = 0; t <= DIVERGE_SWITCH_MS; t += 500) {
      ctrl.step(baseInput({ at: t, relation: 'diverged' }))
    }
    // User switches back to official manually -> manualOverride latched.
    ctrl.onManualRoleChange('official')
    expect(ctrl.autoSwitched).toBe(false)

    // Drifted never clears manualOverride, and diverged does not re-switch while manualOverride active.
    for (let t = 10_000; t <= 18_000; t += 500) {
      expect(ctrl.step(baseInput({ at: t, relation: 'drifted' }))).toEqual({ type: 'none' })
    }
    for (let t = 18_500; t <= 26_000; t += 500) {
      expect(ctrl.step(baseInput({ at: t, relation: 'diverged' }))).toEqual({ type: 'none' })
    }

    // 3 s continuous matched clears manualOverride; subsequent 6 s diverged switches again.
    for (let t = 26_500; t <= 26_500 + RECOVER_SWITCH_MS; t += 500) {
      ctrl.step(baseInput({ at: t, relation: 'matched' }))
    }
    const base = 30_000
    for (let dt = 0; dt < DIVERGE_SWITCH_MS; dt += 500) {
      expect(ctrl.step(baseInput({ at: base + dt, relation: 'diverged' }))).toEqual({ type: 'none' })
    }
    expect(ctrl.step(baseInput({ at: base + DIVERGE_SWITCH_MS, relation: 'diverged' })).type).toBe('switch')
    expect(ctrl.autoSwitched).toBe(true)

    // With backToOfficial = false, 3 s matched silently clears autoSwitched without returning a switch action.
    for (let dt = 0; dt <= RECOVER_SWITCH_MS; dt += 500) {
      expect(ctrl.step(baseInput({
        at: base + DIVERGE_SWITCH_MS + MIN_DWELL_MS + dt,
        mainRole: 'commentary',
        backToOfficial: false,
        relation: 'matched',
      }))).toEqual({ type: 'none' })
    }
    expect(ctrl.autoSwitched).toBe(false)
  })

  it('resolves presets and custom timing cleanly and honors custom diverge/recover/dwell durations in step()', () => {
    const balanced = resolveAutoSwitchSensitivity({ preset: 'balanced' })
    expect(balanced).toMatchObject({
      preset: 'balanced',
      visual: DEFAULT_SCENE_SENSITIVITY,
      divergeSeconds: 6,
      recoverSeconds: 3,
      divergeSwitchMs: DIVERGE_SWITCH_MS,
      recoverSwitchMs: RECOVER_SWITCH_MS,
      minDwellMs: MIN_DWELL_MS,
      reswitchHysteresisMs: RESWITCH_HYSTERESIS_MS,
    })

    const sensitive = resolveAutoSwitchSensitivity({ preset: 'sensitive' })
    expect(sensitive.visual).toBe(AUTO_SWITCH_SENSITIVITY_PRESETS.sensitive.visual)
    expect(sensitive.divergeSwitchMs).toBe(3000)
    expect(sensitive.recoverSwitchMs).toBe(2000)
    expect(sensitive.minDwellMs).toBe(2500)
    expect(sensitive.reswitchHysteresisMs).toBe(1500)

    const conservative = resolveAutoSwitchSensitivity({ preset: 'conservative' })
    expect(conservative.visual).toBe(AUTO_SWITCH_SENSITIVITY_PRESETS.conservative.visual)
    expect(conservative.divergeSwitchMs).toBe(9000)
    expect(conservative.recoverSwitchMs).toBe(4000)

    const customFast = resolveAutoSwitchSensitivity(normalizeAutoSwitchSensitivity({
      preset: 'custom',
      visual: 85,
      divergeSeconds: 2.5,
      recoverSeconds: 1.5,
    }))
    expect(customFast.divergeSwitchMs).toBe(2500)
    expect(customFast.recoverSwitchMs).toBe(1500)

    const ctrl = new AutoSwitchCommentaryController()
    ctrl.markAligned()
    const timing = {
      divergeSwitchMs: customFast.divergeSwitchMs,
      recoverSwitchMs: customFast.recoverSwitchMs,
      minDwellMs: customFast.minDwellMs,
      reswitchHysteresisMs: customFast.reswitchHysteresisMs,
    }
    for (let t = 0; t < 2500; t += 500) {
      expect(ctrl.step(baseInput({ at: t, relation: 'diverged', timing }))).toEqual({ type: 'none' })
    }
    const switched = ctrl.step(baseInput({ at: 2500, relation: 'diverged', timing }))
    expect(switched.type).toBe('switch')
    if (switched.type === 'switch') expect(switched.role).toBe('commentary')

    // Return after dwell + 1.5 s continuous matched (faster than default 5 s dwell / 3 s recovery).
    const recoverStart = 2500 + customFast.minDwellMs
    for (let dt = 0; dt < 1500; dt += 500) {
      expect(ctrl.step(baseInput({ at: recoverStart + dt, mainRole: 'commentary', relation: 'matched', timing }))).toEqual({ type: 'none' })
    }
    const returned = ctrl.step(baseInput({ at: recoverStart + 1500, mainRole: 'commentary', relation: 'matched', timing }))
    expect(returned.type).toBe('switch')
    if (returned.type === 'switch') expect(returned.role).toBe('official')
  })
})

describe('evaluateSceneRelation & comparePair invariants', () => {
  it('detects flat-color luma divergence under a 0.42 commentary mask using exact common-visible-pixel luma', () => {
    const dark = makeDynamicFrame(1, 0, { flatLuma: 20 })
    const bright = makeDynamicFrame(1, 0, { flatLuma: 235 })
    // Mask covers top-left 0.7 x 0.6 = 0.42 of the frame.
    const comp = comparePair(dark.fp, bright.fp, [{ x: 0, y: 0, width: 0.7, height: 0.6 }])
    expect(comp).not.toBeNull()
    expect(comp!.luma).toBeGreaterThan(0.7)

    // Missing luma evidence (stripped `mean` on both OR just one side, even with `luma` present) must return null.
    const noMeanDark = { hashes: dark.fp.hashes, detail: dark.fp.detail, valid: dark.fp.valid, luma: dark.fp.luma }
    const noMeanBright = { hashes: bright.fp.hashes, detail: bright.fp.detail, valid: bright.fp.valid, luma: bright.fp.luma }
    expect(comparePair(noMeanDark, noMeanBright, [{ x: 0, y: 0, width: 0.7, height: 0.6 }])).toBeNull()
    expect(comparePair(dark.fp, noMeanBright, [{ x: 0, y: 0, width: 0.7, height: 0.6 }])).toBeNull()
    expect(comparePair(noMeanDark, bright.fp)).toBeNull()
  })

  it('completes a full 75s (376 frames x 2 @ 5fps) same-luma diverged scan within default 40ms budget and budgets coverage work', () => {
    const histA: TimedHashFrame[] = []
    const histB: TimedHashFrame[] = []
    for (let i = 0; i < 376; i++) {
      const pts = i * 0.2
      const wall = 100_000 + i * 200
      const grayA = makePatternGray((x, y) =>
        128 + 80 * Math.sin((x + i * 5.7) * 0.19) * Math.cos((y + i * 3.1) * 0.17),
      )
      const grayB = makePatternGray((x, y) =>
        128 + 80 * Math.sign(Math.sin((x - y + i * 7.3) * 0.23)) * Math.cos((x + y - i * 4.1) * 0.13),
      )
      histA.push({ pts, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(grayA) })
      histB.push({ pts, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(grayB) })
    }
    const liveA = histA.slice(-60)
    const liveB = histB.slice(-60)
    // Verify deterministic work/call budget and bounded budget-check ticks under default 40ms budget
    // (avoids flaky OS thread preemption on contended shared CI runners with --maxWorkers=4).
    let simMs = 0
    const deterministicRel = evaluateSceneRelation(liveA, liveB, {
      historyA: histA,
      historyB: histB,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: liveA.at(-1)!.wall,
      monotonicNow: () => { simMs += 0.2; return simMs },
    })
    expect(deterministicRel.status).toBe('diverged')
    expect(deterministicRel.budgeted).toBeUndefined()

    // Also verify real wall-clock completion stays far below any pathological O(N^2) regression.
    const rel = evaluateSceneRelation(liveA, liveB, {
      historyA: histA,
      historyB: histB,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: liveA.at(-1)!.wall,
      maxWorkMs: 500,
    })
    expect(rel.status).toBe('diverged')
    expect(rel.budgeted).toBeUndefined()

    // Verify work budget also bounds chain/coverage phases when wall clock exceeds maxWorkMs.
    let fakeMs = 0
    const budgeted = evaluateSceneRelation(liveA, liveB, {
      historyA: histA,
      historyB: histB,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: liveA.at(-1)!.wall,
      maxWorkMs: 1,
      monotonicNow: () => { fakeMs += 0.2; return fakeMs },
    })
    expect(budgeted.status).toBe('insufficient')
    expect(budgeted.budgeted).toBe(true)
  })

  it('extracts verifiedMapping from 29.97fps (~15fps captured) matched streams spanning >= 500ms without autoSync', () => {
    const dt = 2 / 29.97 // ~66.733 ms per captured frame at 29.97 fps
    const official: TimedHashFrame[] = []
    const commentary: TimedHashFrame[] = []
    for (let i = 0; i < 24; i++) {
      const pts = 10 + i * dt
      const wall = 50_000 + Math.round(i * dt * 1000)
      const frame = makeDynamicFrame(pts, pts, { wallMs: wall, seq: i + 1 })
      official.push(frame)
      commentary.push({ ...frame, pts: pts + 1.25 })
    }
    const matched = evaluateSceneRelation(official, commentary, {
      historyA: official,
      historyB: commentary,
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(matched.status).toBe('matched')
    expect(matched.verifiedMapping).toBeDefined()
    expect(matched.verifiedMapping!.delta).toBeCloseTo(-1.25, 2)

    // Subsequent divergence immediately uses that verifiedMapping without ever running autoSync!
    const divA: TimedHashFrame[] = []
    const divB: TimedHashFrame[] = []
    for (let i = 0; i < 24; i++) {
      const pts = 12 + i * dt
      const wall = 52_000 + Math.round(i * dt * 1000)
      divA.push(makeDynamicFrame(pts, pts, { wallMs: wall, seq: 100 + i }))
      divB.push(makeDynamicFrame(pts + 1.25, pts + 1.25, { wallMs: wall, seq: 100 + i, differentScene: true }))
    }
    const diverged = evaluateSceneRelation(divA, divB, {
      historyA: [...official, ...divA],
      historyB: [...commentary, ...divB],
      verifiedMapping: matched.verifiedMapping,
      requireVerifiedMapping: true,
      nowWall: divA.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(diverged.status).toBe('diverged')
  })

  it('handles mixed-rate dense short window (75s @ 5fps + 4s @ 15fps + 8s @ 60fps) within the 12,000 call budget without missing drifted bursts', () => {
    const makeA = (seed: number) => makePatternGray((x, y) =>
      128 + 80 * Math.sin((x + seed * 5.7) * 0.19) * Math.cos((y + seed * 3.1) * 0.17),
    )
    const makeB = (seed: number) => makePatternGray((x, y) =>
      128 + 80 * Math.sign(Math.sin((x - y + seed * 7.3) * 0.23)) * Math.cos((x + y - seed * 4.1) * 0.13),
    )
    const histA: TimedHashFrame[] = []
    const histB: TimedHashFrame[] = []
    let seq = 1
    for (let i = 0; i < 376; i++) {
      const pts = i * 0.2
      const wall = 100_000 + i * 200
      histA.push({ pts, wall, capturedAt: wall, seq: seq++, fp: fingerprint(makeA(pts)) })
      histB.push({ pts, wall, capturedAt: wall, seq: seq++, fp: fingerprint(makeB(pts)) })
    }
    const liveA: TimedHashFrame[] = []
    const liveB: TimedHashFrame[] = []
    const tStart = 63.0
    for (let i = 0; i < 60; i++) {
      const pts = tStart + i / 15
      const wall = 100_000 + pts * 1000
      liveA.push({ pts, wall, capturedAt: wall, seq: seq++, fp: fingerprint(makeA(pts)) })
      liveB.push({ pts, wall, capturedAt: wall, seq: seq++, fp: fingerprint(makeB(pts)) })
    }
    for (let i = 0; i < 480; i++) {
      const pts = tStart + 4 + i / 60
      const wall = 100_000 + pts * 1000
      liveA.push({ pts, wall, capturedAt: wall, seq: seq++, fp: fingerprint(makeA(pts)) })
      liveB.push({ pts, wall, capturedAt: wall, seq: seq++, fp: fingerprint(makeB(pts)) })
    }

    // Fixed clock strictly tests the default 12,000 comparison call cap!
    const diverged = evaluateSceneRelation(liveA, liveB, {
      historyA: histA,
      historyB: histB,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: liveA.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(diverged.status).toBe('diverged')
    expect(diverged.budgeted).toBeUndefined()

    // Drifted match hidden inside the 60 fps burst must NEVER be pruned (zero false negatives).
    const driftedB = liveB.map((f, idx) => idx >= liveB.length - 90
      ? { ...f, fp: fingerprint(makeA(f.pts - 3.0)) }
      : f)
    const drifted = evaluateSceneRelation(liveA, driftedB, {
      historyA: histA,
      historyB: histB,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: liveA.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(drifted.status).toBe('drifted')
  })

  it('detects shifted match straddling a 0.3s bin boundary (2.84s / 2.86s) via overlapping windows', () => {
    const official: TimedHashFrame[] = []
    const commentary: TimedHashFrame[] = []
    for (let i = 0; i < 40; i++) {
      const t = 10 + i * 0.2
      const wall = Math.round(t * 1000)
      official.push(makeDynamicFrame(t, t, { wallMs: wall, seq: i + 1 }))
      // Commentary shows the same broadcast delayed by ~2.85 s (alternating 2.84 / 2.86 jitter).
      const jitter = i % 2 === 0 ? 2.84 : 2.86
      commentary.push(makeDynamicFrame(t, t - jitter, { wallMs: wall, seq: i + 1 }))
    }
    const rel = evaluateSceneRelation(official.slice(-15), commentary.slice(-15), {
      historyA: official,
      historyB: commentary,
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(rel.status).toBe('drifted')
  })

  it('returns uncertain (not drifted) when a shifted match is completely static', () => {
    const official: TimedHashFrame[] = []
    const commentary: TimedHashFrame[] = []
    for (let i = 0; i < 30; i++) {
      const t = 20 + i * 0.2
      const wall = Math.round(t * 1000)
      // Commentary currently shows a static scene that official showed 3 s earlier, while official moved on.
      const offPhase = i < 20 ? 1.5 : 10 + i * 0.9
      const comPhase = 1.5 // completely static
      official.push(makeDynamicFrame(t, offPhase, { wallMs: wall, seq: i + 1, differentScene: i >= 20 }))
      commentary.push(makeDynamicFrame(t, comPhase, { wallMs: wall, seq: i + 1 }))
    }
    const rel = evaluateSceneRelation(official.slice(-10), commentary.slice(-10), {
      historyA: official,
      historyB: commentary,
      nowWall: official.at(-1)!.wall,
      verifiedMapping: { delta: 0, uncertainty: 0.2 },
      monotonicNow: () => 0,
    })
    expect(rel.status).toBe('uncertain')
  })

  it('rejects diverged as insufficient when continuous mapped coverage has an interior hole or mapping is missing', () => {
    const official: TimedHashFrame[] = []
    const commentary: TimedHashFrame[] = []
    // Recent live tails at pts 60.0..61.6 (different scenes)
    for (let i = 0; i < 9; i++) {
      const t = 60 + i * 0.2
      const wall = Math.round(t * 1000)
      official.push(makeDynamicFrame(t, t, { wallMs: wall, seq: 100 + i }))
      commentary.push(makeDynamicFrame(t, t, { wallMs: wall, seq: 100 + i, differentScene: true }))
    }

    // 1. Without verifiedMapping + large appliedOffset -> MUST return insufficient (never false diverged).
    const noMapping = evaluateSceneRelation(official, commentary, {
      historyA: official,
      historyB: commentary,
      appliedOffsetSeconds: 45,
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(noMapping.status).toBe('insufficient')

    // 2. With verifiedMapping = { delta: 10, uncertainty: 0.5 }, historyB only covers [49.0..50.6] (gap around delta=10.5 -> pts 50.0..51.6 missing at right edge).
    const sparseHistoryB: TimedHashFrame[] = []
    for (let i = 0; i < 6; i++) {
      const pts = 49.0 + i * 0.2
      sparseHistoryB.push(makeDynamicFrame(pts, pts, { wallMs: Math.round(pts * 1000), seq: i + 1, differentScene: true }))
    }
    const hole = evaluateSceneRelation(official, commentary, {
      historyA: official,
      historyB: sparseHistoryB,
      verifiedMapping: { delta: 10, uncertainty: 0.5 },
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(hole.status).toBe('insufficient')

    // 3. When continuous coverage across [10 - 0.5, 10 + 0.5] IS present, accurately declares diverged!
    const fullHistoryB: TimedHashFrame[] = []
    for (let i = 0; i < 25; i++) {
      const pts = 48.0 + i * 0.2
      fullHistoryB.push(makeDynamicFrame(pts, pts, { wallMs: Math.round(pts * 1000), seq: i + 1, differentScene: true }))
    }
    const covered = evaluateSceneRelation(official, commentary, {
      historyA: official,
      historyB: fullHistoryB,
      verifiedMapping: { delta: 10, uncertainty: 0.5 },
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(covered.status).toBe('diverged')
  })

  it('preserves 0.10s-phased frames with distinct seq when merging history + live buffer and honors minCapturedAt', () => {
    const historyA: TimedHashFrame[] = []
    const liveA: TimedHashFrame[] = []
    const historyB: TimedHashFrame[] = []
    const liveB: TimedHashFrame[] = []

    // History B holds even 0.2s grid (10.0, 10.2, ...), while liveB holds 0.10s-shifted post-rewind frames (10.1, 10.3, ...) with distinct seq.
    for (let i = 0; i < 20; i++) {
      const pts = 10 + i * 0.2
      historyB.push(makeDynamicFrame(pts, pts + 50, { wallMs: 5000 + i * 200, seq: i + 1, differentScene: true }))
      // Live B has the actual matching content shifted by 0.10s in PTS from historyB, at wall 20_000..23_800.
      const livePts = 10.1 + i * 0.2
      liveB.push(makeDynamicFrame(livePts, livePts, { wallMs: 20_000 + i * 200, seq: 100 + i }))
    }
    for (let i = 0; i < 10; i++) {
      const pts = 15.1 + i * 0.2
      // Official live frames match liveB's 0.10s-phased content shifted by 5.0 s!
      const frame = makeDynamicFrame(pts, pts - 5.0, { wallMs: 22_000 + i * 200, seq: 200 + i })
      historyA.push(frame)
      liveA.push(frame)
    }

    const rel = evaluateSceneRelation(liveA, liveB.slice(-10), {
      historyA,
      historyB: [...historyB, ...liveB],
      nowWall: 23_800,
      monotonicNow: () => 0,
    })
    expect(rel.status).toBe('drifted')

    // Setting minCapturedAt >= latest live frame timestamp filters all stale frames -> insufficient.
    const filtered = evaluateSceneRelation(liveA, liveB.slice(-10), {
      historyA,
      historyB: [...historyB, ...liveB],
      nowWall: 23_800,
      minCapturedAt: 23_800,
      monotonicNow: () => 0,
    })
    expect(filtered.status).toBe('insufficient')
  })

  it('R3-Medium #5: mixed-rate 855-frame window with single-block or all-block flicker stays within default 12,000 call budget', () => {
    const makeStripeFrame = (
      pts: number,
      wall: number,
      seq: number,
      vertical: boolean,
      period: number,
      flickerMode: 'one' | 'all',
    ): TimedHashFrame => {
      const gray = new Uint8Array(WIDTH * HEIGHT)
      const flip = (seq & 1) ? 90 : -90
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          const coord = vertical ? x : y
          const base = (coord % period) < (period / 2) ? 190 : 70
          const inBlock0 = x < 32 && y < 18
          const delta = flickerMode === 'all'
            ? (x < 64 ? flip : -flip)
            : (inBlock0 ? flip : 0)
          gray[y * WIDTH + x] = Math.max(0, Math.min(255, base + delta))
        }
      }
      return { pts, wall, seq, fp: fingerprint(gray) }
    }
    const buildMixed = (vertical: boolean, period: number, flickerMode: 'one' | 'all'): TimedHashFrame[] => {
      const frames: TimedHashFrame[] = []
      let seq = 1
      for (let i = 0; i < 375; i++) {
        const t = i * 0.2
        frames.push(makeStripeFrame(t, Math.round(t * 1000), seq++, vertical, period, flickerMode))
      }
      for (let i = 1; i <= 60; i++) {
        const t = 75 + i / 15
        frames.push(makeStripeFrame(t, Math.round(t * 1000), seq++, vertical, period, flickerMode))
      }
      for (let i = 1; i <= 420; i++) {
        const t = 79 + i / 60
        frames.push(makeStripeFrame(t, Math.round(t * 1000), seq++, vertical, period, flickerMode))
      }
      return frames
    }

    for (const [period, mode] of [[8, 'one'], [8, 'all'], [4, 'all']] as const) {
      const a = buildMixed(true, period, mode)
      const b = buildMixed(false, period, mode)
      const rel = evaluateSceneRelation(a, b, {
        historyA: a,
        historyB: b,
        appliedOffsetSeconds: 0,
        verifiedMapping: { delta: 0, uncertainty: 0.15 },
        monotonicNow: () => 0,
      })
      expect(rel.status).toBe('diverged')
      expect(rel.budgeted).not.toBe(true)
    }
  })

  it('R3-Medium #6: continuous coverage fallback is monotone when adding an extra decoy history frame with wider offset spread', () => {
    const fpA = makeDynamicFrame(1, 1).fp
    const fpB = makeDynamicFrame(2, 2, { differentScene: true }).fp
    // Official tail: 4 frames (needed = 3, minSpan = 0.5) at pts 100.0, 100.2, 100.4, 100.6.
    const official: TimedHashFrame[] = [
      { pts: 100.0, wall: 100_000, seq: 1, fp: fpA },
      { pts: 100.2, wall: 100_200, seq: 2, fp: fpA },
      { pts: 100.4, wall: 100_400, seq: 3, fp: fpA },
      { pts: 100.6, wall: 100_600, seq: 4, fp: fpA },
    ]
    // Commentary live tail at 100.0..100.6 plus mapped history around 70.0..70.6 for appliedOffset = 30 s.
    const baseHistoryB: TimedHashFrame[] = [
      { pts: 70.00, wall: 70_000, seq: 1, fp: fpB },
      { pts: 70.20, wall: 70_200, seq: 2, fp: fpB },
      { pts: 70.39, wall: 70_390, seq: 3, fp: fpB }, // offset 30.21 for official[3]=100.6 -> valid chain [30.00, 30.00, 30.21], spread 0.21 <= 0.35!
      { pts: 100.0, wall: 100_000, seq: 10, fp: fpB },
      { pts: 100.2, wall: 100_200, seq: 11, fp: fpB },
      { pts: 100.4, wall: 100_400, seq: 12, fp: fpB },
      { pts: 100.6, wall: 100_600, seq: 13, fp: fpB },
    ]
    // Adding ONE decoy history frame at pts 70.18 creates offset 29.82 for official[0]=100.0 (spread 30.21 - 29.82 = 0.39 > 0.35).
    // The old single-chain DP kept [29.82, 30.00] at ti=1 and dropped extendable [30.00, 30.00], flipping diverged -> insufficient!
    const withDecoyHistoryB: TimedHashFrame[] = [
      baseHistoryB[0]!,
      { pts: 70.18, wall: 70_180, seq: 99, fp: fpB },
      ...baseHistoryB.slice(1),
    ]
    const liveB = baseHistoryB.slice(3)
    const opts = {
      historyA: official,
      appliedOffsetSeconds: 30,
      verifiedMapping: { delta: 30, uncertainty: 0.2 },
      nowWall: 100_600,
      monotonicNow: () => 0,
    }
    const withoutDecoy = evaluateSceneRelation(official, liveB, { ...opts, historyB: baseHistoryB })
    const withDecoy = evaluateSceneRelation(official, liveB, { ...opts, historyB: withDecoyHistoryB })
    expect(withoutDecoy.status).toBe('diverged')
    expect(withDecoy.status).toBe('diverged')
    expect(withDecoy.budgeted).not.toBe(true)
  })

  it('R4-High #1: singleton lower-bound pruning preserves per-block indices and detects 8s drifted match when first two blocks are inverted', () => {
    const makePattern = (seed: number, invertFirstTwoBlocks: boolean, altOffset: number): ReturnType<typeof fingerprint> => {
      const gray = new Uint8Array(WIDTH * HEIGHT)
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          const inFirstTwoBlocks = x < 64 && y < 24
          const base = inFirstTwoBlocks
            ? Math.round(128 + 60 * Math.sin(x * 0.45) + 40 * Math.cos(y * 0.45))
            : Math.round(
                128
                + 55 * Math.sin((x + seed * 9 + altOffset * 13) * 0.27)
                + 45 * Math.cos((y + seed * 7 - altOffset * 11) * 0.31),
              )
          const val = invertFirstTwoBlocks && inFirstTwoBlocks ? 255 - base : base
          gray[y * WIDTH + x] = Math.max(0, Math.min(255, val))
        }
      }
      return fingerprint(gray)
    }

    // Build 12 s of rapidly-changing dynamic scenes on both sides so consecutive frames differ (forcing singleton chunks!),
    // with official live tail at pts 18.0..19.6 matching commentary history at pts 10.0..11.6 (8 s drift!)
    // except the first two blocks (trimmed by 20% trim = 3) are inverted!
    const historyA: TimedHashFrame[] = []
    const historyB: TimedHashFrame[] = []
    let seq = 1
    for (let i = 0; i < 100; i++) {
      const t = i * 0.2
      const wall = Math.round(t * 1000)
      // At t >= 10.0 and t <= 11.8, commentary shows the exact scene that official will show 8 s later (t = 18.0..19.8)!
      const isDriftedWindowB = t >= 9.99 && t <= 11.81
      const isDriftedWindowA = t >= 17.99 && t <= 19.81
      const fpA = isDriftedWindowA
        ? makePattern(Math.round((t - 8.0) * 10), true, 0)
        : makePattern(i * 3 + 500, false, i & 1)
      const fpB = isDriftedWindowB
        ? makePattern(Math.round(t * 10), false, 0)
        : makePattern(i * 5 + 900, false, (i & 1) + 2)
      historyA.push({ pts: t, wall, seq: seq, fp: fpA })
      historyB.push({ pts: t, wall, seq: seq, fp: fpB })
      seq++
    }
    const liveA = historyA.slice(-10)
    const liveB = historyB.slice(-10)
    const rel = evaluateSceneRelation(liveA, liveB, {
      historyA,
      historyB,
      appliedOffsetSeconds: 0,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: liveA.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(rel.status).toBe('drifted')
    expect(rel.budgeted).not.toBe(true)
    expect(Math.abs((rel.shiftedEvidence?.offsetSeconds ?? 0) - 8)).toBeLessThan(0.25)
  })

  it('maintains exact standard thresholds at 50, monotonic deadbands across 0..100, and sensitivity-driven scene classification', () => {
    const std = resolveSceneThresholds(50)
    expect(std).toMatchObject({
      sameCoarse: 0.26,
      sameDetail: 0.058,
      sameLuma: 0.20,
      sameTightDetail: 0.032,
      sameTightLuma: 0.09,
      shiftedCoarse: 0.24,
      shiftedDetail: 0.052,
      shiftedLuma: 0.18,
      shiftedTightDetail: 0.028,
      shiftedTightLuma: 0.07,
      divergeCoarse: 0.33,
      divergeDetail: 0.068,
      divergeStrongDetail: 0.095,
      divergeLuma: 0.26,
    })

    let prev = resolveSceneThresholds(0)
    for (let s = 0; s <= 100; s += 5) {
      const t = resolveSceneThresholds(s)
      expect(t.shiftedCoarse).toBeLessThan(t.sameCoarse)
      expect(t.sameCoarse).toBeLessThan(t.divergeCoarse)
      expect(t.shiftedDetail).toBeLessThan(t.sameDetail)
      expect(t.sameDetail).toBeLessThan(t.divergeDetail)
      expect(t.divergeDetail).toBeLessThan(t.divergeStrongDetail)
      expect(t.shiftedLuma).toBeLessThan(t.sameLuma)
      expect(t.sameLuma).toBeLessThan(t.divergeLuma)
      expect(t.shiftedTightDetail).toBeLessThan(t.shiftedDetail)
      expect(t.shiftedTightLuma).toBeLessThan(t.shiftedLuma)
      expect(t.sameTightDetail).toBeLessThan(t.sameDetail)
      expect(t.sameTightLuma).toBeLessThan(t.sameLuma)
      if (s > 0) {
        expect(t.sameCoarse).toBeLessThanOrEqual(prev.sameCoarse)
        expect(t.sameDetail).toBeLessThanOrEqual(prev.sameDetail)
        expect(t.divergeDetail).toBeLessThanOrEqual(prev.divergeDetail)
        expect(t.divergeStrongDetail).toBeLessThanOrEqual(prev.divergeStrongDetail)
        expect(t.divergeLuma).toBeLessThanOrEqual(prev.divergeLuma)
      }
      prev = t
    }

    // 1. Moderate luminance shift (+56 / 255 ≈ 0.22): conservative (0) -> matched, standard (50) -> uncertain, sensitive (100) -> diverged.
    const official: TimedHashFrame[] = []
    const lumaDiff: TimedHashFrame[] = []
    const detailDiff: TimedHashFrame[] = []
    for (let i = 0; i < 10; i++) {
      const t = 10 + i * 0.2
      const wall = Math.round(t * 1000)
      const baseGray = makePatternGray((x, y) => {
        const nx = x / WIDTH
        const ny = y / HEIGHT
        return 95 + 45 * Math.sin((nx * 6 + t * 0.65) * Math.PI) + 35 * Math.cos((ny * 4.5 - t * 0.45) * Math.PI)
      })
      const brightGray = makePatternGray((x, y) => {
        const nx = x / WIDTH
        const ny = y / HEIGHT
        return 95 + 56 + 45 * Math.sin((nx * 6 + t * 0.65) * Math.PI) + 35 * Math.cos((ny * 4.5 - t * 0.45) * Math.PI)
      })
      const texturedGray = makePatternGray((x, y) => {
        const nx = x / WIDTH
        const ny = y / HEIGHT
        const base = 95 + 45 * Math.sin((nx * 6 + t * 0.65) * Math.PI) + 35 * Math.cos((ny * 4.5 - t * 0.45) * Math.PI)
        // High-frequency overlay perturbation (~0.07 detail, low coarse/luma shift).
        const ripple = ((x ^ y) & 2) ? 18 : -18
        return base + ripple
      })
      official.push({ pts: t, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(baseGray) })
      lumaDiff.push({ pts: t, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(brightGray) })
      detailDiff.push({ pts: t, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(texturedGray) })
    }
    const commonLuma = {
      historyA: official,
      historyB: lumaDiff,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    }
    expect(evaluateSceneRelation(official, lumaDiff, { ...commonLuma, sensitivity: 0 }).status).toBe('matched')
    expect(evaluateSceneRelation(official, lumaDiff, { ...commonLuma, sensitivity: 50 }).status).toBe('uncertain')
    expect(evaluateSceneRelation(official, lumaDiff, { ...commonLuma, sensitivity: 100 }).status).toBe('diverged')

    // 2. Moderate detail perturbation (~0.07): conservative (0) -> matched, standard (50) -> uncertain, sensitive (100) -> diverged.
    const commonDetail = {
      historyA: official,
      historyB: detailDiff,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      nowWall: official.at(-1)!.wall,
      monotonicNow: () => 0,
    }
    expect(evaluateSceneRelation(official, detailDiff, { ...commonDetail, sensitivity: 0 }).status).toBe('matched')
    expect(evaluateSceneRelation(official, detailDiff, { ...commonDetail, sensitivity: 50 }).status).toBe('uncertain')
    expect(evaluateSceneRelation(official, detailDiff, { ...commonDetail, sensitivity: 100 }).status).toBe('diverged')

    // Zero-false-negative pruning budget also holds at sensitivity extremes (0 and 100).
    const histA: TimedHashFrame[] = []
    const histB: TimedHashFrame[] = []
    for (let i = 0; i < 376; i++) {
      const pts = i * 0.2
      const wall = 100_000 + i * 200
      const grayA = makePatternGray((x, y) =>
        128 + 80 * Math.sin((x + i * 5.7) * 0.19) * Math.cos((y + i * 3.1) * 0.17),
      )
      const grayB = makePatternGray((x, y) =>
        128 + 80 * Math.sign(Math.sin((x - y + i * 7.3) * 0.23)) * Math.cos((x + y - i * 4.1) * 0.13),
      )
      histA.push({ pts, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(grayA) })
      histB.push({ pts, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(grayB) })
    }
    for (const sensitivity of [0, 100] as const) {
      const rel = evaluateSceneRelation(histA.slice(-60), histB.slice(-60), {
        historyA: histA,
        historyB: histB,
        verifiedMapping: { delta: 0, uncertainty: 0.15 },
        sensitivity,
        nowWall: histA.at(-1)!.wall,
        monotonicNow: () => 0,
      })
      expect(rel.status).toBe('diverged')
      expect(rel.budgeted).toBeUndefined()
    }

    // Non-number inputs to resolveSceneThresholds fall back strictly to standard (50), never coercing null/false/'' to 0.
    for (const bad of [null, false, true, '', '100', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(resolveSceneThresholds(bad as unknown as number)).toEqual(std)
    }

    // Regression (High-1): fast same-group pruning and public comparePair use the exact same upper-trimmed mean,
    // so a 3 s drifted stream with split +27/+41 luma shift stays 'drifted' (never false 'diverged') at sensitivity=100.
    const driftA: TimedHashFrame[] = []
    const driftB: TimedHashFrame[] = []
    const makeDriftedGray = (phase: number, splitLift: boolean) => makePatternGray((x, y) => {
      const nx = x / WIDTH
      const ny = y / HEIGHT
      const base = 90
        + 40 * Math.sin((nx * 6 + phase * 0.85) * Math.PI)
        + 30 * Math.cos((ny * 4.5 - phase * 0.55) * Math.PI)
      return splitLift ? base + (x < WIDTH / 2 ? 27 : 41) : base
    })
    for (let i = 0; i < 40; i++) {
      const t = 10 + i * 0.2
      const wall = Math.round(t * 1000)
      driftA.push({ pts: t, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(makeDriftedGray(t, false)) })
      driftB.push({ pts: t, wall, capturedAt: wall, seq: i + 1, fp: fingerprint(makeDriftedGray(t - 3.0, true)) })
    }
    const driftedAtMax = evaluateSceneRelation(driftA.slice(-15), driftB.slice(-15), {
      historyA: driftA,
      historyB: driftB,
      verifiedMapping: { delta: 0, uncertainty: 0.15 },
      sensitivity: 100,
      nowWall: driftA.at(-1)!.wall,
      monotonicNow: () => 0,
    })
    expect(driftedAtMax.status).toBe('drifted')
    expect(driftedAtMax.budgeted).toBeUndefined()
  })
})
