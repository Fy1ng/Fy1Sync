/**
 * Dock control and native Popover panel for Peer Synchronization ("好友对时").
 *
 * Follows Studio visual rules: compact smoked-glass pill next to AutoAlign,
 * plain Chinese status copy, no algorithm jargon, no custom relay address UI in MVP,
 * and no automatic continuous playback-rate following in MVP.
 */

import { useEffect, useMemo, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { PeerSyncController, type PeerSyncControllerSnapshot } from '../sync/peerSyncController'
import type { MemberSyncEvaluation } from '../sync/peerSyncModel'
import { Icon, Popover, Switch, usePopover } from './kit'

function formatLead(member: MemberSyncEvaluation): string {
  switch (member.status) {
    case 'aligned': return '已对齐'
    case 'ahead': return `快 ${Math.abs(member.leadSeconds ?? 0).toFixed(1)} 秒`
    case 'behind': return `慢 ${Math.abs(member.leadSeconds ?? 0).toFixed(1)} 秒`
    case 'paused': return '已暂停'
    case 'uncalibrated': return '待标定'
    case 'stale': return '连接超时'
    case 'offline': return '重连中'
  }
}

export function PeerSyncControl({ controller: injected }: { controller?: PeerSyncController } = {}): React.ReactNode {
  const session = useSession()
  const sessionSnap = useSessionSnapshot()
  const pop = usePopover()

  const owned = useMemo(() => injected ?? new PeerSyncController(session), [injected, session])
  const [state, setState] = useState<PeerSyncControllerSnapshot>(() => owned.snapshot)
  const [nickDraft, setNickDraft] = useState(() => owned.snapshot.nickname)
  const [codeDraft, setCodeDraft] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setState(owned.snapshot)
    return owned.subscribe(setState)
  }, [owned])

  useEffect(() => {
    if (injected) return
    return () => owned.dispose()
  }, [injected, owned])

  const selfEval = state.summary.members.find(m => m.isSelf)
  const pillState = !state.inRoom
    ? 'idle'
    : state.connectionState === 'incompatible' || state.connectionState === 'error'
      ? 'error'
      : selfEval?.status === 'aligned'
        ? 'aligned'
        : 'active'

  const pillLabel = !state.inRoom
    ? '好友对时'
    : sessionSnap.peerWait
      ? `等待 ${Math.ceil(sessionSnap.peerWait.remainingSeconds)}s`
      : selfEval?.status === 'aligned'
        ? `好友 ${state.summary.members.length} · 已对齐`
        : selfEval && (selfEval.status === 'ahead' || selfEval.status === 'behind')
          ? `好友 ${state.summary.members.length} · ${selfEval.status === 'ahead' ? '快' : '慢'} ${Math.abs(selfEval.leadSeconds ?? 0).toFixed(1)}s`
          : `好友 ${state.summary.members.length}`

  const copyRoomCode = async (code: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard unavailable */ }
  }

  const handleCreate = async (): Promise<void> => {
    const ok = await owned.createRoom(nickDraft)
    if (ok && owned.snapshot.roomCode) {
      void copyRoomCode(owned.snapshot.roomCode)
    }
  }

  const handleJoin = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    await owned.joinRoom(codeDraft, nickDraft)
  }

  return (
    <div className="peer-sync">
      <button
        type="button"
        className="peer-sync-trigger"
        data-state={pillState}
        {...pop.trigger}
        title="好友同步对时"
      >
        <Icon name="users" />
        <span className="peer-sync-label">{pillLabel}</span>
      </button>

      <Popover {...pop.popover} className="peer-sync-pop" label="好友同步对时">
        {!state.inRoom ? (
          <div className="peer-sync-lobby">
            <div className="peer-sync-head">
              <strong>好友同步对时</strong>
              <span className="muted">免登录 · 房间码加入</span>
            </div>

            <label className="peer-sync-field">
              <span>昵称</span>
              <input
                value={nickDraft}
                maxLength={24}
                placeholder="输入房间昵称"
                onChange={event => { setNickDraft(event.target.value); owned.setNickname(event.target.value) }}
              />
            </label>

            <button
              type="button"
              className="btn-solid peer-sync-full"
              disabled={state.connectionState === 'connecting'}
              onClick={() => void handleCreate()}
            >
              {state.connectionState === 'connecting' ? '正在连接…' : '创建对时房间'}
            </button>

            <div className="menu-rule" />

            <form className="peer-sync-join" onSubmit={event => void handleJoin(event)}>
              <input
                value={codeDraft}
                maxLength={8}
                placeholder="输入 6 位房间码"
                aria-label="房间码"
                onChange={event => setCodeDraft(event.target.value.toUpperCase())}
              />
              <button
                type="submit"
                className="btn-quiet"
                disabled={state.connectionState === 'connecting' || codeDraft.trim().length < 6}
              >
                加入
              </button>
            </form>

            {state.error && <p className="form-error">{state.error}</p>}
            {state.statusText && !state.error && <p className="menu-meta">{state.statusText}</p>}
          </div>
        ) : (
          <div className="peer-sync-room">
            <div className="peer-sync-head">
              <div className="peer-sync-code-wrap">
                <span className="peer-sync-code">{state.roomCode}</span>
                <button
                  type="button"
                  className="btn-quiet small"
                  onClick={() => state.roomCode && void copyRoomCode(state.roomCode)}
                >
                  {copied ? '已复制' : '复制码'}
                </button>
              </div>
              <button type="button" className="btn-quiet small" onClick={() => void owned.leaveRoom()}>
                离开
              </button>
            </div>

            {state.dualStreamNotAlignedHint && (
              <p className="note-warn">建议先用中间「自动对齐」对齐本机画面与解说，再与好友对时</p>
            )}
            {!state.localHasSource && (
              <p className="menu-meta">请先载入一路或两路直播画面开始对时</p>
            )}

            <ul className="peer-sync-members" aria-label="房间成员">
              {state.summary.members.map(member => (
                <li key={member.memberId} className="peer-sync-member" data-status={member.status}>
                  <span className="peer-sync-member-name">
                    {member.nickname}
                    {member.isSelf && <em className="peer-sync-tag">我</em>}
                    {member.isHost && <em className="peer-sync-tag is-host">基准</em>}
                  </span>
                  <span className="peer-sync-member-state">
                    <span>{formatLead(member)}</span>
                    {state.isHost && !member.isHost && member.connected && (
                      <button
                        type="button"
                        className="btn-quiet small"
                        onClick={() => void owned.setHost(member.memberId)}
                      >
                        设为基准
                      </button>
                    )}
                  </span>
                </li>
              ))}
            </ul>

            {sessionSnap.peerWait ? (
              <div className="peer-sync-wait-box" role="status">
                <span>防剧透等待中：剩余 {Math.ceil(sessionSnap.peerWait.remainingSeconds)} 秒</span>
                <button type="button" className="btn-quiet small" onClick={() => owned.cancelWait()}>
                  取消等待
                </button>
              </div>
            ) : state.pendingWaitSeconds !== null ? (
              <div className="peer-sync-wait-box" role="status">
                <span>可暂停等待 {state.pendingWaitSeconds.toFixed(1)} 秒以对齐（弹幕不剧透）</span>
                <button type="button" className="btn-solid small" onClick={() => void owned.confirmPauseWait()}>
                  开始等待
                </button>
              </div>
            ) : null}

            <div className="peer-sync-actions">
              <button
                type="button"
                className="btn-solid"
                disabled={!state.localHasSource || !state.calibrated}
                onClick={() => void owned.alignToReference()}
              >
                立即对齐
              </button>
              {state.isHost && (
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={state.summary.slowestMemberId === null}
                  onClick={() => void owned.alignAllToSlowest()}
                >
                  对齐最慢成员
                </button>
              )}
              {state.isHost && state.summary.canAdvanceAll && (
                <button
                  type="button"
                  className="btn-quiet"
                  onClick={() => void owned.advanceAllToLatest()}
                >
                  全员追最新 (+{Math.max(0.5, Math.floor((state.summary.commonForwardMarginSec - 0.3) * 10) / 10).toFixed(1)}s)
                </button>
              )}
            </div>

            <div className="menu-rule" />

            <Switch
              label="自动跟随"
              detail={
                !state.autoFollowEnabled
                  ? '偏差 0.5–3 秒时温和微调速率跟上基准'
                  : state.autoFollowPausedByUser
                    ? '已手动调整播放，跟随已暂停'
                    : state.activeFollowRate !== 1
                      ? `当前微调速率 ${state.activeFollowRate.toFixed(2)}x`
                      : '已开启，正在跟随房间基准'
              }
              checked={state.autoFollowEnabled && !state.autoFollowPausedByUser}
              onChange={checked => {
                if (checked && state.autoFollowEnabled && state.autoFollowPausedByUser) {
                  owned.resumeAutoFollow()
                } else {
                  owned.setAutoFollowEnabled(checked)
                }
              }}
            />

            <div className="menu-rule" />

            <div className="peer-sync-tools">
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource || state.matching}
                onClick={() => void owned.recheckFingerprint()}
              >
                {state.matching ? '匹配画面中…' : '画面复核'}
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource}
                onClick={() => void owned.sendManualMark()}
                title="双方看到同一比赛瞬间同时点击即可标定"
              >
                {state.recentRemoteMarkAt ? '队友已打标 · 点击配对' : '打标对齐'}
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource}
                onClick={() => void owned.nudgeRelative(-0.5)}
              >
                -0.5s
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource}
                onClick={() => void owned.nudgeRelative(0.5)}
              >
                +0.5s
              </button>
            </div>

            {state.error && <p className="form-error">{state.error}</p>}
            {state.statusText && !state.error && <p className="menu-meta" role="status">{state.statusText}</p>}
          </div>
        )}
      </Popover>
    </div>
  )
}
