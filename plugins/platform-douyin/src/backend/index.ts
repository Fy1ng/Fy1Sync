/**
 * Fy1Sync Independent Douyin Platform Plugin (`fy1.platform-douyin`).
 * Self-contained UtilityProcess backend registering the `douyin` platform provider
 * with stream resolution, protobuf danmaku receiving, signed danmaku sending,
 * room metadata collection, live-only following reads, and ordinary lottery room features.
 */

import type {
  PluginBackendContext,
  PluginPlatformAuthStatus,
  PluginPlatformProvider,
} from '../../../../packages/plugin-sdk'
import {
  DOUYIN_CAPABILITIES,
  DOUYIN_DOMAINS,
  DOUYIN_MEDIA_HOSTS,
  DOUYIN_PLATFORM_ID,
  DOUYIN_PLATFORM_LABEL,
  DOUYIN_REFERER,
  DOUYIN_SOCKET_HOSTS,
} from './constants'
import { DouyinDanmakuSessionManager } from './danmakuClient'
import { DouyinMessageSender, type DouyinMessageInput } from './danmakuSender'
import { getDouyinFollowingStatus, readDouyinFollowing } from './followingProvider'
import { matchDouyinInput } from './inputParser'
import { createDouyinRoomFeaturesHandler } from './roomFeatures'
import { collectDouyinRoomMetadata } from './roomMetadata'
import { resolveDouyinRoom, resolveDouyinStream } from './streamResolver'

const AUTH_STATUS_CACHE_TTL_MS = 5_000

interface CachedAuthStatus {
  readonly status: PluginPlatformAuthStatus
  readonly fetchedAt: number
}

let activeDisposers: Array<() => void> = []
let activeSessions: DouyinDanmakuSessionManager | null = null
let activeSender: DouyinMessageSender | null = null

function readAuthChangedPlatform(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const platform = (data as { platform?: unknown }).platform
  return typeof platform === 'string' ? platform : null
}

export function createDouyinPlatformProvider(
  ctx: PluginBackendContext,
  deps?: {
    readonly sessions?: DouyinDanmakuSessionManager
    readonly sender?: DouyinMessageSender
  },
): {
  readonly provider: PluginPlatformProvider
  readonly sessions: DouyinDanmakuSessionManager
  readonly sender: DouyinMessageSender
  readonly invalidateAuthStatusCache: () => void
  readonly invalidateAllAuth: () => void
} {
  const sessions = deps?.sessions ?? new DouyinDanmakuSessionManager({ net: ctx.net, auth: ctx.auth })
  const sender = deps?.sender ?? new DouyinMessageSender({ net: ctx.net, auth: ctx.auth })
  const roomFeaturesHandler = createDouyinRoomFeaturesHandler({ net: ctx.net, sessions })

  let cachedAuthStatus: CachedAuthStatus | null = null
  let authStatusGeneration = 0

  const invalidateAuthStatusCache = (): void => {
    authStatusGeneration++
    cachedAuthStatus = null
  }

  const invalidateAllAuth = (): void => {
    invalidateAuthStatusCache()
    sender.invalidate()
  }

  const getCachedOrFreshStatus = async (): Promise<PluginPlatformAuthStatus> => {
    const now = Date.now()
    if (cachedAuthStatus && now - cachedAuthStatus.fetchedAt < AUTH_STATUS_CACHE_TTL_MS) {
      return cachedAuthStatus.status
    }
    const gen = authStatusGeneration
    const status = await ctx.auth!.getStatus(DOUYIN_PLATFORM_ID)
    if (gen === authStatusGeneration) {
      cachedAuthStatus = { status, fetchedAt: Date.now() }
    }
    return status
  }

  const provider: PluginPlatformProvider = {
    id: DOUYIN_PLATFORM_ID,
    label: DOUYIN_PLATFORM_LABEL,
    domains: DOUYIN_DOMAINS,
    mediaHosts: DOUYIN_MEDIA_HOSTS,
    socketHosts: DOUYIN_SOCKET_HOSTS,
    referer: DOUYIN_REFERER,
    supportsRoomId: true,
    capabilities: DOUYIN_CAPABILITIES,
    matchInput(input) {
      return matchDouyinInput(input)
    },
    async resolveRoom(input, signal) {
      return resolveDouyinRoom(input, { net: ctx.net, auth: ctx.auth }, signal)
    },
    async resolveStream(req, signal) {
      return resolveDouyinStream(req, { net: ctx.net, auth: ctx.auth }, signal)
    },
    danmaku: {
      openSession(req, emit) {
        sessions.openSession(req.sessionId, req.room, emit)
      },
      closeSession(sessionId) {
        sessions.closeSession(sessionId)
      },
      async querySession(sessionId, kind) {
        return sessions.querySession(sessionId, kind)
      },
    },
    danmakuSend: {
      async getState(req, signal) {
        return sender.getState(signal, req?.refresh === true)
      },
      async send(req, signal) {
        const input: DouyinMessageInput = {
          room: typeof req?.room === 'string' ? req.room : '',
          text: typeof req?.text === 'string' ? req.text : '',
          expectedUid: typeof req?.expectedUid === 'string' ? req.expectedUid : '',
        }
        return sender.send(input, signal)
      },
    },
    roomMetadata: {
      async collect(req, signal) {
        return collectDouyinRoomMetadata(req, { net: ctx.net }, signal)
      },
    },
    following: {
      async getSourceStatus(signal) {
        if (!ctx.auth) {
          return {
            platform: DOUYIN_PLATFORM_ID,
            loggedIn: false,
            busy: false,
            feedScope: 'live-only',
            supportsLiveStatus: true,
          }
        }
        return getDouyinFollowingStatus(
          {
            auth: {
              getStatus: () => getCachedOrFreshStatus(),
              getCookieHeader: (platform, url, options) => ctx.auth!.getCookieHeader(platform, url, options),
            },
          },
          signal,
        )
      },
      async readFollowing(_req, signal) {
        // Only invalidate following auth-status cache; NEVER abort an in-flight danmaku send!
        invalidateAuthStatusCache()
        return readDouyinFollowing({ net: ctx.net, auth: ctx.auth }, signal)
      },
    },
    roomFeatures: {
      async handle(kind, args, signal) {
        return roomFeaturesHandler(kind, args, signal)
      },
    },
  }

  return { provider, sessions, sender, invalidateAuthStatusCache, invalidateAllAuth }
}

export function activate(ctx: PluginBackendContext): void {
  deactivate()
  if (!ctx.platform) {
    throw new Error('当前宿主版本不支持 platform.v1 平台插件注册能力')
  }

  const { provider, sessions, sender, invalidateAllAuth } = createDouyinPlatformProvider(ctx)
  activeSessions = sessions
  activeSender = sender

  const unsubAuth = ctx.onHostEvent('auth:changed', (data) => {
    const platform = readAuthChangedPlatform(data)
    if (!platform || platform === DOUYIN_PLATFORM_ID) {
      invalidateAllAuth()
    }
  })

  const unregPlatform = ctx.platform.register(provider)

  activeDisposers = [
    unsubAuth,
    unregPlatform,
    () => invalidateAllAuth(),
    () => sessions.disposeAll(),
    () => sender.dispose(),
  ]
  ctx.log.info('抖音平台插件已激活', { version: ctx.version })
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
  activeSessions?.disposeAll()
  activeSessions = null
  activeSender?.dispose()
  activeSender = null
}
