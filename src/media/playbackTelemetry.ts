/**
 * Independent live playback telemetry collector for the Stats for Nerds HUD.
 *
 * Reads directly from `MediaEngine.element(role)`, `MediaEngine.getState()`,
 * `MediaEngine.playbackRevisions(role)`, backend local-buffer snapshots, and
 * `PlaybackDiagnostics` so `mediaEngine.ts` stays untouched. Never starts timers
 * or `requestVideoFrameCallback` loops while stopped, and never surfaces signed
 * stream URLs, upstream hostnames, tokens, cookies, file paths, or raw errors.
 */

import type { BufferLowLatencyStatus, BufferState } from '../../electron/bufferManager'
import type { DecoderPreferenceState } from '../../electron/decoderPreferences'
import type { HardwareAccelerationState } from '../../electron/startupGuard'
import type { QualityOption as SourceQualityOption } from '../../server/platforms/types'
import { apiClient } from '../app/apiClient'
import { PLATFORM_LABEL } from '../core/mediaSources'
import { SOURCE_ROLES, type PlatformId, type SourceRole } from '../core/types'
import type { MediaEngine, RoleState, RoleStatus } from './mediaEngine'
import {
  classifyPlaybackSmoothness,
  isNonPaintedParkedVideo,
  playbackBufferAt,
  type BufferPhase,
  type PlaybackDiagnosticCategory,
  type PlaybackDiagnostics,
  type PlaybackDiagnosticSnapshot,
  type PlaybackSmoothnessDiagnosis,
  type PlaybackStallSummary,
} from './playbackDiagnostics'
import { activeQualityLabel } from './quality'

export type DecoderRuntimeMode = 'hardware' | 'software-decoder' | 'safe-mode' | 'cli-disabled' | 'unknown'

export interface DecoderRuntimeSummary {
  mode: DecoderRuntimeMode
  label: string
  detail: string | null
}

export interface RoleCodecSummary {
  qualityLabel: string | null
  declaredFps: number | null
  videoCodec: 'AVC' | 'HEVC' | 'AV1' | 'VP9' | null
  audioCodec: 'AAC' | 'E-AC-3' | 'Opus' | null
  hdr: boolean
  attachMode: string | null
}

export interface RoleTelemetrySnapshot {
  role: SourceRole
  status: RoleStatus
  platform: PlatformId | null
  videoWidth: number
  videoHeight: number
  codec: RoleCodecSummary
  presentedFps: number | null
  frameIntervalP95Ms: number | null
  fpsSource: 'rvfc' | 'quality' | 'none'
  totalFrames: number | null
  droppedFrames: number | null
  recentTotalFrames: number | null
  recentDroppedFrames: number | null
  recentDropRate: number | null
  playbackRate: number
  /** Playhead-local MSE / MediaElement forward buffer in seconds, separate from DVR. */
  mseBufferAheadSeconds: number
  /** Backend local DVR buffer seconds, separate from MSE forward buffer. */
  dvrBufferSeconds: number | null
  /** Active local DVR retention window ceiling in seconds when known. */
  dvrRetainSeconds: number | null
  dvrBufferPhase: BufferPhase | null
  dvrCompleteSegments: number | null
  /** Active/fallback/skipped status for experimental LL-HLS sub-second local DVR. */
  dvrLowLatencyStatus: BufferLowLatencyStatus | null
  /** Observed LL-HLS partial segment target duration in seconds when active. */
  dvrPartTargetSeconds: number | null
  paused: boolean
  seeking: boolean
  buffering: boolean
  readyState: number
  smoothness: PlaybackSmoothnessDiagnosis
  lastStall: PlaybackStallSummary | null
  /** Elapsed milliseconds since `lastStall` ended (`0` while ongoing, `null` when unavailable). */
  lastStallAgeMs: number | null
}

export interface PlaybackTelemetrySnapshot {
  sampledAt: number
  decoder: DecoderRuntimeSummary
  roles: Record<SourceRole, RoleTelemetrySnapshot>
}

export interface PlaybackTelemetrySource {
  getEngine(): Pick<MediaEngine, 'element' | 'getState'> & {
    playbackRevisions?: (role: SourceRole) => {
      generation: number
      observationRevision: number
      discontinuities: number
      continuityRevision?: number
      seekRevision: number
      nativeSeekRevision?: number
    }
  }
  getBuffers(): Record<SourceRole, BufferState | null>
  getDiagnostics(): Record<SourceRole, PlaybackStallSummary | null>
  /** Optional direct diagnostics instance for richer latest-sample context. */
  diagnostics?: PlaybackDiagnostics
  /** Optional override for decoder & hardware-acceleration runtime lookup. */
  readDecoderRuntime?: () => Promise<DecoderRuntimeSummary>
  /** Monotonic wall clock in milliseconds (defaults to `performance.now`). */
  now?: () => number
  /** Epoch wall clock in milliseconds used for comparing stall timestamps (defaults to `Date.now`). */
  wallNow?: () => number
  /** Optional predicate restricting background rVFC attachment per role (defaults to attaching all roles). */
  shouldAttachRole?: (role: SourceRole, state: RoleState) => boolean
  /** Throttled UI publish cadence in milliseconds (defaults to 500 ms). */
  intervalMs?: number
}

export const RECENT_STALL_WINDOW_MS = 60_000

const DEFAULT_INTERVAL_MS = 500
const FRAME_WINDOW_MS = 2500
const STALE_FRAME_MS = 1200
const MAX_RVFC_SAMPLES = 220
const MAX_INTERVAL_SAMPLES = 200
const MAX_QUALITY_SAMPLES = 12

const AVC_DEFAULT_PLATFORMS: ReadonlySet<PlatformId> = new Set(['douyu', 'huya', 'bilibili', 'douyin', 'twitch'])
const KNOWN_QUALITY_PLATFORMS: ReadonlySet<PlatformId> = new Set(['douyu', 'huya', 'bilibili', 'douyin', 'youtube', 'twitch'])
const VALID_BUFFER_PHASES: ReadonlySet<BufferPhase> = new Set([
  'starting', 'buffering', 'ready', 'stalled', 'reconnecting', 'failed', 'stopped',
])

// Strict allowlist for known platform quality tokens (blocks URLs, protocol-relative paths, domains, tokens, and file paths).
const SAFE_QUALITY_LABEL_RE = /^(?:自动|原画|蓝光|超清|高清|流畅|标清|极速|杜比|真彩|臻彩|HDR|SDR|HEVC|AVC|AV1|VP9|(?:2K|4K|8K)(?:(?:120|60|50|30|25)(?:fps|FPS|帧)?)?|\d{3,4}[pP](?:(?:120|60|50|30|25)(?:fps|FPS|帧)?)?|\d+(?:\.\d+)?[MK]|\d+(?:fps|FPS|帧)|[\s()（）·+-])+$/
const SAFE_HLS_LABEL_RE = /^(?:自动(?:（(?:\d{3,4}[pP]|\d+\s*kbps)）)?|\d{3,4}[pP](?:\s*\(\d+×\d+(?:\s*·\s*\d+\s*kbps)?\))?|\d+\s*kbps)$/
const FORBIDDEN_LABEL_CHARS_RE = /[/:\\?=&@#%<>"'`~|;]/

export const BUFFER_PHASE_LABEL: Record<BufferPhase, string> = {
  starting: '启动中',
  buffering: '缓冲中',
  ready: '就绪',
  stalled: '停滞',
  reconnecting: '重连中',
  failed: '异常',
  stopped: '已停止',
}

export const STALL_CATEGORY_LABEL: Record<PlaybackDiagnosticCategory, string> = {
  production: '生产',
  fetch: '拉流',
  playback: '播放',
  thread: '线程',
  unknown: '未知',
}

/** Format elapsed time since a recent stall ended, or `null` when unavailable / ongoing. */
export function formatStallElapsed(ageMs: number | null, ongoing: boolean): string | null {
  if (ongoing || ageMs === null || !Number.isFinite(ageMs)) return null
  const seconds = Math.max(0, Math.floor(ageMs / 1000))
  return seconds < 1 ? '刚刚' : `${seconds} 秒前`
}

const ROLE_NAME: Record<SourceRole, string> = { official: '画面', commentary: '解说' }

const STATUS_LABEL: Record<RoleStatus, string> = {
  empty: '未载入',
  loading: '载入中',
  ready: '就绪',
  error: '异常',
}

interface RvfcFrameSample {
  at: number
  presentedFrames: number
}

interface RvfcIntervalSample {
  at: number
  dt: number
}

interface QualityCounterSample {
  at: number
  total: number
  dropped: number
}

const RESET_MEDIA_EVENTS = ['pause', 'seeking', 'seeked', 'ratechange', 'emptied'] as const

interface RoleMeter {
  sourceKey: string
  lastPlaybackRate: number
  eventVideo: HTMLVideoElement | null
  detachEvents: (() => void) | null
  rvfcHandle: number | null
  rvfcVideo: HTMLVideoElement | null
  rvfcSessionToken: number
  rvfcRegistrationId: number
  rvfcSamples: RvfcFrameSample[]
  rvfcIntervals: RvfcIntervalSample[]
  lastRvfcAt: number | null
  lastRvfcPresentedFrames: number | null
  lastRvfcMediaTime: number | null
  qualitySamples: QualityCounterSample[]
  lastClockSample: { at: number; currentTime: number } | null
}

function createRoleMeter(): RoleMeter {
  return {
    sourceKey: '',
    lastPlaybackRate: 1,
    eventVideo: null,
    detachEvents: null,
    rvfcHandle: null,
    rvfcVideo: null,
    rvfcSessionToken: 0,
    rvfcRegistrationId: 0,
    rvfcSamples: [],
    rvfcIntervals: [],
    lastRvfcAt: null,
    lastRvfcPresentedFrames: null,
    lastRvfcMediaTime: null,
    qualitySamples: [],
    lastClockSample: null,
  }
}

function resetRoleMeter(meter: RoleMeter): void {
  meter.rvfcSamples.length = 0
  meter.rvfcIntervals.length = 0
  meter.lastRvfcAt = null
  meter.lastRvfcPresentedFrames = null
  meter.lastRvfcMediaTime = null
  meter.qualitySamples.length = 0
  meter.lastClockSample = null
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** Reconstruct a strictly safe display label from allowlisted quality fields so upstream strings never leak. */
function buildSafeQualityLabel(
  state: RoleState,
  selectedSource: SourceQualityOption | undefined,
): string | null {
  const descriptor = state.descriptor
  if (!descriptor) return null

  if (selectedSource) {
    const trimmed = selectedSource.label.trim()
    if (
      descriptor.platform
      && KNOWN_QUALITY_PLATFORMS.has(descriptor.platform)
      && trimmed.length > 0
      && trimmed.length <= 28
      && !FORBIDDEN_LABEL_CHARS_RE.test(trimmed)
      && SAFE_QUALITY_LABEL_RE.test(trimmed)
    ) {
      return trimmed
    }
    const height = finiteNonNegative(selectedSource.height)
    const fps = finiteNonNegative(selectedSource.fps)
    if (height && height > 0) {
      return `${Math.round(height)}p${fps && fps > 0 ? Math.round(fps) : ''}`
    }
    if (selectedSource.id === '0') return '原画'
    return null
  }

  if (state.quality.length > 1) {
    const candidate = activeQualityLabel(state.quality, state.level, state.autoLevel).trim()
    if (!FORBIDDEN_LABEL_CHARS_RE.test(candidate) && SAFE_HLS_LABEL_RE.test(candidate)) {
      return candidate
    }
    return state.level < 0 ? '自动' : null
  }

  if (descriptor.sourceQuality === '0') return '原画'
  return null
}

/** Extract an explicit frame rate such as `1080P60`, `60fps`, or `60帧` from a quality label. */
export function parseDeclaredFpsFromLabel(label: string | null | undefined): number | null {
  if (!label) return null
  const pMatch = /(?:2160|1440|1080|720|540|480)[pP]\s*(120|60|50|30|25)\b/.exec(label)
  if (pMatch) return Number(pMatch[1])
  const explicitMatch = /\b(120|60|50|30|25)\s*(?:fps|FPS|帧)/.exec(label)
  if (explicitMatch) return Number(explicitMatch[1])
  return null
}

/** Summarize declared quality, video/audio codecs and HDR flags strictly from allowlisted fields. */
export function describeRoleCodec(state: RoleState): RoleCodecSummary {
  const descriptor = state.descriptor
  if (!descriptor || state.status === 'empty') {
    return { qualityLabel: null, declaredFps: null, videoCodec: null, audioCodec: null, hdr: false, attachMode: state.attachMode }
  }
  const selectedSource = descriptor.sourceQuality !== undefined
    ? descriptor.sourceQualities?.find(option => option.id === descriptor.sourceQuality)
    : undefined

  const qualityLabel = buildSafeQualityLabel(state, selectedSource)
  const declaredFps = finiteNonNegative(selectedSource?.fps) ?? parseDeclaredFpsFromLabel(qualityLabel)

  let videoCodec: RoleCodecSummary['videoCodec'] = null
  if (descriptor.videoCodec === 'hevc' || selectedSource?.videoCodec === 'hevc' || /\bHEVC\b/i.test(qualityLabel ?? '')) {
    videoCodec = 'HEVC'
  } else if (descriptor.videoCodec === 'av1' || selectedSource?.videoCodec === 'av1' || /\bAV1\b/i.test(qualityLabel ?? '')) {
    videoCodec = 'AV1'
  } else if (descriptor.videoCodec === 'vp9' || selectedSource?.videoCodec === 'vp9' || /\bVP9\b/i.test(qualityLabel ?? '')) {
    videoCodec = 'VP9'
  } else if (descriptor.platform && AVC_DEFAULT_PLATFORMS.has(descriptor.platform) && (selectedSource || state.status === 'ready')) {
    videoCodec = 'AVC'
  }

  let audioCodec: RoleCodecSummary['audioCodec'] = null
  if (descriptor.audioCodec === 'eac3' || selectedSource?.audioCodec === 'eac3') {
    audioCodec = 'E-AC-3'
  } else if (descriptor.platform && AVC_DEFAULT_PLATFORMS.has(descriptor.platform) && (selectedSource || state.status === 'ready')) {
    audioCodec = 'AAC'
  }

  const hdr = Boolean(selectedSource?.hdr || /\bHDR\b/i.test(qualityLabel ?? ''))
  return {
    qualityLabel,
    declaredFps,
    videoCodec,
    audioCodec,
    hdr,
    attachMode: state.attachMode,
  }
}

/** Map desktop decoder preferences and StartupGuard GPU status to a compact HUD summary. */
export function describeDecoderRuntime(
  decoderPref: DecoderPreferenceState | null,
  hwState: HardwareAccelerationState | null,
): DecoderRuntimeSummary {
  if (hwState?.forcedByCommandLine) {
    return { mode: 'cli-disabled', label: '软件渲染（启动参数禁用 GPU）', detail: null }
  }
  if (hwState?.safeModeActive) {
    return {
      mode: 'safe-mode',
      label: hwState.recoveryPending ? '安全兼容模式（待重启恢复）' : '安全兼容模式（软件渲染）',
      detail: '已禁用硬件加速',
    }
  }
  if (hwState?.enabled === false) {
    return { mode: 'safe-mode', label: '硬件加速已禁用', detail: '当前以软件渲染运行' }
  }
  if (decoderPref?.effectiveMode === 'software') {
    return {
      mode: 'software-decoder',
      label: decoderPref.forcedByCommandLine ? '软件解码（启动参数）' : '软件解码',
      detail: decoderPref.restartRequired ? '重启后切换为自动解码' : null,
    }
  }
  if (hwState?.enabled === true || decoderPref?.effectiveMode === 'auto') {
    const details: string[] = []
    if (decoderPref?.effectiveDirectComposition === 'disabled') details.push('防闪烁兼容合成')
    if (decoderPref?.restartRequired) details.push('解码设置待重启生效')
    if (hwState?.probing) details.push('硬件加速稳定性验证中')
    if (hwState?.persistedSafeMode) details.push('下次启动将进入安全兼容模式')
    return {
      mode: 'hardware',
      label: '硬件加速（自动解码）',
      detail: details.length ? details.join(' / ') : null,
    }
  }
  return { mode: 'unknown', label: '解码状态未知', detail: null }
}

/** Compute 95th percentile frame presentation interval in milliseconds. */
export function computeFrameIntervalP95(intervals: readonly number[]): number | null {
  const valid = intervals.filter(value => typeof value === 'number' && Number.isFinite(value) && value > 0)
  if (valid.length === 0) return null
  valid.sort((a, b) => a - b)
  const index = Math.min(valid.length - 1, Math.max(0, Math.ceil(valid.length * 0.95) - 1))
  return round1(valid[index]!)
}

export function readBufferedRanges(buffered: TimeRanges | null | undefined): number[][] {
  if (!buffered || typeof buffered.length !== 'number') return []
  const ranges: number[][] = []
  for (let index = 0; index < buffered.length; index += 1) {
    try {
      ranges.push([buffered.start(index), buffered.end(index)])
    } catch {
      break
    }
  }
  return ranges
}

function isHardwareAccelerationStateLike(value: unknown): value is HardwareAccelerationState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.enabled === 'boolean' && typeof record.safeModeActive === 'boolean'
}

function isDecoderPreferenceStateLike(value: unknown): value is DecoderPreferenceState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.effectiveMode === 'auto' || record.effectiveMode === 'software'
}

export async function readDesktopDecoderRuntime(): Promise<DecoderRuntimeSummary> {
  try {
    const [decoderResult, hwResult] = await Promise.allSettled([
      apiClient.getDecoderPreferences(),
      apiClient.getHardwareAccelerationState(),
    ])
    const decoderPref = decoderResult.status === 'fulfilled'
      && decoderResult.value.ok
      && isDecoderPreferenceStateLike(decoderResult.value.value)
      ? decoderResult.value.value
      : null
    const hwState = hwResult.status === 'fulfilled'
      && hwResult.value.ok
      && isHardwareAccelerationStateLike(hwResult.value.value)
      ? hwResult.value.value
      : null
    return describeDecoderRuntime(decoderPref, hwState)
  } catch {
    return { mode: 'unknown', label: '解码状态未知', detail: null }
  }
}

export interface DvrLowLatencyTag {
  label: string
  tone?: 'ok' | 'warn'
  title: string
}

function formatDvrRetentionLabel(retainSeconds: number | null | undefined): string {
  if (typeof retainSeconds !== 'number' || !Number.isFinite(retainSeconds) || retainSeconds <= 0) {
    return '3 分钟'
  }
  const rounded = Math.round(retainSeconds)
  if (rounded >= 60 && rounded % 60 === 0) return `${rounded / 60} 分钟`
  return `${rounded} 秒`
}

/** Format a concise, sanitized badge for the local DVR low-latency state. */
export function formatDvrLowLatencyTag(
  status: BufferLowLatencyStatus | null | undefined,
  partTargetSeconds: number | null | undefined,
  retainSeconds?: number | null,
): DvrLowLatencyTag | null {
  if (status === 'active') {
    const partText = typeof partTargetSeconds === 'number' && Number.isFinite(partTargetSeconds) && partTargetSeconds > 0
      ? ` ${partTargetSeconds.toFixed(1)}s`
      : ''
    return {
      label: `低延迟${partText}`,
      tone: 'ok',
      title: `当前使用亚秒级流式子分块低延迟本地缓冲（保留约 ${formatDvrRetentionLabel(retainSeconds)}本地回看）`,
    }
  }
  if (status === 'fallback') {
    return {
      label: '已回退常规',
      tone: 'warn',
      title: '低延迟流式封装启动异常，已自动回退至常规分片模式',
    }
  }
  return null
}

/**
 * Format a strictly sanitized, plain-text summary for clipboard copy / troubleshooting.
 * Contains only allowlisted labels, counts, timings, buffer seconds and diagnostic enums.
 */
export function formatTelemetrySummaryText(telemetry: PlaybackTelemetrySnapshot): string {
  const lines: string[] = [
    'Fy1Sync 播放统计摘要',
    `解码渲染：${telemetry.decoder.label}${telemetry.decoder.detail ? `（${telemetry.decoder.detail}）` : ''}`,
  ]
  for (const role of SOURCE_ROLES) {
    const item = telemetry.roles[role]
    const platformName = item.platform ? (PLATFORM_LABEL[item.platform] ?? '未知') : '无'
    const statusText = item.status === 'ready'
      ? (item.paused ? '已暂停' : item.seeking ? '跳转中' : item.buffering ? '缓冲中' : '播放中')
      : STATUS_LABEL[item.status]
    lines.push('')
    lines.push(`[${ROLE_NAME[role]}] ${platformName} · ${statusText}`)
    if (item.status === 'empty') continue
    const resolution = item.videoWidth > 0 && item.videoHeight > 0 ? `${item.videoWidth}×${item.videoHeight}` : '未出画'
    const codecParts = [
      item.codec.qualityLabel,
      item.codec.videoCodec,
      item.codec.hdr ? 'HDR' : null,
      item.codec.audioCodec,
    ].filter((part): part is string => Boolean(part))
    lines.push(`分辨率与编码：${resolution}${codecParts.length ? ` · ${codecParts.join(' / ')}` : ''}`)
    const fpsText = item.presentedFps !== null ? `${item.presentedFps.toFixed(1)} fps` : '—'
    const p95Text = item.frameIntervalP95Ms !== null ? `${item.frameIntervalP95Ms.toFixed(1)} ms` : '—'
    lines.push(`呈现帧率 / P95：${fpsText} / ${p95Text}`)
    const dropPct = item.recentDropRate !== null
      ? `${(item.recentDropRate * 100).toFixed(1)}%`
      : '—'
    const dropTotal = item.droppedFrames !== null && item.totalFrames !== null
      ? `${item.droppedFrames} / ${item.totalFrames}（近期丢帧率 ${dropPct}）`
      : '—'
    lines.push(`丢帧 / 总帧：${dropTotal}`)
    lines.push(`播放速率：${item.playbackRate.toFixed(2)}x`)
    const llTag = formatDvrLowLatencyTag(item.dvrLowLatencyStatus, item.dvrPartTargetSeconds, item.dvrRetainSeconds)
    const dvrRetainSuffix = item.dvrRetainSeconds !== null ? ` / ${Math.round(item.dvrRetainSeconds)}s` : ''
    const dvrText = item.dvrBufferSeconds !== null
      ? `${item.dvrBufferSeconds.toFixed(1)}s${dvrRetainSuffix}（${item.dvrBufferPhase ? BUFFER_PHASE_LABEL[item.dvrBufferPhase] : '未知'}）${llTag ? ` · ${llTag.label}` : ''}`
      : '未启用'
    lines.push(`MSE 前向缓冲：${item.mseBufferAheadSeconds.toFixed(1)}s | 本地 DVR 缓冲：${dvrText}`)
    lines.push(`流畅度：${item.smoothness.hint}`)
    if (item.lastStall) {
      const cat = STALL_CATEGORY_LABEL[item.lastStall.category]
      const dur = (item.lastStall.durationMs / 1000).toFixed(1)
      const elapsed = formatStallElapsed(item.lastStallAgeMs, item.lastStall.ongoing)
      const timing = item.lastStall.ongoing ? '（尚未恢复）' : (elapsed ? ` · ${elapsed}` : '')
      lines.push(`最近卡顿：${cat} · ${dur}s${timing} · ${item.lastStall.hint}`)
    }
  }
  return lines.join('\n')
}

export class PlaybackTelemetryCollector {
  private readonly meters: Record<SourceRole, RoleMeter> = {
    official: createRoleMeter(),
    commentary: createRoleMeter(),
  }
  private readonly now: () => number
  private readonly wallNow: () => number
  private readonly intervalMs: number
  private readonly readDecoderRuntime: () => Promise<DecoderRuntimeSummary>
  private decoder: DecoderRuntimeSummary = { mode: 'unknown', label: '正在读取解码状态', detail: null }
  private timer: ReturnType<typeof setInterval> | null = null
  private listener: ((snapshot: PlaybackTelemetrySnapshot) => void) | null = null
  private lastSnapshot: PlaybackTelemetrySnapshot | null = null
  private lastTickAt: number | null = null
  private running = false
  private runToken = 0
  private rvfcSeq = 0

  constructor(private readonly source: PlaybackTelemetrySource) {
    this.now = source.now ?? (() => performance.now())
    this.wallNow = source.wallNow ?? (() => Date.now())
    this.intervalMs = Math.max(100, source.intervalMs ?? DEFAULT_INTERVAL_MS)
    this.readDecoderRuntime = source.readDecoderRuntime ?? readDesktopDecoderRuntime
  }

  get isRunning(): boolean {
    return this.running
  }

  start(onSnapshot: (snapshot: PlaybackTelemetrySnapshot) => void): void {
    this.listener = onSnapshot
    if (this.running) return
    this.running = true
    const token = ++this.runToken
    this.lastTickAt = this.now()
    for (const role of SOURCE_ROLES) {
      resetRoleMeter(this.meters[role])
    }
    this.syncAttachments()
    void this.readDecoderRuntime().then((summary) => {
      if (!this.running || token !== this.runToken) return
      this.decoder = summary
      // Patch cached snapshot's decoder banner without triggering an out-of-cadence media sample.
      if (this.lastSnapshot) {
        this.lastSnapshot = { ...this.lastSnapshot, decoder: summary }
        this.listener?.(this.lastSnapshot)
      }
    }).catch(() => {
      if (!this.running || token !== this.runToken) return
      this.decoder = { mode: 'unknown', label: '解码状态未知', detail: null }
    })

    const initial = this.sampleNow(0)
    this.lastSnapshot = initial
    onSnapshot(initial)

    // Guard against synchronous `stop()` invoked from within the initial `onSnapshot` callback.
    if (!this.running || token !== this.runToken) return

    this.timer = setInterval(() => {
      if (!this.running || token !== this.runToken) return
      const tickAt = this.now()
      const timerLateMs = this.lastTickAt !== null ? Math.max(0, tickAt - this.lastTickAt - this.intervalMs) : 0
      this.lastTickAt = tickAt
      this.syncAttachments()
      const next = this.sampleNow(timerLateMs)
      this.lastSnapshot = next
      this.listener?.(next)
    }, this.intervalMs)
  }

  /** Reconcile per-role media event and rVFC subscriptions against `shouldAttachRole`. */
  syncAttachments(): void {
    if (!this.running) return
    const token = this.runToken
    const engineState = this.source.getEngine().getState()
    for (const role of SOURCE_ROLES) {
      const attach = this.source.shouldAttachRole ? this.source.shouldAttachRole(role, engineState[role]) : true
      if (attach) {
        this.attachMediaEvents(role)
        if (this.meters[role].rvfcHandle === null) this.attachFrameCallback(role, token)
      } else {
        this.detachMediaEvents(role)
        this.detachFrameCallback(role)
      }
    }
  }

  stop(): void {
    this.runToken += 1
    this.lastTickAt = null
    this.lastSnapshot = null
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (!this.running) {
      this.listener = null
      return
    }
    this.running = false
    for (const role of SOURCE_ROLES) {
      this.detachMediaEvents(role)
      this.detachFrameCallback(role)
      resetRoleMeter(this.meters[role])
    }
    this.listener = null
  }

  private attachMediaEvents(role: SourceRole): void {
    if (!this.running) return
    let video: HTMLVideoElement
    try {
      video = this.source.getEngine().element(role)
    } catch {
      return
    }
    const meter = this.meters[role]
    if (meter.eventVideo === video && meter.detachEvents) return
    this.detachMediaEvents(role)
    // Reset frame & clock windows immediately if pause/seek/ratechange occurs between 500ms polls.
    const onDiscontinuity = (): void => { resetRoleMeter(meter) }
    for (const type of RESET_MEDIA_EVENTS) video.addEventListener(type, onDiscontinuity)
    meter.eventVideo = video
    meter.detachEvents = () => {
      for (const type of RESET_MEDIA_EVENTS) video.removeEventListener(type, onDiscontinuity)
    }
  }

  private detachMediaEvents(role: SourceRole): void {
    const meter = this.meters[role]
    meter.detachEvents?.()
    meter.detachEvents = null
    meter.eventVideo = null
  }

  private attachFrameCallback(role: SourceRole, sessionToken: number): void {
    if (!this.running || sessionToken !== this.runToken) return
    let video: HTMLVideoElement
    try {
      video = this.source.getEngine().element(role)
    } catch {
      return
    }
    if (typeof video.requestVideoFrameCallback !== 'function') return
    const meter = this.meters[role]
    if (meter.rvfcHandle !== null && meter.rvfcVideo === video && meter.rvfcSessionToken === sessionToken) return
    this.detachFrameCallback(role)
    const registrationId = ++this.rvfcSeq
    meter.rvfcVideo = video
    meter.rvfcSessionToken = sessionToken
    meter.rvfcRegistrationId = registrationId

    const schedule = (): void => {
      if (
        !this.running
        || sessionToken !== this.runToken
        || meter.rvfcRegistrationId !== registrationId
        || meter.rvfcVideo !== video
      ) {
        return
      }
      meter.rvfcHandle = video.requestVideoFrameCallback((cbNow, metadata) => {
        // Validate ownership before mutating `rvfcHandle` so late callbacks from a stopped run never clobber a newer handle.
        if (
          !this.running
          || sessionToken !== this.runToken
          || meter.rvfcRegistrationId !== registrationId
          || meter.rvfcVideo !== video
        ) {
          return
        }
        meter.rvfcHandle = null
        this.onVideoFrame(role, video, cbNow, metadata)
        schedule()
      })
    }
    schedule()
  }

  private detachFrameCallback(role: SourceRole): void {
    const meter = this.meters[role]
    const handle = meter.rvfcHandle
    const video = meter.rvfcVideo
    meter.rvfcHandle = null
    meter.rvfcVideo = null
    meter.rvfcSessionToken = 0
    meter.rvfcRegistrationId = 0
    if (handle !== null && video && typeof video.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(handle) } catch { /* ignore */ }
    }
  }

  private onVideoFrame(
    role: SourceRole,
    video: HTMLVideoElement,
    cbNow: number,
    metadata?: { presentedFrames?: number; mediaTime?: number },
  ): void {
    const meter = this.meters[role]
    const at = Number.isFinite(cbNow) ? cbNow : this.now()
    const presented = finiteNonNegative(metadata?.presentedFrames)
    const mediaTime = finiteNonNegative(metadata?.mediaTime)

    if (video.paused || video.seeking || video.ended) {
      resetRoleMeter(meter)
      return
    }

    if (
      (presented !== null && meter.lastRvfcPresentedFrames !== null && presented < meter.lastRvfcPresentedFrames)
      || (mediaTime !== null && meter.lastRvfcMediaTime !== null && Math.abs(mediaTime - meter.lastRvfcMediaTime) > 1.5)
    ) {
      meter.rvfcSamples.length = 0
      meter.rvfcIntervals.length = 0
      meter.lastRvfcAt = null
    }

    if (meter.lastRvfcAt !== null) {
      const dt = at - meter.lastRvfcAt
      if (dt > 0 && dt < 1000) {
        meter.rvfcIntervals.push({ at, dt })
        if (meter.rvfcIntervals.length > MAX_INTERVAL_SAMPLES) meter.rvfcIntervals.shift()
      }
    }

    const frameCount = presented ?? ((meter.rvfcSamples.at(-1)?.presentedFrames ?? 0) + 1)
    meter.rvfcSamples.push({ at, presentedFrames: frameCount })
    if (meter.rvfcSamples.length > MAX_RVFC_SAMPLES) meter.rvfcSamples.shift()

    meter.lastRvfcAt = at
    meter.lastRvfcPresentedFrames = frameCount
    meter.lastRvfcMediaTime = mediaTime

    const cutoff = at - FRAME_WINDOW_MS
    while (meter.rvfcSamples.length > 0 && meter.rvfcSamples[0]!.at < cutoff) meter.rvfcSamples.shift()
    while (meter.rvfcIntervals.length > 0 && meter.rvfcIntervals[0]!.at < cutoff) meter.rvfcIntervals.shift()
  }

  sampleNow(timerLateMs = 0): PlaybackTelemetrySnapshot {
    const sampledAt = this.now()
    const engine = this.source.getEngine()
    const engineState = engine.getState()
    const buffers = this.source.getBuffers()
    const diagnosticSummaries = this.source.getDiagnostics()
    return {
      sampledAt,
      decoder: this.decoder,
      roles: {
        official: this.sampleRole('official', engine, engineState.official, buffers.official, diagnosticSummaries.official, sampledAt, timerLateMs),
        commentary: this.sampleRole('commentary', engine, engineState.commentary, buffers.commentary, diagnosticSummaries.commentary, sampledAt, timerLateMs),
      },
    }
  }

  private sampleRole(
    role: SourceRole,
    engine: ReturnType<PlaybackTelemetrySource['getEngine']>,
    roleState: RoleState,
    localBuffer: BufferState | null,
    summaryFromSnapshot: PlaybackStallSummary | null,
    nowMs: number,
    collectorTimerLateMs: number,
  ): RoleTelemetrySnapshot {
    const video = engine.element(role)
    const meter = this.meters[role]
    const revisions = typeof engine.playbackRevisions === 'function' ? engine.playbackRevisions(role) : null
    const revKey = revisions
      ? `${revisions.generation}:${revisions.seekRevision}:${revisions.nativeSeekRevision ?? 0}:${revisions.observationRevision}`
      : ''
    const sourceKey = `${roleState.status}:${roleState.descriptor?.url ?? ''}:${roleState.descriptor?.sourceQuality ?? ''}:${revKey}`

    const rawRate = typeof video.playbackRate === 'number' && Number.isFinite(video.playbackRate) && video.playbackRate > 0
      ? video.playbackRate
      : 1
    const paused = video.paused === true
    const seeking = video.seeking === true
    const ended = video.ended === true

    const rateChanged = Math.abs(rawRate - meter.lastPlaybackRate) > 0.01
    if (sourceKey !== meter.sourceKey || roleState.status === 'empty' || paused || seeking || ended || rateChanged) {
      meter.sourceKey = sourceKey
      meter.lastPlaybackRate = rawRate
      resetRoleMeter(meter)
    }

    const codec = describeRoleCodec(roleState)
    const videoWidth = finiteNonNegative(video.videoWidth) ?? 0
    const videoHeight = finiteNonNegative(video.videoHeight) ?? 0
    const currentTime = finiteNonNegative(video.currentTime) ?? 0
    const readyState = Math.min(4, Math.max(0, finiteNonNegative(video.readyState) ?? 0))
    const buffering = roleState.buffering || (!paused && roleState.status === 'ready' && readyState < 3)

    const ranges = readBufferedRanges(video.buffered)
    const mseBuffer = playbackBufferAt(ranges, currentTime)
    const dvrPhase = localBuffer && VALID_BUFFER_PHASES.has(localBuffer.state as BufferPhase)
      ? (localBuffer.state as BufferPhase)
      : null
    const dvrSeconds = dvrPhase ? (finiteNonNegative(localBuffer?.seconds) ?? 0) : null
    const rawDvrRetain = dvrPhase ? (localBuffer?.retainSeconds ?? roleState.descriptor?.bufferRetainSeconds) : null
    const dvrRetainSeconds = typeof rawDvrRetain === 'number' && Number.isFinite(rawDvrRetain) && rawDvrRetain > 0
      ? Math.round(rawDvrRetain)
      : null
    const dvrCompleteSegments = dvrPhase ? finiteNonNegative(localBuffer?.completeSegments) : null
    const dvrPartTargetSeconds = typeof roleState.partTargetDuration === 'number'
      && Number.isFinite(roleState.partTargetDuration)
      && roleState.partTargetDuration > 0
      ? roleState.partTargetDuration
      : null
    const explicitBufferStatus = localBuffer?.lowLatencyStatus
    const dvrLowLatencyStatus: BufferLowLatencyStatus | null =
      explicitBufferStatus === 'active'
      || explicitBufferStatus === 'fallback'
      || explicitBufferStatus === 'unsupported-input'
      || explicitBufferStatus === 'unsupported-codec'
        ? explicitBufferStatus
        : (localBuffer?.lowLatency || roleState.descriptor?.lowLatency === true || dvrPartTargetSeconds !== null)
            ? 'active'
            : null

    const suppressDrops = isNonPaintedParkedVideo(video)
    const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null
    const totalFrames = finiteNonNegative(quality?.totalVideoFrames)
    const droppedFrames = suppressDrops ? null : finiteNonNegative(quality?.droppedVideoFrames)
    if (suppressDrops && meter.qualitySamples.length > 0) {
      meter.qualitySamples.length = 0
    }

    const activePlayback = roleState.status === 'ready' && !paused && !seeking && !ended
    if (totalFrames !== null && droppedFrames !== null && activePlayback) {
      const previousQuality = meter.qualitySamples.at(-1)
      if (previousQuality && (totalFrames < previousQuality.total || droppedFrames < previousQuality.dropped)) {
        meter.qualitySamples.length = 0
      }
      if (!previousQuality || nowMs > previousQuality.at) {
        meter.qualitySamples.push({ at: nowMs, total: totalFrames, dropped: droppedFrames })
        if (meter.qualitySamples.length > MAX_QUALITY_SAMPLES) meter.qualitySamples.shift()
      }
      const cutoff = nowMs - FRAME_WINDOW_MS
      while (meter.qualitySamples.length > 2 && meter.qualitySamples[0]!.at < cutoff) meter.qualitySamples.shift()
    }

    // Recent drop counters over the bounded sliding window.
    let recentTotalFrames: number | null = null
    let recentDroppedFrames: number | null = null
    let recentDropRate: number | null = null
    let qualityWindowMs: number | null = null
    let qualityPresentedFps: number | null = null
    if (meter.qualitySamples.length >= 2) {
      const oldest = meter.qualitySamples[0]!
      const newest = meter.qualitySamples.at(-1)!
      const spanMs = newest.at - oldest.at
      if (spanMs > 0) {
        qualityWindowMs = spanMs
        recentTotalFrames = Math.max(0, newest.total - oldest.total)
        recentDroppedFrames = Math.max(0, newest.dropped - oldest.dropped)
        if (recentTotalFrames > 0) {
          recentDropRate = Math.min(1, recentDroppedFrames / recentTotalFrames)
        } else {
          recentDropRate = 0
        }
        const recentPresented = Math.max(0, recentTotalFrames - recentDroppedFrames)
        qualityPresentedFps = round1(recentPresented / (spanMs / 1000))
      }
    }

    // Prune stale rVFC entries so frozen video does not report an old 60 fps reading.
    const rvfcCutoff = nowMs - FRAME_WINDOW_MS
    while (meter.rvfcSamples.length > 0 && meter.rvfcSamples[0]!.at < rvfcCutoff) meter.rvfcSamples.shift()
    while (meter.rvfcIntervals.length > 0 && meter.rvfcIntervals[0]!.at < rvfcCutoff) meter.rvfcIntervals.shift()

    let presentedFps: number | null = null
    let frameIntervalP95Ms: number | null = null
    let fpsSource: RoleTelemetrySnapshot['fpsSource'] = 'none'

    if (activePlayback) {
      const newestRvfc = meter.rvfcSamples.at(-1)
      const rvfcFresh = newestRvfc !== undefined && (nowMs - newestRvfc.at) <= STALE_FRAME_MS
      if (rvfcFresh && meter.rvfcSamples.length >= 2) {
        const oldestRvfc = meter.rvfcSamples[0]!
        const spanSec = (newestRvfc.at - oldestRvfc.at) / 1000
        if (spanSec > 0.05) {
          const presentedDelta = Math.max(
            meter.rvfcSamples.length - 1,
            newestRvfc.presentedFrames - oldestRvfc.presentedFrames,
          )
          presentedFps = round1(presentedDelta / spanSec)
          frameIntervalP95Ms = computeFrameIntervalP95(meter.rvfcIntervals.map(entry => entry.dt))
          fpsSource = 'rvfc'
        }
      } else if (meter.lastRvfcAt !== null && (nowMs - meter.lastRvfcAt) > STALE_FRAME_MS) {
        presentedFps = 0
        fpsSource = 'rvfc'
      } else if (qualityPresentedFps !== null) {
        presentedFps = qualityPresentedFps
        fpsSource = 'quality'
      }
    }

    let intervalMs: number | null = null
    let mediaProgress: number | null = null
    if (activePlayback) {
      if (meter.lastClockSample && nowMs > meter.lastClockSample.at) {
        intervalMs = nowMs - meter.lastClockSample.at
        mediaProgress = currentTime - meter.lastClockSample.currentTime
      }
      meter.lastClockSample = { at: nowMs, currentTime }
    } else {
      meter.lastClockSample = null
    }

    const latestDiag = this.source.diagnostics?.latest(role) ?? null
    const rawLastStall = summaryFromSnapshot ?? this.source.diagnostics?.summary(role) ?? null
    let lastStall: PlaybackStallSummary | null = null
    let lastStallAgeMs: number | null = null
    if (rawLastStall) {
      if (rawLastStall.ongoing) {
        lastStall = rawLastStall
        lastStallAgeMs = 0
      } else if (typeof rawLastStall.endedAt === 'number' && Number.isFinite(rawLastStall.endedAt)) {
        const ageMs = Math.max(0, this.wallNow() - rawLastStall.endedAt)
        if (ageMs <= RECENT_STALL_WINDOW_MS) {
          lastStall = rawLastStall
          lastStallAgeMs = ageMs
        }
      } else {
        lastStall = rawLastStall
      }
    }
    const effectiveTimerLateMs = Math.max(collectorTimerLateMs, latestDiag?.timerLateMs ?? 0)
    const hasVisualFrame = roleState.firstFrame || (totalFrames !== null && totalFrames > 0) || meter.rvfcSamples.length > 0

    const effectiveWindowMs = qualityWindowMs ?? intervalMs
    let smoothness: PlaybackSmoothnessDiagnosis
    if (activePlayback && !hasVisualFrame && effectiveTimerLateMs < 1000) {
      smoothness = { kind: 'inactive', hint: '等待首帧画面…', presentedFps, dropRate: recentDropRate, frameIntervalP95Ms }
    } else {
      const diagSnapshot: PlaybackDiagnosticSnapshot = {
        at: nowMs,
        intervalMs,
        currentTime,
        mediaProgress,
        paused,
        seeking,
        ended,
        readyState,
        observing: roleState.status === 'ready',
        bufferAhead: mseBuffer.bufferAhead,
        bufferedStart: mseBuffer.bufferedStart,
        bufferedEnd: mseBuffer.bufferedEnd,
        nextBufferedStart: mseBuffer.nextBufferedStart,
        seekableStart: latestDiag?.seekableStart ?? null,
        seekableEnd: latestDiag?.seekableEnd ?? null,
        seekableUnchangedMs: latestDiag?.seekableUnchangedMs ?? null,
        playlistStart: latestDiag?.playlistStart ?? null,
        playlistEnd: latestDiag?.playlistEnd ?? null,
        playlistUnchangedMs: latestDiag?.playlistUnchangedMs ?? null,
        fragment: latestDiag?.fragment ?? null,
        error: latestDiag?.error ?? null,
        droppedFramesDelta: recentDroppedFrames,
        totalVideoFrames: totalFrames,
        totalVideoFramesDelta: recentTotalFrames,
        presentedFps,
        frameIntervalP95Ms,
        playbackRate: rawRate,
        declaredFps: codec.declaredFps,
        sampleWindowMs: effectiveWindowMs,
        timerLateMs: effectiveTimerLateMs,
        localBuffer: dvrPhase
          ? { state: dvrPhase, seconds: dvrSeconds ?? 0, completeSegments: dvrCompleteSegments }
          : null,
      }
      smoothness = classifyPlaybackSmoothness(diagSnapshot, effectiveWindowMs)
    }

    return {
      role,
      status: roleState.status,
      platform: roleState.descriptor?.platform ?? null,
      videoWidth,
      videoHeight,
      codec,
      presentedFps,
      frameIntervalP95Ms,
      fpsSource,
      totalFrames,
      droppedFrames,
      recentTotalFrames,
      recentDroppedFrames,
      recentDropRate,
      playbackRate: rawRate,
      mseBufferAheadSeconds: mseBuffer.bufferAhead,
      dvrBufferSeconds: dvrSeconds,
      dvrRetainSeconds,
      dvrBufferPhase: dvrPhase,
      dvrCompleteSegments,
      dvrLowLatencyStatus,
      dvrPartTargetSeconds,
      paused,
      seeking,
      buffering,
      readyState,
      smoothness,
      lastStall,
      lastStallAgeMs,
    }
  }
}
