/**
 * Cache-backed dual-stream recording and instant replay-clip manager.
 *
 * Copies sealed HLS segments out of `BufferManager` under short-lived logical leases (never
 * holding open OS handles inside live buffer directories), preserves exact dual-stream sync
 * anchors across sliding-window evictions, extracts on-demand preview frames, and delegates
 * final lossless or composited MP4 output to `recordingExporter.ts`.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { killProcessTree, type BufferFileLease, type BufferRoleSnapshot, type BufferSegmentSnapshot, type Role } from './bufferManager'
import { cleanProxyEnvironment } from '../server/networkPolicy'
import type { CastRoleAnchor } from './cast/castAnchor'
import { segmentContainer } from './cast/castProbe'
import { containedPath, privateDirectory } from './privateStorage'
import {
  defaultLayoutFromCameraWindow,
  extractPreviewFrame,
  probeLocalMedia,
  runRecordingExport,
  type ExportProgressEvent,
  type PreviewFrameResult,
  type TrackMediaProbe,
} from './recordingExporter'
import type { RoiRect } from '../src/core/profileSchema'
import {
  computeSafeCropPixels,
  normalizeRecordingCameraLayout,
  normalizeRecordingPreferences,
  type RecordingCameraLayout,
  type RecordingExportOverrides,
  type RecordingPreferences,
  type RecordingReplaySeconds,
} from '../src/core/recordingLayout'

export interface RecordingBufferSource {
  snapshot(role: Role): BufferRoleSnapshot | null
  subscribeSnapshots(listener: (role: Role, snapshot: BufferRoleSnapshot | null) => void): () => void
  acquireFileLease(directory: string, uris: readonly string[]): BufferFileLease
}

export type CacheRecordingPhase =
  | 'recording'
  | 'finalizing'
  | 'ready'
  | 'exporting'
  | 'saving'

export interface CacheRecordingAnchors {
  official?: CastRoleAnchor
  commentary?: CastRoleAnchor
}

export interface StartCacheRecordingInput {
  anchors?: CacheRecordingAnchors
  cameraCrop?: RoiRect | null
  cameraWindow?: { x: number; y: number; width: number; radius: number; border: number } | null
  preferences?: Partial<RecordingPreferences>
}

export interface CreateReplayClipInput extends StartCacheRecordingInput {
  seconds: RecordingReplaySeconds
}

export interface StopCacheRecordingInput {
  id: string
  anchors?: CacheRecordingAnchors
}

export interface CacheRecordingJobView {
  id: string
  mode: 'live' | 'replay-clip'
  phase: CacheRecordingPhase
  videoRole: Role
  audioRole: Role
  cameraAvailable: boolean
  cameraCrop: RoiRect | null
  defaultCameraLayout: RecordingCameraLayout
  durationSeconds: number
  bytes: number
  notice: string | null
  exportProgress: ExportProgressEvent | null
  videoProbe: { width: number; height: number; fps: number | null; codec: string | null } | null
  audioProbe: { codec: string | null } | null
  commentaryProbe: { width: number; height: number; sar: number; codec: string | null } | null
  createdAt: number
}

export interface PreviewFramesResponse {
  timeSeconds: number
  main: PreviewFrameResult
  camera: PreviewFrameResult | null
}

export interface CacheExportResult {
  status: 'saved' | 'cancelled'
  path: string | null
  lossless?: boolean
}

export interface RecordingManagerOptions {
  root: string
  bufferSource: RecordingBufferSource
  ffmpegPath: () => Promise<string>
  ffprobePath: () => Promise<string>
  chooseDestination: (defaultFileName?: string) => Promise<string | null>
  saveFileAtomically: (source: string, destination: string, expectedBytes: number, assertActive: () => void) => Promise<void>
  isCaptureEnabled: () => boolean
  isShuttingDown: () => boolean
  hasOtherActiveCapture: () => boolean
  getPreferences: () => RecordingPreferences
  onChange?: (job: CacheRecordingJobView | null) => void
  maxJobBytes?: number
  minFreeDiskBytes?: number
  maxPendingCopyBytes?: number
  sealWaitTimeoutMs?: number
}

export class RecordingError extends Error {
  constructor(
    readonly code:
      | 'disabled'
      | 'invalid-arguments'
      | 'capture-busy'
      | 'buffer-unavailable'
      | 'recording-not-found'
      | 'cancelled'
      | 'disk-full'
      | 'recording-failed',
    message?: string,
  ) {
    super(message ?? {
      disabled: '录制与截图功能已关闭',
      'invalid-arguments': '录制或导出参数无效',
      'capture-busy': '当前有正在进行的录制或导出任务',
      'buffer-unavailable': '当前播放源未启用本地回看缓存',
      'recording-not-found': '录制任务不存在或已清理',
      cancelled: '操作已取消',
      'disk-full': '磁盘可用空间不足',
      'recording-failed': '缓存录制或导出失败',
    }[code])
  }
}

interface CopiedSegment {
  sequence: number
  file: string
  duration: number
  initFile?: string
  bytes: number
}

interface RoleTrackState {
  role: Role
  generation: string
  container: 'fmp4' | 'mpegts'
  directory: string
  startSequence: number
  startInSegmentOffset: number
  stopTargetSequence: number | null
  stopTargetOffset: number | null
  enqueuedSequences: Set<number>
  copiedInits: Set<string>
  segments: CopiedSegment[]
  discontinued: boolean
  endedReason: string | null
  durationSeconds: number
  playlistPath: string
  probe: TrackMediaProbe | null
}

interface ActiveRecordingJob {
  id: string
  mode: 'live' | 'replay-clip'
  directory: string
  ownerSenderId?: number
  phase: CacheRecordingPhase
  videoRole: Role
  audioRole: Role
  cameraRole: Role | null
  cameraCrop: RoiRect | null
  defaultCameraLayout: RecordingCameraLayout
  tracks: Map<Role, RoleTrackState>
  bytes: number
  pendingCopyBytes: number
  notice: string | null
  exportProgress: ExportProgressEvent | null
  createdAt: number
  copyChain: Promise<void>
  unsubscribeSnapshots: (() => void) | null
  sealWaiters: Set<() => void>
  previewAbort: AbortController | null
  exportAbort: AbortController | null
  finalizingPromise: Promise<CacheRecordingJobView> | null
  cleanupPromise: Promise<void> | null
  disposed: boolean
  lastProgressEmitAt: number
}

interface PersistedJobManifest {
  version: 1
  id: string
  mode: 'live' | 'replay-clip'
  videoRole: Role
  audioRole: Role
  cameraRole: Role | null
  cameraCrop: RoiRect | null
  defaultCameraLayout: RecordingCameraLayout
  durationSeconds: number
  bytes: number
  notice: string | null
  createdAt: number
  tracks: Array<{
    role: Role
    generation: string
    container: 'fmp4' | 'mpegts'
    startSequence: number
    startInSegmentOffset: number
    durationSeconds: number
    segments: CopiedSegment[]
    probe: TrackMediaProbe | null
  }>
}

const DEFAULT_MAX_JOB_BYTES = 12 * 1024 * 1024 * 1024 // 12 GiB
const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024 // 512 MiB
const DEFAULT_MAX_PENDING_COPY_BYTES = 128 * 1024 * 1024 // 128 MiB
const DEFAULT_SEAL_WAIT_MS = 8_000
const MIN_RECORDING_SECONDS = 0.25
const STALE_DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000
const SAFE_SEGMENT_NAME = /^[a-zA-Z0-9._-]{1,128}$/

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function sanitizeRoi(raw: RoiRect | null | undefined): RoiRect | null {
  if (!raw || typeof raw !== 'object') return null
  const { x, y, w, h } = raw
  if (![x, y, w, h].every(v => typeof v === 'number' && Number.isFinite(v))) return null
  if (x < 0 || y < 0 || x >= 1 || y >= 1 || w < 0.02 || h < 0.02) return null
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) }
}

function latestContinuousStartIndex(segments: readonly BufferSegmentSnapshot[]): number {
  for (let i = segments.length - 1; i > 0; i--) {
    if (segments[i]!.discontinuity) return i
  }
  return 0
}

function anchorForRole(anchors: CacheRecordingAnchors | undefined, role: Role): CastRoleAnchor | undefined {
  if (!anchors) return undefined
  if (role === 'official') return anchors.official
  if (role === 'commentary') return anchors.commentary
  return undefined
}

function resolveStartFromAnchor(
  snapshot: BufferRoleSnapshot,
  anchor?: CastRoleAnchor,
): { startSequence: number; startInSegmentOffset: number; waitForSeal: boolean } | null {
  if (snapshot.segments.length === 0) return null
  const contStartIdx = latestContinuousStartIndex(snapshot.segments)
  if (anchor && anchor.generation === snapshot.generation && Number.isSafeInteger(anchor.sequence) && anchor.sequence >= 0) {
    const idx = snapshot.segments.findIndex(seg => seg.sequence === anchor.sequence)
    if (idx >= contStartIdx) {
      const seg = snapshot.segments[idx]!
      const offset = Number.isFinite(anchor.inSegmentOffset) ? clamp(anchor.inSegmentOffset, 0, seg.duration) : 0
      return { startSequence: seg.sequence, startInSegmentOffset: offset, waitForSeal: false }
    }
    const lastSeg = snapshot.segments[snapshot.segments.length - 1]!
    if (anchor.sequence > lastSeg.sequence && anchor.sequence <= lastSeg.sequence + 3) {
      return {
        startSequence: anchor.sequence,
        startInSegmentOffset: Number.isFinite(anchor.inSegmentOffset) ? Math.max(0, anchor.inSegmentOffset) : 0,
        waitForSeal: true,
      }
    }
  }
  const latest = snapshot.segments[snapshot.segments.length - 1]!
  return { startSequence: latest.sequence, startInSegmentOffset: 0, waitForSeal: false }
}

/**
 * Walk backwards from `endAnchor` inside `snapshot.segments` without crossing a discontinuity,
 * returning the maximum continuous history available up to `targetSeconds`.
 */
function measureBackwardHistory(
  snapshot: BufferRoleSnapshot,
  endAnchor?: CastRoleAnchor,
): { endIndex: number; endInSegmentOffset: number; contStartIndex: number; maxSeconds: number } | null {
  if (snapshot.segments.length === 0) return null
  let endIndex = snapshot.segments.length - 1
  let endOffset = snapshot.segments[endIndex]!.duration

  if (endAnchor && endAnchor.generation === snapshot.generation && Number.isSafeInteger(endAnchor.sequence)) {
    const found = snapshot.segments.findIndex(seg => seg.sequence === endAnchor.sequence)
    if (found >= 0) {
      endIndex = found
      const seg = snapshot.segments[found]!
      endOffset = Number.isFinite(endAnchor.inSegmentOffset) ? clamp(endAnchor.inSegmentOffset, 0, seg.duration) : seg.duration
    }
  }

  // Never cross a discontinuity boundary walking backward from endIndex.
  let contStartIndex = endIndex
  while (contStartIndex > 0 && !snapshot.segments[contStartIndex]!.discontinuity) {
    contStartIndex--
  }

  let maxSeconds = endOffset
  for (let i = contStartIndex; i < endIndex; i++) {
    maxSeconds += snapshot.segments[i]!.duration
  }
  return { endIndex, endInSegmentOffset: endOffset, contStartIndex, maxSeconds }
}

/**
 * Select the exact contiguous slice of segments ending at `(endIndex, endInSegmentOffset)`
 * whose span equals `durationSeconds`.
 */
function sliceBackwardSegments(
  snapshot: BufferRoleSnapshot,
  endIndex: number,
  endInSegmentOffset: number,
  contStartIndex: number,
  durationSeconds: number,
): { segments: BufferSegmentSnapshot[]; startInSegmentOffset: number; endInSegmentOffset: number } {
  let remaining = Math.max(0, durationSeconds)
  let startIndex = endIndex
  let startInSegmentOffset = 0

  if (remaining <= endInSegmentOffset) {
    startInSegmentOffset = Math.max(0, endInSegmentOffset - remaining)
    return {
      segments: [snapshot.segments[endIndex]!],
      startInSegmentOffset,
      endInSegmentOffset,
    }
  }

  remaining -= endInSegmentOffset
  while (startIndex > contStartIndex) {
    const prev = snapshot.segments[startIndex - 1]!
    startIndex--
    if (remaining <= prev.duration) {
      startInSegmentOffset = Math.max(0, prev.duration - remaining)
      remaining = 0
      break
    }
    remaining -= prev.duration
  }
  return {
    segments: snapshot.segments.slice(startIndex, endIndex + 1),
    startInSegmentOffset,
    endInSegmentOffset,
  }
}

function renderVodPlaylist(segments: readonly CopiedSegment[]): string {
  const maxDuration = Math.max(1, Math.ceil(Math.max(...segments.map(s => s.duration), 2)))
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${maxDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ]
  let currentInit: string | undefined
  for (const seg of segments) {
    if (seg.initFile && seg.initFile !== currentInit) {
      lines.push(`#EXT-X-MAP:URI="${seg.initFile}"`)
      currentInit = seg.initFile
    }
    lines.push(`#EXTINF:${seg.duration.toFixed(6)},`)
    lines.push(seg.file)
  }
  lines.push('#EXT-X-ENDLIST')
  return lines.join('\n') + '\n'
}

function formatSaveTimestamp(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

async function checkDiskFreeBytes(directory: string): Promise<number | null> {
  if (typeof fs.statfs !== 'function') return null
  try {
    const stat = await fs.statfs(directory)
    const avail = Number(stat.bavail) * Number(stat.bsize)
    return Number.isFinite(avail) && avail >= 0 ? avail : null
  } catch {
    return null
  }
}

const TRANSIENT_FS_ERROR_CODES = new Set(['EBUSY', 'EAGAIN', 'EPERM', 'EMFILE', 'ENFILE', 'EBADF'])
const SEGMENT_COPY_MAX_ATTEMPTS = 4

interface PendingLaunch {
  id: string
  ownerSenderId?: number
  directory: string
  aborted: boolean
  settled: Promise<void>
}

function computeTrackDuration(track: RoleTrackState): number {
  if (track.segments.length === 0) return 0
  const first = track.segments[0]!
  const last = track.segments[track.segments.length - 1]!
  const startTrim = clamp(track.startInSegmentOffset, 0, first.duration)
  let total = 0
  for (const seg of track.segments) total += seg.duration
  let tailTrim = 0
  if (track.stopTargetSequence === last.sequence && track.stopTargetOffset !== null) {
    const clampedEnd = clamp(track.stopTargetOffset, 0, last.duration)
    tailTrim = Math.max(0, last.duration - clampedEnd)
  }
  return Math.max(0, total - startTrim - tailTrim)
}

export class RecordingManager {
  private job: ActiveRecordingJob | null = null
  private pendingLaunch: PendingLaunch | null = null
  private readonly settling = new Set<Promise<void>>()
  private readonly maxJobBytes: number
  private readonly minFreeDiskBytes: number
  private readonly maxPendingCopyBytes: number
  private readonly sealWaitTimeoutMs: number
  private disposed = false

  constructor(private readonly options: RecordingManagerOptions) {
    this.maxJobBytes = options.maxJobBytes ?? DEFAULT_MAX_JOB_BYTES
    this.minFreeDiskBytes = options.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES
    this.maxPendingCopyBytes = options.maxPendingCopyBytes ?? DEFAULT_MAX_PENDING_COPY_BYTES
    this.sealWaitTimeoutMs = options.sealWaitTimeoutMs ?? DEFAULT_SEAL_WAIT_MS
    void this.sweepOrphanJobsOnBoot()
  }

  view(): CacheRecordingJobView | null {
    return this.job ? this.toView(this.job) : null
  }

  hasActiveWork(): boolean {
    return this.job !== null || this.pendingLaunch !== null || this.settling.size > 0
  }

  /**
   * Sweep incomplete or stale recording job directories left behind by a prior crash,
   * and restore at most one valid `ready` draft manifest if present and recent.
   */
  private async sweepOrphanJobsOnBoot(): Promise<void> {
    const jobsRoot = path.resolve(this.options.root, 'recording-jobs')
    const entries = await fs.readdir(jobsRoot, { withFileTypes: true }).catch(() => null)
    if (!entries) return
    const now = Date.now()
    let restored: { dir: string; manifest: PersistedJobManifest } | null = null

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (entry.name === this.job?.id || entry.name === this.pendingLaunch?.id) continue
      const dir = path.join(jobsRoot, entry.name)
      const manifestPath = path.join(dir, 'manifest.json')
      let parsed: PersistedJobManifest | null = null
      try {
        const raw = await fs.readFile(manifestPath, 'utf8')
        const candidate = JSON.parse(raw) as PersistedJobManifest
        if (
          candidate
          && candidate.version === 1
          && typeof candidate.id === 'string'
          && candidate.id === entry.name
          && Array.isArray(candidate.tracks)
          && candidate.tracks.length > 0
          && candidate.durationSeconds >= MIN_RECORDING_SECONDS
          && now - candidate.createdAt <= STALE_DRAFT_MAX_AGE_MS
        ) {
          parsed = candidate
        }
      } catch {
        parsed = null
      }

      if (!parsed) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
        continue
      }

      if (!restored || parsed.createdAt > restored.manifest.createdAt) {
        if (restored) await fs.rm(restored.dir, { recursive: true, force: true }).catch(() => {})
        restored = { dir, manifest: parsed }
      } else {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }

    if (restored && !this.disposed && !this.job && !this.pendingLaunch) {
      const m = restored.manifest
      const tracks = new Map<Role, RoleTrackState>()
      for (const item of m.tracks) {
        const roleDir = path.join(restored.dir, item.role)
        tracks.set(item.role, {
          role: item.role,
          generation: item.generation,
          container: item.container,
          directory: roleDir,
          startSequence: item.startSequence,
          startInSegmentOffset: item.startInSegmentOffset,
          stopTargetSequence: null,
          stopTargetOffset: null,
          enqueuedSequences: new Set(item.segments.map(s => s.sequence)),
          copiedInits: new Set(item.segments.map(s => s.initFile).filter((x): x is string => Boolean(x))),
          segments: item.segments,
          discontinued: false,
          endedReason: null,
          durationSeconds: item.durationSeconds,
          playlistPath: path.join(roleDir, 'index.m3u8'),
          probe: item.probe,
        })
      }
      this.job = {
        id: m.id,
        mode: m.mode,
        directory: restored.dir,
        phase: 'ready',
        videoRole: m.videoRole,
        audioRole: m.audioRole,
        cameraRole: m.cameraRole,
        cameraCrop: m.cameraCrop,
        defaultCameraLayout: normalizeRecordingCameraLayout(m.defaultCameraLayout, m.defaultCameraLayout.enabled),
        tracks,
        bytes: m.bytes,
        pendingCopyBytes: 0,
        notice: m.notice ?? '已恢复上次未导出的录屏素材，可继续预览或导出',
        exportProgress: null,
        createdAt: m.createdAt,
        copyChain: Promise.resolve(),
        unsubscribeSnapshots: null,
        sealWaiters: new Set(),
        previewAbort: null,
        exportAbort: null,
        finalizingPromise: null,
        cleanupPromise: null,
        disposed: false,
        lastProgressEmitAt: 0,
      }
      this.emitChange()
    }
  }

  private assertCanBegin(): void {
    if (this.disposed || !this.options.isCaptureEnabled()) throw new RecordingError('disabled')
    if (this.options.isShuttingDown()) throw new RecordingError('cancelled')
    if (this.job || this.pendingLaunch || this.options.hasOtherActiveCapture()) throw new RecordingError('capture-busy')
  }

  private assertLaunchStillAlive(launch: PendingLaunch): void {
    if (launch.aborted || this.disposed || !this.options.isCaptureEnabled() || this.options.isShuttingDown()) {
      throw new RecordingError('cancelled')
    }
  }

  private resolveCaptureRoles(
    prefs: RecordingPreferences,
    cameraCrop: RoiRect | null,
  ): {
    videoRole: Role
    audioRole: Role
    cameraRole: Role | null
    rolesToCapture: Role[]
    snapshots: Map<Role, BufferRoleSnapshot>
  } {
    const officialSnap = this.options.bufferSource.snapshot('official')
    const commentarySnap = this.options.bufferSource.snapshot('commentary')
    const hasOfficial = Boolean(officialSnap && officialSnap.segments.length > 0)
    const hasCommentary = Boolean(commentarySnap && commentarySnap.segments.length > 0)

    if (!hasOfficial && !hasCommentary) {
      throw new RecordingError('buffer-unavailable')
    }

    const snapshots = new Map<Role, BufferRoleSnapshot>()
    if (hasOfficial) snapshots.set('official', officialSnap!)
    if (hasCommentary) snapshots.set('commentary', commentarySnap!)

    if (hasOfficial && hasCommentary) {
      const videoRole = prefs.videoSource
      const audioRole = prefs.audioSource
      const cameraRole = videoRole === 'official' && cameraCrop !== null ? 'commentary' : null
      return {
        videoRole,
        audioRole,
        cameraRole,
        rolesToCapture: ['official', 'commentary'],
        snapshots,
      }
    }

    const onlyRole: Role = hasOfficial ? 'official' : 'commentary'
    return {
      videoRole: onlyRole,
      audioRole: onlyRole,
      cameraRole: null,
      rolesToCapture: [onlyRole],
      snapshots,
    }
  }

  async startRecording(input: StartCacheRecordingInput, ownerSenderId?: number): Promise<CacheRecordingJobView> {
    this.assertCanBegin()
    const prefs = normalizeRecordingPreferences({ ...this.options.getPreferences(), ...(input.preferences ?? {}) })
    const crop = sanitizeRoi(input.cameraCrop)
    const { videoRole, audioRole, cameraRole, rolesToCapture, snapshots } = this.resolveCaptureRoles(prefs, crop)

    const id = randomUUID()
    const resolvedStarts = new Map<Role, { startSequence: number; startInSegmentOffset: number }>()
    const initialLeases: BufferFileLease[] = []
    let directory: string | null = null
    let launch: PendingLaunch | null = null
    let resolveSettled: () => void = () => {}

    try {
      // Resolve start anchors and pin initial segments synchronously before any async I/O.
      for (const role of rolesToCapture) {
        const snap = snapshots.get(role)!
        const resolved = resolveStartFromAnchor(snap, anchorForRole(input.anchors, role))
        if (!resolved) {
          throw new RecordingError('buffer-unavailable')
        }
        resolvedStarts.set(role, resolved)
        const uris: string[] = []
        for (const seg of snap.segments) {
          if (seg.sequence < resolved.startSequence) continue
          uris.push(seg.uri)
          if (seg.init) uris.push(seg.init)
        }
        if (uris.length > 0) {
          initialLeases.push(this.options.bufferSource.acquireFileLease(snap.directory, uris))
        }
      }

      directory = privateDirectory(this.options.root, path.join(this.options.root, 'recording-jobs', id))
      const settled = new Promise<void>(resolve => { resolveSettled = resolve })
      launch = {
        id,
        ownerSenderId,
        directory,
        aborted: false,
        settled,
      }
      this.pendingLaunch = launch
      void this.trackSettlement(settled)

      const freeBytes = await checkDiskFreeBytes(directory)
      this.assertLaunchStillAlive(launch)
      if (freeBytes !== null && freeBytes < this.minFreeDiskBytes) {
        throw new RecordingError('disk-full')
      }

      const tracks = new Map<Role, RoleTrackState>()
      for (const role of rolesToCapture) {
        const snap = snapshots.get(role)!
        const resolved = resolvedStarts.get(role)!
        const roleDir = path.join(directory, role)
        await fs.mkdir(roleDir, { recursive: true, mode: 0o700 })
        this.assertLaunchStillAlive(launch)
        const container = segmentContainer(snap.segments[snap.segments.length - 1]!)
        tracks.set(role, {
          role,
          generation: snap.generation,
          container,
          directory: roleDir,
          startSequence: resolved.startSequence,
          startInSegmentOffset: resolved.startInSegmentOffset,
          stopTargetSequence: null,
          stopTargetOffset: null,
          enqueuedSequences: new Set(),
          copiedInits: new Set(),
          segments: [],
          discontinued: false,
          endedReason: null,
          durationSeconds: 0,
          playlistPath: path.join(roleDir, 'index.m3u8'),
          probe: null,
        })
      }

      this.assertLaunchStillAlive(launch)
      const defaultLayout = defaultLayoutFromCameraWindow(
        input.cameraWindow,
        Boolean(prefs.includeCamera && cameraRole !== null),
      )

      const job: ActiveRecordingJob = {
        id,
        mode: 'live',
        directory,
        ownerSenderId,
        phase: 'recording',
        videoRole,
        audioRole,
        cameraRole,
        cameraCrop: cameraRole ? crop : null,
        defaultCameraLayout: defaultLayout,
        tracks,
        bytes: 0,
        pendingCopyBytes: 0,
        notice: null,
        exportProgress: null,
        createdAt: Date.now(),
        copyChain: Promise.resolve(),
        unsubscribeSnapshots: null,
        sealWaiters: new Set(),
        previewAbort: null,
        exportAbort: null,
        finalizingPromise: null,
        cleanupPromise: null,
        disposed: false,
        lastProgressEmitAt: 0,
      }
      if (this.pendingLaunch === launch) this.pendingLaunch = null
      this.job = job

      // Subscribe BEFORE ingesting snapshots so a synchronous auto-finalize triggered by a
      // generation switch or discontinuity can immediately unsubscribe without leaking listeners.
      job.unsubscribeSnapshots = this.options.bufferSource.subscribeSnapshots((role, snap) => {
        if (this.job !== job || job.disposed) return
        if (!job.tracks.has(role)) return
        this.ingestSnapshot(job, role, snap)
        this.wakeSealWaiters(job)
      })

      // Immediately enqueue already-sealed segments >= startSequence (both initial snapshot and any newly sealed segments).
      for (const role of rolesToCapture) {
        this.ingestSnapshot(job, role, snapshots.get(role)!)
        const latest = this.options.bufferSource.snapshot(role)
        if (latest) this.ingestSnapshot(job, role, latest)
      }

      if (job.phase !== 'recording' || job.disposed || this.job !== job) {
        job.unsubscribeSnapshots?.()
        job.unsubscribeSnapshots = null
      }

      this.emitChange()
      return this.toView(job)
    } catch (error) {
      if (launch && this.pendingLaunch === launch) this.pendingLaunch = null
      if (this.job?.id === id) {
        this.job.disposed = true
        this.job.unsubscribeSnapshots?.()
        this.job.unsubscribeSnapshots = null
        this.job = null
      }
      if (directory) {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
      }
      throw error instanceof RecordingError ? error : new RecordingError('recording-failed')
    } finally {
      for (const lease of initialLeases) lease.release()
      if (launch && this.pendingLaunch === launch) this.pendingLaunch = null
      resolveSettled()
    }
  }

  async createReplayClip(input: CreateReplayClipInput, ownerSenderId?: number): Promise<CacheRecordingJobView> {
    this.assertCanBegin()
    const requestedSeconds = input.seconds === 30 || input.seconds === 180 ? input.seconds : 60
    const prefs = normalizeRecordingPreferences({ ...this.options.getPreferences(), ...(input.preferences ?? {}) })
    const crop = sanitizeRoi(input.cameraCrop)
    const { videoRole, audioRole, cameraRole, rolesToCapture, snapshots } = this.resolveCaptureRoles(prefs, crop)

    // Measure continuous backward history across all captured roles and take the intersection.
    const histories = new Map<Role, NonNullable<ReturnType<typeof measureBackwardHistory>>>()
    let availableSeconds = requestedSeconds
    for (const role of rolesToCapture) {
      const snap = snapshots.get(role)!
      const hist = measureBackwardHistory(snap, anchorForRole(input.anchors, role))
      if (!hist || hist.maxSeconds < MIN_RECORDING_SECONDS) {
        throw new RecordingError('buffer-unavailable', '当前回看缓存时长不足，无法截取片段')
      }
      histories.set(role, hist)
      availableSeconds = Math.min(availableSeconds, hist.maxSeconds)
    }

    if (availableSeconds < MIN_RECORDING_SECONDS) {
      throw new RecordingError('buffer-unavailable', '当前回看缓存时长不足，无法截取片段')
    }

    const id = randomUUID()
    const leases: BufferFileLease[] = []
    const slices = new Map<Role, {
      snap: BufferRoleSnapshot
      segments: BufferSegmentSnapshot[]
      startInSegmentOffset: number
      endInSegmentOffset: number
    }>()
    let directory: string | null = null
    let launch: PendingLaunch | null = null
    let resolveSettled: () => void = () => {}

    try {
      // Acquire leases synchronously for EVERY needed segment and init file inside try/finally
      // BEFORE privateDirectory() or any async I/O so failures never leak buffer leases.
      for (const role of rolesToCapture) {
        const snap = snapshots.get(role)!
        const hist = histories.get(role)!
        const sliced = sliceBackwardSegments(
          snap,
          hist.endIndex,
          hist.endInSegmentOffset,
          hist.contStartIndex,
          availableSeconds,
        )
        const uris: string[] = []
        for (const seg of sliced.segments) {
          uris.push(seg.uri)
          if (seg.init) uris.push(seg.init)
        }
        leases.push(this.options.bufferSource.acquireFileLease(snap.directory, uris))
        slices.set(role, { snap, ...sliced })
      }

      directory = privateDirectory(this.options.root, path.join(this.options.root, 'recording-jobs', id))
      const settled = new Promise<void>(resolve => { resolveSettled = resolve })
      launch = {
        id,
        ownerSenderId,
        directory,
        aborted: false,
        settled,
      }
      this.pendingLaunch = launch
      void this.trackSettlement(settled)

      const freeBytes = await checkDiskFreeBytes(directory)
      this.assertLaunchStillAlive(launch)
      if (freeBytes !== null && freeBytes < this.minFreeDiskBytes) {
        throw new RecordingError('disk-full')
      }

      const tracks = new Map<Role, RoleTrackState>()
      const notice = availableSeconds < requestedSeconds - 1
        ? `当前回看缓存不足，已截取最近 ${formatShortChineseDuration(availableSeconds)}`
        : null

      const defaultLayout = defaultLayoutFromCameraWindow(
        input.cameraWindow,
        Boolean(prefs.includeCamera && cameraRole !== null),
      )

      // Keep launch registered as `pendingLaunch` throughout directory creation, segment copy,
      // probing, and manifest write so cancelAll()/releaseSender() always wait until all writes
      // exit, all leases release, and the directory is completely removed before returning.
      const job: ActiveRecordingJob = {
        id,
        mode: 'replay-clip',
        directory,
        ownerSenderId,
        phase: 'finalizing',
        videoRole,
        audioRole,
        cameraRole,
        cameraCrop: cameraRole ? crop : null,
        defaultCameraLayout: defaultLayout,
        tracks,
        bytes: 0,
        pendingCopyBytes: 0,
        notice,
        exportProgress: null,
        createdAt: Date.now(),
        copyChain: Promise.resolve(),
        unsubscribeSnapshots: null,
        sealWaiters: new Set(),
        previewAbort: null,
        exportAbort: null,
        finalizingPromise: null,
        cleanupPromise: null,
        disposed: false,
        lastProgressEmitAt: 0,
      }
      const isCancelled = () => Boolean(launch?.aborted || this.disposed || !this.options.isCaptureEnabled() || this.options.isShuttingDown())

      for (const role of rolesToCapture) {
        const entry = slices.get(role)!
        const roleDir = path.join(directory, role)
        await fs.mkdir(roleDir, { recursive: true, mode: 0o700 })
        this.assertLaunchStillAlive(launch)
        const container = segmentContainer(entry.segments[0]!)
        const track: RoleTrackState = {
          role,
          generation: entry.snap.generation,
          container,
          directory: roleDir,
          startSequence: entry.segments[0]!.sequence,
          startInSegmentOffset: entry.startInSegmentOffset,
          stopTargetSequence: entry.segments[entry.segments.length - 1]!.sequence,
          stopTargetOffset: entry.endInSegmentOffset,
          enqueuedSequences: new Set(entry.segments.map(s => s.sequence)),
          copiedInits: new Set(),
          segments: [],
          discontinued: false,
          endedReason: null,
          durationSeconds: availableSeconds,
          playlistPath: path.join(roleDir, 'index.m3u8'),
          probe: null,
        }
        tracks.set(role, track)

        for (const seg of entry.segments) {
          this.assertLaunchStillAlive(launch)
          await this.copySegmentWithRetry(job, track, entry.snap.directory, seg, isCancelled)
        }
      }

      // Recompute exact head- and tail-trimmed common duration across all captured tracks.
      let minDuration = Number.POSITIVE_INFINITY
      for (const track of job.tracks.values()) {
        track.segments.sort((a, b) => a.sequence - b.sequence)
        if (track.segments.length === 0) {
          throw new RecordingError('recording-failed', '回看片段复制为空')
        }
        track.startInSegmentOffset = clamp(track.startInSegmentOffset, 0, track.segments[0]!.duration)
        track.durationSeconds = computeTrackDuration(track)
        minDuration = Math.min(minDuration, track.durationSeconds)
      }
      if (!Number.isFinite(minDuration) || minDuration < MIN_RECORDING_SECONDS) {
        throw new RecordingError('recording-failed', '回看片段时长不足 0.3 秒')
      }
      for (const track of job.tracks.values()) {
        track.durationSeconds = minDuration
      }

      this.assertLaunchStillAlive(launch)
      await this.sealPlaylistsAndProbe(job)
      this.assertLaunchStillAlive(launch)
      job.phase = 'ready'
      await this.persistManifest(job)
      this.assertLaunchStillAlive(launch)

      if (this.pendingLaunch === launch) this.pendingLaunch = null
      this.job = job
      this.emitChange()
      return this.toView(job)
    } catch (error) {
      if (launch && this.pendingLaunch === launch) this.pendingLaunch = null
      if (this.job?.id === id) {
        this.job.disposed = true
        this.job = null
        this.emitChange()
      }
      if (directory) {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
      }
      throw error instanceof RecordingError ? error : new RecordingError('recording-failed', error instanceof Error ? error.message : undefined)
    } finally {
      for (const lease of leases) lease.release()
      if (launch && this.pendingLaunch === launch) this.pendingLaunch = null
      resolveSettled()
    }
  }

  async stopRecording(input: StopCacheRecordingInput, ownerSenderId?: number): Promise<CacheRecordingJobView> {
    const job = this.requireJob(input.id, ownerSenderId)
    if (job.finalizingPromise) return job.finalizingPromise
    if (job.phase === 'ready') return this.toView(job)
    if (job.phase !== 'recording') throw new RecordingError('invalid-arguments')

    const task = this.finalizeLiveRecording(job, input.anchors)
    job.finalizingPromise = task
    void this.trackSettlement(task.then(() => undefined, () => undefined))
    return task
  }

  private async finalizeLiveRecording(
    job: ActiveRecordingJob,
    stopAnchors?: CacheRecordingAnchors,
    autoReason?: string,
  ): Promise<CacheRecordingJobView> {
    job.phase = 'finalizing'
    if (autoReason && !job.notice) job.notice = autoReason
    this.emitChange()

    try {
      // Freeze target stop sequence per role so we wait only for the exact in-flight segment, never chasing live edge.
      const waitRoles: Role[] = []
      for (const [role, track] of job.tracks) {
        if (track.discontinued) continue
        const anchor = anchorForRole(stopAnchors, role)
        const currentSnap = this.options.bufferSource.snapshot(role)
        if (
          anchor
          && anchor.generation === track.generation
          && Number.isSafeInteger(anchor.sequence)
          && anchor.sequence >= track.startSequence
        ) {
          track.stopTargetSequence = anchor.sequence
          track.stopTargetOffset = Number.isFinite(anchor.inSegmentOffset) ? Math.max(0, anchor.inSegmentOffset) : null
          const alreadyEnqueued = track.enqueuedSequences.has(anchor.sequence)
          if (!alreadyEnqueued && !track.discontinued && currentSnap && currentSnap.generation === track.generation) {
            waitRoles.push(role)
          }
        } else if (currentSnap && currentSnap.generation === track.generation && currentSnap.segments.length > 0) {
          this.ingestSnapshot(job, role, currentSnap)
          const lastCopied = track.segments[track.segments.length - 1]
          const lastEnqueued = Math.max(...track.enqueuedSequences, -1)
          if (lastEnqueued >= track.startSequence) {
            track.stopTargetSequence = lastEnqueued
          } else if (lastCopied) {
            track.stopTargetSequence = lastCopied.sequence
          }
        }
      }

      if (waitRoles.length > 0 && !job.disposed) {
        await this.waitForTargetSeals(job, waitRoles, this.sealWaitTimeoutMs)
      }

      // Stop listening to new segments and drain any in-flight copies.
      job.unsubscribeSnapshots?.()
      job.unsubscribeSnapshots = null
      await job.copyChain

      if (job.disposed || this.job !== job) throw new RecordingError('cancelled')

      // Trim segments to the contiguous prefix in [startSequence .. stopTargetSequence] and compute exact aligned duration.
      let minDuration = Number.POSITIVE_INFINITY
      for (const track of job.tracks.values()) {
        track.segments.sort((a, b) => a.sequence - b.sequence)
        const bounded = track.segments.filter(seg =>
          seg.sequence >= track.startSequence
          && (track.stopTargetSequence === null || seg.sequence <= track.stopTargetSequence),
        )
        const contiguous: CopiedSegment[] = []
        let expectedSeq = track.startSequence
        for (const seg of bounded) {
          if (seg.sequence !== expectedSeq) break
          contiguous.push(seg)
          expectedSeq += 1
        }
        if (track.endedReason && !job.notice) {
          job.notice = track.endedReason
        }
        if (contiguous.length < bounded.length && !job.notice) {
          job.notice = track.endedReason ?? '缓存分段读取失败，已自动停止并保留此前连续片段'
        }
        track.segments = contiguous
        if (track.segments.length === 0) {
          throw new RecordingError('recording-failed', '录屏时长过短，尚未捕获完整画面分段')
        }
        const first = track.segments[0]!
        const last = track.segments[track.segments.length - 1]!
        if (track.stopTargetSequence !== null && last.sequence < track.stopTargetSequence) {
          track.stopTargetSequence = last.sequence
          track.stopTargetOffset = null
        }
        track.startInSegmentOffset = clamp(track.startInSegmentOffset, 0, first.duration)
        track.durationSeconds = computeTrackDuration(track)
        minDuration = Math.min(minDuration, track.durationSeconds)
      }

      if (!Number.isFinite(minDuration) || minDuration < MIN_RECORDING_SECONDS) {
        throw new RecordingError('recording-failed', '录屏时长不足 0.3 秒，录制已取消')
      }

      for (const track of job.tracks.values()) {
        track.durationSeconds = minDuration
      }

      await this.sealPlaylistsAndProbe(job)
      job.phase = 'ready'
      await this.persistManifest(job)
      this.emitChange()
      return this.toView(job)
    } catch (error) {
      job.unsubscribeSnapshots?.()
      job.unsubscribeSnapshots = null
      if (this.job === job) this.job = null
      job.disposed = true
      await this.cleanupJobDirectory(job)
      this.emitChange()
      throw error instanceof RecordingError ? error : new RecordingError('recording-failed', error instanceof Error ? error.message : undefined)
    } finally {
      job.finalizingPromise = null
    }
  }

  async getPreviewFrames(id: string, timeSeconds: number, ownerSenderId?: number): Promise<PreviewFramesResponse> {
    const job = this.requireJob(id, ownerSenderId)
    if (job.phase !== 'ready') throw new RecordingError('invalid-arguments', '当前任务尚未进入预览状态')
    const videoTrack = job.tracks.get(job.videoRole)
    if (!videoTrack || !videoTrack.probe) throw new RecordingError('recording-failed')

    job.previewAbort?.abort()
    const abort = new AbortController()
    job.previewAbort = abort
    const ffmpegPath = await this.options.ffmpegPath()
    const clampedTime = clamp(Number.isFinite(timeSeconds) ? timeSeconds : 0, 0, Math.max(0, videoTrack.durationSeconds - 0.05))

    const mainPromise = extractPreviewFrame({
      ffmpegPath,
      playlistPath: videoTrack.playlistPath,
      seekSeconds: videoTrack.startInSegmentOffset + clampedTime,
      sourceWidth: videoTrack.probe.width,
      sourceHeight: videoTrack.probe.height,
      maxWidth: 960,
      signal: abort.signal,
    })

    const cameraTrack = job.cameraRole ? job.tracks.get(job.cameraRole) ?? null : null
    const cameraPromise = (cameraTrack && cameraTrack.probe && job.cameraCrop)
      ? this.extractCroppedCameraPreview(
          ffmpegPath,
          cameraTrack,
          job.cameraCrop,
          clampedTime,
          abort.signal,
        ).catch(() => null)
      : Promise.resolve(null)

    const [main, camera] = await Promise.all([mainPromise, cameraPromise])
    return { timeSeconds: clampedTime, main, camera }
  }

  private async extractCroppedCameraPreview(
    ffmpegPath: string,
    track: RoleTrackState,
    crop: RoiRect,
    timeSeconds: number,
    signal: AbortSignal,
  ): Promise<PreviewFrameResult | null> {
    if (!track.probe) return null
    const cropPx = computeSafeCropPixels(crop, track.probe.width, track.probe.height)
    if (!cropPx) return null
    const sar = Number.isFinite(track.probe.sar) && track.probe.sar > 0 ? track.probe.sar : 1
    const displayW = cropPx.width * sar
    const displayH = cropPx.height
    const scale = Math.min(1, 480 / displayW, 480 / displayH)
    const outW = Math.max(2, Math.floor((displayW * scale) / 2) * 2)
    const outH = Math.max(2, Math.floor((displayH * scale) / 2) * 2)
    const expectedBytes = outW * outH * 4
    const seek = Math.max(0, track.startInSegmentOffset + timeSeconds)

    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-protocol_whitelist', 'file',
      '-ss', seek.toFixed(3),
      '-i', track.playlistPath,
      '-frames:v', '1',
      '-vf', `crop=${cropPx.width}:${cropPx.height}:${cropPx.x}:${cropPx.y},scale=${outW}:${outH}:flags=bilinear,setsar=1`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      'pipe:1',
    ]

    const bytes = await new Promise<Buffer>((resolve, reject) => {
      if (signal.aborted) { reject(new Error('aborted')); return }
      const child = spawn(ffmpegPath, args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: cleanProxyEnvironment(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = () => {
        void killProcessTree(child).catch(() => {})
        done(() => reject(new Error('aborted')))
      }
      const timer = setTimeout(() => {
        void killProcessTree(child).catch(() => {})
        done(() => reject(new Error('timeout')))
      }, 10_000)
      signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total <= expectedBytes) chunks.push(chunk)
        else {
          const overflow = total - expectedBytes
          if (chunk.length > overflow) chunks.push(chunk.subarray(0, chunk.length - overflow))
        }
      })
      child.once('error', err => done(() => reject(err)))
      child.once('close', code => {
        const merged = Buffer.concat(chunks)
        if (code === 0 && merged.length >= expectedBytes) done(() => resolve(merged.subarray(0, expectedBytes)))
        else done(() => reject(new Error(`camera preview failed (${code})`)))
      })
    })
    return { width: outW, height: outH, rgba: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) }
  }

  async exportRecording(
    id: string,
    rawOverrides: Partial<RecordingExportOverrides>,
    ownerSenderId?: number,
  ): Promise<CacheExportResult> {
    const job = this.requireJob(id, ownerSenderId)
    if (job.phase !== 'ready') throw new RecordingError('capture-busy', '当前任务不可导出')

    const prefs = this.options.getPreferences()
    const overrides: RecordingExportOverrides = {
      quality: rawOverrides.quality === 'balanced' || rawOverrides.quality === 'compact' ? rawOverrides.quality : 'high',
      resolution: rawOverrides.resolution === '1080p' || rawOverrides.resolution === '720p' ? rawOverrides.resolution : 'source',
      fps: rawOverrides.fps === '60' || rawOverrides.fps === '30' ? rawOverrides.fps : 'source',
      camera: normalizeRecordingCameraLayout(rawOverrides.camera ?? job.defaultCameraLayout, job.defaultCameraLayout.enabled),
    }

    const videoTrack = job.tracks.get(job.videoRole)
    const audioTrack = job.tracks.get(job.audioRole)
    const cameraTrack = job.cameraRole ? job.tracks.get(job.cameraRole) ?? null : null
    if (!videoTrack?.probe || !audioTrack?.probe) throw new RecordingError('recording-failed')

    job.previewAbort?.abort()
    job.previewAbort = null
    const abort = new AbortController()
    job.exportAbort = abort
    job.phase = 'exporting'
    job.exportProgress = { percent: 0, encodedSeconds: 0, totalSeconds: videoTrack.durationSeconds, lossless: false }
    this.emitChange()

    const tempOutput = containedPath(job.directory, path.join(job.directory, 'export-output.mp4'))
    const run = (async (): Promise<CacheExportResult> => {
      try {
        await fs.rm(tempOutput, { force: true }).catch(() => {})
        const [ffmpegPath, ffprobePath] = await Promise.all([this.options.ffmpegPath(), this.options.ffprobePath()])
        const exported = await runRecordingExport({
          ffmpegPath,
          ffprobePath,
          signal: abort.signal,
          plan: {
            workDir: job.directory,
            videoPlaylistPath: videoTrack.playlistPath,
            videoContainer: videoTrack.container,
            videoStartOffset: videoTrack.startInSegmentOffset,
            videoProbe: videoTrack.probe!,
            audioPlaylistPath: audioTrack.playlistPath,
            audioContainer: audioTrack.container,
            audioStartOffset: audioTrack.startInSegmentOffset,
            audioProbe: audioTrack.probe!,
            sameInput: job.videoRole === job.audioRole,
            ...(cameraTrack?.probe ? {
              cameraPlaylistPath: cameraTrack.playlistPath,
              cameraStartOffset: cameraTrack.startInSegmentOffset,
              cameraProbe: cameraTrack.probe,
            } : {}),
            cameraCrop: job.cameraCrop,
            durationSeconds: videoTrack.durationSeconds,
            overrides,
            outputPath: tempOutput,
          },
          onProgress: (progress) => {
            if (job.disposed || this.job !== job || job.phase !== 'exporting') return
            job.exportProgress = progress
            const now = Date.now()
            if (progress.percent === 100 || now - job.lastProgressEmitAt >= 180) {
              job.lastProgressEmitAt = now
              this.emitChange()
            }
          },
        })

        if (abort.signal.aborted || job.disposed || this.job !== job) {
          throw new RecordingError('cancelled')
        }

        const stat = await fs.stat(tempOutput)
        if (!stat.isFile() || stat.size < 16) throw new RecordingError('recording-failed', '导出文件为空')

        job.phase = 'saving'
        job.exportProgress = {
          percent: 100,
          encodedSeconds: videoTrack.durationSeconds,
          totalSeconds: videoTrack.durationSeconds,
          lossless: exported.lossless,
        }
        this.emitChange()

        const defaultName = `Fy1Sync-录屏-${formatSaveTimestamp()}.mp4`
        let destination: string | null = null
        if (prefs.saveMode === 'directory' && prefs.saveDirectory && path.isAbsolute(prefs.saveDirectory)) {
          const dirStat = await fs.lstat(prefs.saveDirectory).catch(() => null)
          if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
            destination = await this.uniqueDestinationPath(prefs.saveDirectory, defaultName)
          }
        }
        if (!destination) {
          destination = await this.options.chooseDestination(defaultName)
        }
        if (!destination) {
          // User cancelled save dialog -> keep recorded raw material ready for retry!
          await fs.rm(tempOutput, { force: true }).catch(() => {})
          if (!job.disposed && this.job === job) {
            job.phase = 'ready'
            job.exportProgress = null
            job.exportAbort = null
            this.emitChange()
          }
          return { status: 'cancelled', path: null, lossless: exported.lossless }
        }

        await this.options.saveFileAtomically(tempOutput, destination, stat.size, () => {
          if (abort.signal.aborted || job.disposed || this.job !== job) throw new RecordingError('cancelled')
        })

        // Saved successfully -> clean up the temporary recording job directory.
        if (this.job === job) this.job = null
        job.disposed = true
        job.exportAbort = null
        await this.cleanupJobDirectory(job)
        this.emitChange()
        return { status: 'saved', path: destination, lossless: exported.lossless }
      } catch (error) {
        await fs.rm(tempOutput, { force: true }).catch(() => {})
        if (!job.disposed && this.job === job) {
          job.phase = 'ready'
          job.exportProgress = null
          job.exportAbort = null
          this.emitChange()
        }
        if (abort.signal.aborted || (error instanceof RecordingError && error.code === 'cancelled')) {
          return { status: 'cancelled', path: null }
        }
        throw error instanceof RecordingError
          ? error
          : new RecordingError('recording-failed', error instanceof Error ? error.message : '导出视频失败')
      }
    })()

    void this.trackSettlement(run.then(() => undefined, () => undefined))
    return run
  }

  async cancelExport(id: string, ownerSenderId?: number): Promise<{ cancelled: boolean }> {
    const job = this.job
    if (!job || job.id !== id || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      return { cancelled: false }
    }
    if (job.phase !== 'exporting' && job.phase !== 'saving') return { cancelled: false }
    job.exportAbort?.abort()
    return { cancelled: true }
  }

  async discardJob(id: string, ownerSenderId?: number): Promise<{ discarded: boolean }> {
    const job = this.job
    if (!job || job.id !== id || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      return { discarded: false }
    }
    await this.abortAndCleanup(job)
    return { discarded: true }
  }

  async releaseSender(senderId: number): Promise<boolean> {
    let released = false
    const pending = this.pendingLaunch
    if (pending && pending.ownerSenderId === senderId) {
      pending.aborted = true
      released = true
      await pending.settled.catch(() => {})
    }
    if (this.job && this.job.ownerSenderId === senderId) {
      await this.abortAndCleanup(this.job)
      released = true
    }
    return released
  }

  async cancelAll(): Promise<boolean> {
    const pending = this.pendingLaunch
    const hadWork = this.job !== null || pending !== null || this.settling.size > 0
    if (pending) {
      pending.aborted = true
    }
    if (this.job) {
      await this.abortAndCleanup(this.job)
    }
    if (pending) {
      await pending.settled.catch(() => {})
    }
    await Promise.all([...this.settling].map(p => p.catch(() => {})))
    return hadWork
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.cancelAll()
  }

  private async abortAndCleanup(job: ActiveRecordingJob): Promise<void> {
    job.disposed = true
    job.unsubscribeSnapshots?.()
    job.unsubscribeSnapshots = null
    job.previewAbort?.abort()
    job.exportAbort?.abort()
    this.wakeSealWaiters(job)
    if (this.job === job) this.job = null
    this.emitChange()
    await this.trackSettlement((async () => {
      await job.copyChain.catch(() => {})
      await this.cleanupJobDirectory(job)
    })())
  }

  private ingestSnapshot(job: ActiveRecordingJob, role: Role, snap: BufferRoleSnapshot | null): void {
    if (job.disposed || (job.phase !== 'recording' && job.phase !== 'finalizing')) return
    const track = job.tracks.get(role)
    if (!track || track.discontinued) return

    if (!snap || snap.generation !== track.generation) {
      track.discontinued = true
      track.endedReason = '检测到片源切换或清晰度变更，已自动停止并保留前段录屏'
      if (job.phase === 'recording') {
        void this.triggerAutoFinalize(job, track.endedReason)
      }
      return
    }

    for (const seg of snap.segments) {
      if (seg.sequence < track.startSequence) continue
      if (track.stopTargetSequence !== null && seg.sequence > track.stopTargetSequence) break
      if (seg.sequence > track.startSequence && seg.discontinuity) {
        track.discontinued = true
        track.endedReason = '检测到直播断流重连，已自动停止并保留断流前的录屏'
        if (job.phase === 'recording') {
          void this.triggerAutoFinalize(job, track.endedReason)
        }
        break
      }
      if (track.enqueuedSequences.has(seg.sequence)) continue
      track.enqueuedSequences.add(seg.sequence)
      this.enqueueSegmentCopy(job, track, snap.directory, seg)
    }
  }

  private enqueueSegmentCopy(
    job: ActiveRecordingJob,
    track: RoleTrackState,
    sourceDir: string,
    seg: BufferSegmentSnapshot,
  ): void {
    const uris = seg.init ? [seg.uri, seg.init] : [seg.uri]
    const lease = this.options.bufferSource.acquireFileLease(sourceDir, uris)
    const estimatedBytes = 2 * 1024 * 1024
    if (job.pendingCopyBytes + estimatedBytes > this.maxPendingCopyBytes) {
      lease.release()
      if (job.phase === 'recording') {
        void this.triggerAutoFinalize(job, '磁盘写入过慢，已自动停止并保留已录片段')
      }
      return
    }
    job.pendingCopyBytes += estimatedBytes

    const task = job.copyChain.then(async () => {
      try {
        if (job.disposed || this.job !== job) return
        if (track.discontinued && track.stopTargetSequence !== null && seg.sequence > track.stopTargetSequence) {
          return
        }
        if (job.bytes >= this.maxJobBytes) {
          if (job.phase === 'recording') void this.triggerAutoFinalize(job, '已达到单次录屏容量上限，已保留已录片段')
          return
        }
        if (track.segments.length % 15 === 0) {
          const free = await checkDiskFreeBytes(job.directory)
          if (free !== null && free < this.minFreeDiskBytes) {
            if (job.phase === 'recording') void this.triggerAutoFinalize(job, '磁盘剩余空间不足，已自动停止并保留已录片段')
            return
          }
        }
        await this.copySegmentWithRetry(job, track, sourceDir, seg)
        const now = Date.now()
        if (job.phase === 'recording' && now - job.lastProgressEmitAt >= 500) {
          job.lastProgressEmitAt = now
          this.emitChange()
        }
      } catch (caught) {
        if (job.disposed || this.job !== job) return
        const code = (caught as NodeJS.ErrnoException | null)?.code
        const reason = code === 'ENOSPC'
          ? '磁盘剩余空间不足，已自动停止并保留已录片段'
          : '缓存分段读取失败，已自动停止并保留此前连续片段'
        track.discontinued = true
        track.endedReason = reason
        if (!job.notice) job.notice = reason
        const cappedStop = seg.sequence - 1
        if (track.stopTargetSequence === null || cappedStop < track.stopTargetSequence) {
          track.stopTargetSequence = cappedStop
          track.stopTargetOffset = null
        }
        this.wakeSealWaiters(job)
        if (job.phase === 'recording') {
          void this.triggerAutoFinalize(job, reason)
        }
      } finally {
        job.pendingCopyBytes = Math.max(0, job.pendingCopyBytes - estimatedBytes)
        lease.release()
      }
    })
    job.copyChain = task.catch(() => {})
  }

  private async copySegmentWithRetry(
    job: ActiveRecordingJob,
    track: RoleTrackState,
    sourceDir: string,
    seg: BufferSegmentSnapshot,
    isCancelled: () => boolean = () => job.disposed || this.job !== job,
  ): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt < SEGMENT_COPY_MAX_ATTEMPTS; attempt++) {
      if (isCancelled()) throw new RecordingError('cancelled')
      try {
        await this.copySegmentImmediate(job, track, sourceDir, seg)
        return
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException | null)?.code
        const transient = typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code)
        if (!transient || attempt + 1 >= SEGMENT_COPY_MAX_ATTEMPTS || isCancelled()) {
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, 30 * (2 ** attempt)))
      }
    }
    throw lastError
  }

  private async copySegmentImmediate(
    job: ActiveRecordingJob,
    track: RoleTrackState,
    sourceDir: string,
    seg: BufferSegmentSnapshot,
  ): Promise<void> {
    if (!SAFE_SEGMENT_NAME.test(seg.uri)) throw new RecordingError('invalid-arguments')
    let initFile: string | undefined
    if (seg.init) {
      if (!SAFE_SEGMENT_NAME.test(seg.init)) throw new RecordingError('invalid-arguments')
      initFile = seg.init
      if (!track.copiedInits.has(seg.init)) {
        const initBytes = await fs.readFile(path.join(sourceDir, seg.init))
        const initDest = containedPath(track.directory, path.join(track.directory, seg.init))
        await fs.writeFile(initDest, initBytes, { mode: 0o600 })
        track.copiedInits.add(seg.init)
        job.bytes += initBytes.byteLength
      }
    }
    const segBytes = await fs.readFile(path.join(sourceDir, seg.uri))
    const segDest = containedPath(track.directory, path.join(track.directory, seg.uri))
    await fs.writeFile(segDest, segBytes, { mode: 0o600 })
    job.bytes += segBytes.byteLength
    track.segments.push({
      sequence: seg.sequence,
      file: seg.uri,
      duration: seg.duration,
      ...(initFile ? { initFile } : {}),
      bytes: segBytes.byteLength,
    })
    track.durationSeconds = computeTrackDuration(track)
  }

  private triggerAutoFinalize(job: ActiveRecordingJob, reason: string): Promise<void> {
    if (job.finalizingPromise || job.phase !== 'recording') return Promise.resolve()
    const task = this.finalizeLiveRecording(job, undefined, reason)
    job.finalizingPromise = task
    void this.trackSettlement(task.then(() => undefined, () => undefined))
    return task.then(() => undefined, () => undefined)
  }

  private async waitForTargetSeals(job: ActiveRecordingJob, roles: readonly Role[], timeoutMs: number): Promise<void> {
    const satisfied = () => roles.every(role => {
      const track = job.tracks.get(role)
      if (!track || track.discontinued || track.stopTargetSequence === null) return true
      return track.enqueuedSequences.has(track.stopTargetSequence)
    })
    if (satisfied()) return

    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        job.sealWaiters.delete(check)
        resolve()
      }
      const check = () => {
        if (job.disposed || satisfied()) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      job.sealWaiters.add(check)
    })
  }

  private wakeSealWaiters(job: ActiveRecordingJob): void {
    for (const waiter of [...job.sealWaiters]) waiter()
  }

  private async sealPlaylistsAndProbe(job: ActiveRecordingJob): Promise<void> {
    const ffprobePath = await this.options.ffprobePath()
    for (const track of job.tracks.values()) {
      const playlist = renderVodPlaylist(track.segments)
      await fs.writeFile(track.playlistPath, playlist, { mode: 0o600 })
      track.probe = await probeLocalMedia(ffprobePath, track.playlistPath)
    }
  }

  private async persistManifest(job: ActiveRecordingJob): Promise<void> {
    const videoTrack = job.tracks.get(job.videoRole)
    const manifest: PersistedJobManifest = {
      version: 1,
      id: job.id,
      mode: job.mode,
      videoRole: job.videoRole,
      audioRole: job.audioRole,
      cameraRole: job.cameraRole,
      cameraCrop: job.cameraCrop,
      defaultCameraLayout: job.defaultCameraLayout,
      durationSeconds: videoTrack?.durationSeconds ?? 0,
      bytes: job.bytes,
      notice: job.notice,
      createdAt: job.createdAt,
      tracks: [...job.tracks.values()].map(t => ({
        role: t.role,
        generation: t.generation,
        container: t.container,
        startSequence: t.startSequence,
        startInSegmentOffset: t.startInSegmentOffset,
        durationSeconds: t.durationSeconds,
        segments: t.segments,
        probe: t.probe,
      })),
    }
    const tmp = containedPath(job.directory, path.join(job.directory, 'manifest.json.tmp'))
    const dst = containedPath(job.directory, path.join(job.directory, 'manifest.json'))
    await fs.writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    await fs.rename(tmp, dst)
  }

  private async uniqueDestinationPath(directory: string, filename: string): Promise<string> {
    const ext = path.extname(filename)
    const base = path.basename(filename, ext)
    for (let attempt = 0; attempt < 50; attempt++) {
      const name = attempt === 0 ? filename : `${base}-${attempt}${ext}`
      const candidate = path.join(directory, name)
      const exists = await fs.lstat(candidate).then(() => true, () => false)
      if (!exists) return candidate
    }
    return path.join(directory, `${base}-${randomUUID().slice(0, 6)}${ext}`)
  }

  private requireJob(id: string, ownerSenderId?: number): ActiveRecordingJob {
    const job = this.job
    if (!job || job.id !== id || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      throw new RecordingError('recording-not-found')
    }
    return job
  }

  private cleanupJobDirectory(job: ActiveRecordingJob): Promise<void> {
    if (job.cleanupPromise) return job.cleanupPromise
    job.cleanupPromise = (async () => {
      const root = path.resolve(this.options.root, 'recording-jobs')
      const dir = containedPath(this.options.root, job.directory)
      if (path.dirname(dir) !== root || path.basename(dir) !== job.id) return
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    })()
    return job.cleanupPromise
  }

  private trackSettlement(work: Promise<void>): Promise<void> {
    this.settling.add(work)
    return work.finally(() => { this.settling.delete(work) })
  }

  private toView(job: ActiveRecordingJob): CacheRecordingJobView {
    const videoTrack = job.tracks.get(job.videoRole)
    const audioTrack = job.tracks.get(job.audioRole)
    const commentaryTrack = job.cameraRole ? job.tracks.get(job.cameraRole) ?? null : null
    const liveDuration = job.phase === 'recording'
      ? Math.min(...[...job.tracks.values()].map(t => t.durationSeconds))
      : (videoTrack?.durationSeconds ?? 0)
    return {
      id: job.id,
      mode: job.mode,
      phase: job.phase,
      videoRole: job.videoRole,
      audioRole: job.audioRole,
      cameraAvailable: Boolean(job.cameraRole && job.cameraCrop),
      cameraCrop: job.cameraCrop ? { ...job.cameraCrop } : null,
      defaultCameraLayout: { ...job.defaultCameraLayout },
      durationSeconds: Number.isFinite(liveDuration) && liveDuration > 0 ? Math.round(liveDuration * 100) / 100 : 0,
      bytes: job.bytes,
      notice: job.notice,
      exportProgress: job.exportProgress ? { ...job.exportProgress } : null,
      videoProbe: videoTrack?.probe ? {
        width: videoTrack.probe.width,
        height: videoTrack.probe.height,
        fps: videoTrack.probe.fps,
        codec: videoTrack.probe.videoCodec,
      } : null,
      audioProbe: audioTrack?.probe ? { codec: audioTrack.probe.audioCodec } : null,
      commentaryProbe: commentaryTrack?.probe ? {
        width: commentaryTrack.probe.width,
        height: commentaryTrack.probe.height,
        sar: commentaryTrack.probe.sar,
        codec: commentaryTrack.probe.videoCodec,
      } : null,
      createdAt: job.createdAt,
    }
  }

  private emitChange(): void {
    this.options.onChange?.(this.view())
  }
}

function formatShortChineseDuration(seconds: number): string {
  const total = Math.max(1, Math.round(seconds))
  const m = Math.floor(total / 60)
  const s = total % 60
  if (m === 0) return `${s} 秒`
  return s === 0 ? `${m} 分钟` : `${m} 分 ${s} 秒`
}
