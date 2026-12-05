/**
 * Standalone Start Menu window (`/start`): adding streams, CS2 schedule, favorites, and settings
 * live in their own desktop window, decoupled from the playback window.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { LAST_SOURCES_STORAGE_KEY, loadLastSources } from '../app/lastSources'
import { remembered } from '../app/remembered'
import { useSession } from '../app/SessionContext'
import { hasDirectOptions, hasExplicitDirectHeaders, validateDirectOptions, type DirectStreamOptions } from '../core/directStream'
import { displayError } from '../core/errorDetails'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { parseSourceInput } from '../core/mediaSources'
import { isRtmpScheme } from '../core/rtmpUrl'
import { parseRoomInput, type RoomPlatform } from '../core/sourceDanmaku'
import { SOURCE_ROLES, type MediaDescriptor, type SourceRole } from '../core/types'
import {
  createEmptyWorkspaceSlots,
  type WorkspaceSnapshot,
} from '../../electron/workspaceContracts'
import { setNoticeSink, syncLiveNotices } from './douyu/followingNotices'
import { Favorites } from './favorites/Favorites'
import { Intake } from './Intake'
import { Icon } from './kit'
import { EmbeddedLoginOverlay, useEmbeddedLoginState } from './login/EmbeddedLogin'
import { refreshLoginStatus } from './login/status'
import { ScheduleSheet } from './schedule/ScheduleSheet'
import { prefetchSchedule } from './schedule/store'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import { LoaderContext, useSourceLoader, type Loader, type RoleLoad, type RoleProblem, type SlotMediaView } from './sources'
import { Toasts } from './Toasts'
import { StartupUpdatePrompt } from './about/AppUpdate'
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
  problem: RoleProblem | null
}

const EMPTY_LOCAL: LocalRoleOverride = { busy: false, loggingIn: false, problem: null }

function RemoteSourceLoaderProvider({ workspace, onOpenSettings, children }: {
  workspace: WorkspaceSnapshot
  onOpenSettings: (target: SettingsTarget) => void
  children: React.ReactNode
}): React.ReactNode {
  const session = useSession()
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
  const generations = useRef<Record<SourceRole, number>>({ official: 0, commentary: 0 })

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
    const parsed = parseSourceInput(roomInput)
    if (!parsed.ok) {
      patchLocal(role, { problem: { message: parsed.message, reason: parsed.reason, ok: false } })
      return false
    }
    const direct = parsed.platform === 'direct' && hasDirectOptions(validatedDirect) ? validatedDirect : undefined
    asked.current[role] = { input, platform, ...(direct ? { direct } : {}) }
    const generation = ++generations.current[role]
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
        patchLocal(role, { problem: displayError(result, '无法打开播放窗口，请重试') })
        return false
      }
      return result.value.ok
    } catch (error) {
      if (generation === generations.current[role]) {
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
    patchLocal(role, { problem: null })
    if (workspaceRef.current.slots[role].problem) {
      void apiClient.feature('dispatchPlayerAction', { kind: 'clear-problem', role })
    }
  }, [patchLocal])

  const cancelLoad = useCallback((role: SourceRole) => {
    const wasBusy = localRef.current[role].busy || workspaceRef.current.slots[role].busy
    ++generations.current[role]
    patchLocal(role, { busy: false, problem: null })
    if (workspaceRef.current.playerOpen || wasBusy) {
      void apiClient.feature('dispatchPlayerAction', { kind: 'cancel-load', role })
    }
  }, [patchLocal])

  const retry = useCallback(async (role: SourceRole): Promise<boolean> => {
    if (localRef.current[role].loggingIn) return false
    const buffer = session.snapshot.buffers[role]
    const canRetryWhileBusy = workspaceRef.current.playerOpen
      && (buffer?.state === 'reconnecting' || buffer?.state === 'failed')
    if (localRef.current[role].busy && !canRetryWhileBusy) return false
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

  const login = useCallback(async (role: SourceRole): Promise<void> => {
    const slot = workspaceRef.current.slots[role]
    const platform = slot.login
    if (!platform || localRef.current[role].loggingIn) return
    const generation = generations.current[role]
    const hadProblem = Boolean(slot.problem || localRef.current[role].problem)
    patchLocal(role, { loggingIn: true, problem: null })
    try {
      const result = await apiClient.login(platform)
      if (!result.ok) {
        if (generation === generations.current[role]) {
          patchLocal(role, { problem: result.code === 'login-cancelled' ? null : { ...displayError(result), code: result.code, platform } })
        }
        return
      }
      void refreshLoginStatus()
    } catch (error) {
      if (generation === generations.current[role]) {
        patchLocal(role, { problem: { ...displayError(error, '登录暂时失败，请重试'), code: 'login-failed', platform } })
      }
      return
    } finally {
      patchLocal(role, { loggingIn: false })
    }
    if (hadProblem && generation === generations.current[role]) {
      await retry(role)
    }
  }, [patchLocal, retry])

  const updateToolAndRetry = useCallback(async (role: SourceRole): Promise<void> => {
    if (localRef.current[role].busy || localRef.current[role].loggingIn) return
    if (!workspaceRef.current.playerOpen) {
      const result = await apiClient.updateYtdlp()
      if (result.ok && result.value.update.phase !== 'error' && result.value.update.phase !== 'cancelled') await retry(role)
      return
    }
    const generation = ++generations.current[role]
    patchLocal(role, { busy: true, problem: null })
    try {
      await apiClient.feature('dispatchPlayerAction', { kind: 'update-tool-and-retry', role })
    } finally {
      if (generation === generations.current[role]) patchLocal(role, { busy: false })
    }
  }, [patchLocal, retry])

  useEffect(() => {
    return subscribeLoginStateChanged(({ platforms, action }) => {
      if (action === 'logout') return
      for (const role of SOURCE_ROLES) {
        const slot = workspaceRef.current.slots[role]
        if (!slot.login || !slot.problem || localRef.current[role].busy || localRef.current[role].loggingIn) continue
        if (platforms && !platforms.includes(slot.login)) continue
        void retry(role)
      }
    })
  }, [retry])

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
      return {
        busy: own.busy || remote.busy,
        staleBuffer: null,
        problem: own.problem ?? remoteProblem,
        notes: remote.notes,
        login: own.problem ? null : remote.login,
        signedIn: remote.signedIn,
        loggingIn: own.loggingIn || remote.loggingIn,
        updatingTool: remote.updatingTool,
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
    updateToolAndRetry,
    onOpenSettings,
  ])

  return <LoaderContext.Provider value={value}>{children}</LoaderContext.Provider>
}

export function StartWindow(): React.ReactNode {
  const session = useSession()
  const embeddedLogin = useEmbeddedLoginState()
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot>(INITIAL_WORKSPACE)
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  const [favorites, setFavorites] = useState(false)
  const [scheduleOpen, setScheduleOpen] = useState(false)

  const openSettings = useCallback((section?: SettingsSection, account?: SettingsTarget['account']) => {
    setSettingsAt({ section: section ?? remembered<SettingsSection>('settings:section') ?? 'general', ...(account ? { account } : {}) })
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

  return (
    <div className="studio start-window">
      <RemoteSourceLoaderProvider workspace={workspace} onOpenSettings={setSettingsAt}>
        <StartWindowContent
          workspace={workspace}
          settingsAt={settingsAt}
          setSettingsAt={setSettingsAt}
          favorites={favorites}
          setFavorites={setFavorites}
          scheduleOpen={scheduleOpen}
          setScheduleOpen={setScheduleOpen}
          openSettings={openSettings}
          openPlayer={openPlayer}
          embeddedLogin={embeddedLogin}
        />
      </RemoteSourceLoaderProvider>
    </div>
  )
}

function StartWindowContent({
  workspace,
  settingsAt,
  setSettingsAt,
  favorites,
  setFavorites,
  scheduleOpen,
  setScheduleOpen,
  openSettings,
  openPlayer,
  embeddedLogin,
}: {
  workspace: WorkspaceSnapshot
  settingsAt: SettingsTarget | null
  setSettingsAt: React.Dispatch<React.SetStateAction<SettingsTarget | null>>
  favorites: boolean
  setFavorites: React.Dispatch<React.SetStateAction<boolean>>
  scheduleOpen: boolean
  setScheduleOpen: React.Dispatch<React.SetStateAction<boolean>>
  openSettings: (section?: SettingsSection, account?: SettingsTarget['account']) => void
  openPlayer: () => void
  embeddedLogin: ReturnType<typeof useEmbeddedLoginState>
}): React.ReactNode {
  const loader = useSourceLoader()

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
        <button type="button" className="icon-btn glass" onClick={() => openSettings()} aria-label="设置" title="设置">
          <Icon name="gear" />
        </button>
      </header>

      <Intake
        mode="window"
        playerPresented={workspace.playerPresented}
        onOpenPlayer={openPlayer}
        onClose={openPlayer}
        onSchedule={() => setScheduleOpen(true)}
        onFavorites={() => setFavorites(true)}
      />

      <Toasts />
      <StartupUpdatePrompt />
      {favorites && <Favorites onClose={() => setFavorites(false)} />}
      {scheduleOpen && (
        <ScheduleSheet
          onWatch={(url) => void loader.loadInput('official', url)}
          onClose={() => setScheduleOpen(false)}
        />
      )}
      {settingsAt && (
        <SettingsSheet
          target={settingsAt}
          room={null}
          onClose={() => setSettingsAt(null)}
          onWatch={(room) => void loader.loadInput('commentary', room, 'douyu')}
          onFill={(text) => void apiClient.feature('dispatchPlayerAction', { kind: 'fill-chat', text })}
        />
      )}
      <EmbeddedLoginOverlay state={embeddedLogin} />
    </div>
  )
}
