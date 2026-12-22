/**
 * Pure display-layer SWR cache for the Native Gift Panel.
 *
 * Strictly decoupled from `giftSessionStore` (which owns write-execution locks & receipts)
 * and NEVER used for gift send authorization (backend rechecks live stock, prices, and
 * balances on every preview/execute/quickSendFree).
 *
 * Scoped per mounted `PluginGiftProviderContribution` instance via WeakMap so plugin
 * hot-reloads or uninstalls automatically drop prior entries without leaks.
 */

import type {
  PluginGiftBalanceItem,
  PluginGiftInventoryItem,
  PluginGiftProviderContribution,
  PluginGiftSectionState,
  PluginGiftSnapshot,
  PluginGiftStoreItem,
  PluginGiftTargetContext,
} from '../../../packages/plugin-sdk'
import type { RegisteredGiftProvider } from '../../plugins/pluginHost'

export const GIFT_BACKPACK_FRESH_MS = 15_000
export const GIFT_BALANCE_FRESH_MS = 20_000
export const GIFT_STORE_FRESH_MS = 5 * 60_000

const MAX_ENTRIES_PER_PROVIDER = 16

export interface CachedGiftView {
  readonly snapshot: PluginGiftSnapshot
  readonly backpackUpdatedAt: number | null
  readonly balanceUpdatedAt: number | null
  readonly storeUpdatedAt: number | null
}

export interface GiftDisplaySectionPatch {
  readonly checkedAt?: number
  readonly backpack?: PluginGiftSectionState<PluginGiftInventoryItem>
  readonly balances?: PluginGiftSectionState<PluginGiftBalanceItem>
  readonly store?: PluginGiftSectionState<PluginGiftStoreItem>
  readonly message?: string | null
  readonly backpackUpdatedAt?: number | null
  readonly balanceUpdatedAt?: number | null
  readonly storeUpdatedAt?: number | null
}

const EMPTY_SNAPSHOT: PluginGiftSnapshot = {
  checkedAt: 0,
  balances: { status: 'idle', items: [] },
  backpack: { status: 'idle', items: [] },
  store: { status: 'idle', items: [] },
  message: null,
}

export function giftDisplayCacheKey(
  provider: Pick<RegisteredGiftProvider, 'key' | 'generation'>,
  target: Pick<PluginGiftTargetContext, 'accountId' | 'sessionIdentity' | 'roomId' | 'loggedIn'>,
): string | null {
  if (!target.loggedIn || !target.accountId || !target.roomId) return null
  const identity = typeof target.sessionIdentity === 'string' ? target.sessionIdentity.trim() : ''
  if (!identity) return null
  return `${provider.key}@${provider.generation}:${target.accountId}:${identity}:${target.roomId}`
}

class GiftDisplayCache {
  private readonly byContribution = new WeakMap<PluginGiftProviderContribution, Map<string, CachedGiftView>>()

  private bucket(provider: Pick<RegisteredGiftProvider, 'contribution'>, create: boolean): Map<string, CachedGiftView> | null {
    let map = this.byContribution.get(provider.contribution) ?? null
    if (!map && create) {
      map = new Map()
      this.byContribution.set(provider.contribution, map)
    }
    return map
  }

  get(
    provider: Pick<RegisteredGiftProvider, 'key' | 'generation' | 'contribution'>,
    target: Pick<PluginGiftTargetContext, 'accountId' | 'sessionIdentity' | 'roomId' | 'loggedIn'>,
  ): CachedGiftView | null {
    const key = giftDisplayCacheKey(provider, target)
    if (!key) return null
    const map = this.bucket(provider, false)
    if (!map) return null
    const hit = map.get(key)
    if (!hit) return null
    // Touch LRU order.
    map.delete(key)
    map.set(key, hit)
    return hit
  }

  patch(
    provider: Pick<RegisteredGiftProvider, 'key' | 'generation' | 'contribution'>,
    target: Pick<PluginGiftTargetContext, 'accountId' | 'sessionIdentity' | 'roomId' | 'loggedIn'>,
    delta: GiftDisplaySectionPatch,
  ): CachedGiftView | null {
    const key = giftDisplayCacheKey(provider, target)
    if (!key) return null
    const map = this.bucket(provider, true)!
    const prev = map.get(key)
    const prevSnap = prev?.snapshot ?? EMPTY_SNAPSHOT
    const nextSnapshot: PluginGiftSnapshot = {
      checkedAt: typeof delta.checkedAt === 'number'
        ? Math.max(prevSnap.checkedAt, delta.checkedAt)
        : prevSnap.checkedAt || Date.now(),
      balances: delta.balances ?? prevSnap.balances,
      backpack: delta.backpack ?? prevSnap.backpack,
      store: delta.store ?? prevSnap.store,
      message: delta.message !== undefined ? delta.message : prevSnap.message,
    }
    const next: CachedGiftView = {
      snapshot: nextSnapshot,
      backpackUpdatedAt: delta.backpackUpdatedAt !== undefined ? delta.backpackUpdatedAt : (prev?.backpackUpdatedAt ?? null),
      balanceUpdatedAt: delta.balanceUpdatedAt !== undefined ? delta.balanceUpdatedAt : (prev?.balanceUpdatedAt ?? null),
      storeUpdatedAt: delta.storeUpdatedAt !== undefined ? delta.storeUpdatedAt : (prev?.storeUpdatedAt ?? null),
    }
    if (map.has(key)) map.delete(key)
    while (map.size >= MAX_ENTRIES_PER_PROVIDER) {
      const oldest = map.keys().next().value
      if (!oldest) break
      map.delete(oldest)
    }
    map.set(key, next)
    return next
  }

  /**
   * Marks account-scoped sections (backpack & balances) stale after a write or mismatch
   * while preserving the room's store catalog so active store tabs never blank out.
   */
  invalidateAccountSections(
    provider: Pick<RegisteredGiftProvider, 'key' | 'generation' | 'contribution'>,
    target: Pick<PluginGiftTargetContext, 'accountId' | 'sessionIdentity' | 'roomId' | 'loggedIn'>,
  ): void {
    const key = giftDisplayCacheKey(provider, target)
    if (!key) return
    const map = this.bucket(provider, false)
    const prev = map?.get(key)
    if (!prev) return
    map!.set(key, {
      ...prev,
      backpackUpdatedAt: null,
      balanceUpdatedAt: null,
    })
  }

  invalidate(
    provider: Pick<RegisteredGiftProvider, 'key' | 'generation' | 'contribution'>,
    target: Pick<PluginGiftTargetContext, 'accountId' | 'sessionIdentity' | 'roomId' | 'loggedIn'>,
  ): void {
    const key = giftDisplayCacheKey(provider, target)
    if (!key) return
    this.bucket(provider, false)?.delete(key)
  }

  clearProvider(provider: Pick<RegisteredGiftProvider, 'contribution'>): void {
    this.byContribution.get(provider.contribution)?.clear()
  }
}

export const giftDisplayCache = new GiftDisplayCache()
