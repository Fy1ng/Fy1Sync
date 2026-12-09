import { randomBytes } from 'node:crypto'
import type { ProxyConfig } from '../config'
import { signBilibili } from '../danmaku/bilibiliClient'
import { networkContext, type NetworkContext } from '../networkPolicy'
import { readPlatformText } from '../platformResponse'
import { isProxyConnectFailure } from '../proxyDispatcher'
import { safeFetch, type Resolver } from '../safeFetch'
import type { SearchImageStore } from './imageStore'
import type {
  LiveSearchItem,
  LiveSearchPlatform,
  LiveSearchPlatformErrorCode,
  LiveSearchStatus,
} from './types'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
const DOMESTIC_TIMEOUT_MS = 8_000
const OVERSEAS_TIMEOUT_MS = 10_000
const MAX_LIVE_PER_PLATFORM = 20
const MAX_NON_LIVE_PER_PLATFORM = 8
const MAX_RESULTS_PER_PLATFORM = MAX_LIVE_PER_PLATFORM + MAX_NON_LIVE_PER_PLATFORM
const BILIBILI_BUVID_TTL_MS = 30 * 60_000
const BILIBILI_WBI_TTL_MS = 20 * 60_000
const BILIBILI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql'
const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'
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

const YOUTUBE_SEARCH_URL = 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false'
const YOUTUBE_CLIENT_VERSION = '2.20261201.00.00'
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const YOUTUBE_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/
const TWITCH_LOGIN_RE = /^[a-z0-9_]{3,25}$/
const NUMERIC_ID_RE = /^[1-9]\d{0,15}$/

export class SearchProviderError extends Error {
  constructor(
    readonly errorCode: LiveSearchPlatformErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'SearchProviderError'
  }
}

export interface SearchProviderDeps {
  images: SearchImageStore
  bilibiliCookieHeader?: (url: string) => Promise<string>
  fetchImpl?: typeof fetch
  resolve?: Resolver
  networkFor?: (platform: LiveSearchPlatform) => NetworkContext
  now?: () => number
  douyuDeviceId?: string
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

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
  const multiplier = unit === '亿' ? 100_000_000
    : unit === '万' ? 10_000
    : unit === '千' || unit === 'k' || unit === 'K' ? 1_000
    : unit === 'm' || unit === 'M' ? 1_000_000
    : unit === 'b' || unit === 'B' ? 1_000_000_000
    : 1
  return Math.round(base * multiplier)
}

function numericId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && NUMERIC_ID_RE.test(value.trim())) return value.trim()
  return null
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'AbortError' || name === 'TimeoutError'
}

function classifyNetworkError(platform: LiveSearchPlatform, error: unknown, callerSignal: AbortSignal): SearchProviderError {
  if (callerSignal.aborted) {
    throw error
  }
  if (error instanceof SearchProviderError) return error
  const overseas = platform === 'twitch' || platform === 'youtube'
  const label = platform === 'douyu' ? '斗鱼'
    : platform === 'huya' ? '虎牙'
    : platform === 'bilibili' ? '哔哩哔哩'
    : platform === 'twitch' ? 'Twitch'
    : 'YouTube'
  if (isProxyConnectFailure(error)) {
    return new SearchProviderError('proxy-required', `${label}搜索需要可用的系统代理`, error)
  }
  const code = (error as { failure?: { code?: string } })?.failure?.code
  if (code === 'proxy-unreachable' || code === 'proxy-type-unsupported' || code === 'proxy-auth-required') {
    return new SearchProviderError('proxy-required', `${label}搜索失败，请检查系统代理设置`, error)
  }
  if (isAbortError(error)) {
    return new SearchProviderError(
      overseas ? 'proxy-required' : 'timeout',
      overseas ? `${label}搜索超时，国内网络请检查系统代理` : `${label}搜索超时，请稍后重试`,
      error,
    )
  }
  if (overseas) {
    return new SearchProviderError('proxy-required', `${label}搜索暂不可达，国内网络请检查系统代理`, error)
  }
  return new SearchProviderError('unavailable', `${label}搜索暂不可用，请稍后重试`, error)
}

async function fetchJsonWithPolicy(
  platform: LiveSearchPlatform,
  url: string,
  hosts: string[],
  deps: SearchProviderDeps,
  signal: AbortSignal,
  init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; data: unknown; contentType: string }> {
  const timeoutMs = platform === 'twitch' || platform === 'youtube' ? OVERSEAS_TIMEOUT_MS : DOMESTIC_TIMEOUT_MS
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const policy: ProxyConfig = {
    enabled: true,
    hosts,
    allowNonStandardPorts: false,
    maxRedirects: 0,
    requestTimeoutMs: timeoutMs,
  }
  try {
    const { response } = await safeFetch(url, policy, {
      ...init,
      signal: requestSignal,
      network: deps.networkFor?.(platform) ?? networkContext(platform),
      fetchImpl: deps.fetchImpl,
      resolve: deps.resolve,
    })
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    const text = await readPlatformText(response, requestSignal)
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    return { status: response.status, data, contentType }
  } catch (error) {
    throw classifyNetworkError(platform, error, signal)
  }
}

function limitPlatformResults(items: readonly LiveSearchItem[]): LiveSearchItem[] {
  const byRank = (a: LiveSearchItem, b: LiveSearchItem) => a.relevanceRank - b.relevanceRank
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

export class BilibiliSearchSession {
  private buvidCache: { cookie: string; at: number } | null = null
  private wbiCache: { key: string; at: number } | null = null

  async getWbiContext(
    deps: SearchProviderDeps,
    signal: AbortSignal,
    forceRefreshWbi = false,
  ): Promise<{ cookie: string; wbiKey: string }> {
    const now = deps.now?.() ?? Date.now()
    const targetUrl = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
    let cookie = ''
    try {
      cookie = (await deps.bilibiliCookieHeader?.(targetUrl))?.trim() ?? ''
    } catch {
      cookie = ''
    }
    const hasBuvid3 = /(?:^|;\s*)buvid3=[^;]+/.test(cookie)
    if (!hasBuvid3) {
      if (!this.buvidCache || now - this.buvidCache.at > BILIBILI_BUVID_TTL_MS) {
        const spi = await fetchJsonWithPolicy(
          'bilibili',
          'https://api.bilibili.com/x/frontend/finger/spi',
          ['api.bilibili.com'],
          deps,
          signal,
          { headers: { 'User-Agent': USER_AGENT, Referer: 'https://www.bilibili.com/' } },
        )
        const spiData = asRecord(asRecord(spi.data).data)
        const b3 = typeof spiData.b_3 === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(spiData.b_3) ? spiData.b_3 : ''
        const b4 = typeof spiData.b_4 === 'string' && /^[a-zA-Z0-9_=+/.%-]{1,256}$/.test(spiData.b_4) ? spiData.b_4 : ''
        if (!b3) {
          throw new SearchProviderError('unavailable', '无法获取哔哩哔哩访客标识')
        }
        this.buvidCache = { cookie: b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`, at: now }
      }
      cookie = cookie ? `${cookie}; ${this.buvidCache.cookie}` : this.buvidCache.cookie
    }

    if (forceRefreshWbi || !this.wbiCache || now - this.wbiCache.at > BILIBILI_WBI_TTL_MS) {
      const nav = await fetchJsonWithPolicy(
        'bilibili',
        'https://api.bilibili.com/x/web-interface/nav',
        ['api.bilibili.com'],
        deps,
        signal,
        { headers: { 'User-Agent': USER_AGENT, Referer: 'https://www.bilibili.com/', Cookie: cookie } },
      )
      const navData = asRecord(asRecord(nav.data).data)
      const wbiImg = asRecord(navData.wbi_img)
      const seed = [wbiImg.img_url, wbiImg.sub_url]
        .map(raw => (typeof raw === 'string' ? raw.split('/').pop()?.split('.')[0] ?? '' : ''))
        .join('')
      if (!/^[0-9a-f]{64}$/i.test(seed)) {
        throw new SearchProviderError('unavailable', '无法获取哔哩哔哩搜索签名')
      }
      const key = BILIBILI_MIXIN.map(index => seed[index]).join('').slice(0, 32)
      this.wbiCache = { key, at: now }
    }

    return { cookie, wbiKey: this.wbiCache.key }
  }

  invalidateWbi(): void {
    this.wbiCache = null
  }

  clear(): void {
    this.buvidCache = null
    this.wbiCache = null
  }
}

export async function searchDouyu(
  query: string,
  deps: SearchProviderDeps,
  signal: AbortSignal,
): Promise<LiveSearchItem[]> {
  const did = deps.douyuDeviceId || randomBytes(16).toString('hex')
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.douyu.com/search/',
    Cookie: `dy_did=${did}; acf_did=${did}`,
  }
  const encoded = encodeURIComponent(query)
  const showUrl = `https://www.douyu.com/japi/search/api/searchShow?kw=${encoded}&page=1&pageSize=20`
  const userUrl = `https://www.douyu.com/japi/search/api/searchUser?kw=${encoded}&page=1&pageSize=20&filterType=1`

  const [showRes, userRes] = await Promise.allSettled([
    fetchJsonWithPolicy('douyu', showUrl, ['www.douyu.com'], deps, signal, { headers }),
    fetchJsonWithPolicy('douyu', userUrl, ['www.douyu.com'], deps, signal, { headers }),
  ])

  const byId = new Map<string, LiveSearchItem>()
  let succeeded = 0
  let firstError: unknown = null

  if (userRes.status === 'fulfilled') {
    const payload = asRecord(userRes.value.data)
    if (userRes.value.status === 200 && payload.error === 0) {
      succeeded++
      const list = asArray(asRecord(payload.data).relateUser)
      list.forEach((raw, index) => {
        const anchor = asRecord(asRecord(raw).anchorInfo)
        const rid = numericId(anchor.rid)
        if (!rid) return
        const vipId = numericId(anchor.vipId)
        const isLiveFlag = anchor.isLive === 1 || anchor.isLive === '1'
        const isReplay = anchor.videoLoop === 1 || anchor.videoLoop === '1'
          || anchor.isLoop === 1 || anchor.isLoop === '1'
          || anchor.roomType === 3 || anchor.roomType === '3'
        const status: LiveSearchStatus = isLiveFlag ? (isReplay ? 'replay' : 'live') : 'offline'
        const nickname = cleanSearchText(anchor.nickName, 120) || `斗鱼房间 ${vipId ?? rid}`
        const title = cleanSearchText(anchor.roomName || anchor.description, 200)
        const category = cleanSearchText(anchor.cateName, 80) || undefined
        const coverUrl = deps.images.register('douyu', anchor.roomSrc)
        const avatarUrl = deps.images.register('douyu', anchor.avatar)
        byId.set(rid, {
          id: `douyu:${rid}`,
          platform: 'douyu',
          roomId: rid,
          ...(vipId && vipId !== rid ? { displayRoom: vipId } : {}),
          url: `https://www.douyu.com/${rid}`,
          nickname,
          title,
          ...(category ? { category } : {}),
          status,
          viewerCount: null,
          coverUrl,
          avatarUrl,
          relevanceRank: index,
        })
      })
    } else if (!firstError) {
      firstError = new SearchProviderError('unavailable', '斗鱼主播搜索返回异常')
    }
  } else {
    firstError = userRes.reason
  }

  if (showRes.status === 'fulfilled') {
    const payload = asRecord(showRes.value.data)
    if (showRes.value.status === 200 && payload.error === 0) {
      succeeded++
      const list = asArray(asRecord(payload.data).relateShow)
      list.forEach((raw, index) => {
        const row = asRecord(raw)
        const rid = numericId(row.rid)
        if (!rid) return
        const isReplay = row.videoLoop === 1 || row.videoLoop === '1'
          || row.isLoop === 1 || row.isLoop === '1'
          || row.roomType === 3 || row.roomType === '3'
        const isLiveFlag = row.isLive === 1 || row.isLive === '1' || row.isLive === undefined
        const status: LiveSearchStatus = isLiveFlag ? (isReplay ? 'replay' : 'live') : 'offline'
        const nickname = cleanSearchText(row.nickName, 120) || `斗鱼房间 ${rid}`
        const title = cleanSearchText(row.roomName, 200)
        const category = cleanSearchText(row.cateName, 80) || undefined
        const hotText = cleanSearchText(row.hot, 40)
        const viewerCount = parseViewerCount(hotText)
        const coverUrl = deps.images.register('douyu', row.roomSrc)
        const avatarUrl = deps.images.register('douyu', row.avatar)
        const existing = byId.get(rid)
        if (existing) {
          byId.set(rid, {
            ...existing,
            title: title || existing.title,
            category: category || existing.category,
            status: existing.status === 'replay' || status === 'replay' ? 'replay' : status,
            viewerCount: viewerCount ?? existing.viewerCount,
            ...(hotText ? { viewerText: hotText } : {}),
            coverUrl: coverUrl ?? existing.coverUrl,
            avatarUrl: avatarUrl ?? existing.avatarUrl,
            relevanceRank: Math.min(existing.relevanceRank, index),
          })
        } else {
          byId.set(rid, {
            id: `douyu:${rid}`,
            platform: 'douyu',
            roomId: rid,
            url: `https://www.douyu.com/${rid}`,
            nickname,
            title,
            ...(category ? { category } : {}),
            status,
            viewerCount,
            ...(hotText ? { viewerText: hotText } : {}),
            coverUrl,
            avatarUrl,
            relevanceRank: index,
          })
        }
      })
    } else if (!firstError) {
      firstError = new SearchProviderError('unavailable', '斗鱼直播间搜索返回异常')
    }
  } else if (!firstError) {
    firstError = showRes.reason
  }

  if (succeeded === 0) {
    throw classifyNetworkError('douyu', firstError, signal)
  }

  return limitPlatformResults([...byId.values()])
}

export async function searchHuya(
  query: string,
  deps: SearchProviderDeps,
  signal: AbortSignal,
): Promise<LiveSearchItem[]> {
  const encoded = encodeURIComponent(query)
  const headers = { 'User-Agent': USER_AGENT, Referer: 'https://www.huya.com/' }
  const roomUrl = `https://search.cdn.huya.com/?m=Search&do=getSearchContent&q=${encoded}&uid=0&v=4&typ=-5&livestate=0&rows=20&start=0`
  const anchorUrl = `https://search.cdn.huya.com/?m=Search&do=getSearchContent&q=${encoded}&uid=0&v=1&typ=-5&livestate=0&rows=20&start=0`

  const [roomRes, anchorRes] = await Promise.allSettled([
    fetchJsonWithPolicy('huya', roomUrl, ['search.cdn.huya.com'], deps, signal, { headers }),
    fetchJsonWithPolicy('huya', anchorUrl, ['search.cdn.huya.com'], deps, signal, { headers }),
  ])

  const byId = new Map<string, LiveSearchItem>()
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
      const coverUrl = deps.images.register('huya', row.game_screenshot)
      const avatarUrl = deps.images.register('huya', row.game_imgUrl)
      byId.set(roomId, {
        id: `huya:${roomId}`,
        platform: 'huya',
        roomId,
        url: `https://www.huya.com/${roomId}`,
        nickname,
        title,
        ...(category ? { category } : {}),
        status: 'live',
        viewerCount,
        coverUrl,
        avatarUrl,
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
      const avatarUrl = deps.images.register('huya', row.game_avatarUrl180 || row.game_avatarUrl52)
      const status: LiveSearchStatus = row.gameLiveOn === true ? 'live' : 'offline'
      const existing = byId.get(roomId)
      if (existing) {
        byId.set(roomId, {
          ...existing,
          avatarUrl: avatarUrl ?? existing.avatarUrl,
          title: existing.title || title,
          category: existing.category || category,
          relevanceRank: Math.min(existing.relevanceRank, index),
        })
      } else {
        byId.set(roomId, {
          id: `huya:${roomId}`,
          platform: 'huya',
          roomId,
          url: `https://www.huya.com/${roomId}`,
          nickname,
          title,
          ...(category ? { category } : {}),
          status,
          viewerCount: null,
          coverUrl: null,
          avatarUrl,
          relevanceRank: index,
        })
      }
    })
  } else if (anchorRes.status === 'rejected' && !firstError) {
    firstError = anchorRes.reason
  }

  if (succeeded === 0) {
    throw classifyNetworkError('huya', firstError ?? new SearchProviderError('unavailable', '虎牙搜索返回异常'), signal)
  }

  return limitPlatformResults([...byId.values()])
}

export async function searchBilibili(
  query: string,
  deps: SearchProviderDeps,
  session: BilibiliSearchSession,
  signal: AbortSignal,
): Promise<LiveSearchItem[]> {
  const execute = async (forceRefreshWbi: boolean) => {
    const { cookie, wbiKey } = await session.getWbiContext(deps, signal, forceRefreshWbi)
    const nowSec = String(Math.floor((deps.now?.() ?? Date.now()) / 1000))
    const signed = signBilibili({
      search_type: 'live',
      keyword: query,
      page: '1',
      wts: nowSec,
    }, wbiKey)
    return fetchJsonWithPolicy(
      'bilibili',
      `https://api.bilibili.com/x/web-interface/wbi/search/type?${signed}`,
      ['api.bilibili.com'],
      deps,
      signal,
      {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: 'https://search.bilibili.com/',
          Cookie: cookie,
        },
      },
    )
  }

  let response = await execute(false)
  let payload = asRecord(response.data)
  if ((payload.code === -352 || payload.code === -403) && !signal.aborted) {
    session.invalidateWbi()
    response = await execute(true)
    payload = asRecord(response.data)
  }

  if (response.status === 412 || payload.code === -412 || payload.code === -352) {
    throw new SearchProviderError('rate-limited', '哔哩哔哩触发频控，请稍后重试或登录哔哩哔哩账号')
  }
  if (response.status !== 200 || payload.code !== 0) {
    throw new SearchProviderError('unavailable', '哔哩哔哩搜索暂不可用，请稍后重试')
  }

  const result = asRecord(asRecord(payload.data).result)
  const rooms = asArray(result.live_room)
  const users = asArray(result.live_user)
  const byId = new Map<string, LiveSearchItem>()

  rooms.forEach((raw, index) => {
    const row = asRecord(raw)
    const roomId = numericId(row.roomid)
    if (!roomId) return
    const shortId = numericId(row.short_id)
    const liveStatus = Number(row.live_status)
    const status: LiveSearchStatus = liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : 'offline'
    const watched = asRecord(row.watched_show)
    const viewerCount = parseViewerCount(watched.num ?? row.online)
    const viewerText = cleanSearchText(watched.text_small, 32) || undefined
    const nickname = cleanSearchText(row.uname, 120) || `B站直播间 ${shortId ?? roomId}`
    const title = cleanSearchText(row.title, 200)
    const category = cleanSearchText(row.cate_name, 80) || undefined
    const coverUrl = deps.images.register('bilibili', row.user_cover || row.cover)
    const avatarUrl = deps.images.register('bilibili', row.uface)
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
      coverUrl,
      avatarUrl,
      relevanceRank: index,
    })
  })

  users.forEach((raw, index) => {
    const row = asRecord(raw)
    const roomId = numericId(row.roomid)
    if (!roomId) return
    const liveStatus = Number(row.live_status)
    const status: LiveSearchStatus = row.is_live === true || liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : 'offline'
    const nickname = cleanSearchText(row.uname, 120) || `B站直播间 ${roomId}`
    const category = cleanSearchText(row.cate_name, 80) || undefined
    const avatarUrl = deps.images.register('bilibili', row.uface)
    const existing = byId.get(roomId)
    if (existing) {
      byId.set(roomId, {
        ...existing,
        avatarUrl: existing.avatarUrl ?? avatarUrl,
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
        coverUrl: null,
        avatarUrl,
        relevanceRank: index,
      })
    }
  })

  return limitPlatformResults([...byId.values()])
}

export async function searchTwitch(
  query: string,
  deps: SearchProviderDeps,
  signal: AbortSignal,
): Promise<LiveSearchItem[]> {
  const response = await fetchJsonWithPolicy(
    'twitch',
    TWITCH_GQL_URL,
    ['gql.twitch.tv'],
    deps,
    signal,
    {
      method: 'POST',
      headers: {
        'Client-Id': TWITCH_WEB_CLIENT_ID,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        query: TWITCH_SEARCH_QUERY,
        variables: { q: query, platform: 'web' },
      }),
    },
  )

  if (response.status === 429) {
    throw new SearchProviderError('rate-limited', 'Twitch 搜索请求过于频繁，请稍后重试')
  }
  const payload = asRecord(response.data)
  if (response.status !== 200 || (Array.isArray(payload.errors) && payload.errors.length > 0)) {
    throw new SearchProviderError('unavailable', 'Twitch 搜索暂不可用，请稍后重试')
  }

  const edges = asArray(asRecord(asRecord(asRecord(payload.data).searchFor).channels).edges)
  const items: LiveSearchItem[] = []
  const seen = new Set<string>()

  edges.forEach((raw, index) => {
    const user = asRecord(asRecord(raw).item)
    const login = typeof user.login === 'string' ? user.login.trim().toLowerCase() : ''
    if (!login || !TWITCH_LOGIN_RE.test(login) || seen.has(login)) return
    seen.add(login)
    const stream = user.stream && typeof user.stream === 'object' ? asRecord(user.stream) : null
    const broadcast = asRecord(user.broadcastSettings)
    const status: LiveSearchStatus = !stream ? 'offline'
      : stream.type === 'rerun' ? 'replay'
      : 'live'
    const nickname = cleanSearchText(user.displayName, 120) || login
    const title = cleanSearchText(stream?.title ?? broadcast.title, 200)
    const category = cleanSearchText(
      asRecord(stream?.game).displayName ?? asRecord(broadcast.game).displayName,
      80,
    ) || undefined
    const viewerCount = stream ? parseViewerCount(stream.viewersCount) : null
    const coverUrl = stream ? deps.images.register('twitch', stream.previewImageURL) : null
    const avatarUrl = deps.images.register('twitch', user.profileImageURL)
    items.push({
      id: `twitch:${login}`,
      platform: 'twitch',
      roomId: login,
      displayRoom: login,
      url: `https://www.twitch.tv/${login}`,
      nickname,
      title,
      ...(category ? { category } : {}),
      status,
      viewerCount,
      coverUrl,
      avatarUrl,
      relevanceRank: index,
    })
  })

  return limitPlatformResults(items)
}

function youtubeText(value: unknown): string {
  const row = asRecord(value)
  if (typeof row.simpleText === 'string') return row.simpleText
  if (Array.isArray(row.runs)) {
    return row.runs.map(part => {
      const text = asRecord(part).text
      return typeof text === 'string' ? text : ''
    }).join('')
  }
  return ''
}

function extractYouTubeSearchItems(data: unknown): JsonRecord[] {
  const sections = asArray(
    asRecord(asRecord(asRecord(asRecord(data).contents).twoColumnSearchResultsRenderer).primaryContents).sectionListRenderer
      ? asRecord(asRecord(asRecord(asRecord(asRecord(data).contents).twoColumnSearchResultsRenderer).primaryContents).sectionListRenderer).contents
      : [],
  )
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
  const badges = asArray(video.badges)
  for (const rawBadge of badges) {
    const badge = asRecord(asRecord(rawBadge).metadataBadgeRenderer)
    if (badge.style === 'BADGE_STYLE_TYPE_LIVE_NOW' || asRecord(badge.icon).iconType === 'LIVE') {
      return true
    }
  }
  const overlays = asArray(video.thumbnailOverlays)
  for (const rawOverlay of overlays) {
    const timeStatus = asRecord(asRecord(rawOverlay).thumbnailOverlayTimeStatusRenderer)
    if (timeStatus.style === 'LIVE') return true
  }
  return false
}

export async function searchYouTube(
  query: string,
  deps: SearchProviderDeps,
  signal: AbortSignal,
): Promise<LiveSearchItem[]> {
  const postSearch = (params: string) => fetchJsonWithPolicy(
    'youtube',
    YOUTUBE_SEARCH_URL,
    ['www.youtube.com'],
    deps,
    signal,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        Origin: 'https://www.youtube.com',
        Referer: 'https://www.youtube.com/',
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
        query,
        params,
      }),
    },
  )

  const [liveRes, channelRes] = await Promise.allSettled([
    postSearch('EgJAAQ=='),
    postSearch('EgIQAg=='),
  ])

  const items: LiveSearchItem[] = []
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
        const hasDuration = Boolean(youtubeText(video.lengthText))
        // Skip regular recorded VODs; keep active live broadcasts and upcoming scheduled streams.
        if (!live && (!upcoming || hasDuration)) continue
        seenIds.add(videoId)
        const ownerRun = asRecord(asArray(asRecord(video.ownerText).runs)[0])
        const browse = asRecord(asRecord(ownerRun.navigationEndpoint).browseEndpoint)
        const channelId = typeof browse.browseId === 'string' && YOUTUBE_CHANNEL_ID_RE.test(browse.browseId)
          ? browse.browseId : undefined
        if (channelId && live) liveChannelIds.add(channelId)
        const canonical = typeof browse.canonicalBaseUrl === 'string' ? browse.canonicalBaseUrl : ''
        const handle = canonical.startsWith('/@') ? cleanSearchText(canonical.slice(1), 64) : undefined
        const nickname = cleanSearchText(ownerRun.text || youtubeText(video.longBylineText), 120) || handle || 'YouTube 频道'
        const title = cleanSearchText(youtubeText(video.title), 200)
        const rawViews = cleanSearchText(youtubeText(video.viewCountText) || youtubeText(video.shortViewCountText), 60)
        const viewerCount = live ? parseViewerCount(rawViews) : null
        const thumbs = asArray(asRecord(video.thumbnail).thumbnails)
        const coverRaw = asRecord(thumbs.at(-1)).url
        const avatarThumbs = asArray(
          asRecord(asRecord(asRecord(video.channelThumbnailSupportedRenderers).channelThumbnailWithLinkRenderer).thumbnail).thumbnails,
        )
        const avatarRaw = asRecord(avatarThumbs.at(-1)).url
        items.push({
          id: `youtube:${videoId}`,
          platform: 'youtube',
          roomId: videoId,
          ...(handle ? { displayRoom: handle } : {}),
          url: `https://www.youtube.com/watch?v=${videoId}`,
          nickname,
          title: upcoming && title ? `【预告】${title}` : title,
          status: live ? 'live' : 'offline',
          viewerCount,
          coverUrl: deps.images.register('youtube', coverRaw),
          avatarUrl: deps.images.register('youtube', avatarRaw),
          relevanceRank: rank++,
        })
      }
    } else {
      firstError = new SearchProviderError('unavailable', 'YouTube 直播搜索返回异常')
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
        const canonical = typeof asRecord(asRecord(channel.navigationEndpoint).browseEndpoint).canonicalBaseUrl === 'string'
          ? String(asRecord(asRecord(channel.navigationEndpoint).browseEndpoint).canonicalBaseUrl) : ''
        const handle = canonical.startsWith('/@') ? cleanSearchText(canonical.slice(1), 64) : undefined
        const nickname = cleanSearchText(youtubeText(channel.title), 120) || handle || 'YouTube 频道'
        const thumbs = asArray(asRecord(channel.thumbnail).thumbnails)
        const avatarRaw = asRecord(thumbs.at(-1)).url
        items.push({
          id: `youtube:${channelId}`,
          platform: 'youtube',
          roomId: channelId,
          ...(handle ? { displayRoom: handle } : {}),
          url: `https://www.youtube.com/channel/${channelId}/live`,
          nickname,
          title: '',
          status: 'offline',
          viewerCount: null,
          coverUrl: null,
          avatarUrl: deps.images.register('youtube', avatarRaw),
          relevanceRank: rank++,
        })
      }
    } else if (!firstError) {
      firstError = new SearchProviderError('unavailable', 'YouTube 频道搜索返回异常')
    }
  } else if (!firstError) {
    firstError = channelRes.reason
  }

  if (succeeded === 0) {
    if (rateLimited) {
      throw new SearchProviderError('rate-limited', 'YouTube 暂时限制了当前节点的搜索请求，请稍后重试或切换代理节点')
    }
    throw classifyNetworkError('youtube', firstError, signal)
  }

  return limitPlatformResults(items)
}
