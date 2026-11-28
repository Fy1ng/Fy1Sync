import { randomUUID } from 'node:crypto'
import { types as utilTypes } from 'node:util'
import { validateDirectHeaders } from '../src/core/directStream'
import { parseSourceInput } from '../src/core/mediaSources'
import { parseDouyinInput } from '../src/core/douyinInput'
import type { SavedRoom, SavedRoomMetadata, SaveRoomInput } from './featureContracts'
import { savedRoomInput, savedRoomKey } from '../src/core/savedRoomIdentity'
import { PrivateJsonStore } from './privateJsonStore'

interface Storage<T> { load(): unknown; save(value: T): void }
interface SavedRoomOrder { version: 1; customOrder: true; order: string[] }
export interface SavedRoomsStorage { version: 1; rooms: SavedRoom[] }
export interface SavedRoomsOptions {
  store?: Storage<SavedRoomsStorage>
  orderStore?: Storage<SavedRoomOrder>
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

function content(raw: unknown): SaveRoomInput {
  const value = fields(raw, ['role', 'input', 'platform', 'label', 'headers'])
  if ((value.role !== 'official' && value.role !== 'commentary')
    || typeof value.platform !== 'string' || !PLATFORMS.has(value.platform)
    || !text(value.input, value.platform === 'direct' ? 4096 : 500)
    || !text(value.label, 100)) {
    throw new SavedRoomsError('invalid-arguments')
  }
  const headers = validateDirectHeaders(value.headers)
  if (headers === null || (value.headers !== undefined && value.platform !== 'direct')) {
    throw new SavedRoomsError('invalid-arguments')
  }
  let input = value.input.trim()
  if (value.platform === 'douyin') {
    const selected = parseDouyinInput(input.replace(/^(?:douyin|抖音)\s*[:：]?\s*/i, ''))
    if (!selected) throw new SavedRoomsError('invalid-arguments')
    input = selected.url
  }
  // Only reusable network sources are eligible. In-app fixtures and filesystem paths are not.
  if (/^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/])/i.test(input)
    || (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^https?:\/\//i.test(input))) {
    throw new SavedRoomsError('invalid-arguments')
  }
  const parsed = parseSourceInput(savedRoomInput(value.platform, input))
  if (!parsed.ok || parsed.platform !== value.platform || !PLATFORMS.has(parsed.platform)) {
    throw new SavedRoomsError('invalid-arguments')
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
    const record = fields(descriptor.value, ['id', 'role', 'input', 'platform', 'label', 'headers', 'savedAt', 'metadata', 'lastAttemptAt', 'refreshError'])
    const source = content({
      role: record.role,
      input: record.input,
      platform: record.platform,
      label: record.label,
      ...(record.headers !== undefined ? { headers: record.headers } : {}),
    })
    const key = JSON.stringify([source.role, source.platform, source.input])
    if (!text(record.id, 160) || ids.has(record.id) || sources.has(key)
      || typeof record.savedAt !== 'number' || !Number.isSafeInteger(record.savedAt) || record.savedAt < 0) throw new Error()
    ids.add(record.id)
    sources.add(key)
    const room: SavedRoom = { ...source, id: record.id, savedAt: record.savedAt }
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

/** Main-process favorites with private atomic persistence and detached public snapshots. */
export class SavedRoomsStore {
  private rooms: SavedRoom[] = []
  private customOrder = false
  private needsMigration = false
  private readonly store: Storage<SavedRoomsStorage>
  private readonly orderStore?: Storage<SavedRoomOrder>
  private readonly now: () => number
  private readonly id: () => string

  constructor(root: string, options: SavedRoomsOptions = {}) {
    this.store = options.store ?? new PrivateJsonStore<SavedRoomsStorage>(root, 'rooms/saved.json')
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
      if (raw === undefined) return
      const loaded = storedRooms(raw)
      this.rooms = loaded.rooms
      this.needsMigration = loaded.legacyOrder !== undefined
      this.customOrder = loaded.legacyOrder === true && this.rooms.length > 0
    } catch {
      // Recover without rewriting the damaged file. Only an explicit later mutation replaces it.
      return
    }
    if (!this.needsMigration) this.customOrder = this.loadOrder()
    if (!this.customOrder) this.rooms.sort((left, right) => right.savedAt - left.savedAt)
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

  list(): SavedRoom[] {
    const copy = structuredClone(this.rooms)
    return this.customOrder ? copy : copy.sort((left, right) => right.savedAt - left.savedAt)
  }

  save(input: unknown): SavedRoom {
    const source = content(input)
    const key = savedRoomKey(source.platform, source.input)
    const existing = this.rooms.find(room => room.role === source.role && room.platform === source.platform
      && (savedRoomKey(room.platform, room.input) === key || (room.metadata && savedRoomKey(room.platform, room.metadata.url) === key)))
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
    try {
      this.saveOrder(reordered)
      if (this.needsMigration) this.saveRooms(reordered)
    } catch { throw new SavedRoomsError('storage-failed') }
    this.rooms = reordered
    this.customOrder = true
    this.needsMigration = false
    return structuredClone(this.rooms)
  }

  /** A failed attempt never replaces the last successful metadata snapshot. */
  recordAttempt(id: string, attemptedAt: number, result: SavedRoomMetadata | string): void {
    const current = this.rooms.find(room => room.id === id)
    if (!current) return
    if (!timestamp(attemptedAt)) throw new SavedRoomsError('invalid-arguments')
    const updated: SavedRoom = { ...current, lastAttemptAt: attemptedAt, refreshError: typeof result === 'string' ? result : null }
    if (typeof result !== 'string') {
      updated.metadata = validateMetadata(result)
      const canonical = savedRoomKey(current.platform, result.url)
      const aliases = this.rooms.filter(room => room.role === current.role && room.platform === current.platform
        && (room.id === id || savedRoomKey(room.platform, room.metadata?.url ?? room.input) === canonical))
      if (aliases.length > 1) {
        const kept = aliases.reduce((left, right) => {
          if (left.savedAt !== right.savedAt) return left.savedAt < right.savedAt ? left : right
          return left.id <= right.id ? left : right
        })
        const removed = new Set(aliases.filter(room => room.id !== kept.id).map(room => room.id))
        const remaining = this.rooms
          .filter(room => !removed.has(room.id))
          .map(room => room.id === kept.id ? { ...kept, metadata: updated.metadata, lastAttemptAt: attemptedAt, refreshError: null } : room)
        this.persist(remaining, this.customOrder && remaining.length > 0)
        return
      }
    }
    this.persist(this.rooms.map(room => room.id === id ? updated : room), this.customOrder)
  }

  private saveRooms(rooms: SavedRoom[]): void {
    this.store.save({ version: 1, rooms: structuredClone(rooms) })
  }

  private saveOrder(rooms: SavedRoom[]): void {
    if (!this.orderStore) throw new SavedRoomsError('storage-failed')
    this.orderStore.save({ version: 1, customOrder: true, order: rooms.map(room => room.id) })
  }

  private persist(rooms: SavedRoom[], customOrder: boolean): void {
    try {
      // Added IDs are ignored on load until the main file commits. Legacy files still use their inline order.
      if (this.needsMigration || (customOrder && rooms.length > this.rooms.length)) {
        this.saveOrder(customOrder ? rooms : [])
      }
      this.saveRooms(rooms)
    } catch { throw new SavedRoomsError('storage-failed') }
    if (!this.needsMigration && this.customOrder && rooms.length < this.rooms.length) {
      try { this.saveOrder(rooms) } catch { /* The main file has committed; missing IDs are ignored on load. */ }
    }
    this.rooms = structuredClone(rooms)
    this.customOrder = customOrder
    this.needsMigration = false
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
