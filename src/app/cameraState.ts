/**
 * Non-React shared camera store state and read-only crop resolution.
 *
 * Keeps `Session` decoupled from React hooks (`useCamera.ts`) while sharing the exact
 * same store singleton, stable platform keys, and per-session ephemeral RTMP keys.
 */

import type { RoiRect } from '../core/profileSchema'
import type { MediaDescriptor } from '../core/types'
import { isRtmpScheme } from '../core/rtmpUrl'
import {
  CameraStore,
  cameraLegacyKeys,
  cameraRoomKey,
  EPHEMERAL_RTMP_CAMERA_PREFIX,
} from './camera'

const ownerIds = new WeakMap<object, number>()
let nextOwnerId = 0

function ownerIdentity(owner: object): number {
  let id = ownerIds.get(owner)
  if (id === undefined) {
    id = ++nextOwnerId
    ownerIds.set(owner, id)
  }
  return id
}

let sharedStore: CameraStore | null = null
let unsubscribeSharedStore: (() => void) | null = null
const changeListeners = new Set<() => void>()

function notifyChangeListeners(): void {
  for (const listener of changeListeners) listener()
}

function attachStore(target: CameraStore): void {
  unsubscribeSharedStore?.()
  unsubscribeSharedStore = target.subscribe(() => {
    notifyChangeListeners()
  })
}

export function getCameraStore(): CameraStore {
  if (!sharedStore) {
    let storage: Storage | null = null
    try {
      storage = typeof window !== 'undefined' ? window.localStorage : null
    } catch {
      storage = null
    }
    sharedStore = new CameraStore(storage)
    attachStore(sharedStore)
  }
  return sharedStore
}

/** Tests swap the store for one over memory. */
export function setCameraStoreForTests(next: CameraStore | null): void {
  unsubscribeSharedStore?.()
  unsubscribeSharedStore = null
  sharedStore = next
  if (sharedStore) attachStore(sharedStore)
  notifyChangeListeners()
}

export function subscribeCameraCropChanges(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

export interface CommentaryCameraRoomContext {
  owner: object
  descriptor: MediaDescriptor | null
  danmakuRoom: string | null
  playbackGeneration: number
}

export interface ResolvedCommentaryCameraRoom {
  room: string | null
  stableRoom: string | null
  ephemeralRoom: string | null
}

/** Resolve the commentary camera key matching `useCamera` (stable room key or ephemeral RTMP mount key). */
export function resolveCommentaryCameraRoomKey(ctx: CommentaryCameraRoomContext): ResolvedCommentaryCameraRoom {
  const { owner, descriptor, danmakuRoom, playbackGeneration } = ctx
  const stableRoom = cameraRoomKey(descriptor ? {
    platform: descriptor.platform,
    sourceRoom: descriptor.sourceRoom,
    danmakuRoom: descriptor.danmakuRoom ?? (['direct', 'file', 'test'].includes(descriptor.platform ?? '') ? danmakuRoom : null),
    label: descriptor.label,
    input: descriptor.input,
  } : null)
  // Bind unpersisted RTMP camera mounts to MediaEngine's real load generation so the key stays
  // stable across failed switches (`beginSourceChange`) and `patchDescriptor`, yet isolates new loads.
  const ephemeralRoom = descriptor && !stableRoom && isRtmpScheme(descriptor.input)
    ? `${EPHEMERAL_RTMP_CAMERA_PREFIX}${ownerIdentity(owner)}:${playbackGeneration}`
    : null
  return {
    room: stableRoom ?? ephemeralRoom,
    stableRoom,
    ephemeralRoom,
  }
}

/** Strictly read-only lookup of the saved commentary webcam crop for dynamic scene masking. */
export function readCommentaryCameraCrop(ctx: CommentaryCameraRoomContext): RoiRect | null {
  const { room } = resolveCommentaryCameraRoomKey(ctx)
  if (!room) return null
  const aliases = cameraLegacyKeys(ctx.descriptor)
  if (sharedStore) {
    const config = sharedStore.peekCompatible(room, aliases)
    return config ? { ...config.crop } : null
  }
  let storage: Pick<Storage, 'getItem'> | null = null
  try {
    storage = typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    storage = null
  }
  const config = CameraStore.peekFromStorage(storage, room, aliases)
  return config ? { ...config.crop } : null
}
