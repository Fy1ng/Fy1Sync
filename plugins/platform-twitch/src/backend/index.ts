/**
 * Fy1Sync Independent Twitch Platform Plugin (`fy1.platform-twitch`).
 * Self-contained UtilityProcess backend registering the `twitch` platform provider.
 */

import type {
  PluginBackendContext,
  PluginPlatformAuthStatus,
  PluginPlatformProvider,
} from '../../../../packages/plugin-sdk'
import { matchTwitchInput, resolveTwitchRoom } from './channelParser'
import {
  TWITCH_CAPABILITIES,
  TWITCH_DOMAINS,
  TWITCH_MEDIA_HOSTS,
  TWITCH_PLATFORM_ID,
  TWITCH_PLATFORM_LABEL,
  TWITCH_REFERER,
  TWITCH_SOCKET_HOSTS,
} from './constants'
import { getTwitchFollowingStatus, readTwitchFollowing } from './followingProvider'
import { collectTwitchRoomMetadata } from './roomMetadata'
import { searchTwitchChannels } from './searchProvider'
import { resolveTwitchStream } from './streamResolver'

export { detectTwitchCommercialBreak } from './commercial'

const AUTH_STATUS_CACHE_TTL_MS = 5_000

interface CachedAuthStatus {
  readonly status: PluginPlatformAuthStatus
  readonly fetchedAt: number
}

let activeDisposers: Array<() => void> = []
let cachedAuthStatus: CachedAuthStatus | null = null

function clearAuthScopedCaches(): void {
  cachedAuthStatus = null
}

function readAuthChangedPlatform(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const platform = (data as { platform?: unknown }).platform
  return typeof platform === 'string' ? platform : null
}

export function createTwitchPlatformProvider(ctx: PluginBackendContext): PluginPlatformProvider {
  const getCachedOrFreshStatus = async (): Promise<PluginPlatformAuthStatus> => {
    const now = Date.now()
    if (cachedAuthStatus && now - cachedAuthStatus.fetchedAt < AUTH_STATUS_CACHE_TTL_MS) {
      return cachedAuthStatus.status
    }
    const status = await ctx.auth!.getStatus(TWITCH_PLATFORM_ID)
    cachedAuthStatus = { status, fetchedAt: now }
    return status
  }

  return {
    id: TWITCH_PLATFORM_ID,
    label: TWITCH_PLATFORM_LABEL,
    domains: TWITCH_DOMAINS,
    mediaHosts: TWITCH_MEDIA_HOSTS,
    socketHosts: TWITCH_SOCKET_HOSTS,
    referer: TWITCH_REFERER,
    supportsRoomId: true,
    capabilities: TWITCH_CAPABILITIES,
    matchInput(input) {
      return matchTwitchInput(input)
    },
    async resolveRoom(input) {
      return resolveTwitchRoom(input)
    },
    async resolveStream(req, signal) {
      return resolveTwitchStream(req, { net: ctx.net, auth: ctx.auth }, signal)
    },
    search: {
      async search(req, signal) {
        return searchTwitchChannels(req, { net: ctx.net }, signal)
      },
    },
    roomMetadata: {
      async collect(req, signal) {
        return collectTwitchRoomMetadata(req, { net: ctx.net }, signal)
      },
    },
    following: {
      async getSourceStatus(signal) {
        if (!ctx.auth) {
          return {
            platform: TWITCH_PLATFORM_ID,
            loggedIn: false,
            busy: false,
            feedScope: 'all',
            supportsLiveStatus: true,
          }
        }
        return getTwitchFollowingStatus(
          {
            auth: {
              getStatus: () => getCachedOrFreshStatus(),
              getAuthorization: (platform, url) => ctx.auth!.getAuthorization(platform, url),
            },
          },
          signal,
        )
      },
      async readFollowing(_req, signal) {
        // Always read live auth state during paginated reads so mid-flight changes are caught immediately.
        clearAuthScopedCaches()
        return readTwitchFollowing({ net: ctx.net, auth: ctx.auth }, signal)
      },
    },
  }
}

export function activate(ctx: PluginBackendContext): void {
  deactivate()
  if (!ctx.platform) {
    throw new Error('当前宿主版本不支持 platform.v1 平台插件注册能力')
  }

  const unsubAuth = ctx.onHostEvent('auth:changed', (data) => {
    const platform = readAuthChangedPlatform(data)
    if (!platform || platform === TWITCH_PLATFORM_ID) {
      clearAuthScopedCaches()
    }
  })

  const provider = createTwitchPlatformProvider(ctx)
  const unregPlatform = ctx.platform.register(provider)

  activeDisposers = [unsubAuth, unregPlatform]
  ctx.log.info('Twitch 平台插件已激活', { version: ctx.version })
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
  clearAuthScopedCaches()
}
