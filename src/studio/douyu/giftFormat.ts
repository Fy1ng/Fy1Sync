/**
 * Display rules shared by the backpack, gifting and badge views. The point of keeping them
 * in one place is that "unknown" is spelled the same everywhere and is never quietly turned
 * into zero, "permanent" or a currency the platform does not use.
 */

import type { DouyuGiftCatalogItem, DouyuGiftMoney, DouyuInventoryItem } from '../../../server/douyu/inventoryTypes'

export const UNKNOWN = '未知'
const UNIT = { YUCHI: '鱼翅', YUWAN: '鱼丸' } as const
const SCALE = { YUCHI: 100, YUWAN: 1 } as const

/** Only a money value whose scale matches its currency is trusted for display. */
export function validMoney(value: DouyuGiftMoney | null | undefined): value is DouyuGiftMoney {
  return !!value && (value.currency === 'YUCHI' || value.currency === 'YUWAN')
    && value.scale === SCALE[value.currency] && Number.isSafeInteger(value.amountMinor) && value.amountMinor >= 0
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

export function dateOnly(value: number | null | undefined): string {
  if (typeof value !== 'number') return UNKNOWN
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString('zh-CN') : UNKNOWN
}

/** `unknown` stays unknown; only an explicit `permanent` reads 永久. */
export function expiry(expiration: DouyuInventoryItem['expiration'] | null | undefined): string {
  if (expiration?.kind === 'permanent') return '永久'
  if (expiration?.kind === 'timestamp' && typeof expiration.expiresAt === 'number') return dateTime(expiration.expiresAt)
  return UNKNOWN
}

/** A whole number in [min, max] typed into a field, or null. */
export function wholeIn(text: string, min: number, max: number): number | null {
  if (text.trim() === '' || !/^\d+$/.test(text.trim())) return null
  const value = Number(text)
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null
}

export const roomOk = (text: string): boolean => /^[1-9][0-9]{0,11}$/.test(text)

export function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

/** Explicit allowed per-send quantities for batch-limited catalog gifts (`null` = unrestricted). */
export function allowedPurchaseQuantities(item: Pick<DouyuGiftCatalogItem, 'allowedQuantities'> | null | undefined): number[] | null {
  if (!item || !Array.isArray(item.allowedQuantities)) return null
  const values = item.allowedQuantities.filter((n): n is number => Number.isSafeInteger(n) && n >= 1)
  return values.length > 0 ? values : null
}

/** Validate a typed per-send quantity against `countLimit` and any explicit `allowedQuantities`. */
export function parsePurchaseQuantity(
  text: string,
  item: Pick<DouyuGiftCatalogItem, 'countLimit' | 'allowedQuantities'> | null | undefined,
): number | null {
  const limit = item && item.countLimit !== null && item.countLimit > 0 ? item.countLimit : null
  const value = wholeIn(text, 1, limit ?? Number.MAX_SAFE_INTEGER)
  if (value === null) return null
  const allowed = allowedPurchaseQuantities(item)
  if (allowed && !allowed.includes(value)) return null
  return value
}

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
