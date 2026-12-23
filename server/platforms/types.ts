import type { DouyuRoomIdentity, ResolveDouyuRoom } from './douyuRoom'
import type { MediaAccess } from '../mediaAccess'
import { diagnosticDetails } from '../errorDetails'
/** Shared shapes for platform stream resolution. */

export type BuiltinPlatformKind = 'youtube' | 'twitch' | 'douyu' | 'bilibili' | 'huya' | 'douyin' | 'direct'
export type PlatformKind = BuiltinPlatformKind | (string & {})

export const BUILTIN_PLATFORM_KINDS = new Set<string>([
  'youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct',
])

export function isValidPlatformKind(value: unknown): value is PlatformKind {
  return typeof value === 'string' && (BUILTIN_PLATFORM_KINDS.has(value) || /^[a-z][a-z0-9_-]{1,31}$/.test(value))
}

export type VideoCodec = 'hevc' | 'av1' | 'vp9'
export type YouTubeLowBitrateCodec = 'av1' | 'vp9'

export function parseExcludeVideoCodecs(raw: unknown): YouTubeLowBitrateCodec[] | null | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 2) return null
  const seen = new Set<YouTubeLowBitrateCodec>()
  const out: YouTubeLowBitrateCodec[] = []
  for (const item of raw) {
    if (item !== 'av1' && item !== 'vp9') return null
    if (seen.has(item)) return null
    seen.add(item)
    out.push(item)
  }
  return out.length ? out : undefined
}

export type QualityOption = {
  id: string
  label: string
  height?: number
  fps?: number
  adaptive?: boolean
  videoCodec?: VideoCodec
  audioCodec?: 'eac3'
  hdr?: true
  /** True when the platform marks this rendition as VIP/paid so auto-selection skips it. */
  vip?: true
  /** True when selecting this rendition requires a signed-in platform account. */
  requiresLogin?: boolean
}

export type ResolvedStream = {
  /** Main-only authority inherited when a resolver chooses a playlist rendition. */
  mediaAccess?: MediaAccess
  /** Main-only CDN identity returned by Douyu's play API; never guessed from a URL. */
  douyuWatchCdn?: string
  /** Main-only input container hint for choosing FFmpeg remux parameters. Strip before IPC. */
  inputContainer?: 'fmp4' | 'ts' | 'flv'
  /** Main-only count of distinct CDN lines available for pre-segment line rotation. Strip before IPC. */
  cdnLineCount?: number
  platform: PlatformKind
  /** Playlist or progressive URL, already proxied when the platform needs it. */
  url: string
  kind: 'hls' | 'progressive'
  label: string
  /** Sanitized broadcaster/channel display name when known. */
  streamerName?: string
  /** Preferred vanity/short room ID for UI display (e.g. Douyu vipId `6657`, Bilibili short_id `6`). */
  displayRoom?: string
  /** Channel/room identifier that was resolved. */
  channel: string
  /** True when the URL must be loaded through this server's media proxy. */
  requiresProxy: boolean
  /** Extra info worth showing in the source dialog. */
  notes?: string[]
  /** Room id for platforms whose danmaku relay needs it. */
  danmakuRoom?: string
  /** Confirmed video-source room identity, independent of the selected chat room. */
  sourceRoom?: string
  qualities?: QualityOption[]
  /** The rendition actually returned, which may differ from the requested quality. */
  quality?: string
  /** Actual video codec of the selected rendition when it requires codec-aware handling (HEVC/AV1/VP9). */
  videoCodec?: VideoCodec
  /** Actual audio codec when the selected rendition carries Dolby E-AC-3 audio. */
  audioCodec?: 'eac3'
  /** Monotonic local buffer generation assigned by Acquisition; unchanged on buffer-preserving no-ops. */
  bufferGeneration?: number
  /** Local DVR retention window (seconds) configured for this locally buffered stream. */
  bufferRetainSeconds?: number
  /** Immutable Acquisition producer identity; constant across internal reconnects and URL/codec rotations. */
  producerId?: number
  /** True when served by experimental sub-second CMAF / LL-HLS local DVR buffering. */
  lowLatency?: boolean
  /** Main-process-only input headers. Strip these before crossing IPC. */
  headers?: Record<string, string>
  /** Main-process-only companion HLS audio playlist URL. Strip before crossing IPC. */
  audioUrl?: string
  /** Main-process-only signed inputs. Strip these before crossing IPC. */
  adaptive?: { videoUrl: string; audioUrl: string; videoContainer: 'webm' | 'mp4'; height: number }
}

export type ResolveFailureCode =
  | 'unsupported-url'
  | 'not-live'
  | 'room-not-found'
  | 'upstream-error'
  | 'login-required'
  | 'restricted'
  | 'needs-manual-url'
  | 'plugin-required'

export type ResolveFailure = {
  detail?: import('../../src/core/errorDetails').ErrorDetails
  stage?: import('../networkFailure').StreamFailureStage
  source?: import('../networkFailure').StreamFailureSource
  reason?: string
  status?: number
  code: ResolveFailureCode
  message: string
  /** Actionable next step, shown verbatim in the UI. */
  hint?: string
  /** Platform ID whose `.fy` plugin must be installed/enabled to handle this source. */
  requiredPlatform?: string
  /** Main-only refreshed qualities when a requested tier disappeared from the room page. Strip before IPC. */
  availableQualities?: QualityOption[]
}

export type ResolveResult =
  | { ok: true; stream: ResolvedStream }
  | { ok: false; failure: ResolveFailure }

/** Main-only page metadata, including anonymous session cookies and checked redirects. */
export type PlatformPage = { text: string; finalUrl: string; setCookie: string[] }

export type ResolverDeps = {
  mediaAccess?: () => MediaAccess | undefined
  resolveDouyuRoom?: ResolveDouyuRoom
  /** Internal acquisition pin. Never accepted from renderer arguments. */
  douyuRoomIdentity?: DouyuRoomIdentity
  fetchJson: (url: string, init?: RequestInit) => Promise<unknown>
  fetchText: (url: string, init?: RequestInit) => Promise<string>
  /** Bounded page read; only the main-process resolver can consume session headers. */
  fetchPage?: (url: string, init?: RequestInit) => Promise<PlatformPage>
  /** Playlist text and its final redirect URL for relative rendition references. */
  fetchPlaylist?: (url: string) => Promise<{ text: string; finalUrl: string }>
  /** Bounded binary metadata (Huya WUP), never a media preflight. */
  fetchBytes?: (url: string, init?: RequestInit) => Promise<Uint8Array>
  /** Wraps a URL so the browser loads it from our origin. */
  proxify: (url: string) => string
  /** Main owns process launching, JS runtime setup and temporary cookie copies. */
  runYtDlp?: (url: string) => Promise<unknown>
  /** Main-process-only cookie header read from the private Douyu cookie store. */
  douyuCookie?: string
  /** Fresh scoped login material for fixed Douyin page/API URLs only, never media CDNs. */
  douyinCookieHeader?: (requestUrl: string) => Promise<string>
  /** Main-only capability; read fresh scoped credentials only for fixed platform metadata URLs. */
  cookieHeader?: (platform: 'bilibili' | 'huya', requestUrl: string) => Promise<string>
  /** Main-only capability; read fresh OAuth header only for Twitch's GraphQL token endpoint. */
  twitchAuthorization?: (requestUrl: string) => Promise<string>
  /** Optional non-blocking Bilibili anchor display-name lookup by numeric UID (public metadata). */
  fetchBilibiliAnchorName?: (uid: string) => Promise<string | null>
  quality?: string
  preferAdaptive?: boolean
  /** Global default quality preference: true picks highest available tier across platforms; false caps auto-selection to <=1080p/standard original. */
  preferHighestQuality?: boolean
  /** Extreme performance mode for extra split-screen tiles: prefers lighter <=720p/non-60fps H.264 tiers on auto-load. */
  compactStream?: boolean
  /** Explicitly opt into low-bitrate YouTube codec ranking (AV1/VP9). Default false preserves S2 fast-start. */
  preferLowBitrateCodec?: boolean
  /** False in software decode mode so VP9 is ranked ahead of heavier software AV1. */
  preferHardwareCodecs?: boolean
  /** Renderer-detected or runtime-failed YouTube video codecs to exclude. */
  excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]
  /** User-supplied headers for an explicit direct media stream. */
  directHeaders?: Record<string, string>
  /** User-supplied display name for an explicit direct media stream. */
  directLabel?: string
  /** Internal retry constraint after adaptive playback fails, never accepted from IPC. */
  hlsOnly?: boolean
  /** Optional hint for YouTube extractor to skip adaptive probing without demoting separated HLS tiers. */
  youtubeAdaptive?: boolean
  /** Internal retry constraint to exclude failed YouTube format IDs during HLS fallback. */
  excludeFormatIds?: readonly string[]
  /** Internal retry constraint to omit Dolby audio request when remux/playback is incompatible. */
  disableDolby?: boolean
  /** Internal retry constraint to skip container formats that failed remuxing on this tier. */
  excludeFormats?: ReadonlySet<'fmp4' | 'ts' | 'flv'>
  /** Internal post-publish Bilibili reconnect constraint to preserve the established video codec. */
  requiredVideoCodec?: 'avc' | 'hevc'
  /** Internal post-publish Bilibili reconnect tie-breaker to prefer the established video codec when available. */
  preferredVideoCodec?: 'avc' | 'hevc'
  /** Internal post-publish Bilibili reconnect constraint to preserve the established audio codec. */
  requiredAudioCodec?: 'aac' | 'eac3'
  /** Internal post-publish Bilibili reconnect ceiling to prevent upward quality jumps. */
  maxQuality?: number
  /** Internal CDN rotation index on reconnect, never accepted from IPC. */
  lineAttempt?: number
  /** Internal pre-segment tried media endpoints to avoid retrying the same failing endpoint. */
  excludeEndpoints?: ReadonlySet<string>
  now?: () => number
}

export function failure(
  code: ResolveFailureCode,
  message: string,
  hint?: string,
  detail?: unknown,
): Extract<ResolveResult, { ok: false }> {
  return { ok: false, failure: { code, message, hint, ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }) } }
}

export const MANUAL_URL_HINT =
  '也可粘贴视频直链'
