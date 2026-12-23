/** Pure Twitch channel-URL parser shared by core dispatch and esports schedule matching. */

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
])

/** Second path segments that still address the channel rather than one of its assets. */
const CHANNEL_TABS = new Set(['about', 'schedule', 'videos', 'clips', 'collections', 'home'])

/** Accepts a bare channel name or any twitch.tv URL that names one. */
export function parseTwitchChannel(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  if (/^[a-zA-Z0-9_]{3,25}$/.test(trimmed)) return trimmed.toLowerCase()

  let url: URL
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (!/(^|\.)twitch\.tv$/i.test(url.hostname)) return null

  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length === 0) return null
  if (RESERVED_PATHS.has(segments[0]!.toLowerCase())) return null
  if (segments.length > 1 && !CHANNEL_TABS.has(segments[1]!.toLowerCase())) return null

  const candidate = segments[0]!.toLowerCase()
  return /^[a-zA-Z0-9_]{3,25}$/.test(candidate) ? candidate : null
}
