/**
 * Platform-agnostic Native Floating Gift Panel.
 *
 * Hosted directly in Fy1Sync core and powered by any mounted plugin registering
 * `slots.registerGiftProvider` and optional `slots.registerGiftExtension`.
 *
 * Safety invariants:
 * - Only backend-verified free backpack items (`valueClass === 'verified-free'`)
 *   may use direct 1-click quick-send (and only when `batchSupported || qty === 1`).
 * - Valuable backpack items, unknown-value items, non-batch multi-unit sends,
 *   extension bulk actions, and ALL store purchases (every currency) always pass
 *   through 2-phase preview -> explicit confirmation -> executePlan.
 * - Long-running executions track persistent state in `giftSessionStore` and reconcile
 *   against backend `getOperationState` / `subscribeOperation` across RPC timeouts
 *   and room disconnects.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  PluginGiftBalanceItem,
  PluginGiftExecutionResult,
  PluginGiftExtensionAction,
  PluginGiftExtensionBanner,
  PluginGiftInventoryItem,
  PluginGiftPlanSummary,
  PluginGiftPreviewRequest,
  PluginGiftSnapshot,
  PluginGiftStoreItem,
  PluginGiftTargetContext,
  PluginSettingsOpenTarget,
} from '../../../packages/plugin-sdk'
import type { RegisteredGiftExtension, RegisteredGiftProvider } from '../../plugins/pluginHost'
import { displayError, type DisplayError } from '../../core/errorDetails'
import { ErrorText } from '../../ui/ErrorDetails'
import { Icon, useSlidingIndicator } from '../kit'
import { ReadError } from '../ReadError'
import {
  applyScrollOffsets,
  canAnimateElement,
  cancelSlotGhost,
  cloneVisualSubtree,
  EASE_EXIT,
  EASE_OUT,
  scheduleSlotGhost,
} from '../motion'
import {
  GIFT_BACKPACK_FRESH_MS,
  GIFT_BALANCE_FRESH_MS,
  GIFT_STORE_FRESH_MS,
  giftDisplayCache,
  giftDisplayCacheKey,
} from './giftDisplayCache'
import { resolveGiftIconSrc } from './giftIconSrc'
import { giftSessionStore, useGiftSession } from './giftSessionStore'
import './nativeGiftPanel.css'

type GiftTab = 'backpack' | 'store'

const RESULT_HEADING: Record<PluginGiftExecutionResult['status'], string> = {
  completed: '赠送完成',
  'waiting-user': '部分结果需要核对',
  cancelled: '已停止剩余赠送',
  failed: '未能完成赠送',
}

const ROW_STATUS_LABEL: Record<'receipt-received' | 'not-submitted' | 'unknown', string> = {
  'receipt-received': '已收到回执',
  'not-submitted': '未发送',
  unknown: '需到平台核对',
}

function formatScaledAmount(amountMinor: number, scale: number, label: string): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0 || scale <= 0) return '未知'
  const amount = amountMinor / scale
  return `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${label}`
}

function parsePositiveInt(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 1 ? value : null
}

function isRpcTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string' && /timeout/i.test(code)) return true
  const message = (err as { message?: unknown }).message
  return typeof message === 'string' && /(timed?\s*out|超时)/i.test(message)
}

function GiftArtwork({ iconUrl, size = 36, resetKey = 0 }: { iconUrl?: string | null; size?: number; resetKey?: number }): React.ReactNode {
  const src = useMemo(() => resolveGiftIconSrc(iconUrl), [iconUrl])
  const [broken, setBroken] = useState(false)

  useEffect(() => {
    setBroken(false)
  }, [src, resetKey])

  if (!src || broken) {
    return (
      <span className="ngp-art-fallback" style={{ width: size, height: size }} aria-hidden="true">
        <Icon name="gift" />
      </span>
    )
  }

  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      className="ngp-art-img"
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setBroken(true)}
    />
  )
}

export interface NativeGiftPanelProps {
  provider: RegisteredGiftProvider
  target: PluginGiftTargetContext | null
  extensions: readonly RegisteredGiftExtension[]
  onClose: () => void
  onOpenSettings: (section?: string, target?: PluginSettingsOpenTarget) => void
  onNotify?: (kind: 'info' | 'error', text: string) => void
}

export function NativeGiftPanel({
  provider,
  target,
  extensions,
  onClose,
  onOpenSettings,
  onNotify,
}: NativeGiftPanelProps): React.ReactNode {
  const sessionState = useGiftSession()
  const activeOp = sessionState.activeOperation
  const busy = activeOp?.status === 'running'
  const showReceipt = Boolean(activeOp && activeOp.status !== 'running' && sessionState.unacknowledgedReceipt)

  const dataKey = target
    ? (giftDisplayCacheKey(provider, target)
      ?? `${provider.key}@${provider.generation}:${target.loggedIn ? '1' : '0'}:${target.accountId ?? 'anon'}:${target.sessionIdentity ?? 'unverified'}:${target.roomId}`)
    : null

  const [tab, setTab] = useState<GiftTab>('backpack')
  const [snapshot, setSnapshot] = useState<PluginGiftSnapshot | null>(() => (
    target && target.loggedIn ? giftDisplayCache.get(provider, target)?.snapshot ?? null : null
  ))
  const [loadingBackpack, setLoadingBackpack] = useState(false)
  const [loadingStore, setLoadingStore] = useState(false)
  const [loadingBalance, setLoadingBalance] = useState(false)
  const [loadError, setLoadError] = useState<DisplayError | null>(null)
  const [artResetKey, setArtResetKey] = useState(0)

  const [selectedId, setSelectedId] = useState<string>('')
  const [qtyText, setQtyText] = useState<string>('1')

  const [pendingPlan, setPendingPlan] = useState<PluginGiftPlanSummary | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [actionError, setActionError] = useState<DisplayError | null>(null)
  const [stopping, setStopping] = useState(false)
  const [extDrawerOpen, setExtDrawerOpen] = useState(false)
  const [now, setNow] = useState(Date.now)

  const [toast, setToast] = useState<{ id: number; text: string; tone: 'mint' | 'amber' } | null>(null)
  const comboRef = useRef<{ itemId: string; count: number; at: number }>({ itemId: '', count: 0, at: 0 })
  const toastTimerRef = useRef<number | null>(null)

  const panelRef = useRef<HTMLElement | null>(null)
  const tabsRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const bodyAnimRef = useRef<Animation | null>(null)
  const prevTabRef = useRef<GiftTab>(tab)

  const mountedRef = useRef(false)
  const loadGenRef = useRef(0)
  const backpackGenRef = useRef(0)
  const balanceGenRef = useRef(0)
  const storeGenRef = useRef(0)
  const previewGenRef = useRef(0)
  const submittingRef = useRef(false)
  const prevContextKeyRef = useRef<string | null>(target?.contextKey ?? null)
  const prevDataKeyRef = useRef<string | null>(dataKey)
  const tabRef = useRef<GiftTab>(tab)
  tabRef.current = tab
  const snapshotRef = useRef<PluginGiftSnapshot | null>(snapshot)
  snapshotRef.current = snapshot
  const pendingPlanRef = useRef<PluginGiftPlanSummary | null>(pendingPlan)
  pendingPlanRef.current = pendingPlan

  const busyRef = useRef(busy)
  busyRef.current = busy
  const extDrawerOpenRef = useRef(extDrawerOpen)
  extDrawerOpenRef.current = extDrawerOpen
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const providerRef = useRef(provider)
  providerRef.current = provider

  const effectivePlatformLabel = target?.platformLabel ?? activeOp?.platformLabel ?? provider.contribution.label
  const effectiveRoomId = target?.roomId ?? activeOp?.roomId ?? ''
  const panelAriaLabel = effectivePlatformLabel ? `${effectivePlatformLabel}礼物` : '礼物'

  const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabsRef, target?.loggedIn ? tab : null, [Boolean(target?.loggedIn)])

  const showToast = useCallback((text: string, tone: 'mint' | 'amber' = 'mint') => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    setToast({ id: Date.now(), text, tone })
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToast(null)
    }, 2400)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadGenRef.current++
      backpackGenRef.current++
      balanceGenRef.current++
      storeGenRef.current++
      previewGenRef.current++
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
      // Retire any unexecuted preview plan cleanly on unmount without touching running executions.
      const unexecuted = pendingPlanRef.current
      if (unexecuted && !busyRef.current) {
        void Promise.resolve(providerRef.current.contribution.cancelPlan(unexecuted.planId)).catch(() => {})
      }
    }
  }, [])

  const retirePendingPlan = useCallback(() => {
    previewGenRef.current++
    setPreviewLoading(false)
    const current = pendingPlanRef.current
    if (current) {
      pendingPlanRef.current = null
      setPendingPlan(null)
      void Promise.resolve(providerRef.current.contribution.cancelPlan(current.planId)).catch(() => {})
    }
  }, [])

  const requestClose = useCallback(() => {
    if (busyRef.current) return
    retirePendingPlan()
    giftSessionStore.dismissReceipt()
    onCloseRef.current()
  }, [retirePendingPlan])

  // Escape & outside-click close guards.
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true })
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]')) return
      event.preventDefault()
      event.stopPropagation()
      if (busyRef.current) return
      if (pendingPlanRef.current) {
        retirePendingPlan()
        return
      }
      if (extDrawerOpenRef.current) {
        setExtDrawerOpen(false)
        return
      }
      requestClose()
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (busyRef.current) return
      const node = panelRef.current
      const el = event.target
      if (!node || !(el instanceof Element)) return
      if (node.contains(el)) return
      if (document.querySelector('dialog[open]')) return
      if (el.closest('.dock-gift-btn, [data-notice-center], .studio-tooltip')) return
      requestClose()
    }
    window.addEventListener('keydown', onWindowKeyDown)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [retirePendingPlan, requestClose])

  // Shared float-panel exit ghost animation inside `.theater`.
  useLayoutEffect(() => {
    const node = panelRef.current
    const host = node?.closest<HTMLElement>('.theater') ?? null
    cancelSlotGhost(host, 'float-panel')
    return () => {
      if (!node || !host || !host.isConnected || !canAnimateElement(node)) return
      const { clone, scrollPairs } = cloneVisualSubtree(node)
      clone.classList.add('is-exiting-ghost')
      scheduleSlotGhost(host, 'float-panel', () => {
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

  // Gentle fade-slide when switching between 背包 / 礼物商店.
  useLayoutEffect(() => {
    if (prevTabRef.current === tab) return
    prevTabRef.current = tab
    const node = bodyRef.current
    if (!node || !canAnimateElement(node)) return
    bodyAnimRef.current?.cancel()
    bodyAnimRef.current = node.animate(
      [
        { opacity: 0.48, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 150, easing: EASE_OUT },
    )
    const anim = bodyAnimRef.current
    const clear = () => { if (bodyAnimRef.current === anim) bodyAnimRef.current = null }
    anim.onfinish = clear
    anim.oncancel = clear
  }, [tab])

  useEffect(() => () => { bodyAnimRef.current?.cancel() }, [])

  // Countdown tick while a confirmation plan is open.
  const planExpired = pendingPlan !== null && pendingPlan.expiresAt <= now
  useEffect(() => {
    if (!pendingPlan || planExpired) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [pendingPlan, planExpired])

  // Reconcile backend execution state while waiting past an RPC timeout.
  useEffect(() => {
    if (!activeOp || activeOp.status !== 'running' || !activeOp.rpcTimedOut) return
    const getter = provider.contribution.getOperationState
    if (!getter) return
    let cancelled = false
    const poll = async () => {
      try {
        const state = await getter()
        if (!cancelled) {
          giftSessionStore.applyBackendState(
            {
              providerKey: provider.key,
              platform: provider.contribution.platform,
              platformLabel: target?.platformLabel ?? activeOp.platformLabel,
            },
            state,
          )
        }
      } catch {
        // Retry on next tick until backend answers.
      }
    }
    void poll()
    const timer = window.setInterval(() => { void poll() }, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeOp?.clientToken, activeOp?.status, activeOp?.rpcTimedOut, activeOp?.platformLabel, provider, target?.platformLabel])

  // Retire unexecuted plan on any context transition; clear view state only when identity (account/room/login/generation) changes.
  useEffect(() => {
    const nextCtxKey = target?.contextKey ?? null
    if (prevContextKeyRef.current !== nextCtxKey) {
      prevContextKeyRef.current = nextCtxKey
      retirePendingPlan()
    }
    if (target && !target.loggedIn) {
      giftDisplayCache.clearProvider(provider)
    }
    if (prevDataKeyRef.current === dataKey) return
    prevDataKeyRef.current = dataKey
    loadGenRef.current++
    backpackGenRef.current++
    balanceGenRef.current++
    storeGenRef.current++
    comboRef.current = { itemId: '', count: 0, at: 0 }
    setExtDrawerOpen(false)
    setActionError(null)
    setLoadError(null)
    setLoadingBackpack(false)
    setLoadingBalance(false)
    setLoadingStore(false)
    setSelectedId('')
    setQtyText('1')
    const hydrated = target && target.loggedIn ? giftDisplayCache.get(provider, target)?.snapshot ?? null : null
    setSnapshot(hydrated)
  }, [target, dataKey, provider, retirePendingPlan])

  const hasGranularLoaders = useCallback((p: RegisteredGiftProvider): boolean => (
    typeof p.contribution.loadBackpack === 'function'
    && typeof p.contribution.loadBalance === 'function'
    && typeof p.contribution.loadStore === 'function'
  ), [])

  const fetchBackpackSection = useCallback(async (nextTarget: PluginGiftTargetContext, refresh = false): Promise<void> => {
    const loader = providerRef.current.contribution.loadBackpack
    if (!nextTarget.loggedIn || !loader) return
    const mine = ++backpackGenRef.current
    setLoadingBackpack(true)
    setLoadError(null)
    try {
      const res = await loader(nextTarget, { refresh })
      if (!mountedRef.current || mine !== backpackGenRef.current) return
      const cached = giftDisplayCache.patch(providerRef.current, nextTarget, {
        checkedAt: res.checkedAt,
        backpack: res.section,
        message: res.message,
        backpackUpdatedAt: res.section.status === 'ready' ? Date.now() : null,
      })
      if (cached) {
        setSnapshot(cached.snapshot)
      } else {
        setSnapshot((prev) => ({
          checkedAt: Math.max(prev?.checkedAt ?? 0, res.checkedAt),
          balances: prev?.balances ?? { status: 'idle', items: [] },
          backpack: res.section,
          store: prev?.store ?? { status: 'idle', items: [] },
          message: res.message ?? prev?.message ?? null,
        }))
      }
    } catch (err) {
      if (!mountedRef.current || mine !== backpackGenRef.current) return
      const formatted = displayError(err, '背包读取失败，请重试')
      setSnapshot((prev) => ({
        checkedAt: prev?.checkedAt ?? Date.now(),
        balances: prev?.balances ?? { status: 'idle', items: [] },
        backpack: { status: 'error', items: [], error: formatted.message, errorDetail: formatted.detail },
        store: prev?.store ?? { status: 'idle', items: [] },
        message: prev?.message ?? null,
      }))
    } finally {
      if (mountedRef.current && mine === backpackGenRef.current) {
        setLoadingBackpack(false)
      }
    }
  }, [])

  const fetchBalanceSection = useCallback(async (nextTarget: PluginGiftTargetContext, refresh = false): Promise<void> => {
    const loader = providerRef.current.contribution.loadBalance
    if (!nextTarget.loggedIn || !loader) return
    const mine = ++balanceGenRef.current
    setLoadingBalance(true)
    try {
      const res = await loader(nextTarget, { refresh })
      if (!mountedRef.current || mine !== balanceGenRef.current) return
      const cached = giftDisplayCache.patch(providerRef.current, nextTarget, {
        checkedAt: res.checkedAt,
        balances: res.section,
        balanceUpdatedAt: res.section.status === 'ready' ? Date.now() : null,
      })
      if (cached) {
        setSnapshot(cached.snapshot)
      } else {
        setSnapshot((prev) => ({
          checkedAt: Math.max(prev?.checkedAt ?? 0, res.checkedAt),
          balances: res.section,
          backpack: prev?.backpack ?? { status: 'idle', items: [] },
          store: prev?.store ?? { status: 'idle', items: [] },
          message: prev?.message ?? null,
        }))
      }
    } catch (err) {
      if (!mountedRef.current || mine !== balanceGenRef.current) return
      const formatted = displayError(err, '余额读取失败')
      setSnapshot((prev) => ({
        checkedAt: prev?.checkedAt ?? Date.now(),
        balances: { status: 'error', items: [], error: formatted.message, errorDetail: formatted.detail },
        backpack: prev?.backpack ?? { status: 'idle', items: [] },
        store: prev?.store ?? { status: 'idle', items: [] },
        message: prev?.message ?? null,
      }))
    } finally {
      if (mountedRef.current && mine === balanceGenRef.current) {
        setLoadingBalance(false)
      }
    }
  }, [])

  const fetchStoreSection = useCallback(async (nextTarget: PluginGiftTargetContext, refresh = false): Promise<void> => {
    if (!nextTarget.loggedIn) return
    const mine = ++storeGenRef.current
    setLoadingStore(true)
    try {
      const loader = providerRef.current.contribution.loadStore
      if (loader) {
        const res = await loader(nextTarget, { refresh })
        if (!mountedRef.current || mine !== storeGenRef.current) return
        const cached = giftDisplayCache.patch(providerRef.current, nextTarget, {
          checkedAt: res.checkedAt,
          store: res.section,
          storeUpdatedAt: res.section.status === 'ready' ? Date.now() : null,
        })
        if (cached) {
          setSnapshot(cached.snapshot)
        } else {
          setSnapshot((prev) => ({
            checkedAt: Math.max(prev?.checkedAt ?? 0, res.checkedAt),
            balances: prev?.balances ?? { status: 'idle', items: [] },
            backpack: prev?.backpack ?? { status: 'idle', items: [] },
            store: res.section,
            message: prev?.message ?? null,
          }))
        }
        return
      }

      const next = await providerRef.current.contribution.loadSnapshot(nextTarget, {
        refresh,
        includeBackpack: false,
        includeStore: true,
        includeBalance: false,
      })
      if (!mountedRef.current || mine !== storeGenRef.current) return
      const cached = giftDisplayCache.patch(providerRef.current, nextTarget, {
        checkedAt: next.checkedAt,
        store: next.store,
        storeUpdatedAt: next.store.status === 'ready' ? Date.now() : null,
      })
      if (cached) {
        setSnapshot(cached.snapshot)
      } else {
        setSnapshot((prev) => {
          if (!prev) return next
          return {
            ...prev,
            checkedAt: Math.max(prev.checkedAt, next.checkedAt),
            store: next.store,
          }
        })
      }
    } catch (err) {
      if (!mountedRef.current || mine !== storeGenRef.current) return
      const formatted = displayError(err, '礼物商店读取失败，请重试')
      setSnapshot((prev) => ({
        checkedAt: prev?.checkedAt ?? Date.now(),
        balances: prev?.balances ?? { status: 'idle', items: [] },
        backpack: prev?.backpack ?? { status: 'idle', items: [] },
        store: { status: 'error', items: [], error: formatted.message, errorDetail: formatted.detail },
        message: prev?.message ?? null,
      }))
    } finally {
      if (mountedRef.current && mine === storeGenRef.current) {
        setLoadingStore(false)
      }
    }
  }, [])

  const loadSnapshot = useCallback(async (
    nextTarget: PluginGiftTargetContext,
    options: { refresh?: boolean; includeBackpack?: boolean; includeStore?: boolean; includeBalance?: boolean } = {},
  ): Promise<void> => {
    if (!nextTarget.loggedIn) return
    const refresh = Boolean(options.refresh)
    const includeBackpack = options.includeBackpack !== false
    const includeStore = Boolean(options.includeStore)
    const includeBalance = options.includeBalance !== false

    if (refresh) setArtResetKey(k => k + 1)

    if (hasGranularLoaders(providerRef.current)) {
      const jobs: Array<Promise<void>> = []
      if (includeBackpack) jobs.push(fetchBackpackSection(nextTarget, refresh))
      if (includeBalance) jobs.push(fetchBalanceSection(nextTarget, refresh))
      if (includeStore) jobs.push(fetchStoreSection(nextTarget, refresh))
      await Promise.all(jobs)
      return
    }

    const mine = ++loadGenRef.current
    if (includeBackpack) setLoadingBackpack(true)
    if (includeStore) setLoadingStore(true)
    if (includeBalance) setLoadingBalance(true)
    setLoadError(null)
    try {
      const next = await providerRef.current.contribution.loadSnapshot(nextTarget, {
        refresh,
        ...(includeBackpack ? {} : { includeBackpack: false }),
        includeStore,
        includeBalance,
      })
      if (!mountedRef.current || mine !== loadGenRef.current) return
      const nowTs = Date.now()
      const cached = giftDisplayCache.patch(providerRef.current, nextTarget, {
        checkedAt: next.checkedAt,
        ...(includeBackpack ? { backpack: next.backpack, backpackUpdatedAt: next.backpack.status === 'ready' ? nowTs : null } : {}),
        ...(includeBalance ? { balances: next.balances, balanceUpdatedAt: next.balances.status === 'ready' ? nowTs : null } : {}),
        ...(includeStore || next.store.status !== 'idle' ? { store: next.store, storeUpdatedAt: next.store.status === 'ready' ? nowTs : null } : {}),
        ...(next.message !== undefined ? { message: next.message } : {}),
      })
      if (cached) {
        setSnapshot(cached.snapshot)
      } else {
        setSnapshot((prev) => ({
          checkedAt: next.checkedAt,
          balances: includeBalance || !prev ? next.balances : prev.balances,
          backpack: includeBackpack || !prev ? next.backpack : prev.backpack,
          store: includeStore || !prev || next.store.status !== 'idle' ? next.store : prev.store,
          message: next.message ?? prev?.message ?? null,
        }))
      }
    } catch (err) {
      if (!mountedRef.current || mine !== loadGenRef.current) return
      setLoadError(displayError(err, '礼物数据读取失败，请重试'))
    } finally {
      if (mountedRef.current && mine === loadGenRef.current) {
        if (includeBackpack) setLoadingBackpack(false)
        if (includeStore) setLoadingStore(false)
        if (includeBalance) setLoadingBalance(false)
      }
    }
  }, [hasGranularLoaders, fetchBackpackSection, fetchBalanceSection, fetchStoreSection])

  // Initial SWR hydration & background revalidation on open or account/room/generation change.
  const targetRef = useRef(target)
  targetRef.current = target
  useEffect(() => {
    const current = targetRef.current
    if (!current || !current.loggedIn) return
    const cached = giftDisplayCache.get(provider, current)
    if (cached && !snapshotRef.current) {
      setSnapshot(cached.snapshot)
    }
    const nowTs = Date.now()
    const bpFresh = Boolean(
      cached && cached.snapshot.backpack.status === 'ready' && cached.backpackUpdatedAt && nowTs - cached.backpackUpdatedAt <= GIFT_BACKPACK_FRESH_MS,
    )
    const balFresh = Boolean(
      cached && cached.snapshot.balances.status === 'ready' && cached.balanceUpdatedAt && nowTs - cached.balanceUpdatedAt <= GIFT_BALANCE_FRESH_MS,
    )

    if (hasGranularLoaders(provider)) {
      if (!bpFresh) void fetchBackpackSection(current, false)
      if (!balFresh) void fetchBalanceSection(current, false)
      return
    }

    if (bpFresh && balFresh) return
    void loadSnapshot(current, { refresh: false, includeStore: false, includeBalance: true })
  }, [dataKey, provider, hasGranularLoaders, fetchBackpackSection, fetchBalanceSection, loadSnapshot])

  // Lazy-load store catalog on switching to 礼物商店 without touching backpack or flashing skeleton when cached.
  useEffect(() => {
    const current = targetRef.current
    if (tab !== 'store' || !current || !current.loggedIn) return
    const cached = giftDisplayCache.get(provider, current)
    const stFresh = Boolean(
      cached && cached.snapshot.store.status === 'ready' && cached.storeUpdatedAt && Date.now() - cached.storeUpdatedAt <= GIFT_STORE_FRESH_MS,
    )
    if (stFresh) return
    void fetchStoreSection(current, false)
  }, [tab, dataKey, provider, fetchStoreSection])

  // Invalidate account-scoped cache & refresh after an execution settles (preserving store catalog on store purchases).
  const settledRefreshRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activeOp || activeOp.status === 'running') return
    if (settledRefreshRef.current === activeOp.clientToken) return
    settledRefreshRef.current = activeOp.clientToken
    setStopping(false)
    const currentTarget = targetRef.current
    if (!currentTarget || !currentTarget.loggedIn || currentTarget.roomId !== activeOp.roomId) return
    const reason = activeOp.result?.reason
    const priceChanged = reason === 'price-changed'
    if (priceChanged) {
      giftDisplayCache.invalidate(providerRef.current, currentTarget)
    } else {
      giftDisplayCache.invalidateAccountSections(providerRef.current, currentTarget)
    }
    const shouldRefresh = (activeOp.result?.submittedQuantity ?? 0) > 0
      || (!activeOp.result && Boolean(activeOp.error))
      || reason === 'inventory-changed'
      || reason === 'requires-confirm'
      || reason === 'balance-changed'
      || priceChanged
    if (shouldRefresh) {
      void loadSnapshot(currentTarget, {
        refresh: true,
        includeStore: priceChanged || (!hasGranularLoaders(providerRef.current) && snapshotRef.current?.store.status === 'ready'),
        includeBalance: true,
      })
    }
  }, [activeOp, loadSnapshot, hasGranularLoaders])

  // Derived lists for backpack and store.
  const backpackGiftable = useMemo(
    () => (snapshot?.backpack.items ?? []).filter(item => item.canGift && item.stock > 0),
    [snapshot?.backpack.items],
  )
  const backpackUnavailable = useMemo(
    () => (snapshot?.backpack.items ?? []).filter(item => !item.canGift || item.stock <= 0),
    [snapshot?.backpack.items],
  )
  const backpackTotalStock = useMemo(
    () => backpackGiftable.reduce((sum, item) => sum + item.stock, 0),
    [backpackGiftable],
  )

  const storeAvailable = useMemo(
    () => (snapshot?.store.items ?? []).filter(item => item.available),
    [snapshot?.store.items],
  )
  const storeUnavailable = useMemo(
    () => (snapshot?.store.items ?? []).filter(item => !item.available),
    [snapshot?.store.items],
  )

  // Keep selected item valid when switching tabs or after stock changes.
  useEffect(() => {
    if (tab === 'backpack') {
      if (backpackGiftable.length === 0) {
        if (selectedId !== '') setSelectedId('')
        return
      }
      const match = backpackGiftable.find(item => item.id === selectedId)
      if (!match) {
        const first = backpackGiftable[0]!
        setSelectedId(first.id)
        setQtyText('1')
      } else {
        const parsed = parsePositiveInt(qtyText)
        if (parsed !== null && parsed > match.stock) {
          setQtyText(String(match.stock))
        }
      }
    } else {
      if (storeAvailable.length === 0) {
        if (selectedId !== '') setSelectedId('')
        return
      }
      const match = storeAvailable.find(item => item.id === selectedId)
      if (!match) {
        const first = storeAvailable[0]!
        setSelectedId(first.id)
        const initialQty = first.allowedQuantities?.[0] ?? 1
        setQtyText(String(initialQty))
      } else if (match.allowedQuantities && match.allowedQuantities.length > 0) {
        const parsed = parsePositiveInt(qtyText)
        if (parsed === null || !match.allowedQuantities.includes(parsed)) {
          setQtyText(String(match.allowedQuantities[0]))
        }
      }
    }
  }, [tab, backpackGiftable, storeAvailable, selectedId, qtyText])

  const selectedBackpackItem: PluginGiftInventoryItem | null = useMemo(
    () => (tab === 'backpack' && backpackGiftable.length > 0
      ? backpackGiftable.find(item => item.id === selectedId) ?? backpackGiftable[0]!
      : null),
    [tab, backpackGiftable, selectedId],
  )
  const selectedStoreItem: PluginGiftStoreItem | null = useMemo(
    () => (tab === 'store' && storeAvailable.length > 0
      ? storeAvailable.find(item => item.id === selectedId) ?? storeAvailable[0]!
      : null),
    [tab, storeAvailable, selectedId],
  )
  const effectiveSelectedId = selectedBackpackItem?.id ?? selectedStoreItem?.id ?? ''

  const parsedQty = parsePositiveInt(qtyText)

  const qtyValidation = useMemo((): { valid: boolean; reason?: string } => {
    if (parsedQty === null) return { valid: false, reason: '请输入正整数数量' }
    if (selectedBackpackItem) {
      if (parsedQty > selectedBackpackItem.stock) return { valid: false, reason: `最多可送 ${selectedBackpackItem.stock} 个` }
      if (selectedBackpackItem.maxPerSend && parsedQty > selectedBackpackItem.maxPerSend) {
        return { valid: false, reason: `单次最多 ${selectedBackpackItem.maxPerSend} 个` }
      }
      return { valid: true }
    }
    if (selectedStoreItem) {
      if (selectedStoreItem.allowedQuantities && selectedStoreItem.allowedQuantities.length > 0) {
        if (!selectedStoreItem.allowedQuantities.includes(parsedQty)) {
          return { valid: false, reason: `仅支持数量：${selectedStoreItem.allowedQuantities.join(' / ')}` }
        }
      }
      if (selectedStoreItem.countLimit && selectedStoreItem.countLimit > 0 && parsedQty > selectedStoreItem.countLimit) {
        return { valid: false, reason: `单次最多 ${selectedStoreItem.countLimit} 个` }
      }
      if (!Number.isSafeInteger(selectedStoreItem.unitPriceMinor * parsedQty)) {
        return { valid: false, reason: '数量超出上限' }
      }
      return { valid: true }
    }
    return { valid: false }
  }, [parsedQty, selectedBackpackItem, selectedStoreItem])

  // Direct quick-send is strictly restricted to verified-free backpack items when batchSupported || qty === 1.
  const canDirectQuickSend = Boolean(
    tab === 'backpack'
    && selectedBackpackItem
    && selectedBackpackItem.canGift
    && selectedBackpackItem.stock > 0
    && selectedBackpackItem.valueClass === 'verified-free'
    && parsedQty !== null
    && (selectedBackpackItem.batchSupported || parsedQty === 1)
    && typeof provider.contribution.quickSendFree === 'function',
  )

  const storeTotalCostMinor = selectedStoreItem && parsedQty !== null
    ? selectedStoreItem.unitPriceMinor * parsedQty
    : null
  const matchingBalance: PluginGiftBalanceItem | null = useMemo(() => {
    if (!selectedStoreItem || snapshot?.balances.status !== 'ready') return null
    return snapshot.balances.items.find(b => b.currency === selectedStoreItem.currency) ?? null
  }, [selectedStoreItem, snapshot?.balances])
  const insufficientBalance = Boolean(
    selectedStoreItem
    && storeTotalCostMinor !== null
    && matchingBalance !== null
    && matchingBalance.amountMinor < storeTotalCostMinor,
  )

  // Platform gift extensions (contextual banner + ⚡ 扩展 actions).
  const matchingExtensions = useMemo(
    () => target ? extensions.filter(ext => ext.contribution.platform === target.platform) : [],
    [extensions, target],
  )
  const extensionBanner: PluginGiftExtensionBanner | null = useMemo(() => {
    if (!target || !target.loggedIn) return null
    for (const ext of matchingExtensions) {
      try {
        const banner = ext.contribution.getBanner?.({ target, snapshot, busy })
        if (banner) return banner
      } catch { /* Isolate extension errors. */ }
    }
    return null
  }, [matchingExtensions, target, snapshot, busy])

  const extensionGroups = useMemo(() => {
    if (!target || !target.loggedIn) return []
    const groups: Array<{ key: string; label: string; actions: readonly PluginGiftExtensionAction[] }> = []
    for (const ext of matchingExtensions) {
      try {
        const actions = ext.contribution.getActions({ target, snapshot, busy })
        if (actions.length > 0) {
          groups.push({ key: ext.key, label: ext.contribution.label, actions })
        }
      } catch { /* Isolate extension errors. */ }
    }
    return groups
  }, [matchingExtensions, target, snapshot, busy])

  const openPreview = useCallback(async (request: PluginGiftPreviewRequest) => {
    if (submittingRef.current || busyRef.current || !target?.canGift) return
    submittingRef.current = true
    retirePendingPlan()
    const mine = ++previewGenRef.current
    setPreviewLoading(true)
    setActionError(null)
    try {
      const plan = await providerRef.current.contribution.previewGift(request)
      if (!mountedRef.current || mine !== previewGenRef.current) {
        void Promise.resolve(providerRef.current.contribution.cancelPlan(plan.planId)).catch(() => {})
        return
      }
      pendingPlanRef.current = plan
      setPendingPlan(plan)
      setNow(Date.now())
    } catch (err) {
      if (mountedRef.current && mine === previewGenRef.current) {
        setActionError(displayError(err, '确认单生成失败，请重试'))
      }
    } finally {
      submittingRef.current = false
      if (mountedRef.current && mine === previewGenRef.current) {
        setPreviewLoading(false)
      }
    }
  }, [target?.canGift, retirePendingPlan])

  const handleQuickSendFree = useCallback(async (item: PluginGiftInventoryItem, quantity: number) => {
    const quickSend = providerRef.current.contribution.quickSendFree
    if (!target || !target.canGift || !quickSend) return
    if (item.valueClass !== 'verified-free' || (!item.batchSupported && quantity > 1)) return
    if (submittingRef.current || busyRef.current) return

    submittingRef.current = true
    retirePendingPlan()
    setActionError(null)
    const token = giftSessionStore.beginOperation({
      operationId: `pending:quick:${Date.now()}`,
      providerKey: providerRef.current.key,
      platform: target.platform,
      platformLabel: target.platformLabel,
      roomId: target.roomId,
      accountId: target.accountId ?? null,
      label: `赠送 ${item.name} ×${quantity}`,
      trackReceiptOnComplete: false,
    })

    try {
      const result = await quickSend({ target, itemId: item.id, quantity })
      giftDisplayCache.invalidateAccountSections(providerRef.current, target)
      giftSessionStore.finishOperation(token, { result })
      if (result.status === 'completed') {
        const nowTs = Date.now()
        if (comboRef.current.itemId === item.id && nowTs - comboRef.current.at <= 4500) {
          comboRef.current = { itemId: item.id, count: comboRef.current.count + quantity, at: nowTs }
        } else {
          comboRef.current = { itemId: item.id, count: quantity, at: nowTs }
        }
        const comboSuffix = comboRef.current.count > quantity ? ` · 连击 ×${comboRef.current.count}` : ''
        showToast(`已送出 ${item.name} ×${quantity}${comboSuffix}`, 'mint')
      }
    } catch (err) {
      const canReconcile = typeof providerRef.current.contribution.getOperationState === 'function'
        || typeof providerRef.current.contribution.subscribeOperation === 'function'
      if (canReconcile && isRpcTimeoutError(err)) {
        giftSessionStore.markRpcTimedOut(token)
        onNotify?.('info', '等待平台回执较久，正在继续同步后台进度')
      } else {
        const formatted = displayError(err, '赠送未完成，请在官方直播间与背包中核对')
        giftSessionStore.finishOperation(token, {
          error: formatted.message,
          errorDetail: formatted.detail,
          forceReceipt: true,
        })
      }
    } finally {
      submittingRef.current = false
    }
  }, [target, retirePendingPlan, showToast, onNotify])

  const handleExecutePlan = useCallback(async (plan: PluginGiftPlanSummary) => {
    if (!target || !target.canGift) return
    if (plan.targetRoomId !== target.roomId) return
    if (plan.accountId && target.accountId && plan.accountId !== target.accountId) return
    if (plan.expiresAt <= Date.now()) return
    if (submittingRef.current || busyRef.current) return

    submittingRef.current = true
    pendingPlanRef.current = null
    setPendingPlan(null)
    setActionError(null)
    setStopping(false)

    const token = giftSessionStore.beginOperation({
      operationId: plan.planId,
      providerKey: providerRef.current.key,
      platform: target.platform,
      platformLabel: target.platformLabel,
      roomId: plan.targetRoomId,
      accountId: plan.accountId ?? target.accountId ?? null,
      label: `${plan.title}（共 ${plan.totalQuantity} 个）`,
      trackReceiptOnComplete: true,
    })

    try {
      const result = await providerRef.current.contribution.executePlan(plan.planId)
      giftDisplayCache.invalidateAccountSections(providerRef.current, target)
      giftSessionStore.finishOperation(token, { result, forceReceipt: true })
    } catch (err) {
      const canReconcile = typeof providerRef.current.contribution.getOperationState === 'function'
        || typeof providerRef.current.contribution.subscribeOperation === 'function'
      if (canReconcile && isRpcTimeoutError(err)) {
        giftSessionStore.markRpcTimedOut(token)
        onNotify?.('info', '等待平台回执较久，正在继续同步后台进度')
      } else {
        const formatted = displayError(err, '无法确认赠送结果。请在官方直播间与背包中核对，此处不会自动重送。')
        giftSessionStore.finishOperation(token, {
          error: formatted.message,
          errorDetail: formatted.detail,
          forceReceipt: true,
        })
      }
    } finally {
      submittingRef.current = false
    }
  }, [target, onNotify])

  const handleStopExecution = useCallback(async () => {
    if (!activeOp || activeOp.status !== 'running' || stopping) return
    if (activeOp.operationId.startsWith('pending:')) return
    setStopping(true)
    try {
      await providerRef.current.contribution.cancelPlan(activeOp.operationId)
    } catch (err) {
      if (mountedRef.current) {
        setActionError(displayError(err, '停止请求未确认，请等待当前结果返回后核对'))
        setStopping(false)
      }
    }
  }, [activeOp, stopping])

  const handlePrimarySubmit = () => {
    if (!target || !target.canGift || busy || previewLoading || !qtyValidation.valid || parsedQty === null) return
    if (tab === 'backpack' && selectedBackpackItem) {
      if (canDirectQuickSend) {
        void handleQuickSendFree(selectedBackpackItem, parsedQty)
        return
      }
      void openPreview({
        kind: 'inventory',
        target,
        selection: [{ itemId: selectedBackpackItem.id, quantity: parsedQty }],
        intervalMs: 1_000,
      })
      return
    }
    if (tab === 'store' && selectedStoreItem) {
      void openPreview({
        kind: 'store',
        target,
        itemId: selectedStoreItem.id,
        quantity: parsedQty,
        repeat: 1,
        intervalMs: 1_000,
      })
    }
  }

  const handleExtensionAction = (action: PluginGiftExtensionAction) => {
    if (busy) return
    if (action.kind === 'open-settings') {
      setExtDrawerOpen(false)
      retirePendingPlan()
      giftSessionStore.dismissReceipt()
      onOpenSettings(action.section, action.target)
      return
    }
    setExtDrawerOpen(false)
    void openPreview(action.request)
  }

  // Quantity pill choices for the currently selected item.
  const quickQtyOptions = useMemo((): Array<{ label: string; value: number }> => {
    if (selectedBackpackItem) {
      if (!selectedBackpackItem.batchSupported) {
        return [{ label: '1', value: 1 }]
      }
      const candidates = [1, 10, 50].filter(n => n < selectedBackpackItem.stock)
      const list = candidates.map(n => ({ label: String(n), value: n }))
      if (!list.some(item => item.value === selectedBackpackItem.stock)) {
        list.push({
          label: selectedBackpackItem.stock === 1 ? '1' : `全部(${selectedBackpackItem.stock})`,
          value: selectedBackpackItem.stock,
        })
      }
      return list
    }
    if (selectedStoreItem) {
      if (selectedStoreItem.allowedQuantities && selectedStoreItem.allowedQuantities.length > 0) {
        return selectedStoreItem.allowedQuantities.slice(0, 4).map(n => ({ label: String(n), value: n }))
      }
      const max = selectedStoreItem.countLimit && selectedStoreItem.countLimit > 0 ? selectedStoreItem.countLimit : Number.MAX_SAFE_INTEGER
      return [1, 10, 50].filter(n => n <= max).map(n => ({ label: String(n), value: n }))
    }
    return []
  }, [selectedBackpackItem, selectedStoreItem])

  const planSecondsLeft = pendingPlan ? Math.max(0, Math.ceil((pendingPlan.expiresAt - now) / 1000)) : 0
  const hasUnknownRow = Boolean(activeOp?.result?.rows.some(r => r.status === 'unknown'))

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      className="float-panel native-gift-panel"
      role="complementary"
      aria-label={panelAriaLabel}
    >
      {/* Header */}
      <header className="ngp-head">
        <div className="ngp-head-title">
          <h2>礼物</h2>
          {effectiveRoomId && (
            <span className="ngp-room-pill" title={target?.roomLabel ?? `${effectivePlatformLabel} 房间 ${effectiveRoomId}`}>
              {effectivePlatformLabel} · 房间 {effectiveRoomId}
            </span>
          )}
        </div>

        <div className="ngp-head-tools">
          {target?.loggedIn && (
            <div className="ngp-balances" aria-label="账户余额">
              {snapshot?.balances.status === 'ready' && snapshot.balances.items.length > 0 ? (
                snapshot.balances.items.map((bal) => (
                  <span
                    key={bal.currency}
                    className={`ngp-balance-item${bal.accent === 'gold' ? ' is-gold' : ''}`}
                  >
                    {formatScaledAmount(bal.amountMinor, bal.scale, bal.label)}
                  </span>
                ))
              ) : snapshot?.balances.status === 'error' ? (
                <button
                  type="button"
                  className="ngp-balance-retry"
                  disabled={busy || loadingBalance}
                  title={snapshot.balances.error || '点击重试读取余额'}
                  onClick={() => target && void loadSnapshot(target, { refresh: true, includeBackpack: false, includeStore: false, includeBalance: true })}
                >
                  余额读取失败
                </button>
              ) : loadingBalance ? (
                <span className="ngp-balance-muted">读取余额…</span>
              ) : null}
            </div>
          )}

          {target?.loggedIn && (
            <button
              type="button"
              className="icon-btn ngp-tool-btn"
              aria-label="刷新礼物数据"
              title="刷新背包与余额"
              disabled={busy || loadingBackpack || loadingStore}
              onClick={() => void loadSnapshot(target, {
                refresh: true,
                includeStore: tab === 'store' || snapshot?.store.status === 'ready',
                includeBalance: true,
              })}
            >
              <Icon name="refresh" />
            </button>
          )}

          <button
            type="button"
            className="icon-btn ngp-tool-btn"
            aria-label="关闭礼物面板"
            title={busy ? '正在赠送礼物，请等待完成' : '关闭礼物面板'}
            disabled={busy}
            onClick={requestClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </header>

      {/* Disconnected room while keeping active execution / receipt alive */}
      {!target ? (
        <div className="ngp-empty-body">
          <p className="ngp-empty-title">当前直播间已断开</p>
          <p className="ngp-empty-desc">
            {busy ? '正在等待本次赠送结果返回，请稍候。' : '已保留本次赠送回执供核对，确认后可关闭面板。'}
          </p>
        </div>
      ) : !target.loggedIn ? (
        <div className="ngp-empty-body">
          <div className="ngp-empty-icon" aria-hidden="true"><Icon name="gift" /></div>
          <p className="ngp-empty-title">请先登录{target.platformLabel}账号</p>
          <p className="ngp-empty-desc">登录后可查看当前账号的背包道具、实时余额，并向本直播间送出礼物。</p>
          {target.loginTarget && (
            <button
              type="button"
              className="ngp-primary-btn is-chalk"
              onClick={() => {
                giftSessionStore.dismissReceipt()
                onOpenSettings(target.loginTarget!.section, target.loginTarget!.target)
              }}
            >
              前往登录
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Tab bar + optional Plugin Extension trigger */}
          <div className="ngp-tab-bar">
            <nav ref={tabsRef} className="ngp-tabs" role="tablist" aria-label="礼物分类">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'backpack'}
                data-slide-active={tab === 'backpack' ? 'true' : undefined}
                className="ngp-tab"
                disabled={busy}
                onClick={() => { setTab('backpack'); setActionError(null) }}
              >
                <span>背包</span>
                {backpackTotalStock > 0 && <span className="ngp-tab-count">{backpackTotalStock}</span>}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'store'}
                data-slide-active={tab === 'store' ? 'true' : undefined}
                className="ngp-tab"
                disabled={busy}
                onClick={() => { setTab('store'); setActionError(null) }}
              >
                <span>礼物商店</span>
              </button>
              {tabBox && (
                <span
                  className="ngp-tab-indicator"
                  data-animate={tabAnimate ? 'true' : undefined}
                  style={{ width: tabBox.width, transform: `translateX(${tabBox.left}px)` }}
                />
              )}
            </nav>

            {extensionGroups.length > 0 && (
              <button
                type="button"
                className={`ngp-ext-pill${extDrawerOpen ? ' is-active' : ''}`}
                aria-label="插件扩展"
                aria-expanded={extDrawerOpen}
                disabled={busy}
                onClick={() => setExtDrawerOpen(open => !open)}
              >
                <span aria-hidden="true">⚡</span>
                <span>扩展</span>
              </button>
            )}
          </div>

          {/* Block reason banner (e.g. room sync mismatch or account busy) */}
          {!target.canGift && target.blockReason && (
            <div className="ngp-banner is-warn" role="status">
              <span className="ngp-banner-text">{target.blockReason}</span>
            </div>
          )}

          {/* Contextual extension banner (e.g. expiring free props today) */}
          {tab === 'backpack' && target.canGift && extensionBanner && !busy && (
            <div className="ngp-banner is-accent">
              <span className="ngp-banner-text">{extensionBanner.text}</span>
              <button
                type="button"
                className="ngp-banner-btn"
                disabled={previewLoading}
                onClick={() => void openPreview(extensionBanner.request)}
              >
                {extensionBanner.buttonLabel}
              </button>
            </div>
          )}

          {/* Action error banner */}
          {actionError && (
            <div className="ngp-banner is-error" role="alert">
              <ErrorText error={actionError.detail ?? actionError} message={actionError.message} />
              <button type="button" className="ngp-banner-dismiss" aria-label="关闭提示" onClick={() => setActionError(null)}>
                <Icon name="close" />
              </button>
            </div>
          )}

          {/* Main scrollable 4-column visual grid */}
          <div ref={bodyRef} className="ngp-body">
            {toast && (
              <div key={toast.id} className={`ngp-toast is-${toast.tone}`} role="status" aria-live="polite">
                <span className="ngp-toast-dot" aria-hidden="true" />
                <span>{toast.text}</span>
              </div>
            )}

            {loadError ? (
              <div className="ngp-state-pad">
                <ReadError
                  error={loadError.message}
                  detail={loadError.detail}
                  onRetry={() => void loadSnapshot(target, { refresh: true, includeStore: tab === 'store', includeBalance: true })}
                />
              </div>
            ) : tab === 'backpack' ? (
              snapshot?.backpack.status === 'error' ? (
                <div className="ngp-state-pad">
                  <ReadError
                    error={snapshot.backpack.error || '背包读取失败，请重试'}
                    detail={snapshot.backpack.errorDetail}
                    onRetry={() => void loadSnapshot(target, { refresh: true, includeStore: false, includeBalance: true })}
                  />
                </div>
              ) : loadingBackpack && snapshot?.backpack.status !== 'ready' ? (
                <div className="ngp-skeleton-grid" aria-label="正在读取背包">
                  {Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className="ngp-skeleton-card" />
                  ))}
                </div>
              ) : backpackGiftable.length === 0 && backpackUnavailable.length === 0 ? (
                <div className="ngp-empty-grid">
                  <p>当前背包没有可用道具</p>
                  <span>可切换到「礼物商店」选购礼物</span>
                </div>
              ) : (
                <>
                  {backpackGiftable.length > 0 && (
                    <div className="ngp-grid" role="listbox" aria-label="背包可赠道具">
                      {backpackGiftable.map((item) => {
                        const selected = item.id === effectiveSelectedId
                        const isPaidStyle = item.valueClass !== 'verified-free'
                        const bottomTag = item.valueClass === 'verified-free'
                          ? '免费'
                          : item.valueClass === 'valuable'
                            ? (item.unitValueLabel || '有价')
                            : '需确认'
                        const topLeft = item.expireSoon
                          ? (item.expireLabel || '将到期')
                          : (item.expireLabel && item.expireLabel !== '永久' && item.expireLabel !== '未知' ? item.expireLabel : null)
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className="ngp-card"
                            data-selected={selected ? 'true' : undefined}
                            data-paid={isPaidStyle ? 'true' : undefined}
                            disabled={busy}
                            title={`${item.name} · 库存 ${item.stock}${item.expireLabel ? ` · ${item.expireLabel}` : ''}`}
                            onClick={() => {
                              setSelectedId(item.id)
                              setActionError(null)
                              const currentQty = parsePositiveInt(qtyText)
                              if (!item.batchSupported) setQtyText('1')
                              else if (currentQty === null || currentQty > item.stock) setQtyText('1')
                            }}
                          >
                            {topLeft && (
                              <span className={`ngp-card-expiry${item.expireSoon ? ' is-soon' : ''}`}>{topLeft}</span>
                            )}
                            <span className="ngp-card-stock">×{item.stock}</span>
                            <div className="ngp-card-art">
                              <GiftArtwork iconUrl={item.iconUrl} size={36} resetKey={artResetKey} />
                            </div>
                            <span className="ngp-card-name">{item.name}</span>
                            <span className={`ngp-card-meta is-${item.valueClass}`}>{bottomTag}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {backpackUnavailable.length > 0 && (
                    <details className="ngp-unavailable">
                      <summary>不可赠道具（{backpackUnavailable.length}）</summary>
                      <div className="ngp-grid ngp-grid-dim">
                        {backpackUnavailable.map((item) => (
                          <div
                            key={item.id}
                            className="ngp-card is-disabled"
                            title={item.unavailableReason || '当前不可赠送'}
                          >
                            <span className="ngp-card-stock">×{item.stock}</span>
                            <div className="ngp-card-art">
                              <GiftArtwork iconUrl={item.iconUrl} size={32} resetKey={artResetKey} />
                            </div>
                            <span className="ngp-card-name">{item.name}</span>
                            <span className="ngp-card-meta is-unknown">{item.unavailableReason || '不可赠'}</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )
            ) : snapshot?.store.status === 'error' ? (
              <div className="ngp-state-pad">
                <ReadError
                  error={snapshot.store.error || '礼物商店读取失败，请重试'}
                  detail={snapshot.store.errorDetail}
                  onRetry={() => void fetchStoreSection(target, true)}
                />
              </div>
            ) : loadingStore && snapshot?.store.status !== 'ready' ? (
              <div className="ngp-skeleton-grid" aria-label="正在读取礼物商店">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="ngp-skeleton-card" />
                ))}
              </div>
            ) : storeAvailable.length === 0 && storeUnavailable.length === 0 ? (
              <div className="ngp-empty-grid">
                <p>当前直播间暂无可购礼物</p>
              </div>
            ) : (
              <>
                <div className="ngp-grid" role="listbox" aria-label="可购礼物">
                  {storeAvailable.map((item) => {
                    const selected = item.id === effectiveSelectedId
                    const priceText = formatScaledAmount(item.unitPriceMinor, item.scale, item.currencyLabel)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="ngp-card"
                        data-selected={selected ? 'true' : undefined}
                        data-paid="true"
                        disabled={busy}
                        title={`${item.name} · ${priceText}`}
                        onClick={() => {
                          setSelectedId(item.id)
                          setActionError(null)
                          const defaultQty = item.allowedQuantities?.[0] ?? 1
                          setQtyText(String(defaultQty))
                        }}
                      >
                        <div className="ngp-card-art">
                          <GiftArtwork iconUrl={item.iconUrl} size={36} resetKey={artResetKey} />
                        </div>
                        <span className="ngp-card-name">{item.name}</span>
                        <span className={`ngp-card-meta ${item.paid ? 'is-valuable' : 'is-unknown'}`}>{priceText}</span>
                      </button>
                    )
                  })}
                </div>

                {storeUnavailable.length > 0 && (
                  <details className="ngp-unavailable">
                    <summary>暂不可赠礼物（{storeUnavailable.length}）</summary>
                    <div className="ngp-grid ngp-grid-dim">
                      {storeUnavailable.map((item) => (
                        <div
                          key={item.id}
                          className="ngp-card is-disabled"
                          title={item.unavailableReason || '暂不可赠'}
                        >
                          <div className="ngp-card-art">
                            <GiftArtwork iconUrl={item.iconUrl} size={32} resetKey={artResetKey} />
                          </div>
                          <span className="ngp-card-name">{item.name}</span>
                          <span className="ngp-card-meta is-unknown">{item.unavailableReason || '暂不可赠'}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </>
            )}
          </div>

          {/* Sticky Bottom Quick-Send Bar */}
          {(selectedBackpackItem || selectedStoreItem) && (
            <footer className="ngp-footer">
              <div className="ngp-footer-top">
                <div className="ngp-sel-info">
                  <div className="ngp-sel-thumb">
                    <GiftArtwork
                      iconUrl={selectedBackpackItem?.iconUrl ?? selectedStoreItem?.iconUrl}
                      size={26}
                      resetKey={artResetKey}
                    />
                  </div>
                  <div className="ngp-sel-text">
                    <div className="ngp-sel-row">
                      <span className="ngp-sel-name">
                        {selectedBackpackItem?.name ?? selectedStoreItem?.name}
                      </span>
                      {selectedBackpackItem ? (
                        <span className={`ngp-sel-badge is-${canDirectQuickSend ? 'free' : selectedBackpackItem.valueClass === 'valuable' ? 'paid' : 'check'}`}>
                          {canDirectQuickSend
                            ? '免费直发'
                            : selectedBackpackItem.valueClass === 'valuable'
                              ? '有价 · 需确认'
                              : !selectedBackpackItem.batchSupported && (parsedQty ?? 1) > 1
                                ? '逐个送 · 需确认'
                                : '需确认'}
                        </span>
                      ) : (
                        <span className="ngp-sel-badge is-paid">需确认</span>
                      )}
                    </div>
                    <div className="ngp-sel-sub">
                      {selectedBackpackItem ? (
                        <>
                          库存 {selectedBackpackItem.stock}
                          {selectedBackpackItem.expireLabel ? ` · ${selectedBackpackItem.expireLabel}` : ''}
                          {selectedBackpackItem.intimacyLabel ? ` · ${selectedBackpackItem.intimacyLabel}` : ''}
                        </>
                      ) : selectedStoreItem ? (
                        <>
                          单价 {formatScaledAmount(selectedStoreItem.unitPriceMinor, selectedStoreItem.scale, selectedStoreItem.currencyLabel)}
                          {selectedStoreItem.allowedQuantities?.length ? ` · 档位 ${selectedStoreItem.allowedQuantities.join('/')}` : ''}
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="ngp-cost-col">
                  {selectedBackpackItem ? (
                    canDirectQuickSend ? (
                      <span className="ngp-cost-free">0 消费</span>
                    ) : (
                      <span className="ngp-cost-muted">{selectedBackpackItem.unitValueLabel || '需核对'}</span>
                    )
                  ) : selectedStoreItem && storeTotalCostMinor !== null ? (
                    <>
                      <span className={`ngp-cost-amount${selectedStoreItem.paid ? ' is-gold' : ''}`}>
                        {formatScaledAmount(storeTotalCostMinor, selectedStoreItem.scale, selectedStoreItem.currencyLabel)}
                      </span>
                      {insufficientBalance && <span className="ngp-cost-warn">余额不足</span>}
                    </>
                  ) : null}
                </div>
              </div>

              <div className="ngp-footer-actions">
                <div className="ngp-qty-row">
                  {quickQtyOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className="ngp-qty-pill"
                      data-active={parsedQty === opt.value ? 'true' : undefined}
                      disabled={busy}
                      onClick={() => { setQtyText(String(opt.value)); setActionError(null) }}
                    >
                      {opt.label}
                    </button>
                  ))}
                  {!(selectedStoreItem?.allowedQuantities?.length === 1 && selectedStoreItem.allowedQuantities[0] === 1) && (
                    <input
                      type="text"
                      inputMode="numeric"
                      className="ngp-qty-input"
                      aria-label="赠送数量"
                      value={qtyText}
                      disabled={busy}
                      onChange={(e) => { setQtyText(e.target.value.replace(/[^\d]/g, '').slice(0, 6)); setActionError(null) }}
                    />
                  )}
                </div>

                <button
                  type="button"
                  className={`ngp-primary-btn ${canDirectQuickSend ? 'is-mint' : 'is-amber'}`}
                  disabled={!target.canGift || busy || previewLoading || !qtyValidation.valid || insufficientBalance}
                  title={!qtyValidation.valid ? qtyValidation.reason : insufficientBalance ? '当前余额不足' : undefined}
                  onClick={handlePrimarySubmit}
                >
                  {previewLoading
                    ? '生成中…'
                    : canDirectQuickSend
                      ? `赠送 ×${parsedQty ?? 1}`
                      : '核对并赠送'}
                </button>
              </div>
            </footer>
          )}
        </>
      )}

      {/* Embedded Safety Confirmation Overlay */}
      {pendingPlan && !busy && (
        <div className="ngp-overlay">
          <div className="ngp-overlay-card" role="region" aria-label="赠送确认单">
            <div className="ngp-ov-head">
              <div>
                <div className="ngp-ov-title">{pendingPlan.title}</div>
                <div className="ngp-ov-sub">
                  房间 {pendingPlan.targetRoomId}
                  {pendingPlan.accountLabel ? ` · ${pendingPlan.accountLabel}` : ''}
                  {!planExpired ? ` · ${planSecondsLeft}s 内有效` : ' · 已过期'}
                </div>
              </div>
              <button type="button" className="icon-btn ngp-tool-btn" aria-label="关闭确认单" onClick={retirePendingPlan}>
                <Icon name="close" />
              </button>
            </div>

            <div className="ngp-ov-details">
              <ul className="ngp-ov-rows">
                {pendingPlan.rows.map((row) => (
                  <li key={`${row.source}:${row.itemId}`} className="ngp-ov-row">
                    <span className="ngp-ov-row-name">{row.name}</span>
                    <span className="ngp-ov-row-qty">
                      ×{row.quantity}{row.repeat > 1 ? ` × ${row.repeat} 次` : ''}
                      {row.totalLabel ? ` · ${row.totalLabel}` : ''}
                    </span>
                  </li>
                ))}
              </ul>

              <div className="ngp-ov-summary">
                <div className="ngp-ov-kv">
                  <span>预计总数量</span>
                  <strong>{pendingPlan.totalQuantity} 个（{pendingPlan.totalOperations} 次请求）</strong>
                </div>
                {pendingPlan.totalCostLabel && (
                  <div className="ngp-ov-kv">
                    <span>预计消耗</span>
                    <strong className={pendingPlan.requiresPaymentAccent ? 'is-gold' : ''}>{pendingPlan.totalCostLabel}</strong>
                  </div>
                )}
                {pendingPlan.balanceBeforeLabel && (
                  <div className="ngp-ov-kv">
                    <span>余额变动</span>
                    <strong>
                      {pendingPlan.balanceBeforeLabel}
                      {pendingPlan.balanceAfterLabel ? ` → ${pendingPlan.balanceAfterLabel}` : ''}
                    </strong>
                  </div>
                )}
                {pendingPlan.excludedCount && pendingPlan.excludedCount > 0 ? (
                  <div className="ngp-ov-note">已自动跳过 {pendingPlan.excludedCount} 项不可赠道具。</div>
                ) : null}
                {pendingPlan.message && <div className="ngp-ov-note">{pendingPlan.message}</div>}
                {planExpired && <div className="ngp-ov-warn">确认单已过期，请取消后重新核对。</div>}
              </div>
            </div>

            <div className="ngp-ov-actions">
              <button type="button" className="ngp-ghost-btn" onClick={retirePendingPlan}>
                取消
              </button>
              <button
                type="button"
                className={`ngp-primary-btn ${pendingPlan.requiresPaymentAccent ? 'is-amber' : 'is-mint'}`}
                disabled={planExpired || !target?.canGift || target.roomId !== pendingPlan.targetRoomId}
                onClick={() => void handleExecutePlan(pendingPlan)}
              >
                {pendingPlan.kind === 'store' ? '确认支付并赠送' : '确认赠送'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Embedded In-Flight Execution Overlay */}
      {busy && activeOp && (
        <div className="ngp-overlay">
          <div className="ngp-overlay-card" role="status" aria-live="polite" aria-label="正在赠送">
            <div className="ngp-ov-head">
              <div>
                <div className="ngp-ov-title">正在赠送…</div>
                <div className="ngp-ov-sub">{activeOp.label} · 房间 {activeOp.roomId}</div>
              </div>
            </div>
            <p className="ngp-ov-desc">
              {activeOp.rpcTimedOut
                ? '平台回执耗时较长，正在持续同步后台状态，请勿重复操作。'
                : '已提交给平台执行，完成后将展示最终回执。'}
            </p>
            <div className="ngp-ov-actions">
              <button
                type="button"
                className="ngp-ghost-btn"
                disabled={stopping || activeOp.operationId.startsWith('pending:')}
                onClick={() => void handleStopExecution()}
              >
                {stopping ? '正在停止…' : '停止剩余'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Embedded Terminal Receipt Overlay */}
      {showReceipt && activeOp && (
        <div className="ngp-overlay">
          <div className="ngp-overlay-card" role="region" aria-label="赠送结果">
            <div className="ngp-ov-head">
              <div>
                <div className="ngp-ov-title">
                  {activeOp.result ? RESULT_HEADING[activeOp.result.status] : '赠送未确认'}
                </div>
                <div className="ngp-ov-sub">{activeOp.label} · 房间 {activeOp.roomId}</div>
              </div>
            </div>

            <div className="ngp-ov-details">
              {activeOp.result ? (
                <>
                  <div className="ngp-ov-kv">
                    <span>执行汇总</span>
                    <strong>已提交 {activeOp.result.submittedQuantity} · 已确认 {activeOp.result.confirmedQuantity}</strong>
                  </div>
                  {activeOp.result.rows.length > 0 && (
                    <ul className="ngp-ov-rows">
                      {activeOp.result.rows.map((row, idx) => (
                        <li key={`${row.itemId}-${row.repetition}-${idx}`} className="ngp-ov-row">
                          <span className="ngp-ov-row-name">{row.name} ×{row.quantity}</span>
                          <span className={`ngp-ov-row-status is-${row.status}`}>
                            {ROW_STATUS_LABEL[row.status]}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {activeOp.result.message && <div className="ngp-ov-note">{activeOp.result.message}</div>}
                </>
              ) : null}

              {activeOp.error && (
                <div className="ngp-ov-warn">
                  <ErrorText error={activeOp.errorDetail ?? activeOp.error} message={activeOp.error} />
                </div>
              )}

              {(hasUnknownRow || activeOp.status === 'waiting-user' || (!activeOp.result && activeOp.error)) && (
                <div className="ngp-ov-warn">
                  部分结果尚未确认，请在官方直播间与背包中核对，系统不会自动重送。
                </div>
              )}
            </div>

            <div className="ngp-ov-actions">
              <button
                type="button"
                className="ngp-primary-btn is-chalk"
                onClick={() => giftSessionStore.dismissReceipt()}
              >
                知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Embedded Plugin Extension Drawer (⚡ 扩展) */}
      {extDrawerOpen && !busy && !pendingPlan && !showReceipt && (
        <div className="ngp-overlay">
          <div className="ngp-overlay-card" role="region" aria-label="礼物插件扩展">
            <div className="ngp-ov-head">
              <div className="ngp-ext-head">
                <span className="ngp-ext-tag">插件扩展</span>
                <span className="ngp-ov-title">批量与高级送礼</span>
              </div>
              <button type="button" className="icon-btn ngp-tool-btn" aria-label="关闭插件扩展" onClick={() => setExtDrawerOpen(false)}>
                <Icon name="close" />
              </button>
            </div>
            <p className="ngp-ov-desc">
              常规送礼在原生面板直接完成；批量清仓与定时任务由已安装插件提供。
            </p>
            <div className="ngp-ext-list">
              {extensionGroups.map((group) => (
                <div key={group.key} className="ngp-ext-group">
                  {group.actions.map((action) => (
                    <div key={action.id} className="ngp-ext-card">
                      <div className="ngp-ext-card-title">{action.title}</div>
                      <div className="ngp-ext-card-desc">{action.description}</div>
                      <button
                        type="button"
                        className={`ngp-ext-card-btn${action.kind === 'preview-request' ? ' is-mint' : ''}`}
                        disabled={action.kind === 'preview-request' && (action.disabled || !target?.canGift || previewLoading)}
                        onClick={() => handleExtensionAction(action)}
                      >
                        {action.buttonLabel}
                      </button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}
