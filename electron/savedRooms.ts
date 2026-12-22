import { randomUUID } from 'node:crypto'
import { types as utilTypes } from 'node:util'
import { hasExplicitDirectHeaders, validateDirectHeaders } from '../src/core/directStream'
import { parseSourceInput } from '../src/core/mediaSources'
import { parseDouyinInput } from '../src/core/douyinInput'
import { isRtmpScheme } from '../src/core/rtmpUrl'
import type { ImportSavedRoomsResult, SavedRoom, SavedRoomMetadata, SaveRoomInput } from './featureContracts'
import { isFollowingPlatform } from '../server/following/types'
import { isValidPluginPlatformId } from '../packages/plugin-sdk'
import { savedRoomCanonicalKey, savedRoomInput, savedRoomKey } from '../src/core/savedRoomIdentity'
import { PrivateJsonStore } from './privateJsonStore'

interface Storage<T> { load(): unknown; save(value: T): void }
interface SavedRoomOrder { version: 1; customOrder: true; order: string[] }
export interface SavedRoomsStorage { version: 1; rooms: Omit<SavedRoom, 'notify'>[] }
interface SavedRoomNotificationsStorage { version: 1; roomIds: string[] }
interface SavedRoomNotificationsStore {
  load(): unknown
  save(value: SavedRoomNotificationsStorage): void
  quarantineCorrupt?(): unknown
}

export interface SavedRoomsOptions {
  store?: {
    load(): unknown
    save(value: SavedRoomsStorage): void
    /** Skip the pending replacement if a later synchronous save has committed. */
    saveAsync?(value: SavedRoomsStorage): Promise<void>
  }
  notificationStore?: SavedRoomNotificationsStore
  orderStore?: Storage<SavedRoomOrder>
  isPluginPlatform?: (platform: string) => boolean
  now?: () => number
  id?: () => string
}

export const MAX_SAVED_ROOMS = 100
const PLATFORMS = new Set(['youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct'])
const text = (value: unknown, max: number): value is string => typeof value === 'string'
  && !!value.trim() && value.length <= max && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)

export class SavedRoomsError extends Error {
  constructor(readonly code: 'invalid-arguments' | 'room-limit' | 'storage-failed') {
    super({ 'invalid-arguments': '收藏信息无效，请检查后重试', 'room-limit': '最多收藏 100 个直播间，请先取消部分收藏',
      'storage-failed': '直播间收藏保存失败，请重试' }[code])
    this.name = 'SavedRoomsError'
  }
}

function fields(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  try {
    if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || Array.isArray(raw)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(raw) as object | null)
      || Reflect.ownKeys(raw).some(key => typeof key !== 'string' || !allowed.includes(key))) throw new Error()
    const result: Record<string, unknown> = {}
    for (const key of allowed) {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key)
      if (descriptor && !('value' in descriptor)) throw new Error()
      if (descriptor) result[key] = descriptor.value
    }
    return result
  } catch { throw new SavedRoomsError('invalid-arguments') }
}

const MAX_IMPORT_ITEMS = 200
const YOUTUBE_CHANNEL_PATH_RE = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/live)?$/
const YOUTUBE_HANDLE_PATH_RE = /^\/(@[^/?#\s]{1,100})(?:\/live)?$/

function canonicalImportSource(platform: string, rawInput: string): string | null {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > 500 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(trimmed)) return null
  if (/^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/])/i.test(trimmed)) return null
  if (!isFollowingPlatform(platform)) {
    if (!isValidPluginPlatformId(platform) || !/^https:\/\//i.test(trimmed)) return null
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port && !parsed.hash
        ? parsed.href
        : null
    } catch { return null }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    if (!/^https:\/\//i.test(trimmed)) return null
    let parsedUrl: URL
    try { parsedUrl = new URL(trimmed) } catch { return null }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.port
      || parsedUrl.search || parsedUrl.hash) {
      return null
    }
  }
  if (platform === 'douyin') {
    const selected = parseDouyinInput(trimmed.replace(/^(?:douyin|抖音)\s*[:：]?\s*/i, ''))
    if (!selected) return null
    const parsed = parseSourceInput(selected.url)
    return parsed.ok && parsed.platform === 'douyin' ? selected.url : null
  }
  if (platform === 'youtube') {
    let url: URL
    try { url = new URL(trimmed) } catch { return null }
    const host = url.hostname.toLowerCase()
    if (url.protocol !== 'https:' || !['www.youtube.com', 'youtube.com'].includes(host)
      || url.username || url.password || url.port || url.search || url.hash) {
      return null
    }
    const cleanPath = url.pathname.replace(/\/+$/, '')
    const channelMatch = YOUTUBE_CHANNEL_PATH_RE.exec(cleanPath)
    const handleMatch = channelMatch ? null : YOUTUBE_HANDLE_PATH_RE.exec(cleanPath)
    const canonical = channelMatch
      ? `https://www.youtube.com/channel/${channelMatch[1]}/live`
      : handleMatch
        ? `https://www.youtube.com/${handleMatch[1]}/live`
        : null
    if (!canonical) return null
    const parsed = parseSourceInput(canonical)
    return parsed.ok && parsed.platform === 'youtube' ? canonical : null
  }
  const normalized = savedRoomInput(platform, trimmed)
  const parsed = parseSourceInput(normalized)
  if (!parsed.ok || parsed.platform !== platform || !parsed.channel) return null
  if (platform === 'douyu' && /^[1-9]\d{0,11}$/.test(parsed.channel)) return `https://www.douyu.com/${parsed.channel}`
  if (platform === 'bilibili' && /^[1-9]\d{0,11}$/.test(parsed.channel)) return `https://live.bilibili.com/${parsed.channel}`
  if (platform === 'huya' && /^[A-Za-z0-9_-]{1,64}$/.test(parsed.channel)) return `https://www.huya.com/${parsed.channel}`
  if (platform === 'twitch' && /^[a-zA-Z0-9_]{3,25}$/.test(parsed.channel)) return `https://www.twitch.tv/${parsed.channel.toLowerCase()}`
  return null
}

function cleanImportLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim().slice(0, 100)
  return cleaned || null
}

function content(
  raw: unknown,
  options: { stripLegacyRtmpHeaders?: boolean; fromDisk?: boolean; isPluginPlatform?: (platform: string) => boolean } = {},
): SaveRoomInput {
  const value = fields(raw, ['role', 'input', 'platform', 'label', 'headers'])
  const isBuiltinPlatform = typeof value.platform === 'string' && PLATFORMS.has(value.platform)
  const isOpenPluginPlatform = typeof value.platform === 'string'
    && !isBuiltinPlatform
    && isValidPluginPlatformId(value.platform)
    && (options.fromDisk === true || options.isPluginPlatform?.(value.platform) === true)
  if ((value.role !== 'official' && value.role !== 'commentary')
    || typeof value.platform !== 'string' || (!isBuiltinPlatform && !isOpenPluginPlatform)
    || !text(value.input, value.platform === 'direct' ? 4096 : 500)
    || !text(value.label, 100)) {
    throw new SavedRoomsError('invalid-arguments')
  }
  let input = value.input.trim()
  if (value.platform === 'douyin') {
    const selected = parseDouyinInput(input.replace(/^(?:douyin|抖音)\s*[:：]?\s*/i, ''))
    if (!selected) throw new SavedRoomsError('invalid-arguments')
    input = selected.url
  }
  const rtmp = isRtmpScheme(input)
  if (rtmp && value.platform !== 'direct') {
    throw new SavedRoomsError('invalid-arguments')
  }
  let headers: Record<string, string> | undefined
  if (rtmp && options.stripLegacyRtmpHeaders) {
    // Tolerate and strip legacy RTMP headers on disk load without discarding the user's saved list.
    headers = undefined
  } else {
    if (rtmp && hasExplicitDirectHeaders(value)) {
      throw new SavedRoomsError('invalid-arguments')
    }
    const validated = validateDirectHeaders(value.headers)
    if (validated === null || (value.headers !== undefined && value.platform !== 'direct')) {
      throw new SavedRoomsError('invalid-arguments')
    }
    headers = validated
  }
  // Only reusable network sources are eligible. In-app fixtures and filesystem paths are not.
  if (/^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/])/i.test(input)
    || (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^(?:https?|rtmps?):\/\//i.test(input))) {
    throw new SavedRoomsError('invalid-arguments')
  }
  if (isBuiltinPlatform) {
    const parsed = parseSourceInput(savedRoomInput(value.platform, input))
    if (!parsed.ok || parsed.platform !== value.platform || !PLATFORMS.has(parsed.platform)) {
      throw new SavedRoomsError('invalid-arguments')
    }
  }
  return {
    role: value.role,
    input: value.input,
    platform: value.platform,
    label: value.label,
    ...(headers ? { headers } : {}),
  }
}

function storedRooms(raw: unknown): { rooms: SavedRoom[]; legacyOrder?: boolean } {
  const value = fields(raw, ['version', 'rooms', 'customOrder'])
  if (value.version !== 1 || utilTypes.isProxy(value.rooms) || !Array.isArray(value.rooms)
    || value.rooms.length > MAX_SAVED_ROOMS
    || Object.getPrototypeOf(value.rooms) !== Array.prototype
    || Reflect.ownKeys(value.rooms).length !== value.rooms.length + 1
    || (value.customOrder !== undefined && typeof value.customOrder !== 'boolean')) throw new Error()
  const ids = new Set<string>(), sources = new Set<string>()
  const rooms: SavedRoom[] = []
  for (let index = 0; index < value.rooms.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value.rooms, String(index))
    if (!descriptor || !('value' in descriptor)) throw new Error()
    const record = fields(descriptor.value, ['id', 'role', 'input', 'platform', 'label', 'headers', 'savedAt', 'notify', 'metadata', 'lastAttemptAt', 'refreshError'])
    const source = content({
      role: record.role,
      input: record.input,
      platform: record.platform,
      label: record.label,
      ...(record.headers !== undefined ? { headers: record.headers } : {}),
    }, { stripLegacyRtmpHeaders: true, fromDisk: true })
    const key = JSON.stringify([source.role, source.platform, source.input])
    if (!text(record.id, 160) || ids.has(record.id) || sources.has(key)
      || typeof record.savedAt !== 'number' || !Number.isSafeInteger(record.savedAt) || record.savedAt < 0) throw new Error()
    ids.add(record.id)
    sources.add(key)
    const room: SavedRoom = { ...source, id: record.id, savedAt: record.savedAt }
    if (Object.hasOwn(record, 'notify') && typeof record.notify !== 'boolean') throw new Error()
    if (record.notify === true) room.notify = true
    if (record.metadata !== undefined) room.metadata = validateMetadata(record.metadata)
    if (record.lastAttemptAt !== undefined) {
      if (!timestamp(record.lastAttemptAt)) throw new Error()
      room.lastAttemptAt = record.lastAttemptAt
    }
    if (record.refreshError !== undefined) {
      if (record.refreshError !== null && !text(record.refreshError, 300)) throw new Error()
      room.refreshError = record.refreshError as string | null
    }
    rooms.push(room)
  }
  return { rooms, legacyOrder: value.customOrder }
}

function roomIds(raw: unknown): string[] {
  if (utilTypes.isProxy(raw) || !Array.isArray(raw) || raw.length > MAX_SAVED_ROOMS
    || Object.getPrototypeOf(raw) !== Array.prototype
    || Reflect.ownKeys(raw).length !== raw.length + 1) {
    throw new SavedRoomsError('invalid-arguments')
  }
  const ids = new Set<string>()
  for (let index = 0; index < raw.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, String(index))
    if (!descriptor || !('value' in descriptor) || !text(descriptor.value, 160) || ids.has(descriptor.value)) {
      throw new SavedRoomsError('invalid-arguments')
    }
    ids.add(descriptor.value)
  }
  return [...ids]
}

function storedNotificationIds(raw: unknown): string[] {
  const { version, roomIds } = fields(raw, ['version', 'roomIds'])
  if (version !== 1 || !Array.isArray(roomIds) || roomIds.length > MAX_SAVED_ROOMS
    || !roomIds.every(id => text(id, 160)) || new Set(roomIds).size !== roomIds.length) throw new Error()
  return roomIds
}

function notificationIds(rooms: SavedRoom[]): string[] {
  return rooms.filter(room => room.notify === true).map(room => room.id).sort()
}

/** Main-process favorites with private atomic persistence and detached public snapshots. */
export class SavedRoomsStore {
  private rooms: SavedRoom[] = []
  private dirty = false
  private writing = false
  private flushing: Promise<void> = Promise.resolve()
  private readonly store: NonNullable<SavedRoomsOptions['store']>
  private readonly notificationStore?: SavedRoomNotificationsStore
  private savedNotificationIds?: string[]
  private legacyNotificationIds: string[] = []
  private customOrder = false
  private needsMigration = false
  private readonly orderStore?: Storage<SavedRoomOrder>
  private readonly isPluginPlatform?: (platform: string) => boolean
  private readonly now: () => number
  private readonly id: () => string

  constructor(root: string, options: SavedRoomsOptions = {}) {
    this.store = options.store ?? new PrivateJsonStore<SavedRoomsStorage>(root, 'rooms/saved.json')
    this.isPluginPlatform = options.isPluginPlatform
    this.now = options.now ?? Date.now
    this.id = options.id ?? randomUUID
    try {
      this.orderStore = options.orderStore ?? (options.store ? undefined
        : new PrivateJsonStore<SavedRoomOrder>(root, 'rooms/saved-room-order.json'))
    } catch {
      // An invalid order path must not prevent loading the favorites.
    }
    try {
      const raw = this.store.load()
      if (raw !== undefined) {
        const loaded = storedRooms(raw)
        this.rooms = loaded.rooms
        this.needsMigration = loaded.legacyOrder !== undefined
        this.customOrder = loaded.legacyOrder === true && this.rooms.length > 0
      }
    } catch {
      // Recover without rewriting the damaged file. Only an explicit later mutation replaces it.
      this.rooms = []
    }
    if (!this.needsMigration) this.customOrder = this.loadOrder()
    if (!this.customOrder) this.rooms.sort((left, right) => right.savedAt - left.savedAt)
    try {
      this.notificationStore = options.notificationStore
        ?? new PrivateJsonStore<SavedRoomNotificationsStorage>(root, 'rooms/saved-room-notifications.json')
      const raw = this.notificationStore.load()
      if (raw !== undefined) this.savedNotificationIds = [...storedNotificationIds(raw)].sort()
    } catch {
      this.notificationStore?.quarantineCorrupt?.()
    }
    if (this.savedNotificationIds) {
      // A completed sidecar write takes precedence even if the legacy file has yet to be rewritten.
      const enabled = new Set(this.savedNotificationIds)
      for (const room of this.rooms) {
        if (enabled.has(room.id)) room.notify = true
        else delete room.notify
      }
    } else {
      this.legacyNotificationIds = notificationIds(this.rooms)
    }
  }

  private loadOrder(): boolean {
    try {
      const raw = this.orderStore?.load()
      if (raw === undefined) return false
      const value = fields(raw, ['version', 'customOrder', 'order'])
      if (value.version !== 1 || value.customOrder !== true) return false
      const positions = new Map(roomIds(value.order).map((id, index) => [id, index]))
      if (!this.rooms.some(room => positions.has(room.id))) return false
      // Older releases can add rooms. Show those newest-first ahead of the custom order.
      this.rooms.sort((left, right) => {
        const leftPosition = positions.get(left.id) ?? -1
        const rightPosition = positions.get(right.id) ?? -1
        if (leftPosition === -1 && rightPosition === -1) return right.savedAt - left.savedAt
        return leftPosition - rightPosition
      })
      return true
    } catch {
      // A damaged sidecar only affects order. Keep the favorites from the main file.
      return false
    }

  }

  /** Read-only internal view for trusted main-process scheduling without cloning 100 entries. */
  peek(): readonly SavedRoom[] {
    return this.rooms
  }

  hasNotifyEnabled(): boolean {
    return this.rooms.some(room => room.platform !== 'direct' && room.notify === true)
  }

  list(): SavedRoom[] {
    const copy = structuredClone(this.rooms)
    return this.customOrder ? copy : copy.sort((left, right) => right.savedAt - left.savedAt)
  }

  save(input: unknown): SavedRoom {
    const source = content(input, { isPluginPlatform: this.isPluginPlatform })
    const key = savedRoomKey(source.platform, source.input)
    const existing = this.rooms.find(room => room.role === source.role && room.platform === source.platform
      && (savedRoomKey(room.platform, room.input) === key || savedRoomCanonicalKey(room) === key))
    if (existing) {
      const updated: SavedRoom = { ...existing, label: source.label }
      if (source.headers) updated.headers = source.headers
      else delete updated.headers
      this.persist(this.rooms.map(room => room.id === existing.id ? updated : room), this.customOrder)
      return structuredClone(updated)
    }
    if (this.rooms.length >= MAX_SAVED_ROOMS) throw new SavedRoomsError('room-limit')
    const id = this.id(), savedAt = this.now()
    if (!text(id, 160) || this.rooms.some(room => room.id === id) || !Number.isSafeInteger(savedAt) || savedAt < 0) {
      throw new SavedRoomsError('invalid-arguments')
    }
    const room = { ...source, id, savedAt }
    // Newly saved rooms appear at the top while preserving any custom order for existing entries.
    this.persist([room, ...this.rooms], this.customOrder)
    return { ...room }
  }

  /**
   * Batch-import canonical platform rooms for one target role in a single persistence step.
   * Deduplicates strictly per `(role, platform, key/canonicalKey)` matching `save()` and `recordAttempt()`,
   * validates and deduplicates before allocating remaining `MAX_SAVED_ROOMS` capacity, and skips disk I/O
   * when nothing new is added.
   */
  saveMany(raw: unknown): ImportSavedRoomsResult {
    const envelope = fields(raw, ['role', 'notify', 'items'])
    if ((envelope.role !== 'official' && envelope.role !== 'commentary')
      || (envelope.notify !== undefined && typeof envelope.notify !== 'boolean')
      || utilTypes.isProxy(envelope.items)
      || !Array.isArray(envelope.items)
      || envelope.items.length === 0
      || envelope.items.length > MAX_IMPORT_ITEMS
      || Object.getPrototypeOf(envelope.items) !== Array.prototype
      || Reflect.ownKeys(envelope.items).length !== envelope.items.length + 1) {
      throw new SavedRoomsError('invalid-arguments')
    }
    const role = envelope.role
    const enableNotify = envelope.notify === true

    const existingKeys = new Set<string>()
    for (const room of this.rooms) {
      if (room.role !== role) continue
      existingKeys.add(`${room.platform}\0${savedRoomKey(room.platform, room.input)}`)
      existingKeys.add(`${room.platform}\0${savedRoomCanonicalKey(room)}`)
    }

    const validCandidates: Array<{ platform: string; input: string; label: string }> = []
    let skippedExistingCount = 0
    let invalidCount = 0
    for (let index = 0; index < envelope.items.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(envelope.items, String(index))
      if (!descriptor || !('value' in descriptor)) {
        throw new SavedRoomsError('invalid-arguments')
      }
      let item: Record<string, unknown>
      try {
        item = fields(descriptor.value, ['platform', 'input', 'label'])
      } catch {
        invalidCount++
        continue
      }
      const allowedPlatform = isFollowingPlatform(item.platform)
        || (typeof item.platform === 'string' && isValidPluginPlatformId(item.platform) && this.isPluginPlatform?.(item.platform) === true)
      if (!allowedPlatform || typeof item.input !== 'string') {
        invalidCount++
        continue
      }
      const canonical = canonicalImportSource(item.platform as string, item.input)
      const label = cleanImportLabel(item.label)
      if (!canonical || !label) {
        invalidCount++
        continue
      }
      const key = `${item.platform as string}\0${savedRoomKey(item.platform as string, canonical)}`
      if (existingKeys.has(key)) {
        skippedExistingCount++
        continue
      }
      existingKeys.add(key)
      validCandidates.push({ platform: item.platform as string, input: canonical, label })
    }

    const remainingCapacity = Math.max(0, MAX_SAVED_ROOMS - this.rooms.length)
    const toAdd = validCandidates.slice(0, remainingCapacity)
    const skippedLimitCount = Math.max(0, validCandidates.length - toAdd.length)

    if (toAdd.length === 0) {
      return {
        addedCount: 0,
        skippedExistingCount,
        skippedLimitCount,
        invalidCount,
      }
    }

    const savedAt = this.now()
    if (!Number.isSafeInteger(savedAt) || savedAt < 0) {
      throw new SavedRoomsError('invalid-arguments')
    }
    const usedIds = new Set(this.rooms.map(room => room.id))
    const addedRooms: SavedRoom[] = []
    for (const candidate of toAdd) {
      const id = this.id()
      if (!text(id, 160) || usedIds.has(id)) {
        throw new SavedRoomsError('invalid-arguments')
      }
      usedIds.add(id)
      const room: SavedRoom = {
        role,
        platform: candidate.platform,
        input: candidate.input,
        label: candidate.label,
        id,
        savedAt,
        ...(enableNotify ? { notify: true } : {}),
      }
      addedRooms.push(room)
    }

    // Prepend the newly imported batch in input order while preserving existing custom order.
    this.persist([...addedRooms, ...this.rooms], this.customOrder)
    return {
      addedCount: addedRooms.length,
      skippedExistingCount,
      skippedLimitCount,
      invalidCount,
    }
  }

  setNotify(input: unknown): SavedRoom {
    const { id, notify } = fields(input, ['id', 'notify'])
    if (!text(id, 160) || typeof notify !== 'boolean') throw new SavedRoomsError('invalid-arguments')
    const current = this.rooms.find(room => room.id === id)
    if (!current) throw new SavedRoomsError('invalid-arguments')
    const updated = { ...current }
    if (notify) updated.notify = true
    else delete updated.notify
    this.persist(this.rooms.map(room => room.id === id ? updated : room))
    return structuredClone(updated)
  }

  remove(input: unknown): { removed: boolean } {
    const { id } = fields(input, ['id'])
    if (!text(id, 160)) throw new SavedRoomsError('invalid-arguments')
    if (!this.rooms.some(room => room.id === id)) return { removed: false }
    const remaining = this.rooms.filter(room => room.id !== id)
    this.persist(remaining, this.customOrder && remaining.length > 0)
    return { removed: true }
  }

  reorder(input: unknown): SavedRoom[] {
    const raw = fields(input, ['ids'])
    if (!Object.hasOwn(raw, 'ids')) throw new SavedRoomsError('invalid-arguments')
    const ids = roomIds(raw.ids)
    if (ids.length !== this.rooms.length) throw new SavedRoomsError('invalid-arguments')
    if (ids.length === 0) return []
    const byId = new Map(this.rooms.map(room => [room.id, room]))
    const reordered: SavedRoom[] = []
    for (const id of ids) {
      const room = byId.get(id)
      if (!room) throw new SavedRoomsError('invalid-arguments')
      reordered.push(room)
    }
    if (this.needsMigration || this.dirty || this.writing || this.legacyNotificationIds.length > 0) {
      this.persist(reordered, true, true)
    } else {
      try { this.saveOrder(reordered) } catch { throw new SavedRoomsError('storage-failed') }
      this.rooms = reordered
      this.customOrder = true
    }
    return structuredClone(this.rooms)
  }

  /** A failed attempt never replaces the last successful metadata snapshot. */
  recordAttempt(id: string, attemptedAt: number, result: SavedRoomMetadata | string, options?: { deferPersist?: boolean }): void {
    const current = this.rooms.find(room => room.id === id)
    if (!current) return
    if (!timestamp(attemptedAt)) throw new SavedRoomsError('invalid-arguments')
    const updated: SavedRoom = { ...current, lastAttemptAt: attemptedAt, refreshError: typeof result === 'string' ? result : null }
    let nextRooms: SavedRoom[]
    if (typeof result !== 'string') {
      updated.metadata = validateMetadata(result)
      const canonical = savedRoomCanonicalKey(updated)
      const aliases = this.rooms.filter(room => room.role === current.role && room.platform === current.platform
        && (room.id === id || savedRoomCanonicalKey(room) === canonical))
      if (aliases.length > 1) {
        const kept = aliases.reduce((left, right) => {
          if (left.savedAt !== right.savedAt) return left.savedAt < right.savedAt ? left : right
          return left.id <= right.id ? left : right
        })
        const removed = new Set(aliases.filter(room => room.id !== kept.id).map(room => room.id))
        const notify = aliases.some(room => room.notify === true)
        const merged: SavedRoom = { ...kept, metadata: updated.metadata, lastAttemptAt: attemptedAt, refreshError: null }
        if (notify) merged.notify = true
        else delete merged.notify
        nextRooms = this.rooms.filter(room => !removed.has(room.id)).map(room => room.id === kept.id ? merged : room)
      } else {
        nextRooms = this.rooms.map(room => room.id === id ? updated : room)
      }
    } else {
      nextRooms = this.rooms.map(room => room.id === id ? updated : room)
    }
    if (options?.deferPersist && nextRooms.length === this.rooms.length) {
      this.rooms = structuredClone(nextRooms)
      this.dirty = true
      return
    }
    this.persist(nextRooms)
  }

  /** Coalesce deferred background metadata updates into a single asynchronous disk write. */
  flush(): Promise<void> {
    const run = this.flushing.catch(() => undefined).then(async () => {
      while (this.dirty) {
        this.dirty = false
        this.writing = true
        try {
          if (this.needsMigration) this.persist(this.rooms)
          else await this.writeSnapshot(this.rooms, true)
          this.legacyNotificationIds = []
        } catch {
          this.dirty = true
          throw new SavedRoomsError('storage-failed')
        } finally {
          this.writing = false
        }
      }
    })
    this.flushing = run
    return run
  }

  private persist(rooms: SavedRoom[], customOrder = this.customOrder, reordered = false): void {
    const updateOrder = reordered || this.needsMigration || (this.customOrder && rooms.length !== this.rooms.length)
    let orderWritten = false
    try {
      if (updateOrder) {
        this.saveOrder(customOrder ? rooms : [])
        orderWritten = true
      }
      this.writeSnapshot(rooms, false)
    } catch {
      if (orderWritten) {
        try { this.saveOrder(this.customOrder ? this.rooms : []) }
        catch { /* IDs absent from the main file are ignored on load. */ }
      }
      throw new SavedRoomsError('storage-failed')
    }
    this.rooms = structuredClone(rooms)
    this.customOrder = customOrder && rooms.length > 0
    this.needsMigration = false
    this.legacyNotificationIds = []
    this.dirty = false
  }

  private writeSnapshot(rooms: SavedRoom[], allowAsync: boolean): void | Promise<void> {
    const snapshot: SavedRoomsStorage = { version: 1, rooms: structuredClone(rooms.map(({ notify: _notify, ...room }) => room)) }
    const ids = notificationIds(rooms)
    const saved = this.savedNotificationIds ?? []
    if (ids.length === saved.length && ids.every((id, index) => id === saved[index])) {
      return allowAsync && this.store.saveAsync ? this.store.saveAsync(snapshot) : this.store.save(snapshot)
    }

    // Store the flags before stripping them from a legacy file. Keep both writes synchronous
    // so a foreground mutation cannot interleave with a preference change during a flush.
    const previous = this.savedNotificationIds ?? this.legacyNotificationIds
    this.saveNotifications(ids)
    try { this.store.save(snapshot) }
    catch (error) {
      try { this.saveNotifications(previous) }
      catch { this.dirty = true }
      throw error
    }
  }

  private saveNotifications(ids: string[]): void {
    if (!this.notificationStore) throw new SavedRoomsError('storage-failed')
    this.notificationStore.save({ version: 1, roomIds: [...ids] })
    this.savedNotificationIds = ids
  }

  private saveOrder(rooms: SavedRoom[]): void {
    if (!this.orderStore) throw new SavedRoomsError('storage-failed')
    this.orderStore.save({ version: 1, customOrder: true, order: rooms.map(room => room.id) })
  }
}

const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function validateMetadata(raw: unknown): SavedRoomMetadata {
  const row = fields(raw, ['roomId', 'url', 'nickname', 'avatarUrl', 'title', 'coverUrl', 'status', 'lastStartedAt', 'startTimeSource', 'collectedAt'])
  const optionalText = (value: unknown, max: number) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
  const image = (value: unknown) => value === null || (typeof value === 'string' && /^\/room-image\/[a-f0-9]{64}\.(?:png|jpg|webp|gif)$/.test(value))
  if (!text(row.roomId, 160) || !text(row.url, 500) || !/^https:\/\//.test(row.url)
    || !optionalText(row.nickname, 200) || !optionalText(row.title, 500) || !image(row.avatarUrl) || !image(row.coverUrl)
    || !['live', 'offline', 'replay', 'unknown'].includes(String(row.status)) || !timestamp(row.collectedAt)
    || (row.lastStartedAt !== null && (!timestamp(row.lastStartedAt) || row.lastStartedAt > row.collectedAt))
    || ![null, 'platform', 'observed'].includes(row.startTimeSource as null)
    || ((row.lastStartedAt === null) !== (row.startTimeSource === null))) throw new SavedRoomsError('invalid-arguments')
  return structuredClone(row) as unknown as SavedRoomMetadata
}
