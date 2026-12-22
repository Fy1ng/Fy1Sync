import type { DanmakuPreferences } from '../src/core/danmakuProcessing'
import type { MessageAffixes } from '../src/core/messageComposition'
import type { DanmakuFeatures, DanmakuFeaturesSnapshot, AddFavoriteDanmaku, FavoriteDanmaku, FavoriteDanmakuPage } from './danmakuFeatures'
import type { DanmakuRate, MessageHistoryPage, MessageHistoryQuery } from '../server/danmaku/messageHistory'
import type { DeliveryEvidence } from '../server/danmaku/deliveryTracker'
import type { DouyuMessageInput, DouyuMessageOutcome } from '../server/douyu/types'
import type { DanmakuColorPalette } from '../src/core/danmakuColor'
import type { DouyuMuteInput, DouyuModerationTarget, DouyuModerationOutcome, DouyuModerationPermission } from '../server/douyu/moderation'
import type { DouyuRoomInsights, DouyuFollowedRooms, DouyuBadgeAges, DouyuMonthlySpending, DouyuWatchTime, DouyuFansWatchTime } from '../server/douyu/insightsTypes'
import type { AppUpdateState } from './appUpdateService'
import type { OnlineUpdateKind, OnlineUpdateSourceId, OnlineUpdateState } from './onlineUpdateContracts'
import { BACKEND_METHODS, type BackendMethods } from './backendContracts'
import type { Cs2Schedule, HuyaOfficialLookupInput, HuyaOfficialMatch, StreamTitle, StreamTitleInput } from '../server/esports/types'
import type { DouyuWatchPlaybackReport, DouyuWatchState } from '../server/douyu/watchTypes'
import type { DouyuLotterySnapshot } from '../server/douyu/douyuLotteryTypes'
import { BILIBILI_LOTTERY_METHODS, type BilibiliLotteryMethods } from '../src/core/bilibiliLottery'
import type { BilibiliEmoteCatalog } from '../server/platforms/bilibiliEmotes'
import type { BilibiliRoomSnapshot, BilibiliWatchEvidenceStatus } from '../server/platforms/bilibiliRoomInsights'
import type { DouyinLotterySnapshot, DouyinLotteryTarget } from '../src/core/douyinLottery'
import { WORKSPACE_METHODS, type WorkspaceMethods } from './workspaceContracts'
import { PLUGIN_METHODS, type PluginMethods } from './pluginContracts'
import type { ClientToServerMessage } from '../sync-relay/protocol'
import type { PeerSyncTransportStatus } from './peerSyncService'
import type { ChatPopoutWindowState, WindowState } from './contracts'
import type { OnboardingBootstrap } from './onboardingBootstrap'
import type {
  FeedbackContext,
  OpenFeedbackIssueInput,
  OpenFeedbackIssueResult,
  OpenFeedbackLogFolderResult,
} from './feedbackContracts'
import type { LiveSearchRequest, LiveSearchResponse } from '../server/search/types'
import type {
  FollowingListResult,
  FollowingReadRequest,
  FollowingSourceSummary,
  ImportSavedRoomsInput,
  ImportSavedRoomsResult,
} from '../server/following/types'
export type { Cs2Schedule, Cs2Match, Cs2Team, Cs2Stream, HuyaOfficialLookupInput, HuyaOfficialMatch, StreamTitle, StreamTitleInput } from '../server/esports/types'
export type {
  FollowedChannelItem,
  FollowingAccountSummary,
  FollowingChannelStatus,
  FollowingCoverage,
  FollowingFeedScope,
  FollowingListResult,
  FollowingPlatform,
  FollowingReadRequest,
  FollowingSourceSummary,
  ImportSavedRoomCandidate,
  ImportSavedRoomsInput,
  ImportSavedRoomsResult,
} from '../server/following/types'
export { FOLLOWING_PLATFORMS, isFollowingPlatform } from '../server/following/types'
export type {
  LiveSearchItem,
  LiveSearchPlatform,
  LiveSearchPlatformErrorCode,
  LiveSearchPlatformState,
  LiveSearchRequest,
  LiveSearchResponse,
  LiveSearchStatus,
} from '../server/search/types'
export { SEARCH_PLATFORMS } from '../server/search/types'

export type SecondaryPopoutWindowControlAction = 'minimize' | 'toggle-maximize' | 'exit-fullscreen' | 'close'
export type ChatPopoutWindowControlAction = 'minimize' | 'toggle-maximize' | 'toggle-always-on-top' | 'focus' | 'close'

/** This context is constructed by trusted IPC, never read from renderer arguments. */
export interface FeatureCallContext { readonly senderId?: number }
export interface FeatureEvent { topic: string; data: unknown }
export interface Cs2ScheduleEvent extends FeatureEvent {
  topic: 'cs2-schedule'
  data: { type: 'tiers-updated' | 'logos-updated' | 'streams-updated' | 'schedule-updated' }
}
export interface DouyuLiveNotificationSettings { enabled: boolean; rooms?: string[]; accountId?: string }
export interface DouyuLiveNotificationState { enabled: boolean; rooms: string[]; followedAccountId: string | null }
export interface SavedRoom {
  id: string
  role: 'official' | 'commentary'
  input: string
  platform: string
  label: string
  savedAt: number
  headers?: Record<string, string>
  notify?: boolean
  metadata?: SavedRoomMetadata
  lastAttemptAt?: number
  refreshError?: string | null
}

export interface SavedRoomLiveEvent { id: string; platform: string; name: string; title: string; avatarUrl: string | null; url: string; at: number }

/** The last successful public metadata snapshot. Times are Unix milliseconds. */
export interface SavedRoomMetadata {
  roomId: string
  url: string
  nickname: string
  avatarUrl: string | null
  title: string
  coverUrl: string | null
  status: 'live' | 'offline' | 'replay' | 'unknown'
  lastStartedAt: number | null
  startTimeSource: 'platform' | 'observed' | null
  collectedAt: number
}
export type SaveRoomInput = Pick<SavedRoom, 'role' | 'input' | 'platform' | 'label' | 'headers'>

export interface FeatureMethods extends BackendMethods, BilibiliLotteryMethods, WorkspaceMethods, PluginMethods {
  getCs2Schedule: { args: { refresh?: boolean } | undefined; result: Cs2Schedule }
  /** Open the fixed Liquipedia page in the user's browser for manual IP verification. */
  openLiquipediaVerification: { args: undefined; result: { opened: true } }
  refreshCs2ScheduleAfterVerification: { args: { round: string }; result: Cs2Schedule }
  getStreamTitles: { args: { streams: StreamTitleInput[] }; result: StreamTitle[] }
  /** The event 赛程 shows, as a Liquipedia path; its missing crests are fetched next. */
  setCs2ScheduleFocus: { args: { eventPath: string | null }; result: { updated: true } }
  findHuyaOfficialStream: { args: HuyaOfficialLookupInput; result: HuyaOfficialMatch | null }
  searchLiveRooms: { args: LiveSearchRequest; result: LiveSearchResponse }
  listSavedRooms: { args: undefined; result: SavedRoom[] }
  saveRoom: { args: SaveRoomInput; result: SavedRoom }
  importSavedRooms: { args: ImportSavedRoomsInput; result: ImportSavedRoomsResult }
  listFollowingSources: { args: undefined; result: FollowingSourceSummary[] }
  readFollowingChannels: { args: FollowingReadRequest; result: FollowingListResult }
  cancelFollowingRead: { args: { requestId: string }; result: { cancelled: boolean } }
  setSavedRoomNotify: { args: { id: string; notify: boolean }; result: SavedRoom }
  /** Whether a favourite going live also raises a system notification. The window keeps the choice and sends it on start. */
  setSavedRoomSystemNotice: { args: { enabled: boolean }; result: { enabled: boolean } }
  /** Whether a favourites panel is currently open so background polling can wake for non-notified rooms. */
  setSavedRoomsPanelOpen: { args: { open: boolean }; result: { open: boolean } }
  removeSavedRoom: { args: { id: string }; result: { removed: boolean } }
  reorderSavedRooms: { args: { ids: string[] }; result: SavedRoom[] }
  refreshSavedRooms: { args: { id?: string } | undefined; result: SavedRoom[] }
  /** Implemented by IPC after checking this window's established room subscriptions. */
  activateDouyuRoom: { args: { room: string }; result: { room: string } }
  getDanmakuFeatures: { args: undefined; result: DanmakuFeaturesSnapshot }
  setDanmakuPreferences: { args: Partial<DanmakuPreferences>; result: DanmakuFeaturesSnapshot }
  setMessageAffixes: { args: Partial<MessageAffixes>; result: DanmakuFeaturesSnapshot }
  queryDanmakuHistory: { args: MessageHistoryQuery | undefined; result: MessageHistoryPage }
  queryDanmakuFavorites: { args: MessageHistoryQuery | undefined; result: FavoriteDanmakuPage }
  addDanmakuFavorite: { args: AddFavoriteDanmaku; result: FavoriteDanmaku }
  updateDanmakuFavorite: { args: { id: string; text: string }; result: FavoriteDanmaku }
  removeDanmakuFavorite: { args: { id: string }; result: { removed: true } }
  getDanmakuRate: { args: { room: string }; result: DanmakuRate }
  getDanmakuUserDetails: { args: { room: string; uid: string }; result: ReturnType<DanmakuFeatures['userDetails']> }
  openDanmakuHistory: { args: { uid: string }; result: { opened: true } }
  getDouyuDelivery: { args: { accountId: string; id: string }; result: DeliveryEvidence | null }
  getDouyuDanmakuColors: { args: { accountId: string; room: string; refresh?: boolean }; result: DanmakuColorPalette }
  sendComposedDouyuMessage: { args: DouyuMessageInput & { mode?: 'message' | 'repeat' }; result: DouyuMessageOutcome }
  previewDouyuMute: { args: DouyuModerationTarget; result: DouyuModerationPermission }
  muteDouyuUser: { args: DouyuMuteInput; result: DouyuModerationOutcome }
  getDouyuRoomInsights: { args: { room: string }; result: DouyuRoomInsights }
  refreshDouyuRoomInsights: { args: { room: string }; result: DouyuRoomInsights }
  getDouyuFollowedRooms: { args: { accountId: string; refresh?: boolean }; result: DouyuFollowedRooms }
  getDouyuBadgeAges: { args: { accountId: string }; result: DouyuBadgeAges }
  getDouyuMonthlySpending: { args: { accountId: string }; result: DouyuMonthlySpending }
  getDouyuWatchTime: { args: { accountId: string; room: string; refresh?: boolean }; result: DouyuWatchTime }
  getDouyuFansWatchTime: { args: { accountId: string; room: string; refresh?: boolean }; result: DouyuFansWatchTime }
  reportDouyuPlayback: { args: { room: string; playing: boolean }; result: DouyuRoomInsights }
  reportDouyuWatchPlayback: { args: DouyuWatchPlaybackReport; result: DouyuWatchState }
  getDouyuWatchState: { args: undefined; result: DouyuWatchState }
  getDouyuLottery: { args: { room: string }; result: DouyuLotterySnapshot }
  openDouyuLotteryRoom: { args: { room: string; activityId: string }; result: { opened: boolean } }
  getBilibiliRoomInsights: { args: { room: string }; result: BilibiliRoomSnapshot }
  getBilibiliWatchEvidence: { args: { room: string }; result: BilibiliWatchEvidenceStatus }
  getBilibiliEmoteCatalog: { args: { room: string }; result: BilibiliEmoteCatalog }
  openBilibiliRoomInfo: { args: { room: string }; result: { opened: boolean } }
  getDouyinLottery: { args: { room: string }; result: DouyinLotterySnapshot | null }
  openDouyinLotteryRoom: { args: DouyinLotteryTarget & { activityId: string }; result: { opened: boolean } }
  openHuyaOnTvRoom: { args: { room: string }; result: { opened: boolean } }
  openPlatformRoomInfo: { args: { role: 'official' | 'commentary'; entry: 'history' | 'time-watched' | 'channel' | 'drops' }; result: { opened: boolean } }
  setDouyuLiveNotifications: { args: DouyuLiveNotificationSettings; result: DouyuLiveNotificationState }
  /** What the main process is running now; a reloaded window starts from this, not from off. */
  getDouyuLiveNotifications: { args: undefined; result: DouyuLiveNotificationState }
  checkAppUpdate: { args: undefined; result: AppUpdateState }
  getAppUpdateState: { args: undefined; result: AppUpdateState }
  getOnlineUpdateState: { args: undefined; result: OnlineUpdateState }
  setOnlineUpdateSource: { args: { source: OnlineUpdateSourceId }; result: OnlineUpdateState }
  checkOnlineUpdate: { args: undefined; result: OnlineUpdateState }
  downloadOnlineUpdate: { args: { kind: OnlineUpdateKind }; result: OnlineUpdateState }
  cancelOnlineUpdate: { args: undefined; result: OnlineUpdateState }
  applyOnlineUpdate: { args: { kind: OnlineUpdateKind }; result: { accepted: boolean } }
  peerSyncConnect: { args: undefined; result: PeerSyncTransportStatus }
  peerSyncSend: { args: ClientToServerMessage; result: { sent: boolean; error?: string } }
  peerSyncDisconnect: { args: undefined; result: { disconnected: true } }
  peerSyncStatus: { args: undefined; result: PeerSyncTransportStatus }
  getSecondaryPopoutWindowState: { args: undefined; result: WindowState | null }
  controlSecondaryPopoutWindow: { args: { action: SecondaryPopoutWindowControlAction }; result: WindowState }
  getChatPopoutWindowState: { args: undefined; result: ChatPopoutWindowState | null }
  controlChatPopoutWindow: { args: { action: ChatPopoutWindowControlAction }; result: ChatPopoutWindowState }
  getOnboardingBootstrap: { args: undefined; result: OnboardingBootstrap }
  getFeedbackContext: { args: undefined; result: FeedbackContext }
  openFeedbackIssue: { args: OpenFeedbackIssueInput; result: OpenFeedbackIssueResult }
  openFeedbackLogFolder: { args: undefined; result: OpenFeedbackLogFolderResult }
  restartApplication: { args: undefined; result: { restarting: boolean } }
}

export type FeatureMethod = keyof FeatureMethods
/** One whitelist shared by preload and the feature dispatcher. */
export const FEATURE_METHODS = [
  ...BACKEND_METHODS,
  'getCs2Schedule', 'openLiquipediaVerification', 'refreshCs2ScheduleAfterVerification', 'getStreamTitles', 'setCs2ScheduleFocus', 'findHuyaOfficialStream', 'searchLiveRooms',
  'listSavedRooms', 'saveRoom', 'importSavedRooms', 'listFollowingSources', 'readFollowingChannels', 'cancelFollowingRead',
  'setSavedRoomNotify', 'setSavedRoomSystemNotice', 'setSavedRoomsPanelOpen', 'removeSavedRoom', 'reorderSavedRooms', 'refreshSavedRooms',
  'activateDouyuRoom', 'getDanmakuFeatures', 'setDanmakuPreferences', 'setMessageAffixes',
  'queryDanmakuHistory', 'queryDanmakuFavorites', 'addDanmakuFavorite', 'updateDanmakuFavorite', 'removeDanmakuFavorite',
  'getDanmakuRate', 'getDanmakuUserDetails', 'openDanmakuHistory', 'getDouyuDelivery', 'getDouyuDanmakuColors', 'sendComposedDouyuMessage',
  'previewDouyuMute', 'muteDouyuUser', 'getDouyuRoomInsights', 'refreshDouyuRoomInsights', 'getDouyuFollowedRooms',
  'getDouyuBadgeAges', 'getDouyuMonthlySpending', 'getDouyuWatchTime', 'reportDouyuPlayback', 'setDouyuLiveNotifications', 'getDouyuLiveNotifications',
  'reportDouyuWatchPlayback', 'getDouyuWatchState',
  'getDouyuFansWatchTime',
  'getDouyuLottery', 'openDouyuLotteryRoom',
  ...BILIBILI_LOTTERY_METHODS,
  'getBilibiliRoomInsights', 'getBilibiliWatchEvidence', 'getBilibiliEmoteCatalog', 'openBilibiliRoomInfo',
  'getDouyinLottery', 'openDouyinLotteryRoom', 'openHuyaOnTvRoom', 'openPlatformRoomInfo',
  'checkAppUpdate', 'getAppUpdateState',
  'getOnlineUpdateState', 'setOnlineUpdateSource', 'checkOnlineUpdate', 'downloadOnlineUpdate',
  'cancelOnlineUpdate', 'applyOnlineUpdate',
  ...WORKSPACE_METHODS,
  ...PLUGIN_METHODS,
  'peerSyncConnect', 'peerSyncSend', 'peerSyncDisconnect', 'peerSyncStatus',
  'getSecondaryPopoutWindowState', 'controlSecondaryPopoutWindow',
  'getChatPopoutWindowState', 'controlChatPopoutWindow',
  'getOnboardingBootstrap',
  'getFeedbackContext', 'openFeedbackIssue', 'openFeedbackLogFolder', 'restartApplication',
] as const satisfies readonly FeatureMethod[]
