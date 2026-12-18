import { StreamFailureError } from '../networkFailure'
/** Douyu's PC player seed + iterated MD5 flow. No remote JavaScript is executed. */

import { createHash } from 'node:crypto'
import { localMediaHost, mediaChild, mediaEntry } from '../mediaAccess'
import { formatPlatformDisplayName } from '../../src/core/streamerName'
import { isDouyuLowerFixedRate, isDouyuQualitySteppedDown } from '../../src/media/quality'
import { failure, MANUAL_URL_HINT, type QualityOption, type ResolveResult, type ResolverDeps } from './types'

const REFERER = 'https://www.douyu.com/'
const ENCRYPTION_API = 'https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption'
const PLAY_API = 'https://www.douyu.com/lapi/live/getH5PlayV1'
const ANONYMOUS_DID = '10000000000000000000000000001501'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'

export { parseDouyuRoom } from './douyuRoom'
import { parseDouyuRoom } from './douyuRoom'

export type DouyuEncryption = {
  rand_str: string
  key: string
  enc_time: number
  is_special: number
  enc_data: string
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function encryptionData(value: unknown): DouyuEncryption | null {
  const data = record(value)
  if (typeof data.rand_str !== 'string' || data.rand_str.length > 4096 || typeof data.key !== 'string' || data.key.length > 4096) return null
  if (!Number.isInteger(data.enc_time) || Number(data.enc_time) < 0 || Number(data.enc_time) > 10_000) return null
  if (typeof data.enc_data !== 'string' || !data.enc_data || data.enc_data.length > 65_536) return null
  if (data.is_special !== 0 && data.is_special !== 1) return null
  return data as DouyuEncryption
}

const md5 = (input: string): string => createHash('md5').update(input).digest('hex')

export function buildDouyuAuth(room: string, timestamp: number, encryption: DouyuEncryption): string {
  let seed = encryption.rand_str
  for (let index = 0; index < encryption.enc_time; index += 1) seed = md5(seed + encryption.key)
  return md5(seed + encryption.key + (encryption.is_special === 1 ? '' : `${room}${timestamp}`))
}

const CDN_ID = /^[A-Za-z0-9_-]{1,64}$/

/** True when a Douyu CDN identifier denotes a shared/PCDN node (`scdn*`). */
export function isDouyuSharedCdn(cdn: string): boolean {
  return /^scdn/i.test(cdn.trim())
}

/** Bounded CDN identifier list from Douyu's `cdnsWithName`, placing the active regular CDN first and `scdn*` shared/PCDN lines last. */
export function parseDouyuCdns(value: unknown, currentCdn?: string): string[] {
  const seen = new Set<string>()
  const primary: string[] = []
  const regular: string[] = []
  const shared: string[] = []
  const addCdn = (candidate: unknown, bucket: string[]) => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (!CDN_ID.test(trimmed) || seen.has(trimmed)) return
    seen.add(trimmed)
    bucket.push(trimmed)
  }
  if (currentCdn) addCdn(currentCdn, isDouyuSharedCdn(currentCdn) ? shared : primary)
  if (Array.isArray(value)) {
    for (const raw of value.slice(0, 100)) {
      const item = record(raw)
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
  if (!cleaned || cleaned.length > maxLen || /[?:&=\/\\]/.test(cleaned)) return fallback
  return cleaned
}

/** Labels describe the API's advertised rates, not measured resolution or frame rate. */
export function parseDouyuQualities(value: unknown): QualityOption[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<number>()
  return value.slice(0, 100).flatMap((raw): QualityOption[] => {
    const item = record(raw)
    const rate = item.rate
    if (typeof rate !== 'number' || !Number.isInteger(rate) || rate < 0 || rate > 9999 || seen.has(rate)) return []
    seen.add(rate)
    const fallback = rate === 0 ? '原画' : '未知画质'
    return [{ id: String(rate), label: safeQualityLabel(item.name, fallback) }]
  })
}

function playFailure(payload: Record<string, unknown>, roomHint: string): ResolveResult {
  const code = payload.error
  const message = typeof payload.msg === 'string' ? payload.msg : ''
  const detail = { code, message }
  if (code === 101 || /房间不存在|不存在的房间|room.*not.*found/i.test(message)) {
    return failure('room-not-found', '斗鱼房间不存在', roomHint, detail)
  }
  if (code === 102 || code === -3 || /未开播|未直播|已下播|直播已结束|not.live|offline/i.test(message)) {
    return failure('not-live', '斗鱼房间当前未开播', roomHint, detail)
  }
  if (code === 403 || code === -5 || /登录|权限|付费|限制|封禁|密码|验证|login|forbidden|restricted/i.test(message)) {
    return failure('restricted', '斗鱼房间或所选画质需要登录，或受到访问限制', roomHint, detail)
  }
  return failure('upstream-error', '斗鱼未返回有效的播放信息', roomHint, detail)
}

export async function resolveDouyu(input: string, deps: ResolverDeps): Promise<ResolveResult> {
  const inputRoom = parseDouyuRoom(input)
  if (!inputRoom) return failure('unsupported-url', '无法从输入中识别斗鱼房间号', '支持 douyu.com/房间号 或数字房间号。个性域名请先在浏览器中复制数字房间号。')
  let roomHint = MANUAL_URL_HINT
  const isAuto = !deps.quality || deps.quality === 'auto'
  const requestedRate = isAuto ? '0' : deps.quality!
  if (!/^\d{1,4}$/.test(requestedRate)) return failure('unsupported-url', '所选画质无效', roomHint)
  const cookie = deps.douyuCookie ?? ''
  if (/[\r\n\x00]/.test(cookie)) return failure('restricted', '斗鱼登录信息无效，请重新登录', roomHint)
  if (!deps.douyuRoomIdentity && !deps.resolveDouyuRoom) return failure('upstream-error', '暂时无法确认斗鱼直播间，请重新载入', roomHint)
  const identity = deps.douyuRoomIdentity ? { ok: true as const, identity: deps.douyuRoomIdentity }
    : await deps.resolveDouyuRoom!(input)
  if (!identity.ok) return identity
  const room = identity.identity.room
  roomHint = `${MANUAL_URL_HINT}。也可在解说片源中连接斗鱼弹幕。`
  const did = cookie.match(/(?:^|;\s*)dy_did=([a-f0-9]{32})(?:;|$)/i)?.[1] ?? ANONYMOUS_DID
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Referer: REFERER, ...(cookie ? { Cookie: cookie } : {}) }
  let encryption: DouyuEncryption
  try {
    const seed = record(await deps.fetchJson(`${ENCRYPTION_API}?did=${did}`, { headers }))
    const parsed = encryptionData(seed.data)
    if (seed.error !== 0 || !parsed) return failure('upstream-error', '暂时无法获取斗鱼直播，请重试', roomHint, { code: seed.error, message: seed.msg })
    encryption = parsed
  } catch (error) {
    if (error instanceof StreamFailureError) throw error
    return failure('upstream-error', '暂时无法获取斗鱼直播，请重试', roomHint, error)
  }
  type PlayAttempt =
    | { ok: true; data: Record<string, unknown>; url: URL; cdn?: string }
    | { ok: false; result: ResolveResult }

  const requestPlay = async (requestedCdn: string, rate: string): Promise<PlayAttempt> => {
    // Generate tt immediately before each play request. The auth must use that same tt.
    const timestamp = Math.round((deps.now ?? Date.now)() / 1000)
    const body = new URLSearchParams({
      enc_data: encryption.enc_data, tt: String(timestamp), did,
      auth: buildDouyuAuth(room, timestamp, encryption),
      cdn: requestedCdn, rate, hevc: '0', fa: '0', ive: '0',
    })
    let payload: Record<string, unknown>
    try {
      payload = record(await deps.fetchJson(`${PLAY_API}/${room}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
      }))
    } catch (error) {
      if (error instanceof StreamFailureError) throw error
      if (error instanceof Error && error.name === 'AbortError') throw error
      // The upstream error may contain the request Cookie header or a signed media URL.
      return { ok: false, result: failure('upstream-error', '请求斗鱼播放地址失败', roomHint, error) }
    }
    if (payload.error !== 0) return { ok: false, result: playFailure(payload, roomHint) }
    const data = record(payload.data)
    if (data.room_status === '2' || data.live_status === 0) {
      return { ok: false, result: failure('not-live', '斗鱼房间当前未开播', roomHint) }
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
    } catch { return { ok: false, result: failure('needs-manual-url', '斗鱼未返回可用的 HTTP 直播地址', roomHint) } }
    const rtmpCdn = typeof data.rtmp_cdn === 'string' ? data.rtmp_cdn.trim() : ''
    const fallbackCdn = typeof data.cdn === 'string' ? data.cdn.trim() : ''
    const cdn = CDN_ID.test(rtmpCdn) ? rtmpCdn : CDN_ID.test(fallbackCdn) ? fallbackCdn : undefined
    return { ok: true, data, url, ...(cdn ? { cdn } : {}) }
  }

  const readReturnedRate = (data: Record<string, unknown>, fallbackRate: string): string =>
    typeof data.rate === 'number' && Number.isInteger(data.rate) ? String(data.rate) : fallbackRate

  const readDiamondRates = (value: unknown): Set<string> => new Set(Array.isArray(value) ? value.slice(0, 100).flatMap((raw) => {
    const item = record(raw)
    return item.diamondFan === 1 && typeof item.rate === 'number' && Number.isInteger(item.rate) ? [String(item.rate)] : []
  }) : [])

  const first = await requestPlay('', requestedRate)
  if (!first.ok) return first.result

  const hasCookie = cookie.trim().length > 0
  let active = first
  let effectiveRequestedRate = requestedRate
  let activeReturnedRate = readReturnedRate(first.data, requestedRate)

  // Opportunistic highest-quality upgrade when a Douyu room lists a non-zero tier (e.g. 2K超高清)
  // above default rate=0 (原画1080P60). Failures or downgrades silently keep the working default play.
  // In compact multi-stream mode, step down from default rate=0 (原画1080p60) to a standard
  // lower bitrate tier (超清/高清/蓝光4M) when advertised, preserving hardware decode budget.
  if (isAuto && deps.compactStream) {
    const firstQualities = parseDouyuQualities(first.data.multirates)
    const firstDiamondRates = readDiamondRates(first.data.multirates)
    const compactCandidate = ['3', '2', '4']
      .map(rateId => firstQualities.find(option => option.id === rateId))
      .find(option => option && option.id !== activeReturnedRate && (hasCookie || !firstDiamondRates.has(option.id)))
    if (compactCandidate) {
      let compactPlay: PlayAttempt | undefined
      try {
        compactPlay = await requestPlay('', compactCandidate.id)
      } catch (error) {
        const detail = error instanceof StreamFailureError ? record(error.failure.detail) : undefined
        if ((error instanceof Error && error.name === 'AbortError') || detail?.name === 'AbortError') throw error
      }
      if (compactPlay?.ok) {
        active = compactPlay
        effectiveRequestedRate = readReturnedRate(compactPlay.data, compactCandidate.id)
        activeReturnedRate = effectiveRequestedRate
      }
    }
  } else if (isAuto && deps.preferHighestQuality === true) {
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
      let upgraded: PlayAttempt | undefined
      try {
        upgraded = await requestPlay('', upgradeCandidate.id)
      } catch (error) {
        const detail = error instanceof StreamFailureError ? record(error.failure.detail) : undefined
        if ((error instanceof Error && error.name === 'AbortError') || detail?.name === 'AbortError') throw error
      }
      if (upgraded?.ok) {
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

  const cdns = parseDouyuCdns(active.data.cdnsWithName, active.cdn)
  let lineCount = Math.max(1, cdns.length)
  const targetAttempt = typeof deps.lineAttempt === 'number' && Number.isSafeInteger(deps.lineAttempt) && deps.lineAttempt > 0
    ? deps.lineAttempt : 0
  const shouldAvoidSharedDefault = targetAttempt === 0 && Boolean(active.cdn && isDouyuSharedCdn(active.cdn))
  if ((targetAttempt > 0 || shouldAvoidSharedDefault) && cdns.length > 1) {
    const isRecoverableHttpError = (error: unknown): boolean =>
      error instanceof StreamFailureError && error.failure.stage === 'http'
    const candidateCdns: string[] = shouldAvoidSharedDefault
      ? cdns.filter(candidate => candidate !== active.cdn && !isDouyuSharedCdn(candidate)).slice(0, 2)
      : (() => {
          const primary = cdns[targetAttempt % cdns.length]!
          if (primary === active.cdn) return []
          const list: string[] = [primary]
          if (cdns.length > 2) {
            const fallback = cdns[(targetAttempt + 1) % cdns.length]!
            if (fallback !== active.cdn && fallback !== primary) list.push(fallback)
          }
          return list
        })()
    for (const targetCdn of candidateCdns) {
      // Cancellation and connect/proxy/policy errors propagate; recoverable HTTP errors or API/tier rejections
      // keep the already-confirmed playable URL or try the next bounded candidate.
      let rotated: PlayAttempt | undefined
      try {
        rotated = await requestPlay(targetCdn, effectiveRequestedRate)
      } catch (error) {
        if (!isRecoverableHttpError(error)) throw error
        continue
      }
      if (rotated.ok) {
        const rotatedRate = readReturnedRate(rotated.data, effectiveRequestedRate)
        const activeQualities = parseDouyuQualities(active.data.multirates)
        const rotatedQualities = parseDouyuQualities(rotated.data.multirates)
        const compareIn = (list: readonly QualityOption[]): boolean => {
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
          lineCount = Math.max(lineCount, parseDouyuCdns(rotated.data.cdnsWithName, rotated.cdn).length)
          break
        }
      }
      // Only continue to the next bounded CDN candidate when an HTTP probe error occurred;
      // API rejections or tier downgrades stop immediately and preserve the confirmed stream.
      break
    }
  }

  const { data, url, cdn } = active
  const parsedQualities = parseDouyuQualities(data.multirates)
  const returnedRate = activeReturnedRate
  const diamondRates = readDiamondRates(data.multirates)
  const anonymousCapIndex = parsedQualities.findIndex(option => option.id === '4')
  const qualities = hasCookie ? parsedQualities : parsedQualities.map((option, index) => (
    option.id !== returnedRate && ((anonymousCapIndex > 0 && index < anonymousCapIndex) || diamondRates.has(option.id))
      ? { ...option, requiresLogin: true }
      : option
  ))
  const notes: string[] = []
  if (returnedRate !== effectiveRequestedRate) {
    const returnedLabel = qualities.find(option => option.id === returnedRate)?.label ?? '未知画质'
    const steppedDown = isDouyuQualitySteppedDown(qualities, returnedRate, effectiveRequestedRate)
    if (hasCookie && steppedDown) {
      const requestedLabel = qualities.find(option => option.id === effectiveRequestedRate)?.label ?? (effectiveRequestedRate === '0' ? '原画' : '所选画质')
      notes.push(`请求${requestedLabel}，当前返回${returnedLabel}（请检查斗鱼登录状态是否已失效或该房间画质限制）`)
    } else {
      notes.push(`所选画质不可用，已切换为${returnedLabel}`)
    }
  }
  const displayRoom = identity.identity.displayRoom ?? (identity.identity.inputRoom !== room ? identity.identity.inputRoom : undefined)
  const streamerName = identity.identity.streamerName
  const label = formatPlatformDisplayName('斗鱼', streamerName, displayRoom ?? room) ?? `斗鱼 ${room}`
  return { ok: true, stream: {
    platform: 'douyu',
    mediaAccess: mediaChild(mediaEntry(REFERER)),
    url: deps.proxify(url.toString()), kind: /\.m3u8?$/i.test(url.pathname) ? 'hls' : 'progressive',
    cdnLineCount: lineCount,
    label,
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
    channel: room, sourceRoom: room, requiresProxy: true, danmakuRoom: room,
    headers: { Referer: REFERER, 'User-Agent': USER_AGENT }, qualities, quality: returnedRate, notes,
    ...(cdn ? { douyuWatchCdn: cdn } : {}),
  } }
}
