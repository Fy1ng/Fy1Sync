/**
 * Camera overlay configuration, per commentary room.
 *
 * A streamer's camera sits in the same place every time they go live, so the crop is saved
 * against the video's stable platform room identity and
 * comes back automatically next time. Separate from AppSettings on purpose: those are global
 * preferences, this is a small map that grows with the rooms a user watches.
 */

import type { RoiRect } from '../core/profileSchema'
import { savedRoomKey, savedRoomInput } from '../core/savedRoomIdentity'
import { parseDouyinInput } from '../core/douyinInput'
import { parseSourceInput } from '../core/mediaSources'
import { isRtmpScheme } from '../core/rtmpUrl'

export const CAMERA_STORAGE_KEY = 'stream-sync.camera.v1'
export const EPHEMERAL_RTMP_CAMERA_PREFIX = 'direct:rtmp-session:'
const MAX_ROOMS = 200
const MAX_EPHEMERAL_ROOMS = 32
const RTMP_KEY_PATTERN = /rtmps?:\/\//i

export function isEphemeralCameraKey(room: string | null | undefined): room is string {
  return typeof room === 'string' && room.startsWith(EPHEMERAL_RTMP_CAMERA_PREFIX)
}

function isForbiddenPersistedCameraKey(key: string): boolean {
  return isEphemeralCameraKey(key) || RTMP_KEY_PATTERN.test(key)
}

export interface CameraWindow {
  /** Position of the overlay on the stage, as fractions of the stage (top-left corner). */
  x: number
  y: number
  /** Overlay width as a fraction of the stage width; height follows the crop's aspect. */
  width: number
  radius: number
  border: number
}

export interface CameraConfig {
  /** Crop on the commentary picture, fractions of the video frame. */
  crop: RoiRect
  window: CameraWindow
  enabled: boolean
  updatedAt: number
}

export const DEFAULT_CAMERA_WINDOW: CameraWindow = { x: 0.02, y: 0.06, width: 0.22, radius: 10, border: 2 }

export type CameraStorage = Pick<Storage, 'getItem' | 'setItem'>

const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

export function normalizeCrop(raw: unknown): RoiRect | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<RoiRect>
  const x = clamp(r.x, 0, 1, Number.NaN)
  const y = clamp(r.y, 0, 1, Number.NaN)
  const w = clamp(r.w, 0, 1, Number.NaN)
  const h = clamp(r.h, 0, 1, Number.NaN)
  if (![x, y, w, h].every(Number.isFinite) || w < 0.02 || h < 0.02) return null
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) }
}

export function normalizeWindow(raw: unknown): CameraWindow {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<CameraWindow>
  const d = DEFAULT_CAMERA_WINDOW
  return {
    x: clamp(r.x, 0, 0.95, d.x),
    y: clamp(r.y, 0, 0.95, d.y),
    width: clamp(r.width, 0.08, 0.6, d.width),
    radius: clamp(r.radius, 0, 40, d.radius),
    border: clamp(r.border, 0, 8, d.border),
  }
}

function normalizeConfig(raw: unknown): CameraConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<CameraConfig>
  const crop = normalizeCrop(r.crop)
  if (!crop) return null
  return { crop, window: normalizeWindow(r.window), enabled: r.enabled !== false, updatedAt: clamp(r.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0) }
}

interface CameraSource { platform?: string; sourceRoom?: string; danmakuRoom?: string | null; label?: string; input?: string }
const ROOM_PLATFORMS = new Set(['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube'])

/** Only identities belonging to this video can choose its saved crop and placement. */
export function cameraRoomKey(source: CameraSource | null): string | null {
  if (!source) return null
  const platform = source.platform ?? 'source'
  if (platform === 'douyin') {
    // The sourceRoom is a broadcast session id. The public web room survives a restart.
    const ownRoom = /^douyin:([1-9]\d{0,19})$/.exec(source.danmakuRoom ?? '')?.[1]
    const parsed = parseDouyinInput(savedRoomInput(platform, source.input ?? ''))
    const webRoom = ownRoom ?? (parsed?.kind === 'room' ? parsed.room : undefined)
    if (webRoom) return `douyin:${webRoom}`
    if (parsed) return `douyin:${parsed.url}`
  } else if (source.sourceRoom) {
    if (platform === 'youtube' && /^UC[A-Za-z0-9_-]{22}$/.test(source.sourceRoom)) return savedRoomKey(platform, `https://www.youtube.com/channel/${source.sourceRoom}/live`)
    return `${platform}:${source.sourceRoom.replace(new RegExp(`^${platform}:`), '')}`
  }
  if (source.input && ROOM_PLATFORMS.has(platform)) {
    const parsed = parseSourceInput(savedRoomInput(platform, source.input))
    if (parsed.ok && parsed.platform === platform) return savedRoomKey(platform, source.input)
  }
  if (source.danmakuRoom && (!ROOM_PLATFORMS.has(platform) || !source.danmakuRoom.includes(':') || source.danmakuRoom.startsWith(`${platform}:`))) {
    return `${platform}:${source.danmakuRoom.replace(new RegExp(`^${platform}:`), '')}`
  }
  if (platform === 'douyin' && source.sourceRoom) return `douyin:${source.sourceRoom}`
  // Never derive a persisted localStorage key from an RTMP/RTMPS URL that may carry stream keys.
  if (source.input && isRtmpScheme(source.input)) return null
  const name = (source.input || source.label || '').trim()
  return name ? `${platform}:${name.slice(0, 200)}` : null
}

function cloneCameraConfig(config: CameraConfig | null | undefined): CameraConfig | null {
  return config ? { ...config, crop: { ...config.crop }, window: { ...config.window } } : null
}

function parseStoredCameraRooms(raw: string | null | undefined): {
  rooms: Record<string, CameraConfig | null>
  needsScrub: boolean
  malformedWithRtmp: boolean
} {
  const rooms: Record<string, CameraConfig | null> = {}
  if (!raw) return { rooms, needsScrub: false, malformedWithRtmp: false }
  const hasRawRtmp = RTMP_KEY_PATTERN.test(raw)
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { rooms: {}, needsScrub: false, malformedWithRtmp: hasRawRtmp }
    }
    let needsScrub = hasRawRtmp
    for (const [key, value] of Object.entries(parsed)) {
      if (isForbiddenPersistedCameraKey(key)) {
        needsScrub = true
        continue
      }
      const config = normalizeConfig(value)
      if (key.length <= 220 && config) rooms[key] = config
      else if (value === null && key.length <= 220) rooms[key] = null
    }
    return { rooms, needsScrub, malformedWithRtmp: false }
  } catch {
    return { rooms: {}, needsScrub: false, malformedWithRtmp: hasRawRtmp }
  }
}

export class CameraStore {
  private rooms: Record<string, CameraConfig | null>
  private readonly ephemeral = new Map<string, CameraConfig | null>()
  private readonly listeners = new Set<() => void>()

  /** Strictly read-only lookup directly from storage without constructing a store or writing back. */
  static peekFromStorage(
    storage: Pick<Storage, 'getItem'> | null,
    room: string | null,
    aliases: string[],
  ): CameraConfig | null {
    if (!room || isEphemeralCameraKey(room) || isForbiddenPersistedCameraKey(room)) return null
    let raw: string | null | undefined
    try {
      raw = storage?.getItem(CAMERA_STORAGE_KEY)
    } catch {
      raw = null
    }
    if (!raw) return null
    const { rooms } = parseStoredCameraRooms(raw)
    if (Object.hasOwn(rooms, room)) return cloneCameraConfig(rooms[room])
    for (const key of aliases) {
      if (isForbiddenPersistedCameraKey(key)) continue
      const candidate = rooms[key]
      if (candidate) return cloneCameraConfig(candidate)
    }
    return null
  }

  constructor(private readonly storage: CameraStorage | null) {
    let raw: string | null | undefined
    try {
      raw = storage?.getItem(CAMERA_STORAGE_KEY)
    } catch {
      raw = null
    }
    const { rooms, needsScrub, malformedWithRtmp } = parseStoredCameraRooms(raw)
    this.rooms = rooms
    if (malformedWithRtmp) {
      this.persist({})
    } else if (needsScrub) {
      this.persist()
    }
  }

  private setEphemeralEntry(room: string, value: CameraConfig | null): void {
    this.ephemeral.delete(room)
    this.ephemeral.set(room, value)
    while (this.ephemeral.size > MAX_EPHEMERAL_ROOMS) {
      const oldest = this.ephemeral.keys().next().value
      if (oldest === undefined) break
      this.ephemeral.delete(oldest)
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emitChange(): void {
    for (const listener of this.listeners) listener()
  }

  clearEphemeral(room: string | null | undefined): void {
    if (isEphemeralCameraKey(room) && this.ephemeral.delete(room)) {
      this.emitChange()
    }
  }

  get(room: string | null): CameraConfig | null {
    if (!room) return null
    if (isEphemeralCameraKey(room)) return cloneCameraConfig(this.ephemeral.get(room))
    if (isForbiddenPersistedCameraKey(room)) return null
    return cloneCameraConfig(this.rooms[room])
  }

  /** Read-only lookup matching `getCompatible` semantics without mutating `this.rooms` or persisting. */
  peekCompatible(room: string | null, aliases: string[]): CameraConfig | null {
    if (!room) return null
    if (isEphemeralCameraKey(room)) {
      return this.ephemeral.has(room) ? cloneCameraConfig(this.ephemeral.get(room)) : null
    }
    if (isForbiddenPersistedCameraKey(room)) return null
    const current = this.get(room)
    if (current || Object.hasOwn(this.rooms, room)) return current
    return aliases
      .filter(key => !isForbiddenPersistedCameraKey(key))
      .map(key => this.get(key))
      .find(Boolean) ?? null
  }

  /** Copy only a confirmed source's own legacy keys, preserving both records. */
  getCompatible(room: string | null, aliases: string[]): CameraConfig | null {
    if (!room) return null
    if (isEphemeralCameraKey(room)) {
      // Ephemeral RTMP mounts stay strictly in-memory, preserving explicit `null` tombstones.
      return this.ephemeral.has(room) ? cloneCameraConfig(this.ephemeral.get(room)) : null
    }
    if (isForbiddenPersistedCameraKey(room)) return null
    const current = this.get(room)
    if (current || Object.hasOwn(this.rooms, room)) return current
    const legacy = aliases.filter(key => !isForbiddenPersistedCameraKey(key)).map(key => this.get(key)).find(Boolean) ?? null
    if (legacy && Object.values(this.rooms).filter(Boolean).length < MAX_ROOMS) {
      this.rooms = { ...this.rooms, [room]: legacy }
      this.persist()
    }
    return legacy
  }

  set(room: string, config: CameraConfig): void {
    const normalized = normalizeConfig(config)
    if (!normalized) return
    if (isEphemeralCameraKey(room)) {
      this.setEphemeralEntry(room, normalized)
      this.emitChange()
      return
    }
    if (isForbiddenPersistedCameraKey(room)) return
    this.rooms = { ...this.rooms, [room]: normalized }
    // Oldest rooms go first once the map is full; nobody keeps 200 streamers' crops in use.
    const keys = Object.keys(this.rooms).filter(key => this.rooms[key] !== null)
    if (keys.length > MAX_ROOMS) {
      keys.sort((a, b) => this.rooms[a]!.updatedAt - this.rooms[b]!.updatedAt)
      for (const key of keys.slice(0, keys.length - MAX_ROOMS)) delete this.rooms[key]
    }
    this.persist()
    this.emitChange()
  }

  remove(room: string): boolean {
    if (isEphemeralCameraKey(room)) {
      this.setEphemeralEntry(room, null)
      this.emitChange()
      return true
    }
    if (isForbiddenPersistedCameraKey(room)) return false
    // Keep legacy aliases intact, but never resurrect them over explicit removal.
    const next = { ...this.rooms, [room]: null }
    if (!this.persist(next)) return false
    this.rooms = next
    this.emitChange()
    return true
  }

  private persist(rooms = this.rooms): boolean {
    const safe: Record<string, CameraConfig | null> = {}
    for (const [key, value] of Object.entries(rooms)) {
      if (!isForbiddenPersistedCameraKey(key)) safe[key] = value
    }
    try {
      this.storage?.setItem(CAMERA_STORAGE_KEY, JSON.stringify(safe))
      return true
    } catch {
      return false
    }
  }
}

/** Only the input associated with this confirmed video is eligible for compatibility. */
export function cameraLegacyKeys(source: (CameraSource & { input: string }) | null): string[] {
  if (!source) return []
  if (source.platform !== 'douyu') {
    const platform = source.platform ?? 'source'
    const keys: string[] = []
    if (!isRtmpScheme(source.input)) {
      keys.push(`${platform}:${source.input.trim().slice(0, 200)}`)
    }
    if (source.sourceRoom) keys.push(`${platform}:${source.sourceRoom}`)
    if (source.danmakuRoom) keys.push(`${platform}:${source.danmakuRoom}`)
    if (!isRtmpScheme(source.input)) {
      const ownInput = parseSourceInput(savedRoomInput(platform, source.input))
      if (ownInput.ok && ownInput.platform === platform) keys.push(savedRoomKey(platform, source.input))
    }
    const current = cameraRoomKey(source)
    return [...new Set(keys)].filter(key => key !== current && !isForbiddenPersistedCameraKey(key))
  }
  if (!source.sourceRoom || !/^[1-9][0-9]{0,11}$/.test(source.sourceRoom)) return []
  const input = source.input.trim()
  let alias = /^[1-9][0-9]{0,11}$/.test(input) ? input : null
  try {
    const url = new URL(/^https?:/i.test(input) ? input : `https://${input}`)
    if (/(^|\.)douyu\.com$/i.test(url.hostname)) alias = url.searchParams.get('rid') ?? url.pathname.split('/').filter(Boolean).reverse().find(part => /^[1-9][0-9]{0,11}$/.test(part)) ?? null
  } catch { /* Not a room URL. */ }
  return [...new Set([...(alias && alias !== source.sourceRoom ? [`douyu:${alias}`] : []), `douyu:${input.slice(0, 200)}`])].filter(key => key !== `douyu:${source.sourceRoom}` && !isForbiddenPersistedCameraKey(key))
}
