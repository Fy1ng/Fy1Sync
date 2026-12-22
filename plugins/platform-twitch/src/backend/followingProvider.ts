/**
 * Twitch followed-channels provider for the standalone Twitch plugin.
 * Full behavioral parity with Fy1Sync's paginated GQL `FollowedChannels` reader,
 * including loop detection, auth-revision stability checks, rate-limit/auth errors,
 * and zero credential leakage.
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
import { TWITCH_LOGIN_RE } from './channelParser'
import {
  asRecord,
  cleanText,
  nonNegativeInt,
  parseTimestampMs,
  sanitizeTwitchImageUrl,
  TWITCH_GQL_ENDPOINT,
  TWITCH_PLATFORM_ID,
  TWITCH_USER_AGENT,
  TWITCH_WEB_CLIENT_ID,
} from './constants'

const PAGE_TIMEOUT_MS = 15_000
const OVERALL_TIMEOUT_MS = 25_000
const MAX_JSON_BYTES = 2 * 1024 * 1024
export const MAX_FOLLOWING_CHANNELS = 1000
export const MAX_TWITCH_PAGES = 15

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

export type TwitchFollowingErrorCode =
  | 'following-login-required'
  | 'following-unavailable'
  | 'following-invalid-data'
  | 'following-rate-limited'
  | 'account-busy'
  | 'account-changed'
  | 'cancelled'

const ERROR_MESSAGES: Record<TwitchFollowingErrorCode, string> = {
  'following-login-required': '请先登录该平台账号后再读取关注列表',
  'following-unavailable': '暂时无法读取该平台的关注列表，请稍后重试',
  'following-invalid-data': '平台返回的关注列表格式异常或暂不可用',
  'following-rate-limited': '平台请求过于频繁，请稍后再试',
  'account-busy': '账号正在登录或退出，请稍后重试',
  'account-changed': '当前账号已变更，请重新确认',
  cancelled: '操作已取消',
}

export class TwitchFollowingError extends Error {
  constructor(readonly code: TwitchFollowingErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'TwitchFollowingError'
  }
}

export interface TwitchFollowingDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getStatus' | 'getAuthorization'>
  readonly now?: () => number
  readonly overallTimeoutMs?: number
  readonly pageTimeoutMs?: number
  readonly maxPages?: number
  readonly maxChannels?: number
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
  if (signal?.aborted) throw new TwitchFollowingError('cancelled')
}

async function checkAuthStatus(
  auth: TwitchFollowingDeps['auth'],
  expectedRevision: string | undefined,
  signal: AbortSignal | undefined,
): Promise<PluginPlatformAuthStatus | null> {
  assertNotAborted(signal)
  if (!auth?.getStatus) return null
  const status = await auth.getStatus(TWITCH_PLATFORM_ID)
  assertNotAborted(signal)
  if (status.busy) throw new TwitchFollowingError('account-busy')
  if (expectedRevision !== undefined && status.revision !== expectedRevision) {
    throw new TwitchFollowingError('account-changed')
  }
  return status
}

export async function getTwitchFollowingStatus(
  deps: Pick<TwitchFollowingDeps, 'auth'>,
  signal?: AbortSignal,
): Promise<PluginPlatformFollowingSourceStatus> {
  assertNotAborted(signal)
  const st = await deps.auth?.getStatus(TWITCH_PLATFORM_ID).catch(() => null)
  return {
    platform: TWITCH_PLATFORM_ID,
    loggedIn: Boolean(st?.loggedIn),
    busy: Boolean(st?.busy),
    feedScope: 'all',
    supportsLiveStatus: true,
    ...(st?.nickname ? { accountLabel: st.nickname } : {}),
  }
}

export async function readTwitchFollowing(
  deps: TwitchFollowingDeps,
  parentSignal?: AbortSignal,
): Promise<PluginPlatformFollowingReadResult> {
  const now = deps.now ?? Date.now
  const maxPages = deps.maxPages ?? MAX_TWITCH_PAGES
  const maxChannels = deps.maxChannels ?? MAX_FOLLOWING_CHANNELS
  const overallTimeoutMs = deps.overallTimeoutMs ?? OVERALL_TIMEOUT_MS
  const pageTimeoutMs = deps.pageTimeoutMs ?? PAGE_TIMEOUT_MS

  const overall = combineSignals(parentSignal, overallTimeoutMs)
  try {
    const initialStatus = await checkAuthStatus(deps.auth, undefined, parentSignal)
    const startRevision = initialStatus?.revision

    const seenChannels = new Set<string>()
    const seenCursors = new Set<string>()
    const channels: PluginPlatformFollowingChannel[] = []
    let coverage: PluginFollowingCoverage = 'all-pages'
    let notice: string | null = null
    let cursor: string | null = null
    let pagesRead = 0

    for (let page = 0; page < maxPages; page++) {
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取 Twitch 关注列表超时，已返回已读取的部分关注频道'
          break
        }
        throw new TwitchFollowingError('following-unavailable')
      }

      await checkAuthStatus(deps.auth, startRevision, parentSignal)
      const authorization = (await deps.auth?.getAuthorization(TWITCH_PLATFORM_ID, TWITCH_GQL_ENDPOINT))?.trim() ?? ''
      await checkAuthStatus(deps.auth, startRevision, parentSignal)

      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取 Twitch 关注列表超时，已返回已读取的部分关注频道'
          break
        }
        throw new TwitchFollowingError('following-unavailable')
      }
      if (!authorization) {
        throw new TwitchFollowingError('following-login-required')
      }

      const pageSignal = combineSignals(overall.signal, pageTimeoutMs)
      let payload: Record<string, unknown>
      try {
        const response = await deps.net.request({
          url: TWITCH_GQL_ENDPOINT,
          method: 'POST',
          platform: TWITCH_PLATFORM_ID,
          networkPurpose: 'api',
          timeoutMs: pageTimeoutMs,
          maxBytes: MAX_JSON_BYTES,
          redirect: 'manual',
          headers: {
            'Client-Id': TWITCH_WEB_CLIENT_ID,
            Authorization: authorization,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': TWITCH_USER_AGENT,
          },
          body: JSON.stringify({
            operationName: 'FollowedChannels',
            query: TWITCH_FOLLOWED_QUERY,
            variables: { first: 100, after: cursor },
          }),
        }, pageSignal.signal)

        if (response.status === 401) {
          throw new TwitchFollowingError('following-login-required')
        }
        if (response.status === 429) {
          throw new TwitchFollowingError('following-rate-limited')
        }
        if (!response.ok) {
          throw new TwitchFollowingError('following-unavailable')
        }
        try {
          payload = asRecord(JSON.parse(response.bodyText))
        } catch {
          throw new TwitchFollowingError('following-invalid-data')
        }
      } catch (error) {
        if (parentSignal?.aborted) throw new TwitchFollowingError('cancelled')
        if (error instanceof TwitchFollowingError && [
          'following-login-required',
          'following-rate-limited',
          'account-busy',
          'account-changed',
        ].includes(error.code)) {
          throw error
        }
        const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
        if (rawCode === 'auth-changed') {
          throw new TwitchFollowingError('account-changed')
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = overall.timedOut() || pageSignal.timedOut()
            ? '后续 Twitch 关注页读取超时，已返回已读取的部分关注频道'
            : '后续 Twitch 关注页读取失败，已返回已读取的部分关注频道'
          break
        }
        if (error instanceof TwitchFollowingError && error.code !== 'cancelled') throw error
        throw new TwitchFollowingError('following-unavailable')
      } finally {
        pageSignal.cleanup()
      }

      await checkAuthStatus(deps.auth, startRevision, parentSignal)

      const errors = Array.isArray(payload.errors) ? payload.errors.map(asRecord) : []
      const data = asRecord(payload.data)
      if (errors.length > 0) {
        const joined = errors.map(item => (typeof item.message === 'string' ? item.message : '')).join(' ')
        if (/unauth|invalid oauth|token|login required/i.test(joined)) {
          throw new TwitchFollowingError('following-login-required')
        }
        if (/rate.?limit|too many|429/i.test(joined)) {
          throw new TwitchFollowingError('following-rate-limited')
        }
        if (!data.currentUser) {
          if (pagesRead > 0) {
            coverage = 'partial'
            notice = 'Twitch 后续分页返回错误，已返回已读取的部分关注频道'
            break
          }
          throw new TwitchFollowingError('following-invalid-data')
        }
        coverage = 'partial'
        notice = 'Twitch 返回了部分数据，部分频道可能未完整加载'
      }

      if (data.currentUser === null) {
        throw new TwitchFollowingError('following-login-required')
      }
      const user = asRecord(data.currentUser)
      const follows = asRecord(user.follows)
      if (!Array.isArray(follows.edges)) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = 'Twitch 后续关注页结构异常，已返回已读取的部分关注频道'
          break
        }
        throw new TwitchFollowingError('following-invalid-data')
      }

      pagesRead++
      let addedOnPage = 0
      for (const rawEdge of follows.edges) {
        const node = asRecord(asRecord(rawEdge).node)
        const rawLogin = typeof node.login === 'string' ? node.login.trim().toLowerCase() : ''
        if (!TWITCH_LOGIN_RE.test(rawLogin) || seenChannels.has(rawLogin)) continue
        if (channels.length >= maxChannels) {
          coverage = 'partial'
          notice = `关注列表超过单次读取上限（${maxChannels} 个），已显示前 ${maxChannels} 个频道`
          break
        }
        seenChannels.add(rawLogin)
        addedOnPage++
        const stream = node.stream === null || node.stream === undefined ? null : asRecord(node.stream)
        const streamType = typeof stream?.type === 'string' ? stream.type.toLowerCase() : ''
        const status: PluginFollowedChannelStatus = stream === null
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
          platform: TWITCH_PLATFORM_ID,
          input: `https://www.twitch.tv/${rawLogin}`,
          roomId: rawLogin,
          nickname,
          title,
          rawAvatarUrl: sanitizeTwitchImageUrl(node.profileImageURL),
          status,
          startedAt: status === 'live' ? parseTimestampMs(stream?.createdAt, now()) : null,
          popularity: nonNegativeInt(stream?.viewersCount),
          url: `https://www.twitch.tv/${rawLogin}`,
        })
      }

      if (coverage === 'partial' && channels.length >= maxChannels) break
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
      if (page + 1 === maxPages) {
        coverage = 'partial'
        notice = `关注页数超过单次读取上限，已返回前 ${maxPages} 页`
        break
      }
    }

    await checkAuthStatus(deps.auth, startRevision, parentSignal)

    return {
      platform: TWITCH_PLATFORM_ID,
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
