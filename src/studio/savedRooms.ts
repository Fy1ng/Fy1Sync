/**
 * 收藏的直播间: links the viewer keeps to load again in one click, from 添加直播间 and from
 * either side's panel. Main stores them (`listSavedRooms`, `saveRoom`, `removeSavedRoom`);
 * this keeps the list for the window so both places show it at once and agree.
 */

import { useEffect, useState } from 'react'
import { apiClient } from '../app/apiClient'
import type { SavedRoom, SavedRoomLiveEvent } from '../../electron/featureContracts'
import type { MediaDescriptor, SourceRole } from '../core/types'
import { sourceTitle } from './sources'
import { savedRoomKey } from '../core/savedRoomIdentity'
import { displayError } from '../core/errorDetails'

export type { SavedRoom }

/** Platforms whose link can be loaded again; files and fixtures have nothing to keep. */
const KEEPABLE = new Set(['youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct'])

export function canSave(descriptor: MediaDescriptor | null | undefined): descriptor is MediaDescriptor {
  return !!descriptor && !!descriptor.input && KEEPABLE.has(descriptor.platform ?? '')
}

let rooms: SavedRoom[] | null = null
let pending: Promise<void> | null = null
let releaseEvents: (() => void) | null = null
let revision = 0
let readError = ''
let loading = false
const listeners = new Set<() => void>()
const notify = (): void => { for (const listener of listeners) listener() }
const publish = (next: SavedRoom[]): void => { revision++; rooms = next; readError = ''; loading = false; notify() }

function load(): Promise<void> {
  if (pending) return pending
  const started = revision
  readError = ''
  loading = true
  notify()
  const request = apiClient.feature('listSavedRooms', undefined).then((result) => {
    if (started !== revision) return
    if (result.ok && Array.isArray(result.value)) publish(result.value)
    else readError = result.ok ? '收藏读取失败，请重试' : displayError(result).message
  }).catch(caught => {
    if (started === revision) readError = displayError(caught, '收藏读取失败，请重试').message
  }).finally(() => {
    if (pending === request) { pending = null; loading = false; notify() }
  })
  pending = request
  return pending
}

export function useSavedRoomsState(): { rooms: SavedRoom[] | null; error: string; loading: boolean; retry: () => void } {
  const snapshot = () => ({ rooms, error: readError, loading })
  const [value, setValue] = useState(snapshot)
  useEffect(() => {
    const listener = (): void => setValue(snapshot())
    listeners.add(listener)
    releaseEvents ??= apiClient.subscribeFeatures(event => {
      const value = event.data as { rooms?: SavedRoom[] } | null
      if (event.topic === 'saved-rooms' && Array.isArray(value?.rooms)) publish(value.rooms)
    })
    if (rooms === null && !readError) void load()
    listener()
    // Keep one subscription for the window even while every favorites panel is closed.
    return () => { listeners.delete(listener) }
  }, [])
  return { ...value, retry: () => { void load() } }
}

/** The saved rooms, newest first; `null` until the first successful read. */
export function useSavedRooms(): SavedRoom[] | null {
  return useSavedRoomsState().rooms
}

export function savedFor(list: readonly SavedRoom[] | null, role: SourceRole, descriptor: MediaDescriptor | null | undefined): SavedRoom | null {
  if (!list || !descriptor) return null
  const key = savedRoomKey(descriptor.platform ?? '', descriptor.input)
  return list.find(room => room.role === role && room.platform === descriptor.platform
    && (savedRoomKey(room.platform, room.input) === key || (room.metadata && savedRoomKey(room.platform, room.metadata.url) === key))) ?? null
}

export async function saveRoom(role: SourceRole, descriptor: MediaDescriptor): Promise<string | null> {
  if (!canSave(descriptor)) return '此片源不能收藏'
  const label = descriptor.platform === 'direct' && descriptor.customLabel
    ? descriptor.label
    : sourceTitle(descriptor)
  const result = await apiClient.feature('saveRoom', {
    role,
    input: descriptor.input,
    platform: descriptor.platform!,
    label,
    ...(descriptor.platform === 'direct' && descriptor.directHeaders ? { headers: descriptor.directHeaders } : {}),
  })
  if (!result.ok) return result.message
  const current = rooms?.find(room => room.id === result.value.id)
  publish([current && (current.lastAttemptAt ?? 0) > (result.value.lastAttemptAt ?? 0) ? { ...current, label: result.value.label, ...(result.value.headers ? { headers: result.value.headers } : {}) } : result.value,
    ...(rooms ?? []).filter(room => room.id !== result.value.id)])
  return null
}

export async function addSavedRoom(input: import('../../electron/featureContracts').SaveRoomInput): Promise<string | null> {
  const result = await apiClient.feature('saveRoom', input)
  if (!result.ok) return result.code === 'invalid-arguments' ? '请输入该平台的有效直播间链接或房间号' : result.message
  const current = rooms?.find(room => room.id === result.value.id)
  publish([current && (current.lastAttemptAt ?? 0) > (result.value.lastAttemptAt ?? 0) ? { ...current, label: result.value.label } : result.value,
    ...(rooms ?? []).filter(room => room.id !== result.value.id)])
  return null
}

export async function refreshSavedRooms(id?: string): Promise<string | null> {
  const started = revision
  const result = await apiClient.feature('refreshSavedRooms', id ? { id } : undefined)
  if (!result.ok) return result.message
  if (started === revision) publish(result.value)
  return null
}

export async function setSavedRoomNotify(id: string, notify: boolean): Promise<string | null> {
  const started = revision
  const result = await apiClient.feature('setSavedRoomNotify', { id, notify })
  if (!result.ok) return result.message
  if (started === revision) publish((rooms ?? []).map(room => room.id === id ? result.value : room))
  return null
}

let openPanels = 0
export function setSavedRoomsPanelOpen(open: boolean): void {
  const previous = openPanels > 0
  openPanels = open ? openPanels + 1 : Math.max(0, openPanels - 1)
  const current = openPanels > 0
  if (current !== previous) {
    void apiClient.feature('setSavedRoomsPanelOpen', { open: current }).catch(() => undefined)
  }
}

/** How long a 开播提醒 card stays, not counting the time the pointer rests on it. */
export const SAVED_ROOM_LIVE_NOTICE_MS = 8000
const LIVE_NOTICE_LIMIT = 4

export interface SavedRoomLiveNotice {
  key: string
  id: string
  platform: string
  name: string
  title: string
  avatarUrl: string | null
  /** Milliseconds of its time used up to `since`. */
  spent: number
  /** When the countdown last started running; null while the pointer holds it. */
  since: number | null
}

let liveNotices: SavedRoomLiveNotice[] = []
let liveSequence = 0
let releaseLive: (() => void) | null = null
const liveListeners = new Set<() => void>()
const publishLive = (next: SavedRoomLiveNotice[]): void => { liveNotices = next; for (const listener of liveListeners) listener() }

export const savedRoomLiveNoticeSpent = (notice: SavedRoomLiveNotice, now = Date.now()): number =>
  Math.max(0, Math.min(SAVED_ROOM_LIVE_NOTICE_MS, notice.spent + (notice.since === null ? 0 : now - notice.since)))

/** The cards on screen, newest last. The countdown lives here so a card moved into a sheet keeps its place in it. */
export function useSavedRoomLiveNotices(): SavedRoomLiveNotice[] {
  const [value, setValue] = useState(liveNotices)
  useEffect(() => {
    const listener = (): void => setValue(liveNotices)
    liveListeners.add(listener)
    releaseLive ??= apiClient.subscribeFeatures(event => {
      if (event.topic !== 'saved-room-live') return
      const data = event.data as Partial<SavedRoomLiveEvent> | null
      if (typeof data?.id !== 'string' || typeof data.name !== 'string' || typeof data.platform !== 'string') return
      const notice: SavedRoomLiveNotice = { key: `${data.id}:${++liveSequence}`, id: data.id, platform: data.platform, name: data.name,
        title: typeof data.title === 'string' ? data.title : '', avatarUrl: typeof data.avatarUrl === 'string' ? data.avatarUrl : null,
        spent: 0, since: Date.now() }
      // One card per room: a second start replaces the first rather than stacking under it.
      publishLive([...liveNotices.filter(item => item.id !== notice.id), notice].slice(-LIVE_NOTICE_LIMIT))
    })
    listener()
    return () => {
      liveListeners.delete(listener)
      if (liveListeners.size > 0) return
      releaseLive?.()
      releaseLive = null
    }
  }, [])
  return value
}

/** Stop a card's countdown while the pointer is on it, and carry on from the same place afterwards. */
export function holdSavedRoomLiveNotice(key: string, held: boolean, now = Date.now()): void {
  const current = liveNotices.find(notice => notice.key === key)
  if (!current || (current.since === null) === held) return
  publishLive(liveNotices.map(notice => notice !== current ? notice
    : held ? { ...notice, spent: savedRoomLiveNoticeSpent(notice, now), since: null } : { ...notice, since: now }))
}

export function dismissSavedRoomLiveNotice(key: string): void {
  if (liveNotices.some(notice => notice.key === key)) publishLive(liveNotices.filter(notice => notice.key !== key))
}

export async function removeSavedRoom(id: string): Promise<string | null> {
  const result = await apiClient.feature('removeSavedRoom', { id })
  if (!result.ok) return result.message
  publish((rooms ?? []).filter((room) => room.id !== id))
  return null
}

/** Test seam. */
export function resetSavedRooms(): void {
  rooms = null
  pending = null
  readError = ''
  loading = false
  openPanels = 0
  revision++
  releaseEvents?.()
  releaseEvents = null
  liveNotices = []
  releaseLive?.()
  releaseLive = null
}
