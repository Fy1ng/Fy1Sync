/**
 * Self-contained Bilibili validators, metadata sanitizers, cookie/color utilities,
 * and room-input parsers. Zero imports from host `server/`, `electron/`, or `src/`.
 */

export const BILIBILI_REFERER = 'https://live.bilibili.com/'
export const BILIBILI_ORIGIN = 'https://live.bilibili.com'
export const BILIBILI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
export const BILIBILI_SEND_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export const BILIBILI_DEFAULT_COLOR = 0xffffff
export const BILIBILI_MESSAGE_DEFAULT_LIMIT = 20
export const BILIBILI_MESSAGE_HARD_LIMIT = 500
export const BILIBILI_SEND_COOLDOWN_MS = 5_000

const MAX_COOKIE_HEADER_LENGTH = 4 * 1024 * 1024
const MAX_OUTBOUND_COOKIE_HEADER_BYTES = 8_192
const EMOTE_UNIQUE_RE = /^[A-Za-z0-9]+[_:][A-Za-z0-9_:-]*(?:\[[^\x00-\x20\x7f-\x9f[\];'"&=/\\<>]{1,64}\])?$/u
const UNSAFE_NAME_RE =
  /:\/\/|\/\/[^\s]|\\|(?:^|[\s?&;])(?:token|sig|wsSecret|cookie|authorization)\s*[:=]|(?:^|\s)bearer\s+[A-Za-z0-9._~+/-]{8,}/i

const PRIORITY_OUTBOUND_COOKIES = [
  'SESSDATA',
  'DedeUserID',
  'DedeUserID__ckMd5',
  'bili_jct',
  'buvid3',
  'buvid4',
  'buvid_fp',
  'b_nut',
  '_uuid',
  'LIVE_BUVID',
  'sid',
  'bili_ticket',
] as const

export interface BilibiliEmote {
  text: string
  url: string
}

export interface BilibiliSuperChat {
  id: string
  price: number
  duration: number
  endsAt?: number
  background: string
  color: string
}

export interface BilibiliSender {
  admin?: boolean
  gloryLevel?: number
  siteLevel?: number
  guardLevel?: 0 | 1 | 2 | 3
  medal?: {
    name: string
    level: number
    anchorUid?: string
    anchorName?: string
    worn?: boolean
  }
}

export interface BilibiliGift {
  id?: string
  name: string
  quantity?: number
  payment: 'paid' | 'free' | 'unknown'
  fromBag?: boolean
  comboId?: string
  comboTotal?: number
}

export interface BilibiliMetadata {
  bilibiliUid?: string
  bilibiliDmid?: string
  emotes?: BilibiliEmote[]
  bilibiliEmoteKind?: 'inline' | 'image'
  superChat?: BilibiliSuperChat
  bilibiliSender?: BilibiliSender
  bilibiliGift?: BilibiliGift
}

export interface BilibiliMessageReply {
  mid: string
  dmid: string
}

export interface BilibiliDanmakuColorOption {
  value: number
  name: string
  hex: string
  unlocked: boolean
  group?: string
  hint?: string
}

export interface BilibiliDanmakuColorPalette {
  platform: 'bilibili'
  room: string
  verified: boolean
  defaultColor: number
  activeColor?: number
  options: BilibiliDanmakuColorOption[]
  notice?: string
  checkedAt: number
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function bilibiliRoomNumber(raw: unknown): string | undefined {
  const value = typeof raw === 'string' ? raw : Number.isSafeInteger(raw) ? String(raw) : ''
  return /^[1-9]\d{0,11}$/.test(value) ? value : undefined
}

export function bilibiliId(raw: unknown): string | undefined {
  const value = typeof raw === 'string' ? raw : Number.isSafeInteger(raw) ? String(raw) : ''
  return /^[1-9]\d{0,19}$/.test(value) ? value : undefined
}

type JsonReviverContext = { source?: string }

/**
 * Parse JSON while preserving integers outside `Number.MAX_SAFE_INTEGER` (such as 64-bit Bilibili UIDs)
 * as exact decimal strings before IEEE-754 rounding discards low digits.
 */
export function parseJsonPreservingUnsafeIntegers(rawText: string): unknown {
  return (JSON.parse as (
    text: string,
    reviver: (key: string, value: unknown, context?: JsonReviverContext) => unknown,
  ) => unknown)(
    rawText,
    (_key, value, context) => {
      if (
        typeof value === 'number'
        && !Number.isSafeInteger(value)
        && typeof context?.source === 'string'
        && /^-?\d{16,20}$/.test(context.source)
      ) {
        return context.source
      }
      return value
    },
  )
}

export function bilibiliCount(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined
}

export function bilibiliFlag(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true
  if (value === false || value === 0) return false
  return undefined
}

export function bilibiliText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, max)
  return text.trim() ? text : undefined
}

export function bilibiliImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
    if (
      !['http:', 'https:'].includes(url.protocol)
      || !/^[a-z0-9-]+\.hdslb\.com$/.test(url.hostname)
      || url.port
      || url.username
      || url.password
      || !url.pathname.startsWith('/bfs/')
      || url.hash
    ) {
      return null
    }
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

export function bilibiliMediaImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 2048)
  if (!cleaned) return null
  try {
    const url = new URL(cleaned.startsWith('//') ? `https:${cleaned}` : cleaned)
    if (
      !['http:', 'https:'].includes(url.protocol)
      || url.username
      || url.password
      || url.port
      || !/(?:^|\.)hdslb\.com$/i.test(url.hostname)
    ) {
      return null
    }
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

function copySender(raw: BilibiliSender): BilibiliSender | undefined {
  const name = bilibiliText(raw.medal?.name, 80)
  const level = bilibiliCount(raw.medal?.level, 1000)
  const guard = bilibiliCount(raw.guardLevel, 3) as BilibiliSender['guardLevel']
  const sender: BilibiliSender = {
    admin: bilibiliFlag(raw.admin),
    gloryLevel: bilibiliCount(raw.gloryLevel, 1000),
    siteLevel: bilibiliCount(raw.siteLevel, 1000),
    guardLevel: guard,
    medal: name && level
      ? {
          name,
          level,
          anchorUid: bilibiliId(raw.medal?.anchorUid),
          anchorName: bilibiliText(raw.medal?.anchorName, 128),
          worn: bilibiliFlag(raw.medal?.worn),
        }
      : undefined,
  }
  return Object.values(sender).some(value => value !== undefined) ? sender : undefined
}

export function copyBilibiliMetadata(raw: BilibiliMetadata): BilibiliMetadata {
  const result: BilibiliMetadata = {}
  const uid = bilibiliId(raw.bilibiliUid)
  if (uid) result.bilibiliUid = uid
  const dmid = bilibiliText(raw.bilibiliDmid, 80)?.trim()
  if (dmid && /^[A-Za-z0-9_-]{1,80}$/.test(dmid)) result.bilibiliDmid = dmid
  if (Array.isArray(raw.emotes)) {
    const emotes = raw.emotes.slice(0, 32).flatMap(emote => {
      const url = bilibiliImageUrl(emote?.url)
      return url && typeof emote.text === 'string' && emote.text.length > 0 && emote.text.length <= 100
        ? [{ text: emote.text, url }]
        : []
    })
    if (emotes.length) {
      result.emotes = emotes
      result.bilibiliEmoteKind = raw.bilibiliEmoteKind === 'image' ? 'image' : 'inline'
    }
  }
  const sc = raw.superChat
  const scId = bilibiliId(sc?.id)
  if (
    sc
    && scId
    && Number.isFinite(sc.price)
    && sc.price > 0
    && sc.price <= 1e8
    && Number.isFinite(sc.duration)
    && sc.duration > 0
    && sc.duration <= 86_400
  ) {
    result.superChat = {
      id: scId,
      price: sc.price,
      duration: sc.duration,
      endsAt: bilibiliCount(sc.endsAt),
      background: /^#[a-f\d]{6}$/i.test(sc.background) ? sc.background : '#1565c0',
      color: /^#[a-f\d]{6}$/i.test(sc.color) ? sc.color : '#ffffff',
    }
  }
  if (raw.bilibiliSender) {
    const sender = copySender(raw.bilibiliSender)
    if (sender) result.bilibiliSender = sender
  }
  const gift = raw.bilibiliGift
  const giftName = bilibiliText(gift?.name, 128)
  if (gift && giftName) {
    result.bilibiliGift = {
      id: bilibiliId(gift.id),
      name: giftName,
      quantity: bilibiliCount(gift.quantity) || undefined,
      payment: gift.payment === 'paid' || gift.payment === 'free' ? gift.payment : 'unknown',
      fromBag: bilibiliFlag(gift.fromBag),
      comboId: bilibiliText(gift.comboId, 128),
      comboTotal: bilibiliCount(gift.comboTotal) || undefined,
    }
  }
  return result
}

export function sanitizeStreamerName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned || UNSAFE_NAME_RE.test(cleaned)) return undefined
  return cleaned.slice(0, 80)
}

export function sanitizeDisplayRoom(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 && raw <= 999_999_999_999 ? String(raw) : undefined
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  if (/^[1-9]\d{0,19}$/.test(trimmed) || /^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return trimmed
  return undefined
}

export function formatPlatformDisplayName(
  platformLabel: string,
  streamerName?: string,
  displayRoom?: string,
): string | null {
  const name = sanitizeStreamerName(streamerName)
  if (name) {
    if (!platformLabel || name.toLowerCase().startsWith(platformLabel.toLowerCase())) return name
    return `${platformLabel} ${name}`
  }
  const room = sanitizeDisplayRoom(displayRoom)
  if (room) {
    return platformLabel ? `${platformLabel} ${room}` : room
  }
  return null
}

export function parseBilibiliRoom(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null
  if (/^\d{1,12}$/.test(trimmed)) return trimmed

  const prefixed = /^(?:b|bili|bilibili|b站|哔哩哔哩)\s*[:：]\s*([1-9]\d{0,11})$/i.exec(trimmed)
  if (prefixed) return prefixed[1]!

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

/**
 * Matches explicit Bilibili URLs (`live.bilibili.com/...`) or explicit prefixes (`bilibili:7777`).
 * Bare numeric room IDs are NOT matched here so bare numeric Douyu room IDs remain untouched.
 */
export function matchBilibiliInput(input: string): {
  matched: boolean
  roomId?: string
  canonicalUrl?: string
  label?: string
} | null {
  const trimmed = input.trim()
  if (!trimmed || /^\d+$/.test(trimmed)) return null
  const roomId = parseBilibiliRoom(trimmed)
  if (!roomId) return null
  return {
    matched: true,
    roomId,
    canonicalUrl: `https://live.bilibili.com/${roomId}`,
    label: '哔哩哔哩',
  }
}

export function isLocalMediaHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!lower) return true
  if (
    lower === 'localhost'
    || lower.endsWith('.localhost')
    || lower.endsWith('.local')
    || lower.endsWith('.internal')
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (lower.includes(':')) {
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (lower.startsWith('::ffff:')) {
      return isLocalMediaHost(lower.slice(7))
    }
  }
  return false
}

export function isValidRgb24Color(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff
}

export function rgbIntToHex(value: number): string {
  const clamped = Number.isInteger(value) && value >= 0 && value <= 0xffffff ? value : 0xffffff
  return `#${clamped.toString(16).padStart(6, '0')}`
}

export function buildDefaultBilibiliColorPalette(
  room: string,
  options: { notice?: string; checkedAt?: number } = {},
): BilibiliDanmakuColorPalette {
  return {
    platform: 'bilibili',
    room,
    verified: false,
    defaultColor: BILIBILI_DEFAULT_COLOR,
    activeColor: BILIBILI_DEFAULT_COLOR,
    options: [
      {
        value: BILIBILI_DEFAULT_COLOR,
        name: '默认白色',
        hex: '#ffffff',
        unlocked: true,
        group: '基础',
      },
    ],
    ...(options.notice ? { notice: options.notice } : {}),
    checkedAt: options.checkedAt ?? Date.now(),
  }
}

export function bilibiliMessageCodePointLength(text: string): number {
  return [...text].length
}

export function bilibiliMessageText(value: unknown, maxLength?: number): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)) return null
  const text = value.trim()
  const count = bilibiliMessageCodePointLength(text)
  if (count === 0 || count > BILIBILI_MESSAGE_HARD_LIMIT) return null
  if (maxLength !== undefined && Number.isSafeInteger(maxLength) && maxLength > 0 && count > maxLength) return null
  return text
}

export function bilibiliEmoteUnique(value: unknown): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(value)) return null
  const text = value.trim()
  if (text.length < 3 || text.length > 128 || !EMOTE_UNIQUE_RE.test(text)) return null
  const suffix = text.replace(/^[A-Za-z0-9]+[_:]/, '')
  return suffix.length > 0 ? text : null
}

export function bilibiliMessageRoom(value: unknown): value is string {
  return typeof value === 'string' && /^bilibili:[1-9]\d{0,11}$/.test(value)
}

export function bilibiliMessageColor(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  return isValidRgb24Color(value) ? value : null
}

export function bilibiliMessageReply(value: unknown): BilibiliMessageReply | null | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  const keys = Object.keys(candidate)
  if (keys.length !== 2 || !Object.hasOwn(candidate, 'mid') || !Object.hasOwn(candidate, 'dmid')) return null
  if (typeof candidate.mid !== 'string' || !/^[1-9]\d{0,19}$/.test(candidate.mid)) return null
  if (typeof candidate.dmid !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(candidate.dmid)) return null
  return { mid: candidate.mid, dmid: candidate.dmid }
}

export function parseBilibiliCookieHeader(header: string): Map<string, string> | null {
  if (typeof header !== 'string' || header.length > MAX_COOKIE_HEADER_LENGTH || /[\x00-\x1f\x7f]/.test(header)) {
    return null
  }
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;\s]*)\s*$/.exec(part)
    if (!match) {
      if (part.trim()) return null
      continue
    }
    if (values.has(match[1]!)) return null
    values.set(match[1]!, match[2]!)
  }
  return values
}

function validCookieField(value: string | undefined): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 4096
    && !/[\x00-\x20\x7f;]/.test(value)
    && !/^(null|undefined)$/i.test(value)
  )
}

export function hasBilibiliAuthCookie(cookie: string | null | undefined): boolean {
  if (!cookie) return false
  const parsed = parseBilibiliCookieHeader(cookie)
  const sessdata = parsed?.get('SESSDATA')
  return Boolean(sessdata && sessdata.length <= 4096 && !/^(null|undefined)$/i.test(sessdata))
}

export function hasBasicAuth(header: string): boolean {
  const values = parseBilibiliCookieHeader(header)
  if (!values) return false
  return Boolean(validCookieField(values.get('SESSDATA')) && /^[1-9]\d{0,19}$/.test(values.get('DedeUserID') ?? ''))
}

export function bilibiliCredentialStatus(
  header: string,
  navHeader?: string,
): { canSend: boolean; missingCredentialFields?: string[]; inconsistent?: boolean } {
  const values = parseBilibiliCookieHeader(header)
  if (!values) return { canSend: false }
  const navValues = navHeader !== undefined ? parseBilibiliCookieHeader(navHeader) : values
  if (!navValues) return { canSend: false }
  const missing: string[] = []
  let inconsistent = false
  const sessdata = values.get('SESSDATA')
  if (!validCookieField(sessdata)) {
    missing.push('SESSDATA')
  } else if (navValues.get('SESSDATA') !== sessdata) {
    missing.push('SESSDATA')
    inconsistent = true
  }
  const uid = values.get('DedeUserID')
  const navUid = navValues.get('DedeUserID')
  if (!uid || !/^[1-9]\d{0,19}$/.test(uid)) {
    missing.push('DedeUserID')
  } else if (navUid !== undefined && navUid !== uid) {
    missing.push('DedeUserID')
    inconsistent = true
  }
  const csrf = values.get('bili_jct')
  const navCsrf = navValues.get('bili_jct')
  if (!validCookieField(csrf)) {
    missing.push('bili_jct')
  } else if (navCsrf !== undefined && navCsrf !== csrf) {
    missing.push('bili_jct')
    inconsistent = true
  }
  if (missing.length === 0) return { canSend: true }
  return {
    canSend: false,
    missingCredentialFields: missing,
    ...(inconsistent ? { inconsistent: true } : {}),
  }
}

export function compactOutboundCookieHeader(header: string): string {
  if (header.length <= MAX_OUTBOUND_COOKIE_HEADER_BYTES) return header
  const values = parseBilibiliCookieHeader(header)
  if (!values) throw new Error('Invalid credentials')
  const parts: string[] = []
  const included = new Set<string>()
  let total = 0
  const tryPush = (name: string, value: string, required: boolean): void => {
    const entry = `${name}=${value}`
    const added = parts.length === 0 ? entry.length : entry.length + 2
    if (!required && total + added > MAX_OUTBOUND_COOKIE_HEADER_BYTES) return
    parts.push(entry)
    included.add(name)
    total += added
  }
  for (const key of PRIORITY_OUTBOUND_COOKIES) {
    const value = values.get(key)
    if (value !== undefined) tryPush(key, value, key === 'SESSDATA' || key === 'DedeUserID' || key === 'bili_jct')
  }
  for (const [name, value] of values) {
    if (!included.has(name)) tryPush(name, value, false)
  }
  return parts.join('; ')
}

export function makeCodedError(code: string, message: string, detail?: unknown): Error & { code: string; detail?: unknown } {
  const err = new Error(message) as Error & { code: string; detail?: unknown }
  err.code = code
  if (detail !== undefined) err.detail = detail
  return err
}
