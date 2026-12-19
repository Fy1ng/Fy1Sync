/**
 * Bilibili live room -> HLS / FLV stream, via the public web-room play-info API.
 *
 * This endpoint is the one the web player itself calls and needs no signing for
 * unrestricted rooms, so no obfuscated code has to be executed. Rooms that require
 * login or payment return a structured failure instead of being worked around.
 */

import { failure, MANUAL_URL_HINT, type QualityOption, type ResolveResult, type ResolverDeps } from './types'
import { localMediaHost, mediaChild, mediaEntry } from '../mediaAccess'
import { StreamFailureError } from '../networkFailure'
import { bilibiliId, bilibiliRoomNumber } from '../../src/core/bilibiliMetadata'
import { parseBilibiliCookieHeader } from '../../src/core/bilibiliMessage'
import { formatPlatformDisplayName, sanitizeStreamerName } from '../../src/core/streamerName'

const PLAY_INFO_API =
  'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo'
const BILIBILI_ANCHOR_WAIT_MS = 400
const REFERER = 'https://live.bilibili.com/'
const ORIGIN = 'https://live.bilibili.com'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const MEDIA_HEADERS = { Referer: REFERER, 'User-Agent': USER_AGENT }

export function parseBilibiliRoom(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null
  if (/^\d{1,12}$/.test(trimmed)) return trimmed

  let url: URL
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return null
  if (!url.hostname.toLowerCase().startsWith('live.')) return null

  const segments = url.pathname.split('/').filter(Boolean)
  for (const segment of segments.reverse()) {
    if (/^\d{1,12}$/.test(segment)) return segment
  }
  return null
}

type PlayCodec = {
  codec_name?: string
  current_qn?: number
  accept_qn?: number[]
  base_url?: string
  url_info?: Array<{ host?: string; extra?: string }>
  hdr_qn?: number | null
  hdr_type?: number
  dolby_type?: number
  drm?: boolean
}

type PlayInfoResponse = {
  code?: number
  message?: string
  data?: {
    room_id?: number
    short_id?: number
    uid?: number | string
    live_status?: number
    playurl_info?: {
      playurl?: {
        g_qn_desc?: Array<{ qn?: number; desc?: string; hdr_desc?: string; hdr_type?: number }>
        stream?: Array<{
          protocol_name?: string
          format?: Array<{
            format_name?: string
            codec?: PlayCodec[]
          }>
        }>
      }
    }
  }
}

type RenditionCandidate = {
  url: string
  urlCount: number
  hasOfficialUrl: boolean
  hdrQns: number[]
  codec: PlayCodec
  format: 'fmp4' | 'ts' | 'flv'
  kind: 'hls' | 'progressive'
  audioCodec?: 'eac3'
}

/** `1` is the legacy "room does not exist"; `19002000` is the room-service equivalent. */
const ROOM_NOT_FOUND_CODES = new Set([1, 60004, 19002000])
const FORMAT_RANK: Record<RenditionCandidate['format'], number> = { fmp4: 3, ts: 2, flv: 1 }

export async function resolveBilibili(
  input: string,
  deps: ResolverDeps,
): Promise<ResolveResult> {
  const room = parseBilibiliRoom(input)
  if (!room) {
    return failure(
      'unsupported-url',
      '无法识别哔哩哔哩直播间号',
      '支持形如 live.bilibili.com/房间号 的地址或直接输入房间号',
    )
  }

  const explicitQuality = deps.quality && /^[1-9]\d{0,5}$/.test(deps.quality) ? deps.quality : undefined
  const initialQn = explicitQuality ?? (deps.compactStream ? '150' : '10000')
  const fetchPlayInfo = async (qn: string): Promise<{ ok: true; payload: PlayInfoResponse; cookie: string | undefined } | { ok: false; result: ResolveResult }> => {
    const params = new URLSearchParams({
      room_id: room,
      protocol: '0,1',
      format: '0,1,2',
      codec: '0,1',
      qn,
      platform: 'web',
      ptype: '8',
      ...((qn === '30000' || qn === '401') && !deps.disableDolby ? { dolby: '5' } : {}),
    })
    try {
      const requestUrl = `${PLAY_INFO_API}?${params.toString()}`
      const nextCookie = await deps.cookieHeader?.('bilibili', requestUrl)
      const headers: Record<string, string> = {
        Referer: REFERER,
        Origin: ORIGIN,
        'User-Agent': USER_AGENT,
        ...(nextCookie ? { Cookie: nextCookie } : {}),
      }
      const nextPayload = (await deps.fetchJson(requestUrl, { headers })) as PlayInfoResponse
      return { ok: true, payload: nextPayload, cookie: nextCookie }
    } catch (error) {
      if (error instanceof StreamFailureError) throw error
      return {
        ok: false,
        result: failure(
          'upstream-error',
          '加载哔哩哔哩直播间信息失败',
          MANUAL_URL_HINT,
          error,
        ),
      }
    }
  }

  const initialFetch = await fetchPlayInfo(initialQn)
  if (!initialFetch.ok) return initialFetch.result
  let payload = initialFetch.payload
  let cookie = initialFetch.cookie

  // A response with no `code` at all is not a success: it means we are not talking to
  // the API we think we are, so it takes the same path as an explicit error code.
  const payloadCode = payload.code ?? -1
  if (payloadCode !== 0) {
    // -101 is the explicit account-not-logged-in code; rendition caps are not identity errors.
    if (payloadCode === -101) return failure('login-required', '哔哩哔哩登录已失效或此直播需要登录', '请登录哔哩哔哩后重试', { code: payloadCode, message: payload.message })
    // Only the codes that really mean "no such room" are reported as such; everything else
    // (-400 bad request, -352 risk control, 网关 5xx mapped to a code) is our problem or
    // theirs, and telling the user the room does not exist would send them chasing nothing.
    const code = ROOM_NOT_FOUND_CODES.has(payloadCode) ? 'room-not-found' : 'upstream-error'
    return failure(
      code,
      payload.message?.trim() || `哔哩哔哩未返回直播间 ${room} 的播放信息`,
      MANUAL_URL_HINT,
      { code: payloadCode, message: payload.message },
    )
  }
  if (payload.data?.live_status !== 1) {
    return failure('not-live', `直播间 ${room} 当前未开播`, MANUAL_URL_HINT)
  }

  let requested = Number(initialQn)
  const lineAttempt = typeof deps.lineAttempt === 'number' && Number.isSafeInteger(deps.lineAttempt) && deps.lineAttempt > 0
    ? deps.lineAttempt : 0
  const filterExcluded = (list: RenditionCandidate[]) => {
    const hasFilter = Boolean(
      deps.excludeFormats?.size
      || deps.requiredVideoCodec
      || deps.requiredAudioCodec
      || deps.maxQuality !== undefined,
    )
    if (!hasFilter) return list
    return list.filter(candidate => {
      if (deps.excludeFormats?.has(candidate.format)) return false
      if (deps.requiredVideoCodec && candidate.codec.codec_name !== deps.requiredVideoCodec) return false
      if (deps.requiredAudioCodec === 'eac3' && candidate.audioCodec !== 'eac3') return false
      if (deps.requiredAudioCodec === 'aac' && candidate.audioCodec === 'eac3') return false
      if (deps.maxQuality !== undefined) {
        const qn = validQn(candidate.codec.current_qn) ? candidate.codec.current_qn : undefined
        if (qn !== undefined && qn > deps.maxQuality) return false
      }
      return true
    })
  }
  let allRenditions = selectRenditions(payload, requested, lineAttempt, deps.disableDolby, deps.preferredVideoCodec)
  let renditions = filterExcluded(allRenditions)
  let selected = renditions[0]
  // Bounded fallback when a live room does not serve compact qn=150: retry default qn=10000
  // without ever swallowing login (-101) or not-live failures.
  if (!selected && explicitQuality === undefined && deps.compactStream && initialQn !== '10000') {
    const fallbackFetch = await fetchPlayInfo('10000')
    if (fallbackFetch.ok && (fallbackFetch.payload.code ?? -1) === 0 && fallbackFetch.payload.data?.live_status === 1) {
      payload = fallbackFetch.payload
      cookie = fallbackFetch.cookie
      requested = 10000
      allRenditions = selectRenditions(payload, requested, lineAttempt, deps.disableDolby, deps.preferredVideoCodec)
      renditions = filterExcluded(allRenditions)
      selected = renditions[0]
    }
  }
  if (!selected) {
    return failure(
      'needs-manual-url',
      `直播间 ${room} 未返回可用的播放地址`,
      MANUAL_URL_HINT,
    )
  }

  // Opportunistic upgrade on auto-load when global highest quality is enabled and the room
  // advertises a playable tier strictly above default 原画 (10000), e.g. 2K (15000), 4K (20000), 原画真彩 (25000).
  const initialAuthenticated = hasBilibiliAuthCookie(cookie)
  if (explicitQuality === undefined && deps.preferHighestQuality === true && !deps.compactStream) {
    const initialCurrent = validQn(selected.codec.current_qn) ? selected.codec.current_qn : undefined
    const initialDelivered = renditions.flatMap(({ codec }) => validQn(codec.current_qn) ? [codec.current_qn] : [])
    const initialMaxDelivered = initialDelivered.length ? Math.max(...initialDelivered) : initialCurrent
    const anonymousCapped = !initialAuthenticated && initialMaxDelivered !== undefined && initialMaxDelivered < requested
    if (!anonymousCapped) {
      const aacAccepted = new Set<number>()
      const eac3Accepted = new Set<number>()
      for (const candidate of renditions) {
        for (const qn of candidate.codec.accept_qn?.filter(validQn) ?? []) {
          if (candidate.audioCodec === 'eac3') eac3Accepted.add(qn)
          else aacAccepted.add(qn)
        }
      }
      const higherCandidates = [...new Set(
        renditions.flatMap(({ codec }) => codec.accept_qn?.filter(validQn) ?? []),
      )].filter(qn =>
        qn > Math.max(requested, initialCurrent ?? 0)
        && qn !== 30000
        && qn !== 401
        && (!eac3Accepted.has(qn) || aacAccepted.has(qn)),
      ).sort((a, b) => b - a)
      for (const upgradeTarget of higherCandidates.slice(0, 2)) {
        let upgradeFetch: Awaited<ReturnType<typeof fetchPlayInfo>> | undefined
        try {
          upgradeFetch = await fetchPlayInfo(String(upgradeTarget))
        } catch (error) {
          const detail = error instanceof StreamFailureError && error.failure.detail && typeof error.failure.detail === 'object'
            ? error.failure.detail as { name?: unknown }
            : undefined
          if ((error instanceof Error && error.name === 'AbortError') || detail?.name === 'AbortError') throw error
          continue
        }
        if (upgradeFetch.ok && (upgradeFetch.payload.code ?? -1) === 0 && upgradeFetch.payload.data?.live_status === 1) {
          const upgradeAll = selectRenditions(upgradeFetch.payload, upgradeTarget, lineAttempt, true)
          const upgradeFiltered = filterExcluded(upgradeAll).filter(candidate =>
            !(candidate.format === 'flv' && candidate.audioCodec === 'eac3') && candidate.audioCodec !== 'eac3',
          )
          const upgradePicked = upgradeFiltered[0]
          const upgradeCurrent = upgradePicked && validQn(upgradePicked.codec.current_qn) ? upgradePicked.codec.current_qn : undefined
          if (upgradePicked && upgradeCurrent !== undefined && upgradeCurrent > (initialCurrent ?? 0)) {
            payload = upgradeFetch.payload
            cookie = upgradeFetch.cookie
            requested = upgradeCurrent
            allRenditions = upgradeAll
            renditions = upgradeFiltered
            selected = upgradePicked
            break
          }
        }
      }
    }
  }

  const descriptions = new Map<number, string>()
  for (const item of payload.data?.playurl_info?.playurl?.g_qn_desc ?? []) {
    const safeDesc = validQn(item.qn) ? safeQualityLabel(item.desc) : undefined
    if (safeDesc) descriptions.set(item.qn!, safeDesc)
  }
  const label = (qn: number) => descriptions.get(qn) ?? QUALITY_LABELS[qn] ?? '未知画质'
  const current = validQn(selected.codec.current_qn) ? selected.codec.current_qn : undefined
  const selectedHevc = selected.codec.codec_name === 'hevc'
  const available = [...new Set([
    ...allRenditions.flatMap(({ codec }) => codec.accept_qn?.filter(validQn) ?? []),
    ...allRenditions.flatMap(({ codec }) => validQn(codec.current_qn) ? [codec.current_qn] : []),
    ...(current === undefined ? [] : [current]),
  ])].sort((a, b) => b - a)

  const avcQns = new Set<number>()
  const deliveredAvcQns = new Set<number>()
  const deliveredNonDolbyAvcQns = new Set<number>()
  const deliveredHevcQns = new Set<number>()
  const hevcHdrQns = new Set<number>()
  const acceptAacQns = new Set<number>()
  const acceptEac3Qns = new Set<number>()
  const deliveredAacQns = new Set<number>()
  const deliveredEac3Qns = new Set<number>()
  const deliveredQns = new Set<number>()
  for (const candidate of allRenditions) {
    const { codec } = candidate
    const acceptList = codec.accept_qn?.filter(validQn) ?? []
    const deliveredQn = validQn(codec.current_qn) ? codec.current_qn : undefined
    if (deliveredQn !== undefined) deliveredQns.add(deliveredQn)
    if (candidate.audioCodec === 'eac3') {
      for (const qn of acceptList) acceptEac3Qns.add(qn)
      if (deliveredQn !== undefined) deliveredEac3Qns.add(deliveredQn)
    } else {
      for (const qn of acceptList) acceptAacQns.add(qn)
      if (deliveredQn !== undefined) deliveredAacQns.add(deliveredQn)
    }
    if (codec.codec_name === 'avc') {
      for (const qn of acceptList) avcQns.add(qn)
      if (deliveredQn !== undefined) {
        avcQns.add(deliveredQn)
        deliveredAvcQns.add(deliveredQn)
        if (!candidate.audioCodec) deliveredNonDolbyAvcQns.add(deliveredQn)
      }
    } else if (codec.codec_name === 'hevc') {
      if (deliveredQn !== undefined) deliveredHevcQns.add(deliveredQn)
      for (const hdrQn of candidate.hdrQns) hevcHdrQns.add(hdrQn)
      if ((codec.hdr_type ?? 0) > 0 && deliveredQn !== undefined) hevcHdrQns.add(deliveredQn)
    }
  }
  const maxDelivered = deliveredQns.size ? Math.max(...deliveredQns) : current
  const maxDeliveredAvc = deliveredNonDolbyAvcQns.size
    ? Math.max(...deliveredNonDolbyAvcQns)
    : (deliveredAvcQns.size ? Math.max(...deliveredAvcQns) : undefined)

  const authenticated = hasBilibiliAuthCookie(cookie)
  // Only treat an auto-load as downgraded when a higher advertised tier within the requested ceiling
  // was NOT delivered at all (avoids warning when skipping delivered Dolby E-AC-3 or unrequested 2K/4K).
  const hasHigherNonDeliveredQn = current !== undefined
    && allRenditions.some(({ codec }) =>
      (codec.accept_qn ?? []).some(qn => validQn(qn) && qn > current && qn <= requested && !deliveredQns.has(qn)),
    )
  const notes: string[] = []
  if (explicitQuality !== undefined && current !== undefined && current !== requested) {
    if (authenticated && current < requested) {
      notes.push(`所选画质不可用，已切换为${label(current)}（请检查哔哩哔哩登录状态或该直播间画质限制）`)
    } else {
      notes.push(`所选画质不可用，已切换为${label(current)}`)
    }
  } else if (
    explicitQuality === undefined
    && authenticated
    && current !== undefined
    && current < requested
    && hasHigherNonDeliveredQn
  ) {
    notes.push(`请求${label(requested)}，当前返回${label(current)}（请检查哔哩哔哩登录状态或该直播间画质限制）`)
  }

  const qualities: QualityOption[] | undefined = available.length ? available.map((qn) => {
    const isHevc = !avcQns.has(qn)
      || (qn === current && selectedHevc)
      || (deliveredHevcQns.has(qn) && !deliveredAvcQns.has(qn) && (maxDeliveredAvc === undefined || qn > maxDeliveredAvc))
    const isHdr = isHevc && (hevcHdrQns.has(qn) || (qn === current && (selected.codec.hdr_type ?? 0) > 0))
    // Actual AAC delivery for a tier always overrides another rendition's accept_qn advertisement.
    const isEac3 = !deliveredAacQns.has(qn) && (
      deliveredEac3Qns.has(qn)
      || (acceptEac3Qns.has(qn) && !acceptAacQns.has(qn))
    )
    // Only mark tiers strictly above every playable delivered rendition as login-gated when the
    // server genuinely downgraded an anonymous request; never disable a tier with a delivered URL.
    const requiresLogin = !authenticated
      && maxDelivered !== undefined
      && maxDelivered < requested
      && qn > maxDelivered
      && !deliveredQns.has(qn)
    return {
      id: String(qn),
      label: label(qn),
      ...(requiresLogin ? { requiresLogin: true } : {}),
      ...(isHevc ? { videoCodec: 'hevc' as const } : {}),
      ...(isEac3 ? { audioCodec: 'eac3' as const } : {}),
      ...(isHdr ? { hdr: true as const } : {}),
    }
  }) : undefined

  const confirmedRoom = bilibiliRoomNumber(payload.data?.room_id)
  const shortRoom = bilibiliRoomNumber(payload.data?.short_id)
  const displayRoom = shortRoom ?? (confirmedRoom && room !== confirmedRoom ? room : undefined)
  const anchorUid = bilibiliId(payload.data?.uid)
  const streamerName = sanitizeStreamerName(
    anchorUid && deps.fetchBilibiliAnchorName
      ? await raceAnchorLookup(deps.fetchBilibiliAnchorName, anchorUid)
      : null,
  )
  const streamLabel = formatPlatformDisplayName('哔哩哔哩', streamerName, displayRoom ?? room) ?? `哔哩哔哩 ${room}`
  return {
    ok: true,
    stream: {
      platform: 'bilibili',
      mediaAccess: mediaChild(mediaEntry(REFERER)),
      url: deps.proxify(selected.url),
      kind: selected.kind,
      inputContainer: selected.format,
      cdnLineCount: selected.urlCount,
      label: streamLabel,
      ...(streamerName ? { streamerName } : {}),
      ...(displayRoom ? { displayRoom } : {}),
      channel: room,
      ...(confirmedRoom ? { sourceRoom: confirmedRoom, danmakuRoom: `bilibili:${confirmedRoom}` } : {}),
      requiresProxy: true,
      headers: { ...MEDIA_HEADERS },
      qualities,
      quality: current === undefined ? undefined : String(current),
      ...(selectedHevc ? { videoCodec: 'hevc' as const } : {}),
      ...(selected.audioCodec ? { audioCodec: selected.audioCodec } : {}),
      notes,
    },
  }
}

/**
 * Match the actual quality across HLS (fMP4 / TS) and HTTP-FLV renditions.
 * Muxable containers (avoiding FLV+E-AC-3) win first, then exact qn matches,
 * then renditions within the requested qn budget (`<= requested`, preferring compatible AAC then
 * highest actual qn; if all exceed `requested`, preferring closest qn above then compatible AAC),
 * then AVC over HEVC on equal qn, then official CDNs over PCDN-only pools, and finally fMP4 > TS > FLV.
 */
function selectRenditions(
  payload: PlayInfoResponse,
  requested: number,
  lineAttempt = 0,
  disableDolby = false,
  preferredVideoCodec: 'avc' | 'hevc' = 'avc',
): RenditionCandidate[] {
  const streams = payload.data?.playurl_info?.playurl?.stream ?? []
  type CandidateBucket = {
    rawUrls: string[]
    hdrQns: Set<number>
    codec: PlayCodec
    format: RenditionCandidate['format']
    kind: RenditionCandidate['kind']
    audioCodec?: 'eac3'
  }
  const merged = new Map<string, CandidateBucket>()
  for (const stream of streams) {
    const isHls = stream.protocol_name === 'http_hls'
    const isFlv = stream.protocol_name === 'http_stream'
    if (!isHls && !isFlv) continue
    for (const format of stream.format ?? []) {
      const name = format.format_name
      if (isHls && name !== 'fmp4' && name !== 'ts') continue
      if (isFlv && name !== 'flv') continue
      const formatName = name as RenditionCandidate['format']
      for (const codec of format.codec ?? []) {
        if ((codec.codec_name !== 'avc' && codec.codec_name !== 'hevc') || codec.drm === true) continue
        const audioCodec = (codec.dolby_type ?? 0) > 0 ? 'eac3' as const : undefined
        if (disableDolby && audioCodec === 'eac3') continue
        if (!codec.base_url) continue
        const entryUrls = (codec.url_info ?? [])
          .map(info => buildStreamUrl(info.host, codec.base_url!, info.extra))
          .filter((value): value is string => value !== null)
        if (entryUrls.length === 0) continue
        const qnKey = validQn(codec.current_qn) ? String(codec.current_qn) : ''
        const hdrFlag = (codec.hdr_type ?? 0) > 0 ? '1' : '0'
        const mergeKey = `${formatName}|${codec.codec_name}|${qnKey}|${audioCodec ?? ''}|${hdrFlag}`
        const existing = merged.get(mergeKey)
        if (existing) {
          existing.rawUrls.push(...entryUrls)
          if (validQn(codec.hdr_qn)) existing.hdrQns.add(codec.hdr_qn)
          const unionAccept = [...new Set([
            ...(existing.codec.accept_qn ?? []).filter(validQn),
            ...(codec.accept_qn ?? []).filter(validQn),
          ])]
          existing.codec = {
            ...existing.codec,
            ...(unionAccept.length ? { accept_qn: unionAccept } : {}),
            ...(existing.codec.hdr_qn == null && validQn(codec.hdr_qn) ? { hdr_qn: codec.hdr_qn } : {}),
          }
        } else {
          const hdrQns = new Set<number>()
          if (validQn(codec.hdr_qn)) hdrQns.add(codec.hdr_qn)
          merged.set(mergeKey, {
            rawUrls: [...entryUrls],
            hdrQns,
            codec,
            format: formatName,
            kind: isHls ? 'hls' : 'progressive',
            ...(audioCodec ? { audioCodec } : {}),
          })
        }
      }
    }
  }
  const candidates: RenditionCandidate[] = []
  for (const bucket of merged.values()) {
    const urls = orderBilibiliUrls(bucket.rawUrls)
    if (urls.length === 0) continue
    candidates.push({
      url: urls[lineAttempt % urls.length]!,
      urlCount: urls.length,
      hasOfficialUrl: urls.some(url => !isBilibiliPcdnUrl(url)),
      hdrQns: [...bucket.hdrQns],
      codec: bucket.codec,
      format: bucket.format,
      kind: bucket.kind,
      ...(bucket.audioCodec ? { audioCodec: bucket.audioCodec } : {}),
    })
  }
  const muxable = (candidate: RenditionCandidate) => !(candidate.format === 'flv' && candidate.audioCodec === 'eac3')
  return candidates.sort((a, b) => {
    const qnA = validQn(a.codec.current_qn) ? a.codec.current_qn : undefined
    const qnB = validQn(b.codec.current_qn) ? b.codec.current_qn : undefined
    const withinA = qnA !== undefined && qnA <= requested
    const withinB = qnB !== undefined && qnB <= requested
    const distA = qnA !== undefined ? Math.abs(qnA - requested) : Number.POSITIVE_INFINITY
    const distB = qnB !== undefined ? Math.abs(qnB - requested) : Number.POSITIVE_INFINITY
    const audioDiff = Number(!b.audioCodec) - Number(!a.audioCodec)
    const distDiff = distA - distB
    return Number(muxable(b)) - Number(muxable(a))
      || Number(qnB === requested) - Number(qnA === requested)
      || Number(withinB) - Number(withinA)
      || (withinA ? (audioDiff || distDiff) : (distDiff || audioDiff))
      || Number(b.codec.codec_name === preferredVideoCodec) - Number(a.codec.codec_name === preferredVideoCodec)
      || Number(b.hasOfficialUrl) - Number(a.hasOfficialUrl)
      || (FORMAT_RANK[b.format] ?? 0) - (FORMAT_RANK[a.format] ?? 0)
  })
}

export function isBilibiliPcdnUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const osParam = parsed.searchParams.get('os')?.toLowerCase()
  const nonDefaultPort = parsed.port !== ''
    && !((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80'))
  return /(?:^|[.-])mcdn(?:[.-]|\d|$)/.test(host)
    || /(?:^|[.-])pcdn(?:[.-]|\d|$)/.test(host)
    || /(?:^|\.)szbdyd\.com$/.test(host)
    || /(?:^|\.)mountaintoys\.cn$/.test(host)
    || /(?:^|\.)(?:nexusedgeio|ahdohpiechei)\.com$/.test(host)
    || /^xy[0-9a-f]{1,4}(?:x[0-9a-f]{1,4}){3,}xy\./.test(host)
    || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)
    || (host.startsWith('[') && host.endsWith(']'))
    || nonDefaultPort
    || osParam === 'mcdn'
    || osParam === 'pcdn'
}

/** Prefer official/regular CDNs while retaining mcdn/PCDN hosts at the tail of the rotation pool. */
function orderBilibiliUrls(rawUrls: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const raw of rawUrls) {
    let canonical = raw
    try { canonical = new URL(raw).href } catch { /* Keep raw fallback key. */ }
    if (seen.has(canonical)) continue
    seen.add(canonical)
    unique.push(raw)
  }
  if (unique.length <= 1) return unique
  const official: string[] = []
  const pcdn: string[] = []
  for (const url of unique) {
    if (isBilibiliPcdnUrl(url)) pcdn.push(url)
    else official.push(url)
  }
  return [...official, ...pcdn]
}

function buildStreamUrl(host: unknown, baseUrl: string, extra: unknown): string | null {
  if (typeof host !== 'string' || !host || /[\x00-\x20\x7f]/.test(host) || /[\x00-\x20\x7f]/.test(baseUrl)) return null
  const suffix = typeof extra === 'string' ? extra : ''
  if (/[\x00-\x20\x7f]/.test(suffix)) return null
  let joined: string
  if (!suffix) {
    joined = `${host}${baseUrl}`
  } else if (baseUrl.includes('?')) {
    const trimmed = suffix.startsWith('?') ? suffix.slice(1) : suffix
    if (!trimmed) joined = `${host}${baseUrl}`
    else joined = `${host}${baseUrl}${baseUrl.endsWith('?') || baseUrl.endsWith('&') ? '' : '&'}${trimmed}`
  } else {
    joined = `${host}${baseUrl}${suffix.startsWith('?') ? suffix : `?${suffix}`}`
  }
  try {
    const parsed = new URL(joined)
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || localMediaHost(parsed.hostname)) return null
    return joined
  } catch {
    return null
  }
}

function safeQualityLabel(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined
  const cleaned = raw.trim()
  if (!cleaned || cleaned.length > maxLen || /[?:&=\/\\]/.test(cleaned)) return undefined
  return cleaned
}

function hasBilibiliAuthCookie(cookie: string | undefined): boolean {
  if (!cookie) return false
  const parsed = parseBilibiliCookieHeader(cookie)
  const sessdata = parsed?.get('SESSDATA')
  return Boolean(sessdata && sessdata.length <= 4096 && !/^(null|undefined)$/i.test(sessdata))
}

function validQn(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 999_999
}

function raceAnchorLookup(
  lookup: (uid: string) => Promise<string | null>,
  uid: string,
  budgetMs = BILIBILI_ANCHOR_WAIT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), budgetMs)
    Promise.resolve()
      .then(() => lookup(uid))
      .then(value => finish(value), () => finish(null))
  })
}

const QUALITY_LABELS: Record<number, string> = {
  80: '流畅',
  150: '高清',
  250: '超清',
  400: '蓝光',
  401: '蓝光(杜比)',
  10000: '原画',
  15000: '2K',
  20000: '4K',
  25000: '原画真彩',
  30000: '杜比',
}
