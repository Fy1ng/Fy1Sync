import { spawn, type SpawnOptions } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Writable } from 'node:stream'
import { BufferRoute, type BufferRole, type LlhlsRouteState } from './bufferRoute'
import { LlhlsSegmenter, type LlhlsPartRecord, type LlhlsPublishedPart, type LlhlsSealedSegment } from './llhlsSegmenter'
import { locateTool, ToolError } from './toolLocator'
import { pullAdaptive, type AdaptiveSource } from './adaptivePuller'
import { adaptiveTransport, type AdaptiveTransport } from './adaptiveTransport'
import { pullRtmp, type RtmpMediaHint, type RtmpMediaInfo, type RtmpSource } from './rtmpClient'
import { isStreamId } from './streamIdentity'
import { parseRtmpUrl } from '../src/core/rtmpUrl'
import { DEFAULT_BUFFER_RETENTION_SECONDS, MAX_BUFFER_RETENTION_SECONDS } from '../src/core/types'
import { classifyFfmpegStderr, classifyNetworkFailure, isNonRetryableStreamFailure, streamFailureForCode, StreamFailureError, type StreamFailure } from '../server/networkFailure'
import { cleanProxyEnvironment, type NetworkContext } from '../server/networkPolicy'
import type { MediaNetworkOptions } from '../server/mediaNetworkOptions'
import type { QualityOption, VideoCodec } from '../server/platforms/types'
import { hasSensitiveHeaders, type Resolver } from '../server/safeFetch'
export { cleanProxyEnvironment } from '../server/networkPolicy'

export type Role = BufferRole
export interface BufferCommercialBreak {
  /** Whether the upstream live edge is currently inside a stitched commercial break. */
  live: boolean
  /** Contiguous [startSeconds, endSeconds] offsets within the published buffer window. */
  ranges: [number, number][]
}
export interface BufferStreamMetadata {
  quality?: string
  videoCodec?: VideoCodec
  audioCodec?: 'eac3'
  qualities?: QualityOption[]
  bufferGeneration?: number
  bufferRetainSeconds?: number
  producerId?: number
  notes?: string[]
  /** True when this stream is served via experimental sub-second CMAF / LL-HLS local DVR. */
  lowLatency?: boolean
}
export interface BufferLastRunInfo {
  published: boolean
  stable: boolean
  publishedDurationMs: number
  observedMedia: boolean
  reason: string
  failure?: StreamFailure
}
export interface BufferResolveOptions {
  excludeFailed?: boolean
  resetFailures?: boolean
  /** Factual outcome summary of the previous run that triggered this reconnect. */
  lastRun?: BufferLastRunInfo
  /** True when the session reached its normal retry limit and granted one final quality-fallback reconnect pass. */
  forceQualityFallback?: boolean
}
export interface BufferInput {
  url: string
  audioUrl?: string
  headers?: Record<string, string>
  realtime?: boolean
  adaptive?: AdaptiveSource
  rtmp?: RtmpSource
  refreshAdaptive?: (signal: AbortSignal) => Promise<AdaptiveSource | undefined>
  qualityHeight?: number
  /** Height of a non-adaptive low-bitrate primary stream (e.g. separated AV1/VP9 HLS) eligible for HLS fallback. */
  fallbackHeight?: number
  fallbackFromHeight?: number
  /** True for YouTube inputs eligible for bounded per-run codec/HLS candidate fallback. */
  youtubeCodecFallback?: boolean
  /** Confirmed codec of a fallback candidate for accurate user notice wording. */
  toCodecHint?: 'av1' | 'vp9' | 'h264'
  proxyUrl?: string
  network?: NetworkContext
  readFailure?: () => StreamFailure | undefined
  /** Optional cumulative observed media bytes for pre-first-segment progress tracking. */
  readBytes?: () => number
  readCommercialBreak?: () => boolean
  gatewayHls?: boolean
  /** True when stream resolution confirmed an HLS playlist input (even without MediaGateway). */
  hlsInput?: boolean
  fmp4?: boolean
  /** Explicit override for experimental sub-second CMAF / LL-HLS local DVR mode. */
  lowLatency?: boolean
  aacAdtsToAsc?: boolean
  videoCodec?: VideoCodec
  audioCodec?: 'aac' | 'eac3'
  inputContainer?: 'fmp4' | 'ts' | 'flv'
  /** Max consecutive pre-first-segment media 401/403 failures before failing fast (1 = immediate, >1 = rotate CDNs first). */
  preSegmentAuthLimit?: number
  /** True when an unstable post-publish 401/403 or server-EOF failure may run one bounded quality-fallback pass even at the normal retry limit. */
  allowPostPublishQualityFallback?: boolean
  /** Invoked when a reconnect changes output container and rotates the buffer playlist URL. */
  onUrlRotated?: (url: string, generation: string) => void
  /** Optional synchronous pre-publish gate; returning false prevents publishing segments, playlist, route, or notice. */
  canPublishRun?: () => boolean
  /** Invoked when a run seals & publishes its first segment; returning false aborts publication cleanly. */
  onRunPublished?: (info: { url: string; generation: string; containerRotated: boolean; lowLatency?: boolean }) => boolean | void
  /** Invoked whenever this session emits a BufferState transition. */
  onStateChange?: (state: BufferState) => void
}
export interface BufferNotice {
  code: 'youtube-adaptive-fallback'
  fromHeight: number
  toHeight: number
  toCodec?: 'av1' | 'vp9' | 'h264'
}
export type BufferPhase = 'starting' | 'buffering' | 'ready' | 'stalled' | 'reconnecting' | 'failed' | 'stopped'
export type BufferLowLatencyStatus = 'active' | 'fallback' | 'unsupported-input' | 'unsupported-codec'
export interface BufferState {
  role: Role
  state: BufferPhase
  seconds: number
  /** Active local DVR retention window (seconds) for this buffer session. */
  retainSeconds?: number
  attempt?: number
  retryInMs?: number
  reason?: string
  notice?: BufferNotice
  commercialBreak?: BufferCommercialBreak
  failure?: StreamFailure
  retriesRemaining?: number
  hasVideo?: boolean
  audioOnly?: boolean
  completeSegments?: number
  /** Internal current run id while buffering (stripped before IPC emission). */
  runId?: number
  /** Internal monotonic FFmpeg packet progress count for the current run (stripped before IPC emission). */
  packetProgress?: number
  /** Active buffer playback generation id; changes on fresh start/commit or container switch. */
  generation?: string
  /** Active local capability playlist URL when published. */
  url?: string
  /** True when the active local buffer publishes sub-second LL-HLS partial segments. */
  lowLatency?: boolean
  /** Detailed low-latency mode status (present when active, auto-fallen back, or skipped while opted in). */
  lowLatencyStatus?: BufferLowLatencyStatus
  /** Synced published stream metadata attached by Acquisition when forwarding buffer states. */
  stream?: BufferStreamMetadata
}
export interface StagedBuffer {
  readonly generation: string
  readonly url: string
  commit(): { url: string; generation: string }
  discard(): Promise<void>
}
export interface BufferStartOptions {
  /** Optional pre-allocated generation token so callers own the handle before async mkdir completes. */
  generation?: string
  /** Optional local DVR retention window (seconds) for this buffer session (bounded by `maxRetainSeconds`). */
  retainSeconds?: number
}
export interface BufferChild {
  pid?: number
  once(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'close', listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
  stderr?: { resume(): unknown; on?(event: 'data', listener: (data: Buffer | string) => void): unknown } | null
  stdout?: { on(event: 'data', listener: (data: Buffer | string) => void): unknown; pause?(): unknown; resume?(): unknown } | null
  stdin?: Writable | null
  stdio?: (unknown | null)[]
}
export interface BufferClock { now(): number; setTimeout(callback: () => void, delay: number): unknown; clearTimeout(handle: unknown): void }
export interface BufferManagerOptions {
  userDataDir: string
  ffmpegPath?: string | (() => Promise<string>)
  spawn?: (file: string, args: string[], options: SpawnOptions) => BufferChild
  killTree?: (child: BufferChild) => Promise<void>
  clock?: BufferClock
  retainSeconds?: number
  /** Upper ceiling on per-session `retainSeconds` overrides (defaults to `max(retainSeconds, 600)`). */
  maxRetainSeconds?: number
  readySeconds?: number
  pollIntervalMs?: number
  stallTimeoutMs?: number
  firstSegmentTimeoutMs?: number
  backoffMs?: number[]
  maxReconnects?: number
  deleteGraceMs?: number
  adaptiveFailures?: number
  pullAdaptive?: typeof pullAdaptive
  adaptiveTransport?: typeof adaptiveTransport
  pullRtmp?: typeof pullRtmp
  dns?: Resolver
  /** Optional directory creator override for testing async mkdir/stop/dispose races. */
  makeDir?: (target: string) => Promise<void>
  /** Optional directory remover override for testing EBUSY / cleanup resilience. */
  removeDir?: (target: string) => Promise<void>
  /** Optional sealed-segment lstat override for testing transient EBUSY partial-scan recovery. */
  statSegment?: typeof lstat
  /** Enable built-in sub-second LL-HLS local DVR automatically for eligible continuous streams. */
  lowLatencyByDefault?: boolean
}
export interface HlsSegment { uri: string; duration: number; programDateTime?: string; discontinuity?: boolean; init?: string }
export interface BufferSegmentSnapshot extends HlsSegment { sequence: number }
export interface BufferRoleSnapshot {
  role: Role
  generation: string
  directory: string
  segments: readonly BufferSegmentSnapshot[]
  nextSequence: number
  removedDiscontinuities: number
}
export interface BufferFileLease {
  readonly directory: string
  readonly uris: readonly string[]
  release(): void
}
export interface ManifestBlock {
  firstSequence: number
  count: number
  byteLength: number
  hash: Buffer
  startInit?: string
  endInit?: string
}
export interface ManifestCursor {
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  ino: bigint
  dev: bigint
  fullHash: Buffer
  sequence: number
  segmentCount: number
  lastSequence: number
  lastInit?: string
  tailBlockStart: number
  tailBlockStartInit?: string
  tailBlockCount: number
  blocks: ManifestBlock[]
  cleanEof: boolean
}
export interface ManifestReadResult {
  unchanged: boolean
  mode: 'unchanged' | 'append' | 'tail' | 'full'
  startSequence: number
  segments: HlsSegment[]
  cursor: ManifestCursor
}
interface Segment extends HlsSegment { sequence: number; commercialBreak?: boolean; parts?: readonly LlhlsPartRecord[] }
interface Run {
  id: number; directory: string; targetGeneration?: string; published: boolean; resolved: boolean; stable?: boolean
  lowLatency: boolean; lowLatencyStatus?: BufferLowLatencyStatus; segmenter?: LlhlsSegmenter; segmenterError?: string; lastPartProgress: number
  backpressured?: boolean; backpressureSince?: number; lastDiskWriteProgress?: number
  pendingInit?: { uri: string; bytes: Uint8Array<ArrayBuffer> }
  pendingParts: Map<string, { record: LlhlsPartRecord; bytes: Uint8Array<ArrayBuffer> }>
  llPublishChain: Promise<void>
  child?: BufferChild; exited: boolean; exitCode: number | null; exitSignal: NodeJS.Signals | null; finishing: boolean; lastSequence: number
  isRtmp: boolean; expectVideo: boolean; rtmpMediaHintRelaunch: boolean; rtmpMissingVideo: boolean
  poll?: unknown; watcher?: FSWatcher; watchDebounce?: ReturnType<typeof setTimeout>; refresh?: Promise<void>; finishTask?: Promise<void>; lastProgress: number; firstProgress?: number
  abort?: AbortController; transport?: AdaptiveTransport; pulling?: Promise<void>
  videoCodec?: BufferInput['videoCodec']; preSegmentAuthLimit?: number; allowPostPublishQualityFallback?: boolean; outputContainer?: 'fmp4' | 'ts'; pendingNotice?: BufferNotice
  startedAt: number; lastBytesProgress?: number; lastPipeWriteProgress?: number; lastPacketProgress: number; packetProgressed: boolean; packetProgressCount: number; lastObservedBytes: number; lastTotalSize: number
  frame: number; outputTime: number; hasVideo: boolean; seenFrameMetric: boolean; audioOnly: boolean; aacBsfIncompatible: boolean; failure?: StreamFailure; stderrFailure?: StreamFailure; stderrFailureBaselineSeq?: number; stderrFailureVersion: number; stderrFailureSealedCount: number; proxy: boolean
  manifest?: ManifestCursor
  readFailure?: () => StreamFailure | undefined
  /** Optional cumulative observed media bytes for pre-first-segment progress tracking. */
  readBytes?: () => number
  readCommercialBreak?: () => boolean
  onUrlRotated?: (url: string, generation: string) => void
  canPublishRun?: BufferInput['canPublishRun']
  onRunPublished?: BufferInput['onRunPublished']
  publishRejected?: boolean
  llhlsFinalized?: boolean
}
interface RoleSession {
  role: Role; readonly sessionToken: string; generation: string; directory: string; retention: number; url?: string; resolve: (hlsOnly?: boolean, options?: BufferResolveOptions) => Promise<BufferInput>; cancelled: boolean
  staged: boolean; onState?: (state: BufferState) => void; onSessionState?: (state: BufferState) => void; stagedDiscard?: Promise<void>
  run?: Run; nextRun: number; nextSequence: number; removedDiscontinuities: number; segments: Segment[]
  discarded: { uri: string; deleteAfter: number; retries?: number }[]; attempts: number; retry?: unknown
  fallbackHeight?: number; adaptiveAttempts: number; youtubeCodecFallback: boolean; youtubeCodecFallbackSteps: number; hlsCandidateAttempts: number
  preSegmentAuthFailures: number; lastPreSegmentAuthFailure?: StreamFailure; usedPostPublishFallbackPass: boolean; postPublishFallbackRetriesRemaining: number; hlsOnly: boolean; disableAacBsf: boolean; notice?: BufferNotice
  rtmpExpectVideo: boolean; rtmpExpectAudio: boolean; rtmpVideoCodecHint?: 'hevc'; rtmpHintRelaunches: number
  outputContainer?: 'fmp4' | 'ts'
  publishedVideoCodec?: VideoCodec | 'avc'
  lowLatency?: boolean
  lowLatencyStatus?: BufferLowLatencyStatus
  disableLowLatency: boolean
  openSequence: number
  openParts: LlhlsPartRecord[]
  openPartBlobs: Map<string, Uint8Array<ArrayBuffer>>
  initBlobs: Map<string, Uint8Array<ArrayBuffer>>
  retiredParts: { uri: string; deleteAfter: number }[]
  media?: Readonly<MediaNetworkOptions>
}
const MAX_YOUTUBE_CODEC_FALLBACK_STEPS = 4
const NON_RETRYABLE_RTMP_BUFFER_CODES = new Set([
  'media-network-boundary',
  'bad-scheme',
  'invalid-url',
  'tls-certificate',
])
const defaultClock: BufferClock = { now: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) }
const ROLES: Role[] = ['official', 'commentary']
const SEGMENT = /^segment_\d+_(\d{9})\.(?:ts|m4s)$/
const INIT = /^init_\d+\.mp4$/
const GENERATION_TOKEN = /^[a-zA-Z0-9_-]{1,128}$/
// This limits ffmpeg's private manifest memory only. The published window is
// independently selected by summed EXTINF durations, never by this count.
const RAW_MANIFEST_SEGMENTS = 8192
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const MANIFEST_INCREMENTAL_MIN_BYTES = 1024
const MANIFEST_BLOCK_SEGMENTS = 128
const PUBLISH_RETRY_MS = [10, 25, 50, 100, 150, 200] as const
const MAX_DISCARD_RETRIES = 20
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const PENDING_CLEANUP_RETRY_MS = 500
const LLHLS_PART_HISTORY_SEGMENTS = 3
const LLHLS_MIN_PART_TARGET_SECONDS = 0.5
const LLHLS_MIN_HOLD_BACK_SECONDS = 1.5

export class BufferManager {
  private readonly sessionId = randomUUID()
  private readonly sessionRoot: string
  private readonly route: BufferRoute
  private readonly roles = new Map<Role, RoleSession>()
  private readonly stagedSessions = new Set<RoleSession>()
  private readonly pendingRetirements = new Set<Promise<void>>()
  private readonly pendingCleanupDirs = new Set<string>()
  private readonly activeFileLeases = new Map<string, Map<string, number>>()
  private cleanupRetryTimer?: unknown
  private readonly listeners = new Set<(state: BufferState) => void>()
  private readonly snapshotListeners = new Set<(role: Role, snapshot: BufferRoleSnapshot | null) => void>()
  private readonly kills = new WeakMap<BufferChild, Promise<void>>()
  private readonly states = new Map<Role, BufferState>()
  private readonly transitions = new Map<Role, Promise<unknown>>()
  private readonly clock: BufferClock
  private readonly retention: number
  private readonly maxRetention: number
  private readonly ready: number
  private readonly pollMs: number
  private readonly stallMs: number
  private readonly firstSegmentMs: number
  private readonly backoff: number[]
  private readonly maxReconnects: number
  private readonly deleteGraceMs: number
  private readonly adaptiveFailures: number
  private readonly lowLatencyByDefault: boolean
  private disposed = false
  private disposal?: Promise<void>

  constructor(private readonly options: BufferManagerOptions) {
    this.sessionRoot = path.resolve(options.userDataDir, 'buffer', this.sessionId)
    this.route = new BufferRoute(this.sessionId, this.sessionRoot, undefined, path.resolve(options.userDataDir))
    this.clock = options.clock ?? defaultClock
    this.retention = positive(options.retainSeconds ?? DEFAULT_BUFFER_RETENTION_SECONDS)
    this.maxRetention = positive(options.maxRetainSeconds ?? Math.max(this.retention, MAX_BUFFER_RETENTION_SECONDS))
    this.ready = positive(options.readySeconds ?? 4)
    this.pollMs = positive(options.pollIntervalMs ?? 250)
    this.stallMs = positive(options.stallTimeoutMs ?? 25_000)
    this.firstSegmentMs = positive(options.firstSegmentTimeoutMs ?? 120_000)
    this.backoff = [...(options.backoffMs ?? [1000, 2000, 5000, 10_000, 15_000])]
    if (!this.backoff.length || this.backoff.some(ms => !Number.isFinite(ms) || ms < 0)) throw new Error('invalid buffer backoff')
    this.maxReconnects = options.maxReconnects ?? this.backoff.length
    if (!Number.isSafeInteger(this.maxReconnects) || this.maxReconnects < 0) throw new Error('invalid buffer retry limit')
    this.deleteGraceMs = options.deleteGraceMs ?? 10_000
    if (!Number.isFinite(this.deleteGraceMs) || this.deleteGraceMs < 0) throw new Error('invalid buffer deletion grace')
    this.adaptiveFailures = options.adaptiveFailures ?? 2
    if (!Number.isSafeInteger(this.adaptiveFailures) || this.adaptiveFailures < 2) throw new Error('invalid adaptive failure limit')
    this.lowLatencyByDefault = options.lowLatencyByDefault === true
    for (const role of ROLES) this.states.set(role, { role, state: 'stopped', seconds: 0 })
  }

  /** Resolving and buffering continue asynchronously; events report readiness. */
  async start(
    role: Role,
    resolve: (hlsOnly?: boolean, options?: BufferResolveOptions) => Promise<BufferInput>,
    options?: BufferStartOptions,
  ): Promise<{ url: string; generation: string }> {
    assertRole(role)
    if (this.disposed) throw new Error('缓冲管理器已关闭')
    const generation = allocateGeneration(options?.generation)
    const previous = this.roles.get(role)
    if (previous) this.cancel(previous)
    const retention = options?.retainSeconds !== undefined
      ? Math.min(this.maxRetention, Math.max(20, positive(options.retainSeconds)))
      : this.retention
    const session: RoleSession = {
      role, sessionToken: generation, generation, directory: path.join(this.sessionRoot, role, generation), retention, resolve, cancelled: false, staged: false,
      nextRun: 0, nextSequence: 0, removedDiscontinuities: 0, segments: [], discarded: [], attempts: 0, adaptiveAttempts: 0, youtubeCodecFallback: false, youtubeCodecFallbackSteps: 0, hlsCandidateAttempts: 0, preSegmentAuthFailures: 0, usedPostPublishFallbackPass: false, postPublishFallbackRetriesRemaining: 0, hlsOnly: false, disableAacBsf: false,
      rtmpExpectVideo: false, rtmpExpectAudio: false, rtmpHintRelaunches: 0,
      disableLowLatency: false, openSequence: 1, openParts: [], openPartBlobs: new Map(), initBlobs: new Map(), retiredParts: [],
    }
    this.roles.set(role, session)
    this.emit(session, 'starting')
    this.triggerPendingCleanupSweep()
    return await this.transition(role, async () => {
      if (previous) await this.cleanup(previous, true)
      if (!this.current(session)) throw new Error('缓冲操作已取消')
      await this.makeDirectoryTracked(session.directory)
      if (!this.current(session)) {
        this.retireDirectoryInBackground(session.directory)
        throw new Error('缓冲操作已取消')
      }
      const url = this.route.activate(role, session.generation, session.directory)
      session.url = url
      await this.publish(session)
      if (!this.current(session)) {
        this.retireDirectoryInBackground(session.directory)
        throw new Error('缓冲操作已取消')
      }
      void this.launch(session)
      return { url, generation: session.generation }
    }).catch(error => {
      if (this.current(session)) this.fail(session, 'buffer-write-failed')
      throw error
    })
  }

  /**
   * Buffer a candidate stream in an isolated directory without disturbing the active published
   * buffer or route for `role`. Call `commit()` once playable, or `discard()` on failure/cancel.
   */
  async stage(
    role: Role,
    resolve: (hlsOnly?: boolean, options?: BufferResolveOptions) => Promise<BufferInput>,
    onState?: (state: BufferState) => void,
    options?: BufferStartOptions,
  ): Promise<StagedBuffer> {
    assertRole(role)
    if (this.disposed) throw new Error('缓冲管理器已关闭')
    const generation = allocateGeneration(options?.generation)
    const retention = options?.retainSeconds !== undefined
      ? Math.min(this.maxRetention, Math.max(20, positive(options.retainSeconds)))
      : this.retention
    const session: RoleSession = {
      role, sessionToken: generation, generation, directory: path.join(this.sessionRoot, role, generation), retention, resolve, cancelled: false, staged: true, onState,
      nextRun: 0, nextSequence: 0, removedDiscontinuities: 0, segments: [], discarded: [], attempts: 0, adaptiveAttempts: 0, youtubeCodecFallback: false, youtubeCodecFallbackSteps: 0, hlsCandidateAttempts: 0, preSegmentAuthFailures: 0, usedPostPublishFallbackPass: false, postPublishFallbackRetriesRemaining: 0, hlsOnly: false, disableAacBsf: false,
      rtmpExpectVideo: false, rtmpExpectAudio: false, rtmpHintRelaunches: 0,
      disableLowLatency: false, openSequence: 1, openParts: [], openPartBlobs: new Map(), initBlobs: new Map(), retiredParts: [],
    }
    this.stagedSessions.add(session)
    this.triggerPendingCleanupSweep()
    const discard = (): Promise<void> => {
      if (session.stagedDiscard) return session.stagedDiscard
      const task = (async () => {
        if (!this.stagedSessions.has(session) && this.roles.get(role) === session) return
        this.stagedSessions.delete(session)
        this.cancelDetached(session)
        await this.cleanup(session, true)
      })()
      session.stagedDiscard = task
      // Register synchronously BEFORE any await so dispose() never finishes ahead of an in-flight discard().
      this.trackBackgroundOp(task)
      return task
    }
    try {
      await this.makeDirectoryTracked(session.directory)
      if (!this.current(session)) throw new Error('缓冲操作已取消')
      await this.publish(session)
      if (!this.current(session)) throw new Error('缓冲操作已取消')
      this.emit(session, 'starting')
      void this.launch(session)
    } catch (error) {
      await discard()
      throw error
    }
    const sessionId = this.sessionId
    return {
      get generation() { return session.generation },
      get url() { return session.url ?? `app://app/buffer/${sessionId}/${role}/${session.generation}/index.m3u8` },
      commit: (): { url: string; generation: string } => {
        if (this.disposed || session.cancelled || !this.stagedSessions.has(session)) throw new Error('缓冲操作已取消')
        // Strictly synchronous atomic handoff: zero await points between retiring the previous
        // active role and activating the new generation, so no concurrent caller can interleave.
        const previous = this.roles.get(role)
        if (previous) this.cancelDetached(previous)
        this.stagedSessions.delete(session)
        session.staged = false
        session.onState = undefined
        this.roles.set(role, session)
        const url = this.route.activate(role, session.generation, session.directory)
        session.url = url
        this.hydrateActiveRoute(session)
        this.notifySnapshot(role, this.snapshot(role))
        const phase: BufferPhase = session.run && this.isReady(session, session.run) ? 'ready' : 'buffering'
        this.emit(session, phase)
        if (previous) this.retireInBackground(previous)
        this.triggerPendingCleanupSweep()
        return { url, generation: session.generation }
      },
      discard,
    }
  }

  /** Stop only if `role` is still owned by `generation` or its immutable initial `sessionToken`. */
  async stopGeneration(role: Role, generation: string): Promise<void> {
    assertRole(role)
    const matchesToken = (item: RoleSession) => item.generation === generation || item.sessionToken === generation
    const active = this.roles.get(role)
    const matchedActive = active && matchesToken(active) ? active : undefined
    if (matchedActive) { this.cancel(matchedActive); this.roles.delete(role) }
    const matchedStaged = [...this.stagedSessions].filter(item => item.role === role && matchesToken(item))
    for (const item of matchedStaged) {
      this.stagedSessions.delete(item)
      this.cancelDetached(item)
    }
    if (!matchedActive && matchedStaged.length === 0) return
    await this.transition(role, async () => {
      await Promise.all([
        ...(matchedActive ? [this.cleanup(matchedActive, true)] : []),
        ...matchedStaged.map(item => this.cleanup(item, true)),
      ])
      if (matchedActive && !this.roles.has(role)) this.notify({ role, state: 'stopped', seconds: 0 })
    })
  }

  stateOf(role: Role): BufferState | undefined {
    assertRole(role)
    const state = this.states.get(role)
    return state ? { ...state } : undefined
  }

  async stop(role: Role): Promise<void> {
    assertRole(role)
    const session = this.roles.get(role)
    if (session) { this.cancel(session); this.roles.delete(role) }
    const staged = [...this.stagedSessions].filter(item => item.role === role)
    for (const item of staged) {
      this.stagedSessions.delete(item)
      this.cancelDetached(item)
    }
    await this.transition(role, async () => {
      await Promise.all([
        ...(session ? [this.cleanup(session, true)] : []),
        ...staged.map(item => this.cleanup(item, true)),
      ])
      // A newer start must keep its own starting state.
      if (!this.roles.has(role)) this.notify({ role, state: 'stopped', seconds: 0 })
    })
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    if (this.cleanupRetryTimer !== undefined) {
      this.clock.clearTimeout(this.cleanupRetryTimer)
      this.cleanupRetryTimer = undefined
    }
    this.disposal = (async () => {
      const stagedRoles = [...this.stagedSessions].map(item => item.role)
      await Promise.all([...new Set([...ROLES, ...this.roles.keys(), ...this.transitions.keys(), ...stagedRoles])].map(role => this.stop(role)))
      const remainingStaged = [...this.stagedSessions]
      this.stagedSessions.clear()
      for (const item of remainingStaged) this.cancelDetached(item)
      await Promise.all(remainingStaged.map(item => this.cleanup(item, true)))
      // Drain all tracked in-flight discards, mkdirs and background retirements (including
      // follow-up cleanups spawned after an in-flight mkdir finishes during disposal).
      while (this.pendingRetirements.size > 0) {
        await Promise.allSettled([...this.pendingRetirements])
      }
      if (this.pendingCleanupDirs.size > 0) {
        const dirs = [...this.pendingCleanupDirs]
        this.pendingCleanupDirs.clear()
        await Promise.allSettled(dirs.map(dir => this.removeDirectorySafe(dir, true, false)))
      }
      this.route.clear()
      await this.removeDirectorySafe(this.sessionRoot, true, false)
      this.listeners.clear()
      this.snapshotListeners.clear()
    })()
    return this.disposal
  }
  subscribe(listener: (state: BufferState) => void): () => void {
    this.listeners.add(listener)
    for (const state of this.states.values()) { try { listener({ ...state }) } catch { /* Observers cannot stop buffering. */ } }
    return () => { this.listeners.delete(listener) }
  }
  snapshot(role: Role): BufferRoleSnapshot | null {
    assertRole(role)
    const session = this.roles.get(role)
    if (!session || session.cancelled) return null
    return {
      role: session.role,
      generation: session.generation,
      directory: session.directory,
      segments: session.segments.map(({ commercialBreak: _commercialBreak, parts: _parts, ...segment }) => ({ ...segment })),
      nextSequence: session.nextSequence,
      removedDiscontinuities: session.removedDiscontinuities,
    }
  }
  subscribeSnapshots(listener: (role: Role, snapshot: BufferRoleSnapshot | null) => void): () => void {
    this.snapshotListeners.add(listener)
    for (const role of this.roles.keys()) {
      try { listener(role, this.snapshot(role)) } catch { /* Isolate snapshot observers. */ }
    }
    return () => { this.snapshotListeners.delete(listener) }
  }
  /**
   * Synchronously pin a set of buffer segment/init filenames inside `directory` so sliding-window
   * eviction and background directory retirement defer deletion until the caller finishes its
   * short-lived copy and calls `release()`. Never holds OS file handles inside the live buffer.
   */
  acquireFileLease(directory: string, uris: readonly string[]): BufferFileLease {
    const dirKey = path.resolve(directory)
    const unique = [...new Set(uris.filter(uri => typeof uri === 'string' && uri.length > 0 && !uri.includes('/') && !uri.includes('\\') && uri !== '.' && uri !== '..'))]
    let counts = this.activeFileLeases.get(dirKey)
    if (!counts && unique.length > 0) {
      counts = new Map()
      this.activeFileLeases.set(dirKey, counts)
    }
    if (counts) {
      for (const uri of unique) counts.set(uri, (counts.get(uri) ?? 0) + 1)
    }
    let released = false
    return {
      directory: dirKey,
      uris: unique,
      release: () => {
        if (released) return
        released = true
        const current = this.activeFileLeases.get(dirKey)
        if (current) {
          for (const uri of unique) {
            const next = (current.get(uri) ?? 0) - 1
            if (next <= 0) current.delete(uri)
            else current.set(uri, next)
          }
          if (current.size === 0) this.activeFileLeases.delete(dirKey)
        }
        if (!this.disposed && !this.isDirectoryLeased(dirKey) && this.pendingCleanupDirs.has(dirKey)) {
          this.triggerPendingCleanupSweep()
        }
      },
    }
  }
  private isFileLeased(directory: string, uri: string): boolean {
    const counts = this.activeFileLeases.get(path.resolve(directory))
    return counts ? (counts.get(uri) ?? 0) > 0 : false
  }
  private isDirectoryLeased(directory: string): boolean {
    const counts = this.activeFileLeases.get(path.resolve(directory))
    return Boolean(counts && counts.size > 0)
  }
  handle(request: Request): Promise<Response> { return this.route.handle(request) }
  activeWaiterCount(role?: Role): number { return this.route.activeWaiterCount(role) }

  private hydrateActiveRoute(session: RoleSession): void {
    if (session.staged || !this.current(session)) return
    for (const [uri, bytes] of session.initBlobs) {
      this.route.setSegment(session.role, session.generation, uri, bytes)
    }
    if (session.lowLatency) {
      const partCutoff = Math.max(0, session.segments.length - LLHLS_PART_HISTORY_SEGMENTS)
      for (let index = partCutoff; index < session.segments.length; index++) {
        const seg = session.segments[index]!
        for (const part of seg.parts ?? []) {
          this.route.setPart(session.role, session.generation, part.uri, {
            segmentUri: seg.uri,
            byteOffset: part.byteOffset,
            byteLength: part.byteLength,
          })
        }
      }
      for (const part of session.openParts) {
        this.route.setPart(
          session.role,
          session.generation,
          part.uri,
          { byteOffset: part.byteOffset, byteLength: part.byteLength },
          session.openPartBlobs.get(part.uri),
        )
      }
      if (session.segments.length > 0) {
        const content = renderLlHlsPlaylist(session, session.segments, session.nextSequence, session.removedDiscontinuities, session.openSequence, session.openParts)
        this.route.setPlaylist(session.role, session.generation, content, buildLlhlsRouteState(session))
      }
    } else if (session.segments.length > 0) {
      const content = renderStandardPlaylist(session.segments, session.nextSequence, session.removedDiscontinuities)
      this.route.setPlaylist(session.role, session.generation, content)
    }
  }

  private transition<T>(role: Role, operation: () => Promise<T>): Promise<T> {
    const result = (this.transitions.get(role) ?? Promise.resolve()).then(operation)
    const tail = result.then(() => {}, () => {})
    this.transitions.set(role, tail)
    void tail.then(() => {
      if (this.transitions.get(role) === tail) this.transitions.delete(role)
      if (!this.roles.has(role) && !ROLES.includes(role)) this.states.delete(role)
    })
    return result
  }
  private current(session: RoleSession, run?: Run): boolean {
    const owned = session.staged ? this.stagedSessions.has(session) : this.roles.get(session.role) === session
    return !session.cancelled && owned && (!run || session.run === run)
  }
  private emit(session: RoleSession, state: BufferPhase, extra: Partial<BufferState> = {}): void {
    if (!this.current(session)) return
    const commercialBreak = commercialBreakFor(session)
    const openSeconds = session.lowLatency && session.segments.length > 0 ? duration(session.openParts) : 0
    const totalSeconds = Math.round((duration(session.segments) + openSeconds) * 1_000_000) / 1_000_000
    const effectiveLowLatencyStatus: BufferLowLatencyStatus | undefined = session.lowLatency
      ? 'active'
      : session.disableLowLatency
        ? 'fallback'
        : session.lowLatencyStatus && session.lowLatencyStatus !== 'active'
          ? session.lowLatencyStatus
          : (session.segments.length === 0 && session.run?.lowLatencyStatus && session.run.lowLatencyStatus !== 'active'
              ? session.run.lowLatencyStatus
              : undefined)
    const payload: BufferState = {
      role: session.role, state, seconds: totalSeconds,
      retainSeconds: session.retention,
      hasVideo: session.run?.hasVideo ?? false,
      ...(session.run?.audioOnly && !session.run.expectVideo ? { audioOnly: true } : {}),
      completeSegments: session.segments.length,
      ...(session.run && (state === 'buffering' || state === 'stalled' || state === 'reconnecting')
        ? {
            runId: session.run.id,
            ...(state === 'buffering' && session.run.packetProgressed ? { packetProgress: session.run.packetProgressCount } : {}),
          }
        : {}),
      generation: session.generation,
      ...(session.url ? { url: session.url } : {}),
      ...(session.lowLatency ? { lowLatency: true } : {}),
      ...(effectiveLowLatencyStatus ? { lowLatencyStatus: effectiveLowLatencyStatus } : {}),
      ...(Number.isFinite(this.retryLimit(session)) ? { retriesRemaining: Math.max(0, this.retryLimit(session) - session.attempts)
        + (session.fallbackHeight && !session.hlsOnly ? Math.max(0, this.adaptiveFailures - session.adaptiveAttempts) : 0) } : {}),
      ...(session.notice ? { notice: session.notice } : {}),
      ...(commercialBreak ? { commercialBreak } : {}),
      ...extra,
    }
    if (session.staged) {
      try { session.onState?.(payload) } catch { /* Isolate staged observers. */ }
      return
    }
    try { session.onSessionState?.(payload) } catch { /* Isolate session state observers. */ }
    this.notify(payload)
  }
  private notify(state: BufferState): void {
    if (JSON.stringify(this.states.get(state.role)) === JSON.stringify(state)) return
    this.states.set(state.role, state)
    for (const listener of this.listeners) { try { listener({ ...state }) } catch { /* Isolate observers. */ } }
  }
  private closeWatcher(run?: Run): void {
    if (!run) return
    if (run.watchDebounce !== undefined) { clearTimeout(run.watchDebounce); run.watchDebounce = undefined }
    if (run.watcher) {
      try { run.watcher.close() } catch { /* Ignore watcher close failures. */ }
      run.watcher = undefined
    }
  }
  private attachWatcher(session: RoleSession, run: Run): void {
    // Only attach real filesystem watchers when using the system clock so deterministic
    // fake-clock tests stay driven exclusively by scheduled ticks.
    if (this.options.clock || !this.current(session, run) || run.finishing) return
    const target = `raw_${run.id}.m3u8`
    try {
      const watcher = watch(run.directory, (_event, filename) => {
        if (!this.current(session, run) || run.finishing) { this.closeWatcher(run); return }
        if (filename && String(filename) !== target) return
        if (run.watchDebounce !== undefined) return
        run.watchDebounce = setTimeout(() => {
          run.watchDebounce = undefined
          if (!this.current(session, run) || run.finishing) return
          void this.refresh(session, run).catch(() => {})
        }, 40)
      })
      watcher.on('error', () => { this.closeWatcher(run) })
      run.watcher = watcher
    } catch { /* Fall back cleanly to the polling timer. */ }
  }
  private cancelDetached(session: RoleSession): void {
    session.cancelled = true
    if (session.retry !== undefined) this.clock.clearTimeout(session.retry)
    if (session.run?.poll !== undefined) this.clock.clearTimeout(session.run.poll)
    this.closeWatcher(session.run)
    session.run?.abort?.abort()
    session.run?.transport?.close()
  }
  private cancel(session: RoleSession): void {
    this.cancelDetached(session)
    this.route.deactivate(session.role)
    this.notifySnapshot(session.role, null)
  }
  private notifySnapshot(role: Role, snapshot: BufferRoleSnapshot | null): void {
    for (const listener of this.snapshotListeners) {
      try { listener(role, snapshot) } catch { /* Isolate snapshot observers. */ }
    }
  }

  private spawnAndAttachFfmpeg(
    session: RoleSession,
    run: Run,
    tool: string,
    args: string[],
    input: BufferInput,
  ): BufferChild {
    const child: BufferChild = (this.options.spawn ?? spawn)(tool, args, {
      cwd: run.directory, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      env: cleanProxyEnvironment(process.env),
      stdio: input.adaptive ? ['pipe', 'pipe', 'pipe', ...(run.transport?.extraPipe ? ['pipe' as const] : [])]
        : input.rtmp ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    })
    run.child = child
    child.once('error', error => {
      if (!this.current(session, run) || run.finishing) return
      run.failure = classifyNetworkFailure(error)
      void this.finish(session, run, 'ffmpeg-launch-failed')
    })
    child.once('close', (code, signal) => {
      run.exited = true
      run.exitCode = typeof code === 'number' ? code : null
      run.exitSignal = typeof signal === 'string' ? signal : null
      void this.finish(session, run, 'upstream-ended')
    })
    // Raw diagnostics may contain credentials; only bounded, redacted details cross IPC.
    let stderrTail = ''
    child.stderr?.on?.('data', data => {
      // Keep collecting stderr while the child is still closing during finishRun so real FFmpeg errors
      // arriving on stderr after an audio-only progress event are never discarded.
      if (!this.current(session, run) || run.exited) return
      const chunk = String(data)
      stderrTail = (stderrTail + chunk).slice(-2048)
      if (!session.disableAacBsf && /(?:bitstream filter[^\r\n]*aac_adtstoasc|aac_adtstoasc[^\r\n]*not supported|Error initializing bitstream filter:\s*aac_adtstoasc)/i.test(stderrTail)) {
        run.aacBsfIncompatible = true
      }
      const failure = classifyFfmpegStderr(chunk)
      if (failure) {
        const nextFailure = run.proxy && failure.stage === 'connect' && failure.code !== 'tls-certificate'
          ? { ...classifyNetworkFailure(undefined, 'proxy'), detail: failure.detail } : failure
        if (!isNonRetryableStreamFailure(run.stderrFailure) || isNonRetryableStreamFailure(nextFailure)) {
          run.stderrFailure = nextFailure
          run.stderrFailureVersion += 1
          run.stderrFailureBaselineSeq = undefined
          run.stderrFailureSealedCount = 0
        }
      }
    })
    child.stderr?.resume()
    if (run.lowLatency) {
      const startSeq = run.directory !== session.directory || session.segments.length === 0
        ? 1
        : Math.max(1, session.nextSequence)
      const segmenter = new LlhlsSegmenter({
        runId: run.id,
        directory: run.directory,
        startSequence: startSeq,
        now: () => this.clock.now(),
        callbacks: {
          onInit: info => {
            if (!this.current(session, run) || run.publishRejected || run.llhlsFinalized) return
            run.pendingInit = { uri: info.uri, bytes: info.bytes }
            run.hasVideo = info.meta.hasVideo
            run.seenFrameMetric = info.meta.hasVideo
            run.audioOnly = !info.meta.hasVideo && info.meta.hasAudio
            if (run.expectVideo && run.audioOnly && !run.hasVideo) {
              run.rtmpMissingVideo = true
              void this.finish(session, run, 'rtmp-missing-video')
              return
            }
            if (run.published && !session.staged && run.directory === session.directory) {
              session.initBlobs.set(info.uri, info.bytes)
              this.route.setSegment(session.role, session.generation, info.uri, info.bytes)
            }
          },
          onProgress: info => {
            if (!this.current(session, run) || run.finishing) return
            const ts = this.clock.now()
            if (info.hasVideo) {
              run.hasVideo = true
              run.seenFrameMetric = true
              run.audioOnly = false
            } else if (info.audioOnly) {
              run.audioOnly = true
            }
            if (info.frames > run.frame) {
              run.frame = info.frames
              run.packetProgressed = true
              run.packetProgressCount += 1
              run.lastPacketProgress = ts
            }
            if (info.outTimeUs > run.outputTime) {
              run.outputTime = info.outTimeUs
              run.packetProgressed = true
              run.packetProgressCount += 1
              run.lastPacketProgress = ts
            }
            if (info.bytes > run.lastTotalSize) {
              run.lastTotalSize = info.bytes
              run.lastBytesProgress = ts
            }
            if (run.expectVideo && run.audioOnly && !run.hasVideo) {
              run.rtmpMissingVideo = true
              void this.finish(session, run, 'rtmp-missing-video')
            }
          },
          onPart: async part => {
            await this.handleLlhlsPart(session, run, part)
          },
          onSegmentSealed: async sealed => {
            await this.handleLlhlsSealedSegment(session, run, sealed)
          },
          onBackpressureChange: paused => {
            if (!this.current(session, run) || run.finishing) return
            if (paused) {
              run.backpressured = true
              run.backpressureSince ??= this.clock.now()
              try { child.stdout?.pause?.() } catch { /* Ignore closed pipe. */ }
            } else {
              run.backpressured = false
              run.backpressureSince = undefined
              try { child.stdout?.resume?.() } catch { /* Ignore closed pipe. */ }
            }
          },
          onWriteProgress: atMs => {
            if (!this.current(session, run)) return
            run.lastDiskWriteProgress = atMs
          },
          onError: reason => {
            if (!this.current(session, run) || run.finishing) return
            run.segmenterError = reason
            void this.finish(session, run, `llhls-${reason}`)
          },
        },
      })
      run.segmenter = segmenter
      child.stdout?.on('data', data => {
        if (!this.current(session, run) || run.finishing) return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        if (buf.byteLength > 0) run.lastBytesProgress = this.clock.now()
        segmenter.push(buf)
      })
      return child
    }
    let progress = ''
    child.stdout?.on('data', data => {
      if (!this.current(session, run) || run.finishing) return
      const hadVideo = run.hasVideo
      // FFmpeg's progress pipe contains generated keys and numbers, never upstream URLs.
      progress = (progress + String(data)).slice(-4096)
      const lines = progress.split(/\r?\n/)
      progress = lines.pop() ?? ''
      for (const line of lines) {
        const match = /^(frame|out_time_us|total_size|progress)=([^\r\n]+)$/.exec(line)
        if (!match) continue
        if (match[1] === 'frame') {
          if (!/^\d{1,16}$/.test(match[2]!)) continue
          const value = Number(match[2])
          if (!Number.isSafeInteger(value)) continue
          run.seenFrameMetric = true
          run.audioOnly = false
          if (value > run.frame) { run.frame = value; run.hasVideo = true; run.packetProgressed = true; run.packetProgressCount += 1; run.lastPacketProgress = this.clock.now() }
        } else if (match[1] === 'out_time_us') {
          if (!/^\d{1,16}$/.test(match[2]!)) continue
          const value = Number(match[2])
          if (!Number.isSafeInteger(value)) continue
          if (value > run.outputTime) { run.outputTime = value; run.packetProgressed = true; run.packetProgressCount += 1; run.lastPacketProgress = this.clock.now() }
        } else if (match[1] === 'total_size') {
          if (!/^\d{1,16}$/.test(match[2]!)) continue
          const value = Number(match[2])
          if (!Number.isSafeInteger(value)) continue
          if (value > run.lastTotalSize) { run.lastTotalSize = value; run.lastBytesProgress = this.clock.now() }
        } else if (match[1] === 'progress' && (match[2] === 'continue' || match[2] === 'end')) {
          // FFmpeg always emits `frame=` before `progress=` when any video stream is mapped.
          // Advancing `out_time_us` with a completed progress block and no `frame=` metric identifies an audio-only stream.
          if (!run.seenFrameMetric && run.outputTime > 0) run.audioOnly = true
        }
      }
      if (!hadVideo && run.hasVideo && run.expectVideo) {
        // Publish any sealed segments that were withheld while waiting for FFmpeg video confirmation.
        void this.refresh(session, run, true).catch(() => {})
      }
      if (run.expectVideo && run.audioOnly && !run.hasVideo) {
        // Record missing-video separately without writing `run.failure` so real stderr/gateway failures keep priority.
        run.rtmpMissingVideo = true
        void this.finish(session, run, 'rtmp-missing-video')
        return
      }
      this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
    })
    return child
  }

  private async launch(session: RoleSession, resolveOptions?: BufferResolveOptions): Promise<void> {
    if (!this.current(session)) return
    const now = this.clock.now()
    const run: Run = { id: session.nextRun++, directory: session.directory, published: false, resolved: false, exited: false, exitCode: null, exitSignal: null, finishing: false, lastSequence: -1, lastProgress: now,
      lowLatency: false, lastPartProgress: now, pendingParts: new Map(), llPublishChain: Promise.resolve(),
      isRtmp: false, expectVideo: false, rtmpMediaHintRelaunch: false, rtmpMissingVideo: false,
      startedAt: now, lastPacketProgress: now, packetProgressed: false, packetProgressCount: 0, lastObservedBytes: 0, lastTotalSize: 0, frame: 0, outputTime: -1, hasVideo: false, seenFrameMetric: false, audioOnly: false, aacBsfIncompatible: false, stderrFailureVersion: 0, stderrFailureSealedCount: 0, proxy: false }
    session.run = run
    try {
      const tool = typeof this.options.ffmpegPath === 'function' ? await this.options.ffmpegPath() : this.options.ffmpegPath ?? await locateTool('ffmpeg')
      if (!this.current(session, run)) return
      let input: BufferInput
      try {
        input = resolveOptions
          ? await session.resolve(session.hlsOnly, resolveOptions)
          : await session.resolve(session.hlsOnly)
      } catch (error) {
        run.failure = classifyNetworkFailure(error, 'resolve')
        await this.finish(session, run, 'source-resolve-failed'); return
      }
      if (!this.current(session, run)) return
      run.resolved = true
      if (input.onStateChange) session.onSessionState = input.onStateChange
      if (input.youtubeCodecFallback) session.youtubeCodecFallback = true
      session.media = input.network?.media
      session.fallbackHeight ??= input.fallbackFromHeight ?? input.fallbackHeight ?? input.adaptive?.height
      const nextHeight = input.qualityHeight ?? 1080
      if (session.fallbackHeight && !input.adaptive && !input.fallbackHeight
        && (!session.notice
          || session.notice.toHeight !== nextHeight
          || (input.toCodecHint !== undefined && session.notice.toCodec !== input.toCodecHint))) {
        session.hlsOnly = true
        session.attempts = 0
        // Defer notice commit until this run seals and publishes a real segment (and auth/ownership accepts it).
        run.pendingNotice = {
          code: 'youtube-adaptive-fallback',
          fromHeight: session.fallbackHeight,
          toHeight: nextHeight,
          ...(input.toCodecHint ? { toCodec: input.toCodecHint } : {}),
        }
      }
      if (input.adaptive) {
        session.fallbackHeight = input.adaptive.height
        run.abort = new AbortController()
        run.transport = await (this.options.adaptiveTransport ?? adaptiveTransport)(run.abort.signal)
        if (!this.current(session, run)) { run.transport.close(); return }
      } else if (input.fallbackHeight) {
        session.fallbackHeight = input.fallbackHeight
      } else if (input.rtmp) {
        run.isRtmp = true
        // Snapshot expectVideo immutably at run launch so Run 0's media-hint update never misclassifies Run 0 itself.
        run.expectVideo = Boolean(input.rtmp.expectVideo || session.rtmpExpectVideo)
        run.abort = new AbortController()
      }
      const llDecision = classifyLowLatencyMode(input, session, this.lowLatencyByDefault)
      const useLowLatency = llDecision.active
      const useFmp4 = useLowLatency || requiresFmp4Output(input, Boolean(session.fallbackHeight))
      const nextContainer: 'fmp4' | 'ts' = useFmp4 ? 'fmp4' : 'ts'
      run.lowLatency = useLowLatency
      run.lowLatencyStatus = llDecision.status
      const nextVideoCodec = normalizedVideoCodec(input.videoCodec)
      if (
        (session.outputContainer !== undefined && session.outputContainer !== nextContainer)
        || (session.lowLatency !== undefined && session.lowLatency !== useLowLatency)
        || (useLowLatency && session.lowLatency === true && session.publishedVideoCodec !== undefined && session.publishedVideoCodec !== nextVideoCodec)
      ) {
        // Isolate cross-container, LL-HLS/legacy mode, or LL-HLS video-codec switches in their own
        // generation directory so the active old URL keeps serving untouched until atomic route rotation.
        const nextGeneration = randomUUID()
        const nextDirectory = path.join(this.sessionRoot, session.role, nextGeneration)
        await this.makeDirectoryTracked(nextDirectory)
        if (!this.current(session, run) || this.disposed) {
          this.retireDirectoryInBackground(nextDirectory)
          return
        }
        run.directory = nextDirectory
        run.targetGeneration = nextGeneration
      }
      let args: string[]
      try { args = buildFfmpegArgs(input, run.directory, run.id, run.transport?.audioInput, useFmp4, !session.disableAacBsf && input.aacAdtsToAsc !== false, useLowLatency) } catch (error) {
        run.failure = classifyNetworkFailure(error, 'resolve')
        if (session.fallbackHeight || input.adaptive || input.rtmp || input.youtubeCodecFallback) await this.finish(session, run, 'invalid-buffer-input')
        else this.fail(session, 'invalid-buffer-input')
        return
      }
      run.lastProgress = this.clock.now()
      run.startedAt = run.lastPacketProgress = run.lastProgress
      run.proxy = Boolean(input.proxyUrl)
      run.videoCodec = input.videoCodec
      run.preSegmentAuthLimit = input.preSegmentAuthLimit
      run.allowPostPublishQualityFallback = input.allowPostPublishQualityFallback
      run.outputContainer = nextContainer
      run.readFailure = input.readFailure
      run.readBytes = input.readBytes
      if (input.readBytes) {
        try {
          const initialBytes = input.readBytes()
          if (Number.isFinite(initialBytes) && initialBytes > 0) run.lastObservedBytes = initialBytes
        } catch { /* Metrics cannot interrupt startup. */ }
      }
      run.readCommercialBreak = input.readCommercialBreak
      run.onUrlRotated = input.onUrlRotated
      run.canPublishRun = input.canPublishRun
      run.onRunPublished = input.onRunPublished

      if (input.rtmp) {
        const effectiveCodecHint = input.rtmp.videoCodecHint ?? session.rtmpVideoCodecHint
        const rtmpSource: RtmpSource = {
          ...input.rtmp,
          ...(run.expectVideo ? { expectVideo: true } : {}),
          ...(input.rtmp.expectAudio || session.rtmpExpectAudio ? { expectAudio: true } : {}),
          ...(effectiveCodecHint ? { videoCodecHint: effectiveCodecHint } : {}),
          onMediaHint: (hint: RtmpMediaHint) => {
            input.rtmp?.onMediaHint?.(hint)
            if (!this.current(session, run) || run.finishing) return
            if (hint.expectVideo !== undefined) session.rtmpExpectVideo = hint.expectVideo
            if (hint.expectAudio !== undefined) session.rtmpExpectAudio = hint.expectAudio
            if (hint.videoCodec === 'hevc') session.rtmpVideoCodecHint = 'hevc'
            else if (hint.videoCodec === null) session.rtmpVideoCodecHint = undefined
            if (hint.relaunch) run.rtmpMediaHintRelaunch = true
          },
        }
        const configuredStall = session.media?.stallTimeoutMs
        const rtmpIdleTimeoutMs = configuredStall !== undefined && configuredStall > 0
          ? configuredStall
          : (session.media?.requestTimeoutMs && session.media.requestTimeoutMs > 0 ? session.media.requestTimeoutMs : this.stallMs)
        let spawned = false
        let mediaPipe: Writable | undefined
        const createOutput = (info: RtmpMediaInfo): Writable => {
          if (spawned || !this.current(session, run) || run.finishing) {
            throw new StreamFailureError({ stage: 'playback-not-ready', code: 'buffer-failed', message: 'RTMP 缓冲会话已结束' })
          }
          spawned = true
          if (info.hasVideo) {
            run.expectVideo = true
            session.rtmpExpectVideo = true
          }
          if (info.hasAudio) {
            session.rtmpExpectAudio = true
          }
          const resolvedVideoCodec: BufferInput['videoCodec'] = info.videoCodec === 'hevc'
            ? 'hevc'
            : (input.videoCodec && input.videoCodec !== 'hevc' ? input.videoCodec : undefined)
          const spawnInput: BufferInput = { ...input, videoCodec: resolvedVideoCodec }
          run.videoCodec = resolvedVideoCodec
          const spawnLl = classifyLowLatencyMode(spawnInput, session, this.lowLatencyByDefault)
          const spawnLowLatency = spawnLl.active
          run.lowLatency = spawnLowLatency
          run.lowLatencyStatus = spawnLl.status
          const nextVideoCodec = normalizedVideoCodec(resolvedVideoCodec)
          const needsIsolation = (session.outputContainer !== undefined && session.outputContainer !== 'fmp4')
            || (session.lowLatency !== undefined && session.lowLatency !== spawnLowLatency)
            || (spawnLowLatency && session.lowLatency === true && session.publishedVideoCodec !== undefined && session.publishedVideoCodec !== nextVideoCodec)
          if (needsIsolation && run.directory === session.directory) {
            const nextGeneration = randomUUID()
            const nextDirectory = path.join(this.sessionRoot, session.role, nextGeneration)
            mkdirSync(nextDirectory, { recursive: true, mode: 0o700 })
            run.directory = nextDirectory
            run.targetGeneration = nextGeneration
          } else if (!needsIsolation && run.directory !== session.directory) {
            // Reclaim session.directory if the pre-connect estimate speculatively isolated a directory
            // before RTMP metadata arrived, so continuous DVR history is preserved when modes match.
            this.retireDirectoryInBackground(run.directory)
            run.directory = session.directory
            run.targetGeneration = undefined
          }
          const spawnArgs = buildFfmpegArgs(spawnInput, run.directory, run.id, undefined, true, false, spawnLowLatency)
          const child = this.spawnAndAttachFfmpeg(session, run, tool, spawnArgs, spawnInput)
          const stdin = child.stdin
          if (!stdin) {
            throw new StreamFailureError({ stage: 'playback-not-ready', code: 'buffer-failed', message: '无法创建 RTMP 媒体管道' })
          }
          // Pending OS writes can report EPIPE after cancellation or early ffmpeg exit.
          stdin.on('error', () => {})
          mediaPipe = stdin
          if (!spawnLowLatency) this.attachWatcher(session, run)
          return stdin
        }
        // Start polling BEFORE pullRtmp spawns FFmpeg so pre-media connection/handshake stalls stay bounded.
        this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
        this.schedulePoll(session, run)
        run.pulling = (this.options.pullRtmp ?? pullRtmp)(rtmpSource, {
          createOutput,
          signal: run.abort!.signal,
          network: input.network,
          resolve: this.options.dns,
          ...(input.rtmp.maxRedirects !== undefined ? { maxRedirects: input.rtmp.maxRedirects } : {}),
          idleTimeoutMs: rtmpIdleTimeoutMs,
          backpressureTimeoutMs: 0,
          ignoreOutputEpipe: true,
          onBytes: bytes => {
            if (bytes > 0 && this.current(session, run) && !run.finishing) {
              run.lastBytesProgress = this.clock.now()
            }
          },
          onPipeWrite: bytes => {
            if (bytes > 0 && this.current(session, run) && !run.finishing) {
              run.lastPipeWriteProgress = this.clock.now()
            }
          },
        }).then(result => {
          if (result?.kind === 'media-hint-relaunch') run.rtmpMediaHintRelaunch = true
          if (mediaPipe && !mediaPipe.destroyed && !mediaPipe.writableEnded) mediaPipe.end()
          if (!this.current(session, run) || run.finishing) return
          if (result?.kind === 'media-hint-relaunch') return this.finish(session, run, 'rtmp-media-hint-relaunch')
          if (!run.child) return this.finish(session, run, 'rtmp-ended')
        }, error => {
          // Record failure BEFORE destroying mediaPipe so any synchronous child close observes run.failure.
          if (this.current(session, run) && !run.finishing) {
            run.failure = classifyNetworkFailure(error)
          }
          if (mediaPipe && !mediaPipe.destroyed) mediaPipe.destroy()
          if (!this.current(session, run) || run.finishing) return
          return this.finish(session, run, 'rtmp-pull-failed')
        })
        return
      }

      const child = this.spawnAndAttachFfmpeg(session, run, tool, args, input)
      if (input.adaptive) {
        const video = child.stdin
        const audio = run.transport?.audio ?? child.stdio?.[3] as Writable | undefined
        if (!video || !audio) { await this.finish(session, run, 'adaptive-pipe-failed'); return }
        // Pending OS writes can report EPIPE after cancellation has released the puller.
        video.on('error', () => {})
        audio.on('error', () => {})
        run.pulling = (this.options.pullAdaptive ?? pullAdaptive)(input.adaptive, {
          video, audio, signal: run.abort!.signal, network: input.network,
          ...(input.refreshAdaptive ? { refreshSource: input.refreshAdaptive } : {}),
          progress: event => {
            if (!this.current(session, run) || run.finishing) return
            const ts = this.clock.now()
            if (event.phase === 'received' && (event.bytes > 0 || event.track === 'probe')) {
              run.lastBytesProgress = ts
            } else if (event.phase === 'written' && event.bytes > 0) {
              run.lastPipeWriteProgress = ts
            }
          },
        })
          .then(() => {
            if (!this.current(session, run) || run.finishing) return
            return this.finish(session, run, 'adaptive-ended')
          }, error => {
            if (!this.current(session, run) || run.finishing) return
            run.failure = classifyNetworkFailure(error)
            return this.finish(session, run, 'adaptive-pull-failed')
          })
      }
      this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
      if (!run.lowLatency) this.attachWatcher(session, run)
      this.schedulePoll(session, run)
    } catch (error) {
      if (!this.current(session, run)) return
      run.failure = classifyNetworkFailure(error, 'playback-not-ready')
      if (error instanceof ToolError) this.fail(session, error.code)
      else await this.finish(session, run, 'ffmpeg-launch-failed')
    }
  }

  private isReady(session: RoleSession, run: Run): boolean {
    const playable = run.hasVideo || (run.audioOnly && !run.expectVideo)
    const openSeconds = session.lowLatency && session.segments.length > 0 ? duration(session.openParts) : 0
    return playable && run.lastSequence >= 0 && session.segments.length > 0 && (duration(session.segments) + openSeconds) >= this.ready
  }

  private schedulePoll(session: RoleSession, run: Run): void {
    if (!this.current(session, run) || run.finishing) return
    run.poll = this.clock.setTimeout(() => { void this.poll(session, run) }, this.pollMs)
  }
  private async poll(session: RoleSession, run: Run): Promise<void> {
    if (!this.current(session, run) || run.finishing) return
    try {
      if (!run.lowLatency) {
        await this.refresh(session, run)
      }
      if (!this.current(session, run) || run.finishing) return
      const now = this.clock.now()
      if (run.readBytes) {
        try {
          const bytes = run.readBytes()
          if (Number.isFinite(bytes) && bytes > run.lastObservedBytes) {
            run.lastObservedBytes = bytes
            run.lastBytesProgress = now
          }
        } catch { /* Metrics cannot interrupt polling. */ }
      }
      const readyBefore = (run.hasVideo || (run.audioOnly && !run.expectVideo)) && run.lastSequence >= 0
      const isReconnectOrRetry = session.segments.length > 0 || run.id > 0 || session.attempts > 0
      // Copy mode closes a segment only at the next keyframe. Active progress across
      // bytes, pipe writes, FFmpeg packets, and (in LL-HLS) completed sub-second parts
      // protects slow startups and long GOPs, while an independent sealed-GOP deadline
      // ensures active parts can never permanently mask a stalled archiver.
      const lastDuration = session.segments.at(-1)?.duration ?? 0
      const configuredStall = session.media?.stallTimeoutMs
      const configuredStartup = session.media?.startupTimeoutMs
      const zeroConfigPreSegmentIdleMs = isReconnectOrRetry
        ? this.stallMs
        : Math.min(this.firstSegmentMs, this.stallMs * 2)
      const stallMs = configuredStall === undefined
        ? this.stallMs
        : configuredStall > 0
          ? configuredStall
          : (readyBefore ? this.stallMs : zeroConfigPreSegmentIdleMs)
      const explicitStartup = configuredStartup === undefined || configuredStartup > 0
      const firstSegmentMs = configuredStartup === undefined
        ? this.firstSegmentMs
        : configuredStartup > 0
          ? configuredStartup
          : Math.max(this.firstSegmentMs, stallMs)
      // Under zero-config startupTimeoutMs=0, actively advancing FFmpeg packet progress protects
      // ultra-long GOP copy-mode streams waiting for their first keyframe; silent/half-open runs
      // are bounded by `idle`, and packetless/stuck demuxers remain bounded by `firstSegmentMs`.
      const activePacketProgress = run.packetProgressed && (!run.expectVideo || run.hasVideo) && stallMs > 0 && now - run.lastPacketProgress < stallMs
      const sealBudget = !readyBefore
        ? (explicitStartup || !activePacketProgress ? firstSegmentMs : 0)
        : stallMs > 0 ? Math.max(stallMs, lastDuration * 2000 + 10_000) : 0
      const lastActivity = !readyBefore
        ? Math.max(
          run.startedAt,
          run.lastProgress,
          run.lastPartProgress,
          run.lastPacketProgress,
          run.lastBytesProgress ?? run.startedAt,
          run.lastPipeWriteProgress ?? run.startedAt,
          run.backpressured ? (run.lastDiskWriteProgress ?? run.startedAt) : run.startedAt,
        )
        : Math.max(
          run.lastProgress,
          run.lastPartProgress,
          run.lastPacketProgress,
          run.lastPipeWriteProgress ?? run.startedAt,
          run.backpressured ? (run.lastDiskWriteProgress ?? run.startedAt) : run.startedAt,
        )
      const idle = stallMs > 0 && now - lastActivity >= stallMs
      const diskWriteStalled = Boolean(
        run.backpressured
        && stallMs > 0
        && now - Math.max(run.backpressureSince ?? run.startedAt, run.lastDiskWriteProgress ?? 0) >= stallMs,
      )
      const unsealed = sealBudget > 0 && now - (!readyBefore ? run.startedAt : run.lastProgress) >= sealBudget
      if (diskWriteStalled) {
        run.llhlsFinalized = true
        run.segmenterError = 'disk-write-stalled'
        const stallFailure = classifyNetworkFailure(undefined, readyBefore ? 'stall' : 'playback-not-ready')
        if (!run.stderrFailure) run.failure ??= stallFailure
        this.emit(session, 'stalled', { failure: run.failure ?? run.stderrFailure ?? stallFailure })
        await this.finish(session, run, 'llhls-disk-write-stalled')
      } else if (idle || unsealed) {
        const stallFailure = classifyNetworkFailure(undefined, readyBefore ? 'stall' : 'playback-not-ready')
        if (!run.stderrFailure) run.failure ??= stallFailure
        this.emit(session, 'stalled', { failure: run.failure ?? run.stderrFailure ?? stallFailure })
        await this.finish(session, run, readyBefore ? 'upstream-stalled' : 'playback-not-ready')
      } else {
        if (run.readCommercialBreak) this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
        this.schedulePoll(session, run)
        // Run LL-HLS expired-file eviction AFTER scheduling the next poll so a slow or wedged
        // filesystem deletion can never silence stall/backpressure watchdog checks.
        if (run.lowLatency) {
          await this.evictDiscarded(session)
        }
      }
    } catch {
      if (this.current(session, run) && !run.finishing) this.fail(session, 'buffer-write-failed')
    }
  }

  private async handleLlhlsPart(session: RoleSession, run: Run, part: LlhlsPublishedPart): Promise<void> {
    if (!this.current(session, run) || run.publishRejected || run.llhlsFinalized) return
    const now = this.clock.now()
    run.lastPartProgress = now
    run.lastPacketProgress = now
    const record: LlhlsPartRecord = {
      sequence: part.sequence,
      partIndex: part.partIndex,
      uri: part.uri,
      duration: part.duration,
      independent: part.independent,
      byteOffset: part.byteOffset,
      byteLength: part.byteLength,
    }
    // Cold-start & authorization gate: never expose any part or preload hint until this run
    // has sealed and authorized its first full segment (`run.published === true`).
    if (!run.published) {
      run.pendingParts.set(part.uri, { record, bytes: part.bytes })
      return
    }
    if (run.expectVideo && !run.hasVideo) return
    session.openSequence = part.sequence
    session.openParts.push(record)
    session.openPartBlobs.set(part.uri, part.bytes)
    if (!session.staged) {
      this.route.setPart(
        session.role,
        session.generation,
        part.uri,
        { byteOffset: part.byteOffset, byteLength: part.byteLength },
        part.bytes,
      )
      const content = renderLlHlsPlaylist(
        session,
        session.segments,
        session.nextSequence,
        session.removedDiscontinuities,
        session.openSequence,
        session.openParts,
      )
      this.route.setPlaylist(session.role, session.generation, content, buildLlhlsRouteState(session))
    }
    this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
  }

  private async handleLlhlsSealedSegment(session: RoleSession, run: Run, sealed: LlhlsSealedSegment): Promise<void> {
    if (!this.current(session, run) || run.publishRejected || run.llhlsFinalized) return
    if (run.expectVideo && !run.hasVideo) {
      await this.evictDiscarded(session)
      return
    }
    const readStartVersion = run.stderrFailureVersion
    const inCommercialBreak = run.readCommercialBreak?.() === true
    const isolatedRotation = run.directory !== session.directory
    const firstPublishOfRun = !run.published
    const rejectPublish = () => {
      run.publishRejected = true
      run.pendingNotice = undefined
      run.pendingParts.clear()
      if (run.directory !== session.directory) {
        this.retireDirectoryInBackground(run.directory)
      }
      if (!run.finishing) void this.finish(session, run, 'publish-rejected')
    }
    if (firstPublishOfRun && run.canPublishRun) {
      let allowed = true
      try { if (run.canPublishRun() === false) allowed = false } catch { allowed = false }
      if (!allowed) {
        rejectPublish()
        await this.evictDiscarded(session)
        return
      }
    }
    const authorizePublish = (publishedUrl: string, generation: string, containerRotatedFlag: boolean): boolean => {
      if (!firstPublishOfRun) return true
      try {
        if (run.canPublishRun?.() === false) return false
        if (run.onRunPublished?.({ url: publishedUrl, generation, containerRotated: containerRotatedFlag, lowLatency: true }) === false) return false
      } catch { /* Isolate observers. */ }
      return true
    }

    const sealedSegment: Segment = {
      uri: sealed.uri,
      init: sealed.init,
      duration: sealed.duration,
      programDateTime: sealed.programDateTime,
      sequence: sealed.sequence,
      discontinuity: !isolatedRotation && run.lastSequence < 0 && session.segments.length > 0,
      parts: sealed.parts,
      ...(inCommercialBreak ? { commercialBreak: true } : {}),
    }

    const commitAcceptedProgress = () => {
      session.lastPreSegmentAuthFailure = undefined
      session.publishedVideoCodec = normalizedVideoCodec(run.videoCodec)
      const now = this.clock.now()
      run.lastProgress = now
      run.lastPartProgress = now
      run.firstProgress ??= now
      if (now - run.firstProgress >= 30_000) {
        run.stable = true
        session.attempts = 0
        session.adaptiveAttempts = 0
        session.rtmpHintRelaunches = 0
        session.usedPostPublishFallbackPass = false
        session.postPublishFallbackRetriesRemaining = 0
      }
      session.youtubeCodecFallbackSteps = 0
      session.hlsCandidateAttempts = 0
      run.lastSequence = sealed.sequence
      run.published = true
      if (run.pendingNotice) {
        session.notice = run.pendingNotice
        run.pendingNotice = undefined
      }
      if (
        run.stderrFailure
        && !isNonRetryableStreamFailure(run.stderrFailure)
        && run.stderrFailureVersion === readStartVersion
      ) {
        if (run.stderrFailureBaselineSeq === undefined) {
          run.stderrFailureBaselineSeq = run.lastSequence
        } else {
          run.stderrFailureSealedCount += 1
          if (run.stderrFailureSealedCount >= 2) {
            run.stderrFailure = undefined
            run.stderrFailureBaselineSeq = undefined
            run.stderrFailureSealedCount = 0
          }
        }
      }
    }

    if (isolatedRotation) {
      const nextGeneration = run.targetGeneration ?? randomUUID()
      const targetUrl = `app://app/buffer/${this.sessionId}/${session.role}/${nextGeneration}/index.m3u8`
      const rotatedSegments = [sealedSegment]
      const rotatedNextSeq = sealed.sequence + 1
      const rotatedContent = renderLlHlsPlaylist(session, rotatedSegments, rotatedNextSeq, 0, rotatedNextSeq, [])
      const stagedDisk = await this.stagePlaylistContent(session, run.directory, rotatedContent)
      if (!stagedDisk || !this.current(session, run) || run.publishRejected || run.llhlsFinalized) {
        if (stagedDisk) await rm(stagedDisk.temporary, { force: true }).catch(() => {})
        return
      }
      if (!authorizePublish(targetUrl, nextGeneration, true)) {
        await rm(stagedDisk.temporary, { force: true }).catch(() => {})
        rejectPublish()
        await this.evictDiscarded(session)
        return
      }
      const previousDirectory = session.directory
      session.directory = run.directory
      session.generation = nextGeneration
      session.outputContainer = 'fmp4'
      session.lowLatency = true
      session.lowLatencyStatus = 'active'
      session.segments = rotatedSegments
      session.nextSequence = rotatedNextSeq
      session.openSequence = rotatedNextSeq
      session.openParts = []
      session.openPartBlobs.clear()
      session.initBlobs.clear()
      session.removedDiscontinuities = 0
      session.discarded = []
      session.retiredParts = []
      if (run.pendingInit) session.initBlobs.set(run.pendingInit.uri, run.pendingInit.bytes)
      commitAcceptedProgress()
      const liveRotatedContent = renderLlHlsPlaylist(session, session.segments, session.nextSequence, 0, session.openSequence, session.openParts, true)
      if (!session.staged) {
        session.url = this.route.activate(session.role, session.generation, session.directory)
        if (run.pendingInit) this.route.setSegment(session.role, session.generation, run.pendingInit.uri, run.pendingInit.bytes)
        for (const p of sealed.parts) {
          const cached = run.pendingParts.get(p.uri)
          this.route.setPart(
            session.role,
            session.generation,
            p.uri,
            { segmentUri: sealed.uri, byteOffset: p.byteOffset, byteLength: p.byteLength },
            cached?.bytes,
          )
        }
        this.route.setPlaylist(session.role, session.generation, liveRotatedContent, buildLlhlsRouteState(session))
      }
      run.pendingParts.clear()
      // Retire previousDirectory synchronously once directory ownership and active route have moved
      // to run.directory, so a stop/error during the async disk playlist commit can never leak it.
      this.retireDirectoryInBackground(previousDirectory)
      await this.commitStagedPlaylistFile(session, session.directory, stagedDisk.temporary, rotatedContent, true, run)
      if (!this.current(session, run)) return
      if (!session.staged) {
        this.notifySnapshot(session.role, this.snapshot(session.role))
        try { run.onUrlRotated?.(session.url!, session.generation) } catch { /* Isolate observers. */ }
      }
    } else {
      const trimNow = this.clock.now()
      const pendingSegments = [...session.segments, sealedSegment]
      let pendingRemovedDiscontinuities = session.removedDiscontinuities
      const pendingDiscarded: RoleSession['discarded'] = []
      const pendingRetiredParts: { uri: string; deleteAfter: number }[] = []

      let seconds = duration(pendingSegments)
      while (pendingSegments.length > 1 && seconds - pendingSegments[0]!.duration >= session.retention) {
        const removed = pendingSegments.shift()!
        seconds -= removed.duration
        if (removed.discontinuity) pendingRemovedDiscontinuities++
        pendingDiscarded.push({ uri: removed.uri, deleteAfter: trimNow + this.deleteGraceMs })
        for (const part of removed.parts ?? []) {
          pendingRetiredParts.push({ uri: part.uri, deleteAfter: trimNow + this.deleteGraceMs })
        }
        if (removed.init && !pendingSegments.some(item => item.init === removed.init)
          && !session.discarded.some(item => item.uri === removed.init)
          && !pendingDiscarded.some(item => item.uri === removed.init)) {
          pendingDiscarded.push({ uri: removed.init, deleteAfter: trimNow + this.deleteGraceMs })
          session.initBlobs.delete(removed.init)
        }
      }

      // Prune part-tag history beyond the newest LLHLS_PART_HISTORY_SEGMENTS sealed segments.
      const keepPartFrom = Math.max(0, pendingSegments.length - LLHLS_PART_HISTORY_SEGMENTS)
      for (let i = 0; i < keepPartFrom; i++) {
        const seg = pendingSegments[i]!
        if (seg.parts && seg.parts.length > 0) {
          for (const part of seg.parts) {
            pendingRetiredParts.push({ uri: part.uri, deleteAfter: trimNow + this.deleteGraceMs })
          }
          pendingSegments[i] = { ...seg, parts: undefined }
        }
      }

      const nextSeq = Math.max(session.nextSequence, sealed.sequence + 1)
      const targetUrl = session.url ?? `app://app/buffer/${this.sessionId}/${session.role}/${session.generation}/index.m3u8`
      const diskPlaylist = renderLlHlsPlaylist(session, pendingSegments, nextSeq, pendingRemovedDiscontinuities, nextSeq, [])
      const stagedDisk = await this.stagePlaylistContent(session, session.directory, diskPlaylist)
      if (!stagedDisk || !this.current(session, run) || run.publishRejected || run.llhlsFinalized) {
        if (stagedDisk) await rm(stagedDisk.temporary, { force: true }).catch(() => {})
        return
      }
      if (!authorizePublish(targetUrl, session.generation, false)) {
        await rm(stagedDisk.temporary, { force: true }).catch(() => {})
        rejectPublish()
        await this.evictDiscarded(session)
        return
      }

      session.segments = pendingSegments
      session.outputContainer = 'fmp4'
      session.lowLatency = true
      session.lowLatencyStatus = 'active'
      session.nextSequence = nextSeq
      session.removedDiscontinuities = pendingRemovedDiscontinuities
      session.openSequence = nextSeq
      session.openParts = session.openParts.filter(p => p.sequence >= nextSeq)
      for (const p of sealed.parts) session.openPartBlobs.delete(p.uri)
      if (pendingDiscarded.length) session.discarded.push(...pendingDiscarded)
      if (pendingRetiredParts.length) session.retiredParts.push(...pendingRetiredParts)
      if (run.pendingInit) session.initBlobs.set(run.pendingInit.uri, run.pendingInit.bytes)
      commitAcceptedProgress()

      if (!session.staged) {
        if (run.pendingInit) {
          this.route.setSegment(session.role, session.generation, run.pendingInit.uri, run.pendingInit.bytes)
        }
        if (firstPublishOfRun) {
          for (const p of sealed.parts) {
            const cached = run.pendingParts.get(p.uri)
            this.route.setPart(
              session.role,
              session.generation,
              p.uri,
              { segmentUri: sealed.uri, byteOffset: p.byteOffset, byteLength: p.byteLength },
              cached?.bytes,
            )
          }
        } else {
          this.route.bindSealedParts(session.role, session.generation, sealed.uri, sealed.parts.map(p => p.uri))
        }
        const livePlaylist = renderLlHlsPlaylist(
          session,
          session.segments,
          session.nextSequence,
          session.removedDiscontinuities,
          session.openSequence,
          session.openParts,
        )
        this.route.setPlaylist(session.role, session.generation, livePlaylist, buildLlhlsRouteState(session))
      }
      run.pendingParts.clear()

      await this.commitStagedPlaylistFile(session, session.directory, stagedDisk.temporary, diskPlaylist, true, run)
      if (!this.current(session, run)) return
      if (!session.staged) {
        this.notifySnapshot(session.role, this.snapshot(session.role))
      }
    }

    if (!run.finishing || (run.exited && !run.failure && !run.stderrFailure && this.isReady(session, run))) {
      this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
    }
    await this.evictDiscarded(session)
  }
  private refresh(session: RoleSession, run: Run, force = false): Promise<void> {
    if (run.refresh) {
      if (!force) return run.refresh
      return run.refresh.then(() => this.refresh(session, run, true))
    }
    run.refresh = this.readAndPublish(session, run, force).finally(() => { run.refresh = undefined })
    return run.refresh
  }
  private async readAndPublish(session: RoleSession, run: Run, force = false): Promise<void> {
    if (!this.current(session, run) || run.publishRejected) return
    // When video is required for this run, withhold manifest/segment publication until FFmpeg confirms video frames.
    if (run.expectVideo && !run.hasVideo) {
      await this.evictDiscarded(session)
      return
    }
    const readStartVersion = run.stderrFailureVersion
    const manifest = path.join(run.directory, `raw_${run.id}.m3u8`)
    let parsed: ManifestReadResult
    try {
      parsed = await readIncrementalManifest(manifest, run.manifest, force)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        if (run.stderrFailure && run.stderrFailureBaselineSeq === undefined && run.stderrFailureVersion === readStartVersion) {
          run.stderrFailureBaselineSeq = run.lastSequence
        }
        await this.evictDiscarded(session)
        return
      }
      if (code !== undefined && TRANSIENT_FS_CODES.has(code)) {
        await this.evictDiscarded(session)
        return
      }
      throw error
    }
    if (!this.current(session, run)) return
    if (parsed.unchanged) {
      if (run.stderrFailure && run.stderrFailureBaselineSeq === undefined && run.stderrFailureVersion === readStartVersion) {
        run.stderrFailureBaselineSeq = run.lastSequence
      }
      await this.evictDiscarded(session)
      return
    }
    const inCommercialBreak = run.readCommercialBreak?.() === true
    const isolatedRotation = run.directory !== session.directory
    let added = false
    let postBaselineSealedCount = 0
    let incomplete = false
    let containerRotated = false
    const stagedRotationSegments: Segment[] = []
    let stagedNextSequence = 0
    let stagedContainer: 'fmp4' | 'ts' | undefined
    let pendingLastSequence = run.lastSequence
    let pendingNextSequence = session.nextSequence
    let pendingRemovedDiscontinuities = session.removedDiscontinuities
    let pendingOutputContainer = session.outputContainer
    let pendingSegments: Segment[] = [...session.segments]
    const pendingDiscarded: RoleSession['discarded'] = []
    let pendingGeneration = session.generation
    const cachedBlobs = new Map<string, Uint8Array<ArrayBuffer>>()
    const warmStart = Math.max(0, parsed.segments.length - 16)

    for (let index = 0; index < parsed.segments.length; index++) {
      const sourceSequence = parsed.startSequence + index
      if (sourceSequence <= pendingLastSequence) continue
      const segment = parsed.segments[index]!
      if (!segment.uri.startsWith(`segment_${run.id}_`)) throw new Error('unexpected segment generation')
      if (segment.init && segment.init !== `init_${run.id}.mp4`) throw new Error('unexpected init generation')
      // A published EXTINF must refer to a real, nonempty file closed by temp_file.
      const sealedPath = path.join(run.directory, segment.uri)
      let sealed: Awaited<ReturnType<typeof lstat>>
      try { sealed = await (this.options.statSegment ?? lstat)(sealedPath) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== undefined && TRANSIENT_FS_CODES.has(code)) { incomplete = true; break }
        throw error
      }
      if (sealed.isSymbolicLink() || !sealed.isFile() || sealed.size === 0) throw new Error('empty or missing sealed segment')
      // Warm the hot-segment memory cache through BufferRoute's verified reader (sequential canonical
      // directory-chain checks before & after O_NOFOLLOW open, inode re-verification, and 16 MiB cap).
      if (!session.staged && index >= warmStart && sealed.size <= 16 * 1_048_576) {
        const data = await this.route.readVerifiedFile(run.directory, segment.uri, 16 * 1_048_576)
        if (data && this.current(session, run)) cachedBlobs.set(segment.uri, data)
      }
      if (!session.staged && segment.init && pendingLastSequence < 0) {
        const data = await this.route.readVerifiedFile(run.directory, segment.init, 16 * 1_048_576)
        if (data && this.current(session, run)) cachedBlobs.set(segment.init, data)
      }
      const segmentContainer: 'fmp4' | 'ts' = segment.init || segment.uri.endsWith('.m4s') ? 'fmp4' : 'ts'
      if (isolatedRotation) {
        stagedContainer = segmentContainer
        stagedRotationSegments.push({ ...segment, sequence: stagedNextSequence++, discontinuity: Boolean(segment.discontinuity), ...(inCommercialBreak ? { commercialBreak: true } : {}) })
        pendingLastSequence = sourceSequence
        added = true
        if (run.stderrFailureBaselineSeq !== undefined && sourceSequence > run.stderrFailureBaselineSeq) postBaselineSealedCount++
        containerRotated = true
        continue
      }
      if (pendingOutputContainer !== undefined && pendingOutputContainer !== segmentContainer) {
        // Fallback safety if a run switched container inside the same directory.
        const now = this.clock.now()
        const retiredInits = new Set<string>()
        for (const old of pendingSegments) {
          pendingDiscarded.push({ uri: old.uri, deleteAfter: now + this.deleteGraceMs })
          if (old.init && !retiredInits.has(old.init)
            && !session.discarded.some(item => item.uri === old.init)
            && !pendingDiscarded.some(item => item.uri === old.init)) {
            retiredInits.add(old.init)
            pendingDiscarded.push({ uri: old.init, deleteAfter: now + this.deleteGraceMs })
          }
        }
        pendingSegments = []
        pendingNextSequence = 0
        pendingRemovedDiscontinuities = 0
        pendingGeneration = randomUUID()
        containerRotated = true
      }
      pendingOutputContainer = segmentContainer
      pendingSegments.push({ ...segment, sequence: pendingNextSequence++, discontinuity: segment.discontinuity || (pendingLastSequence < 0 && pendingNextSequence > 1), ...(inCommercialBreak ? { commercialBreak: true } : {}) })
      pendingLastSequence = sourceSequence
      added = true
      if (run.stderrFailureBaselineSeq !== undefined && sourceSequence > run.stderrFailureBaselineSeq) postBaselineSealedCount++
    }
    if (!incomplete) run.manifest = parsed.cursor
    else run.manifest = undefined
    if (added) {
      const firstPublishOfRun = !run.published
      const rejectPublish = () => {
        run.publishRejected = true
        run.pendingNotice = undefined
        run.manifest = undefined
        if (run.directory !== session.directory) {
          this.retireDirectoryInBackground(run.directory)
        }
        if (!run.finishing) void this.finish(session, run, 'publish-rejected')
      }
      const authorizePublish = (publishedUrl: string, generation: string, containerRotatedFlag: boolean): boolean => {
        if (!firstPublishOfRun) return true
        try {
          if (run.canPublishRun?.() === false) return false
          if (run.onRunPublished?.({ url: publishedUrl, generation, containerRotated: containerRotatedFlag, lowLatency: false }) === false) return false
        } catch { /* Isolate observers. */ }
        return true
      }
      const commitAcceptedProgress = () => {
        session.lastPreSegmentAuthFailure = undefined
        session.publishedVideoCodec = normalizedVideoCodec(run.videoCodec)
        const now = this.clock.now()
        run.lastProgress = now
        run.firstProgress ??= now
        // A genuinely stable run resets the consecutive-failure budget. A brief
        // successful reconnect must not create an endless rapid restart loop.
        if (now - run.firstProgress >= 30_000) {
          run.stable = true
          session.attempts = 0
          session.adaptiveAttempts = 0
          session.rtmpHintRelaunches = 0
          session.usedPostPublishFallbackPass = false
          session.postPublishFallbackRetriesRemaining = 0
        }
        session.youtubeCodecFallbackSteps = 0
        session.hlsCandidateAttempts = 0
        run.lastSequence = pendingLastSequence
        run.published = true
        if (run.pendingNotice) {
          session.notice = run.pendingNotice
          run.pendingNotice = undefined
        }
        if (
          run.stderrFailure
          && !isNonRetryableStreamFailure(run.stderrFailure)
          && run.stderrFailureVersion === readStartVersion
        ) {
          if (run.stderrFailureBaselineSeq === undefined) {
            if (!incomplete) run.stderrFailureBaselineSeq = run.lastSequence
          } else if (postBaselineSealedCount > 0) {
            run.stderrFailureSealedCount += postBaselineSealedCount
            if (run.stderrFailureSealedCount >= 2) {
              run.stderrFailure = undefined
              run.stderrFailureBaselineSeq = undefined
              run.stderrFailureSealedCount = 0
            }
          }
        }
      }
      // Early synchronous permission gate before touching any playlist file, cache, or session state.
      if (firstPublishOfRun && run.canPublishRun) {
        let allowed = true
        try { if (run.canPublishRun() === false) allowed = false } catch { allowed = false }
        if (!allowed) {
          rejectPublish()
          await this.evictDiscarded(session)
          return
        }
      }
      const populateSegmentCache = () => {
        if (session.staged || !this.current(session, run)) return
        for (const [name, bytes] of cachedBlobs) {
          this.route.setSegment(session.role, session.generation, name, bytes)
        }
      }
      if (isolatedRotation && containerRotated && stagedContainer) {
        // Write the complete new-container manifest inside the isolated generation directory FIRST,
        // so the old URL continues serving its untouched old-container index.m3u8 until authorization + route activation.
        const nextGeneration = run.targetGeneration ?? randomUUID()
        const targetUrl = `app://app/buffer/${this.sessionId}/${session.role}/${nextGeneration}/index.m3u8`
        const rotatedContent = await this.writePlaylist(session, run.directory, stagedRotationSegments, stagedNextSequence, 0)
        if (!this.current(session, run) || run.publishRejected) return
        if (!authorizePublish(targetUrl, nextGeneration, true)) {
          rejectPublish()
          await this.evictDiscarded(session)
          return
        }
        const previousDirectory = session.directory
        session.directory = run.directory
        session.generation = nextGeneration
        session.outputContainer = stagedContainer
        session.lowLatency = false
        session.lowLatencyStatus = session.disableLowLatency ? 'fallback' : run.lowLatencyStatus
        session.openSequence = stagedNextSequence
        session.openParts = []
        session.openPartBlobs.clear()
        session.initBlobs.clear()
        session.retiredParts = []
        session.segments = stagedRotationSegments
        session.nextSequence = stagedNextSequence
        session.removedDiscontinuities = 0
        session.discarded = []
        commitAcceptedProgress()
        if (!session.staged) {
          session.url = this.route.activate(session.role, session.generation, session.directory)
          populateSegmentCache()
          if (rotatedContent !== undefined) this.route.setPlaylist(session.role, session.generation, rotatedContent)
          this.notifySnapshot(session.role, this.snapshot(session.role))
          try { run.onUrlRotated?.(session.url, session.generation) } catch { /* Isolate observers. */ }
        }
        this.retireDirectoryInBackground(previousDirectory)
      } else {
        const trimNow = this.clock.now()
        let seconds = duration(pendingSegments)
        while (pendingSegments.length > 1 && seconds - pendingSegments[0]!.duration >= session.retention) {
          const removed = pendingSegments.shift()!
          seconds -= removed.duration
          if (removed.discontinuity) pendingRemovedDiscontinuities++
          pendingDiscarded.push({ uri: removed.uri, deleteAfter: trimNow + this.deleteGraceMs })
          if (removed.init && !pendingSegments.some(item => item.init === removed.init)
            && !session.discarded.some(item => item.uri === removed.init)
            && !pendingDiscarded.some(item => item.uri === removed.init)) {
            pendingDiscarded.push({ uri: removed.init, deleteAfter: trimNow + this.deleteGraceMs })
          }
        }
        const targetGeneration = pendingGeneration
        const targetUrl = containerRotated && !session.staged
          ? `app://app/buffer/${this.sessionId}/${session.role}/${targetGeneration}/index.m3u8`
          : (session.url ?? `app://app/buffer/${this.sessionId}/${session.role}/${targetGeneration}/index.m3u8`)
        const stagedPlaylist = await this.stagePlaylistFile(
          session,
          session.directory,
          pendingSegments,
          pendingNextSequence,
          pendingRemovedDiscontinuities,
        )
        if (!stagedPlaylist) return
        if (!this.current(session, run) || run.publishRejected) {
          await rm(stagedPlaylist.temporary, { force: true }).catch(() => {})
          return
        }
        if (!authorizePublish(targetUrl, targetGeneration, containerRotated)) {
          await rm(stagedPlaylist.temporary, { force: true }).catch(() => {})
          rejectPublish()
          await this.evictDiscarded(session)
          return
        }
        const staleOpenUris = session.openParts.map(p => p.uri)
        session.segments = pendingSegments
        session.outputContainer = pendingOutputContainer
        session.lowLatency = false
        session.lowLatencyStatus = session.disableLowLatency ? 'fallback' : run.lowLatencyStatus
        session.openSequence = pendingNextSequence
        session.openParts = []
        session.openPartBlobs.clear()
        session.retiredParts = []
        session.nextSequence = pendingNextSequence
        session.removedDiscontinuities = pendingRemovedDiscontinuities
        session.generation = targetGeneration
        if (pendingDiscarded.length) session.discarded.push(...pendingDiscarded)
        commitAcceptedProgress()
        if (containerRotated && !session.staged) {
          session.url = this.route.activate(session.role, session.generation, session.directory)
        } else if (!session.staged && staleOpenUris.length > 0) {
          this.route.evictParts(session.role, session.generation, staleOpenUris)
        }
        populateSegmentCache()
        if (!session.staged) {
          this.route.setPlaylist(session.role, session.generation, stagedPlaylist.content)
        }
        await this.commitStagedPlaylistFile(session, session.directory, stagedPlaylist.temporary, stagedPlaylist.content, false, run)
        if (!this.current(session, run)) return
        if (!session.staged) {
          this.notifySnapshot(session.role, this.snapshot(session.role))
          if (containerRotated) {
            try { run.onUrlRotated?.(session.url!, session.generation) } catch { /* Isolate observers. */ }
          }
        }
      }
      // Fast HTTP sources can exit before the first poll. Publish their sealed
      // video evidence before the existing reconnect path advances the state.
      if (!run.finishing || (run.exited && !run.failure && !run.stderrFailure && this.isReady(session, run))) {
        this.emit(session, this.isReady(session, run) ? 'ready' : 'buffering')
      }
    } else if (
      run.stderrFailure
      && !isNonRetryableStreamFailure(run.stderrFailure)
      && run.stderrFailureVersion === readStartVersion
      && run.stderrFailureBaselineSeq === undefined
      && !incomplete
    ) {
      run.stderrFailureBaselineSeq = run.lastSequence
    }
    await this.evictDiscarded(session)
  }
  private async evictDiscarded(session: RoleSession): Promise<void> {
    const evictNow = this.clock.now()
    const due: RoleSession['discarded'] = []
    const retained: RoleSession['discarded'] = []
    for (const item of session.discarded) {
      if (item.deleteAfter <= evictNow && !this.isFileLeased(session.directory, item.uri)) due.push(item)
      else retained.push(item)
    }
    session.discarded = retained
    for (const item of due) this.route.evictSegment(session.role, session.generation, item.uri)
    if (session.retiredParts.length > 0) {
      const dueParts: string[] = []
      const retainedParts: { uri: string; deleteAfter: number }[] = []
      for (const item of session.retiredParts) {
        if (item.deleteAfter <= evictNow) dueParts.push(item.uri)
        else retainedParts.push(item)
      }
      session.retiredParts = retainedParts
      if (dueParts.length > 0) this.route.evictParts(session.role, session.generation, dueParts)
    }
    if (due.length) {
      await Promise.all(due.map(async item => {
        try {
          await rm(path.join(session.directory, item.uri), { force: true })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== undefined && TRANSIENT_FS_CODES.has(code)) {
            if ((item.retries ?? 0) < MAX_DISCARD_RETRIES) {
              session.discarded.push({ uri: item.uri, deleteAfter: evictNow + Math.max(this.pollMs, 1000), retries: (item.retries ?? 0) + 1 })
            }
            return
          }
          throw error
        }
      }))
    }
  }
  private async stagePlaylistContent(
    session: RoleSession,
    directory: string,
    content: string,
  ): Promise<{ content: string; temporary: string } | undefined> {
    if (!this.current(session)) return undefined
    const temporary = path.join(directory, `index.${randomUUID().slice(0, 8)}.m3u8.tmp`)
    await writeFile(temporary, content, { mode: 0o600 })
    return { content, temporary }
  }
  private async stagePlaylistFile(
    session: RoleSession,
    directory: string,
    segments: readonly Segment[],
    nextSequence: number,
    removedDiscontinuities: number,
  ): Promise<{ content: string; temporary: string } | undefined> {
    if (!this.current(session)) return undefined
    const content = renderStandardPlaylist(segments, nextSequence, removedDiscontinuities)
    return this.stagePlaylistContent(session, directory, content)
  }
  private async commitStagedPlaylistFile(
    session: RoleSession,
    directory: string,
    temporary: string,
    content: string,
    preserveRamPlaylist = false,
    run?: Run,
  ): Promise<string | undefined> {
    const canCommit = () => (run ? this.current(session, run) && !run.publishRejected && !run.llhlsFinalized : this.current(session))
    for (let attempt = 0; canCommit(); attempt++) {
      try {
        await rename(temporary, path.join(directory, 'index.m3u8'))
        if (!preserveRamPlaylist && directory === session.directory && !session.staged) {
          this.route.setPlaylist(session.role, session.generation, content)
        }
        return content
      } catch (error) {
        // Windows playlist readers briefly block replacement. Keep the complete old
        // playlist available while retrying, and bound persistent filesystem failures.
        const delay = PUBLISH_RETRY_MS[attempt]
        if (delay === undefined || !TRANSIENT_FS_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
          await rm(temporary, { force: true }).catch(() => {})
          throw error
        }
        await new Promise<void>(resolve => setTimeout(resolve, delay))
      }
    }
    await rm(temporary, { force: true }).catch(() => {})
    return undefined
  }
  private async writePlaylist(
    session: RoleSession,
    directory: string,
    segments: readonly Segment[],
    nextSequence: number,
    removedDiscontinuities: number,
  ): Promise<string | undefined> {
    const staged = await this.stagePlaylistFile(session, directory, segments, nextSequence, removedDiscontinuities)
    if (!staged) return undefined
    return this.commitStagedPlaylistFile(session, directory, staged.temporary, staged.content)
  }
  private async publish(session: RoleSession, notify = true): Promise<string | undefined> {
    if (!this.current(session)) return undefined
    const content = await this.writePlaylist(session, session.directory, session.segments, session.nextSequence, session.removedDiscontinuities)
    if (this.current(session) && notify && !session.staged) this.notifySnapshot(session.role, this.snapshot(session.role))
    return content
  }

  private finish(session: RoleSession, run: Run, reason: string): Promise<void> {
    if (!this.current(session, run) || run.finishing) return Promise.resolve()
    run.finishing = true
    run.abort?.abort()
    run.transport?.close()
    if (run.poll !== undefined) this.clock.clearTimeout(run.poll)
    this.closeWatcher(run)
    run.finishTask = this.finishRun(session, run, reason)
    return run.finishTask
  }
  private async finishRun(session: RoleSession, run: Run, reason: string): Promise<void> {
    const gatewayFailureBeforeKill = run.readFailure?.()
    try {
      if (run.lowLatency) {
        if (run.backpressured) {
          run.backpressured = false
          run.backpressureSince = undefined
          try { run.child?.stdout?.resume?.() } catch { /* Ignore closed pipe. */ }
        }
        try {
          if (run.child && !run.exited) await this.kill(run.child)
          if (run.segmenter) {
            if (run.publishRejected || run.llhlsFinalized || session.cancelled) await run.segmenter.abort(2_000)
            else await run.segmenter.finish(run.published, 5_000)
          }
        } finally {
          // Revoke late LL-HLS publish callbacks unconditionally once teardown ends (even if
          // killTree or segmenter teardown rejects) without setting `run.publishRejected`.
          run.llhlsFinalized = true
        }
        if (this.current(session, run) && session.lowLatency && session.segments.length > 0 && !session.staged) {
          // Clear any unsealed trailing parts and omit preload hint while disconnected/reconnecting.
          const staleOpenUris = session.openParts.map(p => p.uri)
          session.openParts = []
          session.openPartBlobs.clear()
          session.openSequence = session.nextSequence
          if (staleOpenUris.length > 0) {
            this.route.evictParts(session.role, session.generation, staleOpenUris)
          }
          const pausedContent = renderLlHlsPlaylist(session, session.segments, session.nextSequence, session.removedDiscontinuities, session.openSequence, [], false)
          this.route.setPlaylist(session.role, session.generation, pausedContent, buildLlhlsRouteState(session))
        }
      } else {
        if (!run.publishRejected) await this.refresh(session, run, true)
        if (run.child && !run.exited) await this.kill(run.child)
      }
      if (!this.current(session, run)) return
      await rm(path.join(run.directory, `raw_${run.id}.m3u8`), { force: true, maxRetries: 4, retryDelay: 25 }).catch(() => {})
      if (run.directory !== session.directory) {
        this.retireDirectoryInBackground(run.directory)
      } else {
        // Remove unpublished init/segment/temp artifacts produced by this run (e.g. video-gated RTMP runs)
        // while preserving every segment and init still referenced by the active playlist or grace queue.
        const retained = new Set<string>()
        for (const seg of session.segments) {
          retained.add(seg.uri)
          if (seg.init) retained.add(seg.init)
        }
        for (const disc of session.discarded) retained.add(disc.uri)
        const initPrefix = `init_${run.id}.mp4`
        const segPrefix = `segment_${run.id}_`
        const rawPrefix = `raw_${run.id}.m3u8`
        const entries = await readdir(run.directory).catch(() => [] as string[])
        await Promise.all(entries.map(name => {
          if (retained.has(name)) return Promise.resolve()
          if (name === initPrefix || name.startsWith(`${initPrefix}.`) || name.startsWith(segPrefix) || name.startsWith(rawPrefix)) {
            return rm(path.join(run.directory, name), { force: true, maxRetries: 4, retryDelay: 25 }).catch(() => {})
          }
          return Promise.resolve()
        }))
      }
    } catch { this.fail(session, 'buffer-write-failed', gatewayFailureBeforeKill); return }
    if (!this.current(session, run)) return
    const gatewayFailureAfterKill = run.readFailure?.()
    const gatewayFailure = isNonRetryableStreamFailure(gatewayFailureBeforeKill)
      ? gatewayFailureBeforeKill
      : gatewayFailureAfterKill
    const mergedFailure = selectRunFailure(run.failure, run.stderrFailure, gatewayFailure)
    run.failure = mergedFailure
    // Planned RTMP media-hint relaunch (e.g. late video or HEVC/AVC mismatch) takes priority when no real error occurred.
    if (run.isRtmp && !mergedFailure && (reason === 'rtmp-media-hint-relaunch' || run.rtmpMediaHintRelaunch)) {
      if (session.rtmpHintRelaunches < 2) {
        session.rtmpHintRelaunches += 1
        this.emit(session, session.segments.length > 0 ? 'reconnecting' : 'buffering')
        session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session) }, 0)
        return
      }
      const hintFailure: StreamFailure = {
        stage: 'connect',
        code: 'media-format-invalid',
        message: 'RTMP 媒体参数反复变化，无法稳定解码',
        nonRetryable: true,
      }
      run.failure = hintFailure
      this.emit(session, 'failed', { reason: hintFailure.code, failure: hintFailure, retriesRemaining: 0 })
      return
    }
    // Missing-video inference applies ONLY when no real failure was recorded in run.failure / stderrFailure / gatewayFailure.
    if (
      run.isRtmp
      && !mergedFailure
      && run.expectVideo
      && !run.hasVideo
      && (run.rtmpMissingVideo || reason === 'rtmp-missing-video' || run.audioOnly || (Boolean(run.child) && run.exited && run.exitCode === 0 && run.exitSignal === null))
    ) {
      const missingVideoFailure: StreamFailure = {
        stage: 'connect',
        code: 'media-format-invalid',
        message: 'RTMP 流未能产出视频画面，已停止重试',
        nonRetryable: true,
      }
      run.failure = missingVideoFailure
      this.emit(session, 'failed', { reason: missingVideoFailure.code, failure: missingVideoFailure, retriesRemaining: 0 })
      return
    }
    const effectiveReason = run.publishRejected ? 'publish-rejected' : reason
    const failure = mergedFailure ?? classifyNetworkFailure(undefined,
      effectiveReason === 'source-resolve-failed' ? 'resolve' : effectiveReason === 'upstream-stalled' ? 'stall'
        : !(run.hasVideo || (run.audioOnly && !run.expectVideo)) || run.lastSequence < 0 ? 'playback-not-ready' : 'connect')
    if (run.readBytes) {
      try {
        const finalBytes = run.readBytes()
        if (Number.isFinite(finalBytes) && finalBytes > run.lastObservedBytes) {
          run.lastObservedBytes = finalBytes
        }
      } catch { /* Metrics cannot interrupt failure handling. */ }
    }
    const observedMedia = run.published || run.packetProgressed || run.lastObservedBytes > 0
    const lastRun: BufferLastRunInfo = {
      published: run.published,
      stable: Boolean(run.stable),
      publishedDurationMs: run.published && run.firstProgress !== undefined
        ? Math.max(0, this.clock.now() - run.firstProgress)
        : 0,
      observedMedia,
      reason: effectiveReason,
      failure,
    }
    // Deterministic platform/account/room refusals and unsupported proxy configurations
    // require user action; stop reconnecting immediately even after playback has started,
    // before any AAC fallback or unlimited reconnectAttempts=0 retry.
    if (isNonRetryableStreamFailure(failure) || (run.isRtmp && NON_RETRYABLE_RTMP_BUFFER_CODES.has(failure.code))) {
      this.emit(session, 'failed', { reason: failure.reason ?? failure.code, failure, retriesRemaining: 0 })
      return
    }
    // Non-AAC direct audio tracks (Opus, AC-3, E-AC-3, MP3) reject `-bsf:a aac_adtstoasc`
    // during muxer init. Retry immediately without that bitstream filter and without burning a reconnect slot.
    if (!run.publishRejected && run.aacBsfIncompatible && !session.disableAacBsf && !run.hasVideo && !run.audioOnly && run.lastSequence < 0) {
      session.disableAacBsf = true
      this.emit(session, 'buffering')
      session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session) }, 0)
      return
    }
    // Experimental LL-HLS pre-publish fallback: if continuous fMP4 framing/muxing fails before any
    // segment has published, fall back cleanly to the legacy HLS muxer without burning user retries.
    // Never downgrade an already-published session mid-playback (preserves active rewind offset).
    if (
      !run.publishRejected
      && run.lowLatency
      && !session.disableLowLatency
      && !session.segments.length
      && (run.segmenterError || failure.code === 'media-format-invalid' || failure.code === 'media-codec-unsupported')
    ) {
      session.disableLowLatency = true
      this.emit(session, 'buffering')
      session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session) }, 0)
      return
    }
    // Incompatible codec/container remuxing before any segment will not self-heal on retry,
    // except YouTube codec-fallback runs which step cleanly under the unified 4-step budget.
    if (!run.publishRejected && session.youtubeCodecFallback && !run.published
      && (effectiveReason === 'invalid-buffer-input' || failure.code === 'media-codec-unsupported' || failure.code === 'media-format-invalid')) {
      this.stepOrExhaustYoutubeCodecFallback(session, run, effectiveReason, failure, Boolean(session.fallbackHeight && !session.hlsOnly))
      return
    }
    if (!run.publishRejected && !session.segments.length && (failure.code === 'media-codec-unsupported' || failure.code === 'media-format-invalid')) {
      this.emit(session, 'failed', { reason: effectiveReason, failure, retriesRemaining: 0 })
      return
    }
    // Bounded pre-first-segment media 401/403 budget: allow rotating CDN lines on the same tier
    // up to `preSegmentAuthLimit`, then fail fast so Acquisition can downgrade quality.
    const authLimit = run.preSegmentAuthLimit ?? (run.videoCodec === 'hevc' ? 1 : undefined)
    if (!run.publishRejected && !session.segments.length && failure.code === 'huya-no-untried-cdn') {
      this.emit(session, 'failed', { reason: effectiveReason, failure: session.lastPreSegmentAuthFailure ?? failure, retriesRemaining: 0 })
      return
    }
    if (!run.publishRejected && authLimit !== undefined && !session.segments.length
      && failure.stage === 'http' && failure.source !== 'page'
      && (failure.status === 401 || failure.status === 403)) {
      session.lastPreSegmentAuthFailure = failure
      session.preSegmentAuthFailures++
      if (session.preSegmentAuthFailures >= authLimit) {
        this.emit(session, 'failed', { reason: effectiveReason, failure, retriesRemaining: 0 })
        return
      }
    }
    if (!run.publishRejected && session.fallbackHeight && !session.hlsOnly) {
      session.adaptiveAttempts++
      if (session.adaptiveAttempts >= this.adaptiveFailures) {
        if (session.youtubeCodecFallback) {
          this.stepOrExhaustYoutubeCodecFallback(session, run, effectiveReason, failure, true)
          return
        }
        session.hlsOnly = true
        session.attempts = 0
        const nextOpts: BufferResolveOptions | undefined = run.resolved ? { excludeFailed: true } : undefined
        this.emit(session, 'reconnecting', { attempt: 0, retryInMs: 0, reason: effectiveReason, failure })
        session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session, nextOpts) }, 0)
        return
      }
    }
    // Unified per-run pre-publish candidate switching for YouTube HLS-only runs (even when reconnectAttempts === 0):
    // count both resolved candidate failures and repeated resolve failures toward the 4-step budget,
    // while excluding ONLY actually-resolved format IDs.
    if (!run.publishRejected && session.youtubeCodecFallback && session.hlsOnly && !run.published) {
      const deterministicHttp = run.resolved && failure.stage === 'http' && failure.source !== 'page'
        && (failure.status === 401 || failure.status === 403)
      if (!deterministicHttp && session.hlsCandidateAttempts < 1) {
        session.hlsCandidateAttempts++
        const delay = this.backoff[Math.min(session.attempts, this.backoff.length - 1)]!
        session.attempts++
        this.emit(session, 'reconnecting', { attempt: session.attempts, retryInMs: delay, reason: effectiveReason, failure })
        session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session) }, delay)
        return
      }
      this.stepOrExhaustYoutubeCodecFallback(session, run, effectiveReason, failure, false)
      return
    }
    if ((!session.fallbackHeight || session.hlsOnly) && session.attempts >= this.retryLimit(session)) {
      const eligiblePostPublishFallback = !run.publishRejected
        && session.segments.length > 0
        && !run.stable
        && isPostPublishQualityFallbackFailure(effectiveReason, observedMedia, failure)
      const canStartPostPublishFallbackPass = eligiblePostPublishFallback
        && Boolean(run.allowPostPublishQualityFallback)
        && !session.usedPostPublishFallbackPass
      const canContinuePostPublishFallbackPass = eligiblePostPublishFallback
        && session.usedPostPublishFallbackPass
        && session.postPublishFallbackRetriesRemaining > 0
      if (!canStartPostPublishFallbackPass && !canContinuePostPublishFallbackPass) {
        this.emit(session, 'failed', { reason: effectiveReason, failure, retriesRemaining: 0 })
        return
      }
      if (canStartPostPublishFallbackPass) {
        session.usedPostPublishFallbackPass = true
        // Strictly bounded fallback budget (at most 3 CDN retries total across the downgraded tier).
        session.postPublishFallbackRetriesRemaining = Math.min(Math.max(1, run.preSegmentAuthLimit ?? 1), 3)
      }
      session.postPublishFallbackRetriesRemaining = Math.max(0, session.postPublishFallbackRetriesRemaining - 1)
      const fallbackOpts: BufferResolveOptions = {
        lastRun,
        ...(canStartPostPublishFallbackPass ? { forceQualityFallback: true } : {}),
      }
      this.emit(session, 'reconnecting', { attempt: session.attempts, retryInMs: 0, reason: effectiveReason, failure })
      session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session, fallbackOpts) }, 0)
      return
    }
    const delay = this.backoff[Math.min(session.attempts, this.backoff.length - 1)]!
    session.attempts++
    const postStableOpts: BufferResolveOptions | undefined = !run.publishRejected && session.youtubeCodecFallback && session.hlsOnly && run.stable
      ? { resetFailures: true, excludeFailed: false }
      : undefined
    const nextOpts: BufferResolveOptions | undefined = run.publishRejected
      ? undefined
      : {
          ...(postStableOpts ?? {}),
          lastRun,
        }
    this.emit(session, 'reconnecting', { attempt: session.attempts, retryInMs: delay, reason: effectiveReason, failure })
    session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session, nextOpts) }, delay)
  }
  private stepOrExhaustYoutubeCodecFallback(
    session: RoleSession,
    run: Run,
    reason: string,
    failure: StreamFailure,
    forceHlsOnly: boolean,
  ): void {
    if (session.youtubeCodecFallbackSteps >= MAX_YOUTUBE_CODEC_FALLBACK_STEPS) {
      const exhausted: StreamFailure = {
        ...(streamFailureForCode('youtube-fallback-exhausted') ?? {
          stage: 'resolve',
          code: 'youtube-fallback-exhausted',
          message: 'YouTube 省流与兼容直播流均不可用，请切换画质或稍后重试',
        }),
        nonRetryable: true,
      }
      run.failure = exhausted
      this.emit(session, 'failed', { reason: exhausted.code, failure: exhausted, retriesRemaining: 0 })
      return
    }
    session.youtubeCodecFallbackSteps++
    session.hlsCandidateAttempts = 0
    if (forceHlsOnly) {
      session.hlsOnly = true
      session.attempts = 0
    }
    const nextOpts: BufferResolveOptions | undefined = run.resolved ? { excludeFailed: true } : undefined
    const retryDelay = run.resolved ? 0 : this.backoff[Math.min(session.attempts, this.backoff.length - 1)]!
    if (!run.resolved) session.attempts++
    this.emit(session, 'reconnecting', { attempt: run.resolved ? 0 : session.attempts, retryInMs: retryDelay, reason, failure })
    session.retry = this.clock.setTimeout(() => { session.retry = undefined; void this.launch(session, nextOpts) }, retryDelay)
  }
  private retryLimit(session: RoleSession): number { return session.media ? session.media.reconnectAttempts || Infinity : this.maxReconnects }

  private fail(session: RoleSession, reason: string, extraGatewayFailure?: StreamFailure): void {
    if (!this.current(session)) return
    if (session.retry !== undefined) this.clock.clearTimeout(session.retry)
    if (session.run?.poll !== undefined) this.clock.clearTimeout(session.run.poll)
    this.closeWatcher(session.run)
    if (session.run) {
      session.run.finishing = true
      session.run.llhlsFinalized = true
    }
    session.run?.abort?.abort()
    session.run?.transport?.close()
    let liveGatewayFailure: StreamFailure | undefined
    try { liveGatewayFailure = session.run?.readFailure?.() } catch { /* Isolate failure readers. */ }
    const gatewayFailure = isNonRetryableStreamFailure(extraGatewayFailure)
      ? extraGatewayFailure
      : liveGatewayFailure ?? extraGatewayFailure
    this.emit(session, 'failed', {
      reason,
      failure: selectRunFailure(session.run?.failure, session.run?.stderrFailure, gatewayFailure) ?? classifyNetworkFailure(undefined, 'playback-not-ready'),
      retriesRemaining: 0,
    })
    if (session.run?.child && !session.run.exited) void this.kill(session.run.child).catch(() => {})
    if (session.run?.segmenter) void session.run.segmenter.abort(2_000).catch(() => {})
  }
  private kill(child: BufferChild): Promise<void> {
    const existing = this.kills.get(child)
    if (existing) return existing
    const result = Promise.resolve().then(() => (this.options.killTree ?? killProcessTree)(child))
    this.kills.set(child, result)
    void result.catch(() => { this.kills.delete(child) })
    return result
  }
  private trackBackgroundOp(task: Promise<unknown>): void {
    const tracked = task.then(() => {}, () => {})
    this.pendingRetirements.add(tracked)
    void tracked.finally(() => { this.pendingRetirements.delete(tracked) })
  }
  private makeDirectoryTracked(directory: string): Promise<void> {
    const creator = this.options.makeDir ?? (async (target: string) => { await mkdir(target, { recursive: true, mode: 0o700 }) })
    const task = creator(directory)
    this.trackBackgroundOp(task)
    return task
  }
  private retireInBackground(session: RoleSession): void {
    this.trackBackgroundOp(this.cleanup(session, true))
  }
  private retireDirectoryInBackground(directory: string): void {
    this.trackBackgroundOp(this.removeDirectorySafe(directory, true))
  }
  private schedulePendingCleanupSweep(): void {
    if (this.disposed || this.cleanupRetryTimer !== undefined || this.pendingCleanupDirs.size === 0) return
    this.cleanupRetryTimer = this.clock.setTimeout(() => {
      this.cleanupRetryTimer = undefined
      this.triggerPendingCleanupSweep()
    }, PENDING_CLEANUP_RETRY_MS)
  }
  private triggerPendingCleanupSweep(): void {
    if (this.disposed || this.pendingCleanupDirs.size === 0) return
    const dirs = [...this.pendingCleanupDirs].filter(dir => !this.isDirectoryLeased(dir))
    if (dirs.length === 0) {
      if (this.pendingCleanupDirs.size > 0 && !this.disposed) this.schedulePendingCleanupSweep()
      return
    }
    const remover = this.options.removeDir ?? ((target: string) => rm(target, { recursive: true, force: true }))
    const task = Promise.all(dirs.map(async dir => {
      try {
        await remover(dir)
        this.pendingCleanupDirs.delete(dir)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (code === 'ENOENT') this.pendingCleanupDirs.delete(dir)
      }
    })).then(() => {
      if (this.pendingCleanupDirs.size > 0 && !this.disposed) this.schedulePendingCleanupSweep()
    })
    this.trackBackgroundOp(task)
  }
  private async removeDirectorySafe(directory: string, bestEffort: boolean, deferOnBusy = true): Promise<void> {
    const dirKey = path.resolve(directory)
    if (!this.disposed && deferOnBusy && this.isDirectoryLeased(dirKey)) {
      this.pendingCleanupDirs.add(dirKey)
      this.schedulePendingCleanupSweep()
      return
    }
    const remover = this.options.removeDir ?? ((target: string) => rm(target, { recursive: true, force: true }))
    for (let attempt = 0; ; attempt++) {
      try {
        await remover(dirKey)
        this.pendingCleanupDirs.delete(dirKey)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (code === 'ENOENT') {
          this.pendingCleanupDirs.delete(dirKey)
          return
        }
        const delay = PUBLISH_RETRY_MS[attempt]
        if (delay !== undefined && ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) {
          await new Promise<void>(resolve => setTimeout(resolve, delay))
          continue
        }
        if (bestEffort) {
          if (deferOnBusy && !this.disposed && ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) {
            this.pendingCleanupDirs.add(dirKey)
            this.schedulePendingCleanupSweep()
          }
          return
        }
        throw error
      }
    }
  }
  private async cleanup(session: RoleSession, bestEffort = false): Promise<void> {
    this.closeWatcher(session.run)
    if (session.run) session.run.llhlsFinalized = true
    session.run?.abort?.abort()
    session.run?.transport?.close()
    if (session.run?.child && !session.run.exited) {
      if (bestEffort) await this.kill(session.run.child).catch(() => {})
      else await this.kill(session.run.child)
    }
    await session.run?.segmenter?.abort(2_000).catch(() => {})
    await session.run?.finishTask?.catch(() => {})
    await session.run?.refresh?.catch(() => {})
    const directories = [...new Set([session.directory, ...(session.run?.directory ? [session.run.directory] : [])])]
    await Promise.all(directories.map(dir => this.removeDirectorySafe(dir, bestEffort)))
  }
}

function normalizedVideoCodec(codec: VideoCodec | undefined): VideoCodec | 'avc' {
  return codec ?? 'avc'
}

const LOCAL_TRANSPORT_FAILURE_CODES = new Set([
  'dns-failed',
  'connection-refused',
  'connection-timeout',
  'tls-certificate',
  'tls-failed',
  'upstream-request-failed',
  'proxy-resolution-failed',
  'proxy-unreachable',
  'proxy-rejected',
  'proxy-failed',
])

export function isPostPublishQualityFallbackFailure(
  reason: string,
  observedMedia: boolean,
  failure: StreamFailure | undefined,
): boolean {
  if (failure?.stage === 'http' && failure.source !== 'page' && (failure.status === 401 || failure.status === 403)) {
    return true
  }
  if (reason !== 'upstream-ended' || !observedMedia) return false
  if (failure?.stage === 'proxy') return false
  if (failure?.code && LOCAL_TRANSPORT_FAILURE_CODES.has(failure.code)) return false
  return true
}

function selectRunFailure(
  localFailure: StreamFailure | undefined,
  stderrFailure: StreamFailure | undefined,
  gatewayFailure: StreamFailure | undefined,
): StreamFailure | undefined {
  for (const candidate of [localFailure, stderrFailure, gatewayFailure]) {
    if (!candidate) continue
    const normalized = classifyNetworkFailure(new StreamFailureError(candidate), candidate.stage)
    if (isNonRetryableStreamFailure(normalized)) return normalized
  }
  return gatewayFailure ?? localFailure ?? stderrFailure
}

const EXTM3U_PREFIX = Buffer.from('#EXTM3U')

interface HlsLineState {
  pending?: number
  programDateTime?: string
  discontinuity: boolean
  init?: string
  sequence?: number
  seenSegment: boolean
  trailingDirective: boolean
  midPlaylistSequenceTag: boolean
}

function sha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest()
}

function endedWithNewline(buf: Buffer): boolean {
  return buf.length > 0 && buf[buf.length - 1] === 0x0a
}

function sameManifestStat(
  a: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; dev: bigint },
  b: ManifestCursor,
): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino && a.dev === b.dev
}

function parseHlsLine(line: string, state: HlsLineState): HlsSegment | undefined {
  if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
    if (state.seenSegment) {
      state.midPlaylistSequenceTag = true
      state.trailingDirective = true
    }
    const match = /^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/.exec(line)
    if (match && state.sequence === undefined) {
      const value = Number(match[1])
      if (!Number.isSafeInteger(value)) throw new Error('invalid HLS sequence')
      state.sequence = value
    }
    return undefined
  }
  if (line.startsWith('#EXTINF:')) {
    state.pending = Number(line.slice(8).split(',')[0])
    if (!Number.isFinite(state.pending) || state.pending <= 0 || state.pending > 86_400) throw new Error('invalid segment duration')
    state.trailingDirective = true
    return undefined
  }
  if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
    const value = line.slice(25)
    if (!/^\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error('invalid program date')
    state.programDateTime = value
    state.trailingDirective = true
    return undefined
  }
  if (line.startsWith('#EXT-X-MAP:')) {
    const match = /^#EXT-X-MAP:URI="(init_\d+\.mp4)"$/.exec(line)
    if (!match || !INIT.test(match[1]!)) throw new Error('invalid init URI')
    state.init = match[1]
    state.trailingDirective = true
    return undefined
  }
  if (line === '#EXT-X-DISCONTINUITY') {
    state.discontinuity = true
    state.trailingDirective = true
    return undefined
  }
  if (line.startsWith('#')) {
    if (state.seenSegment) state.trailingDirective = true
    return undefined
  }
  if (!line) return undefined
  if (state.pending === undefined || !SEGMENT.test(line)) throw new Error('invalid segment URI')
  if (line.endsWith('.m4s') && !state.init) throw new Error('missing init URI')
  const segment: HlsSegment = {
    uri: line,
    duration: state.pending,
    programDateTime: state.programDateTime,
    discontinuity: state.discontinuity,
    ...(state.init ? { init: state.init } : {}),
  }
  state.seenSegment = true
  state.pending = undefined
  state.programDateTime = undefined
  state.discontinuity = false
  state.trailingDirective = false
  return segment
}

function validateSequenceRange(startSequence: number, segmentCount: number): number {
  if (!Number.isSafeInteger(startSequence) || startSequence < 0) throw new Error('invalid HLS sequence')
  if (segmentCount === 0) return startSequence - 1
  const lastOffset = segmentCount - 1
  if (lastOffset > Number.MAX_SAFE_INTEGER - startSequence) throw new Error('invalid HLS sequence')
  return startSequence + lastOffset
}

export function parseHlsSegments(text: string): { sequence: number; segments: HlsSegment[] } {
  if (!text.startsWith('#EXTM3U')) throw new Error('invalid HLS manifest')
  const state: HlsLineState = {
    discontinuity: false,
    seenSegment: false,
    trailingDirective: false,
    midPlaylistSequenceTag: false,
  }
  const segments: HlsSegment[] = []
  let pos = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    const rawEnd = nl === -1 ? text.length : nl
    const lineEnd = nl !== -1 && rawEnd > pos && text.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd
    const segment = parseHlsLine(text.slice(pos, lineEnd), state)
    if (segment) segments.push(segment)
    if (nl === -1) break
    pos = nl + 1
  }
  if (state.pending !== undefined) throw new Error('incomplete segment')
  const sequence = state.sequence ?? 0
  validateSequenceRange(sequence, segments.length)
  return { sequence, segments }
}

interface ManifestStatFields {
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  ino: bigint
  dev: bigint
}

function tryAppendManifest(
  fullBuf: Buffer,
  previous: ManifestCursor,
  fullHash: Buffer,
  cursorStat: ManifestStatFields,
): ManifestReadResult | undefined {
  const prevSize = Number(previous.size)
  const state: HlsLineState = {
    discontinuity: false,
    init: previous.lastInit,
    sequence: previous.sequence,
    seenSegment: true,
    trailingDirective: false,
    midPlaylistSequenceTag: false,
  }
  const segments: HlsSegment[] = []
  const nextBlocks = [...previous.blocks]
  let tailBlockStart = previous.tailBlockStart
  let tailBlockStartInit = previous.tailBlockStartInit
  let tailBlockCount = previous.tailBlockCount
  let currentSeq = previous.lastSequence + 1
  let pos = prevSize
  while (pos <= fullBuf.length) {
    const nl = fullBuf.indexOf(0x0a, pos)
    const rawEnd = nl === -1 ? fullBuf.length : nl
    const lineEnd = nl !== -1 && rawEnd > pos && fullBuf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd
    const afterLine = nl === -1 ? fullBuf.length : nl + 1
    const segment = parseHlsLine(fullBuf.toString('utf8', pos, lineEnd), state)
    if (state.midPlaylistSequenceTag) return undefined
    if (segment) {
      segments.push(segment)
      const nextCount = previous.segmentCount + segments.length
      const segLastSeq = validateSequenceRange(previous.sequence, nextCount)
      currentSeq = segLastSeq + 1
      if (tailBlockStart < 0) {
        if (nl !== -1 && Number.isSafeInteger(currentSeq) && currentSeq % MANIFEST_BLOCK_SEGMENTS === 0) {
          tailBlockStart = afterLine
          tailBlockStartInit = state.init
          tailBlockCount = 0
        }
      } else {
        tailBlockCount++
        if (tailBlockCount === MANIFEST_BLOCK_SEGMENTS) {
          if (nl !== -1 && Number.isSafeInteger(currentSeq)) {
            nextBlocks.push({
              firstSequence: currentSeq - MANIFEST_BLOCK_SEGMENTS,
              count: MANIFEST_BLOCK_SEGMENTS,
              byteLength: afterLine - tailBlockStart,
              hash: sha256(fullBuf.subarray(tailBlockStart, afterLine)),
              startInit: tailBlockStartInit,
              endInit: state.init,
            })
            tailBlockStart = afterLine
            tailBlockStartInit = state.init
            tailBlockCount = 0
          } else {
            tailBlockStart = -1
            tailBlockStartInit = undefined
            tailBlockCount = 0
          }
        }
      }
    }
    if (nl === -1) break
    pos = nl + 1
  }
  if (state.pending !== undefined) throw new Error('incomplete segment')
  const segmentCount = previous.segmentCount + segments.length
  const lastSequence = validateSequenceRange(previous.sequence, segmentCount)
  const cursor: ManifestCursor = {
    ...cursorStat,
    fullHash,
    sequence: previous.sequence,
    segmentCount,
    lastSequence,
    lastInit: state.init,
    tailBlockStart,
    tailBlockStartInit,
    tailBlockCount,
    blocks: nextBlocks,
    cleanEof: !state.trailingDirective && !state.discontinuity && state.programDateTime === undefined && state.pending === undefined && endedWithNewline(fullBuf),
  }
  return { unchanged: false, mode: 'append', startSequence: previous.lastSequence + 1, segments, cursor }
}

function tryTailManifest(
  fullBuf: Buffer,
  previous: ManifestCursor,
  fullHash: Buffer,
  cursorStat: ManifestStatFields,
): ManifestReadResult | undefined {
  if (previous.blocks.length === 0) return undefined
  const state: HlsLineState = {
    discontinuity: false,
    seenSegment: false,
    trailingDirective: false,
    midPlaylistSequenceTag: false,
  }
  let headerSequence: number | undefined
  let currentSeq = 0
  let leadingSegments = 0
  let firstSurvivingIdx = -1
  let targetFirstSeq = -1
  let bytePos = 0
  let reachedBlockBoundary = false

  // Step 1: Parse header + leading segments (< 128) until reaching the first surviving block boundary.
  while (bytePos <= fullBuf.length) {
    const nl = fullBuf.indexOf(0x0a, bytePos)
    const rawEnd = nl === -1 ? fullBuf.length : nl
    const lineEnd = nl !== -1 && rawEnd > bytePos && fullBuf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd
    const afterLine = nl === -1 ? fullBuf.length : nl + 1
    const segment = parseHlsLine(fullBuf.toString('utf8', bytePos, lineEnd), state)
    if (state.midPlaylistSequenceTag) return undefined
    if (segment) {
      if (leadingSegments === 0) {
        headerSequence = state.sequence ?? 0
        firstSurvivingIdx = previous.blocks.findIndex(block => block.firstSequence > headerSequence!)
        if (firstSurvivingIdx === -1) return undefined
        targetFirstSeq = previous.blocks[firstSurvivingIdx]!.firstSequence
        if (targetFirstSeq - headerSequence > MANIFEST_BLOCK_SEGMENTS) return undefined
        currentSeq = headerSequence
      }
      leadingSegments++
      currentSeq++
      if (currentSeq === targetFirstSeq) {
        if (nl === -1) return undefined
        bytePos = afterLine
        reachedBlockBoundary = true
        break
      }
      if (currentSeq > targetFirstSeq) return undefined
    }
    if (nl === -1) break
    bytePos = nl + 1
  }
  if (!reachedBlockBoundary || headerSequence === undefined || firstSurvivingIdx < 0) return undefined

  // Step 2: Cryptographically verify every surviving 128-segment block in order.
  const nextBlocks: ManifestBlock[] = []
  let verifiedSegments = leadingSegments
  for (let i = firstSurvivingIdx; i < previous.blocks.length; i++) {
    const block = previous.blocks[i]!
    if (block.firstSequence !== currentSeq || block.startInit !== state.init) return undefined
    if (bytePos + block.byteLength > fullBuf.length) return undefined
    const digest = sha256(fullBuf.subarray(bytePos, bytePos + block.byteLength))
    if (!digest.equals(block.hash)) return undefined
    nextBlocks.push(block)
    bytePos += block.byteLength
    verifiedSegments += block.count
    currentSeq += block.count
    state.init = block.endInit
  }

  // Step 3: Parse all trailing bytes after the last verified block and index any newly completed blocks.
  const trailingStartSeq = currentSeq
  const trailingSegments: HlsSegment[] = []
  let tailBlockStart = bytePos
  let tailBlockStartInit = state.init
  let tailBlockCount = 0
  let pos = bytePos
  while (pos <= fullBuf.length) {
    const nl = fullBuf.indexOf(0x0a, pos)
    const rawEnd = nl === -1 ? fullBuf.length : nl
    const lineEnd = nl !== -1 && rawEnd > pos && fullBuf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd
    const afterLine = nl === -1 ? fullBuf.length : nl + 1
    const segment = parseHlsLine(fullBuf.toString('utf8', pos, lineEnd), state)
    if (state.midPlaylistSequenceTag) return undefined
    if (segment) {
      trailingSegments.push(segment)
      const totalCount = verifiedSegments + trailingSegments.length
      const segLastSeq = validateSequenceRange(headerSequence, totalCount)
      currentSeq = segLastSeq + 1
      tailBlockCount++
      if (tailBlockCount === MANIFEST_BLOCK_SEGMENTS) {
        if (nl !== -1 && Number.isSafeInteger(currentSeq)) {
          nextBlocks.push({
            firstSequence: currentSeq - MANIFEST_BLOCK_SEGMENTS,
            count: MANIFEST_BLOCK_SEGMENTS,
            byteLength: afterLine - tailBlockStart,
            hash: sha256(fullBuf.subarray(tailBlockStart, afterLine)),
            startInit: tailBlockStartInit,
            endInit: state.init,
          })
          tailBlockStart = afterLine
          tailBlockStartInit = state.init
          tailBlockCount = 0
        } else {
          tailBlockStart = -1
          tailBlockStartInit = undefined
          tailBlockCount = 0
        }
      }
    }
    if (nl === -1) break
    pos = nl + 1
  }
  if (state.pending !== undefined) throw new Error('incomplete segment')

  const segmentCount = verifiedSegments + trailingSegments.length
  const lastSequence = validateSequenceRange(headerSequence, segmentCount)
  const offset = Math.max(0, previous.lastSequence + 1 - trailingStartSeq)
  if (offset > trailingSegments.length) return undefined

  const segments = offset > 0 ? trailingSegments.slice(offset) : trailingSegments
  const startSequence = trailingStartSeq + offset
  const cursor: ManifestCursor = {
    ...cursorStat,
    fullHash,
    sequence: headerSequence,
    segmentCount,
    lastSequence,
    lastInit: state.init,
    tailBlockStart,
    tailBlockStartInit,
    tailBlockCount,
    blocks: nextBlocks,
    cleanEof: !state.trailingDirective && !state.discontinuity && state.programDateTime === undefined && state.pending === undefined && endedWithNewline(fullBuf),
  }
  return { unchanged: false, mode: 'tail', startSequence, segments, cursor }
}

function parseFullManifest(
  fullBuf: Buffer,
  fullHash: Buffer,
  cursorStat: ManifestStatFields,
): ManifestReadResult {
  const state: HlsLineState = {
    discontinuity: false,
    seenSegment: false,
    trailingDirective: false,
    midPlaylistSequenceTag: false,
  }
  const segments: HlsSegment[] = []
  const blocks: ManifestBlock[] = []
  let baseSequence = 0
  let tailBlockStart = -1
  let tailBlockStartInit: string | undefined
  let tailBlockCount = 0
  let pos = 0
  while (pos <= fullBuf.length) {
    const nl = fullBuf.indexOf(0x0a, pos)
    const rawEnd = nl === -1 ? fullBuf.length : nl
    const lineEnd = nl !== -1 && rawEnd > pos && fullBuf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd
    const afterLine = nl === -1 ? fullBuf.length : nl + 1
    const segment = parseHlsLine(fullBuf.toString('utf8', pos, lineEnd), state)
    if (segment) {
      if (segments.length === 0) baseSequence = state.sequence ?? 0
      segments.push(segment)
      const segLastSeq = validateSequenceRange(baseSequence, segments.length)
      const nextSeq = segLastSeq + 1
      if (!state.midPlaylistSequenceTag) {
        if (tailBlockStart < 0) {
          if (nl !== -1 && Number.isSafeInteger(nextSeq) && nextSeq % MANIFEST_BLOCK_SEGMENTS === 0) {
            tailBlockStart = afterLine
            tailBlockStartInit = state.init
            tailBlockCount = 0
          }
        } else {
          tailBlockCount++
          if (tailBlockCount === MANIFEST_BLOCK_SEGMENTS) {
            if (nl !== -1 && Number.isSafeInteger(nextSeq)) {
              blocks.push({
                firstSequence: nextSeq - MANIFEST_BLOCK_SEGMENTS,
                count: MANIFEST_BLOCK_SEGMENTS,
                byteLength: afterLine - tailBlockStart,
                hash: sha256(fullBuf.subarray(tailBlockStart, afterLine)),
                startInit: tailBlockStartInit,
                endInit: state.init,
              })
              tailBlockStart = afterLine
              tailBlockStartInit = state.init
              tailBlockCount = 0
            } else {
              tailBlockStart = -1
              tailBlockStartInit = undefined
              tailBlockCount = 0
            }
          }
        }
      }
    }
    if (nl === -1) break
    pos = nl + 1
  }
  if (state.pending !== undefined) throw new Error('incomplete segment')

  const sequence = state.sequence ?? 0
  const lastSequence = validateSequenceRange(sequence, segments.length)
  const allowBlocks = !state.midPlaylistSequenceTag
  const cursor: ManifestCursor = {
    ...cursorStat,
    fullHash,
    sequence,
    segmentCount: segments.length,
    lastSequence,
    lastInit: state.init,
    tailBlockStart: allowBlocks ? tailBlockStart : -1,
    tailBlockStartInit: allowBlocks ? tailBlockStartInit : undefined,
    tailBlockCount: allowBlocks ? tailBlockCount : 0,
    blocks: allowBlocks ? blocks : [],
    cleanEof: allowBlocks && !state.trailingDirective && !state.discontinuity && state.programDateTime === undefined && state.pending === undefined && endedWithNewline(fullBuf),
  }
  return { unchanged: false, mode: 'full', startSequence: sequence, segments, cursor }
}

/**
 * Incrementally read FFmpeg's private `raw_<id>.m3u8` manifest with cryptographic validation parity:
 * 1. Short-circuit unchanged polls via `stat({ bigint: true })`.
 * 2. On append-only growth, prove the entire existing prefix via SHA-256 and parse only newly appended bytes.
 * 3. On rolling 8192-segment windows (or header-width shifts), parse <= 128 leading segments, verify all
 *    surviving 128-segment middle blocks via SHA-256 + `EXT-X-MAP` init continuity, and parse only trailing bytes.
 * 4. Fall back to a full parse whenever any hash or structural invariant fails.
 */
export async function readIncrementalManifest(
  manifestPath: string,
  previous: ManifestCursor | undefined,
  force = false,
): Promise<ManifestReadResult> {
  const st = await stat(manifestPath, { bigint: true })
  if (st.size > BigInt(MAX_MANIFEST_BYTES)) throw new Error('manifest too large')
  if (!force && previous && sameManifestStat(st, previous)) {
    return { unchanged: true, mode: 'unchanged', startSequence: previous.lastSequence + 1, segments: [], cursor: previous }
  }
  const handle = await open(manifestPath, 'r')
  try {
    const fdStat = await handle.stat({ bigint: true })
    if (fdStat.size > BigInt(MAX_MANIFEST_BYTES)) throw new Error('manifest too large')
    if (!force && previous && sameManifestStat(fdStat, previous)) {
      return { unchanged: true, mode: 'unchanged', startSequence: previous.lastSequence + 1, segments: [], cursor: previous }
    }

    const fullBuf = await handle.readFile()
    if (fullBuf.length > MAX_MANIFEST_BYTES) throw new Error('manifest too large')
    if (fullBuf.length < EXTM3U_PREFIX.length || !fullBuf.subarray(0, EXTM3U_PREFIX.length).equals(EXTM3U_PREFIX)) {
      throw new Error('invalid HLS manifest')
    }
    const statMatchesBuf = BigInt(fullBuf.length) === fdStat.size
    const cursorStat: ManifestStatFields = {
      size: BigInt(fullBuf.length),
      mtimeNs: statMatchesBuf ? fdStat.mtimeNs : -1n,
      ctimeNs: fdStat.ctimeNs,
      ino: fdStat.ino,
      dev: fdStat.dev,
    }

    let fullHash: Buffer
    // Fast Path 1: pure append proven by full-prefix SHA-256 (common before the 8192-segment window rolls).
    if (
      previous
      && previous.cleanEof
      && previous.segmentCount > 0
      && previous.size >= BigInt(MANIFEST_INCREMENTAL_MIN_BYTES)
      && fullBuf.length > Number(previous.size)
    ) {
      const prevSize = Number(previous.size)
      const prefixHasher = createHash('sha256').update(fullBuf.subarray(0, prevSize))
      const prefixMatched = prefixHasher.copy().digest().equals(previous.fullHash)
      fullHash = prefixHasher.update(fullBuf.subarray(prevSize)).digest()
      if (prefixMatched) {
        const appended = tryAppendManifest(fullBuf, previous, fullHash, cursorStat)
        if (appended) return appended
      }
    } else {
      fullHash = sha256(fullBuf)
    }

    // Fast Path 2: rolling window or header-width shift verified via 128-segment block SHA-256 hashes.
    if (previous && previous.blocks.length > 0) {
      const tailed = tryTailManifest(fullBuf, previous, fullHash, cursorStat)
      if (tailed) return tailed
    }

    // Fallback: full parse with exact block indexing.
    return parseFullManifest(fullBuf, fullHash, cursorStat)
  } finally {
    await handle.close().catch(() => {})
  }
}

function isHlsPlaylistUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase()
    return pathname.endsWith('.m3u8') || pathname.endsWith('.m3u')
  } catch {
    return /\.m3u8?(?:[?#]|$)/i.test(rawUrl)
  }
}

function classifyLowLatencyMode(
  input: BufferInput,
  session: RoleSession,
  defaultEnabled = false,
): { active: boolean; status?: BufferLowLatencyStatus } {
  if (session.disableLowLatency) return { active: false, status: 'fallback' }
  if (input.lowLatency === false) return { active: false }
  if (input.lowLatency === true) return { active: true, status: 'active' }
  const enabled = defaultEnabled || input.network?.media?.lowLatencyLocalBuffer === true
  if (!enabled) return { active: false }
  // Built-in low-latency local DVR automatically activates for continuous single-input
  // H.264/HEVC + AAC (or unspecified) streams (FLV/RTMP/direct); bursty adaptive/HLS,
  // AV1/VP9, and E-AC-3 stay on regular HLS unless explicitly opted in via input.lowLatency.
  if (input.adaptive || input.gatewayHls || input.hlsInput || input.audioUrl || isHlsPlaylistUrl(input.url)) {
    return { active: false, status: 'unsupported-input' }
  }
  if (input.videoCodec && input.videoCodec !== 'hevc') return { active: false, status: 'unsupported-codec' }
  if (input.audioCodec && input.audioCodec !== 'aac') return { active: false, status: 'unsupported-codec' }
  return { active: true, status: 'active' }
}

function requiresFmp4Output(input: BufferInput, forceFmp4 = false): boolean {
  return Boolean(
    forceFmp4
    || input.fmp4
    || input.audioUrl
    || input.videoCodec === 'hevc'
    || input.videoCodec === 'av1'
    || input.videoCodec === 'vp9'
    || input.audioCodec === 'eac3',
  )
}

export function buildFfmpegArgs(input: BufferInput, directory: string, runId: number, audioInput = 'pipe:3', forceFmp4 = false, useAacAdtsBsf = true, useLowLatency = false): string[] {
  if (input.adaptive && input.rtmp) throw new Error('invalid buffer input')
  const aacBsf = useAacAdtsBsf && input.aacAdtsToAsc !== false
  const progressArgs = useLowLatency ? [] : ['-progress', 'pipe:1', '-stats_period', '0.5']
  if (input.adaptive) {
    if (!['webm', 'mp4'].includes(input.adaptive.videoContainer)) throw new Error('invalid adaptive input')
    if (audioInput !== 'pipe:3' && !/^\\\\\.\\pipe\\stream-syncer-[a-f0-9-]+$/.test(audioInput)) throw new Error('invalid audio pipe')
    // 4K60 VP9/AV1 keyframes and initial GOPs easily exceed 1 MB; give the video
    // demuxer enough probe budget while keeping low-bitrate AAC probing tight.
    const highBitrate = input.adaptive.height >= 2160
    const videoAnalyzeUs = highBitrate ? '2000000' : '1000000'
    const videoProbeBytes = highBitrate ? '8388608' : '4194304'
    return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...progressArgs,
      '-protocol_whitelist', 'pipe', '-analyzeduration', videoAnalyzeUs, '-probesize', videoProbeBytes,
      '-f', input.adaptive.videoContainer === 'webm' ? 'matroska' : 'mov', '-i', 'pipe:0',
      '-protocol_whitelist', audioInput === 'pipe:3' ? 'pipe' : 'file',
      '-analyzeduration', '1000000', '-probesize', '1048576', '-f', 'mov', '-i', audioInput,
      '-map', '0:v:0', '-map', '1:a:0',
      ...(useLowLatency ? llhlsOutput(true, false, aacBsf) : hlsOutput(directory, runId, true, true, false, aacBsf))]
  }
  if (input.rtmp) {
    if (!parseRtmpUrl(input.rtmp.url).ok || (input.url && !parseRtmpUrl(input.url).ok)) throw new Error('invalid rtmp input')
    const hevc = input.videoCodec === 'hevc'
    // Always output fMP4 for RTMP (supports H.264/HEVC/AV1/VP9 and init rotation)
    // and omit `aac_adtstoasc` because FLV carries AudioSpecificConfig.
    return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...progressArgs,
      '-protocol_whitelist', 'pipe', '-analyzeduration', '2000000', '-probesize', '2097152',
      '-f', 'flv', '-i', 'pipe:0',
      '-map', '0:v:0?', '-map', '0:a:0?',
      ...(useLowLatency ? llhlsOutput(false, hevc, false) : hlsOutput(directory, runId, true, false, hevc, false))]
  }
  const dual = Boolean(input.audioUrl)
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...progressArgs]
  args.push(...buildInputArgs(input.url, input))
  if (input.audioUrl) args.push(...buildInputArgs(input.audioUrl, input))
  const hevc = input.videoCodec === 'hevc'
  const eac3 = input.audioCodec === 'eac3'
  // hls.js rejects EC-3 (PMT stream type 0x87) inside MPEG-TS, and AV1/VP9/HEVC require fMP4 output.
  const useFmp4 = useLowLatency || requiresFmp4Output(input, forceFmp4)
  // Only MPEG-TS / unknown ADTS inputs need aac_adtstoasc when muxing into fMP4;
  // fMP4/FLV inputs already carry AudioSpecificConfig, and E-AC-3 is rejected by aac_adtstoasc.
  const adtsToAsc = useFmp4
    && aacBsf
    && !eac3
    && input.inputContainer !== 'fmp4'
    && input.inputContainer !== 'flv'
  args.push(
    ...(dual ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0?', '-map', '0:a:0?']),
    ...(useLowLatency ? llhlsOutput(dual, hevc, adtsToAsc) : hlsOutput(directory, runId, useFmp4, dual, hevc, adtsToAsc)),
  )
  return args
}

function buildInputArgs(rawUrl: string, input: BufferInput): string[] {
  const url = new URL(rawUrl)
  const local = url.protocol === 'file:' && input.realtime === true
  if ((!local && !['http:', 'https:'].includes(url.protocol)) || url.username || url.password || /[\r\n\0]/.test(rawUrl)) throw new Error('invalid input')
  const args: string[] = []
  if (input.realtime) args.push('-re')
  // This build reads http_proxy only. Explicit input options and a cleaned child
  // environment keep the selected route independent from inherited proxy variables.
  args.push('-protocol_whitelist', local ? 'file,crypto' : 'http,https,tcp,tls,crypto,httpproxy')
  // Do not enable ffmpeg HTTP reconnect options: a signed Huya FLV URL is single-use.
  // EOF and stalls return to launch(), which asks acquisition for a newly signed URL.
  if (!local) {
    const proxy = input.proxyUrl ?? ''
    if (proxy) {
      const parsed = new URL(proxy)
      if (!['http:', 'https:'].includes(parsed.protocol) || /[\r\n\0]/.test(proxy)) throw new Error('invalid input proxy')
    }
    args.push('-http_proxy', proxy, '-rw_timeout', String((input.network?.media?.requestTimeoutMs ?? 20_000) * 1000))
    // HTTP inputs do not consume TLS protocol options and reject tls_verify as unused.
    if (url.protocol === 'https:') args.push('-tls_verify', input.network?.media?.verifyTls === false && !hasSensitiveHeaders(input.headers) ? '0' : '1')
  }
  if (input.headers) {
    const headers = Object.entries(input.headers).map(([name, value]) => {
      if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) || /[\r\n\0]/.test(value)) throw new Error('invalid input header')
      return `${name}: ${value}\r\n`
    }).join('')
    if (headers.length > 65_536 || local) throw new Error('invalid input headers')
    if (headers) args.push('-headers', headers)
  }
  if (input.gatewayHls) {
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.search || url.hash
      || !/^\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(url.pathname)) throw new Error('invalid gateway HLS input')
    // Opaque segment capabilities have no extension. Only the guarded Node gateway
    // may relax the HLS demuxer's filename heuristic and retry transient segment fetches;
    // remote inputs (such as single-use signed Huya FLV URLs) retain strict defaults.
    args.push('-f', 'hls', '-extension_picky', '0', '-seg_max_retry', '3')
  }
  args.push('-i', local ? fileURLToPath(url) : rawUrl)
  return args
}

function hlsOutput(directory: string, runId: number, fmp4: boolean, dual: boolean, hevc = false, adtsToAsc = fmp4): string[] {
  // ffmpeg's hls muxer finds the directory of the init segment by searching the playlist path
  // for '/' only. With Windows backslashes it finds none and writes init_<n>.mp4 into the
  // process working directory instead of the buffer, and the player can never load it.
  // Forward slashes are valid Windows paths and keep every output next to the playlist.
  const dir = process.platform === 'win32' ? directory.replace(/\\/g, '/') : directory
  // FFmpeg's HLS muxer expands `%d`-like sequences in `-hls_segment_filename` without unescaping `%%`.
  // When `directory` contains `%`, pass a relative segment template and rely on `cwd: run.directory`.
  const segmentTemplate = `segment_${runId}_%09d.${fmp4 ? 'm4s' : 'ts'}`
  const segmentFilename = dir.includes('%') ? segmentTemplate : path.posix.join(dir, segmentTemplate)
  // In FFmpeg 9+, -thread_queue_size is an output muxer option (also accepted on output in FFmpeg 8).
  return ['-c', 'copy', '-sn', '-dn',
    ...(dual ? ['-thread_queue_size', '512'] : []),
    ...(hevc ? ['-tag:v', 'hvc1'] : []),
    ...(adtsToAsc ? ['-bsf:a', 'aac_adtstoasc'] : []),
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', String(RAW_MANIFEST_SEGMENTS), '-hls_flags', 'temp_file+program_date_time+omit_endlist',
    ...(fmp4 ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', `init_${runId}.mp4`] : []),
    '-hls_segment_filename', segmentFilename, path.posix.join(dir, `raw_${runId}.m3u8`)]
}

function llhlsOutput(dual: boolean, hevc = false, adtsToAsc = false): string[] {
  return ['-c', 'copy', '-sn', '-dn',
    ...(dual ? ['-thread_queue_size', '512'] : []),
    ...(hevc ? ['-tag:v', 'hvc1'] : []),
    ...(adtsToAsc ? ['-bsf:a', 'aac_adtstoasc'] : []),
    '-f', 'mp4',
    '-movflags', 'cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer',
    '-frag_duration', '500000',
    '-flush_packets', '1',
    'pipe:1']
}

function renderStandardPlaylist(
  segments: readonly Segment[],
  nextSequence: number,
  removedDiscontinuities: number,
): string {
  const target = Math.max(2, ...segments.map(segment => Math.ceil(segment.duration)))
  const lines = [
    '#EXTM3U',
    `#EXT-X-VERSION:${segments.some(item => item.init) ? 7 : 3}`,
    `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${segments[0]?.sequence ?? nextSequence}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${removedDiscontinuities}`,
  ]
  let init: string | undefined
  for (const segment of segments) {
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY')
    if (segment.init && segment.init !== init) { lines.push(`#EXT-X-MAP:URI="${segment.init}"`); init = segment.init }
    if (segment.programDateTime) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${segment.programDateTime}`)
    lines.push(`#EXTINF:${segment.duration.toFixed(6)},`, segment.uri)
  }
  return `${lines.join('\n')}\n`
}

function renderLlHlsPlaylist(
  session: RoleSession,
  segments: readonly Segment[],
  nextSequence: number,
  removedDiscontinuities: number,
  openSequence: number,
  openParts: readonly LlhlsPartRecord[],
  includePreloadHint = Boolean(session.run?.published && !session.run?.finishing),
): string {
  const target = Math.max(2, ...segments.map(segment => Math.ceil(segment.duration)))
  const partCutoff = Math.max(0, segments.length - LLHLS_PART_HISTORY_SEGMENTS)
  let maxPartDur = LLHLS_MIN_PART_TARGET_SECONDS
  for (let i = partCutoff; i < segments.length; i++) {
    for (const part of segments[i]!.parts ?? []) {
      if (part.duration > maxPartDur) maxPartDur = part.duration
    }
  }
  for (const part of openParts) {
    if (part.duration > maxPartDur) maxPartDur = part.duration
  }
  const partTarget = Math.min(4, Math.max(LLHLS_MIN_PART_TARGET_SECONDS, Math.ceil(maxPartDur * 100) / 100))
  const partHoldBack = Math.max(LLHLS_MIN_HOLD_BACK_SECONDS, Number((partTarget * 3).toFixed(3)))
  const mediaSeq = segments[0]?.sequence ?? Math.max(1, nextSequence)
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-PART-INF:PART-TARGET=${partTarget.toFixed(6)}`,
    `#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=${partHoldBack.toFixed(3)}`,
    `#EXT-X-MEDIA-SEQUENCE:${mediaSeq}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${removedDiscontinuities}`,
  ]
  let init: string | undefined
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY')
    if (segment.init && segment.init !== init) { lines.push(`#EXT-X-MAP:URI="${segment.init}"`); init = segment.init }
    if (segment.programDateTime) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${segment.programDateTime}`)
    if (i >= partCutoff && segment.parts && segment.parts.length > 0) {
      for (const part of segment.parts) {
        lines.push(`#EXT-X-PART:DURATION=${part.duration.toFixed(6)},URI="${part.uri}"${part.independent ? ',INDEPENDENT=YES' : ''}`)
      }
    }
    lines.push(`#EXTINF:${segment.duration.toFixed(6)},`, segment.uri)
  }
  for (const part of openParts) {
    lines.push(`#EXT-X-PART:DURATION=${part.duration.toFixed(6)},URI="${part.uri}"${part.independent ? ',INDEPENDENT=YES' : ''}`)
  }
  const activeRunId = session.run?.id
  if (includePreloadHint && segments.length > 0 && activeRunId !== undefined) {
    const hintSeq = Math.max(nextSequence, openSequence)
    const hintPartIdx = openParts.length
    lines.push(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_${activeRunId}_${hintSeq}_${hintPartIdx}.m4s"`)
  }
  return `${lines.join('\n')}\n`
}

function buildLlhlsRouteState(session: RoleSession): LlhlsRouteState {
  const lastSealedSn = session.segments.at(-1)?.sequence ?? 0
  return {
    canBlockReload: Boolean(session.lowLatency && session.segments.length > 0),
    lastSealedSn,
    openSn: Math.max(session.nextSequence, session.openSequence),
    openPartCount: session.openParts.length,
  }
}

function duration(segments: readonly { duration: number }[]): number { return Math.round(segments.reduce((total, segment) => total + segment.duration, 0) * 1_000_000) / 1_000_000 }
function commercialBreakFor(session: RoleSession): BufferCommercialBreak | undefined {
  const live = session.run && !session.run.finishing ? session.run.readCommercialBreak?.() === true : false
  const ranges: [number, number][] = []
  let cursor = 0
  for (const segment of session.segments) {
    const next = Math.round((cursor + segment.duration) * 1_000) / 1_000
    if (segment.commercialBreak) {
      const last = ranges.at(-1)
      if (last && Math.abs(last[1] - cursor) < 1e-3) last[1] = next
      else ranges.push([cursor, next])
    }
    cursor = next
  }
  if (!live && ranges.length === 0) return undefined
  return { live, ranges }
}
function positive(value: number): number { if (!Number.isFinite(value) || value <= 0) throw new Error('invalid buffer timing'); return value }
function allocateGeneration(requested?: string): string {
  if (requested === undefined) return randomUUID()
  if (!GENERATION_TOKEN.test(requested)) throw new Error('invalid buffer generation')
  return requested
}
function assertRole(role: Role): void { if (!isStreamId(role)) throw new Error('无效的播放会话') }

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function isChildAlreadyClosed(child: BufferChild): boolean {
  const proc = child as {
    exitCode?: number | null
    signalCode?: NodeJS.Signals | null
    stdio?: Array<{ readableEnded?: boolean; destroyed?: boolean; closed?: boolean } | null>
  }
  if (proc.exitCode == null && proc.signalCode == null) return false
  if (!Array.isArray(proc.stdio)) return false
  return proc.stdio.every(stream => !stream || Boolean(stream.destroyed || stream.closed || stream.readableEnded))
}

/** ffmpeg is detached on POSIX, so the process group is the whole child tree. */
export async function killProcessTree(child: BufferChild): Promise<void> {
  if (!child.pid) { child.kill('SIGKILL'); return }
  if (isChildAlreadyClosed(child)) return
  const pid = child.pid
  let closeTimer: ReturnType<typeof setTimeout>
  let hasClosed = false
  const closed = new Promise<void>((resolve, reject) => {
    closeTimer = setTimeout(() => reject(new Error('child termination timed out')), 10_000)
    child.once('close', () => { hasClosed = true; clearTimeout(closeTimer); resolve() })
  })
  void closed.catch(() => {})
  try {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve, reject) => {
        const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
        const killer = spawn(executable, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
        const timer = setTimeout(() => { killer.kill(); child.kill('SIGKILL'); reject(new Error('process tree termination timed out')) }, 5000)
        killer.once('error', () => { clearTimeout(timer); child.kill('SIGKILL'); reject(new Error('process tree termination failed')) })
        killer.once('close', (code) => {
          clearTimeout(timer)
          // taskkill exits 128 when the process exited naturally just before termination;
          // treat an already-gone PID (ESRCH) as a successful termination rather than an error.
          if (code !== 0 && !hasClosed && !isProcessGone(pid)) { child.kill('SIGKILL'); reject(new Error('process tree termination failed')) }
          else resolve()
        })
      })
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    if (!hasClosed && !isChildAlreadyClosed(child)) await closed
  } finally { clearTimeout(closeTimer!) }
}
