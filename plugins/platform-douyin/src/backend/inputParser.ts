/**
 * Validated public Douyin input parsing and host input matching.
 * Full behavioral parity with Fy1Sync's `douyinInput.ts`, while `matchDouyinInput`
 * explicitly rejects bare numeric IDs (which belong to Douyu).
 */

import { DOUYIN_PLATFORM_LABEL } from './constants'

export type DouyinInput =
  | { readonly kind: 'room'; readonly room: string; readonly url: string }
  | { readonly kind: 'share'; readonly url: string }
  | { readonly kind: 'reflow'; readonly room: string; readonly url: string }

const ROOM_RE = /^[1-9][0-9]{0,19}$/
const PREFIXED_ROOM_RE = /^(?:douyin\s*[:：]\s*|抖音\s*[:：]?\s*)([1-9][0-9]{0,19})$/i
const CONTROLS_RE = /[\x00-\x1f\x7f]/
const HOSTS = new Set(['live.douyin.com', 'v.douyin.com', 'webcast.amemv.com'])

// Only share identity context is forwarded. Redirect targets and tracking are not needed.
const SHARE_CONTEXT = new Set([
  'sec_user_id',
  'app_id',
  'live_id',
  'share_id',
  'share_user_id',
  'share_app_id',
  'share_link_id',
  'u_code',
])

const TRAILING_PUNCTUATION = /[.,!?;:，。！？；：、…）)\]】}>》」』]+$/u
const URL_START =
  /(?<![A-Za-z0-9_:/@.\-])(?:[a-z][a-z0-9+.-]*:\/\/|(?:live\.douyin\.com|v\.douyin\.com|webcast\.amemv\.com)\/)/giu

function parseLink(input: string): DouyinInput | null {
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`)
  } catch {
    return null
  }
  if (
    !['http:', 'https:'].includes(url.protocol)
    || !HOSTS.has(url.hostname.toLowerCase())
    || url.username
    || url.password
    || url.port
    || input.includes('\\')
  ) {
    return null
  }

  const host = url.hostname.toLowerCase()
  const room = /^\/([1-9][0-9]{0,19})\/?$/.exec(url.pathname)?.[1]
  if (host === 'live.douyin.com') {
    if (!room) return null
    return { kind: 'room', room, url: `https://live.douyin.com/${room}` }
  }

  const reflow = /^\/(?:douyin\/)?webcast\/reflow\/([1-9][0-9]{0,19})\/?$/.exec(url.pathname)?.[1]
  if (host === 'webcast.amemv.com' && !reflow) return null
  if (host === 'v.douyin.com' && !/^\/[A-Za-z0-9_-]{1,64}\/?$/.test(url.pathname)) return null

  const query = new URLSearchParams()
  for (const [key, value] of url.searchParams) {
    if (!SHARE_CONTEXT.has(key)) continue
    if (
      query.has(key)
      || !value
      || value.length > 1024
      || CONTROLS_RE.test(value)
      || !/^[A-Za-z0-9_.=-]+$/.test(value)
    ) {
      return null
    }
    query.set(key, value)
  }
  url.protocol = 'https:'
  url.hash = ''
  url.search = query.toString()
  if (host === 'webcast.amemv.com') return { kind: 'reflow', room: reflow!, url: url.href }
  return { kind: 'share', url: url.href }
}

/**
 * Parse one Douyin room/link, or one supported link embedded in a share caption.
 * Accepts bare digits ONLY when called directly for a known Douyin context (e.g. resolveStream / metadata).
 */
export function parseDouyinInput(raw: string): DouyinInput | null {
  if (typeof raw !== 'string' || raw.length > 8192 || CONTROLS_RE.test(raw)) return null
  const input = raw.trim()
  if (!input) return null
  if (ROOM_RE.test(input)) return { kind: 'room', room: input, url: `https://live.douyin.com/${input}` }

  const links = Array.from(input.matchAll(URL_START))
  if (links.length !== 1) return null
  const candidate = links[0]!
  // A malformed standalone address must not become a valid link by removing its prefix.
  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && candidate.index !== 0) return null
  const link = /^[^\s<>"'“”‘’]+/u.exec(input.slice(candidate.index))?.[0]
  return link ? parseLink(link.replace(TRAILING_PUNCTUATION, '')) : null
}

/**
 * Parse either a `douyin:<room>` / `抖音:<room>` prefixed input or any `parseDouyinInput` shape.
 * Used by Douyin-specific entrypoints (`resolveStream`, `resolveRoom`, `roomMetadata`).
 */
export function parseDouyinInputOrPrefixed(raw: string): DouyinInput | null {
  if (typeof raw !== 'string' || raw.length > 8192 || CONTROLS_RE.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const prefixed = PREFIXED_ROOM_RE.exec(trimmed)
  if (prefixed) {
    const room = prefixed[1]!
    return { kind: 'room', room, url: `https://live.douyin.com/${room}` }
  }
  return parseDouyinInput(trimmed)
}

/**
 * Host `matchInput` hook used across all platforms.
 * Matches `live.douyin.com/<webRoom>`, `v.douyin.com/<short>`, `webcast.amemv.com/...`,
 * mobile share text containing one Douyin live link, and explicit `douyin:<room>` / `抖音:<room>`,
 * while STRICTLY rejecting bare numeric IDs (which belong to Douyu!).
 */
export function matchDouyinInput(input: string): {
  readonly matched: boolean
  readonly roomId?: string
  readonly canonicalUrl?: string
  readonly label?: string
} | null {
  if (typeof input !== 'string' || input.length > 8192 || CONTROLS_RE.test(input)) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  // Bare digits ALWAYS belong to Douyu unless explicitly prefixed with `douyin:` / `抖音:`.
  if (/^\d+$/.test(trimmed)) return null

  const prefixed = PREFIXED_ROOM_RE.exec(trimmed)
  if (prefixed) {
    const room = prefixed[1]!
    return {
      matched: true,
      roomId: room,
      canonicalUrl: `https://live.douyin.com/${room}`,
      label: DOUYIN_PLATFORM_LABEL,
    }
  }

  const parsed = parseDouyinInput(trimmed)
  if (!parsed) return null
  if (parsed.kind === 'room') {
    return {
      matched: true,
      roomId: parsed.room,
      canonicalUrl: parsed.url,
      label: DOUYIN_PLATFORM_LABEL,
    }
  }
  if (parsed.kind === 'reflow') {
    return {
      matched: true,
      roomId: parsed.room,
      canonicalUrl: parsed.url,
      label: DOUYIN_PLATFORM_LABEL,
    }
  }
  return {
    matched: true,
    canonicalUrl: parsed.url,
    label: DOUYIN_PLATFORM_LABEL,
  }
}
