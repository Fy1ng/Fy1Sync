/**
 * The player: one picture, edge to edge, with everything else out of the way until the
 * pointer moves.
 *
 * Like the page it replaces, it never renders a `<video>`: both elements belong to
 * `MediaEngine`, and the mounts below are containers it moves them into, so swapping the
 * big picture and the small one relocates live elements instead of remounting them.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useChromeInsets, useDockFold, useFullscreen, useOverlayVisibility, usePublishedHeight } from '../app/hooks'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { SEEK_SHORTCUT_STEPS, shortcutActionFor, shortcutTitle, type ShortcutAction } from '../app/shortcuts'
import { useCamera } from '../app/useCamera'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import { errorDetails, errorMessage } from '../core/errorDetails'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import type { WindowMode, WorkspacePlayerCommand, WorkspacePlayerReport, WorkspaceSlotSnapshot } from '../../electron/workspaceContracts'
import { CameraOverlay } from '../ui/CameraOverlay'
import type { StageInsets } from '../ui/floatingWindow'
import { INITIAL_UPSCALE_STATE } from '../ui/useCameraUpscale'
import { CameraButton } from './CameraButton'
import { CameraFraming } from './CameraFraming'
import { CaptureControls } from './capture/Capture'
import { ChatDrawer } from './ChatDrawer'
import { ComposerProvider } from './composer'
import { PlatformComposerProvider } from './platformComposerContext'
import { DanmakuActionsProvider } from './danmakuActions'
import { DanmakuPanel } from './DanmakuPanel'
import { DanmakuStage } from './DanmakuStage'
import { usePlaybackHeartbeat } from './insights/RoomInsights'
import { Intake } from './Intake'
import { Icon, popoverTrigger } from './kit'
import { PipButton } from './PipButton'
import { CastButton } from './CastButton'
import { clearPreviewWindow, loadPreviewWindow, PreviewPip } from './PreviewPip'
import { useSecondaryPopout } from './SecondaryPopout'
import type { RecordsTab } from './records/DanmakuRecords'
import { ScheduleSheet } from './schedule/ScheduleSheet'
import { prefetchSchedule } from './schedule/store'
import { ErrorText } from '../ui/ErrorDetails'
import { setNoticeSink, syncLiveNotices } from './douyu/followingNotices'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import { SourceChip } from './SourceChip'
import { ROLE_LABEL, SourceLoaderProvider, sourceTitle, useSourceLoader } from './sources'
import {
  classifyOfficialHealth,
  enterQuickSwitch,
  INITIAL_QUICK_SWITCH_STATE,
  isOfficialReadyForRecovery,
  mapManualInterventionReason,
  nextQuickSwitchTickMs,
  quickSwitchPipBadge,
  quickSwitchPromptModel,
  reconcileQuickSwitch,
  shouldAutoReturnNow,
  surrenderQuickSwitch,
  type QuickSwitchState,
  type ReconcileQuickSwitchInput,
} from './cameraQuickSwitch'
import { ADD_STREAM_POPOVER, ExtraStreams } from './streams/ExtraStreams'
import { AutoAlign, HuyaFallbackPrompt, nudgeStepFor, PlaybackRecoveryPrompt, startAutoAlign, SyncCapsule, useNudge } from './sync'
import { PeerSyncControl } from './peerSync'
import { useComposer } from './composer'
import { Toasts } from './Toasts'
import { QualityMenu } from './QualityMenu'
import { PlaybackStatsHud, PlaybackStatsToggle } from './PlaybackStatsHud'
import { DanmakuSwitch, PlayButton, Timeline, Volumes } from './transport'
import './studio.css'
import { remember, remembered } from '../app/remembered'
import { EmbeddedLoginOverlay, useEmbeddedLoginState } from './login/EmbeddedLogin'
import { Favorites } from './favorites/Favorites'
import { LiveNotices } from './favorites/LiveNotices'
import { StartupUpdatePrompt } from './about/AppUpdate'
import { displayMediaInput } from '../core/mediaInput'
import { isRtmpScheme } from '../core/rtmpUrl'
import { useDouyuLottery } from './douyu/douyuLottery'
import { usePlatformRoomActivities } from './PlatformRoomActivities'

const ZERO_INSETS: StageInsets = { top: 0, bottom: 0 }

const SHIFT_MODIFIER_ACTIONS: ReadonlySet<ShortcutAction> = new Set([
  'seekBack',
  'seekForward',
  'nudgeBack',
  'nudgeForward',
])

const INTERACTIVE_CONTROL_SELECTOR = 'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"]'

function hasOpenOverlay(): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"], [data-popover-open="true"]')) {
    return true
  }
  try {
    return document.querySelector('[role="dialog"]:popover-open') !== null
  } catch {
    return false
  }
}

function isInteractiveControlActivation(event: Pick<KeyboardEvent, 'code' | 'key' | 'target'>): boolean {
  if (event.code !== 'Space' && event.key !== ' ' && event.code !== 'Enter' && event.key !== 'Enter') return false
  const target = event.target
  return target instanceof Element && target.closest(INTERACTIVE_CONTROL_SELECTOR) !== null
}

export function Studio({ windowMode = 'single' }: { windowMode?: WindowMode } = {}): React.ReactNode {
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  const splitWindow = windowMode === 'split'
  const handleSourceAttaching = useCallback(() => {
    if (splitWindow) void apiClient.feature('presentPlayerWindow', undefined)
  }, [splitWindow])
  return (
    <SourceLoaderProvider onOpenSettings={setSettingsAt} onSourceAttaching={splitWindow ? handleSourceAttaching : undefined}>
      <ComposerProvider>
        <PlatformComposerProvider>
          <StudioView settingsAt={settingsAt} setSettingsAt={setSettingsAt} windowMode={windowMode} />
        </PlatformComposerProvider>
      </ComposerProvider>
    </SourceLoaderProvider>
  )
}

function StudioView({ settingsAt, setSettingsAt, windowMode }: {
  settingsAt: SettingsTarget | null
  setSettingsAt: React.Dispatch<React.SetStateAction<SettingsTarget | null>>
  windowMode: WindowMode
}): React.ReactNode {
  const splitWindow = windowMode === 'split'
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const platformRooms = usePlatformRoomActivities()
  const restrictedChatSources = SOURCE_ROLES.filter(role => {
    const source = snapshot.media[role]
    return source.status === 'ready' && (source.descriptor?.platform === 'youtube' || source.descriptor?.platform === 'twitch')
  })
  const chatRoom = snapshot.danmaku.room
  const douyuRoom = chatRoom && /^[1-9][0-9]{0,11}$/.test(chatRoom) ? chatRoom : null
  const lottery = useDouyuLottery(douyuRoom, snapshot.danmaku.connected, {
    read: room => apiClient.feature('getDouyuLottery', { room }),
    openOfficialRoom: (room, activityId) => apiClient.feature('openDouyuLotteryRoom', { room, activityId }),
    notify: text => {
      const id = session.notice('info', text)
      return () => session.dismissNotice(id)
    },
  })
  useLayoutEffect(() => {
    session.setDouyuLotteryCommandMatcher(lottery.matchCommand)
    return () => session.setDouyuLotteryCommandMatcher(null)
  }, [session, lottery.matchCommand])
  const embeddedLogin = useEmbeddedLoginState()
  const root = useRef<HTMLDivElement | null>(null)
  const fullscreen = useFullscreen(root)
  const camera = useCamera()
  const [cameraUpscale, setCameraUpscale] = useState(INITIAL_UPSCALE_STATE)
  const nudge = useNudge()
  const [intake, setIntake] = useState(false)
  const [favorites, setFavorites] = useState(false)
  // The gear reopens 设置 where it was left; links that name a section go there.
  const openSettings = useCallback((section?: SettingsSection, account?: SettingsTarget['account']) =>
    setSettingsAt({ section: section ?? remembered<SettingsSection>('settings:section') ?? 'general', ...(account ? { account } : {}) }), [])
  const [tuning, setTuning] = useState(false)
  const [framing, setFraming] = useState(false)
  const [previewHidden, setPreviewHidden] = useState(false)
  const [previewPlaced, setPreviewPlaced] = useState(() => loadPreviewWindow() !== null)
  const [previewResetToken, setPreviewResetToken] = useState(0)
  const [quickSwitch, setQuickSwitch] = useState<QuickSwitchState>(INITIAL_QUICK_SWITCH_STATE)
  const quickSwitchRef = useRef<QuickSwitchState>(quickSwitch)
  const updateQuickSwitchSync = useCallback((updater: QuickSwitchState | ((current: QuickSwitchState) => QuickSwitchState)) => {
    const next = typeof updater === 'function' ? updater(quickSwitchRef.current) : updater
    if (next === quickSwitchRef.current) return
    quickSwitchRef.current = next
    setQuickSwitch(next)
  }, [])
  const [addingStream, setAddingStream] = useState(false)
  const [statsHudOpen, setStatsHudOpen] = useState(false)
  // 赛程 opens over 添加直播间 or the player and closes back to whichever is behind it.
  const [scheduleFrom, setScheduleFrom] = useState<'intake' | 'source' | null>(null)
  const scheduleOpen = scheduleFrom !== null
  const openRecords = useCallback((tab: RecordsTab, uid?: string) => setSettingsAt({ section: 'records', records: { tab, uid } }), [])
  const loader = useSourceLoader()
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const composer = useComposer()
  usePlaybackHeartbeat()
  const theater = useRef<HTMLDivElement | null>(null)
  const topbar = useRef<HTMLElement | null>(null)
  const primary = useRef<HTMLDivElement | null>(null)
  const dock = useRef<HTMLElement | null>(null)
  // The picture-in-picture, the danmaku panel and the local gift effects all keep clear of
  // the dock, whose height changes as it folds into two rows on a narrow window.
  usePublishedHeight(dock, theater, '--bar-clearance')
  const chromeInsets = useChromeInsets(topbar, dock)
  const dockRow = useRef<HTMLDivElement | null>(null)
  const dockFold = useDockFold(dockRow)
  // The bars stay while the pointer rests on them, still or not.
  const [onChrome, setOnChrome] = useState(false)
  const chromeHover = { onPointerEnter: () => setOnChrome(true), onPointerLeave: () => setOnChrome(false) }
  useEffect(() => {
    const node = theater.current
    if (!node) return
    // Closing a top-layer popover under the pointer hides the child without firing pointerleave on its bar.
    const syncHover = (event: Event): void => {
      if ((event as ToggleEvent).newState === 'closed' && !topbar.current?.matches(':hover') && !dock.current?.matches(':hover')) {
        setOnChrome(false)
      }
    }
    node.addEventListener('toggle', syncHover, true)
    return () => node.removeEventListener('toggle', syncHover, true)
  }, [])

  const switchingQuality = snapshot.qualityBusy.official || snapshot.qualityBusy.commentary
  const overlayOpen = embeddedLogin !== null || intake || favorites || scheduleOpen || settingsAt !== null || framing || tuning || addingStream
  const busyChrome = favorites || intake || tuning || settingsAt !== null || addingStream || scheduleOpen || onChrome || switchingQuality || embeddedLogin !== null
  const chrome = useOverlayVisibility(3200, !snapshot.playing || busyChrome)
  const isSilentAlignKey = (event: React.KeyboardEvent<HTMLElement>): boolean => {
    if (!snapshot.settings.shortcutsEnabled || overlayOpen || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false
    if (event.nativeEvent.isComposing || event.keyCode === 229 || hasOpenOverlay() || isInteractiveControlActivation(event.nativeEvent)) return false
    const target = event.target
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"]')) return false
    return shortcutActionFor(snapshot.settings.shortcuts, event.code) === 'autoAlign'
  }
  // The drawer is the room's chat; with no room there is nothing to hold it open for.
  const hasRoom = snapshot.danmaku.connected || snapshot.danmaku.room !== null || platformRooms.hasBilibili || restrictedChatSources.length > 0
  const hasSidebar = hasRoom
  const chatOpen = snapshot.settings.sidebarVisible && hasSidebar
  const setChat = useCallback((open: boolean) => session.updateSettings({ sidebarVisible: open }), [session])

  const mainRole = snapshot.mainRole
  const otherRole: SourceRole = mainRole === 'official' ? 'commentary' : 'official'
  const mainMedia = snapshot.media[mainRole]
  const otherMedia = snapshot.media[otherRole]
  const officialMedia = snapshot.media.official
  const officialLoad = loader.state.official
  const officialBuffer = snapshot.buffers.official
  const officialCurrentBuffer = officialBuffer && (!officialLoad.busy || officialBuffer !== officialLoad.staleBuffer)
    ? officialBuffer
    : null
  const officialHealth = classifyOfficialHealth({
    status: officialMedia.status,
    buffering: officialMedia.buffering,
    paused: officialMedia.paused,
    seeking: officialMedia.seeking,
    hasError: officialMedia.error !== null,
    bufferState: officialCurrentBuffer?.state ?? null,
    stallOngoing: snapshot.playbackDiagnostics.official?.ongoing === true,
    loadingBusy: officialLoad.busy,
    hasLoadProblem: officialLoad.problem !== null,
  })
  const [quickSwitchTick, setQuickSwitchTick] = useState(0)
  const suppressedRepeatCodesRef = useRef<Set<string>>(new Set())
  const officialSourceRevision = session.sourceRevision('official')
  const commentarySourceRevision = session.sourceRevision('commentary')
  const officialCommercialBreak = isCommercialBreakActive({
    platform: officialMedia.descriptor?.platform,
    status: officialMedia.status,
    commercialBreak: officialBuffer?.commercialBreak,
    bufferSeconds: officialBuffer?.seconds,
    currentTime: officialMedia.currentTime,
    timebase: officialMedia.timebase,
  })
  const quickSwitchInput: ReconcileQuickSwitchInput = {
    mainRole,
    activeQuickSwitchToken: session.quickSwitchToken,
    officialStatus: officialMedia.status,
    commentaryStatus: snapshot.media.commentary.status,
    officialLoadingBusy: officialLoad.busy,
    officialPaused: officialMedia.paused,
    officialSeeking: officialMedia.seeking,
    officialQualityBusy: snapshot.qualityBusy.official,
    officialCommercialBreak,
    officialHealth,
    sourceRevisions: { official: officialSourceRevision, commentary: commentarySourceRevision },
    autoSyncAuthorized: snapshot.autoSync.authorized,
    autoSyncEnabled: snapshot.settings.autoSyncEnabled,
    requestedOffsetSeconds: snapshot.requestedOffsetSeconds,
    playing: snapshot.playing,
  }
  const readLiveQuickSwitchInput = useCallback((): ReconcileQuickSwitchInput => {
    const liveSnap = session.snapshot
    const liveMedia = session.engine.getState()
    const liveOfficial = liveMedia.official
    const officialElement = session.engine.element('official')
    const liveLoad = loaderRef.current.state.official
    const liveBuffer = liveSnap.buffers.official
    const liveCurrentBuffer = liveBuffer && (!liveLoad.busy || liveBuffer !== liveLoad.staleBuffer)
      ? liveBuffer
      : null
    const liveOfficialPaused = liveOfficial.paused || officialElement.paused
    const liveOfficialSeeking = liveOfficial.seeking || officialElement.seeking
    const liveHealth = classifyOfficialHealth({
      status: liveOfficial.status,
      buffering: liveOfficial.buffering,
      paused: liveOfficialPaused,
      seeking: liveOfficialSeeking,
      hasError: liveOfficial.error !== null,
      bufferState: liveCurrentBuffer?.state ?? null,
      stallOngoing: liveSnap.playbackDiagnostics.official?.ongoing === true,
      loadingBusy: liveLoad.busy,
      hasLoadProblem: liveLoad.problem !== null,
    })
    const liveOfficialCommercialBreak = isCommercialBreakActive({
      platform: liveOfficial.descriptor?.platform,
      status: liveOfficial.status,
      commercialBreak: liveBuffer?.commercialBreak,
      bufferSeconds: liveBuffer?.seconds,
      currentTime: liveOfficial.currentTime,
      timebase: liveOfficial.timebase,
    })
    return {
      mainRole: liveSnap.mainRole,
      activeQuickSwitchToken: session.quickSwitchToken,
      officialStatus: liveOfficial.status,
      commentaryStatus: liveMedia.commentary.status,
      officialLoadingBusy: liveLoad.busy,
      officialPaused: liveOfficialPaused,
      officialSeeking: liveOfficialSeeking,
      officialQualityBusy: liveSnap.qualityBusy.official,
      officialCommercialBreak: liveOfficialCommercialBreak,
      officialHealth: liveHealth,
      sourceRevisions: {
        official: session.sourceRevision('official'),
        commentary: session.sourceRevision('commentary'),
      },
      autoSyncAuthorized: session.autoSync.autoApplyAuthorized,
      autoSyncEnabled: session.settings.autoSyncEnabled,
      requestedOffsetSeconds: liveSnap.requestedOffsetSeconds,
      playing: liveSnap.playing,
    }
  }, [session])

  useEffect(() => session.subscribeManualIntervention((reason) => {
    const mapped = mapManualInterventionReason(reason)
    if (!mapped) return
    updateQuickSwitchSync((current) => surrenderQuickSwitch(current, mapped))
  }), [session, updateQuickSwitchSync])

  useEffect(() => {
    const currentState = quickSwitchRef.current
    if (currentState.phase === 'idle') return
    const nowMs = performance.now()
    const liveInput = readLiveQuickSwitchInput()
    const reconciled = reconcileQuickSwitch(currentState, liveInput, nowMs)
    if (reconciled !== currentState) {
      if (reconciled.phase === 'idle' && currentState.token !== null) {
        session.releaseCameraQuickSwitch(currentState.token)
      }
      updateQuickSwitchSync(reconciled)
      return
    }
    if (shouldAutoReturnNow(reconciled, liveInput, nowMs)) {
      const token = reconciled.token
      updateQuickSwitchSync(INITIAL_QUICK_SWITCH_STATE)
      if (session.returnCameraQuickSwitch(token)) {
        session.notice('info', '官方画面已恢复，已自动切回')
      }
    }
  }, [
    quickSwitch,
    quickSwitchTick,
    mainRole,
    snapshot.mainRoleOwner,
    officialMedia.status,
    officialMedia.paused,
    officialMedia.seeking,
    snapshot.media.commentary.status,
    officialLoad.busy,
    snapshot.qualityBusy.official,
    officialCommercialBreak,
    officialHealth.kind,
    officialSourceRevision,
    commentarySourceRevision,
    snapshot.autoSync.authorized,
    snapshot.settings.autoSyncEnabled,
    snapshot.requestedOffsetSeconds,
    snapshot.playing,
    readLiveQuickSwitchInput,
    session,
    updateQuickSwitchSync,
  ])

  useEffect(() => () => {
    const token = quickSwitchRef.current.token
    if (token !== null) session.releaseCameraQuickSwitch(token)
  }, [session])

  useEffect(() => {
    const delay = nextQuickSwitchTickMs(quickSwitch, snapshot.playing, performance.now())
    if (delay === null) return
    const timer = setTimeout(() => {
      setQuickSwitchTick((count) => count + 1)
    }, Math.max(1, delay))
    return () => clearTimeout(timer)
  }, [quickSwitch, quickSwitchTick, snapshot.playing])

  const handleCameraQuickSwitch = useCallback((keyCode?: string) => {
    const liveInput = readLiveQuickSwitchInput()
    if (
      liveInput.mainRole !== 'official'
      || liveInput.officialStatus === 'empty'
      || liveInput.commentaryStatus !== 'ready'
    ) {
      return
    }
    if (keyCode) suppressedRepeatCodesRef.current.add(keyCode)
    const token = session.enterCameraQuickSwitch()
    if (token === null) return
    const nextState = enterQuickSwitch({
      officialDegraded: liveInput.officialHealth.degraded,
      sourceRevisions: liveInput.sourceRevisions,
      autoSyncAuthorized: liveInput.autoSyncAuthorized,
      autoSyncEnabled: liveInput.autoSyncEnabled,
      requestedOffsetSeconds: liveInput.requestedOffsetSeconds,
      playing: liveInput.playing,
    }, performance.now(), token)
    updateQuickSwitchSync(nextState)
  }, [readLiveQuickSwitchInput, session, updateQuickSwitchSync])

  const handleQuickSwitchReturn = useCallback((token: number | null) => {
    if (token === null) return
    if (quickSwitchRef.current.token === token) {
      updateQuickSwitchSync(INITIAL_QUICK_SWITCH_STATE)
    }
    session.returnCameraQuickSwitch(token)
  }, [session, updateQuickSwitchSync])

  const handleQuickSwitchDismiss = useCallback(() => {
    updateQuickSwitchSync((current) => surrenderQuickSwitch(current, 'dismissed'))
  }, [updateQuickSwitchSync])

  const quickSwitchControlsOfficialPreview = quickSwitch.phase !== 'idle' && otherRole === 'official'

  const handlePreviewHide = useCallback(() => {
    if (quickSwitchControlsOfficialPreview) {
      updateQuickSwitchSync((current) => ({ ...current, previewDismissedDuringSwitch: true }))
      return
    }
    setPreviewHidden(true)
  }, [quickSwitchControlsOfficialPreview, updateQuickSwitchSync])

  const canCameraQuickSwitch = mainRole === 'official'
    && officialMedia.status !== 'empty'
    && snapshot.media.commentary.status === 'ready'
  const showCameraOverlay = camera.available
    && camera.config !== null
    && !(mainRole === 'commentary' && (quickSwitch.phase !== 'idle' || officialMedia.status !== 'empty'))
  const cameraQuickSwitchHint = canCameraQuickSwitch
    ? (officialHealth.degraded ? officialHealth.cameraHint : '点击切到解说')
    : null
  const officialReadyNow = isOfficialReadyForRecovery(quickSwitchInput)
  const previewStatusBadge = otherRole === 'official'
    ? quickSwitchPipBadge(quickSwitch, officialHealth, officialReadyNow)
    : null
  const quickSwitchPrompt = quickSwitchPromptModel(quickSwitch, snapshot.playing)
  const otherRoleRef = useRef<SourceRole>(otherRole)
  otherRoleRef.current = otherRole
  const handleSwapRoles = useCallback(() => {
    if (quickSwitchRef.current.phase !== 'idle') {
      updateQuickSwitchSync(INITIAL_QUICK_SWITCH_STATE)
    }
    session.swapRoles()
  }, [session, updateQuickSwitchSync])
  const handleShowPreview = useCallback(() => {
    if (quickSwitchRef.current.phase !== 'idle' && otherRoleRef.current === 'official') {
      updateQuickSwitchSync((current) => current.previewDismissedDuringSwitch
        ? { ...current, previewDismissedDuringSwitch: false }
        : current)
    } else {
      setPreviewHidden(false)
    }
  }, [updateQuickSwitchSync])
  const otherLabel = otherMedia.descriptor ? sourceTitle(otherMedia.descriptor) : ''
  const secondaryPopout = useSecondaryPopout({
    role: otherRole,
    label: otherLabel,
    empty: otherMedia.status === 'empty',
    statusBadge: previewStatusBadge,
    onSwap: handleSwapRoles,
    onDockBack: handleShowPreview,
    onNudge: nudge,
  })
  const openSecondaryPopout = useCallback(() => {
    const opened = secondaryPopout.openPopout()
    if (!opened) {
      session.notice('warn', '无法弹出副画面独立窗口，请重试')
    }
  }, [secondaryPopout, session])
  const resetPreviewWindow = useCallback(() => {
    if (secondaryPopout.open) secondaryPopout.closePopout()
    clearPreviewWindow()
    setPreviewPlaced(false)
    setPreviewResetToken((token) => token + 1)
    setPreviewHidden(false)
    updateQuickSwitchSync((current) => current.previewDismissedDuringSwitch
      ? { ...current, previewDismissedDuringSwitch: false }
      : current)
  }, [secondaryPopout, updateQuickSwitchSync])
  const showPreview = snapshot.media[otherRole].status !== 'empty'
    && !secondaryPopout.open
    && (quickSwitchControlsOfficialPreview ? !quickSwitch.previewDismissedDuringSwitch : !previewHidden)
  const mainCommercialBreak = isCommercialBreakActive({
    platform: mainMedia.descriptor?.platform,
    status: mainMedia.status,
    commercialBreak: snapshot.buffers[mainRole]?.commercialBreak,
    bufferSeconds: snapshot.buffers[mainRole]?.seconds,
    currentTime: mainMedia.currentTime,
    timebase: mainMedia.timebase,
  })
  const otherCommercialBreak = isCommercialBreakActive({
    platform: otherMedia.descriptor?.platform,
    status: otherMedia.status,
    commercialBreak: snapshot.buffers[otherRole]?.commercialBreak,
    bufferSeconds: snapshot.buffers[otherRole]?.seconds,
    currentTime: otherMedia.currentTime,
    timebase: otherMedia.timebase,
  })
  const [commercialDismissed, setCommercialDismissed] = useState(false)
  useEffect(() => {
    if (!mainCommercialBreak) setCommercialDismissed(false)
  }, [mainCommercialBreak, mainRole, mainMedia.descriptor?.url])

  // Keep both `<video>` elements continuously connected across role swaps and PiP show/hide:
  // relocating directly via `MediaEngine.mount` (`moveBefore`/`appendChild`) never invokes `element.remove()`.
  const mainHostRef = useRef<HTMLDivElement | null>(null)
  const pipMountRef = useRef<HTMLDivElement | null>(null)
  const parkedHostRef = useRef<HTMLSpanElement | null>(null)
  const showPreviewRef = useRef<boolean>(showPreview)
  showPreviewRef.current = showPreview
  const handlePipMount = useCallback((node: HTMLDivElement | null) => {
    const previous = pipMountRef.current
    pipMountRef.current = node
    if (node) {
      // Restore the secondary `<video>` immediately on React 19 StrictMode child ref replays,
      // where `ref(null)` -> `ref(node)` runs without re-triggering parent `useLayoutEffect`.
      if (showPreviewRef.current) {
        session.engine.mount(otherRoleRef.current, node)
      }
      return
    }
    if (previous && parkedHostRef.current?.isConnected) {
      for (const role of SOURCE_ROLES) {
        if (session.engine.element(role).parentElement === previous) {
          session.engine.mount(role, parkedHostRef.current)
        }
      }
    }
  }, [session])
  useLayoutEffect(() => {
    const mainHost = mainHostRef.current
    const secondaryHost = showPreview ? (pipMountRef.current ?? parkedHostRef.current) : parkedHostRef.current
    if (mainHost) session.engine.mount(mainRole, mainHost)
    if (secondaryHost) session.engine.mount(otherRole, secondaryHost)
  }, [mainRole, otherRole, showPreview, session])
  useEffect(() => () => {
    for (const role of SOURCE_ROLES) session.engine.mount(role, null)
  }, [session])
  const empty = snapshot.media.official.status === 'empty' && snapshot.media.commentary.status === 'empty'

  useEffect(() => { void session.boot() }, [session])
  // Read the schedule now so 赛程 opens on data instead of waiting for Liquipedia.
  useEffect(() => { prefetchSchedule() }, [])
  // A 开播提醒 left on survives a reload of this window: take it from main, and send its notices
  // to the toast line even while 关注 has not been opened.
  useEffect(() => {
    setNoticeSink((text) => session.notice('info', text))
    void syncLiveNotices()
  }, [session])
  // Main raises the system notification; the choice is kept with this window's settings.
  const systemNotice = snapshot.settings.savedRoomSystemNotice
  useLayoutEffect(() => { void apiClient.feature('setSavedRoomSystemNotice', { enabled: systemNotice }).catch(() => undefined) }, [systemNotice])
  // Suspend, never dispose: the session is shared with the scene editor route.
  useEffect(() => () => session.suspend(), [session])
  useEffect(() => {
    if (splitWindow) return
    const media = session.snapshot.media
    // 添加直播间 greets a fresh start only; once the viewer is in the player, only its button
    // brings it back (not an empty side or a return from the editor).
    // `studio:entered` lives for the window, so it survives the editor round trip, not a reload.
    if (!remembered('studio:entered') && media.official.status === 'empty' && media.commentary.status === 'empty') setIntake(true)
  }, [session, splitWindow])

  const closeIntake = useCallback(() => { remember('studio:entered', true); setIntake(false) }, [])
  const openStartMenu = useCallback(() => {
    if (splitWindow) void apiClient.feature('openStartMenu', undefined)
    else setIntake(true)
  }, [splitWindow])

  const revealChrome = chrome.handlers.onKeyDown
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat && suppressedRepeatCodesRef.current.has(event.code)) {
        event.preventDefault()
        return
      }
      if (!session.settings.shortcutsEnabled || overlayOpen || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
      if (event.isComposing || event.keyCode === 229) return
      if (hasOpenOverlay() || isInteractiveControlActivation(event)) return
      const target = event.target
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"]')) return
      const { shortcuts, smallStepSeconds, largeStepSeconds } = session.settings
      const action = shortcutActionFor(shortcuts, event.code)
      if (!action) return
      if (event.shiftKey && !SHIFT_MODIFIER_ACTIONS.has(action)) return
      event.preventDefault()
      const isAudioShortcut = action === 'toggleOfficialMute'
        || action === 'toggleCommentaryMute'
        || action === 'switchAudioSource'
      if (isAudioShortcut && session.pipAudioOwner !== 'main') {
        if (session.pipAudioOwner === 'pip' && !event.repeat) {
          session.notice('info', '当前声音由增强画中画小窗控制')
        }
        return
      }
      const step = nudgeStepFor(event.shiftKey, smallStepSeconds, largeStepSeconds)
      const seekStep = event.shiftKey ? SEEK_SHORTCUT_STEPS.shift : SEEK_SHORTCUT_STEPS.normal
      const seek = (seconds: number): void => {
        const media = session.snapshot.media
        if (media.official.status === 'empty' && media.commentary.status === 'empty') return
        revealChrome()
        void session.seekLinkedPlayback(seconds)
      }
      const reloadCurrent = (): void => {
        if (event.repeat) return
        const role = session.snapshot.mainRole
        const media = session.snapshot.media[role]
        const load = loaderRef.current.state[role]
        if (media.status === 'empty' && !load.problem && !load.busy) return
        if (media.descriptor?.platform === 'file') return
        const buffer = session.snapshot.buffers[role]
        const phase = buffer !== load.staleBuffer ? buffer?.state : undefined
        const canRetryNow = !load.loggingIn && !load.updatingTool
          && (!load.busy || phase === 'reconnecting' || phase === 'failed')
        if (!canRetryNow) return
        revealChrome()
        session.notice('info', `正在刷新${ROLE_LABEL[role]}片源…`)
        void loaderRef.current.retry(role)
      }
      switch (action) {
        case 'togglePlayback':
          if (!event.repeat) void session.togglePlaying()
          break
        case 'seekBack': seek(-seekStep); break
        case 'seekForward': seek(seekStep); break
        case 'nudgeBack': nudge('late', step); break
        case 'nudgeForward': nudge('early', step); break
        case 'autoAlign': startAutoAlign(session); break
        case 'reloadMain': reloadCurrent(); break
        case 'toggleOfficialMute':
          if (!event.repeat) {
            session.toggleMute('official')
            revealChrome()
          }
          break
        case 'toggleCommentaryMute':
          if (!event.repeat) {
            session.toggleMute('commentary')
            revealChrome()
          }
          break
        case 'switchAudioSource':
          if (!event.repeat && session.switchAudioRole() !== null) {
            revealChrome()
          }
          break
        case 'toggleDanmaku': session.updateDanmakuSettings({ enabled: !session.settings.danmaku.enabled }); break
        case 'toggleSidebar': setChat(!session.settings.sidebarVisible); break
        case 'toggleFullscreen': fullscreen.toggle(); break
      }
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      suppressedRepeatCodesRef.current.delete(event.code)
    }
    const onBlur = (): void => {
      suppressedRepeatCodesRef.current.clear()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [fullscreen, nudge, overlayOpen, revealChrome, session, setChat])

  useEffect(() => {
    const ignoreFiles = (event: DragEvent): void => {
      if (!event.dataTransfer?.types.includes('Files') && !event.dataTransfer?.files.length) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('dragover', ignoreFiles, true)
    window.addEventListener('drop', ignoreFiles, true)
    return () => {
      window.removeEventListener('dragover', ignoreFiles, true)
      window.removeEventListener('drop', ignoreFiles, true)
    }
  }, [])

  return (
    <div
      className="studio"
      ref={root}
      data-chat={chatOpen ? 'open' : 'closed'}
    >
      <DanmakuActionsProvider onOpenRecords={openRecords}>
        <main className="theater" ref={theater} data-chrome={chrome.visible ? 'on' : 'off'} {...chrome.handlers}
          onPointerMove={(event) => {
            if (onChrome && !(event.target instanceof Element && event.target.closest('.topbar, .dock'))) setOnChrome(false)
            chrome.handlers.onPointerMove()
          }}
          onKeyDown={(event) => { if (!isSilentAlignKey(event)) chrome.handlers.onKeyDown() }}>
          <header className="topbar" ref={topbar} aria-hidden={intake || undefined} inert={intake} {...chromeHover}>
            <div className="topbar-sources">
              {splitWindow && (
                <button type="button" className="icon-btn glass small" aria-label="开始菜单" title="开始菜单" onClick={openStartMenu}><Icon name="home" /></button>
              )}
              <button type="button" className="icon-btn glass small" aria-label="收藏直播间" title="收藏直播间" onClick={() => setFavorites(true)}><Icon name="star" /></button>
              <button type="button" className="icon-btn glass small" aria-label="CS2 赛程" title="CS2 赛程" onClick={() => setScheduleFrom('source')}><Icon name="trophy" /></button>
              {SOURCE_ROLES.map((role) => (
                <SourceChip key={role} role={role}
                  onSchedule={role === 'official' ? () => setScheduleFrom('source') : undefined}
                  onShowPreview={!showPreview && !secondaryPopout.open && role === otherRole && snapshot.media[role].status !== 'empty'
                    ? handleShowPreview : null}
                  previewToggle={role === otherRole && snapshot.media[role].status !== 'empty'
                    ? {
                        visible: showPreview,
                        onChange: (visible) => {
                          if (visible && secondaryPopout.open) secondaryPopout.closePopout()
                          if (quickSwitchControlsOfficialPreview) {
                            updateQuickSwitchSync((current) => ({ ...current, previewDismissedDuringSwitch: !visible }))
                          } else {
                            setPreviewHidden(!visible)
                          }
                        },
                        canReset: previewPlaced || !showPreview,
                        onReset: resetPreviewWindow,
                      }
                    : null}
                  popoutControl={role === otherRole && (snapshot.media[role].status !== 'empty' || secondaryPopout.open)
                    ? {
                        active: secondaryPopout.open,
                        onOpen: openSecondaryPopout,
                        onDock: secondaryPopout.closePopout,
                      }
                    : null} />
              ))}
              <button type="button" className="icon-btn glass small"
                {...popoverTrigger(ADD_STREAM_POPOVER, addingStream, () => setAddingStream((open) => !open))}
                aria-label="同屏观看其他直播间" title="同屏观看其他直播间">
                <Icon name="plus" />
              </button>
              <PlaybackStatsToggle open={statsHudOpen} onToggle={() => setStatsHudOpen((open) => !open)} />
            </div>
            {/* With the chat open, 设置 lives in its header; without it, here. */}
            {!chatOpen && (
              <div className="topbar-tools">
                {hasSidebar && (
                  <button type="button" className="icon-btn glass" onClick={() => setChat(true)} aria-label="展开弹幕" title={shortcutTitle('弹幕列表', snapshot.settings.shortcuts.toggleSidebar, snapshot.settings.shortcutsEnabled)}>
                    <Icon name="chat" />
                  </button>
                )}
                <button type="button" className="icon-btn glass" onClick={() => openSettings()} aria-label="设置" title="设置">
                  <Icon name="gear" />
                </button>
              </div>
            )}
          </header>

          <ExtraStreams adding={addingStream} onAddingChange={setAddingStream} primaryRef={primary} safeInsets={chromeInsets}>
            {(split) => {
              const stageInsets = split ? ZERO_INSETS : chromeInsets
              return <>
                <div className="theater-main" ref={mainHostRef} data-role={mainRole} />
                <DanmakuStage onReply={() => setChat(true)} />
                {mainCommercialBreak && !commercialDismissed && (
                  <div className="commercial-banner" role="status" aria-live="polite">
                    <span className="commercial-dot" aria-hidden="true" />
                    <span>{TWITCH_COMMERCIAL_BREAK_NOTICE}</span>
                    <button type="button" aria-label="关闭广告提示" onClick={() => setCommercialDismissed(true)}>
                      <Icon name="close" />
                    </button>
                  </div>
                )}
                {showCameraOverlay && camera.config && (
                  <CameraOverlay
                    key={camera.room}
                    config={camera.config}
                    onWindow={camera.setWindow}
                    stageRef={primary}
                    fitStage={split}
                    safeInsets={stageInsets}
                    onUpscaleState={setCameraUpscale}
                    onQuickSwitch={canCameraQuickSwitch ? handleCameraQuickSwitch : undefined}
                    quickSwitchHint={cameraQuickSwitchHint}
                    quickSwitchAlert={canCameraQuickSwitch && officialHealth.degraded}
                  />
                )}

                {showPreview && (
                  <PreviewPip
                    role={otherRole}
                    mountRef={handlePipMount}
                    stageRef={primary}
                    fitStage={split}
                    safeInsets={stageInsets}
                    resetToken={previewResetToken}
                    commercialBreak={otherCommercialBreak}
                    statusBadge={previewStatusBadge}
                    onSwap={handleSwapRoles}
                    onPopout={openSecondaryPopout}
                    onHide={handlePreviewHide}
                    onPlacedChange={setPreviewPlaced}
                  />
                )}
                {/* Always-connected parking container so toggling PreviewPip, popping out, or swapping roles never detaches a `<video>`. */}
                <span className={secondaryPopout.open ? 'pip-parked is-live' : 'pip-parked'} ref={parkedHostRef} aria-hidden="true" />

                {quickSwitchPrompt && (
                  <div className="quick-switch-banner prompt" role="status" aria-live="polite" aria-label="官方画面恢复提示">
                    <span className="quick-switch-dot" aria-hidden="true" />
                    <span className="prompt-text">{quickSwitchPrompt.text}</span>
                    <button type="button" className="btn-solid small" onClick={() => handleQuickSwitchReturn(quickSwitch.token)}>
                      {quickSwitchPrompt.primaryLabel}
                    </button>
                    <button type="button" className="btn-quiet small" onClick={handleQuickSwitchDismiss}>
                      {quickSwitchPrompt.dismissLabel}
                    </button>
                  </div>
                )}

                {empty && !intake && (
                  <div className="theater-empty">
                    <button type="button" className="btn-glass" onClick={openStartMenu}>{splitWindow ? '打开开始菜单' : '添加直播间'}</button>
                  </div>
                )}
              </>
            }}
          </ExtraStreams>

          <PlaybackStatsHud open={statsHudOpen} onOpenChange={setStatsHudOpen} />
          <Toasts />
          {fullscreen.error && <p className="toast is-error floating-error" role="alert"><ErrorText error={fullscreen.errorDetail ?? fullscreen.error} message={fullscreen.error} /></p>}

          <footer className="dock" ref={dock} {...chromeHover}>
            <HuyaFallbackPrompt />
            <PlaybackRecoveryPrompt />
            <Timeline />
            <div className="dock-row" ref={dockRow} data-fold={dockFold}>
              <div className="dock-left">
                <PlayButton />
                <Volumes />
              </div>
              <div className="dock-center">
                <SyncCapsule />
                <AutoAlign onOpenFrameSettings={() => openSettings('frame-matching')} />
                <PeerSyncControl />
              </div>
              <div className="dock-right">
                <QualityMenu />
                <CameraButton camera={camera} onFrame={() => setFraming(true)} upscale={cameraUpscale} stageRef={primary} safeInsets={chromeInsets} />
                <CaptureControls source={() => session.engine.element(session.snapshot.mainRole)} />
                <PipButton />
                <CastButton />
                <DanmakuSwitch onTune={() => setTuning((open) => !open)} />
                <button type="button" className="icon-btn" onClick={fullscreen.toggle} aria-pressed={fullscreen.active}
                  aria-label={fullscreen.active ? '退出全屏' : '全屏'} title={shortcutTitle(fullscreen.active ? '退出全屏' : '全屏', snapshot.settings.shortcuts.toggleFullscreen, snapshot.settings.shortcutsEnabled)}>
                  <Icon name={fullscreen.active ? 'shrink' : 'expand'} />
                </button>
              </div>
            </div>
          </footer>

          {tuning && <DanmakuPanel stageRef={primary} onClose={() => setTuning(false)} />}
          {intake && <Intake onClose={closeIntake} onSchedule={() => setScheduleFrom('intake')} onFavorites={() => setFavorites(true)} />}
        </main>

        {chatOpen && (
          <ChatDrawer onClose={() => setChat(false)} onOpenSettings={openSettings} onOpenRecords={openRecords}
            douyuLottery={douyuRoom ? lottery : undefined} platformActivities={platformRooms.cards} restrictedChatSources={restrictedChatSources} />
        )}

        <LiveNotices />
        <StartupUpdatePrompt />
        {favorites && <Favorites onClose={() => setFavorites(false)} />}
        {scheduleOpen && (
          <ScheduleSheet onWatch={(url) => void loader.loadInput('official', url)} onClose={() => setScheduleFrom(null)} />
        )}
        {settingsAt && (
          <SettingsSheet target={settingsAt} room={snapshot.danmaku.room} onClose={() => setSettingsAt(null)}
            onWatch={(room) => void loader.loadInput('commentary', room, 'douyu')}
            onFill={(text) => { composer.fill(text); setChat(true) }} />
        )}
        {framing && (
          <CameraFraming
            key={camera.room}
            initial={camera.config?.crop ?? null}
            onSave={(crop) => { camera.save(crop); setFraming(false) }}
            onRemove={camera.config ? () => {
              if (!camera.remove()) return false
              setFraming(false)
              return true
            } : null}
            onClose={() => setFraming(false)}
          />
        )}
        <EmbeddedLoginOverlay state={embeddedLogin} />
        {splitWindow && <PlayerWorkspaceBridge onOpenChat={() => setChat(true)} />}
        {secondaryPopout.portal}
      </DanmakuActionsProvider>
    </div>
  )
}

function isWorkspacePlayerCommand(raw: unknown): raw is WorkspacePlayerCommand {
  return Boolean(raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' && 'action' in raw)
}

function buildWorkspaceSlot(
  media: ReturnType<typeof useSessionSnapshot>['media'][SourceRole],
  load: ReturnType<typeof useSourceLoader>['state'][SourceRole],
): WorkspaceSlotSnapshot {
  const descriptor = media.descriptor ? {
    kind: media.descriptor.kind,
    url: isRtmpScheme(media.descriptor.url) ? displayMediaInput(media.descriptor.url) : media.descriptor.url,
    input: isRtmpScheme(media.descriptor.input) ? displayMediaInput(media.descriptor.input) : media.descriptor.input,
    label: media.descriptor.label,
    loop: media.descriptor.loop,
    viaProxy: media.descriptor.viaProxy,
    ...(media.descriptor.platform ? { platform: media.descriptor.platform } : {}),
    ...(media.descriptor.sourceRoom ? { sourceRoom: media.descriptor.sourceRoom } : {}),
    ...(media.descriptor.sourceChannel ? { sourceChannel: media.descriptor.sourceChannel } : {}),
    ...(media.descriptor.danmakuRoom ? { danmakuRoom: media.descriptor.danmakuRoom } : {}),
    ...(media.descriptor.customLabel ? { customLabel: true } : {}),
  } : null
  const mediaError = media.status === 'error' && media.error
    ? { message: errorMessage(media.error) || '播放异常', detail: errorDetails(media.error) }
    : null
  return {
    status: media.status,
    busy: load.busy,
    loggingIn: load.loggingIn,
    updatingTool: load.updatingTool,
    firstFrame: media.firstFrame,
    descriptor,
    problem: load.problem ? { ...load.problem } : null,
    notes: [...load.notes],
    login: load.login,
    signedIn: load.signedIn,
    mediaError,
  }
}

const executedWorkspaceCommands = new Set<string>()

/** Syncs player slot state to the Start Menu window and executes commands dispatched from it. */
function PlayerWorkspaceBridge({ onOpenChat }: { onOpenChat: () => void }): null {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const composer = useComposer()
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const composerRef = useRef(composer)
  composerRef.current = composer
  const openChatRef = useRef(onOpenChat)
  openChatRef.current = onOpenChat
  const lastReportSignature = useRef('')

  useEffect(() => {
    const report: WorkspacePlayerReport = {
      restoring: loader.restoring,
      restoreProblem: loader.restoreProblem,
      slots: {
        official: buildWorkspaceSlot(snapshot.media.official, loader.state.official),
        commentary: buildWorkspaceSlot(snapshot.media.commentary, loader.state.commentary),
      },
    }
    const signature = JSON.stringify(report)
    if (signature === lastReportSignature.current) return
    lastReportSignature.current = signature
    void apiClient.feature('reportPlayerWorkspace', report)
  }, [
    loader.restoring,
    loader.restoreProblem,
    loader.state.official,
    loader.state.commentary,
    snapshot.media.official.status,
    snapshot.media.official.firstFrame,
    snapshot.media.official.descriptor,
    snapshot.media.official.error,
    snapshot.media.commentary.status,
    snapshot.media.commentary.firstFrame,
    snapshot.media.commentary.descriptor,
    snapshot.media.commentary.error,
  ])

  useEffect(() => {
    let live = true
    const execute = async (command: WorkspacePlayerCommand): Promise<void> => {
      if (executedWorkspaceCommands.has(command.id)) return
      executedWorkspaceCommands.add(command.id)
      if (executedWorkspaceCommands.size > 256) {
        const oldest = executedWorkspaceCommands.values().next().value
        if (oldest) executedWorkspaceCommands.delete(oldest)
      }
      let ok = false
      try {
        const currentLoader = loaderRef.current
        switch (command.action.kind) {
          case 'open-player':
            ok = true
            break
          case 'load-input':
            ok = await currentLoader.loadInput(
              command.action.role,
              command.action.input,
              command.action.platform,
              command.action.direct,
            )
            break
          case 'restore-previous':
            ok = await currentLoader.restorePrevious()
            break
          case 'retry':
            ok = await currentLoader.retry(command.action.role)
            break
          case 'clear-problem':
            currentLoader.clearProblem(command.action.role)
            ok = true
            break
          case 'cancel-load':
            currentLoader.cancelLoad(command.action.role)
            ok = true
            break
          case 'update-tool-and-retry':
            await currentLoader.updateToolAndRetry(command.action.role)
            ok = !loaderRef.current.state[command.action.role].problem
            break
          case 'fill-chat':
            composerRef.current.fill(command.action.text)
            openChatRef.current()
            ok = true
            break
        }
      } catch {
        ok = false
      } finally {
        void apiClient.feature('completePlayerCommand', { id: command.id, ok })
      }
    }

    const release = apiClient.subscribeFeatures(event => {
      if (!live || event.topic !== 'workspace-command' || !isWorkspacePlayerCommand(event.data)) return
      void execute(event.data)
    })
    void apiClient.feature('reportPlayerReady', undefined).then(result => {
      if (!live || !result.ok || !Array.isArray(result.value)) return
      for (const command of result.value) {
        if (isWorkspacePlayerCommand(command)) void execute(command)
      }
    }).catch(() => {})
    return () => { live = false; release() }
  }, [])

  return null
}
