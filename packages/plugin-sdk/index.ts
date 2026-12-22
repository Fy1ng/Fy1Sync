/**
 * Fy1Sync Open Plugin SDK v1 shared contract.
 * Pure TypeScript types and runtime-agnostic helpers shared across Main, UtilityProcess,
 * Renderer, and external plugin packages. Must NEVER import Node or Electron modules.
 */

export const OPEN_PLUGIN_SCHEMA_VERSION = 1 as const
export const OPEN_PLUGIN_API_VERSION = 1 as const

export type PluginSourceKind = 'installed' | 'dev'
export type PluginRuntimeState = 'enabled' | 'disabled' | 'error'
export type PluginHostProcessState = 'idle' | 'starting' | 'running' | 'restarting' | 'faulted'
export type PluginLogLevel = 'info' | 'warn' | 'error'

export interface PluginManifest {
  readonly schemaVersion: typeof OPEN_PLUGIN_SCHEMA_VERSION
  readonly apiVersion?: typeof OPEN_PLUGIN_API_VERSION
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description?: string
  readonly author?: string
  readonly homepage?: string
  readonly license?: string
  readonly backend?: string
  readonly frontend?: string
  readonly styles?: readonly string[]
}

export interface PluginSummary {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description?: string
  readonly author?: string
  readonly homepage?: string
  readonly license?: string
  readonly source: PluginSourceKind
  readonly sourcePath: string
  readonly enabled: boolean
  readonly status: PluginRuntimeState
  readonly generation: number
  readonly hasBackend: boolean
  readonly hasFrontend: boolean
  readonly frontendEntry?: string
  readonly styles: readonly string[]
  readonly lastError?: string
  readonly installedAt: number
  readonly updatedAt: number
}

export interface PluginPackagePreview {
  readonly requestId: string
  readonly filePath: string
  readonly fileName: string
  readonly fileSize: number
  readonly valid: boolean
  readonly error?: string
  readonly manifest?: {
    readonly id: string
    readonly name: string
    readonly version: string
    readonly description?: string
    readonly author?: string
    readonly homepage?: string
    readonly license?: string
    readonly hasBackend: boolean
    readonly hasFrontend: boolean
  }
  readonly existing?: {
    readonly version: string
    readonly source: PluginSourceKind
    readonly enabled: boolean
  }
}

export interface PluginLogEntry {
  readonly timestamp: number
  readonly pluginId: string
  readonly level: PluginLogLevel
  readonly message: string
  readonly detail?: unknown
}

export interface PluginRuntimeSnapshot {
  readonly safeMode: boolean
  readonly safeModeReason?: string
  readonly hostState: PluginHostProcessState
  readonly hostError?: string
  readonly crashCount: number
  readonly plugins: readonly PluginSummary[]
}

export interface PluginEventPayload {
  readonly pluginId: string
  readonly topic: string
  readonly data: unknown
}

export interface PluginResultOk<T> {
  readonly ok: true
  readonly value: T
}

export interface PluginResultError {
  readonly ok: false
  readonly code: string
  readonly message: string
  readonly detail?: unknown
}

export type PluginCallResult<T> = PluginResultOk<T> | PluginResultError

/** Structured HTTP request executed through Main's proxy-aware networking layer. */
export interface PluginNetRequest {
  readonly url: string
  readonly method?: 'GET' | 'POST' | 'HEAD' | 'PUT' | 'DELETE'
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs?: number
  readonly redirect?: 'follow' | 'manual'
  /** Optional Douyu account ID whose cookies should be injected right before dispatch. */
  readonly douyuAccountId?: string
  /** Optional active write-lease ID; marks the lease submitted right before dispatch. */
  readonly leaseId?: string
  /** Optional cancellation token ID bound to an abortable host request. */
  readonly requestId?: string
}

export interface PluginNetResponse {
  readonly status: number
  readonly ok: boolean
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly bodyText: string
  readonly dispatched: boolean
}

export interface DouyuWriteLeaseContext {
  readonly accountId: string
  readonly originRoom: string | null
  readonly rooms: readonly string[]
  readonly scope?: 'account' | 'room'
  readonly policy?: 'foreground' | 'background-unlocked' | 'background-locked'
}

export type DouyuWriteLeaseAcquireResult =
  | {
      readonly status: 'granted'
      readonly operationId: string
      readonly leaseId: string
      readonly workerGeneration: number
    }
  | {
      readonly status: 'busy' | 'unavailable' | 'cancelled'
      readonly operationId: string
    }

export interface DouyuWriteLeaseStatus {
  readonly operationId: string
  readonly state: 'queued' | 'granted' | 'submitted' | 'settled'
  readonly submitted: boolean
  readonly inFlight: number
  readonly aborted: boolean
  readonly settled: boolean
  readonly error?: string
}

export interface DouyuVersionedAccountsSnapshot {
  readonly accountEpoch: number
  readonly snapshot: unknown
}

export interface DouyuVersionedTasksSnapshot {
  readonly roomEpoch: number
  readonly writeEpoch: number
  readonly snapshot: unknown
}

export interface DouyuGiftPriceItem {
  readonly kind: 'gift'
  readonly id: string
  readonly amountMinor: number
  readonly currency: 'YUCHI'
  readonly checkedAt: number
  readonly source: string
}

export interface PluginBackendContext {
  readonly pluginId: string
  readonly version: string
  readonly dataDir: string
  readonly manifest: PluginManifest
  handle<TArgs = unknown, TResult = unknown>(
    method: string,
    handler: (args: TArgs) => Promise<TResult> | TResult,
  ): () => void
  emit(topic: string, data: unknown): void
  onHostEvent(topic: string, listener: (data: unknown) => void): () => void
  readonly log: {
    info(message: string, detail?: unknown): void
    warn(message: string, detail?: unknown): void
    error(message: string, detail?: unknown): void
  }
  readonly storage: {
    readonly dir: string
    readJson<T = unknown>(relativeFile: string): Promise<T | undefined>
    writeJson(relativeFile: string, value: unknown): Promise<void>
    quarantineCorrupt(relativeFile: string): Promise<string | null>
  }
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  /** Transitional Douyu runtime bridge while core still hosts base Douyu login & room tasks. */
  readonly douyu: {
    getAccountsSnapshot(): Promise<DouyuVersionedAccountsSnapshot>
    getTasksSnapshot(): Promise<DouyuVersionedTasksSnapshot>
    isAccountReady(accountId: string): Promise<{ ready: boolean; accountEpoch: number }>
    getCookieHeader(accountId: string, url: string): Promise<string | null>
    resolveRoom(input: string): Promise<unknown>
    readFollowedRooms(accountId: string): Promise<unknown>
    inspectBalance(accountId: string, room: string): Promise<unknown>
    readBadgeAges(accountId: string): Promise<unknown>
    reportGiftPrices(room: string, prices: readonly DouyuGiftPriceItem[]): Promise<void>
    readLegacyAutomations(): Promise<{ exists: boolean; raw?: unknown; corrupt?: boolean }>
    acquireWriteLease(context: DouyuWriteLeaseContext, signal?: AbortSignal): Promise<DouyuWriteLeaseAcquireResult>
    cancelWriteLease(operationId: string): Promise<{ cancelled: boolean; submitted: boolean }>
    releaseWriteLease(leaseId: string): Promise<{ released: boolean; settled: boolean }>
    getWriteLeaseStatus(operationId: string): Promise<DouyuWriteLeaseStatus | null>
  }
}

export interface PluginBackendModule {
  activate(ctx: PluginBackendContext): Promise<void> | void
  deactivate?(): Promise<void> | void
}

/** Renderer slot models. */

export interface PluginPlayerContext {
  readonly chatRoom: string | null
  readonly douyuRoom: string | null
  readonly danmakuConnected: boolean
}

export interface PluginDockSlotState {
  /** Whether the dock trigger icon button is shown. */
  readonly visible: boolean
  /** Whether an already-open panel must stay mounted even if trigger context disappears. */
  readonly retain: boolean
  /** Whether an in-flight action blocks competing panels, Escape, or shortcuts. */
  readonly busy: boolean
  /** Whether Escape, outside-click, or close button may close the panel right now. */
  readonly canClose: boolean
}

export interface PluginSettingsOpenTarget {
  readonly account?: string
  readonly subTab?: string
  readonly pluginId?: string
  readonly pluginSubTab?: string
  readonly general?: string
  readonly focusGroup?: string
}

export interface PluginDockRenderProps {
  readonly player: PluginPlayerContext
  readonly open: boolean
  readonly setOpen: (next: boolean) => void
  readonly openSettings: (section?: string, target?: PluginSettingsOpenTarget) => void
  readonly updateSlotState: (patch: Partial<PluginDockSlotState>) => void
  readonly notify: (kind: 'info' | 'error', text: string) => void
}

export interface PluginDockActionContribution {
  readonly id: string
  readonly order?: number
  readonly label: string
  readonly description?: string
  /** Optional standalone icon preview rendered inside the horizontal dock customizer. */
  renderIcon?(): unknown
  getInitialState?(player: PluginPlayerContext): PluginDockSlotState
  /** Evaluated synchronously when player context changes while the panel is closed or open. */
  resolveState?(player: PluginPlayerContext, current: PluginDockSlotState): PluginDockSlotState
  renderButton(props: PluginDockRenderProps): unknown
  renderPanel(props: PluginDockRenderProps): unknown
}

export interface PluginAccountSubTabProps {
  readonly platform: string
  readonly room: string | null
  readonly onWatch: (room: string) => void
  readonly onCloseSettings?: () => void
}

export interface PluginAccountSubTabContribution {
  readonly id: string
  readonly platform: string
  readonly label: string
  readonly order?: number
  render(props: PluginAccountSubTabProps): unknown
}

export interface PluginSettingsSectionProps {
  readonly room: string | null
  readonly requestedSubTab?: string
  readonly requestedSubTabToken?: number
  readonly onClose: () => void
  readonly onWatch: (room: string) => void
}

export interface PluginSettingsSubPageMeta {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly keywords?: readonly string[]
}

export interface PluginSettingsSectionContribution {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly keywords?: readonly string[]
  readonly subPages?: readonly PluginSettingsSubPageMeta[]
  readonly icon?: () => unknown
  readonly order?: number
  render(props: PluginSettingsSectionProps): unknown
}

export interface PluginSimpleSlotContribution {
  readonly id: string
  readonly order?: number
  render(props: { readonly player: PluginPlayerContext }): unknown
}

export type PluginFollowedChannelStatus = 'live' | 'offline' | 'replay' | 'unknown'
export type PluginFollowingCoverage = 'all-pages' | 'partial'
export type PluginFollowingFeedScope = 'all' | 'live-only'

export interface PluginFollowedChannel {
  readonly id: string
  readonly platform: string
  readonly input: string
  readonly roomId: string
  readonly nickname: string
  readonly title: string
  readonly avatarUrl?: string | null
  readonly status: PluginFollowedChannelStatus
  readonly startedAt?: number | null
  readonly popularity?: number | null
  readonly area?: string
  readonly url?: string
}

export interface PluginFollowingAccountOption {
  readonly id: string
  readonly label: string
  readonly loggedIn: boolean
  readonly active?: boolean
}

export interface PluginFollowedListResult {
  readonly providerId: string
  readonly platform: string
  readonly accountId?: string
  readonly checkedAt: number
  readonly coverage: PluginFollowingCoverage
  readonly feedScope?: PluginFollowingFeedScope
  readonly channels: readonly PluginFollowedChannel[]
  readonly notice?: string | null
}

export interface PluginFollowingProviderContribution {
  readonly id: string
  readonly platform: string
  readonly label: string
  readonly order?: number
  /** When true, explicitly requests taking over the built-in following source for this platform. */
  readonly replacesBuiltin?: boolean
  readonly loginTarget?: PluginSettingsOpenTarget
  getAccounts?(): Promise<readonly PluginFollowingAccountOption[]> | readonly PluginFollowingAccountOption[]
  isLoggedIn?(): Promise<boolean> | boolean
  readFollowing(options: {
    readonly accountId?: string
    readonly refresh?: boolean
    readonly signal?: AbortSignal
  }): Promise<PluginFollowedListResult>
}

/** Platform-agnostic native Gift Panel provider & extension contracts. */

export type PluginGiftValueClass = 'verified-free' | 'valuable' | 'unknown'

export interface PluginGiftBalanceItem {
  readonly currency: string
  readonly label: string
  readonly amountMinor: number
  readonly scale: number
  readonly accent?: 'gold' | 'muted'
}

export interface PluginGiftInventoryItem {
  readonly id: string
  readonly name: string
  readonly iconUrl?: string | null
  readonly stock: number
  readonly valueClass: PluginGiftValueClass
  readonly canGift: boolean
  readonly unavailableReason?: string | null
  readonly expireLabel?: string | null
  readonly expireSoon?: boolean
  readonly expiresAt?: number | null
  readonly intimacyLabel?: string | null
  readonly unitValueLabel?: string | null
  readonly batchSupported: boolean
  readonly maxPerSend?: number | null
}

export interface PluginGiftStoreItem {
  readonly id: string
  readonly name: string
  readonly iconUrl?: string | null
  readonly currency: string
  readonly currencyLabel: string
  readonly unitPriceMinor: number
  readonly scale: number
  /** True for any balance-consuming store purchase; native UI always enforces 2-phase confirmation. */
  readonly requiresConfirmation: boolean
  readonly paid: boolean
  readonly available: boolean
  readonly unavailableReason?: string | null
  readonly allowedQuantities?: readonly number[] | null
  readonly countLimit?: number | null
}

export interface PluginGiftSectionState<T> {
  readonly status: 'idle' | 'ready' | 'error'
  readonly items: readonly T[]
  readonly error?: string | null
  readonly errorDetail?: unknown
}

export interface PluginGiftSnapshot {
  readonly checkedAt: number
  readonly balances: PluginGiftSectionState<PluginGiftBalanceItem>
  readonly backpack: PluginGiftSectionState<PluginGiftInventoryItem>
  readonly store: PluginGiftSectionState<PluginGiftStoreItem>
  readonly message?: string | null
}

export interface PluginGiftTargetContext {
  readonly platform: string
  readonly platformLabel: string
  readonly roomId: string
  readonly roomLabel?: string | null
  readonly accountId?: string | null
  readonly accountLabel?: string | null
  /** Verified signed-in platform user/session identity (e.g. UID + expiry). Required to reuse display cache across reopens. */
  readonly sessionIdentity?: string | null
  readonly loggedIn: boolean
  readonly ready: boolean
  readonly canGift: boolean
  readonly blockReason?: string | null
  /** Monotonic token bumped on account/room/auth context transitions to invalidate stale views & plans. */
  readonly contextKey: string
  readonly loginTarget?: {
    readonly section: string
    readonly target?: PluginSettingsOpenTarget
  }
}

export type PluginGiftPreviewRequest =
  | {
      readonly kind: 'inventory'
      readonly target: PluginGiftTargetContext
      readonly selection: 'all' | readonly { readonly itemId: string; readonly quantity: number }[]
      readonly intervalMs?: number
    }
  | {
      readonly kind: 'store'
      readonly target: PluginGiftTargetContext
      readonly itemId: string
      readonly quantity: number
      readonly repeat?: number
      readonly intervalMs?: number
    }

export interface PluginGiftPlanRow {
  readonly itemId: string
  readonly source: 'inventory' | 'store'
  readonly name: string
  readonly quantity: number
  readonly repeat: number
  readonly stock?: number | null
  readonly unitPriceLabel?: string | null
  readonly totalLabel?: string | null
}

export interface PluginGiftPlanSummary {
  readonly planId: string
  readonly kind: 'inventory' | 'store'
  readonly targetRoomId: string
  readonly accountId?: string | null
  readonly accountLabel?: string | null
  readonly title: string
  readonly subtitle?: string | null
  readonly requiresPaymentAccent: boolean
  readonly rows: readonly PluginGiftPlanRow[]
  readonly totalQuantity: number
  readonly totalOperations: number
  readonly totalCostLabel?: string | null
  readonly balanceBeforeLabel?: string | null
  readonly balanceAfterLabel?: string | null
  readonly expiresAt: number
  readonly excludedCount?: number
  readonly message?: string | null
}

export interface PluginGiftExecutionRow {
  readonly itemId: string
  readonly name: string
  readonly quantity: number
  readonly repetition: number
  readonly status: 'receipt-received' | 'not-submitted' | 'unknown'
  readonly message: string
}

export interface PluginGiftExecutionResult {
  readonly operationId: string
  readonly status: 'completed' | 'waiting-user' | 'cancelled' | 'failed'
  readonly rows: readonly PluginGiftExecutionRow[]
  readonly submittedQuantity: number
  readonly confirmedQuantity: number
  readonly message: string
  readonly reason?: string
}

export interface PluginGiftOperationState {
  readonly operationId: string
  readonly status: 'running' | 'completed' | 'waiting-user' | 'cancelled' | 'failed'
  readonly accountId?: string | null
  readonly roomId: string
  readonly label?: string | null
  readonly result?: PluginGiftExecutionResult | null
  readonly updatedAt: number
}

export interface PluginGiftProviderContribution {
  readonly id: string
  readonly platform: string
  readonly label: string
  readonly order?: number
  resolveContext(player: PluginPlayerContext): PluginGiftTargetContext | null
  subscribe?(listener: () => void): () => void
  loadSnapshot(
    target: PluginGiftTargetContext,
    options?: {
      readonly refresh?: boolean
      readonly includeBackpack?: boolean
      readonly includeStore?: boolean
      readonly includeBalance?: boolean
    },
  ): Promise<PluginGiftSnapshot>
  /** Optional granular loaders so backpack, balance, and store render and revalidate independently. */
  loadBackpack?(
    target: PluginGiftTargetContext,
    options?: { readonly refresh?: boolean },
  ): Promise<{
    readonly checkedAt: number
    readonly section: PluginGiftSectionState<PluginGiftInventoryItem>
    readonly message?: string | null
  }>
  loadBalance?(
    target: PluginGiftTargetContext,
    options?: { readonly refresh?: boolean },
  ): Promise<{
    readonly checkedAt: number
    readonly section: PluginGiftSectionState<PluginGiftBalanceItem>
  }>
  loadStore?(
    target: PluginGiftTargetContext,
    options?: { readonly refresh?: boolean },
  ): Promise<{
    readonly checkedAt: number
    readonly section: PluginGiftSectionState<PluginGiftStoreItem>
  }>
  /** Direct one-click send STRICTLY for backend-verified free backpack props (`valueClass === 'verified-free'`). */
  quickSendFree?(input: {
    readonly target: PluginGiftTargetContext
    readonly itemId: string
    readonly quantity: number
  }): Promise<PluginGiftExecutionResult>
  previewGift(request: PluginGiftPreviewRequest): Promise<PluginGiftPlanSummary>
  executePlan(planId: string): Promise<PluginGiftExecutionResult>
  cancelPlan(planId: string): Promise<{ readonly cancelled: boolean }>
  getOperationState?(): Promise<PluginGiftOperationState | null>
  subscribeOperation?(listener: (state: PluginGiftOperationState | null) => void): () => void
}

export interface PluginGiftExtensionBanner {
  readonly text: string
  readonly buttonLabel: string
  readonly request: PluginGiftPreviewRequest
}

export type PluginGiftExtensionAction =
  | {
      readonly id: string
      readonly kind: 'preview-request'
      readonly title: string
      readonly description: string
      readonly buttonLabel: string
      readonly disabled?: boolean
      readonly request: PluginGiftPreviewRequest
    }
  | {
      readonly id: string
      readonly kind: 'open-settings'
      readonly title: string
      readonly description: string
      readonly buttonLabel: string
      readonly section: string
      readonly target?: PluginSettingsOpenTarget
    }

export interface PluginGiftExtensionContribution {
  readonly id: string
  readonly platform: string
  readonly label: string
  readonly description?: string
  readonly order?: number
  getBanner?(ctx: {
    readonly target: PluginGiftTargetContext
    readonly snapshot: PluginGiftSnapshot | null
    readonly busy: boolean
  }): PluginGiftExtensionBanner | null
  getActions(ctx: {
    readonly target: PluginGiftTargetContext
    readonly snapshot: PluginGiftSnapshot | null
    readonly busy: boolean
  }): readonly PluginGiftExtensionAction[]
}

export interface PluginFrontendContext {
  readonly pluginId: string
  readonly version: string
  readonly generation: number
  invoke<TResult = unknown>(method: string, args?: unknown): Promise<PluginCallResult<TResult>>
  subscribe(topic: string, listener: (data: unknown) => void): () => void
  readonly slots: {
    registerSettingsSection(contrib: PluginSettingsSectionContribution): () => void
    registerAccountSubTab(contrib: PluginAccountSubTabContribution): () => void
    registerPlayerDockAction(contrib: PluginDockActionContribution): () => void
    registerChatHeaderAction(contrib: PluginSimpleSlotContribution): () => void
    registerPlayerOverlay(contrib: PluginSimpleSlotContribution): () => void
    registerFollowingProvider(contrib: PluginFollowingProviderContribution): () => void
    registerGiftProvider(contrib: PluginGiftProviderContribution): () => void
    registerGiftExtension(contrib: PluginGiftExtensionContribution): () => void
  }
  /** Shared native host UI primitives and hooks so plugins look and feel 100% native. */
  readonly ui: Record<string, unknown>
}

export interface PluginFrontendModule {
  activate(ctx: PluginFrontendContext): Promise<void> | void
  deactivate?(): Promise<void> | void
}
