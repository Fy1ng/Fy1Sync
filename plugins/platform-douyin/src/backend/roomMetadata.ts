/**
 * Douyin saved-room metadata collector for the standalone Douyin plugin.
 * Full behavioral parity with Fy1Sync's `douyinMetadata` in `server/platforms/roomMetadata.ts`.
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformRoomMetadata,
} from '../../../../packages/plugin-sdk'
import {
  cleanText,
  DOUYIN_METADATA_USER_AGENT,
  DOUYIN_PLATFORM_ID,
  DOUYIN_REFERER,
  DOUYIN_WEB_ENTER_URL,
  MAX_DOUYIN_RESPONSE_BYTES,
  metadataTime,
  sanitizeDouyinImageUrl,
} from './constants'
import { parseDouyinInput, parseDouyinInputOrPrefixed } from './inputParser'
import { parseDouyinPage, parseDouyinWebResponse, type DouyinRoomData } from './pageParser'

const METADATA_FAIL_MESSAGE = '无法确认平台返回的直播间资料'

export interface DouyinRoomMetadataDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
}

function failMetadata(): never {
  throw new Error(METADATA_FAIL_MESSAGE)
}

export function parseDouyinRoomMetadata(room: DouyinRoomData, now: number): PluginPlatformRoomMetadata {
  const roomId = room.webRoom
  if (!roomId || ![2, '2', 4, '4'].includes(room.status as number)) {
    return failMetadata()
  }
  const lastStartedAt = metadataTime(room.startedAt, now)
  return {
    roomId,
    url: `https://live.douyin.com/${roomId}`,
    nickname: cleanText(room.nickname, 200),
    title: cleanText(room.title, 500),
    rawAvatarUrl: sanitizeDouyinImageUrl(room.avatarUrl),
    rawCoverUrl: null,
    status: room.status === 2 || room.status === '2' ? 'live' : 'offline',
    lastStartedAt,
    startTimeSource: lastStartedAt === null ? null : 'platform',
  }
}

export async function collectDouyinRoomMetadata(
  req: { readonly input: string; readonly roomId?: string; readonly url?: string },
  deps: DouyinRoomMetadataDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformRoomMetadata> {
  const target = parseDouyinInputOrPrefixed(req.input)
    ?? (req.roomId ? parseDouyinInputOrPrefixed(req.roomId) : null)
    ?? (req.url ? parseDouyinInputOrPrefixed(req.url) : null)
  if (!target) {
    return failMetadata()
  }

  const pageRes = await deps.net.request({
    url: target.url,
    method: 'GET',
    platform: DOUYIN_PLATFORM_ID,
    networkPurpose: 'api',
    maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
    headers: {
      'User-Agent': DOUYIN_METADATA_USER_AGENT,
      Referer: DOUYIN_REFERER,
    },
  }, signal)

  if (!pageRes.ok) {
    return failMetadata()
  }

  const final = parseDouyinInput(pageRes.url || target.url)
  const expectedWebRoom = target.kind === 'room'
    ? target.room
    : final?.kind === 'room'
      ? final.room
      : undefined
  let data = parseDouyinPage(pageRes.bodyText, expectedWebRoom)
  const webRoom = data?.webRoom ?? expectedWebRoom

  if (!data && webRoom) {
    const apiUrl = `${DOUYIN_WEB_ENTER_URL}?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&web_rid=${webRoom}`
    const apiRes = await deps.net.request({
      url: apiUrl,
      method: 'GET',
      platform: DOUYIN_PLATFORM_ID,
      networkPurpose: 'api',
      maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
      headers: {
        'User-Agent': DOUYIN_METADATA_USER_AGENT,
        Referer: DOUYIN_REFERER,
      },
    }, signal)
    if (!apiRes.ok) return failMetadata()
    let raw: unknown
    try {
      raw = JSON.parse(apiRes.bodyText) as unknown
    } catch {
      return failMetadata()
    }
    data = parseDouyinWebResponse(raw, webRoom)
  }

  if (!data) {
    return failMetadata()
  }
  return parseDouyinRoomMetadata(data, (deps.now ?? Date.now)())
}
