/**
 * Capture only exists while switched on, consolidates screenshot, video recording, and GIF
 * under one dock button, and cancels active recordings on user cancel or unmount.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { FeatureEvent } from '../../../electron/featureContracts'
import { Session } from '../../app/session'
import { SessionProvider } from '../../app/SessionContext'
import { DEFAULT_RECORDING_PREFERENCES, type RecordingPreferences } from '../../core/recordingLayout'
import type { CacheRecordingJobView } from '../../../electron/recordingManager'
import { CaptureControls, CaptureSettings } from './Capture'

vi.mock('../../media/frameCapture', () => ({
  captureVideoFrame: vi.fn((_video: HTMLVideoElement, width?: number) => `data:image/png;base64,${width ?? 'full'}`),
}))

type Call = { method: string; args: unknown }
let calls: Call[] = []
let listeners: Array<(event: FeatureEvent) => void> = []
let enabled = true
let preferences: RecordingPreferences = { ...DEFAULT_RECORDING_PREFERENCES }
let cacheRecording: CacheRecordingJobView | null = null
let cacheAvailable = false
let appendDelay = 0
let hangAppend = false
let inFlight = 0
let maxInFlight = 0

const state = () => ({ settings: { version: 2 as const, enabled, preferences: { ...preferences } }, recordings: [], videoRecordings: [], cacheRecording })

beforeEach(() => {
  calls = []
  listeners = []
  enabled = true
  preferences = { ...DEFAULT_RECORDING_PREFERENCES }
  cacheRecording = null
  cacheAvailable = false
  appendDelay = 0
  hangAppend = false
  inFlight = 0
  maxInFlight = 0
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string, args: unknown) => {
      calls.push({ method, args })
      switch (method) {
        case 'getCaptureState': return { ok: true, value: state() }
        case 'setCaptureEnabled': enabled = (args as { enabled: boolean }).enabled; return { ok: true, value: state() }
        case 'setCapturePreferences': preferences = { ...preferences, ...(args as Partial<RecordingPreferences>) }; return { ok: true, value: state() }
        case 'chooseCaptureSaveDirectory': return { ok: true, value: { status: 'selected', path: 'C:/Recordings' } }
        case 'startCacheRecording': {
          if (!cacheAvailable) return { ok: false, code: 'buffer-unavailable', message: '当前播放源未启用本地回看缓存' }
          cacheRecording = {
            id: 'c1',
            mode: 'live',
            phase: 'recording',
            videoRole: 'official',
            audioRole: 'commentary',
            cameraAvailable: true,
            cameraCrop: { x: 0.7, y: 0.7, w: 0.25, h: 0.25 },
            defaultCameraLayout: { enabled: true, x: 0.02, y: 0.7, width: 0.22, radius: 10, border: 2 },
            durationSeconds: 4.5,
            bytes: 2 * 1024 * 1024,
            notice: null,
            exportProgress: null,
            videoProbe: { width: 1920, height: 1080, fps: 60, codec: 'h264' },
            audioProbe: { codec: 'aac' },
            commentaryProbe: { width: 1920, height: 1080, sar: 1, codec: 'h264' },
            createdAt: Date.now() - 4000,
          }
          return { ok: true, value: cacheRecording }
        }
        case 'stopCacheRecording': {
          cacheRecording = cacheRecording ? { ...cacheRecording, phase: 'ready', durationSeconds: 12 } : null
          return { ok: true, value: cacheRecording }
        }
        case 'createReplayClip': {
          const secs = (args as { seconds: number }).seconds
          cacheRecording = {
            id: 'clip-1',
            mode: 'replay-clip',
            phase: 'ready',
            videoRole: 'official',
            audioRole: 'commentary',
            cameraAvailable: true,
            cameraCrop: { x: 0.7, y: 0.7, w: 0.25, h: 0.25 },
            defaultCameraLayout: { enabled: true, x: 0.02, y: 0.7, width: 0.22, radius: 10, border: 2 },
            durationSeconds: secs,
            bytes: 4 * 1024 * 1024,
            notice: null,
            exportProgress: null,
            videoProbe: { width: 1920, height: 1080, fps: 60, codec: 'h264' },
            audioProbe: { codec: 'aac' },
            commentaryProbe: { width: 1920, height: 1080, sar: 1, codec: 'h264' },
            createdAt: Date.now(),
          }
          return { ok: true, value: cacheRecording }
        }
        case 'getRecordingPreviewFrames': return {
          ok: true,
          value: {
            timeSeconds: (args as { timeSeconds: number }).timeSeconds,
            main: { width: 4, height: 4, rgba: new Uint8Array(64) },
            camera: { width: 2, height: 2, rgba: new Uint8Array(16) },
          },
        }
        case 'exportCacheRecording': {
          cacheRecording = null
          const overrides = (args as { overrides?: { camera?: { enabled?: boolean } } }).overrides
          return { ok: true, value: { status: 'saved', path: 'C:/out.mp4', lossless: overrides?.camera?.enabled === false } }
        }
        case 'discardCacheRecording': cacheRecording = null; return { ok: true, value: { discarded: true } }
        case 'savePlaybackScreenshot': return { ok: true, value: { status: 'cancelled', path: null } }
        case 'beginGifRecording': return { ok: true, value: { id: 'g1', frames: 0, maxFrames: 3, options: args, phase: 'recording' } }
        case 'appendGifFrame': {
          const { index } = args as { index: number }
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (hangAppend && index >= 1) await new Promise(() => {})
          await new Promise((resolve) => setTimeout(resolve, appendDelay))
          inFlight -= 1
          return { ok: true, value: { id: 'g1', frames: index + 1, maxFrames: 3, options: {}, phase: 'recording' } }
        }
        case 'finishGifRecording': return { ok: true, value: { status: 'saved', path: 'C:/x.gif' } }
        case 'cancelGifRecording': return { ok: true, value: { cancelled: true } }
        case 'beginVideoRecording': return { ok: true, value: { id: 'v1', format: (args as { format: string }).format, chunks: 0, bytes: 0, phase: 'recording' } }
        case 'appendVideoChunk': {
          const { index, chunk } = args as { index: number; chunk: Uint8Array }
          return { ok: true, value: { id: 'v1', format: 'mp4', chunks: index + 1, bytes: chunk.byteLength, phase: 'recording' } }
        }
        case 'finishVideoRecording': return { ok: true, value: { status: 'saved', path: 'C:/rec.mp4' } }
        case 'cancelVideoRecording': return { ok: true, value: { cancelled: true } }
        default: return { ok: false, code: 'unknown', message: method }
      }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: (listener: (event: FeatureEvent) => void) => {
      listeners.push(listener)
      return () => { listeners = listeners.filter((entry) => entry !== listener) }
    },
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const video = document.createElement('video')
Object.defineProperty(video, 'videoWidth', { value: 1280, configurable: true })
Object.defineProperty(video, 'videoHeight', { value: 720, configurable: true })
Object.defineProperty(video, 'readyState', { value: 4, configurable: true })
const methods = () => calls.map((call) => call.method)

async function openCaptureMenu(): Promise<HTMLElement> {
  const trigger = await screen.findByRole('button', { name: '录制与截图' })
  fireEvent.click(trigger)
  return trigger
}

async function startGif(): Promise<void> {
  await openCaptureMenu()
  fireEvent.click(screen.getByRole('radio', { name: 'GIF' }))
  fireEvent.change(screen.getByLabelText('帧率'), { target: { value: '15' } })
  fireEvent.change(screen.getByLabelText('时长'), { target: { value: '1' } })
  fireEvent.click(screen.getByRole('button', { name: '开始录制' }))
}

describe('CaptureControls', () => {
  it('displays screenshot failure fields without adding details to successful or cancelled saves', async () => {
    render(<CaptureControls source={() => video} />)
    await openCaptureMenu()
    const shoot = screen.getByRole('button', { name: /截取当前画面/ })
    expect(screen.queryByRole('button', { name: '查看原始错误' })).toBeNull()
    vi.mocked(window.streamSyncer!.invoke).mockResolvedValueOnce({ ok: false, code: 'write-failed', message: '截图保存失败', detail: { errno: 'ENOSPC', exitCode: 28, stderr: 'disk full' } } as never)
    fireEvent.click(shoot)
    const status = await screen.findByRole('status')
    fireEvent.click(within(status).getByRole('button', { name: '查看原始错误' }))
    const original = within(status).getByRole('region', { name: '原始错误信息' })
    expect(original).toHaveTextContent('write-failed')
    expect(original).toHaveTextContent('ENOSPC')
    expect(original).toHaveTextContent('exitCode')
    expect(original).toHaveTextContent('disk full')
    fireEvent.click(screen.getByRole('button', { name: '录制与截图' }))
    fireEvent.click(screen.getByRole('button', { name: /截取当前画面/ }))
    expect(await screen.findByText('已取消保存')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看原始错误' })).toBeNull()
  })

  it('renders nothing while capture is disabled and follows the capture topic with a single unified button', async () => {
    enabled = false
    const { container } = render(<CaptureControls source={() => video} />)
    await waitFor(() => expect(methods()).toContain('getCaptureState'))
    expect(container).toBeEmptyDOMElement()
    act(() => {
      for (const listener of listeners) {
        listener({ topic: 'capture', data: { settings: { version: 1, enabled: true }, recordings: [], videoRecordings: [] } })
      }
    })
    expect(await screen.findByRole('button', { name: '录制与截图' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '截图' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'GIF 录制' })).toBeNull()
  })

  it('treats a cancelled screenshot dialog as not an error', async () => {
    render(<CaptureControls source={() => video} />)
    await openCaptureMenu()
    fireEvent.click(screen.getByRole('button', { name: /截取当前画面/ }))
    expect(await screen.findByText('已取消保存')).toBeInTheDocument()
    expect(calls.find((call) => call.method === 'savePlaybackScreenshot')?.args).toEqual({ png: 'data:image/png;base64,full' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('appends GIF frames one at a time with consecutive indexes, then finishes', async () => {
    appendDelay = 15
    render(<CaptureControls source={() => video} />)
    await startGif()
    await waitFor(() => expect(methods()).toContain('finishGifRecording'), { timeout: 2000 })
    const begin = calls.find((call) => call.method === 'beginGifRecording')
    expect(begin?.args).toEqual({ fps: 15, seconds: 1, width: 640 })
    const appends = calls.filter((call) => call.method === 'appendGifFrame').map((call) => call.args as { id: string; index: number; png: string })
    expect(appends.map((args) => args.index)).toEqual([0, 1, 2])
    expect(appends.every((args) => args.id === 'g1' && args.png === 'data:image/png;base64,640')).toBe(true)
    expect(maxInFlight).toBe(1)
    expect(await screen.findByText('GIF 已保存')).toBeInTheDocument()
  })

  it('rejects out-of-range GIF form values without contacting the main process', async () => {
    render(<CaptureControls source={() => video} />)
    await openCaptureMenu()
    fireEvent.click(screen.getByRole('radio', { name: 'GIF' }))
    fireEvent.change(screen.getByLabelText('帧率'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: '开始录制' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('帧率须为 1 至 15 之间的整数')
    expect(methods()).not.toContain('beginGifRecording')
  })

  it('cancels GIF recording from the popover and on unmount', async () => {
    hangAppend = true
    render(<CaptureControls source={() => video} />)
    await startGif()
    await screen.findByText('GIF 1/3', {}, { timeout: 2000 })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(calls).toContainEqual({ method: 'cancelGifRecording', args: { id: 'g1' } }))
    expect(methods()).not.toContain('finishGifRecording')
    expect(screen.queryByText(/GIF 1\/3/)).toBeNull()

    cleanup()
    calls = []
    const view = render(<CaptureControls source={() => video} />)
    await startGif()
    await screen.findByText('GIF 1/3', {}, { timeout: 2000 })
    view.unmount()
    await waitFor(() => expect(calls).toContainEqual({ method: 'cancelGifRecording', args: { id: 'g1' } }))
  })

  it('starts, streams, stops and saves video recording with optional camera overlay toggle', async () => {
    class FakeMediaStream {
      private tracks: MediaStreamTrack[]
      constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks }
      getTracks() { return this.tracks }
      getVideoTracks() { return this.tracks }
      getAudioTracks() { return [] }
      addEventListener() {}
      removeEventListener() {}
    }
    class FakeMediaRecorder {
      static isTypeSupported = (mime: string) => mime === 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'
      state: 'inactive' | 'recording' = 'inactive'
      ondataavailable: ((event: BlobEvent) => void) | null = null
      onerror: (() => void) | null = null
      private stopListeners: Array<() => void> = []
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        const payload = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50, 0, 0, 0, 0, 1, 2, 3, 4])
        this.ondataavailable?.({ data: { size: payload.byteLength, arrayBuffer: async () => payload.buffer } } as unknown as BlobEvent)
        for (const listener of this.stopListeners.splice(0)) listener()
      }
      addEventListener(type: string, listener: () => void) { if (type === 'stop') this.stopListeners.push(listener) }
      removeEventListener(_type: string, listener: () => void) { this.stopListeners = this.stopListeners.filter(item => item !== listener) }
    }
    vi.stubGlobal('MediaStream', FakeMediaStream)
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('AudioContext', undefined)
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const el = createElement(tag, options)
      if (tag === 'canvas') {
        Object.assign(el, {
          getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
          captureStream: () => new FakeMediaStream([{ stop: vi.fn(), readyState: 'live' } as unknown as MediaStreamTrack]),
        })
      }
      return el
    }) as typeof document.createElement)

    render(<CaptureControls source={() => video} cameraOverlayActive />)
    await openCaptureMenu()
    const cameraToggle = screen.getByRole('switch', { name: '默认包含框选后的摄像头' })
    expect(cameraToggle).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '开始录屏' }))
    await screen.findByText('实时录屏中')
    fireEvent.click(screen.getByRole('button', { name: '停止并保存' }))
    await waitFor(() => expect(methods()).toContain('finishVideoRecording'))
    expect(calls.find(c => c.method === 'beginVideoRecording')?.args).toEqual({ format: 'mp4' })
    expect(calls.filter(c => c.method === 'appendVideoChunk')).toHaveLength(1)
    expect(await screen.findByText('录屏已保存')).toBeInTheDocument()
  })

  it('starts cache-backed recording, opens export preview modal, customizes camera corner, and exports MP4', async () => {
    cacheAvailable = true
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const el = createElement(tag, options)
      if (tag === 'canvas') {
        Object.assign(el, { getContext: () => ({ putImageData: vi.fn() }) })
      }
      return el
    }) as typeof document.createElement)
    vi.stubGlobal('ImageData', class FakeImageData { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} })

    render(
      <CaptureControls
        source={() => video}
        cameraOverlayActive
        cameraConfig={{ crop: { x: 0.7, y: 0.7, w: 0.25, h: 0.25 }, window: { x: 0.02, y: 0.7, width: 0.22, radius: 10, border: 2 }, enabled: true, updatedAt: 1 }}
      />,
    )
    await openCaptureMenu()
    fireEvent.click(screen.getByRole('button', { name: '开始录屏' }))
    await screen.findByText('缓存无损录屏中')
    fireEvent.click(screen.getByRole('button', { name: '停止并预览导出' }))
    const dialog = await screen.findByRole('dialog', { name: '导出录屏' })
    expect(within(dialog).getByText(/FFmpeg 合成导出/)).toBeInTheDocument()
    // Snap camera to top-right corner and export
    fireEvent.click(within(dialog).getByRole('button', { name: '右上' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '合成导出 MP4' }))
    await waitFor(() => expect(methods()).toContain('exportCacheRecording'))
    const exportCall = calls.find(c => c.method === 'exportCacheRecording')?.args as { id: string; overrides: { camera: { x: number; y: number; enabled: boolean } } }
    expect(exportCall.id).toBe('c1')
    expect(exportCall.overrides.camera.enabled).toBe(true)
    expect(exportCall.overrides.camera.x).toBeGreaterThan(0.7)
    expect(exportCall.overrides.camera.y).toBeLessThan(0.1)
    expect(await screen.findByText('录屏已合成并保存为 MP4')).toBeInTheDocument()
  })

  it('switches to lossless export banner when camera is turned off inside replay clip modal', async () => {
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const el = createElement(tag, options)
      if (tag === 'canvas') {
        Object.assign(el, { getContext: () => ({ putImageData: vi.fn() }) })
      }
      return el
    }) as typeof document.createElement)
    vi.stubGlobal('ImageData', class FakeImageData { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} })

    render(<CaptureControls source={() => video} cameraOverlayActive />)
    await openCaptureMenu()
    fireEvent.click(screen.getByRole('button', { name: '1 分钟' }))
    const dialog = await screen.findByRole('dialog', { name: '导出录屏' })
    fireEvent.click(within(dialog).getByRole('switch', { name: /包含框选后的摄像头/ }))
    expect(within(dialog).getByText(/无损直出 MP4/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '无损导出 MP4' }))
    await waitFor(() => expect(methods()).toContain('exportCacheRecording'))
    expect(await screen.findByText('录屏已无损保存为 MP4')).toBeInTheDocument()
  })

  it('routes screenshot and closed-popover GIF completions once to Session notices without rendering dock .capture-note', async () => {
    const session = new Session({ createSampler: () => null })
    const noticeSpy = vi.spyOn(session, 'notice')
    appendDelay = 20
    try {
      const { container } = render(
        <SessionProvider session={session}>
          <CaptureControls source={() => video} />
        </SessionProvider>,
      )
      await openCaptureMenu()
      vi.mocked(window.streamSyncer!.invoke).mockResolvedValueOnce({ ok: true, value: { status: 'saved', path: 'C:/shot.png' } } as never)
      fireEvent.click(screen.getByRole('button', { name: /截取当前画面/ }))
      await waitFor(() => expect(noticeSpy).toHaveBeenCalledWith('info', '截图已保存', undefined))
      expect(container.querySelector('.capture-note')).toBeNull()

      noticeSpy.mockClear()
      await startGif()
      // Close the popover while recording is still in flight; completion must route once to Session notices.
      fireEvent.click(screen.getByRole('button', { name: '录制与截图' }))
      await waitFor(() => expect(methods()).toContain('finishGifRecording'), { timeout: 2000 })
      expect(noticeSpy).toHaveBeenCalledWith('info', 'GIF 已保存', undefined)
      expect(noticeSpy).toHaveBeenCalledTimes(1)
      expect(container.querySelector('.capture-note')).toBeNull()
    } finally {
      session.dispose()
    }
  })
})

describe('CaptureSettings', () => {
  it.each(['failure', 'rejected', 'invalid'] as const)('retries a %s state read and enables the capture switch after recovery', async (failure) => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    if (failure === 'rejected') invoke.mockRejectedValueOnce(new Error('read failed'))
    else invoke.mockResolvedValueOnce((failure === 'failure'
      ? { ok: false, code: 'unavailable', message: '录制与截图状态读取失败' }
      : { ok: true, value: {} }) as never)
    render(<CaptureSettings />)
    expect(screen.getByText('正在读取录制与截图状态')).toBeInTheDocument()
    const toggle = screen.getByRole('switch', { name: /启用录制与截图/ })
    expect(toggle).toBeDisabled()
    expect(await screen.findByRole('alert')).toHaveTextContent(failure === 'rejected' ? '无法连接 Fy1Sync' : '录制与截图状态读取失败')
    expect(screen.queryByText('正在读取录制与截图状态')).toBeNull()
    expect(toggle).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(invoke.mock.calls.filter(([method]) => method === 'getCaptureState')).toHaveLength(2)
  })

  it('keeps a capture event newer than a pending retry response', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    invoke.mockResolvedValueOnce({ ok: false, code: 'unavailable', message: '读取失败' } as never)
    render(<CaptureSettings />)
    await screen.findByRole('alert')
    let finish!: (value: { ok: true; value: ReturnType<typeof state> }) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }) as never)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    act(() => { for (const listener of listeners) listener({ topic: 'capture', data: state() }) })
    await act(async () => finish({ ok: true, value: { settings: { version: 2, enabled: false, preferences: { ...DEFAULT_RECORDING_PREFERENCES } }, recordings: [], videoRecordings: [], cacheRecording: null } }))
    expect(screen.getByRole('switch', { name: /启用录制与截图/ })).toBeChecked()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('switches capture on through setCaptureEnabled and expands recording preferences panel', async () => {
    enabled = false
    render(<CaptureSettings />)
    const toggle = await screen.findByRole('switch', { name: /启用录制与截图/ })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(screen.queryByLabelText('录屏参数设置')).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => expect(calls).toContainEqual({ method: 'setCaptureEnabled', args: { enabled: true } }))
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.getByLabelText('录屏参数设置')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '源画面' })).toBeChecked()
    expect(screen.getByRole('radio', { name: '解说声音' })).toBeChecked()
    expect(screen.getByRole('switch', { name: /默认包含框选后的摄像头/ })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: '1080p' }))
    await waitFor(() => expect(calls).toContainEqual({ method: 'setCapturePreferences', args: { resolution: '1080p' } }))
  })

  it('hides CaptureControls when idle without unmounting and preserves an active GIF recording if hidden mid-capture', async () => {
    hangAppend = true
    const video = document.createElement('video')
    Object.defineProperty(video, 'readyState', { value: 2 })
    Object.defineProperty(video, 'videoWidth', { value: 1280 })
    Object.defineProperty(video, 'videoHeight', { value: 720 })

    const { rerender } = render(<CaptureControls source={() => video} hidden={false} />)
    const trigger = await screen.findByRole('button', { name: '录制与截图' })

    // Hiding while idle removes the button cleanly without cancelling anything.
    rerender(<CaptureControls source={() => video} hidden={true} />)
    expect(screen.queryByRole('button', { name: '录制与截图' })).toBeNull()

    // Showing again, starting a GIF recording, then hiding mid-capture MUST NOT cancel or hide the active recording.
    rerender(<CaptureControls source={() => video} hidden={false} />)
    const shownTrigger = await screen.findByRole('button', { name: '录制与截图' })
    fireEvent.click(shownTrigger)
    fireEvent.click(screen.getByRole('radio', { name: 'GIF' }))
    fireEvent.click(screen.getByRole('button', { name: '开始录制' }))
    await waitFor(() => expect(calls.some(c => c.method === 'beginGifRecording')).toBe(true))
    await screen.findByText(/GIF 1\/3/)

    rerender(<CaptureControls source={() => video} hidden={true} />)
    expect(calls.some(c => c.method === 'cancelGifRecording')).toBe(false)
    expect(screen.getByRole('button', { name: '录制与截图' })).toBeInTheDocument()
    expect(screen.getByText(/GIF 1\/3/)).toBeInTheDocument()

    // Explicit user cancel ends the recording, and then hidden={true} takes effect cleanly.
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(calls.some(c => c.method === 'cancelGifRecording')).toBe(true))
    expect(screen.queryByRole('button', { name: '录制与截图' })).toBeNull()
    expect(trigger).not.toBeNull()
  })
})
