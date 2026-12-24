/**
 * Formatting and structural plan-validation helpers for `fy1.platform-douyu`'s
 * Native Gift Provider.
 */

import type {
  DouyuGiftCatalogItem,
  DouyuGiftMoney,
  DouyuGiftPlan,
  DouyuInventoryItem,
} from '../backend/inventoryTypes'

export const UNKNOWN = '未知'
const UNIT = { YUCHI: '鱼翅', YUWAN: '鱼丸' } as const
const SCALE = { YUCHI: 100, YUWAN: 1 } as const

/** Only a money value whose scale matches its currency is trusted for display. */
export function validMoney(value: DouyuGiftMoney | null | undefined): value is DouyuGiftMoney {
  return !!value
    && (value.currency === 'YUCHI' || value.currency === 'YUWAN')
    && value.scale === SCALE[value.currency]
    && Number.isSafeInteger(value.amountMinor)
    && value.amountMinor >= 0
}

/** 1050 YUCHI minor units read "10.5 鱼翅"; never a cash amount. */
export function money(value: DouyuGiftMoney | null | undefined): string {
  if (!validMoney(value)) return UNKNOWN
  const amount = value.amountMinor / value.scale
  return `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${UNIT[value.currency]}`
}

export function dateTime(value: number | null | undefined): string {
  if (typeof value !== 'number') return UNKNOWN
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : UNKNOWN
}

/** `unknown` stays unknown; only an explicit `permanent` reads 永久. */
export function expiry(expiration: DouyuInventoryItem['expiration'] | null | undefined): string {
  if (expiration?.kind === 'permanent') return '永久'
  if (expiration?.kind === 'timestamp' && typeof expiration.expiresAt === 'number') return dateTime(expiration.expiresAt)
  return UNKNOWN
}

export const roomOk = (text: string): boolean => /^[1-9][0-9]{0,11}$/.test(text)

/** Place available gifts first while preserving Douyu's original relative order within each group. */
export function sortCatalogItems(items: readonly DouyuGiftCatalogItem[]): {
  available: DouyuGiftCatalogItem[]
  unavailable: DouyuGiftCatalogItem[]
} {
  const available: DouyuGiftCatalogItem[] = []
  const unavailable: DouyuGiftCatalogItem[] = []
  for (const item of items) {
    if (item.available) available.push(item)
    else unavailable.push(item)
  }
  return { available, unavailable }
}

const whole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Structural checks every gift plan must pass before it may be shown as confirmable. */
export function planShapeOk(
  value: unknown,
  accountId: string,
  room: string,
  kind: DouyuGiftPlan['kind'],
): value is DouyuGiftPlan {
  const plan = value as DouyuGiftPlan | null
  if (!plan || typeof plan.id !== 'string' || !plan.id || plan.accountId !== accountId || plan.room !== room || plan.kind !== kind) {
    return false
  }
  if (!Array.isArray(plan.rows) || plan.rows.length === 0 || !Array.isArray(plan.excludedItems)) return false
  if (typeof plan.expiresAt !== 'number' || !whole(plan.intervalMs) || !whole(plan.totalQuantity) || !whole(plan.totalOperations)) {
    return false
  }
  if (plan.rows.some(row => !whole(row.quantity) || row.quantity < 1 || !whole(row.repeat) || row.repeat < 1)) return false
  const operations = plan.rows.reduce((sum, row) => sum + row.repeat, 0)
  const quantity = plan.rows.reduce((sum, row) => sum + row.quantity * row.repeat, 0)
  return operations === plan.totalOperations && quantity === plan.totalQuantity && plan.totalQuantity > 0
}
