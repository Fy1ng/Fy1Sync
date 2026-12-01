/**
 * Dock control and native Popover panel for Peer Synchronization ("好友对时").
 *
 * Follows Studio visual rules: compact smoked-glass pill next to AutoAlign,
 * plain Chinese status copy, no algorithm jargon, no custom relay address UI in MVP,
 * and no automatic continuous playback-rate following in MVP.
 */

import { useEffect, useRef, useState } from 'react'
import type { Session } from '../app/session'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { loadPeerMatchMethod, loadSavedNickname, PeerSyncController, type PeerSyncControllerSnapshot } from '../sync/peerSyncController'
import type { PeerMatchMethod } from '../../sync-relay/protocol'
import type { MemberSyncEvaluation } from '../sync/peerSyncModel'
import { Icon, Popover, Segmented, Switch, usePopover } from './kit'

function createInitialPeerSyncSnapshot(session: Session): PeerSyncControllerSnapshot {
  const media = session.snapshot.media
  const dualLoaded = media.official.status === 'ready' && media.commentary.status === 'ready'
  return {
    connectionState: 'disconnected',
    inRoom: false,
    roomCode: null,
    memberId: null,
    hostId: null,
    isHost: false,
    nickname: loadSavedNickname(),
    clock: { calibrated: false, offsetMs: 0, bestRttMs: null, sampleCount: 0, lastCalibratedAt: null },
    calibrated: false,
    matching: false,
    matchMethod: loadPeerMatchMethod(),
    relaySupportsAudio: false,
    statusText: null,
    error: null,
    summary: {
      referenceMemberId: null,
      referenceContentTime: null,
      slowestMemberId: null,
      slowestContentTime: null,
      commonMaxContentTime: null,
      commonForwardMarginSec: 0,
      canAdvanceAll: false,
      members: [],
    },
    pendingWaitSeconds: null,
    localHasSource: session.peerReferenceRole() !== null,
    dualStreamNotAlignedHint: dualLoaded && !session.isPairAligned(),
    recentRemoteMarkAt: null,
    autoFollowEnabled: false,
    autoFollowPausedByUser: false,
    activeFollowRate: 1,
  }
}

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

  const [owned, setOwned] = useState<PeerSyncController | null>(null)
  const controller = injected ?? owned
  const [state, setState] = useState<PeerSyncControllerSnapshot>(() =>
    injected ? injected.snapshot : createInitialPeerSyncSnapshot(session),
  )
  const [nickDraft, setNickDraft] = useState(() =>
    injected ? injected.snapshot.nickname : state.nickname,
  )
  const [codeDraft, setCodeDraft] = useState('')
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Instantiate self-owned controller inside useEffect (never useMemo) so React <StrictMode>
  // mount -> cleanup -> remount cycles create a fresh live instance instead of reusing a disposed one.
  useEffect(() => {
    if (injected) {
      setOwned(null)
      return
    }
    const next = new PeerSyncController(session)
    setOwned(next)
    return () => {
      next.dispose()
      setOwned(prev => (prev === next ? null : prev))
    }
  }, [injected, session])

  useEffect(() => {
    if (!controller) return
    setState(controller.snapshot)
    return controller.subscribe(setState)
  }, [controller])

  useEffect(() => () => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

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
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1800)
    } catch { /* clipboard unavailable */ }
  }

  const handleCreate = async (): Promise<void> => {
    if (!controller) return
    const ok = await controller.createRoom(nickDraft)
    if (ok && controller.snapshot.roomCode) {
      void copyRoomCode(controller.snapshot.roomCode)
    }
  }

  const handleJoin = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!controller) return
    await controller.joinRoom(codeDraft, nickDraft)
  }

  const audio = state.matchMethod === 'audio'
  const unsupported = audio && state.inRoom && state.connectionState === 'connected' && !state.relaySupportsAudio
  const unsupportedSource = audio && state.inRoom && session.peerAudioUnavailable()
  const matchMethodControl = <>
    <Segmented<PeerMatchMethod> label="好友匹配方式" value={state.matchMethod}
      options={[{ value: 'frame-hash', label: '画面匹配' }, { value: 'audio', label: '音频匹配' }]}
      disabled={!controller} onChange={method => controller?.setMatchMethod(method)} />
    {audio && <p className="menu-meta">{unsupported
      ? '当前对时服务器尚未支持音频匹配，可切换至画面匹配。'
      : unsupportedSource ? '本机参考流没有可用于好友匹配的带时间戳音轨，可切换至画面匹配。'
        : '双方选择音频匹配后，通过房间交换参考流的频谱指纹。'}</p>}
  </>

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
                onChange={event => { setNickDraft(event.target.value); controller?.setNickname(event.target.value) }}
              />
            </label>

            {matchMethodControl}

            <button
              type="button"
              className="btn-solid peer-sync-full"
              disabled={!controller || state.connectionState === 'connecting'}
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
                disabled={!controller || state.connectionState === 'connecting' || codeDraft.trim().length < 6}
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
              <button type="button" className="btn-quiet small" onClick={() => void controller?.leaveRoom()}>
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
                        onClick={() => void controller?.setHost(member.memberId)}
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
                <button type="button" className="btn-quiet small" onClick={() => controller?.cancelWait()}>
                  取消等待
                </button>
              </div>
            ) : state.pendingWaitSeconds !== null ? (
              <div className="peer-sync-wait-box" role="status">
                <span>可暂停等待 {state.pendingWaitSeconds.toFixed(1)} 秒以对齐（弹幕不剧透）</span>
                <button type="button" className="btn-solid small" onClick={() => void controller?.confirmPauseWait()}>
                  开始等待
                </button>
              </div>
            ) : null}

            <div className="peer-sync-actions">
              <button
                type="button"
                className="btn-solid"
                disabled={!state.localHasSource || !state.calibrated}
                onClick={() => void controller?.alignToReference()}
              >
                立即对齐
              </button>
              {state.isHost && (
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={state.summary.slowestMemberId === null}
                  onClick={() => void controller?.alignAllToSlowest()}
                >
                  对齐最慢成员
                </button>
              )}
              {state.isHost && state.summary.canAdvanceAll && (
                <button
                  type="button"
                  className="btn-quiet"
                  onClick={() => void controller?.advanceAllToLatest()}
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
                  controller?.resumeAutoFollow()
                } else {
                  controller?.setAutoFollowEnabled(checked)
                }
              }}
            />

            <div className="menu-rule" />

            {matchMethodControl}
            <div className="peer-sync-tools">
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource || state.matching || unsupported || unsupportedSource}
                onClick={() => void controller?.recheckFingerprint()}
              >
                {audio ? (state.matching ? '匹配声音中…' : '音频复核') : (state.matching ? '匹配画面中…' : '画面复核')}
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource}
                onClick={() => void controller?.sendManualMark()}
                title="双方看到同一比赛瞬间同时点击即可标定"
              >
                {state.recentRemoteMarkAt ? '队友已打标 · 点击配对' : '打标对齐'}
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource}
                onClick={() => void controller?.nudgeRelative(-0.5)}
              >
                -0.5s
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={!state.localHasSource}
                onClick={() => void controller?.nudgeRelative(0.5)}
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
