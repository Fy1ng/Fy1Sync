/**
 * Self-contained Bilibili read-only following list provider (`getSourceStatus` +
 * paginated `readFollowing` with auth revision verification and partial-page degradation).
 */

import type {
  PluginBackendContext,
  PluginFollowedChannelStatus,
  PluginFollowingCoverage,
  PluginPlatformFollowingChannel,
  PluginPlatformFollowingReadResult,
  PluginPlatformFollowingSourceStatus,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  BILIBILI_REFERER,
  BILIBILI_USER_AGENT,
  bilibiliId,
  makeCodedError,
  parseBilibiliCookieHeader,
} from './shared'

const FOLLOWING_API = 'https://api.live.bilibili.com/xlive/web-ucenter/user/following'
const PAGE_TIMEOUT_MS = 15_000
const OVERALL_TIMEOUT_MS = 25_000
const MAX_BILIBILI_PAGES = 40
const MAX_FOLLOWING_CHANNELS = 1000

function cleanText(value: unknown, max = 160): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max)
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

function combineSignals(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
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

function getErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

export async function getBilibiliFollowingSourceStatus(
  ctx: Pick<PluginBackendContext, 'auth'>,
): Promise<PluginPlatformFollowingSourceStatus> {
  if (!ctx.auth) {
    return {
      platform: 'bilibili',
      loggedIn: false,
      busy: false,
      feedScope: 'all',
      supportsLiveStatus: true,
    }
  }
  const st = await ctx.auth.getStatus('bilibili').catch(() => null)
  return {
    platform: 'bilibili',
    loggedIn: Boolean(st?.loggedIn),
    busy: Boolean(st?.busy),
    feedScope: 'all',
    supportsLiveStatus: true,
    ...(st?.nickname ? { accountLabel: st.nickname } : {}),
  }
}

export async function readBilibiliFollowingList(
  ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
  parentSignal?: AbortSignal,
  now: () => number = Date.now,
): Promise<PluginPlatformFollowingReadResult> {
  if (!ctx.auth) {
    throw makeCodedError('following-login-required', '请先登录该平台账号后再读取关注列表')
  }

  const assertAuthStable = async (expectedRevision: string | undefined, signal?: AbortSignal): Promise<string> => {
    if (signal?.aborted) throw makeCodedError('cancelled', '操作已取消')
    const st = await ctx.auth!.getStatus('bilibili')
    if (signal?.aborted) throw makeCodedError('cancelled', '操作已取消')
    if (st.busy) throw makeCodedError('account-busy', '账号正在登录或退出，请稍后重试')
    if (expectedRevision !== undefined && st.revision !== expectedRevision) {
      throw makeCodedError('account-changed', '当前账号已变更，请重新确认')
    }
    return st.revision
  }

  const overall = combineSignals(parentSignal, OVERALL_TIMEOUT_MS)
  try {
    const startRevision = await assertAuthStable(undefined, overall.signal)
    const seen = new Set<string>()
    const channels: PluginPlatformFollowingChannel[] = []
    let coverage: PluginFollowingCoverage = 'all-pages'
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
        throw makeCodedError('following-unavailable', '暂时无法读取该平台的关注列表，请稍后重试')
      }
      await assertAuthStable(startRevision, parentSignal)
      const url = `${FOLLOWING_API}?page=${page}&page_size=29&ignoreRecord=1&hit_ab=true`
      const cookie = (await ctx.auth.getCookieHeader('bilibili', url)) ?? ''
      await assertAuthStable(startRevision, parentSignal)
      if (overall.timedOut()) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '读取关注列表超时，已返回已读取的部分关注主播'
          break
        }
        throw makeCodedError('following-unavailable', '暂时无法读取该平台的关注列表，请稍后重试')
      }

      const pairs = parseBilibiliCookieHeader(cookie)
      if (!pairs || !pairs.has('SESSDATA') || !bilibiliId(pairs.get('DedeUserID'))) {
        throw makeCodedError('following-login-required', '请先登录该平台账号后再读取关注列表')
      }

      const pageSignal = combineSignals(overall.signal, PAGE_TIMEOUT_MS)
      let payload: Record<string, unknown>
      try {
        const response = await ctx.net.request(
          {
            url,
            method: 'GET',
            platform: 'bilibili',
            authPlatform: 'bilibili',
            authEpoch: startRevision,
            timeoutMs: PAGE_TIMEOUT_MS,
            redirect: 'manual',
            headers: {
              Accept: 'application/json',
              Origin: 'https://t.bilibili.com',
              Referer: BILIBILI_REFERER,
              'User-Agent': BILIBILI_USER_AGENT,
            },
          },
          pageSignal.signal,
        )
        if (response.status === 401) {
          throw makeCodedError('following-login-required', '请先登录该平台账号后再读取关注列表')
        }
        if (response.status === 429) {
          throw makeCodedError('following-rate-limited', '平台请求过于频繁，请稍后再试')
        }
        if (!response.ok) {
          throw makeCodedError('following-unavailable', '暂时无法读取该平台的关注列表，请稍后重试')
        }
        try {
          payload = asRecord(JSON.parse(response.bodyText))
        } catch {
          throw makeCodedError('following-invalid-data', '平台返回的关注列表格式异常或暂不可用')
        }
      } catch (error) {
        if (parentSignal?.aborted) throw makeCodedError('cancelled', '操作已取消')
        const code = getErrorCode(error)
        if (code === 'auth-changed') {
          throw makeCodedError('account-changed', '当前账号已变更，请重新确认')
        }
        if (code === 'following-login-required' || code === 'account-busy' || code === 'account-changed') {
          throw error
        }
        if (pagesRead > 0) {
          coverage = 'partial'
          notice =
            overall.timedOut() || pageSignal.timedOut()
              ? '后续关注页读取超时，已返回已读取的部分关注主播'
              : '后续关注页读取失败，已返回已读取的部分关注主播'
          break
        }
        if (code && code !== 'cancelled' && code !== 'aborted') throw error
        throw makeCodedError('following-unavailable', '暂时无法读取该平台的关注列表，请稍后重试')
      } finally {
        pageSignal.cleanup()
      }

      await assertAuthStable(startRevision, parentSignal)
      const code = payload.code
      if (code === -101) {
        throw makeCodedError('following-login-required', '请先登录该平台账号后再读取关注列表')
      }
      if (code === -412) {
        throw makeCodedError('following-rate-limited', '平台请求过于频繁，请稍后再试')
      }
      if (code !== 0) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '后续关注页返回异常，已返回已读取的部分关注主播'
          break
        }
        throw makeCodedError('following-unavailable', '暂时无法读取该平台的关注列表，请稍后重试')
      }

      const data = asRecord(payload.data)
      if (!Array.isArray(data.list)) {
        if (pagesRead > 0) {
          coverage = 'partial'
          notice = '后续关注页数据不完整，已返回已读取的部分关注主播'
          break
        }
        throw makeCodedError('following-invalid-data', '平台返回的关注列表格式异常或暂不可用')
      }
      pagesRead++
      const declaredPages = nonNegativeInt(data.totalPage)
      if (page === 1 && declaredPages !== null) {
        totalPages = declaredPages
      }

      const rawList = data.list
      for (const rawItem of rawList) {
        const item = asRecord(rawItem)
        const roomId = bilibiliId(item.roomid)
        if (!roomId || seen.has(roomId)) continue
        if (channels.length >= MAX_FOLLOWING_CHANNELS) {
          coverage = 'partial'
          notice = `关注列表超过单次读取上限（${MAX_FOLLOWING_CHANNELS} 个），已显示前 ${MAX_FOLLOWING_CHANNELS} 个直播间`
          break
        }
        seen.add(roomId)
        const liveStatus = item.live_status
        const status: PluginFollowedChannelStatus =
          liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : liveStatus === 0 ? 'offline' : 'unknown'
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

    await assertAuthStable(startRevision, parentSignal)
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
