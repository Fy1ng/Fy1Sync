export const SEARCH_PLATFORMS = ['douyu', 'huya', 'bilibili', 'twitch', 'youtube'] as const
export type BuiltinLiveSearchPlatform = typeof SEARCH_PLATFORMS[number]
export type LiveSearchPlatform = BuiltinLiveSearchPlatform | (string & {})

export type LiveSearchStatus = 'live' | 'replay' | 'offline'

export type LiveSearchPlatformErrorCode =
  | 'proxy-required'
  | 'rate-limited'
  | 'timeout'
  | 'unavailable'
  | 'plugin-required'

export interface LiveSearchItem {
  id: string
  platform: LiveSearchPlatform
  roomId: string
  displayRoom?: string
  url: string
  nickname: string
  title: string
  category?: string
  status: LiveSearchStatus
  viewerCount: number | null
  viewerText?: string
  coverUrl: string | null
  avatarUrl: string | null
  /** Original 0-based relevance rank within its platform result set. */
  relevanceRank: number
}

export interface LiveSearchPlatformState {
  platform: LiveSearchPlatform
  ok: boolean
  count: number
  error?: string
  errorCode?: LiveSearchPlatformErrorCode
  fromCache?: boolean
}

export interface LiveSearchRequest {
  query: string
  platforms?: LiveSearchPlatform[]
  refresh?: boolean
}

export interface LiveSearchResponse {
  query: string
  searchedAt: number
  items: LiveSearchItem[]
  platforms: LiveSearchPlatformState[]
}

const PLATFORM_SET: ReadonlySet<string> = new Set(SEARCH_PLATFORMS)

export function isLiveSearchPlatform(value: unknown): value is BuiltinLiveSearchPlatform {
  return typeof value === 'string' && PLATFORM_SET.has(value)
}
