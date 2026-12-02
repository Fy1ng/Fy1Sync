/**
 * Playback controls along the bottom edge: play, the time line, the two volumes,
 * danmaku and fullscreen. Alignment sits in the middle of the same bar (see sync.tsx).
 */

import { useEffect, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { shortcutTitle } from '../app/shortcuts'
import { seekableRange } from '../core/syncPlan'
import { LIVE_EDGE_TOLERANCE_SECONDS, liveLagBehindTarget } from '../media/timebase'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { Icon } from './kit'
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
    <div className="volumes">
      {SOURCE_ROLES.map((role) => <Volume key={role} role={role} />)}
    </div>
  )
}

function Volume({ role }: { role: SourceRole }): React.ReactNode {
  const session = useSession()
  const { media, settings, transientMuted } = useSessionSnapshot()
  const state = media[role]
  const persistedMuted = settings.muted[role] || settings.volume[role] <= 0
  const level = persistedMuted ? 0 : settings.volume[role]
  const percent = Math.round(level * 100)
  const castMuted = transientMuted?.[role] === true
  const label = ROLE_LABEL[role]
  const actionLabel = persistedMuted ? `取消${label}静音` : `${label}静音`
  const muteAction = role === 'official' ? 'toggleOfficialMute' : 'toggleCommentaryMute'
  const baseTitle = shortcutTitle(actionLabel, settings.shortcuts[muteAction], settings.shortcutsEnabled)
  const buttonTitle = castMuted ? `${baseTitle}（投屏时已静音本机）` : baseTitle
  const sliderTitle = castMuted
    ? (persistedMuted
      ? `${label}已静音（关闭投屏静音或停止投屏后仍保持静音）`
      : `${label}音量 ${percent}%（已记录音量，关闭投屏静音或停止投屏后生效）`)
    : undefined
  return (
    <div
      className="volume"
      data-role={role}
      data-empty={state.status === 'empty' || undefined}
      data-transient-muted={castMuted || undefined}
    >
      <button type="button" className="volume-mute" onClick={() => session.toggleMute(role)} aria-pressed={persistedMuted}
        aria-label={actionLabel} title={buttonTitle}>
        <Icon name={persistedMuted ? 'mute' : 'volume'} />
        <span className="volume-name">{label}</span>
        {castMuted && <span className="volume-cast-note" aria-label="投屏已静音本机">投屏静音</span>}
      </button>
      <input type="range" min={0} max={100} step={1} value={percent} aria-label={`${label}音量`}
        aria-valuetext={castMuted ? `${percent}%（投屏时已静音本机）` : `${percent}%`}
        title={sliderTitle}
        style={{ '--fill': `${percent}%` } as React.CSSProperties}
        onChange={(event) => session.setVolume(role, Number(event.target.value) / 100)} />
    </div>
  )
}

/**
 * The main picture's time line. Dragging reaches right up to the buffered tail without
 * snapping back. "同步时间" catches up smoothly at 1.25x within 4 s or jumps above 4 s,
 * and preserves the relative offset when both streams are already aligned.
 */
export function Timeline(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const role = snapshot.mainRole
  const state = snapshot.media[role]
  const timebase = state.timebase
  const [drag, setDrag] = useState<number | null>(null)
  useEffect(() => setDrag(null), [role])

  const roleBehind = (candidate: SourceRole): number | null => {
    const media = snapshot.media[candidate]
    if (media.status !== 'ready' || !media.isLive || !media.timebase || media.timebase.kind !== 'live') return null
    return liveLagBehindTarget(media.currentTime, media.timebase, {
      bufferedEnd: media.bufferedEnd,
      livePosition: media.livePosition,
      localBuffer: Boolean(media.descriptor?.url.includes('/buffer/')),
      segmentDuration: media.segmentDuration,
    })
  }

  const autoLocked = snapshot.autoSync.phase === 'done' && snapshot.autoSync.authorized
    && snapshot.autoSync.lastResult?.applied === true && !snapshot.autoSync.lastResult.dryRun
  const pairedAligned = snapshot.media.official.status === 'ready'
    && snapshot.media.commentary.status === 'ready'
    && (autoLocked || Math.abs(snapshot.offsetSeconds) >= 0.05 || Math.abs(snapshot.requestedOffsetSeconds) >= 0.05)

  const officialBehind = roleBehind('official')
  const commentaryBehind = roleBehind('commentary')
  const otherRole: SourceRole = role === 'official' ? 'commentary' : 'official'
  const otherBehind = otherRole === 'official' ? officialBehind : commentaryBehind
  const pairedLive = officialBehind !== null && commentaryBehind !== null
  const mixedAligned = pairedAligned && !pairedLive
  const behind = pairedLive
    ? (pairedAligned ? Math.min(officialBehind, commentaryBehind) : Math.max(officialBehind, commentaryBehind))
    : mixedAligned
      ? 0
      : (roleBehind(role) ?? (!pairedAligned && otherBehind !== null ? otherBehind : 0))
  const showPeerLiveControl = !state.isLive && !pairedAligned && otherBehind !== null
    && (snapshot.liveCatchingUp || otherBehind >= LIVE_EDGE_TOLERANCE_SECONDS)

  const liveControl = snapshot.liveCatchingUp ? (
    <button type="button" className="live-tag is-catching-up"
      onClick={() => void session.syncPlaybackToLive(role, { immediate: true })}
      title="正在加速追赶缓存末端，点击立即跳转">
      同步中 1.25×
    </button>
  ) : mixedAligned ? (
    <span className="live-tag" title="已与点播片源保持当前对齐进度">
      直播
    </span>
  ) : behind < LIVE_EDGE_TOLERANCE_SECONDS ? (
    <button type="button" className="live-tag"
      onClick={() => void session.syncPlaybackToLive(role)}
      title={pairedAligned ? '两路已在最新同步进度（点击同步时间）'
        : pairedLive ? '两路已在最新直播进度（点击同步时间）' : '已在最新直播进度（点击同步时间）'}>
      直播
    </button>
  ) : (
    <button type="button" className="live-tag is-behind"
      onClick={() => void session.syncPlaybackToLive(role)}
      title={pairedAligned ? '保持当前对齐差值，两路一起追到最新进度'
        : pairedLive ? '将两路各自追到已缓存的最新直播进度（4 秒内平滑加速）' : '追到已缓存的最新直播进度（4 秒内平滑加速）'}>
      落后 {Math.max(1, Math.round(behind))} 秒 · 同步时间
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
  const end = Math.max(range.end, start + 0.1)
  const position = drag ?? state.currentTime

  const pct = (value: number): string => `${Math.min(100, Math.max(0, ((value - start) / (end - start)) * 100))}%`
  // Through the session, so the seek cancels automatic alignment and is counted in the offset.
  // The thumb stays where it was dropped until the seek settles, unless a newer drag took over.
  const commit = (value: number): void => {
    setDrag(value)
    void session.seekPlaybackTo(role, value).finally(() => setDrag((current) => current === value ? null : current))
  }

  return (
    <div className="timeline">
      <div className="timeline-track">
        <span className="timeline-buffer" style={{ width: pct(state.bufferedEnd) }} />
        <span className="timeline-played" style={{ width: pct(position) }} />
        <input type="range" min={start} max={end} step={0.1} value={position} aria-label="播放进度"
          onChange={(event) => setDrag(Number(event.target.value))}
          onPointerUp={(event) => commit(Number(event.currentTarget.value))}
          onKeyUp={(event) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)
              && drag !== null && Number(event.currentTarget.value) !== state.currentTime) commit(Number(event.currentTarget.value))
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

export function DanmakuSwitch({ onTune }: { onTune: () => void }): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const on = settings.danmaku.enabled
  return (
    <div className="dm-switch">
      <button type="button" className={`dm-toggle ${on ? 'is-on' : ''}`.trim()} aria-pressed={on}
        onClick={() => session.updateDanmakuSettings({ enabled: !on })} title={shortcutTitle('弹幕', settings.shortcuts.toggleDanmaku, settings.shortcutsEnabled)}>
        弹
      </button>
      <button type="button" className="icon-btn" onClick={onTune} aria-label="弹幕设置" title="弹幕设置">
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
