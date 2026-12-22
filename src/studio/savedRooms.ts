/**
 * 收藏的直播间: links the viewer keeps to load again in one click, from 添加直播间 and from
 * either side's panel. Main stores them (`listSavedRooms`, `saveRoom`, `removeSavedRoom`,
 * `reorderSavedRooms`); this keeps the list for the window so both places show it at once and agree.
 */

import { useEffect, useState } from 'react'
import { apiClient, type ApiResult } from '../app/apiClient'
import type { ImportSavedRoomsInput, ImportSavedRoomsResult, SavedRoom, SavedRoomLiveEvent } from '../../electron/featureContracts'
import type { MediaDescriptor, SourceRole } from '../core/types'
import { sourceTitle } from './sources'
import { savedRoomCanonicalKey, savedRoomKey } from '../core/savedRoomIdentity'
import { isRtmpScheme } from '../core/rtmpUrl'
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
let orderGeneration = 0
let pendingOrder: string[] | null = null
let confirmedOrder: string[] | null = null
let readError = ''
let loading = false
const listeners = new Set<() => void>()
const notify = (): void => { for (const listener of listeners) listener() }
const publish = (next: SavedRoom[], authoritative = true): void => {
  revision++
  rooms = next
  if (authoritative) confirmedOrder = next.map(room => room.id)
  readError = ''
  loading = false
  notify()
}

function applyOrder(list: readonly SavedRoom[], ids: readonly string[]): SavedRoom[] | null {
  if (list.length !== ids.length) return null
  const byId = new Map(list.map(room => [room.id, room]))
  const ordered: SavedRoom[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) return null
    const room = byId.get(id)
    if (!room) return null
    seen.add(id)
    ordered.push(room)
  }
  return ordered
}

function upsertRoom(list: readonly SavedRoom[] | null, next: SavedRoom): SavedRoom[] {
  const existing = list ?? []
  const index = existing.findIndex(room => room.id === next.id)
  if (index === -1) return [next, ...existing]
  const current = existing[index]!
  const merged: SavedRoom = (current.lastAttemptAt ?? 0) > (next.lastAttemptAt ?? 0)
    ? { ...current, label: next.label, ...(next.headers ? { headers: next.headers } : {}) }
    : next
  if (!next.headers && 'headers' in merged) delete merged.headers
  return existing.map((room, itemIndex) => itemIndex === index ? merged : room)
}

/** Pure helper for drag-and-drop insertion; returns null when the drop would not change order. */
export function reorderSavedRoomIds(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] | null {
  const from = ids.indexOf(sourceId)
  const to = ids.indexOf(targetId)
  if (from === -1 || to === -1 || from === to) return null
  const next = [...ids]
  next.splice(from, 1)
  const targetIndex = next.indexOf(targetId)
  const insertAt = position === 'before' ? targetIndex : targetIndex + 1
  next.splice(insertAt, 0, sourceId)
  if (next.every((id, index) => id === ids[index])) return null
  return next
}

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
      if (event.topic !== 'saved-rooms' || !Array.isArray(value?.rooms)) return
      confirmedOrder = value.rooms.map(room => room.id)
      if (pendingOrder !== null) {
        // Keep the optimistic order while a reorder IPC is in flight, taking fresh metadata.
        const aligned = applyOrder(value.rooms, pendingOrder)
        if (aligned) {
          publish(aligned, false)
          return
        }
        // The room set changed concurrently; invalidate older in-flight reorder responses.
        orderGeneration++
        pendingOrder = null
      }
      publish(value.rooms)
    })
    if (rooms === null && !readError) void load()
    listener()
    // Keep one subscription for the window even while every favorites panel is closed.
    return () => { listeners.delete(listener) }
  }, [])
  return { ...value, retry: () => { void load() } }
}

/** The saved rooms in display order (custom order once reordered, newest first by default); `null` until the first successful read. */
export function useSavedRooms(): SavedRoom[] | null {
  return useSavedRoomsState().rooms
}

/** Synchronous read of the latest in-memory list for pre-commit drag validation. */
export function getSavedRoomsSnapshot(): readonly SavedRoom[] | null {
  return rooms
}

export function savedFor(list: readonly SavedRoom[] | null, role: SourceRole, descriptor: MediaDescriptor | null | undefined): SavedRoom | null {
  if (!list || !descriptor) return null
  const key = savedRoomKey(descriptor.platform ?? '', descriptor.input)
  return list.find(room => room.role === role && room.platform === descriptor.platform
    && (savedRoomKey(room.platform, room.input) === key || savedRoomCanonicalKey(room) === key)) ?? null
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
    ...(descriptor.platform === 'direct' && !isRtmpScheme(descriptor.input) && descriptor.directHeaders ? { headers: descriptor.directHeaders } : {}),
  })
  if (!result.ok) return result.message
  orderGeneration++
  pendingOrder = null
  publish(upsertRoom(rooms, result.value))
  return null
}

export async function addSavedRoom(input: import('../../electron/featureContracts').SaveRoomInput): Promise<string | null> {
  const result = await apiClient.feature('saveRoom', input)
  if (!result.ok) return result.code === 'invalid-arguments' ? '请输入该平台的有效直播间链接或房间号' : result.message
  orderGeneration++
  pendingOrder = null
  publish(upsertRoom(rooms, result.value))
  return null
}

export async function importSavedRooms(input: ImportSavedRoomsInput): Promise<ApiResult<ImportSavedRoomsResult>> {
  const result = await apiClient.feature('importSavedRooms', input)
  if (result.ok && result.value.addedCount > 0) {
    orderGeneration++
    pendingOrder = null
    if (rooms === null) void load()
  }
  return result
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

/** How long a 开播提醒 card stays, not counting the time the pointer or keyboard focus rests on it. */
export const SAVED_ROOM_LIVE_NOTICE_MS = 8000
const LIVE_NOTICE_LIMIT = 4
const LIVE_NOTICE_DISMISS_CHANNEL = 'fy1sync:saved-room-live-dismiss'
const LIVE_NOTICE_DISMISS_TTL_MS = 60_000

export type SavedRoomLiveNoticeHoldReason = 'pointer' | 'focus'

export interface SavedRoomLiveNotice {
  key: string
  id: string
  /** Source event timestamp used to match cross-window dismissals to the exact live start. */
  at: number
  platform: string
  name: string
  title: string
  avatarUrl: string | null
  /** Milliseconds of its time used up to `since`. */
  spent: number
  /** When the countdown last started running; null while held by pointer or keyboard focus. */
  since: number | null
  pointerHeld: boolean
  focusHeld: boolean
}

let liveNotices: SavedRoomLiveNotice[] = []
let liveSequence = 0
let releaseLive: (() => void) | null = null
let dismissChannel: BroadcastChannel | null = null
const dismissedLiveEvents = new Map<string, number>()
const liveListeners = new Set<() => void>()
const publishLive = (next: SavedRoomLiveNotice[]): void => { liveNotices = next; for (const listener of liveListeners) listener() }

const liveEventDismissKey = (id: string, at: number): string => `${id}:${at}`

function pruneDismissedLiveEvents(now = Date.now()): void {
  for (const [key, expiresAt] of dismissedLiveEvents) {
    if (expiresAt <= now) dismissedLiveEvents.delete(key)
  }
}

function recordDismissedLiveEvent(id: string, at: number, now = Date.now()): void {
  pruneDismissedLiveEvents(now)
  dismissedLiveEvents.set(liveEventDismissKey(id, at), now + LIVE_NOTICE_DISMISS_TTL_MS)
}

function broadcastDismissedLiveEvent(id: string, at: number): void {
  try {
    if (dismissChannel) {
      dismissChannel.postMessage({ id, at })
      return
    }
    if (typeof BroadcastChannel === 'undefined') return
    const temp = new BroadcastChannel(LIVE_NOTICE_DISMISS_CHANNEL)
    temp.postMessage({ id, at })
    temp.close()
  } catch { /* BroadcastChannel may be unavailable in restricted or test environments. */ }
}

function applyRemoteLiveDismiss(id: string, at: number): void {
  recordDismissedLiveEvent(id, at)
  if (liveNotices.some(notice => notice.id === id && notice.at === at)) {
    publishLive(liveNotices.filter(notice => !(notice.id === id && notice.at === at)))
  }
}

function ensureDismissChannel(): void {
  if (dismissChannel || typeof BroadcastChannel === 'undefined') return
  try {
    const channel = new BroadcastChannel(LIVE_NOTICE_DISMISS_CHANNEL)
    channel.onmessage = (event: MessageEvent) => {
      const payload = event.data as { id?: unknown; at?: unknown } | null
      if (typeof payload?.id !== 'string' || typeof payload.at !== 'number' || !Number.isFinite(payload.at)) return
      applyRemoteLiveDismiss(payload.id, payload.at)
    }
    dismissChannel = channel
  } catch {
    dismissChannel = null
  }
}

function closeDismissChannel(): void {
  if (!dismissChannel) return
  try { dismissChannel.close() } catch { /* Ignore channel close errors during teardown. */ }
  dismissChannel = null
}

export const savedRoomLiveNoticeSpent = (notice: SavedRoomLiveNotice, now = Date.now()): number =>
  Math.max(0, Math.min(SAVED_ROOM_LIVE_NOTICE_MS, notice.spent + (notice.since === null ? 0 : now - notice.since)))

/** The cards on screen, newest last. The countdown lives here so a card moved into a sheet keeps its place in it. */
export function useSavedRoomLiveNotices(): SavedRoomLiveNotice[] {
  const [value, setValue] = useState(liveNotices)
  useEffect(() => {
    const listener = (): void => setValue(liveNotices)
    liveListeners.add(listener)
    ensureDismissChannel()
    releaseLive ??= apiClient.subscribeFeatures(event => {
      if (event.topic !== 'saved-room-live') return
      const data = event.data as Partial<SavedRoomLiveEvent> | null
      if (typeof data?.id !== 'string' || typeof data.name !== 'string' || typeof data.platform !== 'string') return
      const now = Date.now()
      const at = typeof data.at === 'number' && Number.isFinite(data.at) ? data.at : now
      pruneDismissedLiveEvents(now)
      if (dismissedLiveEvents.has(liveEventDismissKey(data.id, at))) return
      const notice: SavedRoomLiveNotice = {
        key: `${data.id}:${++liveSequence}`,
        id: data.id,
        at,
        platform: data.platform,
        name: data.name,
        title: typeof data.title === 'string' ? data.title : '',
        avatarUrl: typeof data.avatarUrl === 'string' ? data.avatarUrl : null,
        spent: 0,
        since: now,
        pointerHeld: false,
        focusHeld: false,
      }
      // One card per room: a second start replaces the first rather than stacking under it.
      publishLive([...liveNotices.filter(item => item.id !== notice.id), notice].slice(-LIVE_NOTICE_LIMIT))
    })
    listener()
    return () => {
      liveListeners.delete(listener)
      if (liveListeners.size > 0) return
      releaseLive?.()
      releaseLive = null
      closeDismissChannel()
    }
  }, [])
  return value
}

/** Stop a card's countdown while the pointer or keyboard focus is on it, and carry on from the same place afterwards. */
export function holdSavedRoomLiveNotice(
  key: string,
  held: boolean,
  reason: SavedRoomLiveNoticeHoldReason = 'pointer',
  now = Date.now(),
): void {
  const current = liveNotices.find(notice => notice.key === key)
  if (!current) return
  const nextPointerHeld = reason === 'pointer' ? held : current.pointerHeld
  const nextFocusHeld = reason === 'focus' ? held : current.focusHeld
  if (nextPointerHeld === current.pointerHeld && nextFocusHeld === current.focusHeld) return
  const wasHeld = current.since === null
  const nextHeld = nextPointerHeld || nextFocusHeld
  const nextSpent = !wasHeld && nextHeld ? savedRoomLiveNoticeSpent(current, now) : current.spent
  const nextSince = nextHeld ? null : (wasHeld ? now : current.since)
  publishLive(liveNotices.map(notice => notice !== current ? notice : {
    ...notice,
    pointerHeld: nextPointerHeld,
    focusHeld: nextFocusHeld,
    spent: nextSpent,
    since: nextSince,
  }))
}

export function dismissSavedRoomLiveNotice(key: string, options?: { syncAcrossWindows?: boolean }): void {
  const target = liveNotices.find(notice => notice.key === key)
  if (!target) return
  if (options?.syncAcrossWindows) {
    recordDismissedLiveEvent(target.id, target.at)
    broadcastDismissedLiveEvent(target.id, target.at)
  }
  publishLive(liveNotices.filter(notice => notice.key !== key))
}

/**
 * Re-checks live hold state and elapsed lifetime directly against module state before auto-expiring,
 * preventing a late timer callback from dismissing a card that was just hovered or focused.
 * Returns remaining milliseconds if not yet expired, or `0` once dismissed / already gone.
 */
export function expireSavedRoomLiveNotice(key: string, now = Date.now()): number {
  const current = liveNotices.find(notice => notice.key === key)
  if (!current || current.since === null || current.pointerHeld || current.focusHeld) return 0
  const spent = savedRoomLiveNoticeSpent(current, now)
  if (spent < SAVED_ROOM_LIVE_NOTICE_MS) return SAVED_ROOM_LIVE_NOTICE_MS - spent
  publishLive(liveNotices.filter(notice => notice.key !== key))
  return 0
}

export async function removeSavedRoom(id: string): Promise<string | null> {
  const result = await apiClient.feature('removeSavedRoom', { id })
  if (!result.ok) return result.message
  orderGeneration++
  pendingOrder = null
  publish((rooms ?? []).filter((room) => room.id !== id))
  return null
}

export async function reorderSavedRooms(ids: string[]): Promise<string | null> {
  const optimistic = rooms ? applyOrder(rooms, ids) : null
  const requestId = ++orderGeneration
  if (optimistic) {
    if (confirmedOrder === null && rooms) confirmedOrder = rooms.map(room => room.id)
    pendingOrder = [...ids]
    publish(optimistic, false)
  }
  const rollback = (): void => {
    if (requestId !== orderGeneration) return
    pendingOrder = null
    if (!rooms || !confirmedOrder) return
    const restored = applyOrder(rooms, confirmedOrder)
    if (restored) publish(restored)
  }
  try {
    const result = await apiClient.feature('reorderSavedRooms', { ids })
    if (!result.ok) {
      rollback()
      return result.message
    }
    if (!Array.isArray(result.value)) {
      rollback()
      return '收藏排序保存失败，请重试'
    }
    if (requestId === orderGeneration) {
      pendingOrder = null
      publish(result.value)
    }
    return null
  } catch (caught) {
    rollback()
    return displayError(caught, '收藏排序保存失败，请重试').message
  }
}

/** Test seam. */
export function resetSavedRooms(): void {
  rooms = null
  pending = null
  readError = ''
  loading = false
  openPanels = 0
  revision++
  orderGeneration++
  pendingOrder = null
  confirmedOrder = null
  releaseEvents?.()
  releaseEvents = null
  liveNotices = []
  dismissedLiveEvents.clear()
  closeDismissChannel()
  releaseLive?.()
  releaseLive = null
}
