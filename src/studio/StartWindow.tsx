/**
 * Standalone Start Menu window (`/start`): adding streams, CS2 schedule, favorites, and settings
 * live in their own desktop window, decoupled from the playback window.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { LAST_SOURCES_STORAGE_KEY, loadLastSources } from '../app/lastSources'
import { remembered } from '../app/remembered'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { hasDirectOptions, hasExplicitDirectHeaders, validateDirectOptions, type DirectStreamOptions } from '../core/directStream'
import { displayError } from '../core/errorDetails'
import { isExplicitDirectMediaInput, parseSourceInput } from '../core/mediaSources'
import { isRtmpScheme } from '../core/rtmpUrl'
import { parseRoomInput, type RoomPlatform } from '../core/sourceDanmaku'
import { type MediaDescriptor, type SourceRole } from '../core/types'
import { pluginHost, usePluginHost } from '../plugins/pluginHost'
import {
  createEmptyWorkspaceSlots,
  type WorkspaceSnapshot,
} from '../../electron/workspaceContracts'
import { setNoticeSink, syncLiveNotices } from './douyu/followingNotices'
import { Favorites } from './favorites/Favorites'
import { LiveSearchSheet, type LiveSearchTarget } from './search/LiveSearchSheet'
import { Intake } from './Intake'
import { Icon } from './kit'
import { EmbeddedLoginOverlay, useEmbeddedLoginState } from './login/EmbeddedLogin'
import { BrowserLoginImportProvider } from './login/BrowserLoginImport'
import { isLoginPlatformKey, refreshLoginStatus } from './login/status'
import type { LoginPlatform } from '../../electron/login'
import { ScheduleSheet } from './schedule/ScheduleSheet'
import { prefetchSchedule } from './schedule/store'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import {
  buildPluginRequiredProblem,
  isLoginRetryableProblem,
  isPlatformMissingPlugin,
  LoaderContext,
  useSourceLoader,
  type ImportReloadTarget,
  type Loader,
  type RoleLoad,
  type RoleProblem,
  type SlotMediaView,
} from './sources'
import { NotificationCenter } from './NotificationCenter'
import { StartupUpdatePrompt } from './about/AppUpdate'
import { PluginInstallPrompt } from './plugins/PluginInstallPrompt'
import { OnboardingTour } from './OnboardingTour'
import { useOnboarding } from './useOnboarding'
import { FeedbackEntryProvider, type FeedbackTrigger } from '../ui/feedbackEntry'
import './studio.css'
import './startWindow.css'

const INITIAL_WORKSPACE: WorkspaceSnapshot = {
  mode: 'split',
  startOpen: true,
  playerOpen: false,
  playerPresented: false,
  restoring: false,
  restoreProblem: null,
  slots: createEmptyWorkspaceSlots(),
}

function isWorkspaceSnapshot(raw: unknown): raw is WorkspaceSnapshot {
  return Boolean(raw && typeof raw === 'object' && 'slots' in raw && 'playerOpen' in raw)
}

interface LocalRoleOverride {
  busy: boolean
  loggingIn: boolean
  updatingTool: boolean
  problem: RoleProblem | null
}

const EMPTY_LOCAL: LocalRoleOverride = { busy: false, loggingIn: false, updatingTool: false, problem: null }

function RemoteSourceLoaderProvider({ workspace, onOpenSettings, children }: {
  workspace: WorkspaceSnapshot
  onOpenSettings: (target: SettingsTarget) => void
  children: React.ReactNode
}): React.ReactNode {
  const session = useSession()
  usePluginHost()
  const [previousSources, setPreviousSources] = useState(loadLastSources)
  const [local, setLocal] = useState<Record<SourceRole, LocalRoleOverride>>({
    official: EMPTY_LOCAL,
    commentary: EMPTY_LOCAL,
  })
  const [localRestoring, setLocalRestoring] = useState(false)
  const [localRestoreProblem, setLocalRestoreProblem] = useState<string | null>(null)
  const localRef = useRef(local)
  localRef.current = local
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const asked = useRef<Partial<Record<SourceRole, { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions }>>>({})
  const localIntercepted = useRef<Partial<Record<SourceRole, { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions }>>>({})
  const generations = useRef<Record<SourceRole, number>>({ official: 0, commentary: 0 })
  const loginGuards = useRef<Record<SourceRole, boolean>>({ official: false, commentary: false })

  const patchLocal = useCallback((role: SourceRole, patch: Partial<LocalRoleOverride>) => {
    const next = { ...localRef.current, [role]: { ...localRef.current[role], ...patch } }
    localRef.current = next
    setLocal(next)
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== LAST_SOURCES_STORAGE_KEY && event.key !== null) return
      setPreviousSources(loadLastSources())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // Refresh previousSources whenever a stream becomes ready in the player window.
  useEffect(() => {
    setPreviousSources(loadLastSources())
  }, [workspace.slots.official.status, workspace.slots.commentary.status, workspace.playerOpen])

  // Clear stale Start Menu local errors if Player independently switches streams or revisions.
  const prevRemoteSourceRef = useRef<Record<SourceRole, { rev: number | undefined; url: string | null }>>({
    official: { rev: workspace.slots.official.sourceRevision, url: workspace.slots.official.descriptor?.url ?? null },
    commentary: { rev: workspace.slots.commentary.sourceRevision, url: workspace.slots.commentary.descriptor?.url ?? null },
  })
  useEffect(() => {
    for (const role of ['official', 'commentary'] as const) {
      const slot = workspace.slots[role]
      const prev = prevRemoteSourceRef.current[role]
      const nextUrl = slot.descriptor?.url ?? null
      const changed = prev.rev !== slot.sourceRevision || prev.url !== nextUrl
      prevRemoteSourceRef.current[role] = { rev: slot.sourceRevision, url: nextUrl }
      if (changed && localRef.current[role].problem) {
        delete localIntercepted.current[role]
        patchLocal(role, { problem: null })
      }
    }
  }, [
    patchLocal,
    workspace.slots.official.sourceRevision,
    workspace.slots.official.descriptor?.url,
    workspace.slots.commentary.sourceRevision,
    workspace.slots.commentary.descriptor?.url,
  ])

  // Hand off local `updatingTool` to the player snapshot as soon as the player takes over updating
  // or starts reloading, so StartWindow never keeps a stale progress card or cancel button active.
  useEffect(() => {
    if (!workspace.playerOpen) return
    for (const role of ['official', 'commentary'] as const) {
      if (!localRef.current[role].updatingTool) continue
      const remote = workspace.slots[role]
      if (remote.updatingTool || remote.busy) {
        patchLocal(role, { updatingTool: false })
      }
    }
  }, [
    workspace.playerOpen,
    workspace.slots.official.updatingTool,
    workspace.slots.official.busy,
    workspace.slots.commentary.updatingTool,
    workspace.slots.commentary.busy,
    patchLocal,
  ])

  const loadInput = useCallback(async (
    role: SourceRole,
    input: string,
    platform?: RoomPlatform,
    rawDirect?: DirectStreamOptions,
  ): Promise<boolean> => {
    if (isRtmpScheme(input) && hasExplicitDirectHeaders(rawDirect)) {
      patchLocal(role, { problem: { message: 'RTMP 直播流不支持自定义 HTTP 请求头', code: 'invalid-arguments' } })
      return false
    }
    const validatedDirect = validateDirectOptions(rawDirect)
    if (validatedDirect === null) {
      patchLocal(role, { problem: { message: '直链名称或请求头格式无效，请检查后重试', code: 'invalid-arguments' } })
      return false
    }
    const typed = parseRoomInput(input)
    const roomPlatform = typed?.platform ?? platform
    const roomInput = typed && roomPlatform === 'douyin' ? `https://live.douyin.com/${typed.room}`
      : typed && roomPlatform === 'huya' ? `https://www.huya.com/${typed.room}` : typed ? typed.room : input
    let pluginSnapshot = pluginHost.getSnapshot()
    let parsed = parseSourceInput(roomInput, pluginSnapshot.platforms)
    if (!parsed.ok) {
      delete localIntercepted.current[role]
      patchLocal(role, { problem: { message: parsed.message, reason: parsed.reason, ok: false } })
      return false
    }
    const generation = ++generations.current[role]
    const initialPlatform = typed && roomPlatform === 'bilibili' ? 'bilibili' : parsed.platform
    const skipCatalogWait = initialPlatform === 'test'
      || initialPlatform === 'file'
      || (initialPlatform === 'direct' && isExplicitDirectMediaInput(roomInput))
    const shouldAwaitCatalog = !skipCatalogWait && pluginHost.hasPendingInit()
    if (shouldAwaitCatalog) {
      patchLocal(role, { busy: true, problem: null })
      pluginSnapshot = await pluginHost.whenReady()
      if (generation !== generations.current[role]) return false
      parsed = parseSourceInput(roomInput, pluginSnapshot.platforms)
      if (!parsed.ok) {
        delete localIntercepted.current[role]
        patchLocal(role, { busy: false, problem: { message: parsed.message, reason: parsed.reason, ok: false } })
        return false
      }
    }
    const resolvedPlatform = typed && roomPlatform === 'bilibili' ? 'bilibili' : parsed.platform
    const direct = resolvedPlatform === 'direct' && hasDirectOptions(validatedDirect) ? validatedDirect : undefined
    const entry = { input, platform, ...(direct ? { direct } : {}) }
    asked.current[role] = entry
    if (isPlatformMissingPlugin(resolvedPlatform, pluginSnapshot)) {
      localIntercepted.current[role] = entry
      patchLocal(role, { busy: false, problem: buildPluginRequiredProblem(resolvedPlatform, pluginSnapshot) })
      return false
    }
    delete localIntercepted.current[role]
    patchLocal(role, { busy: true, problem: null })
    try {
      const result = await apiClient.feature('dispatchPlayerAction', {
        kind: 'load-input',
        role,
        input: input.trim(),
        ...(platform ? { platform } : {}),
        ...(direct ? { direct } : {}),
      })
      if (generation !== generations.current[role]) return false
      if (!result.ok) {
        localIntercepted.current[role] = entry
        patchLocal(role, {
          problem: result.code === 'plugin-required'
            ? buildPluginRequiredProblem(resolvedPlatform, pluginHost.getSnapshot(), result.message)
            : { ...displayError(result, result.message || '无法打开播放窗口，请重试'), code: result.code, platform: resolvedPlatform },
        })
        return false
      }
      return result.value.ok
    } catch (error) {
      if (generation === generations.current[role]) {
        localIntercepted.current[role] = entry
        patchLocal(role, { problem: displayError(error, '无法打开播放窗口，请重试') })
      }
      return false
    } finally {
      if (generation === generations.current[role]) patchLocal(role, { busy: false })
    }
  }, [patchLocal])

  const loadDescriptor = useCallback(async (role: SourceRole, descriptor: MediaDescriptor): Promise<boolean> => {
    const roomPlatform = descriptor.platform === 'douyu' || descriptor.platform === 'bilibili'
      || descriptor.platform === 'huya' || descriptor.platform === 'douyin'
      ? descriptor.platform : undefined
    const target = descriptor.input || descriptor.url
    const direct = descriptor.platform === 'direct'
      ? {
          ...(descriptor.customLabel && descriptor.label ? { label: descriptor.label } : {}),
          ...(!isRtmpScheme(target) && descriptor.directHeaders ? { headers: descriptor.directHeaders } : {}),
        }
      : undefined
    return loadInput(role, target, roomPlatform, direct)
  }, [loadInput])

  const clearProblem = useCallback((role: SourceRole) => {
    delete localIntercepted.current[role]
    patchLocal(role, { problem: null })
    if (workspaceRef.current.slots[role].problem) {
      void apiClient.feature('dispatchPlayerAction', { kind: 'clear-problem', role })
    }
  }, [patchLocal])

  const cancelLoad = useCallback((role: SourceRole) => {
    const wasBusy = localRef.current[role].busy || workspaceRef.current.slots[role].busy
    ++generations.current[role]
    delete localIntercepted.current[role]
    patchLocal(role, { busy: false, problem: null })
    if (workspaceRef.current.playerOpen || wasBusy) {
      void apiClient.feature('dispatchPlayerAction', { kind: 'cancel-load', role })
    }
  }, [patchLocal])

  const retry = useCallback(async (role: SourceRole): Promise<boolean> => {
    if (localRef.current[role].loggingIn || localRef.current[role].updatingTool || workspaceRef.current.slots[role].updatingTool) return false
    const buffer = session.snapshot.buffers[role]
    const canRetryWhileBusy = workspaceRef.current.playerOpen
      && (buffer?.state === 'reconnecting' || buffer?.state === 'failed')
    if (localRef.current[role].busy && !canRetryWhileBusy) return false
    const intercepted = localIntercepted.current[role]
    if (intercepted && localRef.current[role].problem) {
      delete localIntercepted.current[role]
      return loadInput(role, intercepted.input, intercepted.platform, ...(intercepted.direct ? [intercepted.direct] : []))
    }
    if (workspaceRef.current.playerOpen) {
      const generation = ++generations.current[role]
      patchLocal(role, { busy: true, problem: null })
      try {
        const result = await apiClient.feature('dispatchPlayerAction', { kind: 'retry', role })
        if (generation !== generations.current[role]) return false
        if (result.ok) return result.value.ok
      } finally {
        if (generation === generations.current[role]) patchLocal(role, { busy: false })
      }
    }
    const again = asked.current[role]
    if (again) return loadInput(role, again.input, again.platform, ...(again.direct ? [again.direct] : []))
    const existing = workspaceRef.current.slots[role].descriptor
    // Workspace snapshots redact RTMP descriptors to origin-only strings; never reload a redacted RTMP URL.
    if (existing?.input && !isRtmpScheme(existing.input)) {
      const roomPlatform = existing.platform === 'douyu' || existing.platform === 'bilibili'
        || existing.platform === 'huya' || existing.platform === 'douyin'
        ? existing.platform : undefined
      return loadInput(role, existing.input, roomPlatform)
    }
    return false
  }, [loadInput, patchLocal, session])

  const reloadAfterImport = useCallback(async (
    role: SourceRole,
    platform: LoginPlatform,
    target?: ImportReloadTarget,
  ): Promise<boolean> => {
    if (localRef.current[role].busy || localRef.current[role].loggingIn) return false
    const slot = workspaceRef.current.slots[role]
    if (slot.problem || slot.mediaError) return false
    const expectedSourceRevision = target?.expectedSourceRevision ?? slot.sourceRevision
    if (typeof expectedSourceRevision !== 'number') return false
    if (slot.sourceRevision !== undefined && slot.sourceRevision !== expectedSourceRevision) return false
    if (target?.expectedUrl !== undefined && (slot.descriptor?.url ?? null) !== target.expectedUrl) return false
    if (target?.expectedQuality !== undefined && (slot.descriptor?.sourceQuality ?? null) !== target.expectedQuality) return false
    if (!workspaceRef.current.playerOpen) return false
    const generation = ++generations.current[role]
    patchLocal(role, { busy: true, problem: null })
    try {
      const result = await apiClient.feature('dispatchPlayerAction', {
        kind: 'reload-after-import',
        role,
        platform,
        expectedSourceRevision,
        ...(target?.expectedUrl !== undefined ? { expectedUrl: target.expectedUrl } : {}),
        ...(target?.expectedQuality !== undefined ? { expectedQuality: target.expectedQuality } : {}),
      })
      if (generation !== generations.current[role]) return false
      return result.ok && result.value.ok
    } finally {
      if (generation === generations.current[role]) patchLocal(role, { busy: false })
    }
  }, [patchLocal])

  const login = useCallback(async (role: SourceRole, overridePlatform?: LoginPlatform): Promise<void> => {
    const slot = workspaceRef.current.slots[role]
    const localProblem = localRef.current[role].problem
    const localPlatform = isLoginRetryableProblem(localProblem) && isLoginPlatformKey(localProblem?.platform)
      ? localProblem.platform
      : null
    const platform = overridePlatform ?? (localProblem ? localPlatform : slot.login)
    if (
      !platform
      || loginGuards.current[role]
      || localRef.current[role].loggingIn
      || slot.loggingIn
      || localRef.current[role].updatingTool
      || slot.updatingTool
    ) return
    loginGuards.current[role] = true
    const generation = generations.current[role]
    const hadRemoteProblem = Boolean(slot.problem || slot.mediaError)
    const hadLocalProblem = Boolean(localProblem)
    const initialSourceRevision = slot.sourceRevision
    const initialUrl = slot.descriptor?.url ?? null
    const initialQuality = slot.descriptor?.sourceQuality ?? null
    const hasTarget = Boolean(hadRemoteProblem || hadLocalProblem || asked.current[role] || slot.descriptor)
    const stillCurrent = (): boolean => {
      const latest = workspaceRef.current.slots[role]
      const revisionUnchanged = initialSourceRevision === undefined
        ? (latest.sourceRevision === undefined || latest.sourceRevision === 0)
        : (latest.sourceRevision === undefined || latest.sourceRevision === initialSourceRevision)
      return generation === generations.current[role]
        && revisionUnchanged
        && (latest.descriptor?.url ?? null) === initialUrl
        && (latest.descriptor?.sourceQuality ?? null) === initialQuality
    }
    try {
      patchLocal(role, { loggingIn: true, problem: null })
      try {
        const result = await apiClient.login(platform)
        if (!result.ok) {
          if (stillCurrent()) {
            patchLocal(role, { problem: result.code === 'login-cancelled' ? null : { ...displayError(result), code: result.code, platform } })
          }
          return
        }
        void refreshLoginStatus()
      } catch (error) {
        if (stillCurrent()) {
          patchLocal(role, { problem: { ...displayError(error, '登录暂时失败，请重试'), code: 'login-failed', platform } })
        }
        return
      } finally {
        patchLocal(role, { loggingIn: false })
      }
      if (hasTarget && stillCurrent()) {
        // When upgrading an already-playing stream without a remote error, use Player's guarded
        // reload-after-import path so concurrent quality changes or source swaps are never clobbered.
        if (!hadRemoteProblem && typeof initialSourceRevision === 'number' && workspaceRef.current.playerOpen) {
          await reloadAfterImport(role, platform, {
            expectedSourceRevision: initialSourceRevision,
            expectedUrl: initialUrl,
            expectedQuality: initialQuality,
          })
        } else {
          await retry(role)
        }
      }
    } finally {
      loginGuards.current[role] = false
    }
  }, [patchLocal, reloadAfterImport, retry])

  const updateToolAndRetry = useCallback(async (role: SourceRole): Promise<void> => {
    const remote = workspaceRef.current.slots[role]
    if (localRef.current[role].busy || remote.busy || localRef.current[role].loggingIn || remote.loggingIn
      || localRef.current[role].updatingTool || remote.updatingTool) return
    const generation = ++generations.current[role]
    if (!workspaceRef.current.playerOpen) {
      patchLocal(role, { updatingTool: true })
      let succeeded = false
      try {
        const result = await apiClient.updateYtdlp()
        if (generation !== generations.current[role]) return
        if (!result.ok) {
          patchLocal(role, { problem: { ...displayError(result, '更新 yt-dlp 失败，请检查代理后重试'), code: result.code, platform: 'youtube' } })
          return
        }
        const update = result.value.update
        if (update.phase === 'error') {
          patchLocal(role, {
            problem: {
              message: update.message || '更新 yt-dlp 失败，请检查代理后重试',
              ...(update.errorHint ? { hint: update.errorHint } : {}),
              code: 'upstream-error',
              platform: 'youtube',
              detail: update.errorDetail,
            },
          })
          return
        }
        if (update.phase === 'cancelled') return
        succeeded = true
      } catch (error) {
        if (generation === generations.current[role]) {
          patchLocal(role, { problem: { ...displayError(error, '更新 yt-dlp 失败，请重试'), code: 'upstream-error', platform: 'youtube' } })
        }
        return
      } finally {
        patchLocal(role, { updatingTool: false })
      }
      if (succeeded && generation === generations.current[role]) await retry(role)
      return
    }
    patchLocal(role, { updatingTool: true })
    try {
      await apiClient.feature('dispatchPlayerAction', { kind: 'update-tool-and-retry', role })
    } finally {
      patchLocal(role, { updatingTool: false })
    }
  }, [patchLocal, retry])

  const captureImportReload = useCallback((role: SourceRole, platform: LoginPlatform): (() => Promise<boolean>) => {
    const slot = workspaceRef.current.slots[role]
    const expectedSourceRevision = slot.sourceRevision
    const expectedUrl = slot.descriptor?.url ?? null
    const expectedQuality = slot.descriptor?.sourceQuality ?? null
    const capturedGeneration = generations.current[role]
    const capturedAsked = asked.current[role]
    const capturedStatus = slot.status
    const hadLocalLoginProblem = isLoginRetryableProblem(localRef.current[role].problem)
    return () => {
      if (typeof expectedSourceRevision === 'number') {
        return reloadAfterImport(role, platform, {
          expectedSourceRevision,
          expectedUrl,
          expectedQuality,
        })
      }
      const latest = workspaceRef.current.slots[role]
      const stillMatchesInitial = capturedGeneration === generations.current[role]
        && asked.current[role] === capturedAsked
        && (latest.sourceRevision === undefined || latest.sourceRevision === 0)
        && (latest.descriptor?.url ?? null) === expectedUrl
        && (latest.descriptor?.sourceQuality ?? null) === expectedQuality
        && latest.status === capturedStatus
      if (hadLocalLoginProblem && stillMatchesInitial && !latest.problem && !latest.mediaError) {
        patchLocal(role, { problem: null })
        if (capturedAsked) return retry(role)
      }
      return Promise.resolve(false)
    }
  }, [patchLocal, reloadAfterImport, retry])

  const restorePrevious = useCallback(async (): Promise<boolean> => {
    if (localRestoring || workspaceRef.current.restoring) return false
    setLocalRestoring(true)
    setLocalRestoreProblem(null)
    try {
      const result = await apiClient.feature('dispatchPlayerAction', { kind: 'restore-previous' })
      if (!result.ok) {
        setLocalRestoreProblem(result.message || '恢复上次直播间失败，请重试')
        return false
      }
      return result.value.ok
    } catch (error) {
      setLocalRestoreProblem(displayError(error, '恢复上次直播间失败，请重试').message)
      return false
    } finally {
      setLocalRestoring(false)
    }
  }, [localRestoring])

  const state = useMemo<Record<SourceRole, RoleLoad>>(() => {
    const build = (role: SourceRole): RoleLoad => {
      const remote = workspace.slots[role]
      const own = local[role]
      let remoteProblem: RoleProblem | null = null
      if (remote.problem) {
        const { detail, ...rest } = remote.problem
        remoteProblem = {
          ...rest,
          ...(detail !== undefined ? { detail: detail as RoleProblem['detail'] } : {}),
        }
      }
      const ownProblemPlatform = isLoginRetryableProblem(own.problem) && isLoginPlatformKey(own.problem?.platform)
        ? own.problem.platform
        : null
      const effectiveProblem = own.problem ?? remoteProblem
      return {
        busy: own.busy || remote.busy,
        staleBuffer: null,
        problem: effectiveProblem,
        notes: remote.notes,
        login: own.problem ? ownProblemPlatform : (remoteProblem?.code === 'plugin-required' ? null : remote.login),
        signedIn: remote.signedIn,
        loggingIn: own.loggingIn || remote.loggingIn,
        updatingTool: own.updatingTool || remote.updatingTool,
      }
    }
    return { official: build('official'), commentary: build('commentary') }
  }, [local, workspace.slots])

  const slotMedia = useMemo<Record<SourceRole, SlotMediaView>>(() => ({
    official: {
      status: workspace.slots.official.status,
      firstFrame: workspace.slots.official.firstFrame,
      descriptor: workspace.slots.official.descriptor,
      error: workspace.slots.official.mediaError as SlotMediaView['error'],
    },
    commentary: {
      status: workspace.slots.commentary.status,
      firstFrame: workspace.slots.commentary.firstFrame,
      descriptor: workspace.slots.commentary.descriptor,
      error: workspace.slots.commentary.mediaError as SlotMediaView['error'],
    },
  }), [workspace.slots])

  const value = useMemo<Loader>(() => ({
    state,
    slotMedia,
    previousSources,
    restoring: localRestoring || workspace.restoring,
    restoreProblem: localRestoreProblem ?? workspace.restoreProblem,
    restorePrevious,
    loadInput,
    loadDescriptor,
    clearProblem,
    cancelLoad,
    retry,
    login,
    reloadAfterImport,
    captureImportReload,
    updateToolAndRetry,
    openSettings: onOpenSettings,
    roomName: null,
    connectRoom: () => {},
    disconnectRoom: () => {},
  }), [
    state,
    slotMedia,
    previousSources,
    localRestoring,
    workspace.restoring,
    localRestoreProblem,
    workspace.restoreProblem,
    restorePrevious,
    loadInput,
    loadDescriptor,
    clearProblem,
    cancelLoad,
    retry,
    login,
    reloadAfterImport,
    captureImportReload,
    updateToolAndRetry,
    onOpenSettings,
  ])

  return <LoaderContext.Provider value={value}>{children}</LoaderContext.Provider>
}

export function StartWindow(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const embeddedLogin = useEmbeddedLoginState()
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot>(INITIAL_WORKSPACE)
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  const [favorites, setFavorites] = useState(false)
  const [searchTarget, setSearchTarget] = useState<LiveSearchTarget | undefined>(undefined)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [browserImportOpen, setBrowserImportOpen] = useState(false)
  const feedbackFocusRef = useRef(0)

  const openSettings = useCallback((section?: SettingsSection, account?: SettingsTarget['account']) => {
    setSettingsAt({ section: section ?? remembered<SettingsSection>('settings:section') ?? 'general', ...(account ? { account } : {}) })
  }, [])
  const openFeedback = useCallback((trigger?: FeedbackTrigger) => {
    setSettingsAt({
      section: 'general',
      general: 'about',
      focusFeedback: ++feedbackFocusRef.current,
      feedbackTrigger: trigger ?? null,
    })
  }, [])

  useEffect(() => {
    let live = true
    let receivedEvent = false
    const release = apiClient.subscribeFeatures(event => {
      if (!live || event.topic !== 'workspace' || !isWorkspaceSnapshot(event.data)) return
      receivedEvent = true
      setWorkspace(event.data)
    })
    void apiClient.feature('getWorkspaceState', undefined).then(result => {
      if (live && !receivedEvent && result.ok && isWorkspaceSnapshot(result.value)) {
        setWorkspace(result.value)
      }
    }).catch(() => {})
    return () => { live = false; release() }
  }, [])

  useEffect(() => { prefetchSchedule() }, [])
  useEffect(() => {
    setNoticeSink(text => session.notice('info', text))
    void syncLiveNotices()
  }, [session])
  // Keep main's system-notification preference synced even when only the Start window is open on cold start.
  const systemNotice = snapshot.settings.savedRoomSystemNotice
  useLayoutEffect(() => {
    void apiClient.feature('setSavedRoomSystemNotice', { enabled: systemNotice }).catch(() => undefined)
  }, [systemNotice])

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

  const openPlayer = useCallback(() => {
    void apiClient.feature('openPlayerWindow', undefined)
  }, [])
  const openPlayerAsync = useCallback(async (): Promise<boolean> => {
    try {
      const result = await apiClient.feature('openPlayerWindow', undefined)
      return result.ok
    } catch {
      return false
    }
  }, [])

  return (
    <FeedbackEntryProvider onOpenFeedback={openFeedback}>
      <div className="studio start-window">
        <BrowserLoginImportProvider onOpenChange={setBrowserImportOpen}>
          <RemoteSourceLoaderProvider workspace={workspace} onOpenSettings={setSettingsAt}>
            <StartWindowContent
              workspace={workspace}
              settingsAt={settingsAt}
              setSettingsAt={setSettingsAt}
              favorites={favorites}
              setFavorites={setFavorites}
              searchTarget={searchTarget}
              setSearchTarget={setSearchTarget}
              scheduleOpen={scheduleOpen}
              setScheduleOpen={setScheduleOpen}
              browserImportOpen={browserImportOpen}
              openSettings={openSettings}
              openPlayer={openPlayer}
              openPlayerAsync={openPlayerAsync}
              embeddedLogin={embeddedLogin}
            />
          </RemoteSourceLoaderProvider>
        </BrowserLoginImportProvider>
      </div>
    </FeedbackEntryProvider>
  )
}

function StartWindowContent({
  workspace,
  settingsAt,
  setSettingsAt,
  favorites,
  setFavorites,
  searchTarget,
  setSearchTarget,
  scheduleOpen,
  setScheduleOpen,
  browserImportOpen,
  openSettings,
  openPlayer,
  openPlayerAsync,
  embeddedLogin,
}: {
  workspace: WorkspaceSnapshot
  settingsAt: SettingsTarget | null
  setSettingsAt: React.Dispatch<React.SetStateAction<SettingsTarget | null>>
  favorites: boolean
  setFavorites: React.Dispatch<React.SetStateAction<boolean>>
  searchTarget: LiveSearchTarget | undefined
  setSearchTarget: React.Dispatch<React.SetStateAction<LiveSearchTarget | undefined>>
  scheduleOpen: boolean
  setScheduleOpen: React.Dispatch<React.SetStateAction<boolean>>
  browserImportOpen: boolean
  openSettings: (section?: SettingsSection, account?: SettingsTarget['account']) => void
  openPlayer: () => void
  openPlayerAsync: () => Promise<boolean>
  embeddedLogin: ReturnType<typeof useEmbeddedLoginState>
}): React.ReactNode {
  const session = useSession()
  const loader = useSourceLoader()
  const playerEmpty = workspace.slots.official.status === 'empty' && workspace.slots.commentary.status === 'empty'
  const hasPlayableStream = workspace.slots.official.status === 'ready' || workspace.slots.commentary.status === 'ready'
  const closeScheduleForTour = useCallback(() => {
    setScheduleOpen(false)
  }, [setScheduleOpen])
  const onboarding = useOnboarding({
    surface: 'split-start',
    intakeVisible: true,
    hasPlayableStream,
    playerEmpty,
    officialPopulated: workspace.slots.official.status !== 'empty' || loader.state.official.busy,
    closeScheduleForTour,
    openPlayerWindow: openPlayerAsync,
  })
  const tourPaused = embeddedLogin !== null || browserImportOpen || favorites || searchTarget !== undefined || settingsAt !== null || (scheduleOpen && onboarding.step?.dialogLabel !== '赛程')

  return (
    <div className="start-shell">
      <header className="start-bar">
        {workspace.playerPresented ? (
          <button type="button" className="btn-glass small start-player-pill" onClick={openPlayer}>
            <span className="start-player-dot" aria-hidden="true" />
            <span>切换到播放画面</span>
          </button>
        ) : (
          <button type="button" className="btn-quiet small" onClick={openPlayer}>
            打开播放窗口
          </button>
        )}
        <button type="button" className="icon-btn glass" data-tour="topbar-settings" onClick={() => openSettings()} aria-label="设置" title="设置">
          <Icon name="gear" />
        </button>
      </header>

      <Intake
        mode="window"
        playerPresented={workspace.playerPresented}
        onOpenPlayer={openPlayer}
        onClose={openPlayer}
        onSchedule={() => {
          onboarding.notifyScheduleOpened()
          setScheduleOpen(true)
        }}
        onFavorites={() => setFavorites(true)}
        onSearch={(pickedRole) => setSearchTarget(pickedRole)}
        tourLockInput={onboarding.lockIntakeInput}
        onTourLockedInputClick={onboarding.notifyLockedInputClicked}
        onStartOnboarding={onboarding.startManualTour}
        onSourceSubmitted={onboarding.notifyIntakeSourceSubmitted}
      />

      <NotificationCenter />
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
        <LiveSearchSheet targetRole={searchTarget} onClose={() => setSearchTarget(undefined)} />
      )}
      {scheduleOpen && (
        <ScheduleSheet
          onWatch={(url) => {
            onboarding.notifyScheduleWatched()
            void loader.loadInput('official', url)
          }}
          onClose={() => {
            setScheduleOpen(false)
            onboarding.notifyScheduleClosed()
          }}
        />
      )}
      {settingsAt && (
        <SettingsSheet
          target={settingsAt}
          room={null}
          onClose={() => setSettingsAt(null)}
          onWatch={(room) => void loader.loadInput('commentary', room, 'douyu')}
          onFill={(text) => void apiClient.feature('dispatchPlayerAction', { kind: 'fill-chat', text })}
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
      <EmbeddedLoginOverlay state={embeddedLogin} />
    </div>
  )
}
