/**
 * Shared recording settings types, export defaults, and pixel-exact camera overlay
 * geometry used by both the renderer export preview modal and the main-process FFmpeg
 * filter graph builder.
 */

import type { RoiRect } from './profileSchema'

export type RecordingVideoSource = 'official' | 'commentary'
export type RecordingAudioSource = 'commentary' | 'official'
export type RecordingResolutionPreset = 'source' | '1080p' | '720p'
export type RecordingFpsPreset = 'source' | '60' | '30'
export type RecordingQualityPreset = 'high' | 'balanced' | 'compact'
export type RecordingSaveMode = 'ask' | 'directory'
export type RecordingReplaySeconds = 30 | 60 | 180
export type CameraCornerPreset = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'

export interface RecordingPreferences {
  videoSource: RecordingVideoSource
  audioSource: RecordingAudioSource
  includeCamera: boolean
  quality: RecordingQualityPreset
  resolution: RecordingResolutionPreset
  fps: RecordingFpsPreset
  saveMode: RecordingSaveMode
  saveDirectory: string | null
  replaySeconds: RecordingReplaySeconds
}

export const DEFAULT_RECORDING_PREFERENCES: Readonly<RecordingPreferences> = Object.freeze({
  videoSource: 'official',
  audioSource: 'commentary',
  includeCamera: true,
  quality: 'high',
  resolution: 'source',
  fps: 'source',
  saveMode: 'ask',
  saveDirectory: null,
  replaySeconds: 60,
})

export interface RecordingCameraLayout {
  enabled: boolean
  /** Top-left X as a fraction [0, 1] of the output video canvas width. */
  x: number
  /** Top-left Y as a fraction [0, 1] of the output video canvas height. */
  y: number
  /** Overlay width as a fraction [0.08, 0.6] of the output video canvas width. */
  width: number
  /** Corner radius in reference 1080p-equivalent pixels (0-40). */
  radius: number
  /** Translucent border thickness in reference 1080p-equivalent pixels (0-8). */
  border: number
}

export const DEFAULT_RECORDING_CAMERA_LAYOUT: Readonly<RecordingCameraLayout> = Object.freeze({
  enabled: true,
  x: 0.02,
  y: 0.95,
  width: 0.22,
  radius: 10,
  border: 2,
})

export interface RecordingExportOverrides {
  quality: RecordingQualityPreset
  resolution: RecordingResolutionPreset
  fps: RecordingFpsPreset
  camera: RecordingCameraLayout
}

export interface CameraCropPixels {
  x: number
  y: number
  width: number
  height: number
}

export interface CameraOverlayPixels {
  crop: CameraCropPixels
  destX: number
  destY: number
  destW: number
  destH: number
  radiusPx: number
  borderPx: number
  /** Normalized clamped layout fractions matching the computed pixel rectangle. */
  normalized: RecordingCameraLayout
}

export const RECORDING_QUALITY_CRF: Readonly<Record<RecordingQualityPreset, { crf: number; preset: string; label: string }>> = Object.freeze({
  high: { crf: 18, preset: 'veryfast', label: '高画质' },
  balanced: { crf: 22, preset: 'veryfast', label: '均衡' },
  compact: { crf: 26, preset: 'veryfast', label: '省空间' },
})

const CAMERA_MIN_WIDTH = 0.08
const CAMERA_MAX_WIDTH = 0.6

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function toEvenFloor(value: number, min = 2): number {
  const floored = Math.floor(value)
  const even = floored - (floored % 2)
  return Math.max(min, even)
}

export function normalizeRecordingPreferences(raw: unknown): RecordingPreferences {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<RecordingPreferences>
  const videoSource: RecordingVideoSource = input.videoSource === 'commentary' ? 'commentary' : 'official'
  const audioSource: RecordingAudioSource = input.audioSource === 'official' ? 'official' : 'commentary'
  const includeCamera = typeof input.includeCamera === 'boolean' ? input.includeCamera : DEFAULT_RECORDING_PREFERENCES.includeCamera
  const quality: RecordingQualityPreset = input.quality === 'balanced' || input.quality === 'compact' ? input.quality : 'high'
  const resolution: RecordingResolutionPreset = input.resolution === '1080p' || input.resolution === '720p' ? input.resolution : 'source'
  const fps: RecordingFpsPreset = input.fps === '60' || input.fps === '30' ? input.fps : 'source'
  const saveDirectory = typeof input.saveDirectory === 'string' && input.saveDirectory.trim().length > 0
    ? input.saveDirectory.trim()
    : null
  const saveMode: RecordingSaveMode = input.saveMode === 'directory' && saveDirectory ? 'directory' : 'ask'
  const replaySeconds: RecordingReplaySeconds = input.replaySeconds === 30 || input.replaySeconds === 180 ? input.replaySeconds : 60
  return {
    videoSource,
    audioSource,
    includeCamera,
    quality,
    resolution,
    fps,
    saveMode,
    saveDirectory,
    replaySeconds,
  }
}

export function normalizeRecordingCameraLayout(raw: unknown, fallbackEnabled = true): RecordingCameraLayout {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<RecordingCameraLayout>
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : fallbackEnabled,
    x: clamp(finiteOr(input.x, DEFAULT_RECORDING_CAMERA_LAYOUT.x), 0, 1),
    y: clamp(finiteOr(input.y, DEFAULT_RECORDING_CAMERA_LAYOUT.y), 0, 1),
    width: clamp(finiteOr(input.width, DEFAULT_RECORDING_CAMERA_LAYOUT.width), CAMERA_MIN_WIDTH, CAMERA_MAX_WIDTH),
    radius: clamp(Math.round(finiteOr(input.radius, DEFAULT_RECORDING_CAMERA_LAYOUT.radius)), 0, 40),
    border: clamp(Math.round(finiteOr(input.border, DEFAULT_RECORDING_CAMERA_LAYOUT.border)), 0, 8),
  }
}

/**
 * Compute output dimensions for composited export. Always returns even positive dimensions
 * preserving source aspect ratio and never upscaling above the source resolution.
 */
export function computeOutputDimensions(
  sourceWidth: number,
  sourceHeight: number,
  preset: RecordingResolutionPreset,
): { width: number; height: number } {
  const safeW = Number.isFinite(sourceWidth) && sourceWidth >= 16 ? sourceWidth : 1920
  const safeH = Number.isFinite(sourceHeight) && sourceHeight >= 16 ? sourceHeight : 1080
  if (preset === 'source') {
    return { width: toEvenFloor(safeW, 16), height: toEvenFloor(safeH, 16) }
  }
  const maxWidth = preset === '720p' ? 1280 : 1920
  const maxHeight = preset === '720p' ? 720 : 1080
  const scale = Math.min(1, maxWidth / safeW, maxHeight / safeH)
  return {
    width: toEvenFloor(safeW * scale, 16),
    height: toEvenFloor(safeH * scale, 16),
  }
}

/**
 * Convert normalized ROI crop into strictly bounded, non-zero pixel bounds inside the
 * commentary video frame (minimum 2x2 so FFmpeg `crop` never fails near frame edges).
 */
export function computeSafeCropPixels(
  crop: RoiRect,
  sourceWidth: number,
  sourceHeight: number,
): CameraCropPixels | null {
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth < 4 || sourceHeight < 4) {
    return null
  }
  const frameW = Math.floor(sourceWidth)
  const frameH = Math.floor(sourceHeight)
  const rx = clamp(finiteOr(crop.x, 0), 0, 1)
  const ry = clamp(finiteOr(crop.y, 0), 0, 1)
  const rw = clamp(finiteOr(crop.w, 0), 0, 1)
  const rh = clamp(finiteOr(crop.h, 0), 0, 1)
  if (rw < 0.02 || rh < 0.02) return null

  const maxX = Math.max(0, frameW - 2)
  const maxY = Math.max(0, frameH - 2)
  const x = clamp(Math.round(rx * frameW), 0, maxX)
  const y = clamp(Math.round(ry * frameH), 0, maxY)
  const rawW = Math.max(2, Math.round(rw * frameW))
  const rawH = Math.max(2, Math.round(rh * frameH))
  const width = Math.max(2, Math.min(rawW, frameW - x))
  const height = Math.max(2, Math.min(rawH, frameH - y))
  return { x, y, width, height }
}

export function computeCropDisplayAspect(crop: CameraCropPixels, sar = 1): number {
  const safeSar = Number.isFinite(sar) && sar > 0 ? sar : 1
  const aspect = (crop.width * safeSar) / Math.max(1, crop.height)
  return Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
}

/**
 * Compute pixel-exact camera crop and destination overlay geometry on the final output canvas.
 * Shared verbatim between the React preview stage and the main-process FFmpeg overlay filter.
 */
export function computeCameraOverlayPixels(input: {
  outputWidth: number
  outputHeight: number
  commentaryWidth: number
  commentaryHeight: number
  commentarySar?: number
  crop: RoiRect
  layout: RecordingCameraLayout
}): CameraOverlayPixels | null {
  const outW = toEvenFloor(input.outputWidth, 16)
  const outH = toEvenFloor(input.outputHeight, 16)
  const crop = computeSafeCropPixels(input.crop, input.commentaryWidth, input.commentaryHeight)
  if (!crop) return null

  const norm = normalizeRecordingCameraLayout(input.layout, input.layout.enabled)
  const aspect = computeCropDisplayAspect(crop, input.commentarySar ?? 1)
  const maxW = Math.min(outW, Math.max(2, Math.floor(outW * CAMERA_MAX_WIDTH)))
  const maxH = Math.min(outH, Math.max(2, Math.floor(outH * 0.92)))

  let rawDestW = Math.min(maxW, Math.max(2, norm.width * outW))
  let rawDestH = rawDestW / aspect
  if (rawDestH > maxH) {
    rawDestH = maxH
    rawDestW = rawDestH * aspect
  }
  if (rawDestW > outW) {
    rawDestW = outW
    rawDestH = rawDestW / aspect
  }

  const destW = Math.min(outW, toEvenFloor(rawDestW, 2))
  const destH = Math.min(outH, toEvenFloor(rawDestH, 2))
  const destX = clamp(Math.round(norm.x * outW), 0, Math.max(0, outW - destW))
  const destY = clamp(Math.round(norm.y * outH), 0, Math.max(0, outH - destH))

  const scaleFactor = Math.min(outW / 1920, outH / 1080)
  const maxRadius = Math.floor(Math.min(destW, destH) / 2)
  const radiusPx = clamp(Math.round(norm.radius * scaleFactor), 0, maxRadius)
  const borderPx = clamp(Math.round(norm.border * scaleFactor), 0, Math.max(0, Math.floor(Math.min(destW, destH) / 8)))

  return {
    crop,
    destX,
    destY,
    destW,
    destH,
    radiusPx,
    borderPx,
    normalized: {
      enabled: norm.enabled,
      x: destX / outW,
      y: destY / outH,
      width: destW / outW,
      radius: norm.radius,
      border: norm.border,
    },
  }
}

export function snapCameraLayoutToCorner(
  layout: RecordingCameraLayout,
  corner: CameraCornerPreset,
  outputWidth: number,
  outputHeight: number,
  cropAspect: number,
  marginFraction = 0.02,
): RecordingCameraLayout {
  const safeOutW = Math.max(16, outputWidth)
  const safeOutH = Math.max(16, outputHeight)
  const safeAspect = Number.isFinite(cropAspect) && cropAspect > 0 ? cropAspect : 16 / 9
  const widthFrac = clamp(layout.width, CAMERA_MIN_WIDTH, CAMERA_MAX_WIDTH)
  const boxW = Math.min(safeOutW, widthFrac * safeOutW)
  const boxH = Math.min(safeOutH * 0.92, boxW / safeAspect)
  const actualW = Math.min(boxW, boxH * safeAspect)
  const wFrac = actualW / safeOutW
  const hFrac = boxH / safeOutH
  const marginX = clamp(marginFraction, 0, 0.1)
  const marginY = clamp(marginFraction * (safeOutW / safeOutH), 0, 0.1)

  const x = corner === 'top-right' || corner === 'bottom-right'
    ? Math.max(0, 1 - wFrac - marginX)
    : Math.min(Math.max(0, 1 - wFrac), marginX)
  const y = corner === 'bottom-left' || corner === 'bottom-right'
    ? Math.max(0, 1 - hFrac - marginY)
    : Math.min(Math.max(0, 1 - hFrac), marginY)

  return {
    ...normalizeRecordingCameraLayout(layout, layout.enabled),
    x,
    y,
    width: wFrac,
  }
}
