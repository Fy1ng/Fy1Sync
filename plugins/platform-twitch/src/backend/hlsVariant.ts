/**
 * Self-contained HLS multivariant playlist parser and rendition selector for the Twitch plugin.
 * Mirrors Fy1Sync's variant ranking, codec tie-breaking, companion AUDIO group pairing,
 * portrait filtering, and local/loopback host rejection without importing core modules.
 */

import { isIP } from 'node:net'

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

export interface HlsRendition extends HlsVariant {
  id: string
}

const invalid = () => new Error('Invalid HLS variant playlist')
const CODEC_RANK: Record<HlsVideoCodec, number> = { avc: 3, hevc: 2, av1: 1 }

function ipv4FromWords(high: number, low: number): string {
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`
}

function ipv6Words(address: string): number[] | undefined {
  let value = address
  if (value.includes('.')) {
    const colon = value.lastIndexOf(':')
    if (colon === -1) return undefined
    const bytes = value.slice(colon + 1).split('.').map(Number)
    if (bytes.length !== 4 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) return undefined
    value = value.slice(0, colon + 1)
      + ((bytes[0]! << 8) | bytes[1]!).toString(16)
      + ':'
      + ((bytes[2]! << 8) | bytes[3]!).toString(16)
  }
  const halves = value.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  if (halves.length === 2 && left.length + right.length > 7) return undefined
  const parts = halves.length === 2
    ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
    : left
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/i.test(part))) return undefined
  return parts.map(part => Number.parseInt(part, 16))
}

function isFakeIpv6Words(words: readonly number[]): boolean {
  return (words[0] === 0xfc00 && (words[1]! & 0xc000) === 0)
    || (words[0] === 0xfdfe && words[1] === 0xdcba && words[2] === 0x9876)
}

function isFakeIpv6Address(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  return words ? isFakeIpv6Words(words) : false
}

function localMediaAddress(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254)
      || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168)
      || (a === 100 && b! >= 64 && b! <= 127)
  }
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  if (!words) return true
  const [first] = words
  if (words.slice(0, 5).every(word => word === 0) && (words[5] === 0xffff || words[5] === 0)) {
    if (words[5] === 0 && words[6] === 0 && words[7]! <= 1) return true
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0)) {
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  if (words[0] === 0x64 && words[1] === 0xff9b && words[2] === 0x0001) {
    return true
  }
  if (first === 0x2002) {
    return localMediaAddress(ipv4FromWords(words[1]!, words[2]!))
  }
  if (first === 0x2001 && words[1] === 0x0000) {
    return true
  }
  if (isFakeIpv6Words(words)) {
    return false
  }
  return (first! & 0xfe00) === 0xfc00 || (first! & 0xffc0) === 0xfe80
    || (first! & 0xffc0) === 0xfec0 || (first! & 0xff00) === 0xff00
}

export function localMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) return localMediaAddress(host) || isFakeIpv6Address(host)
  return !host.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|home|lan|home\.arpa)$/.test(host)
}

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
 * Parses an HLS master playlist into sorted video renditions.
 * Returns `null` for a media playlist or a multivariant master whose external AUDIO groups
 * cannot be unambiguously paired to the surviving video renditions (caller keeps master URL).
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
    // Exclude audio-only renditions even if listed first or carrying large bandwidth.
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
