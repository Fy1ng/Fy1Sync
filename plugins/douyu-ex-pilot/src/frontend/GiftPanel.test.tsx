import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../../electron/contracts'
import type { DouyuGiftCatalog, DouyuGiftPlan, DouyuGiftResult, DouyuInventorySnapshot } from '../backend/inventoryTypes'
import type { DouyuAccountsSnapshot, DouyuTasksSnapshot } from '../../../../server/douyu/types'
import { forgetAll, remembered } from '../../../../src/app/remembered'
import { Session } from '../../../../src/app/session'
import { SessionProvider } from '../../../../src/app/SessionContext'
import { GiftPanel } from './GiftPanel'
import { installTestPluginContext } from './testHostHelper'

const NOW = 1_750_000_000_000

const INVENTORY: DouyuInventorySnapshot = {
  accountId: 'acc-1',
  room: '6657',
  checkedAt: NOW,
  items: [
    {
      propId: 'p-glow',
      name: '荧光棒',
      quantity: 12,
      propType: 1,
      isValuable: false,
      expiration: { kind: 'timestamp', expiresAt: NOW + 86_400_000, dayBucket: 1 },
      rawPrice: 100,
      unitValue: { currency: 'YUWAN', amountMinor: 100, scale: 1 },
      totalValue: { currency: 'YUWAN', amountMinor: 1200, scale: 1 },
      intimacyPerUnit: 1,
      intimacyTotal: 12,
      batchSupported: true,
      canGift: true,
      unavailableReason: null,
    },
    {
      propId: 'p-locked',
      name: '不可赠勋章',
      quantity: 1,
      propType: null,
      isValuable: null,
      expiration: { kind: 'permanent', expiresAt: null, dayBucket: null },
      rawPrice: null,
      unitValue: null,
      totalValue: null,
      intimacyPerUnit: null,
      intimacyTotal: null,
      batchSupported: false,
      canGift: false,
      unavailableReason: '不可赠',
    },
  ],
  totals: {
    quantity: 13,
    knownValue: [{ currency: 'YUWAN', amountMinor: 1200, scale: 1 }],
    unvaluedItems: 1,
    knownIntimacy: 12,
    unknownIntimacyItems: 1,
  },
  message: '',
}

const CATALOG: DouyuGiftCatalog = {
  room: '6657',
  checkedAt: NOW,
  onceLimit: 500_000,
  items: [
    {
      giftId: 'g-fish',
      name: '鱼丸火箭',
      skinId: 0,
      unitPrice: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
      countLimit: 20,
      available: true,
      unavailableReason: null,
    },
    {
      giftId: 'g-off',
      name: '限定礼物',
      skinId: 0,
      unitPrice: { currency: 'YUCHI', amountMinor: 10_000, scale: 100 },
      countLimit: 1,
      available: false,
      unavailableReason: '已下架',
    },
  ],
}

function inventoryPlan(id: string, quantity: number, room = '6657', accountId = 'acc-1'): DouyuGiftPlan {
  return {
    id,
    accountId,
    room,
    kind: 'inventory',
    createdAt: NOW,
    expiresAt: Date.now() + 60_000,
    intervalMs: 1_000,
    totalQuantity: quantity,
    totalOperations: 1,
    repeat: 1,
    budget: null,
    balanceBefore: null,
    rows: [{
      propId: 'p-glow',
      giftId: null,
      name: '荧光棒',
      quantity,
      repeat: 1,
      stock: 12,
      expiresAt: NOW + 86_400_000,
      unitPrice: { currency: 'YUWAN', amountMinor: 100, scale: 1 },
      total: { currency: 'YUWAN', amountMinor: quantity * 100, scale: 1 },
    }],
    excludedItems: [],
    message: '',
  }
}

function purchasePlan(id: string, quantity: number, repeat: number, room = '6657', accountId = 'acc-1'): DouyuGiftPlan {
  return {
    id,
    accountId,
    room,
    kind: 'purchase',
    createdAt: NOW,
    expiresAt: Date.now() + 60_000,
    intervalMs: 1_000,
    totalQuantity: quantity * repeat,
    totalOperations: repeat,
    repeat,
    budget: { currency: 'YUCHI', amountMinor: quantity * repeat * 600, scale: 100 },
    balanceBefore: { currency: 'YUCHI', amountMinor: 5000, scale: 100 },
    rows: [{
      propId: null,
      giftId: 'g-fish',
      name: '鱼丸火箭',
      quantity,
      repeat,
      stock: null,
      expiresAt: null,
      unitPrice: { currency: 'YUCHI', amountMinor: 600, scale: 100 },
      total: { currency: 'YUCHI', amountMinor: quantity * repeat * 600, scale: 100 },
    }],
    excludedItems: [],
    message: '',
  }
}

const sessions: Session[] = []
let calls: Array<{ method: string; args: unknown }> = []
let accountsSnapshot: DouyuAccountsSnapshot
let tasksSnapshot: DouyuTasksSnapshot
let pushTasks: ((snapshot: DouyuTasksSnapshot) => void) | null = null
let executeHandler: (planId: string) => Promise<{ ok: true; value: DouyuGiftResult }>
let cleanupPluginCtx: () => void = () => {}

beforeEach(() => {
  forgetAll()
  calls = []
  pushTasks = null
  cleanupPluginCtx = installTestPluginContext()
  accountsSnapshot = {
    activeAccountId: 'acc-1',
    revision: 1,
    accounts: [{
      id: 'acc-1',
      label: '浮影Fying',
      active: true,
      busy: false,
      uid: '1001',
      login: { loggedIn: true, nickname: '浮影Fying', expiresAt: NOW + 3_600_000, hasSessionCookies: true, cookieCount: 4, authKeysPresent: ['acf_uid'] },
    }],
  }
  tasksSnapshot = {
    activeAccountId: 'acc-1',
    currentRoom: '6657',
    retainedRooms: [],
    runtime: { foreground: true, locked: false, suspended: false },
    tasks: [],
  }
  let planSeq = 0
  executeHandler = async (planId: string) => ({
    ok: true,
    value: {
      planId,
      status: 'completed',
      submittedQuantity: 1,
      confirmedQuantity: 1,
      rows: [{ propId: 'p-glow', giftId: null, name: '荧光棒', quantity: 1, repetition: 1, status: 'receipt-received', message: '' }],
      message: '',
    },
  })

  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (rawMethod: string, rawArgs: unknown) => {
      const isPlugin = rawMethod === 'pluginInvoke'
      const method = isPlugin ? (rawArgs as { method: string }).method : rawMethod
      const args = isPlugin ? (rawArgs as { args: unknown }).args : rawArgs
      calls.push({ method, args })
      if (method === 'listDouyuAccounts') return { ok: true, value: accountsSnapshot }
      if (method === 'getDouyuTasks') return { ok: true, value: tasksSnapshot }
      if (method === 'getInventory') return { ok: true, value: INVENTORY }
      if (method === 'getGiftCatalog') return { ok: true, value: CATALOG }
      if (method === 'previewInventoryGift') {
        const input = (args as { input: { room: string; selection: 'all' | Array<{ propId: string; quantity: number }> } }).input
        const qty = input.selection === 'all' ? 12 : input.selection[0]!.quantity
        return { ok: true, value: inventoryPlan(`inv-${++planSeq}`, qty, input.room) }
      }
      if (method === 'previewPurchaseGift') {
        const input = (args as { input: { room: string; quantity: number; repeat: number } }).input
        return { ok: true, value: purchasePlan(`pur-${++planSeq}`, input.quantity, input.repeat, input.room) }
      }
      if (method === 'executeGiftPlan') return await executeHandler((args as { planId: string }).planId)
      if (method === 'cancelGiftPlan') return { ok: true, value: {} }
      return { ok: false, code: 'unexpected', message: method }
    }) as unknown as StreamSyncerBridge['invoke'],
    subscribeDouyuAccounts: () => () => {},
    subscribeDouyuTasks: (listener: (snapshot: DouyuTasksSnapshot) => void) => {
      pushTasks = listener
      return () => { pushTasks = null }
    },
    subscribeDanmaku: () => () => {},
    subscribeFeatures: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  cleanupPluginCtx()
  while (sessions.length > 0) sessions.pop()?.dispose()
  forgetAll()
  vi.unstubAllGlobals()
})

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  session.connectDanmaku('6657')
  session.flush()
  return session
}

describe('GiftPanel floating player gift drawer', () => {
  it('enables backpack gifting and purchase tabs by default without an experimental gate', async () => {
    const session = makeSession()
    const onClose = vi.fn()
    const onOpenSettings = vi.fn()
    render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={onClose} onOpenSettings={onOpenSettings} />
      </SessionProvider>,
    )

    expect(await screen.findByText('荧光棒')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '背包道具' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '购买礼物' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeInTheDocument()
    expect(screen.queryByRole('note', { name: '斗鱼送礼提示' })).toBeNull()
    expect(screen.queryByRole('button', { name: '前往开启' })).toBeNull()
  })

  it('guides logged-out viewers to Douyu login without querying inventory', async () => {
    accountsSnapshot = {
      activeAccountId: 'acc-1',
      revision: 1,
      accounts: [{ id: 'acc-1', label: '主号', active: true, busy: false, login: { loggedIn: false, expiresAt: null, hasSessionCookies: false, cookieCount: 0, authKeysPresent: [] } }],
    }
    const session = makeSession()
    const onClose = vi.fn()
    const onOpenSettings = vi.fn()
    render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={onClose} onOpenSettings={onOpenSettings} />
      </SessionProvider>,
    )

    const loginBtn = await screen.findByRole('button', { name: '前往登录斗鱼' })
    expect(calls.some((call) => call.method === 'getInventory')).toBe(false)
    fireEvent.click(loginBtn)
    expect(remembered('douyu:tab')).toBe('accounts')
    expect(onClose).toHaveBeenCalledOnce()
    expect(onOpenSettings).toHaveBeenCalledWith('accounts', 'douyu', 'accounts')
  })

  it('supports backpack quick-fill, preview cancel/edit retirement, in-flight close lock, and stock refresh after completion', async () => {
    let resolveExecute!: (value: { ok: true; value: DouyuGiftResult }) => void
    executeHandler = () => new Promise((resolve) => { resolveExecute = resolve })

    const session = makeSession()
    const onClose = vi.fn()
    const onOpenSettings = vi.fn()
    const onBusyChange = vi.fn()
    render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={onClose} onOpenSettings={onOpenSettings} onBusyChange={onBusyChange} />
      </SessionProvider>,
    )

    await screen.findByText('荧光棒')
    fireEvent.click(screen.getByRole('button', { name: '荧光棒 全部' }))
    expect(screen.getByLabelText('荧光棒 赠送数量')).toHaveValue('12')

    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    const confirmSection = await screen.findByRole('region', { name: '赠送确认单' })
    expect(within(confirmSection).getByText('背包赠送确认单')).toBeInTheDocument()
    expect(within(confirmSection).getByText('×12')).toBeInTheDocument()

    // Editing quantity immediately retires the unused preview plan.
    fireEvent.click(screen.getByRole('button', { name: '荧光棒 填入 1' }))
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'cancelGiftPlan' && (call.args as { planId: string }).planId === 'inv-1')).toBe(true)
    })
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()

    // Generate again, then cancel via the compact 取消 button.
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'cancelGiftPlan' && (call.args as { planId: string }).planId === 'inv-2')).toBe(true)
    })

    // Generate third plan and confirm execution.
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))

    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true))
    // Escape, close button, and 完整背包 are all locked while gifting is in flight.
    expect(screen.getByRole('button', { name: '关闭礼物面板' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '完整背包' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('complementary', { name: '斗鱼礼物' }), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      resolveExecute({
        ok: true,
        value: {
          planId: 'inv-3',
          status: 'completed',
          submittedQuantity: 1,
          confirmedQuantity: 1,
          rows: [{ propId: 'p-glow', giftId: null, name: '荧光棒', quantity: 1, repetition: 1, status: 'receipt-received', message: '' }],
          message: '',
        },
      })
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByRole('region', { name: '赠送结果' })).toBeInTheDocument())
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
    expect(screen.getByLabelText('荧光棒 赠送数量')).toHaveValue('')
    // Fresh stock read runs automatically after completed inventory gift.
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'getInventory' && (call.args as { refresh?: boolean }).refresh === true)).toBe(true)
    })

    // 完整背包 jumps straight to 设置 > 账号 > 斗鱼 > 背包.
    fireEvent.click(screen.getByRole('button', { name: '完整背包' }))
    expect(remembered('douyu:tab')).toBe('backpack')
    expect(onClose).toHaveBeenCalledOnce()
    expect(onOpenSettings).toHaveBeenCalledWith('accounts', 'douyu', 'backpack')
  })

  it('auto-loads catalog on 购买礼物 tab, shows budget and balance confirmation, and retires unexecuted plan on room auth change', async () => {
    const session = makeSession()
    render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={() => {}} onOpenSettings={() => {}} />
      </SessionProvider>,
    )

    await screen.findByText('荧光棒')
    fireEvent.click(screen.getByRole('tab', { name: '购买礼物' }))
    const radio = await screen.findByRole('radio', { name: '鱼丸火箭' })
    expect(screen.getByRole('radio', { name: '限定礼物' })).toBeDisabled()

    fireEvent.click(radio)
    expect(screen.getByLabelText('每次数量')).toHaveValue('1')
    expect(screen.getByLabelText('赠送次数')).toHaveValue('1')
    fireEvent.click(screen.getByRole('button', { name: '×10' }))
    expect(screen.getByLabelText('每次数量')).toHaveValue('10')

    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    const confirmSection = await screen.findByRole('region', { name: '赠送确认单' })
    expect(within(confirmSection).getByText('购买并赠送确认单')).toBeInTheDocument()
    expect(within(confirmSection).getByText('60 鱼翅')).toBeInTheDocument()
    expect(within(confirmSection).getByText('50 鱼翅')).toBeInTheDocument()

    // Losing authorized gift room immediately retires the unexecuted purchase plan.
    act(() => {
      pushTasks?.({ ...tasksSnapshot, currentRoom: '9999' })
    })
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'cancelGiftPlan' && (call.args as { planId: string }).planId === 'pur-1')).toBe(true)
    })
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()
  })

  it('allows stopping an in-flight gift execution, locks Escape while busy, and closes on window Escape when idle', async () => {
    let resolveExecute!: (value: { ok: true; value: DouyuGiftResult }) => void
    executeHandler = () => new Promise((resolve) => { resolveExecute = resolve })

    const session = makeSession()
    const onClose = vi.fn()
    render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={onClose} onOpenSettings={() => {}} />
      </SessionProvider>,
    )

    await screen.findByText('荧光棒')
    fireEvent.click(screen.getByRole('button', { name: '荧光棒 填入 1' }))
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))

    await waitFor(() => {
      expect(calls.some((call) => call.method === 'executeGiftPlan' && (call.args as { planId: string }).planId === 'inv-1')).toBe(true)
    })

    // Clicking 停止剩余 while gifting is in flight cancels remaining sends.
    fireEvent.click(screen.getByRole('button', { name: '停止剩余' }))
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'cancelGiftPlan' && (call.args as { planId: string }).planId === 'inv-1')).toBe(true)
    })
    // Escape on document.body still stays locked while in-flight.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      resolveExecute({
        ok: true,
        value: {
          planId: 'inv-1',
          status: 'cancelled',
          reason: 'cancelled',
          submittedQuantity: 1,
          confirmedQuantity: 1,
          rows: [{ propId: 'p-glow', giftId: null, name: '荧光棒', quantity: 1, repetition: 1, status: 'receipt-received', message: '' }],
          message: '',
        },
      })
      await Promise.resolve()
    })
    await screen.findByRole('region', { name: '赠送结果' })

    // Once idle, Escape on document.body closes the panel immediately.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('does not wipe another room picks or refresh the new room when a previous room gift receipt resolves late', async () => {
    let resolveExecute!: (value: { ok: true; value: DouyuGiftResult }) => void
    executeHandler = () => new Promise((resolve) => { resolveExecute = resolve })

    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (rawMethod: string, rawArgs: unknown) => {
      const isPlugin = rawMethod === 'pluginInvoke'
      const method = isPlugin ? (rawArgs as { method: string }).method : rawMethod
      const args = isPlugin ? (rawArgs as { args: unknown }).args : rawArgs
      if (method === 'getInventory') {
        const room = (args as { room?: string }).room ?? '6657'
        calls.push({ method, args })
        return { ok: true, value: { ...INVENTORY, room } }
      }
      return original(rawMethod as never, rawArgs as never)
    }) as StreamSyncerBridge['invoke'])

    const session = makeSession()
    const { rerender } = render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={() => {}} onOpenSettings={() => {}} />
      </SessionProvider>,
    )

    await screen.findByText('荧光棒')
    fireEvent.click(screen.getByRole('button', { name: '荧光棒 填入 1' }))
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))
    await waitFor(() => expect(calls.some((call) => call.method === 'executeGiftPlan')).toBe(true))

    // Switch panel room to 9999 while room 6657's execution is still in flight.
    rerender(
      <SessionProvider session={session}>
        <GiftPanel room="9999" onClose={() => {}} onOpenSettings={() => {}} />
      </SessionProvider>,
    )

    // Late completion of room 6657 must NOT trigger a forced post-gift refresh (refresh: true) on room 9999.
    await act(async () => {
      resolveExecute({
        ok: true,
        value: {
          planId: 'inv-1',
          status: 'completed',
          submittedQuantity: 1,
          confirmedQuantity: 1,
          rows: [{ propId: 'p-glow', giftId: null, name: '荧光棒', quantity: 1, repetition: 1, status: 'receipt-received', message: '' }],
          message: '',
        },
      })
      await Promise.resolve()
    })
    await screen.findByRole('region', { name: '赠送结果' })
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'getInventory' && (call.args as { room?: string }).room === '9999')).toBe(true)
    })
    expect(calls.some((call) => call.method === 'getInventory' && (call.args as { room?: string; refresh?: boolean }).room === '9999' && (call.args as { refresh?: boolean }).refresh === true)).toBe(false)
  })

  it('supports single-unit and fixed-tier batch-limited gifts, collapses unavailable gifts, and resets quantity when refreshed tiers narrow', async () => {
    let driverTiers: number[] = [1, 9, 66]
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (rawMethod: string, rawArgs: unknown) => {
      const isPlugin = rawMethod === 'pluginInvoke'
      const method = isPlugin ? (rawArgs as { method: string }).method : rawMethod
      const args = isPlugin ? (rawArgs as { args: unknown }).args : rawArgs
      if (method === 'getGiftCatalog') {
        calls.push({ method, args })
        return {
          ok: true,
          value: {
            room: '6657',
            checkedAt: NOW,
            onceLimit: 500_000,
            items: [
              { giftId: 'g-off', name: '钻粉超火', skinId: 0, unitPrice: { currency: 'YUCHI', amountMinor: 200_000, scale: 100 }, countLimit: 0, available: false, unavailableReason: '当前不可赠送', allowedQuantities: null },
              { giftId: 'g-plane', name: '飞机', skinId: 2, unitPrice: { currency: 'YUCHI', amountMinor: 10_000, scale: 100 }, countLimit: 0, available: true, unavailableReason: null, allowedQuantities: [1] },
              { giftId: 'g-driver', name: '老司机', skinId: 9, unitPrice: { currency: 'YUCHI', amountMinor: 600, scale: 100 }, countLimit: 0, available: true, unavailableReason: null, allowedQuantities: driverTiers },
            ],
          },
        }
      }
      return original(rawMethod as never, rawArgs as never)
    }) as StreamSyncerBridge['invoke'])

    const session = makeSession()
    render(
      <SessionProvider session={session}>
        <GiftPanel room="6657" onClose={() => {}} onOpenSettings={() => {}} />
      </SessionProvider>,
    )

    await screen.findByText('荧光棒')
    fireEvent.click(screen.getByRole('tab', { name: '购买礼物' }))
    const planeRadio = await screen.findByRole('radio', { name: '飞机' })
    expect(screen.getByText('不可赠礼物（1）')).toBeInTheDocument()

    // Single-unit gift locks 每次数量 to 1 and hides ×10 preset.
    fireEvent.click(planeRadio)
    expect(screen.getByLabelText('每次数量')).toHaveValue('1')
    expect(screen.getByLabelText('每次数量')).toBeDisabled()
    expect(screen.queryByRole('button', { name: '×10' })).toBeNull()
    expect(screen.getByText('单次限 1 个，可调次数')).toBeInTheDocument()

    // Fixed-tier gift shows official tier chips, rejects invalid custom numbers, and accepts official tiers.
    fireEvent.click(screen.getByRole('radio', { name: '老司机' }))
    const qtyInput = screen.getByLabelText('每次数量')
    expect(qtyInput).toBeEnabled()
    const tierGroup = screen.getByRole('group', { name: '可选单次数量档位' })
    expect(within(tierGroup).getByRole('button', { name: '9' })).toBeInTheDocument()
    expect(within(tierGroup).getByRole('button', { name: '66' })).toBeInTheDocument()

    fireEvent.change(qtyInput, { target: { value: '5' } })
    expect(screen.getByText('该礼物每次仅支持送 1、9、66 个')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()

    fireEvent.click(within(tierGroup).getByRole('button', { name: '66' }))
    expect(qtyInput).toHaveValue('66')
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeEnabled()

    // Narrowing tiers on catalog refresh automatically resets an invalidated selection back to the first tier.
    driverTiers = [1, 9]
    fireEvent.click(screen.getByRole('button', { name: '刷新礼物目录' }))
    await waitFor(() => expect(qtyInput).toHaveValue('1'))
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeEnabled()
  })
})
