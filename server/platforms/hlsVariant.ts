import { localMediaHost } from '../mediaAccess'

/** Select a video rendition before a copy-only buffer discards the master playlist. */
export type HlsVideoCodec = 'avc' | 'hevc' | 'av1'
export interface HlsVariant {
  url: string
  height: number
  width: number
  fps: number
  bandwidth: number
  videoCodec?: HlsVideoCodec
  audioUrl?: string
}
export interface HlsRendition extends HlsVariant { id: string }

const invalid = () => new Error('Invalid HLS variant playlist')
const CODEC_RANK: Record<HlsVideoCodec, number> = { avc: 3, hevc: 2, av1: 1 }

function attributes(text: string): Map<string, string> {
  const values = new Map<string, string>()
  const pattern = /([A-Z0-9-]+)=(?:"([^"\r\n]*)"|([^",\s]+))(?:,|$)/gy
  let cursor = 0
  while (cursor < text.length) {
    const match = pattern.exec(text)
    if (!match || match.index !== cursor || values.has(match[1]!)) throw invalid()
    values.set(match[1]!, match[2] ?? match[3]!)
    cursor = pattern.lastIndex
  }
  return values
}

function numeric(value: string | undefined): number {
  if (value === undefined) return 0
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) throw invalid()
  return Number(value)
}

function resolveSafeUri(uri: string, baseUrl: string | URL): string {
  if (!uri || uri.startsWith('#') || uri.length > 16_384 || /[\x00-\x20\x7f]/.test(uri)) throw invalid()
  const url = new URL(uri, baseUrl)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || localMediaHost(url.hostname)) {
    throw invalid()
  }
  return url.href
}

function parseVideoCodec(codecs: string): HlsVideoCodec | undefined {
  for (const raw of codecs.split(',')) {
    const token = raw.trim()
    if (/^(?:avc1|avc3)(?:\.|$)/i.test(token)) return 'avc'
    if (/^(?:hvc1|hev1|dvh1|dvhe)(?:\.|$)/i.test(token)) return 'hevc'
    if (/^av01(?:\.|$)/i.test(token)) return 'av1'
  }
  return undefined
}

function codecRank(codec: HlsVideoCodec | undefined): number {
  return codec ? CODEC_RANK[codec] : 0
}

type AudioTrack = { uri?: string; score: number }

/**
 * Null means a media playlist, or a multivariant master whose external audio groups
 * cannot be unambiguously paired to the selected video renditions (caller keeps master URL).
 * URLs still require the caller's DNS/host policy.
 */
export function hlsVariants(body: string, baseUrl: string | URL): HlsRendition[] | null {
  const lines = body.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(line => line.trim())
  if (lines[0] !== '#EXTM3U') throw invalid()

  const audioGroups = new Map<string, AudioTrack[]>()
  const externalAudioGroups = new Set<string>()
  let hasUnkeyedExternalAudioUri = false
  let mediaTags = 0
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!
    if (!line.startsWith('#EXT-X-MEDIA:')) continue
    if (++mediaTags > 256) throw invalid()
    const data = attributes(line.slice('#EXT-X-MEDIA:'.length))
    if (data.get('TYPE') !== 'AUDIO') continue
    const rawUri = data.get('URI')
    let resolvedUri: string | undefined
    if (data.has('URI')) {
      resolvedUri = resolveSafeUri(rawUri ?? '', baseUrl)
    }
    const groupId = data.get('GROUP-ID')
    if (!groupId) {
      if (resolvedUri) hasUnkeyedExternalAudioUri = true
      continue
    }
    if (resolvedUri) externalAudioGroups.add(groupId)
    const score = (data.get('DEFAULT') === 'YES' ? 2 : 0) + (data.get('AUTOSELECT') === 'YES' ? 1 : 0)
    const tracks = audioGroups.get(groupId) ?? []
    tracks.push({ uri: resolvedUri, score })
    audioGroups.set(groupId, tracks)
  }

  const pickAudioUri = (groupId: string): string | undefined => {
    const tracks = audioGroups.get(groupId)
    if (!tracks?.length) return undefined
    let best = tracks[0]!
    for (let i = 1; i < tracks.length; i++) {
      if (tracks[i]!.score > best.score) best = tracks[i]!
    }
    return best.uri
  }

  const variants: Array<HlsRendition & { portrait: boolean; audioGroup?: string }> = []
  const referencedAudioGroups = new Set<string>()
  let streams = 0
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    if (++streams > 256) throw invalid()
    const data = attributes(line.slice('#EXT-X-STREAM-INF:'.length))
    let next = index + 1
    while (next < lines.length && !lines[next]) next++
    const uri = lines[next]
    if (!uri) throw invalid()
    index = next
    const url = resolveSafeUri(uri, baseUrl)
    const hasAudioAttr = data.has('AUDIO')
    const audioGroup = data.get('AUDIO')
    if (audioGroup) referencedAudioGroups.add(audioGroup)
    const resolution = data.get('RESOLUTION')
    const size = resolution?.match(/^([1-9]\d{0,4})x([1-9]\d{0,4})$/)
    if (resolution && !size) throw invalid()
    const codecs = data.get('CODECS') ?? ''
    const width = size ? Number(size[1]) : 0
    const height = size ? Number(size[2]) : 0
    const video = data.get('VIDEO') ?? data.get('STABLE-VARIANT-ID')
    // Twitch includes an audio-only rendition in the same master. Never buffer it
    // as video, even when the server lists it first or gives it a large bandwidth.
    if ((!size && !/(?:^|,)\s*(?:avc1|avc3|hvc1|hev1|dvh1|dvhe|vp09|vp9|av01)(?:\.|,|\s|$)/i.test(codecs))
      || video === 'audio_only' || video === 'audio') continue
    const fps = numeric(data.get('FRAME-RATE'))
    const id = video && /^[A-Za-z0-9_.-]{1,64}$/.test(video) ? video : `video-${height}p${fps}`
    const groups = (data.get('IVS-GROUPS') ?? '').split(',').map(group => group.trim().toLowerCase())
    const portrait = groups.includes('portrait') || (width > 0 && height > width)
    const videoCodec = parseVideoCodec(codecs)
    const audioUrl = audioGroup && audioGroups.has(audioGroup) ? pickAudioUri(audioGroup) : undefined
    variants.push({
      id,
      url,
      width,
      height,
      fps,
      bandwidth: numeric(data.get('BANDWIDTH')),
      ...(videoCodec ? { videoCodec } : {}),
      ...(audioUrl ? { audioUrl } : {}),
      portrait,
      ...(hasAudioAttr ? { audioGroup: audioGroup ?? '' } : {}),
    })
  }
  if (!streams) {
    if (!lines.some(line => line.startsWith('#EXT-X-TARGETDURATION:'))) throw invalid()
    return null
  }
  if (!variants.length) throw invalid()
  const hasLandscape = variants.some(variant => !variant.portrait)
  const filtered = hasLandscape ? variants.filter(variant => !variant.portrait) : variants
  // Fall back to master if any surviving variant references an unknown AUDIO group, or if an
  // external AUDIO URI exists in the master that no stream rendition referenced at all.
  const unresolvedAudio = filtered.some(variant => variant.audioGroup !== undefined && !audioGroups.has(variant.audioGroup))
  const orphanExternalAudio = hasUnkeyedExternalAudioUri
    || [...externalAudioGroups].some(groupId => !referencedAudioGroups.has(groupId))
  if (unresolvedAudio || orphanExternalAudio) return null
  return filtered
    .sort((a, b) =>
      b.height - a.height
      || b.fps - a.fps
      || b.width - a.width
      || codecRank(b.videoCodec) - codecRank(a.videoCodec)
      || b.bandwidth - a.bandwidth
      || a.id.localeCompare(b.id)
      || a.url.localeCompare(b.url),
    )
    .map(({ portrait: _portrait, audioGroup: _audioGroup, ...variant }) => variant)
}

export function highestHlsVariant(body: string, baseUrl: string | URL): HlsVariant | null {
  const selected = hlsVariants(body, baseUrl)?.[0]
  if (!selected) return null
  const { id: _id, ...variant } = selected
  return variant
}
