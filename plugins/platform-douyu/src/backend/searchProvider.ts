/**
 * Douyu live search provider for `fy1.platform-douyu`.
 * Queries `searchShow` and `searchUser` in parallel via `ctx.net.request` (`networkPurpose: 'api'`),
 * merges and deduplicates by `rid`, preserves `vipId` (`displayRoom`), and caps results (20 live + 8 non-live).
 */

import { randomBytes } from 'node:crypto'
import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformSearchItem,
} from '../../../../packages/plugin-sdk'
import {
  asArray,
  asRecord,
  cleanSearchText,
  DOUYU_ORIGIN,
  DOUYU_PLATFORM_ID,
  DOUYU_USER_AGENT,
  parseViewerCount,
  positiveId,
  sanitizeDouyuImageUrl,
} from './constants'

const SEARCH_TIMEOUT_MS = 8_000
const MAX_LIVE_PER_PLATFORM = 20
const MAX_NON_LIVE_PER_PLATFORM = 8
const MAX_RESULTS_PER_PLATFORM = MAX_LIVE_PER_PLATFORM + MAX_NON_LIVE_PER_PLATFORM

export type DouyuSearchErrorCode = 'unavailable' | 'timeout' | 'rate-limited'

export class DouyuSearchError extends Error {
  constructor(
    readonly code: DouyuSearchErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'DouyuSearchError'
  }
}

export interface DouyuSearchDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly deviceId?: string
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

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  deps: DouyuSearchDeps,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown }> {
  const res = await deps.net.request(
    {
      url,
      method: 'GET',
      platform: DOUYU_PLATFORM_ID,
      networkPurpose: 'api',
      timeoutMs: SEARCH_TIMEOUT_MS,
      redirect: 'manual',
      headers,
    },
    signal,
  )
  let data: unknown = null
  if (res.bodyText) {
    try {
      data = JSON.parse(res.bodyText)
    } catch {
      data = null
    }
  }
  return { status: res.status, data }
}

function classifyError(error: unknown, signal?: AbortSignal): DouyuSearchError {
  if (signal?.aborted) throw error
  if (error instanceof DouyuSearchError) return error
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined
  if (name === 'AbortError' || name === 'TimeoutError') {
    return new DouyuSearchError('timeout', '斗鱼搜索超时，请稍后重试')
  }
  return new DouyuSearchError('unavailable', '斗鱼搜索暂不可用，请稍后重试')
}

export async function searchDouyuRooms(
  req: { readonly query: string; readonly refresh?: boolean },
  deps: DouyuSearchDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformSearchItem[]> {
  const did = deps.deviceId || randomBytes(16).toString('hex')
  const headers = {
    'User-Agent': DOUYU_USER_AGENT,
    Referer: `${DOUYU_ORIGIN}/search/`,
    Cookie: `dy_did=${did}; acf_did=${did}`,
  }
  const encoded = encodeURIComponent(req.query)
  const showUrl = `${DOUYU_ORIGIN}/japi/search/api/searchShow?kw=${encoded}&page=1&pageSize=20`
  const userUrl = `${DOUYU_ORIGIN}/japi/search/api/searchUser?kw=${encoded}&page=1&pageSize=20&filterType=1`

  const [showRes, userRes] = await Promise.allSettled([
    fetchJson(showUrl, headers, deps, signal),
    fetchJson(userUrl, headers, deps, signal),
  ])

  const byId = new Map<string, PluginPlatformSearchItem>()
  let succeeded = 0
  let firstError: unknown = null

  if (userRes.status === 'fulfilled') {
    const payload = asRecord(userRes.value.data)
    if (userRes.value.status === 200 && payload.error === 0) {
      succeeded += 1
      const list = asArray(asRecord(payload.data).relateUser)
      list.forEach((raw, index) => {
        const anchor = asRecord(asRecord(raw).anchorInfo)
        const rid = positiveId(anchor.rid)
        if (!rid) return
        const vipId = positiveId(anchor.vipId)
        const isLiveFlag = anchor.isLive === 1 || anchor.isLive === '1'
        const isReplay = anchor.videoLoop === 1 || anchor.videoLoop === '1'
          || anchor.isLoop === 1 || anchor.isLoop === '1'
          || anchor.roomType === 3 || anchor.roomType === '3'
        const status: PluginPlatformSearchItem['status'] = isLiveFlag ? (isReplay ? 'replay' : 'live') : 'offline'
        const nickname = cleanSearchText(anchor.nickName, 120) || `斗鱼房间 ${vipId ?? rid}`
        const title = cleanSearchText(anchor.roomName || anchor.description, 200)
        const category = cleanSearchText(anchor.cateName, 80) || undefined
        const rawCoverUrl = sanitizeDouyuImageUrl(anchor.roomSrc)
        const rawAvatarUrl = sanitizeDouyuImageUrl(anchor.avatar)
        byId.set(rid, {
          id: `douyu:${rid}`,
          platform: DOUYU_PLATFORM_ID,
          roomId: rid,
          ...(vipId && vipId !== rid ? { displayRoom: vipId } : {}),
          url: `${DOUYU_ORIGIN}/${rid}`,
          nickname,
          title,
          ...(category ? { category } : {}),
          status,
          viewerCount: null,
          rawCoverUrl,
          rawAvatarUrl,
          relevanceRank: index,
        })
      })
    } else if (!firstError) {
      firstError = new DouyuSearchError('unavailable', '斗鱼主播搜索返回异常')
    }
  } else {
    firstError = userRes.reason
  }

  if (showRes.status === 'fulfilled') {
    const payload = asRecord(showRes.value.data)
    if (showRes.value.status === 200 && payload.error === 0) {
      succeeded += 1
      const list = asArray(asRecord(payload.data).relateShow)
      list.forEach((raw, index) => {
        const row = asRecord(raw)
        const rid = positiveId(row.rid)
        if (!rid) return
        const isReplay = row.videoLoop === 1 || row.videoLoop === '1'
          || row.isLoop === 1 || row.isLoop === '1'
          || row.roomType === 3 || row.roomType === '3'
        const isLiveFlag = row.isLive === 1 || row.isLive === '1' || row.isLive === undefined
        const status: PluginPlatformSearchItem['status'] = isLiveFlag ? (isReplay ? 'replay' : 'live') : 'offline'
        const nickname = cleanSearchText(row.nickName, 120) || `斗鱼房间 ${rid}`
        const title = cleanSearchText(row.roomName, 200)
        const category = cleanSearchText(row.cateName, 80) || undefined
        const hotText = cleanSearchText(row.hot, 40)
        const viewerCount = parseViewerCount(hotText)
        const rawCoverUrl = sanitizeDouyuImageUrl(row.roomSrc)
        const rawAvatarUrl = sanitizeDouyuImageUrl(row.avatar)
        const existing = byId.get(rid)
        if (existing) {
          byId.set(rid, {
            ...existing,
            title: title || existing.title,
            category: category || existing.category,
            status: existing.status === 'replay' || status === 'replay' ? 'replay' : status,
            viewerCount: viewerCount ?? existing.viewerCount,
            ...(hotText ? { viewerText: hotText } : {}),
            rawCoverUrl: rawCoverUrl ?? existing.rawCoverUrl,
            rawAvatarUrl: rawAvatarUrl ?? existing.rawAvatarUrl,
            relevanceRank: Math.min(existing.relevanceRank, index),
          })
        } else {
          byId.set(rid, {
            id: `douyu:${rid}`,
            platform: DOUYU_PLATFORM_ID,
            roomId: rid,
            url: `${DOUYU_ORIGIN}/${rid}`,
            nickname,
            title,
            ...(category ? { category } : {}),
            status,
            viewerCount,
            ...(hotText ? { viewerText: hotText } : {}),
            rawCoverUrl,
            rawAvatarUrl,
            relevanceRank: index,
          })
        }
      })
    } else if (!firstError) {
      firstError = new DouyuSearchError('unavailable', '斗鱼直播间搜索返回异常')
    }
  } else if (!firstError) {
    firstError = showRes.reason
  }

  if (succeeded === 0) {
    throw classifyError(firstError, signal)
  }

  return limitSearchResults([...byId.values()])
}
