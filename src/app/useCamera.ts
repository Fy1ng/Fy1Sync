/**
 * Camera overlay state for the player page: which room is on the commentary side, what
 * crop is saved for it, and the actions the overlay bar and dialog call.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSession, useSessionSnapshot } from './SessionContext'
import { cameraLegacyKeys, DEFAULT_CAMERA_WINDOW, type CameraConfig, type CameraWindow } from './camera'
import { getCameraStore, resolveCommentaryCameraRoomKey, setCameraStoreForTests } from './cameraState'
import type { RoiRect } from '../core/profileSchema'

export { setCameraStoreForTests }

export interface CameraControls {
  room: string | null
  config: CameraConfig | null
  /** Commentary is loaded and showing a picture, so a crop can be drawn. */
  available: boolean
  save: (crop: RoiRect) => void
  setWindow: (window: CameraWindow) => void
  setEnabled: (enabled: boolean) => void
  remove: () => boolean
}

export function useCamera(): CameraControls {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const descriptor = snapshot.media.commentary.descriptor
  const playbackGeneration = typeof session.engine?.playbackRevisions === 'function'
    ? session.engine.playbackRevisions('commentary').generation
    : 0
  const { room, ephemeralRoom } = resolveCommentaryCameraRoomKey({
    owner: session,
    descriptor,
    danmakuRoom: snapshot.danmaku.room,
    playbackGeneration,
  })
  const [revision, setRevision] = useState(0)
  const config = useMemo(() => getCameraStore().getCompatible(room, cameraLegacyKeys(descriptor)), [room, descriptor, revision])
  const available = snapshot.media.commentary.status === 'ready'

  useEffect(() => {
    if (!ephemeralRoom) return
    const activeStore = getCameraStore()
    return () => { activeStore.clearEphemeral(ephemeralRoom) }
  }, [ephemeralRoom])

  const write = useCallback((next: CameraConfig) => {
    if (!room) return
    getCameraStore().set(room, { ...next, updatedAt: Date.now() })
    setRevision((n) => n + 1)
  }, [room, descriptor])

  const latest = (): CameraConfig | null => (room ? getCameraStore().get(room) : null) ?? config

  return {
    room,
    config,
    available,
    save: (crop) => write({ crop, window: latest()?.window ?? DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 0 }),
    setWindow: (window) => { const current = latest(); if (current) write({ ...current, window }) },
    setEnabled: (enabled) => { const current = latest(); if (current) write({ ...current, enabled }) },
    remove: () => {
      if (!room || !getCameraStore().remove(room)) return false
      setRevision((n) => n + 1)
      return true
    },
  }
}
