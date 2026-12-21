/**
 * Unified DouyuEx plugin workspace rendered inside `设置 -> 插件 -> DouyuEx`.
 * Groups all DouyuEx modules under one cohesive tabbed workbench plus MIT license
 * attribution & repository link back to the upstream DouyuEx project.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { QUICK_SIGN_KINDS } from '../shared/quickSignTypes'
import { hostUi } from './hostBridge'
import { PokeballIcon } from './PokeballIcon'
import { RoomTasks } from './RoomTasks'
import { Automations } from './Automations'
import { useAutomations } from './automationState'
import { Renewal } from './Renewal'
import { Backpack } from './Backpack'
import { useQuickSign } from './quickSignState'

export type DouyuExSubTab = 'tasks' | 'automations' | 'renewal' | 'backpack' | 'credits'

const SUB_TABS: ReadonlyArray<{ id: DouyuExSubTab; label: string }> = [
  { id: 'tasks', label: '房间与扩展' },
  { id: 'automations', label: '批量任务' },
  { id: 'renewal', label: '粉丝牌' },
  { id: 'backpack', label: '背包' },
  { id: 'credits', label: '关于与致谢' },
]

export const DOUYU_EX_UPSTREAM_REPO = 'https://github.com/qianjiachun/douyuEx'

const isValidSubTab = (value: string | undefined): value is DouyuExSubTab =>
  Boolean(value && SUB_TABS.some(item => item.id === value))

export function DouyuExSettingsPage({
  room,
  requestedSubTab,
  requestedSubTabToken,
}: {
  room: string | null
  requestedSubTab?: string
  requestedSubTabToken?: number
}): React.ReactNode {
  const { useRemembered, useSlidingIndicator, useDouyu, accountName, loginDouyuYuba, LaneLine } = hostUi()
  const [savedTab, setTab] = useRemembered<string>('douyuex:settings-tab', 'tasks')
  const tabsRef = useRef<HTMLElement | null>(null)
  const requestKey = isValidSubTab(requestedSubTab) ? `${requestedSubTabToken ?? 0}:${requestedSubTab}` : ''
  const [appliedRequestKey, setAppliedRequestKey] = useState<string>(requestKey)
  const [pendingTab, setPendingTab] = useState<DouyuExSubTab | null>(() => (
    isValidSubTab(requestedSubTab) ? requestedSubTab : null
  ))

  if (requestKey && requestKey !== appliedRequestKey) {
    setAppliedRequestKey(requestKey)
    if (isValidSubTab(requestedSubTab)) {
      setPendingTab(requestedSubTab)
    }
  }

  useEffect(() => {
    if (pendingTab) {
      setTab(pendingTab)
      setPendingTab(null)
    }
  }, [pendingTab, setTab])

  const handleSelectTab = useCallback((next: DouyuExSubTab) => {
    setPendingTab(null)
    setTab(next)
  }, [setTab])

  const desiredTab = pendingTab ?? savedTab
  const activeTab: DouyuExSubTab = isValidSubTab(desiredTab) ? desiredTab : 'tasks'
  const data = useDouyu()
  const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabsRef, activeTab, [data.tasks?.tasks.length ?? 0])
  const automationState = useAutomations(activeTab === 'automations')
  const active = data.active
  const ready = Boolean(active?.login.loggedIn && !data.accountsBusy)
  const yubaWho = active ? (accountName(active) || '斗鱼账号') : '斗鱼账号'

  const handleLoginYuba = (): void => {
    if (!active || !data.accountAction) return
    void data.accountAction(
      `请在卡片中打开 ${yubaWho} 的鱼吧，完成后关闭页面`,
      () => loginDouyuYuba(active.id),
      '鱼吧页面已关闭',
    )
  }

  return (
    <div className="douyuex-settings-root">
      <header className="douyuex-settings-head">
        <div className="douyuex-settings-brand">
          <PokeballIcon size={22} />
          <div>
            <h3>DouyuEx 斗鱼增强</h3>
            <p className="muted">
              {!active ? '未设置当前斗鱼账号' : accountName(active)
                ? <>当前账号 <b>{accountName(active)}</b>{active.login.loggedIn ? '' : '（未登录）'}</>
                : active.login.loggedIn ? '已登录斗鱼账号' : '斗鱼账号未登录'}
            </p>
          </div>
        </div>
        <div className="douyuex-settings-actions">
          {active && (
            <button
              type="button"
              className="btn-quiet small"
              disabled={data.accountsBusy}
              onClick={handleLoginYuba}
            >
              登录鱼吧
            </button>
          )}
          <a
            className="btn-quiet small douyuex-repo-btn"
            href={DOUYU_EX_UPSTREAM_REPO}
            target="_blank"
            rel="noreferrer"
          >
            原版仓库 (GitHub) ↗
          </a>
        </div>
      </header>
      {data.accountLane && <LaneLine lane={data.accountLane} />}

      <nav
        ref={tabsRef}
        className="douyuex-subtabs"
        role="tablist"
        aria-label="DouyuEx 功能页"
        data-sliding={tabBox ? 'true' : undefined}
      >
        {SUB_TABS.map((item) => {
          const isCurrent = activeTab === item.id
          const taskCount = item.id === 'tasks' ? (data.tasks?.tasks.length ?? 0) : 0
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              className={isCurrent ? 'is-on' : undefined}
              data-slide-active={isCurrent ? 'true' : undefined}
              onClick={() => handleSelectTab(item.id)}
            >
              <span>{item.label}</span>
              {taskCount > 0 && <span className="num tab-count">{taskCount}</span>}
            </button>
          )
        })}
        {tabBox && (
          <span
            className="douyuex-subtab-indicator"
            aria-hidden="true"
            data-animate={tabAnimate ? 'true' : undefined}
            style={{
              width: `${Math.max(0, tabBox.width - 20)}px`,
              transform: `translate3d(${tabBox.left + 10}px, 0, 0)`,
            }}
          />
        )}
      </nav>

      <div className="douyuex-subtab-body" role="tabpanel" aria-label={SUB_TABS.find(i => i.id === activeTab)?.label}>
        {activeTab === 'tasks' && <RoomTasks data={data} defaultRoom={room} />}
        {activeTab === 'automations' && (
          <>
            <QuickSignBanner accountId={active?.id ?? null} ready={ready} room={room} />
            <Automations data={data} state={automationState} />
          </>
        )}
        {activeTab === 'renewal' && (
          <Renewal
            accountId={active?.id ?? null}
            accountLabel={active?.label ?? ''}
            ready={ready}
          />
        )}
        {activeTab === 'backpack' && (
          <>
            <p className="muted douyuex-backpack-note">
              说明：播放器内原生送礼面板的体验优化已暂缓，后续将统一整合；当前可在此查看背包库存与执行确认送礼。
            </p>
            <Backpack data={data} room={room} />
          </>
        )}
        {activeTab === 'credits' && <DouyuExCredits />}
      </div>
    </div>
  )
}

function QuickSignBanner({
  accountId,
  ready,
  room,
}: {
  accountId: string | null
  ready: boolean
  room: string | null
}): React.ReactNode {
  const { Segmented, ErrorText } = hostUi()
  const qs = useQuickSign()
  const completedCount = qs.snapshot.items.filter(i => i.status === 'succeeded').length

  return (
    <section className="group douyuex-quicksign-banner" aria-label="一键签到">
      <div className="douyuex-quicksign-head">
        <div>
          <h4>一键签到</h4>
          <p className="muted">
            一键串联关注房间、鱼吧极速、客户端、活动、粉丝家园、钻粉联赛、积分与观看奖励（共 {QUICK_SIGN_KINDS.length} 项可选）。
          </p>
        </div>
        <div className="douyuex-quicksign-controls">
          <Segmented
            label="一键签到范围"
            value={qs.liveOnly ? 'live' : 'all'}
            disabled={qs.snapshot.running}
            onChange={(val) => qs.setLiveOnly(val === 'live')}
            options={[
              { value: 'live', label: '仅开播房间' },
              { value: 'all', label: '全部关注' },
            ]}
          />
          {qs.snapshot.running ? (
            <button type="button" className="btn-quiet small" disabled={qs.busy} onClick={() => void qs.cancel()}>
              停止签到
            </button>
          ) : (
            <button
              type="button"
              className="btn-solid small"
              disabled={!ready || !accountId || qs.busy || qs.selectedKinds.length === 0}
              onClick={() => { if (accountId) void qs.start(accountId, room) }}
            >
              立即一键签到
            </button>
          )}
        </div>
      </div>
      {qs.snapshot.items.length > 0 && (
        <p className="muted num" role="status">
          {qs.snapshot.running
            ? `一键签到进行中：已完成 ${completedCount}/${qs.snapshot.items.length} 项`
            : `最近一次一键签到：完成 ${completedCount}/${qs.snapshot.items.length} 项`}
        </p>
      )}
      {qs.error && <p className="form-error" role="alert"><ErrorText error={qs.errorDetail ?? qs.error} message={qs.error} /></p>}
    </section>
  )
}

function DouyuExCredits(): React.ReactNode {
  return (
    <div className="douyuex-credits">
      <section className="group" aria-label="原项目致谢与开源协议">
        <div className="douyuex-credits-hero">
          <PokeballIcon size={32} />
          <div>
            <h3>致谢原版 DouyuEx</h3>
            <p className="muted">原作者：小淳 · 开源协议：MIT License</p>
          </div>
        </div>
        <p className="douyuex-credits-text">
          本插件的一键签到、一键续牌、自动钓鱼、抢礼物红包、半自动开宝箱、定时弹幕及精灵球图标灵感与接口协议，参考并移植自开源项目{' '}
          <strong>DouyuEx（斗鱼直播间增强插件）</strong>，遵循其 MIT 开源协议及“引用请注明出处”声明，在此向原作者小淳及所有社区贡献者致以诚挚感谢。
        </p>
        <p className="muted douyuex-credits-text">
          注：据原项目仓库公告，原版 DouyuEx 已于 2026-08-07 起无限期停止更新。本插件针对 Fy1Sync 独立桌面播放器架构，仅移植了不依赖斗鱼网页前端的纯接口功能，并在本地独立进程中安全串行执行。
        </p>
        <div className="douyuex-credits-actions">
          <a
            className="btn-solid small"
            href={DOUYU_EX_UPSTREAM_REPO}
            target="_blank"
            rel="noreferrer"
          >
            前往原版 DouyuEx GitHub 仓库 ↗
          </a>
        </div>
      </section>
    </div>
  )
}
