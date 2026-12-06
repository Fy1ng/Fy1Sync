/**
 * Standalone 开播提醒 wrapper backed by the unified top-right NotificationRack.
 * Keeps zero SessionContext dependency for isolated callers and tests.
 */

import { NotificationRack } from '../NotificationCenter'
import { useSavedRoomLiveNotices } from '../savedRooms'

export function LiveNotices(): React.ReactNode {
  const notices = useSavedRoomLiveNotices()
  return <NotificationRack liveNotices={notices} label="开播提醒" />
}
