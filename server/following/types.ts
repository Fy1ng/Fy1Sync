/** Public, credential-free DTOs for multi-platform following import. Times are Unix milliseconds. */

export const FOLLOWING_PLATFORMS = ['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube'] as const
export type FollowingPlatform = typeof FOLLOWING_PLATFORMS[number]

export type FollowingChannelStatus = 'live' | 'offline' | 'replay' | 'unknown'
export type FollowingCoverage = 'all-pages' | 'partial'
export type FollowingFeedScope = 'all' | 'live-only'

export interface FollowingAccountSummary {
  id: string
  label: string
  loggedIn: boolean
  active: boolean
}

export interface FollowingSourceSummary {
  platform: FollowingPlatform
  loggedIn: boolean
  busy: boolean
  /** Platforms like Douyin only expose currently live followed channels via their web API. */
  feedScope: FollowingFeedScope
  /** Whether the platform returns reliable live/offline status in its following list. */
  supportsLiveStatus: boolean
  /** Optional non-fatal guidance (e.g. Huya unverified cookie scope). */
  scopeUntrusted?: boolean
  accountLabel?: string
  /** Multi-account platforms (Douyu) report saved accounts; v1 reads the active account only. */
  accounts?: FollowingAccountSummary[]
}

export interface FollowedChannelItem {
  id: string
  platform: FollowingPlatform
  /** Canonical public input/URL suitable for saving into Favorites. */
  input: string
  roomId: string
  nickname: string
  title: string
  /** Main-owned opaque `/search-image/<32-hex>` preview path, or null. */
  avatarUrl: string | null
  status: FollowingChannelStatus
  startedAt: number | null
  popularity: number | null
  area?: string
  url: string
}

export interface FollowingReadRequest {
  platform: FollowingPlatform
  accountId?: string
  refresh?: boolean
  requestId?: string
}

export interface FollowingListResult {
  platform: FollowingPlatform
  accountId?: string
  checkedAt: number
  coverage: FollowingCoverage
  feedScope: FollowingFeedScope
  supportsLiveStatus: boolean
  channels: FollowedChannelItem[]
  notice: string | null
}

export interface ImportSavedRoomCandidate {
  platform: FollowingPlatform
  input: string
  label: string
}

export interface ImportSavedRoomsInput {
  role: 'official' | 'commentary'
  notify?: boolean
  items: ImportSavedRoomCandidate[]
}

export interface ImportSavedRoomsResult {
  addedCount: number
  skippedExistingCount: number
  skippedLimitCount: number
  invalidCount: number
}

export function isFollowingPlatform(value: unknown): value is FollowingPlatform {
  return typeof value === 'string' && (FOLLOWING_PLATFORMS as readonly string[]).includes(value)
}
