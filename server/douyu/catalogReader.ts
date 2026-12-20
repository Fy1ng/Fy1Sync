/** Read-only Douyu room gift catalog reader shared by core lottery & room insights. */

import { types as utilTypes } from 'node:util'
import { hostAllowed, type ProxyConfig } from '../config'
import { safeFetch, type Resolver } from '../safeFetch'
import { validDouyuRoom } from '../platforms/douyuRoom'
import { abortable, cancelBody } from './actionHttp'
import { readPlatformText } from '../platformResponse'

const CATALOG_HOST = 'gift.douyucdn.cn'
const CATALOG_URL = `https://${CATALOG_HOST}/api/gift/v5/web/list`
const CONTROL_TEXT = /[\x00-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\uD800-\uDFFF]/gu

export type DouyuGiftCurrency = 'YUCHI' | 'YUWAN'
export interface DouyuGiftMoney {
  currency: DouyuGiftCurrency
  /** YUCHI is stored in hundredths (0.01 fish fin); YUWAN is stored as whole fish balls. */
  amountMinor: number
  scale: 1 | 100
}

export interface DouyuGiftCatalogItem {
  giftId: string
  name: string
  unitPrice: DouyuGiftMoney | null
  skinId: number
  countLimit: number | null
  allowedQuantities: number[] | null
  available: boolean
  unavailableReason: string | null
}

export interface DouyuGiftCatalog {
  room: string
  checkedAt: number
  onceLimit: number | null
  items: DouyuGiftCatalogItem[]
}

export class DouyuCatalogReadError extends Error {
  constructor(readonly code: 'unavailable' | 'invalid-data', message?: string) {
    super(message ?? (code === 'unavailable' ? '暂时无法安全访问斗鱼礼物目录。请稍后再试。' : '斗鱼礼物目录数据不完整或无法确认'))
    this.name = 'DouyuCatalogReadError'
  }
}

const invalid = (): never => { throw new DouyuCatalogReadError('invalid-data') }
const zero = (value: unknown): boolean => value === 0 || value === '0'

export function giftMoney(currency: DouyuGiftCurrency, amountMinor: number): DouyuGiftMoney {
  return { currency, amountMinor, scale: currency === 'YUCHI' ? 100 : 1 }
}

export function multiplyGiftMoney(money: DouyuGiftMoney, count: number): DouyuGiftMoney | null {
  if (!Number.isSafeInteger(count) || count < 1) return null
  const amountMinor = money.amountMinor * count
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) return null
  return { ...money, amountMinor }
}

function ownFields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || Array.isArray(raw)) return invalid()
  const proto: unknown = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) return invalid()
  const keys = Reflect.ownKeys(raw)
  if (keys.length > 256) return invalid()
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    if (typeof key !== 'string') return invalid()
    const desc = Object.getOwnPropertyDescriptor(raw, key)
    if (!desc || !('value' in desc)) return invalid()
    out[key] = desc.value
  }
  return out
}

function ownArray(raw: unknown, limit: number): unknown[] {
  if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) return invalid()
  const length: unknown = Object.getOwnPropertyDescriptor(raw, 'length')?.value
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > limit || Reflect.ownKeys(raw).length !== length + 1) return invalid()
  const out: unknown[] = []
  for (let i = 0; i < length; i++) {
    const desc = Object.getOwnPropertyDescriptor(raw, String(i))
    if (!desc || !('value' in desc)) return invalid()
    out.push(desc.value)
  }
  return out
}

function unsigned(raw: unknown, maximum = Number.MAX_SAFE_INTEGER): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^(?:0|[1-9][0-9]{0,15})$/.test(raw) ? Number(raw) : NaN
  return Number.isSafeInteger(n) && n >= 0 && n <= maximum ? n : null
}

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 256) return invalid()
  const value = raw.replace(CONTROL_TEXT, '').replace(/\s+/gu, ' ').trim()
  if (!value || value.length > 128) return invalid()
  return value
}

function parseBatchAllowedQuantities(gift: Record<string, unknown>, countLimit: number | null): { valid: boolean; allowedQuantities: number[] | null } {
  const batchLimited = unsigned(gift.isBatchLimited, 1)
  if (batchLimited === 0) return { valid: true, allowedQuantities: null }
  if (batchLimited !== 1) return { valid: false, allowedQuantities: null }
  const batchInfoFlag = unsigned(gift.batchInfoFlag, 1)
  if (batchInfoFlag === 0) return { valid: true, allowedQuantities: [1] }
  if (batchInfoFlag !== 1 || gift.batchInfo === undefined) return { valid: false, allowedQuantities: null }
  try {
    const batches = ownFields(gift.batchInfo)
    const values = new Set<number>([1])
    for (const [key, rawEntry] of Object.entries(batches)) {
      const entry = ownFields(rawEntry)
      const batchNum = unsigned(entry.batchNum)
      if (batchNum === null || batchNum < 1 || String(batchNum) !== key) return { valid: false, allowedQuantities: null }
      if (countLimit === null || countLimit === 0 || batchNum <= countLimit) values.add(batchNum)
    }
    return { valid: true, allowedQuantities: [...values].sort((a, b) => a - b) }
  } catch {
    return { valid: false, allowedQuantities: null }
  }
}

export function parseDouyuGiftCatalog(payload: unknown, room: string, checkedAt: number): DouyuGiftCatalog {
  if (!validDouyuRoom(room) || unsigned(checkedAt) === null) return invalid()
  const envelope = ownFields(payload)
  if (!zero(envelope.error) || ['code', 'result'].some(key => Object.hasOwn(envelope, key) && !zero(envelope[key]))) return invalid()
  const data = ownFields(typeof envelope.data === 'string' ? JSON.parse(envelope.data) : envelope.data)
  const hasOnceLimit = Object.hasOwn(data, 'onceLimit') && data.onceLimit !== undefined && data.onceLimit !== null
  const onceLimit = hasOnceLimit ? unsigned(data.onceLimit) : null
  if (hasOnceLimit && onceLimit === null) return invalid()
  const seen = new Set<string>()
  const items: DouyuGiftCatalogItem[] = ownArray(data.giftList, 2048).map(raw => {
    const gift = ownFields(raw)
    const id = unsigned(gift.id)
    if (!id || seen.has(String(id))) return invalid()
    seen.add(String(id))
    const basic = ownFields(gift.basicInfo)
    const price = ownFields(gift.priceInfo)
    const amount = unsigned(price.price)
    const currency = price.priceType === 'YUCHI' || price.priceType === 'YUWAN' ? price.priceType : null
    const unitPrice = amount !== null && amount > 0 && currency ? giftMoney(currency, amount) : null
    const skinId = unsigned(gift.defaultSkinId)
    const countLimit = unsigned(gift.countLimit)
    const batch = parseBatchAllowedQuantities(gift, countLimit)
    const start = unsigned(gift.startTime)
    const end = unsigned(gift.endTime)
    const reason = unsigned(gift.donateStatus) !== 1 ? '当前不可赠送'
      : unsigned(basic.giftType) !== 0 ? '暂不支持购买此类礼物'
        : unsigned(basic.guardLevel) !== 0 || unsigned(gift.fansLevel) !== 0 ? '礼物要求额外账号资格'
          : !unitPrice ? '币种或价格未知，不允许购买'
            : skinId === null ? '礼物信息不完整，请刷新或到斗鱼赠送'
              : countLimit === null || !batch.valid ? '礼物数量限制尚未核验'
                : start === null || end === null || (start > 0 && start * 1000 > checkedAt) || (end > 0 && end * 1000 <= checkedAt) ? '礼物有效时段尚未满足' : null
    return {
      giftId: String(id),
      name: cleanName(gift.name),
      unitPrice,
      skinId: skinId ?? 0,
      countLimit,
      allowedQuantities: reason === null ? batch.allowedQuantities : null,
      available: reason === null,
      unavailableReason: reason,
    }
  })
  return { room, checkedAt, onceLimit, items }
}

export async function readDouyuGiftCatalog(
  room: string,
  deps: { proxy: ProxyConfig; fetchImpl?: typeof fetch; resolve?: Resolver; now?: () => number },
  signal: AbortSignal,
): Promise<DouyuGiftCatalog> {
  if (!validDouyuRoom(room) || !deps.proxy.enabled || !hostAllowed(CATALOG_HOST, deps.proxy.hosts)) {
    throw new DouyuCatalogReadError('unavailable')
  }
  const active = AbortSignal.any([signal, AbortSignal.timeout(Math.min(15_000, Math.max(1, deps.proxy.requestTimeoutMs)))])
  const target = `${CATALOG_URL}?rid=${room}`
  const { response } = await safeFetch(target, {
    ...deps.proxy,
    hosts: [CATALOG_HOST],
    maxRedirects: 0,
    allowNonStandardPorts: false,
  }, {
    method: 'GET',
    signal: active,
    resolve: deps.resolve,
    fetchImpl: async (url, init) => {
      const result = await abortable((deps.fetchImpl ?? fetch)(url, {
        ...init,
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      }), active)
      if (result.status !== 200 || result.redirected || (result.url && result.url !== target)) {
        cancelBody(result)
        throw new DouyuCatalogReadError('invalid-data')
      }
      return result
    },
  })
  const text = await readPlatformText(response, active)
  return parseDouyuGiftCatalog(JSON.parse(text), room, (deps.now ?? Date.now)())
}
