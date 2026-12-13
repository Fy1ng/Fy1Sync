/**
 * Lining the two streams up.
 *
 * The controls describe the picture's position relative to the commentary, regardless
 * of which stream is held back to achieve it.
 *
 * Underneath, a positive offset holds the official picture back and a negative one holds
 * the commentary back (see Session.applyOffset).
 *
 * The strip along the top is a clapperboard's stripes. It runs while an alignment is in
 * progress and stops when it lands, which is the one piece of motion in the chrome.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { apiClient } from '../app/apiClient'
import { DEBUG_BUILD } from '../core/buildMode'
import { shortcutTitle } from '../app/shortcuts'
import type { PlaybackRecovery, Session, SessionSnapshot } from '../app/session'
import { MAX_OFFSET_SECONDS, resolveOffsetLimits, type OffsetLimit, type SourceRole } from '../core/types'
import { HoldButton, Icon, Popover, Segmented, Switch, usePopover } from './kit'
import { canAnimateElement, EASE_OUT, EASE_SPRING } from './motion'
import { NotificationRack, type PersistentNotice } from './NotificationCenter'
import { ErrorText } from '../ui/ErrorDetails'
import { useSourceLoader } from './sources'
import {
  AUTO_SWITCH_SENSITIVITY_OPTIONS,
  formatCompactSensitivitySummary,
} from './autoSwitchSensitivityUi'

const clampOffset = (value: number, limit: OffsetLimit = MAX_OFFSET_SECONDS): number => {
  const bounds = resolveOffsetLimits(limit)
  return Math.round(Math.min(bounds.official, Math.max(-bounds.commentary, value)) * 100) / 100
}

export const nudgeStepFor = (shift: boolean, small: number, large: number): number => shift ? small : large

function useNudgeModifier() {
  const [shift, setShift] = useState(false)
  const current = useRef(false)
  const update = useCallback((next: boolean) => { current.current = next; setShift(next) }, [])
  useEffect(() => {
    const change = (event: KeyboardEvent): void => update(event.shiftKey
      || (event.type === 'keydown' && (event.key === 'Shift' || event.code.startsWith('Shift'))))
    const reset = (): void => update(false)
    window.addEventListener('keydown', change)
    window.addEventListener('keyup', change)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keydown', change)
      window.removeEventListener('keyup', change)
      window.removeEventListener('blur', reset)
    }
  }, [update])
  return { shift, current, update }
}

type StripState = 'idle' | 'working' | 'locked' | 'short' | 'failed'

export function useNudge(): (direction: 'early' | 'late', size: number) => void {
  const session = useSession()
  // Holding a button steps faster than the session settles each offset, so build on a
  // running total rather than on the last value the session reported back.
  const pending = useRef<number | null>(null)
  const snapshot = useSessionSnapshot()
  useEffect(() => { pending.current = null }, [snapshot.requestedOffsetSeconds])
  return (direction, size) => {
    // An offset between two sides needs two sides; with one missing there is nothing to move.
    const media = session.snapshot.media
    if (media.official.status === 'empty' || media.commentary.status === 'empty') return
    const base = pending.current ?? session.snapshot.requestedOffsetSeconds
    // Commentary early → hold the commentary back (more negative). Late → hold the picture.
    const next = clampOffset(base + (direction === 'early' ? -size : size), session.snapshot.offsetLimits)
    if (next === base) return
    pending.current = next
    void session.applyOffset(next)
  }
}

export function SyncCapsule(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const nudge = useNudge()
  const modifier = useNudgeModifier()
  const editor = usePopover()
  const { settings, autoSync, offsetLimits } = snapshot
  const requested = snapshot.requestedOffsetSeconds
  const shortfall = requested - snapshot.offsetSeconds
  const incomplete = Math.abs(shortfall) > 0.05
  const bufferLimited = incomplete && snapshot.lastPlan?.limited === true && snapshot.lastPlan.limitReason === 'buffer-limit'
  const running = autoSync.phase !== 'idle' && autoSync.phase !== 'done' && autoSync.phase !== 'failed'
  const paired = snapshot.media.official.status !== 'empty' && snapshot.media.commentary.status !== 'empty'
  const step = nudgeStepFor(modifier.shift, settings.smallStepSeconds, settings.largeStepSeconds)
  const stepLabel = `${Number(step.toFixed(2))}s`
  const move = (direction: 'early' | 'late', keys?: { shiftKey: boolean }): void => {
    if (keys) modifier.update(keys.shiftKey)
    nudge(direction, nudgeStepFor(modifier.current.current, settings.smallStepSeconds, settings.largeStepSeconds))
  }

  const state: StripState = running || session.offsetBusy || snapshot.manualNudging || snapshot.liveSyncingForAlign ? 'working'
    : bufferLimited ? 'short'
      : incomplete || autoSync.phase === 'failed' ? 'failed'
        : autoSync.phase === 'done' && autoSync.authorized && autoSync.lastResult?.applied && !autoSync.lastResult.dryRun ? 'locked'
          : 'idle'

  const magnitude = Math.abs(requested)
  const caption = magnitude < 0.005 ? '未调整' : requested > 0 ? '画面延后' : '解说延后'
  const statusCaption = snapshot.manualNudging
    ? (Math.abs(shortfall) >= 0.05 ? `微调中… 剩 ${Math.abs(shortfall).toFixed(1)} 秒` : '微调中…')
    : autoSync.phase === 'applying' && autoSync.nudging
      ? '微调对齐中…'
      : state === 'short' ? `缓冲不足，还差 ${Math.abs(shortfall).toFixed(1)} 秒未调`
        : state === 'failed' && incomplete ? snapshot.lastPlan?.limitReason === 'not-ready'
          ? '片源未就绪，未完全调整' : `还差 ${Math.abs(shortfall).toFixed(1)} 秒未调`
          : state === 'locked' ? '已对齐' : caption

  const readoutRef = useRef<HTMLButtonElement | null>(null)
  const valueRef = useRef<HTMLSpanElement | null>(null)
  const valueAnimRef = useRef<Animation | null>(null)
  const readoutAnimRef = useRef<Animation | null>(null)
  const prevFeedbackRef = useRef({ requested, state })

  // Split transform feedback (.capsule-value) from background flash (.capsule-readout) so simultaneous
  // offset updates and alignment-lock confirmation never fight on the same property.
  useLayoutEffect(() => {
    const prev = prevFeedbackRef.current
    prevFeedbackRef.current = { requested, state }
    const offsetChanged = Math.abs(requested - prev.requested) >= 0.005
    const justLocked = state === 'locked' && prev.state !== 'locked'
    if (!offsetChanged && !justLocked) return

    const valueNode = valueRef.current
    if (valueNode && canAnimateElement(valueNode)) {
      valueAnimRef.current?.cancel()
      if (justLocked) {
        valueAnimRef.current = valueNode.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(1.08)', offset: 0.42 },
            { transform: 'scale(1)' },
          ],
          { duration: 340, easing: EASE_SPRING },
        )
      } else {
        const dir = requested > prev.requested ? -1 : 1
        valueAnimRef.current = valueNode.animate(
          [
            { transform: `translateX(${dir * 4}px) scale(1.06)` },
            { transform: 'translateX(0) scale(1)' },
          ],
          { duration: 180, easing: EASE_SPRING },
        )
      }
      const active = valueAnimRef.current
      const clear = (): void => { if (valueAnimRef.current === active) valueAnimRef.current = null }
      active.onfinish = clear
      active.oncancel = clear
    }

    const readoutNode = readoutRef.current
    if (readoutNode && canAnimateElement(readoutNode)) {
      readoutAnimRef.current?.cancel()
      readoutAnimRef.current = readoutNode.animate(
        [
          { backgroundColor: justLocked ? 'rgba(111, 211, 168, 0.24)' : 'rgba(255, 255, 255, 0.14)' },
          { backgroundColor: 'rgba(255, 255, 255, 0)' },
        ],
        { duration: justLocked ? 380 : 240, easing: EASE_OUT },
      )
      const active = readoutAnimRef.current
      const clear = (): void => { if (readoutAnimRef.current === active) readoutAnimRef.current = null }
      active.onfinish = clear
      active.oncancel = clear
    }
  }, [requested, state])

  useEffect(() => () => {
    valueAnimRef.current?.cancel()
    readoutAnimRef.current?.cancel()
  }, [])

  return (
    <div className="capsule" data-state={state} role="group" aria-label="对齐">
      <span className="capsule-strip" aria-hidden="true" />
      <HoldButton
        className="capsule-nudge"
        label="回退画面"
        title={`${shortcutTitle(`回退画面 ${stepLabel}`, settings.shortcuts.nudgeBack, settings.shortcutsEnabled)}；按住 Shift 微调，长按连调`}
        disabled={!paired || requested >= offsetLimits.official}
        onPointerEnter={event => modifier.update(event.shiftKey)}
        onStep={(_held, keys) => move('late', keys)}
      >
        <span className="capsule-nudge-main" aria-hidden="true">
          <Icon name="back" />
          <span className="capsule-nudge-copy">
            <span className="capsule-nudge-label">回退画面</span>
            <span className="capsule-nudge-step" data-fine={modifier.shift || undefined}><span className="capsule-nudge-value">{stepLabel}</span></span>
          </span>
        </span>
      </HoldButton>

      <div className="capsule-readout-wrap">
        <button ref={readoutRef} type="button" className="capsule-readout" {...editor.trigger} disabled={!paired}
          aria-label={`${caption} ${magnitude.toFixed(1)} 秒，点击输入`}>
          <span ref={valueRef} className="capsule-value">{magnitude.toFixed(1)}</span>
          <span className="capsule-caption">{statusCaption}</span>
        </button>
        <Popover {...editor.popover} className="offset-editor" label="输入画面偏移">
          <OffsetEditor value={requested} limits={offsetLimits} onDone={editor.close} />
        </Popover>
      </div>

      <HoldButton
        className="capsule-nudge"
        label="回退解说"
        title={`${shortcutTitle(`回退解说 ${stepLabel}`, settings.shortcuts.nudgeForward, settings.shortcutsEnabled)}；按住 Shift 微调，长按连调`}
        disabled={!paired || requested <= -offsetLimits.commentary}
        onPointerEnter={event => modifier.update(event.shiftKey)}
        onStep={(_held, keys) => move('early', keys)}
      >
        <span className="capsule-nudge-main" aria-hidden="true">
          <span className="capsule-nudge-copy">
            <span className="capsule-nudge-label">回退解说</span>
            <span className="capsule-nudge-step" data-fine={modifier.shift || undefined}><span className="capsule-nudge-value">{stepLabel}</span></span>
          </span>
          <Icon name="forward" />
        </span>
      </HoldButton>
    </div>
  )
}

/** An exact alignment offset: which stream waits and by how many seconds. */
function OffsetEditor({
  value,
  limits,
  onDone,
}: {
  value: number
  limits: Record<SourceRole, number>
  onDone: () => void
}): React.ReactNode {
  const session = useSession()
  const [side, setSide] = useState<SourceRole>(value >= 0 ? 'official' : 'commentary')
  const [text, setText] = useState(value === 0 ? '' : Math.abs(value).toFixed(2).replace(/\.?0+$/, ''))
  const input = useRef<HTMLInputElement | null>(null)
  useEffect(() => { input.current?.select() }, [])
  const maxForSide = side === 'official' ? limits.official : limits.commentary
  const seconds = Number(text.replace('，', '.').trim() || '0')
  const valid = Number.isFinite(seconds) && seconds >= 0 && seconds <= maxForSide

  const stepDraft = (delta: number): void => {
    const base = valid ? seconds : 0
    const next = clampOffset((side === 'official' ? base : -base) + (side === 'official' ? delta : -delta), limits)
    const nextSide: SourceRole = next === 0 ? side : next > 0 ? 'official' : 'commentary'
    const abs = Math.abs(next)
    setSide(nextSide)
    setText(abs === 0 ? '0' : abs.toFixed(2).replace(/\.?0+$/, ''))
  }

  const apply = (): void => {
    if (!valid) return
    void session.applyOffset(clampOffset(side === 'official' ? seconds : -seconds, limits))
    onDone()
  }

  return (
    <form onSubmit={(event) => { event.preventDefault(); apply() }} className="offset-form">
      <Segmented label="画面偏移方向" value={side} onChange={setSide}
        options={[{ value: 'official', label: '画面延后' }, { value: 'commentary', label: '解说延后' }]} />
      <p className="muted offset-hint">哪边快了就延后哪边</p>
      <label className="offset-seconds">
        <input ref={input} inputMode="decimal" value={text} aria-label="秒数" aria-invalid={!valid}
          placeholder="0" onChange={(event) => setText(event.target.value)} />
        <span>秒</span>
      </label>
      <div className="offset-quick" role="group" aria-label="快捷步进">
        {([-5, -0.5, 0.5, 5] as const).map((delta) => (
          <button key={delta} type="button" className="btn-quiet small" onClick={() => stepDraft(delta)}>
            {delta > 0 ? `+${delta}s` : `${delta}s`}
          </button>
        ))}
      </div>
      {!valid && <p className="form-error">请输入 0 到 {maxForSide} 之间的数值</p>}
      <div className="row-end">
        <button type="button" className="btn-quiet" onClick={() => { void session.resetOffset(); onDone() }}>清零</button>
        <button type="submit" className="btn-solid" disabled={!valid}>应用</button>
      </div>
    </form>
  )
}

export function startAutoAlign(session: Session): void {
  if (!session.snapshot.autoSync.ready || session.snapshot.liveSyncingForAlign) return
  void session.syncNow()
}

export function MatchMethodSelect(): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  return <Segmented<typeof settings.recognitionMode> label="匹配方式" value={settings.recognitionMode}
    options={[{ value: 'frame-hash', label: '画面指纹' }, { value: 'audio', label: '音频匹配' }]}
    onChange={recognitionMode => session.updateSettings({ recognitionMode })} />
}

export function AutoAlign({
  onOpenFrameSettings,
  onOpenAlignSettings,
}: {
  onOpenFrameSettings?: () => void
  onOpenAlignSettings?: () => void
} = {}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const menu = usePopover()
  const { autoSync, settings } = snapshot
  const running = autoSync.phase !== 'idle' && autoSync.phase !== 'done' && autoSync.phase !== 'failed'
  const activeRun = running || snapshot.liveSyncingForAlign
  const busy = activeRun || session.offsetBusy
  const bothReady = autoSync.ready
  const audio = settings.recognitionMode === 'audio'
  const phase = audio && autoSync.phase === 'sampling' ? '寻找共同声音…' : PHASE[autoSync.phase]
  const result = running ? null : autoSync.lastResult
  const tracking = !running && audio && autoSync.tracking
  const retry = !!result?.failure && !result.dryRun && !tracking
  const waitSeconds = !busy && bothReady && settings.autoSyncEnabled && autoSync.authorized && (!audio || retry)
    ? autoSync.nextRunInSeconds : null
  const nextAction = audio ? '重试音频匹配' : '复查画面'
  const status = running ? phase : tracking ? '已锁定，持续跟踪' : result?.failure ? '本次匹配未完成'
    : result?.dryRun ? '仅测量，未调整' : result?.divergence != null ? '上次复核通过' : session.frameSyncStatus

  return (
    <div className="align">
      {activeRun ? (
        <button type="button" className="align-main is-running" onClick={() => session.cancelAutoSync()}
          title={autoSync.phase === 'applying' && autoSync.holdingRole
            ? `正在暂缓${autoSync.holdingRole === 'official' ? '画面' : '解说'}以等待另一路追平，点击停止`
            : autoSync.phase === 'applying' && autoSync.nudging
              ? '正在微调播放速度对齐，点击停止'
              : '停止对齐'}>
          <span className="align-phase">
            {snapshot.liveSyncingForAlign
              ? '追新中…'
              : autoSync.phase === 'applying' && autoSync.holdingRole
                ? (autoSync.holdingRole === 'official' ? '暂停画面对齐中…' : '暂停解说对齐中…')
                : autoSync.phase === 'applying' && autoSync.nudging
                  ? '微调中…'
                  : phase}
          </span>
          <Icon name="close" />
        </button>
      ) : (
        <button type="button" className="align-main" disabled={busy || !bothReady} onClick={() => startAutoAlign(session)}
          title={bothReady ? shortcutTitle('自动对齐', settings.shortcuts.autoAlign, settings.shortcutsEnabled) : '等待两路播放和缓冲就绪'}>
          {bothReady ? '自动对齐' : '准备中'}
        </button>
      )}
      <button type="button" className="align-more" {...menu.trigger} aria-label="对齐选项"
        data-attention={!autoSync.authorized && settings.autoSyncEnabled ? 'true' : undefined}>
        <Icon name="chevron" />
      </button>
      <Popover {...menu.popover} className="align-menu" label="对齐选项">
        <MatchMethodSelect />
        <Switch label="比赛中保持对齐"
          detail={waitSeconds !== null
            ? (waitSeconds > 0 ? `${waitSeconds} 秒后${nextAction}` : `等待${nextAction}`)
            : audio ? '锁定后自动纠正漂移' : undefined}
          checked={settings.autoSyncEnabled} onChange={(checked) => session.setAutoSyncEnabled(checked)} />
        {!audio && settings.autoSyncEnabled && (
          <Segmented label="画面复查间隔" value={settings.autoSyncIntervalSeconds}
            onChange={(seconds) => session.setAutoSyncInterval(seconds)}
            options={[15, 30, 60, 120].map((seconds) => ({ value: seconds, label: seconds < 60 ? `${seconds} 秒` : `${seconds / 60} 分钟` }))} />
        )}
        {settings.autoSyncEnabled && !autoSync.authorized && (
          <p className="note-warn">已手动调整，自动对齐已暂停。点击「自动对齐」恢复。</p>
        )}
        {audio ? (
          <Switch label="画面不一致时自动切解说"
            detail="音频匹配模式下已暂停，切回「画面指纹」自动恢复"
            checked={false}
            disabled
            onChange={() => {}} />
        ) : (
          <>
            <Switch label="画面不一致时自动切解说"
              checked={settings.autoSwitchCommentary}
              onChange={(checked) => session.setAutoSwitchCommentary(checked)} />
            {settings.autoSwitchCommentary && (
              <div className="align-sensitivity">
                <Segmented
                  label="切换灵敏度"
                  value={settings.autoSwitchSensitivity.preset}
                  onChange={(preset) => session.updateSettings({ autoSwitchSensitivity: { preset } })}
                  options={AUTO_SWITCH_SENSITIVITY_OPTIONS}
                />
                <div className="align-sensitivity-meta">
                  <span>{formatCompactSensitivitySummary(settings.autoSwitchSensitivity, settings.autoSwitchBackToOfficial)}</span>
                  {settings.autoSwitchSensitivity.preset === 'custom' && onOpenAlignSettings && (
                    <button
                      type="button"
                      className="btn-quiet small"
                      onClick={() => { menu.close(); onOpenAlignSettings() }}
                    >
                      微调参数
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
        <Switch label="显示手动调整按钮"
          detail="关闭后仅隐藏底栏按钮，仍可用快捷键"
          checked={settings.showManualAdjustControls}
          onChange={(checked) => session.updateSettings({ showManualAdjustControls: checked })} />

        <div className="menu-rule" />
        <div className="align-status menu-meta" role="status" data-tracking={tracking ? 'true' : undefined}>
          <strong>{status}</strong>
          {result?.failure && <p><ErrorText error={result.failure} /></p>}
          {result?.phase === 'done' && result.divergence != null && (
            <p>上次复核剩余偏差 {result.divergence.toFixed(2)} 秒</p>
          )}
          {result?.dryRun && result.estimate && (
            <p>测量时两路相差 {Math.abs(result.estimate.residualSeconds).toFixed(2)} 秒</p>
          )}
          {!audio && result?.estimate && !result.dryRun && <p>上次测得偏差 {result.estimate.totalOffsetSeconds.toFixed(2)} 秒</p>}
          {!running && !result && !tracking && <p>{audio
            ? '两路需有共同的游戏音效、现场声或节目原声' : '两路需有相同视角，可在「画面匹配」设置中调整范围'}</p>}
        </div>
        {(DEBUG_BUILD || (!audio && onOpenFrameSettings)) && (
          <div className="row-split">
            {DEBUG_BUILD && (
              <button type="button" className="btn-quiet" disabled={busy || !bothReady} onClick={() => void session.measureOnce()}>
                仅测量
              </button>
            )}
            {DEBUG_BUILD && audio && (
              <button type="button" className="btn-quiet" onClick={async () => {
                menu.close()
                const opened = await apiClient.openAudioMonitor()
                if (!opened.ok) session.notice('error', opened.message)
              }}>音频匹配监视器</button>
            )}
            {!audio && onOpenFrameSettings && (
              <button type="button" className="btn-quiet" onClick={() => { menu.close(); onOpenFrameSettings() }}>
                调整匹配区域
              </button>
            )}
          </div>
        )}
      </Popover>
    </div>
  )
}

const PHASE: Record<string, string> = {
  sampling: '匹配画面…',
  estimating: '计算中…',
  applying: '调整中…',
  verifying: '复核中…',
}

export function buildHuyaFallbackNotice(
  prompt: SessionSnapshot['huyaFallbackPrompt'],
  {
    busy,
    onAccept,
    onDismiss,
  }: {
    busy: boolean
    onAccept: () => void
    onDismiss: () => void
  },
): PersistentNotice | null {
  if (!prompt) return null
  return {
    id: 'huya-fallback',
    kind: 'warn',
    role: 'status',
    ariaLabel: '切换虎牙官方流提示',
    text: `当前代理观看较卡，是否切换至虎牙官方流（${prompt.nickname}）？`,
    dismissLabel: '关闭切换提示',
    dismissDisabled: busy,
    onDismiss,
    actions: [
      { label: '切换虎牙官方流', tone: 'solid', disabled: busy, onClick: onAccept },
      { label: '暂不切换', tone: 'quiet', disabled: busy, onClick: onDismiss },
    ],
  }
}

export function buildPlaybackRecoveryNotice(
  recovery: PlaybackRecovery | null,
  {
    busy,
    ready,
    onAutoAlign,
    onSyncLiveAndAlign,
    onDismiss,
  }: {
    busy: boolean
    ready: boolean
    onAutoAlign: () => void
    onSyncLiveAndAlign: () => void
    onDismiss: () => void
  },
): PersistentNotice | null {
  if (!recovery) return null
  if (recovery.kind === 'align-live-lag') {
    const caughtUp = recovery.behindSeconds <= 0
    const behindRounded = Math.max(1, Math.round(recovery.behindSeconds))
    const limit = Math.round(recovery.limitSeconds ?? MAX_OFFSET_SECONDS)
    const text = caughtUp
      ? recovery.reason === 'buffer-limit'
        ? '已同步到最新直播进度，但本地缓冲仍不足以完成对齐，请稍后重新对齐'
        : recovery.reason === 'offset-out-of-range'
          ? (recovery.gapSeconds !== null
              ? `已同步到最新直播进度，但两路仍相差约 ${Math.round(recovery.gapSeconds)} 秒（超出 ${limit} 秒），请稍后重新对齐`
              : `已同步到最新直播进度，但两路偏差仍超出 ${limit} 秒，请稍后重新对齐`)
          : recovery.reason === 'no-match'
            ? '已同步到最新直播进度，但画面暂未匹配成功，请稍后重新对齐'
            : '已同步到最新直播进度，但本次自动对齐未完成，请稍后重新对齐'
      : recovery.reason === 'offset-out-of-range'
        ? (recovery.gapSeconds !== null
            ? `两路相差约 ${Math.round(recovery.gapSeconds)} 秒，直播进度落后约 ${behindRounded} 秒，建议先追新再对齐`
            : `两路偏差超出 ${limit} 秒，直播进度落后约 ${behindRounded} 秒，建议先追新再对齐`)
        : recovery.reason === 'buffer-limit'
          ? `缓冲不足且直播进度落后约 ${behindRounded} 秒，建议先追新再对齐`
          : `暂未找到共同画面，直播进度落后约 ${behindRounded} 秒，建议先追新再对齐`
    return {
      id: 'playback-recovery',
      kind: 'warn',
      role: 'status',
      ariaLabel: '同步恢复提示',
      announceKey: `align-live-lag:${caughtUp ? 'caught-up' : 'lag'}:${recovery.reason}`,
      text,
      dismissLabel: '关闭同步恢复提示',
      dismissDisabled: busy,
      onDismiss,
      actions: [
        { label: caughtUp ? '重新对齐' : '追新并重新对齐', tone: 'solid', disabled: busy || !ready, onClick: onSyncLiveAndAlign },
        { label: '暂不处理', tone: 'quiet', disabled: busy, onClick: onDismiss },
      ],
    }
  }
  const hasLag = recovery.behindSeconds !== undefined && Number.isFinite(recovery.behindSeconds) && recovery.behindSeconds >= 1.5
  const behindRounded = hasLag ? Math.max(1, Math.round(recovery.behindSeconds!)) : null
  const text = recovery.kind === 'reconnect'
    ? (behindRounded !== null
        ? `重新连接后直播进度落后约 ${behindRounded} 秒，两路可能错开了`
        : '重新连接后，两路可能错开了')
    : (behindRounded !== null
        ? `画面刚卡顿，直播进度落后约 ${behindRounded} 秒，两路可能错开了约 ${recovery.driftSeconds?.toFixed(1)} 秒`
        : `画面刚卡顿，两路可能错开了约 ${recovery.driftSeconds?.toFixed(1)} 秒`)
  return {
    id: 'playback-recovery',
    kind: 'warn',
    role: 'status',
    ariaLabel: '同步恢复提示',
    announceKey: hasLag ? `${recovery.kind}:lag` : recovery.kind,
    text,
    dismissLabel: '关闭同步恢复提示',
    dismissDisabled: busy,
    onDismiss,
    actions: hasLag
      ? [
          { label: '重新对齐', tone: 'solid', disabled: busy || !ready, onClick: onAutoAlign },
          { label: '追新并重新对齐', tone: 'quiet', disabled: busy || !ready, onClick: onSyncLiveAndAlign },
        ]
      : [
          { label: '重新对齐', tone: 'solid', disabled: busy || !ready, onClick: onAutoAlign },
        ],
  }
}

export function HuyaFallbackPrompt(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const prompt = snapshot.huyaFallbackPrompt
  const notice = buildHuyaFallbackNotice(prompt, {
    busy: prompt ? (loader.state[prompt.role].busy || snapshot.qualityBusy[prompt.role]) : false,
    onAccept: () => {
      if (!prompt) return
      session.acceptHuyaFallbackPrompt()
      void loader.loadInput(prompt.role, prompt.url, 'huya')
    },
    onDismiss: () => session.dismissHuyaFallbackPrompt(),
  })
  return notice ? <NotificationRack persistentNotices={[notice]} /> : null
}

export function PlaybackRecoveryPrompt(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const notice = buildPlaybackRecoveryNotice(snapshot.playbackRecovery, {
    busy: session.autoSync.isRunning || session.offsetBusy || snapshot.liveSyncingForAlign,
    ready: snapshot.autoSync.ready,
    onAutoAlign: () => startAutoAlign(session),
    onSyncLiveAndAlign: () => { void session.syncLiveAndAlign() },
    onDismiss: () => session.dismissPlaybackRecovery(),
  })
  return notice ? <NotificationRack persistentNotices={[notice]} /> : null
}
