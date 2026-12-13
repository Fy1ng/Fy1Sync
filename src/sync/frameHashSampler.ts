import { FrameGrabber, FULL_FRAME_ROI, startFrameLoop } from '../recognition/frameGrabber'
import {
  MAX_AUTO_ALIGN_OFFSET_SECONDS,
  MAX_OFFSET_SECONDS,
  MIN_BUFFER_RETENTION_SECONDS,
  resolveOffsetLimits,
  SOURCE_ROLES,
  type SourceRole,
} from '../core/types'
import type { RoiRect } from '../core/profileSchema'
import type { FrameHashConfig, HashRequest, HashResponse } from './frameHashProtocol'
import { DEFAULT_SCENE_SENSITIVITY, type HashFrame, type HashMatch, type SceneRelation, type SceneVerifiedMapping } from './frameHashCore.mjs'
import type {
  FreshCaptureBoundary,
  MatchDiagnostics,
  MatchFailureReason as FrameMatchFailureReason,
  MatchMeasurement,
  MatchRequest,
  MatchSampler,
} from './matchSampler'
import { isContinuousPlaybackPosition } from './peerSyncModel'
import { projectCropToRegion } from './autoSwitchCommentary'

export interface SceneCheckOptions {
  minCapturedAt?: number
  requireVerifiedMapping?: boolean
  /** Optional visual scene sensitivity (0..100, default 50); overrides `config().sceneSensitivity` when set. */
  sensitivity?: number
  /** When true, caller must invoke `result.commitVerifiedMapping?.()` after its own acceptance guards pass. */
  deferMappingCommit?: boolean
}

export type SceneCheckResult = SceneRelation & {
  evidenceAt?: number
  commitVerifiedMapping?: () => void
}

export type {
  FreshCaptureBoundary,
  MatchFailureReason as FrameMatchFailureReason,
  MatchMeasurement as FrameMeasurement,
  MatchRequest as FrameMeasureRequest,
} from './matchSampler'
interface Anchor { media: number; wall: number; rate: number }
interface CaptureRevision {
  sourceGeneration: number
  attachmentGeneration?: number
  mediaResetRevision?: number
  observationRevision: number
  continuity: string
  seekRevision: number
  nativeSeekRevision?: number
  readinessDropRevision?: number
}
interface CaptureObservation extends Anchor {
  historyEpoch: string
  shortEpoch: string
  continuity: string
  seekRevision: number
  nativeSeekRevision: number
  readinessDropRevision: number
}
interface InFlightFrame {
  id: number
  seq: number
  epoch: string
  pts: number
  wall: number
  capturedAt: number
  historyVersion: number
  shortWindowVersion: number
  seekRevision: number
  nativeSeekRevision: number
  readinessDropRevision: number
}
interface AckedFrameRecord {
  workerGeneration: number
  seq: number
  capturedAt: number
  historyVersion: number
  shortWindowVersion: number
  seekRevision: number
  nativeSeekRevision: number
  readinessDropRevision: number
}
interface AcceptedSceneRecord {
  workerGeneration: number
  officialShortWindowVersion: number
  commentaryShortWindowVersion: number
  officialSeq: number
  commentarySeq: number
}
interface VerifiedMappingRecord {
  mapping: SceneVerifiedMapping
  workerGeneration: number
  officialHistoryVersion: number
  commentaryHistoryVersion: number
  officialHistoryEpoch: string
  commentaryHistoryEpoch: string
  sceneConfigKey: string
  workerHistoryGen?: Record<SourceRole, number>
}
interface PendingExternalJump {
  historyEpoch: string
  continuity: string
  confirmedJump: boolean
  preJump: Anchor
  atWall: number
}
interface RecentContinuityChange {
  historyEpoch: string
  continuity: string
  preBoundary: Anchor
  atWall: number
}
interface SamplerOptions {
  video(role: SourceRole): HTMLVideoElement
  revision(role: SourceRole): CaptureRevision
  config(): FrameHashConfig
  /** Roles that should be sampled; defaults to both roles for dual-stream local matching. */
  activeRoles?(): readonly SourceRole[]
  paused?(role: SourceRole, measuring: boolean): boolean
  /** Shared monotonic millisecond clock (defaults to `performance.now()`). */
  monotonicNow?(): number
  onStatus(status: string): void
}
const REASONS: Record<string, string> = {
  'short-window': '暂未对上，若两路差几十秒请多播一会儿再试',
  'no-candidates': '暂未对上，若两路差几十秒请多播一会儿再试',
  'insufficient-sequence': '暂未对上，若两路差几十秒请多播一会儿再试',
  'ambiguous-sequence': '画面存在多个相似片段，请等进入比赛画面后再试',
  'static-sequence': '当前画面静止，请等比赛画面走动后再试',
  'inconsistent-motion': '两路画面变化不一致，请确认是同一局同视角比赛',
}

function resolveAutoLimits(config?: FrameHashConfig): Record<SourceRole, number> {
  const raw = resolveOffsetLimits(config?.maxOffsetSeconds ?? MAX_OFFSET_SECONDS)
  return {
    official: Math.max(MIN_BUFFER_RETENTION_SECONDS, Math.min(MAX_AUTO_ALIGN_OFFSET_SECONDS, Math.round(raw.official))),
    commentary: Math.max(MIN_BUFFER_RETENTION_SECONDS, Math.min(MAX_AUTO_ALIGN_OFFSET_SECONDS, Math.round(raw.commentary))),
  }
}

function desiredHistorySecondsFor(config?: FrameHashConfig): number {
  const limits = resolveAutoLimits(config)
  return Math.max(45, Math.min(MAX_AUTO_ALIGN_OFFSET_SECONDS + 15, Math.max(limits.official, limits.commentary) + 15))
}

function describeRejection(
  reason: string | undefined,
  historySpan: Record<SourceRole, number>,
  maxAutoLimit = MAX_OFFSET_SECONDS,
): string {
  if (reason === 'ambiguous-sequence' || reason === 'static-sequence' || reason === 'inconsistent-motion') {
    return REASONS[reason]!
  }
  const minSpan = Math.min(historySpan.official, historySpan.commentary)
  const threshold = Math.max(25, maxAutoLimit - 10)
  if (minSpan >= threshold) {
    return `未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 ${maxAutoLimit} 秒）`
  }
  return REASONS[reason ?? ''] ?? '暂未对上，若两路差几十秒请多播一会儿再试'
}

const WORKER_RESTART_BACKOFF_MS = [250, 1_000, 3_000, 8_000] as const
const MAX_WORKER_RESTARTS = 5
const WORKER_STABILITY_MS = 30_000
const SOFT_ERROR_COOLDOWN_MS = 500
const ASYNC_GRAB_FALLBACK_THRESHOLD = 3
const SYNC_GRAB_FALLBACK_MS = 10_000
const ACTIVE_CAPTURE_INTERVAL_SECONDS = 0.031
const ACTIVE_PHASE_FALLBACK_DELAY_MS = 1_250
const ACTIVE_PHASE_FALLBACK_MIN_SAMPLES = 20
const ACTIVE_PHASE_FALLBACK_PREBUFFERED_SAMPLES = 40
const ACTIVE_FULL_RATE_BURST_MS = 3_000
const ACTIVE_PEER_FULL_RATE_DELAY_MS = 1_500
const IDLE_DUAL_CAPTURE_INTERVAL_SECONDS = 0.063
const SYNC_FALLBACK_ACTIVE_INTERVAL_SECONDS = 0.063
const FRESH_MIN_QUERY_INTERVAL_MS = 70
const NORMAL_MIN_QUERY_INTERVAL_MS = 110
const MEASURE_POLL_INTERVAL_MS = 250
const MAX_PRECAPTURE_AGE_MS = 1_500
const MAX_RETAINED_FRESH_WINDOW_AGE_MS = 11_500
const FRESH_MIN_ACCEPTED_PAIRS = 20
const FRESH_MIN_ACCEPTED_SPAN_SECONDS = 1.25
const ANCHOR_FRESHNESS_MS = 350
const FINE_MAX_RESIDUAL_SECONDS = 0.045
const COARSE_MAX_RESIDUAL_SECONDS = 0.1
const BOUNDARY_CORRELATION_WINDOW_MS = 5_000
const MAX_LIVE_SCENE_EVIDENCE_AGE_MS = 1_500
const SCENE_CHECK_TIMEOUT_MS = 1_500

/**
 * Shared single-grabber frame hub feeding both local dual-stream matching and
 * on-demand cross-peer fingerprint export/matching without contending for the
 * per-video `FrameGrabber` readback slot.
 */
export class FrameHashSampler implements MatchSampler {
  private worker: Worker | null = null
  private workerGeneration = 0
  private configuredHistorySeconds = 75
  private workerStartedAt = 0
  private restartCount = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readonly monotonicNow: () => number
  private readonly grabbers: Record<SourceRole, FrameGrabber> = {
    official: new FrameGrabber(() => performance.now()), commentary: new FrameGrabber(() => performance.now()),
  }
  private readonly stops: (() => void)[] = []
  private readonly observations: Partial<Record<SourceRole, CaptureObservation>> = {}
  private readonly historyVersion = { official: 0, commentary: 0 }
  private readonly shortWindowVersion = { official: 0, commentary: 0 }
  private readonly pendingExternalJump: Record<SourceRole, PendingExternalJump | null> = { official: null, commentary: null }
  private readonly recentContinuityChange: Record<SourceRole, RecentContinuityChange | null> = { official: null, commentary: null }
  private readonly frameSeq: Record<SourceRole, number> = { official: 0, commentary: 0 }
  private readonly inFlight: Record<SourceRole, InFlightFrame | null> = { official: null, commentary: null }
  private readonly lastAckedFrame: Record<SourceRole, AckedFrameRecord | null> = { official: null, commentary: null }
  private lastAcceptedScene: AcceptedSceneRecord | null = null
  private verifiedMapping: VerifiedMappingRecord | null = null
  private sceneRequestInFlightId: number | null = null
  private readonly lastCapture = { official: -Infinity, commentary: -Infinity }
  private readonly activeFullRateUntil = { official: -Infinity, commentary: -Infinity }
  private readonly consecutiveGrabFailures = { official: 0, commentary: 0 }
  private readonly syncFallbackUntil = { official: -Infinity, commentary: -Infinity }
  private readonly anchors: Partial<Record<SourceRole, Anchor>> = {}
  private readonly pending = new Map<number, (response: HashResponse | null) => void>()
  private id = 0
  private active = false
  private preCaptureActive = false
  private acceptedEvidenceRevision = 0
  private activePreCapture: {
    boundary: FreshCaptureBoundary
    sinceWallMs: number
    workerGeneration: number
    guards: Record<SourceRole, ReturnType<FrameHashSampler['readSceneGuard']>>
    baselineAckSeq: Record<SourceRole, number>
    counts: Record<SourceRole, number>
    officialFirstPts: number | null
    officialLastPts: number | null
  } | null = null
  private retainedFreshWindow: {
    boundary: FreshCaptureBoundary
    sinceWallMs: number
    workerGeneration: number
    guards: Record<SourceRole, ReturnType<FrameHashSampler['readSceneGuard']>>
    counts: Record<SourceRole, number>
    officialFirstPts: number | null
    officialLastPts: number | null
  } | null = null
  private activeFreshTracker: {
    since: number
    counts: Record<SourceRole, number>
    officialFirstPts: number | null
    officialLastPts: number | null
  } | null = null
  private measureWake: {
    timer: ReturnType<typeof setTimeout>
    resolve: () => void
    minReadyAt: number
    freshGate: boolean
    baselineEvidenceRev: number
    scheduledEarly: boolean
    cleanupAbort?: () => void
  } | null = null
  private disposed = false
  private fatalError = ''
  private softError = ''
  private softErrorUntil = -Infinity

  constructor(private readonly options: SamplerOptions) {
    this.monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.spawnWorker()
    for (const role of SOURCE_ROLES) {
      const video = options.video(role)
      this.stops.push(startFrameLoop(video, 60, (media, timing) => {
        const allowed = options.activeRoles?.() ?? SOURCE_ROLES
        if (!allowed.includes(role) || !this.canCapture(role) || this.fatalError || !this.worker
          || performance.now() < this.softErrorUntil || !Number.isFinite(media)) return
        const wall = performance.now()
        const presented = timing ? wall + timing.expectedDisplayTime - timing.callbackTime : wall
        const observation = this.observe(role, media, presented)
        this.anchors[role] = observation
        if (this.syncFallbackUntil[role] > -Infinity && wall >= this.syncFallbackUntil[role]) {
          this.syncFallbackUntil[role] = -Infinity
          this.consecutiveGrabFailures[role] = 0
        }
        const inSyncFallback = wall < this.syncFallbackUntil[role] && typeof this.grabbers[role].grabScaled === 'function'
        // Solo capture only needs the history cadence. Active matching (and clean settle pre-capture)
        // defaults to ~30 fps so 60/120 fps streams do not bloat the 12 s fine buffer, temporarily
        // lifting to full rate on unmatched polls to break odd-frame 60 fps phase aliasing.
        const activeCapture = this.active || this.preCaptureActive
        const fullRateActive = this.active && wall < this.activeFullRateUntil[role]
        const interval = inSyncFallback
          ? (activeCapture ? SYNC_FALLBACK_ACTIVE_INTERVAL_SECONDS : 0.19)
          : (activeCapture
              ? (fullRateActive ? 0 : ACTIVE_CAPTURE_INTERVAL_SECONDS)
              : allowed.length === 1 ? 0.19 : IDLE_DUAL_CAPTURE_INTERVAL_SECONDS)
        if (media < this.lastCapture[role] - 0.05) this.lastCapture[role] = -Infinity
        if (media - this.lastCapture[role] < interval || this.inFlight[role] !== null || this.grabbers[role].busy) return
        this.lastCapture[role] = media
        // Keep base frame masks static; dynamic commentary camera crops are applied only during scene checks.
        const { regions, masks } = options.config()
        const roi = regions[role] ?? FULL_FRAME_ROI
        const capturedAt = this.monotonicNow()
        const historyVersion = this.historyVersion[role]
        const shortWindowVersion = this.shortWindowVersion[role]
        const seekRevision = observation.seekRevision
        const nativeSeekRevision = observation.nativeSeekRevision
        const readinessDropRevision = observation.readinessDropRevision
        const dispatchFrame = (width: number, height: number, pixels: Uint8ClampedArray): void => {
          if (!this.canCapture(role) || this.fatalError || !this.worker
            || !(options.activeRoles?.() ?? SOURCE_ROLES).includes(role)) return
          const latest = this.captureEpochs(role)
          if (
            latest.shortEpoch !== observation.shortEpoch
            || latest.seekRevision !== seekRevision
            || latest.nativeSeekRevision !== nativeSeekRevision
            || latest.readinessDropRevision !== readinessDropRevision
            || this.historyVersion[role] !== historyVersion
            || this.shortWindowVersion[role] !== shortWindowVersion
          ) return
          this.syncWorkerConfig()
          const id = ++this.id
          const seq = ++this.frameSeq[role]
          this.inFlight[role] = {
            id,
            seq,
            epoch: observation.shortEpoch,
            pts: media,
            wall: presented,
            capturedAt,
            historyVersion,
            shortWindowVersion,
            seekRevision,
            nativeSeekRevision,
            readinessDropRevision,
          }
          const sent = this.post({
            type: 'frame', id, role, pts: media, wall: presented, capturedAt, epoch: observation.shortEpoch, seq,
            width, height, pixels, masks,
          }, [pixels.buffer as ArrayBuffer])
          if (!sent && this.inFlight[role]?.seq === seq) this.inFlight[role] = null
        }
        if (inSyncFallback) {
          const syncResult = this.grabbers[role].grabScaled(video, roi, 128, media)
          if (syncResult.ok) {
            dispatchFrame(syncResult.frame.width, syncResult.frame.height, syncResult.frame.pixels)
          } else if (syncResult.reason === 'canvas-tainted') {
            this.softError = syncResult.detail ?? '画布被跨域视频污染，无法读取像素。请通过本地代理载入该源。'
            this.softErrorUntil = performance.now() + SOFT_ERROR_COOLDOWN_MS
            this.options.onStatus(this.softError)
          }
          return
        }
        void this.grabbers[role].grabScaledAsync(video, roi, 128, media).then(result => {
          if (!result.ok) {
            if ('skipped' in result && result.reason === 'cancelled') return
            if (result.reason === 'canvas-tainted') {
              this.softError = result.detail ?? '画布被跨域视频污染，无法读取像素。请通过本地代理载入该源。'
              this.softErrorUntil = performance.now() + SOFT_ERROR_COOLDOWN_MS
              this.options.onStatus(this.softError)
              return
            }
            if (result.reason === 'backpressure' || result.reason === 'decode-failed') {
              this.consecutiveGrabFailures[role] += 1
              if (this.consecutiveGrabFailures[role] >= ASYNC_GRAB_FALLBACK_THRESHOLD
                && typeof this.grabbers[role].grabScaled === 'function') {
                this.syncFallbackUntil[role] = performance.now() + SYNC_GRAB_FALLBACK_MS
              }
            }
            return
          }
          this.consecutiveGrabFailures[role] = 0
          this.syncFallbackUntil[role] = -Infinity
          dispatchFrame(result.frame.width, result.frame.height, result.frame.pixels)
        })
      }))
    }
    this.options.onStatus('正在寻找共同画面')
  }

  private resolveAllPendingNull(): void {
    for (const resolve of this.pending.values()) resolve(null)
    this.pending.clear()
  }

  private spawnWorker(): void {
    if (this.disposed) return
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.worker) {
      try { this.worker.terminate() } catch { /* ignore */ }
      this.worker = null
    }
    // Reset stability timestamp before constructing a new worker so synchronous constructor
    // failures never inherit an old >30s workerStartedAt and loop infinitely at 250 ms.
    this.workerStartedAt = 0
    for (const role of SOURCE_ROLES) {
      delete this.observations[role]
      this.pendingExternalJump[role] = null
      this.recentContinuityChange[role] = null
      ++this.frameSeq[role]
      this.inFlight[role] = null
      this.lastAckedFrame[role] = null
      this.lastCapture[role] = -Infinity
      delete this.anchors[role]
      this.historyVersion[role]++
      this.shortWindowVersion[role]++
    }
    this.lastAcceptedScene = null
    this.verifiedMapping = null
    this.sceneRequestInFlightId = null
    this.endFreshPreCapture()
    this.wakeMeasureNow()
    let worker: Worker
    try {
      worker = new Worker(new URL('./frameHash.worker.ts', import.meta.url), { type: 'module', name: 'frame-matching' })
    } catch {
      this.handleWorkerCrash()
      return
    }
    const generation = ++this.workerGeneration
    this.worker = worker
    this.configuredHistorySeconds = 75
    this.workerStartedAt = performance.now()
    this.syncWorkerConfig()
    worker.onmessage = (event: MessageEvent<HashResponse>) => {
      if (this.disposed || this.worker !== worker || generation !== this.workerGeneration) return
      const result = event.data
      if (result.type === 'ack') {
        const inflight = this.inFlight[result.role]
        if (inflight) {
          const matchesId = result.id === undefined || result.id === inflight.id
          const matchesSeq = result.seq === undefined || result.seq === inflight.seq
          const matchesEpoch = result.epoch === undefined || result.epoch === inflight.epoch
          if (matchesId && matchesSeq && matchesEpoch) {
            this.inFlight[result.role] = null
            const isStrictAccepted = result.accepted === true
              && result.id === inflight.id
              && result.seq === inflight.seq
              && result.epoch === inflight.epoch
            if (isStrictAccepted) {
              const latest = this.captureEpochs(result.role)
              if (
                this.historyVersion[result.role] === inflight.historyVersion
                && this.shortWindowVersion[result.role] === inflight.shortWindowVersion
                && latest.seekRevision === inflight.seekRevision
                && latest.nativeSeekRevision === inflight.nativeSeekRevision
                && latest.readinessDropRevision === inflight.readinessDropRevision
              ) {
                this.lastAckedFrame[result.role] = {
                  workerGeneration: generation,
                  seq: inflight.seq,
                  capturedAt: inflight.capturedAt,
                  historyVersion: inflight.historyVersion,
                  shortWindowVersion: inflight.shortWindowVersion,
                  seekRevision: inflight.seekRevision,
                  nativeSeekRevision: inflight.nativeSeekRevision,
                  readinessDropRevision: inflight.readinessDropRevision,
                }
                this.acceptedEvidenceRevision += 1
                if (this.activePreCapture !== null) {
                  const currentGuards = {
                    official: this.readSceneGuard('official'),
                    commentary: this.readSceneGuard('commentary'),
                  }
                  if (
                    this.activePreCapture.workerGeneration !== generation
                    || !this.sceneGuardMatches(this.activePreCapture.guards, currentGuards)
                  ) {
                    this.endFreshPreCapture()
                  } else if (inflight.wall >= this.activePreCapture.sinceWallMs) {
                    this.activePreCapture.counts[result.role] += 1
                    if (result.role === 'official') {
                      if (this.activePreCapture.officialFirstPts === null || inflight.pts < this.activePreCapture.officialFirstPts) {
                        this.activePreCapture.officialFirstPts = inflight.pts
                      }
                      if (this.activePreCapture.officialLastPts === null || inflight.pts > this.activePreCapture.officialLastPts) {
                        this.activePreCapture.officialLastPts = inflight.pts
                      }
                    }
                  }
                }
                if (this.retainedFreshWindow !== null) {
                  const currentGuards = {
                    official: this.readSceneGuard('official'),
                    commentary: this.readSceneGuard('commentary'),
                  }
                  if (
                    this.retainedFreshWindow.workerGeneration !== generation
                    || !this.sceneGuardMatches(this.retainedFreshWindow.guards, currentGuards)
                  ) {
                    this.retainedFreshWindow = null
                  } else if (inflight.wall >= this.retainedFreshWindow.sinceWallMs) {
                    this.retainedFreshWindow.counts[result.role] += 1
                    if (result.role === 'official') {
                      if (this.retainedFreshWindow.officialFirstPts === null || inflight.pts < this.retainedFreshWindow.officialFirstPts) {
                        this.retainedFreshWindow.officialFirstPts = inflight.pts
                      }
                      if (this.retainedFreshWindow.officialLastPts === null || inflight.pts > this.retainedFreshWindow.officialLastPts) {
                        this.retainedFreshWindow.officialLastPts = inflight.pts
                      }
                    }
                  }
                }
                if (this.activeFreshTracker !== null && inflight.wall >= this.activeFreshTracker.since) {
                  this.activeFreshTracker.counts[result.role] += 1
                  if (result.role === 'official') {
                    if (this.activeFreshTracker.officialFirstPts === null || inflight.pts < this.activeFreshTracker.officialFirstPts) {
                      this.activeFreshTracker.officialFirstPts = inflight.pts
                    }
                    if (this.activeFreshTracker.officialLastPts === null || inflight.pts > this.activeFreshTracker.officialLastPts) {
                      this.activeFreshTracker.officialLastPts = inflight.pts
                    }
                  }
                }
                this.notifyMeasureWake(false)
              }
            }
          }
        }
        if (performance.now() - this.workerStartedAt >= WORKER_STABILITY_MS) this.restartCount = 0
        if (this.softError && performance.now() >= this.softErrorUntil) this.softError = ''
      } else if (result.type === 'error') {
        this.softError = result.message
        this.softErrorUntil = performance.now() + SOFT_ERROR_COOLDOWN_MS
        this.options.onStatus(result.message)
        // Soft recoverable errors must settle in-flight requests without waking a sleeping
        // measure() loop ahead of its min query interval / error cooldown.
        this.resolveAllPendingNull()
      } else {
        if (result.type === 'scene' && result.id === this.sceneRequestInFlightId) {
          this.sceneRequestInFlightId = null
        }
        const resolve = this.pending.get(result.id)
        if (resolve) {
          if (performance.now() - this.workerStartedAt >= WORKER_STABILITY_MS) this.restartCount = 0
          this.softError = ''
          this.pending.delete(result.id)
          resolve(result)
        }
      }
    }
    const onCrash = (): void => {
      if (this.disposed || this.worker !== worker || generation !== this.workerGeneration) return
      this.handleWorkerCrash()
    }
    worker.onerror = onCrash
    worker.onmessageerror = onCrash
  }

  private handleWorkerCrash(): void {
    if (this.disposed) return
    const broken = this.worker
    this.worker = null
    this.workerGeneration += 1
    if (broken) {
      try { broken.terminate() } catch { /* ignore */ }
    }
    for (const role of SOURCE_ROLES) {
      delete this.observations[role]
      this.pendingExternalJump[role] = null
      this.recentContinuityChange[role] = null
      ++this.frameSeq[role]
      this.inFlight[role] = null
      this.lastAckedFrame[role] = null
      this.lastCapture[role] = -Infinity
      delete this.anchors[role]
      this.historyVersion[role]++
      this.shortWindowVersion[role]++
      this.grabbers[role].cancel()
    }
    this.lastAcceptedScene = null
    this.verifiedMapping = null
    this.sceneRequestInFlightId = null
    this.endFreshPreCapture()
    this.resolveAllPendingNull()
    this.wakeMeasureNow()
    if (this.restartTimer !== null) return
    if (this.workerStartedAt > 0 && performance.now() - this.workerStartedAt >= WORKER_STABILITY_MS) {
      this.restartCount = 0
    }
    this.workerStartedAt = 0
    if (this.restartCount >= MAX_WORKER_RESTARTS) {
      this.fatalError = '画面匹配失败，请重新载入后重试'
      this.options.onStatus(this.fatalError)
      return
    }
    const delay = WORKER_RESTART_BACKOFF_MS[Math.min(this.restartCount, WORKER_RESTART_BACKOFF_MS.length - 1)]!
    this.restartCount += 1
    this.options.onStatus('画面匹配引擎正在自动恢复')
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.disposed) return
      this.fatalError = ''
      this.softError = ''
      this.softErrorUntil = -Infinity
      this.spawnWorker()
      if (this.worker) this.options.onStatus('正在重新寻找共同画面')
    }, delay)
  }

  private post(message: HashRequest, transfer: Transferable[] = []): boolean {
    if (this.disposed || !this.worker) return false
    try {
      this.worker.postMessage(message, transfer)
      return true
    } catch {
      this.handleWorkerCrash()
      return false
    }
  }

  private syncWorkerConfig(): void {
    if (this.disposed || !this.worker) return
    const next = desiredHistorySecondsFor(this.options.config())
    if (next === this.configuredHistorySeconds) return
    if (this.post({ type: 'configure', maxHistorySeconds: next })) {
      this.configuredHistorySeconds = next
    }
  }

  get hasFatalError(): boolean {
    return this.fatalError.length > 0
  }

  /** Explicitly recover a fatally crashed worker on user-initiated alignment without reloading streams. */
  recoverWorker(): boolean {
    if (this.disposed) return false
    if (!this.fatalError && this.worker) return true
    this.fatalError = ''
    this.softError = ''
    this.softErrorUntil = -Infinity
    this.restartCount = 0
    this.workerStartedAt = 0
    for (const role of SOURCE_ROLES) {
      this.consecutiveGrabFailures[role] = 0
      this.syncFallbackUntil[role] = -Infinity
    }
    this.spawnWorker()
    if (this.worker) {
      this.options.onStatus('正在重新寻找共同画面')
      return true
    }
    return false
  }

  resetRole(role: SourceRole): void {
    delete this.observations[role]
    delete this.anchors[role]
    this.pendingExternalJump[role] = null
    this.recentContinuityChange[role] = null
    this.lastCapture[role] = -Infinity
    this.consecutiveGrabFailures[role] = 0
    this.syncFallbackUntil[role] = -Infinity
    ++this.frameSeq[role]
    this.inFlight[role] = null
    this.lastAckedFrame[role] = null
    this.lastAcceptedScene = null
    this.verifiedMapping = null
    this.endFreshPreCapture()
    this.historyVersion[role]++
    this.shortWindowVersion[role]++
    this.grabbers[role].cancel()
    this.post({ type: 'reset', role })
    this.wakeMeasureNow()
  }

  /**
   * Invalidate stale short-window anchors and in-flight captures across a controlled sync pause
   * hold while preserving the long coarse history window.
   */
  invalidateSyncHoldBoundary(role: SourceRole): void {
    if (this.disposed) return
    this.resetShortWindow(role, true)
  }

  private resetShortWindow(role: SourceRole, clearInFlight = true): void {
    this.lastCapture[role] = -Infinity
    ++this.frameSeq[role]
    if (clearInFlight) this.inFlight[role] = null
    this.lastAckedFrame[role] = null
    this.lastAcceptedScene = null
    this.endFreshPreCapture()
    delete this.anchors[role]
    this.shortWindowVersion[role]++
    this.grabbers[role].cancel()
    this.post({ type: 'reset', role, preserveHistory: true })
    this.wakeMeasureNow()
  }

  private captureEpochs(role: SourceRole) {
    const video = this.options.video(role)
    const {
      sourceGeneration,
      attachmentGeneration = 0,
      mediaResetRevision = 0,
      observationRevision,
      continuity,
      seekRevision,
      nativeSeekRevision = 0,
      readinessDropRevision = 0,
    } = this.options.revision(role)
    const historyEpoch = `${sourceGeneration}:${attachmentGeneration}:${mediaResetRevision}:${video.videoWidth}x${video.videoHeight}`
    return {
      historyEpoch,
      shortEpoch: `${historyEpoch}:${observationRevision}:${continuity}:${nativeSeekRevision}`,
      continuity,
      seekRevision,
      nativeSeekRevision,
      readinessDropRevision,
    }
  }

  private observe(role: SourceRole, media: number, wall: number): CaptureObservation {
    const previous = this.observations[role]
    const next = { ...this.captureEpochs(role), media, wall, rate: this.options.video(role).playbackRate }
    const existingPending = this.pendingExternalJump[role]
    if (existingPending && (existingPending.historyEpoch !== next.historyEpoch || wall - existingPending.atWall > BOUNDARY_CORRELATION_WINDOW_MS)) {
      this.pendingExternalJump[role] = null
    }
    const existingRecent = this.recentContinuityChange[role]
    if (existingRecent && (existingRecent.historyEpoch !== next.historyEpoch || wall - existingRecent.atWall > BOUNDARY_CORRELATION_WINDOW_MS)) {
      this.recentContinuityChange[role] = null
    }
    if (previous) {
      if (previous.historyEpoch !== next.historyEpoch) {
        this.resetRole(role)
        this.options.onStatus('正在重新寻找共同画面')
      } else {
        const engineSeeked = previous.seekRevision !== next.seekRevision
        const nativeSeeked = previous.nativeSeekRevision !== next.nativeSeekRevision
        const continuityChanged = previous.continuity !== next.continuity
        const discontinuous = !isContinuousPlaybackPosition(previous.media, media, wall - previous.wall, previous.rate)

        // Isolate unconfirmed displacement anchors across an attributable active engine seek
        // while keeping any already-latched confirmed jump intact.
        if (engineSeeked) {
          this.recentContinuityChange[role] = null
          if (this.pendingExternalJump[role] && !this.pendingExternalJump[role]!.confirmedJump) {
            this.pendingExternalJump[role] = null
          }
        }

        const pending = this.pendingExternalJump[role]
        const recent = this.recentContinuityChange[role]
        const orderAJump = continuityChanged && (
          pending?.confirmedJump === true
          || (!engineSeeked && (
            discontinuous
            || (pending !== null && !isContinuousPlaybackPosition(pending.preJump.media, media, wall - pending.preJump.wall, pending.preJump.rate))
          ))
        )
        const orderBJump = !continuityChanged
          && recent !== null
          && recent.continuity === next.continuity
          && !engineSeeked
          && (
            discontinuous
            || (nativeSeeked && !isContinuousPlaybackPosition(recent.preBoundary.media, media, wall - recent.preBoundary.wall, recent.preBoundary.rate))
          )

        if (orderAJump || orderBJump) {
          this.resetRole(role)
          this.options.onStatus('正在重新寻找共同画面')
        } else if (previous.shortEpoch !== next.shortEpoch || (!engineSeeked && discontinuous)) {
          if (continuityChanged && !engineSeeked) {
            this.recentContinuityChange[role] = {
              historyEpoch: next.historyEpoch,
              continuity: next.continuity,
              preBoundary: { media: previous.media, wall: previous.wall, rate: previous.rate },
              atWall: wall,
            }
          }
          if (!engineSeeked && (discontinuous || nativeSeeked)) {
            const currentPending = this.pendingExternalJump[role]
            if (currentPending && currentPending.continuity === next.continuity) {
              currentPending.confirmedJump = currentPending.confirmedJump || discontinuous
              currentPending.atWall = wall
            } else {
              this.pendingExternalJump[role] = {
                historyEpoch: next.historyEpoch,
                continuity: next.continuity,
                confirmedJump: discontinuous,
                preJump: { media: previous.media, wall: previous.wall, rate: previous.rate },
                atWall: wall,
              }
            }
          }
          this.resetShortWindow(role, previous.shortEpoch !== next.shortEpoch)
          this.options.onStatus('正在重新寻找共同画面')
        }
      }
    }
    this.observations[role] = next
    return next
  }

  private canCapture(role: SourceRole): boolean {
    const video = this.options.video(role)
    const activeLike = this.active || this.preCaptureActive
    return !this.disposed && !this.options.paused?.(role, activeLike)
      && !video.paused && !video.seeking && !video.ended && video.readyState >= (activeLike ? 3 : 2)
      && video.videoWidth > 0 && video.videoHeight > 0
  }

  isCapturing(role: SourceRole): boolean {
    return !this.fatalError && Boolean(this.worker)
      && (this.options.activeRoles?.() ?? SOURCE_ROLES).includes(role) && this.canCapture(role)
  }

  private playable(): boolean {
    return SOURCE_ROLES.every(role => this.canCapture(role))
  }

  private peerHistoryVersion(role: SourceRole): number | null {
    const video = this.options.video(role)
    if (!(this.options.activeRoles?.() ?? SOURCE_ROLES).includes(role) || this.options.paused?.(role, false)
      || video.seeking || video.videoWidth === 0 || video.videoHeight === 0 || !Number.isFinite(video.currentTime)) return null
    this.observe(role, video.currentTime, performance.now())
    return this.historyVersion[role]
  }
  private requestWorker<T extends HashResponse>(
    build: (id: number) => HashRequest,
    guard: (response: HashResponse) => response is T,
    timeoutMs = 5000,
  ): Promise<T | null> {
    if (this.disposed || this.fatalError || !this.worker) return Promise.resolve(null)
    return new Promise(resolve => {
      const id = ++this.id
      const timer = setTimeout(() => finish(null), timeoutMs)
      const finish = (value: T | null): void => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(value)
      }
      this.pending.set(id, response => finish(response && guard(response) ? response : null))
      if (!this.post(build(id))) finish(null)
    })
  }

  private query(fresh: boolean): Promise<Extract<HashResponse, { type: 'result' }> | null> {
    return this.requestWorker(
      id => ({ type: 'match', id, fresh }),
      (response): response is Extract<HashResponse, { type: 'result' }> => response.type === 'result',
    )
  }

  private resolveSceneSensitivity(explicit: number | undefined, config: FrameHashConfig): number {
    const raw = explicit !== undefined ? explicit : config.sceneSensitivity
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SCENE_SENSITIVITY
    return Math.min(100, Math.max(0, raw))
  }

  private commentarySceneMasks(config: FrameHashConfig): RoiRect[] {
    const projected = projectCropToRegion(config.commentaryCameraCrop, config.regions.commentary)
    return projected ? [projected] : []
  }

  private sceneConfigKey(config: FrameHashConfig, commentaryMasks: RoiRect[]): string {
    const rectKey = (rect: RoiRect): string => `${rect.x},${rect.y},${rect.w},${rect.h}`
    return [
      rectKey(config.regions.official),
      rectKey(config.regions.commentary),
      config.masks.map(rectKey).join(';'),
      config.commentaryCameraCrop ? rectKey(config.commentaryCameraCrop) : '',
      commentaryMasks.map(rectKey).join(';'),
    ].join('|')
  }

  private readSceneGuard(role: SourceRole) {
    const epochs = this.captureEpochs(role)
    return {
      historyEpoch: epochs.historyEpoch,
      shortEpoch: epochs.shortEpoch,
      seekRevision: epochs.seekRevision,
      nativeSeekRevision: epochs.nativeSeekRevision,
      readinessDropRevision: epochs.readinessDropRevision,
      historyVersion: this.historyVersion[role],
      shortWindowVersion: this.shortWindowVersion[role],
    }
  }

  private sceneGuardMatches(
    before: Record<SourceRole, ReturnType<FrameHashSampler['readSceneGuard']>>,
    after: Record<SourceRole, ReturnType<FrameHashSampler['readSceneGuard']>>,
  ): boolean {
    return SOURCE_ROLES.every(role =>
      before[role].historyEpoch === after[role].historyEpoch
      && before[role].shortEpoch === after[role].shortEpoch
      && before[role].seekRevision === after[role].seekRevision
      && before[role].nativeSeekRevision === after[role].nativeSeekRevision
      && before[role].readinessDropRevision === after[role].readinessDropRevision
      && before[role].historyVersion === after[role].historyVersion
      && before[role].shortWindowVersion === after[role].shortWindowVersion
    )
  }

  /**
   * Compare live frames against each other and recent history to classify whether both streams
   * are showing the same scene, drifted copies of the same scene, or diverged content.
   */
  async checkScene(appliedOffsetSeconds?: number, options?: SceneCheckOptions): Promise<SceneCheckResult> {
    if (this.disposed || this.fatalError || !this.worker || this.active || this.sceneRequestInFlightId !== null) {
      return { status: 'insufficient' }
    }
    const allowedBefore = this.options.activeRoles?.() ?? SOURCE_ROLES
    if (!SOURCE_ROLES.every(role => allowedBefore.includes(role)) || !this.playable()) {
      return { status: 'insufficient' }
    }

    const perfBefore = performance.now()
    for (const role of SOURCE_ROLES) {
      const video = this.options.video(role)
      if (!Number.isFinite(video.currentTime)) return { status: 'insufficient' }
      this.observe(role, video.currentTime, perfBefore)
    }

    const nowBefore = this.monotonicNow()
    const beforeWorkerGen = this.workerGeneration
    const beforeConfig = this.options.config()
    const beforeSensitivity = this.resolveSceneSensitivity(options?.sensitivity, beforeConfig)
    const commentaryMasks = this.commentarySceneMasks(beforeConfig)
    const beforeConfigKey = this.sceneConfigKey(beforeConfig, commentaryMasks)
    const beforeGuard = {
      official: this.readSceneGuard('official'),
      commentary: this.readSceneGuard('commentary'),
    }

    const minCapturedAt = options?.minCapturedAt !== undefined && Number.isFinite(options.minCapturedAt)
      ? options.minCapturedAt
      : undefined

    // Require fresh, strictly ACKed frames on both roles before dispatching work to the worker.
    for (const role of SOURCE_ROLES) {
      const acked = this.lastAckedFrame[role]
      const guard = beforeGuard[role]
      if (
        !acked
        || acked.workerGeneration !== beforeWorkerGen
        || acked.historyVersion !== guard.historyVersion
        || acked.shortWindowVersion !== guard.shortWindowVersion
        || acked.seekRevision !== guard.seekRevision
        || acked.nativeSeekRevision !== guard.nativeSeekRevision
        || acked.readinessDropRevision !== guard.readinessDropRevision
        || nowBefore - acked.capturedAt > MAX_LIVE_SCENE_EVIDENCE_AGE_MS
        || (minCapturedAt !== undefined && acked.capturedAt <= minCapturedAt)
      ) {
        return { status: 'insufficient' }
      }
    }

    if (
      this.lastAcceptedScene !== null
      && this.lastAcceptedScene.workerGeneration === beforeWorkerGen
      && this.lastAcceptedScene.officialShortWindowVersion === beforeGuard.official.shortWindowVersion
      && this.lastAcceptedScene.commentaryShortWindowVersion === beforeGuard.commentary.shortWindowVersion
      && (
        this.lastAckedFrame.official!.seq <= this.lastAcceptedScene.officialSeq
        || this.lastAckedFrame.commentary!.seq <= this.lastAcceptedScene.commentarySeq
      )
    ) {
      return { status: 'insufficient' }
    }

    const vm = this.verifiedMapping
    const usableVerifiedMapping = vm
      && vm.workerGeneration === beforeWorkerGen
      && vm.officialHistoryVersion === beforeGuard.official.historyVersion
      && vm.commentaryHistoryVersion === beforeGuard.commentary.historyVersion
      && vm.officialHistoryEpoch === beforeGuard.official.historyEpoch
      && vm.commentaryHistoryEpoch === beforeGuard.commentary.historyEpoch
      && vm.sceneConfigKey === beforeConfigKey
      ? vm
      : null

    const id = ++this.id
    this.sceneRequestInFlightId = id
    const response = await new Promise<Extract<HashResponse, { type: 'scene' }> | null>(resolve => {
      const timer = setTimeout(() => finish(null), SCENE_CHECK_TIMEOUT_MS)
      const finish = (value: Extract<HashResponse, { type: 'scene' }> | null): void => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(value)
      }
      this.pending.set(id, res => finish(res && res.type === 'scene' ? res : null))
      const posted = this.post({
        type: 'scene',
        id,
        commentaryMasks,
        ...(appliedOffsetSeconds !== undefined && Number.isFinite(appliedOffsetSeconds) ? { appliedOffsetSeconds } : {}),
        nowWall: nowBefore,
        ...(minCapturedAt !== undefined ? { minCapturedAt } : {}),
        ...(options?.requireVerifiedMapping ? { requireVerifiedMapping: true } : {}),
        ...(beforeSensitivity !== DEFAULT_SCENE_SENSITIVITY ? { sensitivity: beforeSensitivity } : {}),
        ...(usableVerifiedMapping ? {
          verifiedMapping: usableVerifiedMapping.mapping,
          ...(usableVerifiedMapping.workerHistoryGen ? { verifiedMappingHistoryGen: usableVerifiedMapping.workerHistoryGen } : {}),
        } : {}),
      })
      if (!posted) {
        if (this.sceneRequestInFlightId === id) this.sceneRequestInFlightId = null
        finish(null)
      }
    })

    if (!response || this.disposed || this.fatalError || this.active || this.workerGeneration !== beforeWorkerGen) {
      return { status: 'insufficient' }
    }
    const allowedAfter = this.options.activeRoles?.() ?? SOURCE_ROLES
    if (!SOURCE_ROLES.every(role => allowedAfter.includes(role)) || !this.playable()) {
      return { status: 'insufficient' }
    }

    const perfAfter = performance.now()
    for (const role of SOURCE_ROLES) {
      const video = this.options.video(role)
      if (!Number.isFinite(video.currentTime)) return { status: 'insufficient' }
      this.observe(role, video.currentTime, perfAfter)
    }

    const afterConfig = this.options.config()
    const afterSensitivity = this.resolveSceneSensitivity(options?.sensitivity, afterConfig)
    const afterMasks = this.commentarySceneMasks(afterConfig)
    const afterConfigKey = this.sceneConfigKey(afterConfig, afterMasks)
    const afterGuard = {
      official: this.readSceneGuard('official'),
      commentary: this.readSceneGuard('commentary'),
    }
    if (afterSensitivity !== beforeSensitivity || afterConfigKey !== beforeConfigKey || !this.sceneGuardMatches(beforeGuard, afterGuard)) {
      return { status: 'insufficient' }
    }

    const relation = response.relation
    if (relation.status === 'insufficient') return relation

    const ev = relation.liveEvidence
    const nowAfter = this.monotonicNow()
    if (
      !ev
      || !Number.isFinite(ev.officialSeq) || ev.officialSeq <= 0
      || !Number.isFinite(ev.commentarySeq) || ev.commentarySeq <= 0
      || !Number.isFinite(ev.officialCapturedAt) || !Number.isFinite(ev.commentaryCapturedAt)
      || nowAfter - ev.officialCapturedAt > MAX_LIVE_SCENE_EVIDENCE_AGE_MS
      || nowAfter - ev.commentaryCapturedAt > MAX_LIVE_SCENE_EVIDENCE_AGE_MS
      || ev.officialCapturedAt > nowAfter + 50
      || ev.commentaryCapturedAt > nowAfter + 50
      || (minCapturedAt !== undefined && (ev.officialCapturedAt <= minCapturedAt || ev.commentaryCapturedAt <= minCapturedAt))
    ) {
      return { status: 'insufficient' }
    }

    if (
      this.lastAcceptedScene !== null
      && this.lastAcceptedScene.workerGeneration === beforeWorkerGen
      && this.lastAcceptedScene.officialShortWindowVersion === beforeGuard.official.shortWindowVersion
      && this.lastAcceptedScene.commentaryShortWindowVersion === beforeGuard.commentary.shortWindowVersion
      && (
        ev.officialSeq <= this.lastAcceptedScene.officialSeq
        || ev.commentarySeq <= this.lastAcceptedScene.commentarySeq
      )
    ) {
      return { status: 'insufficient' }
    }

    this.lastAcceptedScene = {
      workerGeneration: beforeWorkerGen,
      officialShortWindowVersion: beforeGuard.official.shortWindowVersion,
      commentaryShortWindowVersion: beforeGuard.commentary.shortWindowVersion,
      officialSeq: ev.officialSeq,
      commentarySeq: ev.commentarySeq,
    }
    let commitVerifiedMapping: (() => void) | undefined
    if (relation.verifiedMapping) {
      const candidate: VerifiedMappingRecord = {
        mapping: { ...relation.verifiedMapping },
        workerGeneration: beforeWorkerGen,
        officialHistoryVersion: beforeGuard.official.historyVersion,
        commentaryHistoryVersion: beforeGuard.commentary.historyVersion,
        officialHistoryEpoch: beforeGuard.official.historyEpoch,
        commentaryHistoryEpoch: beforeGuard.commentary.historyEpoch,
        sceneConfigKey: beforeConfigKey,
        ...(response.historyGen ? { workerHistoryGen: { ...response.historyGen } } : {}),
      }
      const commit = (): void => {
        if (this.disposed || this.workerGeneration !== candidate.workerGeneration) return
        const currentConfig = this.options.config()
        const currentKey = this.sceneConfigKey(currentConfig, this.commentarySceneMasks(currentConfig))
        if (currentKey !== candidate.sceneConfigKey) return
        const curO = this.readSceneGuard('official')
        const curC = this.readSceneGuard('commentary')
        if (
          curO.historyVersion !== candidate.officialHistoryVersion
          || curC.historyVersion !== candidate.commentaryHistoryVersion
          || curO.historyEpoch !== candidate.officialHistoryEpoch
          || curC.historyEpoch !== candidate.commentaryHistoryEpoch
        ) return
        this.verifiedMapping = candidate
      }
      if (options?.deferMappingCommit) {
        commitVerifiedMapping = commit
      } else {
        commit()
      }
    }
    return {
      ...relation,
      evidenceAt: Math.min(ev.officialCapturedAt, ev.commentaryCapturedAt),
      ...(commitVerifiedMapping ? { commitVerifiedMapping } : {}),
    }
  }

  /** Export a bounded ~5fps history window for the given reference role (on-demand for peer sync). */
  async exportPeerWindow(role: SourceRole, maxSeconds = 60, timeoutMs?: number): Promise<HashFrame[]> {
    const version = this.peerHistoryVersion(role)
    if (version === null) return []
    const response = await this.requestWorker(
      id => ({ type: 'export-peer-window', id, role, maxSeconds }),
      (res): res is Extract<HashResponse, { type: 'peer-window' }> => res.type === 'peer-window',
      timeoutMs,
    )
    return response && this.peerHistoryVersion(role) === version ? response.frames : []
  }

  /** Match local ~5fps history for `role` against a remote peer's fingerprint window inside the worker. */
  async matchPeerFrames(
    role: SourceRole,
    remoteFrames: HashFrame[],
  ): Promise<{ match: HashMatch; localSpan: number } | null> {
    if (!Array.isArray(remoteFrames) || remoteFrames.length > 400) {
      return { match: { status: 'rejected', reason: 'invalid-remote-frames' }, localSpan: 0 }
    }
    let prevPts = -Infinity
    for (let i = 0; i < remoteFrames.length; i++) {
      const frame = remoteFrames[i]
      if (!frame || !Number.isFinite(frame.pts) || frame.pts <= prevPts || !frame.fp) {
        return { match: { status: 'rejected', reason: 'invalid-remote-frames' }, localSpan: 0 }
      }
      prevPts = frame.pts
    }
    const version = this.peerHistoryVersion(role)
    if (version === null) return null
    const response = await this.requestWorker(
      id => ({ type: 'match-peer', id, role, remoteFrames }),
      (res): res is Extract<HashResponse, { type: 'peer-match' }> => res.type === 'peer-match',
      8000,
    )
    return response && this.peerHistoryVersion(role) === version
      ? { match: response.match, localSpan: response.localSpan } : null
  }

  /**
   * Arm active-cadence frame accumulation during post-seek playback settle so subsequent fresh
   * verification can reuse strictly validated, contiguous frames without overlapping rewind accounting.
   */
  beginFreshPreCapture(): FreshCaptureBoundary | null {
    if (this.disposed || this.fatalError || !this.worker || this.active) return null
    const now = performance.now()
    for (const role of SOURCE_ROLES) {
      const video = this.options.video(role)
      if (this.observations[role] && Number.isFinite(video.currentTime)) {
        this.observe(role, video.currentTime, now)
      }
    }
    this.retainedFreshWindow = null
    this.preCaptureActive = true
    if (!this.playable()) {
      this.preCaptureActive = false
      this.activePreCapture = null
      return null
    }
    const boundary = {} as FreshCaptureBoundary
    const guards = {
      official: this.readSceneGuard('official'),
      commentary: this.readSceneGuard('commentary'),
    }
    this.activePreCapture = {
      boundary,
      sinceWallMs: performance.now(),
      workerGeneration: this.workerGeneration,
      guards,
      baselineAckSeq: {
        official: this.lastAckedFrame.official?.seq ?? 0,
        commentary: this.lastAckedFrame.commentary?.seq ?? 0,
      },
      counts: { official: 0, commentary: 0 },
      officialFirstPts: null,
      officialLastPts: null,
    }
    return boundary
  }

  /** Disarm any pending settle pre-capture window or retained fresh continuation. */
  endFreshPreCapture(): void {
    this.preCaptureActive = false
    this.activePreCapture = null
    this.retainedFreshWindow = null
  }

  private isFreshTrackerReady(): boolean {
    const tr = this.activeFreshTracker
    return tr !== null
      && tr.counts.official >= FRESH_MIN_ACCEPTED_PAIRS
      && tr.counts.commentary >= FRESH_MIN_ACCEPTED_PAIRS
      && tr.officialFirstPts !== null
      && tr.officialLastPts !== null
      && tr.officialLastPts - tr.officialFirstPts >= FRESH_MIN_ACCEPTED_SPAN_SECONDS
  }

  private wakeMeasureNow(): void {
    const waiter = this.measureWake
    if (!waiter) return
    this.measureWake = null
    clearTimeout(waiter.timer)
    waiter.cleanupAbort?.()
    waiter.resolve()
  }

  private notifyMeasureWake(immediate: boolean): void {
    const waiter = this.measureWake
    if (!waiter) return
    if (immediate) {
      this.wakeMeasureNow()
      return
    }
    if (this.acceptedEvidenceRevision <= waiter.baselineEvidenceRev) return
    if (waiter.freshGate && !this.isFreshTrackerReady()) return
    const now = performance.now()
    const effectiveReadyAt = Math.max(waiter.minReadyAt, this.softErrorUntil)
    if (now >= effectiveReadyAt) {
      this.wakeMeasureNow()
      return
    }
    if (!waiter.scheduledEarly) {
      const remaining = Math.max(1, Math.ceil(effectiveReadyAt - now))
      clearTimeout(waiter.timer)
      waiter.scheduledEarly = true
      waiter.timer = setTimeout(() => this.wakeMeasureNow(), remaining)
    }
  }

  private waitForNextMeasurePoll(
    signal: { readonly aborted: boolean },
    minIntervalMs: number,
    lastQueryAt: number,
    freshGate: boolean,
    baselineEvidenceRev: number,
  ): Promise<void> {
    this.wakeMeasureNow()
    const now = performance.now()
    const minReadyAt = Math.max(
      lastQueryAt > -Infinity ? lastQueryAt + minIntervalMs : now,
      this.softErrorUntil,
    )
    // If new evidence already arrived while the previous query was in flight and passes the gate,
    // wait only the remaining floor instead of the full 250 ms fallback interval.
    const alreadyHasNewEvidence = this.acceptedEvidenceRevision > baselineEvidenceRev
      && (!freshGate || this.isFreshTrackerReady())
    const cooldownRemaining = Math.max(0, Math.ceil(this.softErrorUntil - now))
    const baseDelay = alreadyHasNewEvidence
      ? Math.max(1, Math.min(MEASURE_POLL_INTERVAL_MS, Math.ceil(minReadyAt - now)))
      : MEASURE_POLL_INTERVAL_MS
    const initialDelay = Math.max(baseDelay, cooldownRemaining)
    if (alreadyHasNewEvidence && now >= minReadyAt) {
      return Promise.resolve()
    }
    return new Promise(resolve => {
      const waiter: NonNullable<FrameHashSampler['measureWake']> = {
        timer: setTimeout(() => this.wakeMeasureNow(), initialDelay),
        resolve,
        minReadyAt,
        freshGate,
        baselineEvidenceRev,
        scheduledEarly: alreadyHasNewEvidence,
      }
      if (typeof (signal as AbortSignal).addEventListener === 'function') {
        const abortSignal = signal as AbortSignal
        const onAbort = () => this.wakeMeasureNow()
        abortSignal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanupAbort = () => abortSignal.removeEventListener('abort', onAbort)
      }
      this.measureWake = waiter
    })
  }

  async measure(request: MatchRequest): Promise<MatchMeasurement> {
    const preCapture = this.activePreCapture
    const retainedFresh = this.retainedFreshWindow
    this.endFreshPreCapture()
    this.active = true
    this.activeFullRateUntil.official = -Infinity
    this.activeFullRateUntil.commentary = -Infinity
    const started = performance.now()
    for (const role of SOURCE_ROLES) {
      const video = this.options.video(role)
      if (this.observations[role] && Number.isFinite(video.currentTime)) {
        this.observe(role, video.currentTime, started)
      }
    }
    const initialWorkerGen = this.workerGeneration
    const initialGuards = {
      official: this.readSceneGuard('official'),
      commentary: this.readSceneGuard('commentary'),
    }
    const hasMeasureInterrupt = (): boolean => {
      if (this.workerGeneration !== initialWorkerGen) return true
      return !this.sceneGuardMatches(initialGuards, {
        official: this.readSceneGuard('official'),
        commentary: this.readSceneGuard('commentary'),
      })
    }
    const samples = { official: 0, commentary: 0 }
    let message = '尚未取得足够的共同画面，请继续播放后重试'
    let failureReason: FrameMatchFailureReason = 'no-match'
    let commentaryBurstAt = -Infinity
    let officialBurstTriggered = false
    let lastMeasureStatus: string | null = null
    let freshSince = started
    let usedPreCapture = false
    let usedFreshContinuation = false
    let polls = 0
    let lastPath: 'fine' | 'coarse' | undefined
    let lastPairs: number | undefined
    let lastSpan: number | undefined
    let lastResidual: number | undefined
    let lastRejectionReason: string | undefined
    const buildDiagnostics = (): MatchDiagnostics => ({
      elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      polls,
      ...(lastPath ? { path: lastPath } : {}),
      ...(lastPairs !== undefined ? { pairs: lastPairs } : {}),
      ...(lastSpan !== undefined ? { spanSeconds: Math.round(lastSpan * 1000) / 1000 } : {}),
      ...(lastResidual !== undefined ? { residualSeconds: Math.round(lastResidual * 1000) / 1000 } : {}),
      ...(lastRejectionReason ? { rejectionReason: lastRejectionReason } : {}),
      ...(usedPreCapture ? { usedPreCapture: true } : {}),
      ...(usedFreshContinuation ? { usedFreshContinuation: true } : {}),
      ...(commentaryBurstAt > -Infinity ? { fullRateBurst: true } : {}),
    })
    if (request.fresh) {
      const preCaptureValid = Boolean(
        request.freshBoundary
        && preCapture
        && preCapture.boundary === request.freshBoundary
        && preCapture.workerGeneration === initialWorkerGen
        && this.sceneGuardMatches(preCapture.guards, initialGuards)
        && started - preCapture.sinceWallMs >= 0
        && started - preCapture.sinceWallMs <= MAX_PRECAPTURE_AGE_MS
        && preCapture.counts.official > 0
        && preCapture.counts.commentary > 0
        && (this.lastAckedFrame.official?.seq ?? 0) > preCapture.baselineAckSeq.official
        && (this.lastAckedFrame.commentary?.seq ?? 0) > preCapture.baselineAckSeq.commentary,
      )
      const retainedFreshValid = Boolean(
        !preCaptureValid
        && request.freshBoundary
        && retainedFresh
        && retainedFresh.boundary === request.freshBoundary
        && retainedFresh.workerGeneration === initialWorkerGen
        && this.sceneGuardMatches(retainedFresh.guards, initialGuards)
        && started - retainedFresh.sinceWallMs >= 0
        && started - retainedFresh.sinceWallMs <= MAX_RETAINED_FRESH_WINDOW_AGE_MS,
      )
      if (preCaptureValid && preCapture) {
        freshSince = preCapture.sinceWallMs
        usedPreCapture = true
        this.activeFreshTracker = {
          since: freshSince,
          counts: { ...preCapture.counts },
          officialFirstPts: preCapture.officialFirstPts,
          officialLastPts: preCapture.officialLastPts,
        }
      } else if (retainedFreshValid && retainedFresh) {
        freshSince = retainedFresh.sinceWallMs
        usedFreshContinuation = true
        this.activeFreshTracker = {
          since: freshSince,
          counts: { ...retainedFresh.counts },
          officialFirstPts: retainedFresh.officialFirstPts,
          officialLastPts: retainedFresh.officialLastPts,
        }
      } else {
        this.activeFreshTracker = {
          since: started,
          counts: { official: 0, commentary: 0 },
          officialFirstPts: null,
          officialLastPts: null,
        }
      }
      this.post({ type: 'fresh', since: freshSince })
    } else {
      this.activeFreshTracker = null
    }
    this.syncWorkerConfig()
    try {
      const duration = Math.max(request.windowMs, request.fresh ? 6000 : 9000)
      const minQueryIntervalMs = request.fresh ? FRESH_MIN_QUERY_INTERVAL_MS : NORMAL_MIN_QUERY_INTERVAL_MS
      let firstPoll = true
      let lastQueryAt = -Infinity
      let lastQueriedEvidenceRev = this.acceptedEvidenceRevision
      let freshWindowSatisfied = this.isFreshTrackerReady()
      while (performance.now() - started < duration) {
        if (request.signal.aborted || this.disposed) return { samples, reason: 'cancelled', message: '画面匹配已取消', diagnostics: buildDiagnostics() }
        if (!this.playable()) return { samples, reason: 'not-playable', message: '两路画面需要保持播放，请等待缓冲完成后重试', diagnostics: buildDiagnostics() }
        if (this.fatalError) return { samples, reason: 'worker-error', message: this.fatalError, diagnostics: buildDiagnostics() }
        if (this.softError) message = this.softError
        const nowBeforePoll = performance.now()
        const aReady = this.anchors.official
        const bReady = this.anchors.commentary
        const anchorsFresh = Boolean(aReady && bReady
          && nowBeforePoll - aReady.wall <= ANCHOR_FRESHNESS_MS
          && nowBeforePoll - bReady.wall <= ANCHOR_FRESHNESS_MS)
        const canQueryImmediately = firstPoll
          && this.worker !== null
          && anchorsFresh
          && nowBeforePoll >= this.softErrorUntil
          && (!request.fresh || freshWindowSatisfied)
        firstPoll = false
        if (!canQueryImmediately) {
          await this.waitForNextMeasurePoll(
            request.signal,
            minQueryIntervalMs,
            lastQueryAt,
            request.fresh && !freshWindowSatisfied,
            lastQueriedEvidenceRev,
          )
        }
        if (request.signal.aborted || this.disposed) return { samples, reason: 'cancelled', message: '画面匹配已取消', diagnostics: buildDiagnostics() }
        if (this.fatalError) return { samples, reason: 'worker-error', message: this.fatalError, diagnostics: buildDiagnostics() }
        if (hasMeasureInterrupt()) {
          return { samples, reason: 'interrupted', message: '画面匹配期间发生换源或跳转，请重试', diagnostics: buildDiagnostics() }
        }
        if (!this.worker || performance.now() < this.softErrorUntil) continue
        const beforeMatchWorkerGen = this.workerGeneration
        const beforeMatchConfig = this.options.config()
        const beforeMatchMasks = this.commentarySceneMasks(beforeMatchConfig)
        const beforeMatchConfigKey = this.sceneConfigKey(beforeMatchConfig, beforeMatchMasks)
        const beforeMatchGuard = {
          official: this.readSceneGuard('official'),
          commentary: this.readSceneGuard('commentary'),
        }
        lastQueryAt = performance.now()
        lastQueriedEvidenceRev = this.acceptedEvidenceRevision
        polls += 1
        const response = await this.query(request.fresh)
        if (request.signal.aborted || this.disposed) return { samples, reason: 'cancelled', message: '画面匹配已取消', diagnostics: buildDiagnostics() }
        if (this.fatalError) return { samples, reason: 'worker-error', message: this.fatalError, diagnostics: buildDiagnostics() }
        if (hasMeasureInterrupt()) {
          return { samples, reason: 'interrupted', message: '画面匹配期间发生换源或跳转，请重试', diagnostics: buildDiagnostics() }
        }
        if (!response) {
          if (this.softError) message = this.softError
          continue
        }
        Object.assign(samples, response.counts)
        const match = response.match
        lastPath = response.coarse ? 'coarse' : 'fine'
        lastPairs = match.pairs?.length
        lastSpan = match.span
        lastResidual = match.residual
        lastRejectionReason = match.status === 'rejected' ? match.reason : undefined
        if (request.fresh && match.reason !== 'short-window') {
          freshWindowSatisfied = true
        }
        if (match.status !== 'ok' || match.offset === undefined || (match.pairs?.length ?? 0) < 20
          || (match.span ?? 0) < 1.25 || (match.residual ?? Infinity) > (response.coarse ? COARSE_MAX_RESIDUAL_SECONDS : FINE_MAX_RESIDUAL_SECONDS)) {
          const minSamples = Math.min(samples.official, samples.commentary)
          const isPhaseMiss = (match.status === 'rejected'
            && (match.reason === 'no-candidates'
              || match.reason === 'insufficient-sequence'
              || match.reason === 'inconsistent-motion'))
            || match.status === 'ok'
          const nowAfterMiss = performance.now()
          if (
            isPhaseMiss
            && minSamples >= ACTIVE_PHASE_FALLBACK_MIN_SAMPLES
            && (minSamples >= ACTIVE_PHASE_FALLBACK_PREBUFFERED_SAMPLES || nowAfterMiss - started >= ACTIVE_PHASE_FALLBACK_DELAY_MS)
          ) {
            if (commentaryBurstAt === -Infinity) {
              commentaryBurstAt = nowAfterMiss
              this.activeFullRateUntil.commentary = nowAfterMiss + ACTIVE_FULL_RATE_BURST_MS
            } else if (!officialBurstTriggered && nowAfterMiss - commentaryBurstAt >= ACTIVE_PEER_FULL_RATE_DELAY_MS) {
              officialBurstTriggered = true
              this.activeFullRateUntil.official = nowAfterMiss + ACTIVE_FULL_RATE_BURST_MS
            }
          }
          failureReason = match.reason === 'ambiguous-sequence' || match.reason === 'static-sequence'
            || match.reason === 'inconsistent-motion' ? match.reason : 'no-match'
          const rejectionLimits = resolveAutoLimits(beforeMatchConfig)
          message = describeRejection(
            match.reason,
            response.historySpan ?? { official: 0, commentary: 0 },
            Math.max(rejectionLimits.official, rejectionLimits.commentary),
          )
          if (message !== lastMeasureStatus) {
            lastMeasureStatus = message
            this.options.onStatus(message)
          }
          continue
        }
        const a = this.anchors.official, b = this.anchors.commentary
        const wall = performance.now()
        if (hasMeasureInterrupt()) {
          return { samples, reason: 'interrupted', message: '画面匹配期间发生换源或跳转，请重试', diagnostics: buildDiagnostics() }
        }
        if (!a || !b || wall - a.wall > ANCHOR_FRESHNESS_MS || wall - b.wall > ANCHOR_FRESHNESS_MS || !this.playable()) continue
        const currentA = a.media + (wall - a.wall) / 1000 * a.rate
        const currentB = b.media + (wall - b.wall) / 1000 * b.rate
        const residual = currentA - currentB - match.offset
        const total = request.appliedOffsetSeconds + residual
        const round = (value: number): number => Math.round(value * 1000) / 1000
        const activeLimits = resolveAutoLimits(beforeMatchConfig)
        const directionalLimit = Number.isFinite(total)
          ? (total >= 0 ? activeLimits.official : activeLimits.commentary)
          : Math.max(activeLimits.official, activeLimits.commentary)
        if (!Number.isFinite(total) || Math.abs(round(total)) > directionalLimit) {
          return {
            samples,
            reason: 'offset-out-of-range',
            limitSeconds: directionalLimit,
            ...(Number.isFinite(residual) ? { measuredResidualSeconds: round(residual) } : {}),
            ...(Number.isFinite(total) ? { measuredOffsetSeconds: round(total) } : {}),
            message: Number.isFinite(total)
              ? `两路相差约 ${Math.round(Math.abs(total))} 秒（最多支持 ${directionalLimit} 秒），请确认是同一局或先追新`
              : `两路偏差超出 ${directionalLimit} 秒可调整范围，请确认是同一局或先追新`,
            diagnostics: buildDiagnostics(),
          }
        }
        const afterMatchConfig = this.options.config()
        const afterMatchMasks = this.commentarySceneMasks(afterMatchConfig)
        const afterMatchConfigKey = this.sceneConfigKey(afterMatchConfig, afterMatchMasks)
        const afterMatchGuard = {
          official: this.readSceneGuard('official'),
          commentary: this.readSceneGuard('commentary'),
        }
        // `matchFrames` evaluates under static masks only (without dynamic commentary camera crop),
        // so only cache a scene mapping from `measure()` when no dynamic commentary mask is active.
        if (
          beforeMatchMasks.length === 0
          && afterMatchMasks.length === 0
          && this.workerGeneration === beforeMatchWorkerGen
          && afterMatchConfigKey === beforeMatchConfigKey
          && this.sceneGuardMatches(beforeMatchGuard, afterMatchGuard)
          && (match.pairs?.length ?? 0) >= 8
          && (match.temporalCorrelation ?? 0) >= 0.85
        ) {
          this.verifiedMapping = {
            mapping: {
              delta: match.offset,
              uncertainty: Math.max(0.15, match.uncertainty ?? 0.15),
            },
            workerGeneration: beforeMatchWorkerGen,
            officialHistoryVersion: beforeMatchGuard.official.historyVersion,
            commentaryHistoryVersion: beforeMatchGuard.commentary.historyVersion,
            officialHistoryEpoch: beforeMatchGuard.official.historyEpoch,
            commentaryHistoryEpoch: beforeMatchGuard.commentary.historyEpoch,
            sceneConfigKey: beforeMatchConfigKey,
            ...(response.historyGen ? { workerHistoryGen: { ...response.historyGen } } : {}),
          }
        }
        this.options.onStatus('已找到共同画面')
        return {
          samples,
          diagnostics: buildDiagnostics(),
          estimate: {
            status: 'ok', residualSeconds: round(residual), totalOffsetSeconds: round(total),
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total) <= 0.1 ? 0 : round(Math.abs(total)), confidence: match.confidence ?? 0,
            officialAnchorSpread: match.residual ?? 0, commentaryAnchorSpread: match.residual ?? 0,
            officialEvents: match.pairs!.length, commentaryEvents: match.pairs!.length,
          },
        }
      }
      let freshContinuation: FreshCaptureBoundary | null = null
      const continuationEligible = failureReason === 'no-match' || failureReason === 'inconsistent-motion'
      if (
        request.fresh
        && continuationEligible
        && !this.disposed
        && !this.fatalError
        && this.worker !== null
        && this.playable()
        && this.activeFreshTracker !== null
        && performance.now() - freshSince < MAX_RETAINED_FRESH_WINDOW_AGE_MS
        && !hasMeasureInterrupt()
      ) {
        freshContinuation = {} as FreshCaptureBoundary
        this.retainedFreshWindow = {
          boundary: freshContinuation,
          sinceWallMs: freshSince,
          workerGeneration: initialWorkerGen,
          guards: {
            official: { ...initialGuards.official },
            commentary: { ...initialGuards.commentary },
          },
          counts: { ...this.activeFreshTracker.counts },
          officialFirstPts: this.activeFreshTracker.officialFirstPts,
          officialLastPts: this.activeFreshTracker.officialLastPts,
        }
      }
      return {
        samples,
        reason: failureReason,
        message,
        ...(freshContinuation ? { freshContinuation } : {}),
        diagnostics: buildDiagnostics(),
      }
    } finally {
      this.active = false
      this.activeFreshTracker = null
      this.activeFullRateUntil.official = -Infinity
      this.activeFullRateUntil.commentary = -Infinity
      this.wakeMeasureNow()
    }
  }

  dispose(): void {
    this.disposed = true
    this.sceneRequestInFlightId = null
    this.lastAcceptedScene = null
    this.verifiedMapping = null
    this.endFreshPreCapture()
    this.activeFreshTracker = null
    this.wakeMeasureNow()
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    for (const stop of this.stops) stop()
    for (const role of SOURCE_ROLES) {
      this.lastAckedFrame[role] = null
      this.grabbers[role].dispose()
    }
    this.resolveAllPendingNull()
    try { this.worker?.terminate() } catch { /* ignore */ }
    this.worker = null
  }
}
