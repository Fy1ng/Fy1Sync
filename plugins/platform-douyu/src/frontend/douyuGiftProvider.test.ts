import { describe, expect, it, vi } from 'vitest'
import type {
  PluginCallResult,
  PluginFrontendContext,
  PluginGiftProviderContribution,
} from '../../../../packages/plugin-sdk'
import { activate, deactivate } from './index'
import { createDouyuGiftProvider } from './douyuGiftProvider'

function createTestFrontendContext(overrides?: {
  invoke?: (method: string, args?: unknown) => Promise<PluginCallResult<unknown>>
  accounts?: {
    activeAccountId: string | null
    accounts: Array<{
      id: string
      label: string
      uid?: string
      busy?: boolean
      login: { loggedIn: boolean; nickname?: string; expiresAt?: number | null }
    }>
  } | null
  tasks?: {
    activeAccountId: string | null
    currentRoom: string | null
    retainedRooms: string[]
    runtime: { foreground: boolean; locked: boolean; suspended: boolean }
    tasks: unknown[]
  } | null
}) {
  const registeredProviders: PluginGiftProviderContribution[] = []
  const topicListeners = new Map<string, Set<(data: unknown) => void>>()
  const liveListeners = new Set<() => void>()
  const invokeSpy = vi.fn(overrides?.invoke ?? (async () => ({ ok: true as const, value: null })))
  const refreshSpy = vi.fn(async () => {})

  let state = {
    accounts: overrides?.accounts !== undefined ? overrides.accounts : {
      activeAccountId: 'acc-1',
      accounts: [{
        id: 'acc-1',
        label: '默认账号',
        uid: '10086',
        busy: false,
        login: { loggedIn: true, nickname: '斗鱼水友', expiresAt: 2_000_000_000_000 },
      }],
    },
    tasks: overrides?.tasks !== undefined ? overrides.tasks : {
      activeAccountId: 'acc-1',
      currentRoom: '6979222',
      retainedRooms: [],
      runtime: { foreground: true, locked: false, suspended: false },
      tasks: [],
    },
    version: 1,
  }

  const ctx: PluginFrontendContext = {
    pluginId: 'fy1.platform-douyu',
    version: '1.0.0',
    generation: 1,
    invoke: invokeSpy as PluginFrontendContext['invoke'],
    subscribe: (topic, listener) => {
      let set = topicListeners.get(topic)
      if (!set) {
        set = new Set()
        topicListeners.set(topic, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
    slots: {
      registerSettingsSection: () => () => {},
      registerAccountSubTab: () => () => {},
      registerPlayerDockAction: () => () => {},
      registerChatHeaderAction: () => () => {},
      registerPlayerOverlay: () => () => {},
      registerFollowingProvider: () => () => {},
      registerGiftProvider: (provider) => {
        registeredProviders.push(provider)
        return () => {
          const idx = registeredProviders.indexOf(provider)
          if (idx >= 0) registeredProviders.splice(idx, 1)
        }
      },
      registerGiftExtension: () => () => {},
    },
    ui: {
      douyuLive: {
        getSnapshot: () => state,
        subscribe: (listener: () => void) => {
          liveListeners.add(listener)
          return () => { liveListeners.delete(listener) }
        },
        refresh: refreshSpy,
      },
      accountName: (acc: { login?: { nickname?: string }; label?: string }) => acc.login?.nickname || acc.label || '',
      displayError: (err: unknown, fallback = '操作失败') => {
        if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
          return { message: (err as { message: string }).message, detail: err }
        }
        return { message: fallback, detail: err }
      },
    },
  }

  return {
    ctx,
    registeredProviders,
    invokeSpy,
    refreshSpy,
    emitTopic: (topic: string, data: unknown) => {
      for (const listener of topicListeners.get(topic) ?? []) listener(data)
    },
    setLiveState: (next: Partial<typeof state>) => {
      state = { ...state, ...next, version: state.version + 1 }
      for (const listener of liveListeners) listener()
    },
  }
}

describe('fy1.platform-douyu frontend Native Gift Provider', () => {
  it('registers douyu-native-gift on activate with ZERO backend RPCs and cleans up cleanly on deactivate', () => {
    const harness = createTestFrontendContext()
    activate(harness.ctx)
    expect(harness.registeredProviders).toHaveLength(1)
    expect(harness.registeredProviders[0]).toMatchObject({
      id: 'douyu-native-gift',
      platform: 'douyu',
      label: '斗鱼',
      order: 5,
    })
    expect(harness.invokeSpy).not.toHaveBeenCalled()

    deactivate()
    expect(harness.registeredProviders).toHaveLength(0)
  })

  it('resolves Douyu room target context accurately across non-Douyu, unauthenticated, busy, conflict, and ready states', () => {
    const harness = createTestFrontendContext()
    const provider = createDouyuGiftProvider(harness.ctx)

    // Non-Douyu / invalid room returns null without invoking backend.
    expect(provider.resolveContext({ douyuRoom: null, chatRoom: 'bilibili:777', danmakuConnected: true })).toBeNull()
    expect(provider.resolveContext({ douyuRoom: 'abc', chatRoom: 'douyu:abc', danmakuConnected: true })).toBeNull()

    // Ready state when active account & task room match.
    const ready = provider.resolveContext({ douyuRoom: '6979222', chatRoom: '6979222', danmakuConnected: true })
    expect(ready).toMatchObject({
      platform: 'douyu',
      roomId: '6979222',
      accountId: 'acc-1',
      accountLabel: '斗鱼水友',
      loggedIn: true,
      ready: true,
      canGift: true,
      blockReason: null,
    })
    expect(ready?.sessionIdentity).toContain('uid:10086')

    // Room conflict blocks gifting with clear reason.
    harness.setLiveState({
      tasks: {
        activeAccountId: 'acc-1',
        currentRoom: '288016',
        retainedRooms: [],
        runtime: { foreground: true, locked: false, suspended: false },
        tasks: [],
      },
    })
    const conflict = provider.resolveContext({ douyuRoom: '6979222', chatRoom: '6979222', danmakuConnected: true })
    expect(conflict?.canGift).toBe(false)
    expect(conflict?.blockReason).toContain('288016')
    expect(conflict?.blockReason).toContain('6979222')

    // Logged-out account blocks gifting with login guidance.
    harness.setLiveState({
      accounts: {
        activeAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: '默认账号', login: { loggedIn: false } }],
      },
    })
    const loggedOut = provider.resolveContext({ douyuRoom: '6979222', chatRoom: '6979222', danmakuConnected: true })
    expect(loggedOut?.loggedIn).toBe(false)
    expect(loggedOut?.canGift).toBe(false)
    expect(loggedOut?.blockReason).toBe('请先登录斗鱼账号')
    expect(harness.invokeSpy).not.toHaveBeenCalled()
  })

  it('loads backpack, balances, and store via RPC, maps valueClass/expiring items, and forwards quickSendFree/preview/execute/cancel/events', async () => {
    const now = Date.now()
    const planId = '11111111-1111-4111-8111-111111111111'
    const harness = createTestFrontendContext({
      invoke: async (method) => {
        if (method === 'getInventory') {
          return {
            ok: true,
            value: {
              accountId: 'acc-1',
              room: '6979222',
              checkedAt: now,
              items: [
                {
                  propId: '268',
                  name: '粉丝荧光棒',
                  iconUrl: 'https://gfs-op.douyucdn.cn/dygift/glow.png',
                  quantity: 5,
                  propType: 2,
                  isValuable: false,
                  valueClass: 'verified-free',
                  expiration: { kind: 'timestamp', expiresAt: now + 3600_000, dayBucket: 1 },
                  rawPrice: 10,
                  unitValue: null,
                  totalValue: null,
                  intimacyPerUnit: 1,
                  intimacyTotal: 5,
                  canGift: true,
                  unavailableReason: null,
                  batchSupported: true,
                },
                {
                  propId: '777',
                  name: '办卡道具',
                  iconUrl: 'https://gfs-op.douyucdn.cn/dygift/card.png',
                  quantity: 2,
                  propType: 1,
                  isValuable: true,
                  valueClass: 'valuable',
                  expiration: { kind: 'permanent', expiresAt: null, dayBucket: null },
                  rawPrice: 600,
                  unitValue: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
                  totalValue: { currency: 'YUCHI', amountMinor: 1200, scale: 100 },
                  intimacyPerUnit: 60,
                  intimacyTotal: 120,
                  canGift: true,
                  unavailableReason: null,
                  batchSupported: false,
                },
              ],
              totals: { quantity: 7, knownValue: [{ currency: 'YUCHI', amountMinor: 1200, scale: 100 }], unvaluedItems: 1, knownIntimacy: 125, unknownIntimacyItems: 0 },
              message: '价值以鱼翅或鱼丸计',
            },
          }
        }
        if (method === 'getGiftBalance') {
          return {
            ok: true,
            value: { uid: '10086', checkedAt: now, balances: { YUCHI: 1850, YUWAN: 3420 } },
          }
        }
        if (method === 'getGiftCatalog') {
          return {
            ok: true,
            value: {
              room: '6979222',
              checkedAt: now,
              onceLimit: 500000,
              items: [
                {
                  giftId: '20001',
                  name: '赞',
                  iconUrl: 'https://gfs-op.douyucdn.cn/dygift/like.png',
                  unitPrice: { currency: 'YUWAN', amountMinor: 100, scale: 1 },
                  skinId: 0,
                  available: true,
                  unavailableReason: null,
                  countLimit: 100,
                  allowedQuantities: [1, 10],
                },
                {
                  giftId: '20002',
                  name: '办卡',
                  iconUrl: 'https://gfs-op.douyucdn.cn/dygift/card.png',
                  unitPrice: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
                  skinId: 9,
                  available: true,
                  unavailableReason: null,
                  countLimit: 100,
                  allowedQuantities: null,
                },
              ],
            },
          }
        }
        if (method === 'quickSendFreeInventory') {
          return {
            ok: true,
            value: {
              planId: '22222222-2222-4222-8222-222222222222',
              status: 'completed',
              rows: [{ propId: '268', giftId: null, name: '粉丝荧光棒', quantity: 1, repetition: 1, status: 'receipt-received', message: 'ok' }],
              submittedQuantity: 1,
              confirmedQuantity: 1,
              message: '已送出',
            },
          }
        }
        if (method === 'previewPurchaseGift') {
          return {
            ok: true,
            value: {
              id: planId,
              accountId: 'acc-1',
              room: '6979222',
              kind: 'purchase',
              createdAt: now,
              expiresAt: now + 60_000,
              intervalMs: 1_000,
              totalQuantity: 1,
              totalOperations: 1,
              repeat: 1,
              budget: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
              balanceBefore: { currency: 'YUCHI', amountMinor: 1850, scale: 100 },
              rows: [{
                propId: null,
                giftId: '20002',
                name: '办卡',
                quantity: 1,
                repeat: 1,
                stock: null,
                expiresAt: null,
                unitPrice: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
                total: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
              }],
              excludedItems: [],
              message: '确认购买',
            },
          }
        }
        if (method === 'executeGiftPlan') {
          return {
            ok: true,
            value: {
              planId,
              status: 'completed',
              rows: [{ propId: null, giftId: '20002', name: '办卡', quantity: 1, repetition: 1, status: 'receipt-received', message: 'ok' }],
              submittedQuantity: 1,
              confirmedQuantity: 1,
              message: '赠送完成',
            },
          }
        }
        if (method === 'cancelGiftPlan') {
          return { ok: true, value: { cancelled: true } }
        }
        if (method === 'getGiftExecutionState') {
          return {
            ok: true,
            value: { operationId: planId, status: 'running', accountId: 'acc-1', room: '6979222', label: '办卡', result: null, updatedAt: now },
          }
        }
        return { ok: false, code: 'unknown-method', message: method }
      },
    })

    const provider = createDouyuGiftProvider(harness.ctx)
    const target = provider.resolveContext({ douyuRoom: '6979222', chatRoom: '6979222', danmakuConnected: true })!

    const snapshot = await provider.loadSnapshot(target, { includeStore: true, refresh: true })
    expect(harness.refreshSpy).toHaveBeenCalledTimes(1)
    expect(snapshot.backpack.status).toBe('ready')
    expect(snapshot.backpack.items).toHaveLength(2)
    expect(snapshot.backpack.items[0]).toMatchObject({
      id: '268',
      valueClass: 'verified-free',
      expireSoon: true,
      expireLabel: '今天到期',
    })
    expect(snapshot.backpack.items[1]).toMatchObject({
      id: '777',
      valueClass: 'valuable',
      unitValueLabel: '6 鱼翅',
    })
    expect(snapshot.balances.items).toEqual([
      { currency: 'YUCHI', label: '鱼翅', amountMinor: 1850, scale: 100, accent: 'gold' },
      { currency: 'YUWAN', label: '鱼丸', amountMinor: 3420, scale: 1, accent: 'muted' },
    ])
    expect(snapshot.store.items.every(item => item.requiresConfirmation)).toBe(true)
    expect(snapshot.store.items.map(item => [item.id, item.paid])).toEqual([
      ['20001', false],
      ['20002', true],
    ])

    const quick = await provider.quickSendFree!({ target, itemId: '268', quantity: 1 })
    expect(quick.status).toBe('completed')
    expect(quick.confirmedQuantity).toBe(1)

    const plan = await provider.previewGift({ kind: 'store', target, itemId: '20002', quantity: 1 })
    expect(plan).toMatchObject({
      planId,
      kind: 'store',
      requiresPaymentAccent: true,
      totalCostLabel: '6 鱼翅',
      balanceBeforeLabel: '18.5 鱼翅',
      balanceAfterLabel: '12.5 鱼翅',
    })

    const executed = await provider.executePlan(plan.planId)
    expect(executed.status).toBe('completed')

    const cancelled = await provider.cancelPlan(plan.planId)
    expect(cancelled).toEqual({ cancelled: true })

    const opState = await provider.getOperationState!()
    expect(opState).toMatchObject({ operationId: planId, status: 'running', roomId: '6979222' })

    const observed: Array<unknown> = []
    const off = provider.subscribeOperation!((state) => observed.push(state))
    harness.emitTopic('gift-execution', { operationId: planId, status: 'completed', accountId: 'acc-1', room: '6979222', label: '办卡', result: null, updatedAt: now })
    off()
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ operationId: planId, status: 'completed', roomId: '6979222' })
  })

  it('auto-cancels malformed preview plans before throwing so orphaned backend plans are never left active', async () => {
    const badPlanId = '33333333-3333-4333-8333-333333333333'
    const harness = createTestFrontendContext({
      invoke: async (method) => {
        if (method === 'previewInventoryGift') {
          return {
            ok: true,
            value: {
              id: badPlanId,
              accountId: 'acc-1',
              room: '6979222',
              kind: 'inventory',
              createdAt: Date.now(),
              expiresAt: Date.now() + 60_000,
              intervalMs: 1_000,
              totalQuantity: 99, // mismatched vs rows total (1)
              totalOperations: 1,
              repeat: 1,
              budget: null,
              balanceBefore: null,
              rows: [{ propId: '268', giftId: null, name: '粉丝荧光棒', quantity: 1, repeat: 1, stock: 5, expiresAt: null, unitPrice: null, total: null }],
              excludedItems: [],
              message: '',
            },
          }
        }
        return { ok: true, value: { cancelled: true } }
      },
    })

    const provider = createDouyuGiftProvider(harness.ctx)
    const target = provider.resolveContext({ douyuRoom: '6979222', chatRoom: '6979222', danmakuConnected: true })!

    await expect(
      provider.previewGift({ kind: 'inventory', target, selection: [{ itemId: '268', quantity: 1 }] }),
    ).rejects.toThrow('确认单数据异常')
    expect(harness.invokeSpy).toHaveBeenCalledWith('cancelGiftPlan', { planId: badPlanId })
  })

  it('registers with higher priority than legacy default (order < 10) so official platform-douyu beats un-upgraded DouyuEx', () => {
    const harness = createTestFrontendContext()
    const provider = createDouyuGiftProvider(harness.ctx)
    expect(provider.order).toBeLessThan(10)
    // Verify the host sort comparator places fy1.platform-douyu before legacy fy1.douyu-ex-pilot (order: 10).
    const sorted = [
      { key: 'fy1.douyu-ex-pilot:douyu-native-gift', order: 10 },
      { key: 'fy1.platform-douyu:douyu-native-gift', order: provider.order ?? 100 },
    ].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    expect(sorted[0]!.key).toBe('fy1.platform-douyu:douyu-native-gift')
  })
})
