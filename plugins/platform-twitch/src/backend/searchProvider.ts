/**
 * Twitch live search provider for the standalone Twitch plugin.
 * Mirrors Fy1Sync's anonymous GQL `SearchFor` channels query, deduplication,
 * live/rerun/offline classification, rate-limit handling, and result capping.
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformSearchItem,
} from '../../../../packages/plugin-sdk'
import { TWITCH_LOGIN_RE } from './channelParser'
import {
  asArray,
  asRecord,
  cleanSearchText,
  parseViewerCount,
  sanitizeTwitchImageUrl,
  TWITCH_GQL_ENDPOINT,
  TWITCH_PLATFORM_ID,
  TWITCH_USER_AGENT,
  TWITCH_WEB_CLIENT_ID,
} from './constants'

const SEARCH_TIMEOUT_MS = 10_000
const MAX_LIVE_PER_PLATFORM = 20
const MAX_NON_LIVE_PER_PLATFORM = 8
const MAX_RESULTS_PER_PLATFORM = MAX_LIVE_PER_PLATFORM + MAX_NON_LIVE_PER_PLATFORM

const TWITCH_SEARCH_QUERY = `query SearchFor($q: String!, $platform: String!) {
  searchFor(userQuery: $q, platform: $platform) {
    channels {
      edges {
        item {
          ... on User {
            id
            login
            displayName
            profileImageURL(width: 150)
            broadcastSettings {
              title
              game { displayName }
            }
            stream {
              id
              title
              viewersCount
              type
              previewImageURL(width: 440, height: 248)
              game { displayName }
            }
          }
        }
      }
    }
  }
}`

export type TwitchSearchErrorCode = 'rate-limited' | 'unavailable' | 'timeout' | 'proxy-required'

export class TwitchSearchError extends Error {
  constructor(
    readonly code: TwitchSearchErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'TwitchSearchError'
  }
}

export interface TwitchSearchDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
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

export async function searchTwitchChannels(
  req: { readonly query: string; readonly refresh?: boolean },
  deps: TwitchSearchDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformSearchItem[]> {
  let response: PluginNetResponse
  try {
    response = await deps.net.request({
      url: TWITCH_GQL_ENDPOINT,
      method: 'POST',
      platform: TWITCH_PLATFORM_ID,
      networkPurpose: 'api',
      timeoutMs: SEARCH_TIMEOUT_MS,
      redirect: 'manual',
      headers: {
        'Client-Id': TWITCH_WEB_CLIENT_ID,
        'Content-Type': 'application/json',
        'User-Agent': TWITCH_USER_AGENT,
      },
      body: JSON.stringify({
        query: TWITCH_SEARCH_QUERY,
        variables: { q: req.query, platform: 'web' },
      }),
    }, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    const errName = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined
    if (errName === 'AbortError' || errName === 'TimeoutError') {
      throw new TwitchSearchError('proxy-required', 'Twitch 搜索超时，国内网络请检查系统代理')
    }
    throw new TwitchSearchError('proxy-required', 'Twitch 搜索暂不可达，国内网络请检查系统代理')
  }

  if (response.status === 429) {
    throw new TwitchSearchError('rate-limited', 'Twitch 搜索请求过于频繁，请稍后重试')
  }

  let parsed: unknown = null
  if (response.bodyText) {
    try {
      parsed = JSON.parse(response.bodyText)
    } catch {
      parsed = null
    }
  }

  const payload = asRecord(parsed)
  if (response.status !== 200 || (Array.isArray(payload.errors) && payload.errors.length > 0)) {
    throw new TwitchSearchError('unavailable', 'Twitch 搜索暂不可用，请稍后重试')
  }

  const edges = asArray(asRecord(asRecord(asRecord(payload.data).searchFor).channels).edges)
  const items: PluginPlatformSearchItem[] = []
  const seen = new Set<string>()

  edges.forEach((raw, index) => {
    const user = asRecord(asRecord(raw).item)
    const login = typeof user.login === 'string' ? user.login.trim().toLowerCase() : ''
    if (!login || !TWITCH_LOGIN_RE.test(login) || seen.has(login)) return
    seen.add(login)

    const stream = user.stream && typeof user.stream === 'object' ? asRecord(user.stream) : null
    const broadcast = asRecord(user.broadcastSettings)
    const status: PluginPlatformSearchItem['status'] = !stream
      ? 'offline'
      : stream.type === 'rerun'
        ? 'replay'
        : 'live'
    const nickname = cleanSearchText(user.displayName, 120) || login
    const title = cleanSearchText(stream?.title ?? broadcast.title, 200)
    const category = cleanSearchText(
      asRecord(stream?.game).displayName ?? asRecord(broadcast.game).displayName,
      80,
    ) || undefined
    const viewerCount = stream ? parseViewerCount(stream.viewersCount) : null
    const rawCoverUrl = stream ? sanitizeTwitchImageUrl(stream.previewImageURL) : null
    const rawAvatarUrl = sanitizeTwitchImageUrl(user.profileImageURL)

    items.push({
      id: `twitch:${login}`,
      platform: TWITCH_PLATFORM_ID,
      roomId: login,
      displayRoom: login,
      url: `https://www.twitch.tv/${login}`,
      nickname,
      title,
      ...(category ? { category } : {}),
      status,
      viewerCount,
      rawCoverUrl,
      rawAvatarUrl,
      relevanceRank: index,
    })
  })

  return limitSearchResults(items)
}
