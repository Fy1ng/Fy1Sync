/** Typed renderer seam for the allow-listed Electron preload API. */

import type { DesktopMethods, StreamSyncerBridge, WindowState } from '../../electron/contracts'
import type { ResolveFailure, ResolvedStream, YouTubeLowBitrateCodec } from '../../server/platforms/types'
import type { DirectStreamOptions } from '../core/directStream'
import type { SourceRole } from '../core/types'
import type { BufferState } from '../../electron/bufferManager'
import type { LoginPlatform } from '../../electron/login'
import type { DecoderMode, DecoderPreferenceUpdate } from '../../electron/decoderPreferences'
import type { DouyuAccountsSnapshot, DouyuTaskPolicy, DouyuTasksSnapshot } from '../../server/douyu/types'
import type { FeatureMethod, FeatureMethods, FeatureEvent } from '../../electron/featureContracts'
import type { EmbeddedLoginState, EmbeddedLoginViewport } from '../../electron/embeddedLoginContracts'
import { DOUYIN_LOGIN_CHANGED_EVENT } from '../core/douyinMessage'
import { notifyLoginStateChanged } from '../core/loginEvents'
import { clearRememberedDanmakuColorsForAccount } from '../core/danmakuColor'
import { errorDetails } from '../core/errorDetails'
import { DEBUG_BUILD } from '../core/buildMode'
import type { BrowserImportMethods } from '../../electron/browserImportContracts'

export type ApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string; detail?: unknown }

export interface HealthInfo {
  ok: boolean
  version: string
  proxyEnabled: boolean
  danmakuRooms: number
}

export interface ApiClientOptions {
  /** Inject the narrow preload contract without exposing Electron to renderer code. */
  bridge?: StreamSyncerBridge
}

export type DanmakuEvent = { event: string; data: unknown }

export class ApiClient {
  constructor(private readonly options: ApiClientOptions = {}) {}

  private bridge(): StreamSyncerBridge {
    const bridge = this.options.bridge ?? (typeof window !== 'undefined' ? window.streamSyncer : undefined)
    if (!bridge) throw new Error('请在 Fy1Sync 桌面应用中打开')
    return bridge
  }

  private async request<K extends keyof DesktopMethods>(
    method: K,
    args: DesktopMethods[K]['args'],
  ): Promise<ApiResult<DesktopMethods[K]['result']>> {
    try {
      return await this.bridge().invoke(method, args)
    } catch (error) {
      return {
        ok: false,
        code: 'ipc-error',
        message: '无法连接 Fy1Sync，请重新启动应用',
        detail: errorDetails(error),
      }
    }
  }

  health(): Promise<ApiResult<HealthInfo>> {
    return this.request('health', undefined)
  }

  getHardwareAccelerationState() { return this.request('getHardwareAccelerationState', undefined) }
  recoverHardwareAcceleration(restart: boolean) { return this.request('recoverHardwareAcceleration', { restart }) }
  restartApplication() { return this.feature('restartApplication', undefined) }

  getDecoderPreferences() { return this.request('getDecoderPreferences', undefined) }
  getDouyinSendState(refresh = false) { return this.request('getDouyinSendState', refresh ? { refresh: true } : undefined) }
  sendDouyinMessage(input: DesktopMethods['sendDouyinMessage']['args']) { return this.request('sendDouyinMessage', input) }
  getHuyaSendState(refresh = false) { return this.request('getHuyaSendState', refresh ? { refresh: true } : undefined) }
  getHuyaDanmakuColors(room: string, refresh = false) {
    return this.request('getHuyaDanmakuColors', refresh ? { room, refresh: true } : { room })
  }
  sendHuyaMessage(input: DesktopMethods['sendHuyaMessage']['args']) { return this.request('sendHuyaMessage', input) }
  getPlatformSendState(room: string, refresh = false) {
    return this.request('getPlatformSendState', refresh ? { room, refresh: true } : { room })
  }
  getBilibiliDanmakuColors(room: string, refresh = false) {
    return this.request('getBilibiliDanmakuColors', refresh ? { room, refresh: true } : { room })
  }
  setBilibiliDanmakuColor(input: DesktopMethods['setBilibiliDanmakuColor']['args']) {
    return this.request('setBilibiliDanmakuColor', input)
  }
  sendPlatformMessage(input: DesktopMethods['sendPlatformMessage']['args']) { return this.request('sendPlatformMessage', input) }
  feature<K extends FeatureMethod>(method: K, args: FeatureMethods[K]['args']) { return this.request(method, args) }
  subscribeFeatures(listener: (event: FeatureEvent) => void): () => void {
    try { return this.bridge().subscribeFeatures?.(listener) ?? (() => {}) } catch { return () => {} }
  }
  getToolsStatus() { return this.request('getToolsStatus', undefined) }
  getAcquisitionDiagnostics() { return this.request('getAcquisitionDiagnostics', undefined) }
  updateYtdlp() { return this.request('updateYtdlp', undefined) }
  cancelYtdlpUpdate() { return this.request('cancelYtdlpUpdate', undefined) }
  restoreYtdlp(target: 'previous' | 'bundled') { return this.request('restoreYtdlp', { target }) }
  setDecoderPreferences(update: DecoderMode | DecoderPreferenceUpdate) {
    const args: DecoderPreferenceUpdate = typeof update === 'string'
      ? { mode: update }
      : {
          ...(update.mode !== undefined ? { mode: update.mode } : {}),
          ...(update.directComposition !== undefined ? { directComposition: update.directComposition } : {}),
        }
    return this.request('setDecoderPreferences', args)
  }

  /** A platform refusal remains distinct from an IPC transport failure. */
  resolve(
    input: string,
    platform?: string,
    role?: SourceRole,
    quality?: string,
    preferAdaptive?: boolean,
    direct?: DirectStreamOptions,
    excludeVideoCodecs?: YouTubeLowBitrateCodec[],
    preferHighestQuality?: boolean,
    retainSeconds?: number,
  ): Promise<ApiResult<{ ok: true; stream: ResolvedStream } | { ok: false; failure: ResolveFailure }>> {
    return this.request('resolve', {
      input, platform, ...(role ? { role } : {}), ...(quality ? { quality } : {}),
      ...(preferAdaptive !== undefined ? { preferAdaptive } : {}),
      ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
      ...(direct ? { direct } : {}),
      ...(excludeVideoCodecs?.length ? { excludeVideoCodecs } : {}),
      ...(retainSeconds !== undefined ? { retainSeconds } : {}),
    })
  }

  resolveDouyuRoom(input: string) { return this.request('resolveDouyuRoom', { input }) }
  switchQuality(role: SourceRole, quality: string, retainSeconds?: number) {
    return this.request('switchQuality', {
      role,
      quality,
      ...(retainSeconds !== undefined ? { retainSeconds } : {}),
    })
  }
  stopBuffer(role: SourceRole, expected?: { expectedProducerId?: number; expectedBufferGeneration?: number; expectedUrl?: string }) {
    return this.request('stopBuffer', {
      role,
      ...(expected?.expectedProducerId !== undefined ? { expectedProducerId: expected.expectedProducerId } : {}),
      ...(expected?.expectedBufferGeneration !== undefined ? { expectedBufferGeneration: expected.expectedBufferGeneration } : {}),
      ...(expected?.expectedUrl !== undefined ? { expectedUrl: expected.expectedUrl } : {}),
    })
  }
  reconnectDanmaku(room: string) { return this.request('reconnectDanmaku', { room }) }
  async login(platform: LoginPlatform) {
    const result = await this.request('login', { platform })
    if (platform === 'douyin' && typeof window !== 'undefined') window.dispatchEvent(new Event(DOUYIN_LOGIN_CHANGED_EVENT))
    if (result.ok) notifyLoginStateChanged([platform], 'login')
    return result
  }
  loginStatus() { return this.request('loginStatus', undefined) }
  listBrowserImportProfiles() { return this.request('listBrowserImportProfiles', undefined) }
  previewBrowserLogins(input: BrowserImportMethods['previewBrowserLogins']['args']) { return this.request('previewBrowserLogins', input) }
  previewManualCookies(input: BrowserImportMethods['previewManualCookies']['args']) { return this.request('previewManualCookies', input) }
  closeImportBrowser(input: BrowserImportMethods['closeImportBrowser']['args']) { return this.request('closeImportBrowser', input) }
  async importBrowserLogins(input: BrowserImportMethods['importBrowserLogins']['args']) {
    const result = await this.request('importBrowserLogins', input)
    const imported = result.ok ? result.value.outcomes.filter(outcome => outcome.imported).map(outcome => outcome.platform) : []
    if (typeof window !== 'undefined' && imported.includes('douyin')) {
      window.dispatchEvent(new Event(DOUYIN_LOGIN_CHANGED_EVENT))
    }
    if (imported.length > 0) notifyLoginStateChanged(imported, 'import')
    return result
  }
  cancelBrowserImport(id: string) { return this.request('cancelBrowserImport', { id }) }
  async logout(platform: LoginPlatform) {
    const result = await this.request('logout', { platform })
    if (platform === 'douyin' && typeof window !== 'undefined') window.dispatchEvent(new Event(DOUYIN_LOGIN_CHANGED_EVENT))
    if (result.ok) notifyLoginStateChanged([platform], 'logout')
    return result
  }
  getEmbeddedLogin() { return this.request('getEmbeddedLogin', undefined) }
  setEmbeddedLoginViewport(viewport: EmbeddedLoginViewport) { return this.request('setEmbeddedLoginViewport', viewport) }
  cancelEmbeddedLogin(id: string) { return this.request('cancelEmbeddedLogin', { id }) }
  retryEmbeddedLogin(id: string) { return this.request('retryEmbeddedLogin', { id }) }
  backEmbeddedLogin(id: string) { return this.request('backEmbeddedLogin', { id }) }
  subscribeEmbeddedLogin(listener: (state: EmbeddedLoginState | null) => void): () => void {
    try { return this.bridge().subscribeEmbeddedLogin?.(listener) ?? (() => {}) } catch { return () => {} }
  }
  listDouyuAccounts() { return this.request('listDouyuAccounts', undefined) }
  addDouyuAccount() { return this.request('addDouyuAccount', undefined) }
  async loginDouyuAccount(id: string) {
    const result = await this.request('loginDouyuAccount', { id })
    if (result.ok) notifyLoginStateChanged(['douyu'], 'login')
    return result
  }
  loginDouyuYubaAccount(id: string) { return this.request('loginDouyuYubaAccount', { id }) }
  openDouyuTaskRoom(id: string) { return this.request('openDouyuTaskRoom', { id }) }
  sendDouyuMessage(input: DesktopMethods['sendDouyuMessage']['args']) { return this.request('sendDouyuMessage', input) }
  getDouyuRenewalTargets(accountId: string) { return this.request('getDouyuRenewalTargets', { accountId }) }
  previewDouyuRenewal(input: DesktopMethods['previewDouyuRenewal']['args']) { return this.request('previewDouyuRenewal', input) }
  executeDouyuRenewal(planId: string) { return this.request('executeDouyuRenewal', { planId }) }
  cancelDouyuRenewal(planId: string) { return this.request('cancelDouyuRenewal', { planId }) }
  async activateDouyuAccount(id: string) {
    const result = await this.request('activateDouyuAccount', { id })
    if (result.ok) notifyLoginStateChanged(['douyu'], 'account')
    return result
  }
  async logoutDouyuAccount(id: string) {
    const result = await this.request('logoutDouyuAccount', { id })
    if (result.ok) {
      clearRememberedDanmakuColorsForAccount('douyu', id)
      notifyLoginStateChanged(['douyu'], 'logout', id)
    }
    return result
  }
  async removeDouyuAccount(id: string) {
    const result = await this.request('removeDouyuAccount', { id })
    if (result.ok) {
      clearRememberedDanmakuColorsForAccount('douyu', id)
      notifyLoginStateChanged(['douyu'], 'logout', id)
    }
    return result
  }
  getDouyuTasks() { return this.request('getDouyuTasks', undefined) }
  createDouyuTask(input: DesktopMethods['createDouyuTask']['args']) { return this.request('createDouyuTask', input) }
  setDouyuTaskPolicy(id: string, policy: DouyuTaskPolicy) { return this.request('setDouyuTaskPolicy', { id, policy }) }
  startDouyuTask(id: string) { return this.request('startDouyuTask', { id }) }
  pauseDouyuTask(id: string) { return this.request('pauseDouyuTask', { id }) }
  removeDouyuTask(id: string) { return this.request('removeDouyuTask', { id }) }
  retainDouyuTaskRoom(room: string, retain: boolean) { return this.request('retainDouyuTaskRoom', { room, retain }) }
  closeDouyuTaskRoom(room: string) { return this.request('closeDouyuTaskRoom', { room }) }
  subscribeDouyuAccounts(listener: (state: DouyuAccountsSnapshot) => void): () => void {
    try { return this.bridge().subscribeDouyuAccounts?.(listener) ?? (() => {}) } catch { return () => {} }
  }
  getNetworkPreferences() { return this.request('getNetworkPreferences', undefined) }
  setNetworkPreferences(input: DesktopMethods['setNetworkPreferences']['args']) {
    return this.request('setNetworkPreferences', input)
  }
  subscribeDouyuTasks(listener: (state: DouyuTasksSnapshot) => void): () => void {
    try { return this.bridge().subscribeDouyuTasks?.(listener) ?? (() => {}) } catch { return () => {} }
  }
  subscribeBuffer(listener: (state: BufferState) => void): () => void {
    try { return this.bridge().subscribeBuffer?.(listener) ?? (() => {}) } catch { return () => {} }
  }

  // The page-drawn title bar's window controls; each acts on the window that asks.
  getWindowState() { return this.request('getWindowState', undefined) }
  openAudioMonitor(): Promise<ApiResult<null>> {
    if (!DEBUG_BUILD) return Promise.resolve({ ok: false, code: 'unknown-method', message: '当前版本未启用该功能' })
    return this.request('openAudioMonitor', undefined)
  }
  windowControl(action: DesktopMethods['windowControl']['args']['action']) { return this.request('windowControl', { action }) }
  subscribeWindowState(listener: (state: WindowState) => void): () => void {
    try { return this.bridge().subscribeWindowState?.(listener) ?? (() => {}) } catch { return () => {} }
  }

  /** Stop delivery before releasing the preload subscription, including queued events. */
  subscribeDanmaku(room: string, listener: (event: DanmakuEvent) => void): () => void {
    let active = true
    const unsubscribe = this.bridge().subscribeDanmaku(room, (event) => {
      if (active) listener(event)
    })
    return () => {
      if (!active) return
      active = false
      unsubscribe()
    }
  }
}

export const apiClient = new ApiClient()
