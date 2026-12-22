/**
 * Strict renderer-side icon URL resolver for the native Gift Panel.
 *
 * Renderer CSP enforces `img-src 'self' data: blob:`. Remote gift artwork on
 * allowlisted platform CDNs is routed through the hardened Main `/gift-icon`
 * proxy; untrusted URLs return `null` so the UI renders a crisp monochrome
 * fallback icon without broken image requests.
 *
 * Host allowlist & length cap stay strictly aligned with `electron/giftIconRoute.ts`.
 */

const MAX_URL_LENGTH = 1024
const MAX_DATA_URI_LENGTH = 90_000

const LOCAL_PLUGIN_ASSET_RE = /^app:\/\/app\/plugins\/[A-Za-z0-9._-]+\/[1-9]\d*\/[^\s?#]+$/
const BOUNDED_RASTER_DATA_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i

const ALLOWED_HOST_SUFFIXES = [
  '.douyucdn.cn',
  '.douyucdn2.cn',
  '.douyu.com',
  '.hdslb.com',
  '.huyaimg.com',
  '.msstatic.com',
  '.huya.com',
  '.douyinpic.com',
  '.byteimg.com',
  '.bytetos.com',
] as const

const ALLOWED_EXACT_HOSTS = new Set<string>([
  'static-cdn.jtvnw.net',
  'assets.help.twitch.tv',
  'yt3.ggpht.com',
  'lh3.googleusercontent.com',
  'i.ytimg.com',
])

function isAllowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (!lower || lower.endsWith('.')) return false
  if (ALLOWED_EXACT_HOSTS.has(lower)) return true
  return ALLOWED_HOST_SUFFIXES.some(suffix => lower.endsWith(suffix) && lower.length > suffix.length)
}

export function resolveGiftIconSrc(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim()
  if (!trimmed) return null

  if (trimmed.startsWith('data:')) {
    if (trimmed.length > MAX_DATA_URI_LENGTH) return null
    return BOUNDED_RASTER_DATA_RE.test(trimmed) ? trimmed : null
  }

  if (LOCAL_PLUGIN_ASSET_RE.test(trimmed)) {
    const segments = trimmed.slice('app://app/plugins/'.length).split('/')
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null
    return trimmed
  }

  if (trimmed.length > MAX_URL_LENGTH) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password || parsed.port !== '' || parsed.hash) return null
    if (!isAllowedHost(parsed.hostname)) return null
    return `/gift-icon?url=${encodeURIComponent(parsed.href)}`
  } catch {
    return null
  }
}
