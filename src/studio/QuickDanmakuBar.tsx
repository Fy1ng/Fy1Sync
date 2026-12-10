/**
 * Right-edge floating quick-danmaku bar shown while the chat sidebar is closed.
 *
 * - Collapsed: a slim glass pull-tab tucked on the right edge above the bottom dock,
 *   auto-hiding in lockstep with the theater chrome when the pointer rests.
 * - Expanded: slides smoothly leftward into a compact composer supporting Douyu, Bilibili
 *   (including emotes and native replies), Huya and Douyin via shared Studio contexts.
 * - Post-send cadence: after sending, holds open for a short empty-input grace period
 *   (AUTO_COLLAPSE_IDLE_MS) without stalling on a stationary pointer left over the Send
 *   button; typing, IME composition, opening the emote picker, replying or pinning cancels
 *   auto-collapse; Escape or clicking the video collapses immediately and returns focus.
 * - Failure boomerang catch: if an optimistic send is explicitly rejected, reopens (if
 *   collapsed), catches the returning danmaku with a micro-bounce, and restores the draft
 *   (or offers one-click refill if the viewer already started typing a new message).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createChatAnimationDeferrer } from '../app/hooks'
import { remember } from '../app/remembered'
import { useSessionSnapshot } from '../app/SessionContext'
import { shortcutTitle } from '../app/shortcuts'
import type { BilibiliReplyTarget } from '../core/bilibiliMessage'
import { ErrorDetailsButton, ErrorText } from '../ui/ErrorDetails'
import {
  DRAG_THRESHOLD_PX,
  RELEASE_DANMAKU_HOVER_EVENT,
  RESIZE_HANDLES,
  type ResizeHandle,
} from '../ui/floatingWindow'
import { BilibiliEmotePicker, type EmotePopoverControl } from './BilibiliEmotePicker'
import { DanmakuColorPicker, danmakuInputTextStyle, type ColorPopoverControl } from './DanmakuColorPicker'
import { useComposer } from './composer'
import {
  useDanmakuLaunch,
  type LaunchFailureNotice,
  type QuickDanmakuPlatform,
  type ScreenBox,
  type UnrecoveredSendNotice,
} from './danmakuLaunch'
import { DOUYIN_MESSAGE_LIMIT, useDouyinComposer } from './douyinComposerContext'
import { useDouyuWrites } from './douyuWrites'
import { HUYA_MESSAGE_LIMIT, useHuyaComposer } from './huyaComposerContext'
import { Icon } from './kit'
import { BrowserImportButton } from './login/BrowserLoginImport'
import {
  applyScrollOffsets,
  canAnimateElement,
  cancelSlotGhost,
  cloneVisualChildrenInto,
  cloneVisualSubtree,
  EASE_SPRING,
  scheduleSlotGhost,
  type ScrollPair,
} from './motion'
import { isBilibiliSendRoom } from './platformChatSupport'
import { usePlatformComposer } from './platformComposerContext'
import {
  clearQuickDanmakuLayout,
  computeQuickDanmakuPlacedPosition,
  layoutFromStageRect,
  LEFT_DOCKED_RESIZE_HANDLES,
  loadQuickDanmakuLayout,
  QUICK_DANMAKU_DEFAULT_WIDTH,
  resolveQuickDanmakuRenderMetrics,
  RIGHT_DOCKED_RESIZE_HANDLES,
  saveQuickDanmakuLayout,
  stepQuickDanmakuMove,
  stepQuickDanmakuResize,
  type QuickDanmakuAnchor,
  type QuickDanmakuLayout,
  type QuickDanmakuResizePreview,
  type StageRect,
} from './quickDanmakuLayout'
import type { SettingsSection, SettingsTarget } from './SettingsSheet'
import { deliveryText } from './useStudioComposer'

export const QUICK_DANMAKU_IDLE_MS = 3000

const EXPANDED_ESTIMATE_HEIGHT = 74
const COLLAPSED_ESTIMATE_WIDTH = 92
const COLLAPSED_ESTIMATE_HEIGHT = 40
const PANEL_DRAG_IGNORE_SELECTOR = 'textarea, input, button, a, select, label, [role="button"], .quick-say-handle, .say-note'
const QUICK_SAY_COLLAPSE_GHOST_SLOT = 'quick-say-collapse'
const QUICK_OPEN_MORPH_MS = 320
const QUICK_OPEN_MORPH_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'
const QUICK_COLLAPSE_MORPH_MS = 340
const QUICK_COLLAPSE_MORPH_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'
const QUICK_INITIAL_TAB_MS = 260
const QUICK_INITIAL_TAB_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'

interface QuickMorphBox {
  rect: DOMRect
  borderRadius: string
  appearance: QuickShellAppearance
  tabFace: HTMLElement | null
  anchor: QuickDanmakuAnchor
  scale: number
}

interface QuickShellAppearance {
  backgroundColor: string
  borderTopColor: string
  borderRightColor: string
  borderBottomColor: string
  borderLeftColor: string
  boxShadow: string
}

interface PendingCollapseMorph {
  clone: HTMLElement
  scrollPairs: ScrollPair[]
  panelRect: DOMRect
  panelRadius: string
  panelAppearance: QuickShellAppearance
  contentWidth: number
  anchor: QuickDanmakuAnchor
  scale: number
}

function readShellAppearance(el: HTMLElement): QuickShellAppearance {
  const cs = window.getComputedStyle(el)
  return {
    backgroundColor: cs.backgroundColor || '',
    borderTopColor: cs.borderTopColor || '',
    borderRightColor: cs.borderRightColor || '',
    borderBottomColor: cs.borderBottomColor || '',
    borderLeftColor: cs.borderLeftColor || '',
    boxShadow: cs.boxShadow || '',
  }
}

function assignAppearanceKeyframe(frame: Keyframe, from: QuickShellAppearance, to: QuickShellAppearance, which: 'from' | 'to'): void {
  const src = which === 'from' ? from : to
  if (from.backgroundColor && to.backgroundColor) frame.backgroundColor = src.backgroundColor
  if (from.borderTopColor && to.borderTopColor) frame.borderTopColor = src.borderTopColor
  if (from.borderRightColor && to.borderRightColor) frame.borderRightColor = src.borderRightColor
  if (from.borderBottomColor && to.borderBottomColor) frame.borderBottomColor = src.borderBottomColor
  if (from.borderLeftColor && to.borderLeftColor) frame.borderLeftColor = src.borderLeftColor
  if (from.boxShadow && to.boxShadow && from.boxShadow !== 'none' && to.boxShadow !== 'none') {
    frame.boxShadow = src.boxShadow
  }
}

function quickTabBorderRadius(anchor: QuickDanmakuAnchor, scale: number): string {
  const r = `${Math.round(12 * scale * 100) / 100}px`
  if (anchor === 'left') return `0px ${r} ${r} 0px`
  if (anchor === 'free') return `${Math.round(20 * scale * 100) / 100}px`
  return `${r} 0px 0px ${r}`
}

function quickPanelBorderRadius(anchor: QuickDanmakuAnchor, scale: number): string {
  const r = `${Math.round(14 * scale * 100) / 100}px`
  if (anchor === 'left') return `0px ${r} ${r} 0px`
  if (anchor === 'free') return r
  return `${r} 0px 0px ${r}`
}

function quickAnchorTransformOrigin(anchor: QuickDanmakuAnchor): string {
  if (anchor === 'left') return 'left center'
  if (anchor === 'free') return 'center center'
  return 'right center'
}

function measurePanelInnerWidth(panel: HTMLElement, panelWidth: number): number {
  const cs = window.getComputedStyle(panel)
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
  const borderX = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0)
  return Math.max(0, panelWidth - padX - borderX)
}

export function quickDanmakuPlatformForRoom(room: string | null | undefined): QuickDanmakuPlatform | null {
  if (!room) return null
  if (/^[1-9][0-9]{0,11}$/.test(room)) return 'douyu'
  if (room.startsWith('huya:')) return 'huya'
  if (room.startsWith('douyin:')) return 'douyin'
  if (isBilibiliSendRoom(room)) return 'bilibili'
  return null
}

function readScreenBox(node: HTMLElement | null): ScreenBox | null {
  if (!node || !node.isConnected) return null
  const rect = node.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) return null
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

function readCurrentTranslateX(node: HTMLElement): number {
  const transform = window.getComputedStyle(node).transform
  if (!transform || transform === 'none') return 0
  if (typeof DOMMatrix !== 'undefined') {
    try {
      const tx = new DOMMatrix(transform).m41
      return Number.isFinite(tx) ? tx : 0
    } catch { /* Fall back to 2D matrix parsing below. */ }
  }
  const match = transform.match(/^matrix\(([^)]+)\)$/)
  if (match) {
    const tx = Number(match[1]!.split(',')[4])
    return Number.isFinite(tx) ? tx : 0
  }
  return 0
}

const NOOP_SUBSCRIBE = () => () => {}

/**
 * Wraps the collapsed pull-tab button so its layout-effect cleanup captures the exact live tab box
 * right before React unmounts it on open (`open: false -> true`), enabling a seamless container
 * morph directly from the small button into the expanded floating bar.
 */
function QuickTabHost({
  tabRef,
  activeAnchorRef,
  renderMetricsRef,
  gestureRef,
  unmountingRef,
  hasPlatformRef,
  onCaptureOpenMorph,
  children,
  ...buttonProps
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  tabRef: React.MutableRefObject<HTMLButtonElement | null>
  activeAnchorRef: React.RefObject<QuickDanmakuAnchor>
  renderMetricsRef: React.RefObject<{ width: number; scale: number }>
  gestureRef: React.RefObject<{ started: boolean } | null>
  unmountingRef: React.RefObject<boolean>
  hasPlatformRef: React.RefObject<boolean>
  onCaptureOpenMorph: (snapshot: QuickMorphBox) => void
}): React.ReactNode {
  const localRef = useRef<HTMLButtonElement | null>(null)
  const setNodeRef = useCallback((node: HTMLButtonElement | null) => {
    localRef.current = node
    tabRef.current = node
  }, [tabRef])

  useLayoutEffect(() => {
    const tab = localRef.current
    return () => {
      if (unmountingRef.current || !hasPlatformRef.current || gestureRef.current?.started) return
      if (!tab || !tab.isConnected) return
      const rect = tab.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const anchor = activeAnchorRef.current
      const scale = renderMetricsRef.current.scale
      const borderRadius = window.getComputedStyle(tab).borderRadius || quickTabBorderRadius(anchor, scale)
      const labelNode = tab.querySelector<HTMLElement>('.quick-say-tab-label')
      const labelVisible = labelNode ? parseFloat(window.getComputedStyle(labelNode).opacity) > 0.1 : false
      const expandedLabel = anchor === 'free'
        || tab.dataset.expandedTab === 'true'
        || tab.matches(':hover')
        || labelVisible
        || rect.width > rect.height + 12
      const tabFace = document.createElement('div')
      tabFace.className = 'quick-say-morph-tab-face'
      if (expandedLabel) tabFace.dataset.expandedTab = 'true'
      cloneVisualChildrenInto(tab, tabFace, {
        skipChild: node => node instanceof Element && node.classList.contains('quick-say-draft-dot'),
      })
      onCaptureOpenMorph({ rect, borderRadius, appearance: readShellAppearance(tab), tabFace, anchor, scale })
    }
  }, [activeAnchorRef, gestureRef, hasPlatformRef, onCaptureOpenMorph, renderMetricsRef, unmountingRef])

  return (
    <button ref={setNodeRef} {...buttonProps}>
      {children}
    </button>
  )
}

/**
 * Wraps the expanded quick-danmaku panel so its layout-effect cleanup runs right before React
 * detaches the DOM node on collapse (`open: true -> false`), capturing live geometry and a visual
 * clone so the parent can smoothly morph the big bar directly down into the small button.
 */
function QuickPanelHost({
  panelRef,
  activeAnchorRef,
  renderMetricsRef,
  gestureRef,
  unmountingRef,
  hasPlatformRef,
  onCaptureCollapseMorph,
  children,
  ...divProps
}: React.HTMLAttributes<HTMLDivElement> & {
  panelRef: React.MutableRefObject<HTMLDivElement | null>
  activeAnchorRef: React.RefObject<QuickDanmakuAnchor>
  renderMetricsRef: React.RefObject<{ width: number; scale: number }>
  gestureRef: React.RefObject<{ started: boolean } | null>
  unmountingRef: React.RefObject<boolean>
  hasPlatformRef: React.RefObject<boolean>
  onCaptureCollapseMorph: (snapshot: PendingCollapseMorph) => void
}): React.ReactNode {
  const localRef = useRef<HTMLDivElement | null>(null)
  const setNodeRef = useCallback((node: HTMLDivElement | null) => {
    localRef.current = node
    panelRef.current = node
  }, [panelRef])

  useLayoutEffect(() => {
    const panel = localRef.current
    return () => {
      if (unmountingRef.current || !hasPlatformRef.current || gestureRef.current?.started) return
      if (!panel || !panel.isConnected || !canAnimateElement(panel)) return
      const panelRect = panel.getBoundingClientRect()
      if (panelRect.width <= 0 || panelRect.height <= 0) return

      const anchor = activeAnchorRef.current
      const scale = renderMetricsRef.current.scale
      const panelRadius = window.getComputedStyle(panel).borderRadius || quickPanelBorderRadius(anchor, scale)
      const panelAppearance = readShellAppearance(panel)
      const content = panel.querySelector<HTMLElement>('.quick-say-form, .quick-say-gate')
      const lockedWidth = content ? parseFloat(content.style.width) : NaN
      const contentWidth = Number.isFinite(lockedWidth) && lockedWidth > 0
        ? lockedWidth
        : measurePanelInnerWidth(panel, panelRect.width)

      const { clone, scrollPairs } = cloneVisualSubtree(panel, {
        skipChild: node =>
          node instanceof Element
          && (node.classList.contains('quick-say-countdown-track')
            || node.classList.contains('quick-say-handles')
            || node.classList.contains('quick-say-morph-tab-face')),
      })
      onCaptureCollapseMorph({
        clone,
        scrollPairs,
        panelRect,
        panelRadius,
        panelAppearance,
        contentWidth,
        anchor,
        scale,
      })
    }
  }, [activeAnchorRef, gestureRef, hasPlatformRef, onCaptureCollapseMorph, renderMetricsRef, unmountingRef])

  return (
    <div ref={setNodeRef} {...divProps}>
      {children}
    </div>
  )
}

export function QuickDanmakuBar({
  open,
  focusToken,
  stageRef,
  onOpenChange,
  onOpenSettings,
  onPointerHoverChange,
}: {
  open: boolean
  focusToken: number
  stageRef?: React.RefObject<HTMLElement | null>
  onOpenChange: (open: boolean) => void
  onOpenSettings: (section?: SettingsSection, account?: SettingsTarget['account']) => void
  onPointerHoverChange?: (hovering: boolean) => void
}): React.ReactNode {
  const { danmaku, settings } = useSessionSnapshot()
  const platform = quickDanmakuPlatformForRoom(danmaku.room)
  const writes = useDouyuWrites()
  const douyu = useComposer()
  const bilibili = usePlatformComposer()
  const huya = useHuyaComposer()
  const douyin = useDouyinComposer()
  const launch = useDanmakuLaunch()

  const rootRef = useRef<HTMLDivElement | null>(null)
  const tabRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const boxRef = useRef<HTMLTextAreaElement | null>(null)
  const emoteControlRef = useRef<EmotePopoverControl | null>(null)
  const colorControlRef = useRef<ColorPopoverControl | null>(null)
  const enterAnimRef = useRef<Animation | null>(null)
  const enterContentAnimRef = useRef<Animation | null>(null)
  const enterTabFaceAnimRef = useRef<Animation | null>(null)
  const cleanupOpenMorphRef = useRef<(() => void) | null>(null)
  const morphingRef = useRef(false)
  const pendingOpenMorphRef = useRef<QuickMorphBox | null>(null)
  const pendingCollapseMorphRef = useRef<PendingCollapseMorph | null>(null)
  const activeCollapseGhostRef = useRef<{ shell: HTMLElement } | null>(null)
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null)
  const expandedTabReleaseRafRef = useRef<number | null>(null)
  const snapAnimRef = useRef<Animation | null>(null)
  const catchAnimRef = useRef<Animation | null>(null)
  const hasEnteredRef = useRef(false)
  const composingRef = useRef(false)
  const [composing, setComposing] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [sentSinceOpen, setSentSinceOpen] = useState(false)
  const [emoteOpen, setEmoteOpen] = useState(false)
  const [colorOpen, setColorOpen] = useState(false)
  const [countdownSeq, setCountdownSeq] = useState(0)
  const [stage, setStage] = useState({ width: 0, height: 0 })
  const [elemSize, setElemSize] = useState({ width: 0, height: 0 })
  const [savedLayout, setSavedLayout] = useState<QuickDanmakuLayout | null>(() => loadQuickDanmakuLayout())
  const [moveDraft, setMoveDraft] = useState<{ anchor: QuickDanmakuAnchor; left: number; top: number } | null>(null)
  const [resizeDraft, setResizeDraft] = useState<QuickDanmakuResizePreview | null>(null)
  const [dragging, setDragging] = useState(false)
  const suppressTabClickRef = useRef(false)
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gestureRef = useRef<{
    mode: 'move' | ResizeHandle
    pointerId: number
    startX: number
    startY: number
    stage: { width: number; height: number }
    originRect: StageRect
    originAnchor: QuickDanmakuAnchor
    currentAnchor: QuickDanmakuAnchor
    originWidth: number
    originScale: number
    savedWidth: number
    savedScale: number
    started: boolean
    resized: boolean
    fromTab: boolean
    captureTarget: HTMLElement | null
    latestMove: { anchor: QuickDanmakuAnchor; left: number; top: number } | null
    latestResize: QuickDanmakuResizePreview | null
    frame: number | null
  } | null>(null)
  const subscribeRecovery = useCallback(
    (listener: () => void) => (launch ? launch.subscribeRecovery(listener) : NOOP_SUBSCRIBE()),
    [launch],
  )
  const storedRecovery = useSyncExternalStore(
    subscribeRecovery,
    () => (launch ? launch.getRecovery() : null),
  )
  const unrestoredFailure: UnrecoveredSendNotice | null = storedRecovery && storedRecovery.room === danmaku.room
    ? storedRecovery
    : null

  const openRef = useRef(open)
  openRef.current = open
  const platformRef = useRef(platform)
  platformRef.current = platform
  const roomRef = useRef(danmaku.room)
  roomRef.current = danmaku.room

  const activeDraft = platform === 'douyu'
    ? (writes ? douyu.draft : '')
    : platform === 'bilibili'
      ? (bilibili?.draft ?? '')
      : platform === 'huya'
        ? (huya?.draft ?? '')
        : platform === 'douyin'
          ? (douyin?.draft ?? '')
          : ''

  const activePending = platform === 'douyu'
    ? (writes && douyu.pending)
    : platform === 'bilibili'
      ? Boolean(bilibili?.pending)
      : platform === 'huya'
        ? Boolean(huya?.pending)
        : platform === 'douyin'
          ? Boolean(douyin?.pending)
          : false

  const activeReplyTarget = platform === 'bilibili' ? (bilibili?.replyTarget ?? null) : null

  const activeNoticeStatus = platform === 'douyu'
    ? (writes ? douyu.notice?.status ?? null : null)
    : platform === 'bilibili'
      ? (bilibili?.notice?.status ?? null)
      : platform === 'huya'
        ? (huya?.notice?.status ?? null)
        : platform === 'douyin'
          ? (douyin?.notice?.status ?? null)
          : null

  const hasBlockingFeedback = activeNoticeStatus === 'failed'
    || activeNoticeStatus === 'waiting-user'
    || unrestoredFailure !== null
    || (platform === 'douyu' && !writes)
    || (platform === 'douyu' && writes && !douyu.canEdit)
    || (platform === 'bilibili' && !bilibili?.canEdit)
    || (platform === 'huya' && !huya?.editable)
    || (platform === 'douyin' && !douyin?.editable)

  const collapseBar = useCallback((returnFocusToStage = false) => {
    emoteControlRef.current?.close()
    colorControlRef.current?.close()
    setEmoteOpen(false)
    setColorOpen(false)
    setSentSinceOpen(false)
    onOpenChange(false)
    if (returnFocusToStage) {
      const active = document.activeElement
      if (active instanceof HTMLElement && rootRef.current?.contains(active)) {
        active.blur()
      }
    }
  }, [onOpenChange])

  const resolveStageNode = useCallback((): HTMLElement | null => {
    if (stageRef?.current) return stageRef.current
    const root = rootRef.current
    if (!root) return null
    if (root.offsetParent instanceof HTMLElement) return root.offsetParent
    return (root.closest('.theater') as HTMLElement | null) ?? root.parentElement
  }, [stageRef])

  const clearDragAttributes = useCallback(() => {
    resolveStageNode()?.removeAttribute('data-window-dragging')
    const root = rootRef.current
    if (root) {
      root.removeAttribute('data-dragging')
      root.style.transform = ''
    }
  }, [resolveStageNode])

  const finishGesture = useCallback((commitChanges: boolean, expectedPointerId?: number): void => {
    const state = gestureRef.current
    if (!state) return
    if (expectedPointerId !== undefined && state.pointerId !== expectedPointerId) return
    gestureRef.current = null
    if (state.frame !== null) cancelAnimationFrame(state.frame)
    clearDragAttributes()
    setDragging(false)
    setMoveDraft(null)
    setResizeDraft(null)

    if (!commitChanges || !state.started) {
      if (!commitChanges) {
        snapAnimRef.current?.cancel()
        snapAnimRef.current = null
      }
      if (state.fromTab) {
        suppressTabClickRef.current = false
        if (suppressTimerRef.current !== null) {
          clearTimeout(suppressTimerRef.current)
          suppressTimerRef.current = null
        }
      }
      return
    }

    if (state.mode === 'move' && state.latestMove) {
      const rootNode = rootRef.current
      const measuredW = rootNode && rootNode.offsetWidth > 0 ? rootNode.offsetWidth : state.originRect.width
      const measuredH = rootNode && rootNode.offsetHeight > 0 ? rootNode.offsetHeight : state.originRect.height
      const finalLayout = layoutFromStageRect(
        { left: state.latestMove.left, top: state.latestMove.top, width: measuredW, height: measuredH },
        state.stage,
        state.latestMove.anchor,
        state.savedWidth,
        state.savedScale,
      )
      setSavedLayout(finalLayout)
      saveQuickDanmakuLayout(finalLayout)
      if (state.fromTab) {
        suppressTabClickRef.current = true
        if (suppressTimerRef.current !== null) clearTimeout(suppressTimerRef.current)
        suppressTimerRef.current = setTimeout(() => {
          suppressTabClickRef.current = false
          suppressTimerRef.current = null
        }, 0)
      }
      return
    }

    if (state.mode !== 'move' && state.resized && state.latestResize) {
      const latest = state.latestResize
      const rootNode = rootRef.current
      const panelNode = panelRef.current
      if (rootNode) rootNode.style.setProperty('--qs-scale', String(latest.scale))
      if (panelNode) panelNode.style.width = `${latest.width}px`
      const estHeight = Math.max(
        1,
        Math.round(state.originRect.height * (latest.scale / state.originScale)),
      )
      const measuredH = rootNode && rootNode.offsetHeight > 0 ? rootNode.offsetHeight : estHeight
      const finalLeft = latest.left !== undefined
        ? latest.left
        : latest.right !== undefined
          ? state.stage.width - latest.right - latest.width
          : state.originRect.left
      const finalTop = latest.top !== undefined
        ? latest.top
        : latest.bottom !== undefined
          ? state.stage.height - latest.bottom - measuredH
          : state.originRect.top
      const commitScale = state.mode === 'w' || state.mode === 'e' ? state.savedScale : latest.scale
      const finalLayout = layoutFromStageRect(
        { left: finalLeft, top: finalTop, width: latest.width, height: measuredH },
        state.stage,
        latest.anchor,
        latest.width,
        commitScale,
      )
      setSavedLayout(finalLayout)
      saveQuickDanmakuLayout(finalLayout)
    }
  }, [clearDragAttributes])

  // Observe stage dimensions (useLayoutEffect avoids a 1-frame jump on mount when a saved layout exists).
  useLayoutEffect(() => {
    const node = resolveStageNode()
    if (!node) return
    const measure = (): void => {
      const width = node.clientWidth
      const height = node.clientHeight
      setStage(current => (current.width === width && current.height === height ? current : { width, height }))
    }
    const deferrer = createChatAnimationDeferrer(() => resolveStageNode(), measure)
    measure()
    if (typeof ResizeObserver === 'undefined') return () => deferrer.cancel()
    const observer = new ResizeObserver(deferrer.runOrDefer)
    observer.observe(node)
    return () => { deferrer.cancel(); observer.disconnect() }
  }, [resolveStageNode, platform])

  const activeAnchor: QuickDanmakuAnchor = resizeDraft?.anchor ?? moveDraft?.anchor ?? savedLayout?.anchor ?? 'right'
  const renderMetrics = resizeDraft
    ? { width: resizeDraft.width, scale: resizeDraft.scale }
    : savedLayout
      ? resolveQuickDanmakuRenderMetrics(savedLayout, stage)
      : { width: QUICK_DANMAKU_DEFAULT_WIDTH, scale: 1 }

  const activeAnchorRef = useRef(activeAnchor)
  activeAnchorRef.current = activeAnchor
  const renderMetricsRef = useRef(renderMetrics)
  renderMetricsRef.current = renderMetrics
  const savedLayoutRef = useRef(savedLayout)
  savedLayoutRef.current = savedLayout

  // Measure our own untransformed layout box so collapsed <-> expanded and error banners stay clamped in-bounds.
  const measureOwnSize = useCallback((): void => {
    if (gestureRef.current?.started || morphingRef.current) return
    const node = rootRef.current
    if (!node) return
    const width = node.offsetWidth
    const height = node.offsetHeight
    if (width <= 0 && height <= 0) return
    setElemSize(current => {
      const docked = activeAnchorRef.current === 'right' || activeAnchorRef.current === 'left'
      if (!openRef.current && docked && current.height === height && current.width > 0) {
        return current
      }
      return current.width === width && current.height === height ? current : { width, height }
    })
  }, [])

  useLayoutEffect(() => {
    measureOwnSize()
  }, [measureOwnSize, open, platform, writes, activeReplyTarget, unrestoredFailure, savedLayout, stage.width, stage.height])

  useEffect(() => {
    const node = rootRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureOwnSize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [measureOwnSize, platform])

  // Reset transient per-open flags and abort any in-flight drag on close or room switch.
  useEffect(() => {
    finishGesture(false)
    setSentSinceOpen(false)
    setEmoteOpen(false)
    setColorOpen(false)
    if (open) {
      onPointerHoverChange?.(false)
    } else {
      composingRef.current = false
      setComposing(false)
    }
  }, [open, danmaku.room, onPointerHoverChange, finishGesture])

  // Focus textarea when opened or when focusToken bumps (shortcut / reply / boomerang return).
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      const node = boxRef.current
      if (!node || node.disabled) return
      node.focus({ preventScroll: true })
      node.setSelectionRange(node.value.length, node.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [open, focusToken, platform])

  // Track live pointer coordinates so collapse can decide upfront whether the collapsed button sits
  // under the cursor (morph directly into the expanded hover button vs the compact icon button).
  const hasPlatform = platform !== null
  useEffect(() => {
    if (!hasPlatform) {
      pointerPosRef.current = null
      return
    }
    const updatePointer = (event: PointerEvent): void => {
      pointerPosRef.current = { x: event.clientX, y: event.clientY }
    }
    const clearPointer = (): void => {
      pointerPosRef.current = null
    }
    window.addEventListener('pointermove', updatePointer, { passive: true })
    window.addEventListener('pointerdown', updatePointer, { passive: true })
    document.addEventListener('mouseleave', clearPointer)
    window.addEventListener('blur', clearPointer)
    return () => {
      window.removeEventListener('pointermove', updatePointer)
      window.removeEventListener('pointerdown', updatePointer)
      document.removeEventListener('mouseleave', clearPointer)
      window.removeEventListener('blur', clearPointer)
    }
  }, [hasPlatform])

  // One-shot WAAPI container morph strictly on open/collapse transitions (never re-triggered by anchor snaps or drag end).
  const hasPlatformRef = useRef(hasPlatform)
  hasPlatformRef.current = hasPlatform
  const unmountingRef = useRef(false)

  const cancelExpandedTabRelease = useCallback(() => {
    if (expandedTabReleaseRafRef.current !== null) {
      cancelAnimationFrame(expandedTabReleaseRafRef.current)
      expandedTabReleaseRafRef.current = null
    }
  }, [])

  const captureOpenMorph = useCallback((snapshot: QuickMorphBox) => {
    pendingOpenMorphRef.current = snapshot
  }, [])

  const captureCollapseMorph = useCallback((snapshot: PendingCollapseMorph) => {
    pendingCollapseMorphRef.current = snapshot
  }, [])

  const finishOpenMorphSync = useCallback((remeasure = false) => {
    const cleanup = cleanupOpenMorphRef.current
    cleanupOpenMorphRef.current = null
    cleanup?.()
    enterAnimRef.current?.cancel()
    enterAnimRef.current = null
    enterContentAnimRef.current?.cancel()
    enterContentAnimRef.current = null
    enterTabFaceAnimRef.current?.cancel()
    enterTabFaceAnimRef.current = null
    morphingRef.current = false
    if (remeasure) measureOwnSize()
  }, [measureOwnSize])

  useLayoutEffect(() => {
    unmountingRef.current = false
    const stageAtMount = resolveStageNode()
    return () => {
      unmountingRef.current = true
      pendingOpenMorphRef.current = null
      pendingCollapseMorphRef.current = null
      cancelExpandedTabRelease()
      finishOpenMorphSync(false)
      cancelSlotGhost(resolveStageNode() ?? stageAtMount, QUICK_SAY_COLLAPSE_GHOST_SLOT)
    }
  }, [cancelExpandedTabRelease, finishOpenMorphSync, resolveStageNode])

  useLayoutEffect(() => {
    cancelExpandedTabRelease()
    finishOpenMorphSync(false)
    snapAnimRef.current?.cancel()
    snapAnimRef.current = null
    const host = resolveStageNode()
    if (!hasPlatform) {
      hasEnteredRef.current = false
      pendingOpenMorphRef.current = null
      pendingCollapseMorphRef.current = null
      cancelSlotGhost(host, QUICK_SAY_COLLAPSE_GHOST_SLOT)
      return
    }
    const isInitial = !hasEnteredRef.current
    hasEnteredRef.current = true
    if (gestureRef.current?.started) {
      pendingOpenMorphRef.current = null
      pendingCollapseMorphRef.current = null
      return
    }

    if (open) {
      pendingCollapseMorphRef.current = null
      let fromMorph = pendingOpenMorphRef.current
      pendingOpenMorphRef.current = null

      // If reopening mid-collapse, seamlessly reverse directly from the shrinking shell's live box!
      const liveCollapseShell = activeCollapseGhostRef.current?.shell
      if (liveCollapseShell && liveCollapseShell.isConnected) {
        const liveRect = liveCollapseShell.getBoundingClientRect()
        if (liveRect.width > 0 && liveRect.height > 0) {
          const anchor = activeAnchorRef.current
          const scale = renderMetricsRef.current.scale
          const existingFace = liveCollapseShell.querySelector<HTMLElement>('.quick-say-morph-tab-face')
          let tabFace: HTMLElement | null = null
          if (existingFace) {
            tabFace = document.createElement('div')
            tabFace.className = 'quick-say-morph-tab-face'
            if (existingFace.dataset.expandedTab === 'true') tabFace.dataset.expandedTab = 'true'
            cloneVisualChildrenInto(existingFace, tabFace, {
              skipChild: node => node instanceof Element && node.classList.contains('quick-say-draft-dot'),
            })
          }
          fromMorph = {
            rect: liveRect,
            borderRadius: window.getComputedStyle(liveCollapseShell).borderRadius || quickTabBorderRadius(anchor, scale),
            appearance: readShellAppearance(liveCollapseShell),
            tabFace,
            anchor,
            scale,
          }
        }
      }
      cancelSlotGhost(host, QUICK_SAY_COLLAPSE_GHOST_SLOT)

      const panel = panelRef.current
      if (!panel || !canAnimateElement(panel)) return
      const anchor = activeAnchorRef.current
      const scale = renderMetricsRef.current.scale
      const panelRect = panel.getBoundingClientRect()

      if (fromMorph && panelRect.width > 0 && panelRect.height > 0) {
        const saved = savedLayoutRef.current
        const pinnedRight = anchor === 'right'
        const pinnedBottom = !saved
        let targetLeft = panelRect.left
        let targetRight = panelRect.right
        let targetTop = panelRect.top
        const targetBottom = panelRect.bottom

        // When a saved layout exists, `measureOwnSize()` just queued a synchronous `setElemSize`
        // update for the expanded box; predict the exact post-flush top/left so frame 0 starts
        // glued onto `fromMorph.rect` with zero upward/horizontal teleport!
        if (saved && host && host.isConnected) {
          const hostRect = host.getBoundingClientRect()
          const stageW = host.clientWidth > 0 ? host.clientWidth : hostRect.width
          const stageH = host.clientHeight > 0 ? host.clientHeight : hostRect.height
          if (stageW > 0 && stageH > 0) {
            const rootNode = rootRef.current
            const finalElemW = rootNode && rootNode.offsetWidth > 0 ? rootNode.offsetWidth : Math.round(panelRect.width)
            const finalElemH = rootNode && rootNode.offsetHeight > 0 ? rootNode.offsetHeight : Math.round(panelRect.height)
            const finalPos = computeQuickDanmakuPlacedPosition(
              saved,
              { width: stageW, height: stageH },
              { width: finalElemW, height: finalElemH },
            )
            const originX = hostRect.left + host.clientLeft
            const originY = hostRect.top + host.clientTop
            targetTop = originY + finalPos.top
            if (finalPos.left !== undefined) {
              targetLeft = originX + finalPos.left
              targetRight = targetLeft + panelRect.width
            } else if (finalPos.right !== undefined) {
              targetRight = originX + stageW - finalPos.right
              targetLeft = targetRight - panelRect.width
            }
          }
        }

        const dx = pinnedRight ? (fromMorph.rect.right - targetRight) : (fromMorph.rect.left - targetLeft)
        const dy = pinnedBottom ? (fromMorph.rect.bottom - targetBottom) : (fromMorph.rect.top - targetTop)
        const content = panel.querySelector<HTMLElement>('.quick-say-form, .quick-say-gate')
        const measuredContentWidth = content?.getBoundingClientRect().width ?? 0
        const contentWidth = measuredContentWidth > 0 ? measuredContentWidth : measurePanelInnerWidth(panel, panelRect.width)

        morphingRef.current = true
        panel.dataset.morphing = 'open'
        if (content && contentWidth > 0) {
          content.style.width = `${contentWidth}px`
          content.style.flex = 'none'
        }
        const tabFace = fromMorph.tabFace
        if (tabFace) {
          panel.appendChild(tabFace)
        }

        const cleanupDom = (): void => {
          panel.removeAttribute('data-morphing')
          if (content) {
            content.style.width = ''
            content.style.flex = ''
          }
          tabFace?.remove()
        }
        cleanupOpenMorphRef.current = cleanupDom

        const panelAppearance = readShellAppearance(panel)
        const openStartFrame: Keyframe = {
          width: `${fromMorph.rect.width}px`,
          height: `${fromMorph.rect.height}px`,
          borderRadius: fromMorph.borderRadius,
          transform: `translate3d(${dx}px, ${dy}px, 0)`,
        }
        const openEndFrame: Keyframe = {
          width: `${panelRect.width}px`,
          height: `${panelRect.height}px`,
          borderRadius: quickPanelBorderRadius(anchor, scale),
          transform: 'translate3d(0, 0, 0)',
        }
        assignAppearanceKeyframe(openStartFrame, fromMorph.appearance, panelAppearance, 'from')
        assignAppearanceKeyframe(openEndFrame, fromMorph.appearance, panelAppearance, 'to')

        const anim = panel.animate(
          [openStartFrame, openEndFrame],
          { duration: QUICK_OPEN_MORPH_MS, easing: QUICK_OPEN_MORPH_EASE },
        )
        enterAnimRef.current = anim

        // Keep the "发弹幕" button face visible further into the expansion, and delay the
        // composer reveal via pure opacity (no transform scale) so the input border never snaps.
        if (tabFace && canAnimateElement(tabFace)) {
          const faceAnim = tabFace.animate(
            [
              { opacity: 1, offset: 0 },
              { opacity: 1, offset: 0.38 },
              { opacity: 0, offset: 0.68 },
              { opacity: 0, offset: 1 },
            ],
            { duration: QUICK_OPEN_MORPH_MS, easing: QUICK_OPEN_MORPH_EASE, fill: 'forwards' },
          )
          enterTabFaceAnimRef.current = faceAnim
          const clearFace = (): void => { if (enterTabFaceAnimRef.current === faceAnim) enterTabFaceAnimRef.current = null }
          faceAnim.onfinish = clearFace
          faceAnim.oncancel = clearFace
        }

        if (content && canAnimateElement(content)) {
          const contentAnim = content.animate(
            [
              { opacity: 0, offset: 0 },
              { opacity: 0, offset: 0.46 },
              { opacity: 1, offset: 0.88 },
              { opacity: 1, offset: 1 },
            ],
            { duration: QUICK_OPEN_MORPH_MS, easing: QUICK_OPEN_MORPH_EASE, fill: 'backwards' },
          )
          enterContentAnimRef.current = contentAnim
          const clearContent = (): void => { if (enterContentAnimRef.current === contentAnim) enterContentAnimRef.current = null }
          contentAnim.onfinish = clearContent
          contentAnim.oncancel = clearContent
        }

        const clear = (): void => {
          if (enterAnimRef.current === anim) enterAnimRef.current = null
          if (cleanupOpenMorphRef.current === cleanupDom) {
            cleanupOpenMorphRef.current = null
            enterContentAnimRef.current?.cancel()
            enterContentAnimRef.current = null
            enterTabFaceAnimRef.current?.cancel()
            enterTabFaceAnimRef.current = null
            cleanupDom()
            morphingRef.current = false
            measureOwnSize()
          }
        }
        anim.onfinish = clear
        anim.oncancel = clear
        return
      }

      // Fallback when opened without a prior tab rect (e.g. initial open mount or unmeasured jsdom):
      // crisp anchor-origin zoom-in with zero opacity fade.
      const anim = panel.animate(
        [{ transform: 'scale(0.84)' }, { transform: 'scale(1)' }],
        { duration: QUICK_OPEN_MORPH_MS, easing: QUICK_OPEN_MORPH_EASE },
      )
      enterAnimRef.current = anim
      const clear = (): void => { if (enterAnimRef.current === anim) enterAnimRef.current = null }
      anim.onfinish = clear
      anim.oncancel = clear
      return
    }

    // Collapsed (`open === false`): morph the big panel directly down into the small button (zero shell fade).
    pendingOpenMorphRef.current = null
    const fromPanel = pendingCollapseMorphRef.current
    pendingCollapseMorphRef.current = null
    const tab = tabRef.current

    if (fromPanel && tab && host && host.isConnected && canAnimateElement(tab)) {
      scheduleSlotGhost(host, QUICK_SAY_COLLAPSE_GHOST_SLOT, () => {
        if (!tab.isConnected || !host.isConnected) return null
        const hostRect = host.getBoundingClientRect()
        if (hostRect.width <= 0 || hostRect.height <= 0) return null

        const { clone, scrollPairs, panelRect, panelRadius, panelAppearance, contentWidth, anchor, scale } = fromPanel

        // Hide live tab via `visibility: hidden` (never `opacity: 0`, which triggers a 300ms opacity
        // fade-in transition when revealed) and deterministically measure the unhovered small tab box.
        tab.dataset.morphHidden = 'true'
        tab.removeAttribute('data-expanded-tab')
        if (anchor !== 'free') tab.dataset.measureSmall = 'true'
        const smallRect = tab.getBoundingClientRect()
        if (anchor !== 'free') tab.removeAttribute('data-measure-small')
        if (smallRect.width <= 0 || smallRect.height <= 0) {
          tab.removeAttribute('data-morph-hidden')
          return null
        }

        const ptr = pointerPosRef.current
        const pointerOverSmallTab = (ptr !== null
          && ptr.x >= smallRect.left
          && ptr.x <= smallRect.right
          && ptr.y >= smallRect.top
          && ptr.y <= smallRect.bottom)
          || (ptr === null && tab.matches(':hover'))

        if (pointerOverSmallTab) {
          tab.dataset.expandedTab = 'true'
        }
        const targetRect = pointerOverSmallTab ? tab.getBoundingClientRect() : smallRect
        if (targetRect.width <= 0 || targetRect.height <= 0) {
          tab.removeAttribute('data-expanded-tab')
          tab.removeAttribute('data-morph-hidden')
          return null
        }
        const targetRadius = window.getComputedStyle(tab).borderRadius || quickTabBorderRadius(anchor, scale)
        const targetAppearance = readShellAppearance(tab)

        clone.dataset.morphing = 'collapse'
        clone.style.width = `${panelRect.width}px`
        clone.style.height = `${panelRect.height}px`

        const contentClone = clone.querySelector<HTMLElement>('.quick-say-form, .quick-say-gate')
        if (contentClone && contentWidth > 0) {
          contentClone.style.width = `${contentWidth}px`
          contentClone.style.flex = 'none'
          contentClone.style.transformOrigin = quickAnchorTransformOrigin(anchor)
        }

        const tabFace = document.createElement('div')
        tabFace.className = 'quick-say-morph-tab-face'
        if (pointerOverSmallTab) tabFace.dataset.expandedTab = 'true'
        cloneVisualChildrenInto(tab, tabFace)
        clone.appendChild(tabFace)

        const ghostRoot = document.createElement('div')
        ghostRoot.className = 'quick-say is-exiting-ghost'
        ghostRoot.dataset.anchor = anchor
        ghostRoot.setAttribute('aria-hidden', 'true')
        ;(ghostRoot as HTMLElement & { inert?: boolean }).inert = true
        ghostRoot.style.setProperty('--qs-scale', String(scale))
        ghostRoot.style.left = `${panelRect.left - hostRect.left - host.clientLeft + host.scrollLeft}px`
        ghostRoot.style.top = `${panelRect.top - hostRect.top - host.clientTop + host.scrollTop}px`
        ghostRoot.style.right = 'auto'
        ghostRoot.style.bottom = 'auto'
        ghostRoot.appendChild(clone)

        host.appendChild(ghostRoot)
        applyScrollOffsets(scrollPairs)
        activeCollapseGhostRef.current = { shell: clone }

        const dx = targetRect.left - panelRect.left
        const dy = targetRect.top - panelRect.top

        const startFrame: Keyframe = {
          width: `${panelRect.width}px`,
          height: `${panelRect.height}px`,
          borderRadius: panelRadius,
          transform: 'translate3d(0, 0, 0)',
        }
        const endFrame: Keyframe = {
          width: `${targetRect.width}px`,
          height: `${targetRect.height}px`,
          borderRadius: targetRadius,
          transform: `translate3d(${dx}px, ${dy}px, 0)`,
        }
        assignAppearanceKeyframe(startFrame, panelAppearance, targetAppearance, 'from')
        assignAppearanceKeyframe(endFrame, panelAppearance, targetAppearance, 'to')

        const animations: Animation[] = [
          clone.animate(
            [startFrame, endFrame],
            {
              duration: QUICK_COLLAPSE_MORPH_MS,
              easing: QUICK_COLLAPSE_MORPH_EASE,
              fill: 'forwards',
            },
          ),
        ]

        if (contentClone && canAnimateElement(contentClone)) {
          animations.push(
            contentClone.animate(
              [
                { transform: 'scale(1)', opacity: 1, offset: 0 },
                { transform: 'scale(0.92)', opacity: 1, offset: 0.42 },
                { transform: 'scale(0.84)', opacity: 0, offset: 0.72 },
                { transform: 'scale(0.84)', opacity: 0, offset: 1 },
              ],
              { duration: QUICK_COLLAPSE_MORPH_MS, easing: QUICK_COLLAPSE_MORPH_EASE, fill: 'forwards' },
            ),
          )
        }

        if (canAnimateElement(tabFace)) {
          animations.push(
            tabFace.animate(
              [
                { transform: 'scale(0.84)', opacity: 0, offset: 0 },
                { transform: 'scale(0.84)', opacity: 0, offset: 0.48 },
                { transform: 'scale(1)', opacity: 1, offset: 0.86 },
                { transform: 'scale(1)', opacity: 1, offset: 1 },
              ],
              { duration: QUICK_COLLAPSE_MORPH_MS, easing: QUICK_COLLAPSE_MORPH_EASE, fill: 'forwards' },
            ),
          )
        }

        return {
          root: ghostRoot,
          animations,
          timeoutMs: QUICK_COLLAPSE_MORPH_MS,
          onCleanup: () => {
            tab.removeAttribute('data-morph-hidden')
            if (activeCollapseGhostRef.current?.shell === clone) {
              activeCollapseGhostRef.current = null
            }
            if (pointerOverSmallTab && tab.isConnected) {
              // Hold the expanded state across the reveal paint so Chromium's live :hover hit-test
              // settles before dropping data-expanded-tab (preventing a snap back and re-expand).
              cancelExpandedTabRelease()
              expandedTabReleaseRafRef.current = requestAnimationFrame(() => {
                expandedTabReleaseRafRef.current = requestAnimationFrame(() => {
                  expandedTabReleaseRafRef.current = null
                  tab.removeAttribute('data-expanded-tab')
                })
              })
            } else {
              tab.removeAttribute('data-expanded-tab')
            }
          },
        }
      })
      return
    }

    // Initial mount while collapsed: clean edge slide without opacity fade.
    if (!isInitial) return
    if (host?.getAttribute('data-chrome') === 'off') return
    if (!tab || !canAnimateElement(tab)) return
    const anchor = activeAnchorRef.current
    const keyframes: Keyframe[] = anchor === 'right'
      ? [{ transform: 'translate3d(100%, 0, 0)' }, { transform: 'translate3d(0, 0, 0)' }]
      : anchor === 'left'
        ? [{ transform: 'translate3d(-100%, 0, 0)' }, { transform: 'translate3d(0, 0, 0)' }]
        : [{ transform: 'scale(0.84)' }, { transform: 'scale(1)' }]
    const anim = tab.animate(keyframes, {
      duration: QUICK_INITIAL_TAB_MS,
      easing: QUICK_INITIAL_TAB_EASE,
      delay: 70,
      fill: 'backwards',
    })
    enterAnimRef.current = anim
    const clear = (): void => { if (enterAnimRef.current === anim) enterAnimRef.current = null }
    anim.onfinish = clear
    anim.oncancel = clear
  }, [cancelExpandedTabRelease, finishOpenMorphSync, hasPlatform, measureOwnSize, open, resolveStageNode])

  // Cancel any entry/snap/catch animations or active drag gesture on unmount.
  useEffect(() => () => {
    enterAnimRef.current?.cancel()
    snapAnimRef.current?.cancel()
    catchAnimRef.current?.cancel()
    if (gestureRef.current?.frame != null) cancelAnimationFrame(gestureRef.current.frame)
    if (suppressTimerRef.current !== null) clearTimeout(suppressTimerRef.current)
    gestureRef.current = null
    clearDragAttributes()
  }, [clearDragAttributes])

  const markDragging = useCallback((): void => {
    resolveStageNode()?.setAttribute('data-window-dragging', 'true')
    rootRef.current?.setAttribute('data-dragging', 'true')
    setDragging(true)
    setSentSinceOpen(false)
    window.dispatchEvent(new Event(RELEASE_DANMAKU_HOVER_EVENT))
  }, [resolveStageNode])

  const stepGesture = useCallback((clientX: number, clientY: number): void => {
    const state = gestureRef.current
    if (!state) return
    const dxPx = clientX - state.startX
    const dyPx = clientY - state.startY

    if (state.mode === 'move') {
      if (!state.started) {
        if (Math.hypot(dxPx, dyPx) < DRAG_THRESHOLD_PX) return
        state.started = true
        if (state.fromTab) suppressTabClickRef.current = true
        try { state.captureTarget?.setPointerCapture?.(state.pointerId) } catch { /* Window listeners remain active. */ }
        catchAnimRef.current?.cancel()
        markDragging()
        setMoveDraft({
          anchor: state.originAnchor,
          left: state.originRect.left,
          top: state.originRect.top,
        })
      }
      const rootNode = rootRef.current
      const liveW = rootNode && rootNode.offsetWidth > 0 ? rootNode.offsetWidth : state.originRect.width
      const liveH = rootNode && rootNode.offsetHeight > 0 ? rootNode.offsetHeight : state.originRect.height
      const effectiveOrigin: StageRect = {
        left: state.originAnchor === 'right'
          ? state.originRect.left + state.originRect.width - liveW
          : state.originRect.left,
        top: state.originRect.top,
        width: liveW,
        height: liveH,
      }
      const prevLeft = state.latestMove ? state.latestMove.left : effectiveOrigin.left
      const next = stepQuickDanmakuMove(effectiveOrigin, state.currentAnchor, dxPx, dyPx, state.stage)
      const anchorChanged = next.anchor !== state.currentAnchor
      state.currentAnchor = next.anchor
      state.latestMove = next
      if (rootNode) {
        rootNode.style.transform = `translate3d(${next.left - state.originRect.left}px, ${next.top - state.originRect.top}px, 0)`
      }
      if (anchorChanged) {
        const inner = panelRef.current ?? tabRef.current
        if (inner && canAnimateElement(inner)) {
          const currentOffsetX = readCurrentTranslateX(inner)
          const glideFromX = (prevLeft + currentOffsetX) - next.left
          snapAnimRef.current?.cancel()
          snapAnimRef.current = null
          if (Math.abs(glideFromX) >= 1) {
            const anim = inner.animate(
              [
                { transform: `translate3d(${glideFromX}px, 0, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: 180, easing: EASE_SPRING },
            )
            snapAnimRef.current = anim
            const clear = (): void => { if (snapAnimRef.current === anim) snapAnimRef.current = null }
            anim.onfinish = clear
            anim.oncancel = clear
          }
        }
        setMoveDraft({
          anchor: next.anchor,
          left: state.originRect.left,
          top: state.originRect.top,
        })
      }
      return
    }

    if (dxPx === 0 && dyPx === 0 && !state.resized) return
    state.resized = true
    const preview = stepQuickDanmakuResize(
      state.originRect,
      { anchor: state.originAnchor, width: state.originWidth, scale: state.originScale },
      state.mode,
      dxPx,
      dyPx,
      state.stage,
    )
    state.latestResize = preview
    state.frame ??= requestAnimationFrame(() => {
      state.frame = null
      if (gestureRef.current === state && state.latestResize) {
        setResizeDraft(state.latestResize)
      }
    })
  }, [markDragging])

  const gestureHandlersRef = useRef({ stepGesture, finishGesture })
  gestureHandlersRef.current = { stepGesture, finishGesture }

  // Window-level listeners ensure fast pointer flicks outside the bar never drop a drag or resize.
  useEffect(() => {
    const onMove = (event: PointerEvent): void => {
      if (gestureRef.current && gestureRef.current.pointerId === event.pointerId) {
        gestureHandlersRef.current.stepGesture(event.clientX, event.clientY)
      }
    }
    const onUp = (event: PointerEvent): void => {
      if (gestureRef.current && gestureRef.current.pointerId === event.pointerId) {
        gestureHandlersRef.current.stepGesture(event.clientX, event.clientY)
        gestureHandlersRef.current.finishGesture(true, event.pointerId)
      }
    }
    const onCancel = (event: PointerEvent): void => {
      if (gestureRef.current && gestureRef.current.pointerId === event.pointerId) {
        gestureHandlersRef.current.finishGesture(false, event.pointerId)
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }
  }, [])

  const readStageAndOriginRect = useCallback((): { stageSize: { width: number; height: number }; originRect: StageRect } | null => {
    const stageNode = resolveStageNode()
    const rootNode = rootRef.current
    if (!stageNode || !rootNode) return null
    const stageRect = stageNode.getBoundingClientRect()
    const stageW = stageRect.width > 0 ? stageRect.width : stageNode.clientWidth
    const stageH = stageRect.height > 0 ? stageRect.height : stageNode.clientHeight
    if (stageW <= 0 || stageH <= 0) return null

    const rootRect = rootNode.getBoundingClientRect()
    if (rootRect.width > 0 && rootRect.height > 0) {
      return {
        stageSize: { width: stageW, height: stageH },
        originRect: {
          left: rootRect.left - stageRect.left,
          top: rootRect.top - stageRect.top,
          width: rootRect.width,
          height: rootRect.height,
        },
      }
    }

    const metrics = renderMetricsRef.current
    const fallbackW = openRef.current ? metrics.width : Math.round(COLLAPSED_ESTIMATE_WIDTH * metrics.scale)
    const fallbackH = openRef.current ? Math.round(EXPANDED_ESTIMATE_HEIGHT * metrics.scale) : Math.round(COLLAPSED_ESTIMATE_HEIGHT * metrics.scale)
    const saved = savedLayoutRef.current
    if (saved) {
      const pos = computeQuickDanmakuPlacedPosition(saved, { width: stageW, height: stageH }, { width: fallbackW, height: fallbackH })
      return {
        stageSize: { width: stageW, height: stageH },
        originRect: {
          left: pos.left ?? Math.max(0, stageW - fallbackW),
          top: pos.top,
          width: fallbackW,
          height: fallbackH,
        },
      }
    }
    return {
      stageSize: { width: stageW, height: stageH },
      originRect: {
        left: Math.max(0, stageW - fallbackW),
        top: Math.max(8, stageH - 110 - fallbackH),
        width: fallbackW,
        height: fallbackH,
      },
    }
  }, [resolveStageNode])

  const beginMove = useCallback((event: React.PointerEvent<HTMLElement>, captureTarget: HTMLElement | null, fromTab: boolean): void => {
    if (event.button !== 0 || gestureRef.current) return
    finishOpenMorphSync(false)
    catchAnimRef.current?.cancel()
    const measured = readStageAndOriginRect()
    if (!measured) return
    const metrics = renderMetricsRef.current
    const saved = savedLayoutRef.current
    const currentAnchor = activeAnchorRef.current
    gestureRef.current = {
      mode: 'move',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      stage: measured.stageSize,
      originRect: measured.originRect,
      originAnchor: currentAnchor,
      currentAnchor,
      originWidth: metrics.width,
      originScale: metrics.scale,
      savedWidth: saved?.width ?? QUICK_DANMAKU_DEFAULT_WIDTH,
      savedScale: saved?.scale ?? 1,
      started: false,
      resized: false,
      fromTab,
      captureTarget,
      latestMove: null,
      latestResize: null,
      frame: null,
    }
  }, [readStageAndOriginRect])

  const beginResize = useCallback((handle: ResizeHandle) => (event: React.PointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || gestureRef.current) return
    finishOpenMorphSync(false)
    snapAnimRef.current?.cancel()
    catchAnimRef.current?.cancel()
    const measured = readStageAndOriginRect()
    if (!measured) return
    event.preventDefault()
    event.stopPropagation()
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* Window listeners remain active. */ }
    const metrics = renderMetricsRef.current
    const saved = savedLayoutRef.current
    const currentAnchor = activeAnchorRef.current
    const initial = stepQuickDanmakuResize(
      measured.originRect,
      { anchor: currentAnchor, width: metrics.width, scale: metrics.scale },
      handle,
      0,
      0,
      measured.stageSize,
    )
    markDragging()
    setResizeDraft(initial)
    gestureRef.current = {
      mode: handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      stage: measured.stageSize,
      originRect: measured.originRect,
      originAnchor: currentAnchor,
      currentAnchor,
      originWidth: metrics.width,
      originScale: metrics.scale,
      savedWidth: saved?.width ?? QUICK_DANMAKU_DEFAULT_WIDTH,
      savedScale: saved?.scale ?? 1,
      started: true,
      resized: false,
      fromTab: false,
      captureTarget: event.currentTarget,
      latestMove: null,
      latestResize: initial,
      frame: null,
    }
  }, [markDragging, readStageAndOriginRect])

  const resetLayout = useCallback((): void => {
    snapAnimRef.current?.cancel()
    snapAnimRef.current = null
    finishGesture(false)
    clearQuickDanmakuLayout()
    setSavedLayout(null)
  }, [finishGesture])

  const triggerCatchBounce = useCallback(() => {
    const target = panelRef.current ?? rootRef.current
    if (!target || !canAnimateElement(target)) return
    catchAnimRef.current?.cancel()
    catchAnimRef.current = target.animate(
      [
        { transform: 'translate3d(0, 0, 0) scale(1)' },
        { transform: 'translate3d(5px, 1px, 0) scale(0.985)', offset: 0.3 },
        { transform: 'translate3d(-3px, 0, 0) scale(1.012)', offset: 0.65 },
        { transform: 'translate3d(0, 0, 0) scale(1)' },
      ],
      { duration: 240, easing: EASE_SPRING },
    )
    const active = catchAnimRef.current
    const clear = (): void => { if (catchAnimRef.current === active) catchAnimRef.current = null }
    active.onfinish = clear
    active.oncancel = clear
  }, [])

  const restoreForPlatform = useCallback((
    targetPlatform: QuickDanmakuPlatform,
    text: string | null,
    replyTarget?: BilibiliReplyTarget | null,
  ): boolean => {
    if (!text) return true
    switch (targetPlatform) {
      case 'douyu': return douyu.restoreDraftIfEmpty(text)
      case 'bilibili': return bilibili?.restoreDraftIfEmpty(text, replyTarget) ?? false
      case 'huya': return huya?.restoreDraftIfEmpty(text) ?? false
      case 'douyin': return douyin?.restoreDraftIfEmpty(text) ?? false
    }
  }, [douyu, bilibili, huya, douyin])

  const estimateTargetBox = useCallback((): ScreenBox | null => {
    const liveInput = readScreenBox(boxRef.current)
    if (liveInput) return liveInput
    const rootBox = readScreenBox(rootRef.current)
    if (!rootBox) return null
    const metrics = renderMetricsRef.current
    const scale = metrics.scale
    const estWidth = metrics.width
    const estHeight = Math.round(EXPANDED_ESTIMATE_HEIGHT * scale)
    const saved = savedLayoutRef.current
    const stageBox = readScreenBox(resolveStageNode())
    if (saved && stageBox) {
      const placed = computeQuickDanmakuPlacedPosition(
        saved,
        { width: stageBox.width, height: stageBox.height },
        { width: estWidth, height: estHeight },
      )
      const panelLeft = placed.left !== undefined
        ? stageBox.left + placed.left
        : stageBox.left + stageBox.width - estWidth
      const panelTop = stageBox.top + placed.top
      return {
        left: panelLeft + Math.round(62 * scale),
        top: panelTop + Math.round(10 * scale),
        width: Math.max(96, estWidth - Math.round(170 * scale)),
        height: Math.round(34 * scale),
      }
    }
    // Default CSS bottom-right anchored: expanded panel shares the collapsed tab's right and bottom edges.
    const right = rootBox.left + rootBox.width
    const left = Math.max(12, right - estWidth)
    const panelTop = Math.max(8, rootBox.top + rootBox.height - estHeight)
    return {
      left: left + Math.round(62 * scale),
      top: panelTop + Math.round(10 * scale),
      width: Math.max(96, right - left - Math.round(170 * scale)),
      height: Math.round(34 * scale),
    }
  }, [resolveStageNode])

  const latestCallbacksRef = useRef({
    onOpenChange,
    restoreForPlatform,
    triggerCatchBounce,
    estimateTargetBox,
  })
  latestCallbacksRef.current = {
    onOpenChange,
    restoreForPlatform,
    triggerCatchBounce,
    estimateTargetBox,
  }

  // Register boomerang landing & uncertain-outcome hooks with DanmakuLaunchController.
  useLayoutEffect(() => {
    if (!launch || !platform) return
    return launch.registerQuickBar({
      getTargetRect: () => latestCallbacksRef.current.estimateTargetBox(),
      prepareForReturn: (failure: LaunchFailureNotice) => {
        if (failure.room !== roomRef.current) return null
        if (!openRef.current) {
          latestCallbacksRef.current.onOpenChange(true)
        }
        setSentSinceOpen(false)
        return latestCallbacksRef.current.estimateTargetBox()
      },
      onBoomerangLanded: (failure: LaunchFailureNotice) => {
        if (failure.room !== roomRef.current) return
        setSentSinceOpen(false)
        if (!openRef.current) latestCallbacksRef.current.onOpenChange(true)
        latestCallbacksRef.current.triggerCatchBounce()
        if (failure.restoreText) {
          const restored = latestCallbacksRef.current.restoreForPlatform(
            failure.platform,
            failure.restoreText,
            failure.replyTarget,
          )
          if (!restored) {
            launch.setRecovery({
              launchId: failure.launchId,
              room: failure.room,
              platform: failure.platform,
              kind: 'failed',
              text: failure.restoreText,
              replyTarget: failure.replyTarget,
              reason: failure.reason,
            })
          } else {
            launch.clearRecovery()
            requestAnimationFrame(() => {
              const node = boxRef.current
              if (!node || node.disabled) return
              node.focus({ preventScroll: true })
              node.setSelectionRange(node.value.length, node.value.length)
            })
          }
        }
      },
      onUncertainOutcome: (notice: LaunchFailureNotice) => {
        if (notice.room !== roomRef.current) return
        setSentSinceOpen(false)
        if (!openRef.current) latestCallbacksRef.current.onOpenChange(true)
      },
    })
  }, [launch, platform])

  // Auto-collapse grace timer: ticks ONLY after a send, while empty, unpinned, idle, not dragging, and error-free.
  // Explicitly ignores a stationary pointer left hovering on the Send button.
  const autoCollapseArmed = open
    && !pinned
    && !dragging
    && sentSinceOpen
    && activeDraft.length === 0
    && !composing
    && !activePending
    && !emoteOpen
    && !colorOpen
    && !activeReplyTarget
    && !hasBlockingFeedback

  useEffect(() => {
    if (!autoCollapseArmed) return
    const timer = window.setTimeout(() => {
      collapseBar(true)
    }, QUICK_DANMAKU_IDLE_MS)
    return () => window.clearTimeout(timer)
  }, [autoCollapseArmed, countdownSeq, collapseBar])

  // Outside click collapses immediately when unpinned (except clicks inside top-layer popovers or hover danmaku menu).
  useEffect(() => {
    if (!open || pinned) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootRef.current?.contains(target)) return
      if (target.closest('.pop, [popover], .dm-menu')) return
      collapseBar(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, pinned, collapseBar])

  // Global Escape while expanded (never intercept Escape when a modal dialog/sheet is open above).
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"]')) return
      if (colorControlRef.current?.isOpen()) {
        event.preventDefault()
        event.stopPropagation()
        colorControlRef.current.close()
        return
      }
      if (emoteControlRef.current?.isOpen()) {
        event.preventDefault()
        event.stopPropagation()
        emoteControlRef.current.close()
        return
      }
      if (platformRef.current === 'bilibili' && bilibili?.replyTarget) {
        event.preventDefault()
        event.stopPropagation()
        bilibili.clearReply()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      collapseBar(true)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, bilibili, collapseBar])

  if (!platform) return null

  const readOriginRect = (): ScreenBox | null => readScreenBox(boxRef.current) ?? readScreenBox(panelRef.current)

  const dispatchSend = (): void => {
    if (composingRef.current) return
    const originRect = readOriginRect()
    launch?.clearRecovery()
    if (platform === 'douyu') {
      if (!writes || douyu.blockedReason || douyu.draftProblem) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void douyu.sendDraft({ originRect, clearOnDispatch: true })
      return
    }
    if (platform === 'bilibili') {
      if (!bilibili?.canSendDraft) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void bilibili.sendDraft({ originRect, clearOnDispatch: true })
      return
    }
    if (platform === 'huya') {
      if (!huya || huya.blocked) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void huya.sendDraft({ originRect, clearOnDispatch: true })
      return
    }
    if (platform === 'douyin') {
      if (!douyin || douyin.blocked) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void douyin.sendDraft({ originRect, clearOnDispatch: true })
    }
  }

  const handleTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') return // handled by capture listener above
    if (event.key !== 'Enter') return
    if (event.repeat) {
      event.preventDefault()
      return
    }
    if (event.shiftKey || composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    dispatchSend()
  }

  const handleInputChange = (value: string): void => {
    if (platform === 'douyu') douyu.setDraft(value)
    else if (platform === 'bilibili') bilibili?.setDraft(value)
    else if (platform === 'huya') huya?.setDraft(value)
    else if (platform === 'douyin') douyin?.setDraft(value)
  }

  const handleInputFocus = (): void => {
    if (platform === 'douyu') void douyu.refreshAccounts()
    else if (platform === 'bilibili') void bilibili?.refresh()
    else if (platform === 'huya') void huya?.refresh(false)
    else if (platform === 'douyin') void douyin?.refresh()
  }

  const insertBilibiliEmoteText = (emoteText: string): void => {
    if (!bilibili) return
    const node = boxRef.current
    const currentDraft = bilibili.draft
    const start = node?.selectionStart ?? currentDraft.length
    const end = node?.selectionEnd ?? currentDraft.length
    const next = `${currentDraft.slice(0, start)}${emoteText}${currentDraft.slice(end)}`
    bilibili.setDraft(next)
    const caret = start + emoteText.length
    requestAnimationFrame(() => {
      const target = boxRef.current
      if (!target) return
      target.focus({ preventScroll: true })
      target.setSelectionRange(caret, caret)
    })
  }

  const handleRefillFailed = (): void => {
    if (!unrestoredFailure) return
    const { text, replyTarget } = unrestoredFailure
    if (platform === 'douyu') douyu.setDraft(text)
    else if (platform === 'bilibili') {
      bilibili?.setDraft(text)
      if (replyTarget) bilibili?.startReply(replyTarget)
      else bilibili?.clearReply()
    } else if (platform === 'huya') huya?.setDraft(text)
    else if (platform === 'douyin') douyin?.setDraft(text)
    launch?.clearRecovery()
    requestAnimationFrame(() => {
      const node = boxRef.current
      if (!node || node.disabled) return
      node.focus({ preventScroll: true })
      node.setSelectionRange(node.value.length, node.value.length)
    })
  }

  const hasUnsentDraft = activeDraft.trim().length > 0 || activeReplyTarget !== null
  const tabTitle = shortcutTitle('快捷发弹幕', settings.shortcuts.quickDanmaku, settings.shortcutsEnabled)

  // Compute platform-specific input props, status & diagnostics cleanly.
  const douyuDelivery = platform === 'douyu' ? deliveryText(douyu.delivery) : null
  const editable = platform === 'douyu'
    ? (writes && douyu.canEdit)
    : platform === 'bilibili'
      ? Boolean(bilibili?.canEdit)
      : platform === 'huya'
        ? Boolean(huya?.editable)
        : Boolean(douyin?.editable)

  const sendDisabled = platform === 'douyu'
    ? (!writes || Boolean(douyu.blockedReason) || Boolean(douyu.draftProblem))
    : platform === 'bilibili'
      ? !bilibili?.canSendDraft
      : platform === 'huya'
        ? Boolean(!huya || huya.blocked)
        : Boolean(!douyin || douyin.blocked)

  const remaining = platform === 'douyu'
    ? douyu.remaining
    : platform === 'bilibili'
      ? (bilibili?.remaining ?? 0)
      : platform === 'huya'
        ? (huya?.remaining ?? 0)
        : (douyin?.remaining ?? 0)

  const placeholder = platform === 'bilibili' && bilibili?.replyTarget
    ? `回复 @${bilibili.replyTarget.username}`
    : editable
      ? '发条弹幕，回车直飞…'
      : '弹幕内容'

  const inputAriaLabel = platform === 'douyu'
    ? '快捷斗鱼弹幕内容'
    : platform === 'bilibili'
      ? '快捷哔哩哔哩弹幕内容'
      : platform === 'huya'
        ? '快捷虎牙弹幕内容'
        : '快捷抖音弹幕内容'

  const canSendBilibiliEmote = Boolean(bilibili && bilibili.canEdit && !bilibili.pending && bilibili.remaining === 0)
  const biliMissingCsrf = Boolean(
    bilibili?.account?.loggedIn === true
    && bilibili.account.canSend === false
    && (bilibili.account.missingCredentialFields?.includes('bili_jct')
      || bilibili.account.detail?.code === 'bilibili-csrf-missing'
      || bilibili.account.detail?.code === 'bilibili-credential-mismatch'),
  )
  const biliNeedsLogin = Boolean(
    bilibili?.account && !biliMissingCsrf && !bilibili.account.loggedIn
    && bilibili.account.loginState !== 'unavailable' && bilibili.account.loginState !== 'authenticating',
  )

  const effectiveElemSize = {
    width: elemSize.width > 0 ? elemSize.width : (open ? renderMetrics.width : Math.round(COLLAPSED_ESTIMATE_WIDTH * renderMetrics.scale)),
    height: elemSize.height > 0 ? elemSize.height : (open ? Math.round(EXPANDED_ESTIMATE_HEIGHT * renderMetrics.scale) : Math.round(COLLAPSED_ESTIMATE_HEIGHT * renderMetrics.scale)),
  }

  const rootStyle: React.CSSProperties = {
    '--qs-scale': String(renderMetrics.scale),
  } as React.CSSProperties

  if (resizeDraft) {
    rootStyle.left = resizeDraft.left !== undefined ? `${resizeDraft.left}px` : 'auto'
    rootStyle.right = resizeDraft.right !== undefined ? `${resizeDraft.right}px` : 'auto'
    rootStyle.top = resizeDraft.top !== undefined ? `${resizeDraft.top}px` : 'auto'
    rootStyle.bottom = resizeDraft.bottom !== undefined ? `${resizeDraft.bottom}px` : 'auto'
  } else if (moveDraft) {
    rootStyle.left = `${moveDraft.left}px`
    rootStyle.top = `${moveDraft.top}px`
    rootStyle.right = 'auto'
    rootStyle.bottom = 'auto'
  } else if (savedLayout && stage.width > 0 && stage.height > 0) {
    const pos = computeQuickDanmakuPlacedPosition(savedLayout, stage, effectiveElemSize)
    rootStyle.left = pos.left !== undefined ? `${pos.left}px` : 'auto'
    rootStyle.right = pos.right !== undefined ? `${pos.right}px` : 'auto'
    rootStyle.top = `${pos.top}px`
    rootStyle.bottom = 'auto'
  }

  const panelStyle: React.CSSProperties | undefined = resizeDraft || savedLayout
    ? { width: `${renderMetrics.width}px` }
    : undefined

  const activeResizeHandles = activeAnchor === 'right'
    ? RIGHT_DOCKED_RESIZE_HANDLES
    : activeAnchor === 'left'
      ? LEFT_DOCKED_RESIZE_HANDLES
      : RESIZE_HANDLES

  return (
    <div
      ref={rootRef}
      className="quick-say"
      data-open={open ? 'true' : 'false'}
      data-anchor={activeAnchor}
      data-placed={savedLayout ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-pinned={pinned ? 'true' : undefined}
      style={rootStyle}
    >
      {!open ? (
        <QuickTabHost
          tabRef={tabRef}
          activeAnchorRef={activeAnchorRef}
          renderMetricsRef={renderMetricsRef}
          gestureRef={gestureRef}
          unmountingRef={unmountingRef}
          hasPlatformRef={hasPlatformRef}
          onCaptureOpenMorph={captureOpenMorph}
          type="button"
          className="quick-say-tab"
          aria-label="快捷发弹幕"
          aria-expanded={false}
          title={`${tabTitle} · 可拖动位置`}
          onPointerEnter={() => onPointerHoverChange?.(true)}
          onPointerLeave={() => onPointerHoverChange?.(false)}
          onPointerDown={event => beginMove(event, tabRef.current, true)}
          onLostPointerCapture={event => finishGesture(true, event.pointerId)}
          onClick={event => {
            if (suppressTabClickRef.current) {
              suppressTabClickRef.current = false
              event.preventDefault()
              return
            }
            onOpenChange(true)
          }}
        >
          <Icon name="send" />
          <span className="quick-say-tab-label">发弹幕</span>
          {hasUnsentDraft && <span className="quick-say-draft-dot" aria-hidden="true" />}
        </QuickTabHost>
      ) : (
        <QuickPanelHost
          panelRef={panelRef}
          activeAnchorRef={activeAnchorRef}
          renderMetricsRef={renderMetricsRef}
          gestureRef={gestureRef}
          unmountingRef={unmountingRef}
          hasPlatformRef={hasPlatformRef}
          onCaptureCollapseMorph={captureCollapseMorph}
          className="quick-say-panel"
          role="region"
          aria-label="快捷发弹幕"
          style={panelStyle}
          onPointerDown={event => {
            if (event.button !== 0) return
            const target = event.target
            if (target instanceof Element && target.closest(PANEL_DRAG_IGNORE_SELECTOR)) return
            event.preventDefault()
            beginMove(event, panelRef.current, false)
          }}
          onLostPointerCapture={event => finishGesture(true, event.pointerId)}
          onKeyDown={event => {
            if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
              event.preventDefault()
            }
          }}
        >
          {autoCollapseArmed && (
            <div className="quick-say-countdown-track" aria-hidden="true">
              <span
                key={countdownSeq}
                className="quick-say-countdown"
                style={{ '--quick-say-idle-ms': `${QUICK_DANMAKU_IDLE_MS}ms` } as React.CSSProperties}
              />
            </div>
          )}

          {platform === 'douyu' && !writes ? (
            <div className="quick-say-gate">
              <button
                type="button"
                className="icon-btn quick-say-grip"
                aria-label="拖动移动快捷发弹幕位置"
                title="拖动移动位置 · 双击恢复默认位置与大小"
                onMouseDown={event => event.preventDefault()}
                onPointerDown={event => {
                  event.stopPropagation()
                  beginMove(event, event.currentTarget, false)
                }}
                onLostPointerCapture={event => finishGesture(true, event.pointerId)}
                onDoubleClick={resetLayout}
              >
                <Icon name="grip" />
              </button>
              <span className="muted">斗鱼发弹幕默认关闭，需开启实验性写操作</span>
              <div className="quick-say-gate-actions">
                <button
                  type="button"
                  className="btn-solid small"
                  title="前往「设置 > 账号 > 斗鱼 > 实验性」"
                  onClick={() => {
                    remember('douyu:tab', 'experimental')
                    collapseBar(false)
                    onOpenSettings('accounts', 'douyu')
                  }}
                >
                  前往开启
                </button>
                <button
                  type="button"
                  className="icon-btn quick-say-tool quick-say-collapse"
                  aria-label="收起快捷发弹幕"
                  title="收起（Esc）"
                  onClick={() => collapseBar(true)}
                >
                  <Icon name="collapseRight" />
                </button>
              </div>
            </div>
          ) : (
            <form
              className={`quick-say-form${platform === 'bilibili' ? ' has-emote' : ''}`}
              onSubmit={event => {
                event.preventDefault()
                dispatchSend()
              }}
            >
              {platform === 'bilibili' && bilibili?.replyTarget && (
                <div className="say-reply quick-say-reply" role="status">
                  <span className="say-reply-label">回复 @{bilibili.replyTarget.username}</span>
                  <button type="button" className="link-btn" aria-label="取消回复" onClick={bilibili.clearReply}>取消</button>
                </div>
              )}

              <div className="quick-say-row">
                <button
                  type="button"
                  className="icon-btn quick-say-grip"
                  aria-label="拖动移动快捷发弹幕位置"
                  title="拖动移动位置 · 双击恢复默认位置与大小"
                  onMouseDown={event => event.preventDefault()}
                  onPointerDown={event => {
                    event.stopPropagation()
                    beginMove(event, event.currentTarget, false)
                  }}
                  onLostPointerCapture={() => finishGesture(true)}
                  onDoubleClick={resetLayout}
                >
                  <Icon name="grip" />
                </button>

                <button
                  type="button"
                  className={`icon-btn quick-say-tool${pinned ? ' is-active' : ''}`}
                  aria-pressed={pinned}
                  aria-label={pinned ? '取消固定展开' : '固定展开'}
                  title={pinned ? '已固定展开（发送或点击空白处不收起），点击取消' : '固定展开（发送或点击空白处不收起）'}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => setPinned(current => !current)}
                >
                  <Icon name={pinned ? 'pinFilled' : 'pin'} />
                </button>

                <textarea
                  ref={boxRef}
                  rows={1}
                  aria-label={inputAriaLabel}
                  value={activeDraft}
                  disabled={!editable}
                  spellCheck={false}
                  style={
                    platform === 'douyu'
                      ? danmakuInputTextStyle('douyu', douyu.selectedColor, douyu.selectedColorHex)
                      : platform === 'bilibili' && bilibili
                        ? danmakuInputTextStyle('bilibili', bilibili.selectedColor, bilibili.selectedColorHex)
                        : platform === 'huya' && huya
                          ? danmakuInputTextStyle('huya', huya.selectedColor, huya.selectedColorHex)
                          : undefined
                  }
                  placeholder={placeholder}
                  onFocus={handleInputFocus}
                  onChange={event => handleInputChange(event.target.value)}
                  onCompositionStart={() => { composingRef.current = true; setComposing(true) }}
                  onCompositionEnd={() => { composingRef.current = false; setComposing(false) }}
                  onKeyDown={handleTextareaKeyDown}
                />

                {platform === 'douyu' && douyu.room && /^[1-9]\d{0,11}$/.test(douyu.room) && (
                  <DanmakuColorPicker
                    platform="douyu"
                    room={douyu.room}
                    canLoad={danmaku.connected && douyu.account?.loggedIn === true && !douyu.account.busy && douyu.account.canSend !== false}
                    canSelect={douyu.canEdit}
                    selectedColor={douyu.selectedColor}
                    selectedColorHex={douyu.selectedColorHex}
                    palette={douyu.colorPalette}
                    loading={douyu.colorLoading}
                    saving={douyu.colorSaving}
                    error={douyu.colorError}
                    controlRef={colorControlRef}
                    onOpenChange={setColorOpen}
                    onLoadPalette={douyu.loadColorPalette}
                    onSelectColor={douyu.selectColor}
                  />
                )}

                {platform === 'bilibili' && bilibili?.room && (
                  <>
                    <DanmakuColorPicker
                      platform="bilibili"
                      room={bilibili.room}
                      canLoad={bilibili.connected && bilibili.account?.loggedIn === true}
                      canSelect={bilibili.canEdit}
                      selectedColor={bilibili.selectedColor}
                      selectedColorHex={bilibili.selectedColorHex}
                      palette={bilibili.colorPalette}
                      loading={bilibili.colorLoading}
                      saving={bilibili.colorSaving}
                      error={bilibili.colorError}
                      controlRef={colorControlRef}
                      onOpenChange={setColorOpen}
                      onLoadPalette={bilibili.loadColorPalette}
                      onSelectColor={bilibili.selectColor}
                    />
                    <BilibiliEmotePicker
                      room={bilibili.room}
                      canEdit={bilibili.canEdit}
                      canSendEmote={canSendBilibiliEmote}
                      controlRef={emoteControlRef}
                      onOpenChange={setEmoteOpen}
                      onInsertText={insertBilibiliEmoteText}
                      onSendEmote={(unique, emote) => {
                        const originRect = readOriginRect()
                        setSentSinceOpen(true)
                        setCountdownSeq(seq => seq + 1)
                        void bilibili.sendEmote(unique, emote, { originRect })
                      }}
                    />
                  </>
                )}

                {platform === 'huya' && huya?.room && (
                  <DanmakuColorPicker
                    platform="huya"
                    room={huya.room}
                    canLoad={huya.connected && huya.account?.loggedIn === true}
                    canSelect={huya.editable}
                    selectedColor={huya.selectedColor}
                    selectedColorHex={huya.selectedColorHex}
                    palette={huya.colorPalette}
                    loading={huya.colorLoading}
                    saving={huya.colorSaving}
                    error={huya.colorError}
                    controlRef={colorControlRef}
                    onOpenChange={setColorOpen}
                    onLoadPalette={huya.loadColorPalette}
                    onSelectColor={huya.selectColor}
                  />
                )}

                <button
                  type="submit"
                  className="say-send quick-say-send"
                  disabled={sendDisabled}
                  title={remaining > 0 ? `冷却中（${remaining}s）` : '发送弹幕（Enter）'}
                  onMouseDown={event => event.preventDefault()}
                >
                  {remaining > 0 ? `${remaining}s` : '发送'}
                </button>

                <button
                  type="button"
                  className="icon-btn quick-say-tool quick-say-collapse"
                  aria-label="收起快捷发弹幕"
                  title="收起（Esc）"
                  onClick={() => collapseBar(true)}
                >
                  <Icon name="collapseRight" />
                </button>
              </div>

              <div className="quick-say-meta">
                {platform === 'douyu' && <>
                  {douyu.needsRelogin ? <>
                    <button type="button" className="link-btn" onClick={() => { remember('douyu:tab', 'accounts'); onOpenSettings('accounts', 'douyu') }}>
                      重新登录 {douyu.account?.label}
                    </button>
                    <BrowserImportButton platform="douyu" accountId={douyu.account?.id} className="link-btn" hideWhenUnavailable />
                  </> : douyu.account?.loggedIn ? (
                    <span>以 {douyu.account.label} 发送</span>
                  ) : <>
                    <button type="button" className="link-btn" onClick={() => { remember('douyu:tab', 'accounts'); onOpenSettings('accounts', 'douyu') }}>
                      登录斗鱼
                    </button>
                    <BrowserImportButton platform="douyu" accountId={douyu.account?.id} className="link-btn" hideWhenUnavailable />
                  </>}
                  {douyu.affixes.enabled && douyu.draft.length > 0 && <span title="在弹幕设置中修改">含前后缀</span>}
                  {douyu.composedLength > douyu.lengthLimit * 0.8 && <span className="num">{douyu.composedLength}/{douyu.lengthLimit}</span>}
                </>}

                {platform === 'bilibili' && bilibili && <>
                  {bilibili.account?.loggedIn && (
                    <span>
                      {bilibili.account.canSend
                        ? `以 ${bilibili.account.nickname || '当前哔哩哔哩账号'} 发送`
                        : `当前哔哩哔哩账号：${bilibili.account.nickname || '已登录'}`}
                    </span>
                  )}
                  {biliMissingCsrf && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'bilibili')}>重新登录哔哩哔哩</button>
                    <BrowserImportButton platform="bilibili" className="link-btn" hideWhenUnavailable />
                  </>}
                  {biliNeedsLogin && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'bilibili')}>
                      {bilibili.account?.loginState === 'expired' ? '重新登录哔哩哔哩' : '登录哔哩哔哩'}
                    </button>
                    <BrowserImportButton platform="bilibili" className="link-btn" hideWhenUnavailable />
                  </>}
                  {bilibili.maxLength !== undefined
                    ? <span className="num">{bilibili.draftLength}/{bilibili.maxLength}</span>
                    : bilibili.draftLength > 0 && <span className="num">{bilibili.draftLength} 字</span>}
                </>}

                {platform === 'huya' && huya && <>
                  {huya.account?.loggedIn && (
                    <span>{huya.account.canSend ? `以 ${huya.account.nickname || '当前虎牙账号'} 发送` : `当前虎牙账号：${huya.account.nickname || '已验证'}`}</span>
                  )}
                  {huya.needsReloginCookie && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'huya')}>重新登录虎牙</button>
                    <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
                  </>}
                  {huya.account && !huya.needsReloginCookie && !huya.account.loggedIn && huya.account.loginState !== 'unavailable' && huya.account.loginState !== 'authenticating' && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'huya')}>
                      {huya.account.loginState === 'expired' ? '重新登录虎牙' : '登录虎牙'}
                    </button>
                    <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
                  </>}
                  <span className="num">{huya.normalizedLength}/{HUYA_MESSAGE_LIMIT}</span>
                </>}

                {platform === 'douyin' && douyin && <>
                  {douyin.account?.loggedIn && (
                    <span>{douyin.account.canSend ? `以 ${douyin.account.nickname || '当前抖音账号'} 发送` : `当前抖音账号：${douyin.account.nickname || '已验证'}`}</span>
                  )}
                  {douyin.signingUnavailable && <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'douyin')}>抖音账号设置</button>}
                  {douyin.needsSigningLogin && <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'douyin')}>重新登录抖音</button>}
                  {douyin.account && !douyin.signingUnavailable && !douyin.needsSigningLogin && !douyin.account.loggedIn && douyin.account.loginState !== 'unavailable' && douyin.account.loginState !== 'authenticating' && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'douyin')}>
                      {douyin.account.loginState === 'expired' ? '重新登录抖音' : '登录抖音'}
                    </button>
                    <BrowserImportButton platform="douyin" className="link-btn" hideWhenUnavailable />
                  </>}
                  <span className="num">{douyin.draft.length}/{DOUYIN_MESSAGE_LIMIT}</span>
                </>}
              </div>

              {unrestoredFailure && (
                <p className="say-note is-warn" role="status">
                  <span>
                    {unrestoredFailure.kind === 'uncertain'
                      ? `未确认发送结果（原文：${unrestoredFailure.text}）`
                      : `上一条发送未完成：${unrestoredFailure.reason}`}
                  </span>
                  <button type="button" className="link-btn" onClick={handleRefillFailed}>
                    {activeDraft.length > 0 || activeReplyTarget !== null ? '覆盖重填' : '重填原文'}
                  </button>
                  <button type="button" className="link-btn" onClick={() => launch?.clearRecovery()}>忽略</button>
                </p>
              )}

              {platform === 'douyu' && <>
                {douyu.draft.length > 0 && douyu.draftProblem && (
                  <p className="say-note is-warn"><ErrorText error={douyu.draftErrorDetail ?? douyu.draftProblem} message={douyu.draftProblem} /></p>
                )}
                {douyu.needsRelogin && douyu.blockedReason && (
                  <p className="say-note is-warn" role="status"><ErrorText error={douyu.blockedDetail ?? douyu.blockedReason} message={douyu.blockedReason} /></p>
                )}
                {douyu.draft.length > 0 && !douyu.needsRelogin && !douyu.draftProblem && !douyu.notice && douyu.blockedReason && douyu.remaining === 0 && (
                  <p className="say-note is-warn" role="status">{douyu.blockedDetail ? <ErrorText error={douyu.blockedDetail} message={douyu.blockedReason} /> : douyu.blockedReason}</p>
                )}
                {douyu.notice && douyu.notice.status !== 'succeeded' && (
                  <p className="say-note" data-state={douyu.notice.status} role="status">
                    <ErrorText error={douyu.notice.detail ?? douyu.notice.message} message={douyu.notice.message} />
                  </p>
                )}
                {douyu.configurationError && (
                  <p className="say-note is-warn" role="alert"><ErrorText error={douyu.configurationDetail ?? douyu.configurationError} message={douyu.configurationError} /></p>
                )}
                {douyu.deliveryError && (
                  <p className="say-note is-warn" role="alert"><ErrorText error={douyu.deliveryErrorDetail ?? douyu.deliveryError} message={douyu.deliveryError} /></p>
                )}
                {douyuDelivery && douyu.delivery && (douyu.delivery.gateway === 'rejected' || douyu.delivery.gateway === 'unknown' || douyu.delivery.roomEcho === 'not-observed') && (
                  <p className="say-note is-warn">{douyuDelivery}<ErrorDetailsButton error={douyu.delivery} /></p>
                )}
              </>}

              {platform === 'bilibili' && bilibili && <>
                {bilibili.draftProblem && <p className="say-note is-warn">{bilibili.draftProblem}</p>}
                {!bilibili.canEdit && (
                  <p className="say-note">
                    {!bilibili.connected
                      ? '弹幕未连接'
                      : bilibili.account && bilibili.account.loginState !== 'authenticating'
                        ? <ErrorText error={bilibili.accountFailure ?? bilibili.account.message} message={bilibili.account.message} />
                        : '正在检查账号'}
                  </p>
                )}
                {bilibili.notice && bilibili.notice.status !== 'accepted' && (
                  <p className="say-note" data-state={bilibili.notice.status} role="status">
                    <ErrorText error={bilibili.notice.detail ?? bilibili.notice.diagnostic ?? bilibili.notice.message} message={bilibili.notice.message} />
                  </p>
                )}
              </>}

              {platform === 'huya' && huya && <>
                {huya.invalid && <p className="say-note is-warn">请输入不超过 {HUYA_MESSAGE_LIMIT} 字的单行弹幕</p>}
                {!huya.editable && (
                  <p className="say-note">
                    {!huya.connected
                      ? '弹幕未连接'
                      : huya.account && huya.account.loginState !== 'authenticating'
                        ? <ErrorText error={huya.accountFailure ?? huya.account.message} message={huya.account.message} />
                        : '正在检查账号'}
                  </p>
                )}
                {huya.notice && huya.notice.status !== 'accepted' && huya.notice.message && (
                  <p className="say-note" data-state={huya.notice.status} role="status">
                    <ErrorText error={huya.notice.detail ?? huya.notice.diagnostic ?? huya.notice.message} message={huya.notice.message} />
                  </p>
                )}
              </>}

              {platform === 'douyin' && douyin && <>
                {douyin.invalid && <p className="say-note is-warn">请输入不超过 {DOUYIN_MESSAGE_LIMIT} 字的单行弹幕</p>}
                {!douyin.editable && (
                  <p className="say-note">
                    {!douyin.connected
                      ? '弹幕未连接'
                      : douyin.account && douyin.account.loginState !== 'authenticating'
                        ? <ErrorText error={douyin.accountFailure ?? douyin.account.message} message={douyin.account.message} />
                        : '正在检查账号'}
                  </p>
                )}
                {douyin.notice && douyin.notice.status !== 'accepted' && (
                  <p className="say-note" data-state={douyin.notice.status} role="status">
                    <ErrorText error={douyin.notice.detail ?? douyin.notice.diagnostic ?? douyin.notice.message} message={douyin.notice.message} />
                  </p>
                )}
              </>}
            </form>
          )}

          <div className="quick-say-handles" aria-hidden="true">
            {activeResizeHandles.map(handle => (
              <span
                key={handle}
                className={`quick-say-handle quick-say-handle-${handle}`}
                data-handle={handle}
                onPointerDown={beginResize(handle)}
                onLostPointerCapture={event => finishGesture(true, event.pointerId)}
              />
            ))}
          </div>
        </QuickPanelHost>
      )}
    </div>
  )
}
