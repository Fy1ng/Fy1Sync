/**
 * Fy1Sync Independent YouTube Platform Plugin (`fy1.platform-youtube`).
 * Self-contained UtilityProcess backend registering the `youtube` platform provider.
 */

import type {
  PluginBackendContext,
  PluginPlatformAuthStatus,
  PluginPlatformProvider,
} from '../../../../packages/plugin-sdk'
import { YouTubeChatSessionManager } from './chatClient'
import {
  YOUTUBE_CAPABILITIES,
  YOUTUBE_DOMAINS,
  YOUTUBE_MEDIA_HOSTS,
  YOUTUBE_PLATFORM_ID,
  YOUTUBE_PLATFORM_LABEL,
  YOUTUBE_REFERER,
} from './constants'
import { getYouTubeFollowingStatus, readYouTubeFollowing } from './followingProvider'
import { collectYouTubeRoomMetadata } from './roomMetadata'
import { searchYouTubeLive } from './searchProvider'
import { resolveYouTubeStream, YouTubeAuthGuard } from './streamResolver'
import { matchYouTubeInput, resolveYouTubeRoom } from './urlParser'

export { readYouTubeLiveChat, youtubeVideoTarget, YOUTUBE_CHAT_STATUS_TEXT, YOUTUBE_CHAT_WRITE_CAPABILITIES } from './chatClient'
export { YouTubeChatReplay } from './chatEvents'

const AUTH_STATUS_CACHE_TTL_MS = 5_000

interface CachedAuthStatus {
  readonly status: PluginPlatformAuthStatus
  readonly fetchedAt: number
}

let activeDisposers: Array<() => void> = []
let activeChatSessions: YouTubeChatSessionManager | null = null
let activeAuthGuard: YouTubeAuthGuard | null = null
let cachedAuthStatus: CachedAuthStatus | null = null

function clearAuthScopedCaches(): void {
  cachedAuthStatus = null
  activeAuthGuard?.onAuthChanged()
}

function readAuthChangedPlatform(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const platform = (data as { platform?: unknown }).platform
  return typeof platform === 'string' ? platform : null
}

export function createYouTubePlatformProvider(
  ctx: PluginBackendContext,
  options?: {
    readonly authGuard?: YouTubeAuthGuard
    readonly chatSessions?: YouTubeChatSessionManager
  },
): {
  readonly provider: PluginPlatformProvider
  readonly authGuard: YouTubeAuthGuard
  readonly chatSessions: YouTubeChatSessionManager
} {
  const authGuard = options?.authGuard ?? new YouTubeAuthGuard()
  const chatSessions = options?.chatSessions ?? new YouTubeChatSessionManager({ net: ctx.net })

  const getCachedOrFreshStatus = async (): Promise<PluginPlatformAuthStatus> => {
    const now = Date.now()
    if (cachedAuthStatus && now - cachedAuthStatus.fetchedAt < AUTH_STATUS_CACHE_TTL_MS) {
      return cachedAuthStatus.status
    }
    const genBefore = authGuard.getAuthGeneration()
    const status = await ctx.auth!.getStatus(YOUTUBE_PLATFORM_ID)
    if (authGuard.getAuthGeneration() === genBefore && !status.busy) {
      cachedAuthStatus = { status, fetchedAt: Date.now() }
    }
    return status
  }

  const provider: PluginPlatformProvider = {
    id: YOUTUBE_PLATFORM_ID,
    label: YOUTUBE_PLATFORM_LABEL,
    domains: YOUTUBE_DOMAINS,
    mediaHosts: YOUTUBE_MEDIA_HOSTS,
    referer: YOUTUBE_REFERER,
    supportsRoomId: true,
    capabilities: YOUTUBE_CAPABILITIES,
    matchInput(input) {
      return matchYouTubeInput(input)
    },
    async resolveRoom(input) {
      return resolveYouTubeRoom(input)
    },
    async resolveStream(req, signal) {
      return resolveYouTubeStream(
        req,
        {
          tools: ctx.tools,
          auth: ctx.auth,
          authGuard,
        },
        signal,
      )
    },
    danmaku: {
      openSession(req, emit) {
        chatSessions.openSession(req, emit)
      },
      closeSession(sessionId) {
        chatSessions.closeSession(sessionId)
      },
    },
    search: {
      async search(req, signal) {
        return searchYouTubeLive(req, { net: ctx.net }, signal)
      },
    },
    roomMetadata: {
      async collect(req, signal) {
        return collectYouTubeRoomMetadata(req, { net: ctx.net }, signal)
      },
    },
    following: {
      async getSourceStatus(signal) {
        if (!ctx.auth) {
          return {
            platform: YOUTUBE_PLATFORM_ID,
            loggedIn: false,
            busy: false,
            feedScope: 'all',
            supportsLiveStatus: false,
          }
        }
        return getYouTubeFollowingStatus(
          {
            auth: {
              getStatus: () => getCachedOrFreshStatus(),
              getCookieHeader: (platform, url, opts) => ctx.auth!.getCookieHeader(platform, url, opts),
              getPlatformCredentials: <T = unknown>(platform: string, scope?: string) =>
                ctx.auth!.getPlatformCredentials<T>(platform, scope),
            },
          },
          signal,
        )
      },
      async readFollowing(_req, signal) {
        // Always read live auth state during paginated reads so mid-flight changes are caught immediately.
        cachedAuthStatus = null
        return readYouTubeFollowing({ net: ctx.net, auth: ctx.auth }, signal)
      },
    },
  }

  return { provider, authGuard, chatSessions }
}

export function activate(ctx: PluginBackendContext): void {
  deactivate()
  if (!ctx.platform) {
    throw new Error('当前宿主版本不支持 platform.v1 平台插件注册能力')
  }

  const { provider, authGuard, chatSessions } = createYouTubePlatformProvider(ctx)
  activeAuthGuard = authGuard
  activeChatSessions = chatSessions

  const unsubAuth = ctx.onHostEvent('auth:changed', (data) => {
    const platform = readAuthChangedPlatform(data)
    if (!platform || platform === YOUTUBE_PLATFORM_ID) {
      clearAuthScopedCaches()
    }
  })

  const unregPlatform = ctx.platform.register(provider)

  activeDisposers = [unsubAuth, unregPlatform]
  ctx.log.info('YouTube 平台插件已激活', { version: ctx.version })
}

export function deactivate(): void {
  const disposers = activeDisposers.splice(0)
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {
      // Teardown is idempotent.
    }
  }
  activeChatSessions?.closeAll()
  activeChatSessions = null
  clearAuthScopedCaches()
  activeAuthGuard = null
}
