/**
 * DouyuEx Native Gift Panel Provider & Extension Adapter.
 *
 * Bridges DouyuEx backend backpack/catalog/balance/plan/quick-send RPCs into
 * Fy1Sync's platform-agnostic `PluginGiftProviderContribution` and
 * `PluginGiftExtensionContribution` contracts.
 */

import type {
  PluginCallResult,
  PluginFrontendContext,
  PluginGiftBalanceItem,
  PluginGiftExecutionResult,
  PluginGiftExtensionAction,
  PluginGiftExtensionBanner,
  PluginGiftExtensionContribution,
  PluginGiftInventoryItem,
  PluginGiftOperationState,
  PluginGiftPlanSummary,
  PluginGiftPreviewRequest,
  PluginGiftProviderContribution,
  PluginGiftSnapshot,
  PluginGiftStoreItem,
  PluginGiftTargetContext,
  PluginGiftValueClass,
  PluginPlayerContext,
} from '../../../../packages/plugin-sdk'
import type {
  DouyuGiftBalanceRead,
  DouyuGiftCatalog,
  DouyuGiftExecutionState,
  DouyuGiftPlan,
  DouyuGiftResult,
  DouyuInventoryItem,
  DouyuInventorySnapshot,
} from '../backend/inventoryTypes'
import { expiry, money, roomOk, sortCatalogItems } from './giftFormat'
import { planShapeOk } from './giftPlan'
import { hostUi } from './hostBridge'

const EXPIRE_SOON_WINDOW_MS = 24 * 60 * 60 * 1000
const EXPIRE_PAST_GRACE_MS = 60 * 60 * 1000

function rpcError(res: Extract<PluginCallResult<unknown>, { ok: false }>, fallback: string): Error & { code?: string; detail?: unknown } {
  const err = new Error(res.message || fallback) as Error & { code?: string; detail?: unknown }
  err.code = res.code
  err.detail = res.detail
  return err
}

function resolveValueClass(item: DouyuInventoryItem): PluginGiftValueClass {
  if (item.valueClass === 'verified-free' || item.valueClass === 'valuable' || item.valueClass === 'unknown') {
    return item.valueClass
  }
  // Fail-closed fallback if a fixture omits `valueClass`: honor Douyu's explicit isValuable flag when no paid currency exists.
  if (item.isValuable === true) return 'valuable'
  if (item.unitValue !== null && item.unitValue.amountMinor > 0) return 'valuable'
  if (item.isValuable === false && item.unitValue === null) return 'verified-free'
  return 'unknown'
}

function mapInventoryItem(item: DouyuInventoryItem, now: number): PluginGiftInventoryItem {
  const valueClass = resolveValueClass(item)
  const expiresAt = item.expiration.kind === 'timestamp' ? item.expiration.expiresAt : null
  const expireSoon = Boolean(
    item.expiration.dayBucket === 1
    || (typeof expiresAt === 'number' && expiresAt - now <= EXPIRE_SOON_WINDOW_MS && expiresAt >= now - EXPIRE_PAST_GRACE_MS),
  )
  let expireLabel: string | null = null
  if (expireSoon) {
    expireLabel = '今天到期'
  } else if (typeof item.expiration.dayBucket === 'number' && item.expiration.dayBucket > 1) {
    expireLabel = `${item.expiration.dayBucket}天`
  } else if (item.expiration.kind === 'timestamp' && typeof expiresAt === 'number') {
    expireLabel = expiry(item.expiration)
  } else if (item.expiration.kind === 'permanent') {
    expireLabel = '永久'
  }

  return {
    id: item.propId,
    name: item.name,
    iconUrl: item.iconUrl ?? null,
    stock: item.quantity,
    valueClass,
    canGift: item.canGift,
    unavailableReason: item.unavailableReason,
    expireLabel,
    expireSoon,
    expiresAt,
    intimacyLabel: typeof item.intimacyPerUnit === 'number' && item.intimacyPerUnit > 0
      ? `亲密度 +${item.intimacyPerUnit}`
      : null,
    unitValueLabel: item.unitValue ? money(item.unitValue) : null,
    batchSupported: item.batchSupported,
  }
}

function mapStoreItem(item: DouyuGiftCatalog['items'][number]): PluginGiftStoreItem {
  const currency = item.unitPrice?.currency ?? 'UNKNOWN'
  const currencyLabel = currency === 'YUCHI' ? '鱼翅' : currency === 'YUWAN' ? '鱼丸' : '未知'
  const unitPriceMinor = item.unitPrice?.amountMinor ?? 0
  const scale = item.unitPrice?.scale ?? 1
  return {
    id: item.giftId,
    name: item.name,
    iconUrl: item.iconUrl ?? null,
    currency,
    currencyLabel,
    unitPriceMinor,
    scale,
    // Every store purchase consumes platform balance (both YUCHI and YUWAN) -> mandatory 2-phase confirm.
    requiresConfirmation: true,
    paid: currency === 'YUCHI',
    available: item.available,
    unavailableReason: item.unavailableReason,
    allowedQuantities: item.allowedQuantities ?? null,
    countLimit: item.countLimit,
  }
}

function mapBalances(read: DouyuGiftBalanceRead): PluginGiftBalanceItem[] {
  const list: PluginGiftBalanceItem[] = []
  const yuchi = read.balances?.YUCHI
  if (typeof yuchi === 'number' && Number.isSafeInteger(yuchi) && yuchi >= 0) {
    list.push({ currency: 'YUCHI', label: '鱼翅', amountMinor: yuchi, scale: 100, accent: 'gold' })
  }
  const yuwan = read.balances?.YUWAN
  if (typeof yuwan === 'number' && Number.isSafeInteger(yuwan) && yuwan >= 0) {
    list.push({ currency: 'YUWAN', label: '鱼丸', amountMinor: yuwan, scale: 1, accent: 'muted' })
  }
  return list
}

function mapResult(raw: DouyuGiftResult): PluginGiftExecutionResult {
  return {
    operationId: raw.planId,
    status: raw.status,
    rows: raw.rows.map(row => ({
      itemId: row.propId ?? row.giftId ?? '',
      name: row.name,
      quantity: row.quantity,
      repetition: row.repetition,
      status: row.status,
      message: row.message,
    })),
    submittedQuantity: raw.submittedQuantity,
    confirmedQuantity: raw.confirmedQuantity,
    message: raw.message,
    reason: raw.reason,
  }
}

function mapExecutionState(raw: unknown): PluginGiftOperationState | null {
  if (!raw || typeof raw !== 'object') return null
  const state = raw as Partial<DouyuGiftExecutionState>
  if (typeof state.operationId !== 'string' || !state.operationId || typeof state.room !== 'string') return null
  if (state.status !== 'running' && state.status !== 'completed' && state.status !== 'waiting-user' && state.status !== 'cancelled' && state.status !== 'failed') {
    return null
  }
  return {
    operationId: state.operationId,
    status: state.status,
    accountId: typeof state.accountId === 'string' ? state.accountId : null,
    roomId: state.room,
    label: typeof state.label === 'string' ? state.label : null,
    result: state.result ? mapResult(state.result) : null,
    updatedAt: typeof state.updatedAt === 'number' ? state.updatedAt : Date.now(),
  }
}

function mapPlan(plan: DouyuGiftPlan, accountLabel: string | null): PluginGiftPlanSummary {
  const isPurchase = plan.kind === 'purchase'
  let balanceAfterLabel: string | null = null
  if (plan.balanceBefore && plan.budget && plan.balanceBefore.currency === plan.budget.currency) {
    balanceAfterLabel = money({
      ...plan.balanceBefore,
      amountMinor: Math.max(0, plan.balanceBefore.amountMinor - plan.budget.amountMinor),
    })
  }
  return {
    planId: plan.id,
    kind: isPurchase ? 'store' : 'inventory',
    targetRoomId: plan.room,
    accountId: plan.accountId,
    accountLabel,
    title: isPurchase ? '确认购买并赠送' : '确认赠送背包道具',
    subtitle: `目标房间 ${plan.room}`,
    requiresPaymentAccent: isPurchase
      || Boolean(plan.budget && plan.budget.amountMinor > 0)
      || plan.rows.some(r => Boolean(r.total && r.total.amountMinor > 0)),
    rows: plan.rows.map(row => ({
      itemId: row.propId ?? row.giftId ?? '',
      source: row.giftId ? 'store' : 'inventory',
      name: row.name,
      quantity: row.quantity,
      repeat: row.repeat,
      stock: row.stock,
      unitPriceLabel: row.unitPrice ? money(row.unitPrice) : null,
      totalLabel: row.total ? money(row.total) : null,
    })),
    totalQuantity: plan.totalQuantity,
    totalOperations: plan.totalOperations,
    totalCostLabel: plan.budget ? money(plan.budget) : null,
    balanceBeforeLabel: plan.balanceBefore ? money(plan.balanceBefore) : null,
    balanceAfterLabel,
    expiresAt: plan.expiresAt,
    excludedCount: plan.excludedItems.length,
    message: plan.message || null,
  }
}

function isInventorySnapshotOk(value: unknown, accountId: string, room: string): value is DouyuInventorySnapshot {
  const snapshot = value as DouyuInventorySnapshot | null
  return Boolean(
    snapshot
    && snapshot.accountId === accountId
    && snapshot.room === room
    && Array.isArray(snapshot.items)
    && snapshot.totals
    && Array.isArray(snapshot.totals.knownValue),
  )
}

export function createDouyuGiftProvider(ctx: PluginFrontendContext): PluginGiftProviderContribution {
  return {
    id: 'douyu-native-gift',
    platform: 'douyu',
    label: '斗鱼',
    order: 10,

    resolveContext(player: PluginPlayerContext): PluginGiftTargetContext | null {
      const room = player.douyuRoom
      if (!room || !roomOk(room)) return null

      const { douyuLive, accountName } = hostUi()
      const { accounts, tasks } = douyuLive.getSnapshot()
      const active = accounts?.accounts.find(item => item.id === accounts.activeAccountId) ?? null
      const accountId = active?.id ?? null
      const loggedIn = Boolean(active?.login.loggedIn)
      const accountsBusy = Boolean(accounts?.accounts.some(item => item.busy))
      const ready = loggedIn && !accountsBusy
      const taskRoom = tasks?.currentRoom && roomOk(tasks.currentRoom) ? tasks.currentRoom : null
      const roomConflict = Boolean(taskRoom && taskRoom !== room)
      const tasksAccountMatch = Boolean(tasks && accountId && tasks.activeAccountId === accountId)
      const canGift = Boolean(ready && tasksAccountMatch && taskRoom && !roomConflict && taskRoom === room)

      let blockReason: string | null = null
      if (!loggedIn) {
        blockReason = '请先登录斗鱼账号'
      } else if (accountsBusy) {
        blockReason = '账号正在处理中，请稍候再试'
      } else if (roomConflict) {
        blockReason = `当前任务绑定房间（${taskRoom}）与弹幕房间（${room}）不一致，暂不可赠送`
      } else if (!tasksAccountMatch || !taskRoom) {
        blockReason = '正在同步当前直播间赠礼状态，请稍候或点击刷新'
      }

      const accountLabel = active ? (accountName(active) || active.label) : null
      const verifiedUid = loggedIn && typeof active?.uid === 'string' && /^[1-9][0-9]{0,19}$/.test(active.uid)
        ? active.uid
        : null
      const sessionIdentity = verifiedUid
        ? `uid:${verifiedUid}:exp:${active?.login.expiresAt ?? ''}`
        : null
      const contextKey = [
        accountId ?? 'anon',
        verifiedUid ?? '',
        active?.login.nickname ?? '',
        String(active?.login.expiresAt ?? ''),
        room,
        taskRoom ?? '',
        canGift ? '1' : '0',
      ].join(':')

      return {
        platform: 'douyu',
        platformLabel: '斗鱼',
        roomId: room,
        roomLabel: `斗鱼房间 ${room}`,
        accountId,
        accountLabel,
        sessionIdentity,
        loggedIn,
        ready,
        canGift,
        blockReason,
        contextKey,
        loginTarget: { section: 'accounts', target: { account: 'douyu' } },
      }
    },

    subscribe(listener: () => void): () => void {
      return hostUi().douyuLive.subscribe(listener)
    },

    async loadBackpack(target, options) {
      const accountId = target.accountId
      if (!accountId || !target.loggedIn) {
        return { checkedAt: Date.now(), section: { status: 'idle', items: [] }, message: null }
      }
      if (options?.refresh) {
        void hostUi().douyuLive.refresh()
      }
      const { displayError } = hostUi()
      try {
        const res = await ctx.invoke<DouyuInventorySnapshot>(
          'getInventory',
          options?.refresh ? { accountId, room: target.roomId, refresh: true } : { accountId, room: target.roomId },
        )
        const now = Date.now()
        if (res.ok && isInventorySnapshotOk(res.value, accountId, target.roomId)) {
          return {
            checkedAt: res.value.checkedAt,
            section: {
              status: 'ready',
              items: res.value.items.map(item => mapInventoryItem(item, now)),
            },
            message: res.value.message || null,
          }
        }
        const err = displayError(res, '背包读取失败，请重试')
        return { checkedAt: now, section: { status: 'error', items: [], error: err.message, errorDetail: err.detail }, message: null }
      } catch (reason) {
        const err = displayError(reason, '背包读取失败，请重试')
        return { checkedAt: Date.now(), section: { status: 'error', items: [], error: err.message, errorDetail: err.detail }, message: null }
      }
    },

    async loadBalance(target, options) {
      const accountId = target.accountId
      if (!accountId || !target.loggedIn) {
        return { checkedAt: Date.now(), section: { status: 'idle', items: [] } }
      }
      const { displayError } = hostUi()
      try {
        const res = await ctx.invoke<DouyuGiftBalanceRead>(
          'getGiftBalance',
          options?.refresh ? { accountId, room: target.roomId, refresh: true } : { accountId, room: target.roomId },
        )
        if (res.ok && res.value && typeof res.value === 'object' && 'balances' in res.value) {
          const items = mapBalances(res.value)
          if (items.length > 0) {
            return { checkedAt: res.value.checkedAt, section: { status: 'ready', items } }
          }
          return { checkedAt: res.value.checkedAt ?? Date.now(), section: { status: 'error', items: [], error: '余额读取失败' } }
        }
        const err = displayError(res, '余额读取失败')
        return { checkedAt: Date.now(), section: { status: 'error', items: [], error: err.message, errorDetail: err.detail } }
      } catch (reason) {
        const err = displayError(reason, '余额读取失败')
        return { checkedAt: Date.now(), section: { status: 'error', items: [], error: err.message, errorDetail: err.detail } }
      }
    },

    async loadStore(target, options) {
      if (!target.loggedIn) {
        return { checkedAt: Date.now(), section: { status: 'idle', items: [] } }
      }
      const { displayError } = hostUi()
      try {
        const res = await ctx.invoke<DouyuGiftCatalog>(
          'getGiftCatalog',
          options?.refresh ? { room: target.roomId, refresh: true } : { room: target.roomId },
        )
        if (res.ok && res.value && res.value.room === target.roomId && Array.isArray(res.value.items)) {
          const sorted = sortCatalogItems(res.value.items)
          return {
            checkedAt: res.value.checkedAt,
            section: {
              status: 'ready',
              items: [...sorted.available, ...sorted.unavailable].map(mapStoreItem),
            },
          }
        }
        const err = displayError(res, '礼物商店读取失败，请重试')
        return { checkedAt: Date.now(), section: { status: 'error', items: [], error: err.message, errorDetail: err.detail } }
      } catch (reason) {
        const err = displayError(reason, '礼物商店读取失败，请重试')
        return { checkedAt: Date.now(), section: { status: 'error', items: [], error: err.message, errorDetail: err.detail } }
      }
    },

    async loadSnapshot(target, options): Promise<PluginGiftSnapshot> {
      const accountId = target.accountId
      if (!accountId || !target.loggedIn) {
        return {
          checkedAt: Date.now(),
          balances: { status: 'idle', items: [] },
          backpack: { status: 'idle', items: [] },
          store: { status: 'idle', items: [] },
        }
      }

      const includeBackpack = options?.includeBackpack !== false
      const includeBalance = options?.includeBalance !== false
      const includeStore = Boolean(options?.includeStore)
      const refresh = Boolean(options?.refresh)

      const [bp, bal, st] = await Promise.all([
        includeBackpack ? this.loadBackpack!(target, { refresh }) : Promise.resolve(null),
        includeBalance ? this.loadBalance!(target, { refresh }) : Promise.resolve(null),
        includeStore ? this.loadStore!(target, { refresh }) : Promise.resolve(null),
      ])

      const timestamps = [bp?.checkedAt, bal?.checkedAt, st?.checkedAt].filter(
        (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > 0,
      )
      const checkedAt = timestamps.length > 0 ? Math.max(...timestamps) : Date.now()

      return {
        checkedAt,
        balances: bal ? bal.section : { status: 'idle', items: [] },
        backpack: bp ? bp.section : { status: 'idle', items: [] },
        store: st ? st.section : { status: 'idle', items: [] },
        message: bp?.message ?? null,
      }
    },

    async quickSendFree({ target, itemId, quantity }): Promise<PluginGiftExecutionResult> {
      if (!target.accountId) throw new Error('请先登录斗鱼账号')
      const res = await ctx.invoke<DouyuGiftResult>('quickSendFreeInventory', {
        accountId: target.accountId,
        input: { room: target.roomId, propId: itemId, quantity },
      })
      if (!res.ok) throw rpcError(res, '免费道具赠送失败')
      return mapResult(res.value)
    },

    async previewGift(request: PluginGiftPreviewRequest): Promise<PluginGiftPlanSummary> {
      const accountId = request.target.accountId
      if (!accountId) throw new Error('请先登录斗鱼账号')

      if (request.kind === 'inventory') {
        const res = await ctx.invoke<DouyuGiftPlan>('previewInventoryGift', {
          accountId,
          input: {
            room: request.target.roomId,
            selection: request.selection === 'all'
              ? 'all'
              : request.selection.map(s => ({ propId: s.itemId, quantity: s.quantity })),
            intervalMs: request.intervalMs ?? 1_000,
          },
        })
        if (!res.ok) throw rpcError(res, '确认单生成失败')
        if (!planShapeOk(res.value, accountId, request.target.roomId, 'inventory')) {
          if (typeof (res.value as { id?: unknown } | null)?.id === 'string') {
            void ctx.invoke('cancelGiftPlan', { planId: (res.value as { id: string }).id }).catch(() => {})
          }
          throw new Error('确认单数据异常，请重试')
        }
        return mapPlan(res.value, request.target.accountLabel ?? null)
      }

      const res = await ctx.invoke<DouyuGiftPlan>('previewPurchaseGift', {
        accountId,
        input: {
          room: request.target.roomId,
          giftId: request.itemId,
          quantity: request.quantity,
          repeat: request.repeat ?? 1,
          intervalMs: request.intervalMs ?? 1_000,
        },
      })
      if (!res.ok) throw rpcError(res, '购买确认单生成失败')
      if (!planShapeOk(res.value, accountId, request.target.roomId, 'purchase')) {
        if (typeof (res.value as { id?: unknown } | null)?.id === 'string') {
          void ctx.invoke('cancelGiftPlan', { planId: (res.value as { id: string }).id }).catch(() => {})
        }
        throw new Error('购买确认单数据异常，请重试')
      }
      return mapPlan(res.value, request.target.accountLabel ?? null)
    },

    async executePlan(planId: string): Promise<PluginGiftExecutionResult> {
      const res = await ctx.invoke<DouyuGiftResult>('executeGiftPlan', { planId })
      if (!res.ok) throw rpcError(res, '赠送未能完成')
      return mapResult(res.value)
    },

    async cancelPlan(planId: string): Promise<{ readonly cancelled: boolean }> {
      const res = await ctx.invoke<{ cancelled: boolean }>('cancelGiftPlan', { planId })
      if (!res.ok) throw rpcError(res, '取消请求未确认')
      return { cancelled: Boolean(res.value?.cancelled) }
    },

    async getOperationState(): Promise<PluginGiftOperationState | null> {
      const res = await ctx.invoke<DouyuGiftExecutionState | null>('getGiftExecutionState', undefined)
      if (!res.ok) return null
      return mapExecutionState(res.value)
    },

    subscribeOperation(listener: (state: PluginGiftOperationState | null) => void): () => void {
      return ctx.subscribe('gift-execution', (raw) => {
        listener(mapExecutionState(raw))
      })
    },
  }
}

export function createDouyuGiftExtension(ctx: PluginFrontendContext): PluginGiftExtensionContribution {
  const collectExpiringFree = (snapshot: PluginGiftSnapshot | null) => {
    if (!snapshot || snapshot.backpack.status !== 'ready') return []
    return snapshot.backpack.items.filter(
      item => item.canGift && item.stock > 0 && item.valueClass === 'verified-free' && item.expireSoon,
    )
  }

  return {
    id: 'douyu-ex-gift-ext',
    platform: 'douyu',
    label: 'DouyuEx 扩展',
    description: '一键清空今日到期免费道具、查看完整背包估值与定时送礼计划',
    order: 10,

    getBanner({ target, snapshot, busy }): PluginGiftExtensionBanner | null {
      if (!target.canGift || busy) return null
      const expiring = collectExpiringFree(snapshot)
      if (expiring.length === 0) return null
      const total = expiring.reduce((sum, item) => sum + item.stock, 0)
      return {
        text: `有 ${total} 个免费道具今天到期`,
        buttonLabel: '一键清到期',
        request: {
          kind: 'inventory',
          target,
          selection: expiring.map(item => ({ itemId: item.id, quantity: item.stock })),
          intervalMs: 1_000,
        },
      }
    },

    getActions({ target, snapshot, busy }): readonly PluginGiftExtensionAction[] {
      const expiring = collectExpiringFree(snapshot)
      const total = expiring.reduce((sum, item) => sum + item.stock, 0)
      return [
        {
          id: 'clear-expiring-free',
          kind: 'preview-request',
          title: '一键清空到期免费道具',
          description: expiring.length > 0
            ? `已筛选 ${expiring.length} 种（共 ${total} 个）今天到期的免费道具，汇总确认后逐项送出。`
            : '当前背包没有今天到期的免费道具。',
          buttonLabel: expiring.length > 0 ? `预览到期免费清单 (${total})` : '暂无今日到期免费道具',
          disabled: busy || !target.canGift || expiring.length === 0,
          request: {
            kind: 'inventory',
            target,
            selection: expiring.map(item => ({ itemId: item.id, quantity: item.stock })),
            intervalMs: 1_000,
          },
        },
        {
          id: 'open-backpack-workbench',
          kind: 'open-settings',
          title: '完整背包估值与高级送礼',
          description: '跳转到「设置 > 插件 > DouyuEx」查看全部道具明细、亲密度估算与批量续牌工具。',
          buttonLabel: '前往插件高级面板',
          section: 'plugins',
          target: { pluginId: ctx.pluginId, pluginSubTab: 'backpack' },
        },
      ]
    },
  }
}
