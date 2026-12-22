/**
 * YouTube live chat client and session manager for the standalone YouTube plugin.
 *
 * Supports:
 * 1. InnerTube watch-page bootstrap + `youtubei/v1/live_chat/get_live_chat` continuation polling
 *    via `ctx.net.request` (`networkPurpose: 'api'`), with emoji/SuperChat/membership/badge parsing,
 *    exponential reconnect/backoff, bounded LRU deduplication, and strict `AbortController` +
 *    timer cleanup on `closeSession`.
 * 2. Complete ported Data API v3 `readYouTubeLiveChat` reader backed by `ctx.net.request`
 *    for full parity with `server/platforms/youtubeChat.ts`.
 */

import type {
  PluginDanmakuSessionEmitter,
  PluginDanmakuSessionRequest,
  PluginNetRequest,
  PluginNetResponse,
} from '../../../../packages/plugin-sdk'
import {
  asArray,
  asRecord,
  extractYoutubeConfig,
  extractYoutubeInitialData,
  MAX_YOUTUBE_HTML_BYTES,
  MAX_YOUTUBE_JSON_BYTES,
  YOUTUBE_CLIENT_VERSION,
  YOUTUBE_ORIGIN,
  YOUTUBE_PLATFORM_ID,
  YOUTUBE_REFERER,
  YOUTUBE_USER_AGENT,
} from './constants'
import {
  parseInnertubeChatActions,
  youtubeChannelId,
  YouTubeChatReplay,
  youtubeOpaqueId,
  youtubeRecord,
  youtubeTimestamp,
  youtubeVideoId,
  type YouTubeChatEvent,
  type YouTubeChatIdentity,
  type YouTubeVideoTarget,
} from './chatEvents'
import { extractVideoIdFromUrl, parseYouTubeTarget } from './urlParser'

const INNERTUBE_LIVE_CHAT_URL = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?prettyPrint=false'
const DATA_API_BASE = 'https://www.googleapis.com/youtube/v3/'
const REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_POLL_INTERVAL_MS = 3_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 30_000
const FALLBACK_POLL_INTERVAL_MS = 10_000
const VIDEO_REVALIDATE_INTERVAL_MS = 60_000
const MAX_RETRIES = 4
const MAX_INNERTUBE_RETRIES = 5
const MAX_TIMER_MS = 2_147_483_647
const MAX_SEEN_IDS = 8_192
const API_KEY_RE = /^[A-Za-z0-9_-]{10,128}$/

export interface YouTubeChatNetDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly minPollIntervalMs?: number
  readonly maxRetries?: number
}

export interface WatchBootstrapResult {
  readonly continuation: string
  readonly apiKey?: string
  readonly context: Record<string, unknown>
  readonly videoId?: string
  readonly visitorData?: string
  readonly initialActions?: unknown[]
}

/** Cancellable sleep tied strictly to `signal` with immediate `clearTimeout` cleanup on abort. */
export function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  const clamped = Math.max(0, Math.min(Math.trunc(ms), MAX_TIMER_MS))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, clamped)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function readContinuationEntry(raw: unknown): { readonly continuation: string; readonly timeoutMs?: number } | null {
  const rec = asRecord(raw)
  const data = asRecord(
    rec.invalidationContinuationData
    ?? rec.timedContinuationData
    ?? rec.reloadContinuationData
    ?? rec.liveChatReplayContinuationData
    ?? rec.playerSeekContinuationData,
  )
  const token = youtubeOpaqueId(data.continuation)
  if (!token) return null
  const rawTimeout = data.timeoutMs
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.ceil(rawTimeout)
    : undefined
  return { continuation: token, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }
}

/** Extract continuation token & optional poll interval from a `continuations` array. */
export function extractLiveChatContinuation(rawContinuations: unknown): { readonly continuation: string; readonly timeoutMs?: number } | null {
  for (const item of asArray(rawContinuations)) {
    const parsed = readContinuationEntry(item)
    if (parsed) return parsed
  }
  return null
}

/** Build a safe default InnerTube WEB client context from `ytcfg` or fallback defaults. */
function buildInnertubeContext(ytcfg: Record<string, unknown>): {
  readonly context: Record<string, unknown>
  readonly apiKey?: string
  readonly visitorData?: string
} {
  const cfgContext = asRecord(ytcfg.INNERTUBE_CONTEXT)
  const cfgClient = asRecord(cfgContext.client)
  const clientVersion = typeof cfgClient.clientVersion === 'string' && cfgClient.clientVersion
    ? cfgClient.clientVersion
    : typeof ytcfg.INNERTUBE_CLIENT_VERSION === 'string' && ytcfg.INNERTUBE_CLIENT_VERSION
      ? ytcfg.INNERTUBE_CLIENT_VERSION
      : YOUTUBE_CLIENT_VERSION
  const visitorData = typeof cfgClient.visitorData === 'string' && cfgClient.visitorData
    ? cfgClient.visitorData
    : typeof ytcfg.VISITOR_DATA === 'string' && ytcfg.VISITOR_DATA
      ? ytcfg.VISITOR_DATA
      : undefined
  const rawKey = typeof ytcfg.INNERTUBE_API_KEY === 'string' ? ytcfg.INNERTUBE_API_KEY.trim() : ''
  const apiKey = API_KEY_RE.test(rawKey) ? rawKey : undefined

  const context: Record<string, unknown> = {
    ...cfgContext,
    client: {
      hl: 'zh-CN',
      gl: 'US',
      ...cfgClient,
      clientName: 'WEB',
      clientVersion,
      ...(visitorData ? { visitorData } : {}),
    },
  }
  return { context, ...(apiKey ? { apiKey } : {}), ...(visitorData ? { visitorData } : {}) }
}

/**
 * Parse a YouTube watch page or `live_chat?is_popout=1` HTML response to extract
 * the initial `get_live_chat` continuation token and InnerTube client context.
 */
export function parseWatchPageForLiveChat(html: string, finalUrl?: string): WatchBootstrapResult | null {
  const ytcfg = extractYoutubeConfig(html)
  const initialData = extractYoutubeInitialData(html)
  if (!initialData) return null

  const { context, apiKey, visitorData } = buildInnertubeContext(ytcfg)
  const videoId = youtubeVideoId(asRecord(asRecord(initialData.currentVideoEndpoint).watchEndpoint).videoId)
    ?? (finalUrl ? extractVideoIdFromUrl(finalUrl) ?? undefined : undefined)

  // Case A: Direct popout/live_chat page (`continuationContents.liveChatContinuation`)
  const directContinuation = asRecord(asRecord(initialData.continuationContents).liveChatContinuation)
  if (Object.keys(directContinuation).length > 0) {
    const next = extractLiveChatContinuation(directContinuation.continuations)
    if (next) {
      return {
        continuation: next.continuation,
        ...(apiKey ? { apiKey } : {}),
        context,
        ...(videoId ? { videoId } : {}),
        ...(visitorData ? { visitorData } : {}),
        ...(Array.isArray(directContinuation.actions) ? { initialActions: directContinuation.actions } : {}),
      }
    }
  }

  // Case B: Watch page `contents.twoColumnWatchNextResults.conversationBar.liveChatRenderer`
  const watchResults = asRecord(asRecord(initialData.contents).twoColumnWatchNextResults)
  const liveChat = asRecord(asRecord(watchResults.conversationBar).liveChatRenderer)
  if (Object.keys(liveChat).length === 0) return null

  // Prefer "Live chat" (all messages) sub-menu continuation over "Top chat" when available.
  const subMenuItems = asArray(
    asRecord(asRecord(asRecord(liveChat.header).liveChatHeaderRenderer).viewSelector).sortFilterSubMenuRenderer
      ? asRecord(asRecord(asRecord(asRecord(liveChat.header).liveChatHeaderRenderer).viewSelector).sortFilterSubMenuRenderer).subMenuItems
      : [],
  )
  let preferredToken: string | undefined
  for (const rawSub of subMenuItems) {
    const sub = asRecord(rawSub)
    const title = typeof sub.title === 'string' ? sub.title : ''
    const cont = readContinuationEntry(sub.continuation)
    if (!cont) continue
    if (/live chat|实时聊天|所有消息|all messages/i.test(title)) {
      preferredToken = cont.continuation
      break
    }
  }

  const fallbackCont = extractLiveChatContinuation(liveChat.continuations)
  const continuation = preferredToken ?? fallbackCont?.continuation
  if (!continuation) return null

  return {
    continuation,
    ...(apiKey ? { apiKey } : {}),
    context,
    ...(videoId ? { videoId } : {}),
    ...(visitorData ? { visitorData } : {}),
  }
}

function parseRetryAfterHeader(headers: Readonly<Record<string, string>>, now: number): number | undefined {
  const raw = headers['retry-after']
  if (!raw) return undefined
  if (/^\d+$/.test(raw.trim())) return Number(raw.trim()) * 1000
  const ts = Date.parse(raw)
  return Number.isFinite(ts) ? Math.max(0, ts - now) : undefined
}

interface ActiveChatSession {
  readonly sessionId: string
  readonly room: string
  readonly controller: AbortController
  closed: boolean
}

/**
 * Manages active plugin YouTube live chat sessions with strict `AbortController` teardown.
 */
export class YouTubeChatSessionManager {
  private readonly sessions = new Map<string, ActiveChatSession>()

  constructor(private readonly deps: YouTubeChatNetDeps) {}

  activeSessionCount(): number {
    return this.sessions.size
  }

  openSession(req: PluginDanmakuSessionRequest, emit: PluginDanmakuSessionEmitter): void {
    // Ensure replacing any stale session with the same ID cleans up cleanly first.
    if (this.sessions.has(req.sessionId)) {
      this.closeSession(req.sessionId)
    }

    const target = parseYouTubeTarget(req.room, { allowBareId: true })
    if (!target) {
      emit.state('closed', '无效的 YouTube 直播间标识')
      return
    }

    const controller = new AbortController()
    const externalRoom = `youtube:${target.roomId}`
    const session: ActiveChatSession = {
      sessionId: req.sessionId,
      room: externalRoom,
      controller,
      closed: false,
    }
    this.sessions.set(req.sessionId, session)

    void this.runSessionLoop(session, target.canonicalUrl, target.videoId, emit)
      .catch(() => {
        if (!session.closed && !controller.signal.aborted) {
          this.finishSession(session, emit, 'closed', 'YouTube 直播聊天连接异常中断')
        }
      })
  }

  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.sessions.delete(sessionId)
    session.closed = true
    session.controller.abort()
  }

  closeAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.closeSession(sessionId)
    }
  }

  private finishSession(
    session: ActiveChatSession,
    emit: PluginDanmakuSessionEmitter,
    state: 'closed',
    detail?: string,
  ): void {
    if (session.closed || session.controller.signal.aborted) return
    session.closed = true
    this.sessions.delete(session.sessionId)
    emit.state(state, detail)
  }

  private async bootstrapWatchPage(
    bootstrapUrl: string,
    explicitVideoId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ ok: true; data: WatchBootstrapResult } | { ok: false; retryable: boolean; detail: string }> {
    const headers = {
      'User-Agent': YOUTUBE_USER_AGENT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html',
      Referer: YOUTUBE_REFERER,
    }
    const watchRes = await this.deps.net.request({
      url: bootstrapUrl,
      method: 'GET',
      platform: YOUTUBE_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'follow',
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_YOUTUBE_HTML_BYTES,
      headers,
    }, signal)

    if (signal.aborted) return { ok: false, retryable: false, detail: '已取消' }
    if (watchRes.status === 403) return { ok: false, retryable: false, detail: '无法访问该 YouTube 直播聊天' }
    if (watchRes.status === 429 || watchRes.status >= 500 || watchRes.status === 408) {
      return { ok: false, retryable: true, detail: 'YouTube 聊天页面暂不可达，正在重试' }
    }
    if (!watchRes.ok) {
      return { ok: false, retryable: false, detail: '无法读取 YouTube 直播页面' }
    }

    const fromWatch = parseWatchPageForLiveChat(watchRes.bodyText, watchRes.url)
    if (fromWatch) {
      return { ok: true, data: fromWatch }
    }

    // Fallback: try popout live_chat page when we know the video ID.
    const videoId = explicitVideoId ?? extractVideoIdFromUrl(watchRes.url)
    if (!videoId) {
      return { ok: false, retryable: false, detail: '这场 YouTube 直播暂无可用聊天' }
    }

    const popoutRes = await this.deps.net.request({
      url: `https://www.youtube.com/live_chat?is_popout=1&v=${videoId}`,
      method: 'GET',
      platform: YOUTUBE_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'follow',
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_YOUTUBE_HTML_BYTES,
      headers,
    }, signal)

    if (signal.aborted) return { ok: false, retryable: false, detail: '已取消' }
    if (popoutRes.status === 429 || popoutRes.status >= 500 || popoutRes.status === 408) {
      return { ok: false, retryable: true, detail: 'YouTube 聊天室暂不可达，正在重试' }
    }
    if (!popoutRes.ok) {
      return { ok: false, retryable: false, detail: '这场 YouTube 直播暂无可用聊天' }
    }

    const fromPopout = parseWatchPageForLiveChat(popoutRes.bodyText, popoutRes.url)
    if (!fromPopout) {
      return { ok: false, retryable: false, detail: '这场 YouTube 直播已关闭聊天或暂未开启聊天' }
    }
    return { ok: true, data: fromPopout }
  }

  private async runSessionLoop(
    session: ActiveChatSession,
    bootstrapUrl: string,
    explicitVideoId: string | undefined,
    emit: PluginDanmakuSessionEmitter,
  ): Promise<void> {
    const signal = session.controller.signal
    const now = this.deps.now ?? Date.now
    const wait = this.deps.wait ?? abortableWait
    const minInterval = this.deps.minPollIntervalMs ?? MIN_POLL_INTERVAL_MS
    const maxRetries = this.deps.maxRetries ?? MAX_INNERTUBE_RETRIES
    const seenIds = new Set<string>()
    let connected = false
    let inReconnectingState = false

    const rememberId = (id: string): boolean => {
      if (seenIds.has(id)) return false
      if (seenIds.size >= MAX_SEEN_IDS) {
        const oldest = seenIds.values().next().value
        if (oldest !== undefined) seenIds.delete(oldest)
      }
      seenIds.add(id)
      return true
    }

    const pause = async (ms: number): Promise<boolean> => {
      if (session.closed || signal.aborted) return false
      try {
        await wait(ms, signal)
      } catch {
        return false
      }
      return !session.closed && !signal.aborted
    }

    const dispatchActions = (rawActions: unknown): boolean => {
      const parsed = parseInnertubeChatActions(rawActions, session.room, now())
      for (const message of parsed.messages) {
        if (session.closed || signal.aborted) return true
        if (!rememberId(message.id)) continue
        emit.message(message as unknown as Record<string, unknown>)
      }
      for (const sig of parsed.signals) {
        if (session.closed || signal.aborted) return true
        emit.signal(sig as unknown as Record<string, unknown>)
      }
      return parsed.ended
    }

    if (session.closed || signal.aborted) return
    emit.state('connecting')

    let bootstrap: WatchBootstrapResult | null = null
    let retries = 0

    while (!session.closed && !signal.aborted && !bootstrap) {
      try {
        const bootRes = await this.bootstrapWatchPage(bootstrapUrl, explicitVideoId, signal)
        if (session.closed || signal.aborted) return
        if (bootRes.ok) {
          bootstrap = bootRes.data
          break
        }
        if (!bootRes.retryable || retries >= maxRetries) {
          this.finishSession(session, emit, 'closed', bootRes.detail)
          return
        }
        retries++
        inReconnectingState = true
        emit.state('reconnecting', bootRes.detail)
        if (!await pause(Math.min(2_000 * 2 ** (retries - 1), MAX_POLL_INTERVAL_MS))) return
      } catch {
        if (session.closed || signal.aborted) return
        if (retries >= maxRetries) {
          this.finishSession(session, emit, 'closed', '无法连接 YouTube 直播聊天')
          return
        }
        retries++
        inReconnectingState = true
        emit.state('reconnecting', '正在重新连接 YouTube 直播聊天…')
        if (!await pause(Math.min(2_000 * 2 ** (retries - 1), MAX_POLL_INTERVAL_MS))) return
      }
    }

    if (!bootstrap || session.closed || signal.aborted) return

    // Emit any initial actions present on popout bootstrap immediately.
    if (bootstrap.initialActions && bootstrap.initialActions.length > 0) {
      connected = true
      inReconnectingState = false
      emit.state('connected')
      if (dispatchActions(bootstrap.initialActions)) {
        this.finishSession(session, emit, 'closed', '这场 YouTube 直播聊天已结束')
        return
      }
    }

    let continuation = bootstrap.continuation
    let apiContext = bootstrap.context
    let apiKey = bootstrap.apiKey
    let visitorData = bootstrap.visitorData
    let rebootstrapped = false
    retries = 0

    while (!session.closed && !signal.aborted) {
      const endpoint = apiKey ? `${INNERTUBE_LIVE_CHAT_URL}&key=${encodeURIComponent(apiKey)}` : INNERTUBE_LIVE_CHAT_URL
      let pollRes: PluginNetResponse
      try {
        pollRes = await this.deps.net.request({
          url: endpoint,
          method: 'POST',
          platform: YOUTUBE_PLATFORM_ID,
          networkPurpose: 'api',
          redirect: 'manual',
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: MAX_YOUTUBE_JSON_BYTES,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Origin: YOUTUBE_ORIGIN,
            Referer: YOUTUBE_REFERER,
            'User-Agent': YOUTUBE_USER_AGENT,
            ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
          },
          body: JSON.stringify({
            context: apiContext,
            continuation,
          }),
        }, signal)
      } catch {
        if (session.closed || signal.aborted) return
        if (retries >= maxRetries) {
          this.finishSession(session, emit, 'closed', 'YouTube 直播聊天连接已断开')
          return
        }
        retries++
        inReconnectingState = true
        emit.state('reconnecting', 'YouTube 直播聊天网络波动，正在重试…')
        if (!await pause(Math.min(2_000 * 2 ** (retries - 1), MAX_POLL_INTERVAL_MS))) return
        continue
      }

      if (session.closed || signal.aborted) return

      if (pollRes.status === 403) {
        this.finishSession(session, emit, 'closed', '无法继续读取该 YouTube 直播聊天')
        return
      }

      if (pollRes.status === 400 || pollRes.status === 404) {
        // Continuation token may have expired; re-bootstrap once before failing.
        if (!rebootstrapped) {
          rebootstrapped = true
          inReconnectingState = true
          emit.state('reconnecting', '正在刷新 YouTube 直播聊天会话…')
          try {
            const refreshed = await this.bootstrapWatchPage(bootstrapUrl, explicitVideoId, signal)
            if (session.closed || signal.aborted) return
            if (refreshed.ok) {
              continuation = refreshed.data.continuation
              apiContext = refreshed.data.context
              apiKey = refreshed.data.apiKey
              visitorData = refreshed.data.visitorData
              retries = 0
              continue
            }
          } catch {
            // Fall through to termination/retry handling.
          }
        }
        this.finishSession(session, emit, 'closed', '这场 YouTube 直播聊天已结束或不可用')
        return
      }

      if (pollRes.status === 429 || pollRes.status >= 500 || pollRes.status === 408 || !pollRes.ok) {
        if (retries >= maxRetries) {
          this.finishSession(session, emit, 'closed', pollRes.status === 429 ? 'YouTube 聊天请求过于频繁' : '暂时无法读取 YouTube 直播聊天')
          return
        }
        retries++
        inReconnectingState = true
        const retryAfter = parseRetryAfterHeader(pollRes.headers, now()) ?? 0
        const delay = Math.min(Math.max(retryAfter, 2_000 * 2 ** (retries - 1)), MAX_POLL_INTERVAL_MS)
        emit.state('reconnecting', 'YouTube 直播聊天正在重试…')
        if (!await pause(delay)) return
        continue
      }

      let payload: Record<string, unknown>
      try {
        payload = asRecord(JSON.parse(pollRes.bodyText))
      } catch {
        if (retries >= maxRetries) {
          this.finishSession(session, emit, 'closed', 'YouTube 直播聊天返回数据异常')
          return
        }
        retries++
        inReconnectingState = true
        emit.state('reconnecting', 'YouTube 直播聊天返回异常，正在重试…')
        if (!await pause(Math.min(2_000 * 2 ** (retries - 1), MAX_POLL_INTERVAL_MS))) return
        continue
      }

      const liveChatCont = asRecord(asRecord(payload.continuationContents).liveChatContinuation)
      if (!connected || inReconnectingState) {
        connected = true
        inReconnectingState = false
        emit.state('connected')
      }
      retries = 0
      rebootstrapped = false

      const endedByAction = dispatchActions(liveChatCont.actions)
      if (endedByAction) {
        this.finishSession(session, emit, 'closed', '这场 YouTube 直播聊天已结束')
        return
      }

      const nextCont = extractLiveChatContinuation(liveChatCont.continuations)
      if (!nextCont) {
        emit.signal({
          platform: YOUTUBE_PLATFORM_ID,
          kind: 'chat-ended',
          room: session.room,
          receivedAt: now(),
        })
        this.finishSession(session, emit, 'closed', '这场 YouTube 直播聊天已结束')
        return
      }

      continuation = nextCont.continuation
      const pollDelay = nextCont.timeoutMs !== undefined
        ? Math.max(minInterval, Math.min(nextCont.timeoutMs, MAX_POLL_INTERVAL_MS))
        : Math.max(minInterval, DEFAULT_POLL_INTERVAL_MS)
      if (!await pause(pollDelay)) return
    }
  }
}

// ---------------------------------------------------------------------------
// Ported Official Data API v3 Live Chat Reader (parity with server/platforms/youtubeChat.ts)
// ---------------------------------------------------------------------------

export const YOUTUBE_CHAT_STATUS_TEXT = {
  connecting: '正在读取 YouTube 直播聊天.',
  connected: 'YouTube 直播聊天已连接.',
  reconnecting: 'YouTube 直播聊天正在重试.',
  'authorization-required': '需要当前账号单独授权 YouTube 聊天读取.',
  'credentials-unavailable': 'YouTube 聊天 API 凭据不可用.',
  'credentials-expired': 'YouTube 聊天授权已失效, 请重新授权.',
  'permission-denied': '当前授权无法读取该 YouTube 直播聊天.',
  'video-unavailable': 'YouTube 未返回当前直播视频, 或视频与已解析片源不符.',
  'chat-unavailable': 'YouTube 未返回当前场次可用的直播聊天.',
  'chat-disabled': '这场 YouTube 直播已禁用聊天.',
  ended: '这场 YouTube 直播聊天已结束.',
  'quota-exhausted': 'YouTube Data API 配额已用尽.',
  'rate-limited': 'YouTube 聊天 API 暂时限制请求频率.',
  'upstream-error': '暂时无法读取 YouTube 直播聊天.',
} as const

export type YouTubeChatStatusCode = keyof typeof YOUTUBE_CHAT_STATUS_TEXT
export type YouTubeChatStatus = {
  code: YouTubeChatStatusCode
  accountRef: string | null
  target: YouTubeVideoTarget
  identity?: YouTubeChatIdentity
  historyGapPossible: boolean
}

export const YOUTUBE_CHAT_WRITE_CAPABILITIES = {
  postMessage: 'unsupported',
  retractOwnMessage: 'unsupported',
  deleteMessage: 'unsupported',
  moderate: 'unsupported',
  vote: 'unsupported',
  subscribe: 'unsupported',
  joinMembership: 'unsupported',
  purchaseSuperChat: 'unsupported',
  purchaseSuperSticker: 'unsupported',
  giftMembership: 'unsupported',
  sendJewelsGift: 'unsupported',
} as const

export type YouTubeChatReadOptions = {
  target: YouTubeVideoTarget
  accountRef: string | null
  grant?: Readonly<{ accountRef: string; accessToken: string }> | null
  signal: AbortSignal
  onStatus: (status: YouTubeChatStatus) => void
  onEvent: (event: YouTubeChatEvent) => void
  hl?: string
  net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  now?: () => number
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

export function youtubeVideoTarget(stream: { platform?: string; channel?: string; sourceRoom?: string } | null): YouTubeVideoTarget | null {
  if (stream?.platform !== 'youtube') return null
  const videoId = youtubeVideoId(stream.channel)
  return videoId ? { videoId, channelId: youtubeChannelId(stream.sourceRoom) } : null
}

type RetryableCode = 'rate-limited' | 'upstream-error'
type RequestFailure = {
  failure: YouTubeChatStatusCode
  retry?: RetryableCode
  retryAfterMs?: number
  invalidCursor?: boolean
}
type ApiResult = { value: Record<string, unknown> } | RequestFailure
type LiveVideoChat = { identity: YouTubeChatIdentity; broadcastStartedAt?: number }

function classifyDataApiError(response: PluginNetResponse, value: Record<string, unknown>, now: number): RequestFailure {
  const error = youtubeRecord(value.error)
  const reasons = new Set<string>()
  for (const field of [error.errors, error.details]) {
    if (!Array.isArray(field)) continue
    for (const item of field) {
      const reason = youtubeRecord(item).reason
      if (typeof reason === 'string') reasons.add(reason)
    }
  }
  if (reasons.has('liveChatDisabled')) return { failure: 'chat-disabled' }
  if (reasons.has('liveChatEnded')) return { failure: 'ended' }
  if (reasons.has('liveChatNotFound')) return { failure: 'chat-unavailable' }
  if (reasons.has('invalidPageToken')) return { failure: 'upstream-error', invalidCursor: true }
  if (reasons.has('quotaExceeded') || reasons.has('dailyLimitExceeded') || reasons.has('QUOTA_EXCEEDED')) return { failure: 'quota-exhausted' }
  if (reasons.has('accessNotConfigured') || reasons.has('SERVICE_DISABLED') || reasons.has('PROJECT_DENIED')) return { failure: 'credentials-unavailable' }
  if (response.status === 401) return { failure: 'credentials-expired' }
  const retryAfter = parseRetryAfterHeader(response.headers, now)
  if (response.status === 429 || reasons.has('rateLimitExceeded') || reasons.has('userRateLimitExceeded')) {
    return { failure: 'rate-limited', retry: 'rate-limited', retryAfterMs: retryAfter }
  }
  if (response.status >= 500 || response.status === 408) {
    return { failure: 'upstream-error', retry: 'upstream-error', retryAfterMs: retryAfter }
  }
  if (response.status === 403) return { failure: 'permission-denied' }
  if (response.status === 404) return { failure: 'chat-unavailable' }
  return { failure: 'upstream-error' }
}

function videoChat(value: Record<string, unknown>, target: YouTubeVideoTarget): LiveVideoChat | RequestFailure {
  if (!Array.isArray(value.items)) return { failure: 'upstream-error' }
  const item = value.items.map(youtubeRecord).find(row => row.id === target.videoId)
  const channelId = youtubeChannelId(youtubeRecord(item?.snippet).channelId)
  if (!item || !channelId || (target.channelId && channelId !== target.channelId)) return { failure: 'video-unavailable' }
  const details = youtubeRecord(item.liveStreamingDetails)
  if (youtubeTimestamp(details.actualEndTime) !== undefined) return { failure: 'ended' }
  const liveChatId = youtubeOpaqueId(details.activeLiveChatId)
  return liveChatId
    ? { identity: { videoId: target.videoId, channelId, liveChatId }, broadcastStartedAt: youtubeTimestamp(details.actualStartTime) }
    : { failure: 'chat-unavailable' }
}

function pollInterval(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1000, Math.ceil(value))
    : FALLBACK_POLL_INTERVAL_MS
}

export async function readYouTubeLiveChat(options: YouTubeChatReadOptions): Promise<void> {
  const { accountRef, signal, grant, onStatus, onEvent, net } = options
  const target = { ...options.target }
  const now = options.now ?? Date.now
  const wait = options.wait ?? abortableWait
  let video: LiveVideoChat | undefined
  let historyGapPossible = false
  let status: YouTubeChatStatus | undefined
  const publish = (code: YouTubeChatStatusCode) => {
    if (!signal.aborted && (code !== status?.code || historyGapPossible !== status.historyGapPossible)) {
      status = { code, accountRef, target, identity: video?.identity, historyGapPossible }
      onStatus(status)
    }
  }
  if (signal.aborted) return
  if (!youtubeVideoId(target.videoId) || (target.channelId !== undefined && !youtubeChannelId(target.channelId))) {
    return publish('video-unavailable')
  }
  if (grant === undefined) return publish('credentials-unavailable')
  if (!accountRef || !grant || grant.accountRef !== accountRef) return publish('authorization-required')
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(grant.accessToken)) return publish('credentials-unavailable')
  const accessToken = grant.accessToken

  async function request(route: 'videos' | 'liveChat/messages', query: Record<string, string>): Promise<ApiResult> {
    const url = new URL(route, DATA_API_BASE)
    url.search = new URLSearchParams(query).toString()
    try {
      const response = await net.request({
        url: url.href,
        method: 'GET',
        platform: YOUTUBE_PLATFORM_ID,
        networkPurpose: 'api',
        redirect: 'manual',
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxBytes: MAX_YOUTUBE_JSON_BYTES,
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      }, signal)
      let parsed: unknown = undefined
      if (response.bodyText) {
        try { parsed = JSON.parse(response.bodyText) } catch { parsed = undefined }
      }
      if (!response.ok) return classifyDataApiError(response, youtubeRecord(parsed), now())
      return { value: youtubeRecord(parsed) }
    } catch {
      return { failure: 'upstream-error', retry: 'upstream-error' }
    }
  }

  async function pause(ms: number): Promise<boolean> {
    if (signal.aborted) return false
    try { await wait(ms, signal) } catch (error) { if (!signal.aborted) throw error }
    return !signal.aborted
  }

  let retries = 0
  async function retry(result: RequestFailure, minimumDelay = 0): Promise<boolean> {
    const delay = Math.max(minimumDelay, result.retryAfterMs ?? 0, 2_000 * 2 ** retries)
    if (!result.retry || retries >= MAX_RETRIES || delay > MAX_TIMER_MS) {
      publish(result.failure)
      return false
    }
    retries++
    publish('reconnecting')
    return pause(delay)
  }

  async function resolveVideo(): Promise<LiveVideoChat | RequestFailure> {
    const result = await request('videos', {
      part: 'snippet,liveStreamingDetails',
      id: target.videoId,
      fields: 'items(id,snippet/channelId,liveStreamingDetails(activeLiveChatId,actualStartTime,actualEndTime))',
    })
    return 'failure' in result ? result : videoChat(result.value, target)
  }

  let lastVideoCheckAt = now()
  publish('connecting')
  while (!signal.aborted && !video) {
    const resolved = await resolveVideo()
    if (signal.aborted) return
    if ('failure' in resolved) {
      if (!await retry(resolved)) return
    } else {
      video = resolved
      lastVideoCheckAt = now()
    }
  }
  if (!video || signal.aborted) return

  const replay = new YouTubeChatReplay(video.identity, video.broadcastStartedAt)
  const language = options.hl && /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(options.hl) ? options.hl : 'zh-CN'
  let cursor: string | undefined
  let interval = FALLBACK_POLL_INTERVAL_MS
  let cursorResets = 0
  retries = 0
  while (!signal.aborted) {
    const result = await request('liveChat/messages', {
      part: 'id,snippet,authorDetails',
      liveChatId: video.identity.liveChatId,
      hl: language,
      ...(cursor ? { pageToken: cursor } : {}),
    })
    if (signal.aborted) return
    if ('failure' in result) {
      if (result.invalidCursor && cursor && cursorResets < MAX_RETRIES) {
        cursor = undefined
        cursorResets++
        historyGapPossible = true
        publish('reconnecting')
        if (!await pause(interval)) return
      } else if (!await retry(result, interval)) {
        return
      }
      continue
    }
    const receivedAt = now()
    const next = youtubeOpaqueId(result.value.nextPageToken)
    interval = pollInterval(result.value.pollingIntervalMillis)
    const items = Array.isArray(result.value.items) ? result.value.items : []
    const hasPayload = items.length > 0 || Boolean(result.value.activePollItem)
    let latestPublishedAt = Number.NEGATIVE_INFINITY
    for (const rawItem of items) {
      const ts = youtubeTimestamp(youtubeRecord(youtubeRecord(rawItem).snippet).publishedAt)
      if (ts !== undefined && ts > latestPublishedAt) latestPublishedAt = ts
    }
    if (hasPayload && (receivedAt - lastVideoCheckAt >= VIDEO_REVALIDATE_INTERVAL_MS
      || latestPublishedAt - lastVideoCheckAt >= VIDEO_REVALIDATE_INTERVAL_MS)) {
      const current = await resolveVideo()
      if (signal.aborted) return
      if ('failure' in current) {
        if (!await retry(current, interval)) return
        continue
      }
      lastVideoCheckAt = now()
      if (current.identity.liveChatId !== video.identity.liveChatId
        || current.identity.channelId !== video.identity.channelId
        || current.broadcastStartedAt !== video.broadcastStartedAt) {
        return publish('chat-unavailable')
      }
    }
    const events = replay.applyPage(result.value, receivedAt)
    if (next || events.length) publish('connected')
    for (const event of events) {
      if (signal.aborted) return
      onEvent(event)
      if (event.type === 'ended') return publish('ended')
    }
    if (!next) {
      if (!await retry({ failure: 'upstream-error', retry: 'upstream-error' }, interval)) return
      continue
    }
    cursor = next
    retries = 0
    cursorResets = 0
    if (interval > MAX_TIMER_MS) return publish('rate-limited')
    if (!await pause(interval)) return
  }
}
