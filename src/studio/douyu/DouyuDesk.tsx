/**
 * Core Douyu account panel: multi-account management and monthly spending ledger.
 * Live notifications now live in 通用 -> 播放与对齐 -> 开播提醒 (cross-platform via 收藏夹),
 * and DouyuEx extensions live inside 设置 -> 插件 -> DouyuEx.
 */

import { Accounts } from './Accounts'
import { Spending } from './Spending'
import { useDouyu } from './useDouyu'
export { LaneLine, TaskFormButtons, startsOnSubmit } from './taskUi'

/** The Douyu section of 设置 -> 账号. */
export function DouyuDesk(): React.ReactNode {
  const data = useDouyu()
  return (
    <div className="desk-content">
      <Accounts data={data} />
      <Spending data={data} />
    </div>
  )
}
