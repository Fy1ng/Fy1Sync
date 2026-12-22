/**
 * Fy1Sync Independent Huya Platform Plugin (`fy1.platform-huya`).
 * Self-contained UtilityProcess backend registering the `huya` platform provider.
 */

import type {
  PluginBackendContext,
  PluginPlatformAuthStatus,
  PluginPlatformProvider,
} from '../../../../packages/plugin-sdk'
import {
  HUYA_CAPABILITIES,
  HUYA_DOMAINS,
  HUYA_MEDIA_HOSTS,
  HUYA_PLATFORM_ID,
  HUYA_PLATFORM_LABEL,
  HUYA_REFERER,
  HUYA_SOCKET_HOSTS,
  matchHuyaInput,
} from './constants'
import { HuyaDanmakuSessionManager } from './danmakuClient'
import { HuyaMessageSender } from './danmakuSender'
import type { HuyaMessageInput } from './danmakuSendProtocol'
import { getHuyaFollowingStatus, readHuyaFollowing } from './followingProvider'
import { collectHuyaRoomMetadata } from './roomMetadata'
import { searchHuyaChannels } from './searchProvider'
import { resolveHuyaRoomIdentity, resolveHuyaStream } from './streamResolver'

const AUTH_STATUS_CACHE_TTL_MS = 5_000

interface CachedAuthStatus {
  readonly status: PluginPlatformAuthStatus
  readonly fetchedAt: number
}

let activeDisposers: Array<() => void> = []
let activeSender: HuyaMessageSender | null = null
let activeDanmaku: HuyaDanmakuSessionManager | null = null
let cachedAuthStatus: CachedAuthStatus | null = null
let authCacheGen = 0

function clearAuthScopedCaches(): void {
  authCacheGen++
  cachedAuthStatus = null
}

function readAuthChangedEvent(data: unknown): {
  platform: string | null
  busy?: boolean
  accountEpoch?: number
} {
  if (!data || typeof data !== 'object') return { platform: null }
  const rec = data as { platform?: unknown; busy?: unknown; accountEpoch?: unknown }
  const accountEpoch = typeof rec.accountEpoch === 'number'
    && Number.isSafeInteger(rec.accountEpoch)
    && rec.accountEpoch >= 1
    ? rec.accountEpoch
    : undefined
  return {
    platform: typeof rec.platform === 'string' ? rec.platform : null,
    ...(typeof rec.busy === 'boolean' ? { busy: rec.busy } : {}),
    ...(accountEpoch !== undefined ? { accountEpoch } : {}),
  }
}

export function createHuyaPlatformProvider(
  ctx: PluginBackendContext,
  sender: HuyaMessageSender,
  danmaku: HuyaDanmakuSessionManager,
): PluginPlatformProvider {
  const getCachedOrFreshStatus = async (): Promise<PluginPlatformAuthStatus> => {
    const now = Date.now()
    if (cachedAuthStatus && now - cachedAuthStatus.fetchedAt < AUTH_STATUS_CACHE_TTL_MS) {
      return cachedAuthStatus.status
    }
    const gen = authCacheGen
    const status = await ctx.auth!.getStatus(HUYA_PLATFORM_ID)
    if (gen === authCacheGen) {
      cachedAuthStatus = { status, fetchedAt: Date.now() }
    }
    return status
  }

  return {
    id: HUYA_PLATFORM_ID,
    label: HUYA_PLATFORM_LABEL,
    domains: HUYA_DOMAINS,
    mediaHosts: HUYA_MEDIA_HOSTS,
    socketHosts: HUYA_SOCKET_HOSTS,
    referer: HUYA_REFERER,
    supportsRoomId: true,
    capabilities: HUYA_CAPABILITIES,
    matchInput(input) {
      return matchHuyaInput(input)
    },
    async resolveRoom(input, signal) {
      return resolveHuyaRoomIdentity(input, { net: ctx.net }, signal)
    },
    async resolveStream(req, signal) {
      return resolveHuyaStream(req, { net: ctx.net, auth: ctx.auth, tools: ctx.tools }, signal)
    },
    danmaku: {
      async openSession(req, emit) {
        await sender.syncEpochFromHost()
        danmaku.openSession(req, emit)
      },
      closeSession(sessionId) {
        danmaku.closeSession(sessionId)
      },
      async querySession(sessionId, kind) {
        return danmaku.querySession(sessionId, kind)
      },
    },
    danmakuSend: {
      async getState(req, signal) {
        return sender.state(signal, req?.refresh === true)
      },
      async send(req, signal) {
        return sender.send(req as unknown as HuyaMessageInput, signal)
      },
      async getColors(req, signal) {
        const refresh = Boolean((req as { refresh?: unknown } | undefined)?.refresh === true)
        return sender.getDanmakuColors(req.room, signal, refresh)
      },
    },
    search: {
      async search(req, signal) {
        return searchHuyaChannels(req, { net: ctx.net }, signal)
      },
    },
    roomMetadata: {
      async collect(req, signal) {
        return collectHuyaRoomMetadata(req, { net: ctx.net }, signal)
      },
    },
    following: {
      async getSourceStatus(signal) {
        if (!ctx.auth) {
          return {
            platform: HUYA_PLATFORM_ID,
            loggedIn: false,
            busy: false,
            feedScope: 'all',
            supportsLiveStatus: true,
          }
        }
        return getHuyaFollowingStatus(
          {
            auth: {
              getStatus: () => getCachedOrFreshStatus(),
              getPlatformCredentials: (platform, scope) => ctx.auth!.getPlatformCredentials(platform, scope),
            },
          },
          signal,
        )
      },
      async readFollowing(_req, signal) {
        clearAuthScopedCaches()
        return readHuyaFollowing({ net: ctx.net, auth: ctx.auth }, signal)
      },
    },
  }
}

export function activate(ctx: PluginBackendContext): void {
  deactivate()
  if (!ctx.platform) {
    throw new Error('当前宿主版本不支持 platform.v1 平台插件注册能力')
  }

  const sender = new HuyaMessageSender({ net: ctx.net, auth: ctx.auth })
  const danmaku = new HuyaDanmakuSessionManager(ctx.net, {
    selfIdentity: () => sender.verifiedIdentity(),
    currentAccountEpoch: () => sender.currentAccountEpoch(),
  })
  activeSender = sender
  activeDanmaku = danmaku

  const unsubAuth = ctx.onHostEvent('auth:changed', (data) => {
    const evt = readAuthChangedEvent(data)
    if (!evt.platform || evt.platform === HUYA_PLATFORM_ID) {
      clearAuthScopedCaches()
      sender.invalidate({
        ...(evt.busy !== undefined ? { busy: evt.busy } : {}),
        ...(evt.accountEpoch !== undefined ? { accountEpoch: evt.accountEpoch } : {}),
      })
    }
  })

  const provider = createHuyaPlatformProvider(ctx, sender, danmaku)
  const unregPlatform = ctx.platform.register(provider)

  activeDisposers = [unsubAuth, unregPlatform]
  void sender.syncEpochFromHost()
  ctx.log.info('虎牙平台插件已激活', { version: ctx.version })
}

export function deactivate(): void {
  const disposers = activeDisposers.splice(0)
  for (const dispose of disposers) {
    try { dispose() } catch { /* Teardown is idempotent. */ }
  }
  const danmaku = activeDanmaku
  activeDanmaku = null
  try { danmaku?.closeAll() } catch { /* Teardown is idempotent. */ }
  const sender = activeSender
  activeSender = null
  try { sender?.dispose() } catch { /* Teardown is idempotent. */ }
  clearAuthScopedCaches()
}
