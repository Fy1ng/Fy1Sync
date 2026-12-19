import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeRecordingDimensions,
  drawCompositeRecordingFrame,
  pickRecordingMimeType,
  PlaybackVideoRecorder,
  type VideoRecorderFrameState,
} from './videoRecorder'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mockVideo(width: number, height: number, readyState = 4): HTMLVideoElement {
  const video = document.createElement('video')
  Object.defineProperty(video, 'videoWidth', { value: width, configurable: true })
  Object.defineProperty(video, 'videoHeight', { value: height, configurable: true })
  Object.defineProperty(video, 'readyState', { value: readyState, configurable: true })
  Object.defineProperty(video, 'paused', { value: false, configurable: true })
  video.volume = 0.8
  video.muted = false
  return video
}

describe('videoRecorder helpers', () => {
  it('picks MP4 ahead of WebM and returns null when unsupported', () => {
    expect(pickRecordingMimeType({ isTypeSupported: m => m.startsWith('video/mp4') })).toEqual({
      mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      format: 'mp4',
    })
    expect(pickRecordingMimeType({ isTypeSupported: m => m === 'video/webm;codecs=vp9,opus' })).toEqual({
      mimeType: 'video/webm;codecs=vp9,opus',
      format: 'webm',
    })
    expect(pickRecordingMimeType({ isTypeSupported: () => false })).toBeNull()
  })

  it('caps recording dimensions to 1920x1080 with even pixel sizes', () => {
    expect(computeRecordingDimensions(2560, 1440)).toEqual({ width: 1920, height: 1080 })
    expect(computeRecordingDimensions(1281, 721)).toEqual({ width: 1280, height: 720 })
    expect(computeRecordingDimensions(0, 0)).toEqual({ width: 1280, height: 720 })
  })

  it('draws the streamer camera overlay only when visible, enabled, and included', () => {
    const drawImage = vi.fn()
    const ctx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 0,
      fillRect: vi.fn(),
      drawImage,
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      clip: vi.fn(),
      stroke: vi.fn(),
    } as unknown as CanvasRenderingContext2D

    const official = mockVideo(1920, 1080)
    const commentary = mockVideo(1920, 1080)
    const baseState: VideoRecorderFrameState = {
      mainRole: 'official',
      mainStatus: 'ready',
      mainVideo: official,
      commentaryStatus: 'ready',
      commentaryVideo: commentary,
      videos: { official, commentary },
      camera: {
        visible: true,
        config: {
          crop: { x: 0.7, y: 0.6, w: 0.25, h: 0.3 },
          window: { x: 0.02, y: 0.7, width: 0.22, radius: 8, border: 2 },
          enabled: true,
          updatedAt: 1,
        },
        stageSize: { width: 1280, height: 720 },
      },
    }

    expect(drawCompositeRecordingFrame(ctx, 1920, 1080, baseState, true)).toBe(true)
    expect(drawImage).toHaveBeenCalledTimes(2)
    expect(drawImage.mock.calls[0]![0]).toBe(official)
    expect(drawImage.mock.calls[1]![0]).toBe(commentary)

    // When camera is hidden on stage (e.g. switched to commentary), do not draw it even if includeCamera is true.
    drawImage.mockClear()
    drawCompositeRecordingFrame(ctx, 1920, 1080, {
      ...baseState,
      camera: { ...baseState.camera, visible: false },
    }, true)
    expect(drawImage).toHaveBeenCalledTimes(1)

    // When includeCamera is false, skip camera draw even if visible.
    drawImage.mockClear()
    drawCompositeRecordingFrame(ctx, 1920, 1080, baseState, false)
    expect(drawImage).toHaveBeenCalledTimes(1)
  })
})

describe('PlaybackVideoRecorder', () => {
  it('slices oversized MediaRecorder chunks, drains uploads on stop, and enforces backpressure limit', async () => {
    class FakeMediaStream {
      private tracks: MediaStreamTrack[]
      constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks }
      getTracks() { return this.tracks }
      getVideoTracks() { return this.tracks }
      getAudioTracks() { return [] }
      addEventListener() {}
      removeEventListener() {}
    }

    let lastRecorder: FakeMediaRecorder | null = null
    class FakeMediaRecorder {
      static isTypeSupported = (mime: string) => mime === 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'
      state: 'inactive' | 'recording' = 'inactive'
      ondataavailable: ((event: BlobEvent) => void) | null = null
      onerror: (() => void) | null = null
      private stopListeners: Array<() => void> = []
      constructor() { lastRecorder = this }
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: { size: 10, arrayBuffer: async () => new Uint8Array(10).fill(7).buffer } } as unknown as BlobEvent)
        for (const listener of this.stopListeners.splice(0)) listener()
      }
      addEventListener(type: string, listener: () => void) {
        if (type === 'stop') this.stopListeners.push(listener)
      }
      removeEventListener(_type: string, listener: () => void) {
        this.stopListeners = this.stopListeners.filter(item => item !== listener)
      }
    }

    vi.stubGlobal('MediaStream', FakeMediaStream)
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('AudioContext', undefined)

    const fakeTrack = { stop: vi.fn(), readyState: 'live' } as unknown as MediaStreamTrack
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const el = createElement(tag, options)
      if (tag === 'canvas') {
        Object.assign(el, {
          getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
          captureStream: () => new FakeMediaStream([fakeTrack]),
        })
      }
      return el
    }) as typeof document.createElement)

    const video = mockVideo(1280, 720)
    const received: Array<{ index: number; length: number; backingLength: number }> = []
    const onError = vi.fn()
    const recorder = new PlaybackVideoRecorder({
      getFrameState: () => ({
        mainRole: 'official',
        mainStatus: 'ready',
        mainVideo: video,
        commentaryStatus: 'empty',
        commentaryVideo: null,
        videos: { official: video, commentary: null },
        camera: { visible: false, config: null, stageSize: { width: 1280, height: 720 } },
      }),
      includeCamera: false,
      maxChunkBytes: 4,
      maxPendingBytes: 100,
      onChunk: async (index, chunk) => {
        received.push({ index, length: chunk.byteLength, backingLength: chunk.buffer.byteLength })
      },
      onError,
    })

    await recorder.start()
    expect(lastRecorder).not.toBeNull()
    const stats = await recorder.stop()
    expect(onError).not.toHaveBeenCalled()
    expect(received).toEqual([
      { index: 0, length: 4, backingLength: 4 },
      { index: 1, length: 4, backingLength: 4 },
      { index: 2, length: 2, backingLength: 2 },
    ])
    expect(stats).toEqual({ chunks: 3, bytes: 10 })
    expect(fakeTrack.stop).toHaveBeenCalled()

    // Backpressure overflow aborts cleanly and reports error.
    const overflowError = vi.fn()
    const slowRecorder = new PlaybackVideoRecorder({
      getFrameState: () => ({
        mainRole: 'official',
        mainStatus: 'ready',
        mainVideo: video,
        commentaryStatus: 'empty',
        commentaryVideo: null,
        videos: { official: video, commentary: null },
        camera: { visible: false, config: null, stageSize: { width: 1280, height: 720 } },
      }),
      includeCamera: false,
      maxPendingBytes: 8,
      onChunk: async () => new Promise(() => {}),
      onError: overflowError,
    })
    await slowRecorder.start()
    lastRecorder!.ondataavailable?.({ data: { size: 12, arrayBuffer: async () => new Uint8Array(12).buffer } } as unknown as BlobEvent)
    expect(overflowError).toHaveBeenCalledTimes(1)
    expect((overflowError.mock.calls[0]![0] as Error).message).toContain('磁盘写入过慢')
    slowRecorder.cancel()
  })

  it('keeps narrow/tall camera overlays inside 16:9 canvas bounds even when stage aspect ratio is square', () => {
    const drawImage = vi.fn()
    const ctx = {
      fillStyle: '',
      fillRect: vi.fn(),
      drawImage,
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      clip: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
    } as unknown as CanvasRenderingContext2D

    const mainVideo = mockVideo(1920, 1080)
    const camVideo = mockVideo(1920, 1080)
    drawCompositeRecordingFrame(ctx, 1920, 1080, {
      mainRole: 'official',
      mainStatus: 'ready',
      mainVideo,
      commentaryStatus: 'ready',
      commentaryVideo: camVideo,
      videos: { official: mainVideo, commentary: camVideo },
      camera: {
        visible: true,
        config: {
          crop: { x: 0.1, y: 0.1, w: 0.2, h: 0.8 }, // tall narrow crop: 384x864 (aspect ~0.444)
          window: { x: 0.6, y: 0.2, width: 0.45, radius: 12, border: 2 },
          enabled: true,
          updatedAt: 1,
        },
        stageSize: { width: 900, height: 900 }, // square stage vs 16:9 canvas
        safeInsets: { top: 48, right: 16, bottom: 72, left: 16 },
      },
    }, true)

    expect(drawImage).toHaveBeenCalledTimes(2)
    const camCall = drawImage.mock.calls[1]!
    const destX = camCall[5] as number
    const destY = camCall[6] as number
    const destW = camCall[7] as number
    const destH = camCall[8] as number
    expect(destW).toBeGreaterThan(0)
    expect(destH).toBeGreaterThan(0)
    expect(destX).toBeGreaterThanOrEqual(0)
    expect(destY).toBeGreaterThanOrEqual(0)
    expect(destX + destW).toBeLessThanOrEqual(1920.01)
    expect(destY + destH).toBeLessThanOrEqual(1080.01)
    expect(destW / destH).toBeCloseTo((0.2 * 1920) / (0.8 * 1080), 2)
  })
})
