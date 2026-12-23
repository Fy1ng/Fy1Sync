/**
 * Shared constants and pure parsing/sanitization helpers for `fy1.platform-douyu`.
 * Strictly self-contained — never imports from Fy1Sync core runtime directories.
 */

import type { PluginPlatformCapability } from '../../../../packages/plugin-sdk'

export const DOUYU_PLATFORM_ID = 'douyu' as const
export const DOUYU_PLATFORM_LABEL = '斗鱼' as const
export const DOUYU_REFERER = 'https://www.douyu.com/'
export const DOUYU_ORIGIN = 'https://www.douyu.com'
export const DOUYU_MOBILE_ORIGIN = 'https://m.douyu.com'
export const DOUYU_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
export const DOUYU_DANMAKU_ENDPOINT = 'wss://danmuproxy.douyu.com:8506/'
export const DOUYU_ENCRYPTION_API = 'https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption'
export const DOUYU_PLAY_API = 'https://www.douyu.com/lapi/live/getH5PlayV1'
export const DOUYU_ANONYMOUS_DID = '10000000000000000000000000001501'

export const DOUYU_DOMAINS = ['douyu.com', '*.douyu.com', 'douyutv.com', '*.douyutv.com'] as const
export const DOUYU_MEDIA_HOSTS = ['rpic.douyucdn.cn', 'apic.douyucdn.cn', '*.douyucdn.cn', '*.douyucdn2.cn'] as const
export const DOUYU_SOCKET_HOSTS = ['danmuproxy.douyu.com', 'wsproxy.douyu.com'] as const
export const DOUYU_CAPABILITIES: readonly PluginPlatformCapability[] = [
  'stream',
  'danmaku',
  'danmaku-send',
  'search',
  'room-metadata',
  'following',
  'gift',
] as const

export const MANUAL_URL_HINT = '也可粘贴视频直链'
export const MAX_DOUYU_GIFT_COUNT = 1_000_000
export const DOUYU_DEFAULT_COLOR = 0

export interface DouyuColorDefinition {
  readonly value: number
  readonly name: string
  readonly hex: string
}

export const DOUYU_COLOR_DEFINITIONS: readonly DouyuColorDefinition[] = [
  { value: 0, name: '默认白色', hex: '#ffffff' },
  { value: 1, name: '红色', hex: '#ff0000' },
  { value: 2, name: '蓝色', hex: '#1e87f0' },
  { value: 3, name: '绿色', hex: '#7ac84b' },
  { value: 4, name: '橙色', hex: '#ff7f00' },
  { value: 5, name: '紫色', hex: '#9b39f4' },
  { value: 6, name: '粉色', hex: '#ff69b4' },
] as const

export interface DouyuDanmakuColorOption {
  value: number
  name: string
  hex: string
  unlocked: boolean
  group?: string
  hint?: string
}

export interface DouyuDanmakuColorPalette {
  platform: 'douyu'
  room: string
  verified: boolean
  defaultColor: number
  activeColor?: number
  options: DouyuDanmakuColorOption[]
  notice?: string
  checkedAt: number
}

export interface DouyuAccountSummary {
  id: string
  label: string
  uid?: string
  active?: boolean
  busy?: boolean
  login: {
    loggedIn: boolean
    nickname?: string
    expiresAt?: number | null
  }
}

export interface DouyuAccountsSnapshot {
  revision?: number
  activeAccountId: string | null
  accounts: DouyuAccountSummary[]
}

export interface DouyuSenderMetadata {
  uid?: string
  level?: number
  nobleLevel?: number
  fansBadge?: { room: string; name: string; level: number }
}

export interface DouyuGiftMetadata {
  kind: 'gift' | 'prop'
  id: string
  count: number
}

export type JsonRecord = Record<string, unknown>

export function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

export function asRecordOrNull(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function validDouyuRoom(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 && value <= 999_999_999_999 ? String(value) : null
  }
  return typeof value === 'string' && /^[1-9][0-9]{0,11}$/.test(value) ? value : null
}

export function isDouyuAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(value)
}

export function normalizeDouyuUid(value: unknown): string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) ? value : ''
}

export function positiveId(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value.trim()) ? value.trim() : null
}

export function nonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

export function cleanText(value: unknown, max = 500): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max)
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function cleanSearchText(raw: unknown, maxLength = 200): string {
  if (typeof raw !== 'string') return ''
  const stripped = raw
    .replace(/<[^>]{0,120}>/g, '')
    .replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (full, entity: string) => {
      const lower = entity.toLowerCase()
      if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(lower.slice(2), 16)
        return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      if (lower.startsWith('#')) {
        const code = Number.parseInt(lower.slice(1), 10)
        return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      return full
    })
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.slice(0, maxLength)
}

export function parseViewerCount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null
  }
  if (typeof raw !== 'string') return null
  const text = raw.replace(/,/g, '').trim()
  if (!text) return null
  const match = /([0-9]+(?:\.[0-9]+)?)\s*(亿|万|千|[kKmMbB])?/.exec(text)
  if (!match) return null
  const base = Number.parseFloat(match[1]!)
  if (!Number.isFinite(base) || base < 0) return null
  const unit = match[2] ?? ''
  const multiplier = unit === '亿' ? 100_000_000
    : unit === '万' ? 10_000
    : unit === '千' || unit === 'k' || unit === 'K' ? 1_000
    : unit === 'm' || unit === 'M' ? 1_000_000
    : unit === 'b' || unit === 'B' ? 1_000_000_000
    : 1
  return Math.round(base * multiplier)
}

export function metadataTime(value: unknown, now: number): number | null {
  let time: number
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return null
    time = Date.parse(normalized)
  } else {
    const numeric = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
    time = numeric < 100_000_000_000 ? numeric * 1000 : numeric
  }
  return Number.isSafeInteger(time) && time >= 946_684_800_000 && time <= now ? time : null
}

const UNSAFE_NAME_RE =
  /:\/\/|\/\/[^\s]|\\|(?:^|[\s?&;])(?:token|sig|wsSecret|cookie|authorization)\s*[:=]|(?:^|\s)bearer\s+[A-Za-z0-9._~+/-]{8,}/i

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

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const target = host.toLowerCase().replace(/\.$/, '')
  return allowed.some((pattern) => {
    const p = pattern.toLowerCase()
    if (p.startsWith('*.')) {
      const suffix = p.slice(1)
      return target.endsWith(suffix) && target.length > suffix.length
    }
    return target === p
  })
}

export function sanitizeDouyuImageUrl(raw: unknown): string | null {
  const text = cleanText(raw, 2048)
  if (!text) return null
  try {
    const url = new URL(text.startsWith('//') ? `https:${text}` : text)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    if (!hostAllowed(url.hostname, DOUYU_MEDIA_HOSTS)) return null
    url.protocol = 'https:'
    return url.href
  } catch {
    return null
  }
}

export function localMediaHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true
  }
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:') || h.startsWith('::ffff:')) {
    return true
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

const DOUYU_LOWER_FIXED_RATE = /^[1-4]$/

export function isDouyuLowerFixedRate(rateId: string): boolean {
  return DOUYU_LOWER_FIXED_RATE.test(rateId)
}

export function isDouyuQualitySteppedDown(
  qualities: readonly { readonly id: string }[] | undefined,
  actualId: string | undefined,
  requestedId = '0',
): boolean {
  if (!actualId || actualId === requestedId) return false
  const list = qualities ?? []
  if (list.length === 0) return requestedId === '0' && actualId !== '0'
  const actualIndex = list.findIndex(option => option.id === actualId)
  const requestedIndex = list.findIndex(option => option.id === requestedId)
  if (requestedId === '0') {
    if (isDouyuLowerFixedRate(actualId) && (requestedIndex >= 0 || actualIndex > 0)) return true
    if (actualIndex === 0) return false
    if (requestedIndex >= 0) return actualIndex > requestedIndex
    return actualIndex > 0
  }
  return requestedIndex >= 0 && actualIndex > requestedIndex
}

function safeLevel(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000
    ? value
    : undefined
}

export function normalizeDouyuSender(value: unknown): DouyuSenderMetadata | undefined {
  const raw = asRecordOrNull(value)
  if (!raw) return undefined
  const uid = normalizeDouyuUid(raw.uid)
  const userLevel = safeLevel(raw.level)
  const nobleLevel = safeLevel(raw.nobleLevel)
  const badge = asRecordOrNull(raw.fansBadge)
  const badgeRoom = normalizeDouyuUid(badge?.room)
  const badgeLevel = safeLevel(badge?.level)
  const badgeName = badge?.name
  const fansBadge = badgeRoom && badgeLevel !== undefined && badgeLevel > 0 && typeof badgeName === 'string'
    && badgeName.trim() && badgeName.length <= 64 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(badgeName)
    ? { room: badgeRoom, name: badgeName, level: badgeLevel }
    : undefined
  if (!uid && userLevel === undefined && nobleLevel === undefined && !fansBadge) return undefined
  return {
    ...(uid ? { uid } : {}),
    ...(userLevel === undefined ? {} : { level: userLevel }),
    ...(nobleLevel === undefined ? {} : { nobleLevel }),
    ...(fansBadge ? { fansBadge } : {}),
  }
}

export function normalizeDouyuGift(value: unknown): DouyuGiftMetadata | undefined {
  const raw = asRecordOrNull(value)
  if (!raw || (raw.kind !== 'gift' && raw.kind !== 'prop')) return undefined
  const id = normalizeDouyuUid(raw.id)
  if (!id || typeof raw.count !== 'number' || !Number.isSafeInteger(raw.count) ||
    raw.count < 1 || raw.count > MAX_DOUYU_GIFT_COUNT) return undefined
  return { kind: raw.kind, id, count: raw.count }
}

const GLOWSTICK_GIFTS: Readonly<Record<string, string>> = {
  '824': '粉丝荧光棒',
  '1806': '粉丝荧光棒',
  '1838': '粉丝荧光棒',
  '1914': '粉丝荧光棒',
  '2161': 'VIP荧光棒',
  '20422': '粉丝荧光棒',
  '22831': '火力荧光棒',
  '22899': '钻粉荧光棒',
  '23493': '一根荧光棒',
  '23494': '一束荧光棒',
  '23495': '一捆荧光棒',
  '23496': '一堆荧光棒',
  '23497': '粉丝荧光棒',
  '23672': 'TI荧光棒',
}

const GLOWSTICK_PROPS: Readonly<Record<string, string>> = {
  '268': '粉丝荧光棒',
  '2358': '钻粉荧光棒',
}

export function douyuGiftLabel(gift: DouyuGiftMetadata): string {
  const names = gift.kind === 'prop' ? GLOWSTICK_PROPS : GLOWSTICK_GIFTS
  if (Object.hasOwn(names, gift.id)) return names[gift.id]!
  return `${gift.kind === 'prop' ? '道具' : '礼物'} #${gift.id}`
}

export function buildDefaultDouyuColorPalette(
  room: string,
  options: { notice?: string; checkedAt?: number; activeColor?: number } = {},
): DouyuDanmakuColorPalette {
  const activeColor = options.activeColor !== undefined && Number.isInteger(options.activeColor)
    && options.activeColor >= 0 && options.activeColor <= 6
    ? options.activeColor
    : DOUYU_DEFAULT_COLOR
  return {
    platform: 'douyu',
    room,
    verified: false,
    defaultColor: DOUYU_DEFAULT_COLOR,
    activeColor,
    options: [
      {
        value: DOUYU_DEFAULT_COLOR,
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

/** Produce a redacted diagnostic object that never echoes signed query params, cookies, or auth credentials. */
export function sanitizeDiagnosticDetail(error: unknown): { readonly message: string; readonly code?: string | number } {
  if (error !== null && typeof error === 'object' && !Array.isArray(error) && !(error instanceof Error)) {
    const rec = error as Record<string, unknown>
    const rawMsg = typeof rec.message === 'string' ? rec.message : ''
    const code = typeof rec.code === 'string' || typeof rec.code === 'number' ? rec.code : undefined
    return {
      message: redactString(rawMsg) || '上游返回错误',
      ...(code !== undefined ? { code } : {}),
    }
  }
  const rawMessage = error instanceof Error ? error.message : String(error ?? '未知错误')
  const code = error && typeof error === 'object'
    && (typeof (error as { code?: unknown }).code === 'string' || typeof (error as { code?: unknown }).code === 'number')
    ? (error as { code: string | number }).code
    : undefined
  return {
    message: redactString(rawMessage) || '请求失败',
    ...(code !== undefined ? { code } : {}),
  }
}

function redactString(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\b(?:Cookie|Authorization)\s*:[^\r\n]*/gi, '[redacted-header]')
    .replace(/\b(?:OAuth|Bearer)\s+[A-Za-z0-9._~+/-]+/gi, '[redacted-auth]')
    .replace(/(?:cookie|authorization|token|sig|did|auth|dy_did|acf_auth|acf_stk)=[^&\s;]+/gi, '[redacted-param]')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .trim()
    .slice(0, 240)
}
