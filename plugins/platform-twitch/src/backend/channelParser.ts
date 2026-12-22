/**
 * Twitch channel login and URL parser with full parity to Fy1Sync's channel rules.
 */

import type { PluginRoomResolution } from '../../../../packages/plugin-sdk'
import { TWITCH_PLATFORM_LABEL } from './constants'

export const TWITCH_LOGIN_RE = /^[a-z0-9_]{3,25}$/
const TWITCH_RAW_LOGIN_RE = /^[a-zA-Z0-9_]{3,25}$/
const TWITCH_PREFIX_RE = /^twitch:([a-zA-Z0-9_]{3,25})$/i
const TWITCH_HOST_RE = /(^|\.)twitch\.tv$/i

/** First path segments that belong to Twitch itself, so they can never be a channel. */
const RESERVED_PATHS = new Set([
  'videos',
  'directory',
  'settings',
  'downloads',
  'store',
  'subscriptions',
  'popout',
  'moderator',
  'p',
  'search',
  'inventory',
  'drops',
  'wallet',
  'login',
  'signup',
  'turbo',
  'bits',
  'jobs',
  'prime',
  'activate',
  'friends',
  'messages',
  'team',
  'squad',
  'products',
  'u',
])

/** Second path segments that still address the channel rather than one of its recorded assets. */
const CHANNEL_TABS = new Set(['about', 'schedule', 'videos', 'clips', 'collections', 'home'])

/** Accepts a bare channel name or any twitch.tv URL that names one. */
export function parseTwitchChannel(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  if (TWITCH_RAW_LOGIN_RE.test(trimmed)) return trimmed.toLowerCase()

  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!TWITCH_HOST_RE.test(url.hostname)) return null

  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length === 0) return null
  // /videos/123 is a VOD, and reserved Twitch sections are never channels.
  if (RESERVED_PATHS.has(segments[0]!.toLowerCase())) return null
  // /<channel>/clip/<slug> or /<channel>/videos/<id> names a recorded asset, not the live stream.
  if (segments.length > 2) return null
  if (segments.length === 2 && !CHANNEL_TABS.has(segments[1]!.toLowerCase())) return null

  const candidate = segments[0]!.toLowerCase()
  return TWITCH_LOGIN_RE.test(candidate) ? candidate : null
}

/** Accepts a bare channel login, an explicit `twitch:<login>` prefix, or a Twitch channel URL. */
export function parseTwitchChannelOrPrefixed(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  const prefixed = TWITCH_PREFIX_RE.exec(trimmed)
  if (prefixed) return prefixed[1]!.toLowerCase()
  return parseTwitchChannel(trimmed)
}

/**
 * Global input classification hook for `PlatformHostRouter.classifyMediaInput`.
 * Only claims explicit `twitch:<login>` prefixes or `twitch.tv` / `*.twitch.tv` URLs so bare
 * words never hijack other platforms.
 */
export function matchTwitchInput(input: string): {
  readonly matched: true
  readonly roomId: string
  readonly canonicalUrl: string
  readonly label: string
} | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  const prefixed = TWITCH_PREFIX_RE.exec(trimmed)
  if (prefixed) {
    const login = prefixed[1]!.toLowerCase()
    return {
      matched: true,
      roomId: login,
      canonicalUrl: `https://www.twitch.tv/${login}`,
      label: TWITCH_PLATFORM_LABEL,
    }
  }

  let host = ''
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      host = parsed.hostname
    }
  } catch {
    return null
  }
  if (!host || !TWITCH_HOST_RE.test(host)) return null

  const channel = parseTwitchChannel(trimmed)
  if (!channel) return null
  return {
    matched: true,
    roomId: channel,
    canonicalUrl: `https://www.twitch.tv/${channel}`,
    label: TWITCH_PLATFORM_LABEL,
  }
}

/** Resolve canonical Twitch room identity from a URL, bare login, or `twitch:<login>`. */
export function resolveTwitchRoom(input: string): PluginRoomResolution | null {
  const channel = parseTwitchChannelOrPrefixed(input)
  if (!channel) return null
  return {
    roomId: channel,
    canonicalRoom: `twitch:${channel}`,
    displayRoom: channel,
    url: `https://www.twitch.tv/${channel}`,
  }
}
