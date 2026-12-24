/**
 * The player: one picture, edge to edge, with everything else out of the way until the
 * pointer moves.
 *
 * Like the page it replaces, it never renders a `<video>`: both elements belong to
 * `MediaEngine`, and the mounts below are containers it moves them into, so swapping the
 * big picture and the small one relocates live elements instead of remounting them.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useChromeInsets, useDockFold, useFullscreen, useOverlayVisibility, usePublishedHeight } from '../app/hooks'
import { isWindows } from '../app/platform'
import { useSession, useSessionSelector, useSessionSnapshot } from '../app/SessionContext'
import { SEEK_SHORTCUT_STEPS, shortcutActionFor, shortcutTitle, type ShortcutAction } from '../app/shortcuts'
import { useCamera } from '../app/useCamera'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import type { DirectStreamOptions } from '../core/directStream'
import { errorDetails, errorMessage } from '../core/errorDetails'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import type { WindowMode, WorkspacePlayerCommand, WorkspacePlayerReport, WorkspaceSlotSnapshot } from '../../electron/workspaceContracts'
import { CameraOverlay } from '../ui/CameraOverlay'
import { FeedbackEntryProvider, type FeedbackTrigger } from '../ui/feedbackEntry'
import type { StageInsets } from '../ui/floatingWindow'
import { INITIAL_UPSCALE_STATE } from '../ui/useCameraUpscale'
import { CameraButton } from './CameraButton'
import { CameraFraming } from './CameraFraming'
import { CaptureControls } from './capture/Capture'
import { ChatDrawer } from './ChatDrawer'
import { useChatPopout } from './ChatPopout'
import { ComposerProvider } from './composer'
import { DanmakuLaunchProvider } from './danmakuLaunch'
import { DouyinComposerProvider, useDouyinComposer } from './douyinComposerContext'
import { HuyaComposerProvider, useHuyaComposer } from './huyaComposerContext'
import { PlatformComposerProvider, usePlatformComposer } from './platformComposerContext'
import { QuickDanmakuBar, quickDanmakuPlatformForRoom } from './QuickDanmakuBar'
import { DanmakuActionsProvider } from './danmakuActions'
import { DanmakuPanel } from './DanmakuPanel'
import { DanmakuStage } from './DanmakuStage'
import { usePlaybackHeartbeat } from './insights/RoomInsights'
import { Intake } from './Intake'
import { Icon, popoverTrigger } from './kit'
import { canAnimateElement, EASE_SPRING } from './motion'
import { PipButton } from './PipButton'
import { CastButton } from './CastButton'
import { clearPreviewWindow, loadPreviewWindow, PreviewPip } from './PreviewPip'
import { useSecondaryPopout } from './SecondaryPopout'
import type { RecordsTab } from './records/DanmakuRecords'
import { ScheduleSheet } from './schedule/ScheduleSheet'
import { prefetchSchedule } from './schedule/store'
import { setNoticeSink, syncLiveNotices } from './douyu/followingNotices'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import { SourceChip } from './SourceChip'
import { ROLE_LABEL, SourceLoaderProvider, sourceTitle, useSourceLoader, type RoomPlatform } from './sources'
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
import { ADD_STREAM_POPOVER, ExtraStreams, openInputFor, type SecondarySplitConfig, type SyncedSceneBridge } from './streams/ExtraStreams'
import { isRoomPlatform } from './streams/combos'
import { AutoAlign, buildHuyaFallbackNotice, buildPlaybackRecoveryNotice, nudgeStepFor, startAutoAlign, SyncCapsule, useNudge } from './sync'
import { PeerSyncControl } from './peerSync'
import { useComposer } from './composer'
import { NotificationCenter, type PersistentNotice } from './NotificationCenter'
import { QualityMenu } from './QualityMenu'
import { PlaybackStatsHud, PlaybackStatsToggle } from './PlaybackStatsHud'
import { DanmakuSwitch, PlayButton, Timeline, Volumes } from './transport'
import './studio.css'
import { remember, remembered } from '../app/remembered'
import { EmbeddedLoginOverlay, useEmbeddedLoginState } from './login/EmbeddedLogin'
import { BrowserLoginImportProvider } from './login/BrowserLoginImport'
import { Favorites } from './favorites/Favorites'
import { LiveSearchSheet, type LiveSearchTarget } from './search/LiveSearchSheet'
import type { LiveSearchItem } from '../../electron/featureContracts'
import { StartupUpdatePrompt } from './about/AppUpdate'
import { PluginInstallPrompt } from './plugins/PluginInstallPrompt'
import { displayMediaInput } from '../core/mediaInput'
import { isRtmpScheme } from '../core/rtmpUrl'
import { useDouyuLottery } from './douyu/douyuLottery'
import { pluginHost, usePluginHost, type RegisteredGiftProvider } from '../plugins/pluginHost'
import type { PluginSettingsOpenTarget } from '../../packages/plugin-sdk'
import { usePlayerDockSlots } from './plugins/PlayerDockSlots'
import { NativeGiftPanel } from './gifts/NativeGiftPanel'
import { giftSessionStore, useGiftSession } from './gifts/giftSessionStore'
import { DockCustomizePopover } from './DockCustomizer'
import { resolveDockItems, type BuiltinDockItemId } from './dockCustomization'
import { Fragment } from 'react'
import { usePlatformRoomActivities } from './PlatformRoomActivities'
import { OnboardingTour } from './OnboardingTour'
import { useOnboarding } from './useOnboarding'

const ZERO_INSETS: StageInsets = { top: 0, bottom: 0 }
const DRAWER_EXPAND_Y_KEY = 'stream-syncer:drawer-expand-y'
const DRAWER_EXPAND_DEFAULT_Y = 0.36
const DRAWER_EXPAND_MIN_RATIO = 0.12
const DRAWER_EXPAND_MAX_RATIO = 0.88
const TOPBAR_COLLAPSED_KEY = 'stream-syncer:topbar-collapsed'

function loadTopbarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(TOPBAR_COLLAPSED_KEY) === 'true'
  } catch { /* ignore storage errors */ }
  return false
}

function saveTopbarCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) window.localStorage.setItem(TOPBAR_COLLAPSED_KEY, 'true')
    else window.localStorage.removeItem(TOPBAR_COLLAPSED_KEY)
  } catch { /* ignore storage errors */ }
}

function clampDrawerExpandRatio(value: number): number {
  return Math.min(DRAWER_EXPAND_MAX_RATIO, Math.max(DRAWER_EXPAND_MIN_RATIO, value))
}

function loadDrawerExpandY(): number {
  try {
    const raw = window.localStorage.getItem(DRAWER_EXPAND_Y_KEY)
    if (raw !== null) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) return clampDrawerExpandRatio(parsed)
    }
  } catch { /* ignore storage errors */ }
  return DRAWER_EXPAND_DEFAULT_Y
}

function saveDrawerExpandY(value: number): void {
  try {
    window.localStorage.setItem(DRAWER_EXPAND_Y_KEY, clampDrawerExpandRatio(value).toFixed(4))
  } catch { /* ignore storage errors */ }
}

const SHIFT_MODIFIER_ACTIONS: ReadonlySet<ShortcutAction> = new Set([
  'seekBack',
  'seekForward',
  'nudgeBack',
  'nudgeForward',
])

const INTERACTIVE_CONTROL_SELECTOR = 'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"]'
const MAIN_STAGE_DBLCLICK_IGNORE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="tab"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="toolbar"]',
  'dialog',
  '.topbar',
  '.topbar-expand',
  '.dock',
  '.drawer-expand',
  '.quick-say',
  '.dm-menu',
  '.danmaku-item',
  '.pip',
  '.camera-overlay',
  '.theater-empty',
  '.xs-primary-slotbar',
  '.xs-window',
  '.xs-empty-slot',
  '.xs-divider',
  '.xs-intersection',
  '.stats-hud',
  '.float-panel',
  '.pop',
].join(', ')
const MAIN_STAGE_DBLCLICK_DRAG_PX = 8
const MAIN_STAGE_DBLCLICK_WINDOW_MS = 700

function hasDismissibleQuickDanmaku(theaterNode: HTMLElement | null): boolean {
  return theaterNode?.querySelector('.quick-say[data-open="true"]:not([data-pinned="true"])') !== null
}

function isStageDragging(theaterNode: HTMLElement | null, primaryNode: HTMLElement | null): boolean {
  return Boolean(
    theaterNode?.hasAttribute('data-window-dragging')
    || primaryNode?.hasAttribute('data-window-dragging')
    || theaterNode?.querySelector('[data-window-dragging], [data-dragging="true"]') !== null,
  )
}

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

/**
 * Decide whether the hidden secondary video container needs the `is-live` composited paint pass.
 * On Windows, exposing a second composited `<video>` (`opacity: 0.001; z-index: 1`) triggers
 * Chromium's dual-video half-refresh throttling on high-Hz displays, whereas keeping it in the
 * connected `opacity: 0` parked container still drives `requestVideoFrameCallback`, `drawImage`
 * mirroring (`PreviewPip` & `SecondaryPopout`), `createImageBitmap` frame matching, and camera
 * overlay capture at full frame rate without halving display Hz.
 */
export function shouldKeepParkedVideoLive(input: {
  secondaryPopoutOpen: boolean
  showPreview: boolean
  secondaryInSplit: boolean
  otherEmpty: boolean
  mainEmpty: boolean
  pipPresentationReduced: boolean
  otherRole: SourceRole
  framing: boolean
  cameraOverlayActive: boolean
  windows: boolean
}): boolean {
  if (input.windows) return false
  if (input.secondaryPopoutOpen) return true
  if (input.showPreview || input.secondaryInSplit || input.otherEmpty) return false
  if (input.otherRole === 'commentary' && input.framing) return true
  return (!input.pipPresentationReduced && !input.mainEmpty)
    || (input.otherRole === 'commentary' && input.cameraOverlayActive)
}

export function Studio({ windowMode = 'single' }: { windowMode?: WindowMode } = {}): React.ReactNode {
  const session = useSession()
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  const pluginDockGuardRef = useRef<{ isBusy: () => boolean; closeOpenPanels: () => boolean }>({
    isBusy: () => false,
    closeOpenPanels: () => true,
  })
  const feedbackFocusRef = useRef(0)
  const splitWindow = windowMode === 'split'
  const handleSourceAttaching = useCallback(() => {
    if (splitWindow) void apiClient.feature('presentPlayerWindow', undefined)
  }, [splitWindow])
  const openSettingsTarget = useCallback((target: SettingsTarget) => {
    if (pluginDockGuardRef.current.isBusy() || !pluginDockGuardRef.current.closeOpenPanels()) {
      session.notice('info', '正在执行插件或赠礼操作，请等待结果返回后再打开设置')
      return
    }
    setSettingsAt(target)
  }, [session])
  const openFeedback = useCallback((trigger?: FeedbackTrigger) => {
    openSettingsTarget({
      section: 'general',
      general: 'about',
      focusFeedback: ++feedbackFocusRef.current,
      feedbackTrigger: trigger ?? null,
    })
  }, [openSettingsTarget])
  const guardedSetSettingsAt = useCallback<React.Dispatch<React.SetStateAction<SettingsTarget | null>>>((next) => {
    if (typeof next !== 'function') {
      if (next !== null) {
        openSettingsTarget(next)
        return
      }
      setSettingsAt(null)
      return
    }
    setSettingsAt((current) => {
      const resolved = next(current)
      if (resolved !== null && pluginDockGuardRef.current.isBusy()) return current
      return resolved
    })
  }, [openSettingsTarget])
  return (
    <FeedbackEntryProvider onOpenFeedback={openFeedback}>
      <SourceLoaderProvider onOpenSettings={openSettingsTarget} onSourceAttaching={splitWindow ? handleSourceAttaching : undefined}>
        <DanmakuLaunchProvider>
          <ComposerProvider>
            <PlatformComposerProvider>
              <HuyaComposerProvider>
                <DouyinComposerProvider>
                  <StudioView
                    settingsAt={settingsAt}
                    setSettingsAt={guardedSetSettingsAt}
                    pluginDockGuardRef={pluginDockGuardRef}
                    windowMode={windowMode}
                  />
                </DouyinComposerProvider>
              </HuyaComposerProvider>
            </PlatformComposerProvider>
          </ComposerProvider>
        </DanmakuLaunchProvider>
      </SourceLoaderProvider>
    </FeedbackEntryProvider>
  )
}

function StudioView({ settingsAt, setSettingsAt, pluginDockGuardRef, windowMode }: {
  settingsAt: SettingsTarget | null
  setSettingsAt: React.Dispatch<React.SetStateAction<SettingsTarget | null>>
  pluginDockGuardRef: React.MutableRefObject<{ isBusy: () => boolean; closeOpenPanels: () => boolean }>
  windowMode: WindowMode
}): React.ReactNode {
  const splitWindow = windowMode === 'split'
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const perfMode = snapshot.settings.performanceMode
  useEffect(() => {
    if (typeof document === 'undefined') return
    if (perfMode) document.documentElement.dataset.perfMode = 'on'
    else delete document.documentElement.dataset.perfMode
    return () => { delete document.documentElement.dataset.perfMode }
  }, [perfMode])
  const platformRooms = usePlatformRoomActivities()
  const officialRestricted = snapshot.media.official.status === 'ready'
    && (snapshot.media.official.descriptor?.platform === 'youtube' || snapshot.media.official.descriptor?.platform === 'twitch')
  const commentaryRestricted = snapshot.media.commentary.status === 'ready'
    && (snapshot.media.commentary.descriptor?.platform === 'youtube' || snapshot.media.commentary.descriptor?.platform === 'twitch')
  const restrictedChatSources = useMemo<SourceRole[]>(() => {
    const roles: SourceRole[] = []
    if (officialRestricted) roles.push('official')
    if (commentaryRestricted) roles.push('commentary')
    return roles
  }, [officialRestricted, commentaryRestricted])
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
  const [intakeTemporarilyHidden, setIntakeTemporarilyHidden] = useState(false)
  const [favorites, setFavorites] = useState(false)
  const [searchTarget, setSearchTarget] = useState<LiveSearchTarget | undefined>(undefined)
  const searchOpen = searchTarget !== undefined
  const [browserImportOpen, setBrowserImportOpen] = useState(false)
  const [tuning, setTuning] = useState(false)
  const [dockCustomizing, setDockCustomizing] = useState(false)
  const [giftPanelOpen, setGiftPanelOpen] = useState(false)
  const [giftProviderTick, setGiftProviderTick] = useState(0)
  const { giftProviders, giftExtensions } = usePluginHost()
  const giftSession = useGiftSession()
  const giftBusy = giftSession.activeOperation?.status === 'running'
  const giftHasReceipt = giftSession.unacknowledgedReceipt
  // The gear reopens 设置 where it was left; links that name a section go there.
  const openSettings = useCallback((section?: SettingsSection, account?: SettingsTarget['account'], accountSubTab?: string) => {
    setSettingsAt({
      section: section ?? remembered<SettingsSection>('settings:section') ?? 'general',
      ...(account ? { account } : {}),
      ...(accountSubTab ? { accountSubTab } : {}),
    })
  }, [setSettingsAt])
  const openPluginOrGiftSettings = useCallback((section?: string, target?: PluginSettingsOpenTarget) => {
    const nextSection = (section as SettingsSection | undefined) ?? remembered<SettingsSection>('settings:section') ?? 'general'
    setSettingsAt({
      section: nextSection,
      ...(target?.account ? { account: target.account as SettingsTarget['account'] } : {}),
      ...(target?.subTab ? { accountSubTab: target.subTab } : {}),
      ...(target?.pluginId ? { pluginId: target.pluginId } : {}),
      ...(target?.pluginSubTab ? { pluginSubTab: target.pluginSubTab } : {}),
      ...(target?.general ? { general: target.general as SettingsTarget['general'] } : {}),
      ...(target?.focusGroup ? { focusGroup: target.focusGroup } : {}),
    })
  }, [setSettingsAt])
  const hiddenDockIds = useMemo(
    () => new Set(snapshot.settings.dockLayout.hidden),
    [snapshot.settings.dockLayout.hidden],
  )
  const playerPluginContext = useMemo(() => ({
    chatRoom: chatRoom ?? null,
    douyuRoom,
    danmakuConnected: snapshot.danmaku.connected,
  }), [chatRoom, douyuRoom, snapshot.danmaku.connected])
  useEffect(() => {
    if (giftProviders.length === 0) return
    let alive = true
    const unsubs: Array<() => void> = []
    for (const entry of giftProviders) {
      if (entry.contribution.subscribe) {
        try {
          unsubs.push(entry.contribution.subscribe(() => {
            if (alive) setGiftProviderTick(tick => tick + 1)
          }))
        } catch { /* Isolate provider errors. */ }
      }
      const meta = {
        providerKey: entry.key,
        platform: entry.contribution.platform,
        platformLabel: entry.contribution.label,
      }
      if (entry.contribution.subscribeOperation) {
        try {
          unsubs.push(entry.contribution.subscribeOperation((state) => {
            if (alive) giftSessionStore.applyBackendState(meta, state)
          }))
        } catch { /* Isolate provider errors. */ }
      }
      // Skip cold-boot operation polling when the plugin backend is dormant (`idle`) or `faulted`:
      // a non-running worker cannot own an in-flight gift operation, and invoking RPC would
      // prematurely wake lazy platform plugins on app startup.
      const pluginSummary = pluginHost.getSnapshot().runtime.plugins.find(p => p.id === entry.pluginId)
      const backendDormantOrFaulted = Boolean(
        pluginSummary?.hasBackend
        && (pluginSummary.hostState === 'idle' || pluginSummary.hostState === 'faulted'),
      )
      if (entry.contribution.getOperationState && !backendDormantOrFaulted) {
        void Promise.resolve(entry.contribution.getOperationState()).then((state) => {
          if (alive && state) giftSessionStore.applyBackendState(meta, state)
        }).catch(() => {})
      }
    }
    return () => {
      alive = false
      for (const off of unsubs) {
        try { off() } catch { /* ignore */ }
      }
    }
  }, [giftProviders])
  const activeGiftBinding = useMemo(() => {
    for (const entry of giftProviders) {
      try {
        const target = entry.contribution.resolveContext(playerPluginContext)
        if (target) return { provider: entry, target }
      } catch { /* Isolate provider errors. */ }
    }
    return null
  }, [giftProviders, playerPluginContext, giftProviderTick])
  const retainedGiftProviderRef = useRef<RegisteredGiftProvider | null>(null)
  const activeOpProvider = (giftBusy || giftHasReceipt) && giftSession.activeOperation
    ? giftProviders.find(p => p.key === giftSession.activeOperation?.providerKey)
      ?? (retainedGiftProviderRef.current?.key === giftSession.activeOperation.providerKey ? retainedGiftProviderRef.current : null)
    : null
  const mountedGiftProvider = activeOpProvider ?? activeGiftBinding?.provider ?? retainedGiftProviderRef.current
  if (activeOpProvider) {
    retainedGiftProviderRef.current = activeOpProvider
  } else if (activeGiftBinding && !giftBusy && !giftHasReceipt) {
    retainedGiftProviderRef.current = activeGiftBinding.provider
  } else if (!giftBusy && !giftHasReceipt && !giftPanelOpen) {
    retainedGiftProviderRef.current = null
  }
  const giftDockHidden = hiddenDockIds.has('builtin:gift')
  const giftPanelVisible = Boolean(
    giftPanelOpen
    && mountedGiftProvider
    && ((activeGiftBinding !== null && !giftDockHidden) || giftBusy || giftHasReceipt),
  )
  useEffect(() => {
    if (giftPanelOpen && !giftPanelVisible) {
      setGiftPanelOpen(false)
    }
  }, [giftPanelOpen, giftPanelVisible])
  const pluginDockSlots = usePlayerDockSlots({
    player: playerPluginContext,
    hiddenDockIds,
    onBeforeOpenPanel: () => {
      if (giftSessionStore.isBusy()) {
        session.notice('info', '正在赠送礼物，请等待结果返回后再切换面板')
        return false
      }
      setTuning(false)
      setDockCustomizing(false)
      giftSessionStore.dismissReceipt()
      setGiftPanelOpen(false)
      return true
    },
    openSettings: openPluginOrGiftSettings,
    notify: (kind, text) => { session.notice(kind, text) },
  })
  const excludedDockBuiltins = useMemo(
    () => (giftProviders.length > 0 ? undefined : new Set<BuiltinDockItemId>(['builtin:gift'])),
    [giftProviders.length],
  )
  const resolvedDockItems = useMemo(
    () => resolveDockItems(snapshot.settings.dockLayout, pluginDockSlots.descriptors, { excludeBuiltins: excludedDockBuiltins }),
    [snapshot.settings.dockLayout, pluginDockSlots.descriptors, excludedDockBuiltins],
  )
  const isAnyFloatingBusy = useCallback(
    () => pluginDockSlots.isAnyBusy() || giftSessionStore.isBusy(),
    [pluginDockSlots],
  )
  const closeAllFloatingPanels = useCallback((): boolean => {
    if (isAnyFloatingBusy()) return false
    if (!pluginDockSlots.closeOpenPanels()) return false
    giftSessionStore.dismissReceipt()
    setGiftPanelOpen(false)
    return true
  }, [isAnyFloatingBusy, pluginDockSlots])
  pluginDockGuardRef.current = {
    isBusy: isAnyFloatingBusy,
    closeOpenPanels: closeAllFloatingPanels,
  }
  const pluginDockOpen = pluginDockSlots.isAnyOpen() || giftPanelVisible
  useLayoutEffect(() => {
    if (settingsAt !== null) {
      setDockCustomizing(false)
      if (!isAnyFloatingBusy() && pluginDockOpen) {
        closeAllFloatingPanels()
      }
    }
  }, [settingsAt, pluginDockOpen, isAnyFloatingBusy, closeAllFloatingPanels])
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
  const addStreamBtnRef = useRef<HTMLButtonElement | null>(null)
  const extraPendingSearchSlotRef = useRef<() => boolean>(() => false)
  const mainLoadClaimRef = useRef(false)
  const [statsHudOpen, setStatsHudOpen] = useState(false)
  // 赛程 opens over 添加直播间 or the player and closes back to whichever is behind it.
  const [scheduleFrom, setScheduleFrom] = useState<'intake' | 'source' | null>(null)
  const scheduleOpen = scheduleFrom !== null
  const openRecords = useCallback((tab: RecordsTab, uid?: string) => {
    setSettingsAt({ section: 'records', records: { tab, uid } })
  }, [setSettingsAt])
  const loader = useSourceLoader()
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const isMainEmptyLive = useCallback((): boolean => {
    if (mainLoadClaimRef.current) return false
    const role = session.snapshot.mainRole
    const load = loaderRef.current.state[role]
    return session.snapshot.media[role].status === 'empty'
      && !load.busy
      && !load.loggingIn
      && !load.updatingTool
      && load.login === null
      && load.problem === null
  }, [session])
  const loadIntoMainRole = useCallback(async (
    input: string,
    roomPlatform?: RoomPlatform,
    direct?: DirectStreamOptions,
  ): Promise<{ ok: true } | { ok: false; message: string; detail?: unknown }> => {
    mainLoadClaimRef.current = true
    try {
      const role = session.snapshot.mainRole
      const ok = await loaderRef.current.loadInput(role, input, roomPlatform, direct)
      if (ok) return { ok: true }
      const problem = loaderRef.current.state[role].problem
      return {
        ok: false,
        message: problem?.message || '主画面载入失败，请检查开播状态、代理或登录信息后重试',
        detail: problem?.detail ?? problem ?? undefined,
      }
    } finally {
      mainLoadClaimRef.current = false
    }
  }, [session])
  const primaryStreamFallback = useMemo(() => ({
    isMainEmpty: isMainEmptyLive,
    loadIntoMain: loadIntoMainRole,
  }), [isMainEmptyLive, loadIntoMainRole])
  const composer = useComposer()
  const platformComposer = usePlatformComposer()
  const huyaComposer = useHuyaComposer()
  const douyinComposer = useDouyinComposer()
  const [quickDanmakuOpen, setQuickDanmakuOpen] = useState(false)
  const [quickDanmakuFocusToken, setQuickDanmakuFocusToken] = useState(0)
  const openQuickDanmaku = useCallback(() => {
    setQuickDanmakuOpen(true)
    setQuickDanmakuFocusToken((count) => count + 1)
  }, [])
  usePlaybackHeartbeat()
  const theater = useRef<HTMLDivElement | null>(null)
  const topbar = useRef<HTMLElement | null>(null)
  const topbarCollapse = useRef<HTMLButtonElement | null>(null)
  const topbarExpand = useRef<HTMLButtonElement | null>(null)
  const [topbarCollapsed, setTopbarCollapsed] = useState<boolean>(loadTopbarCollapsed)
  const [topbarExpandFocused, setTopbarExpandFocused] = useState(false)
  const primary = useRef<HTMLDivElement | null>(null)
  const dock = useRef<HTMLElement | null>(null)
  const drawerExpand = useRef<HTMLButtonElement | null>(null)
  const [drawerExpandY, setDrawerExpandY] = useState<number>(loadDrawerExpandY)
  const [draggingDrawerExpand, setDraggingDrawerExpand] = useState(false)
  const drawerExpandDragRef = useRef<{
    pointerId: number
    startY: number
    startCenterPx: number
    containerHeight: number
    minCenterPx: number
    maxCenterPx: number
    moved: boolean
    latestRatio: number
  } | null>(null)
  const suppressExpandClickRef = useRef(false)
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
      if (
        (event as ToggleEvent).newState === 'closed'
        && !topbar.current?.matches(':hover')
        && !topbarExpand.current?.matches(':hover')
        && !dock.current?.matches(':hover')
        && !drawerExpand.current?.matches(':hover')
        && !node.querySelector('.quick-say-tab:hover')
      ) {
        setOnChrome(false)
      }
    }
    node.addEventListener('toggle', syncHover, true)
    return () => node.removeEventListener('toggle', syncHover, true)
  }, [])

  const switchingQuality = snapshot.qualityBusy.official || snapshot.qualityBusy.commentary
  const hasPlayableStream = snapshot.media.official.status === 'ready' || snapshot.media.commentary.status === 'ready'
  const empty = snapshot.media.official.status === 'empty' && snapshot.media.commentary.status === 'empty'
  const intakeBlocking = intake && !intakeTemporarilyHidden
  const upperModalOpen = embeddedLogin !== null || browserImportOpen || favorites || searchOpen || scheduleOpen || settingsAt !== null || framing || addingStream

  const openIntakeForTour = useCallback(() => {
    setIntake(true)
    setIntakeTemporarilyHidden(false)
  }, [])
  const restoreIntakeAfterTour = useCallback((keepOpen: boolean) => {
    setIntakeTemporarilyHidden(false)
    if (!keepOpen) setIntake(false)
  }, [])
  const closeScheduleForTour = useCallback(() => {
    setScheduleFrom(null)
  }, [])
  const closeCameraFramingForTour = useCallback(() => {
    setFraming(false)
  }, [])
  const openStartWindowAsync = useCallback(async (): Promise<boolean> => {
    if (!splitWindow) return false
    try {
      const result = await apiClient.feature('openStartMenu', undefined)
      return result.ok
    } catch {
      return false
    }
  }, [splitWindow])

  const onboarding = useOnboarding({
    surface: splitWindow ? 'split-player' : 'single',
    intakeVisible: intake,
    hasPlayableStream,
    playerEmpty: empty,
    officialPopulated: snapshot.media.official.status !== 'empty' || loader.state.official.busy,
    cameraAvailable: camera.available,
    cameraConfigured: camera.config !== null,
    openIntakeForTour,
    setIntakeTemporarilyHidden,
    restoreIntakeAfterTour,
    closeScheduleForTour,
    closeCameraFramingForTour,
    openStartWindow: openStartWindowAsync,
  })
  const tourPaused = embeddedLogin !== null || browserImportOpen || favorites || searchOpen || settingsAt !== null || addingStream || pluginDockOpen
    || (scheduleOpen && onboarding.step?.dialogLabel !== '赛程')
    || (framing && onboarding.step?.dialogLabel !== '摄像头小窗')

  const topbarCollapsedView = topbarCollapsed && !onboarding.forceChromeVisible
  const topbarHidden = intakeBlocking || topbarCollapsedView
  useEffect(() => {
    if (!topbarCollapsedView || intakeBlocking) setTopbarExpandFocused(false)
  }, [topbarCollapsedView, intakeBlocking])
  const handleCollapseTopbar = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const fromKeyboard = event.detail === 0
    setAddingStream(false)
    const topNode = topbar.current
    if (topNode) {
      try {
        for (const openPop of topNode.querySelectorAll<HTMLElement>('[popover]:popover-open')) {
          try { openPop.hidePopover() } catch { /* ignore */ }
        }
      } catch { /* ignore in environments without :popover-open */ }
    }
    setTopbarCollapsed(true)
    saveTopbarCollapsed(true)
    setOnChrome(false)
    if (fromKeyboard) {
      requestAnimationFrame(() => topbarExpand.current?.focus({ preventScroll: true }))
    }
  }, [])
  const handleExpandTopbar = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const fromKeyboard = event.detail === 0
    setTopbarCollapsed(false)
    saveTopbarCollapsed(false)
    setTopbarExpandFocused(false)
    setOnChrome(false)
    if (fromKeyboard) {
      requestAnimationFrame(() => topbarCollapse.current?.focus({ preventScroll: true }))
    }
  }, [])

  const overlayOpen = embeddedLogin !== null || browserImportOpen || intakeBlocking || favorites || searchOpen || scheduleOpen || settingsAt !== null || framing || tuning || dockCustomizing || pluginDockOpen || addingStream || onboarding.active
  const busyChrome = empty || draggingDrawerExpand || favorites || searchOpen || browserImportOpen || intakeBlocking || tuning || dockCustomizing || pluginDockOpen || settingsAt !== null || addingStream || scheduleOpen || onChrome || topbarExpandFocused || switchingQuality || embeddedLogin !== null || onboarding.forceChromeVisible
  const autoSyncRunning = snapshot.autoSync.phase !== 'idle' && snapshot.autoSync.phase !== 'done' && snapshot.autoSync.phase !== 'failed'
  const alignWorking = autoSyncRunning || session.offsetBusy || snapshot.manualNudging || snapshot.liveSyncingForAlign
  const chrome = useOverlayVisibility(3200, !snapshot.playing || busyChrome, alignWorking)
  const isSilentAlignKey = (event: React.KeyboardEvent<HTMLElement>): boolean => {
    if (!snapshot.settings.shortcutsEnabled || overlayOpen || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false
    if (event.nativeEvent.isComposing || event.keyCode === 229 || hasOpenOverlay() || isInteractiveControlActivation(event.nativeEvent)) return false
    const target = event.target
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"]')) return false
    return shortcutActionFor(snapshot.settings.shortcuts, event.code) === 'autoAlign'
  }
  // The drawer holds the room's chat; once any stream is loaded the right-edge expand tab also lets viewers attach a danmaku room manually.
  const hasRoom = snapshot.danmaku.connected || snapshot.danmaku.room !== null || platformRooms.hasBilibili || restrictedChatSources.length > 0
  const quickDanmakuPlatform = quickDanmakuPlatformForRoom(snapshot.danmaku.room)
  const [manualChatDrawer, setManualChatDrawer] = useState(false)
  useEffect(() => {
    if (empty && !hasRoom) setManualChatDrawer(false)
  }, [empty, hasRoom])
  const hasSidebar = hasRoom || !empty
  const dockChatBackRef = useRef<() => void>(() => {})
  const chatPopout = useChatPopout({
    roomName: loader.roomName,
    onDockBack: () => dockChatBackRef.current(),
  })
  const openChatPopout = useCallback(() => {
    const opened = chatPopout.openPopout()
    if (!opened) {
      session.notice('warn', '无法弹出弹幕独立悬浮窗，请重试')
    }
  }, [chatPopout, session])
  // Never reveal the chat drawer while 添加直播间 is covering the stage or while popped out to its own window.
  // Entering fullscreen temporarily collapses the sidebar so 16:9 video fills the screen without black bars,
  // preserving the persisted `sidebarVisible` preference unless the user manually toggles it during fullscreen.
  const [fullscreenSidebarCollapsed, setFullscreenSidebarCollapsed] = useState(false)
  const prevFullscreenRef = useRef(fullscreen.active)
  useLayoutEffect(() => {
    const wasFullscreen = prevFullscreenRef.current
    prevFullscreenRef.current = fullscreen.active
    if (!wasFullscreen && fullscreen.active) {
      if (session.settings.sidebarVisible) setFullscreenSidebarCollapsed(true)
    } else if (wasFullscreen && !fullscreen.active) {
      setFullscreenSidebarCollapsed(false)
    }
  }, [fullscreen.active, session])
  const effectiveSidebarVisible = snapshot.settings.sidebarVisible && !fullscreenSidebarCollapsed
  const chatOpen = effectiveSidebarVisible && (hasRoom || manualChatDrawer) && !intakeBlocking && !chatPopout.open
  const showQuickDanmaku = !chatOpen && !chatPopout.open && !intakeBlocking && quickDanmakuPlatform !== null
  useEffect(() => {
    if (!showQuickDanmaku || upperModalOpen) setQuickDanmakuOpen(false)
  }, [showQuickDanmaku, upperModalOpen])
  // Keep ChatDrawer mounted during the slide-right close transition so the panel retracts smoothly without reflowing or blanking.
  const [drawerClosing, setDrawerClosing] = useState(false)
  const [drawerAnimating, setDrawerAnimating] = useState(false)
  const lastChatOpenRef = useRef(chatOpen)
  const chatOpenChanged = lastChatOpenRef.current !== chatOpen && hasSidebar && !intakeBlocking
  const justClosedChat = lastChatOpenRef.current && !chatOpen && hasSidebar && !intakeBlocking && !chatPopout.open
  const drawerRetracting = !chatOpen && !chatPopout.open && (drawerClosing || justClosedChat)
  const drawerMounted = (chatOpen || drawerRetracting) && !chatPopout.open
  const drawerInMotion = (drawerAnimating || chatOpenChanged) && !intakeBlocking
  const setChat = useCallback((open: boolean) => {
    setFullscreenSidebarCollapsed(false)
    if (hasSidebar && !intakeBlocking && open !== chatOpen) {
      setDrawerAnimating(true)
      setDrawerClosing(!open)
    }
    session.updateSettings({ sidebarVisible: open })
  }, [chatOpen, hasSidebar, intakeBlocking, session])
  const closeChatDrawer = useCallback(() => {
    setManualChatDrawer(false)
    setChat(false)
  }, [setChat])
  const handleDisconnectChatRoom = useCallback(() => {
    setManualChatDrawer(true)
  }, [])
  dockChatBackRef.current = () => {
    setManualChatDrawer(true)
    setChat(true)
  }
  useEffect(() => {
    lastChatOpenRef.current = chatOpen
    if (!hasSidebar || intakeBlocking) {
      setDrawerClosing(false)
      setDrawerAnimating(false)
      return
    }
    if (chatOpen) {
      setDrawerClosing(false)
      if (chatOpenChanged) setDrawerAnimating(true)
      return
    }
    if (justClosedChat) {
      setDrawerClosing(true)
      setDrawerAnimating(true)
    }
  }, [chatOpen, chatOpenChanged, hasSidebar, intakeBlocking, justClosedChat])
  useEffect(() => {
    if (!drawerClosing && !drawerAnimating) return
    const timer = window.setTimeout(() => {
      setDrawerClosing(false)
      setDrawerAnimating(false)
    }, 280)
    return () => window.clearTimeout(timer)
  }, [drawerAnimating, drawerClosing])

  const mainRole = snapshot.mainRole
  const otherRole: SourceRole = mainRole === 'official' ? 'commentary' : 'official'
  const bothLoaded = snapshot.media.official.status !== 'empty' && snapshot.media.commentary.status !== 'empty'
  const swapIconRef = useRef<HTMLSpanElement | null>(null)
  const swapAnimRef = useRef<Animation | null>(null)
  const prevSwapStateRef = useRef({ mainRole, bothLoaded })

  useLayoutEffect(() => {
    const prev = prevSwapStateRef.current
    prevSwapStateRef.current = { mainRole, bothLoaded }
    if (prev.mainRole === mainRole || !bothLoaded || !prev.bothLoaded) return
    const node = swapIconRef.current
    if (!node || !canAnimateElement(node)) return
    swapAnimRef.current?.cancel()
    const angle = mainRole === 'commentary' ? 180 : -180
    swapAnimRef.current = node.animate(
      [
        { transform: 'rotate(0deg) scale(0.92)' },
        { transform: `rotate(${angle}deg) scale(1)` },
      ],
      { duration: 280, easing: EASE_SPRING },
    )
    const active = swapAnimRef.current
    const clear = (): void => { if (swapAnimRef.current === active) swapAnimRef.current = null }
    active.onfinish = clear
    active.oncancel = clear
  }, [mainRole, bothLoaded])

  useEffect(() => () => { swapAnimRef.current?.cancel() }, [])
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
  const recordingCameraRef = useRef({
    visible: false,
    config: camera.config,
    safeInsets: chromeInsets,
  })
  recordingCameraRef.current = {
    visible: showCameraOverlay && Boolean(camera.config?.enabled),
    config: camera.config,
    safeInsets: chromeInsets,
  }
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
  const [secondaryInSplit, setSecondaryInSplit] = useState(false)
  const secondaryInSplitRef = useRef(secondaryInSplit)
  secondaryInSplitRef.current = secondaryInSplit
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
  const secondaryPopoutOpenRef = useRef(secondaryPopout.open)
  secondaryPopoutOpenRef.current = secondaryPopout.open
  const shouldSuppressPipExitGhost = useCallback(() => secondaryPopoutOpenRef.current || secondaryInSplitRef.current, [])
  const openSecondaryPopout = useCallback(() => {
    const opened = secondaryPopout.openPopout()
    if (!opened) {
      session.notice('warn', '无法弹出副画面独立窗口，请重试')
      return
    }
    setSecondaryInSplit(false)
  }, [secondaryPopout, session])
  const setSecondarySplitEnabled = useCallback((enabled: boolean) => {
    if (enabled) {
      if (secondaryPopoutOpenRef.current) {
        secondaryPopout.closePopout({ suppressDockBack: true })
      }
      setSecondaryInSplit(true)
    } else {
      setSecondaryInSplit(false)
    }
  }, [secondaryPopout])
  const dockSecondaryToPreview = useCallback(() => {
    setSecondaryInSplit(false)
    handleShowPreview()
  }, [handleShowPreview])
  const resetPreviewWindow = useCallback(() => {
    if (secondaryPopout.open) secondaryPopout.closePopout()
    setSecondaryInSplit(false)
    clearPreviewWindow()
    setPreviewPlaced(false)
    setPreviewResetToken((token) => token + 1)
    setPreviewHidden(false)
    updateQuickSwitchSync((current) => current.previewDismissedDuringSwitch
      ? { ...current, previewDismissedDuringSwitch: false }
      : current)
  }, [secondaryPopout, updateQuickSwitchSync])
  const secondaryAvailable = snapshot.media[otherRole].status !== 'empty' || loader.state[otherRole].busy
  useEffect(() => {
    if (!secondaryAvailable && secondaryInSplit) setSecondaryInSplit(false)
  }, [secondaryAvailable, secondaryInSplit])
  const showPreview = snapshot.media[otherRole].status !== 'empty'
    && !secondaryPopout.open
    && !secondaryInSplit
    && (quickSwitchControlsOfficialPreview ? !quickSwitch.previewDismissedDuringSwitch : !previewHidden)
  const windows = isWindows()
  // On Windows, mirror the in-stage secondary preview onto a 2D canvas while keeping its `<video>`
  // in `.pip-parked` so Chromium Viz only sees one active composited video frame sink and never
  // engages dual-video half-refresh throttling on scrolling danmaku.
  const previewMirrorCanvas = windows
  const keepParkedVideoLive = shouldKeepParkedVideoLive({
    secondaryPopoutOpen: secondaryPopout.open,
    showPreview,
    secondaryInSplit,
    otherEmpty: otherMedia.status === 'empty',
    mainEmpty: mainMedia.status === 'empty',
    pipPresentationReduced: snapshot.pipPresentationReduced,
    otherRole,
    framing,
    cameraOverlayActive: showCameraOverlay && Boolean(camera.config?.enabled),
    windows,
  })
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
    setCommercialDismissed(false)
  }, [mainRole, mainMedia.descriptor?.url])
  useEffect(() => {
    if (!mainCommercialBreak) setCommercialDismissed(false)
  }, [mainCommercialBreak])

  const huyaFallbackPrompt = snapshot.huyaFallbackPrompt
  const huyaFallbackBusy = huyaFallbackPrompt
    ? (loader.state[huyaFallbackPrompt.role].busy || snapshot.qualityBusy[huyaFallbackPrompt.role])
    : false
  const playbackRecovery = snapshot.playbackRecovery
  const playbackRecoveryBusy = session.autoSync.isRunning || session.offsetBusy || snapshot.liveSyncingForAlign
  const playbackRecoveryReady = snapshot.autoSync.ready

  const persistentNotices = useMemo<PersistentNotice[]>(() => {
    const items: PersistentNotice[] = []
    if (quickSwitchPrompt) {
      items.push({
        id: 'quick-switch-recovery',
        kind: 'info',
        accent: 'ok',
        role: 'status',
        ariaLabel: '官方画面恢复提示',
        text: quickSwitchPrompt.text,
        dismissLabel: '关闭官方画面恢复提示',
        onDismiss: handleQuickSwitchDismiss,
        actions: [
          {
            label: quickSwitchPrompt.primaryLabel,
            tone: 'solid',
            onClick: () => handleQuickSwitchReturn(quickSwitch.token),
          },
          {
            label: quickSwitchPrompt.dismissLabel,
            tone: 'quiet',
            onClick: handleQuickSwitchDismiss,
          },
        ],
      })
    }
    const huyaNotice = buildHuyaFallbackNotice(huyaFallbackPrompt, {
      busy: huyaFallbackBusy,
      onAccept: () => {
        if (!huyaFallbackPrompt) return
        session.acceptHuyaFallbackPrompt()
        void loaderRef.current.loadInput(huyaFallbackPrompt.role, huyaFallbackPrompt.url, 'huya')
      },
      onDismiss: () => session.dismissHuyaFallbackPrompt(),
    })
    if (huyaNotice) items.push(huyaNotice)
    const recoveryNotice = buildPlaybackRecoveryNotice(playbackRecovery, {
      busy: playbackRecoveryBusy,
      ready: playbackRecoveryReady,
      onAutoAlign: () => startAutoAlign(session),
      onSyncLiveAndAlign: () => { void session.syncLiveAndAlign() },
      onDismiss: () => session.dismissPlaybackRecovery(),
    })
    if (recoveryNotice) items.push(recoveryNotice)
    if (mainCommercialBreak && !commercialDismissed) {
      items.push({
        id: 'commercial-break',
        kind: 'warn',
        text: TWITCH_COMMERCIAL_BREAK_NOTICE,
        dismissLabel: '关闭广告提示',
        onDismiss: () => setCommercialDismissed(true),
      })
    }
    if (fullscreen.error) {
      items.push({
        id: 'fullscreen-error',
        kind: 'error',
        role: 'alert',
        text: fullscreen.error,
        detail: fullscreen.errorDetail ?? fullscreen.error,
        dismissLabel: '关闭全屏错误提示',
        onDismiss: fullscreen.clearError,
      })
    }
    return items
  }, [
    quickSwitchPrompt,
    quickSwitch.token,
    handleQuickSwitchReturn,
    handleQuickSwitchDismiss,
    huyaFallbackPrompt,
    huyaFallbackBusy,
    playbackRecovery,
    playbackRecoveryBusy,
    playbackRecoveryReady,
    session,
    mainCommercialBreak,
    commercialDismissed,
    fullscreen.error,
    fullscreen.errorDetail,
    fullscreen.clearError,
  ])

  // Keep both `<video>` elements continuously connected across role swaps and PiP show/hide:
  // relocating directly via `MediaEngine.mount` (`moveBefore`/`appendChild`) never invokes `element.remove()`.
  const mainHostRef = useRef<HTMLDivElement | null>(null)
  const pipMountRef = useRef<HTMLDivElement | null>(null)
  const secondarySplitMountRef = useRef<HTMLDivElement | null>(null)
  const parkedHostRef = useRef<HTMLSpanElement | null>(null)
  const showPreviewRef = useRef<boolean>(showPreview)
  showPreviewRef.current = showPreview
  const previewMirrorCanvasRef = useRef<boolean>(previewMirrorCanvas)
  previewMirrorCanvasRef.current = previewMirrorCanvas
  const handlePipMount = useCallback((node: HTMLDivElement | null) => {
    const previous = pipMountRef.current
    pipMountRef.current = node
    if (node) {
      // Restore the secondary `<video>` immediately on React 19 StrictMode child ref replays,
      // where `ref(null)` -> `ref(node)` runs without re-triggering parent `useLayoutEffect`.
      if (showPreviewRef.current && !secondaryInSplitRef.current && !previewMirrorCanvasRef.current) {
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
  const handleSecondarySplitMount = useCallback((node: HTMLDivElement | null) => {
    const previous = secondarySplitMountRef.current
    secondarySplitMountRef.current = node
    if (node) {
      if (secondaryInSplitRef.current) {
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
    const secondaryHost = secondaryInSplit
      ? (secondarySplitMountRef.current ?? parkedHostRef.current)
      : showPreview && !previewMirrorCanvas
        ? (pipMountRef.current ?? parkedHostRef.current)
        : parkedHostRef.current
    if (mainHost) session.engine.mount(mainRole, mainHost)
    if (secondaryHost) session.engine.mount(otherRole, secondaryHost)
  }, [mainRole, otherRole, previewMirrorCanvas, secondaryInSplit, showPreview, session])

  const secondarySplitConfig = useMemo<SecondarySplitConfig>(() => ({
    available: secondaryAvailable,
    inSplit: secondaryInSplit,
    role: otherRole,
    title: otherLabel,
    muted: snapshot.settings.muted[otherRole],
    volume: snapshot.settings.volume[otherRole],
    commercialBreak: otherCommercialBreak,
    statusBadge: previewStatusBadge,
    mountRef: handleSecondarySplitMount,
    onInSplitChange: setSecondarySplitEnabled,
    onSwapRoles: handleSwapRoles,
    onDockToPreview: dockSecondaryToPreview,
    onPopout: openSecondaryPopout,
    onMuteChange: (muted) => session.setMuted(otherRole, muted),
    onVolumeChange: (volume) => session.setVolume(otherRole, volume),
  }), [
    dockSecondaryToPreview,
    handleSecondarySplitMount,
    handleSwapRoles,
    openSecondaryPopout,
    otherCommercialBreak,
    otherLabel,
    otherRole,
    previewStatusBadge,
    secondaryAvailable,
    secondaryInSplit,
    session,
    setSecondarySplitEnabled,
    snapshot.settings.muted,
    snapshot.settings.volume,
  ])

  const syncedSceneBridge = useMemo<SyncedSceneBridge>(() => ({
    mainRole,
    official: {
      descriptor: snapshot.media.official.descriptor,
      muted: snapshot.settings.muted.official,
      volume: snapshot.settings.volume.official,
    },
    commentary: {
      descriptor: snapshot.media.commentary.descriptor,
      muted: snapshot.settings.muted.commentary,
      volume: snapshot.settings.volume.commentary,
    },
    getCurrentDescriptor: (role) => session.snapshot.media[role].descriptor,
    getCurrentMainRole: () => session.snapshot.mainRole,
    supersedeRole: (role) => { loaderRef.current.supersedeLoad?.(role) },
    unloadRole: (role) => {
      loaderRef.current.supersedeLoad?.(role)
      session.unloadSource(role)
    },
    loadRole: async (role, source) => {
      const roomPlatform = isRoomPlatform(source.platform) ? source.platform : undefined
      const direct = source.platform === 'direct' && source.customLabel && source.label
        ? { label: source.label }
        : undefined
      return loaderRef.current.loadInput(role, source.input, roomPlatform, direct)
    },
    swapRoles: handleSwapRoles,
    setRoleAudio: (role, audio) => {
      if (typeof audio.volume === 'number' && Number.isFinite(audio.volume)) {
        session.setVolume(role, audio.volume)
      }
      if (typeof audio.muted === 'boolean') {
        session.setMuted(role, audio.muted)
      }
    },
  }), [
    handleSwapRoles,
    mainRole,
    session,
    snapshot.media.commentary.descriptor,
    snapshot.media.official.descriptor,
    snapshot.settings.muted.commentary,
    snapshot.settings.muted.official,
    snapshot.settings.volume.commentary,
    snapshot.settings.volume.official,
  ])
  useEffect(() => () => {
    for (const role of SOURCE_ROLES) session.engine.mount(role, null)
  }, [session])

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

  const closeIntake = useCallback(() => {
    remember('studio:entered', true)
    setIntakeTemporarilyHidden(false)
    setIntake(false)
  }, [])
  const openStartMenu = useCallback(() => {
    if (splitWindow) void apiClient.feature('openStartMenu', undefined)
    else setIntake(true)
  }, [splitWindow])

  const mainPressStateRef = useRef<{
    startedOnMain: boolean
    suppressDblClick: boolean
    suppressedAt: number | null
    overlayDismissedOnPointerDown: boolean
    activePress: { pointerId: number; x: number; y: number } | null
  }>({
    startedOnMain: false,
    suppressDblClick: false,
    suppressedAt: null,
    overlayDismissedOnPointerDown: false,
    activePress: null,
  })
  const resetMainPressState = useCallback(() => {
    const state = mainPressStateRef.current
    state.startedOnMain = false
    state.suppressDblClick = false
    state.suppressedAt = null
    state.overlayDismissedOnPointerDown = false
    state.activePress = null
  }, [])
  useEffect(() => {
    window.addEventListener('blur', resetMainPressState)
    return () => window.removeEventListener('blur', resetMainPressState)
  }, [resetMainPressState])
  const isMainStageDblClickBlocked = useCallback((): boolean => (
    overlayOpen
    || hasOpenOverlay()
    || hasDismissibleQuickDanmaku(theater.current)
    || isStageDragging(theater.current, primary.current)
  ), [overlayOpen])
  const handleTheaterMouseDownCapture = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (event.button !== 0 || event.detail !== 1) return
    const target = event.target
    const mainNode = mainHostRef.current
    if (!mainNode || !(target instanceof Node) || !mainNode.contains(target)) {
      // Any first press on a sibling control/overlay (e.g. PreviewPip hide, CameraOverlay) invalidates main-stage double-click ownership.
      mainPressStateRef.current.startedOnMain = false
      mainPressStateRef.current.overlayDismissedOnPointerDown = false
      mainPressStateRef.current.activePress = null
    }
  }, [])
  const handleMainStagePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const state = mainPressStateRef.current
    const now = performance.now()
    if (isMainStageDblClickBlocked()) {
      // A first press that dismisses a popover/panel/quick-danmaku bar must not trigger fullscreen on double-click.
      state.overlayDismissedOnPointerDown = true
      state.startedOnMain = false
      state.suppressDblClick = true
      state.suppressedAt = now
      state.activePress = null
      return
    }
    state.overlayDismissedOnPointerDown = false
    state.activePress = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
  }, [isMainStageDblClickBlocked])
  const handleMainStagePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const state = mainPressStateRef.current
    const press = state.activePress
    if (!press || press.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > MAIN_STAGE_DBLCLICK_DRAG_PX) {
      state.suppressDblClick = true
      state.suppressedAt = performance.now()
      state.startedOnMain = false
      state.activePress = null
    }
  }, [])
  const clearMainStageActivePress = useCallback((pointerId?: number) => {
    const state = mainPressStateRef.current
    if (!state.activePress) return
    if (pointerId === undefined || state.activePress.pointerId === pointerId) {
      state.activePress = null
    }
  }, [])
  const handleMainStageMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const state = mainPressStateRef.current
    const now = performance.now()
    if (event.detail === 1) {
      if (state.overlayDismissedOnPointerDown) {
        state.overlayDismissedOnPointerDown = false
        state.startedOnMain = false
        state.suppressDblClick = true
        state.suppressedAt = now
        return
      }
      const blocked = isMainStageDblClickBlocked()
      state.suppressDblClick = blocked
      state.suppressedAt = blocked ? now : null
      state.startedOnMain = !blocked
      return
    }
    if (event.detail >= 2 && !state.startedOnMain) {
      // Suppress when the first click hit a floating overlay (e.g. camera/PiP) that unmounted before the second click.
      state.suppressDblClick = true
      state.suppressedAt = now
    }
  }, [isMainStageDblClickBlocked])
  const handleMainStageDoubleClick = useCallback((split: boolean, event: React.MouseEvent<HTMLDivElement>) => {
    const state = mainPressStateRef.current
    const now = performance.now()
    const suppressed = state.suppressDblClick
      && state.suppressedAt !== null
      && now - state.suppressedAt <= MAIN_STAGE_DBLCLICK_WINDOW_MS
    state.suppressDblClick = false
    state.suppressedAt = null
    state.startedOnMain = false
    state.overlayDismissedOnPointerDown = false
    state.activePress = null
    if (split || suppressed) return
    if (event.defaultPrevented || event.button !== 0) return
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const target = event.target
    if (target instanceof Element && target.closest(MAIN_STAGE_DBLCLICK_IGNORE_SELECTOR)) return
    if (isMainStageDblClickBlocked()) return
    fullscreen.toggle()
  }, [fullscreen, isMainStageDblClickBlocked])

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
        case 'toggleSidebar':
          if (event.repeat) break
          if (chatPopout.open) chatPopout.focusPopout()
          else if (chatOpen) closeChatDrawer()
          else if (hasSidebar) {
            setManualChatDrawer(true)
            setChat(true)
          } else {
            setChat(!effectiveSidebarVisible)
          }
          break
        case 'quickDanmaku':
          if (!event.repeat) {
            suppressedRepeatCodesRef.current.add(event.code)
            if (chatOpen) {
              if (quickDanmakuPlatform === 'douyu') composer.requestFocus()
              else if (quickDanmakuPlatform === 'bilibili') platformComposer?.requestFocus()
              else if (quickDanmakuPlatform === 'huya') huyaComposer?.requestFocus()
              else if (quickDanmakuPlatform === 'douyin') douyinComposer?.requestFocus()
            } else if (quickDanmakuPlatform) {
              openQuickDanmaku()
            } else {
              session.notice('info', '连接弹幕房间后可发送弹幕')
            }
          }
          break
        case 'openSearch':
          if (!event.repeat) {
            suppressedRepeatCodesRef.current.add(event.code)
            setSearchTarget(null)
          }
          break
        case 'toggleFullscreen':
          if (!event.repeat) fullscreen.toggle()
          break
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
  }, [chatOpen, chatPopout.focusPopout, chatPopout.open, closeChatDrawer, composer, douyinComposer, effectiveSidebarVisible, fullscreen, hasSidebar, huyaComposer, nudge, openQuickDanmaku, overlayOpen, platformComposer, quickDanmakuPlatform, revealChrome, session, setChat])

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
      data-chat-animating={drawerInMotion ? 'true' : undefined}
      data-intake={intakeBlocking ? 'open' : undefined}
      onTransitionEnd={(event) => {
        if (event.target === root.current && event.propertyName === 'grid-template-columns') {
          if (!chatOpen) setDrawerClosing(false)
          setDrawerAnimating(false)
        }
      }}
    >
      <BrowserLoginImportProvider onOpenChange={setBrowserImportOpen}>
        <DanmakuActionsProvider onOpenRecords={openRecords} getClipboardWindow={() => chatPopout.childWindow}>
        <main className="theater" ref={theater} data-chrome={chrome.visible ? 'on' : 'off'} {...chrome.handlers}
          onMouseDownCapture={handleTheaterMouseDownCapture}
          onPointerMove={(event) => {
            if (onChrome && !(event.target instanceof Element && event.target.closest('.topbar, .topbar-expand, .dock, .drawer-expand, .quick-say-tab'))) setOnChrome(false)
            chrome.handlers.onPointerMove()
          }}
          onKeyDown={(event) => {
            if (event.target instanceof Element && event.target.closest('.quick-say-panel')) return
            if (!isSilentAlignKey(event)) chrome.handlers.onKeyDown()
          }}>
          <header
            className="topbar"
            ref={topbar}
            data-collapsed={topbarCollapsedView ? 'true' : undefined}
            aria-hidden={topbarHidden || undefined}
            inert={topbarHidden}
            {...chromeHover}
          >
            <div className="topbar-sources">
              <button
                ref={topbarCollapse}
                type="button"
                className="icon-btn glass small"
                aria-label="收起顶部工具栏"
                title="收起顶部工具栏"
                onClick={handleCollapseTopbar}
              >
                <Icon name="collapseUp" />
              </button>
              {splitWindow && (
                <button type="button" className="icon-btn glass small" aria-label="开始菜单" title="开始菜单" onClick={openStartMenu}><Icon name="home" /></button>
              )}
              <button type="button" className="icon-btn glass small" data-keep-manual-popover="true" aria-label="收藏直播间" title="收藏直播间" onClick={() => setFavorites(true)}><Icon name="star" /></button>
              <button type="button" className="icon-btn glass small" data-keep-manual-popover="true" aria-label="CS2 赛程" title="CS2 赛程" onClick={() => setScheduleFrom('source')}><Icon name="trophy" /></button>
              <button
                type="button"
                className="icon-btn glass small"
                data-keep-manual-popover="true"
                aria-label="搜索直播间"
                title={shortcutTitle('搜索直播间', snapshot.settings.shortcuts.openSearch, snapshot.settings.shortcutsEnabled)}
                onClick={() => setSearchTarget(null)}
              >
                <Icon name="search" />
              </button>
              {(() => {
                const canSwapRoles = snapshot.media.official.status !== 'empty' && snapshot.media.commentary.status !== 'empty'
                const renderChip = (role: SourceRole) => (
                  <SourceChip
                    key={role}
                    role={role}
                    onOpenSearch={(pickedRole) => setSearchTarget(pickedRole)}
                    previewToggle={role === otherRole && snapshot.media[role].status !== 'empty'
                      ? {
                          visible: showPreview,
                          onChange: (visible) => {
                            if (visible && secondaryPopout.open) secondaryPopout.closePopout()
                            if (visible && secondaryInSplit) setSecondaryInSplit(false)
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
                          onDock: () => secondaryPopout.closePopout(),
                        }
                      : null}
                    splitControl={role === otherRole && secondaryAvailable
                      ? {
                          active: secondaryInSplit,
                          onToggle: (inSplit) => {
                            if (inSplit) setSecondarySplitEnabled(true)
                            else dockSecondaryToPreview()
                          },
                        }
                      : null}
                  />
                )
                return (
                  <>
                    <span className="topbar-chips" data-tour="source-chips" data-keep-manual-popover="true">
                      {renderChip('official')}
                      <button
                        type="button"
                        className="chip-swap"
                        aria-label="切换主副画面"
                        title={canSwapRoles ? '切换主副画面' : '载入两路画面后可切换主副画面'}
                        disabled={!canSwapRoles}
                        onClick={handleSwapRoles}
                      >
                        <span ref={swapIconRef} className="chip-swap-icon" aria-hidden="true">
                          <Icon name="swap" />
                        </span>
                      </button>
                      {renderChip('commentary')}
                    </span>
                    {secondaryPopout.open && (
                      <button
                        type="button"
                        className="icon-btn glass small is-active"
                        aria-label="收回独立小画面"
                        title="收回独立小画面"
                        onClick={() => secondaryPopout.closePopout()}
                      >
                        <Icon name="dockBack" />
                      </button>
                    )}
                  </>
                )
              })()}
              <button type="button" className="icon-btn glass small"
                ref={addStreamBtnRef}
                {...popoverTrigger(ADD_STREAM_POPOVER, addingStream, () => setAddingStream((open) => !open))}
                aria-label="同屏观看其他直播间" title="同屏观看其他直播间">
                <Icon name="plus" />
              </button>
              <PlaybackStatsToggle open={statsHudOpen} onToggle={() => setStatsHudOpen((open) => !open)} />
            </div>
            {/* With the chat open, 设置 lives in its header; without it, here. */}
            {!chatOpen && (
              <div className="topbar-tools" data-retracting={drawerRetracting || undefined}>
                {chatPopout.open && (
                  <button
                    type="button"
                    className="icon-btn glass is-active"
                    onClick={() => chatPopout.closePopout()}
                    aria-label="收回弹幕悬浮窗"
                    title="收回弹幕悬浮窗到主窗口"
                  >
                    <Icon name="dockBack" />
                  </button>
                )}
                <button type="button" className="icon-btn glass" data-tour="topbar-settings" onClick={() => openSettings()} aria-label="设置" title="设置">
                  <Icon name="gear" />
                </button>
              </div>
            )}
          </header>

          {topbarCollapsedView && !intakeBlocking && (
            <button
              ref={topbarExpand}
              type="button"
              className="topbar-expand"
              onClick={handleExpandTopbar}
              onFocus={() => setTopbarExpandFocused(true)}
              onBlur={() => setTopbarExpandFocused(false)}
              aria-label="展开顶部工具栏"
              title="展开顶部工具栏"
              {...chromeHover}
            >
              <Icon name="expandDown" />
            </button>
          )}

          {!chatOpen && !chatPopout.open && hasSidebar && !intakeBlocking && (
            <button
              ref={drawerExpand}
              type="button"
              className="drawer-expand"
              data-dragging={draggingDrawerExpand || undefined}
              style={{
                '--drawer-expand-y': `${(drawerExpandY * 100).toFixed(2)}%`,
                '--drawer-expand-min': `${Math.max(chromeInsets.top + 8, 64) + 28}px`,
                '--drawer-expand-max-bottom': `${Math.max(chromeInsets.bottom + 8, 96) + (showQuickDanmaku ? 92 : 28)}px`,
              } as React.CSSProperties}
              onPointerDown={(event) => {
                if (event.button !== 0) return
                const container = theater.current
                if (!container) return
                const containerRect = container.getBoundingClientRect()
                if (containerRect.height <= 0) return
                const btnRect = event.currentTarget.getBoundingClientRect()
                const half = (btnRect.height || 56) / 2
                const minCenterPx = Math.max(chromeInsets.top + 8, 64) + half
                const maxCenterPx = Math.max(minCenterPx, containerRect.height - Math.max(chromeInsets.bottom + 8, 96) - (showQuickDanmaku ? 64 : 0) - half)
                const startCenterPx = Math.min(maxCenterPx, Math.max(minCenterPx, btnRect.top + half - containerRect.top))
                drawerExpandDragRef.current = {
                  pointerId: event.pointerId,
                  startY: event.clientY,
                  startCenterPx,
                  containerHeight: containerRect.height,
                  minCenterPx,
                  maxCenterPx,
                  moved: false,
                  latestRatio: drawerExpandY,
                }
              }}
              onPointerMove={(event) => {
                const drag = drawerExpandDragRef.current
                if (!drag || drag.pointerId !== event.pointerId) return
                const dy = event.clientY - drag.startY
                if (!drag.moved) {
                  if (Math.abs(dy) < 5) return
                  drag.moved = true
                  setDraggingDrawerExpand(true)
                  try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
                }
                const nextCenterPx = Math.min(drag.maxCenterPx, Math.max(drag.minCenterPx, drag.startCenterPx + dy))
                const nextRatio = clampDrawerExpandRatio(nextCenterPx / drag.containerHeight)
                drag.latestRatio = nextRatio
                setDrawerExpandY(nextRatio)
              }}
              onPointerUp={(event) => {
                const drag = drawerExpandDragRef.current
                if (!drag || drag.pointerId !== event.pointerId) return
                drawerExpandDragRef.current = null
                if (drag.moved) {
                  suppressExpandClickRef.current = true
                  requestAnimationFrame(() => { suppressExpandClickRef.current = false })
                  saveDrawerExpandY(drag.latestRatio)
                }
                setDraggingDrawerExpand(false)
              }}
              onPointerCancel={(event) => {
                const drag = drawerExpandDragRef.current
                if (!drag || drag.pointerId !== event.pointerId) return
                drawerExpandDragRef.current = null
                setDraggingDrawerExpand(false)
              }}
              onLostPointerCapture={() => {
                const drag = drawerExpandDragRef.current
                if (!drag) return
                drawerExpandDragRef.current = null
                if (drag.moved) {
                  suppressExpandClickRef.current = true
                  requestAnimationFrame(() => { suppressExpandClickRef.current = false })
                  saveDrawerExpandY(drag.latestRatio)
                }
                setDraggingDrawerExpand(false)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                event.preventDefault()
                const next = clampDrawerExpandRatio(drawerExpandY + (event.key === 'ArrowUp' ? -0.04 : 0.04))
                setDrawerExpandY(next)
                saveDrawerExpandY(next)
              }}
              onClick={() => {
                if (suppressExpandClickRef.current) {
                  suppressExpandClickRef.current = false
                  return
                }
                setManualChatDrawer(true)
                setChat(true)
              }}
              aria-label="展开弹幕"
              title={`${shortcutTitle('展开弹幕', snapshot.settings.shortcuts.toggleSidebar, snapshot.settings.shortcutsEnabled)} · 可上下拖动位置`}
              {...chromeHover}
            >
              <Icon name="expandLeft" />
            </button>
          )}

          <ExtraStreams
            adding={addingStream}
            onAddingChange={setAddingStream}
            addTriggerRef={addStreamBtnRef}
            onOpenSearch={() => setSearchTarget('extra')}
            hasPendingSearchSlotRef={extraPendingSearchSlotRef}
            primaryFallback={primaryStreamFallback}
            primaryRef={primary}
            safeInsets={chromeInsets}
            secondarySplit={secondarySplitConfig}
            syncedScene={syncedSceneBridge}
          >
            {(split) => {
              const stageInsets = split ? ZERO_INSETS : chromeInsets
              return <>
                <div
                  className="theater-main"
                  ref={mainHostRef}
                  data-role={mainRole}
                  onPointerDown={split ? undefined : handleMainStagePointerDown}
                  onPointerMove={split ? undefined : handleMainStagePointerMove}
                  onPointerUp={split ? undefined : (event) => clearMainStageActivePress(event.pointerId)}
                  onPointerCancel={split ? undefined : (event) => clearMainStageActivePress(event.pointerId)}
                  onPointerLeave={split ? undefined : () => clearMainStageActivePress()}
                  onMouseDown={split ? undefined : handleMainStageMouseDown}
                  onDoubleClick={split ? undefined : (event) => handleMainStageDoubleClick(split, event)}
                />
                <DanmakuStage
                  onReply={() => {
                    if (chatPopout.open) { chatPopout.focusPopout(); return }
                    if (chatOpen) return
                    if (quickDanmakuPlatform) openQuickDanmaku()
                    else setChat(true)
                  }}
                />
                {showCameraOverlay && camera.config && (
                  <CameraOverlay
                    key={camera.room}
                    config={camera.config}
                    onWindow={camera.setWindow}
                    stageRef={primary}
                    fitStage={split}
                    safeInsets={stageInsets}
                    resetToken={camera.windowResetToken}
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
                    mirrorCanvas={previewMirrorCanvas}
                    stageRef={primary}
                    fitStage={split}
                    safeInsets={stageInsets}
                    resetToken={previewResetToken}
                    shouldSuppressExitGhost={shouldSuppressPipExitGhost}
                    commercialBreak={otherCommercialBreak}
                    statusBadge={previewStatusBadge}
                    onSwap={handleSwapRoles}
                    onJoinSplit={() => setSecondarySplitEnabled(true)}
                    onPopout={openSecondaryPopout}
                    onHide={handlePreviewHide}
                    onPlacedChange={setPreviewPlaced}
                  />
                )}
                {/* Always-connected parking container so toggling PreviewPip, popping out, or swapping roles never detaches a `<video>`. */}
                <span
                  className={keepParkedVideoLive ? 'pip-parked is-live' : 'pip-parked'}
                  ref={parkedHostRef}
                  aria-hidden="true"
                />

                {empty && !intake && (
                  <div className="theater-empty">
                    <button type="button" className="btn-glass" onClick={openStartMenu}>{splitWindow ? '打开开始菜单' : '添加直播间'}</button>
                  </div>
                )}
              </>
            }}
          </ExtraStreams>

          <PlaybackStatsHud open={statsHudOpen} onOpenChange={setStatsHudOpen} />

          {showQuickDanmaku && (
            <QuickDanmakuBar
              open={quickDanmakuOpen}
              focusToken={quickDanmakuFocusToken}
              stageRef={theater}
              onOpenChange={setQuickDanmakuOpen}
              onOpenSettings={openSettings}
              onPointerHoverChange={setOnChrome}
            />
          )}

          <footer className="dock" ref={dock} {...chromeHover}>
            <Timeline />
            <div className="dock-row" ref={dockRow} data-fold={dockFold}>
              <div className="dock-left">
                <PlayButton />
                <Volumes />
              </div>
              <div className="dock-center" data-tour="dock-align">
                {snapshot.settings.showManualAdjustControls && <SyncCapsule />}
                <AutoAlign
                  onOpenFrameSettings={() => openSettings('frame-matching')}
                />
                <PeerSyncControl />
              </div>
              <div
                className="dock-right"
                data-tour="dock-right"
                onContextMenu={(event) => {
                  event.preventDefault()
                  if (isAnyFloatingBusy() || !closeAllFloatingPanels()) {
                    session.notice('info', '正在执行插件或赠礼操作，请等待结果返回后再调整底栏')
                    return
                  }
                  setTuning(false)
                  setDockCustomizing(open => !open)
                }}
              >
                {resolvedDockItems.map((dockItem) => {
                  if (dockItem.kind === 'plugin' && dockItem.pluginKey) {
                    if (dockItem.hidden) return null
                    return <Fragment key={dockItem.id}>{pluginDockSlots.renderButton(dockItem.pluginKey)}</Fragment>
                  }
                  if (dockItem.id === 'builtin:capture') {
                    return (
                      <CaptureControls
                        key={dockItem.id}
                        hidden={dockItem.hidden}
                        source={() => session.engine.element(session.snapshot.mainRole)}
                        cameraOverlayActive={showCameraOverlay && Boolean(camera.config?.enabled)}
                        cameraConfig={camera.config}
                        sampleAnchors={() => {
                          const pair = session.engine.castAnchorPair(undefined, { allowMicroRateNudge: true })
                          if (pair) return { official: pair.official, commentary: pair.commentary }
                          const official = session.engine.castAnchor('official', { allowMicroRateNudge: true })
                          const commentary = session.engine.castAnchor('commentary', { allowMicroRateNudge: true })
                          if (!official && !commentary) return undefined
                          return { ...(official ? { official } : {}), ...(commentary ? { commentary } : {}) }
                        }}
                        onOpenCaptureSettings={() => setSettingsAt({ section: 'general', general: 'capture' })}
                        getFrameState={() => {
                          const current = session.snapshot
                          const cam = recordingCameraRef.current
                          const stageNode = primary.current
                          return {
                            mainRole: current.mainRole,
                            mainStatus: current.media[current.mainRole].status,
                            mainVideo: session.engine.element(current.mainRole),
                            commentaryStatus: current.media.commentary.status,
                            commentaryVideo: session.engine.element('commentary'),
                            videos: {
                              official: session.engine.element('official'),
                              commentary: session.engine.element('commentary'),
                            },
                            camera: {
                              visible: cam.visible,
                              config: cam.config,
                              stageSize: {
                                width: stageNode?.clientWidth ?? 0,
                                height: stageNode?.clientHeight ?? 0,
                              },
                              safeInsets: cam.safeInsets,
                            },
                          }
                        }}
                      />
                    )
                  }
                  if (dockItem.id === 'builtin:cast') {
                    return <CastButton key={dockItem.id} hidden={dockItem.hidden} />
                  }
                  if (dockItem.hidden) return null
                  switch (dockItem.id) {
                    case 'builtin:quality':
                      return <QualityMenu key={dockItem.id} />
                    case 'builtin:camera':
                      return (
                        <CameraButton
                          key={dockItem.id}
                          camera={camera}
                          onFrame={() => {
                            onboarding.notifyCameraFramingOpened()
                            setFraming(true)
                          }}
                          upscale={cameraUpscale}
                          stageRef={primary}
                          safeInsets={chromeInsets}
                        />
                      )
                    case 'builtin:pip':
                      return <PipButton key={dockItem.id} />
                    case 'builtin:gift':
                      if (!activeGiftBinding && !giftPanelVisible) return null
                      return (
                        <button
                          key={dockItem.id}
                          type="button"
                          className={`icon-btn dock-gift-btn${giftPanelVisible ? ' is-open' : ''}`}
                          aria-expanded={giftPanelVisible}
                          aria-label="礼物"
                          title={giftPanelVisible ? (giftBusy ? '正在赠送礼物' : '关闭礼物面板') : `赠送${activeGiftBinding?.target.platformLabel ?? ''}礼物`}
                          onClick={() => {
                            if (giftPanelVisible) {
                              if (!giftSessionStore.isBusy()) {
                                giftSessionStore.dismissReceipt()
                                setGiftPanelOpen(false)
                              }
                              return
                            }
                            if (pluginDockSlots.isAnyBusy()) {
                              session.notice('info', '插件操作正在进行，请等待结果返回后再打开礼物面板')
                              return
                            }
                            if (!pluginDockSlots.closeOpenPanels()) return
                            setTuning(false)
                            setDockCustomizing(false)
                            setGiftPanelOpen(true)
                          }}
                        >
                          <Icon name="gift" />
                        </button>
                      )
                    case 'builtin:danmaku':
                      return (
                        <DanmakuSwitch
                          key={dockItem.id}
                          tuningOpen={tuning}
                          onTune={() => {
                            setDockCustomizing(false)
                            if (!tuning && pluginDockOpen) {
                              if (!closeAllFloatingPanels()) {
                                session.notice('info', '正在执行插件或赠礼操作，请等待结果返回后再切换面板')
                                return
                              }
                            }
                            setTuning((open) => !open)
                          }}
                        />
                      )
                    case 'builtin:fullscreen':
                      return (
                        <button
                          key={dockItem.id}
                          type="button"
                          className="icon-btn"
                          onClick={fullscreen.toggle}
                          aria-pressed={fullscreen.active}
                          aria-label={fullscreen.active ? '退出全屏' : '全屏'}
                          title={shortcutTitle(fullscreen.active ? '退出全屏' : '全屏', snapshot.settings.shortcuts.toggleFullscreen, snapshot.settings.shortcutsEnabled)}
                        >
                          <Icon name={fullscreen.active ? 'shrink' : 'expand'} />
                        </button>
                      )
                    default:
                      return null
                  }
                })}
              </div>
            </div>
          </footer>

          {tuning && <DanmakuPanel stageRef={primary} onClose={() => setTuning(false)} />}
          {dockCustomizing && (
            <DockCustomizePopover
              onClose={() => setDockCustomizing(false)}
              onOpenSettings={() => setSettingsAt({ section: 'general', general: 'playback', focusGroup: '底部控制栏' })}
            />
          )}
          {pluginDockSlots.panels}
          {giftPanelVisible && mountedGiftProvider && (
            <NativeGiftPanel
              provider={mountedGiftProvider}
              target={activeGiftBinding?.provider.key === mountedGiftProvider.key ? activeGiftBinding.target : null}
              extensions={giftExtensions}
              onClose={() => {
                if (!giftSessionStore.isBusy()) {
                  giftSessionStore.dismissReceipt()
                  setGiftPanelOpen(false)
                }
              }}
              onOpenSettings={openPluginOrGiftSettings}
              onNotify={(kind, text) => { session.notice(kind, text) }}
            />
          )}
          {intake && (
            <Intake
              onClose={closeIntake}
              onSchedule={() => {
                onboarding.notifyScheduleOpened()
                setScheduleFrom('intake')
              }}
              onFavorites={() => setFavorites(true)}
              onSearch={(pickedRole) => setSearchTarget(pickedRole)}
              onOpenSettings={() => openSettings()}
              temporarilyHidden={intakeTemporarilyHidden}
              suppressEscape={onboarding.suppressIntakeEscape || upperModalOpen}
              tourLockInput={onboarding.lockIntakeInput}
              onTourLockedInputClick={onboarding.notifyLockedInputClicked}
              onStartOnboarding={onboarding.startManualTour}
              onSourceSubmitted={onboarding.notifyIntakeSourceSubmitted}
            />
          )}
        </main>

        <div className="drawer-slot" aria-hidden={!chatOpen || undefined} inert={!chatOpen}>
          {drawerMounted && (
            <ChatDrawer
              onClose={closeChatDrawer}
              onPopout={openChatPopout}
              onOpenSettings={openSettings}
              onOpenRecords={openRecords}
              onDisconnectRoom={handleDisconnectChatRoom}
              douyuLottery={douyuRoom ? lottery : undefined}
              platformActivities={platformRooms.cards}
              restrictedChatSources={restrictedChatSources}
            />
          )}
        </div>

        <NotificationCenter persistentNotices={persistentNotices} />
        <StartupUpdatePrompt />
        <PluginInstallPrompt
          onInstalled={(plugin, safeMode) => {
            session.notice('info', `已安装插件「${plugin.name}」`)
            setSettingsAt({ section: 'plugins', pluginId: safeMode ? '__manage__' : plugin.id })
          }}
          onDropNotice={(message) => session.notice('info', message)}
          onDropError={(message) => session.notice('warn', message)}
        />
        {favorites && (
          <Favorites
            onClose={() => setFavorites(false)}
            onOpenSettings={(target) => {
              setFavorites(false)
              setSettingsAt(target)
            }}
          />
        )}
        {searchTarget !== undefined && (
          <LiveSearchSheet
            targetRole={searchTarget}
            onClose={() => setSearchTarget(undefined)}
            onOpenExtraStream={async (item: LiveSearchItem) => {
              if (isMainEmptyLive() && !extraPendingSearchSlotRef.current()) {
                const loaded = await loadIntoMainRole(item.url)
                if (loaded.ok) return true
                session.notice('warn', loaded.message)
                return false
              }
              if (item.platform === 'youtube') {
                const status = await apiClient.loginStatus().catch(() => null)
                if (status?.ok && status.value?.youtube && !status.value.youtube.loggedIn) {
                  session.notice('warn', '同屏观看 YouTube 直播需要先登录 YouTube 账号')
                  return false
                }
              }
              const result = await apiClient.feature('openStreamSession', openInputFor(item.url, 'douyu', undefined, session.settings))
              if (result.ok) return true
              session.notice('warn', result.message || '同屏直播间打开失败')
              return false
            }}
          />
        )}
        {scheduleOpen && (
          <ScheduleSheet
            onWatch={(url) => {
              onboarding.notifyScheduleWatched()
              void loader.loadInput('official', url)
            }}
            onClose={() => {
              setScheduleFrom(null)
              onboarding.notifyScheduleClosed()
            }}
          />
        )}
        {settingsAt && (
          <SettingsSheet
            target={settingsAt}
            room={snapshot.danmaku.room}
            onClose={() => setSettingsAt(null)}
            onWatch={(room) => void loader.loadInput('commentary', room, 'douyu')}
            onFill={(text) => { composer.fill(text); if (chatPopout.open) chatPopout.focusPopout(); else setChat(true) }}
            onStartOnboarding={onboarding.startManualTour}
            onOpenFavorites={() => { setSettingsAt(null); setFavorites(true) }}
          />
        )}
        <OnboardingTour
          step={onboarding.step}
          stepIndex={onboarding.stepIndex}
          totalSteps={onboarding.totalSteps}
          stepToken={onboarding.stepToken}
          canGoBack={onboarding.canGoBack}
          paused={tourPaused}
          onPrev={onboarding.prev}
          onNext={onboarding.next}
          onSkip={onboarding.skip}
          onInteractiveAction={onboarding.handleInteractiveAction}
        />
        {framing && (
          <CameraFraming
            key={camera.room}
            initial={camera.config?.crop ?? null}
            onSave={(crop) => {
              camera.save(crop)
              setFraming(false)
              onboarding.notifyCameraFramed()
            }}
            onRemove={camera.config ? () => {
              if (!camera.remove()) return false
              setFraming(false)
              onboarding.notifyCameraFramingClosed()
              return true
            } : null}
            onClose={() => {
              setFraming(false)
              onboarding.notifyCameraFramingClosed()
            }}
          />
        )}
        <EmbeddedLoginOverlay state={embeddedLogin} />
        {splitWindow && <PlayerWorkspaceBridge onOpenChat={() => { if (chatPopout.open) chatPopout.focusPopout(); else setChat(true) }} />}
        {secondaryPopout.portal}
        {chatPopout.attached && chatPopout.renderPortal(
          <ChatDrawer
            poppedOut
            onClose={() => chatPopout.closePopout()}
            onOpenSettings={(section, account) => {
              openSettings(section, account)
              try { window.focus() } catch { /* Ignore focus errors. */ }
            }}
            onOpenRecords={(tab, uid) => {
              openRecords(tab, uid)
              try { window.focus() } catch { /* Ignore focus errors. */ }
            }}
            onDisconnectRoom={handleDisconnectChatRoom}
            douyuLottery={douyuRoom ? lottery : undefined}
            platformActivities={platformRooms.cards}
            restrictedChatSources={restrictedChatSources}
          />,
        )}
        </DanmakuActionsProvider>
      </BrowserLoginImportProvider>
    </div>
  )
}

function isWorkspacePlayerCommand(raw: unknown): raw is WorkspacePlayerCommand {
  return Boolean(raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' && 'action' in raw)
}

function buildWorkspaceSlot(
  media: ReturnType<typeof useSessionSnapshot>['media'][SourceRole],
  load: ReturnType<typeof useSourceLoader>['state'][SourceRole],
  sourceRevision: number,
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
    ...(media.descriptor.sourceQuality ? { sourceQuality: media.descriptor.sourceQuality } : {}),
    ...(media.descriptor.danmakuRoom ? { danmakuRoom: media.descriptor.danmakuRoom } : {}),
    ...(media.descriptor.customLabel ? { customLabel: true } : {}),
    ...(media.descriptor.streamerName ? { streamerName: media.descriptor.streamerName } : {}),
    ...(media.descriptor.displayRoom ? { displayRoom: media.descriptor.displayRoom } : {}),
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
    sourceRevision,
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
  const session = useSession()
  const media = useSessionSelector(
    (s) => ({
      official: s.media.official,
      commentary: s.media.commentary,
    }),
    (a, b) =>
      a.official.status === b.official.status
      && a.official.firstFrame === b.official.firstFrame
      && a.official.descriptor === b.official.descriptor
      && a.official.error === b.official.error
      && a.commentary.status === b.commentary.status
      && a.commentary.firstFrame === b.commentary.firstFrame
      && a.commentary.descriptor === b.commentary.descriptor
      && a.commentary.error === b.commentary.error,
  )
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
        official: buildWorkspaceSlot(media.official, loader.state.official, session.sourceRevision('official')),
        commentary: buildWorkspaceSlot(media.commentary, loader.state.commentary, session.sourceRevision('commentary')),
      },
    }
    const signature = JSON.stringify(report)
    if (signature === lastReportSignature.current) return
    lastReportSignature.current = signature
    void apiClient.feature('reportPlayerWorkspace', report)
  }, [
    session,
    loader.restoring,
    loader.restoreProblem,
    loader.state.official,
    loader.state.commentary,
    media.official.status,
    media.official.firstFrame,
    media.official.descriptor,
    media.official.error,
    media.commentary.status,
    media.commentary.firstFrame,
    media.commentary.descriptor,
    media.commentary.error,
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
          case 'reload-after-import':
            ok = await (currentLoader.reloadAfterImport?.(command.action.role, command.action.platform, {
              ...(command.action.expectedSourceRevision !== undefined ? { expectedSourceRevision: command.action.expectedSourceRevision } : {}),
              ...(command.action.expectedUrl !== undefined ? { expectedUrl: command.action.expectedUrl } : {}),
              ...(command.action.expectedQuality !== undefined ? { expectedQuality: command.action.expectedQuality } : {}),
            }) ?? Promise.resolve(false))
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
