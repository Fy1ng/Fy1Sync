/**
 * Bilibili live stream resolver (`getRoomPlayInfo` v2).
 * Full behavioral parity with `server/platforms/bilibili.ts`, executing strictly
 * via `ctx.net.request` and `ctx.auth`.
 */

import type {
  PluginBackendContext,
  PluginStreamQualityOption,
  PluginStreamResolveFailure,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
} from '../../../../packages/plugin-sdk'
import {
  BILIBILI_ORIGIN,
  BILIBILI_REFERER,
  BILIBILI_USER_AGENT,
  bilibiliId,
  bilibiliRoomNumber,
  formatPlatformDisplayName,
  isLocalMediaHost,
  parseBilibiliRoom,
  sanitizeStreamerName,
} from './shared'

const PLAY_INFO_API = 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo'
const ANCHOR_API = 'https://api.live.bilibili.com/live_user/v1/Master/info'
const ANCHOR_WAIT_MS = 400
const ANCHOR_TIMEOUT_MS = 1_500
const ANCHOR_TTL_MS = 10 * 60_000
const ANCHOR_CACHE_MAX = 64
const MANUAL_URL_HINT = '请检查直播间是否开播，也可在官方直播间抓取或粘贴视频直链'
const MEDIA_HEADERS = { Referer: BILIBILI_REFERER, 'User-Agent': BILIBILI_USER_AGENT } as const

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

const ROOM_NOT_FOUND_CODES = new Set([1, 60004, 19002000])
const FORMAT_RANK: Record<RenditionCandidate['format'], number> = { fmp4: 3, ts: 2, flv: 1 }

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

function fail(
  code: PluginStreamResolveFailure['code'],
  message: string,
  hint?: string,
  extra?: Partial<PluginStreamResolveFailure>,
): PluginStreamResolveResult {
  return {
    ok: false,
    failure: {
      code,
      message,
      ...(hint ? { hint } : {}),
      ...extra,
    },
  }
}

function validQn(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 999_999
}

function safeQualityLabel(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined
  const cleaned = raw.trim()
  if (!cleaned || cleaned.length > maxLen || /[?:&=/\\]/.test(cleaned)) return undefined
  return cleaned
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
  const nonDefaultPort =
    parsed.port !== ''
    && !((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80'))
  return (
    /(?:^|[.-])mcdn(?:[.-]|\d|$)/.test(host)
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
  )
}

function orderBilibiliUrls(rawUrls: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const raw of rawUrls) {
    let canonical = raw
    try {
      canonical = new URL(raw).href
    } catch {
      /* Keep raw fallback key. */
    }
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
  if (typeof host !== 'string' || !host || /[\x00-\x20\x7f]/.test(host) || /[\x00-\x20\x7f]/.test(baseUrl)) {
    return null
  }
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
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      || parsed.username
      || parsed.password
      || isLocalMediaHost(parsed.hostname)
    ) {
      return null
    }
    return joined
  } catch {
    return null
  }
}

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
        const audioCodec = (codec.dolby_type ?? 0) > 0 ? ('eac3' as const) : undefined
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
          const unionAccept = [
            ...new Set([
              ...(existing.codec.accept_qn ?? []).filter(validQn),
              ...(codec.accept_qn ?? []).filter(validQn),
            ]),
          ]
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
    return (
      Number(muxable(b)) - Number(muxable(a))
      || Number(qnB === requested) - Number(qnA === requested)
      || Number(withinB) - Number(withinA)
      || (withinA ? audioDiff || distDiff : distDiff || audioDiff)
      || Number(b.codec.codec_name === preferredVideoCodec) - Number(a.codec.codec_name === preferredVideoCodec)
      || Number(b.hasOfficialUrl) - Number(a.hasOfficialUrl)
      || (FORMAT_RANK[b.format] ?? 0) - (FORMAT_RANK[a.format] ?? 0)
    )
  })
}

function raceAnchorLookup(
  lookup: (uid: string) => Promise<string | null>,
  uid: string,
  budgetMs = ANCHOR_WAIT_MS,
): Promise<string | null> {
  return new Promise(resolve => {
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

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { name?: unknown; code?: unknown }
  return err.name === 'AbortError' || err.code === 'aborted' || err.code === 'cancelled'
}

export class BilibiliStreamResolver {
  private readonly anchorCache = new Map<string, { name: string | null; expiresAt: number }>()
  private readonly now: () => number

  constructor(
    private readonly ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
    now: () => number = Date.now,
  ) {
    this.now = now
  }

  clearCaches(): void {
    this.anchorCache.clear()
  }

  private async fetchAnchorName(uid: string, signal?: AbortSignal): Promise<string | null> {
    if (!/^[1-9]\d{0,19}$/.test(uid) || signal?.aborted) return null
    const now = this.now()
    const hit = this.anchorCache.get(uid)
    if (hit && hit.expiresAt > now) return hit.name
    try {
      const response = await this.ctx.net.request(
        {
          url: `${ANCHOR_API}?uid=${uid}`,
          method: 'GET',
          platform: 'bilibili',
          timeoutMs: ANCHOR_TIMEOUT_MS,
          headers: {
            Accept: 'application/json, text/plain, */*',
            Referer: BILIBILI_REFERER,
            'User-Agent': BILIBILI_USER_AGENT,
          },
        },
        signal,
      )
      if (!response.ok) return null
      const parsed = JSON.parse(response.bodyText) as { code?: unknown; data?: { info?: { uname?: unknown } } }
      if (parsed?.code !== 0) return null
      const name = sanitizeStreamerName(parsed?.data?.info?.uname) ?? null
      if (this.anchorCache.size >= ANCHOR_CACHE_MAX) {
        const oldest = this.anchorCache.keys().next().value
        if (oldest !== undefined) this.anchorCache.delete(oldest)
      }
      this.anchorCache.set(uid, { name, expiresAt: now + ANCHOR_TTL_MS })
      return name
    } catch {
      return null
    }
  }

  async resolve(req: PluginStreamResolveRequest, signal?: AbortSignal): Promise<PluginStreamResolveResult> {
    const room = parseBilibiliRoom(req.input)
    if (!room) {
      return fail(
        'unsupported-url',
        '无法识别哔哩哔哩直播间号',
        '支持形如 live.bilibili.com/房间号 的地址或直接输入房间号',
      )
    }

    const explicitQuality = req.quality && /^[1-9]\d{0,5}$/.test(req.quality) ? req.quality : undefined
    const initialQn = explicitQuality ?? (req.compactStream ? '150' : '10000')
    const excludeFormats = req.excludeFormats?.length ? new Set(req.excludeFormats) : undefined

    const fetchPlayInfo = async (
      qn: string,
    ): Promise<
      | { ok: true; payload: PlayInfoResponse; authenticated: boolean; mediaScopeId?: string }
      | { ok: false; result: PluginStreamResolveResult }
    > => {
      const params = new URLSearchParams({
        room_id: room,
        protocol: '0,1',
        format: '0,1,2',
        codec: '0,1',
        qn,
        platform: 'web',
        ptype: '8',
        ...((qn === '30000' || qn === '401') && !req.disableDolby ? { dolby: '5' } : {}),
      })
      const requestUrl = `${PLAY_INFO_API}?${params.toString()}`
      try {
        const authStatus = this.ctx.auth ? await this.ctx.auth.getStatus('bilibili').catch(() => null) : null
        const useAuth = Boolean(this.ctx.auth && !authStatus?.busy)
        const response = await this.ctx.net.request(
          {
            url: requestUrl,
            method: 'GET',
            platform: 'bilibili',
            networkPurpose: 'media',
            ...(useAuth ? { authPlatform: 'bilibili' } : {}),
            headers: {
              Accept: 'application/json, text/plain, */*',
              Referer: BILIBILI_REFERER,
              Origin: BILIBILI_ORIGIN,
              'User-Agent': BILIBILI_USER_AGENT,
            },
          },
          signal,
        )
        if (!response.ok) {
          const httpReason = response.status >= 400 && response.status <= 599 ? `http-${response.status}` : 'http-failed'
          return {
            ok: false,
            result: fail('upstream-error', '加载哔哩哔哩直播间信息失败', MANUAL_URL_HINT, {
              status: response.status,
              stage: 'http',
              reason: httpReason,
              source: 'page',
            }),
          }
        }
        let nextPayload: PlayInfoResponse
        try {
          nextPayload = JSON.parse(response.bodyText) as PlayInfoResponse
        } catch {
          return {
            ok: false,
            result: fail('upstream-error', '加载哔哩哔哩直播间信息失败', MANUAL_URL_HINT, {
              stage: 'resolve',
              reason: 'invalid-json',
            }),
          }
        }
        return {
          ok: true,
          payload: nextPayload,
          authenticated: Boolean(useAuth && authStatus?.loggedIn),
          ...(response.mediaScopeId ? { mediaScopeId: response.mediaScopeId } : {}),
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw error
        }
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
        const upperCode = errCode?.toUpperCase() ?? ''
        const proxyFailureCodes = new Set([
          'proxy-resolution-failed',
          'proxy-unreachable',
          'proxy-rejected',
          'proxy-failed',
          'socks4-unsupported',
          'proxy-type-unsupported',
          'network-credentials-unavailable',
        ])
        const connectFailureCodes = new Set([
          'dns-failed',
          'connection-refused',
          'connection-timeout',
          'connection-failed',
          'tls-certificate',
          'tls-failed',
          'upstream-request-failed',
        ])
        const resolveFailureCodes = new Set([
          'credentials-cross-origin',
          'cross-origin-credentials',
          'policy-rejected',
          'media-network-boundary',
          'host-not-allowed',
          'bad-port',
          'bad-scheme',
          'invalid-url',
        ])
        const normalizedErrCode = errCode === 'cross-origin-credentials' ? 'credentials-cross-origin' : errCode
        const errnoToReason: Record<string, string> = {
          ECONNREFUSED: 'connection-refused',
          ETIMEDOUT: 'connection-timeout',
          ESOCKETTIMEDOUT: 'connection-timeout',
          ENOTFOUND: 'dns-failed',
          EAI_AGAIN: 'dns-failed',
          ECONNRESET: 'connection-failed',
          EHOSTUNREACH: 'connection-failed',
          ENETUNREACH: 'connection-failed',
          EPIPE: 'connection-failed',
        }
        const isProxy = Boolean(normalizedErrCode && proxyFailureCodes.has(normalizedErrCode))
        const mappedErrnoReason = errnoToReason[upperCode]
        const isConnect = Boolean(mappedErrnoReason || (normalizedErrCode && connectFailureCodes.has(normalizedErrCode)))
        const isResolvePolicy = Boolean(errCode && resolveFailureCodes.has(errCode))
        const stage = errStage ?? (isProxy ? 'proxy' : isConnect ? 'connect' : 'resolve')
        const reason = isProxy || isResolvePolicy
          ? normalizedErrCode
          : (mappedErrnoReason ?? (isConnect ? normalizedErrCode : (normalizedErrCode && /^http-[45]\d{2}$/.test(normalizedErrCode) ? normalizedErrCode : undefined)))
        const detail = error instanceof Error
          ? { ...(errCode ? { code: errCode } : {}), message: error.message }
          : (errCode ? { code: errCode } : undefined)
        return {
          ok: false,
          result: fail('upstream-error', '加载哔哩哔哩直播间信息失败', MANUAL_URL_HINT, {
            stage,
            ...(reason ? { reason } : {}),
            ...(errStatus !== undefined ? { status: errStatus } : {}),
            source: 'page',
            ...(detail ? { detail } : {}),
          }),
        }
      }
    }

    const initialFetch = await fetchPlayInfo(initialQn)
    if (!initialFetch.ok) return initialFetch.result
    let payload = initialFetch.payload
    let isAuthenticated = initialFetch.authenticated
    let mediaScopeId = initialFetch.mediaScopeId

    const payloadCode = payload.code ?? -1
    if (payloadCode !== 0) {
      if (payloadCode === -101) {
        return fail('login-required', '哔哩哔哩登录已失效或此直播需要登录', '请登录哔哩哔哩后重试', {
          detail: { code: payloadCode, message: payload.message },
        })
      }
      const code = ROOM_NOT_FOUND_CODES.has(payloadCode) ? 'room-not-found' : 'upstream-error'
      return fail(
        code,
        payload.message?.trim() || `哔哩哔哩未返回直播间 ${room} 的播放信息`,
        MANUAL_URL_HINT,
        { detail: { code: payloadCode, message: payload.message } },
      )
    }
    if (payload.data?.live_status !== 1) {
      return fail('not-live', `直播间 ${room} 当前未开播`, MANUAL_URL_HINT)
    }

    let requested = Number(initialQn)
    const lineAttempt =
      typeof req.lineAttempt === 'number' && Number.isSafeInteger(req.lineAttempt) && req.lineAttempt > 0
        ? req.lineAttempt
        : 0

    const filterExcluded = (list: RenditionCandidate[]) => {
      const hasFilter = Boolean(
        excludeFormats?.size || req.requiredVideoCodec || req.requiredAudioCodec || req.maxQuality !== undefined,
      )
      if (!hasFilter) return list
      return list.filter(candidate => {
        if (excludeFormats?.has(candidate.format)) return false
        if (req.requiredVideoCodec && candidate.codec.codec_name !== req.requiredVideoCodec) return false
        if (req.requiredAudioCodec === 'eac3' && candidate.audioCodec !== 'eac3') return false
        if (req.requiredAudioCodec === 'aac' && candidate.audioCodec === 'eac3') return false
        if (req.maxQuality !== undefined) {
          const qn = validQn(candidate.codec.current_qn) ? candidate.codec.current_qn : undefined
          if (qn !== undefined && qn > req.maxQuality) return false
        }
        return true
      })
    }

    let allRenditions = selectRenditions(payload, requested, lineAttempt, req.disableDolby, req.preferredVideoCodec)
    let renditions = filterExcluded(allRenditions)
    let selected = renditions[0]

    // Bounded fallback when compact qn=150 yields no rendition: retry default qn=10000.
    if (!selected && explicitQuality === undefined && req.compactStream && initialQn !== '10000') {
      const fallbackFetch = await fetchPlayInfo('10000')
      if (fallbackFetch.ok && (fallbackFetch.payload.code ?? -1) === 0 && fallbackFetch.payload.data?.live_status === 1) {
        payload = fallbackFetch.payload
        isAuthenticated = fallbackFetch.authenticated
        mediaScopeId = fallbackFetch.mediaScopeId ?? mediaScopeId
        requested = 10000
        allRenditions = selectRenditions(payload, requested, lineAttempt, req.disableDolby, req.preferredVideoCodec)
        renditions = filterExcluded(allRenditions)
        selected = renditions[0]
      }
    }

    if (!selected) {
      return fail('needs-manual-url', `直播间 ${room} 未返回可用的播放地址`, MANUAL_URL_HINT)
    }

    // Opportunistic upgrade on auto-load when preferHighestQuality is enabled.
    const initialAuthenticated = isAuthenticated
    if (explicitQuality === undefined && req.preferHighestQuality === true && !req.compactStream) {
      const initialCurrent = validQn(selected.codec.current_qn) ? selected.codec.current_qn : undefined
      const initialDelivered = renditions.flatMap(({ codec }) => (validQn(codec.current_qn) ? [codec.current_qn] : []))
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
        const higherCandidates = [
          ...new Set(renditions.flatMap(({ codec }) => codec.accept_qn?.filter(validQn) ?? [])),
        ]
          .filter(
            qn =>
              qn > Math.max(requested, initialCurrent ?? 0)
              && qn !== 30000
              && qn !== 401
              && (!eac3Accepted.has(qn) || aacAccepted.has(qn)),
          )
          .sort((a, b) => b - a)

        for (const upgradeTarget of higherCandidates.slice(0, 2)) {
          let upgradeFetch: Awaited<ReturnType<typeof fetchPlayInfo>> | undefined
          try {
            upgradeFetch = await fetchPlayInfo(String(upgradeTarget))
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw error
            continue
          }
          if (upgradeFetch.ok && (upgradeFetch.payload.code ?? -1) === 0 && upgradeFetch.payload.data?.live_status === 1) {
            const upgradeAll = selectRenditions(
              upgradeFetch.payload,
              upgradeTarget,
              lineAttempt,
              true,
              req.preferredVideoCodec,
            )
            const upgradeFiltered = filterExcluded(upgradeAll).filter(
              candidate => !(candidate.format === 'flv' && candidate.audioCodec === 'eac3') && candidate.audioCodec !== 'eac3',
            )
            const upgradePicked = upgradeFiltered[0]
            const upgradeCurrent =
              upgradePicked && validQn(upgradePicked.codec.current_qn) ? upgradePicked.codec.current_qn : undefined
            if (upgradePicked && upgradeCurrent !== undefined && upgradeCurrent > (initialCurrent ?? 0)) {
              payload = upgradeFetch.payload
              isAuthenticated = upgradeFetch.authenticated
              mediaScopeId = upgradeFetch.mediaScopeId ?? mediaScopeId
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
    const available = [
      ...new Set([
        ...allRenditions.flatMap(({ codec }) => codec.accept_qn?.filter(validQn) ?? []),
        ...allRenditions.flatMap(({ codec }) => (validQn(codec.current_qn) ? [codec.current_qn] : [])),
        ...(current === undefined ? [] : [current]),
      ]),
    ].sort((a, b) => b - a)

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
      : deliveredAvcQns.size
        ? Math.max(...deliveredAvcQns)
        : undefined

    const authenticated = isAuthenticated
    const hasHigherNonDeliveredQn =
      current !== undefined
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

    const qualities: PluginStreamQualityOption[] | undefined = available.length
      ? available.map(qn => {
          const isHevc =
            !avcQns.has(qn)
            || (qn === current && selectedHevc)
            || (deliveredHevcQns.has(qn)
              && !deliveredAvcQns.has(qn)
              && (maxDeliveredAvc === undefined || qn > maxDeliveredAvc))
          const isHdr = isHevc && (hevcHdrQns.has(qn) || (qn === current && (selected.codec.hdr_type ?? 0) > 0))
          const isEac3 =
            !deliveredAacQns.has(qn)
            && (deliveredEac3Qns.has(qn) || (acceptEac3Qns.has(qn) && !acceptAacQns.has(qn)))
          const requiresLogin =
            !authenticated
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
        })
      : undefined

    const confirmedRoom = bilibiliRoomNumber(payload.data?.room_id)
    const shortRoom = bilibiliRoomNumber(payload.data?.short_id)
    const displayRoom = shortRoom ?? (confirmedRoom && room !== confirmedRoom ? room : undefined)
    const anchorUid = bilibiliId(payload.data?.uid)
    const streamerName = sanitizeStreamerName(
      anchorUid ? await raceAnchorLookup(uid => this.fetchAnchorName(uid, signal), anchorUid) : null,
    )
    const streamLabel = formatPlatformDisplayName('哔哩哔哩', streamerName, displayRoom ?? room) ?? `哔哩哔哩 ${room}`

    return {
      ok: true,
      stream: {
        platform: 'bilibili',
        url: selected.url,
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
        ...(qualities ? { qualities } : {}),
        ...(current !== undefined ? { quality: String(current) } : {}),
        ...(selectedHevc ? { videoCodec: 'hevc' as const } : {}),
        ...(selected.audioCodec ? { audioCodec: selected.audioCodec } : {}),
        notes,
        ...(mediaScopeId ? { mediaScopeId, mediaIsChild: true } : {}),
      },
    }
  }
}
