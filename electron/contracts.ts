import type { DomesticRouting } from '../server/networkPolicy'
import type { MediaNetworkOptions } from '../server/mediaNetworkOptions'
import type { NetworkPreferencePatch, NetworkPreferenceState } from './networkPreferences'
import type {
  ApiResult, HealthInfo,
} from '../src/app/apiClient'
import type { ResolveResult, YouTubeLowBitrateCodec } from '../server/platforms/types'
import type { DirectStreamOptions } from '../src/core/directStream'
import type { SourceRole } from '../src/core/types'
import type { BufferState } from './bufferManager'
import type { LoginPlatform, LoginResult, LoginStatus } from './login'
import type { DecoderPreferenceState, DecoderPreferenceUpdate } from './decoderPreferences'
import type { ToolsStatus } from './toolsService'
import type { AcquisitionDiagnosticReport } from './diagnosticContracts'
import type { DouyuAccountsSnapshot, DouyuMessageInput, DouyuMessageOutcome, DouyuMessageSchedule, DouyuTasksSnapshot, DouyuTaskKind, DouyuTaskPolicy } from '../server/douyu/types'
import type { DouyuRenewalTargetPage, DouyuRenewalPlan, DouyuRenewalResult, DouyuRenewalQuantity } from '../server/douyu/renewalTypes'
import type { FeatureMethods, FeatureEvent } from './featureContracts'
import type { EmbeddedLoginMethods, EmbeddedLoginState } from './embeddedLoginContracts'
import type { BrowserImportMethods } from './browserImportContracts'
import type { HardwareAccelerationRecoveryResult, HardwareAccelerationState } from './startupGuard'

export interface WindowState { maximized: boolean; fullscreen: boolean; focused: boolean; titleTag?: string }
export interface ChatPopoutWindowState extends WindowState { alwaysOnTop: boolean }

export interface DesktopMethods extends FeatureMethods, EmbeddedLoginMethods, BrowserImportMethods {
  getDouyinSendState: { args: undefined | { refresh: true }; result: import('../src/core/douyinMessage').DouyinSendState }
  sendDouyinMessage: { args: import('../src/core/douyinMessage').DouyinMessageInput; result: import('../src/core/douyinMessage').DouyinMessageOutcome }
  getHuyaSendState: { args: undefined | { refresh: true }; result: import('../src/core/huyaMessage').HuyaSendState }
  getHuyaDanmakuColors: { args: { room: string; refresh?: boolean }; result: import('../src/core/danmakuColor').DanmakuColorPalette }
  sendHuyaMessage: { args: import('../src/core/huyaMessage').HuyaMessageInput; result: import('../src/core/huyaMessage').HuyaMessageOutcome }
  getPlatformSendState: { args: { room: string; refresh?: true }; result: import('../src/core/bilibiliMessage').PlatformSendState }
  getBilibiliDanmakuColors: { args: { room: string; refresh?: boolean }; result: import('../src/core/danmakuColor').DanmakuColorPalette }
  setBilibiliDanmakuColor: { args: import('../src/core/bilibiliMessage').BilibiliSetColorInput; result: import('../src/core/bilibiliMessage').BilibiliSetColorOutcome }
  sendPlatformMessage: { args: import('../src/core/bilibiliMessage').PlatformMessageInput; result: import('../src/core/bilibiliMessage').PlatformMessageOutcome }
  windowControl: { args: { action: 'minimize' | 'toggle-maximize' | 'close' }; result: WindowState }
  getWindowState: { args: undefined; result: WindowState }
  listDouyuAccounts: { args: undefined; result: DouyuAccountsSnapshot }
  addDouyuAccount: { args: undefined; result: DouyuAccountsSnapshot }
  loginDouyuAccount: { args: { id: string }; result: DouyuAccountsSnapshot }
  loginDouyuYubaAccount: { args: { id: string }; result: DouyuAccountsSnapshot }
  openDouyuTaskRoom: { args: { id: string }; result: DouyuAccountsSnapshot }
  sendDouyuMessage: { args: DouyuMessageInput; result: DouyuMessageOutcome }
  getDouyuRenewalTargets: { args: { accountId: string }; result: DouyuRenewalTargetPage }
  previewDouyuRenewal: { args: { accountId: string; rooms: string[]; quantity: number; quantities?: DouyuRenewalQuantity[] }; result: DouyuRenewalPlan }
  executeDouyuRenewal: { args: { planId: string }; result: DouyuRenewalResult }
  cancelDouyuRenewal: { args: { planId: string }; result: { cancelled: boolean } }
  activateDouyuAccount: { args: { id: string }; result: DouyuAccountsSnapshot }
  logoutDouyuAccount: { args: { id: string }; result: DouyuAccountsSnapshot }
  removeDouyuAccount: { args: { id: string }; result: DouyuAccountsSnapshot }
  getDouyuTasks: { args: undefined; result: DouyuTasksSnapshot }
  createDouyuTask: { args: { accountId: string; roomInput: string; kind: DouyuTaskKind; policy: DouyuTaskPolicy; repeatMinutes: number | null; message?: DouyuMessageSchedule }; result: DouyuTasksSnapshot }
  setDouyuTaskPolicy: { args: { id: string; policy: DouyuTaskPolicy }; result: DouyuTasksSnapshot }
  startDouyuTask: { args: { id: string }; result: DouyuTasksSnapshot }
  pauseDouyuTask: { args: { id: string }; result: DouyuTasksSnapshot }
  removeDouyuTask: { args: { id: string }; result: DouyuTasksSnapshot }
  retainDouyuTaskRoom: { args: { room: string; retain: boolean }; result: DouyuTasksSnapshot }
  closeDouyuTaskRoom: { args: { room: string }; result: DouyuTasksSnapshot }
  resolveDouyuRoom: { args: { input: string }; result: import('../server/platforms/douyuRoom').DouyuRoomResult }
  getToolsStatus: { args: undefined; result: ToolsStatus }
  getAcquisitionDiagnostics: { args: undefined; result: AcquisitionDiagnosticReport }
  updateYtdlp: { args: undefined; result: ToolsStatus }
  cancelYtdlpUpdate: { args: undefined; result: ToolsStatus }
  restoreYtdlp: { args: { target: 'previous' | 'bundled' }; result: ToolsStatus }
  health: { args: undefined; result: HealthInfo }
  getHardwareAccelerationState: { args: undefined; result: HardwareAccelerationState }
  recoverHardwareAcceleration: { args: { restart: boolean }; result: HardwareAccelerationRecoveryResult }
  youtubeCertificate: { args: 'get' | 'choose' | 'remove'; result: { subject: string | null } }
  getNetworkPreferences: { args: undefined; result: NetworkPreferenceState }
  setNetworkPreferences: { args: { domesticRouting: DomesticRouting; media?: MediaNetworkOptions } | { patch: NetworkPreferencePatch }; result: NetworkPreferenceState }
  getDecoderPreferences: { args: undefined; result: DecoderPreferenceState }
  setDecoderPreferences: { args: DecoderPreferenceUpdate; result: DecoderPreferenceState }
  resolve: { args: { input: string; platform?: string; role?: SourceRole; quality?: string; preferAdaptive?: boolean; preferHighestQuality?: boolean; direct?: DirectStreamOptions; excludeVideoCodecs?: YouTubeLowBitrateCodec[]; retainSeconds?: number }; result: ResolveResult }
  switchQuality: { args: { role: SourceRole; quality: string; retainSeconds?: number }; result: ResolveResult }
  stopBuffer: { args: { role: SourceRole; expectedProducerId?: number; expectedBufferGeneration?: number; expectedUrl?: string }; result: { ok: true } }
  reconnectDanmaku: { args: { room: string }; result: { room: string } }
  login: { args: { platform: LoginPlatform }; result: LoginResult }
  loginStatus: { args: undefined; result: LoginStatus }
  logout: { args: { platform: LoginPlatform }; result: { ok: true } }
}

export type DesktopMethod = keyof DesktopMethods
export interface DanmakuEvent { event: string; data: unknown }
export interface StreamSyncerBridge {
  readonly platform?: 'win32' | 'darwin' | 'linux' | 'unknown'
  invoke<K extends DesktopMethod>(method: K, args: DesktopMethods[K]['args']): Promise<ApiResult<DesktopMethods[K]['result']>>
  subscribeDanmaku(room: string, listener: (event: DanmakuEvent) => void): () => void
  subscribeBuffer?(listener: (state: BufferState) => void): () => void
  subscribeWindowState?(listener: (state: WindowState) => void): () => void
  subscribeDouyuAccounts?(listener: (state: DouyuAccountsSnapshot) => void): () => void
  subscribeDouyuTasks?(listener: (state: DouyuTasksSnapshot) => void): () => void
  subscribeFeatures?(listener: (event: FeatureEvent) => void): () => void
  subscribeEmbeddedLogin?(listener: (state: EmbeddedLoginState | null) => void): () => void
  subscribeEmbeddedLogin?(listener: (state: EmbeddedLoginState | null) => void): () => void
}

declare global {
  interface Window { streamSyncer?: StreamSyncerBridge }
}
