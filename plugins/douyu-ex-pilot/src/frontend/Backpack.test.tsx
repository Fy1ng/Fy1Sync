/**
 * The backpack spends real items and currency. These tests pin the rules that keep it
 * honest: only a previewed plan is executed, by its id, once; any edit retires the plan;
 * unknown values are never rendered as 0 or 永久; the purchase confirmation shows every
 * number the viewer is about to spend.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../../electron/contracts'
import type { DouyuGiftPlan, DouyuInventorySnapshot } from '../backend/inventoryTypes'
import { Backpack } from './Backpack'
import type { DouyuData } from './hostBridge'
import { installTestPluginContext } from './testHostHelper'

type Call = { method: string; args: unknown }
let calls: Call[] = []
let executeReply: () => Promise<unknown>
let inventoryReply: (args: { accountId: string; room?: string; refresh?: boolean }) => Promise<unknown> | unknown
let previewReply: ((args: unknown) => Promise<unknown> | unknown) | null = null
let catalogReply: ((args: unknown) => Promise<unknown> | unknown) | null = null

const inventory: DouyuInventorySnapshot = {
  accountId: 'a1', room: '100', checkedAt: 1_700_000_000_000, message: '',
  items: [
    { propId: '268', name: '荧光棒', iconUrl: null, quantity: 5, propType: 1, isValuable: false, valueClass: 'valuable',
      expiration: { kind: 'timestamp', expiresAt: 1_800_000_000_000, dayBucket: null }, rawPrice: 10,
      unitValue: { currency: 'YUWAN', amountMinor: 100, scale: 1 }, totalValue: { currency: 'YUWAN', amountMinor: 500, scale: 1 },
      intimacyPerUnit: 1, intimacyTotal: 5, canGift: true, unavailableReason: null, batchSupported: true },
    { propId: '777', name: '神秘道具', iconUrl: null, quantity: 2, propType: null, isValuable: null, valueClass: 'unknown',
      expiration: { kind: 'unknown', expiresAt: null, dayBucket: null }, rawPrice: null,
      unitValue: null, totalValue: null, intimacyPerUnit: null, intimacyTotal: null,
      canGift: false, unavailableReason: '类型不受支持', batchSupported: false },
  ],
  totals: { quantity: 7, knownValue: [{ currency: 'YUWAN', amountMinor: 500, scale: 1 }], unvaluedItems: 1, knownIntimacy: 5, unknownIntimacyItems: 1 },
}

const inventoryPlan = (id: string, quantity: number, intervalMs: number): DouyuGiftPlan => ({
  id, accountId: 'a1', room: '100', kind: 'inventory', createdAt: Date.now(), expiresAt: Date.now() + 120_000,
  intervalMs, totalQuantity: quantity, totalOperations: 1, repeat: 1, budget: null, balanceBefore: null,
  rows: [{ propId: '268', giftId: null, name: '荧光棒', quantity, repeat: 1, stock: 5, expiresAt: 1_800_000_000_000,
    unitPrice: { currency: 'YUWAN', amountMinor: 100, scale: 1 }, total: { currency: 'YUWAN', amountMinor: 100 * quantity, scale: 1 } }],
  excludedItems: [{ propId: '777', name: '神秘道具', quantity: 2, reason: '类型不受支持' }], message: '',
})

const purchasePlan = (id: string, input: { giftId: string; quantity: number; repeat: number; intervalMs: number }): DouyuGiftPlan => ({
  id, accountId: 'a1', room: '100', kind: 'purchase', createdAt: Date.now(), expiresAt: Date.now() + 120_000,
  intervalMs: input.intervalMs, totalQuantity: input.quantity * input.repeat, totalOperations: input.repeat, repeat: input.repeat,
  budget: { currency: 'YUCHI', amountMinor: 1000 * input.quantity * input.repeat, scale: 100 },
  balanceBefore: { currency: 'YUCHI', amountMinor: 123_400, scale: 100 },
  rows: [{ propId: null, giftId: input.giftId, name: '飞机', quantity: input.quantity, repeat: input.repeat, stock: null, expiresAt: null,
    unitPrice: { currency: 'YUCHI', amountMinor: 1000, scale: 100 }, total: { currency: 'YUCHI', amountMinor: 1000 * input.quantity * input.repeat, scale: 100 } }],
  excludedItems: [], message: '',
})

let cleanupPluginCtx: () => void = () => {}

beforeEach(() => {
  calls = []
  let plans = 0
  cleanupPluginCtx = installTestPluginContext()
  executeReply = async () => ({ status: 'completed', rows: [], submittedQuantity: 1, confirmedQuantity: 1, message: '' })
  inventoryReply = (args) => ({ ok: true, value: { ...inventory, accountId: args.accountId, room: args.room ?? '100' } })
  previewReply = null
  catalogReply = null
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (rawMethod: string, rawArgs: unknown) => {
      const isPlugin = rawMethod === 'pluginInvoke'
      const method = isPlugin ? (rawArgs as { method: string }).method : rawMethod
      const args = isPlugin ? (rawArgs as { args: unknown }).args : rawArgs
      calls.push({ method, args })
      if (method === 'getInventory') return await inventoryReply(args as { accountId: string; room?: string; refresh?: boolean })
      if (method === 'previewInventoryGift') {
        if (previewReply) return await previewReply(args)
        const { input } = args as { input: { room: string; selection: 'all' | { quantity: number }[]; intervalMs: number } }
        return { ok: true, value: { ...inventoryPlan(`g${++plans}`, input.selection === 'all' ? 5 : input.selection[0]!.quantity, input.intervalMs), room: input.room } }
      }
      if (method === 'getGiftCatalog') {
        if (catalogReply) return await catalogReply(args)
        const { room } = args as { room: string }
        return { ok: true, value: { room, checkedAt: 1, onceLimit: null, items: [
          { giftId: '195', name: '飞机', unitPrice: { currency: 'YUCHI', amountMinor: 1000, scale: 100 }, skinId: 0, available: true, unavailableReason: null, countLimit: 0 },
          { giftId: '196', name: '火箭', unitPrice: { currency: 'YUCHI', amountMinor: 50000, scale: 100 }, skinId: 0, available: false, unavailableReason: '本房间不可赠', countLimit: null },
        ] } }
      }
      if (method === 'previewPurchaseGift') return { ok: true, value: purchasePlan(`g${++plans}`, (args as { input: never }).input) }
      if (method === 'executeGiftPlan') {
        const reply = await executeReply() as object
        return { ok: true, value: { planId: (args as { planId: string }).planId, ...reply } }
      }
      if (method === 'cancelGiftPlan') return { ok: true, value: { cancelled: true } }
      return { ok: false, code: 'x', message: 'unexpected' }
    }) as unknown as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => { cleanup(); cleanupPluginCtx(); vi.unstubAllGlobals() })

const named = (method: string): Call[] => calls.filter((call) => call.method === method)

const dataFor = (loggedIn = true): DouyuData => ({
  active: { id: 'a1', label: '主号', active: true, busy: false, login: { loggedIn } },
  accountsBusy: false,
  tasks: { activeAccountId: 'a1', currentRoom: '100', retainedRooms: [], tasks: [] },
} as unknown as DouyuData)

async function openPack(): Promise<void> {
  render(<Backpack data={dataFor()} room="100" />)
  await screen.findByRole('region', { name: '背包库存' })
  await screen.findByText('神秘道具')
}

async function toInventoryPlan(quantity = '2'): Promise<void> {
  await openPack()
  fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: quantity } })
  fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
  await screen.findByRole('region', { name: '赠送确认单' })
}

describe('backpack inventory', () => {
  it('keeps unknown values unknown and never shows them as 0 or permanent', async () => {
    await openPack()
    const row = screen.getByText('神秘道具').closest('tr')!
    const cells = within(row).getAllByRole('cell').map((cell) => cell.textContent)
    expect(cells.slice(2, 6)).toEqual(['未知', '未知', '未知', '未知'])
    expect(within(row).queryByText('永久')).toBeNull()
    expect(within(row).queryByText(/^0/)).toBeNull()
    const totals = screen.getByLabelText('背包汇总')
    expect(within(totals).getByText('500 鱼丸')).toBeInTheDocument()
    expect(within(totals).getAllByText('1 项')).toHaveLength(2)
    expect(named('getInventory')[0]!.args).toEqual({ accountId: 'a1', room: '100' })
  })

  it('asks for a sign-in and reads nothing when the account is signed out', () => {
    render(<Backpack data={dataFor(false)} room="100" />)
    expect(screen.getByText('当前账号未登录。请在「账号」中登录后使用背包。')).toBeInTheDocument()
    expect(calls).toEqual([])
  })

  it('waits for a valid target room instead of sending an empty-room inventory request', async () => {
    const disconnected: DouyuData = {
      ...dataFor(true),
      tasks: { activeAccountId: 'a1', currentRoom: null, retainedRooms: [], tasks: [] } as unknown as DouyuData['tasks'],
    }
    render(<Backpack data={disconnected} room={null} />)
    expect(screen.getByText('请填写目标房间号，或先连接直播间')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新库存' })).toBeDisabled()
    expect(calls).toEqual([])

    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '100' } })
    expect(calls).toEqual([])
    const refresh = screen.getByRole('button', { name: '刷新库存' })
    expect(refresh).toBeEnabled()
    fireEvent.click(refresh)
    await screen.findByText('神秘道具')
    expect(named('getInventory')).toEqual([{ method: 'getInventory', args: { accountId: 'a1', room: '100', refresh: true } }])
  })

  it('rejects inventory snapshots whose room or accountId does not match the requested scope', async () => {
    inventoryReply = () => ({ ok: true, value: { ...inventory, accountId: 'a1', room: '999' } })
    render(<Backpack data={dataFor()} room="100" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('背包读取失败，请重试')
    expect(screen.queryByText('神秘道具')).toBeNull()

    cleanup()
    inventoryReply = () => ({ ok: true, value: { ...inventory, accountId: 'other', room: '100' } })
    render(<Backpack data={dataFor()} room="100" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('背包读取失败，请重试')
    expect(screen.queryByText('神秘道具')).toBeNull()
  })

  it('ignores late success and late failure from a superseded room read', async () => {
    let settleFirst!: (value: unknown) => void
    let callCount = 0
    inventoryReply = (args) => {
      callCount++
      if (callCount === 1) return new Promise(resolve => { settleFirst = resolve })
      return { ok: true, value: { ...inventory, accountId: args.accountId, room: args.room ?? '200' } }
    }
    render(<Backpack data={dataFor()} room="100" />)
    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '200' } })
    expect(screen.getByRole('button', { name: '刷新库存' })).toBeEnabled()
    await act(async () => { settleFirst({ ok: false, code: 'OLD_ERR', message: '旧房读取失败' }) })
    expect(screen.queryByRole('alert')).toBeNull()

    // Now test late success from an earlier room after switching rooms.
    cleanup()
    calls = []
    callCount = 0
    inventoryReply = (args) => {
      callCount++
      if (callCount === 1) return new Promise(resolve => { settleFirst = resolve })
      return { ok: true, value: { ...inventory, accountId: args.accountId, room: args.room ?? '200' } }
    }
    render(<Backpack data={dataFor()} room="100" />)
    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '200' } })
    await act(async () => { settleFirst({ ok: true, value: { ...inventory, accountId: 'a1', room: '100' } }) })
    expect(screen.queryByText('神秘道具')).toBeNull()
  })

  it('clears manual room draft on A -> B -> A account switches and auto-reads once even when manual room matched default', async () => {
    const dataForAccount = (id: string, label: string, currentRoom: string | null = '100'): DouyuData => ({
      active: { id, label, active: true, busy: false, login: { loggedIn: true } },
      accountsBusy: false,
      tasks: { activeAccountId: id, currentRoom, retainedRooms: [], tasks: [] },
    } as unknown as DouyuData)

    const view = render(<Backpack data={dataForAccount('a1', '主号')} room="100" />)
    await screen.findByText('神秘道具')
    // Actually trigger React onChange (100 -> 200 -> 100) so manualDraft is created matching default room '100',
    // then switch to a2: a2 must reset manualDraft and auto-read exactly once.
    const roomInput = screen.getByRole('textbox', { name: '目标房间号' })
    fireEvent.change(roomInput, { target: { value: '200' } })
    fireEvent.change(roomInput, { target: { value: '100' } })
    calls = []
    view.rerender(<Backpack data={dataForAccount('a2', '小号')} room="100" />)
    await waitFor(() => expect(named('getInventory')).toEqual([{ method: 'getInventory', args: { accountId: 'a2', room: '100' } }]))

    // Type another room '200' under a2 -> hides stale inventory -> switch to a1 -> switch back to a2:
    // a2 must NOT restore the stale manual '200' draft and must auto-read '100'.
    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '200' } })
    expect(screen.queryByText('神秘道具')).toBeNull()
    expect(screen.getByText('目标房间已变更，请点击「刷新库存」核对该房间库存')).toBeInTheDocument()

    view.rerender(<Backpack data={dataForAccount('a1', '主号')} room="100" />)
    expect(screen.getByRole('textbox', { name: '目标房间号' })).toHaveValue('100')
    await waitFor(() => expect(named('getInventory').at(-1)?.args).toEqual({ accountId: 'a1', room: '100' }))

    calls = []
    view.rerender(<Backpack data={dataForAccount('a2', '小号')} room="100" />)
    expect(screen.getByRole('textbox', { name: '目标房间号' })).toHaveValue('100')
    await waitFor(() => expect(named('getInventory')).toEqual([{ method: 'getInventory', args: { accountId: 'a2', room: '100' } }]))
  })

  it('re-reads inventory on same-room disconnect and reconnect', async () => {
    const make = (currentRoom: string | null): DouyuData => ({
      ...dataFor(),
      tasks: { activeAccountId: 'a1', currentRoom, retainedRooms: [], tasks: [] } as unknown as DouyuData['tasks'],
    })
    const view = render(<Backpack data={make('100')} room="100" />)
    await screen.findByText('神秘道具')
    expect(named('getInventory')).toHaveLength(1)

    view.rerender(<Backpack data={make(null)} room={null} />)
    expect(screen.getByRole('textbox', { name: '目标房间号' })).toHaveValue('')

    view.rerender(<Backpack data={make('100')} room="100" />)
    await waitFor(() => expect(named('getInventory')).toHaveLength(2))
  })
})

describe('gifting from the backpack', () => {
  it('executes only the previewed plan, by id, once, even on a double click', async () => {
    let release!: (value: unknown) => void
    executeReply = () => new Promise((resolve) => { release = resolve })
    await toInventoryPlan()
    expect(named('executeGiftPlan')).toEqual([])
    expect(named('previewInventoryGift')[0]!.args).toEqual({
      accountId: 'a1', input: { room: '100', selection: [{ propId: '268', quantity: 2 }], intervalMs: 1000 },
    })
    expect(screen.getByRole('textbox', { name: '赠送间隔（秒）' })).toHaveValue('1')
    expect(within(screen.getByRole('region', { name: '赠送确认单' })).getByText('1 秒')).toBeInTheDocument()
    const confirm = screen.getByRole('button', { name: '确认赠送' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    // The second click must neither execute again nor hit the stop button.
    expect(confirm).toBeDisabled()
    expect(screen.getByRole('button', { name: '停止剩余' })).toBeEnabled()
    expect(named('cancelGiftPlan')).toEqual([])
    await act(async () => { release({ status: 'completed', rows: [], submittedQuantity: 2, confirmedQuantity: 2, message: '' }) })
    await screen.findByRole('region', { name: '赠送结果' })
    expect(named('executeGiftPlan')).toEqual([{ method: 'executeGiftPlan', args: { planId: 'g1' } }])
    expect(screen.getByRole('button', { name: '确认赠送' })).toBeDisabled()
  })

  it('retires the plan when a quantity changes, and the stale plan cannot be confirmed', async () => {
    await toInventoryPlan()
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '3' } })
    await waitFor(() => expect(named('cancelGiftPlan')).toEqual([{ method: 'cancelGiftPlan', args: { planId: 'g1' } }]))
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()
    expect(screen.queryByRole('button', { name: '确认赠送' })).toBeNull()
    expect(named('executeGiftPlan')).toEqual([])
  })

  it('retires the plan when the room or interval changes', async () => {
    await toInventoryPlan()
    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '200' } })
    await waitFor(() => expect(named('cancelGiftPlan')).toHaveLength(1))
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()

    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.change(screen.getByRole('textbox', { name: '赠送间隔（秒）' }), { target: { value: '2' } })
    await waitFor(() => expect(named('cancelGiftPlan').map((call) => call.args)).toEqual([{ planId: 'g1' }, { planId: 'g2' }]))
    expect(screen.queryByRole('button', { name: '确认赠送' })).toBeNull()
  })

  it('retires an unexecuted plan when the page closes', async () => {
    await toInventoryPlan()
    cleanup()
    expect(named('cancelGiftPlan')).toEqual([{ method: 'cancelGiftPlan', args: { planId: 'g1' } }])
    expect(named('executeGiftPlan')).toEqual([])
  })

  it('rejects a quantity above the stock just read', async () => {
    await openPack()
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '6' } })
    expect(screen.getByText('数量须为 1 到当前库存之间的整数')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
  })

  it('sends selection all, lists exclusions, and shows unknown outcomes without retrying', async () => {
    executeReply = async () => ({ status: 'waiting-user', reason: 'unconfirmed', submittedQuantity: 5, confirmedQuantity: 0, message: '',
      rows: [{ propId: '268', giftId: null, name: '荧光棒', quantity: 5, repetition: 1, status: 'unknown', message: '' }] })
    await openPack()
    fireEvent.click(screen.getByRole('radio', { name: '全部可赠道具' }))
    const interval = screen.getByRole('textbox', { name: '赠送间隔（秒）' })
    const preview = screen.getByRole('button', { name: '生成确认单' })
    fireEvent.change(interval, { target: { value: '0.0001' } })
    expect(interval).toBeInvalid()
    expect(screen.getByText('请输入 0 至 60 秒，最多 3 位小数。')).toBeInTheDocument()
    expect(preview).toBeDisabled()
    fireEvent.change(interval, { target: { value: '1.001' } })
    fireEvent.click(preview)
    const plan = await screen.findByRole('region', { name: '赠送确认单' })
    expect(named('previewInventoryGift')[0]!.args).toEqual({
      accountId: 'a1', input: { room: '100', selection: 'all', intervalMs: 1001 },
    })
    expect(within(plan).getByText('1.001 秒')).toBeInTheDocument()
    expect(within(plan).getByText(/类型不受支持/)).toBeInTheDocument()
    fireEvent.click(within(plan).getByRole('button', { name: '确认赠送' }))
    const result = await screen.findByRole('region', { name: '赠送结果' })
    expect(within(result).getByText('结果未知')).toBeInTheDocument()
    expect(within(result).getByText('已提交 5 · 已收到回执 0')).toBeInTheDocument()
    expect(named('executeGiftPlan')).toHaveLength(1)
    expect(named('previewInventoryGift')).toHaveLength(1)
  })
})

describe('buying and sending gifts', () => {
  async function toPurchasePlan(): Promise<HTMLElement> {
    await openPack()
    fireEvent.click(screen.getByRole('radio', { name: '购买礼物' }))
    fireEvent.click(screen.getByRole('button', { name: '读取礼物目录' }))
    await screen.findByRole('radio', { name: '飞机' })
    expect(screen.getByRole('radio', { name: '火箭' })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: '飞机' }))
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: '每次数量' }), { target: { value: '2' } })
    fireEvent.change(screen.getByRole('textbox', { name: '赠送次数' }), { target: { value: '3' } })
    const interval = screen.getByRole('textbox', { name: '购买赠送间隔（秒）' })
    const preview = screen.getByRole('button', { name: '生成确认单' })
    expect(interval).toHaveValue('1')
    fireEvent.change(interval, { target: { value: 'abc' } })
    expect(interval).toBeInvalid()
    expect(preview).toBeDisabled()
    fireEvent.change(interval, { target: { value: '0.500' } })
    fireEvent.click(preview)
    return screen.findByRole('region', { name: '赠送确认单' })
  }

  it('shows every field the viewer is about to spend on before confirming', async () => {
    const plan = await toPurchasePlan()
    expect(named('previewPurchaseGift')[0]!.args).toEqual({
      accountId: 'a1', input: { room: '100', giftId: '195', quantity: 2, repeat: 3, intervalMs: 500 },
    })
    const facts = Object.fromEntries([...plan.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent ?? '']))
    expect(facts['账号']).toBe('主号')
    expect(facts['目标']).toContain('房间 100')
    expect(facts['礼物']).toContain('飞机')
    expect(facts['礼物']).toBe('飞机')
    expect(facts['每次数量']).toBe('2')
    expect(facts['次数']).toBe('3')
    expect(facts['总量']).toBe('6')
    expect(facts['间隔']).toBe('0.5 秒')
    expect(facts['单价']).toContain('10 鱼翅')
    expect(facts['单价']).toBe('10 鱼翅')
    expect(facts['预算']).toContain('60 鱼翅')
    expect(facts['赠送前余额']).toContain('1,234 鱼翅')
    expect(facts['确认单有效期']).toMatch(/剩余 \d+ 秒/)
    expect(within(plan).getByText('排除项')).toBeInTheDocument()
    expect(plan.textContent).not.toMatch(/人民币|元/)
    expect(named('executeGiftPlan')).toEqual([])

    fireEvent.click(within(plan).getByRole('button', { name: '确认赠送' }))
    await screen.findByRole('region', { name: '赠送结果' })
    expect(named('executeGiftPlan')).toEqual([{ method: 'executeGiftPlan', args: { planId: 'g1' } }])
  })

  it('retires the purchase plan when the repeat count changes', async () => {
    await toPurchasePlan()
    fireEvent.change(screen.getByRole('textbox', { name: '赠送次数' }), { target: { value: '4' } })
    await waitFor(() => expect(named('cancelGiftPlan')).toEqual([{ method: 'cancelGiftPlan', args: { planId: 'g1' } }]))
    expect(screen.queryByRole('button', { name: '确认赠送' })).toBeNull()
  })

  it('rejects a repeat count above 10000', async () => {
    await openPack()
    fireEvent.click(screen.getByRole('radio', { name: '购买礼物' }))
    fireEvent.click(screen.getByRole('button', { name: '读取礼物目录' }))
    fireEvent.click(await screen.findByRole('radio', { name: '飞机' }))
    fireEvent.change(screen.getByRole('textbox', { name: '每次数量' }), { target: { value: '1' } })
    fireEvent.change(screen.getByRole('textbox', { name: '赠送次数' }), { target: { value: '10001' } })
    expect(screen.getByText('次数须为 1 到 10000 的整数')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
  })

  it('keeps completed purchase result visible if a late catalog refresh marks the gift unavailable', async () => {
    let releaseCatalog!: (value: unknown) => void
    let catalogCalls = 0
    catalogReply = () => {
      catalogCalls++
      if (catalogCalls === 1) {
        return { ok: true, value: { room: '100', checkedAt: 1, onceLimit: null, items: [
          { giftId: '195', name: '飞机', unitPrice: { currency: 'YUCHI', amountMinor: 1000, scale: 100 }, skinId: 0, available: true, unavailableReason: null, countLimit: 0 },
          { giftId: '196', name: '火箭', unitPrice: { currency: 'YUCHI', amountMinor: 50000, scale: 100 }, skinId: 0, available: false, unavailableReason: '本房间不可赠', countLimit: null },
        ] } }
      }
      return new Promise(resolve => { releaseCatalog = resolve })
    }
    const plan = await toPurchasePlan()
    // Kick off a second catalog read before confirming; let it land after execution completes.
    fireEvent.click(screen.getByRole('button', { name: '重新读取礼物目录' }))
    fireEvent.click(within(plan).getByRole('button', { name: '确认赠送' }))
    await screen.findByRole('region', { name: '赠送结果' })
    await act(async () => {
      releaseCatalog({ ok: true, value: { room: '100', checkedAt: 2, onceLimit: null, items: [
        { giftId: '195', name: '飞机', unitPrice: { currency: 'YUCHI', amountMinor: 1000, scale: 100 }, skinId: 0, available: false, unavailableReason: '已下架', countLimit: 0 },
      ] } })
    })
    expect(screen.getByRole('region', { name: '赠送结果' })).toBeInTheDocument()
  })

  it('checks the latest selected gift when a late catalog refresh resolves (both A->B invalidation orders)', async () => {
    const giftA = { giftId: '195', name: '飞机', unitPrice: { currency: 'YUCHI', amountMinor: 1000, scale: 100 }, skinId: 0, available: true, unavailableReason: null, countLimit: 0 }
    const giftB = { giftId: '197', name: '办卡', unitPrice: { currency: 'YUCHI', amountMinor: 600, scale: 100 }, skinId: 0, available: true, unavailableReason: null, countLimit: 0 }

    // Order 1: start refresh while A is selected -> switch to B and build plan for B -> refresh marks A unavailable & B available:
    // B's plan and selection MUST stay intact.
    let releaseCatalog!: (value: unknown) => void
    let catalogCalls = 0
    catalogReply = () => {
      catalogCalls++
      if (catalogCalls === 1) return { ok: true, value: { room: '100', checkedAt: 1, onceLimit: null, items: [giftA, giftB] } }
      return new Promise(resolve => { releaseCatalog = resolve })
    }
    await openPack()
    fireEvent.click(screen.getByRole('radio', { name: '购买礼物' }))
    fireEvent.click(screen.getByRole('button', { name: '读取礼物目录' }))
    fireEvent.click(await screen.findByRole('radio', { name: '飞机' }))
    fireEvent.click(screen.getByRole('button', { name: '重新读取礼物目录' }))
    fireEvent.click(screen.getByRole('radio', { name: '办卡' }))
    fireEvent.change(screen.getByRole('textbox', { name: '每次数量' }), { target: { value: '1' } })
    fireEvent.change(screen.getByRole('textbox', { name: '赠送次数' }), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    await act(async () => {
      releaseCatalog({ ok: true, value: { room: '100', checkedAt: 2, onceLimit: null, items: [{ ...giftA, available: false }, giftB] } })
    })
    expect(screen.getByRole('region', { name: '赠送确认单' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '办卡' })).toBeChecked()

    // Order 2: start refresh while A is selected -> switch to B and build plan for B -> refresh marks A available & B unavailable:
    // B's unexecuted plan MUST be retired and B deselected.
    cleanup()
    calls = []
    catalogCalls = 0
    await openPack()
    fireEvent.click(screen.getByRole('radio', { name: '购买礼物' }))
    fireEvent.click(screen.getByRole('button', { name: '读取礼物目录' }))
    fireEvent.click(await screen.findByRole('radio', { name: '飞机' }))
    fireEvent.click(screen.getByRole('button', { name: '重新读取礼物目录' }))
    fireEvent.click(screen.getByRole('radio', { name: '办卡' }))
    fireEvent.change(screen.getByRole('textbox', { name: '每次数量' }), { target: { value: '1' } })
    fireEvent.change(screen.getByRole('textbox', { name: '赠送次数' }), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    await act(async () => {
      releaseCatalog({ ok: true, value: { room: '100', checkedAt: 3, onceLimit: null, items: [giftA, { ...giftB, available: false }] } })
    })
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()
    expect(named('cancelGiftPlan')).toHaveLength(1)
    expect(screen.getByRole('radio', { name: '办卡' })).not.toBeChecked()
  })
})

describe('room authorization and cross-room safety', () => {
  it('allows reading inventory but blocks all gifting modes when tasks.currentRoom is null or conflicts with danmaku room', async () => {
    const nullTaskRoom: DouyuData = {
      ...dataFor(),
      tasks: { activeAccountId: 'a1', currentRoom: null, retainedRooms: [], tasks: [] } as unknown as DouyuData['tasks'],
    }
    const view = render(<Backpack data={nullTaskRoom} room="100" />)
    await screen.findByText('神秘道具')
    expect(screen.getByText(/暂时无法赠送/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '2' } })
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: '全部可赠道具' }))
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: '购买礼物' }))
    fireEvent.click(screen.getByRole('button', { name: '读取礼物目录' }))
    fireEvent.click(await screen.findByRole('radio', { name: '飞机' }))
    fireEvent.change(screen.getByRole('textbox', { name: '每次数量' }), { target: { value: '1' } })
    fireEvent.change(screen.getByRole('textbox', { name: '赠送次数' }), { target: { value: '1' } })
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
    expect(named('previewInventoryGift')).toEqual([])
    expect(named('previewPurchaseGift')).toEqual([])
    expect(named('executeGiftPlan')).toEqual([])

    // Explicit conflict between tasks.currentRoom ('100') and danmaku room ('200') also disables gifting.
    view.rerender(<Backpack data={dataFor()} room="200" />)
    expect(screen.getByText('当前直播间状态同步中，请稍候再赠送')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成确认单' })).toBeDisabled()
  })

  it('isolates quantity drafts per room so refreshing another room with the same propId never reuses old quantities', async () => {
    await openPack()
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '3' } })
    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '200' } })
    fireEvent.click(screen.getByRole('button', { name: '刷新库存' }))
    await screen.findByText('房间 200 ·', { exact: false })
    expect(screen.getByRole('textbox', { name: '荧光棒 赠送数量' })).toHaveValue('')

    // Switching back to 100 and refreshing restores room 100's own draft.
    fireEvent.change(screen.getByRole('textbox', { name: '目标房间号' }), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: '刷新库存' }))
    await screen.findByText('房间 100 ·', { exact: false })
    expect(screen.getByRole('textbox', { name: '荧光棒 赠送数量' })).toHaveValue('3')
  })

  it('retires existing plans and late previews on authorized room 100 -> 200 -> 100 even when target room was manually fixed', async () => {
    const make = (currentRoom: string): DouyuData => ({
      ...dataFor(),
      tasks: { activeAccountId: 'a1', currentRoom, retainedRooms: [], tasks: [] } as unknown as DouyuData['tasks'],
    })
    const view = render(<Backpack data={make('100')} room="100" />)
    await screen.findByText('神秘道具')
    // Trigger a real edit (100 -> 200 -> 100) so manualDraft !== null with target room fixed to '100'.
    const roomInput = screen.getByRole('textbox', { name: '目标房间号' })
    fireEvent.change(roomInput, { target: { value: '200' } })
    fireEvent.change(roomInput, { target: { value: '100' } })
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })

    // Authorized room changes 100 -> 200 -> 100: old plan must be retired and never revived.
    view.rerender(<Backpack data={make('200')} room="200" />)
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()
    expect(named('cancelGiftPlan')).toEqual([{ method: 'cancelGiftPlan', args: { planId: 'g1' } }])
    view.rerender(<Backpack data={make('100')} room="100" />)
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()

    // Also verify an in-flight preview started before 100 -> 200 -> 100 is rejected and retired on arrival.
    let resolvePreview!: (value: unknown) => void
    previewReply = () => new Promise(resolve => { resolvePreview = resolve })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    view.rerender(<Backpack data={make('200')} room="200" />)
    view.rerender(<Backpack data={make('100')} room="100" />)
    await act(async () => { resolvePreview({ ok: true, value: inventoryPlan('g-late', 2, 1000) }) })
    expect(screen.queryByRole('region', { name: '赠送确认单' })).toBeNull()
    expect(named('cancelGiftPlan').map(c => c.args)).toContainEqual({ planId: 'g-late' })
  })

  it('defers auto-read during active gifting across 100 -> 200 -> 100, runs once after completion, and keeps execution result visible', async () => {
    let releaseGive!: (value: unknown) => void
    executeReply = () => new Promise(resolve => { releaseGive = resolve })
    const make = (currentRoom: string): DouyuData => ({
      ...dataFor(),
      tasks: { activeAccountId: 'a1', currentRoom, retainedRooms: [], tasks: [] } as unknown as DouyuData['tasks'],
    })
    const view = render(<Backpack data={make('100')} room="100" />)
    await screen.findByText('神秘道具')
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    await screen.findByRole('region', { name: '赠送确认单' })
    fireEvent.click(screen.getByRole('button', { name: '确认赠送' }))

    // Room switches 100 -> 200 -> 100 while giving: stop button remains and no inventory read starts yet.
    calls = []
    view.rerender(<Backpack data={make('200')} room="200" />)
    expect(screen.getByRole('button', { name: '停止剩余' })).toBeEnabled()
    view.rerender(<Backpack data={make('100')} room="100" />)
    expect(named('getInventory')).toEqual([])

    // Giving completes: one deferred auto-read runs and the execution result stays visible.
    await act(async () => { releaseGive({ status: 'completed', rows: [], submittedQuantity: 2, confirmedQuantity: 2, message: '送达完成' }) })
    await waitFor(() => expect(named('getInventory')).toEqual([{ method: 'getInventory', args: { accountId: 'a1', room: '100' } }]))
    const result = screen.getByRole('region', { name: '赠送结果' })
    expect(result).toHaveTextContent('送达完成')
  })

  it('does not borrow another room inventory expiry into a retained completed plan while keeping the result visible', async () => {
    inventoryReply = (args) => ({
      ok: true,
      value: {
        ...inventory,
        accountId: args.accountId,
        room: args.room ?? '100',
        items: [
          {
            ...inventory.items[0]!,
            expiration: args.room === '200'
              ? { kind: 'permanent', expiresAt: null, dayBucket: null }
              : { kind: 'timestamp', expiresAt: 1_800_000_000_000, dayBucket: null },
          },
          inventory.items[1]!,
        ],
      },
    })
    previewReply = () => ({
      ok: true,
      value: {
        ...inventoryPlan('g-exp', 2, 1000),
        rows: [{ ...inventoryPlan('g-exp', 2, 1000).rows[0]!, expiresAt: null }],
      },
    })
    const make = (currentRoom: string): DouyuData => ({
      ...dataFor(),
      tasks: { activeAccountId: 'a1', currentRoom, retainedRooms: [], tasks: [] } as unknown as DouyuData['tasks'],
    })
    const view = render(<Backpack data={make('100')} room="100" />)
    await screen.findByText('神秘道具')
    fireEvent.change(screen.getByRole('textbox', { name: '荧光棒 赠送数量' }), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '生成确认单' }))
    const planRegion = await screen.findByRole('region', { name: '赠送确认单' })
    expect(within(planRegion).queryByText('未知')).toBeNull()

    fireEvent.click(within(planRegion).getByRole('button', { name: '确认赠送' }))
    await screen.findByRole('region', { name: '赠送结果' })

    // Switch to room 200 and auto-read room 200's inventory (where prop 268 is marked 永久):
    // retained room-100 plan must NOT borrow room-200's 永久 expiry and must display 未知 instead.
    view.rerender(<Backpack data={make('200')} room="200" />)
    await waitFor(() => expect(within(screen.getByRole('region', { name: '背包库存' })).getByText('永久')).toBeInTheDocument())
    const retainedPlan = screen.getByRole('region', { name: '赠送确认单' })
    expect(within(retainedPlan).queryByText('永久')).toBeNull()
    expect(within(retainedPlan).getByText('未知')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: '赠送结果' })).toBeInTheDocument()
  })
})
