import { useSyncExternalStore } from 'react'
import { apiClient } from '../app/apiClient'
import { remember, useRemembered } from '../app/remembered'
import { displayError, errorDetails } from '../core/errorDetails'
import { ErrorDetailsButton, ErrorText, useErrorState } from '../ui/ErrorDetails'
import { Icon, Segmented, Switch, useSlidingIndicator } from '../studio/kit'
import { InlineConfirm, InlineConfirmButtons } from '../studio/InlineConfirm'
import { ReadError } from '../studio/ReadError'
import {
  applyScrollOffsets,
  canAnimateElement,
  cancelSlotGhost,
  cloneVisualSubtree,
  EASE_EXIT,
  EASE_OUT,
  scheduleSlotGhost,
} from '../studio/motion'
import { accountName, douyuLiveStore, roomTaskStartBlock, useDouyu } from '../studio/douyu/useDouyu'
import { useTaskActions } from '../studio/douyu/taskActions'
import { LaneLine, TaskFormButtons, startsOnSubmit } from '../studio/douyu/taskUi'
import { colorForIndex } from '../../server/danmaku/douyuProtocol'
import { isDouyuActivityKind } from '../../server/douyu/types'
import { readMessageSchedule } from '../../server/douyu/taskConfig'
import { composeMessage, LOCAL_MESSAGE_TEMPLATES, MessageCompositionError } from '../core/messageComposition'
import { installSharedPluginModules } from './sharedModules'
import type {
  PluginAccountSubTabContribution,
  PluginCallResult,
  PluginDockActionContribution,
  PluginDockSlotState,
  PluginEventPayload,
  PluginFollowingProviderContribution,
  PluginFrontendContext,
  PluginFrontendModule,
  PluginGiftExtensionContribution,
  PluginGiftProviderContribution,
  PluginPlatformCatalogEntry,
  PluginRuntimeSnapshot,
  PluginSettingsSectionContribution,
  PluginSimpleSlotContribution,
  PluginSummary,
} from '../../packages/plugin-sdk'

export interface RegisteredSettingsSection {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginSettingsSectionContribution
}

export interface RegisteredAccountSubTab {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginAccountSubTabContribution
}

export interface RegisteredPlayerDockAction {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginDockActionContribution
}

export interface RegisteredSimpleSlot {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginSimpleSlotContribution
}

export interface RegisteredFollowingProvider {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginFollowingProviderContribution
}

export interface RegisteredGiftProvider {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginGiftProviderContribution
}

export interface RegisteredGiftExtension {
  readonly pluginId: string
  readonly generation: number
  readonly key: string
  readonly contribution: PluginGiftExtensionContribution
}

export interface PluginHostViewSnapshot {
  readonly initialized: boolean
  readonly runtime: PluginRuntimeSnapshot
  readonly platforms: readonly PluginPlatformCatalogEntry[]
  readonly builtinPlatformsEnabled: boolean
  readonly frontendErrors: Readonly<Record<string, string>>
  readonly reloadingIds: readonly string[]
  readonly settingsSections: readonly RegisteredSettingsSection[]
  readonly accountSubTabs: readonly RegisteredAccountSubTab[]
  readonly playerDockActions: readonly RegisteredPlayerDockAction[]
  readonly chatHeaderActions: readonly RegisteredSimpleSlot[]
  readonly playerOverlays: readonly RegisteredSimpleSlot[]
  readonly followingProviders: readonly RegisteredFollowingProvider[]
  readonly giftProviders: readonly RegisteredGiftProvider[]
  readonly giftExtensions: readonly RegisteredGiftExtension[]
  readonly version: number
}

const EMPTY_RUNTIME: PluginRuntimeSnapshot = {
  safeMode: false,
  hostState: 'idle',
  crashCount: 0,
  plugins: [],
  platforms: [],
  builtinPlatformsEnabled: false,
}

interface MountedFrontend {
  readonly pluginId: string
  readonly generation: number
  readonly module: PluginFrontendModule
  readonly disposers: Array<() => void>
  readonly styleLinks: HTMLLinkElement[]
}

export type PluginModuleImporter = (url: string) => Promise<unknown>

const defaultImporter: PluginModuleImporter = (url: string) => import(/* @vite-ignore */ url)

function isPluginRuntimeSnapshot(value: unknown): value is PluginRuntimeSnapshot {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return typeof rec.safeMode === 'boolean' && Array.isArray(rec.plugins)
}

export class RendererPluginHost {
  private runtime: PluginRuntimeSnapshot = EMPTY_RUNTIME
  private initialized = false
  private initialRefreshPromise: Promise<void> | null = null
  private readonly initWaiters = new Set<() => void>()
  private readonly mounted = new Map<string, MountedFrontend>()
  private readonly loadingGen = new Map<string, number>()
  private readonly reloading = new Set<string>()
  private readonly frontendErrors = new Map<string, string>()
  private readonly eventListeners = new Map<string, Map<string, Set<(data: unknown) => void>>>()
  private readonly listeners = new Set<() => void>()

  private settingsSections: RegisteredSettingsSection[] = []
  private accountSubTabs: RegisteredAccountSubTab[] = []
  private playerDockActions: RegisteredPlayerDockAction[] = []
  private chatHeaderActions: RegisteredSimpleSlot[] = []
  private playerOverlays: RegisteredSimpleSlot[] = []
  private followingProviders: RegisteredFollowingProvider[] = []
  private giftProviders: RegisteredGiftProvider[] = []
  private giftExtensions: RegisteredGiftExtension[] = []

  private version = 0
  private cachedSnapshot: PluginHostViewSnapshot | null = null
  private started = false
  private unsubscribeFeatures: (() => void) | null = null
  private extraUiKit: Record<string, unknown> = {}
  private importer: PluginModuleImporter = defaultImporter

  /** Allows core UI modules (like DouyuDesk helpers) to register extra shared UI kit pieces cleanly. */
  registerUiKit(kit: Record<string, unknown>): void {
    this.extraUiKit = { ...this.extraUiKit, ...kit }
  }

  /** Test hook for deterministic module importing in Vitest/jsdom. */
  setImporter(importer: PluginModuleImporter): void {
    this.importer = importer
  }

  start(): void {
    if (this.started) return
    this.started = true
    installSharedPluginModules()
    this.unsubscribeFeatures = apiClient.subscribeFeatures((event) => {
      if (event.topic === 'plugins-state' && isPluginRuntimeSnapshot(event.data)) {
        this.applyRuntimeSnapshot(event.data)
      } else if (event.topic === 'plugin-event' && event.data && typeof event.data === 'object') {
        this.dispatchPluginEvent(event.data as PluginEventPayload)
      }
    })
    const pending = this.refresh()
    if (!this.initialized) {
      this.initialRefreshPromise = pending
    }
  }

  async refresh(): Promise<void> {
    try {
      const res = await apiClient.feature('getPluginsState', undefined)
      if (res.ok && isPluginRuntimeSnapshot(res.value)) {
        this.applyRuntimeSnapshot(res.value)
      }
    } catch {
      // Ignore outside desktop environment (e.g. standalone unit test without bridge).
    } finally {
      this.markInitialized()
    }
  }

  /** True while cold-start initialization (`start()` / `refresh()`) is still in flight. */
  hasPendingInit(): boolean {
    return !this.initialized && this.initialRefreshPromise !== null
  }

  /**
   * Resolves once the initial plugin/platform catalog has settled, or after `timeoutMs`
   * without throwing so callers can proceed safely even if the bridge is slow/unavailable.
   */
  async whenReady(timeoutMs = 1_500): Promise<PluginHostViewSnapshot> {
    if (this.initialized) return this.getSnapshot()
    if (!this.initialRefreshPromise) {
      this.initialRefreshPromise = this.refresh()
    }
    if (this.initialized) return this.getSnapshot()
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.initWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, Math.max(0, timeoutMs))
      this.initWaiters.add(done)
      void this.initialRefreshPromise?.finally(done)
    })
    return this.getSnapshot()
  }

  private markInitialized(): void {
    const changed = !this.initialized
    this.initialized = true
    this.initialRefreshPromise = null
    for (const resolve of [...this.initWaiters]) {
      this.initWaiters.delete(resolve)
      resolve()
    }
    if (changed) this.notify()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): PluginHostViewSnapshot => {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = {
        initialized: this.initialized,
        runtime: this.runtime,
        platforms: this.runtime.platforms ? [...this.runtime.platforms] : [],
        builtinPlatformsEnabled: this.runtime.builtinPlatformsEnabled ?? false,
        frontendErrors: Object.fromEntries(this.frontendErrors.entries()),
        reloadingIds: [...this.reloading],
        settingsSections: [...this.settingsSections].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100)),
        accountSubTabs: [...this.accountSubTabs].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100)),
        playerDockActions: [...this.playerDockActions].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100)),
        chatHeaderActions: [...this.chatHeaderActions].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100)),
        playerOverlays: [...this.playerOverlays].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100)),
        followingProviders: [...this.followingProviders].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100)),
        giftProviders: [...this.giftProviders].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100) || a.key.localeCompare(b.key)),
        giftExtensions: [...this.giftExtensions].sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100) || a.key.localeCompare(b.key)),
        version: this.version,
      }
    }
    return this.cachedSnapshot
  }

  applyRuntimeSnapshot(next: PluginRuntimeSnapshot): void {
    this.runtime = next
    this.initialized = true
    this.initialRefreshPromise = null
    for (const resolve of [...this.initWaiters]) {
      this.initWaiters.delete(resolve)
      resolve()
    }
    const desired = new Map<string, PluginSummary>()
    if (!next.safeMode) {
      for (const plugin of next.plugins) {
        if (plugin.enabled && plugin.status !== 'error' && (plugin.hasFrontend || plugin.styles.length > 0)) {
          desired.set(plugin.id, plugin)
        }
      }
    }

    // Revoke in-flight loads for disabled, removed, or superseded plugins before checking mounted ones.
    for (const [id, gen] of [...this.loadingGen.entries()]) {
      const target = desired.get(id)
      if (!target || target.generation !== gen) {
        this.loadingGen.delete(id)
        if (!target) this.reloading.delete(id)
      }
    }

    // Unmount removed or disabled plugins immediately; track transient reload transitions.
    for (const [id, active] of [...this.mounted.entries()]) {
      const target = desired.get(id)
      if (!target) {
        this.reloading.delete(id)
        this.unmountFrontend(id)
      } else if (target.generation !== active.generation) {
        this.reloading.add(id)
        this.unmountFrontend(id)
      }
    }

    for (const [id, plugin] of desired.entries()) {
      const active = this.mounted.get(id)
      if (active && active.generation === plugin.generation) continue
      if (this.loadingGen.get(id) === plugin.generation) continue
      void this.mountFrontend(plugin)
    }

    // Clear stale frontend errors for disabled/uninstalled plugins.
    for (const id of [...this.frontendErrors.keys()]) {
      if (!desired.has(id)) this.frontendErrors.delete(id)
    }

    this.notify()
  }

  /** Reset all runtime state (used by unit tests). */
  resetForTest(): void {
    this.unsubscribeFeatures?.()
    this.unsubscribeFeatures = null
    this.started = false
    this.initialized = false
    this.initialRefreshPromise = null
    for (const resolve of [...this.initWaiters]) {
      this.initWaiters.delete(resolve)
      resolve()
    }
    for (const id of [...this.mounted.keys()]) this.unmountFrontend(id)
    this.loadingGen.clear()
    this.reloading.clear()
    this.frontendErrors.clear()
    this.eventListeners.clear()
    this.runtime = EMPTY_RUNTIME
    this.importer = defaultImporter
    this.notify()
  }

  private async mountFrontend(plugin: PluginSummary): Promise<void> {
    const { id, generation } = plugin
    this.loadingGen.set(id, generation)
    this.frontendErrors.delete(id)

    const styleLinks: HTMLLinkElement[] = []
    const disposers: Array<() => void> = []
    const stagedCommits: Array<() => void> = []
    const activationState = { active: true, committed: false }

    const mountStyles = () => {
      if (typeof document === 'undefined' || !document.head) return
      for (const cssPath of plugin.styles) {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = pluginAssetUrl(id, generation, cssPath)
        link.dataset.fy1Plugin = id
        link.dataset.fy1Gen = String(generation)
        document.head.appendChild(link)
        styleLinks.push(link)
      }
    }

    const cleanupPartial = () => {
      activationState.active = false
      stagedCommits.length = 0
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* Ignore cleanup errors. */ }
      }
      for (const link of styleLinks.splice(0)) {
        try { link.remove() } catch { /* Ignore DOM removal errors. */ }
      }
    }

    try {
      let mod: PluginFrontendModule = { activate: () => {} }
      if (plugin.hasFrontend && plugin.frontendEntry) {
        const url = pluginAssetUrl(id, generation, plugin.frontendEntry)
        const imported = await this.importer(url) as Partial<PluginFrontendModule> & { default?: Partial<PluginFrontendModule> }
        // Guard against stale async imports finishing after a newer reload/disable.
        if (this.loadingGen.get(id) !== generation || this.runtime.safeMode) {
          cleanupPartial()
          return
        }
        const candidate = typeof imported?.activate === 'function' ? imported : imported?.default
        if (!candidate || typeof candidate.activate !== 'function') {
          throw new Error('前端入口未导出 activate(ctx) 函数')
        }
        mod = candidate as PluginFrontendModule
      }

      if (this.loadingGen.get(id) !== generation || this.runtime.safeMode) {
        cleanupPartial()
        return
      }

      mountStyles()
      const ctx = this.createFrontendContext(plugin, disposers, stagedCommits, activationState)
      await mod.activate(ctx)

      if (this.loadingGen.get(id) !== generation || this.runtime.safeMode) {
        try { await mod.deactivate?.() } catch { /* Ignore stale deactivate error. */ }
        cleanupPartial()
        return
      }

      this.mounted.set(id, { pluginId: id, generation, module: mod, disposers, styleLinks })
      activationState.committed = true
      for (const commit of stagedCommits.splice(0)) commit()
      this.reloading.delete(id)
      this.notify()
    } catch (error) {
      cleanupPartial()
      if (this.loadingGen.get(id) === generation) {
        this.loadingGen.delete(id)
        this.frontendErrors.set(id, error instanceof Error ? error.message : String(error))
        this.reloading.delete(id)
        this.notify()
      }
    }
  }

  private unmountFrontend(pluginId: string): void {
    this.loadingGen.delete(pluginId)
    const entry = this.mounted.get(pluginId)
    if (!entry) return
    this.mounted.delete(pluginId)
    try {
      void Promise.resolve(entry.module.deactivate?.()).catch(() => {})
    } catch { /* Isolate plugin deactivate errors. */ }
    for (const dispose of entry.disposers) {
      try { dispose() } catch { /* Isolate slot cleanup errors. */ }
    }
    for (const link of entry.styleLinks) {
      try { link.remove() } catch { /* Ignore DOM removal errors. */ }
    }
    this.eventListeners.delete(pluginId)
  }

  private isGenerationLive(pluginId: string, generation: number, committed: boolean): boolean {
    if (this.runtime.safeMode) return false
    if (committed) return this.mounted.get(pluginId)?.generation === generation
    return this.loadingGen.get(pluginId) === generation
  }

  private createFrontendContext(
    plugin: PluginSummary,
    disposers: Array<() => void>,
    stagedCommits: Array<() => void>,
    activationState: { active: boolean; committed: boolean },
  ): PluginFrontendContext {
    const { id: pluginId, version, generation } = plugin

    const register = <T extends { pluginId: string; key: string }>(
      getList: () => T[],
      setList: (next: T[]) => void,
      item: T,
      stageUntilCommitted = false,
    ): (() => void) => {
      if (!activationState.active || !this.isGenerationLive(pluginId, generation, activationState.committed)) {
        return () => {}
      }
      let active = true
      let inserted = false
      const commit = () => {
        if (!active || !activationState.active || !this.isGenerationLive(pluginId, generation, activationState.committed)) {
          return
        }
        const next = getList().filter(existing => existing.key !== item.key)
        next.push(item)
        setList(next)
        inserted = true
      }
      if (stageUntilCommitted && !activationState.committed) {
        stagedCommits.push(commit)
      } else {
        commit()
        if (inserted) this.notify()
      }
      const release = () => {
        if (!active) return
        active = false
        if (inserted) {
          inserted = false
          setList(getList().filter(existing => existing !== item))
          this.notify()
        }
      }
      disposers.push(release)
      return release
    }

    const ui: Record<string, unknown> = {
      Icon,
      Segmented,
      Switch,
      ErrorText,
      ErrorDetailsButton,
      useErrorState,
      InlineConfirm,
      InlineConfirmButtons,
      ReadError,
      LaneLine,
      TaskFormButtons,
      startsOnSubmit,
      useSlidingIndicator,
      useRemembered,
      remember,
      useDouyu,
      douyuLive: {
        getSnapshot: douyuLiveStore.getSnapshot,
        subscribe: douyuLiveStore.subscribe,
        refresh: douyuLiveStore.refresh,
      },
      accountName,
      roomTaskStartBlock,
      useTaskActions,
      displayError,
      errorDetails,
      colorForIndex,
      isDouyuActivityKind,
      readMessageSchedule,
      composeMessage,
      LOCAL_MESSAGE_TEMPLATES,
      isMessageTooLongError: (err: unknown) => err instanceof MessageCompositionError && err.code === 'too-long',
      resolveDouyuRoom: (input: string) => apiClient.resolveDouyuRoom(input),
      loginDouyuYuba: (id: string) => apiClient.loginDouyuYubaAccount(id),
      douyuTasksApi: {
        create: (input: Parameters<typeof apiClient.createDouyuTask>[0]) => apiClient.createDouyuTask(input),
        start: (id: string) => apiClient.startDouyuTask(id),
        pause: (id: string) => apiClient.pauseDouyuTask(id),
        remove: (id: string) => apiClient.removeDouyuTask(id),
        setPolicy: (id: string, policy: Parameters<typeof apiClient.setDouyuTaskPolicy>[1]) => apiClient.setDouyuTaskPolicy(id, policy),
        retainRoom: (room: string, retain: boolean) => apiClient.retainDouyuTaskRoom(room, retain),
        openRoom: (id: string) => apiClient.openDouyuTaskRoom(id),
        getActivityOptions: () => apiClient.feature('getDouyuActivityOptions', undefined),
        setActivityOptions: (next: unknown) => apiClient.feature('setDouyuActivityOptions', next as never),
      },
      motion: {
        applyScrollOffsets,
        canAnimateElement,
        cancelSlotGhost,
        cloneVisualSubtree,
        EASE_EXIT,
        EASE_OUT,
        scheduleSlotGhost,
      },
      ...this.extraUiKit,
    }

    return {
      pluginId,
      version,
      generation,
      invoke: <TResult = unknown>(method: string, args?: unknown): Promise<PluginCallResult<TResult>> =>
        apiClient.feature('pluginInvoke', { pluginId, method, args }) as Promise<PluginCallResult<TResult>>,
      subscribe: (topic: string, listener: (data: unknown) => void): (() => void) => {
        let byTopic = this.eventListeners.get(pluginId)
        if (!byTopic) {
          byTopic = new Map()
          this.eventListeners.set(pluginId, byTopic)
        }
        let set = byTopic.get(topic)
        if (!set) {
          set = new Set()
          byTopic.set(topic, set)
        }
        set.add(listener)
        const off = () => { set?.delete(listener) }
        disposers.push(off)
        return off
      },
      slots: {
        registerSettingsSection: (contribution) => register(
          () => this.settingsSections,
          (next) => { this.settingsSections = next },
          { pluginId, generation, key: `${pluginId}:${contribution.id}`, contribution },
        ),
        registerAccountSubTab: (contribution) => register(
          () => this.accountSubTabs,
          (next) => { this.accountSubTabs = next },
          { pluginId, generation, key: `${pluginId}:${contribution.platform}:${contribution.id}`, contribution },
        ),
        registerPlayerDockAction: (contribution) => register(
          () => this.playerDockActions,
          (next) => { this.playerDockActions = next },
          { pluginId, generation, key: `${pluginId}:${contribution.id}`, contribution },
        ),
        registerChatHeaderAction: (contribution) => register(
          () => this.chatHeaderActions,
          (next) => { this.chatHeaderActions = next },
          { pluginId, generation, key: `${pluginId}:${contribution.id}`, contribution },
        ),
        registerPlayerOverlay: (contribution) => register(
          () => this.playerOverlays,
          (next) => { this.playerOverlays = next },
          { pluginId, generation, key: `${pluginId}:${contribution.id}`, contribution },
        ),
        registerFollowingProvider: (contribution) => register(
          () => this.followingProviders,
          (next) => { this.followingProviders = next },
          { pluginId, generation, key: `${pluginId}:${contribution.id}`, contribution },
          true,
        ),
        registerGiftProvider: (contribution) => register(
          () => this.giftProviders,
          (next) => { this.giftProviders = next },
          { pluginId, generation, key: `${pluginId}:${contribution.platform}:${contribution.id}`, contribution },
        ),
        registerGiftExtension: (contribution) => register(
          () => this.giftExtensions,
          (next) => { this.giftExtensions = next },
          { pluginId, generation, key: `${pluginId}:${contribution.platform}:${contribution.id}`, contribution },
        ),
      },
      ui,
    }
  }

  private dispatchPluginEvent(payload: PluginEventPayload): void {
    const byTopic = this.eventListeners.get(payload.pluginId)
    const set = byTopic?.get(payload.topic)
    if (!set) return
    for (const listener of [...set]) {
      try { listener(payload.data) } catch { /* Isolate subscriber failure. */ }
    }
  }

  private notify(): void {
    this.version += 1
    this.cachedSnapshot = null
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* Isolate store listener errors. */ }
    }
  }
}

export function pluginAssetUrl(pluginId: string, generation: number, relativePath: string): string {
  const encodedPath = relativePath.split('/').map(encodeURIComponent).join('/')
  return `app://app/plugins/${encodeURIComponent(pluginId)}/${generation}/${encodedPath}`
}

export const DEFAULT_DOCK_SLOT_STATE: PluginDockSlotState = {
  visible: true,
  retain: false,
  busy: false,
  canClose: true,
}

export function getDynamicPlatformLabels(
  source: Pick<PluginHostViewSnapshot, 'platforms'> | readonly Pick<PluginPlatformCatalogEntry, 'id' | 'label'>[],
): Record<string, string> {
  const entries = Array.isArray(source) ? source : (source as Pick<PluginHostViewSnapshot, 'platforms'>).platforms
  const labels: Record<string, string> = {}
  for (const entry of entries) {
    const label = entry.label?.trim()
    if (entry.id && label) labels[entry.id] = label
  }
  return labels
}

export const pluginHost = new RendererPluginHost()

export function usePluginHost(): PluginHostViewSnapshot {
  return useSyncExternalStore(pluginHost.subscribe, pluginHost.getSnapshot, pluginHost.getSnapshot)
}
