/**
 * DouyuEx floating panel anchored above the player bottom dock.
 * Mirrors Fy1Sync's DanmakuPanel (`float-panel`) grammar: non-modal frosted glass card,
 * light-dismiss on outside click / Escape, horizontal sliding tabs (一键签到 / 一键续牌 / 扩展功能).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  QUICK_SIGN_KINDS,
  QUICK_SIGN_LABEL,
  ROOM_SCOPED_QUICK_SIGN_KINDS,
  type QuickSignItemState,
} from '../shared/quickSignTypes'
import type { DouyuRenewalPlan, DouyuRenewalResult, DouyuRenewalTargetPage } from '../backend/renewalTypes'
import { hostUi, pluginInvoke, type DouyuTaskKind, type DouyuTaskView } from './hostBridge'
import { PokeballIcon } from './PokeballIcon'
import { useQuickSign } from './quickSignState'

type PanelTab = 'sign' | 'renewal' | 'extensions'

const PANEL_TABS: ReadonlyArray<{ id: PanelTab; label: string }> = [
  { id: 'sign', label: '一键签到' },
  { id: 'renewal', label: '一键续牌' },
  { id: 'extensions', label: '扩展功能' },
]

const SIGN_STATE_LABEL: Record<QuickSignItemState, string> = {
  pending: '等待',
  running: '进行中',
  succeeded: '完成',
  skipped: '跳过',
  'waiting-user': '待处理',
  failed: '失败',
  cancelled: '已停止',
}

const EXTENSION_SPECS: ReadonlyArray<{ kind: DouyuTaskKind; title: string; detail: string; openLabel: string }> = [
  { kind: 'auto-fish', title: '自动钓鱼', detail: '仅用免费鱼饵，遇验证自动暂停', openLabel: '打开官方钓鱼' },
  { kind: 'gift-packet', title: '自动抢礼物红包', detail: '不自动关注或送礼获取资格', openLabel: '打开官方房间' },
  { kind: 'treasure-box', title: '半自动抢宝箱', detail: '仅领普通宝箱，遇验证码暂停', openLabel: '打开官方页面' },
]

const MAX_RENEWAL_ROOMS = 20

const isTaskActive = (task: DouyuTaskView | undefined): boolean =>
  Boolean(task && (task.status === 'queued' || task.status === 'running' || task.nextRunAt !== null))

const taskStatusLabel = (task: DouyuTaskView | undefined): string => {
  if (!task) return '未开启'
  switch (task.status) {
    case 'running': return '运行中'
    case 'queued': return '排队中'
    case 'waiting-user': return '需官方验证'
    case 'failed': return '失败'
    case 'succeeded': return '已完成'
    case 'paused':
    case 'stopped':
    default: return '已暂停'
  }
}

export function DouyuExPanel({
  room,
  onClose,
  onOpenSettings,
  onBusyChange,
}: {
  room: string | null
  onClose: () => void
  onOpenSettings: (subTab?: string) => void
  onBusyChange?: (busy: boolean) => void
}): React.ReactNode {
  const { Icon, useSlidingIndicator, motion, useDouyu, accountName } = hostUi()
  const { applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, EASE_OUT, scheduleSlotGhost } = motion
  const data = useDouyu()
  const active = data.active
  const loggedIn = Boolean(active?.login.loggedIn)
  const ready = loggedIn && !data.accountsBusy

  const [tab, setTab] = useState<PanelTab>('sign')
  const [renewalBusy, setRenewalBusy] = useState(false)
  const panelRef = useRef<HTMLElement | null>(null)
  const tabsRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const bodyAnimRef = useRef<Animation | null>(null)
  const prevTabRef = useRef<PanelTab>(tab)
  const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabsRef, tab)

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange
  const busyRef = useRef(renewalBusy)
  busyRef.current = renewalBusy

  useEffect(() => {
    onBusyChangeRef.current?.(renewalBusy)
  }, [renewalBusy])

  useEffect(() => () => {
    onBusyChangeRef.current?.(false)
  }, [])

  // Light-dismiss when clicking outside the panel or pressing Escape (matching DanmakuPanel).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (busyRef.current) return
      const node = panelRef.current
      const target = event.target
      if (!node || !(target instanceof Element)) return
      if (node.contains(target)) return
      if (document.querySelector('dialog[open]')) return
      if (target.closest('.douyuex-dock-btn, [data-notice-center], .studio-tooltip')) return
      onCloseRef.current()
    }
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]') || busyRef.current) return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onWindowKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onWindowKeyDown)
    }
  }, [])

  // Exit ghost inside `.theater`, sharing the `'float-panel'` slot with DanmakuPanel / GiftPanel / DockCustomizePopover.
  useLayoutEffect(() => {
    const node = panelRef.current
    const host = node?.closest<HTMLElement>('.theater') ?? null
    cancelSlotGhost(host, 'float-panel')
    return () => {
      if (!node || !host || !host.isConnected || !canAnimateElement(node)) return
      const { clone, scrollPairs } = cloneVisualSubtree(node)
      clone.classList.add('is-exiting-ghost')
      scheduleSlotGhost(host, 'float-panel', () => {
        host.appendChild(clone)
        applyScrollOffsets(scrollPairs)
        const anim = clone.animate(
          [
            { opacity: 1, transform: 'translateY(0) scale(1)' },
            { opacity: 0, transform: 'translateY(6px) scale(0.98)' },
          ],
          { duration: 130, easing: EASE_EXIT, fill: 'forwards' },
        )
        return { root: clone, animations: [anim], timeoutMs: 130 }
      })
    }
  }, [applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, scheduleSlotGhost])

  useLayoutEffect(() => {
    if (prevTabRef.current === tab) return
    prevTabRef.current = tab
    const node = bodyRef.current
    if (!node || !canAnimateElement(node)) return
    bodyAnimRef.current?.cancel()
    bodyAnimRef.current = node.animate(
      [
        { opacity: 0.45, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 150, easing: EASE_OUT },
    )
    const activeAnim = bodyAnimRef.current
    const clear = (): void => { if (bodyAnimRef.current === activeAnim) bodyAnimRef.current = null }
    activeAnim.onfinish = clear
    activeAnim.oncancel = clear
  }, [tab, canAnimateElement, EASE_OUT])

  useEffect(() => () => { bodyAnimRef.current?.cancel() }, [])

  const activeTabLabel = PANEL_TABS.find(item => item.id === tab)?.label ?? '一键签到'

  return (
    <aside
      ref={panelRef}
      className="float-panel douyu-ex-panel"
      aria-label="DouyuEx 快捷面板"
      data-popover-open="true"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busyRef.current) {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <header className="float-head">
        <div className="douyuex-panel-title">
          <PokeballIcon size={18} />
          <h2>DouyuEx</h2>
          {active && loggedIn ? (
            <span className="douyuex-account-pill" title={accountName(active) || active.label}>
              {accountName(active) || active.label}
            </span>
          ) : (
            <span className="douyuex-account-pill is-off">未登录</span>
          )}
        </div>
        <div className="float-head-actions">
          <button
            type="button"
            className="icon-btn"
            disabled={renewalBusy}
            aria-label="打开 DouyuEx 设置"
            title="打开 DouyuEx 设置"
            onClick={() => onOpenSettings(tab === 'renewal' ? 'renewal' : tab === 'extensions' ? 'tasks' : 'automations')}
          >
            <Icon name="gear" />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={renewalBusy}
            aria-label="关闭 DouyuEx 面板"
            onClick={() => { if (!renewalBusy) onClose() }}
          >
            <Icon name="close" />
          </button>
        </div>
      </header>

      <nav ref={tabsRef} className="float-tabs" role="tablist" aria-label="DouyuEx 功能分区" data-sliding={tabBox ? 'true' : undefined}>
        {PANEL_TABS.map((item) => {
          const isCurrent = tab === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              disabled={renewalBusy && !isCurrent}
              className={isCurrent ? 'is-on' : undefined}
              data-slide-active={isCurrent ? 'true' : undefined}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          )
        })}
        {tabBox && (
          <span
            className="float-tab-indicator"
            aria-hidden="true"
            data-animate={tabAnimate ? 'true' : undefined}
            style={{
              width: `${Math.max(0, tabBox.width - 28)}px`,
              transform: `translate3d(${tabBox.left + 14}px, 0, 0)`,
            }}
          />
        )}
      </nav>

      <div ref={bodyRef} className="float-body douyuex-panel-body" role="tabpanel" aria-label={activeTabLabel}>
        {tab === 'sign' && (
          <QuickSignPane
            accountId={active?.id ?? null}
            accountsBusy={data.accountsBusy}
            ready={ready}
            room={room}
            onOpenSettings={() => onOpenSettings('automations')}
          />
        )}
        {tab === 'renewal' && (
          <QuickRenewalPane
            accountId={active?.id ?? null}
            ready={ready}
            onBusyChange={setRenewalBusy}
            onOpenFull={() => onOpenSettings('renewal')}
          />
        )}
        {tab === 'extensions' && (
          <QuickExtensionsPane
            room={room}
            ready={ready}
            onOpenSettings={(sub) => onOpenSettings(sub)}
          />
        )}
      </div>
    </aside>
  )
}

function QuickSignPane({
  accountId,
  accountsBusy,
  ready,
  room,
  onOpenSettings,
}: {
  accountId: string | null
  accountsBusy: boolean
  ready: boolean
  room: string | null
  onOpenSettings: () => void
}): React.ReactNode {
  const { Segmented, ErrorText, loginDouyuYuba } = hostUi()
  const qs = useQuickSign()
  const [yubaBusy, setYubaBusy] = useState(false)
  const [yubaNotice, setYubaNotice] = useState('')
  const mountedRef = useRef(true)
  const yubaReqRef = useRef(0)
  const activeAccountRef = useRef(accountId)
  activeAccountRef.current = accountId

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    yubaReqRef.current += 1
    setYubaBusy(false)
    setYubaNotice('')
  }, [accountId])

  const handleLoginYuba = async (targetAccountId: string) => {
    if (!accountId || targetAccountId !== accountId || yubaBusy || accountsBusy) return
    const seq = ++yubaReqRef.current
    setYubaBusy(true)
    setYubaNotice('')
    try {
      const res = await loginDouyuYuba(targetAccountId)
      if (!mountedRef.current || yubaReqRef.current !== seq || activeAccountRef.current !== targetAccountId) return
      setYubaNotice(res.ok ? '鱼吧页面已关闭，请重新点击一键签到' : (res.message || '打开鱼吧失败，请重试'))
    } catch {
      if (mountedRef.current && yubaReqRef.current === seq && activeAccountRef.current === targetAccountId) {
        setYubaNotice('打开鱼吧失败，请重试')
      }
    } finally {
      if (mountedRef.current && yubaReqRef.current === seq) setYubaBusy(false)
    }
  }

  return (
    <div className="douyuex-pane-stack">
      {!ready && (
        <p className="muted douyuex-hint">请先在「设置 › 账号 › 斗鱼」登录并激活斗鱼账号。</p>
      )}
      <div className="field-stack">
        <span className="field-label">关注房间签到范围</span>
        <Segmented
          label="签到范围"
          value={qs.liveOnly ? 'live' : 'all'}
          disabled={qs.snapshot.running}
          onChange={(val) => qs.setLiveOnly(val === 'live')}
          options={[
            { value: 'live', label: '仅开播房间' },
            { value: 'all', label: '全部关注房间' },
          ]}
        />
      </div>

      <div className="douyuex-chip-grid" role="group" aria-label="一键签到项目">
        {QUICK_SIGN_KINDS.map((kind) => {
          const checked = qs.selectedKinds.includes(kind)
          const needsRoom = ROOM_SCOPED_QUICK_SIGN_KINDS.has(kind) && !room
          return (
            <label
              key={kind}
              className={`douyuex-kind-chip${checked ? ' is-checked' : ''}${needsRoom ? ' is-dim' : ''}`}
              title={needsRoom ? '当前未打开斗鱼直播间，运行时会自动跳过' : undefined}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={qs.snapshot.running}
                onChange={(event) => qs.toggleKind(kind, event.target.checked)}
              />
              <span>{QUICK_SIGN_LABEL[kind]}</span>
            </label>
          )
        })}
      </div>

      <div className="douyuex-action-row">
        {qs.snapshot.running ? (
          <button
            type="button"
            className="btn-quiet small douyuex-primary-btn"
            disabled={qs.busy}
            onClick={() => void qs.cancel()}
          >
            停止一键签到
          </button>
        ) : (
          <button
            type="button"
            className="btn-solid small douyuex-primary-btn"
            disabled={!ready || !accountId || qs.busy || qs.selectedKinds.length === 0}
            onClick={() => { if (accountId) void qs.start(accountId, room) }}
          >
            一键签到 ({qs.selectedKinds.length} 项)
          </button>
        )}
      </div>

      {qs.error && (
        <p className="form-error" role="alert">
          <ErrorText error={qs.errorDetail ?? qs.error} message={qs.error} />
        </p>
      )}

      {qs.snapshot.items.length > 0 && (
        <ul className="douyuex-progress-list" aria-label="一键签到进度">
          {qs.snapshot.items.map((item) => {
            const snapshotAccountId = qs.snapshot.accountId
            const needYubaLogin = item.kind === 'yuba-sign-all'
              && item.status === 'waiting-user'
              && Boolean(accountId && snapshotAccountId && snapshotAccountId === accountId)
              && Boolean(item.message && /登录|鱼吧/.test(item.message))
            return (
              <li key={item.kind} className="douyuex-progress-row" data-status={item.status}>
                <div className="douyuex-progress-head">
                  <span>{item.label}</span>
                  <span className="douyuex-status-pill" data-status={item.status}>
                    {SIGN_STATE_LABEL[item.status]}
                    {item.total ? ` ${item.completed ?? 0}/${item.total}` : ''}
                  </span>
                </div>
                {item.message && <p className="muted douyuex-progress-msg">{item.message}</p>}
                {needYubaLogin && snapshotAccountId && (
                  <div className="douyuex-progress-actions">
                    <button
                      type="button"
                      className="btn-quiet small"
                      disabled={yubaBusy || accountsBusy}
                      onClick={() => void handleLoginYuba(snapshotAccountId)}
                    >
                      {yubaBusy ? '正在打开鱼吧…' : '登录鱼吧'}
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {yubaNotice && <p className="muted douyuex-hint" role="status">{yubaNotice}</p>}

      <div className="douyuex-panel-foot">
        <button type="button" className="douyuex-link-btn" onClick={onOpenSettings}>
          详细批量任务与定时配置 →
        </button>
      </div>
    </div>
  )
}

function QuickRenewalPane({
  accountId,
  ready,
  onBusyChange,
  onOpenFull,
}: {
  accountId: string | null
  ready: boolean
  onBusyChange: (busy: boolean) => void
  onOpenFull: () => void
}): React.ReactNode {
  const { Segmented, ErrorText, useErrorState, displayError } = hostUi()
  const [mode, setMode] = useState<'uniform' | 'equal'>('uniform')
  const [amount, setAmount] = useState('1')
  const [page, setPage] = useState<DouyuRenewalTargetPage | null>(null)
  const [plan, setPlan] = useState<DouyuRenewalPlan | null>(null)
  const [result, setResult] = useState<DouyuRenewalResult | null>(null)
  const [busy, setBusy] = useState<'preview' | 'give' | null>(null)
  const [error, setError, errorDetail] = useErrorState('')
  const livePlanRef = useRef<{ id: string; used: boolean } | null>(null)
  const mountedRef = useRef(true)

  const retirePlan = useCallback(() => {
    const current = livePlanRef.current
    livePlanRef.current = null
    if (current && !current.used) {
      void pluginInvoke('cancelRenewal', { planId: current.id }).catch(() => {})
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      retirePlan()
    }
  }, [retirePlan])

  useEffect(() => {
    onBusyChange(busy === 'give')
  }, [busy, onBusyChange])

  useEffect(() => {
    retirePlan()
    setPage(null)
    setPlan(null)
    setResult(null)
    setError('')
  }, [accountId, retirePlan, setError])

  const parsedAmount = (() => {
    const n = Number(amount)
    return amount.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 1000 ? n : null
  })()

  const handleLoadAndPreview = async () => {
    if (!accountId || !ready || busy) return
    if (mode === 'uniform' && parsedAmount === null) {
      setError('请输入 1 至 1000 的整数数量')
      return
    }
    retirePlan()
    setPlan(null)
    setResult(null)
    setError('')
    setBusy('preview')
    try {
      const targetRes = await pluginInvoke<DouyuRenewalTargetPage>('getRenewalTargets', { accountId })
      if (!mountedRef.current) return
      if (!targetRes.ok) { setError(targetRes); return }
      const targetPage = targetRes.value
      const rooms = targetPage.targets.slice(0, MAX_RENEWAL_ROOMS).map(t => t.room)
      setPage(targetPage)
      if (rooms.length === 0) {
        setError('当前账号暂无可续牌的粉丝牌')
        return
      }
      const planRes = mode === 'uniform'
        ? await pluginInvoke<DouyuRenewalPlan>('previewRenewal', { accountId, rooms, quantity: parsedAmount! })
        : await pluginInvoke<DouyuRenewalPlan>('previewRenewalEqual', { accountId, rooms })
      if (!mountedRef.current) return
      if (!planRes.ok) { setError(planRes); return }
      livePlanRef.current = { id: planRes.value.id, used: false }
      setPlan(planRes.value)
    } catch (caught) {
      if (mountedRef.current) setError(displayError(caught, '生成续牌预览失败，请稍后重试'))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const handleConfirmGive = async () => {
    if (!plan || !ready || busy) return
    setBusy('give')
    setError('')
    if (livePlanRef.current && livePlanRef.current.id === plan.id) {
      livePlanRef.current.used = true
    }
    try {
      const res = await pluginInvoke<DouyuRenewalResult>('executeRenewal', { planId: plan.id })
      if (!mountedRef.current) return
      if (!res.ok) { setError(res); return }
      setResult(res.value)
      setPlan(null)
    } catch (caught) {
      if (mountedRef.current) setError(displayError(caught, '续牌执行未完成，请核对背包与粉丝牌状态'))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  return (
    <div className="douyuex-pane-stack">
      {!ready && (
        <p className="muted douyuex-hint">请先在「设置 › 账号 › 斗鱼」登录并激活斗鱼账号。</p>
      )}
      <div className="field-stack">
        <span className="field-label">分配方式</span>
        <Segmented
          label="续牌分配方式"
          value={mode}
          disabled={busy !== null}
          onChange={(next) => { retirePlan(); setPlan(null); setResult(null); setMode(next) }}
          options={[
            { value: 'uniform', label: '统一数量' },
            { value: 'equal', label: '均分库存' },
          ]}
        />
      </div>

      {mode === 'uniform' && (
        <label className="field-stack">
          <span className="field-label">每个直播间赠送荧光棒数</span>
          <input
            type="number"
            min={1}
            max={1000}
            className="text-input num"
            aria-label="每个直播间赠送荧光棒数"
            disabled={busy !== null}
            value={amount}
            onChange={(event) => { retirePlan(); setPlan(null); setResult(null); setAmount(event.target.value) }}
          />
        </label>
      )}

      <div className="douyuex-action-row">
        <button
          type="button"
          className="btn-solid small douyuex-primary-btn"
          disabled={!ready || !accountId || busy !== null || (mode === 'uniform' && parsedAmount === null)}
          onClick={() => void handleLoadAndPreview()}
        >
          {busy === 'preview' ? '正在读取粉丝牌与背包…' : '读取并预览一键续牌'}
        </button>
      </div>

      {page && page.targets.length > MAX_RENEWAL_ROOMS && (
        <p className="muted douyuex-hint">
          共读取 {page.targets.length} 个粉丝牌，快捷预览默认取前 {MAX_RENEWAL_ROOMS} 个；如需筛选请进入完整粉丝牌页。
        </p>
      )}

      {plan && (() => {
        const readyRows = plan.rows.filter(r => r.status === 'ready')
        const skippedCount = plan.rows.filter(r => r.status === 'skipped').length
        return (
          <div className="douyuex-plan-box" role="region" aria-label="一键续牌预览">
            <p className="douyuex-plan-summary">
              将用 <b>{plan.totalQuantity}</b> 个背包道具，送给 <b>{readyRows.length}</b> 个房间
              {skippedCount > 0 ? `（跳过 ${skippedCount} 个）` : ''}
            </p>
            <div className="douyuex-action-row">
              <button
                type="button"
                className="btn-solid small"
                disabled={busy !== null || plan.totalQuantity === 0}
                onClick={() => void handleConfirmGive()}
              >
                {busy === 'give' ? '正在赠送…' : '确认一键续牌'}
              </button>
              <button
                type="button"
                className="btn-quiet small"
                disabled={busy !== null}
                onClick={() => { retirePlan(); setPlan(null) }}
              >
                取消
              </button>
            </div>
          </div>
        )
      })()}

      {result && (
        <div className="douyuex-plan-box" role="status">
          <p className="douyuex-plan-summary">
            续牌结果：{result.status === 'completed' ? '已完成' : result.status === 'waiting-user' ? '部分结果待核对' : '未全部完成'}
            （成功回执 {result.rows.filter(r => r.status === 'receipt-received').length}/{result.rows.length}）
          </p>
        </div>
      )}

      {error && (
        <p className="form-error" role="alert">
          <ErrorText error={errorDetail ?? error} message={error} />
        </p>
      )}

      <div className="douyuex-panel-foot">
        <button type="button" className="douyuex-link-btn" onClick={onOpenFull}>
          完整粉丝牌筛选、逐房数量与牌龄 →
        </button>
      </div>
    </div>
  )
}

function QuickExtensionsPane({
  room,
  ready,
  onOpenSettings,
}: {
  room: string | null
  ready: boolean
  onOpenSettings: (subTab?: string) => void
}): React.ReactNode {
  const { Switch, ErrorText, useErrorState, displayError, douyuTasksApi, useDouyu } = hostUi()
  const data = useDouyu()
  const active = data.active
  const [busyKind, setBusyKind] = useState<string | null>(null)
  const [error, setError, errorDetail] = useErrorState('')

  const roomTasks = useMemo(() => {
    if (!room || !active || !data.tasks) return []
    return data.tasks.tasks.filter(t => t.room === room && t.accountId === active.id)
  }, [room, active, data.tasks])

  const messageLoopTasks = useMemo(
    () => roomTasks.filter(t => t.kind === 'message-loop'),
    [roomTasks],
  )

  const handleToggleExtension = async (kind: DouyuTaskKind, enable: boolean) => {
    if (!room || !active || !ready || busyKind) return
    setBusyKind(kind)
    setError('')
    try {
      const existing = roomTasks.find(t => t.kind === kind)
      if (!enable) {
        if (existing) {
          const res = await douyuTasksApi.pause(existing.id)
          if (!res.ok) setError(res)
        }
        return
      }
      if (existing) {
        const res = await data.startRoomTask!(existing)
        if (!res.ok) setError(res)
        return
      }
      const created = await douyuTasksApi.create({
        accountId: active.id,
        roomInput: room,
        kind,
        policy: 'foreground',
        repeatMinutes: null,
      })
      if (!created.ok) {
        setError(created)
        return
      }
      const target = created.value.tasks.find(t => t.accountId === active.id && t.room === room && t.kind === kind)
      if (target) {
        const started = await data.startRoomTask!(target)
        if (!started.ok) setError(started)
      }
    } catch (caught) {
      setError(displayError(caught, '操作未完成，请稍后重试'))
    } finally {
      setBusyKind(null)
    }
  }

  const handleToggleLoop = async (task: DouyuTaskView, enable: boolean) => {
    if (!ready || busyKind) return
    setBusyKind(task.id)
    setError('')
    try {
      const res = enable ? await data.startRoomTask!(task) : await douyuTasksApi.pause(task.id)
      if (!res.ok) setError(res)
    } catch (caught) {
      setError(displayError(caught, '定时弹幕操作失败，请重试'))
    } finally {
      setBusyKind(null)
    }
  }

  return (
    <div className="douyuex-pane-stack">
      <div className="douyuex-room-banner">
        {room ? (
          <span>当前斗鱼房间 <b className="num">{room}</b></span>
        ) : (
          <span className="muted">当前未打开斗鱼直播间，请在设置中指定房间</span>
        )}
      </div>

      <div className="douyuex-ext-list">
        {EXTENSION_SPECS.map((spec) => {
          const task = roomTasks.find(t => t.kind === spec.kind)
          const activeOn = isTaskActive(task)
          const waiting = task?.status === 'waiting-user'
          return (
            <div key={spec.kind} className="douyuex-ext-card">
              <div className="douyuex-ext-head">
                <Switch
                  checked={activeOn}
                  disabled={!ready || !room || busyKind !== null}
                  label={spec.title}
                  detail={spec.detail}
                  onChange={(checked) => void handleToggleExtension(spec.kind, checked)}
                />
              </div>
              <div className="douyuex-ext-meta">
                <span className="douyuex-status-pill" data-status={task?.status ?? 'paused'}>
                  {taskStatusLabel(task)}
                </span>
                {task && waiting && (
                  <button
                    type="button"
                    className="btn-quiet small"
                    onClick={() => void data.openTaskRoom?.(task.id)}
                  >
                    {spec.openLabel}
                  </button>
                )}
              </div>
              {task?.reason && task.reason !== '尚未启动' && (
                <p className="muted douyuex-progress-msg">{task.reason}</p>
              )}
            </div>
          )
        })}

        <div className="douyuex-ext-card">
          <div className="douyuex-ext-loop-head">
            <span className="field-label">定时弹幕</span>
            <button
              type="button"
              className="btn-quiet small"
              onClick={() => onOpenSettings('tasks')}
            >
              管理 / 新建
            </button>
          </div>
          {messageLoopTasks.length === 0 ? (
            <p className="muted douyuex-progress-msg">
              {room ? '当前房间暂无定时弹幕任务' : '进入斗鱼房间后可快捷启停该房间的定时弹幕'}
            </p>
          ) : (
            <ul className="douyuex-loop-list">
              {messageLoopTasks.map((task) => {
                const on = isTaskActive(task)
                return (
                  <li key={task.id} className="douyuex-loop-row">
                    <span className="douyuex-loop-text" title={task.message?.text ?? ''}>
                      {task.message?.text || '定时弹幕'}
                    </span>
                    <button
                      type="button"
                      className={on ? 'btn-quiet small' : 'btn-solid small'}
                      disabled={!ready || busyKind !== null}
                      onClick={() => void handleToggleLoop(task, !on)}
                    >
                      {on ? '暂停' : '启动'}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>

      {error && (
        <p className="form-error" role="alert">
          <ErrorText error={errorDetail ?? error} message={error} />
        </p>
      )}

      <div className="douyuex-panel-foot">
        <button type="button" className="douyuex-link-btn" onClick={() => onOpenSettings('tasks')}>
          房间任务与钓鱼/宝箱参数 →
        </button>
        <button type="button" className="douyuex-link-btn" onClick={() => onOpenSettings('credits')}>
          致谢 DouyuEx
        </button>
      </div>
    </div>
  )
}
