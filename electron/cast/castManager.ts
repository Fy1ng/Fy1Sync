import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { BufferRoleSnapshot } from '../bufferManager'
import {
  createOriginTracker,
  evaluateAnchorDrift,
  measureElapsedFromOrigin,
  observeOriginSnapshot,
  planCastAlignment,
  type CastAlignmentPlan,
  type CastOriginTracker,
  type CastRoleAnchor,
} from './castAnchor'
import { CastMuxer, type CastBufferSource, type CastRebuildReason } from './castMuxer'
import type { CastCompatibility } from './castProbe'
import { CastServer, type CastClientTelemetry, type CastServerEndpoints, type CastServerStats } from './castServer'
import {
  dlnaSetUriAndPlay,
  dlnaStop,
  fetchDlnaDevice,
  type DlnaDevice,
} from './dlnaClient'
import { listLanInterfaces, type LanInterface } from './networkInterfaces'
import { discoverSsdpRenderers } from './ssdp'

export type CastPhase = 'idle' | 'starting' | 'active' | 'rebuilding' | 'error'
export type CastStreamFormat = 'hls' | 'mpegts'

export interface CastAnchorsInput {
  official?: CastRoleAnchor
  commentary?: CastRoleAnchor
}

export interface CastStartInput {
  bindAddress?: string
  videoRole: 'official' | 'commentary'
  audioRole: 'official' | 'commentary'
  format?: CastStreamFormat
  deviceId?: string | null
  anchors?: CastAnchorsInput
}

export interface CastSyncStatus {
  /** Positive means PC playback is ahead of the cast client (PC can rewind by this amount to match). */
  pcAheadSeconds: number | null
  /** Seconds behind CastMuxer's published live tail that the cast client is playing. */
  castEdgeLagSeconds: number | null
  clientState: 'playing' | 'paused' | 'buffering' | null
  updatedAt: number | null
}

export interface CastState {
  phase: CastPhase
  interfaces: LanInterface[]
  selectedInterface: string | null
  scanning: boolean
  devices: DlnaDevice[]
  activeDevice: DlnaDevice | null
  videoRole: 'official' | 'commentary'
  audioRole: 'official' | 'commentary'
  format: CastStreamFormat
  endpoints: CastServerEndpoints | null
  compatibility: CastCompatibility | null
  stats: CastServerStats
  syncStatus: CastSyncStatus
  noClientWarning: boolean
  notice: string | null
  error: string | null
}

export interface CastManagerOptions {
  userDataDir: string
  bufferSource: CastBufferSource
  ffmpegPath: () => Promise<string>
  ffprobePath: () => Promise<string>
  listInterfaces?: () => LanInterface[]
  discoverSsdp?: typeof discoverSsdpRenderers
  fetchDevice?: typeof fetchDlnaDevice
  dlnaPlay?: typeof dlnaSetUriAndPlay
  dlnaStop?: typeof dlnaStop
  createMuxer?: (options: ConstructorParameters<typeof CastMuxer>[0]) => CastMuxer
  createServer?: (options: ConstructorParameters<typeof CastServer>[0]) => CastServer
  driftThresholdSeconds?: number
  driftDebounceMs?: number
  noClientWarningMs?: number
  firstSegmentTimeoutMs?: number
}

const EMPTY_STATS: CastServerStats = {
  activeClients: 0,
  connectedAddresses: [],
  totalRequests: 0,
  lastClientAddress: null,
  lastClientAt: null,
}

const EMPTY_SYNC: CastSyncStatus = {
  pcAheadSeconds: null,
  castEdgeLagSeconds: null,
  clientState: null,
  updatedAt: null,
}

const DEFAULT_DRIFT_THRESHOLD_S = 0.35
const DEFAULT_DRIFT_DEBOUNCE_MS = 1_200
const DEFAULT_NO_CLIENT_WARNING_MS = 10_000
const DEFAULT_FIRST_SEGMENT_TIMEOUT_MS = 12_000
const DEFAULT_ANCHOR_SEAL_WAIT_MS = 8_000
/** Exceeds LlhlsSegmenter's 18 s max open-GOP ceiling so staggered long-GOP drift checks never prematurely time out. */
const DEFAULT_DRIFT_SEAL_WAIT_MS = 22_000
const RETIRED_DIR_GRACE_MS = 12_000
const MAX_CONSECUTIVE_STARTUP_ABORTS = 3

class StartupRebuildAbortError extends Error {
  constructor(readonly reason: CastRebuildReason) {
    super(`muxer rebuild requested during startup (${reason})`)
  }
}

function rebuildLabelForReason(reason: CastRebuildReason): string {
  return reason === 'discontinuity'
    ? '检测到上游断流重连，等待稳定后重新对齐投屏…'
    : reason === 'generation-changed'
      ? '检测到清晰度或片源切换，等待新缓冲就绪后重新对齐…'
      : '投屏合流中断，正在重新对齐…'
}

function latestContinuousStart(snapshot: BufferRoleSnapshot): number {
  for (let index = snapshot.segments.length - 1; index > 0; index -= 1) {
    if (snapshot.segments[index]!.discontinuity) return index
  }
  return 0
}

function fallbackAnchorFromTail(snapshot: BufferRoleSnapshot, continuousStart: number): CastRoleAnchor {
  // Use up to four sealed segments from the current continuous run to prime the HLS playlist.
  const index = Math.max(continuousStart, snapshot.segments.length - 4)
  const seg = snapshot.segments[index]!
  return {
    generation: snapshot.generation,
    sequence: seg.sequence,
    inSegmentOffset: 0,
    cc: 0,
  }
}

function anchorPrecedesMuxerRun(
  snapshot: BufferRoleSnapshot | null,
  anchor: CastRoleAnchor,
  startSequence: number,
): boolean {
  return snapshot?.segments.some(segment => segment.discontinuity
    && segment.sequence > anchor.sequence && segment.sequence <= startSequence) ?? false
}

export class CastManager {
  private readonly castRootDir: string
  private readonly listeners = new Set<(state: CastState) => void>()
  private readonly driftThresholdSeconds: number
  private readonly driftDebounceMs: number
  private readonly noClientWarningMs: number
  private readonly firstSegmentTimeoutMs: number
  private server: CastServer | null = null
  private muxer: CastMuxer | null = null
  private readonly startingMuxers = new Map<CastMuxer, () => Promise<void>>()
  private activePlan: CastAlignmentPlan | null = null
  private muxerVideoOrigin: CastOriginTracker | null = null
  private muxerAudioOrigin: CastOriginTracker | null = null
  private unsubscribeBufferSnapshots?: () => void
  private nextMuxRunId = 0
  private nextMediaSequence = 0
  private nextDiscontinuitySequence = 0
  private readonly retiredMuxDirs = new Map<string, ReturnType<typeof setTimeout>>()
  private latestAnchors: CastAnchorsInput = {}
  private latestAnchorReceivedAt = 0
  private latestClientTelemetry: CastClientTelemetry | null = null
  private scanAbort: AbortController | null = null
  private driftTimer: ReturnType<typeof setTimeout> | undefined
  private noClientTimer: ReturnType<typeof setTimeout> | undefined
  private queuedRebuildTimer: ReturnType<typeof setTimeout> | undefined
  private readonly activeSealWaitCancels = new Set<() => void>()
  private pendingDriftCheck: { vAnchor: CastRoleAnchor; aAnchor: CastRoleAnchor; cancel: () => void } | null = null
  private rebuildInFlight = false
  private pendingRebuildNotice: string | null = null
  private consecutiveStartupAborts = 0
  private sessionSeq = 0
  private disposed = false
  private stateValue: CastState

  constructor(private readonly options: CastManagerOptions) {
    this.castRootDir = path.resolve(options.userDataDir, 'cast')
    this.driftThresholdSeconds = options.driftThresholdSeconds ?? DEFAULT_DRIFT_THRESHOLD_S
    this.driftDebounceMs = options.driftDebounceMs ?? DEFAULT_DRIFT_DEBOUNCE_MS
    this.noClientWarningMs = options.noClientWarningMs ?? DEFAULT_NO_CLIENT_WARNING_MS
    this.firstSegmentTimeoutMs = options.firstSegmentTimeoutMs ?? DEFAULT_FIRST_SEGMENT_TIMEOUT_MS

    const interfaces = this.readInterfaces()
    this.stateValue = {
      phase: 'idle',
      interfaces,
      selectedInterface: interfaces[0]?.address ?? null,
      scanning: false,
      devices: [],
      activeDevice: null,
      videoRole: 'official',
      audioRole: 'commentary',
      format: 'hls',
      endpoints: null,
      compatibility: null,
      stats: { ...EMPTY_STATS },
      syncStatus: { ...EMPTY_SYNC },
      noClientWarning: false,
      notice: null,
      error: null,
    }
  }

  state(): CastState {
    return structuredClone(this.stateValue)
  }

  subscribe(listener: (state: CastState) => void): () => void {
    this.listeners.add(listener)
    try { listener(this.state()) } catch { /* Isolate listeners. */ }
    return () => { this.listeners.delete(listener) }
  }

  private emit(patch: Partial<CastState>): void {
    this.stateValue = { ...this.stateValue, ...patch }
    const snapshot = this.state()
    for (const listener of this.listeners) {
      try { listener(snapshot) } catch { /* Isolate listeners. */ }
    }
  }

  private readInterfaces(): LanInterface[] {
    return (this.options.listInterfaces ?? listLanInterfaces)()
  }

  refreshInterfaces(): LanInterface[] {
    const interfaces = this.readInterfaces()
    const current = this.stateValue.selectedInterface
    const selected = interfaces.some(item => item.address === current)
      ? current
      : (interfaces[0]?.address ?? null)
    this.emit({ interfaces, selectedInterface: selected })
    return interfaces
  }

  async scanDevices(bindAddress?: string): Promise<CastState> {
    if (this.disposed) return this.state()
    const interfaces = this.readInterfaces()
    const targetInterface = bindAddress
      ? interfaces.find(item => item.address === bindAddress)
      : interfaces.find(item => item.address === this.stateValue.selectedInterface) ?? interfaces[0]
    if (!targetInterface) {
      this.emit({
        interfaces,
        selectedInterface: null,
        scanning: false,
        devices: [],
        error: '未找到可用的局域网 IPv4 网卡',
      })
      return this.state()
    }

    this.scanAbort?.abort()
    const abort = new AbortController()
    this.scanAbort = abort
    this.emit({
      interfaces,
      selectedInterface: targetInterface.address,
      scanning: true,
      error: this.stateValue.phase === 'error' ? this.stateValue.error : null,
    })

    try {
      const multiAddresses = !bindAddress
        ? interfaces.filter(item => !item.isVirtual).map(item => item.address)
        : []
      const hits = await (this.options.discoverSsdp ?? discoverSsdpRenderers)({
        bindAddress: targetInterface.address,
        ...(multiAddresses.length > 1 ? { bindAddresses: multiAddresses } : {}),
        timeoutMs: 2_800,
        signal: abort.signal,
      })
      if (abort.signal.aborted || this.disposed) return this.state()
      const fetchFn = this.options.fetchDevice ?? fetchDlnaDevice
      const settled = await Promise.allSettled(
        hits.map(hit => fetchFn(hit.location, { signal: abort.signal, timeoutMs: 2_500 })),
      )
      if (abort.signal.aborted || this.disposed) return this.state()
      const devicesMap = new Map<string, DlnaDevice>()
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          devicesMap.set(item.value.id, item.value)
        }
      }
      const devices = [...devicesMap.values()].sort((a, b) => a.friendlyName.localeCompare(b.friendlyName))
      this.emit({ scanning: false, devices })
    } catch (error) {
      if (!abort.signal.aborted && !this.disposed) {
        this.emit({
          scanning: false,
          error: error instanceof Error ? error.message : '局域网设备扫描失败',
        })
      }
    } finally {
      if (this.scanAbort === abort) this.scanAbort = null
    }
    return this.state()
  }

  async start(input: CastStartInput): Promise<CastState> {
    if (this.disposed) throw new Error('投屏服务已关闭')
    const seq = await this.stopInternal(false)
    if (seq !== this.sessionSeq || this.disposed) return this.state()

    const interfaces = this.readInterfaces()
    const iface = (input.bindAddress
      ? interfaces.find(item => item.address === input.bindAddress)
      : interfaces.find(item => item.address === this.stateValue.selectedInterface) ?? interfaces[0])
    if (!iface) {
      this.emit({
        phase: 'error',
        interfaces,
        selectedInterface: null,
        error: '未检测到可用的局域网私网 IPv4 网卡，请先连接 Wi-Fi 或有线局域网',
      })
      return this.state()
    }

    const format: CastStreamFormat = input.format === 'mpegts' ? 'mpegts' : 'hls'
    const targetDevice = input.deviceId
      ? this.stateValue.devices.find(device => device.id === input.deviceId) ?? null
      : null
    if (input.deviceId && !targetDevice) {
      this.emit({ phase: 'error', error: '所选 DLNA 设备已失效，请重新扫描后重试' })
      return this.state()
    }

    this.latestAnchors = input.anchors ? { ...input.anchors } : {}
    this.pendingRebuildNotice = null
    this.consecutiveStartupAborts = 0
    this.emit({
      phase: 'starting',
      interfaces,
      selectedInterface: iface.address,
      videoRole: input.videoRole,
      audioRole: input.audioRole,
      format,
      activeDevice: targetDevice,
      endpoints: null,
      compatibility: null,
      stats: { ...EMPTY_STATS },
      syncStatus: { ...EMPTY_SYNC },
      noClientWarning: false,
      notice: null,
      error: null,
    })

    try {
      this.unsubscribeBufferSnapshots?.()
      this.unsubscribeBufferSnapshots = this.options.bufferSource.subscribeSnapshots((role, snap) => {
        if (seq !== this.sessionSeq || this.disposed) return
        if (role === this.stateValue.videoRole && this.muxerVideoOrigin) {
          observeOriginSnapshot(this.muxerVideoOrigin, snap)
        }
        if (role === this.stateValue.audioRole && this.muxerAudioOrigin) {
          observeOriginSnapshot(this.muxerAudioOrigin, snap)
        }
      })

      const launch = () => this.launchMuxer(input.videoRole, input.audioRole, this.latestAnchors, seq, false, format)
      const {
        muxer,
        plan,
        videoOrigin,
        audioOrigin,
        compatibility,
        usedFallbackAnchor,
        startupRebuildReason,
      } = await launch().catch(async error => {
        if (!(error instanceof StartupRebuildAbortError) || seq !== this.sessionSeq || this.disposed) throw error
        this.emit({ notice: rebuildLabelForReason(error.reason) })
        try {
          return await launch()
        } catch (retryError) {
          throw new Error('投屏启动失败：请确认所选片源已稳定播放，再重试投屏。', { cause: retryError })
        }
      })
      if (seq !== this.sessionSeq || this.disposed) {
        await this.startingMuxers.get(muxer)?.()
        return this.state()
      }
      this.startingMuxers.delete(muxer)
      this.muxer = muxer
      this.activePlan = plan
      this.muxerVideoOrigin = videoOrigin
      this.muxerAudioOrigin = audioOrigin
      if (startupRebuildReason) {
        this.pendingRebuildNotice = rebuildLabelForReason(startupRebuildReason)
      }

      const server = (this.options.createServer ?? (opts => new CastServer(opts)))({
        bindAddress: iface.address,
        netmask: iface.netmask,
        getMuxer: () => this.muxer,
        getPhase: () => this.stateValue.phase,
        getFallbackDirectories: () => [...this.retiredMuxDirs.keys()],
        onStatsChange: stats => {
          if (seq !== this.sessionSeq || this.disposed) return
          if (stats.totalRequests > 0 && this.noClientTimer) {
            clearTimeout(this.noClientTimer)
            this.noClientTimer = undefined
          }
          this.emit({
            stats,
            noClientWarning: stats.totalRequests > 0 ? false : this.stateValue.noClientWarning,
          })
        },
        onClientTelemetry: telemetry => {
          if (seq !== this.sessionSeq || this.disposed) return
          this.latestClientTelemetry = telemetry
          this.refreshSyncStatus()
        },
      })
      this.server = server
      await server.start()
      if (seq !== this.sessionSeq || this.disposed) {
        await server.close()
        return this.state()
      }

      const outContainer = muxer.outputSnapshot()?.outputContainer ?? compatibility.recommendedOutput
      const endpoints = server.endpoints(outContainer === 'mpegts' && compatibility.supportsTsOutput)
      const effectiveFormat: CastStreamFormat = format === 'mpegts' && endpoints.tsUrl ? 'mpegts' : 'hls'
      const notice = usedFallbackAnchor
        ? '当前以最新缓冲启动；两路恢复 1.0x 播放后将按画面锚点自动校准'
        : format === 'mpegts' && !endpoints.tsUrl
          ? `当前视频编码 (${compatibility.videoCodec ?? '未知'}) 不支持 MPEG-TS，已自动切换为 fMP4 HLS`
          : null

      this.emit({
        phase: 'active',
        format: effectiveFormat,
        endpoints,
        compatibility,
        notice,
        error: null,
      })
      this.armNoClientTimer(seq)

      if (targetDevice) {
        await this.pushActiveToDevice(targetDevice, effectiveFormat, seq)
      }
      if (this.pendingRebuildNotice && seq === this.sessionSeq && !this.disposed) {
        const queued = this.pendingRebuildNotice
        this.pendingRebuildNotice = null
        void this.rebuildMuxer(queued)
      }
    } catch (error) {
      if (seq === this.sessionSeq && !this.disposed) {
        const stoppedSeq = await this.stopInternal(false)
        if (stoppedSeq !== this.sessionSeq || this.disposed) return this.state()
        this.emit({
          phase: 'error',
          notice: null,
          error: error instanceof Error ? error.message : '开启局域网投屏失败',
        })
      }
    }
    return this.state()
  }

  async pushToDevice(deviceId: string, format?: CastStreamFormat): Promise<CastState> {
    if (this.stateValue.phase !== 'active' || !this.stateValue.endpoints) {
      this.emit({ error: '请先开启局域网投屏流后再推送至设备' })
      return this.state()
    }
    const device = this.stateValue.devices.find(item => item.id === deviceId)
    if (!device) {
      this.emit({ error: '未找到目标 DLNA 设备，请重新扫描' })
      return this.state()
    }
    const desired: CastStreamFormat = format === 'mpegts' && this.stateValue.endpoints.tsUrl ? 'mpegts' : 'hls'
    const seq = this.sessionSeq
    try {
      await this.pushActiveToDevice(device, desired, seq)
    } catch (error) {
      if (seq === this.sessionSeq) {
        this.emit({ error: error instanceof Error ? error.message : '推送到 DLNA 设备失败' })
      }
    }
    return this.state()
  }

  reportAnchor(anchors: CastAnchorsInput): void {
    this.latestAnchors = { ...this.latestAnchors, ...anchors }
    this.latestAnchorReceivedAt = Date.now()
    if (this.disposed) return
    const { phase, videoRole, audioRole } = this.stateValue
    const vSnap = this.options.bufferSource.snapshot(videoRole)
    const aSnap = videoRole === audioRole ? vSnap : this.options.bufferSource.snapshot(audioRole)
    if (this.muxerVideoOrigin) observeOriginSnapshot(this.muxerVideoOrigin, vSnap)
    if (this.muxerAudioOrigin) observeOriginSnapshot(this.muxerAudioOrigin, aSnap)
    this.refreshSyncStatus()
    if (phase === 'rebuilding') {
      if (this.rebuildInFlight) {
        this.pendingRebuildNotice = '新锚点已就绪，正在重建对齐流…'
      } else {
        void this.rebuildMuxer('新锚点已就绪，正在重建对齐流…')
      }
      return
    }
    if (phase !== 'active' || !this.activePlan || videoRole === audioRole) return
    const vAnchor = this.latestAnchors[videoRole]
    const aAnchor = this.latestAnchors[audioRole]
    if (!vAnchor || !aAnchor) return
    const vUnsealed = this.isAnchorAwaitingSeal(vSnap, vAnchor)
    const aUnsealed = this.isAnchorAwaitingSeal(aSnap, aAnchor)
    if (vUnsealed || aUnsealed) {
      // In LL-HLS mode, two streams with staggered GOP phases may never have both anchors on sealed
      // segments simultaneously. Freeze one simultaneously sampled pair and evaluate it as soon as
      // both frozen sequences seal onto disk (without resetting on every new unsealed report).
      if (this.pendingDriftCheck) {
        const sameGen = this.pendingDriftCheck.vAnchor.generation === vAnchor.generation
          && this.pendingDriftCheck.aAnchor.generation === aAnchor.generation
        if (sameGen) return
        this.pendingDriftCheck.cancel()
      }
      this.scheduleFrozenDriftCheck(videoRole, audioRole, { ...vAnchor }, { ...aAnchor }, this.sessionSeq)
      return
    }
    this.pendingDriftCheck?.cancel()
    this.evaluateAndScheduleDrift(vSnap, aSnap, vAnchor, aAnchor)
  }

  private isAnchorAwaitingSeal(snap: BufferRoleSnapshot | null, anchor: CastRoleAnchor | undefined): boolean {
    return Boolean(
      snap
      && anchor
      && anchor.generation === snap.generation
      && anchor.sequence === snap.nextSequence
      && !snap.segments.some(seg => seg.sequence === anchor.sequence),
    )
  }

  private evaluateAndScheduleDrift(
    vSnap: BufferRoleSnapshot | null,
    aSnap: BufferRoleSnapshot | null,
    vAnchor: CastRoleAnchor,
    aAnchor: CastRoleAnchor,
  ): void {
    if (this.stateValue.phase !== 'active' || !this.activePlan || this.disposed) return
    const decision = evaluateAnchorDrift(
      this.activePlan,
      vSnap,
      aSnap,
      vAnchor,
      aAnchor,
      this.driftThresholdSeconds,
      { video: this.muxerVideoOrigin, audio: this.muxerAudioOrigin },
    )
    if (!decision.rebuild) return
    // Playback can still be behind a discontinuity that the new muxer already started past.
    if (decision.reason === 'discontinuity' && (
      anchorPrecedesMuxerRun(vSnap, vAnchor, this.activePlan.videoStartSequence)
      || anchorPrecedesMuxerRun(aSnap, aAnchor, this.activePlan.audioStartSequence)
    )) return

    if (this.driftTimer !== undefined) clearTimeout(this.driftTimer)
    this.driftTimer = setTimeout(() => {
      this.driftTimer = undefined
      if (this.stateValue.phase !== 'active' || this.disposed) return
      const label = decision.reason === 'anchor-drift'
        ? '偏移已变化，正在按新锚点重新同步投屏画面…'
        : '片源已切换或断流重连，正在重新对齐投屏画面…'
      void this.rebuildMuxer(label)
    }, this.driftDebounceMs)
  }

  private scheduleFrozenDriftCheck(
    videoRole: 'official' | 'commentary',
    audioRole: 'official' | 'commentary',
    frozenVAnchor: CastRoleAnchor,
    frozenAAnchor: CastRoleAnchor,
    seq: number,
  ): void {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const cancel = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe?.()
      this.activeSealWaitCancels.delete(cancel)
      if (this.pendingDriftCheck?.cancel === cancel) this.pendingDriftCheck = null
    }
    const timer = setTimeout(cancel, DEFAULT_DRIFT_SEAL_WAIT_MS)
    this.activeSealWaitCancels.add(cancel)
    this.pendingDriftCheck = { vAnchor: frozenVAnchor, aAnchor: frozenAAnchor, cancel }
    const check = () => {
      if (settled) return
      if (seq !== this.sessionSeq || this.disposed || this.stateValue.phase !== 'active' || !this.activePlan) {
        cancel()
        return
      }
      const vSnap = this.options.bufferSource.snapshot(videoRole)
      const aSnap = this.options.bufferSource.snapshot(audioRole)
      if (this.isAnchorAwaitingSeal(vSnap, frozenVAnchor) || this.isAnchorAwaitingSeal(aSnap, frozenAAnchor)) {
        return
      }
      cancel()
      this.evaluateAndScheduleDrift(vSnap, aSnap, frozenVAnchor, frozenAAnchor)
    }
    unsubscribe = this.options.bufferSource.subscribeSnapshots(() => { check() })
    check()
  }

  async stop(): Promise<CastState> {
    await this.stopInternal(true)
    return this.state()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.scanAbort?.abort()
    this.scanAbort = null
    await this.stopInternal(false)
    this.listeners.clear()
    await rm(this.castRootDir, { recursive: true, force: true }).catch(() => {})
  }

  private async pushActiveToDevice(device: DlnaDevice, format: CastStreamFormat, seq: number): Promise<void> {
    const endpoints = this.stateValue.endpoints
    if (!endpoints) throw new Error('投屏地址尚未就绪')
    const mediaUrl = format === 'mpegts' && endpoints.tsUrl ? endpoints.tsUrl : endpoints.hlsUrl
    const mimeType = format === 'mpegts' && endpoints.tsUrl ? 'video/mp2t' : 'application/vnd.apple.mpegurl'
    await (this.options.dlnaPlay ?? dlnaSetUriAndPlay)(device, {
      mediaUrl,
      title: 'Fy1Sync 局域网投屏',
      mimeType,
    })
    if (seq === this.sessionSeq && !this.disposed) {
      this.emit({
        activeDevice: device,
        format,
        notice: `已推送至 ${device.friendlyName}（${format === 'mpegts' ? 'MPEG-TS 兼容模式' : 'HLS 模式'}）`,
        error: null,
      })
    }
  }

  private async waitForFrozenAnchorsToSeal(
    videoRole: 'official' | 'commentary',
    audioRole: 'official' | 'commentary',
    vAnchor: CastRoleAnchor | undefined,
    aAnchor: CastRoleAnchor | undefined,
    seq: number,
  ): Promise<{ vSnap: BufferRoleSnapshot | null; aSnap: BufferRoleSnapshot | null }> {
    const readPair = () => {
      const vSnap = this.options.bufferSource.snapshot(videoRole)
      const aSnap = videoRole === audioRole ? vSnap : this.options.bufferSource.snapshot(audioRole)
      return { vSnap, aSnap }
    }
    const initial = readPair()
    if (!this.isAnchorAwaitingSeal(initial.vSnap, vAnchor) && !this.isAnchorAwaitingSeal(initial.aSnap, aAnchor)) {
      return initial
    }
    // Freeze the sampled anchor pair and wait up to DEFAULT_ANCHOR_SEAL_WAIT_MS for those exact
    // sequences to seal onto disk rather than chasing newer unsealed live anchors indefinitely.
    return await new Promise(resolve => {
      let settled = false
      let unsubscribe: (() => void) | undefined
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe?.()
        this.activeSealWaitCancels.delete(finish)
        resolve(readPair())
      }
      const check = () => {
        if (seq !== this.sessionSeq || this.disposed) { finish(); return }
        const pair = readPair()
        const vStillPending = this.isAnchorAwaitingSeal(pair.vSnap, vAnchor)
        const aStillPending = videoRole !== audioRole && this.isAnchorAwaitingSeal(pair.aSnap, aAnchor)
        if (!vStillPending && !aStillPending) finish()
      }
      const timer = setTimeout(finish, DEFAULT_ANCHOR_SEAL_WAIT_MS)
      this.activeSealWaitCancels.add(finish)
      unsubscribe = this.options.bufferSource.subscribeSnapshots(() => { check() })
      check()
    })
  }

  private async launchMuxer(
    videoRole: 'official' | 'commentary',
    audioRole: 'official' | 'commentary',
    anchors: CastAnchorsInput,
    seq: number,
    isRebuild = false,
    format: CastStreamFormat = this.stateValue.format,
  ): Promise<{
    muxer: CastMuxer
    plan: CastAlignmentPlan
    videoOrigin: CastOriginTracker
    audioOrigin: CastOriginTracker
    compatibility: CastCompatibility
    usedFallbackAnchor: boolean
    startupRebuildReason: CastRebuildReason | null
  }> {
    if (seq !== this.sessionSeq || this.disposed) throw new Error('cast muxer startup cancelled')
    const frozenVAnchor = anchors[videoRole] ? { ...anchors[videoRole]! } : undefined
    const frozenAAnchor = anchors[audioRole] ? { ...anchors[audioRole]! } : undefined
    const { vSnap, aSnap } = await this.waitForFrozenAnchorsToSeal(videoRole, audioRole, frozenVAnchor, frozenAAnchor, seq)
    if (seq !== this.sessionSeq || this.disposed) throw new Error('cast muxer startup cancelled')
    if (!vSnap || vSnap.segments.length === 0) {
      throw new Error(`画面来源（${videoRole === 'official' ? '官方' : '解说'}）尚未生成本地缓冲，请先载入并开始播放`)
    }
    if (!aSnap || aSnap.segments.length === 0) {
      throw new Error(`声音来源（${audioRole === 'official' ? '官方' : '解说'}）尚未生成本地缓冲，请先载入并开始播放`)
    }

    const videoContinuousStart = latestContinuousStart(vSnap)
    const audioContinuousStart = videoRole === audioRole ? videoContinuousStart : latestContinuousStart(aSnap)
    const vAnchor = frozenVAnchor
    const aAnchor = frozenAAnchor
    let usedFallbackAnchor = false
    let plan: CastAlignmentPlan
    if (videoRole === audioRole) {
      const anchor = vAnchor?.generation === vSnap.generation
        && vAnchor.sequence >= vSnap.segments[videoContinuousStart]!.sequence
        && vSnap.segments.some(seg => seg.sequence === vAnchor.sequence)
        ? vAnchor
        : fallbackAnchorFromTail(vSnap, videoContinuousStart)
      plan = {
        videoGeneration: vSnap.generation,
        audioGeneration: vSnap.generation,
        videoStartSequence: anchor.sequence,
        audioStartSequence: anchor.sequence,
        audioItsoffsetSeconds: 0,
        expectedDeltaSeconds: 0,
        strategyUsed: 'direct',
      }
    } else {
      let planned = vAnchor && aAnchor
        && vAnchor.sequence >= vSnap.segments[videoContinuousStart]!.sequence
        && aAnchor.sequence >= aSnap.segments[audioContinuousStart]!.sequence
        ? planCastAlignment(vSnap, aSnap, vAnchor, aAnchor)
        : { ok: false as const, reason: 'invalid-anchor' as const }
      if (!planned.ok) {
        const fbV = fallbackAnchorFromTail(vSnap, videoContinuousStart)
        const fbA = fallbackAnchorFromTail(aSnap, audioContinuousStart)
        planned = planCastAlignment(vSnap, aSnap, fbV, fbA)
        usedFallbackAnchor = true
      }
      if (!planned.ok) throw new Error('投屏对齐锚点不可用，请确认所选片源正在播放后重试。')
      plan = planned.plan
    }

    const videoOrigin = createOriginTracker(plan.videoGeneration, plan.videoStartSequence, vSnap)
    const audioOrigin = videoRole === audioRole
      ? videoOrigin
      : createOriginTracker(plan.audioGeneration, plan.audioStartSequence, aSnap)

    // Require at least 3 segments when enough buffered input is already sealed (matching
    // Apple HLS / RFC 8216 live startup recommendation) so Safari never starves on segment 1.
    const availableBacklog = Math.min(
      vSnap.segments.filter(seg => seg.sequence >= plan.videoStartSequence).length,
      aSnap.segments.filter(seg => seg.sequence >= plan.audioStartSequence).length,
    )
    const targetInitialSegments = availableBacklog >= 4 ? 3 : availableBacklog >= 2 ? 2 : 1

    let resolveInitialOutput: (() => void) | undefined
    let rejectInitialOutput: ((error: Error) => void) | undefined
    let initialSettled = false
    let startupRebuildReason: CastRebuildReason | null = null
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const initialOutput = new Promise<void>((resolve, reject) => {
      resolveInitialOutput = () => {
        if (initialSettled) return
        initialSettled = true
        resolve()
      }
      rejectInitialOutput = error => {
        if (initialSettled) return
        initialSettled = true
        reject(error)
      }
    })
    // Prevent unhandledRejection if onRebuildNeeded rejects before Promise.race attaches.
    initialOutput.catch(() => {})
    const runId = this.nextMuxRunId++
    const muxer = (this.options.createMuxer ?? (opts => new CastMuxer(opts)))({
      bufferSource: this.options.bufferSource,
      castRootDir: this.castRootDir,
      videoRole,
      audioRole,
      plan,
      ...(format === 'mpegts' ? { preferredOutputContainer: 'mpegts' as const } : {}),
      runId,
      initialMediaSequence: this.nextMediaSequence,
      initialDiscontinuitySequence: this.nextDiscontinuitySequence,
      startWithDiscontinuity: isRebuild,
      keepDirectoryOnStop: true,
      ffmpegPath: this.options.ffmpegPath,
      ffprobePath: this.options.ffprobePath,
      onOutput: snapshot => {
        if (seq !== this.sessionSeq || this.disposed || initialSettled) return
        if (snapshot.segments.length >= targetInitialSegments) {
          if (graceTimer) clearTimeout(graceTimer)
          resolveInitialOutput?.()
        } else if (snapshot.segments.length >= 1 && !graceTimer) {
          // Bound startup wait if upstream GOPs are slower than 2s.
          graceTimer = setTimeout(() => resolveInitialOutput?.(), 3_500)
        }
      },
      onRebuildNeeded: (reason: CastRebuildReason) => {
        if (seq !== this.sessionSeq || this.disposed) return
        if (this.muxer === muxer) {
          void this.handleMuxerRebuildSignal(reason)
          return
        }
        // Preserve rebuild signals that fire while launchMuxer is still awaiting initial output
        // (this.muxer === null) so they are never silently dropped.
        startupRebuildReason = reason
        if (!initialSettled) {
          if (graceTimer) clearTimeout(graceTimer)
          rejectInitialOutput?.(new StartupRebuildAbortError(reason))
        }
      },
    })

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let cleanup: Promise<void> | undefined
    const stopStartup = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
      rejectInitialOutput?.(new Error('cast muxer startup cancelled'))
      if (!cleanup) {
        cleanup = this.stopAndRemoveMuxer(muxer).finally(() => this.startingMuxers.delete(muxer))
      }
      return cleanup
    }
    this.startingMuxers.set(muxer, stopStartup)

    try {
      const compatibility = await muxer.start()
      if (startupRebuildReason) throw new StartupRebuildAbortError(startupRebuildReason)
      if (seq !== this.sessionSeq || this.disposed) throw new Error('cast muxer startup cancelled')
      if ((muxer.outputSnapshot()?.segments.length ?? 0) >= targetInitialSegments) {
        resolveInitialOutput?.()
      }
      timeoutTimer = setTimeout(() => {
        rejectInitialOutput?.(new Error('投屏合流首片生成超时，请检查两路片源是否正常播放'))
      }, this.firstSegmentTimeoutMs)
      await initialOutput
      return { muxer, plan, videoOrigin, audioOrigin, compatibility, usedFallbackAnchor, startupRebuildReason }
    } catch (error) {
      await stopStartup()
      throw error
    } finally {
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
    }
  }

  private async stopAndRemoveMuxer(muxer: CastMuxer): Promise<void> {
    await muxer.stop().catch(() => {})
    await rm(muxer.directory, { recursive: true, force: true }).catch(() => {})
  }

  private async handleMuxerRebuildSignal(reason: CastRebuildReason): Promise<void> {
    const label = rebuildLabelForReason(reason)
    if (this.stateValue.phase === 'starting') {
      this.pendingRebuildNotice = label
      return
    }
    if (this.stateValue.phase !== 'active' && this.stateValue.phase !== 'rebuilding') return
    this.emit({ phase: 'rebuilding', notice: label })
    await this.rebuildMuxer(label)
  }

  private cancelActiveSealWaits(): void {
    this.pendingDriftCheck?.cancel()
    this.pendingDriftCheck = null
    for (const cancel of [...this.activeSealWaitCancels]) cancel()
    this.activeSealWaitCancels.clear()
  }

  private async rebuildMuxer(notice: string): Promise<void> {
    if (this.disposed || !this.server) return
    if (this.rebuildInFlight) {
      this.pendingRebuildNotice = notice
      return
    }
    const seq = this.sessionSeq
    this.cancelActiveSealWaits()
    this.rebuildInFlight = true
    this.emit({ phase: 'rebuilding', notice })

    const oldMuxer = this.muxer
    const oldOut = oldMuxer?.outputSnapshot()
    if (oldOut) {
      this.nextMediaSequence = Math.max(this.nextMediaSequence, oldOut.nextSequence)
      this.nextDiscontinuitySequence = Math.max(
        this.nextDiscontinuitySequence,
        oldOut.removedDiscontinuities + oldOut.segments.filter(seg => seg.discontinuity).length,
      )
    }
    let delayQueuedRetryMs = 0
    try {
      if (oldMuxer) await oldMuxer.stop().catch(() => {})
      if (seq !== this.sessionSeq || this.disposed) return
      if (oldMuxer) this.retireMuxDirectory(oldMuxer.directory)
      this.muxer = null
      this.activePlan = null
      this.muxerVideoOrigin = null
      this.muxerAudioOrigin = null

      const { videoRole, audioRole, format, activeDevice } = this.stateValue
      const vSnap = this.options.bufferSource.snapshot(videoRole)
      const aSnap = this.options.bufferSource.snapshot(audioRole)
      if (!vSnap || vSnap.segments.length === 0 || !aSnap || aSnap.segments.length === 0) {
        // Stay in 'rebuilding'; next reportAnchor() or buffer update will retry once ready.
        return
      }
      const {
        muxer,
        plan,
        videoOrigin,
        audioOrigin,
        compatibility,
        startupRebuildReason,
      } = await this.launchMuxer(videoRole, audioRole, this.latestAnchors, seq, true, format)
      if (seq !== this.sessionSeq || this.disposed) {
        await this.startingMuxers.get(muxer)?.()
        return
      }
      this.startingMuxers.delete(muxer)
      this.muxer = muxer
      this.activePlan = plan
      this.muxerVideoOrigin = videoOrigin
      this.muxerAudioOrigin = audioOrigin
      this.consecutiveStartupAborts = 0
      if (startupRebuildReason) {
        this.pendingRebuildNotice = rebuildLabelForReason(startupRebuildReason)
      }
      const outContainer = muxer.outputSnapshot()?.outputContainer ?? compatibility.recommendedOutput
      const endpoints = this.server.endpoints(outContainer === 'mpegts' && compatibility.supportsTsOutput)
      const effectiveFormat: CastStreamFormat = format === 'mpegts' && endpoints.tsUrl ? 'mpegts' : 'hls'
      this.emit({
        phase: 'active',
        endpoints,
        compatibility,
        format: effectiveFormat,
        notice: '已按最新缓冲重新同步投屏流',
        error: null,
      })
      this.server.notifyReload()
      if (activeDevice) {
        // Re-notify DLNA renderer so players that stopped on discontinuity/rebuild resume cleanly.
        await this.pushActiveToDevice(activeDevice, effectiveFormat, seq).catch(() => {})
      }
    } catch (error) {
      if (seq === this.sessionSeq && !this.disposed) {
        if (error instanceof StartupRebuildAbortError) {
          const label = rebuildLabelForReason(error.reason)
          this.emit({ phase: 'rebuilding', notice: label })
          if (this.consecutiveStartupAborts < MAX_CONSECUTIVE_STARTUP_ABORTS) {
            this.consecutiveStartupAborts += 1
            this.pendingRebuildNotice = label
            delayQueuedRetryMs = 50
          }
        } else {
          this.emit({
            phase: 'rebuilding',
            notice: `等待源缓冲恢复后重试：${error instanceof Error ? error.message : '重建失败'}`,
          })
        }
      }
    } finally {
      if (seq === this.sessionSeq && !this.disposed) {
        this.rebuildInFlight = false
        const queued = this.pendingRebuildNotice
        this.pendingRebuildNotice = null
        if (queued && this.server) {
          const scheduleNext = () => {
            if (seq !== this.sessionSeq || this.disposed || !this.server) return
            const { videoRole, audioRole } = this.stateValue
            const vSnap = this.options.bufferSource.snapshot(videoRole)
            const aSnap = this.options.bufferSource.snapshot(audioRole)
            if (vSnap && vSnap.segments.length > 0 && aSnap && aSnap.segments.length > 0) {
              void this.rebuildMuxer(queued)
            }
          }
          if (delayQueuedRetryMs > 0) {
            if (this.queuedRebuildTimer !== undefined) clearTimeout(this.queuedRebuildTimer)
            this.queuedRebuildTimer = setTimeout(() => {
              this.queuedRebuildTimer = undefined
              scheduleNext()
            }, delayQueuedRetryMs)
          } else {
            scheduleNext()
          }
        }
      }
    }
  }

  private refreshSyncStatus(): void {
    const telemetry = this.latestClientTelemetry
    if (!telemetry || this.stateValue.phase !== 'active' || !this.activePlan || !this.muxer || !this.muxerVideoOrigin) {
      if (this.stateValue.syncStatus.updatedAt !== null) {
        this.emit({ syncStatus: { ...EMPTY_SYNC } })
      }
      return
    }
    const outSnap = this.muxer.outputSnapshot()
    const videoRole = this.stateValue.videoRole
    const vSnap = this.options.bufferSource.snapshot(videoRole)
    const vAnchor = this.latestAnchors[videoRole]
    let pcAheadSeconds: number | null = null

    if (outSnap && vSnap && vAnchor && vAnchor.generation === this.muxerVideoOrigin.generation) {
      const measured = measureElapsedFromOrigin(
        this.muxerVideoOrigin,
        vSnap,
        vAnchor.sequence,
        vAnchor.inSegmentOffset,
      )
      if (measured.ok) {
        let pcElapsed = measured.elapsed
        const now = Date.now()
        const pcElapsedSinceAnchor = this.latestAnchorReceivedAt > 0
          ? Math.min(2, Math.max(0, (now - this.latestAnchorReceivedAt) / 1_000))
          : 0
        let castPlayhead: number
        if (telemetry.mode === 'fmp4' && typeof telemetry.mediaTimeSeconds === 'number' && Number.isFinite(telemetry.mediaTimeSeconds)) {
          const baseSeconds = this.muxer.fmp4?.firstVideoSeconds ?? 0
          const elapsedSinceReport = telemetry.state === 'playing'
            ? Math.min(2, Math.max(0, (now - telemetry.receivedAt) / 1_000))
            : 0
          castPlayhead = (telemetry.mediaTimeSeconds - baseSeconds) + elapsedSinceReport
          pcElapsed += pcElapsedSinceAnchor
        } else {
          const castTail = telemetry.mode === 'fmp4' && this.muxer.fmp4?.latestVideoSeconds != null
            ? (this.muxer.fmp4.latestVideoSeconds - (this.muxer.fmp4.firstVideoSeconds ?? 0))
            : outSnap.totalEmittedDurationSeconds
          castPlayhead = castTail - telemetry.edgeLagSeconds
        }
        const diff = pcElapsed - castPlayhead
        if (Number.isFinite(diff) && Math.abs(diff) <= 120) {
          pcAheadSeconds = (Math.round(diff * 10) / 10) || 0
        }
      }
    }

    this.emit({
      syncStatus: {
        pcAheadSeconds,
        castEdgeLagSeconds: Math.round(telemetry.edgeLagSeconds * 10) / 10,
        clientState: telemetry.state,
        updatedAt: telemetry.receivedAt,
      },
    })
  }

  private armNoClientTimer(seq: number): void {
    if (this.noClientTimer !== undefined) clearTimeout(this.noClientTimer)
    this.noClientTimer = setTimeout(() => {
      this.noClientTimer = undefined
      if (seq !== this.sessionSeq || this.disposed) return
      if (this.stateValue.phase === 'active' && this.stateValue.stats.totalRequests === 0) {
        this.emit({ noClientWarning: true })
      }
    }, this.noClientWarningMs)
  }

  private retireMuxDirectory(directory: string): void {
    const existing = this.retiredMuxDirs.get(directory)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.retiredMuxDirs.delete(directory)
      void rm(directory, { recursive: true, force: true }).catch(() => {})
    }, RETIRED_DIR_GRACE_MS)
    timer.unref?.()
    this.retiredMuxDirs.set(directory, timer)
  }

  private async cleanupRetiredDirectories(): Promise<void> {
    const dirs = [...this.retiredMuxDirs.keys()]
    for (const timer of this.retiredMuxDirs.values()) clearTimeout(timer)
    this.retiredMuxDirs.clear()
    await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => {})))
  }

  private async stopInternal(emitIdle: boolean): Promise<number> {
    const seq = ++this.sessionSeq
    if (this.driftTimer !== undefined) { clearTimeout(this.driftTimer); this.driftTimer = undefined }
    if (this.noClientTimer !== undefined) { clearTimeout(this.noClientTimer); this.noClientTimer = undefined }
    if (this.queuedRebuildTimer !== undefined) { clearTimeout(this.queuedRebuildTimer); this.queuedRebuildTimer = undefined }
    this.cancelActiveSealWaits()
    this.unsubscribeBufferSnapshots?.()
    this.unsubscribeBufferSnapshots = undefined
    const device = this.stateValue.activeDevice
    const muxer = this.muxer
    const server = this.server
    this.muxer = null
    this.server = null
    this.activePlan = null
    this.muxerVideoOrigin = null
    this.muxerAudioOrigin = null
    this.latestClientTelemetry = null
    this.nextMuxRunId = 0
    this.nextMediaSequence = 0
    this.nextDiscontinuitySequence = 0
    this.rebuildInFlight = false
    this.pendingRebuildNotice = null
    this.consecutiveStartupAborts = 0

    await Promise.all([
      ...[...this.startingMuxers.values()].map(stop => stop()),
      muxer && this.stopAndRemoveMuxer(muxer),
      this.cleanupRetiredDirectories(),
      device && (this.options.dlnaStop ?? dlnaStop)(device, { timeoutMs: 1_500 }).catch(() => {}),
      server?.close().catch(() => {}),
    ])
    if (emitIdle && seq === this.sessionSeq && !this.disposed) {
      this.emit({
        phase: 'idle',
        activeDevice: null,
        endpoints: null,
        compatibility: null,
        stats: { ...EMPTY_STATS },
        syncStatus: { ...EMPTY_SYNC },
        noClientWarning: false,
        notice: null,
        error: null,
      })
    }
    return seq
  }
}
