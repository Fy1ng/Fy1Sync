/**
 * Douyin live-only following list provider for the standalone Douyin plugin.
 * Full behavioral parity with Fy1Sync's `readDouyinFollowing` in `server/following/readers.ts`.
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
  asRecord,
  cleanText,
  DOUYIN_FOLLOW_LIVE_URL,
  DOUYIN_FOLLOWING_USER_AGENT,
  DOUYIN_PLATFORM_ID,
  DOUYIN_REFERER,
  nonNegativeInt,
  sanitizeDouyinImageUrl,
} from './constants'

const PAGE_TIMEOUT_MS = 15_000
const MAX_JSON_BYTES = 2 * 1024 * 1024
export const MAX_FOLLOWING_CHANNELS = 1000

export type DouyinFollowingErrorCode =
  | 'following-login-required'
  | 'following-unavailable'
  | 'following-invalid-data'
  | 'following-rate-limited'
  | 'account-busy'
  | 'account-changed'
  | 'cancelled'

const ERROR_MESSAGES: Record<DouyinFollowingErrorCode, string> = {
  'following-login-required': '请先登录该平台账号后再读取关注列表',
  'following-unavailable': '暂时无法读取该平台的关注列表，请稍后重试',
  'following-invalid-data': '平台返回的关注列表格式异常或暂不可用',
  'following-rate-limited': '平台请求过于频繁，请稍后再试',
  'account-busy': '账号正在登录或退出，请稍后重试',
  'account-changed': '当前账号已变更，请重新确认',
  cancelled: '操作已取消',
}

export class DouyinFollowingError extends Error {
  constructor(readonly code: DouyinFollowingErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'DouyinFollowingError'
  }
}

export interface DouyinFollowingDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getStatus' | 'getCookieHeader'>
  readonly now?: () => number
  readonly timeoutMs?: number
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
  cleanup: () => void
} {
  const timerController = new AbortController()
  const timer = setTimeout(() => timerController.abort(new Error('timeout')), timeoutMs)
  timer.unref?.()
  const signal = parent ? AbortSignal.any([parent, timerController.signal]) : timerController.signal
  return {
    signal,
    cleanup: () => clearTimeout(timer),
  }
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DouyinFollowingError('cancelled')
}

async function checkAuthStatus(
  auth: DouyinFollowingDeps['auth'],
  expectedRevision: string | undefined,
  signal: AbortSignal | undefined,
): Promise<PluginPlatformAuthStatus | null> {
  assertNotAborted(signal)
  if (!auth?.getStatus) return null
  const status = await auth.getStatus(DOUYIN_PLATFORM_ID)
  assertNotAborted(signal)
  if (status.busy) throw new DouyinFollowingError('account-busy')
  if (expectedRevision !== undefined && status.revision !== expectedRevision) {
    throw new DouyinFollowingError('account-changed')
  }
  return status
}

export async function getDouyinFollowingStatus(
  deps: Pick<DouyinFollowingDeps, 'auth'>,
  signal?: AbortSignal,
): Promise<PluginPlatformFollowingSourceStatus> {
  assertNotAborted(signal)
  const st = await deps.auth?.getStatus(DOUYIN_PLATFORM_ID).catch(() => null)
  return {
    platform: DOUYIN_PLATFORM_ID,
    loggedIn: Boolean(st?.loggedIn),
    busy: Boolean(st?.busy),
    feedScope: 'live-only',
    supportsLiveStatus: true,
    ...(st?.nickname ? { accountLabel: st.nickname } : {}),
  }
}

export async function readDouyinFollowing(
  deps: DouyinFollowingDeps,
  parentSignal?: AbortSignal,
): Promise<PluginPlatformFollowingReadResult> {
  const now = deps.now ?? Date.now
  const timeoutMs = deps.timeoutMs ?? PAGE_TIMEOUT_MS
  const maxChannels = deps.maxChannels ?? MAX_FOLLOWING_CHANNELS
  const overall = combineSignals(parentSignal, timeoutMs)

  try {
    const initialStatus = await checkAuthStatus(deps.auth, undefined, overall.signal)
    const startRevision = initialStatus?.revision

    const cookie = (await deps.auth?.getCookieHeader(DOUYIN_PLATFORM_ID, DOUYIN_FOLLOW_LIVE_URL)) ?? ''
    await checkAuthStatus(deps.auth, startRevision, overall.signal)
    const pairs = parseCookiePairs(cookie)
    if (!pairs.has('sessionid') && !pairs.has('sessionid_ss')) {
      throw new DouyinFollowingError('following-login-required')
    }

    let payload: Record<string, unknown>
    try {
      const response = await deps.net.request({
        url: DOUYIN_FOLLOW_LIVE_URL,
        method: 'GET',
        platform: DOUYIN_PLATFORM_ID,
        networkPurpose: 'api',
        redirect: 'manual',
        timeoutMs,
        maxBytes: MAX_JSON_BYTES,
        headers: {
          Accept: 'application/json',
          Referer: DOUYIN_REFERER,
          'User-Agent': DOUYIN_FOLLOWING_USER_AGENT,
          Cookie: cookie,
        },
      }, overall.signal)

      if (response.status === 401) {
        throw new DouyinFollowingError('following-login-required')
      }
      if (response.status === 429) {
        throw new DouyinFollowingError('following-rate-limited')
      }
      if (!response.ok) {
        throw new DouyinFollowingError('following-unavailable')
      }
      try {
        payload = asRecord(JSON.parse(response.bodyText))
      } catch {
        throw new DouyinFollowingError('following-invalid-data')
      }
    } catch (error) {
      if (parentSignal?.aborted) throw new DouyinFollowingError('cancelled')
      if (error instanceof DouyinFollowingError && error.code !== 'cancelled') throw error
      const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
      if (rawCode === 'auth-changed') throw new DouyinFollowingError('account-changed')
      throw new DouyinFollowingError('following-unavailable')
    }

    await checkAuthStatus(deps.auth, startRevision, parentSignal)
    if (payload.status_code === 20003) {
      throw new DouyinFollowingError('following-login-required')
    }
    if (payload.status_code !== 0) {
      throw new DouyinFollowingError('following-unavailable')
    }

    const outerData = asRecord(payload.data)
    const list = Array.isArray(outerData.data)
      ? outerData.data
      : Array.isArray(payload.data)
        ? payload.data
        : null
    if (!list) throw new DouyinFollowingError('following-invalid-data')

    const seen = new Set<string>()
    const channels: PluginPlatformFollowingChannel[] = []
    let coverage: PluginFollowingCoverage = 'all-pages'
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
      if (channels.length >= maxChannels) {
        coverage = 'partial'
        notice = `抖音网页接口仅返回当前正在直播的关注主播（已截断至前 ${maxChannels} 个）`
        break
      }
      seen.add(rawWebRid)
      const avatarThumb = asRecord(owner.avatar_thumb)
      const avatarList = Array.isArray(avatarThumb.url_list) ? avatarThumb.url_list : []
      const rawAvatarUrl = typeof avatarList[0] === 'string' ? sanitizeDouyinImageUrl(avatarList[0]) : null
      const nickname = cleanText(owner.nickname, 100) || `房间 ${rawWebRid}`
      const title = cleanText(room.title, 200)
      const status: PluginFollowedChannelStatus = room.status === 2 || room.status === '2'
        ? 'live'
        : room.status === 4 || room.status === '4'
          ? 'offline'
          : 'live'
      channels.push({
        id: rawWebRid,
        platform: DOUYIN_PLATFORM_ID,
        input: `https://live.douyin.com/${rawWebRid}`,
        roomId: rawWebRid,
        nickname,
        title,
        rawAvatarUrl,
        status,
        startedAt: null,
        popularity: nonNegativeInt(asRecord(room.room_view_stats).display_value ?? room.user_count),
        url: `https://live.douyin.com/${rawWebRid}`,
      })
    }

    return {
      platform: DOUYIN_PLATFORM_ID,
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
