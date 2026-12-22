/**
 * YouTube saved-room metadata collector for the standalone YouTube plugin.
 * Full behavioral parity with Fy1Sync's `youtubeMetadata` + `/live` -> `/streams` fallback,
 * strictly preserving video vs channel canonical keys and sanitized avatar/cover URLs.
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformRoomMetadata,
} from '../../../../packages/plugin-sdk'
import {
  asArray,
  asRecord,
  cleanText,
  extractScriptJsonAssignment,
  extractYoutubeText,
  MAX_YOUTUBE_HTML_BYTES,
  metadataTime,
  sanitizeYouTubeImageUrl,
  YOUTUBE_CHANNEL_ID_RE,
  YOUTUBE_PLATFORM_ID,
  YOUTUBE_USER_AGENT,
} from './constants'
import { extractChannelIdFromUrl, extractVideoIdFromUrl, parseYouTubeTarget } from './urlParser'

const METADATA_FAIL_MESSAGE = '无法确认平台返回的直播间资料'

export interface YouTubeRoomMetadataDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
}

function failMetadata(): never {
  throw new Error(METADATA_FAIL_MESSAGE)
}

/** Only one bounded data tree is traversed; recommendation and playback scripts never run. */
function findRecord(root: unknown, name: string): Record<string, unknown> | null {
  const stack: unknown[] = [root]
  let budget = 20_000
  while (stack.length && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const record = asRecord(value)
    if (record[name] && typeof record[name] === 'object') return asRecord(record[name])
    stack.push(...Object.values(value).reverse())
  }
  return null
}

function youtubeVideos(root: unknown): Record<string, unknown>[] {
  const stack: unknown[] = [root]
  const videos: Record<string, unknown>[] = []
  let budget = 20_000
  while (stack.length && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const row = asRecord(value)
    const video = row.videoRenderer
      ?? row.gridVideoRenderer
      ?? (asRecord(row.lockupViewModel).contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? row.lockupViewModel : undefined)
    if (video) videos.push(asRecord(video))
    else stack.push(...Object.values(value).reverse())
  }
  if (stack.length) return failMetadata()
  return videos
}

function findSelectedTab(root: unknown): Record<string, unknown> | null {
  const stack: unknown[] = [root]
  let budget = 20_000
  while (stack.length && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const tab = asRecord(asRecord(value).tabRenderer)
    if (tab.selected === true) return tab
    stack.push(...Object.values(value).reverse())
  }
  return null
}

function extractCoverFromVideoCard(video: Record<string, unknown> | undefined): string | null {
  if (!video) return null
  const classicThumbs = asArray(asRecord(video.thumbnail).thumbnails)
  if (classicThumbs.length > 0) {
    const url = sanitizeYouTubeImageUrl(asRecord(classicThumbs.at(-1)).url)
    if (url) return url
  }
  const lockupSources = asArray(
    asRecord(asRecord(asRecord(video.contentImage).thumbnailViewModel).image).sources,
  )
  if (lockupSources.length > 0) {
    const url = sanitizeYouTubeImageUrl(asRecord(lockupSources.at(-1)).url)
    if (url) return url
  }
  return null
}

export function parseYouTubeRoomMetadata(
  html: string,
  url: string,
  now: number,
  requestedUrl?: string,
): PluginPlatformRoomMetadata {
  const player = asRecord(extractScriptJsonAssignment(html, 'ytInitialPlayerResponse'))
  const details = asRecord(player.videoDetails)
  const live = asRecord(asRecord(player.microformat).playerMicroformatRenderer)
  const broadcast = asRecord(live.liveBroadcastDetails)
  const data = asRecord(extractScriptJsonAssignment(html, 'ytInitialData'))

  // Playback can require login while the public watch results still expose the
  // current broadcast. Never take identity or live status from recommendations.
  const watch = asRecord(data.contents).twoColumnWatchNextResults
  const primaryResults = asRecord(asRecord(watch).results).results
  const owner = findRecord(primaryResults, 'videoOwnerRenderer')
  const primary = findRecord(primaryResults, 'videoPrimaryInfoRenderer')
  const currentVideo = cleanText(asRecord(asRecord(data.currentVideoEndpoint).watchEndpoint).videoId, 64)
  const detailsVideo = cleanText(details.videoId, 64)

  const pageUrl = new URL(url)
  const requestedVideo = requestedUrl ? extractVideoIdFromUrl(requestedUrl) : null
  const requestedChannel = requestedUrl ? extractChannelIdFromUrl(requestedUrl) : null
  const pageVideo = extractVideoIdFromUrl(url)

  if (requestedVideo && pageVideo !== requestedVideo) return failMetadata()
  const expectedVideo = requestedVideo
    ?? (pageUrl.pathname.replace(/\/+$/, '') === '/watch' ? pageUrl.searchParams.get('v') : null)
    ?? pageVideo
  if (expectedVideo && currentVideo && currentVideo !== expectedVideo) return failMetadata()
  if (expectedVideo && detailsVideo && detailsVideo !== expectedVideo) return failMetadata()

  const publicChannel = currentVideo && (!expectedVideo || currentVideo === expectedVideo)
    ? cleanText(asRecord(asRecord(owner?.navigationEndpoint).browseEndpoint).browseId, 64)
    : ''
  const channelId = cleanText(details.channelId, 64) || publicChannel

  if (channelId && YOUTUBE_CHANNEL_ID_RE.test(channelId)) {
    if (publicChannel && publicChannel !== channelId) return failMetadata()
    if (requestedChannel && channelId !== requestedChannel) return failMetadata()
    const publicLive = Boolean(publicChannel) && asRecord(asRecord(primary?.viewCount).videoViewCountRenderer).isLive === true
    const status: PluginPlatformRoomMetadata['status'] = broadcast.isLiveNow === true || publicLive
      ? 'live'
      : details.isLiveContent === true && (broadcast.endTimestamp || asRecord(player.playabilityStatus).status === 'LIVE_STREAM_OFFLINE')
        ? 'offline'
        : 'unknown'
    const ownerThumbs = asArray(asRecord(owner?.thumbnail).thumbnails)
    const rawAvatarUrl = sanitizeYouTubeImageUrl(asRecord(ownerThumbs.at(-1)).url)
    const detailThumbs = asArray(asRecord(details.thumbnail).thumbnails)
    const microThumbs = asArray(asRecord(live.thumbnail).thumbnails)
    const rawCoverUrl = sanitizeYouTubeImageUrl(asRecord(detailThumbs.at(-1)).url)
      ?? sanitizeYouTubeImageUrl(asRecord(microThumbs.at(-1)).url)
    // Preserve specific video URLs versus channel /live URLs cleanly.
    const videoTarget = requestedUrl ? requestedVideo : pageVideo
    const canonicalUrl = videoTarget
      ? `https://www.youtube.com/watch?v=${videoTarget}`
      : `https://www.youtube.com/channel/${channelId}/live`
    const lastStartedAt = metadataTime(broadcast.startTimestamp, now)
    return {
      roomId: channelId,
      url: canonicalUrl,
      nickname: cleanText(details.author || extractYoutubeText(owner?.title, 200), 200),
      title: cleanText(details.title, 500) || extractYoutubeText(primary?.title, 500),
      rawAvatarUrl,
      rawCoverUrl,
      status,
      lastStartedAt,
      startTimeSource: lastStartedAt === null ? null : 'platform',
    }
  }

  // A channel with no current broadcast still exposes its own identity and profile.
  // Require /streams (not the /live error page) before accepting offline.
  if (!pageUrl.pathname.endsWith('/streams')) return failMetadata()
  const metadata = asRecord(asRecord(data.metadata).channelMetadataRenderer)
  const channel = cleanText(metadata.externalId, 64)
  if (!YOUTUBE_CHANNEL_ID_RE.test(channel) || !data.contents) return failMetadata()
  if (requestedChannel && channel !== requestedChannel) return failMetadata()

  const avatarThumbs = asArray(asRecord(metadata.avatar).thumbnails)
  const selected = findSelectedTab(data.contents)
  const selectedUrl = cleanText(
    asRecord(asRecord(asRecord(selected?.endpoint).commandMetadata).webCommandMetadata).url,
    500,
  )
  if (!selected?.content || (selectedUrl && !selectedUrl.replace(/\/$/, '').endsWith('/streams'))) {
    return failMetadata()
  }

  const videos = youtubeVideos(selected.content)
  const current = videos.find(video =>
    /"style":"(?:BADGE_STYLE_TYPE_LIVE_NOW|LIVE)"|"badgeStyle":"THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE"/.test(JSON.stringify(video)),
  )
  const video = current ?? videos[0]

  return {
    roomId: channel,
    url: `https://www.youtube.com/channel/${channel}/live`,
    nickname: cleanText(metadata.title, 200),
    title: extractYoutubeText(video?.title ?? asRecord(asRecord(video?.metadata).lockupMetadataViewModel).title, 500),
    rawAvatarUrl: sanitizeYouTubeImageUrl(asRecord(avatarThumbs.at(-1)).url),
    rawCoverUrl: extractCoverFromVideoCard(video),
    status: current ? 'live' : 'offline',
    lastStartedAt: null,
    startTimeSource: null,
  }
}

export async function collectYouTubeRoomMetadata(
  req: { readonly input: string; readonly roomId?: string; readonly url?: string },
  deps: YouTubeRoomMetadataDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformRoomMetadata> {
  // Always honor `req.input` first so specific video targets never collapse to legacy channel metadata URLs.
  const target = parseYouTubeTarget(req.input, { allowBareId: true })
    ?? (req.url ? parseYouTubeTarget(req.url, { allowBareId: true }) : null)
    ?? (req.roomId ? parseYouTubeTarget(req.roomId, { allowBareId: true }) : null)
  if (!target) {
    return failMetadata()
  }

  const now = (deps.now ?? Date.now)()
  const readPage = async (url: string): Promise<{ text: string; finalUrl: string }> => {
    const response = await deps.net.request({
      url,
      method: 'GET',
      platform: YOUTUBE_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'follow',
      maxBytes: MAX_YOUTUBE_HTML_BYTES,
      headers: {
        'User-Agent': YOUTUBE_USER_AGENT,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Accept: 'text/html',
      },
    }, signal)
    if (!response.ok) return failMetadata()
    return { text: response.bodyText, finalUrl: response.url || url }
  }

  const targetUrl = target.canonicalUrl
  const isChannelLive = target.kind === 'channel' && targetUrl.endsWith('/live')
  const page = await readPage(targetUrl)

  try {
    const parsed = parseYouTubeRoomMetadata(page.text, page.finalUrl, now, targetUrl)
    if (parsed.status === 'unknown' && isChannelLive && parsed.url.endsWith('/live')) {
      const streamsUrl = `${parsed.url.slice(0, -5)}/streams`
      const streamsPage = await readPage(streamsUrl)
      return parseYouTubeRoomMetadata(streamsPage.text, streamsPage.finalUrl, now, streamsUrl)
    }
    return parsed
  } catch {
    if (signal?.aborted) throw new Error('Metadata request cancelled')
    if (!isChannelLive) throw new Error('无法读取 YouTube 直播资料')
    const streamsUrl = `${targetUrl.slice(0, -5)}/streams`
    const streamsPage = await readPage(streamsUrl)
    return parseYouTubeRoomMetadata(streamsPage.text, streamsPage.finalUrl, now, streamsUrl)
  }
}
