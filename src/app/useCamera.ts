/**
 * Camera overlay state for the player page: which room is on the commentary side, what
 * crop is saved for it, and the actions the overlay bar and dialog call.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSession, useSessionSnapshot } from './SessionContext'
import type { Session } from './session'
import { CameraStore, cameraRoomKey, cameraLegacyKeys, DEFAULT_CAMERA_WINDOW, EPHEMERAL_RTMP_CAMERA_PREFIX, type CameraConfig, type CameraWindow } from './camera'
import type { RoiRect } from '../core/profileSchema'
import { isRtmpScheme } from '../core/rtmpUrl'

const sessionIds = new WeakMap<Session, number>()
let nextSessionId = 0

function sessionIdentity(session: Session): number {
  let id = sessionIds.get(session)
  if (id === undefined) {
    id = ++nextSessionId
    sessionIds.set(session, id)
  }
  return id
}

let sharedStore: CameraStore | null = null
function store(): CameraStore {
  if (!sharedStore) {
    let storage: Storage | null = null
    try { storage = window.localStorage } catch { storage = null }
    sharedStore = new CameraStore(storage)
  }
  return sharedStore
}

/** Tests swap the store for one over memory. */
export function setCameraStoreForTests(next: CameraStore | null): void {
  sharedStore = next
}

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
  const stableRoom = cameraRoomKey(descriptor ? {
    platform: descriptor.platform,
    sourceRoom: descriptor.sourceRoom,
    danmakuRoom: descriptor.danmakuRoom ?? (['direct', 'file', 'test'].includes(descriptor.platform ?? '') ? snapshot.danmaku.room : null),
    label: descriptor.label,
    input: descriptor.input,
  } : null)
  // Bind unpersisted RTMP camera mounts to MediaEngine's real load generation so the key stays
  // stable across failed switches (`beginSourceChange`) and `patchDescriptor`, yet isolates new loads.
  const playbackGeneration = typeof session.engine?.playbackRevisions === 'function'
    ? session.engine.playbackRevisions('commentary').generation
    : 0
  const ephemeralRoom = descriptor && !stableRoom && isRtmpScheme(descriptor.input)
    ? `${EPHEMERAL_RTMP_CAMERA_PREFIX}${sessionIdentity(session)}:${playbackGeneration}`
    : null
  const room = stableRoom ?? ephemeralRoom
  const [revision, setRevision] = useState(0)
  const config = useMemo(() => store().getCompatible(room, cameraLegacyKeys(descriptor)), [room, descriptor, revision])
  const available = snapshot.media.commentary.status === 'ready'

  useEffect(() => {
    if (!ephemeralRoom) return
    const activeStore = store()
    return () => { activeStore.clearEphemeral(ephemeralRoom) }
  }, [ephemeralRoom])

  const write = useCallback((next: CameraConfig) => {
    if (!room) return
    store().set(room, { ...next, updatedAt: Date.now() })
    setRevision((n) => n + 1)
  }, [room, descriptor])

  const latest = (): CameraConfig | null => (room ? store().get(room) : null) ?? config

  return {
    room,
    config,
    available,
    save: (crop) => write({ crop, window: latest()?.window ?? DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 0 }),
    setWindow: (window) => { const current = latest(); if (current) write({ ...current, window }) },
    setEnabled: (enabled) => { const current = latest(); if (current) write({ ...current, enabled }) },
    remove: () => {
      if (!room || !store().remove(room)) return false
      setRevision((n) => n + 1)
      return true
    },
  }
}
