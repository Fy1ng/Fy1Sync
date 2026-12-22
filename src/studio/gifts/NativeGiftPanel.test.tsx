import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  PluginGiftExecutionResult,
  PluginGiftExtensionContribution,
  PluginGiftOperationState,
  PluginGiftPlanSummary,
  PluginGiftProviderContribution,
  PluginGiftSnapshot,
  PluginGiftTargetContext,
} from '../../../packages/plugin-sdk'
import type { RegisteredGiftExtension, RegisteredGiftProvider } from '../../plugins/pluginHost'
import { NativeGiftPanel } from './NativeGiftPanel'
import { giftSessionStore } from './giftSessionStore'

const BASE_TARGET: PluginGiftTargetContext = {
  platform: 'douyu',
  platformLabel: '斗鱼',
  roomId: '6657',
  roomLabel: '斗鱼房间 6657',
  accountId: 'acc-1',
  accountLabel: '浮影Fying',
  loggedIn: true,
  ready: true,
  canGift: true,
  blockReason: null,
  contextKey: 'acc-1:6657:1',
  loginTarget: { section: 'accounts', target: { account: 'douyu' } },
}

const BASE_SNAPSHOT: PluginGiftSnapshot = {
  checkedAt: 1_800_000_000_000,
  balances: {
    status: 'ready',
    items: [
      { currency: 'YUCHI', label: '鱼翅', amountMinor: 1850, scale: 100, accent: 'gold' },
      { currency: 'YUWAN', label: '鱼丸', amountMinor: 3420, scale: 1, accent: 'muted' },
    ],
  },
  backpack: {
    status: 'ready',
    items: [
      {
        id: '268',
        name: '荧光棒',
        iconUrl: 'https://gfs-op.douyucdn.cn/dygift/glowstick.png',
        stock: 24,
        valueClass: 'verified-free',
        canGift: true,
        expireLabel: '今天到期',
        expireSoon: true,
        intimacyLabel: '亲密度 +1',
        batchSupported: true,
      },
      {
        id: '777',
        name: '办卡道具',
        iconUrl: 'https://evil.example/blocked.png',
        stock: 3,
        valueClass: 'valuable',
        canGift: true,
        unitValueLabel: '6 鱼翅',
        batchSupported: true,
      },
      {
        id: '778',
        name: '未标价道具',
        iconUrl: null,
        stock: 2,
        valueClass: 'unknown',
        canGift: true,
        batchSupported: true,
      },
      {
        id: '779',
        name: '单发免费花',
        iconUrl: null,
        stock: 5,
        valueClass: 'verified-free',
        canGift: true,
        batchSupported: false,
      },
    ],
  },
  store: {
    status: 'idle',
    items: [],
  },
}

const STORE_ITEMS = [
  {
    id: '20001',
    name: '赞',
    iconUrl: 'https://gfs-op.douyucdn.cn/dygift/like.png',
    currency: 'YUWAN',
    currencyLabel: '鱼丸',
    unitPriceMinor: 100,
    scale: 1,
    requiresConfirmation: true,
    paid: false,
    available: true,
    allowedQuantities: [1, 10],
    countLimit: 100,
  },
  {
    id: '20002',
    name: '办卡',
    iconUrl: 'https://gfs-op.douyucdn.cn/dygift/card.png',
    currency: 'YUCHI',
    currencyLabel: '鱼翅',
    unitPriceMinor: 600,
    scale: 100,
    requiresConfirmation: true,
    paid: true,
    available: true,
    allowedQuantities: [1, 10],
    countLimit: 100,
  },
] as const

function makeProvider(overrides: Partial<PluginGiftProviderContribution> = {}): {
  registered: RegisteredGiftProvider
  loadSnapshot: ReturnType<typeof vi.fn>
  quickSendFree: ReturnType<typeof vi.fn>
  previewGift: ReturnType<typeof vi.fn>
  executePlan: ReturnType<typeof vi.fn>
  cancelPlan: ReturnType<typeof vi.fn>
  getOperationState: ReturnType<typeof vi.fn>
} {
  const loadSnapshot = vi.fn(async (_target: PluginGiftTargetContext, opts?: { includeStore?: boolean; includeBalance?: boolean }) => ({
    ...BASE_SNAPSHOT,
    balances: opts?.includeBalance === false ? { status: 'idle' as const, items: [] } : BASE_SNAPSHOT.balances,
    store: opts?.includeStore
      ? { status: 'ready' as const, items: [...STORE_ITEMS] }
      : { status: 'idle' as const, items: [] },
  }))
  const quickSendFree = vi.fn(async ({ itemId, quantity }: { itemId: string; quantity: number }): Promise<PluginGiftExecutionResult> => ({
    operationId: `quick-${itemId}`,
    status: 'completed',
    rows: [{ itemId, name: '荧光棒', quantity, repetition: 1, status: 'receipt-received', message: '' }],
    submittedQuantity: quantity,
    confirmedQuantity: quantity,
    message: '',
  }))
  const previewGift = vi.fn(async (req): Promise<PluginGiftPlanSummary> => ({
    planId: 'plan-1',
    kind: req.kind,
    targetRoomId: req.target.roomId,
    accountId: req.target.accountId ?? null,
    accountLabel: req.target.accountLabel ?? null,
    title: req.kind === 'store' ? '确认购买并赠送' : '确认赠送背包道具',
    requiresPaymentAccent: req.kind === 'store',
    rows: [{ itemId: req.kind === 'store' ? req.itemId : '777', source: req.kind, name: req.kind === 'store' ? '赞' : '办卡道具', quantity: 1, repeat: 1 }],
    totalQuantity: 1,
    totalOperations: 1,
    totalCostLabel: req.kind === 'store' ? '100 鱼丸' : null,
    balanceBeforeLabel: req.kind === 'store' ? '3,420 鱼丸' : null,
    balanceAfterLabel: req.kind === 'store' ? '3,320 鱼丸' : null,
    expiresAt: Date.now() + 60_000,
  }))
  const executePlan = vi.fn(async (planId: string): Promise<PluginGiftExecutionResult> => ({
    operationId: planId,
    status: 'completed',
    rows: [{ itemId: '777', name: '办卡道具', quantity: 1, repetition: 1, status: 'receipt-received', message: '' }],
    submittedQuantity: 1,
    confirmedQuantity: 1,
    message: '',
  }))
  const cancelPlan = vi.fn(async () => ({ cancelled: true }))
  const getOperationState = vi.fn(async (): Promise<PluginGiftOperationState | null> => null)

  const contribution: PluginGiftProviderContribution = {
    id: 'douyu-native-gift',
    platform: 'douyu',
    label: '斗鱼',
    resolveContext: () => BASE_TARGET,
    loadSnapshot,
    quickSendFree,
    previewGift,
    executePlan,
    cancelPlan,
    getOperationState,
    ...overrides,
  }
  return {
    registered: { pluginId: 'fy1.douyu-ex-pilot', generation: 1, key: 'fy1.douyu-ex-pilot:douyu:douyu-native-gift', contribution },
    loadSnapshot,
    quickSendFree,
    previewGift,
    executePlan,
    cancelPlan,
    getOperationState,
  }
}

const SAMPLE_EXTENSION: RegisteredGiftExtension = {
  pluginId: 'fy1.douyu-ex-pilot',
  generation: 1,
  key: 'fy1.douyu-ex-pilot:douyu:douyu-ex-gift-ext',
  contribution: {
    id: 'douyu-ex-gift-ext',
    platform: 'douyu',
    label: 'DouyuEx 扩展',
    getBanner: ({ target, snapshot }) => {
      const expiring = snapshot?.backpack.items.filter(i => i.expireSoon && i.valueClass === 'verified-free') ?? []
      if (!expiring.length) return null
      return {
        text: `有 ${expiring[0]!.stock} 个免费道具今天到期`,
        buttonLabel: '一键清到期',
        request: { kind: 'inventory', target, selection: [{ itemId: expiring[0]!.id, quantity: expiring[0]!.stock }], intervalMs: 1_000 },
      }
    },
    getActions: ({ target }) => [
      {
        id: 'clear-expiring',
        kind: 'preview-request',
        title: '一键清空到期免费道具',
        description: '预览确认后送出',
        buttonLabel: '预览到期免费清单',
        request: { kind: 'inventory', target, selection: [{ itemId: '268', quantity: 24 }], intervalMs: 1_000 },
      },
      {
        id: 'open-settings',
        kind: 'open-settings',
        title: '完整背包估值',
        description: '打开插件设置',
        buttonLabel: '前往插件高级面板',
        section: 'plugins',
        target: { pluginId: 'fy1.douyu-ex-pilot', pluginSubTab: 'backpack' },
      },
    ],
  } satisfies PluginGiftExtensionContribution,
}

beforeEach(() => {
  giftSessionStore.resetForTest()
})

afterEach(() => {
  cleanup()
  giftSessionStore.resetForTest()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('NativeGiftPanel', () => {
  it('renders 4-col grid, proxies trusted icons, falls back on untrusted URLs, and 1-click sends verified-free items', async () => {
    const p = makeProvider()
    render(
      <NativeGiftPanel
        provider={p.registered}
        target={BASE_TARGET}
        extensions={[SAMPLE_EXTENSION]}
        onClose={() => {}}
        onOpenSettings={() => {}}
      />,
    )

    const grid = await screen.findByRole('listbox', { name: '背包可赠道具' })
    expect(within(grid).getAllByRole('option')).toHaveLength(4)
    expect(screen.getByText('18.5 鱼翅')).toBeInTheDocument()
    expect(screen.getByText('3,420 鱼丸')).toBeInTheDocument()

    // Trusted CDN icon routes through `/gift-icon?url=...`; untrusted URL does NOT render an `<img>`.
    const imgs = grid.querySelectorAll('img')
    expect(imgs).toHaveLength(1)
    expect(imgs[0]?.getAttribute('src')).toBe('/gift-icon?url=https%3A%2F%2Fgfs-op.douyucdn.cn%2Fdygift%2Fglowstick.png')

    // Verified-free 荧光棒 sends directly with 1 click (never opening confirmation sheet) and refreshes backpack.
    fireEvent.click(screen.getByRole('button', { name: '10' }))
    fireEvent.click(screen.getByRole('button', { name: '赠送 ×10' }))
    await waitFor(() => expect(p.quickSendFree).toHaveBeenCalledWith({ target: BASE_TARGET, itemId: '268', quantity: 10 }))
    expect(p.previewGift).not.toHaveBeenCalled()
    expect(await screen.findByText(/已送出 荧光棒 ×10/)).toBeInTheDocument()
    expect(p.loadSnapshot).toHaveBeenCalledTimes(2)
  })

  it('enforces 2-phase confirmation for valuable, unknown-priced, non-batch multi-unit backpack items and ALL store currencies (YUWAN & YUCHI)', async () => {
    const p = makeProvider()
    render(
      <NativeGiftPanel
        provider={p.registered}
        target={BASE_TARGET}
        extensions={[]}
        onClose={() => {}}
        onOpenSettings={() => {}}
      />,
    )
    const grid = await screen.findByRole('listbox', { name: '背包可赠道具' })

    // 1. Valuable backpack item requires confirmation.
    fireEvent.click(within(grid).getByRole('option', { name: /办卡道具/ }))
    fireEvent.click(screen.getByRole('button', { name: '核对并赠送' }))
    expect(await screen.findByRole('region', { name: '赠送确认单' })).toBeInTheDocument()
    expect(p.quickSendFree).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(p.cancelPlan).toHaveBeenCalledWith('plan-1')

    // 2. Unknown-value backpack item also requires confirmation (fail-closed).
    fireEvent.click(within(grid).getByRole('option', { name: /未标价道具/ }))
    expect(screen.getByRole('button', { name: '核对并赠送' })).toBeInTheDocument()

    // 3. Non-batch verified-free item: qty 1 direct sends, qty 2 requires confirmation.
    fireEvent.click(within(grid).getByRole('option', { name: /单发免费花/ }))
    expect(screen.getByRole('button', { name: '赠送 ×1' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: '赠送数量' }), { target: { value: '2' } })
    expect(screen.getByRole('button', { name: '核对并赠送' })).toBeInTheDocument()

    // 4. Switch to 礼物商店: lazy-loads catalog and requires 2-phase confirmation for BOTH 鱼丸 (YUWAN) and 鱼翅 (YUCHI).
    fireEvent.click(screen.getByRole('tab', { name: '礼物商店' }))
    const storeGrid = await screen.findByRole('listbox', { name: '可购礼物' })
    fireEvent.click(within(storeGrid).getByRole('option', { name: /赞/ }))
    fireEvent.click(screen.getByRole('button', { name: '核对并赠送' }))
    const confirm = await screen.findByRole('region', { name: '赠送确认单' })
    expect(within(confirm).getByText('确认购买并赠送')).toBeInTheDocument()
    expect(within(confirm).getByRole('button', { name: '确认支付并赠送' })).toBeInTheDocument()
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))

    fireEvent.click(within(storeGrid).getByRole('option', { name: /办卡/ }))
    expect(screen.getByRole('button', { name: '核对并赠送' })).toBeInTheDocument()
  })

  it('keeps backpack intact and never displays 0 when balance read fails', async () => {
    const p = makeProvider({
      loadSnapshot: vi.fn(async () => ({
        ...BASE_SNAPSHOT,
        balances: { status: 'error' as const, items: [], error: '网络波动' },
      })),
    })
    render(
      <NativeGiftPanel
        provider={p.registered}
        target={BASE_TARGET}
        extensions={[]}
        onClose={() => {}}
        onOpenSettings={() => {}}
      />,
    )
    expect(await screen.findByRole('button', { name: '余额读取失败' })).toBeInTheDocument()
    expect(screen.queryByText('0 鱼翅')).toBeNull()
    expect(screen.getByRole('option', { name: /荧光棒/ })).toBeInTheDocument()
  })

  it('supports ⚡ 扩展 bulk-expire confirmation and plugin settings deep link', async () => {
    const p = makeProvider()
    const onOpenSettings = vi.fn()
    render(
      <NativeGiftPanel
        provider={p.registered}
        target={BASE_TARGET}
        extensions={[SAMPLE_EXTENSION]}
        onClose={() => {}}
        onOpenSettings={onOpenSettings}
      />,
    )
    await screen.findByText('有 24 个免费道具今天到期')
    fireEvent.click(screen.getByRole('button', { name: '一键清到期' }))
    expect(await screen.findByRole('region', { name: '赠送确认单' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(screen.getByRole('button', { name: '插件扩展' }))
    const drawer = await screen.findByRole('region', { name: '礼物插件扩展' })
    fireEvent.click(within(drawer).getByRole('button', { name: '前往插件高级面板' }))
    expect(onOpenSettings).toHaveBeenCalledWith('plugins', { pluginId: 'fy1.douyu-ex-pilot', pluginSubTab: 'backpack' })
  })

  it('keeps busy locked past RPC timeout until backend execution state settles with final receipt', async () => {
    let backendState: PluginGiftOperationState = {
      operationId: 'plan-1',
      status: 'running',
      accountId: 'acc-1',
      roomId: '6657',
      label: '确认赠送背包道具',
      result: null,
      updatedAt: Date.now(),
    }
    const p = makeProvider({
      executePlan: vi.fn(async () => {
        const err = new Error('Plugin RPC timed out') as Error & { code?: string }
        err.code = 'timeout'
        throw err
      }),
      getOperationState: vi.fn(async () => backendState),
    })

    render(
      <NativeGiftPanel
        provider={p.registered}
        target={BASE_TARGET}
        extensions={[]}
        onClose={() => {}}
        onOpenSettings={() => {}}
      />,
    )
    const grid = await screen.findByRole('listbox', { name: '背包可赠道具' })
    fireEvent.click(within(grid).getByRole('option', { name: /办卡道具/ }))
    fireEvent.click(screen.getByRole('button', { name: '核对并赠送' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))

    // Even after executePlan throws timeout, panel MUST stay busy (close disabled, 停止剩余 active)!
    await waitFor(() => expect(screen.getByRole('button', { name: '关闭礼物面板' })).toBeDisabled())
    expect(screen.getByText(/平台回执耗时较长/)).toBeInTheDocument()
    expect(giftSessionStore.isBusy()).toBe(true)

    // Backend push settles execution -> receipt appears and close unlocks.
    act(() => {
      backendState = {
        ...backendState,
        status: 'completed',
        result: {
          operationId: 'plan-1',
          status: 'completed',
          rows: [{ itemId: '777', name: '办卡道具', quantity: 1, repetition: 1, status: 'receipt-received', message: '' }],
          submittedQuantity: 1,
          confirmedQuantity: 1,
          message: '',
        },
        updatedAt: Date.now(),
      }
      giftSessionStore.applyBackendState(
        { providerKey: p.registered.key, platform: 'douyu', platformLabel: '斗鱼' },
        backendState,
      )
    })

    expect(await screen.findByRole('region', { name: '赠送结果' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭礼物面板' })).toBeEnabled()
    expect(giftSessionStore.isBusy()).toBe(false)

    // A stale `running` snapshot arriving after terminal settlement must never revert the receipt or re-lock busy.
    act(() => {
      giftSessionStore.applyBackendState(
        { providerKey: p.registered.key, platform: 'douyu', platformLabel: '斗鱼' },
        { ...backendState, status: 'running', result: null, updatedAt: backendState.updatedAt - 100 },
      )
    })
    expect(giftSessionStore.isBusy()).toBe(false)
    expect(giftSessionStore.hasUnacknowledgedReceipt()).toBe(true)
    expect(screen.getByRole('region', { name: '赠送结果' })).toBeInTheDocument()

    // Even after dismissing the receipt, a late `running` snapshot for the already-settled operationId stays ignored.
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    expect(giftSessionStore.hasUnacknowledgedReceipt()).toBe(false)
    act(() => {
      giftSessionStore.applyBackendState(
        { providerKey: p.registered.key, platform: 'douyu', platformLabel: '斗鱼' },
        { ...backendState, status: 'running', result: null, updatedAt: backendState.updatedAt - 50 },
      )
    })
    expect(giftSessionStore.isBusy()).toBe(false)
    expect(giftSessionStore.getSnapshot().activeOperation).toBeNull()
  })

  it('records settledOps on timeout->null failure and rejects foreign provider running snapshots mid-execution', () => {
    const providerA = { providerKey: 'pluginA:douyu:gift', platform: 'douyu', platformLabel: '斗鱼' }
    const providerB = { providerKey: 'pluginB:bilibili:gift', platform: 'bilibili', platformLabel: 'B站' }

    const tokenA = giftSessionStore.beginOperation({
      operationId: 'plan-timeout-null',
      providerKey: providerA.providerKey,
      platform: providerA.platform,
      platformLabel: providerA.platformLabel,
      roomId: '6657',
      accountId: 'acc-1',
      label: '斗鱼赠礼',
      trackReceiptOnComplete: true,
    })

    // Foreign provider B's late running snapshot MUST NOT hijack provider A's active operation.
    giftSessionStore.applyBackendState(providerB, {
      operationId: 'plan-b-stale',
      status: 'running',
      roomId: '21452505',
      label: 'B站旧状态',
      result: null,
      updatedAt: Date.now() + 10,
    })
    expect(giftSessionStore.getSnapshot().activeOperation?.providerKey).toBe(providerA.providerKey)
    expect(giftSessionStore.getSnapshot().activeOperation?.operationId).toBe('plan-timeout-null')

    // Timeout followed by null backend state generates failed receipt AND records settledOps so dismissing + late running stays idle.
    giftSessionStore.markRpcTimedOut(tokenA)
    giftSessionStore.applyBackendState(providerA, null)
    expect(giftSessionStore.isBusy()).toBe(false)
    expect(giftSessionStore.hasUnacknowledgedReceipt()).toBe(true)

    // Foreign provider B also cannot overwrite A's unacknowledged receipt.
    giftSessionStore.applyBackendState(providerB, {
      operationId: 'plan-b-stale-2',
      status: 'running',
      roomId: '21452505',
      label: 'B站旧状态',
      result: null,
      updatedAt: Date.now() + 20,
    })
    expect(giftSessionStore.getSnapshot().activeOperation?.providerKey).toBe(providerA.providerKey)

    giftSessionStore.dismissReceipt()
    expect(giftSessionStore.getSnapshot().activeOperation).toBeNull()

    giftSessionStore.applyBackendState(providerA, {
      operationId: 'plan-timeout-null',
      status: 'running',
      roomId: '6657',
      label: '迟到的运行快照',
      result: null,
      updatedAt: Date.now() + 30,
    })
    expect(giftSessionStore.isBusy()).toBe(false)
    expect(giftSessionStore.getSnapshot().activeOperation).toBeNull()
  })
})
