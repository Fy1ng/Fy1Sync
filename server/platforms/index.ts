/** Platform dispatch: pick a resolver from the user's input, or treat it as direct media. */

import { resolveBilibili, parseBilibiliRoom } from './bilibili'
import { resolveDouyu, parseDouyuRoom } from './douyu'
import { resolveDouyin } from './douyin'
import { parseDouyinInput } from '../../src/core/douyinInput'
import { extractFallbackHttpUrl, normalizeHttpLikeUrl } from '../../src/core/mediaSources'
import { isRtmpScheme, isRtmpUrl, parseRtmpUrl } from '../../src/core/rtmpUrl'
import { resolveHuya, parseHuyaRoom } from './huya'
import { resolveTwitch, parseTwitchChannel } from './twitch'
import { resolveYouTube, parseYouTubeUrl } from './youtube'
import { failure, type PlatformKind, type ResolveResult, type ResolverDeps } from './types'
import { mediaUrlCredentials } from '../mediaCredentials'
import { pluginRequiredFailure, type PlatformHostRouter } from '../../electron/plugins/platformHost'

export interface ResolveStreamHostOptions {
  readonly platformHost?: PlatformHostRouter
  readonly builtinPlatformsEnabled?: boolean
  readonly signal?: AbortSignal
}

export type { PlatformKind, QualityOption, ResolveResult, ResolvedStream, ResolverDeps, VideoCodec, YouTubeLowBitrateCodec } from './types'
export { parseBilibiliRoom, parseDouyuRoom, parseHuyaRoom, parseTwitchChannel, parseYouTubeUrl }

const MEDIA_EXTENSIONS = ['.m3u8', '.m3u', '.mp4', '.m4v', '.m4s', '.flv', '.xs', '.webm', '.mov', '.mkv', '.ts', '.m2ts', '.aac']

/** Which resolver an input belongs to. `explicit` lets the UI override the guess. */
export function detectPlatform(
  input: string,
  explicit?: PlatformKind,
  platformHost?: PlatformHostRouter,
): PlatformKind | null {
  if (platformHost) return platformHost.detectPlatform(input, explicit)
  if (explicit) return explicit
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  if (isRtmpScheme(trimmed)) return 'direct'
  if (looksLikeDirectMedia(trimmed)) return 'direct'
  if (!/^\d+$/.test(trimmed) && parseDouyinInput(trimmed)) return 'douyin'

  let host = ''
  try {
    host = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`).hostname.toLowerCase()
  } catch {
    return null
  }
  if (/(^|\.)twitch\.tv$/.test(host)) return 'twitch'
  if (/(^|\.)douyu\.com$/.test(host)) return 'douyu'
  if (/(^|\.)bilibili\.com$/.test(host)) return 'bilibili'
  if (['huya.com', 'www.huya.com', 'm.huya.com'].includes(host)) return 'huya'
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'].includes(host)) return 'youtube'
  return /^https?:\/\//i.test(trimmed) ? 'direct' : null
}

export function looksLikeDirectMedia(input: string): boolean {
  if (isRtmpUrl(input)) return true
  const normalized = normalizeHttpLikeUrl(input)
  if (!normalized) return false
  let path: string
  try {
    path = new URL(normalized).pathname.toLowerCase()
  } catch {
    return false
  }
  return MEDIA_EXTENSIONS.some((extension) => path.endsWith(extension))
}

export async function resolveStream(
  input: string,
  deps: ResolverDeps,
  explicit?: PlatformKind,
  hostOptions?: ResolveStreamHostOptions,
): Promise<ResolveResult> {
  const platformHost = hostOptions?.platformHost
  if (platformHost?.whenCatalogPrepared) {
    const prep = await platformHost.whenCatalogPrepared(hostOptions?.signal)
    if (!prep.ok) {
      return {
        ok: false,
        failure: {
          code: 'upstream-error',
          stage: 'resolve',
          reason: prep.reason === 'aborted' ? 'cancelled' : 'catalog-unavailable',
          message: prep.message,
        },
      }
    }
  }
  const platform = detectPlatform(input, explicit, platformHost)
  const builtinEnabled = hostOptions?.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? true

  if (platform && platform !== 'direct') {
    if (platformHost && (platformHost.isPluginOwned(platform) || !builtinEnabled)) {
      const normalizedFallbackUrl = extractFallbackHttpUrl(input)
      const fallbackPlatform = !platformHost.isPluginOwned(platform) && !builtinEnabled && normalizedFallbackUrl
        ? platformHost.getFallbackPlatformId()
        : null
      const targetPlatform = fallbackPlatform ?? platform
      const effectiveInput = fallbackPlatform && normalizedFallbackUrl ? normalizedFallbackUrl : input
      const delegated = await platformHost.resolveStream(targetPlatform, {
        input: effectiveInput,
        platform: targetPlatform,
        ...(deps.quality !== undefined ? { quality: deps.quality } : {}),
        ...(deps.preferAdaptive !== undefined ? { preferAdaptive: deps.preferAdaptive } : {}),
        ...(deps.preferHighestQuality !== undefined ? { preferHighestQuality: deps.preferHighestQuality } : {}),
        ...(deps.compactStream !== undefined ? { compactStream: deps.compactStream } : {}),
        ...(deps.hlsOnly !== undefined ? { hlsOnly: deps.hlsOnly } : {}),
        ...(deps.preferLowBitrateCodec !== undefined ? { preferLowBitrateCodec: deps.preferLowBitrateCodec } : {}),
        ...(deps.preferHardwareCodecs !== undefined ? { preferHardwareCodecs: deps.preferHardwareCodecs } : {}),
        ...(deps.excludeVideoCodecs?.length ? { excludeVideoCodecs: [...deps.excludeVideoCodecs] } : {}),
        ...(deps.excludeFormatIds?.length ? { excludeFormatIds: [...deps.excludeFormatIds] } : {}),
        ...(deps.disableDolby !== undefined ? { disableDolby: deps.disableDolby } : {}),
        ...(deps.excludeFormats?.size ? { excludeFormats: [...deps.excludeFormats] } : {}),
        ...(deps.requiredVideoCodec ? { requiredVideoCodec: deps.requiredVideoCodec } : {}),
        ...(deps.preferredVideoCodec ? { preferredVideoCodec: deps.preferredVideoCodec } : {}),
        ...(deps.requiredAudioCodec ? { requiredAudioCodec: deps.requiredAudioCodec } : {}),
        ...(deps.maxQuality !== undefined ? { maxQuality: deps.maxQuality } : {}),
        ...(deps.lineAttempt !== undefined ? { lineAttempt: deps.lineAttempt } : {}),
        ...(deps.excludeEndpoints?.size ? { excludeEndpoints: [...deps.excludeEndpoints] } : {}),
        ...(deps.douyuRoomIdentity?.room ? { confirmedRoom: deps.douyuRoomIdentity.room } : {}),
      }, hostOptions?.signal)
      if (delegated) return delegated
    }
    if (!builtinEnabled) {
      return pluginRequiredFailure(platform)
    }
    platformHost?.recordBuiltinCall(platform, 'stream')
  }

  switch (platform) {
    case 'youtube':
      return resolveYouTube(input, deps)
    case 'twitch':
      return resolveTwitch(input, deps)
    case 'douyu':
      return resolveDouyu(input, deps)
    case 'bilibili':
      return resolveBilibili(input, deps)
    case 'huya':
      return resolveHuya(input, deps)
    case 'douyin':
      return resolveDouyin(input, deps)
    case 'direct':
      return resolveDirect(input, deps)
    default:
      return failure(
        'unsupported-url',
        '无法识别该输入属于哪个平台',
        '支持 YouTube、Twitch、斗鱼、虎牙、哔哩哔哩、抖音链接或视频直链',
      )
  }
}

/**
 * A pasted media URL. Kept unproxied by default: many direct URLs are already
 * CORS-friendly, and going through the proxy needlessly would put this server in the
 * data path. The client retries via the proxy when a direct load fails or the canvas
 * ends up tainted.
 */
function resolveDirect(input: string, deps?: Partial<Pick<ResolverDeps, 'directHeaders' | 'directLabel'>>): ResolveResult {
  const raw = input.trim()
  if (isRtmpScheme(raw)) {
    const parsed = parseRtmpUrl(input)
    if (!parsed.ok) return failure('unsupported-url', parsed.message)
    if (deps?.directHeaders !== undefined) {
      return failure('unsupported-url', 'RTMP 直播流不支持自定义 HTTP 请求头')
    }
    const label = deps?.directLabel?.trim() || parsed.url.hostname
    return {
      ok: true,
      stream: {
        platform: 'direct',
        url: parsed.url.href,
        kind: 'progressive',
        label,
        channel: parsed.url.hostname,
        requiresProxy: false,
        notes: [],
      },
    }
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : (!raw.startsWith('/') && raw.includes('/') ? `https://${raw}` : raw)
  let url: URL
  let headers: Record<string, string>
  try {
    ;({ url, headers } = mediaUrlCredentials(withScheme, deps?.directHeaders))
  } catch {
    return failure('unsupported-url', '不是合法的媒体地址')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return failure('unsupported-url', `仅支持 http/https/rtmp/rtmps 地址，收到 ${url.protocol}`)
  }
  const path = url.pathname.toLowerCase()
  const isHls = path.endsWith('.m3u8') || path.endsWith('.m3u')
  const label = deps?.directLabel?.trim() || url.hostname
  return {
    ok: true,
    stream: {
      platform: 'direct',
      url: url.toString(),
      ...(Object.keys(headers).length ? { headers } : {}),
      kind: isHls ? 'hls' : 'progressive',
      label,
      channel: url.hostname,
      requiresProxy: false,
      notes: [],
    },
  }
}
