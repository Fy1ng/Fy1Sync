/**
 * Screenshot, cache-backed video recording (with FFmpeg lossless/composited export &
 * custom export-time camera positioning), instant replay clips, and GIF capture.
 *
 * `CaptureControls` sits as a single unified button in the player's dock and renders nothing
 * while capture is switched off; `CaptureSettings` renders the master switch and, once enabled,
 * a compact recording preferences panel directly underneath.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { useOptionalSession } from '../../app/SessionContext'
import type { CameraConfig } from '../../app/camera'
import type { GifOptions, GifRecording, MediaCapture, VideoRecordingFormat } from '../../../electron/mediaCapture'
import type { CacheExportResult, CacheRecordingAnchors, CacheRecordingJobView } from '../../../electron/recordingManager'
import { captureVideoFrame } from '../../media/frameCapture'
import {
  PlaybackVideoRecorder,
  type VideoRecorderFrameState,
} from '../../media/videoRecorder'
import {
  DEFAULT_RECORDING_PREFERENCES,
  type RecordingAudioSource,
  type RecordingFpsPreset,
  type RecordingPreferences,
  type RecordingQualityPreset,
  type RecordingReplaySeconds,
  type RecordingResolutionPreset,
  type RecordingSaveMode,
  type RecordingVideoSource,
} from '../../core/recordingLayout'
import { Icon, Popover, Segmented, Switch, usePopover } from '../kit'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError, errorMessage, type ErrorDetails } from '../../core/errorDetails'
import { ReadError } from '../ReadError'
import { ExportRecordingModal } from './ExportRecordingModal'
import './capture.css'

type CaptureState = ReturnType<MediaCapture['state']>
type CaptureTab = 'video' | 'gif'

const LIMITS = {
  fps: { min: 1, max: 15, initial: 10 },
  seconds: { min: 1, max: 30, initial: 5 },
  width: { min: 160, max: 1280, initial: 640 },
} as const

const REPLAY_PRESETS: readonly { value: RecordingReplaySeconds; label: string }[] = [
  { value: 30, label: '30 秒' },
  { value: 60, label: '1 分钟' },
  { value: 180, label: '3 分钟' },
]

function isCaptureState(value: unknown): value is CaptureState {
  const settings = (value as CaptureState | null)?.settings
  return !!settings && typeof settings.enabled === 'boolean' && Array.isArray((value as CaptureState).recordings)
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Subscribe first, then read the snapshot; an event that arrives first wins over it. */
function useCaptureState(): [CaptureState | null, React.Dispatch<React.SetStateAction<CaptureState | null>>, string, ErrorDetails | null, () => void] {
  const [state, setState] = useState<CaptureState | null>(null)
  const [error, setError, errorDetail] = useErrorState('')
  const mounted = useRef(false)
  const revision = useRef(0)
  const refresh = useCallback(async (): Promise<void> => {
    const started = ++revision.current
    setError('')
    try {
      const result = await apiClient.feature('getCaptureState', undefined)
      if (!mounted.current || started !== revision.current) return
      if (result.ok && isCaptureState(result.value)) setState(result.value)
      else setError(result.ok ? '录制与截图状态读取失败，请重试' : result)
    } catch (caught) {
      if (mounted.current && started === revision.current) setError(displayError(caught, '读取录制与截图状态失败，请重试'))
    }
  }, [setError])
  useEffect(() => {
    mounted.current = true
    const off = apiClient.subscribeFeatures((event) => {
      if (event.topic !== 'capture' || !isCaptureState(event.data)) return
      revision.current++
      setState(event.data)
      setError('')
    })
    void refresh()
    return () => { mounted.current = false; revision.current++; off() }
  }, [refresh, setError])
  return [state, setState, error, errorDetail, () => { void refresh() }]
}

const errorText = (error: unknown): string => error instanceof Error && error.message ? error.message : '当前视频帧不可用'

type GifJob = {
  id: string
  cancelled: boolean
  stopping: boolean
  wake: (() => void) | null
}

type VideoJob = {
  id: string
  format: VideoRecordingFormat
  recorder: PlaybackVideoRecorder
  cancelled: boolean
  stopping: boolean
}

type LiveGif = Pick<GifRecording, 'id' | 'frames' | 'maxFrames' | 'phase'>
type LiveVideo = { id: string; format: VideoRecordingFormat; elapsedMs: number; bytes: number; phase: 'recording' | 'saving' }
type Note = { text: string; tone: 'ok' | 'error' | 'plain'; error?: unknown }

function fallbackFrameState(source: () => HTMLVideoElement | null): VideoRecorderFrameState {
  const video = source()
  const ready = Boolean(video && video.readyState >= 2 && video.videoWidth > 0)
  return {
    mainRole: 'official',
    mainStatus: ready ? 'ready' : 'empty',
    mainVideo: video,
    commentaryStatus: 'empty',
    commentaryVideo: null,
    videos: { official: video, commentary: null },
    camera: { visible: false, config: null, stageSize: { width: 0, height: 0 } },
  }
}

export function CaptureControls({
  source,
  getFrameState,
  cameraOverlayActive = false,
  cameraConfig = null,
  sampleAnchors,
  onOpenCaptureSettings,
  hidden = false,
}: {
  source: () => HTMLVideoElement | null
  getFrameState?: () => VideoRecorderFrameState
  cameraOverlayActive?: boolean
  cameraConfig?: CameraConfig | null
  sampleAnchors?: () => CacheRecordingAnchors | undefined
  onOpenCaptureSettings?: () => void
  hidden?: boolean
}): React.ReactNode {
  const session = useOptionalSession()
  const sessionRef = useRef(session)
  sessionRef.current = session
  const [state, setState] = useCaptureState()
  const enabled = state?.settings.enabled === true
  const preferences: RecordingPreferences = state?.settings.preferences ?? DEFAULT_RECORDING_PREFERENCES
  const cacheJob: CacheRecordingJobView | null = state?.cacheRecording ?? null
  const menu = usePopover()
  const menuOpenRef = useRef(menu.open)
  menuOpenRef.current = menu.open
  const [tab, setTab] = useState<CaptureTab>('video')
  const [includeCamera, setIncludeCamera] = useState(true)
  const [shooting, setShooting] = useState(false)
  const [liveGif, setLiveGif] = useState<LiveGif | null>(null)
  const [liveVideo, setLiveVideo] = useState<LiveVideo | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const [form, setForm] = useState({ fps: String(LIMITS.fps.initial), seconds: String(LIMITS.seconds.initial), width: String(LIMITS.width.initial) })
  const [formError, setFormError, formErrorDetail] = useErrorState('')
  const [starting, setStarting] = useState(false)
  const [stoppingCache, setStoppingCache] = useState(false)
  const [exportModalOpen, setExportModalOpen] = useState(false)
  const [liveClockMs, setLiveClockMs] = useState(0)
  const autoOpenedJobIdRef = useRef<string | null>(null)
  const gifJob = useRef<GifJob | null>(null)
  const videoJob = useRef<VideoJob | null>(null)
  const mounted = useRef(true)
  const sourceRef = useRef(source)
  sourceRef.current = source
  const frameStateRef = useRef(getFrameState)
  frameStateRef.current = getFrameState
  const sampleAnchorsRef = useRef(sampleAnchors)
  sampleAnchorsRef.current = sampleAnchors
  const cameraConfigRef = useRef(cameraConfig)
  cameraConfigRef.current = cameraConfig

  useEffect(() => {
    setIncludeCamera(preferences.includeCamera)
  }, [preferences.includeCamera])

  // Auto-open ExportRecordingModal whenever a cache recording transitions to `ready`.
  useEffect(() => {
    if (!cacheJob) {
      autoOpenedJobIdRef.current = null
      setExportModalOpen(false)
      return
    }
    if (cacheJob.phase === 'ready' && autoOpenedJobIdRef.current !== cacheJob.id) {
      autoOpenedJobIdRef.current = cacheJob.id
      menu.close()
      setExportModalOpen(true)
    }
  }, [cacheJob?.id, cacheJob?.phase])

  // Live elapsed timer display while cache recording is active.
  const cacheRecordingActive = cacheJob?.phase === 'recording'
  useEffect(() => {
    if (!cacheRecordingActive || !cacheJob) {
      setLiveClockMs(0)
      return
    }
    const tick = () => setLiveClockMs(Math.max(cacheJob.durationSeconds * 1000, Date.now() - cacheJob.createdAt))
    tick()
    const timer = setInterval(tick, 500)
    return () => clearInterval(timer)
  }, [cacheRecordingActive, cacheJob?.id, cacheJob?.createdAt, cacheJob?.durationSeconds])

  useEffect(() => {
    if (!note) return
    const timer = setTimeout(() => setNote(null), note.tone === 'error' ? 6000 : 3500)
    return () => clearTimeout(timer)
  }, [note])

  useEffect(() => {
    if (!menu.open && session) setNote(null)
  }, [menu.open, session])

  const isPopoverVisible = (): boolean => {
    if (!menuOpenRef.current) return false
    if (typeof HTMLElement === 'undefined' || !('showPopover' in HTMLElement.prototype)) return true
    const node = document.getElementById(menu.popover.id)
    if (!node) return false
    try { return node.matches(':popover-open') } catch { return true }
  }

  const say = (value: unknown, tone: Note['tone'], options?: { preferGlobal?: boolean }): void => {
    if (!mounted.current) return
    const text = errorMessage(value)
    if (sessionRef.current && (options?.preferGlobal || !isPopoverVisible())) {
      setNote(null)
      sessionRef.current.notice(tone === 'error' ? 'error' : 'info', text, tone === 'error' ? value : undefined)
      return
    }
    setNote({ text, tone, ...(tone === 'error' ? { error: value } : {}) })
  }

  const abandonGif = (current: GifJob): void => {
    current.cancelled = true
    current.wake?.()
    if (gifJob.current === current) gifJob.current = null
    if (mounted.current) setLiveGif(null)
    void apiClient.feature('cancelGifRecording', { id: current.id }).then(result => {
      if (!result.ok) say(result, 'error')
    }).catch(caught => say(displayError(caught, '取消录制失败，请重试'), 'error'))
  }

  const abandonVideo = (current: VideoJob, notifyCancelError = true): void => {
    if (current.cancelled) return
    current.cancelled = true
    current.recorder.cancel()
    if (videoJob.current === current) videoJob.current = null
    if (mounted.current) setLiveVideo(null)
    void apiClient.feature('cancelVideoRecording', { id: current.id }).then(result => {
      if (notifyCancelError && !result.ok) say(result, 'error')
    }).catch(caught => {
      if (notifyCancelError) say(displayError(caught, '取消录屏失败，请重试'), 'error')
    })
  }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (gifJob.current) abandonGif(gifJob.current)
      if (videoJob.current) abandonVideo(videoJob.current, false)
    }
  }, [])

  useEffect(() => {
    if (!state || state.settings.enabled) return
    if (gifJob.current) {
      const current = gifJob.current
      current.cancelled = true
      current.wake?.()
      gifJob.current = null
      setLiveGif(null)
      say('录制与截图已关闭，录制已取消', 'plain')
    }
    if (videoJob.current) {
      const current = videoJob.current
      current.cancelled = true
      current.recorder.cancel()
      videoJob.current = null
      setLiveVideo(null)
      say('录制与截图已关闭，录屏已取消', 'plain')
    }
  }, [state])

  const gifActive = liveGif !== null
  useEffect(() => {
    if (!gifActive) return
    const timer = setInterval(() => {
      const current = gifJob.current
      if (current && !sourceRef.current()) { abandonGif(current); say('画面已关闭，录制已取消', 'plain') }
    }, 1000)
    return () => clearInterval(timer)
  }, [gifActive])

  const screenshot = async (): Promise<void> => {
    if (shooting) return
    const video = sourceRef.current()
    if (!video) { say('当前没有可截取的画面', 'error', { preferGlobal: true }); return }
    let png: string
    try { png = captureVideoFrame(video) } catch (error) { say(displayError(error, errorText(error)), 'error', { preferGlobal: true }); return }
    setShooting(true)
    menu.close()
    try {
      const result = await apiClient.feature('savePlaybackScreenshot', { png })
      if (!result.ok) say(result, 'error', { preferGlobal: true })
      else if (result.value.status === 'saved') say('截图已保存', 'ok', { preferGlobal: true })
      else say('已取消保存', 'plain', { preferGlobal: true })
    } catch (caught) { say(displayError(caught, '截图保存失败，请重试'), 'error', { preferGlobal: true }) }
    finally { if (mounted.current) setShooting(false) }
  }

  const readForm = (): GifOptions | null => {
    const values = { fps: Number(form.fps), seconds: Number(form.seconds), width: Number(form.width) }
    for (const key of ['fps', 'seconds', 'width'] as const) {
      const value = values[key]
      const { min, max } = LIMITS[key]
      if (!Number.isInteger(value) || value < min || value > max) {
        setFormError(`${FIELD_NAME[key]}须为 ${min} 至 ${max} 之间的整数`)
        return null
      }
    }
    setFormError('')
    return values
  }

  const recordGif = async (): Promise<void> => {
    if (gifJob.current || videoJob.current || cacheJob || starting) return
    const options = readForm()
    if (!options) return
    if (!sourceRef.current()) { setFormError('当前没有可录制的画面'); return }
    setStarting(true)
    const begun = await apiClient.feature('beginGifRecording', options).catch(caught => {
      if (mounted.current) setFormError(displayError(caught, '开始录制失败，请重试'))
      return null
    })
    if (mounted.current) setStarting(false)
    if (!begun) return
    if (!mounted.current) {
      if (begun.ok) void apiClient.feature('cancelGifRecording', { id: begun.value.id })
      return
    }
    if (!begun.ok) { setFormError(begun); return }
    const current: GifJob = { id: begun.value.id, cancelled: false, stopping: false, wake: null }
    gifJob.current = current
    const maxFrames = begun.value.maxFrames
    setLiveGif({ id: current.id, frames: 0, maxFrames, phase: 'recording' })

    const interval = 1000 / options.fps
    let due = performance.now()
    let index = 0
    while (index < maxFrames && !current.cancelled && !current.stopping) {
      const video = sourceRef.current()
      if (!video) { abandonGif(current); say('画面已关闭，录制已取消', 'plain'); return }
      let png: string
      try { png = captureVideoFrame(video, options.width) } catch (error) { abandonGif(current); say(displayError(error, errorText(error)), 'error'); return }
      const appended = await apiClient.feature('appendGifFrame', { id: current.id, index, png }).catch(caught => {
        if (!current.cancelled) { abandonGif(current); say(displayError(caught, '录制帧保存失败，请重试'), 'error') }
        return null
      })
      if (!appended || current.cancelled) return
      if (!appended.ok) { abandonGif(current); say(appended, 'error'); return }
      index += 1
      if (mounted.current) setLiveGif({ id: current.id, frames: appended.value.frames, maxFrames, phase: 'recording' })
      if (index >= maxFrames || current.stopping) break
      due += interval
      const wait = due - performance.now()
      if (wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { current.wake = null; resolve() }, wait)
          current.wake = () => { clearTimeout(timer); current.wake = null; resolve() }
        })
      } else due = performance.now()
    }
    if (current.cancelled) return
    if (index < 2) { abandonGif(current); say('GIF 至少需要 2 帧，录制已取消', 'error'); return }

    if (mounted.current) setLiveGif({ id: current.id, frames: index, maxFrames, phase: 'encoding' })
    const finished = await apiClient.feature('finishGifRecording', { id: current.id }).catch(caught => {
      if (!current.cancelled) { abandonGif(current); say(displayError(caught, 'GIF 保存失败，请重试'), 'error') }
      return null
    })
    if (!finished || current.cancelled) return
    gifJob.current = null
    if (!mounted.current) return
    setLiveGif(null)
    if (!finished.ok) say(finished, 'error')
    else if (finished.value.status === 'saved') say('GIF 已保存', 'ok')
    else say('已取消保存', 'plain')
  }

  const stopVideo = async (current: VideoJob, reason?: string): Promise<void> => {
    if (current.cancelled || current.stopping) return
    current.stopping = true
    if (mounted.current) {
      setLiveVideo(prev => prev && prev.id === current.id ? { ...prev, phase: 'saving' } : prev)
    }
    try {
      const stats = await current.recorder.stop()
      if (current.cancelled) return
      if (stats.chunks < 1 || stats.bytes < 16) {
        abandonVideo(current, false)
        say('录屏内容为空，录制已取消', 'error')
        return
      }
      const finished = await apiClient.feature('finishVideoRecording', { id: current.id })
      if (current.cancelled) return
      if (videoJob.current === current) videoJob.current = null
      if (!mounted.current) return
      setLiveVideo(null)
      if (!finished.ok) say(finished, 'error')
      else if (finished.value.status === 'saved') say(reason ? `${reason}，录屏已保存` : '录屏已保存', 'ok')
      else say('已取消保存', 'plain')
    } catch (caught) {
      if (!current.cancelled) {
        abandonVideo(current, false)
        say(displayError(caught, '录屏保存失败，请重试'), 'error')
      }
    }
  }

  /** Fallback live canvas recorder for non-buffered sources (local files / test sources). */
  const recordLiveFallback = async (): Promise<void> => {
    const readFrame = (): VideoRecorderFrameState => frameStateRef.current?.() ?? fallbackFrameState(sourceRef.current)
    const initial = readFrame()
    if (initial.mainStatus !== 'ready' || !initial.mainVideo || initial.mainVideo.readyState < 2 || !initial.mainVideo.videoWidth) {
      setFormError('当前没有可录制的画面')
      return
    }
    let jobRef: VideoJob | null = null
    let recorder: PlaybackVideoRecorder
    try {
      recorder = new PlaybackVideoRecorder({
        getFrameState: readFrame,
        includeCamera,
        onChunk: async (index, chunk) => {
          const active = jobRef
          if (!active || active.cancelled) return
          const res = await apiClient.feature('appendVideoChunk', { id: active.id, index, chunk })
          if (!res.ok) throw new Error(res.message || '写入录屏分块失败')
        },
        onProgress: ({ elapsedMs, bytes }) => {
          if (!mounted.current || !jobRef || jobRef.cancelled || jobRef.stopping) return
          setLiveVideo(prev => prev && prev.id === jobRef!.id ? { ...prev, elapsedMs, bytes } : prev)
        },
        onError: (caught) => {
          const active = jobRef
          if (active && !active.cancelled) {
            abandonVideo(active, false)
            say(displayError(caught, '录屏中断，请重试'), 'error')
          }
        },
        onSourceClosed: () => {
          const active = jobRef
          if (active && !active.cancelled && !active.stopping) {
            void stopVideo(active, '画面已关闭')
          }
        },
      })
    } catch (caught) {
      if (mounted.current) setFormError(displayError(caught, '当前环境不支持录屏'))
      return
    }

    const begun = await apiClient.feature('beginVideoRecording', { format: recorder.format }).catch(caught => {
      if (mounted.current) setFormError(displayError(caught, '开始录屏失败，请重试'))
      return null
    })
    if (!begun) return
    if (!mounted.current) {
      if (begun.ok) void apiClient.feature('cancelVideoRecording', { id: begun.value.id })
      return
    }
    if (!begun.ok) { setFormError(begun); return }

    const current: VideoJob = {
      id: begun.value.id,
      format: recorder.format,
      recorder,
      cancelled: false,
      stopping: false,
    }
    jobRef = current
    videoJob.current = current
    setLiveVideo({ id: current.id, format: current.format, elapsedMs: 0, bytes: 0, phase: 'recording' })

    try {
      await recorder.start()
      say('当前为非缓存源，已切换为实时录屏（不支持导出后调整摄像头位置）', 'plain')
    } catch (caught) {
      abandonVideo(current, false)
      if (mounted.current) setFormError(displayError(caught, '开始录屏失败，请重试'))
    }
  }

  /** Prefer cache-backed lossless recording; automatically fall back to live recorder if unbuffered. */
  const recordVideo = async (): Promise<void> => {
    if (gifJob.current || videoJob.current || cacheJob || starting) return
    setFormError('')
    setStarting(true)
    try {
      const cam = cameraConfigRef.current
      const res = await apiClient.feature('startCacheRecording', {
        anchors: sampleAnchorsRef.current?.(),
        cameraCrop: cam?.crop ?? null,
        cameraWindow: cam?.window ?? null,
        preferences: { includeCamera },
      })
      if (!mounted.current) return
      if (res.ok) {
        setState(prev => prev ? { ...prev, cacheRecording: res.value } : prev)
        return
      }
      if (res.code === 'buffer-unavailable') {
        await recordLiveFallback()
        return
      }
      setFormError(res)
    } catch (caught) {
      if (mounted.current) setFormError(displayError(caught, '开始录屏失败，请重试'))
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  const startReplayClip = async (seconds: RecordingReplaySeconds): Promise<void> => {
    if (gifJob.current || videoJob.current || cacheJob || starting) return
    setFormError('')
    setStarting(true)
    try {
      const cam = cameraConfigRef.current
      const res = await apiClient.feature('createReplayClip', {
        seconds,
        anchors: sampleAnchorsRef.current?.(),
        cameraCrop: cam?.crop ?? null,
        cameraWindow: cam?.window ?? null,
        preferences: { includeCamera },
      })
      if (!mounted.current) return
      if (!res.ok) {
        setFormError(res)
        return
      }
      setState(prev => prev ? { ...prev, cacheRecording: res.value } : prev)
      autoOpenedJobIdRef.current = res.value.id
      menu.close()
      setExportModalOpen(true)
    } catch (caught) {
      if (mounted.current) setFormError(displayError(caught, '截取最近回看失败，请重试'))
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  const stopCacheRecording = async (): Promise<void> => {
    if (!cacheJob || cacheJob.phase !== 'recording' || stoppingCache) return
    setStoppingCache(true)
    setFormError('')
    try {
      const res = await apiClient.feature('stopCacheRecording', {
        id: cacheJob.id,
        anchors: sampleAnchorsRef.current?.(),
      })
      if (!mounted.current) return
      if (!res.ok) {
        setFormError(res)
        return
      }
      setState(prev => prev ? { ...prev, cacheRecording: res.value } : prev)
      autoOpenedJobIdRef.current = res.value.id
      menu.close()
      setExportModalOpen(true)
    } catch (caught) {
      if (mounted.current) setFormError(displayError(caught, '停止录屏失败，请重试'))
    } finally {
      if (mounted.current) setStoppingCache(false)
    }
  }

  const discardCacheRecording = async (): Promise<void> => {
    if (!cacheJob) return
    setFormError('')
    try {
      const res = await apiClient.feature('discardCacheRecording', { id: cacheJob.id })
      if (!mounted.current) return
      if (!res.ok) {
        setFormError(res)
        return
      }
      setExportModalOpen(false)
      setState(prev => prev ? { ...prev, cacheRecording: null } : prev)
      say('已丢弃录屏素材', 'plain')
    } catch (caught) {
      if (mounted.current) setFormError(displayError(caught, '取消录屏失败，请重试'))
    }
  }

  const stopGif = (): void => {
    const current = gifJob.current
    if (!current || current.stopping) return
    current.stopping = true
    current.wake?.()
  }

  const cancelActive = (): void => {
    if (gifJob.current) {
      abandonGif(gifJob.current)
      say('录制已取消', 'plain')
      return
    }
    if (videoJob.current) {
      abandonVideo(videoJob.current)
      say('录屏已取消', 'plain')
      return
    }
    if (cacheJob) {
      void discardCacheRecording()
    }
  }

  const cacheRecordingInProgress = cacheJob?.phase === 'recording' || cacheJob?.phase === 'finalizing'
  const cacheReadyOrExporting = cacheJob?.phase === 'ready' || cacheJob?.phase === 'exporting' || cacheJob?.phase === 'saving'
  const recording = liveGif !== null || liveVideo !== null || cacheRecordingInProgress

  useEffect(() => {
    if (hidden && !recording && !cacheReadyOrExporting) {
      menu.close()
    }
  }, [hidden, recording, cacheReadyOrExporting, menu.close])

  if (!enabled) return null
  if (hidden && !recording && !cacheReadyOrExporting && !exportModalOpen) return null

  const setField = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>): void => {
    setForm((value) => ({ ...value, [key]: event.target.value }))
  }
  const liveBadge = cacheRecordingInProgress
    ? (cacheJob?.phase === 'finalizing' ? '正在整理素材…' : `录屏 ${formatDuration(liveClockMs)}`)
    : cacheReadyOrExporting
      ? (cacheJob?.phase === 'exporting'
          ? `导出 ${cacheJob.exportProgress?.percent ?? 0}%`
          : cacheJob?.phase === 'saving' ? '正在保存…' : '待导出录屏')
      : liveVideo
        ? (liveVideo.phase === 'saving' ? '正在保存录屏' : `录屏 ${formatDuration(liveVideo.elapsedMs)}`)
        : liveGif
          ? (liveGif.phase === 'encoding' ? '正在保存 GIF' : `GIF ${liveGif.frames}/${liveGif.maxFrames}`)
          : ''

  const defaultSummary = `${preferences.videoSource === 'official' ? '源画面' : '解说画面'} + ${preferences.audioSource === 'commentary' ? '解说声音' : '源画面声音'}${preferences.includeCamera ? ' + 框选摄像头' : ''}`

  return (
    <div className="capture-control">
      <button
        type="button"
        className={`icon-btn ${recording ? 'is-recording' : ''}`.trim()}
        {...menu.trigger}
        aria-label="录制与截图"
        title="录制与截图"
      >
        <Icon name={recording ? 'record' : 'camera'} />
      </button>
      {liveBadge && (
        <button
          type="button"
          className={`capture-live num ${cacheReadyOrExporting ? 'is-ready' : ''}`.trim()}
          onClick={cacheReadyOrExporting ? () => setExportModalOpen(true) : undefined}
          {...(cacheReadyOrExporting ? {} : menu.trigger)}
        >
          {liveBadge}
        </button>
      )}
      {!session && note && !menu.open && (
        <p className={`capture-note is-${note.tone}`} role="status">
          {note.tone === 'error' ? <ErrorText error={note.error ?? note.text} message={note.text} /> : note.text}
        </p>
      )}
      <Popover {...menu.popover} className="capture-pop" label="录制与截图">
        {cacheRecordingInProgress && cacheJob ? (
          <div className="capture-live-panel">
            <div className="row-split">
              <strong>{cacheJob.phase === 'finalizing' ? '正在整理缓存素材…' : '缓存无损录屏中'}</strong>
              <span className="num" aria-label="录屏时长">{formatDuration(liveClockMs)}</span>
            </div>
            <p className="muted num">
              原画复用缓存 · 已留档 {formatSize(cacheJob.bytes)}
            </p>
            <div className="row-end">
              <button type="button" className="btn-quiet small" disabled={stoppingCache || cacheJob.phase === 'finalizing'} onClick={cancelActive}>取消</button>
              {cacheJob.phase === 'recording' && (
                <button
                  type="button"
                  className="btn-solid small"
                  disabled={stoppingCache}
                  onClick={() => void stopCacheRecording()}
                >
                  {stoppingCache ? '正在整理…' : '停止并预览导出'}
                </button>
              )}
            </div>
          </div>
        ) : cacheReadyOrExporting && cacheJob ? (
          <div className="capture-live-panel">
            <div className="row-split">
              <strong>{cacheJob.phase === 'exporting' ? '正在导出 MP4' : cacheJob.phase === 'saving' ? '正在保存文件' : '待导出录屏素材'}</strong>
              <span className="num">{formatDuration(cacheJob.durationSeconds * 1000)}</span>
            </div>
            <p className="muted">
              {cacheJob.cameraAvailable ? '可在导出预览窗中自由拖拽摄像头位置或关闭摄像头无损直出。' : '素材已留档，可打开预览窗直接导出 MP4。'}
            </p>
            <div className="row-end">
              {cacheJob.phase === 'ready' && (
                <button type="button" className="btn-quiet small" onClick={() => void discardCacheRecording()}>丢弃</button>
              )}
              <button
                type="button"
                className="btn-solid small"
                onClick={() => { menu.close(); setExportModalOpen(true) }}
              >
                打开导出预览
              </button>
            </div>
          </div>
        ) : liveVideo ? (
          <div className="capture-live-panel">
            <div className="row-split">
              <strong>{liveVideo.phase === 'saving' ? '正在保存录屏' : '实时录屏中'}</strong>
              <span className="num" aria-label="录屏时长">{formatDuration(liveVideo.elapsedMs)}</span>
            </div>
            <p className="muted num">
              {liveVideo.format.toUpperCase()} · 已写入 {formatSize(liveVideo.bytes)}
            </p>
            <div className="row-end">
              <button type="button" className="btn-quiet small" disabled={liveVideo.phase === 'saving'} onClick={cancelActive}>取消</button>
              {liveVideo.phase === 'recording' && (
                <button
                  type="button"
                  className="btn-solid small"
                  onClick={() => { if (videoJob.current) void stopVideo(videoJob.current) }}
                >
                  停止并保存
                </button>
              )}
            </div>
          </div>
        ) : liveGif ? (
          <div className="capture-live-panel">
            <div className="row-split">
              <strong>{liveGif.phase === 'encoding' ? '正在保存 GIF' : 'GIF 录制中'}</strong>
              {liveGif.phase === 'recording' && <span className="num" aria-label="录制进度">{liveGif.frames}/{liveGif.maxFrames}</span>}
            </div>
            <div className="capture-meter" aria-hidden="true">
              <span style={{ width: `${liveGif.phase === 'encoding' ? 100 : Math.round(liveGif.frames * 100 / liveGif.maxFrames)}%` }} />
            </div>
            <div className="row-end">
              <button type="button" className="btn-quiet small" onClick={cancelActive}>取消</button>
              {liveGif.phase === 'recording' && (
                <button type="button" className="btn-solid small" onClick={stopGif} disabled={liveGif.frames < 2}>停止并保存</button>
              )}
            </div>
          </div>
        ) : (
          <div className="capture-menu-body">
            <button
              type="button"
              className="menu-item capture-shot-btn"
              disabled={shooting || starting}
              onClick={() => void screenshot()}
            >
              <span>截取当前画面</span>
              <span className="menu-note">PNG</span>
            </button>
            <div className="menu-rule" />
            <Segmented<CaptureTab>
              label="录制模式"
              value={tab}
              onChange={(next) => { setFormError(''); setTab(next) }}
              options={[
                { value: 'video', label: '录屏' },
                { value: 'gif', label: 'GIF' },
              ]}
            />
            {tab === 'video' ? (
              <div className="capture-video-panel">
                <p className="muted">
                  复用回看缓存无损留档（默认：{defaultSummary}），停止后可自定义摄像头位置并导出 MP4。
                </p>
                {(cameraOverlayActive || Boolean(cameraConfig?.crop)) && (
                  <Switch
                    label="默认包含框选后的摄像头"
                    checked={includeCamera}
                    disabled={starting}
                    onChange={setIncludeCamera}
                  />
                )}
                <div className="capture-replay-row">
                  <span className="muted">导出最近回看</span>
                  <div className="capture-replay-pills">
                    {REPLAY_PRESETS.map(preset => (
                      <button
                        key={preset.value}
                        type="button"
                        className={`btn-quiet small ${preferences.replaySeconds === preset.value ? 'is-preferred' : ''}`.trim()}
                        disabled={starting}
                        onClick={() => void startReplayClip(preset.value)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="row-split">
                  {onOpenCaptureSettings ? (
                    <button
                      type="button"
                      className="btn-quiet small"
                      onClick={() => { menu.close(); onOpenCaptureSettings() }}
                    >
                      录屏设置
                    </button>
                  ) : <span />}
                  <button
                    type="button"
                    className="btn-solid small"
                    disabled={starting}
                    onClick={() => void recordVideo()}
                  >
                    {starting ? '正在准备…' : '开始录屏'}
                  </button>
                </div>
              </div>
            ) : (
              <form className="capture-form" noValidate onSubmit={(event) => { event.preventDefault(); void recordGif() }}>
                {(['fps', 'seconds', 'width'] as const).map((key) => (
                  <label key={key} className="field-row">
                    <span className="field-label">{FIELD_NAME[key]}</span>
                    <span className="capture-field">
                      <input className="text-input num" type="number" inputMode="numeric" step={1} aria-label={FIELD_NAME[key]}
                        min={LIMITS[key].min} max={LIMITS[key].max} value={form[key]} onChange={setField(key)} />
                      <span className="muted">{FIELD_UNIT[key]}</span>
                    </span>
                  </label>
                ))}
                <div className="row-end">
                  <button type="submit" className="btn-solid small" disabled={starting}>开始录制</button>
                </div>
              </form>
            )}
          </div>
        )}
        {formError && <p className="form-error" role="alert"><ErrorText error={formErrorDetail ?? formError} message={formError} /></p>}
        {note && <p className={`capture-note-inline is-${note.tone}`} role="status">{note.tone === 'error' ? <ErrorText error={note.error ?? note.text} message={note.text} /> : note.text}</p>}
      </Popover>
      {exportModalOpen && cacheJob && cacheReadyOrExporting && (
        <ExportRecordingModal
          job={cacheJob}
          preferences={preferences}
          onClose={() => setExportModalOpen(false)}
          onSaved={(result: CacheExportResult) => {
            setExportModalOpen(false)
            setState(prev => prev ? { ...prev, cacheRecording: null } : prev)
            say(result.lossless ? '录屏已无损保存为 MP4' : '录屏已合成并保存为 MP4', 'ok', { preferGlobal: true })
          }}
          onDiscarded={() => {
            setExportModalOpen(false)
            setState(prev => prev ? { ...prev, cacheRecording: null } : prev)
            say('已丢弃录屏素材', 'plain', { preferGlobal: true })
          }}
        />
      )}
    </div>
  )
}

const FIELD_NAME = { fps: '帧率', seconds: '时长', width: '宽度' } as const
const FIELD_UNIT = { fps: '帧/秒', seconds: '秒', width: '像素' } as const

export function CaptureSettings(): React.ReactNode {
  const [state, setState, loadError, loadErrorDetail, retry] = useCaptureState()
  const [pending, setPending] = useState(false)
  const [error, setError, errorDetail] = useErrorState('')
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const enabled = state?.settings.enabled === true
  const prefs: RecordingPreferences = state?.settings.preferences ?? DEFAULT_RECORDING_PREFERENCES

  const toggle = async (nextEnabled: boolean): Promise<void> => {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const result = await apiClient.feature('setCaptureEnabled', { enabled: nextEnabled })
      if (!mounted.current) return
      if (result.ok) setState(result.value)
      else setError(result)
    } catch (caught) { if (mounted.current) setError(displayError(caught, '录制与截图设置保存失败，请重试')) }
    finally { if (mounted.current) setPending(false) }
  }

  const updatePrefs = async (patch: Partial<RecordingPreferences>): Promise<void> => {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const result = await apiClient.feature('setCapturePreferences', patch)
      if (!mounted.current) return
      if (result.ok) setState(result.value)
      else setError(result)
    } catch (caught) { if (mounted.current) setError(displayError(caught, '录屏参数保存失败，请重试')) }
    finally { if (mounted.current) setPending(false) }
  }

  const chooseDirectory = async (): Promise<void> => {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const picked = await apiClient.feature('chooseCaptureSaveDirectory', undefined)
      if (!mounted.current) return
      if (!picked.ok) { setError(picked); return }
      if (picked.value.status === 'selected' && picked.value.path) {
        const saved = await apiClient.feature('setCapturePreferences', {
          saveMode: 'directory',
          saveDirectory: picked.value.path,
        })
        if (!mounted.current) return
        if (saved.ok) setState(saved.value)
        else setError(saved)
      }
    } catch (caught) { if (mounted.current) setError(displayError(caught, '选择保存文件夹失败，请重试')) }
    finally { if (mounted.current) setPending(false) }
  }

  const handleSaveMode = (mode: RecordingSaveMode): void => {
    if (mode === 'ask') {
      void updatePrefs({ saveMode: 'ask' })
      return
    }
    if (prefs.saveDirectory) {
      void updatePrefs({ saveMode: 'directory' })
    } else {
      void chooseDirectory()
    }
  }

  return (
    <>
      <section className="group" aria-label="录制与截图">
        <h3>录制与截图</h3>
        {!state && !loadError && <p className="muted" role="status">正在读取录制与截图状态</p>}
        <Switch
          label="启用录制与截图"
          detail="开启后在底栏显示截图、录屏与 GIF 录制按钮；直播流复用回看缓存无损留档，不录制桌面"
          checked={enabled}
          disabled={pending || !state}
          onChange={(next) => void toggle(next)}
        />
        {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={retry} />}
        {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
      </section>

      {enabled && (
        <div className="capture-settings-sections" aria-label="录屏参数设置">
          <section className="group" aria-label="默认录制内容">
            <h3>默认录制内容</h3>
            <div className="capture-settings-grid">
              <div className="field-stack">
                <span className="field-label">默认录制画面</span>
                <Segmented<RecordingVideoSource>
                  label="默认录制画面"
                  value={prefs.videoSource}
                  onChange={(videoSource) => void updatePrefs({ videoSource })}
                  options={[
                    { value: 'official', label: '源画面' },
                    { value: 'commentary', label: '解说画面' },
                  ]}
                />
              </div>
              <div className="field-stack">
                <span className="field-label">默认录制声音</span>
                <Segmented<RecordingAudioSource>
                  label="默认录制声音"
                  value={prefs.audioSource}
                  onChange={(audioSource) => void updatePrefs({ audioSource })}
                  options={[
                    { value: 'commentary', label: '解说声音' },
                    { value: 'official', label: '源画面声音' },
                  ]}
                />
              </div>
            </div>
            <Switch
              label="默认包含框选后的摄像头"
              detail="双路直播录制时自动保留解说流分片，停止后可在导出窗口自由拖拽调整摄像头位置、大小与开关"
              checked={prefs.includeCamera}
              disabled={pending}
              onChange={(includeCamera) => void updatePrefs({ includeCamera })}
            />
          </section>

          <section className="group" aria-label="默认导出规格">
            <h3>默认导出规格</h3>
            <div className="capture-settings-grid">
              <div className="field-stack">
                <span className="field-label">合成分辨率</span>
                <Segmented<RecordingResolutionPreset>
                  label="合成分辨率"
                  value={prefs.resolution}
                  onChange={(resolution) => void updatePrefs({ resolution })}
                  options={[
                    { value: 'source', label: '跟随原画' },
                    { value: '1080p', label: '1080p' },
                    { value: '720p', label: '720p' },
                  ]}
                />
              </div>
              <div className="field-stack">
                <span className="field-label">合成帧率</span>
                <Segmented<RecordingFpsPreset>
                  label="合成帧率"
                  value={prefs.fps}
                  onChange={(fps) => void updatePrefs({ fps })}
                  options={[
                    { value: 'source', label: '跟随原画' },
                    { value: '60', label: '60 帧' },
                    { value: '30', label: '30 帧' },
                  ]}
                />
              </div>
            </div>

            <div className="capture-settings-grid">
              <div className="field-stack">
                <span className="field-label">合成画质</span>
                <Segmented<RecordingQualityPreset>
                  label="合成画质"
                  value={prefs.quality}
                  onChange={(quality) => void updatePrefs({ quality })}
                  options={[
                    { value: 'high', label: '高画质' },
                    { value: 'balanced', label: '均衡' },
                    { value: 'compact', label: '省空间' },
                  ]}
                />
              </div>
              <div className="field-stack">
                <span className="field-label">最近回看默认时长</span>
                <Segmented<RecordingReplaySeconds>
                  label="最近回看默认时长"
                  value={prefs.replaySeconds}
                  onChange={(replaySeconds) => void updatePrefs({ replaySeconds })}
                  options={[...REPLAY_PRESETS]}
                />
              </div>
            </div>
            <p className="muted capture-settings-hint">
              关闭摄像头且分辨率与帧率均跟随原画时，将直接无损封装原画 MP4，不经过重编码。
            </p>
          </section>

          <section className="group" aria-label="保存位置">
            <h3>保存位置</h3>
            <div className="capture-save-row">
              <Segmented<RecordingSaveMode>
                label="录屏保存位置"
                value={prefs.saveMode}
                onChange={handleSaveMode}
                options={[
                  { value: 'ask', label: '每次询问' },
                  { value: 'directory', label: '固定文件夹' },
                ]}
              />
              {prefs.saveMode === 'directory' && (
                <button type="button" className="btn-quiet small" disabled={pending} onClick={() => void chooseDirectory()}>
                  更改文件夹
                </button>
              )}
            </div>
            {prefs.saveMode === 'directory' && prefs.saveDirectory && (
              <p className="muted capture-save-path" title={prefs.saveDirectory}>{prefs.saveDirectory}</p>
            )}
          </section>
        </div>
      )}
    </>
  )
}
