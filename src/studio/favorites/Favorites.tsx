import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Sheet, Icon, Switch } from '../kit'
import { useSession, useSessionSnapshot } from '../../app/SessionContext'
import { EMPTY_DIRECT_DRAFT, hasDirectOptions, parseDirectDraft, type DirectStreamDraft } from '../../core/directStream'
import { displayMediaInput } from '../../core/mediaInput'
import { parseSourceInput } from '../../core/mediaSources'
import { isRtmpScheme } from '../../core/rtmpUrl'
import { PLATFORM_LABEL, ROLE_LABEL, useSourceLoader, type RoomPlatform } from '../sources'
import {
  addSavedRoom,
  getSavedRoomsSnapshot,
  refreshSavedRooms,
  removeSavedRoom,
  reorderSavedRoomIds,
  reorderSavedRooms,
  setSavedRoomNotify,
  setSavedRoomsPanelOpen,
  useSavedRoomsState,
  type SavedRoom,
} from '../savedRooms'
import type { PlatformId, SourceRole } from '../../core/types'
import { savedRoomTarget } from '../../core/savedRoomIdentity'
import { DirectStreamFields } from '../DirectStreamFields'
import { ReadError } from '../ReadError'
import type { SettingsTarget } from '../SettingsSheet'
import { ImportFollowingView } from './ImportFollowingView'
import { canAnimateElement, EASE_EXIT, EASE_OUT, prefersReducedMotion, sanitizeExitGhostClone, supportsMotion } from '../motion'
import './favorites.css'

const PLATFORMS = ['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube', 'direct'] as const
type FavoritePlatform = typeof PLATFORMS[number]
const STATUS = { live: '直播中', offline: '未开播', replay: '回放中', unknown: '状态未知' }
const DRAG_ACTIVATION_PX = 6
const AUTO_SCROLL_EDGE_PX = 48
const AUTO_SCROLL_MAX_STEP_PX = 10
const time = (value: number): string => new Date(value).toLocaleString('zh-CN', { hour12: false })

interface ActiveDrag {
  roomId: string
  pointerId: number
  pointerType: string
  startX: number
  startY: number
  lastClientY: number
  grabOffsetInCard: number
  dragHeight: number
  translateY: number
  active: boolean
  initialOrderIds: string[]
  listEl: HTMLUListElement
  bodyEl: HTMLDivElement | null
  dialogEl: HTMLDialogElement | null
}

function sameIdOrder(list: readonly SavedRoom[] | null, ids: readonly string[]): boolean {
  return list !== null && list.length === ids.length && list.every((item, index) => item.id === ids[index])
}

function cardElementById(listEl: HTMLUListElement | null, id: string): HTMLLIElement | null {
  if (!listEl) return null
  for (const child of listEl.children) {
    if (child instanceof HTMLLIElement && child.dataset.roomId === id) return child
  }
  return null
}

/**
 * Computes a card's un-transformed slot top/height in viewport coordinates.
 * Prefers layout `offsetTop`/`offsetHeight` relative to the `position: relative` list (immune to CSS transforms/FLIP),
 * falling back to `getBoundingClientRect()` when layout metrics are zero (e.g. jsdom tests).
 */
function readCardLayoutBox(
  cardEl: HTMLLIElement,
  listEl: HTMLUListElement,
): { top: number; height: number } {
  if (cardEl.offsetHeight > 0) {
    return {
      top: listEl.getBoundingClientRect().top + cardEl.offsetTop,
      height: cardEl.offsetHeight,
    }
  }
  const rect = cardEl.getBoundingClientRect()
  return {
    top: rect.top,
    height: rect.height,
  }
}

function readListLayoutBounds(listEl: HTMLUListElement): { top: number; bottom: number; gap: number } | null {
  const domCards: HTMLLIElement[] = []
  for (const child of listEl.children) {
    if (child instanceof HTMLLIElement) domCards.push(child)
  }
  if (domCards.length === 0) return null
  const firstBox = readCardLayoutBox(domCards[0]!, listEl)
  const lastBox = readCardLayoutBox(domCards[domCards.length - 1]!, listEl)
  const secondBox = domCards.length >= 2 ? readCardLayoutBox(domCards[1]!, listEl) : null
  const gap = secondBox && firstBox.height > 0
    ? Math.max(0, secondBox.top - (firstBox.top + firstBox.height))
    : 12
  const bottom = lastBox.height > 0 ? lastBox.top + lastBox.height : firstBox.top
  return { top: firstBox.top, bottom, gap }
}

function clampDragTop(rawTop: number, dragHeight: number, listTop: number, listBottom: number): number {
  if (listBottom <= listTop || dragHeight <= 0) return rawTop
  const maxTop = Math.max(listTop, listBottom - dragHeight)
  return Math.min(maxTop, Math.max(listTop, rawTop))
}

function RoomTimes({ room }: { room: SavedRoom }): React.ReactNode {
  if (room.platform === 'direct') {
    const headerCount = Object.keys(room.headers ?? {}).length
    return <span className="favorite-times">
      {headerCount > 0 && <span className="favorite-facts">附带 {headerCount} 项请求头</span>}
      <span className="favorite-facts">纯直播流直链</span>
    </span>
  }
  const metadata = room.metadata
  return <span className="favorite-times">
    {metadata?.lastStartedAt != null && <span className="favorite-facts">{`${metadata.startTimeSource === 'observed' ? '首次检测到直播' : '最近开播'}：${time(metadata.lastStartedAt)}`}</span>}
    <span className="favorite-facts">{metadata ? `更新于 ${time(metadata.collectedAt)}` : '直播状态待获取'}</span>
  </span>
}

export function RoomSummary({ room, showTimes = true }: { room: SavedRoom; showTimes?: boolean }): React.ReactNode {
  const isDirect = room.platform === 'direct'
  const metadata = room.metadata
  const status = metadata?.status ?? 'unknown'
  return <span className="favorite-summary">
    {metadata?.avatarUrl ? <img className="favorite-avatar" src={metadata.avatarUrl} alt="" loading="lazy" draggable={false} onLoad={event => { event.currentTarget.style.visibility = '' }} onError={event => { event.currentTarget.style.visibility = 'hidden' }} />
      : <span className="favorite-avatar favorite-placeholder" aria-hidden="true">{(metadata?.nickname || room.label).slice(0, 1)}</span>}
    <span className="favorite-copy">
      <span className="favorite-name">{metadata?.nickname || room.label} <small>{PLATFORM_LABEL[room.platform as PlatformId] ?? '其他平台'}</small></span>
      <span className="favorite-title">{isDirect ? displayMediaInput(room.input) : (metadata?.title || room.label)}</span>
      <span className="favorite-facts">
        <span className={`favorite-status ${isDirect ? '' : `is-${status}`}`.trim()}>
          {isDirect ? '直链片源' : room.refreshError && metadata ? `上次更新时${STATUS[status]}` : STATUS[status]}
        </span>
      </span>
      {showTimes && <RoomTimes room={room} />}
    </span>
  </span>
}

export function Favorites({
  onClose,
  onOpenSettings,
}: {
  onClose: () => void
  onOpenSettings?: (target: SettingsTarget) => void
}): React.ReactNode {
  const { rooms, error: loadError, loading, retry } = useSavedRoomsState()
  const loader = useSourceLoader()
  const session = useSession()
  const { settings } = useSessionSnapshot()
  useEffect(() => {
    setSavedRoomsPanelOpen(true)
    return () => setSavedRoomsPanelOpen(false)
  }, [])

  const [view, setView] = useState<'list' | 'import'>('list')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [platform, setPlatform] = useState<FavoritePlatform>('douyu')
  const [input, setInput] = useState('')
  const [role, setRole] = useState<SourceRole>('official')
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>({ ...EMPTY_DIRECT_DRAFT })
  const [directOpen, setDirectOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState<Set<string>>(new Set())
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [liveOrderIds, setLiveOrderIds] = useState<string[] | null>(null)

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)
  const dragRef = useRef<ActiveDrag | null>(null)
  const liveOrderIdsRef = useRef<string[] | null>(null)
  const flipPrevTopRef = useRef<Map<string, number>>(new Map())
  const cardAnimationsRef = useRef<Map<string, Animation>>(new Map())
  const ghostNodesRef = useRef<Set<HTMLElement>>(new Set())
  const ghostAnimationsRef = useRef<Set<Animation>>(new Set())
  const ghostTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const knownAllRoomIdsRef = useRef<Set<string> | null>(null)
  const wasDraggingRef = useRef(false)
  const prevFilterKeyRef = useRef<string>('')
  const prevVisibleBoxesRef = useRef<Map<string, { node: HTMLLIElement; viewportTop: number; bodyBox: { left: number; top: number; width: number; height: number } }>>(new Map())
  const autoScrollRafRef = useRef<number | null>(null)
  const resizeObserverRef = useRef<ResizeObserver | null>(null)
  const cleanupListenersRef = useRef<(() => void) | null>(null)
  const clickGuardCleanupRef = useRef<(() => void) | null>(null)
  const escapeGuardCleanupRef = useRef<(() => void) | null>(null)

  const run = useCallback(async (key: string, operation: () => Promise<string | null>): Promise<void> => {
    setWorking(previous => new Set(previous).add(key))
    setError(null)
    try { const problem = await operation(); if (problem) setError(problem) }
    catch { setError('操作失败，请稍后重试') }
    finally { setWorking(previous => { const next = new Set(previous); next.delete(key); return next }) }
  }, [])

  const watch = async (room: SavedRoom, target: SourceRole): Promise<void> => {
    const source = savedRoomTarget(room)
    const directOptions = room.platform === 'direct'
      ? { ...(room.label ? { label: room.label } : {}), ...(!isRtmpScheme(source) && room.headers ? { headers: room.headers } : {}) }
      : undefined
    const ok = await loader.loadInput(
      target,
      source,
      ['douyu', 'bilibili', 'huya', 'douyin'].includes(room.platform) ? room.platform as RoomPlatform : undefined,
      ...(hasDirectOptions(directOptions) ? [directOptions] : []),
    )
    if (ok) onClose()
    else {
      const message = room.platform === 'direct' ? '直播流载入失败，请检查流地址或请求头后重试' : '直播间载入失败，请检查开播状态或登录信息后重试'
      setError(message)
      session.notice('warn', message)
    }
  }

  const search = query.trim().toLocaleLowerCase()
  const isFiltered = filter !== 'all' || search.length > 0
  const hasMultiple = (rooms?.length ?? 0) > 1
  const canReorder = hasMultiple && !isFiltered
  const reorderBusy = working.has('reorder') || working.has('add') || [...working].some(key => key.startsWith('remove:'))
  const reorderDisabled = !canReorder || reorderBusy

  const roomsRef = useRef(rooms)
  roomsRef.current = rooms
  const reorderDisabledRef = useRef(reorderDisabled)
  reorderDisabledRef.current = reorderDisabled

  const orderedRooms = useMemo(() => {
    if (!rooms) return null
    if (!liveOrderIds || isFiltered || !sameIdOrder(rooms, dragRef.current?.initialOrderIds ?? [])) {
      return rooms
    }
    const byId = new Map(rooms.map(room => [room.id, room]))
    const ordered: SavedRoom[] = []
    for (const id of liveOrderIds) {
      const room = byId.get(id)
      if (!room) return rooms
      ordered.push(room)
    }
    return ordered
  }, [rooms, liveOrderIds, isFiltered])

  const filtered = (orderedRooms ?? []).filter(room => (filter === 'all' || room.platform === filter)
    && [room.label, isRtmpScheme(room.input) ? displayMediaInput(room.input) : room.input, room.metadata?.nickname, room.metadata?.title, room.metadata?.roomId].some(value => value?.toLocaleLowerCase().includes(search)))

  const cancelCardAnimations = useCallback((): void => {
    for (const animation of cardAnimationsRef.current.values()) {
      try { animation.cancel() } catch { /* Ignore already finished animations. */ }
    }
    cardAnimationsRef.current.clear()
  }, [])

  const trackCardAnimation = useCallback((roomId: string, animation: Animation): void => {
    const previous = cardAnimationsRef.current.get(roomId)
    if (previous && previous !== animation) {
      try { previous.cancel() } catch { /* Ignore */ }
    }
    cardAnimationsRef.current.set(roomId, animation)
    const forget = (): void => {
      if (cardAnimationsRef.current.get(roomId) === animation) cardAnimationsRef.current.delete(roomId)
    }
    animation.onfinish = forget
    animation.oncancel = forget
  }, [])

  const cancelFavoriteGhosts = useCallback((): void => {
    for (const timer of ghostTimersRef.current) clearTimeout(timer)
    ghostTimersRef.current.clear()
    for (const anim of ghostAnimationsRef.current) {
      try { anim.cancel() } catch { /* Ignore */ }
    }
    ghostAnimationsRef.current.clear()
    for (const ghost of ghostNodesRef.current) ghost.remove()
    ghostNodesRef.current.clear()
  }, [])

  const readVisibleCardSnapshot = useCallback((
    cardEl: HTMLLIElement,
    listEl: HTMLUListElement,
    bodyEl: HTMLDivElement,
  ): { node: HTMLLIElement; viewportTop: number; bodyBox: { left: number; top: number; width: number; height: number } } | null => {
    const bodyRect = bodyEl.getBoundingClientRect()
    // Prefer un-transformed layout coordinates relative to `.favorites-list` so in-flight WAAPI transforms never poison snapshots.
    if (cardEl.offsetHeight > 0 && cardEl.offsetWidth > 0 && cardEl.offsetParent === listEl) {
      const listRect = listEl.getBoundingClientRect()
      const viewportLeft = listRect.left + listEl.clientLeft + cardEl.offsetLeft
      const viewportTop = listRect.top + listEl.clientTop + cardEl.offsetTop
      return {
        node: cardEl,
        viewportTop,
        bodyBox: {
          left: viewportLeft - bodyRect.left + bodyEl.scrollLeft - bodyEl.clientLeft,
          top: viewportTop - bodyRect.top + bodyEl.scrollTop - bodyEl.clientTop,
          width: cardEl.offsetWidth,
          height: cardEl.offsetHeight,
        },
      }
    }
    const rect = cardEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return {
      node: cardEl,
      viewportTop: rect.top,
      bodyBox: {
        left: rect.left - bodyRect.left + bodyEl.scrollLeft - bodyEl.clientLeft,
        top: rect.top - bodyRect.top + bodyEl.scrollTop - bodyEl.clientTop,
        width: rect.width,
        height: rect.height,
      },
    }
  }, [])

  const captureVisibleCardBoxes = useCallback((): void => {
    const bodyEl = bodyRef.current
    const listEl = listRef.current
    if (!bodyEl || !listEl) {
      prevVisibleBoxesRef.current.clear()
      return
    }
    const next = new Map<string, { node: HTMLLIElement; viewportTop: number; bodyBox: { left: number; top: number; width: number; height: number } }>()
    for (const child of listEl.children) {
      if (!(child instanceof HTMLLIElement)) continue
      const id = child.dataset.roomId
      if (!id) continue
      const snap = readVisibleCardSnapshot(child, listEl, bodyEl)
      if (snap) next.set(id, snap)
    }
    prevVisibleBoxesRef.current = next
  }, [readVisibleCardSnapshot])

  const spawnFavoriteRemoveGhost = useCallback((
    sourceNode: HTMLLIElement,
    bodyBox: { left: number; top: number; width: number; height: number },
  ): void => {
    const bodyEl = bodyRef.current
    if (!bodyEl || !bodyEl.isConnected || !supportsMotion() || bodyBox.width <= 0 || bodyBox.height <= 0) return
    const ghost = document.createElement('div')
    ghost.className = `${sourceNode.className} favorite-card-exit-ghost`
    for (const child of sourceNode.childNodes) {
      ghost.appendChild(child.cloneNode(true))
    }
    sanitizeExitGhostClone(ghost, sourceNode)
    ghost.style.left = `${bodyBox.left}px`
    ghost.style.top = `${bodyBox.top}px`
    ghost.style.width = `${bodyBox.width}px`
    ghost.style.height = `${bodyBox.height}px`
    bodyEl.appendChild(ghost)
    if (!canAnimateElement(ghost)) {
      ghost.remove()
      return
    }
    ghostNodesRef.current.add(ghost)
    const anim = ghost.animate(
      [
        { opacity: 1, transform: 'scale(1) translateY(0)' },
        { opacity: 0, transform: 'scale(0.95) translateY(-6px)' },
      ],
      { duration: 160, easing: EASE_EXIT, fill: 'forwards' },
    )
    ghostAnimationsRef.current.add(anim)
    let cleaned = false
    const finish = (): void => {
      if (cleaned) return
      cleaned = true
      ghostAnimationsRef.current.delete(anim)
      ghostNodesRef.current.delete(ghost)
      ghostTimersRef.current.delete(timer)
      clearTimeout(timer)
      ghost.remove()
    }
    const timer = setTimeout(finish, 240)
    ghostTimersRef.current.add(timer)
    anim.onfinish = finish
    anim.oncancel = finish
  }, [])

  const stopAutoScroll = useCallback((): void => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current)
      autoScrollRafRef.current = null
    }
  }, [])

  const applyDraggedTransform = useCallback((drag: ActiveDrag): void => {
    const dragEl = cardElementById(drag.listEl, drag.roomId)
    if (!dragEl) return
    const { top: slotTop, height } = readCardLayoutBox(dragEl, drag.listEl)
    if (height > 0) drag.dragHeight = height
    const bounds = readListLayoutBounds(drag.listEl)
    const rawTop = drag.lastClientY - drag.grabOffsetInCard
    const desiredTop = bounds ? clampDragTop(rawTop, drag.dragHeight, bounds.top, bounds.bottom) : rawTop
    drag.translateY = desiredTop - slotTop
    dragEl.style.transform = `translateY(${drag.translateY}px)`
  }, [])

  const evaluateDragPosition = useCallback((clientY: number): string[] => {
    const drag = dragRef.current
    if (!drag || !drag.active) return liveOrderIdsRef.current ?? []
    drag.lastClientY = clientY
    const currentIds = liveOrderIdsRef.current ?? drag.initialOrderIds
    const dragEl = cardElementById(drag.listEl, drag.roomId)
    if (!dragEl) return currentIds

    const { top: actualDomDragTop, height: measuredHeight } = readCardLayoutBox(dragEl, drag.listEl)
    if (measuredHeight > 0) drag.dragHeight = measuredHeight

    const fromIndex = currentIds.indexOf(drag.roomId)

    // Project slot boxes directly from `currentIds` + live card heights + DOM list origin/gap,
    // so rapid moves or a same-frame pointerup before React commits DOM never mix new `currentIds`
    // with pre-commit stale DOM tops.
    const bounds = readListLayoutBounds(drag.listEl)
    if (!bounds) {
      const fallbackTop = clientY - drag.grabOffsetInCard
      drag.translateY = fallbackTop - actualDomDragTop
      dragEl.style.transform = `translateY(${drag.translateY}px)`
      return currentIds
    }

    const projectedSlots = new Map<string, { top: number; height: number }>()
    let cursorTop = bounds.top
    for (const id of currentIds) {
      const el = cardElementById(drag.listEl, id)
      const height = el ? readCardLayoutBox(el, drag.listEl).height : 0
      projectedSlots.set(id, { top: cursorTop, height })
      cursorTop += height + bounds.gap
    }
    const listBottom = Math.max(bounds.top, cursorTop - bounds.gap)
    const dragTop = clampDragTop(clientY - drag.grabOffsetInCard, drag.dragHeight, bounds.top, listBottom)
    const dragBottom = dragTop + drag.dragHeight
    drag.translateY = dragTop - actualDomDragTop
    dragEl.style.transform = `translateY(${drag.translateY}px)`

    if (fromIndex === -1) return currentIds

    // Symmetric leading-edge vs projected neighbor-slot midpoint rule:
    // Moving down swaps `'after'` once dragged card's bottom passes neighbor's midpoint;
    // moving up swaps `'before'` once dragged card's top passes neighbor's midpoint.
    // Guaranteed oscillation-free AND reversible back to start for arbitrary unequal card heights.
    let upTarget: string | null = null
    let downTarget: string | null = null
    for (let index = 0; index < currentIds.length; index += 1) {
      if (index === fromIndex) continue
      const candidateId = currentIds[index]!
      const slot = projectedSlots.get(candidateId)
      if (!slot) continue
      const slotMid = slot.top + slot.height / 2
      if (index < fromIndex) {
        if (upTarget === null && (slot.height > 0 ? dragTop < slotMid : clientY < slot.top)) {
          upTarget = candidateId
        }
      } else if (slot.height > 0 ? dragBottom > slotMid : clientY > slot.top) {
        downTarget = candidateId
      }
    }

    const target = upTarget
      ? { id: upTarget, position: 'before' as const }
      : downTarget
        ? { id: downTarget, position: 'after' as const }
        : null
    if (!target) return currentIds

    const nextIds = reorderSavedRoomIds(currentIds, drag.roomId, target.id, target.position)
    if (!nextIds) return currentIds

    // Capture current visual positions BEFORE cancelling in-flight FLIP animations so rapid swaps glide smoothly.
    const prevTops = new Map<string, number>()
    for (const id of currentIds) {
      if (id === drag.roomId) continue
      const el = cardElementById(drag.listEl, id)
      if (el) prevTops.set(id, el.getBoundingClientRect().top)
    }
    flipPrevTopRef.current = prevTops
    liveOrderIdsRef.current = nextIds
    setLiveOrderIds(nextIds)
    return nextIds
  }, [])

  const teardownDrag = useCallback((): void => {
    const drag = dragRef.current
    if (drag) {
      const dragEl = cardElementById(drag.listEl, drag.roomId)
      if (dragEl) dragEl.style.transform = ''
    }
    dragRef.current = null
    liveOrderIdsRef.current = null
    flipPrevTopRef.current.clear()
    stopAutoScroll()
    cancelCardAnimations()
    resizeObserverRef.current?.disconnect()
    resizeObserverRef.current = null
    cleanupListenersRef.current?.()
    cleanupListenersRef.current = null
    setDraggingId(null)
    setLiveOrderIds(null)
  }, [cancelCardAnimations, stopAutoScroll])

  const armEscapeRepeatGuard = useCallback((dialogEl: HTMLDialogElement | null): void => {
    escapeGuardCleanupRef.current?.()
    const release = (): void => {
      window.removeEventListener('keydown', swallowRepeat, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', release)
      dialogEl?.removeEventListener('cancel', swallowDialogCancel)
      if (escapeGuardCleanupRef.current === release) escapeGuardCleanupRef.current = null
    }
    const swallowRepeat = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (!event.repeat) {
        release()
        return
      }
      event.preventDefault()
      event.stopPropagation()
    }
    const swallowDialogCancel = (event: Event): void => {
      event.preventDefault()
      event.stopPropagation()
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') release()
    }
    window.addEventListener('keydown', swallowRepeat, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', release)
    dialogEl?.addEventListener('cancel', swallowDialogCancel)
    escapeGuardCleanupRef.current = release
  }, [])

  const armTrailingClickGuard = useCallback((listEl: HTMLUListElement, clientX: number, clientY: number): void => {
    clickGuardCleanupRef.current?.()
    const armedAt = Date.now()
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = (): void => {
      window.removeEventListener('click', blockClick, true)
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (clickGuardCleanupRef.current === cleanup) clickGuardCleanupRef.current = null
    }
    const blockClick = (event: MouseEvent): void => {
      const target = event.target
      const nearRelease = Math.hypot(event.clientX - clientX, event.clientY - clientY) <= 12
      if (Date.now() - armedAt <= 80 && nearRelease && target instanceof Node && (target === listEl || listEl.contains(target))) {
        event.preventDefault()
        event.stopPropagation()
      }
      cleanup()
    }
    window.addEventListener('click', blockClick, true)
    timer = setTimeout(cleanup, 0)
    clickGuardCleanupRef.current = cleanup
  }, [])

  const startAutoScrollIfNeeded = useCallback((): void => {
    if (autoScrollRafRef.current !== null) return
    const tick = (): void => {
      autoScrollRafRef.current = null
      const drag = dragRef.current
      if (!drag || !drag.active || !drag.bodyEl) return
      const body = drag.bodyEl
      const rect = body.getBoundingClientRect()
      if (rect.height <= 0) return
      const listBounds = readListLayoutBounds(drag.listEl)
      const padBottom = Number.parseFloat(getComputedStyle(body).paddingBottom) || 0
      const contentBottom = listBounds && listBounds.bottom > listBounds.top
        ? (listBounds.bottom - rect.top) + body.scrollTop + padBottom
        : body.scrollHeight
      const maxScrollTop = Math.max(0, Math.floor(contentBottom - body.clientHeight))
      let delta = 0
      if (drag.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX && body.scrollTop > 0) {
        const ratio = Math.min(1, (rect.top + AUTO_SCROLL_EDGE_PX - drag.lastClientY) / AUTO_SCROLL_EDGE_PX)
        delta = -Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX)
      } else if (drag.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX && body.scrollTop < maxScrollTop) {
        const ratio = Math.min(1, (drag.lastClientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX)
        delta = Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX)
      }
      if (delta === 0) return
      const before = body.scrollTop
      body.scrollTop = Math.min(maxScrollTop, Math.max(0, body.scrollTop + delta))
      if (body.scrollTop !== before) {
        evaluateDragPosition(drag.lastClientY)
        autoScrollRafRef.current = requestAnimationFrame(tick)
      }
    }
    autoScrollRafRef.current = requestAnimationFrame(tick)
  }, [evaluateDragPosition])

  const attachCardResizeObserver = useCallback((drag: ActiveDrag): void => {
    resizeObserverRef.current?.disconnect()
    resizeObserverRef.current = null
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const active = dragRef.current
      if (!active || !active.active) return
      evaluateDragPosition(active.lastClientY)
    })
    for (const child of drag.listEl.children) {
      if (child instanceof HTMLLIElement) observer.observe(child)
    }
    resizeObserverRef.current = observer
  }, [evaluateDragPosition])

  // Cancel an active drag if reordering becomes locked or the authoritative list changes externally.
  useEffect(() => {
    const drag = dragRef.current
    if (!drag) return
    if (reorderDisabled || !sameIdOrder(rooms, drag.initialOrderIds)) {
      teardownDrag()
    }
  }, [rooms, reorderDisabled, teardownDrag])

  const filterKey = `${filter}\0${search}`
  const filteredSignature = filtered.map(room => room.id).join('\0')
  const allRoomsSignature = rooms ? rooms.map(room => room.id).join('\0') : null

  // Single unified layout effect for BOTH active pointer-drag FLIP AND non-drag add/remove/keyboard-reorder
  // animations, so two effects never double-animate the same card.
  useLayoutEffect(() => {
    const drag = dragRef.current
    if (drag?.active) {
      wasDraggingRef.current = true
      applyDraggedTransform(drag)
      attachCardResizeObserver(drag)
      if (flipPrevTopRef.current.size > 0 && listRef.current) {
        const prevTops = new Map(flipPrevTopRef.current)
        flipPrevTopRef.current.clear()
        cancelCardAnimations()
        if (!prefersReducedMotion()) {
          for (const [id, prevTop] of prevTops) {
            if (id === drag.roomId) continue
            const el = cardElementById(listRef.current, id)
            if (!el || typeof el.animate !== 'function') continue
            const nextTop = el.getBoundingClientRect().top
            const deltaY = prevTop - nextTop
            if (Math.abs(deltaY) <= 0.5) continue
            trackCardAnimation(id, el.animate(
              [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
              { duration: 180, easing: EASE_OUT },
            ))
          }
        }
      }
      if (allRoomsSignature !== null) {
        knownAllRoomIdsRef.current = new Set(allRoomsSignature ? allRoomsSignature.split('\0') : [])
      }
      prevFilterKeyRef.current = filterKey
      captureVisibleCardBoxes()
      return
    }

    if (allRoomsSignature === null) return
    const nextAllIds = new Set(allRoomsSignature ? allRoomsSignature.split('\0') : [])
    const prevAllIds = knownAllRoomIdsRef.current
    const filterChanged = prevFilterKeyRef.current !== filterKey
    const justEndedDrag = wasDraggingRef.current
    wasDraggingRef.current = false

    if (filterChanged || justEndedDrag) {
      cancelCardAnimations()
      cancelFavoriteGhosts()
      captureVisibleCardBoxes()
    } else if (prevAllIds !== null && supportsMotion()) {
      const visibleIds = new Set(filteredSignature ? filteredSignature.split('\0') : [])
      const addedIds = new Set<string>()
      const removedIds = new Set<string>()
      for (const id of nextAllIds) {
        if (!prevAllIds.has(id)) addedIds.add(id)
      }
      for (const id of prevAllIds) {
        if (!nextAllIds.has(id)) removedIds.add(id)
      }

      // Spawn exit ghosts ONLY for rooms genuinely removed from the full saved-rooms collection.
      for (const removedId of removedIds) {
        const snap = prevVisibleBoxesRef.current.get(removedId)
        if (snap) spawnFavoriteRemoveGhost(snap.node, snap.bodyBox)
      }

      const listEl = listRef.current
      const bodyEl = bodyRef.current
      if (listEl && bodyEl) {
        const nextSnapshots = new Map<string, { node: HTMLLIElement; viewportTop: number; bodyBox: { left: number; top: number; width: number; height: number } }>()
        const pendingEnters: Array<{ id: string; el: HTMLLIElement }> = []
        const pendingFlips: Array<{ id: string; el: HTMLLIElement; deltaY: number }> = []

        // First read in-flight offsets, cancel old animations, and capture resting un-transformed boxes BEFORE starting new WAAPI animations.
        for (const id of visibleIds) {
          const el = cardElementById(listEl, id)
          if (!el) continue
          const existingAnim = cardAnimationsRef.current.get(id)
          const beforeCancelTop = existingAnim ? el.getBoundingClientRect().top : null
          if (existingAnim) {
            try { existingAnim.cancel() } catch { /* Ignore */ }
            cardAnimationsRef.current.delete(id)
          }
          const restingSnap = readVisibleCardSnapshot(el, listEl, bodyEl)
          if (restingSnap) nextSnapshots.set(id, restingSnap)
          if (!canAnimateElement(el)) continue
          if (addedIds.has(id)) {
            pendingEnters.push({ id, el })
            continue
          }
          const prev = prevVisibleBoxesRef.current.get(id)
          if (!prev || !restingSnap) continue
          const inFlightOffset = beforeCancelTop !== null ? (beforeCancelTop - restingSnap.viewportTop) : 0
          const deltaY = (prev.viewportTop - restingSnap.viewportTop) + inFlightOffset
          if (Math.abs(deltaY) > 0.5) {
            pendingFlips.push({ id, el, deltaY })
          }
        }
        cancelCardAnimations()
        prevVisibleBoxesRef.current = nextSnapshots

        for (const { id, el } of pendingEnters) {
          trackCardAnimation(id, el.animate(
            [
              { opacity: 0, transform: 'translateY(-10px) scale(0.98)' },
              { opacity: 1, transform: 'translateY(0) scale(1)' },
            ],
            { duration: 220, easing: EASE_OUT },
          ))
        }
        for (const { id, el, deltaY } of pendingFlips) {
          trackCardAnimation(id, el.animate(
            [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
            { duration: 200, easing: EASE_OUT },
          ))
        }
      } else {
        cancelCardAnimations()
        prevVisibleBoxesRef.current.clear()
      }
    } else {
      captureVisibleCardBoxes()
    }

    knownAllRoomIdsRef.current = nextAllIds
    prevFilterKeyRef.current = filterKey
  }, [
    liveOrderIds,
    allRoomsSignature,
    filteredSignature,
    filterKey,
    applyDraggedTransform,
    attachCardResizeObserver,
    cancelCardAnimations,
    cancelFavoriteGhosts,
    captureVisibleCardBoxes,
    readVisibleCardSnapshot,
    spawnFavoriteRemoveGhost,
    trackCardAnimation,
  ])

  useEffect(() => () => {
    teardownDrag()
    cancelFavoriteGhosts()
    clickGuardCleanupRef.current?.()
    escapeGuardCleanupRef.current?.()
  }, [teardownDrag, cancelFavoriteGhosts])

  const beginPointerDrag = (event: React.PointerEvent<HTMLLIElement>, roomId: string): void => {
    if (reorderDisabled || !rooms || dragRef.current) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const target = event.target as HTMLElement | null
    const fromHandle = target?.closest('[data-drag-handle="true"]') !== null
    if (event.pointerType !== 'mouse' && !fromHandle) return
    if (!fromHandle && target?.closest('button, input, select, textarea, a, label.switch') !== null) return

    const listEl = listRef.current
    const cardEl = event.currentTarget
    if (!listEl) return
    // Synchronously cancel any in-flight add/FLIP card animations and remove ghosts BEFORE measuring start geometry.
    cancelCardAnimations()
    cancelFavoriteGhosts()
    const initialBox = readCardLayoutBox(cardEl, listEl)
    const dialogEl = listEl.closest('dialog')

    const drag: ActiveDrag = {
      roomId,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      lastClientY: event.clientY,
      grabOffsetInCard: event.clientY - initialBox.top,
      dragHeight: initialBox.height,
      translateY: 0,
      active: false,
      initialOrderIds: rooms.map(item => item.id),
      listEl,
      bodyEl: bodyRef.current,
      dialogEl,
    }
    dragRef.current = drag

    const onPointerMove = (moveEvent: PointerEvent): void => {
      const current = dragRef.current
      if (!current || moveEvent.pointerId !== current.pointerId) return
      if (!current.active) {
        if (Math.hypot(moveEvent.clientX - current.startX, moveEvent.clientY - current.startY) < DRAG_ACTIVATION_PX) {
          return
        }
        current.active = true
        liveOrderIdsRef.current = [...current.initialOrderIds]
        setDraggingId(current.roomId)
        setLiveOrderIds(liveOrderIdsRef.current)
        attachCardResizeObserver(current)
      }
      moveEvent.preventDefault()
      evaluateDragPosition(moveEvent.clientY)
      startAutoScrollIfNeeded()
    }

    const onPointerUp = (upEvent: PointerEvent): void => {
      const current = dragRef.current
      if (!current || upEvent.pointerId !== current.pointerId) return
      if (!current.active) {
        teardownDrag()
        return
      }
      const finalIds = evaluateDragPosition(upEvent.clientY)
      const latestRooms = getSavedRoomsSnapshot() ?? roomsRef.current
      const changed = !finalIds.every((id, index) => id === current.initialOrderIds[index])
      const canCommit = !reorderDisabledRef.current && sameIdOrder(latestRooms, current.initialOrderIds) && changed
      const releaseTarget = upEvent.target
      if (releaseTarget instanceof Node && (releaseTarget === current.listEl || current.listEl.contains(releaseTarget))) {
        armTrailingClickGuard(current.listEl, upEvent.clientX, upEvent.clientY)
      }
      teardownDrag()
      if (canCommit) {
        void run('reorder', () => reorderSavedRooms(finalIds))
      }
    }

    const onPointerCancel = (cancelEvent: PointerEvent): void => {
      const current = dragRef.current
      if (!current || cancelEvent.pointerId !== current.pointerId) return
      teardownDrag()
    }

    const onKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key !== 'Escape') return
      const current = dragRef.current
      if (!current?.active) return
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
      const enclosingDialog = current.dialogEl
      teardownDrag()
      armEscapeRepeatGuard(enclosingDialog)
    }

    const onDialogCancel = (cancelEvent: Event): void => {
      const current = dragRef.current
      if (!current?.active) return
      cancelEvent.preventDefault()
      cancelEvent.stopPropagation()
      // Only keyboard Escape arms the key-repeat guard; non-keyboard cancel (e.g. backdrop) just cancels the drag.
      teardownDrag()
    }

    const onBodyScroll = (): void => {
      const current = dragRef.current
      if (!current?.active) return
      evaluateDragPosition(current.lastClientY)
    }

    const onWindowBlur = (): void => {
      if (dragRef.current) teardownDrag()
    }

    window.addEventListener('pointermove', onPointerMove, { passive: false })
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onWindowBlur)
    dialogEl?.addEventListener('cancel', onDialogCancel)
    drag.bodyEl?.addEventListener('scroll', onBodyScroll, { passive: true })

    cleanupListenersRef.current = () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onWindowBlur)
      dialogEl?.removeEventListener('cancel', onDialogCancel)
      drag.bodyEl?.removeEventListener('scroll', onBodyScroll)
    }
  }

  const moveRoomByKey = (id: string, delta: -1 | 1): void => {
    if (reorderDisabled || !rooms) return
    const index = rooms.findIndex(item => item.id === id)
    const targetIndex = index + delta
    if (index === -1 || targetIndex < 0 || targetIndex >= rooms.length) return
    const nextIds = rooms.map(item => item.id)
    const [moved] = nextIds.splice(index, 1)
    nextIds.splice(targetIndex, 0, moved!)
    const handleBefore = cardElementById(listRef.current, id)?.querySelector<HTMLElement>('.favorite-handle') ?? null
    const dialogEl = listRef.current?.closest('dialog') ?? null
    void run('reorder', () => reorderSavedRooms(nextIds))
    requestAnimationFrame(() => {
      const active = document.activeElement
      // Restore focus only if DOM reordering dropped focus (body/null/dialog) or kept it on the handle; never steal moved focus.
      if (active !== null && active !== document.body && active !== dialogEl && active !== handleBefore) return
      const card = cardElementById(listRef.current, id)
      card?.querySelector<HTMLElement>('.favorite-handle')?.focus({ preventScroll: true })
    })
  }

  const handleSheetEscape = useCallback((): boolean => {
    if (dragRef.current?.active) return true
    if (view === 'import') {
      const dialogEl = bodyRef.current?.closest('dialog') ?? null
      setView('list')
      armEscapeRepeatGuard(dialogEl)
      return true
    }
    return false
  }, [view, armEscapeRepeatGuard])

  return <Sheet title={view === 'import' ? '导入关注直播间' : '收藏直播间'} onClose={onClose} onEscape={handleSheetEscape} wide>
    <div
      className="favorites-body"
      ref={bodyRef}
      onScroll={() => {
        if (!dragRef.current?.active) captureVisibleCardBoxes()
      }}
    >
      {view === 'import' ? (
        <ImportFollowingView
          rooms={rooms ?? []}
          onBack={() => setView('list')}
          onOpenSettings={onOpenSettings ? target => {
            onClose()
            onOpenSettings(target)
          } : undefined}
        />
      ) : (
        <>
      <form className="favorites-add" aria-label="收藏新直播间" onSubmit={event => {
        event.preventDefault()
        void run('add', async () => {
          const trimmed = input.trim()
          if (platform === 'direct') {
            if (isRtmpScheme(trimmed) && /[\x00-\x1f\x7f]/.test(input)) {
              return 'RTMP 直播流地址格式无效，请检查是否包含非法控制字符'
            }
            const parsedDirect = parseDirectDraft(directDraft, trimmed)
            if (!parsedDirect.ok) {
              setDirectOpen(true)
              return parsedDirect.message
            }
            const parsedSource = parseSourceInput(isRtmpScheme(trimmed) ? input : trimmed)
            const fallbackLabel = parsedSource.ok ? parsedSource.label : trimmed.slice(0, 100)
            const label = (parsedDirect.options?.label ?? fallbackLabel).slice(0, 100)
            const problem = await addSavedRoom({
              role,
              platform,
              input: trimmed,
              label,
              ...(!isRtmpScheme(trimmed) && parsedDirect.options?.headers ? { headers: parsedDirect.options.headers } : {}),
            })
            if (!problem) {
              setInput('')
              setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
              setDirectOpen(false)
            }
            return problem
          }
          const problem = await addSavedRoom({ role, platform, input: trimmed, label: trimmed.slice(0, 100) })
          if (!problem) setInput('')
          return problem
        })
      }}>
        <label>平台<select aria-label="收藏平台" value={platform} onChange={event => { setPlatform(event.target.value as FavoritePlatform); setError(null) }}>
          {PLATFORMS.map(value => <option key={value} value={value}>{PLATFORM_LABEL[value]}</option>)}
        </select></label>
        <label className="favorites-input">{platform === 'direct' ? '直播流地址' : '直播间'}<input aria-label="收藏直播间链接或房间号" value={input} maxLength={platform === 'direct' ? 4096 : 500} onChange={event => setInput(event.target.value)}
          placeholder={platform === 'youtube' ? 'YouTube 频道或直播链接，视频 ID' : platform === 'direct' ? 'm3u8、flv、ts、rtmp/rtmps 等直播流地址' : '直播间链接或房间号'} spellCheck={false} /></label>
        <label>默认载入<select aria-label="收藏默认载入位置" value={role} onChange={event => setRole(event.target.value as SourceRole)}>
          <option value="official">画面</option><option value="commentary">解说</option>
        </select></label>
        <button type="submit" className="btn-solid" disabled={!input.trim() || working.has('add')}>{working.has('add') ? '收藏中' : '收藏房间'}</button>
        {platform === 'direct' && (
          <div className="favorites-direct">
            <DirectStreamFields
              input={input}
              draft={directDraft}
              open={directOpen}
              disabled={working.has('add')}
              onToggle={() => setDirectOpen(open => !open)}
              onChange={next => { setDirectDraft(next); setError(null) }}
            />
          </div>
        )}
      </form>
      <div className="favorites-tools">
        <select aria-label="筛选收藏平台" value={filter} onChange={event => setFilter(event.target.value)}><option value="all">全部平台</option>
          {PLATFORMS.map(value => <option key={value} value={value}>{PLATFORM_LABEL[value]}</option>)}
        </select>
        <input aria-label="搜索收藏直播间" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索主播，标题或房间号" />
        <div className="favorites-tools-actions">
          <button type="button" className="btn-quiet" disabled={working.size > 0} onClick={() => setView('import')}>
            <Icon name="users" />导入关注</button>
          <button type="button" className="btn-quiet" disabled={!rooms?.some(item => item.platform !== 'direct') || working.size > 0} onClick={() => void run('all', () => refreshSavedRooms())}>
            <Icon name="refresh" />{working.has('all') ? '刷新中' : '全部刷新'}</button>
        </div>
        <Switch label="开播时发送系统通知" detail="应用内的开播提醒卡片不受此开关影响" checked={settings.savedRoomSystemNotice}
          onChange={enabled => session.updateSettings({ savedRoomSystemNotice: enabled })} />
      </div>
      {hasMultiple && (
        <p className={`favorites-sort-hint ${isFiltered ? 'is-locked' : ''}`.trim()} role={isFiltered ? 'status' : undefined}>
          {isFiltered
            ? '当前处于筛选或搜索状态，清空后可拖动卡片实时调整收藏顺序'
            : '按住卡片上下拖动即可实时调整收藏顺序'}
        </p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {loadError && <ReadError error={loadError} onRetry={retry} />}
      {rooms === null ? (loading && <p role="status">正在读取收藏</p>) : !filtered.length ? (!loadError && !loading && <p className="favorites-empty">{rooms.length ? '没有匹配的收藏直播间' : '还没有收藏，未开播的房间也能添加'}</p>) :
        <ul className={`favorites-list${draggingId ? ' is-sorting' : ''}`} ref={listRef} aria-label="收藏直播间列表">{filtered.map(room => {
          const roomName = room.metadata?.nickname || room.label
          const isDragging = draggingId === room.id
          const itemBusy = working.has(room.id) || working.has(`remove:${room.id}`) || working.has('all') || working.has('reorder')
          const cardClass = [
            'favorite-card',
            canReorder && !reorderBusy ? 'is-draggable' : '',
            isDragging ? 'is-dragging' : '',
          ].filter(Boolean).join(' ')
          return <li
            key={room.id}
            className={cardClass}
            data-room-id={room.id}
            onPointerDown={event => beginPointerDrag(event, room.id)}
          >
            <div className="favorite-lead">
              {hasMultiple && (
                <button
                  type="button"
                  className={`favorite-handle${!canReorder ? ' is-disabled' : ''}`}
                  data-drag-handle="true"
                  aria-label={`调整 ${roomName} 顺序，按上下方向键移动`}
                  aria-disabled={reorderDisabled || undefined}
                  title={isFiltered ? '清空筛选和搜索后可拖动排序' : '按住拖动或按上下方向键调整顺序'}
                  onKeyDown={event => {
                    if (event.key === 'ArrowUp') {
                      event.preventDefault()
                      moveRoomByKey(room.id, -1)
                    } else if (event.key === 'ArrowDown') {
                      event.preventDefault()
                      moveRoomByKey(room.id, 1)
                    }
                  }}
                >
                  <Icon name="grip" />
                </button>
              )}
              <RoomSummary room={room} showTimes={false} />
            </div>
            <RoomTimes room={room} />
            {room.refreshError && <p className="favorite-warning" role="status">{room.refreshError}</p>}
            <div className="favorite-actions"><span className="favorite-role" aria-label={`默认载入${ROLE_LABEL[room.role]}`}>{ROLE_LABEL[room.role]}</span>
              {room.platform !== 'direct' && <Switch label="开播提醒" ariaLabel={`开播提醒 ${roomName}`} checked={room.notify === true}
                disabled={itemBusy} onChange={notify => void run(room.id, () => setSavedRoomNotify(room.id, notify))} />}
              <div className="favorite-buttons">
                {room.platform !== 'direct' && (
                  <button type="button" className="btn-quiet small" disabled={itemBusy} onClick={() => void run(room.id, () => refreshSavedRooms(room.id))}>{working.has(room.id) ? '处理中' : '刷新'}</button>
                )}
                <button type="button" className="btn-quiet small is-danger" disabled={itemBusy} onClick={() => void run(`remove:${room.id}`, () => removeSavedRoom(room.id))}>取消收藏</button>
                <button type="button" className="btn-glass small" disabled={loader.state.official.busy} onClick={() => void watch(room, 'official')}>载入画面</button>
                <button type="button" className="btn-glass small" disabled={loader.state.commentary.busy} onClick={() => void watch(room, 'commentary')}>载入解说</button>
              </div>
            </div>
          </li>
        })}</ul>}
        </>
      )}
    </div>
  </Sheet>
}
