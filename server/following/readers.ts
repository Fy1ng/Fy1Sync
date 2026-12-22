/**
 * Platform-specific read-only following list readers (Bilibili, Huya, Twitch, Douyin, YouTube).
 * Douyu reuses the existing `DouyuInsightsGateway.readFollowedRooms` via `FollowingService`.
 *
 * Security invariants:
 * - Every outbound request uses `safeFetch` with fixed exact host allowlists, `maxRedirects: 0`,
 *   `allowNonStandardPorts: false`, and strict non-media `networkContext(platform)`.
 * - Credentials, cookies, OAuth headers, signatures, continuation tokens, and raw upstream bodies
 *   never appear in returned DTOs or thrown errors.
 * - Every paginated reader bounds pages, items, response size, and overall elapsed time,
 *   re-verifies auth revision/busy state before every page, and detects pagination loops.
 */
import { createHash } from 'node:crypto'
import { networkContext, type NetworkContext } from '../networkPolicy'
import { safeFetch, type Resolver } from '../safeFetch'
import { decodeHuyaHtmlEntities } from '../platforms/huya'
import { buildHuyaWsCookieHeader } from '../huya/messageSender'
import { MAX_HUYA_COOKIE_BYTES } from '../huya/messageProtocol'
import {
  hasAuthenticationCookies,
  scopedCookieHeader,
  selectCookiesForUrl,
  type BrowserCookie,
  type HuyaSendCredentialSnapshot,
} from '../../electron/cookies'
import {
  decodeHuyaSubscribeListResponse,
  encodeHuyaSubscribeListRequest,
  HUYA_WUP_HTTP_URL,
  MAX_HUYA_SUBSCRIBE_PACKET,
} from './huyaWup'
import type {
  FollowingChannelStatus,
  FollowingCoverage,
  FollowingFeedScope,
  FollowingPlatform,
} from './types'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'
const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql'
const DOUYIN_FOLLOW_LIVE_URL = 'https://live.douyin.com/webcast/web/feed/follow/?aid=6383&app_name=douyin_web&device_platform=web&channel=channel_pc_web&request_tag_from=web&scene=aweme_pc_follow_top'
const YOUTUBE_CHANNELS_URL = 'https://www.youtube.com/feed/channels'
const YOUTUBE_BROWSE_URL = 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false&alt=json'

const PAGE_TIMEOUT_MS = 15_000
const OVERALL_TIMEOUT_MS = 25_000
const YOUTUBE_OVERALL_TIMEOUT_MS = 20_000
const MAX_JSON_BYTES = 2 * 1024 * 1024
const MAX_YOUTUBE_HTML_BYTES = 4 * 1024 * 1024
export const MAX_FOLLOWING_CHANNELS = 1000
const MAX_BILIBILI_PAGES = 40
const MAX_HUYA_PAGES = 40
const MAX_TWITCH_PAGES = 15
const MAX_YOUTUBE_PAGES = 15

export type FollowingReadErrorCode =
  | 'following-login-required'
  | 'following-scope-untrusted'
  | 'following-unavailable'
  | 'following-invalid-data'
  | 'following-rate-limited'
  | 'account-busy'
  | 'account-changed'
  | 'cancelled'

const ERROR_MESSAGES: Record<FollowingReadErrorCode, string> = {
  'following-login-required': '请先登录该平台账号后再读取关注列表',
  'following-scope-untrusted': '当前虎牙账号缺少 Cookie 作用域信息，请使用应用内登录，或通过浏览器数据库及包含完整作用域的 Cookie 文件重新导入',
  'following-unavailable': '暂时无法读取该平台的关注列表，请稍后重试',
  'following-invalid-data': '平台返回的关注列表格式异常或暂不可用',
  'following-rate-limited': '平台请求过于频繁，请稍后再试',
  'account-busy': '账号正在登录或退出，请稍后重试',
  'account-changed': '当前账号已变更，请重新确认',
  cancelled: '操作已取消',
}

export class FollowingReadError extends Error {
  constructor(readonly code: FollowingReadErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'FollowingReadError'
  }
}

export interface RawFollowedChannel {
  id: string
  platform: FollowingPlatform
  input: string
  roomId: string
  nickname: string
  title: string
  rawAvatarUrl: string | null
  status: FollowingChannelStatus
  startedAt: number | null
  popularity: number | null
  area?: string
  url: string
}

export interface RawFollowingReadResult {
  platform: FollowingPlatform
  accountId?: string
  checkedAt: number
  coverage: FollowingCoverage
  feedScope: FollowingFeedScope
  supportsLiveStatus: boolean
  channels: RawFollowedChannel[]
  notice: string | null
}

export interface CommonReaderDeps {
  fetchImpl?: typeof fetch
  resolve?: Resolver
  networkFor?: (platform: FollowingPlatform) => NetworkContext
  now?: () => number
  isBusy?: () => boolean
  readRevision?: () => string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function cleanText(value: unknown, max = 160): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max)
}

function positiveId(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : null
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function parseTimestampMs(value: unknown, now: number): number | null {
  if (typeof value === 'string' && value.includes('T')) {
    const ms = Date.parse(value)
    return Number.isSafeInteger(ms) && ms >= 946_684_800_000 && ms <= now + 60_000 ? ms : null
  }
  const n = nonNegativeInt(value)
  if (n === null || n === 0) return null
  const ms = n < 100_000_000_000 ? n * 1000 : n
  return Number.isSafeInteger(ms) && ms >= 946_684_800_000 && ms <= now + 60_000 ? ms : null
}

function parseCookiePairs(header: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name && value && !map.has(name)) map.set(name, value)
  }
  return map
}

function combineSignals(parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const timerController = new AbortController()
  const timer = setTimeout(() => timerController.abort(new Error('timeout')), timeoutMs)
  timer.unref?.()
  const signal = AbortSignal.any([parent, timerController.signal])
  return {
    signal,
    timedOut: () => timerController.signal.aborted && !parent.aborted,
    cleanup: () => clearTimeout(timer),
  }
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new FollowingReadError('cancelled')
}

function assertAuthStable(deps: CommonReaderDeps, expectedRevision: string | undefined, signal: AbortSignal): void {
  assertNotAborted(signal)
  if (deps.isBusy?.()) throw new FollowingReadError('account-busy')
  if (expectedRevision !== undefined && deps.readRevision && deps.readRevision() !== expectedRevision) {
    throw new FollowingReadError('account-changed')
  }
}

async function readBoundedBytes(response: Response, signal: AbortSignal, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const lengthHeader = response.headers.get('content-length')
  if (lengthHeader !== null && (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) > maxBytes)) {
    await response.body?.cancel().catch(() => undefined)
    throw new FollowingReadError('following-invalid-data')
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new FollowingReadError('following-invalid-data')
    return buf
  }
  const reader = response.body.getReader()
  const onAbort = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', onAbort, { once: true })
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      assertNotAborted(signal)
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        onAbort()
        throw new FollowingReadError('following-invalid-data')
      }
      chunks.push(next.value)
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  assertNotAborted(signal)
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  const bytes = await readBoundedBytes(response, signal, maxBytes)
  return new TextDecoder('utf-8').decode(bytes)
}

function parseJsonSafe(raw: string): unknown {
  try { return JSON.parse(raw) } catch { throw new FollowingReadError('following-invalid-data') }
}

// ---------------------------------------------------------------------------
// 1. Bilibili
// ---------------------------------------------------------------------------

export interface BilibiliFollowingDeps extends CommonReaderDeps {
  cookieHeader: (url: string) => Promise<string>
}

export async function readBilibiliFollowing(
  deps: BilibiliFollowingDeps,
  parentSignal: AbortSignal,
): Promise<RawFollowingReadResult> {
  const now = deps.now ?? Date.now
  const startRevision = deps.readRevision?.()
  const overall = combineSignals(parentSignal, OVERALL_TIMEOUT_MS)
  try {
    assertAuthStable(deps, startRevision, overall.signal)
    const seen = new Set<string>()
    const channels: RawFollowedChannel[] = []
    let coverage: FollowingCoverage = 'all-pages'
    let notice: string | null = null
    let totalPages = 1
    let pagesRead = 0

    for (let page = 1; page <= MAX_BILIBILI_PAGES && page <= totalPages; page++) {
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }
      assertAuthStable(deps, startRevision, parentSignal)
      const url = `https://api.live.bilibili.com/xlive/web-ucenter/user/following?page=${page}&page_size=29&ignoreRecord=1&hit_ab=true`
      const cookie = await deps.cookieHeader(url)
      assertAuthStable(deps, startRevision, parentSignal)
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }
      const pairs = parseCookiePairs(cookie)
      if (!pairs.has('SESSDATA') || !positiveId(pairs.get('DedeUserID'))) {
        throw new FollowingReadError('following-login-required')
      }

      const pageSignal = combineSignals(overall.signal, PAGE_TIMEOUT_MS)
      let payload: Record<string, unknown>
      try {
        const { response } = await safeFetch(url, {
          enabled: true,
          hosts: ['api.live.bilibili.com'],
          allowNonStandardPorts: false,
          maxRedirects: 0,
          requestTimeoutMs: PAGE_TIMEOUT_MS,
        }, {
          method: 'GET',
          signal: pageSignal.signal,
          network: deps.networkFor?.('bilibili') ?? networkContext('bilibili'),
          fetchImpl: deps.fetchImpl,
          resolve: deps.resolve,
          headers: {
            Accept: 'application/json',
            Origin: 'https://t.bilibili.com',
            Referer: 'https://live.bilibili.com/',
            'User-Agent': USER_AGENT,
            Cookie: cookie,
          },
        })
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-login-required')
        }
        if (response.status === 429) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-rate-limited')
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-unavailable')
        }
        payload = asRecord(parseJsonSafe(await readBoundedText(response, pageSignal.signal, MAX_JSON_BYTES)))
      } catch (error) {
        if (parentSignal.aborted) throw new FollowingReadError('cancelled')
        if (error instanceof FollowingReadError && (error.code === 'following-login-required' || error.code === 'account-busy' || error.code === 'account-changed')) {
          throw error
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = overall.timedOut() || pageSignal.timedOut()
            ? '后续关注页读取超时，已返回已读取的部分关注主播'
            : '后续关注页读取失败，已返回已读取的部分关注主播'
          break
        }
        if (error instanceof FollowingReadError && error.code !== 'cancelled') throw error
        throw new FollowingReadError('following-unavailable')
      } finally {
        pageSignal.cleanup()
      }

      assertAuthStable(deps, startRevision, parentSignal)
      const code = payload.code
      if (code === -101) throw new FollowingReadError('following-login-required')
      if (code === -412) throw new FollowingReadError('following-rate-limited')
      if (code !== 0) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '后续关注页返回异常，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }

      const data = asRecord(payload.data)
      if (!Array.isArray(data.list)) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '后续关注页数据不完整，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-invalid-data')
      }
      pagesRead++
      const declaredPages = nonNegativeInt(data.totalPage)
      if (page === 1 && declaredPages !== null) {
        totalPages = declaredPages
      }

      const rawList = data.list
      for (const rawItem of rawList) {
        const item = asRecord(rawItem)
        const roomId = positiveId(item.roomid)
        if (!roomId || seen.has(roomId)) continue
        if (channels.length >= MAX_FOLLOWING_CHANNELS) {
          coverage = 'partial'
          notice = `关注列表超过单次读取上限（${MAX_FOLLOWING_CHANNELS} 个），已显示前 ${MAX_FOLLOWING_CHANNELS} 个直播间`
          break
        }
        seen.add(roomId)
        const liveStatus = item.live_status
        const status: FollowingChannelStatus = liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : liveStatus === 0 ? 'offline' : 'unknown'
        const nickname = cleanText(item.uname, 100) || `房间 ${roomId}`
        const title = cleanText(item.title, 200)
        const area = cleanText(item.area_name_v2 || item.area_name, 60)
        channels.push({
          id: roomId,
          platform: 'bilibili',
          input: `https://live.bilibili.com/${roomId}`,
          roomId,
          nickname,
          title,
          rawAvatarUrl: cleanText(item.face, 2048) || null,
          status,
          startedAt: status === 'live' ? parseTimestampMs(item.record_live_time, now()) : null,
          popularity: null,
          ...(area ? { area } : {}),
          url: `https://live.bilibili.com/${roomId}`,
        })
      }

      if (coverage === 'partial') break
      if (rawList.length === 0) break
      if (page === MAX_BILIBILI_PAGES && totalPages > MAX_BILIBILI_PAGES) {
        coverage = 'partial'
        notice = '关注页数超过单次读取上限，已返回前 40 页'
        break
      }
    }

    assertAuthStable(deps, startRevision, parentSignal)
    return {
      platform: 'bilibili',
      checkedAt: now(),
      coverage,
      feedScope: 'all',
      supportsLiveStatus: true,
      channels,
      notice,
    }
  } finally {
    overall.cleanup()
  }
}

// ---------------------------------------------------------------------------
// 2. Huya (TarsV3 HTTP WUP over cdnws.api.huya.com)
// ---------------------------------------------------------------------------

export interface HuyaFollowingDeps extends CommonReaderDeps {
  readCredentials: () => Promise<HuyaSendCredentialSnapshot>
}

export async function readHuyaFollowing(
  deps: HuyaFollowingDeps,
  parentSignal: AbortSignal,
): Promise<RawFollowingReadResult> {
  const now = deps.now ?? Date.now
  const startRevision = deps.readRevision?.()
  const overall = combineSignals(parentSignal, OVERALL_TIMEOUT_MS)

  let pinnedCredRevision: number | null = null
  let pinnedUid: string | null = null

  const requireTrustedCredentials = async (signal: AbortSignal = parentSignal): Promise<{ uid: bigint; wsCookie: string; guid: string }> => {
    assertAuthStable(deps, startRevision, signal)
    const snapshot = await deps.readCredentials()
    assertAuthStable(deps, startRevision, signal)
    if (!snapshot.hasCheckAuth) throw new FollowingReadError('following-login-required')
    if (!snapshot.scopeTrusted) throw new FollowingReadError('following-scope-untrusted')
    if (!snapshot.hasSendAuth || !snapshot.cookieUid || !snapshot.sendHeader) {
      throw new FollowingReadError('following-login-required')
    }
    if (snapshot.expiresAtMs !== null && snapshot.expiresAtMs <= now()) {
      throw new FollowingReadError('following-login-required')
    }
    if (pinnedCredRevision === null) {
      pinnedCredRevision = snapshot.credentialRevision
      pinnedUid = snapshot.cookieUid
    } else if (snapshot.credentialRevision !== pinnedCredRevision || snapshot.cookieUid !== pinnedUid) {
      throw new FollowingReadError('account-changed')
    }
    const wsCookie = buildHuyaWsCookieHeader(snapshot.sendHeader)
    const pairs = parseCookiePairs(wsCookie)
    const filteredUid = pairs.get('udb_uid')
    const filteredToken = pairs.get('udb_biztoken')
    if (!wsCookie || Buffer.byteLength(wsCookie, 'utf8') > MAX_HUYA_COOKIE_BYTES
      || filteredUid !== snapshot.cookieUid || !filteredToken) {
      throw new FollowingReadError('following-login-required')
    }
    const rawGuid = pairs.get('guid') ?? ''
    const guid = rawGuid.length <= 128 && !/[\x00-\x1f\x7f]/.test(rawGuid) ? rawGuid : ''
    return { uid: BigInt(snapshot.cookieUid), wsCookie, guid }
  }

  try {
    const seen = new Set<string>()
    const channels: RawFollowedChannel[] = []
    let coverage: FollowingCoverage = 'all-pages'
    let notice: string | null = null
    let pagesRead = 0
    let requestSeq = 1

    for (let pageIndex = 0; pageIndex < MAX_HUYA_PAGES; pageIndex++) {
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取虎牙关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }
      const creds = await requireTrustedCredentials(parentSignal)
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取虎牙关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }
      const requestId = requestSeq++
      const body = encodeHuyaSubscribeListRequest({
        uid: creds.uid,
        cookie: creds.wsCookie,
        guid: creds.guid,
        pageIndex,
        requestId,
      })

      const pageSignal = combineSignals(overall.signal, PAGE_TIMEOUT_MS)
      let decoded: ReturnType<typeof decodeHuyaSubscribeListResponse>
      try {
        const { response } = await safeFetch(HUYA_WUP_HTTP_URL, {
          enabled: true,
          hosts: ['cdnws.api.huya.com'],
          allowNonStandardPorts: false,
          maxRedirects: 0,
          requestTimeoutMs: PAGE_TIMEOUT_MS,
        }, {
          method: 'POST',
          signal: pageSignal.signal,
          network: deps.networkFor?.('huya') ?? networkContext('huya'),
          fetchImpl: deps.fetchImpl,
          resolve: deps.resolve,
          headers: {
            'Content-Type': 'application/octet-stream',
            Origin: 'https://www.huya.com',
            Referer: 'https://www.huya.com/',
            'User-Agent': USER_AGENT,
          },
          body,
        })
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-login-required')
        }
        if (response.status === 429) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-rate-limited')
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-unavailable')
        }
        const bytes = await readBoundedBytes(response, pageSignal.signal, MAX_HUYA_SUBSCRIBE_PACKET)
        decoded = decodeHuyaSubscribeListResponse(bytes, requestId)
      } catch (error) {
        if (parentSignal.aborted) throw new FollowingReadError('cancelled')
        if (error instanceof FollowingReadError && [
          'following-login-required',
          'following-scope-untrusted',
          'account-busy',
          'account-changed',
        ].includes(error.code)) {
          throw error
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = overall.timedOut() || pageSignal.timedOut()
            ? '后续虎牙关注页读取超时，已返回已读取的部分关注主播'
            : '后续虎牙关注页读取失败，已返回已读取的部分关注主播'
          break
        }
        if (error instanceof FollowingReadError && error.code !== 'cancelled') throw error
        throw new FollowingReadError('following-unavailable')
      } finally {
        pageSignal.cleanup()
      }

      // Re-verify credentials did not change while the request was in flight.
      await requireTrustedCredentials(parentSignal)

      if (decoded.returnCode < 0) {
        if ([-905, -401, -1001, -1002, -1401].includes(decoded.returnCode)) {
          throw new FollowingReadError('following-login-required')
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '后续虎牙关注页返回异常，已返回已读取的部分关注主播'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }

      pagesRead++
      for (const item of decoded.items) {
        const numericRoom = item.roomId > 0 ? String(item.roomId) : null
        const aliasRoom = !numericRoom && /^[A-Za-z0-9_-]{1,64}$/.test(item.privateHost) ? item.privateHost : null
        const roomKey = numericRoom ?? aliasRoom
        if (!roomKey || seen.has(roomKey)) continue
        if (channels.length >= MAX_FOLLOWING_CHANNELS) {
          coverage = 'partial'
          notice = `关注列表超过单次读取上限（${MAX_FOLLOWING_CHANNELS} 个），已显示前 ${MAX_FOLLOWING_CHANNELS} 个直播间`
          break
        }
        seen.add(roomKey)
        const nickname = cleanText(decodeHuyaHtmlEntities(item.nick), 100) || `房间 ${roomKey}`
        const title = cleanText(decodeHuyaHtmlEntities(item.liveDesc), 200)
        const area = cleanText(decodeHuyaHtmlEntities(item.gameName), 60)
        const status: FollowingChannelStatus = item.isLive === 1 ? 'live' : item.isLive === 0 ? 'offline' : 'unknown'
        channels.push({
          id: roomKey,
          platform: 'huya',
          input: `https://www.huya.com/${roomKey}`,
          roomId: roomKey,
          nickname,
          title,
          rawAvatarUrl: cleanText(item.avatar, 2048) || null,
          status,
          startedAt: status === 'live' ? parseTimestampMs(item.startTime, now()) : null,
          popularity: item.attendeeCount >= 0 ? item.attendeeCount : null,
          ...(area ? { area } : {}),
          url: `https://www.huya.com/${roomKey}`,
        })
      }

      if (coverage === 'partial') break
      if (decoded.items.length === 0) break
      const pageSize = decoded.pageSize > 0 ? decoded.pageSize : decoded.items.length
      if (decoded.total > 0 && (pageIndex + 1) * pageSize >= decoded.total) break
      if (decoded.total === 0 && decoded.items.length < pageSize) break
      if (pageIndex + 1 === MAX_HUYA_PAGES && decoded.total > (pageIndex + 1) * pageSize) {
        coverage = 'partial'
        notice = '关注页数超过单次读取上限，已返回前 40 页'
        break
      }
    }

    await requireTrustedCredentials(parentSignal)
    return {
      platform: 'huya',
      checkedAt: now(),
      coverage,
      feedScope: 'all',
      supportsLiveStatus: true,
      channels,
      notice,
    }
  } finally {
    overall.cleanup()
  }
}

// ---------------------------------------------------------------------------
// 3. Twitch (gql.twitch.tv/gql)
// ---------------------------------------------------------------------------

const TWITCH_FOLLOWED_QUERY = `
query FollowedChannels($first: Int!, $after: Cursor) {
  currentUser {
    id
    follows(first: $first, after: $after) {
      edges {
        node {
          id
          login
          displayName
          profileImageURL(width: 150)
          broadcastSettings { title }
          stream { id title type createdAt viewersCount }
        }
      }
      pageInfo { hasNextPage endCursor }
      totalCount
    }
  }
}`.trim()

export interface TwitchFollowingDeps extends CommonReaderDeps {
  twitchAuthorization: (url: string) => Promise<string>
}

export async function readTwitchFollowing(
  deps: TwitchFollowingDeps,
  parentSignal: AbortSignal,
): Promise<RawFollowingReadResult> {
  const now = deps.now ?? Date.now
  const startRevision = deps.readRevision?.()
  const overall = combineSignals(parentSignal, OVERALL_TIMEOUT_MS)
  try {
    const seenChannels = new Set<string>()
    const seenCursors = new Set<string>()
    const channels: RawFollowedChannel[] = []
    let coverage: FollowingCoverage = 'all-pages'
    let notice: string | null = null
    let cursor: string | null = null
    let pagesRead = 0

    for (let page = 0; page < MAX_TWITCH_PAGES; page++) {
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取 Twitch 关注列表超时，已返回已读取的部分关注频道'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }
      assertAuthStable(deps, startRevision, parentSignal)
      const authorization = await deps.twitchAuthorization(TWITCH_GQL_URL)
      assertAuthStable(deps, startRevision, parentSignal)
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取 Twitch 关注列表超时，已返回已读取的部分关注频道'
          break
        }
        throw new FollowingReadError('following-unavailable')
      }
      if (!authorization) throw new FollowingReadError('following-login-required')

      const pageSignal = combineSignals(overall.signal, PAGE_TIMEOUT_MS)
      let payload: Record<string, unknown>
      try {
        const { response } = await safeFetch(TWITCH_GQL_URL, {
          enabled: true,
          hosts: ['gql.twitch.tv'],
          allowNonStandardPorts: false,
          maxRedirects: 0,
          requestTimeoutMs: PAGE_TIMEOUT_MS,
        }, {
          method: 'POST',
          signal: pageSignal.signal,
          network: deps.networkFor?.('twitch') ?? networkContext('twitch'),
          fetchImpl: deps.fetchImpl,
          resolve: deps.resolve,
          headers: {
            'Client-Id': TWITCH_WEB_CLIENT_ID,
            Authorization: authorization,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({
            operationName: 'FollowedChannels',
            query: TWITCH_FOLLOWED_QUERY,
            variables: { first: 100, after: cursor },
          }),
        })
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-login-required')
        }
        if (response.status === 429) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-rate-limited')
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-unavailable')
        }
        payload = asRecord(parseJsonSafe(await readBoundedText(response, pageSignal.signal, MAX_JSON_BYTES)))
      } catch (error) {
        if (parentSignal.aborted) throw new FollowingReadError('cancelled')
        if (error instanceof FollowingReadError && ['following-login-required', 'following-rate-limited', 'account-busy', 'account-changed'].includes(error.code)) {
          throw error
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = overall.timedOut() || pageSignal.timedOut()
            ? '后续 Twitch 关注页读取超时，已返回已读取的部分关注频道'
            : '后续 Twitch 关注页读取失败，已返回已读取的部分关注频道'
          break
        }
        if (error instanceof FollowingReadError && error.code !== 'cancelled') throw error
        throw new FollowingReadError('following-unavailable')
      } finally {
        pageSignal.cleanup()
      }

      assertAuthStable(deps, startRevision, parentSignal)
      const errors = Array.isArray(payload.errors) ? payload.errors.map(asRecord) : []
      const data = asRecord(payload.data)
      if (errors.length > 0) {
        const joined = errors.map(item => typeof item.message === 'string' ? item.message : '').join(' ')
        if (/unauth|invalid oauth|token|login required/i.test(joined)) {
          throw new FollowingReadError('following-login-required')
        }
        if (/rate.?limit|too many|429/i.test(joined)) {
          throw new FollowingReadError('following-rate-limited')
        }
        if (!data.currentUser) {
          if (pagesRead > 0) {
            coverage = 'partial'
            notice = 'Twitch 后续分页返回错误，已返回已读取的部分关注频道'
            break
          }
          throw new FollowingReadError('following-invalid-data')
        }
        coverage = 'partial'
        notice = 'Twitch 返回了部分数据，部分频道可能未完整加载'
      }

      if (data.currentUser === null) {
        throw new FollowingReadError('following-login-required')
      }
      const user = asRecord(data.currentUser)
      const follows = asRecord(user.follows)
      if (!Array.isArray(follows.edges)) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = 'Twitch 后续关注页结构异常，已返回已读取的部分关注频道'
          break
        }
        throw new FollowingReadError('following-invalid-data')
      }

      pagesRead++
      let addedOnPage = 0
      for (const rawEdge of follows.edges) {
        const node = asRecord(asRecord(rawEdge).node)
        const rawLogin = typeof node.login === 'string' ? node.login.trim().toLowerCase() : ''
        if (!/^[a-z0-9_]{3,25}$/.test(rawLogin) || seenChannels.has(rawLogin)) continue
        if (channels.length >= MAX_FOLLOWING_CHANNELS) {
          coverage = 'partial'
          notice = `关注列表超过单次读取上限（${MAX_FOLLOWING_CHANNELS} 个），已显示前 ${MAX_FOLLOWING_CHANNELS} 个频道`
          break
        }
        seenChannels.add(rawLogin)
        addedOnPage++
        const stream = node.stream === null || node.stream === undefined ? null : asRecord(node.stream)
        const streamType = typeof stream?.type === 'string' ? stream.type.toLowerCase() : ''
        const status: FollowingChannelStatus = stream === null
          ? 'offline'
          : streamType === 'live'
            ? 'live'
            : streamType === 'rerun'
              ? 'replay'
              : 'unknown'
        const nickname = cleanText(node.displayName, 100) || rawLogin
        const title = cleanText(stream?.title ?? asRecord(node.broadcastSettings).title, 200)
        channels.push({
          id: rawLogin,
          platform: 'twitch',
          input: `https://www.twitch.tv/${rawLogin}`,
          roomId: rawLogin,
          nickname,
          title,
          rawAvatarUrl: cleanText(node.profileImageURL, 2048) || null,
          status,
          startedAt: status === 'live' ? parseTimestampMs(stream?.createdAt, now()) : null,
          popularity: nonNegativeInt(stream?.viewersCount),
          url: `https://www.twitch.tv/${rawLogin}`,
        })
      }

      if (coverage === 'partial' && channels.length >= MAX_FOLLOWING_CHANNELS) break
      const pageInfo = asRecord(follows.pageInfo)
      if (pageInfo.hasNextPage !== true) break
      const nextCursor = typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.length > 0 && pageInfo.endCursor.length <= 512
        ? pageInfo.endCursor
        : null
      if (!nextCursor || seenCursors.has(nextCursor) || (follows.edges.length > 0 && addedOnPage === 0)) {
        coverage = 'partial'
        notice = 'Twitch 分页游标异常，已返回已读取的部分关注频道'
        break
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
      if (page + 1 === MAX_TWITCH_PAGES) {
        coverage = 'partial'
        notice = '关注页数超过单次读取上限，已返回前 15 页'
        break
      }
    }

    assertAuthStable(deps, startRevision, parentSignal)
    return {
      platform: 'twitch',
      checkedAt: now(),
      coverage,
      feedScope: 'all',
      supportsLiveStatus: true,
      channels,
      notice,
    }
  } finally {
    overall.cleanup()
  }
}

// ---------------------------------------------------------------------------
// 4. Douyin (live-only web follow feed)
// ---------------------------------------------------------------------------

export interface DouyinFollowingDeps extends CommonReaderDeps {
  cookieHeader: (url: string) => Promise<string>
}

export async function readDouyinFollowing(
  deps: DouyinFollowingDeps,
  parentSignal: AbortSignal,
): Promise<RawFollowingReadResult> {
  const now = deps.now ?? Date.now
  const startRevision = deps.readRevision?.()
  const overall = combineSignals(parentSignal, PAGE_TIMEOUT_MS)
  try {
    assertAuthStable(deps, startRevision, overall.signal)
    const cookie = await deps.cookieHeader(DOUYIN_FOLLOW_LIVE_URL)
    assertAuthStable(deps, startRevision, overall.signal)
    const pairs = parseCookiePairs(cookie)
    if (!pairs.has('sessionid') && !pairs.has('sessionid_ss')) {
      throw new FollowingReadError('following-login-required')
    }

    let payload: Record<string, unknown>
    try {
      const { response } = await safeFetch(DOUYIN_FOLLOW_LIVE_URL, {
        enabled: true,
        hosts: ['live.douyin.com'],
        allowNonStandardPorts: false,
        maxRedirects: 0,
        requestTimeoutMs: PAGE_TIMEOUT_MS,
      }, {
        method: 'GET',
        signal: overall.signal,
        network: deps.networkFor?.('douyin') ?? networkContext('douyin'),
        fetchImpl: deps.fetchImpl,
        resolve: deps.resolve,
        headers: {
          Accept: 'application/json',
          Referer: 'https://live.douyin.com/',
          'User-Agent': USER_AGENT,
          Cookie: cookie,
        },
      })
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined)
        throw new FollowingReadError('following-login-required')
      }
      if (response.status === 429) {
        await response.body?.cancel().catch(() => undefined)
        throw new FollowingReadError('following-rate-limited')
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new FollowingReadError('following-unavailable')
      }
      payload = asRecord(parseJsonSafe(await readBoundedText(response, overall.signal, MAX_JSON_BYTES)))
    } catch (error) {
      if (parentSignal.aborted) throw new FollowingReadError('cancelled')
      if (error instanceof FollowingReadError && error.code !== 'cancelled') throw error
      throw new FollowingReadError('following-unavailable')
    }

    assertAuthStable(deps, startRevision, parentSignal)
    if (payload.status_code === 20003) {
      throw new FollowingReadError('following-login-required')
    }
    if (payload.status_code !== 0) {
      throw new FollowingReadError('following-unavailable')
    }

    const outerData = asRecord(payload.data)
    const list = Array.isArray(outerData.data)
      ? outerData.data
      : Array.isArray(payload.data)
        ? payload.data
        : null
    if (!list) throw new FollowingReadError('following-invalid-data')

    const seen = new Set<string>()
    const channels: RawFollowedChannel[] = []
    let coverage: FollowingCoverage = 'all-pages'
    let notice = '抖音网页接口仅返回当前正在直播的关注主播'

    for (const rawItem of list) {
      const item = asRecord(rawItem)
      const room = asRecord(item.room)
      const owner = asRecord(room.owner)
      const rawWebRid = typeof item.web_rid === 'string' && item.web_rid.trim()
        ? item.web_rid.trim()
        : typeof owner.web_rid === 'string' && owner.web_rid.trim()
          ? owner.web_rid.trim()
          : typeof room.web_rid === 'string' && room.web_rid.trim()
            ? room.web_rid.trim()
            : ''
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(rawWebRid) || seen.has(rawWebRid)) continue
      if (channels.length >= MAX_FOLLOWING_CHANNELS) {
        coverage = 'partial'
        notice = `抖音网页接口仅返回当前正在直播的关注主播（已截断至前 ${MAX_FOLLOWING_CHANNELS} 个）`
        break
      }
      seen.add(rawWebRid)
      const avatarThumb = asRecord(owner.avatar_thumb)
      const avatarList = Array.isArray(avatarThumb.url_list) ? avatarThumb.url_list : []
      const avatarUrl = typeof avatarList[0] === 'string' ? cleanText(avatarList[0], 2048) : ''
      const nickname = cleanText(owner.nickname, 100) || `房间 ${rawWebRid}`
      const title = cleanText(room.title, 200)
      const status: FollowingChannelStatus = room.status === 2 || room.status === '2'
        ? 'live'
        : room.status === 4 || room.status === '4'
          ? 'offline'
          : 'live'
      channels.push({
        id: rawWebRid,
        platform: 'douyin',
        input: `https://live.douyin.com/${rawWebRid}`,
        roomId: rawWebRid,
        nickname,
        title,
        rawAvatarUrl: avatarUrl || null,
        status,
        startedAt: null,
        popularity: nonNegativeInt(asRecord(room.room_view_stats).display_value ?? room.user_count),
        url: `https://live.douyin.com/${rawWebRid}`,
      })
    }

    return {
      platform: 'douyin',
      checkedAt: now(),
      coverage,
      feedScope: 'live-only',
      supportsLiveStatus: true,
      channels,
      notice,
    }
  } finally {
    overall.cleanup()
  }
}

// ---------------------------------------------------------------------------
// 5. YouTube (serialized in-memory read-only cookies + FEchannels InnerTube)
// ---------------------------------------------------------------------------

const YOUTUBE_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/
const YOUTUBE_DELEGATED_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function parseEmbeddedJsonObject(source: string, start: number): unknown {
  let index = start
  while (index < source.length && /\s/.test(source[index]!)) index++
  if (source[index] !== '{') return undefined
  let depth = 0
  let quote: string | null = null
  let escaped = false
  const limit = Math.min(source.length, index + MAX_YOUTUBE_HTML_BYTES)
  for (let i = index; i < limit; i++) {
    const ch = source[i]!
    if (quote) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(source.slice(index, i + 1)) } catch { return undefined }
      }
    }
  }
  return undefined
}

function extractYoutubeConfig(html: string): Record<string, unknown> {
  const config: Record<string, unknown> = {}
  const marker = /ytcfg\.set\s*\(/g
  let count = 0
  for (const match of html.matchAll(marker)) {
    if (++count > 32) break
    const obj = parseEmbeddedJsonObject(html, match.index + match[0].length)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      Object.assign(config, obj as Record<string, unknown>)
    }
  }
  return config
}

function extractYoutubeInitialData(html: string): Record<string, unknown> | null {
  const marker = /(?:var\s+ytInitialData|window\["ytInitialData"\]|window\.ytInitialData)\s*=\s*/g
  let count = 0
  for (const match of html.matchAll(marker)) {
    if (++count > 8) break
    const obj = parseEmbeddedJsonObject(html, match.index + match[0].length)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return obj as Record<string, unknown>
    }
  }
  return null
}

function youtubeText(value: unknown, max = 160): string {
  if (typeof value === 'string') return cleanText(value, max)
  const rec = asRecord(value)
  if (typeof rec.simpleText === 'string') return cleanText(rec.simpleText, max)
  if (typeof rec.content === 'string') return cleanText(rec.content, max)
  if (Array.isArray(rec.runs)) {
    return cleanText(rec.runs.map(part => {
      const text = asRecord(part).text
      return typeof text === 'string' ? text : ''
    }).join(''), max)
  }
  return ''
}

function applyInMemorySetCookies(cookies: BrowserCookie[], setCookieHeaders: readonly string[], requestUrl: URL, nowSec: number): void {
  const host = requestUrl.hostname.toLowerCase()
  for (const raw of setCookieHeaders) {
    if (typeof raw !== 'string' || raw.length > 8192) continue
    const segments = raw.split(';').map(part => part.trim()).filter(Boolean)
    if (segments.length === 0) continue
    const eq = segments[0]!.indexOf('=')
    if (eq <= 0) continue
    const name = segments[0]!.slice(0, eq).trim()
    const value = segments[0]!.slice(eq + 1).trim()
    if (!name || /[\x00-\x20\x7f;]/.test(name) || /[\x00-\x1f\x7f;]/.test(value)) continue
    let domain = host
    let hostOnly = true
    let path = '/'
    let secure = requestUrl.protocol === 'https:'
    let httpOnly = false
    let expirationDate: number | undefined
    let expired = false

    for (let i = 1; i < segments.length; i++) {
      const attr = segments[i]!
      const sep = attr.indexOf('=')
      const k = (sep === -1 ? attr : attr.slice(0, sep)).trim().toLowerCase()
      const v = sep === -1 ? '' : attr.slice(sep + 1).trim()
      if (k === 'domain' && v) {
        const cleanDomain = v.replace(/^\./, '').toLowerCase()
        if (cleanDomain === 'youtube.com' || cleanDomain === 'google.com' || host === cleanDomain || host.endsWith(`.${cleanDomain}`)) {
          domain = `.${cleanDomain}`
          hostOnly = false
        }
      } else if (k === 'path' && v.startsWith('/')) {
        path = v
      } else if (k === 'secure') {
        secure = true
      } else if (k === 'httponly') {
        httpOnly = true
      } else if (k === 'max-age' && /^-?\d+$/.test(v)) {
        const delta = Number(v)
        if (delta <= 0) expired = true
        else expirationDate = nowSec + delta
      } else if (k === 'expires' && v && expirationDate === undefined && !expired) {
        const parsed = Date.parse(v)
        if (Number.isFinite(parsed)) {
          const sec = Math.floor(parsed / 1000)
          if (sec <= nowSec) expired = true
          else expirationDate = sec
        }
      }
    }

    const matchKey = (cookie: BrowserCookie) =>
      cookie.name === name
      && cookie.domain.replace(/^\./, '').toLowerCase() === domain.replace(/^\./, '').toLowerCase()
      && (cookie.path || '/') === path

    if (expired || !value) {
      for (let i = cookies.length - 1; i >= 0; i--) {
        if (matchKey(cookies[i]!)) cookies.splice(i, 1)
      }
      continue
    }
    const existingIndex = cookies.findIndex(matchKey)
    const next: BrowserCookie = {
      name,
      value,
      domain,
      hostOnly,
      path,
      secure,
      httpOnly,
      ...(expirationDate !== undefined ? { expirationDate } : { session: true }),
    }
    if (existingIndex !== -1) cookies[existingIndex] = next
    else cookies.push(next)
  }
}

function buildYoutubeSapisidAuthHeader(cookies: readonly BrowserCookie[], targetUrl: URL, nowMs: number): string | null {
  const nowSec = Math.floor(nowMs / 1000)
  const scoped = new Map(selectCookiesForUrl(cookies, targetUrl, nowSec).map(cookie => [cookie.name, cookie.value]))
  const parts: string[] = []
  const origin = targetUrl.origin
  const sapisid = scoped.get('SAPISID')
  const p1 = scoped.get('__Secure-1PAPISID')
  const p3 = scoped.get('__Secure-3PAPISID')
  const digest = (sid: string) => createHash('sha1').update(`${nowSec} ${sid} ${origin}`).digest('hex')
  if (sapisid) parts.push(`SAPISIDHASH ${nowSec}_${digest(sapisid)}`)
  if (p1) parts.push(`SAPISID1PHASH ${nowSec}_${digest(p1)}`)
  if (p3) parts.push(`SAPISID3PHASH ${nowSec}_${digest(p3)}`)
  if (parts.length === 0) return null
  if (!sapisid && (p3 || p1)) {
    // Include plain SAPISIDHASH fallback from 3PAPISID/1PAPISID as YouTube web clients expect.
    const fallback = p3 ?? p1!
    parts.unshift(`SAPISIDHASH ${nowSec}_${digest(fallback)}`)
  }
  return parts.join(' ')
}

function extractChannelsFromContainer(root: unknown): { items: RawFollowedChannel[]; continuation: string | null } {
  const items: RawFollowedChannel[] = []
  let continuation: string | null = null
  const stack: unknown[] = [root]
  let budget = 25_000

  while (stack.length > 0 && --budget > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push(value[i])
      continue
    }
    const rec = value as Record<string, unknown>
    const channelNode = asRecord(rec.channelRenderer ?? rec.channelListItemRenderer)
    if (Object.keys(channelNode).length > 0) {
      const browseEndpoint = asRecord(asRecord(channelNode.navigationEndpoint).browseEndpoint)
      const rawId = typeof channelNode.channelId === 'string'
        ? channelNode.channelId.trim()
        : typeof browseEndpoint.browseId === 'string'
          ? browseEndpoint.browseId.trim()
          : ''
      if (YOUTUBE_CHANNEL_ID_RE.test(rawId)) {
        const canonicalBase = typeof browseEndpoint.canonicalBaseUrl === 'string' ? browseEndpoint.canonicalBaseUrl.trim() : ''
        const handle = /^\/@[^/?#\s]{1,100}$/.test(canonicalBase) ? canonicalBase.slice(1) : ''
        const title = youtubeText(channelNode.title, 100) || handle || rawId
        const description = youtubeText(channelNode.descriptionSnippet, 200)
        const thumbs = asRecord(channelNode.thumbnail).thumbnails
        const rawThumb = Array.isArray(thumbs) && thumbs.length > 0 ? cleanText(asRecord(thumbs[thumbs.length - 1]).url, 2048) : ''
        const avatarUrl = rawThumb.startsWith('//') ? `https:${rawThumb}` : rawThumb
        items.push({
          id: rawId,
          platform: 'youtube',
          input: `https://www.youtube.com/channel/${rawId}/live`,
          roomId: handle || rawId,
          nickname: title,
          title: description,
          rawAvatarUrl: avatarUrl || null,
          status: 'unknown',
          startedAt: null,
          popularity: null,
          url: `https://www.youtube.com/channel/${rawId}/live`,
        })
      }
      continue
    }
    if (rec.continuationItemRenderer && typeof rec.continuationItemRenderer === 'object') {
      const token = asRecord(asRecord(asRecord(rec.continuationItemRenderer).continuationEndpoint).continuationCommand).token
      if (typeof token === 'string' && token.length > 0 && token.length <= 2048 && !continuation) {
        continuation = token
      }
      continue
    }
    for (const child of Object.values(rec).reverse()) {
      if (child && typeof child === 'object') stack.push(child)
    }
  }
  return { items, continuation }
}

function locateYoutubeSubscriptionsContainer(initialData: Record<string, unknown>): unknown | null {
  const contents = asRecord(initialData.contents)
  const browser = asRecord(contents.twoColumnBrowseResultsRenderer ?? contents.singleColumnBrowseResultsRenderer)
  const tabs = Array.isArray(browser.tabs) ? browser.tabs : []
  for (const rawTab of tabs) {
    const tab = asRecord(asRecord(rawTab).tabRenderer)
    if (tab.selected === true || tab.tabIdentifier === 'FEchannels') {
      return tab.content ?? null
    }
  }
  return tabs.length === 1 ? (asRecord(asRecord(tabs[0]).tabRenderer).content ?? null) : null
}

function locateYoutubeContinuationItems(browseData: Record<string, unknown>): unknown[] | null {
  const actions = Array.isArray(browseData.onResponseReceivedActions)
    ? browseData.onResponseReceivedActions
    : Array.isArray(browseData.onResponseReceivedEndpoints)
      ? browseData.onResponseReceivedEndpoints
      : []
  const collected: unknown[] = []
  for (const rawAction of actions) {
    const action = asRecord(rawAction)
    const append = asRecord(action.appendContinuationItemsAction)
    if (Array.isArray(append.continuationItems)) {
      collected.push(...append.continuationItems)
    }
  }
  return collected.length > 0 ? collected : null
}

export interface YoutubeFollowingDeps extends CommonReaderDeps {
  withReadOnlyCookies: <T>(
    callback: (
      cookies: BrowserCookie[],
      controls: { hasPendingWaiters(): boolean; signal: AbortSignal },
    ) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>
}

export async function readYoutubeFollowing(
  deps: YoutubeFollowingDeps,
  parentSignal: AbortSignal,
): Promise<RawFollowingReadResult> {
  const now = deps.now ?? Date.now
  const startRevision = deps.readRevision?.()
  const overall = combineSignals(parentSignal, YOUTUBE_OVERALL_TIMEOUT_MS)

  try {
    return await deps.withReadOnlyCookies(async (cookies, controls) => {
      const userCancelSignal = AbortSignal.any([parentSignal, controls.signal])
      const activeSignal = AbortSignal.any([overall.signal, controls.signal])
      assertAuthStable(deps, startRevision, userCancelSignal)
      if (overall.timedOut()) throw new FollowingReadError('following-unavailable')
      if (!hasAuthenticationCookies(cookies, 'youtube', now() / 1000)) {
        throw new FollowingReadError('following-login-required')
      }

      const channelsUrl = new URL(YOUTUBE_CHANNELS_URL)
      const firstHeader = scopedCookieHeader(cookies, channelsUrl, now() / 1000)
      if (!firstHeader) throw new FollowingReadError('following-login-required')

      const page1Signal = combineSignals(activeSignal, PAGE_TIMEOUT_MS)
      let html: string
      try {
        const { response } = await safeFetch(channelsUrl.href, {
          enabled: true,
          hosts: ['www.youtube.com'],
          allowNonStandardPorts: false,
          maxRedirects: 0,
          requestTimeoutMs: PAGE_TIMEOUT_MS,
        }, {
          method: 'GET',
          signal: page1Signal.signal,
          network: deps.networkFor?.('youtube') ?? networkContext('youtube'),
          fetchImpl: deps.fetchImpl,
          resolve: deps.resolve,
          headers: {
            Accept: 'text/html',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'User-Agent': USER_AGENT,
            Cookie: firstHeader,
          },
        })
        const setCookies = response.headers.getSetCookie?.() ?? []
        if (setCookies.length > 0) applyInMemorySetCookies(cookies, setCookies, channelsUrl, Math.floor(now() / 1000))
        if (response.status === 401 || response.status === 302 || response.status === 303) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-login-required')
        }
        if (response.status === 429) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-rate-limited')
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw new FollowingReadError('following-unavailable')
        }
        html = await readBoundedText(response, page1Signal.signal, MAX_YOUTUBE_HTML_BYTES)
      } catch (error) {
        if (userCancelSignal.aborted) throw new FollowingReadError('cancelled')
        if (error instanceof FollowingReadError && error.code !== 'cancelled') throw error
        throw new FollowingReadError('following-unavailable')
      } finally {
        page1Signal.cleanup()
      }

      assertAuthStable(deps, startRevision, userCancelSignal)
      const ytcfg = extractYoutubeConfig(html)
      if (ytcfg.LOGGED_IN === false || !hasAuthenticationCookies(cookies, 'youtube', now() / 1000)) {
        throw new FollowingReadError('following-login-required')
      }
      if (ytcfg.LOGGED_IN !== true) {
        throw new FollowingReadError('following-invalid-data')
      }

      const initialData = extractYoutubeInitialData(html)
      if (!initialData) throw new FollowingReadError('following-invalid-data')
      const container = locateYoutubeSubscriptionsContainer(initialData)
      if (!container) throw new FollowingReadError('following-invalid-data')

      const seen = new Set<string>()
      const channels: RawFollowedChannel[] = []
      let coverage: FollowingCoverage = 'all-pages'
      let notice: string | null = 'YouTube 订阅列表导入频道地址，收藏后将自动检测开播状态'

      const appendChannels = (incoming: RawFollowedChannel[]): boolean => {
        for (const item of incoming) {
          if (seen.has(item.id)) continue
          if (channels.length >= MAX_FOLLOWING_CHANNELS) {
            coverage = 'partial'
            notice = `YouTube 订阅频道超过单次读取上限（${MAX_FOLLOWING_CHANNELS} 个），已显示前 ${MAX_FOLLOWING_CHANNELS} 个频道`
            return false
          }
          seen.add(item.id)
          channels.push(item)
        }
        return true
      }

      const firstPage = extractChannelsFromContainer(container)
      appendChannels(firstPage.items)

      let continuation = firstPage.continuation
      const seenTokens = new Set<string>()
      const innertubeContext = asRecord(ytcfg.INNERTUBE_CONTEXT)
      const clientVersion = typeof asRecord(innertubeContext.client).clientVersion === 'string'
        ? String(asRecord(innertubeContext.client).clientVersion)
        : ''
      const clientName = String(ytcfg.INNERTUBE_CONTEXT_CLIENT_NAME ?? 1)
      const visitorData = typeof asRecord(innertubeContext.client).visitorData === 'string'
        ? String(asRecord(innertubeContext.client).visitorData)
        : ''
      const sessionIndex = String(Number(ytcfg.SESSION_INDEX) || 0)
      const rawDelegated = typeof ytcfg.DELEGATED_SESSION_ID === 'string' ? ytcfg.DELEGATED_SESSION_ID.trim() : ''
      const pageId = YOUTUBE_DELEGATED_ID_RE.test(rawDelegated) ? rawDelegated : ''

      for (let page = 2; page <= MAX_YOUTUBE_PAGES && continuation && coverage === 'all-pages'; page++) {
        if (overall.timedOut()) {
          coverage = 'partial'
          notice = '读取 YouTube 订阅列表超时，已返回已读取的部分订阅频道'
          break
        }
        if (controls.hasPendingWaiters()) {
          coverage = 'partial'
          notice = '检测到视频解析正在使用 YouTube 会话，已返回已读取的部分订阅频道'
          break
        }
        if (seenTokens.has(continuation)) {
          coverage = 'partial'
          notice = 'YouTube 分页令牌重复，已返回已读取的部分订阅频道'
          break
        }
        seenTokens.add(continuation)
        assertAuthStable(deps, startRevision, userCancelSignal)
        if (!clientVersion) {
          coverage = 'partial'
          notice = '缺少续页客户端上下文，已返回首页订阅频道'
          break
        }
        if (!hasAuthenticationCookies(cookies, 'youtube', now() / 1000)) {
          throw new FollowingReadError('following-login-required')
        }

        const browseUrl = new URL(YOUTUBE_BROWSE_URL)
        const authHeader = buildYoutubeSapisidAuthHeader(cookies, browseUrl, now())
        const cookieHeader = scopedCookieHeader(cookies, browseUrl, now() / 1000)
        if (!authHeader || !cookieHeader) {
          throw new FollowingReadError('following-login-required')
        }

        const pageSignal = combineSignals(activeSignal, PAGE_TIMEOUT_MS)
        let browseJson: Record<string, unknown>
        try {
          const { response } = await safeFetch(browseUrl.href, {
            enabled: true,
            hosts: ['www.youtube.com'],
            allowNonStandardPorts: false,
            maxRedirects: 0,
            requestTimeoutMs: PAGE_TIMEOUT_MS,
          }, {
            method: 'POST',
            signal: pageSignal.signal,
            network: deps.networkFor?.('youtube') ?? networkContext('youtube'),
            fetchImpl: deps.fetchImpl,
            resolve: deps.resolve,
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              Origin: browseUrl.origin,
              'X-Origin': browseUrl.origin,
              Referer: YOUTUBE_CHANNELS_URL,
              Authorization: authHeader,
              'X-Goog-AuthUser': sessionIndex,
              ...(pageId ? { 'X-Goog-PageId': pageId } : {}),
              'X-Youtube-Client-Name': clientName,
              'X-Youtube-Client-Version': clientVersion,
              ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
              'User-Agent': USER_AGENT,
              Cookie: cookieHeader,
            },
            body: JSON.stringify({
              context: innertubeContext,
              continuation,
            }),
          })
          const setCookies = response.headers.getSetCookie?.() ?? []
          if (setCookies.length > 0) applyInMemorySetCookies(cookies, setCookies, browseUrl, Math.floor(now() / 1000))
          if (!hasAuthenticationCookies(cookies, 'youtube', now() / 1000)) {
            await response.body?.cancel().catch(() => undefined)
            throw new FollowingReadError('following-login-required')
          }
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel().catch(() => undefined)
            throw new FollowingReadError('following-login-required')
          }
          if (response.status === 429) {
            await response.body?.cancel().catch(() => undefined)
            throw new FollowingReadError('following-rate-limited')
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined)
            coverage = 'partial'
            notice = '后续 YouTube 订阅页读取失败，已返回已读取的部分订阅频道'
            break
          }
          browseJson = asRecord(parseJsonSafe(await readBoundedText(response, pageSignal.signal, MAX_JSON_BYTES)))
        } catch (error) {
          if (userCancelSignal.aborted) throw new FollowingReadError('cancelled')
          if (error instanceof FollowingReadError && (error.code === 'following-login-required' || error.code === 'account-busy' || error.code === 'account-changed')) {
            throw error
          }
          coverage = 'partial'
          notice = overall.timedOut() || pageSignal.timedOut()
            ? '后续 YouTube 订阅页读取超时，已返回已读取的部分订阅频道'
            : '后续 YouTube 订阅页读取失败，已返回已读取的部分订阅频道'
          break
        } finally {
          pageSignal.cleanup()
        }

        assertAuthStable(deps, startRevision, userCancelSignal)
        const continuationItems = locateYoutubeContinuationItems(browseJson)
        if (!continuationItems) {
          coverage = 'partial'
          notice = '后续 YouTube 订阅页结构异常，已返回已读取的部分订阅频道'
          break
        }
        const parsedPage = extractChannelsFromContainer(continuationItems)
        if (!appendChannels(parsedPage.items)) break
        continuation = parsedPage.continuation
        if (page === MAX_YOUTUBE_PAGES && continuation) {
          coverage = 'partial'
          notice = 'YouTube 订阅页数超过单次读取上限，已返回前 15 页'
          break
        }
      }

      assertAuthStable(deps, startRevision, userCancelSignal)
      return {
        platform: 'youtube',
        checkedAt: now(),
        coverage,
        feedScope: 'all',
        supportsLiveStatus: false,
        channels,
        notice,
      }
    }, overall.signal)
  } catch (error) {
    if (parentSignal.aborted) throw new FollowingReadError('cancelled')
    if (error instanceof FollowingReadError && error.code !== 'cancelled') throw error
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'login-cancelled') throw new FollowingReadError('cancelled')
    throw new FollowingReadError('following-unavailable')
  } finally {
    overall.cleanup()
  }
}
