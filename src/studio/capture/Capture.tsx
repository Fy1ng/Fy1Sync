/**
 * Screenshot, video recording, and GIF capture of the playing picture.
 * `CaptureControls` sits as a single unified button in the player's dock and renders nothing
 * while capture is switched off; `CaptureSettings` is the unified on/off toggle in settings.
 *
 * Only playback frames and audio from inside the player are ever captured — never the desktop.
 * Video chunks and GIF frames stream to the main process so memory stays bounded, and the
 * destination file is always chosen by the main process's native save dialog.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { useOptionalSession } from '../../app/SessionContext'
import type { GifOptions, GifRecording, MediaCapture, VideoRecordingFormat } from '../../../electron/mediaCapture'
import { captureVideoFrame } from '../../media/frameCapture'
import {
  PlaybackVideoRecorder,
  type VideoRecorderFrameState,
} from '../../media/videoRecorder'
import { Icon, Popover, Segmented, Switch, usePopover } from '../kit'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError, errorMessage, type ErrorDetails } from '../../core/errorDetails'
import { ReadError } from '../ReadError'
import './capture.css'

type CaptureState = ReturnType<MediaCapture['state']>
type CaptureTab = 'video' | 'gif'

const LIMITS = {
  fps: { min: 1, max: 15, initial: 10 },
  seconds: { min: 1, max: 30, initial: 5 },
  width: { min: 160, max: 1280, initial: 640 },
} as const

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
function useCaptureState(): [CaptureState | null, (state: CaptureState) => void, string, ErrorDetails | null, () => void] {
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
  /** Ends the wait between two frames early, on stop or cancel. */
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
}: {
  /** The video element currently shown as the main picture, read at the moment of use. */
  source: () => HTMLVideoElement | null
  /** Live stage state for composited video + camera + dual-stream audio recording. */
  getFrameState?: () => VideoRecorderFrameState
  /** Whether the streamer camera overlay is currently active on stage. */
  cameraOverlayActive?: boolean
}): React.ReactNode {
  const session = useOptionalSession()
  const sessionRef = useRef(session)
  sessionRef.current = session
  const [state] = useCaptureState()
  const enabled = state?.settings.enabled === true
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
  const gifJob = useRef<GifJob | null>(null)
  const videoJob = useRef<VideoJob | null>(null)
  const mounted = useRef(true)
  const sourceRef = useRef(source)
  sourceRef.current = source
  const frameStateRef = useRef(getFrameState)
  frameStateRef.current = getFrameState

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

  // Turning capture off in the main process already cancelled active jobs there.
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

  // Watch for source disappearance during GIF recording.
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
    if (gifJob.current || videoJob.current || starting) return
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

  const recordVideo = async (): Promise<void> => {
    if (gifJob.current || videoJob.current || starting) return
    const readFrame = (): VideoRecorderFrameState => frameStateRef.current?.() ?? fallbackFrameState(sourceRef.current)
    const initial = readFrame()
    if (initial.mainStatus !== 'ready' || !initial.mainVideo || initial.mainVideo.readyState < 2 || !initial.mainVideo.videoWidth) {
      setFormError('当前没有可录制的画面')
      return
    }
    setFormError('')
    setStarting(true)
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
      if (mounted.current) {
        setStarting(false)
        setFormError(displayError(caught, '当前环境不支持录屏'))
      }
      return
    }

    const begun = await apiClient.feature('beginVideoRecording', { format: recorder.format }).catch(caught => {
      if (mounted.current) setFormError(displayError(caught, '开始录屏失败，请重试'))
      return null
    })
    if (!begun) {
      if (mounted.current) setStarting(false)
      return
    }
    if (!mounted.current) {
      if (begun.ok) void apiClient.feature('cancelVideoRecording', { id: begun.value.id })
      return
    }
    if (!begun.ok) {
      setStarting(false)
      setFormError(begun)
      return
    }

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
      if (mounted.current) setStarting(false)
    } catch (caught) {
      if (mounted.current) setStarting(false)
      abandonVideo(current, false)
      if (mounted.current) setFormError(displayError(caught, '开始录屏失败，请重试'))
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
    }
  }

  if (!enabled) return null

  const setField = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>): void => {
    setForm((value) => ({ ...value, [key]: event.target.value }))
  }
  const recording = liveGif !== null || liveVideo !== null
  const liveBadge = liveVideo
    ? (liveVideo.phase === 'saving' ? '正在保存录屏' : `录屏 ${formatDuration(liveVideo.elapsedMs)}`)
    : liveGif
      ? (liveGif.phase === 'encoding' ? '正在保存 GIF' : `GIF ${liveGif.frames}/${liveGif.maxFrames}`)
      : ''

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
      {recording && <button type="button" className="capture-live num" {...menu.trigger}>{liveBadge}</button>}
      {!session && note && !menu.open && (
        <p className={`capture-note is-${note.tone}`} role="status">
          {note.tone === 'error' ? <ErrorText error={note.error ?? note.text} message={note.text} /> : note.text}
        </p>
      )}
      <Popover {...menu.popover} className="capture-pop" label="录制与截图">
        {liveVideo ? (
          <div className="capture-live-panel">
            <div className="row-split">
              <strong>{liveVideo.phase === 'saving' ? '正在保存录屏' : '录屏中'}</strong>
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
                  录制当前播放画面与声音，自动跟随切屏，优先保存为 MP4（不录桌面与界面）。
                </p>
                {cameraOverlayActive && (
                  <Switch
                    label="包含主播摄像头小窗"
                    checked={includeCamera}
                    disabled={starting}
                    onChange={setIncludeCamera}
                  />
                )}
                <div className="row-end">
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

  const toggle = async (enabled: boolean): Promise<void> => {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const result = await apiClient.feature('setCaptureEnabled', { enabled })
      if (!mounted.current) return
      if (result.ok) setState(result.value)
      else setError(result)
    } catch (caught) { if (mounted.current) setError(displayError(caught, '录制与截图设置保存失败，请重试')) }
    finally { if (mounted.current) setPending(false) }
  }

  return (
    <>
      {!state && !loadError && <p className="muted" role="status">正在读取录制与截图状态</p>}
      <Switch
        label="启用录制与截图"
        detail="开启后在底栏显示截图、录屏与 GIF 录制按钮；只录制播放画面与声音，不录制桌面"
        checked={state?.settings.enabled === true}
        disabled={pending || !state}
        onChange={(enabled) => void toggle(enabled)}
      />
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={retry} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
    </>
  )
}
