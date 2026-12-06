/**
 * Sanitized broadcaster display names and vanity/short room IDs for UI labels.
 *
 * Pure display helpers — never used for stream acquisition, danmaku subscription,
 * camera bindings, or authentication scoping.
 */

const UNSAFE_NAME_RE = /:\/\/|\/\/[^\s]|\\|(?:^|[\s?&;])(?:token|sig|wsSecret|cookie|authorization)\s*[:=]|(?:^|\s)bearer\s+[A-Za-z0-9._~+/-]{8,}/i
const GENERIC_ROOM_LABEL_RE = /^(?:斗鱼|虎牙|哔哩哔哩|抖音)(?:直播)?(?:\s*[·/]\s*|\s+)[A-Za-z0-9_-]{1,64}$/

/** Sanitize an upstream streamer/channel display name for UI rendering. */
export function sanitizeStreamerName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned || UNSAFE_NAME_RE.test(cleaned)) return undefined
  return cleaned.slice(0, 80)
}

/** Sanitize a display-only vanity or short room identifier (e.g. Douyu `6657`, Bilibili `6`). */
export function sanitizeDisplayRoom(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 && raw <= 999_999_999_999 ? String(raw) : undefined
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  if (/^[1-9]\d{0,19}$/.test(trimmed) || /^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return trimmed
  return undefined
}

/** Combine platform prefix with a preferred streamer name or room ID without duplicating the platform name. */
export function formatPlatformDisplayName(
  platformLabel: string,
  streamerName?: string,
  displayRoom?: string,
): string | null {
  const name = sanitizeStreamerName(streamerName)
  if (name) {
    if (!platformLabel || name.toLowerCase().startsWith(platformLabel.toLowerCase())) return name
    return `${platformLabel} ${name}`
  }
  const room = sanitizeDisplayRoom(displayRoom)
  if (room) {
    return platformLabel ? `${platformLabel} ${room}` : room
  }
  return null
}

/** True when a persisted label is only an auto-generated `平台 房间号` fallback rather than a streamer or custom name. */
export function isGenericPlatformRoomLabel(label: string | undefined): boolean {
  if (!label) return true
  return GENERIC_ROOM_LABEL_RE.test(label.trim())
}
