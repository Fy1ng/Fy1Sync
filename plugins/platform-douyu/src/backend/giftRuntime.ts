/**
 * Native Douyu Gift Backend Runtime inside `fy1.platform-douyu`.
 *
 * Exposes all 9 Native Gift Panel RPC handlers (`getInventory`, `getGiftCatalog`,
 * `getGiftBalance`, `quickSendFreeInventory`, `getGiftExecutionState`,
 * `previewInventoryGift`, `previewPurchaseGift`, `executeGiftPlan`, `cancelGiftPlan`)
 * and `gift-execution` push events.
 *
 * Uses `platform-douyu`'s own `DouyuRoomResolver` directly so room validation never
 * re-enters `ctx.douyu.resolveRoom`.
 */

import type { PluginBackendContext } from '../../../../packages/plugin-sdk'
import { DOUYU_PLATFORM_ID, type DouyuAccountsSnapshot } from './constants'
import {
  ambientLeaseScope,
  createPluginNetFetch,
  createPluginTaskBridge,
  isDouyuAccountId,
  validGiftDouyuRoom as validDouyuRoom,
  type DouyuTasksSnapshot,
  type ProxyConfig,
  type ResolveDouyuGiftRoom,
} from './giftShim'
import { DouyuBackpackGateway } from './backpackGateway'
import { DouyuGiftPurchaseGateway } from './giftPurchaseGateway'
import { DouyuInventoryService } from './inventoryService'
import { DouyuGiftPlanService } from './giftPlanService'
import type { DouyuGiftBalanceRead, DouyuGiftCatalog, DouyuInventorySnapshot } from './inventoryTypes'
import type { DouyuRoomResolver } from './roomResolver'

const DOUYU_GIFT_PROXY_HOSTS = [
  'www.douyu.com',
  '*.douyu.com',
  'gift.douyucdn.cn',
  '*.douyucdn.cn',
]

const GIFT_PROXY_CONFIG: ProxyConfig = {
  enabled: true,
  hosts: DOUYU_GIFT_PROXY_HOSTS,
  allowNonStandardPorts: false,
  maxRedirects: 0,
  requestTimeoutMs: 15_000,
}

const INVENTORY_CACHE_TTL_MS = 15_000
const BALANCE_CACHE_TTL_MS = 20_000
const CATALOG_CACHE_TTL_MS = 5 * 60_000
const MAX_CACHED_CATALOGS = 16
const MAX_CACHED_BALANCES = 16

interface CachedInventoryEntry {
  readonly value: DouyuInventorySnapshot
  readonly cachedAt: number
  readonly accountEpoch: number
  readonly roomEpoch: number
  readonly writeEpoch: number
}

interface CachedBalanceEntry {
  readonly value: DouyuGiftBalanceRead
  readonly cachedAt: number
  readonly accountEpoch: number
  readonly roomEpoch: number
  readonly writeEpoch: number
}

interface CachedCatalogEntry {
  readonly value: DouyuGiftCatalog
  readonly cachedAt: number
}

function fail(code: string, message: string): never {
  const err = new Error(message) as Error & { code?: string }
  err.code = code
  throw err
}

export interface DouyuGiftRuntime {
  readonly dispose: () => void
}

export async function createDouyuGiftRuntime(
  ctx: PluginBackendContext,
  deps: { readonly roomResolver: Pick<DouyuRoomResolver, 'resolve'> },
): Promise<DouyuGiftRuntime> {
  let disposed = false
  let accountEpoch = 0
  let roomEpoch = 0
  let writeEpoch = 0
  let accountsSnapshot: DouyuAccountsSnapshot = { activeAccountId: null, accounts: [] }
  let tasksSnapshot: DouyuTasksSnapshot = {
    activeAccountId: null,
    currentRoom: null,
    retainedRooms: [],
    runtime: { foreground: false, locked: false, suspended: false },
    tasks: [],
  }

  const inventoryCache = new Map<string, CachedInventoryEntry>()
  const balanceCache = new Map<string, CachedBalanceEntry>()
  const balanceFlights = new Map<string, Promise<DouyuGiftBalanceRead>>()
  const catalogCache = new Map<string, CachedCatalogEntry>()
  const catalogFlights = new Map<string, Promise<DouyuGiftCatalog>>()
  const disposers: Array<() => void> = []

  const taskBridge = createPluginTaskBridge(ctx, tasksSnapshot)

  const invalidateAllCaches = () => {
    inventoryCache.clear()
    balanceCache.clear()
    balanceFlights.clear()
  }

  let inventoryService: DouyuInventoryService | null = null
  let giftPlanService: DouyuGiftPlanService | null = null

  const cleanup = () => {
    disposed = true
    for (const off of disposers.splice(0)) {
      try { off() } catch { /* Teardown is idempotent. */ }
    }
    inventoryService?.dispose()
    giftPlanService?.dispose()
    inventoryCache.clear()
    balanceCache.clear()
    balanceFlights.clear()
    catalogCache.clear()
    catalogFlights.clear()
  }

  try {
  // Subscribe to host events BEFORE fetching initial snapshots so no transitions are missed.
  disposers.push(ctx.onHostEvent('douyu:accounts', (raw) => {
    const payload = raw as { accountEpoch?: number; snapshot?: DouyuAccountsSnapshot } | null
    if (!payload || typeof payload.accountEpoch !== 'number' || payload.accountEpoch < accountEpoch) return
    const prevActive = accountsSnapshot.activeAccountId
    accountEpoch = payload.accountEpoch
    if (payload.snapshot) accountsSnapshot = payload.snapshot
    invalidateAllCaches()
    if (prevActive && prevActive !== accountsSnapshot.activeAccountId) {
      inventoryService?.invalidate(prevActive)
      giftPlanService?.invalidate(prevActive)
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:accountEvent', (raw) => {
    const payload = raw as { accountEpoch?: number; event?: { type?: string; accountId?: string } } | null
    if (!payload) return
    if (typeof payload.accountEpoch === 'number' && payload.accountEpoch > accountEpoch) {
      accountEpoch = payload.accountEpoch
    }
    invalidateAllCaches()
    const ev = payload.event
    if (ev?.accountId && (ev.type === 'invalidated' || ev.type === 'removed')) {
      inventoryService?.invalidate(ev.accountId)
      giftPlanService?.invalidate(ev.accountId)
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:tasks', (raw) => {
    const payload = raw as { roomEpoch?: number; writeEpoch?: number; snapshot?: DouyuTasksSnapshot } | null
    if (!payload) return
    const prevRoom = tasksSnapshot.currentRoom
    const roomEpochChanged = typeof payload.roomEpoch === 'number' && payload.roomEpoch > roomEpoch
    if (roomEpochChanged) roomEpoch = payload.roomEpoch!
    if (typeof payload.writeEpoch === 'number' && payload.writeEpoch > writeEpoch) writeEpoch = payload.writeEpoch
    invalidateAllCaches()
    if (payload.snapshot) {
      tasksSnapshot = payload.snapshot
      taskBridge.updateSnapshot(payload.snapshot)
    }
    if (roomEpochChanged || prevRoom !== tasksSnapshot.currentRoom) {
      giftPlanService?.invalidateRoom(prevRoom)
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:writeSettled', (raw) => {
    const payload = raw as { writeEpoch?: number } | null
    if (typeof payload?.writeEpoch === 'number' && payload.writeEpoch > writeEpoch) {
      writeEpoch = payload.writeEpoch
    }
    invalidateAllCaches()
  }))

  disposers.push(ctx.onHostEvent('douyu:leaseAborted', (raw) => {
    const payload = raw as { leaseId?: string } | null
    if (typeof payload?.leaseId === 'string') {
      taskBridge.notifyLeaseAborted(payload.leaseId)
    }
  }))

  disposers.push(ctx.onHostEvent('auth:changed', (raw) => {
    const platform = raw && typeof raw === 'object' ? (raw as { platform?: unknown }).platform : undefined
    if (!platform || platform === DOUYU_PLATFORM_ID) {
      invalidateAllCaches()
    }
  }))

  // Fetch initial versioned snapshots (tolerant of minimal synthetic test contexts).
  const [initAccounts, initTasks] = await Promise.all([
    typeof ctx.douyu?.getAccountsSnapshot === 'function'
      ? ctx.douyu.getAccountsSnapshot().catch(() => null)
      : Promise.resolve(null),
    typeof ctx.douyu?.getTasksSnapshot === 'function'
      ? ctx.douyu.getTasksSnapshot().catch(() => null)
      : Promise.resolve(null),
  ])
  if (initAccounts && initAccounts.accountEpoch >= accountEpoch) {
    accountEpoch = initAccounts.accountEpoch
    accountsSnapshot = (initAccounts.snapshot as DouyuAccountsSnapshot) ?? { activeAccountId: null, accounts: [] }
  }
  if (initTasks) {
    const tasksFresh = initTasks.roomEpoch >= roomEpoch && initTasks.writeEpoch >= writeEpoch
    if (initTasks.roomEpoch >= roomEpoch) roomEpoch = initTasks.roomEpoch
    if (initTasks.writeEpoch >= writeEpoch) writeEpoch = initTasks.writeEpoch
    if (tasksFresh && initTasks.snapshot) {
      tasksSnapshot = initTasks.snapshot as DouyuTasksSnapshot
      taskBridge.updateSnapshot(tasksSnapshot)
    }
  }

  const syncAccountReady = (id: string): boolean => {
    if (disposed || accountsSnapshot.activeAccountId !== id) return false
    const acc = accountsSnapshot.accounts.find(item => item.id === id)
    return Boolean(acc?.login.loggedIn)
  }

  const requireReadyAccount = async (accountId: string): Promise<number> => {
    if (!isDouyuAccountId(accountId)) fail('invalid-arguments', '账号参数无效')
    const check = await ctx.douyu.isAccountReady(accountId)
    if (check.accountEpoch > accountEpoch) accountEpoch = check.accountEpoch
    if (!check.ready || !syncAccountReady(accountId)) {
      fail('account-changed', '请先登录并激活所选斗鱼账号')
    }
    return check.accountEpoch
  }

  const pluginFetch = createPluginNetFetch(ctx, () => accountsSnapshot.activeAccountId)
  const cookieHeader = async (id: string, url: string) => (await ctx.douyu.getCookieHeader(id, url)) ?? ''

  // Resolve directly through platform-douyu's own DouyuRoomResolver (NEVER ctx.douyu.resolveRoom!).
  const resolveRoom: ResolveDouyuGiftRoom = async (input: string) => {
    const result = await deps.roomResolver.resolve(input, undefined, 'api')
    if (result.ok) {
      return {
        ok: true,
        identity: {
          room: result.identity.room,
          inputRoom: result.identity.inputRoom,
        },
      }
    }
    return {
      ok: false,
      failure: {
        code: result.failure.code,
        message: result.failure.message,
      },
    }
  }

  const backpack = new DouyuBackpackGateway({
    proxy: GIFT_PROXY_CONFIG,
    cookieHeader,
    request: pluginFetch,
  })
  const purchase = new DouyuGiftPurchaseGateway(
    {
      proxy: GIFT_PROXY_CONFIG,
      cookieHeader,
      request: pluginFetch,
    },
    (id, room) => ctx.douyu.inspectBalance(id, room) as Promise<DouyuGiftBalanceRead>,
    Date.now,
    { maxBackwardClockSkewMs: 500 },
  )

  inventoryService = new DouyuInventoryService({
    gateway: backpack,
    tasks: taskBridge.port,
    accountReady: syncAccountReady,
    resolveRoom,
  })

  giftPlanService = new DouyuGiftPlanService({
    gateway: backpack,
    purchase,
    tasks: taskBridge.port,
    accountReady: syncAccountReady,
    resolveRoom,
    contextVersion: () => `${accountEpoch}:${roomEpoch}`,
    onExecutionState: (state) => { ctx.emit('gift-execution', state) },
  })

  const readCatalog = (room: string, refresh = false): Promise<DouyuGiftCatalog> => {
    if (!refresh) {
      const cached = catalogCache.get(room)
      if (cached && Date.now() - cached.cachedAt <= CATALOG_CACHE_TTL_MS) {
        return Promise.resolve(structuredClone(cached.value))
      }
    }
    const existing = catalogFlights.get(room)
    if (existing) return existing
    if (catalogFlights.size >= 4) fail('busy', '礼物目录查询较多，请稍后再试')
    const controller = new AbortController()
    const work = purchase.readCatalog(room, controller.signal).then((catalog) => {
      if (!disposed) {
        if (catalogCache.has(room)) catalogCache.delete(room)
        while (catalogCache.size >= MAX_CACHED_CATALOGS) {
          const oldest = catalogCache.keys().next().value
          if (!oldest) break
          catalogCache.delete(oldest)
        }
        catalogCache.set(room, { value: structuredClone(catalog), cachedAt: Date.now() })
        const prices = catalog.items.flatMap(item => item.unitPrice?.currency === 'YUCHI'
          ? [{
              kind: 'gift' as const,
              id: item.giftId,
              amountMinor: item.unitPrice.amountMinor,
              currency: 'YUCHI' as const,
              checkedAt: catalog.checkedAt,
              source: 'https://gift.douyucdn.cn/api/gift/v5/web/list',
            }]
          : [])
        if (prices.length > 0) void ctx.douyu.reportGiftPrices(room, prices).catch(() => {})
      }
      return catalog
    }).finally(() => {
      if (catalogFlights.get(room) === work) catalogFlights.delete(room)
    })
    catalogFlights.set(room, work)
    return work
  }

  disposers.push(ctx.handle('getInventory', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; room?: unknown; refresh?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '账号参数无效')
    const accountId = args.accountId
    const targetRoom = args.room === undefined ? taskBridge.port.snapshot().currentRoom : args.room
    if (!validDouyuRoom(targetRoom)) fail('invalid-arguments', '目标房间无效')
    await requireReadyAccount(accountId)

    const key = `${accountId}:${targetRoom}`
    const startAccountEpoch = accountEpoch
    const startRoomEpoch = roomEpoch
    const startWriteEpoch = writeEpoch

    if (!args.refresh) {
      const cached = inventoryCache.get(key)
      if (
        cached
        && Date.now() - cached.cachedAt <= INVENTORY_CACHE_TTL_MS
        && cached.accountEpoch === startAccountEpoch
        && cached.roomEpoch === startRoomEpoch
        && cached.writeEpoch === startWriteEpoch
      ) {
        return structuredClone(cached.value)
      }
    }

    const value = await ambientLeaseScope.run(
      { accountId },
      () => inventoryService!.read(accountId, targetRoom),
    )

    if (
      !disposed
      && accountEpoch === startAccountEpoch
      && roomEpoch === startRoomEpoch
      && writeEpoch === startWriteEpoch
      && syncAccountReady(accountId)
    ) {
      inventoryCache.set(key, {
        value: structuredClone(value),
        cachedAt: Date.now(),
        accountEpoch: startAccountEpoch,
        roomEpoch: startRoomEpoch,
        writeEpoch: startWriteEpoch,
      })
    }
    return value
  }))

  disposers.push(ctx.handle('getGiftCatalog', async (raw) => {
    const args = (raw ?? {}) as { room?: unknown; refresh?: unknown }
    if (!validDouyuRoom(args.room)) fail('invalid-arguments', '房间参数无效')
    return readCatalog(args.room, Boolean(args.refresh))
  }))

  disposers.push(ctx.handle('getGiftBalance', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; room?: unknown; refresh?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '账号参数无效')
    const accountId = args.accountId
    const targetRoom = args.room === undefined ? taskBridge.port.snapshot().currentRoom : args.room
    if (!validDouyuRoom(targetRoom)) fail('invalid-arguments', '目标房间无效')
    await requireReadyAccount(accountId)

    const key = `${accountId}:${targetRoom}`
    const startAccountEpoch = accountEpoch
    const startRoomEpoch = roomEpoch
    const startWriteEpoch = writeEpoch

    if (!args.refresh) {
      const cached = balanceCache.get(key)
      if (
        cached
        && Date.now() - cached.cachedAt <= BALANCE_CACHE_TTL_MS
        && cached.accountEpoch === startAccountEpoch
        && cached.roomEpoch === startRoomEpoch
        && cached.writeEpoch === startWriteEpoch
      ) {
        return structuredClone(cached.value)
      }
      const inFlight = balanceFlights.get(key)
      if (inFlight) return structuredClone(await inFlight)
    }

    const work = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15_000)
      try {
        const value = await ambientLeaseScope.run(
          { accountId },
          () => purchase.readBalance(accountId, targetRoom, controller.signal),
        )
        if (
          !disposed
          && accountEpoch === startAccountEpoch
          && roomEpoch === startRoomEpoch
          && writeEpoch === startWriteEpoch
          && syncAccountReady(accountId)
        ) {
          if (balanceCache.has(key)) balanceCache.delete(key)
          while (balanceCache.size >= MAX_CACHED_BALANCES) {
            const oldest = balanceCache.keys().next().value
            if (!oldest) break
            balanceCache.delete(oldest)
          }
          balanceCache.set(key, {
            value: structuredClone(value),
            cachedAt: Date.now(),
            accountEpoch: startAccountEpoch,
            roomEpoch: startRoomEpoch,
            writeEpoch: startWriteEpoch,
          })
        }
        return value
      } finally {
        clearTimeout(timer)
      }
    })().finally(() => {
      if (balanceFlights.get(key) === work) balanceFlights.delete(key)
    })
    if (!args.refresh) balanceFlights.set(key, work)
    return structuredClone(await work)
  }))

  disposers.push(ctx.handle('quickSendFreeInventory', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; input?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '账号参数无效')
    const accountId = args.accountId
    await requireReadyAccount(accountId)
    try {
      return await giftPlanService!.quickSendFree(accountId, args.input)
    } finally {
      invalidateAllCaches()
    }
  }))

  disposers.push(ctx.handle('getGiftExecutionState', () => giftPlanService!.executionState()))

  disposers.push(ctx.handle('previewInventoryGift', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; input?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '账号参数无效')
    const accountId = args.accountId
    await requireReadyAccount(accountId)
    return ambientLeaseScope.run({ accountId }, () => giftPlanService!.previewInventory(accountId, args.input))
  }))

  disposers.push(ctx.handle('previewPurchaseGift', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; input?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '账号参数无效')
    const accountId = args.accountId
    await requireReadyAccount(accountId)
    return ambientLeaseScope.run({ accountId }, () => giftPlanService!.previewPurchase(accountId, args.input))
  }))

  disposers.push(ctx.handle('executeGiftPlan', async (raw) => {
    const planId = (raw as { planId?: unknown } | null)?.planId
    if (typeof planId !== 'string' || !planId) fail('invalid-arguments', '确认单无效')
    try {
      return await giftPlanService!.execute(planId)
    } finally {
      invalidateAllCaches()
    }
  }))

  disposers.push(ctx.handle('cancelGiftPlan', (raw) => {
    const planId = (raw as { planId?: unknown } | null)?.planId
    if (typeof planId !== 'string' || !planId) fail('invalid-arguments', '确认单无效')
    return giftPlanService!.cancel(planId)
  }))

  return {
    dispose: cleanup,
  }
  } catch (error) {
    cleanup()
    throw error
  }
}
