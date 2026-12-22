/**
 * Self-contained Bilibili room metadata collector (`getInfoByRoom` with fallback to
 * `get_info` + `get_anchor_in_room`).
 */

import type { PluginBackendContext, PluginPlatformRoomMetadata } from '../../../../packages/plugin-sdk'
import {
  asRecord,
  BILIBILI_USER_AGENT,
  bilibiliId,
  bilibiliMediaImageUrl,
  parseBilibiliRoom,
} from './shared'

const INFO_BY_ROOM_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom'
const LEGACY_GET_INFO_URL = 'https://api.live.bilibili.com/room/v1/Room/get_info'
const ANCHOR_IN_ROOM_URL = 'https://api.live.bilibili.com/live_user/v1/UserInfo/get_anchor_in_room'

function cleanText(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : ''
}

export function parseMetadataTime(value: unknown, now: number): number | null {
  let time: number
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}+08:00` : value
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return null
    time = Date.parse(normalized)
  } else {
    const numeric = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
    time = numeric < 100_000_000_000 ? numeric * 1000 : numeric
  }
  return Number.isSafeInteger(time) && time >= 946_684_800_000 && time <= now ? time : null
}

export function parseBilibiliRoomMetadata(raw: unknown, now: number): PluginPlatformRoomMetadata {
  const payload = asRecord(raw)
  const data = asRecord(payload.data)
  const room = asRecord(data.room_info)
  const anchor = asRecord(asRecord(data.anchor_info).base_info)
  const roomId = bilibiliId(room.room_id)
  const liveStatus = room.live_status
  if (payload.code !== 0 || !roomId || ![0, 1, 2].includes(liveStatus as number)) {
    throw new Error('无法确认哔哩哔哩返回的直播间资料')
  }
  const lastStartedAt = parseMetadataTime(room.live_start_time, now)
  return {
    roomId,
    url: `https://live.bilibili.com/${roomId}`,
    nickname: cleanText(anchor.uname, 200),
    title: cleanText(room.title, 500),
    rawAvatarUrl: bilibiliMediaImageUrl(anchor.face),
    rawCoverUrl: null,
    status: liveStatus === 1 ? 'live' : liveStatus === 2 ? 'replay' : 'offline',
    lastStartedAt,
    startTimeSource: lastStartedAt === null ? null : 'platform',
  }
}

export async function collectBilibiliRoomMetadata(
  ctx: Pick<PluginBackendContext, 'net'>,
  req: { readonly input: string; readonly roomId?: string; readonly url?: string },
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<PluginPlatformRoomMetadata> {
  const target = parseBilibiliRoom(req.roomId || req.url || req.input)
  if (!target) {
    throw new Error('无法识别哔哩哔哩直播间号')
  }

  const fetchJson = async (url: string, referer?: string): Promise<unknown> => {
    const response = await ctx.net.request(
      {
        url,
        method: 'GET',
        platform: 'bilibili',
        timeoutMs: 12_000,
        headers: {
          'User-Agent': BILIBILI_USER_AGENT,
          ...(referer ? { Referer: referer } : {}),
        },
      },
      signal,
    )
    if (!response.ok) {
      throw new Error(`哔哩哔哩房间资料请求失败 (HTTP ${response.status})`)
    }
    return JSON.parse(response.bodyText) as unknown
  }

  const currentNow = now()
  try {
    const raw = await fetchJson(`${INFO_BY_ROOM_URL}?room_id=${target}`, `https://live.bilibili.com/${target}`)
    return parseBilibiliRoomMetadata(raw, currentNow)
  } catch {
    if (signal?.aborted) throw new Error('无法确认哔哩哔哩返回的直播间资料')
    const legacy = asRecord(await fetchJson(`${LEGACY_GET_INFO_URL}?room_id=${target}`))
    const info = asRecord(legacy.data)
    const canonicalRoom = bilibiliId(info.room_id)
    if (legacy.code !== 0 || !canonicalRoom) {
      throw new Error('无法确认哔哩哔哩返回的直播间资料')
    }
    const anchor = asRecord(await fetchJson(`${ANCHOR_IN_ROOM_URL}?roomid=${canonicalRoom}`))
    if (anchor.code !== 0) {
      throw new Error('无法确认哔哩哔哩返回的直播间资料')
    }
    return parseBilibiliRoomMetadata(
      {
        code: 0,
        data: {
          room_info: { ...info, live_start_time: info.live_time },
          anchor_info: { base_info: asRecord(anchor.data).info },
        },
      },
      currentNow,
    )
  }
}
