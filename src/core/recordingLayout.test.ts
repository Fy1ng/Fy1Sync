import { describe, expect, it } from 'vitest'
import {
  computeCameraOverlayPixels,
  computeOutputDimensions,
  computeSafeCropPixels,
  DEFAULT_RECORDING_CAMERA_LAYOUT,
  DEFAULT_RECORDING_PREFERENCES,
  normalizeRecordingCameraLayout,
  normalizeRecordingPreferences,
  snapCameraLayoutToCorner,
} from './recordingLayout'

describe('recordingLayout', () => {
  it('normalizes recording preferences safely with defaults', () => {
    expect(normalizeRecordingPreferences(undefined)).toEqual(DEFAULT_RECORDING_PREFERENCES)
    expect(normalizeRecordingPreferences({
      videoSource: 'commentary',
      audioSource: 'official',
      includeCamera: false,
      quality: 'compact',
      resolution: '720p',
      fps: '60',
      saveMode: 'directory',
      saveDirectory: '  ',
      replaySeconds: 180,
    })).toEqual({
      videoSource: 'commentary',
      audioSource: 'official',
      includeCamera: false,
      quality: 'compact',
      resolution: '720p',
      fps: '60',
      saveMode: 'ask',
      saveDirectory: null,
      replaySeconds: 180,
    })
  })

  it('computes even output dimensions without upscaling', () => {
    expect(computeOutputDimensions(2560, 1440, 'source')).toEqual({ width: 2560, height: 1440 })
    expect(computeOutputDimensions(2560, 1440, '1080p')).toEqual({ width: 1920, height: 1080 })
    expect(computeOutputDimensions(1280, 720, '1080p')).toEqual({ width: 1280, height: 720 })
    expect(computeOutputDimensions(1921, 1081, 'source')).toEqual({ width: 1920, height: 1080 })
    expect(computeOutputDimensions(1920, 1080, '720p')).toEqual({ width: 1280, height: 720 })
  })

  it('keeps crop pixels non-zero and in bounds near frame edges', () => {
    const edge = computeSafeCropPixels({ x: 0.999, y: 0.999, w: 0.05, h: 0.05 }, 1920, 1080)
    expect(edge).not.toBeNull()
    expect(edge!.x + edge!.width).toBeLessThanOrEqual(1920)
    expect(edge!.y + edge!.height).toBeLessThanOrEqual(1080)
    expect(edge!.width).toBeGreaterThanOrEqual(2)
    expect(edge!.height).toBeGreaterThanOrEqual(2)
    expect(computeSafeCropPixels({ x: 0, y: 0, w: 0.01, h: 0.5 }, 1920, 1080)).toBeNull()
  })

  it('computes clamped even pixel overlay rects matching preview and FFmpeg', () => {
    const rect = computeCameraOverlayPixels({
      outputWidth: 1920,
      outputHeight: 1080,
      commentaryWidth: 1920,
      commentaryHeight: 1080,
      crop: { x: 0.75, y: 0.7, w: 0.25, h: 0.3 },
      layout: { ...DEFAULT_RECORDING_CAMERA_LAYOUT, x: 0.95, y: 0.95, width: 0.22 },
    })
    expect(rect).not.toBeNull()
    expect(rect!.destW % 2).toBe(0)
    expect(rect!.destH % 2).toBe(0)
    expect(rect!.destX + rect!.destW).toBeLessThanOrEqual(1920)
    expect(rect!.destY + rect!.destH).toBeLessThanOrEqual(1080)
    expect(rect!.radiusPx).toBe(10)
    expect(rect!.borderPx).toBe(2)
  })

  it('snaps camera layout cleanly to all four corners', () => {
    const base = normalizeRecordingCameraLayout({ x: 0.4, y: 0.4, width: 0.25, radius: 8, border: 2 })
    const tl = snapCameraLayoutToCorner(base, 'top-left', 1920, 1080, 16 / 9)
    const br = snapCameraLayoutToCorner(base, 'bottom-right', 1920, 1080, 16 / 9)
    expect(tl.x).toBeCloseTo(0.02, 2)
    expect(tl.y).toBeCloseTo(0.0355, 2)
    expect(br.x).toBeGreaterThan(0.7)
    expect(br.y).toBeGreaterThan(0.7)
  })
})
