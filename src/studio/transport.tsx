/**
 * Playback controls along the bottom edge: play, the time line, the two volumes,
 * danmaku and fullscreen. Alignment sits in the middle of the same bar (see sync.tsx).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { shortcutTitle } from '../app/shortcuts'
import { seekableRange } from '../core/syncPlan'
import {
  LIVE_EDGE_TOLERANCE_SECONDS,
  liveLagBehindTarget,
  liveTimelineEnd,
  nextLiveLagIndicatorState,
  type LiveLagIndicatorState,
  type LiveSyncTargetOptions,
} from '../media/timebase'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { Icon } from './kit'
import { canAnimateElement, EASE_OUT, EASE_SPRING } from './motion'
import { ROLE_LABEL } from './sources'

/**
 * One slider for two volumes, like a crossfader: the middle plays both at full, each end
 * silences the other side. Watching a match means "mostly the commentator, a bit of the
 * arena" far more often than two independent levels.
 */
export function balanceOf(official: number, commentary: number): number {
  if (commentary >= official) return commentary === 0 ? 0 : 1 - official / commentary
  return -(1 - commentary / official)
}

export function volumesFor(balance: number): { official: number; commentary: number } {
  const b = Math.max(-1, Math.min(1, balance))
  return {
    official: Math.round((b <= 0 ? 1 : 1 - b) * 100) / 100,
    commentary: Math.round((b >= 0 ? 1 : 1 + b) * 100) / 100,
  }
}

/**
 * Two volumes, one per side, each with its own mute. The crossfader math above is kept for
 * what it was tested for; the dock now sets each level directly, because "how loud is the
 * arena" and "how loud is the commentator" are separate questions while watching.
 */
export function Volumes(): React.ReactNode {
  return (
    <div className="volumes" data-tour="dock-volumes">
      {SOURCE_ROLES.map((role) => <Volume key={role} role={role} />)}
    </div>
  )
}

function Volume({ role }: { role: SourceRole }): React.ReactNode {
  const session = useSession()
  const { media, settings, transientMuted, autoSwitchMutedOfficial } = useSessionSnapshot()
  const state = media[role]
  const persistedMuted = settings.muted[role] || settings.volume[role] <= 0
  const hasTransientOverride = transientMuted?.[role] !== undefined
  const castMuted = transientMuted?.[role] === true
  const autoSwitchMuted = role === 'official' && !hasTransientOverride && autoSwitchMutedOfficial === true
  const visuallyMuted = hasTransientOverride ? persistedMuted : (persistedMuted || autoSwitchMuted)
  const level = visuallyMuted ? 0 : settings.volume[role]
  const percent = Math.round(level * 100)
  const label = ROLE_LABEL[role]
  const actionLabel = visuallyMuted ? `取消${label}静音` : `${label}静音`
  const muteAction = role === 'official' ? 'toggleOfficialMute' : 'toggleCommentaryMute'
  const baseTitle = shortcutTitle(actionLabel, settings.shortcuts[muteAction], settings.shortcutsEnabled)
  const buttonTitle = castMuted
    ? `${baseTitle}（投屏时已静音本机）`
    : autoSwitchMuted
      ? `${baseTitle}（自动切至解说期间暂静音）`
      : baseTitle
  const sliderTitle = castMuted
    ? (persistedMuted
      ? `${label}已静音（关闭投屏静音或停止投屏后仍保持静音）`
      : `${label}音量 ${percent}%（已记录音量，关闭投屏静音或停止投屏后生效）`)
    : autoSwitchMuted
      ? `${label}自动切至解说期间已暂静音（切回主画面后自动恢复）`
      : undefined
  return (
    <div
      className="volume"
      data-role={role}
      data-empty={state.status === 'empty' || undefined}
      data-transient-muted={castMuted || undefined}
      data-auto-switch-muted={autoSwitchMuted || undefined}
    >
      <button type="button" className="volume-mute" onClick={() => session.toggleMute(role)} aria-pressed={visuallyMuted}
        aria-label={actionLabel} title={buttonTitle}>
        <Icon name={visuallyMuted ? 'mute' : 'volume'} />
        <span className="volume-name">{label}</span>
        {castMuted && <span className="volume-cast-note" aria-label="投屏已静音本机">投屏静音</span>}
      </button>
      <input type="range" min={0} max={100} step={1} value={percent} aria-label={`${label}音量`}
        aria-valuetext={castMuted ? `${percent}%（投屏时已静音本机）` : autoSwitchMuted ? `${percent}%（自动切至解说期间暂静音）` : `${percent}%`}
        title={sliderTitle}
        style={{ '--fill': `${percent}%` } as React.CSSProperties}
        onChange={(event) => session.setVolume(role, Number(event.target.value) / 100)} />
    </div>
  )
}

/**
 * The main picture's time line. In live mode 100% aligns with the main picture's safe live
 * point so normal playback stays full-width while intentional rewind keeps real whitespace.
 * "追新" always jumps immediately to the latest safe progress, preserving alignment when paired.
 */
const TIMELINE_SEEK_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']

interface GestureTarget {
  role: SourceRole
  sourceRevision: number
  sourceUrl: string | null
  startValue: number
  lastValue: number | null
}

interface PointerGesture extends GestureTarget {
  pointerId: number | null
  cancelled: boolean
  windowBlurred: boolean
}

export function Timeline(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const role = snapshot.mainRole
  const state = snapshot.media[role]
  const timebase = state.timebase
  const hasTimebase = timebase !== null
  const sourceRevision = session.sourceRevision(role)
  const sourceUrl = state.descriptor?.url ?? null
  const [gesture, setGesture] = useState<number | null>(null)
  const [pendingSeek, setPendingSeek] = useState<number | null>(null)
  const [lagResetSeq, setLagResetSeq] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const sliderValueRef = useRef<number | null>(null)
  const pointerGesture = useRef<PointerGesture | null>(null)
  const keyboardGesture = useRef<GestureTarget | null>(null)
  const commitSeq = useRef(0)
  const latestRef = useRef({ role, sourceRevision, sourceUrl, hasTimebase })
  latestRef.current = { role, sourceRevision, sourceUrl, hasTimebase }
  const scopeRef = useRef({ role, sourceRevision, sourceUrl, hasTimebase })

  useLayoutEffect(() => {
    const prev = scopeRef.current
    const changed = prev.role !== role
      || prev.sourceRevision !== sourceRevision
      || prev.sourceUrl !== sourceUrl
      || (!hasTimebase && prev.hasTimebase)
    scopeRef.current = { role, sourceRevision, sourceUrl, hasTimebase }
    if (changed) {
      commitSeq.current++
      if (pointerGesture.current !== null) pointerGesture.current.cancelled = true
      keyboardGesture.current = null
      setGesture(null)
      setPendingSeek(null)
    }
  }, [role, sourceRevision, sourceUrl, hasTimebase])

  useLayoutEffect(() => {
    if (inputRef.current && (pointerGesture.current === null || pointerGesture.current.cancelled) && keyboardGesture.current === null) {
      sliderValueRef.current = Number(inputRef.current.value)
    }
  })

  useEffect(() => () => {
    commitSeq.current++
    pointerGesture.current = null
    keyboardGesture.current = null
  }, [])

  // Through the session, so the seek cancels automatic alignment and is counted in the offset.
  // The thumb stays where it was dropped until the seek settles, unless a newer seek or source change took over.
  const commit = useCallback((active: GestureTarget): void => {
    const target = active.lastValue
    if (target === null || target === active.startValue) return
    const latest = latestRef.current
    if (
      !latest.hasTimebase
      || latest.role !== active.role
      || latest.sourceRevision !== active.sourceRevision
      || latest.sourceUrl !== active.sourceUrl
    ) return
    const live = session.flush()
    const liveMedia = live.media[active.role]
    if (
      live.mainRole !== active.role
      || !liveMedia.timebase
      || (liveMedia.descriptor?.url ?? null) !== active.sourceUrl
      || session.sourceRevision(active.role) !== active.sourceRevision
    ) return
    const seq = ++commitSeq.current
    setPendingSeek(target)
    setLagResetSeq(current => current + 1)
    try {
      void Promise.resolve(session.seekPlaybackTo(active.role, target))
        .catch(() => false)
        .finally(() => {
          if (commitSeq.current !== seq) return
          setPendingSeek(null)
        })
    } catch {
      if (commitSeq.current === seq) setPendingSeek(null)
    }
  }, [session])

  const finishPointer = useCallback((pointerId?: number): void => {
    const active = pointerGesture.current
    if (!active) return
    if (active.pointerId !== null && typeof pointerId === 'number' && pointerId !== active.pointerId) return
    pointerGesture.current = null
    setGesture(null)
    if (active.cancelled) return
    commit(active)
  }, [commit])

  const cancelPointer = useCallback((pointerId?: number): void => {
    const active = pointerGesture.current
    if (!active) return
    if (active.pointerId !== null && typeof pointerId === 'number' && pointerId !== active.pointerId) return
    pointerGesture.current = null
    setGesture(null)
  }, [])

  useEffect(() => {
    const onPointerUp = (event: PointerEvent): void => finishPointer(event.pointerId)
    const onPointerCancel = (event: PointerEvent): void => cancelPointer(event.pointerId)
    const onWindowBlur = (): void => {
      if (pointerGesture.current !== null) {
        pointerGesture.current.cancelled = true
        pointerGesture.current.windowBlurred = true
        setGesture(null)
      }
      if (keyboardGesture.current !== null) {
        keyboardGesture.current = null
        setGesture(null)
      }
    }
    const onWindowFocus = (): void => {
      if (pointerGesture.current?.windowBlurred) pointerGesture.current = null
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('focus', onWindowFocus)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [finishPointer, cancelPointer])

  const liveOptionsFor = (candidate: SourceRole, requireReady: boolean): LiveSyncTargetOptions | null => {
    const media = snapshot.media[candidate]
    if ((requireReady && media.status !== 'ready') || !media.isLive || !media.timebase || media.timebase.kind !== 'live') {
      return null
    }
    const tail = Math.max(
      Number.isFinite(media.timebase.seekableEnd) ? media.timebase.seekableEnd : Number.NEGATIVE_INFINITY,
      Number.isFinite(media.bufferedEnd) ? media.bufferedEnd : Number.NEGATIVE_INFINITY,
    )
    const seal = snapshot.liveTailSeal?.[candidate] ?? null
    const sealElapsedSeconds = seal && Number.isFinite(tail) && Math.abs(tail - seal.tail) <= 0.05
      ? Math.max(0, seal.elapsedSeconds)
      : null
    return {
      bufferedEnd: media.bufferedEnd,
      livePosition: media.livePosition,
      localBuffer: Boolean(media.descriptor?.url.includes('/buffer/')),
      segmentDuration: media.segmentDuration,
      ...(sealElapsedSeconds !== null ? { sealElapsedSeconds } : {}),
    }
  }

  const roleBehind = (candidate: SourceRole): number | null => {
    const options = liveOptionsFor(candidate, true)
    if (!options) return null
    const media = snapshot.media[candidate]
    return liveLagBehindTarget(media.currentTime, media.timebase!, options)
  }

  const autoLocked = snapshot.autoSync.phase === 'done' && snapshot.autoSync.authorized
    && snapshot.autoSync.lastResult?.applied === true && !snapshot.autoSync.lastResult.dryRun
  const pairedAligned = snapshot.media.official.status === 'ready'
    && snapshot.media.commentary.status === 'ready'
    && (autoLocked || Math.abs(snapshot.offsetSeconds) >= 0.05 || Math.abs(snapshot.requestedOffsetSeconds) >= 0.05)

  const officialBehind = roleBehind('official')
  const commentaryBehind = roleBehind('commentary')
  const mainBehind = role === 'official' ? officialBehind : commentaryBehind
  const otherRole: SourceRole = role === 'official' ? 'commentary' : 'official'
  const otherBehind = otherRole === 'official' ? officialBehind : commentaryBehind
  const pairedLive = officialBehind !== null && commentaryBehind !== null
  const mixedAligned = pairedAligned && !pairedLive
  const behind = pairedLive
    ? (pairedAligned ? Math.min(officialBehind, commentaryBehind) : Math.max(officialBehind, commentaryBehind))
    : mixedAligned
      ? 0
      : (mainBehind ?? (!pairedAligned && otherBehind !== null ? otherBehind : 0))

  const officialRevision = session.sourceRevision('official')
  const commentaryRevision = session.sourceRevision('commentary')
  const officialUrl = snapshot.media.official.descriptor?.url ?? ''
  const commentaryUrl = snapshot.media.commentary.descriptor?.url ?? ''
  const lagScopeKey = [
    state.isLive ? 'main-live' : 'main-other',
    officialRevision,
    officialUrl,
    commentaryRevision,
    commentaryUrl,
    pairedAligned ? 'aligned' : 'free',
    pairedLive ? 'paired-live' : mixedAligned ? 'mixed' : 'single',
    lagResetSeq,
  ].join('|')
  const lagIndicatorRef = useRef<LiveLagIndicatorState>({ active: false, scopeKey: lagScopeKey })
  const lagIndicator = nextLiveLagIndicatorState(lagIndicatorRef.current, behind, lagScopeKey)
  useLayoutEffect(() => {
    lagIndicatorRef.current = lagIndicator
  })

  const behindActive = !mixedAligned && lagIndicator.active
  const showPeerLiveControl = !state.isLive && !pairedAligned && otherBehind !== null && behindActive
  const secondaryOnlyBehind = pairedLive && !pairedAligned
    && mainBehind !== null && otherBehind !== null
    && mainBehind < LIVE_EDGE_TOLERANCE_SECONDS && otherBehind >= LIVE_EDGE_TOLERANCE_SECONDS
  const otherLabel = ROLE_LABEL[otherRole]

  const triggerLiveCatchup = (): void => {
    setLagResetSeq(current => current + 1)
    void session.syncPlaybackToLive(role, { immediate: true })
  }

  const liveControl = mixedAligned ? (
    <span className="live-tag" title="已与点播片源保持当前对齐进度">
      直播
    </span>
  ) : !behindActive ? (
    <button type="button" className="live-tag"
      onClick={triggerLiveCatchup}
      title={pairedAligned
        ? '保持当前对齐差值，两路立即追到最新进度'
        : pairedLive
          ? '将两路直播流立即跳到最新安全进度'
          : '立即跳到最新安全直播进度'}>
      追新
    </button>
  ) : (
    <button type="button" className="live-tag is-behind"
      onClick={triggerLiveCatchup}
      title={pairedAligned
        ? '保持当前对齐差值，两路立即追到最新进度'
        : secondaryOnlyBehind
          ? `${otherLabel}落后约 ${Math.max(1, Math.round(otherBehind))} 秒，点击立即追到最新进度`
          : pairedLive
            ? '将两路直播流立即跳到最新安全进度'
            : '立即跳到最新安全直播进度'}>
      落后 {Math.max(1, Math.round(behind))} 秒 · 追新
    </button>
  )

  if (!timebase) {
    if (!showPeerLiveControl) return <div className="timeline is-empty" />
    return (
      <div className="timeline">
        <span aria-hidden="true" />
        <div className="timeline-meta">{liveControl}</div>
      </div>
    )
  }

  const range = seekableRange(timebase)
  const start = range.start
  const position = gesture ?? pendingSeek ?? state.currentTime
  const mainLiveOptions = liveOptionsFor(role, false)
  const end = mainLiveOptions
    ? liveTimelineEnd(timebase, Math.max(state.currentTime, position), mainLiveOptions)
    : Math.max(range.end, start + 0.1)

  const pct = (value: number): string => `${Math.min(100, Math.max(0, ((value - start) / (end - start)) * 100))}%`

  return (
    <div className="timeline">
      <div className="timeline-track">
        <span className="timeline-buffer" style={{ width: pct(state.bufferedEnd) }} />
        <span className="timeline-played" style={{ width: pct(position) }} />
        <input key={`${role}:${sourceRevision}:${sourceUrl ?? ''}`} ref={inputRef} type="range" min={start} max={end} step={0.1} value={position} aria-label="播放进度"
          onPointerDown={(event) => {
            if (event.button !== 0 || (pointerGesture.current !== null && !pointerGesture.current.cancelled)) return
            const latest = latestRef.current
            if (!latest.hasTimebase) return
            keyboardGesture.current = null
            pointerGesture.current = {
              pointerId: typeof event.pointerId === 'number' ? event.pointerId : null,
              role: latest.role,
              sourceRevision: latest.sourceRevision,
              sourceUrl: latest.sourceUrl,
              startValue: Number(event.currentTarget.value),
              lastValue: null,
              cancelled: false,
              windowBlurred: false,
            }
          }}
          onChange={(event) => {
            const next = Number(event.target.value)
            const activePointer = pointerGesture.current
            const latest = latestRef.current
            if (activePointer !== null) {
              if (activePointer.cancelled) return
              if (
                !latest.hasTimebase
                || activePointer.role !== latest.role
                || activePointer.sourceRevision !== latest.sourceRevision
                || activePointer.sourceUrl !== latest.sourceUrl
              ) {
                activePointer.cancelled = true
                setGesture(null)
                return
              }
              activePointer.lastValue = next
              setGesture(next)
              return
            }
            if (!latest.hasTimebase) return
            if (!keyboardGesture.current) {
              keyboardGesture.current = {
                role: latest.role,
                sourceRevision: latest.sourceRevision,
                sourceUrl: latest.sourceUrl,
                startValue: sliderValueRef.current ?? Number(event.currentTarget.value),
                lastValue: next,
              }
            } else {
              keyboardGesture.current.lastValue = next
            }
            setGesture(next)
          }}
          onPointerUp={(event) => finishPointer(event.pointerId)}
          onPointerCancel={(event) => cancelPointer(event.pointerId)}
          onBlur={() => {
            if (pointerGesture.current !== null) {
              pointerGesture.current.cancelled = true
              setGesture(null)
            }
            if (keyboardGesture.current !== null) {
              keyboardGesture.current = null
              setGesture(null)
            }
          }}
          onKeyUp={(event) => {
            if (event.key === 'Escape') {
              if (pointerGesture.current !== null) {
                pointerGesture.current.cancelled = true
                setGesture(null)
              }
              if (keyboardGesture.current !== null) {
                keyboardGesture.current = null
                setGesture(null)
              }
              return
            }
            if (pointerGesture.current !== null && !pointerGesture.current.cancelled) return
            if (TIMELINE_SEEK_KEYS.includes(event.key) && keyboardGesture.current !== null) {
              const active = keyboardGesture.current
              keyboardGesture.current = null
              setGesture(null)
              commit(active)
            }
          }} />
      </div>
      <div className="timeline-meta">
        <span className="num">{clock(position - start)}</span>
        {!state.isLive && <span className="num">{clock(end - start)}</span>}
        {(state.isLive || showPeerLiveControl) && liveControl}
      </div>
    </div>
  )
}

export function PlayButton(): React.ReactNode {
  const session = useSession()
  const { playing, media, settings } = useSessionSnapshot()
  const nothing = media.official.status === 'empty' && media.commentary.status === 'empty'
  return (
    <button type="button" className="play" disabled={nothing} onClick={() => void session.togglePlaying()}
      aria-label={playing ? '暂停' : '播放'} title={shortcutTitle(playing ? '暂停' : '播放', settings.shortcuts.togglePlayback, settings.shortcutsEnabled)}>
      <Icon name={playing ? 'pause' : 'play'} />
    </button>
  )
}

export function DanmakuSwitch({ onTune, tuningOpen = false }: { onTune: () => void; tuningOpen?: boolean }): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const on = settings.danmaku.enabled
  const glyphRef = useRef<HTMLSpanElement | null>(null)
  const animRef = useRef<Animation | null>(null)
  const prevOnRef = useRef(on)

  useLayoutEffect(() => {
    const wasOn = prevOnRef.current
    prevOnRef.current = on
    if (wasOn === on) return
    animRef.current?.cancel()
    animRef.current = null
    const glyph = glyphRef.current
    if (glyph && canAnimateElement(glyph)) {
      // Both ON and OFF pulses start/end at exact `scale(1)` so resting text geometry never shifts by 1px.
      const anim = glyph.animate(
        on
          ? [
              { transform: 'scale(0.88)' },
              { transform: 'scale(1.08)', offset: 0.52 },
              { transform: 'scale(1)' },
            ]
          : [
              { transform: 'scale(1)' },
              { transform: 'scale(0.91)', offset: 0.45 },
              { transform: 'scale(1)' },
            ],
        { duration: on ? 240 : 190, easing: on ? EASE_SPRING : EASE_OUT },
      )
      animRef.current = anim
      const clear = (): void => { if (animRef.current === anim) animRef.current = null }
      anim.onfinish = clear
      anim.oncancel = clear
    }
  }, [on])

  useEffect(() => () => {
    animRef.current?.cancel()
    animRef.current = null
  }, [])

  return (
    <div className="dm-switch">
      <button type="button" className={`dm-toggle ${on ? 'is-on' : ''}`.trim()} aria-pressed={on}
        onClick={() => session.updateDanmakuSettings({ enabled: !on })} title={shortcutTitle('弹幕', settings.shortcuts.toggleDanmaku, settings.shortcutsEnabled)}>
        <span ref={glyphRef} className="dm-toggle-glyph">弹</span>
        <svg className="dm-toggle-slash" viewBox="0 0 24 24" fill="none" strokeLinecap="round" aria-hidden="true">
          <line className="dm-slash-mask" x1="5" y1="5" x2="19" y2="19" strokeWidth="4.2" />
          <line className="dm-slash-stroke" x1="5" y1="5" x2="19" y2="19" strokeWidth="2" />
        </svg>
      </button>
      <button type="button" className={`icon-btn dm-tune-btn${tuningOpen ? ' is-open' : ''}`} aria-expanded={tuningOpen} onClick={onTune} aria-label="弹幕设置" title="弹幕设置">
        <Icon name="tune" />
      </button>
    </div>
  )
}

export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}
