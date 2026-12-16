/**
 * The first screen: one field, and under it the two sides. The viewer picks 画面 or 解说
 * first, then types into the field for that side; nothing is sorted by guessing from the
 * link. A bare room number asks for its platform as soon as it is typed, without waiting
 * for Enter.
 *
 * It steps aside as soon as a source presents a frame, and can always be skipped: settings, the
 * Douyu desk and a single source are all reachable from the player without both links.
 */

import { useEffect, useRef, useState } from 'react'
import { lastSourceDisplayTitle, type LastSource } from '../app/lastSources'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { EMPTY_DIRECT_DRAFT, hasDirectOptions, parseDirectDraft, type DirectStreamDraft } from '../core/directStream'
import { parseSourceInput } from '../core/mediaSources'
import { isRtmpScheme } from '../core/rtmpUrl'
import { savedRoomCanonicalKey, savedRoomKey } from '../core/savedRoomIdentity'
import { isGenericPlatformRoomLabel, sanitizeStreamerName } from '../core/streamerName'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { DirectStreamFields } from './DirectStreamFields'
import { Icon } from './kit'
import { supportsMotion } from './motion'
import { useSavedRooms } from './savedRooms'
import { LoginOffer, PLATFORM_LABEL, ROLE_LABEL, SOURCE_HINT, SOURCE_KINDS, SourceIssue, parseRoomInput, sourceTitle, useSourceLoader, type RoomPlatform } from './sources'

const ROOM_PLATFORMS: RoomPlatform[] = ['douyu', 'bilibili', 'huya', 'douyin']

export function Intake({
  onClose,
  onSchedule,
  onFavorites,
  onSearch,
  onOpenSettings,
  mode = 'overlay',
  playerPresented = false,
  onOpenPlayer,
  temporarilyHidden = false,
  suppressEscape = false,
  tourLockInput = false,
  onTourLockedInputClick,
  onStartOnboarding,
  onRoleSelected,
  onSourceSubmitted,
}: {
  onClose: () => void
  /** Open 赛程, to pick the official broadcast by match. */
  onSchedule: () => void
  onFavorites?: () => void
  onSearch?: (role: SourceRole | null) => void
  onOpenSettings?: () => void
  /** `window` renders inside the standalone Start Menu window instead of an overlay dialog. */
  mode?: 'overlay' | 'window'
  playerPresented?: boolean
  onOpenPlayer?: () => void
  /** Temporarily hides the overlay without unmounting so user drafts survive a tour round-trip. */
  temporarilyHidden?: boolean
  /** Prevents Escape from closing Intake while an upper modal or onboarding tour owns Escape. */
  suppressEscape?: boolean
  /** Temporarily locks typing in the link field during Stage 1's schedule teaser step; clicking advances the tour. */
  tourLockInput?: boolean
  onTourLockedInputClick?: () => void
  onStartOnboarding?: () => void
  onRoleSelected?: (role: SourceRole) => void
  onSourceSubmitted?: (ok: boolean, role: SourceRole) => void
}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const media = loader.slotMedia ?? snapshot.media
  const mediaRef = useRef(media)
  mediaRef.current = media
  const standalone = mode === 'window'
  // The side being filled. None until the viewer picks; the field waits for that.
  const [role, setRole] = useState<SourceRole | null>(null)
  const [text, setText] = useState('')
  const [roomPlatform, setRoomPlatform] = useState<RoomPlatform | null>(null)
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>({ ...EMPTY_DIRECT_DRAFT })
  const [directOpen, setDirectOpen] = useState(false)
  const [directProblem, setDirectProblem] = useState<string | null>(null)
  const [restoreSucceeded, setRestoreSucceeded] = useState(false)
  const draftRevision = useRef(0)
  const [pendingSubmissions, setPendingSubmissions] = useState(0)
  const field = useRef<HTMLInputElement | null>(null)
  const picturesAtOpen = useRef<Record<SourceRole, number | null>>({
    official: media.official.firstFrame ? session.sourceRevision('official') : null,
    commentary: media.commentary.firstFrame ? session.sourceRevision('commentary') : null,
  })
  const allSidesReady = SOURCE_ROLES.every(side => media[side].status === 'ready' && media[side].firstFrame)
  const anyNewPicture = SOURCE_ROLES.some(side => media[side].status === 'ready' && media[side].firstFrame
    && picturesAtOpen.current[side] !== session.sourceRevision(side))
  const bothPicturesReady = !standalone && allSidesReady && anyNewPicture
  const anyLoaded = SOURCE_ROLES.some((side) => media[side].status !== 'empty')
  const anyBusy = SOURCE_ROLES.some((side) => loader.state[side].busy)
  const officialBusy = loader.state.official.busy
  const officialStatus = media.official.status
  const officialProblem = loader.state.official.problem
  const prevOfficialRef = useRef({
    busy: officialBusy,
    status: officialStatus,
    problem: officialProblem,
  })
  const bare = parseRoomInput(text)?.platform === null ? parseRoomInput(text)!.room : null
  const askVisible = bare !== null && role !== null
  const [askExit, setAskExit] = useState<{
    prevVisible: boolean
    prevRole: SourceRole | null
    leaving: { bare: string; platform: RoomPlatform | null } | null
    handoffDirect: boolean
  }>({ prevVisible: askVisible, prevRole: role, leaving: null, handoffDirect: false })
  const lastAskRef = useRef<{ bare: string; platform: RoomPlatform | null } | null>(null)
  if (askVisible && bare !== null) {
    lastAskRef.current = { bare, platform: roomPlatform }
  }
  let leavingAsk = askExit.leaving
  let handoffDirect = askExit.handoffDirect
  if (askVisible !== askExit.prevVisible || role !== askExit.prevRole) {
    if (askVisible || role !== askExit.prevRole || temporarilyHidden) {
      leavingAsk = null
      handoffDirect = false
    } else if (askExit.prevVisible && supportsMotion() && lastAskRef.current) {
      leavingAsk = lastAskRef.current
      handoffDirect = true
    } else {
      leavingAsk = null
      handoffDirect = false
    }
    setAskExit({ prevVisible: askVisible, prevRole: role, leaving: leavingAsk, handoffDirect })
  }
  useEffect(() => {
    if (!leavingAsk) return
    const timer = setTimeout(() => {
      setAskExit(current => (current.leaving ? { ...current, leaving: null } : current))
    }, 130)
    return () => clearTimeout(timer)
  }, [leavingAsk])
  useEffect(() => {
    if (!handoffDirect) return
    const timer = setTimeout(() => {
      setAskExit(current => (current.handoffDirect ? { ...current, handoffDirect: false } : current))
    }, 270)
    return () => clearTimeout(timer)
  }, [handoffDirect])
  const keepFieldFocusOnClick = (event: React.MouseEvent): void => {
    // Prevent primary pointer clicks on platform/slot buttons from blurring the active input and blinking its underline.
    if (event.button === 0 && document.activeElement === field.current) {
      event.preventDefault()
    }
  }
  const canSubmit = role !== null && text.trim() !== '' && (bare === null || roomPlatform !== null)
    && !loader.state[role].busy && !loader.state[role].loggingIn && !loader.state[role].updatingTool

  // After 画面 is added externally (e.g. from CS2 赛程 or 收藏夹), always move selection to 解说 regardless of success or failure.
  useEffect(() => {
    const prev = prevOfficialRef.current
    const started = officialBusy && !prev.busy
    const becameReady = officialStatus === 'ready' && prev.status !== 'ready'
    const becameError = officialStatus === 'error' && prev.status !== 'error'
    const newProblem = officialProblem !== null && officialProblem !== prev.problem
    prevOfficialRef.current = {
      busy: officialBusy,
      status: officialStatus,
      problem: officialProblem,
    }
    if (pendingSubmissions === 0 && (started || becameReady || becameError || newProblem) && (role === null || role === 'official')) {
      draftRevision.current++
      setRole('commentary')
      setText('')
      setRoomPlatform(null)
      setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
      setDirectOpen(false)
      setDirectProblem(null)
    }
  }, [officialBusy, officialStatus, officialProblem, pendingSubmissions, role])

  useEffect(() => { if (role && !temporarilyHidden && !tourLockInput) field.current?.focus() }, [role, temporarilyHidden, tourLockInput])
  // Escape leaves from anywhere in overlay mode: after a choice button disappears, focus is no longer inside.
  useEffect(() => {
    if (standalone || temporarilyHidden || suppressEscape) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, standalone, temporarilyHidden, suppressEscape])
  // Auto-enter the player only once both 画面 and 解说 are ready (or both sides were restored);
  // otherwise wait for the viewer to add the other side or click the button to skip / start watching.
  useEffect(() => {
    if (standalone || temporarilyHidden) return
    if ((bothPicturesReady || restoreSucceeded) && !text.trim() && !anyBusy && pendingSubmissions === 0 && !loader.restoring) onClose()
  }, [standalone, temporarilyHidden, bothPicturesReady, restoreSucceeded, text, anyBusy, pendingSubmissions, loader.restoring, onClose])

  const pick = (next: SourceRole): void => {
    if (next !== role) draftRevision.current++
    setRole(next)
    setDirectProblem(null)
    loader.clearProblem(next)
    onRoleSelected?.(next)
  }
  const submit = (): void => {
    if (!canSubmit || !role) return
    const parsedDirect = parseDirectDraft(directDraft, text)
    if (!parsedDirect.ok) {
      setDirectProblem(parsedDirect.message)
      setDirectOpen(true)
      return
    }
    setDirectProblem(null)
    const side = role
    const submittedText = text
    const submittedPlatform = roomPlatform
    const submittedDraft = directDraft
    const normalizedInput = bare !== null
      ? (submittedPlatform === 'douyin' ? `https://live.douyin.com/${bare}`
        : submittedPlatform === 'huya' ? `https://www.huya.com/${bare}` : bare)
      : (isRtmpScheme(submittedText) ? submittedText : submittedText.trim())
    const syntaxInvalid = !parseSourceInput(normalizedInput).ok
    const revision = draftRevision.current
    setText('')
    setRoomPlatform(null)
    setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
    setDirectOpen(false)
    setPendingSubmissions(count => count + 1)
    void loader.loadInput(
      side,
      isRtmpScheme(submittedText) ? submittedText : submittedText.trim(),
      bare !== null ? submittedPlatform! : undefined,
      ...(hasDirectOptions(parsedDirect.options) ? [parsedDirect.options] : []),
    ).then((ok) => {
      if (revision !== draftRevision.current) return
      if (side === 'official' && !syntaxInvalid) {
        onSourceSubmitted?.(ok, side)
        setRole('commentary')
        setRoomPlatform(null)
        setDirectProblem(null)
        return
      }
      if (!ok) {
        setText(submittedText)
        setRoomPlatform(submittedPlatform)
        setDirectDraft(submittedDraft)
        if (hasDirectOptions(parsedDirect.options)) setDirectOpen(true)
        onSourceSubmitted?.(false, side)
        return
      }
      onSourceSubmitted?.(true, side)
      // Ready for the other side, if it is still empty.
      const other = SOURCE_ROLES.find((next) => next !== side && mediaRef.current[next].status === 'empty' && !loader.state[next].busy)
      if (other) setRole(other)
    }).finally(() => setPendingSubmissions(count => count - 1))
  }

  const load = role ? loader.state[role] : null
  const savedRooms = useSavedRooms()
  const previous = loader.previousSources ?? {}
  const restorable = SOURCE_ROLES.filter(side => previous[side] && !loader.state[side].busy && ['empty', 'error'].includes(media[side].status))
  const savedNicknameFor = (entry: LastSource): string | null => {
    if (!savedRooms) return null
    const key = savedRoomKey(entry.platform, entry.input)
    const match = savedRooms.find(room => room.platform === entry.platform
      && (savedRoomKey(room.platform, room.input) === key || savedRoomCanonicalKey(room) === key))
    if (!match) return null
    const nickname = sanitizeStreamerName(match.metadata?.nickname)
    if (nickname) return nickname
    return match.label && !isGenericPlatformRoomLabel(match.label) ? match.label : null
  }
  const restoreHint = SOURCE_ROLES
    .filter(side => previous[side])
    .map(side => `${ROLE_LABEL[side]}：${lastSourceDisplayTitle(previous[side]!, savedNicknameFor(previous[side]!))}`)
    .join('\n')
  const content = (
      <div className="intake-body">
        <div className="intake-heading">
          <h1 className="intake-title">添加直播间</h1>
          <button type="button" className="btn-glass small intake-restore" disabled={loader.restoring || restorable.length === 0}
            title={restoreHint || '暂无可恢复的直播间'} onClick={() => {
              const willFillBoth = SOURCE_ROLES.every(side => media[side].status !== 'empty' || Boolean(previous[side]))
              void loader.restorePrevious().then(ok => setRestoreSucceeded(ok && willFillBoth))
            }}><Icon name="history" />{loader.restoring ? '恢复中…' : '恢复上次'}</button>
        </div>
        {loader.restoreProblem && <p className="intake-error" role="alert">{loader.restoreProblem}</p>}
        <div className="intake-compose" data-tour="intake-compose">
          <div className="intake-slots" role="radiogroup" aria-label="添加到" data-active={role ?? undefined} data-tour="intake-slots">
            {SOURCE_ROLES.map((side) => (
              <Slot
                key={side}
                role={side}
                selected={side === role}
                onPick={() => pick(side)}
                onPickMouseDown={!tourLockInput ? keepFieldFocusOnClick : undefined}
              />
            ))}
            {role && <span className="intake-slot-indicator" aria-hidden="true" />}
          </div>

          <div className="intake-input-group" data-tour="intake-input-group">
            <form
              className="intake-field"
              data-disabled={role === null || tourLockInput}
              data-tour-locked={tourLockInput || undefined}
              data-tour="intake-field"
              onClick={tourLockInput ? (event) => { event.preventDefault(); onTourLockedInputClick?.() } : undefined}
              onSubmit={(event) => {
                event.preventDefault()
                if (tourLockInput) { onTourLockedInputClick?.(); return }
                submit()
              }}
            >
              <input ref={field} value={text} disabled={role === null} readOnly={tourLockInput}
                aria-disabled={role === null || tourLockInput || undefined}
                onChange={(event) => {
                  if (tourLockInput) return
                  const nextText = event.target.value
                  draftRevision.current++
                  setText(nextText)
                  if (parseRoomInput(nextText)?.platform === null && directOpen) {
                    setDirectOpen(false)
                  }
                  setDirectProblem(null)
                  if (role) loader.clearProblem(role)
                }}
                onKeyDown={tourLockInput ? (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onTourLockedInputClick?.()
                  }
                } : undefined}
                aria-label="直播间链接" spellCheck={false} autoComplete="off"
                placeholder={role === null ? '先选择画面或解说' : SOURCE_HINT} />
              {role && load?.busy
                ? <button key="cancel" type="button" className="btn-quiet small" onClick={() => { draftRevision.current++; loader.cancelLoad(role) }}>
                  {media[role].descriptor ? '停止此片源' : '取消载入'}
                </button>
                : <button key="submit" type="submit" className="intake-go" disabled={!canSubmit || tourLockInput} aria-label="添加" title="添加（回车）">
                  <Icon name="enter" />
                </button>}
            </form>

            <div className="intake-subrow" data-handoff={handoffDirect || undefined}>
              {role !== null && bare === null && (
                <DirectStreamFields
                  input={text}
                  draft={directDraft}
                  open={directOpen}
                  disabled={Boolean(load?.busy || load?.loggingIn || load?.updatingTool) || tourLockInput}
                  onToggle={() => { if (!tourLockInput) setDirectOpen(open => !open) }}
                  onChange={next => { if (tourLockInput) return; draftRevision.current++; setDirectDraft(next); setDirectProblem(null) }}
                />
              )}

              {askVisible && bare !== null && (
                <div className="intake-ask" role="radiogroup" aria-label="选择房间号所属平台">
                  <span className="intake-ask-q" title={`房间 ${bare} 属于`}>房间 {bare} 属于</span>
                  {ROOM_PLATFORMS.map((platform) => (
                    <button key={platform} type="button" role="radio" aria-checked={roomPlatform === platform}
                      className={roomPlatform === platform ? 'btn-solid small' : 'btn-glass small'}
                      onMouseDown={keepFieldFocusOnClick}
                      onClick={() => { if (platform !== roomPlatform) draftRevision.current++; setRoomPlatform(platform); field.current?.focus() }}>{PLATFORM_LABEL[platform]}</button>
                  ))}
                </div>
              )}

              {!askVisible && leavingAsk && (
                <div
                  className="intake-ask is-leaving"
                  aria-hidden="true"
                  inert
                  onAnimationEnd={() => setAskExit(current => (current.leaving ? { ...current, leaving: null } : current))}
                >
                  <span className="intake-ask-q">房间 {leavingAsk.bare} 属于</span>
                  {ROOM_PLATFORMS.map((platform) => (
                    <span
                      key={platform}
                      className={leavingAsk.platform === platform ? 'btn-solid small' : 'btn-glass small'}
                    >
                      {PLATFORM_LABEL[platform]}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {directProblem && <p className="intake-error" role="alert">{directProblem}</p>}
        {(role !== null ? [role, ...SOURCE_ROLES.filter(side => side !== role)] : SOURCE_ROLES).map(side => (
          <SourceIssue key={side} role={side} className="intake-error" />
        ))}

        <div className="intake-actions">
          <button type="button" className="intake-find" data-tour="intake-schedule" onClick={onSchedule}>
            <Icon name="trophy" />
            <span>CS2 赛程</span>
          </button>
          {onSearch && (
            <button type="button" className="intake-find" onClick={() => onSearch(role)}>
              <Icon name="search" />
              <span>搜索直播间</span>
            </button>
          )}
          {onFavorites && <button type="button" className="intake-find" onClick={onFavorites}><Icon name="star" /><span>收藏夹</span></button>}
        </div>

        <p className="intake-foot">
          {onStartOnboarding && (
            <button type="button" className="link-btn intake-guide" onClick={onStartOnboarding}>新手引导</button>
          )}
          {standalone ? (
            <button type="button" className={`${anyLoaded ? 'btn-solid' : 'btn-glass'} intake-skip`} onClick={onOpenPlayer ?? onClose}>
              <span>{playerPresented ? '切换到播放画面' : anyLoaded ? '打开播放画面' : '打开空播放窗口'}</span>
              <Icon name="forward" />
            </button>
          ) : (
            <button type="button" className={`${anyLoaded ? 'btn-solid' : 'btn-glass'} intake-skip`} data-tour="intake-skip" onClick={onClose}>
              <span>{anyLoaded ? '开始观看' : '跳过'}</span>
              <Icon name="forward" />
            </button>
          )}
        </p>
      </div>
  )

  return standalone ? (
    <main className="intake is-window" aria-label="添加直播间">{content}</main>
  ) : (
    <div
      className={`intake${temporarilyHidden ? ' is-tour-hidden' : ''}`}
      role="dialog"
      aria-modal={!temporarilyHidden || undefined}
      aria-label="添加直播间"
      aria-hidden={temporarilyHidden || undefined}
      hidden={temporarilyHidden}
      inert={temporarilyHidden || undefined}
    >
      {onOpenSettings && (
        <div className="intake-bar">
          <button type="button" className="icon-btn glass" onClick={onOpenSettings} aria-label="设置" title="设置">
            <Icon name="gear" />
          </button>
        </div>
      )}
      {content}
    </div>
  )
}

function Slot({ role, selected, onPick, onPickMouseDown }: {
  role: SourceRole
  selected: boolean
  onPick: () => void
  onPickMouseDown?: React.MouseEventHandler
}): React.ReactNode {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const state = loader.slotMedia?.[role] ?? snapshot.media[role]
  const load = loader.state[role]
  const descriptor = state.descriptor
  const status = load.busy ? 'loading' : (!descriptor && load.problem) ? 'error' : state.status
  return (
    <div
      className="slot"
      data-role={role}
      data-status={status}
      data-selected={selected}
      data-slide-active={selected ? 'true' : undefined}
      data-tour={`intake-slot-${role}`}
      onMouseDown={(event) => {
        if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea')) return
        onPickMouseDown?.(event)
      }}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea')) return
        onPick()
      }}
    >
      <button type="button" className="slot-pick" role="radio" aria-checked={selected} onMouseDown={onPickMouseDown} onClick={onPick}>
        <span className="slot-role">{ROLE_LABEL[role]}</span>
        <span className="slot-what">
          {load.loggingIn ? '等待登录'
            : status === 'loading' ? '载入中…'
              : descriptor ? sourceTitle(descriptor)
                : (load.problem || state.status === 'error') ? '载入失败'
                  : SOURCE_KINDS}
        </span>
      </button>
      {!load.problem && !(state.status === 'error' && state.error) && <LoginOffer role={role} />}
    </div>
  )
}
