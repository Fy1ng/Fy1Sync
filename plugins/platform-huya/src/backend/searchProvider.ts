/**
 * Huya live search provider for the standalone Huya plugin (`fy1.platform-huya`).
 * Full parity with Fy1Sync's `searchHuya` (`search.cdn.huya.com` room + anchor parallel queries).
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
  HUYA_PLATFORM_ID,
  HUYA_REFERER,
  HUYA_SEARCH_USER_AGENT,
  parseViewerCount,
  sanitizeHuyaImageUrl,
} from './constants'

const SEARCH_TIMEOUT_MS = 8_000
const MAX_LIVE_PER_PLATFORM = 20
const MAX_NON_LIVE_PER_PLATFORM = 8
const MAX_RESULTS_PER_PLATFORM = MAX_LIVE_PER_PLATFORM + MAX_NON_LIVE_PER_PLATFORM
const NUMERIC_ID_RE = /^[1-9]\d{0,15}$/

export type HuyaSearchErrorCode = 'rate-limited' | 'unavailable' | 'timeout'

export class HuyaSearchError extends Error {
  constructor(
    readonly code: HuyaSearchErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'HuyaSearchError'
  }
}

export interface HuyaSearchDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
}

function numericId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && NUMERIC_ID_RE.test(value.trim())) return value.trim()
  return null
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

async function fetchHuyaSearchJson(
  url: string,
  deps: HuyaSearchDeps,
  signal: AbortSignal | undefined,
): Promise<{ status: number; data: unknown }> {
  const response = await deps.net.request({
    url,
    method: 'GET',
    platform: HUYA_PLATFORM_ID,
    networkPurpose: 'api',
    timeoutMs: SEARCH_TIMEOUT_MS,
    redirect: 'manual',
    headers: {
      'User-Agent': HUYA_SEARCH_USER_AGENT,
      Referer: HUYA_REFERER,
    },
  }, signal)
  let data: unknown = null
  if (response.bodyText) {
    try {
      data = JSON.parse(response.bodyText)
    } catch {
      data = null
    }
  }
  return { status: response.status, data }
}

export async function searchHuyaChannels(
  req: { readonly query: string; readonly refresh?: boolean },
  deps: HuyaSearchDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformSearchItem[]> {
  const encoded = encodeURIComponent(req.query)
  const roomUrl = `https://search.cdn.huya.com/?m=Search&do=getSearchContent&q=${encoded}&uid=0&v=4&typ=-5&livestate=0&rows=20&start=0`
  const anchorUrl = `https://search.cdn.huya.com/?m=Search&do=getSearchContent&q=${encoded}&uid=0&v=1&typ=-5&livestate=0&rows=20&start=0`

  const [roomRes, anchorRes] = await Promise.allSettled([
    fetchHuyaSearchJson(roomUrl, deps, signal),
    fetchHuyaSearchJson(anchorUrl, deps, signal),
  ])

  const byId = new Map<string, PluginPlatformSearchItem>()
  let succeeded = 0
  let firstError: unknown = null

  if (roomRes.status === 'fulfilled' && roomRes.value.status === 200 && roomRes.value.data) {
    succeeded++
    const docs = asArray(asRecord(asRecord(asRecord(roomRes.value.data).response)['3']).docs)
    docs.forEach((raw, index) => {
      const row = asRecord(raw)
      const roomId = numericId(row.room_id)
      if (!roomId) return
      const nickname = cleanSearchText(row.game_nick, 120) || `虎牙房间 ${roomId}`
      const title = cleanSearchText(row.game_introduction || row.game_roomName, 200)
      const category = cleanSearchText(row.gameName, 80) || undefined
      const viewerCount = parseViewerCount(row.game_total_count)
      const rawCoverUrl = sanitizeHuyaImageUrl(row.game_screenshot)
      const rawAvatarUrl = sanitizeHuyaImageUrl(row.game_imgUrl)
      byId.set(roomId, {
        id: `huya:${roomId}`,
        platform: HUYA_PLATFORM_ID,
        roomId,
        url: `https://www.huya.com/${roomId}`,
        nickname,
        title,
        ...(category ? { category } : {}),
        status: 'live',
        viewerCount,
        rawCoverUrl,
        rawAvatarUrl,
        relevanceRank: index,
      })
    })
  } else if (roomRes.status === 'rejected') {
    firstError = roomRes.reason
  }

  if (anchorRes.status === 'fulfilled' && anchorRes.value.status === 200 && anchorRes.value.data) {
    succeeded++
    const docs = asArray(asRecord(asRecord(asRecord(anchorRes.value.data).response)['1']).docs)
    docs.forEach((raw, index) => {
      const row = asRecord(raw)
      const roomId = numericId(row.room_id)
      if (!roomId) return
      const nickname = cleanSearchText(row.game_nick, 120) || `虎牙房间 ${roomId}`
      const title = cleanSearchText(row.live_intro || row.recommended_text, 200)
      const category = cleanSearchText(row.game_name || row.rec_game_name, 80) || undefined
      const rawAvatarUrl = sanitizeHuyaImageUrl(row.game_avatarUrl180 || row.game_avatarUrl52)
      const status: PluginPlatformSearchItem['status'] = row.gameLiveOn === true ? 'live' : 'offline'
      const existing = byId.get(roomId)
      if (existing) {
        byId.set(roomId, {
          ...existing,
          rawAvatarUrl: rawAvatarUrl ?? existing.rawAvatarUrl,
          title: existing.title || title,
          category: existing.category || category,
          relevanceRank: Math.min(existing.relevanceRank, index),
        })
      } else {
        byId.set(roomId, {
          id: `huya:${roomId}`,
          platform: HUYA_PLATFORM_ID,
          roomId,
          url: `https://www.huya.com/${roomId}`,
          nickname,
          title,
          ...(category ? { category } : {}),
          status,
          viewerCount: null,
          rawCoverUrl: null,
          rawAvatarUrl,
          relevanceRank: index,
        })
      }
    })
  } else if (anchorRes.status === 'rejected' && !firstError) {
    firstError = anchorRes.reason
  }

  if (succeeded === 0) {
    if (signal?.aborted) throw firstError ?? new DOMException('Aborted', 'AbortError')
    const errName = firstError && typeof firstError === 'object' ? (firstError as { name?: unknown }).name : undefined
    if (errName === 'AbortError' || errName === 'TimeoutError') {
      throw new HuyaSearchError('timeout', '虎牙搜索超时，请稍后重试')
    }
    throw new HuyaSearchError('unavailable', '虎牙搜索暂不可用，请稍后重试')
  }

  return limitSearchResults([...byId.values()])
}
