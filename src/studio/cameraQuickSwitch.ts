/**
 * Pure state machine and stream-health classifier for CameraOverlay quick-switch.
 *
 * When a viewer clicks the cropped streamer camera overlay while watching the official
 * picture, commentary takes over the big screen via `MediaEngine.mount` node relocation
 * (never disconnecting or recreating `<video>` elements), the redundant camera overlay
 * temporarily hides without mutating persisted camera settings, and the secondary preview
 * surfaces the official stream's recovery status.
 *
 * User intent always wins: any manual pause, seek, live-sync jump, source change/reload,
 * manual offset nudge, auto-sync revocation, or prompt dismissal immediately surrenders
 * automatic recovery/return so the app never steals the screen back.
 */

import type { BufferState } from '../../electron/bufferManager'
import type { SourceRole } from '../core/types'
import type { RoleStatus } from '../media/mediaEngine'
import type { PreviewStatusBadge } from './PreviewPip'

export type OfficialHealthKind = 'empty' | 'healthy' | 'buffering' | 'stalled' | 'reconnecting' | 'error'

export interface OfficialHealthInput {
  status: RoleStatus
  buffering: boolean
  paused: boolean
  seeking: boolean
  hasError: boolean
  bufferState?: BufferState['state'] | null
  stallOngoing?: boolean
  loadingBusy?: boolean
  hasLoadProblem?: boolean
}

export interface OfficialHealthSummary {
  kind: OfficialHealthKind
  degraded: boolean
  cameraHint: string | null
  pipBadge: string | null
  pipTone: 'warn' | 'error' | null
}

export type QuickSwitchPhase =
  | 'idle'
  | 'watching'
  | 'waiting'
  | 'stabilizing'
  | 'recovered'
  | 'surrendered'

export type QuickSwitchSurrenderReason =
  | 'pause'
  | 'seek'
  | 'live-sync'
  | 'source-change'
  | 'offset-change'
  | 'auth-revoked'
  | 'dismissed'

export interface QuickSwitchState {
  phase: QuickSwitchPhase
  /** Opaque ownership token issued by `Session.enterCameraQuickSwitch()` for this episode. */
  token: number | null
  /** True between calling `enterCameraQuickSwitch()` and receiving the async microtask snapshot. */
  awaitingCommentaryMain: boolean
  /** Monotonic timestamp (ms) when quick-switch was entered (bounds `awaitingCommentaryMain`). */
  enteredAtMs: number
  previewDismissedDuringSwitch: boolean
  sourceRevisions: { official: number; commentary: number }
  autoSyncAuthorizedAtSwitch: boolean
  autoSyncEnabledAtSwitch: boolean
  requestedOffsetAtSwitch: number
  wasPlayingAtSwitch: boolean
  autoReturnEligible: boolean
  healthySinceMs: number | null
  recoveredAtMs: number | null
  /** True in `surrendered` only after official satisfies the same stability gate (badge only, never auto-return). */
  surrenderedOfficialReady: boolean
  surrenderReason: QuickSwitchSurrenderReason | null
}

export interface EnterQuickSwitchParams {
  officialDegraded: boolean
  sourceRevisions: { official: number; commentary: number }
  autoSyncAuthorized: boolean
  autoSyncEnabled: boolean
  requestedOffsetSeconds: number
  playing: boolean
}

export interface ReconcileQuickSwitchInput {
  mainRole: SourceRole
  /** Currently active quick-switch ownership token held by `Session` (if provided). */
  activeQuickSwitchToken?: number | null
  officialStatus: RoleStatus
  commentaryStatus: RoleStatus
  officialLoadingBusy: boolean
  officialPaused: boolean
  officialSeeking: boolean
  officialQualityBusy?: boolean
  officialCommercialBreak?: boolean
  officialHealth: OfficialHealthSummary
  sourceRevisions: { official: number; commentary: number }
  autoSyncAuthorized: boolean
  autoSyncEnabled: boolean
  requestedOffsetSeconds: number
  playing: boolean
}

export interface QuickSwitchPromptModel {
  text: string
  primaryLabel: string
  dismissLabel: string
  autoReturning: boolean
}

/** Continuous healthy duration required before confirming the official stream recovered smoothly. */
export const RECOVERY_STABLE_MS = 1_500
/** Grace window shown with an explicit cancel button before smooth auto-return executes. */
export const AUTO_RETURN_DELAY_MS = 2_000
/** Upper bound for confirming the queued `setMainRole('commentary')` snapshot. */
export const ENTER_CONFIRM_TIMEOUT_MS = 1_000

export const INITIAL_QUICK_SWITCH_STATE: QuickSwitchState = {
  phase: 'idle',
  token: null,
  awaitingCommentaryMain: false,
  enteredAtMs: 0,
  previewDismissedDuringSwitch: false,
  sourceRevisions: { official: 0, commentary: 0 },
  autoSyncAuthorizedAtSwitch: false,
  autoSyncEnabledAtSwitch: false,
  requestedOffsetAtSwitch: 0,
  wasPlayingAtSwitch: false,
  autoReturnEligible: false,
  healthySinceMs: null,
  recoveredAtMs: null,
  surrenderedOfficialReady: false,
  surrenderReason: null,
}

export function classifyOfficialHealth(input: OfficialHealthInput): OfficialHealthSummary {
  if (input.status === 'empty' && !input.loadingBusy && !input.hasLoadProblem) {
    return { kind: 'empty', degraded: false, cameraHint: null, pipBadge: null, pipTone: null }
  }
  if (input.status === 'error' || input.hasError || input.hasLoadProblem || input.bufferState === 'failed') {
    return {
      kind: 'error',
      degraded: true,
      cameraHint: '画面异常 · 点击切到解说',
      pipBadge: '官方画面异常',
      pipTone: 'error',
    }
  }
  if (input.bufferState === 'reconnecting') {
    return {
      kind: 'reconnecting',
      degraded: true,
      cameraHint: '画面重连中 · 点击切到解说',
      pipBadge: '官方画面重连中',
      pipTone: 'warn',
    }
  }
  if (input.stallOngoing || input.bufferState === 'stalled') {
    return {
      kind: 'stalled',
      degraded: true,
      cameraHint: '画面卡顿 · 点击切到解说',
      pipBadge: '官方画面卡顿',
      pipTone: 'warn',
    }
  }
  if (
    (!input.seeking && input.buffering)
    || input.status === 'loading'
    || input.loadingBusy
    || input.bufferState === 'starting'
    || input.bufferState === 'buffering'
  ) {
    return {
      kind: 'buffering',
      degraded: true,
      cameraHint: '画面缓冲中 · 点击切到解说',
      pipBadge: '官方画面缓冲中',
      pipTone: 'warn',
    }
  }
  return { kind: 'healthy', degraded: false, cameraHint: null, pipBadge: null, pipTone: null }
}

export function isOfficialReadyForRecovery(
  input: Pick<
    ReconcileQuickSwitchInput,
    'officialHealth' | 'officialSeeking' | 'officialQualityBusy' | 'officialCommercialBreak' | 'playing' | 'officialPaused'
  >,
): boolean {
  return (
    input.officialHealth.kind === 'healthy'
    && !input.officialSeeking
    && !input.officialQualityBusy
    && !input.officialCommercialBreak
    && (!input.playing || !input.officialPaused)
  )
}

export function enterQuickSwitch(
  params: EnterQuickSwitchParams,
  nowMs = 0,
  token: number | null = null,
): QuickSwitchState {
  return {
    phase: params.officialDegraded ? 'waiting' : 'watching',
    token,
    awaitingCommentaryMain: true,
    enteredAtMs: nowMs,
    previewDismissedDuringSwitch: false,
    sourceRevisions: { ...params.sourceRevisions },
    autoSyncAuthorizedAtSwitch: params.autoSyncAuthorized,
    autoSyncEnabledAtSwitch: params.autoSyncEnabled,
    requestedOffsetAtSwitch: params.requestedOffsetSeconds,
    wasPlayingAtSwitch: params.playing,
    // Quick-switching while paused is manual inspection and must never auto-steal on later resume.
    autoReturnEligible: params.officialDegraded && params.playing && params.autoSyncEnabled && params.autoSyncAuthorized,
    healthySinceMs: null,
    recoveredAtMs: null,
    surrenderedOfficialReady: false,
    surrenderReason: null,
  }
}

export function surrenderQuickSwitch(
  state: QuickSwitchState,
  reason: QuickSwitchSurrenderReason,
): QuickSwitchState {
  if (state.phase === 'idle' || state.phase === 'watching' || state.phase === 'surrendered') {
    return state
  }
  return {
    ...state,
    phase: 'surrendered',
    autoReturnEligible: false,
    healthySinceMs: null,
    recoveredAtMs: null,
    surrenderedOfficialReady: false,
    surrenderReason: reason,
  }
}

export function mapManualInterventionReason(reason: string): QuickSwitchSurrenderReason | null {
  if (reason === 'pause') return 'pause'
  if (reason === 'seek') return 'seek'
  if (reason === 'live-sync') return 'live-sync'
  if (reason === 'source-change') return 'source-change'
  return null
}

export function reconcileQuickSwitch(
  state: QuickSwitchState,
  input: ReconcileQuickSwitchInput,
  nowMs: number,
): QuickSwitchState {
  if (state.phase === 'idle') return state
  if (
    input.activeQuickSwitchToken !== undefined
    && state.token !== null
    && input.activeQuickSwitchToken !== state.token
  ) {
    return INITIAL_QUICK_SWITCH_STATE
  }
  if (input.mainRole !== 'commentary') {
    if (!state.awaitingCommentaryMain) return INITIAL_QUICK_SWITCH_STATE
    const stale =
      input.sourceRevisions.official !== state.sourceRevisions.official
      || input.sourceRevisions.commentary !== state.sourceRevisions.commentary
      || nowMs - state.enteredAtMs >= ENTER_CONFIRM_TIMEOUT_MS
    return stale ? INITIAL_QUICK_SWITCH_STATE : state
  }
  const activeState = state.awaitingCommentaryMain ? { ...state, awaitingCommentaryMain: false } : state
  if ((input.officialStatus === 'empty' && !input.officialLoadingBusy) || input.commentaryStatus === 'empty') {
    return INITIAL_QUICK_SWITCH_STATE
  }

  if (activeState.phase === 'watching') return activeState

  const officialReadyNow = isOfficialReadyForRecovery(input)

  if (activeState.phase === 'surrendered') {
    // Share the exact readiness + stability gate for the quiet PreviewPip badge, without ever re-arming auto-return.
    if (!officialReadyNow) {
      if (activeState.healthySinceMs !== null || activeState.surrenderedOfficialReady) {
        return { ...activeState, healthySinceMs: null, surrenderedOfficialReady: false }
      }
      return activeState
    }
    if (activeState.surrenderedOfficialReady) return activeState
    if (activeState.healthySinceMs === null) {
      return { ...activeState, healthySinceMs: nowMs }
    }
    if (nowMs - activeState.healthySinceMs >= RECOVERY_STABLE_MS) {
      return { ...activeState, surrenderedOfficialReady: true }
    }
    return activeState
  }

  if (
    input.sourceRevisions.official !== activeState.sourceRevisions.official
    || input.sourceRevisions.commentary !== activeState.sourceRevisions.commentary
  ) {
    return surrenderQuickSwitch(activeState, 'source-change')
  }
  if (activeState.wasPlayingAtSwitch && !input.playing) {
    return surrenderQuickSwitch(activeState, 'pause')
  }
  if (
    (activeState.autoSyncAuthorizedAtSwitch && !input.autoSyncAuthorized)
    || (activeState.autoSyncEnabledAtSwitch && !input.autoSyncEnabled)
  ) {
    return surrenderQuickSwitch(activeState, 'auth-revoked')
  }
  if (!input.autoSyncAuthorized && Math.abs(input.requestedOffsetSeconds - activeState.requestedOffsetAtSwitch) >= 0.005) {
    return surrenderQuickSwitch(activeState, 'offset-change')
  }

  if (!officialReadyNow) {
    if (activeState.phase === 'stabilizing' || activeState.phase === 'recovered') {
      return { ...activeState, phase: 'waiting', healthySinceMs: null, recoveredAtMs: null }
    }
    return activeState
  }

  if (activeState.phase === 'waiting') {
    return { ...activeState, phase: 'stabilizing', healthySinceMs: nowMs, recoveredAtMs: null }
  }
  if (activeState.phase === 'stabilizing') {
    const since = activeState.healthySinceMs ?? nowMs
    if (nowMs - since >= RECOVERY_STABLE_MS) {
      return { ...activeState, phase: 'recovered', recoveredAtMs: nowMs }
    }
    return activeState
  }
  return activeState
}

export function nextQuickSwitchTickMs(state: QuickSwitchState, playing: boolean, nowMs: number): number | null {
  if (state.phase === 'idle') return null
  if (state.awaitingCommentaryMain) {
    return Math.ceil(Math.max(0, state.enteredAtMs + ENTER_CONFIRM_TIMEOUT_MS - nowMs))
  }
  if (state.phase === 'stabilizing' && state.healthySinceMs !== null) {
    return Math.ceil(Math.max(0, state.healthySinceMs + RECOVERY_STABLE_MS - nowMs))
  }
  if (state.phase === 'surrendered' && !state.surrenderedOfficialReady && state.healthySinceMs !== null) {
    return Math.ceil(Math.max(0, state.healthySinceMs + RECOVERY_STABLE_MS - nowMs))
  }
  if (state.phase === 'recovered' && state.autoReturnEligible && playing && state.recoveredAtMs !== null) {
    return Math.ceil(Math.max(0, state.recoveredAtMs + AUTO_RETURN_DELAY_MS - nowMs))
  }
  return null
}

export function shouldAutoReturnNow(
  state: QuickSwitchState,
  input: ReconcileQuickSwitchInput,
  nowMs: number,
): boolean {
  return (
    state.phase === 'recovered'
    && state.autoReturnEligible
    && state.wasPlayingAtSwitch
    && input.mainRole === 'commentary'
    && input.playing
    && isOfficialReadyForRecovery(input)
    && input.autoSyncEnabled
    && input.autoSyncAuthorized
    && state.recoveredAtMs !== null
    && nowMs - state.recoveredAtMs >= AUTO_RETURN_DELAY_MS
  )
}

export function quickSwitchPipBadge(
  state: QuickSwitchState,
  officialHealth: OfficialHealthSummary,
  officialReadyNow: boolean,
): PreviewStatusBadge | null {
  if (officialHealth.degraded && officialHealth.pipBadge && officialHealth.pipTone) {
    return {
      text: officialHealth.pipBadge,
      tone: officialHealth.pipTone,
      title: `${officialHealth.pipBadge}，点击可切回主画面`,
    }
  }
  if (officialReadyNow && state.phase === 'recovered') {
    return {
      text: '官方已恢复 · 点击切回',
      tone: 'ready',
      title: '官方画面已恢复流畅，点击切回主画面',
    }
  }
  if (officialReadyNow && state.phase === 'surrendered' && state.surrenderedOfficialReady) {
    return {
      text: '官方画面已恢复',
      tone: 'ready',
      title: '官方画面已恢复，点击可切回主画面',
    }
  }
  return null
}

export function quickSwitchPromptModel(
  state: QuickSwitchState,
  playing: boolean,
): QuickSwitchPromptModel | null {
  if (state.phase !== 'recovered') return null
  const autoReturning = state.autoReturnEligible && playing
  return {
    text: autoReturning ? '官方画面已恢复流畅，即将自动切回' : '官方画面已恢复流畅',
    primaryLabel: autoReturning ? '立即切回' : '切回官方画面',
    dismissLabel: '继续看解说',
    autoReturning,
  }
}
