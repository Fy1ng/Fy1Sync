/**
 * Automatic sync run coordinator.
 *
 * One run is: open a detection window on both sources -> collect countdown jumps ->
 * estimate the offset -> plan an adjustment -> apply it -> verify the sources actually
 * landed where the plan said. Nothing is applied without a verification step,
 * because a silently clamped or refused seek would leave the UI claiming an
 * alignment that does not exist.
 *
 * The controller owns no timers of its own beyond the optional scheduler, and takes
 * its clock and sleep injected, so tests drive it deterministically.
 */

import { ClockJumpDetector, parseCountdown, type ClockJumpOptions } from '../core/clockJump'
import {
  estimateOffset,
  offsetRejectionText,
  type EstimateOptions,
  type OffsetEstimate,
  type OffsetRejection,
} from '../core/offsetEstimator'
import {
  clampOffset,
  differentialUnplannedLiveLag,
  offsetFromRewind,
  planOffsetChange,
  type OffsetPlan,
} from '../core/syncPlan'
import type {
  AppliedRewind,
  ClockJumpEvent,
  MediaSnapshot,
  OffsetLimit,
  RecognitionOutcome,
  SourceRole,
} from '../core/types'
import { MAX_OFFSET_SECONDS, MIN_SYNC_CONFIDENCE, resolveOffsetLimits, SOURCE_ROLES } from '../core/types'
import type { MediaSeekOutcome } from '../media/mediaEngine'
import { SEEK_TOLERANCE_SECONDS } from '../media/timebase'
import {
  directionalPeakNudge,
  estimateRateNudgeSeconds,
  exceedsRateNudgeSeekThreshold,
  isLiveHeadroomBlocked,
  LIVE_NUDGE_MIN_HEADROOM_SECONDS,
  LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS,
  RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
  rateNudgeAction,
  resolveRoleRateLimits,
  SILENT_MIN_NUDGE_RATE,
} from './rateNudge'
import type {
  FrameMatchFailureReason,
  FrameMeasurement,
  FrameMeasureRequest,
  FreshCaptureBoundary,
} from './frameHashSampler'
import type { MatchDiagnostics, MatchSampler } from './matchSampler'
import { hasTimelineJump, type TimelineStamp } from './timelineRevision'

export type AutoSyncMode = 'manual' | 'silent'

export type AutoSyncPhase =
  | 'idle'
  | 'sampling'
  | 'estimating'
  | 'applying'
  | 'verifying'
  | 'done'
  | 'failed'

export type AutoSyncFailure =
  | {
      kind: 'frame-match'
      message: string
      reason?: FrameMatchFailureReason
      measuredResidualSeconds?: number
      measuredOffsetSeconds?: number
      limitSeconds?: number
    }
  | { kind: 'rejected'; reason: OffsetRejection; message: string }
  | { kind: 'no-samples'; message: string }
  | { kind: 'not-ready'; message: string }
  | { kind: 'seek-failed'; message: string }
  | {
      kind: 'verify-failed'
      message: string
      divergence: number
      reason?: FrameMatchFailureReason
      measuredResidualSeconds?: number
      measuredOffsetSeconds?: number
      limitSeconds?: number
    }
  | { kind: 'buffer-limit'; message: string; clampedRole?: SourceRole; targetOffsetSeconds?: number }
  | { kind: 'rate-unavailable'; message: string }
  | { kind: 'cancelled'; message: string }
  | { kind: 'unauthorized'; message: string }

export interface AutoSyncSeekDiagnostic {
  stage: 'stage-a' | 'verify' | 'overshoot-handoff'
  role: SourceRole
  requestedDeltaSeconds: number
  actualDeltaSeconds?: number
  landingMissSeconds?: number
  ok: boolean
  settled: boolean
  clean: boolean
  reason?: string
}

export interface AutoSyncNudgeDiagnostic {
  stage: 'stage-a' | 'verify' | 'post-seek'
  role: SourceRole
  silent: boolean
  initialErrorSeconds: number
  finalErrorSeconds: number
  estimatedSeconds?: number
  elapsedMs: number
  outcome: 'aligned' | 'seek' | 'interrupted' | 'failed' | 'handoff'
  reason?: 'paused' | 'timeout' | 'not-ready'
}

export interface AutoSyncDiagnostics {
  initialMatchMs?: number
  initialMatch?: MatchDiagnostics
  stageASeekMs?: number
  verifyTotalMs?: number
  verifyAttempts: number
  verifyRetriesUsed: number
  correctionsUsed: number
  overshootHandoffsUsed: number
  seeks: AutoSyncSeekDiagnostic[]
  nudges: AutoSyncNudgeDiagnostic[]
  verifyMatches: MatchDiagnostics[]
}

export interface AutoSyncRunResult {
  phase: 'done' | 'failed'
  /** True when the run only measured and did not seek. */
  dryRun: boolean
  estimate: OffsetEstimate | null
  plan: OffsetPlan | null
  applied: boolean
  /** Actual rewind carried after any full or partial application. */
  appliedRewind?: AppliedRewind
  failure: AutoSyncFailure | null
  /** Divergence measured after applying, in seconds. */
  divergence: number | null
  samples: Record<SourceRole, number>
  jumps: Record<SourceRole, number>
  startedAt: number
  finishedAt: number
  /** Non-sensitive stage timings and convergence trace for troubleshooting. */
  diagnostics?: AutoSyncDiagnostics
}

export interface AutoSyncDeps {
  /** Optional content measurement; null selects the existing countdown path. */
  measureMatch?: MatchSampler['measure']
  /** Backward-compatible alias used by frame-matching callers and tests. */
  measureFrames?: (request: FrameMeasureRequest) => Promise<FrameMeasurement> | null
  /** Optional hook to begin active-cadence fresh evidence accumulation once post-seek settle observes clean progress. */
  beginFreshPreCapture?: () => FreshCaptureBoundary | null
  /** Optional hook to disarm any pending settle pre-capture window on stall, abort, or completion. */
  endFreshPreCapture?: () => void
  /** Sample both sources for `windowMs`, feeding outcomes to the callback. */
  sample: (
    windowMs: number,
    onOutcome: (role: SourceRole, outcome: RecognitionOutcome) => void,
    signal: { aborted: boolean; readonly completed?: boolean },
  ) => Promise<void>
  snapshot: (role: SourceRole) => MediaSnapshot | null
  /** Playback may already be visible while the synchronization buffer is still growing. */
  canStart?: () => boolean
  /** Optional gate for scheduled silent runs (e.g. skip during live catch-up or Twitch ads). */
  canRunSilent?: () => boolean
  /** Safe forward ceiling for live streams when planning unwind seeks or 1.05x rate catch-up. */
  liveCeiling?: (role: SourceRole) => number | null
  /**
   * When true, alignment prefers advancing a lagging live stream that sits behind its safe
   * live edge (beyond carried rewind, lag floors, and shared peer lag) instead of ratcheting
   * the leading peer further behind live.
   */
  absorbUnplannedLiveLag?: boolean
  /** Optional per-role guard disallowing forward live-lag absorption (e.g. commercial break or peer-sync reference). */
  canAbsorbLiveLag?: (role: SourceRole) => boolean
  /** Optional intentional extra live lag floor (seconds) per role (e.g. user pause or linked rewind). */
  liveLagFloor?: (role: SourceRole) => number
  /** Dynamic symmetric or per-direction maximum offset magnitude in seconds (defaults to 60 s). */
  maxOffsetSeconds?: () => OffsetLimit
  /**
   * Whether any role has a recognition profile.
   *
   * Without one the sampler yields nothing, which is indistinguishable from a black
   * screen — the run would spend a detection window and then blame the picture. Optional
   * so callers that always have a profile need not supply it.
   */
  hasProfile?: () => boolean
  /** Perform one seek. Resolves true when the element confirmed the new position. */
  seek: (role: SourceRole, target: number, meta?: { absorbedLiveLag?: number }) => Promise<boolean>
  /** Manual seeks may hold the pair so decoder wait cannot consume the correction. */
  seekManual?: (role: SourceRole, target: number, meta?: { absorbedLiveLag?: number }) => Promise<boolean>
  /** Optional detailed seek returning settlement & cleanliness metadata for accounting. */
  seekDetailed?: (role: SourceRole, target: number, meta?: { absorbedLiveLag?: number }) => Promise<MediaSeekOutcome>
  /** Optional detailed manual seek holding the pair during decoder settle. */
  seekManualDetailed?: (role: SourceRole, target: number, meta?: { absorbedLiveLag?: number }) => Promise<MediaSeekOutcome>
  /** Apply a bounded playback-rate correction to the real media element. */
  setPlaybackRate?: (role: SourceRole, rate: number) => void
  /** Whether a role is currently silent (muted or zero volume), allowing wider [0.75, 1.25] nudges. */
  isRoleSilent?: (role: SourceRole) => boolean
  /** Optional arbitrated inter-stream rate differential (seconds/second) for a proposed nudge rate. */
  effectiveNudgeSpeed?: (role: SourceRole, rate: number) => number
  /** Read live playback health, independently of metadata/seek completion. */
  playbackState?: (role: SourceRole) => {
    paused: boolean; seeking: boolean; ended: boolean; readyState: number
    busy: boolean; observationRevision: number; discontinuities: number
    generation?: number; continuityRevision?: number
    seekRevision?: number; nativeSeekRevision?: number; playbackRate?: number
  }
  /** Keep session bookkeeping current even for scheduled or interrupted runs. */
  onAppliedRewind?: (rewind: AppliedRewind) => void
  /** Notifies callers when smooth playback-rate nudging starts or stops. */
  onRateNudgeChange?: (nudging: boolean) => void
  /** Notifies callers whenever a non-busy alignment attempt starts or settles (including fast `not-ready`). */
  onRunLifecycle?: () => void
  onVerified?: (residual: number) => void
  onCancel?: () => void
  trackingLocked?: () => boolean
  /** When true, silent runs still execute an independent fresh verification pass so continuous tracking can lock. */
  requireVerification?: () => boolean
  now?: () => number
  /** Monotonic millisecond clock used for settle and rate-nudge deadlines; defaults to `performance.now()`. */
  monotonicNow?: () => number
  /** Clock sharing RecognitionOutcome.reading.wallTime's epoch; defaults to now. */
  readingClock?: () => number
  sleep?: (ms: number) => Promise<void>
  estimateOptions?: EstimateOptions
}

export interface AutoSyncOptions {
  detectWindowSeconds?: number
  /** Maximum accepted error from fresh visual evidence; defaults to 0.15 s. */
  maxDivergenceSeconds?: number
  /** Seconds to settle before measuring the applied result. */
  settleSeconds?: number
  /** Fresh countdown evidence after each adjustment. Never reuse pre-seek jumps. */
  verificationWindowSeconds?: number
  /** Bound recovery when a live seek or buffer stall changes the relative delay. */
  maxCorrectionPasses?: number
  schedulerIntervalSeconds?: number
  /** Optional stricter silent seek boundary. Never permits rates at or above 2 s. */
  seekThresholdSeconds?: number
  rateDeadbandSeconds?: number
  /** A stalled/paused pair must fail rather than claim elapsed time corrected it. */
  rateTimeoutSeconds?: number
  jumpOptions?: ClockJumpOptions
}

const DEFAULTS = {
  detectWindowSeconds: 3,
  maxDivergenceSeconds: 0.15,
  settleSeconds: 0.4,
  verificationWindowSeconds: 4,
  maxCorrectionPasses: 2,
  schedulerIntervalSeconds: 30,
  rateDeadbandSeconds: 0.1,
  rateTimeoutSeconds: 45,
} as const

/** Minimum differential unplanned live lag (seconds) before seek planning advances the lagging peer. */
const AUTO_ABSORB_LIVE_LAG_MIN_SECONDS = 1.0
/** Minimum differential unplanned live lag (seconds) before 1.05x rate nudging absorbs it. */
const RATE_NUDGE_UNPLANNED_MIN_SECONDS = 0.5
/** Maximum sub-GOP keyframe-stay seek delta (seconds) recoverable when a silent peer can accept an overshoot handoff. */
const MAX_SUB_GOP_KEYFRAME_SNAP_SECONDS = 4.0
/** Minimum audible residual (seconds) where a bounded keyframe overshoot onto a silent peer beats audible 0.95x crawl. */
const OVERSHOOT_MIN_RESIDUAL_SECONDS = 0.55
/** Extra rewind margin (seconds) for crossing a 2s-GOP keyframe when residual is < 2s while staying inside silent 0.75x range. */
const OVERSHOOT_MARGIN_SUB_2S_SECONDS = 1.85
/** Extra rewind margin (seconds) for crossing a 3-4s-GOP keyframe when residual is 2..4s. */
const OVERSHOOT_MARGIN_WIDE_GOP_SECONDS = 3.2
/** Minimum silent peer differential speed (s/s) required to justify an audible-to-silent overshoot handoff. */
const MIN_SILENT_HANDOFF_SPEED = 0.08
/** Cap total wall-clock time spent purely inside failed verification match retries. */
const MAX_VERIFY_RETRY_ELAPSED_MS = 24_000

export class AutoSyncController {
  private phaseValue: AutoSyncPhase = 'idle'
  private runToken = 0
  private aborted = false
  private running = false
  private nudgingValue = false
  private schedulerTimer: ReturnType<typeof setInterval> | null = null
  /** Auto-apply must be re-authorized after any manual input. */
  private authorized = true
  private lastResult: AutoSyncRunResult | null = null
  private readonly listeners = new Set<(phase: AutoSyncPhase) => void>()
  private readonly now: () => number
  private readonly monotonicNow: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private captureRateProgress: (() => void) | null = null

  constructor(
    private readonly deps: AutoSyncDeps,
    private readonly options: AutoSyncOptions = {},
  ) {
    this.now = deps.now ?? (() => Date.now())
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now())
    this.sleep =
      deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  }

  get phase(): AutoSyncPhase {
    return this.phaseValue
  }

  get isRunning(): boolean {
    return this.running
  }

  /** True only while a run is actively executing and has not been cancelled. */
  get isActive(): boolean {
    return this.running && !this.aborted
  }

  get isRateNudging(): boolean {
    return this.nudgingValue
  }

  get autoApplyAuthorized(): boolean {
    return this.authorized
  }

  get result(): AutoSyncRunResult | null {
    return this.lastResult
  }

  onPhaseChange(listener: (phase: AutoSyncPhase) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Measure without seeking. Always allowed, even when auto-apply is revoked. */
  dryRun(applied: AppliedRewind): Promise<AutoSyncRunResult> {
    return this.execute(applied, true, 'manual')
  }

  /** Manual runs seek first and may converge sub-GOP residuals via bounded rate nudge. */
  run(
    applied: AppliedRewind,
    mode: AutoSyncMode = 'manual',
    runOptions?: { detectWindowSeconds?: number; onAccepted?: (runToken: number) => void },
  ): Promise<AutoSyncRunResult> {
    return this.execute(applied, false, mode, runOptions)
  }

  /**
   * Cancel only the specific active run identified by `runToken`, leaving any newer run untouched.
   */
  cancelRun(runToken: number, revokeAuthorization = false): boolean {
    if (!this.running || this.runToken !== runToken) return false
    this.cancel(revokeAuthorization)
    return true
  }

  /**
   * Cancel the current run. Called on manual sync input, which also revokes
   * auto-apply: after a human moves the sliders, the scheduler must not quietly
   * overwrite that choice.
   */
  cancel(revokeAuthorization = true): void {
    this.deps.onCancel?.()
    if (revokeAuthorization) this.authorized = false
    this.interrupt()
  }

  /** Stop the pending measurement or correction while retaining its established content mapping. */
  interrupt(): void {
    // Detach the capture hook synchronously before invoking it so repeated cancel()/interrupt() calls
    // before an active sleep wakes up can never publish stale progress over newer state.
    const capture = this.captureRateProgress
    this.captureRateProgress = null
    try {
      capture?.()
    } finally {
      this.aborted = true
      this.runToken += 1
      this.setRateNudging(false)
      this.restorePlaybackRates()
      if (this.running) this.setPhase('idle')
    }
  }

  /** Re-arm auto-apply after the user explicitly asks for automatic sync again. */
  authorize(): void {
    this.authorized = true
  }

  /**
   * Change tuning while the controller is alive.
   *
   * The detection window and scheduler interval are both user-visible settings, so they
   * can move between runs. A running scheduler is rebuilt on the spot, because
   * `setInterval` captures its period at creation and would otherwise keep the old one
   * until the next stop/start cycle.
   */
  configure(patch: Partial<AutoSyncOptions>, applied?: () => AppliedRewind): void {
    Object.assign(this.options, patch)
    if (this.schedulerTimer !== null && applied) this.startScheduler(applied)
  }

  /** Default-off scheduler; the caller starts it from the settings toggle. */
  startScheduler(applied: () => AppliedRewind): void {
    this.stopScheduler()
    const intervalMs =
      (this.options.schedulerIntervalSeconds ?? DEFAULTS.schedulerIntervalSeconds) * 1000
    this.schedulerTimer = setInterval(() => {
      if (this.running || !this.authorized || this.deps.canRunSilent?.() === false || this.deps.trackingLocked?.()) return
      void this.run(applied(), 'silent')
    }, intervalMs)
  }

  stopScheduler(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
  }

  dispose(): void {
    this.stopScheduler()
    this.cancel(false)
    this.listeners.clear()
  }

  private setPhase(phase: AutoSyncPhase): void {
    if (this.phaseValue === phase) return
    this.phaseValue = phase
    for (const listener of this.listeners) listener(phase)
  }

  private setRateNudging(nudging: boolean): void {
    if (this.nudgingValue === nudging) return
    this.nudgingValue = nudging
    this.deps.onRateNudgeChange?.(nudging)
  }

  private async execute(
    applied: AppliedRewind,
    dryRun: boolean,
    mode: AutoSyncMode,
    runOptions?: { detectWindowSeconds?: number; onAccepted?: (runToken: number) => void },
  ): Promise<AutoSyncRunResult> {
    const startedAt = this.now()
    if (this.running) {
      // A refused caller owns no run state and must not unlock the active run.
      return {
        phase: 'failed', dryRun, estimate: null, plan: null, applied: false,
        failure: { kind: 'cancelled', message: '正在自动对齐' },
        divergence: null, samples: { official: 0, commentary: 0 },
        jumps: { official: 0, commentary: 0 }, startedAt, finishedAt: this.now(),
      }
    }
    if (!dryRun && !this.authorized) {
      this.deps.onRunLifecycle?.()
      return this.fail(startedAt, dryRun, {
        kind: 'unauthorized',
        message: '请点击「自动对齐」恢复',
      })
    }

    this.running = true
    this.aborted = false
    this.deps.onRunLifecycle?.()
    const token = ++this.runToken
    const jumps: Record<SourceRole, ClockJumpEvent[]> = { official: [], commentary: [] }
    const samples: Record<SourceRole, number> = { official: 0, commentary: 0 }
    const diagnostics: AutoSyncDiagnostics = {
      verifyAttempts: 0,
      verifyRetriesUsed: 0,
      correctionsUsed: 0,
      overshootHandoffsUsed: 0,
      seeks: [],
      nudges: [],
      verifyMatches: [],
    }
    let estimateValue: OffsetEstimate | undefined
    let planValue: OffsetPlan | undefined
    let appliedValue: AppliedRewind | undefined
    let applicationStarted = false

    try {
      if (this.deps.canStart && !this.deps.canStart()) {
        return this.fail(startedAt, dryRun, { kind: 'not-ready', message: '请等待两路播放和缓冲就绪' }, { diagnostics })
      }
      if (mode === 'silent' && !dryRun && this.deps.canRunSilent && !this.deps.canRunSilent()) {
        return this.fail(startedAt, dryRun, { kind: 'not-ready', message: '广告时段或追新期间暂不静默对齐' }, { diagnostics })
      }
      if (this.deps.hasProfile && !this.deps.hasProfile()) {
        return this.fail(startedAt, dryRun, {
          kind: 'not-ready',
          message: '倒计时识别尚未就绪，请等待识别完成后重试',
        }, { diagnostics })
      }

      // Both sources must be loaded before spending a detection window on them.
      for (const role of SOURCE_ROLES) {
        const snapshot = this.deps.snapshot(role)
        if (!snapshot?.ready) {
          return this.fail(startedAt, dryRun, {
            kind: 'not-ready',
            message: role === 'official' ? '画面尚未就绪' : '解说尚未就绪',
          }, { diagnostics })
        }
      }

      runOptions?.onAccepted?.(token)
      if (this.stale(token)) {
        return this.fail(startedAt, dryRun, { kind: 'cancelled', message: '已取消自动对齐' }, {
          samples,
          jumps,
          diagnostics,
        })
      }

      this.setPhase('sampling')
      const initialMatchStart = this.monotonicNow()
      const windowMs =
        (runOptions?.detectWindowSeconds ?? this.options.detectWindowSeconds ?? DEFAULTS.detectWindowSeconds) * 1000
      const activeMaxOffset = this.activeMaxOffset()
      const evidence = await this.sampleClockEvidence(token, windowMs, samples, jumps, {
        ...this.deps.estimateOptions,
        maxOffsetSeconds: activeMaxOffset,
        appliedOffsetSeconds: offsetFromRewind(applied),
      })
      diagnostics.initialMatchMs = Math.max(0, Math.round(this.monotonicNow() - initialMatchStart))
      if (evidence.matchDiagnostics) diagnostics.initialMatch = evidence.matchDiagnostics
      if (this.stale(token)) {
        return this.fail(startedAt, dryRun, { kind: 'cancelled', message: '已取消自动对齐' }, {
          samples,
          jumps,
          diagnostics,
        })
      }

      if (evidence.matchFailure) return this.fail(startedAt, dryRun, {
        kind: 'frame-match',
        message: evidence.matchFailure,
        ...(evidence.matchFailureReason ? { reason: evidence.matchFailureReason } : {}),
        ...(evidence.measuredResidualSeconds !== undefined ? { measuredResidualSeconds: evidence.measuredResidualSeconds } : {}),
        ...(evidence.measuredOffsetSeconds !== undefined ? { measuredOffsetSeconds: evidence.measuredOffsetSeconds } : {}),
        ...(evidence.limitSeconds !== undefined ? { limitSeconds: evidence.limitSeconds } : {}),
      }, { samples, jumps, diagnostics })
      if (samples.official === 0 || samples.commentary === 0) {
        return this.fail(
          startedAt,
          dryRun,
          { kind: 'no-samples', message: '识别窗口内没有取到画面' },
          { samples, jumps, diagnostics },
        )
      }

      if (evidence.interrupted) {
        return this.fail(startedAt, dryRun, {
          kind: 'not-ready', message: '识别期间播放发生暂停，缓冲或跳转，请稳定播放后重试',
        }, { samples, jumps, diagnostics })
      }

      this.setPhase('estimating')
      const estimate = evidence.matchEstimate ?? estimateOffset(evidence.fresh.official, evidence.fresh.commentary, {
        ...this.deps.estimateOptions,
        maxOffsetSeconds: activeMaxOffset,
        appliedOffsetSeconds: offsetFromRewind(applied),
      })
      if (estimate.status === 'rejected') {
        return this.fail(
          startedAt,
          dryRun,
          {
            kind: 'rejected',
            reason: estimate.reason,
            message: offsetRejectionText(estimate.reason, activeMaxOffset),
          },
          { samples, jumps, diagnostics },
        )
      }
      if (!evidence.readingsFresh || (evidence.endedEarly && !evidence.ready)) {
        return this.fail(startedAt, dryRun, {
          kind: 'not-ready', message: '请等倒计时连续走动几秒后重试',
        }, { samples, jumps, diagnostics })
      }
      estimateValue = estimate

      let snapshots = this.collectSnapshots()
      let stageATargetOffset = estimate.totalOffsetSeconds
      let plan = this.planOffset(stageATargetOffset, applied, snapshots)
      planValue = plan

      if (dryRun) {
        return this.finish({
          phase: 'done',
          dryRun,
          estimate,
          plan,
          applied: false,
          failure: null,
          divergence: null,
          samples,
          jumps: countJumps(jumps),
          startedAt,
          finishedAt: this.now(),
          diagnostics,
        })
      }

      this.setPhase('applying')
      applicationStarted = true
      appliedValue = { ...applied }
      const actualPlan = (
        base: OffsetPlan | undefined,
        overrides?: Partial<Pick<OffsetPlan, 'requestedOffset' | 'seeks' | 'limited' | 'limitReason'>>,
      ): OffsetPlan | undefined => {
        if (!base || !appliedValue) return base
        const next: OffsetPlan = {
          ...base,
          ...overrides,
          rewindAfter: { ...appliedValue },
          effectiveOffset: offsetFromRewind(appliedValue),
        }
        if (overrides && !overrides.limitReason) delete next.limitReason
        return next
      }
      const publishRewind = (rewind: AppliedRewind): void => {
        if (this.stale(token)) return
        appliedValue = rewind
        this.deps.onAppliedRewind?.({ ...rewind })
      }
      const residual = estimate.residualSeconds
      const deadband = this.options.rateDeadbandSeconds ?? DEFAULTS.rateDeadbandSeconds
      const aligned = Math.abs(residual) <= (mode === 'manual'
        ? this.options.maxDivergenceSeconds ?? DEFAULTS.maxDivergenceSeconds : deadband)
      // A silent check that already measured within deadband changed neither playhead;
      // skip an extra 6-18 s verification pass so static screens never flip done -> failed.
      if (mode === 'silent' && aligned && !this.deps.requireVerification?.()) {
        return this.finish({
          phase: 'done',
          dryRun,
          estimate,
          plan: actualPlan(plan, { seeks: [], limited: false, limitReason: undefined }) ?? plan,
          applied: true,
          appliedRewind: appliedValue,
          failure: null,
          divergence: Math.abs(residual),
          samples,
          jumps: countJumps(jumps),
          startedAt,
          finishedAt: this.now(),
          diagnostics,
        })
      }
      let needsSeek = !aligned && (
        mode === 'manual'
        || exceedsRateNudgeSeekThreshold(residual, this.options.seekThresholdSeconds)
        || !this.deps.setPlaybackRate
      )
      const impreciseLiveRoles = new Set<SourceRole>()
      const stageAInterruptedLiveRoles = new Set<SourceRole>()
      if (!aligned && !needsSeek) {
        const nudge = await this.applyRateNudge(
          residual,
          snapshots,
          applied,
          token,
          publishRewind,
          { preferFastestRole: mode === 'manual' },
          diagnostics,
          'stage-a',
        )
        const ratePlan = actualPlan(plan, { seeks: [], limited: false, limitReason: undefined }) ?? plan
        if (this.stale(token)) {
          return this.fail(startedAt, dryRun, { kind: 'cancelled', message: '已取消自动对齐' }, {
            samples, jumps, estimate, plan: ratePlan, applied: true, appliedRewind: appliedValue, diagnostics,
          })
        }
        if (nudge.kind === 'failed') {
          return this.fail(startedAt, dryRun, {
            kind: 'verify-failed',
            message: nudge.reason === 'paused'
              ? '播放已暂停，自动对齐微调已停止，请恢复播放后重试'
              : '未能对齐，请等播放恢复后重试',
            divergence: Math.abs(nudge.error),
          }, { samples, jumps, estimate, plan: ratePlan, applied: true, appliedRewind: appliedValue, divergence: Math.abs(nudge.error), diagnostics })
        }
        // An external seek/discontinuity invalidated the pre-nudge estimate; skip seeking on
        // stale numbers and fall straight into verification for a fresh visual measurement.
        needsSeek = nudge.kind === 'seek'
        if (needsSeek) {
          // Drift can grow while nudging (or unplanned live lag may have been partially absorbed).
          // Re-plan from current media positions, actual rewind, and remaining visual error.
          snapshots = this.collectSnapshots()
          stageATargetOffset = round(offsetFromRewind(appliedValue) + nudge.error)
          plan = this.planOffset(stageATargetOffset, appliedValue, snapshots)
          planValue = plan
        } else {
          plan = ratePlan
          planValue = plan
        }
      }
      let stageASeekInterrupted = false
      if (needsSeek && plan.seeks.length > 0) {
        const stageASeekStart = this.monotonicNow()
        // Recompute executed seeks and limit status from each real pre-seek snapshot so a live window
        // that grew during an earlier seek does not leave a stale buffer-limit on the plan.
        const plannedRoles = this.orderedSeekRoles(plan)
        const executedSeeks: OffsetPlan['seeks'] = []
        let limited = plan.missingRoles.length > 0
        let limitReason: OffsetPlan['limitReason'] = plan.missingRoles.length > 0 ? 'not-ready' : undefined
        for (const role of plannedRoles) {
          const beforeSeek = this.collectSnapshots()
          const beforeSeekStates = this.capturePlaybackStates()
          // The previous role may have spent seconds buffering its seek or absorbed live lag.
          // Derive each next target from current media time and updated targetOffset.
          const currentPlan = this.planOffset(stageATargetOffset, appliedValue, beforeSeek)
          const currentSeek = currentPlan.seeks.find((entry) => entry.role === role)
          if (!currentSeek) {
            if (currentPlan.missingRoles.includes(role)) {
              limited = true
              limitReason = 'not-ready'
            }
            continue
          }
          executedSeeks.push(currentSeek)
          if (currentSeek.clamped) {
            limited = true
            if (limitReason !== 'not-ready') limitReason = 'buffer-limit'
          }
          const seekTarget = currentSeek.exactTo ?? currentSeek.to
          const seekMeta = currentSeek.absorbedLiveLag ? { absorbedLiveLag: currentSeek.absorbedLiveLag } : undefined
          const requestedDelta = seekTarget - (beforeSeek[role]?.currentTime ?? currentSeek.from)
          const outcome = await this.seekWithOutcome(role, seekTarget, mode, seekMeta)
          if (this.stale(token)) {
            diagnostics.stageASeekMs = Math.max(0, Math.round(this.monotonicNow() - stageASeekStart))
            return this.fail(startedAt, dryRun, { kind: 'cancelled', message: '已取消自动对齐' }, {
              samples, jumps, estimate,
              plan: actualPlan(plan, { requestedOffset: round(stageATargetOffset), seeks: executedSeeks, limited, limitReason }),
              applied: true, appliedRewind: appliedValue, diagnostics,
            })
          }
          const afterSeek = this.collectSnapshots()
          const afterSeekStates = this.capturePlaybackStates()
          const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
          const from = beforeSeek[role]?.currentTime
          const to = afterSeek[role]?.currentTime
          const peerBefore = beforeSeek[peer]?.currentTime
          const peerAfter = afterSeek[peer]?.currentTime
          const peerAdvance = peerBefore !== undefined && peerAfter !== undefined ? peerAfter - peerBefore : 0
          const actualDelta = from !== undefined && to !== undefined ? round(to - from) : undefined
          const landingMissRaw = from !== undefined && to !== undefined ? Math.abs((to - peerAdvance) - seekTarget) : undefined
          diagnostics.seeks.push({
            stage: 'stage-a',
            role,
            requestedDeltaSeconds: round(requestedDelta),
            ...(actualDelta !== undefined ? { actualDeltaSeconds: actualDelta } : {}),
            ...(landingMissRaw !== undefined ? { landingMissSeconds: round(landingMissRaw) } : {}),
            ok: outcome.ok,
            settled: outcome.settled,
            clean: outcome.clean,
            ...(outcome.reason ? { reason: outcome.reason } : {}),
          })
          if (!outcome.settled) {
            diagnostics.stageASeekMs = Math.max(0, Math.round(this.monotonicNow() - stageASeekStart))
            return this.fail(
              startedAt,
              dryRun,
              {
                kind: 'seek-failed',
                message: role === 'official' ? '画面未能跳转' : '解说未能跳转',
              },
              {
                samples, jumps, estimate,
                plan: actualPlan(plan, { requestedOffset: round(stageATargetOffset), seeks: executedSeeks, limited, limitReason }),
                applied: true, appliedRewind: appliedValue, diagnostics,
              },
            )
          }
          const targetInterrupted = !outcome.clean
            || (beforeSeekStates !== null && afterSeekStates !== null
              && hasTimelineJump(beforeSeekStates[role], afterSeekStates[role], { allowActiveSeek: outcome.dispatched }))
          const peerInterrupted = beforeSeekStates !== null && afterSeekStates !== null
            && hasTimelineJump(beforeSeekStates[peer], afterSeekStates[peer])
          const isLiveRole = beforeSeek[role]?.timebase.kind === 'live'
          if (targetInterrupted || peerInterrupted) {
            if (isLiveRole && outcome.settled) {
              if (!targetInterrupted && !outcome.ok) {
                // Target itself settled cleanly yet missed its landing target (e.g. keyframe snap);
                // preserve that confirmed imprecision even though the peer also jumped.
                impreciseLiveRoles.add(role)
              } else if (targetInterrupted) {
                // Only mark the role whose own seek was interrupted; a peer hiccup never implies
                // this role's decoder cannot seek accurately. Track Stage-A-only interruptions
                // separately so large audible residuals (>= 1 s) can still try one fast in-buffer
                // verification seek instead of crawling at +-5% for 20-38 s.
                stageAInterruptedLiveRoles.add(role)
              }
            }
            // Unconfirmed/interrupted landing: discard stale target seeks and fall into fresh verification.
            stageASeekInterrupted = true
            limited = false
            limitReason = undefined
            break
          }
          let landingMiss = 0
          if (from !== undefined && to !== undefined) {
            landingMiss = landingMissRaw ?? 0
            const settled = this.settleSeekAccounting(
              role,
              appliedValue,
              stageATargetOffset,
              currentSeek.absorbedLiveLag ?? 0,
              beforeSeek,
              afterSeek,
            )
            publishRewind(settled.applied)
            stageATargetOffset = settled.targetOffset
          }
          if (isLiveRole && (!outcome.ok || landingMiss > SEEK_TOLERANCE_SECONDS)) {
            impreciseLiveRoles.add(role)
          }
          // A live decoder can land at a nearby keyframe. This is not success:
          // only fresh visual verification below may accept or correct that landing.
          const movedLive = isLiveRole && this.deps.playbackState
            && !afterSeekStates?.[role].seeking
            && from !== undefined && to !== undefined && Math.abs(to - from) > 0.05
          const snappedLiveSubGop = !outcome.ok && !movedLive
            && this.canRecoverLiveKeyframeSnap(
              role,
              beforeSeek,
              afterSeek[role],
              requestedDelta,
              mode,
              undefined,
              appliedValue,
            )
          if (!outcome.ok && !movedLive && !snappedLiveSubGop) {
            diagnostics.stageASeekMs = Math.max(0, Math.round(this.monotonicNow() - stageASeekStart))
            return this.fail(
              startedAt,
              dryRun,
              {
                kind: 'seek-failed',
                message: role === 'official' ? '画面未能跳转' : '解说未能跳转',
              },
              {
                samples, jumps, estimate,
                plan: actualPlan(plan, { requestedOffset: round(stageATargetOffset), seeks: executedSeeks, limited, limitReason }),
                applied: true, appliedRewind: appliedValue, diagnostics,
              },
            )
          }
        }
        diagnostics.stageASeekMs = Math.max(0, Math.round(this.monotonicNow() - stageASeekStart))
        plan = actualPlan(plan, { requestedOffset: round(stageATargetOffset), seeks: executedSeeks, limited, limitReason }) ?? plan
        planValue = plan
      }
      // A confirmed clamped seek only proves that the reachable part was applied.
      // It must not pass verification against that shortened target as success.
      if (needsSeek && !stageASeekInterrupted && plan.limited) {
        const clamped = plan.seeks.find((entry) => entry.clamped)
        const who = clamped ? (clamped.role === 'official' ? '画面' : '解说') : ''
        const missing = Math.abs(stageATargetOffset - offsetFromRewind(appliedValue))
        const bufferMessage = missing >= 0.1
          ? `${who}缓冲不足，还差 ${missing.toFixed(1)} 秒未调完，继续播放等一会儿再试（请勿刷新）`
          : `${who}缓冲不足，未完全调整，继续播放等一会儿再试（请勿刷新）`
        return this.fail(startedAt, dryRun, plan.limitReason === 'buffer-limit'
          ? {
              kind: 'buffer-limit',
              message: bufferMessage,
              ...(clamped ? { clampedRole: clamped.role } : {}),
              targetOffsetSeconds: stageATargetOffset,
            }
          : {
              kind: 'not-ready',
              message: '片源未就绪，未完全调整',
            }, {
              samples, jumps, estimate,
              plan: actualPlan(plan, { requestedOffset: round(stageATargetOffset) }),
              applied: true, appliedRewind: appliedValue, diagnostics,
            })
      }

      this.setPhase('verifying')
      const verifyStart = this.monotonicNow()
      const verification = await this.verifyAndCorrect(
        token, appliedValue, publishRewind, samples, jumps, mode, impreciseLiveRoles, stageAInterruptedLiveRoles, !stageASeekInterrupted, diagnostics,
      )
      diagnostics.verifyTotalMs = Math.max(0, Math.round(this.monotonicNow() - verifyStart))
      const divergence = verification.divergence
      const finalPlan = actualPlan(verification.plan ?? plan) ?? plan
      if (verification.failure) {
        return this.fail(startedAt, dryRun, verification.failure, {
          samples, jumps, estimate, plan: finalPlan, applied: true, appliedRewind: appliedValue,
          ...(divergence !== null ? { divergence } : {}),
          diagnostics,
        })
      }

      return this.finish({
        phase: 'done',
        dryRun,
        estimate,
        plan: finalPlan,
        applied: true,
        appliedRewind: appliedValue,
        failure: null,
        divergence,
        samples,
        jumps: countJumps(jumps),
        startedAt,
        finishedAt: this.now(),
        diagnostics,
      })
    } catch (error) {
      const errorPlan = applicationStarted && planValue && appliedValue
        ? { ...planValue, rewindAfter: { ...appliedValue }, effectiveOffset: offsetFromRewind(appliedValue) }
        : planValue
      return this.fail(
        startedAt,
        dryRun,
        {
          kind: 'seek-failed',
          message: error instanceof Error ? error.message : String(error),
        },
        { samples, jumps, estimate: estimateValue, plan: errorPlan, applied: applicationStarted, appliedRewind: appliedValue, diagnostics },
      )
    } finally {
      // Only restore rates if this run still owns the token; cancel() already restored synchronously.
      if (token === this.runToken) {
        this.setRateNudging(false)
        this.restorePlaybackRates()
      }
      this.running = false
      this.deps.onRunLifecycle?.()
    }
  }

  private restorePlaybackRates(): void {
    for (const role of SOURCE_ROLES) {
      try {
        this.deps.setPlaybackRate?.(role, 1)
      } catch {
        // A removed media element must not prevent restoring the other source.
      }
    }
  }

  private playable(): boolean {
    return SOURCE_ROLES.every(role => {
      const snapshot = this.deps.snapshot(role)
      const state = this.deps.playbackState?.(role)
      return snapshot?.ready && Number.isFinite(snapshot.currentTime)
        && (!state || (!state.paused && !state.seeking && !state.ended && !state.busy && state.readyState >= 3))
    })
  }

  private capturePlaybackStates(): Record<SourceRole, TimelineStamp & { observationRevision: number }> | null {
    if (!this.deps.playbackState) return null
    const read = (role: SourceRole) => {
      const state = this.deps.playbackState!(role)
      return {
        generation: state.generation,
        discontinuities: state.discontinuities,
        continuityRevision: state.continuityRevision,
        seekRevision: state.seekRevision,
        nativeSeekRevision: state.nativeSeekRevision,
        seeking: state.seeking,
        observationRevision: state.observationRevision,
      }
    }
    return { official: read('official'), commentary: read('commentary') }
  }

  private hasAnyTimelineInterrupt(
    before: Record<SourceRole, TimelineStamp & { observationRevision: number }> | null,
    after: Record<SourceRole, TimelineStamp & { observationRevision: number }> | null,
    options: { checkObservation?: boolean; requireNotSeeking?: boolean } = {},
  ): boolean {
    if (!before || !after) return false
    return SOURCE_ROLES.some(role =>
      hasTimelineJump(before[role], after[role], { requireNotSeeking: options.requireNotSeeking ?? true })
      || (Boolean(options.checkObservation) && after[role].observationRevision !== before[role].observationRevision),
    )
  }

  /** Require observed progress on a monotonic deadline, not just seeked or poll counts. */
  private async settlePlayback(token: number, onStability?: (stableSamples: number) => void): Promise<boolean> {
    const settleMs = Math.max(200, (this.options.settleSeconds ?? DEFAULTS.settleSeconds) * 1000)
    const maxWaitMs = 8_000
    const maxStepMs = 1_000
    const startedAt = this.monotonicNow()
    if (!this.deps.playbackState) {
      await this.sleep(settleMs)
      const elapsed = this.monotonicNow() - startedAt
      return !this.stale(token) && Number.isFinite(elapsed) && elapsed < maxWaitMs && this.playable()
    }
    let previous = this.collectSnapshots()
    let lastAt = startedAt
    let stableMs = 0
    let stableSamples = 0
    const maxIterations = Math.ceil(maxWaitMs / 100) * 4
    let iterations = 0
    while (this.monotonicNow() - startedAt < maxWaitMs && iterations < maxIterations) {
      iterations += 1
      if (this.stale(token)) return false
      await this.sleep(100)
      if (this.stale(token)) return false
      const nowAt = this.monotonicNow()
      const totalElapsed = nowAt - startedAt
      const stepMs = nowAt - lastAt
      lastAt = nowAt
      if (!Number.isFinite(totalElapsed) || totalElapsed >= maxWaitMs) return false
      const current = this.collectSnapshots()
      // Reject throttled oversized wakes as stable progress while still counting them against the 8s deadline.
      if (!Number.isFinite(stepMs) || stepMs <= 0 || stepMs > maxStepMs) {
        stableMs = 0
        stableSamples = 0
        onStability?.(0)
        previous = current
        continue
      }
      const stepSec = stepMs / 1000
      const advancing = this.playable() && SOURCE_ROLES.every(role => {
        const delta = (current[role]?.currentTime ?? NaN) - (previous[role]?.currentTime ?? NaN)
        const rawRate = this.deps.playbackState!(role).playbackRate
        const rate = rawRate !== undefined && Number.isFinite(rawRate) && rawRate > 0
          ? Math.max(0.5, Math.min(2, rawRate)) : 1
        return delta >= stepSec * rate * 0.25 && delta <= stepSec * rate * 2.5
      })
      if (advancing) {
        stableMs += stepMs
        stableSamples += 1
        onStability?.(stableSamples)
      } else {
        stableMs = 0
        stableSamples = 0
        onStability?.(0)
      }
      if (stableSamples >= 2 && stableMs >= settleMs) return true
      previous = current
    }
    return false
  }

  /** Account for one-sided buffering as well as intentional correction. */
  private progressRewind(applied: AppliedRewind, before: Partial<Record<SourceRole, MediaSnapshot>>): AppliedRewind {
    const after = this.collectSnapshots()
    if (!before.official || !before.commentary || !after.official || !after.commentary) return applied
    const correction = (after.commentary.currentTime - before.commentary.currentTime)
      - (after.official.currentTime - before.official.currentTime)
    if (!Number.isFinite(correction)) return applied
    const common = Math.min(applied.official, applied.commentary)
    const offset = offsetFromRewind(applied) + correction
    return { official: round(common + Math.max(0, offset)), commentary: round(common + Math.max(0, -offset)) }
  }

  /** A normal early finish uses the same evidence gate as the final measurement. */
  private async sampleClockEvidence(
    token: number,
    windowMs: number,
    samples: Record<SourceRole, number>,
    allJumps: Record<SourceRole, ClockJumpEvent[]>,
    estimateOptions: EstimateOptions,
    freshBoundary: FreshCaptureBoundary | null = null,
  ): Promise<{
    fresh: Record<SourceRole, ClockJumpEvent[]>; interrupted: boolean; ready: boolean; endedEarly: boolean; readingsFresh: boolean
    matchEstimate?: OffsetEstimate; matchFailure?: string; matchFailureReason?: FrameMatchFailureReason
    measuredResidualSeconds?: number; measuredOffsetSeconds?: number; limitSeconds?: number
    freshContinuation?: FreshCaptureBoundary | null
    matchDiagnostics?: MatchDiagnostics
  }> {
    const beforeStates = this.capturePlaybackStates()
    const controller = this
    const measure = this.deps.measureMatch ?? this.deps.measureFrames
    const match = measure?.({
      windowMs,
      appliedOffsetSeconds: estimateOptions.appliedOffsetSeconds ?? 0,
      fresh: this.phaseValue === 'verifying',
      ...(freshBoundary ? { freshBoundary } : {}),
      signal: { get aborted() { return controller.stale(token) } },
    })
    if (match) {
      const result = await match
      for (const role of SOURCE_ROLES) samples[role] += result.samples[role]
      const afterStates = this.capturePlaybackStates()
      const timelineInterrupted = result.reason === 'interrupted'
        || this.hasAnyTimelineInterrupt(beforeStates, afterStates, { checkObservation: true })
        || (Boolean(result.estimate) && !this.playable())
      if (timelineInterrupted) {
        return {
          fresh: { official: [], commentary: [] },
          interrupted: true,
          ready: false,
          readingsFresh: false,
          endedEarly: false,
          matchFailure: result.reason === 'interrupted'
            ? (result.message ?? '匹配期间发生换源或跳转，请重试')
            : '匹配期间发生换源或跳转，请重试',
          matchFailureReason: 'interrupted',
          ...(result.diagnostics ? { matchDiagnostics: result.diagnostics } : {}),
        }
      }
      return { fresh: { official: [], commentary: [] }, interrupted: false, ready: !!result.estimate,
        readingsFresh: !!result.estimate, endedEarly: false, matchEstimate: result.estimate,
        matchFailure: result.estimate ? undefined : result.message ?? '未取得可靠的匹配结果',
        matchFailureReason: result.estimate ? undefined : result.reason,
        measuredResidualSeconds: result.estimate ? undefined : result.measuredResidualSeconds,
        measuredOffsetSeconds: result.estimate ? undefined : result.measuredOffsetSeconds,
        limitSeconds: result.estimate ? undefined : result.limitSeconds,
        ...(result.freshContinuation ? { freshContinuation: result.freshContinuation } : {}),
        ...(result.diagnostics ? { matchDiagnostics: result.diagnostics } : {}) }
    }
    const detectors = { official: new ClockJumpDetector('official', this.options.jumpOptions),
      commentary: new ClockJumpDetector('commentary', this.options.jumpOptions) }
    const fresh: Record<SourceRole, ClockJumpEvent[]> = { official: [], commentary: [] }
    const lastReadingAt: Record<SourceRole, number> = { official: -Infinity, commentary: -Infinity }
    const lastSeconds: Record<SourceRole, number | null> = { official: null, commentary: null }
    const lastMediaTime: Record<SourceRole, number | null> = { official: null, commentary: null }
    const minConfidence = Math.max(MIN_SYNC_CONFIDENCE,
      this.options.jumpOptions?.minConfidence ?? MIN_SYNC_CONFIDENCE,
      estimateOptions.minConfidence ?? MIN_SYNC_CONFIDENCE)
    let interrupted = false, endedEarly = false
    const inspectPlayback = (): void => {
      const currentStates = this.capturePlaybackStates()
      interrupted ||= !this.playable()
        || this.hasAnyTimelineInterrupt(beforeStates, currentStates, { checkObservation: true })
    }
    const readingsFresh = (): boolean => SOURCE_ROLES.every(role => {
      const age = this.now() - lastReadingAt[role]
      return Number.isFinite(age) && age >= 0 && age <= 600
    })
    const ready = (): boolean => {
      inspectPlayback()
      return !this.stale(token) && !interrupted && readingsFresh()
        && fresh.official.length >= 2 && fresh.commentary.length >= 2
        && estimateOffset(fresh.official, fresh.commentary, { ...estimateOptions, minConfidence }).status === 'ok'
    }
    const resetEvidence = (): void => {
      // A reset, reverse tick or skipped interval starts a new common observation
      // epoch. Neither role may lend old jumps to a new countdown sequence.
      for (const role of SOURCE_ROLES) {
        fresh[role].length = 0
        detectors[role].reset()
        lastSeconds[role] = null
        lastMediaTime[role] = null
        lastReadingAt[role] = -Infinity
      }
    }
    const self = this
    await this.deps.sample(windowMs, (role, outcome) => {
      samples[role]++
      inspectPlayback()
      lastReadingAt[role] = -Infinity
      if (outcome.status === 'success'
        && Number.isFinite(outcome.reading.confidence)
        && outcome.reading.confidence >= minConfidence
        && parseCountdown(outcome.reading.text, this.options.jumpOptions?.format) === outcome.reading.seconds) {
        const value = outcome.reading.seconds, mediaTime = outcome.reading.mediaTime, wallTime = outcome.reading.wallTime
        const previous = lastSeconds[role], previousMedia = lastMediaTime[role]
        const finiteMediaTime = Number.isFinite(mediaTime)
        const finiteWallTime = Number.isFinite(wallTime)
        // Invalidate on the first contrary frame, before the detector waits for
        // confirmation. Otherwise a peer callback could finish on the old chain.
        if ((previous !== null && (value > previous || previous - value > 1))
          || (finiteMediaTime && previousMedia !== null && (mediaTime < previousMedia
            || mediaTime - previousMedia > (this.options.jumpOptions?.jumpIntervalRange?.[1] ?? 2.5)))) resetEvidence()
        if (!finiteMediaTime || !finiteWallTime) return
        lastSeconds[role] = value
        lastMediaTime[role] = mediaTime
        const receivedAt = this.now()
        const capturedAge = (this.deps.readingClock?.() ?? receivedAt) - wallTime
        // Capture age is measured in the frame clock's epoch, then translated
        // onto the run clock. Time since arrival must still age the evidence.
        if (Number.isFinite(capturedAge) && capturedAge >= 0) lastReadingAt[role] = receivedAt - capturedAge
      } else if (outcome.status === 'success'
        && (!Number.isFinite(outcome.reading.mediaTime) || !Number.isFinite(outcome.reading.wallTime))) {
        return
      }
      const pushed = detectors[role].push(outcome)
      if (pushed.dropped === 'not-decrement' || pushed.dropped === 'abnormal-interval') {
        resetEvidence()
        detectors[role].push(outcome)
      }
      if (pushed.event) { fresh[role].push(pushed.event); allJumps[role].push(pushed.event) }
    }, {
      get aborted() { return self.stale(token) },
      get completed() {
        const completed = ready()
        endedEarly ||= completed
        return completed
      },
    })
    const evidenceReady = ready()
    // A late callback or media interruption invalidates an earlier completion.
    return { fresh, interrupted, ready: evidenceReady, endedEarly, readingsFresh: readingsFresh() }
  }

  private async verifyAndCorrect(
    token: number,
    initialApplied: AppliedRewind,
    publish: (rewind: AppliedRewind) => void,
    samples: Record<SourceRole, number>,
    allJumps: Record<SourceRole, ClockJumpEvent[]>,
    mode: AutoSyncMode,
    initialImpreciseLiveRoles: ReadonlySet<SourceRole> = new Set(),
    initialStageAInterruptedLiveRoles: ReadonlySet<SourceRole> = new Set(),
    allowInitialPreCapture = false,
    diagnostics?: AutoSyncDiagnostics,
  ): Promise<{ divergence: number | null; failure: AutoSyncFailure | null; plan?: OffsetPlan }> {
    let carried = initialApplied
    let divergence: number | null = null
    const impreciseLiveRoles = new Set<SourceRole>(initialImpreciseLiveRoles)
    const stageAInterruptedLiveRoles = new Set<SourceRole>(initialStageAInterruptedLiveRoles)
    const verifiedLiveSeekRoles = new Set<SourceRole>()
    const overshootAttemptedRoles = new Set<SourceRole>()
    let alreadySettled = false
    let allowNextPreCapture = allowInitialPreCapture
    let pendingFreshContinuation: FreshCaptureBoundary | null = null
    const update = (rewind: AppliedRewind): void => { carried = rewind; publish(rewind) }
    const cancelled = (): AutoSyncFailure => ({ kind: 'cancelled', message: '已取消自动对齐' })
    const failed = (message: string): AutoSyncFailure => ({ kind: 'verify-failed', message, divergence: divergence ?? Infinity })
    const tolerance = this.options.maxDivergenceSeconds ?? DEFAULTS.maxDivergenceSeconds
    const maxCorrections = Math.max(0, Math.min(3, this.options.maxCorrectionPasses ?? DEFAULTS.maxCorrectionPasses))
    const usesMatchSampler = Boolean(this.deps.measureMatch ?? this.deps.measureFrames)
    const maxConsecutiveVerifyFailures = maxCorrections
    const maxTotalVerifyRetries = maxCorrections + (usesMatchSampler && maxCorrections > 0 ? 2 : 0)
    let correctionsUsed = 0
    let consecutiveVerifyFailures = 0
    let totalVerifyRetries = 0
    let totalVerifyRetryElapsedMs = 0
    const canRetryVerify = (attemptElapsedMs: number): boolean => {
      if (consecutiveVerifyFailures >= maxConsecutiveVerifyFailures) return false
      if (totalVerifyRetries >= maxTotalVerifyRetries) return false
      const nextRetryElapsedMs = totalVerifyRetryElapsedMs + Math.max(0, attemptElapsedMs)
      if (usesMatchSampler && nextRetryElapsedMs > MAX_VERIFY_RETRY_ELAPSED_MS) return false
      consecutiveVerifyFailures += 1
      totalVerifyRetries += 1
      totalVerifyRetryElapsedMs = nextRetryElapsedMs
      if (diagnostics) diagnostics.verifyRetriesUsed = totalVerifyRetries
      return true
    }
    const nudgeFailureMessage = (error: number, reason?: 'paused' | 'timeout' | 'not-ready'): string => {
      if (reason === 'paused') return '播放已暂停，自动对齐微调已停止，请恢复播放后重试'
      if (mode === 'manual') {
        return `微调对齐超时（仍相差约 ${Math.abs(error).toFixed(2)} 秒），请确认播放正常后重试或手动调整`
      }
      return '未能确认对齐结果'
    }
    const nudgeTuning = (
      currentSnapshots?: Partial<Record<SourceRole, MediaSnapshot>>,
      isPostSeekFallback = false,
    ): {
      seekThresholdSeconds?: number
      deadbandSeconds?: number
      audibleGain?: number
      allowedRoles?: ReadonlySet<SourceRole>
      preferFastestRole?: boolean
    } | undefined => {
      if (mode !== 'manual' && !isPostSeekFallback) return undefined
      const configuredDeadband = this.options.rateDeadbandSeconds ?? DEFAULTS.rateDeadbandSeconds
      const allowedRoles = currentSnapshots
        ? new Set<SourceRole>(SOURCE_ROLES.filter(role => currentSnapshots[role]?.timebase.kind === 'live'))
        : undefined
      return {
        seekThresholdSeconds: RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
        deadbandSeconds: mode === 'manual' ? Math.min(configuredDeadband, 0.06) : configuredDeadband,
        audibleGain: 0.5,
        preferFastestRole: mode === 'manual',
        ...(allowedRoles ? { allowedRoles } : {}),
      }
    }
    try {
    while (true) {
      this.setPhase('verifying')
      let freshBoundary: FreshCaptureBoundary | null = pendingFreshContinuation
      pendingFreshContinuation = null
      if (!alreadySettled) {
        freshBoundary = null
        const beforeSettle = this.collectSnapshots()
        const beforeSettleState = this.capturePlaybackStates()
        const offsetBeforeSettle = offsetFromRewind(carried)
        const allowPreCapture = allowNextPreCapture && Boolean(this.deps.beginFreshPreCapture)
        const stable = await this.settlePlayback(token, allowPreCapture ? (stableSamples) => {
          if (stableSamples === 1 && freshBoundary === null) {
            freshBoundary = this.deps.beginFreshPreCapture?.() ?? null
          } else if (stableSamples === 0 && freshBoundary !== null) {
            freshBoundary = null
            this.deps.endFreshPreCapture?.()
          }
        } : undefined)
        if (this.stale(token)) {
          this.deps.endFreshPreCapture?.()
          return { divergence, failure: cancelled() }
        }
        const afterSettle = this.collectSnapshots()
        const afterSettleState = this.capturePlaybackStates()
        const settleInterrupted = this.hasAnyTimelineInterrupt(beforeSettleState, afterSettleState)
        if (!settleInterrupted) {
          update(this.progressRewind(carried, beforeSettle))
          const settleDelta = offsetFromRewind(carried) - offsetBeforeSettle
          if (Math.abs(settleDelta) > tolerance) {
            freshBoundary = null
            this.deps.endFreshPreCapture?.()
            // Positive settleDelta means commentary advanced further than official (official stalled).
            const driftedRole: SourceRole = settleDelta > 0 ? 'official' : 'commentary'
            if (afterSettle[driftedRole]?.timebase.kind === 'live') {
              impreciseLiveRoles.add(driftedRole)
            }
          }
        } else {
          freshBoundary = null
          this.deps.endFreshPreCapture?.()
        }
        if (!stable) {
          this.deps.endFreshPreCapture?.()
          return { divergence, failure: failed('复核时播放仍在暂停或缓冲，尚未确认对齐') }
        }
      }
      alreadySettled = false
      allowNextPreCapture = false

      const beforeSample = this.collectSnapshots()
      const beforeSampleState = this.capturePlaybackStates()
      const verifyMaxOffset = this.activeMaxOffset()
      const estimateOptions = {
        ...this.deps.estimateOptions,
        maxOffsetSeconds: verifyMaxOffset,
        appliedOffsetSeconds: offsetFromRewind(carried),
        maxAnchorSpreadSeconds: Math.min(0.2, this.deps.estimateOptions?.maxAnchorSpreadSeconds ?? 0.2),
      }
      const attemptStart = this.monotonicNow()
      if (diagnostics) diagnostics.verifyAttempts += 1
      const evidence = await this.sampleClockEvidence(token,
        Math.max(3, this.options.verificationWindowSeconds ?? DEFAULTS.verificationWindowSeconds) * 1000,
        samples, allJumps, estimateOptions, freshBoundary)
      const attemptElapsedMs = Math.max(0, this.monotonicNow() - attemptStart)
      if (evidence.matchDiagnostics) diagnostics?.verifyMatches.push(evidence.matchDiagnostics)
      if (this.stale(token)) {
        this.deps.endFreshPreCapture?.()
        return { divergence, failure: cancelled() }
      }
      const afterSampleState = this.capturePlaybackStates()
      const sampleTimelineInterrupted = evidence.interrupted
        || evidence.matchFailureReason === 'interrupted'
        || this.hasAnyTimelineInterrupt(beforeSampleState, afterSampleState, { checkObservation: true })
      if (!sampleTimelineInterrupted) {
        update(this.progressRewind(carried, beforeSample))
      }
      if (evidence.matchFailure) {
        if (evidence.matchFailureReason === 'cancelled') {
          this.deps.endFreshPreCapture?.()
          return { divergence, failure: cancelled() }
        }
        const retryableReason = evidence.matchFailureReason !== 'worker-error'
          && evidence.matchFailureReason !== 'offset-out-of-range'
        if (retryableReason && canRetryVerify(attemptElapsedMs)) {
          if (!sampleTimelineInterrupted && evidence.freshContinuation && this.playable()) {
            // Preserve the clean post-adjustment fresh capture window across no-action retries.
            pendingFreshContinuation = evidence.freshContinuation
            alreadySettled = true
          } else {
            this.deps.endFreshPreCapture?.()
            pendingFreshContinuation = null
          }
          continue
        }
        this.deps.endFreshPreCapture?.()
        return {
          divergence,
          failure: {
            kind: 'verify-failed',
            message: `复核未通过：${evidence.matchFailure}`,
            divergence: divergence ?? Infinity,
            ...(evidence.matchFailureReason ? { reason: evidence.matchFailureReason } : {}),
            ...(evidence.measuredResidualSeconds !== undefined ? { measuredResidualSeconds: evidence.measuredResidualSeconds } : {}),
            ...(evidence.measuredOffsetSeconds !== undefined ? { measuredOffsetSeconds: evidence.measuredOffsetSeconds } : {}),
            ...(evidence.limitSeconds !== undefined ? { limitSeconds: evidence.limitSeconds } : {}),
          },
        }
      }
      this.deps.endFreshPreCapture?.()
      if (sampleTimelineInterrupted || !evidence.readingsFresh || (evidence.endedEarly && !evidence.ready)) {
        if (canRetryVerify(attemptElapsedMs)) continue
        return { divergence, failure: failed('复核期间播放发生缓冲或跳转，尚未确认对齐') }
      }
      const fresh = evidence.fresh
      const measured = evidence.matchEstimate ?? estimateOffset(fresh.official, fresh.commentary, {
        ...estimateOptions, appliedOffsetSeconds: offsetFromRewind(carried),
      })
      if (measured.status === 'rejected' || (!evidence.matchEstimate && (fresh.official.length < 2 || fresh.commentary.length < 2))) {
        if (canRetryVerify(attemptElapsedMs)) continue
        const reason = evidence.matchFailure ?? (measured.status === 'rejected' ? offsetRejectionText(measured.reason, verifyMaxOffset) : '连续跳秒证据不足')
        return { divergence, failure: failed(`复核未通过：${reason}`) }
      }
      consecutiveVerifyFailures = 0
      divergence = Math.abs(measured.residualSeconds)
      if (divergence <= tolerance) {
        this.deps.onVerified?.(measured.residualSeconds)
        return { divergence, failure: null }
      }
      if (correctionsUsed >= maxCorrections) {
        return { divergence, failure: failed(`对齐后仍相差约 ${divergence.toFixed(2)} 秒，可手动调整`) }
      }
      correctionsUsed += 1
      if (diagnostics) diagnostics.correctionsUsed = correctionsUsed

      this.setPhase('applying')
      let snapshots = this.collectSnapshots()
      // Reconstruct the authoritative target offset from post-`progressRewind` `carried` + live
      // `measured.residualSeconds` so drift accumulated during the sampling window is never double-counted.
      const measuredTargetOffset = round(offsetFromRewind(carried) + measured.residualSeconds)
      const leadingRole: SourceRole = measured.residualSeconds > 0 ? 'official' : 'commentary'
      const laggingRole: SourceRole = leadingRole === 'official' ? 'commentary' : 'official'
      const configuredDeadband = this.options.rateDeadbandSeconds ?? DEFAULTS.rateDeadbandSeconds
      const activeDeadband = mode === 'manual' ? Math.min(configuredDeadband, 0.06) : configuredDeadband

      // Scheme A: When an audible live leading role already proved keyframe-imprecise (or snapped)
      // on a 0.55..4.0 s residual and the peer is silent and live with backward buffer headroom,
      // perform one bounded overshoot rewind past the preceding keyframe so the residual flips sign
      // onto the silent peer, letting it converge at 0.75x (5x faster) instead of a 15-38 s audible crawl.
      const silentLagDiff = this.availableLiveLagFor(laggingRole, carried, snapshots)
      const silentLagUnplanned = silentLagDiff >= RATE_NUDGE_UNPLANNED_MIN_SECONDS
        ? Math.min(divergence, silentLagDiff)
        : 0
      const silentLagDrainable = carried[laggingRole] + silentLagUnplanned
      const silentLagHeadroom = this.forwardHeadroom(laggingRole)
      const silentLagCanFastDrain = divergence < RATE_NUDGE_SEEK_BOUNDARY_SECONDS
        && silentLagDrainable >= divergence - activeDeadband
        && silentLagHeadroom >= Math.min(divergence, silentLagDrainable) + LIVE_NUDGE_MIN_HEADROOM_SECONDS
      const overshootSeek = mode === 'manual'
        && Boolean(this.deps.setPlaybackRate)
        && !overshootAttemptedRoles.has(leadingRole)
        && impreciseLiveRoles.has(leadingRole)
        && !silentLagCanFastDrain
        && divergence >= OVERSHOOT_MIN_RESIDUAL_SECONDS
        && divergence < MAX_SUB_GOP_KEYFRAME_SNAP_SECONDS
        ? this.planSilentOvershootSeek(leadingRole, snapshots, -divergence, mode, carried, overshootAttemptedRoles)
        : null

      if (overshootSeek) {
        overshootAttemptedRoles.add(leadingRole)
        if (diagnostics) diagnostics.overshootHandoffsUsed += 1
        let targetOffset = measuredTargetOffset
        const before = this.collectSnapshots()
        const beforeSeekStates = this.capturePlaybackStates()
        const seekTarget = overshootSeek.exactTo ?? overshootSeek.to
        const requestedDelta = seekTarget - (before[leadingRole]?.currentTime ?? overshootSeek.from)
        const outcome = await this.seekWithOutcome(leadingRole, seekTarget, mode)
        if (this.stale(token)) return { divergence, failure: cancelled() }
        const afterSnapshots = this.collectSnapshots()
        const afterSeekStates = this.capturePlaybackStates()
        const from = before[leadingRole]?.currentTime
        const to = afterSnapshots[leadingRole]?.currentTime
        const peerBefore = before[laggingRole]?.currentTime
        const peerAfter = afterSnapshots[laggingRole]?.currentTime
        const peerAdvance = peerBefore !== undefined && peerAfter !== undefined ? peerAfter - peerBefore : 0
        const landingMissRaw = from !== undefined && to !== undefined ? Math.abs((to - peerAdvance) - seekTarget) : undefined
        diagnostics?.seeks.push({
          stage: 'overshoot-handoff',
          role: leadingRole,
          requestedDeltaSeconds: round(requestedDelta),
          ...(from !== undefined && to !== undefined ? { actualDeltaSeconds: round(to - from) } : {}),
          ...(landingMissRaw !== undefined ? { landingMissSeconds: round(landingMissRaw) } : {}),
          ok: outcome.ok,
          settled: outcome.settled,
          clean: outcome.clean,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        })
        if (!outcome.settled) {
          return { divergence, failure: { kind: 'seek-failed', message: '复核校正跳转未生效' } }
        }
        const targetInterrupted = !outcome.clean
          || (beforeSeekStates !== null && afterSeekStates !== null
            && hasTimelineJump(beforeSeekStates[leadingRole], afterSeekStates[leadingRole], { allowActiveSeek: outcome.dispatched }))
        const peerInterrupted = beforeSeekStates !== null && afterSeekStates !== null
          && hasTimelineJump(beforeSeekStates[laggingRole], afterSeekStates[laggingRole])
        if (targetInterrupted || peerInterrupted) {
          impreciseLiveRoles.add(leadingRole)
          verifiedLiveSeekRoles.add(leadingRole)
          continue
        }
        const settled = this.settleSeekAccounting(
          leadingRole,
          carried,
          targetOffset,
          0,
          before,
          afterSnapshots,
        )
        update(settled.applied)
        targetOffset = settled.targetOffset
        verifiedLiveSeekRoles.add(leadingRole)
        const movedLive = afterSnapshots[leadingRole] !== undefined
          && from !== undefined
          && !afterSeekStates?.[leadingRole].seeking
          && Math.abs(afterSnapshots[leadingRole]!.currentTime - from) > 0.05
        if (!outcome.ok && !movedLive) {
          // Even the overshoot stayed on the same keyframe; compute the settled post-seek residual
          // (incorporating any peer advance during seek recovery) before falling back to rate nudge.
          const fallbackResidual = round(targetOffset - offsetFromRewind(carried))
          if (Math.abs(fallbackResidual) <= tolerance) {
            allowNextPreCapture = true
            continue
          }
          if (Math.abs(fallbackResidual) < RATE_NUDGE_SEEK_BOUNDARY_SECONDS) {
            const fallback = await this.applyRateNudge(
              fallbackResidual,
              afterSnapshots,
              carried,
              token,
              update,
              nudgeTuning(afterSnapshots, true),
              diagnostics,
              'verify',
            )
            if (this.stale(token)) return { divergence, failure: cancelled() }
            if (fallback.kind === 'failed') {
              divergence = Math.abs(fallback.error)
              return { divergence, failure: failed(nudgeFailureMessage(fallback.error, fallback.reason)) }
            }
            allowNextPreCapture = fallback.kind === 'aligned'
            continue
          }
          return { divergence, failure: { kind: 'seek-failed', message: '复核校正跳转未生效' } }
        }
        // Overshoot moved cleanly: settle playback and converge the flipped residual on the silent peer.
        const beforePostSettle = this.collectSnapshots()
        const beforePostState = this.capturePlaybackStates()
        const postSettled = await this.settlePlayback(token)
        if (this.stale(token)) return { divergence, failure: cancelled() }
        const settledSnapshots = this.collectSnapshots()
        const afterPostState = this.capturePlaybackStates()
        if (this.hasAnyTimelineInterrupt(beforePostState, afterPostState)) {
          continue
        }
        update(this.progressRewind(carried, beforePostSettle))
        if (!postSettled) return { divergence, failure: failed('复核时播放仍在暂停或缓冲，尚未确认对齐') }
        let remaining = targetOffset - offsetFromRewind(carried)
        if (Math.abs(remaining) <= tolerance) {
          alreadySettled = true
          allowNextPreCapture = true
          continue
        }
        const roleHealthy = !this.deps.playbackState || SOURCE_ROLES.every(r => {
          const st = this.deps.playbackState!(r)
          return !st.paused && !st.ended && !st.seeking
        })
        // If a wide keyframe snap left >= 2 s flipped onto the silent peer, re-verify silent status
        // right before dispatching the peer seek (the user may have unmuted it during async seek/settle).
        if (
          Math.abs(remaining) >= RATE_NUDGE_SEEK_BOUNDARY_SECONDS
          && (remaining > 0 ? 'official' : 'commentary') === laggingRole
          && this.deps.isRoleSilent?.(laggingRole) === true
          && roleHealthy
        ) {
          const peerSnap = settledSnapshots[laggingRole]
          if (peerSnap?.ready && peerSnap.timebase.kind === 'live') {
            const peerSeekTarget = peerSnap.currentTime - Math.abs(remaining)
            if (peerSeekTarget >= peerSnap.timebase.seekableStart + 0.1) {
              const beforePeerSeek = this.collectSnapshots()
              const beforePeerStates = this.capturePlaybackStates()
              const peerOutcome = await this.seekWithOutcome(laggingRole, peerSeekTarget, mode)
              if (this.stale(token)) return { divergence, failure: cancelled() }
              const afterPeerSnapshots = this.collectSnapshots()
              const afterPeerStates = this.capturePlaybackStates()
              const pFrom = beforePeerSeek[laggingRole]?.currentTime
              const pTo = afterPeerSnapshots[laggingRole]?.currentTime
              const oBefore = beforePeerSeek[leadingRole]?.currentTime
              const oAfter = afterPeerSnapshots[leadingRole]?.currentTime
              const oAdv = oBefore !== undefined && oAfter !== undefined ? oAfter - oBefore : 0
              const pMiss = pFrom !== undefined && pTo !== undefined ? Math.abs((pTo - oAdv) - peerSeekTarget) : undefined
              diagnostics?.seeks.push({
                stage: 'verify',
                role: laggingRole,
                requestedDeltaSeconds: round(peerSeekTarget - (pFrom ?? peerSnap.currentTime)),
                ...(pFrom !== undefined && pTo !== undefined ? { actualDeltaSeconds: round(pTo - pFrom) } : {}),
                ...(pMiss !== undefined ? { landingMissSeconds: round(pMiss) } : {}),
                ok: peerOutcome.ok,
                settled: peerOutcome.settled,
                clean: peerOutcome.clean,
                ...(peerOutcome.reason ? { reason: peerOutcome.reason } : {}),
              })
              if (!peerOutcome.settled) {
                return { divergence, failure: { kind: 'seek-failed', message: '复核校正跳转未生效' } }
              }
              const peerSeekInterrupted = !peerOutcome.clean
                || (beforePeerStates !== null && afterPeerStates !== null
                  && (hasTimelineJump(beforePeerStates[laggingRole], afterPeerStates[laggingRole], { allowActiveSeek: peerOutcome.dispatched })
                    || hasTimelineJump(beforePeerStates[leadingRole], afterPeerStates[leadingRole])))
              if (peerSeekInterrupted) {
                impreciseLiveRoles.add(laggingRole)
                verifiedLiveSeekRoles.add(laggingRole)
                continue
              }
              const peerSettledAcc = this.settleSeekAccounting(
                laggingRole,
                carried,
                targetOffset,
                0,
                beforePeerSeek,
                afterPeerSnapshots,
              )
              update(peerSettledAcc.applied)
              targetOffset = peerSettledAcc.targetOffset
              verifiedLiveSeekRoles.add(laggingRole)
              if (!peerOutcome.ok || (pMiss ?? Infinity) > SEEK_TOLERANCE_SECONDS) {
                impreciseLiveRoles.add(laggingRole)
              }
              const beforePeerPostSettle = this.collectSnapshots()
              const beforePeerPostState = this.capturePlaybackStates()
              const peerPostSettled = await this.settlePlayback(token)
              if (this.stale(token)) return { divergence, failure: cancelled() }
              const afterPeerPostState = this.capturePlaybackStates()
              if (this.hasAnyTimelineInterrupt(beforePeerPostState, afterPeerPostState)) {
                continue
              }
              update(this.progressRewind(carried, beforePeerPostSettle))
              if (!peerPostSettled) return { divergence, failure: failed('复核时播放仍在暂停或缓冲，尚未确认对齐') }
              remaining = targetOffset - offsetFromRewind(carried)
              if (Math.abs(remaining) <= tolerance) {
                alreadySettled = true
                allowNextPreCapture = true
                continue
              }
            }
          }
        }
        const postOvershootSnaps = this.collectSnapshots()
        const stillHealthy = !this.deps.playbackState || SOURCE_ROLES.every(r => {
          const st = this.deps.playbackState!(r)
          return !st.paused && !st.ended && !st.seeking
        })
        if (stillHealthy && Math.abs(remaining) > tolerance && Math.abs(remaining) < RATE_NUDGE_SEEK_BOUNDARY_SECONDS) {
          const correction = await this.applyRateNudge(
            remaining,
            postOvershootSnaps,
            carried,
            token,
            update,
            nudgeTuning(postOvershootSnaps, true),
            diagnostics,
            'post-seek',
          )
          if (this.stale(token)) return { divergence, failure: cancelled() }
          if (correction.kind === 'failed') {
            divergence = Math.abs(correction.error)
            return { divergence, failure: failed(nudgeFailureMessage(correction.error, correction.reason)) }
          }
          allowNextPreCapture = correction.kind === 'aligned'
        } else {
          allowNextPreCapture = true
        }
        continue
      }

      const plannedCorrection = this.planOffset(measuredTargetOffset, carried, snapshots)
      const plannedTargetRoles = plannedCorrection.seeks.map(entry => entry.role)
      const targetsLiveRole = plannedTargetRoles.length > 0
        && plannedTargetRoles.every(role => snapshots[role]?.timebase.kind === 'live')
      const targetHadLiveImprecision = plannedTargetRoles.some(
        role => impreciseLiveRoles.has(role) || verifiedLiveSeekRoles.has(role),
      )
      const targetHadStageAInterruptOnly = !targetHadLiveImprecision
        && plannedTargetRoles.some(role => stageAInterruptedLiveRoles.has(role))
      const targetsAllSilent = plannedTargetRoles.length > 0
        && plannedTargetRoles.every(role => this.deps.isRoleSilent?.(role) === true)
      const plannedSeekReachable = plannedCorrection.seeks.length > 0
        && !plannedCorrection.limited
        && plannedCorrection.seeks.every(entry => !entry.clamped)
      const stageAInterruptCanRateNudge = targetHadStageAInterruptOnly
        && (divergence < 1.0 || targetsAllSilent || !plannedSeekReachable)
      const isSilentBelowThreshold = mode === 'silent'
        && !exceedsRateNudgeSeekThreshold(divergence, this.options.seekThresholdSeconds)
      const isPostSeekLiveFallback = targetsLiveRole
        && (targetHadLiveImprecision || stageAInterruptCanRateNudge)
        && divergence < RATE_NUDGE_SEEK_BOUNDARY_SECONDS
      const useRateNudge = Boolean(this.deps.setPlaybackRate) && (isSilentBelowThreshold || isPostSeekLiveFallback)
      let targetOffset = measuredTargetOffset
      if (useRateNudge) {
        const correction = await this.applyRateNudge(
          measured.residualSeconds,
          snapshots,
          carried,
          token,
          update,
          nudgeTuning(snapshots, isPostSeekLiveFallback),
          diagnostics,
          'verify',
        )
        if (this.stale(token)) return { divergence, failure: cancelled() }
        if (correction.kind === 'failed') {
          divergence = Math.abs(correction.error)
          return {
            divergence,
            failure: failed(nudgeFailureMessage(correction.error, correction.reason)),
          }
        }
        if (correction.kind !== 'seek') {
          // Converged or interrupted by an external timeline jump: re-measure freshly on the next pass.
          allowNextPreCapture = correction.kind === 'aligned'
          continue
        }
        // Rate nudge handed off to seek (residual crossed boundary or arbitrated rate cannot meet budget).
        snapshots = this.collectSnapshots()
        targetOffset = round(offsetFromRewind(carried) + correction.error)
      }

      const plan = this.planOffset(targetOffset, carried, snapshots)
      if (plan.seeks.length === 0 && plan.limited) {
        return {
          divergence,
          plan,
          failure: plan.limitReason === 'not-ready'
            ? { kind: 'not-ready', message: '片源未就绪，无法完成复核校正' }
            : {
                kind: 'buffer-limit',
                message: '缓存长度不足，无法完成复核校正',
                targetOffsetSeconds: plan.requestedOffset,
              },
        }
      }
      const plannedRoles = this.orderedSeekRoles(plan)
      const executedLiveRoles = new Set<SourceRole>()
      let verificationSeekInterrupted = false
      for (const role of plannedRoles) {
        const before = this.collectSnapshots()
        const beforeSeekStates = this.capturePlaybackStates()
        const currentPlan = this.planOffset(targetOffset, carried, before)
        const seek = currentPlan.seeks.find(item => item.role === role)
        if (!seek) {
          if (currentPlan.missingRoles.includes(role)) {
            return {
              divergence,
              plan: currentPlan,
              failure: { kind: 'not-ready', message: '片源未就绪，无法完成复核校正' },
            }
          }
          continue
        }
        // Only abort for buffer-limit when THIS role's own seek is clamped, so a non-clamped
        // forward live-lag absorption seek runs first before replanning the peer's rewind.
        if (seek.clamped) {
          const remainingResidual = round(targetOffset - offsetFromRewind(carried))
          const canFallbackToRateNudge = !useRateNudge
            && Boolean(this.deps.setPlaybackRate)
            && before[seek.role]?.timebase.kind === 'live'
            && stageAInterruptedLiveRoles.has(seek.role)
            && Math.abs(remainingResidual) > tolerance
            && Math.abs(remainingResidual) < RATE_NUDGE_SEEK_BOUNDARY_SECONDS
          if (canFallbackToRateNudge) {
            impreciseLiveRoles.add(seek.role)
            const correction = await this.applyRateNudge(
              remainingResidual,
              before,
              carried,
              token,
              update,
              nudgeTuning(before, true),
              diagnostics,
              'verify',
            )
            if (this.stale(token)) return { divergence, failure: cancelled() }
            if (correction.kind === 'failed') {
              divergence = Math.abs(correction.error)
              return {
                divergence,
                failure: failed(nudgeFailureMessage(correction.error, correction.reason)),
              }
            }
            if (correction.kind !== 'seek') {
              verificationSeekInterrupted = true
              allowNextPreCapture = correction.kind === 'aligned'
              break
            }
          }
          return {
            divergence,
            plan: currentPlan,
            failure: {
              kind: 'buffer-limit',
              message: '缓存长度不足，无法完成复核校正',
              clampedRole: seek.role,
              targetOffsetSeconds: currentPlan.requestedOffset,
            },
          }
        }
        const seekTarget = seek.exactTo ?? seek.to
        const seekMeta = seek.absorbedLiveLag ? { absorbedLiveLag: seek.absorbedLiveLag } : undefined
        const requestedDelta = seekTarget - (before[seek.role]?.currentTime ?? seek.from)
        const outcome = await this.seekWithOutcome(seek.role, seekTarget, mode, seekMeta)
        if (this.stale(token)) return { divergence, failure: cancelled() }
        const afterSnapshots = this.collectSnapshots()
        const afterSeekStates = this.capturePlaybackStates()
        const peer: SourceRole = seek.role === 'official' ? 'commentary' : 'official'
        const from = before[seek.role]?.currentTime
        const after = afterSnapshots[seek.role]
        const peerBefore = before[peer]?.currentTime
        const peerAfter = afterSnapshots[peer]?.currentTime
        const peerAdvance = peerBefore !== undefined && peerAfter !== undefined ? peerAfter - peerBefore : 0
        const landingMissRaw = after && from !== undefined ? Math.abs((after.currentTime - peerAdvance) - seekTarget) : undefined
        diagnostics?.seeks.push({
          stage: 'verify',
          role: seek.role,
          requestedDeltaSeconds: round(requestedDelta),
          ...(after && from !== undefined ? { actualDeltaSeconds: round(after.currentTime - from) } : {}),
          ...(landingMissRaw !== undefined ? { landingMissSeconds: round(landingMissRaw) } : {}),
          ok: outcome.ok,
          settled: outcome.settled,
          clean: outcome.clean,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        })
        if (!outcome.settled) {
          return { divergence, failure: { kind: 'seek-failed', message: '复核校正跳转未生效' } }
        }
        const targetInterrupted = !outcome.clean
          || (beforeSeekStates !== null && afterSeekStates !== null
            && hasTimelineJump(beforeSeekStates[seek.role], afterSeekStates[seek.role], { allowActiveSeek: outcome.dispatched }))
        const peerInterrupted = beforeSeekStates !== null && afterSeekStates !== null
          && hasTimelineJump(beforeSeekStates[peer], afterSeekStates[peer])
        const isLiveSeek = before[seek.role]?.timebase.kind === 'live'
        if (targetInterrupted || peerInterrupted) {
          if (isLiveSeek && outcome.settled && (targetInterrupted || !outcome.ok)) {
            impreciseLiveRoles.add(seek.role)
            verifiedLiveSeekRoles.add(seek.role)
          }
          verificationSeekInterrupted = true
          break
        }
        const settled = this.settleSeekAccounting(
          seek.role,
          carried,
          targetOffset,
          seek.absorbedLiveLag ?? 0,
          before,
          afterSnapshots,
        )
        update(settled.applied)
        targetOffset = settled.targetOffset
        const landingMiss = landingMissRaw ?? Infinity
        const seekMissed = !outcome.ok || landingMiss > SEEK_TOLERANCE_SECONDS
        if (isLiveSeek) {
          executedLiveRoles.add(seek.role)
          verifiedLiveSeekRoles.add(seek.role)
          if (seekMissed) impreciseLiveRoles.add(seek.role)
        }
        const movedLive = isLiveSeek && this.deps.playbackState
          && !afterSeekStates?.[seek.role].seeking
          && after && Math.abs(after.currentTime - (before[seek.role]?.currentTime ?? seek.from)) > 0.05
        const snappedSubGop = !outcome.ok && !movedLive
          && this.canRecoverLiveKeyframeSnap(
            seek.role,
            before,
            after,
            requestedDelta,
            mode,
            overshootAttemptedRoles,
            carried,
          )
        if (!outcome.ok && !movedLive && !snappedSubGop) {
          return { divergence, failure: { kind: 'seek-failed', message: '复核校正跳转未生效' } }
        }
        if (snappedSubGop) break
      }
      if (!verificationSeekInterrupted && plan.missingRoles.length > 0) {
        const postPlan = this.planOffset(targetOffset, carried, this.collectSnapshots())
        if (postPlan.missingRoles.length > 0) {
          return {
            divergence,
            plan: postPlan,
            failure: { kind: 'not-ready', message: '片源未就绪，无法完成复核校正' },
          }
        }
      }
      if (verificationSeekInterrupted) {
        // Unconfirmed/interrupted seek invalidated targetOffset; re-sample fresh visual evidence next pass.
        continue
      }
      // After a live verification seek, settle playback before closing the pass so both keyframe
      // snap misses and post-seek decoder warmup stalls can be absorbed smoothly in the same pass,
      // leaving the following pass free for an independent fresh visual verification.
      if (executedLiveRoles.size > 0 && this.deps.setPlaybackRate) {
        const beforePostSettle = this.collectSnapshots()
        const beforePostState = this.capturePlaybackStates()
        const postSettled = await this.settlePlayback(token)
        if (this.stale(token)) return { divergence, failure: cancelled() }
        const settledSnapshots = this.collectSnapshots()
        const afterPostState = this.capturePlaybackStates()
        const postInterrupted = this.hasAnyTimelineInterrupt(beforePostState, afterPostState)
        if (postInterrupted) {
          // External timeline jump during post-seek settling invalidated targetOffset; discard
          // the jump delta and re-sample fresh visual evidence on the next pass.
          continue
        }
        update(this.progressRewind(carried, beforePostSettle))
        if (!postSettled) return { divergence, failure: failed('复核时播放仍在暂停或缓冲，尚未确认对齐') }
        const remaining = targetOffset - offsetFromRewind(carried)
        if (Math.abs(remaining) > tolerance) {
          for (const role of executedLiveRoles) impreciseLiveRoles.add(role)
          const remainingPlan = this.planOffset(targetOffset, carried, settledSnapshots)
          const remainingTargetsLive = remainingPlan.seeks.length > 0
            && remainingPlan.seeks.every(entry => settledSnapshots[entry.role]?.timebase.kind === 'live')
          const roleHealthy = !this.deps.playbackState || SOURCE_ROLES.every(r => {
            const st = this.deps.playbackState!(r)
            return !st.paused && !st.ended && !st.seeking
          })
          if (remainingTargetsLive && roleHealthy && Math.abs(remaining) < RATE_NUDGE_SEEK_BOUNDARY_SECONDS) {
            const correction = await this.applyRateNudge(
              remaining,
              settledSnapshots,
              carried,
              token,
              update,
              nudgeTuning(settledSnapshots, true),
              diagnostics,
              'post-seek',
            )
            if (this.stale(token)) return { divergence, failure: cancelled() }
            if (correction.kind === 'failed') {
              divergence = Math.abs(correction.error)
              return {
                divergence,
                failure: failed(nudgeFailureMessage(correction.error, correction.reason)),
              }
            }
            allowNextPreCapture = correction.kind === 'aligned'
          } else {
            allowNextPreCapture = true
          }
        } else {
          alreadySettled = true
          allowNextPreCapture = true
        }
      } else {
        allowNextPreCapture = true
      }
    }
    } finally {
      this.deps.endFreshPreCapture?.()
    }
  }

  private planSilentOvershootSeek(
    role: SourceRole,
    snapshots: Partial<Record<SourceRole, MediaSnapshot>>,
    requestedDelta: number,
    mode: AutoSyncMode,
    currentApplied: AppliedRewind,
    overshootAttemptedRoles?: ReadonlySet<SourceRole>,
  ): OffsetPlan['seeks'][number] | null {
    if (mode !== 'manual' || !this.deps.setPlaybackRate) return null
    if (overshootAttemptedRoles?.has(role)) return null
    if (!Number.isFinite(requestedDelta) || requestedDelta >= 0) return null
    const magnitude = Math.abs(requestedDelta)
    if (magnitude >= MAX_SUB_GOP_KEYFRAME_SNAP_SECONDS) return null
    const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
    if (this.deps.isRoleSilent?.(role) === true || this.deps.isRoleSilent?.(peer) !== true) return null
    const leadSnap = snapshots[role]
    const peerSnap = snapshots[peer]
    if (leadSnap?.timebase.kind !== 'live' || peerSnap?.timebase.kind !== 'live' || !leadSnap.ready || !peerSnap.ready) {
      return null
    }
    if (this.deps.playbackState) {
      const peerState = this.deps.playbackState(peer)
      if (peerState.paused || peerState.ended || peerState.seeking) return null
    }
    if (this.deps.effectiveNudgeSpeed) {
      const silentSpeed = this.deps.effectiveNudgeSpeed(peer, SILENT_MIN_NUDGE_RATE)
      if (silentSpeed < MIN_SILENT_HANDOFF_SPEED) return null
    }
    const margin = magnitude < RATE_NUDGE_SEEK_BOUNDARY_SECONDS
      ? OVERSHOOT_MARGIN_SUB_2S_SECONDS
      : OVERSHOOT_MARGIN_WIDE_GOP_SECONDS
    const leadBackwardHeadroom = leadSnap.currentTime - leadSnap.timebase.seekableStart
    const peerBackwardHeadroom = peerSnap.currentTime - peerSnap.timebase.seekableStart
    if (leadBackwardHeadroom < magnitude + margin || peerBackwardHeadroom < margin + 1.0) return null
    const sign = role === 'official' ? 1 : -1
    const overshootTotalOffset = round(offsetFromRewind(currentApplied) + sign * (magnitude + margin))
    const dirLimits = resolveOffsetLimits(this.activeMaxOffset())
    const dirLimit = overshootTotalOffset >= 0 ? dirLimits.official : dirLimits.commentary
    if (Math.abs(overshootTotalOffset) > dirLimit) return null
    const overshootPlan = this.planOffset(overshootTotalOffset, currentApplied, snapshots)
    const singleSeek = !overshootPlan.limited && overshootPlan.seeks.length === 1
      ? overshootPlan.seeks[0]!
      : null
    if (
      !singleSeek
      || singleSeek.role !== role
      || singleSeek.clamped
      || singleSeek.from - (singleSeek.exactTo ?? singleSeek.to) < magnitude + 0.5
    ) {
      return null
    }
    return singleSeek
  }

  private canRecoverLiveKeyframeSnap(
    role: SourceRole,
    beforeSnapshots: Partial<Record<SourceRole, MediaSnapshot>>,
    after: MediaSnapshot | undefined,
    requestedDelta: number,
    mode: AutoSyncMode,
    overshootAttemptedRoles?: ReadonlySet<SourceRole>,
    currentApplied?: AppliedRewind,
  ): boolean {
    const before = beforeSnapshots[role]
    if (before?.timebase.kind !== 'live' || !after?.ready || !this.deps.playbackState || !this.deps.setPlaybackRate) {
      return false
    }
    const state = this.deps.playbackState(role)
    if (state.paused || state.ended || state.seeking) return false
    if (Math.abs(requestedDelta) < RATE_NUDGE_SEEK_BOUNDARY_SECONDS) return true
    if (!currentApplied) return false
    return this.planSilentOvershootSeek(role, beforeSnapshots, requestedDelta, mode, currentApplied, overshootAttemptedRoles) !== null
  }

  private forwardHeadroom(role: SourceRole): number {
    const snap = this.deps.snapshot(role)
    if (!snap?.ready || !Number.isFinite(snap.currentTime)) return 0
    if (snap.timebase.kind === 'vod') return Math.max(0, snap.timebase.duration - snap.currentTime)
    const ceiling = this.deps.liveCeiling?.(role)
    const safeEnd = ceiling != null && Number.isFinite(ceiling)
      ? Math.min(snap.timebase.seekableEnd, ceiling)
      : snap.timebase.seekableEnd - 3
    const headroom = safeEnd - snap.currentTime
    return Number.isFinite(headroom) ? Math.max(0, headroom) : 0
  }

  private async applyRateNudge(
    residual: number,
    before: Partial<Record<SourceRole, MediaSnapshot>>,
    applied: AppliedRewind,
    token: number,
    publish: (rewind: AppliedRewind) => void,
    tuning?: {
      seekThresholdSeconds?: number
      deadbandSeconds?: number
      gain?: number
      audibleGain?: number
      allowedRoles?: ReadonlySet<SourceRole>
      preferFastestRole?: boolean
    },
    diagnostics?: AutoSyncDiagnostics,
    stage: AutoSyncNudgeDiagnostic['stage'] = 'verify',
  ): Promise<{ kind: 'aligned' | 'seek' | 'interrupted' | 'failed'; error: number; reason?: 'paused' | 'timeout' | 'not-ready' }> {
    const leadingRole: SourceRole = residual > 0 ? 'official' : 'commentary'
    const laggingRole: SourceRole = leadingRole === 'official' ? 'commentary' : 'official'
    const deadband = tuning?.deadbandSeconds ?? this.options.rateDeadbandSeconds ?? DEFAULTS.rateDeadbandSeconds
    const seekThreshold = tuning?.seekThresholdSeconds ?? this.options.seekThresholdSeconds
    const preferFastestRole = Boolean(tuning?.preferFastestRole)
    const isRoleAllowed = (candidate: SourceRole): boolean => !tuning?.allowedRoles || tuning.allowedRoles.has(candidate)
    const allowLag = isRoleAllowed(laggingRole)
    const allowLead = isRoleAllowed(leadingRole)
    const bothPositive = applied.official > deadband && applied.commentary > deadband
    const diffLag = this.availableLiveLagFor(laggingRole, applied, before)
    const unplannedBudget = diffLag >= RATE_NUDGE_UNPLANNED_MIN_SECONDS
      ? Math.min(Math.abs(residual), diffLag)
      : 0
    const drainable = applied[laggingRole] + unplannedBudget
    const lagHeadroom = this.forwardHeadroom(laggingRole)
    const lagSilent = this.deps.isRoleSilent?.(laggingRole) ?? false
    const leadSilent = this.deps.isRoleSilent?.(leadingRole) ?? false
    const appliedDrainNeed = Math.min(Math.abs(residual), applied[laggingRole])
    // Prefer accelerating the lagging role when it already carries rewind headroom or differential
    // unplanned live lag and sits safely above the 0.25 s live-edge floor (or can partially drain
    // fast on a silent track before handing off cleanly to the leading role).
    const canDrainApplied = applied[laggingRole] > deadband
      && (bothPositive || applied[laggingRole] >= Math.abs(residual) - deadband)
      && (
        lagHeadroom >= appliedDrainNeed + LIVE_NUDGE_MIN_HEADROOM_SECONDS
        || (allowLead && lagSilent && !leadSilent && lagHeadroom >= LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS)
      )
    // Unplanned live lag on an anchor stream typically has forwardHeadroom === |residual|;
    // admit it whenever safe headroom exceeds the 0.25 s live-edge switch threshold so
    // micro-stalls drain smoothly at 1.05x instead of ratcheting the leading peer.
    const canAbsorbUnplanned = unplannedBudget > deadband
      && drainable >= Math.abs(residual) - deadband
      && lagHeadroom >= 0.5
    const canDrainLag = canDrainApplied || canAbsorbUnplanned
    const rateConfigFor = (candidate: SourceRole) => resolveRoleRateLimits({
      silent: this.deps.isRoleSilent?.(candidate) ?? false,
      isLive: this.deps.snapshot(candidate)?.timebase.kind === 'live',
      headroomSeconds: this.forwardHeadroom(candidate),
      audibleGain: tuning?.audibleGain,
      gainOverride: tuning?.gain,
    })
    const estimateRoleEta = (candidate: SourceRole, accelerating: boolean, targetError = residual): number => {
      const cfg = rateConfigFor(candidate)
      const { peakRate, maxRateOffset } = directionalPeakNudge(accelerating ? 1.01 : 0.99, cfg)
      if (maxRateOffset <= 1e-4) return Infinity
      const peakSpeed = this.deps.effectiveNudgeSpeed
        ? this.deps.effectiveNudgeSpeed(candidate, peakRate)
        : maxRateOffset
      if (peakSpeed < 0.01) return Infinity
      return estimateRateNudgeSeconds(targetError, peakSpeed, {
        deadbandSeconds: deadband,
        gain: cfg.gain,
        silent: cfg.silent,
        maxRateOffset,
      })
    }
    let role: SourceRole
    let initialEstimatedSeconds: number | undefined
    if (canDrainLag && allowLag && allowLead) {
      const lagEta = estimateRoleEta(laggingRole, true)
      const leadEta = estimateRoleEta(leadingRole, false)
      const leadSignificantlyFaster = Number.isFinite(leadEta) && (
        !Number.isFinite(lagEta)
        || (leadEta <= lagEta * 0.5 && lagEta - leadEta >= (leadSilent && !lagSilent ? 1.5 : 4.0))
      )
      if (leadSignificantlyFaster && (preferFastestRole || !canAbsorbUnplanned)) {
        role = leadingRole
        initialEstimatedSeconds = leadEta
      } else {
        role = laggingRole
        initialEstimatedSeconds = Number.isFinite(lagEta) ? lagEta : undefined
      }
    } else if (canDrainLag && allowLag) {
      role = laggingRole
      const eta = estimateRoleEta(laggingRole, true)
      if (Number.isFinite(eta)) initialEstimatedSeconds = eta
    } else if (allowLead) {
      role = leadingRole
      const eta = estimateRoleEta(leadingRole, false)
      if (Number.isFinite(eta)) initialEstimatedSeconds = eta
    } else if (allowLag && drainable > deadband && lagHeadroom >= Math.abs(residual) + LIVE_NUDGE_MIN_HEADROOM_SECONDS) {
      role = laggingRole
      const eta = estimateRoleEta(laggingRole, true)
      if (Number.isFinite(eta)) initialEstimatedSeconds = eta
    } else {
      return { kind: 'seek', error: residual }
    }
    const initialOfficial = before.official?.currentTime
    const initialCommentary = before.commentary?.currentTime
    if (initialOfficial === undefined || initialCommentary === undefined) {
      return { kind: 'failed', error: residual, reason: 'not-ready' }
    }
    const initialStates = this.capturePlaybackStates()
    let baseApplied: AppliedRewind = { ...applied }
    let baseOfficial = initialOfficial
    let baseCommentary = initialCommentary
    let segmentResidual = residual
    let segmentUnplannedBudget = role === laggingRole ? unplannedBudget : 0
    let latestApplied: AppliedRewind = { ...applied }
    let latestOfficial = initialOfficial
    let latestCommentary = initialCommentary
    let timelineInterrupted = false
    const hasTimelineInterrupt = (): boolean => {
      if (timelineInterrupted) return true
      if (!initialStates) return false
      return this.hasAnyTimelineInterrupt(initialStates, this.capturePlaybackStates())
    }
    const pollMs = 100
    const rawConfigured = this.options.rateTimeoutSeconds
    const hasConfiguredTimeout = rawConfigured !== undefined && Number.isFinite(rawConfigured)
    const baseTimeoutMs = hasConfiguredTimeout
      ? Math.max(pollMs, Math.round(Math.max(0, rawConfigured) * 1000))
      : DEFAULTS.rateTimeoutSeconds * 1000
    const maxAllowedTimeoutMs = hasConfiguredTimeout ? baseTimeoutMs : 65_000
    let timeoutMs = baseTimeoutMs
    const startedAt = this.monotonicNow()
    let segmentStartedAt = startedAt
    let segmentInitialError = residual
    let segmentEstimatedSeconds = initialEstimatedSeconds
    let firstPoll = true
    let peakObservedError = Math.abs(residual)
    let error = residual
    const maxIterations = Math.ceil(maxAllowedTimeoutMs / pollMs) * 4
    let iterations = 0
    const recordNudgeSegment = (
      outcome: AutoSyncNudgeDiagnostic['outcome'],
      reason?: 'paused' | 'timeout' | 'not-ready',
    ): void => {
      diagnostics?.nudges.push({
        stage,
        role,
        silent: this.deps.isRoleSilent?.(role) ?? false,
        initialErrorSeconds: round(segmentInitialError),
        finalErrorSeconds: round(error),
        ...(segmentEstimatedSeconds !== undefined ? { estimatedSeconds: round(segmentEstimatedSeconds) } : {}),
        elapsedMs: Math.max(0, Math.round(this.monotonicNow() - segmentStartedAt)),
        outcome,
        ...(reason ? { reason } : {}),
      })
    }
    const recordNudge = (
      outcome: 'aligned' | 'seek' | 'interrupted' | 'failed',
      reason?: 'paused' | 'timeout' | 'not-ready',
    ): { kind: 'aligned' | 'seek' | 'interrupted' | 'failed'; error: number; reason?: 'paused' | 'timeout' | 'not-ready' } => {
      recordNudgeSegment(outcome, reason)
      return reason ? { kind: outcome, error, reason } : { kind: outcome, error }
    }
    const capture = (): boolean => {
      const official = this.deps.snapshot('official')
      const commentary = this.deps.snapshot('commentary')
      if (!official?.ready || !commentary?.ready || !Number.isFinite(official.currentTime) || !Number.isFinite(commentary.currentTime)) {
        return false
      }
      // Equal natural progress cancels. Waiting while paused or stalled changes
      // no media time and therefore can never be mistaken for convergence.
      latestOfficial = official.currentTime
      latestCommentary = commentary.currentTime
      const corrected = latestCommentary - baseCommentary - (latestOfficial - baseOfficial)
      error = segmentResidual - corrected
      const roleCorrection = role === 'official' ? corrected : -corrected
      const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
      const absorbed = segmentUnplannedBudget > 0
        ? Math.min(segmentUnplannedBudget, Math.max(0, -roleCorrection))
        : 0
      const rewind = baseApplied[role] + roleCorrection + absorbed
      latestApplied = {
        ...baseApplied,
        [role]: round(Math.max(0, rewind)),
        [peer]: round(baseApplied[peer] + Math.max(0, -rewind)),
      }
      publish(latestApplied)
      return true
    }
    this.captureRateProgress = () => { if (!hasTimelineInterrupt()) capture() }
    this.setRateNudging(true)
    try {
      while (true) {
        if (this.stale(token)) return recordNudge('failed')
        iterations += 1
        if (this.deps.playbackState) {
          for (const candidate of SOURCE_ROLES) {
            const state = this.deps.playbackState(candidate)
            if (state.paused || state.ended) {
              return recordNudge('failed', 'paused')
            }
          }
          if (hasTimelineInterrupt()) {
            timelineInterrupted = true
            return recordNudge('interrupted')
          }
        }
        if (!capture()) return recordNudge('failed', 'not-ready')
        const elapsedMs = Math.max(0, this.monotonicNow() - startedAt)
        // Enforce monotonic deadline BEFORE checking convergence or expanding budget after a late wake.
        if (!firstPoll && (elapsedMs >= timeoutMs || iterations > maxIterations)) {
          return recordNudge('failed', 'timeout')
        }
        let cfg = rateConfigFor(role)
        let action = rateNudgeAction(error, role, {
          seekThresholdSeconds: seekThreshold,
          deadbandSeconds: deadband,
          gain: cfg.gain,
          silent: cfg.silent,
          minRate: cfg.minRate,
          maxRate: cfg.maxRate,
        })
        if (action.kind === 'rate' && action.rate > 1 && isLiveHeadroomBlocked(this.forwardHeadroom(action.role))) {
          const nextRole: SourceRole = action.role === 'official' ? 'commentary' : 'official'
          if (!isRoleAllowed(nextRole)) {
            return recordNudge('seek')
          }
          // Stop accelerating before touching the safe live edge; switch to slowing the peer.
          recordNudgeSegment('handoff')
          this.deps.setPlaybackRate?.(action.role, 1)
          baseApplied = { ...latestApplied }
          baseOfficial = latestOfficial
          baseCommentary = latestCommentary
          segmentResidual = error
          segmentUnplannedBudget = 0
          segmentStartedAt = this.monotonicNow()
          segmentInitialError = error
          role = nextRole
          const nextEta = estimateRoleEta(role, false, error)
          segmentEstimatedSeconds = Number.isFinite(nextEta) ? nextEta : undefined
          cfg = rateConfigFor(role)
          action = rateNudgeAction(error, role, {
            seekThresholdSeconds: seekThreshold,
            deadbandSeconds: deadband,
            gain: cfg.gain,
            silent: cfg.silent,
            minRate: cfg.minRate,
            maxRate: cfg.maxRate,
          })
        }
        if (action.kind !== 'rate') return recordNudge(action.kind)
        peakObservedError = Math.max(peakObservedError, Math.abs(error))
        if (this.deps.effectiveNudgeSpeed) {
          const { peakRate, maxRateOffset } = directionalPeakNudge(action.rate, cfg)
          const peakSpeed = this.deps.effectiveNudgeSpeed(action.role, peakRate)
          if (peakSpeed < 0.01) return recordNudge('seek')
          const estimatedSec = estimateRateNudgeSeconds(error, peakSpeed, {
            deadbandSeconds: deadband,
            gain: cfg.gain,
            silent: cfg.silent,
            maxRateOffset,
          })
          if (!hasConfiguredTimeout && peakSpeed < 0.05) {
            const boundedEst = estimateRateNudgeSeconds(peakObservedError, peakSpeed, {
              deadbandSeconds: deadband,
              gain: cfg.gain,
              silent: cfg.silent,
              maxRateOffset,
            })
            const scaledMs = Math.min(maxAllowedTimeoutMs, Math.max(baseTimeoutMs, Math.ceil((boundedEst + 8) * 1000)))
            timeoutMs = Math.max(timeoutMs, scaledMs)
          }
          const remainingBudgetSec = Math.max(0, (timeoutMs - elapsedMs) / 1000)
          if (firstPoll && estimatedSec > remainingBudgetSec) {
            return recordNudge('seek')
          }
        }
        if (elapsedMs >= timeoutMs) return recordNudge('failed', 'timeout')
        firstPoll = false
        this.deps.setPlaybackRate?.(action.role, action.rate)
        await this.sleep(pollMs)
      }
    } finally {
      try {
        if (!this.stale(token) && !hasTimelineInterrupt()) capture()
      } finally {
        this.captureRateProgress = null
        if (token === this.runToken) {
          this.setRateNudging(false)
          this.restorePlaybackRates()
        }
      }
    }
  }

  private liveCeilings(): Partial<Record<SourceRole, number | null>> | undefined {
    if (!this.deps.liveCeiling) return undefined
    return {
      official: this.deps.liveCeiling('official'),
      commentary: this.deps.liveCeiling('commentary'),
    }
  }

  private liveLagFloors(): Partial<Record<SourceRole, number>> | undefined {
    if (!this.deps.liveLagFloor) return undefined
    return {
      official: this.deps.liveLagFloor('official'),
      commentary: this.deps.liveLagFloor('commentary'),
    }
  }

  private availableLiveLagFor(
    role: SourceRole,
    currentApplied: AppliedRewind,
    snapshots: Partial<Record<SourceRole, MediaSnapshot>>,
  ): number {
    if (!this.deps.absorbUnplannedLiveLag || this.deps.canAbsorbLiveLag?.(role) === false) return 0
    return differentialUnplannedLiveLag({
      applied: currentApplied,
      snapshots,
      liveCeilings: this.liveCeilings(),
      liveLagFloors: this.liveLagFloors(),
    })[role]
  }

  private activeMaxOffset(): OffsetLimit {
    return this.deps.maxOffsetSeconds?.() ?? this.deps.estimateOptions?.maxOffsetSeconds ?? MAX_OFFSET_SECONDS
  }

  private planOffset(
    nextOffset: number,
    currentApplied: AppliedRewind,
    snapshots: Partial<Record<SourceRole, MediaSnapshot>>,
  ): OffsetPlan {
    const maxOffsetSeconds = this.activeMaxOffset()
    const clampedNext = clampOffset(nextOffset, maxOffsetSeconds)
    const delta = clampedNext - (currentApplied.official - currentApplied.commentary)
    const laggingRole: SourceRole | null = Math.abs(delta) < 0.001 ? null : delta > 0 ? 'commentary' : 'official'
    const absorbLiveLag = Boolean(
      this.deps.absorbUnplannedLiveLag
      && laggingRole
      && this.deps.canAbsorbLiveLag?.(laggingRole) !== false,
    )
    return planOffsetChange({
      nextOffset,
      applied: currentApplied,
      snapshots,
      maxOffsetSeconds,
      liveCeilings: this.liveCeilings(),
      ...(absorbLiveLag
        ? {
            absorbLiveLag: true,
            absorbLiveLagMinSeconds: AUTO_ABSORB_LIVE_LAG_MIN_SECONDS,
            liveLagFloors: this.liveLagFloors(),
          }
        : {}),
    })
  }

  private orderedSeekRoles(plan: OffsetPlan): SourceRole[] {
    const absorbing = plan.seeks.filter(entry => (entry.absorbedLiveLag ?? 0) > 0).map(entry => entry.role)
    const others = plan.seeks.filter(entry => (entry.absorbedLiveLag ?? 0) <= 0).map(entry => entry.role)
    return [...absorbing, ...others]
  }

  private settleSeekAccounting(
    role: SourceRole,
    currentApplied: AppliedRewind,
    targetOffset: number,
    plannedAbsorb: number,
    before: Partial<Record<SourceRole, MediaSnapshot>>,
    after: Partial<Record<SourceRole, MediaSnapshot>>,
  ): { applied: AppliedRewind; targetOffset: number } {
    const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
    const from = before[role]?.currentTime
    const to = after[role]?.currentTime
    if (from === undefined || to === undefined) {
      return { applied: currentApplied, targetOffset }
    }
    const peerBefore = before[peer]?.currentTime
    const peerAfter = after[peer]?.currentTime
    const peerAdvance = peerBefore !== undefined && peerAfter !== undefined ? peerAfter - peerBefore : 0
    const netForward = (to - from) - peerAdvance
    if (plannedAbsorb > 0 && netForward > 0) {
      // On a live-lag absorption seek, forward movement (including slight keyframe overshoot
      // past the safe live ceiling) reduces the visual gap without inventing carried rewind on
      // the unmoved peer. Any net forward beyond the available lag unwinds only this role's own
      // carried rewind down to 0, and any remainder reduces targetOffset directly.
      const lagCap = Math.max(plannedAbsorb, this.availableLiveLagFor(role, currentApplied, before))
      const baseAbsorbed = Math.min(lagCap, netForward)
      const beyondLag = Math.max(0, netForward - baseAbsorbed)
      const unwoundRole = Math.min(currentApplied[role], beyondLag)
      const overshootAbsorbed = Math.max(0, beyondLag - unwoundRole)
      const totalAbsorbed = baseAbsorbed + overshootAbsorbed
      const nextApplied: AppliedRewind = {
        ...currentApplied,
        [role]: round(Math.max(0, currentApplied[role] - unwoundRole)),
      }
      const nextTargetOffset = totalAbsorbed > 0
        ? round(targetOffset - (role === 'commentary' ? totalAbsorbed : -totalAbsorbed))
        : targetOffset
      return { applied: nextApplied, targetOffset: nextTargetOffset }
    }
    const rewind = currentApplied[role] - netForward
    const nextApplied: AppliedRewind = {
      ...currentApplied,
      [role]: round(Math.max(0, rewind)),
      [peer]: round(currentApplied[peer] + Math.max(0, -rewind)),
    }
    return { applied: nextApplied, targetOffset }
  }

  private seek(role: SourceRole, target: number, mode: AutoSyncMode, meta?: { absorbedLiveLag?: number }): Promise<boolean> {
    return mode === 'manual' && this.deps.seekManual
      ? this.deps.seekManual(role, target, meta)
      : this.deps.seek(role, target, meta)
  }

  private async seekWithOutcome(
    role: SourceRole,
    target: number,
    mode: AutoSyncMode,
    meta?: { absorbedLiveLag?: number },
  ): Promise<MediaSeekOutcome> {
    if (mode === 'manual' && this.deps.seekManualDetailed) {
      return this.deps.seekManualDetailed(role, target, meta)
    }
    if (this.deps.seekDetailed) {
      return this.deps.seekDetailed(role, target, meta)
    }
    const ok = await this.seek(role, target, mode, meta)
    const state = this.deps.playbackState?.(role)
    const stillSeeking = state?.seeking === true
    return {
      ok,
      dispatched: true,
      settled: !stillSeeking,
      clean: !stillSeeking,
      generation: state?.generation ?? 0,
      reason: stillSeeking ? 'timeout' : ok ? 'landed' : 'keyframe-miss',
    }
  }

  private collectSnapshots(): Partial<Record<SourceRole, MediaSnapshot>> {
    const snapshots: Partial<Record<SourceRole, MediaSnapshot>> = {}
    for (const role of SOURCE_ROLES) {
      const snapshot = this.deps.snapshot(role)
      if (snapshot) snapshots[role] = snapshot
    }
    return snapshots
  }

  private stale(token: number): boolean {
    return this.aborted || token !== this.runToken
  }

  private fail(
    startedAt: number,
    dryRun: boolean,
    failure: AutoSyncFailure,
    extra: {
      samples?: Record<SourceRole, number>
      jumps?: Record<SourceRole, ClockJumpEvent[]>
      estimate?: OffsetEstimate
      plan?: OffsetPlan
      applied?: boolean
      appliedRewind?: AppliedRewind
      divergence?: number
      diagnostics?: AutoSyncDiagnostics
    } = {},
  ): AutoSyncRunResult {
    return this.finish({
      phase: 'failed',
      dryRun,
      estimate: extra.estimate ?? null,
      plan: extra.plan ?? null,
      applied: extra.applied ?? false,
      ...(extra.appliedRewind ? { appliedRewind: extra.appliedRewind } : {}),
      failure,
      divergence: extra.divergence ?? null,
      samples: extra.samples ?? { official: 0, commentary: 0 },
      jumps: extra.jumps ? countJumps(extra.jumps) : { official: 0, commentary: 0 },
      startedAt,
      finishedAt: this.now(),
      ...(extra.diagnostics ? { diagnostics: extra.diagnostics } : {}),
    })
  }

  private finish(result: AutoSyncRunResult): AutoSyncRunResult {
    this.lastResult = result
    this.setPhase(result.phase)
    this.running = false
    return result
  }
}

function countJumps(jumps: Record<SourceRole, ClockJumpEvent[]>): Record<SourceRole, number> {
  return { official: jumps.official.length, commentary: jumps.commentary.length }
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

export const AUTO_SYNC_PHASE_TEXT: Record<AutoSyncPhase, string> = {
  idle: '待机',
  sampling: '正在读取双方倒计时',
  estimating: '正在计算延迟差',
  applying: '正在调整播放位置',
  verifying: '正在校验结果',
  done: '已完成',
  failed: '未完成',
}
