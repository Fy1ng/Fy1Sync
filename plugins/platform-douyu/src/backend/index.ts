/**
 * Fy1Sync Independent Douyu Platform Plugin (`fy1.platform-douyu`).
 *
 * Self-contained UtilityProcess backend registering the `douyu` platform provider:
 * - Room identity resolution (`matchInput`, `resolveRoom`) using `ctx.net.request` ONLY
 *   (NEVER calls `ctx.douyu.resolveRoom`, avoiding `reentrant-platform-call`)
 * - Stream resolution (`resolveStream`) with iterated MD5 signing & CDN rotation (`networkPurpose: 'media'`)
 * - Anonymous STT WebSocket danmaku sessions (`danmaku.openSession` / `closeSession` / `querySession`)
 * - Authenticated danmaku send & color palette (`danmakuSend`) coordinated with Main's single write-lane
 * - Live search (`search`), saved-room metadata (`roomMetadata`), and account-scoped following (`following`)
 */

import { randomBytes } from 'node:crypto'
import type {
  PluginBackendContext,
  PluginPlatformProvider,
} from '../../../../packages/plugin-sdk'
import {
  DOUYU_CAPABILITIES,
  DOUYU_DOMAINS,
  DOUYU_MEDIA_HOSTS,
  DOUYU_PLATFORM_ID,
  DOUYU_PLATFORM_LABEL,
  DOUYU_REFERER,
  DOUYU_SOCKET_HOSTS,
  type DouyuAccountsSnapshot,
} from './constants'
import { DouyuDanmakuSessionManager } from './danmakuClient'
import { DouyuPluginDanmakuSender } from './danmakuSender'
import { getDouyuFollowingStatus, readDouyuFollowing } from './followingProvider'
import { collectDouyuRoomMetadata } from './roomMetadata'
import {
  DouyuRoomResolver,
  matchDouyuInput,
  toPluginRoomResolution,
} from './roomResolver'
import { searchDouyuRooms } from './searchProvider'
import { resolveDouyuStream } from './streamResolver'
import { createDouyuGiftRuntime } from './giftRuntime'

let activeCleanup: (() => void) | null = null

export function createDouyuPlatformRuntime(ctx: PluginBackendContext): {
  readonly provider: PluginPlatformProvider
  readonly roomResolver: DouyuRoomResolver
  readonly dispose: () => void
} {
  let accountEpoch = 0
  let writeEpoch = 0
  let cachedSnapshot: DouyuAccountsSnapshot | null = null
  const searchDeviceId = randomBytes(16).toString('hex')

  const roomResolver = new DouyuRoomResolver({ net: ctx.net })

  const danmakuManager = new DouyuDanmakuSessionManager({
    openSocket: (input) => {
      if (!ctx.net.openSocket) {
        return Promise.reject(new Error('当前宿主不支持插件 WebSocket 桥接'))
      }
      return ctx.net.openSocket(input)
    },
  })

  const getAccountsSnapshot = async (): Promise<{ accountEpoch: number; snapshot: DouyuAccountsSnapshot }> => {
    const res = await ctx.douyu.getAccountsSnapshot()
    if (res.accountEpoch >= accountEpoch) {
      accountEpoch = res.accountEpoch
      cachedSnapshot = (res.snapshot as DouyuAccountsSnapshot) ?? { activeAccountId: null, accounts: [] }
    }
    return {
      accountEpoch: res.accountEpoch,
      snapshot: (res.snapshot as DouyuAccountsSnapshot) ?? { activeAccountId: null, accounts: [] },
    }
  }

  const getAccountCookieHeader = async (accountId: string, url: string): Promise<string | null> => {
    try {
      const fromDouyu = await ctx.douyu.getCookieHeader(accountId, url)
      if (fromDouyu) return fromDouyu
    } catch {
      // Fall through to auth bridge if douyuBridge is absent in minimal harnesses.
    }
    try {
      return (await ctx.auth?.getCookieHeader(DOUYU_PLATFORM_ID, url, { accountId })) ?? null
    } catch {
      return null
    }
  }

  const getActiveStreamCookieHeader = async (url: string): Promise<string | null> => {
    try {
      const fromAuth = await ctx.auth?.getCookieHeader(DOUYU_PLATFORM_ID, url)
      if (fromAuth) return fromAuth
    } catch {
      // Fall back to douyuBridge active account lookup.
    }
    try {
      const snap = cachedSnapshot ?? (await getAccountsSnapshot()).snapshot
      if (!snap.activeAccountId) return null
      return await ctx.douyu.getCookieHeader(snap.activeAccountId, url)
    } catch {
      return null
    }
  }

  const danmakuSender = new DouyuPluginDanmakuSender({
    net: {
      request: (input, signal) => ctx.net.request(input, signal),
      openSocket: (input) => {
        if (!ctx.net.openSocket) {
          return Promise.reject(new Error('当前宿主不支持插件 WebSocket 桥接'))
        }
        return ctx.net.openSocket(input)
      },
    },
    storage: ctx.storage,
    getAccountsSnapshot,
    isAccountReady: (accountId) => ctx.douyu.isAccountReady(accountId),
    getCookieHeader: getAccountCookieHeader,
    acquireWriteLease: (context, signal) => ctx.douyu.acquireWriteLease(context, signal),
    cancelWriteLease: (operationId) => ctx.douyu.cancelWriteLease(operationId),
    releaseWriteLease: (leaseId) => ctx.douyu.releaseWriteLease(leaseId),
    getWriteLeaseStatus: (operationId) => ctx.douyu.getWriteLeaseStatus(operationId),
    getEpochs: () => ({ accountEpoch, writeEpoch }),
  })

  const disposers: Array<() => void> = []

  disposers.push(ctx.onHostEvent('douyu:accounts', (raw) => {
    const payload = raw as { accountEpoch?: number; snapshot?: DouyuAccountsSnapshot } | null
    if (!payload || typeof payload.accountEpoch !== 'number' || payload.accountEpoch < accountEpoch) return
    const prevActive = cachedSnapshot?.activeAccountId ?? null
    accountEpoch = payload.accountEpoch
    if (payload.snapshot) cachedSnapshot = payload.snapshot
    if (prevActive && prevActive !== cachedSnapshot?.activeAccountId) {
      danmakuSender.invalidateAccount(prevActive)
    } else if (cachedSnapshot?.activeAccountId) {
      danmakuSender.invalidateAccount(cachedSnapshot.activeAccountId)
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:accountEvent', (raw) => {
    const payload = raw as { accountEpoch?: number; event?: { type?: string; accountId?: string } } | null
    if (!payload) return
    if (typeof payload.accountEpoch === 'number' && payload.accountEpoch > accountEpoch) {
      accountEpoch = payload.accountEpoch
    }
    const accountId = payload.event?.accountId
    if (accountId) {
      if (payload.event?.type === 'removed') {
        void danmakuSender.removeAccount(accountId)
      } else {
        danmakuSender.invalidateAccount(accountId)
      }
    } else {
      danmakuSender.invalidateAllAccounts()
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:tasks', (raw) => {
    const payload = raw as { writeEpoch?: number } | null
    if (typeof payload?.writeEpoch === 'number' && payload.writeEpoch > writeEpoch) {
      writeEpoch = payload.writeEpoch
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:writeSettled', (raw) => {
    const payload = raw as { writeEpoch?: number } | null
    if (typeof payload?.writeEpoch === 'number' && payload.writeEpoch > writeEpoch) {
      writeEpoch = payload.writeEpoch
    }
  }))

  disposers.push(ctx.onHostEvent('douyu:leaseAborted', (raw) => {
    const payload = raw as { leaseId?: string } | null
    if (typeof payload?.leaseId === 'string') {
      danmakuSender.notifyLeaseAborted(payload.leaseId)
    }
  }))

  disposers.push(ctx.onHostEvent('auth:changed', (raw) => {
    const platform = raw && typeof raw === 'object' ? (raw as { platform?: unknown }).platform : undefined
    if (!platform || platform === DOUYU_PLATFORM_ID) {
      cachedSnapshot = null
      danmakuSender.invalidateAllAccounts()
    }
  }))

  const provider: PluginPlatformProvider = {
    id: DOUYU_PLATFORM_ID,
    label: DOUYU_PLATFORM_LABEL,
    domains: DOUYU_DOMAINS,
    mediaHosts: DOUYU_MEDIA_HOSTS,
    socketHosts: DOUYU_SOCKET_HOSTS,
    referer: DOUYU_REFERER,
    supportsRoomId: true,
    capabilities: DOUYU_CAPABILITIES,
    matchInput(input) {
      return matchDouyuInput(input)
    },
    async resolveRoom(input, signal) {
      const result = await roomResolver.resolve(input, signal, 'api')
      if (result.ok) {
        return toPluginRoomResolution(result.identity)
      }
      if (result.failure.code === 'room-not-found') {
        return null
      }
      throw Object.assign(new Error(result.failure.message), { code: result.failure.code })
    },
    async resolveStream(req, signal) {
      return resolveDouyuStream(
        req,
        {
          net: ctx.net,
          roomResolver,
          getCookieHeader: getActiveStreamCookieHeader,
        },
        signal,
      )
    },
    danmaku: {
      openSession(req, emit) {
        danmakuManager.openSession(req, emit)
      },
      closeSession(sessionId) {
        danmakuManager.closeSession(sessionId)
      },
      async querySession(sessionId, kind) {
        return danmakuManager.querySession(sessionId, kind)
      },
    },
    danmakuSend: {
      async getState(req, signal) {
        return danmakuSender.getState(req, signal)
      },
      async send(req, signal) {
        return danmakuSender.sendFromPlatformCall(req, signal)
      },
      async getColors(req, signal) {
        return danmakuSender.getColors(req as { accountId?: string; room: string; refresh?: boolean }, signal)
      },
      async setColor(req, signal) {
        return danmakuSender.setColor(req as { accountId?: string; room: string; color: number }, signal)
      },
    },
    search: {
      async search(req, signal) {
        return searchDouyuRooms(req, { net: ctx.net, deviceId: searchDeviceId }, signal)
      },
    },
    roomMetadata: {
      async collect(req, signal) {
        return collectDouyuRoomMetadata(req, { net: ctx.net, roomResolver }, signal)
      },
    },
    following: {
      async getSourceStatus(signal) {
        return getDouyuFollowingStatus({ getAccountsSnapshot }, signal)
      },
      async readFollowing(req, signal) {
        return readDouyuFollowing(
          req,
          {
            net: ctx.net,
            getAccountsSnapshot,
            isAccountReady: (id) => ctx.douyu.isAccountReady(id),
            getCookieHeader: getAccountCookieHeader,
          },
          signal,
        )
      },
    },
  }

  return {
    provider,
    roomResolver,
    dispose: () => {
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* Teardown is idempotent. */ }
      }
      danmakuManager.closeAll()
      danmakuSender.dispose()
      roomResolver.clearCache()
      cachedSnapshot = null
    },
  }
}

export async function activate(ctx: PluginBackendContext): Promise<void> {
  deactivate()
  if (!ctx.platform) {
    throw new Error('当前宿主版本不支持 platform.v1 平台插件注册能力')
  }

  const runtime = createDouyuPlatformRuntime(ctx)
  let giftRuntime: Awaited<ReturnType<typeof createDouyuGiftRuntime>> | null = null
  let unregPlatform: (() => void) | null = null
  try {
    giftRuntime = await createDouyuGiftRuntime(ctx, { roomResolver: runtime.roomResolver })
    unregPlatform = ctx.platform.register(runtime.provider)
  } catch (error) {
    try { unregPlatform?.() } catch { /* Ignore partial cleanup errors. */ }
    try { giftRuntime?.dispose() } catch { /* Ignore partial cleanup errors. */ }
    runtime.dispose()
    throw error
  }

  activeCleanup = () => {
    try { unregPlatform?.() } catch { /* Teardown is idempotent. */ }
    try { giftRuntime?.dispose() } catch { /* Teardown is idempotent. */ }
    runtime.dispose()
  }

  ctx.log.info('斗鱼平台插件已激活', { version: ctx.version })
}

export function deactivate(): void {
  const cleanup = activeCleanup
  activeCleanup = null
  cleanup?.()
}
