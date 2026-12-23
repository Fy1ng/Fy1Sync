import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError } from '../../core/errorDetails'
import { subscribeLoginStateChanged } from '../../core/loginEvents'
/**
 * Multi-stream split wall and floating windows.
 *
 * The backend owns extra stream sessions (`StreamSessions`); this component owns the BSP
 * split-tree workspace, drag-and-drop hot-swap, divider/corner resizing, temporary single-tile
 * focus, optional synced secondary split slot, and full watch-scene combo persistence/restore.
 *
 * Zero-reload guarantee:
 * - `.streams-primary` and every `<StreamWindow key={view.id}>` remain mounted in stable parent
 *   containers across slot swaps, preset changes, focus toggles, and wall <-> floating transitions;
 *   only their slot coordinates change, so `<video>` elements and audio state stay attached to
 *   their stream entity.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { apiClient } from '../../app/apiClient'
import { useOptionalSession } from '../../app/SessionContext'
import { loadSettings, youtubeResolveQuality, type AppSettings } from '../../app/settings'
import { EMPTY_DIRECT_DRAFT, hasDirectDraft, hasDirectOptions, hasExplicitDirectHeaders, parseDirectDraft, type DirectStreamDraft, type DirectStreamOptions } from '../../core/directStream'
import { isExplicitDirectMediaInput, normalizeHttpLikeUrl, parseSourceInput } from '../../core/mediaSources'
import { pluginHost } from '../../plugins/pluginHost'
import { isRtmpScheme } from '../../core/rtmpUrl'
import {
  DEFAULT_BUFFER_RETENTION_SECONDS,
  normalizeBufferRetentionSeconds,
  type MediaDescriptor,
  type SourceRole,
} from '../../core/types'
import { detectUnsupportedYoutubeCodecs } from '../../media/quality'
import type { PipState } from '../../../electron/pipManager'
import { isExtraStreamId } from '../../../electron/streamIdentity'
import type { OpenStreamInput, StreamSessionView, StreamSessionsSnapshot } from '../../../electron/streamSessions'
import type { StageInsets } from '../../ui/floatingWindow'
import { DirectStreamFields, isDirectStreamInput } from '../DirectStreamFields'
import { Icon, Popover, Segmented } from '../kit'
import { prefersReducedMotion } from '../motion'
import { BrowserImportButton, type BrowserImportOpenOptions } from '../login/BrowserLoginImport'
import { refreshLoginStatus } from '../login/status'
import type { PreviewStatusBadge } from '../PreviewPip'
import { PLATFORM_LABEL, ROLE_LABEL, parseRoomInput, resolveUiSourceInput, type RoomPlatform } from '../sources'
import {
  ComboRestoreCoordinator,
  captureWatchCombo,
  comboSourceFromSession,
  openInputFromComboSource,
  readWatchCombos,
  sanitizeComboName,
  sanitizeComboSource,
  writeWatchCombos,
  type SanitizedComboSource,
  type WatchCombo,
} from './combos'
import {
  clampRect,
  defaultRect,
  pruneLayout,
  readLayout,
  writeLayout,
  type Bounds,
  type Layout,
  type Rect,
} from './layout'
import { MediaRegistry } from './mediaRegistry'
import { SplitLayoutPanel, type PendingPresetOverflow } from './SplitLayoutPanel'
import {
  DEFAULT_SPLIT_GAP,
  MAX_SPLIT_SLOTS,
  computeSplitGeometry,
  createPresetTree,
  findBranch,
  getSplitPreset,
  listLeaves,
  type SplitDirectionAction,
  type SplitDivider,
  type SplitIntersection,
  type SplitNode,
  type SplitPresetId,
} from './splitTree'
import { StreamWindow } from './StreamWindow'
import {
  assignExtraStreamToSlot,
  isWallSplitActive,
  joinSecondaryToWorkspace,
  leaveSecondaryFromWorkspace,
  planPresetApply,
  primarySlotIdOf,
  readWorkspaceState,
  reconcileWorkspace,
  removeWorkspaceSlot,
  resetWorkspaceDivider,
  resizeWorkspaceDivider,
  resizeWorkspaceIntersection,
  secondarySlotIdOf,
  slotIdForExtra,
  splitWorkspaceSlot,
  swapWorkspaceSlots,
  writeWorkspaceState,
  type SplitViewMode,
  type SplitWorkspaceState,
} from './workspaceState'
import './streams.css'

const EXTRA_ID = /^stream-[a-f0-9]{32}$/
const SWAP_DRAG_THRESHOLD_PX = 6
const FALLBACK_MEASURE_BOUNDS: Bounds = { w: 1000, h: 600 }
const PENDING_SEARCH_SLOT_TTL_MS = 60_000

const isSnapshot = (value: unknown): value is StreamSessionsSnapshot =>
  !!value && typeof value === 'object' && Array.isArray((value as StreamSessionsSnapshot).sessions)
const isPipState = (value: unknown): value is PipState =>
  !!value && typeof value === 'object' && typeof (value as PipState).phase === 'string'

/** The 同屏观看 panel's id, which the top bar's + button names as its popover target. */
export const ADD_STREAM_POPOVER = 'add-stream'

export interface SecondarySplitConfig {
  readonly available: boolean
  readonly inSplit: boolean
  readonly role: SourceRole
  readonly title: string
  readonly muted: boolean
  readonly volume: number
  readonly commercialBreak: boolean
  readonly statusBadge?: PreviewStatusBadge | null
  readonly mountRef: (node: HTMLDivElement | null) => void
  readonly onInSplitChange: (inSplit: boolean) => void
  readonly onSwapRoles: () => void
  readonly onDockToPreview: () => void
  readonly onPopout: () => void
  readonly onMuteChange: (muted: boolean) => void
  readonly onVolumeChange: (volume: number) => void
}

export interface SyncedSceneBridge {
  readonly mainRole: SourceRole
  readonly official: { descriptor: MediaDescriptor | null; muted: boolean; volume: number }
  readonly commentary: { descriptor: MediaDescriptor | null; muted: boolean; volume: number }
  readonly getCurrentDescriptor: (role: SourceRole) => MediaDescriptor | null
  readonly getCurrentMainRole: () => SourceRole
  readonly supersedeRole: (role: SourceRole) => void
  readonly unloadRole: (role: SourceRole) => void
  readonly loadRole: (role: SourceRole, source: SanitizedComboSource) => Promise<boolean>
  readonly swapRoles: () => void
  readonly setRoleAudio: (role: SourceRole, audio: { muted?: boolean; volume?: number }) => void
}

interface AddStreamDraft {
  text: string
  roomPlatform: RoomPlatform
  directDraft: DirectStreamDraft
  directOpen: boolean
  youtubeLoginNeeded: boolean
  problem: unknown
}

interface SwapDragState {
  pointerId: number
  sourceSlotId: string
  label: string
  startX: number
  startY: number
  x: number
  y: number
  moved: boolean
  targetSlotId: string | null
}

function slotPositionStyle(
  rect: Rect,
  measured: boolean,
  zIndex?: number,
): CSSProperties {
  if (measured) {
    return {
      left: rect.x,
      top: rect.y,
      width: rect.w,
      height: rect.h,
      ...(zIndex !== undefined ? { zIndex } : {}),
    }
  }
  return {
    left: `${(rect.x / FALLBACK_MEASURE_BOUNDS.w) * 100}%`,
    top: `${(rect.y / FALLBACK_MEASURE_BOUNDS.h) * 100}%`,
    width: `${(rect.w / FALLBACK_MEASURE_BOUNDS.w) * 100}%`,
    height: `${(rect.h / FALLBACK_MEASURE_BOUNDS.h) * 100}%`,
    ...(zIndex !== undefined ? { zIndex } : {}),
  }
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function sameStreamSessionView(a: StreamSessionView, b: StreamSessionView): boolean {
  if (a === b) return true
  if (
    a.id !== b.id
    || a.input !== b.input
    || a.phase !== b.phase
    || a.switching !== b.switching
    || a.bufferGeneration !== b.bufferGeneration
    || a.error !== b.error
  ) {
    return false
  }
  return sameJsonValue(a.errorDetail, b.errorDetail)
    && sameJsonValue(a.stream, b.stream)
    && sameJsonValue(a.buffer, b.buffer)
}

/**
 * Preserve per-stream `StreamSessionView` object identity across IPC snapshots whenever
 * a stream's own fields are unchanged, so progress ticks on stream A do not re-render
 * memoized `StreamWindow` siblings B..N.
 */
export function reconcileIncomingSnapshot(
  previous: StreamSessionsSnapshot | null,
  incoming: StreamSessionsSnapshot,
): StreamSessionsSnapshot {
  if (!previous) return incoming
  const byId = new Map<string, StreamSessionView>()
  for (const view of previous.sessions) byId.set(view.id, view)
  let changed = previous.maxExtraStreams !== incoming.maxExtraStreams
    || previous.sessions.length !== incoming.sessions.length
  const nextSessions = incoming.sessions.map((view, index) => {
    const prev = byId.get(view.id)
    if (prev && sameStreamSessionView(prev, view)) {
      if (previous.sessions[index] !== prev) changed = true
      return prev
    }
    changed = true
    return view
  })
  return changed ? { ...incoming, sessions: nextSessions } : previous
}

export interface PrimaryStreamFallback {
  readonly isMainEmpty: () => boolean
  readonly loadIntoMain: (
    input: string,
    roomPlatform?: RoomPlatform,
    direct?: DirectStreamOptions,
  ) => Promise<{ ok: true } | { ok: false; message: string; detail?: unknown }>
}

export function ExtraStreams({
  adding,
  onAddingChange,
  addTriggerRef,
  onOpenSearch,
  hasPendingSearchSlotRef,
  primaryFallback,
  primaryRef,
  safeInsets,
  secondarySplit,
  syncedScene,
  children,
}: {
  /** The "同屏观看" form is open. */
  adding: boolean
  onAddingChange: (adding: boolean) => void
  addTriggerRef?: React.RefObject<HTMLElement | null>
  onOpenSearch?: () => void
  hasPendingSearchSlotRef?: React.MutableRefObject<() => boolean>
  primaryFallback?: PrimaryStreamFallback
  primaryRef?: React.Ref<HTMLDivElement>
  safeInsets?: StageInsets
  secondarySplit?: SecondarySplitConfig
  syncedScene?: SyncedSceneBridge
  children?: (split: boolean) => React.ReactNode
}): React.ReactNode {
  const [registry] = useState(() => new MediaRegistry())
  const [coordinator] = useState(() => new ComboRestoreCoordinator())
  const [snapshot, setSnapshot] = useState<StreamSessionsSnapshot | null>(null)
  const [pip, setPip] = useState<PipState | null>(null)
  const [streamError, setStreamError, streamDetail] = useErrorState()
  const [pipError, setPipError, pipDetail] = useErrorState()
  const [layout, setLayout] = useState<Layout>(readLayout)
  const [workspace, setWorkspace] = useState<SplitWorkspaceState>(readWorkspaceState)
  const [combos, setCombos] = useState<WatchCombo[]>(readWatchCombos)
  const [restoringComboId, setRestoringComboId] = useState<string | null>(null)
  const [comboNotice, setComboNotice] = useState<string | null>(null)
  const [pendingOverflow, setPendingOverflow] = useState<PendingPresetOverflow | null>(null)
  const [focusedSlotId, setFocusedSlotId] = useState<string | null>(null)
  const [targetSlotForAdd, setTargetSlotForAdd] = useState<string | null>(null)
  const [swapDrag, setSwapDrag] = useState<SwapDragState | null>(null)
  const [order, setOrder] = useState<string[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [bounds, setBounds] = useState<Bounds>({ w: 0, h: 0 })

  const stage = useRef<HTMLDivElement | null>(null)
  const dividerDrag = useRef<{
    pointerId: number
    kind: 'divider' | 'intersection'
    baseTree: SplitNode
    startX: number
    startY: number
    divider?: SplitDivider
    intersection?: SplitIntersection
  } | null>(null)
  const savedLayout = useRef(layout)
  const savedWorkspace = useRef(workspace)
  const previousIds = useRef<ReadonlySet<string>>(new Set())
  const closed = useRef(new Set<string>())
  const sourceIntentById = useRef(new Map<string, SanitizedComboSource>())
  const redactedStreamIds = useRef(new Set<string>())
  const pendingSlotByStreamId = useRef(new Map<string, string>())
  const pendingSearchSlot = useRef<{ slotId: string; at: number } | null>(null)
  const pendingAudioByStreamId = useRef(new Map<string, { muted: boolean; volume: number }>())
  const secondarySplitRef = useRef(secondarySplit)
  secondarySplitRef.current = secondarySplit
  const syncedSceneRef = useRef(syncedScene)
  syncedSceneRef.current = syncedScene
  const primaryFallbackRef = useRef(primaryFallback)
  primaryFallbackRef.current = primaryFallback
  const targetSlotForAddRef = useRef(targetSlotForAdd)
  targetSlotForAddRef.current = targetSlotForAdd
  if (hasPendingSearchSlotRef) {
    hasPendingSearchSlotRef.current = () => {
      const pending = pendingSearchSlot.current
      return Boolean(pending && Date.now() - pending.at <= PENDING_SEARCH_SLOT_TTL_MS)
    }
  }

  useEffect(() => {
    registry.hold()
    return () => {
      coordinator.cancelAll()
      registry.release()
    }
  }, [coordinator, registry])

  // Subscribe first, then read: a push that lands before the read answers is newer than it.
  useEffect(() => {
    let live = true
    let pushedStreams = false
    let pushedPip = false
    const off = apiClient.subscribeFeatures((event) => {
      if (!live) return
      if (event.topic === 'streams' && isSnapshot(event.data)) {
        pushedStreams = true
        const next = event.data
        setSnapshot((prev) => reconcileIncomingSnapshot(prev, next))
        setStreamError(null)
      }
      else if (event.topic === 'pip' && isPipState(event.data)) { pushedPip = true; setPip(event.data); setPipError(null) }
    })
    void apiClient.feature('getStreamSessions', undefined).then((result) => {
      if (!live || pushedStreams) return
      if (!result.ok) setStreamError(result)
      else if (isSnapshot(result.value)) {
        const next = result.value
        setSnapshot((prev) => reconcileIncomingSnapshot(prev, next))
      }
      else setStreamError(displayError({ code: 'invalid-stream-snapshot' }, '无法读取同屏播放状态'))
    }).catch(caught => { if (live && !pushedStreams) setStreamError(caught) })
    void apiClient.feature('getEnhancedPip', undefined).then((result) => {
      if (!live || pushedPip) return
      if (!result.ok) setPipError(result)
      else if (isPipState(result.value)) setPip(result.value)
      else setPipError(displayError({ code: 'invalid-pip-state' }, '无法读取画中画状态'))
    }).catch(caught => { if (live && !pushedPip) setPipError(caught) })
    return () => { live = false; off() }
  }, [])

  useLayoutEffect(() => {
    const node = stage.current
    if (!node) return
    const measure = (): void => setBounds((value) =>
      value.w === node.clientWidth && value.h === node.clientHeight ? value : { w: node.clientWidth, h: node.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const sessions = useMemo(
    () => (snapshot?.sessions ?? []).filter((view) => EXTRA_ID.test(view.id) && !closed.current.has(view.id)),
    [snapshot],
  )
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const idsKey = sessions.map((view) => view.id).join(',')
  const hasSnapshot = snapshot !== null
  const secondaryAvailable = Boolean(secondarySplit?.available)
  const secondaryAvailableRef = useRef(secondaryAvailable)
  secondaryAvailableRef.current = secondaryAvailable
  const externalSecondaryInSplit = Boolean(secondarySplit?.inSplit && secondaryAvailable)

  // Synchronize external `secondarySplit.inSplit` transitions (e.g. from PreviewPip or SecondaryPopout).
  useLayoutEffect(() => {
    setWorkspace((current) => {
      if (externalSecondaryInSplit) {
        if (current.secondaryInSplit && current.viewMode === 'wall' && secondarySlotIdOf(current) !== null) return current
        return joinSecondaryToWorkspace(current)
      }
      if (!current.secondaryInSplit && secondarySlotIdOf(current) === null) return current
      return leaveSecondaryFromWorkspace(current, true)
    })
  }, [externalSecondaryInSplit])

  // Reconcile slots, media registry, floating layout, and intents only when stream membership changes.
  useEffect(() => {
    const liveIds = idsKey ? idsKey.split(',') : []
    const liveSet = new Set(liveIds)
    if (hasSnapshot) {
      const previous = previousIds.current
      previousIds.current = liveSet
      registry.retain(liveSet)
      setLayout((value) => pruneLayout(value, new Set(Object.keys(value).filter(id => !previous.has(id) || liveSet.has(id)))))
      setOrder((value) => value.every((id) => liveSet.has(id)) ? value : value.filter((id) => liveSet.has(id)))
      setSelected((value) => value && !liveSet.has(value) ? null : value)

      // Map a newly opened stream from LiveSearchSheet into the clicked empty slot if still valid.
      const pendingSearch = pendingSearchSlot.current
      if (pendingSearch && Date.now() - pendingSearch.at <= PENDING_SEARCH_SLOT_TTL_MS) {
        const newlyAdded = liveIds.find((id) => !previous.has(id) && !pendingSlotByStreamId.current.has(id))
        if (newlyAdded) {
          pendingSlotByStreamId.current.set(newlyAdded, pendingSearch.slotId)
          pendingSearchSlot.current = null
        }
      } else if (pendingSearch) {
        pendingSearchSlot.current = null
      }

      for (const id of [...sourceIntentById.current.keys()]) {
        if (!liveSet.has(id)) sourceIntentById.current.delete(id)
      }
      for (const id of [...redactedStreamIds.current]) {
        if (!liveSet.has(id)) redactedStreamIds.current.delete(id)
      }
      for (const id of [...pendingSlotByStreamId.current.keys()]) {
        if (!liveSet.has(id)) pendingSlotByStreamId.current.delete(id)
      }
      for (const id of [...pendingAudioByStreamId.current.keys()]) {
        if (!liveSet.has(id)) pendingAudioByStreamId.current.delete(id)
      }
    }

    // Apply any queued combo audio preference once a newly opened media element exists.
    for (const [streamId, audio] of [...pendingAudioByStreamId.current.entries()]) {
      const entry = registry.peek(streamId)
      if (!entry) continue
      entry.media.video.volume = audio.volume
      entry.media.video.muted = audio.muted
      pendingAudioByStreamId.current.delete(streamId)
    }

    setWorkspace((current) => reconcileWorkspace(
      current,
      liveIds,
      secondaryAvailable,
      pendingSlotByStreamId.current,
      { deferAutoPlacement: coordinator.isRestoring() },
    ))
  }, [coordinator, hasSnapshot, idsKey, registry, secondaryAvailable])

  // Record resolved metadata back into `sourceIntentById` so combos capture clean streamer names & qualities.
  useEffect(() => {
    for (const view of sessions) {
      if (redactedStreamIds.current.has(view.id)) continue
      const existing = sourceIntentById.current.get(view.id)
      const resolved = comboSourceFromSession(view, existing)
      if (resolved) sourceIntentById.current.set(view.id, resolved)
    }
  }, [sessions])

  const floating = workspace.viewMode === 'floating'
  const wallSplitActive = isWallSplitActive(workspace)
  const leaves = useMemo(() => listLeaves(workspace.tree), [workspace.tree])
  const measured = bounds.w > 0 && bounds.h > 0
  const effectiveBounds = measured ? bounds : FALLBACK_MEASURE_BOUNDS
  const gap = workspace.borderless ? 0 : DEFAULT_SPLIT_GAP

  const geometry = useMemo(
    () => (wallSplitActive ? computeSplitGeometry(workspace.tree, effectiveBounds, gap) : null),
    [wallSplitActive, workspace.tree, effectiveBounds, gap],
  )
  const geometryRef = useRef(geometry)
  geometryRef.current = geometry

  // Clear temporary focus if the focused slot disappeared, became empty, or we exited wall split.
  useEffect(() => {
    if (!focusedSlotId) return
    if (!wallSplitActive) {
      setFocusedSlotId(null)
      return
    }
    const content = workspace.slots[focusedSlotId]
    if (!content || content.kind === 'empty') {
      setFocusedSlotId(null)
    }
  }, [focusedSlotId, wallSplitActive, workspace.slots])

  // Escape exits single-tile focus cleanly without interfering with open dialogs/popovers.
  useEffect(() => {
    if (!focusedSlotId) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (adding) return
      if (document.querySelector('dialog[open], [data-popover-open="true"]')) return
      event.preventDefault()
      setFocusedSlotId(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [adding, focusedSlotId])

  // A new floating window gets a default cascade position once the theater is measured.
  useEffect(() => {
    if (!floating || bounds.w <= 0 || bounds.h <= 0 || !idsKey) return
    const ids = idsKey.split(',')
    setLayout((value) => {
      const missing = ids.filter((id) => !value[id])
      if (missing.length === 0) return value
      const next = { ...value }
      for (const id of missing) next[id] = defaultRect(ids.indexOf(id), bounds, safeInsets)
      return next
    })
  }, [bounds, floating, idsKey, safeInsets])

  useEffect(() => {
    if (savedLayout.current === layout) return
    writeLayout(layout)
    savedLayout.current = layout
  }, [layout])

  // Persist workspace tree/mode/ratios (never during an active divider drag frame).
  useEffect(() => {
    if (savedWorkspace.current === workspace || dividerDrag.current !== null) return
    writeWorkspaceState(workspace)
    savedWorkspace.current = workspace
  }, [workspace])

  const commitWorkspace = useCallback((next: SplitWorkspaceState) => {
    setWorkspace(next)
    writeWorkspaceState(next)
    savedWorkspace.current = next
  }, [])

  const select = useCallback((id: string) => {
    setSelected(id)
    setOrder((value) => value.at(-1) === id ? value : [...value.filter((item) => item !== id), id])
  }, [])

  const commitRect = useCallback((id: string, rect: Rect) => setLayout((value) => ({ ...value, [id]: rect })), [])

  /** Results of open/switch/restart update only a session that is still listed. */
  const applyView = useCallback((view: StreamSessionView, insert = false) => {
    if (closed.current.has(view.id)) return
    setSnapshot((value) => {
      if (!value) return insert ? { maxExtraStreams: Number.MAX_SAFE_INTEGER, sessions: [view] } : value
      const present = value.sessions.some((item) => item.id === view.id)
      if (!present && !insert) return value
      return { ...value, sessions: present ? value.sessions.map((item) => item.id === view.id ? view : item) : [...value.sessions, view] }
    })
  }, [])

  const removeLocal = useCallback((id: string) => {
    closed.current.add(id)
    registry.dispose(id)
    sourceIntentById.current.delete(id)
    redactedStreamIds.current.delete(id)
    pendingSlotByStreamId.current.delete(id)
    pendingAudioByStreamId.current.delete(id)
    setSnapshot((value) => value && { ...value, sessions: value.sessions.filter((item) => item.id !== id) })
  }, [registry])

  const full = snapshot !== null && snapshot.maxExtraStreams > 0 && sessions.length >= snapshot.maxExtraStreams
  const session = useOptionalSession()
  const [savedDraft, setSavedDraft] = useState<AddStreamDraft | null>(null)
  const [formResetSeq, setFormResetSeq] = useState(0)
  const submitLockRef = useRef(false)
  const addingRef = useRef(adding)
  addingRef.current = adding
  const prevAddingRef = useRef(adding)

  useEffect(() => {
    const wasAdding = prevAddingRef.current
    prevAddingRef.current = adding
    if (wasAdding && !adding) {
      if (!pendingImportRef.current) {
        setSavedDraft(null)
        setTargetSlotForAdd(null)
      }
      setPendingOverflow(null)
    }
  }, [adding])
  const fullRef = useRef(full)
  fullRef.current = full
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const pendingImportRef = useRef<{
    token: string
    draft: AddStreamDraft
    retryConsumed: boolean
    retryInFlight: boolean
    succeeded: boolean
    dialogClosed: boolean
  } | null>(null)

  const recordOpenedStream = useCallback((
    view: StreamSessionView,
    text: string,
    roomPlatform: RoomPlatform,
    direct?: DirectStreamOptions,
  ) => {
    const input = openInputFor(text, roomPlatform, direct, session?.settings ?? loadSettings())
    const hasHeaders = hasExplicitDirectHeaders(direct)
    if (hasHeaders) {
      redactedStreamIds.current.add(view.id)
      sourceIntentById.current.delete(view.id)
    } else {
      const intent = sanitizeComboSource({
        input: input.input,
        platform: input.platform ?? (parseSourceInput(input.input).ok ? (parseSourceInput(input.input) as { ok: true; platform: SanitizedComboSource['platform'] }).platform : roomPlatform),
        label: direct?.label || view.input,
        customLabel: Boolean(direct?.label),
        quality: input.quality,
      })
      if (intent) sourceIntentById.current.set(view.id, intent)
    }
    if (targetSlotForAdd) {
      const targetSlot = targetSlotForAdd
      pendingSlotByStreamId.current.set(view.id, targetSlot)
      // Explicitly move into the requested empty slot immediately in case an early `opening`
      // IPC push already auto-placed `view.id` into an earlier empty slot before RPC return.
      setWorkspace((current) => {
        const slot = current.slots[targetSlot]
        if (slot && (slot.kind === 'empty' || (slot.kind === 'extra' && slot.streamId === view.id))) {
          return assignExtraStreamToSlot(current, targetSlot, view.id)
        }
        return current
      })
      setTargetSlotForAdd(null)
    }
    applyView(view, true)
    select(view.id)
  }, [applyView, select, session, targetSlotForAdd])

  const prepareYoutubeImport = useCallback((draft: AddStreamDraft): BrowserImportOpenOptions => {
    const entry = {
      token: crypto.randomUUID(),
      draft,
      retryConsumed: false,
      retryInFlight: false,
      succeeded: false,
      dialogClosed: false,
    }
    pendingImportRef.current = entry
    setSavedDraft(draft)

    const keepDraft = (next: Partial<AddStreamDraft>): void => {
      const updated: AddStreamDraft = { ...entry.draft, ...next }
      entry.draft = updated
      if (mountedRef.current) setSavedDraft(updated)
    }

    const onImported = async (): Promise<void> => {
      if (!mountedRef.current || entry.retryConsumed) return
      entry.retryConsumed = true
      entry.retryInFlight = true
      try {
        if (fullRef.current) {
          keepDraft({ youtubeLoginNeeded: false, problem: '同屏已满，关闭一路后可继续添加' })
          return
        }
        if (submitLockRef.current) return
        submitLockRef.current = true
        try {
          const status = await apiClient.loginStatus().catch(() => null)
          if (!mountedRef.current) return
          if (!status?.ok || !status.value?.youtube?.loggedIn) {
            keepDraft({ youtubeLoginNeeded: true, problem: 'YouTube 登录态尚未确认，请重试或使用独立窗口登录' })
            return
          }
          if (fullRef.current) {
            keepDraft({ youtubeLoginNeeded: false, problem: '同屏已满，关闭一路后可继续添加' })
            return
          }
          const parsedDirect = parseDirectDraft(entry.draft.directDraft, entry.draft.text)
          if (!parsedDirect.ok) {
            keepDraft({ youtubeLoginNeeded: false, directOpen: true, problem: parsedDirect.message })
            return
          }
          const fallback = primaryFallbackRef.current
          if (fallback?.isMainEmpty() && !targetSlotForAddRef.current) {
            const loaded = await fallback.loadIntoMain(entry.draft.text, entry.draft.roomPlatform, parsedDirect.options)
            if (!mountedRef.current) return
            if (loaded.ok) {
              entry.succeeded = true
              if (pendingImportRef.current === entry) setSavedDraft(null)
              setFormResetSeq((n) => n + 1)
            } else {
              keepDraft({ youtubeLoginNeeded: false, problem: loaded })
            }
            return
          }
          const result = await apiClient.feature(
            'openStreamSession',
            openInputFor(entry.draft.text, entry.draft.roomPlatform, parsedDirect.options, session?.settings ?? loadSettings()),
          )
          if (!mountedRef.current) return
          if (result.ok) {
            entry.succeeded = true
            if (pendingImportRef.current === entry) setSavedDraft(null)
            recordOpenedStream(result.value, entry.draft.text, entry.draft.roomPlatform, parsedDirect.options)
            setFormResetSeq((n) => n + 1)
          } else {
            keepDraft({ youtubeLoginNeeded: false, problem: result })
          }
        } catch (caught) {
          if (mountedRef.current) {
            keepDraft({ youtubeLoginNeeded: false, problem: displayError(caught, '同屏直播间打开失败') })
          }
        } finally {
          submitLockRef.current = false
        }
      } finally {
        entry.retryInFlight = false
        if (mountedRef.current && entry.dialogClosed) {
          if (pendingImportRef.current === entry) pendingImportRef.current = null
          if (!addingRef.current) {
            setSavedDraft(null)
            setTargetSlotForAdd(null)
          } else if (!entry.succeeded) {
            setSavedDraft(entry.draft)
          }
        }
      }
    }

    const onClose = (): void => {
      entry.dialogClosed = true
      if (entry.retryInFlight) return
      if (pendingImportRef.current === entry) pendingImportRef.current = null
      if (!mountedRef.current) return
      if (!addingRef.current) {
        setSavedDraft(null)
        setTargetSlotForAdd(null)
      } else if (entry.succeeded) {
        setSavedDraft(null)
      } else {
        setSavedDraft(entry.draft)
      }
    }

    return { onImported, onClose }
  }, [onAddingChange, recordOpenedStream, session])

  // ---------- Split-wall & preset actions ----------

  const handleViewModeChange = useCallback((mode: SplitViewMode) => {
    setPendingOverflow(null)
    setFocusedSlotId(null)
    if (mode === 'floating') {
      if (workspace.secondaryInSplit || secondarySplitRef.current?.inSplit) {
        secondarySplitRef.current?.onDockToPreview()
      }
      commitWorkspace({
        ...leaveSecondaryFromWorkspace(workspace, false),
        viewMode: 'floating',
      })
      return
    }
    const liveIds = sessions.map((s) => s.id)
    commitWorkspace(reconcileWorkspace({ ...workspace, viewMode: 'wall' }, liveIds, secondaryAvailable))
  }, [commitWorkspace, secondaryAvailable, sessions, workspace])

  const executePresetApply = useCallback((presetId: SplitPresetId, closeOverflow: boolean) => {
    setPendingOverflow(null)
    setFocusedSlotId(null)
    const liveIds = sessions.map((s) => s.id)
    const plan = planPresetApply(workspace, presetId, liveIds, secondaryAvailable)

    if (plan.overflowStreamIds.length > 0 && !closeOverflow) {
      setPendingOverflow({
        presetId,
        presetLabel: getSplitPreset(presetId).label,
        overflowCount: plan.overflowStreamIds.length,
      })
      return
    }

    if (plan.secondaryDockedOut) {
      secondarySplitRef.current?.onDockToPreview()
    }
    if (plan.overflowStreamIds.length > 0) {
      for (const streamId of plan.overflowStreamIds) {
        removeLocal(streamId)
        if (isExtraStreamId(streamId)) {
          void apiClient.feature('closeStreamSession', { id: streamId }).catch(() => {})
        }
      }
    }
    commitWorkspace(plan.nextState)
  }, [commitWorkspace, removeLocal, secondaryAvailable, sessions, workspace])

  const handleSelectPreset = useCallback((presetId: SplitPresetId) => {
    // Clicking the currently active preset resets all divider weights to defaults without closing streams.
    if (workspace.viewMode === 'wall' && workspace.presetId === presetId) {
      setPendingOverflow(null)
      const freshTree = createPresetTree(presetId)
      const oldLeaves = listLeaves(workspace.tree)
      const freshLeaves = listLeaves(freshTree)
      if (oldLeaves.length === freshLeaves.length) {
        const nextSlots: Record<string, SplitWorkspaceState['slots'][string]> = {}
        for (let i = 0; i < freshLeaves.length; i += 1) {
          nextSlots[freshLeaves[i]!.id] = workspace.slots[oldLeaves[i]!.id] ?? { kind: 'empty' }
        }
        commitWorkspace({ ...workspace, tree: freshTree, slots: nextSlots, autoPromotedFromSingle: false })
        return
      }
    }
    executePresetApply(presetId, false)
  }, [commitWorkspace, executePresetApply, workspace])

  const handleToggleBorderless = useCallback((borderless: boolean) => {
    commitWorkspace({ ...workspace, borderless })
  }, [commitWorkspace, workspace])

  const handleToggleSecondaryInSplit = useCallback((enabled: boolean, preferredSlotId?: string) => {
    if (!secondarySplitRef.current?.available) return
    setPendingOverflow(null)
    if (enabled) {
      setFocusedSlotId(null)
      const next = joinSecondaryToWorkspace(workspace, preferredSlotId)
      commitWorkspace(next)
      secondarySplitRef.current.onInSplitChange(true)
    } else {
      const next = leaveSecondaryFromWorkspace(workspace, true)
      commitWorkspace(next)
      secondarySplitRef.current.onDockToPreview()
    }
  }, [commitWorkspace, workspace])

  const handleSplitSlot = useCallback((slotId: string, direction: SplitDirectionAction) => {
    setPendingOverflow(null)
    const result = splitWorkspaceSlot(workspace, slotId, direction)
    if (!result) return
    commitWorkspace(result.state)
  }, [commitWorkspace, workspace])

  const handleRemoveEmptySlot = useCallback((slotId: string) => {
    const result = removeWorkspaceSlot(workspace, slotId)
    if (!result) return
    if (result.removed.kind === 'extra') {
      removeLocal(result.removed.streamId)
      if (isExtraStreamId(result.removed.streamId)) {
        void apiClient.feature('closeStreamSession', { id: result.removed.streamId }).catch(() => {})
      }
    } else if (result.removed.kind === 'secondary') {
      secondarySplitRef.current?.onDockToPreview()
    }
    commitWorkspace(result.state)
  }, [commitWorkspace, removeLocal, workspace])

  const handleToggleFocus = useCallback((slotId: string) => {
    setFocusedSlotId((current) => (current === slotId ? null : slotId))
  }, [])

  // ---------- Pointer drag-to-swap across ANY two wall slots ----------

  const hitSlotAt = useCallback((clientX: number, clientY: number): string | null => {
    const stageNode = stage.current
    const geom = geometryRef.current
    if (!stageNode || !geom) return null
    const box = stageNode.getBoundingClientRect()
    const scaleX = measured ? 1 : FALLBACK_MEASURE_BOUNDS.w / Math.max(1, box.width)
    const scaleY = measured ? 1 : FALLBACK_MEASURE_BOUNDS.h / Math.max(1, box.height)
    const x = (clientX - box.left) * scaleX
    const y = (clientY - box.top) * scaleY
    for (const [id, rect] of Object.entries(geom.rects)) {
      if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) {
        return id
      }
    }
    return null
  }, [measured])

  const beginSwapDrag = useCallback((slotId: string, label: string, event: ReactPointerEvent<HTMLElement>) => {
    if (!wallSplitActive || focusedSlotId || event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startY = event.clientY
    const pointerId = event.pointerId
    let active: SwapDragState = {
      pointerId,
      sourceSlotId: slotId,
      label,
      startX,
      startY,
      x: startX,
      y: startY,
      moved: false,
      targetSlotId: null,
    }
    setSwapDrag(active)

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onCancel)
    }

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      const moved = active.moved || Math.hypot(dx, dy) >= SWAP_DRAG_THRESHOLD_PX
      const hit = moved ? hitSlotAt(moveEvent.clientX, moveEvent.clientY) : null
      active = {
        ...active,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
        moved,
        targetSlotId: hit && hit !== slotId ? hit : null,
      }
      setSwapDrag(active)
    }

    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return
      cleanup()
      setSwapDrag(null)
      if (active.moved && active.targetSlotId && active.targetSlotId !== slotId) {
        setWorkspace((current) => {
          const next = swapWorkspaceSlots(current, slotId, active.targetSlotId!)
          if (next !== current) {
            writeWorkspaceState(next)
            savedWorkspace.current = next
          }
          return next
        })
      }
    }

    const onCancel = (): void => {
      cleanup()
      setSwapDrag(null)
    }

    const onKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        onCancel()
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onCancel)
  }, [focusedSlotId, hitSlotAt, wallSplitActive])

  // ---------- Divider & 2-axis intersection dragging ----------

  const beginDividerPointer = (divider: SplitDivider) => (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    dividerDrag.current = {
      pointerId: event.pointerId,
      kind: 'divider',
      baseTree: workspace.tree,
      startX: event.clientX,
      startY: event.clientY,
      divider,
    }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* jsdom */ }
  }

  const moveDividerPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dividerDrag.current
    if (!drag || drag.kind !== 'divider' || !drag.divider || drag.pointerId !== event.pointerId) return
    const delta = drag.divider.axis === 'horizontal'
      ? event.clientX - drag.startX
      : event.clientY - drag.startY
    setWorkspace((current) => resizeWorkspaceDivider(
      current,
      drag.baseTree,
      drag.divider!.branchId,
      drag.divider!.index,
      delta,
      effectiveBounds,
      gap,
    ))
  }

  const endDividerPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dividerDrag.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dividerDrag.current = null
    setWorkspace((current) => {
      writeWorkspaceState(current)
      savedWorkspace.current = current
      return current
    })
  }

  const beginIntersectionPointer = (hit: SplitIntersection) => (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    dividerDrag.current = {
      pointerId: event.pointerId,
      kind: 'intersection',
      baseTree: workspace.tree,
      startX: event.clientX,
      startY: event.clientY,
      intersection: hit,
    }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* jsdom */ }
  }

  const moveIntersectionPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dividerDrag.current
    if (!drag || drag.kind !== 'intersection' || !drag.intersection || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    setWorkspace((current) => resizeWorkspaceIntersection(
      current,
      drag.baseTree,
      drag.intersection!,
      dx,
      dy,
      effectiveBounds,
      gap,
    ))
  }

  // ---------- Watch-scene combos CRUD & serialized restore ----------

  const persistCombos = useCallback((next: WatchCombo[]) => {
    setCombos(next)
    writeWatchCombos(next)
  }, [])

  const buildCurrentCombo = useCallback((name: string, id?: string) => {
    const synced = syncedSceneRef.current
    return captureWatchCombo({
      id,
      name,
      workspace,
      sessions: sessions.filter((s) => !redactedStreamIds.current.has(s.id)),
      sourceIntentById: sourceIntentById.current,
      readExtraAudio: (streamId) => {
        const video = registry.peek(streamId)?.media.video
        return {
          muted: video ? video.muted : true,
          volume: video ? video.volume : 1,
        }
      },
      synced: synced
        ? {
            mainRole: synced.mainRole,
            official: synced.official,
            commentary: synced.commentary,
          }
        : {
            mainRole: 'official',
            official: { descriptor: null, muted: false, volume: 1 },
            commentary: { descriptor: null, muted: true, volume: 1 },
          },
    })
  }, [registry, sessions, workspace])

  const handleSaveCombo = useCallback((name: string) => {
    const { combo, skippedRtmpCount } = buildCurrentCombo(name)
    persistCombos([combo, ...combos])
    setComboNotice(
      skippedRtmpCount > 0
        ? `已保存「${combo.name}」（为保护推流密钥，${skippedRtmpCount} 路 RTMP 源未写入本地组合）`
        : `已保存观赛组合「${combo.name}」`,
    )
  }, [buildCurrentCombo, combos, persistCombos])

  const handleOverwriteCombo = useCallback((existing: WatchCombo) => {
    const { combo, skippedRtmpCount } = buildCurrentCombo(existing.name, existing.id)
    persistCombos(combos.map((item) => (item.id === existing.id ? combo : item)))
    setComboNotice(
      skippedRtmpCount > 0
        ? `已更新「${combo.name}」（${skippedRtmpCount} 路 RTMP 源未写入本地组合）`
        : `已用当前现场更新「${combo.name}」`,
    )
  }, [buildCurrentCombo, combos, persistCombos])

  const handleRenameCombo = useCallback((id: string, name: string) => {
    const clean = sanitizeComboName(name)
    if (!clean) return
    persistCombos(combos.map((item) => (item.id === id ? { ...item, name: clean, updatedAt: Date.now() } : item)))
  }, [combos, persistCombos])

  const handleDeleteCombo = useCallback((id: string) => {
    persistCombos(combos.filter((item) => item.id !== id))
    setComboNotice(null)
  }, [combos, persistCombos])

  const getBufferRetentionSeconds = useCallback(
    () => normalizeBufferRetentionSeconds((session?.settings ?? loadSettings()).bufferRetentionSeconds),
    [session],
  )
  const handleApplyCombo = useCallback((combo: WatchCombo) => {
    setRestoringComboId(combo.id)
    setComboNotice(`正在恢复「${combo.name}」…`)
    setPendingOverflow(null)
    setFocusedSlotId(null)

    const currentSettings = session?.settings ?? loadSettings()
    const compactStream = currentSettings.performanceMode === true
    const configuredRetain = normalizeBufferRetentionSeconds(currentSettings.bufferRetentionSeconds)
    const retainSeconds = configuredRetain !== DEFAULT_BUFFER_RETENTION_SECONDS ? configuredRetain : undefined
    const preferHighestQuality = compactStream
      ? false
      : (typeof currentSettings.autoHighestQuality === 'boolean' ? currentSettings.autoHighestQuality : undefined)
    const excludeYoutubeCodecs = detectUnsupportedYoutubeCodecs()

    void coordinator.restore(combo, {
      getCurrentSyncedDescriptor: (role) => syncedSceneRef.current?.getCurrentDescriptor(role) ?? null,
      getCurrentMainRole: () => syncedSceneRef.current?.getCurrentMainRole() ?? 'official',
      supersedeSyncedRole: (role) => syncedSceneRef.current?.supersedeRole(role),
      unloadSyncedRole: (role) => syncedSceneRef.current?.unloadRole(role),
      loadSyncedRole: async (role, source) => {
        if (!syncedSceneRef.current) return true
        return syncedSceneRef.current.loadRole(role, source)
      },
      swapSyncedRoles: () => syncedSceneRef.current?.swapRoles(),
      setSyncedAudio: (role, audio) => syncedSceneRef.current?.setRoleAudio(role, audio),
      fetchLiveExtraSessions: async () => {
        const result = await apiClient.feature('getStreamSessions', undefined).catch(() => null)
        if (result?.ok && isSnapshot(result.value)) {
          const next = result.value
          if (mountedRef.current) setSnapshot((prev) => reconcileIncomingSnapshot(prev, next))
          return next.sessions.filter((view) => EXTRA_ID.test(view.id) && !closed.current.has(view.id))
        }
        return sessions
      },
      getExtraSourceIntent: (streamId) => sourceIntentById.current.get(streamId),
      rememberExtraSourceIntent: (streamId, source) => {
        sourceIntentById.current.set(streamId, source)
      },
      closeExtraSession: async (streamId) => {
        removeLocal(streamId)
        if (isExtraStreamId(streamId)) {
          await apiClient.feature('closeStreamSession', { id: streamId }).catch(() => {})
        }
      },
      openExtraSession: async (source) => {
        const result = await apiClient.feature(
          'openStreamSession',
          openInputFromComboSource(source, preferHighestQuality, excludeYoutubeCodecs, compactStream || undefined, retainSeconds),
        ).catch((caught) => ({ ok: false as const, message: displayError(caught, '打开失败').message }))
        if (result.ok) {
          if (result.value.phase === 'failed') {
            removeLocal(result.value.id)
            if (isExtraStreamId(result.value.id)) {
              void apiClient.feature('closeStreamSession', { id: result.value.id }).catch(() => {})
            }
            return { ok: false, message: result.value.error || '打开失败' }
          }
          applyView(result.value, true)
          return { ok: true, view: result.value }
        }
        return { ok: false, message: result.message || '打开失败' }
      },
      switchExtraQuality: async (streamId, quality) => {
        if (!isExtraStreamId(streamId)) return
        const result = await apiClient.feature('switchStreamSessionQuality', { id: streamId, quality })
        if (result.ok) applyView(result.value)
      },
      applyExtraAudio: (streamId, audio) => {
        const entry = registry.peek(streamId)
        if (entry) {
          entry.media.video.volume = audio.volume
          entry.media.video.muted = audio.muted
        } else {
          pendingAudioByStreamId.current.set(streamId, audio)
        }
      },
      applyWorkspaceLayout: (next) => {
        if (next.secondaryInSplit) {
          secondarySplitRef.current?.onInSplitChange(true)
        } else if (secondarySplitRef.current?.inSplit) {
          secondarySplitRef.current.onDockToPreview()
        }
        setWorkspace((current) => {
          const updated: SplitWorkspaceState = {
            ...current,
            viewMode: 'wall',
            presetId: next.presetId,
            tree: next.tree,
            slots: next.slots,
            borderless: next.borderless,
            secondaryInSplit: next.secondaryInSplit,
            autoPromotedFromSingle: false,
          }
          writeWorkspaceState(updated)
          savedWorkspace.current = updated
          return updated
        })
      },
      assignExtraToSlot: (slotId, streamId) => {
        pendingSlotByStreamId.current.set(streamId, slotId)
        setWorkspace((current) => assignExtraStreamToSlot(current, slotId, streamId))
      },
    }).then((result) => {
      if (!mountedRef.current) return
      setRestoringComboId((current) => (current === combo.id ? null : current))
      if (!coordinator.isRestoring()) {
        setWorkspace((current) => reconcileWorkspace(
          current,
          sessionsRef.current.map((s) => s.id),
          secondaryAvailableRef.current,
          pendingSlotByStreamId.current,
        ))
      }
      if (result.status === 'cancelled') return
      if (result.failures.length > 0) {
        setComboNotice(`已恢复「${combo.name}」，部分房间未成功：${result.failures.join('；')}`)
      } else {
        setComboNotice(`已恢复观赛组合「${combo.name}」`)
      }
    })
  }, [applyView, coordinator, registry, removeLocal, session, sessions])

  // ---------- Computed placement per mounted entity ----------

  const primarySlotId = primarySlotIdOf(workspace)
  const secondarySlotId = secondarySlotIdOf(workspace)
  const secondaryTileActive = Boolean(
    wallSplitActive
    && secondarySplit?.available
    && workspace.secondaryInSplit
    && secondarySlotId
    && geometry?.rects[secondarySlotId],
  )
  const fullStageRect: Rect = { x: 0, y: 0, w: effectiveBounds.w, h: effectiveBounds.h }
  const canSplitMore = leaves.length < MAX_SPLIT_SLOTS

  const primaryFocused = wallSplitActive && focusedSlotId === primarySlotId
  const primaryHiddenByFocus = wallSplitActive && focusedSlotId !== null && focusedSlotId !== primarySlotId
  const primaryWallRect = wallSplitActive
    ? (primaryFocused ? fullStageRect : geometry?.rects[primarySlotId] ?? fullStageRect)
    : null

  const secondaryFocused = secondaryTileActive && focusedSlotId === secondarySlotId
  const secondaryHiddenByFocus = secondaryTileActive && focusedSlotId !== null && focusedSlotId !== secondarySlotId
  const secondaryWallRect = secondaryTileActive
    ? (secondaryFocused ? fullStageRect : geometry!.rects[secondarySlotId!]!)
    : null

  const emptyLeaves = wallSplitActive
    ? leaves.filter((leaf) => workspace.slots[leaf.id]?.kind === 'empty')
    : []

  return (
    <div
      className="streams-stage"
      ref={stage}
      data-split={wallSplitActive ? 'wall' : undefined}
      data-borderless={wallSplitActive && workspace.borderless ? 'true' : undefined}
      data-swapping={swapDrag?.moved ? 'true' : undefined}
    >
      {/* 1. Primary synchronized stage — stable mount across every layout transition */}
      <div
        className={`streams-primary ${wallSplitActive ? 'is-wall-slot' : ''} ${primaryFocused ? 'is-focused-slot' : ''} ${primaryHiddenByFocus ? 'is-hidden-by-focus' : ''} ${swapDrag?.moved && swapDrag.sourceSlotId === primarySlotId ? 'is-swap-source' : ''} ${swapDrag?.moved && swapDrag.targetSlotId === primarySlotId ? 'is-swap-target' : ''}`.trim()}
        ref={primaryRef}
        data-slot-id={wallSplitActive ? primarySlotId : undefined}
        aria-hidden={primaryHiddenByFocus || undefined}
        style={primaryWallRect ? slotPositionStyle(primaryWallRect, measured, primaryFocused ? 8 : primaryHiddenByFocus ? 0 : 2) : undefined}
      >
        {children?.(wallSplitActive)}

        {wallSplitActive && (
          <div className="xs-primary-slotbar" role="toolbar" aria-label="主画面分屏操作">
            {!primaryFocused && (
              <span
                className="xs-primary-drag"
                role="button"
                tabIndex={0}
                aria-label="拖动主画面交换分屏位置"
                title="按住拖动到其他格子交换位置"
                onPointerDown={(event) => beginSwapDrag(primarySlotId, '主画面', event)}
              >
                <Icon name="grip" />
                <span>主画面</span>
              </span>
            )}
            {!primaryFocused && canSplitMore && (
              <>
                <button
                  type="button"
                  className="icon-btn xs-slot-action"
                  onClick={() => handleSplitSlot(primarySlotId, 'right')}
                  aria-label="主画面向右拆分"
                  title="向右拆分新格"
                >
                  <Icon name="splitRight" />
                </button>
                <button
                  type="button"
                  className="icon-btn xs-slot-action"
                  onClick={() => handleSplitSlot(primarySlotId, 'down')}
                  aria-label="主画面向下拆分"
                  title="向下拆分新格"
                >
                  <Icon name="splitDown" />
                </button>
              </>
            )}
            <button
              type="button"
              className={`icon-btn xs-slot-action ${primaryFocused ? 'is-on' : ''}`.trim()}
              onClick={() => handleToggleFocus(primarySlotId)}
              aria-label={primaryFocused ? '退出主画面聚焦' : '聚焦放大主画面'}
              title={primaryFocused ? '退出聚焦（Esc）' : '聚焦放大主画面'}
            >
              <Icon name={primaryFocused ? 'shrink' : 'expand'} />
            </button>
          </div>
        )}

        {(streamError || pipError) && <div className="extra-streams">
          {streamError && <p className="xs-state-error" role="alert"><ErrorText error={streamDetail ?? streamError} message={streamError} /></p>}
          {pipError && <p className="xs-state-error" role="alert"><ErrorText error={pipDetail ?? pipError} message={pipError} /></p>}
        </div>}
      </div>

      {/* 2. Optional synced secondary stream split tile */}
      {secondaryTileActive && secondarySplit && secondaryWallRect && secondarySlotId && (
        <section
          className={`xs-window xs-secondary-window is-wall-slot ${secondaryFocused ? 'is-focused-slot' : ''} ${secondaryHiddenByFocus ? 'is-hidden-by-focus' : ''} ${swapDrag?.moved && swapDrag.sourceSlotId === secondarySlotId ? 'is-swap-source' : ''} ${swapDrag?.moved && swapDrag.targetSlotId === secondarySlotId ? 'is-swap-target' : ''}`.trim()}
          style={slotPositionStyle(secondaryWallRect, measured, secondaryFocused ? 8 : secondaryHiddenByFocus ? 0 : 2)}
          role="group"
          aria-label={`同步副画面：${ROLE_LABEL[secondarySplit.role]}`}
          aria-hidden={secondaryHiddenByFocus || undefined}
          data-slot-id={secondarySlotId}
          data-secondary-split="true"
        >
          <header
            className="xs-head"
            onPointerDown={(event) => {
              if (secondaryFocused || event.button !== 0) return
              if (event.target instanceof Element && event.target.closest('button, select, input')) return
              beginSwapDrag(secondarySlotId, secondarySplit.title || ROLE_LABEL[secondarySplit.role], event)
            }}
          >
            <span className="xs-role-pill">{ROLE_LABEL[secondarySplit.role]}</span>
            <span className="xs-room">{secondarySplit.title || ROLE_LABEL[secondarySplit.role]}</span>
            <span className="xs-status">同步</span>
            <button
              type="button"
              className="icon-btn xs-slot-action"
              onClick={secondarySplit.onSwapRoles}
              aria-label="设为主画面"
              title="与主画面切换同步角色"
            >
              <Icon name="swap" />
            </button>
            {!secondaryFocused && canSplitMore && (
              <>
                <button
                  type="button"
                  className="icon-btn xs-slot-action"
                  onClick={() => handleSplitSlot(secondarySlotId, 'right')}
                  aria-label="副画面向右拆分"
                  title="向右拆分新格"
                >
                  <Icon name="splitRight" />
                </button>
                <button
                  type="button"
                  className="icon-btn xs-slot-action"
                  onClick={() => handleSplitSlot(secondarySlotId, 'down')}
                  aria-label="副画面向下拆分"
                  title="向下拆分新格"
                >
                  <Icon name="splitDown" />
                </button>
              </>
            )}
            <button
              type="button"
              className={`icon-btn xs-slot-action ${secondaryFocused ? 'is-on' : ''}`.trim()}
              onClick={() => handleToggleFocus(secondarySlotId)}
              aria-label={secondaryFocused ? '退出副画面聚焦' : '聚焦放大副画面'}
              title={secondaryFocused ? '退出聚焦（Esc）' : '聚焦放大副画面'}
            >
              <Icon name={secondaryFocused ? 'shrink' : 'expand'} />
            </button>
            <button
              type="button"
              className="icon-btn xs-slot-action"
              onClick={() => handleToggleSecondaryInSplit(false)}
              aria-label="退回画中画预览"
              title="移出分屏并退回画中画预览"
            >
              <Icon name="pip" />
            </button>
            <button
              type="button"
              className="icon-btn xs-slot-action"
              onClick={secondarySplit.onPopout}
              aria-label="弹出独立副屏"
              title="弹出独立副屏窗口"
            >
              <Icon name="popout" />
            </button>
          </header>

          <div className="xs-stage">
            <div className="xs-mount" ref={secondarySplit.mountRef} />
            {secondarySplit.commercialBreak && (
              <span className="xs-notice xs-commercial-notice" role="status">Twitch 广告时段</span>
            )}
            {secondarySplit.statusBadge && (
              <span className="xs-notice" data-tone={secondarySplit.statusBadge.tone} role="status">
                {secondarySplit.statusBadge.text}
              </span>
            )}
          </div>

          <footer className="xs-controls">
            <button
              type="button"
              className="icon-btn"
              onClick={() => secondarySplit.onMuteChange(!secondarySplit.muted)}
              aria-label={secondarySplit.muted ? '取消副画面静音' : '静音副画面'}
              title={secondarySplit.muted ? '取消静音' : '静音'}
            >
              <Icon name={secondarySplit.muted ? 'mute' : 'volume'} />
            </button>
            <input
              type="range"
              className="xs-volume"
              min={0}
              max={1}
              step={0.05}
              value={secondarySplit.muted ? 0 : secondarySplit.volume}
              style={{ '--fill': `${Math.round((secondarySplit.muted ? 0 : secondarySplit.volume) * 100)}%` } as CSSProperties}
              onChange={(event) => secondarySplit.onVolumeChange(Number(event.target.value))}
              aria-label="副画面音量"
            />
            <span className="xs-spacer" />
            <button type="button" className="btn-quiet small" onClick={secondarySplit.onSwapRoles}>
              切为主画面
            </button>
          </footer>
        </section>
      )}

      {/* 3. Interactive empty placeholder slots in wall split mode */}
      {wallSplitActive && geometry && !focusedSlotId && emptyLeaves.map((leaf) => {
        const rect = geometry.rects[leaf.id]
        if (!rect) return null
        const isTarget = swapDrag?.moved && swapDrag.targetSlotId === leaf.id
        return (
          <section
            key={leaf.id}
            className={`xs-empty-slot ${isTarget ? 'is-swap-target' : ''}`.trim()}
            style={slotPositionStyle(rect, measured, 2)}
            data-slot-id={leaf.id}
            aria-label="空白分屏槽位"
          >
            <div className="xs-empty-tools">
              {canSplitMore && (
                <>
                  <button
                    type="button"
                    className="icon-btn xs-slot-action"
                    onClick={() => handleSplitSlot(leaf.id, 'right')}
                    aria-label="空格向右拆分"
                    title="向右拆分"
                  >
                    <Icon name="splitRight" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn xs-slot-action"
                    onClick={() => handleSplitSlot(leaf.id, 'down')}
                    aria-label="空格向下拆分"
                    title="向下拆分"
                  >
                    <Icon name="splitDown" />
                  </button>
                </>
              )}
              <button
                type="button"
                className="icon-btn xs-slot-action"
                onClick={() => handleRemoveEmptySlot(leaf.id)}
                aria-label="移除此空位并合并空间"
                title="移除此空位并合并空间"
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="xs-empty-center">
              <button
                type="button"
                className="btn-glass small"
                data-keep-manual-popover="true"
                disabled={full}
                onClick={() => {
                  setTargetSlotForAdd(leaf.id)
                  onAddingChange(true)
                }}
              >
                <Icon name="plus" />
                <span>添加直播间</span>
              </button>
              {onOpenSearch && (
                <button
                  type="button"
                  className="btn-quiet small"
                  data-keep-manual-popover="true"
                  disabled={full}
                  onClick={() => {
                    pendingSearchSlot.current = { slotId: leaf.id, at: Date.now() }
                    onOpenSearch()
                  }}
                >
                  <Icon name="search" />
                  <span>搜索直播间</span>
                </button>
              )}
              {secondarySplit?.available && !workspace.secondaryInSplit && (
                <button
                  type="button"
                  className="btn-quiet small"
                  onClick={() => handleToggleSecondaryInSplit(true, leaf.id)}
                >
                  <Icon name="layout" />
                  <span>放入同步副画面</span>
                </button>
              )}
            </div>
          </section>
        )
      })}

      {/* 4. Extra stream windows — ONE stable parent container across wall, floating, swap, and focus */}
      <div className={wallSplitActive ? 'xs-wall-windows' : 'extra-streams'}>
        {sessions.map((view, index) => {
          const stacked = order.indexOf(view.id)
          const slotId = wallSplitActive ? slotIdForExtra(workspace, view.id) : null
          const focused = Boolean(slotId && focusedSlotId === slotId)
          const hiddenByFocus = Boolean(wallSplitActive && focusedSlotId !== null && focusedSlotId !== slotId)
          const wallRect = wallSplitActive && slotId && geometry
            ? (focused ? fullStageRect : geometry.rects[slotId] ?? null)
            : null
          return (
            <StreamWindow
              key={view.id}
              view={view}
              placement={floating ? {
                rect: clampRect(layout[view.id] ?? defaultRect(index, bounds, safeInsets), bounds, safeInsets),
                bounds,
                insets: safeInsets,
                z: stacked < 0 ? 1 : stacked + 2,
              } : null}
              wallSlot={wallRect && slotId ? {
                slotId,
                rect: wallRect,
                style: slotPositionStyle(wallRect, measured, focused ? 8 : hiddenByFocus ? 0 : 2),
                focused,
                hiddenByFocus,
                dragSource: Boolean(swapDrag?.moved && swapDrag.sourceSlotId === slotId),
                dragTarget: Boolean(swapDrag?.moved && swapDrag.targetSlotId === slotId),
                canSplit: canSplitMore,
                onBeginSwapDrag: beginSwapDrag,
                onToggleFocus: handleToggleFocus,
                onSplit: handleSplitSlot,
              } : null}
              selected={selected === view.id}
              pip={pip}
              registry={registry}
              getBufferRetentionSeconds={getBufferRetentionSeconds}
              onSelect={select}
              onRect={commitRect}
              onView={applyView}
              onClosed={removeLocal}
              onPip={setPip}
            />
          )
        })}
      </div>

      {/* 5. Internal single-axis dividers & 2-axis corner intersections */}
      {wallSplitActive && geometry && !focusedSlotId && (
        <>
          {geometry.dividers.map((divider) => {
            const branchNode = findBranch(workspace.tree, divider.branchId)
            const weightPct = branchNode ? Math.round((branchNode.weights[divider.index] ?? 0.5) * 100) : 50
            const orientation = divider.axis === 'horizontal' ? 'vertical' : 'horizontal'
            return (
              <div
                key={divider.key}
                className="xs-divider"
                role="separator"
                aria-label="分屏分隔线"
                aria-orientation={orientation}
                aria-valuemin={10}
                aria-valuemax={90}
                aria-valuenow={weightPct}
                tabIndex={0}
                title="拖动调整比例 · 双击重置默认比例"
                style={slotPositionStyle(divider.rect, measured, 5)}
                onPointerDown={beginDividerPointer(divider)}
                onPointerMove={moveDividerPointer}
                onPointerUp={endDividerPointer}
                onPointerCancel={endDividerPointer}
                onLostPointerCapture={endDividerPointer}
                onDoubleClick={() => commitWorkspace(resetWorkspaceDivider(workspace, divider.branchId, divider.index))}
                onKeyDown={(event) => {
                  const [back, forward] = divider.axis === 'horizontal'
                    ? ['ArrowLeft', 'ArrowRight']
                    : ['ArrowUp', 'ArrowDown']
                  if (event.key === back || event.key === forward) {
                    event.preventDefault()
                    const step = Math.max(12, Math.round((divider.axis === 'horizontal' ? effectiveBounds.w : effectiveBounds.h) * 0.02))
                    const delta = event.key === back ? -step : step
                    commitWorkspace(resizeWorkspaceDivider(workspace, workspace.tree, divider.branchId, divider.index, delta, effectiveBounds, gap))
                  } else if (event.key === 'Enter' || event.key === '0') {
                    event.preventDefault()
                    commitWorkspace(resetWorkspaceDivider(workspace, divider.branchId, divider.index))
                  }
                }}
              />
            )
          })}
          {geometry.intersections.map((hit) => (
            <div
              key={hit.key}
              className="xs-intersection"
              role="presentation"
              title="拖动交叉点同时调整横向与纵向比例"
              style={measured
                ? { left: hit.x - 7, top: hit.y - 7, width: 14, height: 14, zIndex: 6 }
                : {
                    left: `calc(${(hit.x / FALLBACK_MEASURE_BOUNDS.w) * 100}% - 7px)`,
                    top: `calc(${(hit.y / FALLBACK_MEASURE_BOUNDS.h) * 100}% - 7px)`,
                    width: 14,
                    height: 14,
                    zIndex: 6,
                  }}
              onPointerDown={beginIntersectionPointer(hit)}
              onPointerMove={moveIntersectionPointer}
              onPointerUp={endDividerPointer}
              onPointerCancel={endDividerPointer}
              onLostPointerCapture={endDividerPointer}
            />
          ))}
        </>
      )}

      {/* 6. Swap drag visual pill */}
      {swapDrag?.moved && (
        <div
          className="xs-swap-ghost"
          style={{ left: swapDrag.x + 14, top: swapDrag.y + 14 }}
          aria-hidden="true"
        >
          <Icon name="swap" />
          <span>{swapDrag.label}</span>
        </div>
      )}

      {/* 7. 同屏观看 popover: quick add form + split layout presets & watch-scene combos */}
      <Popover
        id={ADD_STREAM_POPOVER}
        mode="manual"
        anchorRef={addTriggerRef}
        open={adding}
        onOpen={() => onAddingChange(true)}
        onClose={() => {
          if (!pendingImportRef.current) setSavedDraft(null)
          setTargetSlotForAdd(null)
          setPendingOverflow(null)
          onAddingChange(false)
        }}
        className="xs-add"
        label="同屏观看"
      >
        <AddStreamForm
          full={full}
          targetSlotHint={Boolean(targetSlotForAdd)}
          primaryFallback={primaryFallback}
          onClearTargetSlot={() => setTargetSlotForAdd(null)}
          initialDraft={savedDraft}
          resetSeq={formResetSeq}
          submitLockRef={submitLockRef}
          hasPendingImport={() => Boolean(pendingImportRef.current && !pendingImportRef.current.dialogClosed)}
          onPrepareYoutubeImport={prepareYoutubeImport}
          onOpenSearch={onOpenSearch ? () => {
            if (targetSlotForAdd) {
              pendingSearchSlot.current = { slotId: targetSlotForAdd, at: Date.now() }
            }
            setTargetSlotForAdd(null)
            onOpenSearch()
          } : undefined}
          onOpenedPrimary={(clearForm) => {
            if (clearForm) setSavedDraft(null)
          }}
          onOpened={(view, clearForm, text, roomPlatform, direct) => {
            recordOpenedStream(view, text, roomPlatform, direct)
            if (clearForm) {
              setSavedDraft(null)
            }
          }}
        />
        <SplitLayoutPanel
          workspace={workspace}
          secondaryAvailable={secondaryAvailable}
          pendingOverflow={pendingOverflow}
          combos={combos}
          restoringComboId={restoringComboId}
          comboNotice={comboNotice}
          onViewModeChange={handleViewModeChange}
          onSelectPreset={handleSelectPreset}
          onConfirmOverflow={() => {
            if (pendingOverflow) executePresetApply(pendingOverflow.presetId, true)
          }}
          onCancelOverflow={() => setPendingOverflow(null)}
          onToggleBorderless={handleToggleBorderless}
          onToggleSecondaryInSplit={(enabled) => handleToggleSecondaryInSplit(enabled)}
          onSaveCombo={handleSaveCombo}
          onApplyCombo={handleApplyCombo}
          onOverwriteCombo={handleOverwriteCombo}
          onRenameCombo={handleRenameCombo}
          onDeleteCombo={handleDeleteCombo}
        />
      </Popover>
    </div>
  )
}

/** What to send for what was typed: a bare room needs its platform, a link speaks for itself. */
export function openInputFor(
  text: string,
  roomPlatform: RoomPlatform,
  direct?: DirectStreamOptions,
  qualitySettings?: Partial<Pick<AppSettings, 'autoHighestQuality' | 'youtubeDefaultQuality' | 'preferAdaptive' | 'performanceMode' | 'bufferRetentionSeconds'>>,
): OpenStreamInput {
  const perfCapped = qualitySettings?.performanceMode === true
  const configuredRetain = qualitySettings?.bufferRetentionSeconds !== undefined
    ? normalizeBufferRetentionSeconds(qualitySettings.bufferRetentionSeconds)
    : undefined
  const retainSeconds = configuredRetain !== undefined && configuredRetain !== DEFAULT_BUFFER_RETENTION_SECONDS
    ? configuredRetain
    : undefined
  const preferHighestQuality = perfCapped
    ? false
    : (typeof qualitySettings?.autoHighestQuality === 'boolean' ? qualitySettings.autoHighestQuality : undefined)
  const typed = parseRoomInput(text)
  if (typed) {
    return {
      input: typed.room,
      platform: typed.platform ?? roomPlatform,
      ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
      ...(perfCapped ? { compactStream: true } : {}),
      ...(retainSeconds !== undefined ? { retainSeconds } : {}),
    }
  }
  const trimmed = text.trim()
  const isRtmp = isRtmpScheme(trimmed)
  const effectiveDirect = isRtmp
    ? (direct?.label ? { label: direct.label } : undefined)
    : direct
  const resolvedInput = resolveUiSourceInput(isRtmp ? text : trimmed, undefined, effectiveDirect, pluginHost.getSnapshot())
  if (resolvedInput.ok && resolvedInput.parsed.platform === 'direct') {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : resolvedInput.parsed.url
    const forceDirect = (normalized !== trimmed && isExplicitDirectMediaInput(trimmed)) || hasDirectOptions(effectiveDirect)
    return {
      input: normalized,
      ...(forceDirect ? { platform: 'direct' as const } : {}),
      ...(hasDirectOptions(effectiveDirect) ? { direct: effectiveDirect } : {}),
      ...(perfCapped ? { compactStream: true } : {}),
      ...(retainSeconds !== undefined ? { retainSeconds } : {}),
    }
  }
  const normalizedUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : (normalizeHttpLikeUrl(trimmed) ?? trimmed)
  if (resolvedInput.ok && resolvedInput.parsed.platform === 'youtube') {
    const excludeVideoCodecs = detectUnsupportedYoutubeCodecs()
    const resolved = perfCapped
      ? { quality: '720p', preferAdaptive: false }
      : (qualitySettings ? youtubeResolveQuality(qualitySettings) : null)
    return {
      input: normalizedUrl,
      ...(resolved?.quality ? { quality: resolved.quality } : {}),
      ...(resolved?.preferAdaptive ? { preferAdaptive: true } : {}),
      ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
      ...(perfCapped ? { compactStream: true } : {}),
      ...(retainSeconds !== undefined ? { retainSeconds } : {}),
      ...(excludeVideoCodecs.length > 0 ? { excludeVideoCodecs } : {}),
    }
  }
  return {
    input: normalizedUrl,
    ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
    ...(perfCapped ? { compactStream: true } : {}),
    ...(retainSeconds !== undefined ? { retainSeconds } : {}),
  }
}

function AddStreamForm({
  full,
  targetSlotHint,
  primaryFallback,
  onClearTargetSlot,
  initialDraft,
  resetSeq,
  submitLockRef,
  hasPendingImport,
  onPrepareYoutubeImport,
  onOpenSearch,
  onOpenedPrimary,
  onOpened,
}: {
  full: boolean
  targetSlotHint: boolean
  primaryFallback?: PrimaryStreamFallback
  onClearTargetSlot: () => void
  initialDraft: AddStreamDraft | null
  resetSeq: number
  submitLockRef: React.MutableRefObject<boolean>
  hasPendingImport?: () => boolean
  onPrepareYoutubeImport: (draft: AddStreamDraft) => BrowserImportOpenOptions
  onOpenSearch?: () => void
  onOpenedPrimary?: (clearForm: boolean) => void
  onOpened: (
    view: StreamSessionView,
    clearForm: boolean,
    text: string,
    roomPlatform: RoomPlatform,
    direct?: DirectStreamOptions,
  ) => void
}): React.ReactNode {
  const session = useOptionalSession()
  const [text, setText] = useState(() => initialDraft?.text ?? '')
  const [roomPlatform, setRoomPlatform] = useState<RoomPlatform>(() => initialDraft?.roomPlatform ?? 'douyu')
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>(() => initialDraft?.directDraft ?? { ...EMPTY_DIRECT_DRAFT })
  const [directOpen, setDirectOpen] = useState(() => initialDraft?.directOpen ?? false)
  const [busy, setBusy] = useState(false)
  const [youtubeLoginNeeded, setYoutubeLoginNeeded] = useState(() => initialDraft?.youtubeLoginNeeded ?? false)
  const [loggingInYoutube, setLoggingInYoutube] = useState(false)
  const [problem, setProblem, problemDetail] = useErrorState()
  const inputVersionRef = useRef(0)
  const loginCheckSeqRef = useRef(0)
  const hasPendingImportRef = useRef(hasPendingImport)
  hasPendingImportRef.current = hasPendingImport
  const lastResetSeqRef = useRef(resetSeq)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    if (initialDraft?.problem) setProblem(initialDraft.problem)
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    if (resetSeq === lastResetSeqRef.current) return
    lastResetSeqRef.current = resetSeq
    inputVersionRef.current++
    loginCheckSeqRef.current++
    setText('')
    setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
    setDirectOpen(false)
    setYoutubeLoginNeeded(false)
    setProblem(null)
  }, [resetSeq])
  useEffect(() => {
    if (!initialDraft) return
    setYoutubeLoginNeeded(initialDraft.youtubeLoginNeeded)
    if (initialDraft.directOpen) setDirectOpen(true)
    if (initialDraft.problem) setProblem(initialDraft.problem)
  }, [initialDraft])
  const bareRoom = parseRoomInput(text)?.platform === null
  const directConfigured = isRtmpScheme(text) ? Boolean(directDraft.label.trim()) : hasDirectDraft(directDraft)
  const directVisible = !bareRoom && (text.trim() === '' || isDirectStreamInput(text) || directOpen || directConfigured)
  const subrowMode: 'platform' | 'direct' | 'none' = bareRoom ? 'platform' : (directVisible ? 'direct' : 'none')
  const [subrowExit, setSubrowExit] = useState<{ prevMode: 'platform' | 'direct' | 'none'; leaving: 'direct' | 'platform' | null; platform: RoomPlatform; handoff: boolean }>({
    prevMode: subrowMode,
    leaving: null,
    platform: roomPlatform,
    handoff: false,
  })
  if (subrowMode !== subrowExit.prevMode) {
    const leaving = prefersReducedMotion() || subrowExit.prevMode === 'none' ? null : subrowExit.prevMode
    setSubrowExit({
      prevMode: subrowMode,
      leaving,
      platform: roomPlatform,
      handoff: leaving !== null && subrowMode !== 'none',
    })
  }
  useEffect(() => {
    if (!subrowExit.leaving) return
    const timer = window.setTimeout(() => {
      setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))
    }, 130)
    return () => window.clearTimeout(timer)
  }, [subrowExit.leaving])
  useEffect(() => {
    if (!subrowExit.handoff) return
    const timer = window.setTimeout(() => {
      setSubrowExit(current => (current.handoff ? { ...current, handoff: false } : current))
    }, 270)
    return () => window.clearTimeout(timer)
  }, [subrowExit.handoff])
  const hasSubrow = subrowMode !== 'none' || subrowExit.leaving !== null

  const submitStreamLocked = async (skipYoutubeLoginCheck = false): Promise<void> => {
    const submittedText = text
    const submittedPlatform = roomPlatform
    const submittedDirect = directDraft
    const submittedVersion = inputVersionRef.current
    if (full || !submittedText.trim()) return
    if (isRtmpScheme(submittedText) && /[\x00-\x1f\x7f]/.test(submittedText)) {
      setYoutubeLoginNeeded(false)
      setProblem('RTMP 直播流地址格式无效，请检查是否包含非法控制字符')
      return
    }
    const parsedDirect = parseDirectDraft(submittedDirect, submittedText)
    if (!parsedDirect.ok) {
      setYoutubeLoginNeeded(false)
      setProblem(parsedDirect.message)
      setDirectOpen(true)
      return
    }
    setBusy(true)
    setYoutubeLoginNeeded(false)
    setProblem(null)
    try {
      if (!skipYoutubeLoginCheck && !parseRoomInput(submittedText)) {
        const trimmed = submittedText.trim()
        const inputForCheck = isRtmpScheme(trimmed) ? submittedText : trimmed
        const isExplicitDirect = isExplicitDirectMediaInput(trimmed)
        let pluginSnapshot = pluginHost.getSnapshot()
        let resolved = resolveUiSourceInput(inputForCheck, undefined, parsedDirect.options, pluginSnapshot)
        const shouldAwaitCatalog = !isExplicitDirect
          && pluginHost.hasPendingInit()
          && (resolved.ok ? resolved.parsed.platform === 'youtube' : resolved.reason === 'unsupported-page')
        if (shouldAwaitCatalog) {
          pluginSnapshot = await pluginHost.whenReady()
          if (!mountedRef.current || inputVersionRef.current !== submittedVersion) return
          resolved = resolveUiSourceInput(inputForCheck, undefined, parsedDirect.options, pluginSnapshot)
        }
        const youtubeEntry = pluginSnapshot.platforms.find(item => item.id === 'youtube')
        if (resolved.ok && !resolved.missingPlugin && youtubeEntry?.state !== 'failed' && resolved.parsed.platform === 'youtube') {
          const status = await apiClient.loginStatus().catch(() => null)
          if (!mountedRef.current || inputVersionRef.current !== submittedVersion) return
          if (status?.ok && status.value?.youtube && !status.value.youtube.loggedIn) {
            setYoutubeLoginNeeded(true)
            setProblem('观看 YouTube 直播需要先登录 YouTube 账号，登录后将自动重新载入')
            return
          }
        }
      }
      if (!targetSlotHint && primaryFallback?.isMainEmpty()) {
        const loaded = await primaryFallback.loadIntoMain(submittedText, submittedPlatform, parsedDirect.options)
        if (!mountedRef.current) return
        if (loaded.ok) {
          const unchanged = inputVersionRef.current === submittedVersion
          onOpenedPrimary?.(unchanged)
          if (unchanged) {
            inputVersionRef.current++
            setText('')
            setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
            setDirectOpen(false)
            setYoutubeLoginNeeded(false)
            setProblem(null)
          }
        } else if (inputVersionRef.current === submittedVersion) {
          setProblem(loaded)
        }
        return
      }
      const result = await apiClient.feature('openStreamSession', openInputFor(submittedText, submittedPlatform, parsedDirect.options, session?.settings ?? loadSettings()))
      if (!mountedRef.current) return
      if (result.ok) {
        const unchanged = inputVersionRef.current === submittedVersion
        onOpened(result.value, unchanged, submittedText, submittedPlatform, parsedDirect.options)
        if (unchanged) {
          inputVersionRef.current++
          setText('')
          setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
          setDirectOpen(false)
          setYoutubeLoginNeeded(false)
          setProblem(null)
        }
      }
      else if (inputVersionRef.current === submittedVersion) setProblem(result)
    } catch (caught) {
      if (mountedRef.current && inputVersionRef.current === submittedVersion) setProblem(displayError(caught, '同屏直播间打开失败'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const submitStream = async (skipYoutubeLoginCheck = false): Promise<void> => {
    if (submitLockRef.current || busy || loggingInYoutube || full || !text.trim()) return
    loginCheckSeqRef.current++
    submitLockRef.current = true
    try {
      await submitStreamLocked(skipYoutubeLoginCheck)
    } finally {
      submitLockRef.current = false
    }
  }

  const submitStreamRef = useRef(submitStream)
  submitStreamRef.current = submitStream
  useEffect(() => {
    if (!youtubeLoginNeeded) return
    const version = inputVersionRef.current
    const release = subscribeLoginStateChanged(({ platforms, action }) => {
      if (platforms && !platforms.includes('youtube')) return
      const seq = ++loginCheckSeqRef.current
      if (action === 'logout') return
      if (!mountedRef.current || inputVersionRef.current !== version) return
      if (submitLockRef.current || busy || loggingInYoutube || hasPendingImportRef.current?.()) return
      void apiClient.loginStatus().then((status) => {
        if (!mountedRef.current || inputVersionRef.current !== version || loginCheckSeqRef.current !== seq) return
        if (!status?.ok || !status.value?.youtube?.loggedIn) return
        if (submitLockRef.current || hasPendingImportRef.current?.()) return
        setYoutubeLoginNeeded(false)
        setProblem(null)
        void submitStreamRef.current(true)
      }).catch(() => {})
    })
    return () => {
      loginCheckSeqRef.current++
      release()
    }
  }, [youtubeLoginNeeded, busy, loggingInYoutube, submitLockRef])

  const loginYoutubeAndRetry = async (): Promise<void> => {
    if (submitLockRef.current || busy || loggingInYoutube) return
    loginCheckSeqRef.current++
    submitLockRef.current = true
    setLoggingInYoutube(true)
    setProblem(null)
    let signedInNow = false
    try {
      const result = await apiClient.login('youtube')
      if (!mountedRef.current) return
      if (!result.ok) {
        if (result.code !== 'login-cancelled') setProblem(result)
        return
      }
      signedInNow = true
      setYoutubeLoginNeeded(false)
      void refreshLoginStatus()
      if (mountedRef.current) {
        setLoggingInYoutube(false)
        await submitStreamLocked(true)
      }
    } catch (caught) {
      if (mountedRef.current && !signedInNow) setProblem(displayError(caught, '登录暂时失败，请重试'))
    } finally {
      if (mountedRef.current) setLoggingInYoutube(false)
      submitLockRef.current = false
    }
  }

  return (
    <form className="xs-add-form" onSubmit={(event) => {
      event.preventDefault()
      if (!loggingInYoutube) void submitStream()
    }}>
      <div className="xs-add-head">
        <p className="xs-add-title">同屏观看</p>
        {targetSlotHint && (
          <span className="xs-target-badge">
            填入已选空位
            <button type="button" className="link-btn" onClick={onClearTargetSlot}>取消</button>
          </span>
        )}
        {onOpenSearch && (
          <button
            type="button"
            className="btn-quiet small"
            disabled={full}
            onClick={onOpenSearch}
          >
            <Icon name="search" />
            <span>搜索直播间</span>
          </button>
        )}
      </div>
      <div className="link-row">
        <input value={text} autoFocus spellCheck={false} onChange={(event) => {
          const next = event.target.value
          inputVersionRef.current++
          loginCheckSeqRef.current++
          setText(next)
          if (parseRoomInput(next)?.platform === null && directOpen) setDirectOpen(false)
          setYoutubeLoginNeeded(false)
          setProblem(null)
        }}
          aria-label="直播间房间号或链接" placeholder="直播间链接、房间号或 HTTP / RTMP 直链" />
        <button type="submit" className="btn-solid" disabled={busy || loggingInYoutube || full || text.trim() === ''}>
          {busy ? '打开中' : '打开'}
        </button>
      </div>
      {hasSubrow && (
        <div className="source-subrow" data-handoff={subrowExit.handoff || undefined}>
          {!bareRoom && (
            <DirectStreamFields
              input={text}
              draft={directDraft}
              open={directOpen}
              disabled={busy || loggingInYoutube || full}
              onToggle={() => setDirectOpen(open => !open)}
              onChange={next => { inputVersionRef.current++; setDirectDraft(next); setYoutubeLoginNeeded(false); setProblem(null) }}
            />
          )}
          {bareRoom && (
            <div className="source-subrow-enter">
              <Segmented label="房间号所属平台" value={roomPlatform} onChange={next => { inputVersionRef.current++; setRoomPlatform(next) }}
                options={[{ value: 'douyu', label: PLATFORM_LABEL.douyu }, { value: 'bilibili', label: PLATFORM_LABEL.bilibili }, { value: 'huya', label: PLATFORM_LABEL.huya }, { value: 'douyin', label: PLATFORM_LABEL.douyin }]} />
            </div>
          )}
          {subrowExit.leaving === 'platform' && !bareRoom && (
            <div
              className="source-subrow-leaving"
              aria-hidden="true"
              inert
              onAnimationEnd={() => setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))}
            >
              <div className="seg">
                {(['douyu', 'bilibili', 'huya', 'douyin'] as const).map(platform => (
                  <span key={platform} className={`source-seg-ghost${subrowExit.platform === platform ? ' is-on' : ''}`}>
                    {PLATFORM_LABEL[platform]}
                  </span>
                ))}
              </div>
            </div>
          )}
          {subrowExit.leaving === 'direct' && bareRoom && (
            <div
              className="source-subrow-leaving is-end"
              aria-hidden="true"
              inert
              onAnimationEnd={() => setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))}
            >
              <span className="btn-quiet small direct-toggle">
                <Icon name="tune" />
                <span>纯流选项</span>
              </span>
            </div>
          )}
        </div>
      )}
      {full && <p className="muted">同屏已满，关闭一路后可继续添加</p>}
      {loggingInYoutube && (
        <p className="muted" role="status">请在弹出的浏览器窗口中登录 YouTube，登录完成后将自动关闭窗口并继续载入（如未自动关闭请手动关闭；独立窗口不加载浏览器代理插件，如页面无内容请确认系统代理或 YouTube 专用代理已开启）</p>
      )}
      {problem && (
        <div className="form-error" role="alert">
          <p><ErrorText error={problemDetail ?? problem} message={problem} /></p>
          {youtubeLoginNeeded && (
            <div className="error-action-row">
              <button type="button" className="btn-solid small" disabled={busy || loggingInYoutube} onClick={() => void loginYoutubeAndRetry()}>
                {loggingInYoutube ? '等待登录…' : '登录 YouTube 并重试'}
              </button>
              <BrowserImportButton
                platform="youtube"
                disabled={busy || loggingInYoutube}
                prepareImport={() => onPrepareYoutubeImport({
                  text,
                  roomPlatform,
                  directDraft,
                  directOpen,
                  youtubeLoginNeeded: true,
                  problem: problemDetail ?? problem,
                })}
                hideWhenUnavailable
              />
            </div>
          )}
        </div>
      )}
    </form>
  )
}
