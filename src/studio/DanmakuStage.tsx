/**
 * Danmaku over the picture, with a menu on the one under the pointer.
 *
 * Motion, measuring and lanes live in `ScrollingLayer` (shared with the PiP window); this
 * file adds what only the main stage has: settings, merged counts and the hover menu.
 *
 * Hover stops the message under the pointer where it is and opens a small menu beneath
 * the pointer, the way it does on Douyu, unless `danmaku.hoverPause` is off. Moving off
 * both the message and its menu lets it carry on from where it stopped.
 *
 * The layer itself never takes the pointer; only the moving text does (when hover pause
 * is enabled), so the picture underneath still gets clicks everywhere else.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ErrorDetailsButton, ErrorText } from '../ui/ErrorDetails'
import type { DisplayError } from '../core/errorDetails'
import { useAnimationFrame } from '../app/hooks'
import { useSession, useSessionSelector } from '../app/SessionContext'
import { AREA_FRACTION } from '../core/danmakuLanes'
import { danmakuLaneHeight } from '../core/danmakuProcessing'
import type { DanmakuMessage } from '../core/danmakuTimeline'
import { useComposer } from './composer'
import { usePlatformComposer } from './platformComposerContext'
import { bilibiliReplyTargetFor, canRepeatBilibiliMessage } from './platformChatSupport'
import { useDanmakuActions } from './danmakuActions'
import {
  useDanmakuLaunch,
  type LaunchFailureNotice,
  type QuickLaunchRequest,
  type ScreenBox,
} from './danmakuLaunch'
import { ScrollingLayer, type LayerEntry, type LayerItem } from './danmakuLayer'
import { canAnimateElement } from './motion'
import { isReadOnlyDanmakuPlatform, isReadOnlyDanmakuRoom } from '../../server/danmaku/types'
import { fillBilibiliMessage } from './BilibiliMessage'
import { RELEASE_DANMAKU_HOVER_EVENT } from '../ui/floatingWindow'
import {
  isMovingAwayFromMenu,
  isPointInRect,
  isPointInSafeCorridor,
  shouldMenuFollowPointerX,
  type AimPoint,
  type AimRect,
  type MenuPlacement,
} from './danmakuMenuAim'

type ActiveItem = LayerItem<DanmakuMessage>

/** `x` is the pointer, where the menu wants to start; a layout effect keeps it inside. */
interface Menu { item: ActiveItem; x: number; top: number; placement: MenuPlacement }

/** Grace period for crossing the gap between a message and its menu (or leaving the menu). */
const LEAVE_DELAY_MS = 220
/** Short release delay once the pointer exits the safe aiming triangle away from the menu. */
const CORRIDOR_EXIT_DELAY_MS = 120
/** If the pointer pauses inside the safe triangle without reaching the menu, release or hand off. */
const AIM_STALL_MS = 300
/** Upper bound on continuous safe-triangle protection so jitter inside the corridor never traps the menu. */
const AIM_MAX_MS = 900
const MENU_HEIGHT = 36
/** The menu starts a little left of the pointer, so the pointer lands on its first entries. */
const MENU_POINTER_INSET = 24
const MENU_MARGIN = 8
const OFF_MODE_POP_FADE_MS = 580
const BOOMERANG_FLIGHT_MS = 420
const LAUNCH_RECORD_TTL_MS = 25_000
/** Soft cap on concurrent scrolling DOM bullets in default mode (self-sent launches bypass). */
export const DEFAULT_MAX_ACTIVE_DANMAKU = 96
/** Soft cap on concurrent scrolling DOM bullets in extreme performance mode (self-sent launches bypass). */
export const PERF_MODE_MAX_ACTIVE_DANMAKU = 48

interface ActiveQuickLaunch {
  launchId: string
  request: QuickLaunchRequest
  itemId: string
  createdAt: number
  fallbackPoint: { x: number; y: number }
  fadeGhost: {
    node: HTMLElement
    anim: Animation | null
    timer: ReturnType<typeof setTimeout> | null
  } | null
}

interface ActiveBoomerangGhost {
  platform: QuickLaunchRequest['platform']
  node: HTMLElement
  anim: Animation | null
  timer: ReturnType<typeof setTimeout> | null
  finish: () => void
}

/** The "×N" a merged duplicate carries, or nothing for a single message. */
function countLabel(message: DanmakuMessage): string {
  return message.duplicateCount && message.duplicateCount > 1 ? `×${message.duplicateCount}` : ''
}

export function DanmakuStage({ onReply }: { onReply: () => void }): React.ReactNode {
  const session = useSession()
  const { danmaku, verticalGapPx, danmakuRoom, performanceMode } = useSessionSelector(
    (snapshot) => ({
      danmaku: snapshot.settings.danmaku,
      verticalGapPx: snapshot.danmakuPreferences.verticalGapPx,
      danmakuRoom: snapshot.danmaku.room,
      performanceMode: snapshot.settings.performanceMode,
    }),
    (a, b) =>
      a.danmaku === b.danmaku
      && a.verticalGapPx === b.verticalGapPx
      && a.danmakuRoom === b.danmakuRoom
      && a.performanceMode === b.performanceMode,
  )
  const composer = useComposer()
  const platformComposer = usePlatformComposer()
  const actions = useDanmakuActions()
  const launch = useDanmakuLaunch()
  const [note, setNote] = useState<string | DisplayError | null>(null)
  const noteRevision = useRef(0)
  const gapRef = useRef(verticalGapPx)
  gapRef.current = verticalGapPx

  const hostRef = useRef<HTMLDivElement | null>(null)
  const launchHostRef = useRef<HTMLDivElement | null>(null)
  const layerRef = useRef<ScrollingLayer<DanmakuMessage> | null>(null)
  const activeLaunchesRef = useRef<Map<string, ActiveQuickLaunch>>(new Map())
  const activeBoomerangsRef = useRef<Set<ActiveBoomerangGhost>>(new Set())
  const sizeRef = useRef({ width: 0, height: 0 })
  const needsMeasureRef = useRef(false)
  const settingsRef = useRef(danmaku)
  settingsRef.current = danmaku
  const perfModeRef = useRef(performanceMode)
  perfModeRef.current = performanceMode
  const documentHiddenRef = useRef(typeof document !== 'undefined' && document.hidden)
  const [menu, setMenu] = useState<Menu | null>(null)
  const menuRef = useRef<Menu | null>(null)
  menuRef.current = menu
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const menuNode = useRef<HTMLDivElement | null>(null)
  const lastHeldPointerRef = useRef<AimPoint | null>(null)
  const aimStateRef = useRef<{ anchor: AimPoint; lastPoint: AimPoint; startedAt: number } | null>(null)
  const pendingHoverRef = useRef<{ item: ActiveItem; clientX: number; clientY: number } | null>(null)
  const inMenuRef = useRef(false)

  const readMenuRect = (): AimRect | null => {
    const node = menuNode.current
    if (!node) return null
    const rect = node.getBoundingClientRect()
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
  }

  const layoutFor = useCallback(() => {
    const settings = settingsRef.current
    const { width, height } = sizeRef.current
    const laneHeight = danmakuLaneHeight(settings.fontSize, gapRef.current)
    const customLines = settings.maxLines > 0
    const areaHeight = Math.max(laneHeight, customLines ? height : height * AREA_FRACTION[settings.area])
    return {
      laneHeight,
      areaHeight,
      ...(customLines ? { maxLanes: settings.maxLines } : {}),
      maxActiveItems: perfModeRef.current ? PERF_MODE_MAX_ACTIVE_DANMAKU : DEFAULT_MAX_ACTIVE_DANMAKU,
      width,
      speed: settings.speed,
    }
  }, [])

  const cancelLeave = useCallback((): void => {
    if (leaveTimer.current !== null) clearTimeout(leaveTimer.current)
    leaveTimer.current = null
  }, [])

  const clearAim = useCallback((): void => {
    aimStateRef.current = null
    pendingHoverRef.current = null
  }, [])

  /** Let the held message move again, from where it stopped. */
  const release = useCallback(() => {
    noteRevision.current++
    cancelLeave()
    clearAim()
    lastHeldPointerRef.current = null
    inMenuRef.current = false
    const held = menuRef.current?.item
    if (held?.held) {
      layerRef.current?.resume(held)
      held.node.classList.remove('is-held')
    }
    for (const item of layerRef.current?.items ?? []) {
      if (!item.held) continue
      layerRef.current?.resume(item)
      item.node.classList.remove('is-held')
    }
    menuRef.current = null
    setMenu(null)
    setNote(null)
  }, [cancelLeave, clearAim])

  const holdItem = useCallback((item: ActiveItem, clientX: number, clientY: number): void => {
    release()
    layerRef.current?.hold(item)
    // On top, so later messages in the same lane pass beneath it instead of taking the pointer.
    item.node.classList.add('is-held')
    const { height } = sizeRef.current
    const lane = danmakuLaneHeight(settingsRef.current.fontSize, gapRef.current)
    const below = item.top + lane + 2
    const placedAbove = below + MENU_HEIGHT > height - MENU_MARGIN
    const nextMenu: Menu = {
      item,
      x: clientX - (hostRef.current?.getBoundingClientRect().left ?? 0),
      top: placedAbove ? Math.max(MENU_MARGIN, item.top - MENU_HEIGHT - 4) : below,
      placement: placedAbove ? 'above' : 'below',
    }
    lastHeldPointerRef.current = { x: clientX, y: clientY }
    menuRef.current = nextMenu
    setNote(null)
    setMenu(nextMenu)
  }, [release])

  const scheduleLeave = useCallback((delayMs = LEAVE_DELAY_MS, handoffPending = false): void => {
    cancelLeave()
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = null
      if (handoffPending) {
        const pending = pendingHoverRef.current
        const aim = aimStateRef.current
        clearAim()
        if (pending && !pending.item.done && pending.item.node.isConnected) {
          const checkPoint = aim?.lastPoint ?? { x: pending.clientX, y: pending.clientY }
          const hit = typeof document.elementFromPoint === 'function'
            ? document.elementFromPoint(checkPoint.x, checkPoint.y)?.closest('.danmaku-item')
            : pending.item.node
          const under = hit ? layerRef.current?.itemFor(hit) : undefined
          if (under && under !== menuRef.current?.item) {
            holdItem(under, checkPoint.x, checkPoint.y)
            return
          }
        }
      }
      release()
    }, delayMs)
  }, [cancelLeave, clearAim, holdItem, release])

  const clearFadeGhost = useCallback((entry: ActiveQuickLaunch): void => {
    const ghost = entry.fadeGhost
    if (!ghost) return
    entry.fadeGhost = null
    if (ghost.timer !== null) clearTimeout(ghost.timer)
    try { ghost.anim?.cancel() } catch { /* Ignore finished animations. */ }
    ghost.node.remove()
  }, [])

  const clearAllLaunchGhosts = useCallback((): void => {
    for (const entry of activeLaunchesRef.current.values()) {
      clearFadeGhost(entry)
    }
    activeLaunchesRef.current.clear()
    for (const ghost of [...activeBoomerangsRef.current]) {
      activeBoomerangsRef.current.delete(ghost)
      if (ghost.timer !== null) clearTimeout(ghost.timer)
      try { ghost.anim?.cancel() } catch { /* Ignore finished animations. */ }
      ghost.node.remove()
    }
  }, [clearFadeGhost])

  const pruneActiveLaunches = useCallback((): void => {
    const now = Date.now()
    for (const [id, entry] of activeLaunchesRef.current) {
      if (now - entry.createdAt > LAUNCH_RECORD_TTL_MS && !entry.fadeGhost) {
        activeLaunchesRef.current.delete(id)
      }
    }
  }, [])

  const flush = useCallback(() => {
    noteRevision.current++
    layerRef.current?.clear()
    cancelLeave()
    clearAim()
    lastHeldPointerRef.current = null
    inMenuRef.current = false
    menuRef.current = null
    setMenu(null)
  }, [cancelLeave, clearAim])

  const syncHostSize = useCallback((nowMs: number): void => {
    const host = hostRef.current
    if (!host) return
    const width = host.clientWidth
    const height = host.clientHeight
    if (layerRef.current && sizeRef.current.width === width && sizeRef.current.height === height) return
    sizeRef.current = { width, height }
    layerRef.current?.setLayout(layoutFor(), nowMs)
  }, [layoutFor])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const measure = (): void => { syncHostSize(performance.now()) }
    const markTransition = (): void => {
      measure()
      needsMeasureRef.current = true
    }
    measure()
    layerRef.current ??= new ScrollingLayer(host, layoutFor())
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(host)
    document.addEventListener('fullscreenchange', markTransition)
    window.addEventListener('resize', markTransition)
    return () => {
      observer?.disconnect()
      document.removeEventListener('fullscreenchange', markTransition)
      window.removeEventListener('resize', markTransition)
    }
  }, [layoutFor, syncHostSize])

  useEffect(() => { layerRef.current?.setLayout(layoutFor(), performance.now()) },
    [danmaku.fontSize, danmaku.area, danmaku.maxLines, danmaku.speed, verticalGapPx, performanceMode, layoutFor])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const syncVisibility = (): void => {
      const hidden = document.hidden
      const wasHidden = documentHiddenRef.current
      documentHiddenRef.current = hidden
      if (wasHidden && !hidden) {
        // Flush any timeline backlog accumulated while Chromium suspended RAF in the background
        // so chat history stays current without bursting stale bullets onto the restored screen.
        const backlog = session.drainDanmaku()
        if (launch && backlog.length > 0) {
          for (const message of backlog) {
            if (message.system || message.gift || message.huyaGift || message.bilibiliGift || message.douyin?.gift) continue
            const pendingLaunch = launch.consumePendingLaunchForMessage(message.id)
            if (!pendingLaunch) launch.matchAndConsumeEchoDedup(message)
          }
        }
        layerRef.current?.sweep(performance.now())
      }
    }
    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)
    return () => document.removeEventListener('visibilitychange', syncVisibility)
  }, [launch, session])

  // "合并计数" raises the count of a message already on screen; follow it there, and upgrade optimistic Bilibili echoes.
  useEffect(() => session.subscribeChat(() => {
    const layer = layerRef.current
    if (!layer || layer.items.length === 0) return
    let onScreen: Map<string, ActiveItem> | null = null
    let onScreenBilibili: Map<string, ActiveItem> | null = null
    for (const item of layer.items) {
      if (item.data.duplicateGroupId) {
        onScreen ??= new Map()
        onScreen.set(item.data.duplicateGroupId, item)
      }
      if (item.data.platform === 'bilibili' && item.data.bilibiliDmid) {
        onScreenBilibili ??= new Map()
        onScreenBilibili.set(item.data.bilibiliDmid, item)
      }
    }
    if (!onScreen && !onScreenBilibili) return
    const history = session.chatHistory()
    const toRefit = new Set<ActiveItem>()
    for (let i = history.length - 1, seen = 0; i >= 0 && seen < 300; i--, seen++) {
      if ((onScreen?.size ?? 0) === 0 && (onScreenBilibili?.size ?? 0) === 0) break
      const latest = history[i]!
      const biliItem = latest.bilibiliDmid && onScreenBilibili ? onScreenBilibili.get(latest.bilibiliDmid) : undefined
      if (biliItem && biliItem.data !== latest) {
        const hadEmotes = biliItem.data.emotes?.length ?? 0
        const nextEmotes = latest.emotes?.length ?? 0
        const hadSelf = biliItem.node.classList.contains('is-self')
        const nextSelf = Boolean(latest.selfSent)
        biliItem.data = latest
        let needsRefit = false
        if (nextEmotes > hadEmotes) {
          const existingBadge = biliItem.node.querySelector('.danmaku-count')
          biliItem.node.replaceChildren()
          fillBilibiliMessage(biliItem.node, latest.text, latest)
          if (existingBadge) biliItem.node.appendChild(existingBadge)
          needsRefit = true
        }
        if (hadSelf !== nextSelf) {
          biliItem.node.classList.toggle('is-self', nextSelf)
          needsRefit = true
        }
        if (needsRefit) toRefit.add(biliItem)
        onScreenBilibili?.delete(latest.bilibiliDmid!)
      }
      const item = latest.duplicateGroupId && onScreen ? onScreen.get(latest.duplicateGroupId) : undefined
      if (!item || item.data.duplicateCount === latest.duplicateCount) continue
      item.data = latest
      const badge = item.node.querySelector('.danmaku-count')
      if (badge) badge.textContent = countLabel(latest)
      toRefit.add(item)
      onScreen?.delete(latest.duplicateGroupId!)
    }
    if (toRefit.size > 0) layer.refitBatch([...toRefit])
  }), [session])
  const buildBulletNode = useCallback((message: DanmakuMessage): HTMLElement => {
    const settings = settingsRef.current
    const node = document.createElement('span')
    node.className = message.selfSent ? 'danmaku-item is-self' : 'danmaku-item'
    if (message.platform === 'bilibili') fillBilibiliMessage(node, message.text, message)
    else node.textContent = message.douyin?.emoji?.fallback || message.text
    if (message.duplicateGroupId) {
      const badge = document.createElement('span')
      badge.className = 'danmaku-count'
      badge.textContent = countLabel(message)
      node.appendChild(badge)
    }
    node.style.fontSize = `${settings.fontSize}px`
    node.style.opacity = String(settings.opacity)
    if (message.color) node.style.color = message.color
    return node
  }, [])

  const entryFor = useCallback((message: DanmakuMessage, extra?: Pick<LayerEntry<DanmakuMessage>, 'launch' | 'forceLane'>): LayerEntry<DanmakuMessage> => {
    const settings = settingsRef.current
    return {
      data: message,
      text: message.text,
      fontSize: settings.fontSize,
      build: () => buildBulletNode(message),
      ...extra,
    }
  }, [buildBulletNode])

  const stagePointFromScreenBox = useCallback((box: ScreenBox | null, fallback?: { x: number; y: number }): { x: number; y: number } => {
    const host = hostRef.current
    const { width, height } = sizeRef.current
    if (box && host) {
      const hostRect = host.getBoundingClientRect()
      if (hostRect.width > 0 || hostRect.height > 0) {
        return {
          x: Math.max(12, Math.min(Math.max(12, width - 48), box.left - hostRect.left)),
          y: Math.max(8, Math.min(Math.max(8, height - 32), box.top - hostRect.top)),
        }
      }
    }
    return fallback ?? {
      x: Math.max(16, (width || 800) - 220),
      y: Math.max(16, (height || 450) - 110),
    }
  }, [])

  const upgradeItemInPlace = useCallback((item: ActiveItem, nextMessage: DanmakuMessage): void => {
    const previous = item.data
    const hadSelf = item.node.classList.contains('is-self')
    const nextSelf = Boolean(nextMessage.selfSent)
    item.data = nextMessage
    item.node.style.color = nextMessage.color || ''
    let needsRefit = false
    if (nextMessage.platform === 'bilibili') {
      const hadEmotes = previous.emotes?.length ?? 0
      const nextEmotes = nextMessage.emotes?.length ?? 0
      if (nextEmotes !== hadEmotes || previous.text !== nextMessage.text) {
        const existingBadge = item.node.querySelector('.danmaku-count')
        item.node.replaceChildren()
        fillBilibiliMessage(item.node, nextMessage.text, nextMessage)
        if (existingBadge) item.node.appendChild(existingBadge)
        needsRefit = true
      }
    } else {
      const prevText = previous.douyin?.emoji?.fallback || previous.text
      const nextText = nextMessage.douyin?.emoji?.fallback || nextMessage.text
      if (prevText !== nextText) {
        const existingBadge = item.node.querySelector('.danmaku-count')
        item.node.textContent = nextText
        if (existingBadge) item.node.appendChild(existingBadge)
        needsRefit = true
      }
    }
    if (hadSelf !== nextSelf) {
      item.node.classList.toggle('is-self', nextSelf)
      needsRefit = true
    }
    if (needsRefit) layerRef.current?.refit(item)
    if (menuRef.current?.item === item) {
      setMenu((current) => current && current.item === item ? { ...current } : current)
    }
  }, [])

  const syntheticMessageForLaunch = useCallback((request: QuickLaunchRequest): DanmakuMessage => ({
    id: request.boundMessageId ?? request.launchId,
    text: request.text,
    user: request.user,
    color: request.color || '#ffffff',
    platform: request.platform,
    selfSent: true,
    ...(request.emotes ? { emotes: request.emotes } : {}),
    ...(request.emoteKind ? { bilibiliEmoteKind: request.emoteKind } : {}),
    room: request.room,
    scheduleTime: 0,
    receivedAt: Date.now(),
  }), [])

  const playOffModeLaunchFade = useCallback((request: QuickLaunchRequest, message: DanmakuMessage): void => {
    pruneActiveLaunches()
    const origin = stagePointFromScreenBox(request.originRect)
    const peakX = Math.max(16, origin.x - 18)
    const peakY = Math.max(14, origin.y - 96)
    const record: ActiveQuickLaunch = {
      launchId: request.launchId,
      request,
      itemId: message.id,
      createdAt: Date.now(),
      fallbackPoint: { x: peakX, y: peakY },
      fadeGhost: null,
    }
    activeLaunchesRef.current.set(request.launchId, record)

    const launchHost = launchHostRef.current
    if (!launchHost) return
    const node = buildBulletNode(message)
    node.classList.add('is-quick-fade')
    node.style.transform = `translate3d(${origin.x}px, ${origin.y}px, 0) scale(0.86)`
    launchHost.appendChild(node)

    if (!canAnimateElement(node)) {
      node.remove()
      return
    }
    const anim = node.animate(
      [
        { transform: `translate3d(${origin.x}px, ${origin.y}px, 0) scale(0.86)`, opacity: 0.92, offset: 0 },
        { transform: `translate3d(${peakX}px, ${peakY + 14}px, 0) scale(1.03)`, opacity: 1, offset: 0.55 },
        { transform: `translate3d(${peakX - 8}px, ${peakY}px, 0) scale(0.98)`, opacity: 0, offset: 1 },
      ],
      { duration: OFF_MODE_POP_FADE_MS, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)', fill: 'forwards' },
    )
    const cleanup = (): void => {
      if (record.fadeGhost?.node !== node) return
      clearFadeGhost(record)
    }
    const timer = setTimeout(cleanup, OFF_MODE_POP_FADE_MS + 60)
    record.fadeGhost = { node, anim, timer }
    anim.onfinish = cleanup
    anim.oncancel = cleanup
  }, [buildBulletNode, clearFadeGhost, pruneActiveLaunches, stagePointFromScreenBox])

  const launchIntoScrollingLayer = useCallback((request: QuickLaunchRequest, message: DanmakuMessage, nowMs: number): boolean => {
    pruneActiveLaunches()
    const layer = layerRef.current
    if (!layer) return false
    if (needsMeasureRef.current || sizeRef.current.width <= 0 || sizeRef.current.height <= 0) {
      needsMeasureRef.current = false
      syncHostSize(nowMs)
    }
    const origin = stagePointFromScreenBox(request.originRect)
    const spawned = layer.spawn([
      entryFor(message, {
        launch: { launchId: request.launchId, originX: origin.x, originY: origin.y },
        forceLane: true,
      }),
    ], nowMs)
    const placed = spawned[0]
    if (!placed) return false
    session.markOverlaySpawned(placed.data.id)
    activeLaunchesRef.current.set(request.launchId, {
      launchId: request.launchId,
      request,
      itemId: placed.data.id,
      createdAt: Date.now(),
      fallbackPoint: { x: placed.from, y: placed.top },
      fadeGhost: null,
    })
    return true
  }, [entryFor, pruneActiveLaunches, session, stagePointFromScreenBox, syncHostSize])

  const handleBeginLaunch = useCallback((request: QuickLaunchRequest): void => {
    const queued = request.boundMessageId ? session.consumeImmediateOverlay(request.boundMessageId) : null
    const message = queued ?? syntheticMessageForLaunch(request)
    if (documentHiddenRef.current) {
      // No optimistic bullet was mounted on screen while hidden; release echo dedup so a real
      // server echo arriving after returning visible is never swallowed.
      launch?.markLaunchReconciled(request.launchId)
      return
    }
    if (settingsRef.current.enabled) {
      const ok = launchIntoScrollingLayer(request, message, performance.now())
      if (!ok) playOffModeLaunchFade(request, message)
    } else {
      playOffModeLaunchFade(request, message)
    }
  }, [launch, launchIntoScrollingLayer, playOffModeLaunchFade, session, syntheticMessageForLaunch])

  const handleFailLaunch = useCallback((failure: LaunchFailureNotice, onLanded: () => void): void => {
    const record = activeLaunchesRef.current.get(failure.launchId)
    activeLaunchesRef.current.delete(failure.launchId)

    const host = hostRef.current
    const hostRect = host?.getBoundingClientRect() ?? null
    const layer = layerRef.current
    let startPoint: { x: number; y: number } | null = null
    let ghostMessage: DanmakuMessage | null = null

    if (layer) {
      const flying = layer.items.find(item =>
        item.launchId === failure.launchId || (record !== undefined && item.data.id === record.itemId),
      )
      if (flying) {
        ghostMessage = flying.data
        if (hostRect && (hostRect.width > 0 || hostRect.height > 0)) {
          const rect = flying.node.getBoundingClientRect()
          if (rect.width > 0 || rect.height > 0) {
            startPoint = { x: rect.left - hostRect.left, y: rect.top - hostRect.top }
          }
        }
        if (menuRef.current?.item === flying) release()
        layer.remove(item => item === flying)
      }
    }

    if (record?.fadeGhost) {
      if (!startPoint && hostRect && (hostRect.width > 0 || hostRect.height > 0)) {
        const rect = record.fadeGhost.node.getBoundingClientRect()
        if (rect.width > 0 || rect.height > 0) {
          startPoint = { x: rect.left - hostRect.left, y: rect.top - hostRect.top }
        }
      }
      clearFadeGhost(record)
    }

    if (!startPoint) {
      startPoint = record?.fallbackPoint ?? {
        x: Math.max(24, (sizeRef.current.width || 800) - 180),
        y: 24,
      }
    }
    if (!ghostMessage && record) {
      ghostMessage = syntheticMessageForLaunch(record.request)
    }

    const targetBox = launch?.prepareQuickBarForReturn(failure) ?? null
    const targetPoint = stagePointFromScreenBox(targetBox)
    const launchHost = launchHostRef.current
    if (!launchHost || !ghostMessage) {
      onLanded()
      return
    }

    const node = buildBulletNode(ghostMessage)
    node.classList.add('is-boomerang')
    node.style.transform = `translate3d(${startPoint.x}px, ${startPoint.y}px, 0) scale(1)`
    launchHost.appendChild(node)

    if (!canAnimateElement(node)) {
      node.remove()
      onLanded()
      return
    }

    const midX = Math.max(12, Math.max(startPoint.x, targetPoint.x) + 14)
    const midY = Math.max(8, (startPoint.y + targetPoint.y) / 2 - 22)
    let finished = false
    const entry: ActiveBoomerangGhost = {
      platform: failure.platform,
      node,
      anim: null,
      timer: null,
      finish: () => {
        if (finished) return
        finished = true
        activeBoomerangsRef.current.delete(entry)
        if (entry.timer !== null) clearTimeout(entry.timer)
        node.remove()
        onLanded()
      },
    }
    const anim = node.animate(
      [
        { transform: `translate3d(${startPoint.x}px, ${startPoint.y}px, 0) scale(1.03)`, opacity: 1, offset: 0 },
        { transform: `translate3d(${midX}px, ${midY}px, 0) scale(0.95)`, opacity: 0.96, offset: 0.48 },
        { transform: `translate3d(${targetPoint.x}px, ${targetPoint.y}px, 0) scale(0.78)`, opacity: 0.25, offset: 1 },
      ],
      { duration: BOOMERANG_FLIGHT_MS, easing: 'cubic-bezier(0.32, 0.05, 0.2, 1)', fill: 'forwards' },
    )
    entry.anim = anim
    entry.timer = setTimeout(entry.finish, BOOMERANG_FLIGHT_MS + 60)
    activeBoomerangsRef.current.add(entry)
    anim.onfinish = entry.finish
    anim.oncancel = entry.finish
  }, [buildBulletNode, clearFadeGhost, launch, release, stagePointFromScreenBox, syntheticMessageForLaunch])

  const handleCancelLaunch = useCallback((launchId: string): void => {
    const record = activeLaunchesRef.current.get(launchId)
    if (record) {
      clearFadeGhost(record)
      activeLaunchesRef.current.delete(launchId)
    }
    const layer = layerRef.current
    if (layer) {
      const flying = layer.items.find(item => item.launchId === launchId || (record !== undefined && item.data.id === record.itemId))
      if (flying) {
        if (menuRef.current?.item === flying) release()
        layer.remove(item => item === flying)
      }
    }
  }, [clearFadeGhost, release])

  const handleCancelPlatformLaunches = useCallback((platform: QuickLaunchRequest['platform']): void => {
    const layer = layerRef.current
    for (const [launchId, record] of [...activeLaunchesRef.current]) {
      if (record.request.platform !== platform) continue
      clearFadeGhost(record)
      activeLaunchesRef.current.delete(launchId)
      if (layer) {
        const flying = layer.items.find(item => item.launchId === launchId || item.data.id === record.itemId)
        if (flying) {
          if (menuRef.current?.item === flying) release()
          layer.remove(item => item === flying)
        }
      }
    }
    for (const ghost of [...activeBoomerangsRef.current]) {
      if (ghost.platform !== platform) continue
      activeBoomerangsRef.current.delete(ghost)
      if (ghost.timer !== null) clearTimeout(ghost.timer)
      try { ghost.anim?.cancel() } catch { /* Ignore finished animations. */ }
      ghost.node.remove()
    }
  }, [clearFadeGhost, release])

  useEffect(() => {
    if (!launch) return
    return launch.registerStage({
      onBeginLaunch: handleBeginLaunch,
      onFailLaunch: handleFailLaunch,
      onCancelLaunch: handleCancelLaunch,
      onCancelPlatformLaunches: handleCancelPlatformLaunches,
      onClearRoom: clearAllLaunchGhosts,
    })
  }, [launch, handleBeginLaunch, handleFailLaunch, handleCancelLaunch, handleCancelPlatformLaunches, clearAllLaunchGhosts])

  useEffect(() => session.subscribeDanmakuOverlayEvents((event) => {
    const layer = layerRef.current
    if (!layer) return
    if (event.kind === 'retract') {
      for (const [launchId, record] of activeLaunchesRef.current) {
        if (record.itemId === event.id) {
          clearFadeGhost(record)
          activeLaunchesRef.current.delete(launchId)
        }
      }
      if (menuRef.current?.item.data.id === event.id) release()
      layer.remove((item) => item.data.id === event.id)
      return
    }
    const target = layer.items.find((item) => item.data.id === event.id)
    if (!target) return
    if (target.launchId && launch) {
      launch.markLaunchReconciled(target.launchId)
      upgradeItemInPlace(target, event.message)
      return
    }
    if (event.message.platform === 'douyin' && event.message.selfSent && launch) {
      const dedup = launch.matchAndConsumeEchoDedup(event.message)
      if (dedup) {
        const optimistic = layer.items.find(item => item.launchId === dedup.launchId)
        if (optimistic && optimistic !== target) {
          upgradeItemInPlace(optimistic, event.message)
          if (menuRef.current?.item === target) release()
          layer.remove(item => item === target)
          return
        }
        if (!optimistic && target.launchId !== dedup.launchId) {
          if (menuRef.current?.item === target) release()
          layer.remove(item => item === target)
          return
        }
      }
    }
    upgradeItemInPlace(target, event.message)
  }), [session, release, launch, clearFadeGhost, upgradeItemInPlace])
  useEffect(() => { if (!danmaku.enabled) flush() }, [danmaku.enabled, flush])
  useEffect(() => { if (!danmaku.hoverPause) release() }, [danmaku.hoverPause, release])
  useEffect(() => { flush(); clearAllLaunchGhosts() }, [danmakuRoom, flush, clearAllLaunchGhosts])
  useEffect(() => () => { flush(); clearAllLaunchGhosts() }, [flush, clearAllLaunchGhosts])
  useEffect(() => {
    window.addEventListener(RELEASE_DANMAKU_HOVER_EVENT, release)
    return () => window.removeEventListener(RELEASE_DANMAKU_HOVER_EVENT, release)
  }, [release])

  useAnimationFrame((nowMs) => {
    // Draining continues with the overlay off: the chat list reads the same releases.
    const released = session.drainDanmaku()
    const layer = layerRef.current
    const scrolling = released.filter((message) => !message.system && !message.gift && !message.huyaGift && !message.bilibiliGift && !message.douyin?.gift)

    if (!settingsRef.current.enabled) {
      // Even with scrolling danmaku disabled, consume any pending bound quick-launch to play its short upward pop-fade.
      if (launch && scrolling.length > 0) {
        for (const message of scrolling) {
          const pendingLaunch = launch.consumePendingLaunchForMessage(message.id)
          if (pendingLaunch) playOffModeLaunchFade(pendingLaunch, message)
          else launch.matchAndConsumeEchoDedup(message)
        }
      }
      return
    }

    if (!layer) return
    // While the window is minimized or hidden, keep draining the session queue so chat history
    // stays current and never piles up, but skip DOM bullet creation & layout measurement.
    if (documentHiddenRef.current) {
      if (launch && scrolling.length > 0) {
        for (const message of scrolling) {
          const pendingLaunch = launch.consumePendingLaunchForMessage(message.id)
          if (!pendingLaunch) launch.matchAndConsumeEchoDedup(message)
        }
      }
      layer.sweep(nowMs)
      return
    }
    if (needsMeasureRef.current || (scrolling.length > 0 && (sizeRef.current.width <= 0 || sizeRef.current.height <= 0))) {
      needsMeasureRef.current = false
      syncHostSize(nowMs)
    }

    if (scrolling.length > 0) {
      const toSpawn: LayerEntry<DanmakuMessage>[] = []
      for (const message of scrolling) {
        if (launch) {
          const pendingLaunch = launch.consumePendingLaunchForMessage(message.id)
          if (pendingLaunch) {
            const launched = launchIntoScrollingLayer(pendingLaunch, message, nowMs)
            if (!launched) playOffModeLaunchFade(pendingLaunch, message)
            continue
          }
          const dedup = launch.matchAndConsumeEchoDedup(message)
          if (dedup) {
            const optimistic = layer.items.find(item => item.launchId === dedup.launchId)
            if (optimistic) upgradeItemInPlace(optimistic, message)
            continue
          }
        }
        toSpawn.push(entryFor(message, message.selfSent ? { forceLane: true } : undefined))
      }
      if (toSpawn.length > 0) {
        const spawned = layer.spawn(toSpawn, nowMs)
        for (const item of spawned) {
          session.markOverlaySpawned(item.data.id)
        }
      }
    }
    layer.sweep(nowMs)
  }, true, () => (!settingsRef.current.enabled || documentHiddenRef.current ? 33 : 16))

  const itemAt = (target: EventTarget | null): ActiveItem | undefined => {
    const node = target instanceof Element ? target.closest('.danmaku-item') : null
    return node ? layerRef.current?.itemFor(node) : undefined
  }

  const pointerX = (event: React.PointerEvent): number =>
    event.clientX - (hostRef.current?.getBoundingClientRect().left ?? 0)

  const onPointerOver = (event: React.PointerEvent): void => {
    if (!settingsRef.current.hoverPause) return
    if (event.buttons !== 0 || hostRef.current?.closest('[data-window-dragging]')) return
    const item = itemAt(event.target)
    if (!item) return
    const current = menuRef.current
    if (current?.item === item) {
      cancelLeave()
      clearAim()
      lastHeldPointerRef.current = { x: event.clientX, y: event.clientY }
      return
    }
    if (current && !inMenuRef.current) {
      const point: AimPoint = { x: event.clientX, y: event.clientY }
      const existingAim = aimStateRef.current
      const anchor = existingAim?.anchor ?? lastHeldPointerRef.current
      const rect = readMenuRect()
      if (anchor && isPointInSafeCorridor(anchor, point, rect, current.placement)) {
        const startedAt = existingAim?.startedAt ?? performance.now()
        const remaining = AIM_MAX_MS - (performance.now() - startedAt)
        if (remaining > 0) {
          aimStateRef.current = { anchor, lastPoint: point, startedAt }
          pendingHoverRef.current = { item, clientX: event.clientX, clientY: event.clientY }
          scheduleLeave(Math.min(AIM_STALL_MS, remaining), true)
          return
        }
      }
    }
    cancelLeave()
    holdItem(item, event.clientX, event.clientY)
  }

  // Scheme A: stay anchored while the pointer stays within the menu's horizontal bounds
  // so diagonal and L-shaped paths never chase a moving target; only follow if the user
  // deliberately slides past the menu's edges on a very long danmaku.
  const onPointerMove = (event: React.PointerEvent): void => {
    if (!settingsRef.current.hoverPause) return
    const current = menuRef.current
    if (!current) return
    const hovered = itemAt(event.target)
    if (hovered === current.item) {
      lastHeldPointerRef.current = { x: event.clientX, y: event.clientY }
      clearAim()
      if (!shouldMenuFollowPointerX(event.clientX, readMenuRect())) return
      const x = pointerX(event)
      if (Math.abs(x - current.x) >= 1) {
        const nextMenu = { ...current, x }
        menuRef.current = nextMenu
        setMenu(nextMenu)
      }
      return
    }
    if (hovered && pendingHoverRef.current?.item === hovered) {
      pendingHoverRef.current = { item: hovered, clientX: event.clientX, clientY: event.clientY }
    }
  }

  const onPointerOut = (event: React.PointerEvent): void => {
    if (!settingsRef.current.hoverPause) return
    const item = itemAt(event.target)
    if (!item) return
    // Moving between child spans inside the same danmaku (e.g. its ×N badge) does not leave it.
    if (itemAt(event.relatedTarget) === item) return
    if (pendingHoverRef.current?.item === item) {
      pendingHoverRef.current = null
      return
    }
    const current = menuRef.current
    if (current?.item !== item) return
    if (menuNode.current && event.relatedTarget instanceof Node && menuNode.current.contains(event.relatedTarget)) {
      cancelLeave()
      clearAim()
      return
    }
    const point: AimPoint = { x: event.clientX, y: event.clientY }
    const anchor = lastHeldPointerRef.current ?? point
    const rect = readMenuRect()
    if (isPointInSafeCorridor(anchor, point, rect, current.placement)) {
      aimStateRef.current = { anchor, lastPoint: point, startedAt: performance.now() }
      scheduleLeave(AIM_STALL_MS, true)
      return
    }
    clearAim()
    lastHeldPointerRef.current = null
    scheduleLeave(LEAVE_DELAY_MS)
  }

  // Track pointer movement through the safe triangle while crossing gaps or adjacent danmaku.
  useEffect(() => {
    if (!danmaku.hoverPause || !menu) return
    const onWindowPointerMove = (event: PointerEvent): void => {
      const current = menuRef.current
      const aim = aimStateRef.current
      if (!current || !aim || inMenuRef.current) return
      const point: AimPoint = { x: event.clientX, y: event.clientY }
      const rect = menuNode.current?.getBoundingClientRect() ?? null
      if (rect && isPointInRect(point, rect, 4)) {
        cancelLeave()
        return
      }
      const movingAway = isMovingAwayFromMenu(aim.lastPoint, point, current.placement)
      const inCorridor = !movingAway && isPointInSafeCorridor(aim.anchor, point, rect, current.placement)
      if (!inCorridor) {
        const pending = pendingHoverRef.current
        clearAim()
        lastHeldPointerRef.current = null
        if (pending && !pending.item.done && pending.item.node.isConnected) {
          const hit = typeof document.elementFromPoint === 'function'
            ? document.elementFromPoint(point.x, point.y)?.closest('.danmaku-item')
            : pending.item.node
          const under = hit ? layerRef.current?.itemFor(hit) : undefined
          if (under && under !== current.item) {
            holdItem(under, point.x, point.y)
            return
          }
        }
        scheduleLeave(CORRIDOR_EXIT_DELAY_MS)
        return
      }
      const moved = Math.hypot(point.x - aim.lastPoint.x, point.y - aim.lastPoint.y) >= 1
      aim.lastPoint = point
      if (moved) {
        const remaining = AIM_MAX_MS - (performance.now() - aim.startedAt)
        if (remaining > 0) {
          scheduleLeave(Math.min(AIM_STALL_MS, remaining), true)
        } else if (leaveTimer.current === null) {
          scheduleLeave(0, true)
        }
      }
    }
    window.addEventListener('pointermove', onWindowPointerMove, { passive: true })
    return () => window.removeEventListener('pointermove', onWindowPointerMove)
  }, [cancelLeave, clearAim, danmaku.hoverPause, holdItem, menu, scheduleLeave])

  // The menu's width depends on which actions this room allows; measure it to keep it inside.
  useLayoutEffect(() => {
    const node = menuNode.current
    if (!node || !menu) return
    const room = sizeRef.current.width - node.offsetWidth - MENU_MARGIN
    node.style.left = `${Math.max(MENU_MARGIN, Math.min(menu.x - MENU_POINTER_INSET, room))}px`
  }, [menu, note])

  const blockUser = (user: string): void => {
    actions.block(user)
    layerRef.current?.remove((item) => item.data.user === user)
  }

  const message = menu?.item.data
  const readOnly = isReadOnlyDanmakuPlatform(message?.platform) || isReadOnlyDanmakuRoom(danmakuRoom)
  const repeatProblem = message ? composer.repeatProblem(message.text) : null
  const canBilibiliRepeat = Boolean(platformComposer && canRepeatBilibiliMessage(danmakuRoom, message))
  const bilibiliRepeatProblem = canBilibiliRepeat && message && platformComposer ? platformComposer.repeatProblem(message.text) : null
  const bilibiliReply = platformComposer ? bilibiliReplyTargetFor(danmakuRoom, message) : null
  const uid = message?.sender?.uid

  return (
    <>
      <div className="danmaku-layer danmaku-stage" ref={hostRef} aria-hidden="true"
        data-hover-pause={danmaku.hoverPause ? 'on' : 'off'}
        data-perf-mode={performanceMode ? 'on' : undefined}
        onPointerOver={danmaku.hoverPause ? onPointerOver : undefined}
        onPointerMove={danmaku.hoverPause ? onPointerMove : undefined}
        onPointerOut={danmaku.hoverPause ? onPointerOut : undefined} />
      <div className="danmaku-layer danmaku-launch-layer" ref={launchHostRef} aria-hidden="true" />
      {danmaku.hoverPause && menu && message && (
        <div ref={menuNode} className="dm-menu" role="toolbar" aria-label={`弹幕操作：${message.text}`}
          style={{ top: menu.top }}
          onPointerEnter={() => { inMenuRef.current = true; clearAim(); cancelLeave() }}
          onPointerLeave={() => { inMenuRef.current = false; scheduleLeave(LEAVE_DELAY_MS) }}>
          <span className="dm-menu-user" title={message.user}>{message.user}</span>
          {!readOnly && <button type="button" disabled={!!repeatProblem} title={repeatProblem ?? '发送相同内容'}
            onClick={() => { void composer.repeat(message.text); release() }}>+1</button>}
          {!readOnly && repeatProblem && composer.repeatErrorDetail(message.text) && <ErrorDetailsButton error={composer.repeatErrorDetail(message.text)} />}
          {!readOnly && <button type="button" disabled={!composer.canEdit} title={composer.canEdit ? `回复 ${message.user}` : '连接弹幕并登录斗鱼后可回复'}
            onClick={() => { composer.reply(message.user, message.text); onReply(); release() }}>回复</button>}
          {canBilibiliRepeat && platformComposer && <button type="button" disabled={!!bilibiliRepeatProblem} title={bilibiliRepeatProblem ?? '发送相同内容'}
            onClick={() => { void platformComposer.repeat(message.text); release() }}>+1</button>}
          {platformComposer && bilibiliReply && <button type="button" disabled={!platformComposer.canEdit} title={platformComposer.canEdit ? `回复 ${message.user}` : '连接弹幕并登录哔哩哔哩后可回复'}
            onClick={() => { platformComposer.startReply(bilibiliReply); onReply(); release() }}>回复</button>}
          {!readOnly && <button type="button" title="收藏到本机"
            onClick={() => { const mine = ++noteRevision.current; const item = menu.item; void actions.favorite(message).then(note => { if (mine === noteRevision.current && menuRef.current?.item === item) setNote(note) }) }}>收藏</button>}
          <button type="button" title="复制弹幕内容" disabled={actions.copying}
            onClick={() => { void actions.copy(message.text); release() }}>复制</button>
          <button type="button" title={`不再显示 ${message.user} 的弹幕`}
            onClick={() => { blockUser(message.user); release() }}>屏蔽</button>
          {!readOnly && uid && actions.showDetails && (
            <button type="button" title="查看用户详情" onClick={() => { actions.showDetails?.(message); release() }}>详情</button>
          )}
          {!readOnly && uid && <button type="button" title="查询该用户的历史弹幕" onClick={() => { actions.history(uid); release() }}>历史</button>}
          {!readOnly && uid && <button type="button" title="在当前房间禁言该用户" onClick={() => { actions.mute(message); release() }}>禁言</button>}
          {note && <span className="dm-menu-note" role="status">{typeof note === 'string' ? note : <ErrorText error={note.detail ?? note} message={note.message} />}</span>}
        </div>
      )}
    </>
  )
}
