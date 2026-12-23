import { randomUUID } from 'node:crypto'
import { hostAllowed } from '../../server/config'
import type {
  ChatMessage,
  DanmakuClient,
  DanmakuClientEvents,
  DanmakuState,
  HuyaEchoMetaEvent,
  HuyaLiveMessageMeta,
  RoomSignal,
} from '../../server/danmaku/types'
import { ERROR_TEXT, FeatureApiError } from '../../server/featureApiError'
import { parseDouyinInput } from '../../src/core/douyinInput'
import { extractFallbackHttpUrl, normalizeHttpLikeUrl } from '../../src/core/mediaSources'
import { isRtmpScheme, isRtmpUrl } from '../../src/core/rtmpUrl'
import type {
  PlatformKind,
  QualityOption,
  ResolvedStream,
  ResolveFailure,
  ResolveResult,
} from '../../server/platforms/types'
import {
  isValidPluginPlatformId,
  type PluginCallResult,
  type PluginInputClassification,
  type PluginManifestPlatform,
  type PluginPlatformCapability,
  type PluginPlatformCatalogEntry,
  type PluginPlatformFollowingReadResult,
  type PluginPlatformFollowingSourceStatus,
  type PluginPlatformOwnerState,
  type PluginPlatformRoomMetadata,
  type PluginPlatformSearchItem,
  type PluginResolvedStream,
  type PluginRoomResolution,
  type PluginStreamResolveRequest,
  type PluginStreamResolveResult,
} from '../../packages/plugin-sdk'
import type { PluginNetworkBridge } from './networkBridge'
import type { PluginToolsBridge } from './toolsBridge'

export type PlatformCallOperation =
  | 'matchInput'
  | 'resolveRoom'
  | 'resolveStream'
  | 'danmakuSend.getState'
  | 'danmakuSend.send'
  | 'danmakuSend.getColors'
  | 'danmakuSend.setColor'
  | 'search.search'
  | 'roomMetadata.collect'
  | 'following.getSourceStatus'
  | 'following.readFollowing'
  | 'roomFeatures.handle'

export interface PluginPlatformDescriptor {
  readonly id: string
  readonly label: string
  readonly domains: readonly string[]
  readonly mediaHosts: readonly string[]
  readonly socketHosts: readonly string[]
  readonly referer?: string
  readonly supportsRoomId?: boolean
  readonly isFallback?: boolean
  readonly capabilities: readonly PluginPlatformCapability[]
  readonly methods: {
    readonly matchInput: boolean
    readonly resolveRoom: boolean
    readonly resolveStream: boolean
    readonly danmaku: boolean
    readonly danmakuQuery: boolean
    readonly danmakuSend: boolean
    readonly danmakuSendColors: boolean
    readonly danmakuSendSetColor: boolean
    readonly search: boolean
    readonly roomMetadata: boolean
    readonly following: boolean
    readonly followingStatus: boolean
    readonly roomFeatures: boolean
  }
}

export interface PlatformWorkerTransport {
  activatePlugin?(pluginId: string): Promise<void>
  callPlatform(
    pluginId: string,
    generation: number,
    platformId: string,
    operation: PlatformCallOperation,
    args: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<PluginCallResult<unknown>>
  openDanmakuSession(
    pluginId: string,
    generation: number,
    platformId: string,
    sessionId: string,
    room: string,
  ): Promise<PluginCallResult<unknown>>
  closeDanmakuSession(
    pluginId: string,
    generation: number,
    platformId: string,
    sessionId: string,
  ): Promise<void>
  queryDanmakuSession(
    pluginId: string,
    generation: number,
    platformId: string,
    sessionId: string,
    kind: string,
    args?: unknown,
    timeoutMs?: number,
  ): Promise<PluginCallResult<unknown>>
}

export type PlatformOwnerChangeReason = 'owner-changed' | 'boot-activating' | 'ready' | 'failed' | 'released'

export interface PlatformOwnerChangeEvent {
  readonly platformId: string
  readonly pluginId: string | null
  readonly generation: number | null
  readonly state: PluginPlatformOwnerState
  readonly reason: PlatformOwnerChangeReason
}

export interface PlatformCapabilityStats {
  pluginCalls: number
  builtinCalls: number
}

export interface PlatformInvocationStatsSnapshot {
  readonly totalPluginCalls: number
  readonly totalBuiltinCalls: number
  readonly byPlatform: Readonly<Record<string, {
    readonly pluginCalls: number
    readonly builtinCalls: number
    readonly byCapability: Readonly<Record<string, Readonly<PlatformCapabilityStats>>>
  }>>
}

export interface PlatformHostRouterOptions {
  builtinPlatformsEnabled?: boolean
  networkBridge?: PluginNetworkBridge
  toolsBridge?: PluginToolsBridge
  readyTimeoutMs?: number
  deferCatalogReady?: boolean
}

interface BuiltinPlatformMeta {
  readonly id: string
  readonly label: string
  readonly domains: readonly string[]
  readonly mediaHosts: readonly string[]
  readonly referer?: string
  readonly capabilities: readonly PluginPlatformCapability[]
  readonly supportsRoomId: boolean
}

const BUILTIN_PLATFORMS: readonly BuiltinPlatformMeta[] = [
  {
    id: 'douyu',
    label: '斗鱼',
    domains: ['douyu.com', '*.douyu.com'],
    mediaHosts: ['*.douyucdn.cn', '*.douyucdn2.cn'],
    referer: 'https://www.douyu.com/',
    capabilities: ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following', 'room-features', 'gift'],
    supportsRoomId: true,
  },
  {
    id: 'bilibili',
    label: '哔哩哔哩',
    domains: ['bilibili.com', '*.bilibili.com'],
    mediaHosts: ['*.hdslb.com'],
    referer: 'https://live.bilibili.com/',
    capabilities: ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following', 'room-features'],
    supportsRoomId: true,
  },
  {
    id: 'huya',
    label: '虎牙',
    domains: ['huya.com', 'www.huya.com', 'm.huya.com'],
    mediaHosts: ['*.msstatic.com', '*.huya.com'],
    referer: 'https://www.huya.com/',
    capabilities: ['stream', 'danmaku', 'danmaku-send', 'search', 'room-metadata', 'following', 'room-features'],
    supportsRoomId: true,
  },
  {
    id: 'douyin',
    label: '抖音',
    domains: ['live.douyin.com', 'v.douyin.com', 'www.douyin.com'],
    mediaHosts: ['*.douyinpic.com', '*.douyincdn.com', '*.byteimg.com', '*.bytecdn.cn'],
    referer: 'https://live.douyin.com/',
    capabilities: ['stream', 'danmaku', 'danmaku-send', 'room-metadata', 'following', 'room-features'],
    supportsRoomId: true,
  },
  {
    id: 'twitch',
    label: 'Twitch',
    domains: ['twitch.tv', '*.twitch.tv'],
    mediaHosts: ['static-cdn.jtvnw.net'],
    capabilities: ['stream', 'search', 'room-metadata', 'following', 'room-features'],
    supportsRoomId: false,
  },
  {
    id: 'youtube',
    label: 'YouTube',
    domains: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'],
    mediaHosts: ['i.ytimg.com', 'yt3.ggpht.com', 'yt3.googleusercontent.com'],
    capabilities: ['stream', 'search', 'room-metadata', 'following', 'room-features'],
    supportsRoomId: false,
  },
]

const BUILTIN_MAP = new Map<string, BuiltinPlatformMeta>(BUILTIN_PLATFORMS.map(item => [item.id, item]))
const MEDIA_EXTENSIONS = ['.m3u8', '.m3u', '.mp4', '.m4v', '.m4s', '.flv', '.xs', '.webm', '.mov', '.mkv', '.ts', '.m2ts', '.aac']
const DEFAULT_READY_TIMEOUT_MS = 10_000
const DEFAULT_MATCH_INPUT_TIMEOUT_MS = 3_000

interface ReadyWaiter {
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
}

interface PlatformOwnership {
  readonly platformId: string
  readonly pluginId: string
  generation: number
  state: 'dormant' | 'activating' | 'ready' | 'failed'
  manifestPlatform?: PluginManifestPlatform
  descriptor?: PluginPlatformDescriptor
  error?: string
  readonly waiters: Set<ReadyWaiter>
}

type DanmakuSessionLifecycle = 'waiting-ready' | 'opening' | 'open' | 'reconnecting' | 'closed'

interface ActiveDanmakuSession {
  readonly sessionId: string
  readonly platformId: string
  readonly room: string
  pluginId: string | null
  generation: number | null
  readonly events: DanmakuClientEvents
  readonly client: PluginDanmakuClient
  lifecycle: DanmakuSessionLifecycle
  closed: boolean
}

export class PlatformConflictError extends Error {
  readonly code = 'platform-conflict'
  constructor(readonly platformId: string, readonly existingPluginId: string) {
    super(`平台 ${platformId} 已被已启用插件 ${existingPluginId} 接管，请先停用冲突插件`)
    this.name = 'PlatformConflictError'
  }
}

export function pluginRequiredFailure(platformId: string): Extract<ResolveResult, { ok: false }> {
  return {
    ok: false,
    failure: {
      code: 'plugin-required',
      requiredPlatform: platformId,
      message: ERROR_TEXT['plugin-required'],
      hint: '请在「设置 > 插件」导入或启用对应平台的 .fy 插件包，也可粘贴视频直链',
    },
  }
}

function looksLikeDirectMediaUrl(input: string): boolean {
  if (isRtmpUrl(input)) return true
  const normalized = normalizeHttpLikeUrl(input)
  if (!normalized) return false
  try {
    const pathname = new URL(normalized).pathname.toLowerCase()
    return MEDIA_EXTENSIONS.some(ext => pathname.endsWith(ext))
  } catch {
    return false
  }
}

function detectBuiltinDomain(trimmed: string): string | null {
  if (!/^\d+$/.test(trimmed) && parseDouyinInput(trimmed)) return 'douyin'
  let host = ''
  try {
    host = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`).hostname.toLowerCase()
  } catch {
    return null
  }
  if (/(^|\.)twitch\.tv$/.test(host)) return 'twitch'
  if (/(^|\.)douyu\.com$/.test(host)) return 'douyu'
  if (/(^|\.)bilibili\.com$/.test(host)) return 'bilibili'
  if (['huya.com', 'www.huya.com', 'm.huya.com'].includes(host)) return 'huya'
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'].includes(host)) return 'youtube'
  return null
}

const pluginStreamExtractionHandles = new WeakMap<ResolvedStream, string>()

export function getPluginStreamExtractionHandle(stream: ResolvedStream): string | undefined {
  return pluginStreamExtractionHandles.get(stream)
}

function toResolvedStream(
  raw: PluginResolvedStream,
  networkBridge?: PluginNetworkBridge,
): ResolvedStream {
  const mediaAccess = raw.mediaScopeId && networkBridge
    ? networkBridge.resolveMediaAccess(raw.mediaScopeId, raw.mediaIsChild !== false)
    : undefined
  const qualities: QualityOption[] | undefined = raw.qualities
    ? raw.qualities.map(q => ({
        id: q.id,
        label: q.label,
        ...(q.height !== undefined ? { height: q.height } : {}),
        ...(q.fps !== undefined ? { fps: q.fps } : {}),
        ...(q.adaptive !== undefined ? { adaptive: q.adaptive } : {}),
        ...(q.videoCodec ? { videoCodec: q.videoCodec } : {}),
        ...(q.audioCodec ? { audioCodec: q.audioCodec } : {}),
        ...(q.hdr ? { hdr: true as const } : {}),
        ...(q.vip ? { vip: true as const } : {}),
        ...(q.requiresLogin !== undefined ? { requiresLogin: q.requiresLogin } : {}),
      }))
    : undefined
  return {
    platform: raw.platform,
    url: raw.url,
    kind: raw.kind,
    label: raw.label,
    ...(raw.streamerName ? { streamerName: raw.streamerName } : {}),
    ...(raw.displayRoom ? { displayRoom: raw.displayRoom } : {}),
    channel: raw.channel,
    requiresProxy: Boolean(raw.requiresProxy),
    ...(raw.notes ? { notes: [...raw.notes] } : {}),
    ...(raw.danmakuRoom ? { danmakuRoom: raw.danmakuRoom } : {}),
    ...(raw.sourceRoom ? { sourceRoom: raw.sourceRoom } : {}),
    ...(qualities ? { qualities } : {}),
    ...(raw.quality !== undefined ? { quality: raw.quality } : {}),
    ...(raw.videoCodec ? { videoCodec: raw.videoCodec } : {}),
    ...(raw.audioCodec ? { audioCodec: raw.audioCodec } : {}),
    ...(raw.inputContainer ? { inputContainer: raw.inputContainer } : {}),
    ...(raw.cdnLineCount !== undefined ? { cdnLineCount: raw.cdnLineCount } : {}),
    ...(raw.douyuWatchCdn ? { douyuWatchCdn: raw.douyuWatchCdn } : {}),
    ...(raw.headers ? { headers: { ...raw.headers } } : {}),
    ...(raw.audioUrl ? { audioUrl: raw.audioUrl } : {}),
    ...(raw.adaptive ? { adaptive: { ...raw.adaptive } } : {}),
    ...(mediaAccess ? { mediaAccess } : {}),
  }
}

/**
 * DanmakuClient implementation backed by a plugin worker's `provider.danmaku` session.
 * Bridges all DanmakuClientEvents (`onMessage`, `onMessageMeta`, `onObservedMessage`,
 * `onSignal`, `onState`, `onExtra`) plus `querySession` without relying on `instanceof`.
 */
export class PluginDanmakuClient implements DanmakuClient {
  private currentState: DanmakuState = 'idle'
  private session: ActiveDanmakuSession | null = null
  private connectController: AbortController | null = null
  private disposed = false

  constructor(
    private readonly router: PlatformHostRouter,
    private readonly platformId: string,
    private readonly room: string,
    private readonly events: DanmakuClientEvents,
  ) {}

  get state(): DanmakuState {
    return this.currentState
  }

  /** Internal callback used by PlatformHostRouter when worker emits state updates. */
  _setState(next: DanmakuState, detail?: string): void {
    this.currentState = next
    this.events.onState(next, detail)
  }

  connect(): void {
    if (this.disposed) return
    if (this.session) {
      this.router._detachDanmakuSession(this.session.sessionId, true)
      this.session = null
    }
    this.connectController?.abort()
    const controller = new AbortController()
    this.connectController = controller
    const sessionId = randomUUID()
    const record: ActiveDanmakuSession = {
      sessionId,
      platformId: this.platformId,
      room: this.room,
      pluginId: null,
      generation: null,
      events: this.events,
      client: this,
      lifecycle: 'waiting-ready',
      closed: false,
    }
    this.session = record
    this._setState('connecting')
    void this.router._startDanmakuSession(record, controller.signal)
  }

  close(): void {
    this.connectController?.abort()
    this.connectController = null
    const current = this.session
    this.session = null
    if (current) {
      this.router._detachDanmakuSession(current.sessionId, true)
    }
    if (this.currentState !== 'closed') {
      this._setState('closed')
    }
  }

  async querySession(kind: string, args?: unknown): Promise<unknown> {
    if (!this.session || this.session.closed) return null
    return this.router._queryDanmakuSession(this.session, kind, args)
  }

  dispose(): void {
    this.disposed = true
    this.close()
  }
}

/**
 * Central platform ownership table and capability router.
 *
 * Guarantees:
 * 1. Atomic whole-platform ownership: `manifest.platforms` reserved statically as `'dormant'`
 *    (lazy backend-only platform plugins) or `'activating'` (eager plugins) on boot,
 *    atomically published `'ready'` once `activate()` registers & settles, rolled back on failure.
 * 2. Deterministic `'platform-conflict'` when a second enabled plugin claims an owned `platformId`.
 * 3. Strict No-Silent-Fallback: while an enabled plugin owns `platformId` (in ANY state:
 *    `'dormant' | 'activating' | 'ready' | 'failed'`), core NEVER silently falls back to built-ins.
 * 4. Pure-Core mode (`builtinPlatformsEnabled === false`): built-in resolvers/danmaku/search/
 *    room-metadata/following are bypassed; missing platforms return `'plugin-required'`.
 */
export type CatalogBarrierState = 'pending' | 'ready' | 'failed'

export type CatalogPreparedResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'aborted' | 'timeout' | 'failed'; readonly message: string }

export interface PlatformReservationOptions {
  /** Emit `onPlatformOwnerChanged` listeners immediately (default: true). Pass `false` to emit after registry commit. */
  readonly emit?: boolean
  /** Mark replaced active worker generations terminated immediately (default: true). */
  readonly terminatePrevious?: boolean
}

export interface PlatformOwnershipRollbackSnapshot {
  readonly pluginId: string
  readonly entries: ReadonlyArray<{
    readonly platformId: string
    readonly generation: number
    readonly state: Exclude<PluginPlatformOwnerState, 'missing'>
    readonly manifestPlatform?: PluginManifestPlatform
    readonly descriptor?: PluginPlatformDescriptor
    readonly error?: string
    readonly waiters: Set<ReadyWaiter>
  }>
}

export class PlatformHostRouter {
  readonly builtinPlatformsEnabled: boolean
  private readonly readyTimeoutMs: number
  private readonly ownership = new Map<string, PlatformOwnership>()
  private readonly terminatedGenerations = new Set<string>()
  private readonly changeListeners = new Set<(event: PlatformOwnerChangeEvent) => void>()
  private readonly danmakuSessions = new Map<string, ActiveDanmakuSession>()
  private readonly stats = new Map<string, Map<string, PlatformCapabilityStats>>()
  private transport: PlatformWorkerTransport | null = null
  private catalogState: CatalogBarrierState
  private catalogError?: string
  private catalogPreparedPromise: Promise<void>
  private resolveCatalogPrepared: (() => void) | null = null

  constructor(private readonly options: PlatformHostRouterOptions = {}) {
    this.builtinPlatformsEnabled = options.builtinPlatformsEnabled
      ?? (process.env.STREAM_SYNC_DISABLE_BUILTIN_PLATFORMS !== '1')
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    if (options.deferCatalogReady) {
      this.catalogState = 'pending'
      this.catalogPreparedPromise = new Promise<void>(resolve => {
        this.resolveCatalogPrepared = resolve
      })
    } else {
      this.catalogState = 'ready'
      this.catalogPreparedPromise = Promise.resolve()
    }
  }

  /** Gate platform consumers until static bundled catalog seeding finishes. */
  deferCatalogReady(): void {
    if (this.catalogState === 'pending') return
    this.catalogState = 'pending'
    this.catalogError = undefined
    this.catalogPreparedPromise = new Promise<void>(resolve => {
      this.resolveCatalogPrepared = resolve
    })
  }

  /** Release the startup static-catalog barrier as healthy (idempotent). */
  markCatalogPrepared(): void {
    if (this.catalogState === 'ready') return
    this.catalogState = 'ready'
    this.catalogError = undefined
    const resolve = this.resolveCatalogPrepared
    this.resolveCatalogPrepared = null
    resolve?.()
  }

  /** Mark static catalog preparation failed so consumers fail closed with a retryable error. */
  markCatalogFailed(error: string): void {
    this.catalogState = 'failed'
    this.catalogError = error.trim() || '平台插件目录初始化失败，请稍后重试'
    const resolve = this.resolveCatalogPrepared
    this.resolveCatalogPrepared = null
    resolve?.()
  }

  isCatalogPrepared(): boolean {
    return this.catalogState === 'ready'
  }

  getCatalogState(): CatalogBarrierState {
    return this.catalogState
  }

  getCatalogError(): string | undefined {
    return this.catalogError
  }

  /**
   * Wait bounded time for static bundled catalog seeding before dispatching platform calls.
   * Aborting `signal` resolves `{ ok: false, reason: 'aborted' }` ONLY for that caller and never disturbs sibling waiters.
   */
  async whenCatalogPrepared(signal?: AbortSignal, timeoutMs = this.readyTimeoutMs): Promise<CatalogPreparedResult> {
    if (this.catalogState === 'ready') return { ok: true }
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', message: '操作已取消' }
    }
    if (this.catalogState === 'failed') {
      return {
        ok: false,
        reason: 'failed',
        message: this.catalogError ?? '平台插件目录初始化失败，请稍后重试',
      }
    }
    const pending = this.catalogPreparedPromise
    return new Promise<CatalogPreparedResult>((resolve) => {
      let done = false
      const finish = (result: CatalogPreparedResult) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = () => {
        finish({ ok: false, reason: 'aborted', message: '操作已取消' })
      }
      const timer = setTimeout(() => {
        finish({ ok: false, reason: 'timeout', message: '平台插件目录正在初始化，请稍后重试' })
      }, Math.max(1, timeoutMs))
      signal?.addEventListener('abort', onAbort, { once: true })
      void pending.then(() => {
        if (this.catalogState === 'ready') {
          finish({ ok: true })
        } else {
          finish({
            ok: false,
            reason: 'failed',
            message: this.catalogError ?? '平台插件目录初始化失败，请稍后重试',
          })
        }
      }, () => {
        finish({
          ok: false,
          reason: 'failed',
          message: this.catalogError ?? '平台插件目录初始化失败，请稍后重试',
        })
      })
    })
  }

  bindTransport(transport: PlatformWorkerTransport): void {
    this.transport = transport
  }

  getToolsBridge(): PluginToolsBridge | undefined {
    return this.options.toolsBridge
  }

  getNetworkBridge(): PluginNetworkBridge | undefined {
    return this.options.networkBridge
  }

  onPlatformOwnerChanged(listener: (event: PlatformOwnerChangeEvent) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  private emitOwnerChanged(event: PlatformOwnerChangeEvent): void {
    for (const listener of [...this.changeListeners]) {
      try { listener(event) } catch { /* Isolate cache invalidation listeners. */ }
    }
  }

  /** Flush deferred ownership change events AFTER registry & plugin state have committed. */
  emitOwnerChanges(events: readonly PlatformOwnerChangeEvent[]): void {
    for (const event of events) {
      this.emitOwnerChanged(event)
    }
  }

  private settleWaitersSet(waiters: Set<ReadyWaiter>, error?: Error): void {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter)
      clearTimeout(waiter.timer)
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      if (error) waiter.reject(error)
      else waiter.resolve()
    }
  }

  private settleWaiters(owner: PlatformOwnership, error?: Error): void {
    this.settleWaitersSet(owner.waiters, error)
  }

  /** Capture prior platform ownership owned by `pluginId` for atomic rollback if persistence fails. */
  snapshotPluginOwnership(pluginId: string): PlatformOwnershipRollbackSnapshot {
    const entries: Array<PlatformOwnershipRollbackSnapshot['entries'][number]> = []
    for (const owner of this.ownership.values()) {
      if (owner.pluginId !== pluginId) continue
      entries.push({
        platformId: owner.platformId,
        generation: owner.generation,
        state: owner.state,
        manifestPlatform: owner.manifestPlatform,
        descriptor: owner.descriptor,
        error: owner.error,
        waiters: owner.waiters,
      })
    }
    return { pluginId, entries }
  }

  /** Restore previously snapshotted ownership silently (or with notifications when requested). */
  restorePluginOwnership(
    pluginId: string,
    snapshot: PlatformOwnershipRollbackSnapshot,
    options?: { readonly emit?: boolean },
  ): void {
    const emit = options?.emit ?? false
    const byPlatform = new Map(snapshot.entries.map(item => [item.platformId, item]))
    for (const [platformId, owner] of [...this.ownership.entries()]) {
      if (owner.pluginId !== pluginId) continue
      if (!byPlatform.has(platformId)) {
        this.ownership.delete(platformId)
        if (emit) {
          this.emitOwnerChanged({ platformId, pluginId: null, generation: null, state: 'missing', reason: 'released' })
        }
      }
    }
    for (const prev of snapshot.entries) {
      const existing = this.ownership.get(prev.platformId)
      if (existing && existing.pluginId === pluginId) {
        existing.generation = prev.generation
        existing.state = prev.state
        existing.manifestPlatform = prev.manifestPlatform
        existing.descriptor = prev.descriptor
        existing.error = prev.error
      } else {
        this.ownership.set(prev.platformId, {
          platformId: prev.platformId,
          pluginId,
          generation: prev.generation,
          state: prev.state,
          manifestPlatform: prev.manifestPlatform,
          descriptor: prev.descriptor,
          error: prev.error,
          waiters: prev.waiters,
        })
      }
      if (emit) {
        this.emitOwnerChanged({
          platformId: prev.platformId,
          pluginId,
          generation: prev.generation,
          state: prev.state,
          reason: 'owner-changed',
        })
      }
    }
  }

  /**
   * Finalize replaced/removed platform entries from a deferred reservation once committed:
   * marks superseded worker generations terminated and settles orphaned waiters.
   */
  finalizeReplacedOwnership(pluginId: string, snapshot: PlatformOwnershipRollbackSnapshot): void {
    for (const prev of snapshot.entries) {
      const current = this.ownership.get(prev.platformId)
      if (!current || current.pluginId !== pluginId) {
        if (prev.generation > 0) this.markGenerationTerminated(pluginId, prev.generation)
        this.settleWaitersSet(prev.waiters)
        continue
      }
      if (current.generation !== prev.generation) {
        if (prev.generation > 0) this.markGenerationTerminated(pluginId, prev.generation)
        if (current.state === 'dormant') {
          this.settleWaiters(current)
        }
      }
    }
  }

  /** Pre-check manifest platforms for conflicts before mutating any state. */
  assertNoManifestConflict(pluginId: string, manifestPlatforms?: readonly PluginManifestPlatform[]): void {
    if (!manifestPlatforms?.length) return
    for (const p of manifestPlatforms) {
      const existing = this.ownership.get(p.id)
      if (existing && existing.pluginId !== pluginId) {
        throw new PlatformConflictError(p.id, existing.pluginId)
      }
    }
  }

  /**
   * Atomically reserve all `manifest.platforms` for `pluginId` in `'dormant'` state (generation 0,
   * 0 UtilityProcess workers forked). Rejects with `PlatformConflictError` before mutating if ANY
   * platform conflicts with another enabled plugin.
   */
  reserveDormantPlatforms(
    pluginId: string,
    manifestPlatforms?: readonly PluginManifestPlatform[],
    options?: PlatformReservationOptions,
  ): PlatformOwnerChangeEvent[] {
    this.assertNoManifestConflict(pluginId, manifestPlatforms)
    const emit = options?.emit ?? true
    const terminatePrevious = options?.terminatePrevious ?? true
    const events: PlatformOwnerChangeEvent[] = []
    const declaredIds = new Set((manifestPlatforms ?? []).map(p => p.id))

    // Release any platforms previously owned by this plugin that are no longer declared.
    for (const [platformId, owner] of [...this.ownership.entries()]) {
      if (owner.pluginId !== pluginId) continue
      if (!declaredIds.has(platformId)) {
        if (terminatePrevious && owner.generation > 0) this.markGenerationTerminated(pluginId, owner.generation)
        this.ownership.delete(platformId)
        if (terminatePrevious) this.settleWaiters(owner)
        events.push({ platformId, pluginId: null, generation: null, state: 'missing', reason: 'released' })
      }
    }

    for (const mp of manifestPlatforms ?? []) {
      const existing = this.ownership.get(mp.id)
      if (existing && existing.pluginId === pluginId) {
        if (terminatePrevious && existing.generation > 0) this.markGenerationTerminated(pluginId, existing.generation)
        existing.generation = 0
        existing.state = 'dormant'
        existing.manifestPlatform = mp
        existing.descriptor = undefined
        existing.error = undefined
        if (terminatePrevious) this.settleWaiters(existing)
        events.push({
          platformId: mp.id,
          pluginId,
          generation: 0,
          state: 'dormant',
          reason: 'owner-changed',
        })
      } else {
        this.ownership.set(mp.id, {
          platformId: mp.id,
          pluginId,
          generation: 0,
          state: 'dormant',
          manifestPlatform: mp,
          waiters: new Set(),
        })
        events.push({
          platformId: mp.id,
          pluginId,
          generation: 0,
          state: 'dormant',
          reason: 'owner-changed',
        })
      }
    }

    if (emit) this.emitOwnerChanges(events)
    return events
  }

  /**
   * Atomically reserve all `manifest.platforms` for `(pluginId, generation)` as `'activating'`.
   * Rejects with `PlatformConflictError` before mutating if ANY platform conflicts.
   */
  beginPluginActivation(
    pluginId: string,
    generation: number,
    manifestPlatforms?: readonly PluginManifestPlatform[],
    options?: PlatformReservationOptions,
  ): PlatformOwnerChangeEvent[] {
    this.assertNoManifestConflict(pluginId, manifestPlatforms)
    const emit = options?.emit ?? true
    const terminatePrevious = options?.terminatePrevious ?? true
    const events: PlatformOwnerChangeEvent[] = []
    const declaredIds = new Set((manifestPlatforms ?? []).map(p => p.id))

    // Release any platforms previously owned by this plugin that are no longer declared.
    for (const [platformId, owner] of [...this.ownership.entries()]) {
      if (owner.pluginId !== pluginId) continue
      if (!declaredIds.has(platformId)) {
        if (terminatePrevious && owner.generation > 0) this.markGenerationTerminated(pluginId, owner.generation)
        this.ownership.delete(platformId)
        if (terminatePrevious) this.settleWaiters(owner)
        events.push({ platformId, pluginId: null, generation: null, state: 'missing', reason: 'released' })
      }
    }

    for (const mp of manifestPlatforms ?? []) {
      const existing = this.ownership.get(mp.id)
      if (existing && existing.pluginId === pluginId) {
        const isBootTransition = existing.generation === 0
          && (existing.state === 'activating' || existing.state === 'dormant')
          && generation > 0
        existing.generation = generation
        existing.state = 'activating'
        existing.manifestPlatform = mp
        existing.descriptor = undefined
        existing.error = undefined
        events.push({
          platformId: mp.id,
          pluginId,
          generation,
          state: 'activating',
          reason: isBootTransition ? 'boot-activating' : 'owner-changed',
        })
      } else {
        this.ownership.set(mp.id, {
          platformId: mp.id,
          pluginId,
          generation,
          state: 'activating',
          manifestPlatform: mp,
          waiters: new Set(),
        })
        events.push({ platformId: mp.id, pluginId, generation, state: 'activating', reason: 'owner-changed' })
      }
    }

    if (emit) this.emitOwnerChanges(events)
    return events
  }

  /** Mark `(pluginId, generation)` terminated/failed so late `platform-register` messages can never resurrect it. */
  markGenerationTerminated(pluginId: string, generation: number): void {
    const key = `${pluginId}:${generation}`
    if (this.terminatedGenerations.size >= 2048) {
      const oldest = this.terminatedGenerations.values().next().value
      if (oldest !== undefined) this.terminatedGenerations.delete(oldest)
    }
    this.terminatedGenerations.add(key)
  }

  /**
   * Record a provider descriptor emitted by worker `(pluginId, generation)` via `platform-register`.
   * Rejects cross-plugin conflict deterministically; ignores stale or failed/terminated generations.
   */
  registerPlatformDescriptor(
    pluginId: string,
    generation: number,
    descriptor: PluginPlatformDescriptor,
    activationAlreadySettled: boolean,
  ): { ok: true } | { ok: false; code: string; message: string } {
    if (!isValidPluginPlatformId(descriptor.id)) {
      return { ok: false, code: 'invalid-manifest', message: `无效的平台 ID: ${descriptor.id}` }
    }
    if (this.terminatedGenerations.has(`${pluginId}:${generation}`)) {
      return { ok: false, code: 'generation-terminated', message: '忽略已失败或已终止插件代次的平台注册' }
    }
    const existing = this.ownership.get(descriptor.id)
    if (existing && existing.pluginId !== pluginId) {
      return {
        ok: false,
        code: 'platform-conflict',
        message: `平台 ${descriptor.id} 已被已启用插件 ${existing.pluginId} 接管`,
      }
    }
    if (existing && existing.generation > generation) {
      return { ok: false, code: 'stale-generation', message: '忽略过期插件代次的平台注册' }
    }
    if (existing && existing.generation === generation && existing.state === 'failed') {
      return { ok: false, code: 'generation-terminated', message: '忽略已失败插件代次的延迟平台注册' }
    }
    const merged: PluginPlatformDescriptor = existing?.manifestPlatform
      ? {
          ...descriptor,
          domains: descriptor.domains.length ? descriptor.domains : (existing.manifestPlatform.domains ?? []),
          mediaHosts: descriptor.mediaHosts.length ? descriptor.mediaHosts : (existing.manifestPlatform.mediaHosts ?? []),
          socketHosts: descriptor.socketHosts.length ? descriptor.socketHosts : (existing.manifestPlatform.socketHosts ?? []),
          referer: descriptor.referer ?? existing.manifestPlatform.referer,
          supportsRoomId: descriptor.supportsRoomId ?? existing.manifestPlatform.supportsRoomId,
        }
      : descriptor

    if (existing) {
      const wasSameGenActivating = existing.generation === generation && existing.state === 'activating'
      existing.generation = generation
      existing.descriptor = merged
      existing.error = undefined
      if (activationAlreadySettled) {
        existing.state = 'ready'
        this.settleWaiters(existing)
        this.emitOwnerChanged({
          platformId: descriptor.id,
          pluginId,
          generation,
          state: 'ready',
          reason: wasSameGenActivating ? 'ready' : 'owner-changed',
        })
      }
    } else {
      const created: PlatformOwnership = {
        platformId: descriptor.id,
        pluginId,
        generation,
        state: activationAlreadySettled ? 'ready' : 'activating',
        descriptor: merged,
        waiters: new Set(),
      }
      this.ownership.set(descriptor.id, created)
      if (activationAlreadySettled) {
        this.emitOwnerChanged({ platformId: descriptor.id, pluginId, generation, state: 'ready', reason: 'owner-changed' })
      }
    }
    return { ok: true }
  }

  unregisterPlatformDescriptor(pluginId: string, generation: number, platformId: string): void {
    const existing = this.ownership.get(platformId)
    if (!existing || existing.pluginId !== pluginId || existing.generation !== generation) return
    existing.descriptor = undefined
    if (existing.manifestPlatform) {
      existing.state = 'failed'
      existing.error = '插件已注销该平台的提供者'
      this.settleWaiters(existing)
      this.emitOwnerChanged({ platformId, pluginId, generation, state: 'failed', reason: 'failed' })
    } else {
      this.ownership.delete(platformId)
      this.settleWaiters(existing)
      this.emitOwnerChanged({ platformId, pluginId: null, generation: null, state: 'missing', reason: 'released' })
    }
  }

  /**
   * Atomically publish all reserved platforms for `(pluginId, generation)` to `'ready'`
   * after `activate()` settles, or roll back partial registrations to `'failed'` on activation error.
   */
  completePluginActivation(pluginId: string, generation: number, ok: boolean, errorMessage?: string): void {
    if (!ok) {
      this.markGenerationTerminated(pluginId, generation)
    }
    const owned = [...this.ownership.values()].filter(o => o.pluginId === pluginId && o.generation === generation)
    for (const owner of owned) {
      if (ok && owner.descriptor) {
        owner.state = 'ready'
        owner.error = undefined
        this.settleWaiters(owner)
        this.emitOwnerChanged({ platformId: owner.platformId, pluginId, generation, state: 'ready', reason: 'ready' })
        // Re-open ONLY sessions explicitly in `'reconnecting'` state (never `'waiting-ready'` or `'opening'`).
        for (const session of [...this.danmakuSessions.values()]) {
          if (session.closed || session.platformId !== owner.platformId) continue
          if (session.lifecycle !== 'reconnecting') continue
          if (owner.descriptor.methods.danmaku && this.transport) {
            this.recordPluginCall(session.platformId, 'danmaku')
            session.lifecycle = 'opening'
            session.pluginId = pluginId
            session.generation = generation
            void this.transport.openDanmakuSession(pluginId, generation, session.platformId, session.sessionId, session.room).then(res => {
              if (session.closed || this.danmakuSessions.get(session.sessionId) !== session || session.generation !== generation) {
                void this.transport?.closeDanmakuSession(pluginId, generation, session.platformId, session.sessionId)
                return
              }
              if (!res.ok) {
                void this.transport?.closeDanmakuSession(pluginId, generation, session.platformId, session.sessionId)
                this.danmakuSessions.delete(session.sessionId)
                session.lifecycle = 'closed'
                session.closed = true
                session.client._setState('closed', res.message || '弹幕会话恢复失败')
                return
              }
              session.lifecycle = 'open'
            })
          } else {
            this.danmakuSessions.delete(session.sessionId)
            session.lifecycle = 'closed'
            session.closed = true
            session.client._setState('closed', '该平台插件未提供弹幕接收能力')
          }
        }
      } else if (!ok) {
        // Roll back any partial descriptor registered before activation threw,
        // keeping ownership in `'failed'` while the plugin stays enabled (NO silent fallback!).
        owner.descriptor = undefined
        for (const session of [...this.danmakuSessions.values()]) {
          if (session.closed || session.platformId !== owner.platformId) continue
          this.danmakuSessions.delete(session.sessionId)
          session.lifecycle = 'closed'
          session.closed = true
          session.client._setState('closed', errorMessage ?? '平台插件激活失败')
        }
        if (owner.manifestPlatform) {
          owner.state = 'failed'
          owner.error = errorMessage ?? '平台插件激活失败'
          this.settleWaiters(owner)
          this.emitOwnerChanged({ platformId: owner.platformId, pluginId, generation, state: 'failed', reason: 'failed' })
        } else {
          this.ownership.delete(owner.platformId)
          this.settleWaiters(owner)
          this.emitOwnerChanged({ platformId: owner.platformId, pluginId: null, generation: null, state: 'missing', reason: 'released' })
        }
      } else {
        // Activation succeeded but plugin failed to register one of its declared platforms.
        this.markGenerationTerminated(pluginId, generation)
        for (const session of [...this.danmakuSessions.values()]) {
          if (session.closed || session.platformId !== owner.platformId) continue
          this.danmakuSessions.delete(session.sessionId)
          session.lifecycle = 'closed'
          session.closed = true
          session.client._setState('closed', '插件未在 activate() 中注册该平台的提供者')
        }
        owner.state = 'failed'
        owner.error = '插件未在 activate() 中注册该平台的提供者'
        this.settleWaiters(owner)
        this.emitOwnerChanged({ platformId: owner.platformId, pluginId, generation, state: 'failed', reason: 'failed' })
      }
    }
  }

  /** Called when a specific plugin worker generation exits (crash, reload, or stop). */
  onPluginWorkerExit(
    pluginId: string,
    generation: number,
    options: { readonly intentional?: boolean; readonly restarting?: boolean; readonly faulted?: boolean; readonly reason?: string } = {},
  ): void {
    if (!options.restarting && (options.faulted || !options.intentional)) {
      this.markGenerationTerminated(pluginId, generation)
    }
    // 1. Clean up ONLY danmaku sessions bound to this exact (pluginId, generation).
    for (const session of [...this.danmakuSessions.values()]) {
      if (session.pluginId !== pluginId || session.generation !== generation) continue
      if (options.restarting) {
        session.lifecycle = 'reconnecting'
        session.client._setState('reconnecting', options.reason ?? '平台插件正在恢复连接…')
      } else {
        this.danmakuSessions.delete(session.sessionId)
        session.lifecycle = 'closed'
        session.closed = true
        session.client._setState('closed', options.reason ?? '平台插件已停止')
      }
    }

    // 2. Update ownership ONLY if it still points at this exact generation (never clobber a newer generation!).
    for (const owner of [...this.ownership.values()]) {
      if (owner.pluginId !== pluginId || owner.generation !== generation) continue
      if (options.restarting) {
        owner.state = 'activating'
        owner.descriptor = undefined
        owner.error = options.reason
        this.emitOwnerChanged({ platformId: owner.platformId, pluginId, generation, state: 'activating', reason: 'owner-changed' })
      } else if (options.faulted) {
        owner.state = 'failed'
        owner.descriptor = undefined
        owner.error = options.reason ?? '平台插件后端已暂停'
        this.settleWaiters(owner)
        this.emitOwnerChanged({ platformId: owner.platformId, pluginId, generation, state: 'failed', reason: 'failed' })
      } else if (!options.intentional) {
        owner.state = 'failed'
        owner.descriptor = undefined
        owner.error = options.reason ?? '平台插件意外退出'
        this.settleWaiters(owner)
        this.emitOwnerChanged({ platformId: owner.platformId, pluginId, generation, state: 'failed', reason: 'failed' })
      }
    }
  }

  /** Completely release all platform ownership held by `pluginId` (on disable or uninstall). */
  releasePlugin(pluginId: string): void {
    for (const session of [...this.danmakuSessions.values()]) {
      if (session.pluginId !== pluginId) continue
      this.danmakuSessions.delete(session.sessionId)
      session.lifecycle = 'closed'
      session.closed = true
      session.client._setState('closed', '平台插件已停用或卸载')
    }
    for (const [platformId, owner] of [...this.ownership.entries()]) {
      if (owner.pluginId !== pluginId) continue
      if (owner.generation > 0) this.markGenerationTerminated(pluginId, owner.generation)
      this.ownership.delete(platformId)
      this.settleWaiters(owner)
      this.emitOwnerChanged({ platformId, pluginId: null, generation: null, state: 'missing', reason: 'released' })
    }
  }

  /**
   * Wait bounded time for a `'dormant'` or `'activating'` platform owner to settle to `'ready'` or `'failed'`.
   * Triggers single-flight lazy worker activation when `owner.state === 'dormant'`.
   * Aborting `signal` stops ONLY this caller from waiting — NEVER cancelling shared worker activation.
   */
  async whenPlatformReady(platformId: string, signal?: AbortSignal, timeoutMs = this.readyTimeoutMs): Promise<PlatformOwnership | null> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal, timeoutMs)
      if (!prep.ok) return null
    }
    if (signal?.aborted) {
      return this.ownership.get(platformId) ?? null
    }
    let owner = this.ownership.get(platformId)
    if (!owner) return null

    let activationPromise: Promise<void> | undefined
    if (owner.state === 'dormant') {
      if (!this.transport?.activatePlugin) return owner
      activationPromise = this.transport.activatePlugin(owner.pluginId).catch(() => {
        // Activation errors transition ownership to `'failed'` and settle waiters cleanly.
      })
      owner = this.ownership.get(platformId)
      if (!owner) return null
    }

    if (owner.state !== 'activating' && owner.state !== 'dormant') return owner
    if (signal?.aborted) return owner
    const waitedOwner = owner
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        waitedOwner.waiters.delete(waiter)
        clearTimeout(waiter.timer)
        if (signal && waiter.onAbort) signal.removeEventListener('abort', waiter.onAbort)
        resolve()
      }
      const waiter: ReadyWaiter = {
        resolve: finish,
        reject: (err) => {
          if (settled) return
          settled = true
          waitedOwner.waiters.delete(waiter)
          clearTimeout(waiter.timer)
          if (signal && waiter.onAbort) signal.removeEventListener('abort', waiter.onAbort)
          reject(err)
        },
        signal,
        timer: setTimeout(finish, Math.max(1, timeoutMs)),
      }
      if (signal) {
        const onAbort = () => finish()
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      waitedOwner.waiters.add(waiter)
      if (activationPromise) {
        void activationPromise.finally(() => {
          const current = this.ownership.get(platformId)
          if (!current || current !== waitedOwner || current.state !== 'activating') {
            finish()
          }
        })
      }
    })
    return this.ownership.get(platformId) ?? null
  }

  /** Return current ownership state for `platformId` (`'missing'` when unowned). */
  getPlatformState(platformId: string): PluginPlatformOwnerState {
    return this.ownership.get(platformId)?.state ?? 'missing'
  }

  /** True if an enabled plugin currently owns `platformId` (in dormant, activating, ready, or failed state). */
  isPluginOwned(platformId: string): boolean {
    return this.ownership.has(platformId)
  }

  /** Return the plugin ID currently owning `platformId`, or null when unowned. */
  getOwnerPluginId(platformId: string): string | null {
    return this.ownership.get(platformId)?.pluginId ?? null
  }

  /** True if `platformId` is owned by an enabled plugin (used by IPC/API allowlists for 7th platforms). */
  hasPlatform(platformId: string): boolean {
    return this.ownership.has(platformId)
  }

  hasCapability(platformId: string, capability: PluginPlatformCapability): boolean {
    const owner = this.ownership.get(platformId)
    if (owner) {
      const caps = owner.descriptor?.capabilities ?? owner.manifestPlatform?.capabilities ?? []
      return caps.includes(capability)
    }
    if (!this.builtinPlatformsEnabled) return false
    const builtin = BUILTIN_MAP.get(platformId)
    return builtin ? builtin.capabilities.includes(capability) : false
  }

  getSocketHostsForPlugin(pluginId: string): string[] {
    const hosts = new Set<string>()
    for (const owner of this.ownership.values()) {
      if (owner.pluginId !== pluginId) continue
      for (const h of owner.descriptor?.socketHosts ?? owner.manifestPlatform?.socketHosts ?? []) {
        hosts.add(h)
      }
    }
    return [...hosts]
  }

  getMediaHosts(platformId: string): readonly string[] {
    const owner = this.ownership.get(platformId)
    if (owner) {
      const hosts = owner.descriptor?.mediaHosts ?? owner.manifestPlatform?.mediaHosts ?? []
      if (hosts.length > 0) return hosts
    }
    return BUILTIN_MAP.get(platformId)?.mediaHosts ?? []
  }

  getReferer(platformId: string): string | undefined {
    const owner = this.ownership.get(platformId)
    if (owner) {
      const ref = owner.descriptor?.referer ?? owner.manifestPlatform?.referer
      if (ref) return ref
    }
    return BUILTIN_MAP.get(platformId)?.referer
  }

  getPlatformLabel(platformId: string): string | undefined {
    const owner = this.ownership.get(platformId)
    if (owner) return owner.descriptor?.label ?? owner.manifestPlatform?.label
    return BUILTIN_MAP.get(platformId)?.label
  }

  listSearchPlatforms(): string[] {
    const result: string[] = []
    const seen = new Set<string>()
    if (this.builtinPlatformsEnabled) {
      for (const id of ['douyu', 'huya', 'bilibili', 'twitch', 'youtube']) {
        const owner = this.ownership.get(id)
        if (!owner || this.hasCapability(id, 'search')) {
          result.push(id)
          seen.add(id)
        }
      }
    }
    for (const owner of this.ownership.values()) {
      if (seen.has(owner.platformId)) continue
      if (this.hasCapability(owner.platformId, 'search')) {
        result.push(owner.platformId)
        seen.add(owner.platformId)
      }
    }
    return result
  }

  listFollowingPlatforms(): string[] {
    const result: string[] = []
    const seen = new Set<string>()
    if (this.builtinPlatformsEnabled) {
      for (const id of ['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube']) {
        const owner = this.ownership.get(id)
        if (!owner || this.hasCapability(id, 'following')) {
          result.push(id)
          seen.add(id)
        }
      }
    }
    for (const owner of this.ownership.values()) {
      if (seen.has(owner.platformId)) continue
      if (this.hasCapability(owner.platformId, 'following')) {
        result.push(owner.platformId)
        seen.add(owner.platformId)
      }
    }
    return result
  }

  getPlatformCatalog(): PluginPlatformCatalogEntry[] {
    const entries: PluginPlatformCatalogEntry[] = []
    const seen = new Set<string>()

    // 1. Built-in order first (either overridden by plugin or builtin/missing).
    for (const builtin of BUILTIN_PLATFORMS) {
      const owner = this.ownership.get(builtin.id)
      if (owner) {
        entries.push(this.toCatalogEntry(owner))
      } else if (this.builtinPlatformsEnabled) {
        entries.push({
          id: builtin.id,
          label: builtin.label,
          ownerPluginId: null,
          ownerGeneration: null,
          source: 'builtin',
          state: 'ready',
          domains: [...builtin.domains],
          mediaHosts: [...builtin.mediaHosts],
          ...(builtin.referer ? { referer: builtin.referer } : {}),
          capabilities: [...builtin.capabilities],
          supportsRoomId: builtin.supportsRoomId,
        })
      } else {
        entries.push({
          id: builtin.id,
          label: builtin.label,
          ownerPluginId: null,
          ownerGeneration: null,
          source: 'builtin',
          state: 'missing',
          domains: [...builtin.domains],
          mediaHosts: [...builtin.mediaHosts],
          ...(builtin.referer ? { referer: builtin.referer } : {}),
          capabilities: [],
          supportsRoomId: builtin.supportsRoomId,
        })
      }
      seen.add(builtin.id)
    }

    // 2. Additional 7th+ plugin platforms in deterministic alphabetical order.
    const extra = [...this.ownership.values()]
      .filter(owner => !seen.has(owner.platformId))
      .sort((a, b) => a.platformId.localeCompare(b.platformId))
    for (const owner of extra) {
      entries.push(this.toCatalogEntry(owner))
    }
    return entries
  }

  private toCatalogEntry(owner: PlatformOwnership): PluginPlatformCatalogEntry {
    const desc = owner.descriptor
    const mp = owner.manifestPlatform
    const domains = desc?.domains ?? mp?.domains ?? []
    const mediaHosts = desc?.mediaHosts ?? mp?.mediaHosts ?? []
    const socketHosts = desc?.socketHosts ?? mp?.socketHosts
    const referer = desc?.referer ?? mp?.referer
    const capabilities = desc?.capabilities ?? mp?.capabilities ?? []
    const supportsRoomId = desc?.supportsRoomId ?? mp?.supportsRoomId
    const isFallback = desc?.isFallback ?? mp?.isFallback
    return {
      id: owner.platformId,
      label: desc?.label ?? mp?.label ?? owner.platformId,
      ownerPluginId: owner.pluginId,
      ownerGeneration: owner.generation,
      source: 'plugin',
      state: owner.state,
      domains: [...domains],
      mediaHosts: [...mediaHosts],
      ...(socketHosts && socketHosts.length > 0 ? { socketHosts: [...socketHosts] } : {}),
      ...(referer ? { referer } : {}),
      capabilities: [...capabilities],
      ...(supportsRoomId !== undefined ? { supportsRoomId } : {}),
      ...(isFallback ? { isFallback: true } : {}),
      ...(owner.error ? { error: owner.error } : {}),
    }
  }

  private isFallbackOwner(owner: PlatformOwnership): boolean {
    return Boolean(owner.descriptor?.isFallback ?? owner.manifestPlatform?.isFallback)
  }

  /** Return the deterministic active fallback platform ID (e.g. `ytdlp-generic`), if any is enabled. */
  getFallbackPlatformId(): string | null {
    const candidates = [...this.ownership.values()]
      .filter(owner =>
        this.isFallbackOwner(owner)
        && (owner.state === 'ready' || owner.state === 'activating' || owner.state === 'dormant'),
      )
      .sort((a, b) => a.platformId.localeCompare(b.platformId))
    return candidates[0]?.platformId ?? null
  }

  /**
   * Synchronous input -> platform detection prioritizing enabled platform plugins' domains
   * BEFORE generic fallback or direct-URL fallback, preserving bare numeric Douyu IDs and direct media URLs.
   */
  detectPlatform(input: string, explicit?: PlatformKind): PlatformKind | null {
    if (explicit) return explicit
    const trimmed = input.trim()
    if (!trimmed) return null
    if (isRtmpScheme(trimmed)) return 'direct'
    if (looksLikeDirectMediaUrl(trimmed)) return 'direct'

    const normalizedHttpUrl = extractFallbackHttpUrl(trimmed)

    // Match dedicated (non-fallback) plugin-declared domains first (e.g. `https://live.mocktv.example/room99` -> `'mocktv'`).
    let host = ''
    try {
      host = normalizedHttpUrl
        ? new URL(normalizedHttpUrl).hostname.toLowerCase()
        : new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.toLowerCase()
    } catch {
      host = ''
    }
    if (host) {
      for (const owner of this.ownership.values()) {
        if (this.isFallbackOwner(owner)) continue
        const domains = owner.descriptor?.domains ?? owner.manifestPlatform?.domains ?? []
        if (domains.length > 0 && hostAllowed(host, domains)) {
          return owner.platformId
        }
      }
    }

    const fallbackId = this.getFallbackPlatformId()

    // Match known built-in platform URLs; in pure-core mode without a dedicated plugin,
    // allow an enabled generic fallback plugin to handle HTTP(S) and bare-domain URLs anonymously.
    const builtin = detectBuiltinDomain(trimmed)
    if (builtin) {
      if (this.ownership.has(builtin) || this.builtinPlatformsEnabled) return builtin
      if (fallbackId && normalizedHttpUrl) return fallbackId
      return builtin
    }

    if (normalizedHttpUrl) {
      return fallbackId ?? (/^https?:\/\//i.test(trimmed) ? 'direct' : null)
    }
    return null
  }

  /** Async input classification checking enabled plugin domains + `matchInput` hooks before built-ins. */
  async classifyMediaInput(input: string, signal?: AbortSignal): Promise<PluginInputClassification> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal, Math.min(this.readyTimeoutMs, DEFAULT_MATCH_INPUT_TIMEOUT_MS))
      if (!prep.ok) {
        return { matched: false, error: prep.message }
      }
    }
    const trimmed = input.trim()
    if (!trimmed) return { matched: false }
    if (isRtmpScheme(trimmed) || looksLikeDirectMediaUrl(trimmed)) {
      return { matched: false }
    }

    const normalizedHttpUrl = extractFallbackHttpUrl(trimmed)

    // Check explicit domain match on dedicated (non-fallback) owned plugins first.
    let host = ''
    try {
      host = normalizedHttpUrl
        ? new URL(normalizedHttpUrl).hostname.toLowerCase()
        : new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.toLowerCase()
    } catch {
      host = ''
    }

    if (host) {
      for (const owner of this.ownership.values()) {
        if (this.isFallbackOwner(owner)) continue
        const domains = owner.descriptor?.domains ?? owner.manifestPlatform?.domains ?? []
        if (domains.length > 0 && hostAllowed(host, domains)) {
          // NEVER wake a `'dormant'` plugin just to classify a URL!
          // Only await/invoke dynamic `matchInput` RPC when the worker is already `'ready'` or currently `'activating'`.
          let settled: PlatformOwnership | null = owner
          if (owner.state === 'activating') {
            settled = await this.whenPlatformReady(owner.platformId, undefined, DEFAULT_MATCH_INPUT_TIMEOUT_MS)
          }
          if (settled && settled.state === 'ready' && settled.descriptor?.methods.matchInput && this.transport) {
            const res = await this.transport.callPlatform(
              settled.pluginId,
              settled.generation,
              settled.platformId,
              'matchInput',
              { input: trimmed },
              undefined,
              DEFAULT_MATCH_INPUT_TIMEOUT_MS,
            )
            if (res.ok && res.value && typeof res.value === 'object') {
              const matched = res.value as { matched?: boolean; roomId?: string; canonicalUrl?: string; label?: string }
              if (matched.matched) {
                return {
                  matched: true,
                  platform: settled.platformId,
                  label: matched.label ?? settled.descriptor.label,
                  ...(matched.roomId ? { roomId: matched.roomId } : {}),
                  ...(matched.canonicalUrl ? { canonicalUrl: matched.canonicalUrl } : {}),
                  source: 'plugin',
                }
              }
            }
          }
          return {
            matched: true,
            platform: owner.platformId,
            label: owner.descriptor?.label ?? owner.manifestPlatform?.label ?? owner.platformId,
            source: 'plugin',
            ...(owner.state === 'failed' && owner.error ? { error: owner.error } : {}),
          }
        }
      }
    }

    // Allow ready dedicated plugins with `matchInput` to claim custom prefixes / room-id formats (excluding bare numeric IDs).
    if (!/^[1-9]\d{0,11}$/.test(trimmed) && this.transport) {
      for (const owner of this.ownership.values()) {
        if (this.isFallbackOwner(owner)) continue
        if (owner.state !== 'ready' || !owner.descriptor?.methods.matchInput) continue
        const res = await this.transport.callPlatform(
          owner.pluginId,
          owner.generation,
          owner.platformId,
          'matchInput',
          { input: trimmed },
          undefined,
          DEFAULT_MATCH_INPUT_TIMEOUT_MS,
        )
        if (res.ok && res.value && typeof res.value === 'object') {
          const matched = res.value as { matched?: boolean; roomId?: string; canonicalUrl?: string; label?: string }
          if (matched.matched) {
            return {
              matched: true,
              platform: owner.platformId,
              label: matched.label ?? owner.descriptor.label,
              ...(matched.roomId ? { roomId: matched.roomId } : {}),
              ...(matched.canonicalUrl ? { canonicalUrl: matched.canonicalUrl } : {}),
              source: 'plugin',
            }
          }
        }
      }
    }

    // Preserve bare numeric Douyu room IDs (e.g. `9999`) before generic fallback.
    if (/^[1-9]\d{0,11}$/.test(trimmed)) {
      const douyuOwner = this.ownership.get('douyu')
      if (douyuOwner) {
        return {
          matched: true,
          platform: 'douyu',
          roomId: trimmed,
          label: douyuOwner.descriptor?.label ?? douyuOwner.manifestPlatform?.label ?? '斗鱼',
          source: 'plugin',
          ...(douyuOwner.state === 'failed' && douyuOwner.error ? { error: douyuOwner.error } : {}),
        }
      }
      if (this.builtinPlatformsEnabled) {
        return {
          matched: true,
          platform: 'douyu',
          roomId: trimmed,
          label: '斗鱼',
          source: 'builtin',
        }
      }
      return {
        matched: true,
        platform: 'douyu',
        roomId: trimmed,
        label: '斗鱼',
        pluginRequired: true,
        error: ERROR_TEXT['plugin-required'],
      }
    }

    // Check known built-in platform URLs.
    const fallbackId = this.getFallbackPlatformId()
    const fallbackOwner = fallbackId ? this.ownership.get(fallbackId) : undefined

    const builtin = detectBuiltinDomain(trimmed)
    if (builtin) {
      const meta = BUILTIN_MAP.get(builtin)
      if (this.builtinPlatformsEnabled) {
        return {
          matched: true,
          platform: builtin,
          label: meta?.label ?? builtin,
          source: 'builtin',
        }
      }
      if (fallbackOwner && normalizedHttpUrl) {
        return {
          matched: true,
          platform: fallbackOwner.platformId,
          label: fallbackOwner.descriptor?.label ?? fallbackOwner.manifestPlatform?.label ?? fallbackOwner.platformId,
          canonicalUrl: normalizedHttpUrl,
          source: 'plugin',
        }
      }
      return {
        matched: true,
        platform: builtin,
        label: meta?.label ?? builtin,
        pluginRequired: true,
        error: ERROR_TEXT['plugin-required'],
      }
    }

    if (fallbackOwner && normalizedHttpUrl) {
      return {
        matched: true,
        platform: fallbackOwner.platformId,
        label: fallbackOwner.descriptor?.label ?? fallbackOwner.manifestPlatform?.label ?? fallbackOwner.platformId,
        canonicalUrl: normalizedHttpUrl,
        source: 'plugin',
      }
    }

    return { matched: false }
  }

  /** Diagnostic invocation counters for falsifiable pure-core verification. */
  recordPluginCall(platformId: string, capability: string): void {
    this.bumpStat(platformId, capability, 'pluginCalls')
  }

  recordBuiltinCall(platformId: string, capability: string): void {
    this.bumpStat(platformId, capability, 'builtinCalls')
  }

  private bumpStat(platformId: string, capability: string, field: 'pluginCalls' | 'builtinCalls'): void {
    let perCap = this.stats.get(platformId)
    if (!perCap) {
      perCap = new Map()
      this.stats.set(platformId, perCap)
    }
    let bucket = perCap.get(capability)
    if (!bucket) {
      bucket = { pluginCalls: 0, builtinCalls: 0 }
      perCap.set(capability, bucket)
    }
    bucket[field] += 1
  }

  getInvocationStats(): PlatformInvocationStatsSnapshot {
    let totalPluginCalls = 0
    let totalBuiltinCalls = 0
    const byPlatform: Record<string, {
      pluginCalls: number
      builtinCalls: number
      byCapability: Record<string, PlatformCapabilityStats>
    }> = {}
    for (const [platformId, perCap] of this.stats.entries()) {
      let pluginCalls = 0
      let builtinCalls = 0
      const byCapability: Record<string, PlatformCapabilityStats> = {}
      for (const [cap, counts] of perCap.entries()) {
        pluginCalls += counts.pluginCalls
        builtinCalls += counts.builtinCalls
        byCapability[cap] = { ...counts }
      }
      totalPluginCalls += pluginCalls
      totalBuiltinCalls += builtinCalls
      byPlatform[platformId] = { pluginCalls, builtinCalls, byCapability }
    }
    return { totalPluginCalls, totalBuiltinCalls, byPlatform }
  }

  resetInvocationStats(): void {
    this.stats.clear()
  }

  // ---- Capability Dispatchers ----

  /**
   * Resolve a stream via plugin when `platformId` is owned by a plugin or when `builtinPlatformsEnabled === false`.
   * Returns `null` ONLY when no plugin owns `platformId` AND built-in platforms are enabled.
   */
  async resolveStream(
    platformId: string,
    req: PluginStreamResolveRequest,
    signal?: AbortSignal,
  ): Promise<ResolveResult | null> {
    if (platformId === 'direct') return null
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        return {
          ok: false,
          failure: {
            code: 'upstream-error',
            stage: 'resolve',
            reason: prep.reason === 'aborted' ? 'cancelled' : 'catalog-unavailable',
            message: prep.message,
          },
        }
      }
    }
    if (signal?.aborted) {
      return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' } }
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        return pluginRequiredFailure(platformId)
      }
      return null
    }

    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'stream')
    if (signal?.aborted) {
      return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' } }
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          reason: 'plugin-unavailable',
          message: owner?.error ?? '平台插件当前未就绪，请检查「设置 > 插件」状态后重试',
        },
      }
    }
    if (!owner.descriptor.methods.resolveStream) {
      return {
        ok: false,
        failure: {
          code: 'unsupported-url',
          message: `${owner.descriptor.label} 插件未提供直播流解析能力`,
        },
      }
    }

    const normalizedInput = this.isFallbackOwner(owner)
      ? (extractFallbackHttpUrl(req.input) ?? req.input)
      : req.input
    const effectiveReq = normalizedInput === req.input ? req : { ...req, input: normalizedInput }
    const res = await this.transport.callPlatform(
      owner.pluginId,
      owner.generation,
      platformId,
      'resolveStream',
      effectiveReq,
      signal,
    )
    if (!res.ok) {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          reason: res.code,
          message: res.message || '平台插件解析失败',
          ...(res.detail !== undefined ? { detail: res.detail as ResolveFailure['detail'] } : {}),
        },
      }
    }

    const value = res.value as PluginStreamResolveResult | null
    if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') {
      return {
        ok: false,
        failure: { code: 'upstream-error', stage: 'resolve', message: '平台插件返回了无效的解析结果' },
      }
    }
    if (!value.ok) {
      const f = value.failure
      return {
        ok: false,
        failure: {
          code: f.code,
          message: f.message,
          ...(f.hint ? { hint: f.hint } : {}),
          ...(f.reason ? { reason: f.reason } : {}),
          ...(f.status !== undefined ? { status: f.status } : {}),
          ...(f.stage ? { stage: f.stage as ResolveFailure['stage'] } : {}),
          ...(f.source ? { source: f.source } : {}),
          ...(f.detail !== undefined ? { detail: f.detail as ResolveFailure['detail'] } : {}),
          ...(f.availableQualities ? { availableQualities: f.availableQualities.map(q => ({ ...q })) } : {}),
          ...(f.requiredPlatform ? { requiredPlatform: f.requiredPlatform } : {}),
        },
      }
    }

    const resolved = toResolvedStream(value.stream, this.options.networkBridge)
    if (value.stream.extractionHandleId) {
      pluginStreamExtractionHandles.set(resolved, value.stream.extractionHandleId)
    }
    return {
      ok: true,
      stream: resolved,
    }
  }

  /**
   * Resolve canonical room identity via plugin when owned.
   * Returns `undefined` ONLY when unowned AND built-ins are enabled.
   */
  async resolveRoom(
    platformId: string,
    input: string,
    signal?: AbortSignal,
    options?: { readonly requireExplicitMethod?: boolean },
  ): Promise<{ handled: false } | { handled: true; ok: true; resolution: PluginRoomResolution } | { handled: true; ok: false; code: string; message: string }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        return {
          handled: true,
          ok: false,
          code: prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable',
          message: prep.message,
        }
      }
    }
    if (signal?.aborted) {
      return { handled: true, ok: false, code: 'cancelled', message: '操作已取消' }
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        return { handled: true, ok: false, code: 'plugin-required', message: ERROR_TEXT['plugin-required'] }
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'resolve-room')
    if (signal?.aborted) {
      return { handled: true, ok: false, code: 'cancelled', message: '操作已取消' }
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      return { handled: true, ok: false, code: 'plugin-host-unavailable', message: owner?.error ?? '平台插件当前未就绪' }
    }
    if (!owner.descriptor.methods.resolveRoom) {
      if (options?.requireExplicitMethod) {
        return { handled: true, ok: false, code: 'not-available', message: '该平台插件未提供直播间身份解析能力' }
      }
      // Plugin owns platform without custom room alias resolution -> pass through canonical prefix.
      const bare = input.startsWith(`${platformId}:`) ? input.slice(platformId.length + 1) : input
      const canonicalRoom = platformId === 'douyu' ? bare : `${platformId}:${bare}`
      return { handled: true, ok: true, resolution: { roomId: bare, canonicalRoom } }
    }
    const res = await this.transport.callPlatform(owner.pluginId, owner.generation, platformId, 'resolveRoom', { input }, signal)
    if (!res.ok) {
      return { handled: true, ok: false, code: res.code, message: res.message }
    }
    const parsed = res.value as PluginRoomResolution | null
    if (!parsed || typeof parsed.roomId !== 'string' || !parsed.roomId) {
      return { handled: true, ok: false, code: 'room-not-found', message: '未找到该直播间' }
    }
    return { handled: true, ok: true, resolution: parsed }
  }

  /** Create a plugin-backed DanmakuClient when `platformId` is plugin-owned or pure-core blocks built-ins. */
  createDanmakuClient(platformId: string, room: string, events: DanmakuClientEvents): DanmakuClient | null {
    const owned = this.ownership.has(platformId)
    if (!owned) {
      if (!this.builtinPlatformsEnabled) {
        // Pure-core mode: return a closed stub that reports plugin-required instead of running built-in danmaku.
        return {
          get state(): DanmakuState { return 'closed' },
          connect() { events.onState('closed', ERROR_TEXT['plugin-required']) },
          close() {},
        }
      }
      return null
    }
    return new PluginDanmakuClient(this, platformId, room, events)
  }

  /** Internal helper called by PluginDanmakuClient.connect(). */
  async _startDanmakuSession(session: ActiveDanmakuSession, signal: AbortSignal): Promise<void> {
    this.danmakuSessions.set(session.sessionId, session)
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        if (this.danmakuSessions.get(session.sessionId) === session) {
          this.danmakuSessions.delete(session.sessionId)
          session.lifecycle = 'closed'
          session.closed = true
          if (prep.reason !== 'aborted') {
            session.client._setState('closed', prep.message)
          }
        }
        return
      }
    }
    const owner = await this.whenPlatformReady(session.platformId, signal)
    if (signal.aborted || session.closed || session.lifecycle !== 'waiting-ready' || this.danmakuSessions.get(session.sessionId) !== session) {
      if (this.danmakuSessions.get(session.sessionId) === session && (signal.aborted || session.closed)) {
        this.danmakuSessions.delete(session.sessionId)
        session.lifecycle = 'closed'
        session.closed = true
      }
      return
    }
    // If the ready-wait timed out while the platform plugin is still activating (e.g. >10s, <=60s),
    // keep the session recoverable in `'reconnecting'` state so when the same generation finishes
    // activating (`completePluginActivation`), active subscribers recover automatically with strictly 1 open!
    if (owner && owner.state === 'activating') {
      session.lifecycle = 'reconnecting'
      session.pluginId = owner.pluginId
      session.generation = owner.generation
      session.client._setState('reconnecting', '平台插件正在启动，等待恢复连接…')
      return
    }
    this.recordPluginCall(session.platformId, 'danmaku')
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      this.danmakuSessions.delete(session.sessionId)
      session.lifecycle = 'closed'
      session.closed = true
      session.client._setState('closed', owner?.error ?? '平台插件当前未就绪')
      return
    }
    if (!owner.descriptor.methods.danmaku) {
      this.danmakuSessions.delete(session.sessionId)
      session.lifecycle = 'closed'
      session.closed = true
      session.client._setState('closed', '该平台插件未提供弹幕接收能力')
      return
    }
    session.lifecycle = 'opening'
    session.pluginId = owner.pluginId
    session.generation = owner.generation
    const res = await this.transport.openDanmakuSession(
      owner.pluginId,
      owner.generation,
      session.platformId,
      session.sessionId,
      session.room,
    )
    if (signal.aborted || session.closed || this.danmakuSessions.get(session.sessionId) !== session) {
      void this.transport.closeDanmakuSession(owner.pluginId, owner.generation, session.platformId, session.sessionId)
      return
    }
    if (!res.ok) {
      // Always notify worker to close on open failure or open timeout so worker sessions never leak!
      void this.transport.closeDanmakuSession(owner.pluginId, owner.generation, session.platformId, session.sessionId)
      this.danmakuSessions.delete(session.sessionId)
      session.lifecycle = 'closed'
      session.closed = true
      session.client._setState('closed', res.message || '弹幕会话启动失败')
      return
    }
    session.lifecycle = 'open'
  }

  _detachDanmakuSession(sessionId: string, notifyWorker: boolean): void {
    const session = this.danmakuSessions.get(sessionId)
    if (!session) return
    const wasWorkerActive = session.lifecycle === 'opening' || session.lifecycle === 'open'
    this.danmakuSessions.delete(sessionId)
    session.lifecycle = 'closed'
    session.closed = true
    if (notifyWorker && wasWorkerActive && session.pluginId && session.generation !== null && this.transport) {
      void this.transport.closeDanmakuSession(session.pluginId, session.generation, session.platformId, sessionId)
    }
  }

  async _queryDanmakuSession(session: ActiveDanmakuSession, kind: string, args?: unknown): Promise<unknown> {
    if (!session.pluginId || session.generation === null || !this.transport) return null
    const owner = this.ownership.get(session.platformId)
    if (!owner || owner.pluginId !== session.pluginId || owner.generation !== session.generation || !owner.descriptor?.methods.danmakuQuery) {
      return null
    }
    const res = await this.transport.queryDanmakuSession(
      session.pluginId,
      session.generation,
      session.platformId,
      session.sessionId,
      kind,
      args,
    )
    return res.ok ? res.value : null
  }

  /** Route a `platform-danmaku-event` wire message from worker `(pluginId, generation)`. */
  handleWorkerDanmakuEvent(
    pluginId: string,
    generation: number,
    sessionId: string,
    kind: 'message' | 'messageMeta' | 'observedMessage' | 'signal' | 'state' | 'extra',
    payload: unknown,
    meta?: unknown,
  ): void {
    const session = this.danmakuSessions.get(sessionId)
    if (!session || session.closed) return
    if (session.pluginId !== pluginId || session.generation !== generation) return
    switch (kind) {
      case 'message':
        session.events.onMessage(payload as ChatMessage, meta as HuyaLiveMessageMeta | undefined)
        return
      case 'messageMeta':
        session.events.onMessageMeta?.(payload as HuyaEchoMetaEvent)
        return
      case 'observedMessage':
        session.events.onObservedMessage?.(payload as ChatMessage)
        return
      case 'signal':
        session.events.onSignal?.(payload as RoomSignal)
        return
      case 'state': {
        const obj = (payload && typeof payload === 'object' ? payload : {}) as { state?: DanmakuState; detail?: string }
        if (obj.state) {
          session.client._setState(obj.state, obj.detail)
        }
        return
      }
      case 'extra': {
        const obj = (payload && typeof payload === 'object' ? payload : {}) as { event?: string; data?: unknown }
        if (typeof obj.event === 'string') {
          session.events.onExtra?.(obj.event, obj.data)
        }
      }
    }
  }

  async search(
    platformId: string,
    req: { readonly query: string; readonly refresh?: boolean },
    signal?: AbortSignal,
  ): Promise<{ handled: false } | { handled: true; items: readonly PluginPlatformSearchItem[] }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        if (prep.reason === 'aborted') throw new FeatureApiError('cancelled')
        const err = new Error(prep.message) as Error & { code?: string }
        err.code = 'unavailable'
        throw err
      }
    }
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        throw new FeatureApiError('plugin-required')
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'search')
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      throw new Error(owner?.error ?? '平台插件当前未就绪')
    }
    if (!owner.descriptor.methods.search) {
      throw new Error(`${owner.descriptor.label} 插件未提供直播搜索能力`)
    }
    const res = await this.transport.callPlatform(owner.pluginId, owner.generation, platformId, 'search.search', req, signal)
    if (!res.ok) {
      const err = new Error(res.message || '搜索失败') as Error & { code?: string }
      if (res.code) err.code = res.code
      throw err
    }
    return { handled: true, items: Array.isArray(res.value) ? res.value as readonly PluginPlatformSearchItem[] : [] }
  }

  async collectRoomMetadata(
    platformId: string,
    req: { readonly input: string; readonly roomId?: string; readonly url?: string },
    signal?: AbortSignal,
  ): Promise<{ handled: false } | { handled: true; metadata: PluginPlatformRoomMetadata }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        if (prep.reason === 'aborted') throw new FeatureApiError('cancelled')
        const err = new Error(prep.message) as Error & { code?: string }
        err.code = 'plugin-host-unavailable'
        throw err
      }
    }
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        throw new FeatureApiError('plugin-required')
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'room-metadata')
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      throw new Error(owner?.error ?? '平台插件当前未就绪')
    }
    if (!owner.descriptor.methods.roomMetadata) {
      throw new Error(`${owner.descriptor.label} 插件未提供直播间资料刷新能力`)
    }
    const res = await this.transport.callPlatform(owner.pluginId, owner.generation, platformId, 'roomMetadata.collect', req, signal)
    if (!res.ok || !res.value || typeof res.value !== 'object') {
      throw new Error(res.ok ? '平台插件返回的房间资料无效' : (res.message || '房间资料读取失败'))
    }
    return { handled: true, metadata: res.value as PluginPlatformRoomMetadata }
  }

  async getFollowingSourceStatus(
    platformId: string,
    signal?: AbortSignal,
  ): Promise<{ handled: false } | { handled: true; status: PluginPlatformFollowingSourceStatus }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
      }
    }
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        throw new FeatureApiError('plugin-required')
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      return {
        handled: true,
        status: {
          platform: platformId,
          loggedIn: false,
          busy: false,
          feedScope: 'all',
          supportsLiveStatus: true,
        },
      }
    }
    if (!owner.descriptor.methods.followingStatus) {
      return {
        handled: true,
        status: {
          platform: platformId,
          loggedIn: true,
          busy: false,
          feedScope: 'all',
          supportsLiveStatus: true,
        },
      }
    }
    this.recordPluginCall(platformId, 'following')
    const res = await this.transport.callPlatform(owner.pluginId, owner.generation, platformId, 'following.getSourceStatus', {}, signal)
    if (!res.ok || !res.value || typeof res.value !== 'object') {
      return {
        handled: true,
        status: {
          platform: platformId,
          loggedIn: false,
          busy: false,
          feedScope: 'all',
          supportsLiveStatus: true,
        },
      }
    }
    return { handled: true, status: res.value as PluginPlatformFollowingSourceStatus }
  }

  async readFollowing(
    platformId: string,
    req: { readonly accountId?: string; readonly refresh?: boolean },
    signal?: AbortSignal,
  ): Promise<{ handled: false } | { handled: true; result: PluginPlatformFollowingReadResult }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
      }
    }
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        throw new FeatureApiError('plugin-required')
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'following')
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      throw new FeatureApiError('plugin-host-unavailable')
    }
    if (!owner.descriptor.methods.following) {
      throw new FeatureApiError('not-available')
    }
    const res = await this.transport.callPlatform(owner.pluginId, owner.generation, platformId, 'following.readFollowing', req, signal)
    if (!res.ok) {
      const code = res.code as keyof typeof ERROR_TEXT
      if (Object.hasOwn(ERROR_TEXT, code)) throw new FeatureApiError(code)
      throw new FeatureApiError('following-unavailable')
    }
    return { handled: true, result: res.value as PluginPlatformFollowingReadResult }
  }

  async callDanmakuSend(
    platformId: string,
    op: 'danmakuSend.getState' | 'danmakuSend.send' | 'danmakuSend.getColors' | 'danmakuSend.setColor',
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ handled: false } | { handled: true; ok: true; value: unknown } | { handled: true; ok: false; code: string; message: string }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        return {
          handled: true,
          ok: false,
          code: prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable',
          message: prep.message,
        }
      }
    }
    if (signal?.aborted) {
      return { handled: true, ok: false, code: 'cancelled', message: '操作已取消' }
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        return { handled: true, ok: false, code: 'plugin-required', message: ERROR_TEXT['plugin-required'] }
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'danmaku-send')
    if (signal?.aborted) {
      return { handled: true, ok: false, code: 'cancelled', message: '操作已取消' }
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      return { handled: true, ok: false, code: 'plugin-host-unavailable', message: owner?.error ?? '平台插件当前未就绪' }
    }
    const supported = op === 'danmakuSend.getColors'
      ? owner.descriptor.methods.danmakuSendColors
      : op === 'danmakuSend.setColor'
        ? owner.descriptor.methods.danmakuSendSetColor
        : owner.descriptor.methods.danmakuSend
    if (!supported) {
      return { handled: true, ok: false, code: 'not-available', message: '该平台插件暂不支持此弹幕发送操作' }
    }
    const res = await this.transport.callPlatform(owner.pluginId, owner.generation, platformId, op, args, signal)
    if (!res.ok) {
      return { handled: true, ok: false, code: res.code, message: res.message }
    }
    return { handled: true, ok: true, value: res.value }
  }

  async handleRoomFeature(
    platformId: string,
    kind: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<{ handled: false } | { handled: true; value: unknown }> {
    if (this.catalogState !== 'ready') {
      const prep = await this.whenCatalogPrepared(signal)
      if (!prep.ok) {
        throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
      }
    }
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    const initialOwner = this.ownership.get(platformId)
    if (!initialOwner) {
      if (!this.builtinPlatformsEnabled) {
        throw new FeatureApiError('plugin-required')
      }
      return { handled: false }
    }
    const owner = await this.whenPlatformReady(platformId, signal)
    this.recordPluginCall(platformId, 'room-features')
    if (signal?.aborted) {
      throw new FeatureApiError('cancelled')
    }
    if (!owner || owner.state !== 'ready' || !owner.descriptor || !this.transport) {
      throw new FeatureApiError('plugin-host-unavailable')
    }
    if (!owner.descriptor.methods.roomFeatures) {
      throw new FeatureApiError('not-available')
    }
    const res = await this.transport.callPlatform(
      owner.pluginId,
      owner.generation,
      platformId,
      'roomFeatures.handle',
      { kind, args },
      signal,
    )
    if (!res.ok) {
      const code = res.code as keyof typeof ERROR_TEXT
      if (Object.hasOwn(ERROR_TEXT, code)) throw new FeatureApiError(code)
      throw new Error(res.message || '房间扩展操作失败')
    }
    return { handled: true, value: res.value }
  }

  activeDanmakuSessionCount(pluginId?: string): number {
    if (!pluginId) return this.danmakuSessions.size
    let count = 0
    for (const s of this.danmakuSessions.values()) {
      if (
        s.pluginId === pluginId
        || (s.pluginId === null && this.ownership.get(s.platformId)?.pluginId === pluginId)
      ) {
        count += 1
      }
    }
    return count
  }

  dispose(): void {
    if (this.catalogState === 'pending') {
      this.markCatalogFailed('平台宿主已关闭')
    }
    for (const session of [...this.danmakuSessions.values()]) {
      session.closed = true
      this.danmakuSessions.delete(session.sessionId)
    }
    for (const owner of [...this.ownership.values()]) {
      this.settleWaiters(owner)
    }
    this.ownership.clear()
    this.changeListeners.clear()
  }
}
