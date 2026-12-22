/**
 * Douyin live stream and room resolver for the standalone Douyin plugin.
 * Full behavioral parity with Fy1Sync's `server/platforms/douyin.ts`:
 * - Uses `networkPurpose: 'media'` so Main applies Douyin media routing & establishes `MediaAccessScope`.
 * - Sends scoped cookies via `ctx.auth.getCookieHeader('douyin', url)` ONLY on fixed `live.douyin.com`
 *   page & web/enter API URLs — NEVER on `v.douyin.com`, `webcast.amemv.com`, `ttwid.bytedance.com`,
 *   or any media CDN URL.
 * - Supports `v.douyin.com` share redirect -> reflow -> current webRoom follow-up.
 * - Supports explicit quality, `preferHighestQuality`, `compactStream`, FLV/HLS `lineAttempt` rotation,
 *   H.264 camera preference, and anonymous `ttwid` fallback.
 */

import type {
  PluginAuthContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginResolvedStream,
  PluginRoomResolution,
  PluginStreamQualityOption,
  PluginStreamResolveFailure,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  diagnosticDetails,
  DOUYIN_ANONYMOUS_SESSION_URL,
  DOUYIN_PLATFORM_ID,
  DOUYIN_PLATFORM_LABEL,
  DOUYIN_REFERER,
  DOUYIN_USER_AGENT,
  DOUYIN_WEB_ENTER_URL,
  extractSetCookies,
  formatPlatformDisplayName,
  localMediaHost,
  MAX_DOUYIN_RESPONSE_BYTES,
  sanitizeStreamerName,
  type JsonRecord,
} from './constants'
import { parseDouyinInput, parseDouyinInputOrPrefixed, type DouyinInput } from './inputParser'
import { parseDouyinPage, parseDouyinWebResponse, type DouyinRoomData } from './pageParser'

const BASE_HEADERS = Object.freeze({ Referer: DOUYIN_REFERER, 'User-Agent': DOUYIN_USER_AGENT })
const RETRY_HINT = '请在抖音官网确认房间正在直播且可正常观看，稍后重新载入'
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/
const EXCLUDED_KEYS = new Set(['ao', 'md', 'tsl'])
const QUALITY_NAMES: Readonly<Record<string, string>> = {
  origin: '原画',
  uhd: '蓝光',
  hd: '超清',
  sd: '高清',
  ld: '标清',
  od: '原画',
  full_hd1: '原画',
  hd1: '超清',
  sd1: '高清',
  sd2: '标清',
}
const QUALITY_RANK: Readonly<Record<string, number>> = {
  origin: 100,
  od: 100,
  uhd: 80,
  hd: 60,
  sd: 40,
  ld: 20,
  full_hd1: 100,
  hd1: 60,
  sd1: 40,
  sd2: 20,
}

export interface DouyinStreamResolverDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getCookieHeader'>
}

function cleanLabel(value: unknown, max: number): string {
  return typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : ''
}

function jsonRecord(value: unknown): JsonRecord {
  if (typeof value !== 'string') return asRecord(value)
  if (value.length > 1_048_576) return {}
  try {
    return asRecord(JSON.parse(value))
  } catch {
    return {}
  }
}

function fail(
  code: PluginStreamResolveFailure['code'],
  message: string,
  hint?: string,
  extra?: Partial<Omit<PluginStreamResolveFailure, 'code' | 'message' | 'hint'>>,
): PluginStreamResolveResult {
  return {
    ok: false,
    failure: {
      code,
      message,
      ...(hint ? { hint } : {}),
      ...(extra ?? {}),
    },
  }
}

function mediaUrl(raw: unknown, kind: 'flv' | 'hls'): string | undefined {
  if (typeof raw !== 'string' || raw.length > 32_768 || /[\x00-\x20\x7f]/.test(raw)) return undefined
  try {
    const url = new URL(raw)
    if (
      !['http:', 'https:'].includes(url.protocol)
      || url.username
      || url.password
      || url.hash
      || localMediaHost(url.hostname)
      || !(kind === 'flv' ? /\.flv$/i : /\.m3u8$/i).test(url.pathname)
    ) {
      return undefined
    }
    const codec = url.searchParams.get('codec') ?? ''
    if (/h265|hevc|hvc1|hev1|dvh1|dvhe|bytevc1/i.test(codec)) return undefined
    return url.href
  } catch {
    return undefined
  }
}

type Choice = PluginStreamQualityOption & { readonly rank: number; readonly flv?: string; readonly hls?: string }

function sdkChoices(stream: JsonRecord): Choice[] {
  const pull = asRecord(asRecord(stream.live_core_sdk_data).pull_data)
  const data = asRecord(jsonRecord(pull.stream_data).data)
  const qualities = asRecord(pull.options).qualities
  const descriptions = new Map<string, JsonRecord>()
  if (Array.isArray(qualities) && qualities.length <= 100) {
    for (const value of qualities) {
      const item = asRecord(value)
      if (typeof item.sdk_key === 'string' && KEY_RE.test(item.sdk_key)) {
        descriptions.set(item.sdk_key, item)
      }
    }
  }
  if (Object.keys(data).length > 100) return []
  return Object.entries(data).flatMap(([id, raw]): Choice[] => {
    if (!KEY_RE.test(id) || EXCLUDED_KEYS.has(id.toLowerCase())) return []
    const main = asRecord(asRecord(raw).main)
    const params = jsonRecord(main.sdk_params)
    const codec = [main.vcodec, params.vcodec, params.VCodec, params.video_codec, params.VideoCodec]
      .find(value => typeof value === 'string' && value.trim() !== '' && value !== '$undefined')
    if (typeof codec === 'string' && !/^(?:h264|avc|avc1(?:\.[a-f0-9]+)?)$/i.test(codec.trim())) return []
    const flv = mediaUrl(main.flv, 'flv')
    const hls = mediaUrl(main.hls, 'hls')
    if (!flv && !hls) return []
    const item = descriptions.get(id) ?? {}
    const resolution = typeof item.resolution === 'string' ? /^(\d{2,5})[xX](\d{2,5})$/.exec(item.resolution) : null
    const height = resolution ? Number(resolution[2]) : undefined
    const advertisedFps = item.frame_rate ?? params.fps
    const fps = typeof advertisedFps === 'number' && advertisedFps > 0 && advertisedFps <= 240 ? advertisedFps : undefined
    const rank = typeof item.level === 'number' && Number.isFinite(item.level) ? item.level : QUALITY_RANK[id] ?? 0
    return [{
      id,
      label: cleanLabel(item.name, 64) || QUALITY_NAMES[id] || '未知画质',
      rank,
      ...(flv ? { flv } : {}),
      ...(hls ? { hls } : {}),
      ...(height ? { height } : {}),
      ...(fps ? { fps } : {}),
    }]
  })
}

export function choicesForDouyinRoom(data: DouyinRoomData): Choice[] {
  const dedicated = sdkChoices(data.h264)
  const sdk = dedicated.length ? dedicated : sdkChoices(data.stream)
  if (sdk.length) return sdk.sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))
  // Legacy maps must not reintroduce a stream rejected by explicit SDK codec metadata.
  if ([data.h264, data.stream].some((stream) => {
    const pull = asRecord(asRecord(stream.live_core_sdk_data).pull_data)
    return Object.keys(asRecord(jsonRecord(pull.stream_data).data)).length > 0
  })) {
    return []
  }
  const flv = asRecord(data.stream.flv_pull_url)
  const hls = asRecord(data.stream.hls_pull_url_map)
  const keys = [...new Set([...Object.keys(flv), ...Object.keys(hls)])]
  if (keys.length > 100) return []
  return keys.flatMap((key): Choice[] => {
    const id = key.toLowerCase()
    if (!KEY_RE.test(id) || EXCLUDED_KEYS.has(id)) return []
    const flvUrl = mediaUrl(flv[key], 'flv')
    const hlsUrl = mediaUrl(hls[key], 'hls')
    return flvUrl || hlsUrl
      ? [{
          id,
          label: QUALITY_NAMES[id] ?? '未知画质',
          rank: QUALITY_RANK[id] ?? 0,
          ...(flvUrl ? { flv: flvUrl } : {}),
          ...(hlsUrl ? { hls: hlsUrl } : {}),
        }]
      : []
  }).sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))
}

function fromRoom(
  data: DouyinRoomData,
  req: PluginStreamResolveRequest,
  mediaScopeId?: string,
): PluginStreamResolveResult {
  if (data.status === 4 || data.status === '4') {
    return fail('not-live', '抖音直播间当前未开播', '请等待主播开播后重新载入')
  }
  if (data.status !== 2 && data.status !== '2') {
    return fail('upstream-error', '无法确认抖音直播间的开播状态', RETRY_HINT)
  }
  const choices = choicesForDouyinRoom(data)
  if (!choices.length) {
    return fail(
      'needs-manual-url',
      '抖音直播间未返回可播放的视频流',
      '当前仅支持可直接观看的视频直播。可尝试其他房间或可用的媒体直链。',
    )
  }

  const autoSelected = req.compactStream
    ? choices.find(item => item.height !== undefined && item.height <= 720)
      ?? choices.find(item => item.height !== undefined && item.height <= 1080)
      ?? choices.find(item => item.height === undefined)
      ?? choices[0]
    : req.preferHighestQuality === false
      ? choices.find(item => item.height !== undefined && item.height <= 1080)
        ?? choices.find(item => item.height === undefined)
        ?? choices[0]
      : choices[0]

  const quality = req.quality
  const selected = !quality || quality === 'auto' ? autoSelected : choices.find(item => item.id === quality)
  if (!selected) {
    return fail(
      'unsupported-url',
      '抖音直播间已不提供所选画质',
      '请重新载入房间，然后从当前可用画质中选择',
      { reason: 'quality-unavailable' },
    )
  }

  const channel = data.webRoom ?? data.roomId
  if (!channel) {
    return fail('upstream-error', '无法确认抖音直播间身份', RETRY_HINT)
  }

  const endpoints: Array<{ url: string; kind: 'progressive' | 'hls' }> = []
  if (selected.flv && !req.hlsOnly) endpoints.push({ url: selected.flv, kind: 'progressive' })
  if (selected.hls) endpoints.push({ url: selected.hls, kind: 'hls' })
  if (endpoints.length === 0 && selected.flv) endpoints.push({ url: selected.flv, kind: 'progressive' })

  const lineAttempt = typeof req.lineAttempt === 'number' && Number.isSafeInteger(req.lineAttempt) && req.lineAttempt > 0
    ? req.lineAttempt
    : 0
  const active = endpoints[lineAttempt % endpoints.length]!
  const displayRoom = data.webRoom ?? channel
  const streamerName = sanitizeStreamerName(data.nickname)
  const label = formatPlatformDisplayName(DOUYIN_PLATFORM_LABEL, streamerName, displayRoom) ?? `抖音 ${displayRoom}`

  const stream: PluginResolvedStream = {
    platform: DOUYIN_PLATFORM_ID,
    channel,
    sourceRoom: data.roomId ?? channel,
    url: active.url,
    kind: active.kind,
    cdnLineCount: endpoints.length,
    requiresProxy: true,
    // Never include Cookie in playback headers — media CDNs must stay strictly unauthenticated!
    headers: { ...BASE_HEADERS },
    label,
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
    qualities: choices.map(({ id, label: qLabel, height, fps }) => ({
      id,
      label: qLabel,
      ...(height ? { height } : {}),
      ...(fps ? { fps } : {}),
    })),
    ...(data.webRoom ? { danmakuRoom: `douyin:${data.webRoom}` } : {}),
    quality: selected.id,
    ...(mediaScopeId ? { mediaScopeId, mediaIsChild: true } : {}),
  }

  return { ok: true, stream }
}

export function extractAnonymousTtwid(setCookies: readonly string[]): string | undefined {
  if (setCookies.length > 100) return undefined
  for (const header of setCookies) {
    const match = /^ttwid=([^;\s]{1,4096})(?:;|$)/.exec(header.trim())
    if (match && !/[\x00-\x1f\x7f]/.test(match[1]!)) return `ttwid=${match[1]}`
  }
  return undefined
}

async function readScopedDouyinCookie(
  deps: DouyinStreamResolverDeps,
  url: string,
): Promise<string> {
  if (!deps.auth?.getCookieHeader) return ''
  try {
    const raw = await deps.auth.getCookieHeader(DOUYIN_PLATFORM_ID, url)
    if (typeof raw !== 'string' || !raw || raw.length > 32_768 || /[\x00-\x1f\x7f]/.test(raw)) return ''
    return raw
  } catch {
    return ''
  }
}

function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const rec = error as { status?: unknown; failure?: { status?: unknown } }
  if (typeof rec.status === 'number') return rec.status
  if (typeof rec.failure?.status === 'number') return rec.failure.status
  return undefined
}

function mapHttpStatusFailure(
  status: number,
  usedAuthCookie: boolean,
  detail?: unknown,
): PluginStreamResolveResult {
  if (status === 404) {
    return fail('room-not-found', '抖音直播间不存在或链接已失效', '请检查房间号或重新复制直播链接', {
      status,
      ...(detail !== undefined ? { detail: diagnosticDetails(detail) } : {}),
    })
  }
  if (status === 401 && usedAuthCookie) {
    return fail('login-required', '抖音登录已失效', '请重新登录抖音后重试', {
      status,
      ...(detail !== undefined ? { detail: diagnosticDetails(detail) } : {}),
    })
  }
  if (status === 401 || status === 403) {
    return fail('restricted', '抖音暂时不允许访问此直播间', RETRY_HINT, {
      status,
      ...(detail !== undefined ? { detail: diagnosticDetails(detail) } : {}),
    })
  }
  return fail('upstream-error', '读取抖音直播信息失败', RETRY_HINT, {
    status,
    stage: 'resolve',
    source: 'page',
    ...(detail !== undefined ? { detail: diagnosticDetails(detail) } : {}),
  })
}

async function fetchDouyinPage(
  input: DouyinInput,
  deps: DouyinStreamResolverDeps,
  signal?: AbortSignal,
): Promise<{ response: PluginNetResponse; usedAuthCookie: boolean }> {
  // Cookies are ONLY sent on exact live.douyin.com room pages, never on v.douyin.com / webcast.amemv.com.
  const cookie = input.kind === 'room' ? await readScopedDouyinCookie(deps, input.url) : ''
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    ...(cookie ? { Cookie: cookie } : {}),
  }
  const response = await deps.net.request({
    url: input.url,
    method: 'GET',
    platform: DOUYIN_PLATFORM_ID,
    networkPurpose: 'media',
    maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
    headers,
  }, signal)
  return { response, usedAuthCookie: Boolean(cookie) }
}

/** A fresh anonymous cookie is scoped to this resolution, and only sent to the fixed API. */
async function fetchApiRoom(
  webRoom: string,
  page: PluginNetResponse,
  deps: DouyinStreamResolverDeps,
  signal?: AbortSignal,
): Promise<{ data: DouyinRoomData | null; mediaScopeId?: string }> {
  const signedIn = await readScopedDouyinCookie(deps, DOUYIN_WEB_ENTER_URL)
  let cookie = signedIn || extractAnonymousTtwid(extractSetCookies(page))
  if (!cookie) {
    const session = await deps.net.request({
      url: DOUYIN_ANONYMOUS_SESSION_URL,
      method: 'POST',
      platform: DOUYIN_PLATFORM_ID,
      networkPurpose: 'media',
      maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
      headers: { 'User-Agent': DOUYIN_USER_AGENT, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        region: 'cn',
        aid: 6383,
        needFid: false,
        service: 'www.douyin.com',
        migrate_info: { ticket: '', source: 'node' },
        cbUrlProtocol: 'https',
        union: true,
      }),
    }, signal)
    if (!session.ok || session.url !== DOUYIN_ANONYMOUS_SESSION_URL) return { data: null }
    cookie = extractAnonymousTtwid(extractSetCookies(session))
  }
  if (!cookie) return { data: null }

  const params = new URLSearchParams({
    aid: '6383',
    app_name: 'douyin_web',
    live_id: '1',
    device_platform: 'web',
    language: 'zh-CN',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Chrome',
    browser_version: '131.0.0.0',
    web_rid: webRoom,
    is_need_double_stream: 'false',
    msToken: '',
  })
  const apiRes = await deps.net.request({
    url: `${DOUYIN_WEB_ENTER_URL}?${params.toString()}`,
    method: 'GET',
    platform: DOUYIN_PLATFORM_ID,
    networkPurpose: 'media',
    maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
    headers: { ...BASE_HEADERS, Cookie: cookie },
  }, signal)
  if (!apiRes.ok) {
    if (apiRes.status === 401 || apiRes.status === 403 || apiRes.status === 404) {
      throw Object.assign(new Error(`Douyin API status ${apiRes.status}`), { status: apiRes.status, usedAuthCookie: Boolean(signedIn) })
    }
    return { data: null }
  }
  let raw: unknown
  try {
    raw = JSON.parse(apiRes.bodyText) as unknown
  } catch {
    return { data: null }
  }
  return {
    data: parseDouyinWebResponse(raw, webRoom),
    mediaScopeId: apiRes.mediaScopeId ?? page.mediaScopeId,
  }
}

export async function resolveDouyinStream(
  req: PluginStreamResolveRequest,
  deps: DouyinStreamResolverDeps,
  signal?: AbortSignal,
): Promise<PluginStreamResolveResult> {
  const selected = parseDouyinInputOrPrefixed(req.input)
  if (!selected || (req.quality !== undefined && !KEY_RE.test(req.quality))) {
    return fail(
      'unsupported-url',
      '无法识别抖音直播间或画质',
      '请粘贴 live.douyin.com 的直播间地址或抖音直播分享链接',
    )
  }

  try {
    let request = selected
    let { response: page, usedAuthCookie } = await fetchDouyinPage(request, deps, signal)
    if (!page.ok) {
      return mapHttpStatusFailure(page.status, usedAuthCookie)
    }

    let target = parseDouyinInput(page.url || request.url)
    if (!target || target.kind === 'share') {
      return fail('unsupported-url', '分享链接没有指向可识别的抖音直播间', '请从抖音直播间重新复制链接')
    }
    if (selected.kind === 'room' && (target.kind !== 'room' || target.room !== selected.room)) {
      return fail('upstream-error', '抖音返回的房间与输入不一致', RETRY_HINT)
    }

    let data = parseDouyinPage(page.bodyText, target.kind === 'room' ? target.room : undefined)
    if (target.kind === 'reflow') {
      if (!data || data.roomId !== target.room) {
        return fail('upstream-error', '无法读取抖音直播分享信息', '请复制该主播的 live.douyin.com 直播间地址后重试')
      }
      // A share identifies a past session. Follow the confirmed owner to their current room.
      if (data.webRoom) {
        request = { kind: 'room', room: data.webRoom, url: `${DOUYIN_REFERER}${data.webRoom}` }
        const nextPage = await fetchDouyinPage(request, deps, signal)
        page = nextPage.response
        usedAuthCookie = nextPage.usedAuthCookie
        if (!page.ok) {
          return mapHttpStatusFailure(page.status, usedAuthCookie)
        }
        target = parseDouyinInput(page.url || request.url)
        if (!target || target.kind !== 'room' || target.room !== request.room) {
          return fail('upstream-error', '无法确认分享链接对应的当前直播间', RETRY_HINT)
        }
        data = parseDouyinPage(page.bodyText, target.room)
      } else {
        return fromRoom(data, req, page.mediaScopeId)
      }
    }

    let pageFailure: Extract<PluginStreamResolveResult, { ok: false }> | undefined
    if (data) {
      const result = fromRoom(data, req, page.mediaScopeId)
      if (result.ok || result.failure.code !== 'needs-manual-url') return result
      pageFailure = result
    }

    if (target.kind === 'room') {
      const api = await fetchApiRoom(target.room, page, deps, signal)
      if (api.data) return fromRoom(api.data, req, api.mediaScopeId ?? page.mediaScopeId)
    }

    return pageFailure ?? fail('restricted', '抖音未返回可用的公开直播信息，可能需要验证或暂时限制匿名访问', RETRY_HINT)
  } catch (error) {
    if (signal?.aborted) {
      return fail('upstream-error', '取流操作已取消', undefined, { stage: 'resolve', reason: 'cancelled' })
    }
    const status = readErrorStatus(error)
    const usedAuthCookie = Boolean(error && typeof error === 'object' && (error as { usedAuthCookie?: unknown }).usedAuthCookie)
    if (status === 404 || status === 401 || status === 403) {
      return mapHttpStatusFailure(status, usedAuthCookie, error)
    }
    return fail('upstream-error', '读取抖音直播信息失败', RETRY_HINT, {
      stage: 'resolve',
      source: 'page',
      ...(status !== undefined ? { status } : {}),
      detail: diagnosticDetails(error),
    })
  }
}

export async function resolveDouyinRoom(
  input: string,
  deps: DouyinStreamResolverDeps,
  signal?: AbortSignal,
): Promise<PluginRoomResolution | null> {
  const parsed = parseDouyinInputOrPrefixed(input)
  if (!parsed) return null
  if (parsed.kind === 'room') {
    return {
      roomId: parsed.room,
      canonicalRoom: `douyin:${parsed.room}`,
      displayRoom: parsed.room,
      url: parsed.url,
    }
  }
  try {
    const res = await deps.net.request({
      url: parsed.url,
      method: 'GET',
      platform: DOUYIN_PLATFORM_ID,
      networkPurpose: 'api',
      maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
      headers: { ...BASE_HEADERS },
    }, signal)
    if (!res.ok) return null
    const target = parseDouyinInput(res.url || parsed.url)
    if (!target || target.kind === 'share') return null
    const pageData = parseDouyinPage(res.bodyText, target.kind === 'room' ? target.room : undefined)
    const webRoom = pageData?.webRoom ?? (target.kind === 'room' ? target.room : undefined)
    if (!webRoom) return null
    const streamerName = sanitizeStreamerName(pageData?.nickname)
    return {
      roomId: webRoom,
      canonicalRoom: `douyin:${webRoom}`,
      displayRoom: webRoom,
      ...(streamerName ? { streamerName } : {}),
      url: `${DOUYIN_REFERER}${webRoom}`,
    }
  } catch {
    return null
  }
}
