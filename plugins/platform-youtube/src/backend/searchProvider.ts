/**
 * YouTube live search provider for the standalone YouTube plugin.
 * Full behavioral parity with Fy1Sync's `searchYouTube` InnerTube live + channel search,
 * skipping recorded VODs, deduplicating channels already returned as live streams,
 * sanitizing image URLs, classifying rate-limits, and capping results.
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformSearchItem,
} from '../../../../packages/plugin-sdk'
import {
  asArray,
  asRecord,
  cleanSearchText,
  extractYoutubeText,
  parseViewerCount,
  sanitizeYouTubeImageUrl,
  YOUTUBE_CHANNEL_ID_RE,
  YOUTUBE_CLIENT_VERSION,
  YOUTUBE_ORIGIN,
  YOUTUBE_PLATFORM_ID,
  YOUTUBE_REFERER,
  YOUTUBE_USER_AGENT,
  YOUTUBE_VIDEO_ID_RE,
  type JsonRecord,
} from './constants'

const YOUTUBE_SEARCH_URL = 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false'
const SEARCH_TIMEOUT_MS = 10_000
const MAX_LIVE_PER_PLATFORM = 20
const MAX_NON_LIVE_PER_PLATFORM = 8
const MAX_RESULTS_PER_PLATFORM = MAX_LIVE_PER_PLATFORM + MAX_NON_LIVE_PER_PLATFORM

export type YouTubeSearchErrorCode = 'rate-limited' | 'unavailable' | 'timeout' | 'proxy-required'

export class YouTubeSearchError extends Error {
  constructor(
    readonly code: YouTubeSearchErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'YouTubeSearchError'
  }
}

export interface YouTubeSearchDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
}

function extractYouTubeSearchItems(data: unknown): JsonRecord[] {
  const sectionList = asRecord(
    asRecord(asRecord(asRecord(data).contents).twoColumnSearchResultsRenderer).primaryContents,
  ).sectionListRenderer
  const sections = asArray(asRecord(sectionList).contents)
  const results: JsonRecord[] = []
  for (const section of sections) {
    const items = asArray(asRecord(asRecord(section).itemSectionRenderer).contents)
    for (const item of items) {
      results.push(asRecord(item))
    }
  }
  return results
}

function isYouTubeVideoLive(video: JsonRecord): boolean {
  for (const rawBadge of asArray(video.badges)) {
    const badge = asRecord(asRecord(rawBadge).metadataBadgeRenderer)
    if (badge.style === 'BADGE_STYLE_TYPE_LIVE_NOW' || asRecord(badge.icon).iconType === 'LIVE') {
      return true
    }
  }
  for (const rawOverlay of asArray(video.thumbnailOverlays)) {
    const timeStatus = asRecord(asRecord(rawOverlay).thumbnailOverlayTimeStatusRenderer)
    if (timeStatus.style === 'LIVE') return true
  }
  return false
}

function limitSearchResults(items: readonly PluginPlatformSearchItem[]): PluginPlatformSearchItem[] {
  const byRank = (a: PluginPlatformSearchItem, b: PluginPlatformSearchItem) => a.relevanceRank - b.relevanceRank
  const live = items.filter(item => item.status === 'live').sort(byRank)
  const nonLive = items.filter(item => item.status !== 'live').sort(byRank)
  const pickedLive = live.slice(0, MAX_LIVE_PER_PLATFORM)
  const pickedNonLive = nonLive.slice(0, MAX_NON_LIVE_PER_PLATFORM)
  const remaining = MAX_RESULTS_PER_PLATFORM - pickedLive.length - pickedNonLive.length
  if (remaining > 0) {
    if (live.length > pickedLive.length) {
      pickedLive.push(...live.slice(pickedLive.length, pickedLive.length + remaining))
    } else if (nonLive.length > pickedNonLive.length) {
      pickedNonLive.push(...nonLive.slice(pickedNonLive.length, pickedNonLive.length + remaining))
    }
  }
  return [...pickedLive, ...pickedNonLive]
}

function classifyNetworkError(error: unknown, signal?: AbortSignal): YouTubeSearchError {
  if (signal?.aborted) throw error
  if (error instanceof YouTubeSearchError) return error
  const errName = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined
  if (errName === 'AbortError' || errName === 'TimeoutError') {
    return new YouTubeSearchError('proxy-required', 'YouTube 搜索超时，国内网络请检查系统代理')
  }
  return new YouTubeSearchError('proxy-required', 'YouTube 搜索暂不可达，国内网络请检查系统代理')
}

export async function searchYouTubeLive(
  req: { readonly query: string; readonly refresh?: boolean },
  deps: YouTubeSearchDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformSearchItem[]> {
  const postSearch = async (params: string): Promise<{ status: number; data: unknown; contentType: string }> => {
    const response = await deps.net.request({
      url: YOUTUBE_SEARCH_URL,
      method: 'POST',
      platform: YOUTUBE_PLATFORM_ID,
      networkPurpose: 'api',
      timeoutMs: SEARCH_TIMEOUT_MS,
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': YOUTUBE_USER_AGENT,
        Origin: YOUTUBE_ORIGIN,
        Referer: YOUTUBE_REFERER,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: YOUTUBE_CLIENT_VERSION,
            hl: 'zh-CN',
            gl: 'US',
          },
        },
        query: req.query,
        params,
      }),
    }, signal)
    const contentType = (response.headers['content-type'] ?? '').toLowerCase()
    let data: unknown = null
    if (response.bodyText) {
      try {
        data = JSON.parse(response.bodyText)
      } catch {
        data = null
      }
    }
    return { status: response.status, data, contentType }
  }

  const [liveRes, channelRes] = await Promise.allSettled([
    postSearch('EgJAAQ=='),
    postSearch('EgIQAg=='),
  ])

  const items: PluginPlatformSearchItem[] = []
  const seenIds = new Set<string>()
  const liveChannelIds = new Set<string>()
  let succeeded = 0
  let rateLimited = false
  let firstError: unknown = null

  if (liveRes.status === 'fulfilled') {
    const { status, data, contentType } = liveRes.value
    if (status === 403 || status === 429 || (status === 200 && contentType.includes('text/html') && !data)) {
      rateLimited = true
    } else if (status === 200 && data) {
      succeeded++
      const entries = extractYouTubeSearchItems(data)
      let rank = 0
      for (const entry of entries) {
        const video = asRecord(entry.videoRenderer)
        const videoId = typeof video.videoId === 'string' ? video.videoId : ''
        if (!YOUTUBE_VIDEO_ID_RE.test(videoId) || seenIds.has(videoId)) continue
        const upcoming = Boolean(video.upcomingEventData)
        const live = !upcoming && isYouTubeVideoLive(video)
        const hasDuration = Boolean(extractYoutubeText(video.lengthText, 64))
        // Skip regular recorded VODs; keep active live broadcasts and upcoming scheduled streams.
        if (!live && (!upcoming || hasDuration)) continue
        seenIds.add(videoId)
        const ownerRun = asRecord(asArray(asRecord(video.ownerText).runs)[0])
        const browse = asRecord(asRecord(ownerRun.navigationEndpoint).browseEndpoint)
        const channelId = typeof browse.browseId === 'string' && YOUTUBE_CHANNEL_ID_RE.test(browse.browseId)
          ? browse.browseId
          : undefined
        if (channelId && live) liveChannelIds.add(channelId)
        const canonical = typeof browse.canonicalBaseUrl === 'string' ? browse.canonicalBaseUrl : ''
        const handle = canonical.startsWith('/@') ? cleanSearchText(canonical.slice(1), 64) : undefined
        const nickname = cleanSearchText(ownerRun.text || extractYoutubeText(video.longBylineText, 120), 120) || handle || 'YouTube 频道'
        const title = cleanSearchText(extractYoutubeText(video.title, 200), 200)
        const rawViews = cleanSearchText(
          extractYoutubeText(video.viewCountText, 60) || extractYoutubeText(video.shortViewCountText, 60),
          60,
        )
        const viewerCount = live ? parseViewerCount(rawViews) : null
        const thumbs = asArray(asRecord(video.thumbnail).thumbnails)
        const rawCoverUrl = sanitizeYouTubeImageUrl(asRecord(thumbs.at(-1)).url)
        const avatarThumbs = asArray(
          asRecord(asRecord(asRecord(video.channelThumbnailSupportedRenderers).channelThumbnailWithLinkRenderer).thumbnail).thumbnails,
        )
        const rawAvatarUrl = sanitizeYouTubeImageUrl(asRecord(avatarThumbs.at(-1)).url)
        items.push({
          id: `youtube:${videoId}`,
          platform: YOUTUBE_PLATFORM_ID,
          roomId: videoId,
          ...(handle ? { displayRoom: handle } : {}),
          url: `https://www.youtube.com/watch?v=${videoId}`,
          nickname,
          title: upcoming && title ? `【预告】${title}` : title,
          status: live ? 'live' : 'offline',
          viewerCount,
          rawCoverUrl,
          rawAvatarUrl,
          relevanceRank: rank++,
        })
      }
    } else {
      firstError = new YouTubeSearchError('unavailable', 'YouTube 直播搜索返回异常')
    }
  } else {
    firstError = liveRes.reason
  }

  if (channelRes.status === 'fulfilled') {
    const { status, data, contentType } = channelRes.value
    if (status === 403 || status === 429 || (status === 200 && contentType.includes('text/html') && !data)) {
      rateLimited = true
    } else if (status === 200 && data) {
      succeeded++
      const entries = extractYouTubeSearchItems(data)
      let rank = 0
      for (const entry of entries) {
        if (rank >= 10) break
        const channel = asRecord(entry.channelRenderer)
        const channelId = typeof channel.channelId === 'string' ? channel.channelId : ''
        if (!YOUTUBE_CHANNEL_ID_RE.test(channelId) || liveChannelIds.has(channelId) || seenIds.has(channelId)) continue
        seenIds.add(channelId)
        const browse = asRecord(asRecord(channel.navigationEndpoint).browseEndpoint)
        const canonical = typeof browse.canonicalBaseUrl === 'string' ? browse.canonicalBaseUrl : ''
        const handle = canonical.startsWith('/@') ? cleanSearchText(canonical.slice(1), 64) : undefined
        const nickname = cleanSearchText(extractYoutubeText(channel.title, 120), 120) || handle || 'YouTube 频道'
        const thumbs = asArray(asRecord(channel.thumbnail).thumbnails)
        const rawAvatarUrl = sanitizeYouTubeImageUrl(asRecord(thumbs.at(-1)).url)
        items.push({
          id: `youtube:${channelId}`,
          platform: YOUTUBE_PLATFORM_ID,
          roomId: channelId,
          ...(handle ? { displayRoom: handle } : {}),
          url: `https://www.youtube.com/channel/${channelId}/live`,
          nickname,
          title: '',
          status: 'offline',
          viewerCount: null,
          rawCoverUrl: null,
          rawAvatarUrl,
          relevanceRank: rank++,
        })
      }
    } else if (!firstError) {
      firstError = new YouTubeSearchError('unavailable', 'YouTube 频道搜索返回异常')
    }
  } else if (!firstError) {
    firstError = channelRes.reason
  }

  if (succeeded === 0) {
    if (rateLimited) {
      throw new YouTubeSearchError('rate-limited', 'YouTube 暂时限制了当前节点的搜索请求，请稍后重试或切换代理节点')
    }
    throw classifyNetworkError(firstError, signal)
  }

  return limitSearchResults(items)
}
