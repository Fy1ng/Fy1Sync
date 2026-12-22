/**
 * YouTube URL, handle, video ID, and prefix parser with full parity to Fy1Sync's
 * `youtube.ts`, `mediaSources.ts`, and `savedRoomIdentity.ts` canonical video vs channel identity rules.
 */

import type { PluginRoomResolution } from '../../../../packages/plugin-sdk'
import {
  YOUTUBE_CHANNEL_ID_RE,
  YOUTUBE_HANDLE_RE,
  YOUTUBE_PLATFORM_LABEL,
  YOUTUBE_VIDEO_ID_RE,
} from './constants'

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com'])
const SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be'])
const EXPLICIT_PREFIX_RE = /^(?:youtube|yt)\s*:\s*(.+)$/i
const CHANNEL_PATH_RE = /^\/(?:channel|c|user)\/([a-zA-Z0-9_-]{1,100})(?:\/live)?$/
const HANDLE_PATH_RE = /^\/(@[^/?#\s]{1,100})(?:\/live)?$/
const LEGACY_CHANNEL_PATH_RE = /^\/([a-zA-Z0-9_-]{3,100})(?:\/live)?$/

/** First path segments that are YouTube's own pages, never an old-style channel name. */
const RESERVED_PATHS = new Set([
  'watch', 'live', 'embed', 'shorts', 'playlist', 'results', 'search', 'feed', 'feeds',
  'channel', 'user', 'hashtag', 'gaming', 'premium', 'music', 'kids', 'about', 'account',
  'signin', 'logout', 'upload', 'redirect', 'attribution_link', 'oembed', 'iframe_api',
  'get_video_info', 'clip', 'post', 'source', 'trending', 'explore', 'movies', 'browse',
  'storefront', 'shared', 'api', 'youtubei', 'error', 'signup', 'channels', 'red',
  'watch_popup', 'live_chat', 'studio', 'video', 'videos', 'community', 'podcasts',
  'news', 'courses', 'new',
])

export type YouTubeTargetKind = 'video' | 'channel'

export interface ParsedYouTubeTarget {
  readonly kind: YouTubeTargetKind
  /** Canonical playback/metadata URL (`https://www.youtube.com/watch?v=<id>` or `https://www.youtube.com/<channel>/live`). */
  readonly canonicalUrl: string
  /** Canonical room ID (`<videoId>`, `UC...`, `@handle`, `c/<slug>`, `user/<slug>`, or `<legacy>`). */
  readonly roomId: string
  /** Canonical saved-room identity key preserving video vs channel separation (`youtube:video:<id>` vs `youtube:/...`). */
  readonly canonicalKey: string
  /** Video ID when `kind === 'video'`. */
  readonly videoId?: string
  /** Channel ID (`UC...`) when explicitly known from input. */
  readonly channelId?: string
  /** `@handle` when explicitly known from input. */
  readonly handle?: string
}

function buildVideoTarget(videoId: string): ParsedYouTubeTarget {
  return {
    kind: 'video',
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    roomId: videoId,
    canonicalKey: `youtube:video:${videoId}`,
    videoId,
  }
}

function buildChannelTarget(
  cleanPathWithoutLive: string,
  roomId: string,
  extra?: { readonly channelId?: string; readonly handle?: string },
): ParsedYouTubeTarget {
  const normalizedPath = cleanPathWithoutLive.startsWith('/') ? cleanPathWithoutLive : `/${cleanPathWithoutLive}`
  const canonicalKey = `youtube:${normalizedPath.startsWith('/@') ? normalizedPath.toLowerCase() : normalizedPath}`
  return {
    kind: 'channel',
    canonicalUrl: `https://www.youtube.com${normalizedPath}/live`,
    roomId,
    canonicalKey,
    ...(extra?.channelId ? { channelId: extra.channelId } : {}),
    ...(extra?.handle ? { handle: extra.handle } : {}),
  }
}

/** Parse a bare or prefixed identifier token (`video:<id>`, `<11-char>`, `UC...`, `@handle`, `/channel/...`, `/c/...`, `/user/...`). */
function parseIdentifierToken(rawToken: string): ParsedYouTubeTarget | null {
  const token = rawToken.trim()
  if (!token || /[\x00-\x1f\x7f\s?#]/.test(token)) return null

  if (/^video:/i.test(token)) {
    const id = token.slice(6)
    return YOUTUBE_VIDEO_ID_RE.test(id) ? buildVideoTarget(id) : null
  }
  if (YOUTUBE_VIDEO_ID_RE.test(token)) {
    return buildVideoTarget(token)
  }
  if (YOUTUBE_CHANNEL_ID_RE.test(token)) {
    return buildChannelTarget(`/channel/${token}`, token, { channelId: token })
  }
  if (YOUTUBE_HANDLE_RE.test(token)) {
    const stripped = token.replace(/\/live$/i, '')
    return YOUTUBE_HANDLE_RE.test(stripped)
      ? buildChannelTarget(`/${stripped}`, stripped, { handle: stripped })
      : null
  }

  // Support slash-qualified channel paths like `channel/UC...`, `/channel/UC.../live`, `@esl/live`, `c/name`, `user/name`.
  const slashPath = (token.startsWith('/') ? token : `/${token}`).replace(/\/+$/, '')
  const handleMatch = HANDLE_PATH_RE.exec(slashPath)
  if (handleMatch) {
    const handle = handleMatch[1]!
    return buildChannelTarget(`/${handle}`, handle, { handle })
  }
  const channelPathMatch = /^\/(channel|c|user)\/([a-zA-Z0-9_-]{1,100})(?:\/live)?$/.exec(slashPath)
  if (channelPathMatch) {
    const prefix = channelPathMatch[1]!
    const slug = channelPathMatch[2]!
    if (prefix === 'channel') {
      return buildChannelTarget(`/channel/${slug}`, slug, YOUTUBE_CHANNEL_ID_RE.test(slug) ? { channelId: slug } : undefined)
    }
    return buildChannelTarget(`/${prefix}/${slug}`, `${prefix}/${slug}`)
  }
  return null
}

/** Parse a public YouTube watch/live/channel URL strictly rejecting untrusted hosts, ports, credentials, and reserved paths. */
export function parseYouTubeUrlTarget(input: string): ParsedYouTubeTarget | null {
  const trimmed = input.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null

  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password || url.port) return null

  const host = url.hostname.toLowerCase()
  const cleanPath = url.pathname.replace(/\/+$/, '')

  if (SHORT_HOSTS.has(host)) {
    const id = cleanPath.slice(1)
    return YOUTUBE_VIDEO_ID_RE.test(id) ? buildVideoTarget(id) : null
  }
  if (!YOUTUBE_HOSTS.has(host)) return null

  const videoId = cleanPath === '/watch'
    ? url.searchParams.get('v')
    : /^\/live\/([a-zA-Z0-9_-]{11})$/.exec(cleanPath)?.[1]
  if (videoId && YOUTUBE_VIDEO_ID_RE.test(videoId)) {
    return buildVideoTarget(videoId)
  }

  const handleMatch = HANDLE_PATH_RE.exec(cleanPath)
  if (handleMatch) {
    const handle = handleMatch[1]!
    return buildChannelTarget(`/${handle}`, handle, { handle })
  }

  if (CHANNEL_PATH_RE.test(cleanPath)) {
    const basePath = cleanPath.endsWith('/live') ? cleanPath.slice(0, -5) : cleanPath
    const parts = basePath.split('/').filter(Boolean)
    const prefix = parts[0]!
    const slug = parts[1]!
    if (prefix === 'channel') {
      return buildChannelTarget(`/channel/${slug}`, slug, YOUTUBE_CHANNEL_ID_RE.test(slug) ? { channelId: slug } : undefined)
    }
    return buildChannelTarget(`/${prefix}/${slug}`, `${prefix}/${slug}`)
  }

  // Legacy channel name directly after the host (e.g. youtube.com/PGL or youtube.com/BLASTPremier/live).
  const legacyMatch = LEGACY_CHANNEL_PATH_RE.exec(cleanPath)
  if (legacyMatch) {
    const slug = legacyMatch[1]!
    if (!RESERVED_PATHS.has(slug.toLowerCase())) {
      return buildChannelTarget(`/${slug}`, slug)
    }
  }

  return null
}

/**
 * Canonicalize any public YouTube URL (and optionally `youtube:<id>` / `yt:<id>` or bare IDs).
 * Returns `https://www.youtube.com/watch?v=<id>` for videos or `https://www.youtube.com/<channel>/live` for channels.
 */
export function parseYouTubeUrl(input: string): string | null {
  return parseYouTubeUrlTarget(input)?.canonicalUrl ?? null
}

/**
 * Parse a YouTube target from URL, `youtube:<id>`, `yt:<id>`, or (when `allowBareId` is true)
 * bare 11-char video ID, `UC...` channel ID, or `@handle`.
 */
export function parseYouTubeTarget(
  input: string,
  options?: { readonly allowBareId?: boolean },
): ParsedYouTubeTarget | null {
  const trimmed = input.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null

  const prefixed = EXPLICIT_PREFIX_RE.exec(trimmed)
  if (prefixed) {
    const inner = prefixed[1]!.trim()
    if (!inner) return null
    // Allow `youtube:https://...` or `youtube:youtu.be/...` as well as `youtube:<id>` / `yt:<id>`.
    if (/(?:^https?:\/\/|youtube\.com|youtu\.be)/i.test(inner)) {
      return parseYouTubeUrlTarget(inner)
    }
    return parseIdentifierToken(inner)
  }

  const fromUrl = parseYouTubeUrlTarget(trimmed)
  if (fromUrl) return fromUrl

  if (options?.allowBareId) {
    return parseIdentifierToken(trimmed)
  }

  return null
}

/** Extract an 11-character video ID from any YouTube watch/live/embed/short URL. */
export function extractVideoIdFromUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname.toLowerCase()
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    const videoId = SHORT_HOSTS.has(host)
      ? /^\/([^/]+)$/.exec(cleanPath)?.[1]
      : YOUTUBE_HOSTS.has(host)
        ? cleanPath === '/watch'
          ? parsed.searchParams.get('v')
          : /^\/(?:live|embed)\/([^/]+)$/.exec(cleanPath)?.[1]
        : null
    return videoId && YOUTUBE_VIDEO_ID_RE.test(videoId) ? videoId : null
  } catch {
    return null
  }
}

/** Extract a `UC...` channel ID from a YouTube `/channel/<id>` URL. */
export function extractChannelIdFromUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (!YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) return null
    const match = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/.exec(parsed.pathname)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * Global input classification hook for `PlatformHostRouter.classifyMediaInput`.
 * Claims ONLY explicit `youtube:<target>`, `yt:<target>`, or valid YouTube URLs so bare words
 * never hijack other platforms.
 */
export function matchYouTubeInput(input: string): {
  readonly matched: true
  readonly roomId: string
  readonly canonicalUrl: string
  readonly label: string
} | null {
  const target = parseYouTubeTarget(input, { allowBareId: false })
  if (!target) return null
  return {
    matched: true,
    roomId: target.roomId,
    canonicalUrl: target.canonicalUrl,
    label: YOUTUBE_PLATFORM_LABEL,
  }
}

/** Resolve canonical YouTube room identity preserving video vs channel distinction. */
export function resolveYouTubeRoom(input: string): PluginRoomResolution | null {
  const target = parseYouTubeTarget(input, { allowBareId: true })
  if (!target) return null
  return {
    roomId: target.roomId,
    canonicalRoom: target.kind === 'video'
      ? `youtube:${target.roomId}`
      : `youtube:${target.roomId}`,
    displayRoom: target.handle ?? target.roomId,
    url: target.canonicalUrl,
  }
}
