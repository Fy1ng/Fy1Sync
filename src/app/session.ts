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
import { DanmakuTimeline, LiveEdgeClock, scheduleTimeFor, type DanmakuMessage } from '../core/danmakuTimeline'
import { isCommercialBreakActive } from '../core/commercialBreak'
import type { MediaDescriptor } from '../core/types'
import { sourceDanmakuRoom } from '../core/sourceDanmaku'
import { MAX_OFFSET_SECONDS, NO_REWIND, SOURCE_ROLES, type AppliedRewind, type SourceRole } from '../core/types'
import {
  clampOffset,
  offsetFromRewind,
  planOffsetChange,
  rewindForOffset,
  seekableRange,
  type OffsetPlan,
} from '../core/syncPlan'
import { MediaEngine, type EngineState } from '../media/mediaEngine'
import type { ActiveProfile } from '../core/activeProfile'
import { AutoSyncController, type AutoSyncPhase, type AutoSyncRunResult } from '../sync/autoSync'
import { PlaybackRateArbiter } from '../sync/playbackRateArbiter'
import { FrameHashSampler, type FrameMeasureRequest, type FrameMeasurement } from '../sync/frameHashSampler'
import type { HashFrame, HashMatch } from '../sync/frameHashCore.mjs'
import { apiClient } from './apiClient'
import type { AppSettings, DanmakuSettings } from './settings'
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, readStoredSettings, saveSettings } from './settings'
import type { ShortcutAction, ShortcutBindings } from './shortcuts'
import type { HuyaSendState } from '../core/huyaMessage'
import { subscribeLoginStateChanged } from '../core/loginEvents'

export type HuyaOverlayEvent =
  | { kind: 'retract'; id: string }
  | { kind: 'upgrade'; id: string; message: DanmakuMessage }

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

export type AppSettingsPatch = Partial<Omit<AppSettings, 'volume' | 'muted' | 'shortcuts' | 'frameHashRegions' | 'danmaku'>> & {
  volume?: Partial<AppSettings['volume']>
  muted?: Partial<AppSettings['muted']>
  shortcuts?: Partial<ShortcutBindings>
  frameHashRegions?: Partial<AppSettings['frameHashRegions']>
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
  return {
    ...base,
    ...patch,
    volume: patch.volume ? { ...base.volume, ...patch.volume } : base.volume,
    muted: patch.muted ? { ...base.muted, ...patch.muted } : base.muted,
    shortcuts,
    frameHashRegions: patch.frameHashRegions ? { ...base.frameHashRegions, ...patch.frameHashRegions } : base.frameHashRegions,
    danmaku: patch.danmaku ? {
      ...base.danmaku,
      ...patch.danmaku,
      filter: patch.danmaku.filter ? { ...base.danmaku.filter, ...patch.danmaku.filter } : base.danmaku.filter,
    } : base.danmaku,
  }
}
import {
  isHevcRendition,
  MAX_HEVC_RECOVERY_ATTEMPTS,
  pickHevcFallbackQuality,
  qualityDisplayLabel,
  waitForHevcPicture,
} from '../media/quality'
import type { HuyaOfficialMatch } from '../../electron/featureContracts'
import type { BufferState } from '../../electron/bufferManager'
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
  LIVE_SMOOTH_CATCHUP_MAX_SECONDS,
  LIVE_SMOOTH_CATCHUP_RATE,
  LIVE_SYNC_MARGIN_SECONDS,
  liveCatchupFloorSeconds,
  liveSyncMarginSeconds,
  liveSyncTarget,
  type LiveSyncTargetOptions,
} from '../media/timebase'
import { createPlaybackProgress, observePlaybackProgress } from '../media/playbackProgress'
import { PlaybackDiagnostics, type PlaybackStallSummary } from '../media/playbackDiagnostics'
import { errorDetails, type ErrorDetails } from '../core/errorDetails'

/** Released danmaku kept for the chat list. */
export const CHAT_HISTORY_LIMIT = 2000

export type PlaybackRecovery =
  | { kind: 'stall'; driftSeconds: number | null }
  | { kind: 'reconnect'; driftSeconds: number | null }
  | {
      kind: 'align-live-lag'
      reason: 'offset-out-of-range' | 'buffer-limit' | 'no-match' | 'align-failed'
      gapSeconds: number | null
      behindSeconds: number
    }

/** What a component sees. Plain data, replaced wholesale on every change. */
export interface SessionSnapshot {
  media: EngineState
  settings: AppSettings
  transientMuted: Readonly<Partial<Record<SourceRole, boolean>>>
  danmakuPreferences: DanmakuPreferences
  pipPresentationReduced: boolean
  pipAudioOwner: 'main' | 'pip' | 'pending'
  appliedRewind: AppliedRewind
  /** Offset the two sources currently carry, derived from `appliedRewind`. */
  offsetSeconds: number
  /** Offset the slider is showing, which may be ahead of what was achieved. */
  requestedOffsetSeconds: number
  lastPlan: OffsetPlan | null
  autoSync: {
    /** Playback can start before both sources have enough data for synchronization. */
    ready: boolean
    phase: AutoSyncPhase
    authorized: boolean
    lastResult: AutoSyncRunResult | null
    /** Seconds until the scheduler's next run; null when it is off. */
    nextRunInSeconds: number | null
  }
  /** Which slot each role occupies. Swapping these never remounts an element. */
  mainRole: SourceRole
  playing: boolean
  /** True while smoothly accelerating at 1.25x to catch up to the buffered live tail. */
  liveCatchingUp: boolean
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
  measureFrames?: (request: FrameMeasureRequest) => Promise<FrameMeasurement>
  now?: () => number
  /** Timestamp domain used by injected recognition outcomes. */
  readingClock?: () => number
}

const MAX_NOTICES = 6
const FRAME_MATCH_WINDOW_SECONDS = 9
/** Extended matching window matching the worker's 75 s frame history horizon after live-edge jumps. */
const POST_LIVE_SYNC_MATCH_WINDOW_SECONDS = 75
const PROXY_INSTABILITY_WINDOW_MS = 120_000
const PROXY_INSTABILITY_THRESHOLD = 2
const BUFFER_REVIVAL_COOLDOWN_MS = 2_500
/** How long a loaded source may play without presenting a frame before it is reported. */
const PICTURE_TIMEOUT_MS = 15_000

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

function extractPipAudioOwner(raw: unknown): 'main' | 'pip' | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as { phase?: unknown; audioOwner?: unknown }
  if (value.audioOwner === 'pip' || value.audioOwner === 'main') return value.audioOwner
  if (value.phase === 'closed' || value.phase === 'failed') return 'main'
  return null
}

export class Session {
  private frameSampler: FrameHashSampler | null = null
  private frameStatus = '两路载入后开始积累共同画面'
  get frameSyncStatus(): string { return this.frameStatus }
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
  private readonly measureFramesOverride?: (request: FrameMeasureRequest) => Promise<FrameMeasurement>
  private settingsValue: AppSettings
  private readonly storage: SessionOptions['storage']
  private readonly now: () => number
  private readonly listeners = new Set<(snapshot: SessionSnapshot) => void>()

  private applied: AppliedRewind = { ...NO_REWIND }
  private requestedOffset = 0
  private planValue: OffsetPlan | null = null
  private mainRoleValue: SourceRole = 'official'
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
  private sourceGeneration: Record<SourceRole, number> = { official: 0, commentary: 0 }
  private offsetBoundary = 0
  private offsetDrain: Promise<void> | null = null
  private pendingOffset: { target: number; boundary: number; finish: Array<(plan: OffsetPlan) => void>; fail: Array<(error: unknown) => void> } | null = null
  private automaticSeek: { done: Promise<boolean>; capture: () => void } | null = null
  private interruptedAutomaticSeek: typeof this.automaticSeek = null
  private activeLiveSeek: { done: Promise<unknown>; capture: () => void } | null = null
  private interruptedLiveSeek: typeof this.activeLiveSeek = null
  private releaseBuffer: (() => void) | undefined
  private releaseFeatures: (() => void) | undefined
  private releaseStorageSync: (() => void) | undefined
  private releaseLiveSeal: (() => void) | undefined
  private releaseRecovered: (() => void) | undefined
  private readonly liveSealAt: Record<SourceRole, { tail: number; at: number } | null> = { official: null, commentary: null }
  private readonly bufferReloadRequired = new Set<SourceRole>()
  private danmakuPreferences: DanmakuPreferences = { ...DEFAULT_DANMAKU_PREFERENCES }
  private readonly danmakuProcessor = new DanmakuProcessor()
  private playbackDrain: Promise<unknown> = Promise.resolve()
  private playbackPending = 0
  private liveCatchup: {
    roles: SourceRole[]
    completedRoles: SourceRole[]
    generations: Record<SourceRole, number>
    preserveAlignment: boolean
    startedAt: number
    timer: ReturnType<typeof setInterval>
  } | null = null
  private syncingLiveForAlign = false
  private pipPresentationReduced = false
  private pipAudioOwnerValue: 'main' | 'pip' | 'pending' = hasDesktopBridge() ? 'pending' : 'main'
  private pipStateRevision = 0
  private pipStateSettled = !hasDesktopBridge()
  private readonly pendingQualityWaits = new Set<() => void>()
  private readonly revivingBuffer = new Set<SourceRole>()
  private readonly lastBufferRevivalAt: Record<SourceRole, number> = { official: -Infinity, commentary: -Infinity }
  private readonly pendingCodecFallbackRemount = new Set<SourceRole>()
  private readonly proxyInstabilityAt: Record<SourceRole, number[]> = { official: [], commentary: [] }
  private huyaFallbackPromptValue: SessionSnapshot['huyaFallbackPrompt'] = null
  private readonly dismissedHuyaPrompts = new Set<string>()
  private readonly queriedHuyaPrompts = new Set<string>()
  private chatLog: DanmakuMessage[] = []
  private chatTotal = 0
  private readonly chatListeners = new Set<() => void>()
  private selfBilibiliIdentity: { room: string; uid: string; inFlight: boolean } | null = null
  private readonly echoedBilibiliDmids = new Set<string>()
  private readonly observedBilibiliDmids = new Set<string>()
  private readonly bilibiliEchoListeners = new Set<(event: { room: string; dmid: string }) => void>()
  private huyaAccountEpochValue: number | null = null
  private huyaNextAllowedAtValue: number | null = null
  private huyaAccountSessionId = 0
  private huyaIdentityUid: string | null = null
  private huyaRoomNotice: { room: string; roomGeneration: number; accountSessionId: number; notice: import('../core/huyaMessage').HuyaMessageOutcome & { detail?: ErrorDetails } } | null = null
  private releaseLoginEvents: (() => void) | null = null
  private readonly huyaAccountListeners = new Set<(epoch: number) => void>()
  private readonly huyaCooldownListeners = new Set<(nextAllowedAt: number | null) => void>()
  private readonly huyaNoticeListeners = new Set<() => void>()
  private readonly huyaOverlayListeners = new Set<(event: HuyaOverlayEvent) => void>()
  private readonly pendingImmediateOverlay: DanmakuMessage[] = []
  private readonly pendingHuyaSends = new Map<string, PendingHuyaSend>()
  private readonly huyaDeliveryToLocal = new Map<number, { localId: string; accountEpoch: number }>()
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
  private observationRevision = { official: 0, commentary: 0 }
  private reconnectPending = false
  private readonly changingSources = new Set<SourceRole>()
  private snapshotValue: SessionSnapshot
  private notifyQueued = false
  private disposed = false

  constructor(options: SessionOptions = {}) {
    this.engine = options.engine ?? new MediaEngine()
    this.storage = options.storage
    this.now = options.now ?? (() => Date.now())
    this.settingsValue = loadSettings(this.storage)
    this.filter = compileDanmakuFilter(this.settingsValue.danmaku.filter)
    this.measureFramesOverride = options.measureFrames
    this.rateArbiter = new PlaybackRateArbiter((role, rate) => {
      this.engine.element(role).playbackRate = rate
    })
    this.autoSync = new AutoSyncController(
      {
        measureFrames: request => {
          if (this.measureFramesOverride) return this.measureFramesOverride(request)
          this.refreshFrameCapture()
          return this.frameSampler?.measure(request) ?? Promise.resolve({
            samples: { official: 0, commentary: 0 }, message: '画面匹配尚未就绪，请保持两路视频播放',
          })
        },
        sample: async () => {},
        snapshot: (role) => this.engine.snapshot(role),
        canStart: () => !this.liveCatchup && SOURCE_ROLES.every(role => this.isSyncReady(role)),
        canRunSilent: () => !this.liveCatchup && !SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role)),
        liveCeiling: role => this.roleLiveTarget(role),
        hasProfile: () => true,
        seek: (role, target) => this.seekAutomatically(role, target, false),
        seekManual: (role, target) => this.seekAutomatically(role, target, true),
        setPlaybackRate: (role, rate) => { this.rateArbiter.setLocalNudge(role, rate) },
        playbackState: role => this.engine.playbackSample(role),
        onAppliedRewind: rewind => {
          this.applied = { ...rewind }
          this.requestedOffset = offsetFromRewind(rewind)
          this.notify()
        },
        now: this.now,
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
    })
    this.releaseRecovered = this.engine.onRecovered(role => {
      if (this.disposed) return
      const video = this.engine.element(role)
      if (this.playingValue && video.paused && !video.ended) {
        void video.play().catch(() => {})
      } else if (!this.playingValue && this.playbackIntentRevision > 0 && !video.paused) {
        try { video.pause() } catch { /* ignore */ }
      }
    })
    this.engine.subscribe(() => {
      if (this.pendingAutoDanmaku && !this.suspended && !this.changingSources.has(this.autoDanmakuRole())) this.syncAutoDanmaku()
      for (const role of SOURCE_ROLES) this.maybeReviveLocalBuffer(role)
      this.refreshFrameCapture()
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
      const previousState = this.bufferStates[state.role]
      const previousNotice = previousState?.notice
      const notice = state.notice
      const isNewFallback = notice?.code === 'youtube-adaptive-fallback'
        && (previousNotice?.code !== notice.code || previousNotice.fromHeight !== notice.fromHeight
          || previousNotice.toHeight !== notice.toHeight)
      if (isNewFallback && notice) {
        this.notice('warn', `${notice.fromHeight}p 取流失败，已回退到 ${notice.toHeight}p`)
        const current = this.engine.getState()[state.role].descriptor
        if (current?.kind === 'hls' && current.url.includes('/buffer/')) {
          this.pendingCodecFallbackRemount.add(state.role)
        }
      }
      this.bufferStates = { ...this.bufferStates, [state.role]: state }
      if (state.state === 'reconnecting' || state.state === 'stalled' || state.state === 'failed') {
        this.bufferReloadRequired.add(state.role)
      } else if (state.state === 'stopped') {
        this.bufferReloadRequired.delete(state.role)
      }
      if (previousState?.state === 'ready' && (state.state === 'reconnecting' || state.state === 'stalled')) {
        this.recordProxyInstability(state.role)
      }
      const meta = state.stream
      const busyOrChanging = this.qualityBusy[state.role] || this.changingSources.has(state.role)
      if (busyOrChanging) {
        if ((state.url && state.url.includes('/buffer/')) || meta) {
          const prev = this.deferredBufferEvent[state.role]
          const prevGen = prev?.stream?.bufferGeneration
          const nextGen = meta?.bufferGeneration
          if (prevGen === undefined || nextGen === undefined || nextGen >= prevGen) {
            const mergedUrl = state.url && state.url.includes('/buffer/') ? state.url : prev?.url
            this.deferredBufferEvent[state.role] = structuredClone({
              ...state,
              ...(mergedUrl !== undefined ? { url: mergedUrl } : {}),
            })
            // If a strictly newer buffer generation arrived while an in-flight HEVC picture wait
            // is running on an older generation, abort that wait immediately so it cannot time out
            // and trigger a stale fallback switch over the already-live newer generation.
            const mountedGen = this.engine.getState()[state.role].descriptor?.bufferGeneration
            if (nextGen !== undefined && mountedGen !== undefined && nextGen > mountedGen) {
              this.hevcRecoveryAbort[state.role]?.abort()
            }
          }
        }
      } else {
        const applied = this.applyBufferSyncEvent(state.role, state)
        if (!applied) {
          if (state.state === 'ready' && this.pendingCodecFallbackRemount.delete(state.role)) {
            const descriptor = this.sourceDescriptor(state.role)
            if (descriptor) void this.reviveLocalBuffer(state.role, descriptor)
          } else {
            this.maybeReviveLocalBuffer(state.role)
          }
        }
      }
      this.notify()
    })
    this.autoSync.onPhaseChange(phase => {
      const result = this.autoSync.result
      this.resetPlaybackObservation()
      if (phase === 'done' && result?.applied && !result.failure && !result.dryRun) {
        this.playbackRecovery = null
      } else if (phase === 'failed' && result && !result.dryRun && result.failure?.kind !== 'cancelled') {
        const liveRecovery = this.computeAlignLiveRecovery(result)
        if (liveRecovery) this.playbackRecovery = liveRecovery
        else if (this.playbackRecovery?.kind === 'align-live-lag') this.playbackRecovery = null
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
        const value = event.data as { phase?: unknown; options?: { lowPower?: unknown } }
        this.setPresentationReduced(value.phase === 'ready' && value.options?.lowPower === true)
        const owner = extractPipAudioOwner(event.data)
        if (owner !== null) {
          this.pipStateRevision += 1
          this.setPipAudioOwner(owner)
        }
      } else if (event.topic === 'huya-account' && event.data && typeof event.data === 'object') {
        const epoch = (event.data as { accountEpoch?: unknown }).accountEpoch
        if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 1) {
          this.advanceHuyaAccountEpoch(epoch)
        }
      }
    })
    this.releaseLoginEvents = subscribeLoginStateChanged(({ platforms, action }) => {
      if (this.disposed) return
      if (!platforms || platforms.includes('huya')) {
        if (action === 'logout') {
          this.huyaAccountSessionId++
          this.huyaIdentityUid = null
          this.clearHuyaRoomNotice()
        }
      }
    })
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
    return {
      media,
      settings: this.settingsValue,
      transientMuted: { ...this.transientMuted },
      danmakuPreferences: { ...this.danmakuPreferences },
      pipPresentationReduced: this.pipPresentationReduced,
      pipAudioOwner: this.pipAudioOwnerValue,
      appliedRewind: { ...this.applied },
      offsetSeconds: offsetFromRewind(this.applied),
      requestedOffsetSeconds: this.requestedOffset,
      lastPlan: this.planValue,
      autoSync: {
        ready: SOURCE_ROLES.every(role => this.isSyncReady(role)),
        phase: this.autoSync.phase,
        authorized: this.autoSync.autoApplyAuthorized,
        lastResult: this.autoSync.result,
        nextRunInSeconds:
          this.schedulerDeadline === null
            ? null
            : Math.max(0, Math.round((this.schedulerDeadline - this.now()) / 1000)),
      },
      mainRole: this.mainRoleValue,
      playing: this.playingValue,
      liveCatchingUp: this.liveCatchup !== null,
      liveSyncingForAlign: this.syncingLiveForAlign,
      danmaku: { ...this.danmakuState, pending: stats.pending, dropped: stats.expired },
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
    if (!active) {
      this.cancelPeerSyncWait(false)
      this.rateArbiter.clearPeerGroupRate()
    }
    this.refreshFrameCapture()
    this.notify()
  }

  setPeerFollowRate(rate: number): void {
    if (this.disposed) return
    this.rateArbiter.setPeerGroupRate(rate)
  }

  clearPeerFollowRate(): void {
    this.rateArbiter.clearPeerGroupRate()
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
    const { generation: attachmentGeneration, discontinuities, seekRevision } = this.engine.playbackRevisions(refRole)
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
      mediaTimelineEpoch: `${refRole}:${sourceGeneration}:${attachmentGeneration}:${discontinuities}`,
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

  private refreshFrameCapture(): void {
    const media = this.engine.getState()
    const dualReady = SOURCE_ROLES.every(role => media[role].status === 'ready')
    const peerRef = this.peerSyncActive ? this.peerReferenceRole() : null
    if (this.disposed || typeof Worker === 'undefined' || (!dualReady && !this.peerSyncActive)) {
      this.frameSampler?.dispose()
      this.frameSampler = null
      return
    }
    // Keep the worker through short stalls and while the other role is being loaded.
    if (this.frameSampler || (!dualReady && !peerRef)) return
    this.frameSampler = new FrameHashSampler({
      video: role => this.engine.element(role),
      revision: role => {
        const { observationRevision, generation, discontinuities, seekRevision } = this.engine.playbackRevisions(role)
        return { sourceGeneration: this.sourceGeneration[role], observationRevision, continuity: `${generation}:${discontinuities}`, seekRevision }
      },
      activeRoles: () => {
        const current = this.engine.getState()
        if (SOURCE_ROLES.every(role => current[role].status === 'ready')) return SOURCE_ROLES
        if (!this.peerSyncActive) return []
        const ref = this.peerReferenceRole()
        return ref ? [ref] : []
      },
      config: () => ({ regions: this.settingsValue.frameHashRegions, masks: this.settingsValue.frameHashMasks }),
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
      onStatus: status => { this.frameStatus = status; this.notify() },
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
    void this.reviveLocalBuffer(role, descriptor)
  }

  private async reviveLocalBuffer(role: SourceRole, descriptor: MediaDescriptor): Promise<void> {
    if (this.revivingBuffer.has(role) || this.disposed) return
    const previousUrl = this.engine.getState()[role].descriptor?.url
    if (previousUrl && previousUrl !== descriptor.url) {
      // Cross-generation URL rotation supersedes any in-flight HEVC picture wait on the old URL.
      this.cancelHevcRecovery(role)
      ++this.qualityOp[role]
    }
    const generation = this.sourceGeneration[role]
    const intent = this.playbackIntentRevision
    const shouldPlayBefore = this.playingValue
    this.revivingBuffer.add(role)
    this.bufferReloadRequired.delete(role)
    this.lastBufferRevivalAt[role] = this.now()
    this.cancelLiveCatchup(false)
    this.autoSync.cancel(false)
    this.rateArbiter.resetRole(role)
    try {
      await this.engine.load(role, descriptor)
      if (this.disposed || generation !== this.sourceGeneration[role]) return
      // Reloading the local buffer returns this role to its live edge, so clear its prior rewind.
      this.applied = { ...this.applied, [role]: 0 }
      this.requestedOffset = offsetFromRewind(this.applied)
      this.liveSealAt[role] = null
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
      this.flushDeferredBufferEvent(role)
    }
  }

  private applyBufferSyncEvent(role: SourceRole, state: BufferState): boolean {
    if (this.revivingBuffer.has(role)) {
      if ((state.url && state.url.includes('/buffer/')) || state.stream) {
        const prev = this.deferredBufferEvent[role]
        const prevGen = prev?.stream?.bufferGeneration
        const nextGen = state.stream?.bufferGeneration
        if (prevGen === undefined || nextGen === undefined || nextGen >= prevGen) {
          this.deferredBufferEvent[role] = structuredClone(state)
        }
      }
      return true
    }
    const currentDesc = this.engine.getState()[role].descriptor
    if (!currentDesc || !currentDesc.url.includes('/buffer/')) return false
    const meta = state.stream
    // Never regress to an older buffer generation than the currently mounted descriptor.
    if (meta?.bufferGeneration !== undefined && currentDesc.bufferGeneration !== undefined
      && meta.bufferGeneration < currentDesc.bufferGeneration) {
      return false
    }
    const rotatedBufferUrl = Boolean(state.url && state.url.includes('/buffer/') && currentDesc.url !== state.url)
    if (rotatedBufferUrl && state.url) {
      const nextDesc: MediaDescriptor = {
        ...currentDesc,
        url: state.url,
        ...(meta ? {
          sourceQuality: meta.quality,
          videoCodec: meta.videoCodec,
          audioCodec: meta.audioCodec,
          ...(meta.qualities !== undefined ? { sourceQualities: structuredClone(meta.qualities) } : {}),
          ...(meta.bufferGeneration !== undefined ? { bufferGeneration: meta.bufferGeneration } : {}),
          ...(meta.notes !== undefined ? { sourceNotes: [...meta.notes] } : {}),
        } : {}),
      }
      void this.reviveLocalBuffer(role, nextDesc)
      return true
    }
    const metadataChanged = Boolean(meta && (
      meta.quality !== currentDesc.sourceQuality
      || meta.videoCodec !== currentDesc.videoCodec
      || meta.audioCodec !== currentDesc.audioCodec
      || (meta.bufferGeneration !== undefined && meta.bufferGeneration !== currentDesc.bufferGeneration)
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
        ...(meta.notes !== undefined ? { sourceNotes: [...meta.notes] } : {}),
      })
      return true
    }
    return false
  }

  private flushDeferredBufferEvent(role: SourceRole): void {
    // Check busy/changing guards BEFORE popping so endSourceChange() while qualityBusy is still
    // true never wipes a newly arrived rotation event before releaseQualityBusy() can flush it.
    if (this.disposed || this.qualityBusy[role] || this.changingSources.has(role) || this.revivingBuffer.has(role)) return
    const deferred = this.deferredBufferEvent[role]
    if (!deferred) return
    this.deferredBufferEvent[role] = null
    this.applyBufferSyncEvent(role, deferred)
  }

  private acquireQualityBusy(role: SourceRole, opId: number): boolean {
    if (this.qualityBusy[role]) return false
    this.qualityBusyOwner[role] = opId
    this.qualityBusy = { ...this.qualityBusy, [role]: true }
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
  }

  private resetQualityState(role: SourceRole): void {
    this.cancelHevcRecovery(role)
    ++this.qualityOp[role]
    this.deferredBufferEvent[role] = null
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
    void apiClient.feature('findHuyaOfficialStream', {
      platform: descriptor.platform,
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
    this.startPlaybackObservation()
    void apiClient.feature('getDanmakuFeatures', undefined).then(result => {
      if (!this.disposed && result?.ok) this.configureDanmakuProcessing(result.value.preferences)
    })
    if (hasDesktopBridge()) {
      if (!this.pipStateSettled && this.pipAudioOwnerValue !== 'pending') {
        this.pipAudioOwnerValue = 'pending'
        this.notify()
      }
      const pipRequestRevision = ++this.pipStateRevision
      void apiClient.feature('getEnhancedPip', undefined).then(result => {
        if (this.disposed || pipRequestRevision !== this.pipStateRevision) return
        this.pipStateSettled = true
        if (result?.ok) this.applyPipState(result.value, 'main')
        else this.setPipAudioOwner('main')
      }).catch(() => {
        if (!this.disposed && pipRequestRevision === this.pipStateRevision) {
          this.pipStateSettled = true
          this.setPipAudioOwner('main')
        }
      })
    } else if (this.pipAudioOwnerValue === 'pending') {
      this.pipStateSettled = true
      this.setPipAudioOwner('main')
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
    this.settingsValue = next
    if (filterChanged) this.filter = compileDanmakuFilter(next.danmaku.filter)
    if (audioChanged) this.applyAudioSettings()
    if (syncConfigChanged) {
      this.autoSync.configure({
        schedulerIntervalSeconds: next.autoSyncIntervalSeconds,
        seekThresholdSeconds: next.seekThresholdSeconds,
      })
    }
    if (regionsChanged) {
      this.autoSync.cancel(false)
      this.frameSampler?.dispose()
      this.frameSampler = null
      this.refreshFrameCapture()
    }
  }

  updateSettings(patch: AppSettingsPatch): void {
    if (patch.recognitionMode !== undefined || patch.frameHashRegions || patch.frameHashMasks) {
      this.autoSync.cancel(false)
      this.frameSampler?.dispose()
      this.frameSampler = null
    }
    this.persistSettingsPatch(patch)
    this.refreshFrameCapture()
    this.notify()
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

  setVolume(role: SourceRole, volume: number): void {
    const clamped = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0
    // Dragging to zero is a mute and raising from zero is an unmute. Persist the user's
    // intent while preserving any active session-level transient mute (e.g. LAN cast).
    this.updateSettings({ volume: { [role]: clamped }, muted: { [role]: clamped === 0 } })
    this.applyRoleAudio(role)
  }

  setMuted(role: SourceRole, muted: boolean): void {
    this.updateSettings({ muted: { [role]: muted } })
    this.applyRoleAudio(role)
  }

  private isPersistedAudible(role: SourceRole): boolean {
    return !this.settingsValue.muted[role] && this.settingsValue.volume[role] > 0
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
    this.applyRoleAudio(role)
    this.notify()
  }

  private applyRoleAudio(role: SourceRole): void {
    const volume = this.settingsValue.volume[role]
    const effectiveMuted = this.transientMuted[role] ?? this.settingsValue.muted[role]
    const element = this.engine.element(role)
    const state = this.engine.getState()[role]
    if (element.volume !== volume || state.volume !== volume) {
      this.engine.setVolume(role, volume, { preserveMuted: true })
    }
    if (element.muted !== effectiveMuted || state.muted !== effectiveMuted) {
      this.engine.setMuted(role, effectiveMuted)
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

  beginSourceChange(role: SourceRole): number {
    this.cancelLiveCatchup()
    this.invalidateAutomaticWork(role)
    this.resetQualityState(role)
    this.changingSources.add(role)
    this.disconnectAutoDanmakuForChange(role)
    return ++this.sourceGeneration[role]
  }
  endSourceChange(role: SourceRole, generation: number): void {
    if (generation !== this.sourceGeneration[role] || !this.changingSources.delete(role)) return
    this.syncAutoDanmaku()
    this.resetPlaybackObservation()
    this.notify()
    this.flushDeferredBufferEvent(role)
  }
  sourceRevision(role: SourceRole): number { return this.sourceGeneration[role] }

  async loadSource(
    role: SourceRole,
    descriptor: MediaDescriptor,
    options?: { skipHevcRecovery?: boolean; preserveQualityOp?: boolean },
  ): Promise<void> {
    this.cancelLiveCatchup()
    this.invalidateOffsetRequests()
    this.invalidateAutomaticWork(role)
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
    this.disconnectAutoDanmakuForChange(role)
    try {
      const usesBuffer = descriptor.url.includes('/buffer/')
      if (!usesBuffer) {
        await apiClient.stopBuffer(role)
        if (generation !== this.sourceGeneration[role] || this.disposed) return
        this.bufferStates = { ...this.bufferStates, [role]: null }
      }
      if (generation !== this.sourceGeneration[role] || this.disposed) return
      await this.engine.load(role, descriptor)
      if (generation !== this.sourceGeneration[role] || this.disposed) return
      const state = this.engine.getState()[role]
      if (state.status === 'error') {
        this.notice('error', `${roleName(role)}载入失败：${state.error?.message ?? '未知错误'}`, state.error)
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
      } else {
        this.watchPicture(role, generation)
      }
      this.applyAudioSettings()
      this.notify()
    } finally { this.endSourceChange(role, generation) }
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
        this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
        return
      }

      let activeQualities = activeDesc.sourceQualities ?? []
      let mounted = false
      if (!this.acquireQualityBusy(role, opId)) return
      try {
        while (switchesMade < MAX_HEVC_RECOVERY_ATTEMPTS) {
          const nextTarget = pickHevcFallbackQuality(activeQualities, failedIds)
          if (!nextTarget) break
          switchesMade++
          const switched = await apiClient.switchQuality(role, nextTarget)
          if (!stillCurrent()) return
          if (!switched.ok || !switched.value.ok) {
            failedIds.add(nextTarget)
            continue
          }
          const nextStream = switched.value.stream
          if (nextStream.qualities?.length) activeQualities = nextStream.qualities
          if (nextStream.quality !== nextTarget) failedIds.add(nextTarget)
          if (nextStream.quality && failedIds.has(nextStream.quality) && nextStream.url === activeDesc.url) {
            failedIds.add(nextTarget)
            continue
          }
          const wasPlaying = !this.engine.element(role).paused
          const replacement: MediaDescriptor = {
            ...activeDesc,
            url: nextStream.url,
            kind: nextStream.kind,
            label: nextStream.label,
            sourceQualities: nextStream.qualities,
            sourceQuality: nextStream.quality,
            videoCodec: nextStream.videoCodec,
            audioCodec: nextStream.audioCodec,
            bufferGeneration: nextStream.bufferGeneration,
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
        if (stillCurrent()) {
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
    this.cancelLiveCatchup()
    this.invalidateOffsetRequests()
    this.invalidateAutomaticWork(role)
    this.resetQualityState(role)
    this.rateArbiter.resetRole(role)
    this.liveSealAt[role] = null
    this.bufferReloadRequired.delete(role)
    ++this.sourceGeneration[role]
    this.changingSources.delete(role)
    this.disconnectAutoDanmakuForChange(role, false)
    void apiClient.stopBuffer(role)
    this.bufferStates = { ...this.bufferStates, [role]: null }
    this.engine.unload(role)
    if (reevaluateDanmaku) this.syncAutoDanmaku()
    this.applied = { ...this.applied, [role]: 0 }
    this.requestedOffset = offsetFromRewind(this.applied)
    this.notify()
  }

  /** Restart just one producer, then make at most one explicit synchronization attempt. */
  async changeSourceQuality(role: SourceRole, quality: string): Promise<void> {
    const descriptor = this.sourceDescriptor(role)
    const requested = descriptor?.sourceQualities?.find(option => option.id === quality)
    if (this.qualityBusy[role] || !descriptor || !requested || descriptor.sourceQuality === quality) return
    // Cancel any in-flight initial HEVC check before taking ownership of this role's switch.
    this.cancelHevcRecovery(role)
    const opId = ++this.qualityOp[role]
    // Defer invalidating autoSync/playback until the switch actually produces a new buffer generation.
    const initialGeneration = this.sourceGeneration[role]
    const intent = this.playbackIntentRevision
    const wasPlaying = !this.engine.element(role).paused
    if (!this.acquireQualityBusy(role, opId)) return
    let ownsBusy = true
    const releaseBusy = () => {
      if (!ownsBusy) return
      ownsBusy = false
      this.releaseQualityBusy(role, opId, true)
    }
    try {
      const response = await apiClient.switchQuality(role, quality)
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
        this.engine.patchDescriptor(role, {
          sourceQualities: stream.qualities,
          sourceQuality: stream.quality,
          videoCodec: stream.videoCodec,
          audioCodec: stream.audioCodec,
          bufferGeneration: stream.bufferGeneration,
        })
        releaseBusy()
        this.notice('warn', fallbackNoticeFor(stream) ?? '所选画质不可用，已保持当前清晰度')
        return
      }
      // A new buffer generation is replacing this role: invalidate prior timing evidence now.
      this.invalidateAutomaticWork(role)
      const attach = async (source: typeof stream) => {
        const replacement: MediaDescriptor = {
          ...descriptor,
          url: source.url,
          kind: source.kind,
          label: source.label,
          sourceQualities: source.qualities,
          sourceQuality: source.quality,
          videoCodec: source.videoCodec,
          audioCodec: source.audioCodec,
          bufferGeneration: source.bufferGeneration,
          sourceRoom: source.sourceRoom ?? descriptor.sourceRoom,
          danmakuRoom: source.danmakuRoom ?? descriptor.danmakuRoom,
          sourceChannel: source.channel ?? descriptor.sourceChannel,
        }
        await this.loadSource(role, replacement, { skipHevcRecovery: true, preserveQualityOp: true })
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

      const hasNewerDeferred = (gen?: number): boolean => {
        const pendingDeferred = this.deferredBufferEvent[role]
        const deferredGen = pendingDeferred?.stream?.bufferGeneration
        return Boolean(deferredGen !== undefined && gen !== undefined && deferredGen > gen)
      }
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
          if (switchesMade >= MAX_HEVC_RECOVERY_ATTEMPTS) {
            this.notice('warn', `${platformLabel}所选画质未正常出画，请切换清晰度或重新载入`)
            return
          }
          let activeQualities = activeStream.qualities ?? descriptor.sourceQualities ?? []
          let recoveredStream: typeof stream | undefined
          while (switchesMade < MAX_HEVC_RECOVERY_ATTEMPTS) {
            const preferred = switchesMade === 0 ? descriptor.sourceQuality : undefined
            const nextTarget = pickHevcFallbackQuality(activeQualities, failedHevcIds, preferred)
            if (!nextTarget) break
            switchesMade++
            const restored = await apiClient.switchQuality(role, nextTarget)
            if (!current()) return
            if (!restored.ok || !restored.value.ok) {
              failedHevcIds.add(nextTarget)
              continue
            }
            const nextStream = restored.value.stream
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
          if (!recoveredStream) {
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
      if (hasNewerDeferred(activeStream.bufferGeneration)) {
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

  swapRoles(): void {
    this.mainRoleValue = this.mainRoleValue === 'official' ? 'commentary' : 'official'
    this.notify()
  }

  setMainRole(role: SourceRole): void {
    if (this.mainRoleValue === role) return
    this.mainRoleValue = role
    this.notify()
  }

  // ---------------------------------------------------------------- playback

  async setPlaying(playing: boolean): Promise<void> {
    this.cancelPeerSyncWait(false)
    if (!playing) {
      this.cancelLiveCatchup()
      this.emitManualIntervention('pause')
    }
    ++this.playbackIntentRevision
    this.playingValue = playing
    await this.engine.setPlaying(playing)
    const state = this.engine.getState()
    // An autoplay refusal leaves the element paused; reporting "playing" would leave the
    // button in a state the user cannot correct.
    const stuck = SOURCE_ROLES.filter(
      (role) => state[role].status === 'ready' && state[role].paused,
    )
    if (playing && stuck.length > 0) this.playingValue = false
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
      ...(includeSealPhase ? { sealElapsedSeconds: this.sealElapsedSeconds(role, bufferedEnd, seekableEnd) } : {}),
    }
  }

  /** Real buffered live target for one role; null for VOD or unready media. */
  roleLiveTarget(role: SourceRole): number | null {
    const snap = this.engine.snapshot(role)
    if (!snap?.ready || snap.timebase.kind !== 'live') return null
    return liveSyncTarget(snap.timebase, this.liveTargetOptions(role, snap.currentTime, true))
  }

  private canSmoothCatchupRole(role: SourceRole, gapSeconds: number): boolean {
    if (gapSeconds <= 0.15 || gapSeconds > LIVE_SMOOTH_CATCHUP_MAX_SECONDS) return false
    const state = this.engine.getState()[role]
    const video = this.engine.element(role)
    const options = this.liveTargetOptions(role, video.currentTime, false)
    const bufferedEnd = options.bufferedEnd ?? null
    const floor = liveCatchupFloorSeconds(options)
    return state.status === 'ready' && !video.paused && !video.seeking && !video.ended
      && video.readyState >= 3 && bufferedEnd !== null && bufferedEnd - video.currentTime > floor + 0.25
  }

  private canSmoothCatchup(roles: SourceRole[], gapSeconds: number): boolean {
    return roles.length > 0 && roles.every(role => this.canSmoothCatchupRole(role, gapSeconds))
  }

  private startLiveCatchup(roles: SourceRole[], preserveAlignment: boolean): void {
    this.cancelLiveCatchup(false)
    this.playbackRecovery = null
    this.resetPlaybackObservation()
    if (preserveAlignment) {
      this.autoSync.cancel(false)
      ++this.autoRequestRevision
    } else {
      this.autoSync.cancel(true)
      ++this.autoRequestRevision
      this.invalidateOffsetRequests()
    }
    this.rateArbiter.setLiveCatchup(roles, LIVE_SMOOTH_CATCHUP_RATE)
    const startedAt = this.now()
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    const timer = setInterval(() => this.tickLiveCatchup(), 80)
    this.liveCatchup = { roles: [...roles], completedRoles: [], generations, preserveAlignment, startedAt, timer }
    this.notify()
  }

  private tickLiveCatchup(): void {
    const active = this.liveCatchup
    if (!active || this.disposed) { this.cancelLiveCatchup(); return }
    const now = this.now()
    if (now - active.startedAt > 25_000) {
      this.finishLiveCatchup(false)
      return
    }
    if (active.preserveAlignment) {
      const invalid = active.roles.some(role => {
        const video = this.engine.element(role)
        return this.sourceGeneration[role] !== active.generations[role]
          || video.paused || video.seeking || video.ended
      })
      if (invalid) {
        this.finishLiveCatchup(false)
        return
      }
      let starved = false
      const gaps = active.roles.map(role => {
        const video = this.engine.element(role)
        // Omit `currentTime` so the static anchor stays pinned to `bufferedEnd - margin`
        // and seal-phase extrapolation never compounds on top of playhead progress.
        const options = this.liveTargetOptions(role, null, true)
        const bufferedEnd = options.bufferedEnd ?? null
        const floor = liveCatchupFloorSeconds(options)
        if (bufferedEnd === null || bufferedEnd - video.currentTime <= floor) {
          starved = true
          return 0
        }
        const snap = this.engine.snapshot(role)
        const effectiveTarget = snap?.ready && snap.timebase.kind === 'live'
          ? liveSyncTarget(snap.timebase, options)
          : null
        if (effectiveTarget === null) return 0
        return Math.max(0, effectiveTarget - video.currentTime)
      })
      const remaining = Math.min(...gaps)
      if (remaining <= 0.05 || starved) this.finishLiveCatchup(false)
      return
    }

    // Independent per-role catch-up: release each role's live-catchup slot as soon as it reaches
    // its own safe live target, and clear applied rewind atomically when catch-up finishes so
    // symmetric rewind cannot flip isPairAligned mid-flight.
    const remainingRoles: SourceRole[] = []
    let changed = false
    for (const role of active.roles) {
      const video = this.engine.element(role)
      const sameGeneration = this.sourceGeneration[role] === active.generations[role]
      const options = this.liveTargetOptions(role, null, true)
      const bufferedEnd = options.bufferedEnd ?? null
      const floor = liveCatchupFloorSeconds(options)
      const snap = this.engine.snapshot(role)
      const target = snap?.ready && snap.timebase.kind === 'live'
        ? liveSyncTarget(snap.timebase, options)
        : null
      const invalid = !sameGeneration || target === null || video.paused || video.seeking || video.ended
      const gap = target === null ? Infinity : Math.max(0, target - video.currentTime)
      const edgeTarget = snap?.ready && snap.timebase.kind === 'live'
        ? Math.max(snap.timebase.seekableStart, snap.timebase.seekableEnd - liveSyncMarginSeconds(options))
        : null
      const edgeGap = edgeTarget === null ? Infinity : Math.max(0, edgeTarget - video.currentTime)
      const starved = bufferedEnd === null || bufferedEnd - video.currentTime <= floor
      if (invalid || gap <= 0.05 || starved) {
        if (sameGeneration) {
          this.rateArbiter.clearLiveCatchup(role)
          // Only record completion when the stream actually reached near the live edge, not on missing target or mid-gap starvation.
          if (!invalid && edgeGap <= LIVE_EDGE_TOLERANCE_SECONDS && (!starved || gap <= 0.05) && !active.completedRoles.includes(role)) {
            active.completedRoles.push(role)
          }
        }
        changed = true
      } else {
        remainingRoles.push(role)
      }
    }
    if (remainingRoles.length === 0) {
      active.roles = []
      this.finishLiveCatchup(true)
    } else if (changed) {
      active.roles = remainingRoles
      this.notify()
    }
  }

  private clearCompletedCatchupRewind(active: NonNullable<typeof this.liveCatchup>): void {
    if (active.preserveAlignment || active.completedRoles.length === 0) return
    let changed = false
    for (const role of active.completedRoles) {
      if (this.sourceGeneration[role] === active.generations[role] && this.applied[role] !== 0) {
        this.applied = { ...this.applied, [role]: 0 }
        changed = true
      }
    }
    if (changed || this.requestedOffset !== offsetFromRewind(this.applied)) {
      this.requestedOffset = offsetFromRewind(this.applied)
    }
  }

  private finishLiveCatchup(clearUnalignedRewind = true): void {
    const active = this.liveCatchup
    if (!active) return
    clearInterval(active.timer)
    this.liveCatchup = null
    this.rateArbiter.clearLiveCatchup()
    if (clearUnalignedRewind || active.completedRoles.length > 0) {
      this.clearCompletedCatchupRewind(active)
    }
    const commentary = this.engine.snapshot('commentary')
    if (commentary) this.timeline.handleSeek(commentary.currentTime)
    this.resetPlaybackObservation()
    this.notify()
  }

  cancelLiveCatchup(notify = true): void {
    const active = this.liveCatchup
    if (!active) return
    clearInterval(active.timer)
    this.liveCatchup = null
    this.rateArbiter.clearLiveCatchup()
    this.clearCompletedCatchupRewind(active)
    this.resetPlaybackObservation()
    if (notify) this.notify()
  }

  /** Manual playback navigation also invalidates automatic sync and updates its bookkeeping. */
  seekPlayback(role: SourceRole, deltaSeconds: number, options: { internal?: boolean } = {}): Promise<boolean> {
    if (!Number.isFinite(deltaSeconds) || Math.abs(deltaSeconds) > 86_400) return Promise.resolve(false)
    if (!options.internal) this.emitManualIntervention('seek')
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
    if (!options.internal) this.emitManualIntervention('seek')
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
    return this.navigatePlayback(role, { to: target })
  }
  /**
   * DouyuEx-style "同步时间":
   * - Single / unaligned (or independent): catches every ready live stream up to its own buffered
   *   tail (1.25x within 4s, seek above 4s).
   * - Paired & aligned: advances both streams together by their shared headroom, preserving alignment.
   */
  syncPlaybackToLive(
    _role: SourceRole = this.mainRoleValue,
    options: { immediate?: boolean; independent?: boolean; preserveRecovery?: boolean } = {},
  ): Promise<boolean> {
    this.emitManualIntervention('live-sync')
    const activeCatchup = this.liveCatchup
    const immediate = options.immediate || activeCatchup !== null
    // Clicking while an independent catch-up is already running must finish independently, never flip to aligned mode.
    const independent = Boolean(options.independent) || (activeCatchup !== null && !activeCatchup.preserveAlignment)
    if (!independent && this.isPairAligned()) {
      const targetO = this.roleLiveTarget('official')
      const targetC = this.roleLiveTarget('commentary')
      if (targetO === null || targetC === null) {
        // Mixed VOD + live pair is aligned: jumping only the live side would break the active offset.
        this.cancelLiveCatchup()
        return Promise.resolve(false)
      }
      const gapO = Math.max(0, targetO - this.engine.element('official').currentTime)
      const gapC = Math.max(0, targetC - this.engine.element('commentary').currentTime)
      const sharedGap = Math.min(gapO, gapC)
      if (sharedGap <= 0.15) {
        this.cancelLiveCatchup()
        return Promise.resolve(false)
      }
      if (!immediate && this.canSmoothCatchup(['official', 'commentary'], sharedGap)) {
        this.startLiveCatchup(['official', 'commentary'], true)
        return Promise.resolve(true)
      }
      this.cancelLiveCatchup(false)
      return this.navigateLinkedPlayback(sharedGap, { silentAtEdge: true })
    }
    const candidateRoles = SOURCE_ROLES.filter(candidate => this.roleLiveTarget(candidate) !== null)
    if (candidateRoles.length === 0) return Promise.resolve(false)

    const entries = candidateRoles.map(candidate => {
      const target = this.roleLiveTarget(candidate)!
      return { role: candidate, gap: Math.max(0, target - this.engine.element(candidate).currentTime) }
    })
    const lagging = entries.filter(entry => entry.gap > 0.15)
    if (lagging.length === 0) {
      this.cancelLiveCatchup()
      if (independent) {
        let changed = false
        for (const candidate of candidateRoles) {
          if (this.applied[candidate] !== 0) {
            this.applied = { ...this.applied, [candidate]: 0 }
            changed = true
          }
        }
        if (changed || this.requestedOffset !== offsetFromRewind(this.applied)) {
          this.requestedOffset = offsetFromRewind(this.applied)
          this.notify()
        }
      }
      return Promise.resolve(false)
    }

    const laggingRoles = lagging.map(entry => entry.role)
    if (!immediate && lagging.every(entry => this.canSmoothCatchupRole(entry.role, entry.gap))) {
      this.startLiveCatchup(laggingRoles, false)
      return Promise.resolve(true)
    }
    this.cancelLiveCatchup(false)
    return this.navigateLiveRoles(independent ? candidateRoles : laggingRoles, {
      clearUnmovedApplied: independent,
      requireAllUnchanged: Boolean(options.independent),
      preserveRecovery: Boolean(options.preserveRecovery),
    })
  }
  returnPlaybackToLive(role: SourceRole): Promise<boolean> { return this.syncPlaybackToLive(role) }
  /** Native PiP owns presentation; stop expensive recognition while the opt-in mode is active. */
  setPresentationReduced(reduced: boolean): void {
    if (this.disposed || this.pipPresentationReduced === reduced) return
    this.pipPresentationReduced = reduced
    this.resetPlaybackObservation()
    if (reduced) {
      this.cancelLiveCatchup(false)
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
    this.pipStateSettled = true
    if (this.pipAudioOwnerValue === owner) return
    this.pipAudioOwnerValue = owner
    this.notify()
  }

  private applyPipState(raw: unknown, fallbackOwner?: 'main'): void {
    if (!raw || typeof raw !== 'object') {
      if (fallbackOwner) this.setPipAudioOwner(fallbackOwner)
      return
    }
    const value = raw as { phase?: unknown; options?: { lowPower?: unknown } }
    this.setPresentationReduced(value.phase === 'ready' && value.options?.lowPower === true)
    const owner = extractPipAudioOwner(raw) ?? fallbackOwner ?? null
    if (owner !== null) this.setPipAudioOwner(owner)
  }
  /**
   * Pause playback for `seconds` so live local buffers grow by that duration without
   * releasing queued commentary danmaku early (anti-spoiler pause hold).
   */
  async beginPeerSyncWait(seconds: number): Promise<boolean> {
    const clamped = Math.max(0.25, Math.min(45, seconds))
    this.cancelPeerSyncWait(false)
    if (this.disposed) return false
    this.cancelLiveCatchup(false)
    this.autoSync.cancel(false)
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
    this.cancelLiveCatchup(false)
    this.playbackRecovery = null
    this.resetPlaybackObservation()
    this.autoSync.cancel(false)
    ++this.autoRequestRevision
    this.invalidateOffsetRequests()
    const automatic = this.automaticSeek
    const offsets = this.offsetDrain
    ++this.playbackPending
    const operation = this.playbackDrain.then(async (): Promise<GroupShiftResult> => {
      if (automatic) { await automatic.done; automatic.capture() }
      if (offsets) await offsets
      if (this.disposed || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])) return empty('superseded')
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
      try {
        ;[okO, okC] = await Promise.all([
          this.engine.seek('official', beforeO + actualDelta),
          this.engine.seek('commentary', beforeC + actualDelta),
        ])
        afterO = this.engine.snapshot('official')?.currentTime ?? beforeO
        afterC = this.engine.snapshot('commentary')?.currentTime ?? beforeC
      } finally {
        if (!this.disposed && intent === this.playbackIntentRevision) {
          await Promise.allSettled(held.filter(item =>
            item.generation === this.sourceGeneration[item.role]
            && item.video === this.engine.element(item.role),
          ).map(async item => item.video.play()))
        }
      }
      if (this.disposed || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])) return empty('superseded')
      const movedO = afterO - beforeO
      const movedC = afterC - beforeC
      const drift = movedC - movedO
      if (Math.abs(drift) >= 0.05) {
        const nextOffset = clampOffset(priorOffset + drift)
        this.applied = rewindForOffset(nextOffset)
        this.requestedOffset = offsetFromRewind(this.applied)
      } else {
        this.requestedOffset = priorRequested
      }
      this.timeline.handleSeek(afterC)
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
    }).finally(() => { this.playbackPending-- })
    this.playbackDrain = operation.catch(() => {})
    return operation
  }
  private navigatePlayback(
    role: SourceRole,
    move: number | 'live' | { to: number },
    options: { internal?: boolean } = {},
  ): Promise<boolean> {
    if (!SOURCE_ROLES.includes(role) || this.disposed || this.playbackPending >= 32) return Promise.resolve(false)
    const generation = this.sourceGeneration[role]
    this.cancelLiveCatchup(false)
    this.playbackRecovery = null
    this.resetPlaybackObservation()
    // Internal sync seeks (e.g. cast auto-follow) must not revoke auto-sync authorization
    // or register as a manual user intervention.
    this.autoSync.cancel(!options.internal); ++this.autoRequestRevision
    this.invalidateOffsetRequests()
    const automatic = this.automaticSeek
    const offsets = this.offsetDrain
    ++this.playbackPending
    const operation = this.playbackDrain.then(async () => {
      if (automatic) { await automatic.done; automatic.capture() }
      if (offsets) await offsets
      if (this.disposed || generation !== this.sourceGeneration[role]) return false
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
      const capture = move === 'live' ? null : this.captureSeekMovement(role)
      const reached = await this.engine.seek(role, target)
      if (this.disposed || generation !== this.sourceGeneration[role]) return false
      if (move === 'live') this.applied = { ...this.applied, [role]: 0 }
      else capture?.()
      this.requestedOffset = offsetFromRewind(this.applied)
      const commentary = this.engine.snapshot('commentary')
      if (commentary) this.timeline.handleSeek(commentary.currentTime)
      this.danmakuProcessor.reset()
      this.notify()
      return reached
    }).finally(() => { this.playbackPending-- })
    this.playbackDrain = operation.catch(() => {})
    return operation
  }

  /** Jump one or both live streams to their own buffered live edges independently. */
  private navigateLiveRoles(
    roles: SourceRole[],
    options: { clearUnmovedApplied?: boolean; requireAllUnchanged?: boolean; preserveRecovery?: boolean } = {},
  ): Promise<boolean> {
    const targets = SOURCE_ROLES.filter(role => roles.includes(role))
    if (targets.length === 0 || this.disposed || this.playbackPending >= 32) return Promise.resolve(false)
    const generations = { official: this.sourceGeneration.official, commentary: this.sourceGeneration.commentary }
    const intent = this.playbackIntentRevision
    this.cancelLiveCatchup(false)
    if (!options.preserveRecovery) this.playbackRecovery = null
    this.resetPlaybackObservation()
    this.autoSync.cancel(true)
    const requestRevision = ++this.autoRequestRevision
    this.invalidateOffsetRequests()
    const automatic = this.automaticSeek
    const offsets = this.offsetDrain
    ++this.playbackPending
    const stale = (): boolean =>
      this.disposed
      || this.suspended
      || requestRevision !== this.autoRequestRevision
      || intent !== this.playbackIntentRevision
      || (Boolean(options.requireAllUnchanged) && SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role]))
    const operation = this.playbackDrain.then(async () => {
      if (automatic) { await automatic.done; automatic.capture() }
      if (offsets) await offsets
      if (stale()) return false
      const activeRoles = targets.filter(role => generations[role] === this.sourceGeneration[role])
      if (activeRoles.length === 0) return false
      const peerBeforeByRole: Record<SourceRole, number | null> = {
        official: this.engine.snapshot('official')?.currentTime ?? null,
        commentary: this.engine.snapshot('commentary')?.currentTime ?? null,
      }
      const planned: Array<{ role: SourceRole; from: number; target: number; beforeEnd: number | null }> = []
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
          planned.push({ role, from: before.currentTime, target, beforeEnd })
        } else {
          unmoved.push(role)
        }
      }
      if (planned.length === 0) {
        if (options.clearUnmovedApplied && unmoved.length > 0 && !stale()) {
          let changed = false
          for (const role of unmoved) {
            if (this.applied[role] !== 0) {
              this.applied = { ...this.applied, [role]: 0 }
              changed = true
            }
          }
          if (changed || this.requestedOffset !== offsetFromRewind(this.applied)) {
            this.requestedOffset = offsetFromRewind(this.applied)
            this.notify()
          }
        }
        return false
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
      const settled = new Map<SourceRole, { from: number; target: number; beforeEnd: number | null; ok: boolean }>()
      const captured = new Set<SourceRole>()
      const recordRole = (role: SourceRole, from: number, target: number, beforeEnd: number | null, ok: boolean): void => {
        if (captured.has(role) || this.disposed || generations[role] !== this.sourceGeneration[role]) return
        captured.add(role)
        const after = this.engine.snapshot(role)?.currentTime ?? from
        if (ok) {
          this.applied = { ...this.applied, [role]: 0 }
        } else {
          const roleVideo = this.engine.element(role)
          const roleResumed = !roleVideo.paused || resumedDuringSeek.has(role)
          const roleWasPlaying = roleResumed || heldRoles.has(role)
          const afterSnap = this.engine.snapshot(role)
          const afterEnd = roleWasPlaying && afterSnap?.ready && afterSnap.timebase.kind === 'live' && Number.isFinite(afterSnap.timebase.seekableEnd)
            ? afterSnap.timebase.seekableEnd
            : null
          const rawEndAdvance = beforeEnd !== null && afterEnd !== null
            ? Math.max(0, afterEnd - beforeEnd) : 0
          const liveAfterTarget = roleResumed ? (this.roleLiveTarget(role) ?? target) : target
          const extrapolatedAdvance = roleResumed ? Math.max(0, liveAfterTarget - target) : 0
          // When the video actually resumed playing during seek, continuous extrapolated advance
          // reflects natural playback even on a fixed buffer tail; while held paused, only real
          // seekableEnd growth counts so wall-clock seal extrapolation never masks partial seeks.
          const targetAdvance = roleResumed ? Math.max(extrapolatedAdvance, rawEndAdvance) : rawEndAdvance
          const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
          const peerVideo = this.engine.element(peer)
          const peerWasPlaying = !peerVideo.paused || heldRoles.has(peer)
          const peerBefore = peerBeforeByRole[peer]
          const peerAfter = generations[peer] === this.sourceGeneration[peer]
            ? (this.engine.snapshot(peer)?.currentTime ?? null) : null
          const peerAdvance = !plannedRoleSet.has(peer) && peerWasPlaying && peerBefore !== null && peerAfter !== null
            ? Math.max(0, peerAfter - peerBefore) : 0
          const naturalAdvance = Math.max(targetAdvance, peerAdvance)
          const rawMove = after - from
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
        if (!this.pendingOffset && !this.offsetDrain) this.requestedOffset = offsetFromRewind(this.applied)
      }
      const captureAll = (): void => {
        for (const [role, entry] of settled) recordRole(role, entry.from, entry.target, entry.beforeEnd, entry.ok)
        for (const entry of planned) {
          if (!captured.has(entry.role)) recordRole(entry.role, entry.from, entry.target, entry.beforeEnd, false)
        }
      }
      const seeksPromise = Promise.all(planned.map(async entry => {
        const reached = await this.engine.seek(entry.role, entry.target)
        const afterSnap = this.engine.snapshot(entry.role)
        const after = afterSnap?.currentTime ?? entry.from
        const liveAfterTarget = this.roleLiveTarget(entry.role) ?? entry.target
        const roleVideo = this.engine.element(entry.role)
        const roleResumed = !roleVideo.paused || resumedDuringSeek.has(entry.role)
        const extrapolatedAdvance = Math.max(0, liveAfterTarget - entry.target)
        const afterEnd = afterSnap?.ready && afterSnap.timebase.kind === 'live' && Number.isFinite(afterSnap.timebase.seekableEnd)
          ? afterSnap.timebase.seekableEnd : null
        const rawEndAdvance = entry.beforeEnd !== null && afterEnd !== null
          ? Math.max(0, afterEnd - entry.beforeEnd) : extrapolatedAdvance
        const targetAdvance = roleResumed ? Math.max(extrapolatedAdvance, rawEndAdvance) : 0
        const remainingGap = Math.max(0, liveAfterTarget - after)
        const ok = reached || (!stale() && after - entry.from - targetAdvance > 0.05 && remainingGap <= LIVE_EDGE_TOLERANCE_SECONDS)
        settled.set(entry.role, { from: entry.from, target: entry.target, beforeEnd: entry.beforeEnd, ok })
        // Always reconcile this role's actual physical movement (even if cancelled/paused mid-seek)
        // before any queued manual offset runs, without overwriting a newer offset's requested target.
        recordRole(entry.role, entry.from, entry.target, entry.beforeEnd, ok)
        return { role: entry.role, ok }
      }))
      const liveSeek = { done: seeksPromise, capture: captureAll }
      this.activeLiveSeek = liveSeek
      let results: Array<{ role: SourceRole; ok: boolean }>
      try {
        results = await seeksPromise
      } finally {
        for (const detach of detachPlayListeners) detach()
        if (this.activeLiveSeek === liveSeek) this.activeLiveSeek = null
        if (!this.disposed && intent === this.playbackIntentRevision) {
          await Promise.allSettled(held.filter(item =>
            item.generation === this.sourceGeneration[item.role]
            && item.video === this.engine.element(item.role),
          ).map(async item => item.video.play()))
        }
      }
      if (stale()) {
        this.notify()
        return false
      }
      if (options.clearUnmovedApplied) {
        for (const role of unmoved) {
          if (generations[role] === this.sourceGeneration[role]) {
            this.applied = { ...this.applied, [role]: 0 }
          }
        }
        this.requestedOffset = offsetFromRewind(this.applied)
      }
      const commentary = this.engine.snapshot('commentary')
      if (commentary) this.timeline.handleSeek(commentary.currentTime)
      this.danmakuProcessor.reset()
      this.notify()
      return results.every(result => generations[result.role] === this.sourceGeneration[result.role] && result.ok)
    }).finally(() => { this.playbackPending-- })
    this.playbackDrain = operation.catch(() => {})
    return operation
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

  applyOffset(nextOffset: number, options: { fromAuto?: boolean } = {}): Promise<OffsetPlan> {
    nextOffset = clampOffset(nextOffset)
    this.cancelLiveCatchup(false)
    if (!options.fromAuto) {
      this.playbackRecovery = null
      this.resetPlaybackObservation()
      // Manual input wins over a scheduled run, and revokes its authorization: after a
      // human moves the slider the scheduler must not quietly overwrite that choice.
      this.autoSync.cancel(true)
      this.interruptedAutomaticSeek ??= this.automaticSeek
      this.interruptedLiveSeek ??= this.activeLiveSeek
      ++this.autoRequestRevision
    }
    this.requestedOffset = nextOffset
    const promise = new Promise<OffsetPlan>((finish, fail) => {
      if (this.pendingOffset) {
        this.pendingOffset.target = nextOffset
        this.pendingOffset.finish.push(finish)
        this.pendingOffset.fail.push(fail)
      } else this.pendingOffset = { target: nextOffset, boundary: this.offsetBoundary, finish: [finish], fail: [fail] }
    })
    this.startOffsetDrain()
    this.notify()
    return promise
  }

  private startOffsetDrain(): void {
    if (this.offsetDrain || !this.pendingOffset) return
    // Queue the first step as well, so synchronous inputs coalesce before any seek.
    this.offsetDrain = Promise.resolve().then(async () => {
      while (this.pendingOffset) {
        const request = this.pendingOffset
        this.pendingOffset = null
        try {
          const interrupted = this.interruptedAutomaticSeek
          if (interrupted) {
            await interrupted.done
            if (this.interruptedAutomaticSeek === interrupted) this.interruptedAutomaticSeek = null
            interrupted.capture()
          }
          const interruptedLive = this.interruptedLiveSeek
          if (interruptedLive) {
            await interruptedLive.done
            if (this.interruptedLiveSeek === interruptedLive) this.interruptedLiveSeek = null
            interruptedLive.capture()
          }
          const plan = await this.applyOffsetRequest(request.target, request.boundary)
          request.finish.forEach(finish => finish(plan))
        } catch (error) { request.fail.forEach(fail => fail(error)) }
      }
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
    const pending = this.pendingOffset
    this.pendingOffset = null
    this.interruptedAutomaticSeek = null
    this.interruptedLiveSeek = null
    if (pending) {
      const plan = this.currentOffsetPlan(offsetFromRewind(this.applied))
      pending.finish.forEach(finish => finish(plan))
    }
  }

  /** Account for the observed move, including peer progress and negative forward carryover. */
  private captureSeekMovement(role: SourceRole): () => void {
    const peer: SourceRole = role === 'official' ? 'commentary' : 'official'
    const before = this.engine.snapshot(role)
    const peerBefore = this.engine.snapshot(peer)
    const generation = this.sourceGeneration[role]
    const peerGeneration = this.sourceGeneration[peer]
    const carried = this.applied[role]
    const peerCarried = this.applied[peer]
    return () => {
      if (this.disposed || generation !== this.sourceGeneration[role] || !before) return
      const after = this.engine.snapshot(role)
      if (!after) return
      const peerSame = peerGeneration === this.sourceGeneration[peer]
      const peerAfter = peerSame ? this.engine.snapshot(peer) : null
      const advance = peerSame && peerBefore && peerAfter
        ? peerAfter.currentTime - peerBefore.currentTime : 0
      const rewind = carried + before.currentTime - after.currentTime + advance
      const nextRole = Math.round(Math.max(0, rewind) * 1000) / 1000
      const nextPeer = peerSame && peerBefore
        ? Math.round((peerCarried + Math.max(0, -rewind)) * 1000) / 1000
        : this.applied[peer]
      this.applied = { ...this.applied, [role]: nextRole, [peer]: nextPeer }
    }
  }

  private seekAutomatically(role: SourceRole, target: number, holdPair: boolean): Promise<boolean> {
    const capture = this.captureSeekMovement(role)
    const intent = this.playbackIntentRevision
    const held = holdPair ? SOURCE_ROLES.map(candidate => ({ role: candidate,
      video: this.engine.element(candidate), generation: this.sourceGeneration[candidate] }))
      .filter(item => !item.video.paused) : []
    for (const item of held) item.video.pause()
    let operation: Promise<boolean>
    try { operation = this.engine.seek(role, target) }
    catch (error) { operation = Promise.reject(error) }
    const seek = { capture, done: operation.finally(async () => {
      // Only restore the exact elements paused here. A later user pause, page exit
      // or source replacement owns playback and must win over this cleanup.
      if (this.disposed || intent !== this.playbackIntentRevision) return
      await Promise.allSettled(held.filter(item => item.generation === this.sourceGeneration[item.role]
        && item.video === this.engine.element(item.role)).map(async item => item.video.play()))
    }) }
    this.automaticSeek = seek
    return seek.done.finally(() => { if (this.automaticSeek === seek) this.automaticSeek = null })
  }

  private async applyOffsetRequest(nextOffset: number, boundary: number): Promise<OffsetPlan> {
    const active = () => !this.disposed && boundary === this.offsetBoundary
    const cancelled = () => {
      if (!this.pendingOffset) this.requestedOffset = offsetFromRewind(this.applied)
      this.notify()
      return this.currentOffsetPlan(offsetFromRewind(this.applied))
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

    for (const role of SOURCE_ROLES) {
      if (!active()) return cancelled()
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
      plan.seeks.push(seek)
      if (seek.clamped) {
        plan.limited = true
        if (plan.limitReason !== 'not-ready') plan.limitReason = 'buffer-limit'
      }
      const capture = this.captureSeekMovement(role)
      const ok = await this.engine.seek(seek.role, seek.to)
      capture()
      if (!active()) return cancelled()
      if (!ok) {
        this.notice('warn', `${roleName(seek.role)}未能跳转到目标位置`)
      }
      // Finish the native seek, then skip obsolete remaining work for a newer target.
      if (this.pendingOffset) break
    }

    plan.rewindAfter = { ...this.applied }
    plan.effectiveOffset = offsetFromRewind(this.applied)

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
    return plan
  }

  /** Nudge by a step, from the slider's buttons and keyboard. */
  nudgeOffset(delta: number): Promise<OffsetPlan> {
    return this.applyOffset(this.requestedOffset + delta)
  }

  resetOffset(): Promise<OffsetPlan> {
    return this.applyOffset(0)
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
      && !this.automaticSeek && !this.offsetDrain && this.playbackPending === 0 && !this.liveCatchup
      && !this.syncingLiveForAlign
      && this.changingSources.size === 0 && !SOURCE_ROLES.some(role => this.qualityBusy[role]
        || this.engine.playbackSample(role).busy)
  }

  private resetPlaybackObservation(): void {
    this.progress = createPlaybackProgress()
    this.diagnosticProgress = { official: createPlaybackProgress(), commentary: createPlaybackProgress() }
    this.reconnectPending = false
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
  }

  private observePlayback(): void {
    const at = this.now()
    const timerLateMs = this.observationAt === null ? 0 : Math.max(0, at - this.observationAt - 500)
    this.observationAt = at
    const samples = { official: this.engine.playbackSample('official'), commentary: this.engine.playbackSample('commentary') }
    const enabled = this.canObservePlayback()
      && SOURCE_ROLES.every(role => samples[role].observationRevision === this.observationRevision[role])
    const media = this.engine.getState()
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
      // Known Twitch commercial breaks inject #EXT-X-DISCONTINUITY; absorb without triggering reconnect recovery.
      if (paired && !inCommercial && !sample.paused && !sample.seeking && !sample.ended
        && sample.discontinuities > this.continuity[role]) this.reconnectPending = true
      this.continuity[role] = sample.discontinuities
      this.observationRevision[role] = sample.observationRevision
    }
    const anyCommercial = SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role))
    const result = observePlaybackProgress(this.progress, { at, ...samples }, paired && !anyCommercial)
    this.progress = result.state
    if (!paired || anyCommercial || SOURCE_ROLES.some(role => samples[role].paused || samples[role].seeking || samples[role].ended)
      || timerLateMs > 1000) this.reconnectPending = false
    if (result.recovery || (this.reconnectPending && !result.state.episode)) {
      this.playbackRecovery = this.reconnectPending
        ? { kind: 'reconnect', driftSeconds: null }
        : { kind: 'stall', driftSeconds: result.recovery!.driftSeconds }
      this.reconnectPending = false
      this.notify()
      // Failure keeps the prompt. Neither this call nor a scheduler tick can re-arm it.
      if (!anyCommercial && this.settingsValue.autoSyncEnabled && this.autoSync.autoApplyAuthorized && this.canObservePlayback()) {
        this.startScheduler()
        void this.executeSync(false)
      }
    }
    if (at - this.diagnosticNotifyAt >= 1000) {
      this.diagnosticNotifyAt = at
      this.notify()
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
    this.cancelLiveCatchup(false)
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
      const liveRoles = SOURCE_ROLES.filter(role => this.roleLiveTarget(role) !== null)
      const hasLiveLag = () => liveRoles.some(role => {
        const target = this.roleLiveTarget(role)
        return target !== null && target - this.engine.element(role).currentTime > 0.15
      })
      const hadLag = hasLiveLag()
      const livePromise = this.syncPlaybackToLive(this.mainRoleValue, { immediate: true, independent: true, preserveRecovery: true })
      // Capture after syncPlaybackToLive synchronously bumped autoRequestRevision (when queuing seeks).
      const syncRevision = this.autoRequestRevision
      const synced = await livePromise
      const invalidated = (): boolean =>
        this.disposed
        || this.suspended
        || syncRevision !== this.autoRequestRevision
        || intent !== this.playbackIntentRevision
        || SOURCE_ROLES.some(role => generations[role] !== this.sourceGeneration[role])
      if (invalidated()) return this.cancelledSyncResult()
      if (hadLag && !synced && hasLiveLag()) {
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
      // worker history horizon (FrameHashSampler exits immediately as soon as common frames overlap).
      const syncPromise = this.executeSync(true, synced ? { detectWindowSeconds: POST_LIVE_SYNC_MATCH_WINDOW_SECONDS } : undefined)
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
          this.playbackRecovery = { kind: 'align-live-lag', reason, gapSeconds, behindSeconds: 0 }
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

    if (
      failure.kind === 'frame-match'
      || (failure.kind === 'verify-failed' && (failure.reason === 'offset-out-of-range' || failure.reason === 'no-match'))
    ) {
      if (failure.reason === 'offset-out-of-range') {
        const residual = failure.measuredResidualSeconds
        const total = failure.measuredOffsetSeconds
        if (residual !== undefined && total !== undefined && Number.isFinite(residual) && Number.isFinite(total)) {
          const afterSyncResidual = residual + rawO - rawC
          const afterSyncTotal = retainedAppliedOffset + afterSyncResidual
          const gapReduction = Math.abs(total) - Math.abs(afterSyncTotal)
          if (
            Math.abs(afterSyncTotal) > MAX_OFFSET_SECONDS
            || Math.abs(afterSyncResidual) > MAX_OFFSET_SECONDS
            || gapReduction < LIVE_EDGE_TOLERANCE_SECONDS
            || maxUnapplied < LIVE_EDGE_TOLERANCE_SECONDS
          ) return null
          const trailingLag = total > 0 ? unappliedC : unappliedO
          return {
            kind: 'align-live-lag',
            reason: 'offset-out-of-range',
            gapSeconds: Math.abs(total),
            behindSeconds: Math.max(trailingLag, LIVE_EDGE_TOLERANCE_SECONDS),
          }
        }
        if (maxUnapplied < LIVE_EDGE_TOLERANCE_SECONDS) return null
        return {
          kind: 'align-live-lag',
          reason: 'offset-out-of-range',
          gapSeconds: total !== undefined && Number.isFinite(total) ? Math.abs(total) : null,
          behindSeconds: maxUnapplied,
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
        (afterSyncTotal !== null && Math.abs(afterSyncTotal) > MAX_OFFSET_SECONDS)
        || (afterSyncResidual !== null && Math.abs(afterSyncResidual) > MAX_OFFSET_SECONDS)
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
    runOptions?: { detectWindowSeconds?: number },
  ): Promise<AutoSyncRunResult> {
    if (!authorize && (!this.autoSync.autoApplyAuthorized || this.autoSync.isRunning
      || SOURCE_ROLES.some(role => this.isRoleInCommercialBreak(role)))) return this.cancelledSyncResult()
    this.cancelLiveCatchup(false)
    const revision = ++this.autoRequestRevision
    if (this.offsetDrain) await this.offsetDrain
    if (revision !== this.autoRequestRevision || this.disposed
      || (!authorize && !this.autoSync.autoApplyAuthorized)) return this.cancelledSyncResult()
    if (authorize) this.autoSync.authorize()
    const result = runOptions
      ? await this.autoSync.run(this.applied, authorize ? 'manual' : 'silent', runOptions)
      : await this.autoSync.run(this.applied, authorize ? 'manual' : 'silent')
    if (revision !== this.autoRequestRevision || this.disposed) return result
    if (result.appliedRewind || result.applied) {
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
    const threshold = Math.max(0.2, Math.min(2, seconds))
    this.updateSettings({ seekThresholdSeconds: threshold })
    this.autoSync.configure({ seekThresholdSeconds: threshold })
  }

  private invalidateAutomaticWork(role: SourceRole): void {
    this.cancelPeerSyncWait(false)
    this.emitManualIntervention('source-change')
    const peerRef = this.peerSyncActive ? this.peerReferenceRole() : null
    if (peerRef && peerRef !== role) {
      this.frameSampler?.resetRole(role)
    } else {
      this.frameSampler?.dispose()
      this.frameSampler = null
    }
    this.pendingCodecFallbackRemount.delete(role)
    this.proxyInstabilityAt[role] = []
    if (this.huyaFallbackPromptValue?.role === role) this.huyaFallbackPromptValue = null
    this.playbackRecovery = null
    this.diagnostics.reset(role)
    this.continuity[role] = 0
    this.resetPlaybackObservation()
    ++this.autoRequestRevision
    this.autoSync.cancel(false)
  }

  /** Abort an in-flight run; the button that calls this is the user's stop control. */
  cancelAutoSync(): void {
    ++this.autoRequestRevision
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
          this.retractHuyaOptimisticOnDisconnect()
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
    this.echoedBilibiliDmids.clear()
    this.observedBilibiliDmids.clear()
    this.clearHuyaOptimisticRoomState()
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

  private emitHuyaOverlayEvent(event: HuyaOverlayEvent): void {
    for (const listener of this.huyaOverlayListeners) {
      try { listener(event) } catch { /* Keep session resilient to subscriber errors. */ }
    }
  }

  private trimChatLog(list: DanmakuMessage[]): DanmakuMessage[] {
    // Keep temporary optimistic items outside the real-history quota so a failed send never evicts a real row.
    let realCount = 0
    for (const item of list) if (!item.optimisticHuya) realCount++
    if (realCount <= CHAT_HISTORY_LIMIT) return list
    let drop = realCount - CHAT_HISTORY_LIMIT
    return list.filter(item => {
      if (!item.optimisticHuya && drop > 0) {
        drop--
        return false
      }
      return true
    })
  }

  private retractHuyaOptimisticOnDisconnect(): void {
    const ids = [...this.pendingHuyaSends.keys()]
    for (const id of ids) this.retractHuyaOptimisticSend(id)
    this.huyaDeliveryToLocal.clear()
    this.huyaEchoStates.clear()
    this.localIdToHuyaEchoKey.clear()
    this.spawnedRealHuyaIds.clear()
  }

  private clearHuyaOptimisticRoomState(): void {
    const ids = [...this.pendingHuyaSends.keys()]
    for (const pending of this.pendingHuyaSends.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
    }
    this.pendingHuyaSends.clear()
    this.pendingImmediateOverlay.length = 0
    this.huyaDeliveryToLocal.clear()
    this.huyaEchoStates.clear()
    this.localIdToHuyaEchoKey.clear()
    this.spawnedRealHuyaIds.clear()
    if (this.huyaRoomNotice) {
      this.huyaRoomNotice = null
      for (const listener of this.huyaNoticeListeners) {
        try { listener() } catch { /* Ignore subscriber errors. */ }
      }
    }
    for (const id of ids) this.emitHuyaOverlayEvent({ kind: 'retract', id })
  }

  advanceHuyaAccountEpoch(epoch: number): boolean {
    if (!Number.isSafeInteger(epoch) || epoch < 1) return false
    if (this.huyaAccountEpochValue !== null && epoch <= this.huyaAccountEpochValue) return false
    const hadPrevious = this.huyaAccountEpochValue !== null
    this.huyaAccountEpochValue = epoch
    if (hadPrevious) {
      this.huyaAccountSessionId++
      this.huyaDeliveryToLocal.clear()
      this.clearHuyaRoomNotice()
    } else {
      for (const [token, entry] of this.huyaDeliveryToLocal) {
        if (entry.accountEpoch !== epoch) this.huyaDeliveryToLocal.delete(token)
      }
    }
    for (const pending of [...this.pendingHuyaSends.values()]) {
      if (pending.accountEpoch !== epoch) this.retractHuyaOptimisticSend(pending.localId)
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
        this.clearHuyaRoomNotice()
      }
      this.huyaIdentityUid = state.uid
    } else if (state.loginState === 'signed-out') {
      if (this.huyaIdentityUid !== null) this.huyaAccountSessionId++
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

  private schedulePendingHuyaExpiry(pending: PendingHuyaSend): void {
    if (pending.timer !== null) clearTimeout(pending.timer)
    const delay = Math.max(0, pending.expiresAt - this.now())
    pending.timer = setTimeout(() => {
      pending.timer = null
      if (this.pendingHuyaSends.get(pending.localId) === pending) {
        this.retractHuyaOptimisticSend(pending.localId)
      }
    }, delay)
  }

  beginHuyaOptimisticSend(input: { room: string; text: string; user?: string; accountEpoch: number }): string | null {
    if (!input.room.startsWith('huya:') || this.danmakuState.room !== input.room) return null
    if (!Number.isSafeInteger(input.accountEpoch) || input.accountEpoch < 1) return null
    if (this.huyaAccountEpochValue !== null && input.accountEpoch !== this.huyaAccountEpochValue) return null
    if (this.huyaAccountEpochValue === null) this.advanceHuyaAccountEpoch(input.accountEpoch)
    const text = input.text.trim()
    if (!text) return null

    while (this.pendingHuyaSends.size >= HUYA_OPTIMISTIC_MAX) {
      const oldest = this.pendingHuyaSends.values().next().value
      if (!oldest) break
      this.retractHuyaOptimisticSend(oldest.localId)
    }

    const now = this.now()
    const localId = `d${++this.noticeSeq}`
    const snapshot = this.engine.snapshot('commentary')
    const message: DanmakuMessage = {
      id: localId,
      text,
      user: input.user?.trim() || '当前虎牙账号',
      color: colorForIndex(0),
      platform: 'huya',
      selfSent: true,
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
    this.schedulePendingHuyaExpiry(pending)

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

  /** Reported by DanmakuStage ONLY for items that ScrollingLayer.spawn actually placed into a lane. */
  markHuyaOverlaySpawned(messageId: string): void {
    const pending = this.pendingHuyaSends.get(messageId)
    if (pending) pending.overlaySpawned = true
    this.rememberBoundedSet(this.spawnedRealHuyaIds, messageId, HUYA_DELIVERY_MAP_MAX)
    const compositeKey = this.localIdToHuyaEchoKey.get(messageId)
    if (compositeKey) {
      const echo = this.huyaEchoStates.get(compositeKey)
      if (echo && echo.localDanmakuId === messageId) echo.overlaySpawned = true
    }
  }

  private settlePendingAgainstCommittedReal(pending: PendingHuyaSend, echo: HuyaEchoRecord): void {
    if (!echo.chatMessageId || !echo.chatMessage) return
    if (echo.overlaySpawned) {
      // Real bullet already entered a lane: retract temp item from both chat and overlay without upgrading/respawning.
      this.retractHuyaOptimisticSend(pending.localId)
      return
    }
    // Real row is in chatLog, but real bullet did NOT enter a lane (e.g. full lanes):
    // keep the real chat row, remove temp from chatLog, and upgrade any still-flying temp overlay in-place.
    const realMessage = echo.chatMessage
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

    const mapped = this.huyaDeliveryToLocal.get(token)
    if (!mapped || mapped.accountEpoch !== epoch) return

    const echo = this.registerHuyaEchoObservation(activeRoom, epoch, echoKey, mapped.localId)
    if (echo.localDanmakuId !== mapped.localId) return
    if (this.spawnedRealHuyaIds.has(mapped.localId)) echo.overlaySpawned = true

    const existingRow = this.chatLog.find(item => item.id === mapped.localId && !item.optimisticHuya)
    if (existingRow) {
      echo.chatMessageId = existingRow.id
      echo.chatMessage = existingRow
      echo.settled = true
      for (const pending of this.pendingHuyaSends.values()) {
        if (pending.status === 'accepted'
          && pending.room === activeRoom
          && pending.accountEpoch === epoch
          && pending.echoKey === echoKey) {
          this.settlePendingAgainstCommittedReal(pending, echo)
          break
        }
      }
    }
  }

  setBilibiliSelfAccount(room: string | null, uid: string | null, inFlight = false): void {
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

  pushDanmaku(message: Pick<DanmakuMessage, 'text' | 'user' | 'color' | 'sender' | 'gift' | 'dms' | 'platform' | 'huyaGift' | 'system'
    | 'douyuLotteryActivityId' | 'platformActivityKey' | 'huyaChat' | 'douyin' | 'selfSent'> & BilibiliMetadata & Partial<Pick<DanmakuMessage, 'receivedAt'>>): string | null {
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
          if (item.room !== activeRoom || item.bilibiliDmid !== bilibili.bilibiliDmid) return item
          updatedHistory = true
          return mergeServerEcho(item)
        })
        if (updatedHistory) {
          for (const listener of this.chatListeners) listener()
        }
        if (updatedPending || updatedHistory) return null
      }
    }
    const isSelfBilibili = Boolean(
      message.selfSent
      || (message.platform === 'bilibili'
        && this.selfBilibiliIdentity
        && this.selfBilibiliIdentity.room === activeRoom
        && bilibili.bilibiliUid !== undefined
        && bilibili.bilibiliUid === this.selfBilibiliIdentity.uid),
    )
    const isGift = !!gift || !!huyaGift || !!bilibili.bilibiliGift || message.douyin?.method === 'WebcastGiftMessage'
    const announcement = message.douyin?.method === 'WebcastRoomMessage'
    if (message.system && !isGift && !bilibili.superChat && !announcement) return null
    if (isGift) {
      if (!this.settingsValue.danmaku.showGifts) return null
      // Gift notices keep media-time alignment and user blocking, but are not chat text.
      const user = message.user.trim().toLowerCase()
      if (this.settingsValue.danmaku.filter.blockedUsers.some(blocked => blocked.trim().toLowerCase() === user)) return null
    } else if (!isSelfBilibili && this.filter.reject(message)) return null
    const density = this.settingsValue.danmaku.density
    // Sampling on arrival, not on render: a dropped message never occupies a lane, so
    // density behaves as a real load control rather than a visual one. Self-sent danmaku is exempt.
    if (!isGift && !isSelfBilibili && density < 1 && Math.random() > density) return null
    const snapshot = this.engine.snapshot('commentary')
    const immediateSelfEcho = isSelfBilibili && Boolean(this.selfBilibiliIdentity?.inFlight || (echoKey && this.echoedBilibiliDmids.has(echoKey)))
    const scheduleTime = immediateSelfEcho
      ? (snapshot?.currentTime ?? this.timeline.playhead)
      : snapshot
        ? scheduleTimeFor(snapshot, { clock: this.liveEdge, nowMs: this.now() })
        : this.timeline.playhead
    const id = `d${++this.noticeSeq}`
    this.timeline.push({
      id,
      text: message.text,
      user: message.user,
      color: message.color,
      ...(message.platform ? { platform: message.platform } : {}),
      ...(isGift || announcement ? { system: true } : {}),
      ...(isSelfBilibili ? { selfSent: true } : {}),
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
      }

      const bilibili = platform === 'bilibili' ? copyBilibiliMetadata(payload) : {}
      const huya = platform === 'huya' ? readHuyaChatMetadata(payload.huyaChat) : null
      const douyin = platform === 'douyin' && payload.douyin ? payload.douyin : undefined
      const platformActivityKey = this.danmakuState.connected && receivedAt !== undefined && typeof payload.room === 'string'
        ? this.matchPlatformActivity?.(payload as ChatMessage) : null
      const localId = this.pushDanmaku({
        text: payload.text,
        user: typeof payload.username === 'string' ? payload.username.trim() || '匿名' : '匿名',
        color: platform === 'bilibili' ? bilibiliColor(payload.color) : huyaChatColorHex(huya?.bulletColor) ?? colorForIndex(0), platform, receivedAt,
        ...bilibili,
        ...(huya ? { huyaChat: huya } : {}),
        ...(douyin ? { douyin } : {}),
        ...(platformActivityKey ? { platformActivityKey } : {}),
        ...(payload.system === true ? { system: true } : {}),
        ...(platform === 'huya' && payload.huyaGift !== undefined ? { huyaGift: payload.huyaGift } : {}),
      })
      if (platform === 'huya' && localId !== null && epochEligible && huyaAccountEpoch !== undefined && activeRoom) {
        if (huyaDeliveryToken !== undefined) {
          if (this.huyaDeliveryToLocal.size >= HUYA_DELIVERY_MAP_MAX) {
            const oldestToken = this.huyaDeliveryToLocal.keys().next().value
            if (oldestToken !== undefined) this.huyaDeliveryToLocal.delete(oldestToken)
          }
          this.huyaDeliveryToLocal.set(huyaDeliveryToken, { localId, accountEpoch: huyaAccountEpoch })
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
    const douyuLotteryActivityId = this.danmakuState.connected && !gift && typeof payload.room === 'string' && receivedAt !== undefined
      ? this.matchDouyuLotteryCommand?.({ room: payload.room, text: payload.text, receivedAt }) : null
    this.pushDanmaku({
      text: payload.text,
      user: typeof payload.username === 'string' ? payload.username.trim() || '匿名' : '匿名',
      color: colorForIndex(typeof payload.color === 'number' ? payload.color : 0),
      platform, receivedAt,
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
    if (!connected && this.danmakuState.room?.startsWith('huya:')
      && (this.danmakuState.connected || state === 'reconnecting' || state === 'closed' || state === 'error')) {
      this.retractHuyaOptimisticOnDisconnect()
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
    // During an anti-spoiler peer-sync wait hold, keep danmaku parked on the media timeline
    // instead of flushing future messages early.
    if (paused && this.peerWaitHold !== null) {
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
    let merged = false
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
      if (result.kind === 'hide') continue
      if (result.kind === 'merge') {
        const update = (value: DanmakuMessage) => value.duplicateGroupId === result.groupId ? { ...value, duplicateCount: result.count } : value
        for (let i = 0; i < visibleForChat.length; i++) visibleForChat[i] = update(visibleForChat[i]!)
        for (let i = 0; i < overlayOut.length; i++) overlayOut[i] = update(overlayOut[i]!)
        this.chatLog = this.chatLog.map(update)
        merged = true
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
          echo.settled = true
          echo.chatMessageId = finalMessage.id
          echo.chatMessage = finalMessage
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
            if (matchedPending.timer !== null) clearTimeout(matchedPending.timer)
            this.pendingHuyaSends.delete(matchedPending.localId)
            const queuedIdx = overlayOut.findIndex(item => item.id === matchedPending!.localId)
            if (queuedIdx >= 0) overlayOut.splice(queuedIdx, 1)
            const tempIndex = this.chatLog.findIndex(item => item.id === matchedPending!.localId)
            if (tempIndex >= 0) {
              const copy = this.chatLog.slice()
              copy[tempIndex] = finalMessage
              this.chatLog = this.trimChatLog(copy)
            } else {
              this.chatLog = this.trimChatLog(this.chatLog.concat(finalMessage))
            }
            this.chatTotal += 1
            chatMutated = true
            if (matchedPending.overlaySpawned) {
              this.emitHuyaOverlayEvent({ kind: 'upgrade', id: matchedPending.localId, message: finalMessage })
            } else {
              overlayOut.push(finalMessage)
            }
            continue
          }
        }
      }
      visibleForChat.push(finalMessage)
      overlayOut.push(finalMessage)
    }
    if (visibleForChat.length > 0) this.recordChat(visibleForChat)
    else if (merged || chatMutated) for (const listener of this.chatListeners) listener()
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
    this.cancelLiveCatchup(false)
    this.stopPlaybackObservation()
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
    this.cancelPeerSyncWait(false)
    this.cancelLiveCatchup(false)
    this.rateArbiter.resetAll()
    this.manualInterventionListeners.clear()
    this.stopPlaybackObservation()
    this.releaseStorageSync?.()
    this.releaseFeatures?.()
    this.releaseLoginEvents?.()
    this.releaseLiveSeal?.()
    this.releaseRecovered?.()
    this.invalidateOffsetRequests()
    this.disposed = true
    this.releaseBuffer?.()
    for (const timer of this.pictureTimers) clearTimeout(timer)
    for (const cancel of this.pendingQualityWaits) cancel()
    for (const role of SOURCE_ROLES) {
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
    this.autoSync.dispose()
    this.frameSampler?.dispose()
    this.engine.dispose()
    this.listeners.clear()
  }
}

export function roleName(role: SourceRole): string {
  return role === 'official' ? '画面' : '解说'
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
