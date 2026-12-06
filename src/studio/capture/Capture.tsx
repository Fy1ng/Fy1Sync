/**
 * Screenshot and GIF of the playing picture (handoff item 15). `CaptureControls` sits in the
 * player's dock and renders nothing while capture is switched off; `CaptureSettings` is the
 * on/off block in settings.
 *
 * Frames come from the video element's current playhead only. GIF frames are appended one at
 * a time, each waiting for the previous append to return, so base64 frames never pile up in
 * IPC. The destination file is always chosen by the main process's own save dialog.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { useOptionalSession } from '../../app/SessionContext'
import type { GifOptions, GifRecording, MediaCapture } from '../../../electron/mediaCapture'
import { captureVideoFrame } from '../../media/frameCapture'
import { Icon, Popover, Switch, usePopover } from '../kit'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError, errorMessage, type ErrorDetails } from '../../core/errorDetails'
import { ReadError } from '../ReadError'
import './capture.css'

type CaptureState = ReturnType<MediaCapture['state']>

const LIMITS = {
  fps: { min: 1, max: 15, initial: 10 },
  seconds: { min: 1, max: 30, initial: 5 },
  width: { min: 160, max: 1280, initial: 640 },
} as const

function isCaptureState(value: unknown): value is CaptureState {
  const settings = (value as CaptureState | null)?.settings
  return !!settings && typeof settings.enabled === 'boolean' && Array.isArray((value as CaptureState).recordings)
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
      else setError(result.ok ? '截图状态读取失败，请重试' : result)
    } catch (caught) {
      if (mounted.current && started === revision.current) setError(displayError(caught, '读取截图状态失败，请重试'))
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

type Job = {
  id: string
  cancelled: boolean
  stopping: boolean
  /** Ends the wait between two frames early, on stop or cancel. */
  wake: (() => void) | null
}

type Live = Pick<GifRecording, 'id' | 'frames' | 'maxFrames' | 'phase'>
type Note = { text: string; tone: 'ok' | 'error' | 'plain'; error?: unknown }

export function CaptureControls({ source }: {
  /** The video element currently shown as the main picture, read at the moment of use. */
  source: () => HTMLVideoElement | null
}): React.ReactNode {
  const session = useOptionalSession()
  const sessionRef = useRef(session)
  sessionRef.current = session
  const [state] = useCaptureState()
  const enabled = state?.settings.enabled === true
  const menu = usePopover()
  const menuOpenRef = useRef(menu.open)
  menuOpenRef.current = menu.open
  const [shooting, setShooting] = useState(false)
  const [live, setLive] = useState<Live | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const [form, setForm] = useState({ fps: String(LIMITS.fps.initial), seconds: String(LIMITS.seconds.initial), width: String(LIMITS.width.initial) })
  const [formError, setFormError, formErrorDetail] = useErrorState('')
  const [starting, setStarting] = useState(false)
  const job = useRef<Job | null>(null)
  const mounted = useRef(true)
  const sourceRef = useRef(source)
  sourceRef.current = source

  // Short-lived inline status (and standalone fallback without SessionProvider).
  useEffect(() => {
    if (!note) return
    const timer = setTimeout(() => setNote(null), note.tone === 'error' ? 6000 : 3500)
    return () => clearTimeout(timer)
  }, [note])

  // Clear inline popover feedback on close when Studio's top-right NotificationCenter is active so no dock bubble appears.
  useEffect(() => {
    if (!menu.open && session) setNote(null)
  }, [menu.open, session])

  const isGifPopoverVisible = (): boolean => {
    if (!menuOpenRef.current) return false
    if (typeof HTMLElement === 'undefined' || !('showPopover' in HTMLElement.prototype)) return true
    const node = document.getElementById(menu.popover.id)
    if (!node) return false
    try { return node.matches(':popover-open') } catch { return true }
  }

  const say = (value: unknown, tone: Note['tone'], options?: { preferGlobal?: boolean }): void => {
    if (!mounted.current) return
    const text = errorMessage(value)
    // Route standalone screenshot results and closed-popover GIF outcomes directly to the top-right NotificationCenter.
    if (sessionRef.current && (options?.preferGlobal || !isGifPopoverVisible())) {
      setNote(null)
      sessionRef.current.notice(tone === 'error' ? 'error' : 'info', text, tone === 'error' ? value : undefined)
      return
    }
    setNote({ text, tone, ...(tone === 'error' ? { error: value } : {}) })
  }

  const abandon = (current: Job): void => {
    current.cancelled = true
    current.wake?.()
    if (job.current === current) job.current = null
    if (mounted.current) setLive(null)
    void apiClient.feature('cancelGifRecording', { id: current.id }).then(result => {
      if (!result.ok) say(result, 'error')
    }).catch(caught => say(displayError(caught, '取消录制失败，请重试'), 'error'))
  }

  // Leaving the player cancels whatever is being recorded or encoded.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const current = job.current
      if (current) abandon(current)
    }
  }, [])

  // Turning capture off in the main process already cancelled the job there.
  useEffect(() => {
    if (state && !state.settings.enabled && job.current) {
      const current = job.current
      current.cancelled = true
      current.wake?.()
      job.current = null
      setLive(null)
      say('截图与 GIF 已关闭，录制已取消', 'plain')
    }
  }, [state])

  // The main picture can be closed or swapped while encoding or between two frames.
  const active = live !== null
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      const current = job.current
      if (current && !sourceRef.current()) { abandon(current); say('画面已关闭，录制已取消', 'plain') }
    }, 1000)
    return () => clearInterval(timer)
  }, [active])

  const screenshot = async (): Promise<void> => {
    if (shooting) return
    const video = sourceRef.current()
    if (!video) { say('当前没有可截取的画面', 'error', { preferGlobal: true }); return }
    let png: string
    try { png = captureVideoFrame(video) } catch (error) { say(displayError(error, errorText(error)), 'error', { preferGlobal: true }); return }
    setShooting(true)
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

  const record = async (): Promise<void> => {
    if (job.current || starting) return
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
    const current: Job = { id: begun.value.id, cancelled: false, stopping: false, wake: null }
    job.current = current
    const maxFrames = begun.value.maxFrames
    setLive({ id: current.id, frames: 0, maxFrames, phase: 'recording' })

    const interval = 1000 / options.fps
    let due = performance.now()
    let index = 0
    while (index < maxFrames && !current.cancelled && !current.stopping) {
      const video = sourceRef.current()
      if (!video) { abandon(current); say('画面已关闭，录制已取消', 'plain'); return }
      let png: string
      try { png = captureVideoFrame(video, options.width) } catch (error) { abandon(current); say(displayError(error, errorText(error)), 'error'); return }
      const appended = await apiClient.feature('appendGifFrame', { id: current.id, index, png }).catch(caught => {
        if (!current.cancelled) { abandon(current); say(displayError(caught, '录制帧保存失败，请重试'), 'error') }
        return null
      })
      if (!appended) return
      if (current.cancelled) return
      if (!appended.ok) { abandon(current); say(appended, 'error'); return }
      index += 1
      if (mounted.current) setLive({ id: current.id, frames: appended.value.frames, maxFrames, phase: 'recording' })
      if (index >= maxFrames || current.stopping) break
      due += interval
      const wait = due - performance.now()
      if (wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { current.wake = null; resolve() }, wait)
          current.wake = () => { clearTimeout(timer); current.wake = null; resolve() }
        })
      } else due = performance.now() // Behind schedule: do not burst to catch up.
    }
    if (current.cancelled) return
    if (index < 2) { abandon(current); say('GIF 至少需要 2 帧，录制已取消', 'error'); return }

    if (mounted.current) setLive({ id: current.id, frames: index, maxFrames, phase: 'encoding' })
    const finished = await apiClient.feature('finishGifRecording', { id: current.id }).catch(caught => {
      if (!current.cancelled) { abandon(current); say(displayError(caught, 'GIF 保存失败，请重试'), 'error') }
      return null
    })
    if (!finished) return
    // A cancel during encoding must not be followed by a success message.
    if (current.cancelled) return
    job.current = null
    if (!mounted.current) return
    setLive(null)
    if (!finished.ok) say(finished, 'error')
    else if (finished.value.status === 'saved') say('GIF 已保存', 'ok')
    else say('已取消保存', 'plain')
  }

  const stop = (): void => {
    const current = job.current
    if (!current || current.stopping) return
    current.stopping = true
    current.wake?.()
  }

  const cancel = (): void => {
    const current = job.current
    if (!current) return
    abandon(current)
    say('录制已取消', 'plain')
  }

  if (!enabled) return null

  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>): void => {
    setForm((value) => ({ ...value, [key]: event.target.value }))
  }
  const progress = live ? (live.phase === 'encoding' ? '正在保存 GIF' : `录制中 ${live.frames}/${live.maxFrames}`) : ''

  return (
    <div className="capture-control">
      <button type="button" className="icon-btn" onClick={() => void screenshot()} disabled={shooting}
        aria-label="截图" title="截取当前画面">
        <Icon name="camera" />
      </button>
      <button type="button" className={`icon-btn ${live ? 'is-recording' : ''}`.trim()} {...menu.trigger}
        aria-label="GIF 录制" title="GIF 录制">
        <Icon name="record" />
      </button>
      {live && <button type="button" className="capture-live num" {...menu.trigger}>{progress}</button>}
      {!session && note && !menu.open && <p className={`capture-note is-${note.tone}`} role="status">{note.tone === 'error' ? <ErrorText error={note.error ?? note.text} message={note.text} /> : note.text}</p>}
      <Popover {...menu.popover} className="capture-pop" label="GIF 录制">
        {live ? (
          <>
            <div className="row-split">
              <strong>{live.phase === 'encoding' ? '正在保存 GIF' : '录制中'}</strong>
              {live.phase === 'recording' && <span className="num" aria-label="录制进度">{live.frames}/{live.maxFrames}</span>}
            </div>
            <div className="capture-meter" aria-hidden="true">
              <span style={{ width: `${live.phase === 'encoding' ? 100 : Math.round(live.frames * 100 / live.maxFrames)}%` }} />
            </div>
            <div className="row-end">
              <button type="button" className="btn-quiet small" onClick={cancel}>取消</button>
              {live.phase === 'recording' && (
                <button type="button" className="btn-solid small" onClick={stop} disabled={live.frames < 2}>停止并保存</button>
              )}
            </div>
          </>
        ) : (
          <form className="capture-form" noValidate onSubmit={(event) => { event.preventDefault(); void record() }}>
            {(['fps', 'seconds', 'width'] as const).map((key) => (
              <label key={key} className="field-row">
                <span className="field-label">{FIELD_NAME[key]}</span>
                <span className="capture-field">
                  <input className="text-input num" type="number" inputMode="numeric" step={1} aria-label={FIELD_NAME[key]}
                    min={LIMITS[key].min} max={LIMITS[key].max} value={form[key]} onChange={set(key)} />
                  <span className="muted">{FIELD_UNIT[key]}</span>
                </span>
              </label>
            ))}
            <div className="row-end">
              <button type="submit" className="btn-solid small" disabled={starting}>开始录制</button>
            </div>
          </form>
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
    } catch (caught) { if (mounted.current) setError(displayError(caught, '截图设置保存失败，请重试')) }
    finally { if (mounted.current) setPending(false) }
  }

  return (
    <>
      {!state && !loadError && <p className="muted" role="status">正在读取截图状态</p>}
      <Switch label="启用截图与 GIF" checked={state?.settings.enabled === true} disabled={pending || !state}
        onChange={(enabled) => void toggle(enabled)} />
      <p className="muted">只截取视频，不截取桌面</p>
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={retry} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
    </>
  )
}
