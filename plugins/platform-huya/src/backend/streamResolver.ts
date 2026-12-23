/**
 * Huya live stream resolver & room identity resolution for `fy1.platform-huya`.
 * Full behavioral parity with Fy1Sync's `server/platforms/huya.ts`:
 * - Room page HTML parsing (`TT_ROOM_DATA`, `TT_PROFILE_INFO`, `stream`)
 * - Anonymous WUP binary token POST (`liveui.getCdnTokenInfoEx`) + local MD5 signing
 * - Restricted/VIP/4K quality filtering, `preferHighestQuality`, `compactStream`
 * - `lineAttempt` & `excludeEndpoints` CDN deduplication & rotation
 * - Signed FLV (default) and optional HLS (`hlsOnly`) support
 * - Anonymous `ctx.tools.runYtDlp` fallback when page/WUP yields no signable line
 * - Strict credential isolation: cookies sent ONLY to Huya room page, NEVER to WUP or media CDNs.
 */

import { createHash, randomBytes } from 'node:crypto'
import type {
  PluginAuthContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginResolvedStream,
  PluginRoomResolution,
  PluginStreamQualityOption,
  PluginStreamResolveFailure,
  PluginStreamResolveRequest,
  PluginStreamResolveResult,
  PluginToolsContext,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  decodeHuyaHtmlEntities,
  formatPlatformDisplayName,
  HUYA_PLATFORM_ID,
  HUYA_PLATFORM_LABEL,
  HUYA_REFERER,
  HUYA_USER_AGENT,
  localMediaHost,
  MANUAL_URL_HINT,
  parseHuyaJson,
  parseHuyaRoom,
  parseHuyaRoomOrPrefixed,
  sanitizeDiagnosticDetail,
  sanitizeStreamerName,
} from './constants'
import {
  decodeHuyaTokenResponse,
  encodeHuyaTokenRequest,
  HUYA_WUP_ENDPOINT,
  postHuyaWupBytes,
} from './wup'

const HEADERS = { Referer: HUYA_REFERER, 'User-Agent': HUYA_USER_AGENT } as const
const MAX_PAGE = 2 * 1_048_576
const MAX_TOKEN = 16_384
const MAX_WUP_BYTES = 65_536
const STREAM_RE = /^[A-Za-z0-9_-]{1,256}$/

const md5 = (value: string) => createHash('md5').update(value).digest('hex')
const defaultRandom = () => randomBytes(4).readUInt32BE() / 0x1_0000_0000
const text = (value: unknown, max: number): string =>
  typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : ''
const integer = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
const priorityRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= -100 && value <= 1_000_000

function fail(
  code: PluginStreamResolveFailure['code'],
  message: string,
  hint?: string,
  extra?: Partial<Omit<PluginStreamResolveFailure, 'code' | 'message' | 'hint'>>,
): { readonly ok: false; readonly failure: PluginStreamResolveFailure } {
  return {
    ok: false,
    failure: {
      code,
      message,
      ...(hint ? { hint } : {}),
      ...(extra ?? {}),
    },
  }
}

function numericRoomId(value: unknown): string | null {
  if (integer(value, Number.MAX_SAFE_INTEGER) && value > 0) return String(value)
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? value : null
}

function parseUid(value: unknown): bigint | null {
  if (value === undefined) return 0n
  if (integer(value, Number.MAX_SAFE_INTEGER)) return BigInt(value)
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed <= 0xffff_ffff_ffff_ffffn ? parsed : null
}

function replayTitle(value: unknown): boolean {
  const title = decodeHuyaHtmlEntities(text(value, 1024)).trim()
  if (!title) return false
  const chars = Array.from(title)
  if (/回放|重播/.test(chars.slice(0, 3).join('')) || /回放|重播/.test(chars.slice(-3).join(''))) return true
  const leadingBracket = /^[【\[（(][^】\]）)]{1,16}[】\]）)]/.exec(title)?.[0]
  if (leadingBracket && /回放|重播/.test(leadingBracket)) return true
  const trailingBracket = /[【\[（(][^】\]）)]{1,16}[】\]）)]$/.exec(title)?.[0]
  if (trailingBracket && /回放|重播/.test(trailingBracket)) return true
  return false
}

export type HuyaQuality = Omit<PluginStreamQualityOption, 'videoCodec'> & {
  videoCodec?: 'hevc'
  hevcRatio?: number
}

const HUYA_4K_LABEL = /(?:(?<![0-9a-z])|(?<=(?<![a-z])(?:hdr|sdr|uhd|vip|svip|hevc|avc)))(?:4k(?!bps)(?=$|[^a-z]|vip|svip|hdr|sdr|uhd|hevc|avc)|2160p(?=$|[^a-z]|vip|svip|hdr|sdr|uhd|hevc|avc))/i
const HUYA_VIP_LABEL = /(?:(?<![a-z])|(?<=4k|2k|hdr|sdr|1080p|2160p|[0-9]m|[0-9]p))s?vip(?=$|[^a-z]|hdr|sdr|4k|2k|hevc|avc)|(?<!非)会员|(?<!非)付费/i
const HUYA_VIP_FLAG_KEYS = ['iNeedVip', 'bNeedVip', 'iVip', 'iIsVip', 'isVip', 'vip', 'iVipType', 'iVipLevel', 'iPay', 'iNeedPay', 'bPay', 'isPay'] as const
const HUYA_VIP_TAG_KEYS = ['sTag', 'sBadge', 'sVipTag', 'sIconText'] as const

function isVipFlag(value: unknown): boolean {
  return value === true
    || (typeof value === 'number' && Number.isFinite(value) && value > 0)
    || (typeof value === 'string' && /^(?:[1-9]\d*|true)$/i.test(value.trim()))
}

function isHuyaVipItem(item: Record<string, unknown>, label: string): boolean {
  if (HUYA_VIP_LABEL.test(label)) return true
  if (HUYA_VIP_FLAG_KEYS.some(key => isVipFlag(item[key]))) return true
  return HUYA_VIP_TAG_KEYS.some(key => HUYA_VIP_LABEL.test(text(item[key], 80)))
}

export function isHuyaVipQuality(option: Pick<PluginStreamQualityOption, 'label' | 'vip'>): boolean {
  return Boolean(option.vip || HUYA_VIP_LABEL.test(option.label))
}

export function isHuyaRestrictedQuality(option: Pick<PluginStreamQualityOption, 'label' | 'height' | 'vip'>): boolean {
  return Boolean(
    isHuyaVipQuality(option)
    || (option.height !== undefined && option.height >= 2160)
    || HUYA_4K_LABEL.test(option.label),
  )
}

function huyaClarityTier(option: Pick<PluginStreamQualityOption, 'id' | 'label' | 'height'>, prioritizeHigherRes = false): number {
  if (prioritizeHigherRes) {
    if ((option.height !== undefined && option.height >= 2160) || HUYA_4K_LABEL.test(option.label)) return 7
    if ((option.height !== undefined && option.height >= 1440) || /2k/i.test(option.label)) return 6
  } else if (option.height !== undefined && option.height >= 1440) {
    return 5
  }
  const rate = Number(option.id)
  if (!Number.isFinite(rate) || rate < 0) return 0
  if (rate === 0 || rate >= 8000) return 5
  if (rate > 4000) return 4
  if (rate > 2000) return 3
  if (rate > 1000) return 2
  return 1
}

function huyaCodecRank(option: Pick<PluginStreamQualityOption, 'videoCodec' | 'hdr'>): number {
  if (option.videoCodec !== 'hevc') return 3
  return option.hdr ? 1 : 2
}

export function orderHuyaFallbackQualities<T extends PluginStreamQualityOption>(
  qualities: readonly T[],
  excludedIds: ReadonlySet<string> = new Set(),
  includeRestricted = false,
  allow4k = false,
  preferHigherRes = allow4k,
  compact = false,
): T[] {
  const isCompactPreferred = (option: T): boolean => {
    const rate = Number(option.id)
    return option.videoCodec !== 'hevc' && Number.isFinite(rate) && rate > 0 && rate <= 4000
  }
  const rankBucket = (items: readonly T[]): T[] => items
    .map((option, index) => ({ option, index }))
    .sort((a, b) =>
      (compact ? Number(isCompactPreferred(b.option)) - Number(isCompactPreferred(a.option)) : 0)
      || (compact ? huyaCodecRank(b.option) - huyaCodecRank(a.option) : 0)
      || huyaClarityTier(b.option, preferHigherRes) - huyaClarityTier(a.option, preferHigherRes)
      || huyaCodecRank(b.option) - huyaCodecRank(a.option)
      || a.index - b.index,
    )
    .map(({ option }) => option)

  const candidates = qualities.filter(option => !excludedIds.has(option.id))
  const isDeferred = (option: T) => allow4k ? isHuyaVipQuality(option) : isHuyaRestrictedQuality(option)
  const ordered = rankBucket(candidates.filter(option => !isDeferred(option)))
  if (!includeRestricted) return ordered
  return [...ordered, ...rankBucket(candidates.filter(isDeferred))]
}

export function parseHuyaQualities(value: unknown): HuyaQuality[] {
  if (!Array.isArray(value) || value.length > 100) return []
  const qualities = new Map<number, HuyaQuality>()
  for (const raw of value) {
    const item = asRecord(raw)
    const rate = item.iBitRate
    if (!integer(rate, 1_000_000) || (item.iCodecType !== undefined && item.iCodecType !== 0 && item.iCodecType !== 1)) continue
    const label = text(item.sDisplayName, 80).trim() || (rate === 0 ? '原画' : '未知画质')
    const hevc = item.iCodecType === 1 && !(rate > 0 && /^(?:2k(?:\s*sdr)?|sdr\s*2k)$/i.test(label))
    const hdr = hevc && /hdr/i.test(label)
    const vip = isHuyaVipItem(item, label)
    const height = HUYA_4K_LABEL.test(label) ? 2160 : undefined
    const option: HuyaQuality = {
      id: String(rate),
      label,
      ...(height !== undefined ? { height } : {}),
      ...(vip ? { vip: true as const } : {}),
      ...(hevc ? {
        videoCodec: 'hevc' as const,
        hevcRatio: rate > 0 && integer(item.iHEVCBitRate, 1_000_000) && item.iHEVCBitRate > 0 ? item.iHEVCBitRate : rate,
        ...(hdr ? { hdr: true as const } : {}),
      } : {}),
    }
    const previous = qualities.get(rate)
    if (previous) {
      const rankEntry = (entry: HuyaQuality) => (isHuyaRestrictedQuality(entry) ? 0 : 10) + huyaCodecRank(entry)
      if (rankEntry(option) <= rankEntry(previous)) continue
    }
    qualities.set(rate, option)
  }
  return [...qualities.values()]
}

export interface HuyaLine {
  readonly cdn: string
  readonly priority: number
  readonly name: string
  readonly base?: string
  readonly antiCode?: string
  readonly presenter: bigint
  readonly hlsBase?: string
  readonly hlsAntiCode?: string
}

interface ActiveHuyaLine {
  readonly cdn: string
  readonly priority: number
  readonly name: string
  readonly base: string
  readonly antiCode: string
  readonly presenter: bigint
}

export type HuyaPageResult =
  | { readonly ok: true; readonly room: string; readonly lines: HuyaLine[]; readonly qualities: HuyaQuality[]; readonly streamerName?: string }
  | Extract<PluginStreamResolveResult, { readonly ok: false }>

export function normalizeHuyaEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const normalizedPath = parsed.pathname.replace(/\/{2,}/g, '/')
    return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${normalizedPath}`
  } catch {
    return rawUrl
  }
}

function huyaLineEndpoint(line: Pick<ActiveHuyaLine, 'base' | 'name'>, ext: 'flv' | 'm3u8' = 'flv'): string {
  return normalizeHuyaEndpoint(`${line.base.replace(/\/+$/, '')}/${line.name}.${ext}`)
}

function mediaUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 32_768 || /[\x00-\x20\x7f]/.test(value)) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || localMediaHost(url.hostname)) {
      return null
    }
    if (!url.port && /(^|\.)huya\.com$/i.test(url.hostname)) url.protocol = 'https:'
    return url
  } catch {
    return null
  }
}

export type HuyaRoomStatus =
  | { readonly live: true; readonly room: string; readonly nickname: string; readonly title: string }
  | { readonly live: false; readonly room: string | null; readonly nickname: string; readonly title: string }

export function parseHuyaRoomStatus(rawPage: string, inputRoom: string): HuyaRoomStatus | null {
  if (typeof rawPage !== 'string' || rawPage.length > MAX_PAGE) return null
  if (rawPage.includes('找不到这个主播') || /正在整改中|房间已被封禁|主播已被封禁/.test(rawPage)) {
    return { live: false, room: null, nickname: '', title: '' }
  }
  const room = asRecord(parseHuyaJson(rawPage, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  if (room.state !== 'ON' && room.state !== 'OFF' && room.state !== 'REPLAY') return null
  const canonical = numericRoomId(room.profileRoom) ?? (/^[1-9]\d{0,15}$/.test(inputRoom) ? inputRoom : null)
  const stream = asRecord(parseHuyaJson(rawPage, /\bstream\s*:\s*/, 1_048_576))
  const data = Array.isArray(stream.data) && stream.data.length <= 100 ? asRecord(stream.data[0]) : {}
  const live = asRecord(data.gameLiveInfo)
  const nickname = decodeHuyaHtmlEntities(text(live.nick, 120) || text(room.nick, 120)).trim()
  const title = decodeHuyaHtmlEntities(text(live.introduction, 300) || text(room.introduction, 300) || text(live.roomName, 300)).trim()
  const isReplay = room.state === 'REPLAY' || room.isReplay === true
    || replayTitle(room.introduction) || replayTitle(live.introduction) || replayTitle(live.roomName)
  if (room.state !== 'ON' || isReplay) return { live: false, room: canonical, nickname, title }
  if (!canonical) return null
  return { live: true, room: canonical, nickname, title }
}

export function parseHuyaPage(rawPage: string, inputRoom: string): HuyaPageResult {
  if (typeof rawPage !== 'string' || rawPage.length > MAX_PAGE) {
    return fail('upstream-error', '虎牙房间页面过大或格式无效', MANUAL_URL_HINT)
  }
  if (rawPage.includes('找不到这个主播')) {
    return fail('room-not-found', '虎牙房间不存在', '请检查房间号或复制主播的房间链接')
  }
  if (/正在整改中|房间已被封禁|主播已被封禁/.test(rawPage)) {
    return fail('restricted', '虎牙房间正在整改或受到访问限制', '请在虎牙官网确认房间状态后重试', { reason: 'room-banned' })
  }
  const room = asRecord(parseHuyaJson(rawPage, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  if (room.state !== 'ON' && room.state !== 'OFF' && room.state !== 'REPLAY') {
    return fail('upstream-error', '无法读取虎牙开播状态', MANUAL_URL_HINT)
  }
  if (room.state === 'OFF' || room.state === 'REPLAY' || room.isReplay === true || replayTitle(room.introduction)) {
    return fail('not-live', '虎牙房间未开播或正在播放回放', '请等待主播开播后重新载入')
  }
  const canonical = numericRoomId(room.profileRoom) ?? (/^[1-9]\d{0,15}$/.test(inputRoom) ? inputRoom : null)
  if (!canonical) {
    return fail('room-not-found', '无法确认虎牙直播间', '请复制虎牙官网的数字房间链接后重试')
  }
  const stream = asRecord(parseHuyaJson(rawPage, /\bstream\s*:\s*/, 1_048_576))
  const data = Array.isArray(stream.data) && stream.data.length <= 100 ? asRecord(stream.data[0]) : {}
  const live = asRecord(data.gameLiveInfo)
  const profile = asRecord(parseHuyaJson(rawPage, /\bTT_PROFILE_INFO\s*=\s*/, 65_536))
  const streamerName = sanitizeStreamerName(
    decodeHuyaHtmlEntities(text(live.nick, 120) || text(profile.nick, 120) || text(room.nick, 120)),
  )
  if (replayTitle(live.introduction) || replayTitle(live.roomName)) {
    return fail('not-live', '虎牙房间当前正在播放回放或重播', '请切换到正在直播的房间')
  }
  const qualities = parseHuyaQualities(stream.vMultiStreamInfo)
  const lines = Array.isArray(data.gameStreamInfoList) && data.gameStreamInfoList.length <= 100
    ? data.gameStreamInfoList.flatMap((raw): HuyaLine[] => {
        const line = asRecord(raw)
        const cdn = text(line.sCdnType, 16).toUpperCase()
        const name = text(line.sStreamName, 256)
        const presenter = parseUid(line.lPresenterUid)
        const flvParsed = line.sFlvUrlSuffix === 'flv' ? mediaUrl(line.sFlvUrl) : null
        const flvBase = flvParsed && !flvParsed.search ? flvParsed.href.replace(/\/+$/, '') : undefined
        const hlsParsed = line.sHlsUrlSuffix === 'm3u8' ? mediaUrl(line.sHlsUrl) : null
        const hlsBase = hlsParsed && !hlsParsed.search ? hlsParsed.href.replace(/\/+$/, '') : undefined
        if (
          !/^[A-Z0-9_-]{1,16}$/.test(cdn)
          || ['HY', 'HUYA', 'HYZJ'].includes(cdn)
          || !STREAM_RE.test(name)
          || !priorityRate(line.iWebPriorityRate)
          || (!flvBase && !hlsBase)
          || presenter === null
        ) {
          return []
        }
        return [{
          cdn,
          name,
          priority: line.iWebPriorityRate,
          presenter,
          ...(flvBase ? { base: flvBase, antiCode: text(line.sFlvAntiCode, MAX_TOKEN) } : {}),
          ...(hlsBase ? { hlsBase, hlsAntiCode: text(line.sHlsAntiCode, MAX_TOKEN) } : {}),
        }]
      }).sort((a, b) => (a.priority < 0 ? 1 : 0) - (b.priority < 0 ? 1 : 0) || b.priority - a.priority)
    : []
  return { ok: true, room: canonical, lines, qualities, ...(streamerName ? { streamerName } : {}) }
}

/** Rotate only the low 32-bit word left by 8; preserve the upper word exactly. */
export function rotateHuyaUid(value: bigint): bigint {
  const low = value & 0xffff_ffffn
  return (value & 0xffff_ffff_0000_0000n) | (((low << 8n) | (low >> 24n)) & 0xffff_ffffn)
}

export function buildHuyaAuth(
  streamName: string,
  token: string,
  presenterUid: bigint,
  options: { now?: () => number; random?: () => number } = {},
): string | null {
  if (!STREAM_RE.test(streamName) || !text(token, MAX_TOKEN) || presenterUid < 0n || presenterUid > 0xffff_ffff_ffff_ffffn) {
    return null
  }
  const params = new URLSearchParams(token.replace(/&amp;/g, '&'))
  if (params.size > 64 || new Set(params.keys()).size !== params.size) return null
  const ctype = params.get('ctype') ?? 'huya_live'
  const t = params.get('t') ?? '100'
  const fs = params.get('fs') ?? 'bgct'
  let fm = params.get('fm') ?? ''
  try { fm = decodeURIComponent(fm) } catch { return null }
  if (
    !/^[A-Za-z0-9+/]{1,4096}={0,2}$/.test(fm)
    || !/^[A-Za-z0-9_-]{1,80}$/.test(ctype)
    || !/^\d{1,4}$/.test(t)
    || !/^[A-Za-z0-9_-]{1,80}$/.test(fs)
  ) {
    return null
  }
  let prefix: string
  try {
    prefix = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(fm, 'base64')).split('_')[0]!
  } catch {
    return null
  }
  if (!/^[A-Za-z0-9-]{1,256}$/.test(prefix)) return null
  const now = (options.now ?? Date.now)()
  if (!integer(now, Number.MAX_SAFE_INTEGER)) return null
  const rng = options.random ?? defaultRandom
  const sample = () => {
    const value = rng()
    if (!Number.isFinite(value) || value < 0 || value >= 1) throw new Error('Invalid RNG')
    return value
  }
  let user = presenterUid
  if (user === 0n) {
    user = sample() < 0.5
      ? 12_340_000n + BigInt(Math.floor(sample() * 10_000))
      : 1_400_000_000_000n + BigInt(Math.floor(sample() * 10_000_000))
  }
  const seqid = user + BigInt(now)
  let wsTime = params.get('wsTime') ?? ''
  if (!/^[a-f0-9]{1,12}$/i.test(wsTime)) return null
  if (BigInt(`0x${wsTime}`) < BigInt(Math.floor(now / 1000) + 1200)) {
    wsTime = (Math.floor(now / 1000) + 86400).toString(16)
  }
  const converted = rotateHuyaUid(user)
  const secret = md5(`${prefix}_${t === '103' ? user : converted}_${streamName}_${md5(`${seqid}|${ctype}|${t}`)}_${wsTime}`)
  const result = new URLSearchParams({ wsSecret: secret, wsTime, seqid: String(seqid), ctype, ver: '1', fs, fm, t })
  if (t === '103') {
    const ct = Math.floor((Number.parseInt(wsTime, 16) + sample()) * 1000)
    result.set('uid', String(user))
    result.set('uuid', String(Math.floor(((ct % 10_000_000_000 + sample()) * 1000) % 0xffff_ffff)))
  } else {
    result.set('u', String(converted))
  }
  return result.toString()
}

export interface HuyaStreamResolverDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getCookieHeader'>
  readonly tools?: Pick<PluginToolsContext, 'runYtDlp'>
  readonly now?: () => number
  readonly random?: () => number
}

function buildResolvedStream(params: {
  readonly room: string
  readonly url: URL
  readonly kind: 'progressive' | 'hls'
  readonly inputContainer: 'flv' | 'ts'
  readonly qualities: readonly HuyaQuality[]
  readonly quality: string
  readonly cdnLineCount: number
  readonly videoCodec?: 'hevc'
  readonly streamerName?: string
  readonly displayRoom?: string
  readonly mediaScopeId?: string
}): PluginStreamResolveResult {
  const effectiveDisplay = params.displayRoom && params.displayRoom !== params.room ? params.displayRoom : undefined
  const label = formatPlatformDisplayName(HUYA_PLATFORM_LABEL, params.streamerName, effectiveDisplay ?? params.room)
    ?? `${HUYA_PLATFORM_LABEL} ${params.room}`
  const stream: PluginResolvedStream = {
    platform: HUYA_PLATFORM_ID,
    url: params.url.href,
    kind: params.kind,
    inputContainer: params.inputContainer,
    cdnLineCount: Math.max(1, params.cdnLineCount),
    label,
    ...(params.streamerName ? { streamerName: params.streamerName } : {}),
    ...(effectiveDisplay ? { displayRoom: effectiveDisplay } : {}),
    channel: params.room,
    danmakuRoom: `huya:${params.room}`,
    sourceRoom: params.room,
    requiresProxy: true,
    // Strictly anonymous media headers — NEVER attach auth cookies to CDN playback requests.
    headers: { ...HEADERS },
    qualities: params.qualities.map(({ hevcRatio: _ratio, ...option }) => option),
    quality: params.quality,
    ...(params.videoCodec ? { videoCodec: params.videoCodec } : {}),
    ...(params.mediaScopeId ? { mediaScopeId: params.mediaScopeId, mediaIsChild: true } : {}),
    notes: [],
  }
  return { ok: true, stream }
}

async function resolveViaAnonymousYtDlp(
  room: string,
  qualities: readonly HuyaQuality[],
  quality: HuyaQuality,
  deps: HuyaStreamResolverDeps,
  signal: AbortSignal | undefined,
  extra: { readonly streamerName?: string; readonly displayRoom?: string; readonly mediaScopeId?: string },
): Promise<PluginStreamResolveResult> {
  if (!deps.tools?.runYtDlp) {
    return fail('needs-manual-url', '暂时无法获取虎牙直播，请重试', MANUAL_URL_HINT)
  }
  let data: Record<string, unknown>
  try {
    const res = await deps.tools.runYtDlp({
      url: `${HUYA_REFERER}${room}`,
      platform: HUYA_PLATFORM_ID,
      anonymous: true,
    }, signal)
    data = asRecord(res.info)
  } catch (error) {
    if (signal?.aborted) {
      return fail('upstream-error', '取流操作已取消', undefined, { stage: 'resolve', reason: 'cancelled' })
    }
    const message = error instanceof Error ? error.message : ''
    if (/offline|not.live|未开播/i.test(message)) {
      return fail('not-live', '虎牙房间当前未开播', '请等待主播开播后重新载入', { detail: sanitizeDiagnosticDetail(error) })
    }
    if (/login|sign.in|forbidden|restricted|geo.restrict|登录|封禁|整改/i.test(message)) {
      return fail('restricted', '虎牙限制了该房间或画质的访问', '请在虎牙官网确认是否可播放', { detail: sanitizeDiagnosticDetail(error) })
    }
    return fail('upstream-error', '暂时无法获取虎牙直播', MANUAL_URL_HINT, { detail: sanitizeDiagnosticDetail(error) })
  }

  if (data.is_live === false || (typeof data.live_status === 'string' && data.live_status !== 'is_live') || replayTitle(data.title)) {
    return fail('not-live', '虎牙房间当前不是直播', MANUAL_URL_HINT)
  }
  const candidates = Array.isArray(data.formats) && data.formats.length <= 1000 ? data.formats : []
  for (const raw of candidates) {
    const item = asRecord(raw)
    const url = mediaUrl(item.url)
    if (!url || !url.pathname.endsWith('.flv')) continue
    const codec = quality.videoCodec === 'hevc' ? '265' : '264'
    const declaredCodec = String(item.vcodec ?? '')
    const urlCodec = url.searchParams.get('codec')
    const matchesCodec = codec === '265'
      ? /^(?:hevc|h265|hvc1|hev1)/i.test(declaredCodec) || (!declaredCodec && urlCodec === '265')
      : /^(?:avc|h264)/i.test(declaredCodec) || (!declaredCodec && urlCodec !== '265')
    const rate = String(quality.hevcRatio ?? quality.id)
    if (!matchesCodec || (url.searchParams.get('ratio') ?? '0') !== rate || !url.searchParams.get('wsSecret')) continue
    url.searchParams.set('codec', codec)
    if (rate === '0') url.searchParams.delete('ratio')
    return buildResolvedStream({
      room,
      url,
      kind: 'progressive',
      inputContainer: 'flv',
      qualities: qualities.length ? qualities : [quality],
      quality: quality.id,
      cdnLineCount: 1,
      videoCodec: quality.videoCodec,
      streamerName: extra.streamerName,
      displayRoom: extra.displayRoom,
      mediaScopeId: extra.mediaScopeId,
    })
  }
  return fail('needs-manual-url', '虎牙未返回所选画质的播放地址', '请重新载入并选择可用画质，或使用视频直链')
}

export async function resolveHuyaStream(
  req: PluginStreamResolveRequest,
  deps: HuyaStreamResolverDeps,
  signal?: AbortSignal,
): Promise<PluginStreamResolveResult> {
  const inputRoom = parseHuyaRoomOrPrefixed(req.confirmedRoom || req.input)
  if (!inputRoom) {
    return fail('unsupported-url', '无法识别虎牙房间号', '支持 huya.com/数字或字符串房间号，也可选择虎牙后输入房间号')
  }
  const requestedQuality = req.quality === 'auto' ? undefined : req.quality
  if (requestedQuality !== undefined && (!/^\d{1,7}$/.test(requestedQuality) || Number(requestedQuality) > 1_000_000)) {
    return fail('unsupported-url', '所选画质无效', '请从清晰度菜单重新选择')
  }

  let latestMediaScopeId: string | undefined
  const readRoomPage = async (room: string): Promise<{ ok: true; html: string } | Extract<PluginStreamResolveResult, { readonly ok: false }>> => {
    const requestUrl = `${HUYA_REFERER}${room}`
    let cookie: string | null = null
    try {
      cookie = (await deps.auth?.getCookieHeader(HUYA_PLATFORM_ID, requestUrl))?.trim() || null
    } catch {
      cookie = null
    }
    let res: PluginNetResponse
    try {
      res = await deps.net.request({
        url: requestUrl,
        method: 'GET',
        platform: HUYA_PLATFORM_ID,
        networkPurpose: 'media',
        maxBytes: MAX_PAGE,
        headers: { ...HEADERS, ...(cookie ? { Cookie: cookie } : {}) },
      }, signal)
    } catch (error) {
      if (signal?.aborted) {
        return fail('upstream-error', '取流操作已取消', undefined, { stage: 'resolve', reason: 'cancelled' }) as Extract<PluginStreamResolveResult, { readonly ok: false }>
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
        : (typeof errObj?.stage === 'string' ? errObj.stage : 'resolve')
      const errStatus = typeof errObj?.failure?.status === 'number'
        ? errObj.failure.status
        : (typeof errObj?.status === 'number' ? errObj.status : undefined)
      return fail('upstream-error', '请求虎牙房间页面失败', MANUAL_URL_HINT, {
        stage: errStage,
        ...(errCode ? { reason: errCode } : {}),
        ...(errStatus !== undefined ? { status: errStatus } : {}),
        source: 'page',
        detail: sanitizeDiagnosticDetail(error),
      }) as Extract<PluginStreamResolveResult, { readonly ok: false }>
    }
    if (res.mediaScopeId) latestMediaScopeId = res.mediaScopeId
    if (res.status === 404) {
      return fail('room-not-found', '虎牙房间不存在', '请检查房间号或复制主播的房间链接', { status: 404, source: 'page' }) as Extract<PluginStreamResolveResult, { readonly ok: false }>
    }
    if (res.status === 401) {
      return fail('login-required', '虎牙登录已失效', '请重新登录虎牙后重试', { status: 401, source: 'page' }) as Extract<PluginStreamResolveResult, { readonly ok: false }>
    }
    if (res.status === 403 || res.status === 451) {
      return fail('restricted', '虎牙限制了该房间或画质的访问', '请在虎牙官网确认房间状态后重试', {
        stage: 'http',
        reason: `http-${res.status}`,
        status: res.status,
        source: 'page',
      }) as Extract<PluginStreamResolveResult, { readonly ok: false }>
    }
    if (!res.ok) {
      const httpReason = res.status >= 400 && res.status <= 599 ? `http-${res.status}` : 'http-failed'
      return fail('upstream-error', '请求虎牙房间页面失败', MANUAL_URL_HINT, {
        stage: 'http',
        reason: httpReason,
        source: 'page',
        status: res.status,
      }) as Extract<PluginStreamResolveResult, { readonly ok: false }>
    }
    return { ok: true, html: res.bodyText }
  }

  const firstFetch = await readRoomPage(inputRoom)
  if (!firstFetch.ok) return firstFetch
  let page = parseHuyaPage(firstFetch.html, inputRoom)
  const firstStreamerName = page.ok ? page.streamerName : undefined
  if (page.ok && !/^\d+$/.test(inputRoom)) {
    const canonicalFetch = await readRoomPage(page.room)
    if (!canonicalFetch.ok) return canonicalFetch
    const canonicalPage = parseHuyaPage(canonicalFetch.html, page.room)
    page = canonicalPage.ok && !canonicalPage.streamerName && firstStreamerName
      ? { ...canonicalPage, streamerName: firstStreamerName }
      : canonicalPage
  }
  if (!page.ok) return page

  const displayRoom = inputRoom !== page.room ? inputRoom : undefined
  const allow4k = req.preferHighestQuality === true && !req.compactStream
  const selected = requestedQuality === undefined
    ? orderHuyaFallbackQualities(
        page.qualities,
        undefined,
        true,
        allow4k,
        allow4k,
        req.compactStream === true,
      )[0]
    : page.qualities.find(option => option.id === requestedQuality)

  if (page.qualities.length && !selected) {
    return fail('unsupported-url', '虎牙当前不提供所选画质', '请重新载入并选择可用画质', {
      availableQualities: page.qualities.map(({ hevcRatio: _ratio, ...option }) => option),
    })
  }

  const id = requestedQuality ?? '0'
  const quality: HuyaQuality = selected ?? { id, label: id === '0' ? '原画' : '未知画质' }
  const codec = quality.videoCodec === 'hevc' ? '265' : '264'
  const rate = String(quality.hevcRatio ?? quality.id)
  const targetAttempt = typeof req.lineAttempt === 'number' && Number.isSafeInteger(req.lineAttempt) && req.lineAttempt > 0
    ? req.lineAttempt
    : 0
  const hasFlvLines = page.lines.some(line => Boolean(line.base))
  const hasHlsLines = page.lines.some(line => Boolean(line.hlsBase))
  if (req.hlsOnly && !hasHlsLines) {
    return fail('needs-manual-url', '虎牙当前房间暂无可用的 HLS 线路', MANUAL_URL_HINT, { reason: 'huya-no-hls-line' })
  }
  const useHls = Boolean(req.hlsOnly || (!hasFlvLines && hasHlsLines))
  const ext: 'flv' | 'm3u8' = useHls ? 'm3u8' : 'flv'
  const kind: 'progressive' | 'hls' = useHls ? 'hls' : 'progressive'
  const inputContainer: 'flv' | 'ts' = useHls ? 'ts' : 'flv'

  const authOpts = { now: deps.now, random: deps.random }
  const activeLines: ActiveHuyaLine[] = useHls
    ? page.lines
        .filter((line): line is HuyaLine & { readonly hlsBase: string } => Boolean(line.hlsBase))
        .map(line => ({
          cdn: line.cdn,
          priority: line.priority,
          name: line.name,
          presenter: line.presenter,
          base: line.hlsBase,
          antiCode: line.hlsAntiCode ?? '',
        }))
    : page.lines
        .filter((line): line is HuyaLine & { readonly base: string } => Boolean(line.base))
        .map(line => ({
          cdn: line.cdn,
          priority: line.priority,
          name: line.name,
          presenter: line.presenter,
          base: line.base,
          antiCode: line.antiCode ?? '',
        }))

  // Deduplicate by normalized media endpoint (base + stream name).
  const distinctLines: ActiveHuyaLine[] = []
  const indexByEndpoint = new Map<string, number>()
  for (const line of activeLines) {
    const key = huyaLineEndpoint(line, ext)
    const existingIndex = indexByEndpoint.get(key)
    if (existingIndex !== undefined) {
      const existing = distinctLines[existingIndex]!
      if (
        !buildHuyaAuth(existing.name, existing.antiCode, existing.presenter, authOpts)
        && buildHuyaAuth(line.name, line.antiCode, line.presenter, authOpts)
      ) {
        distinctLines[existingIndex] = line
      }
      continue
    }
    indexByEndpoint.set(key, distinctLines.length)
    distinctLines.push(line)
  }

  const signLine = async (line: ActiveHuyaLine): Promise<{ auth: string; viaWup: boolean } | null> => {
    try {
      const wupRes = await postHuyaWupBytes(
        deps.net,
        HUYA_WUP_ENDPOINT,
        encodeHuyaTokenRequest(line.name),
        { networkPurpose: 'media', headers: { ...HEADERS }, maxBytes: MAX_WUP_BYTES },
        signal,
      )
      if (wupRes.ok) {
        const token = decodeHuyaTokenResponse(wupRes.bytes)
        if (token) {
          const auth = buildHuyaAuth(line.name, token, line.presenter, authOpts)
          if (auth) return { auth, viaWup: true }
        }
      }
    } catch {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      // Invalid/unavailable WUP tokens fall back to page antiCode without exposing upstream details.
    }
    const auth = buildHuyaAuth(line.name, line.antiCode, line.presenter, authOpts)
    return auth ? { auth, viaWup: false } : null
  }

  const countRemainingPotential = (lines: readonly ActiveHuyaLine[], afterIndex: number): number => {
    return Math.max(0, lines.length - afterIndex - 1)
  }

  const excludeSet = req.excludeEndpoints?.length
    ? new Set(req.excludeEndpoints.map(normalizeHuyaEndpoint))
    : null

  try {
    if (excludeSet?.size) {
      const untried = distinctLines.filter(line => !excludeSet.has(huyaLineEndpoint(line, ext)))
      for (let index = 0; index < untried.length; index++) {
        const line = untried[index]!
        const signed = await signLine(line)
        if (!signed) continue
        const total = excludeSet.size + 1 + countRemainingPotential(untried, index)
        const url = new URL(`${line.base.replace(/\/+$/, '')}/${line.name}.${ext}?${signed.auth}&codec=${codec}${rate === '0' ? '' : `&ratio=${rate}`}`)
        return buildResolvedStream({
          room: page.room,
          url,
          kind,
          inputContainer,
          qualities: page.qualities,
          quality: quality.id,
          cdnLineCount: total,
          videoCodec: quality.videoCodec,
          streamerName: page.streamerName,
          displayRoom,
          mediaScopeId: latestMediaScopeId,
        })
      }
      return fail('needs-manual-url', '虎牙当前画质暂无其他可用线路', MANUAL_URL_HINT, { reason: 'huya-no-untried-cdn' })
    }

    const signable: Array<{ line: ActiveHuyaLine; auth?: string }> = []
    for (let index = 0; index < distinctLines.length; index++) {
      const line = distinctLines[index]!
      const localAuth = buildHuyaAuth(line.name, line.antiCode, line.presenter, authOpts)
      if (signable.length < targetAttempt) {
        if (localAuth) {
          signable.push({ line })
          continue
        }
        const wupSigned = await signLine(line)
        if (wupSigned) signable.push({ line, auth: wupSigned.auth })
        continue
      }
      const signed = await signLine(line)
      if (!signed) continue
      signable.push({ line, auth: signed.auth })
      const remainingSignable = countRemainingPotential(distinctLines, index)
      const url = new URL(`${line.base.replace(/\/+$/, '')}/${line.name}.${ext}?${signed.auth}&codec=${codec}${rate === '0' ? '' : `&ratio=${rate}`}`)
      return buildResolvedStream({
        room: page.room,
        url,
        kind,
        inputContainer,
        qualities: page.qualities,
        quality: quality.id,
        cdnLineCount: signable.length + remainingSignable,
        videoCodec: quality.videoCodec,
        streamerName: page.streamerName,
        displayRoom,
        mediaScopeId: latestMediaScopeId,
      })
    }

    if (signable.length > 0) {
      const chosen = signable[targetAttempt % signable.length]!
      const auth = chosen.auth ?? (await signLine(chosen.line))?.auth
      if (auth) {
        const url = new URL(`${chosen.line.base.replace(/\/+$/, '')}/${chosen.line.name}.${ext}?${auth}&codec=${codec}${rate === '0' ? '' : `&ratio=${rate}`}`)
        return buildResolvedStream({
          room: page.room,
          url,
          kind,
          inputContainer,
          qualities: page.qualities,
          quality: quality.id,
          cdnLineCount: signable.length,
          videoCodec: quality.videoCodec,
          streamerName: page.streamerName,
          displayRoom,
          mediaScopeId: latestMediaScopeId,
        })
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      return fail('upstream-error', '取流操作已取消', undefined, { stage: 'resolve', reason: 'cancelled' })
    }
    return fail('upstream-error', '虎牙直播流签名失败', MANUAL_URL_HINT, {
      stage: 'resolve',
      detail: sanitizeDiagnosticDetail(error),
    })
  }

  if (req.hlsOnly) {
    return fail('needs-manual-url', '虎牙当前房间暂无可签名的 HLS 线路', MANUAL_URL_HINT, { reason: 'huya-no-hls-line' })
  }

  return resolveViaAnonymousYtDlp(page.room, page.qualities, quality, deps, signal, {
    streamerName: page.streamerName,
    displayRoom,
    mediaScopeId: latestMediaScopeId,
  })
}

/** Resolve canonical Huya room identity (`profileRoom` + optional streamerName) from URL, prefix, or alias. */
export async function resolveHuyaRoomIdentity(
  input: string,
  deps: Pick<HuyaStreamResolverDeps, 'net'>,
  signal?: AbortSignal,
): Promise<PluginRoomResolution | null> {
  const parsed = parseHuyaRoomOrPrefixed(input)
  if (!parsed) return null

  const loadPage = async (room: string): Promise<{ roomId: string; streamerName?: string } | null> => {
    const res = await deps.net.request({
      url: `${HUYA_REFERER}${room}`,
      method: 'GET',
      platform: HUYA_PLATFORM_ID,
      networkPurpose: 'api',
      maxBytes: MAX_PAGE,
      redirect: 'manual',
      headers: { ...HEADERS },
    }, signal)
    if (!res.ok) return null
    const raw = res.bodyText
    if (raw.includes('找不到这个主播') || /正在整改中|房间已被封禁|主播已被封禁/.test(raw)) return null
    const roomData = asRecord(parseHuyaJson(raw, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
    const profile = asRecord(parseHuyaJson(raw, /\bTT_PROFILE_INFO\s*=\s*/, 65_536))
    const canonical = numericRoomId(roomData.profileRoom)
    if (!canonical) return null
    const streamerName = sanitizeStreamerName(
      decodeHuyaHtmlEntities(text(profile.nick, 120) || text(roomData.nick, 120)),
    )
    return { roomId: canonical, ...(streamerName ? { streamerName } : {}) }
  }

  const first = await loadPage(parsed)
  if (!first) return null
  let resolved = first
  if (!/^\d+$/.test(parsed)) {
    const second = await loadPage(first.roomId)
    if (!second || second.roomId !== first.roomId) return null
    resolved = {
      roomId: second.roomId,
      ...(second.streamerName || first.streamerName ? { streamerName: second.streamerName ?? first.streamerName } : {}),
    }
  } else if (parseHuyaRoom(parsed) !== resolved.roomId && BigInt(parsed).toString() !== resolved.roomId) {
    return null
  }
  return {
    roomId: resolved.roomId,
    canonicalRoom: `huya:${resolved.roomId}`,
    displayRoom: parsed !== resolved.roomId ? parsed : resolved.roomId,
    ...(resolved.streamerName ? { streamerName: resolved.streamerName } : {}),
    url: `https://www.huya.com/${resolved.roomId}`,
  }
}
