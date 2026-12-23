/**
 * Generic anonymous yt-dlp stream resolver for `fy1.platform-ytdlp-generic`.
 * Strictly zero-credential: invokes Main's anonymous generic yt-dlp bridge (`anonymous: true`, `allowGeneric: true`),
 * sanitizes extracted stream URLs and playback headers, and selects muxed/HLS/adaptive qualities.
 */

import type {
  PluginResolvedStream,
  PluginStreamQualityOption,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
  PluginToolsContext,
} from '../../../../packages/plugin-sdk'

export const GENERIC_YTDLP_PLATFORM_ID = 'ytdlp-generic'
export const GENERIC_YTDLP_PLATFORM_LABEL = '通用取流'
const MAX_URL_LENGTH = 8192
const ALLOWED_PLAYBACK_HEADERS = new Map<string, string>([
  ['user-agent', 'User-Agent'],
  ['referer', 'Referer'],
  ['origin', 'Origin'],
  ['accept', 'Accept'],
  ['accept-language', 'Accept-Language'],
])
const NON_MEDIA_EXTENSIONS = new Set(['mhtml', 'vtt', 'srt', 'ass', 'lrc', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'json', 'xml', 'txt'])
const PROGRESSIVE_VIDEO_EXTS = new Set(['mp4', 'flv', 'webm', 'ts', 'm4v', 'mkv', 'mov'])
const AUDIO_EXTS = new Set(['m4a', 'webm', 'opus', 'aac', 'mp3', 'ogg', 'mp4'])

interface RawYtDlpFormat {
  readonly format_id?: unknown
  readonly format_note?: unknown
  readonly url?: unknown
  readonly manifest_url?: unknown
  readonly protocol?: unknown
  readonly height?: unknown
  readonly width?: unknown
  readonly fps?: unknown
  readonly tbr?: unknown
  readonly vcodec?: unknown
  readonly acodec?: unknown
  readonly ext?: unknown
  readonly source_preference?: unknown
  readonly language_preference?: unknown
  readonly http_headers?: unknown
}

interface RawYtDlpInfo extends RawYtDlpFormat {
  readonly id?: unknown
  readonly title?: unknown
  readonly uploader?: unknown
  readonly channel?: unknown
  readonly extractor?: unknown
  readonly extractor_key?: unknown
  readonly webpage_url?: unknown
  readonly is_live?: unknown
  readonly live_status?: unknown
  readonly formats?: readonly RawYtDlpFormat[]
}

interface ParsedFormat {
  readonly formatId: string
  readonly url: string
  readonly kind: 'hls' | 'progressive'
  readonly ext: string
  readonly hasVideo: boolean
  readonly hasAudio: boolean
  readonly unknownCodecs: boolean
  readonly height: number
  readonly fps: number
  readonly tbr: number
  readonly sourcePreference: number
  readonly vcodec: string
  readonly acodec: string
  readonly videoCodecTag?: 'hevc' | 'av1' | 'vp9'
  readonly headers?: Record<string, string>
}

interface QualityCandidate {
  readonly id: string
  readonly label: string
  readonly primary: ParsedFormat
  readonly audio?: ParsedFormat
  readonly adaptive: boolean
  readonly height: number
  readonly fps: number
  readonly tbr: number
}

function asTrimmedString(value: unknown, maxLen = 256): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  if (!clean) return null
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean
}

function asFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function asSignedNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function normalizePublicHttpUrl(raw: string, allowBareDomain = false): URL | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) return null
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  if (!hasScheme && !allowBareDomain) return null
  const candidate = hasScheme ? trimmed : (trimmed.includes('.') && !trimmed.startsWith('/') ? `https://${trimmed}` : '')
  if (!candidate) return null
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    return null
  }
  if (!hasScheme && !parsed.hostname.includes('.')) return null
  return parsed
}

export function sanitizePlaybackHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const canonical = ALLOWED_PLAYBACK_HEADERS.get(key.trim().toLowerCase())
    if (!canonical || typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 2048 || /[\r\n\x00-\x1f\x7f]/.test(trimmed)) continue
    if (canonical === 'Referer' || canonical === 'Origin') {
      const safeRef = normalizePublicHttpUrl(trimmed)
      if (!safeRef) continue
      out[canonical] = canonical === 'Origin' ? safeRef.origin : safeRef.href
      continue
    }
    out[canonical] = trimmed
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function classifyVideoCodecTag(vcodec: string): 'hevc' | 'av1' | 'vp9' | undefined {
  const lower = vcodec.toLowerCase()
  if (/^(?:av01|av1)(?:\.|$)/.test(lower)) return 'av1'
  if (/^vp0?9(?:\.|$)/.test(lower)) return 'vp9'
  if (/^(?:hev1|hvc1|hevc|h265)(?:\.|$)/.test(lower)) return 'hevc'
  return undefined
}

function inferKind(protocol: string, url: URL, ext: string): 'hls' | 'progressive' | null {
  const proto = protocol.toLowerCase()
  const pathLower = url.pathname.toLowerCase()
  if (proto === 'm3u8' || proto === 'm3u8_native' || pathLower.endsWith('.m3u8') || pathLower.endsWith('.m3u')) {
    return 'hls'
  }
  if (proto === 'http_dash_segments' || proto === 'dash' || proto === 'mhtml' || proto === 'rtsp' || proto === 'rtmp') {
    return null
  }
  if (NON_MEDIA_EXTENSIONS.has(ext)) return null
  if (!proto || proto === 'https' || proto === 'http' || proto === 'https_native' || proto === 'http_native') {
    if (!ext || PROGRESSIVE_VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) {
      return 'progressive'
    }
  }
  return null
}

function parseRawFormat(
  raw: RawYtDlpFormat,
  fallbackId: string,
  topHeaders?: Record<string, string>,
): ParsedFormat | null {
  const protocol = typeof raw.protocol === 'string' ? raw.protocol.trim().toLowerCase() : ''
  const rawUrl = typeof raw.url === 'string' && raw.url.trim()
    ? raw.url.trim()
    : (typeof raw.manifest_url === 'string' && raw.manifest_url.trim() ? raw.manifest_url.trim() : '')
  const parsedUrl = normalizePublicHttpUrl(rawUrl)
  if (!parsedUrl) return null

  const ext = typeof raw.ext === 'string' ? raw.ext.trim().toLowerCase() : ''
  const kind = inferKind(protocol, parsedUrl, ext)
  if (!kind) return null

  const vcodec = typeof raw.vcodec === 'string' ? raw.vcodec.trim() : ''
  const acodec = typeof raw.acodec === 'string' ? raw.acodec.trim() : ''
  const explicitNoVideo = vcodec.toLowerCase() === 'none'
  const explicitNoAudio = acodec.toLowerCase() === 'none'
  if (explicitNoVideo && explicitNoAudio) return null

  const unknownCodecs = !vcodec && !acodec
  const hasVideo = !explicitNoVideo && (Boolean(vcodec) || kind === 'hls' || PROGRESSIVE_VIDEO_EXTS.has(ext) || unknownCodecs)
  const hasAudio = !explicitNoAudio && (Boolean(acodec) || kind === 'hls' || unknownCodecs || (!hasVideo && AUDIO_EXTS.has(ext)))
  if (!hasVideo && !hasAudio) return null

  const formatId = asTrimmedString(raw.format_id, 64) ?? fallbackId
  const headers = sanitizePlaybackHeaders(raw.http_headers) ?? topHeaders
  const height = Math.round(asFiniteNumber(raw.height))
  const fps = Math.round(asFiniteNumber(raw.fps))
  const tbr = asFiniteNumber(raw.tbr)

  return {
    formatId,
    url: parsedUrl.href,
    kind,
    ext,
    hasVideo,
    hasAudio,
    unknownCodecs,
    height,
    fps,
    tbr,
    sourcePreference: asSignedNumber(raw.source_preference),
    vcodec,
    acodec,
    ...(vcodec ? { videoCodecTag: classifyVideoCodecTag(vcodec) } : {}),
    ...(headers ? { headers } : {}),
  }
}

function qualityLabel(height: number, fps: number, fallbackId: string): string {
  if (height > 0) {
    return fps >= 48 ? `${height}p${fps}` : `${height}p`
  }
  return fallbackId
}

function qualityKey(candidate: { height: number; fps: number; formatId: string }): string {
  if (candidate.height > 0) {
    return candidate.fps >= 48 ? `${candidate.height}p${candidate.fps}` : `${candidate.height}p`
  }
  return candidate.formatId
}

function compareFormats(a: ParsedFormat, b: ParsedFormat): number {
  if (a.height !== b.height) return b.height - a.height
  if (a.fps !== b.fps) return b.fps - a.fps
  if (a.kind !== b.kind) return a.kind === 'hls' ? -1 : 1
  if (a.sourcePreference !== b.sourcePreference) return b.sourcePreference - a.sourcePreference
  if (a.tbr !== b.tbr) return b.tbr - a.tbr
  return a.formatId.localeCompare(b.formatId)
}

function pickBestAudioForKind(
  audios: readonly ParsedFormat[],
  kind: 'hls' | 'progressive',
): ParsedFormat | undefined {
  const pool = audios.filter(f => f.kind === kind)
  if (pool.length === 0) return undefined
  return [...pool].sort((a, b) => {
    const aAac = /^(?:mp4a|aac)/i.test(a.acodec) ? 1 : 0
    const bAac = /^(?:mp4a|aac)/i.test(b.acodec) ? 1 : 0
    if (aAac !== bAac) return bAac - aAac
    if (a.tbr !== b.tbr) return b.tbr - a.tbr
    return a.formatId.localeCompare(b.formatId)
  })[0]
}

function inferInputContainer(fmt: ParsedFormat, audio?: ParsedFormat): 'fmp4' | 'ts' | 'flv' | undefined {
  const ext = fmt.ext.toLowerCase()
  const audioExt = audio?.ext.toLowerCase() ?? ''
  if (ext === 'flv') return 'flv'
  if (ext === 'ts') return 'ts'
  if (
    ext === 'mp4'
    || ext === 'm4v'
    || ext === 'm4s'
    || ext === 'webm'
    || ext === 'mkv'
    || ext === 'mov'
    || audioExt === 'm4a'
    || audioExt === 'mp4'
    || audioExt === 'webm'
    || audioExt === 'opus'
  ) {
    // Non-ADTS containers already carry codec extradata (avcC/esds/OpusHead), so FFmpeg must NOT run aac_adtstoasc.
    return 'fmp4'
  }
  return undefined
}

function buildCandidates(
  info: RawYtDlpInfo,
  req: PluginStreamResolveRequest,
): QualityCandidate[] {
  const topHeaders = sanitizePlaybackHeaders(info.http_headers)
  const excludeIds = new Set((req.excludeFormatIds ?? []).map(id => id.trim()).filter(Boolean))
  const parsed: ParsedFormat[] = []

  const rawFormats = Array.isArray(info.formats) ? info.formats : []
  for (let i = 0; i < rawFormats.length; i++) {
    const item = parseRawFormat(rawFormats[i]!, `fmt-${i + 1}`, topHeaders)
    if (item && !excludeIds.has(item.formatId)) parsed.push(item)
  }

  // Single-format extractors often populate top-level `url`/`manifest_url` with empty `formats`.
  if (parsed.length === 0) {
    const top = parseRawFormat(info, 'default', topHeaders)
    if (top && !excludeIds.has(top.formatId)) parsed.push(top)
  }

  const hlsOnly = req.hlsOnly === true
  const filtered = hlsOnly ? parsed.filter(f => f.kind === 'hls') : parsed
  if (filtered.length === 0) return []

  const muxed = filtered.filter(f => f.hasVideo && f.hasAudio).sort(compareFormats)
  const videoOnly = filtered.filter(f => f.hasVideo && !f.hasAudio).sort(compareFormats)
  const audioOnly = filtered.filter(f => !f.hasVideo && f.hasAudio)
  const bestHlsAudio = pickBestAudioForKind(audioOnly, 'hls')
  const bestProgressiveAudio = pickBestAudioForKind(audioOnly, 'progressive')

  const byKey = new Map<string, QualityCandidate>()
  const addCandidate = (candidate: QualityCandidate) => {
    const existing = byKey.get(candidate.id)
    if (!existing) {
      byKey.set(candidate.id, candidate)
      return
    }
    // Prefer muxed over separated dual-input at the same quality tier; otherwise prefer higher bitrate.
    if (existing.adaptive && !candidate.adaptive) {
      byKey.set(candidate.id, candidate)
    } else if (existing.adaptive === candidate.adaptive && candidate.tbr > existing.tbr) {
      byKey.set(candidate.id, candidate)
    }
  }

  for (const fmt of muxed) {
    const id = qualityKey(fmt)
    addCandidate({
      id,
      label: qualityLabel(fmt.height, fmt.fps, fmt.formatId),
      primary: fmt,
      adaptive: false,
      height: fmt.height,
      fps: fmt.fps,
      tbr: fmt.tbr,
    })
  }

  // Pair separated video-only streams strictly with matching-transport audio (`hls`+`hls` or `progressive`+`progressive`).
  for (const fmt of videoOnly) {
    const matchedAudio = fmt.kind === 'hls' ? bestHlsAudio : bestProgressiveAudio
    if (!matchedAudio) continue
    const id = qualityKey(fmt)
    addCandidate({
      id,
      label: qualityLabel(fmt.height, fmt.fps, fmt.formatId),
      primary: fmt,
      audio: matchedAudio,
      adaptive: true,
      height: fmt.height,
      fps: fmt.fps,
      tbr: fmt.tbr + matchedAudio.tbr,
    })
  }

  if (byKey.size === 0 && videoOnly.length > 0) {
    for (const fmt of videoOnly) {
      const id = qualityKey(fmt)
      addCandidate({
        id,
        label: qualityLabel(fmt.height, fmt.fps, fmt.formatId),
        primary: fmt,
        adaptive: false,
        height: fmt.height,
        fps: fmt.fps,
        tbr: fmt.tbr,
      })
    }
  }

  // Fallback for audio-only streams (e.g. radio / spaces) if no video stream exists.
  if (byKey.size === 0 && audioOnly.length > 0) {
    const audio = bestHlsAudio ?? bestProgressiveAudio ?? audioOnly[0]!
    byKey.set('audio', {
      id: 'audio',
      label: '仅音频',
      primary: audio,
      adaptive: false,
      height: 0,
      fps: 0,
      tbr: audio.tbr,
    })
  }

  return [...byKey.values()].sort((a, b) => {
    if (a.height !== b.height) return b.height - a.height
    if (a.fps !== b.fps) return b.fps - a.fps
    if (a.adaptive !== b.adaptive) return a.adaptive ? 1 : -1
    if (a.tbr !== b.tbr) return b.tbr - a.tbr
    return a.id.localeCompare(b.id)
  })
}

function selectCandidate(
  candidates: readonly QualityCandidate[],
  req: PluginStreamResolveRequest,
): QualityCandidate {
  const requested = req.quality?.trim()
  if (requested && requested !== 'auto' && requested !== 'best') {
    const exact = candidates.find(c => c.id === requested || c.primary.formatId === requested)
    if (exact) return exact
  }
  const maxQ = typeof req.maxQuality === 'number' && Number.isFinite(req.maxQuality) && req.maxQuality > 0
    ? req.maxQuality
    : undefined
  const bounded = maxQ !== undefined
    ? candidates.filter(c => c.height === 0 || c.height <= maxQ)
    : candidates
  const pool = bounded.length > 0 ? bounded : candidates

  if (req.preferHighestQuality || requested === 'best') {
    return pool[0]!
  }
  // Default auto preference: highest quality <= 1080p when available, otherwise highest available.
  const atOrBelow1080 = pool.find(c => c.height > 0 && c.height <= 1080)
  return atOrBelow1080 ?? pool[0]!
}

function classifyGenericError(error: unknown): PluginStreamResolveResult {
  const errObj = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown; detail?: unknown }) : null
  const code = typeof errObj?.code === 'string' ? errObj.code : ''
  const rawMessage = error instanceof Error ? error.message : (typeof errObj?.message === 'string' ? errObj.message : '')

  if (code === 'cancelled') {
    return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '已取消取流' } }
  }
  if (code === 'timeout') {
    return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'timeout', message: '通用匿名取流超时，请检查网络或代理设置' } }
  }
  if (code === 'host-not-allowed') {
    return {
      ok: false,
      failure: {
        code: 'restricted',
        stage: 'resolve',
        reason: 'host-not-allowed',
        message: rawMessage || '目标地址不允许通过通用匿名模式提取',
      },
    }
  }
  if (code === 'not-live') {
    return {
      ok: false,
      failure: {
        code: 'not-live',
        stage: 'resolve',
        reason: 'not-live',
        message: rawMessage || '目标频道当前未开播或直播已结束',
      },
    }
  }
  if (code === 'sign-in') {
    return {
      ok: false,
      failure: {
        code: 'restricted',
        stage: 'resolve',
        reason: 'anonymous-restricted',
        message: rawMessage || '目标网站需要登录或触发风控，匿名通用模式暂不支持',
        hint: '如属于主流直播平台，建议在「设置 > 插件」安装对应专用平台插件以支持登录与弹幕',
      },
    }
  }
  if (code === 'geo-restricted') {
    return {
      ok: false,
      failure: {
        code: 'restricted',
        stage: 'resolve',
        reason: 'geo-restricted',
        message: rawMessage || '目标内容受地区限制，无法匿名访问',
      },
    }
  }
  if (code === 'unsupported-url') {
    return {
      ok: false,
      failure: {
        code: 'unsupported-url',
        stage: 'resolve',
        reason: 'unsupported-url',
        message: rawMessage || '该网址暂不支持通用匿名取流，未找到可播放媒体',
      },
    }
  }
  if (code.startsWith('proxy-') || code === 'socks4-unsupported' || code === 'tls-certificate' || code === 'dns-failed') {
    return {
      ok: false,
      failure: {
        code: 'upstream-error',
        stage: code.startsWith('proxy-') || code === 'socks4-unsupported' ? 'proxy' : 'connect',
        reason: code,
        message: rawMessage || '网络或代理连接失败，请检查网络设置',
      },
    }
  }
  return {
    ok: false,
    failure: {
      code: 'upstream-error',
      stage: 'resolve',
      reason: code || 'generic-ytdlp-failed',
      message: rawMessage || '通用匿名取流失败，请检查链接状态与网络环境',
    },
  }
}

export async function resolveGenericYtDlpStream(
  req: PluginStreamResolveRequest,
  tools: PluginToolsContext | undefined,
  signal: AbortSignal,
): Promise<PluginStreamResolveResult> {
  if (signal.aborted) {
    return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '已取消取流' } }
  }
  if (!tools) {
    return {
      ok: false,
      failure: {
        code: 'upstream-error',
        stage: 'resolve',
        message: '当前宿主未开放 yt-dlp 工具能力，无法执行通用网站取流',
      },
    }
  }
  const parsedUrl = normalizePublicHttpUrl(req.input, true)
  if (!parsedUrl) {
    return {
      ok: false,
      failure: {
        code: 'unsupported-url',
        stage: 'resolve',
        message: '请输入有效的 HTTP/HTTPS 公开网址（不支持含账号密码的链接）',
      },
    }
  }

  let info: RawYtDlpInfo
  try {
    const res = await tools.runYtDlp(
      {
        url: parsedUrl.href,
        platform: GENERIC_YTDLP_PLATFORM_ID,
        adaptive: false,
        anonymous: true,
        allowGeneric: true,
      },
      signal,
    )
    if (signal.aborted) {
      return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '已取消取流' } }
    }
    if (!res || !res.info || typeof res.info !== 'object') {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          message: '通用匿名提取未返回有效媒体信息',
        },
      }
    }
    info = res.info as RawYtDlpInfo
  } catch (error) {
    if (signal.aborted) {
      return { ok: false, failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '已取消取流' } }
    }
    return classifyGenericError(error)
  }

  const candidates = buildCandidates(info, req)
  if (candidates.length === 0) {
    return {
      ok: false,
      failure: {
        code: 'upstream-error',
        stage: 'resolve',
        reason: 'no-playable-stream',
        message: req.hlsOnly
          ? '该网址当前未提供可用的 HLS 直播流'
          : '未能从该网页提取到可播放的视频或直播流',
        hint: '若目标站点为加密或需登录内容，匿名通用模式可能无法提取',
      },
    }
  }

  const chosen = selectCandidate(candidates, req)
  const siteName = asTrimmedString(info.extractor_key, 48) ?? parsedUrl.hostname
  const uploader = asTrimmedString(info.uploader, 80) ?? asTrimmedString(info.channel, 80)
  const title = asTrimmedString(info.title, 100)
  const label = uploader
    ? `${siteName} · ${uploader}`
    : title
      ? `${siteName} · ${title}`
      : `${GENERIC_YTDLP_PLATFORM_LABEL} · ${parsedUrl.hostname}`
  const itemId = asTrimmedString(info.id, 96)
  const channel = itemId ? `${siteName.toLowerCase()}:${itemId}` : parsedUrl.hostname

  const qualities: PluginStreamQualityOption[] = [
    { id: 'auto', label: '自动' },
    ...candidates.map(c => ({
      id: c.id,
      label: c.label,
      ...(c.height > 0 ? { height: c.height } : {}),
      ...(c.fps > 0 ? { fps: c.fps } : {}),
      ...(c.adaptive ? { adaptive: true } : {}),
      ...(c.primary.videoCodecTag ? { videoCodec: c.primary.videoCodecTag } : {}),
    })),
  ]

  const mergedHeaders = chosen.primary.headers ?? chosen.audio?.headers
  const inputContainer = inferInputContainer(chosen.primary, chosen.audio)
  // NOTE: Never populate YouTube-specific `stream.adaptive` (`*.googlevideo.com`-only pipe puller).
  // Separated generic video + audio streams use Main's general dual-input `url` + `audioUrl` pipeline
  // where FFmpeg auto-probes container formats (WebM/MP4/M4A/Opus/HLS) cleanly without `-f mov`.
  const stream: PluginResolvedStream = {
    platform: GENERIC_YTDLP_PLATFORM_ID,
    url: chosen.primary.url,
    ...(chosen.audio ? { audioUrl: chosen.audio.url } : {}),
    kind: chosen.primary.kind,
    ...(chosen.primary.videoCodecTag ? { videoCodec: chosen.primary.videoCodecTag } : {}),
    ...(inputContainer ? { inputContainer } : {}),
    label,
    ...(uploader ? { streamerName: uploader } : {}),
    channel,
    ...(mergedHeaders ? { headers: mergedHeaders } : {}),
    requiresProxy: true,
    notes: ['当前通过通用匿名模式 (yt-dlp) 取流，不含弹幕与登录态'],
    quality: chosen.id,
    qualities,
  }

  return { ok: true, stream }
}
