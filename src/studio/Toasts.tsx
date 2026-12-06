/**
 * Session notices wrapper backed by the unified top-right NotificationRack.
 * Information fades on its own; warnings linger longer; errors stay until dismissed.
 */

import { useCallback } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { NotificationRack } from './NotificationCenter'

export function Toasts(): React.ReactNode {
  const session = useSession()
  const { notices } = useSessionSnapshot()
  const dismiss = useCallback((id: number) => {
    session.dismissNotice(id)
  }, [session])
  return <NotificationRack sessionNotices={notices} onDismissSessionNotice={dismiss} />
}
