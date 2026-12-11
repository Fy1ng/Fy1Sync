import { StreamFailureError } from '../networkFailure'
/** Huya room metadata, anonymous WUP token and local MD5 signing. No remote JS runs.
 * Protocol reference: biliup/biliup (MIT), pinned in fixtures/huya-README.md.
 */
import { createHash, randomBytes } from 'node:crypto'
import { localMediaHost, mediaChild, mediaEntry } from '../mediaAccess'
import { decodeHuyaTokenResponse, encodeHuyaTokenRequest } from './huyaWup'
import { failure, MANUAL_URL_HINT, type QualityOption, type ResolveResult, type ResolverDeps } from './types'
import { formatPlatformDisplayName, sanitizeStreamerName } from '../../src/core/streamerName'

const REFERER = 'https://www.huya.com/'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const HEADERS = { Referer: REFERER, 'User-Agent': USER_AGENT }
const MAX_PAGE = 2 * 1_048_576
const MAX_TOKEN = 16_384
const ROOM = /^[A-Za-z0-9_-]{1,64}$/
const STREAM = /^[A-Za-z0-9_-]{1,256}$/
const md5 = (value: string) => createHash('md5').update(value).digest('hex')
const random = () => randomBytes(4).readUInt32BE() / 0x1_0000_0000
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown, max: number): string => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : ''
const integer = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
const priorityRate = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= -100 && value <= 1_000_000

export function parseHuyaRoom(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null
  const value = input.trim()
  if (/[\x00-\x1f\x7f]/.test(value)) return null
  if (ROOM.test(value)) return value
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password
      || !['huya.com', 'www.huya.com', 'm.huya.com'].includes(url.hostname.toLowerCase())) return null
    const room = url.pathname.replace(/^\//, '').replace(/\/$/, '')
    return ROOM.test(room) ? room : null
  } catch { return null }
}

/** Scan one bounded JSON value, rather than evaluating the surrounding player script. */
export function jsonAfter(page: string, marker: RegExp, max: number): unknown {
  const match = marker.exec(page)
  if (!match) return undefined
  const start = match.index + match[0].length
  const stack: string[] = []
  let quoted = false
  let escaped = false
  for (let i = start; i < page.length && i - start <= max; i++) {
    const char = page[i]!
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']')
      if (stack.length > 32) return undefined
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return undefined
      if (stack.length === 0) {
        try { return JSON.parse(page.slice(start, i + 1)) as unknown } catch { return undefined }
      }
    } else if (stack.length === 0 && !/\s/.test(char)) return undefined
  }
  return undefined
}

function roomId(value: unknown): string | null {
  if (integer(value, Number.MAX_SAFE_INTEGER) && value > 0) return String(value)
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? value : null
}

function uid(value: unknown): bigint | null {
  if (value === undefined) return 0n
  if (integer(value, Number.MAX_SAFE_INTEGER)) return BigInt(value)
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed <= 0xffff_ffff_ffff_ffffn ? parsed : null
}

/** Decode basic HTML entities on already-parsed strings, never before JSON.parse. */
export function decodeHuyaHtmlEntities(value: string): string {
  return value
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

/**
 * Parse a bounded JSON literal from Huya HTML without corrupting quoted titles.
 * Try the untouched raw page first (valid <script> JSON where titles may contain `&quot;`);
 * fall back to HTML-unescaped parsing only when the outer JSON delimiters themselves are HTML-escaped.
 */
export function parseHuyaJson(rawPage: string, marker: RegExp, max: number): unknown {
  const direct = jsonAfter(rawPage, marker, max)
  if (direct !== undefined) return direct
  const match = marker.exec(rawPage)
  if (!match) return undefined
  const tail = rawPage.slice(match.index + match[0].length, match.index + match[0].length + max * 2)
  if (!/^\s*(?:\{|\[)\s*(?:&quot;|&#34;|&#x22;)/i.test(tail)) return undefined
  const unescaped = rawPage.slice(match.index, match.index + match[0].length + max * 2)
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
  return jsonAfter(unescaped, marker, max)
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

// The original bitrate remains the stable menu id; HEVC may have a different CDN ratio.
type HuyaQuality = Omit<QualityOption, 'videoCodec'> & { videoCodec?: 'hevc'; hevcRatio?: number }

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

/** True when a Huya quality is explicitly marked VIP/paid. */
export function isHuyaVipQuality(option: Pick<QualityOption, 'label' | 'vip'>): boolean {
  return Boolean(option.vip || HUYA_VIP_LABEL.test(option.label))
}

/** True when a Huya quality is 4K/2160p or marked VIP/paid and should be skipped by conservative auto-selection and fallback. */
export function isHuyaRestrictedQuality(option: Pick<QualityOption, 'label' | 'height' | 'vip'>): boolean {
  return Boolean(isHuyaVipQuality(option) || (option.height !== undefined && option.height >= 2160) || HUYA_4K_LABEL.test(option.label))
}

function huyaClarityTier(option: Pick<QualityOption, 'id' | 'label' | 'height'>, prioritizeHigherRes = false): number {
  if (prioritizeHigherRes) {
    if ((option.height !== undefined && option.height >= 2160) || HUYA_4K_LABEL.test(option.label)) return 7
    if ((option.height !== undefined && option.height >= 1440) || /2k/i.test(option.label)) return 6
  } else if (option.height !== undefined && option.height >= 1440) {
    return 5
  }
  const rate = Number(option.id)
  if (!Number.isFinite(rate) || rate < 0) return 0
  // Original bitrate (0) and high-bitrate tiers (>= 8M / 2K) outrank 4M/2M/500K so
  // auto-selection never drops to 4M AVC when a tournament room moves top tiers to HEVC.
  if (rate === 0 || rate >= 8000) return 5
  if (rate > 4000) return 4
  if (rate > 2000) return 3
  if (rate > 1000) return 2
  return 1
}

function huyaCodecRank(option: Pick<QualityOption, 'videoCodec' | 'hdr'>): number {
  if (option.videoCodec !== 'hevc') return 3
  return option.hdr ? 1 : 2
}

/**
 * Rank Huya qualities for automatic selection and 401/403 fallback:
 * skip VIP (and 4K/2160p unless `allow4k` is true) first; within primary tiers rank by
 * clarity/bitrate band first (when `preferHigherRes`: 4K > 2K > original `0` / >=8M; conservatively:
 * original `0` and >=8M share tier 5 so AVC/SDR outranks HDR HEVC), preferring
 * AVC > SDR HEVC > HDR HEVC only within the same clarity tier, and preserving
 * Huya's advertised bitrate order on ties.
 */
export function orderHuyaFallbackQualities<T extends QualityOption>(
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
    const item = record(raw)
    const rate = item.iBitRate
    if (!integer(rate, 1_000_000) || (item.iCodecType !== undefined && item.iCodecType !== 0 && item.iCodecType !== 1)) continue
    const label = text(item.sDisplayName, 80).trim() || (rate === 0 ? '原画' : '未知画质')
    // Huya can advertise SDR 2K (2K / 2K SDR / SDR2K) as HEVC while serving the same ratio on its AVC stream.
    const hevc = item.iCodecType === 1 && !(rate > 0 && /^(?:2k(?:\s*sdr)?|sdr\s*2k)$/i.test(label))
    const hdr = hevc && /hdr/i.test(label)
    const vip = isHuyaVipItem(item, label)
    const height = HUYA_4K_LABEL.test(label) ? 2160 : undefined
    const option: HuyaQuality = { id: String(rate), label }
    if (height !== undefined) option.height = height
    if (vip) option.vip = true
    if (hevc) {
      option.videoCodec = 'hevc'
      option.hevcRatio = rate > 0 && integer(item.iHEVCBitRate, 1_000_000) && item.iHEVCBitRate > 0 ? item.iHEVCBitRate : rate
      if (hdr) option.hdr = true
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

type Line = { cdn: string; priority: number; name: string; base: string; antiCode: string; presenter: bigint }
type PageResult = { ok: true; room: string; lines: Line[]; qualities: HuyaQuality[]; streamerName?: string } | Extract<ResolveResult, { ok: false }>

/** Normalize a Huya media URL or base+stream into a CDN-tag-independent endpoint key. */
export function normalizeHuyaEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const normalizedPath = parsed.pathname.replace(/\/{2,}/g, '/')
    return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${normalizedPath}`
  } catch {
    return rawUrl
  }
}

function huyaLineEndpoint(line: Pick<Line, 'base' | 'name'>): string {
  return normalizeHuyaEndpoint(`${line.base.replace(/\/+$/, '')}/${line.name}.flv`)
}

function mediaUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 32_768 || /[\x00-\x20\x7f]/.test(value)) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || localMediaHost(url.hostname)) return null
    // Preserve the established HTTPS preference for Huya's default CDN origins only.
    if (!url.port && /(^|\.)huya\.com$/i.test(url.hostname)) url.protocol = 'https:'
    return url
  } catch { return null }
}

export type HuyaLiveSummary = { room: string; nickname: string; title: string }
export type HuyaRoomStatus =
  | { live: true; room: string; nickname: string; title: string }
  | { live: false; room: string | null; nickname: string; title: string }

/** Lightweight room status & title parser distinguishing live, offline/replay and unreadable pages. */
export function parseHuyaRoomStatus(rawPage: string, inputRoom: string): HuyaRoomStatus | null {
  if (typeof rawPage !== 'string' || rawPage.length > MAX_PAGE) return null
  if (rawPage.includes('找不到这个主播') || /正在整改中|房间已被封禁|主播已被封禁/.test(rawPage)) {
    return { live: false, room: null, nickname: '', title: '' }
  }
  const room = record(parseHuyaJson(rawPage, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  if (room.state !== 'ON' && room.state !== 'OFF' && room.state !== 'REPLAY') return null
  const canonical = roomId(room.profileRoom) ?? (/^[1-9]\d{0,15}$/.test(inputRoom) ? inputRoom : null)
  const stream = record(parseHuyaJson(rawPage, /\bstream\s*:\s*/, 1_048_576))
  const data = Array.isArray(stream.data) && stream.data.length <= 100 ? record(stream.data[0]) : {}
  const live = record(data.gameLiveInfo)
  const nickname = decodeHuyaHtmlEntities(text(live.nick, 120) || text(room.nick, 120)).trim()
  const title = decodeHuyaHtmlEntities(text(live.introduction, 300) || text(room.introduction, 300) || text(live.roomName, 300)).trim()
  const isReplay = room.state === 'REPLAY' || room.isReplay === true
    || replayTitle(room.introduction) || replayTitle(live.introduction) || replayTitle(live.roomName)
  if (room.state !== 'ON' || isReplay) return { live: false, room: canonical, nickname, title }
  if (!canonical) return null
  return { live: true, room: canonical, nickname, title }
}

/** Lightweight live status & title summary for matching tournament stages without exposing stream tokens. */
export function parseHuyaLiveSummary(rawPage: string, inputRoom: string): HuyaLiveSummary | null {
  const status = parseHuyaRoomStatus(rawPage, inputRoom)
  return status?.live ? { room: status.room, nickname: status.nickname, title: status.title } : null
}

/** Page fixtures are reduced and anonymized; raw pages/tokens must never be logged. */
export function parseHuyaPage(rawPage: string, inputRoom: string): PageResult {
  if (typeof rawPage !== 'string' || rawPage.length > MAX_PAGE) return failure('upstream-error', '虎牙房间页面过大或格式无效', MANUAL_URL_HINT)
  if (rawPage.includes('找不到这个主播')) return failure('room-not-found', '虎牙房间不存在', '请检查房间号或复制主播的房间链接')
  if (/正在整改中|房间已被封禁|主播已被封禁/.test(rawPage)) return { ok: false, failure: { code: 'restricted', reason: 'room-banned', message: '虎牙房间正在整改或受到访问限制', hint: '请在虎牙官网确认房间状态后重试' } }
  const room = record(parseHuyaJson(rawPage, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  if (room.state !== 'ON' && room.state !== 'OFF' && room.state !== 'REPLAY') return failure('upstream-error', '无法读取虎牙开播状态', MANUAL_URL_HINT)
  if (room.state === 'OFF' || room.state === 'REPLAY' || room.isReplay === true || replayTitle(room.introduction)) return failure('not-live', '虎牙房间未开播或正在播放回放', '请等待主播开播后重新载入')
  const canonical = roomId(room.profileRoom) ?? (/^[1-9]\d{0,15}$/.test(inputRoom) ? inputRoom : null)
  if (!canonical) return failure('room-not-found', '无法确认虎牙直播间', '请复制虎牙官网的数字房间链接后重试')
  const stream = record(parseHuyaJson(rawPage, /\bstream\s*:\s*/, 1_048_576))
  const data = Array.isArray(stream.data) && stream.data.length <= 100 ? record(stream.data[0]) : {}
  const live = record(data.gameLiveInfo)
  const profile = record(parseHuyaJson(rawPage, /\bTT_PROFILE_INFO\s*=\s*/, 65_536))
  const streamerName = sanitizeStreamerName(
    decodeHuyaHtmlEntities(text(live.nick, 120) || text(profile.nick, 120) || text(room.nick, 120)),
  )
  if (replayTitle(live.introduction) || replayTitle(live.roomName)) return failure('not-live', '虎牙房间当前正在播放回放或重播', '请切换到正在直播的房间')
  const qualities = parseHuyaQualities(stream.vMultiStreamInfo)
  const lines = Array.isArray(data.gameStreamInfoList) && data.gameStreamInfoList.length <= 100 ? data.gameStreamInfoList.flatMap((raw): Line[] => {
    const line = record(raw)
    const cdn = text(line.sCdnType, 16).toUpperCase()
    const name = text(line.sStreamName, 256)
    const base = mediaUrl(line.sFlvUrl)
    const presenter = uid(line.lPresenterUid)
    if (!/^[A-Z0-9_-]{1,16}$/.test(cdn) || ['HY', 'HUYA', 'HYZJ'].includes(cdn) || !STREAM.test(name)
      || !priorityRate(line.iWebPriorityRate) || line.sFlvUrlSuffix !== 'flv' || !base || base.search || presenter === null) return []
    return [{ cdn, name, priority: line.iWebPriorityRate, base: base.href.replace(/\/+$/, ''), antiCode: text(line.sFlvAntiCode, MAX_TOKEN), presenter }]
  }).sort((a, b) => (a.priority < 0 ? 1 : 0) - (b.priority < 0 ? 1 : 0) || b.priority - a.priority) : []
  return { ok: true, room: canonical, lines, qualities, ...(streamerName ? { streamerName } : {}) }
}

/** Rotate only the low 32-bit word left by 8; preserve the upper word exactly. */
export function rotateHuyaUid(value: bigint): bigint {
  const low = value & 0xffff_ffffn
  return (value & 0xffff_ffff_0000_0000n) | (((low << 8n) | (low >> 24n)) & 0xffff_ffffn)
}

/** Fixed clock and RNG are test seams. BigInt avoids losing bits in 64-bit UIDs. */
export function buildHuyaAuth(streamName: string, token: string, presenterUid: bigint,
  options: { now?: () => number; random?: () => number } = {}): string | null {
  if (!STREAM.test(streamName) || !text(token, MAX_TOKEN) || presenterUid < 0n || presenterUid > 0xffff_ffff_ffff_ffffn) return null
  const params = new URLSearchParams(token.replace(/&amp;/g, '&'))
  if (params.size > 64 || new Set(params.keys()).size !== params.size) return null
  const ctype = params.get('ctype') ?? 'huya_live'
  const t = params.get('t') ?? '100'
  const fs = params.get('fs') ?? 'bgct'
  let fm = params.get('fm') ?? ''
  try { fm = decodeURIComponent(fm) } catch { return null }
  if (!/^[A-Za-z0-9+/]{1,4096}={0,2}$/.test(fm) || !/^[A-Za-z0-9_-]{1,80}$/.test(ctype)
    || !/^\d{1,4}$/.test(t) || !/^[A-Za-z0-9_-]{1,80}$/.test(fs)) return null
  let prefix: string
  try { prefix = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(fm, 'base64')).split('_')[0]! } catch { return null }
  if (!/^[A-Za-z0-9-]{1,256}$/.test(prefix)) return null
  const now = (options.now ?? Date.now)()
  if (!integer(now, Number.MAX_SAFE_INTEGER)) return null
  const rng = options.random ?? random
  const sample = () => { const value = rng(); if (!Number.isFinite(value) || value < 0 || value >= 1) throw new Error('Invalid RNG'); return value }
  let user = presenterUid
  if (user === 0n) user = sample() < 0.5 ? 12_340_000n + BigInt(Math.floor(sample() * 10_000)) : 1_400_000_000_000n + BigInt(Math.floor(sample() * 10_000_000))
  const seqid = user + BigInt(now)
  let wsTime = params.get('wsTime') ?? ''
  if (!/^[a-f0-9]{1,12}$/i.test(wsTime)) return null
  if (BigInt(`0x${wsTime}`) < BigInt(Math.floor(now / 1000) + 1200)) wsTime = (Math.floor(now / 1000) + 86400).toString(16)
  const converted = rotateHuyaUid(user)
  const secret = md5(`${prefix}_${t === '103' ? user : converted}_${streamName}_${md5(`${seqid}|${ctype}|${t}`)}_${wsTime}`)
  const result = new URLSearchParams({ wsSecret: secret, wsTime, seqid: String(seqid), ctype, ver: '1', fs, fm, t })
  if (t === '103') {
    const ct = Math.floor((Number.parseInt(wsTime, 16) + sample()) * 1000)
    result.set('uid', String(user))
    result.set('uuid', String(Math.floor(((ct % 10_000_000_000 + sample()) * 1000) % 0xffff_ffff)))
  } else result.set('u', String(converted))
  return result.toString()
}

function resolved(
  room: string,
  url: URL,
  qualities: HuyaQuality[],
  quality: string,
  deps: ResolverDeps,
  cdnLineCount = 1,
  videoCodec?: 'hevc',
  streamerName?: string,
  displayRoom?: string,
): ResolveResult {
  const effectiveDisplay = displayRoom && displayRoom !== room ? displayRoom : undefined
  const streamLabel = formatPlatformDisplayName('虎牙', streamerName, effectiveDisplay ?? room) ?? `虎牙 ${room}`
  // Never include raw titles, tokens, headers or extractor output in public metadata.
  return { ok: true, stream: {
    platform: 'huya', url: deps.proxify(url.href), kind: 'progressive', inputContainer: 'flv',
    mediaAccess: mediaChild(mediaEntry(REFERER)),
    cdnLineCount: Math.max(1, cdnLineCount),
    label: streamLabel,
    ...(streamerName ? { streamerName } : {}),
    ...(effectiveDisplay ? { displayRoom: effectiveDisplay } : {}),
    channel: room, sourceRoom: room,
    requiresProxy: true, headers: { ...HEADERS }, qualities: qualities.map(({ hevcRatio: _ratio, ...option }) => option), quality,
    ...(videoCodec ? { videoCodec } : {}),
    notes: [],
  } }
}

/** yt-dlp is the last extractor fallback, never a media probe or a login path. */
async function fallback(room: string, qualities: HuyaQuality[], deps: ResolverDeps, quality: HuyaQuality, streamerName?: string, displayRoom?: string): Promise<ResolveResult> {
  if (!deps.runYtDlp) return failure('needs-manual-url', '暂时无法获取虎牙直播，请重试', MANUAL_URL_HINT)
  let data: Record<string, unknown>
  try { data = record(await deps.runYtDlp(`${REFERER}${room}`)) }
  catch (error) {
    if (error instanceof StreamFailureError) throw error
    const message = error instanceof Error ? error.message : ''
    if (/offline|not.live|未开播/i.test(message)) return failure('not-live', '虎牙房间当前未开播', '请等待主播开播后重新载入', error)
    if (/login|sign.in|forbidden|restricted|geo.restrict|登录|封禁|整改/i.test(message)) return failure('restricted', '虎牙限制了该房间或画质的访问', '请在虎牙官网确认是否可播放', error)
    return failure('upstream-error', '暂时无法获取虎牙直播', MANUAL_URL_HINT, error)
  }
  // Some Huya extractor versions omit live/codec fields; the page already confirmed ON.
  if (data.is_live === false || (typeof data.live_status === 'string' && data.live_status !== 'is_live') || replayTitle(data.title)) return failure('not-live', '虎牙房间当前不是直播', MANUAL_URL_HINT)
  const candidates = Array.isArray(data.formats) && data.formats.length <= 1000 ? data.formats : []
  for (const raw of candidates) {
    const item = record(raw)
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
    // Original quality omits ratio; some CDN lines reject an explicit ratio=0.
    if (rate === '0') url.searchParams.delete('ratio')
    return resolved(room, url, qualities.length ? qualities : [quality], quality.id, deps, 1, quality.videoCodec, streamerName, displayRoom)
  }
  return failure('needs-manual-url', '虎牙未返回所选画质的播放地址', '请重新载入并选择可用画质，或使用视频直链')
}

export async function resolveHuya(input: string, deps: ResolverDeps): Promise<ResolveResult> {
  const inputRoom = parseHuyaRoom(input)
  if (!inputRoom) return failure('unsupported-url', '无法识别虎牙房间号', '支持 huya.com/数字或字符串房间号，也可选择虎牙后输入房间号')
  const requestedQuality = deps.quality === 'auto' ? undefined : deps.quality
  if (requestedQuality !== undefined && (!/^\d{1,7}$/.test(requestedQuality) || Number(requestedQuality) > 1_000_000)) return failure('unsupported-url', '所选画质无效', '请从清晰度菜单重新选择')
  let page: PageResult
  try {
    const readRoomPage = async (room: string) => {
      const requestUrl = `${REFERER}${room}`
      const cookie = await deps.cookieHeader?.('huya', requestUrl)
      return await deps.fetchText(requestUrl, { headers: { ...HEADERS, ...(cookie ? { Cookie: cookie } : {}) } })
    }
    page = parseHuyaPage(await readRoomPage(inputRoom), inputRoom)
    const firstStreamerName = page.ok ? page.streamerName : undefined
    if (page.ok && !/^\d+$/.test(inputRoom)) {
      const canonicalPage = parseHuyaPage(await readRoomPage(page.room), page.room)
      page = canonicalPage.ok && !canonicalPage.streamerName && firstStreamerName
        ? { ...canonicalPage, streamerName: firstStreamerName }
        : canonicalPage
    }
  } catch (error) { if (error instanceof StreamFailureError) throw error; return failure('upstream-error', '请求虎牙房间页面失败', MANUAL_URL_HINT, error) }
  if (!page.ok) return page
  const displayRoom = inputRoom !== page.room ? inputRoom : undefined
  const allow4k = deps.preferHighestQuality === true && !deps.compactStream
  const selected = requestedQuality === undefined
    ? orderHuyaFallbackQualities(
        page.qualities,
        undefined,
        true,
        allow4k,
        allow4k,
        deps.compactStream === true,
      )[0]
    : page.qualities.find(option => option.id === requestedQuality)
  if (page.qualities.length && !selected) {
    return {
      ok: false,
      failure: {
        code: 'unsupported-url',
        message: '虎牙当前不提供所选画质',
        hint: '请重新载入并选择可用画质',
        availableQualities: page.qualities.map(({ hevcRatio: _ratio, ...option }) => option),
      },
    }
  }
  const id = requestedQuality ?? '0'
  const quality = selected ?? { id, label: id === '0' ? '原画' : '未知画质' }
  const codec = quality.videoCodec === 'hevc' ? '265' : '264'
  const rate = String(quality.hevcRatio ?? quality.id)
  const targetAttempt = typeof deps.lineAttempt === 'number' && Number.isSafeInteger(deps.lineAttempt) && deps.lineAttempt > 0
    ? deps.lineAttempt : 0
  // Deduplicate by actual normalized media endpoint (base + stream name) rather than CDN tag
  // so two tags pointing at the same upstream endpoint never waste retry budget twice.
  const distinctLines: Line[] = []
  const indexByEndpoint = new Map<string, number>()
  for (const line of page.lines) {
    const key = huyaLineEndpoint(line)
    const existingIndex = indexByEndpoint.get(key)
    if (existingIndex !== undefined) {
      const existing = distinctLines[existingIndex]!
      if (!buildHuyaAuth(existing.name, existing.antiCode, existing.presenter, { now: deps.now })
        && buildHuyaAuth(line.name, line.antiCode, line.presenter, { now: deps.now })) {
        distinctLines[existingIndex] = line
      }
      continue
    }
    indexByEndpoint.set(key, distinctLines.length)
    distinctLines.push(line)
  }
  const signLine = async (line: Line): Promise<{ auth: string; viaWup: boolean } | null> => {
    try {
      if (deps.fetchBytes) {
        const token = decodeHuyaTokenResponse(await deps.fetchBytes('https://wup.huya.com', {
          method: 'POST', headers: { ...HEADERS, 'Content-Type': 'application/octet-stream' }, body: encodeHuyaTokenRequest(line.name),
        }))
        if (token) {
          const auth = buildHuyaAuth(line.name, token, line.presenter, { now: deps.now })
          if (auth) return { auth, viaWup: true }
        }
      }
    } catch { /* Invalid/unavailable WUP tokens fall back without exposing upstream details. */ }
    const auth = buildHuyaAuth(line.name, line.antiCode, line.presenter, { now: deps.now })
    return auth ? { auth, viaWup: false } : null
  }
  const hasWup = Boolean(deps.fetchBytes)
  const countRemainingPotential = (lines: readonly Line[], afterIndex: number): number => {
    let count = 0
    for (let rest = afterIndex + 1; rest < lines.length; rest++) {
      const candidate = lines[rest]!
      if (hasWup || buildHuyaAuth(candidate.name, candidate.antiCode, candidate.presenter, { now: deps.now })) count++
    }
    return count
  }

  if (deps.excludeEndpoints?.size) {
    const untried = distinctLines.filter(line => !deps.excludeEndpoints!.has(huyaLineEndpoint(line)))
    for (let index = 0; index < untried.length; index++) {
      const line = untried[index]!
      const signed = await signLine(line)
      if (!signed) continue
      const total = deps.excludeEndpoints.size + 1 + countRemainingPotential(untried, index)
      const url = new URL(`${line.base.replace(/\/+$/, '')}/${line.name}.flv?${signed.auth}&codec=${codec}${rate === '0' ? '' : `&ratio=${rate}`}`)
      return resolved(page.room, url, page.qualities, quality.id, deps, total, quality.videoCodec, page.streamerName, displayRoom)
    }
    return {
      ok: false,
      failure: {
        code: 'needs-manual-url',
        reason: 'huya-no-untried-cdn',
        message: '虎牙当前画质暂无其他可用线路',
        hint: MANUAL_URL_HINT,
      },
    }
  }

  const signable: Array<{ line: Line; auth?: string }> = []
  for (let index = 0; index < distinctLines.length; index++) {
    const line = distinctLines[index]!
    const localAuth = buildHuyaAuth(line.name, line.antiCode, line.presenter, { now: deps.now })
    if (signable.length < targetAttempt) {
      // Skipping earlier signable lines: avoid redundant WUP calls when local antiCode already proves signability.
      if (localAuth) {
        signable.push({ line })
        continue
      }
      const wupSigned = hasWup ? await signLine(line) : null
      if (wupSigned) signable.push({ line, auth: wupSigned.auth })
      continue
    }
    const signed = await signLine(line)
    if (!signed) continue
    signable.push({ line, auth: signed.auth })
    const remainingSignable = countRemainingPotential(distinctLines, index)
    const url = new URL(`${line.base.replace(/\/+$/, '')}/${line.name}.flv?${signed.auth}&codec=${codec}${rate === '0' ? '' : `&ratio=${rate}`}`)
    return resolved(page.room, url, page.qualities, quality.id, deps, signable.length + remainingSignable, quality.videoCodec, page.streamerName, displayRoom)
  }
  if (signable.length > 0) {
    const chosen = signable[targetAttempt % signable.length]!
    const auth = chosen.auth ?? (await signLine(chosen.line))?.auth
    if (auth) {
      const url = new URL(`${chosen.line.base.replace(/\/+$/, '')}/${chosen.line.name}.flv?${auth}&codec=${codec}${rate === '0' ? '' : `&ratio=${rate}`}`)
      return resolved(page.room, url, page.qualities, quality.id, deps, signable.length, quality.videoCodec, page.streamerName, displayRoom)
    }
  }
  return fallback(page.room, page.qualities, deps, quality, page.streamerName, displayRoom)
}
