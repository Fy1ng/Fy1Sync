import { parseSourceInput } from './mediaSources'
import { parseDouyinInput } from './douyinInput'

/** Normalize aliases without fetching media or changing the original saved input. */
export function savedRoomInput(platform: string, input: string): string {
  const value = input.trim()
  const typed = platform === 'bilibili' ? /^(?:b|bili|bilibili|b站|哔哩哔哩)\s*[:：]?\s*([1-9]\d{0,11})$/i.exec(value)
    : platform === 'douyu' ? /^(?:dy|douyu|斗鱼)\s*[:：]?\s*([1-9]\d{0,11})$/i.exec(value)
      : platform === 'huya' ? /^(?:(?:hy|huya)(?:\s*[:：]\s*|\s+)|虎牙\s*[:：]?\s*)([A-Za-z0-9_-]{1,64})$/i.exec(value) : null
  const bare = typed?.[1] ?? value.replace(/^(?:(?:douyu|bilibili|huya|douyin)(?:\s*[:：]\s*|\s+)|(?:斗鱼|哔哩哔哩|b站|虎牙|抖音)\s*[:：]?\s*)/i, '')
  if (platform === 'douyin') return parseDouyinInput(bare)?.url ?? value
  if (platform === 'douyu' && /^[1-9]\d{0,11}$/.test(bare)) return `https://www.douyu.com/${bare}`
  if (platform === 'bilibili' && /^[1-9]\d{0,11}$/.test(bare)) return `https://live.bilibili.com/${bare}`
  if (platform === 'huya' && /^[A-Za-z0-9_-]{1,64}$/.test(bare)) return `https://www.huya.com/${bare}`
  if (platform === 'twitch' && /^[A-Za-z0-9_]{3,25}$/.test(value)) return `https://www.twitch.tv/${value.toLowerCase()}`
  if (platform === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(value)) return `https://www.youtube.com/watch?v=${value}`
  return value
}

const YOUTUBE_VIDEO_KEY_PREFIX = 'youtube:video:'

export function isYouTubeVideoKey(key: string): boolean {
  return key.startsWith(YOUTUBE_VIDEO_KEY_PREFIX)
}

export function savedRoomKey(platform: string, input: string): string {
  const normalized = savedRoomInput(platform, input)
  const parsed = parseSourceInput(normalized)
  if (parsed.ok && parsed.platform === platform && parsed.channel) return `${platform}:${platform === 'twitch' ? parsed.channel.toLowerCase() : parsed.channel}`
  if (platform === 'youtube') {
    try {
      const url = new URL(/^https?:\/\//i.test(normalized) ? normalized : `https://${normalized}`)
      const cleanPath = url.pathname.replace(/\/+$/, '')
      const id = cleanPath === '/watch'
        ? url.searchParams.get('v')
        : /^(?:www\.)?youtu\.be$/.test(url.hostname)
          ? /^\/([^/]+)$/.exec(cleanPath)?.[1]
          : /^\/(?:live|embed)\/([^/]+)$/.exec(cleanPath)?.[1]
      const path = cleanPath.replace(/\/(?:live|streams|featured)$/, '')
      return `youtube:${id ? `video:${id}` : path.startsWith('/@') ? path.toLowerCase() : path}`
    } catch { /* Validation belongs to the store and collector. */ }
  }
  if (!['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube', 'direct'].includes(platform)) {
    try {
      const url = new URL(/^https?:\/\//i.test(normalized) ? normalized : `https://${normalized}`)
      const cleanPath = url.pathname.replace(/\/+$/, '')
      const sortedParams = [...url.searchParams.entries()].sort(
        ([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv),
      )
      const search = sortedParams.length > 0 ? `?${new URLSearchParams(sortedParams).toString()}` : ''
      return `${platform}:${url.hostname.toLowerCase()}${cleanPath}${search}`
    } catch {
      return `${platform}:${normalized.toLowerCase()}`
    }
  }
  return `${platform}:${normalized}`
}

/** Resolve the authoritative target input/URL while keeping YouTube videos distinct from channel /live URLs. */
export function savedRoomTarget(room: { platform: string; input: string; metadata?: { url?: string } }): string {
  const input = savedRoomInput(room.platform, room.input)
  const metadataUrl = room.metadata?.url
  if (!metadataUrl) return input
  if (room.platform === 'youtube') {
    const inputKey = savedRoomKey('youtube', input)
    const metadataKey = savedRoomKey('youtube', metadataUrl)
    // Preserve specific video streams (e.g. multi-stage broadcasts on one channel) even if
    // legacy persisted metadata collapsed them to /channel/<id>/live, and keep channel entries
    // from collapsing onto a single broadcast video.
    if (isYouTubeVideoKey(inputKey)) {
      return metadataKey === inputKey ? savedRoomInput('youtube', metadataUrl) : input
    }
    if (isYouTubeVideoKey(metadataKey)) return input
  }
  if (!['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube', 'direct'].includes(room.platform)) {
    try {
      const inUrl = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`)
      const metaUrl = new URL(/^https?:\/\//i.test(metadataUrl) ? metadataUrl : `https://${metadataUrl}`)
      if (inUrl.search) {
        const metaCounts = new Map<string, number>()
        for (const [k, v] of metaUrl.searchParams.entries()) {
          const pair = `${k}\0${v}`
          metaCounts.set(pair, (metaCounts.get(pair) ?? 0) + 1)
        }
        const inCounts = new Map<string, number>()
        for (const [k, v] of inUrl.searchParams.entries()) {
          const pair = `${k}\0${v}`
          inCounts.set(pair, (inCounts.get(pair) ?? 0) + 1)
        }
        for (const [pair, needed] of inCounts.entries()) {
          if ((metaCounts.get(pair) ?? 0) < needed) {
            return input
          }
        }
      }
    } catch { /* Fall through to metadataUrl. */ }
  }
  return savedRoomInput(room.platform, metadataUrl)
}

export function savedRoomCanonicalKey(room: { platform: string; input: string; metadata?: { url?: string } }): string {
  return savedRoomKey(room.platform, savedRoomTarget(room))
}
