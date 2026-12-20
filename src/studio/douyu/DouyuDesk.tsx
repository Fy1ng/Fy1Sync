/**
 * Core Douyu account desk: accounts, spending, and followed rooms.
 * All DouyuEx extension modules (check-ins, renewal, room tasks, backpack) live
 * inside the unified 设置 -> 插件 workspace when the DouyuEx plugin is enabled.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { SideTabs, type SideTabNavigation } from '../kit'
import type { LoginPlatform } from '../../../electron/login'
import { Accounts } from './Accounts'
import { Following } from './Following'
import { Spending } from './Spending'
import { accountName, useDouyu } from './useDouyu'
import { useRemembered } from '../../app/remembered'
export { LaneLine, TaskFormButtons, startsOnSubmit } from './taskUi'

type BuiltinTab = 'accounts' | 'following'
const BUILTIN_TABS: { id: BuiltinTab; label: string }[] = [
  { id: 'accounts', label: '账号' },
  { id: 'following', label: '关注' },
]

const isBuiltinTab = (value: string | undefined): value is BuiltinTab =>
  Boolean(value && BUILTIN_TABS.some(item => item.id === value))

/** The Douyu section of 设置 -> 账号. `onWatch` loads a followed room as the commentary. */
export function DouyuDesk({
  onWatch,
  requestedSubTab,
  requestedSubTabToken,
  onConsumeOverride,
  platformNavigation,
  accountAside,
}: {
  onWatch: (room: string) => void
  onCloseSettings?: () => void
  requestedSubTab?: string
  requestedSubTabToken?: number
  onConsumeOverride?: () => void
  platformNavigation?: SideTabNavigation<LoginPlatform>
  accountAside?: React.ReactNode
}): React.ReactNode {
  const data = useDouyu()
  const [remembered, setTab] = useRemembered<string>('douyu:tab', 'accounts')
  const consumeRef = useRef(onConsumeOverride)
  consumeRef.current = onConsumeOverride
  const requestKey = isBuiltinTab(requestedSubTab) && requestedSubTabToken !== undefined
    ? `${requestedSubTabToken}:${requestedSubTab}`
    : (isBuiltinTab(requestedSubTab) ? `init:${requestedSubTab}` : '')
  const [appliedRequestKey, setAppliedRequestKey] = useState<string>(requestKey)
  const [pendingTab, setPendingTab] = useState<BuiltinTab | null>(() => (
    isBuiltinTab(requestedSubTab) ? requestedSubTab : null
  ))

  if (requestKey && requestKey !== appliedRequestKey) {
    setAppliedRequestKey(requestKey)
    if (isBuiltinTab(requestedSubTab)) {
      setPendingTab(requestedSubTab)
    }
  }

  useEffect(() => {
    if (!pendingTab) return
    setTab(pendingTab)
    setPendingTab(null)
    consumeRef.current?.()
  }, [pendingTab, setTab])

  const handleSelectTab = useCallback((next: BuiltinTab) => {
    setPendingTab(null)
    setTab(next)
  }, [setTab])

  const desired = pendingTab ?? remembered
  const shown: BuiltinTab = desired === 'following' ? 'following' : 'accounts'
  const active = data.active

  return (
    <SideTabs
      label="斗鱼"
      value={shown}
      onChange={handleSelectTab}
      parentNavigation={platformNavigation}
      tabs={BUILTIN_TABS}
      aside={accountAside ?? (
        <span className="desk-who">
          {!active ? '未设置当前账号' : accountName(active)
            ? <>当前账号<b>{accountName(active)}</b>{active.login.loggedIn ? '' : '（未登录）'}</>
            : active.login.loggedIn ? '已登录' : '未登录'}
        </span>
      )}
    >
      <div className="desk-content">
        {shown === 'accounts' && <><Accounts data={data} /><Spending data={data} /></>}
        {shown === 'following' && <Following data={data} onWatch={onWatch} />}
      </div>
    </SideTabs>
  )
}
