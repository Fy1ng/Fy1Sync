/**
 * Protocol-boundary offline adapter for `savedRoomFixtures` in non-packaged offline E2E.
 *
 * Synthesizes authentic platform wire responses (HTML / JSON) from registered `SavedRoomMetadata`
 * snapshots so real platform plugin workers parse them end-to-end through `PluginNetworkBridge`
 * with `totalBuiltinCalls === 0`.
 */

import type { SavedRoomMetadata } from '../featureContracts'
import type { PluginNetRequest, PluginNetResponse } from '../../packages/plugin-sdk'
import type { PluginOfflineNetHandler } from './networkBridge'

function lookupSavedFixture(
  fixtures: ReadonlyMap<string, SavedRoomMetadata | null>,
  candidates: readonly string[],
): { found: true; value: SavedRoomMetadata | null } | { found: false } {
  for (const key of candidates) {
    if (key && fixtures.has(key)) {
      return { found: true, value: fixtures.get(key) ?? null }
    }
  }
  return { found: false }
}

function offlineUnavailable(url: string): PluginNetResponse {
  return {
    status: 503,
    ok: false,
    url,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    bodyText: 'Offline metadata fixture unavailable',
    dispatched: true,
  }
}

function buildDouyuMobileHtml(roomId: string): string {
  const payload = {
    pageProps: {
      room: {
        roomInfo: {
          roomInfo: {
            rid: Number(roomId),
          },
        },
      },
    },
  }
  return `<script id="vike_pageContext" type="application/json">${JSON.stringify(payload)}</script>`
}

function buildDouyuBetardJson(roomId: string, value: SavedRoomMetadata): string {
  const isLive = value.status === 'live' || value.status === 'replay'
  return JSON.stringify({
    room: {
      room_id: Number(value.roomId || roomId),
      show_status: isLive ? 1 : 2,
      videoLoop: value.status === 'replay' ? 1 : 0,
      nickname: value.nickname ?? '',
      room_name: value.title ?? '',
      show_time: value.lastStartedAt ? Math.floor(value.lastStartedAt / 1000) : 0,
    },
  })
}

function buildYouTubeWatchHtml(videoId: string, value: SavedRoomMetadata): string {
  const channelId = /^UC[A-Za-z0-9_-]{22}$/.test(value.roomId) ? value.roomId : 'UC1234567890123456789012'
  const nickname = value.nickname ?? ''
  const title = value.title ?? ''
  const isLive = value.status === 'live'
  const isOffline = value.status === 'offline'
  const playerResponse = {
    playabilityStatus: { status: isOffline ? 'LIVE_STREAM_OFFLINE' : 'OK' },
    videoDetails: {
      ...(videoId ? { videoId } : {}),
      channelId,
      author: nickname,
      title,
      isLiveContent: true,
    },
    microformat: {
      playerMicroformatRenderer: {
        liveBroadcastDetails: {
          isLiveNow: isLive,
          ...(value.lastStartedAt ? { startTimestamp: new Date(value.lastStartedAt).toISOString() } : {}),
          ...(isOffline ? { endTimestamp: new Date().toISOString() } : {}),
        },
      },
    },
  }
  const initialData = {
    ...(videoId ? { currentVideoEndpoint: { watchEndpoint: { videoId } } } : {}),
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                videoPrimaryInfoRenderer: {
                  title: { runs: [{ text: title }] },
                  viewCount: { videoViewCountRenderer: { isLive } },
                },
              },
              {
                videoSecondaryInfoRenderer: {
                  owner: {
                    videoOwnerRenderer: {
                      title: { runs: [{ text: nickname }] },
                      navigationEndpoint: { browseEndpoint: { browseId: channelId } },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  }
  return [
    '<!doctype html><html><head></head><body>',
    `<script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script>`,
    `<script>var ytInitialData = ${JSON.stringify(initialData)};</script>`,
    '</body></html>',
  ].join('')
}

export function createSavedRoomOfflineNetHandler(
  fixtures: ReadonlyMap<string, SavedRoomMetadata | null>,
): PluginOfflineNetHandler {
  return async (input: PluginNetRequest, signal: AbortSignal): Promise<PluginNetResponse | null> => {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    if (fixtures.size === 0) return null
    const method = (input.method ?? 'GET').toUpperCase()
    if (method !== 'GET') return null

    const url = new URL(input.url)

    // 1. Douyu room resolution (`m.douyu.com/<room>`) and metadata (`www.douyu.com/betard/<room>`)
    const douyuMobile = url.origin === 'https://m.douyu.com' ? /^\/([1-9][0-9]{0,11})$/.exec(url.pathname) : null
    if (douyuMobile) {
      const room = douyuMobile[1]!
      const hit = lookupSavedFixture(fixtures, [room, `https://www.douyu.com/${room}`, `douyu:${room}`])
      if (!hit.found) return null
      if (!hit.value) return offlineUnavailable(input.url)
      const resolvedId = /^[1-9][0-9]{0,11}$/.test(hit.value.roomId) ? hit.value.roomId : room
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyText: buildDouyuMobileHtml(resolvedId),
        dispatched: true,
      }
    }

    const douyuBetard = url.origin === 'https://www.douyu.com' ? /^\/betard\/([1-9][0-9]{0,11})$/.exec(url.pathname) : null
    if (douyuBetard) {
      const room = douyuBetard[1]!
      const hit = lookupSavedFixture(fixtures, [room, `https://www.douyu.com/${room}`, `douyu:${room}`])
      if (!hit.found) return null
      if (!hit.value) return offlineUnavailable(input.url)
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        bodyText: buildDouyuBetardJson(room, hit.value),
        dispatched: true,
      }
    }

    // 2. YouTube watch / channel live pages
    if (url.hostname === 'www.youtube.com' || url.hostname === 'youtube.com') {
      const watchVideo = url.pathname === '/watch' ? url.searchParams.get('v') : null
      const channelMatch = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/(?:live|streams))?$/.exec(url.pathname)
      const candidates = [
        ...(watchVideo ? [watchVideo, `https://www.youtube.com/watch?v=${watchVideo}`, `youtube:${watchVideo}`] : []),
        ...(channelMatch ? [
          channelMatch[1]!,
          `https://www.youtube.com/channel/${channelMatch[1]!}/live`,
          `https://www.youtube.com/channel/${channelMatch[1]!}`,
        ] : []),
        input.url,
      ]
      const hit = lookupSavedFixture(fixtures, candidates)
      if (!hit.found) return null
      if (!hit.value) return offlineUnavailable(input.url)
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyText: buildYouTubeWatchHtml(watchVideo ?? '', hit.value),
        dispatched: true,
      }
    }

    // 3. Bilibili room metadata (`get_info` + `Master/info`)
    if (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/room/v1/Room/get_info') {
      const room = url.searchParams.get('room_id') ?? ''
      const hit = lookupSavedFixture(fixtures, [room, `https://live.bilibili.com/${room}`, `bilibili:${room}`])
      if (!hit.found) return null
      if (!hit.value) return offlineUnavailable(input.url)
      const isLive = hit.value.status === 'live'
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          code: 0,
          data: {
            room_id: Number(hit.value.roomId || room),
            uid: 50001,
            title: hit.value.title ?? '',
            live_status: isLive ? 1 : 0,
            live_time: hit.value.lastStartedAt ? new Date(hit.value.lastStartedAt).toISOString().replace('T', ' ').slice(0, 19) : '0000-00-00 00:00:00',
          },
        }),
        dispatched: true,
      }
    }

    return null
  }
}
