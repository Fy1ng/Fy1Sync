/**
 * Huya saved-room metadata collector for the standalone Huya plugin (`fy1.platform-huya`).
 * Full behavioral parity with Fy1Sync's `huyaMetadata` HTML collector (`TT_ROOM_DATA` & `TT_PROFILE_INFO`).
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformRoomMetadata,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  cleanText,
  decodeHuyaHtmlEntities,
  HUYA_PLATFORM_ID,
  HUYA_REFERER,
  HUYA_SEARCH_USER_AGENT,
  metadataTime,
  parseHuyaJson,
  parseHuyaRoomOrPrefixed,
  positiveId,
  sanitizeHuyaImageUrl,
} from './constants'

const METADATA_FAIL_MESSAGE = '无法确认平台返回的直播间资料'

export interface HuyaRoomMetadataDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
}

function failMetadata(): never {
  throw new Error(METADATA_FAIL_MESSAGE)
}

export function parseHuyaRoomMetadata(html: string, now: number): PluginPlatformRoomMetadata {
  const room = asRecord(parseHuyaJson(html, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  const profile = asRecord(parseHuyaJson(html, /\bTT_PROFILE_INFO\s*=\s*/, 65_536))
  const roomId = positiveId(room.profileRoom)
  if (!roomId || !['ON', 'OFF', 'REPLAY'].includes(String(room.state))) {
    return failMetadata()
  }
  const lastStartedAt = metadataTime(room.liveStartTime ?? room.startTime, now)
  const status: PluginPlatformRoomMetadata['status'] = room.state === 'OFF'
    ? 'offline'
    : room.state === 'REPLAY' || room.isReplay === true || room.isReplay === 1
      ? 'replay'
      : 'live'

  return {
    roomId,
    url: `https://www.huya.com/${roomId}`,
    nickname: cleanText(decodeHuyaHtmlEntities(String(profile.nick ?? room.nick ?? '')), 200),
    title: cleanText(decodeHuyaHtmlEntities(String(room.introduction ?? room.roomName ?? '')), 500),
    rawAvatarUrl: sanitizeHuyaImageUrl(profile.avatar180 ?? profile.avatar ?? room.avatar180),
    rawCoverUrl: null,
    status,
    lastStartedAt,
    startTimeSource: lastStartedAt === null ? null : 'platform',
  }
}

export async function collectHuyaRoomMetadata(
  req: { readonly input: string; readonly roomId?: string; readonly url?: string },
  deps: HuyaRoomMetadataDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformRoomMetadata> {
  const target = parseHuyaRoomOrPrefixed(req.input)
    ?? (req.roomId ? parseHuyaRoomOrPrefixed(req.roomId) : null)
    ?? (req.url ? parseHuyaRoomOrPrefixed(req.url) : null)
  if (!target) return failMetadata()

  const response = await deps.net.request({
    url: `https://www.huya.com/${target}`,
    method: 'GET',
    platform: HUYA_PLATFORM_ID,
    networkPurpose: 'api',
    headers: {
      'User-Agent': HUYA_SEARCH_USER_AGENT,
      Referer: HUYA_REFERER,
    },
  }, signal)

  if (!response.ok) return failMetadata()
  return parseHuyaRoomMetadata(response.bodyText, (deps.now ?? Date.now)())
}
