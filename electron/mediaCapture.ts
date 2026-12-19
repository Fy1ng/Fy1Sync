import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { containedPath, privateDirectory } from './privateStorage'
import {
  DEFAULT_RECORDING_PREFERENCES,
  normalizeRecordingPreferences,
  type RecordingPreferences,
} from '../src/core/recordingLayout'
import type { CacheRecordingJobView, RecordingManager } from './recordingManager'

export interface CaptureSettings {
  version: 2
  enabled: boolean
  preferences: RecordingPreferences
}
export type VideoRecordingFormat = 'mp4' | 'webm'
export type CaptureDestinationKind = 'png' | 'gif' | VideoRecordingFormat
export interface GifOptions { fps: number; seconds: number; width: number }
export interface GifRecording { id: string; frames: number; maxFrames: number; options: GifOptions; phase: 'recording' | 'encoding' }
export interface VideoRecordingOptions { format: VideoRecordingFormat }
export interface VideoRecording { id: string; format: VideoRecordingFormat; chunks: number; bytes: number; phase: 'starting' | 'recording' | 'saving' }
export interface CaptureExport { status: 'saved' | 'cancelled'; path: string | null }
export interface GifEncoderInput { directory: string; output: string; fps: number; width: number }

export const MAX_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024
export const MAX_VIDEO_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
const MIN_VIDEO_BYTES = 16
const COPY_CHUNK_BYTES = 1024 * 1024

interface Job {
  view: GifRecording
  directory: string
  ownerSenderId?: number
  controller: AbortController
  accepted: number
  bytes: number
  work: Promise<void>
  cleanupPromise: Promise<void> | null
}

interface VideoJob {
  view: VideoRecording
  directory: string
  filePath: string
  ownerSenderId?: number
  controller: AbortController
  handle: fs.FileHandle | null
  accepted: number
  acceptedBytes: number
  bytes: number
  failed: boolean
  work: Promise<void>
  closingPromise: Promise<void> | null
  cleanupPromise: Promise<void> | null
}

export class CaptureError extends Error {
  constructor(readonly code: 'disabled' | 'invalid-arguments' | 'capture-busy' | 'recording-not-found' | 'cancelled' | 'capture-failed') {
    super({ disabled: '录制与截图功能已关闭', 'invalid-arguments': '录制或截图参数无效', 'capture-busy': '正在进行截图或录制',
      'recording-not-found': '录制已结束或取消，请重新录制', cancelled: '录制已取消', 'capture-failed': '保存截图或录制文件失败' }[code])
  }
}

export interface MediaCaptureOptions {
  root: string
  load: () => unknown
  save: (settings: CaptureSettings) => void
  chooseDestination: (kind: CaptureDestinationKind, defaultFileName?: string) => Promise<string | null>
  chooseDirectory?: () => Promise<string | null>
  encode: (input: GifEncoderInput, signal: AbortSignal) => Promise<void>
  validatePng?: (bytes: Buffer) => boolean
}

async function writeAll(handle: fs.FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset)
    if (bytesWritten <= 0) throw new CaptureError('capture-failed')
    offset += bytesWritten
  }
}

function hasValidVideoHeader(header: Buffer, format: VideoRecordingFormat): boolean {
  if (header.byteLength < 12) return false
  if (format === 'mp4') {
    return header.subarray(4, 8).toString('ascii') === 'ftyp'
  }
  return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3
}

async function assertRegularSaveTarget(destination: string): Promise<void> {
  try {
    const stat = await fs.lstat(destination)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CaptureError('invalid-arguments')
    }
  } catch (error) {
    if (error instanceof CaptureError) throw error
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
    throw new CaptureError('capture-failed')
  }
}

export async function saveFileAtomically(
  source: string,
  destination: string,
  expectedBytes: number,
  assertActive: () => void,
): Promise<void> {
  assertActive()
  const destDir = path.dirname(destination)
  const dirStat = await fs.lstat(destDir).catch(() => null)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CaptureError('invalid-arguments')
  }
  await assertRegularSaveTarget(destination)
  assertActive()
  try {
    await fs.rename(source, destination)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') {
      throw error instanceof CaptureError ? error : new CaptureError('capture-failed')
    }
  }

  // Cross-device save: stage into an exclusive sibling temp file, fsync, then rename atomically.
  const staged = path.join(destDir, `.fy1sync-recording-${randomUUID()}.tmp`)
  let srcHandle: fs.FileHandle | null = null
  let dstHandle: fs.FileHandle | null = null
  let renamed = false
  try {
    srcHandle = await fs.open(source, 'r')
    dstHandle = await fs.open(staged, 'wx', 0o600)
    const buffer = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(4096, expectedBytes)))
    let copied = 0
    while (copied < expectedBytes) {
      assertActive()
      const { bytesRead } = await srcHandle.read(buffer, 0, Math.min(buffer.byteLength, expectedBytes - copied), copied)
      if (bytesRead <= 0) break
      await writeAll(dstHandle, buffer.subarray(0, bytesRead))
      copied += bytesRead
    }
    if (copied !== expectedBytes) throw new CaptureError('capture-failed')
    assertActive()
    await dstHandle.sync()
    await dstHandle.close()
    dstHandle = null
    await srcHandle.close()
    srcHandle = null

    assertActive()
    await assertRegularSaveTarget(destination)
    await fs.rename(staged, destination)
    renamed = true
  } catch (error) {
    throw error instanceof CaptureError ? error : new CaptureError('capture-failed')
  } finally {
    if (dstHandle) await dstHandle.close().catch(() => {})
    if (srcHandle) await srcHandle.close().catch(() => {})
    if (!renamed) await fs.rm(staged, { force: true }).catch(() => {})
  }
}

/** Frames and recordings originate from the actual playhead. No screen, arbitrary URL or path can be read. */
export class MediaCapture {
  private settings: CaptureSettings = {
    version: 2,
    enabled: false,
    preferences: { ...DEFAULT_RECORDING_PREFERENCES },
  }
  private readonly jobs = new Map<string, Job>()
  private readonly videoJobs = new Map<string, VideoJob>()
  private readonly settling = new Set<Promise<void>>()
  private recordingManager: RecordingManager | null = null
  private disposed = false
  private shuttingDown = false
  private screenshotBusy = false

  constructor(private readonly options: MediaCaptureOptions) {
    const raw = options.load()
    if (raw !== undefined) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CaptureError('capture-failed')
      const keys = Object.keys(raw).sort().join(',')
      const candidate = raw as { version?: unknown; enabled?: unknown; preferences?: unknown }
      if (keys === 'enabled,version' && candidate.version === 1 && typeof candidate.enabled === 'boolean') {
        // Seamlessly migrate v1 `{ version: 1, enabled }` settings to v2 with default recording preferences.
        this.settings = {
          version: 2,
          enabled: candidate.enabled,
          preferences: { ...DEFAULT_RECORDING_PREFERENCES },
        }
      } else if (
        keys === 'enabled,preferences,version'
        && candidate.version === 2
        && typeof candidate.enabled === 'boolean'
        && candidate.preferences !== null
        && typeof candidate.preferences === 'object'
        && !Array.isArray(candidate.preferences)
      ) {
        this.settings = {
          version: 2,
          enabled: candidate.enabled,
          preferences: normalizeRecordingPreferences(candidate.preferences),
        }
      } else {
        throw new CaptureError('capture-failed')
      }
    }
  }

  attachRecordingManager(manager: RecordingManager): void {
    this.recordingManager = manager
  }

  isEnabled(): boolean {
    return !this.disposed && this.settings.enabled
  }

  isShuttingDown(): boolean {
    return this.shuttingDown || this.disposed
  }

  preferences(): RecordingPreferences {
    return { ...this.settings.preferences }
  }

  state(): {
    settings: CaptureSettings
    recordings: GifRecording[]
    videoRecordings: VideoRecording[]
    cacheRecording: CacheRecordingJobView | null
  } {
    return {
      settings: {
        version: 2,
        enabled: this.settings.enabled,
        preferences: { ...this.settings.preferences },
      },
      recordings: [...this.jobs.values()].map(job => structuredClone(job.view)),
      videoRecordings: [...this.videoJobs.values()].map(job => structuredClone(job.view)),
      cacheRecording: this.recordingManager ? this.recordingManager.view() : null,
    }
  }

  async configure(enabled: boolean): Promise<ReturnType<MediaCapture['state']>> {
    if (typeof enabled !== 'boolean' || this.disposed) throw new CaptureError('invalid-arguments')
    const next: CaptureSettings = {
      version: 2,
      enabled,
      preferences: { ...this.settings.preferences },
    }
    this.options.save(next)
    this.settings = next
    if (!enabled) {
      await Promise.all([
        ...[...this.jobs.keys()].map(id => this.cancel(id)),
        ...[...this.videoJobs.keys()].map(id => this.cancelVideo(id)),
        ...(this.recordingManager ? [this.recordingManager.cancelAll()] : []),
      ])
    }
    return this.state()
  }

  async configurePreferences(patch: Partial<RecordingPreferences>): Promise<ReturnType<MediaCapture['state']>> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || this.disposed) {
      throw new CaptureError('invalid-arguments')
    }
    const allowedKeys = new Set([
      'videoSource', 'audioSource', 'includeCamera', 'quality', 'resolution',
      'fps', 'saveMode', 'saveDirectory', 'replaySeconds',
    ])
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) throw new CaptureError('invalid-arguments')
    }
    if (patch.saveDirectory !== undefined && patch.saveDirectory !== null) {
      if (typeof patch.saveDirectory !== 'string' || !path.isAbsolute(patch.saveDirectory.trim())) {
        throw new CaptureError('invalid-arguments')
      }
      const stat = await fs.lstat(patch.saveDirectory.trim()).catch(() => null)
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new CaptureError('invalid-arguments')
      }
    }
    const merged = normalizeRecordingPreferences({ ...this.settings.preferences, ...patch })
    const next: CaptureSettings = {
      version: 2,
      enabled: this.settings.enabled,
      preferences: merged,
    }
    this.options.save(next)
    this.settings = next
    return this.state()
  }

  async chooseSaveDirectory(): Promise<{ status: 'selected' | 'cancelled'; path: string | null }> {
    if (this.disposed || !this.options.chooseDirectory) throw new CaptureError('capture-failed')
    const selected = await this.options.chooseDirectory()
    if (!selected) return { status: 'cancelled', path: null }
    if (!path.isAbsolute(selected)) throw new CaptureError('invalid-arguments')
    const stat = await fs.lstat(selected).catch(() => null)
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw new CaptureError('invalid-arguments')
    return { status: 'selected', path: selected }
  }

  async screenshot(png: string): Promise<CaptureExport> {
    this.enabled()
    if (this.shuttingDown) throw new CaptureError('cancelled')
    if (this.screenshotBusy) throw new CaptureError('capture-busy')
    const bytes = this.png(png)
    this.screenshotBusy = true
    try {
      const destination = await this.options.chooseDestination('png')
      if (destination === null) return { status: 'cancelled', path: null }
      this.enabled()
      this.destination(destination, '.png')
      await fs.writeFile(destination, bytes)
      return { status: 'saved', path: destination }
    } catch (error) { throw error instanceof CaptureError ? error : new CaptureError('capture-failed') }
    finally { this.screenshotBusy = false }
  }

  begin(raw: GifOptions, ownerSenderId?: number): GifRecording {
    this.enabled()
    if (this.shuttingDown) throw new CaptureError('cancelled')
    if (this.hasActiveRecording()) throw new CaptureError('capture-busy')
    if (!raw || Object.keys(raw).sort().join(',') !== 'fps,seconds,width'
      || !Number.isInteger(raw.fps) || raw.fps < 1 || raw.fps > 15
      || !Number.isInteger(raw.seconds) || raw.seconds < 1 || raw.seconds > 30
      || !Number.isInteger(raw.width) || raw.width < 160 || raw.width > 1280) throw new CaptureError('invalid-arguments')
    const id = randomUUID()
    const directory = privateDirectory(this.options.root, path.join(this.options.root, 'capture-jobs', id))
    const view: GifRecording = { id, frames: 0, maxFrames: raw.fps * raw.seconds, options: { ...raw }, phase: 'recording' }
    this.jobs.set(id, {
      view,
      directory,
      ownerSenderId,
      controller: new AbortController(),
      accepted: 0,
      bytes: 0,
      work: Promise.resolve(),
      cleanupPromise: null,
    })
    return structuredClone(view)
  }

  async append(id: string, index: number, png: string, ownerSenderId?: number): Promise<GifRecording> {
    this.enabled()
    const job = this.job(id, ownerSenderId)
    if (job.view.phase !== 'recording' || index !== job.accepted || job.accepted >= job.view.maxFrames) throw new CaptureError('invalid-arguments')
    const bytes = this.png(png)
    if (job.bytes + bytes.byteLength > 96 * 1024 * 1024) throw new CaptureError('invalid-arguments')
    job.accepted++; job.bytes += bytes.byteLength
    const filename = containedPath(job.directory, path.join(job.directory, `frame-${String(index).padStart(4, '0')}.png`))
    const task = job.work.then(async () => {
      this.current(job)
      await fs.writeFile(filename, bytes, { flag: 'wx', mode: 0o600 })
      this.current(job)
      job.view.frames++
    })
    // Keep the serialized work queue settled so one failed write never poisons later operations.
    job.work = task.catch(() => {})
    try { await task }
    catch (error) { throw error instanceof CaptureError ? error : new CaptureError('capture-failed') }
    return structuredClone(job.view)
  }

  finish(id: string, ownerSenderId?: number): Promise<CaptureExport> {
    this.enabled()
    const job = this.job(id, ownerSenderId)
    if (job.view.phase !== 'recording' || job.accepted < 2) throw new CaptureError('invalid-arguments')
    job.view.phase = 'encoding'
    const output = containedPath(job.directory, path.join(job.directory, 'recording.gif'))
    const run = (async (): Promise<CaptureExport> => {
      try {
        await job.work
        this.current(job)
        if (job.view.frames < 2) throw new CaptureError('capture-failed')
        const destination = await this.options.chooseDestination('gif')
        if (destination === null) return { status: 'cancelled', path: null }
        this.destination(destination, '.gif')
        this.current(job)
        job.work = this.options.encode({ directory: job.directory, output, fps: job.view.options.fps, width: job.view.options.width }, job.controller.signal)
        void job.work.catch(() => {})
        await job.work
        this.current(job)
        const stat = await fs.stat(output)
        if (!stat.isFile() || stat.size < 6 || stat.size > 64 * 1024 * 1024) throw new CaptureError('capture-failed')
        const bytes = await fs.readFile(output)
        if (!['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) throw new CaptureError('capture-failed')
        this.current(job)
        await fs.writeFile(destination, bytes)
        return { status: 'saved', path: destination }
      } catch (error) { throw error instanceof CaptureError ? error : new CaptureError('capture-failed') }
      finally {
        this.jobs.delete(id)
        await this.cleanupGif(job)
      }
    })()
    void this.trackSettlement(run.then(() => undefined, () => undefined))
    return run
  }

  async cancel(id: string, ownerSenderId?: number): Promise<{ cancelled: boolean }> {
    const job = this.jobs.get(id)
    if (!job || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      return { cancelled: false }
    }
    job.controller.abort()
    this.jobs.delete(id)
    await this.trackSettlement((async () => {
      await job.work.catch(() => {})
      await this.cleanupGif(job)
    })())
    return { cancelled: true }
  }

  async beginVideo(raw: VideoRecordingOptions, ownerSenderId?: number): Promise<VideoRecording> {
    this.enabled()
    if (this.shuttingDown) throw new CaptureError('cancelled')
    if (this.hasActiveRecording()) throw new CaptureError('capture-busy')
    if (!raw || typeof raw !== 'object' || Object.keys(raw).sort().join(',') !== 'format'
      || (raw.format !== 'mp4' && raw.format !== 'webm')) {
      throw new CaptureError('invalid-arguments')
    }
    // Synchronously reserve the shared recording slot before any async filesystem I/O.
    const id = randomUUID()
    const directory = privateDirectory(this.options.root, path.join(this.options.root, 'capture-jobs', id))
    const filePath = containedPath(directory, path.join(directory, `recording.${raw.format}`))
    const view: VideoRecording = { id, format: raw.format, chunks: 0, bytes: 0, phase: 'starting' }
    const job: VideoJob = {
      view,
      directory,
      filePath,
      ownerSenderId,
      controller: new AbortController(),
      handle: null,
      accepted: 0,
      acceptedBytes: 0,
      bytes: 0,
      failed: false,
      work: Promise.resolve(),
      closingPromise: null,
      cleanupPromise: null,
    }
    this.videoJobs.set(id, job)

    const init = (async (): Promise<void> => {
      let opened: fs.FileHandle | null = null
      try {
        opened = await fs.open(filePath, 'wx', 0o600)
        job.handle = opened
        this.currentVideo(job)
        job.view.phase = 'recording'
      } catch (error) {
        job.failed = true
        if (opened && !job.handle) job.handle = opened
        if (this.videoJobs.get(id) === job) this.videoJobs.delete(id)
        await this.closeVideoHandle(job)
        await this.cleanupVideo(job)
        throw error instanceof CaptureError ? error : new CaptureError('capture-failed')
      }
    })()
    job.work = init.catch(() => {})
    void this.trackSettlement(job.work)
    await init
    return structuredClone(job.view)
  }

  async appendVideoChunk(id: string, index: number, chunk: Uint8Array, ownerSenderId?: number): Promise<VideoRecording> {
    this.enabled()
    const job = this.videoJob(id, ownerSenderId)
    if (job.failed) throw new CaptureError('capture-failed')
    if (job.view.phase !== 'recording' || !Number.isSafeInteger(index) || index !== job.accepted) {
      throw new CaptureError('invalid-arguments')
    }
    if (!(chunk instanceof Uint8Array) || chunk.byteLength < 1 || chunk.byteLength > MAX_VIDEO_CHUNK_BYTES) {
      throw new CaptureError('invalid-arguments')
    }
    if (job.acceptedBytes + chunk.byteLength > MAX_VIDEO_TOTAL_BYTES) {
      throw new CaptureError('invalid-arguments')
    }
    const copy = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const snapshot = Buffer.allocUnsafe(copy.byteLength)
    copy.copy(snapshot)
    job.accepted++
    job.acceptedBytes += snapshot.byteLength

    const task = job.work.then(async () => {
      if (job.failed) throw new CaptureError('capture-failed')
      this.currentVideo(job)
      if (!job.handle) throw new CaptureError('capture-failed')
      try {
        await writeAll(job.handle, snapshot)
      } catch (error) {
        job.failed = true
        await this.closeVideoHandle(job).catch(() => {})
        throw error instanceof CaptureError ? error : new CaptureError('capture-failed')
      }
      this.currentVideo(job)
      job.bytes += snapshot.byteLength
      job.view.bytes = job.bytes
      job.view.chunks++
    })
    job.work = task.catch(() => {})
    try {
      await task
    } catch (error) {
      throw error instanceof CaptureError ? error : new CaptureError('capture-failed')
    }
    return structuredClone(job.view)
  }

  async finishVideo(id: string, ownerSenderId?: number): Promise<CaptureExport> {
    this.enabled()
    const job = this.videoJob(id, ownerSenderId)
    if (job.failed) throw new CaptureError('capture-failed')
    if (job.view.phase !== 'recording' || job.accepted < 1) throw new CaptureError('invalid-arguments')
    job.view.phase = 'saving'
    const run = (async (): Promise<CaptureExport> => {
      try {
        await job.work
        await this.closeVideoHandle(job, { sync: true })
        if (job.failed) throw new CaptureError('capture-failed')
        this.currentVideo(job)
        if (job.bytes < MIN_VIDEO_BYTES) throw new CaptureError('capture-failed')
        const stat = await fs.stat(job.filePath)
        if (!stat.isFile() || stat.size !== job.bytes || stat.size < MIN_VIDEO_BYTES || stat.size > MAX_VIDEO_TOTAL_BYTES) {
          throw new CaptureError('capture-failed')
        }
        const headerHandle = await fs.open(job.filePath, 'r')
        const header = Buffer.alloc(16)
        try {
          const { bytesRead } = await headerHandle.read(header, 0, 16, 0)
          if (bytesRead < 12 || !hasValidVideoHeader(header.subarray(0, bytesRead), job.view.format)) {
            throw new CaptureError('capture-failed')
          }
        } finally {
          await headerHandle.close().catch(() => {})
        }
        this.currentVideo(job)
        const destination = await this.options.chooseDestination(job.view.format)
        if (destination === null) return { status: 'cancelled', path: null }
        this.destination(destination, `.${job.view.format}`)
        this.currentVideo(job)
        await saveFileAtomically(job.filePath, destination, job.bytes, () => this.currentVideo(job))
        return { status: 'saved', path: destination }
      } catch (error) {
        throw error instanceof CaptureError ? error : new CaptureError('capture-failed')
      } finally {
        if (this.videoJobs.get(id) === job) this.videoJobs.delete(id)
        await this.closeVideoHandle(job).catch(() => {})
        await this.cleanupVideo(job)
      }
    })()
    void this.trackSettlement(run.then(() => undefined, () => undefined))
    return run
  }

  async cancelVideo(id: string, ownerSenderId?: number): Promise<{ cancelled: boolean }> {
    const job = this.videoJobs.get(id)
    if (!job || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      return { cancelled: false }
    }
    job.controller.abort()
    this.videoJobs.delete(id)
    await this.trackSettlement((async () => {
      await job.work.catch(() => {})
      await this.closeVideoHandle(job).catch(() => {})
      await this.cleanupVideo(job)
    })())
    return { cancelled: true }
  }

  async releaseSender(senderId: number): Promise<boolean> {
    const gifIds = [...this.jobs.values()].filter(job => job.ownerSenderId === senderId).map(job => job.view.id)
    const videoIds = [...this.videoJobs.values()].filter(job => job.ownerSenderId === senderId).map(job => job.view.id)
    const releasedCache = this.recordingManager ? await this.recordingManager.releaseSender(senderId) : false
    if (gifIds.length === 0 && videoIds.length === 0) return releasedCache
    await Promise.all([
      ...gifIds.map(id => this.cancel(id)),
      ...videoIds.map(id => this.cancelVideo(id)),
    ])
    return true
  }

  /** Abort all active recording/encoding jobs and wait for in-flight finalizations/cancellations to finish. */
  async cancelAll(): Promise<boolean> {
    const gifIds = [...this.jobs.keys()]
    const videoIds = [...this.videoJobs.keys()]
    const cacheHad = this.recordingManager ? await this.recordingManager.cancelAll() : false
    const hadWork = gifIds.length > 0 || videoIds.length > 0 || this.settling.size > 0 || cacheHad
    await Promise.all([
      ...gifIds.map(id => this.cancel(id)),
      ...videoIds.map(id => this.cancelVideo(id)),
      ...[...this.settling].map(work => work.catch(() => {})),
    ])
    return hadWork
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.recordingManager?.dispose()
    await this.cancelAll()
  }

  /** True while any screenshot, GIF/video/cache recording, encoding, preview draft, or save settlement is active. */
  hasActiveWork(): boolean {
    return this.screenshotBusy
      || this.jobs.size > 0
      || this.videoJobs.size > 0
      || this.settling.size > 0
      || Boolean(this.recordingManager?.hasActiveWork())
  }

  /** Reject any new screenshot or recording once process restart/shutdown has been committed. */
  beginShutdown(): void {
    this.shuttingDown = true
  }

  hasActiveDirectCapture(): boolean {
    return this.jobs.size > 0 || this.videoJobs.size > 0
  }

  private hasActiveRecording(): boolean {
    return this.jobs.size > 0 || this.videoJobs.size > 0 || Boolean(this.recordingManager?.hasActiveWork())
  }

  private trackSettlement(work: Promise<void>): Promise<void> {
    this.settling.add(work)
    return work.finally(() => { this.settling.delete(work) })
  }

  private job(id: string, ownerSenderId?: number): Job {
    const job = this.jobs.get(id)
    if (!job || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      throw new CaptureError('recording-not-found')
    }
    return job
  }

  private videoJob(id: string, ownerSenderId?: number): VideoJob {
    const job = this.videoJobs.get(id)
    if (!job || (job.ownerSenderId !== undefined && ownerSenderId !== undefined && job.ownerSenderId !== ownerSenderId)) {
      throw new CaptureError('recording-not-found')
    }
    return job
  }

  private enabled(): void { if (this.disposed || !this.settings.enabled) throw new CaptureError('disabled') }

  private current(job: Job): void {
    this.enabled()
    if (job.controller.signal.aborted || this.jobs.get(job.view.id) !== job) throw new CaptureError('cancelled')
  }

  private currentVideo(job: VideoJob): void {
    this.enabled()
    if (job.controller.signal.aborted || this.videoJobs.get(job.view.id) !== job) throw new CaptureError('cancelled')
  }

  private closeVideoHandle(job: VideoJob, options?: { sync?: boolean }): Promise<void> {
    if (job.closingPromise) return job.closingPromise
    const handle = job.handle
    if (!handle) return Promise.resolve()
    job.handle = null
    job.closingPromise = (async () => {
      let syncError: unknown = null
      try {
        if (options?.sync) {
          await handle.sync()
        }
      } catch (error) {
        syncError = error
        job.failed = true
      } finally {
        await handle.close().catch(() => {})
      }
      if (syncError) {
        throw syncError instanceof CaptureError ? syncError : new CaptureError('capture-failed')
      }
    })()
    return job.closingPromise
  }

  private png(value: string): Buffer {
    if (typeof value !== 'string') throw new CaptureError('invalid-arguments')
    const raw = value.startsWith('data:image/png;base64,') ? value.slice(22) : value
    if (raw.length > 11_184_812 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) throw new CaptureError('invalid-arguments')
    const bytes = Buffer.from(raw, 'base64')
    if (bytes.length < 33 || bytes.length > 8 * 1024 * 1024 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
      || bytes.readUInt32BE(8) !== 13 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR') throw new CaptureError('invalid-arguments')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    if (!width || !height || width > 4096 || height > 4096 || width * height > 8_847_360
      || (this.options.validatePng && !this.options.validatePng(bytes))) throw new CaptureError('invalid-arguments')
    return bytes
  }

  private destination(value: string, extension: string): void {
    if (!path.isAbsolute(value) || path.extname(value).toLowerCase() !== extension) throw new CaptureError('invalid-arguments')
  }

  private cleanupGif(job: Job): Promise<void> {
    if (job.cleanupPromise) return job.cleanupPromise
    job.cleanupPromise = this.cleanupDirectory(job.directory, job.view.id)
    return job.cleanupPromise
  }

  private cleanupVideo(job: VideoJob): Promise<void> {
    if (job.cleanupPromise) return job.cleanupPromise
    job.cleanupPromise = this.cleanupDirectory(job.directory, job.view.id)
    return job.cleanupPromise
  }

  private async cleanupDirectory(directoryPath: string, expectedId: string): Promise<void> {
    const root = path.resolve(this.options.root, 'capture-jobs')
    const directory = containedPath(this.options.root, directoryPath)
    if (path.dirname(directory) !== root || path.basename(directory) !== expectedId) throw new CaptureError('capture-failed')
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 2 })
  }
}

export interface EncodeGifOptions {
  spawn?: typeof spawn
  timeoutMs?: number
  killTimeoutMs?: number
}

export function encodeGifWithFfmpeg(executable: string, input: GifEncoderInput, signal: AbortSignal, options: EncodeGifOptions = {}): Promise<void> {
  if (signal.aborted) return Promise.reject(new CaptureError('cancelled'))
  return new Promise((resolve, reject) => {
    const escapedDir = input.directory.replaceAll('%', '%%')
    const child = (options.spawn ?? spawn)(executable, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-framerate', String(input.fps),
      '-i', path.join(escapedDir, 'frame-%04d.png'), '-filter_complex',
      `[0:v]scale=${input.width}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer`,
      '-loop', '0', input.output], { windowsHide: true, shell: false, stdio: 'ignore' })
    let settled = false
    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: CaptureError) => {
      if (settled) return; settled = true
      clearTimeout(timer); clearTimeout(killTimer); signal.removeEventListener('abort', onAbort)
      if (error) reject(error); else resolve()
    }
    const terminate = (error: CaptureError) => {
      try { child.kill('SIGKILL') } catch { /* Already exited. */ }
      if (!killTimer) {
        killTimer = setTimeout(() => finish(error), options.killTimeoutMs ?? 5_000)
        killTimer.unref?.()
      }
    }
    const onAbort = () => terminate(new CaptureError('cancelled'))
    const timer = setTimeout(() => { timedOut = true; terminate(new CaptureError('capture-failed')) }, options.timeoutMs ?? 60_000)
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('error', () => finish(new CaptureError('capture-failed')))
    child.once('close', code => finish(signal.aborted ? new CaptureError('cancelled') : !timedOut && code === 0 ? undefined : new CaptureError('capture-failed')))
    if (signal.aborted) onAbort()
  })
}
