/**
 * The session: one object owning everything that outlives a React render.
 *
 * `MediaEngine`, `AutoSyncController`, `RecognitionSampler` and the danmaku timeline all
 * hold real resources (video elements, workers, an IPC subscription, timers) and all need
 * to survive re-renders and route changes. React holds a reference to this, never the
 * reverse: components read a plain snapshot and call methods.
 *
 * It is also where the sync bookkeeping lives, because manual and automatic sync must
 * agree on one number. `appliedRewind` is the authority: the slider computes a target
 * offset, the planner turns the difference into seeks, and whatever the seeks actually
 * achieved is written back. Automatic sync goes through the same path, so a run cannot
 * claim an alignment the elements did not reach.
 */

import { compileDanmakuFilter, type CompiledDanmakuFilter } from '../core/danmakuFilter'
import {
  DanmakuTimeline,
  danmakuTimelineCapacityForRetention,
  LiveEdgeClock,
  scheduleTimeFor,
  type DanmakuMessage,
} from '../core/danmakuTimeline'
import { isCommercialBreakActive } from '../core/commercialBreak'
import type { MediaDescriptor } from '../core/types'
import { sourceDanmakuRoom } from '../core/sourceDanmaku'
import {
  autoAlignMaxOffsetForRetention,
  DEFAULT_BUFFER_RETENTION_SECONDS,
  NO_REWIND,
  normalizeBufferRetentionSeconds,
  offsetLimitForDirection,
  offsetOvershoot,
  SOURCE_ROLES,
  type AppliedRewind,
  type SourceRole,
} from '../core/types'
import {
  clampOffset,
  offsetFromRewind,
  planOffsetChange,
  rewindForOffset,
  seekableRange,
  type OffsetPlan,
} from '../core/syncPlan'
import { MediaEngine, type EngineState, type MediaSeekOptions, type MediaSeekOutcome } from '../media/mediaEngine'
import type { ActiveProfile } from '../core/activeProfile'
import {
  AutoSyncController,
  type AutoSyncPhase,
  type AutoSyncRunResult,
  type PauseHoldFailureReason,
  type PauseHoldHandle,
  type PauseHoldRequest,
  type PauseHoldResumeResult,
  type PauseHoldSample,
} from '../sync/autoSync'
import { MAX_WIDE_ARBITRATED_RATE, PlaybackRateArbiter } from '../sync/playbackRateArbiter'
import {
  LIVE_DRIFT_COMPLETE_COOLDOWN_MS,
  LIVE_DRIFT_PAUSE_HOLDBACK_MS,
  LIVE_DRIFT_PERF_BACKOFF_MS,
  LiveDriftCatchupController,
  type LiveDriftRoleInput,
} from '../sync/liveDriftCatchup'
import {
  directionalPeakNudge,
  estimateRateNudgeSeconds,
  isLiveHeadroomBlocked,
  LIVE_WIDE_NUDGE_FULL_HEADROOM_SECONDS,
  LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS,
  maxPositiveNudgeRateForHeadroom,
  RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
  rateNudgeAction,
  resolveRoleRateLimits,
  type RoleRateLimits,
} from '../sync/rateNudge'
import { hasTimelineJump, type TimelineStamp } from '../sync/timelineRevision'
import { AudioSampler } from '../sync/audioSampler'
import { AUDIO_RATE } from '../sync/audioMatch'
import { SourceAudioHistory } from '../sync/sourceAudioHistory'
import type { PeerAudioJob, PeerAudioResult } from '../sync/peerAudio.worker'
import { ContinuousSync } from '../sync/continuousSync'
import type { AudioMonitorSnapshot } from '../sync/audioMonitor'
import { DEBUG_BUILD } from '../core/buildMode'
import {
  FrameHashSampler,
  type SceneCheckResult,
} from '../sync/frameHashSampler'
import type { MatchRequest, MatchMeasurement, MatchSampler } from '../sync/matchSampler'
import type { HashFrame, HashMatch, SceneRelation, SceneRelationStatus } from '../sync/frameHashCore.mjs'
import {
  AutoSwitchCommentaryController,
  normalizeAutoSwitchSensitivity,
  RESET_COOLDOWN_MS,
  resolveAutoSwitchSensitivity,
  type AutoSwitchAction,
  type AutoSwitchSensitivitySettings,
  type RealignOutcome,
} from '../sync/autoSwitchCommentary'
import type { RoiRect } from '../core/profileSchema'
import { readCommentaryCameraCrop, subscribeCameraCropChanges } from './cameraState'
import { apiClient } from './apiClient'
import type { AppSettings, DanmakuSettings } from './settings'
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, readStoredSettings, saveSettings, youtubeResolveQuality } from './settings'
import { normalizeDockLayout } from '../studio/dockCustomization'
import type { ShortcutAction, ShortcutBindings } from './shortcuts'
import type { HuyaMessageOutcome, HuyaSendState } from '../core/huyaMessage'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import type { DeliveryEvidence } from '../../server/danmaku/deliveryTracker'
import type { DouyuMessageOutcome } from '../../server/douyu/types'
import { roomEchoConfirmsSend } from '../core/douyuDelivery'
import { BILIBILI_DEFAULT_COLOR, HUYA_DEFAULT_COLOR, danmakuColorHex } from '../core/danmakuColor'
import { BILIBILI_SEND_COOLDOWN_MS, type PlatformMessageOutcome } from '../core/bilibiliMessage'
import type { DouyinMessageOutcome } from '../core/douyinMessage'

export type HuyaOverlayEvent =
  | { kind: 'retract'; id: string }
  | { kind: 'upgrade'; id: string; message: DanmakuMessage }

export type DanmakuOverlayEvent = HuyaOverlayEvent
export type SendPlatform = 'douyu' | 'bilibili' | 'douyin' | 'huya'

type PendingHuyaSend = {
  localId: string
  room: string
  accountEpoch: number
  status: 'pending' | 'accepted'
  echoKey: string | null
  createdAt: number
  expiresAt: number
  overlaySpawned: boolean
  timer: ReturnType<typeof setTimeout> | null
}

type PendingDouyuSend = {
  localId: string
  room: string
  roomGeneration: number
  accountId: string
  accountSessionId: number
  state: 'dispatching' | 'awaiting-echo' | 'accepted'
  deliveryId: string | null
  messageId: string | null
  failureMessage: string
  failureDetail?: ErrorDetails
  createdAt: number
  expiresAt: number
  overlaySpawned: boolean
  timer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setTimeout> | null
  settled: boolean
  onRejected?: () => void
  onBeforeRetract?: (reason: { status: 'failed' | 'waiting-user' | 'cancelled'; message: string }) => void
  onUncertainResolved?: () => void
}

type PendingBilibiliSend = {
  localId: string
  room: string
  roomGeneration: number
  uid: string
  accountSessionId: number
  text: string
  isEmote: boolean
  state: 'dispatching' | 'accepted'
  dmid: string | null
  createdAt: number
  expiresAt: number
  overlaySpawned: boolean
  timer: ReturnType<typeof setTimeout> | null
}

type PendingDouyinSend = {
  localId: string
  room: string
  roomGeneration: number
  accountEpoch: number
  state: 'dispatching' | 'accepted'
  messageId: string | null
  createdAt: number
  expiresAt: number
  overlaySpawned: boolean
  timer: ReturnType<typeof setTimeout> | null
}

type FinalizedEchoRecord = {
  localId: string
  room: string
  roomGeneration: number
  at: number
}

type FinalizedDouyuDeliveryRecord = {
  localId: string
  room: string
  accountId: string
  roomGeneration: number
  at: number
}

type HeldDouyuEcho = {
  deliveryId: string
  accountId: string
  room: string
  roomGeneration: number
  message: DanmakuMessage
  timer: ReturnType<typeof setTimeout>
}

type HeldBilibiliEcho = {
  localPendingId: string
  dmid: string
  room: string
  roomGeneration: number
  message: DanmakuMessage
  timer: ReturnType<typeof setTimeout>
}

export interface SubmitDouyuSendInput {
  accountId: string
  room: string
  rawText: string
  displayText: string
  user?: string
  color?: number
  mode: 'message' | 'repeat'
  onMessageLimit?: (limit: number) => void
  onOptimisticCreated?: (localId: string) => void
  onAccepted?: () => void
  onUncertain?: (message: string) => void
  onUncertainResolved?: () => void
  onBeforeRetract?: (reason: { status: 'failed' | 'waiting-user' | 'cancelled'; message: string }) => void
  onRejected?: () => void
}

export interface SubmitBilibiliSendInput {
  room: string
  expectedUid: string
  nickname?: string
  text: string
  displayText: string
  color?: number
  dmType?: 1
  emote?: import('../core/bilibiliMetadata').BilibiliEmote
  reply?: { mid: string; dmid: string }
  onOptimisticCreated?: (localId: string) => void
  onAccepted?: () => void
  onBeforeRetract?: (reason: { status: 'failed' | 'waiting-user' | 'cancelled'; message: string }) => void
  onRejected?: () => void
  onRefreshAccount?: () => void
}

export interface SubmitDouyinSendInput {
  room: string
  expectedUid: string
  nickname?: string
  text: string
  onOptimisticCreated?: (localId: string) => void
  onAccepted?: () => void
  onBeforeRetract?: (reason: { status: 'failed' | 'waiting-user' | 'cancelled'; message: string }) => void
  onRejected?: () => void
  onRefreshAccount?: () => void
}

export interface SubmitHuyaSendInput {
  room: string
  expectedUid: string
  expectedEpoch: number
  nickname?: string
  text: string
  color?: number
  onNickname?: (nickname: string) => void
  onOptimisticCreated?: (localId: string) => void
  onAccepted?: () => void
  onBeforeRetract?: (reason: { status: 'failed' | 'waiting-user' | 'cancelled'; message: string }) => void
  onRejected?: () => void
  onRefreshAccount?: () => void
}

type HuyaEchoRecord = {
  key: string
  room: string
  accountEpoch: number
  echoKey: string
  localDanmakuId: string
  chatMessageId: string | null
  chatMessage: DanmakuMessage | null
  overlaySpawned: boolean
  settled: boolean
  observedAt: number
}

const HUYA_OPTIMISTIC_TTL_MS = 15_000
const HUYA_OPTIMISTIC_MAX = 16
const HUYA_ECHO_TTL_MS = 30_000
const HUYA_ECHO_MAX = 64
const HUYA_DELIVERY_MAP_MAX = 256
const SELF_CANDIDATE_MAX = 64
const SELF_CANDIDATE_TTL_MS = 20_000
const FINALIZED_ECHO_TTL_MS = 90_000
const FINALIZED_ECHO_MAX = 256
const HELD_ECHO_TTL_MS = 5_000
const DOUYU_DELIVERY_POLL_MS = 2_500
const DOUYU_OBSERVED_TTL_MS = 60_000
const DOUYU_OBSERVED_MAX = 128
const UNCERTAIN_SEND_MESSAGE = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'

function isOptimisticMessage(message: DanmakuMessage): boolean {
  return Boolean(message.optimistic || message.optimisticHuya)
}

function isAwaitingDouyuRoomEcho(detail: unknown): boolean {
  return Boolean(detail && typeof detail === 'object' && (detail as { awaitingRoomEcho?: unknown }).awaitingRoomEcho === true)
}

export interface DouyinSendHandle {
  room: string
  roomGeneration: number
  accountEpoch: number
}

interface DroppedSelfCandidate {
  stage: 'pre-timeline' | 'post-drain'
  message: DanmakuMessage
  room: string
  roomGeneration: number
  accountEpoch: number
  at: number
}

export type AppSettingsPatch = Partial<Omit<AppSettings, 'volume' | 'muted' | 'shortcuts' | 'frameHashRegions' | 'danmaku' | 'autoSwitchSensitivity'>> & {
  volume?: Partial<AppSettings['volume']>
  muted?: Partial<AppSettings['muted']>
  shortcuts?: Partial<ShortcutBindings>
  frameHashRegions?: Partial<AppSettings['frameHashRegions']>
  autoSwitchSensitivity?: Partial<AutoSwitchSensitivitySettings>
  danmaku?: Partial<Omit<DanmakuSettings, 'filter'>> & {
    filter?: Partial<DanmakuSettings['filter']>
  }
}

function applySettingsPatch(base: AppSettings, patch: AppSettingsPatch): AppSettings {
  let shortcuts = base.shortcuts
  if (patch.shortcuts) {
    const nextShortcuts: Record<ShortcutAction, readonly string[]> = { ...base.shortcuts }
    const patchedActions = Object.keys(patch.shortcuts) as ShortcutAction[]
    const claimedCodes = new Set<string>()
    for (const action of patchedActions) {
      const value = patch.shortcuts[action]
      if (value !== undefined) {
        nextShortcuts[action] = [...value]
        for (const code of value) claimedCodes.add(code)
      }
    }
    for (const action of Object.keys(nextShortcuts) as ShortcutAction[]) {
      if (!patchedActions.includes(action)) {
        nextShortcuts[action] = nextShortcuts[action].filter(code => !claimedCodes.has(code))
      }
    }
    shortcuts = nextShortcuts
  }
  const syncedQuality: Partial<Pick<AppSettings, 'autoHighestQuality' | 'preferAdaptive' | 'youtubeDefaultQuality'>> =
    patch.autoHighestQuality !== undefined
      ? {
          autoHighestQuality: patch.autoHighestQuality,
          preferAdaptive: patch.autoHighestQuality,
          youtubeDefaultQuality: patch.autoHighestQuality ? 'highest' : '1080p',
        }
      : patch.youtubeDefaultQuality !== undefined
        ? {
            autoHighestQuality: patch.youtubeDefaultQuality !== '1080p',
            preferAdaptive: patch.youtubeDefaultQuality !== '1080p',
            youtubeDefaultQuality: patch.youtubeDefaultQuality,
          }
        : patch.preferAdaptive !== undefined
          ? {
              autoHighestQuality: patch.preferAdaptive,
              preferAdaptive: patch.preferAdaptive,
              youtubeDefaultQuality: patch.preferAdaptive ? 'highest' : '1080p',
            }
          : {}
  return {
    ...base,
    ...patch,
    ...syncedQuality,
    volume: patch.volume ? { ...base.volume, ...patch.volume } : base.volume,
    muted: patch.muted ? { ...base.muted, ...patch.muted } : base.muted,
    shortcuts,
    frameHashRegions: patch.frameHashRegions ? { ...base.frameHashRegions, ...patch.frameHashRegions } : base.frameHashRegions,
    autoSwitchSensitivity: patch.autoSwitchSensitivity
      ? normalizeAutoSwitchSensitivity({ ...base.autoSwitchSensitivity, ...patch.autoSwitchSensitivity })
      : base.autoSwitchSensitivity,
    danmaku: patch.danmaku ? {
      ...base.danmaku,
      ...patch.danmaku,
      filter: patch.danmaku.filter ? { ...base.danmaku.filter, ...patch.danmaku.filter } : base.danmaku.filter,
    } : base.danmaku,
    dockLayout: patch.dockLayout ? normalizeDockLayout(patch.dockLayout) : base.dockLayout,
  }
}
import {
  isHevcRendition,
  isYoutubeLowBitrateCodec,
  MAX_HEVC_RECOVERY_ATTEMPTS,
  MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS,
  pickHevcFallbackQuality,
  qualityDisplayLabel,
  waitForHevcPicture,
  waitForYoutubeCodecPicture,
} from '../media/quality'
import type { HuyaOfficialMatch } from '../../electron/featureContracts'
import type { BufferState, BufferStreamMetadata } from '../../electron/bufferManager'
import type { YouTubeLowBitrateCodec } from '../../server/platforms/types'
import { colorForIndex } from '../../server/danmaku/douyuProtocol'
import { danmakuRoom, isReadOnlyDanmakuPlatform, type ChatMessage } from '../../server/danmaku/types'
import { bilibiliColor, bilibiliId, copyBilibiliMetadata, type BilibiliMetadata } from '../core/bilibiliMetadata'
import { createBilibiliSuperChatState, updateBilibiliSuperChats } from '../core/bilibiliSuperChats'
import { huyaChatColorHex, readHuyaChatMetadata } from '../core/huyaChat'
import { readHuyaOnTvSnapshot } from '../core/huyaOnTv'
import type { HuyaOnTvSnapshot } from '../../server/platforms/huyaOnTv'
import { normalizeDouyuGift, normalizeDouyuSender } from '../core/douyuMetadata'
import { DanmakuProcessor, DEFAULT_DANMAKU_PREFERENCES, readDanmakuPreferences, type DanmakuPreferences } from '../core/danmakuProcessing'
import {
  clampLiveUserSeek,
  LIVE_EDGE_TOLERANCE_SECONDS,
  LIVE_SYNC_MARGIN_SECONDS,
  liveCatchupFloorSeconds,
  liveSyncTarget,
  type LiveSyncTargetOptions,
} from '../media/timebase'
import { createPlaybackProgress, observePlaybackProgress } from '../media/playbackProgress'
import { PlaybackDiagnostics, type PlaybackStallSummary } from '../media/playbackDiagnostics'
import { errorDetails, type ErrorDetails } from '../core/errorDetails'
import { DOUYIN_LOGIN_CHANGED_EVENT } from '../core/douyinMessage'

/** Released danmaku kept for the chat list. */
export const CHAT_HISTORY_LIMIT = 2000
/** Minimum unplanned live lag (seconds) before automatic reconnect/stall catch-up seeks forward. */
const RECONNECT_CATCHUP_THRESHOLD_SECONDS = LIVE_EDGE_TOLERANCE_SECONDS
/** Bounded window after a buffer reconnect or discontinuity to absorb delayed playlist/GOP bursts. */
const RECONNECT_CATCHUP_WINDOW_MS = 12_000
/** Minimum spacing between reconnect catch-up attempts on the same role. */
const RECONNECT_CATCHUP_COOLDOWN_MS = 1_500
/** Maximum catch-up seeks per reconnect episode (handles split CDN bursts without looping). */
const RECONNECT_CATCHUP_MAX_ATTEMPTS = 2

interface ReconnectRecoveryEpisode {
  id: number
  armedAt: number
  generation: number
  attempts: number
  lastAttemptAt: number
  realignTriggered: boolean
}

export type PlaybackRecovery =
  | { kind: 'stall'; driftSeconds: number | null; behindSeconds?: number }
  | { kind: 'reconnect'; driftSeconds: number | null; behindSeconds?: number }
  | {
      kind: 'align-live-lag'
      reason: 'offset-out-of-range' | 'buffer-limit' | 'no-match' | 'align-failed'
      gapSeconds: number | null
      behindSeconds: number
      limitSeconds?: number
    }

export type MainRoleOwner = 'default' | 'manual' | 'quick-switch' | 'auto-switch' | 'empty-fallback'
export type RoleChangeSource = 'manual' | 'quick-switch' | 'auto-switch' | 'empty-fallback'
type EnhancedPipPhase = 'unknown' | 'opening' | 'ready' | 'closed' | 'failed'

/** What a component sees. Plain data, replaced wholesale on every change. */
export interface SessionSnapshot {
  media: EngineState
  settings: AppSettings
  transientMuted: Readonly<Partial<Record<SourceRole, boolean>>>
  /** True only while auto-switch is actively suppressing an otherwise audible official track. */
  autoSwitchMutedOfficial: boolean
  danmakuPreferences: DanmakuPreferences
  pipPresentationReduced: boolean
  pipAudioOwner: 'main' | 'pip' | 'pending'
  appliedRewind: AppliedRewind
  /** Offset the two sources currently carry, derived from `appliedRewind`. */
  offsetSeconds: number
  /** Offset the slider is showing, which may be ahead of what was achieved. */
  requestedOffsetSeconds: number
  /** Active per-direction manual alignment offset limits (seconds), following each stream's DVR retention. */
  offsetLimits: Record<SourceRole, number>
  /** Active per-direction automatic frame-hash alignment offset limits (seconds, capped at 180 s). */
  autoAlignLimits: Record<SourceRole, number>
  lastPlan: OffsetPlan | null
  autoSync: {
    /** Playback can start before both sources have enough data for synchronization. */
    ready: boolean
    phase: AutoSyncPhase
    /** True while AutoSyncController is actively converging via bounded playback-rate nudge. */
    nudging: boolean
    /** Role temporarily paused during Pause-to-Rewind alignment; null otherwise. */
    holdingRole: SourceRole | null
    authorized: boolean
    tracking: boolean
    lastResult: AutoSyncRunResult | null
    /** Seconds until the scheduler's next run; null when it is off. */
    nextRunInSeconds: number | null
  }
  /** Which slot each role occupies. Swapping these never remounts an element. */
  mainRole: SourceRole
  /** Current authority owning `mainRole` (arbitrates manual swaps, S5 quick-switch, auto-switch, and empty-slot fallback). */
  mainRoleOwner: MainRoleOwner
  /** True while auto-switch currently holds the main slot on commentary and can return to official. */
  autoSwitchedToCommentary: boolean
  playing: boolean
  /** True while smoothly converging a sub-GOP manual alignment offset via local playback-rate nudge. */
  manualNudging: boolean
  /** True while imperceptible background micro-rate anti-drift (1.04x) is active on any role. */
  liveDriftCatchingUp: boolean
  /** Segment-seal phase snapshot per live role so UI lag smoothing matches Session's safe live target. */
  liveTailSeal?: Record<SourceRole, { tail: number; elapsedSeconds: number } | null>
  /** True while jumping live streams to their live edges before retrying auto-alignment. */
  liveSyncingForAlign: boolean
  danmaku: {
    connected: boolean
    room: string | null
    roomName?: string
    error: string | null
    errorDetail?: ErrorDetails
    pending: number
    dropped: number
    huyaOnTv?: HuyaOnTvSnapshot | null
    bilibiliSuperChats?: ReturnType<typeof createBilibiliSuperChatState>
    connectionRevision?: number
    roomGeneration?: number
  }
  profiles: Record<SourceRole, ActiveProfile | null>
  notices: Notice[]
  buffers: Record<SourceRole, BufferState | null>
  qualityBusy: Record<SourceRole, boolean>
  playbackRecovery: PlaybackRecovery | null
  huyaFallbackPrompt: (HuyaOfficialMatch & { role: SourceRole; sourceKey: string }) | null
  playbackDiagnostics: Record<SourceRole, PlaybackStallSummary | null>
  peerWait: PeerWaitState | null
}

export interface GroupShiftResult {
  ok: boolean
  requestedDelta: number
  actualDelta: number
  shortfall: number
  interStreamDrift: number
  reason?: 'not-ready' | 'edge-clamped' | 'seek-failed' | 'superseded'
}

export interface PeerPlaybackReading {
  role: SourceRole
  sourceGeneration: number
  attachmentGeneration: number
  seekRevision: number
  mediaTimelineEpoch: string
  mediaTime: number
  rate: number
  playing: boolean
  backMarginSec: number
  forwardMarginSec: number
}

export interface PeerWaitState {
  remainingSeconds: number
  totalSeconds: number
}

export interface Notice {
  id: number
  kind: 'info' | 'warn' | 'error'
  text: string
  at: number
  detail?: ErrorDetails
}

type DanmakuSelection = { room: string; origin: SourceRole | 'manual'; name?: string; canonicalRoom?: string }

export interface SessionOptions {
  engine?: MediaEngine
  storage?: Parameters<typeof loadSettings>[0]
  /** Retained as a no-op option so existing non-recognition test harnesses require no churn. */
  createSampler?: (session: Session) => unknown
  /** Optional deterministic frame-matching seam for unit tests without a Web Worker. */
  measureFrames?: (request: MatchRequest) => Promise<MatchMeasurement>
  /** Optional deterministic scene-comparison seam for unit tests without a Web Worker. */
  checkScene?: (
    appliedOffsetSeconds: number,
    options?: { minCapturedAt?: number; requireVerifiedMapping?: boolean; sensitivity?: number },
  ) => Promise<SceneCheckResult | SceneRelation | SceneRelationStatus>
  now?: () => number
  /** Monotonic millisecond clock used for manual/auto rate-nudge and settle deadlines; defaults to `performance.now()`. */
  monotonicNow?: () => number
  /** Timestamp domain used by injected recognition outcomes. */
  readingClock?: () => number
}

const MAX_NOTICES = 6
const FRAME_MATCH_WINDOW_SECONDS = 9
/** Minimum post-live-sync matching window (seconds); actual window scales with active auto-align horizon. */
const MIN_POST_LIVE_SYNC_MATCH_WINDOW_SECONDS = 45
const PROXY_INSTABILITY_WINDOW_MS = 120_000
const PROXY_INSTABILITY_THRESHOLD = 2
const BUFFER_REVIVAL_COOLDOWN_MS = 2_500
/** How long a loaded source may play without presenting a frame before it is reported. */
const PICTURE_TIMEOUT_MS = 15_000
/** Convergence deadband for manual smooth sub-GOP nudging (tighter than SyncCapsule's 0.05 s threshold). */
const MANUAL_NUDGE_DEADBAND_SECONDS = 0.04
const MANUAL_DIRECT_NUDGE_THRESHOLD_SECONDS = 0.5
const MANUAL_NUDGE_POLL_MS = 100
const MANUAL_NUDGE_TIMEOUT_MS = 45_000
const MANUAL_SILENT_NUDGE_TIMEOUT_MS = 20_000
const MANUAL_NUDGE_MAX_TIMEOUT_MS = 65_000
const MANUAL_NUDGE_STALL_MS = 8_000
const MANUAL_SETTLE_WATCH_MS = 2_000
const MANUAL_SETTLE_MAX_MS = 8_000
const SCENE_CHECK_CALL_TIMEOUT_MS = 1_500
const MAX_ROLE_ERROR_RECOVERY_MS = 10_000
const MAX_ROLE_REVIVAL_ATTEMPTS = 2
const ROLE_RECOVERY_STABLE_MS = 3_000
const PIP_QUERY_TIMEOUT_MS = 3_000
const PIP_QUERY_RETRY_INTERVAL_MS = 5_000
const MAX_UNSETTLED_PIP_IPC = 2
const roundMs = (value: number): number => Math.round(value * 1000) / 1000

interface RoleErrorRecoveryState {
  committedEpoch: number
  firstFailedAt: number
  revivalAttempts: number
  exhausted: boolean
  deadlineTimer: ReturnType<typeof setTimeout> | null
  stablePresentableSince: number | null
}

type PendingSeekHandoff = {
  /** Resolves (never rejects) once all issued seeks and paused-element play() restorations finish. */
  settled: Promise<void>
  /** Idempotent single-commit accounting hook; `clean` is false if any seek failed/timed out/jumped. */
  commit: (allowHandoff: boolean) => { committed: boolean; clean: boolean }
}

interface ActiveSyncHold {
  readonly id: number
  readonly role: SourceRole
  readonly peer: SourceRole
  state: 'holding' | 'resuming' | 'released'
  forbidResume: boolean
  forbidCommit: boolean
  externalAbortReason: PauseHoldFailureReason | null
  readonly wake: () => void
  readonly abort: (allowResume: boolean, reason?: PauseHoldFailureReason) => void
}

/** Relay states worth surfacing. `connected` is the absence of a problem, so it has no text. */
const DANMAKU_STATE_TEXT: Record<string, string> = {
  idle: '弹幕未连接',
  connecting: '正在连接弹幕服务器',
  reconnecting: '弹幕连接中断，正在重试',
  closed: '弹幕连接已关闭',
}

function hasDesktopBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.streamSyncer?.invoke === 'function'
}

function extractEnhancedPipPhase(raw: unknown): Exclude<EnhancedPipPhase, 'unknown'> | null {
  if (!raw || typeof raw !== 'object') return null
  const phase = (raw as { phase?: unknown }).phase
  if (phase === 'opening' || phase === 'ready' || phase === 'closed' || phase === 'failed') {
    return phase
  }
  return null
}

function extractPipAudioOwner(raw: unknown): 'main' | 'pip' | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as { phase?: unknown; audioOwner?: unknown }
  if (value.audioOwner === 'pip' || value.audioOwner === 'main') return value.audioOwner
  if (value.phase === 'closed' || value.phase === 'failed') return 'main'
  return null
}

export class Session {
  private frameSampler: FrameHashSampler | null = null
  private audioSampler: AudioSampler | null = null
  private readonly sourceAudio = { official: new SourceAudioHistory(), commentary: new SourceAudioHistory() }
  private readonly sourceAudioSubscriptions = new Map<SourceRole, () => void>()
  private readonly peerAudioWaiters: Record<SourceRole, Set<() => void>> = { official: new Set(), commentary: new Set() }
  private peerAudioActive = false
  private readonly peerAudioJobs = new Map<'encode' | 'match', AbortController>()

  private get matchSampler(): MatchSampler | null {
    return this.settingsValue.recognitionMode === 'audio' ? this.audioSampler : this.frameSampler
  }
  private readonly drift = new ContinuousSync(
    rate => this.setAudioDriftLocalNudge(rate),
    seconds => {
      if (this.localNudgeOwner === 'manual' || this.manualNudge !== null) return
      const common = Math.min(this.applied.official, this.applied.commentary)
      const clamped = clampOffset(this.applied.official - this.applied.commentary + seconds, this.manualOffsetLimits())
      this.applied = { official: common + Math.max(0, clamped), commentary: common + Math.max(0, -clamped) }
      this.requestedOffset = offsetFromRewind(this.applied)
    },
    { canProbeAtRate: () => Boolean(this.audioSampler?.usesSourceClock) },
  )
  private previousSourceResult: AutoSyncRunResult | null = null

  audioMonitorSnapshot(): AudioMonitorSnapshot | null {
    if (!DEBUG_BUILD) return null
    const enabled = this.settingsValue.recognitionMode === 'audio'
    const result = this.autoSync.result
    const terminal = this.autoSync.phase === 'done' || this.autoSync.phase === 'failed'
    const current = enabled && terminal && result !== this.previousSourceResult ? result : null
    const phase = !enabled || (terminal && !current) ? 'idle' : this.autoSync.phase
    return { enabled, phase, dryRun: current?.dryRun ?? false, finishedAt: current?.finishedAt ?? null,
      message: current?.failure?.message ?? (enabled ? this.frameSyncStatus : '在主窗口选择「音频匹配」'),
      capture: this.audioSampler?.monitorSnapshot() ?? null }
  }
  private frameStatus = ''
  get frameSyncStatus(): string { return this.frameStatus || (this.settingsValue.recognitionMode === 'audio' ? '等待两路音轨' : '两路载入后开始积累共同画面') }
  readonly engine: MediaEngine
  readonly autoSync: AutoSyncController
  readonly rateArbiter: PlaybackRateArbiter
  readonly timeline = new DanmakuTimeline()
  private readonly liveEdge = new LiveEdgeClock()
  private pausedClock: { media: number; wall: number } | null = null
  private peerSyncActive = false
  private readonly manualInterventionListeners = new Set<(reason: string) => void>()
  private peerWaitHold: {
    timer: ReturnType<typeof setInterval>
    endsAt: number
    totalSeconds: number
    resolve: (completed: boolean) => void
  } | null = null

  private autoRequestRevision = 0
  private readonly measureFramesOverride?: (request: MatchRequest) => Promise<MatchMeasurement>
  private readonly checkSceneOverride?: SessionOptions['checkScene']
  private readonly autoSwitch = new AutoSwitchCommentaryController()
  private autoSwitchEpoch = 0
  private activeSceneCheckSeq = 0
  private sceneCheckInFlight = false
  private sceneEvidenceNotBeforeWall = Number.NEGATIVE_INFINITY
  private lastAcceptedSceneGuard: {
    epoch: number
    sourceGeneration: Record<SourceRole, number>
    attachmentGeneration: Record<SourceRole, number>
    observationRevision: Record<SourceRole, number>
    continuity: Record<SourceRole, number>
    continuityRevision: Record<SourceRole, number>
    seekRevision: Record<SourceRole, number>
    nativeSeekRevision: Record<SourceRole, number>
    readinessDropRevision: Record<SourceRole, number>
    appliedOffset: number
  } | null = null
  private wasPeerRateSuppressing = false
  private activeAutoSwitchRealign: {
    token: number
    episodeId: number
    syncRunToken: number | null
    startCooldownEpoch: number
  } | null = null
  private settingsValue: AppSettings
  private readonly storage: SessionOptions['storage']
  private readonly now: () => number
  private readonly monotonicNow: () => number
  private readonly listeners = new Set<(snapshot: SessionSnapshot) => void>()

  private applied: AppliedRewind = { ...NO_REWIND }
  private requestedOffset = 0
  private planValue: OffsetPlan | null = null
  private mainRoleValue: SourceRole = 'official'
  private mainRoleOwnerValue: MainRoleOwner = 'default'
  private quickSwitchTokenSeq = 0
  private activeQuickSwitchToken: number | null = null
  private secondaryPreviewPopoutOpen = false
  private emptyFallback: {
    returnRole: SourceRole
    previousOwner: 'default' | 'manual'
    requirePresentable: boolean
  } | null = null
  private committedSourceEpoch: Record<SourceRole, number> = { official: 0, commentary: 0 }
  private lastExhaustedAutoSwitchEpoch: number | null = null
  private readonly rejectedFallbackIdentity: Record<SourceRole, { producerId?: number; url?: string; bufferGeneration?: number } | null> = {
    official: null,
    commentary: null,
  }
  private readonly roleErrorRecovery: Record<SourceRole, RoleErrorRecoveryState | null> = {
    official: null,
    commentary: null,
  }
  private playingValue = false
  private playbackIntentRevision = 0
  /** The danmaku room `suspend` disconnected, for `boot` to reconnect. */
  private danmakuSelection: DanmakuSelection | null = null
  private parkedDanmakuRoom: DanmakuSelection | null = null
  private pendingAutoDanmaku = false
  private suspended = false
  private readonly pictureTimers = new Set<ReturnType<typeof setTimeout>>()
  private noticeSeq = 0
  private noticeList: Notice[] = []
  private bufferStates: Record<SourceRole, BufferState | null> = { official: null, commentary: null }
  private deferredBufferEvent: Record<SourceRole, BufferState | null> = { official: null, commentary: null }
  private qualityBusy: Record<SourceRole, boolean> = { official: false, commentary: false }
  private qualityBusyOwner: Record<SourceRole, number | null> = { official: null, commentary: null }
  private qualityOp: Record<SourceRole, number> = { official: 0, commentary: 0 }
  private hevcRecoveryAbort: Record<SourceRole, AbortController | null> = { official: null, commentary: null }
  private youtubeCodecRecoveryAbort: Record<SourceRole, AbortController | null> = { official: null, commentary: null }
  private youtubeCodecRecovery: Record<SourceRole, {
    excluded: Set<YouTubeLowBitrateCodec>
    attempts: number
    firstFailedCodec?: YouTubeLowBitrateCodec
    sourceInput: string
  } | null> = { official: null, commentary: null }
  private sourceGeneration: Record<SourceRole, number> = { official: 0, commentary: 0 }
  private offsetBoundary = 0
  private manualOffsetRevision = 0
  private localNudgeOwner: 'auto' | 'manual' | 'audio-drift' | null = null
  private offsetDrain: Promise<boolean> | null = null
  private pendingOffset: {
    target: number
    boundary: number
    fromAuto: boolean
    allowManualNudge: boolean
    reset: boolean
    finish: Array<(plan: OffsetPlan) => void>
    fail: Array<(error: unknown) => void>
  } | null = null
  private manualNudge: {
    mode: 'nudging' | 'settling'
    residualPending: boolean
    rateApplied: boolean
    reset: boolean
    targetOffset: number
    offsetBoundary: number
    manualRevision: number
    role: SourceRole
    baseApplied: AppliedRewind
    baseOfficial: number
    baseCommentary: number
    segmentInitialError: number
    peakObservedError: number
    timeoutMs: number
    generations: Record<SourceRole, number>
    stamps: Record<SourceRole, TimelineStamp>
    startedAt: number
    lastTickAt: number
    observedTick: boolean
    lastProgressAt: Record<SourceRole, number>
    lastPositions: Record<SourceRole, number>
    advancingTicks: number
    lastNotifiedTenth: number
    timer: ReturnType<typeof setInterval>
  } | null = null
  private automaticSeek: PendingSeekHandoff | null = null
  private interruptedAutomaticSeek: PendingSeekHandoff | null = null
  private activeSyncHold: ActiveSyncHold | null = null
  private syncHoldSeq = 0
  private activeOffsetSeek: PendingSeekHandoff | null = null
  private activePlaybackSeek: PendingSeekHandoff | null = null
  private interruptedPlaybackSeek: PendingSeekHandoff | null = null
  private releaseBuffer: (() => void) | undefined
  private releaseFeatures: (() => void) | undefined
  private releaseStorageSync: (() => void) | undefined
  private releaseLiveSeal: (() => void) | undefined
  private releaseRecovered: (() => void) | undefined
  private releaseMediaReset: (() => void) | undefined
  private readonly pendingMediaResetReconcile = new Map<SourceRole, 'awaiting-recovery' | 'awaiting-settle'>()
  private releaseReadinessDrop: (() => void) | undefined
  private releasePresentable: (() => void) | undefined
  private releaseCameraCropChanges: (() => void) | undefined
  private readonly liveSealAt: Record<SourceRole, { tail: number; at: number } | null> = { official: null, commentary: null }
  private readonly bufferReloadRequired = new Set<SourceRole>()
  private danmakuPreferences: DanmakuPreferences = { ...DEFAULT_DANMAKU_PREFERENCES }
  private readonly danmakuProcessor = new DanmakuProcessor()
  private playbackDrain: Promise<unknown> = Promise.resolve()
  private playbackPending = 0
  private playbackDrainClean = true
  private readonly liveDrift = new LiveDriftCatchupController()
  private castActive = false
  private readonly pausedAtMs: Record<SourceRole, number | null> = { official: null, commentary: null }
  private syncingLiveForAlign = false
  private pipPresentationReduced = false
  private pipLowPowerRequested = false
  private secondaryPopoutActive = false
  private enhancedPipPhase: EnhancedPipPhase = hasDesktopBridge() ? 'unknown' : 'closed'
  private pipAudioOwnerPhase: EnhancedPipPhase = hasDesktopBridge() ? 'unknown' : 'closed'
  private pipAudioOwnerValue: 'main' | 'pip' | 'pending' = hasDesktopBridge() ? 'pending' : 'main'
  private pipPhaseRevision = 0
  private pipAudioOwnerRevision = 0
  private pipQuerySeq = 0
  private pipQueryInFlight = false
  private pipUnsettledIpcCount = 0
  private lastPipQueryAt = Number.NEGATIVE_INFINITY
  private readonly pendingQualityWaits = new Set<() => void>()
  private readonly revivingBuffer = new Set<SourceRole>()
  private readonly lastBufferRevivalAt: Record<SourceRole, number> = { official: -Infinity, commentary: -Infinity }
  private readonly pendingCodecFallbackRemount = new Map<SourceRole, { targetGen: number | null; meta?: BufferStreamMetadata }>()
  private readonly proxyInstabilityAt: Record<SourceRole, number[]> = { official: [], commentary: [] }
  private huyaFallbackPromptValue: SessionSnapshot['huyaFallbackPrompt'] = null
  private readonly dismissedHuyaPrompts = new Set<string>()
  private readonly queriedHuyaPrompts = new Set<string>()
  private chatLog: DanmakuMessage[] = []
  private chatTotal = 0
  private readonly chatListeners = new Set<() => void>()
  private selfBilibiliIdentity: { room: string; uid: string; inFlight: boolean } | null = null
  private selfDouyuIdentity: { room: string; uid: string } | null = null
  private douyuAccountSessionId = 0
  private douyuActiveAccountId: string | null = null
  private douyuActiveUid: string | null = null
  private readonly douyuCooldowns = new Map<string, number>()
  private readonly douyuCooldownListeners = new Set<() => void>()
  private bilibiliAccountSessionId = 0
  private bilibiliActiveUid: string | null = null
  private bilibiliNextAllowedAtValue: number | null = null
  private readonly bilibiliCooldownListeners = new Set<(nextAllowedAt: number | null) => void>()
  private douyinAccountEpoch = 1
  private douyinNextAllowedAtValue: number | null = null
  private readonly douyinCooldownListeners = new Set<(nextAllowedAt: number | null) => void>()
  private sendOpSeq = 0
  private readonly inFlightSendTokens = new Map<SendPlatform, number>()
  private readonly sendPendingListeners = new Set<(platform: SendPlatform) => void>()
  private readonly activeDouyinSendHandles = new Set<DouyinSendHandle>()
  private readonly echoedDouyinMessageIds = new Set<string>()
  private readonly droppedDouyinCandidates = new Map<string, DroppedSelfCandidate>()
  private readonly echoedBilibiliDmids = new Set<string>()
  private readonly observedBilibiliDmids = new Set<string>()
  private readonly bilibiliEchoListeners = new Set<(event: { room: string; dmid: string }) => void>()
  private readonly finalizedEchoKeys = new Map<string, FinalizedEchoRecord>()
  private readonly finalizedDouyuDeliveries = new Map<string, FinalizedDouyuDeliveryRecord>()
  private readonly pendingDouyuSends = new Map<string, PendingDouyuSend>()
  private readonly observedDouyuDeliveries = new Map<string, { evidence: DeliveryEvidence; storedAt: number }>()
  private readonly douyuMessageIdToDelivery = new Map<string, { deliveryId: string; accountId: string; room: string; observedAt: number }>()
  private readonly heldDouyuEchoes = new Map<string, HeldDouyuEcho>()
  private readonly pendingBilibiliSends = new Map<string, PendingBilibiliSend>()
  private readonly heldBilibiliEchoes = new Map<string, HeldBilibiliEcho>()
  private readonly pendingDouyinSends = new Map<string, PendingDouyinSend>()
  private huyaAccountEpochValue: number | null = null
  private huyaNextAllowedAtValue: number | null = null
  private huyaAccountSessionId = 0
  private huyaExplicitResetId = 0
  private huyaIdentityUid: string | null = null
  private huyaRoomNotice: { room: string; roomGeneration: number; accountSessionId: number; notice: HuyaMessageOutcome & { detail?: ErrorDetails } } | null = null
  private releaseLoginEvents: (() => void) | null = null
  private releaseDouyinLoginEvent: (() => void) | null = null
  private readonly huyaAccountListeners = new Set<(epoch: number) => void>()
  private readonly huyaCooldownListeners = new Set<(nextAllowedAt: number | null) => void>()
  private readonly huyaNoticeListeners = new Set<() => void>()
  private readonly huyaOverlayListeners = new Set<(event: DanmakuOverlayEvent) => void>()
  private readonly pendingImmediateOverlay: DanmakuMessage[] = []
  private readonly pendingHuyaSends = new Map<string, PendingHuyaSend>()
  private readonly huyaDeliveryToLocal = new Map<number, { localId: string; accountEpoch: number }>()
  private readonly localIdToHuyaDeliveryToken = new Map<string, { token: number; accountEpoch: number }>()
  private readonly droppedHuyaCandidates = new Map<number, DroppedSelfCandidate>()
  private readonly huyaEchoStates = new Map<string, HuyaEchoRecord>()
  private readonly localIdToHuyaEchoKey = new Map<string, string>()
  private readonly spawnedRealHuyaIds = new Set<string>()
  private danmakuState: SessionSnapshot['danmaku'] = {
    connected: false,
    room: null,
    error: null,
    pending: 0,
    dropped: 0,
  }
  private unsubscribeDanmaku: (() => void) | null = null
  private danmakuGeneration = 0
  private danmakuConnectionRevision = 0
  private matchDouyuLotteryCommand: ((message: Pick<ChatMessage, 'room' | 'text' | 'receivedAt'>) => string | null) | null = null
  private matchPlatformActivity: ((message: ChatMessage) => string | null) | null = null
  private filter: CompiledDanmakuFilter
  private schedulerDeadline: number | null = null
  private progress = createPlaybackProgress()
  private diagnosticProgress = { official: createPlaybackProgress(), commentary: createPlaybackProgress() }
  private readonly diagnostics = new PlaybackDiagnostics()
  private playbackRecovery: SessionSnapshot['playbackRecovery'] = null
  private recoveryDismissCount = 0
  private observationTimer: ReturnType<typeof setInterval> | null = null
  private observationAt: number | null = null
  private diagnosticNotifyAt = 0
  private continuity = { official: 0, commentary: 0 }
  private lastObservedDiscontinuities = { official: 0, commentary: 0 }
  private observationRevision = { official: 0, commentary: 0 }
  private readonly reconnectedRoles = new Set<SourceRole>()
  private readonly episodeStalledRoles = new Set<SourceRole>()
  private readonly bufferReconnectPending = new Set<SourceRole>()
  private readonly reconnectCatchupState: Record<SourceRole, ReconnectRecoveryEpisode | null> = {
    official: null,
    commentary: null,
  }
  private reconnectEpisodeSeq = 0
  private reconnectCatchupToken = 0
  private reconnectCatchupOwnerSeq = 0
  private readonly reconnectCatchupInFlight = new Set<SourceRole>()
  private reconnectCatchupActiveOwner: number | null = null
  private readonly pendingReconnectWaits = new Set<() => void>()
  private readonly intentionalExtraLag: Record<SourceRole, number> = { official: 0, commentary: 0 }
  private readonly pauseLagBaseline: Record<SourceRole, { generation: number; behind: number } | null> = {
    official: null,
    commentary: null,
  }
  private get reconnectPending(): boolean {
    return this.reconnectedRoles.size > 0
  }
  private get reconnectCatchupActive(): boolean {
    return this.reconnectCatchupActiveOwner !== null
  }
  private readonly changingSources = new Set<SourceRole>()
  private snapshotValue: SessionSnapshot
  private notifyQueued = false
  private disposed = false

  constructor(options: SessionOptions = {}) {
    this.engine = options.engine ?? new MediaEngine()
    this.storage = options.storage
    this.now = options.now ?? (() => Date.now())
    this.monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.settingsValue = loadSettings(this.storage)
    this.syncDanmakuTimelineCapacity()
    this.filter = compileDanmakuFilter(this.settingsValue.danmaku.filter)
    this.measureFramesOverride = options.measureFrames
    this.checkSceneOverride = options.checkScene
    this.rateArbiter = new PlaybackRateArbiter((role, rate) => {
      this.engine.element(role).playbackRate = rate
    })
    this.autoSync = new AutoSyncController(
      {
        measureMatch: request => {
          if (this.measureFramesOverride) return this.measureFramesOverride(request)
          this.refreshMatchCapture()
          return this.matchSampler?.measure(request) ?? Promise.resolve({
            samples: { official: 0, commentary: 0 }, message: '匹配尚未就绪，请保持两路播放',
          })
        },
        beginFreshPreCapture: () => {
          if (this.measureFramesOverride || this.settingsValue.recognitionMode !== 'frame-hash') return null
          return this.frameSampler?.beginFreshPreCapture() ?? null
        },
        endFreshPreCapture: () => {
          this.frameSampler?.endFreshPreCapture()
        },
        sample: async () => {},
        snapshot: (role) => this.engine.snapshot(role),
        canStart: () => !this.manualNudge && !this.reconnectCatchupActive
          && !this.syncingLiveForAlign && SOURCE_ROLES.every(role => this.isSyncReady(role)),
        canRunSilent: () => !this.manualNudge && !this.reconnectCatchupActive
          && !this.syncingLiveForAlign && !SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role)),
        liveCeiling: role => this.roleLiveTarget(role),
        absorbUnplannedLiveLag: true,
        canAbsorbLiveLag: role => !this.isRoleInCommercialBreak(role)
          && !(this.peerSyncActive && role === this.peerReferenceRole()),
        liveLagFloor: role => this.intentionalExtraLag[role],
        maxOffsetSeconds: () => this.autoAlignLimits(),
        hasProfile: () => true,
        seek: (role, target, meta) => this.seekAutomaticallyDetailed(role, target, false, meta).then(o => o.ok),
        seekManual: (role, target, meta) => this.seekAutomaticallyDetailed(role, target, true, meta).then(o => o.ok),
        seekDetailed: (role, target, meta) => this.seekAutomaticallyDetailed(role, target, false, meta),
        seekManualDetailed: (role, target, meta) => this.seekAutomaticallyDetailed(role, target, true, meta),
        beginPauseHold: request => this.beginPauseHold(request),
        setPlaybackRate: (role, rate) => {
          if (this.localNudgeOwner === 'manual') return
          if (this.localNudgeOwner === 'audio-drift' && Math.abs(rate - 1) < 1e-4) return
          if (this.localNudgeOwner === 'audio-drift') {
            this.drift.hold()
          }
          if (Math.abs(rate - 1) >= 1e-4) this.localNudgeOwner = 'auto'
          this.syncRateArbiterLocalNudgeBounds(role)
          this.rateArbiter.setLocalNudge(role, rate)
          if (this.localNudgeOwner === 'auto') {
            const snap = this.rateArbiter.snapshot().localNudge
            if (Math.abs(snap.official - 1) < 1e-4 && Math.abs(snap.commentary - 1) < 1e-4) {
              this.localNudgeOwner = null
            }
          }
        },
        isRoleSilent: role => this.isRoleSilentForNudge(role),
        effectiveNudgeSpeed: (role, rate) => {
          this.syncRateArbiterLocalNudgeBounds(role)
          return this.rateArbiter.projectedNudgeSpeed(role, rate)
        },
        onVerified: residual => {
          if (this.settingsValue.recognitionMode === 'audio' && this.settingsValue.autoSyncEnabled) {
            this.drift.lock(this.clockDifference(), residual, this.now())
          }
        },
        onCancel: () => this.drift.clear(),
        trackingLocked: () => this.settingsValue.autoSyncEnabled && this.drift.locked,
        requireVerification: () => this.settingsValue.recognitionMode === 'audio',
        playbackState: role => this.engine.playbackSample(role),
        onAppliedRewind: rewind => {
          if (this.localNudgeOwner === 'manual' || this.manualNudge !== null) return
          this.applied = { ...rewind }
          this.requestedOffset = offsetFromRewind(rewind)
          this.notify()
        },
        onRateNudgeChange: () => { this.notify() },
        onPauseHoldChange: () => { this.notify() },
        onRunLifecycle: () => {
          if (!this.disposed) this.bumpAutoSwitchObservationEpoch()
        },
        now: this.now,
        monotonicNow: this.monotonicNow,
        readingClock: options.readingClock ?? (() => performance.now()),
      },
      {
        detectWindowSeconds: FRAME_MATCH_WINDOW_SECONDS,
        schedulerIntervalSeconds: this.settingsValue.autoSyncIntervalSeconds,
        seekThresholdSeconds: this.settingsValue.seekThresholdSeconds,
      },
    )

    this.releaseLiveSeal = this.engine.onLiveSeal((role, tail) => {
      this.liveSealAt[role] = { tail, at: this.now() }
      if (this.reconnectCatchupState[role]) {
        void this.maybeCatchupArmedReconnectRole(role)
      }
    })
    this.releaseMediaReset = this.engine.onMediaReset(role => {
      if (this.disposed) return
      this.pendingMediaResetReconcile.set(role, 'awaiting-recovery')
      if (this.activeSyncHold) {
        this.activeSyncHold.forbidCommit = true
        if (this.activeSyncHold.role === role) {
          this.activeSyncHold.forbidResume = true
        }
      }
      // A MediaSource detach/reattach invalidates any in-flight auto-sync run so it can never
      // write pre-reset `appliedRewind` back over the reconciled post-recovery position.
      ++this.autoRequestRevision
      this.autoSync.cancel(false)
    })
    this.releaseRecovered = this.engine.onRecovered(role => {
      if (this.disposed) return
      const video = this.engine.element(role)
      if (this.isSyncHolding(role)) {
        // Never unpause a held element behind AutoSync's back; abort cleanly so AutoSync
        // resumes through bounded ownership checks and re-verifies with fresh evidence.
        this.abortActiveSyncHold(true, 'interrupted')
      } else if (this.playingValue && video.paused && !video.ended) {
        void video.play().catch(() => {})
      } else if (!this.playingValue && this.playbackIntentRevision > 0 && !video.paused) {
        try { video.pause() } catch { /* ignore */ }
      }
      if (this.pendingMediaResetReconcile.has(role)) {
        this.pendingMediaResetReconcile.set(role, 'awaiting-settle')
        if (this.tryReconcileMediaReset(role)) {
          this.notify()
        }
      }
    })
    this.releaseReadinessDrop = this.engine.onReadinessDrop(role => {
      if (this.disposed) return
      this.bumpAutoSwitchObservationEpoch()
      if (role === 'commentary' && this.reconcileAutoSwitchMute() && this.snapshotValue) {
        this.notify()
      }
    })
    this.releasePresentable = this.engine.onPresentable(() => {
      if (this.disposed) return
      const roleChanged = this.reconcileEmptySlotMainRole()
      const muteChanged = this.reconcileAutoSwitchMute()
      if ((roleChanged || muteChanged) && this.snapshotValue) this.notify()
    })
    this.releaseCameraCropChanges = subscribeCameraCropChanges(() => {
      if (this.disposed) return
      this.resetAutoSwitchObservation(this.monotonicNow(), 0)
    })
    this.engine.subscribe(() => {
      if (this.pendingAutoDanmaku && !this.suspended && !this.changingSources.has(this.autoDanmakuRole())) this.syncAutoDanmaku()
      const currentMedia = this.engine.getState()
      if (this.isAutoSwitchCommentaryBudgetActive('commentary')) {
        if (currentMedia.commentary.status === 'error') this.ensureRoleErrorRecovery('commentary')
        else this.updateRoleErrorRecoveryStability('commentary')
      } else {
        this.clearRoleErrorRecovery('commentary')
      }
      for (const role of SOURCE_ROLES) {
        if (this.pendingMediaResetReconcile.get(role) === 'awaiting-settle') {
          this.tryReconcileMediaReset(role)
        }
        this.maybeReviveLocalBuffer(role)
      }
      this.reconcileEmptySlotMainRole()
      this.reconcileAutoSwitchMute()
      this.syncRateArbiterLocalNudgeBounds()
      this.refreshMatchCapture()
      this.notify()
    })
    this.releaseBuffer = apiClient.subscribeBuffer((state) => {
      if (state.role !== 'official' && state.role !== 'commentary') return
      const currentDescriptor = this.engine.getState()[state.role].descriptor
      // Discard late buffer events after switching to a local file when no new resolve is in flight,
      // and ignore redundant stopped events when no buffer is tracked for a non-buffer source.
      if (!this.changingSources.has(state.role) && currentDescriptor?.kind === 'file') return
      if ((!currentDescriptor || !currentDescriptor.url.includes('/buffer/'))
        && this.bufferStates[state.role] === null && state.state === 'stopped') return
      const meta = state.stream
      const busyOrChanging = this.qualityBusy[state.role] || this.changingSources.has(state.role)
      if (!busyOrChanging && currentDescriptor?.url.includes('/buffer/')) {
        const pendingTarget = this.pendingCodecFallbackRemount.get(state.role)
        const minGen = maxDefined(currentDescriptor.bufferGeneration, pendingTarget?.targetGen ?? undefined)
        const incomingGen = meta?.bufferGeneration
        const rotatedUrl = Boolean(state.url && state.url.includes('/buffer/') && currentDescriptor.url !== state.url)
        if (incomingGen !== undefined && minGen !== undefined && incomingGen < minGen) {
          return
        }
        if (!rotatedUrl && incomingGen === undefined && pendingTarget && pendingTarget.targetGen !== null) {
          return
        }
      }
      if (state.state !== 'stopped' && state.state !== 'failed'
        && this.isRejectedFallbackIdentity(state.role, state.url, meta?.bufferGeneration, meta?.producerId)) {
        return
      }
      const previousState = this.bufferStates[state.role]
      const previousNotice = previousState?.notice
      const notice = state.notice
      const isNewFallback = notice?.code === 'youtube-adaptive-fallback'
        && (previousNotice?.code !== notice.code
          || previousNotice.fromHeight !== notice.fromHeight
          || previousNotice.toHeight !== notice.toHeight
          || previousNotice.toCodec !== notice.toCodec)
      if (isNewFallback && notice) {
        this.notice('warn', formatYoutubeFallbackNotice(notice))
      }
      this.bufferStates = { ...this.bufferStates, [state.role]: state }
      if (state.role === 'commentary') this.syncDanmakuTimelineCapacity()
      const isActiveLocalBuffer = Boolean(currentDescriptor?.url.includes('/buffer/'))
      const sameBufferUrl = !state.url || !state.url.includes('/buffer/') || currentDescriptor?.url === state.url
      const codecMatches = !meta || (meta.videoCodec === currentDescriptor?.videoCodec && meta.audioCodec === currentDescriptor?.audioCodec)
      const mediaReadyBefore = this.engine.getState()[state.role].status === 'ready' || previousState?.state === 'ready'
      if (state.state === 'reconnecting' || state.state === 'stalled' || state.state === 'failed') {
        this.bufferReloadRequired.add(state.role)
        if (
          state.state !== 'failed'
          && !busyOrChanging
          && isActiveLocalBuffer
          && sameBufferUrl
          && codecMatches
          && !this.pendingCodecFallbackRemount.has(state.role)
          && !isNewFallback
          && mediaReadyBefore
        ) {
          this.bufferReconnectPending.add(state.role)
        }
      } else if (state.state === 'stopped') {
        this.bufferReloadRequired.delete(state.role)
        this.bufferReconnectPending.delete(state.role)
        this.clearReconnectCatchup(state.role)
      }
      if (state.state === 'failed' || state.state === 'stopped') {
        this.pendingCodecFallbackRemount.delete(state.role)
        this.bufferReconnectPending.delete(state.role)
        this.clearReconnectCatchup(state.role)
      }
      if (previousState?.state === 'ready' && (state.state === 'reconnecting' || state.state === 'stalled')) {
        this.recordProxyInstability(state.role)
      }
      if (busyOrChanging) {
        if ((state.url && state.url.includes('/buffer/')) || meta || isNewFallback
          || (state.state === 'ready' && this.pendingCodecFallbackRemount.has(state.role))) {
          const prev = this.deferredBufferEvent[state.role]
          const prevGen = prev?.stream?.bufferGeneration
          const nextGen = meta?.bufferGeneration
          if (prevGen === undefined || nextGen === undefined || nextGen >= prevGen) {
            const mergedUrl = state.url && state.url.includes('/buffer/') ? state.url : prev?.url
            const mergedStream = meta ?? prev?.stream
            this.deferredBufferEvent[state.role] = structuredClone({
              ...state,
              ...(mergedUrl !== undefined ? { url: mergedUrl } : {}),
              ...(mergedStream !== undefined ? { stream: mergedStream } : {}),
            })
            // If a strictly newer buffer generation arrived while an in-flight codec/HEVC picture wait
            // is running on an older generation, abort that wait immediately so it cannot time out
            // and trigger a stale fallback switch over the already-live newer generation.
            const mountedGen = this.engine.getState()[state.role].descriptor?.bufferGeneration
            if (nextGen !== undefined && mountedGen !== undefined && nextGen > mountedGen) {
              this.hevcRecoveryAbort[state.role]?.abort()
              this.youtubeCodecRecoveryAbort[state.role]?.abort()
            }
          }
        }
      } else {
        const outcome = this.applyBufferSyncEvent(state.role, state, isNewFallback)
        if (outcome === 'none') {
          this.maybeReviveLocalBuffer(state.role)
        }
        if (
          (outcome === 'none' || outcome === 'patched')
          && state.state === 'ready'
          && this.bufferReconnectPending.has(state.role)
        ) {
          this.bufferReconnectPending.delete(state.role)
          if (!this.isRoleInCommercialBreak(state.role)) {
            this.armReconnectCatchup(state.role, 'buffer-reconnect')
            void this.maybeCatchupArmedReconnectRole(state.role)
          }
        }
      }
      this.reconcileEmptySlotMainRole()
      this.reconcileAutoSwitchMute()
      this.notify()
    })
    this.autoSync.onPhaseChange(phase => {
      if (phase === 'sampling') this.drift.hold()
      const result = this.autoSync.result
      if (phase === 'failed' && !result?.dryRun && result?.failure?.kind !== 'cancelled') this.drift.clear()
      this.resetPlaybackObservation()
      this.bumpAutoSwitchObservationEpoch()
      if (phase === 'done' && result?.applied && !result.failure && !result.dryRun) {
        this.playbackRecovery = null
        // Background auto-switch realign settles `markAligned` with `expectedCooldownEpoch` in `runAutoSwitchRealign`.
        if (this.activeAutoSwitchRealign === null && this.settingsValue.recognitionMode === 'frame-hash') {
          this.autoSwitch.markAligned({ clearCooldown: true })
        }
      } else if (phase === 'failed' && result && !result.dryRun && result.failure?.kind !== 'cancelled') {
        const liveRecovery = this.computeAlignLiveRecovery(result)
        if (liveRecovery) this.playbackRecovery = liveRecovery
        else if (this.playbackRecovery?.kind === 'align-live-lag') this.playbackRecovery = null
        else this.refreshRecoveryBehindSeconds(false)
      }
      if ((phase === 'done' || phase === 'failed') && result?.plan && result.appliedRewind && result.failure?.kind !== 'cancelled') {
        this.planValue = result.plan
        this.requestedOffset = result.failure?.kind === 'buffer-limit'
          ? (result.failure.targetOffsetSeconds ?? result.estimate?.totalOffsetSeconds ?? offsetFromRewind(this.applied))
          : offsetFromRewind(this.applied)
      }
      this.notify()
    })
    this.snapshotValue = this.buildSnapshot()
    this.applyAudioSettings()
    this.releaseFeatures = apiClient.subscribeFeatures(event => {
      if (this.disposed) return
      if (event.topic === 'danmaku-preferences' && event.data && typeof event.data === 'object') {
        this.configureDanmakuProcessing((event.data as { preferences?: unknown }).preferences)
      } else if (event.topic === 'pip' && event.data && typeof event.data === 'object') {
        this.handleLivePipPush(event.data as Record<string, unknown>)
      } else if (event.topic === 'huya-account' && event.data && typeof event.data === 'object') {
        const epoch = (event.data as { accountEpoch?: unknown }).accountEpoch
        if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 1) {
          this.advanceHuyaAccountEpoch(epoch)
        }
      } else if (event.topic === 'douyu-delivery' && event.data && typeof event.data === 'object') {
        this.ingestDouyuDelivery(event.data)
      } else if (event.topic === 'douyu-cooldown' && event.data && typeof event.data === 'object') {
        this.ingestDouyuCooldown(event.data)
      }
    })
    this.releaseLoginEvents = subscribeLoginStateChanged(({ platforms, action }) => {
      if (this.disposed) return
      if (!platforms || platforms.includes('huya')) {
        this.huyaExplicitResetId++
        if (action === 'logout') {
          this.huyaAccountSessionId++
          this.huyaIdentityUid = null
          this.droppedHuyaCandidates.clear()
          this.clearHuyaRoomNotice()
          this.clearInFlightSend('huya')
          for (const pending of [...this.pendingHuyaSends.values()]) {
            if (pending.status === 'accepted') this.finalizeHuyaOptimisticSend(pending.localId)
            else this.retractHuyaOptimisticSend(pending.localId)
          }
        }
      }
      if (!platforms || platforms.includes('douyu')) {
        if (action === 'logout' || action === 'account') this.invalidateDouyuAccountSession()
      }
      if (!platforms || platforms.includes('bilibili')) {
        if (action === 'logout' || action === 'account' || action === 'login') this.invalidateBilibiliAccountSession()
      }
      if (!platforms || platforms.includes('douyin')) {
        this.clearDouyinSelfHistory()
      }
    })
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onDouyinLoginChanged = (): void => {
        if (!this.disposed) this.clearDouyinSelfHistory()
      }
      window.addEventListener(DOUYIN_LOGIN_CHANGED_EVENT, onDouyinLoginChanged)
      this.releaseDouyinLoginEvent = () => {
        window.removeEventListener(DOUYIN_LOGIN_CHANGED_EVENT, onDouyinLoginChanged)
      }
    }
    if (!this.storage && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onStorage = (event: StorageEvent): void => {
        if (this.disposed || (event.key !== SETTINGS_KEY && event.key !== null)) return
        const next = loadSettings()
        if (JSON.stringify(next) === JSON.stringify(this.settingsValue)) return
        this.applySyncedSettings(next)
        this.notify()
      }
      window.addEventListener('storage', onStorage)
      this.releaseStorageSync = () => {
        window.removeEventListener('storage', onStorage)
      }
    }
    this.startPlaybackObservation()
  }

  get snapshot(): SessionSnapshot {
    return this.snapshotValue
  }

  get settings(): AppSettings {
    return this.settingsValue
  }

  get pipAudioOwner(): 'main' | 'pip' | 'pending' {
    return this.pipAudioOwnerValue
  }

  get quickSwitchToken(): number | null {
    return this.activeQuickSwitchToken
  }

  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Rebuild the snapshot and tell React, at most once per microtask.
   *
   * Media events (`progress`, `timeupdate`) fire several times a second per source; a
   * synchronous notify per event would re-render the whole tree that often.
   */
  private notify(): void {
    if (this.disposed || this.notifyQueued) return
    this.notifyQueued = true
    queueMicrotask(() => {
      this.notifyQueued = false
      if (this.disposed) return
      this.snapshotValue = this.buildSnapshot()
      for (const listener of this.listeners) listener(this.snapshotValue)
    })
  }

  /** Force a synchronous rebuild. Used by tests and by imperative flows that must read back. */
  flush(): SessionSnapshot {
    this.snapshotValue = this.buildSnapshot()
    for (const listener of this.listeners) listener(this.snapshotValue)
    return this.snapshotValue
  }

  private buildSnapshot(): SessionSnapshot {
    const stats = this.timeline.stats()
    const media = this.engine.getState()
    for (const role of SOURCE_ROLES) {
      const descriptor = this.sourceDescriptor(role)
      if (descriptor !== media[role].descriptor) media[role] = { ...media[role], descriptor }
    }
    const liveTailSealFor = (role: SourceRole): { tail: number; elapsedSeconds: number } | null => {
      const state = media[role]
      if (state.status !== 'ready' || state.timebase?.kind !== 'live') return null
      const elapsedSeconds = this.sealElapsedSeconds(role, state.bufferedEnd, state.timebase.seekableEnd)
      const sealed = this.liveSealAt[role]
      if (elapsedSeconds === null || !sealed) return null
      return { tail: sealed.tail, elapsedSeconds }
    }
    return {
      media,
      settings: this.settingsValue,
      transientMuted: { ...this.transientMuted },
      autoSwitchMutedOfficial: this.isAutoSwitchMuteEffective(),
      danmakuPreferences: { ...this.danmakuPreferences },
      pipPresentationReduced: this.pipPresentationReduced,
      pipAudioOwner: this.pipAudioOwnerValue,
      appliedRewind: { ...this.applied },
      offsetSeconds: offsetFromRewind(this.applied),
      requestedOffsetSeconds: this.requestedOffset,
      offsetLimits: this.manualOffsetLimits(),
      autoAlignLimits: this.autoAlignLimits(),
      lastPlan: this.planValue,
      autoSync: {
        ready: SOURCE_ROLES.every(role => this.isSyncReady(role)),
        phase: this.autoSync.phase,
        nudging: this.autoSync.isRateNudging,
        holdingRole: this.autoSync.holdingRole,
        authorized: this.autoSync.autoApplyAuthorized,
        tracking: this.drift.locked && this.settingsValue.autoSyncEnabled && this.autoSync.autoApplyAuthorized,
        lastResult: this.autoSync.result === this.previousSourceResult ? null : this.autoSync.result,
        nextRunInSeconds:
          this.schedulerDeadline === null
            ? null
            : Math.max(0, Math.round((this.schedulerDeadline - this.now()) / 1000)),
      },
      mainRole: this.mainRoleValue,
      mainRoleOwner: this.mainRoleOwnerValue,
      autoSwitchedToCommentary: this.autoSwitch.autoSwitched,
      playing: this.playingValue,
      manualNudging: this.manualNudge !== null && (this.manualNudge.mode === 'nudging' || this.manualNudge.residualPending),
      liveDriftCatchingUp: this.rateArbiter.isLiveDriftActive(),
      liveTailSeal: {
        official: liveTailSealFor('official'),
        commentary: liveTailSealFor('commentary'),
      },
      liveSyncingForAlign: this.syncingLiveForAlign,
      danmaku: { ...this.danmakuState, pending: stats.pending, dropped: stats.expired, roomGeneration: this.danmakuGeneration },
      profiles: { official: null, commentary: null },
      notices: this.noticeList,
      buffers: { ...this.bufferStates },
      qualityBusy: { ...this.qualityBusy },
      playbackRecovery: this.playbackRecovery,
      huyaFallbackPrompt: this.huyaFallbackPromptValue,
      playbackDiagnostics: { official: this.diagnostics.summary('official'), commentary: this.diagnostics.summary('commentary') },
      peerWait: this.peerWaitHold
        ? {
          remainingSeconds: Math.max(0, (this.peerWaitHold.endsAt - this.now()) / 1000),
          totalSeconds: this.peerWaitHold.totalSeconds,
        }
        : null,
    }
  }

  notice(kind: Notice['kind'], text: string, detail?: unknown): number {
    const entry: Notice = { id: ++this.noticeSeq, kind, text, at: this.now(),
      ...(kind !== 'info' && detail != null ? { detail: errorDetails(detail) } : {}) }
    // Newest first, oldest dropped: the notice strip shows a few lines, not a log.
    this.noticeList = [entry, ...this.noticeList].slice(0, MAX_NOTICES)
    this.notify()
    return entry.id
  }

  dismissNotice(id: number): void {
    this.noticeList = this.noticeList.filter((notice) => notice.id !== id)
    this.notify()
  }

  setPeerSyncActive(active: boolean): void {
    if (this.peerSyncActive === active) return
    this.peerSyncActive = active
    if (active) {
      if (this.activeSyncHold) {
        this.abortActiveSyncHold(true, 'cancelled')
        this.autoSync.interrupt(true)
      }
      this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    } else {
      this.setPeerAudioActive(false)
      this.cancelPeerSyncWait(false)
      this.rateArbiter.clearPeerGroupRate()
      this.syncPeerRateSuppression()
    }
    this.refreshMatchCapture()
    this.notify()
  }

  setPeerAudioActive(active: boolean): void {
    if (this.peerAudioActive === active) return
    this.peerAudioActive = active
    if (!active) {
      for (const job of this.peerAudioJobs.values()) job.abort()
      for (const role of SOURCE_ROLES) this.wakePeerAudio(role)
    }
    this.refreshMatchCapture()
  }

  private wakePeerAudio(role: SourceRole): void {
    for (const notify of this.peerAudioWaiters[role]) notify()
  }

  private waitForPeerAudioRange(
    role: SourceRole,
    seconds: number,
    signal: AbortSignal,
    version: number,
    generation: number,
  ): Promise<{ first: number; end: number } | null> {
    const readRange = () => this.sourceAudio[role].range(this.engine.element(role).currentTime, Math.min(65, seconds))
    const initial = readRange()
    if (initial && initial.end - initial.first >= 4 * AUDIO_RATE) return Promise.resolve(initial)
    if (signal.aborted || this.engine.sourceAudioStatus(role) === 'unavailable') return Promise.resolve(null)
    return new Promise(resolve => {
      const waiters = this.peerAudioWaiters[role]
      let timer: ReturnType<typeof setTimeout>
      const finish = (value: { first: number; end: number } | null) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        waiters.delete(check)
        resolve(value)
      }
      const check = () => {
        if (signal.aborted || !this.peerSyncActive || !this.peerAudioActive || this.changingSources.has(role)
          || this.peerReferenceRole() !== role || this.sourceRevision(role) !== generation
          || this.sourceAudio[role].version !== version || this.engine.sourceAudioStatus(role) === 'unavailable') {
          finish(null)
          return
        }
        const range = readRange()
        if (range && range.end - range.first >= 4 * AUDIO_RATE) finish(range)
      }
      const onAbort = () => finish(null)
      timer = setTimeout(() => {
        const range = !signal.aborted && this.sourceRevision(role) === generation
          && this.sourceAudio[role].version === version ? readRange() : null
        finish(range && range.end - range.first >= 4 * AUDIO_RATE ? range : null)
      }, 2000)
      waiters.add(check)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  peerAudioUnavailable(): boolean {
    const role = this.peerReferenceRole()
    return role !== null && (this.engine.getState()[role].descriptor?.kind !== 'hls'
      || this.engine.sourceAudioStatus(role) === 'unavailable')
  }

  async exportPeerAudioFingerprint(maxSeconds: number): Promise<string | null> {
    const result = await this.runPeerAudioJob(maxSeconds)
    return typeof result === 'string' ? result : null
  }

  async matchPeerAudioFingerprint(payload: string): Promise<{ a: number; b: number }[] | null> {
    const result = await this.runPeerAudioJob(65, payload)
    return Array.isArray(result) ? result : null
  }

  private async runPeerAudioJob(seconds: number, payload?: string): Promise<PeerAudioResult> {
    const role = this.peerReferenceRole()
    const kind = payload === undefined ? 'encode' : 'match'
    if (!this.peerSyncActive || !this.peerAudioActive || !role || this.changingSources.has(role)
      || !this.sourceAudioSubscriptions.has(role) || this.peerAudioJobs.has(kind)) return null
    const history = this.sourceAudio[role], version = history.version, generation = this.sourceRevision(role)
    let range = history.range(this.engine.element(role).currentTime, Math.min(65, seconds))
    const controller = new AbortController()
    this.peerAudioJobs.set(kind, controller)
    try {
      if (!range || range.end - range.first < 4 * AUDIO_RATE) {
        range = await this.waitForPeerAudioRange(role, seconds, controller.signal, version, generation)
        if (!range || range.end - range.first < 4 * AUDIO_RATE || controller.signal.aborted) return null
      }
      const samples = history.copy(range.first, range.end)
      const job: PeerAudioJob = { start: range.first / AUDIO_RATE, samples, payload }
      const result = await new Promise<PeerAudioResult>(resolve => {
        const worker = new Worker(new URL('../sync/peerAudio.worker.ts', import.meta.url), { type: 'module', name: 'peer-audio-matching' })
        const timer = setTimeout(() => finish(null), 5000)
        const finish = (value: PeerAudioResult) => {
          clearTimeout(timer)
          worker.terminate()
          resolve(value)
        }
        worker.onmessage = (event: MessageEvent<PeerAudioResult>) => finish(event.data)
        worker.onerror = () => finish(null)
        controller.signal.onabort = () => finish(null)
        try { worker.postMessage(job, [samples.buffer]) } catch { finish(null) }
      })
      return !controller.signal.aborted && history.version === version && generation === this.sourceRevision(role)
        && !this.changingSources.has(role) && this.peerReferenceRole() === role ? result : null
    } catch {
      return null
    } finally {
      this.peerAudioJobs.delete(kind)
    }
  }

  setPeerFollowRate(rate: number): void {
    if (this.disposed) return
    if (Math.abs(rate - 1) >= 1e-4) {
      this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    }
    if (this.localNudgeOwner !== null) {
      this.syncRateArbiterLocalNudgeBounds()
    }
    this.rateArbiter.setPeerGroupRate(rate)
    this.syncPeerRateSuppression()
  }

  clearPeerFollowRate(): void {
    this.rateArbiter.clearPeerGroupRate()
    this.syncPeerRateSuppression()
  }

  /** Track whether LAN DLNA / browser casting is currently active so background anti-drift yields cleanly. */
  setCastActive(active: boolean): void {
    if (this.disposed || this.castActive === active) return
    this.castActive = active
    this.syncRateArbiterLocalNudgeBounds()
    if (active) {
      if (this.activeSyncHold) {
        this.abortActiveSyncHold(true, 'cancelled')
        this.autoSync.interrupt(true)
      }
      this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, true)
    }
  }

  subscribeManualIntervention(listener: (reason: string) => void): () => void {
    this.manualInterventionListeners.add(listener)
    return () => this.manualInterventionListeners.delete(listener)
  }

  private emitManualIntervention(reason: string): void {
    for (const listener of this.manualInterventionListeners) {
      try { listener(reason) } catch { /* observer error cannot affect playback */ }
    }
  }

  /**
   * Fixed reference role for peer synchronization: always prefers official over commentary,
   * never following `mainRole` so swapping picture slots does not invalidate room mappings.
   */
  peerReferenceRole(): SourceRole | null {
    const media = this.engine.getState()
    if (media.official.status === 'ready' && this.engine.snapshot('official')?.ready) return 'official'
    if (media.commentary.status === 'ready' && this.engine.snapshot('commentary')?.ready) return 'commentary'
    return null
  }

  private roleSeekBounds(role: SourceRole, snap: NonNullable<ReturnType<MediaEngine['snapshot']>>): { start: number; end: number } {
    const range = seekableRange(snap.timebase)
    if (snap.timebase.kind !== 'live') return range
    const end = clampLiveUserSeek(snap.timebase.seekableEnd, snap.timebase, this.liveTargetOptions(role, snap.currentTime)).target
    return { start: range.start, end }
  }

  /**
   * Safe forward/backward bounds for peer sync.
   * For live streams, aligns the forward ceiling with `roleLiveTarget` (the same live edge
   * used by the host's live sync) while clamping to `roleSeekBounds` and never moving backwards
   * behind the current playhead.
   */
  private peerRoleSeekBounds(role: SourceRole, snap: NonNullable<ReturnType<MediaEngine['snapshot']>>): { start: number; end: number } {
    const base = this.roleSeekBounds(role, snap)
    if (snap.timebase.kind !== 'live') return base
    const liveTarget = this.roleLiveTarget(role)
    const liveSafeCeiling = liveTarget !== null && Number.isFinite(liveTarget)
      ? Math.min(base.end, liveTarget)
      : Math.min(base.end, snap.timebase.seekableEnd - LIVE_SYNC_MARGIN_SECONDS)
    // Never move the safe end backwards behind the current playhead.
    const safeEnd = Math.max(snap.currentTime, liveSafeCeiling)
    return { start: base.start, end: safeEnd }
  }

  /**
   * Snapshot of the fixed peer reference stream plus safe group buffer margins.
   * `mediaTimelineEpoch` deliberately excludes `observationRevision` so seeks do not invalidate mappings.
   */
  peerPlaybackReading(): PeerPlaybackReading | null {
    const refRole = this.peerReferenceRole()
    if (!refRole || this.changingSources.has(refRole) || this.qualityBusy[refRole]) return null
    const refSnap = this.engine.snapshot(refRole)
    if (!refSnap?.ready || !Number.isFinite(refSnap.currentTime)) return null
    const { generation: attachmentGeneration, discontinuities, continuityRevision, seekRevision } = this.engine.playbackRevisions(refRole)
    const sourceGeneration = this.sourceGeneration[refRole]
    const video = this.engine.element(refRole)
    const media = this.engine.getState()
    const bothReady = media.official.status === 'ready' && media.commentary.status === 'ready'
      && Boolean(this.engine.snapshot('official')?.ready) && Boolean(this.engine.snapshot('commentary')?.ready)
    let backMarginSec: number
    let forwardMarginSec: number
    if (bothReady) {
      const snapO = this.engine.snapshot('official')!
      const snapC = this.engine.snapshot('commentary')!
      const rangeO = this.peerRoleSeekBounds('official', snapO)
      const rangeC = this.peerRoleSeekBounds('commentary', snapC)
      backMarginSec = Math.min(Math.max(0, snapO.currentTime - rangeO.start), Math.max(0, snapC.currentTime - rangeC.start))
      forwardMarginSec = Math.min(Math.max(0, rangeO.end - snapO.currentTime), Math.max(0, rangeC.end - snapC.currentTime))
    } else {
      const range = this.peerRoleSeekBounds(refRole, refSnap)
      backMarginSec = Math.max(0, refSnap.currentTime - range.start)
      forwardMarginSec = Math.max(0, range.end - refSnap.currentTime)
    }
    const playing = !video.paused && !video.seeking && !video.ended && video.readyState >= 3
    const rate = Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1
    return {
      role: refRole,
      sourceGeneration,
      attachmentGeneration,
      seekRevision,
      mediaTimelineEpoch: `${refRole}:${sourceGeneration}:${attachmentGeneration}:${discontinuities}:${continuityRevision}`,
      mediaTime: refSnap.currentTime,
      rate,
      playing,
      backMarginSec,
      forwardMarginSec,
    }
  }

  isPeerFingerprintCaptureActive(): boolean {
    const refRole = this.peerReferenceRole()
    return Boolean(refRole && this.frameSampler?.isCapturing(refRole))
  }

  exportPeerFingerprints(maxSeconds = 60, timeoutMs?: number): Promise<HashFrame[]> {
    const refRole = this.peerReferenceRole()
    if (!refRole || !this.frameSampler) return Promise.resolve([])
    return this.frameSampler.exportPeerWindow(refRole, maxSeconds, timeoutMs)
  }

  matchPeerFingerprints(remoteFrames: HashFrame[]): Promise<{ match: HashMatch; localSpan: number } | null> {
    const refRole = this.peerReferenceRole()
    if (!refRole || !this.frameSampler) return Promise.resolve(null)
    return this.frameSampler.matchPeerFrames(refRole, remoteFrames)
  }

  private refreshMatchCapture(): void {
    const media = this.engine.getState()
    const available = !this.disposed && !this.suspended && typeof Worker !== 'undefined'
    const dualReady = SOURCE_ROLES.every(role => media[role].status === 'ready')
    const audioMode = this.settingsValue.recognitionMode === 'audio'
    const localHls = audioMode && dualReady && SOURCE_ROLES.every(role => media[role].descriptor?.kind === 'hls')
    const peerRef = this.peerSyncActive ? this.peerReferenceRole() : null
    for (const role of SOURCE_ROLES) {
      const needed = available && !this.changingSources.has(role) && media[role].descriptor?.kind === 'hls'
        && (localHls || (this.peerAudioActive && role === peerRef))
      const release = this.sourceAudioSubscriptions.get(role)
      if (needed && !release) {
        // Subscription can synchronously replay decoder state and notify the engine.
        this.sourceAudioSubscriptions.set(role, () => {})
        this.sourceAudioSubscriptions.set(role, this.engine.subscribeSourceAudio(role, block => {
          if (block) {
            this.sourceAudio[role].append(block)
          } else {
            this.sourceAudio[role].clear()
            if (this.audioSampler?.usesSourceClock) this.drift.clear()
          }
          this.wakePeerAudio(role)
        }))
      } else if (!needed && release) {
        this.sourceAudioSubscriptions.delete(role)
        release()
        this.sourceAudio[role].clear()
      }
    }
    if (available && dualReady && !this.changingSources.size && audioMode) {
      const useSource = localHls && SOURCE_ROLES.every(role => this.engine.sourceAudioStatus(role) !== 'unavailable')
      if (this.audioSampler && useSource !== this.audioSampler.usesSourceClock) {
        this.audioSampler.dispose()
        this.audioSampler = null
        this.drift.clear()
      }
      if (!this.audioSampler) {
        this.frameStatus = '正在积累两路声音'
        this.audioSampler = new AudioSampler({
          source: useSource ? this.sourceAudio : undefined,
          video: role => this.engine.element(role),
          revision: role => {
            const state = this.engine.playbackRevisions(role)
            return `${this.sourceGeneration[role]}:${state.generation}:${state.mediaResetRevision}:${state.observationRevision}:${state.discontinuities}:${state.continuityRevision}`
          },
          paused: () => this.pipPresentationReduced || SOURCE_ROLES.some(role => {
            if (this.changingSources.has(role) || this.qualityBusy[role] || this.isRoleInCommercialBreak(role)) return true
            const descriptor = this.engine.getState()[role].descriptor
            if (!descriptor?.url.includes('/buffer/')) return false
            const buffer = this.bufferStates[role]
            return buffer !== null && buffer.state !== 'ready'
          }),
          maxOffsetSeconds: () => this.autoAlignLimits(),
          onStatus: status => { this.frameStatus = status; this.notify() },
        })
      }
    } else if (this.audioSampler) {
      this.audioSampler.dispose()
      this.audioSampler = null
      if (audioMode) this.frameStatus = ''
    }

    const localFrames = !audioMode && dualReady
    const peerFrames = this.peerSyncActive && !this.peerAudioActive && peerRef !== null
    if (!available || (!localFrames && !peerFrames)) {
      this.frameSampler?.dispose()
      this.frameSampler = null
      return
    }
    // A peer room can still need the reference role's video history during local audio matching.
    if (this.frameSampler || (!localFrames && !this.peerReferenceRole())) return
    this.frameSampler = new FrameHashSampler({
      video: role => this.engine.element(role),
      revision: role => {
        const {
          observationRevision,
          generation,
          mediaResetRevision,
          discontinuities,
          continuityRevision,
          seekRevision,
          nativeSeekRevision,
          readinessDropRevision,
        } = this.engine.playbackRevisions(role)
        return {
          sourceGeneration: this.sourceGeneration[role],
          attachmentGeneration: generation,
          mediaResetRevision,
          observationRevision,
          continuity: `${generation}:${discontinuities}:${continuityRevision}`,
          seekRevision,
          nativeSeekRevision,
          readinessDropRevision,
        }
      },
      activeRoles: () => {
        const current = this.engine.getState()
        if (this.settingsValue.recognitionMode === 'frame-hash' && SOURCE_ROLES.every(role => current[role].status === 'ready')) return SOURCE_ROLES
        if (!this.peerSyncActive || this.peerAudioActive) return []
        const ref = this.peerReferenceRole()
        return ref ? [ref] : []
      },
      config: () => ({
        regions: this.settingsValue.frameHashRegions,
        masks: this.settingsValue.frameHashMasks,
        commentaryCameraCrop: this.settingsValue.autoSwitchCommentary ? this.readActiveCommentaryCameraCrop() : null,
        sceneSensitivity: resolveAutoSwitchSensitivity(this.settingsValue.autoSwitchSensitivity).visual,
        maxOffsetSeconds: this.autoAlignLimits(),
      }),
      monotonicNow: this.monotonicNow,
      paused: (role, measuring) => {
        if (this.pipPresentationReduced) return true
        const rolePaused = (candidate: SourceRole): boolean => {
          if (this.changingSources.has(candidate) || this.qualityBusy[candidate] || this.isRoleInCommercialBreak(candidate)) return true
          const descriptor = this.engine.getState()[candidate].descriptor
          if (!descriptor?.url.includes('/buffer/')) return false
          const buffer = this.bufferStates[candidate]
          return buffer !== null && buffer.state !== 'ready'
        }
        if (this.peerSyncActive && !measuring) return rolePaused(role)
        return SOURCE_ROLES.some(rolePaused)
      },
      onStatus: status => {
        if (this.settingsValue.recognitionMode === 'frame-hash') { this.frameStatus = status; this.notify() }
      },
    })
  }

  profileFor(_role: SourceRole): ActiveProfile | null {
    return null
  }

  private isRoleInCommercialBreak(role: SourceRole): boolean {
    const state = this.engine.getState()[role]
    const buffer = this.bufferStates[role]
    if (state.descriptor?.platform !== 'twitch' || !buffer?.commercialBreak) return false
    if (buffer.commercialBreak.live) return true
    return isCommercialBreakActive({
      platform: state.descriptor.platform,
      status: state.status,
      commercialBreak: buffer.commercialBreak,
      bufferSeconds: buffer.seconds,
      currentTime: state.currentTime,
      timebase: state.timebase,
    })
  }

  private maybeReviveLocalBuffer(role: SourceRole): void {
    if (this.disposed || this.changingSources.has(role) || this.qualityBusy[role] || this.revivingBuffer.has(role)) return
    const mediaState = this.engine.getState()[role]
    const buffer = this.bufferStates[role]
    const descriptor = this.sourceDescriptor(role)
    if (!descriptor?.url.includes('/buffer/') || mediaState.status !== 'error' || buffer?.state !== 'ready') return
    // Let hls.js attempt its lightweight in-place recovery first unless the local backend buffer itself faulted.
    if (mediaState.error?.recovering && !this.bufferReloadRequired.has(role)) return
    if (this.now() - this.lastBufferRevivalAt[role] < BUFFER_REVIVAL_COOLDOWN_MS) return
    if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role)) return
    void this.reviveLocalBuffer(role, descriptor)
  }

  private hasNewerPendingIdentity(
    role: SourceRole,
    currentGen?: number,
    currentUrl?: string,
    currentProducerId?: number,
  ): boolean {
    const pending = this.pendingCodecFallbackRemount.get(role)
    if (pending) {
      const pendingProducerId = pending.meta?.producerId
      const sameProducer = pendingProducerId !== undefined && currentProducerId !== undefined && pendingProducerId === currentProducerId
      if (!sameProducer) {
        if (pending.targetGen === null) return true
        if (currentGen === undefined || pending.targetGen > currentGen) return true
      }
    }
    const deferred = this.deferredBufferEvent[role]
    if (!deferred) return false
    const deferredProducerId = deferred.stream?.producerId
    if (deferredProducerId !== undefined && currentProducerId !== undefined && deferredProducerId === currentProducerId) {
      // Internal reconnect / rotation of the SAME producer is not a newer external operation.
      return false
    }
    const deferredGen = deferred.stream?.bufferGeneration
    if (deferredGen !== undefined && currentGen !== undefined && deferredGen > currentGen) return true
    if (deferred.url && deferred.url.includes('/buffer/') && currentUrl && deferred.url !== currentUrl) {
      if (deferredGen === undefined || currentGen === undefined || deferredGen >= currentGen) return true
    }
    return false
  }

  private recordPendingCodecFallbackRemount(
    role: SourceRole,
    incomingGen: number | undefined,
    meta?: BufferStreamMetadata,
  ): boolean {
    const existing = this.pendingCodecFallbackRemount.get(role)
    const nextGen = incomingGen ?? null
    if (existing && existing.targetGen !== null) {
      if (nextGen === null || nextGen < existing.targetGen) return false
      if (nextGen === existing.targetGen) {
        this.pendingCodecFallbackRemount.set(role, {
          targetGen: existing.targetGen,
          meta: meta ? structuredClone(meta) : existing.meta,
        })
        this.cancelYoutubeCodecRecovery(role)
        return true
      }
      this.pendingCodecFallbackRemount.set(role, {
        targetGen: nextGen,
        ...(meta ? { meta: structuredClone(meta) } : {}),
      })
      this.cancelYoutubeCodecRecovery(role)
      this.cancelHevcRecovery(role)
      return true
    }
    this.pendingCodecFallbackRemount.set(role, {
      targetGen: nextGen,
      meta: meta ? structuredClone(meta) : existing?.meta,
    })
    this.cancelYoutubeCodecRecovery(role)
    const mountedGen = this.engine.getState()[role].descriptor?.bufferGeneration
    if (nextGen !== null && mountedGen !== undefined && nextGen > mountedGen) {
      this.cancelHevcRecovery(role)
    }
    return true
  }

  private async reviveLocalBuffer(
    role: SourceRole,
    descriptor: MediaDescriptor,
    prevIdentity?: Pick<MediaDescriptor, 'url' | 'videoCodec' | 'audioCodec' | 'bufferGeneration'>,
  ): Promise<void> {
    if (this.revivingBuffer.has(role) || this.disposed) return
    const prev = prevIdentity ?? this.engine.getState()[role].descriptor
    const identityChanged = Boolean(
      prev && (
        prev.url !== descriptor.url
        || prev.videoCodec !== descriptor.videoCodec
        || prev.audioCodec !== descriptor.audioCodec
        || (descriptor.bufferGeneration !== undefined && prev.bufferGeneration !== undefined && descriptor.bufferGeneration !== prev.bufferGeneration)
      ),
    )
    if (identityChanged) {
      // Cross-generation URL/codec rotation supersedes any in-flight picture wait on the old stream.
      this.cancelHevcRecovery(role)
      this.cancelYoutubeCodecRecovery(role)
      ++this.qualityOp[role]
    }
    const pending = this.pendingCodecFallbackRemount.get(role)
    if (pending && (pending.targetGen === null
      || (descriptor.bufferGeneration !== undefined && descriptor.bufferGeneration >= pending.targetGen))) {
      this.pendingCodecFallbackRemount.delete(role)
    }
    const generation = this.sourceGeneration[role]
    const intent = this.playbackIntentRevision
    const shouldPlayBefore = this.playingValue
    this.revivingBuffer.add(role)
    if (this.reconcileAutoSwitchMute()) this.notify()
    this.bufferReloadRequired.delete(role)
    this.bufferReconnectPending.delete(role)
    this.pendingMediaResetReconcile.delete(role)
    this.clearReconnectCatchup(role)
    this.abortReconnectCatchupWait()
    this.pauseLagBaseline[role] = null
    this.lastBufferRevivalAt[role] = this.now()
    this.resetLiveDriftRole(role)
    this.invalidateOffsetRequests()
    ++this.manualOffsetRevision
    ++this.autoRequestRevision
    this.autoSync.cancel(false)
    // Buffer revival is transient transport recovery: clear scene observation only, never auto-switch return ownership.
    this.resetAutoSwitchObservation(this.monotonicNow())
    this.rateArbiter.resetRole(role)
    if (!this.manualNudge && !this.autoSync.isActive) this.localNudgeOwner = null
    try {
      await this.engine.load(role, descriptor)
      if (this.disposed || generation !== this.sourceGeneration[role]) return
      // Reloading the local buffer returns this role to its live edge, so clear its prior rewind.
      this.applied = { ...this.applied, [role]: 0 }
      this.intentionalExtraLag[role] = 0
      this.pauseLagBaseline[role] = null
      this.lastObservedDiscontinuities[role] = this.engine.playbackSample(role).discontinuities
      this.requestedOffset = offsetFromRewind(this.applied)
      this.liveSealAt[role] = null
      this.resetAutoSwitchObservation(this.monotonicNow())
      this.applyAudioSettings()
      const shouldPlay = intent === this.playbackIntentRevision ? shouldPlayBefore : this.playingValue
      if (shouldPlay && this.engine.getState()[role].status !== 'error') {
        await this.engine.element(role).play().catch(() => {})
        if (!this.disposed && generation === this.sourceGeneration[role]
          && this.playbackIntentRevision !== intent && !this.playingValue) {
          try { this.engine.element(role).pause() } catch { /* ignore */ }
        }
      }
      this.notify()
    } finally {
      this.revivingBuffer.delete(role)
      const flushedOutcome = this.flushDeferredBufferEvent(role)
      const flushedRemount = flushedOutcome === 'revived'
      if (!flushedRemount
        && !this.disposed
        && generation === this.sourceGeneration[role]
        && !this.qualityBusy[role]
        && !this.changingSources.has(role)
        && !this.hasNewerPendingIdentity(role, descriptor.bufferGeneration, descriptor.url)) {
        const mounted = this.engine.getState()[role].descriptor
        if (mounted
          && mounted.platform === 'youtube'
          && mounted.url.includes('/buffer/')
          && isYoutubeLowBitrateCodec(mounted.videoCodec)
          && mounted.url === descriptor.url
          && mounted.bufferGeneration === descriptor.bufferGeneration) {
          const immediateFailure = this.engine.getState()[role].status === 'error'
          void this.verifyYoutubeCodec(role, generation, this.qualityOp[role], mounted, { immediateFailure })
        } else if (mounted && (!isYoutubeLowBitrateCodec(mounted.videoCodec) || mounted.platform !== 'youtube')) {
          this.youtubeCodecRecovery[role] = null
        }
      }
      const roleChanged = this.reconcileEmptySlotMainRole()
      const muteChanged = this.reconcileAutoSwitchMute()
      if (roleChanged || muteChanged) this.notify()
    }
  }

  private applyBufferSyncEvent(
    role: SourceRole,
    state: BufferState,
    isNewFallback = false,
  ): 'deferred' | 'stale' | 'revived' | 'patched' | 'pending' | 'none' {
    if (this.revivingBuffer.has(role)) {
      if ((state.url && state.url.includes('/buffer/')) || state.stream || isNewFallback
        || (state.state === 'ready' && this.pendingCodecFallbackRemount.has(role))) {
        const prev = this.deferredBufferEvent[role]
        const prevGen = prev?.stream?.bufferGeneration
        const nextGen = state.stream?.bufferGeneration
        if (prevGen !== undefined && nextGen !== undefined && nextGen < prevGen) {
          return 'stale'
        }
        const mergedUrl = state.url && state.url.includes('/buffer/') ? state.url : prev?.url
        const mergedStream = state.stream ?? prev?.stream
        this.deferredBufferEvent[role] = structuredClone({
          ...state,
          ...(mergedUrl !== undefined ? { url: mergedUrl } : {}),
          ...(mergedStream !== undefined ? { stream: mergedStream } : {}),
        })
        const mountedGen = this.engine.getState()[role].descriptor?.bufferGeneration
        if (nextGen !== undefined && mountedGen !== undefined && nextGen > mountedGen) {
          this.hevcRecoveryAbort[role]?.abort()
          this.youtubeCodecRecoveryAbort[role]?.abort()
        }
      }
      return 'deferred'
    }
    const currentDesc = this.engine.getState()[role].descriptor
    if (!currentDesc || !currentDesc.url.includes('/buffer/')) return 'none'
    const meta = state.stream
    const incomingGen = meta?.bufferGeneration
    if (this.isRejectedFallbackIdentity(role, state.url, incomingGen, meta?.producerId)) {
      return 'stale'
    }
    const pending = this.pendingCodecFallbackRemount.get(role)
    const effectiveMinGen = maxDefined(currentDesc.bufferGeneration, pending?.targetGen ?? undefined)
    const rotatedBufferUrl = Boolean(state.url && state.url.includes('/buffer/') && currentDesc.url !== state.url)
    // Reject stale generations below the mounted descriptor or pending remount target, as well as
    // unknown generations on non-rotated same-URL events while a known pending target exists.
    if (incomingGen !== undefined && effectiveMinGen !== undefined && incomingGen < effectiveMinGen) {
      return 'stale'
    }
    if (!rotatedBufferUrl && incomingGen === undefined && pending && pending.targetGen !== null) {
      return 'stale'
    }
    const prevIdentity = {
      url: currentDesc.url,
      videoCodec: currentDesc.videoCodec,
      audioCodec: currentDesc.audioCodec,
      bufferGeneration: currentDesc.bufferGeneration,
    }
    if (rotatedBufferUrl && state.url) {
      if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role)) return 'pending'
      const effectiveMeta = meta ?? pending?.meta
      const nextDesc = mergeBufferStreamMeta({ ...currentDesc, url: state.url }, effectiveMeta)
      void this.reviveLocalBuffer(role, nextDesc, prevIdentity)
      return 'revived'
    }
    const codecChanged = Boolean(meta && (
      meta.videoCodec !== currentDesc.videoCodec
      || meta.audioCodec !== currentDesc.audioCodec
      || Boolean(meta.lowLatency) !== Boolean(currentDesc.lowLatency)
    ))
    if (codecChanged || (isNewFallback && currentDesc.kind === 'hls')) {
      if (!this.recordPendingCodecFallbackRemount(role, incomingGen, meta)) {
        return 'stale'
      }
      const updatedPending = this.pendingCodecFallbackRemount.get(role)
      const canRemountNow = state.state === 'ready'
        && updatedPending !== undefined
        && (updatedPending.targetGen === null || (incomingGen !== undefined && incomingGen >= updatedPending.targetGen))
      if (canRemountNow) {
        if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role)) return 'pending'
        const baseDesc = this.sourceDescriptor(role) ?? currentDesc
        const nextDesc = mergeBufferStreamMeta(baseDesc, meta ?? updatedPending.meta)
        void this.reviveLocalBuffer(role, nextDesc, prevIdentity)
        return 'revived'
      }
      return 'pending'
    }
    if (pending) {
      if (state.state === 'ready') {
        const targetSatisfied = pending.targetGen === null
          || (incomingGen !== undefined && incomingGen >= pending.targetGen)
        if (!targetSatisfied) return 'stale'
        if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role)) return 'pending'
        const baseDesc = this.sourceDescriptor(role) ?? currentDesc
        const nextDesc = mergeBufferStreamMeta(baseDesc, meta ?? pending.meta)
        void this.reviveLocalBuffer(role, nextDesc, prevIdentity)
        return 'revived'
      }
      if (incomingGen !== undefined && (pending.targetGen === null || incomingGen >= pending.targetGen)) {
        this.recordPendingCodecFallbackRemount(role, incomingGen, meta)
      }
      return 'pending'
    }
    const metadataChanged = Boolean(meta && (
      meta.quality !== currentDesc.sourceQuality
      || (meta.bufferGeneration !== undefined && meta.bufferGeneration !== currentDesc.bufferGeneration)
      || (meta.bufferRetainSeconds !== undefined && meta.bufferRetainSeconds !== currentDesc.bufferRetainSeconds)
      || (meta.producerId !== undefined && meta.producerId !== currentDesc.producerId)
      || (meta.qualities !== undefined && JSON.stringify(meta.qualities) !== JSON.stringify(currentDesc.sourceQualities))
      || (meta.notes !== undefined && JSON.stringify(meta.notes) !== JSON.stringify(currentDesc.sourceNotes ?? []))
    ))
    if (metadataChanged && meta) {
      this.engine.patchDescriptor(role, {
        sourceQuality: meta.quality,
        videoCodec: meta.videoCodec,
        audioCodec: meta.audioCodec,
        ...(meta.qualities !== undefined ? { sourceQualities: structuredClone(meta.qualities) } : {}),
        ...(meta.bufferGeneration !== undefined ? { bufferGeneration: meta.bufferGeneration } : {}),
        ...(meta.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: meta.bufferRetainSeconds } : {}),
        ...(meta.producerId !== undefined ? { producerId: meta.producerId } : {}),
        ...(meta.lowLatency !== undefined ? { lowLatency: meta.lowLatency } : {}),
        ...(meta.notes !== undefined ? { sourceNotes: [...meta.notes] } : {}),
      })
      return 'patched'
    }
    return 'none'
  }

  private flushDeferredBufferEvent(role: SourceRole): 'deferred' | 'stale' | 'revived' | 'patched' | 'pending' | 'none' {
    // Check busy/changing guards BEFORE popping so endSourceChange() while qualityBusy is still
    // true never wipes a newly arrived rotation event before releaseQualityBusy() can flush it.
    if (this.disposed || this.qualityBusy[role] || this.changingSources.has(role) || this.revivingBuffer.has(role)) return 'none'
    const deferred = this.deferredBufferEvent[role]
    if (!deferred) return 'none'
    this.deferredBufferEvent[role] = null
    return this.applyBufferSyncEvent(role, deferred, deferred.notice?.code === 'youtube-adaptive-fallback')
  }

  private acquireQualityBusy(role: SourceRole, opId: number): boolean {
    if (this.qualityBusy[role]) return false
    this.qualityBusyOwner[role] = opId
    this.qualityBusy = { ...this.qualityBusy, [role]: true }
    this.reconcileAutoSwitchMute()
    this.notify()
    return true
  }

  private releaseQualityBusy(role: SourceRole, opId?: number, flushDeferred = true): void {
    if (opId !== undefined && this.qualityBusyOwner[role] !== opId) return
    const wasBusy = this.qualityBusy[role]
    this.qualityBusyOwner[role] = null
    if (wasBusy) {
      this.qualityBusy = { ...this.qualityBusy, [role]: false }
      this.notify()
    }
    if (flushDeferred) this.flushDeferredBufferEvent(role)
    const roleChanged = this.reconcileEmptySlotMainRole()
    const muteChanged = this.reconcileAutoSwitchMute()
    if (roleChanged || muteChanged) this.notify()
  }

  private resetQualityState(role: SourceRole): void {
    this.cancelHevcRecovery(role)
    this.cancelYoutubeCodecRecovery(role)
    this.youtubeCodecRecovery[role] = null
    ++this.qualityOp[role]
    this.deferredBufferEvent[role] = null
    this.pendingCodecFallbackRemount.delete(role)
    this.releaseQualityBusy(role, undefined, false)
  }

  private recordProxyInstability(role: SourceRole): void {
    if (this.disposed || this.changingSources.has(role) || this.qualityBusy[role]) return
    const descriptor = this.sourceDescriptor(role)
    if (!descriptor || (descriptor.platform !== 'youtube' && descriptor.platform !== 'twitch')) return
    const now = this.now()
    const recent = this.proxyInstabilityAt[role].filter(at => now - at <= PROXY_INSTABILITY_WINDOW_MS)
    if (recent.length > 0 && now - recent[recent.length - 1]! < 1_500) return
    recent.push(now)
    this.proxyInstabilityAt[role] = recent
    if (recent.length < PROXY_INSTABILITY_THRESHOLD) return

    const qualities = descriptor.sourceQualities ?? []
    const currentOption = qualities.find(option => option.id === descriptor.sourceQuality)
    const currentHeight = currentOption?.height ?? this.engine.element(role).videoHeight
    if (currentHeight > 1080) {
      // Quality floor is strictly 1080p; never auto-downgrade to 720p or lower.
      const target1080 = qualities
        .filter(option => option.height === 1080 && option.id !== descriptor.sourceQuality)
        .sort((a, b) => Number(!b.adaptive) - Number(!a.adaptive) || (b.fps ?? 0) - (a.fps ?? 0))[0]
      if (target1080) {
        this.proxyInstabilityAt[role] = []
        this.notice('warn', `当前代理连接不稳，已自动切换至 ${target1080.label} 以保持流畅`)
        void this.changeSourceQuality(role, target1080.id)
        return
      }
    }

    const sourceKey = `${descriptor.platform}:${descriptor.sourceChannel ?? descriptor.input}`
    if (this.dismissedHuyaPrompts.has(sourceKey) || this.queriedHuyaPrompts.has(sourceKey)
      || this.huyaFallbackPromptValue?.sourceKey === sourceKey) return
    this.queriedHuyaPrompts.add(sourceKey)
    const generation = this.sourceGeneration[role]
    const overseasPlatform: 'youtube' | 'twitch' = descriptor.platform === 'youtube' ? 'youtube' : 'twitch'
    void apiClient.feature('findHuyaOfficialStream', {
      platform: overseasPlatform,
      input: descriptor.input,
      ...(descriptor.sourceChannel ? { channel: descriptor.sourceChannel } : {}),
    }).then(result => {
      if (this.disposed || generation !== this.sourceGeneration[role] || this.dismissedHuyaPrompts.has(sourceKey)) return
      if (!result.ok || !result.value) return
      this.huyaFallbackPromptValue = { ...result.value, role, sourceKey }
      this.notify()
    }).catch(() => {})
  }

  dismissHuyaFallbackPrompt(): void {
    if (!this.huyaFallbackPromptValue) return
    this.dismissedHuyaPrompts.add(this.huyaFallbackPromptValue.sourceKey)
    this.huyaFallbackPromptValue = null
    this.notify()
  }

  acceptHuyaFallbackPrompt(): void {
    if (!this.huyaFallbackPromptValue) return
    this.dismissedHuyaPrompts.add(this.huyaFallbackPromptValue.sourceKey)
    this.huyaFallbackPromptValue = null
    this.notify()
  }

  /** Restore playback observation, preferences and the persisted scheduler toggle. */
  async boot(): Promise<void> {
    this.suspended = false
    this.refreshMatchCapture()
    this.startPlaybackObservation()
    void apiClient.feature('getDanmakuFeatures', undefined).then(result => {
      if (!this.disposed && result?.ok) this.configureDanmakuProcessing(result.value.preferences)
    })
    if (hasDesktopBridge()) {
      if (this.enhancedPipPhase === 'unknown' && this.pipAudioOwnerValue !== 'pending') {
        this.pipAudioOwnerValue = 'pending'
        this.notify()
      }
      this.queryEnhancedPip({ force: true })
    } else {
      this.enhancedPipPhase = 'closed'
      this.pipAudioOwnerPhase = 'closed'
      if (this.pipAudioOwnerValue === 'pending') {
        this.setPipAudioOwnerInternal('main')
      }
    }
    // Before the first await, so re-entering the page resumes on the spot instead of
    // waiting on the network. This is also what restores a *persisted* toggle: settings
    // reload with `autoSyncEnabled: true`, but only `setAutoSyncEnabled` ever armed the
    // timer, so without this the switch read on while nothing was scheduled.
    if (this.settingsValue.autoSyncEnabled) this.startScheduler()
    const parked = this.parkedDanmakuRoom
    this.parkedDanmakuRoom = null
    if (parked && !this.danmakuState.room) this.subscribeDanmaku(parked)
    else if (this.pendingAutoDanmaku) this.syncAutoDanmaku()
    // A renderer remount can pause its media elements while the session still means to play.
    if (this.playingValue && SOURCE_ROLES.some((role) => this.engine.getState()[role].status === 'ready')) void this.setPlaying(true)
  }

  // ---------------------------------------------------------------- settings

  private latestSettingsBase(): AppSettings {
    return this.storage ? this.settingsValue : (readStoredSettings() ?? this.settingsValue)
  }

  private persistSettingsPatch(patch: AppSettingsPatch): void {
    const next = applySettingsPatch(this.latestSettingsBase(), patch)
    this.applySyncedSettings(next)
    saveSettings(this.settingsValue, this.storage)
  }

  private applySyncedSettings(next: AppSettings): void {
    const previous = this.settingsValue
    const regionsChanged = JSON.stringify(next.frameHashRegions) !== JSON.stringify(previous.frameHashRegions)
      || JSON.stringify(next.frameHashMasks) !== JSON.stringify(previous.frameHashMasks)
    const filterChanged = JSON.stringify(next.danmaku.filter) !== JSON.stringify(previous.danmaku.filter)
    const audioChanged = JSON.stringify(next.volume) !== JSON.stringify(previous.volume)
      || JSON.stringify(next.muted) !== JSON.stringify(previous.muted)
    const syncConfigChanged = next.autoSyncIntervalSeconds !== previous.autoSyncIntervalSeconds
      || next.seekThresholdSeconds !== previous.seekThresholdSeconds
    const autoSwitchDisabled = previous.autoSwitchCommentary && !next.autoSwitchCommentary
    const autoSwitchEnabled = !previous.autoSwitchCommentary && next.autoSwitchCommentary
    const autoSwitchVisualChanged = resolveAutoSwitchSensitivity(next.autoSwitchSensitivity).visual
      !== resolveAutoSwitchSensitivity(previous.autoSwitchSensitivity).visual
    const liveDriftDisabled = previous.liveAutoDriftCatchup && !next.liveAutoDriftCatchup
    const autoSyncDisabled = previous.autoSyncEnabled && !next.autoSyncEnabled
    this.settingsValue = next
    this.syncDanmakuTimelineCapacity()
    if (liveDriftDisabled) this.suspendLiveDrift(0, false)
    if (autoSyncDisabled) this.drift.clear()
    if (filterChanged) this.filter = compileDanmakuFilter(next.danmaku.filter)
    if (autoSwitchDisabled) {
      this.onAutoSwitchDisabled()
    } else if (autoSwitchEnabled && next.recognitionMode === 'frame-hash' && this.isAutoSwitchBaselineAlignedFromSync()) {
      this.autoSwitch.markAligned({ clearCooldown: true })
    } else if (!regionsChanged && autoSwitchVisualChanged && next.autoSwitchCommentary && next.recognitionMode === 'frame-hash') {
      // Visual thresholds changed: discard in-flight scene replies and reset transient timers
      // while preserving alignedBaseline, verifiedMapping, and active auto-switch ownership.
      this.bumpAutoSwitchObservationEpoch()
    }
    if (audioChanged) this.applyAudioSettings()
    this.reconcileAutoSwitchMute()
    if (syncConfigChanged) {
      this.autoSync.configure({
        schedulerIntervalSeconds: next.autoSyncIntervalSeconds,
        seekThresholdSeconds: next.seekThresholdSeconds,
      })
    }
    const modeChanged = next.recognitionMode !== previous.recognitionMode
    if (modeChanged || (regionsChanged && next.recognitionMode === 'frame-hash')) {
      this.frameStatus = ''
      this.previousSourceResult = this.autoSync.result
      ++this.autoRequestRevision
      this.autoSync.cancel(false)
      if (next.recognitionMode === 'audio') {
        this.onAutoSwitchDisabled()
      } else {
        this.resetAutoSwitchObservation(this.monotonicNow())
      }
    }
    if (regionsChanged) {
      this.frameSampler?.dispose()
      this.frameSampler = null
    }
    if (modeChanged || regionsChanged) this.refreshMatchCapture()
  }

  updateSettings(patch: AppSettingsPatch): void {
    this.persistSettingsPatch(patch)
    this.syncDanmakuTimelineCapacity()
    this.refreshMatchCapture()
    this.notify()
  }

  private bufferMatchesDescriptor(state: BufferState | null, descriptor: MediaDescriptor | null): boolean {
    if (!state || !descriptor || !descriptor.url.includes('/buffer/')) return false
    if (state.state === 'stopped') return false
    const meta = state.stream
    let matchedIdentity = false
    if (meta?.producerId !== undefined && descriptor.producerId !== undefined) {
      if (meta.producerId !== descriptor.producerId) return false
      matchedIdentity = true
    }
    if (meta?.bufferGeneration !== undefined && descriptor.bufferGeneration !== undefined) {
      if (meta.bufferGeneration !== descriptor.bufferGeneration) return false
      matchedIdentity = true
    }
    if (state.url && state.url.includes('/buffer/')) {
      if (state.url !== descriptor.url) return false
      matchedIdentity = true
    }
    if (!matchedIdentity && (
      descriptor.bufferRetainSeconds !== undefined
      || descriptor.producerId !== undefined
      || descriptor.bufferGeneration !== undefined
    )) {
      return false
    }
    return true
  }

  /** Effective DVR retention (seconds) bound to the mounted stream instance (or configured preference when unbuffered). */
  effectiveRoleRetentionSeconds(role: SourceRole): number {
    const descriptor = this.engine.getState()[role].descriptor
    if (descriptor?.url.includes('/buffer/')) {
      const buffer = this.bufferStates[role]
      if (this.bufferMatchesDescriptor(buffer, descriptor)
        && typeof buffer?.retainSeconds === 'number'
        && Number.isFinite(buffer.retainSeconds)
        && buffer.retainSeconds > 0) {
        return normalizeBufferRetentionSeconds(buffer.retainSeconds)
      }
      if (typeof descriptor.bufferRetainSeconds === 'number'
        && Number.isFinite(descriptor.bufferRetainSeconds)
        && descriptor.bufferRetainSeconds > 0) {
        return normalizeBufferRetentionSeconds(descriptor.bufferRetainSeconds)
      }
    }
    return normalizeBufferRetentionSeconds(this.settingsValue.bufferRetentionSeconds)
  }

  manualOffsetLimits(): Record<SourceRole, number> {
    return {
      official: this.effectiveRoleRetentionSeconds('official'),
      commentary: this.effectiveRoleRetentionSeconds('commentary'),
    }
  }

  autoAlignLimits(): Record<SourceRole, number> {
    const manual = this.manualOffsetLimits()
    return {
      official: autoAlignMaxOffsetForRetention(manual.official),
      commentary: autoAlignMaxOffsetForRetention(manual.commentary),
    }
  }

  private postLiveSyncMatchWindowSeconds(): number {
    const limits = this.autoAlignLimits()
    return Math.max(MIN_POST_LIVE_SYNC_MATCH_WINDOW_SECONDS, Math.max(limits.official, limits.commentary) + 15)
  }

  private syncDanmakuTimelineCapacity(): void {
    this.timeline.setCapacity(danmakuTimelineCapacityForRetention(this.effectiveRoleRetentionSeconds('commentary')))
  }

  updateDanmakuSettings(patch: Partial<Omit<DanmakuSettings, 'filter'>> & { filter?: Partial<DanmakuSettings['filter']> }): void {
    this.persistSettingsPatch({ danmaku: patch })
    // Recompiling here rather than per frame means a bad regex is reported once, at the
    // moment it is typed, instead of being retried against every message.
    if (patch.filter) this.filter = compileDanmakuFilter(this.settingsValue.danmaku.filter)
    this.notify()
  }

  get invalidPatterns(): CompiledDanmakuFilter['invalidPatterns'] {
    return this.filter.invalidPatterns
  }

  // ------------------------------------------------------------------- audio
  private static readonly DEFAULT_UNMUTE_VOLUME = 0.6
  private transientMuted: Partial<Record<SourceRole, boolean>> = {}
  /** Ephemeral mute acquired ONLY while auto-switch actively shows commentary and both tracks are audible. */
  private autoSwitchMutedOfficial = false

  setVolume(role: SourceRole, volume: number): void {
    const clamped = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0
    if (role === 'official' && this.autoSwitchMutedOfficial) {
      this.autoSwitchMutedOfficial = false
    }
    // Dragging to zero is a mute and raising from zero is an unmute. Persist the user's
    // intent while preserving any active session-level transient mute (e.g. LAN cast).
    this.updateSettings({ volume: { [role]: clamped }, muted: { [role]: clamped === 0 } })
    this.applyRoleAudio(role)
  }

  setMuted(role: SourceRole, muted: boolean): void {
    if (role === 'official' && this.autoSwitchMutedOfficial) {
      this.autoSwitchMutedOfficial = false
    }
    this.updateSettings({ muted: { [role]: muted } })
    this.applyRoleAudio(role)
  }

  private isPersistedAudible(role: SourceRole): boolean {
    return !this.settingsValue.muted[role] && this.settingsValue.volume[role] > 0
  }

  private isEffectivelyAudibleWithoutAutoSwitch(role: SourceRole): boolean {
    const effectiveMuted = this.transientMuted[role] !== undefined
      ? this.transientMuted[role]!
      : this.settingsValue.muted[role]
    return !effectiveMuted && this.settingsValue.volume[role] > 0
  }

  private isAutoSwitchMuteEffective(): boolean {
    return this.autoSwitchMutedOfficial
      && this.transientMuted.official === undefined
      && !this.settingsValue.muted.official
      && this.settingsValue.volume.official > 0
  }

  private isRoleCanOutputAudio(role: SourceRole): boolean {
    const media = this.engine.getState()[role]
    if (media.status !== 'ready' || media.error !== null || media.buffering) return false
    if (this.revivingBuffer.has(role) || this.changingSources.has(role) || this.qualityBusy[role]) return false
    if (this.progress.stalled[role] || this.diagnosticProgress[role].stalled[role]) return false
    const video = this.engine.element(role)
    if (video.paused || video.ended || video.seeking || video.readyState < video.HAVE_FUTURE_DATA) return false
    return this.engine.hasActiveAudioTrack(role)
  }

  private acquireAutoSwitchMuteIfEligible(): void {
    if (this.autoSwitchMutedOfficial) return
    if (this.engine.getState().official.status === 'empty') return
    if (this.transientMuted.official !== undefined) return
    if (!this.isEffectivelyAudibleWithoutAutoSwitch('official')) return
    if (!this.isEffectivelyAudibleWithoutAutoSwitch('commentary')) return
    if (!this.isRoleCanOutputAudio('commentary')) return
    this.autoSwitchMutedOfficial = true
    this.applyRoleAudio('official')
  }

  private releaseAutoSwitchMute(): boolean {
    if (!this.autoSwitchMutedOfficial) return false
    this.autoSwitchMutedOfficial = false
    this.applyRoleAudio('official')
    return true
  }

  private isSyncHolding(role?: SourceRole): boolean {
    return this.activeSyncHold !== null
      && this.activeSyncHold.state !== 'released'
      && (role === undefined || this.activeSyncHold.role === role)
  }

  private abortActiveSyncHold(allowResume: boolean, reason: PauseHoldFailureReason = 'cancelled'): void {
    const active = this.activeSyncHold
    if (!active || active.state === 'released') return
    if (!allowResume) active.forbidResume = true
    active.externalAbortReason ??= reason
    active.abort(allowResume, reason)
  }

  private canPreserveCommentaryMuteDuringSyncHold(): boolean {
    if (!this.isSyncHolding('commentary')) return false
    const media = this.engine.getState().commentary
    if (media.status !== 'ready' || media.error !== null || media.buffering) return false
    if (this.revivingBuffer.has('commentary') || this.changingSources.has('commentary') || this.qualityBusy.commentary) {
      return false
    }
    const video = this.engine.element('commentary')
    if (video.ended || video.seeking || video.readyState < video.HAVE_FUTURE_DATA) return false
    return this.engine.hasActiveAudioTrack('commentary')
  }

  private reconcileAutoSwitchMute(): boolean {
    if (!this.autoSwitchMutedOfficial) return false
    const stillValid = this.settingsValue.autoSwitchCommentary
      && this.autoSwitch.autoSwitched
      && this.mainRoleOwnerValue === 'auto-switch'
      && this.mainRoleValue === 'commentary'
      && this.engine.getState().official.status !== 'empty'
      && this.transientMuted.official === undefined
      && !this.settingsValue.muted.official
      && this.settingsValue.volume.official > 0
      && this.isEffectivelyAudibleWithoutAutoSwitch('commentary')
      && (this.isRoleCanOutputAudio('commentary') || this.canPreserveCommentaryMuteDuringSyncHold())
    if (!stillValid) {
      return this.releaseAutoSwitchMute()
    }
    return false
  }

  private isRolePlayable(role: SourceRole): boolean {
    const state = this.engine.getState()[role]
    return state.descriptor !== null && state.status === 'ready'
  }

  private unmuteVolumeFor(role: SourceRole): number {
    const stored = this.settingsValue.volume[role]
    return stored > 0 ? stored : Session.DEFAULT_UNMUTE_VOLUME
  }

  /**
   * Toggle mute for a single stream based on persisted audio settings. Unmuting at zero
   * would remain silent, so restore a usable volume instead. Any active transient mute
   * override (e.g. LAN cast local mute) stays in effect until released by its owner.
   */
  toggleMute(role: SourceRole): void {
    if (role === 'official' && this.isAutoSwitchMuteEffective()) {
      this.autoSwitchMutedOfficial = false
      this.applyRoleAudio('official')
      this.notify()
      return
    }
    if (role === 'official' && this.autoSwitchMutedOfficial) {
      this.autoSwitchMutedOfficial = false
    }
    if (this.isPersistedAudible(role)) {
      this.setMuted(role, true)
      return
    }
    this.setVolume(role, this.unmuteVolumeFor(role))
  }

  /**
   * Solo the opposite stream so a viewer with two loaded feeds can switch which stream
   * they hear in a single action, preserving each side's remembered volume. Returns null
   * without mutating audio or settings when fewer than two playable sources are loaded.
   */
  switchAudioRole(): SourceRole | null {
    if (!this.isRolePlayable('official') || !this.isRolePlayable('commentary')) return null
    const hasAnyTransientOverride =
      this.transientMuted.official !== undefined || this.transientMuted.commentary !== undefined
    if (!hasAnyTransientOverride && this.isAutoSwitchMuteEffective()) {
      this.autoSwitchMutedOfficial = false
      const target: SourceRole = 'official'
      const other: SourceRole = 'commentary'
      const targetVolume = this.unmuteVolumeFor(target)
      this.updateSettings({
        audioRole: target,
        volume: { [target]: targetVolume },
        muted: { [target]: false, [other]: true },
      })
      this.applyRoleAudio(target)
      this.applyRoleAudio(other)
      return target
    }
    if (this.autoSwitchMutedOfficial) {
      this.autoSwitchMutedOfficial = false
    }
    const officialAudible = this.isPersistedAudible('official')
    const commentaryAudible = this.isPersistedAudible('commentary')
    const target: SourceRole = officialAudible && !commentaryAudible
      ? 'commentary'
      : !officialAudible && commentaryAudible
        ? 'official'
        : this.settingsValue.audioRole === 'official' ? 'commentary' : 'official'
    const other: SourceRole = target === 'official' ? 'commentary' : 'official'
    const targetVolume = this.unmuteVolumeFor(target)

    this.updateSettings({
      audioRole: target,
      volume: { [target]: targetVolume },
      muted: { [target]: false, [other]: true },
    })
    this.applyRoleAudio(target)
    this.applyRoleAudio(other)
    return target
  }

  /**
   * Session-ephemeral mute override (e.g. muting PC audio during LAN casting) that never
   * overwrites the user's persisted `localStorage` audio settings. Pass `null` to release.
   */
  setTransientMute(role: SourceRole, muted: boolean | null): void {
    if (this.disposed) return
    if (muted === null) delete this.transientMuted[role]
    else this.transientMuted[role] = muted
    this.reconcileAutoSwitchMute()
    this.applyRoleAudio(role)
    this.notify()
  }

  private isRoleSilentForNudge(role: SourceRole): boolean {
    if (this.castActive) return false
    const effectiveMuted = this.transientMuted[role] !== undefined
      ? this.transientMuted[role]!
      : (role === 'official' && this.autoSwitchMutedOfficial ? true : this.settingsValue.muted[role])
    const volume = this.settingsValue.volume[role]
    const stateSilent = effectiveMuted || volume <= 0
    const element = this.engine.element(role)
    const elementSilent = element.muted || element.volume <= 0
    return stateSilent && elementSilent
  }

  private syncRateArbiterLocalNudgeBounds(role?: SourceRole): void {
    const roles = role ? [role] : SOURCE_ROLES
    for (const item of roles) {
      const silent = this.isRoleSilentForNudge(item)
      this.rateArbiter.setRoleWideLocalNudge(item, silent)
      const isLive = this.isLiveRoleForNudge(item)
      let ceiling: number | null = null
      if (isLive) {
        const headroom = this.forwardHeadroomForNudge(item)
        const capThreshold = silent
          ? LIVE_WIDE_NUDGE_FULL_HEADROOM_SECONDS
          : LIVE_WIDE_NUDGE_NARROW_HEADROOM_SECONDS
        if (!Number.isFinite(headroom) || headroom < capThreshold) {
          const capped = maxPositiveNudgeRateForHeadroom(headroom, silent, true)
          if (capped < MAX_WIDE_ARBITRATED_RATE) ceiling = capped
        }
      }
      this.rateArbiter.setRoleLocalNudgeCeiling(item, ceiling)
    }
  }

  private applyRoleAudio(role: SourceRole): void {
    const volume = this.settingsValue.volume[role]
    const effectiveMuted = this.transientMuted[role] !== undefined
      ? this.transientMuted[role]!
      : (role === 'official' && this.autoSwitchMutedOfficial ? true : this.settingsValue.muted[role])
    const element = this.engine.element(role)
    const state = this.engine.getState()[role]
    const targetSilent = !this.castActive && (effectiveMuted || volume <= 0)
    if (!targetSilent) {
      // Narrow playback rate BEFORE unmuting so an audible element never runs outside [0.95, 1.05].
      this.syncRateArbiterLocalNudgeBounds(role)
    }
    if (element.volume !== volume || state.volume !== volume) {
      this.engine.setVolume(role, volume, { preserveMuted: true })
    }
    if (element.muted !== effectiveMuted || state.muted !== effectiveMuted) {
      this.engine.setMuted(role, effectiveMuted)
    }
    if (targetSilent) {
      // Mute/zero volume first so wide nudge bounds only unlock after audio output is silenced.
      this.syncRateArbiterLocalNudgeBounds(role)
    }
  }

  /** Push stored volumes into freshly created elements. */
  private applyAudioSettings(): void {
    for (const role of SOURCE_ROLES) {
      this.applyRoleAudio(role)
    }
  }

  // ----------------------------------------------------------------- sources

  /** Reflect a producer fallback without replacing the attachment or its playhead. */
  private sourceDescriptor(role: SourceRole): MediaDescriptor | null {
    const descriptor = this.engine.getState()[role].descriptor
    const notice = this.bufferStates[role]?.notice
    if (!descriptor || notice?.code !== 'youtube-adaptive-fallback') return descriptor
    const selected = descriptor.sourceQualities?.find(option => option.id === descriptor.sourceQuality)
    if (!selected?.adaptive || selected.height !== notice.fromHeight) return descriptor
    const actual = descriptor.sourceQualities?.filter(option => !option.adaptive && option.height === notice.toHeight)
      .sort((a, b) => (b.fps ?? 0) - (a.fps ?? 0))[0]
    return actual ? { ...descriptor, sourceQuality: actual.id } : descriptor
  }

  private cancelHevcRecovery(role: SourceRole): void {
    this.hevcRecoveryAbort[role]?.abort()
    this.hevcRecoveryAbort[role] = null
  }

  private cancelYoutubeCodecRecovery(role: SourceRole): void {
    this.youtubeCodecRecoveryAbort[role]?.abort()
    this.youtubeCodecRecoveryAbort[role] = null
  }

  beginSourceChange(role: SourceRole): number {
    this.resetLiveDriftRole(role)
    this.cancelManualNudge(false)
    this.invalidateAutomaticWork(role, { preserveAutoSwitchOwnership: true })
    this.resetQualityState(role)
    this.changingSources.add(role)
    this.disconnectAutoDanmakuForChange(role)
    return ++this.sourceGeneration[role]
  }
  endSourceChange(role: SourceRole, generation: number): void {
    if (generation !== this.sourceGeneration[role] || !this.changingSources.delete(role)) return
    this.refreshMatchCapture()
    this.syncAutoDanmaku()
    this.resetPlaybackObservation()
    this.reconcileEmptySlotMainRole()
    this.notify()
    this.flushDeferredBufferEvent(role)
  }
  sourceRevision(role: SourceRole): number { return this.sourceGeneration[role] }

  async loadSource(
    role: SourceRole,
    descriptor: MediaDescriptor,
    options?: { skipHevcRecovery?: boolean; skipYoutubeCodecRecovery?: boolean; preserveQualityOp?: boolean },
  ): Promise<void> {
    this.resetLiveDriftRole(role)
    this.invalidateOffsetRequests()
    this.invalidateAutomaticWork(role, {
      preserveAutoSwitchOwnership: true,
      preserveNewerThanGen: options?.preserveQualityOp && descriptor.url.includes('/buffer/') ? descriptor.bufferGeneration : undefined,
    })
    const existingDeferred = this.deferredBufferEvent[role]
    const deferredGen = existingDeferred?.stream?.bufferGeneration
    const incomingGen = descriptor.bufferGeneration
    const keepNewerDeferred = Boolean(
      options?.preserveQualityOp
      && descriptor.url.includes('/buffer/')
      && existingDeferred
      && (
        (deferredGen !== undefined && incomingGen !== undefined && deferredGen > incomingGen)
        || (deferredGen !== undefined && incomingGen !== undefined && deferredGen === incomingGen
          && existingDeferred.url && existingDeferred.url.includes('/buffer/') && existingDeferred.url !== descriptor.url)
      ),
    )
    if (!keepNewerDeferred) {
      this.deferredBufferEvent[role] = null
    }
    if (!options?.preserveQualityOp) {
      this.resetQualityState(role)
    }
    this.rateArbiter.resetRole(role)
    this.liveSealAt[role] = null
    this.bufferReloadRequired.delete(role)
    const generation = ++this.sourceGeneration[role]
    this.changingSources.add(role)
    this.reconcileAutoSwitchMute()
    this.disconnectAutoDanmakuForChange(role)
    let pendingYoutubeVerify: { opId: number; immediateFailure: boolean } | null = null
    try {
      const usesBuffer = descriptor.url.includes('/buffer/')
      if (!usesBuffer) {
        await apiClient.stopBuffer(role)
        if (generation !== this.sourceGeneration[role] || this.disposed) return
        this.bufferStates = { ...this.bufferStates, [role]: null }
      }
      if (generation !== this.sourceGeneration[role] || this.disposed) return
      if (!options?.preserveQualityOp) {
        this.onCommittedSourceLoad(role)
      }
      await this.engine.load(role, descriptor)
      if (generation !== this.sourceGeneration[role] || this.disposed) return
      if (role === 'commentary') this.syncDanmakuTimelineCapacity()
      this.reconcileEmptySlotMainRole()
      const state = this.engine.getState()[role]
      const canVerifyYoutubeCodec = !options?.skipYoutubeCodecRecovery
        && !this.qualityBusy[role]
        && descriptor.platform === 'youtube'
        && descriptor.url.includes('/buffer/')
        && isYoutubeLowBitrateCodec(descriptor.videoCodec)
      if (state.status === 'error') {
        this.ensureRoleErrorRecovery(role)
        this.reconcileEmptySlotMainRole()
        this.reconcileAutoSwitchMute()
        if (canVerifyYoutubeCodec) {
          pendingYoutubeVerify = { opId: this.qualityOp[role], immediateFailure: true }
        } else {
          this.notice('error', `${roleName(role)}载入失败：${state.error?.message ?? '未知错误'}`, state.error)
        }
        return
      }
      // A new source starts at its own position, so whatever rewind the old one carried is
      // no longer applied to anything. Keeping the number would make the next plan compute
      // its move from a rewind that does not exist.
      this.applied = { ...this.applied, [role]: 0 }
      this.requestedOffset = offsetFromRewind(this.applied)
      this.autoSync.cancel(false)
      this.notice('info', `${roleName(role)}已载入：${descriptor.label}`)
      const verifyInitialHevc = !options?.skipHevcRecovery
        && !this.qualityBusy[role]
        && (descriptor.platform === 'huya' || descriptor.platform === 'bilibili')
        && descriptor.url.includes('/buffer/')
        && isHevcRendition(descriptor.videoCodec, descriptor.sourceQuality, descriptor.sourceQualities)
        && (descriptor.sourceQualities?.length ?? 0) > 1
      if (verifyInitialHevc) {
        void this.verifyInitialHevc(role, generation, this.qualityOp[role], descriptor)
      } else if (canVerifyYoutubeCodec) {
        pendingYoutubeVerify = { opId: this.qualityOp[role], immediateFailure: false }
      } else {
        this.watchPicture(role, generation)
      }
      this.applyAudioSettings()
      this.notify()
    } finally {
      this.endSourceChange(role, generation)
      if (pendingYoutubeVerify
        && !this.disposed
        && generation === this.sourceGeneration[role]
        && this.qualityOp[role] === pendingYoutubeVerify.opId
        && !this.qualityBusy[role]
        && !this.revivingBuffer.has(role)
        && !this.changingSources.has(role)
        && !this.hasNewerPendingIdentity(role, descriptor.bufferGeneration, descriptor.url)) {
        const mounted = this.engine.getState()[role].descriptor
        if (mounted
          && mounted.platform === 'youtube'
          && mounted.url.includes('/buffer/')
          && isYoutubeLowBitrateCodec(mounted.videoCodec)
          && mounted.url === descriptor.url
          && mounted.bufferGeneration === descriptor.bufferGeneration) {
          void this.verifyYoutubeCodec(role, generation, pendingYoutubeVerify.opId, mounted, {
            immediateFailure: pendingYoutubeVerify.immediateFailure,
          })
        }
      }
    }
  }

  private async waitForYoutubePictureOrError(role: SourceRole, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.engine.getState()[role].status === 'error') return false
    const video = this.engine.element(role)
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        offEngine()
        resolve(ok)
      }
      const offEngine = this.engine.subscribe(() => {
        if (this.engine.getState()[role].status === 'error') finish(false)
      })
      void waitForYoutubeCodecPicture(video, signal).then(finish)
    })
  }

  private async verifyYoutubeCodec(
    role: SourceRole,
    initialGeneration: number,
    opId: number,
    initialDescriptor: MediaDescriptor,
    options: { immediateFailure?: boolean } = {},
  ): Promise<void> {
    const existingRecovery = this.youtubeCodecRecovery[role]
    const recovery = existingRecovery && existingRecovery.sourceInput === initialDescriptor.input
      ? existingRecovery
      : {
          excluded: new Set<YouTubeLowBitrateCodec>(),
          attempts: 0,
          sourceInput: initialDescriptor.input,
        }
    this.youtubeCodecRecovery[role] = recovery
    const { excluded } = recovery
    const clearRecovery = () => {
      if (this.youtubeCodecRecovery[role] === recovery) this.youtubeCodecRecovery[role] = null
    }
    let activeGen = initialGeneration
    let activeDesc = initialDescriptor
    let iteration = 0
    let constrainedByAutoSwitchEpoch: number | null = this.isAutoSwitchCommentaryBudgetActive(role)
      ? this.committedSourceEpoch[role]
      : null
    const isExhaustedUnderAutoSwitch = (): boolean =>
      this.isAutoSwitchCodecRecoveryExhausted(role, constrainedByAutoSwitchEpoch)
    const stillOwnsRole = () => !this.disposed
      && this.qualityOp[role] === opId
      && this.sourceGeneration[role] === activeGen
      && this.engine.getState()[role].descriptor !== null
    const stillCurrent = () => stillOwnsRole()
      && !this.hasNewerPendingIdentity(role, activeDesc.bufferGeneration, activeDesc.url)

    for (;;) {
      if (!stillCurrent()) return
      if (activeDesc.platform !== 'youtube'
        || !activeDesc.url.includes('/buffer/')
        || !isYoutubeLowBitrateCodec(activeDesc.videoCodec)) {
        clearRecovery()
        return
      }
      const currentCodec = activeDesc.videoCodec
      const skipWait = (iteration === 0 && Boolean(options.immediateFailure))
        || this.engine.getState()[role].status === 'error'
      iteration++
      let picture = false
      if (!skipWait) {
        const controller = new AbortController()
        this.youtubeCodecRecoveryAbort[role] = controller
        picture = await this.waitForYoutubePictureOrError(role, controller.signal)
        if (this.youtubeCodecRecoveryAbort[role] === controller) this.youtubeCodecRecoveryAbort[role] = null
        if (!stillCurrent()) return
      }
      if (picture) {
        if (recovery.firstFailedCodec) {
          const failedName = recovery.firstFailedCodec === 'av1' ? 'AV1' : 'VP9'
          const actualName = currentCodec === 'vp9' ? 'VP9' : '兼容 H.264'
          this.notice('warn', `YouTube ${failedName} 解码异常，已自动回退到 ${actualName}`)
        }
        clearRecovery()
        return
      }

      excluded.add(currentCodec)
      recovery.firstFailedCodec ??= currentCodec
      if (recovery.attempts >= MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS) {
        clearRecovery()
        this.markAutoSwitchRecoveryExhausted(role)
        this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
        return
      }
      if (isExhaustedUnderAutoSwitch()) {
        clearRecovery()
        this.markAutoSwitchRecoveryExhausted(role)
        this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
        return
      }

      if (!this.acquireQualityBusy(role, opId)) return
      let mounted = false
      let deniedByAutoSwitchBudget = false
      try {
        while (recovery.attempts < MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS) {
          if (!stillCurrent()) return
          if (isExhaustedUnderAutoSwitch()) {
            deniedByAutoSwitchBudget = true
            break
          }
          const admittedUnderAutoSwitch = this.isAutoSwitchCommentaryBudgetActive(role)
          const admittedEpoch = this.committedSourceEpoch[role]
          if (admittedUnderAutoSwitch) constrainedByAutoSwitchEpoch = admittedEpoch
          if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role, { forceFault: true })) {
            deniedByAutoSwitchBudget = true
            break
          }
          recovery.attempts++
          const requestIdentity = {
            producerId: activeDesc.producerId,
            url: activeDesc.url,
            bufferGeneration: activeDesc.bufferGeneration,
          }
          const target = youtubeFallbackQualityTarget(activeDesc, this.settingsValue)
          const preservedRetain = activeDesc.bufferRetainSeconds !== undefined
            && activeDesc.bufferRetainSeconds !== DEFAULT_BUFFER_RETENTION_SECONDS
            ? activeDesc.bufferRetainSeconds
            : undefined
          const resolved = preservedRetain !== undefined
            ? await apiClient.resolve(
                activeDesc.input,
                'youtube',
                role,
                target.quality,
                target.preferAdaptive,
                undefined,
                [...excluded],
                undefined,
                preservedRetain,
              )
            : await apiClient.resolve(
                activeDesc.input,
                'youtube',
                role,
                target.quality,
                target.preferAdaptive,
                undefined,
                [...excluded],
              )
          if (!stillOwnsRole()) return
          if (!resolved.ok || !resolved.value.ok) {
            if (!stillCurrent()) return
            break
          }
          const nextStream = resolved.value.stream
          // Distinguish THIS resolve's own ready/buffering event from a genuinely newer external operation:
          // yield only if deferred/pending state is strictly newer than the returned stream itself.
          if (this.hasNewerPendingIdentity(role, nextStream.bufferGeneration, nextStream.url, nextStream.producerId)) return
          if (!this.checkAutoSwitchCodecPostRpc(role, admittedUnderAutoSwitch, admittedEpoch)) {
            deniedByAutoSwitchBudget = true
            this.rejectLateFallbackCandidate(role, nextStream, requestIdentity)
            this.markAutoSwitchRecoveryExhausted(role, false)
            break
          }
          if (isYoutubeLowBitrateCodec(nextStream.videoCodec)
            && excluded.has(nextStream.videoCodec)
            && nextStream.url === activeDesc.url
            && nextStream.bufferGeneration === activeDesc.bufferGeneration) {
            break
          }
          const wasPlaying = !this.engine.element(role).paused || this.playingValue
          const replacement: MediaDescriptor = {
            ...activeDesc,
            url: nextStream.url,
            kind: nextStream.kind,
            label: nextStream.streamerName || !activeDesc.streamerName ? nextStream.label : activeDesc.label,
            streamerName: nextStream.streamerName ?? activeDesc.streamerName,
            displayRoom: nextStream.displayRoom ?? activeDesc.displayRoom,
            sourceQualities: nextStream.qualities,
            sourceQuality: nextStream.quality,
            videoCodec: nextStream.videoCodec,
            audioCodec: nextStream.audioCodec,
            bufferGeneration: nextStream.bufferGeneration,
            ...(nextStream.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: nextStream.bufferRetainSeconds } : {}),
            producerId: nextStream.producerId,
            ...(nextStream.lowLatency ? { lowLatency: true } : { lowLatency: undefined }),
            sourceRoom: nextStream.sourceRoom ?? activeDesc.sourceRoom,
            danmakuRoom: nextStream.danmakuRoom ?? activeDesc.danmakuRoom,
            sourceChannel: nextStream.channel ?? activeDesc.sourceChannel,
          }
          await this.loadSource(role, replacement, {
            skipHevcRecovery: true,
            skipYoutubeCodecRecovery: true,
            preserveQualityOp: true,
          })
          activeDesc = replacement
          activeGen = this.sourceGeneration[role]
          if (!stillCurrent()) return
          if (wasPlaying && this.engine.getState()[role].status !== 'error') {
            void this.engine.element(role).play().catch(() => {})
          }
          mounted = true
          if (!isYoutubeLowBitrateCodec(nextStream.videoCodec)) {
            const failedName = recovery.firstFailedCodec === 'av1' ? 'AV1' : 'VP9'
            clearRecovery()
            this.notice('warn', `YouTube ${failedName} 解码异常，已自动回退到兼容 H.264`)
            return
          }
          break
        }
      } finally {
        this.releaseQualityBusy(role, opId, true)
      }
      if (!mounted) {
        if (stillCurrent() || deniedByAutoSwitchBudget) {
          clearRecovery()
          this.markAutoSwitchRecoveryExhausted(role)
          this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
        }
        return
      }
    }
  }

  private async verifyInitialHevc(
    role: SourceRole,
    initialGeneration: number,
    opId: number,
    initialDescriptor: MediaDescriptor,
  ): Promise<void> {
    const platformLabel = initialDescriptor.platform === 'huya' ? '虎牙' : '哔哩哔哩'
    const failedIds = new Set<string>()
    let activeGen = initialGeneration
    let activeDesc = initialDescriptor
    let firstFailedLabel: string | undefined
    let switchesMade = 0
    let constrainedByAutoSwitchEpoch: number | null = this.isAutoSwitchCommentaryBudgetActive(role)
      ? this.committedSourceEpoch[role]
      : null
    const isExhaustedUnderAutoSwitch = (): boolean =>
      this.isAutoSwitchCodecRecoveryExhausted(role, constrainedByAutoSwitchEpoch)
    const stillCurrent = () => !this.disposed
      && this.qualityOp[role] === opId
      && this.sourceGeneration[role] === activeGen
      && this.engine.getState()[role].descriptor !== null

    for (;;) {
      if (!stillCurrent()) return
      if (!isHevcRendition(activeDesc.videoCodec, activeDesc.sourceQuality, activeDesc.sourceQualities)) return
      const activeOption = activeDesc.sourceQualities?.find(option => option.id === activeDesc.sourceQuality)
        ?? { id: activeDesc.sourceQuality ?? '', label: qualityDisplayLabel(activeDesc.sourceQualities, activeDesc.sourceQuality), videoCodec: 'hevc' as const }
      const video = this.engine.element(role)
      const controller = new AbortController()
      this.hevcRecoveryAbort[role] = controller
      const picture = await waitForHevcPicture(video, activeOption, controller.signal)
      if (this.hevcRecoveryAbort[role] === controller) this.hevcRecoveryAbort[role] = null
      if (!stillCurrent()) return
      if (picture) {
        if (firstFailedLabel) {
          const actualLabel = qualityDisplayLabel(activeDesc.sourceQualities, activeDesc.sourceQuality)
          this.notice('warn', `${platformLabel} ${firstFailedLabel} 未正常出画，已自动切换为 ${actualLabel}`)
        }
        return
      }

      if (activeDesc.sourceQuality) failedIds.add(activeDesc.sourceQuality)
      firstFailedLabel ??= activeOption.label
      // Budget limits initiating ANOTHER switch — never skips verifying the currently mounted candidate.
      if (switchesMade >= MAX_HEVC_RECOVERY_ATTEMPTS) {
        this.markAutoSwitchRecoveryExhausted(role)
        this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
        return
      }
      if (isExhaustedUnderAutoSwitch()) {
        this.markAutoSwitchRecoveryExhausted(role)
        this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
        return
      }

      let activeQualities = activeDesc.sourceQualities ?? []
      let mounted = false
      let deniedByAutoSwitchBudget = false
      if (!this.acquireQualityBusy(role, opId)) return
      try {
        while (switchesMade < MAX_HEVC_RECOVERY_ATTEMPTS) {
          const nextTarget = pickHevcFallbackQuality(activeQualities, failedIds)
          if (!nextTarget) break
          if (isExhaustedUnderAutoSwitch()) {
            deniedByAutoSwitchBudget = true
            break
          }
          const admittedUnderAutoSwitch = this.isAutoSwitchCommentaryBudgetActive(role)
          const admittedEpoch = this.committedSourceEpoch[role]
          if (admittedUnderAutoSwitch) constrainedByAutoSwitchEpoch = admittedEpoch
          if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role, { forceFault: true })) {
            deniedByAutoSwitchBudget = true
            break
          }
          switchesMade++
          const requestIdentity = {
            producerId: activeDesc.producerId,
            url: activeDesc.url,
            bufferGeneration: activeDesc.bufferGeneration,
          }
          const switched = await apiClient.switchQuality(role, nextTarget)
          if (!stillCurrent()) return
          if (!switched.ok || !switched.value.ok) {
            failedIds.add(nextTarget)
            continue
          }
          const nextStream = switched.value.stream
          if (this.hasNewerPendingIdentity(role, nextStream.bufferGeneration, nextStream.url, nextStream.producerId)) return
          if (!this.checkAutoSwitchCodecPostRpc(role, admittedUnderAutoSwitch, admittedEpoch)) {
            deniedByAutoSwitchBudget = true
            this.rejectLateFallbackCandidate(role, nextStream, requestIdentity)
            this.markAutoSwitchRecoveryExhausted(role, false)
            break
          }
          if (nextStream.qualities?.length) activeQualities = nextStream.qualities
          if (nextStream.quality !== nextTarget) failedIds.add(nextTarget)
          if (nextStream.quality && failedIds.has(nextStream.quality) && nextStream.url === activeDesc.url) {
            failedIds.add(nextTarget)
            continue
          }
          const wasPlaying = !this.engine.element(role).paused || (this.isSyncHolding(role) && this.playingValue)
          const replacement: MediaDescriptor = {
            ...activeDesc,
            url: nextStream.url,
            kind: nextStream.kind,
            label: nextStream.streamerName || !activeDesc.streamerName ? nextStream.label : activeDesc.label,
            streamerName: nextStream.streamerName ?? activeDesc.streamerName,
            displayRoom: nextStream.displayRoom ?? activeDesc.displayRoom,
            sourceQualities: nextStream.qualities,
            sourceQuality: nextStream.quality,
            videoCodec: nextStream.videoCodec,
            audioCodec: nextStream.audioCodec,
            bufferGeneration: nextStream.bufferGeneration,
            ...(nextStream.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: nextStream.bufferRetainSeconds } : {}),
            producerId: nextStream.producerId,
            ...(nextStream.lowLatency ? { lowLatency: true } : { lowLatency: undefined }),
            sourceRoom: nextStream.sourceRoom ?? activeDesc.sourceRoom,
            danmakuRoom: nextStream.danmakuRoom ?? activeDesc.danmakuRoom,
            sourceChannel: nextStream.channel ?? activeDesc.sourceChannel,
          }
          await this.loadSource(role, replacement, { skipHevcRecovery: true, preserveQualityOp: true })
          activeDesc = replacement
          activeGen = this.sourceGeneration[role]
          if (!stillCurrent()) return
          if (wasPlaying) void this.engine.element(role).play().catch(() => {})
          mounted = true
          if (!isHevcRendition(nextStream.videoCodec, nextStream.quality, nextStream.qualities)) {
            const actualLabel = qualityDisplayLabel(nextStream.qualities, nextStream.quality)
            this.notice('warn', `${platformLabel} ${firstFailedLabel} 未正常出画，已自动切换为 ${actualLabel}`)
            return
          }
          break
        }
      } finally {
        this.releaseQualityBusy(role, opId, true)
      }
      if (!mounted) {
        if (stillCurrent() || deniedByAutoSwitchBudget) {
          this.markAutoSwitchRecoveryExhausted(role)
          this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
        }
        return
      }
    }
  }

  /**
   * A buffer that has segments can still give a black picture (codec, a broken init
   * segment). Say so once the source has had time to show a frame, rather than leave a
   * loaded-looking side that never moves.
   */
  private watchPicture(role: SourceRole, generation: number): void {
    const timer = setTimeout(() => {
      if (generation !== this.sourceGeneration[role] || this.disposed) return
      const state = this.engine.getState()[role]
      if (state.status === 'empty' || state.status === 'error' || state.firstFrame) return
      // Waiting for the user to press play is not a broken picture.
      if (state.paused && !this.playingValue) return
      const qualities = state.descriptor?.sourceQualities?.length || state.quality.length
      this.notice('warn', `${roleName(role)}暂未出画面，${qualities > 1 ? '请切换清晰度或重新载入' : '请重新载入'}`)
    }, PICTURE_TIMEOUT_MS)
    this.pictureTimers.add(timer)
    setTimeout(() => this.pictureTimers.delete(timer), PICTURE_TIMEOUT_MS + 1)
  }

  unloadSource(role: SourceRole): void {
    const reevaluateDanmaku = role === this.autoDanmakuRole() || this.automaticDanmakuOrigin() === role
    this.resetLiveDriftRole(role)
    this.invalidateOffsetRequests()
    const wasQuickSwitch = this.mainRoleOwnerValue === 'quick-switch'
    const wasAutoSwitch = this.mainRoleOwnerValue === 'auto-switch'
    this.committedSourceEpoch[role] += 1
    if (role === 'commentary') this.lastExhaustedAutoSwitchEpoch = null
    this.rejectedFallbackIdentity[role] = null
    this.clearRoleErrorRecovery(role)
    this.invalidateAutomaticWork(role)
    this.resetQualityState(role)
    this.rateArbiter.resetRole(role)
    this.liveSealAt[role] = null
    this.bufferReloadRequired.delete(role)
    this.bufferReconnectPending.delete(role)
    this.pendingMediaResetReconcile.delete(role)
    this.clearReconnectCatchup(role)
    this.intentionalExtraLag[role] = 0
    this.pauseLagBaseline[role] = null
    this.lastObservedDiscontinuities[role] = 0
    ++this.sourceGeneration[role]
    this.changingSources.delete(role)
    this.disconnectAutoDanmakuForChange(role, false)
    void apiClient.stopBuffer(role)
    this.bufferStates = { ...this.bufferStates, [role]: null }
    this.engine.unload(role)
    if (role === 'commentary' && wasQuickSwitch) {
      this.activeQuickSwitchToken = null
      this.mainRoleValue = 'official'
      this.mainRoleOwnerValue = 'default'
      this.emptyFallback = null
    } else if (wasAutoSwitch) {
      this.mainRoleValue = 'official'
      this.mainRoleOwnerValue = 'default'
      this.emptyFallback = null
    }
    this.reconcileEmptySlotMainRole()
    if (reevaluateDanmaku) this.syncAutoDanmaku()
    if (role === 'commentary') this.syncDanmakuTimelineCapacity()
    this.applied = { ...this.applied, [role]: 0 }
    this.requestedOffset = offsetFromRewind(this.applied)
    this.notify()
  }

  /** Restart just one producer, then make at most one explicit synchronization attempt. */
  async changeSourceQuality(role: SourceRole, quality: string): Promise<void> {
    const descriptor = this.sourceDescriptor(role)
    const requested = descriptor?.sourceQualities?.find(option => option.id === quality)
    if (this.qualityBusy[role] || !descriptor || !requested || descriptor.sourceQuality === quality) return
    // Cancel any in-flight initial HEVC / YouTube codec check before taking ownership of this role's switch.
    this.cancelHevcRecovery(role)
    this.cancelYoutubeCodecRecovery(role)
    this.youtubeCodecRecovery[role] = null
    // Capture auto-switch constraint BEFORE the manual RPC so an existing 10 s deadline expiring
    // while waiting on the manual switch still bounds any subsequent automatic codec fallback.
    let constrainedByAutoSwitchEpoch: number | null = this.isAutoSwitchCommentaryBudgetActive(role)
      ? this.committedSourceEpoch[role]
      : null
    if (role === 'commentary' && constrainedByAutoSwitchEpoch === null) {
      this.lastExhaustedAutoSwitchEpoch = null
    }
    const opId = ++this.qualityOp[role]
    // Defer invalidating autoSync/playback until the switch actually produces a new buffer generation.
    const initialGeneration = this.sourceGeneration[role]
    const intent = this.playbackIntentRevision
    const wasPlaying = !this.engine.element(role).paused || (this.isSyncHolding(role) && this.playingValue)
    if (!this.acquireQualityBusy(role, opId)) return
    let ownsBusy = true
    const releaseBusy = () => {
      if (!ownsBusy) return
      ownsBusy = false
      this.releaseQualityBusy(role, opId, true)
    }
    try {
      const desiredRetain = normalizeBufferRetentionSeconds(this.settingsValue.bufferRetentionSeconds)
      const currentRetain = descriptor.bufferRetainSeconds
      const nextSwitchRetain = currentRetain !== undefined
        ? (desiredRetain !== currentRetain ? desiredRetain : undefined)
        : (desiredRetain !== DEFAULT_BUFFER_RETENTION_SECONDS ? desiredRetain : undefined)
      const response = nextSwitchRetain !== undefined
        ? await apiClient.switchQuality(role, quality, nextSwitchRetain)
        : await apiClient.switchQuality(role, quality)
      if (initialGeneration !== this.sourceGeneration[role] || this.qualityOp[role] !== opId || this.disposed) return
      if (!response.ok) { this.notice('warn', response.message, response); return }
      if (!response.value.ok) {
        this.notice('warn', response.value.failure.message, response.value.failure)
        return
      }
      const stream = response.value.stream
      const fallbackNoticeFor = (source: typeof stream): string | undefined => {
        if (source.quality === quality) return undefined
        const note = source.notes?.at(-1)?.trim()
        if (note) return note
        const actualLabel = source.qualities?.find(option => option.id === source.quality)?.label
        return actualLabel ? `所选画质不可用，已切换为${actualLabel}` : '所选画质不可用，已保持当前清晰度'
      }
      // If the backend kept the active buffer generation alive (no-op downgrade or staged refusal),
      // refresh quality metadata and warn without disrupting playback, rewind, or autoSync.
      const sameBuffer = stream.url === descriptor.url
        && stream.kind === descriptor.kind
        && (stream.bufferGeneration !== undefined && descriptor.bufferGeneration !== undefined
          ? stream.bufferGeneration === descriptor.bufferGeneration
          : stream.quality !== quality && stream.quality === descriptor.sourceQuality)
        && this.engine.getState()[role].status !== 'error'
      if (sameBuffer) {
        if (!this.isRejectedFallbackIdentity(role, stream.url, stream.bufferGeneration, stream.producerId)) {
          this.rejectedFallbackIdentity[role] = null
        }
        this.engine.patchDescriptor(role, {
          sourceQualities: stream.qualities,
          sourceQuality: stream.quality,
          videoCodec: stream.videoCodec,
          audioCodec: stream.audioCodec,
          bufferGeneration: stream.bufferGeneration,
          ...(stream.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: stream.bufferRetainSeconds } : {}),
          producerId: stream.producerId,
          lowLatency: stream.lowLatency,
        })
        releaseBusy()
        this.notice('warn', fallbackNoticeFor(stream) ?? '所选画质不可用，已保持当前清晰度')
        return
      }
      if (!this.isRejectedFallbackIdentity(role, stream.url, stream.bufferGeneration, stream.producerId)) {
        this.rejectedFallbackIdentity[role] = null
      }
      // A new buffer generation is replacing this role: invalidate prior timing evidence now
      // while preserving auto-switch return ownership across quality switches.
      this.invalidateAutomaticWork(role, {
        preserveAutoSwitchOwnership: true,
        preserveNewerThanGen: stream.bufferGeneration,
      })
      const attach = async (source: typeof stream) => {
        const replacement: MediaDescriptor = {
          ...descriptor,
          url: source.url,
          kind: source.kind,
          label: source.streamerName || !descriptor.streamerName ? source.label : descriptor.label,
          streamerName: source.streamerName ?? descriptor.streamerName,
          displayRoom: source.displayRoom ?? descriptor.displayRoom,
          sourceQualities: source.qualities,
          sourceQuality: source.quality,
          videoCodec: source.videoCodec,
          audioCodec: source.audioCodec,
          bufferGeneration: source.bufferGeneration,
          ...(source.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: source.bufferRetainSeconds } : {}),
          producerId: source.producerId,
          lowLatency: source.lowLatency,
          sourceRoom: source.sourceRoom ?? descriptor.sourceRoom,
          danmakuRoom: source.danmakuRoom ?? descriptor.danmakuRoom,
          sourceChannel: source.channel ?? descriptor.sourceChannel,
        }
        await this.loadSource(role, replacement, {
          skipHevcRecovery: true,
          skipYoutubeCodecRecovery: true,
          preserveQualityOp: true,
        })
        return replacement
      }
      let activeStream = stream
      await attach(activeStream)
      let loadedGeneration = this.sourceGeneration[role]
      const current = () => !this.disposed
        && this.qualityOp[role] === opId
        && loadedGeneration === this.sourceGeneration[role]
        && this.engine.getState()[role].descriptor !== null
      if (!current()) return
      let fallbackNotice = fallbackNoticeFor(activeStream)

      const hasNewerDeferred = (gen?: number, url?: string, producerId?: number): boolean =>
        this.hasNewerPendingIdentity(role, gen, url, producerId)
      // Verify decoded video frame for any actual HEVC rendition on Huya/Bilibili (including
      // downgraded HEVC tiers and third-tier HEVC rollbacks) with a strict switch-attempt bound.
      // Always verify the last mounted HEVC candidate even after switch budget reaches 0.
      if (activeStream.platform === 'huya' || activeStream.platform === 'bilibili') {
        const platformLabel = activeStream.platform === 'huya' ? '虎牙' : '哔哩哔哩'
        const failedHevcIds = new Set<string>()
        let firstFailedLabel: string | undefined
        let switchesMade = 0
        for (;;) {
          if (hasNewerDeferred(activeStream.bufferGeneration)) break
          if (!isHevcRendition(activeStream.videoCodec, activeStream.quality, activeStream.qualities)) break
          const activeOption = activeStream.qualities?.find(option => option.id === activeStream.quality)
            ?? (activeStream.quality === quality ? requested : {
              id: activeStream.quality ?? quality,
              label: qualityDisplayLabel(activeStream.qualities, activeStream.quality, requested.label),
              videoCodec: 'hevc' as const,
            })
          const video = this.engine.element(role)
          if (wasPlaying) void video.play().catch(() => {})
          const controller = new AbortController()
          this.hevcRecoveryAbort[role] = controller
          const picture = await waitForHevcPicture(video, activeOption, controller.signal)
          if (this.hevcRecoveryAbort[role] === controller) this.hevcRecoveryAbort[role] = null
          if (!current()) return
          if (picture) break
          // A newer buffer generation arrived while waiting on this HEVC stream: skip fallback
          // switching on the superseded URL and let releaseBusy() mount the newer generation.
          if (hasNewerDeferred(activeStream.bufferGeneration)) break

          if (activeStream.quality) failedHevcIds.add(activeStream.quality)
          firstFailedLabel ??= activeOption.label
          if (switchesMade >= MAX_HEVC_RECOVERY_ATTEMPTS
            || this.isAutoSwitchCodecRecoveryExhausted(role, constrainedByAutoSwitchEpoch)) {
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
            return
          }
          let activeQualities = activeStream.qualities ?? descriptor.sourceQualities ?? []
          let recoveredStream: typeof stream | undefined
          let yieldedToNewer = false
          while (switchesMade < MAX_HEVC_RECOVERY_ATTEMPTS) {
            const preferred = switchesMade === 0 ? descriptor.sourceQuality : undefined
            const nextTarget = pickHevcFallbackQuality(activeQualities, failedHevcIds, preferred)
            if (!nextTarget) break
            if (this.isAutoSwitchCodecRecoveryExhausted(role, constrainedByAutoSwitchEpoch)) break
            const admittedUnderAutoSwitch = this.isAutoSwitchCommentaryBudgetActive(role)
            const admittedEpoch = this.committedSourceEpoch[role]
            if (admittedUnderAutoSwitch) constrainedByAutoSwitchEpoch = admittedEpoch
            if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role, { forceFault: true })) break
            switchesMade++
            const requestIdentity = {
              producerId: activeStream.producerId,
              url: activeStream.url,
              bufferGeneration: activeStream.bufferGeneration,
            }
            const restored = await apiClient.switchQuality(role, nextTarget)
            if (!current()) return
            if (!restored.ok || !restored.value.ok) {
              failedHevcIds.add(nextTarget)
              continue
            }
            const nextStream = restored.value.stream
            if (hasNewerDeferred(nextStream.bufferGeneration, nextStream.url, nextStream.producerId)) {
              yieldedToNewer = true
              break
            }
            if (!this.checkAutoSwitchCodecPostRpc(role, admittedUnderAutoSwitch, admittedEpoch)) {
              this.rejectLateFallbackCandidate(role, nextStream, requestIdentity)
              this.markAutoSwitchRecoveryExhausted(role, false)
              break
            }
            if (nextStream.qualities?.length) activeQualities = nextStream.qualities
            // Record refused/unavailable target so subsequent recovery hops do not re-request it.
            if (nextStream.quality !== nextTarget) failedHevcIds.add(nextTarget)
            // If backend kept the exact broken HEVC buffer, skip it and try another candidate.
            if (nextStream.quality && failedHevcIds.has(nextStream.quality) && nextStream.url === activeStream.url) {
              failedHevcIds.add(nextTarget)
              continue
            }
            recoveredStream = nextStream
            break
          }
          if (yieldedToNewer) break
          if (!recoveredStream) {
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
            return
          }
          activeStream = recoveredStream
          await attach(activeStream)
          loadedGeneration = this.sourceGeneration[role]
          if (!current()) return
          fallbackNotice = activeStream.quality && activeStream.quality === descriptor.sourceQuality
            ? `${platformLabel} ${firstFailedLabel} 未正常出画，已恢复原清晰度`
            : `${platformLabel} ${firstFailedLabel} 未正常出画，已自动切换为 ${qualityDisplayLabel(activeStream.qualities, activeStream.quality)}`
        }
      }
      if (activeStream.platform === 'youtube' && activeStream.url.includes('/buffer/')) {
        const excludedYoutube = new Set<YouTubeLowBitrateCodec>()
        let firstFailedCodec: YouTubeLowBitrateCodec | undefined
        let ytAttempts = 0
        for (;;) {
          if (hasNewerDeferred(activeStream.bufferGeneration, activeStream.url)) break
          if (!isYoutubeLowBitrateCodec(activeStream.videoCodec)) break
          const currentCodec = activeStream.videoCodec
          const video = this.engine.element(role)
          if (wasPlaying && this.engine.getState()[role].status !== 'error') void video.play().catch(() => {})
          let picture = false
          if (this.engine.getState()[role].status !== 'error') {
            const controller = new AbortController()
            this.youtubeCodecRecoveryAbort[role] = controller
            picture = await this.waitForYoutubePictureOrError(role, controller.signal)
            if (this.youtubeCodecRecoveryAbort[role] === controller) this.youtubeCodecRecoveryAbort[role] = null
            if (!current()) return
          }
          if (picture) break
          if (hasNewerDeferred(activeStream.bufferGeneration, activeStream.url)) break
          excludedYoutube.add(currentCodec)
          firstFailedCodec ??= currentCodec
          if (ytAttempts >= MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS
            || this.isAutoSwitchCodecRecoveryExhausted(role, constrainedByAutoSwitchEpoch)) {
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
            return
          }
          const admittedUnderAutoSwitch = this.isAutoSwitchCommentaryBudgetActive(role)
          const admittedEpoch = this.committedSourceEpoch[role]
          if (admittedUnderAutoSwitch) constrainedByAutoSwitchEpoch = admittedEpoch
          if (!this.admitRoleErrorRecoveryAttemptIfFaulted(role, { forceFault: true })) {
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
            return
          }
          ytAttempts++
          const requestIdentity = {
            producerId: activeStream.producerId,
            url: activeStream.url,
            bufferGeneration: activeStream.bufferGeneration,
          }
          const currentDesc = this.engine.getState()[role].descriptor ?? descriptor
          const target = youtubeFallbackQualityTarget(currentDesc, this.settingsValue)
          const preservedRetain = (activeStream.bufferRetainSeconds ?? currentDesc.bufferRetainSeconds) !== undefined
            && (activeStream.bufferRetainSeconds ?? currentDesc.bufferRetainSeconds) !== DEFAULT_BUFFER_RETENTION_SECONDS
            ? (activeStream.bufferRetainSeconds ?? currentDesc.bufferRetainSeconds)
            : undefined
          const recovered = preservedRetain !== undefined
            ? await apiClient.resolve(
                descriptor.input,
                'youtube',
                role,
                target.quality,
                target.preferAdaptive,
                undefined,
                [...excludedYoutube],
                undefined,
                preservedRetain,
              )
            : await apiClient.resolve(
                descriptor.input,
                'youtube',
                role,
                target.quality,
                target.preferAdaptive,
                undefined,
                [...excludedYoutube],
              )
          if (!current()) return
          if (!recovered.ok || !recovered.value.ok) {
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
            return
          }
          const nextStream = recovered.value.stream
          if (hasNewerDeferred(nextStream.bufferGeneration, nextStream.url, nextStream.producerId)) break
          if (!this.checkAutoSwitchCodecPostRpc(role, admittedUnderAutoSwitch, admittedEpoch)) {
            this.rejectLateFallbackCandidate(role, nextStream, requestIdentity)
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
            return
          }
          if (isYoutubeLowBitrateCodec(nextStream.videoCodec)
            && excludedYoutube.has(nextStream.videoCodec)
            && nextStream.url === activeStream.url
            && nextStream.bufferGeneration === activeStream.bufferGeneration) {
            this.markAutoSwitchRecoveryExhausted(role, false)
            this.notice('warn', 'YouTube 省流编码未正常出画，请尝试在设置中关闭省流编码或重新载入')
            return
          }
          activeStream = nextStream
          await attach(activeStream)
          loadedGeneration = this.sourceGeneration[role]
          if (!current()) return
          const failedName = firstFailedCodec === 'av1' ? 'AV1' : 'VP9'
          fallbackNotice = activeStream.videoCodec === 'vp9'
            ? `YouTube ${failedName} 解码异常，已自动回退到 VP9`
            : `YouTube ${failedName} 解码异常，已自动回退到兼容 H.264`
        }
      }
      if (hasNewerDeferred(activeStream.bufferGeneration, activeStream.url)) {
        releaseBusy()
        return
      }
      if (this.engine.getState()[role].status === 'error') {
        this.notice('warn', '画质切换后播放失败，请重新载入片源')
        return
      }
      const hasBothSources = SOURCE_ROLES.every(item => this.engine.getState()[item].status !== 'empty')
      const shouldPlay = intent === this.playbackIntentRevision ? wasPlaying : this.playingValue
      if (shouldPlay) {
        try {
          await this.engine.element(role).play()
          if (!this.disposed && loadedGeneration === this.sourceGeneration[role]
            && this.playbackIntentRevision !== intent && !this.playingValue) {
            try { this.engine.element(role).pause() } catch { /* ignore */ }
          }
        } catch { this.notice('warn', fallbackNotice ?? (hasBothSources ? '请恢复两路播放后点击「自动对齐」' : '画质已切换，请恢复播放')); return }
      }
      releaseBusy()
      if (fallbackNotice) this.notice('warn', fallbackNotice)
      if (!hasBothSources) {
        if (!fallbackNotice) this.notice('info', '画质已切换')
        return
      }
      const available = await this.waitForQualityFrames(role, loadedGeneration)
      if (this.disposed || loadedGeneration !== this.sourceGeneration[role]) return
      if (!available) {
        this.notice('info', '两路就绪后，请点击「自动对齐」')
        return
      }
      if (SOURCE_ROLES.some((item) => this.engine.element(item).paused)) {
        this.notice('info', '请恢复两路播放后点击「自动对齐」')
        return
      }
      const result = await this.executeSync(false)
      if (!result.applied) this.notice('warn', fallbackNotice ? `${fallbackNotice}；请点击「自动对齐」` : '画质已切换，请点击「自动对齐」')
    } finally {
      releaseBusy()
    }
  }

  private waitForQualityFrames(role: SourceRole, generation: number): Promise<boolean> {
    const ready = () => SOURCE_ROLES.every((item) => this.isSyncReady(item))
    if (ready()) return Promise.resolve(true)
    if (SOURCE_ROLES.some((item) => this.engine.getState()[item].status === 'empty')) return Promise.resolve(false)
    return new Promise((resolve) => {
      const finish = (result: boolean) => { clearTimeout(timer); off(); this.pendingQualityWaits.delete(cancel); resolve(result) }
      const cancel = () => finish(false)
      const timer = setTimeout(cancel, 20_000)
      const off = this.subscribe(() => {
        if (this.disposed || generation !== this.sourceGeneration[role] || ready()) {
          finish(!this.disposed && generation === this.sourceGeneration[role] && ready())
        }
      })
      this.pendingQualityWaits.add(cancel)
    })
  }

  swapRoles(options?: { source?: RoleChangeSource }): void {
    const nextRole: SourceRole = this.mainRoleValue === 'official' ? 'commentary' : 'official'
    this.setMainRole(nextRole, options)
  }

  setMainRole(role: SourceRole, options?: { source?: RoleChangeSource }): void {
    const source = options?.source ?? 'manual'
    if (source === 'quick-switch') {
      if (role === 'commentary') {
        this.enterCameraQuickSwitch()
      } else {
        this.returnCameraQuickSwitch(this.activeQuickSwitchToken)
      }
      return
    }
    if (source === 'auto-switch') {
      if (this.isAutoSwitchSuppressed()) return
      this.mainRoleValue = role
      this.mainRoleOwnerValue = role === 'commentary' ? 'auto-switch' : 'default'
      this.notify()
      return
    }
    if (source === 'empty-fallback') {
      if (this.mainRoleValue === role && this.mainRoleOwnerValue === 'empty-fallback') return
      this.mainRoleValue = role
      this.mainRoleOwnerValue = 'empty-fallback'
      this.notify()
      return
    }
    // Manual takeover: never early-return solely on `mainRoleValue === role`, because manually
    // claiming the current slot must still transfer ownership from auto-switch / quick-switch / fallback.
    const changed = this.mainRoleValue !== role
      || this.mainRoleOwnerValue !== 'manual'
      || this.activeQuickSwitchToken !== null
      || this.emptyFallback !== null
      || this.autoSwitch.autoSwitched
      || this.autoSwitchMutedOfficial
    this.activeQuickSwitchToken = null
    this.emptyFallback = null
    this.clearRoleErrorRecovery('commentary')
    this.cancelActiveAutoSwitchRealign()
    this.autoSwitch.onManualRoleChange(role)
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.releaseAutoSwitchMute()
    this.mainRoleValue = role
    this.mainRoleOwnerValue = 'manual'
    if (changed) this.notify()
  }

  /**
   * Claim the main slot for S5 camera quick-switch, returning an opaque ownership token.
   * Suppresses auto-switch without mutating audio (except releasing any prior auto-switch mute).
   */
  enterCameraQuickSwitch(): number | null {
    if (this.disposed) return null
    if (this.mainRoleOwnerValue === 'quick-switch' && this.activeQuickSwitchToken !== null) {
      return this.activeQuickSwitchToken
    }
    const token = ++this.quickSwitchTokenSeq
    this.activeQuickSwitchToken = token
    this.emptyFallback = null
    this.clearRoleErrorRecovery('commentary')
    this.cancelActiveAutoSwitchRealign()
    this.autoSwitch.onExternalTakeover()
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.releaseAutoSwitchMute()
    this.mainRoleValue = 'commentary'
    this.mainRoleOwnerValue = 'quick-switch'
    this.notify()
    return token
  }

  /** Return from S5 camera quick-switch to official ONLY if `token` still owns quick-switch. */
  returnCameraQuickSwitch(token: number | null): boolean {
    if (token === null || this.activeQuickSwitchToken !== token || this.mainRoleOwnerValue !== 'quick-switch') {
      return false
    }
    this.activeQuickSwitchToken = null
    this.emptyFallback = null
    this.mainRoleValue = 'official'
    this.mainRoleOwnerValue = 'default'
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.autoSwitch.clearTimers()
    this.reconcileEmptySlotMainRole()
    this.notify()
    return true
  }

  /** Release S5 quick-switch ownership without forcing a role change (e.g. on timeout or unmount). */
  releaseCameraQuickSwitch(token: number | null, nextOwner: 'default' | 'manual' = 'default'): boolean {
    if (token === null || this.activeQuickSwitchToken !== token || this.mainRoleOwnerValue !== 'quick-switch') {
      return false
    }
    this.activeQuickSwitchToken = null
    this.mainRoleOwnerValue = nextOwner
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.autoSwitch.clearTimers()
    this.reconcileEmptySlotMainRole()
    this.notify()
    return true
  }

  setSecondaryPreviewPopoutOpen(open: boolean): void {
    if (this.disposed || this.secondaryPreviewPopoutOpen === open) return
    this.secondaryPreviewPopoutOpen = open
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.autoSwitch.clearTimers()
    this.notify()
  }

  isSecondaryPreviewPopoutOpen(): boolean {
    return this.secondaryPreviewPopoutOpen
  }

  setAutoSwitchCommentary(enabled: boolean): void {
    const wasEnabled = this.settingsValue.autoSwitchCommentary
    this.updateSettings({ autoSwitchCommentary: enabled })
    if (!enabled && !wasEnabled && (
      this.autoSwitch.autoSwitched
      || this.autoSwitchMutedOfficial
      || this.mainRoleOwnerValue === 'auto-switch'
      || this.activeAutoSwitchRealign !== null
    )) {
      this.onAutoSwitchDisabled()
    }
    this.notify()
  }

  // ---------------------------------------------------------------- playback

  async setPlaying(playing: boolean): Promise<void> {
    const wasPlaying = this.playingValue
    this.cancelPeerSyncWait(false)
    if (this.activeSyncHold) {
      // Explicit user playback control wins immediately without racing play() and
      // without revoking auto-apply authorization on normal pause/resume.
      this.abortActiveSyncHold(false, 'cancelled')
      this.autoSync.interrupt(false)
    }
    const now = this.monotonicNow()
    let previousPausedAt: Record<SourceRole, number | null> | null = null
    if (!playing) {
      this.drift.hold()
      this.abortReconnectCatchupWait()
      this.clearReconnectCatchup()
      if (wasPlaying) {
        for (const role of SOURCE_ROLES) {
          const behind = this.currentLiveBehind(role)
          this.pauseLagBaseline[role] = behind !== null
            ? { generation: this.sourceGeneration[role], behind }
            : null
        }
      }
      for (const role of SOURCE_ROLES) {
        if (this.roleLiveTarget(role) !== null) {
          this.pausedAtMs[role] ??= now
        }
      }
      this.resetAutoSwitchObservation(now, 0)
      this.suspendLiveDrift(0, false)
      this.cancelManualNudge()
      this.emitManualIntervention('pause')
    } else {
      previousPausedAt = { official: this.pausedAtMs.official, commentary: this.pausedAtMs.commentary }
      const holdbackRoles: SourceRole[] = []
      for (const role of SOURCE_ROLES) {
        const pausedAt = this.pausedAtMs[role]
        this.pausedAtMs[role] = null
        if (pausedAt !== null && now - pausedAt >= LIVE_DRIFT_PAUSE_HOLDBACK_MS && this.roleLiveTarget(role) !== null) {
          holdbackRoles.push(role)
        }
      }
      if (holdbackRoles.length > 0) {
        this.markLiveDriftManualHoldback(holdbackRoles)
      } else {
        this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
      }
      this.autoSwitchEpoch += 1
      this.lastAcceptedSceneGuard = null
      this.sceneEvidenceNotBeforeWall = Math.max(this.sceneEvidenceNotBeforeWall, now)
      this.autoSwitch.clearTimers()
    }
    ++this.playbackIntentRevision
    this.playingValue = playing
    await this.engine.setPlaying(playing)
    const state = this.engine.getState()
    if (playing && !this.disposed) {
      for (const role of SOURCE_ROLES) {
        const baseline = this.pauseLagBaseline[role]
        if (!baseline) continue
        if (baseline.generation !== this.sourceGeneration[role] || state[role].status !== 'ready') {
          this.pauseLagBaseline[role] = null
          continue
        }
        if (state[role].paused) continue
        this.pauseLagBaseline[role] = null
        const behindNow = this.currentLiveBehind(role)
        if (behindNow !== null) {
          const added = Math.max(0, behindNow - baseline.behind)
          if (added > 0.2) {
            this.intentionalExtraLag[role] = Math.round((this.intentionalExtraLag[role] + added) * 1000) / 1000
          }
          this.clampIntentionalExtraLag(role)
        }
      }
    }
    // An autoplay refusal leaves the element paused; reporting "playing" would leave the
    // button in a state the user cannot correct.
    const stuck = SOURCE_ROLES.filter(
      (role) => state[role].status === 'ready' && state[role].paused,
    )
    if (playing && stuck.length > 0) {
      this.playingValue = false
      for (const role of stuck) {
        if (this.roleLiveTarget(role) !== null) {
          this.pausedAtMs[role] = previousPausedAt?.[role] ?? now
        }
      }
    }
    this.notify()
  }

  togglePlaying(): Promise<void> {
    return this.setPlaying(!this.playingValue)
  }

  /** True when both streams are ready and carrying an active manual or verified alignment. */
  isPairAligned(): boolean {
    const media = this.engine.getState()
    if (media.official.status !== 'ready' || media.commentary.status !== 'ready') return false
    const offset = offsetFromRewind(this.applied)
    const autoLocked = this.autoSync.phase === 'done' && this.autoSync.autoApplyAuthorized
      && this.autoSync.result?.applied === true && !this.autoSync.result.dryRun
    return autoLocked || Math.abs(offset) >= 0.05 || Math.abs(this.requestedOffset) >= 0.05
  }

  private sealElapsedSeconds(role: SourceRole, bufferedEnd: number | null, seekableEnd: number | null): number | null {
    const now = this.now()
    const candidate = Math.max(
      seekableEnd != null && Number.isFinite(seekableEnd) ? seekableEnd : Number.NEGATIVE_INFINITY,
      bufferedEnd != null && Number.isFinite(bufferedEnd) ? bufferedEnd : Number.NEGATIVE_INFINITY,
    )
    if (!Number.isFinite(candidate)) return null
    const existing = this.liveSealAt[role]
    if (!existing || candidate < existing.tail - 1 || candidate > existing.tail + 0.05) {
      this.liveSealAt[role] = { tail: candidate, at: now }
      return 0
    }
    return Math.max(0, (now - existing.at) / 1000)
  }

  private liveTargetOptions(role: SourceRole, currentTime: number | null, includeSealPhase = true): LiveSyncTargetOptions {
    const state = this.engine.getState()[role]
    const video = this.engine.element(role)
    const bufferedEnd = currentBufferedEnd(video)
    const seekableEnd = state.timebase?.kind === 'live' ? state.timebase.seekableEnd : null
    return {
      bufferedEnd,
      livePosition: this.engine.livePosition(role),
      currentTime,
      localBuffer: Boolean(state.descriptor?.url.includes('/buffer/')),
      segmentDuration: state.segmentDuration,
      partTargetSeconds: state.partTargetDuration,
      ...(includeSealPhase ? { sealElapsedSeconds: this.sealElapsedSeconds(role, bufferedEnd, seekableEnd) } : {}),
    }
  }

  /** Real buffered live target for one role; null for VOD or unready media. */
  roleLiveTarget(role: SourceRole): number | null {
    const snap = this.engine.snapshot(role)
    if (!snap?.ready || snap.timebase.kind !== 'live') return null
    return liveSyncTarget(snap.timebase, this.liveTargetOptions(role, snap.currentTime, true))
  }

  /**
   * Static buffered live target (without inter-seal wall-clock extrapolation) used for
   * unplanned lag tracking and automatic reconnect catch-up so recovery seeks keep the
   * full safety margin behind the sealed tail and never jitter across segment seals.
   */
  private roleStaticLiveTarget(role: SourceRole): number | null {
    const snap = this.engine.snapshot(role)
    if (!snap?.ready || snap.timebase.kind !== 'live') return null
    return liveSyncTarget(snap.timebase, this.liveTargetOptions(role, snap.currentTime, false))
  }

  private suspendLiveDrift(cooldownMs = 0, notify = false): boolean {
    const changed = this.liveDrift.suspend(this.monotonicNow(), cooldownMs)
    const wasRateActive = this.rateArbiter.isLiveDriftActive()
    this.rateArbiter.clearLiveDrift()
    if (changed || wasRateActive) {
      this.autoSwitch.clearTimers()
      if (notify) this.notify()
      return true
    }
    return false
  }

  private resetLiveDriftRole(role: SourceRole, notify = false): void {
    this.pausedAtMs[role] = null
    const wasLockstep = this.liveDrift.currentMode === 'lockstep'
    const changed = this.liveDrift.resetRole(role)
    const wasRateActive = wasLockstep ? this.rateArbiter.isLiveDriftActive() : this.rateArbiter.isLiveDriftActive(role)
    if (wasLockstep || this.liveDrift.currentMode === 'idle') {
      this.rateArbiter.clearLiveDrift()
    } else {
      this.rateArbiter.clearLiveDrift(role)
    }
    if (changed || wasRateActive) {
      this.autoSwitch.clearTimers()
      if (notify) this.notify()
    }
  }

  private markLiveDriftManualHoldback(roles: readonly SourceRole[]): void {
    if (roles.length === 0) return
    const changed = this.liveDrift.markManualHoldback(roles)
    if (this.liveDrift.currentMode === 'idle') {
      this.rateArbiter.clearLiveDrift()
    } else {
      for (const role of roles) this.rateArbiter.clearLiveDrift(role)
    }
    if (changed) this.autoSwitch.clearTimers()
  }

  private maybeRecalibrateAfterAlignedLiveJump(linked: GroupShiftResult): void {
    if (
      !linked.ok
      || Math.abs(linked.interStreamDrift) <= 0.15
      || this.disposed
      || this.suspended
      || this.pipPresentationReduced
      || !this.isPairAligned()
      || !this.autoSync.autoApplyAuthorized
      || this.autoSync.isRunning
    ) return
    void this.executeSync(false)
  }

  private evaluateLiveDrift(
    at: number,
    timerLateMs: number,
    samples: Record<SourceRole, ReturnType<MediaEngine['playbackSample']>>,
    media: EngineState,
    observationEnabled: boolean,
  ): void {
    const peerGroupActive = Math.abs(this.rateArbiter.snapshot().peerGroupRate - 1) >= 1e-4
    const globalPerfSuspended = timerLateMs >= 1000
    const globallySuspended = !observationEnabled
      || this.disposed
      || this.suspended
      || !this.playingValue
      || this.pipPresentationReduced
      || this.peerSyncActive
      || this.peerWaitHold !== null
      || peerGroupActive
      || this.castActive
      || this.autoSync.isRunning
      || this.autoSync.isActive
      || this.autoSync.isRateNudging
      || this.activeSyncHold !== null
      || this.localNudgeOwner === 'audio-drift'
      || (this.settingsValue.recognitionMode === 'audio'
        && this.settingsValue.autoSyncEnabled
        && this.autoSync.autoApplyAuthorized
        && this.drift.locked
        && !this.audioSampler?.usesSourceClock)
      || this.manualNudge !== null
      || this.offsetDrain !== null
      || this.pendingOffset !== null
      || this.automaticSeek !== null
      || this.activeOffsetSeek !== null
      || this.activePlaybackSeek !== null
      || this.playbackPending > 0
      || this.syncingLiveForAlign
      || this.reconnectCatchupActive
      || this.reconnectCatchupInFlight.size > 0
      || this.changingSources.size > 0
      || this.revivingBuffer.size > 0
      || SOURCE_ROLES.some(role => this.qualityBusy[role])
      || this.playbackRecovery !== null
      || this.reconnectPending
      || this.progress.episode !== null
      || SOURCE_ROLES.some(role => this.progress.stalled[role])
      || globalPerfSuspended

    const roleInput = (role: SourceRole): LiveDriftRoleInput => {
      const state = media[role]
      const snap = this.engine.snapshot(role)
      const video = this.engine.element(role)
      const isLive = Boolean(state.status === 'ready' && state.isLive && snap?.ready && snap.timebase.kind === 'live')
      const smoothness = this.diagnostics.smoothness(role)
      const stallSummary = this.diagnostics.summary(role)
      const recentLocalStall = Boolean(
        stallSummary
        && (stallSummary.category === 'playback' || stallSummary.category === 'thread')
        && (
          stallSummary.ongoing
          || (stallSummary.endedAt != null && at - stallSummary.endedAt >= 0 && at - stallSummary.endedAt < LIVE_DRIFT_PERF_BACKOFF_MS)
        ),
      )
      const perfConstrained = smoothness?.kind === 'frame-drops'
        || smoothness?.kind === 'thread-busy'
        || smoothness?.kind === 'media-stalled'
        || recentLocalStall
      const eligible = isLive
        && !this.isRoleInCommercialBreak(role)
        && !video.paused
        && !video.seeking
        && !video.ended
        && video.readyState >= 3
        && !samples[role].busy
        && this.diagnosticProgress[role].episode === null
        && !this.diagnosticProgress[role].stalled[role]
      if (!isLive || !snap?.ready || snap.timebase.kind !== 'live') {
        return {
          eligible: false,
          isLive: false,
          perfConstrained,
          lagSeconds: null,
          bufferAheadSeconds: null,
          starveFloorSeconds: 1.5,
        }
      }
      const options = this.liveTargetOptions(role, null, true)
      const target = liveSyncTarget(snap.timebase, options)
      const lagSeconds = target !== null && Number.isFinite(video.currentTime)
        ? Math.max(0, target - video.currentTime)
        : null
      const bufferedEnd = options.bufferedEnd ?? null
      const bufferAheadSeconds = bufferedEnd !== null && Number.isFinite(video.currentTime)
        ? Math.max(0, bufferedEnd - video.currentTime)
        : null
      return {
        eligible,
        isLive: true,
        perfConstrained,
        lagSeconds,
        bufferAheadSeconds,
        starveFloorSeconds: liveCatchupFloorSeconds(options),
      }
    }

    const roles = {
      official: roleInput('official'),
      commentary: roleInput('commentary'),
    }
    const pairAligned = this.isPairAligned()
    const bothLive = roles.official.isLive && roles.commentary.isLive
    const decision = this.liveDrift.step({
      nowMs: this.monotonicNow(),
      enabled: this.settingsValue.liveAutoDriftCatchup,
      globallySuspended,
      globalPerfSuspended,
      pairAligned,
      bothLive,
      roles,
    })

    for (const role of SOURCE_ROLES) {
      this.rateArbiter.setRoleLiveDrift(role, decision.rates[role])
    }

    let rewindCleared = false
    if (!pairAligned && decision.completedRoles.length > 0) {
      const bothReady = media.official.status === 'ready' && media.commentary.status === 'ready'
      if (!bothReady) {
        for (const role of decision.completedRoles) {
          if (this.applied[role] !== 0) {
            this.applied = { ...this.applied, [role]: 0 }
            rewindCleared = true
          }
        }
      } else if (
        bothLive
        && !this.liveDrift.isActive
        && roles.official.lagSeconds !== null && roles.official.lagSeconds <= LIVE_EDGE_TOLERANCE_SECONDS
        && roles.commentary.lagSeconds !== null && roles.commentary.lagSeconds <= LIVE_EDGE_TOLERANCE_SECONDS
      ) {
        if (this.applied.official !== 0 || this.applied.commentary !== 0) {
          this.applied = { official: 0, commentary: 0 }
          rewindCleared = true
        }
      } else {
        const candidate: AppliedRewind = { ...this.applied }
        for (const role of decision.completedRoles) candidate[role] = 0
        if (Math.abs(offsetFromRewind(candidate)) < 0.05) {
          if (candidate.official !== this.applied.official || candidate.commentary !== this.applied.commentary) {
            this.applied = candidate
            rewindCleared = true
          }
        }
      }
      if (rewindCleared) {
        this.requestedOffset = offsetFromRewind(this.applied)
      }
    }
    if (decision.completedRoles.length > 0) {
      for (const role of decision.completedRoles) {
        if (!pairAligned) this.intentionalExtraLag[role] = 0
        this.clampIntentionalExtraLag(role)
      }
    }

    if (decision.changed || rewindCleared) {
      if (decision.changed) this.autoSwitch.clearTimers()
      this.notify()
    }
  }

  /** Manual playback navigation also invalidates automatic sync and updates its bookkeeping. */
  seekPlayback(role: SourceRole, deltaSeconds: number, options: { internal?: boolean } = {}): Promise<boolean> {
    if (!Number.isFinite(deltaSeconds) || Math.abs(deltaSeconds) > 86_400) return Promise.resolve(false)
    if (!options.internal) {
      this.emitManualIntervention('seek')
      if (deltaSeconds < -0.05 && this.roleLiveTarget(role) !== null) {
        this.markLiveDriftManualHoldback([role])
      }
    }
    return this.navigatePlayback(role, deltaSeconds, options)
  }
  /** Linked keyboard seek (← / →) or internal cast-follow seek: moves both streams together so an aligned pair stays aligned. */
  seekLinkedPlayback(
    deltaSeconds: number,
    options: { internal?: boolean; silentAtEdge?: boolean } = {},
  ): Promise<boolean> {
    if (!Number.isFinite(deltaSeconds) || Math.abs(deltaSeconds) > 86_400 || Math.abs(deltaSeconds) < 0.001) {
      return Promise.resolve(false)
    }
    if (!options.internal) {
      this.emitManualIntervention('seek')
      if (deltaSeconds < -0.05) {
        const liveRoles = SOURCE_ROLES.filter(role => this.roleLiveTarget(role) !== null)
        if (liveRoles.length > 0) this.markLiveDriftManualHoldback(liveRoles)
      }
    }
    const media = this.engine.getState()
    const officialLoaded = media.official.status !== 'empty' && Boolean(this.engine.snapshot('official')?.ready)
    const commentaryLoaded = media.commentary.status !== 'empty' && Boolean(this.engine.snapshot('commentary')?.ready)
    if (officialLoaded && commentaryLoaded) return this.navigateLinkedPlayback(deltaSeconds, options)
    const singleRole: SourceRole | null = media[this.mainRoleValue].status !== 'empty'
      ? this.mainRoleValue
      : SOURCE_ROLES.find(role => media[role].status !== 'empty') ?? null
    return singleRole ? this.navigatePlayback(singleRole, deltaSeconds, options) : Promise.resolve(false)
  }
  /** A point picked on the time line, kept in the same bookkeeping as a relative seek. */
  seekPlaybackTo(role: SourceRole, target: number): Promise<boolean> {
    if (!Number.isFinite(target)) return Promise.resolve(false)
    this.emitManualIntervention('seek')
    const before = this.engine.snapshot(role)
    if (before?.ready && before.timebase.kind === 'live' && target < before.currentTime - 0.5) {
      this.markLiveDriftManualHoldback([role])
    }
    return this.navigatePlayback(role, { to: target })
  }
  /**
   * Immediate live catch-up ("追新"):
   * - Single / unaligned (or independent): jumps every lagging live stream immediately to its safe live target.
   * - Paired & aligned: jumps both live streams forward together by their shared headroom, preserving
   *   alignment and triggering silent micro-recalibration if keyframe landing introduces > 0.15 s drift.
   */
  syncPlaybackToLive(
    _role: SourceRole = this.mainRoleValue,
    options: { immediate?: boolean; independent?: boolean; preserveRecovery?: boolean } = {},
  ): Promise<boolean> {
    return this.syncPlaybackToLiveDetailed(_role, options).then(result => result.synced)
  }

  private syncPlaybackToLiveDetailed(
    _role: SourceRole = this.mainRoleValue,
    options: { immediate?: boolean; independent?: boolean; preserveRecovery?: boolean } = {},
  ): Promise<{ synced: boolean; unclean: boolean }> {
    this.emitManualIntervention('live-sync')
    if (this.disposed || this.playbackPending >= 32) return Promise.resolve({ synced: false, unclean: false })
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup()
    const requestedIndependent = Boolean(options.independent)

    // When playback navigation, an offset drain, or an automatic seek is already in flight,
    // serialize this takeover inside a single `playbackDrain` slot so predecessors settle and
    // commit before we read `isPairAligned()`, live gaps, or clear/preserve alignment.
    if (this.playbackPending > 0 || this.offsetDrain !== null || this.automaticSeek !== null) {
      const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
      const intent = this.playbackIntentRevision
      this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
      this.cancelManualNudge(false)
      if (!options.preserveRecovery) this.playbackRecovery = null
      this.resetPlaybackObservation()
      this.autoSync.cancel(requestedIndependent)
      const automatic = this.automaticSeek
      const activeOffset = this.activeOffsetSeek
      const offsets = this.offsetDrain
      const activePlayback = this.activePlaybackSeek
      this.invalidateOffsetRequests()
      const takeoverRevision = ++this.autoRequestRevision
      const offsetRevision = this.manualOffsetRevision
      this.notify()
      ++this.playbackPending
      let alignedJumpResult: GroupShiftResult | null = null
      const stale = (): boolean =>
        this.disposed
        || this.suspended
        || takeoverRevision !== this.autoRequestRevision
        || offsetRevision !== this.manualOffsetRevision
        || intent !== this.playbackIntentRevision
        || (Boolean(options.independent) && SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role]))
      const operation = this.playbackDrain.then(async (): Promise<{ synced: boolean; unclean: boolean }> => {
        if (automatic) {
          await automatic.settled
          const res = automatic.commit(true)
          if (!res.clean) this.playbackDrainClean = false
          if (res.committed && !this.disposed && offsetRevision === this.manualOffsetRevision
            && !this.pendingOffset && !this.offsetDrain) {
            this.requestedOffset = offsetFromRewind(this.applied)
            this.notify()
          }
        }
        if (activeOffset) {
          await activeOffset.settled
          if (!activeOffset.commit(true).clean) this.playbackDrainClean = false
        }
        if (offsets && !(await offsets)) this.playbackDrainClean = false
        if (activePlayback) {
          await activePlayback.settled
          if (!activePlayback.commit(true).clean) this.playbackDrainClean = false
        }
        if (stale()) return { synced: false, unclean: false }
        const predecessorsClean = this.playbackDrainClean
        this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
        this.cancelManualNudge(false)

        const independent = requestedIndependent || !predecessorsClean
        if (!independent && this.isPairAligned()) {
          const targetO = this.roleLiveTarget('official')
          const targetC = this.roleLiveTarget('commentary')
          if (targetO === null || targetC === null) {
            this.notify()
            return { synced: false, unclean: false }
          }
          this.liveDrift.clearManualHoldback(['official', 'commentary'])
          const gapO = Math.max(0, targetO - this.engine.element('official').currentTime)
          const gapC = Math.max(0, targetC - this.engine.element('commentary').currentTime)
          const sharedGap = Math.min(gapO, gapC)
          if (sharedGap <= 0.15) {
            this.notify()
            return { synced: false, unclean: false }
          }
          const linked = await this.runLinkedPlaybackInner(sharedGap, {
            silentAtEdge: true,
            generations,
            offsetRevision,
          })
          alignedJumpResult = linked
          return { synced: linked.ok, unclean: false }
        }

        this.autoSync.cancel(true)
        const candidateRoles = SOURCE_ROLES.filter(candidate => this.roleLiveTarget(candidate) !== null)
        if (candidateRoles.length === 0) {
          this.notify()
          return { synced: false, unclean: !predecessorsClean }
        }
        this.liveDrift.clearManualHoldback(candidateRoles)
        const entries = candidateRoles.map(candidate => {
          const target = this.roleLiveTarget(candidate)!
          return { role: candidate, gap: Math.max(0, target - this.engine.element(candidate).currentTime) }
        })
        const lagging = entries.filter(entry => entry.gap > 0.15)
        if (lagging.length === 0) {
          if (!predecessorsClean || candidateRoles.some(candidate => this.timelineStampFor(candidate).seeking)) {
            this.notify()
            return { synced: false, unclean: true }
          }
          if (independent) {
            for (const candidate of candidateRoles) {
              this.intentionalExtraLag[candidate] = 0
              this.pauseLagBaseline[candidate] = null
              if (this.applied[candidate] !== 0) {
                this.applied = { ...this.applied, [candidate]: 0 }
              }
            }
            this.requestedOffset = offsetFromRewind(this.applied)
          } else {
            this.reconcileImpossibleLiveRewind(candidateRoles, 2)
          }
          this.notify()
          return { synced: false, unclean: false }
        }
        const laggingRoles = lagging.map(entry => entry.role)
        const live = await this.runLiveRolesInner(independent ? candidateRoles : laggingRoles, {
          clearUnmovedApplied: independent && predecessorsClean,
          requireAllUnchanged: Boolean(options.independent),
          generations,
          intent,
          requestRevision: takeoverRevision,
          offsetRevision,
        })
        const predecessorCoveredByCleanSeek = live.synced && live.plannedCount === SOURCE_ROLES.length
        const unclean = live.unclean || (!predecessorsClean && !predecessorCoveredByCleanSeek)
        if (unclean) this.playbackDrainClean = false
        else if (predecessorCoveredByCleanSeek) this.playbackDrainClean = true
        return { synced: live.synced, unclean }
      }).finally(() => {
        if (--this.playbackPending === 0) this.playbackDrainClean = true
      })
      this.playbackDrain = operation.catch(() => {})
      return operation.then(result => {
        if (alignedJumpResult) this.maybeRecalibrateAfterAlignedLiveJump(alignedJumpResult)
        return result
      })
    }

    const hadManualNudge = this.manualNudge !== null
    const hadLiveDrift = this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    const independent = requestedIndependent
    if (!independent && this.isPairAligned()) {
      const targetO = this.roleLiveTarget('official')
      const targetC = this.roleLiveTarget('commentary')
      if (targetO === null || targetC === null) {
        // Mixed VOD + live pair is aligned: jumping only the live side would break the active offset.
        if (hadLiveDrift || hadManualNudge) this.notify()
        return Promise.resolve({ synced: false, unclean: false })
      }
      this.liveDrift.clearManualHoldback(['official', 'commentary'])
      const gapO = Math.max(0, targetO - this.engine.element('official').currentTime)
      const gapC = Math.max(0, targetC - this.engine.element('commentary').currentTime)
      const sharedGap = Math.min(gapO, gapC)
      if (sharedGap <= 0.15) {
        if (hadLiveDrift || hadManualNudge) this.notify()
        return Promise.resolve({ synced: false, unclean: false })
      }
      return this.navigateLinkedPlaybackDetailed(sharedGap, { silentAtEdge: true }).then(linked => {
        this.maybeRecalibrateAfterAlignedLiveJump(linked)
        return { synced: linked.ok, unclean: false }
      })
    }
    const candidateRoles = SOURCE_ROLES.filter(candidate => this.roleLiveTarget(candidate) !== null)
    if (candidateRoles.length === 0) {
      if (hadLiveDrift || hadManualNudge) this.notify()
      return Promise.resolve({ synced: false, unclean: false })
    }
    this.liveDrift.clearManualHoldback(candidateRoles)

    const entries = candidateRoles.map(candidate => {
      const target = this.roleLiveTarget(candidate)!
      return { role: candidate, gap: Math.max(0, target - this.engine.element(candidate).currentTime) }
    })
    const lagging = entries.filter(entry => entry.gap > 0.15)
    if (lagging.length === 0) {
      if (candidateRoles.some(candidate => this.timelineStampFor(candidate).seeking)) {
        if (independent) {
          this.invalidateOffsetRequests()
          this.autoSync.cancel(true)
          ++this.autoRequestRevision
        }
        if (independent || hadLiveDrift || hadManualNudge) this.notify()
        return Promise.resolve({ synced: false, unclean: true })
      }
      if (independent) {
        this.invalidateOffsetRequests()
        this.autoSync.cancel(true)
        ++this.autoRequestRevision
        for (const candidate of candidateRoles) {
          this.intentionalExtraLag[candidate] = 0
          this.pauseLagBaseline[candidate] = null
          if (this.applied[candidate] !== 0) {
            this.applied = { ...this.applied, [candidate]: 0 }
          }
        }
        this.requestedOffset = offsetFromRewind(this.applied)
        this.notify()
      } else {
        const reconciled = this.reconcileImpossibleLiveRewind(candidateRoles, 2)
        if (reconciled || hadLiveDrift || hadManualNudge) {
          this.notify()
        }
      }
      return Promise.resolve({ synced: false, unclean: false })
    }

    const laggingRoles = lagging.map(entry => entry.role)
    return this.navigateLiveRolesDetailed(independent ? candidateRoles : laggingRoles, {
      clearUnmovedApplied: independent,
      requireAllUnchanged: Boolean(options.independent),
      preserveRecovery: Boolean(options.preserveRecovery),
    })
  }
  returnPlaybackToLive(role: SourceRole): Promise<boolean> { return this.syncPlaybackToLive(role) }
  /** Native PiP owns presentation; stop expensive recognition while the opt-in mode is active and no secondary popout needs live sync. */
  setPresentationReduced(reduced: boolean): void {
    if (this.disposed || this.pipLowPowerRequested === reduced) return
    this.pipLowPowerRequested = reduced
    this.applyEffectivePresentationReduced()
  }
  /** Keep secondary video observation and frame sync active whenever the secondary preview popout is open. */
  setSecondaryPopoutActive(active: boolean): void {
    if (this.disposed || this.secondaryPopoutActive === active) return
    this.secondaryPopoutActive = active
    this.applyEffectivePresentationReduced()
  }
  private applyEffectivePresentationReduced(): void {
    const reduced = this.pipLowPowerRequested && !this.secondaryPopoutActive
    if (this.disposed || this.pipPresentationReduced === reduced) return
    this.pipPresentationReduced = reduced
    this.resetPlaybackObservation()
    if (reduced) {
      this.abortReconnectCatchupWait()
      this.clearReconnectCatchup()
      this.suspendLiveDrift(0, false)
      this.cancelManualNudge(false)
      this.stopScheduler()
      this.autoSync.cancel(false)
    } else {
      if (this.settingsValue.autoSyncEnabled) this.startScheduler()
    }
    this.notify()
  }

  /** Track whether the enhanced PiP window currently owns playback audio. */
  setPipAudioOwner(owner: 'main' | 'pip'): void {
    if (this.disposed) return
    this.pipAudioOwnerRevision += 1
    this.pipAudioOwnerPhase = this.enhancedPipPhase
    this.setPipAudioOwnerInternal(owner)
  }

  private setPipAudioOwnerInternal(owner: 'main' | 'pip'): void {
    if (this.disposed) return
    if (this.pipAudioOwnerValue === owner) return
    this.pipAudioOwnerValue = owner
    this.notify()
  }

  private isEnhancedPipSuppressed(): boolean {
    return this.enhancedPipPhase === 'unknown'
      || this.enhancedPipPhase === 'opening'
      || this.enhancedPipPhase === 'ready'
  }

  private enforceEnhancedPipInvariant(): void {
    if (
      (this.enhancedPipPhase === 'opening' || this.enhancedPipPhase === 'ready')
      && this.pipAudioOwnerPhase !== this.enhancedPipPhase
    ) {
      this.pipAudioOwnerPhase = 'unknown'
      if (this.pipAudioOwnerValue !== 'pending') {
        this.pipAudioOwnerValue = 'pending'
        this.notify()
      }
    }
  }

  private handleLivePipPush(raw: Record<string, unknown>): void {
    const value = raw as { phase?: unknown; options?: { lowPower?: unknown } }
    const nextPhase = extractEnhancedPipPhase(raw)
    const nextOwner = extractPipAudioOwner(raw)
    const wasSuppressed = this.isEnhancedPipSuppressed()

    if (nextPhase !== null) {
      this.enhancedPipPhase = nextPhase
      this.pipPhaseRevision += 1
      this.setPresentationReduced(nextPhase === 'ready' && value.options?.lowPower === true)
    } else if (value.phase !== undefined) {
      this.setPresentationReduced(false)
    }

    if (nextOwner !== null) {
      this.pipAudioOwnerRevision += 1
      this.pipAudioOwnerPhase = nextPhase ?? this.enhancedPipPhase
      this.setPipAudioOwnerInternal(nextOwner)
    }

    this.enforceEnhancedPipInvariant()
    if (
      this.activeSyncHold
      && (this.enhancedPipPhase === 'opening' || this.enhancedPipPhase === 'ready' || this.pipAudioOwnerValue === 'pip')
    ) {
      this.abortActiveSyncHold(true, 'cancelled')
      this.autoSync.interrupt(true)
    }
    if (wasSuppressed !== this.isEnhancedPipSuppressed()) {
      this.autoSwitchEpoch += 1
      this.lastAcceptedSceneGuard = null
      this.autoSwitch.clearTimers()
    }
  }

  private queryEnhancedPip(options: { force?: boolean } = {}): void {
    if (this.disposed || !hasDesktopBridge()) return
    const now = this.monotonicNow()
    if (!options.force) {
      if (this.pipQueryInFlight) return
      if (now - this.lastPipQueryAt < PIP_QUERY_RETRY_INTERVAL_MS) return
    }
    if (this.pipUnsettledIpcCount >= MAX_UNSETTLED_PIP_IPC) return

    this.pipQueryInFlight = true
    this.pipUnsettledIpcCount += 1
    this.lastPipQueryAt = now
    const querySeq = ++this.pipQuerySeq
    const phaseRevAtStart = this.pipPhaseRevision
    const ownerRevAtStart = this.pipAudioOwnerRevision
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      if (querySeq === this.pipQuerySeq) {
        this.pipQueryInFlight = false
      }
    }, PIP_QUERY_TIMEOUT_MS)

    const finishQuery = (): void => {
      clearTimeout(timer)
      this.pipUnsettledIpcCount = Math.max(0, this.pipUnsettledIpcCount - 1)
      if (querySeq === this.pipQuerySeq) {
        this.pipQueryInFlight = false
      }
    }

    void apiClient.feature('getEnhancedPip', undefined).then(result => {
      finishQuery()
      if (this.disposed || timedOut || querySeq !== this.pipQuerySeq) return
      if (!result?.ok) {
        if (
          ownerRevAtStart === this.pipAudioOwnerRevision
          && this.enhancedPipPhase !== 'ready'
          && this.enhancedPipPhase !== 'opening'
        ) {
          this.pipAudioOwnerPhase = this.enhancedPipPhase
          this.setPipAudioOwnerInternal('main')
        }
        return
      }
      this.applyPipQueryReply(result.value, phaseRevAtStart, ownerRevAtStart)
    }).catch(() => {
      finishQuery()
      if (this.disposed || timedOut || querySeq !== this.pipQuerySeq) return
      if (
        ownerRevAtStart === this.pipAudioOwnerRevision
        && this.enhancedPipPhase !== 'ready'
        && this.enhancedPipPhase !== 'opening'
      ) {
        this.pipAudioOwnerPhase = this.enhancedPipPhase
        this.setPipAudioOwnerInternal('main')
      }
    })
  }

  private applyPipQueryReply(raw: unknown, phaseRevAtStart: number, ownerRevAtStart: number): void {
    const wasSuppressed = this.isEnhancedPipSuppressed()
    const replyPhase = extractEnhancedPipPhase(raw)
    const replyOwner = extractPipAudioOwner(raw)
    const value = raw && typeof raw === 'object'
      ? (raw as { phase?: unknown; options?: { lowPower?: unknown } })
      : null

    // Raw-phase conflict guard: if a live phase push arrived after this query began and
    // disagrees with the reply's raw phase, discard the entire stale reply.
    if (
      phaseRevAtStart !== this.pipPhaseRevision
      && this.enhancedPipPhase !== 'unknown'
      && (replyPhase === null || replyPhase !== this.enhancedPipPhase)
    ) {
      return
    }

    if (phaseRevAtStart === this.pipPhaseRevision) {
      if (replyPhase !== null) {
        this.enhancedPipPhase = replyPhase
        this.pipPhaseRevision += 1
        this.setPresentationReduced(replyPhase === 'ready' && value?.options?.lowPower === true)
      } else {
        this.setPresentationReduced(false)
      }
    }

    if (ownerRevAtStart === this.pipAudioOwnerRevision) {
      const resolvedPhase = replyPhase ?? this.enhancedPipPhase
      if (replyOwner !== null) {
        this.pipAudioOwnerRevision += 1
        this.pipAudioOwnerPhase = resolvedPhase
        this.setPipAudioOwnerInternal(replyOwner)
      } else if (this.enhancedPipPhase !== 'ready' && this.enhancedPipPhase !== 'opening') {
        this.pipAudioOwnerRevision += 1
        this.pipAudioOwnerPhase = resolvedPhase
        this.setPipAudioOwnerInternal('main')
      }
    }

    this.enforceEnhancedPipInvariant()
    if (
      this.activeSyncHold
      && (this.enhancedPipPhase === 'opening' || this.enhancedPipPhase === 'ready' || this.pipAudioOwnerValue === 'pip')
    ) {
      this.abortActiveSyncHold(true, 'cancelled')
      this.autoSync.interrupt(true)
    }
    if (wasSuppressed !== this.isEnhancedPipSuppressed()) {
      this.autoSwitchEpoch += 1
      this.lastAcceptedSceneGuard = null
      this.autoSwitch.clearTimers()
    }
  }

  private maybeRetryEnhancedPipQuery(): void {
    if (this.disposed || this.suspended || !hasDesktopBridge()) return
    if (this.enhancedPipPhase !== 'unknown' && this.pipAudioOwnerValue !== 'pending') return
    this.queryEnhancedPip({ force: false })
  }
  /**
   * Pause playback for `seconds` so live local buffers grow by that duration without
   * releasing queued commentary danmaku early (anti-spoiler pause hold).
   */
  async beginPeerSyncWait(seconds: number): Promise<boolean> {
    const clamped = Math.max(0.25, Math.min(45, seconds))
    this.cancelPeerSyncWait(false)
    if (this.disposed) return false
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    this.drift.interrupt()
    this.autoSync.interrupt()
    this.resetAutoSwitchObservation(this.monotonicNow())
    ++this.playbackIntentRevision
    const intent = this.playbackIntentRevision
    const startedAt = this.now()
    const endsAt = startedAt + clamped * 1000
    this.playingValue = false
    await this.engine.setPlaying(false)
    if (this.disposed || intent !== this.playbackIntentRevision) return false

    return new Promise<boolean>(resolve => {
      const finish = (completed: boolean) => {
        const active = this.peerWaitHold
        if (!active) return
        clearInterval(active.timer)
        this.peerWaitHold = null
        this.pausedClock = null
        this.notify()
        if (completed && !this.disposed && intent === this.playbackIntentRevision) {
          this.playingValue = true
          void this.engine.setPlaying(true).finally(() => this.notify())
        }
        resolve(completed)
      }
      const timer = setInterval(() => {
        if (this.disposed || intent !== this.playbackIntentRevision) {
          finish(false)
          return
        }
        if (this.now() >= endsAt) {
          finish(true)
          return
        }
        this.notify()
      }, 200)
      this.peerWaitHold = { timer, endsAt, totalSeconds: clamped, resolve: finish }
      this.notify()
    })
  }

  cancelPeerSyncWait(resume = false): void {
    const active = this.peerWaitHold
    if (!active) return
    clearInterval(active.timer)
    this.peerWaitHold = null
    this.pausedClock = null
    active.resolve(false)
    if (resume && !this.disposed) {
      ++this.playbackIntentRevision
      this.playingValue = true
      void this.engine.setPlaying(true).finally(() => this.notify())
    }
    this.notify()
  }

  /**
   * Shift the local playback group (both streams when paired, or the fixed reference stream
   * when solo) and report actual displacement, shortfall, and inter-stream landing drift.
   * When a dual-stream shift introduces >= 0.05s inter-stream drift on a previously aligned
   * pair, schedules a silent local re-verification if authorized.
   */
  async shiftPlaybackGroup(
    deltaSeconds: number,
    options: { silentAtEdge?: boolean } = {},
  ): Promise<GroupShiftResult> {
    if (!Number.isFinite(deltaSeconds) || Math.abs(deltaSeconds) > 86_400) {
      return { ok: false, requestedDelta: deltaSeconds, actualDelta: 0, shortfall: deltaSeconds, interStreamDrift: 0, reason: 'not-ready' }
    }
    this.cancelPeerSyncWait(false)
    const media = this.engine.getState()
    const officialLoaded = media.official.status !== 'empty' && Boolean(this.engine.snapshot('official')?.ready)
    const commentaryLoaded = media.commentary.status !== 'empty' && Boolean(this.engine.snapshot('commentary')?.ready)
    if (officialLoaded && commentaryLoaded) {
      const wasAligned = this.isPairAligned()
      const result = await this.navigateLinkedPlaybackDetailed(deltaSeconds, options)
      if (result.ok && Math.abs(result.interStreamDrift) >= 0.05 && wasAligned
        && this.autoSync.autoApplyAuthorized && !this.autoSync.isRunning) {
        void this.executeSync(false)
      }
      return result
    }
    const refRole = this.peerReferenceRole()
    if (!refRole) {
      return { ok: false, requestedDelta: deltaSeconds, actualDelta: 0, shortfall: deltaSeconds, interStreamDrift: 0, reason: 'not-ready' }
    }
    const before = this.engine.snapshot(refRole)?.currentTime
    if (before === undefined || !Number.isFinite(before)) {
      return { ok: false, requestedDelta: deltaSeconds, actualDelta: 0, shortfall: deltaSeconds, interStreamDrift: 0, reason: 'not-ready' }
    }
    // Preserve dual-stream autoSync authorization when peer-sync shifts a solo stream.
    const ok = await this.navigatePlayback(refRole, deltaSeconds, { internal: true })
    const after = this.engine.snapshot(refRole)?.currentTime ?? before
    const actualDelta = after - before
    const shortfall = deltaSeconds - actualDelta
    const edgeClamped = ok && Math.abs(deltaSeconds) >= 0.05 && Math.abs(actualDelta) < 0.05
    const succeeded = ok && !edgeClamped
    return {
      ok: succeeded,
      requestedDelta: deltaSeconds,
      actualDelta,
      shortfall,
      interStreamDrift: 0,
      ...(succeeded ? {} : { reason: edgeClamped ? ('edge-clamped' as const) : ('seek-failed' as const) }),
    }
  }

  private navigateLinkedPlayback(deltaSeconds: number, options: { silentAtEdge?: boolean } = {}): Promise<boolean> {
    return this.navigateLinkedPlaybackDetailed(deltaSeconds, options).then(result => result.ok)
  }

  private navigateLinkedPlaybackDetailed(deltaSeconds: number, options: { silentAtEdge?: boolean } = {}): Promise<GroupShiftResult> {
    const empty = (reason: GroupShiftResult['reason']): GroupShiftResult => ({
      ok: false,
      requestedDelta: deltaSeconds,
      actualDelta: 0,
      shortfall: deltaSeconds,
      interStreamDrift: 0,
      reason,
    })
    if (this.disposed || this.playbackPending >= 32) return Promise.resolve(empty('not-ready'))
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup()
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    this.playbackRecovery = null
    this.resetPlaybackObservation()
    this.resetAutoSwitchObservation(this.monotonicNow())
    this.drift.interrupt()
    this.autoSync.interrupt()
    ++this.autoRequestRevision
    const automatic = this.automaticSeek
    const activeOffset = this.activeOffsetSeek
    const offsets = this.offsetDrain
    this.invalidateOffsetRequests()
    const offsetRevision = this.manualOffsetRevision
    ++this.playbackPending
    const operation = this.playbackDrain.then(async (): Promise<GroupShiftResult> => {
      if (automatic) {
        await automatic.settled
        const res = automatic.commit(true)
        if (!res.clean) this.playbackDrainClean = false
        if (res.committed && !this.disposed && offsetRevision === this.manualOffsetRevision
          && !this.pendingOffset && !this.offsetDrain) {
          this.requestedOffset = offsetFromRewind(this.applied)
          this.notify()
        }
      }
      if (activeOffset) { await activeOffset.settled; if (!activeOffset.commit(true).clean) this.playbackDrainClean = false }
      if (offsets && !(await offsets)) this.playbackDrainClean = false
      if (this.disposed || offsetRevision !== this.manualOffsetRevision
        || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])) return empty('superseded')
      return this.runLinkedPlaybackInner(deltaSeconds, { ...options, generations, offsetRevision })
    }).finally(() => { if (--this.playbackPending === 0) this.playbackDrainClean = true })
    this.playbackDrain = operation.catch(() => {})
    return operation
  }

  private async runLinkedPlaybackInner(
    deltaSeconds: number,
    options: {
      silentAtEdge?: boolean
      generations: Record<SourceRole, number>
      offsetRevision: number
    },
  ): Promise<GroupShiftResult> {
    const { generations, offsetRevision } = options
    const empty = (reason: GroupShiftResult['reason']): GroupShiftResult => ({
      ok: false,
      requestedDelta: deltaSeconds,
      actualDelta: 0,
      shortfall: deltaSeconds,
      interStreamDrift: 0,
      reason,
    })
    this.cancelManualNudge(false)
    const snapO = this.engine.snapshot('official')
    const snapC = this.engine.snapshot('commentary')
    if (!snapO?.ready || !snapC?.ready) return empty('not-ready')
    const rangeO = this.roleSeekBounds('official', snapO)
    const rangeC = this.roleSeekBounds('commentary', snapC)
    let actualDelta: number
    if (deltaSeconds < 0) {
      const backO = Math.max(0, snapO.currentTime - rangeO.start)
      const backC = Math.max(0, snapC.currentTime - rangeC.start)
      actualDelta = -Math.min(Math.abs(deltaSeconds), backO, backC)
      if (Math.abs(actualDelta) < 0.05) {
        if (!options.silentAtEdge) this.notice('info', '已到可回看起点')
        return empty('edge-clamped')
      }
    } else {
      const fwdO = Math.max(0, rangeO.end - snapO.currentTime)
      const fwdC = Math.max(0, rangeC.end - snapC.currentTime)
      actualDelta = Math.min(deltaSeconds, fwdO, fwdC)
      if (actualDelta < 0.15) {
        if (!options.silentAtEdge) {
          const heldBack = Math.max(fwdO, fwdC) >= 1
          this.notice('info', heldBack ? '已在最新同步进度；调两路快慢请用中间对齐按钮' : '已到直播最新处')
        }
        return empty('edge-clamped')
      }
    }
    const beforeO = snapO.currentTime
    const beforeC = snapC.currentTime
    const beforeStampO = this.timelineStampFor('official')
    const beforeStampC = this.timelineStampFor('commentary')
    const priorOffset = offsetFromRewind(this.applied)
    const priorRequested = this.requestedOffset
    const intent = this.playbackIntentRevision
    const held = SOURCE_ROLES.map(candidate => ({
      role: candidate,
      video: this.engine.element(candidate),
      generation: this.sourceGeneration[candidate],
    })).filter(item => !item.video.paused)
    for (const item of held) {
      try { item.video.pause() } catch { /* ignore detached */ }
    }
    let okO = false
    let okC = false
    let afterO = beforeO
    let afterC = beforeC
    let postResumeO = beforeO
    let postResumeC = beforeC
    let resumedSnapped = false
    let roleCleanO = false
    let roleCleanC = false
    let roleAccountableO = false
    let roleAccountableC = false
    let committed = false
    let cachedClean = false
    const commitDrift = (_allowHandoff: boolean): { committed: boolean; clean: boolean } => {
      if (committed) return { committed: false, clean: cachedClean }
      committed = true
      if (this.disposed || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])) {
        cachedClean = false
        return { committed: false, clean: false }
      }
      cachedClean = roleCleanO && roleCleanC
      if (!roleAccountableO || !roleAccountableC) {
        return { committed: false, clean: cachedClean }
      }
      const finalO = resumedSnapped ? postResumeO : afterO
      const finalC = resumedSnapped ? postResumeC : afterC
      const drift = (finalC - beforeC) - (finalO - beforeO)
      if (Math.abs(drift) >= 0.05) {
        const nextOffset = clampOffset(priorOffset + drift, this.manualOffsetLimits())
        this.applied = rewindForOffset(nextOffset)
      }
      return { committed: true, clean: cachedClean }
    }
    const seekAndResume = (async () => {
      let firstError: unknown = null
      let hasError = false
      let outcomeO: MediaSeekOutcome | null = null
      let outcomeC: MediaSeekOutcome | null = null
      try {
        // Wait for every issued seek to settle before resuming playback or handing off to
        // queued offset requests, so a synchronous throw or async rejection never leaves a sibling seek in flight.
        const [resO, resC] = await Promise.allSettled([
          (async () => this.seekEngineDetailed('official', beforeO + actualDelta))(),
          (async () => this.seekEngineDetailed('commentary', beforeC + actualDelta))(),
        ])
        if (resO.status === 'fulfilled') { outcomeO = resO.value; okO = resO.value.ok }
        else { firstError = resO.reason; hasError = true }
        if (resC.status === 'fulfilled') { outcomeC = resC.value; okC = resC.value.ok }
        else if (!hasError) { firstError = resC.reason; hasError = true }
        afterO = this.engine.snapshot('official')?.currentTime ?? beforeO
        afterC = this.engine.snapshot('commentary')?.currentTime ?? beforeC
        if (hasError) throw firstError
      } finally {
        if (!this.disposed && intent === this.playbackIntentRevision) {
          await Promise.allSettled(held.filter(item =>
            item.generation === this.sourceGeneration[item.role]
            && item.video === this.engine.element(item.role),
          ).map(async item => item.video.play()))
        }
        // Capture any relative advance accrued while elements resumed playback so both seek
        // landing skew and resume skew are settled before handing off to queued offsets.
        if (!this.disposed && SOURCE_ROLES.every(role => generations[role] === this.sourceGeneration[role])) {
          postResumeO = this.engine.snapshot('official')?.currentTime ?? afterO
          postResumeC = this.engine.snapshot('commentary')?.currentTime ?? afterC
          resumedSnapped = true
          const afterStampO = this.timelineStampFor('official')
          const afterStampC = this.timelineStampFor('commentary')
          roleCleanO = Boolean(outcomeO && outcomeO.settled && outcomeO.clean
            && !hasTimelineJump(beforeStampO, afterStampO, { allowActiveSeek: outcomeO.dispatched }))
          roleCleanC = Boolean(outcomeC && outcomeC.settled && outcomeC.clean
            && !hasTimelineJump(beforeStampC, afterStampC, { allowActiveSeek: outcomeC.dispatched }))
          // A rejected seek that never perturbed its element leaves that role at `before`,
          // so a cleanly settled sibling's relative drift is still accountable while `clean` stays false.
          roleAccountableO = roleCleanO || (outcomeO === null && !hasTimelineJump(beforeStampO, afterStampO, { allowActiveSeek: false }))
          roleAccountableC = roleCleanC || (outcomeC === null && !hasTimelineJump(beforeStampC, afterStampC, { allowActiveSeek: false }))
        }
        if (!commitDrift(false).clean) this.playbackDrainClean = false
      }
    })()
    const playbackSeek: PendingSeekHandoff = {
      settled: seekAndResume.then(() => undefined, () => undefined),
      commit: commitDrift,
    }
    this.activePlaybackSeek = playbackSeek
    try {
      await seekAndResume
    } finally {
      if (this.activePlaybackSeek === playbackSeek) this.activePlaybackSeek = null
    }
    if (this.disposed || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])) return empty('superseded')
    commitDrift(false)
    const movedO = afterO - beforeO
    const finalO = resumedSnapped ? postResumeO : afterO
    const finalC = resumedSnapped ? postResumeC : afterC
    const drift = (finalC - beforeC) - (finalO - beforeO)
    for (const role of SOURCE_ROLES) {
      this.pauseLagBaseline[role] = null
      const movedRole = role === 'official' ? finalO - beforeO : finalC - beforeC
      if (movedRole < -0.05 && this.currentLiveBehind(role) !== null) {
        this.intentionalExtraLag[role] = Math.round((this.intentionalExtraLag[role] + Math.abs(movedRole)) * 1000) / 1000
      } else if (movedRole > 0.05) {
        this.intentionalExtraLag[role] = Math.round(Math.max(0, this.intentionalExtraLag[role] - movedRole) * 1000) / 1000
      }
      this.clampIntentionalExtraLag(role)
    }
    if (offsetRevision === this.manualOffsetRevision && !this.pendingOffset && !this.offsetDrain) {
      this.requestedOffset = Math.abs(drift) >= 0.05 && roleAccountableO && roleAccountableC
        ? offsetFromRewind(this.applied)
        : priorRequested
    }
    this.timeline.handleSeek(finalC)
    this.danmakuProcessor.reset()
    this.notify()
    const ok = okO && okC
    return {
      ok,
      requestedDelta: deltaSeconds,
      actualDelta: movedO,
      shortfall: deltaSeconds - movedO,
      interStreamDrift: drift,
      ...(ok ? {} : { reason: 'seek-failed' as const }),
    }
  }

  private navigatePlayback(
    role: SourceRole,
    move: number | 'live' | { to: number },
    options: { internal?: boolean } = {},
  ): Promise<boolean> {
    if (!SOURCE_ROLES.includes(role) || this.disposed || this.playbackPending >= 32) return Promise.resolve(false)
    const generation = this.sourceGeneration[role]
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup(role)
    this.pauseLagBaseline[role] = null
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    this.playbackRecovery = null
    this.resetPlaybackObservation()
    this.resetAutoSwitchObservation(this.monotonicNow())
    // Internal sync seeks (e.g. cast auto-follow) must not revoke auto-sync authorization
    // or register as a manual user intervention.
    this.autoSync.cancel(!options.internal); ++this.autoRequestRevision
    const automatic = this.automaticSeek
    const activeOffset = this.activeOffsetSeek
    const offsets = this.offsetDrain
    this.invalidateOffsetRequests()
    const offsetRevision = this.manualOffsetRevision
    ++this.playbackPending
    const operation = this.playbackDrain.then(async () => {
      if (automatic) {
        await automatic.settled
        const res = automatic.commit(true)
        if (!res.clean) this.playbackDrainClean = false
        if (res.committed && !this.disposed && offsetRevision === this.manualOffsetRevision
          && !this.pendingOffset && !this.offsetDrain) {
          this.requestedOffset = offsetFromRewind(this.applied)
          this.notify()
        }
      }
      if (activeOffset) { await activeOffset.settled; if (!activeOffset.commit(true).clean) this.playbackDrainClean = false }
      if (offsets && !(await offsets)) this.playbackDrainClean = false
      if (this.disposed || offsetRevision !== this.manualOffsetRevision
        || generation !== this.sourceGeneration[role]) return false
      this.cancelManualNudge(false)
      const before = this.engine.snapshot(role)
      if (!before?.ready) return false
      const liveOptions = this.liveTargetOptions(role, before.currentTime, true)
      const requested = move === 'live' ? liveSyncTarget(before.timebase, liveOptions)
        : typeof move === 'number' ? before.currentTime + move : move.to
      if (requested === null) return false
      const target = move === 'live'
        ? requested
        : clampLiveUserSeek(requested, before.timebase, liveOptions).target
      if (move === 'live' && target <= before.currentTime + 0.05) return false
      const beforeStamp = this.timelineStampFor(role)
      const capture = move === 'live' ? null : this.captureSeekMovement(role)
      let outcome: MediaSeekOutcome | null = null
      let committed = false
      let cachedClean = false
      const commitMovement = (_allowHandoff: boolean): { committed: boolean; clean: boolean } => {
        if (committed) return { committed: false, clean: cachedClean }
        committed = true
        if (this.disposed || generation !== this.sourceGeneration[role] || !outcome) {
          cachedClean = false
          return { committed: false, clean: false }
        }
        if (move === 'live') {
          const clean = outcome.settled && outcome.clean
            && !hasTimelineJump(beforeStamp, this.timelineStampFor(role), { allowActiveSeek: outcome.dispatched })
          cachedClean = clean
          if (clean && outcome.ok) {
            this.applied = { ...this.applied, [role]: 0 }
            return { committed: true, clean: true }
          }
          return { committed: false, clean }
        }
        const res = capture!(outcome)
        cachedClean = !res.interrupted
        return { committed: res.applied, clean: cachedClean }
      }
      const seekPromise = (async () => {
        const res = await this.seekEngineDetailed(role, target)
        outcome = res
        return res
      })()
      const playbackSeek: PendingSeekHandoff = {
        settled: seekPromise.then(() => undefined, () => undefined),
        commit: commitMovement,
      }
      this.activePlaybackSeek = playbackSeek
      let reached = false
      try {
        reached = (await seekPromise).ok
      } finally {
        if (this.activePlaybackSeek === playbackSeek) this.activePlaybackSeek = null
        if (!commitMovement(false).clean) this.playbackDrainClean = false
      }
      if (this.disposed || generation !== this.sourceGeneration[role]) return false
      const commitResult = commitMovement(false)
      if (move === 'live' && reached && commitResult.clean) {
        this.intentionalExtraLag[role] = 0
      } else {
        this.clampIntentionalExtraLag(role)
      }
      if (offsetRevision === this.manualOffsetRevision && !this.pendingOffset && !this.offsetDrain) {
        this.requestedOffset = offsetFromRewind(this.applied)
      }
      const commentary = this.engine.snapshot('commentary')
      if (commentary) this.timeline.handleSeek(commentary.currentTime)
      this.danmakuProcessor.reset()
      this.notify()
      return move === 'live' ? reached && commitResult.clean : reached
    }).finally(() => { if (--this.playbackPending === 0) this.playbackDrainClean = true })
    this.playbackDrain = operation.catch(() => {})
    return operation
  }

  /** Jump one or both live streams to their own buffered live edges independently. */
  private navigateLiveRolesDetailed(
    roles: SourceRole[],
    options: { clearUnmovedApplied?: boolean; requireAllUnchanged?: boolean; preserveRecovery?: boolean } = {},
  ): Promise<{ synced: boolean; unclean: boolean }> {
    const targets = SOURCE_ROLES.filter(role => roles.includes(role))
    if (targets.length === 0 || this.disposed || this.playbackPending >= 32) {
      return Promise.resolve({ synced: false, unclean: false })
    }
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    const intent = this.playbackIntentRevision
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup()
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    if (!options.preserveRecovery) this.playbackRecovery = null
    this.resetPlaybackObservation()
    this.resetAutoSwitchObservation(this.monotonicNow())
    this.autoSync.cancel(true)
    const requestRevision = ++this.autoRequestRevision
    const automatic = this.automaticSeek
    const activeOffset = this.activeOffsetSeek
    const offsets = this.offsetDrain
    this.invalidateOffsetRequests()
    const offsetRevision = this.manualOffsetRevision
    ++this.playbackPending
    const operation = this.playbackDrain.then(async () => {
      if (automatic) {
        await automatic.settled
        const res = automatic.commit(true)
        if (!res.clean) this.playbackDrainClean = false
        if (res.committed && !this.disposed && offsetRevision === this.manualOffsetRevision
          && !this.pendingOffset && !this.offsetDrain) {
          this.requestedOffset = offsetFromRewind(this.applied)
          this.notify()
        }
      }
      if (activeOffset) { await activeOffset.settled; if (!activeOffset.commit(true).clean) this.playbackDrainClean = false }
      if (offsets && !(await offsets)) this.playbackDrainClean = false
      const res = await this.runLiveRolesInner(targets, {
        clearUnmovedApplied: options.clearUnmovedApplied,
        requireAllUnchanged: options.requireAllUnchanged,
        generations,
        intent,
        requestRevision,
        offsetRevision,
      })
      return { synced: res.synced, unclean: res.unclean }
    }).finally(() => { if (--this.playbackPending === 0) this.playbackDrainClean = true })
    this.playbackDrain = operation.catch(() => {})
    return operation
  }

  private async runLiveRolesInner(
    roles: SourceRole[],
    options: {
      clearUnmovedApplied?: boolean
      requireAllUnchanged?: boolean
      generations: Record<SourceRole, number>
      intent: number
      requestRevision: number
      offsetRevision: number
    },
  ): Promise<{ synced: boolean; unclean: boolean; plannedCount: number }> {
    const targets = SOURCE_ROLES.filter(role => roles.includes(role))
    if (targets.length === 0) return { synced: false, unclean: false, plannedCount: 0 }
    const { generations, intent, requestRevision, offsetRevision } = options
    const stale = (): boolean =>
      this.disposed
      || this.suspended
      || requestRevision !== this.autoRequestRevision
      || offsetRevision !== this.manualOffsetRevision
      || intent !== this.playbackIntentRevision
      || (Boolean(options.requireAllUnchanged) && SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role]))
    if (stale()) return { synced: false, unclean: false, plannedCount: 0 }
    this.cancelManualNudge(false)
    const activeRoles = targets.filter(role => generations[role] === this.sourceGeneration[role])
    if (activeRoles.length === 0) return { synced: false, unclean: false, plannedCount: 0 }
    const peerBeforeByRole: Record<SourceRole, number | null> = {
      official: this.engine.snapshot('official')?.currentTime ?? null,
      commentary: this.engine.snapshot('commentary')?.currentTime ?? null,
    }
    const peerBeforeStampByRole: Record<SourceRole, TimelineStamp> = {
      official: this.timelineStampFor('official'),
      commentary: this.timelineStampFor('commentary'),
    }
    const planned: Array<{
      role: SourceRole
      from: number
      target: number
      beforeEnd: number | null
      beforeStamp: TimelineStamp
    }> = []
    const unmoved: SourceRole[] = []
    for (const role of activeRoles) {
      const before = this.engine.snapshot(role)
      if (!before?.ready) continue
      const target = this.roleLiveTarget(role)
      if (target === null) continue
      const beforeEnd = before.timebase.kind === 'live' && Number.isFinite(before.timebase.seekableEnd)
        ? before.timebase.seekableEnd
        : null
      if (target > before.currentTime + 0.05) {
        planned.push({ role, from: before.currentTime, target, beforeEnd, beforeStamp: this.timelineStampFor(role) })
      } else {
        unmoved.push(role)
      }
    }
    if (planned.length === 0) {
      if (unmoved.some(role => peerBeforeStampByRole[role].seeking)) {
        return { synced: false, unclean: true, plannedCount: 0 }
      }
      if (options.clearUnmovedApplied && unmoved.length > 0 && !stale()) {
        let changed = false
        for (const role of unmoved) {
          this.intentionalExtraLag[role] = 0
          this.pauseLagBaseline[role] = null
          if (this.applied[role] !== 0) {
            this.applied = { ...this.applied, [role]: 0 }
            changed = true
          }
        }
        if (changed || this.requestedOffset !== offsetFromRewind(this.applied)) {
          this.requestedOffset = offsetFromRewind(this.applied)
          this.notify()
        }
      } else if (unmoved.length > 0 && !stale()) {
        if (this.reconcileImpossibleLiveRewind(unmoved, 2)) {
          this.notify()
        }
      }
      return { synced: false, unclean: false, plannedCount: 0 }
    }
    const plannedRoleSet = new Set(planned.map(entry => entry.role))
    // Hold playing elements paused across concurrent seeks so neither stream naturally
    // advances while its sibling is settling, matching `navigateLinkedPlayback`.
    const held = SOURCE_ROLES.map(candidate => ({
      role: candidate,
      video: this.engine.element(candidate),
      generation: this.sourceGeneration[candidate],
    })).filter(item => !item.video.paused)
    const heldRoles = new Set<SourceRole>(held.map(item => item.role))
    for (const item of held) {
      try { item.video.pause() } catch { /* ignore detached */ }
    }
    // Track if any element actually resumed playing mid-seek (e.g. HLS recovery calling play()),
    // even if the user pauses again before seek() settles.
    const resumedDuringSeek = new Set<SourceRole>()
    const detachPlayListeners = planned.map(entry => {
      const video = this.engine.element(entry.role)
      const onPlay = () => { resumedDuringSeek.add(entry.role) }
      video.addEventListener('play', onPlay)
      return () => video.removeEventListener('play', onPlay)
    })
    type SettledLiveRole = {
      from: number
      target: number
      after: number
      partialTargetAdvance: number
      peerWasPlaying: boolean
      peerSameGen: boolean
      peerAfter: number | null
      peerAfterStamp: TimelineStamp | null
      ok: boolean
      clean: boolean
      dispatched: boolean
    }
    const settled = new Map<SourceRole, SettledLiveRole>()
    const captured = new Set<SourceRole>()
    const uncleanRoles = new Set<SourceRole>()
    const recordRole = (
      role: SourceRole,
      entry: SettledLiveRole | null,
      allowHandoff: boolean,
    ): void => {
      if (captured.has(role) || this.disposed || generations[role] !== this.sourceGeneration[role]) return
      captured.add(role)
      if (!entry || !entry.clean) {
        uncleanRoles.add(role)
        return
      }
      if (entry.ok) {
        this.applied = { ...this.applied, [role]: 0 }
        this.intentionalExtraLag[role] = 0
        this.pauseLagBaseline[role] = null
      } else {
        const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
        const peerBefore = peerBeforeByRole[peer]
        const peerStillSameGen = entry.peerSameGen && generations[peer] === this.sourceGeneration[peer]
        const needPeerRelative = !plannedRoleSet.has(peer) && entry.peerWasPlaying && peerBefore !== null
        if (needPeerRelative) {
          const peerJumped = !peerStillSameGen
            || entry.peerAfter === null
            || entry.peerAfterStamp === null
            || hasTimelineJump(peerBeforeStampByRole[peer], entry.peerAfterStamp, { allowActiveSeek: false })
            || hasTimelineJump(peerBeforeStampByRole[peer], this.timelineStampFor(peer), { allowActiveSeek: false })
          if (peerJumped) {
            uncleanRoles.add(role)
            return
          }
        }
        const peerAdvance = needPeerRelative && entry.peerAfter !== null
          ? Math.max(0, entry.peerAfter - peerBefore) : 0
        const naturalAdvance = Math.max(entry.partialTargetAdvance, peerAdvance)
        const rawMove = entry.after - entry.from
        if (rawMove > 0.05) {
          // Subtract natural live/peer playback progress so failed or partial seeks never
          // turn natural elapsed playback into a fake rewind deduction.
          const netMove = rawMove - naturalAdvance
          if (netMove > 0.05) {
            this.applied = {
              ...this.applied,
              [role]: Math.round(Math.max(0, this.applied[role] - netMove) * 1000) / 1000,
            }
          }
        } else if (rawMove < -0.05) {
          this.applied = {
            ...this.applied,
            [role]: Math.round(Math.max(0, this.applied[role] - rawMove) * 1000) / 1000,
          }
        }
      }
      if (!allowHandoff && offsetRevision === this.manualOffsetRevision && !this.pendingOffset && !this.offsetDrain) {
        this.requestedOffset = offsetFromRewind(this.applied)
      }
    }
    let committedAll = false
    let cachedClean = false
    const captureAll = (allowHandoff: boolean): { committed: boolean; clean: boolean } => {
      if (committedAll) return { committed: false, clean: cachedClean }
      committedAll = true
      for (const [role, entry] of settled) {
        recordRole(role, entry, allowHandoff)
      }
      for (const entry of planned) {
        if (!captured.has(entry.role)) {
          recordRole(entry.role, null, allowHandoff)
        }
      }
      cachedClean = planned.every(entry => settled.get(entry.role)?.clean === true && !uncleanRoles.has(entry.role))
        && unmoved.every(role => !uncleanRoles.has(role))
      return { committed: captured.size > 0, clean: cachedClean }
    }
    const seeksPromise = Promise.allSettled(planned.map(async entry => {
      const outcome = await this.seekEngineDetailed(entry.role, entry.target)
      const roleClean = outcome.settled && outcome.clean
        && !hasTimelineJump(entry.beforeStamp, this.timelineStampFor(entry.role), { allowActiveSeek: outcome.dispatched })
      const afterSnap = this.engine.snapshot(entry.role)
      const after = afterSnap?.currentTime ?? entry.from
      const liveAfterTarget = this.roleLiveTarget(entry.role) ?? entry.target
      const roleVideo = this.engine.element(entry.role)
      const roleResumed = !roleVideo.paused || resumedDuringSeek.has(entry.role)
      const roleWasPlaying = roleResumed || heldRoles.has(entry.role)
      const extrapolatedAdvance = Math.max(0, liveAfterTarget - entry.target)
      const afterEnd = afterSnap?.ready && afterSnap.timebase.kind === 'live' && Number.isFinite(afterSnap.timebase.seekableEnd)
        ? afterSnap.timebase.seekableEnd : null
      const rawEndAdvance = entry.beforeEnd !== null && afterEnd !== null
        ? Math.max(0, afterEnd - entry.beforeEnd) : extrapolatedAdvance
      const targetAdvance = roleResumed ? Math.max(extrapolatedAdvance, rawEndAdvance) : 0
      const partialAfterEnd = roleWasPlaying ? afterEnd : null
      const partialRawEndAdvance = entry.beforeEnd !== null && partialAfterEnd !== null
        ? Math.max(0, partialAfterEnd - entry.beforeEnd) : 0
      // When the video actually resumed playing during seek, continuous extrapolated advance
      // reflects natural playback even on a fixed buffer tail; while held paused, only real
      // seekableEnd growth counts so wall-clock seal extrapolation never masks partial seeks.
      const partialTargetAdvance = roleResumed
        ? Math.max(extrapolatedAdvance, partialRawEndAdvance) : partialRawEndAdvance
      const remainingGap = Math.max(0, liveAfterTarget - after)
      const ok = roleClean && (
        outcome.ok
        || (!stale() && after - entry.from - targetAdvance > 0.05 && remainingGap <= LIVE_EDGE_TOLERANCE_SECONDS)
      )
      const peer: SourceRole = entry.role === 'official' ? 'commentary' : 'official'
      const peerVideo = this.engine.element(peer)
      const peerWasPlaying = !peerVideo.paused || heldRoles.has(peer)
      const peerSameGen = generations[peer] === this.sourceGeneration[peer]
      const peerAfter = peerSameGen ? (this.engine.snapshot(peer)?.currentTime ?? null) : null
      const peerAfterStamp = peerSameGen ? this.timelineStampFor(peer) : null
      // Snapshot landing metrics now, but defer committing `this.applied` until after `held`
      // elements resume playback and pass post-resume jump verification.
      settled.set(entry.role, {
        from: entry.from,
        target: entry.target,
        after,
        partialTargetAdvance,
        peerWasPlaying,
        peerSameGen,
        peerAfter,
        peerAfterStamp,
        ok,
        clean: roleClean,
        dispatched: outcome.dispatched,
      })
      return { role: entry.role, ok, clean: roleClean }
    }))
    const liveSeekAndResume = (async () => {
      try {
        // Wait for every issued live seek to settle before releasing the handoff gate, so a
        // single rejection never lets a queued offset race with an in-flight sibling seek.
        const settledResults = await seeksPromise
        const firstRejected = settledResults.find((item): item is PromiseRejectedResult => item.status === 'rejected')
        if (firstRejected) throw firstRejected.reason
        return settledResults.map(item => (item as PromiseFulfilledResult<{ role: SourceRole; ok: boolean; clean: boolean }>).value)
      } finally {
        for (const detach of detachPlayListeners) detach()
        if (!this.disposed && intent === this.playbackIntentRevision) {
          await Promise.allSettled(held.filter(item =>
            item.generation === this.sourceGeneration[item.role]
            && item.video === this.engine.element(item.role),
          ).map(async item => item.video.play()))
        }
        for (const entry of planned) {
          const info = settled.get(entry.role)
          if (!info) continue
          if (
            info.clean
            && (generations[entry.role] !== this.sourceGeneration[entry.role]
              || hasTimelineJump(entry.beforeStamp, this.timelineStampFor(entry.role), { allowActiveSeek: info.dispatched }))
          ) {
            info.clean = false
            info.ok = false
            uncleanRoles.add(entry.role)
          }
        }
        for (const role of unmoved) {
          if (
            generations[role] !== this.sourceGeneration[role]
            || hasTimelineJump(peerBeforeStampByRole[role], this.timelineStampFor(role), { allowActiveSeek: false })
          ) {
            uncleanRoles.add(role)
          }
        }
        if (!captureAll(false).clean) this.playbackDrainClean = false
      }
    })()
    const playbackSeek: PendingSeekHandoff = {
      settled: liveSeekAndResume.then(() => undefined, () => undefined),
      commit: captureAll,
    }
    this.activePlaybackSeek = playbackSeek
    let results: Array<{ role: SourceRole; ok: boolean; clean: boolean }>
    try {
      results = await liveSeekAndResume
    } finally {
      if (this.activePlaybackSeek === playbackSeek) this.activePlaybackSeek = null
    }
    if (stale()) {
      this.notify()
      return { synced: false, unclean: false, plannedCount: planned.length }
    }
    const unclean = results.some(result => !result.clean || uncleanRoles.has(result.role) || settled.get(result.role)?.clean !== true)
      || unmoved.some(role => uncleanRoles.has(role))
    const synced = !unclean && results.every(result => generations[result.role] === this.sourceGeneration[result.role] && settled.get(result.role)?.ok === true)
    if (options.clearUnmovedApplied && !unclean) {
      for (const role of unmoved) {
        if (generations[role] === this.sourceGeneration[role]) {
          this.applied = { ...this.applied, [role]: 0 }
          this.intentionalExtraLag[role] = 0
          this.pauseLagBaseline[role] = null
        }
      }
      this.requestedOffset = offsetFromRewind(this.applied)
    }
    for (const role of activeRoles) this.clampIntentionalExtraLag(role)
    const commentary = this.engine.snapshot('commentary')
    if (commentary) this.timeline.handleSeek(commentary.currentTime)
    this.danmakuProcessor.reset()
    this.notify()
    return { synced, unclean, plannedCount: planned.length }
  }

  // -------------------------------------------------------------------- sync

  /**
   * Move to an absolute offset.
   *
   * The offset is a target, not an instruction: `planOffsetChange` turns the difference
   * from the currently applied rewind into per-source seeks, each clamped to what that
   * source's buffer can actually absorb. What the seeks achieve is written back, so a
   * clamped rewind leaves `appliedRewind` telling the truth rather than the request.
   */
  get offsetBusy(): boolean { return this.offsetDrain !== null }

  applyOffset(nextOffset: number, options: { fromAuto?: boolean; reset?: boolean } = {}): Promise<OffsetPlan> {
    nextOffset = clampOffset(nextOffset, this.manualOffsetLimits())
    const isReset = Boolean(options.reset)
    ++this.manualOffsetRevision
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    this.interruptedPlaybackSeek ??= this.activePlaybackSeek
    if (!options.fromAuto) {
      this.abortReconnectCatchupWait()
      this.clearReconnectCatchup()
      this.playbackRecovery = null
      this.resetPlaybackObservation()
      this.resetAutoSwitchObservation(this.monotonicNow())
      // Manual input wins over a scheduled run, and revokes its authorization: after a
      // human moves the slider the scheduler must not quietly overwrite that choice.
      this.autoSync.cancel(true)
      this.interruptedAutomaticSeek ??= this.automaticSeek
      ++this.autoRequestRevision
    }
    this.requestedOffset = nextOffset
    const promise = new Promise<OffsetPlan>((finish, fail) => {
      if (this.pendingOffset) {
        this.pendingOffset.target = nextOffset
        this.pendingOffset.fromAuto = this.pendingOffset.fromAuto && Boolean(options.fromAuto)
        this.pendingOffset.allowManualNudge = true
        this.pendingOffset.reset = isReset
        this.pendingOffset.finish.push(finish)
        this.pendingOffset.fail.push(fail)
      } else {
        this.pendingOffset = {
          target: nextOffset,
          boundary: this.offsetBoundary,
          fromAuto: Boolean(options.fromAuto),
          allowManualNudge: true,
          reset: isReset,
          finish: [finish],
          fail: [fail],
        }
      }
    })
    this.startOffsetDrain()
    this.notify()
    return promise
  }

  private startOffsetDrain(): void {
    if (this.offsetDrain || !this.pendingOffset) return
    // Queue the first step as well, so synchronous inputs coalesce before any seek.
    this.offsetDrain = Promise.resolve().then(async (): Promise<boolean> => {
      let drainClean = true
      while (this.pendingOffset) {
        const receiverBoundary = this.offsetBoundary
        const interrupted = this.interruptedAutomaticSeek
        if (interrupted) {
          try {
            await interrupted.settled
          } finally {
            if (this.interruptedAutomaticSeek === interrupted) this.interruptedAutomaticSeek = null
            if (this.automaticSeek === interrupted) this.automaticSeek = null
            if (!this.disposed && this.offsetBoundary === receiverBoundary && this.pendingOffset !== null) {
              try { if (!interrupted.commit(true).clean) drainClean = false } catch { /* ignore detached capture failure */ }
            }
          }
          continue
        }
        const interruptedPlayback = this.interruptedPlaybackSeek ?? this.activePlaybackSeek
        if (interruptedPlayback) {
          try {
            await interruptedPlayback.settled
          } finally {
            if (this.interruptedPlaybackSeek === interruptedPlayback) this.interruptedPlaybackSeek = null
            if (this.activePlaybackSeek === interruptedPlayback) this.activePlaybackSeek = null
            if (!this.disposed && this.offsetBoundary === receiverBoundary && this.pendingOffset !== null) {
              try { if (!interruptedPlayback.commit(true).clean) drainClean = false } catch { /* ignore detached capture failure */ }
            }
          }
          continue
        }
        const request = this.pendingOffset
        this.pendingOffset = null
        try {
          const { plan, interrupted: reqInterrupted } = await this.applyOffsetRequest(
            request.target,
            request.boundary,
            request.fromAuto,
            request.allowManualNudge,
            request.reset,
          )
          if (reqInterrupted) drainClean = false
          request.finish.forEach(finish => finish(plan))
        } catch (error) {
          drainClean = false
          request.fail.forEach(fail => fail(error))
        }
      }
      return drainClean
    }).finally(() => {
      this.offsetDrain = null
      this.startOffsetDrain()
      this.notify()
    })
  }

  private currentOffsetPlan(target: number): OffsetPlan {
    return planOffsetChange({
      nextOffset: target,
      applied: this.applied,
      maxOffsetSeconds: this.manualOffsetLimits(),
      snapshots: this.disposed ? {} : {
        official: this.engine.snapshot('official') ?? undefined,
        commentary: this.engine.snapshot('commentary') ?? undefined,
      },
      liveCeilings: this.disposed ? undefined : {
        official: this.roleLiveTarget('official'),
        commentary: this.roleLiveTarget('commentary'),
      },
    })
  }

  private invalidateOffsetRequests(): void {
    ++this.offsetBoundary
    this.cancelManualNudge(false)
    const pending = this.pendingOffset
    this.pendingOffset = null
    this.interruptedAutomaticSeek = null
    this.interruptedPlaybackSeek = null
    if (pending) {
      const plan = this.currentOffsetPlan(offsetFromRewind(this.applied))
      pending.finish.forEach(finish => finish(plan))
    }
  }

  private timelineStampFor(role: SourceRole): TimelineStamp {
    const sample = this.engine.playbackSample(role)
    return {
      generation: sample.generation,
      discontinuities: sample.discontinuities,
      continuityRevision: sample.continuityRevision,
      seekRevision: sample.seekRevision,
      nativeSeekRevision: sample.nativeSeekRevision,
      seeking: sample.seeking,
    }
  }

  /**
   * Dispatch through `engine.seek` (preserving spy/stub hooks) while recovering the exact
   * `MediaSeekOutcome` recorded by `MediaEngine.seekDetailed()`.
   */
  private async seekEngineDetailed(
    role: SourceRole,
    target: number,
    options?: MediaSeekOptions,
  ): Promise<MediaSeekOutcome> {
    const seqBefore = this.engine.seekOutcomeSequence(role)
    const seekPromise = this.engine.seek(role, target, options)
    const ok = await seekPromise
    const recorded = this.engine.seekOutcomeFor(role, seekPromise, seqBefore)
    if (recorded) return recorded
    const sample = this.engine.playbackSample(role)
    const settled = !sample.seeking
    return {
      ok,
      dispatched: true,
      settled,
      clean: settled,
      generation: sample.generation,
      reason: ok ? 'landed' : settled ? 'keyframe-miss' : 'timeout',
    }
  }

  /** Account for the observed move, including peer progress and negative forward carryover. */
  private captureSeekMovement(
    role: SourceRole,
    absorbedLiveLag = 0,
  ): (outcome?: MediaSeekOutcome | null) => { applied: boolean; interrupted: boolean } {
    const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
    const before = this.engine.snapshot(role)
    const peerBefore = this.engine.snapshot(peer)
    const generation = this.sourceGeneration[role]
    const peerGeneration = this.sourceGeneration[peer]
    const beforeStamp = this.timelineStampFor(role)
    const peerBeforeStamp = this.timelineStampFor(peer)
    const carried = this.applied[role]
    const peerCarried = this.applied[peer]
    let done = false
    let cached = { applied: false, interrupted: false }
    const finish = (applied: boolean, interrupted: boolean): { applied: boolean; interrupted: boolean } => {
      done = true
      cached = { applied, interrupted }
      return cached
    }
    return (outcome?: MediaSeekOutcome | null) => {
      if (done) return cached
      if (this.disposed || generation !== this.sourceGeneration[role] || !before) return finish(false, true)
      if (outcome !== undefined) {
        if (!outcome || !outcome.settled || !outcome.clean) return finish(false, true)
      }
      const after = this.engine.snapshot(role)
      if (!after) return finish(false, true)
      const afterStamp = this.timelineStampFor(role)
      const allowActiveSeek = outcome ? outcome.dispatched : true
      if (hasTimelineJump(beforeStamp, afterStamp, { allowActiveSeek })) return finish(false, true)
      const peerSame = peerGeneration === this.sourceGeneration[peer]
      const peerAfter = peerSame ? this.engine.snapshot(peer) : null
      if (peerSame && peerBefore) {
        if (!peerAfter || hasTimelineJump(peerBeforeStamp, this.timelineStampFor(peer), { allowActiveSeek: false })) {
          return finish(false, true)
        }
      }
      const advance = peerSame && peerBefore && peerAfter
        ? peerAfter.currentTime - peerBefore.currentTime : 0
      const netForward = (after.currentTime - before.currentTime) - advance
      if (absorbedLiveLag > 0 && netForward > 0) {
        // An interrupted live-lag absorption seek reduces unplanned live lag (and at most unwinds
        // this role's own carried rewind) without inventing fake rewind on the unmoved peer.
        const baseAbsorbed = Math.min(absorbedLiveLag, netForward)
        const beyondLag = Math.max(0, netForward - baseAbsorbed)
        const unwoundRole = Math.min(carried, beyondLag)
        const nextRole = roundMs(Math.max(0, carried - unwoundRole))
        this.applied = { ...this.applied, [role]: nextRole }
        this.clampIntentionalExtraLag(role)
        return finish(true, false)
      }
      const rewind = carried - netForward
      const nextRole = roundMs(Math.max(0, rewind))
      const nextPeer = peerSame && peerBefore
        ? roundMs(peerCarried + Math.max(0, -rewind))
        : this.applied[peer]
      this.applied = { ...this.applied, [role]: nextRole, [peer]: nextPeer }
      return finish(true, false)
    }
  }

  private async runTrackedOffsetSeek(
    role: SourceRole,
    target: number,
  ): Promise<{
    outcome: MediaSeekOutcome
    commit: (allowHandoff: boolean) => { committed: boolean; clean: boolean }
  }> {
    const capture = this.captureSeekMovement(role)
    let settledOutcome: MediaSeekOutcome | null = null
    let committed = false
    let cachedClean = false
    const commit = (_allowHandoff: boolean): { committed: boolean; clean: boolean } => {
      if (committed) return { committed: false, clean: cachedClean }
      committed = true
      const res = capture(settledOutcome)
      cachedClean = !res.interrupted
      return { committed: res.applied, clean: cachedClean }
    }
    const seekPromise = (async () => {
      const outcome = await this.seekEngineDetailed(role, target)
      settledOutcome = outcome
      return outcome
    })()
    const handoff: PendingSeekHandoff = {
      settled: seekPromise.then(() => undefined, () => undefined),
      commit,
    }
    this.activeOffsetSeek = handoff
    try {
      const outcome = await seekPromise
      return { outcome, commit }
    } finally {
      if (this.activeOffsetSeek === handoff) this.activeOffsetSeek = null
    }
  }

  private seekAutomaticallyDetailed(
    role: SourceRole,
    target: number,
    holdPair: boolean,
    meta?: { absorbedLiveLag?: number },
  ): Promise<MediaSeekOutcome> {
    const capture = this.captureSeekMovement(role, meta?.absorbedLiveLag ?? 0)
    const intent = this.playbackIntentRevision
    const held = holdPair ? SOURCE_ROLES.map(candidate => ({ role: candidate,
      video: this.engine.element(candidate), generation: this.sourceGeneration[candidate] }))
      .filter(item => !item.video.paused) : []
    for (const item of held) item.video.pause()
    let settledOutcome: MediaSeekOutcome | null = null
    let operation: Promise<MediaSeekOutcome>
    try {
      operation = this.seekEngineDetailed(role, target).then(outcome => {
        settledOutcome = outcome
        return outcome
      })
    } catch (error) {
      operation = Promise.reject(error)
    }
    const restored = operation.finally(async () => {
      // Only restore the exact elements paused here. A later user pause, page exit
      // or source replacement owns playback and must win over this cleanup.
      if (this.disposed || intent !== this.playbackIntentRevision) return
      await Promise.allSettled(held.filter(item => item.generation === this.sourceGeneration[item.role]
        && item.video === this.engine.element(item.role)).map(async item => item.video.play()))
    })
    let committed = false
    let cachedClean = false
    const handoff: PendingSeekHandoff = {
      settled: restored.then(() => undefined, () => undefined),
      commit: (allowHandoff: boolean) => {
        if (!allowHandoff) return { committed: false, clean: true }
        if (committed) return { committed: false, clean: cachedClean }
        committed = true
        const res = capture(settledOutcome)
        cachedClean = !res.interrupted
        return { committed: res.applied, clean: cachedClean }
      },
    }
    this.automaticSeek = handoff
    return restored.finally(() => { if (this.automaticSeek === handoff) this.automaticSeek = null })
  }

  private beginPauseHold(request: PauseHoldRequest): PauseHoldHandle | null {
    const { role, peer } = request
    if (
      this.disposed
      || this.suspended
      || !this.playingValue
      || this.activeSyncHold !== null
      || this.automaticSeek !== null
      || this.activeOffsetSeek !== null
      || this.activePlaybackSeek !== null
      || this.manualNudge !== null
      || this.offsetDrain !== null
      || this.pendingOffset !== null
      || this.playbackPending > 0
      || this.peerSyncActive
      || this.peerWaitHold !== null
      || Math.abs(this.rateArbiter.snapshot().peerGroupRate - 1) >= 1e-4
      || this.castActive
      || this.pipPresentationReduced
      || this.enhancedPipPhase === 'opening'
      || this.enhancedPipPhase === 'ready'
      || this.pipAudioOwnerValue === 'pip'
      || this.syncingLiveForAlign
      || this.reconnectCatchupActive
      || this.reconnectCatchupInFlight.size > 0
      || this.changingSources.size > 0
      || this.revivingBuffer.size > 0
    ) {
      return null
    }

    const media = this.engine.getState()
    const snaps = {
      official: this.engine.snapshot('official'),
      commentary: this.engine.snapshot('commentary'),
    }
    const samples = {
      official: this.engine.playbackSample('official'),
      commentary: this.engine.playbackSample('commentary'),
    }
    for (const candidate of SOURCE_ROLES) {
      const m = media[candidate]
      const snap = snaps[candidate]
      const s = samples[candidate]
      const video = this.engine.element(candidate)
      if (
        this.qualityBusy[candidate]
        || this.isRoleInCommercialBreak(candidate)
        || m.status !== 'ready'
        || m.error !== null
        || m.buffering
        || !snap?.ready
        || snap.timebase.kind !== 'live'
        || !Number.isFinite(snap.currentTime)
        || s.paused
        || s.ended
        || s.seeking
        || s.busy
        || s.rewindWindowExpired
        || s.readyState < 3
        || Math.abs((video.playbackRate || 1) - 1) > 0.05
      ) {
        return null
      }
    }

    const leadVideo = this.engine.element(role)
    const peerVideo = this.engine.element(peer)
    if (currentBufferedEnd(leadVideo) === null) return null

    // Clear background rate drift/nudge before pausing so peer advances at nominal 1x.
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.drift.hold()
    if (this.localNudgeOwner !== 'manual') {
      for (const candidate of SOURCE_ROLES) {
        this.rateArbiter.setLocalNudge(candidate, 1)
      }
      this.localNudgeOwner = null
    }

    const holdId = ++this.syncHoldSeq
    const startManualOffsetRevision = this.manualOffsetRevision
    const startIntent = this.playbackIntentRevision
    const startGen: Record<SourceRole, number> = {
      official: this.sourceGeneration.official,
      commentary: this.sourceGeneration.commentary,
    }
    const beforeStamps: Record<SourceRole, TimelineStamp> = {
      official: this.timelineStampFor('official'),
      commentary: this.timelineStampFor('commentary'),
    }
    const beforeMediaResets: Record<SourceRole, number> = {
      official: samples.official.mediaResetRevision,
      commentary: samples.commentary.mediaResetRevision,
    }
    const initialLeadTime = snaps[role]!.currentTime
    const initialPeerTime = snaps[peer]!.currentTime
    const baseApplied: AppliedRewind = { ...request.baseApplied }

    const wakeListeners = new Set<() => void>()
    const wake = (): void => {
      for (const listener of [...wakeListeners]) {
        try { listener() } catch { /* listener errors must not break hold lifecycle */ }
      }
    }

    let unexpectedLeadResume = false
    let listenersAttached = false
    const onLeadPlay = (): void => {
      if (hold.state === 'holding') {
        unexpectedLeadResume = true
        wake()
      }
    }
    const onGenericEvent = (): void => { wake() }
    const attachListeners = (): void => {
      if (listenersAttached) return
      listenersAttached = true
      leadVideo.addEventListener('play', onLeadPlay)
      leadVideo.addEventListener('playing', onLeadPlay)
      leadVideo.addEventListener('ended', onGenericEvent)
      leadVideo.addEventListener('seeking', onGenericEvent)
      leadVideo.addEventListener('error', onGenericEvent)
      peerVideo.addEventListener('pause', onGenericEvent)
      peerVideo.addEventListener('ended', onGenericEvent)
      peerVideo.addEventListener('seeking', onGenericEvent)
      peerVideo.addEventListener('error', onGenericEvent)
      peerVideo.addEventListener('timeupdate', onGenericEvent)
    }
    const detachListeners = (): void => {
      if (!listenersAttached) return
      listenersAttached = false
      leadVideo.removeEventListener('play', onLeadPlay)
      leadVideo.removeEventListener('playing', onLeadPlay)
      leadVideo.removeEventListener('ended', onGenericEvent)
      leadVideo.removeEventListener('seeking', onGenericEvent)
      leadVideo.removeEventListener('error', onGenericEvent)
      peerVideo.removeEventListener('pause', onGenericEvent)
      peerVideo.removeEventListener('ended', onGenericEvent)
      peerVideo.removeEventListener('seeking', onGenericEvent)
      peerVideo.removeEventListener('error', onGenericEvent)
      peerVideo.removeEventListener('timeupdate', onGenericEvent)
    }

    let resolveSettled!: () => void
    const settledPromise = new Promise<void>(resolve => { resolveSettled = resolve })

    let committed = false
    let cachedCommit = { committed: false, clean: true }
    let finalOutcome: PauseHoldResumeResult | null = null
    let trustedSnapshot: { lead: number; peer: number } | null = null

    const readTimelineStatus = (): {
      corrupted: boolean
      leadWindowExpired: boolean
      peerWindowExpired: boolean
    } => {
      if (this.disposed) {
        return { corrupted: true, leadWindowExpired: false, peerWindowExpired: false }
      }
      const m = this.engine.getState()
      const leadS = this.engine.playbackSample(role)
      const peerS = this.engine.playbackSample(peer)
      const leadWindowExpired = leadS.rewindWindowExpired
      const peerWindowExpired = peerS.rewindWindowExpired
      const corrupted = startGen[role] !== this.sourceGeneration[role]
        || startGen[peer] !== this.sourceGeneration[peer]
        || leadVideo !== this.engine.element(role)
        || peerVideo !== this.engine.element(peer)
        || leadS.mediaResetRevision !== beforeMediaResets[role]
        || peerS.mediaResetRevision !== beforeMediaResets[peer]
        || hasTimelineJump(beforeStamps[role], this.timelineStampFor(role), { allowActiveSeek: false })
        || hasTimelineJump(beforeStamps[peer], this.timelineStampFor(peer), { allowActiveSeek: false })
        || m[role].status !== 'ready'
        || m[role].error !== null
        || m[peer].status !== 'ready'
        || m[peer].error !== null
        || leadVideo.ended
        || peerVideo.ended
        || leadVideo.seeking
        || peerVideo.seeking
      return { corrupted, leadWindowExpired, peerWindowExpired }
    }

    const readOwnershipBroken = (checkPausedLead: boolean): boolean => (
      this.disposed
      || this.suspended
      || startIntent !== this.playbackIntentRevision
      || (checkPausedLead && (peerVideo.paused || unexpectedLeadResume || currentBufferedEnd(leadVideo) === null))
    )

    const captureTrustedSnapshot = (): void => {
      const timeline = readTimelineStatus()
      if (
        !timeline.corrupted
        && !timeline.leadWindowExpired
        && !timeline.peerWindowExpired
        && Number.isFinite(leadVideo.currentTime)
        && Number.isFinite(peerVideo.currentTime)
      ) {
        trustedSnapshot = { lead: leadVideo.currentTime, peer: peerVideo.currentTime }
      }
    }

    const commit = (allowHandoff: boolean): { committed: boolean; clean: boolean } => {
      if (!allowHandoff) return { committed: false, clean: true }
      if (committed) return cachedCommit
      committed = true
      if (
        this.disposed
        || hold.forbidCommit
        || startGen[role] !== this.sourceGeneration[role]
        || startGen[peer] !== this.sourceGeneration[peer]
        || leadVideo !== this.engine.element(role)
        || peerVideo !== this.engine.element(peer)
      ) {
        cachedCommit = { committed: false, clean: false }
        return cachedCommit
      }
      const outcome = finalOutcome
      if (!outcome || outcome.accountingCorrupted || outcome.windowExpired) {
        cachedCommit = { committed: false, clean: false }
        return cachedCommit
      }
      const afterLead = outcome.afterLeadTime
      const afterPeer = outcome.afterPeerTime
      if (afterLead === null || afterPeer === null || !Number.isFinite(afterLead) || !Number.isFinite(afterPeer)) {
        cachedCommit = { committed: false, clean: false }
        return cachedCommit
      }
      const actualHold = (afterPeer - initialPeerTime) - (afterLead - initialLeadTime)
      if (!Number.isFinite(actualHold) || actualHold < -0.15 || actualHold > request.requestedSeconds + 2.5) {
        cachedCommit = { committed: false, clean: false }
        return cachedCommit
      }
      const nextRoleRewind = roundMs(baseApplied[role] + Math.max(0, actualHold))
      this.applied = { ...baseApplied, [role]: nextRoleRewind }
      cachedCommit = { committed: true, clean: true }
      return cachedCommit
    }

    const handoff: PendingSeekHandoff = {
      settled: settledPromise,
      commit,
    }

    let finishPromise: Promise<PauseHoldResumeResult> | null = null
    const releaseHold = (): void => {
      hold.state = 'released'
      if (this.activeSyncHold === hold) this.activeSyncHold = null
      if (!this.disposed) this.reconcileAutoSwitchMute()
      wake()
      resolveSettled()
    }
    const finish = (allowResume: boolean): Promise<PauseHoldResumeResult> => {
      if (finishPromise) return finishPromise
      detachListeners()
      const canStillResume = allowResume
        && !hold.forbidResume
        && !this.disposed
        && startIntent === this.playbackIntentRevision
        && this.playingValue
        && startGen[role] === this.sourceGeneration[role]
        && leadVideo === this.engine.element(role)
        && !this.engine.playbackSample(role).rewindWindowExpired
        && this.engine.getState()[role].status === 'ready'
        && this.engine.getState()[role].error === null
        && !leadVideo.ended

      if (!canStillResume) {
        try {
          const timeline = readTimelineStatus()
          const windowExpired = timeline.leadWindowExpired || timeline.peerWindowExpired
          const ownershipBroken = readOwnershipBroken(false)
          const accountingCorrupted = timeline.corrupted || windowExpired
          const afterLeadTime = !this.disposed && Number.isFinite(leadVideo.currentTime) ? leadVideo.currentTime : null
          const afterPeerTime = !this.disposed && Number.isFinite(peerVideo.currentTime) ? peerVideo.currentTime : null
          if (!this.disposed) this.frameSampler?.invalidateSyncHoldBoundary(role)
          const result: PauseHoldResumeResult = {
            ok: !allowResume || (!this.disposed && !leadVideo.paused),
            afterLeadTime,
            afterPeerTime,
            interrupted: timeline.corrupted || ownershipBroken,
            windowExpired,
            accountingCorrupted,
          }
          finalOutcome = result
          finishPromise = Promise.resolve(result)
          return finishPromise
        } finally {
          releaseHold()
        }
      }

      // Snapshot clean pre-resume media times before play() begins so a mid-resume user pause
      // or play() failure/timeout never discards physical rewind that already occurred.
      captureTrustedSnapshot()
      hold.state = 'resuming'
      finishPromise = (async (): Promise<PauseHoldResumeResult> => {
        try {
          let ok = true
          let timedOut = false
          let playErr: unknown = null
          try {
            const rawPlay = leadVideo.play()
            if (rawPlay && typeof rawPlay.then === 'function') {
              const safePlay = rawPlay.then(
                () => ({ ok: true as const }),
                (err: unknown) => ({ ok: false as const, err }),
              )
              let timer: ReturnType<typeof setTimeout> | null = null
              const raced = await Promise.race([
                safePlay,
                new Promise<{ ok: false; timedOut: true }>(resolve => {
                  timer = setTimeout(() => resolve({ ok: false, timedOut: true }), 1_500)
                }),
              ])
              if (timer !== null) clearTimeout(timer)
              if (!raced.ok) {
                ok = false
                if ('timedOut' in raced) timedOut = true
                else playErr = raced.err
              }
            }
          } catch (err) {
            ok = false
            playErr = err
          }

          if (this.disposed) {
            const result: PauseHoldResumeResult = {
              ok: false,
              ...(timedOut ? { timedOut: true } : {}),
              afterLeadTime: null,
              afterPeerTime: null,
              interrupted: true,
              windowExpired: false,
              accountingCorrupted: true,
            }
            finalOutcome = result
            return result
          }

          // Inspect timeline integrity BEFORE reporting any non-fatal resume error so our own
          // autoplay error state is not mistaken for media corruption.
          const postTimeline = readTimelineStatus()
          const ownershipBroken = readOwnershipBroken(false)
          const stillOwned = !ownershipBroken
            && this.playingValue
            && startGen[role] === this.sourceGeneration[role]
            && leadVideo === this.engine.element(role)
          if (!ok && playErr !== null && stillOwned && !postTimeline.leadWindowExpired) {
            const isAbort = playErr instanceof Error && playErr.name === 'AbortError'
            if (!isAbort) {
              this.engine.reportPlaybackResumeError(role, playErr)
            }
          }

          this.frameSampler?.invalidateSyncHoldBoundary(role)
          const windowExpired = postTimeline.leadWindowExpired || postTimeline.peerWindowExpired
          const accountingCorrupted = postTimeline.corrupted || windowExpired
          const trusted = ownershipBroken ? trustedSnapshot : null
          const afterLeadTime = trusted !== null
            ? trusted.lead
            : (Number.isFinite(leadVideo.currentTime) ? leadVideo.currentTime : null)
          const afterPeerTime = trusted !== null
            ? trusted.peer
            : (Number.isFinite(peerVideo.currentTime) ? peerVideo.currentTime : null)
          const result: PauseHoldResumeResult = {
            ok: ok && !leadVideo.paused,
            ...(timedOut ? { timedOut: true } : {}),
            afterLeadTime,
            afterPeerTime,
            interrupted: postTimeline.corrupted || ownershipBroken,
            windowExpired,
            accountingCorrupted,
          }
          finalOutcome = result
          return result
        } finally {
          releaseHold()
        }
      })()
      return finishPromise
    }

    const abortSync = (allowResume: boolean): void => {
      if (!allowResume) hold.forbidResume = true
      if (hold.state === 'resuming' && !allowResume) {
        captureTrustedSnapshot()
      }
      void finish(allowResume)
      void settledPromise.then(() => {
        if (
          committed
          || this.disposed
          || hold.forbidCommit
          || this.pendingOffset !== null
          || this.offsetDrain !== null
          || this.playbackPending > 0
          || this.manualOffsetRevision !== startManualOffsetRevision
          || this.interruptedAutomaticSeek === handoff
        ) {
          return
        }
        const res = commit(true)
        if (res.committed) {
          this.requestedOffset = offsetFromRewind(this.applied)
          this.notify()
        }
      })
    }

    const hold: ActiveSyncHold = {
      id: holdId,
      role,
      peer,
      state: 'holding',
      forbidResume: false,
      forbidCommit: false,
      externalAbortReason: null,
      wake,
      abort: (allowResume, reason) => {
        if (!allowResume) hold.forbidResume = true
        if (hold.state === 'resuming' && !allowResume) {
          captureTrustedSnapshot()
        }
        if (reason) hold.externalAbortReason ??= reason
        wake()
      },
    }

    // Register hold ownership BEFORE calling video.pause() so synchronous pause listeners
    // (auto-switch mute reconciliation, danmaku drain, playback observation) see it immediately.
    this.activeSyncHold = hold
    this.automaticSeek = handoff
    void settledPromise.finally(() => {
      if (this.automaticSeek === handoff) this.automaticSeek = null
    })
    attachListeners()
    this.frameSampler?.invalidateSyncHoldBoundary(role)
    try {
      leadVideo.pause()
    } catch {
      detachListeners()
      hold.state = 'released'
      if (this.activeSyncHold === hold) this.activeSyncHold = null
      if (this.automaticSeek === handoff) this.automaticSeek = null
      resolveSettled()
      return null
    }
    if (!leadVideo.paused) {
      detachListeners()
      hold.state = 'released'
      if (this.activeSyncHold === hold) this.activeSyncHold = null
      if (this.automaticSeek === handoff) this.automaticSeek = null
      resolveSettled()
      return null
    }

    return {
      role,
      peer,
      initialLeadTime,
      initialPeerTime,
      sample: (): PauseHoldSample => {
        const timeline = readTimelineStatus()
        const ownershipBroken = readOwnershipBroken(true)
        const windowExpired = timeline.leadWindowExpired || timeline.peerWindowExpired
        const interrupted = timeline.corrupted || ownershipBroken || hold.externalAbortReason !== null
        const m = this.disposed ? null : this.engine.getState()
        const peerS = this.disposed ? null : this.engine.playbackSample(peer)
        const peerAdvancingHealthy = !interrupted
          && !windowExpired
          && peerS !== null
          && m !== null
          && !peerS.busy
          && !m[peer].buffering
          && peerVideo.readyState >= 3
        return {
          leadTime: leadVideo.currentTime,
          peerTime: peerVideo.currentTime,
          leadPaused: leadVideo.paused,
          peerAdvancingHealthy,
          interrupted,
          windowExpired,
          leadWindowExpired: timeline.leadWindowExpired,
          ...(hold.externalAbortReason ? { failureReason: hold.externalAbortReason } : {}),
        }
      },
      onWake: listener => {
        wakeListeners.add(listener)
        return () => { wakeListeners.delete(listener) }
      },
      finish,
      abortSync,
      markCommitted: (clean: boolean) => {
        if (committed) return
        committed = true
        cachedCommit = { committed: false, clean }
      },
    }
  }

  private pickMicroStepSeek(
    delta: number,
    allowLeadingRewind = true,
  ): { role: SourceRole; from: number; target: number } | null {
    const absDelta = Math.abs(delta)
    const laggingRole: SourceRole = delta > 0 ? 'commentary' : 'official'
    const leadingRole: SourceRole = delta > 0 ? 'official' : 'commentary'
    const laggingSnap = this.engine.snapshot(laggingRole)
    if (laggingSnap?.ready && this.applied[laggingRole] >= absDelta - 1e-6) {
      const range = seekableRange(laggingSnap.timebase)
      let upperBound = range.end
      if (laggingSnap.timebase.kind === 'live') {
        const ceiling = this.roleLiveTarget(laggingRole)
        const safeEnd = ceiling != null && Number.isFinite(ceiling)
          ? Math.min(range.end, Math.max(range.start, ceiling))
          : Math.max(range.start, range.end - LIVE_SYNC_MARGIN_SECONDS)
        upperBound = Math.min(range.end, Math.max(laggingSnap.currentTime, safeEnd))
      }
      if (upperBound - laggingSnap.currentTime >= absDelta - 1e-6) {
        return {
          role: laggingRole,
          from: laggingSnap.currentTime,
          target: Math.min(upperBound, laggingSnap.currentTime + absDelta),
        }
      }
    }
    if (!allowLeadingRewind) return null
    const leadingSnap = this.engine.snapshot(leadingRole)
    if (leadingSnap?.ready) {
      const range = seekableRange(leadingSnap.timebase)
      if (leadingSnap.currentTime - range.start >= absDelta - 1e-6) {
        return {
          role: leadingRole,
          from: leadingSnap.currentTime,
          target: Math.max(range.start, leadingSnap.currentTime - absDelta),
        }
      }
    }
    return null
  }

  private async applyOffsetRequest(
    nextOffset: number,
    boundary: number,
    fromAuto = false,
    allowManualNudge = true,
    reset = false,
  ): Promise<{ plan: OffsetPlan; interrupted: boolean }> {
    const active = () => !this.disposed && boundary === this.offsetBoundary
    const cancelled = (interrupted = false) => {
      if (!this.pendingOffset) this.requestedOffset = offsetFromRewind(this.applied)
      this.notify()
      return { plan: this.currentOffsetPlan(offsetFromRewind(this.applied)), interrupted }
    }
    if (!active()) return cancelled()
    const plan = this.currentOffsetPlan(nextOffset)
    // Each source is replanned after the preceding native seek. Publish the moves
    // actually attempted, not limits from a live window that may have changed meanwhile.
    plan.seeks = []
    plan.missingRoles = []
    plan.limited = false
    delete plan.limitReason
    this.planValue = plan

    const rawInitialRemaining = nextOffset - offsetFromRewind(this.applied)
    const initialRemaining = roundMs(rawInitialRemaining)
    const hasCommonRewind = Math.min(this.applied.official, this.applied.commentary) >= 0.001

    // Pure S5 micro-step path (<= 0.04 s deadband): execute a single-role net-delta seek
    // without unwinding common carried rewind or starting manualNudge / settling watches.
    // Explicit `resetOffset()` (and zero-target unwinds with symmetric lag) always run the
    // per-role unwind loop so clearing rewind never rewinds VOD or strands common lag.
    if (
      !fromAuto
      && !reset
      && !(nextOffset === 0 && hasCommonRewind)
      && !this.pendingOffset
      && Math.abs(initialRemaining) <= MANUAL_NUDGE_DEADBAND_SECONDS
    ) {
      if (Math.abs(rawInitialRemaining) < 0.001) {
        if (!hasCommonRewind || nextOffset !== 0) {
          plan.rewindAfter = { ...this.applied }
          plan.effectiveOffset = offsetFromRewind(this.applied)
          this.notify()
          return { plan, interrupted: false }
        }
      } else {
        // Use unrounded `rawInitialRemaining` to compute `exactTo` so sub-millisecond deltas
        // just above the 0.01 s S5 no-op threshold (e.g. 0.0104 s) are not rounded into no-ops.
        const micro = this.pickMicroStepSeek(rawInitialRemaining, nextOffset !== 0)
        if (micro) {
          plan.seeks.push({
            role: micro.role,
            from: roundMs(micro.from),
            to: roundMs(micro.target),
            exactTo: micro.target,
            requested: roundMs(micro.target),
            clamped: false,
            shortfall: 0,
          })
          const { outcome, commit } = await this.runTrackedOffsetSeek(micro.role, micro.target)
          const microCaptured = commit(false)
          if (!active()) return cancelled(!microCaptured.clean)
          plan.rewindAfter = { ...this.applied }
          plan.effectiveOffset = offsetFromRewind(this.applied)
          if (outcome.dispatched && !outcome.ok) {
            this.notice('warn', `${roleName(micro.role)}未能跳转到目标位置`)
          }
          const commentary = this.engine.snapshot('commentary')
          if (commentary) this.timeline.handleSeek(commentary.currentTime)
          this.notify()
          return { plan, interrupted: !microCaptured.clean }
        }
      }
    }

    if (
      allowManualNudge
      && !fromAuto
      && !(nextOffset === 0 && hasCommonRewind)
      && !this.pendingOffset
      && Math.abs(initialRemaining) > MANUAL_NUDGE_DEADBAND_SECONDS
      && this.canUseManualNudge()
    ) {
      const nudgeRole = this.chooseManualNudgeRole(initialRemaining)
      if (nudgeRole !== null) {
        const directThreshold = this.manualDirectNudgeThreshold(nudgeRole)
        if (
          Math.abs(initialRemaining) <= directThreshold
          && this.startManualNudge(nextOffset, {
            mode: 'nudging',
            offsetBoundary: boundary,
            manualRevision: this.manualOffsetRevision,
            reset,
          })
        ) {
          plan.rewindAfter = { ...this.applied }
          plan.effectiveOffset = offsetFromRewind(this.applied)
          this.notify()
          return { plan, interrupted: false }
        }
      }
    }

    const failedRoles: SourceRole[] = []
    const liveSeekRoles = new Set<SourceRole>()
    let seekInterrupted = false
    for (const role of SOURCE_ROLES) {
      if (!active()) return cancelled(seekInterrupted)
      const currentPlan = this.currentOffsetPlan(nextOffset)
      const seek = currentPlan.seeks.find(entry => entry.role === role)
      if (!seek) {
        this.applied = { ...this.applied, [role]: currentPlan.rewindAfter[role] }
        if (currentPlan.missingRoles.includes(role)) {
          plan.missingRoles.push(role)
          plan.limited = true
          plan.limitReason = 'not-ready'
        }
        continue
      }
      const isLive = this.engine.snapshot(seek.role)?.timebase.kind === 'live'
      plan.seeks.push(seek)
      if (seek.clamped) {
        plan.limited = true
        if (plan.limitReason !== 'not-ready') plan.limitReason = 'buffer-limit'
      }
      const { outcome, commit } = await this.runTrackedOffsetSeek(seek.role, seek.exactTo ?? seek.to)
      const captured = commit(false)
      if (!captured.clean) seekInterrupted = true
      if (!active()) return cancelled(seekInterrupted)
      if (!captured.clean) {
        if (!outcome.ok) failedRoles.push(seek.role)
        break
      }
      if (isLive && outcome.dispatched && outcome.settled && outcome.clean) {
        liveSeekRoles.add(seek.role)
      }
      if (!outcome.ok) {
        failedRoles.push(seek.role)
      }
      // Finish the native seek, then skip obsolete remaining work for a newer target.
      if (this.pendingOffset) break
    }

    // Mixed live/VOD compensation: if a live forward unwind was clamped at its live ceiling
    // during a non-zero offset change (or its mid-run manual-nudge fallback) while the peer is a
    // ready VOD stream with rewind room, absorb the remaining offset on VOD instead of failing
    // with buffer-limit. Explicit `resetOffset()` / zero-target unwinds stay strict so clearing
    // rewind to live never silently adds common lag to VOD.
    const clampedLiveForward = plan.seeks.find(
      seek => seek.clamped && seek.requested > seek.from && this.isLiveRoleForNudge(seek.role),
    )
    const remainingBeforeComp = roundMs(nextOffset - offsetFromRewind(this.applied))
    if (
      !seekInterrupted
      && !this.pendingOffset
      && active()
      && !reset
      && nextOffset !== 0
      && plan.limitReason === 'buffer-limit'
      && clampedLiveForward
      && Math.abs(remainingBeforeComp) > MANUAL_NUDGE_DEADBAND_SECONDS
    ) {
      const vodRole: SourceRole = clampedLiveForward.role === 'official' ? 'commentary' : 'official'
      const vodSnap = this.engine.snapshot(vodRole)
      if (vodSnap?.ready && vodSnap.timebase.kind === 'vod') {
        const vodRange = seekableRange(vodSnap.timebase)
        const vodRequested = vodRole === 'official'
          ? vodSnap.currentTime - remainingBeforeComp
          : vodSnap.currentTime + remainingBeforeComp
        const vodTarget = Math.min(vodRange.end, Math.max(vodRange.start, vodRequested))
        if (Math.abs(vodTarget - vodSnap.currentTime) >= 0.001) {
          const vodClamped = Math.abs(vodTarget - vodRequested) > 0.001
          plan.seeks.push({
            role: vodRole,
            from: roundMs(vodSnap.currentTime),
            to: roundMs(vodTarget),
            exactTo: vodTarget,
            requested: roundMs(vodRequested),
            clamped: vodClamped,
            shortfall: roundMs(Math.abs(vodRequested - vodTarget)),
          })
          const { outcome: vodOutcome, commit: commitVod } = await this.runTrackedOffsetSeek(vodRole, vodTarget)
          const vodCaptured = commitVod(false)
          if (!vodCaptured.clean) seekInterrupted = true
          if (!active()) return cancelled(seekInterrupted)
          if (vodOutcome.dispatched && !vodOutcome.ok) failedRoles.push(vodRole)
          const postCompRemaining = roundMs(nextOffset - offsetFromRewind(this.applied))
          if (!seekInterrupted && Math.abs(postCompRemaining) <= MANUAL_NUDGE_DEADBAND_SECONDS) {
            plan.limited = false
            delete plan.limitReason
          }
        }
      }
    }

    plan.rewindAfter = { ...this.applied }
    plan.effectiveOffset = offsetFromRewind(this.applied)

    const remaining = roundMs(nextOffset - plan.effectiveOffset)
    const hasLiveSeek = liveSeekRoles.size > 0
    let nudgedResidual = false
    if (
      allowManualNudge
      && !fromAuto
      && !seekInterrupted
      && !this.pendingOffset
      && !plan.limited
      && hasLiveSeek
      && this.canUseManualNudge(1)
      && Math.abs(remaining) < RATE_NUDGE_SEEK_BOUNDARY_SECONDS
    ) {
      const residualPending = Math.abs(remaining) > MANUAL_NUDGE_DEADBAND_SECONDS
        && this.planManualNudge(remaining) !== null
      const preferredRole = [...liveSeekRoles][0] ?? plan.seeks[0]?.role
      const started = this.startManualNudge(nextOffset, {
        minReadyState: 1,
        mode: 'settling',
        residualPending,
        preferredRole,
        offsetBoundary: boundary,
        manualRevision: this.manualOffsetRevision,
        reset,
      })
      nudgedResidual = started && residualPending
    }

    if (!nudgedResidual) {
      for (const failedRole of failedRoles) {
        this.notice('warn', `${roleName(failedRole)}未能跳转到目标位置`)
      }
    }

    if (plan.limitReason === 'buffer-limit') {
      this.notice('warn', describeBufferLimit(plan))
    } else if (plan.limitReason === 'not-ready') {
      this.notice('warn', '片源未就绪，未完全调整')
    }

    // A rewound commentary source is showing older content, so danmaku parked for the
    // live edge must wait out the difference rather than being expired as stale.
    const commentary = this.engine.snapshot('commentary')
    if (commentary) this.timeline.handleSeek(commentary.currentTime)

    this.notify()
    return { plan, interrupted: seekInterrupted }
  }

  private isLiveRoleForNudge(role: SourceRole): boolean {
    const snap = this.engine.snapshot(role)
    return Boolean(snap?.ready && snap.timebase.kind === 'live')
  }

  private canUseManualNudge(minReadyState = 2): boolean {
    if (this.disposed || this.suspended || this.pipPresentationReduced || this.autoSync.isActive) {
      return false
    }
    const media = this.engine.getState()
    return SOURCE_ROLES.every(role => {
      if (media[role].status !== 'ready' || this.changingSources.has(role) || this.qualityBusy[role]) return false
      const snap = this.engine.snapshot(role)
      if (!snap?.ready || !Number.isFinite(snap.currentTime)) return false
      const video = this.engine.element(role)
      return !video.paused && !video.seeking && !video.ended && video.readyState >= minReadyState
    })
  }

  private forwardHeadroomForNudge(role: SourceRole): number {
    const snap = this.engine.snapshot(role)
    if (!snap?.ready || !Number.isFinite(snap.currentTime)) return 0
    if (snap.timebase.kind === 'vod') return Math.max(0, snap.timebase.duration - snap.currentTime)
    const ceiling = this.roleLiveTarget(role)
    const safeEnd = ceiling != null && Number.isFinite(ceiling)
      ? Math.min(snap.timebase.seekableEnd, ceiling)
      : snap.timebase.seekableEnd - 3
    const headroom = safeEnd - snap.currentTime
    return Number.isFinite(headroom) ? Math.max(0, headroom) : 0
  }

  private chooseManualNudgeRole(remaining: number): SourceRole | null {
    const errorAbs = Math.abs(roundMs(remaining))
    if (errorAbs <= MANUAL_NUDGE_DEADBAND_SECONDS) return null
    const leadingRole: SourceRole = remaining > 0 ? 'official' : 'commentary'
    const laggingRole: SourceRole = leadingRole === 'official' ? 'commentary' : 'official'
    const leadingLive = this.isLiveRoleForNudge(leadingRole)
    const laggingLive = this.isLiveRoleForNudge(laggingRole)
    const laggingHasRewind = this.applied[laggingRole] > MANUAL_NUDGE_DEADBAND_SECONDS

    // If the lagging role is a VOD stream carrying rewind, let normal seek unwind VOD
    // instead of slowing the live peer and accumulating unnecessary common lag.
    if (laggingHasRewind && !laggingLive) return null

    if (laggingHasRewind && laggingLive) {
      if (leadingLive) {
        // Live + live: drain carried rewind first whenever safe forward headroom exists,
        // otherwise fall back to slowing the live leading peer.
        return this.forwardHeadroomForNudge(laggingRole) >= 0.35 ? laggingRole : leadingRole
      }
      // Mixed live (lagging) + VOD (leading): never switch onto VOD mid-run, so only admit
      // the live lagging role when its usable rewind AND usable headroom cover the full step.
      const neededCorrection = Math.max(0, roundMs(errorAbs - MANUAL_NUDGE_DEADBAND_SECONDS))
      const usableRewind = Math.max(0, roundMs(this.applied[laggingRole] - MANUAL_NUDGE_DEADBAND_SECONDS))
      const usableHeadroom = Math.max(0, roundMs(this.forwardHeadroomForNudge(laggingRole) - 0.25))
      return usableRewind >= neededCorrection && usableHeadroom >= neededCorrection ? laggingRole : null
    }

    return leadingLive ? leadingRole : null
  }

  /** Sub-GOP manual deltas on live streams converge directly by playback rate without flushing the decoder. */
  private manualDirectNudgeThreshold(role: SourceRole | null): number {
    if (!role || !this.isLiveRoleForNudge(role)) return 0
    return MANUAL_DIRECT_NUDGE_THRESHOLD_SECONDS
  }

  private setAudioDriftLocalNudge(rate: number): void {
    if (this.localNudgeOwner === 'manual' || this.localNudgeOwner === 'auto') return
    if (Math.abs(rate - 1) >= 1e-4) {
      this.localNudgeOwner = 'audio-drift'
      this.syncRateArbiterLocalNudgeBounds('official')
      this.rateArbiter.setLocalNudge('official', rate)
      return
    }
    if (this.localNudgeOwner === 'audio-drift') {
      this.localNudgeOwner = null
      this.rateArbiter.clearLocalNudge('official')
    }
  }

  private setManualLocalNudge(role: SourceRole, rate: number): void {
    if (this.localNudgeOwner === 'audio-drift') this.drift.hold()
    this.localNudgeOwner = 'manual'
    this.syncRateArbiterLocalNudgeBounds(role)
    this.rateArbiter.setLocalNudge(role, rate)
  }

  private releaseManualLocalNudge(): void {
    if (this.localNudgeOwner !== 'manual') return
    this.localNudgeOwner = null
    this.rateArbiter.clearLocalNudge()
  }

  private manualNudgeConfig(role: SourceRole): RoleRateLimits {
    const silent = this.isRoleSilentForNudge(role)
    const isLive = this.isLiveRoleForNudge(role)
    return resolveRoleRateLimits({
      silent,
      isLive,
      headroomSeconds: isLive ? this.forwardHeadroomForNudge(role) : Infinity,
      audibleGain: 0.5,
    })
  }

  private manualNudgeBudgetMs(
    error: number,
    role: SourceRole,
    rate: number,
    cfg = this.manualNudgeConfig(role),
  ): number | null {
    const { peakRate, maxRateOffset: directionalMaxOffset } = directionalPeakNudge(rate, cfg)
    if (directionalMaxOffset < 0.01) return null
    this.syncRateArbiterLocalNudgeBounds(role)
    const peakSpeed = this.rateArbiter.projectedNudgeSpeed(role, peakRate)
    if (peakSpeed < 0.01) return null
    const estimatedSec = estimateRateNudgeSeconds(error, peakSpeed, {
      deadbandSeconds: MANUAL_NUDGE_DEADBAND_SECONDS,
      gain: cfg.gain,
      silent: cfg.silent,
      maxRateOffset: directionalMaxOffset,
    })
    if (!Number.isFinite(estimatedSec)) return null
    const neededMs = Math.ceil((estimatedSec + 5) * 1000)
    if (neededMs > MANUAL_NUDGE_MAX_TIMEOUT_MS) return null
    const floorMs = cfg.silent ? MANUAL_SILENT_NUDGE_TIMEOUT_MS : MANUAL_NUDGE_TIMEOUT_MS
    return Math.max(floorMs, neededMs)
  }

  private planManualNudge(remaining: number): { role: SourceRole; rate: number; timeoutMs: number } | null {
    const roundedRemaining = roundMs(remaining)
    if (Math.abs(roundedRemaining) <= MANUAL_NUDGE_DEADBAND_SECONDS || Math.abs(roundedRemaining) >= RATE_NUDGE_SEEK_BOUNDARY_SECONDS) {
      return null
    }
    let role = this.chooseManualNudgeRole(roundedRemaining)
    if (!role) return null
    let cfg = this.manualNudgeConfig(role)
    let action = rateNudgeAction(roundedRemaining, role, {
      seekThresholdSeconds: RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
      deadbandSeconds: MANUAL_NUDGE_DEADBAND_SECONDS,
      gain: cfg.gain,
      silent: cfg.silent,
      minRate: cfg.minRate,
      maxRate: cfg.maxRate,
    })
    if (
      action.kind === 'rate'
      && action.rate > 1
      && (isLiveHeadroomBlocked(this.forwardHeadroomForNudge(action.role)) || this.applied[action.role] <= MANUAL_NUDGE_DEADBAND_SECONDS)
    ) {
      const nextRole: SourceRole = action.role === 'official' ? 'commentary' : 'official'
      if (!this.isLiveRoleForNudge(nextRole)) return null
      role = nextRole
      cfg = this.manualNudgeConfig(role)
      action = rateNudgeAction(roundedRemaining, role, {
        seekThresholdSeconds: RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
        deadbandSeconds: MANUAL_NUDGE_DEADBAND_SECONDS,
        gain: cfg.gain,
        silent: cfg.silent,
        minRate: cfg.minRate,
        maxRate: cfg.maxRate,
      })
    }
    if (action.kind !== 'rate' || !this.isLiveRoleForNudge(action.role)) return null
    const timeoutMs = this.manualNudgeBudgetMs(roundedRemaining, action.role, action.rate, cfg)
    if (timeoutMs === null) return null
    return { role: action.role, rate: action.rate, timeoutMs }
  }

  private startManualNudge(
    targetOffset: number,
    options: {
      minReadyState?: number
      mode?: 'nudging' | 'settling'
      residualPending?: boolean
      preferredRole?: SourceRole
      offsetBoundary?: number
      manualRevision?: number
      reset?: boolean
    } = {},
  ): boolean {
    const minReadyState = options.minReadyState ?? 2
    const mode = options.mode ?? 'nudging'
    const residualPending = Boolean(options.residualPending)
    this.cancelManualNudge(false)
    if (!this.canUseManualNudge(minReadyState)) return false
    const officialSnap = this.engine.snapshot('official')
    const commentarySnap = this.engine.snapshot('commentary')
    if (!officialSnap || !commentarySnap) return false
    const remaining = roundMs(targetOffset - offsetFromRewind(this.applied))

    let role: SourceRole
    let rateApplied = false
    let timeoutMs = MANUAL_NUDGE_TIMEOUT_MS
    if (mode === 'nudging') {
      const planned = this.planManualNudge(remaining)
      if (!planned) return false
      role = planned.role
      timeoutMs = planned.timeoutMs
      this.setManualLocalNudge(planned.role, planned.rate)
      rateApplied = true
    } else {
      role = options.preferredRole ?? (this.applied.commentary > this.applied.official ? 'commentary' : 'official')
    }

    const now = this.monotonicNow()
    const stamps: Record<SourceRole, TimelineStamp> = {
      official: this.timelineStampFor('official'),
      commentary: this.timelineStampFor('commentary'),
    }
    const timer = setInterval(() => this.tickManualNudge(), MANUAL_NUDGE_POLL_MS)
    this.manualNudge = {
      mode,
      residualPending,
      rateApplied,
      reset: Boolean(options.reset),
      targetOffset,
      offsetBoundary: options.offsetBoundary ?? this.offsetBoundary,
      manualRevision: options.manualRevision ?? this.manualOffsetRevision,
      role,
      baseApplied: { ...this.applied },
      baseOfficial: officialSnap.currentTime,
      baseCommentary: commentarySnap.currentTime,
      segmentInitialError: remaining,
      peakObservedError: Math.abs(remaining),
      timeoutMs,
      generations: { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary },
      stamps,
      startedAt: now,
      lastTickAt: now,
      observedTick: false,
      lastProgressAt: { official: now, commentary: now },
      lastPositions: { official: officialSnap.currentTime, commentary: commentarySnap.currentTime },
      advancingTicks: 0,
      lastNotifiedTenth: Math.round(Math.abs(this.requestedOffset - offsetFromRewind(this.applied)) * 10),
      timer,
    }
    return true
  }

  private applyManualNudgeProgress(
    active: NonNullable<typeof this.manualNudge>,
    officialTime: number,
    commentaryTime: number,
  ): number {
    const corrected = (commentaryTime - active.baseCommentary) - (officialTime - active.baseOfficial)
    const error = active.segmentInitialError - corrected
    const role = active.role
    const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
    const roleCorrection = role === 'official' ? corrected : -corrected
    const rewind = active.baseApplied[role] + roleCorrection
    this.applied = {
      ...active.baseApplied,
      [role]: roundMs(Math.max(0, rewind)),
      [peer]: roundMs(active.baseApplied[peer] + Math.max(0, -rewind)),
    }
    if (this.planValue) {
      this.planValue = {
        ...this.planValue,
        rewindAfter: { ...this.applied },
        effectiveOffset: offsetFromRewind(this.applied),
      }
    }
    return error
  }

  private tickManualNudge(): void {
    const active = this.manualNudge
    if (!active || this.disposed) { this.cancelManualNudge(false); return }
    const sameGen = SOURCE_ROLES.every(role => this.sourceGeneration[role] === active.generations[role])
    const snaps = {
      official: this.engine.snapshot('official'),
      commentary: this.engine.snapshot('commentary'),
    }
    const samples = {
      official: this.engine.playbackSample('official'),
      commentary: this.engine.playbackSample('commentary'),
    }
    const timelineJumped = SOURCE_ROLES.some(role =>
      hasTimelineJump(active.stamps[role], this.timelineStampFor(role), { allowActiveSeek: false }),
    )
    const readySnaps = Boolean(
      snaps.official?.ready && snaps.commentary?.ready
      && Number.isFinite(snaps.official.currentTime) && Number.isFinite(snaps.commentary.currentTime),
    )
    const invalid = !sameGen || timelineJumped || !readySnaps
      || SOURCE_ROLES.some(role => samples[role].paused || samples[role].ended)
    if (invalid) {
      if (sameGen && !timelineJumped && readySnaps) {
        this.applyManualNudgeProgress(active, snaps.official!.currentTime, snaps.commentary!.currentTime)
      }
      this.finishManualNudge(false)
      return
    }

    const now = this.monotonicNow()
    const officialTime = snaps.official!.currentTime
    const commentaryTime = snaps.commentary!.currentTime
    const deltaO = officialTime - active.lastPositions.official
    const deltaC = commentaryTime - active.lastPositions.commentary
    const elapsedSec = Math.max(0, (now - active.lastTickAt) / 1000)
    const maxPlausible = Math.max(0.5, elapsedSec * 1.4 + 0.35)
    if (deltaO < -0.05 || deltaC < -0.05 || deltaO > maxPlausible || deltaC > maxPlausible) {
      this.finishManualNudge(false)
      return
    }
    active.lastTickAt = now
    active.observedTick = true
    active.lastPositions = { official: officialTime, commentary: commentaryTime }
    if (deltaO > 0.005) active.lastProgressAt.official = now
    if (deltaC > 0.005) active.lastProgressAt.commentary = now
    const minProgress = Math.max(0.01, Math.min(0.05, elapsedSec * 0.15))
    const maxProgress = Math.max(0.35, elapsedSec * 1.35 + 0.15)
    const bothAdvancing = deltaO >= minProgress && deltaO <= maxProgress
      && deltaC >= minProgress && deltaC <= maxProgress
      && samples.official.readyState >= 3 && samples.commentary.readyState >= 3
    active.advancingTicks = bothAdvancing ? active.advancingTicks + 1 : 0

    const error = this.applyManualNudgeProgress(active, officialTime, commentaryTime)
    const roleStalled = SOURCE_ROLES.some(role => now - active.lastProgressAt[role] > MANUAL_NUDGE_STALL_MS)
    const notifyIfTenthChanged = (): void => {
      const tenth = Math.round(Math.abs(this.requestedOffset - offsetFromRewind(this.applied)) * 10)
      if (tenth !== active.lastNotifiedTenth) {
        active.lastNotifiedTenth = tenth
        this.notify()
      }
    }

    let promotedFromSettle = false
    if (active.mode === 'settling') {
      if (active.advancingTicks >= 2) {
        if (Math.abs(roundMs(error)) <= MANUAL_NUDGE_DEADBAND_SECONDS) {
          if (active.residualPending) {
            active.residualPending = false
            this.notify()
          }
          // Keep observing for the full post-seek settle window so a delayed warmup stall
          // after brief initial playback is still accounted for and recovered.
          if (now - active.startedAt >= MANUAL_SETTLE_WATCH_MS) {
            this.finishManualNudge(true, commentaryTime)
          }
          return
        }
        if (Math.abs(roundMs(error)) >= RATE_NUDGE_SEEK_BOUNDARY_SECONDS) {
          this.finishManualNudge(false)
          return
        }
        const planned = this.planManualNudge(error)
        if (!planned) {
          this.finishManualNudge(false)
          return
        }
        // Post-seek keyframe snap or decoder warmup stall left a sub-GOP residual:
        // promote smoothly into bounded rate nudging now that both streams advance.
        active.mode = 'nudging'
        active.residualPending = false
        active.startedAt = now
        active.baseApplied = { ...this.applied }
        active.baseOfficial = officialTime
        active.baseCommentary = commentaryTime
        active.segmentInitialError = error
        active.peakObservedError = Math.abs(error)
        active.role = planned.role
        active.timeoutMs = planned.timeoutMs
        promotedFromSettle = true
      } else {
        if (roleStalled || now - active.startedAt > MANUAL_SETTLE_MAX_MS) {
          this.finishManualNudge(false)
          return
        }
        notifyIfTenthChanged()
        return
      }
    }

    const enqueueVodFallback = (): void => {
      this.finishManualNudge(false)
      if (
        !this.disposed
        && !this.suspended
        && active.offsetBoundary === this.offsetBoundary
        && active.manualRevision === this.manualOffsetRevision
        && !this.pendingOffset
        && !this.offsetDrain
        && this.playbackPending === 0
        && !this.autoSync.isActive
      ) {
        this.pendingOffset = {
          target: active.targetOffset,
          boundary: active.offsetBoundary,
          fromAuto: false,
          allowManualNudge: false,
          reset: active.reset,
          finish: [],
          fail: [],
        }
        this.startOffsetDrain()
      }
    }

    // Before deferring on a stall (or classifying as rate vs seek), check whether a live role
    // that still needs forward unwind has exhausted forward headroom or carried rewind while
    // paired with VOD: a delayed tick can simultaneously exhaust headroom and cross the seek
    // boundary, so decouple the mixed VOD/live fallback from rateNudgeAction's kind.
    const needsForwardOnActiveRole =
      Math.abs(roundMs(error)) > MANUAL_NUDGE_DEADBAND_SECONDS
      && (active.role === 'official' ? error < 0 : error > 0)
    if (
      needsForwardOnActiveRole
      && this.isLiveRoleForNudge(active.role)
      && (isLiveHeadroomBlocked(this.forwardHeadroomForNudge(active.role)) || this.applied[active.role] <= MANUAL_NUDGE_DEADBAND_SECONDS)
    ) {
      const nextRole: SourceRole = active.role === 'official' ? 'commentary' : 'official'
      if (!this.isLiveRoleForNudge(nextRole)) {
        enqueueVodFallback()
        return
      }
    }

    let activeCfg = this.manualNudgeConfig(active.role)
    const preStallAction = rateNudgeAction(error, active.role, {
      seekThresholdSeconds: RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
      deadbandSeconds: MANUAL_NUDGE_DEADBAND_SECONDS,
      gain: activeCfg.gain,
      silent: activeCfg.silent,
      minRate: activeCfg.minRate,
      maxRate: activeCfg.maxRate,
    })

    // While either stream is stalled or buffering, pause rate correction at 1x and defer
    // boundary/convergence exit decisions until both streams resume steady playback.
    if (!bothAdvancing) {
      if (active.rateApplied) this.setManualLocalNudge(active.role, 1)
      if (roleStalled || now - active.startedAt > active.timeoutMs) {
        this.finishManualNudge(false)
        return
      }
      notifyIfTenthChanged()
      return
    }

    let action = preStallAction
    if (action.kind === 'aligned') {
      if (active.advancingTicks >= 2) {
        this.finishManualNudge(true, commentaryTime)
        return
      }
      // Hold at 1x while waiting for consecutive steady ticks before declaring convergence.
      if (active.rateApplied) this.setManualLocalNudge(active.role, 1)
      if (now - active.startedAt > active.timeoutMs) {
        this.finishManualNudge(false)
      }
      return
    }
    if (action.kind === 'seek') {
      if (active.advancingTicks >= 2 || now - active.startedAt > active.timeoutMs) {
        this.finishManualNudge(false)
      } else if (active.rateApplied) {
        this.setManualLocalNudge(active.role, 1)
      }
      return
    }
    if (
      action.rate > 1
      && (isLiveHeadroomBlocked(this.forwardHeadroomForNudge(action.role)) || this.applied[action.role] <= MANUAL_NUDGE_DEADBAND_SECONDS)
    ) {
      const nextRole: SourceRole = action.role === 'official' ? 'commentary' : 'official'
      // Never switch playback-rate nudging onto a VOD role when a live role runs out of
      // forward headroom or carried rewind; hand off to a one-shot serialized seek fallback.
      if (!this.isLiveRoleForNudge(nextRole)) {
        enqueueVodFallback()
        return
      }
      if (active.rateApplied) this.setManualLocalNudge(action.role, 1)
      active.baseApplied = { ...this.applied }
      active.baseOfficial = officialTime
      active.baseCommentary = commentaryTime
      active.segmentInitialError = error
      active.role = nextRole
      activeCfg = this.manualNudgeConfig(active.role)
      action = rateNudgeAction(error, active.role, {
        seekThresholdSeconds: RATE_NUDGE_SEEK_BOUNDARY_SECONDS,
        deadbandSeconds: MANUAL_NUDGE_DEADBAND_SECONDS,
        gain: activeCfg.gain,
        silent: activeCfg.silent,
        minRate: activeCfg.minRate,
        maxRate: activeCfg.maxRate,
      })
      if (action.kind !== 'rate') {
        if (action.kind === 'aligned' && active.advancingTicks >= 2) {
          this.finishManualNudge(true, commentaryTime)
        } else {
          this.finishManualNudge(false)
        }
        return
      }
    }
    active.peakObservedError = Math.max(active.peakObservedError, Math.abs(error))
    let dynamicBudget = this.manualNudgeBudgetMs(active.peakObservedError, action.role, action.rate, activeCfg)
    if (dynamicBudget === null) {
      const remainingBudget = this.manualNudgeBudgetMs(error, action.role, action.rate, activeCfg)
      if (remainingBudget === null) {
        this.finishManualNudge(false)
        return
      }
      dynamicBudget = Math.min(MANUAL_NUDGE_MAX_TIMEOUT_MS, Math.max(active.timeoutMs, (now - active.startedAt) + remainingBudget))
    }
    active.timeoutMs = Math.max(active.timeoutMs, dynamicBudget)
    if (now - active.startedAt > active.timeoutMs) {
      this.finishManualNudge(false)
      return
    }
    this.setManualLocalNudge(action.role, action.rate)
    active.rateApplied = true
    const tenth = Math.round(Math.abs(this.requestedOffset - offsetFromRewind(this.applied)) * 10)
    if (promotedFromSettle || tenth !== active.lastNotifiedTenth) {
      active.lastNotifiedTenth = tenth
      this.notify()
    }
  }

  private finishManualNudge(completed: boolean, commentaryTime?: number): void {
    const active = this.manualNudge
    if (!active) return
    clearInterval(active.timer)
    this.manualNudge = null
    if (active.rateApplied) this.releaseManualLocalNudge()
    if (completed) {
      const time = commentaryTime ?? this.engine.snapshot('commentary')?.currentTime
      if (time !== undefined && Number.isFinite(time)) this.timeline.handleSeek(time)
    }
    this.resetPlaybackObservation()
    this.resetAutoSwitchObservation(this.monotonicNow())
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.notify()
  }

  cancelManualNudge(notify = true): void {
    const active = this.manualNudge
    if (!active) return
    clearInterval(active.timer)
    this.manualNudge = null
    if (!this.disposed && SOURCE_ROLES.every(role => this.sourceGeneration[role] === active.generations[role])) {
      const officialSnap = this.engine.snapshot('official')
      const commentarySnap = this.engine.snapshot('commentary')
      const timelineJumped = SOURCE_ROLES.some(role =>
        hasTimelineJump(active.stamps[role], this.timelineStampFor(role), { allowActiveSeek: false }),
      )
      if (!timelineJumped && officialSnap?.ready && commentarySnap?.ready
        && Number.isFinite(officialSnap.currentTime) && Number.isFinite(commentarySnap.currentTime)) {
        const deltaO = officialSnap.currentTime - active.lastPositions.official
        const deltaC = commentarySnap.currentTime - active.lastPositions.commentary
        const elapsedSec = Math.max(0, (this.monotonicNow() - active.lastTickAt) / 1000)
        const maxPlausible = Math.max(0.15, elapsedSec * 1.4 + 0.15)
        const plausible = deltaO >= -0.05 && deltaC >= -0.05 && deltaO <= maxPlausible && deltaC <= maxPlausible
        if (plausible) {
          this.applyManualNudgeProgress(active, officialSnap.currentTime, commentarySnap.currentTime)
        }
      }
    }
    if (active.rateApplied) this.releaseManualLocalNudge()
    this.resetPlaybackObservation()
    this.resetAutoSwitchObservation(this.monotonicNow())
    if (notify) this.notify()
  }

  /** Nudge by a step, from the slider's buttons and keyboard. */
  nudgeOffset(delta: number): Promise<OffsetPlan> {
    return this.applyOffset(this.requestedOffset + delta)
  }

  resetOffset(): Promise<OffsetPlan> {
    return this.applyOffset(0, { reset: true })
  }

  // --------------------------------------------------------------- auto sync

  private isSyncReady(role: SourceRole): boolean {
    const media = this.engine.getState()[role]
    if (media.status !== 'ready' || this.changingSources.has(role) || this.qualityBusy[role]
      || !this.engine.snapshot(role)?.ready || this.engine.element(role).readyState < 3) return false
    if (!media.descriptor?.url.includes('/buffer/')) return true
    const buffer = this.bufferStates[role]
    if (buffer) return buffer.state === 'ready' && buffer.seconds >= 4
    const timebase = media.timebase
    return !!timebase && (timebase.kind === 'vod' ? timebase.duration >= 4
      : timebase.seekableEnd - timebase.seekableStart >= 4)
  }

  private canObservePlayback(): boolean {
    return !this.disposed && !this.pipPresentationReduced && !this.autoSync.isRunning
      && !this.automaticSeek && !this.activeSyncHold && !this.offsetDrain && this.playbackPending === 0
      && !this.manualNudge && !this.syncingLiveForAlign && !this.reconnectCatchupActive
      && this.changingSources.size === 0 && !SOURCE_ROLES.some(role => this.qualityBusy[role]
        || this.engine.playbackSample(role).busy)
  }

  private resetPlaybackObservation(): void {
    this.progress = createPlaybackProgress()
    this.diagnosticProgress = { official: createPlaybackProgress(), commentary: createPlaybackProgress() }
    this.reconnectedRoles.clear()
    this.episodeStalledRoles.clear()
    for (const role of SOURCE_ROLES) {
      this.diagnostics.endStall(role)
      const sample = this.engine.playbackSample(role)
      this.continuity[role] = sample.discontinuities
      this.observationRevision[role] = sample.observationRevision
    }
  }

  private startPlaybackObservation(): void {
    if (this.observationTimer !== null || this.disposed) return
    this.observationAt = null
    this.observationTimer = setInterval(() => this.observePlayback(), 500)
  }

  private stopPlaybackObservation(): void {
    ++this.playbackIntentRevision
    if (this.observationTimer !== null) clearInterval(this.observationTimer)
    this.observationTimer = null
    this.resetPlaybackObservation()
    for (const role of SOURCE_ROLES) {
      this.lastObservedDiscontinuities[role] = this.engine.playbackSample(role).discontinuities
    }
  }

  private currentLiveBehind(role: SourceRole): number | null {
    const target = this.roleStaticLiveTarget(role)
    if (target === null) return null
    return Math.max(0, target - this.engine.element(role).currentTime)
  }

  private clampIntentionalExtraLag(role: SourceRole): void {
    const behind = this.currentLiveBehind(role)
    if (behind === null) {
      this.intentionalExtraLag[role] = 0
      return
    }
    const maxUnplanned = Math.max(0, behind - this.applied[role])
    if (this.intentionalExtraLag[role] > maxUnplanned) {
      this.intentionalExtraLag[role] = Math.round(maxUnplanned * 1000) / 1000
    }
  }

  private releaseReconnectCatchupActive(owner: number): void {
    if (this.reconnectCatchupActiveOwner === owner) {
      this.reconnectCatchupActiveOwner = null
    }
  }

  private clearReconnectCatchup(role?: SourceRole): void {
    const roles = role ? [role] : SOURCE_ROLES
    for (const candidate of roles) {
      this.reconnectCatchupState[candidate] = null
    }
  }

  private abortReconnectCatchupWait(): void {
    ++this.reconnectCatchupToken
    if (this.pendingReconnectWaits.size > 0) {
      const waits = [...this.pendingReconnectWaits]
      this.pendingReconnectWaits.clear()
      for (const cancel of waits) cancel()
    }
    if (this.reconnectCatchupInFlight.size === 0) {
      this.reconnectCatchupActiveOwner = null
    }
  }

  private armReconnectCatchup(role: SourceRole, _reason: 'buffer-reconnect' | 'discontinuity'): void {
    if (
      this.disposed
      || this.suspended
      || this.changingSources.has(role)
      || this.qualityBusy[role]
      || this.revivingBuffer.has(role)
      || this.isRoleInCommercialBreak(role)
    ) return
    const snap = this.engine.snapshot(role)
    const timebase = snap?.timebase ?? this.engine.getState()[role].timebase
    if (timebase?.kind !== 'live') return
    const now = this.now()
    const generation = this.sourceGeneration[role]
    const existing = this.reconnectCatchupState[role]
    if (existing && existing.generation === generation && now - existing.armedAt <= RECONNECT_CATCHUP_WINDOW_MS) {
      // Join the active reconnect episode (e.g. buffer-reconnect followed closely by #EXT-X-DISCONTINUITY)
      // without resetting attempts or triggering duplicate recovery realigns.
      return
    }
    this.reconnectCatchupState[role] = {
      id: ++this.reconnectEpisodeSeq,
      armedAt: now,
      generation,
      attempts: 0,
      lastAttemptAt: 0,
      realignTriggered: false,
    }
  }

  private computeUnplannedLiveLagTarget(
    role: SourceRole,
    simultaneousRoles?: ReadonlySet<SourceRole>,
  ): { currentTime: number; liveTarget: number; target: number; excessLag: number } | null {
    if (
      this.disposed
      || this.suspended
      || !this.playingValue
      || this.changingSources.has(role)
      || this.qualityBusy[role]
      || this.revivingBuffer.has(role)
      || this.isRoleInCommercialBreak(role)
      || (this.peerSyncActive && role === this.peerReferenceRole())
    ) return null
    const bufState = this.bufferStates[role]?.state
    if (bufState === 'reconnecting' || bufState === 'stalled' || bufState === 'starting') return null
    const media = this.engine.getState()[role]
    if (media.status !== 'ready') return null
    const video = this.engine.element(role)
    if (video.paused || video.ended || video.seeking || video.readyState < 2) return null
    const snap = this.engine.snapshot(role)
    if (!snap?.ready || snap.timebase.kind !== 'live') return null
    const liveTarget = this.roleStaticLiveTarget(role)
    if (liveTarget === null || !Number.isFinite(liveTarget)) return null
    const currentTime = snap.currentTime
    const behind = Math.max(0, liveTarget - currentTime)
    const appliedRewind = Math.max(0, this.applied[role])
    const unplanned = Math.max(0, behind - appliedRewind)
    const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
    const peerBufState = this.bufferStates[peer]?.state
    const peerEp = this.reconnectCatchupState[peer]
    const peerEpisodeActive = peerEp !== null
      && peerEp.generation === this.sourceGeneration[peer]
      && peerEp.attempts < RECONNECT_CATCHUP_MAX_ATTEMPTS
      && this.now() - peerEp.armedAt <= RECONNECT_CATCHUP_WINDOW_MS
    const peerAlsoRecovering = Boolean(simultaneousRoles?.has(peer))
      || this.bufferReconnectPending.has(peer)
      || peerEpisodeActive
      || this.reconnectedRoles.has(peer)
      || this.episodeStalledRoles.has(peer)
      || this.progress.stalled[peer]
      || peerBufState === 'reconnecting'
      || peerBufState === 'stalled'
    let peerFloor = 0
    if (!peerAlsoRecovering) {
      const peerBehind = this.currentLiveBehind(peer)
      if (peerBehind !== null) {
        peerFloor = Math.max(0, peerBehind - Math.max(0, this.applied[peer]))
      }
    }
    const intentionalFloor = Math.max(0, this.intentionalExtraLag[role])
    const floor = Math.max(peerFloor, intentionalFloor)
    const excessLag = Math.max(0, unplanned - floor)
    if (excessLag <= RECONNECT_CATCHUP_THRESHOLD_SECONDS) return null
    const target = Math.min(liveTarget, liveTarget - appliedRewind - floor)
    if (target <= currentTime + RECONNECT_CATCHUP_THRESHOLD_SECONDS) return null
    // Never jump past the protected rewind/intentional-lag position if DVR seekableStart moved ahead of it.
    if (target < snap.timebase.seekableStart) return null
    return { currentTime, liveTarget, target, excessLag: target - currentTime }
  }

  private computeRecoveryLiveLag(
    roles: SourceRole[],
  ): { roles: SourceRole[]; maxExcess: number } {
    const roleSet = new Set<SourceRole>(roles)
    const lagging: SourceRole[] = []
    let maxExcess = 0
    for (const role of SOURCE_ROLES) {
      if (!roleSet.has(role)) continue
      const plan = this.computeUnplannedLiveLagTarget(role, roleSet)
      if (plan) {
        lagging.push(role)
        maxExcess = Math.max(maxExcess, plan.excessLag)
      }
    }
    return { roles: lagging, maxExcess }
  }

  private refreshRecoveryBehindSeconds(notify = true): void {
    const current = this.playbackRecovery
    if (!current || (current.kind !== 'reconnect' && current.kind !== 'stall')) return
    // Evaluate each role individually so shared deliberate lag on both streams respects peerFloor
    // instead of appearing as single-role recovery lag.
    let maxExcess = 0
    for (const role of SOURCE_ROLES) {
      const plan = this.computeUnplannedLiveLagTarget(role)
      if (plan) maxExcess = Math.max(maxExcess, plan.excessLag)
    }
    const nextBehind = maxExcess > RECONNECT_CATCHUP_THRESHOLD_SECONDS
      ? Math.round(maxExcess * 10) / 10
      : undefined
    if (current.behindSeconds === nextBehind) return
    this.playbackRecovery = nextBehind === undefined
      ? { kind: current.kind, driftSeconds: current.driftSeconds }
      : { kind: current.kind, driftSeconds: current.driftSeconds, behindSeconds: nextBehind }
    if (notify) this.notify()
  }

  private waitForReconnectSyncReady(invalidated: () => boolean, timeoutMs = 5_000): Promise<boolean> {
    const ready = (): boolean => SOURCE_ROLES.every(role => {
      const video = this.engine.element(role)
      return this.isSyncReady(role) && !video.seeking && !video.paused
    })
    if (invalidated()) return Promise.resolve(false)
    if (ready()) return Promise.resolve(true)
    return new Promise(resolve => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(poll)
        off()
        this.pendingQualityWaits.delete(cancel)
        this.pendingReconnectWaits.delete(cancel)
        resolve(ok)
      }
      const cancel = (): void => finish(false)
      const check = (): void => {
        if (invalidated()) finish(false)
        else if (ready()) finish(true)
      }
      const timer = setTimeout(() => finish(ready() && !invalidated()), timeoutMs)
      const poll = setInterval(check, 100)
      const off = this.subscribe(check)
      this.pendingQualityWaits.add(cancel)
      this.pendingReconnectWaits.add(cancel)
    })
  }

  private async runUnplannedLiveCatchupSeeks(
    roles: SourceRole[],
    ctx: {
      generations: Record<SourceRole, number>
      offsetRevision: number
      token: number
      owner: number
      invalidated: () => boolean
    },
  ): Promise<{ movedRoles: SourceRole[]; attempted: boolean }> {
    const targets = SOURCE_ROLES.filter(role => roles.includes(role))
    if (targets.length === 0 || this.disposed || this.playbackPending >= 32 || ctx.invalidated()) {
      return { movedRoles: [], attempted: false }
    }
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    ++this.playbackPending
    const operation = this.playbackDrain.then(async (): Promise<{ movedRoles: SourceRole[]; attempted: boolean }> => {
      if (ctx.invalidated()) return { movedRoles: [], attempted: false }
      const targetSet = new Set<SourceRole>(targets)
      const planned: Array<{
        role: SourceRole
        beforeTime: number
        beforeLiveTarget: number
        target: number
        excessLag: number
        beforeStamp: TimelineStamp
      }> = []
      for (const role of targets) {
        if (ctx.generations[role] !== this.sourceGeneration[role]) continue
        const plan = this.computeUnplannedLiveLagTarget(role, targetSet)
        if (!plan) continue
        planned.push({
          role,
          beforeTime: plan.currentTime,
          beforeLiveTarget: plan.liveTarget,
          target: plan.target,
          excessLag: plan.excessLag,
          beforeStamp: this.timelineStampFor(role),
        })
      }
      if (planned.length === 0) return { movedRoles: [], attempted: false }

      type SettledCatchup = {
        beforeTime: number
        beforeLiveTarget: number
        excessLag: number
        afterTime: number
        afterLiveTarget: number
        clean: boolean
        moved: boolean
      }
      const settled = new Map<SourceRole, SettledCatchup>()
      let committed = false
      let cachedClean = false
      const commitCatchup = (allowHandoff: boolean): { committed: boolean; clean: boolean } => {
        if (committed) return { committed: false, clean: cachedClean }
        committed = true
        if (this.disposed) {
          cachedClean = false
          return { committed: false, clean: false }
        }
        let anyAppliedChanged = false
        let allClean = true
        for (const entry of planned) {
          const info = settled.get(entry.role)
          if (!info || !info.clean || ctx.generations[entry.role] !== this.sourceGeneration[entry.role]) {
            allClean = false
            continue
          }
          const liveAdvance = Math.max(0, info.afterLiveTarget - info.beforeLiveTarget)
          const netForward = (info.afterTime - info.beforeTime) - liveAdvance
          const overshoot = Math.max(0, netForward - info.excessLag)
          if (overshoot > 0.05 && this.applied[entry.role] > 0) {
            const nextRoleApplied = Math.round(Math.max(0, this.applied[entry.role] - overshoot) * 1000) / 1000
            if (nextRoleApplied !== this.applied[entry.role]) {
              this.applied = { ...this.applied, [entry.role]: nextRoleApplied }
              anyAppliedChanged = true
            }
          }
          this.clampIntentionalExtraLag(entry.role)
        }
        if (
          anyAppliedChanged
          && !allowHandoff
          && ctx.offsetRevision === this.manualOffsetRevision
          && !this.pendingOffset
          && !this.offsetDrain
        ) {
          this.requestedOffset = offsetFromRewind(this.applied)
        }
        cachedClean = allClean
        return { committed: anyAppliedChanged, clean: cachedClean }
      }

      for (const entry of planned) this.reconnectCatchupInFlight.add(entry.role)
      const seeksPromise = Promise.allSettled(planned.map(async entry => {
        const outcome = await this.seekEngineDetailed(entry.role, entry.target)
        const afterSnap = this.engine.snapshot(entry.role)
        const afterTime = afterSnap?.currentTime ?? entry.beforeTime
        const afterLiveTarget = this.roleStaticLiveTarget(entry.role) ?? entry.beforeLiveTarget
        const roleClean = outcome.settled && outcome.clean
          && !hasTimelineJump(entry.beforeStamp, this.timelineStampFor(entry.role), { allowActiveSeek: outcome.dispatched })
        const moved = roleClean && (afterTime - entry.beforeTime) > 0.05
        settled.set(entry.role, {
          beforeTime: entry.beforeTime,
          beforeLiveTarget: entry.beforeLiveTarget,
          excessLag: entry.excessLag,
          afterTime,
          afterLiveTarget,
          clean: roleClean,
          moved,
        })
        return { role: entry.role, moved, clean: roleClean }
      })).finally(() => {
        for (const entry of planned) this.reconnectCatchupInFlight.delete(entry.role)
        if (!commitCatchup(false).clean) this.playbackDrainClean = false
        if (this.reconnectCatchupInFlight.size === 0 && ctx.token !== this.reconnectCatchupToken) {
          this.releaseReconnectCatchupActive(ctx.owner)
        }
      })

      const playbackSeek: PendingSeekHandoff = {
        settled: seeksPromise.then(() => undefined, () => undefined),
        commit: commitCatchup,
      }
      this.activePlaybackSeek = playbackSeek
      let results: PromiseSettledResult<{ role: SourceRole; moved: boolean; clean: boolean }>[]
      try {
        results = await seeksPromise
      } finally {
        if (this.activePlaybackSeek === playbackSeek) this.activePlaybackSeek = null
      }

      const movedRoles: SourceRole[] = []
      for (const item of results) {
        if (item.status === 'fulfilled' && item.value.moved) movedRoles.push(item.value.role)
      }
      if (!this.disposed && movedRoles.length > 0) {
        for (const role of movedRoles) {
          this.frameSampler?.resetRole(role)
        }
        if (movedRoles.includes('commentary')) {
          const commentary = this.engine.snapshot('commentary')
          if (commentary) this.timeline.handleSeek(commentary.currentTime)
        }
        this.resetPlaybackObservation()
        this.resetAutoSwitchObservation(this.monotonicNow())
        this.notify()
      }
      return { movedRoles, attempted: true }
    }).finally(() => { if (--this.playbackPending === 0) this.playbackDrainClean = true })
    this.playbackDrain = operation.catch(() => {})
    return operation
  }

  private async maybeCatchupArmedReconnectRole(role: SourceRole): Promise<void> {
    const episode = this.reconnectCatchupState[role]
    if (!episode) return
    const now = this.now()
    if (
      this.disposed
      || this.suspended
      || episode.generation !== this.sourceGeneration[role]
      || now - episode.armedAt > RECONNECT_CATCHUP_WINDOW_MS
    ) {
      this.reconnectCatchupState[role] = null
      return
    }
    // Keep an exhausted episode armed until RECONNECT_CATCHUP_WINDOW_MS expires so
    // additional discontinuities in the same reconnect window cannot reset attempts or realign twice.
    if (episode.attempts >= RECONNECT_CATCHUP_MAX_ATTEMPTS) return
    if (episode.lastAttemptAt > 0 && now - episode.lastAttemptAt < RECONNECT_CATCHUP_COOLDOWN_MS) return
    if (
      this.reconnectCatchupActive
      || this.reconnectCatchupInFlight.has(role)
      || this.autoSync.isRunning
      || this.offsetDrain !== null
      || this.playbackPending > 0
      || this.manualNudge !== null
      || this.syncingLiveForAlign
      || this.automaticSeek !== null
      || this.activePlaybackSeek !== null
    ) return
    const plan = this.computeUnplannedLiveLagTarget(role)
    if (!plan) return

    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    const intent = this.playbackIntentRevision
    const offsetRevision = this.manualOffsetRevision
    const autoRev = this.autoRequestRevision
    const token = this.reconnectCatchupToken
    const owner = ++this.reconnectCatchupOwnerSeq
    const invalidated = (): boolean =>
      this.disposed
      || this.suspended
      || !this.playingValue
      || token !== this.reconnectCatchupToken
      || intent !== this.playbackIntentRevision
      || offsetRevision !== this.manualOffsetRevision
      || autoRev !== this.autoRequestRevision
      || this.syncingLiveForAlign
      || this.autoSync.isRunning
      || this.offsetDrain !== null
      || this.manualNudge !== null
      || generations[role] !== this.sourceGeneration[role]

    episode.attempts += 1
    episode.lastAttemptAt = now
    this.reconnectCatchupActiveOwner = owner
    let handedOffToSync = false
    try {
      const res = await this.runUnplannedLiveCatchupSeeks([role], {
        generations,
        offsetRevision,
        token,
        owner,
        invalidated,
      })
      if (res.movedRoles.length > 0) {
        this.refreshRecoveryBehindSeconds(true)
      }
      if (invalidated()) return
      const media = this.engine.getState()
      const paired = SOURCE_ROLES.every(r => media[r].status === 'ready')
      const anyCommercial = SOURCE_ROLES.some(r => this.isRoleInCommercialBreak(r))
      if (
        res.movedRoles.length > 0
        && !episode.realignTriggered
        && paired
        && !anyCommercial
        && this.settingsValue.autoSyncEnabled
        && this.autoSync.autoApplyAuthorized
        && !this.pipPresentationReduced
        && this.changingSources.size === 0
        && !SOURCE_ROLES.some(r => this.qualityBusy[r])
      ) {
        const ready = await this.waitForReconnectSyncReady(() =>
          invalidated()
          || SOURCE_ROLES.some(r => generations[r] !== this.sourceGeneration[r])
          || SOURCE_ROLES.some(r => this.isRoleInCommercialBreak(r))
          || this.pipPresentationReduced,
        )
        if (
          !ready
          || invalidated()
          || SOURCE_ROLES.some(r => generations[r] !== this.sourceGeneration[r])
          || SOURCE_ROLES.some(r => this.isRoleInCommercialBreak(r))
          || !this.settingsValue.autoSyncEnabled
          || !this.autoSync.autoApplyAuthorized
          || this.pipPresentationReduced
        ) return
        episode.realignTriggered = true
        this.releaseReconnectCatchupActive(owner)
        handedOffToSync = true
        this.startScheduler()
        void this.executeSync(false)
      }
    } finally {
      if (!handedOffToSync) this.releaseReconnectCatchupActive(owner)
    }
  }

  private async catchupAndRecoverySync(roles: SourceRole[]): Promise<void> {
    if (
      roles.length === 0
      || this.disposed
      || this.suspended
      || !this.playingValue
      || this.reconnectCatchupActive
      || this.autoSync.isRunning
      || this.offsetDrain !== null
      || this.playbackPending > 0
      || this.manualNudge !== null
      || this.syncingLiveForAlign
    ) return
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    const intent = this.playbackIntentRevision
    const offsetRevision = this.manualOffsetRevision
    const autoRev = this.autoRequestRevision
    const token = this.reconnectCatchupToken
    const owner = ++this.reconnectCatchupOwnerSeq
    const now = this.now()
    const eligibleRoles = roles.filter(role => {
      const ep = this.reconnectCatchupState[role]
      return !(ep && ep.generation === generations[role] && ep.attempts >= RECONNECT_CATCHUP_MAX_ATTEMPTS)
    })
    for (const role of eligibleRoles) {
      const ep = this.reconnectCatchupState[role]
      if (ep && ep.generation === generations[role]) {
        ep.attempts += 1
        ep.lastAttemptAt = now
        ep.realignTriggered = true
      }
    }
    const invalidated = (): boolean =>
      this.disposed
      || this.suspended
      || !this.playingValue
      || token !== this.reconnectCatchupToken
      || intent !== this.playbackIntentRevision
      || offsetRevision !== this.manualOffsetRevision
      || autoRev !== this.autoRequestRevision
      || this.syncingLiveForAlign
      || this.autoSync.isRunning
      || this.offsetDrain !== null
      || this.manualNudge !== null
      || this.pipPresentationReduced
      || SOURCE_ROLES.some(r => generations[r] !== this.sourceGeneration[r])
      || SOURCE_ROLES.some(r => this.isRoleInCommercialBreak(r))
    this.reconnectCatchupActiveOwner = owner
    let handedOffToSync = false
    try {
      const res = eligibleRoles.length > 0
        ? await this.runUnplannedLiveCatchupSeeks(eligibleRoles, {
            generations,
            offsetRevision,
            token,
            owner,
            invalidated,
          })
        : { movedRoles: [] as SourceRole[], attempted: false }
      if (res.movedRoles.length > 0) {
        this.refreshRecoveryBehindSeconds(true)
      }
      if (invalidated()) return
      if (res.movedRoles.length > 0) {
        const ready = await this.waitForReconnectSyncReady(invalidated)
        if (!ready || invalidated()) return
      }
      if (!this.settingsValue.autoSyncEnabled || !this.autoSync.autoApplyAuthorized) return
      this.releaseReconnectCatchupActive(owner)
      handedOffToSync = true
      this.startScheduler()
      void this.executeSync(false)
    } finally {
      if (!handedOffToSync) this.releaseReconnectCatchupActive(owner)
    }
  }

  private observePlayback(): void {
    const at = this.now()
    const timerLateMs = this.observationAt === null ? 0 : Math.max(0, at - this.observationAt - 500)
    this.observationAt = at
    this.maybeRetryEnhancedPipQuery()
    this.syncPeerRateSuppression()
    const samples = { official: this.engine.playbackSample('official'), commentary: this.engine.playbackSample('commentary') }
    const enabled = this.canObservePlayback()
      && SOURCE_ROLES.every(role => samples[role].observationRevision === this.observationRevision[role])
    const media = this.engine.getState()
    if (this.isAutoSwitchCommentaryBudgetActive('commentary')) {
      if (media.commentary.status === 'error') this.ensureRoleErrorRecovery('commentary')
      else this.updateRoleErrorRecoveryStability('commentary')
    } else {
      this.clearRoleErrorRecovery('commentary')
    }
    const roleChangedOnTick = this.reconcileEmptySlotMainRole()
    const paired = enabled && SOURCE_ROLES.every(role => media[role].status === 'ready')
    for (const role of SOURCE_ROLES) {
      const sample = samples[role]
      const observing = enabled && media[role].status === 'ready'
      const inCommercial = this.isRoleInCommercialBreak(role)
      this.diagnostics.record(role, { ...sample, at, timerLateMs, observing, localBuffer: this.bufferStates[role] })
      // A source's diagnostic clock remains useful when its peer is absent or paused.
      const individual = observePlaybackProgress(this.diagnosticProgress[role], { at, official: sample, commentary: sample }, observing)
      this.diagnosticProgress[role] = individual.state
      if (individual.started.length) {
        this.diagnostics.startStall(role)
        if (observing && !inCommercial && this.playingValue && !sample.paused && !sample.seeking && !sample.ended) {
          this.recordProxyInstability(role)
        }
      }
      if (individual.ended.length || !observing || sample.paused || sample.seeking || sample.ended
        || timerLateMs > 1000) this.diagnostics.endStall(role)
      if (media[role].status === 'ready' && !sample.seeking && this.intentionalExtraLag[role] > 0) {
        this.clampIntentionalExtraLag(role)
      }
      // Track HLS discontinuity increases independently of autoSync resets so a discontinuity
      // arriving mid-sync still arms live-lag catch-up once the sync run completes.
      const prevTrackedDiscontinuity = this.lastObservedDiscontinuities[role]
      this.lastObservedDiscontinuities[role] = sample.discontinuities
      const absorbDiscontinuity = this.disposed
        || this.suspended
        || !this.playingValue
        || this.pipPresentationReduced
        || this.changingSources.has(role)
        || this.qualityBusy[role]
        || this.revivingBuffer.has(role)
        || inCommercial
        || media[role].status !== 'ready'
        || (!this.autoSync.isRunning && (sample.busy || sample.paused || sample.seeking))
        || sample.ended
      if (!absorbDiscontinuity && sample.discontinuities > prevTrackedDiscontinuity) {
        this.armReconnectCatchup(role, 'discontinuity')
      }
      // Known Twitch commercial breaks inject #EXT-X-DISCONTINUITY; absorb without triggering reconnect recovery.
      if (paired && !inCommercial && !sample.paused && !sample.seeking && !sample.ended
        && sample.discontinuities > this.continuity[role]) {
        this.reconnectedRoles.add(role)
      }
      this.continuity[role] = sample.discontinuities
      this.observationRevision[role] = sample.observationRevision
    }
    const hadEpisode = this.progress.episode !== null
    const hadStalled = SOURCE_ROLES.some(role => this.progress.stalled[role])
    const hadReconnect = this.reconnectPending
    const anyCommercial = SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role))
    const result = observePlaybackProgress(this.progress, { at, ...samples }, paired && !anyCommercial)
    this.progress = result.state
    for (const role of result.started) this.episodeStalledRoles.add(role)
    if (!result.state.episode && !result.recovery) {
      this.episodeStalledRoles.clear()
    }
    if (!paired || anyCommercial || SOURCE_ROLES.some(role => samples[role].paused || samples[role].seeking || samples[role].ended)
      || timerLateMs > 1000) {
      this.reconnectedRoles.clear()
    }
    const triggeredRecovery = Boolean(result.recovery || (this.reconnectPending && !result.state.episode))
    if (triggeredRecovery) {
      const isReconnect = this.reconnectPending
      const reconnectedSnapshot = [...this.reconnectedRoles]
      const affectedRoles = isReconnect
        ? [...new Set([...reconnectedSnapshot, ...this.episodeStalledRoles])]
        : (this.episodeStalledRoles.size > 0 ? [...this.episodeStalledRoles] : [...SOURCE_ROLES])
      const laggingInfo = this.computeRecoveryLiveLag(affectedRoles)
      const alreadyRealignedReconnect = !result.recovery
        && isReconnect
        && reconnectedSnapshot.length > 0
        && reconnectedSnapshot.every(role => {
          const ep = this.reconnectCatchupState[role]
          return ep !== null
            && ep.generation === this.sourceGeneration[role]
            && ep.realignTriggered
            && at - ep.armedAt <= RECONNECT_CATCHUP_WINDOW_MS
        })
      this.reconnectedRoles.clear()
      this.episodeStalledRoles.clear()
      if (alreadyRealignedReconnect) {
        // Same reconnect episode already ran visual alignment; only allow bounded catch-up
        // to absorb any trailing GOP burst without spawning a second executeSync(false).
        if (!anyCommercial && laggingInfo.roles.length > 0 && this.canObservePlayback()) {
          for (const role of laggingInfo.roles) {
            if (this.reconnectCatchupState[role]) {
              void this.maybeCatchupArmedReconnectRole(role)
              if (this.reconnectCatchupActive) break
            }
          }
        }
      } else {
        const behindSeconds = laggingInfo.maxExcess > RECONNECT_CATCHUP_THRESHOLD_SECONDS
          ? Math.round(laggingInfo.maxExcess * 10) / 10
          : undefined
        this.playbackRecovery = isReconnect
          ? {
              kind: 'reconnect',
              driftSeconds: null,
              ...(behindSeconds !== undefined ? { behindSeconds } : {}),
            }
          : {
              kind: 'stall',
              driftSeconds: result.recovery!.driftSeconds,
              ...(behindSeconds !== undefined ? { behindSeconds } : {}),
            }
        this.notify()
        // Failure keeps the prompt. Neither this call nor a scheduler tick can re-arm it.
        if (!anyCommercial && this.settingsValue.autoSyncEnabled && this.autoSync.autoApplyAuthorized && this.canObservePlayback()
          && (!this.drift.locked || isReconnect)) {
          this.drift.clear()
          if (laggingInfo.roles.length > 0) {
            void this.catchupAndRecoverySync(laggingInfo.roles)
          } else {
            for (const role of reconnectedSnapshot) {
              const ep = this.reconnectCatchupState[role]
              if (ep && ep.generation === this.sourceGeneration[role]) {
                ep.realignTriggered = true
              }
            }
            this.startScheduler()
            void this.executeSync(false)
          }
        } else if (!anyCommercial && isReconnect && laggingInfo.roles.length > 0 && this.canObservePlayback()) {
          for (const role of reconnectedSnapshot) {
            if (this.reconnectCatchupState[role]) {
              void this.maybeCatchupArmedReconnectRole(role)
              if (this.reconnectCatchupActive) break
            }
          }
        }
      }
    } else if (
      !this.reconnectCatchupActive
      && !this.autoSync.isRunning
      && !this.offsetDrain
      && this.playbackPending === 0
      && !this.manualNudge
      && !this.syncingLiveForAlign
      && !this.pipPresentationReduced
    ) {
      for (const role of SOURCE_ROLES) {
        if (this.reconnectCatchupState[role]) {
          void this.maybeCatchupArmedReconnectRole(role)
          if (this.reconnectCatchupActive) break
        }
      }
    }
    const hasEpisodeNow = result.state.episode !== null
    const hasStalledNow = SOURCE_ROLES.some(role => result.state.stalled[role])
    const episodeStarted = result.started.length > 0
    const episodeEnded = result.ended.length > 0
    const silentEpisodeDrop = hadEpisode && !hasEpisodeNow && !episodeEnded
    const stallCleared = hadStalled && !hasStalledNow
    const reconnectCleared = hadReconnect && !this.reconnectPending
    if (
      episodeStarted
      || episodeEnded
      || silentEpisodeDrop
      || stallCleared
      || reconnectCleared
      || triggeredRecovery
      || timerLateMs > 1000
    ) {
      // Stalls, reconnects, and timer hiccups clear scene observation ONLY — never auto-switch return ownership.
      this.resetAutoSwitchObservation(this.monotonicNow())
    }
    if (this.reconcileAutoSwitchMute() || roleChangedOnTick) {
      this.notify()
    }
    this.trackDrift(at, paired)
    this.evaluateLiveDrift(at, timerLateMs, samples, media, enabled)
    if (this.settingsValue.autoSwitchCommentary) {
      if (!this.canCheckAutoSwitchScene()) {
        this.autoSwitch.clearTimers()
      } else if (!this.sceneCheckInFlight && !this.autoSwitch.inCooldown(this.monotonicNow())) {
        void this.maybeCheckAutoSwitchScene()
      }
    }
    if (at - this.diagnosticNotifyAt >= 1000) {
      this.diagnosticNotifyAt = at
      this.notify()
    }
  }

  private clockDifference(): number {
    return this.engine.element('official').currentTime - this.engine.element('commentary').currentTime
  }

  private trackDrift(at: number, paired: boolean): void {
    if (!this.drift.locked) return
    const running = () => this.settingsValue.recognitionMode === 'audio'
      && this.settingsValue.autoSyncEnabled
      && this.autoSync.autoApplyAuthorized
      && this.playingValue
      && this.canObservePlayback()
      && !this.suspended
      && !this.pipPresentationReduced
      && !this.autoSync.isRunning
      && !this.autoSync.isActive
      && !this.autoSync.isRateNudging
      && this.manualNudge === null
      && this.offsetDrain === null
      && this.pendingOffset === null
      && this.automaticSeek === null
      && this.activeOffsetSeek === null
      && this.activePlaybackSeek === null
      && this.playbackPending === 0
      && !this.syncingLiveForAlign
      && !this.reconnectCatchupActive
      && this.reconnectCatchupInFlight.size === 0
      && this.changingSources.size === 0
      && this.revivingBuffer.size === 0
      && this.peerWaitHold === null
      && !SOURCE_ROLES.some(role => this.qualityBusy[role] || this.isRoleInCommercialBreak(role))
      && SOURCE_ROLES.every(role => {
        const video = this.engine.element(role)
        return !video.paused && !video.ended && !video.seeking && video.readyState >= 3
      })
    if (!paired || !running()) { this.drift.hold(); return }
    const picture = this.engine.element('official'), commentary = this.engine.element('commentary')
    const headroom = (currentBufferedEnd(picture) ?? picture.currentTime) - picture.currentTime
    const driftEvent = this.drift.tick(picture.currentTime, commentary.currentTime, at, headroom, this.settingsValue.seekThresholdSeconds)
    if (driftEvent) {
      this.drift.clear()
      if (driftEvent === 'drift') {
        // Drop pre-discontinuity history before reacquiring the content match.
        this.audioSampler?.dispose()
        this.audioSampler = null
      }
      void this.executeSync(false)
      return
    }
    const sampler = this.audioSampler
    if (sampler) {
      const probeSeconds = this.drift.unconfirmedMs(at) > 10_000 ? 16 : 6.144
      void this.drift.probe(
        at,
        () => sampler.probeResidual(probeSeconds),
        () => sampler === this.audioSampler && running() ? this.clockDifference() : null,
        () => this.now(),
      ).then(confirmedAligned => {
        if (
          confirmedAligned
          && !this.disposed
          && this.drift.locked
          && this.playbackRecovery?.kind === 'stall'
          && this.playbackRecovery.behindSeconds === undefined
        ) {
          this.playbackRecovery = null
          this.notify()
        }
      })
    }
  }

  exportPlaybackDiagnostics(): ReturnType<PlaybackDiagnostics['export']> { return this.diagnostics.export() }

  private cancelledSyncResult(): AutoSyncRunResult {
    return { phase: 'failed', dryRun: false, estimate: null, plan: null, applied: false,
      failure: { kind: 'cancelled', message: '自动对齐已取消' }, divergence: null,
      samples: { official: 0, commentary: 0 }, jumps: { official: 0, commentary: 0 },
      startedAt: this.now(), finishedAt: this.now() }
  }

  /** Measure only. Allowed even when auto-apply has been revoked. */
  async measureOnce(): Promise<AutoSyncRunResult> {
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    this.bumpAutoSwitchObservationEpoch()
    const result = await this.autoSync.dryRun(this.applied)
    this.reportAutoResult(result)
    return result
  }

  async syncNow(): Promise<AutoSyncRunResult> {
    return this.executeSync(true)
  }

  dismissPlaybackRecovery(): void {
    this.recoveryDismissCount += 1
    if (!this.playbackRecovery) return
    this.playbackRecovery = null
    this.notify()
  }

  /**
   * Jump all live streams to their latest buffered edges, wait briefly for decoding readiness
   * if needed, and re-run automatic alignment from the fresh baseline.
   */
  async syncLiveAndAlign(): Promise<AutoSyncRunResult> {
    if (this.disposed || this.suspended || this.syncingLiveForAlign || this.autoSync.isRunning || this.offsetDrain) {
      return this.cancelledSyncResult()
    }
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup()
    this.bumpAutoSwitchObservationEpoch()
    if (SOURCE_ROLES.some(role => this.engine.element(role).paused)) {
      const message = '两路画面需要保持播放，请先恢复播放后重试'
      this.notice('warn', message)
      return {
        phase: 'failed',
        dryRun: false,
        estimate: null,
        plan: null,
        applied: false,
        failure: { kind: 'not-ready', message },
        divergence: null,
        samples: { official: 0, commentary: 0 },
        jumps: { official: 0, commentary: 0 },
        startedAt: this.now(),
        finishedAt: this.now(),
      }
    }
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    const intent = this.playbackIntentRevision
    this.syncingLiveForAlign = true
    this.notify()
    try {
      const hasLiveLag = () => SOURCE_ROLES.some(role => {
        const target = this.roleLiveTarget(role)
        return target !== null && target - this.engine.element(role).currentTime > 0.15
      })
      const livePromise = this.syncPlaybackToLiveDetailed(this.mainRoleValue, { immediate: true, independent: true, preserveRecovery: true })
      // Capture after syncPlaybackToLive synchronously bumped autoRequestRevision (when queuing seeks).
      const syncRevision = this.autoRequestRevision
      const liveResult = await livePromise
      const synced = liveResult.synced
      const invalidated = (): boolean =>
        this.disposed
        || this.suspended
        || syncRevision !== this.autoRequestRevision
        || intent !== this.playbackIntentRevision
        || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])
      if (invalidated()) return this.cancelledSyncResult()
      if (liveResult.unclean || (!synced && hasLiveLag())) {
        const message = '未能同步到最新直播进度，请稍后重试'
        this.notice('warn', message)
        return {
          phase: 'failed',
          dryRun: false,
          estimate: null,
          plan: null,
          applied: false,
          failure: { kind: 'seek-failed', message },
          divergence: null,
          samples: { official: 0, commentary: 0 },
          jumps: { official: 0, commentary: 0 },
          startedAt: this.now(),
          finishedAt: this.now(),
        }
      }
      const ready = await this.waitForSyncReadyAfterSeek(invalidated)
      if (invalidated()) return this.cancelledSyncResult()
      if (!ready) {
        const message = '两路播放尚未就绪，请等待缓冲完成后重试'
        this.notice('warn', message)
        return {
          phase: 'failed',
          dryRun: false,
          estimate: null,
          plan: null,
          applied: false,
          failure: { kind: 'not-ready', message },
          divergence: null,
          samples: { official: 0, commentary: 0 },
          jumps: { official: 0, commentary: 0 },
          startedAt: this.now(),
          finishedAt: this.now(),
        }
      }
      const previousRecovery = this.playbackRecovery
      const dismissCount = this.recoveryDismissCount
      this.syncingLiveForAlign = false
      this.notify()
      // Jumping to live resets post-seek frame history; allow the detection window to cover the full
      // active worker history horizon (FrameHashSampler exits immediately as soon as common frames overlap).
      const syncPromise = this.executeSync(true, synced ? { detectWindowSeconds: this.postLiveSyncMatchWindowSeconds() } : undefined)
      const alignRevision = this.autoRequestRevision
      const result = await syncPromise
      const postAlignValid = !this.disposed
        && !this.suspended
        && alignRevision === this.autoRequestRevision
        && intent === this.playbackIntentRevision
        && dismissCount === this.recoveryDismissCount
        && SOURCE_ROLES.every(role => generations[role] === this.sourceGeneration[role])
      if (
        result.phase === 'failed'
        && result.failure?.kind !== 'cancelled'
        && !this.playbackRecovery
        && previousRecovery
        && postAlignValid
      ) {
        if (previousRecovery.kind === 'align-live-lag') {
          const failure = result.failure
          const matchFailure = failure?.kind === 'frame-match' || failure?.kind === 'verify-failed' ? failure : null
          const reason: Extract<PlaybackRecovery, { kind: 'align-live-lag' }>['reason'] =
            failure?.kind === 'buffer-limit' ? 'buffer-limit'
              : matchFailure?.reason === 'offset-out-of-range' ? 'offset-out-of-range'
                : matchFailure?.reason === 'no-match' ? 'no-match'
                  : 'align-failed'
          const bufferLimitOffset = failure?.kind === 'buffer-limit'
            ? (failure.targetOffsetSeconds ?? result.estimate?.totalOffsetSeconds)
            : undefined
          const gapSeconds = reason === 'buffer-limit'
            ? (bufferLimitOffset !== undefined && Number.isFinite(bufferLimitOffset) ? Math.abs(bufferLimitOffset) : null)
            : reason === 'offset-out-of-range'
              ? (matchFailure?.measuredOffsetSeconds !== undefined && Number.isFinite(matchFailure.measuredOffsetSeconds)
                  ? Math.abs(matchFailure.measuredOffsetSeconds) : null)
              : null
          const autoLimits = this.autoAlignLimits()
          const limitSeconds = reason === 'offset-out-of-range'
            ? (matchFailure?.limitSeconds
              ?? (matchFailure?.measuredOffsetSeconds !== undefined && Number.isFinite(matchFailure.measuredOffsetSeconds)
                ? offsetLimitForDirection(matchFailure.measuredOffsetSeconds, autoLimits)
                : Math.max(autoLimits.official, autoLimits.commentary)))
            : undefined
          this.playbackRecovery = {
            kind: 'align-live-lag',
            reason,
            gapSeconds,
            behindSeconds: 0,
            ...(limitSeconds !== undefined ? { limitSeconds } : {}),
          }
        } else {
          this.playbackRecovery = previousRecovery
        }
        this.notify()
      }
      return result
    } finally {
      if (this.syncingLiveForAlign) {
        this.syncingLiveForAlign = false
        this.notify()
      }
    }
  }

  private waitForSyncReadyAfterSeek(invalidated: () => boolean, timeoutMs = 5_000): Promise<boolean> {
    const ready = (): boolean => SOURCE_ROLES.every(role => {
      const video = this.engine.element(role)
      return this.isSyncReady(role) && !video.seeking && !video.paused
    })
    if (invalidated()) return Promise.resolve(false)
    if (ready()) return Promise.resolve(true)
    return new Promise(resolve => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(poll)
        off()
        this.pendingQualityWaits.delete(cancel)
        resolve(ok)
      }
      const cancel = (): void => finish(false)
      const check = (): void => {
        if (invalidated()) finish(false)
        else if (ready()) finish(true)
      }
      const timer = setTimeout(() => finish(ready() && !invalidated()), timeoutMs)
      const poll = setInterval(check, 100)
      const off = this.subscribe(check)
      this.pendingQualityWaits.add(cancel)
    })
  }

  /** Offer a one-click live catch-up + retry prompt only when live lag actually explains the failure and syncing can resolve it. */
  private computeAlignLiveRecovery(
    result: AutoSyncRunResult,
  ): Extract<PlaybackRecovery, { kind: 'align-live-lag' }> | null {
    if (result.dryRun || !result.failure) return null
    const failure = result.failure
    const behindOf = (role: SourceRole): number | null => {
      const target = this.roleLiveTarget(role)
      if (target === null) return null
      return Math.max(0, target - this.engine.element(role).currentTime)
    }
    const behindO = behindOf('official')
    const behindC = behindOf('commentary')
    if (behindO === null && behindC === null) return null
    const rawO = behindO ?? 0
    const rawC = behindC ?? 0
    const applied = result.appliedRewind ?? this.applied
    const unappliedO = behindO === null ? 0 : Math.max(0, behindO - applied.official)
    const unappliedC = behindC === null ? 0 : Math.max(0, behindC - applied.commentary)
    const maxUnapplied = Math.max(unappliedO, unappliedC)
    // A live role resets applied rewind to 0 after syncing to live; a VOD role keeps its applied rewind.
    const retainedAppliedOffset = (behindO === null ? applied.official : 0) - (behindC === null ? applied.commentary : 0)

    const autoLimits = this.autoAlignLimits()
    if (
      failure.kind === 'frame-match'
      || (failure.kind === 'verify-failed' && (failure.reason === 'offset-out-of-range' || failure.reason === 'no-match'))
    ) {
      if (failure.reason === 'offset-out-of-range') {
        const residual = failure.measuredResidualSeconds
        const total = failure.measuredOffsetSeconds
        const limitSeconds = failure.limitSeconds
          ?? (total !== undefined && Number.isFinite(total)
            ? offsetLimitForDirection(total, autoLimits)
            : Math.max(autoLimits.official, autoLimits.commentary))
        if (residual !== undefined && total !== undefined && Number.isFinite(residual) && Number.isFinite(total)) {
          const afterSyncResidual = residual + rawO - rawC
          const afterSyncTotal = retainedAppliedOffset + afterSyncResidual
          const gapReduction = Math.abs(total) - Math.abs(afterSyncTotal)
          const beforeOvershoot = offsetOvershoot(total, autoLimits)
          const afterTotalOvershoot = offsetOvershoot(afterSyncTotal, autoLimits)
          const afterResidualOvershoot = offsetOvershoot(afterSyncResidual, autoLimits)
          const resolvesDirectionalOvershoot = beforeOvershoot > 0 && afterTotalOvershoot === 0 && afterResidualOvershoot === 0
          if (
            afterTotalOvershoot > 0
            || afterResidualOvershoot > 0
            || (gapReduction < LIVE_EDGE_TOLERANCE_SECONDS && !resolvesDirectionalOvershoot)
            || maxUnapplied < LIVE_EDGE_TOLERANCE_SECONDS
          ) return null
          const trailingLag = total > 0 ? unappliedC : unappliedO
          return {
            kind: 'align-live-lag',
            reason: 'offset-out-of-range',
            gapSeconds: Math.abs(total),
            behindSeconds: Math.max(trailingLag, LIVE_EDGE_TOLERANCE_SECONDS),
            limitSeconds,
          }
        }
        if (maxUnapplied < LIVE_EDGE_TOLERANCE_SECONDS) return null
        return {
          kind: 'align-live-lag',
          reason: 'offset-out-of-range',
          gapSeconds: total !== undefined && Number.isFinite(total) ? Math.abs(total) : null,
          behindSeconds: maxUnapplied,
          limitSeconds,
        }
      }
      if (failure.reason === 'no-match') {
        // Without a measured gap, a VOD side carrying retained rewind cannot guarantee post-sync playhead overlap.
        if (Math.abs(retainedAppliedOffset) >= 0.05) return null
        // Equal live lag on both streams preserves their relative gap; only differential lag can shrink it.
        const differentialLag = Math.abs(unappliedO - unappliedC)
        if (differentialLag < LIVE_EDGE_TOLERANCE_SECONDS) return null
        return {
          kind: 'align-live-lag',
          reason: 'no-match',
          gapSeconds: null,
          behindSeconds: maxUnapplied,
        }
      }
      return null
    }

    if (failure.kind === 'buffer-limit') {
      const targetOffset = failure.targetOffsetSeconds ?? result.estimate?.totalOffsetSeconds
      const appliedOffset = offsetFromRewind(applied)
      const clampedSeek = result.plan?.seeks.find(seek => seek.clamped)
      const clampedRole = failure.clampedRole ?? clampedSeek?.role
      const remaining = targetOffset !== undefined && Number.isFinite(targetOffset)
        ? targetOffset - appliedOffset : null
      const shortfall = clampedSeek?.shortfall ?? (remaining !== null ? Math.abs(remaining) : null)
      const afterSyncResidual = remaining !== null ? remaining + rawO - rawC : null
      const afterSyncTotal = afterSyncResidual !== null ? retainedAppliedOffset + afterSyncResidual : null
      if (
        (afterSyncTotal !== null && offsetOvershoot(afterSyncTotal, autoLimits) > 0)
        || (afterSyncResidual !== null && offsetOvershoot(afterSyncResidual, autoLimits) > 0)
      ) return null
      const rewindingClamp = clampedSeek
        ? clampedSeek.requested < clampedSeek.from
        : (clampedRole !== undefined && remaining !== null
          && ((clampedRole === 'official' && remaining > 0)
            || (clampedRole === 'commentary' && remaining < 0)))
      // A forward clamp on a VOD source (unwinding hit VOD end) cannot be resolved by advancing the peer live edge;
      // a live source's stale forward clamp can still be reset to its live edge when peer live lag exists.
      if (clampedSeek && !rewindingClamp && (clampedRole === 'official' ? behindO : behindC) === null) return null
      if (clampedRole && rewindingClamp) {
        const peer: SourceRole = clampedRole === 'official' ? 'commentary' : 'official'
        const peerLag = peer === 'official' ? unappliedO : unappliedC
        const requiredLag = shortfall !== null ? Math.max(LIVE_EDGE_TOLERANCE_SECONDS, shortfall) : LIVE_EDGE_TOLERANCE_SECONDS
        if (peerLag < requiredLag) return null
        return {
          kind: 'align-live-lag',
          reason: 'buffer-limit',
          gapSeconds: targetOffset !== undefined && Number.isFinite(targetOffset) ? Math.abs(targetOffset) : null,
          behindSeconds: peerLag,
        }
      }
      if (maxUnapplied < LIVE_EDGE_TOLERANCE_SECONDS) return null
      return {
        kind: 'align-live-lag',
        reason: 'buffer-limit',
        gapSeconds: targetOffset !== undefined && Number.isFinite(targetOffset) ? Math.abs(targetOffset) : null,
        behindSeconds: maxUnapplied,
      }
    }

    return null
  }

  /** Recovery shares the controller's scheduler gate, without granting authorization. */
  private async executeSync(
    authorize: boolean,
    runOptions?: { detectWindowSeconds?: number; onAccepted?: (runToken: number) => void },
  ): Promise<AutoSyncRunResult> {
    if (!authorize && (!this.autoSync.autoApplyAuthorized || this.autoSync.isRunning
      || this.reconnectCatchupActive || this.syncingLiveForAlign
      || SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role)))) return this.cancelledSyncResult()
    if (authorize) {
      this.abortReconnectCatchupWait()
      this.clearReconnectCatchup()
    }
    this.suspendLiveDrift(LIVE_DRIFT_COMPLETE_COOLDOWN_MS, false)
    this.cancelManualNudge(false)
    this.bumpAutoSwitchObservationEpoch()
    const revision = ++this.autoRequestRevision
    const activePlayback = authorize ? this.activePlaybackSeek : null
    if (activePlayback) {
      await activePlayback.settled
      if (this.activePlaybackSeek === activePlayback) this.activePlaybackSeek = null
      if (!this.disposed) {
        try { activePlayback.commit(true) } catch { /* ignore detached capture failure */ }
      }
    }
    if (this.offsetDrain) await this.offsetDrain
    if (revision !== this.autoRequestRevision || this.disposed
      || (!authorize && (!this.autoSync.autoApplyAuthorized || this.reconnectCatchupActive || this.syncingLiveForAlign))) {
      return this.cancelledSyncResult()
    }
    // Re-cancel any residual nudge or post-seek settle watch started while awaiting offsetDrain.
    this.cancelManualNudge(false)
    if (authorize) {
      this.refreshMatchCapture()
      if (this.frameSampler?.hasFatalError) {
        this.frameSampler.recoverWorker()
      }
      if (this.reconcileImpossibleLiveRewind(SOURCE_ROLES, 5)) {
        this.notify()
      }
      this.autoSync.authorize()
    }
    const result = runOptions
      ? await this.autoSync.run(this.applied, authorize ? 'manual' : 'silent', runOptions)
      : await this.autoSync.run(this.applied, authorize ? 'manual' : 'silent')
    if (revision !== this.autoRequestRevision || this.disposed) return result
    if (result.failure?.kind !== 'cancelled' && (result.appliedRewind || result.applied)) {
      // The controller seeked through the engine, so the engine is authoritative for
      // where the sources ended up.
      this.applied = { ...(result.appliedRewind ?? result.plan?.rewindAfter ?? this.applied) }
      this.requestedOffset = result.failure?.kind === 'buffer-limit'
        ? (result.failure.targetOffsetSeconds ?? result.estimate?.totalOffsetSeconds ?? offsetFromRewind(this.applied))
        : offsetFromRewind(this.applied)
      this.planValue = result.plan
    }
    if (authorize) this.reportAutoResult(result)
    this.notify()
    return result
  }

  private reportAutoResult(result: AutoSyncRunResult): void {
    if (result.failure) {
      this.notice(result.failure.kind === 'cancelled' ? 'info' : 'warn', result.failure.message, result.failure)
      return
    }
    const estimate = result.estimate
    if (!estimate) return
    const difference = estimate.residualSeconds
    this.notice(
      'info',
      result.dryRun
        ? `仅测量，未调整；当前相差 ${Math.abs(difference).toFixed(2)} 秒`
        : '已自动对齐',
    )
  }

  setAutoSyncEnabled(enabled: boolean): void {
    this.updateSettings({ autoSyncEnabled: enabled })
    if (enabled) {
      this.autoSync.authorize()
      this.startScheduler()
    } else {
      this.drift.clear()
      this.stopScheduler()
    }
  }

  /** Seconds between scheduled runs. Restarts a running scheduler on the new period. */
  setAutoSyncInterval(seconds: number): void {
    this.updateSettings({ autoSyncIntervalSeconds: seconds })
    this.autoSync.configure({ schedulerIntervalSeconds: seconds })
    if (this.settingsValue.autoSyncEnabled) this.startScheduler()
  }

  /** 2 s or 3 s, per the sync design: long enough to catch a tick, short enough to feel live. */
  setDetectWindow(seconds: number): void {
    this.updateSettings({ detectWindowSeconds: seconds })
    this.autoSync.configure({ detectWindowSeconds: FRAME_MATCH_WINDOW_SECONDS })
  }

  setSeekThreshold(seconds: number): void {
    const threshold = Number.isFinite(seconds)
      ? Math.max(0.2, Math.min(2, seconds))
      : DEFAULT_SETTINGS.seekThresholdSeconds
    this.updateSettings({ seekThresholdSeconds: threshold })
    this.autoSync.configure({ seekThresholdSeconds: threshold })
  }

  private tryReconcileMediaReset(role: SourceRole): boolean {
    if (this.pendingMediaResetReconcile.get(role) !== 'awaiting-settle') return false
    const snap = this.engine.snapshot(role)
    const video = this.engine.element(role)
    if (!snap?.ready || video.seeking || !Number.isFinite(snap.currentTime)) return false
    this.pendingMediaResetReconcile.delete(role)
    const reconciled = snap.timebase.kind === 'live'
      ? this.reconcileImpossibleLiveRewind([role], 0.5)
      : false
    this.clampIntentionalExtraLag(role)
    if (reconciled) {
      ++this.autoRequestRevision
      this.autoSync.cancel(false)
    }
    return reconciled
  }

  private reconcileImpossibleLiveRewind(
    roles: readonly SourceRole[] = SOURCE_ROLES,
    toleranceSeconds = 5,
  ): boolean {
    let changed = false
    const nextApplied: AppliedRewind = { ...this.applied }
    for (const role of roles) {
      if (nextApplied[role] <= 0) continue
      const snap = this.engine.snapshot(role)
      const video = this.engine.element(role)
      if (!snap?.ready || snap.timebase.kind !== 'live' || video.seeking || !Number.isFinite(snap.currentTime)) continue
      const maxPossible = Math.max(0, snap.timebase.seekableEnd - snap.currentTime)
      if (nextApplied[role] > maxPossible + toleranceSeconds) {
        const clamped = Math.round(maxPossible * 1000) / 1000
        nextApplied[role] = clamped < 0.05 ? 0 : clamped
        changed = true
      }
    }
    if (changed) {
      this.applied = nextApplied
      this.requestedOffset = offsetFromRewind(this.applied)
    }
    return changed
  }

  private invalidateAutomaticWork(
    role: SourceRole,
    options?: { preserveAutoSwitchOwnership?: boolean; preserveNewerThanGen?: number },
  ): void {
    this.previousSourceResult = this.autoSync.result
    this.audioSampler?.dispose()
    this.audioSampler = null
    this.wakePeerAudio(role)
    this.cancelPeerSyncWait(false)
    this.emitManualIntervention('source-change')
    const peerRef = this.peerSyncActive ? this.peerReferenceRole() : null
    if (peerRef && peerRef !== role) {
      this.frameSampler?.resetRole(role)
    } else {
      this.frameSampler?.dispose()
      this.frameSampler = null
    }
    const preserveNewerThanGen = options?.preserveNewerThanGen
    const pendingRemount = this.pendingCodecFallbackRemount.get(role)
    if (pendingRemount && (preserveNewerThanGen === undefined
      || pendingRemount.targetGen === null
      || pendingRemount.targetGen <= preserveNewerThanGen)) {
      this.pendingCodecFallbackRemount.delete(role)
    }
    this.proxyInstabilityAt[role] = []
    if (this.huyaFallbackPromptValue?.role === role) this.huyaFallbackPromptValue = null
    this.playbackRecovery = null
    this.diagnostics.reset(role)
    this.continuity[role] = 0
    this.lastObservedDiscontinuities[role] = 0
    this.bufferReconnectPending.delete(role)
    this.pendingMediaResetReconcile.delete(role)
    this.clearReconnectCatchup(role)
    this.abortReconnectCatchupWait()
    this.intentionalExtraLag[role] = 0
    this.pauseLagBaseline[role] = null
    this.resetPlaybackObservation()
    if (this.activeSyncHold) {
      this.activeSyncHold.forbidCommit = true
      if (this.activeSyncHold.role === role) {
        this.activeSyncHold.forbidResume = true
      }
    }
    ++this.autoRequestRevision
    this.autoSync.cancel(false)
    if (options?.preserveAutoSwitchOwnership) {
      this.resetAutoSwitchObservation(this.monotonicNow())
    } else {
      this.resetAutoSwitchAll(this.monotonicNow())
    }
  }

  // --------------------------------------------------- auto-switch & ownership

  private readActiveCommentaryCameraCrop(): RoiRect | null {
    const descriptor = this.engine.getState().commentary.descriptor
    if (!descriptor) return null
    const playbackGeneration = typeof this.engine.playbackRevisions === 'function'
      ? this.engine.playbackRevisions('commentary').generation
      : 0
    return readCommentaryCameraCrop({
      owner: this,
      descriptor,
      danmakuRoom: this.danmakuState.room,
      playbackGeneration,
    })
  }

  private isRolePresentable(role: SourceRole): boolean {
    const state = this.engine.getState()[role]
    if (state.status !== 'ready' || state.error !== null) return false
    const video = this.engine.element(role)
    return state.firstFrame || video.readyState >= video.HAVE_CURRENT_DATA
  }

  private isAutoSwitchCommentaryBudgetActive(role: SourceRole): boolean {
    return role === 'commentary'
      && this.mainRoleOwnerValue === 'auto-switch'
      && this.autoSwitch.autoSwitched
      && this.settingsValue.autoSwitchCommentary
  }

  private clearRoleErrorRecovery(role: SourceRole): void {
    const rec = this.roleErrorRecovery[role]
    if (!rec) return
    if (rec.deadlineTimer !== null) clearTimeout(rec.deadlineTimer)
    this.roleErrorRecovery[role] = null
  }

  private ensureRoleErrorRecovery(role: SourceRole): RoleErrorRecoveryState | null {
    if (!this.isAutoSwitchCommentaryBudgetActive(role)) {
      this.clearRoleErrorRecovery(role)
      return null
    }
    const epoch = this.committedSourceEpoch[role]
    const existing = this.roleErrorRecovery[role]
    if (existing && existing.committedEpoch === epoch) {
      existing.stablePresentableSince = null
      return existing
    }
    this.clearRoleErrorRecovery(role)
    const now = this.monotonicNow()
    const record: RoleErrorRecoveryState = {
      committedEpoch: epoch,
      firstFailedAt: now,
      revivalAttempts: 0,
      exhausted: false,
      deadlineTimer: null,
      stablePresentableSince: null,
    }
    const scheduleDeadline = (delayMs: number): void => {
      record.deadlineTimer = setTimeout(() => {
        if (this.disposed || this.roleErrorRecovery[role] !== record) return
        const remaining = MAX_ROLE_ERROR_RECOVERY_MS - (this.monotonicNow() - record.firstFailedAt)
        if (remaining > 0) {
          scheduleDeadline(Math.ceil(remaining))
          return
        }
        record.deadlineTimer = null
        this.reconcileEmptySlotMainRole()
        this.reconcileAutoSwitchMute()
        this.notify()
      }, delayMs)
    }
    scheduleDeadline(MAX_ROLE_ERROR_RECOVERY_MS)
    this.roleErrorRecovery[role] = record
    return record
  }

  private isAutoSwitchCommentaryWithinDeadline(): boolean {
    const rec = this.roleErrorRecovery.commentary
    if (!rec || rec.committedEpoch !== this.committedSourceEpoch.commentary) return true
    return this.monotonicNow() - rec.firstFailedAt < MAX_ROLE_ERROR_RECOVERY_MS
  }

  private markAutoSwitchRecoveryExhausted(role: SourceRole, reconcile = true): void {
    if (!this.isAutoSwitchCommentaryBudgetActive(role)) return
    const rec = this.ensureRoleErrorRecovery(role)
    if (rec) rec.exhausted = true
    if (role === 'commentary') {
      this.lastExhaustedAutoSwitchEpoch = this.committedSourceEpoch.commentary
    }
    if (reconcile) {
      const roleChanged = this.reconcileEmptySlotMainRole()
      const muteChanged = this.reconcileAutoSwitchMute()
      if (roleChanged || muteChanged) this.notify()
    }
  }

  private hasRoleErrorRecoveryBudget(role: SourceRole): boolean {
    if (!this.isAutoSwitchCommentaryBudgetActive(role)) return true
    const rec = this.roleErrorRecovery[role]
    if (!rec || rec.committedEpoch !== this.committedSourceEpoch[role]) return true
    return !rec.exhausted
      && rec.revivalAttempts < MAX_ROLE_REVIVAL_ATTEMPTS
      && this.monotonicNow() - rec.firstFailedAt < MAX_ROLE_ERROR_RECOVERY_MS
  }

  private admitRoleErrorRecoveryAttemptIfFaulted(role: SourceRole, options?: { forceFault?: boolean }): boolean {
    if (!this.isAutoSwitchCommentaryBudgetActive(role)) return true
    const mediaState = this.engine.getState()[role]
    const existing = this.roleErrorRecovery[role]
    const isFaulted = Boolean(options?.forceFault)
      || mediaState.status === 'error'
      || (existing !== null && existing.committedEpoch === this.committedSourceEpoch[role])
    if (!isFaulted) return true
    const rec = this.ensureRoleErrorRecovery(role)
    if (!rec || !this.hasRoleErrorRecoveryBudget(role)) {
      if (rec) rec.exhausted = true
      return false
    }
    rec.revivalAttempts += 1
    return true
  }

  private hasDecodedPicture(role: SourceRole): boolean {
    // Require actual first-frame presentation evidence from MediaEngine's `watchFirstFrame`
    // rather than metadata-only `videoWidth`/`videoHeight` dimensions.
    return this.engine.getState()[role].firstFrame
  }

  private isAutoSwitchCodecRecoveryExhausted(role: SourceRole, constrainedEpoch: number | null): boolean {
    return (this.isAutoSwitchCommentaryBudgetActive(role) && !this.hasRoleErrorRecoveryBudget(role))
      || (role === 'commentary'
        && constrainedEpoch !== null
        && this.lastExhaustedAutoSwitchEpoch === constrainedEpoch)
  }

  private checkAutoSwitchCodecPostRpc(
    role: SourceRole,
    admittedUnderAutoSwitch: boolean,
    admittedEpoch: number,
  ): boolean {
    if (!admittedUnderAutoSwitch) return true
    return this.isAutoSwitchCommentaryBudgetActive(role)
      && this.committedSourceEpoch[role] === admittedEpoch
      && this.isAutoSwitchCommentaryWithinDeadline()
  }

  private isRejectedFallbackIdentity(
    role: SourceRole,
    url?: string,
    bufferGeneration?: number,
    producerId?: number,
  ): boolean {
    const rejected = this.rejectedFallbackIdentity[role]
    if (!rejected) return false
    if (rejected.producerId !== undefined && producerId !== undefined) {
      if (producerId === rejected.producerId) {
        if (url && url.includes('/buffer/')) rejected.url = url
        if (bufferGeneration !== undefined) rejected.bufferGeneration = bufferGeneration
        return true
      }
      // Acquisition producer IDs are strictly monotonic: once `rejected.producerId` committed
      // and was rejected/stopped, any older retiring producer (`producerId < rejected.producerId`)
      // is already superseded and MUST neither clear the rejection record nor revive stale state.
      // Only a strictly NEWER producer (`producerId > rejected.producerId`) supersedes it.
      if (producerId < rejected.producerId) {
        return true
      }
      this.rejectedFallbackIdentity[role] = null
      return false
    }
    if (rejected.producerId !== undefined && producerId === undefined) {
      return Boolean(rejected.url && url && url === rejected.url)
    }
    if (rejected.bufferGeneration !== undefined && bufferGeneration !== undefined) {
      if (bufferGeneration > rejected.bufferGeneration) {
        this.rejectedFallbackIdentity[role] = null
        return false
      }
      return true
    }
    if (rejected.url && url && url === rejected.url) return true
    return false
  }

  private isSameBufferIdentity(
    requestIdentity: { producerId?: number; url?: string; bufferGeneration?: number },
    incoming: { producerId?: number; url?: string; bufferGeneration?: number },
  ): boolean {
    if (requestIdentity.producerId !== undefined && incoming.producerId !== undefined) {
      return requestIdentity.producerId === incoming.producerId
    }
    if (!requestIdentity.url || !incoming.url || requestIdentity.url !== incoming.url) return false
    if (requestIdentity.bufferGeneration !== undefined && incoming.bufferGeneration !== undefined) {
      return requestIdentity.bufferGeneration === incoming.bufferGeneration
    }
    return true
  }

  private rejectLateFallbackCandidate(
    role: SourceRole,
    stream: { producerId?: number; url?: string; bufferGeneration?: number },
    requestIdentity?: { producerId?: number; url?: string; bufferGeneration?: number },
  ): void {
    // If staged fallback failed and preserved the still-mounted original producer (even if that
    // producer reconnected internally and rotated URL/bufferGeneration), ignore the response
    // without clearing buffer state or stopping the healthy producer.
    if (requestIdentity && this.isSameBufferIdentity(requestIdentity, stream)) {
      return
    }
    const mounted = this.engine.getState()[role].descriptor
    if (mounted && this.isSameBufferIdentity({
      producerId: mounted.producerId,
      url: mounted.url,
      bufferGeneration: mounted.bufferGeneration,
    }, stream)) {
      return
    }
    const producerId = stream.producerId
    const url = stream.url && stream.url.includes('/buffer/') ? stream.url : undefined
    const bufferGeneration = stream.bufferGeneration
    this.rejectedFallbackIdentity[role] = {
      ...(producerId !== undefined ? { producerId } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(bufferGeneration !== undefined ? { bufferGeneration } : {}),
    }
    const deferred = this.deferredBufferEvent[role]
    if (deferred && this.isRejectedFallbackIdentity(role, deferred.url, deferred.stream?.bufferGeneration, deferred.stream?.producerId)) {
      this.deferredBufferEvent[role] = null
    }
    const currentBuffer = this.bufferStates[role]
    if (currentBuffer && this.isRejectedFallbackIdentity(role, currentBuffer.url, currentBuffer.stream?.bufferGeneration, currentBuffer.stream?.producerId)) {
      this.bufferStates = { ...this.bufferStates, [role]: null }
    }
    const pending = this.pendingCodecFallbackRemount.get(role)
    if (pending && (
      (producerId !== undefined && pending.meta?.producerId === producerId)
      || pending.targetGen === null
      || (bufferGeneration !== undefined && pending.targetGen <= bufferGeneration)
    )) {
      this.pendingCodecFallbackRemount.delete(role)
    }
    if (url && !this.hasNewerPendingIdentity(role, bufferGeneration, url, producerId)) {
      // Producer already committed this new candidate before the RPC returned; stop it strictly by producerId
      // (invariant across internal reconnects), falling back to generation/URL when producerId is absent.
      void apiClient.stopBuffer(role, producerId !== undefined
        ? { expectedProducerId: producerId }
        : {
            ...(bufferGeneration !== undefined ? { expectedBufferGeneration: bufferGeneration } : {}),
            expectedUrl: url,
          })
    }
  }

  private isAutoSwitchCommentaryRecovering(): boolean {
    const media = this.engine.getState().commentary
    const existing = this.roleErrorRecovery.commentary
    const activeRec = existing && existing.committedEpoch === this.committedSourceEpoch.commentary
      ? existing
      : (media.status === 'error' ? this.ensureRoleErrorRecovery('commentary') : null)
    const hasDecodedPicture = this.hasDecodedPicture('commentary')
    if (this.isRolePresentable('commentary') && (!activeRec || hasDecodedPicture)) return true
    if (activeRec?.exhausted) return false
    if (!activeRec) return true
    // Hard 10 s recovery deadline settles on fault episode + presentability, even if a remount hangs in `loading`.
    if (this.monotonicNow() - activeRec.firstFailedAt >= MAX_ROLE_ERROR_RECOVERY_MS) return false
    if (this.revivingBuffer.has('commentary') || this.qualityBusy.commentary) return true
    if (media.status !== 'error') return true
    if (activeRec.revivalAttempts >= MAX_ROLE_REVIVAL_ATTEMPTS) return false
    const bufferState = this.bufferStates.commentary?.state
    const hasRecoverableBuffer = Boolean(
      media.descriptor?.url.includes('/buffer/')
      && (bufferState === 'ready' || bufferState === 'reconnecting' || bufferState === 'starting'),
    )
    return Boolean(
      this.pendingCodecFallbackRemount.has('commentary')
      || media.error?.recovering
      || hasRecoverableBuffer,
    )
  }

  private updateRoleErrorRecoveryStability(role: SourceRole): void {
    const rec = this.roleErrorRecovery[role]
    if (!rec) return
    if (!this.isAutoSwitchCommentaryBudgetActive(role) || rec.committedEpoch !== this.committedSourceEpoch[role]) {
      this.clearRoleErrorRecovery(role)
      return
    }
    const media = this.engine.getState()[role]
    const video = this.engine.element(role)
    const stableNow = media.status === 'ready'
      && media.error === null
      && !media.buffering
      && video.readyState >= video.HAVE_FUTURE_DATA
      && this.hasDecodedPicture(role)
    if (!stableNow) {
      rec.stablePresentableSince = null
      return
    }
    const now = this.monotonicNow()
    if (rec.stablePresentableSince === null) {
      rec.stablePresentableSince = now
    } else if (now - rec.stablePresentableSince >= ROLE_RECOVERY_STABLE_MS) {
      this.clearRoleErrorRecovery(role)
    }
  }

  private onCommittedSourceLoad(role: SourceRole): void {
    this.committedSourceEpoch[role] += 1
    if (role === 'commentary') this.lastExhaustedAutoSwitchEpoch = null
    this.rejectedFallbackIdentity[role] = null
    this.clearRoleErrorRecovery(role)
    const wasAutoSwitch = this.mainRoleOwnerValue === 'auto-switch'
    this.resetAutoSwitchAll(this.monotonicNow())
    if (wasAutoSwitch) {
      const keepCommentaryFallback = role === 'official'
        ? this.isRolePresentable('commentary')
        : !this.isRolePresentable('official')
      if (keepCommentaryFallback) {
        this.mainRoleOwnerValue = 'empty-fallback'
        this.emptyFallback = {
          returnRole: 'official',
          previousOwner: 'default',
          requirePresentable: true,
        }
      } else {
        this.mainRoleValue = 'official'
        this.mainRoleOwnerValue = 'default'
        this.emptyFallback = null
      }
    } else if (
      this.mainRoleOwnerValue === 'empty-fallback'
      && this.emptyFallback?.returnRole === role
    ) {
      const otherRole: SourceRole = role === 'official' ? 'commentary' : 'official'
      if (this.isRolePresentable(otherRole)) {
        this.emptyFallback = { ...this.emptyFallback, requirePresentable: true }
      }
    }
  }

  private reconcileEmptySlotMainRole(): boolean {
    if (this.disposed) return false
    const prevRole = this.mainRoleValue
    const prevOwner = this.mainRoleOwnerValue
    const prevFallback = this.emptyFallback
    const changed = (): boolean =>
      this.mainRoleValue !== prevRole
      || this.mainRoleOwnerValue !== prevOwner
      || this.emptyFallback !== prevFallback
    const media = this.engine.getState()

    if (this.mainRoleOwnerValue === 'quick-switch') {
      return false
    }

    if (this.mainRoleOwnerValue === 'auto-switch') {
      const commentaryState = media.commentary
      if (commentaryState.status === 'empty') {
        this.clearRoleErrorRecovery('commentary')
        this.autoSwitch.onExternalTakeover()
        this.cancelActiveAutoSwitchRealign()
        this.releaseAutoSwitchMute()
        this.mainRoleValue = 'official'
        this.mainRoleOwnerValue = 'default'
        this.emptyFallback = null
        return changed()
      }
      if (!this.isAutoSwitchCommentaryRecovering()) {
        this.lastExhaustedAutoSwitchEpoch = this.committedSourceEpoch.commentary
        this.clearRoleErrorRecovery('commentary')
        this.autoSwitch.onExternalTakeover()
        this.cancelActiveAutoSwitchRealign()
        this.releaseAutoSwitchMute()
        if (this.isRolePresentable('official')) {
          this.mainRoleValue = 'official'
          this.mainRoleOwnerValue = 'default'
          this.emptyFallback = null
        } else {
          this.mainRoleOwnerValue = 'empty-fallback'
          this.emptyFallback = {
            returnRole: 'official',
            previousOwner: 'default',
            requirePresentable: true,
          }
        }
      }
      return changed()
    }

    if (this.mainRoleOwnerValue === 'empty-fallback' && this.emptyFallback) {
      const fallback = this.emptyFallback
      const returnState = media[fallback.returnRole]
      const currentState = media[this.mainRoleValue]
      const returnReady = fallback.requirePresentable
        ? this.isRolePresentable(fallback.returnRole)
        : (returnState.status !== 'empty' && returnState.status !== 'error')
      if (returnReady || currentState.status === 'empty') {
        this.mainRoleValue = fallback.returnRole
        this.mainRoleOwnerValue = fallback.previousOwner
        this.emptyFallback = null
      }
      return changed()
    }

    const current = this.mainRoleValue
    const other: SourceRole = current === 'official' ? 'commentary' : 'official'
    if (media[current].status === 'empty' && media[other].status !== 'empty' && media[other].status !== 'error') {
      const previousOwner: 'default' | 'manual' = this.mainRoleOwnerValue === 'manual' ? 'manual' : 'default'
      this.emptyFallback = {
        returnRole: current,
        previousOwner,
        requirePresentable: this.isRolePresentable(other),
      }
      this.mainRoleValue = other
      this.mainRoleOwnerValue = 'empty-fallback'
    }
    return changed()
  }

  private isPeerRateSuppressing(): boolean {
    return Math.abs(this.rateArbiter.snapshot().peerGroupRate - 1) >= 1e-4
  }

  private syncPeerRateSuppression(): void {
    const suppressing = this.isPeerRateSuppressing()
    if (suppressing === this.wasPeerRateSuppressing) return
    this.wasPeerRateSuppressing = suppressing
    const now = this.monotonicNow()
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.sceneEvidenceNotBeforeWall = Math.max(this.sceneEvidenceNotBeforeWall, now)
    if (suppressing) {
      this.autoSwitch.clearTimers()
    } else {
      this.autoSwitch.resetObservation(now, RESET_COOLDOWN_MS)
    }
  }

  private isAutoSwitchSuppressed(): boolean {
    return this.mainRoleOwnerValue === 'quick-switch'
      || this.mainRoleOwnerValue === 'empty-fallback'
      || this.secondaryPreviewPopoutOpen
      || this.isEnhancedPipSuppressed()
  }

  private isRoleLivePlayable(role: SourceRole): boolean {
    const media = this.engine.getState()[role]
    if (media.status !== 'ready' || media.error !== null) return false
    const video = this.engine.element(role)
    return !video.paused && !video.seeking && !video.ended && video.readyState >= video.HAVE_FUTURE_DATA
  }

  private canCheckAutoSwitchScene(): boolean {
    return !this.disposed
      && !this.suspended
      && this.settingsValue.recognitionMode === 'frame-hash'
      && this.settingsValue.autoSwitchCommentary
      && this.playingValue
      && this.canObservePlayback()
      && this.revivingBuffer.size === 0
      && this.peerWaitHold === null
      && !this.autoSync.isRunning
      && !this.autoSync.isActive
      && !this.autoSync.isRateNudging
      && !this.isPeerRateSuppressing()
      && !this.isAutoSwitchSuppressed()
      && this.progress.episode === null
      && !this.reconnectPending
      && !SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role))
      && SOURCE_ROLES.every(role => this.isRoleLivePlayable(role))
  }

  private isAutoSwitchBaselineAlignedFromSync(): boolean {
    const result = this.autoSync.result
    return this.autoSync.phase === 'done'
      && Boolean(result?.applied && !result.dryRun && !result.failure)
      && SOURCE_ROLES.every(role => this.engine.getState()[role].status === 'ready')
  }

  private bumpAutoSwitchObservationEpoch(): void {
    const now = this.monotonicNow()
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.sceneEvidenceNotBeforeWall = Math.max(this.sceneEvidenceNotBeforeWall, now)
    this.autoSwitch.clearTimers()
  }

  private onAutoSwitchDisabled(): void {
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.clearRoleErrorRecovery('commentary')
    this.cancelActiveAutoSwitchRealign()
    this.autoSwitch.disable()
    this.releaseAutoSwitchMute()
    if (this.mainRoleOwnerValue === 'auto-switch') {
      // Relinquish auto-switch ownership to manual without touching quick-switch or empty-fallback.
      this.mainRoleOwnerValue = 'manual'
    }
  }

  private resetAutoSwitchObservation(at = this.monotonicNow(), cooldownMs = RESET_COOLDOWN_MS): void {
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.sceneEvidenceNotBeforeWall = Math.max(this.sceneEvidenceNotBeforeWall, at)
    this.autoSwitch.resetObservation(at, cooldownMs)
  }

  private cancelActiveAutoSwitchRealign(): void {
    const active = this.activeAutoSwitchRealign
    if (!active) return
    this.activeAutoSwitchRealign = null
    if (active.syncRunToken !== null) {
      this.autoSync.cancelRun(active.syncRunToken, false)
    }
  }

  private resetAutoSwitchAll(at = this.monotonicNow(), cooldownMs = 0): void {
    this.autoSwitchEpoch += 1
    this.lastAcceptedSceneGuard = null
    this.sceneEvidenceNotBeforeWall = Math.max(this.sceneEvidenceNotBeforeWall, at)
    this.clearRoleErrorRecovery('commentary')
    this.cancelActiveAutoSwitchRealign()
    this.autoSwitch.resetAll(at, cooldownMs)
    this.releaseAutoSwitchMute()
  }

  private captureSceneGuardSnapshot() {
    const revO = this.engine.playbackRevisions('official')
    const revC = this.engine.playbackRevisions('commentary')
    return {
      epoch: this.autoSwitchEpoch,
      sourceGeneration: { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary },
      attachmentGeneration: { official: revO.generation, commentary: revC.generation },
      observationRevision: { official: revO.observationRevision, commentary: revC.observationRevision },
      continuity: { official: revO.discontinuities, commentary: revC.discontinuities },
      continuityRevision: { official: revO.continuityRevision, commentary: revC.continuityRevision },
      seekRevision: { official: revO.seekRevision, commentary: revC.seekRevision },
      nativeSeekRevision: { official: revO.nativeSeekRevision, commentary: revC.nativeSeekRevision },
      readinessDropRevision: { official: revO.readinessDropRevision, commentary: revC.readinessDropRevision },
      appliedOffset: offsetFromRewind(this.applied),
    }
  }

  private sceneGuardEquals(
    a: ReturnType<Session['captureSceneGuardSnapshot']>,
    b: ReturnType<Session['captureSceneGuardSnapshot']>,
  ): boolean {
    return a.epoch === b.epoch
      && a.appliedOffset === b.appliedOffset
      && SOURCE_ROLES.every(role =>
        a.sourceGeneration[role] === b.sourceGeneration[role]
        && a.attachmentGeneration[role] === b.attachmentGeneration[role]
        && a.observationRevision[role] === b.observationRevision[role]
        && a.continuity[role] === b.continuity[role]
        && a.continuityRevision[role] === b.continuityRevision[role]
        && a.seekRevision[role] === b.seekRevision[role]
        && a.nativeSeekRevision[role] === b.nativeSeekRevision[role]
        && a.readinessDropRevision[role] === b.readinessDropRevision[role],
      )
  }

  private async runSceneCheckWithTimeout(
    appliedOffsetSeconds: number,
    options: { minCapturedAt?: number; requireVerifiedMapping?: boolean; sensitivity?: number },
  ): Promise<SceneCheckResult> {
    const invoke = (): Promise<SceneCheckResult> => {
      if (this.checkSceneOverride) {
        return Promise.resolve()
          .then(() => this.checkSceneOverride!(appliedOffsetSeconds, options))
          .then((raw): SceneCheckResult => (typeof raw === 'string' ? { status: raw } : raw))
      }
      this.refreshMatchCapture()
      if (!this.frameSampler) return Promise.resolve({ status: 'insufficient' })
      // Omit `sensitivity` override so FrameHashSampler reads live `config().sceneSensitivity`
      // before and after worker execution to discard replies if sensitivity changes mid-flight.
      return this.frameSampler.checkScene(appliedOffsetSeconds, {
        ...(options.minCapturedAt !== undefined ? { minCapturedAt: options.minCapturedAt } : {}),
        ...(options.requireVerifiedMapping ? { requireVerifiedMapping: true } : {}),
        deferMappingCommit: true,
      })
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race<SceneCheckResult>([
        invoke().catch((): SceneCheckResult => ({ status: 'insufficient' })),
        new Promise<SceneCheckResult>(resolve => {
          timer = setTimeout(() => resolve({ status: 'insufficient' }), SCENE_CHECK_CALL_TIMEOUT_MS)
        }),
      ])
    } catch {
      return { status: 'insufficient' }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  private async maybeCheckAutoSwitchScene(): Promise<void> {
    if (this.sceneCheckInFlight || !this.canCheckAutoSwitchScene()) return
    const seq = ++this.activeSceneCheckSeq
    const before = this.captureSceneGuardSnapshot()
    const beforeSensitivity = resolveAutoSwitchSensitivity(this.settingsValue.autoSwitchSensitivity)
    const minCapturedAt = Number.isFinite(this.sceneEvidenceNotBeforeWall)
      ? this.sceneEvidenceNotBeforeWall
      : undefined
    this.sceneCheckInFlight = true
    let result: SceneCheckResult
    try {
      result = await this.runSceneCheckWithTimeout(before.appliedOffset, {
        ...(minCapturedAt !== undefined ? { minCapturedAt } : {}),
        requireVerifiedMapping: true,
        sensitivity: beforeSensitivity.visual,
      })
    } finally {
      if (seq === this.activeSceneCheckSeq) {
        this.sceneCheckInFlight = false
      }
    }
    if (seq !== this.activeSceneCheckSeq) return
    if (!this.canCheckAutoSwitchScene()) return
    const after = this.captureSceneGuardSnapshot()
    if (!this.sceneGuardEquals(before, after)) return
    if (
      result.status !== 'insufficient'
      && result.evidenceAt !== undefined
      && minCapturedAt !== undefined
      && result.evidenceAt <= minCapturedAt
    ) {
      return
    }

    // Re-anchor timers if any playback revision shifted between two accepted scene checks
    // without letting stale callbacks clear newer-epoch timers.
    if (this.lastAcceptedSceneGuard !== null && !this.sceneGuardEquals(this.lastAcceptedSceneGuard, after)) {
      this.autoSwitch.clearTimers()
    }
    if (result.status !== 'insufficient') {
      this.lastAcceptedSceneGuard = after
      result.commitVerifiedMapping?.()
    }

    const activeSensitivity = resolveAutoSwitchSensitivity(this.settingsValue.autoSwitchSensitivity)
    const wasAutoSwitched = this.autoSwitch.autoSwitched
    const action = this.autoSwitch.step({
      at: this.monotonicNow(),
      ...(result.evidenceAt !== undefined ? { evidenceAt: result.evidenceAt } : {}),
      relation: result.status,
      mainRole: this.mainRoleValue,
      enabled: this.settingsValue.autoSwitchCommentary,
      backToOfficial: this.settingsValue.autoSwitchBackToOfficial,
      playable: true,
      canAutoRealign: this.canAutoSwitchRealign(),
      suppressed: this.isAutoSwitchSuppressed(),
      timing: {
        divergeSwitchMs: activeSensitivity.divergeSwitchMs,
        recoverSwitchMs: activeSensitivity.recoverSwitchMs,
        minDwellMs: activeSensitivity.minDwellMs,
        reswitchHysteresisMs: activeSensitivity.reswitchHysteresisMs,
      },
    })
    if (wasAutoSwitched && !this.autoSwitch.autoSwitched && action.type === 'none') {
      // `autoSwitchBackToOfficial === false` relinquished ownership after recovery: shift only auto-switch to manual.
      this.clearRoleErrorRecovery('commentary')
      if (this.mainRoleOwnerValue === 'auto-switch') {
        this.mainRoleOwnerValue = 'manual'
      }
      this.releaseAutoSwitchMute()
      this.notify()
      return
    }
    this.handleAutoSwitchAction(action)
  }

  private canAutoSwitchRealign(): boolean {
    return this.settingsValue.autoSyncEnabled
      && this.autoSync.autoApplyAuthorized
      && !this.autoSync.isRunning
      && !this.manualNudge
      && !this.syncingLiveForAlign
      && !this.offsetDrain
      && this.playbackPending === 0
      && !SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role))
      && SOURCE_ROLES.every(role => this.isSyncReady(role))
  }

  private handleAutoSwitchAction(action: AutoSwitchAction): void {
    if (action.type === 'none') return
    if (action.type === 'notify') {
      this.notice('info', action.toast)
      return
    }
    if (action.type === 'realign') {
      void this.runAutoSwitchRealign(action.token, action.episodeId, action.startCooldownEpoch)
      return
    }
    if (action.type === 'switch') {
      if (this.isAutoSwitchSuppressed()) {
        this.clearRoleErrorRecovery('commentary')
        this.autoSwitch.onExternalTakeover()
        this.releaseAutoSwitchMute()
        return
      }
      this.mainRoleValue = action.role
      if (action.role === 'commentary') {
        this.lastExhaustedAutoSwitchEpoch = null
        this.mainRoleOwnerValue = 'auto-switch'
        this.acquireAutoSwitchMuteIfEligible()
      } else {
        this.clearRoleErrorRecovery('commentary')
        this.mainRoleOwnerValue = 'default'
        this.releaseAutoSwitchMute()
      }
      this.notice('info', action.toast)
      this.notify()
    }
  }

  private async runAutoSwitchRealign(
    token: number,
    episodeId: number,
    startCooldownEpoch: number,
  ): Promise<void> {
    const state = { token, episodeId, syncRunToken: null as number | null, startCooldownEpoch }
    this.activeAutoSwitchRealign = state
    let outcome: RealignOutcome = 'not-started'
    let allowMarkAligned = false
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    try {
      const result = await this.executeSync(false, {
        onAccepted: (runToken) => {
          if (this.activeAutoSwitchRealign === state) {
            state.syncRunToken = runToken
          }
        },
      })
      if (state.syncRunToken === null) {
        outcome = 'not-started'
      } else if (result.phase === 'done' && result.applied && !result.failure && !result.dryRun) {
        outcome = 'succeeded'
        allowMarkAligned = !this.disposed
          && this.activeAutoSwitchRealign === state
          && this.autoSwitch.episodeId === episodeId
          && SOURCE_ROLES.every(role => generations[role] === this.sourceGeneration[role])
      } else if (result.failure?.kind === 'cancelled') {
        outcome = 'cancelled'
      } else {
        outcome = 'failed'
      }
    } catch {
      outcome = state.syncRunToken === null ? 'not-started' : 'failed'
    } finally {
      if (this.activeAutoSwitchRealign === state) {
        this.activeAutoSwitchRealign = null
      }
      this.autoSwitch.onRealignOutcome(token, outcome, this.monotonicNow(), {
        allowMarkAligned,
        startCooldownEpoch,
      })
    }
  }

  /** Abort an in-flight run; the button that calls this is the user's stop control. */
  cancelAutoSync(): void {
    ++this.autoRequestRevision
    this.bumpAutoSwitchObservationEpoch()
    this.autoSync.cancel()
    this.notify()
  }

  private startScheduler(): void {
    this.stopScheduler()
    const intervalMs = this.settingsValue.autoSyncIntervalSeconds * 1000
    this.schedulerDeadline = this.now() + intervalMs
    this.autoSync.startScheduler(() => {
      this.schedulerDeadline = this.now() + intervalMs
      return this.applied
    })
    this.notify()
  }

  private stopScheduler(): void {
    this.drift.hold()
    this.autoSync.stopScheduler()
    this.schedulerDeadline = null
    this.notify()
  }

  // ----------------------------------------------------------------- danmaku

  /**
   * Subscribe through main's shared room relay. Messages are scheduled against
   * commentary media time so rewinding commentary also delays its danmaku.
   */
  connectDanmaku(room: string, origin: DanmakuSelection['origin'] = 'manual', name?: string): void {
    const selection = { room, origin, name }
    if (this.isDanmakuRoom(room)) {
      this.danmakuSelection = selection
      this.danmakuState = { ...this.danmakuState, roomName: name ?? this.danmakuState.roomName }
      this.notify()
      return
    }
    this.subscribeDanmaku(selection)
  }

  private subscribeDanmaku(selection: DanmakuSelection): void {
    this.disconnectDanmaku()
    if (this.suspended) { this.parkedDanmakuRoom = selection; return }
    this.danmakuSelection = selection
    const room = selection.canonicalRoom ?? selection.room
    const generation = this.danmakuGeneration
    this.danmakuState = { ...this.danmakuState, room, roomName: selection.name ?? danmakuRoom(selection.room).room, error: null }
    try {
      this.unsubscribeDanmaku = apiClient.subscribeDanmaku(room, ({ event, data }) => {
        if (generation !== this.danmakuGeneration) return
        if (event === 'danmaku') this.ingestDanmaku(data)
        else if (event === 'huya-echo-meta') this.ingestHuyaEchoMeta(data)
        else if (event === 'state') this.ingestDanmakuState(data)
        else if (event === 'room-signal') this.ingestBilibiliSignal(data)
        else if (event === 'huya-on-tv') {
          const snapshot = readHuyaOnTvSnapshot(data, this.danmakuState.room)
          if (snapshot && this.danmakuState.connected) {
            this.danmakuState = { ...this.danmakuState, huyaOnTv: snapshot }
            this.notify()
          }
        }
        else if (event === 'error') {
          const currentRoom = this.danmakuState.room
          if (currentRoom?.startsWith('huya:')) {
            this.retractHuyaOptimisticOnDisconnect()
          } else if (currentRoom?.startsWith('bilibili:')) {
            this.finalizeAcceptedOnDisconnect('bilibili')
          } else if (currentRoom?.startsWith('douyin:')) {
            this.finalizeAcceptedOnDisconnect('douyin')
          } else if (currentRoom && /^[1-9]\d{0,11}$/.test(currentRoom)) {
            this.finalizeAcceptedOnDisconnect('douyu')
          }
          this.danmakuState = { ...this.danmakuState, connected: false, huyaOnTv: null, bilibiliSuperChats: undefined, error: '弹幕连接中断，正在重试', errorDetail: errorDetails(data) }
          this.notify()
        }
      })
    } catch (error) {
      this.danmakuState = {
        ...this.danmakuState,
        connected: false,
        error: '弹幕连接失败，请重试',
        errorDetail: errorDetails(error),
      }
    }
    this.notify()
  }

  isDanmakuRoom(room: string): boolean {
    return this.danmakuState.room === room || this.danmakuSelection?.room === room
  }

  async retryDanmaku(room: string): Promise<void> {
    const selection = this.danmakuSelection
    const activeRoom = this.danmakuState.room
    if (!selection || !activeRoom || !this.isDanmakuRoom(room)) return
    try {
      const result = await apiClient.reconnectDanmaku(activeRoom)
      if (selection !== this.danmakuSelection || result.ok) return
      if (result.code === 'room-not-subscribed') {
        this.subscribeDanmaku({ ...selection, canonicalRoom: activeRoom })
      } else this.notice('warn', result.message, result)
    } catch (error) {
      if (selection === this.danmakuSelection) this.notice('warn', '弹幕重连失败，请稍后重试', error)
    }
  }

  hasManualDanmakuRoom(): boolean {
    return (this.danmakuSelection ?? this.parkedDanmakuRoom)?.origin === 'manual'
  }

  private automaticDanmakuOrigin(): SourceRole | null {
    const origin = (this.danmakuSelection ?? this.parkedDanmakuRoom)?.origin
    return origin === 'official' || origin === 'commentary' ? origin : null
  }

  private autoDanmakuRole(): SourceRole {
    return this.changingSources.has('commentary') || this.engine.getState().commentary.descriptor ? 'commentary' : 'official'
  }

  private disconnectAutoDanmakuForChange(role: SourceRole, replacing = true): void {
    const origin = this.automaticDanmakuOrigin()
    if (origin && (role === origin || replacing && role === 'commentary')) this.disconnectDanmaku()
  }

  private syncAutoDanmaku(): void {
    if (this.disposed || this.hasManualDanmakuRoom()) return
    const role = this.autoDanmakuRole()
    const state = this.engine.getState()[role]
    if (this.changingSources.has(role)) return
    if (this.suspended) { this.pendingAutoDanmaku = true; return }
    this.pendingAutoDanmaku = state.status === 'loading'
    const room = state.status === 'ready' ? sourceDanmakuRoom(state.descriptor) : null
    if (room && (!this.isDanmakuRoom(room.key) || this.automaticDanmakuOrigin() !== role)) {
      this.connectDanmaku(room.key, role, room.name)
    }
  }

  disconnectDanmaku(): void {
    this.danmakuSelection = null
    this.parkedDanmakuRoom = null
    this.pendingAutoDanmaku = false
    this.danmakuGeneration += 1
    this.unsubscribeDanmaku?.()
    this.unsubscribeDanmaku = null
    this.timeline.clear()
    this.liveEdge.reset()
    this.danmakuProcessor.reset()
    this.pausedClock = null
    this.chatLog = []
    this.selfBilibiliIdentity = null
    this.selfDouyuIdentity = null
    this.activeDouyinSendHandles.clear()
    this.echoedDouyinMessageIds.clear()
    this.droppedDouyinCandidates.clear()
    this.echoedBilibiliDmids.clear()
    this.observedBilibiliDmids.clear()
    this.clearAllOptimisticRoomState()
    for (const listener of this.chatListeners) listener()
    this.danmakuState = { connected: false, room: null, error: null, pending: 0, dropped: 0 }
    this.notify()
  }

  get huyaAccountEpoch(): number | null {
    return this.huyaAccountEpochValue
  }

  get huyaNextAllowedAt(): number | null {
    return this.huyaNextAllowedAtValue !== null && this.huyaNextAllowedAtValue > this.now()
      ? this.huyaNextAllowedAtValue
      : null
  }

  subscribeHuyaAccount(listener: (epoch: number) => void): () => void {
    this.huyaAccountListeners.add(listener)
    return () => this.huyaAccountListeners.delete(listener)
  }

  subscribeHuyaCooldown(listener: (nextAllowedAt: number | null) => void): () => void {
    this.huyaCooldownListeners.add(listener)
    return () => this.huyaCooldownListeners.delete(listener)
  }

  get danmakuRoomGeneration(): number {
    return this.danmakuGeneration
  }

  get huyaAccountSession(): number {
    return this.huyaAccountSessionId
  }

  private clearHuyaRoomNotice(): void {
    if (!this.huyaRoomNotice) return
    this.huyaRoomNotice = null
    for (const listener of this.huyaNoticeListeners) {
      try { listener() } catch { /* Ignore subscriber errors. */ }
    }
  }

  getHuyaRoomNotice(room: string): (import('../core/huyaMessage').HuyaMessageOutcome & { detail?: ErrorDetails }) | null {
    return this.huyaRoomNotice
      && this.huyaRoomNotice.room === room
      && this.huyaRoomNotice.roomGeneration === this.danmakuGeneration
      && this.huyaRoomNotice.accountSessionId === this.huyaAccountSessionId
      ? this.huyaRoomNotice.notice
      : null
  }

  setHuyaRoomNotice(
    room: string,
    notice: (import('../core/huyaMessage').HuyaMessageOutcome & { detail?: ErrorDetails }) | null,
    guard?: { roomGeneration?: number; accountSessionId?: number },
  ): boolean {
    if (notice === null) {
      if (this.huyaRoomNotice && (!room || this.huyaRoomNotice.room === room)) {
        this.clearHuyaRoomNotice()
      }
      return true
    }
    if (this.danmakuState.room !== room) return false
    if (guard?.roomGeneration !== undefined && guard.roomGeneration !== this.danmakuGeneration) return false
    if (guard?.accountSessionId !== undefined && guard.accountSessionId !== this.huyaAccountSessionId) return false
    this.huyaRoomNotice = {
      room,
      roomGeneration: this.danmakuGeneration,
      accountSessionId: this.huyaAccountSessionId,
      notice,
    }
    for (const listener of this.huyaNoticeListeners) {
      try { listener() } catch { /* Ignore subscriber errors. */ }
    }
    return true
  }

  subscribeHuyaRoomNotice(listener: () => void): () => void {
    this.huyaNoticeListeners.add(listener)
    return () => this.huyaNoticeListeners.delete(listener)
  }

  subscribeHuyaOverlayEvents(listener: (event: HuyaOverlayEvent) => void): () => void {
    this.huyaOverlayListeners.add(listener)
    return () => this.huyaOverlayListeners.delete(listener)
  }

  subscribeDanmakuOverlayEvents(listener: (event: DanmakuOverlayEvent) => void): () => void {
    return this.subscribeHuyaOverlayEvents(listener)
  }

  private emitHuyaOverlayEvent(event: DanmakuOverlayEvent): void {
    for (const listener of this.huyaOverlayListeners) {
      try { listener(event) } catch { /* Keep session resilient to subscriber errors. */ }
    }
  }

  isPlatformSendPending(platform: SendPlatform): boolean {
    return this.inFlightSendTokens.has(platform)
  }

  subscribePlatformSendPending(listener: (platform: SendPlatform) => void): () => void {
    this.sendPendingListeners.add(listener)
    return () => this.sendPendingListeners.delete(listener)
  }

  private notifySendPending(platform: SendPlatform): void {
    for (const listener of this.sendPendingListeners) {
      try { listener(platform) } catch { /* Ignore subscriber errors. */ }
    }
  }

  private beginInFlightSend(platform: SendPlatform): number | null {
    if (this.inFlightSendTokens.has(platform)) return null
    const token = ++this.sendOpSeq
    this.inFlightSendTokens.set(platform, token)
    this.notifySendPending(platform)
    return token
  }

  private endInFlightSend(platform: SendPlatform, token: number): void {
    if (this.inFlightSendTokens.get(platform) !== token) return
    this.inFlightSendTokens.delete(platform)
    this.notifySendPending(platform)
  }

  private clearInFlightSend(platform: SendPlatform): void {
    if (!this.inFlightSendTokens.delete(platform)) return
    this.notifySendPending(platform)
  }

  getDouyuNextAllowedAt(accountId: string, room: string): number | null {
    if (!accountId || !room) return null
    const key = `${accountId}:${room}`
    const until = this.douyuCooldowns.get(key)
    if (until === undefined) return null
    if (until <= this.now()) {
      this.douyuCooldowns.delete(key)
      return null
    }
    return until
  }

  syncDouyuCooldown(accountId: string, room: string, nextAllowedAt: number | null | undefined): number | null {
    if (!accountId || !room) return null
    const key = `${accountId}:${room}`
    if (typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) && nextAllowedAt > this.now()) {
      const next = Math.max(this.douyuCooldowns.get(key) ?? 0, nextAllowedAt)
      if (next !== this.douyuCooldowns.get(key)) {
        if (this.douyuCooldowns.size >= 64) {
          const oldest = this.douyuCooldowns.keys().next().value
          if (oldest !== undefined) this.douyuCooldowns.delete(oldest)
        }
        this.douyuCooldowns.set(key, next)
        for (const listener of this.douyuCooldownListeners) {
          try { listener() } catch { /* Ignore subscriber errors. */ }
        }
      }
    }
    return this.getDouyuNextAllowedAt(accountId, room)
  }

  subscribeDouyuCooldown(listener: () => void): () => void {
    this.douyuCooldownListeners.add(listener)
    return () => this.douyuCooldownListeners.delete(listener)
  }

  get bilibiliNextAllowedAt(): number | null {
    return this.bilibiliNextAllowedAtValue !== null && this.bilibiliNextAllowedAtValue > this.now()
      ? this.bilibiliNextAllowedAtValue
      : null
  }

  syncBilibiliCooldown(nextAllowedAt: number | null | undefined): number | null {
    if (typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) && nextAllowedAt > this.now()) {
      const next = Math.max(this.bilibiliNextAllowedAtValue ?? 0, nextAllowedAt)
      if (next !== this.bilibiliNextAllowedAtValue) {
        this.bilibiliNextAllowedAtValue = next
        for (const listener of this.bilibiliCooldownListeners) {
          try { listener(next) } catch { /* Ignore subscriber errors. */ }
        }
      }
    }
    return this.bilibiliNextAllowedAt
  }

  subscribeBilibiliCooldown(listener: (nextAllowedAt: number | null) => void): () => void {
    this.bilibiliCooldownListeners.add(listener)
    return () => this.bilibiliCooldownListeners.delete(listener)
  }

  get douyinNextAllowedAt(): number | null {
    return this.douyinNextAllowedAtValue !== null && this.douyinNextAllowedAtValue > this.now()
      ? this.douyinNextAllowedAtValue
      : null
  }

  syncDouyinCooldown(nextAllowedAt: number | null | undefined): number | null {
    if (typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) && nextAllowedAt > this.now()) {
      const next = Math.max(this.douyinNextAllowedAtValue ?? 0, nextAllowedAt)
      if (next !== this.douyinNextAllowedAtValue) {
        this.douyinNextAllowedAtValue = next
        for (const listener of this.douyinCooldownListeners) {
          try { listener(next) } catch { /* Ignore subscriber errors. */ }
        }
      }
    }
    return this.douyinNextAllowedAt
  }

  subscribeDouyinCooldown(listener: (nextAllowedAt: number | null) => void): () => void {
    this.douyinCooldownListeners.add(listener)
    return () => this.douyinCooldownListeners.delete(listener)
  }

  private trimChatLog(list: DanmakuMessage[]): DanmakuMessage[] {
    if (list.length <= CHAT_HISTORY_LIMIT) return list
    // Keep temporary optimistic items outside the real-history quota so a failed send never evicts a real row.
    let optimisticCount = 0
    for (let index = 0; index < list.length; index++) {
      if (isOptimisticMessage(list[index]!)) optimisticCount++
    }
    const realCount = list.length - optimisticCount
    if (realCount <= CHAT_HISTORY_LIMIT) return list
    let drop = realCount - CHAT_HISTORY_LIMIT
    if (optimisticCount === 0) return list.slice(drop)
    return list.filter(item => {
      if (!isOptimisticMessage(item) && drop > 0) {
        drop--
        return false
      }
      return true
    })
  }

  private pruneFinalizedEchoKeys(): void {
    const now = this.now()
    for (const [key, entry] of this.finalizedEchoKeys) {
      if (now >= entry.at && now - entry.at < FINALIZED_ECHO_TTL_MS) break
      this.finalizedEchoKeys.delete(key)
    }
    for (const [key, entry] of this.finalizedDouyuDeliveries) {
      if (now >= entry.at && now - entry.at < FINALIZED_ECHO_TTL_MS) break
      this.finalizedDouyuDeliveries.delete(key)
    }
  }

  private rememberFinalizedEchoKey(key: string, localId: string, room: string, roomGeneration = this.danmakuGeneration): void {
    this.pruneFinalizedEchoKeys()
    if (this.finalizedEchoKeys.has(key)) this.finalizedEchoKeys.delete(key)
    while (this.finalizedEchoKeys.size >= FINALIZED_ECHO_MAX) {
      const oldest = this.finalizedEchoKeys.keys().next().value
      if (oldest === undefined) break
      this.finalizedEchoKeys.delete(oldest)
    }
    this.finalizedEchoKeys.set(key, { localId, room, roomGeneration, at: this.now() })
  }

  private rememberFinalizedDouyuDelivery(deliveryId: string, record: FinalizedDouyuDeliveryRecord): void {
    this.pruneFinalizedEchoKeys()
    if (this.finalizedDouyuDeliveries.has(deliveryId)) this.finalizedDouyuDeliveries.delete(deliveryId)
    while (this.finalizedDouyuDeliveries.size >= DOUYU_OBSERVED_MAX) {
      const oldest = this.finalizedDouyuDeliveries.keys().next().value
      if (oldest === undefined) break
      this.finalizedDouyuDeliveries.delete(oldest)
    }
    this.finalizedDouyuDeliveries.set(deliveryId, record)
  }

  private upgradeFinalizedEchoRow(key: string, activeRoom: string, realMessage: DanmakuMessage): boolean {
    this.pruneFinalizedEchoKeys()
    const record = this.finalizedEchoKeys.get(key)
    if (!record || record.room !== activeRoom || record.roomGeneration !== this.danmakuGeneration) return false
    const merge = (existing: DanmakuMessage): DanmakuMessage => {
      const merged: DanmakuMessage = {
        ...existing,
        ...realMessage,
        id: existing.id,
        text: realMessage.text || existing.text,
        user: realMessage.user || existing.user,
        color: realMessage.color || existing.color,
        selfSent: true,
      }
      delete merged.optimistic
      delete merged.optimisticHuya
      return merged
    }
    let upgraded: DanmakuMessage | null = null
    const index = this.chatLog.findIndex(item => item.id === record.localId)
    if (index >= 0) {
      const copy = this.chatLog.slice()
      upgraded = merge(copy[index]!)
      copy[index] = upgraded
      this.chatLog = copy
      for (const listener of this.chatListeners) listener()
    }
    for (let i = 0; i < this.pendingImmediateOverlay.length; i++) {
      if (this.pendingImmediateOverlay[i]!.id === record.localId) {
        const next = upgraded ?? merge(this.pendingImmediateOverlay[i]!)
        this.pendingImmediateOverlay[i] = next
        upgraded = next
      }
    }
    if (upgraded) {
      this.emitHuyaOverlayEvent({ kind: 'upgrade', id: record.localId, message: upgraded })
    }
    return true
  }

  private retractOptimisticLocalId(localId: string, options: { keepOverlay?: boolean } = {}): void {
    const overlayIndex = this.pendingImmediateOverlay.findIndex(item => item.id === localId)
    if (overlayIndex >= 0) this.pendingImmediateOverlay.splice(overlayIndex, 1)

    const beforeLength = this.chatLog.length
    if (beforeLength > 0) {
      const filtered = this.chatLog.filter(item => item.id !== localId)
      if (filtered.length !== beforeLength) {
        this.chatLog = filtered
        for (const listener of this.chatListeners) listener()
      }
    }
    if (!options.keepOverlay) {
      this.emitHuyaOverlayEvent({ kind: 'retract', id: localId })
    }
  }

  private commitOptimisticWithReal(
    localId: string,
    overlaySpawned: boolean,
    realMessage: DanmakuMessage,
    finalizedKey?: string,
    room?: string,
  ): DanmakuMessage {
    const pendingIdx = this.pendingImmediateOverlay.findIndex(item => item.id === localId)
    if (pendingIdx >= 0) this.pendingImmediateOverlay.splice(pendingIdx, 1)

    const tempIndex = this.chatLog.findIndex(item => item.id === localId)
    const existing = tempIndex >= 0 ? this.chatLog[tempIndex]! : null
    const finalMessage: DanmakuMessage = {
      ...(existing ?? {}),
      ...realMessage,
      id: localId,
      text: realMessage.text || existing?.text || '',
      user: realMessage.user || existing?.user || '',
      color: realMessage.color || existing?.color || colorForIndex(0),
      selfSent: true,
    }
    delete finalMessage.optimistic
    delete finalMessage.optimisticHuya

    if (tempIndex >= 0) {
      const copy = this.chatLog.slice()
      copy[tempIndex] = finalMessage
      this.chatLog = this.trimChatLog(copy)
    } else {
      this.chatLog = this.trimChatLog(this.chatLog.concat(finalMessage))
    }
    this.chatTotal += 1
    if (finalizedKey && room) {
      this.rememberFinalizedEchoKey(finalizedKey, localId, room)
    }
    if (overlaySpawned || this.spawnedRealHuyaIds.has(localId)) {
      this.emitHuyaOverlayEvent({ kind: 'upgrade', id: localId, message: finalMessage })
    } else {
      this.pendingImmediateOverlay.push(finalMessage)
    }
    for (const listener of this.chatListeners) listener()
    return finalMessage
  }

  private finalizeOptimisticAsPermanent(localId: string, finalizedKey?: string, room?: string): boolean {
    const tempIndex = this.chatLog.findIndex(item => item.id === localId && isOptimisticMessage(item))
    if (tempIndex < 0) return false
    const current = this.chatLog[tempIndex]!
    const permanent: DanmakuMessage = { ...current, selfSent: true }
    delete permanent.optimistic
    delete permanent.optimisticHuya
    const copy = this.chatLog.slice()
    copy[tempIndex] = permanent
    this.chatLog = this.trimChatLog(copy)
    this.chatTotal += 1
    for (let i = 0; i < this.pendingImmediateOverlay.length; i++) {
      if (this.pendingImmediateOverlay[i]!.id === localId) {
        this.pendingImmediateOverlay[i] = permanent
      }
    }
    if (finalizedKey && room) {
      this.rememberFinalizedEchoKey(finalizedKey, localId, room)
    }
    for (const listener of this.chatListeners) listener()
    return true
  }

  private settleOptimisticAgainstCommittedReal(
    localId: string,
    overlaySpawned: boolean,
    realRowIndex: number,
    finalizedKey?: string,
    room?: string,
  ): void {
    const existingRow = this.chatLog[realRowIndex]
    if (!existingRow) return
    const wasSelf = Boolean(existingRow.selfSent)
    const upgradedRow = wasSelf ? existingRow : { ...existingRow, selfSent: true }
    if (!wasSelf) {
      const copy = this.chatLog.slice()
      copy[realRowIndex] = upgradedRow
      this.chatLog = copy
      for (const listener of this.chatListeners) listener()
    }
    if (finalizedKey && room) {
      this.rememberFinalizedEchoKey(finalizedKey, upgradedRow.id, room)
    }
    if (this.spawnedRealHuyaIds.has(upgradedRow.id)) {
      if (!wasSelf) this.emitHuyaOverlayEvent({ kind: 'upgrade', id: upgradedRow.id, message: upgradedRow })
      this.retractOptimisticLocalId(localId)
      return
    }
    const queuedRealIdx = this.pendingImmediateOverlay.findIndex(item => item.id === upgradedRow.id)
    if (queuedRealIdx >= 0) {
      if (overlaySpawned || this.spawnedRealHuyaIds.has(localId)) {
        this.pendingImmediateOverlay.splice(queuedRealIdx, 1)
        this.retractOptimisticLocalId(localId, { keepOverlay: true })
        this.emitHuyaOverlayEvent({ kind: 'upgrade', id: localId, message: upgradedRow })
      } else {
        this.retractOptimisticLocalId(localId)
      }
      return
    }
    this.retractOptimisticLocalId(localId, { keepOverlay: true })
    this.emitHuyaOverlayEvent({ kind: 'upgrade', id: localId, message: upgradedRow })
  }

  private retractHuyaOptimisticOnDisconnect(): void {
    for (const pending of [...this.pendingHuyaSends.values()]) {
      if (pending.status === 'accepted') this.finalizeHuyaOptimisticSend(pending.localId)
      else this.retractHuyaOptimisticSend(pending.localId)
    }
    this.huyaDeliveryToLocal.clear()
    this.localIdToHuyaDeliveryToken.clear()
    this.droppedHuyaCandidates.clear()
    this.huyaEchoStates.clear()
    this.localIdToHuyaEchoKey.clear()
    this.spawnedRealHuyaIds.clear()
  }

  private finalizeAcceptedOnDisconnect(platform: 'douyu' | 'bilibili' | 'douyin'): void {
    if (platform === 'douyu') {
      for (const pending of [...this.pendingDouyuSends.values()]) {
        if (pending.state === 'accepted') this.finalizeDouyuOptimisticSend(pending.localId)
      }
    } else if (platform === 'bilibili') {
      for (const pending of [...this.pendingBilibiliSends.values()]) {
        if (pending.state === 'accepted') this.finalizeBilibiliOptimisticSend(pending.localId)
      }
    } else if (platform === 'douyin') {
      for (const pending of [...this.pendingDouyinSends.values()]) {
        if (pending.state === 'accepted') this.finalizeDouyinOptimisticSend(pending.localId)
      }
    }
  }

  private clearAllOptimisticRoomState(): void {
    const ids = [
      ...this.pendingHuyaSends.keys(),
      ...this.pendingDouyuSends.keys(),
      ...this.pendingBilibiliSends.keys(),
      ...this.pendingDouyinSends.keys(),
    ]
    for (const pending of this.pendingHuyaSends.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
    }
    this.pendingHuyaSends.clear()
    for (const pending of this.pendingDouyuSends.values()) {
      pending.settled = true
      if (pending.timer !== null) clearTimeout(pending.timer)
      if (pending.pollTimer !== null) clearTimeout(pending.pollTimer)
    }
    this.pendingDouyuSends.clear()
    for (const held of this.heldDouyuEchoes.values()) clearTimeout(held.timer)
    this.heldDouyuEchoes.clear()
    this.observedDouyuDeliveries.clear()
    this.douyuMessageIdToDelivery.clear()
    for (const pending of this.pendingBilibiliSends.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
    }
    this.pendingBilibiliSends.clear()
    for (const held of this.heldBilibiliEchoes.values()) clearTimeout(held.timer)
    this.heldBilibiliEchoes.clear()
    for (const pending of this.pendingDouyinSends.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
    }
    this.pendingDouyinSends.clear()
    this.finalizedEchoKeys.clear()
    this.finalizedDouyuDeliveries.clear()
    this.pendingImmediateOverlay.length = 0
    this.huyaDeliveryToLocal.clear()
    this.localIdToHuyaDeliveryToken.clear()
    this.droppedHuyaCandidates.clear()
    this.huyaEchoStates.clear()
    this.localIdToHuyaEchoKey.clear()
    this.spawnedRealHuyaIds.clear()
    for (const platform of [...this.inFlightSendTokens.keys()]) {
      this.clearInFlightSend(platform)
    }
    if (this.huyaRoomNotice) {
      this.huyaRoomNotice = null
      for (const listener of this.huyaNoticeListeners) {
        try { listener() } catch { /* Ignore subscriber errors. */ }
      }
    }
    for (const id of ids) this.emitHuyaOverlayEvent({ kind: 'retract', id })
  }

  invalidateDouyuAccountSession(): void {
    this.douyuAccountSessionId++
    this.selfDouyuIdentity = null
    this.douyuActiveAccountId = null
    this.douyuActiveUid = null
    this.clearInFlightSend('douyu')
    for (const pending of [...this.pendingDouyuSends.values()]) {
      if (pending.state === 'accepted') this.finalizeDouyuOptimisticSend(pending.localId)
      else this.retractDouyuOptimisticSend(pending.localId)
    }
    this.releaseAllHeldDouyuEchoes()
  }

  invalidateBilibiliAccountSession(): void {
    this.bilibiliAccountSessionId++
    this.selfBilibiliIdentity = null
    this.bilibiliActiveUid = null
    if (this.bilibiliNextAllowedAtValue !== null) {
      this.bilibiliNextAllowedAtValue = null
      for (const listener of this.bilibiliCooldownListeners) {
        try { listener(null) } catch { /* Ignore subscriber errors. */ }
      }
    }
    this.clearInFlightSend('bilibili')
    for (const pending of [...this.pendingBilibiliSends.values()]) {
      if (pending.state === 'accepted') this.finalizeBilibiliOptimisticSend(pending.localId)
      else this.retractBilibiliOptimisticSend(pending.localId)
    }
  }

  advanceHuyaAccountEpoch(epoch: number): boolean {
    if (!Number.isSafeInteger(epoch) || epoch < 1) return false
    if (this.huyaAccountEpochValue !== null && epoch <= this.huyaAccountEpochValue) return false
    const hadPrevious = this.huyaAccountEpochValue !== null
    this.huyaAccountEpochValue = epoch
    if (hadPrevious) {
      this.huyaAccountSessionId++
      this.huyaDeliveryToLocal.clear()
      this.localIdToHuyaDeliveryToken.clear()
      this.droppedHuyaCandidates.clear()
      this.clearHuyaRoomNotice()
      this.clearInFlightSend('huya')
    } else {
      for (const [token, entry] of this.huyaDeliveryToLocal) {
        if (entry.accountEpoch !== epoch) {
          this.huyaDeliveryToLocal.delete(token)
          this.localIdToHuyaDeliveryToken.delete(entry.localId)
        }
      }
      for (const [token, candidate] of this.droppedHuyaCandidates) {
        if (candidate.accountEpoch !== epoch) this.droppedHuyaCandidates.delete(token)
      }
    }
    for (const pending of [...this.pendingHuyaSends.values()]) {
      if (pending.accountEpoch !== epoch) {
        if (pending.status === 'accepted') this.finalizeHuyaOptimisticSend(pending.localId)
        else this.retractHuyaOptimisticSend(pending.localId)
      }
    }
    for (const [key, echo] of [...this.huyaEchoStates.entries()]) {
      if (echo.accountEpoch !== epoch) {
        this.huyaEchoStates.delete(key)
        this.localIdToHuyaEchoKey.delete(echo.localDanmakuId)
      }
    }
    for (const listener of this.huyaAccountListeners) {
      try { listener(epoch) } catch { /* Ignore subscriber errors. */ }
    }
    return true
  }

  syncHuyaCooldown(nextAllowedAt: number | null | undefined): number | null {
    if (typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) && nextAllowedAt > this.now()) {
      const next = Math.max(this.huyaNextAllowedAtValue ?? 0, nextAllowedAt)
      if (next !== this.huyaNextAllowedAtValue) {
        this.huyaNextAllowedAtValue = next
        for (const listener of this.huyaCooldownListeners) {
          try { listener(next) } catch { /* Ignore subscriber errors. */ }
        }
      }
    }
    return this.huyaNextAllowedAt
  }

  syncHuyaSendState(state: Pick<HuyaSendState, 'accountEpoch' | 'nextAllowedAt'> & Partial<Pick<HuyaSendState, 'loggedIn' | 'uid' | 'loginState'>>): void {
    if (state.loggedIn && typeof state.uid === 'string' && state.uid) {
      if (this.huyaIdentityUid !== null && this.huyaIdentityUid !== state.uid) {
        this.huyaAccountSessionId++
        this.huyaExplicitResetId++
        this.clearHuyaRoomNotice()
      }
      this.huyaIdentityUid = state.uid
    } else if (state.loginState === 'signed-out') {
      if (this.huyaIdentityUid !== null) {
        this.huyaAccountSessionId++
        this.huyaExplicitResetId++
      }
      this.huyaIdentityUid = null
      this.clearHuyaRoomNotice()
    }
    if (typeof state.accountEpoch === 'number' && Number.isSafeInteger(state.accountEpoch) && state.accountEpoch >= 1) {
      this.advanceHuyaAccountEpoch(state.accountEpoch)
    }
    this.syncHuyaCooldown(state.nextAllowedAt)
  }

  private pruneHuyaEchoStates(): void {
    const now = this.now()
    for (const [key, entry] of this.huyaEchoStates) {
      if (now >= entry.observedAt && now - entry.observedAt < HUYA_ECHO_TTL_MS) break
      this.huyaEchoStates.delete(key)
      this.localIdToHuyaEchoKey.delete(entry.localDanmakuId)
    }
  }

  private finalizeHuyaOptimisticSend(localId: string): void {
    const pending = this.pendingHuyaSends.get(localId)
    if (!pending) return
    if (pending.timer !== null) clearTimeout(pending.timer)
    this.pendingHuyaSends.delete(localId)
    const finalizedKey = pending.echoKey ? `huya:${pending.room}:${pending.accountEpoch}:${pending.echoKey}` : undefined
    this.finalizeOptimisticAsPermanent(localId, finalizedKey, pending.room)
  }

  private schedulePendingHuyaExpiry(pending: PendingHuyaSend): void {
    if (pending.timer !== null) clearTimeout(pending.timer)
    const delay = Math.max(0, pending.expiresAt - this.now())
    pending.timer = setTimeout(() => {
      pending.timer = null
      if (this.pendingHuyaSends.get(pending.localId) !== pending) return
      if (pending.status === 'accepted') this.finalizeHuyaOptimisticSend(pending.localId)
      else this.retractHuyaOptimisticSend(pending.localId)
    }, delay)
  }

  beginHuyaOptimisticSend(
    input: { room: string; text: string; user?: string; accountEpoch: number; color?: number },
    options: { disablePendingTtl?: boolean } = {},
  ): string | null {
    if (!input.room.startsWith('huya:') || this.danmakuState.room !== input.room) return null
    if (!Number.isSafeInteger(input.accountEpoch) || input.accountEpoch < 1) return null
    if (this.huyaAccountEpochValue !== null && input.accountEpoch !== this.huyaAccountEpochValue) return null
    if (this.huyaAccountEpochValue === null) this.advanceHuyaAccountEpoch(input.accountEpoch)
    const text = input.text.trim()
    if (!text) return null

    while (this.pendingHuyaSends.size >= HUYA_OPTIMISTIC_MAX) {
      const oldest = this.pendingHuyaSends.values().next().value
      if (!oldest) break
      if (oldest.status === 'accepted') this.finalizeHuyaOptimisticSend(oldest.localId)
      else this.retractHuyaOptimisticSend(oldest.localId)
    }

    const now = this.now()
    const localId = `d${++this.noticeSeq}`
    const snapshot = this.engine.snapshot('commentary')
    const message: DanmakuMessage = {
      id: localId,
      text,
      user: input.user?.trim() || '当前虎牙账号',
      color: input.color !== undefined ? danmakuColorHex('huya', input.color) : colorForIndex(0),
      platform: 'huya',
      selfSent: true,
      optimistic: true,
      optimisticHuya: true,
      scheduleTime: snapshot?.currentTime ?? this.timeline.playhead,
      room: input.room,
      receivedAt: now,
    }
    const pending: PendingHuyaSend = {
      localId,
      room: input.room,
      accountEpoch: input.accountEpoch,
      status: 'pending',
      echoKey: null,
      createdAt: now,
      expiresAt: now + HUYA_OPTIMISTIC_TTL_MS,
      overlaySpawned: false,
      timer: null,
    }
    this.pendingHuyaSends.set(localId, pending)
    if (!options.disablePendingTtl) this.schedulePendingHuyaExpiry(pending)

    // Temporary optimistic items are kept outside CHAT_HISTORY_LIMIT and NOT counted in chatTotal.
    this.chatLog = this.chatLog.concat(message)
    this.pendingImmediateOverlay.push(message)
    for (const listener of this.chatListeners) listener()
    return localId
  }

  retractHuyaOptimisticSend(localId: string, options: { keepOverlay?: boolean } = {}): void {
    const pending = this.pendingHuyaSends.get(localId)
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingHuyaSends.delete(localId)
    }
    this.retractOptimisticLocalId(localId, options)
  }

  /** Remove and return a queued immediate optimistic overlay message when DanmakuStage launches it synchronously. */
  consumeImmediateOverlay(messageId: string): DanmakuMessage | null {
    const index = this.pendingImmediateOverlay.findIndex(item => item.id === messageId)
    if (index < 0) return null
    const [item] = this.pendingImmediateOverlay.splice(index, 1)
    return item ?? null
  }

  /** Reported by DanmakuStage ONLY for items that ScrollingLayer.spawn actually placed into a lane. */
  markOverlaySpawned(messageId: string): void {
    const huyaPending = this.pendingHuyaSends.get(messageId)
    if (huyaPending) huyaPending.overlaySpawned = true
    const douyuPending = this.pendingDouyuSends.get(messageId)
    if (douyuPending) douyuPending.overlaySpawned = true
    const bilibiliPending = this.pendingBilibiliSends.get(messageId)
    if (bilibiliPending) bilibiliPending.overlaySpawned = true
    const douyinPending = this.pendingDouyinSends.get(messageId)
    if (douyinPending) douyinPending.overlaySpawned = true
    this.rememberBoundedSet(this.spawnedRealHuyaIds, messageId, HUYA_DELIVERY_MAP_MAX)
    const compositeKey = this.localIdToHuyaEchoKey.get(messageId)
    if (compositeKey) {
      const echo = this.huyaEchoStates.get(compositeKey)
      if (echo && echo.localDanmakuId === messageId) echo.overlaySpawned = true
    }
  }

  markHuyaOverlaySpawned(messageId: string): void {
    this.markOverlaySpawned(messageId)
  }

  private commitMatchedHuyaPending(
    pending: PendingHuyaSend,
    finalMessage: DanmakuMessage,
    overlayOut?: DanmakuMessage[],
  ): void {
    if (pending.timer !== null) clearTimeout(pending.timer)
    this.pendingHuyaSends.delete(pending.localId)
    const pendingIdx = this.pendingImmediateOverlay.findIndex(item => item.id === pending.localId)
    if (pendingIdx >= 0) this.pendingImmediateOverlay.splice(pendingIdx, 1)
    if (overlayOut) {
      const queuedIdx = overlayOut.findIndex(item => item.id === pending.localId)
      if (queuedIdx >= 0) overlayOut.splice(queuedIdx, 1)
    }
    const cleanFinal: DanmakuMessage = { ...finalMessage, selfSent: true }
    delete cleanFinal.optimistic
    delete cleanFinal.optimisticHuya
    const tempIndex = this.chatLog.findIndex(item => item.id === pending.localId)
    if (tempIndex >= 0) {
      const copy = this.chatLog.slice()
      copy[tempIndex] = cleanFinal
      this.chatLog = this.trimChatLog(copy)
    } else {
      this.chatLog = this.trimChatLog(this.chatLog.concat(cleanFinal))
    }
    this.chatTotal += 1
    if (pending.echoKey) {
      this.rememberFinalizedEchoKey(`huya:${pending.room}:${pending.accountEpoch}:${pending.echoKey}`, cleanFinal.id, pending.room)
    }
    if (pending.overlaySpawned) {
      this.emitHuyaOverlayEvent({ kind: 'upgrade', id: pending.localId, message: cleanFinal })
    } else {
      (overlayOut ?? this.pendingImmediateOverlay).push(cleanFinal)
    }
  }

  private settlePendingAgainstCommittedReal(
    pending: PendingHuyaSend,
    echo: HuyaEchoRecord,
    options: { upgradeReal?: boolean } = {},
  ): void {
    if (!echo.chatMessageId || !echo.chatMessage) return
    const wasSelf = Boolean(echo.chatMessage.selfSent)
    const realMessage = wasSelf ? echo.chatMessage : { ...echo.chatMessage, selfSent: true }
    echo.chatMessage = realMessage
    if (echo.overlaySpawned) {
      // Real bullet already entered a lane: retract temp item and upgrade the flying real bullet if it lacked selfSent.
      if (options.upgradeReal ?? !wasSelf) {
        this.emitHuyaOverlayEvent({ kind: 'upgrade', id: realMessage.id, message: realMessage })
      }
      this.retractHuyaOptimisticSend(pending.localId)
      return
    }
    const queuedRealIdx = this.pendingImmediateOverlay.findIndex(item => item.id === realMessage.id)
    if (queuedRealIdx >= 0) {
      if (pending.overlaySpawned) {
        // Optimistic bullet is already flying; drop duplicate queued real bullet and upgrade the flying node in-place.
        this.pendingImmediateOverlay.splice(queuedRealIdx, 1)
        this.retractHuyaOptimisticSend(pending.localId, { keepOverlay: true })
        this.emitHuyaOverlayEvent({ kind: 'upgrade', id: pending.localId, message: realMessage })
      } else {
        // Neither bullet has spawned yet; retract temp item and let the queued real bullet spawn once.
        this.retractHuyaOptimisticSend(pending.localId)
      }
      return
    }
    // Real row is in chatLog, but real bullet did NOT enter a lane (e.g. full lanes):
    // keep the real chat row, remove temp from chatLog, and upgrade any still-flying temp overlay in-place.
    this.retractHuyaOptimisticSend(pending.localId, { keepOverlay: true })
    this.emitHuyaOverlayEvent({ kind: 'upgrade', id: pending.localId, message: realMessage })
  }

  confirmHuyaOptimisticSend(input: { localId: string; accountEpoch: number; echoKey?: string; nickname?: string }): void {
    const pending = this.pendingHuyaSends.get(input.localId)
    if (!pending) return
    if (pending.room !== this.danmakuState.room
      || pending.accountEpoch !== input.accountEpoch
      || (this.huyaAccountEpochValue !== null && input.accountEpoch !== this.huyaAccountEpochValue)) {
      this.retractHuyaOptimisticSend(input.localId)
      return
    }
    if (!input.echoKey) {
      // Without a proven opaque echoKey, retract temp item and let the real server message follow the normal path.
      this.retractHuyaOptimisticSend(input.localId)
      return
    }

    if (input.nickname) {
      const cleanUser = input.nickname.trim()
      if (cleanUser) {
        let updatedChat = false
        let upgradedMsg: DanmakuMessage | null = null
        this.chatLog = this.chatLog.map(item => {
          if (item.id !== pending.localId || item.user === cleanUser) return item
          updatedChat = true
          upgradedMsg = { ...item, user: cleanUser }
          return upgradedMsg
        })
        for (let i = 0; i < this.pendingImmediateOverlay.length; i++) {
          const item = this.pendingImmediateOverlay[i]!
          if (item.id === pending.localId && item.user !== cleanUser) {
            this.pendingImmediateOverlay[i] = { ...item, user: cleanUser }
          }
        }
        if (updatedChat) {
          for (const listener of this.chatListeners) listener()
          if (upgradedMsg) this.emitHuyaOverlayEvent({ kind: 'upgrade', id: pending.localId, message: upgradedMsg })
        }
      }
    }

    pending.status = 'accepted'
    pending.echoKey = input.echoKey
    pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
    this.schedulePendingHuyaExpiry(pending)

    this.pruneHuyaEchoStates()
    const compositeKey = `${pending.room}:${pending.accountEpoch}:${input.echoKey}`
    const echo = this.huyaEchoStates.get(compositeKey)
    if (echo && echo.chatMessageId !== null && echo.chatMessage !== null) {
      this.settlePendingAgainstCommittedReal(pending, echo)
    } else if (echo && !echo.settled) {
      // Real echo already arrived on WS and is still parked on the delayed timeline: consume it immediately.
      const taken = this.timeline.takePending(item => item.id === echo.localDanmakuId)
      if (taken.length > 0) {
        const settledMessage: DanmakuMessage = { ...taken[0]!, selfSent: true }
        echo.settled = true
        echo.chatMessageId = settledMessage.id
        echo.chatMessage = settledMessage
        this.commitMatchedHuyaPending(pending, settledMessage)
        for (const listener of this.chatListeners) listener()
      }
    }
  }

  async submitHuyaSend(input: SubmitHuyaSendInput): Promise<boolean> {
    const token = this.beginInFlightSend('huya')
    if (token === null) return false
    const roomGeneration = this.danmakuGeneration
    const accountSessionId = this.huyaAccountSessionId
    const explicitResetId = this.huyaExplicitResetId
    const optimisticId = this.beginHuyaOptimisticSend(
      { room: input.room, text: input.text, user: input.nickname, accountEpoch: input.expectedEpoch, color: input.color },
      { disablePendingTtl: true },
    )
    if (optimisticId) input.onOptimisticCreated?.(optimisticId)
    const sameRoom = () =>
      !this.disposed
      && this.danmakuState.room === input.room
      && this.danmakuGeneration === roomGeneration
    const stillSameContext = () =>
      sameRoom()
      && this.huyaAccountSessionId === accountSessionId
      && (this.huyaAccountEpochValue === null || this.huyaAccountEpochValue === input.expectedEpoch)
    try {
      const result = await apiClient.sendHuyaMessage({
        room: input.room,
        expectedUid: input.expectedUid,
        expectedEpoch: input.expectedEpoch,
        text: input.text,
        ...(input.color !== undefined && input.color !== HUYA_DEFAULT_COLOR ? { color: input.color } : {}),
      })
      const value: HuyaMessageOutcome & { detail?: ErrorDetails } = result.ok
        ? result.value
        : {
            status: 'waiting-user',
            message: result.message,
            nextAllowedAt: null,
            accountEpoch: input.expectedEpoch,
            detail: errorDetails(result),
          }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      this.syncHuyaCooldown(value.nextAllowedAt)
      // Only allow this send's own server-certified auth revocation (verify-cookie-failed, anonymous
      // checkLogin, or send receipt login rejection) to surface its warning and restore draft after
      // main pushes huya-account (epoch + 1). External re-login/logout/invalidation races never carry these diagnostics.
      const sendAuthRevocation = value.diagnostic?.reason === 'verify-cookie-failed'
        || value.diagnostic?.reason === 'identity-anonymous'
        || value.diagnostic?.reason === 'send-auth-rejected'
      const revokedByThisSend = sendAuthRevocation
        && value.status === 'waiting-user'
        && sameRoom()
        && this.huyaExplicitResetId === explicitResetId
        && typeof value.accountEpoch === 'number'
        && value.accountEpoch > input.expectedEpoch
        && (this.huyaAccountEpochValue === null || this.huyaAccountEpochValue === value.accountEpoch)
      if (!stillSameContext() && !revokedByThisSend) {
        input.onBeforeRetract?.({ status: 'cancelled', message: '' })
        if (optimisticId) this.retractHuyaOptimisticSend(optimisticId)
        return false
      }
      if (value.status === 'accepted') {
        if (optimisticId) {
          this.confirmHuyaOptimisticSend({
            localId: optimisticId,
            accountEpoch: value.accountEpoch ?? input.expectedEpoch,
            echoKey: value.echoKey,
            nickname: value.nickname,
          })
        }
        if (value.nickname) input.onNickname?.(value.nickname)
        this.setHuyaRoomNotice(input.room, null)
        input.onAccepted?.()
        return true
      } else {
        const failStatus = value.status === 'failed' ? 'failed' : 'waiting-user'
        const message = value.message || UNCERTAIN_SEND_MESSAGE
        input.onBeforeRetract?.({ status: failStatus, message })
        if (optimisticId) this.retractHuyaOptimisticSend(optimisticId)
        this.notice('warn', message, value.detail ?? value.diagnostic)
        input.onRejected?.()
        input.onRefreshAccount?.()
        return false
      }
    } catch (caught) {
      const same = stillSameContext()
      input.onBeforeRetract?.({ status: same ? 'waiting-user' : 'cancelled', message: same ? UNCERTAIN_SEND_MESSAGE : '' })
      if (optimisticId) this.retractHuyaOptimisticSend(optimisticId)
      if (same) {
        this.notice('warn', UNCERTAIN_SEND_MESSAGE, errorDetails(caught))
        input.onRejected?.()
      }
      return false
    } finally {
      this.endInFlightSend('huya', token)
    }
  }

  private registerHuyaEchoObservation(room: string, accountEpoch: number, echoKey: string, localDanmakuId: string): HuyaEchoRecord {
    this.pruneHuyaEchoStates()
    const key = `${room}:${accountEpoch}:${echoKey}`
    const existing = this.huyaEchoStates.get(key)
    if (existing) return existing
    while (this.huyaEchoStates.size >= HUYA_ECHO_MAX) {
      const oldestKey = this.huyaEchoStates.keys().next().value
      if (!oldestKey) break
      const oldest = this.huyaEchoStates.get(oldestKey)
      this.huyaEchoStates.delete(oldestKey)
      if (oldest) this.localIdToHuyaEchoKey.delete(oldest.localDanmakuId)
    }
    const record: HuyaEchoRecord = {
      key,
      room,
      accountEpoch,
      echoKey,
      localDanmakuId,
      chatMessageId: null,
      chatMessage: null,
      overlaySpawned: this.spawnedRealHuyaIds.has(localDanmakuId),
      settled: false,
      observedAt: this.now(),
    }
    this.huyaEchoStates.set(key, record)
    this.localIdToHuyaEchoKey.set(localDanmakuId, key)
    return record
  }

  private rememberDroppedCandidate<K>(map: Map<K, DroppedSelfCandidate>, key: K, candidate: DroppedSelfCandidate): void {
    const now = this.now()
    for (const [existingKey, existing] of map) {
      if (now >= existing.at && now - existing.at < SELF_CANDIDATE_TTL_MS) break
      map.delete(existingKey)
    }
    if (map.has(key)) map.delete(key)
    while (map.size >= SELF_CANDIDATE_MAX) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined) break
      map.delete(oldestKey)
    }
    map.set(key, candidate)
  }

  private ingestHuyaEchoMeta(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const payload = data as { room?: unknown; huyaDeliveryToken?: unknown; huyaAccountEpoch?: unknown; huyaEchoKey?: unknown }
    const activeRoom = this.danmakuState.room
    if (!activeRoom?.startsWith('huya:') || payload.room !== activeRoom) return
    const token = payload.huyaDeliveryToken
    const epoch = payload.huyaAccountEpoch
    const echoKey = payload.huyaEchoKey
    if (typeof token !== 'number' || !Number.isSafeInteger(token) || token < 1) return
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return
    if (typeof echoKey !== 'string' || !echoKey || echoKey.length > 64) return
    if (this.huyaAccountEpochValue !== null && epoch !== this.huyaAccountEpochValue) return

    const finalizedHuyaKey = `huya:${activeRoom}:${epoch}:${echoKey}`
    const dropped = this.droppedHuyaCandidates.get(token)
    if (dropped) {
      this.droppedHuyaCandidates.delete(token)
      const now = this.now()
      const fresh = now >= dropped.at && now - dropped.at < SELF_CANDIDATE_TTL_MS
      if (fresh && dropped.room === activeRoom && dropped.roomGeneration === this.danmakuGeneration && dropped.accountEpoch === epoch) {
        const recovered: DanmakuMessage = { ...dropped.message, selfSent: true }
        if (this.upgradeFinalizedEchoRow(finalizedHuyaKey, activeRoom, recovered)) return
        const echo = this.registerHuyaEchoObservation(activeRoom, epoch, echoKey, recovered.id)
        if (echo.settled || echo.localDanmakuId !== recovered.id) return
        if (dropped.stage === 'pre-timeline') {
          if (this.huyaDeliveryToLocal.size >= HUYA_DELIVERY_MAP_MAX) {
            const oldestToken = this.huyaDeliveryToLocal.keys().next().value
            if (oldestToken !== undefined) {
              const evicted = this.huyaDeliveryToLocal.get(oldestToken)
              this.huyaDeliveryToLocal.delete(oldestToken)
              if (evicted) this.localIdToHuyaDeliveryToken.delete(evicted.localId)
            }
          }
          this.huyaDeliveryToLocal.set(token, { localId: recovered.id, accountEpoch: epoch })
          this.localIdToHuyaDeliveryToken.set(recovered.id, { token, accountEpoch: epoch })
          this.timeline.push(recovered)
          return
        }
        echo.chatMessageId = recovered.id
        echo.chatMessage = recovered
        echo.settled = true
        let matchedPending: PendingHuyaSend | null = null
        for (const pending of this.pendingHuyaSends.values()) {
          if (pending.status === 'accepted'
            && pending.room === activeRoom
            && pending.accountEpoch === epoch
            && pending.echoKey === echoKey) {
            matchedPending = pending
            break
          }
        }
        if (matchedPending) {
          this.commitMatchedHuyaPending(matchedPending, recovered)
          for (const listener of this.chatListeners) listener()
        } else {
          this.recordChat([recovered])
          this.pendingImmediateOverlay.push(recovered)
        }
        return
      }
    }

    const mapped = this.huyaDeliveryToLocal.get(token)
    if (!mapped || mapped.accountEpoch !== epoch) return

    this.pruneFinalizedEchoKeys()
    if (this.finalizedEchoKeys.has(finalizedHuyaKey)) {
      const taken = this.timeline.takePending(item => item.id === mapped.localId)
      if (taken.length > 0) {
        this.upgradeFinalizedEchoRow(finalizedHuyaKey, activeRoom, { ...taken[0]!, selfSent: true })
        return
      }
    }

    const echo = this.registerHuyaEchoObservation(activeRoom, epoch, echoKey, mapped.localId)
    if (echo.localDanmakuId !== mapped.localId) return
    if (this.spawnedRealHuyaIds.has(mapped.localId)) echo.overlaySpawned = true

    // If still parked on the timeline, mark selfSent before drainDanmaku releases it.
    this.timeline.updatePending(
      item => item.id === mapped.localId,
      item => (item.selfSent ? item : { ...item, selfSent: true }),
    )

    const existingIndex = this.chatLog.findIndex(item => item.id === mapped.localId && !isOptimisticMessage(item))
    if (existingIndex >= 0) {
      const existingRow = this.chatLog[existingIndex]!
      const upgradedRow = existingRow.selfSent ? existingRow : { ...existingRow, selfSent: true }
      if (!existingRow.selfSent) {
        const copy = this.chatLog.slice()
        copy[existingIndex] = upgradedRow
        this.chatLog = copy
        for (const listener of this.chatListeners) listener()
      }
      echo.chatMessageId = upgradedRow.id
      echo.chatMessage = upgradedRow
      echo.settled = true
      let matched = false
      for (const pending of this.pendingHuyaSends.values()) {
        if (pending.status === 'accepted'
          && pending.room === activeRoom
          && pending.accountEpoch === epoch
          && pending.echoKey === echoKey) {
          this.settlePendingAgainstCommittedReal(pending, echo, { upgradeReal: !existingRow.selfSent })
          matched = true
          break
        }
      }
      if (!matched && echo.overlaySpawned && !existingRow.selfSent) {
        this.emitHuyaOverlayEvent({ kind: 'upgrade', id: upgradedRow.id, message: upgradedRow })
      }
    }
  }

  setDouyuSelfAccount(room: string | null, uid: string | null, accountId?: string | null): void {
    const validRoom = typeof room === 'string' && /^[1-9]\d{0,11}$/.test(room) ? room : null
    const validUid = typeof uid === 'string' && /^[1-9]\d{0,19}$/.test(uid) ? uid : null
    const validAccountId = typeof accountId === 'string' && accountId.length > 0 ? accountId : null
    const accountSwitched = validRoom !== null && (
      (validAccountId !== null && this.douyuActiveAccountId !== null && validAccountId !== this.douyuActiveAccountId)
      || (validUid !== null && this.douyuActiveUid !== null && validUid !== this.douyuActiveUid)
    )
    if (accountSwitched) {
      this.invalidateDouyuAccountSession()
    }
    if (!validRoom) {
      this.douyuActiveAccountId = null
      this.douyuActiveUid = null
    } else {
      if (validAccountId !== null) this.douyuActiveAccountId = validAccountId
      if (validUid !== null) this.douyuActiveUid = validUid
    }
    this.selfDouyuIdentity = validRoom && validUid ? { room: validRoom, uid: validUid } : null
  }

  private pruneObservedDouyuDeliveries(): void {
    const now = this.now()
    for (const [id, entry] of this.observedDouyuDeliveries) {
      if (now - entry.storedAt < DOUYU_OBSERVED_TTL_MS) break
      this.observedDouyuDeliveries.delete(id)
    }
    for (const [key, entry] of this.douyuMessageIdToDelivery) {
      if (now - entry.observedAt < DOUYU_OBSERVED_TTL_MS) break
      this.douyuMessageIdToDelivery.delete(key)
    }
  }

  private ingestDouyuCooldown(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const payload = data as { accountId?: unknown; room?: unknown; nextAllowedAt?: unknown }
    if (typeof payload.accountId !== 'string' || typeof payload.room !== 'string') return
    if (typeof payload.nextAllowedAt !== 'number' && payload.nextAllowedAt !== null) return
    this.syncDouyuCooldown(payload.accountId, payload.room, payload.nextAllowedAt)
  }

  private ingestDouyuDelivery(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const evidence = data as Partial<DeliveryEvidence>
    if (typeof evidence.id !== 'string' || !evidence.id
      || typeof evidence.accountId !== 'string' || !evidence.accountId
      || typeof evidence.room !== 'string' || !evidence.room
      || evidence.roomEcho !== 'observed') return
    const cleanEvidence: DeliveryEvidence = {
      id: evidence.id,
      accountId: evidence.accountId,
      room: evidence.room,
      sentAt: typeof evidence.sentAt === 'number' ? evidence.sentAt : this.now(),
      deadlineAt: typeof evidence.deadlineAt === 'number' ? evidence.deadlineAt : this.now() + HUYA_OPTIMISTIC_TTL_MS,
      gateway: evidence.gateway ?? 'unknown',
      roomEcho: 'observed',
      observedAt: typeof evidence.observedAt === 'number' ? evidence.observedAt : this.now(),
      messageId: typeof evidence.messageId === 'string' && evidence.messageId ? evidence.messageId : null,
    }
    this.pruneObservedDouyuDeliveries()
    while (this.observedDouyuDeliveries.size >= DOUYU_OBSERVED_MAX) {
      const oldest = this.observedDouyuDeliveries.keys().next().value
      if (oldest === undefined) break
      this.observedDouyuDeliveries.delete(oldest)
    }
    this.observedDouyuDeliveries.set(cleanEvidence.id, { evidence: cleanEvidence, storedAt: this.now() })
    if (cleanEvidence.messageId) {
      const msgKey = `${cleanEvidence.room}:${cleanEvidence.messageId}`
      while (this.douyuMessageIdToDelivery.size >= DOUYU_OBSERVED_MAX) {
        const oldest = this.douyuMessageIdToDelivery.keys().next().value
        if (oldest === undefined) break
        this.douyuMessageIdToDelivery.delete(oldest)
      }
      this.douyuMessageIdToDelivery.set(msgKey, {
        deliveryId: cleanEvidence.id,
        accountId: cleanEvidence.accountId,
        room: cleanEvidence.room,
        observedAt: this.now(),
      })
    }

    for (const pending of [...this.pendingDouyuSends.values()]) {
      if (!pending.settled && pending.deliveryId === cleanEvidence.id
        && pending.room === cleanEvidence.room && pending.accountId === cleanEvidence.accountId) {
        this.confirmDouyuObserved(pending, cleanEvidence)
        return
      }
    }

    this.pruneFinalizedEchoKeys()
    const finalized = this.finalizedDouyuDeliveries.get(cleanEvidence.id)
    if (finalized && finalized.room === cleanEvidence.room && finalized.accountId === cleanEvidence.accountId
      && finalized.roomGeneration === this.danmakuGeneration && cleanEvidence.messageId) {
      const finalKey = `douyu:${cleanEvidence.room}:${cleanEvidence.messageId}`
      this.rememberFinalizedEchoKey(finalKey, finalized.localId, cleanEvidence.room, finalized.roomGeneration)
      const taken = this.timeline.takePending(item =>
        (item.platform === undefined || item.platform === 'douyu')
        && item.room === cleanEvidence.room
        && item.douyuMessageId === cleanEvidence.messageId)
      if (taken.length > 0) {
        this.upgradeFinalizedEchoRow(finalKey, cleanEvidence.room, taken[0]!)
      }
    }
  }

  private releaseHeldDouyuEcho(key: string): void {
    const held = this.heldDouyuEchoes.get(key)
    if (!held) return
    clearTimeout(held.timer)
    this.heldDouyuEchoes.delete(key)
    if (this.disposed || this.danmakuState.room !== held.room || this.danmakuGeneration !== held.roomGeneration) return
    this.timeline.push(held.message)
  }

  private releaseAllHeldDouyuEchoes(accountId?: string): void {
    for (const [key, held] of [...this.heldDouyuEchoes.entries()]) {
      if (accountId !== undefined && held.accountId !== accountId) continue
      this.releaseHeldDouyuEcho(key)
    }
  }

  private clearPendingDouyuTimers(pending: PendingDouyuSend): void {
    if (pending.timer !== null) { clearTimeout(pending.timer); pending.timer = null }
    if (pending.pollTimer !== null) { clearTimeout(pending.pollTimer); pending.pollTimer = null }
  }

  private schedulePendingDouyuFinalization(pending: PendingDouyuSend): void {
    this.clearPendingDouyuTimers(pending)
    const delay = Math.max(0, pending.expiresAt - this.now())
    pending.timer = setTimeout(() => {
      pending.timer = null
      if (this.pendingDouyuSends.get(pending.localId) !== pending || pending.settled) return
      this.finalizeDouyuOptimisticSend(pending.localId)
    }, delay)
  }

  private finalizeDouyuOptimisticSend(localId: string): void {
    const pending = this.pendingDouyuSends.get(localId)
    if (!pending) return
    pending.settled = true
    this.clearPendingDouyuTimers(pending)
    this.pendingDouyuSends.delete(localId)
    const finalizedKey = pending.messageId ? `douyu:${pending.room}:${pending.messageId}` : undefined
    this.finalizeOptimisticAsPermanent(localId, finalizedKey, pending.room)
    if (pending.deliveryId && !pending.messageId) {
      this.rememberFinalizedDouyuDelivery(pending.deliveryId, {
        localId,
        room: pending.room,
        accountId: pending.accountId,
        roomGeneration: pending.roomGeneration,
        at: this.now(),
      })
    }
  }

  retractDouyuOptimisticSend(localId: string, options: { keepOverlay?: boolean } = {}): void {
    const pending = this.pendingDouyuSends.get(localId)
    if (pending) {
      pending.settled = true
      this.clearPendingDouyuTimers(pending)
      this.pendingDouyuSends.delete(localId)
    }
    this.retractOptimisticLocalId(localId, options)
  }

  private failPendingDouyuSend(
    pending: PendingDouyuSend,
    message: string,
    detail?: ErrorDetails,
    kind: 'failed' | 'waiting-user' = 'failed',
  ): void {
    if (pending.settled) return
    const sameContext = !this.disposed
      && this.danmakuState.room === pending.room
      && this.danmakuGeneration === pending.roomGeneration
      && this.douyuAccountSessionId === pending.accountSessionId
    const displayMessage = message || UNCERTAIN_SEND_MESSAGE
    pending.onBeforeRetract?.({ status: sameContext ? kind : 'cancelled', message: sameContext ? displayMessage : '' })
    this.retractDouyuOptimisticSend(pending.localId)
    const hasOtherDispatching = [...this.pendingDouyuSends.values()].some(
      other => other.state === 'dispatching' && other.room === pending.room && other.accountId === pending.accountId,
    )
    if (!hasOtherDispatching) this.releaseAllHeldDouyuEchoes(pending.accountId)
    if (sameContext) {
      this.notice('warn', displayMessage, detail)
      pending.onRejected?.()
    }
  }

  private reconcileDouyuMessageId(pending: PendingDouyuSend, messageId: string): boolean {
    if (pending.settled || this.pendingDouyuSends.get(pending.localId) !== pending) return false
    const key = `${pending.room}:${messageId}`
    const finalizedKey = `douyu:${pending.room}:${messageId}`
    const held = this.heldDouyuEchoes.get(key)
    if (held) {
      clearTimeout(held.timer)
      this.heldDouyuEchoes.delete(key)
      pending.settled = true
      this.clearPendingDouyuTimers(pending)
      this.pendingDouyuSends.delete(pending.localId)
      this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, held.message, finalizedKey, pending.room)
      return true
    }
    const taken = this.timeline.takePending(item =>
      (item.platform === undefined || item.platform === 'douyu')
      && item.room === pending.room
      && item.douyuMessageId === messageId)
    if (taken.length > 0) {
      pending.settled = true
      this.clearPendingDouyuTimers(pending)
      this.pendingDouyuSends.delete(pending.localId)
      this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, taken[0]!, finalizedKey, pending.room)
      return true
    }
    const existingIndex = this.chatLog.findIndex(item =>
      !isOptimisticMessage(item)
      && (item.platform === undefined || item.platform === 'douyu')
      && item.room === pending.room
      && item.douyuMessageId === messageId)
    if (existingIndex >= 0) {
      pending.settled = true
      this.clearPendingDouyuTimers(pending)
      this.pendingDouyuSends.delete(pending.localId)
      this.settleOptimisticAgainstCommittedReal(pending.localId, pending.overlaySpawned, existingIndex, finalizedKey, pending.room)
      return true
    }
    return false
  }

  private confirmDouyuObserved(pending: PendingDouyuSend, evidence: DeliveryEvidence): void {
    if (pending.settled || this.pendingDouyuSends.get(pending.localId) !== pending) return
    pending.state = 'accepted'
    if (pending.pollTimer !== null) { clearTimeout(pending.pollTimer); pending.pollTimer = null }
    pending.onUncertainResolved?.()
    if (evidence.messageId) {
      pending.messageId = evidence.messageId
      if (this.reconcileDouyuMessageId(pending, evidence.messageId)) return
      pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
      this.schedulePendingDouyuFinalization(pending)
      return
    }
    this.finalizeDouyuOptimisticSend(pending.localId)
  }

  private watchDouyuPendingDelivery(pending: PendingDouyuSend): void {
    if (!pending.deliveryId || pending.settled) return
    const deliveryId = pending.deliveryId
    const isStillActive = () =>
      !this.disposed
      && !pending.settled
      && pending.state === 'awaiting-echo'
      && this.pendingDouyuSends.get(pending.localId) === pending
      && this.danmakuState.room === pending.room
      && this.danmakuGeneration === pending.roomGeneration
      && this.douyuAccountSessionId === pending.accountSessionId

    const readOnce = async (): Promise<DeliveryEvidence | null> => {
      try {
        const result = await apiClient.feature('getDouyuDelivery', { accountId: pending.accountId, id: deliveryId })
        if (!result.ok || !result.value) return null
        const ev = result.value
        if (ev.id !== deliveryId || ev.accountId !== pending.accountId || ev.room !== pending.room) return null
        return ev
      } catch {
        return null
      }
    }

    const handleEvidence = (evidence: DeliveryEvidence | null, isFinal: boolean): boolean => {
      if (!isStillActive()) return true
      if (evidence) {
        if (roomEchoConfirmsSend(evidence)) {
          this.confirmDouyuObserved(pending, evidence)
          return true
        }
        if (evidence.gateway === 'rejected') {
          this.failPendingDouyuSend(pending, pending.failureMessage, pending.failureDetail ?? errorDetails(evidence), 'failed')
          return true
        }
        if (evidence.gateway === 'accepted') {
          pending.state = 'accepted'
          if (pending.pollTimer !== null) { clearTimeout(pending.pollTimer); pending.pollTimer = null }
          pending.onUncertainResolved?.()
          pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
          this.schedulePendingDouyuFinalization(pending)
          return true
        }
        if (evidence.roomEcho === 'not-observed') {
          this.failPendingDouyuSend(pending, pending.failureMessage, pending.failureDetail ?? errorDetails(evidence), 'waiting-user')
          return true
        }
        if (typeof evidence.deadlineAt === 'number' && Number.isFinite(evidence.deadlineAt) && evidence.deadlineAt > this.now()) {
          pending.expiresAt = evidence.deadlineAt
        }
      }
      if (isFinal) {
        this.failPendingDouyuSend(pending, pending.failureMessage, pending.failureDetail ?? (evidence ? errorDetails(evidence) : undefined), 'waiting-user')
        return true
      }
      return false
    }

    const armDeadline = (): void => {
      if (!isStillActive()) return
      if (pending.timer !== null) clearTimeout(pending.timer)
      const delay = Math.max(0, pending.expiresAt - this.now())
      pending.timer = setTimeout(() => {
        pending.timer = null
        if (pending.pollTimer !== null) { clearTimeout(pending.pollTimer); pending.pollTimer = null }
        void readOnce().then(ev => { handleEvidence(ev, true) })
      }, delay)
    }

    const schedulePoll = (): void => {
      if (!isStillActive()) return
      if (pending.pollTimer !== null) clearTimeout(pending.pollTimer)
      const remaining = pending.expiresAt - this.now()
      if (remaining <= 200) return
      pending.pollTimer = setTimeout(() => {
        pending.pollTimer = null
        if (!isStillActive()) return
        void readOnce().then(ev => {
          if (!handleEvidence(ev, false)) {
            armDeadline()
            schedulePoll()
          }
        })
      }, Math.min(DOUYU_DELIVERY_POLL_MS, remaining))
    }

    armDeadline()
    void readOnce().then(ev => {
      if (!handleEvidence(ev, false)) {
        armDeadline()
        schedulePoll()
      }
    })
  }

  beginDouyuOptimisticSend(input: {
    accountId: string
    room: string
    text: string
    user?: string
    color?: number
    onRejected?: () => void
    onBeforeRetract?: (reason: { status: 'failed' | 'waiting-user' | 'cancelled'; message: string }) => void
    onUncertainResolved?: () => void
  }): string | null {
    if (!/^[1-9]\d{0,11}$/.test(input.room) || this.danmakuState.room !== input.room) return null
    const text = input.text.trim()
    if (!text) return null
    while (this.pendingDouyuSends.size >= HUYA_OPTIMISTIC_MAX) {
      const oldest = this.pendingDouyuSends.values().next().value
      if (!oldest) break
      if (oldest.state === 'accepted') this.finalizeDouyuOptimisticSend(oldest.localId)
      else this.retractDouyuOptimisticSend(oldest.localId)
    }
    const now = this.now()
    const localId = `d${++this.noticeSeq}`
    const snapshot = this.engine.snapshot('commentary')
    const message: DanmakuMessage = {
      id: localId,
      text,
      user: input.user?.trim() || '当前斗鱼账号',
      color: colorForIndex(input.color ?? 0),
      platform: 'douyu',
      selfSent: true,
      optimistic: true,
      scheduleTime: snapshot?.currentTime ?? this.timeline.playhead,
      room: input.room,
      receivedAt: now,
    }
    const pending: PendingDouyuSend = {
      localId,
      room: input.room,
      roomGeneration: this.danmakuGeneration,
      accountId: input.accountId,
      accountSessionId: this.douyuAccountSessionId,
      state: 'dispatching',
      deliveryId: null,
      messageId: null,
      failureMessage: UNCERTAIN_SEND_MESSAGE,
      createdAt: now,
      expiresAt: now + HUYA_OPTIMISTIC_TTL_MS,
      overlaySpawned: false,
      timer: null,
      pollTimer: null,
      settled: false,
      onRejected: input.onRejected,
      onBeforeRetract: input.onBeforeRetract,
      onUncertainResolved: input.onUncertainResolved,
    }
    this.pendingDouyuSends.set(localId, pending)
    this.chatLog = this.chatLog.concat(message)
    this.pendingImmediateOverlay.push(message)
    for (const listener of this.chatListeners) listener()
    return localId
  }

  async submitDouyuSend(input: SubmitDouyuSendInput): Promise<boolean> {
    const token = this.beginInFlightSend('douyu')
    if (token === null) return false
    const roomGeneration = this.danmakuGeneration
    const accountSessionId = this.douyuAccountSessionId
    const localId = this.beginDouyuOptimisticSend({
      accountId: input.accountId,
      room: input.room,
      text: input.displayText,
      user: input.user,
      color: input.color,
      onRejected: input.onRejected,
      onBeforeRetract: input.onBeforeRetract,
      onUncertainResolved: input.onUncertainResolved,
    })
    if (localId) input.onOptimisticCreated?.(localId)
    const pending = localId ? this.pendingDouyuSends.get(localId) ?? null : null
    const stillSameContext = () =>
      !this.disposed
      && this.danmakuState.room === input.room
      && this.danmakuGeneration === roomGeneration
      && this.douyuAccountSessionId === accountSessionId
    try {
      const response = await apiClient.feature('sendComposedDouyuMessage', {
        accountId: input.accountId,
        room: input.room,
        text: input.rawText,
        color: input.color ?? 0,
        mode: input.mode,
      })
      const value: DouyuMessageOutcome = response.ok
        ? response.value
        : { status: 'failed', message: response.message, nextAllowedAt: null, detail: errorDetails(response) }
      if (!value || !['succeeded', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      this.syncDouyuCooldown(input.accountId, input.room, value.nextAllowedAt)
      if (!stillSameContext()) {
        input.onBeforeRetract?.({ status: 'cancelled', message: '' })
        if (pending && !pending.settled) {
          if (value.status === 'succeeded') this.finalizeDouyuOptimisticSend(pending.localId)
          else this.retractDouyuOptimisticSend(pending.localId)
        }
        return false
      }
      if (value.messageLimit) input.onMessageLimit?.(value.messageLimit.effectiveMaximumUnits)
      if (!pending || pending.settled) {
        if (value.status === 'succeeded') {
          input.onAccepted?.()
          return true
        }
        return false
      }
      pending.deliveryId = value.deliveryId ?? null
      if (value.status === 'succeeded') {
        pending.state = 'accepted'
        input.onAccepted?.()
        if (pending.deliveryId) {
          this.pruneObservedDouyuDeliveries()
          const observed = this.observedDouyuDeliveries.get(pending.deliveryId)?.evidence
          if (observed) {
            this.confirmDouyuObserved(pending, observed)
            return true
          }
          pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
          this.schedulePendingDouyuFinalization(pending)
        } else {
          this.finalizeDouyuOptimisticSend(pending.localId)
        }
        return true
      }
      if (value.status === 'waiting-user' && pending.deliveryId && isAwaitingDouyuRoomEcho(value.detail)) {
        pending.state = 'awaiting-echo'
        pending.failureMessage = value.message || UNCERTAIN_SEND_MESSAGE
        pending.failureDetail = errorDetails(value.detail ?? value)
        // Stay silent while waiting for DeliveryTracker to observe the room echo; surfacing
        // `onUncertain` here flashes "未确认发送结果" on normal Douyu sends whose gateway
        // closes right after dispatch. Terminal non-observation/timeout alerts via `failPendingDouyuSend`.
        this.pruneObservedDouyuDeliveries()
        const observed = this.observedDouyuDeliveries.get(pending.deliveryId)?.evidence
        if (observed) {
          this.confirmDouyuObserved(pending, observed)
          return true
        }
        pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
        this.watchDouyuPendingDelivery(pending)
        return false
      }
      this.failPendingDouyuSend(
        pending,
        value.message || UNCERTAIN_SEND_MESSAGE,
        value.detail ? errorDetails(value.detail) : undefined,
        value.status === 'failed' ? 'failed' : 'waiting-user',
      )
      return false
    } catch (caught) {
      if (pending && !pending.settled) {
        this.failPendingDouyuSend(pending, UNCERTAIN_SEND_MESSAGE, errorDetails(caught), 'waiting-user')
      } else if (stillSameContext()) {
        input.onBeforeRetract?.({ status: 'waiting-user', message: UNCERTAIN_SEND_MESSAGE })
        this.notice('warn', UNCERTAIN_SEND_MESSAGE, errorDetails(caught))
        input.onRejected?.()
      } else {
        input.onBeforeRetract?.({ status: 'cancelled', message: '' })
      }
      return false
    } finally {
      this.endInFlightSend('douyu', token)
    }
  }

  private releaseHeldBilibiliEcho(key: string): void {
    const held = this.heldBilibiliEchoes.get(key)
    if (!held) return
    clearTimeout(held.timer)
    this.heldBilibiliEchoes.delete(key)
    if (this.disposed || this.danmakuState.room !== held.room || this.danmakuGeneration !== held.roomGeneration) return
    this.timeline.push(held.message)
  }

  private releaseHeldBilibiliEchoesFor(localPendingId: string, exceptKey?: string): void {
    for (const [key, held] of [...this.heldBilibiliEchoes.entries()]) {
      if (held.localPendingId !== localPendingId || key === exceptKey) continue
      this.releaseHeldBilibiliEcho(key)
    }
  }

  private schedulePendingBilibiliFinalization(pending: PendingBilibiliSend): void {
    if (pending.timer !== null) clearTimeout(pending.timer)
    const delay = Math.max(0, pending.expiresAt - this.now())
    pending.timer = setTimeout(() => {
      pending.timer = null
      if (this.pendingBilibiliSends.get(pending.localId) !== pending) return
      this.finalizeBilibiliOptimisticSend(pending.localId)
    }, delay)
  }

  private finalizeBilibiliOptimisticSend(localId: string): void {
    const pending = this.pendingBilibiliSends.get(localId)
    if (!pending) return
    if (pending.timer !== null) clearTimeout(pending.timer)
    this.pendingBilibiliSends.delete(localId)
    const finalizedKey = pending.dmid ? `bilibili:${pending.room}:${pending.dmid}` : undefined
    this.finalizeOptimisticAsPermanent(localId, finalizedKey, pending.room)
  }

  retractBilibiliOptimisticSend(localId: string, options: { keepOverlay?: boolean } = {}): void {
    const pending = this.pendingBilibiliSends.get(localId)
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingBilibiliSends.delete(localId)
    }
    this.releaseHeldBilibiliEchoesFor(localId)
    this.retractOptimisticLocalId(localId, options)
  }

  beginBilibiliOptimisticSend(input: {
    room: string
    uid: string
    nickname?: string
    text: string
    color?: number
    emotes?: import('../core/bilibiliMetadata').BilibiliEmote[]
    emoteKind?: 'inline' | 'image'
    isEmote?: boolean
  }): string | null {
    if (!input.room.startsWith('bilibili:') || this.danmakuState.room !== input.room) return null
    const text = input.text.trim()
    if (!text) return null
    while (this.pendingBilibiliSends.size >= HUYA_OPTIMISTIC_MAX) {
      const oldest = this.pendingBilibiliSends.values().next().value
      if (!oldest) break
      if (oldest.state === 'accepted') this.finalizeBilibiliOptimisticSend(oldest.localId)
      else this.retractBilibiliOptimisticSend(oldest.localId)
    }
    const now = this.now()
    const localId = `d${++this.noticeSeq}`
    const snapshot = this.engine.snapshot('commentary')
    const bilibili = copyBilibiliMetadata({
      bilibiliUid: input.uid,
      ...(input.emotes?.length ? { emotes: input.emotes, bilibiliEmoteKind: input.emoteKind ?? 'inline' } : {}),
    })
    const message: DanmakuMessage = {
      id: localId,
      text,
      user: input.nickname?.trim() || '当前哔哩哔哩账号',
      color: !input.isEmote && input.color !== undefined ? danmakuColorHex('bilibili', input.color) : '#ffffff',
      platform: 'bilibili',
      selfSent: true,
      optimistic: true,
      ...bilibili,
      scheduleTime: snapshot?.currentTime ?? this.timeline.playhead,
      room: input.room,
      receivedAt: now,
    }
    const pending: PendingBilibiliSend = {
      localId,
      room: input.room,
      roomGeneration: this.danmakuGeneration,
      uid: input.uid,
      accountSessionId: this.bilibiliAccountSessionId,
      text,
      isEmote: Boolean(input.isEmote),
      state: 'dispatching',
      dmid: null,
      createdAt: now,
      expiresAt: now + HUYA_OPTIMISTIC_TTL_MS,
      overlaySpawned: false,
      timer: null,
    }
    this.pendingBilibiliSends.set(localId, pending)
    this.chatLog = this.chatLog.concat(message)
    this.pendingImmediateOverlay.push(message)
    for (const listener of this.chatListeners) listener()
    return localId
  }

  confirmBilibiliOptimisticSend(input: { localId: string; messageId?: string }): void {
    const pending = this.pendingBilibiliSends.get(input.localId)
    if (!pending) return
    const dmid = typeof input.messageId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(input.messageId)
      ? input.messageId
      : null
    if (!dmid) {
      this.releaseHeldBilibiliEchoesFor(pending.localId)
      this.finalizeBilibiliOptimisticSend(pending.localId)
      return
    }
    const key = `${pending.room}:${dmid}`
    const finalizedKey = `bilibili:${pending.room}:${dmid}`
    this.rememberBoundedSet(this.echoedBilibiliDmids, key, 128)
    this.releaseHeldBilibiliEchoesFor(pending.localId, key)

    const held = this.heldBilibiliEchoes.get(key)
    if (held) {
      clearTimeout(held.timer)
      this.heldBilibiliEchoes.delete(key)
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingBilibiliSends.delete(pending.localId)
      this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, held.message, finalizedKey, pending.room)
      return
    }
    const taken = this.timeline.takePending(item => item.platform === 'bilibili' && item.room === pending.room && item.bilibiliDmid === dmid)
    if (taken.length > 0) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingBilibiliSends.delete(pending.localId)
      this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, taken[0]!, finalizedKey, pending.room)
      return
    }
    const existingIndex = this.chatLog.findIndex(item =>
      !isOptimisticMessage(item) && item.platform === 'bilibili' && item.room === pending.room && item.bilibiliDmid === dmid)
    if (existingIndex >= 0) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingBilibiliSends.delete(pending.localId)
      this.settleOptimisticAgainstCommittedReal(pending.localId, pending.overlaySpawned, existingIndex, finalizedKey, pending.room)
      return
    }

    pending.state = 'accepted'
    pending.dmid = dmid
    pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
    this.chatLog = this.chatLog.map(item => (item.id === pending.localId ? { ...item, bilibiliDmid: dmid } : item))
    for (let i = 0; i < this.pendingImmediateOverlay.length; i++) {
      if (this.pendingImmediateOverlay[i]!.id === pending.localId) {
        this.pendingImmediateOverlay[i] = { ...this.pendingImmediateOverlay[i]!, bilibiliDmid: dmid }
      }
    }
    this.schedulePendingBilibiliFinalization(pending)
  }

  async submitBilibiliSend(input: SubmitBilibiliSendInput): Promise<boolean> {
    const token = this.beginInFlightSend('bilibili')
    if (token === null) return false
    const isEmote = input.dmType === 1
    const roomGeneration = this.danmakuGeneration
    const accountSessionId = this.bilibiliAccountSessionId
    this.setBilibiliSelfAccount(input.room, input.expectedUid, true)
    const localId = this.beginBilibiliOptimisticSend({
      room: input.room,
      uid: input.expectedUid,
      nickname: input.nickname,
      text: input.displayText,
      ...(!isEmote && input.color !== undefined ? { color: input.color } : {}),
      ...(isEmote && input.emote ? { emotes: [input.emote], emoteKind: 'image' as const } : {}),
      isEmote,
    })
    if (localId) input.onOptimisticCreated?.(localId)
    const stillSameContext = () =>
      !this.disposed
      && this.danmakuState.room === input.room
      && this.danmakuGeneration === roomGeneration
      && this.bilibiliAccountSessionId === accountSessionId
    try {
      const result = await apiClient.sendPlatformMessage({
        room: input.room,
        expectedUid: input.expectedUid,
        text: input.text,
        ...(isEmote ? { dmType: 1 as const } : {}),
        ...(input.reply ? { reply: input.reply } : {}),
        ...(!isEmote && input.color !== undefined && input.color !== BILIBILI_DEFAULT_COLOR ? { color: input.color } : {}),
      })
      const value: PlatformMessageOutcome & { detail?: ErrorDetails } = result.ok
        ? result.value
        : { status: 'waiting-user', message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      const nextAllowed = isEmote && value.status === 'accepted' && value.nextAllowedAt === null
        ? this.now() + BILIBILI_SEND_COOLDOWN_MS
        : value.nextAllowedAt
      if (this.bilibiliAccountSessionId === accountSessionId) {
        this.syncBilibiliCooldown(nextAllowed)
      }
      if (!stillSameContext()) {
        input.onBeforeRetract?.({ status: 'cancelled', message: '' })
        if (localId) {
          if (value.status === 'accepted') this.finalizeBilibiliOptimisticSend(localId)
          else this.retractBilibiliOptimisticSend(localId)
        }
        return false
      }
      if (value.status === 'accepted') {
        if (localId) this.confirmBilibiliOptimisticSend({ localId, messageId: value.messageId })
        input.onAccepted?.()
        return true
      } else {
        const failStatus = value.status === 'failed' ? 'failed' : 'waiting-user'
        const message = value.message || UNCERTAIN_SEND_MESSAGE
        input.onBeforeRetract?.({ status: failStatus, message })
        if (localId) this.retractBilibiliOptimisticSend(localId)
        this.notice('warn', message, value.detail ?? value.diagnostic)
        input.onRejected?.()
        input.onRefreshAccount?.()
        return false
      }
    } catch (caught) {
      const same = stillSameContext()
      input.onBeforeRetract?.({ status: same ? 'waiting-user' : 'cancelled', message: same ? UNCERTAIN_SEND_MESSAGE : '' })
      if (localId) this.retractBilibiliOptimisticSend(localId)
      if (same) {
        this.notice('warn', UNCERTAIN_SEND_MESSAGE, errorDetails(caught))
        input.onRejected?.()
      }
      return false
    } finally {
      this.endInFlightSend('bilibili', token)
      if (this.selfBilibiliIdentity && this.selfBilibiliIdentity.room === input.room) {
        this.selfBilibiliIdentity = { ...this.selfBilibiliIdentity, inFlight: false }
      }
    }
  }

  private schedulePendingDouyinFinalization(pending: PendingDouyinSend): void {
    if (pending.timer !== null) clearTimeout(pending.timer)
    const delay = Math.max(0, pending.expiresAt - this.now())
    pending.timer = setTimeout(() => {
      pending.timer = null
      if (this.pendingDouyinSends.get(pending.localId) !== pending) return
      this.finalizeDouyinOptimisticSend(pending.localId)
    }, delay)
  }

  private finalizeDouyinOptimisticSend(localId: string): void {
    const pending = this.pendingDouyinSends.get(localId)
    if (!pending) return
    if (pending.timer !== null) clearTimeout(pending.timer)
    this.pendingDouyinSends.delete(localId)
    const finalizedKey = pending.messageId ? `douyin:${pending.room}:${pending.messageId}` : undefined
    this.finalizeOptimisticAsPermanent(localId, finalizedKey, pending.room)
  }

  retractDouyinOptimisticSend(localId: string, options: { keepOverlay?: boolean } = {}): void {
    const pending = this.pendingDouyinSends.get(localId)
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingDouyinSends.delete(localId)
    }
    this.retractOptimisticLocalId(localId, options)
  }

  beginDouyinOptimisticSend(input: { room: string; text: string; nickname?: string }): string | null {
    if (!input.room.startsWith('douyin:') || this.danmakuState.room !== input.room) return null
    const text = input.text.trim()
    if (!text) return null
    while (this.pendingDouyinSends.size >= HUYA_OPTIMISTIC_MAX) {
      const oldest = this.pendingDouyinSends.values().next().value
      if (!oldest) break
      if (oldest.state === 'accepted') this.finalizeDouyinOptimisticSend(oldest.localId)
      else this.retractDouyinOptimisticSend(oldest.localId)
    }
    const now = this.now()
    const localId = `d${++this.noticeSeq}`
    const snapshot = this.engine.snapshot('commentary')
    const message: DanmakuMessage = {
      id: localId,
      text,
      user: input.nickname?.trim() || '当前抖音账号',
      color: colorForIndex(0),
      platform: 'douyin',
      selfSent: true,
      optimistic: true,
      scheduleTime: snapshot?.currentTime ?? this.timeline.playhead,
      room: input.room,
      receivedAt: now,
    }
    const pending: PendingDouyinSend = {
      localId,
      room: input.room,
      roomGeneration: this.danmakuGeneration,
      accountEpoch: this.douyinAccountEpoch,
      state: 'dispatching',
      messageId: null,
      createdAt: now,
      expiresAt: now + HUYA_OPTIMISTIC_TTL_MS,
      overlaySpawned: false,
      timer: null,
    }
    this.pendingDouyinSends.set(localId, pending)
    this.chatLog = this.chatLog.concat(message)
    this.pendingImmediateOverlay.push(message)
    for (const listener of this.chatListeners) listener()
    return localId
  }

  confirmDouyinOptimisticSend(input: { localId: string; messageId?: string }): void {
    const pending = this.pendingDouyinSends.get(input.localId)
    if (!pending) return
    const messageId = typeof input.messageId === 'string' && /^[1-9]\d{0,19}$/.test(input.messageId)
      ? input.messageId
      : null
    if (!messageId) {
      this.finalizeDouyinOptimisticSend(pending.localId)
      return
    }
    const key = `${pending.room}:${messageId}`
    const finalizedKey = `douyin:${pending.room}:${messageId}`
    this.rememberBoundedSet(this.echoedDouyinMessageIds, key, 128)

    const taken = this.timeline.takePending(item => item.platform === 'douyin' && item.room === pending.room && item.douyinMessageId === messageId)
    if (taken.length > 0) {
      this.droppedDouyinCandidates.delete(key)
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingDouyinSends.delete(pending.localId)
      this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, taken[0]!, finalizedKey, pending.room)
      return
    }
    const existingIndex = this.chatLog.findIndex(item =>
      !isOptimisticMessage(item) && item.platform === 'douyin' && item.room === pending.room && item.douyinMessageId === messageId)
    if (existingIndex >= 0) {
      this.droppedDouyinCandidates.delete(key)
      if (pending.timer !== null) clearTimeout(pending.timer)
      this.pendingDouyinSends.delete(pending.localId)
      this.settleOptimisticAgainstCommittedReal(pending.localId, pending.overlaySpawned, existingIndex, finalizedKey, pending.room)
      return
    }
    const dropped = this.droppedDouyinCandidates.get(key)
    if (dropped) {
      this.droppedDouyinCandidates.delete(key)
      const now = this.now()
      if (now >= dropped.at && now - dropped.at < SELF_CANDIDATE_TTL_MS
        && dropped.room === pending.room
        && dropped.roomGeneration === pending.roomGeneration
        && dropped.accountEpoch === pending.accountEpoch) {
        if (pending.timer !== null) clearTimeout(pending.timer)
        this.pendingDouyinSends.delete(pending.localId)
        this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, dropped.message, finalizedKey, pending.room)
        return
      }
    }

    pending.state = 'accepted'
    pending.messageId = messageId
    pending.expiresAt = this.now() + HUYA_OPTIMISTIC_TTL_MS
    this.chatLog = this.chatLog.map(item => (item.id === pending.localId ? { ...item, douyinMessageId: messageId } : item))
    for (let i = 0; i < this.pendingImmediateOverlay.length; i++) {
      if (this.pendingImmediateOverlay[i]!.id === pending.localId) {
        this.pendingImmediateOverlay[i] = { ...this.pendingImmediateOverlay[i]!, douyinMessageId: messageId }
      }
    }
    this.schedulePendingDouyinFinalization(pending)
  }

  async submitDouyinSend(input: SubmitDouyinSendInput): Promise<boolean> {
    const token = this.beginInFlightSend('douyin')
    if (token === null) return false
    const roomGeneration = this.danmakuGeneration
    const accountEpoch = this.douyinAccountEpoch
    const localId = this.beginDouyinOptimisticSend({ room: input.room, text: input.text, nickname: input.nickname })
    if (localId) input.onOptimisticCreated?.(localId)
    const sendHandle = this.beginDouyinSend(input.room)
    const releaseHandle = () => { if (sendHandle) this.activeDouyinSendHandles.delete(sendHandle) }
    const stillSameContext = () =>
      !this.disposed
      && this.danmakuState.room === input.room
      && this.danmakuGeneration === roomGeneration
      && this.douyinAccountEpoch === accountEpoch
    try {
      const result = await apiClient.sendDouyinMessage({
        room: input.room,
        expectedUid: input.expectedUid,
        text: input.text,
      })
      releaseHandle()
      const value: DouyinMessageOutcome & { detail?: ErrorDetails } = result.ok
        ? result.value
        : { status: 'waiting-user', message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      if (this.douyinAccountEpoch === accountEpoch) {
        this.syncDouyinCooldown(value.nextAllowedAt)
      }
      if (!stillSameContext()) {
        input.onBeforeRetract?.({ status: 'cancelled', message: '' })
        if (localId) {
          if (value.status === 'accepted') this.finalizeDouyinOptimisticSend(localId)
          else this.retractDouyinOptimisticSend(localId)
        }
        return false
      }
      if (value.status === 'accepted') {
        if (localId) this.confirmDouyinOptimisticSend({ localId, messageId: value.messageId })
        input.onAccepted?.()
        return true
      } else {
        const failStatus = value.status === 'failed' ? 'failed' : 'waiting-user'
        const message = value.message || UNCERTAIN_SEND_MESSAGE
        input.onBeforeRetract?.({ status: failStatus, message })
        if (localId) this.retractDouyinOptimisticSend(localId)
        this.notice('warn', message, value.detail ?? value.diagnostic)
        input.onRejected?.()
        input.onRefreshAccount?.()
        return false
      }
    } catch (caught) {
      releaseHandle()
      const same = stillSameContext()
      input.onBeforeRetract?.({ status: same ? 'waiting-user' : 'cancelled', message: same ? UNCERTAIN_SEND_MESSAGE : '' })
      if (localId) this.retractDouyinOptimisticSend(localId)
      if (same) {
        this.notice('warn', UNCERTAIN_SEND_MESSAGE, errorDetails(caught))
        input.onRejected?.()
      }
      return false
    } finally {
      releaseHandle()
      this.endInFlightSend('douyin', token)
    }
  }

  clearDouyinSelfHistory(): void {
    this.douyinAccountEpoch += 1
    this.activeDouyinSendHandles.clear()
    this.echoedDouyinMessageIds.clear()
    this.droppedDouyinCandidates.clear()
    this.clearInFlightSend('douyin')
    for (const pending of [...this.pendingDouyinSends.values()]) {
      if (pending.state === 'accepted') this.finalizeDouyinOptimisticSend(pending.localId)
      else this.retractDouyinOptimisticSend(pending.localId)
    }
  }

  beginDouyinSend(room: string): DouyinSendHandle | null {
    if (!room.startsWith('douyin:') || this.danmakuState.room !== room) return null
    const handle: DouyinSendHandle = {
      room,
      roomGeneration: this.danmakuGeneration,
      accountEpoch: this.douyinAccountEpoch,
    }
    this.activeDouyinSendHandles.add(handle)
    return handle
  }

  finishDouyinSend(handle: DouyinSendHandle, receipt?: { messageId?: string }): void {
    const active = this.activeDouyinSendHandles.delete(handle)
    if (!active) return
    const activeRoom = this.danmakuState.room
    if (!activeRoom || handle.room !== activeRoom
      || handle.roomGeneration !== this.danmakuGeneration
      || handle.accountEpoch !== this.douyinAccountEpoch) return
    const messageId = typeof receipt?.messageId === 'string' && /^[1-9]\d{0,19}$/.test(receipt.messageId)
      ? receipt.messageId
      : null
    if (!messageId) return
    const key = `${activeRoom}:${messageId}`
    this.rememberBoundedSet(this.echoedDouyinMessageIds, key, 128)

    const updatedPending = this.timeline.updatePending(
      item => item.platform === 'douyin' && item.room === activeRoom && item.douyinMessageId === messageId,
      item => (item.selfSent ? item : { ...item, selfSent: true }),
    )

    let foundInHistory = false
    let upgradedHistory: DanmakuMessage | null = null
    this.chatLog = this.chatLog.map(item => {
      if (item.platform !== 'douyin' || item.room !== activeRoom || item.douyinMessageId !== messageId) return item
      foundInHistory = true
      if (item.selfSent) return item
      upgradedHistory = { ...item, selfSent: true }
      return upgradedHistory
    })
    if (upgradedHistory) {
      for (const listener of this.chatListeners) listener()
      const msg: DanmakuMessage = upgradedHistory
      this.emitHuyaOverlayEvent({ kind: 'upgrade', id: msg.id, message: msg })
    }
    if (updatedPending || foundInHistory) {
      this.droppedDouyinCandidates.delete(key)
      return
    }

    const dropped = this.droppedDouyinCandidates.get(key)
    if (!dropped) return
    this.droppedDouyinCandidates.delete(key)
    const now = this.now()
    if (now < dropped.at || now - dropped.at >= SELF_CANDIDATE_TTL_MS) return
    if (dropped.room !== activeRoom || dropped.roomGeneration !== this.danmakuGeneration || dropped.accountEpoch !== this.douyinAccountEpoch) return
    const recovered: DanmakuMessage = { ...dropped.message, selfSent: true }
    if (dropped.stage === 'pre-timeline') {
      this.timeline.push(recovered)
    } else {
      this.recordChat([recovered])
      this.pendingImmediateOverlay.push(recovered)
    }
  }

  setBilibiliSelfAccount(room: string | null, uid: string | null, inFlight = false): void {
    const nextUid = room && uid ? uid : null
    if (room && nextUid !== null && this.bilibiliActiveUid !== null && nextUid !== this.bilibiliActiveUid) {
      this.invalidateBilibiliAccountSession()
    }
    if (nextUid !== null || !room) {
      this.bilibiliActiveUid = nextUid
    }
    this.selfBilibiliIdentity = room && uid ? { room, uid, inFlight } : null
  }

  subscribeBilibiliEcho(listener: (event: { room: string; dmid: string }) => void): () => void {
    this.bilibiliEchoListeners.add(listener)
    return () => this.bilibiliEchoListeners.delete(listener)
  }

  private rememberBoundedSet(set: Set<string>, value: string, limit: number): void {
    if (set.has(value)) return
    if (set.size >= limit) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(value)
  }

  recordLocalBilibiliSend(input: {
    room: string
    uid: string
    nickname?: string
    messageId?: string
    text?: string
    emotes?: import('../core/bilibiliMetadata').BilibiliEmote[]
    emoteKind?: 'inline' | 'image'
  }): { confirmed: boolean } {
    if (this.danmakuState.room !== input.room) return { confirmed: false }
    const dmid = typeof input.messageId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(input.messageId)
      ? input.messageId
      : undefined
    if (dmid && this.observedBilibiliDmids.has(`${input.room}:${dmid}`)) {
      this.rememberBoundedSet(this.echoedBilibiliDmids, `${input.room}:${dmid}`, 128)
      return { confirmed: true }
    }
    if (dmid) {
      this.rememberBoundedSet(this.echoedBilibiliDmids, `${input.room}:${dmid}`, 128)
    }
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (dmid && text) {
      const bilibili = copyBilibiliMetadata({
        bilibiliUid: input.uid,
        bilibiliDmid: dmid,
        ...(input.emotes?.length ? { emotes: input.emotes, bilibiliEmoteKind: input.emoteKind ?? 'inline' } : {}),
      })
      const snapshot = this.engine.snapshot('commentary')
      const scheduleTime = snapshot?.currentTime ?? this.timeline.playhead
      this.timeline.push({
        id: `d${++this.noticeSeq}`,
        text,
        user: input.nickname?.trim() || '当前账号',
        color: '#ffffff',
        platform: 'bilibili',
        selfSent: true,
        ...bilibili,
        scheduleTime,
        room: input.room,
        receivedAt: this.now(),
      })
    }
    return { confirmed: false }
  }

  /** Park one relayed message. Public so tests and the mock generator can feed it. */
  setDouyuLotteryCommandMatcher(matcher: typeof this.matchDouyuLotteryCommand): void {
    this.matchDouyuLotteryCommand = matcher
  }

  setPlatformActivityMatcher(matcher: typeof this.matchPlatformActivity): void {
    this.matchPlatformActivity = matcher
  }

  private ingestBilibiliSignal(data: unknown): void {
    const room = this.danmakuState.room
    if (!room?.startsWith('bilibili:') || !data || typeof data !== 'object') return
    const event = data as { platform?: unknown; kind?: unknown; room?: unknown; ids?: unknown }
    if (event.platform !== 'bilibili' || event.kind !== 'super-chat-delete' || event.room !== room || !Array.isArray(event.ids)) return
    const ids = event.ids.slice(0, 512).flatMap(id => bilibiliId(id) ?? [])
    const state = this.danmakuState.bilibiliSuperChats ?? createBilibiliSuperChatState(room)
    this.danmakuState.bilibiliSuperChats = updateBilibiliSuperChats(state, {
      platform: 'bilibili', room: room as `bilibili:${string}`, kind: 'super-chat-delete', ids, receivedAt: this.now(),
    }, this.now())
    this.notify()
  }

  pushDanmaku(
    message: Pick<DanmakuMessage, 'text' | 'user' | 'color' | 'sender' | 'gift' | 'dms' | 'platform' | 'huyaGift' | 'system'
      | 'douyuLotteryActivityId' | 'platformActivityKey' | 'huyaChat' | 'douyin' | 'selfSent' | 'douyinMessageId' | 'douyuMessageId'> & BilibiliMetadata & Partial<Pick<DanmakuMessage, 'receivedAt'>>,
    options?: { onDropped?: (candidate: DanmakuMessage) => void },
  ): string | null {
    const huya = message.platform === 'huya'
    const readOnly = isReadOnlyDanmakuPlatform(message.platform)
    const sender = readOnly ? null : normalizeDouyuSender(message.sender)
    const gift = readOnly ? null : normalizeDouyuGift(message.gift)
    const huyaGift = huya && message.huyaGift && /^[0-9]{1,20}$/.test(message.huyaGift.id)
      && Number.isSafeInteger(message.huyaGift.count) && message.huyaGift.count > 0
      ? { id: message.huyaGift.id, count: message.huyaGift.count,
        ...(typeof message.huyaGift.name === 'string' && message.huyaGift.name.length <= 256 ? { name: message.huyaGift.name } : {}) } : null
    if (message.gift !== undefined && !gift) return null
    if (message.huyaGift !== undefined && !huyaGift) return null
    const bilibili = message.platform === 'bilibili' ? copyBilibiliMetadata(message) : {}
    const activeRoom = this.danmakuState.room ?? ''
    const douyinMessageId = message.platform === 'douyin' && typeof message.douyinMessageId === 'string'
      && /^[1-9]\d{0,19}$/.test(message.douyinMessageId)
      ? message.douyinMessageId
      : undefined
    const douyuMessageId = (message.platform === undefined || message.platform === 'douyu')
      && typeof message.douyuMessageId === 'string' && message.douyuMessageId.length > 0 && message.douyuMessageId.length <= 160
      ? message.douyuMessageId
      : undefined
    const echoKey = message.platform === 'bilibili' && bilibili.bilibiliDmid && activeRoom
      ? `${activeRoom}:${bilibili.bilibiliDmid}`
      : null
    if (echoKey) {
      this.rememberBoundedSet(this.observedBilibiliDmids, echoKey, 256)
      for (const listener of this.bilibiliEchoListeners) {
        listener({ room: activeRoom, dmid: bilibili.bilibiliDmid! })
      }
      if (this.echoedBilibiliDmids.has(echoKey)) {
        const mergeServerEcho = (existing: DanmakuMessage): DanmakuMessage => ({
          ...existing,
          user: message.user || existing.user,
          color: message.color || existing.color,
          ...bilibili,
          selfSent: true,
        })
        const updatedPending = this.timeline.updatePending(
          item => item.room === activeRoom && item.bilibiliDmid === bilibili.bilibiliDmid,
          mergeServerEcho,
        )
        let updatedHistory = false
        this.chatLog = this.chatLog.map(item => {
          if (item.room !== activeRoom || item.bilibiliDmid !== bilibili.bilibiliDmid || isOptimisticMessage(item)) return item
          updatedHistory = true
          return mergeServerEcho(item)
        })
        if (updatedHistory) {
          for (const listener of this.chatListeners) listener()
        }
        if (updatedPending || updatedHistory) return null
      }
    }
    const isGift = !!gift || !!huyaGift || !!bilibili.bilibiliGift || message.douyin?.method === 'WebcastGiftMessage'
    const announcement = message.douyin?.method === 'WebcastRoomMessage'
    if (message.system && !isGift && !bilibili.superChat && !announcement) return null
    const isSelfBilibili = Boolean(
      message.platform === 'bilibili'
      && !isGift
      && !message.system
      && (message.selfSent
        || (this.selfBilibiliIdentity
          && this.selfBilibiliIdentity.room === activeRoom
          && bilibili.bilibiliUid !== undefined
          && bilibili.bilibiliUid === this.selfBilibiliIdentity.uid)),
    )
    const isSelfDouyu = Boolean(
      (message.platform === undefined || message.platform === 'douyu')
      && !isGift
      && !message.system
      && this.selfDouyuIdentity
      && this.selfDouyuIdentity.room === activeRoom
      && sender?.uid !== undefined
      && sender.uid === this.selfDouyuIdentity.uid,
    )
    const isSelfDouyin = Boolean(
      message.platform === 'douyin'
      && !isGift
      && !message.system
      && douyinMessageId !== undefined
      && activeRoom !== ''
      && this.echoedDouyinMessageIds.has(`${activeRoom}:${douyinMessageId}`),
    )
    const isSelfSent = Boolean(message.selfSent || isSelfBilibili || isSelfDouyu || isSelfDouyin)
    const snapshot = this.engine.snapshot('commentary')
    const immediateSelfEcho = isSelfBilibili && Boolean(this.selfBilibiliIdentity?.inFlight || (echoKey && this.echoedBilibiliDmids.has(echoKey)))
    const scheduleTime = immediateSelfEcho
      ? (snapshot?.currentTime ?? this.timeline.playhead)
      : snapshot
        ? scheduleTimeFor(snapshot, { clock: this.liveEdge, nowMs: this.now() })
        : this.timeline.playhead
    const buildEntry = (id: string): DanmakuMessage => ({
      id,
      text: message.text,
      user: message.user,
      color: message.color,
      ...(message.platform ? { platform: message.platform } : {}),
      ...(isGift || announcement ? { system: true } : {}),
      ...(isSelfSent ? { selfSent: true } : {}),
      ...(douyinMessageId ? { douyinMessageId } : {}),
      ...(douyuMessageId ? { douyuMessageId } : {}),
      ...(sender ? { sender } : {}),
      ...(gift ? { gift } : {}),
      ...(huyaGift ? { huyaGift } : {}),
      ...bilibili,
      ...(message.huyaChat ? { huyaChat: message.huyaChat } : {}),
      ...(message.douyin ? { douyin: message.douyin } : {}),
      ...(message.platformActivityKey ? { platformActivityKey: message.platformActivityKey } : {}),
      ...(message.douyuLotteryActivityId ? { douyuLotteryActivityId: message.douyuLotteryActivityId } : {}),
      ...(!readOnly && typeof message.dms === 'number' && Number.isFinite(message.dms) ? { dms: message.dms } : {}),
      scheduleTime,
      room: this.danmakuState.room ?? undefined,
      receivedAt: message.receivedAt ?? this.now(),
    })

    // Reconcile incoming real server echoes against active optimistic sends and finalized-echo guards.
    if (!isGift && !message.system && !bilibili.superChat && activeRoom) {
      if (douyuMessageId) {
        const finalizedKey = `douyu:${activeRoom}:${douyuMessageId}`
        const candidate = buildEntry(`d${this.noticeSeq + 1}`)
        if (this.upgradeFinalizedEchoRow(finalizedKey, activeRoom, candidate)) return null
        this.pruneObservedDouyuDeliveries()
        const deliveryInfo = this.douyuMessageIdToDelivery.get(`${activeRoom}:${douyuMessageId}`)
        for (const pending of this.pendingDouyuSends.values()) {
          if (pending.room === activeRoom && !pending.settled
            && (pending.messageId === douyuMessageId || (deliveryInfo && pending.deliveryId === deliveryInfo.deliveryId))) {
            pending.settled = true
            this.clearPendingDouyuTimers(pending)
            this.pendingDouyuSends.delete(pending.localId)
            pending.onUncertainResolved?.()
            this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, candidate, finalizedKey, activeRoom)
            return null
          }
        }
        if (deliveryInfo) {
          const hasDispatching = [...this.pendingDouyuSends.values()].some(
            pending => pending.state === 'dispatching' && pending.room === activeRoom && pending.accountId === deliveryInfo.accountId && pending.deliveryId === null,
          )
          if (hasDispatching) {
            const heldKey = `${activeRoom}:${douyuMessageId}`
            const existingHeld = this.heldDouyuEchoes.get(heldKey)
            if (existingHeld) clearTimeout(existingHeld.timer)
            const entry = buildEntry(`d${++this.noticeSeq}`)
            const timer = setTimeout(() => { this.releaseHeldDouyuEcho(heldKey) }, HELD_ECHO_TTL_MS)
            this.heldDouyuEchoes.set(heldKey, {
              deliveryId: deliveryInfo.deliveryId,
              accountId: deliveryInfo.accountId,
              room: activeRoom,
              roomGeneration: this.danmakuGeneration,
              message: entry,
              timer,
            })
            return null
          }
        }
      } else if (message.platform === 'bilibili' && bilibili.bilibiliDmid) {
        const dmid = bilibili.bilibiliDmid
        const finalizedKey = `bilibili:${activeRoom}:${dmid}`
        const candidate = buildEntry(`d${this.noticeSeq + 1}`)
        if (this.upgradeFinalizedEchoRow(finalizedKey, activeRoom, candidate)) return null
        for (const pending of this.pendingBilibiliSends.values()) {
          if (pending.state === 'accepted' && pending.room === activeRoom && pending.dmid === dmid) {
            if (pending.timer !== null) clearTimeout(pending.timer)
            this.pendingBilibiliSends.delete(pending.localId)
            this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, candidate, finalizedKey, activeRoom)
            return null
          }
        }
        if (bilibili.bilibiliUid) {
          const dispatchingMatches = [...this.pendingBilibiliSends.values()].filter(
            pending => pending.state === 'dispatching'
              && pending.room === activeRoom
              && pending.uid === bilibili.bilibiliUid
              && pending.text === message.text,
          )
          if (dispatchingMatches.length === 1) {
            const matched = dispatchingMatches[0]!
            const heldKey = `${activeRoom}:${dmid}`
            const existingHeld = this.heldBilibiliEchoes.get(heldKey)
            if (existingHeld) clearTimeout(existingHeld.timer)
            const entry = buildEntry(`d${++this.noticeSeq}`)
            const timer = setTimeout(() => { this.releaseHeldBilibiliEcho(heldKey) }, HELD_ECHO_TTL_MS)
            this.heldBilibiliEchoes.set(heldKey, {
              localPendingId: matched.localId,
              dmid,
              room: activeRoom,
              roomGeneration: this.danmakuGeneration,
              message: entry,
              timer,
            })
            return null
          }
        }
      } else if (message.platform === 'douyin' && douyinMessageId) {
        const finalizedKey = `douyin:${activeRoom}:${douyinMessageId}`
        const candidate = buildEntry(`d${this.noticeSeq + 1}`)
        if (this.upgradeFinalizedEchoRow(finalizedKey, activeRoom, candidate)) return null
        for (const pending of this.pendingDouyinSends.values()) {
          if (pending.state === 'accepted' && pending.room === activeRoom && pending.messageId === douyinMessageId) {
            if (pending.timer !== null) clearTimeout(pending.timer)
            this.pendingDouyinSends.delete(pending.localId)
            this.commitOptimisticWithReal(pending.localId, pending.overlaySpawned, candidate, finalizedKey, activeRoom)
            return null
          }
        }
      }
    }

    if (isGift) {
      if (!this.settingsValue.danmaku.showGifts) return null
      // Gift notices keep media-time alignment and user blocking, but are not chat text.
      const user = message.user.trim().toLowerCase()
      if (this.settingsValue.danmaku.filter.blockedUsers.some(blocked => blocked.trim().toLowerCase() === user)) return null
    } else if (!isSelfSent) {
      const density = this.settingsValue.danmaku.density
      // Sampling on arrival, not on render: a dropped message never occupies a lane, so
      // density behaves as a real load control rather than a visual one. Self-sent danmaku is exempt.
      if (this.filter.reject(message) || (density < 1 && Math.random() > density)) {
        if (options?.onDropped) options.onDropped(buildEntry(`d${++this.noticeSeq}`))
        return null
      }
    }
    const id = `d${++this.noticeSeq}`
    this.timeline.push(buildEntry(id))
    return id
  }

  private ingestDanmaku(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const payload = data as Partial<ChatMessage> & {
      huyaDeliveryToken?: unknown
      huyaAccountEpoch?: unknown
      huyaEchoKey?: unknown
    }
    if (typeof payload.text !== 'string' || payload.text.length === 0) return
    const platform = payload.platform ?? 'douyu'
    const activeRoom = this.danmakuState.room ?? ''
    if (platform !== danmakuRoom(activeRoom).platform
      || (payload.room !== undefined && payload.room !== activeRoom)) return
    if (platform === 'douyin' && (payload.room !== activeRoom || payload.gift || payload.huyaGift
      || (payload.system && payload.douyin?.method !== 'WebcastGiftMessage' && payload.douyin?.method !== 'WebcastRoomMessage'))) return
    const receivedAt = typeof payload.receivedAt === 'number' && Number.isSafeInteger(payload.receivedAt) && payload.receivedAt >= 0
      ? payload.receivedAt : undefined
    if (isReadOnlyDanmakuPlatform(platform)) {
      const huyaDeliveryToken = platform === 'huya' && typeof payload.huyaDeliveryToken === 'number'
        && Number.isSafeInteger(payload.huyaDeliveryToken) && payload.huyaDeliveryToken >= 1
        ? payload.huyaDeliveryToken : undefined
      const huyaAccountEpoch = platform === 'huya' && typeof payload.huyaAccountEpoch === 'number'
        && Number.isSafeInteger(payload.huyaAccountEpoch) && payload.huyaAccountEpoch >= 1
        ? payload.huyaAccountEpoch : undefined
      const huyaEchoKey = platform === 'huya' && typeof payload.huyaEchoKey === 'string'
        && payload.huyaEchoKey.length > 0 && payload.huyaEchoKey.length <= 64
        ? payload.huyaEchoKey : undefined
      const epochEligible = huyaAccountEpoch !== undefined
        && (this.huyaAccountEpochValue === null || huyaAccountEpoch === this.huyaAccountEpochValue)
      if (platform === 'huya' && huyaEchoKey && epochEligible && activeRoom) {
        this.pruneHuyaEchoStates()
        const existing = this.huyaEchoStates.get(`${activeRoom}:${huyaAccountEpoch}:${huyaEchoKey}`)
        if (existing?.settled) return
        const finalizedKey = `huya:${activeRoom}:${huyaAccountEpoch}:${huyaEchoKey}`
        this.pruneFinalizedEchoKeys()
        if (this.finalizedEchoKeys.has(finalizedKey)) {
          const huyaMeta = readHuyaChatMetadata(payload.huyaChat)
          this.upgradeFinalizedEchoRow(finalizedKey, activeRoom, {
            id: '',
            text: payload.text,
            user: typeof payload.username === 'string' ? payload.username.trim() || '匿名' : '匿名',
            color: huyaChatColorHex(huyaMeta?.bulletColor) ?? colorForIndex(0),
            platform: 'huya',
            selfSent: true,
            ...(huyaMeta ? { huyaChat: huyaMeta } : {}),
            scheduleTime: this.timeline.playhead,
            room: activeRoom,
            receivedAt: receivedAt ?? this.now(),
          })
          return
        }
      }

      const bilibili = platform === 'bilibili' ? copyBilibiliMetadata(payload) : {}
      const huya = platform === 'huya' ? readHuyaChatMetadata(payload.huyaChat) : null
      const douyin = platform === 'douyin' && payload.douyin ? payload.douyin : undefined
      const douyinMessageId = platform === 'douyin' && !payload.system && !douyin?.gift && typeof payload.id === 'string'
        ? (/^douyin:[1-9]\d{0,19}:([1-9]\d{0,19})$/.exec(payload.id)?.[1] ?? undefined)
        : undefined
      const platformActivityKey = this.danmakuState.connected && receivedAt !== undefined && typeof payload.room === 'string'
        ? this.matchPlatformActivity?.(payload as ChatMessage) : null
      const huyaSelfSent = platform === 'huya' && Boolean(huyaEchoKey && epochEligible && !payload.system && payload.huyaGift === undefined)
      const retainDroppedHuya = platform === 'huya' && huyaDeliveryToken !== undefined && !huyaEchoKey
        && epochEligible && huyaAccountEpoch !== undefined && !payload.system && payload.huyaGift === undefined && Boolean(activeRoom)
      const retainDroppedDouyin = platform === 'douyin' && douyinMessageId !== undefined
        && this.activeDouyinSendHandles.size > 0 && Boolean(activeRoom)
        && !this.echoedDouyinMessageIds.has(`${activeRoom}:${douyinMessageId}`)
      const onDropped = retainDroppedHuya
        ? (candidate: DanmakuMessage) => {
            this.rememberDroppedCandidate(this.droppedHuyaCandidates, huyaDeliveryToken!, {
              stage: 'pre-timeline',
              message: candidate,
              room: activeRoom,
              roomGeneration: this.danmakuGeneration,
              accountEpoch: huyaAccountEpoch!,
              at: this.now(),
            })
          }
        : retainDroppedDouyin
          ? (candidate: DanmakuMessage) => {
              this.rememberDroppedCandidate(this.droppedDouyinCandidates, `${activeRoom}:${douyinMessageId}`, {
                stage: 'pre-timeline',
                message: candidate,
                room: activeRoom,
                roomGeneration: this.danmakuGeneration,
                accountEpoch: this.douyinAccountEpoch,
                at: this.now(),
              })
            }
          : undefined
      const localId = this.pushDanmaku({
        text: payload.text,
        user: typeof payload.username === 'string' ? payload.username.trim() || '匿名' : '匿名',
        color: platform === 'bilibili' ? bilibiliColor(payload.color) : huyaChatColorHex(huya?.bulletColor) ?? colorForIndex(0), platform, receivedAt,
        ...bilibili,
        ...(huya ? { huyaChat: huya } : {}),
        ...(douyin ? { douyin } : {}),
        ...(douyinMessageId ? { douyinMessageId } : {}),
        ...(huyaSelfSent ? { selfSent: true } : {}),
        ...(platformActivityKey ? { platformActivityKey } : {}),
        ...(payload.system === true ? { system: true } : {}),
        ...(platform === 'huya' && payload.huyaGift !== undefined ? { huyaGift: payload.huyaGift } : {}),
      }, onDropped ? { onDropped } : undefined)
      if (platform === 'huya' && localId !== null && epochEligible && huyaAccountEpoch !== undefined && activeRoom) {
        if (huyaDeliveryToken !== undefined) {
          if (this.huyaDeliveryToLocal.size >= HUYA_DELIVERY_MAP_MAX) {
            const oldestToken = this.huyaDeliveryToLocal.keys().next().value
            if (oldestToken !== undefined) {
              const evicted = this.huyaDeliveryToLocal.get(oldestToken)
              this.huyaDeliveryToLocal.delete(oldestToken)
              if (evicted) this.localIdToHuyaDeliveryToken.delete(evicted.localId)
            }
          }
          this.huyaDeliveryToLocal.set(huyaDeliveryToken, { localId, accountEpoch: huyaAccountEpoch })
          this.localIdToHuyaDeliveryToken.set(localId, { token: huyaDeliveryToken, accountEpoch: huyaAccountEpoch })
        }
        if (huyaEchoKey) {
          this.registerHuyaEchoObservation(activeRoom, huyaAccountEpoch, huyaEchoKey, localId)
        }
      }
      return
    }
    const gift = normalizeDouyuGift(payload.gift)
    if ((payload.system === true || payload.gift !== undefined) && !gift) return
    const sender = normalizeDouyuSender(payload.sender)
    const douyuMessageId = !gift && typeof payload.id === 'string' && payload.id.length > 0 && payload.id.length <= 160
      ? payload.id : undefined
    const douyuLotteryActivityId = this.danmakuState.connected && !gift && typeof payload.room === 'string' && receivedAt !== undefined
      ? this.matchDouyuLotteryCommand?.({ room: payload.room, text: payload.text, receivedAt }) : null
    this.pushDanmaku({
      text: payload.text,
      user: typeof payload.username === 'string' ? payload.username.trim() || '匿名' : '匿名',
      color: colorForIndex(typeof payload.color === 'number' ? payload.color : 0),
      platform, receivedAt,
      ...(douyuMessageId ? { douyuMessageId } : {}),
      ...(douyuLotteryActivityId ? { douyuLotteryActivityId } : {}),
      ...(sender ? { sender } : {}),
      ...(gift ? { gift } : {}),
      ...(typeof payload.dms === 'number' && Number.isFinite(payload.dms) ? { dms: payload.dms } : {}),
    })
  }

  /** Connection status describes the upstream room, not just the local IPC channel. */
  private ingestDanmakuState(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const payload = data as { state?: unknown; detail?: unknown; errorDetail?: unknown; room?: unknown }
    const state = typeof payload.state === 'string' ? payload.state : ''
    const detail = typeof payload.detail === 'string' ? payload.detail : null
    const connected = state === 'connected'
    if (this.danmakuState.room?.startsWith('douyin:') && payload.room !== undefined && payload.room !== this.danmakuState.room) return
    if (connected && !this.danmakuState.connected) this.danmakuConnectionRevision++
    if (!connected && (this.danmakuState.connected || state === 'reconnecting' || state === 'closed' || state === 'error')) {
      const currentRoom = this.danmakuState.room
      if (currentRoom?.startsWith('huya:')) {
        this.retractHuyaOptimisticOnDisconnect()
      } else if (currentRoom?.startsWith('bilibili:')) {
        this.finalizeAcceptedOnDisconnect('bilibili')
      } else if (currentRoom?.startsWith('douyin:')) {
        this.finalizeAcceptedOnDisconnect('douyin')
      } else if (currentRoom && /^[1-9]\d{0,11}$/.test(currentRoom)) {
        this.finalizeAcceptedOnDisconnect('douyu')
      }
    }
    this.danmakuState = {
      ...this.danmakuState,
      connected,
      connectionRevision: this.danmakuConnectionRevision,
      ...(!connected ? { huyaOnTv: null } : {}),
      ...(typeof payload.room === 'string'
        && (this.danmakuState.room?.startsWith('douyin:') ? /^douyin:[1-9][0-9]{0,19}$/
          : this.danmakuState.room?.startsWith('huya:') ? /^huya:[1-9][0-9]{0,15}$/
            : this.danmakuState.room?.startsWith('bilibili:') ? /^bilibili:[1-9][0-9]{0,11}$/ : /^[1-9][0-9]{0,11}$/).test(payload.room)
        ? { room: payload.room } : {}),
      error: connected ? null : (detail ?? DANMAKU_STATE_TEXT[state] ?? this.danmakuState.error),
      errorDetail: connected ? undefined : errorDetails(payload.errorDetail ?? { state, detail: payload.detail }),
    }
    this.notify()
  }

  /**
   * Release everything due at the commentary playhead. Called once per animation frame.
   * A paused commentary does not hold chat back: messages show as they arrive.
   */
  drainDanmaku(): DanmakuMessage[] {
    const snapshot = this.engine.snapshot('commentary')
    const paused = snapshot !== null && this.engine.getState().commentary.paused
    // During an anti-spoiler peer-sync wait hold or single-role sync pause hold, keep danmaku
    // parked on the media timeline instead of flushing future messages early.
    if (this.isSyncHolding('commentary') || (paused && this.peerWaitHold !== null)) {
      this.pausedClock = null
      return []
    }
    const useWallClock = snapshot === null || paused
    // While commentary is absent or paused, media time stands still; keep advancing on
    // the monotonic wall clock so duplicate suppression windows expire normally.
    let mediaTime = snapshot?.currentTime ?? this.timeline.playhead
    if (useWallClock) {
      const now = this.now()
      this.pausedClock ??= { media: mediaTime, wall: now }
      const elapsed = Math.max(0, (now - this.pausedClock.wall) / 1000)
      mediaTime = this.pausedClock.media + elapsed
    } else this.pausedClock = null
    const released = useWallClock ? this.timeline.releaseAll() : this.timeline.advance(mediaTime)
    const overlayOut: DanmakuMessage[] = this.pendingImmediateOverlay.splice(0, this.pendingImmediateOverlay.length)
    const visibleForChat: DanmakuMessage[] = []
    let mergeUpdates: Map<string, number> | null = null
    let chatMutated = false
    for (const message of released) {
      if (message.superChat && message.room?.startsWith('bilibili:')) {
        const room = message.room as `bilibili:${string}`
        const state = this.danmakuState.bilibiliSuperChats ?? createBilibiliSuperChatState(room)
        this.danmakuState.bilibiliSuperChats = updateBilibiliSuperChats(state, {
          ...copyBilibiliMetadata(message), id: message.id, text: message.text, username: message.user,
          platform: 'bilibili', room, color: 0, level: 0, system: false, receivedAt: message.receivedAt,
        }, this.now())
        this.notify()
        continue
      }
      const result = this.danmakuProcessor.process(message, mediaTime)
      if (result.kind === 'hide' || result.kind === 'merge') {
        if (result.kind === 'merge' && result.groupId) {
          mergeUpdates ??= new Map<string, number>()
          mergeUpdates.set(result.groupId, result.count)
        }
        const activeRoom = this.danmakuState.room
        if (!message.selfSent && activeRoom) {
          if (message.platform === 'huya') {
            const tokenEntry = this.localIdToHuyaDeliveryToken.get(message.id)
            if (tokenEntry) {
              this.rememberDroppedCandidate(this.droppedHuyaCandidates, tokenEntry.token, {
                stage: 'post-drain',
                message,
                room: activeRoom,
                roomGeneration: this.danmakuGeneration,
                accountEpoch: tokenEntry.accountEpoch,
                at: this.now(),
              })
            }
          } else if (message.platform === 'douyin' && message.douyinMessageId && this.activeDouyinSendHandles.size > 0) {
            this.rememberDroppedCandidate(this.droppedDouyinCandidates, `${activeRoom}:${message.douyinMessageId}`, {
              stage: 'post-drain',
              message,
              room: activeRoom,
              roomGeneration: this.danmakuGeneration,
              accountEpoch: this.douyinAccountEpoch,
              at: this.now(),
            })
          }
        }
        continue
      }
      const finalMessage: DanmakuMessage = result.groupId
        ? { ...message, duplicateGroupId: result.groupId, duplicateCount: result.count }
        : message
      const compositeKey = this.localIdToHuyaEchoKey.get(message.id)
      if (compositeKey) {
        const echo = this.huyaEchoStates.get(compositeKey)
        if (echo) {
          if (echo.settled) continue
          const settledMessage = finalMessage.selfSent ? finalMessage : { ...finalMessage, selfSent: true }
          echo.settled = true
          echo.chatMessageId = settledMessage.id
          echo.chatMessage = settledMessage
          if (this.upgradeFinalizedEchoRow(`huya:${echo.room}:${echo.accountEpoch}:${echo.echoKey}`, echo.room, settledMessage)) {
            chatMutated = true
            continue
          }
          let matchedPending: PendingHuyaSend | null = null
          for (const pending of this.pendingHuyaSends.values()) {
            if (pending.status === 'accepted'
              && pending.room === echo.room
              && pending.accountEpoch === echo.accountEpoch
              && pending.echoKey === echo.echoKey) {
              matchedPending = pending
              break
            }
          }
          if (matchedPending) {
            this.commitMatchedHuyaPending(matchedPending, settledMessage, overlayOut)
            chatMutated = true
            continue
          }
          visibleForChat.push(settledMessage)
          overlayOut.push(settledMessage)
          continue
        }
      }
      visibleForChat.push(finalMessage)
      overlayOut.push(finalMessage)
    }
    let mergedLog: DanmakuMessage[] | null = null
    if (mergeUpdates && mergeUpdates.size > 0) {
      for (let i = 0; i < visibleForChat.length; i++) {
        const item = visibleForChat[i]!
        const nextCount = item.duplicateGroupId ? mergeUpdates.get(item.duplicateGroupId) : undefined
        if (nextCount !== undefined && item.duplicateCount !== nextCount) {
          visibleForChat[i] = { ...item, duplicateCount: nextCount }
        }
      }
      for (let i = 0; i < overlayOut.length; i++) {
        const item = overlayOut[i]!
        const nextCount = item.duplicateGroupId ? mergeUpdates.get(item.duplicateGroupId) : undefined
        if (nextCount !== undefined && item.duplicateCount !== nextCount) {
          overlayOut[i] = { ...item, duplicateCount: nextCount }
        }
      }
      for (let i = 0; i < this.chatLog.length; i++) {
        const item = this.chatLog[i]!
        const nextCount = item.duplicateGroupId ? mergeUpdates.get(item.duplicateGroupId) : undefined
        if (nextCount !== undefined && item.duplicateCount !== nextCount) {
          mergedLog ??= this.chatLog.slice()
          mergedLog[i] = { ...item, duplicateCount: nextCount }
        }
      }
    }
    if (visibleForChat.length > 0) {
      if (mergedLog) {
        mergedLog.push(...visibleForChat)
        this.chatLog = this.trimChatLog(mergedLog)
        this.chatTotal += visibleForChat.length
        for (const listener of this.chatListeners) listener()
      } else {
        this.recordChat(visibleForChat)
      }
    } else if (mergedLog) {
      this.chatLog = mergedLog
      for (const listener of this.chatListeners) listener()
    } else if ((mergeUpdates && mergeUpdates.size > 0) || chatMutated) {
      for (const listener of this.chatListeners) listener()
    }
    return overlayOut
  }

  configureDanmakuProcessing(raw: unknown): void {
    const parsed = readDanmakuPreferences(raw)
    if (!parsed) return
    this.danmakuPreferences = parsed
    this.danmakuProcessor.configure(parsed)
    this.notify()
  }

  /**
   * Released messages, oldest first, for the chat list. Bounded: at a busy room this is
   * hundreds of messages a minute, and the list only ever shows the recent ones.
   *
   * Kept out of the snapshot on purpose. Snapshot subscribers re-render the whole page;
   * chat arrives every frame. The chat list subscribes here instead and reads the array.
   */
  chatHistory(): readonly DanmakuMessage[] {
    return this.chatLog
  }

  subscribeChat(listener: () => void): () => void {
    this.chatListeners.add(listener)
    return () => this.chatListeners.delete(listener)
  }

  private recordChat(messages: DanmakuMessage[]): void {
    this.chatLog = this.trimChatLog(this.chatLog.concat(messages))
    this.chatTotal += messages.length
    for (const listener of this.chatListeners) listener()
  }

  /** Messages ever released, including those that have scrolled out of the history. */
  chatCount(): number {
    return this.chatTotal
  }

  /**
   * Park the work that runs on its own: the scheduler, an in-flight run, the danmaku relay.
   *
   * This is what leaving the player page calls, and it is deliberately *not* `dispose`.
   * The session outlives any single mount (`main.tsx` owns it), so a component tearing
   * down must not take the media elements with it — after `engine.dispose()` the runtime
   * map is empty and the next `mount` can only throw `unknown role`. Everything stopped
   * here comes back on the next `boot`, so the page can be left and re-entered.
   */
  suspend(): void {
    this.suspended = true
    this.refreshMatchCapture()
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup()
    this.bufferReconnectPending.clear()
    this.pauseLagBaseline.official = null
    this.pauseLagBaseline.commentary = null
    this.pausedAtMs.official = null
    this.pausedAtMs.commentary = null
    this.suspendLiveDrift(0, false)
    this.cancelManualNudge(false)
    this.stopPlaybackObservation()
    this.resetAutoSwitchObservation(this.monotonicNow(), 0)
    // Remembered so the next boot reconnects it: the room is part of what was loaded.
    const parkedDanmakuRoom = this.danmakuSelection
      ? { ...this.danmakuSelection, canonicalRoom: this.danmakuState.room ?? undefined }
      : this.parkedDanmakuRoom
    const pendingAutoDanmaku = this.pendingAutoDanmaku
    ++this.autoRequestRevision
    this.stopScheduler()
    // `false`: leaving the page is not the manual intervention that revokes auto-apply,
    // so coming back must not report 「手动调整过偏移」 the user never made.
    this.autoSync.cancel(false)
    this.disconnectDanmaku()
    this.parkedDanmakuRoom = parkedDanmakuRoom
    this.pendingAutoDanmaku = pendingAutoDanmaku
  }

  /** Tear the session down for good. Only its owner may call this. */
  dispose(): void {
    if (this.disposed) return
    if (this.activeSyncHold) {
      this.activeSyncHold.forbidResume = true
      this.activeSyncHold.forbidCommit = true
      this.activeSyncHold.abort(false, 'cancelled')
    }
    this.cancelPeerSyncWait(false)
    this.abortReconnectCatchupWait()
    this.clearReconnectCatchup()
    this.bufferReconnectPending.clear()
    this.intentionalExtraLag.official = 0
    this.intentionalExtraLag.commentary = 0
    this.pauseLagBaseline.official = null
    this.pauseLagBaseline.commentary = null
    this.pausedAtMs.official = null
    this.pausedAtMs.commentary = null
    this.castActive = false
    this.liveDrift.resetAll()
    this.drift.clear()
    this.cancelManualNudge(false)
    this.localNudgeOwner = null
    this.rateArbiter.resetAll()
    this.manualInterventionListeners.clear()
    this.stopPlaybackObservation()
    this.releaseStorageSync?.()
    this.releaseFeatures?.()
    this.releaseLoginEvents?.()
    this.releaseDouyinLoginEvent?.()
    this.releaseLiveSeal?.()
    this.releaseMediaReset?.()
    this.releaseRecovered?.()
    this.releaseReadinessDrop?.()
    this.releasePresentable?.()
    this.releaseCameraCropChanges?.()
    this.invalidateOffsetRequests()
    this.autoSwitch.resetAll(this.monotonicNow(), 0)
    this.autoSwitchMutedOfficial = false
    this.disposed = true
    this.releaseBuffer?.()
    for (const timer of this.pictureTimers) clearTimeout(timer)
    for (const cancel of this.pendingQualityWaits) cancel()
    for (const role of SOURCE_ROLES) {
      this.clearRoleErrorRecovery(role)
      this.resetQualityState(role)
      ++this.sourceGeneration[role]
      if (this.engine.getState()[role].descriptor?.url.includes('/buffer/')) void apiClient.stopBuffer(role)
    }
    this.stopScheduler()
    this.disconnectDanmaku()
    this.huyaAccountListeners.clear()
    this.huyaCooldownListeners.clear()
    this.huyaNoticeListeners.clear()
    this.huyaOverlayListeners.clear()
    this.douyuCooldownListeners.clear()
    this.bilibiliCooldownListeners.clear()
    this.douyinCooldownListeners.clear()
    this.sendPendingListeners.clear()
    this.autoSync.dispose()
    for (const job of this.peerAudioJobs.values()) job.abort()
    for (const release of this.sourceAudioSubscriptions.values()) release()
    this.sourceAudioSubscriptions.clear()
    for (const role of SOURCE_ROLES) {
      this.sourceAudio[role].clear()
      this.wakePeerAudio(role)
    }
    this.audioSampler?.dispose()
    this.frameSampler?.dispose()
    this.engine.dispose()
    this.listeners.clear()
  }
}

export function roleName(role: SourceRole): string {
  return role === 'official' ? '画面' : '解说'
}

function maxDefined(a?: number, b?: number): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

function mergeBufferStreamMeta(base: MediaDescriptor, meta?: BufferStreamMetadata): MediaDescriptor {
  if (!meta) return base
  return {
    ...base,
    sourceQuality: meta.quality,
    videoCodec: meta.videoCodec,
    audioCodec: meta.audioCodec,
    ...(meta.qualities !== undefined ? { sourceQualities: structuredClone(meta.qualities) } : {}),
    ...(meta.bufferGeneration !== undefined ? { bufferGeneration: meta.bufferGeneration } : {}),
    ...(meta.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: meta.bufferRetainSeconds } : {}),
    ...(meta.producerId !== undefined ? { producerId: meta.producerId } : {}),
    lowLatency: meta.lowLatency,
    ...(meta.notes !== undefined ? { sourceNotes: [...meta.notes] } : {}),
  }
}

function formatYoutubeFallbackNotice(notice: NonNullable<BufferState['notice']>): string {
  if (notice.fromHeight === notice.toHeight) {
    if (notice.toCodec === 'h264') return `${notice.fromHeight}p 省流编码取流失败，已回退到兼容 H.264 直播流`
    if (notice.toCodec === 'vp9') return `${notice.fromHeight}p 省流编码取流失败，已回退到兼容 VP9 直播流`
    return `${notice.fromHeight}p 省流编码取流失败，已回退到同画质兼容直播流`
  }
  return `${notice.fromHeight}p 取流失败，已回退到 ${notice.toHeight}p`
}

function youtubeFallbackQualityTarget(
  descriptor: MediaDescriptor,
  settings: AppSettings,
): { quality?: string; preferAdaptive?: boolean } {
  const matched = descriptor.sourceQualities?.find(option => option.id === descriptor.sourceQuality)
  if (matched?.height && matched.height > 0) {
    const fps = matched.fps && matched.fps > 0 ? String(matched.fps) : ''
    return {
      quality: `${matched.height}p${fps}`,
      ...(matched.adaptive || matched.height > 1080 ? { preferAdaptive: true } : {}),
    }
  }
  if (descriptor.sourceQuality && /^\d{2,4}p(?:\d{1,3}(?:\.\d+)?)?$/i.test(descriptor.sourceQuality)) {
    return { quality: descriptor.sourceQuality }
  }
  const configured = youtubeResolveQuality(settings)
  return {
    ...(configured.quality ? { quality: configured.quality } : {}),
    ...(configured.preferAdaptive ? { preferAdaptive: true } : {}),
  }
}

function currentBufferedEnd(video: HTMLVideoElement): number | null {
  const { buffered, currentTime } = video
  if (!buffered || buffered.length === 0) return null
  for (let index = 0; index < buffered.length; index += 1) {
    if (currentTime >= buffered.start(index) - 0.25 && currentTime <= buffered.end(index)) {
      return buffered.end(index)
    }
  }
  return null
}

function describeBufferLimit(plan: OffsetPlan): string {
  const clamped = plan.seeks.find(seek => seek.clamped)
  const who = clamped ? roleName(clamped.role) : ''
  const missing = Math.abs(plan.requestedOffset - plan.effectiveOffset)
  return missing >= 0.1
    ? `${who}缓冲不足，还差 ${missing.toFixed(1)} 秒未调完，继续播放等一会儿再试（请勿刷新）`
    : `${who}缓冲不足，未完全调整，继续播放等一会儿再试（请勿刷新）`
}

/** Re-exported so components do not each import from three modules. */
export { SOURCE_ROLES, DEFAULT_SETTINGS, saveSettings, planOffsetChange, scheduleTimeFor }
export type { AppliedRewind, DanmakuMessage, MediaDescriptor, SourceRole }
