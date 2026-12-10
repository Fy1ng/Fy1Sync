/**
 * What can be done with one danmaku, wherever it is shown: over the picture or in the list.
 *
 * Both places offer the same actions, so they share this provider. It owns the two dialogs
 * that need more than a click — the sender's details and muting them — and renders them
 * once, outside whichever menu opened them (those menus close as soon as they are left).
 *
 * Nothing here sends a danmaku. Muting is a moderator action on the real room: it is
 * checked with the platform first and confirmed by the viewer before it is submitted.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { displayError, type DisplayError } from '../core/errorDetails'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import type { DanmakuMessage } from '../core/danmakuTimeline'
import type { DouyuModerationOutcome, DouyuModerationPermission } from '../../server/douyu/moderation'
import { useComposer } from './composer'
import { Sheet } from './kit'
import type { RecordsTab } from './records/DanmakuRecords'

/**
 * The mute durations the backend accepts (`DOUYU_MUTE_MINUTES` in server/douyu/moderation.ts).
 * Copied, not imported: that module pulls the main process's network stack into the page.
 * A test keeps the two lists equal; the backend validates the value either way.
 */
export const MUTE_MINUTES = [1, 10, 30, 60, 480, 1440, 4320, 10080, 43200, 259200, 518400] as const

interface Actions {
  /** Save to the local favorites. Resolves to a short result line. */
  favorite: (message: DanmakuMessage) => Promise<string | DisplayError>
  /** Copy text with a shared pending guard and persistent result notice. */
  copy: (text: string) => Promise<void>
  copying: boolean
  /** Stop showing this sender's danmaku (local filter). */
  block: (user: string) => void
  /** Sender details; only when the "用户详情" switch is on and the sender has a UID. */
  showDetails: ((message: DanmakuMessage) => void) | null
  /** Mute in the real room, after a permission check and confirmation. Needs a UID. */
  mute: (message: DanmakuMessage) => void
  history: (uid: string) => void
}

const ActionsContext = createContext<Actions | null>(null)

export function DanmakuActionsProvider({ children, onOpenRecords, getClipboardWindow }: {
  children: React.ReactNode
  onOpenRecords: (tab: RecordsTab, uid?: string) => void
  getClipboardWindow?: () => Window | null
}): React.ReactNode {
  const session = useSession()
  const { danmaku, danmakuPreferences } = useSessionSnapshot()
  const [details, setDetails] = useState<{ room: string; message: DanmakuMessage } | null>(null)
  const [muting, setMuting] = useState<{ room: string; message: DanmakuMessage } | null>(null)
  const [copying, setCopying] = useState(false)
  const copyPending = useRef<Promise<void> | null>(null)
  const mounted = useRef(false)
  const room = danmaku.room
  const copyContext = useRef({ session, room })
  if (copyContext.current.session !== session || copyContext.current.room !== room) copyContext.current = { session, room }
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Never carry sender details or a moderation confirmation across room switches.
  useEffect(() => {
    setDetails((current) => (current && current.room === room ? current : null))
    setMuting((current) => (current && current.room === room ? current : null))
  }, [room])

  const favorite = useCallback(async (message: DanmakuMessage): Promise<string | DisplayError> => {
    const uid = message.sender?.uid
    const result = await apiClient.feature('addDanmakuFavorite', {
      text: message.text, username: message.user, ...(room ? { room } : {}), ...(uid ? { uid } : {}),
    }).catch(caught => ({ ok: false as const, ...displayError(caught, '弹幕收藏失败') }))
    if (!result.ok) session.notice('warn', result.message, result)
    return result.ok ? '已收藏' : displayError(result)
  }, [room, session])

  const getClipboardWindowRef = useRef(getClipboardWindow)
  getClipboardWindowRef.current = getClipboardWindow

  const copy = useCallback((text: string): Promise<void> => {
    if (copyPending.current) return copyPending.current
    const context = copyContext.current
    setCopying(true)
    const pending = (async () => {
      try {
        const popoutWin = getClipboardWindowRef.current?.()
        const popoutClipboard = popoutWin && !popoutWin.closed && popoutWin.document.hasFocus()
          ? popoutWin.navigator?.clipboard
          : null
        const clipboard = popoutClipboard ?? navigator.clipboard
        if (typeof clipboard?.writeText !== 'function') throw new Error('Clipboard text writing unavailable')
        await clipboard.writeText(text)
        if (mounted.current && copyContext.current === context) session.notice('info', '弹幕已复制')
      } catch (caught) {
        if (mounted.current && copyContext.current === context) session.notice('warn', '复制失败，请重试', caught)
      }
    })().finally(() => {
      if (copyPending.current !== pending) return
      copyPending.current = null
      if (mounted.current) setCopying(false)
    })
    copyPending.current = pending
    return pending
  }, [session])

  const block = useCallback((user: string) => {
    const filter = session.settings.danmaku.filter
    if (filter.blockedUsers.includes(user)) return
    session.updateDanmakuSettings({ filter: { ...filter, blockedUsers: [...filter.blockedUsers, user] } })
  }, [session])

  const value = useMemo<Actions>(() => ({
    favorite, copy, copying, block,
    showDetails: danmakuPreferences.showUserDetails
      ? (message) => { if (room && message.room && message.room === room) setDetails({ room: message.room, message }) }
      : null,
    mute: (message) => { if (room && message.room && message.room === room) setMuting({ room: message.room, message }) },
    history: (uid) => onOpenRecords('history', uid),
  }), [block, copy, copying, danmakuPreferences.showUserDetails, favorite, onOpenRecords, room])

  return (
    <ActionsContext.Provider value={value}>
      {children}
      {details && room && details.room === room && details.message.sender?.uid && (
        <SenderDetails key={`${details.room}:${details.message.id}`} room={details.room} uid={details.message.sender.uid} name={details.message.user} onClose={() => setDetails(null)} />
      )}
      {muting && room && muting.room === room && (
        <MuteDialog key={`${muting.room}:${muting.message.id}`} room={muting.room} message={muting.message} onClose={() => setMuting(null)} />
      )}
    </ActionsContext.Provider>
  )
}

export function useDanmakuActions(): Actions {
  const actions = useContext(ActionsContext)
  if (!actions) throw new Error('useDanmakuActions outside DanmakuActionsProvider')
  return actions
}

type Details = { username?: string; observedAt?: number; level?: number; nobleLevel?: number; fansBadge?: { room: string; name: string; level: number } }

/** Only facts the room actually sent with this sender's messages; the rest is 未知. */
function SenderDetails({ room, uid, name, onClose }: { room: string; uid: string; name: string; onClose: () => void }): React.ReactNode {
  const [state, setState] = useState<{ details: Details | null; error: DisplayError | null } | null>(null)
  useEffect(() => {
    let live = true
    void apiClient.feature('getDanmakuUserDetails', { room, uid }).then((result) => {
      if (!live) return
      setState(result.ok ? { details: result.value as Details | null, error: null } : { details: null, error: displayError(result) })
    }).catch(caught => { if (live) setState({ details: null, error: displayError(caught, '无法读取用户详情') }) })
    return () => { live = false }
  }, [room, uid])
  const d = state?.details
  const unknown = <span className="muted">未知</span>
  return (
    <Sheet title="用户详情" onClose={onClose}>
      <div className="sheet-body">
        {state === null ? <p className="muted">读取中…</p> : state.error ? <p className="form-error" role="alert"><ErrorText error={state.error.detail} message={state.error.message} /></p> : (
          <dl className="facts">
            <dt>昵称</dt><dd>{d?.username ?? name}</dd>
            <dt>UID</dt><dd className="num">{uid}</dd>
            <dt>等级</dt><dd className="num">{d?.level ?? unknown}</dd>
            <dt>贵族</dt><dd className="num">{d?.nobleLevel ? d.nobleLevel : d ? '无' : unknown}</dd>
            <dt>粉丝牌</dt><dd>{d?.fansBadge ? <>{d.fansBadge.name} <span className="num">Lv.{d.fansBadge.level}</span>（房间 {d.fansBadge.room}）</> : unknown}</dd>
          </dl>
        )}
        <p className="muted">信息来自本机收到的弹幕，可能不完整</p>
      </div>
    </Sheet>
  )
}

const MINUTE_LABEL = (minutes: number): string =>
  minutes < 60 ? `${minutes} 分钟` : minutes < 1440 ? `${minutes / 60} 小时` : `${minutes / 1440} 天`

type ComposerAccount = ReturnType<typeof useComposer>['account']

function MuteDialog({ room, message, onClose }: { room: string; message: DanmakuMessage; onClose: () => void }): React.ReactNode {
  const { account } = useComposer()
  return (
    <Sheet title="禁言" onClose={onClose}>
      <MuteDialogBody
        key={`${room}:${message.id}:${account?.id ?? ''}:${account?.loggedIn ? '1' : '0'}`}
        room={room}
        message={message}
        account={account}
      />
    </Sheet>
  )
}

function MuteDialogBody({ room, message, account }: { room: string; message: DanmakuMessage; account: ComposerAccount }): React.ReactNode {
  const [minutes, setMinutes] = useState<number>(10)
  const [permission, setPermission] = useState<DouyuModerationPermission | null>(null)
  const [outcome, setOutcome] = useState<DouyuModerationOutcome | null>(null)
  const [permissionFailure, setPermissionFailure] = useState<unknown>(null)
  const [outcomeFailure, setOutcomeFailure] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const submitted = useRef(false)
  const generation = useRef(0)

  useEffect(() => {
    const mine = ++generation.current
    let live = true
    submitted.current = false
    setPermission(null); setPermissionFailure(null); setOutcome(null); setOutcomeFailure(null); setBusy(false)
    if (!account?.loggedIn) return () => { live = false; generation.current++ }
    void apiClient.feature('previewDouyuMute', { accountId: account.id, room }).then((result) => {
      if (!live || mine !== generation.current) return
      setPermissionFailure(result.ok ? null : result)
      setPermission(result.ok ? result.value : { allowed: false, code: 'request-failed', message: result.message })
    }).catch(caught => {
      if (!live || mine !== generation.current) return
      setPermissionFailure(caught)
      setPermission({ allowed: false, code: 'request-failed', message: '无法确认管理权限' })
    })
    return () => { live = false; generation.current++ }
  }, [account?.id, account?.loggedIn, room])

  const submit = async (): Promise<void> => {
    if (!account?.loggedIn || !permission?.allowed || submitted.current || busy || outcome) return
    submitted.current = true
    const mine = generation.current
    setBusy(true)
    let result: Awaited<ReturnType<typeof apiClient.feature<'muteDouyuUser'>>> | ({ ok: false } & DisplayError)
    try {
      result = await apiClient.feature('muteDouyuUser', { accountId: account.id, room, username: message.user, minutes })
    } catch (caught) {
      result = { ok: false as const, ...displayError(caught, '禁言结果未确认') }
    }
    if (mine !== generation.current) return
    setOutcomeFailure(result.ok ? null : result)
    setOutcome(result.ok ? result.value : { status: 'failed', code: 'request-failed', message: result.message, submitted: false })
    setBusy(false)
  }

  return (
    <div className="sheet-body">
      <dl className="facts">
        <dt>房间</dt><dd className="num">{room}</dd>
        <dt>账号</dt><dd>{account?.label ?? '未设置'}</dd>
        <dt>用户</dt><dd>{message.user}</dd>
      </dl>
      {!account?.loggedIn ? <p className="form-error"><ErrorText error="请先登录斗鱼账号并设为当前账号" /></p>
        : permission === null ? <p className="muted">正在向斗鱼确认管理权限…</p>
          : !permission.allowed ? <p className="form-error" role="alert"><ErrorText error={permissionFailure ?? permission} message={permission.message} /></p> : (
            <>
              <label className="field-row">
                <span>时长</span>
                <select value={minutes} disabled={busy || !!outcome} aria-label="禁言时长"
                  onChange={(event) => setMinutes(Number(event.target.value))}>
                  {MUTE_MINUTES.map((value) => <option key={value} value={value}>{MINUTE_LABEL(value)}</option>)}
                </select>
              </label>
              {!outcome && (
                <button type="button" className="btn-solid is-danger" disabled={busy} onClick={() => void submit()}>
                  {busy ? '正在提交…' : `确认禁言 ${MINUTE_LABEL(minutes)}`}
                </button>
              )}
            </>
          )}
      {outcome && <p className={outcome.status === 'succeeded' ? 'lane' : 'form-error'} role="status">{outcome.status === 'succeeded' ? outcome.message : <ErrorText error={outcomeFailure ?? outcome} message={outcome.message} />}</p>}
    </div>
  )
}
