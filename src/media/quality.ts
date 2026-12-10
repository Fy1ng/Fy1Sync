/**
 * Quality level mapping for the player's quality dropdown.
 *
 * hls.js exposes levels in playlist order, which is usually ascending bitrate but
 * is not guaranteed. The UI wants highest-first with a stable "自动" entry, and it
 * needs labels that survive levels missing `height` or `name`, so the mapping lives
 * here as a pure function instead of inline in the component.
 */

import type { QualityOption as SourceQualityOption, VideoCodec, YouTubeLowBitrateCodec } from '../../server/platforms/types'

export const MAX_HEVC_RECOVERY_ATTEMPTS = 3
export const MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS = 2

export function isYoutubeLowBitrateCodec(codec: VideoCodec | undefined): codec is YouTubeLowBitrateCodec {
  return codec === 'av1' || codec === 'vp9'
}

export function detectUnsupportedYoutubeCodecs(
  isTypeSupported: ((mime: string) => boolean) | undefined = typeof globalThis.MediaSource?.isTypeSupported === 'function'
    ? mime => globalThis.MediaSource.isTypeSupported(mime)
    : undefined,
): YouTubeLowBitrateCodec[] {
  if (!isTypeSupported) return []
  const excluded: YouTubeLowBitrateCodec[] = []
  const av1Supported = isTypeSupported('video/mp4; codecs="av01.0.08M.08"')
    || isTypeSupported('video/mp4; codecs="av01.0.04M.08"')
  if (!av1Supported) excluded.push('av1')
  const vp9Supported = isTypeSupported('video/mp4; codecs="vp09.00.41.08"')
    || isTypeSupported('video/webm; codecs="vp9"')
  if (!vp9Supported) excluded.push('vp9')
  return excluded
}

export function showQualityVipBadge(option: Pick<SourceQualityOption, 'label' | 'vip'>): boolean {
  return Boolean(option.vip && !/(?:s?vip|(?<!非)会员|(?<!非)付费)/i.test(option.label))
}

export function sourceQualityUnavailable(option: SourceQualityOption, signedIn: boolean, current?: string): string | undefined {
  if (option.id === current) return undefined
  if (option.requiresLogin && !signedIn) return '需登录'
  if (option.videoCodec === 'hevc') {
    const codec = option.hdr ? 'hvc1.2.4.L150.B0' : 'hvc1.1.6.L120.90'
    if (!globalThis.MediaSource?.isTypeSupported?.(`video/mp4; codecs="${codec}"`)) return '设备不支持 HEVC'
  }
  if (option.audioCodec === 'eac3'
    && typeof globalThis.MediaSource?.isTypeSupported === 'function'
    && !globalThis.MediaSource.isTypeSupported('audio/mp4; codecs="ec-3"')) {
    return '设备不支持杜比音频'
  }
  return undefined
}

export function isHevcRendition(
  videoCodec: VideoCodec | undefined,
  qualityId: string | undefined,
  qualities: readonly SourceQualityOption[] | undefined,
): boolean {
  if (videoCodec === 'hevc') return true
  if (!qualityId || !qualities) return false
  return qualities.find(option => option.id === qualityId)?.videoCodec === 'hevc'
}

export function qualityDisplayLabel(
  qualities: readonly SourceQualityOption[] | undefined,
  qualityId: string | undefined,
  fallback?: string,
): string {
  if (qualityId) {
    const matched = qualities?.find(option => option.id === qualityId)?.label
    if (matched) return matched
  }
  return fallback ?? (qualityId === '0' ? '原画' : qualityId ?? '所选画质')
}

const DOUYU_LOWER_FIXED_RATE = /^[1-4]$/

export function isDouyuLowerFixedRate(rateId: string): boolean {
  return DOUYU_LOWER_FIXED_RATE.test(rateId)
}

/**
 * Shared Douyu downgrade check: rate `0` (原画) is NOT necessarily index 0 when a room advertises
 * a higher non-zero tier such as `2K超高清` (e.g. rate `8`), whereas fixed rates `1..4` are always
 * lower tiers even if upstream returns `multirates` out of order.
 */
export function isDouyuQualitySteppedDown(
  qualities: readonly Pick<SourceQualityOption, 'id'>[] | undefined,
  actualId: string | undefined,
  requestedId = '0',
): boolean {
  if (!actualId || actualId === requestedId) return false
  const list = qualities ?? []
  if (list.length === 0) return requestedId === '0' && actualId !== '0'
  const actualIndex = list.findIndex(option => option.id === actualId)
  const requestedIndex = list.findIndex(option => option.id === requestedId)
  if (requestedId === '0') {
    if (isDouyuLowerFixedRate(actualId) && (requestedIndex >= 0 || actualIndex > 0)) return true
    if (actualIndex === 0) return false
    if (requestedIndex >= 0) return actualIndex > requestedIndex
    return actualIndex > 0
  }
  return requestedIndex >= 0 && actualIndex > requestedIndex
}

export function pickHevcFallbackQuality(
  qualities: readonly SourceQualityOption[] | undefined,
  excludedIds: ReadonlySet<string>,
  preferredId?: string,
): string | null {
  const list = qualities ?? []
  if (preferredId && !excludedIds.has(preferredId) && list.some(option => option.id === preferredId)) {
    return preferredId
  }
  const eligible = list.filter(option => !excludedIds.has(option.id) && !option.requiresLogin)
  const is4k = (option: SourceQualityOption) => (option.height ?? 0) >= 2160 || /(?:^|[^a-z0-9])(?:4k|2160p)(?:[^a-z0-9]|$)/i.test(option.label)
  const pick = eligible.find(option => option.videoCodec !== 'hevc' && !option.vip && !is4k(option) && option.audioCodec !== 'eac3')
    ?? eligible.find(option => option.videoCodec !== 'hevc' && !option.vip && option.audioCodec !== 'eac3')
    ?? eligible.find(option => option.videoCodec !== 'hevc' && !option.vip)
    ?? eligible.find(option => option.videoCodec === 'hevc' && !option.hdr && !option.vip && !is4k(option))
    ?? eligible.find(option => !option.vip && !is4k(option))
    ?? eligible.find(option => !option.vip)
    ?? eligible[0]
  return pick?.id ?? null
}

/** Wait for actual decoded video frames on a YouTube low-bitrate codec (AV1/VP9) stream. */
export function waitForYoutubeCodecPicture(
  video: HTMLVideoElement,
  signal?: AbortSignal,
  timeoutMs = 10_000,
): Promise<boolean> {
  const pictureReady = () => video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0
  if (signal?.aborted || video.error) return Promise.resolve(false)
  if (pictureReady()) return Promise.resolve(true)
  return new Promise(resolve => {
    const finish = (ready: boolean) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', fail)
      video.removeEventListener('loadeddata', onData)
      video.removeEventListener('canplay', onData)
      video.removeEventListener('error', fail)
      resolve(ready)
    }
    const onData = () => { if (pictureReady()) finish(true) }
    const fail = () => finish(false)
    const timer = setTimeout(fail, timeoutMs)
    signal?.addEventListener('abort', fail, { once: true })
    video.addEventListener('loadeddata', onData)
    video.addEventListener('canplay', onData)
    video.addEventListener('error', fail, { once: true })
  })
}

/** Wait for actual decoded data before accepting a buffered HEVC quality switch. */
export function waitForHevcPicture(video: HTMLVideoElement, quality: SourceQualityOption, signal?: AbortSignal): Promise<boolean> {
  const pictureReady = () => video.readyState >= 2 && video.videoWidth > 0
  const matchesDimensions = () => (!quality.height || video.videoHeight >= quality.height)
    && (quality.height !== 2160 || video.videoWidth >= 3840)
  if (signal?.aborted || video.error) return Promise.resolve(false)
  if (pictureReady()) return Promise.resolve(matchesDimensions())
  return new Promise(resolve => {
    const finish = (ready: boolean) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', fail)
      video.removeEventListener('loadeddata', onData)
      video.removeEventListener('error', fail)
      resolve(ready)
    }
    const onData = () => { if (pictureReady()) finish(matchesDimensions()) }
    const fail = () => finish(false)
    const timer = setTimeout(fail, 10_000)
    signal?.addEventListener('abort', fail, { once: true })
    video.addEventListener('loadeddata', onData)
    video.addEventListener('error', fail, { once: true })
  })
}

export interface RawLevel {
  height?: number
  width?: number
  bitrate?: number
  name?: string
}

export interface QualityOption {
  /** hls.js level index, or -1 for automatic. */
  level: number
  label: string
  detail?: string
}

export const AUTO_QUALITY: QualityOption = { level: -1, label: '自动' }

function labelFor(level: RawLevel): string {
  if (level.height && level.height > 0) return `${level.height}p`
  if (level.name) return level.name
  if (level.bitrate && level.bitrate >= 1000) return `${Math.round(level.bitrate / 1000)} kbps`
  return '未知'
}

function detailFor(level: RawLevel): string | undefined {
  const parts: string[] = []
  if (level.width && level.height) parts.push(`${level.width}×${level.height}`)
  if (level.bitrate && level.bitrate >= 1000) parts.push(`${Math.round(level.bitrate / 1000)} kbps`)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/** Build the dropdown list: 自动 first, then levels highest quality first. */
export function describeLevels(levels: readonly RawLevel[]): QualityOption[] {
  const options = levels.map((level, index) => ({
    level: index,
    label: labelFor(level),
    detail: detailFor(level),
    // Levels carrying neither height nor bitrate (Douyu names its top variant
    // "原画" with no metadata) get no rank and keep their playlist position
    // rather than being pushed to the bottom as if they were the worst quality.
    rank:
      level.height || level.bitrate
        ? (level.height ?? 0) * 1_000_000 + (level.bitrate ?? 0)
        : null,
  }))
  options.sort((a, b) => (a.rank === null || b.rank === null ? 0 : b.rank - a.rank))

  // Two levels can render the same label (same height, different bitrate); make
  // them distinguishable so the dropdown is not ambiguous.
  const seen = new Map<string, number>()
  for (const option of options) {
    const count = seen.get(option.label) ?? 0
    seen.set(option.label, count + 1)
  }
  const used = new Map<string, number>()
  const result: QualityOption[] = [AUTO_QUALITY]
  for (const option of options) {
    let label = option.label
    if ((seen.get(option.label) ?? 0) > 1) {
      const nth = (used.get(option.label) ?? 0) + 1
      used.set(option.label, nth)
      label = option.detail ? `${option.label} (${option.detail})` : `${option.label} #${nth}`
    }
    result.push({ level: option.level, label, detail: option.detail })
  }
  return result
}

/** Label for the currently active level, including the auto-selected one. */
export function activeQualityLabel(
  options: readonly QualityOption[],
  selectedLevel: number,
  autoLevel: number,
): string {
  if (selectedLevel >= 0) {
    return options.find((option) => option.level === selectedLevel)?.label ?? '未知'
  }
  const auto = options.find((option) => option.level === autoLevel)
  return auto ? `自动（${auto.label}）` : '自动'
}
