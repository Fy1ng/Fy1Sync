/**
 * DouyuEx Pilot Plugin — Backend Entrypoint.
 * Hosts batch automations, backpack inventory & gifting plans, fan-badge renewal,
 * and badge-age reads inside Fy1Sync's UtilityProcess plugin worker.
 */

import type { PluginBackendContext } from '../../../../packages/plugin-sdk'
import {
  ambientLeaseScope,
  createPluginNetFetch,
  createPluginTaskBridge,
  isDouyuAccountId,
  validDouyuRoom,
  type DouyuAccountsSnapshot,
  type DouyuFollowedRooms,
  type DouyuRoomResult,
  type DouyuTasksSnapshot,
  type ProxyConfig,
} from './coreShim'
import { AutomationManager, type AutomationStorage, type CreateAutomation } from './automationManager'
import { DOUYU_CHECK_IN_KINDS } from './automationTypes'
import { DouyuCheckInActions } from './checkInActions'
import { DouyuLevelRewardActions } from './levelRewardActions'
import { DouyuBackpackGateway } from './backpackGateway'
import { DouyuGiftPurchaseGateway } from './giftPurchaseGateway'
import { DouyuInventoryService } from './inventoryService'
import { DouyuGiftPlanService } from './giftPlanService'
import { DouyuRenewalService, readRenewalQuantities, readRenewalRooms } from './renewalService'
import { parseRenewalTargets } from './renewalInventory'
import { QuickSignRunner, QUICK_SIGN_KINDS, isQuickSignKind, type QuickSignKind } from './quickSignRunner'
import type { DouyuGiftBalanceRead, DouyuGiftCatalog, DouyuInventorySnapshot } from './inventoryTypes'

const DOUYU_PROXY_HOSTS = [
  'www.douyu.com',
  '*.douyu.com',
  'gift.douyucdn.cn',
  '*.douyucdn.cn',
  'yuba.douyu.com',
  'mapi-yuba.douyu.com',
]

const PLUGIN_PROXY_CONFIG: ProxyConfig = {
  enabled: true,
  hosts: DOUYU_PROXY_HOSTS,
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

let activeCleanup: (() => void) | null = null

function fail(code: string, message: string): never {
  const err = new Error(message) as Error & { code?: string }
  err.code = code
  throw err
}

export async function activate(ctx: PluginBackendContext): Promise<void> {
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

  // Subscribe to host events BEFORE fetching initial snapshots so no transitions are missed.
  const invalidateAllCaches = () => {
    inventoryCache.clear()
    balanceCache.clear()
    balanceFlights.clear()
  }

  let automations: AutomationManager | null = null
  let quickSign: QuickSignRunner | null = null
  let inventoryService: DouyuInventoryService | null = null
  let giftPlanService: DouyuGiftPlanService | null = null
  let renewalService: DouyuRenewalService | null = null

  disposers.push(ctx.onHostEvent('douyu:accounts', (raw) => {
    const payload = raw as { accountEpoch?: number; snapshot?: DouyuAccountsSnapshot } | null
    if (!payload || typeof payload.accountEpoch !== 'number' || payload.accountEpoch < accountEpoch) return
    const prevActive = accountsSnapshot.activeAccountId
    accountEpoch = payload.accountEpoch
    if (payload.snapshot) accountsSnapshot = payload.snapshot
    invalidateAllCaches()
    if (prevActive && prevActive !== accountsSnapshot.activeAccountId) {
      automations?.invalidateAccount(prevActive)
      quickSign?.invalidateAccount(prevActive)
      inventoryService?.invalidate(prevActive)
      giftPlanService?.invalidate(prevActive)
      renewalService?.invalidate(prevActive)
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
      if (ev.type === 'removed') automations?.removeAccount(ev.accountId)
      else automations?.invalidateAccount(ev.accountId)
      quickSign?.invalidateAccount(ev.accountId)
      inventoryService?.invalidate(ev.accountId)
      giftPlanService?.invalidate(ev.accountId)
      renewalService?.invalidate(ev.accountId)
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

  // Fetch initial versioned snapshots.
  const [initAccounts, initTasks] = await Promise.all([
    ctx.douyu.getAccountsSnapshot(),
    ctx.douyu.getTasksSnapshot(),
  ])
  if (initAccounts.accountEpoch >= accountEpoch) {
    accountEpoch = initAccounts.accountEpoch
    accountsSnapshot = initAccounts.snapshot as DouyuAccountsSnapshot
  }
  if (initTasks.roomEpoch >= roomEpoch) roomEpoch = initTasks.roomEpoch
  if (initTasks.writeEpoch >= writeEpoch) writeEpoch = initTasks.writeEpoch
  tasksSnapshot = initTasks.snapshot as DouyuTasksSnapshot
  taskBridge.updateSnapshot(tasksSnapshot)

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
  const resolveRoom = (input: string) => ctx.douyu.resolveRoom(input) as Promise<DouyuRoomResult>

  const actionDeps = {
    proxy: PLUGIN_PROXY_CONFIG,
    cookieHeader,
    request: pluginFetch,
    readFollowedRooms: (id: string) => ctx.douyu.readFollowedRooms(id) as Promise<DouyuFollowedRooms>,
    log: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => {
      if (level === 'error') ctx.log.error(message, detail)
      else if (level === 'warn') ctx.log.warn(message, detail)
      else ctx.log.info(message, detail)
    },
  }
  const checkIns = new DouyuCheckInActions(actionDeps)
  const rewards = new DouyuLevelRewardActions(actionDeps)

  // One-time non-destructive migration of legacy `<userData>/douyu/automations.json`.
  let initialAutomationsRaw: unknown = undefined
  try {
    initialAutomationsRaw = await ctx.storage.readJson<AutomationStorage>('automations.json')
  } catch {
    const backup = await ctx.storage.quarantineCorrupt('automations.json')
    ctx.log.warn('插件批量任务配置损坏，已备份原文件并重置', { backup })
  }
  if (initialAutomationsRaw === undefined) {
    try {
      const legacy = await ctx.douyu.readLegacyAutomations()
      if (legacy.exists && !legacy.corrupt && legacy.raw !== undefined) {
        initialAutomationsRaw = legacy.raw
        await ctx.storage.writeJson('automations.json', legacy.raw)
        ctx.log.info('已从旧版核心配置一次性迁移批量任务（原文件已保留）')
      }
    } catch {
      // Non-fatal: start fresh if legacy read fails.
    }
  }

  // Reconcile migrated/loaded tasks against currently existing accounts.
  const existingAccountIds = new Set(accountsSnapshot.accounts.map(a => a.id))
  if (initialAutomationsRaw && typeof initialAutomationsRaw === 'object') {
    const candidate = initialAutomationsRaw as { version?: unknown; tasks?: unknown }
    if (candidate.version === 1 && Array.isArray(candidate.tasks) && existingAccountIds.size > 0) {
      const filtered = candidate.tasks.filter(
        item => item && typeof item === 'object' && typeof (item as { accountId?: unknown }).accountId === 'string'
          && existingAccountIds.has((item as { accountId: string }).accountId),
      )
      if (filtered.length !== candidate.tasks.length) {
        initialAutomationsRaw = { version: 1, tasks: filtered }
      }
    }
  }

  let persistQueue: Promise<void> = Promise.resolve()
  const persistAutomations = (value: AutomationStorage) => {
    persistQueue = persistQueue.then(
      () => ctx.storage.writeJson('automations.json', value),
      () => ctx.storage.writeJson('automations.json', value),
    )
    void persistQueue.catch((err) => {
      ctx.log.error('保存批量任务配置失败', err instanceof Error ? err.message : String(err))
    })
  }

  try {
    automations = new AutomationManager({
      queue: taskBridge.port,
      load: () => initialAutomationsRaw,
      save: persistAutomations,
      run: (request, signal) => (DOUYU_CHECK_IN_KINDS as readonly string[]).includes(request.kind)
        ? checkIns.run(request, signal)
        : rewards.run(request, signal),
      forget: (id) => { checkIns.forget(id); rewards.forget(id) },
    })
  } catch {
    await ctx.storage.quarantineCorrupt('automations.json')
    automations = new AutomationManager({
      queue: taskBridge.port,
      load: () => undefined,
      save: persistAutomations,
      run: (request, signal) => (DOUYU_CHECK_IN_KINDS as readonly string[]).includes(request.kind)
        ? checkIns.run(request, signal)
        : rewards.run(request, signal),
      forget: (id) => { checkIns.forget(id); rewards.forget(id) },
    })
  }

  disposers.push(automations.subscribe((snapshot) => {
    ctx.emit('automations', snapshot)
  }))

  quickSign = new QuickSignRunner({
    queue: taskBridge.port,
    run: (request, signal) => (DOUYU_CHECK_IN_KINDS as readonly string[]).includes(request.kind)
      ? checkIns.run(request, signal)
      : rewards.run(request, signal),
    forget: (id) => { checkIns.forget(id); rewards.forget(id) },
    readFanBadgeRooms: async (accountId, signal) => {
      const response = await ambientLeaseScope.run({ accountId }, () => backpack.readBadges(accountId, signal))
      return parseRenewalTargets(response.html).map(item => item.room)
    },
  })
  disposers.push(quickSign.subscribe((snapshot) => {
    ctx.emit('quick-sign', snapshot)
  }))

  const backpack = new DouyuBackpackGateway({
    proxy: PLUGIN_PROXY_CONFIG,
    cookieHeader,
    request: pluginFetch,
  })
  const purchase = new DouyuGiftPurchaseGateway(
    {
      proxy: PLUGIN_PROXY_CONFIG,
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

  renewalService = new DouyuRenewalService({
    gateway: backpack,
    tasks: taskBridge.port,
    accountReady: syncAccountReady,
    resolveRoom,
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

  // Register RPC handlers (zero Main IPC whitelist changes needed!).
  disposers.push(ctx.handle('getAutomations', () => automations!.snapshot()))

  disposers.push(ctx.handle('createAutomation', async (raw) => {
    const args = raw as CreateAutomation | null
    if (!args || !isDouyuAccountId(args.accountId) || !accountsSnapshot.accounts.some(a => a.id === args.accountId)) {
      fail('invalid-arguments', '批量任务账号参数无效')
    }
    const snapshot = automations!.create(args)
    await persistQueue
    return snapshot
  }))

  disposers.push(ctx.handle('startAutomation', async (raw) => {
    const id = (raw as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || !id) fail('invalid-arguments', '批量任务参数无效')
    const task = automations!.snapshot().tasks.find(item => item.id === id)
    if (!task) fail('not-found', '批量任务不存在')
    await requireReadyAccount(task.accountId)
    return automations!.start(id)
  }))

  disposers.push(ctx.handle('pauseAutomation', (raw) => {
    const id = (raw as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || !id) fail('invalid-arguments', '批量任务参数无效')
    return automations!.pause(id)
  }))

  disposers.push(ctx.handle('removeAutomation', async (raw) => {
    const id = (raw as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || !id) fail('invalid-arguments', '批量任务参数无效')
    const snapshot = automations!.remove(id)
    await persistQueue
    return snapshot
  }))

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

    // Only populate cache if none of the epochs advanced while the read was in flight.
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
    const result = await giftPlanService!.quickSendFree(accountId, args.input)
    invalidateAllCaches()
    return result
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
    const result = await giftPlanService!.execute(planId)
    invalidateAllCaches()
    return result
  }))

  disposers.push(ctx.handle('cancelGiftPlan', (raw) => {
    const planId = (raw as { planId?: unknown } | null)?.planId
    if (typeof planId !== 'string' || !planId) fail('invalid-arguments', '确认单无效')
    return giftPlanService!.cancel(planId)
  }))

  disposers.push(ctx.handle('getRenewalTargets', async (raw) => {
    const accountId = (raw as { accountId?: unknown } | null)?.accountId
    if (!isDouyuAccountId(accountId)) fail('invalid-arguments', '账号参数无效')
    await requireReadyAccount(accountId)
    return ambientLeaseScope.run({ accountId }, () => renewalService!.targets(accountId))
  }))

  disposers.push(ctx.handle('previewRenewal', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; rooms?: unknown; quantity?: unknown; quantities?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '续牌参数无效')
    const accountId = args.accountId
    const rooms = readRenewalRooms(args.rooms)
    const quantities = readRenewalQuantities(args.quantities, rooms)
    if (typeof args.quantity !== 'number' || !Number.isSafeInteger(args.quantity) || args.quantity < 1 || args.quantity > 1000) {
      fail('invalid-arguments', '赠送数量无效')
    }
    await requireReadyAccount(accountId)
    return ambientLeaseScope.run(
      { accountId },
      () => renewalService!.preview(accountId, rooms, args.quantity as number, quantities),
    )
  }))

  disposers.push(ctx.handle('previewRenewalEqual', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; rooms?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '续牌参数无效')
    const accountId = args.accountId
    await requireReadyAccount(accountId)
    return ambientLeaseScope.run({ accountId }, () => renewalService!.previewEqual(accountId, args.rooms))
  }))

  disposers.push(ctx.handle('executeRenewal', async (raw) => {
    const planId = (raw as { planId?: unknown } | null)?.planId
    if (typeof planId !== 'string' || !planId) fail('invalid-arguments', '核对单无效')
    const result = await renewalService!.execute(planId)
    invalidateAllCaches()
    return result
  }))

  disposers.push(ctx.handle('cancelRenewal', (raw) => {
    const planId = (raw as { planId?: unknown } | null)?.planId
    if (typeof planId !== 'string' || !planId) fail('invalid-arguments', '核对单无效')
    return renewalService!.cancel(planId)
  }))

  disposers.push(ctx.handle('getQuickSignState', () => quickSign!.snapshot()))

  disposers.push(ctx.handle('startQuickSign', async (raw) => {
    const args = (raw ?? {}) as { accountId?: unknown; liveOnly?: unknown; room?: unknown; kinds?: unknown }
    if (!isDouyuAccountId(args.accountId)) fail('invalid-arguments', '账号参数无效')
    await requireReadyAccount(args.accountId)
    const rawKinds = Array.isArray(args.kinds) && args.kinds.length > 0 ? args.kinds : [...QUICK_SIGN_KINDS]
    const kinds = rawKinds.filter(isQuickSignKind) as QuickSignKind[]
    if (kinds.length === 0) fail('invalid-arguments', '请至少选择一项签到内容')
    const room = typeof args.room === 'string' && validDouyuRoom(args.room)
      ? args.room
      : taskBridge.port.snapshot().currentRoom
    return quickSign!.start({
      accountId: args.accountId,
      liveOnly: args.liveOnly !== false,
      room: room && validDouyuRoom(room) ? room : null,
      kinds,
    })
  }))

  disposers.push(ctx.handle('cancelQuickSign', () => quickSign!.cancel()))

  disposers.push(ctx.handle('getBadgeAges', async (raw) => {
    const accountId = (raw as { accountId?: unknown } | null)?.accountId
    if (!isDouyuAccountId(accountId)) fail('invalid-arguments', '账号参数无效')
    await requireReadyAccount(accountId)
    return ctx.douyu.readBadgeAges(accountId)
  }))

  activeCleanup = () => {
    disposed = true
    for (const off of disposers.splice(0)) {
      try { off() } catch { /* Ignore cleanup errors. */ }
    }
    automations?.dispose()
    quickSign?.dispose()
    inventoryService?.dispose()
    giftPlanService?.dispose()
    renewalService?.dispose()
    inventoryCache.clear()
    balanceCache.clear()
    balanceFlights.clear()
    catalogCache.clear()
    catalogFlights.clear()
  }

  ctx.log.info('DouyuEx 试点插件后端已激活')
}

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}
