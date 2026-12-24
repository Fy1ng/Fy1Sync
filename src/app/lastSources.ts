import { isValidPluginPlatformId } from '../../packages/plugin-sdk'
import { getPlatformLabel, parseSourceInput } from '../core/mediaSources'
import { isRtmpScheme } from '../core/rtmpUrl'
import { savedRoomInput } from '../core/savedRoomIdentity'
import { roomFromInput } from '../core/sourceDanmaku'
import { formatPlatformDisplayName, isGenericPlatformRoomLabel, sanitizeDisplayRoom, sanitizeStreamerName } from '../core/streamerName'
import type { MediaDescriptor, PlatformId, SourceRole } from '../core/types'

export const LAST_SOURCES_STORAGE_KEY = 'stream-sync.last-sources.v1'
export interface LastSource {
  input: string
  platform: PlatformId
  label: string
  customLabel?: boolean
  streamerName?: string
  displayRoom?: string
}
export type LastSources = Partial<Record<SourceRole, LastSource>>
type StoragePort = Pick<Storage, 'getItem' | 'setItem'>
const BUILTIN_PLATFORMS = new Set(['youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct', 'test'])
const RTMP_SCHEME_TEXT = /rtmps?:\/\//i

function isPersistablePlatform(platform: unknown): platform is PlatformId {
  return typeof platform === 'string' && (BUILTIN_PLATFORMS.has(platform) || isValidPluginPlatformId(platform))
}

function storage(): StoragePort | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

function validate(raw: unknown): LastSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Partial<LastSource>
  if (typeof value.input !== 'string' || !value.input.trim() || value.input.length > 8192 || /[\x00-\x1f\x7f]/.test(value.input)
    || !isPersistablePlatform(value.platform) || typeof value.label !== 'string' || value.label.length > 200) return null
  // Never persist RTMP/RTMPS URLs in localStorage because playpath/query commonly carry stream keys.
  if (isRtmpScheme(value.input)) return null
  let input = savedRoomInput(value.platform, value.input)
  if (isRtmpScheme(input)) return null
  // Renderer capabilities, file paths and blob URLs cannot survive an application restart.
  if (value.platform === 'test') {
    if (!/^\/test-sources\/(?:[\w-]+\/)*[\w.-]+\.(?:mp4|m3u8|webm|mov|mkv|ts)$/.test(input)) return null
  } else {
    if (!/^https?:\/\//i.test(input)) {
      if (input.startsWith('/') || input.includes('://')) return null
      input = `https://${input}`
    }
    try {
      const url = new URL(input)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || (url.port && value.platform !== 'direct')) return null
    } catch { return null }
  }
  const parsed = parseSourceInput(input)
  if (!parsed.ok) return null
  if (BUILTIN_PLATFORMS.has(value.platform)) {
    if (parsed.platform !== value.platform) return null
  } else if (value.platform === 'ytdlp-generic') {
    if (parsed.platform !== 'direct') return null
  } else if (parsed.platform === 'test') {
    return null
  }
  const customLabel = value.platform === 'direct' && value.customLabel === true ? true : undefined
  // Strip control characters and any embedded RTMP/RTMPS URLs (which may carry stream keys) from persisted labels.
  const label = value.label
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/rtmps?:\/\/[^\r\n]*/gi, '')
    .trim()
  const streamerName = value.platform === 'direct' || value.platform === 'test' ? undefined : sanitizeStreamerName(value.streamerName)
  const displayRoom = value.platform === 'direct' || value.platform === 'test' ? undefined : sanitizeDisplayRoom(value.displayRoom)
  return {
    input,
    platform: value.platform,
    label,
    ...(customLabel ? { customLabel } : {}),
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
  }
}

/** Store only reusable user inputs, never resolved media URLs, RTMP keys, headers or session cookies. */
export function lastSource(descriptor: MediaDescriptor): LastSource | null {
  if (descriptor.platform === 'file' || descriptor.kind === 'file') return null
  if (isRtmpScheme(descriptor.input) || isRtmpScheme(descriptor.url)) return null
  const parsed = parseSourceInput(descriptor.input)
  const platform = descriptor.platform ?? (parsed.ok ? parsed.platform : 'direct')
  const input = platform === 'youtube' && /^UC[A-Za-z0-9_-]{22}$/.test(descriptor.sourceRoom ?? '')
    ? `https://www.youtube.com/channel/${descriptor.sourceRoom}/live` : descriptor.input
  const streamerName = platform === 'direct' || platform === 'test' ? undefined : sanitizeStreamerName(descriptor.streamerName)
  const displayRoom = platform === 'direct' || platform === 'test' ? undefined : sanitizeDisplayRoom(descriptor.displayRoom)
  const platformName = getPlatformLabel(platform)
  let preferredLabel = descriptor.label
  if (!(platform === 'direct' && descriptor.customLabel)) {
    if (streamerName) {
      preferredLabel = formatPlatformDisplayName(platformName, streamerName) ?? descriptor.label
    } else if (isGenericPlatformRoomLabel(descriptor.label)) {
      const vanityRoom = displayRoom ?? roomFromInput(input) ?? undefined
      preferredLabel = formatPlatformDisplayName(platformName, undefined, vanityRoom) ?? descriptor.label
    }
  }
  return validate({
    input,
    platform,
    label: preferredLabel.slice(0, 200),
    ...(platform === 'direct' && descriptor.customLabel ? { customLabel: true } : {}),
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
  })
}

/**
 * Resolve the user-facing display label for a persisted last-source entry.
 * Prefers broadcaster name (persisted or matched from saved rooms), then vanity/short room ID,
 * upgrading legacy `斗鱼 6979222` entries automatically without mutating the stored input.
 */
export function lastSourceDisplayTitle(entry: LastSource, savedNickname?: string | null): string {
  if (entry.platform === 'direct' && entry.customLabel) {
    return entry.label || entry.input
  }
  const platformName = getPlatformLabel(entry.platform)
  const streamer = sanitizeStreamerName(entry.streamerName) ?? sanitizeStreamerName(savedNickname)
  if (streamer) {
    return formatPlatformDisplayName(platformName, streamer) ?? streamer
  }
  if (entry.label && !isGenericPlatformRoomLabel(entry.label)) {
    return entry.label
  }
  const vanityRoom = sanitizeDisplayRoom(entry.displayRoom) ?? roomFromInput(entry.input) ?? undefined
  if (vanityRoom) {
    return formatPlatformDisplayName(platformName, undefined, vanityRoom) ?? (entry.label || entry.input)
  }
  return entry.label || entry.input
}

function scrubStorage(port: StoragePort | null, clean: LastSources): void {
  try { port?.setItem(LAST_SOURCES_STORAGE_KEY, JSON.stringify({ version: 1, sources: clean })) }
  catch { /* Read-only storage must not prevent returning valid roles. */ }
}

export function loadLastSources(port: StoragePort | null = storage()): LastSources {
  let text: string | null | undefined
  try {
    text = port?.getItem(LAST_SOURCES_STORAGE_KEY)
  } catch {
    return {}
  }
  if (!text) return {}
  const containsRtmp = RTMP_SCHEME_TEXT.test(text)
  if (text.length > 32_768) {
    if (containsRtmp) scrubStorage(port, {})
    return {}
  }
  try {
    const data = JSON.parse(text) as { version?: unknown; sources?: Record<string, unknown> }
    if (data.version !== 1 || !data.sources || typeof data.sources !== 'object' || Array.isArray(data.sources)) {
      if (containsRtmp) scrubStorage(port, {})
      return {}
    }
    const result: LastSources = {}
    let needsScrub = containsRtmp
    for (const key of Object.keys(data.sources)) {
      if (key !== 'official' && key !== 'commentary') needsScrub = true
    }
    for (const role of ['official', 'commentary'] as const) {
      if (!Object.hasOwn(data.sources, role) || data.sources[role] === undefined) continue
      const source = validate(data.sources[role])
      if (source) result[role] = source
      else needsScrub = true
    }
    if (needsScrub) scrubStorage(port, result)
    return result
  } catch {
    if (containsRtmp) scrubStorage(port, {})
    return {}
  }
}

export function saveLastSources(sources: LastSources, port: StoragePort | null = storage()): void {
  const safe: LastSources = {}
  for (const role of ['official', 'commentary'] as const) {
    const validated = validate(sources[role])
    if (validated) safe[role] = validated
  }
  try { port?.setItem(LAST_SOURCES_STORAGE_KEY, JSON.stringify({ version: 1, sources: safe })) }
  catch { /* Storage failure must not interrupt playback. */ }
}
