/**
 * Lightweight floating gift panel anchored above the player dock for the active Douyu room.
 *
 * Reuses the exact two-phase plan/confirm/execute safety protocol as 设置 > 账号 > 斗鱼 > 背包:
 * reading never sends, every change retires any unexecuted plan, and real gifting only runs
 * after explicit confirmation on the server-returned plan.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { remember, useRemembered } from '../../app/remembered'
import { useSession } from '../../app/SessionContext'
import { displayError } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import type { DouyuGiftCatalog, DouyuGiftPlan, DouyuGiftResult, DouyuInventorySnapshot } from '../../../server/douyu/inventoryTypes'
import { useDouyuWrites } from '../douyuWrites'
import { Icon, Segmented, useSlidingIndicator } from '../kit'
import { applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, EASE_OUT, scheduleSlotGhost } from '../motion'
import type { SettingsSection, SettingsTarget } from '../SettingsSheet'
import { allowedPurchaseQuantities, expiry, money, parsePurchaseQuantity, roomOk, sortCatalogItems, wholeIn } from './giftFormat'
import { planShapeOk, useGiftPlan } from './giftPlan'
import { GiftPlanView } from './GiftPlanView'
import { accountName, useDouyu } from './useDouyu'
import './backpack.css'

type GiftTab = 'inventory' | 'purchase'
type BackpackSource = 'pick' | 'all'

const PANEL_TABS: ReadonlyArray<{ id: GiftTab; label: string }> = [
  { id: 'inventory', label: '背包道具' },
  { id: 'purchase', label: '购买礼物' },
]

const QUICK_INTERVAL_MS = 1_000
const MAX_OPERATIONS = 10_000
const MAX_REPEAT = 10_000
const MAX_SPAN_MS = 86_400_000
const EMPTY_PICKS: Record<string, string> = {}

const snapshotOk = (value: unknown, accountId: string, room: string): value is DouyuInventorySnapshot => {
  const snapshot = value as DouyuInventorySnapshot | null
  return !!snapshot && snapshot.accountId === accountId && snapshot.room === room && Array.isArray(snapshot.items)
    && !!snapshot.totals && Array.isArray(snapshot.totals.knownValue)
}

export function GiftPanel({
  room,
  onClose,
  onOpenSettings,
  onBusyChange,
  onReceiptChange,
}: {
  room: string
  onClose: () => void
  onOpenSettings: (section?: SettingsSection, account?: SettingsTarget['account']) => void
  onBusyChange?: (busy: boolean) => void
  onReceiptChange?: (hasReceipt: boolean) => void
}): React.ReactNode {
  const session = useSession()
  const writes = useDouyuWrites()
  const data = useDouyu(() => session.snapshot.settings.douyuWrites)
  const active = data.active
  const accountId = active?.id ?? null
  const loggedIn = !!active?.login.loggedIn
  const ready = loggedIn && !data.accountsBusy
  const danmakuRoom = roomOk(room) ? room : null
  const taskRoom = data.tasks?.currentRoom && roomOk(data.tasks.currentRoom) ? data.tasks.currentRoom : null
  const targetRoom = danmakuRoom
  const roomConflict = Boolean(taskRoom && danmakuRoom && taskRoom !== danmakuRoom)
  const tasksAccountMatch = Boolean(data.tasks && accountId && data.tasks.activeAccountId === accountId)
  const authorizedGiftRoom = ready && tasksAccountMatch && taskRoom && !roomConflict ? taskRoom : null
  const canGiftTarget = Boolean(writes && authorizedGiftRoom && targetRoom && targetRoom === authorizedGiftRoom)

  const gift = useGiftPlan(accountId)
  const giving = gift.busy === 'give'
  const locked = !ready || giving
  const { discard, discardPending, reset } = gift

  const [tab, setTab] = useState<GiftTab>('inventory')
  const [source, setSource] = useState<BackpackSource>('pick')
  const [picksByRoom, setPicksByRoom] = useState<Record<string, Record<string, string>>>({})
  const [inventory, setInventory] = useRemembered<DouyuInventorySnapshot | null>(accountId ? `douyu:inventory:${accountId}` : null, null)
  const [readingInventory, setReadingInventory] = useState(false)
  const [inventoryError, setInventoryError, inventoryErrorDetail] = useErrorState('')

  const [catalog, setCatalog] = useState<DouyuGiftCatalog | null>(null)
  const [readingCatalog, setReadingCatalog] = useState(false)
  const [catalogError, setCatalogError, catalogErrorDetail] = useErrorState('')
  const [giftId, setGiftId] = useState('')
  const [quantity, setQuantity] = useState('')
  const [repeat, setRepeat] = useState('1')

  const panelRef = useRef<HTMLElement | null>(null)
  const tabsRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const confirmRef = useRef<HTMLDivElement | null>(null)
  const bodyAnimRef = useRef<Animation | null>(null)
  const prevTabRef = useRef<GiftTab>(tab)
  const mounted = useRef(false)
  const inventoryGen = useRef(0)
  const catalogGen = useRef(0)
  const owner = useRef(accountId)
  const scopeRef = useRef<{ accountId: string | null; targetRoom: string | null }>({ accountId, targetRoom })
  const autoInventoryKey = useRef<string | null>(null)
  const autoCatalogKey = useRef<string | null>(null)
  const giftIdRef = useRef(giftId)
  giftIdRef.current = giftId
  const quantityRef = useRef(quantity)
  quantityRef.current = quantity
  const prevResultRef = useRef<DouyuGiftResult | null>(null)

  const activeTab: GiftTab = writes ? tab : 'inventory'
  const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabsRef, writes && ready ? activeTab : null, [writes, ready])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      inventoryGen.current++
      catalogGen.current++
    }
  }, [])

  const givingRef = useRef(giving)
  givingRef.current = giving
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useLayoutEffect(() => {
    onBusyChange?.(giving)
    return () => { onBusyChange?.(false) }
  }, [giving, onBusyChange])

  useLayoutEffect(() => {
    onReceiptChange?.(gift.result !== null || (gift.used && Boolean(gift.error)))
    return () => { onReceiptChange?.(false) }
  }, [gift.result, gift.used, gift.error, onReceiptChange])

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true })
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]')) return
      event.preventDefault()
      event.stopPropagation()
      if (!givingRef.current) onCloseRef.current()
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (givingRef.current) return
      const node = panelRef.current
      const target = event.target
      if (!node || !(target instanceof Element)) return
      if (node.contains(target)) return
      if (document.querySelector('dialog[open]')) return
      if (target.closest('.dock-gift-btn, [data-notice-center], .studio-tooltip')) return
      onCloseRef.current()
    }
    window.addEventListener('keydown', onWindowKeyDown)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [])

  // Exit ghost inside `.theater` matching DanmakuPanel.
  useLayoutEffect(() => {
    const node = panelRef.current
    const host = node?.closest<HTMLElement>('.theater') ?? null
    cancelSlotGhost(host, 'gift-panel')
    return () => {
      if (!node || !host || !host.isConnected || !canAnimateElement(node)) return
      const { clone, scrollPairs } = cloneVisualSubtree(node)
      clone.classList.add('is-exiting-ghost')
      scheduleSlotGhost(host, 'gift-panel', () => {
        host.appendChild(clone)
        applyScrollOffsets(scrollPairs)
        const anim = clone.animate(
          [
            { opacity: 1, transform: 'translateY(0) scale(1)' },
            { opacity: 0, transform: 'translateY(6px) scale(0.98)' },
          ],
          { duration: 130, easing: EASE_EXIT, fill: 'forwards' },
        )
        return { root: clone, animations: [anim], timeoutMs: 130 }
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (prevTabRef.current === activeTab) return
    prevTabRef.current = activeTab
    const node = bodyRef.current
    if (!node || !canAnimateElement(node)) return
    bodyAnimRef.current?.cancel()
    bodyAnimRef.current = node.animate(
      [
        { opacity: 0.45, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 150, easing: EASE_OUT },
    )
    const anim = bodyAnimRef.current
    const clear = (): void => { if (bodyAnimRef.current === anim) bodyAnimRef.current = null }
    anim.onfinish = clear
    anim.oncancel = clear
  }, [activeTab])

  useEffect(() => () => { bodyAnimRef.current?.cancel() }, [])

  // Reset per-account drafts when switching accounts.
  useLayoutEffect(() => {
    if (owner.current === accountId) return
    owner.current = accountId
    inventoryGen.current++
    catalogGen.current++
    autoInventoryKey.current = null
    autoCatalogKey.current = null
    setPicksByRoom({})
    setGiftId('')
    setQuantity('')
    setRepeat('1')
    setReadingInventory(false)
    setInventoryError('')
    setCatalog(null)
    setReadingCatalog(false)
    setCatalogError('')
  }, [accountId, setInventoryError, setCatalogError])

  // Invalidate in-flight reads when account or room scope changes.
  useLayoutEffect(() => {
    if (scopeRef.current.accountId === accountId && scopeRef.current.targetRoom === targetRoom) return
    scopeRef.current = { accountId, targetRoom }
    inventoryGen.current++
    catalogGen.current++
    autoInventoryKey.current = null
    autoCatalogKey.current = null
    setGiftId('')
    setQuantity('')
    setRepeat('1')
    setReadingInventory(false)
    setInventoryError('')
    setCatalog(null)
    setReadingCatalog(false)
    setCatalogError('')
  }, [accountId, targetRoom, setInventoryError, setCatalogError])

  // Turning off Douyu writes mid-execution must stop remaining submissions immediately.
  const prevWritesRef = useRef(writes)
  useEffect(() => {
    const wasOn = prevWritesRef.current
    prevWritesRef.current = writes
    if (wasOn && !writes) {
      if (gift.busy === 'give') void gift.stop()
      else discardPending()
    }
  }, [writes, gift.busy, gift.stop, discardPending])

  // Retire any unexecuted plan immediately when gifting authorization or write gate changes.
  const authScope = writes && authorizedGiftRoom ? `${accountId ?? ''}:${authorizedGiftRoom}` : null
  const prevAuthScope = useRef<string | null>(authScope)
  useLayoutEffect(() => {
    if (prevAuthScope.current === authScope) return
    prevAuthScope.current = authScope
    discardPending()
  }, [authScope, discardPending])

  useEffect(() => { if (!loggedIn) reset() }, [loggedIn, reset])

  const loadInventory = useCallback(async (refresh = false, options?: { keepResult?: boolean }): Promise<void> => {
    if (!accountId || !ready || !targetRoom || gift.busy === 'give') return
    if (options?.keepResult) discardPending()
    else discard()
    const mine = ++inventoryGen.current
    const askedAccount = accountId
    const askedRoom = targetRoom
    setReadingInventory(true)
    setInventoryError('')
    try {
      const response = await apiClient.feature('getDouyuInventory', refresh
        ? { accountId: askedAccount, room: askedRoom, refresh: true }
        : { accountId: askedAccount, room: askedRoom })
      if (!mounted.current || mine !== inventoryGen.current) return
      if (!response.ok) { setInventoryError(response); return }
      if (!snapshotOk(response.value, askedAccount, askedRoom)) throw new Error('bad snapshot', { cause: response })
      setInventory(response.value)
    } catch (caught) {
      if (mounted.current && mine === inventoryGen.current) setInventoryError(displayError(caught, '背包读取失败，请重试'))
    } finally {
      if (mounted.current && mine === inventoryGen.current) setReadingInventory(false)
    }
  }, [accountId, ready, targetRoom, gift.busy, discard, discardPending, setInventory, setInventoryError])

  const loadCatalog = useCallback(async (options?: { keepResult?: boolean }): Promise<void> => {
    if (!ready || !targetRoom || gift.busy === 'give') return
    if (options?.keepResult) discardPending()
    else discard()
    const mine = ++catalogGen.current
    const askedRoom = targetRoom
    setReadingCatalog(true)
    setCatalogError('')
    try {
      const response = await apiClient.feature('getDouyuGiftCatalog', { room: askedRoom })
      if (!mounted.current || mine !== catalogGen.current) return
      if (!response.ok) { setCatalogError(response); return }
      const value = response.value
      if (!value || value.room !== askedRoom || !Array.isArray(value.items)) throw new Error('bad catalog', { cause: response })
      setCatalog(value)
      const currentGiftId = giftIdRef.current
      if (currentGiftId) {
        const refreshed = value.items.find((item) => item.giftId === currentGiftId && item.available)
        if (!refreshed) {
          discardPending()
          setGiftId('')
        } else {
          const tiers = allowedPurchaseQuantities(refreshed)
          if (tiers) {
            const currentQty = wholeIn(quantityRef.current, 1, Number.MAX_SAFE_INTEGER)
            if ((tiers.length === 1 && tiers[0] === 1) || (quantityRef.current !== '' && (currentQty === null || !tiers.includes(currentQty)))) {
              setQuantity(String(tiers[0]))
            }
          }
        }
      }
    } catch (caught) {
      if (mounted.current && mine === catalogGen.current) setCatalogError(displayError(caught, '礼物目录读取失败，请重试'))
    } finally {
      if (mounted.current && mine === catalogGen.current) setReadingCatalog(false)
    }
  }, [ready, targetRoom, gift.busy, discard, discardPending, setCatalogError])

  // Auto-read backpack once per (account, session, room).
  const inventoryReadKey = accountId && ready && targetRoom
    ? `${accountId}:${active?.login.nickname ?? ''}:${active?.login.expiresAt ?? ''}:${targetRoom}`
    : null
  useEffect(() => {
    if (!inventoryReadKey) { autoInventoryKey.current = null; return }
    if (giving) return
    if (autoInventoryKey.current === inventoryReadKey) return
    autoInventoryKey.current = inventoryReadKey
    void loadInventory(false, { keepResult: true })
  }, [inventoryReadKey, giving, loadInventory])

  // Auto-read gift catalog when switching to 购买礼物 tab.
  const catalogReadKey = writes && activeTab === 'purchase' && ready && targetRoom
    ? `${accountId ?? ''}:${targetRoom}`
    : null
  useEffect(() => {
    if (!catalogReadKey) return
    if (giving) return
    if (autoCatalogKey.current === catalogReadKey) return
    autoCatalogKey.current = catalogReadKey
    void loadCatalog({ keepResult: true })
  }, [catalogReadKey, giving, loadCatalog])

  // Refresh inventory stock after an inventory gift executes, strictly scoped to the executed plan's room.
  useEffect(() => {
    const current = gift.result
    if (!current || current === prevResultRef.current) return
    prevResultRef.current = current
    const planRoom = gift.plan?.room ?? null
    if (gift.plan?.kind === 'inventory' && current.submittedQuantity > 0 && planRoom) {
      if (current.status === 'completed') {
        setPicksByRoom((all) => {
          if (!all[planRoom]) return all
          const next = { ...all }
          delete next[planRoom]
          return next
        })
      }
      if (planRoom === targetRoom) {
        void loadInventory(true, { keepResult: true })
      }
    }
  }, [gift.result, gift.plan?.kind, gift.plan?.room, targetRoom, loadInventory])

  // Scroll the confirmation card or result into view so the user sees it immediately.
  useEffect(() => {
    if (!gift.plan && !gift.result) return
    const node = confirmRef.current
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [gift.plan, gift.result])

  const matchingInventory = inventory && accountId && targetRoom
    && inventory.accountId === accountId && inventory.room === targetRoom
    ? inventory : null
  const giftable = matchingInventory?.items.filter((item) => item.canGift && item.quantity > 0) ?? []
  const ungiftableCount = (matchingInventory?.items.length ?? 0) - giftable.length

  // Prune stale quantity picks if a fresh inventory read drops items.
  useEffect(() => {
    if (!matchingInventory) return
    const ids = new Set(matchingInventory.items.filter((item) => item.canGift && item.quantity > 0).map((item) => item.propId))
    setPicksByRoom((all) => {
      const current = all[matchingInventory.room]
      if (!current) return all
      const kept = Object.fromEntries(Object.entries(current).filter(([propId]) => ids.has(propId)))
      if (Object.keys(kept).length === Object.keys(current).length) return all
      const next = { ...all }
      if (Object.keys(kept).length === 0) delete next[matchingInventory.room]
      else next[matchingInventory.room] = kept
      return next
    })
  }, [matchingInventory])

  const picks = targetRoom ? (picksByRoom[targetRoom] ?? EMPTY_PICKS) : EMPTY_PICKS
  const chosenInventory = giftable.filter((item) => (picks[item.propId] ?? '') !== '')
  const badInventoryPick = chosenInventory.some((item) => wholeIn(picks[item.propId]!, 1, item.quantity) === null)
  const inventorySelection = chosenInventory.map((item) => ({ propId: item.propId, quantity: wholeIn(picks[item.propId]!, 1, item.quantity) ?? 0 }))
  const inventoryOperations = chosenInventory.reduce(
    (sum, item) => sum + (item.batchSupported ? 1 : wholeIn(picks[item.propId]!, 1, item.quantity) ?? 0),
    0,
  )
  const inventoryTooLong = source === 'pick' && (inventoryOperations > MAX_OPERATIONS || inventoryOperations * QUICK_INTERVAL_MS > MAX_SPAN_MS)
  const inventoryFormOk = canGiftTarget && !!targetRoom && (source === 'all' || (chosenInventory.length > 0 && !badInventoryPick && !inventoryTooLong))

  const matchingCatalog = catalog && targetRoom && catalog.room === targetRoom ? catalog : null
  const sortedCatalog = matchingCatalog ? sortCatalogItems(matchingCatalog.items) : null
  const chosenGift = matchingCatalog?.items.find((item) => item.giftId === giftId) ?? null
  const purchaseLimit = chosenGift && chosenGift.countLimit !== null && chosenGift.countLimit > 0 ? chosenGift.countLimit : null
  const allowedTiers = allowedPurchaseQuantities(chosenGift)
  const singleUnitOnly = allowedTiers !== null && allowedTiers.length === 1 && allowedTiers[0] === 1
  const perSend = parsePurchaseQuantity(quantity, chosenGift)
  const times = wholeIn(repeat, 1, MAX_REPEAT)
  const purchaseTooLong = times !== null && QUICK_INTERVAL_MS * (times - 1) > MAX_SPAN_MS
  const purchaseTooMany = perSend !== null && times !== null && !Number.isSafeInteger(perSend * times)
  const purchaseFormOk = canGiftTarget && !!targetRoom && !!chosenGift?.available && perSend !== null && times !== null && !purchaseTooLong && !purchaseTooMany

  const edit = (apply: () => void): void => {
    if (locked) return
    discard()
    apply()
  }

  const setPickValue = (propId: string, value: string): void => {
    if (!targetRoom) return
    edit(() => setPicksByRoom((all) => {
      const copy = { ...(all[targetRoom] ?? EMPTY_PICKS) }
      if (value === '' || value === '0') delete copy[propId]
      else copy[propId] = value
      const updated = { ...all }
      if (Object.keys(copy).length === 0) delete updated[targetRoom]
      else updated[targetRoom] = copy
      return updated
    }))
  }

  const previewInventory = (): void => {
    if (!accountId || !targetRoom || !inventoryFormOk || locked || gift.busy) return
    const asked = source === 'all' ? 'all' as const : inventorySelection
    const accepts = (value: unknown): value is DouyuGiftPlan => {
      if (!planShapeOk(value, accountId, targetRoom, 'inventory') || value.intervalMs !== QUICK_INTERVAL_MS) return false
      if (value.rows.some((row) => typeof row.propId !== 'string')) return false
      if (asked === 'all') return true
      return value.rows.length === asked.length && asked.every((pick) => {
        const row = value.rows.find((entry) => entry.propId === pick.propId)
        return !!row && row.quantity * row.repeat === pick.quantity
      })
    }
    void gift.preview(
      () => apiClient.feature('previewDouyuInventoryGift', { accountId, input: { room: targetRoom, selection: asked, intervalMs: QUICK_INTERVAL_MS } }),
      accepts,
    )
  }

  const previewPurchase = (): void => {
    if (!accountId || !targetRoom || !purchaseFormOk || !chosenGift || perSend === null || times === null || locked || gift.busy) return
    const input = { room: targetRoom, giftId: chosenGift.giftId, quantity: perSend, repeat: times, intervalMs: QUICK_INTERVAL_MS }
    const accepts = (value: unknown): value is DouyuGiftPlan => {
      if (!planShapeOk(value, accountId, targetRoom, 'purchase')) return false
      const row = value.rows[0]!
      return value.rows.length === 1 && row.giftId === input.giftId && row.quantity === input.quantity && row.repeat === input.repeat
        && value.repeat === input.repeat && value.intervalMs === input.intervalMs && value.totalOperations === input.repeat
    }
    void gift.preview(() => apiClient.feature('previewDouyuPurchaseGift', { accountId, input }), accepts)
  }

  const jumpToDouyuTab = (targetTab: 'accounts' | 'backpack' | 'experimental'): void => {
    if (giving) return
    remember('douyu:tab', targetTab)
    onClose()
    onOpenSettings('accounts', 'douyu')
  }

  const displayAccount = active ? (accountName(active) || active.label) : ''
  const refreshing = activeTab === 'inventory' ? readingInventory : readingCatalog

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      className="float-panel gift-float-panel"
      aria-label="斗鱼礼物"
      data-popover-open="true"
    >
      <header className="float-head">
        <div className="gift-float-title">
          <h2>礼物</h2>
          <span className="muted num">{targetRoom ? `房间 ${targetRoom}` : '已断开房间'}</span>
        </div>
        <div className="gift-float-head-actions">
          {ready && targetRoom && (
            <button
              type="button"
              className="icon-btn"
              disabled={refreshing || giving}
              aria-label={activeTab === 'inventory' ? '刷新背包库存' : '刷新礼物目录'}
              title={activeTab === 'inventory' ? '刷新背包库存' : '刷新礼物目录'}
              onClick={() => {
                if (activeTab === 'inventory') void loadInventory(true)
                else void loadCatalog()
              }}
            >
              <Icon name="refresh" />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            disabled={giving}
            aria-label="关闭礼物面板"
            title={giving ? '正在赠送，请等待结果返回或先点击「停止剩余」' : '关闭礼物面板'}
            onClick={() => { if (!giving) onClose() }}
          >
            <Icon name="close" />
          </button>
        </div>
      </header>

      {writes && ready && (
        <nav ref={tabsRef} className="float-tabs is-two-tabs" role="tablist" aria-label="送礼方式" data-sliding={tabBox ? 'true' : undefined}>
          {PANEL_TABS.map((item) => {
            const isActive = activeTab === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                disabled={giving}
                className={isActive ? 'is-on' : undefined}
                data-slide-active={isActive ? 'true' : undefined}
                onClick={() => {
                  if (giving || activeTab === item.id) return
                  discard()
                  setTab(item.id)
                }}
              >
                {item.label}
              </button>
            )
          })}
          {tabBox && (
            <span
              className="float-tab-indicator"
              aria-hidden="true"
              data-animate={tabAnimate ? 'true' : undefined}
              style={{
                width: `${Math.max(0, tabBox.width - 28)}px`,
                transform: `translate3d(${tabBox.left + 14}px, 0, 0)`,
              }}
            />
          )}
        </nav>
      )}

      <div ref={bodyRef} className="float-body gift-float-body" role="tabpanel" aria-label={activeTab === 'inventory' ? '背包道具' : '购买礼物'}>
        {!active || !loggedIn ? (
          <div className="gift-float-empty">
            <p className="muted">{!active ? '尚未设置斗鱼当前账号。' : '当前斗鱼账号未登录，登录后可查看背包并赠送礼物。'}</p>
            <button type="button" className="btn-solid small" onClick={() => jumpToDouyuTab('accounts')}>
              前往登录斗鱼
            </button>
          </div>
        ) : (
          <>
            {writes && targetRoom && !canGiftTarget && (
              <p className="note-warn">
                {roomConflict
                  ? '当前直播间状态同步中，请稍候再赠送'
                  : !tasksAccountMatch
                    ? '当前账号状态同步中，请稍候再赠送'
                    : taskRoom
                      ? `只能向当前直播间 ${taskRoom} 赠送`
                      : '当前未连接有效斗鱼直播间，暂时无法赠送'}
              </p>
            )}

            {activeTab === 'inventory' && (
              <div className="gift-form">
                {writes && (
                  <Segmented<BackpackSource>
                    label="赠送范围"
                    value={source}
                    disabled={locked}
                    options={[{ value: 'pick', label: '指定道具' }, { value: 'all', label: '全部可赠' }]}
                    onChange={(value) => edit(() => setSource(value))}
                  />
                )}
                {inventoryError && (
                  <p className="form-error" role="alert"><ErrorText error={inventoryErrorDetail ?? inventoryError} message={inventoryError} /></p>
                )}

                {source === 'all' && writes ? (
                  <p className="muted">赠送当前背包全部可赠道具，无法赠送的道具留在背包，请核对下方确认单。</p>
                ) : !matchingInventory ? (
                  !inventoryError && <p className="muted">{readingInventory ? '正在读取背包…' : '尚未读取背包'}</p>
                ) : giftable.length === 0 ? (
                  <p className="muted">{matchingInventory.items.length === 0 ? '背包中没有道具' : '当前背包中没有可赠道具'}</p>
                ) : (
                  <ul className="gift-picks gift-float-list" aria-label="可赠背包道具">
                    {giftable.map((item) => {
                      const text = picks[item.propId] ?? ''
                      const bad = text !== '' && wholeIn(text, 1, item.quantity) === null
                      const metaText = `${expiry(item.expiration)}${item.unitValue ? ` · ${money(item.unitValue)}` : ''}`
                      return (
                        <li key={item.propId} className="gift-float-item" data-on={text !== ''}>
                          <div className="gift-float-item-top">
                            <span className="gift-float-item-name" title={item.name}>{item.name}</span>
                            <span className="gift-float-item-stock num">库存 {item.quantity}</span>
                          </div>
                          <div className="gift-float-item-bottom">
                            <span className="gift-float-item-meta muted num" title={metaText}>{metaText}</span>
                            {writes && (
                              <div className="gift-float-item-ctrl">
                                <button
                                  type="button"
                                  className="gift-chip"
                                  disabled={locked}
                                  aria-label={`${item.name} 填入 1`}
                                  onClick={() => setPickValue(item.propId, '1')}
                                >
                                  1
                                </button>
                                <button
                                  type="button"
                                  className="gift-chip"
                                  disabled={locked}
                                  aria-label={`${item.name} 全部`}
                                  onClick={() => setPickValue(item.propId, String(item.quantity))}
                                >
                                  全部
                                </button>
                                <input
                                  className="text-input num gift-qty-compact"
                                  inputMode="numeric"
                                  value={text}
                                  placeholder="0"
                                  disabled={locked}
                                  aria-label={`${item.name} 赠送数量`}
                                  aria-invalid={bad}
                                  onChange={(event) => setPickValue(item.propId, event.target.value)}
                                />
                              </div>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}

                {ungiftableCount > 0 && (
                  <p className="muted">另有 {ungiftableCount} 项不可赠道具，可在「完整背包」查看。</p>
                )}
                {writes && source === 'pick' && badInventoryPick && (
                  <p className="form-error"><ErrorText error="数量须为 1 到当前库存之间的整数" message="数量须为 1 到当前库存之间的整数" /></p>
                )}
                {writes && inventoryTooLong && (
                  <p className="form-error"><ErrorText error={`请求次数或总时长超出上限（${MAX_OPERATIONS} 次，24 小时），请减少数量`} /></p>
                )}

                {writes ? (
                  <div className="gift-actions">
                    <button
                      type="button"
                      className={gift.plan ? 'btn-quiet small' : 'btn-solid small'}
                      disabled={!inventoryFormOk || locked || !!gift.busy}
                      onClick={previewInventory}
                    >
                      {gift.busy === 'plan' ? '生成中…' : gift.plan ? '重新生成确认单' : '生成确认单'}
                    </button>
                  </div>
                ) : (
                  <div className="gift-float-gate" role="note" aria-label="斗鱼送礼提示">
                    <p className="muted">斗鱼送礼默认关闭，需开启实验性写操作</p>
                    <button type="button" className="btn-quiet small" onClick={() => jumpToDouyuTab('experimental')}>
                      前往开启
                    </button>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'purchase' && writes && (
              <div className="gift-form">
                <p className="muted">使用账号余额购买并赠送，不使用背包道具。价格单位为鱼翅或鱼丸。</p>
                {catalogError && (
                  <p className="form-error" role="alert"><ErrorText error={catalogErrorDetail ?? catalogError} message={catalogError} /></p>
                )}
                {!matchingCatalog || !sortedCatalog ? (
                  !catalogError && <p className="muted">{readingCatalog ? '正在读取礼物目录…' : '尚未读取礼物目录'}</p>
                ) : matchingCatalog.items.length === 0 ? (
                  <p className="muted">当前房间目录中没有礼物</p>
                ) : (
                  <>
                    {sortedCatalog.available.length === 0 ? (
                      <p className="muted">当前房间暂无可购买的普通礼物</p>
                    ) : (
                      <ul className="gift-catalog gift-float-list" role="radiogroup" aria-label="礼物目录">
                        {sortedCatalog.available.map((item) => {
                          const itemTiers = allowedPurchaseQuantities(item)
                          return (
                            <li key={item.giftId} data-on={item.giftId === giftId}>
                              <label>
                                <input
                                  type="radio"
                                  name="float-gift-catalog"
                                  checked={item.giftId === giftId}
                                  disabled={locked}
                                  aria-label={item.name}
                                  onChange={() => edit(() => {
                                    setGiftId(item.giftId)
                                    if (itemTiers) {
                                      const currentQty = wholeIn(quantity, 1, Number.MAX_SAFE_INTEGER)
                                      if (currentQty === null || !itemTiers.includes(currentQty)) {
                                        setQuantity(String(itemTiers[0]))
                                      }
                                    } else if (quantity === '') {
                                      setQuantity('1')
                                    }
                                    if (repeat === '') setRepeat('1')
                                  })}
                                />
                                <span className="gift-pick-name" title={item.name}>{item.name}</span>
                                <span className="num">{money(item.unitPrice)}</span>
                              </label>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                    {sortedCatalog.unavailable.length > 0 && (
                      <details className="gift-float-unavailable">
                        <summary>不可赠礼物（{sortedCatalog.unavailable.length}）</summary>
                        <ul className="gift-catalog gift-float-list" aria-label="不可赠礼物">
                          {sortedCatalog.unavailable.map((item) => (
                            <li key={item.giftId} data-off="true">
                              <label>
                                <input type="radio" name="float-gift-catalog-off" disabled aria-label={item.name} />
                                <span className="gift-pick-name" title={item.name}>{item.name}</span>
                                <span className="num">{money(item.unitPrice)}</span>
                                <span className="muted">{item.unavailableReason || '不可赠'}</span>
                              </label>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </>
                )}

                {chosenGift && (
                  <div className="gift-float-purchase-section">
                    <div className="gift-float-purchase-inputs">
                      <label className="gift-field">
                        <span>每次数量</span>
                        <input
                          className="text-input num gift-qty-compact"
                          inputMode="numeric"
                          value={quantity}
                          disabled={locked || singleUnitOnly}
                          aria-label="每次数量"
                          aria-invalid={quantity !== '' && perSend === null}
                          onChange={(event) => { const next = event.target.value; edit(() => setQuantity(next)) }}
                        />
                      </label>
                      <label className="gift-field">
                        <span>次数</span>
                        <input
                          className="text-input num gift-qty-compact"
                          inputMode="numeric"
                          value={repeat}
                          disabled={locked}
                          aria-label="赠送次数"
                          aria-invalid={repeat !== '' && times === null}
                          onChange={(event) => { const next = event.target.value; edit(() => setRepeat(next)) }}
                        />
                      </label>
                      {singleUnitOnly ? (
                        <span className="muted gift-float-limit-note">单次限 1 个，可调次数</span>
                      ) : !allowedTiers ? (
                        <div className="gift-float-presets">
                          {[1, 10].filter((n) => purchaseLimit === null || n <= purchaseLimit).map((n) => (
                            <button
                              key={n}
                              type="button"
                              className="gift-chip"
                              data-on={quantity === String(n) || undefined}
                              disabled={locked}
                              onClick={() => edit(() => setQuantity(String(n)))}
                            >
                              ×{n}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    {allowedTiers && !singleUnitOnly && (
                      <div className="gift-tier-row" role="group" aria-label="可选单次数量档位">
                        <span className="muted">可选档位</span>
                        {allowedTiers.map((tier) => (
                          <button
                            key={tier}
                            type="button"
                            className="gift-chip"
                            data-on={quantity === String(tier) || undefined}
                            disabled={locked}
                            onClick={() => edit(() => setQuantity(String(tier)))}
                          >
                            {tier}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {chosenGift && quantity !== '' && perSend === null && (
                  <p className="form-error">
                    <ErrorText
                      error={allowedTiers
                        ? `该礼物每次仅支持送 ${allowedTiers.join('、')} 个`
                        : `每次数量须为${purchaseLimit ? ` 1 到 ${purchaseLimit} ` : '正'}整数`}
                    />
                  </p>
                )}
                {chosenGift && repeat !== '' && times === null && (
                  <p className="form-error"><ErrorText error={`次数须为 1 到 ${MAX_REPEAT} 的整数`} /></p>
                )}
                {(purchaseTooLong || purchaseTooMany) && (
                  <p className="form-error"><ErrorText error="计划总时长不得超过 24 小时，总量须在可计算范围内" message="计划总时长不得超过 24 小时，总量须在可计算范围内" /></p>
                )}

                {matchingCatalog && (
                  <div className="gift-actions">
                    <button
                      type="button"
                      className={gift.plan ? 'btn-quiet small' : 'btn-solid small'}
                      disabled={!ready || !purchaseFormOk || locked || !!gift.busy}
                      onClick={previewPurchase}
                    >
                      {gift.busy === 'plan' ? '生成中…' : gift.plan ? '重新生成确认单' : '生成确认单'}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div ref={confirmRef}>
              <GiftPlanView
                gift={gift}
                accountId={accountId}
                accountLabel={displayAccount}
                authorizedRoom={authorizedGiftRoom}
                ready={ready && writes}
                inventory={matchingInventory}
                compact
              />
            </div>
          </>
        )}
      </div>

      <footer className="gift-float-foot">
        <span className="muted gift-float-who" title={displayAccount || undefined}>
          {displayAccount ? `账号 ${displayAccount}` : '未登录斗鱼'}
        </span>
        <button
          type="button"
          className="btn-quiet small"
          disabled={giving}
          title={giving ? '赠送进行中，请等待结果返回' : '前往「设置 > 账号 > 斗鱼 > 背包」查看完整背包与自定义间隔'}
          onClick={() => jumpToDouyuTab('backpack')}
        >
          完整背包
        </button>
      </footer>
    </aside>
  )
}
