/**
 * Huya followed-channels provider (`fy1.platform-huya`).
 * Full parity with Fy1Sync's `readHuyaFollowing` + `server/following/huyaWup.ts`:
 * - Binary TarsV3 WUP POST to `https://cdnws.api.huya.com/` (`networkPurpose: 'api'`, `responseType: 'bytes'`)
 * - Strict `scopeTrusted` (`following-scope-untrusted`), expiry, and credentialRevision pinning across every page
 * - Clean error codes propagated over worker IPC to `FollowingService`.
 */

import type {
  PluginAuthContext,
  PluginFollowedChannelStatus,
  PluginFollowingCoverage,
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformAuthStatus,
  PluginPlatformFollowingChannel,
  PluginPlatformFollowingReadResult,
  PluginPlatformFollowingSourceStatus,
} from '../../../../packages/plugin-sdk'
import {
  cleanText,
  decodeHuyaHtmlEntities,
  HUYA_ORIGIN,
  HUYA_PLATFORM_ID,
  HUYA_REFERER,
  HUYA_SEARCH_USER_AGENT,
  parseTimestampMs,
  sanitizeHuyaImageUrl,
} from './constants'
import { buildHuyaWsCookieHeader, type HuyaSendCredentialSnapshot } from './danmakuSender'
import { MAX_HUYA_COOKIE_BYTES } from './danmakuSendProtocol'
import {
  decodeHuyaSubscribeListResponse,
  encodeHuyaSubscribeListRequest,
  HUYA_WUP_HTTP_URL,
  MAX_HUYA_SUBSCRIBE_PACKET,
  postHuyaWupBytes,
} from './wup'

const PAGE_TIMEOUT_MS = 15_000
const OVERALL_TIMEOUT_MS = 25_000
export const MAX_FOLLOWING_CHANNELS = 1000
export const MAX_HUYA_PAGES = 40

export type HuyaFollowingErrorCode =
  | 'following-login-required'
  | 'following-scope-untrusted'
  | 'following-unavailable'
  | 'following-invalid-data'
  | 'following-rate-limited'
  | 'account-busy'
  | 'account-changed'
  | 'cancelled'

const ERROR_MESSAGES: Record<HuyaFollowingErrorCode, string> = {
  'following-login-required': '请先登录该平台账号后再读取关注列表',
  'following-scope-untrusted': '当前虎牙账号缺少 Cookie 作用域信息，请使用应用内登录，或通过浏览器数据库及包含完整作用域的 Cookie 文件重新导入',
  'following-unavailable': '暂时无法读取该平台的关注列表，请稍后重试',
  'following-invalid-data': '平台返回的关注列表格式异常或暂不可用',
  'following-rate-limited': '平台请求过于频繁，请稍后再试',
  'account-busy': '账号正在登录或退出，请稍后重试',
  'account-changed': '当前账号已变更，请重新确认',
  cancelled: '操作已取消',
}

export class HuyaFollowingError extends Error {
  constructor(readonly code: HuyaFollowingErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'HuyaFollowingError'
  }
}

export interface HuyaFollowingDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getStatus' | 'getPlatformCredentials'>
  readonly now?: () => number
  readonly overallTimeoutMs?: number
  readonly pageTimeoutMs?: number
  readonly maxPages?: number
  readonly maxChannels?: number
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

function combineSignals(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  timedOut: () => boolean
  cleanup: () => void
} {
  const timerController = new AbortController()
  const timer = setTimeout(() => timerController.abort(new Error('timeout')), timeoutMs)
  timer.unref?.()
  const signal = parent ? AbortSignal.any([parent, timerController.signal]) : timerController.signal
  return {
    signal,
    timedOut: () => timerController.signal.aborted && !parent?.aborted,
    cleanup: () => clearTimeout(timer),
  }
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HuyaFollowingError('cancelled')
}

async function checkAuthStatus(
  auth: HuyaFollowingDeps['auth'],
  expectedRevision: string | undefined,
  signal: AbortSignal | undefined,
): Promise<PluginPlatformAuthStatus | null> {
  assertNotAborted(signal)
  if (!auth?.getStatus) return null
  const status = await auth.getStatus(HUYA_PLATFORM_ID)
  assertNotAborted(signal)
  if (status.busy) throw new HuyaFollowingError('account-busy')
  if (expectedRevision !== undefined && status.revision !== expectedRevision) {
    throw new HuyaFollowingError('account-changed')
  }
  return status
}

export async function getHuyaFollowingStatus(
  deps: Pick<HuyaFollowingDeps, 'auth'>,
  signal?: AbortSignal,
): Promise<PluginPlatformFollowingSourceStatus> {
  assertNotAborted(signal)
  const st = await deps.auth?.getStatus(HUYA_PLATFORM_ID).catch(() => null)
  const loggedIn = Boolean(st?.loggedIn)
  const scopeUntrusted = Boolean(
    st?.scopeUntrusted
    || (loggedIn && st?.missingCredentialFields?.includes('cookie_scope') === true),
  )
  return {
    platform: HUYA_PLATFORM_ID,
    loggedIn,
    busy: Boolean(st?.busy),
    feedScope: 'all',
    supportsLiveStatus: true,
    ...(scopeUntrusted ? { scopeUntrusted: true } : {}),
    ...(st?.nickname ? { accountLabel: st.nickname } : {}),
  }
}

export async function readHuyaFollowing(
  deps: HuyaFollowingDeps,
  parentSignal?: AbortSignal,
): Promise<PluginPlatformFollowingReadResult> {
  const now = deps.now ?? Date.now
  const maxPages = deps.maxPages ?? MAX_HUYA_PAGES
  const maxChannels = deps.maxChannels ?? MAX_FOLLOWING_CHANNELS
  const overallTimeoutMs = deps.overallTimeoutMs ?? OVERALL_TIMEOUT_MS
  const pageTimeoutMs = deps.pageTimeoutMs ?? PAGE_TIMEOUT_MS
  const overall = combineSignals(parentSignal, overallTimeoutMs)

  let startRevision: string | undefined
  let pinnedCredRevision: number | null = null
  let pinnedUid: string | null = null

  const requireTrustedCredentials = async (signal: AbortSignal | undefined): Promise<{ uid: bigint; wsCookie: string; guid: string }> => {
    const authStatus = await checkAuthStatus(deps.auth, startRevision, signal)
    if (startRevision === undefined && authStatus?.revision !== undefined) {
      startRevision = authStatus.revision
    }
    const snapshot = deps.auth?.getPlatformCredentials
      ? await deps.auth.getPlatformCredentials<HuyaSendCredentialSnapshot>(HUYA_PLATFORM_ID)
      : null
    await checkAuthStatus(deps.auth, startRevision, signal)
    if (!snapshot || !snapshot.hasCheckAuth) throw new HuyaFollowingError('following-login-required')
    if (!snapshot.scopeTrusted) throw new HuyaFollowingError('following-scope-untrusted')
    if (!snapshot.hasSendAuth || !snapshot.cookieUid || !snapshot.sendHeader) {
      throw new HuyaFollowingError('following-login-required')
    }
    if (snapshot.expiresAtMs !== null && snapshot.expiresAtMs <= now()) {
      throw new HuyaFollowingError('following-login-required')
    }
    if (pinnedCredRevision === null) {
      pinnedCredRevision = snapshot.credentialRevision
      pinnedUid = snapshot.cookieUid
    } else if (snapshot.credentialRevision !== pinnedCredRevision || snapshot.cookieUid !== pinnedUid) {
      throw new HuyaFollowingError('account-changed')
    }
    let wsCookie: string
    try {
      wsCookie = buildHuyaWsCookieHeader(snapshot.sendHeader)
    } catch {
      throw new HuyaFollowingError('following-login-required')
    }
    const pairs = parseCookiePairs(wsCookie)
    const filteredUid = pairs.get('udb_uid')
    const filteredToken = pairs.get('udb_biztoken')
    if (
      !wsCookie
      || Buffer.byteLength(wsCookie, 'utf8') > MAX_HUYA_COOKIE_BYTES
      || filteredUid !== snapshot.cookieUid
      || !filteredToken
    ) {
      throw new HuyaFollowingError('following-login-required')
    }
    const rawGuid = pairs.get('guid') ?? ''
    const guid = rawGuid.length <= 128 && !/[\x00-\x1f\x7f]/.test(rawGuid) ? rawGuid : ''
    return { uid: BigInt(snapshot.cookieUid), wsCookie, guid }
  }

  try {
    const seen = new Set<string>()
    const channels: PluginPlatformFollowingChannel[] = []
    let coverage: PluginFollowingCoverage = 'all-pages'
    let notice: string | null = null
    let pagesRead = 0
    let requestSeq = 1

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取虎牙关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw new HuyaFollowingError('following-unavailable')
      }
      const creds = await requireTrustedCredentials(parentSignal)
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取虎牙关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw new HuyaFollowingError('following-unavailable')
      }

      const requestId = requestSeq++
      const body = encodeHuyaSubscribeListRequest({
        uid: creds.uid,
        cookie: creds.wsCookie,
        guid: creds.guid,
        pageIndex,
        requestId,
      })

      const pageSignal = combineSignals(overall.signal, pageTimeoutMs)
      let decoded: ReturnType<typeof decodeHuyaSubscribeListResponse>
      try {
        const res = await postHuyaWupBytes(
          deps.net,
          HUYA_WUP_HTTP_URL,
          body,
          {
            networkPurpose: 'api',
            timeoutMs: pageTimeoutMs,
            maxBytes: MAX_HUYA_SUBSCRIBE_PACKET,
            headers: {
              Origin: HUYA_ORIGIN,
              Referer: HUYA_REFERER,
              'User-Agent': HUYA_SEARCH_USER_AGENT,
            },
          },
          pageSignal.signal,
        )
        if (res.status === 401 || res.status === 403) {
          throw new HuyaFollowingError('following-login-required')
        }
        if (res.status === 429) {
          throw new HuyaFollowingError('following-rate-limited')
        }
        if (!res.ok) {
          throw new HuyaFollowingError('following-unavailable')
        }
        try {
          decoded = decodeHuyaSubscribeListResponse(res.bytes, requestId)
        } catch {
          throw new HuyaFollowingError('following-invalid-data')
        }
      } catch (error) {
        if (parentSignal?.aborted) throw new HuyaFollowingError('cancelled')
        if (error instanceof HuyaFollowingError && [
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
        if (error instanceof HuyaFollowingError && error.code !== 'cancelled') throw error
        throw new HuyaFollowingError('following-unavailable')
      } finally {
        pageSignal.cleanup()
      }

      await requireTrustedCredentials(parentSignal)

      if (decoded.returnCode < 0) {
        if ([-905, -401, -1001, -1002, -1401].includes(decoded.returnCode)) {
          throw new HuyaFollowingError('following-login-required')
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '后续虎牙关注页返回异常，已返回已读取的部分关注主播'
          break
        }
        throw new HuyaFollowingError('following-unavailable')
      }

      pagesRead++
      for (const item of decoded.items) {
        const numericRoom = item.roomId > 0 ? String(item.roomId) : null
        const aliasRoom = !numericRoom && /^[A-Za-z0-9_-]{1,64}$/.test(item.privateHost) ? item.privateHost : null
        const roomKey = numericRoom ?? aliasRoom
        if (!roomKey || seen.has(roomKey)) continue
        if (channels.length >= maxChannels) {
          coverage = 'partial'
          notice = `关注列表超过单次读取上限（${maxChannels} 个），已显示前 ${maxChannels} 个直播间`
          break
        }
        seen.add(roomKey)
        const nickname = cleanText(decodeHuyaHtmlEntities(item.nick), 100) || `房间 ${roomKey}`
        const title = cleanText(decodeHuyaHtmlEntities(item.liveDesc), 200)
        const area = cleanText(decodeHuyaHtmlEntities(item.gameName), 60)
        const status: PluginFollowedChannelStatus = item.isLive === 1 ? 'live' : item.isLive === 0 ? 'offline' : 'unknown'
        channels.push({
          id: roomKey,
          platform: HUYA_PLATFORM_ID,
          input: `https://www.huya.com/${roomKey}`,
          roomId: roomKey,
          nickname,
          title,
          rawAvatarUrl: sanitizeHuyaImageUrl(item.avatar),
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
      if (pageIndex + 1 === maxPages && decoded.total > (pageIndex + 1) * pageSize) {
        coverage = 'partial'
        notice = `关注页数超过单次读取上限，已返回前 ${maxPages} 页`
        break
      }
    }

    await requireTrustedCredentials(parentSignal)
    return {
      platform: HUYA_PLATFORM_ID,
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
