/**
 * Independent Bilibili Platform Plugin (`fy1.platform-bilibili`) backend entrypoint.
 * Registers the `bilibili` platform provider with Fy1Sync's PlatformHostRouter and
 * handles `auth:changed` cache invalidation cleanly.
 */

import type {
  PluginBackendContext,
  PluginPlatformProvider,
  PluginRoomResolution,
} from '../../../../packages/plugin-sdk'
import { BilibiliDanmakuManager } from './danmakuClient'
import { BilibiliDanmakuSender } from './danmakuSender'
import { getBilibiliFollowingSourceStatus, readBilibiliFollowingList } from './followingProvider'
import { BilibiliRoomFeatures } from './roomFeatures'
import { collectBilibiliRoomMetadata } from './roomMetadata'
import { searchBilibiliLive } from './searchProvider'
import {
  asRecord,
  BILIBILI_REFERER,
  matchBilibiliInput,
  parseBilibiliRoom,
} from './shared'
import { BilibiliStreamResolver } from './streamResolver'
import { BilibiliWbiSession, readBilibiliRoomIdentity } from './wbi'

interface ActiveRuntime {
  dispose(): void
}

let activeRuntime: ActiveRuntime | null = null

export function createBilibiliPlatformProvider(ctx: PluginBackendContext): {
  provider: PluginPlatformProvider
  invalidateAuth(): void
  dispose(): void
} {
  const wbiSession = new BilibiliWbiSession()
  const streamResolver = new BilibiliStreamResolver(ctx)
  const danmakuManager = new BilibiliDanmakuManager(ctx, wbiSession)
  const danmakuSender = new BilibiliDanmakuSender(ctx)
  const roomFeatures = new BilibiliRoomFeatures(ctx)

  const provider: PluginPlatformProvider = {
    id: 'bilibili',
    label: '哔哩哔哩',
    domains: ['live.bilibili.com'],
    mediaHosts: ['*.hdslb.com'],
    socketHosts: ['*.chat.bilibili.com', 'broadcastlv.chat.bilibili.com'],
    referer: BILIBILI_REFERER,
    supportsRoomId: true,
    capabilities: [
      'stream',
      'danmaku',
      'danmaku-send',
      'search',
      'room-metadata',
      'following',
      'room-features',
    ],
    matchInput(input) {
      return matchBilibiliInput(input)
    },
    async resolveRoom(input, signal): Promise<PluginRoomResolution | null> {
      const bare = parseBilibiliRoom(input)
      if (!bare) return null
      const identity = await readBilibiliRoomIdentity(ctx, bare, signal)
      return {
        roomId: identity.room,
        canonicalRoom: `bilibili:${identity.room}`,
        ...(identity.shortId ? { displayRoom: identity.shortId } : {}),
        url: `https://live.bilibili.com/${identity.room}`,
      }
    },
    resolveStream(req, signal) {
      return streamResolver.resolve(req, signal)
    },
    danmaku: {
      openSession(req, emit) {
        danmakuManager.openSession(req, emit)
      },
      closeSession(sessionId) {
        danmakuManager.closeSession(sessionId)
      },
      querySession(sessionId, kind) {
        return danmakuManager.querySession(sessionId, kind)
      },
    },
    danmakuSend: {
      getState(req, signal) {
        return danmakuSender.getState(req, signal)
      },
      send(req, signal) {
        return danmakuSender.send(req, signal)
      },
      getColors(req, signal) {
        return danmakuSender.getColors(req as { room: string; refresh?: boolean }, signal)
      },
      setColor(req, signal) {
        return danmakuSender.setColor(req as { room: string; color: number; expectedUid?: string }, signal)
      },
    },
    search: {
      search(req, signal) {
        return searchBilibiliLive(ctx, wbiSession, req, signal)
      },
    },
    roomMetadata: {
      collect(req, signal) {
        return collectBilibiliRoomMetadata(ctx, req, signal)
      },
    },
    following: {
      getSourceStatus() {
        return getBilibiliFollowingSourceStatus(ctx)
      },
      readFollowing(_req, signal) {
        return readBilibiliFollowingList(ctx, signal)
      },
    },
    roomFeatures: {
      handle(kind, args, signal) {
        return roomFeatures.handle(kind, args, signal)
      },
    },
  }

  return {
    provider,
    invalidateAuth() {
      wbiSession.invalidateAll()
      danmakuSender.invalidate()
      roomFeatures.invalidate()
    },
    dispose() {
      danmakuManager.closeAll()
      danmakuSender.dispose()
      streamResolver.clearCaches()
      roomFeatures.invalidate()
      wbiSession.invalidateAll()
    },
  }
}

export function activate(ctx: PluginBackendContext): void {
  activeRuntime?.dispose()
  activeRuntime = null

  if (!ctx.platform) {
    throw new Error('插件宿主未提供 platform.v1 能力')
  }

  const runtime = createBilibiliPlatformProvider(ctx)
  const unregisterPlatform = ctx.platform.register(runtime.provider)
  const offAuthChanged = ctx.onHostEvent('auth:changed', data => {
    const payload = asRecord(data)
    if (payload.platform === 'bilibili') {
      runtime.invalidateAuth()
      ctx.log.info('已响应 bilibili 账号状态变更并失效插件内部缓存')
    }
  })

  activeRuntime = {
    dispose() {
      offAuthChanged()
      unregisterPlatform()
      runtime.dispose()
    },
  }
}

export function deactivate(): void {
  activeRuntime?.dispose()
  activeRuntime = null
}
