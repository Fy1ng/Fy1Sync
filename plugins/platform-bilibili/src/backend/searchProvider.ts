/**
 * Self-contained Bilibili live search provider (`search_type=live` with WBI signing
 * and `-352`/`-403` WBI-refresh retry).
 */

import type { PluginBackendContext, PluginPlatformSearchItem } from '../../../../packages/plugin-sdk'
import {
  asArray,
  asRecord,
  BILIBILI_USER_AGENT,
  bilibiliMediaImageUrl,
  makeCodedError,
} from './shared'
import { BilibiliWbiSession, signBilibili } from './wbi'

const SEARCH_URL = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
const SEARCH_TIMEOUT_MS = 8_000
const MAX_LIVE_RESULTS = 20
const MAX_NON_LIVE_RESULTS = 8
const MAX_TOTAL_RESULTS = MAX_LIVE_RESULTS + MAX_NON_LIVE_RESULTS
const NUMERIC_ID_RE = /^[1-9]\d{0,15}$/

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function cleanSearchText(raw: unknown, maxLength = 200): string {
  if (typeof raw !== 'string') return ''
  const stripped = raw
    .replace(/<[^>]{0,120}>/g, '')
    .replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (full, entity: string) => {
      const lower = entity.toLowerCase()
      if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(lower.slice(2), 16)
        return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      if (lower.startsWith('#')) {
        const code = Number.parseInt(lower.slice(1), 10)
        return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      return full
    })
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.slice(0, maxLength)
}

export function parseViewerCount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null
  }
  if (typeof raw !== 'string') return null
  const text = raw.replace(/,/g, '').trim()
  if (!text) return null
  const match = /([0-9]+(?:\.[0-9]+)?)\s*(亿|万|千|[kKmMbB])?/.exec(text)
  if (!match) return null
  const base = Number.parseFloat(match[1]!)
  if (!Number.isFinite(base) || base < 0) return null
  const unit = match[2] ?? ''
  const multiplier =
    unit === '亿'
      ? 100_000_000
      : unit === '万'
        ? 10_000
        : unit === '千' || unit === 'k' || unit === 'K'
          ? 1_000
          : unit === 'm' || unit === 'M'
            ? 1_000_000
            : unit === 'b' || unit === 'B'
              ? 1_000_000_000
              : 1
  return Math.round(base * multiplier)
}

function numericId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && NUMERIC_ID_RE.test(value.trim())) return value.trim()
  return null
}

function limitResults(items: readonly PluginPlatformSearchItem[]): PluginPlatformSearchItem[] {
  const byRank = (a: PluginPlatformSearchItem, b: PluginPlatformSearchItem) => a.relevanceRank - b.relevanceRank
  const live = items.filter(item => item.status === 'live').sort(byRank)
  const nonLive = items.filter(item => item.status !== 'live').sort(byRank)
  const pickedLive = live.slice(0, MAX_LIVE_RESULTS)
  const pickedNonLive = nonLive.slice(0, MAX_NON_LIVE_RESULTS)
  const remaining = MAX_TOTAL_RESULTS - pickedLive.length - pickedNonLive.length
  if (remaining > 0) {
    if (live.length > pickedLive.length) {
      pickedLive.push(...live.slice(pickedLive.length, pickedLive.length + remaining))
    } else if (nonLive.length > pickedNonLive.length) {
      pickedNonLive.push(...nonLive.slice(pickedNonLive.length, pickedNonLive.length + remaining))
    }
  }
  return [...pickedLive, ...pickedNonLive]
}

export async function searchBilibiliLive(
  ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
  wbiSession: BilibiliWbiSession,
  req: { readonly query: string; readonly refresh?: boolean },
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<PluginPlatformSearchItem[]> {
  const query = req.query.trim()
  if (!query) return []

  const execute = async (forceRefreshWbi: boolean) => {
    const { cookie, wbiKey } = await wbiSession.getWbiContext(ctx, {
      signal,
      forceRefreshWbi,
      targetUrl: SEARCH_URL,
      referer: 'https://www.bilibili.com/',
    })
    const nowSec = String(Math.floor(now() / 1000))
    const signed = signBilibili(
      {
        search_type: 'live',
        keyword: query,
        page: '1',
        wts: nowSec,
      },
      wbiKey,
    )
    const response = await ctx.net.request(
      {
        url: `${SEARCH_URL}?${signed}`,
        method: 'GET',
        platform: 'bilibili',
        timeoutMs: SEARCH_TIMEOUT_MS,
        redirect: 'manual',
        headers: {
          'User-Agent': BILIBILI_USER_AGENT,
          Referer: 'https://search.bilibili.com/',
          Cookie: cookie,
        },
      },
      signal,
    )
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

  let response = await execute(req.refresh === true)
  let payload = asRecord(response.data)
  if ((payload.code === -352 || payload.code === -403) && !signal?.aborted) {
    wbiSession.invalidateWbi()
    response = await execute(true)
    payload = asRecord(response.data)
  }

  if (response.status === 412 || payload.code === -412 || payload.code === -352) {
    throw makeCodedError('rate-limited', '哔哩哔哩触发频控，请稍后重试或登录哔哩哔哩账号')
  }
  if (response.status !== 200 || payload.code !== 0) {
    throw makeCodedError('unavailable', '哔哩哔哩搜索暂不可用，请稍后重试')
  }

  const result = asRecord(asRecord(payload.data).result)
  const rooms = asArray(result.live_room)
  const users = asArray(result.live_user)
  const byId = new Map<string, PluginPlatformSearchItem>()

  rooms.forEach((raw, index) => {
    const row = asRecord(raw)
    const roomId = numericId(row.roomid)
    if (!roomId) return
    const shortId = numericId(row.short_id)
    const liveStatus = Number(row.live_status)
    const status: PluginPlatformSearchItem['status'] = liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : 'offline'
    const watched = asRecord(row.watched_show)
    const viewerCount = parseViewerCount(watched.num ?? row.online)
    const viewerText = cleanSearchText(watched.text_small, 32) || undefined
    const nickname = cleanSearchText(row.uname, 120) || `B站直播间 ${shortId ?? roomId}`
    const title = cleanSearchText(row.title, 200)
    const category = cleanSearchText(row.cate_name, 80) || undefined
    const rawCoverUrl = bilibiliMediaImageUrl(row.user_cover || row.cover)
    const rawAvatarUrl = bilibiliMediaImageUrl(row.uface)
    byId.set(roomId, {
      id: `bilibili:${roomId}`,
      platform: 'bilibili',
      roomId,
      ...(shortId && shortId !== roomId ? { displayRoom: shortId } : {}),
      url: `https://live.bilibili.com/${roomId}`,
      nickname,
      title,
      ...(category ? { category } : {}),
      status,
      viewerCount,
      ...(viewerText ? { viewerText } : {}),
      rawCoverUrl,
      rawAvatarUrl,
      relevanceRank: index,
    })
  })

  users.forEach((raw, index) => {
    const row = asRecord(raw)
    const roomId = numericId(row.roomid)
    if (!roomId) return
    const liveStatus = Number(row.live_status)
    const status: PluginPlatformSearchItem['status'] =
      row.is_live === true || liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : 'offline'
    const nickname = cleanSearchText(row.uname, 120) || `B站直播间 ${roomId}`
    const category = cleanSearchText(row.cate_name, 80) || undefined
    const rawAvatarUrl = bilibiliMediaImageUrl(row.uface)
    const existing = byId.get(roomId)
    if (existing) {
      byId.set(roomId, {
        ...existing,
        rawAvatarUrl: existing.rawAvatarUrl ?? rawAvatarUrl,
        category: existing.category ?? category,
        relevanceRank: Math.min(existing.relevanceRank, index),
      })
    } else {
      byId.set(roomId, {
        id: `bilibili:${roomId}`,
        platform: 'bilibili',
        roomId,
        url: `https://live.bilibili.com/${roomId}`,
        nickname,
        title: '',
        ...(category ? { category } : {}),
        status,
        viewerCount: null,
        rawCoverUrl: null,
        rawAvatarUrl,
        relevanceRank: index,
      })
    }
  })

  return limitResults([...byId.values()])
}
