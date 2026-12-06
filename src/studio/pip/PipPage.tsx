import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError } from '../../core/errorDetails'
import { composeMessage } from '../../core/messageComposition'
import { roomEchoConfirmsSend } from '../../core/douyuDelivery'
import type { DeliveryEvidence } from '../../../server/danmaku/deliveryTracker'
/**
 * The enhanced picture-in-picture window's page, route `/pip` (handoff items 06, 07).
 *
 * A restricted window that shows one stream: one stable video, this room's danmaku and a
 * send bar. It never builds the player's Session; main decides what it may call (its own
 * PiP state, the selected stream's local playback, the selected room) and the page asks
 * for nothing else.
 *
 * Order, per the handoff: read the state, load the allowed local source, report ready only
 * once the picture really plays (main shows the window then and hands it the audio), keep
 * reporting real progress, reload in place on `recoveryRevision`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { loadSettings, SETTINGS_KEY } from '../../app/settings'
import type { PipState } from '../../../electron/pipManager'
import { Icon } from '../kit'
import { PipDanmaku } from './PipDanmaku'
import { usePipLoad, usePipMedia, usePipReporter, usePipSource } from './pipPlayback'
import { isPipState, pipFailure, useDanmakuPreferences, usePipState } from './pipState'
import './pip.css'

const OUTCOME_MS = 4_000
const PIP_DELIVERY_POLL_MS = 2_500
const PIP_DELIVERY_FALLBACK_MS = 15_000

function readCooldownSeconds(until: number): number {
  return until > Date.now() ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0
}

function isAwaitingDouyuRoomEcho(detail: unknown): boolean {
  return Boolean(detail && typeof detail === 'object' && (detail as { awaitingRoomEcho?: unknown }).awaitingRoomEcho === true)
}

/** Why the send bar is off, or null when a send may be attempted. */
export function sendBlock(context: PipState['sendContext'] | null | undefined): string | null {
  if (!context) return '正在读取发送状态'
  if (!context.room) return '未关联斗鱼直播间'
  if (!context.accountId) return '未登录斗鱼账号'
  if (!context.canAttempt) return '当前不可发送'
  return null
}

/**
 * 斗鱼写操作 is kept in the player's settings. This window has no Session, so it reads the
 * stored value and follows changes made in the main window through storage events.
 */
function useDouyuWrites(): boolean {
  const [on, setOn] = useState(() => loadSettings().douyuWrites)
  useEffect(() => {
    const read = (event: StorageEvent): void => {
      if (event.key === null || event.key === SETTINGS_KEY) setOn(loadSettings().douyuWrites)
    }
    window.addEventListener('storage', read)
    return () => window.removeEventListener('storage', read)
  }, [])
  return on
}

export default function PipPage(): React.ReactNode {
  const { state, error, errorDetail, apply } = usePipState()
  const writes = useDouyuWrites()
  const [preferenceError, setPreferenceError, preferenceDetail] = useErrorState()
  const preferences = useDanmakuPreferences(setPreferenceError)
  const media = usePipMedia()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const active = state?.phase === 'opening' || state?.phase === 'ready'
  const { source, problem: sourceProblem, problemDetail: sourceDetail } = usePipSource(state)
  const [reloads, setReloads] = useState(0)
  const onReload = useCallback(() => setReloads(value => value + 1), [])
  const loadProblem = usePipLoad(media, source, state?.recoveryRevision ?? 0, active, onReload)
  const [reportProblem, setReportProblem, reportDetail] = useErrorState()
  const ready = usePipReporter(media, active, apply, setReportProblem)
  const [danmakuProblem, setDanmakuProblem, danmakuDetail] = useErrorState()
  const [controlProblem, setControlProblem, controlProblemDetail] = useErrorState()

  useEffect(() => { media?.mount(hostRef.current) }, [media])

  // Low power applies once the window is ready, the same moment main reads it.
  const reduced = state?.phase === 'ready' && state.options.lowPower
  const room = active && source
    ? source.platform === 'douyin' ? source.danmakuRoom ?? null
      : (source.platform === 'huya' || source.platform === 'bilibili') && source.sourceRoom ? `${source.platform}:${source.sourceRoom}`
        : source.platform === 'douyu' || source.platform === 'direct' ? state?.sendContext.room ?? null : null
    : null

  const status = statusText(state, error, ready, sourceProblem ?? loadProblem?.message ?? null)
  const statusError = state?.phase === 'failed' ? pipFailure(state) : !state && error ? errorDetail ?? error
    : active && sourceProblem && sourceDetail ? sourceDetail : active && loadProblem ? loadProblem.detail ?? loadProblem
      : !status && active && danmakuProblem ? danmakuDetail ?? danmakuProblem : null
  const primaryErrorSource = !state
    ? Boolean(error)
    : state.phase === 'failed'
      ? true
      : state.phase !== 'closed' && Boolean(sourceProblem ?? loadProblem?.message)
  const primaryIsError = status ? primaryErrorSource : Boolean(danmakuProblem && active)
  const hasDiagnosticError = Boolean((status && danmakuProblem && active) || preferenceError || reportProblem)
  const hasStatusError = primaryIsError || hasDiagnosticError
  const showSendBar = writes && source?.platform === 'douyu'

  const statusNodes = (
    <>
      {source?.platform === 'youtube' && <p className="pip-status">YouTube 聊天不可用</p>}
      {source?.platform === 'twitch' && <p className="pip-status">Twitch 聊天不可用</p>}
      {(status || (danmakuProblem && active) || preferenceError || reportProblem) && (
        <p className="pip-status" role="status" data-error={hasStatusError ? 'true' : undefined}>
          {(status || (danmakuProblem && active)) && (
            <span className={primaryIsError ? 'pip-status-error' : undefined}>
              {statusError ? <ErrorText error={statusError} message={status ?? danmakuProblem} /> : status ?? danmakuProblem}
            </span>
          )}
          {status && danmakuProblem && active && <span className="pip-diagnostic"><ErrorText error={danmakuDetail ?? danmakuProblem} message={danmakuProblem} /></span>}
          {preferenceError && <span className="pip-diagnostic"><ErrorText error={preferenceDetail ?? preferenceError} message={preferenceError} /></span>}
          {reportProblem && <span className="pip-diagnostic"><ErrorText error={reportDetail ?? reportProblem} message={reportProblem} /></span>}
        </p>
      )}
      {controlProblem && <p className="pip-control-note" role="alert"><ErrorText error={controlProblemDetail ?? controlProblem} message={controlProblem} /></p>}
    </>
  )

  return (
    <div className="pip-page" data-phase={state?.phase ?? 'loading'}>
      <div className="pip-video" ref={hostRef} />
      <PipDanmaku video={media?.video ?? null} room={room} preferences={preferences}
        drawing={!reduced} resetKey={reloads} onProblem={setDanmakuProblem} />
      <div className="pip-overlay">
        <PipControls video={media?.video ?? null} state={state} apply={apply} onProblem={setControlProblem} />
        {showSendBar ? (
          <SendBar context={state?.sendContext ?? null} apply={apply}>{statusNodes}</SendBar>
        ) : (
          <PipScrollRegion>{statusNodes}</PipScrollRegion>
        )}
      </div>
    </div>
  )
}

function statusText(state: PipState | null, error: string | null, ready: boolean, problem: string | null): string | null {
  if (!state) return error ?? null
  if (state.phase === 'failed') return state.message ?? '画中画已失败'
  if (state.phase === 'closed') return '画中画已关闭'
  if (problem) return problem
  if (state.message) return state.message
  if (state.phase === 'opening' && !ready) return '正在载入画面'
  return null
}

const DEFAULT_RESTORE_VOLUME = 0.5

function PipControls({ video, state, apply, onProblem }: {
  video: HTMLVideoElement | null
  state: PipState | null
  apply: (state: PipState) => void
  onProblem: (value: unknown) => void
}): React.ReactNode {
  const [paused, setPaused] = useState(true)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const lastAudibleVolume = useRef<number | null>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  useEffect(() => {
    lastAudibleVolume.current = null
    if (!video) return
    const sync = (): void => {
      setPaused(video.paused)
      setVolume(video.volume)
      setMuted(video.muted)
      if (!video.muted && video.volume > 0) lastAudibleVolume.current = video.volume
    }
    sync()
    const events = ['play', 'pause', 'playing', 'ended', 'volumechange', 'emptied']
    for (const name of events) video.addEventListener(name, sync)
    return () => { for (const name of events) video.removeEventListener(name, sync) }
  }, [video])

  const toggle = (): void => {
    if (!video) return
    if (video.paused) void video.play().catch(caught => { if (mounted.current) onProblem(displayError(caught, '画面播放失败')) })
    else video.pause()
  }

  const toggleMute = (): void => {
    if (!video) return
    if (video.muted || video.volume === 0) {
      if (video.volume === 0) {
        const restored = lastAudibleVolume.current
        video.volume = restored !== null && restored > 0 ? restored : DEFAULT_RESTORE_VOLUME
      }
      video.muted = false
    } else {
      if (video.volume > 0) lastAudibleVolume.current = video.volume
      video.muted = true
    }
  }

  const call = async (method: 'recoverEnhancedPip' | 'closeEnhancedPip'): Promise<void> => {
    onProblem(null)
    const result = await apiClient.feature(method, undefined).catch(caught => ({ ok: false as const, ...displayError(caught, '画中画操作失败') }))
    if (!mounted.current) return
    if (!result.ok) onProblem(result)
    else if (isPipState(result.value)) apply(result.value)
    else onProblem(displayError({ code: 'invalid-pip-state' }, '无法读取画中画状态'))
  }

  const live = state?.phase === 'ready'
  const silent = muted || volume === 0
  return (
    <div className="pip-controls" role="toolbar" aria-label="画中画控制">
      <button type="button" className="pip-icon" disabled={!video || !live} onClick={toggle}
        aria-label={paused ? '播放' : '暂停'} title={paused ? '播放' : '暂停'}>
        <Icon name={paused ? 'play' : 'pause'} />
      </button>
      <button type="button" className="pip-icon" disabled={!video} aria-pressed={silent}
        aria-label={silent ? '取消静音' : '静音'} title={silent ? '取消静音' : '静音'} onClick={toggleMute}>
        <Icon name={silent ? 'mute' : 'volume'} />
      </button>
      <input type="range" className="pip-volume" min={0} max={1} step={0.05} aria-label="音量"
        value={silent ? 0 : volume} disabled={!video}
        onChange={(event) => {
          if (!video) return
          const next = Number(event.target.value)
          if (next > 0) lastAudibleVolume.current = next
          video.volume = next
          video.muted = next === 0
        }} />
      <span className="pip-spacer" />
      <button type="button" className="pip-text-btn" disabled={!live} onClick={() => void call('recoverEnhancedPip')}>恢复画面</button>
      <button type="button" className="pip-icon" aria-label="关闭画中画" title="关闭画中画"
        onClick={() => void call('closeEnhancedPip')}>
        <Icon name="close" />
      </button>
    </div>
  )
}

function PipScrollRegion({ children }: { children: React.ReactNode }): React.ReactNode {
  const regionRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [scrollable, setScrollable] = useState(false)

  useEffect(() => {
    const region = regionRef.current
    const content = contentRef.current
    if (!region || !content) return
    const measure = (): void => {
      setScrollable(region.scrollHeight > region.clientHeight + 1)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    observer.observe(content)
    return () => observer.disconnect()
  }, [children])

  return (
    <div className="pip-scroll-region" ref={regionRef} data-scrollable={scrollable ? 'true' : undefined}>
      <div className="pip-scroll-content" ref={contentRef}>{children}</div>
    </div>
  )
}

function SendBar({ context, apply, children }: {
  context: PipState['sendContext'] | null
  apply: (state: PipState) => void
  children?: React.ReactNode
}): React.ReactNode {
  const [text, setTextState] = useState('')
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<{ text: string; ok: boolean; detail?: unknown } | null>(null)
  const [cooldownUntil, setCooldownUntil] = useState(() => {
    const initial = context?.nextAllowedAt ?? 0
    return initial > Date.now() ? initial : 0
  })
  const [remaining, setRemaining] = useState(() => readCooldownSeconds(context?.nextAllowedAt ?? 0))
  const outcomeRef = useRef<HTMLParagraphElement | null>(null)
  const validationRef = useRef<HTMLParagraphElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  const textRef = useRef('')
  const draftVersion = useRef(0)
  const deadlineRef = useRef(context?.nextAllowedAt ?? 0)
  const contextRef = useRef(context)
  contextRef.current = context
  const prevContextKeyRef = useRef(`${context?.accountId ?? ''}:${context?.room ?? ''}`)
  const deliveryWatches = useRef(new Map<string, {
    accountId: string
    room: string
    onObserved: (evidence: DeliveryEvidence) => void
    cancel: () => void
  }>())

  const setText = useCallback((value: string) => {
    textRef.current = value
    draftVersion.current++
    setTextState(value)
  }, [])

  const mergeCooldown = useCallback((nextAllowedAt: number | null | undefined) => {
    const candidate = Math.max(
      deadlineRef.current,
      typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) ? nextAllowedAt : 0,
    )
    if (candidate > Date.now()) {
      deadlineRef.current = candidate
      setCooldownUntil(candidate)
      setRemaining(readCooldownSeconds(candidate))
    } else if (deadlineRef.current <= Date.now()) {
      deadlineRef.current = 0
      setCooldownUntil(0)
      setRemaining(0)
    }
  }, [])

  const cancelAllWatches = useCallback(() => {
    for (const watch of deliveryWatches.current.values()) watch.cancel()
    deliveryWatches.current.clear()
  }, [])

  useEffect(() => {
    mounted.current = true
    const off = apiClient.subscribeFeatures((event) => {
      if (!mounted.current || !event.data || typeof event.data !== 'object') return
      if (event.topic === 'douyu-cooldown') {
        const payload = event.data as { accountId?: unknown; room?: unknown; nextAllowedAt?: unknown }
        const cur = contextRef.current
        if (cur && payload.accountId === cur.accountId && payload.room === cur.room && typeof payload.nextAllowedAt === 'number') {
          mergeCooldown(payload.nextAllowedAt)
        }
      } else if (event.topic === 'douyu-delivery') {
        const evidence = event.data as Partial<DeliveryEvidence>
        if (typeof evidence.id !== 'string' || evidence.roomEcho !== 'observed') return
        const watch = deliveryWatches.current.get(evidence.id)
        if (!watch) return
        if (evidence.accountId !== watch.accountId || evidence.room !== watch.room) return
        watch.onObserved(evidence as DeliveryEvidence)
      }
    })
    return () => {
      mounted.current = false
      off()
      cancelAllWatches()
      if (timer.current !== null) clearTimeout(timer.current)
    }
  }, [cancelAllWatches, mergeCooldown])

  useEffect(() => {
    const curAccountId = context?.accountId ?? null
    const curRoom = context?.room ?? null
    const nextKey = `${curAccountId ?? ''}:${curRoom ?? ''}`
    if (nextKey !== prevContextKeyRef.current) {
      prevContextKeyRef.current = nextKey
      deadlineRef.current = 0
      setCooldownUntil(0)
      setRemaining(0)
    }
    for (const [id, watch] of [...deliveryWatches.current.entries()]) {
      if (watch.accountId !== curAccountId || watch.room !== curRoom) {
        watch.cancel()
        deliveryWatches.current.delete(id)
      }
    }
    if (typeof context?.nextAllowedAt === 'number' && context.nextAllowedAt > Date.now()) {
      mergeCooldown(context.nextAllowedAt)
    }
  }, [context?.accountId, context?.room, context?.nextAllowedAt, mergeCooldown])

  useEffect(() => {
    if (!cooldownUntil || cooldownUntil <= Date.now()) {
      setRemaining(0)
      return
    }
    const update = () => {
      const left = readCooldownSeconds(deadlineRef.current)
      setRemaining(left)
      if (left <= 0) {
        deadlineRef.current = 0
        setCooldownUntil(0)
      }
    }
    update()
    const interval = window.setInterval(update, 250)
    return () => window.clearInterval(interval)
  }, [cooldownUntil])

  const show = useCallback((value: unknown, ok: boolean, summary?: string): void => {
    if (!mounted.current) return
    const shown = displayError(value, summary)
    setOutcome({ text: shown.message, ok, detail: ok ? undefined : shown.detail })
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = ok ? setTimeout(() => { timer.current = null; setOutcome(null) }, OUTCOME_MS) : null
  }, [])

  const watchPendingDelivery = useCallback((
    deliveryId: string,
    accountId: string,
    room: string,
    failureValue: unknown,
    failureMessage: string,
    restoreDraft: () => void,
  ) => {
    let settled = false
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let expiresAt = Date.now() + PIP_DELIVERY_FALLBACK_MS

    const isSameContext = () => {
      const cur = contextRef.current
      return mounted.current && cur?.accountId === accountId && cur?.room === room
    }

    const cleanup = () => {
      settled = true
      if (deadlineTimer !== null) { clearTimeout(deadlineTimer); deadlineTimer = null }
      if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null }
      deliveryWatches.current.delete(deliveryId)
    }

    const succeed = () => {
      if (settled) return
      cleanup()
      if (isSameContext()) show('发送成功', true, '发送成功')
    }

    const fail = (detail?: unknown) => {
      if (settled) return
      cleanup()
      if (isSameContext()) {
        show(detail ?? failureValue, false, failureMessage)
        restoreDraft()
      }
    }

    const readOnce = async (): Promise<DeliveryEvidence | null> => {
      try {
        const res = await apiClient.feature('getDouyuDelivery', { accountId, id: deliveryId })
        if (!res.ok || !res.value) return null
        const ev = res.value
        if (ev.id !== deliveryId || ev.accountId !== accountId || ev.room !== room) return null
        return ev
      } catch {
        return null
      }
    }

    const handleEvidence = (ev: DeliveryEvidence | null, isFinal: boolean): boolean => {
      if (settled || !isSameContext()) { cleanup(); return true }
      if (ev) {
        if (roomEchoConfirmsSend(ev) || ev.gateway === 'accepted') {
          succeed()
          return true
        }
        if (ev.gateway === 'rejected' || ev.roomEcho === 'not-observed') {
          fail(failureValue)
          return true
        }
        if (typeof ev.deadlineAt === 'number' && Number.isFinite(ev.deadlineAt) && ev.deadlineAt > Date.now()) {
          expiresAt = ev.deadlineAt
        }
      }
      if (isFinal) {
        fail(failureValue)
        return true
      }
      return false
    }

    const armDeadline = () => {
      if (settled || !isSameContext()) return
      if (deadlineTimer !== null) clearTimeout(deadlineTimer)
      const delay = Math.max(0, expiresAt - Date.now())
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null
        if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null }
        void readOnce().then(ev => { handleEvidence(ev, true) })
      }, delay)
    }

    const schedulePoll = () => {
      if (settled || !isSameContext()) return
      if (pollTimer !== null) clearTimeout(pollTimer)
      const left = expiresAt - Date.now()
      if (left <= 200) return
      pollTimer = setTimeout(() => {
        pollTimer = null
        if (settled || !isSameContext()) return
        void readOnce().then(ev => {
          if (!handleEvidence(ev, false)) {
            armDeadline()
            schedulePoll()
          }
        })
      }, Math.min(PIP_DELIVERY_POLL_MS, left))
    }

    deliveryWatches.current.set(deliveryId, {
      accountId,
      room,
      onObserved: (ev) => { handleEvidence(ev, false) },
      cancel: cleanup,
    })

    armDeadline()
    void readOnce().then(ev => {
      if (!handleEvidence(ev, false)) {
        armDeadline()
        schedulePoll()
      }
    })
  }, [show])

  const block = sendBlock(context)
  let validation: ReturnType<typeof displayError> | null = null
  if (text) { try { composeMessage(text) } catch (caught) { validation = displayError(caught) } }

  useEffect(() => {
    if (outcome && typeof outcomeRef.current?.scrollIntoView === 'function') {
      outcomeRef.current.scrollIntoView({ block: 'nearest' })
    }
  }, [outcome])

  useEffect(() => {
    if (validation && typeof validationRef.current?.scrollIntoView === 'function') {
      validationRef.current.scrollIntoView({ block: 'nearest' })
    }
  }, [validation?.message])

  const send = async (): Promise<void> => {
    const draft = textRef.current
    if (busy || block || validation || !draft.trim() || Date.now() < deadlineRef.current) return
    const startAccountId = contextRef.current?.accountId ?? null
    const expectedRoom = contextRef.current?.room ?? null
    setBusy(true)
    setText('')
    const postClearVersion = draftVersion.current
    // Draft restoration is strictly locked to the originating account and room; never restore into another account.
    const restoreDraftIfUnchanged = () => {
      if (!mounted.current) return
      const cur = contextRef.current
      if (expectedRoom && cur?.room !== expectedRoom) return
      if (startAccountId !== cur?.accountId) return
      if (draftVersion.current === postClearVersion && textRef.current === '') {
        setText(draft)
      }
    }
    try {
      // The account or the room may have changed since the bar was drawn.
      const fresh = await apiClient.feature('getEnhancedPip', undefined)
      if (!mounted.current) return
      if (!fresh.ok || !isPipState(fresh.value)) {
        show(fresh.ok ? { code: 'invalid-send-context' } : fresh, false, fresh.ok ? '无法读取发送状态' : undefined)
        restoreDraftIfUnchanged()
        return
      }
      const current = fresh.value.sendContext
      contextRef.current = current
      apply(fresh.value)
      if (expectedRoom && current.room !== expectedRoom) {
        show('房间已切换，本次未发送', false)
        return
      }
      const reason = sendBlock(current)
      if (reason || !current.accountId || !current.room) {
        show(reason ?? '当前不可发送', false)
        restoreDraftIfUnchanged()
        return
      }
      if (current.accountId !== startAccountId) {
        deadlineRef.current = 0
        setCooldownUntil(0)
        setRemaining(0)
      }
      if (typeof current.nextAllowedAt === 'number' && current.nextAllowedAt > Date.now()) {
        mergeCooldown(current.nextAllowedAt)
        show(`请在 ${readCooldownSeconds(current.nextAllowedAt)} 秒后发送`, false)
        restoreDraftIfUnchanged()
        return
      }
      // Main verifies this window still matches its operation room without switching it.
      const activated = await apiClient.feature('activateDouyuRoom', { room: current.room })
      if (!mounted.current) return
      if (!activated.ok) {
        show(activated, false)
        restoreDraftIfUnchanged()
        return
      }
      const result = await apiClient.feature('sendComposedDouyuMessage', {
        accountId: current.accountId, room: current.room, text: draft, color: 0, mode: 'message',
      })
      if (!mounted.current) return
      if (!result.ok) {
        show(result, false)
        restoreDraftIfUnchanged()
        return
      }
      mergeCooldown(result.value.nextAllowedAt)
      if (result.value.status === 'succeeded') {
        show(result.value, true, result.value.message || '发送成功')
        return
      }
      if (result.value.status === 'waiting-user' && result.value.deliveryId && isAwaitingDouyuRoomEcho(result.value.detail)) {
        watchPendingDelivery(
          result.value.deliveryId,
          current.accountId,
          current.room,
          result.value,
          result.value.message || '发送结果未确认，请到斗鱼核对，本次不自动重发',
          restoreDraftIfUnchanged,
        )
        return
      }
      show(result.value, false, result.value.message || '发送未完成')
      restoreDraftIfUnchanged()
    } catch (caught) {
      show(caught, false, '发送结果无法确认，请在官方直播间核对')
      restoreDraftIfUnchanged()
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <form className="pip-send" data-outcome={outcome ? 'shown' : undefined}
      onKeyDown={(event) => {
        if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
          event.preventDefault()
        }
      }}
      onSubmit={(event) => { event.preventDefault(); void send() }}>
      <PipScrollRegion>
        {children}
        {outcome && <p ref={outcomeRef} className={`pip-outcome ${outcome.ok ? '' : 'is-bad'}`.trim()} role="status">{outcome.ok ? outcome.text : <ErrorText error={outcome.detail ?? outcome.text} message={outcome.text} />}</p>}
        {validation && <p ref={validationRef} className="pip-outcome is-bad" role="alert">{validation.message}</p>}
        {block && context && <p className="pip-send-block">{block}</p>}
      </PipScrollRegion>
      <div className="pip-send-footer">
        <div className="pip-send-row">
          <input className="pip-input" type="text" aria-label="发送弹幕" maxLength={500}
            placeholder={block ?? '发送弹幕'} value={text} disabled={!!block}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              if (event.repeat) { event.preventDefault(); return }
              // Enter that confirms an IME candidate is not a send.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              void send()
            }} />
          <button
            type="submit"
            className="pip-send-btn"
            disabled={!!block || busy || remaining > 0 || !!validation || !text.trim()}
            title={remaining > 0 ? `发言冷却中，请在 ${remaining} 秒后发送` : undefined}
          >
            {remaining > 0 ? `${remaining}s` : '发送'}
          </button>
        </div>
      </div>
    </form>
  )
}
