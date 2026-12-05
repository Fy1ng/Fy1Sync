import { describe, expect, it } from 'vitest'
import {
  AUTO_RETURN_DELAY_MS,
  classifyOfficialHealth,
  ENTER_CONFIRM_TIMEOUT_MS,
  enterQuickSwitch,
  INITIAL_QUICK_SWITCH_STATE,
  isOfficialReadyForRecovery,
  mapManualInterventionReason,
  nextQuickSwitchTickMs,
  quickSwitchPipBadge,
  quickSwitchPromptModel,
  reconcileQuickSwitch,
  RECOVERY_STABLE_MS,
  shouldAutoReturnNow,
  surrenderQuickSwitch,
  type OfficialHealthInput,
  type ReconcileQuickSwitchInput,
} from './cameraQuickSwitch'

function baseHealth(patch: Partial<OfficialHealthInput> = {}): OfficialHealthInput {
  return {
    status: 'ready',
    buffering: false,
    paused: false,
    seeking: false,
    hasError: false,
    bufferState: 'ready',
    stallOngoing: false,
    loadingBusy: false,
    hasLoadProblem: false,
    ...patch,
  }
}

function baseReconcile(patch: Partial<ReconcileQuickSwitchInput> = {}): ReconcileQuickSwitchInput {
  const officialHealth = patch.officialHealth ?? classifyOfficialHealth(baseHealth())
  return {
    mainRole: 'commentary',
    officialStatus: 'ready',
    commentaryStatus: 'ready',
    officialLoadingBusy: false,
    officialPaused: false,
    officialSeeking: false,
    officialQualityBusy: false,
    officialCommercialBreak: false,
    officialHealth,
    sourceRevisions: { official: 1, commentary: 1 },
    autoSyncAuthorized: true,
    autoSyncEnabled: true,
    requestedOffsetSeconds: 0,
    playing: true,
    ...patch,
  }
}

describe('classifyOfficialHealth', () => {
  it('classifies empty, healthy, buffering, stalled, reconnecting, and error states with clear priority', () => {
    expect(classifyOfficialHealth(baseHealth({ status: 'empty', bufferState: null }))).toMatchObject({
      kind: 'empty',
      degraded: false,
      cameraHint: null,
      pipBadge: null,
    })
    expect(classifyOfficialHealth(baseHealth())).toMatchObject({
      kind: 'healthy',
      degraded: false,
      cameraHint: null,
      pipBadge: null,
    })
    // Brief seek transition must not raise a buffering alert.
    expect(classifyOfficialHealth(baseHealth({ buffering: true, seeking: true }))).toMatchObject({
      kind: 'healthy',
      degraded: false,
    })
    expect(classifyOfficialHealth(baseHealth({ buffering: true }))).toMatchObject({
      kind: 'buffering',
      degraded: true,
      cameraHint: '画面缓冲中 · 点击切到解说',
      pipBadge: '官方画面缓冲中',
      pipTone: 'warn',
    })
    expect(classifyOfficialHealth(baseHealth({ stallOngoing: true, buffering: true }))).toMatchObject({
      kind: 'stalled',
      degraded: true,
      cameraHint: '画面卡顿 · 点击切到解说',
      pipBadge: '官方画面卡顿',
      pipTone: 'warn',
    })
    expect(classifyOfficialHealth(baseHealth({ bufferState: 'reconnecting', stallOngoing: true }))).toMatchObject({
      kind: 'reconnecting',
      degraded: true,
      cameraHint: '画面重连中 · 点击切到解说',
      pipBadge: '官方画面重连中',
      pipTone: 'warn',
    })
    expect(classifyOfficialHealth(baseHealth({ status: 'error', hasError: true, bufferState: 'reconnecting' }))).toMatchObject({
      kind: 'error',
      degraded: true,
      cameraHint: '画面异常 · 点击切到解说',
      pipBadge: '官方画面异常',
      pipTone: 'error',
    })
  })
})

describe('camera quick-switch recovery state machine', () => {
  it('enters voluntary watching mode without auto-return when official is healthy', () => {
    const state = enterQuickSwitch({
      officialDegraded: false,
      sourceRevisions: { official: 1, commentary: 1 },
      autoSyncAuthorized: true,
      autoSyncEnabled: true,
      requestedOffsetSeconds: 0,
      playing: true,
    }, 100)
    const settled = reconcileQuickSwitch(state, baseReconcile(), 110)
    expect(settled.phase).toBe('watching')
    expect(settled.autoReturnEligible).toBe(false)
    expect(nextQuickSwitchTickMs(settled, true, 1000)).toBeNull()
    expect(quickSwitchPromptModel(settled, true)).toBeNull()
    expect(shouldAutoReturnNow(settled, baseReconcile(), 10_000)).toBe(false)
  })

  it('requires continuous stability before confirming recovery and resets on flicker', () => {
    const degraded = classifyOfficialHealth(baseHealth({ buffering: true }))
    const healthy = classifyOfficialHealth(baseHealth())
    let state = enterQuickSwitch({
      officialDegraded: true,
      sourceRevisions: { official: 1, commentary: 1 },
      autoSyncAuthorized: false,
      autoSyncEnabled: false,
      requestedOffsetSeconds: 0,
      playing: true,
    })
    expect(state.phase).toBe('waiting')
    expect(state.autoReturnEligible).toBe(false)

    // Healthy at t=1000 enters stabilizing; fractional remaining ms always rounds UP so setTimeout never fires early.
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, autoSyncAuthorized: false, autoSyncEnabled: false }), 1000.25)
    expect(state.phase).toBe('stabilizing')
    expect(nextQuickSwitchTickMs(state, true, 1200.5)).toBe(Math.ceil(RECOVERY_STABLE_MS - 200.25))

    // Brief flicker back to buffering resets stabilizing -> waiting.
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: degraded, autoSyncAuthorized: false, autoSyncEnabled: false }), 1800)
    expect(state.phase).toBe('waiting')
    expect(state.healthySinceMs).toBeNull()

    // Continuous health for RECOVERY_STABLE_MS confirms recovered with a manual one-click prompt.
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, autoSyncAuthorized: false, autoSyncEnabled: false }), 2000)
    expect(state.phase).toBe('stabilizing')
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, autoSyncAuthorized: false, autoSyncEnabled: false }), 2000 + RECOVERY_STABLE_MS)
    expect(state.phase).toBe('recovered')
    expect(quickSwitchPipBadge(state, healthy, true)).toMatchObject({ text: '官方已恢复 · 点击切回', tone: 'ready' })
    expect(quickSwitchPromptModel(state, true)).toEqual({
      text: '官方画面已恢复流畅',
      primaryLabel: '切回官方画面',
      dismissLabel: '继续看解说',
      autoReturning: false,
    })
    // Auto-return never triggers when user has not opted into auto-sync recovery.
    expect(shouldAutoReturnNow(state, baseReconcile({ officialHealth: healthy, autoSyncAuthorized: false, autoSyncEnabled: false }), 20_000)).toBe(false)
  })

  it('smoothly assists auto-return only when opted-in and untouched for stability + grace delay', () => {
    const healthy = classifyOfficialHealth(baseHealth())
    let state = enterQuickSwitch({
      officialDegraded: true,
      sourceRevisions: { official: 2, commentary: 3 },
      autoSyncAuthorized: true,
      autoSyncEnabled: true,
      requestedOffsetSeconds: 4.5,
      playing: true,
    })
    expect(state.autoReturnEligible).toBe(true)

    const input = baseReconcile({
      officialHealth: healthy,
      sourceRevisions: { official: 2, commentary: 3 },
      requestedOffsetSeconds: 5.2, // automatic sync adjustment while still authorized must not surrender
    })
    state = reconcileQuickSwitch(state, input, 1000)
    state = reconcileQuickSwitch(state, input, 1000 + RECOVERY_STABLE_MS)
    expect(state.phase).toBe('recovered')
    expect(quickSwitchPromptModel(state, true)?.autoReturning).toBe(true)
    expect(shouldAutoReturnNow(state, input, 1000 + RECOVERY_STABLE_MS + AUTO_RETURN_DELAY_MS - 1)).toBe(false)
    expect(shouldAutoReturnNow(state, input, 1000 + RECOVERY_STABLE_MS + AUTO_RETURN_DELAY_MS)).toBe(true)
  })

  it('immediately surrenders recovery/auto-return on pause, seek, source change, offset nudge, auth revocation, or dismissal', () => {
    const healthy = classifyOfficialHealth(baseHealth())
    const makeRecovered = () => {
      let state = enterQuickSwitch({
        officialDegraded: true,
        sourceRevisions: { official: 1, commentary: 1 },
        autoSyncAuthorized: true,
        autoSyncEnabled: true,
        requestedOffsetSeconds: 0,
        playing: true,
      })
      state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy }), 1000)
      return reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy }), 1000 + RECOVERY_STABLE_MS)
    }

    // 1. Manual pause
    const afterPause = reconcileQuickSwitch(makeRecovered(), baseReconcile({ officialHealth: healthy, playing: false }), 3000)
    expect(afterPause.phase).toBe('surrendered')
    expect(afterPause.surrenderReason).toBe('pause')
    expect(shouldAutoReturnNow(afterPause, baseReconcile({ officialHealth: healthy }), 10_000)).toBe(false)

    // 2. Manual source reload/change
    const afterSource = reconcileQuickSwitch(makeRecovered(), baseReconcile({ officialHealth: healthy, sourceRevisions: { official: 2, commentary: 1 } }), 3000)
    expect(afterSource.phase).toBe('surrendered')
    expect(afterSource.surrenderReason).toBe('source-change')

    // 3. Auto-sync authorization revoked (e.g. manual offset nudge or cancelAutoSync)
    const afterAuthRevoked = reconcileQuickSwitch(makeRecovered(), baseReconcile({ officialHealth: healthy, autoSyncAuthorized: false }), 3000)
    expect(afterAuthRevoked.phase).toBe('surrendered')
    expect(afterAuthRevoked.surrenderReason).toBe('auth-revoked')

    // 4. Manual seek / live-sync intervention callback: surrendered ready badge must also honor readiness + stability gate.
    expect(mapManualInterventionReason('seek')).toBe('seek')
    expect(mapManualInterventionReason('live-sync')).toBe('live-sync')
    let afterSeek = surrenderQuickSwitch(makeRecovered(), 'seek')
    expect(afterSeek.phase).toBe('surrendered')
    expect(afterSeek.autoReturnEligible).toBe(false)
    expect(quickSwitchPromptModel(afterSeek, true)).toBeNull()
    // While official is still seeking (or before stability window), surrendered badge must stay null.
    const seekingInput = baseReconcile({ officialHealth: healthy, officialSeeking: true })
    afterSeek = reconcileQuickSwitch(afterSeek, seekingInput, 3100)
    expect(quickSwitchPipBadge(afterSeek, healthy, isOfficialReadyForRecovery(seekingInput))).toBeNull()
    // After continuous stability, quiet badge appears without ever re-arming auto-return.
    const steadyInput = baseReconcile({ officialHealth: healthy, officialSeeking: false })
    afterSeek = reconcileQuickSwitch(afterSeek, steadyInput, 3200)
    expect(quickSwitchPipBadge(afterSeek, healthy, true)).toBeNull()
    afterSeek = reconcileQuickSwitch(afterSeek, steadyInput, 3200 + RECOVERY_STABLE_MS)
    expect(quickSwitchPipBadge(afterSeek, healthy, true)).toMatchObject({ text: '官方画面已恢复', tone: 'ready' })
    expect(shouldAutoReturnNow(afterSeek, steadyInput, 10_000)).toBe(false)

    // 5. Explicit dismissal ("继续看解说")
    const afterDismiss = surrenderQuickSwitch(makeRecovered(), 'dismissed')
    expect(afterDismiss.phase).toBe('surrendered')
    expect(afterDismiss.surrenderReason).toBe('dismissed')

    // 6. Returning to official resets cleanly to idle.
    const backOnOfficial = reconcileQuickSwitch(makeRecovered(), baseReconcile({ mainRole: 'official' }), 3500)
    expect(backOnOfficial).toEqual(INITIAL_QUICK_SWITCH_STATE)
  })

  it('survives async Session.notify microtask before mainRole flips to commentary, expires if never confirmed, and resets when returning to official', () => {
    const degraded = classifyOfficialHealth(baseHealth({ buffering: true }))
    const entered = enterQuickSwitch({
      officialDegraded: true,
      sourceRevisions: { official: 1, commentary: 1 },
      autoSyncAuthorized: true,
      autoSyncEnabled: true,
      requestedOffsetSeconds: 0,
      playing: true,
    }, 1000)
    expect(entered.awaitingCommentaryMain).toBe(true)

    // Before Session's queued microtask updates mainRole to commentary, state must NOT wipe back to idle.
    const beforeSwap = reconcileQuickSwitch(entered, baseReconcile({ mainRole: 'official', officialHealth: degraded }), 1200)
    expect(beforeSwap.phase).toBe('waiting')
    expect(beforeSwap.awaitingCommentaryMain).toBe(true)

    // If mainRole never switches to commentary within ENTER_CONFIRM_TIMEOUT_MS, waiting state expires cleanly.
    expect(reconcileQuickSwitch(beforeSwap, baseReconcile({ mainRole: 'official', officialHealth: degraded }), 1000 + ENTER_CONFIRM_TIMEOUT_MS))
      .toEqual(INITIAL_QUICK_SWITCH_STATE)

    // Once mainRole arrives as commentary, awaitingCommentaryMain clears; a later return to official resets to idle.
    const afterSwap = reconcileQuickSwitch(beforeSwap, baseReconcile({ mainRole: 'commentary', officialHealth: degraded }), 1210)
    expect(afterSwap.phase).toBe('waiting')
    expect(afterSwap.awaitingCommentaryMain).toBe(false)
    expect(reconcileQuickSwitch(afterSwap, baseReconcile({ mainRole: 'official', officialHealth: degraded }), 1220)).toEqual(INITIAL_QUICK_SWITCH_STATE)
  })

  it('never auto-returns on play resume when quick-switch was initiated while paused', () => {
    const healthy = classifyOfficialHealth(baseHealth())
    let state = enterQuickSwitch({
      officialDegraded: true,
      sourceRevisions: { official: 1, commentary: 1 },
      autoSyncAuthorized: true,
      autoSyncEnabled: true,
      requestedOffsetSeconds: 0,
      playing: false,
    }, 1000)
    expect(state.autoReturnEligible).toBe(false)
    const pausedInput = baseReconcile({ officialHealth: healthy, playing: false, officialPaused: true })
    state = reconcileQuickSwitch(state, pausedInput, 1100)
    state = reconcileQuickSwitch(state, pausedInput, 1100 + RECOVERY_STABLE_MS)
    expect(state.phase).toBe('recovered')
    expect(quickSwitchPromptModel(state, false)?.autoReturning).toBe(false)
    // Later resuming playback must NOT trigger an unannounced automatic snap-back.
    const resumedInput = baseReconcile({ officialHealth: healthy, playing: true, officialPaused: false })
    expect(shouldAutoReturnNow(state, resumedInput, 10_000)).toBe(false)
    expect(quickSwitchPromptModel(state, true)?.autoReturning).toBe(false)
  })

  it('never marks official recovered or allows auto-return while official is still seeking, switching quality, or in a commercial break', () => {
    const healthy = classifyOfficialHealth(baseHealth({ buffering: true, seeking: true }))
    let state = enterQuickSwitch({
      officialDegraded: true,
      sourceRevisions: { official: 1, commentary: 1 },
      autoSyncAuthorized: true,
      autoSyncEnabled: true,
      requestedOffsetSeconds: 0,
      playing: true,
    })

    // While officialSeeking is true (even though classifyOfficialHealth suppresses the CameraOverlay buffering flash),
    // recovery must NOT start stabilizing or auto-return.
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, officialSeeking: true }), 1000)
    expect(state.phase).toBe('waiting')
    expect(shouldAutoReturnNow(state, baseReconcile({ officialHealth: healthy, officialSeeking: true }), 10_000)).toBe(false)

    // Once seeking clears and stabilizes, it recovers — but if official starts seeking or quality-switching or enters a commercial break, it backs off to waiting.
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, officialSeeking: false }), 2000)
    state = reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, officialSeeking: false }), 2000 + RECOVERY_STABLE_MS)
    expect(state.phase).toBe('recovered')
    expect(shouldAutoReturnNow(state, baseReconcile({ officialHealth: healthy, officialSeeking: true }), 10_000)).toBe(false)
    expect(shouldAutoReturnNow(state, baseReconcile({ officialHealth: healthy, officialQualityBusy: true }), 10_000)).toBe(false)
    expect(shouldAutoReturnNow(state, baseReconcile({ officialHealth: healthy, officialCommercialBreak: true }), 10_000)).toBe(false)
    expect(reconcileQuickSwitch(state, baseReconcile({ officialHealth: healthy, officialSeeking: true }), 4000).phase).toBe('waiting')
  })

  it('reconciles immediately to idle when session ownership token no longer matches', () => {
    const state = enterQuickSwitch({
      officialDegraded: true,
      sourceRevisions: { official: 1, commentary: 1 },
      autoSyncAuthorized: true,
      autoSyncEnabled: true,
      requestedOffsetSeconds: 0,
      playing: true,
    }, 1000, 7)
    expect(state.token).toBe(7)
    const degraded = classifyOfficialHealth(baseHealth({ buffering: true }))
    expect(reconcileQuickSwitch(state, baseReconcile({ activeQuickSwitchToken: 7, officialHealth: degraded }), 1100).phase).toBe('waiting')
    expect(reconcileQuickSwitch(state, baseReconcile({ activeQuickSwitchToken: null, officialHealth: degraded }), 1200)).toEqual(INITIAL_QUICK_SWITCH_STATE)
    expect(reconcileQuickSwitch(state, baseReconcile({ activeQuickSwitchToken: 8, officialHealth: degraded }), 1200)).toEqual(INITIAL_QUICK_SWITCH_STATE)
  })
})
