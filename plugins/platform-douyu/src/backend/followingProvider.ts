/**
 * Account-scoped Douyu followed-rooms provider for `fy1.platform-douyu`.
 *
 * Reads the active Douyu account snapshot via `ctx.douyu.getAccountsSnapshot()` and
 * paginates `https://www.douyu.com/wgapi/livenc/liveweb/follow/list?page=<n>` via
 * `ctx.net.request` (`networkPurpose: 'api'`), verifying account readiness, cookie
 * fingerprint / UID stability, and pagination integrity on every page.
 */

import { createHash } from 'node:crypto'
import type {
  PluginFollowedChannelStatus,
  PluginFollowingAccountOption,
  PluginFollowingCoverage,
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformFollowingChannel,
  PluginPlatformFollowingReadResult,
  PluginPlatformFollowingSourceStatus,
} from '../../../../packages/plugin-sdk'
import {
  asRecordOrNull,
  cleanText,
  DOUYU_ORIGIN,
  DOUYU_PLATFORM_ID,
  isDouyuAccountId,
  nonNegativeInt,
  positiveId,
  sanitizeDouyuImageUrl,
  validDouyuRoom,
  type DouyuAccountsSnapshot,
} from './constants'

const MAX_PAGES = 100
const MAX_FOLLOWING_CHANNELS = 1_000
const MAX_RESPONSE_BYTES = 1024 * 1024
const PAGE_TIMEOUT_MS = 15_000
const OVERALL_TIMEOUT_MS = 120_000

const AUTH_FIELDS = ['acf_auth', 'acf_auth_wl', 'acf_dmjwt_token', 'acf_stk', 'acf_ltkid', 'acf_biz', 'acf_ct'] as const
const CREDENTIAL_FIELDS = new Set(['acf_uid', 'acf_username', 'acf_ccn', 'dy_did', 'XSRF-TOKEN', ...AUTH_FIELDS])

export type DouyuFollowingErrorCode =
  | 'following-login-required'
  | 'verification-required'
  | 'following-unavailable'
  | 'following-invalid-data'
  | 'account-busy'
  | 'account-changed'
  | 'cancelled'

const ERROR_MESSAGES: Record<DouyuFollowingErrorCode, string> = {
  'following-login-required': '请先登录该斗鱼账号后再读取关注列表',
  'verification-required': '斗鱼要求在官方页面完成账号验证',
  'following-unavailable': '暂时无法读取斗鱼关注列表，请稍后重试',
  'following-invalid-data': '斗鱼返回的关注列表格式异常或暂不可用',
  'account-busy': '账号正在登录或退出，请稍后重试',
  'account-changed': '当前斗鱼账号已变更，请重新确认',
  cancelled: '操作已取消',
}

export class DouyuFollowingError extends Error {
  constructor(readonly code: DouyuFollowingErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'DouyuFollowingError'
  }
}

export interface DouyuFollowingDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly getAccountsSnapshot: () => Promise<{ readonly accountEpoch: number; readonly snapshot: DouyuAccountsSnapshot }>
  readonly isAccountReady?: (accountId: string) => Promise<{ readonly ready: boolean; readonly accountEpoch: number }>
  readonly getCookieHeader: (accountId: string, url: string) => Promise<string | null>
  readonly now?: () => number
  readonly maxPages?: number
  readonly maxChannels?: number
}

interface ParsedFollowCredentials {
  readonly uid: string
  readonly header: string
  readonly xsrf: string | null
  readonly fingerprint: string
}

function parseFollowCredentials(header: unknown): ParsedFollowCredentials | null {
  if (typeof header !== 'string' || !header || header.length > 32_768 || !/^[\x20-\x7e]+$/.test(header)) {
    return null
  }
  const fields = new Map<string, string>()
  for (const part of header.split(';')) {
    if (!part.trim()) continue
    const separator = part.indexOf('=')
    if (separator < 1) return null
    const name = part.slice(0, separator).trim()
    const raw = part.slice(separator + 1).trim()
    if (!/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(name)) return null
    if (!CREDENTIAL_FIELDS.has(name)) continue
    if (/[\s\x00-\x1f\x7f"\\,;]/.test(raw)) return null
    let value: string
    try { value = decodeURIComponent(raw) } catch { return null }
    if (value.length > 8_192 || /[\x00-\x1f\x7f-\x9f]/.test(value) || /^(null|undefined)$/i.test(value)) return null
    if (name !== 'acf_username' && value && !/^[A-Za-z0-9._~+%/=|:-]+$/.test(value)) return null
    if (fields.has(name) && (name !== 'dy_did' || fields.get(name) !== value)) return null
    fields.set(name, value)
  }
  const uid = fields.get('acf_uid')
  if (!uid || !/^[1-9][0-9]{0,19}$/.test(uid)) return null
  const hasAuth = Boolean(
    fields.get('acf_auth')
    || fields.get('acf_auth_wl')
    || fields.get('acf_dmjwt_token')
    || (fields.get('acf_stk') && fields.get('acf_ltkid') && fields.get('acf_biz')),
  )
  if (!hasAuth) return null
  const csrf = fields.get('acf_ccn') || null
  const device = fields.get('dy_did') || null
  const xsrf = fields.get('XSRF-TOKEN') || null
  if ([csrf, xsrf].some(v => v !== null && !/^[A-Za-z0-9._~+%/=|:-]{1,2048}$/.test(v))) return null
  if (device !== null && !/^[A-Za-z0-9_-]{8,128}$/.test(device)) return null
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([uid, ...AUTH_FIELDS.map(name => fields.get(name) ?? ''), csrf, device]))
    .digest('hex')
  return { uid, header, xsrf, fingerprint }
}

const binary = (value: unknown): boolean | null =>
  value === 1 || value === '1' ? true : value === 0 || value === '0' ? false : null

const liveState = (value: unknown): boolean | null =>
  value === 1 || value === '1'
    ? true
    : [0, 2, '0', '2'].includes(value as number | string)
      ? false
      : null

const epochMs = (value: unknown, now: number): number | null => {
  const n = nonNegativeInt(value)
  return n !== null && n > 0 && n * 1000 <= now ? n * 1000 : null
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DouyuFollowingError('cancelled')
}

function unwrapEnvelope(raw: unknown): Record<string, unknown> {
  const value = asRecordOrNull(raw)
  if (!value) throw new DouyuFollowingError('following-invalid-data')
  const statuses = ['error', 'code', 'result']
    .filter(key => Object.hasOwn(value, key))
    .map(key => value[key])
  if (statuses.some(code => [-1, '-1', 401, '401', 101, '101'].includes(code as string | number))) {
    throw new DouyuFollowingError('following-login-required')
  }
  if (statuses.some(code => [16, '16', 170001, '170001'].includes(code as string | number))) {
    throw new DouyuFollowingError('verification-required')
  }
  if (!statuses.length || statuses.some(code => code !== 0 && code !== '0') || !Object.hasOwn(value, 'data')) {
    throw new DouyuFollowingError('following-invalid-data')
  }
  const rawData = typeof value.data === 'string'
    ? (() => { try { return JSON.parse(value.data) as unknown } catch { throw new DouyuFollowingError('following-invalid-data') } })()
    : value.data
  const data = asRecordOrNull(rawData)
  if (!data) throw new DouyuFollowingError('following-invalid-data')
  return data
}

export async function getDouyuFollowingStatus(
  deps: Pick<DouyuFollowingDeps, 'getAccountsSnapshot'>,
  signal?: AbortSignal,
): Promise<PluginPlatformFollowingSourceStatus> {
  assertNotAborted(signal)
  const snapRes = await deps.getAccountsSnapshot().catch(() => null)
  const snapshot = snapRes?.snapshot
  const accounts: PluginFollowingAccountOption[] = (snapshot?.accounts ?? []).map(acc => ({
    id: acc.id,
    label: acc.label,
    loggedIn: Boolean(acc.login?.loggedIn),
    active: acc.id === snapshot?.activeAccountId,
  }))
  const activeSummary = snapshot?.accounts.find(acc => acc.id === snapshot.activeAccountId)
  const activeOption = accounts.find(acc => acc.active)
  return {
    platform: DOUYU_PLATFORM_ID,
    loggedIn: Boolean(activeOption?.loggedIn),
    busy: Boolean(activeSummary?.busy),
    feedScope: 'all',
    supportsLiveStatus: true,
    ...(activeOption?.label ? { accountLabel: activeOption.label } : {}),
    accounts,
  }
}

export async function readDouyuFollowing(
  req: { readonly accountId?: string; readonly refresh?: boolean },
  deps: DouyuFollowingDeps,
  parentSignal?: AbortSignal,
): Promise<PluginPlatformFollowingReadResult> {
  assertNotAborted(parentSignal)
  const now = deps.now ?? Date.now
  const maxPages = deps.maxPages ?? MAX_PAGES
  const maxChannels = deps.maxChannels ?? MAX_FOLLOWING_CHANNELS

  const { accountEpoch: startEpoch, snapshot } = await deps.getAccountsSnapshot()
  assertNotAborted(parentSignal)

  const activeId = snapshot.activeAccountId
  if (!activeId) throw new DouyuFollowingError('following-login-required')
  if (req.accountId && (!isDouyuAccountId(req.accountId) || req.accountId !== activeId)) {
    throw new DouyuFollowingError('account-changed')
  }
  const activeAccount = snapshot.accounts.find(acc => acc.id === activeId)
  if (!activeAccount?.login?.loggedIn) throw new DouyuFollowingError('following-login-required')
  if (activeAccount.busy) throw new DouyuFollowingError('account-busy')

  if (deps.isAccountReady) {
    const readyCheck = await deps.isAccountReady(activeId)
    assertNotAborted(parentSignal)
    if (readyCheck.accountEpoch !== startEpoch) throw new DouyuFollowingError('account-changed')
    if (!readyCheck.ready) throw new DouyuFollowingError('following-login-required')
  }

  const overallTimer = new AbortController()
  const overallHandle = setTimeout(() => overallTimer.abort(), OVERALL_TIMEOUT_MS)
  overallHandle.unref?.()
  const signal = parentSignal ? AbortSignal.any([parentSignal, overallTimer.signal]) : overallTimer.signal

  let pinnedFingerprint: string | null = null
  const channelsByRoom = new Map<string, PluginPlatformFollowingChannel>()
  let expectedPages: number | null = null
  let expectedTotal: number | null = null
  let pageCount = 0
  let reason: string | null = null

  const requireCredentials = async (url: string): Promise<ParsedFollowCredentials> => {
    assertNotAborted(signal)
    if (deps.isAccountReady) {
      const check = await deps.isAccountReady(activeId)
      assertNotAborted(signal)
      if (check.accountEpoch !== startEpoch) throw new DouyuFollowingError('account-changed')
      if (!check.ready) throw new DouyuFollowingError('following-login-required')
    }
    const rawCookie = await deps.getCookieHeader(activeId, url)
    assertNotAborted(signal)
    const creds = parseFollowCredentials(rawCookie)
    if (!creds) throw new DouyuFollowingError('following-login-required')
    if (pinnedFingerprint === null) {
      pinnedFingerprint = creds.fingerprint
    } else if (creds.fingerprint !== pinnedFingerprint) {
      throw new DouyuFollowingError('account-changed')
    }
    return creds
  }

  try {
    for (let page = 1; page <= maxPages; page++) {
      const url = `${DOUYU_ORIGIN}/wgapi/livenc/liveweb/follow/list?page=${page}`
      let data: Record<string, unknown>
      try {
        const creds = await requireCredentials(url)
        const headers: Record<string, string> = {
          Accept: 'application/json',
          Referer: `${DOUYU_ORIGIN}/`,
          'Cache-Control': 'no-cache',
          Cookie: creds.header,
          ...(creds.xsrf ? { 'X-XSRF-TOKEN': creds.xsrf } : {}),
        }
        const res = await deps.net.request(
          {
            url,
            method: 'GET',
            platform: DOUYU_PLATFORM_ID,
            networkPurpose: 'api',
            redirect: 'manual',
            timeoutMs: PAGE_TIMEOUT_MS,
            maxBytes: MAX_RESPONSE_BYTES,
            headers,
          },
          signal,
        )
        assertNotAborted(signal)
        if (res.status === 401 || res.status === 302) {
          throw new DouyuFollowingError('following-login-required')
        }
        if (res.status !== 200 || (res.url && res.url !== url)) {
          throw new DouyuFollowingError('following-unavailable')
        }
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(res.bodyText) as unknown
        } catch {
          throw new DouyuFollowingError('following-invalid-data')
        }
        data = unwrapEnvelope(parsedJson)
        if (data.uid !== undefined && positiveId(data.uid) !== creds.uid) {
          throw new DouyuFollowingError('following-login-required')
        }
      } catch (error) {
        if (parentSignal?.aborted) throw new DouyuFollowingError('cancelled')
        if (error instanceof DouyuFollowingError && [
          'following-login-required',
          'verification-required',
          'account-changed',
          'account-busy',
        ].includes(error.code)) {
          throw error
        }
        if (pageCount === 0) {
          if (error instanceof DouyuFollowingError && error.code !== 'cancelled') throw error
          throw new DouyuFollowingError('following-unavailable')
        }
        reason = '后续关注页读取失败，已返回已核对部分'
        break
      }

      if (!Array.isArray(data.list) || data.list.length > 200) {
        if (pageCount === 0) throw new DouyuFollowingError('following-invalid-data')
        reason = '后续关注页数据不完整，已返回已核对部分'
        break
      }

      pageCount += 1
      const pages = nonNegativeInt(data.pageCount)
      const total = nonNegativeInt(data.total)
      if (page === 1) {
        expectedPages = pages
        expectedTotal = total
      } else if (pages !== expectedPages || total !== expectedTotal) {
        reason = '关注列表在分页期间变化，请刷新后重试'
        break
      }

      let invalid = false
      let truncated = false
      const next: PluginPlatformFollowingChannel[] = []
      for (const raw of data.list) {
        const item = asRecordOrNull(raw)
        const room = validDouyuRoom(positiveId(item?.room_id))
        if (!item || !room || channelsByRoom.has(room) || next.some(v => v.roomId === room)) {
          invalid = true
          break
        }
        if (channelsByRoom.size + next.length >= maxChannels) {
          truncated = true
          break
        }
        const live = liveState(item.show_status)
        const replay = binary(item.videoLoop)
        const status: PluginFollowedChannelStatus = live === true
          ? (replay === true ? 'replay' : 'live')
          : live === false
            ? 'offline'
            : 'unknown'
        const rawAvatar = sanitizeDouyuImageUrl(item.avatar_small ?? item.avatar_mid ?? item.avatar_big ?? item.avatar)
        next.push({
          id: room,
          platform: DOUYU_PLATFORM_ID,
          input: `${DOUYU_ORIGIN}/${room}`,
          roomId: room,
          nickname: cleanText(item.nickname, 160) || `房间 ${room}`,
          title: cleanText(item.room_name, 160) || `房间 ${room}`,
          rawAvatarUrl: rawAvatar,
          status,
          startedAt: epochMs(item.show_time, now()),
          popularity: nonNegativeInt(item.online),
          url: `${DOUYU_ORIGIN}/${room}`,
        })
      }

      if (invalid) {
        reason = '关注页包含重复或无效房间，完整性无法确认'
        break
      }
      for (const ch of next) channelsByRoom.set(ch.roomId, ch)
      if (truncated) {
        reason = `关注列表超过单次读取上限（${maxChannels} 个），已显示前 ${maxChannels} 个直播间`
        break
      }
      if (expectedPages === null || expectedTotal === null) {
        reason = '官方响应未提供可核对的分页总数'
        break
      }
      if (expectedPages === 0 && (expectedTotal !== 0 || channelsByRoom.size !== 0)) {
        reason = '关注分页总数与实际内容不一致'
        break
      }
      if (page >= expectedPages) {
        if (channelsByRoom.size !== expectedTotal) {
          reason = '关注总数与已取得的房间数不一致'
        }
        break
      }
      if (!next.length || page === maxPages) {
        reason = '关注列表未能在读取上限内完整返回'
        break
      }
    }

    // Final stability check before returning account-scoped data.
    const afterSnap = await deps.getAccountsSnapshot()
    assertNotAborted(parentSignal)
    if (afterSnap.accountEpoch !== startEpoch || afterSnap.snapshot.activeAccountId !== activeId) {
      throw new DouyuFollowingError('account-changed')
    }

    const coverage: PluginFollowingCoverage = reason === null ? 'all-pages' : 'partial'
    return {
      platform: DOUYU_PLATFORM_ID,
      accountId: activeId,
      checkedAt: now(),
      coverage,
      feedScope: 'all',
      supportsLiveStatus: true,
      channels: [...channelsByRoom.values()],
      notice: reason,
    }
  } finally {
    clearTimeout(overallHandle)
  }
}
