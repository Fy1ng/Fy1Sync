/**
 * Twitch live stream resolver for the standalone Twitch plugin.
 * Fetches PlaybackAccessToken from Twitch GQL, fetches the Usher HLS master playlist
 * through Main's media network context (`networkPurpose: 'media'`) to obtain a
 * Main-owned `mediaScopeId`, and selects the optimal rendition via `hlsVariant.ts`.
 */

import { randomBytes } from 'node:crypto'
import type {
  PluginAuthContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginResolvedStream,
  PluginStreamQualityOption,
  PluginStreamResolveFailure,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
} from '../../../../packages/plugin-sdk'
import { parseTwitchChannelOrPrefixed } from './channelParser'
import {
  asRecord,
  formatPlatformDisplayName,
  MANUAL_URL_HINT,
  sanitizeDiagnosticDetail,
  sanitizeStreamerName,
  TWITCH_GQL_ENDPOINT,
  TWITCH_PLATFORM_ID,
  TWITCH_PLATFORM_LABEL,
  TWITCH_USHER_BASE,
  TWITCH_WEB_CLIENT_ID,
} from './constants'
import { hlsVariants, type HlsRendition, type HlsVideoCodec } from './hlsVariant'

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

const GQL_AUTH_ERROR_RE = /\b(?:unauth(?:orized|enticated)?|invalid\s+oauth(?:\s+token)?|oauth\s+(?:token\s+)?(?:invalid|expired|revoked)|(?:invalid|expired|revoked)\s+(?:access\s+|auth\s+|oauth\s+)?token|authentication\s+failed|login\s+required|http\s*401)\b/i
const GQL_RESTRICTED_ERROR_RE = /\b(?:forbidden|geo[- ]?restrict(?:ed|ion)?|restrict(?:ed|ion)|dmca|suspend(?:ed)?|banned)\b/i

type TokenResponse = {
  data?: {
    streamPlaybackAccessToken?: { value?: string; signature?: string } | null
    user?: { displayName?: string } | null
  }
  errors?: Array<{ message?: string }>
}

export interface TwitchStreamResolverDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getAuthorization'>
  readonly randomHex?: (length: number) => string
}

type TwitchOption = HlsRendition & { rawId: string; label: string }

const TWITCH_CODEC_LABEL: Record<HlsVideoCodec, string> = {
  avc: 'H.264',
  hevc: 'HEVC',
  av1: 'AV1',
}

function fail(failure: PluginStreamResolveFailure): PluginStreamResolveResult {
  return { ok: false, failure }
}

function defaultRandomHex(length: number): string {
  return randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length)
}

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

export function buildTwitchOptions(variants: readonly HlsRendition[]): TwitchOption[] {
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

export function matchTwitchOption(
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

function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const rec = error as { status?: unknown; failure?: { status?: unknown } }
  if (typeof rec.status === 'number') return rec.status
  if (typeof rec.failure?.status === 'number') return rec.failure.status
  return undefined
}

export async function resolveTwitchStream(
  req: PluginStreamResolveRequest,
  deps: TwitchStreamResolverDeps,
  signal?: AbortSignal,
): Promise<PluginStreamResolveResult> {
  const channel = parseTwitchChannelOrPrefixed(req.confirmedRoom || req.input)
  if (!channel) {
    return fail({
      code: 'unsupported-url',
      message: '无法从输入中识别 Twitch 频道名',
      hint: '支持形如 twitch.tv/频道名 的直播地址或直接输入频道名。点播 VOD 请直接粘贴播放地址。',
    })
  }

  let authorization: string | null = null
  try {
    const rawAuth = await deps.auth?.getAuthorization(TWITCH_PLATFORM_ID, TWITCH_GQL_ENDPOINT)
    authorization = typeof rawAuth === 'string' && rawAuth.trim() ? rawAuth.trim() : null
  } catch {
    authorization = null
  }

  let gqlResponse: PluginNetResponse
  try {
    gqlResponse = await deps.net.request({
      url: TWITCH_GQL_ENDPOINT,
      method: 'POST',
      platform: TWITCH_PLATFORM_ID,
      networkPurpose: 'media',
      headers: {
        'client-id': TWITCH_WEB_CLIENT_ID,
        'content-type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken',
        query: PLAYBACK_TOKEN_QUERY,
        variables: { login: channel, isLive: true, playerType: 'site' },
      }),
    }, signal)
  } catch (error) {
    if (signal?.aborted) {
      return fail({ code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' })
    }
    const errObj = error && typeof error === 'object'
      ? (error as { code?: unknown; reason?: unknown; stage?: unknown; status?: unknown; source?: unknown; failure?: { code?: unknown; stage?: unknown; status?: unknown; source?: unknown } })
      : null
    const errCode = typeof errObj?.failure?.code === 'string'
      ? errObj.failure.code
      : (typeof errObj?.code === 'string'
        ? errObj.code
        : (typeof errObj?.reason === 'string' ? errObj.reason : undefined))
    const errStage = typeof errObj?.failure?.stage === 'string'
      ? errObj.failure.stage
      : (typeof errObj?.stage === 'string' ? errObj.stage : 'resolve')
    const status = readErrorStatus(error)
    if (authorization && status === 401) {
      return fail({
        code: 'login-required',
        status: 401,
        message: 'Twitch 登录已失效',
        hint: '请重新登录 Twitch 后重试',
        detail: sanitizeDiagnosticDetail(error),
      })
    }
    return fail({
      code: 'upstream-error',
      stage: errStage,
      ...(errCode ? { reason: errCode } : {}),
      source: 'page',
      ...(status !== undefined ? { status } : {}),
      message: '请求 Twitch 播放令牌失败',
      hint: MANUAL_URL_HINT,
      detail: sanitizeDiagnosticDetail(error),
    })
  }

  if (gqlResponse.status === 401 && authorization) {
    return fail({
      code: 'login-required',
      status: 401,
      message: 'Twitch 登录已失效',
      hint: '请重新登录 Twitch 后重试',
    })
  }
  if (gqlResponse.status === 403 || gqlResponse.status === 451) {
    return fail({
      code: 'restricted',
      stage: 'http',
      reason: `http-${gqlResponse.status}`,
      source: 'page',
      status: gqlResponse.status,
      message: `频道 ${channel} 当前受限或无法访问`,
      hint: MANUAL_URL_HINT,
      detail: { status: gqlResponse.status },
    })
  }
  if (gqlResponse.status === 404) {
    return fail({
      code: 'room-not-found',
      status: 404,
      message: `未找到 Twitch 频道 ${channel}`,
      hint: MANUAL_URL_HINT,
    })
  }
  if (!gqlResponse.ok) {
    const httpReason = gqlResponse.status >= 400 && gqlResponse.status <= 599 ? `http-${gqlResponse.status}` : 'http-failed'
    return fail({
      code: 'upstream-error',
      stage: 'http',
      reason: httpReason,
      source: 'page',
      status: gqlResponse.status,
      message: '请求 Twitch 播放令牌失败',
      hint: MANUAL_URL_HINT,
    })
  }

  let token: TokenResponse
  try {
    token = JSON.parse(gqlResponse.bodyText) as TokenResponse
  } catch (error) {
    return fail({
      code: 'upstream-error',
      source: 'page',
      message: '请求 Twitch 播放令牌失败',
      hint: MANUAL_URL_HINT,
      detail: sanitizeDiagnosticDetail(error),
    })
  }

  const gqlErrors = Array.isArray(token?.errors) ? token.errors : []
  if (gqlErrors.length > 0) {
    const joined = gqlErrors.map(e => (typeof e?.message === 'string' ? e.message : '')).join(' ')
    if (authorization && GQL_AUTH_ERROR_RE.test(joined)) {
      return fail({
        code: 'login-required',
        message: 'Twitch 登录已失效',
        hint: '请重新登录 Twitch 后重试',
      })
    }
    if (GQL_RESTRICTED_ERROR_RE.test(joined)) {
      return fail({
        code: 'restricted',
        message: `频道 ${channel} 当前受限或无法访问`,
        hint: MANUAL_URL_HINT,
      })
    }
  }

  const tokenData = asRecord(token?.data)
  const access = token?.data?.streamPlaybackAccessToken
  if (!access?.value || !access.signature) {
    if (gqlErrors.length > 0) {
      return fail({
        code: 'upstream-error',
        stage: 'resolve',
        source: 'page',
        message: '请求 Twitch 播放令牌失败',
        hint: MANUAL_URL_HINT,
      })
    }
    if (Object.hasOwn(tokenData, 'user') && tokenData.user === null) {
      return fail({
        code: 'room-not-found',
        message: `未找到 Twitch 频道 ${channel}`,
        hint: MANUAL_URL_HINT,
      })
    }
    return fail({
      code: 'not-live',
      message: `频道 ${channel} 当前不在直播，或该频道受限`,
      hint: MANUAL_URL_HINT,
    })
  }

  const randomHex = deps.randomHex ?? defaultRandomHex
  const params = new URLSearchParams({
    allow_source: 'true',
    allow_audio_only: 'true',
    // Ads and low-latency mode both hurt sync stability; a plain playlist is preferred.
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
  const playlistUrl = `${TWITCH_USHER_BASE}/${channel}.m3u8?${params.toString()}`

  let playlistRes: PluginNetResponse
  try {
    playlistRes = await deps.net.request({
      url: playlistUrl,
      method: 'GET',
      platform: TWITCH_PLATFORM_ID,
      networkPurpose: 'media',
      headers: {
        Accept: 'application/vnd.apple.mpegurl, application/x-mpegurl, text/plain;q=0.9, */*;q=0.8',
      },
    }, signal)
  } catch (error) {
    if (signal?.aborted) {
      return fail({ code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '取流操作已取消' })
    }
    const status = readErrorStatus(error)
    return fail({
      code: 'upstream-error',
      stage: 'resolve',
      source: 'media',
      ...(status !== undefined ? { status } : {}),
      message: '读取 Twitch 画质清单失败',
      hint: MANUAL_URL_HINT,
      detail: sanitizeDiagnosticDetail(error),
    })
  }

  if (playlistRes.status === 404) {
    return fail({
      code: 'not-live',
      status: 404,
      source: 'media',
      message: `频道 ${channel} 当前不在直播`,
      hint: MANUAL_URL_HINT,
    })
  }
  if (playlistRes.status === 410) {
    return fail({
      code: 'room-not-found',
      status: 410,
      source: 'media',
      message: `未找到 Twitch 频道 ${channel}`,
      hint: MANUAL_URL_HINT,
    })
  }
  if (playlistRes.status === 403 || playlistRes.status === 451) {
    return fail({
      code: 'restricted',
      status: playlistRes.status,
      source: 'media',
      message: `频道 ${channel} 当前受限或无法访问`,
      hint: MANUAL_URL_HINT,
    })
  }
  if (playlistRes.status === 401 && authorization) {
    return fail({
      code: 'login-required',
      status: 401,
      source: 'media',
      message: 'Twitch 登录已失效',
      hint: '请重新登录 Twitch 后重试',
    })
  }
  if (!playlistRes.ok) {
    return fail({
      code: 'upstream-error',
      stage: 'resolve',
      source: 'media',
      status: playlistRes.status,
      message: '读取 Twitch 画质清单失败',
      hint: MANUAL_URL_HINT,
    })
  }

  const finalPlaylistUrl = playlistRes.url || playlistUrl
  let variants: HlsRendition[] | null
  try {
    variants = hlsVariants(playlistRes.bodyText, finalPlaylistUrl)
  } catch (error) {
    return fail({
      code: 'upstream-error',
      stage: 'resolve',
      source: 'media',
      message: '读取 Twitch 画质清单失败',
      hint: MANUAL_URL_HINT,
      detail: sanitizeDiagnosticDetail(error),
    })
  }

  const rawOptions = variants ? buildTwitchOptions(variants) : undefined
  const selectedMatch = rawOptions ? matchTwitchOption(rawOptions, req.quality) : undefined
  // Preserve a caller's pinned codec-qualified id (e.g. `chunked:hevc`) when a transient renewal
  // only returns that single codec, so Acquisition does not overwrite selection.quality back to bare `chunked`.
  const options = rawOptions && selectedMatch?.preserveId
    ? rawOptions.map(option => (option === selectedMatch.option ? { ...option, id: selectedMatch.preserveId! } : option))
    : rawOptions

  const useCompactAuto = Boolean(req.compactStream && (!req.quality || req.quality === 'auto'))
  const autoSelected = options
    ? (useCompactAuto
      ? options.find(option => option.height !== undefined && option.height <= 720 && (option.fps === undefined || option.fps <= 30) && option.videoCodec !== 'hevc' && option.videoCodec !== 'av1')
        ?? options.find(option => option.height !== undefined && option.height <= 720 && option.videoCodec !== 'hevc' && option.videoCodec !== 'av1')
        ?? options.find(option => option.height !== undefined && option.height <= 720)
        ?? options.find(option => option.height !== undefined && option.height <= 1080)
        ?? options.find(option => option.height === undefined)
        ?? options[0]
      : req.preferHighestQuality === false
        ? options.find(option => option.height !== undefined && option.height <= 1080)
          ?? options.find(option => option.height === undefined)
          ?? options[0]
        : options[0])
    : undefined

  const selected = selectedMatch
    ? (selectedMatch.preserveId ? { ...selectedMatch.option, id: selectedMatch.preserveId } : selectedMatch.option)
    : autoSelected

  const notes: string[] = []
  if (req.quality && req.quality !== 'auto' && !selectedMatch) {
    notes.push(`所选画质不可用，已切换为${selected?.height ? ` ${selected.label}` : '原画'}`)
  }

  const streamerName = sanitizeStreamerName(token.data?.user?.displayName)
  const label = formatPlatformDisplayName(TWITCH_PLATFORM_LABEL, streamerName, channel) ?? `Twitch · ${channel}`

  const qualities: PluginStreamQualityOption[] | undefined = options?.map(variant => ({
    id: variant.id,
    label: variant.label,
    ...(variant.height ? { height: variant.height } : {}),
    ...(variant.fps ? { fps: variant.fps } : {}),
    ...(variant.videoCodec === 'hevc' ? { videoCodec: 'hevc' as const } : {}),
  }))

  const stream: PluginResolvedStream = {
    platform: TWITCH_PLATFORM_ID,
    url: selected?.url ?? finalPlaylistUrl,
    ...(selected?.audioUrl ? { audioUrl: selected.audioUrl } : {}),
    kind: 'hls',
    label,
    ...(streamerName ? { streamerName } : {}),
    displayRoom: channel,
    channel,
    requiresProxy: true,
    ...(qualities ? { qualities } : {}),
    ...(selected?.id !== undefined ? { quality: selected.id } : {}),
    ...(selected?.videoCodec === 'hevc' ? { videoCodec: 'hevc' as const } : {}),
    ...(playlistRes.mediaScopeId ? { mediaScopeId: playlistRes.mediaScopeId } : {}),
    mediaIsChild: true,
    notes,
  }

  return { ok: true, stream }
}
