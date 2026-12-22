/**
 * YouTube read-only subscribed channels provider for the standalone YouTube plugin.
 * Full behavioral parity with Fy1Sync's `readYoutubeFollowing`:
 * - Scopes parsing strictly to the `FEchannels` tab container (ignoring sidebar recommendations)
 * - Uses `ctx.net.request` with `networkPurpose: 'api'`, `authPlatform: 'youtube'`, and `authEpoch` protection
 * - Supports both `read-only-cookies` (`BrowserCookie[]`) and cookie-header fallback
 * - Applies `Set-Cookie` rotation strictly in memory (never mutates persisted cookies)
 * - Signs InnerTube continuation requests with `SAPISIDHASH` / `SAPISID1PHASH` / `SAPISID3PHASH`
 *   and preserves Brand Account `X-Goog-PageId` + `X-Goog-AuthUser`
 * - Detects pagination loops, `LOGIN_INFO` invalidation, and mid-flight auth changes
 * - Never leaks raw cookies, SAPISID values, Authorization headers, or continuation tokens
 */

import { createHash } from 'node:crypto'
import type {
  PluginAuthContext,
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
  extractYoutubeConfig,
  extractYoutubeInitialData,
  extractYoutubeText,
  MAX_YOUTUBE_HTML_BYTES,
  MAX_YOUTUBE_JSON_BYTES,
  sanitizeYouTubeImageUrl,
  YOUTUBE_CHANNEL_ID_RE,
  YOUTUBE_PLATFORM_ID,
  YOUTUBE_USER_AGENT,
} from './constants'

const YOUTUBE_CHANNELS_URL = 'https://www.youtube.com/feed/channels'
const YOUTUBE_BROWSE_URL = 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false&alt=json'
const YOUTUBE_DELEGATED_ID_RE = /^[0-9A-Za-z._-]{1,128}$/
const PAGE_TIMEOUT_MS = 15_000
const OVERALL_TIMEOUT_MS = 20_000
export const MAX_FOLLOWING_CHANNELS = 1000
export const MAX_YOUTUBE_PAGES = 15

export interface PluginBrowserCookie {
  domain: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  hostOnly?: boolean
  session?: boolean
  expirationDate?: number
  name: string
  value: string
}

export type YouTubeFollowingErrorCode =
  | 'following-login-required'
  | 'following-unavailable'
  | 'following-invalid-data'
  | 'following-rate-limited'
  | 'account-busy'
  | 'account-changed'
  | 'cancelled'

const ERROR_MESSAGES: Record<YouTubeFollowingErrorCode, string> = {
  'following-login-required': '请先登录该平台账号后再读取关注列表',
  'following-unavailable': '暂时无法读取该平台的关注列表，请稍后重试',
  'following-invalid-data': '平台返回的关注列表格式异常或暂不可用',
  'following-rate-limited': '平台请求过于频繁，请稍后再试',
  'account-busy': '账号正在登录或退出，请稍后重试',
  'account-changed': '当前账号已变更，请重新确认',
  cancelled: '操作已取消',
}

export class YouTubeFollowingError extends Error {
  constructor(readonly code: YouTubeFollowingErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'YouTubeFollowingError'
  }
}

export interface YouTubeFollowingDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getStatus' | 'getCookieHeader' | 'getPlatformCredentials'>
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
  if (signal?.aborted) throw new YouTubeFollowingError('cancelled')
}

async function checkAuthStatus(
  auth: YouTubeFollowingDeps['auth'],
  expectedRevision: string | undefined,
  signal: AbortSignal | undefined,
): Promise<PluginPlatformAuthStatus | null> {
  assertNotAborted(signal)
  if (!auth?.getStatus) return null
  const status = await auth.getStatus(YOUTUBE_PLATFORM_ID)
  assertNotAborted(signal)
  if (status.busy) throw new YouTubeFollowingError('account-busy')
  if (expectedRevision !== undefined && status.revision !== expectedRevision) {
    throw new YouTubeFollowingError('account-changed')
  }
  return status
}

// ---------------------------------------------------------------------------
// Self-contained RFC 6265 cookie scoping & SAPISIDHASH signing (in-memory only)
// ---------------------------------------------------------------------------

function isYoutubeCookieDomainAllowed(domain: string): boolean {
  const host = domain.replace(/^\./, '').toLowerCase()
  if (!host || host.length > 253) return false
  if (!host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label) && label.length <= 63)) {
    return false
  }
  return host === 'youtube.com'
    || host.endsWith('.youtube.com')
    || host === 'google.com'
    || host === 'accounts.google.com'
    || host.endsWith('.accounts.google.com')
}

function selectCookiesForUrl(cookies: readonly PluginBrowserCookie[], target: URL, nowSec: number): PluginBrowserCookie[] {
  const eligible = cookies.filter(cookie => cookie
    && typeof cookie.domain === 'string'
    && typeof cookie.name === 'string'
    && typeof cookie.value === 'string'
    && (cookie.path === undefined || typeof cookie.path === 'string')
    && (cookie.session || cookie.expirationDate === undefined || (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > nowSec)))

  const scoped = eligible.filter(cookie => {
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    const subdomains = cookie.hostOnly === undefined ? cookie.domain.startsWith('.') : !cookie.hostOnly
    const cookiePath = cookie.path || '/'
    return (target.hostname === domain || (subdomains && target.hostname.endsWith(`.${domain}`)))
      && (target.pathname === cookiePath || target.pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`))
      && (!cookie.secure || target.protocol === 'https:')
  })

  const selected = new Map<string, PluginBrowserCookie>()
  for (const cookie of scoped.sort((a, b) => (b.path || '/').length - (a.path || '/').length)) {
    const previous = selected.get(cookie.name)
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    const previousDomain = previous?.domain.replace(/^\./, '').toLowerCase()
    const hostOnly = cookie.hostOnly ?? !cookie.domain.startsWith('.')
    const previousHostOnly = previous?.hostOnly ?? !previous?.domain.startsWith('.')
    if (!previous
      || domain.length > previousDomain!.length
      || (domain === previousDomain && (cookie.path || '/').length > (previous.path || '/').length)
      || (domain === previousDomain && cookie.path === previous.path && hostOnly && !previousHostOnly)) {
      selected.set(cookie.name, cookie)
    }
  }
  return [...selected.values()]
}

export function scopedYoutubeCookieHeader(cookies: readonly PluginBrowserCookie[], target: URL, nowSec: number): string {
  return selectCookiesForUrl(cookies, target, nowSec)
    .filter(cookie => !/[^\x21-\x7e]|;/.test(cookie.value))
    .map(cookie => `${cookie.name}=${cookie.value}`)
    .join('; ')
}

export function hasYoutubeAuthCookies(cookies: readonly PluginBrowserCookie[], nowSec: number): boolean {
  if (!Array.isArray(cookies)) return false
  const eligible = cookies.filter(cookie => cookie && typeof cookie.domain === 'string' && isYoutubeCookieDomainAllowed(cookie.domain))
  const validValue = (cookie: PluginBrowserCookie) => cookie.value.length > 0 && cookie.value.length <= 32_768
    && !/[\x00-\x20\x7f;]/.test(cookie.value) && !/^(null|undefined)$/i.test(cookie.value)
  const fields = new Map(
    selectCookiesForUrl(eligible, new URL('https://www.youtube.com/'), nowSec)
      .filter(validValue)
      .map(cookie => [cookie.name, cookie.value]),
  )
  return fields.has('LOGIN_INFO') && ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'].some(key => fields.has(key))
}

function parseCookieHeaderIntoMemory(header: string): PluginBrowserCookie[] {
  const cookies: PluginBrowserCookie[] = []
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name || !value || /[\x00-\x20\x7f;]/.test(name) || /[\x00-\x1f\x7f;]/.test(value)) continue
    cookies.push({
      name,
      value,
      domain: '.youtube.com',
      hostOnly: false,
      path: '/',
      secure: true,
      session: true,
    })
  }
  return cookies
}

function applyInMemorySetCookies(
  cookies: PluginBrowserCookie[],
  setCookieHeaders: readonly string[],
  requestUrl: URL,
  nowSec: number,
): void {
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

    const matchKey = (cookie: PluginBrowserCookie) =>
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
    const next: PluginBrowserCookie = {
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

export function buildYoutubeSapisidAuthHeader(
  cookies: readonly PluginBrowserCookie[],
  targetUrl: URL,
  nowMs: number,
): string | null {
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
    const fallback = p3 ?? p1!
    parts.unshift(`SAPISIDHASH ${nowSec}_${digest(fallback)}`)
  }
  return parts.join(' ')
}

function extractResponseSetCookies(response: PluginNetResponse): string[] {
  if (Array.isArray(response.setCookies) && response.setCookies.length > 0) {
    return [...response.setCookies]
  }
  const raw = response.headers['set-cookie']
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split('\n').map(line => line.trim()).filter(Boolean)
  }
  return []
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

function extractChannelsFromContainer(root: unknown): {
  items: PluginPlatformFollowingChannel[]
  continuation: string | null
} {
  const items: PluginPlatformFollowingChannel[] = []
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
        const title = extractYoutubeText(channelNode.title, 100) || handle || rawId
        const description = extractYoutubeText(channelNode.descriptionSnippet, 200)
        const thumbs = asRecord(channelNode.thumbnail).thumbnails
        const rawThumb = Array.isArray(thumbs) && thumbs.length > 0 ? cleanText(asRecord(thumbs[thumbs.length - 1]).url, 2048) : ''
        const rawAvatarUrl = sanitizeYouTubeImageUrl(rawThumb)
        items.push({
          id: rawId,
          platform: YOUTUBE_PLATFORM_ID,
          input: `https://www.youtube.com/channel/${rawId}/live`,
          roomId: handle || rawId,
          nickname: title,
          title: description,
          rawAvatarUrl,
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

export async function getYouTubeFollowingStatus(
  deps: Pick<YouTubeFollowingDeps, 'auth'>,
  signal?: AbortSignal,
): Promise<PluginPlatformFollowingSourceStatus> {
  assertNotAborted(signal)
  const st = await deps.auth?.getStatus(YOUTUBE_PLATFORM_ID).catch(() => null)
  return {
    platform: YOUTUBE_PLATFORM_ID,
    loggedIn: Boolean(st?.loggedIn),
    busy: Boolean(st?.busy),
    feedScope: 'all',
    supportsLiveStatus: false,
    ...(st?.nickname ? { accountLabel: st.nickname } : {}),
  }
}

export async function readYouTubeFollowing(
  deps: YouTubeFollowingDeps,
  parentSignal?: AbortSignal,
): Promise<PluginPlatformFollowingReadResult> {
  const now = deps.now ?? Date.now
  const maxPages = deps.maxPages ?? MAX_YOUTUBE_PAGES
  const maxChannels = deps.maxChannels ?? MAX_FOLLOWING_CHANNELS
  const overallTimeoutMs = deps.overallTimeoutMs ?? OVERALL_TIMEOUT_MS
  const pageTimeoutMs = deps.pageTimeoutMs ?? PAGE_TIMEOUT_MS

  const overall = combineSignals(parentSignal, overallTimeoutMs)
  try {
    const initialStatus = await checkAuthStatus(deps.auth, undefined, parentSignal)
    const startRevision = initialStatus?.revision
    if (initialStatus && !initialStatus.loggedIn) {
      throw new YouTubeFollowingError('following-login-required')
    }

    // Acquire a read-only in-memory cookie snapshot (never persisted or returned).
    let cookies: PluginBrowserCookie[] | null = null
    const rawCreds = await deps.auth?.getPlatformCredentials<PluginBrowserCookie[]>(YOUTUBE_PLATFORM_ID, 'read-only-cookies').catch(() => null)
    if (Array.isArray(rawCreds) && rawCreds.length > 0) {
      cookies = rawCreds.map(cookie => ({ ...cookie }))
    } else {
      const header = await deps.auth?.getCookieHeader(YOUTUBE_PLATFORM_ID, YOUTUBE_CHANNELS_URL).catch(() => null)
      if (typeof header === 'string' && header.trim()) {
        cookies = parseCookieHeaderIntoMemory(header)
      }
    }

    await checkAuthStatus(deps.auth, startRevision, parentSignal)
    if (overall.timedOut()) throw new YouTubeFollowingError('following-unavailable')

    if (!cookies || !hasYoutubeAuthCookies(cookies, now() / 1000)) {
      throw new YouTubeFollowingError('following-login-required')
    }

    const channelsUrl = new URL(YOUTUBE_CHANNELS_URL)
    const firstHeader = scopedYoutubeCookieHeader(cookies, channelsUrl, now() / 1000)
    if (!firstHeader) throw new YouTubeFollowingError('following-login-required')

    const page1Signal = combineSignals(overall.signal, pageTimeoutMs)
    let html: string
    try {
      const response = await deps.net.request({
        url: channelsUrl.href,
        method: 'GET',
        platform: YOUTUBE_PLATFORM_ID,
        networkPurpose: 'api',
        authPlatform: YOUTUBE_PLATFORM_ID,
        ...(startRevision !== undefined ? { authEpoch: startRevision } : {}),
        redirect: 'manual',
        timeoutMs: pageTimeoutMs,
        maxBytes: MAX_YOUTUBE_HTML_BYTES,
        headers: {
          Accept: 'text/html',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': YOUTUBE_USER_AGENT,
          Cookie: firstHeader,
        },
      }, page1Signal.signal)

      const setCookies = extractResponseSetCookies(response)
      if (setCookies.length > 0) {
        applyInMemorySetCookies(cookies, setCookies, channelsUrl, Math.floor(now() / 1000))
      }
      if (response.status === 401 || response.status === 302 || response.status === 303) {
        throw new YouTubeFollowingError('following-login-required')
      }
      if (response.status === 429) {
        throw new YouTubeFollowingError('following-rate-limited')
      }
      if (!response.ok) {
        throw new YouTubeFollowingError('following-unavailable')
      }
      html = response.bodyText
    } catch (error) {
      if (parentSignal?.aborted) throw new YouTubeFollowingError('cancelled')
      const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
      if (rawCode === 'auth-changed') throw new YouTubeFollowingError('account-changed')
      if (error instanceof YouTubeFollowingError && error.code !== 'cancelled') throw error
      throw new YouTubeFollowingError('following-unavailable')
    } finally {
      page1Signal.cleanup()
    }

    await checkAuthStatus(deps.auth, startRevision, parentSignal)
    const ytcfg = extractYoutubeConfig(html)
    if (ytcfg.LOGGED_IN === false || !hasYoutubeAuthCookies(cookies, now() / 1000)) {
      throw new YouTubeFollowingError('following-login-required')
    }
    if (ytcfg.LOGGED_IN !== true) {
      throw new YouTubeFollowingError('following-invalid-data')
    }

    const initialData = extractYoutubeInitialData(html)
    if (!initialData) throw new YouTubeFollowingError('following-invalid-data')
    const container = locateYoutubeSubscriptionsContainer(initialData)
    if (!container) throw new YouTubeFollowingError('following-invalid-data')

    const seen = new Set<string>()
    const channels: PluginPlatformFollowingChannel[] = []
    let coverage: PluginFollowingCoverage = 'all-pages'
    let notice: string | null = 'YouTube 订阅列表导入频道地址，收藏后将自动检测开播状态'

    const appendChannels = (incoming: PluginPlatformFollowingChannel[]): boolean => {
      for (const item of incoming) {
        if (seen.has(item.id)) continue
        if (channels.length >= maxChannels) {
          coverage = 'partial'
          notice = `YouTube 订阅频道超过单次读取上限（${maxChannels} 个），已显示前 ${maxChannels} 个频道`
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

    for (let page = 2; page <= maxPages && continuation && coverage === 'all-pages'; page++) {
      if (overall.timedOut()) {
        coverage = 'partial'
        notice = '读取 YouTube 订阅列表超时，已返回已读取的部分订阅频道'
        break
      }
      if (seenTokens.has(continuation)) {
        coverage = 'partial'
        notice = 'YouTube 分页令牌重复，已返回已读取的部分订阅频道'
        break
      }
      seenTokens.add(continuation)
      await checkAuthStatus(deps.auth, startRevision, parentSignal)
      if (!clientVersion) {
        coverage = 'partial'
        notice = '缺少续页客户端上下文，已返回首页订阅频道'
        break
      }
      if (!hasYoutubeAuthCookies(cookies, now() / 1000)) {
        throw new YouTubeFollowingError('following-login-required')
      }

      const browseUrl = new URL(YOUTUBE_BROWSE_URL)
      const authHeader = buildYoutubeSapisidAuthHeader(cookies, browseUrl, now())
      const cookieHeader = scopedYoutubeCookieHeader(cookies, browseUrl, now() / 1000)
      if (!authHeader || !cookieHeader) {
        throw new YouTubeFollowingError('following-login-required')
      }

      const pageSignal = combineSignals(overall.signal, pageTimeoutMs)
      let browseJson: Record<string, unknown>
      try {
        const response = await deps.net.request({
          url: browseUrl.href,
          method: 'POST',
          platform: YOUTUBE_PLATFORM_ID,
          networkPurpose: 'api',
          authPlatform: YOUTUBE_PLATFORM_ID,
          ...(startRevision !== undefined ? { authEpoch: startRevision } : {}),
          redirect: 'manual',
          timeoutMs: pageTimeoutMs,
          maxBytes: MAX_YOUTUBE_JSON_BYTES,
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
            'User-Agent': YOUTUBE_USER_AGENT,
            Cookie: cookieHeader,
          },
          body: JSON.stringify({
            context: innertubeContext,
            continuation,
          }),
        }, pageSignal.signal)

        const setCookies = extractResponseSetCookies(response)
        if (setCookies.length > 0) {
          applyInMemorySetCookies(cookies, setCookies, browseUrl, Math.floor(now() / 1000))
        }
        if (!hasYoutubeAuthCookies(cookies, now() / 1000)) {
          throw new YouTubeFollowingError('following-login-required')
        }
        if (response.status === 401 || response.status === 403) {
          throw new YouTubeFollowingError('following-login-required')
        }
        if (response.status === 429) {
          throw new YouTubeFollowingError('following-rate-limited')
        }
        if (!response.ok) {
          coverage = 'partial'
          notice = '后续 YouTube 订阅页读取失败，已返回已读取的部分订阅频道'
          break
        }
        try {
          browseJson = asRecord(JSON.parse(response.bodyText))
        } catch {
          throw new YouTubeFollowingError('following-invalid-data')
        }
      } catch (error) {
        if (parentSignal?.aborted) throw new YouTubeFollowingError('cancelled')
        const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
        if (rawCode === 'auth-changed') throw new YouTubeFollowingError('account-changed')
        if (error instanceof YouTubeFollowingError && [
          'following-login-required',
          'following-rate-limited',
          'account-busy',
          'account-changed',
        ].includes(error.code)) {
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

      await checkAuthStatus(deps.auth, startRevision, parentSignal)
      const continuationItems = locateYoutubeContinuationItems(browseJson)
      if (!continuationItems) {
        coverage = 'partial'
        notice = '后续 YouTube 订阅页结构异常，已返回已读取的部分订阅频道'
        break
      }
      const parsedPage = extractChannelsFromContainer(continuationItems)
      if (!appendChannels(parsedPage.items)) break
      continuation = parsedPage.continuation
      if (page === maxPages && continuation) {
        coverage = 'partial'
        notice = `YouTube 订阅页数超过单次读取上限，已返回前 ${maxPages} 页`
        break
      }
    }

    await checkAuthStatus(deps.auth, startRevision, parentSignal)
    return {
      platform: YOUTUBE_PLATFORM_ID,
      checkedAt: now(),
      coverage,
      feedScope: 'all',
      supportsLiveStatus: false,
      channels,
      notice,
    }
  } finally {
    overall.cleanup()
  }
}
