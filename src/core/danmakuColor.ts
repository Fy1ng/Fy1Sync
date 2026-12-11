/** Shared danmaku color contracts, official platform palettes, and account-scoped color memory. */

export type DanmakuColorPlatform = 'douyu' | 'bilibili' | 'huya'

export interface DanmakuColorOption {
  /** Platform-native integer color value (Douyu 0..6; Bilibili 0..0xffffff; Huya -1 or 0..0xffffff). */
  value: number
  /** Human-readable swatch label shown in tooltip and footer. */
  name: string
  /** Normalized 6-digit lowercase hex color (e.g. `#ffffff`). */
  hex: string
  /** Whether the current account is confirmed to have unlocked this color in the current room. */
  unlocked: boolean
  /** Optional group heading (e.g. Bilibili '普通'/'大航海', Huya '粉丝牌'/'赛事队徽'). */
  group?: string
  /** Optional unlock requirement shown when locked. */
  hint?: string
}

export interface DanmakuColorPalette {
  platform: DanmakuColorPlatform
  room: string
  /** True when lock/unlock status was affirmatively verified against the platform for this account & room. */
  verified: boolean
  /** Platform default white color value. */
  defaultColor: number
  /** Current server-side active color when reported by the platform (notably Bilibili). */
  activeColor?: number
  /** Ordered swatch list, always beginning with the platform default white option. */
  options: DanmakuColorOption[]
  /** Optional non-fatal status note when the palette is partial or unverified. */
  notice?: string
  checkedAt: number
}

export const DOUYU_DEFAULT_COLOR = 0
export const BILIBILI_DEFAULT_COLOR = 0xffffff
export const HUYA_DEFAULT_COLOR = -1

export interface DouyuColorDefinition {
  readonly value: number
  readonly name: string
  readonly hex: string
}

/** Official Douyu ordinary danmaku colors (col 0..6, matching server/danmaku/douyuProtocol.ts COLOR_MAP). */
export const DOUYU_COLOR_DEFINITIONS: readonly DouyuColorDefinition[] = [
  { value: 0, name: '默认白色', hex: '#ffffff' },
  { value: 1, name: '红色', hex: '#ff0000' },
  { value: 2, name: '蓝色', hex: '#1e87f0' },
  { value: 3, name: '绿色', hex: '#7ac84b' },
  { value: 4, name: '橙色', hex: '#ff7f00' },
  { value: 5, name: '紫色', hex: '#9b39f4' },
  { value: 6, name: '粉色', hex: '#ff69b4' },
] as const

export interface HuyaNormalColorDefinition {
  readonly value: number
  readonly name: string
  readonly hex: string
  readonly kind: 'default' | 'badge' | 'signin' | 'superfans' | 'superfans-plus'
  readonly minLevel?: number
  readonly group: string
  readonly lockedHint?: string
}

/** Official Huya normal-room danmaku color palette (RoomFanBarrageColor). */
export const HUYA_NORMAL_COLOR_DEFINITIONS: readonly HuyaNormalColorDefinition[] = [
  { value: -1, name: '默认白色', hex: '#ffffff', kind: 'default', group: '基础' },
  { value: 0x66ff99, name: '荧光绿', hex: '#66ff99', kind: 'badge', minLevel: 1, group: '粉丝牌', lockedHint: '需本房间粉丝牌 1 级' },
  { value: 0xccff66, name: '青柠绿', hex: '#ccff66', kind: 'badge', minLevel: 3, group: '粉丝牌', lockedHint: '需本房间粉丝牌 3 级' },
  { value: 0x22cece, name: '湖水青', hex: '#22cece', kind: 'badge', minLevel: 6, group: '粉丝牌', lockedHint: '需本房间粉丝牌 6 级' },
  { value: 0xff706e, name: '珊瑚红', hex: '#ff706e', kind: 'badge', minLevel: 10, group: '粉丝牌', lockedHint: '需本房间粉丝牌 10 级' },
  { value: 0xff66ff, name: '魅惑粉', hex: '#ff66ff', kind: 'badge', minLevel: 14, group: '粉丝牌', lockedHint: '需本房间粉丝牌 14 级' },
  { value: 0xffcc00, name: '璀璨金', hex: '#ffcc00', kind: 'badge', minLevel: 18, group: '粉丝牌', lockedHint: '需本房间粉丝牌 18 级' },
  { value: 0x85c4ff, name: '打卡蓝', hex: '#85c4ff', kind: 'signin', group: '特权', lockedHint: '需完成今日粉丝打卡' },
  { value: 0xff6699, name: '超粉红', hex: '#ff6699', kind: 'superfans', group: '特权', lockedHint: '需开通超级粉丝' },
  { value: 0xaa68ff, name: '超粉紫', hex: '#aa68ff', kind: 'superfans-plus', group: '特权', lockedHint: '需开通超级粉丝 Plus' },
] as const

export function isValidRgb24Color(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff
}

export function rgbIntToHex(value: number): string {
  const clamped = Number.isInteger(value) && value >= 0 && value <= 0xffffff ? value : 0xffffff
  return `#${clamped.toString(16).padStart(6, '0')}`
}

export function defaultDanmakuColor(platform: DanmakuColorPlatform): number {
  if (platform === 'douyu') return DOUYU_DEFAULT_COLOR
  if (platform === 'bilibili') return BILIBILI_DEFAULT_COLOR
  return HUYA_DEFAULT_COLOR
}

export function isValidPlatformDanmakuColor(platform: DanmakuColorPlatform, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false
  if (platform === 'douyu') return value >= 0 && value <= 6
  if (platform === 'bilibili') return value >= 0 && value <= 0xffffff
  return value === HUYA_DEFAULT_COLOR || (value >= 0 && value <= 0xffffff)
}

export function danmakuColorHex(platform: DanmakuColorPlatform, value: number): string {
  if (platform === 'douyu') {
    return DOUYU_COLOR_DEFINITIONS.find(item => item.value === value)?.hex ?? '#ffffff'
  }
  if (platform === 'huya') {
    return value === HUYA_DEFAULT_COLOR ? '#ffffff' : rgbIntToHex(value)
  }
  return rgbIntToHex(value)
}

export function buildDefaultDanmakuColorPalette(
  platform: DanmakuColorPlatform,
  room: string,
  options: { notice?: string; checkedAt?: number } = {},
): DanmakuColorPalette {
  const def = defaultDanmakuColor(platform)
  return {
    platform,
    room,
    verified: false,
    defaultColor: def,
    activeColor: def,
    options: [
      {
        value: def,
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

const MEMORY_STORAGE_KEY = 'fy1sync:danmaku-color:v1'
const MAX_REMEMBERED_ENTRIES = 128

type RememberedColorRecord = Record<string, { value: number; updatedAt: number }>

function readStorage(storage?: Pick<Storage, 'getItem'> | null): RememberedColorRecord {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage
  if (!target) return {}
  try {
    const raw = target.getItem(MEMORY_STORAGE_KEY)
    if (!raw || raw.length > 65_536) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: RememberedColorRecord = {}
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const candidate = entry as { value?: unknown; updatedAt?: unknown }
      if (typeof candidate.value === 'number' && Number.isInteger(candidate.value)
        && typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)) {
        result[key] = { value: candidate.value, updatedAt: candidate.updatedAt }
      }
    }
    return result
  } catch {
    return {}
  }
}

function writeStorage(record: RememberedColorRecord, storage?: Pick<Storage, 'setItem'> | null): void {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage
  if (!target) return
  try {
    const entries = Object.entries(record)
    if (entries.length > MAX_REMEMBERED_ENTRIES) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      entries.length = MAX_REMEMBERED_ENTRIES
    }
    target.setItem(MEMORY_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    /* Storage quota or privacy mode cannot break sending. */
  }
}

function memoryKey(platform: DanmakuColorPlatform, accountKey: string, room: string): string | null {
  const cleanAccount = accountKey.trim()
  const cleanRoom = room.trim()
  if (!cleanAccount || !cleanRoom) return null
  return `${platform}:${cleanAccount}:${cleanRoom}`
}

/** Load the last chosen color scoped strictly to (platform, account, room). */
export function loadRememberedDanmakuColor(
  platform: DanmakuColorPlatform,
  accountKey: string | null | undefined,
  room: string | null | undefined,
  storage?: Pick<Storage, 'getItem'> | null,
): number | null {
  if (!accountKey || !room) return null
  const key = memoryKey(platform, accountKey, room)
  if (!key) return null
  const entry = readStorage(storage)[key]
  if (!entry || !isValidPlatformDanmakuColor(platform, entry.value)) return null
  return entry.value
}

/** Persist a chosen color scoped strictly to (platform, account, room). Default white clears the entry. */
export function saveRememberedDanmakuColor(
  platform: DanmakuColorPlatform,
  accountKey: string | null | undefined,
  room: string | null | undefined,
  value: number,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): void {
  if (!accountKey || !room || !isValidPlatformDanmakuColor(platform, value)) return
  const key = memoryKey(platform, accountKey, room)
  if (!key) return
  const record = readStorage(storage)
  if (value === defaultDanmakuColor(platform)) {
    if (Object.hasOwn(record, key)) {
      delete record[key]
      writeStorage(record, storage)
    }
    return
  }
  record[key] = { value, updatedAt: Date.now() }
  writeStorage(record, storage)
}

/** Clear all remembered colors belonging to one platform account (e.g. on logout). */
export function clearRememberedDanmakuColorsForAccount(
  platform: DanmakuColorPlatform,
  accountKey: string | null | undefined,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): void {
  if (!accountKey?.trim()) return
  const prefix = `${platform}:${accountKey.trim()}:`
  const record = readStorage(storage)
  let changed = false
  for (const key of Object.keys(record)) {
    if (key.startsWith(prefix)) {
      delete record[key]
      changed = true
    }
  }
  if (changed) writeStorage(record, storage)
}
