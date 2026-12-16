/**
 * One source, as a tag in the top bar: which side, where from, whether it plays. Clicking it
 * opens only what belongs to that source — switching its link, checking its buffer/error
 * status, toggling/resetting/popping out the secondary preview, saving or removing it.
 * Quality lives in QualityMenu, streamer camera in CameraButton, and danmaku room switching
 * in the right-hand ChatDrawer header.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ErrorActionRow } from '../ui/ErrorDetails'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { draftFromDirectOptions, EMPTY_DIRECT_DRAFT, hasDirectDraft, hasDirectOptions, parseDirectDraft, type DirectStreamDraft } from '../core/directStream'
import { displayMediaInput } from '../core/mediaInput'
import { isRtmpScheme } from '../core/rtmpUrl'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import type { SourceRole } from '../core/types'
import { bufferStatusText } from '../ui/bufferStatus'
import { DirectStreamFields, isDirectStreamInput } from './DirectStreamFields'
import { Icon, Popover, Segmented, Switch, usePopover } from './kit'
import { canAnimateElement, EASE_SPRING, prefersReducedMotion } from './motion'
import { PLATFORM_LABEL, ROLE_LABEL, SourceIssue, parseRoomInput, sourceTitle, useSourceLoader, type RoomPlatform, SOURCE_HINT } from './sources'
import { canSave, removeSavedRoom, saveRoom, savedFor, useSavedRooms } from './savedRooms'

export interface PreviewToggleOptions {
  visible: boolean
  onChange: (visible: boolean) => void
  canReset?: boolean
  onReset?: () => void
}

export interface PopoutControlOptions {
  active: boolean
  onOpen: () => void
  onDock: () => void
}

export interface SplitControlOptions {
  active: boolean
  onToggle: (inSplit: boolean) => void
}

export function SourceChip({ role, previewToggle = null, popoutControl = null, splitControl = null, onOpenSearch }: {
  role: SourceRole
  previewToggle?: PreviewToggleOptions | null
  popoutControl?: PopoutControlOptions | null
  splitControl?: SplitControlOptions | null
  onOpenSearch?: (role: SourceRole) => void
}): React.ReactNode {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const panel = usePopover()
  const state = snapshot.media[role]
  const descriptor = state.descriptor
  const status = loader.state[role].busy ? 'loading' : state.status
  const where = descriptor ? sourceTitle(descriptor) : '未载入'
  const isLoaded = state.status !== 'empty'
  const isMain = isLoaded && snapshot.mainRole === role
  const badgeRef = useRef<HTMLSpanElement | null>(null)
  const badgeAnimRef = useRef<Animation | null>(null)
  const prevRoleStateRef = useRef({ loaded: isLoaded, isMain })

  useLayoutEffect(() => {
    const prev = prevRoleStateRef.current
    prevRoleStateRef.current = { loaded: isLoaded, isMain }
    // Pop the 主 micro-badge only on an actual role swap between loaded sources, never on initial load from empty.
    if (!prev.loaded || prev.isMain || !isLoaded || !isMain) return
    const node = badgeRef.current
    if (!node || !canAnimateElement(node)) return
    badgeAnimRef.current?.cancel()
    badgeAnimRef.current = node.animate(
      [
        { transform: 'scale(0.84)' },
        { transform: 'scale(1.14)', offset: 0.55 },
        { transform: 'scale(1)' },
      ],
      { duration: 240, easing: EASE_SPRING },
    )
    const active = badgeAnimRef.current
    const clear = (): void => { if (badgeAnimRef.current === active) badgeAnimRef.current = null }
    active.onfinish = clear
    active.oncancel = clear
  }, [isLoaded, isMain])

  useEffect(() => () => { badgeAnimRef.current?.cancel() }, [])

  return (
    <div className="chip-wrap">
      <button type="button" className="chip" data-role={role} data-status={status}
        data-main={isLoaded ? (isMain ? 'true' : 'false') : undefined}
        {...panel.trigger} aria-label={`${ROLE_LABEL[role]}：${where}`}>
        <span className="chip-dot" aria-hidden="true" />
        <span className="chip-role">{ROLE_LABEL[role]}</span>
        <span className="chip-where">{where}</span>
        {isLoaded && (
          <span
            ref={badgeRef}
            className={`chip-main ${isMain ? 'is-main' : 'is-secondary'}`}
            title={isMain ? '当前为主画面' : '当前为副画面'}
          >
            {isMain ? '主' : '副'}
          </span>
        )}
      </button>
      <Popover {...panel.popover} className="source-pop" label={`${ROLE_LABEL[role]}片源`}>
        <SourcePanel role={role} onDone={panel.close} previewToggle={previewToggle} popoutControl={popoutControl} splitControl={splitControl} onOpenSearch={onOpenSearch} />
      </Popover>
    </div>
  )
}

function SourcePanel({ role, onDone, previewToggle, popoutControl, splitControl, onOpenSearch }: {
  role: SourceRole
  onDone: () => void
  previewToggle: PreviewToggleOptions | null
  popoutControl: PopoutControlOptions | null
  splitControl: SplitControlOptions | null
  onOpenSearch?: (role: SourceRole) => void
}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const state = snapshot.media[role]
  const load = loader.state[role]
  const activeIsRtmp = Boolean(state.descriptor?.input && isRtmpScheme(state.descriptor.input))
  const rtmpPlaceholder = activeIsRtmp && state.descriptor ? displayMediaInput(state.descriptor.input) : null
  // Never prefill raw RTMP URLs/stream keys into the visible input control.
  const [input, setInput] = useState(() => activeIsRtmp ? '' : (state.descriptor?.input ?? ''))
  const initialDirect = state.descriptor?.platform === 'direct'
    ? draftFromDirectOptions({
        ...(state.descriptor.customLabel ? { label: state.descriptor.label } : {}),
        ...(!activeIsRtmp && state.descriptor.directHeaders ? { headers: state.descriptor.directHeaders } : {}),
      })
    : { ...EMPTY_DIRECT_DRAFT }
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>(initialDirect)
  const [directOpen, setDirectOpen] = useState(false)
  const [directProblem, setDirectProblem] = useState<string | null>(null)
  const [roomPlatform, setRoomPlatform] = useState<RoomPlatform>(state.descriptor?.platform === 'douyin' ? 'douyin' : state.descriptor?.platform === 'huya' ? 'huya' : state.descriptor?.platform === 'bilibili' ? 'bilibili' : 'douyu')
  const bareRoom = parseRoomInput(input)?.platform === null
  const directConfigured = isRtmpScheme(input) ? Boolean(directDraft.label.trim()) : hasDirectDraft(directDraft)
  const directVisible = !bareRoom && (input.trim() === '' || isDirectStreamInput(input) || directOpen || directConfigured)
  const subrowMode: 'platform' | 'direct' | 'none' = bareRoom ? 'platform' : (directVisible ? 'direct' : 'none')
  const [subrowExit, setSubrowExit] = useState<{ prevMode: 'platform' | 'direct' | 'none'; leaving: 'direct' | 'platform' | null; platform: RoomPlatform; handoff: boolean }>({
    prevMode: subrowMode,
    leaving: null,
    platform: roomPlatform,
    handoff: false,
  })
  if (subrowMode !== subrowExit.prevMode) {
    const leaving = prefersReducedMotion() || subrowExit.prevMode === 'none' ? null : subrowExit.prevMode
    setSubrowExit({
      prevMode: subrowMode,
      leaving,
      platform: roomPlatform,
      handoff: leaving !== null && subrowMode !== 'none',
    })
  }
  useEffect(() => {
    if (!subrowExit.leaving) return
    const timer = window.setTimeout(() => {
      setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))
    }, 130)
    return () => window.clearTimeout(timer)
  }, [subrowExit.leaving])
  useEffect(() => {
    if (!subrowExit.handoff) return
    const timer = window.setTimeout(() => {
      setSubrowExit(current => (current.handoff ? { ...current, handoff: false } : current))
    }, 270)
    return () => window.clearTimeout(timer)
  }, [subrowExit.handoff])
  const buffer = snapshot.buffers[role]
  const currentBuffer = buffer && (!load.busy || buffer !== load.staleBuffer) ? buffer : null
  const hasSubrow = subrowMode !== 'none' || subrowExit.leaving !== null

  return (
    <div className="source-panel">
      <form className="link-row" onSubmit={(event) => {
        event.preventDefault()
        if (load.busy || load.loggingIn || load.updatingTool) return
        const parsedDirect = parseDirectDraft(directDraft, input)
        if (!parsedDirect.ok) {
          setDirectProblem(parsedDirect.message)
          setDirectOpen(true)
          return
        }
        setDirectProblem(null)
        void loader.loadInput(
          role,
          input,
          bareRoom ? roomPlatform : undefined,
          ...(hasDirectOptions(parsedDirect.options) ? [parsedDirect.options] : []),
        ).then((ok) => { if (ok) onDone() })
      }}>
        <input value={input} onChange={(event) => {
          const next = event.target.value
          setInput(next)
          if (parseRoomInput(next)?.platform === null && directOpen) setDirectOpen(false)
          setDirectProblem(null)
        }} aria-label={`${ROLE_LABEL[role]}链接`}
          placeholder={rtmpPlaceholder ? `当前：${rtmpPlaceholder}（粘贴新地址以更换）` : SOURCE_HINT} spellCheck={false} />
        {load.busy
          ? <button key="cancel" type="button" className="btn-quiet" onClick={() => loader.cancelLoad(role)}>
            {state.descriptor ? '停止此片源' : '取消载入'}
          </button>
          : <button key="submit" type="submit" className="btn-solid" disabled={input.trim() === '' || load.loggingIn || load.updatingTool}>载入</button>}
      </form>
      {hasSubrow && (
        <div className="source-subrow" data-handoff={subrowExit.handoff || undefined}>
          {!bareRoom && (
            <DirectStreamFields
              input={input}
              draft={directDraft}
              open={directOpen}
              disabled={load.busy || load.loggingIn || load.updatingTool}
              compact
              onToggle={() => setDirectOpen(open => !open)}
              onChange={next => { setDirectDraft(next); setDirectProblem(null) }}
            />
          )}
          {bareRoom && (
            <div className="source-subrow-enter">
              <Segmented label="房间号所属平台" value={roomPlatform} onChange={setRoomPlatform}
                options={[{ value: 'douyu', label: PLATFORM_LABEL.douyu }, { value: 'bilibili', label: PLATFORM_LABEL.bilibili }, { value: 'huya', label: PLATFORM_LABEL.huya }, { value: 'douyin', label: PLATFORM_LABEL.douyin }]} />
            </div>
          )}
          {subrowExit.leaving === 'platform' && !bareRoom && (
            <div
              className="source-subrow-leaving"
              aria-hidden="true"
              inert
              onAnimationEnd={() => setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))}
            >
              <div className="seg">
                {(['douyu', 'bilibili', 'huya', 'douyin'] as const).map(platform => (
                  <span key={platform} className={`source-seg-ghost${subrowExit.platform === platform ? ' is-on' : ''}`}>
                    {PLATFORM_LABEL[platform]}
                  </span>
                ))}
              </div>
            </div>
          )}
          {subrowExit.leaving === 'direct' && bareRoom && (
            <div
              className="source-subrow-leaving is-end"
              aria-hidden="true"
              inert
              onAnimationEnd={() => setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))}
            >
              <span className="btn-quiet small direct-toggle">
                <Icon name="tune" />
                <span>纯流选项</span>
              </span>
            </div>
          )}
        </div>
      )}
      {directProblem && <p className="form-error" role="alert">{directProblem}</p>}
      <SourceIssue role={role} className="form-error" />
      {onOpenSearch && (
        <div className="row-split source-search-row">
          <span className="muted">按主播或赛事找房</span>
          <button
            type="button"
            className="btn-glass small"
            onClick={() => {
              onDone()
              onOpenSearch(role)
            }}
          >
            <Icon name="search" />
            <span>搜索直播间</span>
          </button>
        </div>
      )}

      {currentBuffer && (currentBuffer.failure || currentBuffer.state === 'failed') && (load.problem || (!load.busy && state.status === 'error' && state.error)) && (
        <div className="source-issue muted">
          <p className="source-issue-text">{bufferStatusText(currentBuffer)}</p>
          <ErrorActionRow error={currentBuffer.failure ?? { reason: currentBuffer.reason, message: bufferStatusText(currentBuffer) }} summary={bufferStatusText(currentBuffer)} />
        </div>
      )}
      {isCommercialBreakActive({
        platform: state.descriptor?.platform,
        status: state.status,
        commercialBreak: buffer?.commercialBreak,
        bufferSeconds: buffer?.seconds,
        currentTime: state.currentTime,
        timebase: state.timebase,
      }) && <p className="note-warn" role="status">{TWITCH_COMMERCIAL_BREAK_NOTICE}</p>}

      {previewToggle && (
        <div className="row-split preview-toggle-row">
          <span className="preview-toggle-label">显示小画面</span>
          <span className="row-end">
            {previewToggle.onReset && (
              <button
                type="button"
                className="btn-quiet small"
                disabled={previewToggle.canReset === false}
                onClick={previewToggle.onReset}
              >
                重置位置
              </button>
            )}
            <Switch label="" ariaLabel="显示小画面" checked={previewToggle.visible} onChange={previewToggle.onChange} />
          </span>
        </div>
      )}
      {splitControl && (
        <div className="row-split">
          <span className="muted">{splitControl.active ? '副画面已并入分屏' : '分屏同屏'}</span>
          <button
            type="button"
            className="btn-quiet small"
            onClick={() => {
              splitControl.onToggle(!splitControl.active)
              onDone()
            }}
          >
            {splitControl.active ? '移出分屏' : '并入分屏'}
          </button>
        </div>
      )}
      {popoutControl && (
        <div className="row-split">
          <span className="muted">{popoutControl.active ? '小画面已在独立窗口' : '独立小画面'}</span>
          <button
            type="button"
            className="btn-quiet small"
            onClick={() => {
              if (popoutControl.active) popoutControl.onDock()
              else popoutControl.onOpen()
              onDone()
            }}
          >
            {popoutControl.active ? '收回主窗口' : '弹出到独立窗口'}
          </button>
        </div>
      )}
      {(state.status !== 'empty') && (
        <div className="row-split panel-foot">
          <SaveButton role={role} />
          <button type="button" className="btn-quiet small is-danger" onClick={() => { session.unloadSource(role); onDone() }}>
            移除
          </button>
        </div>
      )}
    </div>
  )
}

/** Keep this side's link, or let it go; offered once the link is one that can be loaded again. */
function SaveButton({ role }: { role: SourceRole }): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const rooms = useSavedRooms()
  const [busy, setBusy] = useState(false)
  const descriptor = snapshot.media[role].descriptor
  if (!canSave(descriptor) || snapshot.media[role].status === 'empty') return <span />
  const saved = savedFor(rooms, role, descriptor)
  return (
    <button type="button" className="btn-quiet small" aria-pressed={saved !== null} disabled={busy || rooms === null}
      onClick={() => {
        setBusy(true)
        void (saved ? removeSavedRoom(saved.id) : saveRoom(role, descriptor)).then(problem => {
          if (problem) session.notice('warn', problem)
        }).catch(() => session.notice('warn', '收藏操作失败，请稍后重试')).finally(() => setBusy(false))
      }}>
      <Icon name="star" />{saved ? '已收藏' : '收藏'}
    </button>
  )
}
