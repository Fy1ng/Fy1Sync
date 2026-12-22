/**
 * Douyu PC live stream resolver for `fy1.platform-douyu`.
 *
 * Uses Douyu's seed + iterated MD5 H5 play flow (`getEncryption` + `getH5PlayV1`).
 * No remote JavaScript is ever evaluated.
 * All HTTP calls during stream resolution use `networkPurpose: 'media'` so custom/per-platform
 * media proxies and Main-owned `MediaAccessScope` handles work end-to-end.
 */

import { createHash } from 'node:crypto'
import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginResolvedStream,
  PluginStreamQualityOption,
  PluginStreamResolveFailure,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  DOUYU_ANONYMOUS_DID,
  DOUYU_ENCRYPTION_API,
  DOUYU_PLATFORM_ID,
  DOUYU_PLATFORM_LABEL,
  DOUYU_PLAY_API,
  DOUYU_REFERER,
  DOUYU_USER_AGENT,
  formatPlatformDisplayName,
  isDouyuLowerFixedRate,
  isDouyuQualitySteppedDown,
  localMediaHost,
  MANUAL_URL_HINT,
  sanitizeDiagnosticDetail,
  validDouyuRoom,
} from './constants'
import {
  parseDouyuTarget,
  type DouyuRoomIdentity,
  type DouyuRoomResolver,
} from './roomResolver'

export interface DouyuEncryption {
  readonly rand_str: string
  readonly key: string
  readonly enc_time: number
  readonly is_special: number
  readonly enc_data: string
}

export interface DouyuStreamResolverDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly roomResolver: DouyuRoomResolver
  readonly getCookieHeader?: (url: string) => Promise<string | null>
  readonly now?: () => number
}

const CDN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function md5(input: string): string {
  return createHash('md5').update(input).digest('hex')
}

function parseEncryptionData(value: unknown): DouyuEncryption | null {
  const data = asRecord(value)
  if (typeof data.rand_str !== 'string' || data.rand_str.length > 4096
    || typeof data.key !== 'string' || data.key.length > 4096) return null
  if (!Number.isInteger(data.enc_time) || Number(data.enc_time) < 0 || Number(data.enc_time) > 10_000) return null
  if (typeof data.enc_data !== 'string' || !data.enc_data || data.enc_data.length > 65_536) return null
  if (data.is_special !== 0 && data.is_special !== 1) return null
  return {
    rand_str: data.rand_str,
    key: data.key,
    enc_time: Number(data.enc_time),
    is_special: Number(data.is_special),
    enc_data: data.enc_data,
  }
}

export function buildDouyuAuth(room: string, timestamp: number, encryption: DouyuEncryption): string {
  let seed = encryption.rand_str
  for (let index = 0; index < encryption.enc_time; index += 1) {
    seed = md5(seed + encryption.key)
  }
  return md5(seed + encryption.key + (encryption.is_special === 1 ? '' : `${room}${timestamp}`))
}

/** True when a Douyu CDN identifier denotes a shared/PCDN node (`scdn*`). */
export function isDouyuSharedCdn(cdn: string): boolean {
  return /^scdn/i.test(cdn.trim())
}

/** Bounded CDN identifier list from Douyu's `cdnsWithName`, active regular CDN first and `scdn*` last. */
export function parseDouyuCdns(value: unknown, currentCdn?: string): string[] {
  const seen = new Set<string>()
  const primary: string[] = []
  const regular: string[] = []
  const shared: string[] = []
  const addCdn = (candidate: unknown, bucket: string[]) => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (!CDN_ID_RE.test(trimmed) || seen.has(trimmed)) return
    seen.add(trimmed)
    bucket.push(trimmed)
  }
  if (currentCdn) addCdn(currentCdn, isDouyuSharedCdn(currentCdn) ? shared : primary)
  if (Array.isArray(value)) {
    for (const raw of value.slice(0, 100)) {
      const item = asRecord(raw)
      const candidate = typeof item.cdn === 'string' ? item.cdn.trim() : ''
      if (!candidate) continue
      addCdn(candidate, isDouyuSharedCdn(candidate) ? shared : regular)
    }
  }
  return [...primary, ...regular, ...shared]
}

function safeQualityLabel(raw: unknown, fallback: string, maxLen = 80): string {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return fallback
  const cleaned = raw.trim()
  if (!cleaned || cleaned.length > maxLen || /[?:&=/\\]/.test(cleaned)) return fallback
  return cleaned
}

/** Labels describe the API's advertised rates, not measured resolution or frame rate. */
export function parseDouyuQualities(value: unknown): PluginStreamQualityOption[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<number>()
  return value.slice(0, 100).flatMap((raw): PluginStreamQualityOption[] => {
    const item = asRecord(raw)
    const rate = item.rate
    if (typeof rate !== 'number' || !Number.isInteger(rate) || rate < 0 || rate > 9999 || seen.has(rate)) return []
    seen.add(rate)
    const fallback = rate === 0 ? '原画' : '未知画质'
    return [{ id: String(rate), label: safeQualityLabel(item.name, fallback) }]
  })
}

function fail(
  code: PluginStreamResolveFailure['code'],
  message: string,
  hint?: string,
  detail?: unknown,
  extra?: Partial<Pick<PluginStreamResolveFailure, 'status' | 'stage' | 'source' | 'reason'>>,
): PluginStreamResolveResult {
  return {
    ok: false,
    failure: {
      code,
      message,
      ...(hint ? { hint } : {}),
      ...(detail === undefined ? {} : { detail: sanitizeDiagnosticDetail(detail) }),
      ...(extra ?? {}),
    },
  }
}

function classifyPlayFailure(payload: Record<string, unknown>, roomHint: string): PluginStreamResolveResult {
  const code = payload.error
  const message = typeof payload.msg === 'string' ? payload.msg : ''
  const detail = { code, message }
  if (code === 101 || /房间不存在|不存在的房间|room.*not.*found/i.test(message)) {
    return fail('room-not-found', '斗鱼房间不存在', roomHint, detail)
  }
  if (code === 102 || code === -3 || /未开播|未直播|已下播|直播已结束|not.live|offline/i.test(message)) {
    return fail('not-live', '斗鱼房间当前未开播', roomHint, detail)
  }
  if (code === 403 || code === -5 || /登录|权限|付费|限制|封禁|密码|验证|login|forbidden|restricted/i.test(message)) {
    return fail('restricted', '斗鱼房间或所选画质需要登录，或受到访问限制', roomHint, detail)
  }
  return fail('upstream-error', '斗鱼未返回有效的播放信息', roomHint, detail)
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!error || typeof error !== 'object') return false
  const e = error as { name?: unknown; code?: unknown }
  return e.name === 'AbortError' || e.code === 'aborted' || e.code === 'cancelled'
}

export async function resolveDouyuStream(
  req: PluginStreamResolveRequest,
  deps: DouyuStreamResolverDeps,
  signal?: AbortSignal,
): Promise<PluginStreamResolveResult> {
  const parsedInput = parseDouyuTarget(req.input)
  const confirmed = req.confirmedRoom ? validDouyuRoom(req.confirmedRoom) : null
  if (!parsedInput && !confirmed) {
    return fail(
      'unsupported-url',
      '无法从输入中识别斗鱼房间号',
      '支持 douyu.com/房间号、douyu:房间号 或数字房间号。个性域名请确保地址有效。',
    )
  }

  let roomHint = MANUAL_URL_HINT
  const isAuto = !req.quality || req.quality === 'auto'
  const requestedRate = isAuto ? '0' : req.quality!
  if (!/^\d{1,4}$/.test(requestedRate)) {
    return fail('unsupported-url', '所选画质无效', roomHint)
  }

  let cookie = ''
  try {
    const raw = await deps.getCookieHeader?.(DOUYU_REFERER)
    cookie = typeof raw === 'string' ? raw : ''
  } catch {
    cookie = ''
  }
  if (/[\r\n\x00]/.test(cookie)) {
    return fail('restricted', '斗鱼登录信息无效，请重新登录', roomHint)
  }

  let identity: DouyuRoomIdentity
  if (confirmed) {
    const cached = deps.roomResolver.getCachedIdentity(confirmed)
    const inputRoom = parsedInput?.target ?? cached?.displayRoom ?? confirmed
    identity = {
      room: confirmed,
      inputRoom,
      ...(cached?.displayRoom ? { displayRoom: cached.displayRoom } : {}),
      ...(cached?.streamerName ? { streamerName: cached.streamerName } : {}),
    }
  } else {
    const resolved = await deps.roomResolver.resolve(req.input, signal, 'media')
    if (!resolved.ok) return resolved
    identity = resolved.identity
  }

  const room = identity.room
  roomHint = `${MANUAL_URL_HINT}。也可在解说片源中连接斗鱼弹幕。`
  const did = cookie.match(/(?:^|;\s*)dy_did=([a-f0-9]{32})(?:;|$)/i)?.[1] ?? DOUYU_ANONYMOUS_DID
  const baseHeaders: Record<string, string> = {
    'User-Agent': DOUYU_USER_AGENT,
    Referer: DOUYU_REFERER,
    Accept: 'application/json, text/plain, */*',
    ...(cookie ? { Cookie: cookie } : {}),
  }

  let encryption: DouyuEncryption
  let mediaScopeId: string | undefined
  try {
    const seedRes = await deps.net.request(
      {
        url: `${DOUYU_ENCRYPTION_API}?did=${did}`,
        method: 'GET',
        platform: DOUYU_PLATFORM_ID,
        networkPurpose: 'media',
        headers: baseHeaders,
      },
      signal,
    )
    if (seedRes.mediaScopeId) mediaScopeId = seedRes.mediaScopeId
    if (!seedRes.ok) {
      return fail('upstream-error', '暂时无法获取斗鱼直播，请重试', roomHint, { status: seedRes.status }, {
        status: seedRes.status,
        stage: 'http',
        source: 'page',
      })
    }
    const seed = asRecord(JSON.parse(seedRes.bodyText))
    const parsed = parseEncryptionData(seed.data)
    if (seed.error !== 0 || !parsed) {
      return fail('upstream-error', '暂时无法获取斗鱼直播，请重试', roomHint, { code: seed.error, message: seed.msg })
    }
    encryption = parsed
  } catch (error) {
    if (isAbortError(error, signal)) {
      return fail('upstream-error', '取流操作已取消', undefined, undefined, { stage: 'resolve', reason: 'cancelled' })
    }
    return fail('upstream-error', '暂时无法获取斗鱼直播，请重试', roomHint, error)
  }

  type PlayAttempt =
    | { ok: true; data: Record<string, unknown>; url: URL; cdn?: string; mediaScopeId?: string }
    | { ok: false; result: PluginStreamResolveResult; recoverableHttp?: boolean; aborted?: boolean }

  const requestPlay = async (requestedCdn: string, rate: string): Promise<PlayAttempt> => {
    // Generate `tt` immediately before each play request; `auth` MUST use that exact `tt`.
    const timestamp = Math.round((deps.now ?? Date.now)() / 1000)
    const body = new URLSearchParams({
      enc_data: encryption.enc_data,
      tt: String(timestamp),
      did,
      auth: buildDouyuAuth(room, timestamp, encryption),
      cdn: requestedCdn,
      rate,
      hevc: '0',
      fa: '0',
      ive: '0',
    })

    let res: PluginNetResponse
    try {
      res = await deps.net.request(
        {
          url: `${DOUYU_PLAY_API}/${room}`,
          method: 'POST',
          platform: DOUYU_PLATFORM_ID,
          networkPurpose: 'media',
          ...(mediaScopeId ? { mediaScopeId } : {}),
          headers: {
            ...baseHeaders,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: body.toString(),
        },
        signal,
      )
    } catch (error) {
      if (isAbortError(error, signal)) {
        return {
          ok: false,
          aborted: true,
          result: fail('upstream-error', '取流操作已取消', undefined, undefined, { stage: 'resolve', reason: 'cancelled' }),
        }
      }
      return { ok: false, result: fail('upstream-error', '请求斗鱼播放地址失败', roomHint, error) }
    }

    if (res.mediaScopeId) mediaScopeId = res.mediaScopeId
    if (!res.ok) {
      return {
        ok: false,
        recoverableHttp: true,
        result: fail('upstream-error', `请求斗鱼播放地址失败 (HTTP ${res.status})`, roomHint, { status: res.status }, {
          status: res.status,
          stage: 'http',
          source: 'page',
        }),
      }
    }

    let payload: Record<string, unknown>
    try {
      payload = asRecord(JSON.parse(res.bodyText))
    } catch (error) {
      return { ok: false, result: fail('upstream-error', '斗鱼返回的播放数据格式无效', roomHint, error) }
    }

    if (payload.error !== 0) {
      return { ok: false, result: classifyPlayFailure(payload, roomHint) }
    }

    const data = asRecord(payload.data)
    if (data.room_status === '2' || data.room_status === 2 || data.live_status === 0 || data.live_status === '0') {
      return { ok: false, result: fail('not-live', '斗鱼房间当前未开播', roomHint) }
    }

    const base = typeof data.rtmp_url === 'string' ? data.rtmp_url.trim() : ''
    const live = typeof data.rtmp_live === 'string' ? data.rtmp_live.trim() : ''
    let url: URL
    try {
      if (!base || !live) throw new Error('missing URL')
      url = new URL(`${base.replace(/\/$/, '')}/${live.replace(/^\//, '')}`)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || localMediaHost(url.hostname)) {
        throw new Error('invalid URL')
      }
    } catch {
      return { ok: false, result: fail('needs-manual-url', '斗鱼未返回可用的 HTTP 直播地址', roomHint) }
    }

    const rtmpCdn = typeof data.rtmp_cdn === 'string' ? data.rtmp_cdn.trim() : ''
    const fallbackCdn = typeof data.cdn === 'string' ? data.cdn.trim() : ''
    const cdn = CDN_ID_RE.test(rtmpCdn) ? rtmpCdn : CDN_ID_RE.test(fallbackCdn) ? fallbackCdn : undefined
    return { ok: true, data, url, ...(cdn ? { cdn } : {}), ...(res.mediaScopeId ? { mediaScopeId: res.mediaScopeId } : {}) }
  }

  const readReturnedRate = (data: Record<string, unknown>, fallbackRate: string): string =>
    typeof data.rate === 'number' && Number.isInteger(data.rate) ? String(data.rate) : fallbackRate

  const readDiamondRates = (value: unknown): Set<string> => new Set(
    Array.isArray(value)
      ? value.slice(0, 100).flatMap((raw) => {
          const item = asRecord(raw)
          return item.diamondFan === 1 && typeof item.rate === 'number' && Number.isInteger(item.rate)
            ? [String(item.rate)]
            : []
        })
      : [],
  )

  const first = await requestPlay('', requestedRate)
  if (!first.ok) return first.result

  const hasCookie = cookie.trim().length > 0
  let active = first
  let effectiveRequestedRate = requestedRate
  let activeReturnedRate = readReturnedRate(first.data, requestedRate)

  if (isAuto && req.compactStream) {
    const firstQualities = parseDouyuQualities(first.data.multirates)
    const firstDiamondRates = readDiamondRates(first.data.multirates)
    const compactCandidate = ['3', '2', '4']
      .map(rateId => firstQualities.find(option => option.id === rateId))
      .find(option => option && option.id !== activeReturnedRate && (hasCookie || !firstDiamondRates.has(option.id)))
    if (compactCandidate) {
      const compactPlay = await requestPlay('', compactCandidate.id)
      if (!compactPlay.ok && compactPlay.aborted) return compactPlay.result
      if (compactPlay.ok) {
        active = compactPlay
        effectiveRequestedRate = readReturnedRate(compactPlay.data, compactCandidate.id)
        activeReturnedRate = effectiveRequestedRate
      }
    }
  } else if (isAuto && req.preferHighestQuality === true) {
    const firstQualities = parseDouyuQualities(first.data.multirates)
    const firstDiamondRates = readDiamondRates(first.data.multirates)
    const firstAnonCap = firstQualities.findIndex(option => option.id === '4')
    const firstReturnedIdx = firstQualities.findIndex(option => option.id === activeReturnedRate)
    const upperBound = firstReturnedIdx >= 0 ? firstReturnedIdx : firstQualities.length
    const upgradeCandidate = firstQualities.slice(0, upperBound).find((option, index) => {
      if (option.id === activeReturnedRate) return false
      if (activeReturnedRate === '0' && isDouyuLowerFixedRate(option.id)) return false
      if (!hasCookie && ((firstAnonCap > 0 && index < firstAnonCap) || firstDiamondRates.has(option.id))) return false
      return true
    })
    if (upgradeCandidate) {
      const upgraded = await requestPlay('', upgradeCandidate.id)
      if (!upgraded.ok && upgraded.aborted) return upgraded.result
      if (upgraded.ok) {
        const upgradedRate = readReturnedRate(upgraded.data, upgradeCandidate.id)
        const upgradedQualities = parseDouyuQualities(upgraded.data.multirates)
        const rankList = upgradedQualities.length ? upgradedQualities : firstQualities
        const upgradedIdx = rankList.findIndex(option => option.id === upgradedRate)
        const baselineIdx = rankList.findIndex(option => option.id === activeReturnedRate)
        const strictlyHigher = upgradedRate !== activeReturnedRate
          && upgradedIdx >= 0
          && (baselineIdx < 0 || upgradedIdx < baselineIdx)
        if (strictlyHigher) {
          active = upgraded
          effectiveRequestedRate = upgradedRate
          activeReturnedRate = upgradedRate
        }
      }
    }
  }

  const selectEffectiveCdns = (rawCdns: unknown, currentCdn?: string): {
    readonly all: string[]
    readonly regular: string[]
    readonly effective: string[]
  } => {
    const all = parseDouyuCdns(rawCdns, currentCdn)
    const regular = all.filter(candidate => !isDouyuSharedCdn(candidate))
    return { all, regular, effective: regular.length > 0 ? regular : all }
  }

  const initialCdns = selectEffectiveCdns(active.data.cdnsWithName, active.cdn)
  let lineCount = Math.max(1, initialCdns.effective.length)
  const targetAttempt = typeof req.lineAttempt === 'number' && Number.isSafeInteger(req.lineAttempt) && req.lineAttempt > 0
    ? req.lineAttempt
    : 0
  const shouldAvoidSharedDefault = targetAttempt === 0
    && Boolean(active.cdn && isDouyuSharedCdn(active.cdn))
    && initialCdns.regular.length > 0
  if (shouldAvoidSharedDefault || (targetAttempt > 0 && initialCdns.effective.length > 1)) {
    const pool = initialCdns.effective
    const candidateCdns: string[] = shouldAvoidSharedDefault
      ? initialCdns.regular.filter(candidate => candidate !== active.cdn).slice(0, 2)
      : (() => {
          const primary = pool[targetAttempt % pool.length]!
          if (primary === active.cdn) return []
          const list: string[] = [primary]
          if (pool.length > 2) {
            const fallback = pool[(targetAttempt + 1) % pool.length]!
            if (fallback !== active.cdn && fallback !== primary) list.push(fallback)
          }
          return list
        })()
    for (const targetCdn of candidateCdns) {
      const rotated = await requestPlay(targetCdn, effectiveRequestedRate)
      if (!rotated.ok) {
        if (rotated.aborted) return rotated.result
        if (rotated.recoverableHttp) continue
        // API rejections stop immediately and preserve the already-confirmed stream.
        break
      }
      const rotatedRate = readReturnedRate(rotated.data, effectiveRequestedRate)
      const activeQualities = parseDouyuQualities(active.data.multirates)
      const rotatedQualities = parseDouyuQualities(rotated.data.multirates)
      const compareIn = (list: readonly PluginStreamQualityOption[]): boolean => {
        const rotatedIdx = list.findIndex(option => option.id === rotatedRate)
        const currentIdx = list.findIndex(option => option.id === activeReturnedRate)
        return rotatedIdx >= 0 && currentIdx >= 0 && rotatedIdx <= currentIdx
      }
      const preservesTier = rotatedRate === activeReturnedRate
        || compareIn(rotatedQualities)
        || compareIn(activeQualities)
      if (preservesTier) {
        active = rotated
        activeReturnedRate = rotatedRate
        lineCount = Math.max(lineCount, selectEffectiveCdns(rotated.data.cdnsWithName, rotated.cdn).effective.length)
        break
      }
      // Tier downgrade stops immediately and preserves the confirmed stream.
      break
    }
  }

  const { data, url, cdn } = active
  const parsedQualities = parseDouyuQualities(data.multirates)
  const returnedRate = activeReturnedRate
  const diamondRates = readDiamondRates(data.multirates)
  const anonymousCapIndex = parsedQualities.findIndex(option => option.id === '4')
  const qualities = hasCookie
    ? parsedQualities
    : parsedQualities.map((option, index) => (
        option.id !== returnedRate && ((anonymousCapIndex > 0 && index < anonymousCapIndex) || diamondRates.has(option.id))
          ? { ...option, requiresLogin: true }
          : option
      ))

  const notes: string[] = []
  if (returnedRate !== effectiveRequestedRate) {
    const returnedLabel = qualities.find(option => option.id === returnedRate)?.label ?? '未知画质'
    const steppedDown = isDouyuQualitySteppedDown(qualities, returnedRate, effectiveRequestedRate)
    if (hasCookie && steppedDown) {
      const requestedLabel = qualities.find(option => option.id === effectiveRequestedRate)?.label
        ?? (effectiveRequestedRate === '0' ? '原画' : '所选画质')
      notes.push(`请求${requestedLabel}，当前返回${returnedLabel}（请检查斗鱼登录状态是否已失效或该房间画质限制）`)
    } else {
      notes.push(`所选画质不可用，已切换为${returnedLabel}`)
    }
  }

  const displayRoom = identity.displayRoom ?? (identity.inputRoom !== room ? (validDouyuRoom(identity.inputRoom) ?? undefined) : undefined)
  const streamerName = identity.streamerName
  const label = formatPlatformDisplayName(DOUYU_PLATFORM_LABEL, streamerName, displayRoom ?? room) ?? `${DOUYU_PLATFORM_LABEL} ${room}`
  const resolvedScopeId = active.mediaScopeId ?? mediaScopeId

  const stream: PluginResolvedStream = {
    platform: DOUYU_PLATFORM_ID,
    url: url.toString(),
    kind: /\.m3u8?$/i.test(url.pathname) ? 'hls' : 'progressive',
    cdnLineCount: lineCount,
    label,
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
    channel: room,
    sourceRoom: room,
    danmakuRoom: room,
    requiresProxy: true,
    headers: { Referer: DOUYU_REFERER, 'User-Agent': DOUYU_USER_AGENT },
    qualities,
    quality: returnedRate,
    notes,
    ...(cdn ? { douyuWatchCdn: cdn } : {}),
    ...(resolvedScopeId ? { mediaScopeId: resolvedScopeId } : {}),
    mediaIsChild: true,
  }

  return { ok: true, stream }
}
