/**
 * YouTube live stream resolver for the standalone YouTube plugin.
 * Full behavioral parity with Fy1Sync's `server/platforms/youtube.ts` plus:
 * - Main-side `ctx.tools.runYtDlp` invocation preserving opaque `extractionHandleId`
 * - Explicit video identity preservation (channel `confirmedRoom` never overwrites an explicit video URL)
 * - No unilateral plugin-local `reuseHandleId` caching (Main remains the sole authorized cache owner)
 * - Strict before/after auth status + synchronous `auth:changed` generation & `busy` verification
 * - Non-adaptive fallback when adaptive extraction fails with a recoverable error or missing formats
 * - Complete refusal classification without leaking cookies, tokens, or signed URLs
 */

import type {
  PluginAuthContext,
  PluginPlatformAuthStatus,
  PluginResolvedStream,
  PluginStreamQualityOption,
  PluginStreamResolveFailure,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
  PluginToolsContext,
  PluginYtDlpRunResult,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  formatPlatformDisplayName,
  MANUAL_URL_HINT,
  sanitizeDiagnosticDetail,
  sanitizeStreamerName,
  YOUTUBE_CHANNEL_ID_RE,
  YOUTUBE_PLATFORM_ID,
  YOUTUBE_PLATFORM_LABEL,
  YOUTUBE_VIDEO_ID_RE,
} from './constants'
import { parseYouTubeTarget, type ParsedYouTubeTarget } from './urlParser'

export type YouTubeCodecName = 'av1' | 'vp9' | 'h264'
export type YouTubeLowBitrateCodec = 'av1' | 'vp9'

export interface YouTubeFormat {
  readonly format_id: string
  readonly url: string
  readonly protocol: string
  readonly height: number
  readonly fps: number
  readonly tbr: number
  readonly vcodec: string
  readonly acodec: string
  readonly audioUrl?: string
  readonly adaptive?: PluginResolvedStream['adaptive']
  readonly safeHeaders?: Readonly<Record<string, string>>
}

/** Fixed YouTube stream refusal categories; raw extractor messages never reach UI wording. */
export type YouTubeRefusal =
  | 'cookies-invalidated'
  | 'bot-check'
  | 'sign-in'
  | 'members-only'
  | 'age-restricted'
  | 'geo-restricted'
  | 'private'

export const YOUTUBE_REFUSALS: Readonly<Record<YouTubeRefusal, { readonly message: string; readonly hint?: string }>> = {
  'cookies-invalidated': {
    message: 'YouTube 登录状态已失效，请重新登录',
    hint: '如从日常浏览器导入，浏览器后台轮换会使登录态失效，建议使用独立窗口登录',
  },
  'bot-check': {
    message: 'YouTube 要求验证不是机器人，当前网络暂时不能观看',
    hint: '换一个代理节点，或稍后重试',
  },
  'sign-in': {
    message: 'YouTube 要求登录后才能观看此直播',
  },
  'members-only': {
    message: '此直播仅限频道会员观看',
    hint: '需要有该频道会员资格的 YouTube 账号',
  },
  'age-restricted': {
    message: '此直播有年龄限制',
    hint: '需要已确认年龄的 YouTube 账号',
  },
  'geo-restricted': {
    message: '此直播在当前网络所在的地区不可观看',
    hint: '换一个所在地区不同的代理节点后重试',
  },
  private: {
    message: '此直播未公开，无法观看',
  },
}

export const YOUTUBE_FORMAT_FAILURES = {
  'youtube-formats-empty': { message: '这场直播暂时无法播放', hint: '请重新载入' },
  'youtube-hls-separated': { message: '这场直播暂时无法播放', hint: '请重新载入' },
  'youtube-hls-unsupported': { message: '这场直播暂时无法播放', hint: '请重新载入' },
  'youtube-hls-missing': { message: '这场直播暂时无法播放', hint: '请重新载入' },
} as const

export type YouTubeFormatFailure = keyof typeof YOUTUBE_FORMAT_FAILURES

/**
 * Monotonic auth-change generation tracker incremented synchronously whenever the host
 * emits `auth:changed` for YouTube (or globally). Closes the async gap between
 * `await ctx.auth.getStatus('youtube')` settling and returning a resolved stream.
 */
export class YouTubeAuthGuard {
  private authGeneration = 0

  getAuthGeneration(): number {
    return this.authGeneration
  }

  onAuthChanged(): void {
    this.authGeneration += 1
  }
}

export interface YouTubeStreamResolverDeps {
  readonly tools?: Pick<PluginToolsContext, 'runYtDlp'>
  readonly auth?: Pick<PluginAuthContext, 'getStatus'>
  readonly authGuard?: YouTubeAuthGuard
}

function posNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function signedNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function validFormatId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(value)
}

function httpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch {
    return false
  }
}

/** Signed adaptive inputs stay private and are accepted only from YouTube's media hosts. */
function adaptiveUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && /^(?:[a-z0-9-]+\.)+googlevideo\.com$/i.test(url.hostname)
      && url.pathname === '/videoplayback'
  } catch {
    return false
  }
}

const SAFE_PLAYBACK_HEADER_ALLOWLIST: Readonly<Record<string, string>> = {
  'user-agent': 'User-Agent',
  referer: 'Referer',
  accept: 'Accept',
  'accept-language': 'Accept-Language',
}

/**
 * Filter optional yt-dlp `http_headers` down strictly to safe non-auth playback headers.
 * Cookies, Authorization, X-Goog-*, and any header containing secrets/control chars are NEVER forwarded.
 */
export function extractSafeStreamHeaders(rawHeaders: unknown): Record<string, string> | undefined {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [rawKey, rawValue] of Object.entries(rawHeaders as Record<string, unknown>)) {
    const canonicalKey = SAFE_PLAYBACK_HEADER_ALLOWLIST[rawKey.toLowerCase()]
    if (!canonicalKey || typeof rawValue !== 'string') continue
    const trimmed = rawValue.trim()
    if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f]/.test(trimmed)) continue
    if (canonicalKey === 'Referer') {
      try {
        const parsed = new URL(trimmed)
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) continue
        if (!/(^|\.)youtube\.com$/i.test(parsed.hostname)) continue
      } catch {
        continue
      }
    }
    out[canonicalKey] = trimmed
    count++
  }
  return count > 0 ? out : undefined
}

export function youtubeVideoCodec(vcodec: string): YouTubeCodecName | undefined {
  if (/^(?:avc1|h264)/i.test(vcodec)) return 'h264'
  if (/^vp0?9(?:\.|$)/i.test(vcodec)) return 'vp9'
  if (/^av01(?:\.|$)/i.test(vcodec)) return 'av1'
  return undefined
}

function publicYoutubeCodec(vcodec: string): YouTubeLowBitrateCodec | undefined {
  const codec = youtubeVideoCodec(vcodec)
  return codec === 'av1' || codec === 'vp9' ? codec : undefined
}

function compatibleCodecRank(vcodec: string): number {
  const codec = youtubeVideoCodec(vcodec)
  return codec === 'h264' ? 3 : codec === 'vp9' ? 2 : codec === 'av1' ? 1 : 0
}

function separatedVideoCodecRank(
  vcodec: string,
  height: number,
  preferLowBitrate = false,
  preferHardwareCodecs = true,
): number {
  const codec = youtubeVideoCodec(vcodec)
  if (codec === 'h264') return preferLowBitrate ? 1 : height <= 1080 ? 3 : 2
  if (codec === 'vp9') return preferLowBitrate ? (preferHardwareCodecs ? 2 : 3) : height <= 1080 ? 2 : 3
  if (codec === 'av1') return preferLowBitrate ? (preferHardwareCodecs ? 3 : 2) : 1
  return 0
}

function bitrateOrder(a: number, b: number, preferLowBitrate: boolean): number {
  return preferLowBitrate ? (a || Infinity) - (b || Infinity) : b - a
}

function formatLabel({ height, fps }: YouTubeFormat): string {
  return `${height}p${fps > 30 ? Math.round(fps) : ''}`
}

function qualityOptionFor(item: YouTubeFormat, label = formatLabel(item)): PluginStreamQualityOption {
  const codec = publicYoutubeCodec(item.vcodec)
  return {
    id: item.format_id,
    label,
    height: item.height,
    ...(item.fps ? { fps: item.fps } : {}),
    ...(item.adaptive ? { adaptive: true } : {}),
    ...(codec ? { videoCodec: codec } : {}),
  }
}

/** Muxed H.264/AAC HLS renditions so one copy-only ffmpeg input retains both tracks. */
export function youtubeFormats(info: unknown): YouTubeFormat[] {
  const formats = asRecord(info).formats
  if (!Array.isArray(formats)) return []
  const seen = new Set<string>()
  return formats.flatMap((raw): YouTubeFormat[] => {
    const item = asRecord(raw)
    if (!validFormatId(item.format_id) || seen.has(item.format_id)) return []
    if (typeof item.protocol !== 'string' || !/^m3u8(?:_native)?$/.test(item.protocol)) return []
    if (typeof item.vcodec !== 'string' || !/^(?:avc1|h264)/i.test(item.vcodec)) return []
    if (typeof item.acodec !== 'string' || !/^(?:mp4a|aac)/i.test(item.acodec)) return []
    if (!httpUrl(item.url) || !posNumber(item.height)) return []
    seen.add(item.format_id)
    const safeHeaders = extractSafeStreamHeaders(item.http_headers)
    return [{
      format_id: item.format_id,
      url: item.url,
      protocol: item.protocol,
      height: posNumber(item.height),
      fps: posNumber(item.fps),
      tbr: posNumber(item.tbr),
      vcodec: item.vcodec,
      acodec: item.acodec,
      ...(safeHeaders ? { safeHeaders } : {}),
    }]
  }).sort((a, b) => b.height - a.height || b.fps - a.fps || b.tbr - a.tbr)
}

/** Pair separated HLS video/audio renditions (e.g. visionos) for copy-only dual-input fMP4 muxing. */
export function youtubeSeparatedHlsFormats(
  info: unknown,
  bestMuxedHeight: number,
  preferLowBitrate = false,
  retainAlternatives = false,
  preferHardwareCodecs = true,
): YouTubeFormat[] {
  const source = asRecord(info).formats
  if (!Array.isArray(source)) return []
  const hls = source.map(asRecord).filter(item => validFormatId(item.format_id)
    && typeof item.protocol === 'string' && /^m3u8(?:_native)?$/.test(item.protocol)
    && httpUrl(item.url))
  const audio = hls.filter(item => item.vcodec === 'none'
    && (item.acodec == null || item.acodec === '' || item.acodec === 'unknown'
      || (typeof item.acodec === 'string' && /^(?:mp4a|aac)/i.test(item.acodec))))
    .sort((a, b) => signedNumber(b.language_preference) - signedNumber(a.language_preference)
      || signedNumber(b.source_preference) - signedNumber(a.source_preference)
      || Number(/^234(?:-|$)/.test(String(b.format_id))) - Number(/^234(?:-|$)/.test(String(a.format_id)))
      || posNumber(b.tbr) - posNumber(a.tbr))[0]
  if (!audio || !httpUrl(audio.url)) return []
  const audioUrl = audio.url
  const audioCodec = typeof audio.acodec === 'string' && audio.acodec && audio.acodec !== 'unknown' ? audio.acodec : 'mp4a'
  const candidates = hls.filter(item => posNumber(item.height) > bestMuxedHeight && item.acodec === 'none'
    && typeof item.vcodec === 'string' && separatedVideoCodecRank(item.vcodec, posNumber(item.height), preferLowBitrate, preferHardwareCodecs) > 0)
    .sort((a, b) => posNumber(b.height) - posNumber(a.height) || posNumber(b.fps) - posNumber(a.fps)
      || separatedVideoCodecRank(String(b.vcodec), posNumber(b.height), preferLowBitrate, preferHardwareCodecs)
        - separatedVideoCodecRank(String(a.vcodec), posNumber(a.height), preferLowBitrate, preferHardwareCodecs)
      || bitrateOrder(posNumber(a.tbr), posNumber(b.tbr), preferLowBitrate))
  const seenKeys = new Set<string>()
  const seenIds = new Set<string>()
  return candidates.flatMap((item): YouTubeFormat[] => {
    const id = item.format_id as string
    const key = `${posNumber(item.height)}:${posNumber(item.fps)}`
    if ((!retainAlternatives && seenKeys.has(key)) || seenIds.has(id) || !httpUrl(item.url)) return []
    seenKeys.add(key)
    seenIds.add(id)
    const safeHeaders = extractSafeStreamHeaders(item.http_headers)
    return [{
      format_id: id,
      url: item.url,
      protocol: item.protocol as string,
      height: posNumber(item.height),
      fps: posNumber(item.fps),
      tbr: posNumber(item.tbr),
      vcodec: item.vcodec as string,
      acodec: audioCodec,
      audioUrl,
      ...(safeHeaders ? { safeHeaders } : {}),
    }]
  })
}

/** Expose higher-than-HLS renditions, or all supported pairs when HLS is absent or low-bitrate mode is enabled. */
export function youtubeAdaptiveFormats(
  info: unknown,
  bestHlsHeight: number,
  preferLowBitrate = false,
  retainAlternatives = false,
  preferHardwareCodecs = true,
): YouTubeFormat[] {
  const source = asRecord(info).formats
  if (!Array.isArray(source)) return []
  const formats = source.map(asRecord).filter(item => typeof item.format_id === 'string'
    && /^[a-zA-Z0-9_.-]{1,100}$/.test(item.format_id) && adaptiveUrl(item.url)
    && (item.protocol === 'https' || item.protocol === 'http_dash_segments'))
  const audio = formats.filter(item => (item.vcodec === 'none' || item.vcodec == null)
    && typeof item.acodec === 'string' && /^(?:mp4a|aac)/i.test(item.acodec)
    && (item.ext === 'm4a' || item.ext === 'mp4'))
    .sort((a, b) => Number(b.format_id === '140') - Number(a.format_id === '140') || posNumber(b.tbr) - posNumber(a.tbr))[0]
  if (!audio || !adaptiveUrl(audio.url)) return []
  const adaptiveCodecRank = (item: Record<string, unknown>): number => preferLowBitrate
    ? separatedVideoCodecRank(String(item.vcodec), posNumber(item.height), true, preferHardwareCodecs)
    : Number(/^vp0?9/i.test(String(item.vcodec)))
  const candidates = formats.filter(item => posNumber(item.height) > (preferLowBitrate ? 0 : bestHlsHeight) && item.acodec === 'none'
    && typeof item.vcodec === 'string' && ((/^vp0?9(?:\.|$)/i.test(item.vcodec) && item.ext === 'webm')
      || (/^av01(?:\.|$)/i.test(item.vcodec) && item.ext === 'mp4')))
    .sort((a, b) => posNumber(b.height) - posNumber(a.height) || posNumber(b.fps) - posNumber(a.fps)
      || adaptiveCodecRank(b) - adaptiveCodecRank(a) || bitrateOrder(posNumber(a.tbr), posNumber(b.tbr), preferLowBitrate))
  const seen = new Set<string>()
  const seenIds = new Set<string>()
  return candidates.flatMap(item => {
    const id = item.format_id as string
    const key = `${posNumber(item.height)}:${posNumber(item.fps)}`
    if ((!retainAlternatives && seen.has(key)) || seenIds.has(id) || !adaptiveUrl(item.url)) return []
    seen.add(key)
    seenIds.add(id)
    const safeHeaders = extractSafeStreamHeaders(item.http_headers)
    return [{
      format_id: id,
      url: item.url,
      protocol: item.protocol as string,
      height: posNumber(item.height),
      fps: posNumber(item.fps),
      tbr: posNumber(item.tbr),
      vcodec: item.vcodec as string,
      acodec: 'none',
      adaptive: {
        videoUrl: item.url,
        audioUrl: audio.url as string,
        videoContainer: item.ext as 'webm' | 'mp4',
        height: posNumber(item.height),
      },
      ...(safeHeaders ? { safeHeaders } : {}),
    }]
  })
}

function bestNonAdaptive(candidates: YouTubeFormat[]): YouTubeFormat | undefined {
  const hls = candidates.filter(item => !item.adaptive)
  if (!hls.length) return undefined
  const bestHeight = Math.max(...hls.map(item => item.height))
  return hls.find(item => !item.audioUrl && item.height === bestHeight)
    ?? hls.find(item => item.height === bestHeight)
}

/** A quality can be the exposed format id, or a requested height/fps such as 720p60. */
export function selectYouTubeFormat(
  formats: YouTubeFormat[],
  requested?: string,
  preferAdaptive = false,
  preferLowBitrate = false,
): YouTubeFormat | undefined {
  if (!requested || requested === 'auto') {
    if (preferAdaptive) return formats[0]
    const capped = formats.filter(item => item.height <= 1080)
    if (preferLowBitrate) return capped[0] ?? formats[0]
    return bestNonAdaptive(capped) ?? capped[0]
  }
  const exact = formats.find(item => item.format_id === requested)
  if (exact) return exact
  const size = /^(\d{2,4})p(?:(\d{1,3}(?:\.\d+)?))?$/i.exec(requested)
  if (!size) return undefined
  const height = Number(size[1])
  const fps = size[2] ? Number(size[2]) : Infinity
  const matching = formats.filter(item => item.height <= height && item.fps <= fps)
  if (!matching.length) return undefined
  if (!preferAdaptive && !preferLowBitrate && height <= 1080) {
    return bestNonAdaptive(matching) ?? matching[0]
  }
  return matching[0]
}

/** Order matters: "Sign in to confirm you're not a bot" and "...confirm your age" are sign-in messages too. */
export function classifyYouTubeRefusal(message: string, code?: string): YouTubeRefusal | undefined {
  if (code && Object.hasOwn(YOUTUBE_REFUSALS, code)) return code as YouTubeRefusal
  if (/cookies invalidated|cookies are no longer valid/i.test(message)) return 'cookies-invalidated'
  if (/age.restricted|confirm your age/i.test(message)) return 'age-restricted'
  if (/not a bot|bot check/i.test(message)) return 'bot-check'
  if (/members.only/i.test(message)) return 'members-only'
  if (/geo.restricted|available in your country|available from your location/i.test(message)) return 'geo-restricted'
  if (/private video/i.test(message)) return 'private'
  if (/sign.?in|login/i.test(message)) return 'sign-in'
  return undefined
}

export function classifyYtDlpError(error: unknown, signal?: AbortSignal): {
  readonly failure: PluginStreamResolveFailure
  readonly fallbackEligible: boolean
} {
  const errObj = error && typeof error === 'object'
    ? (error as { code?: unknown; reason?: unknown; stage?: unknown; status?: unknown; failure?: { code?: unknown; stage?: unknown; status?: unknown } })
    : null
  const errCode = typeof errObj?.failure?.code === 'string'
    ? errObj.failure.code
    : (typeof errObj?.code === 'string'
      ? errObj.code
      : (typeof errObj?.reason === 'string' ? errObj.reason : undefined))
  const errStage = typeof errObj?.failure?.stage === 'string'
    ? errObj.failure.stage
    : (typeof errObj?.stage === 'string' ? errObj.stage : undefined)
  const errStatus = typeof errObj?.failure?.status === 'number'
    ? errObj.failure.status
    : (typeof errObj?.status === 'number' ? errObj.status : undefined)
  const message = error instanceof Error ? error.message : String(error ?? '')
  const detail = sanitizeDiagnosticDetail(error)

  if (signal?.aborted || errCode === 'cancelled' || errCode === 'aborted') {
    return {
      failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消', detail },
      fallbackEligible: false,
    }
  }
  if (errCode === 'auth-changed') {
    return {
      failure: { code: 'upstream-error', stage: 'resolve', reason: 'auth-changed', message: '账号状态已变更，请重试', detail },
      fallbackEligible: false,
    }
  }
  if (errCode === 'timeout' || errCode === 'connection-timeout') {
    return {
      failure: { code: 'upstream-error', stage: 'connect', reason: 'connection-timeout', message: '网络连接超时', detail },
      fallbackEligible: false,
    }
  }

  const refusal = classifyYouTubeRefusal(message, errCode)
  if (refusal) {
    return {
      failure: { code: 'restricted', reason: refusal, ...YOUTUBE_REFUSALS[refusal], detail },
      fallbackEligible: false,
    }
  }

  if (
    errCode === 'not-live'
    || errCode === 'offline'
    || /not (?:currently )?live|recording is not available|live (?:event|stream) (?:has ended|will begin)|not broadcasting|this live event will begin|premieres in|\boffline\b/i.test(message)
  ) {
    return {
      failure: { code: 'not-live', reason: 'offline', message: '该 YouTube 频道当前未开播', hint: MANUAL_URL_HINT, detail },
      fallbackEligible: false,
    }
  }

  if (
    errCode === 'not-found'
    || errCode === 'room-not-found'
    || /video unavailable|this video isn'?t available|channel does not exist|account associated with this video has been terminated|http error 404|\b404\b.*not found/i.test(message)
  ) {
    return {
      failure: { code: 'room-not-found', reason: 'not-found', message: '未找到该 YouTube 直播或频道', hint: MANUAL_URL_HINT, detail },
      fallbackEligible: false,
    }
  }

  const nonFallbackCodes = new Set([
    'output-limit',
    'spawn-failed',
    'runtime-unavailable',
    'proxy-resolution-failed',
    'proxy-unreachable',
    'proxy-rejected',
    'proxy-failed',
    'socks4-unsupported',
    'proxy-type-unsupported',
    'proxy-auth-required',
    'network-credentials-unavailable',
    'dns-failed',
    'connection-refused',
    'tls-certificate',
    'tls-failed',
    'credentials-cross-origin',
    'policy-rejected',
  ])
  const structuredTransport = Boolean(
    (errCode && (nonFallbackCodes.has(errCode) || /^http-[45]\d{2}$/.test(errCode)))
    || errStage === 'proxy'
    || errStage === 'connect'
    || errStage === 'http',
  )
  return {
    failure: {
      code: 'upstream-error',
      stage: errStage ?? 'resolve',
      ...(structuredTransport && errCode ? { reason: errCode } : {}),
      ...(errStatus !== undefined ? { status: errStatus } : {}),
      message: '暂时无法获取 YouTube 直播',
      hint: '请确认代理可用，也可更新 yt-dlp 或登录 YouTube 后重试',
      detail,
    },
    fallbackEligible: !structuredTransport,
  }
}

function buildFormatFailure(info: unknown): PluginStreamResolveFailure {
  const raw = asRecord(info).formats
  const formats = Array.isArray(raw) ? raw.map(asRecord) : []
  const hls = formats.filter(item => typeof item.protocol === 'string' && /^m3u8(?:_native)?$/.test(item.protocol))
  const reason: YouTubeFormatFailure = !formats.length
    ? 'youtube-formats-empty'
    : hls.some(item => item.acodec === 'none' || item.vcodec === 'none')
      ? 'youtube-hls-separated'
      : hls.length
        ? 'youtube-hls-unsupported'
        : 'youtube-hls-missing'
  return { code: 'needs-manual-url', reason, ...YOUTUBE_FORMAT_FAILURES[reason] }
}

function selectAndBuildStream(
  canonicalUrl: string,
  info: unknown,
  handleId: string,
  req: PluginStreamResolveRequest,
): PluginStreamResolveResult {
  const data = asRecord(info)
  if (data.is_live !== true || (typeof data.live_status === 'string' && data.live_status !== 'is_live')) {
    return {
      ok: false,
      failure: {
        code: 'not-live',
        reason: 'offline',
        message: '该 YouTube 视频当前不是直播，暂不支持点播或直播回放',
        hint: MANUAL_URL_HINT,
      },
    }
  }

  const excludedIds = new Set(req.hlsOnly ? req.excludeFormatIds : undefined)
  const excludedCodecs = new Set(req.excludeVideoCodecs)
  const preferHardwareCodecs = req.preferHardwareCodecs !== false
  const preferLowBitrate = Boolean(req.preferLowBitrateCodec) && !(excludedCodecs.has('av1') && excludedCodecs.has('vp9'))
  const rankLowBitrate = preferLowBitrate && !req.hlsOnly
  const available = (format: YouTubeFormat): boolean => {
    if (excludedIds.has(format.format_id)) return false
    const codec = publicYoutubeCodec(format.vcodec)
    return !(codec && excludedCodecs.has(codec))
  }

  const hlsFormats = youtubeFormats(info).filter(available)
  const fullHls = preferLowBitrate || req.hlsOnly === true
  const includeHigherFpsSameHeight = req.preferHighestQuality === true && req.preferAdaptive === true && !rankLowBitrate && !req.hlsOnly
  const bestMuxedHeight = hlsFormats[0]?.height ?? 0
  const bestMuxedFpsAtBestHeight = hlsFormats
    .filter(f => f.height === bestMuxedHeight)
    .reduce((max, f) => Math.max(max, f.fps), 0)
  const allSeparatedHls = youtubeSeparatedHlsFormats(info, 0, rankLowBitrate, true, preferHardwareCodecs).filter(available)
  const separatedHlsFormats = fullHls
    ? allSeparatedHls
    : allSeparatedHls.filter(format =>
      format.height > bestMuxedHeight
      || (includeHigherFpsSameHeight && format.height === bestMuxedHeight && format.fps > bestMuxedFpsAtBestHeight),
    )
  const allHlsFormats = [...hlsFormats, ...separatedHlsFormats]
    .sort((a, b) => b.height - a.height || b.fps - a.fps || b.tbr - a.tbr)
  const bestHlsHeight = allHlsFormats[0]?.height ?? 0
  const bestHlsFpsAtBestHeight = allHlsFormats
    .filter(f => f.height === bestHlsHeight)
    .reduce((max, f) => Math.max(max, f.fps), 0)
  let adaptiveFormats = req.hlsOnly
    ? []
    : (includeHigherFpsSameHeight
      ? youtubeAdaptiveFormats(info, 0, rankLowBitrate, true, preferHardwareCodecs)
          .filter(format => available(format) && (
            format.height > bestHlsHeight
            || (format.height === bestHlsHeight && format.fps > bestHlsFpsAtBestHeight)
          ))
      : youtubeAdaptiveFormats(info, bestHlsHeight, rankLowBitrate, true, preferHardwareCodecs).filter(available))

  if (!allHlsFormats.length && !adaptiveFormats.length) {
    return { ok: false, failure: buildFormatFailure(info) }
  }

  const sortCandidates = (list: YouTubeFormat[]): YouTubeFormat[] => [...list].sort((a, b) => {
    const heightOrder = b.height - a.height
    if (req.hlsOnly) {
      return compatibleCodecRank(b.vcodec) - compatibleCodecRank(a.vcodec)
        || heightOrder || b.fps - a.fps
        || Number(Boolean(a.audioUrl)) - Number(Boolean(b.audioUrl))
        || b.tbr - a.tbr
    }
    const qualityOrder = heightOrder || b.fps - a.fps
    if (rankLowBitrate) {
      return qualityOrder
        || separatedVideoCodecRank(b.vcodec, b.height, true, preferHardwareCodecs)
          - separatedVideoCodecRank(a.vcodec, a.height, true, preferHardwareCodecs)
        || Number(Boolean(a.adaptive)) - Number(Boolean(b.adaptive))
        || bitrateOrder(a.tbr, b.tbr, true)
    }
    if (a.adaptive && b.adaptive) {
      return qualityOrder
        || Number(youtubeVideoCodec(b.vcodec) === 'vp9') - Number(youtubeVideoCodec(a.vcodec) === 'vp9')
        || b.tbr - a.tbr
    }
    if (a.audioUrl && b.audioUrl) {
      return qualityOrder
        || separatedVideoCodecRank(b.vcodec, b.height) - separatedVideoCodecRank(a.vcodec, a.height)
        || b.tbr - a.tbr
    }
    return qualityOrder || b.tbr - a.tbr
  })

  const buildResolved = (
    selected: YouTubeFormat,
    qualities: PluginStreamQualityOption[],
  ): PluginStreamResolveResult => {
    const selectedCodec = publicYoutubeCodec(selected.vcodec)
    const streamerName = sanitizeStreamerName(data.channel) ?? sanitizeStreamerName(data.uploader)
    const streamLabel = formatPlatformDisplayName(YOUTUBE_PLATFORM_LABEL, streamerName) ?? 'YouTube 直播'
    const videoId = typeof data.id === 'string' && YOUTUBE_VIDEO_ID_RE.test(data.id) ? data.id : undefined
    const channelId = typeof data.channel_id === 'string' && YOUTUBE_CHANNEL_ID_RE.test(data.channel_id) ? data.channel_id : undefined
    const streamUrl = selected.adaptive
      ? (hlsFormats[0]?.url ?? separatedHlsFormats[0]?.url ?? selected.url)
      : selected.url

    const stream: PluginResolvedStream = {
      platform: YOUTUBE_PLATFORM_ID,
      url: streamUrl,
      kind: 'hls',
      label: streamLabel,
      ...(streamerName ? { streamerName } : {}),
      channel: videoId ?? canonicalUrl,
      ...(videoId ? { danmakuRoom: `youtube:${videoId}` } : {}),
      ...(channelId ? { sourceRoom: channelId } : {}),
      requiresProxy: true,
      qualities,
      quality: selected.format_id,
      ...(selectedCodec ? { videoCodec: selectedCodec } : {}),
      ...(selected.audioUrl ? { audioUrl: selected.audioUrl } : {}),
      ...(selected.adaptive ? { adaptive: selected.adaptive } : {}),
      ...(selected.safeHeaders ? { headers: selected.safeHeaders } : {}),
      extractionHandleId: handleId,
      notes: [],
    }
    return { ok: true, stream }
  }

  if (!rankLowBitrate && !req.hlsOnly) {
    let formats = sortCandidates([...allHlsFormats, ...adaptiveFormats])
    const explicitLookupPool = [...hlsFormats, ...allSeparatedHls, ...adaptiveFormats]
    const requested = req.quality
    const explicit = requested && requested !== 'auto'
      ? formats.find(item => item.format_id === requested) ?? explicitLookupPool.find(item => item.format_id === requested)
      : undefined
    let selected = explicit ?? selectYouTubeFormat(formats, requested, req.preferAdaptive, false)
    if (!selected) {
      const allAdaptive = youtubeAdaptiveFormats(info, 0, false, true, preferHardwareCodecs).filter(available)
      if (selectYouTubeFormat(allAdaptive, requested, req.preferAdaptive, false)) {
        const existingIds = new Set(formats.map(item => item.format_id))
        const hlsHeightFps = new Set(allHlsFormats.map(item => `${item.height}:${item.fps}`))
        const extraAdaptive = allAdaptive.filter(item =>
          !existingIds.has(item.format_id)
          && (requested === item.format_id || !hlsHeightFps.has(`${item.height}:${item.fps}`)),
        )
        adaptiveFormats = [...adaptiveFormats, ...extraAdaptive]
        formats = sortCandidates([...allHlsFormats, ...adaptiveFormats])
        selected = selectYouTubeFormat(formats, requested, req.preferAdaptive, false)
      }
    }
    const byLabel = new Map<string, YouTubeFormat>()
    for (const item of formats) {
      const label = formatLabel(item)
      if (!byLabel.has(label)) byLabel.set(label, item)
    }
    if (selected) byLabel.set(formatLabel(selected), selected)
    const qualities = [...byLabel].map(([label, item]) => qualityOptionFor(item, label))
    if (!selected) {
      return {
        ok: false,
        failure: {
          code: 'unsupported-url',
          message: '当前 YouTube 直播不提供所选画质',
          hint: '请重新载入并选择可用画质',
          availableQualities: qualities,
        },
      }
    }
    return buildResolved(selected, qualities)
  }

  const allFormats = sortCandidates([...hlsFormats, ...separatedHlsFormats, ...adaptiveFormats])
  const byLabel = new Map<string, YouTubeFormat>()
  for (const item of allFormats) {
    const label = formatLabel(item)
    if (!byLabel.has(label)) byLabel.set(label, item)
  }
  const displayFormats = [...byLabel.values()]
  const requested = req.quality
  const explicitLookupPool = [...hlsFormats, ...allSeparatedHls, ...adaptiveFormats]
  const explicit = requested && requested !== 'auto'
    ? displayFormats.find(item => item.format_id === requested) ?? explicitLookupPool.find(item => item.format_id === requested)
    : undefined
  const selected = explicit ?? selectYouTubeFormat(
    requested && requested !== 'auto' ? allFormats : displayFormats,
    requested,
    Boolean(req.hlsOnly || req.preferAdaptive),
    rankLowBitrate,
  )
  if (!selected) {
    const qualities = [...byLabel].map(([label, item]) => qualityOptionFor(item, label))
    return {
      ok: false,
      failure: {
        code: 'unsupported-url',
        message: '当前 YouTube 直播不提供所选画质',
        hint: '请重新载入并选择可用画质',
        availableQualities: qualities,
      },
    }
  }
  byLabel.set(formatLabel(selected), selected)
  const qualities = [...byLabel].map(([label, item]) => qualityOptionFor(item, label))
  return buildResolved(selected, qualities)
}

/**
 * Select the authoritative YouTube resolve target:
 * - An explicit video input (`watch?v=...`, `youtu.be/<id>`, `/live/<id>`, `youtube:<11-char>`)
 *   is ALWAYS preserved and MUST NEVER be overwritten by a channel-ID `confirmedRoom` (`sourceRoom`).
 * - A channel input (`/@handle`, `/c/...`, `/channel/UC...`) may adopt a channel-kind `confirmedRoom`
 *   for stable channel resolution across handle renames.
 */
export function selectYouTubeResolveTarget(req: Pick<PluginStreamResolveRequest, 'input' | 'confirmedRoom'>): ParsedYouTubeTarget | null {
  const inputTarget = parseYouTubeTarget(req.input, { allowBareId: true })
  if (inputTarget?.kind === 'video') {
    return inputTarget
  }
  const confirmedTarget = req.confirmedRoom
    ? parseYouTubeTarget(req.confirmedRoom, { allowBareId: true })
    : null
  if (inputTarget?.kind === 'channel') {
    return confirmedTarget?.kind === 'channel' ? confirmedTarget : inputTarget
  }
  return confirmedTarget
}

async function readStrictAuthStatus(
  auth: Pick<PluginAuthContext, 'getStatus'>,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly status: PluginPlatformAuthStatus } | { readonly ok: false; readonly failure: PluginStreamResolveFailure }> {
  if (signal?.aborted) {
    return {
      ok: false,
      failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' },
    }
  }
  try {
    const status = await auth.getStatus(YOUTUBE_PLATFORM_ID)
    if (signal?.aborted) {
      return {
        ok: false,
        failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' },
      }
    }
    if (!status || typeof status.revision !== 'string' || typeof status.loggedIn !== 'boolean' || typeof status.busy !== 'boolean') {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          reason: 'auth-unavailable',
          message: '无法确认 YouTube 登录状态，请重试',
        },
      }
    }
    if (status.busy) {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          reason: 'auth-busy',
          message: 'YouTube 账号正在登录或退出，请稍后重试',
        },
      }
    }
    return { ok: true, status }
  } catch (error) {
    return {
      ok: false,
      failure: {
        code: 'upstream-error',
        stage: 'resolve',
        reason: signal?.aborted ? 'cancelled' : 'auth-unavailable',
        message: signal?.aborted ? '取流操作已取消' : '无法确认 YouTube 登录状态，请重试',
        detail: sanitizeDiagnosticDetail(error),
      },
    }
  }
}

export async function resolveYouTubeStream(
  req: PluginStreamResolveRequest,
  deps: YouTubeStreamResolverDeps,
  signal?: AbortSignal,
): Promise<PluginStreamResolveResult> {
  const target = selectYouTubeResolveTarget(req)
  if (!target) {
    return {
      ok: false,
      failure: {
        code: 'unsupported-url',
        message: '请输入有效的 YouTube 直播视频或频道地址',
        hint: MANUAL_URL_HINT,
      },
    }
  }
  if (!deps.tools?.runYtDlp) {
    return {
      ok: false,
      failure: {
        code: 'upstream-error',
        stage: 'resolve',
        message: 'YouTube 取流工具不可用',
        hint: '请检查应用安装是否完整',
      },
    }
  }

  const authGuard = deps.authGuard
  const canonicalUrl = target.canonicalUrl
  const adaptiveRequested = req.hlsOnly !== true && req.hint?.youtubeAdaptive !== false

  const genBefore = authGuard?.getAuthGeneration() ?? 0
  let statusBefore: PluginPlatformAuthStatus | null = null
  if (deps.auth) {
    const checked = await readStrictAuthStatus(deps.auth, signal)
    if (!checked.ok) {
      return { ok: false, failure: checked.failure }
    }
    statusBefore = checked.status
    if ((authGuard?.getAuthGeneration() ?? 0) !== genBefore) {
      return {
        ok: false,
        failure: { code: 'upstream-error', stage: 'resolve', reason: 'auth-changed', message: '账号状态已变更，请重试' },
      }
    }
  } else if (signal?.aborted) {
    return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' } }
  }

  // Only forward an explicitly Main-authorized handle; NEVER unilaterally reuse a plugin-local cached handle.
  const explicitHandleId = req.extractionHandleId && req.extractionHandleId.trim()
    ? req.extractionHandleId.trim()
    : undefined

  let ytResult: PluginYtDlpRunResult | null = null
  let effectiveAdaptive = adaptiveRequested
  let primaryFailure: PluginStreamResolveFailure | null = null

  try {
    ytResult = await deps.tools.runYtDlp({
      url: canonicalUrl,
      platform: YOUTUBE_PLATFORM_ID,
      adaptive: adaptiveRequested,
      ...(explicitHandleId ? { reuseHandleId: explicitHandleId } : {}),
    }, signal)
  } catch (error) {
    const classified = classifyYtDlpError(error, signal)
    primaryFailure = classified.failure
    // Non-adaptive fallback when adaptive extraction fails with a non-terminal error.
    if (
      adaptiveRequested
      && classified.fallbackEligible
      && !signal?.aborted
      && (authGuard?.getAuthGeneration() ?? 0) === genBefore
    ) {
      try {
        ytResult = await deps.tools.runYtDlp({
          url: canonicalUrl,
          platform: YOUTUBE_PLATFORM_ID,
          adaptive: false,
        }, signal)
        effectiveAdaptive = false
        primaryFailure = null
      } catch (fallbackError) {
        primaryFailure = classifyYtDlpError(fallbackError, signal).failure
      }
    }
  }

  if (!ytResult) {
    return {
      ok: false,
      failure: primaryFailure ?? {
        code: 'upstream-error',
        stage: 'resolve',
        message: '暂时无法获取 YouTube 直播',
        hint: '请确认代理可用，也可更新 yt-dlp 或登录 YouTube 后重试',
      },
    }
  }

  let resolved = selectAndBuildStream(canonicalUrl, ytResult.info, ytResult.handleId, req)

  // If adaptive extraction returned a live broadcast with no usable formats (and wasn't an explicit reused handle),
  // attempt one fresh non-adaptive HLS fallback before reporting format failure.
  if (
    !resolved.ok
    && resolved.failure.code === 'needs-manual-url'
    && effectiveAdaptive
    && !explicitHandleId
    && !signal?.aborted
    && (authGuard?.getAuthGeneration() ?? 0) === genBefore
  ) {
    try {
      const fallbackResult = await deps.tools.runYtDlp({
        url: canonicalUrl,
        platform: YOUTUBE_PLATFORM_ID,
        adaptive: false,
      }, signal)
      const fallbackResolved = selectAndBuildStream(canonicalUrl, fallbackResult.info, fallbackResult.handleId, {
        ...req,
        hlsOnly: true,
      })
      if (fallbackResolved.ok) {
        ytResult = fallbackResult
        effectiveAdaptive = false
        resolved = fallbackResolved
      }
    } catch {
      // Keep the primary structured format failure.
    }
  }

  // Final auth verification: await getStatus first, then SYNCHRONOUSLY check authGeneration,
  // busy state, revision, loggedIn, and abort signal so an auth:changed event arriving while
  // getStatus was suspended can never slip past.
  if (signal?.aborted) {
    return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' } }
  }
  if (deps.auth && statusBefore) {
    const checkedAfter = await readStrictAuthStatus(deps.auth, signal)
    const genAfter = authGuard?.getAuthGeneration() ?? 0
    if (!checkedAfter.ok) {
      return { ok: false, failure: checkedAfter.failure }
    }
    if (
      genAfter !== genBefore
      || checkedAfter.status.revision !== statusBefore.revision
      || checkedAfter.status.loggedIn !== statusBefore.loggedIn
    ) {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          reason: 'auth-changed',
          message: '账号状态已变更，请重试',
        },
      }
    }
  } else if ((authGuard?.getAuthGeneration() ?? 0) !== genBefore) {
    return {
      ok: false,
      failure: {
        code: 'upstream-error',
        stage: 'resolve',
        reason: 'auth-changed',
        message: '账号状态已变更，请重试',
      },
    }
  }

  return resolved
}
