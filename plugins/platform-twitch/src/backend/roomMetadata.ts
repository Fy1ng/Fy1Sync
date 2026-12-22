/**
 * Twitch saved-room metadata collector for the standalone Twitch plugin.
 * Full behavioral parity with Fy1Sync's `twitchMetadata` GQL collector.
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformRoomMetadata,
} from '../../../../packages/plugin-sdk'
import { parseTwitchChannelOrPrefixed } from './channelParser'
import {
  asRecord,
  cleanText,
  metadataTime,
  positiveId,
  sanitizeTwitchImageUrl,
  TWITCH_GQL_ENDPOINT,
  TWITCH_PLATFORM_ID,
  TWITCH_USER_AGENT,
  TWITCH_WEB_CLIENT_ID,
} from './constants'

const ROOM_METADATA_QUERY =
  'query RoomMetadata($login:String!){user(login:$login){id login displayName profileImageURL(width:150) broadcastSettings{title} stream{id title type createdAt}}}'

const METADATA_FAIL_MESSAGE = '无法确认平台返回的直播间资料'

export interface TwitchRoomMetadataDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
}

function failMetadata(): never {
  throw new Error(METADATA_FAIL_MESSAGE)
}

export function parseTwitchRoomMetadata(
  raw: unknown,
  expected: string,
  now: number,
): PluginPlatformRoomMetadata {
  const payload = asRecord(raw)
  const user = asRecord(asRecord(payload.data).user)
  const stream = asRecord(user.stream)

  if (
    payload.errors
    || !positiveId(user.id)
    || cleanText(user.login).toLowerCase() !== expected
    || !Object.hasOwn(user, 'stream')
  ) {
    return failMetadata()
  }
  if (user.stream !== null && !positiveId(stream.id)) {
    return failMetadata()
  }

  const lastStartedAt = metadataTime(stream.createdAt, now)
  const status: PluginPlatformRoomMetadata['status'] = user.stream === null
    ? 'offline'
    : stream.type === 'rerun'
      ? 'replay'
      : stream.type === 'live'
        ? 'live'
        : 'unknown'

  return {
    roomId: cleanText(user.login).toLowerCase(),
    url: `https://www.twitch.tv/${expected}`,
    nickname: cleanText(user.displayName, 200),
    title: cleanText(stream.title ?? asRecord(user.broadcastSettings).title, 500),
    rawAvatarUrl: sanitizeTwitchImageUrl(user.profileImageURL),
    rawCoverUrl: null,
    status,
    lastStartedAt,
    startTimeSource: lastStartedAt === null ? null : 'platform',
  }
}

export async function collectTwitchRoomMetadata(
  req: { readonly input: string; readonly roomId?: string; readonly url?: string },
  deps: TwitchRoomMetadataDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformRoomMetadata> {
  const target = parseTwitchChannelOrPrefixed(req.input)
    ?? (req.roomId ? parseTwitchChannelOrPrefixed(req.roomId) : null)
    ?? (req.url ? parseTwitchChannelOrPrefixed(req.url) : null)
  if (!target) {
    return failMetadata()
  }

  const response = await deps.net.request({
    url: TWITCH_GQL_ENDPOINT,
    method: 'POST',
    platform: TWITCH_PLATFORM_ID,
    networkPurpose: 'api',
    headers: {
      'Client-ID': TWITCH_WEB_CLIENT_ID,
      'Content-Type': 'application/json',
      'User-Agent': TWITCH_USER_AGENT,
    },
    body: JSON.stringify({
      query: ROOM_METADATA_QUERY,
      variables: { login: target },
    }),
  }, signal)

  if (!response.ok) {
    return failMetadata()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(response.bodyText) as unknown
  } catch {
    return failMetadata()
  }

  return parseTwitchRoomMetadata(parsed, target, (deps.now ?? Date.now)())
}
