/**
 * Twitch channel -> HLS playlist.
 *
 * Twitch's own web player asks its GraphQL endpoint for a signed playback access token
 * and passes the signature to `usher.ttvnw.net`, which returns the multivariant
 * playlist. That is the documented client flow and the public web client ID; nothing
 * here bypasses signing, subscriber gating or geo rules — a stream we are not allowed
 * to see comes back as a structured failure with a manual-URL hint.
 */

import { failure, MANUAL_URL_HINT, type ResolveResult, type ResolverDeps } from './types'
import { hlsVariants, type HlsRendition, type HlsVideoCodec } from './hlsVariant'
import { formatPlatformDisplayName, sanitizeStreamerName } from '../../src/core/streamerName'
import { mediaChild, mediaEntry } from '../mediaAccess'
import { StreamFailureError } from '../networkFailure'

/** Public client id used by Twitch's own web player; required by their GQL gateway. */
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'
const GQL_ENDPOINT = 'https://gql.twitch.tv/gql'
const USHER_BASE = 'https://usher.ttvnw.net/api/channel/hls'

const PLAYBACK_TOKEN_QUERY = `
query PlaybackAccessToken($login: String!, $isLive: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {
    value
    signature
  }
  user(login: $login) {
    displayName
  }
}`

/** Accepts a bare channel name or any twitch.tv URL that names one. */
export function parseTwitchChannel(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  if (/^[a-zA-Z0-9_]{3,25}$/.test(trimmed)) return trimmed.toLowerCase()

  let url: URL
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (!/(^|\.)twitch\.tv$/i.test(url.hostname)) return null

  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length === 0) return null
  // /videos/123 is a VOD, which needs a different token type than we request here.
  if (RESERVED_PATHS.has(segments[0]!.toLowerCase())) return null
  // /<channel>/clip/<slug> names one recorded asset, not the live stream. Resolving it to
  // the channel would quietly play something other than what was pasted, so anything
  // deeper than the channel's own pages is rejected.
  if (segments.length > 1 && !CHANNEL_TABS.has(segments[1]!.toLowerCase())) return null

  const candidate = segments[0]!.toLowerCase()
  return /^[a-zA-Z0-9_]{3,25}$/.test(candidate) ? candidate : null
}

/** First path segments that belong to Twitch itself, so they can never be a channel. */
const RESERVED_PATHS = new Set([
  'videos',
  'directory',
  'settings',
  'downloads',
  'store',
  'subscriptions',
  'popout',
  'moderator',
  'p',
])

/** Second path segments that still address the channel rather than one of its assets. */
const CHANNEL_TABS = new Set(['about', 'schedule', 'videos', 'clips', 'collections', 'home'])

type TokenResponse = {
  data?: {
    streamPlaybackAccessToken?: { value?: string; signature?: string } | null
    user?: { displayName?: string } | null
  }
  errors?: Array<{ message?: string }>
}

export async function resolveTwitch(
  input: string,
  deps: ResolverDeps,
): Promise<ResolveResult> {
  const channel = parseTwitchChannel(input)
  if (!channel) {
    return failure(
      'unsupported-url',
      '无法从输入中识别 Twitch 频道名',
      '支持形如 twitch.tv/频道名 的直播地址或直接输入频道名。点播 VOD 请直接粘贴播放地址。',
    )
  }

  let token: TokenResponse
  const authorization = await deps.twitchAuthorization?.(GQL_ENDPOINT)
  try {
    token = (await deps.fetchJson(GQL_ENDPOINT, {
      method: 'POST',
      headers: {
        'client-id': WEB_CLIENT_ID,
        'content-type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken',
        query: PLAYBACK_TOKEN_QUERY,
        variables: { login: channel, isLive: true, playerType: 'site' },
      }),
    })) as TokenResponse
  } catch (error) {
    if (authorization && error instanceof StreamFailureError && error.failure.status === 401) {
      return failure('login-required', 'Twitch 登录已失效', '请重新登录 Twitch 后重试', error.failure.detail ?? error)
    }
    if (error instanceof StreamFailureError) throw error
    return failure(
      'upstream-error',
      '请求 Twitch 播放令牌失败',
      MANUAL_URL_HINT,
      error,
    )
  }

  const access = token.data?.streamPlaybackAccessToken
  if (!access?.value || !access.signature) {
    return failure(
      'not-live',
      `频道 ${channel} 当前不在直播，或该频道受限`,
      MANUAL_URL_HINT,
    )
  }

  const params = new URLSearchParams({
    allow_source: 'true',
    allow_audio_only: 'true',
    // Ads and low-latency mode both hurt sync stability; a plain playlist is what we want.
    fast_bread: 'false',
    p: String(Math.floor(Math.random() * 9_999_999)),
    play_session_id: randomHex(32),
    platform: 'web',
    player_backend: 'mediaplayer',
    playlist_include_framerate: 'true',
    reassignments_supported: 'true',
    sig: access.signature,
    token: access.value,
    supported_codecs: 'av1,h265,h264',
    cdm: 'wv',
    player_version: '1.32.0',
  })
  const playlistUrl = `${USHER_BASE}/${channel}.m3u8?${params.toString()}`
  let variants
  let finalPlaylistUrl = playlistUrl
  try {
    const playlist = deps.fetchPlaylist ? await deps.fetchPlaylist(playlistUrl) : { text: await deps.fetchText(playlistUrl), finalUrl: playlistUrl }
    finalPlaylistUrl = playlist.finalUrl
    variants = hlsVariants(playlist.text, finalPlaylistUrl)
  } catch (error) {
    if (error instanceof StreamFailureError) throw error
    return failure('upstream-error', '读取 Twitch 画质清单失败', MANUAL_URL_HINT, error)
  }
  // A media playlist (or unpairable external-audio master) can still be used directly.
  // IDs come from VIDEO / STABLE-VARIANT-ID groups so renewed signatures keep the selection stable;
  // when multiple codecs share one VIDEO id, the highest-ranked rendition keeps the bare id for
  // single-codec compatibility and secondary codecs get deterministic `id:codec` identifiers.
  const rawOptions = variants ? buildTwitchOptions(variants) : undefined
  const selectedMatch = rawOptions ? matchTwitchOption(rawOptions, deps.quality) : undefined
  // Preserve a caller's pinned codec-qualified id (e.g. `chunked:hevc`) when a transient renewal
  // only returns that single codec, so Acquisition does not overwrite selection.quality to bare `chunked`.
  const options = rawOptions && selectedMatch?.preserveId
    ? rawOptions.map(option => option === selectedMatch.option ? { ...option, id: selectedMatch.preserveId! } : option)
    : rawOptions
  const useCompactAuto = Boolean(deps.compactStream && (!deps.quality || deps.quality === 'auto'))
  const autoSelected = options
    ? (useCompactAuto
      ? options.find(option => option.height !== undefined && option.height <= 720 && (option.fps === undefined || option.fps <= 30) && option.videoCodec !== 'hevc' && option.videoCodec !== 'av1')
        ?? options.find(option => option.height !== undefined && option.height <= 720 && option.videoCodec !== 'hevc' && option.videoCodec !== 'av1')
        ?? options.find(option => option.height !== undefined && option.height <= 720)
        ?? options.find(option => option.height !== undefined && option.height <= 1080)
        ?? options.find(option => option.height === undefined)
        ?? options[0]
      : deps.preferHighestQuality === false
        ? options.find(option => option.height !== undefined && option.height <= 1080)
          ?? options.find(option => option.height === undefined)
          ?? options[0]
        : options[0])
    : undefined
  const selected = selectedMatch
    ? (selectedMatch.preserveId ? { ...selectedMatch.option, id: selectedMatch.preserveId } : selectedMatch.option)
    : autoSelected
  const notes: string[] = []
  if (deps.quality && deps.quality !== 'auto' && !selectedMatch) {
    notes.push(`所选画质不可用，已切换为${selected?.height ? ` ${selected.label}` : '原画'}`)
  }

  const streamerName = sanitizeStreamerName(token.data?.user?.displayName)
  const label = formatPlatformDisplayName('Twitch', streamerName, channel) ?? `Twitch · ${channel}`
  return {
    ok: true,
    stream: {
      platform: 'twitch',
      mediaAccess: deps.mediaAccess?.() ?? mediaChild(mediaEntry('https://usher.ttvnw.net/')),
      url: deps.proxify(selected?.url ?? finalPlaylistUrl),
      ...(selected?.audioUrl ? { audioUrl: selected.audioUrl } : {}),
      kind: 'hls',
      label,
      ...(streamerName ? { streamerName } : {}),
      displayRoom: channel,
      channel,
      requiresProxy: true,
      qualities: options?.map(variant => ({
        id: variant.id,
        label: variant.label,
        ...(variant.height ? { height: variant.height } : {}),
        ...(variant.fps ? { fps: variant.fps } : {}),
        ...(variant.videoCodec === 'hevc' ? { videoCodec: 'hevc' as const } : {}),
      })),
      quality: selected?.id,
      ...(selected?.videoCodec === 'hevc' ? { videoCodec: 'hevc' as const } : {}),
      notes,
    },
  }
}

type TwitchOption = HlsRendition & { rawId: string; label: string }

const TWITCH_CODEC_LABEL: Record<HlsVideoCodec, string> = { avc: 'H.264', hevc: 'HEVC', av1: 'AV1' }

function twitchLabel(variant: HlsRendition, includeCodec: boolean): string {
  const codecTag = includeCodec && variant.videoCodec ? TWITCH_CODEC_LABEL[variant.videoCodec] : undefined
  const isSource = variant.id === 'chunked'
  if (!variant.height) {
    return codecTag ? `原画（${codecTag}）` : '原画'
  }
  const base = `${variant.height}p${variant.fps || ''}`
  if (isSource) {
    return codecTag ? `${base}（原画 · ${codecTag}）` : `${base}（原画）`
  }
  return codecTag ? `${base}（${codecTag}）` : base
}

function buildTwitchOptions(variants: readonly HlsRendition[]): TwitchOption[] {
  // Collapse duplicate bitrates that share both VIDEO id and codec, keeping the top-ranked one.
  const deduped: HlsRendition[] = []
  const seenKeys = new Set<string>()
  for (const variant of variants) {
    const key = `${variant.id}\0${variant.videoCodec ?? ''}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    deduped.push(variant)
  }

  const countByRawId = new Map<string, number>()
  for (const variant of deduped) {
    countByRawId.set(variant.id, (countByRawId.get(variant.id) ?? 0) + 1)
  }

  const seenRawIds = new Set<string>()
  const usedIds = new Set<string>()
  return deduped.map((variant) => {
    const multiCodec = (countByRawId.get(variant.id) ?? 0) > 1
    let id = variant.id
    if (seenRawIds.has(variant.id)) {
      const suffix = variant.videoCodec ?? 'alt'
      id = `${variant.id}:${suffix}`
      let ordinal = 2
      while (usedIds.has(id)) id = `${variant.id}:${suffix}${ordinal++}`
    } else {
      seenRawIds.add(variant.id)
      let ordinal = 2
      while (usedIds.has(id)) id = `${variant.id}:${ordinal++}`
    }
    usedIds.add(id)
    return {
      ...variant,
      id,
      rawId: variant.id,
      label: twitchLabel(variant, multiCodec),
    }
  })
}

function matchTwitchOption(
  options: readonly TwitchOption[],
  requested: string | undefined,
): { option: TwitchOption; preserveId?: string } | undefined {
  if (!requested || requested === 'auto') return undefined
  const exact = options.find(option => option.id === requested)
  if (exact) return { option: exact }
  const codecQualified = /^([A-Za-z0-9_.-]{1,64}):(avc|hevc|av1)$/.exec(requested)
  if (codecQualified) {
    const [, rawId, codec] = codecQualified
    const matched = options.find(option => option.rawId === rawId && option.videoCodec === codec)
    if (matched) return { option: matched, preserveId: requested }
  }
  return undefined
}

function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2))
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length)
}
