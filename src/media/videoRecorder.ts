/**
 * Real-time playback video recorder: composites the active main video (following auto/manual
 * role switches) with the optional streamer camera overlay and mixes live playback audio
 * according to each `<video>` element's actual volume/mute state.
 *
 * Encoded chunks stream sequentially to the main process so long recordings never accumulate
 * in renderer memory, and only in-app playback media is ever captured (never the desktop).
 */

import type { VideoRecordingFormat } from '../../electron/mediaCapture'
import type { CameraConfig } from '../app/camera'
import { contentRect, roiToPixels } from '../core/imageOps'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { clampWindow } from '../ui/CameraOverlay'
import type { StageInsets } from '../ui/floatingWindow'

export interface RecordingCameraOverlay {
  visible: boolean
  config: CameraConfig | null
  stageSize: { width: number; height: number }
  safeInsets?: StageInsets
}

export interface VideoRecorderFrameState {
  mainRole: SourceRole
  mainStatus: string
  mainVideo: HTMLVideoElement | null
  commentaryStatus: string
  commentaryVideo: HTMLVideoElement | null
  videos: Record<SourceRole, HTMLVideoElement | null>
  camera: RecordingCameraOverlay
}

export interface RecordingMimeSelection {
  mimeType: string
  format: VideoRecordingFormat
}

export interface PlaybackVideoRecorderOptions {
  getFrameState: () => VideoRecorderFrameState
  includeCamera: boolean
  onChunk: (index: number, chunk: Uint8Array) => Promise<void>
  onProgress?: (info: { elapsedMs: number; bytes: number }) => void
  onError: (error: unknown) => void
  onSourceClosed?: () => void
  fps?: number
  videoBitsPerSecond?: number
  audioBitsPerSecond?: number
  maxChunkBytes?: number
  maxPendingBytes?: number
}

type CaptureVideo = HTMLVideoElement & { captureStream?: () => MediaStream }

const DEFAULT_FPS = 30
const DEFAULT_VIDEO_BPS = 6_000_000
const DEFAULT_AUDIO_BPS = 128_000
const MAX_WIDTH = 1920
const MAX_HEIGHT = 1080
const TIMESLICE_MS = 1000
const DEFAULT_MAX_CHUNK_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_PENDING_BYTES = 48 * 1024 * 1024

const MIME_CANDIDATES: readonly RecordingMimeSelection[] = [
  { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', format: 'mp4' },
  { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', format: 'mp4' },
  { mimeType: 'video/mp4', format: 'mp4' },
  { mimeType: 'video/webm;codecs=vp9,opus', format: 'webm' },
  { mimeType: 'video/webm;codecs=vp8,opus', format: 'webm' },
  { mimeType: 'video/webm', format: 'webm' },
]

export function pickRecordingMimeType(
  recorderCtor: Pick<typeof MediaRecorder, 'isTypeSupported'> | undefined = typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined,
): RecordingMimeSelection | null {
  if (!recorderCtor || typeof recorderCtor.isTypeSupported !== 'function') return null
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (recorderCtor.isTypeSupported(candidate.mimeType)) return candidate
    } catch {
      // Try next codec candidate.
    }
  }
  return null
}

export function computeRecordingDimensions(videoWidth: number, videoHeight: number): { width: number; height: number } {
  if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) || videoWidth <= 0 || videoHeight <= 0) {
    return { width: 1280, height: 720 }
  }
  const scale = Math.min(1, MAX_WIDTH / videoWidth, MAX_HEIGHT / videoHeight)
  const width = Math.max(2, Math.floor((videoWidth * scale) / 2) * 2)
  const height = Math.max(2, Math.floor((videoHeight * scale) / 2) * 2)
  return { width, height }
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

export function drawCompositeRecordingFrame(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  state: VideoRecorderFrameState,
  includeCamera: boolean,
): boolean {
  const mainVideo = state.mainVideo
  const mainReady = state.mainStatus === 'ready'
    && mainVideo !== null
    && mainVideo.readyState >= 2
    && mainVideo.videoWidth > 0
    && mainVideo.videoHeight > 0

  if (mainReady) {
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, canvasWidth, canvasHeight)
    const box = contentRect(mainVideo.videoWidth, mainVideo.videoHeight, canvasWidth, canvasHeight)
    ctx.drawImage(mainVideo, box.x, box.y, box.width, box.height)
  }

  const cam = state.camera
  const commentaryVideo = state.commentaryVideo
  const cameraReady = includeCamera
    && cam.visible
    && cam.config !== null
    && cam.config.enabled
    && state.commentaryStatus === 'ready'
    && commentaryVideo !== null
    && commentaryVideo.readyState >= 2
    && commentaryVideo.videoWidth > 0
    && commentaryVideo.videoHeight > 0

  if (mainReady && cameraReady && cam.config) {
    const crop = roiToPixels(cam.config.crop, commentaryVideo.videoWidth, commentaryVideo.videoHeight)
    if (crop.width > 0 && crop.height > 0) {
      const cropAspect = crop.width / crop.height
      const stageW = cam.stageSize.width > 0 ? cam.stageSize.width : canvasWidth
      const stageH = cam.stageSize.height > 0 ? cam.stageSize.height : canvasHeight
      // Clamp directly in recording canvas coordinates (scaling stage safeInsets proportionally)
      // so narrow/tall camera crops never overflow canvas height when stage and canvas aspect ratios differ.
      const scaledSafeInsets = cam.safeInsets
        ? {
            ...(cam.safeInsets.top !== undefined ? { top: cam.safeInsets.top * (canvasHeight / stageH) } : {}),
            ...(cam.safeInsets.right !== undefined ? { right: cam.safeInsets.right * (canvasWidth / stageW) } : {}),
            ...(cam.safeInsets.bottom !== undefined ? { bottom: cam.safeInsets.bottom * (canvasHeight / stageH) } : {}),
            ...(cam.safeInsets.left !== undefined ? { left: cam.safeInsets.left * (canvasWidth / stageW) } : {}),
          }
        : undefined
      const clamped = clampWindow(
        cam.config.window,
        { width: canvasWidth, height: canvasHeight },
        cropAspect,
        scaledSafeInsets,
      )
      let destW = Math.max(2, clamped.width * canvasWidth)
      let destH = Math.max(2, destW / cropAspect)
      if (destH > canvasHeight) {
        destH = canvasHeight
        destW = Math.max(2, destH * cropAspect)
      }
      if (destW > canvasWidth) {
        destW = canvasWidth
        destH = Math.max(2, destW / cropAspect)
      }
      const destX = Math.max(0, Math.min(canvasWidth - destW, clamped.x * canvasWidth))
      const destY = Math.max(0, Math.min(canvasHeight - destH, clamped.y * canvasHeight))
      const scaleFactor = Math.min(canvasWidth / stageW, canvasHeight / stageH)
      const radius = Math.max(0, clamped.radius * scaleFactor)
      const border = Math.max(0, clamped.border * scaleFactor)

      ctx.save()
      drawRoundedRectPath(ctx, destX, destY, destW, destH, radius)
      ctx.clip()
      ctx.drawImage(
        commentaryVideo,
        crop.x,
        crop.y,
        crop.width,
        crop.height,
        destX,
        destY,
        destW,
        destH,
      )
      ctx.restore()

      if (border > 0) {
        ctx.save()
        drawRoundedRectPath(ctx, destX, destY, destW, destH, radius)
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)'
        ctx.lineWidth = border
        ctx.stroke()
        ctx.restore()
      }
    }
  }

  return mainReady
}

interface RoleAudioBinding {
  role: SourceRole
  video: CaptureVideo
  stream: MediaStream
  gain: GainNode
  source: MediaStreamAudioSourceNode | null
  track: MediaStreamTrack | null
  onTracksChanged: () => void
  onVolumeChange: () => void
}

export class PlaybackVideoRecorder {
  readonly format: VideoRecordingFormat
  readonly mimeType: string

  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private canvasStream: MediaStream | null = null
  private audioContext: AudioContext | null = null
  private audioDestination: MediaStreamAudioDestinationNode | null = null
  private keepaliveOsc: ConstantSourceNode | null = null
  private keepaliveGain: GainNode | null = null
  private audioBindings = new Map<SourceRole, RoleAudioBinding>()
  private recorder: MediaRecorder | null = null
  private frameTimer: ReturnType<typeof setInterval> | null = null
  private progressTimer: ReturnType<typeof setInterval> | null = null
  private startedAt = 0
  private nextIndex = 0
  private uploadedBytes = 0
  private pendingBytes = 0
  private uploadChain: Promise<void> = Promise.resolve()
  private uploadError: unknown = null
  private stopped = false
  private cancelled = false
  private closedNotified = false
  private readonly fps: number
  private readonly maxChunkBytes: number
  private readonly maxPendingBytes: number

  constructor(private readonly options: PlaybackVideoRecorderOptions) {
    const picked = pickRecordingMimeType()
    if (!picked) throw new Error('当前环境不支持录屏编码')
    this.format = picked.format
    this.mimeType = picked.mimeType
    this.fps = options.fps ?? DEFAULT_FPS
    this.maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
  }

  async start(): Promise<void> {
    const initial = this.options.getFrameState()
    if (initial.mainStatus !== 'ready' || !initial.mainVideo || initial.mainVideo.readyState < 2 || !initial.mainVideo.videoWidth) {
      throw new Error('当前没有可录制的画面')
    }
    const { width, height } = computeRecordingDimensions(initial.mainVideo.videoWidth, initial.mainVideo.videoHeight)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法初始化录屏画布')
    if (typeof canvas.captureStream !== 'function') throw new Error('当前环境不支持画面录制流')

    this.canvas = canvas
    this.ctx = ctx
    drawCompositeRecordingFrame(ctx, width, height, initial, this.options.includeCamera)

    const canvasStream = canvas.captureStream(this.fps)
    this.canvasStream = canvasStream
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()]

    // Build an isolated AudioContext mixer so recording never disrupts playback or AudioSampler.
    const audioTrack = await this.initAudioMixer(initial.videos)
    if (audioTrack) tracks.push(audioTrack)

    const combined = new MediaStream(tracks)
    const recorder = new MediaRecorder(combined, {
      mimeType: this.mimeType,
      videoBitsPerSecond: this.options.videoBitsPerSecond ?? DEFAULT_VIDEO_BPS,
      audioBitsPerSecond: this.options.audioBitsPerSecond ?? DEFAULT_AUDIO_BPS,
    })
    this.recorder = recorder
    this.startedAt = performance.now()

    recorder.ondataavailable = (event: BlobEvent) => {
      if (this.cancelled || !event.data || event.data.size <= 0) return
      const blob = event.data
      if (this.pendingBytes + blob.size > this.maxPendingBytes) {
        const overflow = new Error('磁盘写入过慢，录屏已自动中止')
        this.failInternal(overflow)
        return
      }
      this.pendingBytes += blob.size
      const queued = this.uploadChain.then(async () => {
        try {
          if (this.cancelled || this.uploadError) return
          const buffer = await blob.arrayBuffer()
          if (this.cancelled || this.uploadError) return
          const bytes = new Uint8Array(buffer)
          for (let offset = 0; offset < bytes.byteLength; offset += this.maxChunkBytes) {
            if (this.cancelled || this.uploadError) return
            const slice = bytes.slice(offset, Math.min(bytes.byteLength, offset + this.maxChunkBytes))
            const index = this.nextIndex++
            await this.options.onChunk(index, slice)
            this.uploadedBytes += slice.byteLength
          }
        } catch (caught) {
          this.failInternal(caught)
        } finally {
          this.pendingBytes = Math.max(0, this.pendingBytes - blob.size)
        }
      })
      this.uploadChain = queued.catch(() => {})
    }

    recorder.onerror = () => {
      this.failInternal(new Error('录屏编码发生错误'))
    }

    recorder.start(TIMESLICE_MS)

    const frameIntervalMs = Math.max(16, Math.round(1000 / this.fps))
    this.frameTimer = setInterval(() => this.tickFrame(), frameIntervalMs)
    this.progressTimer = setInterval(() => {
      if (!this.cancelled && !this.stopped) {
        this.options.onProgress?.({
          elapsedMs: Math.max(0, performance.now() - this.startedAt),
          bytes: this.uploadedBytes + this.pendingBytes,
        })
      }
    }, 250)
  }

  async stop(): Promise<{ chunks: number; bytes: number }> {
    if (this.stopped) {
      await this.uploadChain
      if (this.uploadError) throw this.uploadError
      return { chunks: this.nextIndex, bytes: this.uploadedBytes }
    }
    this.stopped = true
    this.clearTimers()

    const recorder = this.recorder
    if (recorder && recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          recorder.removeEventListener('stop', finish)
          resolve()
        }
        recorder.addEventListener('stop', finish, { once: true })
        try {
          recorder.stop()
        } catch {
          finish()
        }
      })
    }

    await this.uploadChain
    this.cleanupResources()

    if (this.uploadError) throw this.uploadError
    return { chunks: this.nextIndex, bytes: this.uploadedBytes }
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.stopped = true
    this.clearTimers()
    const recorder = this.recorder
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop() } catch { /* Already inactive. */ }
    }
    this.cleanupResources()
  }

  private failInternal(error: unknown): void {
    if (this.uploadError || this.cancelled) return
    this.uploadError = error
    this.clearTimers()
    const recorder = this.recorder
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop() } catch { /* Ignore stop errors during failure. */ }
    }
    this.cleanupResources()
    this.options.onError(error)
  }

  private tickFrame(): void {
    if (this.cancelled || this.stopped || !this.canvas || !this.ctx) return
    const state = this.options.getFrameState()
    if (state.mainStatus === 'empty' && state.commentaryStatus === 'empty') {
      if (!this.closedNotified) {
        this.closedNotified = true
        this.options.onSourceClosed?.()
      }
      return
    }
    this.syncAudioBindings(state.videos)
    drawCompositeRecordingFrame(this.ctx, this.canvas.width, this.canvas.height, state, this.options.includeCamera)
  }

  private async initAudioMixer(videos: Record<SourceRole, HTMLVideoElement | null>): Promise<MediaStreamTrack | null> {
    if (typeof AudioContext === 'undefined') return null
    try {
      const ctx = new AudioContext()
      const dest = ctx.createMediaStreamDestination()
      // Keep the destination audio track continuously alive even while both streams start muted or reconnect.
      if (typeof ctx.createConstantSource === 'function') {
        const osc = ctx.createConstantSource()
        osc.offset.value = 0
        const zero = ctx.createGain()
        zero.gain.value = 0
        osc.connect(zero)
        zero.connect(dest)
        osc.start()
        this.keepaliveOsc = osc
        this.keepaliveGain = zero
      }
      this.audioContext = ctx
      this.audioDestination = dest
      this.syncAudioBindings(videos)
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {})
      }
      return dest.stream.getAudioTracks()[0] ?? null
    } catch {
      return null
    }
  }

  private syncAudioBindings(videos: Record<SourceRole, HTMLVideoElement | null>): void {
    const ctx = this.audioContext
    const dest = this.audioDestination
    if (!ctx || !dest) return

    for (const role of SOURCE_ROLES) {
      const video = videos[role] as CaptureVideo | null
      const existing = this.audioBindings.get(role)
      if (!video || typeof video.captureStream !== 'function') {
        if (existing) this.releaseAudioBinding(existing)
        continue
      }
      if (existing && existing.video === video) {
        this.applyVolume(existing)
        continue
      }
      if (existing) this.releaseAudioBinding(existing)
      try {
        const stream = video.captureStream()
        for (const vTrack of stream.getVideoTracks()) vTrack.stop()
        const gain = ctx.createGain()
        gain.connect(dest)
        const binding: RoleAudioBinding = {
          role,
          video,
          stream,
          gain,
          source: null,
          track: null,
          onTracksChanged: () => this.rebindAudioTrack(binding),
          onVolumeChange: () => this.applyVolume(binding),
        }
        stream.addEventListener('addtrack', binding.onTracksChanged)
        stream.addEventListener('removetrack', binding.onTracksChanged)
        video.addEventListener('volumechange', binding.onVolumeChange)
        this.audioBindings.set(role, binding)
        this.rebindAudioTrack(binding)
        this.applyVolume(binding)
      } catch {
        // Ignore transient captureStream errors on unloaded video elements.
      }
    }
  }

  private rebindAudioTrack(binding: RoleAudioBinding): void {
    const ctx = this.audioContext
    if (!ctx) return
    for (const vTrack of binding.stream.getVideoTracks()) vTrack.stop()
    const live = binding.stream.getAudioTracks().find(t => t.readyState === 'live') ?? null
    if (live === binding.track) return
    try { binding.source?.disconnect() } catch { /* Ignore disconnect errors. */ }
    binding.source = null
    binding.track = live
    if (live) {
      try {
        const src = ctx.createMediaStreamSource(new MediaStream([live]))
        src.connect(binding.gain)
        binding.source = src
      } catch {
        binding.source = null
      }
    }
  }

  private applyVolume(binding: RoleAudioBinding): void {
    const v = binding.video
    const audible = !v.muted && !v.paused && v.readyState >= 2 && Number.isFinite(v.volume)
    binding.gain.gain.value = audible ? Math.max(0, Math.min(1, v.volume)) : 0
  }

  private releaseAudioBinding(binding: RoleAudioBinding): void {
    this.audioBindings.delete(binding.role)
    binding.stream.removeEventListener('addtrack', binding.onTracksChanged)
    binding.stream.removeEventListener('removetrack', binding.onTracksChanged)
    binding.video.removeEventListener('volumechange', binding.onVolumeChange)
    try { binding.source?.disconnect() } catch { /* Ignore. */ }
    try { binding.gain.disconnect() } catch { /* Ignore. */ }
    for (const track of binding.stream.getTracks()) track.stop()
  }

  private clearTimers(): void {
    if (this.frameTimer !== null) {
      clearInterval(this.frameTimer)
      this.frameTimer = null
    }
    if (this.progressTimer !== null) {
      clearInterval(this.progressTimer)
      this.progressTimer = null
    }
  }

  private cleanupResources(): void {
    this.clearTimers()
    for (const binding of [...this.audioBindings.values()]) {
      this.releaseAudioBinding(binding)
    }
    try { this.keepaliveOsc?.stop() } catch { /* Ignore. */ }
    try { this.keepaliveOsc?.disconnect() } catch { /* Ignore. */ }
    try { this.keepaliveGain?.disconnect() } catch { /* Ignore. */ }
    this.keepaliveOsc = null
    this.keepaliveGain = null
    if (this.audioDestination) {
      for (const track of this.audioDestination.stream.getTracks()) track.stop()
      this.audioDestination = null
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {})
      this.audioContext = null
    }
    if (this.canvasStream) {
      for (const track of this.canvasStream.getTracks()) track.stop()
      this.canvasStream = null
    }
    this.recorder = null
    this.canvas = null
    this.ctx = null
  }
}
