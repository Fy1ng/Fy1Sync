/**
 * Core Douyu account desk: accounts, followed rooms, and room tasks.
 * Additional DouyuEx capabilities (batch automations, backpack, fan badge renewal, etc.)
 * are contributed dynamically via the open plugin `settings.accountSubTab` slot.
 */

import { useEffect } from 'react'
import { useSessionSnapshot } from '../../app/SessionContext'
import { SideTabs, type SideTabNavigation } from '../kit'
import type { LoginPlatform } from '../../../electron/login'
import { Accounts } from './Accounts'
import { Following } from './Following'
import { Spending } from './Spending'
import { Tasks } from './Tasks'
import { accountName, useDouyu } from './useDouyu'
import { useRemembered } from '../../app/remembered'
import { isReadOnlyDanmakuRoom } from '../../../server/danmaku/types'
import { usePluginHost } from '../../plugins/pluginHost'
import { PluginErrorBoundary } from '../../plugins/PluginErrorBoundary'
export { LaneLine, TaskFormButtons, startsOnSubmit } from './taskUi'

type BuiltinTab = 'accounts' | 'following' | 'tasks'
const BUILTIN_TABS: { id: BuiltinTab; label: string }[] = [
  { id: 'accounts', label: '账号' },
  { id: 'following', label: '关注' },
  { id: 'tasks', label: '房间任务' },
]

/** The Douyu section of 设置. `onWatch` loads a followed room as the commentary. */
export function DouyuDesk({ onWatch, onCloseSettings, requestedSubTab, platformNavigation, accountAside }: {
  onWatch: (room: string) => void
  onCloseSettings?: () => void
  requestedSubTab?: string
  platformNavigation?: SideTabNavigation<LoginPlatform>
  accountAside?: React.ReactNode
}): React.ReactNode {
  const data = useDouyu()
  const { danmaku } = useSessionSnapshot()
  const { accountSubTabs, reloadingIds } = usePluginHost()
  const douyuPluginTabs = accountSubTabs.filter(item => item.contribution.platform === 'douyu')
  const tabs: { id: string; label: string }[] = [
    ...BUILTIN_TABS,
    ...douyuPluginTabs.map(item => ({ id: item.contribution.id, label: item.contribution.label })),
  ]

  const [remembered, setTab] = useRemembered<string>('douyu:tab', 'accounts')
  useEffect(() => {
    if (requestedSubTab) setTab(requestedSubTab)
  }, [requestedSubTab, setTab])

  const hasExact = tabs.some(item => item.id === remembered)
  const isTransientReload = !hasExact && reloadingIds.length > 0
  const shown = hasExact ? remembered : (isTransientReload ? remembered : 'accounts')
  const activePluginTab = douyuPluginTabs.find(item => item.contribution.id === shown) ?? null

  const active = data.active
  const room = isReadOnlyDanmakuRoom(danmaku.room) ? null : danmaku.room

  return (
    <SideTabs label="斗鱼" value={hasExact ? shown : 'accounts'} onChange={setTab} parentNavigation={platformNavigation}
      tabs={tabs.map((item) => ({
        ...item,
        badge: item.id === 'tasks' && data.tasks && data.tasks.tasks.length > 0
          ? <span className="num tab-count">{data.tasks.tasks.length}</span> : undefined,
      }))}
      aside={accountAside ?? <span className="desk-who">
        {!active ? '未设置当前账号' : accountName(active)
          ? <>当前账号<b>{accountName(active)}</b>{active.login.loggedIn ? '' : '（未登录）'}</>
          : active.login.loggedIn ? '已登录' : '未登录'}
      </span>}>
        <div className="desk-content">
          {shown === 'accounts' && <><Accounts data={data} /><Spending data={data} /></>}
          {shown === 'following' && <Following data={data} onWatch={onWatch} />}
          {shown === 'tasks' && <Tasks data={data} defaultRoom={room} />}
          {activePluginTab && (
            <PluginErrorBoundary
              pluginId={activePluginTab.pluginId}
              generation={activePluginTab.generation}
              label={activePluginTab.contribution.label}
            >
              {activePluginTab.contribution.render({
                platform: 'douyu',
                room,
                onWatch,
                onCloseSettings,
              }) as React.ReactNode}
            </PluginErrorBoundary>
          )}
          {!activePluginTab && isTransientReload && (
            <div className="desk-pane"><p className="muted" role="status">插件热重载中…</p></div>
          )}
        </div>
    </SideTabs>
  )
}
