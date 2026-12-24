import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendContext, PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { createDouyuGiftRuntime } from './giftRuntime'
import type { DouyuRoomResult } from './roomResolver'

const VALID_COOKIE =
  'acf_uid=10086; dy_did=abcdef0123456789abcdef0123456789; acf_username=tester; acf_auth_wl=validtoken123; acf_ccn=xsrf1'

function createGiftTestHarness(options?: {
  initialStock?: number
  onNetRequest?: (req: PluginNetRequest) => Promise<PluginNetResponse>
}) {
  let stock = options?.initialStock ?? 5
  const handlers = new Map<string, (args: unknown) => unknown>()
  const hostListeners = new Map<string, Set<(data: unknown) => void>>()
  const emittedEvents: Array<{ topic: string; data: unknown }> = []
  const reportedPrices: Array<{ room: string; prices: readonly unknown[] }> = []
  const resolveRoomSpy = vi.fn(async (input: string): Promise<DouyuRoomResult> => ({
    ok: true,
    identity: { room: input, inputRoom: input },
  }))
  const forbiddenBridgeResolveRoomSpy = vi.fn(async () => {
    throw Object.assign(new Error('reentrant-platform-call'), { code: 'reentrant-platform-call' })
  })
  const acquireLeaseSpy = vi.fn(async () => ({
    status: 'granted' as const,
    operationId: 'op-1',
    leaseId: 'lease-1',
  }))
  const releaseLeaseSpy = vi.fn(async () => ({ released: true, settled: true }))
  const inspectBalanceSpy = vi.fn(async () => ({
    uid: '10086',
    checkedAt: Date.now(),
    balances: { YUCHI: 1850, YUWAN: 3420 },
  }))
  const netRequests: PluginNetRequest[] = []

  const defaultNetRequest = async (req: PluginNetRequest): Promise<PluginNetResponse> => {
    netRequests.push(req)
    const parsed = new URL(req.url)
    if (parsed.pathname === '/japi/prop/backpack/web/v5') {
      const expiresSoonSec = Math.floor(Date.now() / 1000) + 3600
      return {
        status: 200,
        ok: true,
        url: req.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          error: 0,
          data: {
            list: [
              ...(stock > 0
                ? [{
                    id: 268,
                    name: '粉丝荧光棒',
                    count: stock,
                    met: expiresSoonSec,
                    expiry: 1,
                    propType: 2,
                    isClick: 1,
                    isValuable: 0,
                    priceType: 2,
                    price: 10,
                    intimate: 1,
                    batchInfo: { '1': { batchNum: 1 }, '10': { batchNum: 10 } },
                  }]
                : []),
              {
                id: 777,
                name: '办卡道具',
                count: 2,
                met: -1,
                propType: 1,
                isClick: 1,
                isValuable: 1,
                priceType: 'YUCHI',
                price: 600,
                intimate: 60,
                batchInfo: { '1': { batchNum: 1 } },
              },
            ],
          },
        }),
        dispatched: true,
      }
    }
    if (parsed.pathname === '/api/gift/v5/web/list') {
      return {
        status: 200,
        ok: true,
        url: req.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          error: 0,
          data: {
            onceLimit: 500000,
            giftList: [
              {
                id: 20002,
                name: '办卡',
                picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                basicInfo: { giftType: 0, guardLevel: 0, giftPic: '/card.png' },
                priceInfo: { priceType: 'YUCHI', price: 600 },
                donateStatus: 1,
                defaultSkinId: 9,
                fansLevel: 0,
                countLimit: 100,
                isBatchLimited: 0,
                startTime: 0,
                endTime: 0,
              },
            ],
          },
        }),
        dispatched: true,
      }
    }
    if (parsed.pathname === '/japi/prop/donate/mainsite/v5' && req.method === 'POST') {
      const params = new URLSearchParams(typeof req.body === 'string' ? req.body : '')
      const qty = Number(params.get('propCount') ?? '0')
      const propId = params.get('propId') ?? ''
      stock -= qty
      return {
        status: 200,
        ok: true,
        url: req.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          error: 0,
          data: { usedProp: { id: Number(propId), propType: propId === '268' ? 2 : 1 }, list: [], messages: [] },
        }),
        dispatched: true,
      }
    }
    throw new Error(`Unexpected request: ${req.url}`)
  }

  const ctx = {
    pluginId: 'fy1.platform-douyu',
    version: '1.0.0',
    dataDir: '/tmp/fy1-douyu-gift-test',
    handle: (method: string, handler: (args: unknown) => unknown) => {
      handlers.set(method, handler)
      return () => { handlers.delete(method) }
    },
    emit: (topic: string, data: unknown) => {
      emittedEvents.push({ topic, data })
    },
    onHostEvent: (topic: string, listener: (data: unknown) => void) => {
      let set = hostListeners.get(topic)
      if (!set) {
        set = new Set()
        hostListeners.set(topic, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {
      readJson: vi.fn(async () => undefined),
      writeJson: vi.fn(async () => {}),
      quarantineCorrupt: vi.fn(async () => null),
    },
    net: {
      request: vi.fn((req: PluginNetRequest) => (options?.onNetRequest ?? defaultNetRequest)(req)),
    },
    douyu: {
      getAccountsSnapshot: vi.fn(async () => ({
        accountEpoch: 1,
        snapshot: {
          activeAccountId: 'acc-1',
          accounts: [{ id: 'acc-1', label: '主号', uid: '10086', login: { loggedIn: true } }],
        },
      })),
      getTasksSnapshot: vi.fn(async () => ({
        roomEpoch: 1,
        writeEpoch: 1,
        snapshot: {
          activeAccountId: 'acc-1',
          currentRoom: '6979222',
          retainedRooms: [],
          runtime: { foreground: true, locked: false, suspended: false },
          tasks: [],
        },
      })),
      isAccountReady: vi.fn(async () => ({ ready: true, accountEpoch: 1 })),
      getCookieHeader: vi.fn(async () => VALID_COOKIE),
      resolveRoom: forbiddenBridgeResolveRoomSpy,
      readFollowedRooms: vi.fn(async () => ({ accountId: 'acc-1', checkedAt: Date.now(), coverage: 'all-pages', pageCount: 1, rooms: [] })),
      inspectBalance: inspectBalanceSpy,
      readBadgeAges: vi.fn(async () => ({})),
      reportGiftPrices: vi.fn(async (room: string, prices: readonly unknown[]) => {
        reportedPrices.push({ room, prices })
      }),
      readLegacyAutomations: vi.fn(async () => ({ exists: false })),
      acquireWriteLease: acquireLeaseSpy,
      cancelWriteLease: vi.fn(async () => ({ cancelled: true, submitted: false })),
      releaseWriteLease: releaseLeaseSpy,
      getWriteLeaseStatus: vi.fn(async () => null),
    },
  } as unknown as PluginBackendContext

  return {
    ctx,
    handlers,
    hostListenerCount: () => [...hostListeners.values()].reduce((sum, set) => sum + set.size, 0),
    emittedEvents,
    reportedPrices,
    resolveRoomSpy,
    forbiddenBridgeResolveRoomSpy,
    acquireLeaseSpy,
    releaseLeaseSpy,
    inspectBalanceSpy,
    netRequests,
    emitHost: (topic: string, data: unknown) => {
      for (const listener of hostListeners.get(topic) ?? []) listener(data)
    },
  }
}

describe('fy1.platform-douyu giftRuntime', () => {
  it('resolves rooms via local DouyuRoomResolver without re-entering ctx.douyu.resolveRoom, caches reads by epoch, and reports gift prices', async () => {
    const h = createGiftTestHarness()
    const runtime = await createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } })
    try {
      const getInventory = h.handlers.get('getInventory')!
      const getGiftCatalog = h.handlers.get('getGiftCatalog')!
      const getGiftBalance = h.handlers.get('getGiftBalance')!

      const inv1 = await getInventory({ accountId: 'acc-1', room: '6979222' }) as { room: string; items: Array<{ propId: string; valueClass: string }> }
      expect(inv1.room).toBe('6979222')
      expect(inv1.items.map(i => [i.propId, i.valueClass])).toEqual([
        ['268', 'verified-free'],
        ['777', 'valuable'],
      ])
      expect(h.resolveRoomSpy).toHaveBeenCalledWith('6979222', undefined, 'api')
      expect(h.forbiddenBridgeResolveRoomSpy).not.toHaveBeenCalled()

      // Second read within TTL hits cache without another HTTP request.
      const netCountAfterFirst = h.netRequests.length
      await getInventory({ accountId: 'acc-1', room: '6979222' })
      expect(h.netRequests.length).toBe(netCountAfterFirst)

      // Advancing writeEpoch invalidates cached inventory immediately.
      h.emitHost('douyu:writeSettled', { writeEpoch: 2 })
      await getInventory({ accountId: 'acc-1', room: '6979222' })
      expect(h.netRequests.length).toBeGreaterThan(netCountAfterFirst)

      // Catalog read caches & reports YUCHI prices back to host insights.
      const cat = await getGiftCatalog({ room: '6979222' }) as { items: Array<{ giftId: string }> }
      expect(cat.items.map(i => i.giftId)).toEqual(['20002'])
      expect(h.reportedPrices).toHaveLength(1)
      expect(h.reportedPrices[0]!.room).toBe('6979222')

      // Balance read delegates through Main inspectBalance and caches until epoch changes.
      const bal1 = await getGiftBalance({ accountId: 'acc-1', room: '6979222' }) as { balances: { YUCHI: number; YUWAN: number } }
      expect(bal1.balances).toEqual({ YUCHI: 1850, YUWAN: 3420 })
      await getGiftBalance({ accountId: 'acc-1', room: '6979222' })
      expect(h.inspectBalanceSpy).toHaveBeenCalledTimes(1)
    } finally {
      runtime.dispose()
    }
  })

  it('allows quickSendFreeInventory ONLY for verified-free props and refuses valuable props with requires-confirm while holding write lease', async () => {
    const h = createGiftTestHarness({ initialStock: 5 })
    const runtime = await createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } })
    try {
      const quickSend = h.handlers.get('quickSendFreeInventory')!
      const getState = h.handlers.get('getGiftExecutionState')!

      // Valuable prop MUST fail-closed with requires-confirm and NEVER dispatch POST!
      const refusedValuable = await quickSend({
        accountId: 'acc-1',
        input: { room: '6979222', propId: '777', quantity: 1 },
      }) as { status: string; reason?: string; submittedQuantity: number }
      expect(refusedValuable.status).toBe('failed')
      expect(refusedValuable.reason).toBe('requires-confirm')
      expect(refusedValuable.submittedQuantity).toBe(0)
      expect(h.netRequests.filter(r => r.method === 'POST')).toHaveLength(0)

      // Verified-free prop succeeds with write lease, decrements stock, and emits running + completed gift-execution events!
      const sentFree = await quickSend({
        accountId: 'acc-1',
        input: { room: '6979222', propId: '268', quantity: 2 },
      }) as { status: string; confirmedQuantity: number }
      expect(sentFree.status).toBe('completed')
      expect(sentFree.confirmedQuantity).toBe(2)
      expect(h.acquireLeaseSpy).toHaveBeenCalledTimes(2)
      expect(h.releaseLeaseSpy).toHaveBeenCalledTimes(2)
      const postReq = h.netRequests.find(r => r.method === 'POST')
      expect(postReq?.leaseId).toBe('lease-1')
      expect(postReq?.douyuAccountId).toBe('acc-1')

      const execEvents = h.emittedEvents.filter(e => e.topic === 'gift-execution')
      expect(execEvents.length).toBeGreaterThanOrEqual(2)
      expect(getState(undefined)).toMatchObject({ status: 'completed', room: '6979222' })
    } finally {
      runtime.dispose()
    }
  })

  it('enforces 2-phase previewInventoryGift -> executeGiftPlan and invalidates unexecuted plans on room change', async () => {
    const h = createGiftTestHarness({ initialStock: 4 })
    const runtime = await createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } })
    try {
      const previewInv = h.handlers.get('previewInventoryGift')!
      const executePlan = h.handlers.get('executeGiftPlan')!
      const cancelPlan = h.handlers.get('cancelGiftPlan')!

      // Preview & cancel cleanly.
      const plan1 = await previewInv({
        accountId: 'acc-1',
        input: { room: '6979222', selection: [{ propId: '268', quantity: 1 }], intervalMs: 0 },
      }) as { id: string; totalQuantity: number }
      expect(plan1.totalQuantity).toBe(1)
      expect(await cancelPlan({ planId: plan1.id })).toEqual({ cancelled: true })

      // Preview then switch room -> old plan MUST be rejected (prevents A -> B -> A replay).
      const plan2 = await previewInv({
        accountId: 'acc-1',
        input: { room: '6979222', selection: [{ propId: '268', quantity: 1 }], intervalMs: 0 },
      }) as { id: string }
      h.emitHost('douyu:tasks', {
        roomEpoch: 2,
        writeEpoch: 2,
        snapshot: {
          activeAccountId: 'acc-1',
          currentRoom: '288016',
          retainedRooms: [],
          runtime: { foreground: true, locked: false, suspended: false },
          tasks: [],
        },
      })
      h.emitHost('douyu:tasks', {
        roomEpoch: 3,
        writeEpoch: 3,
        snapshot: {
          activeAccountId: 'acc-1',
          currentRoom: '6979222',
          retainedRooms: [],
          runtime: { foreground: true, locked: false, suspended: false },
          tasks: [],
        },
      })
      await expect(executePlan({ planId: plan2.id })).rejects.toThrow(/过期|变化/)

      // Fresh preview executes and verifies post-send stock decrement.
      const plan3 = await previewInv({
        accountId: 'acc-1',
        input: { room: '6979222', selection: [{ propId: '268', quantity: 2 }], intervalMs: 0 },
      }) as { id: string }
      const executed = await executePlan({ planId: plan3.id }) as { status: string; confirmedQuantity: number }
      expect(executed.status).toBe('completed')
      expect(executed.confirmedQuantity).toBe(2)
      expect(h.forbiddenBridgeResolveRoomSpy).not.toHaveBeenCalled()
    } finally {
      runtime.dispose()
    }
  })

  it('does not let a stale initial getTasksSnapshot overwrite a newer douyu:tasks event pushed during startup', async () => {
    const h = createGiftTestHarness({ initialStock: 3 })
    let resolveInitTasks!: (value: unknown) => void
    vi.mocked(h.ctx.douyu.getTasksSnapshot).mockImplementationOnce(
      () => new Promise<unknown>((resolve) => { resolveInitTasks = resolve }) as ReturnType<PluginBackendContext['douyu']['getTasksSnapshot']>,
    )

    const initPromise = createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } })
    await Promise.resolve()

    // A newer room transition arrives BEFORE the delayed initial snapshot resolves.
    h.emitHost('douyu:tasks', {
      roomEpoch: 2,
      writeEpoch: 2,
      snapshot: {
        activeAccountId: 'acc-1',
        currentRoom: '288016',
        retainedRooms: [],
        runtime: { foreground: true, locked: false, suspended: false },
        tasks: [],
      },
    })

    // Delayed stale snapshot from roomEpoch 1 resolves afterwards.
    resolveInitTasks({
      roomEpoch: 1,
      writeEpoch: 1,
      snapshot: {
        activeAccountId: 'acc-1',
        currentRoom: '6979222',
        retainedRooms: [],
        runtime: { foreground: true, locked: false, suspended: false },
        tasks: [],
      },
    })

    const runtime = await initPromise
    try {
      const getInventory = h.handlers.get('getInventory')!
      // Reading inventory without an explicit room must use the fresher room (288016), not stale 6979222.
      const inv = await getInventory({ accountId: 'acc-1' }) as { room: string }
      expect(inv.room).toBe('288016')
    } finally {
      runtime.dispose()
    }
  })

  it('enforces offline store purchase safety: rejects price-changed plans with zero POSTs and stops remaining repeats on unknown receipt', async () => {
    let catalogPrice = 600
    let purchasePostCount = 0
    let balanceAfterSend = 1850
    const h = createGiftTestHarness({
      onNetRequest: async (req) => {
        const parsed = new URL(req.url)
        if (parsed.pathname === '/api/gift/v5/web/list') {
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                onceLimit: 500000,
                giftList: [{
                  id: 20002,
                  name: '办卡',
                  picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                  basicInfo: { giftType: 0, guardLevel: 0, giftPic: '/card.png' },
                  priceInfo: { priceType: 'YUCHI', price: catalogPrice },
                  donateStatus: 1,
                  defaultSkinId: 9,
                  fansLevel: 0,
                  countLimit: 100,
                  isBatchLimited: 0,
                  startTime: 0,
                  endTime: 0,
                }],
              },
            }),
            dispatched: true,
          }
        }
        if (parsed.pathname === '/japi/gift/donate/mainsite/v3' && req.method === 'POST') {
          purchasePostCount += 1
          // Return an ambiguous HTTP 502 after dispatch -> unknown receipt, MUST halt remaining repetitions!
          return {
            status: 502,
            ok: false,
            url: req.url,
            headers: { 'content-type': 'text/plain' },
            bodyText: 'Bad Gateway',
            dispatched: true,
          }
        }
        throw new Error(`Unexpected purchase test request: ${req.url}`)
      },
    })
    h.inspectBalanceSpy.mockImplementation(async () => ({
      uid: '10086',
      checkedAt: Date.now(),
      balances: { YUCHI: balanceAfterSend, YUWAN: 3420 },
    }))

    const runtime = await createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } })
    try {
      const previewPurchase = h.handlers.get('previewPurchaseGift')!
      const executePlan = h.handlers.get('executeGiftPlan')!

      // 1. Price changes between preview and execute -> fails closed with price-changed and ZERO POSTs.
      const planPriceChanged = await previewPurchase({
        accountId: 'acc-1',
        input: { room: '6979222', giftId: '20002', quantity: 1, repeat: 1, intervalMs: 0 },
      }) as { id: string }
      catalogPrice = 900
      const priceChangedRes = await executePlan({ planId: planPriceChanged.id }) as { status: string; reason?: string; submittedQuantity: number }
      expect(priceChangedRes.status).toBe('failed')
      expect(priceChangedRes.reason).toBe('price-changed')
      expect(priceChangedRes.submittedQuantity).toBe(0)
      expect(purchasePostCount).toBe(0)

      // 2. Ambiguous receipt on repetition 1 of 2 -> returns waiting-user and NEVER fires repetition 2!
      catalogPrice = 600
      balanceAfterSend = 1850
      const planUnknown = await previewPurchase({
        accountId: 'acc-1',
        input: { room: '6979222', giftId: '20002', quantity: 1, repeat: 2, intervalMs: 0 },
      }) as { id: string }
      const unknownRes = await executePlan({ planId: planUnknown.id }) as { status: string; reason?: string; rows: Array<{ status: string }> }
      expect(unknownRes.status).toBe('waiting-user')
      expect(unknownRes.reason).toBe('unconfirmed')
      expect(purchasePostCount).toBe(1)
      expect(unknownRes.rows).toHaveLength(1)
      expect(unknownRes.rows[0]!.status).toBe('unknown')
    } finally {
      runtime.dispose()
    }
  })

  it('cleans up registered host listeners and handlers automatically if createDouyuGiftRuntime throws mid-init', async () => {
    const h = createGiftTestHarness()
    let registeredHandles = 0
    const origHandle = h.ctx.handle
    h.ctx.handle = (method, handler) => {
      registeredHandles += 1
      if (registeredHandles === 3) {
        throw new Error('simulated-register-failure')
      }
      return origHandle(method, handler)
    }

    await expect(
      createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } }),
    ).rejects.toThrow('simulated-register-failure')
    // Earlier handlers and host event listeners registered before failure must have been cleaned up.
    expect(h.handlers.size).toBe(0)
    expect(h.hostListenerCount()).toBe(0)
  })

  it('tolerates minor cross-process backward clock skew on getGiftBalance while still rejecting stale balance proofs', async () => {
    const h = createGiftTestHarness()
    let skewMs = -25
    h.inspectBalanceSpy.mockImplementation(async () => ({
      uid: '10086',
      checkedAt: Date.now() + skewMs,
      balances: { YUCHI: 1850, YUWAN: 3420 },
    }))
    const runtime = await createDouyuGiftRuntime(h.ctx, { roomResolver: { resolve: h.resolveRoomSpy } })
    try {
      const getGiftBalance = h.handlers.get('getGiftBalance')!

      // Minor cross-process Windows clock skew (-25ms) between Main and UtilityProcess MUST succeed.
      const fresh = await getGiftBalance({ accountId: 'acc-1', room: '6979222', refresh: true }) as {
        uid: string
        balances: { YUCHI: number; YUWAN: number }
      }
      expect(fresh.uid).toBe('10086')
      expect(fresh.balances).toEqual({ YUCHI: 1850, YUWAN: 3420 })

      // Genuinely stale balance proof (-2000ms) MUST still be rejected.
      skewMs = -2_000
      await expect(
        getGiftBalance({ accountId: 'acc-1', room: '6979222', refresh: true }),
      ).rejects.toMatchObject({ code: 'invalid-data' })
    } finally {
      runtime.dispose()
    }
  })
})
