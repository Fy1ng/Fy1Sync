/**
 * Unified top-right notification bar for the entire app:
 * persistent status/error cards (e.g. Twitch commercial break, fullscreen failure),
 * saved-room streamer-live cards, and transient session notices.
 *
 * Rendered in the browser's top layer (`popover="manual"`) and portaled into the
 * genuinely topmost open modal `<dialog>` so drawers, panels, sheets, and fullscreen
 * video never bury or disable notifications.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Notice } from '../app/session'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import type { PlatformId } from '../core/types'
import { shouldShowErrorDetails } from '../core/errorDetails'
import { ErrorDetailsButton } from '../ui/ErrorDetails'
import { useFeedbackEntry } from '../ui/feedbackEntry'
import { Icon } from './kit'
import { applyScrollOffsets, canAnimateElement, cloneVisualSubtree, EASE_EXIT, EASE_OUT, supportsMotion } from './motion'
import {
  dismissSavedRoomLiveNotice,
  expireSavedRoomLiveNotice,
  holdSavedRoomLiveNotice,
  SAVED_ROOM_LIVE_NOTICE_MS,
  savedRoomLiveNoticeSpent,
  useSavedRoomLiveNotices,
  type SavedRoomLiveNotice,
} from './savedRooms'
import { PLATFORM_LABEL } from './sources'

export const SESSION_NOTICE_LIFETIME_MS = { info: 3500, warn: 9000, error: 0 } as const
const MAX_VISIBLE_SESSION_NOTICES = 3
/** Clears .topbar / .drawer-head without jumping when topbar chrome auto-fades. */
const DEFAULT_NOTICE_CLEARANCE_PX = 52
/** Horizontal lane width reserved for 340px cards + 12px right padding + 12px safety gap. */
const NOTICE_LANE_WIDTH_PX = 364
const MIN_NOTICE_STACK_HEIGHT_PX = 200

function computeNoticeClearance(container: HTMLElement, host: HTMLElement | null): number {
  if (typeof window === 'undefined' || window.innerWidth <= 0 || window.innerHeight <= 0) {
    return DEFAULT_NOTICE_CLEARANCE_PX
  }
  const noticeTop = Number.parseFloat(getComputedStyle(container).getPropertyValue('--notice-top')) || 0
  const containerRect = container.getBoundingClientRect()
  const laneWidth = Math.max(NOTICE_LANE_WIDTH_PX, Math.ceil(containerRect.width) + 12)
  const laneLeft = window.innerWidth - laneWidth
  const maxAllowedBottom = Math.max(noticeTop + DEFAULT_NOTICE_CLEARANCE_PX, window.innerHeight - MIN_NOTICE_STACK_HEIGHT_PX - 12)
  let requiredBottom = noticeTop + DEFAULT_NOTICE_CLEARANCE_PX

  if (host) {
    const head = host.querySelector<HTMLElement>('.sheet-head')
    const rect = head?.getBoundingClientRect()
    if (rect && rect.width > 0 && rect.height > 0 && rect.right > laneLeft && Math.ceil(rect.bottom) + 4 <= maxAllowedBottom) {
      requiredBottom = Math.max(requiredBottom, Math.ceil(rect.bottom) + 4)
    }
  } else {
    const stackHeight = Math.max(container.scrollHeight || containerRect.height || 0, MIN_NOTICE_STACK_HEIGHT_PX)
    const floatingHeads: DOMRect[] = []
    for (const head of document.querySelectorAll<HTMLElement>('.xs-window:not(.is-wall-slot) > .xs-head')) {
      const rect = head.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && rect.right > laneLeft && Math.ceil(rect.bottom) + 4 <= maxAllowedBottom) {
        floatingHeads.push(rect)
      }
    }
    floatingHeads.sort((a, b) => a.top - b.top)
    for (const rect of floatingHeads) {
      if (rect.top < requiredBottom + stackHeight) {
        requiredBottom = Math.max(requiredBottom, Math.ceil(rect.bottom) + 4)
      }
    }
  }

  return Math.max(DEFAULT_NOTICE_CLEARANCE_PX, Math.round(Math.min(maxAllowedBottom, requiredBottom) - noticeTop))
}

/** Chromium has native popovers; jsdom (the unit tests) does not, and gets a plain fixed box. */
const NATIVE_POPOVER = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype

/** jsdom knows neither showModal nor :modal; there an open dialog stands in for a modal one. */
const MODAL_SELECTOR = (() => {
  try { return typeof CSS !== 'undefined' && CSS.supports('selector(:modal)') } catch { return false }
})()

export interface PersistentNoticeAction {
  label: string
  tone?: 'solid' | 'quiet'
  disabled?: boolean
  onClick: () => void
}

export interface PersistentNotice {
  id: string
  kind: Notice['kind']
  accent?: 'ok'
  text: string
  /** Stable deduplication key for screen-reader announcements when copy contains volatile numbers. */
  announceKey?: string
  detail?: unknown
  role?: 'status' | 'alert'
  ariaLabel?: string
  dismissLabel?: string
  dismissDisabled?: boolean
  onDismiss?: () => void
  actions?: readonly PersistentNoticeAction[]
}

interface SessionNoticeGroup {
  key: string
  head: Notice
  ids: number[]
  visible: boolean
}

interface GroupTimerState {
  maxHeadId: number
  spent: number
  since: number | null
  pointerHeld: boolean
  focusHeld: boolean
  expanded: boolean
}

type SessionHoldReason = 'pointer' | 'focus' | 'expanded'

function isHovered(node: HTMLElement | null): boolean {
  if (!node || !NATIVE_POPOVER) return false
  try { return node.matches(':hover') } catch { return false }
}

function isActiveModal(node: Element): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false
  if (node.tagName !== 'DIALOG' || !node.isConnected || !node.hasAttribute('open')) return false
  if (!MODAL_SELECTOR) return true
  try { return node.matches(':modal') } catch { return false }
}

function pushModalToTop(stack: HTMLElement[], dialog: HTMLElement): void {
  const index = stack.indexOf(dialog)
  if (index !== -1) stack.splice(index, 1)
  stack.push(dialog)
}

function collectModalsInNode(node: Node, out: HTMLElement[]): void {
  if (!(node instanceof Element)) return
  if (isActiveModal(node)) out.push(node)
  for (const dialog of node.querySelectorAll('dialog[open]')) {
    if (isActiveModal(dialog)) out.push(dialog)
  }
}

let sharedModalStack: HTMLElement[] = []
let sharedModalObserver: MutationObserver | null = null
const sharedModalListeners = new Set<() => void>()

function reconcileSharedModalStack(records?: MutationRecord[]): HTMLElement | null {
  const stack = sharedModalStack.filter(dialog => isActiveModal(dialog))
  if (records) {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof Element) {
        if (record.oldValue === null && isActiveModal(record.target)) {
          pushModalToTop(stack, record.target)
        }
      } else if (record.type === 'childList') {
        const added: HTMLElement[] = []
        for (const child of record.addedNodes) collectModalsInNode(child, added)
        for (const dialog of added) pushModalToTop(stack, dialog)
      }
    }
  }
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    if (isActiveModal(dialog) && !stack.includes(dialog)) stack.push(dialog)
  }
  sharedModalStack = stack
  return stack.at(-1) ?? null
}

function hasRelevantModalMutation(records: readonly MutationRecord[]): boolean {
  if (sharedModalStack.some(dialog => !isActiveModal(dialog))) return true
  for (const record of records) {
    if (record.type === 'attributes') {
      if (record.target instanceof Element && record.target.tagName === 'DIALOG') return true
    } else if (record.type === 'childList') {
      for (const node of record.addedNodes) {
        if (
          node instanceof Element
          && (node.tagName === 'DIALOG' || (node.childElementCount > 0 && node.getElementsByTagName('dialog').length > 0))
        ) {
          return true
        }
      }
    }
  }
  return false
}

function isHostSyncedWithModals(host: HTMLElement | null): boolean {
  if (sharedModalObserver) {
    const pending = sharedModalObserver.takeRecords()
    if (pending.length > 0 && hasRelevantModalMutation(pending)) {
      reconcileSharedModalStack(pending)
      for (const listener of sharedModalListeners) listener()
    }
  }
  const openModals: HTMLElement[] = []
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    if (isActiveModal(dialog)) openModals.push(dialog)
  }
  if (openModals.length === 0) return host === null
  if (!host || !openModals.includes(host)) return false
  for (const dialog of openModals) {
    if (!sharedModalStack.includes(dialog)) return false
  }
  const activeStack = sharedModalStack.filter(dialog => isActiveModal(dialog))
  return activeStack.at(-1) === host
}

/**
 * Tracks the topmost open modal `<dialog>` in chronological opening order (using a shared ref-counted
 * MutationObserver and MutationRecord order so reverse-DOM-order modals opened within the same task
 * still resolve to the actually last-opened dialog).
 * Everything outside a modal dialog is inert, so while one is open notifications portal into it.
 */
function useModalHost(active: boolean): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    if (!active) {
      setHost(null)
      return
    }
    const update = (): void => setHost(sharedModalStack.at(-1) ?? null)
    sharedModalListeners.add(update)
    if (!sharedModalObserver) {
      sharedModalObserver = new MutationObserver(records => {
        if (!hasRelevantModalMutation(records)) return
        reconcileSharedModalStack(records)
        for (const listener of sharedModalListeners) listener()
      })
      sharedModalObserver.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['open'],
        attributeOldValue: true,
      })
    }
    reconcileSharedModalStack()
    update()
    return () => {
      sharedModalListeners.delete(update)
      if (sharedModalListeners.size === 0) {
        sharedModalObserver?.disconnect()
        sharedModalObserver = null
        sharedModalStack = []
      }
    }
  }, [active])

  return host
}

function dedupeSessionNotices(notices: readonly Notice[]): SessionNoticeGroup[] {
  const map = new Map<string, SessionNoticeGroup>()
  for (const notice of notices) {
    const key = JSON.stringify([notice.kind, notice.text, notice.detail ?? null])
    const existing = map.get(key)
    if (existing) {
      existing.ids.push(notice.id)
    } else {
      map.set(key, { key, head: notice, ids: [notice.id], visible: false })
    }
  }
  const groups = [...map.values()]
  for (let i = 0; i < groups.length; i += 1) {
    groups[i]!.visible = i < MAX_VISIBLE_SESSION_NOTICES
  }
  return groups
}

function isGroupHeld(state: GroupTimerState): boolean {
  return state.pointerHeld || state.focusHeld || state.expanded
}

function groupSpent(state: GroupTimerState, lifetime: number, now = Date.now()): number {
  if (lifetime <= 0) return 0
  return Math.max(0, Math.min(lifetime, state.spent + (state.since === null ? 0 : now - state.since)))
}

export function NotificationCenter({
  persistentNotices,
  label = '通知栏',
}: {
  persistentNotices?: readonly PersistentNotice[]
  label?: string
}): React.ReactNode {
  const session = useSession()
  const { notices } = useSessionSnapshot()
  const liveNotices = useSavedRoomLiveNotices()
  const dismissSessionNotice = useCallback((id: number) => {
    session.dismissNotice(id)
  }, [session])
  return (
    <NotificationRack
      liveNotices={liveNotices}
      sessionNotices={notices}
      onDismissSessionNotice={dismissSessionNotice}
      persistentNotices={persistentNotices}
      label={label}
      keepLiveRegionMounted
    />
  )
}

export function NotificationRack({
  liveNotices = EMPTY_LIVE_NOTICES,
  sessionNotices = EMPTY_SESSION_NOTICES,
  onDismissSessionNotice,
  persistentNotices = EMPTY_PERSISTENT_NOTICES,
  label = '通知栏',
  keepLiveRegionMounted = false,
}: {
  liveNotices?: readonly SavedRoomLiveNotice[]
  sessionNotices?: readonly Notice[]
  onDismissSessionNotice?: (id: number) => void
  persistentNotices?: readonly PersistentNotice[]
  label?: string
  /** Keep an empty polite live region mounted in the active accessible host so even the first notice announces reliably. */
  keepLiveRegionMounted?: boolean
}): React.ReactNode {
  const groups = useMemo(() => dedupeSessionNotices(sessionNotices), [sessionNotices])
  const visibleGroups = useMemo(() => groups.filter(group => group.visible), [groups])
  const shown = persistentNotices.length > 0 || liveNotices.length > 0 || visibleGroups.length > 0
  const host = useModalHost(shown || keepLiveRegionMounted)
  const ref = useRef<HTMLDivElement | null>(null)

  // Session-notice timers & interactive holds live above the modal portal boundary so portal moves never reset them.
  const groupsByKeyRef = useRef<Map<string, SessionNoticeGroup>>(new Map())
  const timersRef = useRef<Map<string, GroupTimerState>>(new Map())
  const timeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const onDismissRef = useRef(onDismissSessionNotice)
  onDismissRef.current = onDismissSessionNotice
  const [, setTick] = useState(0)
  const [persistentExpanded, setPersistentExpanded] = useState<ReadonlySet<string>>(() => new Set())

  // Accessible polite & assertive announcers (outside card chrome & raw JSON details; cleared across modal transitions).
  const announcedIdsRef = useRef<Set<string>>(new Set())
  const politeCurrentIdsRef = useRef<Set<string>>(new Set())
  const assertiveCurrentIdsRef = useRef<Set<string>>(new Set())
  const announcementSeqRef = useRef(0)
  const [politeAnnouncement, setPoliteAnnouncement] = useState('')
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState('')
  const prevHostRef = useRef<HTMLElement | null>(host)

  const clearGroupTimeout = useCallback((key: string): void => {
    const timer = timeoutsRef.current.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      timeoutsRef.current.delete(key)
    }
  }, [])

  const scheduleGroupTimeout = useCallback((groupKey: string, scheduledHeadId: number, lifetime: number, delayMs: number): void => {
    clearGroupTimeout(groupKey)
    const timer = setTimeout(() => {
      timeoutsRef.current.delete(groupKey)
      const currentGroup = groupsByKeyRef.current.get(groupKey)
      const currentState = timersRef.current.get(groupKey)
      if (!currentGroup || !currentState) return
      if (currentGroup.head.id !== scheduledHeadId) return
      if (currentState.since === null || isGroupHeld(currentState)) return
      const elapsed = groupSpent(currentState, lifetime, Date.now())
      if (elapsed < lifetime) {
        scheduleGroupTimeout(groupKey, scheduledHeadId, lifetime, lifetime - elapsed)
        return
      }
      for (const id of currentGroup.ids) onDismissRef.current?.(id)
    }, Math.max(0, delayMs))
    timeoutsRef.current.set(groupKey, timer)
  }, [clearGroupTimeout])

  const syncGroupTimeout = useCallback((group: SessionNoticeGroup, state: GroupTimerState, now = Date.now()): void => {
    const lifetime = SESSION_NOTICE_LIFETIME_MS[group.head.kind]
    if (lifetime <= 0 || state.since === null || isGroupHeld(state)) {
      clearGroupTimeout(group.key)
      return
    }
    const remaining = Math.max(0, lifetime - groupSpent(state, lifetime, now))
    scheduleGroupTimeout(group.key, group.head.id, lifetime, remaining)
  }, [clearGroupTimeout, scheduleGroupTimeout])

  const setSessionHold = useCallback((groupKey: string, reason: SessionHoldReason, value: boolean): void => {
    const group = groupsByKeyRef.current.get(groupKey)
    const state = timersRef.current.get(groupKey)
    if (!group || !state) return
    const nextPointer = reason === 'pointer' ? value : state.pointerHeld
    const nextFocus = reason === 'focus' ? value : state.focusHeld
    const nextExpanded = reason === 'expanded' ? value : state.expanded
    if (nextPointer === state.pointerHeld && nextFocus === state.focusHeld && nextExpanded === state.expanded) return

    const now = Date.now()
    const lifetime = SESSION_NOTICE_LIFETIME_MS[group.head.kind]
    const wasHeld = isGroupHeld(state)
    const nextHeld = nextPointer || nextFocus || nextExpanded

    state.pointerHeld = nextPointer
    state.focusHeld = nextFocus
    state.expanded = nextExpanded
    if (lifetime > 0) {
      if (!wasHeld && nextHeld) {
        state.spent = groupSpent(state, lifetime, now)
        state.since = null
      } else if (wasHeld && !nextHeld) {
        state.since = now
      }
    }
    syncGroupTimeout(group, state, now)
    setTick(count => count + 1)
  }, [syncGroupTimeout])

  const setSessionHoldRef = useRef(setSessionHold)
  setSessionHoldRef.current = setSessionHold

  const dismissSessionGroup = useCallback((groupKey: string): void => {
    const currentGroup = groupsByKeyRef.current.get(groupKey)
    clearGroupTimeout(groupKey)
    timersRef.current.delete(groupKey)
    if (!currentGroup) return
    for (const id of currentGroup.ids) onDismissRef.current?.(id)
  }, [clearGroupTimeout])

  useLayoutEffect(() => {
    const now = Date.now()
    const nextGroupsByKey = new Map<string, SessionNoticeGroup>()
    for (const group of groups) nextGroupsByKey.set(group.key, group)
    groupsByKeyRef.current = nextGroupsByKey

    // Remove state and timers for groups that are no longer present.
    for (const key of [...timersRef.current.keys()]) {
      if (!nextGroupsByKey.has(key)) {
        clearGroupTimeout(key)
        timersRef.current.delete(key)
      }
    }

    let stateChanged = false
    for (const group of groups) {
      const lifetime = SESSION_NOTICE_LIFETIME_MS[group.head.kind]
      let state = timersRef.current.get(group.key)
      if (!state) {
        state = {
          maxHeadId: group.head.id,
          spent: 0,
          since: lifetime > 0 ? now : null,
          pointerHeld: false,
          focusHeld: false,
          expanded: false,
        }
        timersRef.current.set(group.key, state)
        stateChanged = true
      } else {
        // Refresh countdown ONLY when a genuinely newer notice ID arrives for this group.
        // External dismissal of the previous head can resurface an older ID (< maxHeadId) which must not refresh.
        if (group.head.id > state.maxHeadId) {
          state.maxHeadId = group.head.id
          state.spent = 0
          state.since = lifetime > 0 && !isGroupHeld(state) ? now : null
          stateChanged = true
        }
        // Hidden overflow groups cannot stay paused by UI interactions.
        if (!group.visible && (state.pointerHeld || state.focusHeld || state.expanded)) {
          state.pointerHeld = false
          state.focusHeld = false
          state.expanded = false
          if (lifetime > 0 && state.since === null) state.since = now
          stateChanged = true
        }
      }
      syncGroupTimeout(group, state, now)
    }

    if (stateChanged) setTick(count => count + 1)
  }, [groups, clearGroupTimeout, syncGroupTimeout])

  useEffect(() => () => {
    for (const timer of timeoutsRef.current.values()) clearTimeout(timer)
    timeoutsRef.current.clear()
  }, [])

  // Prune expanded state for persistent notices that have gone away.
  useEffect(() => {
    setPersistentExpanded(current => {
      if (current.size === 0) return current
      const activeIds = new Set(persistentNotices.map(item => item.id))
      let changed = false
      const next = new Set<string>()
      for (const id of current) {
        if (activeIds.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : current
    })
  }, [persistentNotices])

  // Clear live-region text across modal host transitions so moving the announcers never re-reads old notices.
  useLayoutEffect(() => {
    if (prevHostRef.current !== host) {
      prevHostRef.current = host
      politeCurrentIdsRef.current.clear()
      assertiveCurrentIdsRef.current.clear()
      setPoliteAnnouncement('')
      setAssertiveAnnouncement('')
    }
  }, [host])

  // Announce newly arrived notifications via the dedicated live regions (summaries only, no button/JSON noise).
  // Defer consuming IDs if a newly opened modal has already made `host` inert and the host swap is pending.
  useEffect(() => {
    if (shown || keepLiveRegionMounted) {
      if (!isHostSyncedWithModals(host)) return
    }

    const activePolite: Array<{ logicalId: string; summary: string }> = []
    const activeAssertive: Array<{ logicalId: string; summary: string }> = []
    for (const item of persistentNotices) {
      const entry = { logicalId: `persistent:${item.id}:${item.announceKey ?? item.text}`, summary: item.text }
      if (item.role === 'alert') activeAssertive.push(entry)
      else activePolite.push(entry)
    }
    for (const notice of liveNotices) {
      const platform = PLATFORM_LABEL[notice.platform as PlatformId] ?? '其他平台'
      const titleSuffix = notice.title ? `：${notice.title}` : ''
      activePolite.push({
        logicalId: `live:${notice.key}`,
        summary: `${notice.name}（${platform}）已开播${titleSuffix}`,
      })
    }
    for (const group of visibleGroups) {
      activePolite.push({
        logicalId: `session:${group.head.id}`,
        summary: group.head.text,
      })
    }

    const allActiveIds = new Set<string>([
      ...activePolite.map(entry => entry.logicalId),
      ...activeAssertive.map(entry => entry.logicalId),
    ])
    for (const id of [...announcedIdsRef.current]) {
      if (!allActiveIds.has(id)) announcedIdsRef.current.delete(id)
    }

    const newPolite: Array<{ logicalId: string; summary: string }> = []
    for (const entry of activePolite) {
      if (!announcedIdsRef.current.has(entry.logicalId)) {
        announcedIdsRef.current.add(entry.logicalId)
        newPolite.push(entry)
      }
    }
    if (newPolite.length > 0) {
      politeCurrentIdsRef.current = new Set(newPolite.map(entry => entry.logicalId))
      const formatted = newPolite.map(entry => `通知：${entry.summary}`).join('；')
      setPoliteAnnouncement(current => {
        if (current !== formatted) return formatted
        announcementSeqRef.current += 1
        return announcementSeqRef.current % 2 === 1 ? `${formatted}\u200B` : formatted
      })
    } else if (
      politeCurrentIdsRef.current.size > 0
      && ![...politeCurrentIdsRef.current].some(id => allActiveIds.has(id))
    ) {
      politeCurrentIdsRef.current.clear()
      setPoliteAnnouncement('')
    }

    const newAssertive: Array<{ logicalId: string; summary: string }> = []
    for (const entry of activeAssertive) {
      if (!announcedIdsRef.current.has(entry.logicalId)) {
        announcedIdsRef.current.add(entry.logicalId)
        newAssertive.push(entry)
      }
    }
    if (newAssertive.length > 0) {
      assertiveCurrentIdsRef.current = new Set(newAssertive.map(entry => entry.logicalId))
      const formatted = newAssertive.map(entry => `警告：${entry.summary}`).join('；')
      setAssertiveAnnouncement(current => {
        if (current !== formatted) return formatted
        announcementSeqRef.current += 1
        return announcementSeqRef.current % 2 === 1 ? `${formatted}\u200B` : formatted
      })
    } else if (
      assertiveCurrentIdsRef.current.size > 0
      && ![...assertiveCurrentIdsRef.current].some(id => allActiveIds.has(id))
    ) {
      assertiveCurrentIdsRef.current.clear()
      setAssertiveAnnouncement('')
    }
  }, [persistentNotices, liveNotices, visibleGroups, host, shown, keepLiveRegionMounted])

  // Track rendered cards for smooth FLIP reflow (both upward on dismiss and downward on prepend/expand)
  // and sanitized top-layer exit ghosts, without ever delaying React unmount or replaying enter on modal swaps.
  const seenCardIdsRef = useRef<Set<string>>(new Set())
  const prevCardSnapshotsRef = useRef<Map<string, { node: HTMLElement; rect: { left: number; top: number; width: number; height: number } }>>(new Map())
  const flipAnimationsRef = useRef<Map<string, Animation>>(new Map())
  const ghostLayerRef = useRef<HTMLDivElement | null>(null)
  const ghostTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const ghostAnimationsRef = useRef<Set<Animation>>(new Set())
  const motionHostRef = useRef<HTMLElement | null>(host)

  const clearNoticeGhosts = useCallback((): void => {
    for (const timer of ghostTimersRef.current) clearTimeout(timer)
    ghostTimersRef.current.clear()
    for (const anim of ghostAnimationsRef.current) {
      try { anim.cancel() } catch { /* Ignore finished animations. */ }
    }
    ghostAnimationsRef.current.clear()
    const layer = ghostLayerRef.current
    ghostLayerRef.current = null
    if (layer) {
      if (NATIVE_POPOVER) {
        try { if (layer.matches(':popover-open')) layer.hidePopover() } catch { /* Ignore */ }
      }
      layer.remove()
    }
  }, [])

  const cancelFlipAnimations = useCallback((): void => {
    for (const anim of flipAnimationsRef.current.values()) {
      try { anim.cancel() } catch { /* Ignore */ }
    }
    flipAnimationsRef.current.clear()
  }, [])

  const readCardRestingRect = useCallback((
    card: HTMLElement,
    container: HTMLElement,
  ): { left: number; top: number; width: number; height: number } | null => {
    if (card.offsetHeight > 0 && card.offsetWidth > 0 && card.offsetParent === container) {
      const containerRect = container.getBoundingClientRect()
      return {
        left: containerRect.left + container.clientLeft + card.offsetLeft - container.scrollLeft,
        top: containerRect.top + container.clientTop + card.offsetTop - container.scrollTop,
        width: card.offsetWidth,
        height: card.offsetHeight,
      }
    }
    const rect = card.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  }, [])

  const captureLiveCardSnapshots = useCallback((): void => {
    const container = ref.current
    if (!container) return
    const next = new Map<string, { node: HTMLElement; rect: { left: number; top: number; width: number; height: number } }>()
    for (const child of container.children) {
      if (!(child instanceof HTMLElement)) continue
      const cardId = child.dataset.cardId
      if (!cardId) continue
      const rect = readCardRestingRect(child, container)
      if (rect) next.set(cardId, { node: child, rect })
    }
    prevCardSnapshotsRef.current = next
  }, [readCardRestingRect])

  const spawnNoticeExitGhost = useCallback((
    sourceNode: HTMLElement,
    rect: { left: number; top: number; width: number; height: number },
    portalHost: HTMLElement | null,
  ): void => {
    if (!supportsMotion() || rect.width <= 0 || rect.height <= 0) return
    const mountParent = portalHost && portalHost.isConnected
      ? portalHost
      : (document.querySelector<HTMLElement>('.studio') ?? document.body)
    if (!mountParent?.isConnected) return
    let layer = ghostLayerRef.current
    if (!layer || !layer.isConnected || layer.parentElement !== mountParent) {
      clearNoticeGhosts()
      layer = document.createElement('div')
      layer.className = 'notice-center notice-ghost-layer'
      layer.setAttribute('data-notice-center', 'ghost')
      layer.setAttribute('aria-hidden', 'true')
      ;(layer as HTMLElement & { inert?: boolean }).inert = true
      if (NATIVE_POPOVER) layer.setAttribute('popover', 'manual')
      mountParent.appendChild(layer)
      if (NATIVE_POPOVER) {
        try { layer.showPopover() } catch { /* Fallback fixed stacking. */ }
      }
      ghostLayerRef.current = layer
    }
    const { clone, scrollPairs } = cloneVisualSubtree(sourceNode)
    for (const bar of clone.querySelectorAll<HTMLElement>('.live-notice-time, .notice-time')) {
      bar.style.display = 'none'
    }
    clone.classList.add('is-exiting-ghost')
    clone.style.left = `${rect.left}px`
    clone.style.top = `${rect.top}px`
    clone.style.width = `${rect.width}px`
    clone.style.height = `${rect.height}px`
    layer.appendChild(clone)
    applyScrollOffsets(scrollPairs)
    if (!canAnimateElement(clone)) {
      clone.remove()
      if (layer.childElementCount === 0) clearNoticeGhosts()
      return
    }
    const anim = clone.animate(
      [
        { opacity: 1, transform: 'translateX(0) scale(1)' },
        { opacity: 0, transform: 'translateX(28px) scale(0.97)' },
      ],
      { duration: 170, easing: EASE_EXIT, fill: 'forwards' },
    )
    ghostAnimationsRef.current.add(anim)
    let cleaned = false
    const finish = (): void => {
      if (cleaned) return
      cleaned = true
      ghostAnimationsRef.current.delete(anim)
      ghostTimersRef.current.delete(timer)
      clearTimeout(timer)
      clone.remove()
      if (ghostLayerRef.current && ghostLayerRef.current.childElementCount === 0) {
        clearNoticeGhosts()
      }
    }
    const timer = setTimeout(finish, 250)
    ghostTimersRef.current.add(timer)
    anim.onfinish = finish
    anim.oncancel = finish
  }, [clearNoticeGhosts])

  const cardOrderSignature = useMemo(() => [
    ...persistentNotices.map(item => `p:${item.id}`),
    ...liveNotices.map(notice => `l:${notice.key}`),
    ...visibleGroups.map(group => `s:${group.key}`),
  ].join('\0'), [persistentNotices, liveNotices, visibleGroups])

  // Include same-ID persistent content/action updates so sibling cards FLIP smoothly when a card changes height.
  const cardLayoutSignature = useMemo(() => [
    ...persistentNotices.map(item => `p:${item.id}:${item.text}:${item.actions?.map(a => a.label).join(',') ?? ''}`),
    ...liveNotices.map(notice => `l:${notice.key}`),
    ...visibleGroups.map(group => `s:${group.key}`),
  ].join('\0'), [persistentNotices, liveNotices, visibleGroups])

  useLayoutEffect(() => {
    const hostChanged = motionHostRef.current !== host
    motionHostRef.current = host

    if (hostChanged) {
      cancelFlipAnimations()
      clearNoticeGhosts()
      prevCardSnapshotsRef.current.clear()
    }

    const activeIds = new Set<string>(cardOrderSignature ? cardOrderSignature.split('\0') : [])
    const container = ref.current
    const currentNodes = new Map<string, HTMLElement>()
    if (container) {
      for (const child of container.children) {
        if (child instanceof HTMLElement && child.dataset.cardId) {
          currentNodes.set(child.dataset.cardId, child)
        }
      }
    }

    const nextSnapshots = new Map<string, { node: HTMLElement; rect: { left: number; top: number; width: number; height: number } }>()

    if (!hostChanged && supportsMotion()) {
      // Spawn exit ghosts for cards removed since the previous layout commit.
      for (const [prevId, prev] of prevCardSnapshotsRef.current) {
        if (!activeIds.has(prevId)) {
          spawnNoticeExitGhost(prev.node, prev.rect, host)
        }
      }

      // Compute exact continuous FLIP deltas and capture un-transformed resting snapshots BEFORE starting new WAAPI animations.
      const pendingFlips: Array<{ cardId: string; el: HTMLElement; deltaY: number }> = []
      for (const [cardId, el] of currentNodes) {
        const prev = prevCardSnapshotsRef.current.get(cardId)
        const existingAnim = flipAnimationsRef.current.get(cardId)
        const beforeCancelTop = existingAnim ? el.getBoundingClientRect().top : null
        if (existingAnim) {
          existingAnim.cancel()
          flipAnimationsRef.current.delete(cardId)
        }
        const restingRect = container ? readCardRestingRect(el, container) : null
        if (restingRect) {
          nextSnapshots.set(cardId, { node: el, rect: restingRect })
        }
        if (!prev || !restingRect || !canAnimateElement(el)) continue
        // Preserve both the new layout delta (prev.rect.top - restingRect.top) AND any in-flight transform remainder.
        const inFlightOffset = beforeCancelTop !== null ? (beforeCancelTop - restingRect.top) : 0
        const deltaY = (prev.rect.top - restingRect.top) + inFlightOffset
        if (Math.abs(deltaY) > 0.5) {
          pendingFlips.push({ cardId, el, deltaY })
        }
      }

      for (const { cardId, el, deltaY } of pendingFlips) {
        const anim = el.animate(
          [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
          { duration: 200, easing: EASE_OUT },
        )
        flipAnimationsRef.current.set(cardId, anim)
        const forget = (): void => {
          if (flipAnimationsRef.current.get(cardId) === anim) flipAnimationsRef.current.delete(cardId)
        }
        anim.onfinish = forget
        anim.oncancel = forget
      }
      prevCardSnapshotsRef.current = nextSnapshots
    } else {
      captureLiveCardSnapshots()
    }

    // Prune seen IDs only when a card actually leaves the active stack (keeps them seen across modal portal swaps).
    for (const id of [...seenCardIdsRef.current]) {
      if (!activeIds.has(id)) seenCardIdsRef.current.delete(id)
    }
    for (const id of activeIds) seenCardIdsRef.current.add(id)
  }, [cardOrderSignature, cardLayoutSignature, host, persistentExpanded, cancelFlipAnimations, clearNoticeGhosts, spawnNoticeExitGhost, readCardRestingRect, captureLiveCardSnapshots])

  // Keep snapshot rects synchronized during container scrolling or async card height changes (e.g. error details expansion).
  useEffect(() => {
    const container = ref.current
    if (!shown || !container) return
    const onScroll = (): void => { captureLiveCardSnapshots() }
    container.addEventListener('scroll', onScroll, { passive: true })
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => { captureLiveCardSnapshots() })
      observer.observe(container)
      for (const child of container.children) {
        if (child instanceof HTMLElement && child.dataset.cardId) observer.observe(child)
      }
    }
    return () => {
      container.removeEventListener('scroll', onScroll)
      observer?.disconnect()
    }
  }, [shown, host, cardOrderSignature, captureLiveCardSnapshots])

  useEffect(() => () => {
    cancelFlipAnimations()
    clearNoticeGhosts()
  }, [cancelFlipAnimations, clearNoticeGhosts])

  // Keep the notification stack clear of the active modal sheet header close button and top-right floating stream headers.
  useLayoutEffect(() => {
    const node = ref.current
    if (!shown || !node) return
    let disposed = false
    let scheduled = false
    let lastClearance = -1
    const syncClearance = (): void => {
      if (disposed || !node.isConnected) return
      const next = computeNoticeClearance(node, host)
      if (next === lastClearance) return
      lastClearance = next
      node.style.setProperty('--notice-clearance', `${next}px`)
    }
    const scheduleSync = (): void => {
      if (disposed || scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        syncClearance()
      })
    }
    syncClearance()
    scheduleSync()
    window.addEventListener('resize', scheduleSync)
    document.addEventListener('fullscreenchange', scheduleSync)
    node.addEventListener('toggle', scheduleSync, true)
    let resizeObserver: ResizeObserver | null = null
    let mutationObserver: MutationObserver | null = null
    const onAnimationEnd = (): void => syncClearance()
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleSync)
      for (const child of node.children) {
        if (child instanceof HTMLElement && child.dataset.cardId) resizeObserver.observe(child)
      }
      if (host) {
        resizeObserver.observe(host)
        const head = host.querySelector('.sheet-head')
        if (head) resizeObserver.observe(head)
      }
    }
    if (host) {
      host.addEventListener('animationend', onAnimationEnd)
    } else if (typeof MutationObserver !== 'undefined') {
      const stage = document.querySelector('.streams-stage')
      if (stage) {
        const windowObserver = new MutationObserver(scheduleSync)
        const containerObserver = new MutationObserver(() => {
          observeFloatingWindows()
          scheduleSync()
        })
        const observeFloatingWindows = (): void => {
          windowObserver.disconnect()
          containerObserver.disconnect()
          for (const child of stage.children) {
            if (!(child instanceof HTMLElement)) continue
            if (child.classList.contains('extra-streams') || child.classList.contains('xs-wall-windows')) {
              containerObserver.observe(child, { childList: true, attributes: true, attributeFilter: ['class'] })
              for (const win of child.children) {
                if (win instanceof HTMLElement && win.classList.contains('xs-window')) {
                  windowObserver.observe(win, { attributes: true, attributeFilter: ['class', 'style'] })
                }
              }
            } else if (child.classList.contains('xs-window')) {
              windowObserver.observe(child, { attributes: true, attributeFilter: ['class', 'style'] })
            }
          }
        }
        observeFloatingWindows()
        const stageObserver = new MutationObserver(() => {
          observeFloatingWindows()
          scheduleSync()
        })
        stageObserver.observe(stage, { childList: true })
        mutationObserver = {
          disconnect: () => {
            stageObserver.disconnect()
            containerObserver.disconnect()
            windowObserver.disconnect()
          },
        } as MutationObserver
      }
    }
    return () => {
      disposed = true
      scheduled = false
      window.removeEventListener('resize', scheduleSync)
      document.removeEventListener('fullscreenchange', scheduleSync)
      node.removeEventListener('toggle', scheduleSync, true)
      host?.removeEventListener('animationend', onAnimationEnd)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [shown, host, cardOrderSignature, persistentExpanded])

  // Keep the notification bar at the top of the browser top layer above popovers, sheets, and fullscreen video.
  useLayoutEffect(() => {
    const node = ref.current
    if (!shown || !node || !NATIVE_POPOVER) return
    const raise = (): void => {
      if (!node.isConnected) return
      try {
        if (node.matches(':popover-open')) node.hidePopover()
        node.showPopover()
      } catch {
        return
      }
      // Re-raising can swallow pointerleave; release stale pointer holds only (preserve focus & expanded holds).
      for (const card of node.querySelectorAll<HTMLElement>('.live-notice[data-pointer-held="true"]')) {
        const key = card.dataset.noticeKey
        if (key && !isHovered(card)) holdSavedRoomLiveNotice(key, false, 'pointer')
      }
      for (const card of node.querySelectorAll<HTMLElement>('.toast[data-pointer-held="true"]')) {
        const groupKey = card.dataset.groupKey
        if (groupKey && !isHovered(card)) setSessionHoldRef.current(groupKey, 'pointer', false)
      }
    }
    raise()
    const onToggle = (event: Event): void => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (target === node || target.hasAttribute('data-notice-center')) return
      if (target.classList.contains('studio-tooltip') || target.getAttribute('role') === 'tooltip') return
      if (!target.hasAttribute('popover')) return
      if ((event as ToggleEvent).newState === 'open') raise()
    }
    document.addEventListener('toggle', onToggle, true)
    document.addEventListener('fullscreenchange', raise)
    return () => {
      document.removeEventListener('toggle', onToggle, true)
      document.removeEventListener('fullscreenchange', raise)
    }
  }, [shown, host])

  if (!shown && !keepLiveRegionMounted) return null

  // Always keep the same Fragment structure so the pre-mounted polite/assertive live-region DOM nodes
  // retain their exact element identity across empty <-> populated transitions.
  const content = (
    <>
      <div className="notice-sr-only" aria-live="polite" aria-atomic="true">{politeAnnouncement}</div>
      <div className="notice-sr-only" aria-live="assertive" aria-atomic="true">{assertiveAnnouncement}</div>
      {shown && (
        <div
          ref={ref}
          data-notice-center="true"
          className="notice-center live-notices toasts"
          popover={NATIVE_POPOVER ? 'manual' : undefined}
          role="region"
          aria-label={label}
        >
          {persistentNotices.map(item => (
            <PersistentNoticeCard
              key={item.id}
              cardId={`p:${item.id}`}
              suppressEnter={seenCardIdsRef.current.has(`p:${item.id}`)}
              item={item}
              expanded={persistentExpanded.has(item.id)}
              onExpandedChange={open => setPersistentExpanded(current => {
                const next = new Set(current)
                if (open) next.add(item.id)
                else next.delete(item.id)
                return next
              })}
            />
          ))}
          {liveNotices.map(notice => (
            <LiveNoticeCard
              key={notice.key}
              cardId={`l:${notice.key}`}
              suppressEnter={seenCardIdsRef.current.has(`l:${notice.key}`)}
              notice={notice}
            />
          ))}
          {visibleGroups.map(group => {
            const timerState = timersRef.current.get(group.key)
            const lifetime = SESSION_NOTICE_LIFETIME_MS[group.head.kind]
            const pointerHeld = timerState?.pointerHeld ?? false
            const focusHeld = timerState?.focusHeld ?? false
            const expanded = timerState?.expanded ?? false
            const held = pointerHeld || focusHeld || expanded
            const since = timerState ? timerState.since : (lifetime > 0 ? Date.now() : null)
            const spent = timerState ? groupSpent(timerState, lifetime) : 0
            const maxHeadId = timerState?.maxHeadId ?? group.head.id
            const cardId = `s:${group.key}`
            return (
              <SessionNoticeCard
                key={group.key}
                cardId={cardId}
                suppressEnter={seenCardIdsRef.current.has(cardId)}
                groupKey={group.key}
                notice={group.head}
                lifetime={lifetime}
                maxHeadId={maxHeadId}
                spent={spent}
                since={since}
                pointerHeld={pointerHeld}
                held={held}
                expanded={expanded}
                onHold={setSessionHold}
                onDismiss={dismissSessionGroup}
              />
            )
          })}
        </div>
      )}
    </>
  )
  return host ? createPortal(content, host) : content
}

/**
 * Captures the exact elapsed milliseconds once per mount (and whenever its key changes on pause/resume/refresh),
 * so unrelated parent re-renders never shift an active CSS animation while portal remounts and overflow-to-visible
 * transitions stay synchronized with the real remaining timer.
 */
function CountdownBar({
  durationMs,
  initialSpentMs,
  className,
}: {
  durationMs: number
  initialSpentMs: number
  className: string
}): React.ReactNode {
  const [capturedSpent] = useState(() => initialSpentMs)
  return (
    <span
      className={className}
      aria-hidden="true"
      style={{ animationDuration: `${durationMs}ms`, animationDelay: `-${capturedSpent}ms` }}
    />
  )
}

function PersistentNoticeCard({
  cardId,
  suppressEnter,
  item,
  expanded,
  onExpandedChange,
}: {
  cardId: string
  suppressEnter: boolean
  item: PersistentNotice
  expanded: boolean
  onExpandedChange: (open: boolean) => void
}): React.ReactNode {
  // Latch initial mount decision so immediate announcement re-renders never cancel the CSS enter animation.
  const [noEnter] = useState(suppressEnter)
  const openFeedback = useFeedbackEntry()
  const hasActions = Boolean(item.actions && item.actions.length > 0)
  const canReport = Boolean(openFeedback && item.kind !== 'info' && item.detail !== undefined && shouldShowErrorDetails(item.detail, undefined, item.text))
  return (
    <div
      className={`toast is-${item.kind} is-persistent${item.accent ? ` is-${item.accent}` : ''}${hasActions ? ' has-actions' : ''}`}
      data-card-id={cardId}
      data-no-enter={noEnter ? 'true' : undefined}
      role={item.role}
      aria-live={item.role ? 'off' : undefined}
      aria-label={item.ariaLabel}
    >
      <span>
        {item.text}
        {item.kind !== 'info' && item.detail !== undefined && (
          <ErrorDetailsButton
            error={item.detail}
            summary={item.text}
            open={expanded}
            onOpenChange={onExpandedChange}
          />
        )}
        {canReport && (
          <button
            type="button"
            className="error-details-toggle"
            onClick={event => {
              event.stopPropagation()
              openFeedback?.({ summary: item.text, detail: item.detail })
            }}
          >
            反馈问题
          </button>
        )}
      </span>
      {item.onDismiss && (
        <button
          type="button"
          className="toast-dismiss"
          aria-label={item.dismissLabel ?? '关闭提示'}
          title="关闭"
          disabled={item.dismissDisabled}
          onClick={item.onDismiss}
        >
          <Icon name="close" />
        </button>
      )}
      {hasActions && (
        <div className="toast-actions">
          {item.actions!.map(action => (
            <button
              key={action.label}
              type="button"
              className={`toast-action${action.tone === 'solid' ? ' is-solid' : ''}`}
              disabled={action.disabled}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function SessionNoticeCard({
  cardId,
  suppressEnter,
  groupKey,
  notice,
  lifetime,
  maxHeadId,
  spent,
  since,
  pointerHeld,
  held,
  expanded,
  onHold,
  onDismiss,
}: {
  cardId: string
  suppressEnter: boolean
  groupKey: string
  notice: Notice
  lifetime: number
  maxHeadId: number
  spent: number
  since: number | null
  pointerHeld: boolean
  held: boolean
  expanded: boolean
  onHold: (groupKey: string, reason: SessionHoldReason, value: boolean) => void
  onDismiss: (groupKey: string) => void
}): React.ReactNode {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [noEnter] = useState(suppressEnter)
  const openFeedback = useFeedbackEntry()
  const onHoldRef = useRef(onHold)
  onHoldRef.current = onHold
  const canReport = Boolean(openFeedback && notice.kind !== 'info' && notice.detail && shouldShowErrorDetails(notice.detail, undefined, notice.text))

  // Moving across a modal <dialog> portal unmounts the old card without firing pointerleave/blur.
  // Clear transient pointer & focus holds on unmount and only re-hold pointer if genuinely hovered on mount.
  useLayoutEffect(() => {
    if (isHovered(cardRef.current)) onHoldRef.current(groupKey, 'pointer', true)
    return () => {
      onHoldRef.current(groupKey, 'pointer', false)
      onHoldRef.current(groupKey, 'focus', false)
    }
  }, [groupKey])

  useEffect(() => {
    if (!pointerHeld) return
    const releaseIfOutside = (event: PointerEvent): void => {
      const card = cardRef.current
      if (!card) return
      const rect = card.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        onHoldRef.current(groupKey, 'pointer', false)
      }
    }
    const release = (): void => onHoldRef.current(groupKey, 'pointer', false)
    document.addEventListener('pointermove', releaseIfOutside, true)
    window.addEventListener('blur', release)
    return () => {
      document.removeEventListener('pointermove', releaseIfOutside, true)
      window.removeEventListener('blur', release)
    }
  }, [pointerHeld, groupKey])

  return (
    <div
      ref={cardRef}
      className={`toast is-${notice.kind}${lifetime > 0 ? ' has-timer' : ''}`}
      data-card-id={cardId}
      data-no-enter={noEnter ? 'true' : undefined}
      data-held={held}
      data-pointer-held={pointerHeld}
      data-group-key={groupKey}
      onPointerEnter={() => onHold(groupKey, 'pointer', true)}
      onPointerLeave={() => onHold(groupKey, 'pointer', false)}
      onFocus={() => onHold(groupKey, 'focus', true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onHold(groupKey, 'focus', false)
        }
      }}
    >
      <span>
        {notice.text}
        {notice.kind !== 'info' && notice.detail && (
          <ErrorDetailsButton
            error={notice.detail}
            summary={notice.text}
            open={expanded}
            onOpenChange={open => onHold(groupKey, 'expanded', open)}
          />
        )}
        {canReport && (
          <button
            type="button"
            className="error-details-toggle"
            onClick={event => {
              event.stopPropagation()
              openFeedback?.({ summary: notice.text, detail: notice.detail })
            }}
          >
            反馈问题
          </button>
        )}
      </span>
      <button
        type="button"
        className="toast-dismiss"
        aria-label="关闭提示"
        title="关闭"
        onClick={() => onDismiss(groupKey)}
      >
        <Icon name="close" />
      </button>
      {lifetime > 0 && (
        <CountdownBar
          key={`${maxHeadId}:${since ?? 'held'}`}
          className="notice-time live-notice-time"
          durationMs={lifetime}
          initialSpentMs={spent}
        />
      )}
    </div>
  )
}

function LiveNoticeCard({ cardId, suppressEnter, notice }: { cardId: string; suppressEnter: boolean; notice: SavedRoomLiveNotice }): React.ReactNode {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [noEnter] = useState(suppressEnter)
  const held = notice.since === null

  // Moving across a modal <dialog> portal unmounts the old card without firing pointerleave/blur.
  // Release pointer & focus holds on unmount and only re-hold pointer if genuinely resting over the new node.
  useLayoutEffect(() => {
    if (isHovered(cardRef.current)) holdSavedRoomLiveNotice(notice.key, true, 'pointer')
    return () => {
      holdSavedRoomLiveNotice(notice.key, false, 'pointer')
      holdSavedRoomLiveNotice(notice.key, false, 'focus')
    }
  }, [notice.key])

  useEffect(() => {
    if (!notice.pointerHeld) return
    const releaseIfOutside = (event: PointerEvent): void => {
      const card = cardRef.current
      if (!card) return
      const rect = card.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        holdSavedRoomLiveNotice(notice.key, false, 'pointer')
      }
    }
    const release = (): void => holdSavedRoomLiveNotice(notice.key, false, 'pointer')
    document.addEventListener('pointermove', releaseIfOutside, true)
    window.addEventListener('blur', release)
    return () => {
      document.removeEventListener('pointermove', releaseIfOutside, true)
      window.removeEventListener('blur', release)
    }
  }, [notice.pointerHeld, notice.key])

  useEffect(() => {
    if (held) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const arm = (delayMs: number): void => {
      timer = setTimeout(() => {
        timer = null
        const remaining = expireSavedRoomLiveNotice(notice.key)
        if (remaining > 0) arm(remaining)
      }, Math.max(0, delayMs))
    }
    arm(SAVED_ROOM_LIVE_NOTICE_MS - savedRoomLiveNoticeSpent(notice))
    return () => { if (timer !== null) clearTimeout(timer) }
  }, [held, notice])

  const platform = PLATFORM_LABEL[notice.platform as PlatformId] ?? '其他平台'
  return (
    <div
      ref={cardRef}
      className="live-notice"
      data-card-id={cardId}
      data-no-enter={noEnter ? 'true' : undefined}
      role="status"
      aria-live="off"
      aria-label={`${notice.name}（${platform}）已开播`}
      data-held={held}
      data-pointer-held={notice.pointerHeld}
      data-notice-key={notice.key}
      onPointerEnter={() => holdSavedRoomLiveNotice(notice.key, true, 'pointer')}
      onPointerLeave={() => holdSavedRoomLiveNotice(notice.key, false, 'pointer')}
      onFocus={() => holdSavedRoomLiveNotice(notice.key, true, 'focus')}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          holdSavedRoomLiveNotice(notice.key, false, 'focus')
        }
      }}
    >
      {notice.avatarUrl
        ? <img className="live-notice-avatar" src={notice.avatarUrl} alt="" draggable={false} onError={event => { event.currentTarget.style.visibility = 'hidden' }} />
        : <span className="live-notice-avatar is-placeholder" aria-hidden="true">{notice.name.slice(0, 1)}</span>}
      <span className="live-notice-copy">
        <span className="live-notice-name">{notice.name}<small>{platform}</small></span>
        <span className="live-notice-what"><b>已开播</b>{notice.title && <span>{notice.title}</span>}</span>
      </span>
      <button
        type="button"
        className="icon-btn small"
        aria-label={`关闭 ${notice.name} 的开播提醒`}
        title="关闭"
        onClick={() => dismissSavedRoomLiveNotice(notice.key, { syncAcrossWindows: true })}
      >
        <Icon name="close" />
      </button>
      {/* Remounted on pause, resume, or portal move so the bar starts from exact elapsed time without drifting on unrelated re-renders. */}
      <CountdownBar
        key={notice.since ?? 'held'}
        className="live-notice-time"
        durationMs={SAVED_ROOM_LIVE_NOTICE_MS}
        initialSpentMs={savedRoomLiveNoticeSpent(notice)}
      />
    </div>
  )
}

const EMPTY_LIVE_NOTICES: readonly SavedRoomLiveNotice[] = []
const EMPTY_SESSION_NOTICES: readonly Notice[] = []
const EMPTY_PERSISTENT_NOTICES: readonly PersistentNotice[] = []
