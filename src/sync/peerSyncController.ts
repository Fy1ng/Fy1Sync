/**
 * Renderer-side peer synchronization room controller.
 *
 * Orchestrates:
 * - Main-process WS transport via allow-listed `apiClient.feature` & `subscribeFeatures`
 * - Renderer-closed NTP clock calibration (`RendererClockSync`)
 * - Room content clock mappings (`composePeerMappingFromPairs` / `composePeerMappingFromManualMark`)
 * - On-demand ~5fps 64x36 fingerprint exchange with automatic retry/rotation and low-frequency drift recheck
 * - Smart unified alignment (local-first, automatic shared-ceiling room alignment when reference or behind live edge),
 *   collective advance-to-live, anti-spoiler pause-wait, and manual tap-mark fallback.
 */

import type { Session, GroupShiftResult, PeerPlaybackReading } from '../app/session'
import { apiClient, type ApiResult } from '../app/apiClient'
import type { FeatureEvent } from '../../electron/featureContracts'
import type { PeerSyncConnectionState, PeerSyncFeatureEventData, PeerSyncTransportStatus } from '../../electron/peerSyncService'
import {
  normalizeRoomCode,
  sanitizeNickname,
  type ClientToServerMessage,
  type PeerAnchorPayload,
  type PeerMatchMethod,
  type PeerRoomMemberSnapshot,
  type ServerToClientMessage,
} from '../../sync-relay/protocol'
import { RendererClockSync, type ClockSyncState } from './clockSync'
import { decodePeerWindow, encodePeerWindow, type EncodedPeerWindow } from './peerFingerprintCodec'
import {
  composePeerMappingFromManualMark,
  composePeerMappingFromPairs,
  computeSmartRoomAlignTarget,
  contentDeltaToMediaDelta,
  createRootMapping,
  evaluateRoomSync,
  isContinuousPlaybackPosition,
  mediaTimeToContentTime,
  PEER_ALIGNED_THRESHOLD_SECONDS,
  PEER_ANCHOR_STALE_MS,
  PEER_DRIFT_RECHECK_THRESHOLD_SECONDS,
  planLocalAlignmentAction,
  type LocalPeerMapping,
  type RoomSyncSummary,
} from './peerSyncModel'

const NICKNAME_STORAGE_KEY = 'fy1sync.peerSync.nickname.v1'
const MATCH_METHOD_STORAGE_KEY = 'fy1sync.peerSync.matchMethod.v1'
const HEARTBEAT_INTERVAL_MS = 4_000
const FAST_HEARTBEAT_INTERVAL_MS = 1_000
const RECHECK_INTERVAL_MS = 180_000
const CLOCK_RECALIBRATE_INTERVAL_MS = 60_000
const MANUAL_MARK_WINDOW_MS = 15_000
const FINGERPRINT_CACHE_TTL_MS = 3_000
const DEFAULT_FINGERPRINT_WINDOW_SECONDS = 60
const MAX_FINGERPRINT_WINDOW_SECONDS = 60
const FINGERPRINT_RETRY_INTERVAL_MS = 12_000
const ROOM_COMMAND_MAX_AGE_MS = 15_000
const MAX_SEEN_COMMAND_IDS = 64
const TIMELINE_RECHECK_STATUS = '播源时间轴发生跳变，正在重新标定…'
const FINGERPRINT_WINDOW_WAIT_MS = 2_000
const FINGERPRINT_WINDOW_POLL_MS = 250

export interface PeerSyncApiTransport {
  connect(): Promise<ApiResult<PeerSyncTransportStatus>>
  send(message: ClientToServerMessage): Promise<ApiResult<{ sent: boolean; error?: string }>>
  disconnect(): Promise<ApiResult<{ disconnected: true }>>
  subscribe(listener: (event: FeatureEvent) => void): () => void
}

export interface PeerSyncControllerSnapshot {
  connectionState: PeerSyncConnectionState
  inRoom: boolean
  roomCode: string | null
  memberId: string | null
  hostId: string | null
  isHost: boolean
  nickname: string
  clock: ClockSyncState
  calibrated: boolean
  matching: boolean
  matchMethod: PeerMatchMethod
  relaySupportsAudio: boolean
  statusText: string | null
  error: string | null
  summary: RoomSyncSummary
  pendingWaitSeconds: number | null
  localHasSource: boolean
  dualStreamNotAlignedHint: boolean
  recentRemoteMarkAt: number | null
}

function defaultTransport(): PeerSyncApiTransport {
  return {
    connect: () => apiClient.feature('peerSyncConnect', undefined),
    send: message => apiClient.feature('peerSyncSend', message),
    disconnect: () => apiClient.feature('peerSyncDisconnect', undefined),
    subscribe: listener => apiClient.subscribeFeatures(listener),
  }
}

export function loadSavedNickname(): string {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(NICKNAME_STORAGE_KEY) : null
    const clean = sanitizeNickname(raw)
    if (clean) return clean
  } catch { /* ignore storage errors */ }
  const suffix = Math.floor(10 + Math.random() * 89)
  return `观赛者-${suffix}`
}

export function saveNickname(name: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(NICKNAME_STORAGE_KEY, name)
  } catch { /* ignore */ }
}

export function loadPeerMatchMethod(): PeerMatchMethod {
  try { return localStorage.getItem(MATCH_METHOD_STORAGE_KEY) === 'audio' ? 'audio' : 'frame-hash' }
  catch { return 'frame-hash' }
}

interface PendingMark {
  memberId: string
  mediaTimelineEpoch: string
  mediaTime: number
  srvWallMs: number
  receivedPerfMs: number
}

interface PendingFingerprintRequest {
  method: PeerMatchMethod
  requestId: string
  roomCode: string
  memberId: string
  targetMemberId: string
  localEpoch: string
  targetEpoch: string
  skippedAudioMembers: readonly string[]
  timer: ReturnType<typeof setTimeout> | null
}

export class PeerSyncController {
  private readonly session: Session
  private readonly transport: PeerSyncApiTransport
  private readonly perfNow: () => number
  private readonly clock = new RendererClockSync()
  private readonly listeners = new Set<(snapshot: PeerSyncControllerSnapshot) => void>()

  private connectionState: PeerSyncConnectionState = 'disconnected'
  private roomCode: string | null = null
  private memberId: string | null = null
  private reconnectToken: string | null = null
  private hostId: string | null = null
  private nickname = loadSavedNickname()
  private matchMethod: PeerMatchMethod = loadPeerMatchMethod()
  private relaySupportsAudio = false
  private fingerprintRevision = 0
  private members: PeerRoomMemberSnapshot[] = []
  private mapping: LocalPeerMapping | null = null
  private statusText: string | null = null
  private error: string | null = null
  private pendingWaitSeconds: number | null = null

  private pingSeq = 0
  private readonly pendingPings = new Map<number, number>()
  private pendingFingerprintRequest: PendingFingerprintRequest | null = null
  private lastLocalMark: PendingMark | null = null
  private lastRemoteMark: PendingMark | null = null
  private lastSeenEpoch: string | null = null
  private lastPlayback: { reading: PeerPlaybackReading; perfMs: number } | null = null
  private timelineRecheckPending = false
  private lastPublishedPlaying: boolean | null = null
  private lastPublishedRate: number | null = null
  private lastPublishedMedia: { mediaTime: number; perfMs: number } | null = null
  private postShiftAnchorTimer: ReturnType<typeof setTimeout> | null = null
  private lastSessionUiKey = ''
  private encodedWindowCache: { epoch: string; maxSeconds: number; createdAtPerfMs: number; encoded: EncodedPeerWindow } | null = null
  private pendingAudioExport: { epoch: string; seconds: number; result: Promise<string | null> } | null = null
  private lastFingerprintAttemptAt = -Infinity
  private readonly failedFingerprintTargets = new Map<string, number>()
  private readonly seenCommandIds = new Set<string>()
  private pendingNonHostAlignCommand = false

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private recheckTimer: ReturnType<typeof setInterval> | null = null
  private clockTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private releaseTransport: (() => void) | null = null
  private releaseSession: (() => void) | null = null
  private transportActive = false
  private leavingRoom = false
  private clockBurstInFlight = false
  private pendingAnchorPublish = false
  private welcomeServerOffsetMs: number | null = null
  private disposed = false
  private snapshotValue: PeerSyncControllerSnapshot

  constructor(
    session: Session,
    options: { transport?: PeerSyncApiTransport; perfNow?: () => number } = {},
  ) {
    this.session = session
    this.transport = options.transport ?? defaultTransport()
    this.perfNow = options.perfNow ?? (() => performance.now())
    this.releaseTransport = this.transport.subscribe(event => {
      if (event.topic !== 'peer-sync' || !event.data || typeof event.data !== 'object') return
      this.handleFeatureEvent(event.data as PeerSyncFeatureEventData)
    })
    this.releaseSession = this.session.subscribe(() => {
      this.onSessionUpdate()
    })
    this.snapshotValue = this.buildSnapshot()
  }

  get snapshot(): PeerSyncControllerSnapshot {
    return this.snapshotValue
  }

  subscribe(listener: (snapshot: PeerSyncControllerSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setNickname(raw: string): void {
    const clean = sanitizeNickname(raw)
    if (!clean) return
    this.nickname = clean
    saveNickname(clean)
    this.notify()
  }

  async createRoom(rawNickname?: string): Promise<boolean> {
    if (this.disposed) return false
    const nick = sanitizeNickname(rawNickname ?? this.nickname)
    if (!nick) {
      this.error = '请先输入有效昵称'
      this.notify()
      return false
    }
    this.nickname = nick
    saveNickname(nick)
    this.error = null
    this.statusText = '正在连接同步服务…'
    this.notify()

    const connected = await this.ensureConnected()
    if (!connected) return false
    const sent = await this.send({ type: 'create_room', nickname: nick })
    if (!sent) return false
    return true
  }

  async joinRoom(rawCode: string, rawNickname?: string): Promise<boolean> {
    if (this.disposed) return false
    const code = normalizeRoomCode(rawCode)
    if (!code) {
      this.error = '请输入 6 位数字房间码'
      this.notify()
      return false
    }
    const nick = sanitizeNickname(rawNickname ?? this.nickname)
    if (!nick) {
      this.error = '请先输入有效昵称'
      this.notify()
      return false
    }
    this.nickname = nick
    saveNickname(nick)
    this.error = null
    this.statusText = '正在加入房间…'
    this.notify()

    const connected = await this.ensureConnected()
    if (!connected) return false
    const sent = await this.send({
      type: 'join_room',
      roomCode: code,
      nickname: nick,
      ...(this.roomCode === code && this.reconnectToken ? { reconnectToken: this.reconnectToken } : {}),
    })
    if (!sent) return false
    return true
  }

  async leaveRoom(): Promise<void> {
    this.leavingRoom = true
    try {
      const wasInRoom = Boolean(this.roomCode && this.connectionState === 'connected')
      if (wasInRoom) {
        await this.send({ type: 'leave_room' })
      }
      this.resetLocalRoomState()
      this.statusText = null
      this.error = null
      this.transportActive = false
      await this.transport.disconnect()
      this.connectionState = 'disconnected'
      this.notify()
    } finally {
      this.leavingRoom = false
    }
  }

  async setHost(targetMemberId: string): Promise<void> {
    if (!this.roomCode || !this.isHost) return
    await this.send({ type: 'set_host', memberId: targetMemberId })
  }

  /**
   * Smart unified alignment ("立即对齐"):
   * - Evaluates using live local playback state (never a stale cached summary).
   * - Non-reference members align locally when possible without disturbing peers.
   * - Reference members (e.g. host) or non-reference members behind live edge (`cannot-advance`)
   *   automatically align all active playing calibrated members to the freshest shared reachable time.
   */
  async alignToReference(): Promise<void> {
    if (!this.roomCode || !this.memberId || !this.hostId) return
    const { roomCode, memberId } = this
    this.error = null
    this.pendingNonHostAlignCommand = false
    const reading = this.session.peerPlaybackReading()
    if (!reading || !this.mapping || reading.mediaTimelineEpoch !== this.mapping.mediaTimelineEpoch) {
      this.statusText = '尚未完成同步标定，请稍候或使用「打标对齐」'
      this.notify()
      return
    }
    if (!reading.playing) {
      this.statusText = '请先恢复播放后再对齐'
      this.notify()
      return
    }
    const expectedEpoch = reading.mediaTimelineEpoch

    const nowSrv = this.nowServerMs()
    const liveSelfAnchor: PeerAnchorPayload = {
      mediaTimelineEpoch: reading.mediaTimelineEpoch,
      mediaTime: reading.mediaTime,
      srvWallMs: nowSrv,
      rate: reading.rate,
      playing: reading.playing,
      backMarginSec: reading.backMarginSec,
      forwardMarginSec: reading.forwardMarginSec,
      calibrated: true,
      referenceRole: reading.role,
      mapping: {
        originM: this.mapping.originM,
        originC: this.mapping.originC,
        slope: this.mapping.slope,
        mappingRevision: this.mapping.mappingRevision,
      },
    }
    const membersForEval = this.members.map(m =>
      m.memberId === this.memberId ? { ...m, anchor: liveSelfAnchor } : m,
    )
    const liveSummary = evaluateRoomSync(membersForEval, this.hostId, this.memberId, nowSrv)
    const selfContentTime = mediaTimeToContentTime(reading.mediaTime, this.mapping)

    if (liveSummary.playingReferenceMemberId
      && liveSummary.playingReferenceMemberId !== this.memberId
      && liveSummary.playingReferenceContentTime !== null) {
      const contentDelta = liveSummary.playingReferenceContentTime - selfContentTime
      const mediaDelta = contentDeltaToMediaDelta(contentDelta, this.mapping)
      const localPlan = planLocalAlignmentAction(mediaDelta, {
        backMarginSec: reading.backMarginSec,
        forwardMarginSec: reading.forwardMarginSec,
      })
      if (localPlan.kind !== 'cannot-advance') {
        await this.executeContentShift(contentDelta)
        return
      }
    }

    const smart = computeSmartRoomAlignTarget(liveSummary)
    if (smart.kind === 'no-peers') {
      this.statusText = '暂无其他正在播放的已标定成员可对齐'
      this.notify()
      return
    }
    if (smart.kind === 'already-aligned') {
      this.statusText = `全员已对齐（误差 ≤ ${PEER_ALIGNED_THRESHOLD_SECONDS} 秒）`
      this.notify()
      return
    }

    let targetContentTime = smart.targetContentTime
    const selfCheckDeltaM = contentDeltaToMediaDelta(targetContentTime - selfContentTime, this.mapping)
    const selfCheckPlan = planLocalAlignmentAction(selfCheckDeltaM, {
      backMarginSec: reading.backMarginSec,
      forwardMarginSec: reading.forwardMarginSec,
    })
    if (selfCheckPlan.kind === 'cannot-advance') {
      targetContentTime = selfContentTime
    }

    if (!this.isHost) {
      await this.publishAnchorNow()
      const liveReading = this.session.peerPlaybackReading()
      if (this.disposed || this.leavingRoom || this.connectionState !== 'connected'
        || this.roomCode !== roomCode || this.memberId !== memberId
        || !liveReading?.playing || liveReading.mediaTimelineEpoch !== expectedEpoch) {
        return
      }
      this.pendingNonHostAlignCommand = true
    }
    this.statusText = '正在同步房间进度…'
    this.notify()
    const sent = await this.send({
      type: 'room_command',
      commandId: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      kind: 'align-to-content',
      targetContentTime,
    })
    if (!sent) {
      this.pendingNonHostAlignCommand = false
    }
  }

  /** Host action: collectively advance all calibrated active members to a shared safe content time. */
  async advanceAllToLatest(): Promise<void> {
    if (!this.roomCode || !this.isHost) return
    this.error = null
    const summary = this.snapshotValue.summary
    const refTime = summary.playingReferenceContentTime ?? summary.referenceContentTime
    if (!summary.canAdvanceAll || summary.commonForwardMarginSec < 1.5
      || refTime === null || summary.commonMaxContentTime === null) {
      this.statusText = '当前已接近全员流畅最新位置（已保留防卡顿缓冲）'
      this.notify()
      return
    }
    const safeDelta = Math.max(0.5, Math.floor((summary.commonForwardMarginSec - 0.3) * 10) / 10)
    // Broadcast an absolute room content target capped by every active member's reachable ceiling.
    const targetContentTime = Math.min(
      summary.commonMaxContentTime - 0.3,
      refTime + safeDelta,
    )
    await this.send({
      type: 'room_command',
      commandId: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      kind: 'align-to-content',
      targetContentTime,
    })
  }

  /** Execute a confirmed anti-spoiler pause-wait for the pending shortfall. */
  async confirmPauseWait(): Promise<void> {
    const seconds = this.pendingWaitSeconds
    if (!seconds || seconds <= 0) return
    this.pendingWaitSeconds = null
    this.statusText = `正在防剧透暂停等待 ${seconds.toFixed(1)} 秒…`
    this.notify()
    const completed = await this.session.beginPeerSyncWait(seconds)
    this.statusText = completed ? '等待缓冲完成，已恢复播放' : '已取消暂停等待'
    await this.publishAnchorNow()
    this.notify()
  }

  cancelWait(): void {
    this.pendingWaitSeconds = null
    this.session.cancelPeerSyncWait(true)
    this.statusText = '已取消等待'
    this.notify()
  }

  /** Manual tap-mark fallback: both users tap on the same visible match event. */
  async sendManualMark(): Promise<void> {
    if (!this.roomCode || !this.memberId) return
    const reading = this.session.peerPlaybackReading()
    if (!reading) {
      this.error = '请先载入直播画面后再打标'
      this.notify()
      return
    }
    const srvWallMs = this.nowServerMs()
    const markId = `mark-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    this.lastLocalMark = {
      memberId: this.memberId,
      mediaTimelineEpoch: reading.mediaTimelineEpoch,
      mediaTime: reading.mediaTime,
      srvWallMs,
      receivedPerfMs: this.perfNow(),
    }
    this.error = null
    this.tryPairManualMarks()
    await this.send({
      type: 'manual_mark',
      markId,
      mediaTimelineEpoch: reading.mediaTimelineEpoch,
      mediaTime: reading.mediaTime,
      srvWallMs,
    })
    if (!this.mapping) {
      this.statusText = '已打标，等待队友在 15 秒内点击「打标」完成配对'
    }
    this.notify()
  }

  /** Relative manual fine-tuning (e.g. -0.5s / +0.5s) against room clock. */
  async nudgeRelative(deltaSeconds: number): Promise<void> {
    if (!this.roomCode) return
    this.error = null
    const result = await this.session.shiftPlaybackGroup(deltaSeconds, { silentAtEdge: true })
    if (result.ok) {
      if (this.mapping && Math.abs(result.actualDelta) >= 0.05) {
        // User shifted their local playhead deliberately; mapping stays on same media timeline,
        // so publishing the new mediaTime immediately reflects the new relative position.
        await this.publishAnchorNow()
      }
      this.statusText = `已微调 ${result.actualDelta > 0 ? '+' : ''}${result.actualDelta.toFixed(1)} 秒`
    } else {
      // Never mutate originC when a seek fails or clamps at a buffer edge; keep mapping honest.
      if (this.mapping && Math.abs(result.actualDelta) >= 0.05) {
        await this.publishAnchorNow()
        this.statusText = `已微调 ${result.actualDelta > 0 ? '+' : ''}${result.actualDelta.toFixed(1)} 秒（受缓冲边界限制）`
      } else if (result.reason === 'edge-clamped') {
        this.statusText = deltaSeconds > 0 ? '已到直播前沿，无法继续前进' : '已到可回看起点，无法继续后退'
      } else if (result.reason === 'not-ready') {
        this.statusText = '画面尚未就绪，暂无法微调'
      } else {
        this.statusText = '微调跳转未生效，请稍后重试'
      }
    }
    this.notify()
  }

  setMatchMethod(method: PeerMatchMethod): void {
    if (this.matchMethod === method) return
    this.matchMethod = method
    try { localStorage.setItem(MATCH_METHOD_STORAGE_KEY, method) } catch { /* storage unavailable */ }
    this.invalidateFingerprintExports()
    this.clearFingerprintRequest()
    this.failedFingerprintTargets.clear()
    this.lastFingerprintAttemptAt = -Infinity
    if (this.roomCode) {
      if (!this.isHost && this.mapping?.source === 'fingerprint') {
        this.mapping = null
      }
      this.statusText = null
      this.session.setPeerAudioActive(method === 'audio' && this.relaySupportsAudio)
      void this.publishAnchorNow()
      if (this.mapping?.source !== 'root') void this.requestPeerFingerprint()
    }
    this.notify()
  }
  dispose(): void {
    if (this.disposed) return
    const shouldDisconnect = this.transportActive || this.connectionState !== 'disconnected' || this.roomCode !== null
    this.disposed = true
    this.transportActive = false
    this.clockBurstInFlight = false
    this.resetLocalRoomState()
    this.releaseTransport?.()
    this.releaseSession?.()
    this.listeners.clear()
    if (shouldDisconnect) {
      void Promise.resolve(this.transport.disconnect()).catch(() => {})
    }
  }

  private resetLocalRoomState(): void {
    this.invalidateFingerprintExports()
    this.clearReconnect()
    this.stopLoops()
    this.clearPendingRequests()
    this.roomCode = null
    this.memberId = null
    this.session.setPeerSyncActive(false)
    this.session.setPeerAudioActive(false)
    this.session.cancelPeerSyncWait(false)
    this.reconnectToken = null
    this.hostId = null
    this.members = []
    this.mapping = null
    this.lastSeenEpoch = null
    this.lastPlayback = null
    this.lastPublishedPlaying = null
    this.lastPublishedRate = null
    this.lastPublishedMedia = null
    this.timelineRecheckPending = false
    this.lastFingerprintAttemptAt = -Infinity
    this.failedFingerprintTargets.clear()
    this.seenCommandIds.clear()
    this.pendingNonHostAlignCommand = false
    this.pendingWaitSeconds = null
    this.lastLocalMark = null
    this.lastRemoteMark = null
    this.pendingAnchorPublish = false
  }

  private invalidateFingerprintExports(): void {
    this.fingerprintRevision++
    this.pendingAudioExport = null
    this.encodedWindowCache = null
  }

  private get isHost(): boolean {
    return Boolean(this.memberId && this.hostId && this.memberId === this.hostId)
  }

  private nowServerMs(): number {
    if (this.clock.state().calibrated) return this.clock.toServerMs(this.perfNow())
    if (this.welcomeServerOffsetMs !== null) return this.perfNow() + this.welcomeServerOffsetMs
    return Date.now()
  }

  private async ensureConnected(): Promise<boolean> {
    if (this.connectionState === 'connected') return true
    this.transportActive = true
    const result = await this.transport.connect()
    if (this.disposed) return false
    if (!result.ok) {
      this.connectionState = 'error'
      this.error = result.message || '无法连接好友同步服务'
      this.notify()
      return false
    }
    this.connectionState = result.value.state
    this.relaySupportsAudio = result.value.audioFingerprint === true
    this.error = result.value.error
    if (result.value.state === 'connected') {
      if (!this.clockBurstInFlight && !this.clock.state().calibrated) {
        void this.runClockCalibrationBurst()
      }
      this.notify()
      return true
    }
    this.notify()
    return false
  }

  private async send(message: ClientToServerMessage): Promise<boolean> {
    const res = await this.transport.send(message)
    if (!res.ok) {
      this.error = res.message
      this.notify()
      return false
    }
    if (!res.value.sent) {
      this.error = res.value.error ?? '消息发送失败'
      this.notify()
      return false
    }
    return true
  }

  private async runClockCalibrationBurst(): Promise<void> {
    if (this.clockBurstInFlight) return
    this.clockBurstInFlight = true
    try {
      for (let i = 0; i < 5; i++) {
        if (this.disposed || this.connectionState !== 'connected') return
        const seq = ++this.pingSeq
        this.pendingPings.set(seq, this.perfNow())
        await this.transport.send({ type: 'clock_ping', seq })
        if (i < 4) await new Promise(resolve => setTimeout(resolve, 80))
      }
    } finally {
      this.clockBurstInFlight = false
    }
  }

  private handleFeatureEvent(event: PeerSyncFeatureEventData): void {
    if (this.disposed) return
    if (event.kind === 'status') {
      const prev = this.connectionState
      this.connectionState = event.status.state
      this.relaySupportsAudio = event.status.state === 'connected' && event.status.audioFingerprint === true
      if (prev === 'connected' && event.status.state !== 'connected') this.invalidateFingerprintExports()
      this.error = event.status.error
      if (event.status.state === 'incompatible') {
        // Stop reconnecting on protocol version mismatch.
        this.clearReconnect()
        this.stopLoops()
        this.clockBurstInFlight = false
        this.clearPendingRequests()
      } else if ((event.status.state === 'error' || event.status.state === 'disconnected')
        && this.roomCode && !this.leavingRoom && prev === 'connected') {
        this.clockBurstInFlight = false
        this.clearPendingRequests()
        this.scheduleReconnect()
      }
      this.notify()
      return
    }
    this.handleServerMessage(event.message)
  }

  private handleServerMessage(msg: ServerToClientMessage): void {
    switch (msg.type) {
      case 'welcome':
        this.relaySupportsAudio = msg.audioFingerprint === true
        this.welcomeServerOffsetMs = msg.serverNowMs - this.perfNow()
        if (!this.clockBurstInFlight) {
          void this.runClockCalibrationBurst()
        }
        return
      case 'clock_pong': {
        const t0 = this.pendingPings.get(msg.seq)
        if (t0 !== undefined) {
          this.pendingPings.delete(msg.seq)
          const wasCalibrated = this.clock.state().calibrated
          this.clock.record(t0, this.perfNow(), msg.serverNowMs)
          if ((!wasCalibrated || this.pendingAnchorPublish) && this.clock.state().calibrated && this.roomCode) {
            this.pendingAnchorPublish = false
            void this.publishAnchorNow()
          }
          this.notify()
        }
        return
      }
      case 'room_joined': {
        if (this.roomCode && (this.roomCode !== msg.roomCode || this.memberId !== msg.memberId)) {
          this.resetLocalRoomState()
        }
        this.roomCode = msg.roomCode
        this.memberId = msg.memberId
        this.reconnectToken = msg.reconnectToken
        this.hostId = msg.hostId
        this.members = msg.members
        this.error = null
        this.statusText = '已加入房间'
        this.session.setPeerSyncActive(true)
        this.session.setPeerAudioActive(this.matchMethod === 'audio' && this.relaySupportsAudio)
        const reading = this.session.peerPlaybackReading()
        if (reading && !this.lastPlayback) {
          this.lastPlayback = { reading, perfMs: this.perfNow() }
          this.lastSeenEpoch = reading.mediaTimelineEpoch
        }
        this.ensureRootMappingIfHost()
        this.startLoops()
        void this.publishAnchorNow()
        if (!this.mapping) {
          void this.requestPeerFingerprint()
        }
        this.notify()
        return
      }
      case 'room_state': {
        if (msg.roomCode !== this.roomCode) return
        this.hostId = msg.hostId
        this.members = msg.members
        if (this.failedFingerprintTargets.size > 0) {
          const activeIds = new Set(msg.members.map(m => m.memberId))
          for (const id of this.failedFingerprintTargets.keys()) {
            if (!activeIds.has(id)) this.failedFingerprintTargets.delete(id)
          }
        }
        this.invalidateStaleFingerprintRequest()
        this.ensureRootMappingIfHost()
        if (this.timelineRecheckPending || (!this.mapping && this.hasCalibratedRemotePeer())) {
          void this.requestPeerFingerprint()
        }
        this.notify()
        return
      }
      case 'anchor_patch': {
        if (msg.roomCode !== this.roomCode) return
        const idx = this.members.findIndex(m => m.memberId === msg.memberId)
        if (idx === -1) return
        const updated = [...this.members]
        updated[idx] = { ...updated[idx]!, anchor: msg.anchor }
        this.members = updated
        this.invalidateStaleFingerprintRequest()
        if (this.timelineRecheckPending || (!this.mapping && this.hasCalibratedRemotePeer())) {
          void this.requestPeerFingerprint()
        }
        this.notify()
        return
      }
      case 'fingerprint_request': {
        void this.respondWithFingerprints(msg)
        return
      }
      case 'fingerprint_response': {
        void this.handleFingerprintResponse(msg)
        return
      }
      case 'room_command': {
        void this.handleRoomCommand(msg)
        return
      }
      case 'manual_mark': {
        if (msg.fromMemberId === this.memberId) return
        this.lastRemoteMark = {
          memberId: msg.fromMemberId,
          mediaTimelineEpoch: msg.mediaTimelineEpoch,
          mediaTime: msg.mediaTime,
          srvWallMs: msg.srvWallMs,
          receivedPerfMs: this.perfNow(),
        }
        this.tryPairManualMarks()
        this.notify()
        return
      }
      case 'error': {
        if (msg.code === 'protocol-unsupported') {
          this.connectionState = 'incompatible'
          this.clearReconnect()
          this.stopLoops()
        } else if ((msg.code === 'room-not-found' || msg.code === 'not-in-room') && this.roomCode) {
          // The relay can expire a room while this transport remains connected.
          this.resetLocalRoomState()
          this.error = '房间不存在或已过期，已退出当前房间，请重新创建或加入'
          this.statusText = null
          this.notify()
          return
        }
        if (msg.code === 'not-host' && this.pendingNonHostAlignCommand) {
          this.pendingNonHostAlignCommand = false
          this.error = null
          this.statusText = '当前中转暂不支持成员发起全员对齐，请让房主点击「立即对齐」'
          this.notify()
          return
        }
        if (msg.code === 'rate-limited' || msg.code === 'target-unavailable' || msg.code === 'invalid-message') {
          this.pendingNonHostAlignCommand = false
        }
        if (msg.code === 'not-in-room' && !this.roomCode) return
        this.error = msg.message
        this.notify()
        return
      }
    }
  }

  private onSessionUpdate(): void {
    if (!this.roomCode) return
    const reading = this.session.peerPlaybackReading()
    const epoch = reading?.mediaTimelineEpoch ?? null
    const previous = this.lastPlayback
    const now = this.perfNow()
    const sourceChangedWithoutReading = !reading && previous
      && this.session.sourceRevision(previous.reading.role) !== previous.reading.sourceGeneration
    let shouldPublish = false
    if (epoch !== this.lastSeenEpoch || (sourceChangedWithoutReading && this.mapping)) {
      this.lastSeenEpoch = epoch
      this.invalidateStaleFingerprintRequest()
      this.lastLocalMark = null
      this.lastRemoteMark = null
      this.invalidateFingerprintExports()
      shouldPublish = true
      if (this.mapping && this.mapping.mediaTimelineEpoch !== epoch && (reading || sourceChangedWithoutReading)) {
        const sameSource = reading && previous && reading.role === previous.reading.role
          && reading.sourceGeneration === previous.reading.sourceGeneration
        const continuous = sameSource && (
          (reading.attachmentGeneration === previous.reading.attachmentGeneration
            && reading.seekRevision !== previous.reading.seekRevision)
          || isContinuousPlaybackPosition(previous.reading.mediaTime, reading.mediaTime, now - previous.perfMs, previous.reading.rate)
        )
        this.lastFingerprintAttemptAt = -Infinity
        this.failedFingerprintTargets.clear()
        this.timelineRecheckPending = true
        if (continuous) {
          this.mapping = { ...this.mapping, mediaTimelineEpoch: reading.mediaTimelineEpoch }
        } else {
          this.mapping = null
          this.pendingWaitSeconds = null
          this.statusText = sameSource ? TIMELINE_RECHECK_STATUS : '画面流已切换，正在重新标定…'
        }
      }
      if (reading) this.ensureRootMappingIfHost()
    } else if (reading) {
      if (this.lastPublishedPlaying !== null && this.lastPublishedPlaying !== reading.playing) {
        shouldPublish = true
      } else if (this.lastPublishedRate !== null && Math.abs(this.lastPublishedRate - reading.rate) > 0.005) {
        shouldPublish = true
      } else if (this.lastPublishedMedia) {
        const elapsedSec = Math.max(0, (this.perfNow() - this.lastPublishedMedia.perfMs) / 1000)
        const expectedRate = this.lastPublishedRate ?? reading.rate
        const expected = this.lastPublishedPlaying
          ? this.lastPublishedMedia.mediaTime + elapsedSec * expectedRate
          : this.lastPublishedMedia.mediaTime
        if (Math.abs(reading.mediaTime - expected) > 0.6) shouldPublish = true
      }
    }
    if (reading) this.lastPlayback = { reading, perfMs: now }
    if (shouldPublish) void this.publishAnchorNow()
    if (reading?.playing && (this.timelineRecheckPending || (shouldPublish && !this.mapping))) {
      void this.requestPeerFingerprint()
    }
    const media = this.session.snapshot.media
    const dualLoaded = media.official.status === 'ready' && media.commentary.status === 'ready'
    const uiKey = `${epoch ?? ''}|${dualLoaded && !this.session.isPairAligned() ? 1 : 0}|${this.session.snapshot.peerWait ? 1 : 0}`
    if (shouldPublish || uiKey !== this.lastSessionUiKey) {
      this.lastSessionUiKey = uiKey
      this.notify()
    }
  }

  private ensureRootMappingIfHost(): void {
    if (this.mapping || !this.isHost) return
    // Only establish a new root clock if no other online member already holds a room mapping.
    if (this.hasCalibratedRemotePeer()) return
    const reading = this.session.peerPlaybackReading()
    if (!reading) return
    this.mapping = createRootMapping(reading.mediaTimelineEpoch, this.nowServerMs())
    this.lastSeenEpoch = reading.mediaTimelineEpoch
    this.statusText = '已作为房间基准就绪'
  }

  private hasCalibratedRemotePeer(): boolean {
    return this.members.some(m =>
      m.memberId !== this.memberId && m.connected && Boolean(m.anchor?.calibrated && m.anchor.mapping),
    )
  }

  private pickCalibrationTarget(skipped: readonly string[]): PeerRoomMemberSnapshot | null {
    const candidates = this.members.filter(m =>
      m.memberId !== this.memberId && !skipped.includes(m.memberId) && m.connected && m.anchor?.calibrated && m.anchor.mapping
      && (m.anchor.audioFingerprint === true) === (this.matchMethod === 'audio'),
    )
    if (candidates.length === 0) return null
    const nowSrv = this.nowServerMs()
    const rank = (member: PeerRoomMemberSnapshot): [number, number, number, number] => {
      const anchor = member.anchor!
      const ageMs = nowSrv - anchor.srvWallMs
      const fresh = Number.isFinite(ageMs) && ageMs >= -2_000 && ageMs <= PEER_ANCHOR_STALE_MS
      const failedAt = this.failedFingerprintTargets.get(member.memberId) ?? -Infinity
      return [
        failedAt === -Infinity ? 0 : 1,
        fresh && anchor.playing ? 0 : 1,
        fresh ? 0 : 1,
        member.memberId === this.hostId ? 0 : 1,
      ]
    }
    candidates.sort((a, b) => {
      const ra = rank(a)
      const rb = rank(b)
      if (ra[0] !== rb[0]) return ra[0] - rb[0]
      if (ra[0] === 1) {
        const fa = this.failedFingerprintTargets.get(a.memberId) ?? -Infinity
        const fb = this.failedFingerprintTargets.get(b.memberId) ?? -Infinity
        if (fa !== fb) return fa - fb
      }
      if (ra[1] !== rb[1]) return ra[1] - rb[1]
      if (ra[2] !== rb[2]) return ra[2] - rb[2]
      return ra[3] - rb[3]
    })
    return candidates[0] ?? null
  }

  private async requestPeerFingerprint(skippedAudioMembers: readonly string[] = []): Promise<void> {
    const { roomCode, memberId } = this
    if (!roomCode || !memberId || this.leavingRoom || this.pendingFingerprintRequest
      || this.connectionState !== 'connected') return
    const method = this.matchMethod
    if (method === 'audio' && (!this.relaySupportsAudio || this.session.peerAudioUnavailable()
      || this.mapping?.source === 'root')) return
    const reading = this.session.peerPlaybackReading()
    if (!reading || !reading.playing) return
    const target = this.pickCalibrationTarget(skippedAudioMembers)
    if (!target?.anchor) {
      if (method === 'audio' && !this.mapping && !skippedAudioMembers.length && this.hasCalibratedRemotePeer()) {
        this.statusText = '等待选择音频匹配的房主或已标定队友…'
        this.notify()
      }
      return
    }
    const now = this.perfNow()
    if (!skippedAudioMembers.length && now - this.lastFingerprintAttemptAt < FINGERPRINT_RETRY_INTERVAL_MS) return
    this.lastFingerprintAttemptAt = now

    const requestId = `fp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const pending: PendingFingerprintRequest = {
      method,
      requestId,
      roomCode,
      memberId,
      targetMemberId: target.memberId,
      localEpoch: reading.mediaTimelineEpoch,
      targetEpoch: target.anchor.mediaTimelineEpoch,
      skippedAudioMembers,
      timer: setTimeout(() => {
        if (this.pendingFingerprintRequest !== pending) return
        this.failedFingerprintTargets.set(pending.targetMemberId, this.perfNow())
        this.timelineRecheckPending = false
        this.clearFingerprintRequest()
        this.reportFingerprintFailure()
        this.notify()
      }, 10_000),
    }
    this.pendingFingerprintRequest = pending
    this.notify()
    if (!this.getFingerprintContext(pending)) return

    const result = await this.transport.send({
      type: 'request_fingerprint',
      requestId,
      targetMemberId: target.memberId,
      ...(method === 'audio' ? { method } : {}),
      maxSeconds: DEFAULT_FINGERPRINT_WINDOW_SECONDS,
    })
    if (!this.getFingerprintContext(pending) || pending.timer === null) return
    if (!result.ok || !result.value.sent) {
      this.failedFingerprintTargets.set(pending.targetMemberId, this.perfNow())
      this.timelineRecheckPending = false
      this.clearFingerprintRequest()
      this.reportFingerprintFailure()
      this.error = result.ok ? result.value.error ?? '消息发送失败' : result.message
      this.notify()
    }
  }

  private async respondWithFingerprints(
    msg: Extract<ServerToClientMessage, { type: 'fingerprint_request' }>,
  ): Promise<void> {
    const { roomCode, memberId } = this
    if (!roomCode || !memberId || (msg.roomCode !== undefined && msg.roomCode !== roomCode)) return
    const { requestId, fromMemberId, maxSeconds } = msg
    const requester = this.members.find(member => member.memberId === fromMemberId && member.connected)
    if (!requester) return
    const response = { type: 'fingerprint_response', requestId, toMemberId: fromMemberId } as const
    if ((msg.method ?? 'frame-hash') !== this.matchMethod
      || (msg.method === 'audio' && (!this.relaySupportsAudio || (requester.anchor && !requester.anchor.audioFingerprint)))) {
      await this.transport.send({ ...response, ok: false, reason: 'method-unavailable' })
      return
    }
    const revision = this.fingerprintRevision
    const requesterEpoch = requester.anchor?.mediaTimelineEpoch
    const epoch = this.session.peerPlaybackReading()?.mediaTimelineEpoch
    const isCurrent = () => {
      const peer = this.members.find(member => member.memberId === fromMemberId && member.connected)
      return this.fingerprintRevision === revision && !this.leavingRoom && this.connectionState === 'connected'
        && this.roomCode === roomCode && this.memberId === memberId
        && this.session.peerPlaybackReading()?.mediaTimelineEpoch === epoch
        && Boolean(peer && (requesterEpoch === undefined || peer.anchor?.mediaTimelineEpoch === requesterEpoch))
        && (msg.method !== 'audio' || !peer?.anchor || peer.anchor.audioFingerprint === true)
    }
    if (!isCurrent()) return
    if (!epoch) {
      await this.transport.send({ ...response, ok: false, reason: 'no-source' })
      return
    }
    const clampedSeconds = Math.max(5, Math.min(MAX_FINGERPRINT_WINDOW_SECONDS, maxSeconds))
    if (msg.method === 'audio') {
      try {
        const payloadBase64 = this.session.peerAudioUnavailable() ? null : await this.exportAudioWindow(epoch, clampedSeconds, isCurrent)
        if (isCurrent()) await this.transport.send(payloadBase64
          ? { ...response, ok: true, mediaTimelineEpoch: epoch, encoding: 'audio-spectral-v1', payloadBase64 }
          : { ...response, ok: false, reason: this.session.peerAudioUnavailable() ? 'unsupported-audio' : 'short-window' })
      } catch {
        if (isCurrent()) await this.transport.send({ ...response, ok: false, reason: 'encode-failed' })
      }
      return
    }
    const nowPerf = this.perfNow()
    let cached = this.encodedWindowCache
    if (!cached || cached.epoch !== epoch || cached.maxSeconds !== clampedSeconds
      || nowPerf - cached.createdAtPerfMs > FINGERPRINT_CACHE_TTL_MS) {
      try {
        const deadline = performance.now() + FINGERPRINT_WINDOW_WAIT_MS
        let frames = await this.session.exportPeerFingerprints(clampedSeconds, FINGERPRINT_WINDOW_WAIT_MS)
        while (frames.length < 8 && isCurrent() && this.session.isPeerFingerprintCaptureActive()) {
          const remaining = deadline - performance.now()
          if (remaining <= 0) break
          await new Promise(resolve => setTimeout(resolve, Math.min(remaining, FINGERPRINT_WINDOW_POLL_MS)))
          if (!isCurrent() || !this.session.isPeerFingerprintCaptureActive()) break
          const exportBudget = deadline - performance.now()
          if (exportBudget <= 0) break
          frames = await this.session.exportPeerFingerprints(clampedSeconds, exportBudget)
        }
        if (!isCurrent()) return
        if (frames.length < 8) {
          await this.transport.send({ ...response, ok: false, reason: 'short-window' })
          return
        }
        const encoded = await encodePeerWindow(frames)
        if (!isCurrent()) return
        cached = { epoch, maxSeconds: clampedSeconds, createdAtPerfMs: this.perfNow(), encoded }
        this.encodedWindowCache = cached
      } catch {
        if (isCurrent()) await this.transport.send({ ...response, ok: false, reason: 'encode-failed' })
        return
      }
    }
    await this.transport.send({
      ...response,
      ok: true,
      mediaTimelineEpoch: epoch,
      encoding: cached.encoded.encoding,
      payloadBase64: cached.encoded.payloadBase64,
      frameCount: cached.encoded.frameCount,
    })
  }

  private async exportAudioWindow(epoch: string, seconds: number, isCurrent: () => boolean): Promise<string | null> {
    while (this.pendingAudioExport) {
      const pending = this.pendingAudioExport
      if (pending.epoch === epoch && pending.seconds === seconds) return pending.result
      await pending.result.catch(() => null)
      if (!isCurrent()) return null
    }
    const result = this.session.exportPeerAudioFingerprint(seconds).finally(() => {
      if (this.pendingAudioExport?.result === result) this.pendingAudioExport = null
    })
    this.pendingAudioExport = { epoch, seconds, result }
    return result
  }

  private getFingerprintContext(pending: PendingFingerprintRequest) {
    if (this.pendingFingerprintRequest !== pending || this.leavingRoom || this.connectionState !== 'connected'
      || this.roomCode !== pending.roomCode || this.memberId !== pending.memberId) return null
    const reading = this.session.peerPlaybackReading()
    if (!reading || reading.mediaTimelineEpoch !== pending.localEpoch) return null
    const peer = this.members.find(m => m.memberId === pending.targetMemberId)
    if (pending.method !== this.matchMethod || !peer?.connected || !peer.anchor?.calibrated || !peer.anchor.mapping
      || (peer.anchor.audioFingerprint === true) !== (pending.method === 'audio')
      || peer.anchor.mediaTimelineEpoch !== pending.targetEpoch) return null
    return { reading, peerMapping: peer.anchor.mapping }
  }

  private invalidateStaleFingerprintRequest(): void {
    const pending = this.pendingFingerprintRequest
    if (pending && !this.getFingerprintContext(pending)) this.clearFingerprintRequest()
  }

  private clearFingerprintRequest(): void {
    const pending = this.pendingFingerprintRequest
    if (!pending) return
    if (pending.timer !== null) clearTimeout(pending.timer)
    this.pendingFingerprintRequest = null
  }

  private reportFingerprintFailure(audioMessage?: string): void {
    if (audioMessage && this.matchMethod === 'audio' && !this.mapping) {
      this.statusText = audioMessage
      return
    }
    if (!this.mapping && this.statusText === TIMELINE_RECHECK_STATUS) {
      this.statusText = '播源时间轴发生跳变，正在自动重试标定，也可使用「打标对齐」'
    }
  }

  private async handleFingerprintResponse(
    msg: Extract<ServerToClientMessage, { type: 'fingerprint_response' }>,
  ): Promise<void> {
    const pending = this.pendingFingerprintRequest
    if (!pending || pending.timer === null || pending.requestId !== msg.requestId
      || pending.targetMemberId !== msg.fromMemberId
      || (msg.roomCode !== undefined && msg.roomCode !== pending.roomCode)
      || (msg.ok && msg.mediaTimelineEpoch !== pending.targetEpoch)) return
    if (!this.getFingerprintContext(pending)) {
      this.clearFingerprintRequest()
      this.notify()
      return
    }
    clearTimeout(pending.timer)
    pending.timer = null

    const audio = pending.method === 'audio'
    const medium = audio ? '音频' : '画面'
    const content = audio ? '声音' : '画面'
    try {
      if (!msg.ok || !msg.encoding || !msg.payloadBase64) {
        this.failedFingerprintTargets.set(pending.targetMemberId, this.perfNow())
        if (audio && msg.reason === 'unsupported-audio') {
          const skipped = [...pending.skippedAudioMembers, pending.targetMemberId]
          if (this.pickCalibrationTarget(skipped)) {
            this.clearFingerprintRequest()
            void this.requestPeerFingerprint(skipped)
            return
          }
          this.statusText = '队友的参考流没有可用于好友匹配的带时间戳音轨，可切换至画面匹配。'
          return
        }
        this.reportFingerprintFailure(msg.reason === 'short-window'
          ? `对方${medium}缓冲尚短，请多播几秒后重试或使用「打标对齐」`
          : `对方暂无法提供${medium}指纹，可使用「打标对齐」`)
        return
      }
      if ((msg.encoding === 'audio-spectral-v1') !== audio) {
        this.failedFingerprintTargets.set(pending.targetMemberId, this.perfNow())
        this.reportFingerprintFailure('队友返回了另一种指纹，请确认双方的匹配方式')
        return
      }
      let pairs: { a: number; b: number }[] | null = null
      if (audio) {
        pairs = await this.session.matchPeerAudioFingerprint(msg.payloadBase64)
      } else {
        const remoteFrames = await decodePeerWindow(msg.encoding, msg.payloadBase64)
        if (!this.getFingerprintContext(pending)) return
        const matched = await this.session.matchPeerFingerprints(remoteFrames)
        if (matched?.match.status === 'ok') pairs = matched.match.pairs ?? null
      }
      const context = this.getFingerprintContext(pending)
      if (!context) return
      const { reading, peerMapping } = context
      if (!pairs || pairs.length < 8) {
        this.failedFingerprintTargets.set(pending.targetMemberId, this.perfNow())
        this.reportFingerprintFailure(`暂未找到共同${content}，请多播一会儿重试或点击「打标对齐」`)
        return
      }

      const nextRev = (this.mapping?.mappingRevision ?? 0) + 1
      const candidate = composePeerMappingFromPairs(
        pairs,
        pending.localEpoch,
        peerMapping,
        this.nowServerMs(),
        nextRev,
      )
      this.failedFingerprintTargets.clear()

      if (this.mapping && this.mapping.mediaTimelineEpoch === pending.localEpoch) {
        // Low-frequency drift recheck: only update if drift exceeds 0.4s.
        const oldC = mediaTimeToContentTime(reading.mediaTime, this.mapping)
        const newC = mediaTimeToContentTime(reading.mediaTime, candidate)
        if (Math.abs(newC - oldC) >= PEER_DRIFT_RECHECK_THRESHOLD_SECONDS) {
          if (audio && this.mapping.source === 'root') {
            this.statusText = `队友的音频标定与本机相差 ${Math.abs(newC - oldC).toFixed(1)} 秒，本机保持房间基准`
            return
          }
          this.mapping = candidate
          this.statusText = `检测到播源漂移约 ${Math.abs(newC - oldC).toFixed(1)} 秒，已更新差值`
          await this.publishAnchorNow()
        }
      } else {
        this.mapping = candidate
        this.statusText = `已通过共同${content}完成同步标定`
        await this.publishAnchorNow()
      }
    } catch {
      if (this.getFingerprintContext(pending)) {
        this.failedFingerprintTargets.set(pending.targetMemberId, this.perfNow())
        this.reportFingerprintFailure(`${medium}指纹解析失败，请重试或使用「打标对齐」`)
      }
    } finally {
      if (this.pendingFingerprintRequest === pending) {
        this.timelineRecheckPending = false
        this.clearFingerprintRequest()
        this.notify()
      }
    }
  }

  private tryPairManualMarks(): void {
    const local = this.lastLocalMark
    const remote = this.lastRemoteMark
    if (!local || !remote) return
    if (Math.abs(local.receivedPerfMs - remote.receivedPerfMs) > MANUAL_MARK_WINDOW_MS) return
    // Host owns the room's authoritative baseline once established; non-host marks must never overwrite it.
    if (this.isHost && this.mapping) {
      this.lastRemoteMark = null
      this.statusText = '已向队友发送基准打标'
      return
    }
    const peer = this.members.find(m => m.memberId === remote.memberId)
    const peerMapping = peer?.anchor?.mapping
    if (!peerMapping) return
    const nextRev = (this.mapping?.mappingRevision ?? 0) + 1
    this.mapping = composePeerMappingFromManualMark(
      local.mediaTime,
      remote.mediaTime,
      local.mediaTimelineEpoch,
      peerMapping,
      this.nowServerMs(),
      nextRev,
    )
    this.lastLocalMark = null
    this.lastRemoteMark = null
    this.statusText = '已通过打标完成同步标定'
    void this.publishAnchorNow()
  }

  private async handleRoomCommand(msg: Extract<ServerToClientMessage, { type: 'room_command' }>): Promise<void> {
    if (this.seenCommandIds.has(msg.commandId)) return
    this.seenCommandIds.add(msg.commandId)
    while (this.seenCommandIds.size > MAX_SEEN_COMMAND_IDS) {
      const oldest = this.seenCommandIds.values().next().value
      if (oldest === undefined) break
      this.seenCommandIds.delete(oldest)
    }
    const fromSelf = msg.fromMemberId === this.memberId
    if (fromSelf) {
      this.pendingNonHostAlignCommand = false
    }
    if (this.clock.state().calibrated && Math.abs(this.nowServerMs() - msg.issuedAtMs) > ROOM_COMMAND_MAX_AGE_MS) {
      return
    }
    if (!this.mapping) return
    const reading = this.session.peerPlaybackReading()
    // Paused members do not participate in playing-room shared targets; skip them cleanly.
    if (!reading || !reading.playing || reading.mediaTimelineEpoch !== this.mapping.mediaTimelineEpoch) return

    if (msg.kind === 'align-to-content' && msg.targetContentTime !== undefined) {
      const currentC = mediaTimeToContentTime(reading.mediaTime, this.mapping)
      const contentDelta = msg.targetContentTime - currentC
      await this.executeContentShift(contentDelta, { fromSelfCommand: fromSelf })
    } else if (msg.kind === 'advance-all' && msg.deltaSeconds !== undefined) {
      await this.executeContentShift(msg.deltaSeconds, { fromSelfCommand: fromSelf })
    }
  }

  private async executeContentShift(
    contentDelta: number,
    options: { fromSelfCommand?: boolean } = {},
  ): Promise<GroupShiftResult | null> {
    const reading = this.session.peerPlaybackReading()
    if (!reading || !this.mapping) return null
    const mediaDelta = contentDeltaToMediaDelta(contentDelta, this.mapping)
    const plan = planLocalAlignmentAction(mediaDelta, {
      backMarginSec: reading.backMarginSec,
      forwardMarginSec: reading.forwardMarginSec,
    })
    this.pendingWaitSeconds = null

    if (plan.kind === 'already-aligned') {
      this.statusText = options.fromSelfCommand
        ? '本机已对齐，已通知房间成员同步'
        : `已对齐（误差 ≤ ${PEER_ALIGNED_THRESHOLD_SECONDS} 秒）`
      this.notify()
      return null
    }
    if (plan.kind === 'cannot-advance') {
      this.statusText = '本机已贴近直播前沿，请稍后再次点击「立即对齐」'
      this.notify()
      return null
    }
    if (plan.kind === 'shift') {
      const res = await this.session.shiftPlaybackGroup(plan.deltaSeconds, { silentAtEdge: true })
      await this.publishAnchorNow()
      this.schedulePostShiftAnchorConfirm()
      this.statusText = res.ok
        ? `已${plan.deltaSeconds < 0 ? '后退' : '前进'} ${Math.abs(res.actualDelta).toFixed(1)} 秒`
        : '缓冲边界限制，未完全对齐'
      this.notify()
      return res
    }
    if (plan.kind === 'shift-and-wait') {
      const res = await this.session.shiftPlaybackGroup(plan.seekDeltaSeconds, { silentAtEdge: true })
      const remaining = Math.max(0.5, Math.abs(plan.totalDeltaSeconds) - Math.abs(res.actualDelta))
      this.pendingWaitSeconds = Math.min(45, remaining)
      this.statusText = `已先回退 ${Math.abs(res.actualDelta).toFixed(1)} 秒，还需暂停等待 ${this.pendingWaitSeconds.toFixed(1)} 秒（不剧透弹幕）`
      await this.publishAnchorNow()
      this.notify()
      return res
    }
    if (plan.kind === 'wait-only') {
      this.pendingWaitSeconds = plan.waitSeconds
      this.statusText = `缓冲刚起步，可暂停等待 ${plan.waitSeconds.toFixed(1)} 秒以对齐（不剧透弹幕）`
      this.notify()
      return null
    }
    // wait-too-long
    this.statusText = `相差超过可等待上限（还差 ${plan.remainingSeconds.toFixed(1)} 秒），请先确认是否滞后过多或先追新`
    this.notify()
    return null
  }

  async publishAnchorNow(): Promise<void> {
    if (!this.roomCode || this.connectionState !== 'connected') return
    if (!this.clock.state().calibrated) {
      // Wait for the first NTP clock_pong so skewed local Date.now() never pollutes room anchors.
      this.pendingAnchorPublish = true
      return
    }
    this.pendingAnchorPublish = false
    const reading = this.session.peerPlaybackReading()
    if (!reading) return
    this.lastPublishedPlaying = reading.playing
    this.lastPublishedRate = reading.rate
    this.lastPublishedMedia = { mediaTime: reading.mediaTime, perfMs: this.perfNow() }
    const calibrated = Boolean(this.mapping && this.mapping.mediaTimelineEpoch === reading.mediaTimelineEpoch)
    const anchor: PeerAnchorPayload = {
      mediaTimelineEpoch: reading.mediaTimelineEpoch,
      mediaTime: reading.mediaTime,
      srvWallMs: this.nowServerMs(),
      rate: reading.rate,
      playing: reading.playing,
      backMarginSec: reading.backMarginSec,
      forwardMarginSec: reading.forwardMarginSec,
      calibrated,
      referenceRole: reading.role,
      ...(this.matchMethod === 'audio' && this.relaySupportsAudio ? { audioFingerprint: true } : {}),
      ...(calibrated && this.mapping ? {
        mapping: {
          originM: this.mapping.originM,
          originC: this.mapping.originC,
          slope: this.mapping.slope,
          mappingRevision: this.mapping.mappingRevision,
        },
      } : {}),
    }
    // Update self member anchor locally so the server never needs to echo anchor_patch back to sender.
    if (this.memberId) {
      const idx = this.members.findIndex(m => m.memberId === this.memberId)
      if (idx !== -1) {
        const next = [...this.members]
        next[idx] = { ...next[idx]!, anchor }
        this.members = next
      }
    }
    await this.transport.send({ type: 'anchor_update', anchor })
    this.notify()
  }

  private startLoops(): void {
    this.stopLoops()
    this.heartbeatTimer = setInterval(() => {
      const reading = this.session.peerPlaybackReading()
      const transient = Boolean(reading && (!reading.playing || Math.abs(reading.rate - 1) > 0.005))
      const elapsed = this.lastPublishedMedia ? this.perfNow() - this.lastPublishedMedia.perfMs : Infinity
      if (transient || elapsed >= HEARTBEAT_INTERVAL_MS - 100) {
        void this.publishAnchorNow()
      } else {
        this.notify()
      }
      if (reading?.playing && !this.pendingFingerprintRequest
        && (!this.mapping || this.timelineRecheckPending) && this.hasCalibratedRemotePeer()) {
        void this.requestPeerFingerprint()
      }
    }, FAST_HEARTBEAT_INTERVAL_MS)
    this.recheckTimer = setInterval(() => {
      if (this.roomCode && this.hasCalibratedRemotePeer()) {
        void this.requestPeerFingerprint()
      }
    }, RECHECK_INTERVAL_MS)
    this.clockTimer = setInterval(() => {
      if (this.connectionState === 'connected') {
        const seq = ++this.pingSeq
        this.pendingPings.set(seq, this.perfNow())
        void this.transport.send({ type: 'clock_ping', seq })
      }
    }, CLOCK_RECALIBRATE_INTERVAL_MS)
  }

  private schedulePostShiftAnchorConfirm(): void {
    if (this.postShiftAnchorTimer) clearTimeout(this.postShiftAnchorTimer)
    // After a seek lands, HLS decoders may briefly report readyState < 3 (playing: false)
    // before resuming smoothly; confirm the live playing anchor shortly after so peers do
    // not freeze extrapolation until the next 4s heartbeat.
    this.postShiftAnchorTimer = setTimeout(() => {
      this.postShiftAnchorTimer = null
      if (!this.disposed && this.roomCode && this.connectionState === 'connected') {
        void this.publishAnchorNow()
      }
    }, 500)
  }

  private stopLoops(): void {
    if (this.postShiftAnchorTimer) { clearTimeout(this.postShiftAnchorTimer); this.postShiftAnchorTimer = null }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    if (this.recheckTimer) { clearInterval(this.recheckTimer); this.recheckTimer = null }
    if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.roomCode || !this.reconnectToken || this.disposed) return
    const code = this.roomCode
    const token = this.reconnectToken
    const nick = this.nickname
    this.statusText = '连接中断，正在尝试重连…'
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.disposed || this.roomCode !== code || this.connectionState === 'incompatible') return
      const ok = await this.ensureConnected()
      if (!ok) {
        this.scheduleReconnect()
        return
      }
      if (this.leavingRoom || this.roomCode !== code || this.reconnectToken !== token) return
      await this.send({ type: 'join_room', roomCode: code, nickname: nick, reconnectToken: token })
    }, 3_000)
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
  }

  private clearPendingRequests(): void {
    this.clearFingerprintRequest()
    this.pendingPings.clear()
  }

  private buildSnapshot(): PeerSyncControllerSnapshot {
    const nowSrv = this.nowServerMs()
    const summary = this.roomCode && this.memberId && this.hostId
      ? evaluateRoomSync(this.members, this.hostId, this.memberId, nowSrv)
      : {
        referenceMemberId: null,
        referenceContentTime: null,
        playingReferenceMemberId: null,
        playingReferenceContentTime: null,
        slowestMemberId: null,
        slowestContentTime: null,
        fastestContentTime: null,
        activePlayingCount: 0,
        commonMaxContentTime: null,
        commonForwardMarginSec: 0,
        canAdvanceAll: false,
        members: [],
      }
    const media = this.session.snapshot.media
    const dualLoaded = media.official.status === 'ready' && media.commentary.status === 'ready'
    const dualNotAligned = dualLoaded && !this.session.isPairAligned()
    const recentRemoteMarkAt = this.lastRemoteMark && this.perfNow() - this.lastRemoteMark.receivedPerfMs <= MANUAL_MARK_WINDOW_MS
      ? this.lastRemoteMark.srvWallMs : null
    return {
      connectionState: this.connectionState,
      inRoom: Boolean(this.roomCode),
      roomCode: this.roomCode,
      memberId: this.memberId,
      hostId: this.hostId,
      isHost: this.isHost,
      nickname: this.nickname,
      clock: this.clock.state(),
      calibrated: Boolean(this.mapping),
      matching: Boolean(this.pendingFingerprintRequest),
      matchMethod: this.matchMethod,
      relaySupportsAudio: this.relaySupportsAudio,
      statusText: this.statusText,
      error: this.error,
      summary,
      pendingWaitSeconds: this.pendingWaitSeconds,
      localHasSource: this.session.peerReferenceRole() !== null,
      dualStreamNotAlignedHint: dualNotAligned,
      recentRemoteMarkAt,
    }
  }

  private notify(): void {
    if (this.disposed) return
    this.snapshotValue = this.buildSnapshot()
    for (const listener of this.listeners) listener(this.snapshotValue)
  }
}
