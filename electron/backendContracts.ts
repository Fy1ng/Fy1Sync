import type { StreamId } from './streamIdentity'
import type { ResolvedStream, YouTubeLowBitrateCodec } from '../server/platforms'
import type { OpenStreamInput, StreamSessionView, StreamSessionsSnapshot } from './streamSessions'
import type { PipOptions, PipReport, PipState } from './pipManager'
import type { CaptureExport, GifOptions, GifRecording, MediaCapture, VideoRecording, VideoRecordingOptions } from './mediaCapture'
import type {
  CacheExportResult,
  CacheRecordingJobView,
  CreateReplayClipInput,
  PreviewFramesResponse,
  StartCacheRecordingInput,
  StopCacheRecordingInput,
} from './recordingManager'
import type { RecordingExportOverrides, RecordingPreferences } from '../src/core/recordingLayout'
import type { AutomationSnapshot, CreateAutomation } from './automationManager'
import type { ActivityPreferences } from './activityPreferences'
import type { DouyuRenewalPlan } from '../server/douyu/renewalTypes'
import type { DouyuInventorySnapshot, DouyuGiftCatalog, DouyuInventoryGiftInput, DouyuPurchaseGiftInput, DouyuGiftPlan, DouyuGiftResult } from '../server/douyu/inventoryTypes'
import type { CastAnchorsInput, CastStartInput, CastState, CastStreamFormat } from './cast/castManager'
import type { CastFirewallStatus } from './cast/windowsFirewall'

export interface BackendMethods {
  openAppReleasePage: { args: undefined; result: { opened: true } }
  getStreamSessions: { args: undefined; result: StreamSessionsSnapshot }
  openStreamSession: { args: OpenStreamInput; result: StreamSessionView }
  closeStreamSession: { args: { id: StreamId }; result: StreamSessionsSnapshot }
  switchStreamSessionQuality: { args: { id: StreamId; quality: string; retainSeconds?: number }; result: StreamSessionView }
  restartStreamSession: { args: { id: StreamId; excludeVideoCodecs?: YouTubeLowBitrateCodec[]; retainSeconds?: number }; result: StreamSessionView }
  getStreamPlayback: { args: { id: StreamId }; result: ResolvedStream | null }
  getEnhancedPip: { args: undefined; result: PipState }
  openEnhancedPip: { args: { id: StreamId; options?: Partial<PipOptions> }; result: PipState }
  setEnhancedPipOptions: { args: Partial<PipOptions>; result: PipState }
  closeEnhancedPip: { args: undefined; result: PipState }
  recoverEnhancedPip: { args: undefined; result: PipState }
  reportEnhancedPip: { args: PipReport; result: PipState }
  getCaptureState: { args: undefined; result: ReturnType<MediaCapture['state']> }
  setCaptureEnabled: { args: { enabled: boolean }; result: ReturnType<MediaCapture['state']> }
  setCapturePreferences: { args: Partial<RecordingPreferences>; result: ReturnType<MediaCapture['state']> }
  chooseCaptureSaveDirectory: { args: undefined; result: { status: 'selected' | 'cancelled'; path: string | null } }
  savePlaybackScreenshot: { args: { png: string }; result: CaptureExport }
  beginGifRecording: { args: GifOptions; result: GifRecording }
  appendGifFrame: { args: { id: string; index: number; png: string }; result: GifRecording }
  finishGifRecording: { args: { id: string }; result: CaptureExport }
  cancelGifRecording: { args: { id: string }; result: { cancelled: boolean } }
  beginVideoRecording: { args: VideoRecordingOptions; result: VideoRecording }
  appendVideoChunk: { args: { id: string; index: number; chunk: Uint8Array }; result: VideoRecording }
  finishVideoRecording: { args: { id: string }; result: CaptureExport }
  cancelVideoRecording: { args: { id: string }; result: { cancelled: boolean } }
  startCacheRecording: { args: StartCacheRecordingInput; result: CacheRecordingJobView }
  createReplayClip: { args: CreateReplayClipInput; result: CacheRecordingJobView }
  stopCacheRecording: { args: StopCacheRecordingInput; result: CacheRecordingJobView }
  getRecordingPreviewFrames: { args: { id: string; timeSeconds: number }; result: PreviewFramesResponse }
  exportCacheRecording: { args: { id: string; overrides: Partial<RecordingExportOverrides> }; result: CacheExportResult }
  cancelCacheRecordingExport: { args: { id: string }; result: { cancelled: boolean } }
  discardCacheRecording: { args: { id: string }; result: { discarded: boolean } }
  getDouyuAutomations: { args: undefined; result: AutomationSnapshot }
  createDouyuAutomation: { args: CreateAutomation; result: AutomationSnapshot }
  startDouyuAutomation: { args: { id: string }; result: AutomationSnapshot }
  pauseDouyuAutomation: { args: { id: string }; result: AutomationSnapshot }
  removeDouyuAutomation: { args: { id: string }; result: AutomationSnapshot }
  getDouyuActivityOptions: { args: undefined; result: ActivityPreferences }
  setDouyuActivityOptions: { args: ActivityPreferences; result: ActivityPreferences }
  previewDouyuRenewalEqual: { args: { accountId: string; rooms: string[] }; result: DouyuRenewalPlan }
  getDouyuInventory: { args: { accountId: string; room?: string; refresh?: boolean }; result: DouyuInventorySnapshot }
  getDouyuGiftCatalog: { args: { room: string }; result: DouyuGiftCatalog }
  previewDouyuInventoryGift: { args: { accountId: string; input: DouyuInventoryGiftInput }; result: DouyuGiftPlan }
  previewDouyuPurchaseGift: { args: { accountId: string; input: DouyuPurchaseGiftInput }; result: DouyuGiftPlan }
  executeDouyuGiftPlan: { args: { planId: string }; result: DouyuGiftResult }
  cancelDouyuGiftPlan: { args: { planId: string }; result: { cancelled: boolean } }
  getCastState: { args: undefined; result: CastState }
  scanCastDevices: { args: { bindAddress?: string } | undefined; result: CastState }
  startCast: { args: CastStartInput; result: CastState }
  pushCastDevice: { args: { deviceId: string; format?: CastStreamFormat }; result: CastState }
  reportCastAnchor: { args: CastAnchorsInput; result: { accepted: true } }
  stopCast: { args: undefined; result: CastState }
  getCastFirewallStatus: { args: undefined; result: CastFirewallStatus }
  allowCastFirewall: { args: undefined; result: CastFirewallStatus }
  removeCastFirewall: { args: undefined; result: CastFirewallStatus }
}
export const BACKEND_METHODS = [
  'openAppReleasePage',
  'getStreamSessions', 'openStreamSession', 'closeStreamSession', 'switchStreamSessionQuality', 'restartStreamSession', 'getStreamPlayback',
  'getEnhancedPip', 'openEnhancedPip', 'setEnhancedPipOptions', 'closeEnhancedPip', 'recoverEnhancedPip', 'reportEnhancedPip',
  'getCaptureState', 'setCaptureEnabled', 'setCapturePreferences', 'chooseCaptureSaveDirectory', 'savePlaybackScreenshot',
  'beginGifRecording', 'appendGifFrame', 'finishGifRecording', 'cancelGifRecording',
  'beginVideoRecording', 'appendVideoChunk', 'finishVideoRecording', 'cancelVideoRecording',
  'startCacheRecording', 'createReplayClip', 'stopCacheRecording', 'getRecordingPreviewFrames',
  'exportCacheRecording', 'cancelCacheRecordingExport', 'discardCacheRecording',
  'getDouyuAutomations', 'createDouyuAutomation', 'startDouyuAutomation', 'pauseDouyuAutomation', 'removeDouyuAutomation',
  'getDouyuActivityOptions', 'setDouyuActivityOptions', 'previewDouyuRenewalEqual',
  'getDouyuInventory', 'getDouyuGiftCatalog', 'previewDouyuInventoryGift', 'previewDouyuPurchaseGift', 'executeDouyuGiftPlan', 'cancelDouyuGiftPlan',
  'getCastState', 'scanCastDevices', 'startCast', 'pushCastDevice', 'reportCastAnchor', 'stopCast',
  'getCastFirewallStatus', 'allowCastFirewall', 'removeCastFirewall',
] as const satisfies readonly (keyof BackendMethods)[]
