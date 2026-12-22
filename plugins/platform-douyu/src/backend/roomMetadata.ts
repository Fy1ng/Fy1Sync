/**
 * Douyu saved-room metadata collector for `fy1.platform-douyu`.
 *
 * Resolves the authoritative numeric room ID via our own `DouyuRoomResolver` (`networkPurpose: 'api'`),
 * queries `https://www.douyu.com/betard/<roomId>`, parses live/replay/offline status (with PC page
 * `__next_f` fallback when replay is ambiguous), and returns sanitized `PluginPlatformRoomMetadata`.
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformRoomMetadata,
} from '../../../../packages/plugin-sdk'
import {
  asRecord,
  asRecordOrNull,
  cleanText,
  DOUYU_ORIGIN,
  DOUYU_PLATFORM_ID,
  DOUYU_USER_AGENT,
  metadataTime,
  sanitizeDouyuImageUrl,
  validDouyuRoom,
} from './constants'
import type { DouyuRoomResolver } from './roomResolver'

const METADATA_FAIL_MESSAGE = '无法确认平台返回的直播间资料'

export interface DouyuRoomStatus {
  readonly live: boolean | null
  readonly replay: boolean | null
}

export interface DouyuRoomMetadataDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly roomResolver: DouyuRoomResolver
  readonly now?: () => number
}

function failMetadata(): never {
  throw new Error(METADATA_FAIL_MESSAGE)
}

const binary = (value: unknown): boolean | null =>
  value === 1 || value === '1' ? true : value === 0 || value === '0' ? false : null

export function parseDouyuRoomStatus(room: unknown, expectedRoom: string): DouyuRoomStatus | null {
  const data = asRecordOrNull(room)
  if (!data || validDouyuRoom(data.room_id) !== expectedRoom
    || (data.rid !== undefined && validDouyuRoom(data.rid) !== expectedRoom)) return null
  const flags = [data.videoLoop, data.video_loop, data.is_loop, asRecordOrNull(data.room_biz_all)?.videoLoop]
    .filter(value => value !== undefined)
  const parsed = flags.map(binary)
  const replay = parsed.length && parsed.every(value => value !== null && value === parsed[0]) ? parsed[0]! : null
  const live = data.show_status === 1 || data.show_status === '1'
    ? true
    : [0, 2, '0', '2'].includes(data.show_status as number | string)
      ? false
      : null
  return { live, replay }
}

/** Parse streamed Next.js `__next_f` JSON records from PC room HTML without executing scripts. */
export function parseDouyuPcRoomStatus(page: string, expectedRoom: string): DouyuRoomStatus | null {
  if (!validDouyuRoom(expectedRoom) || Buffer.byteLength(page, 'utf8') > 2 * 1_048_576) return null
  let records = ''
  for (const script of page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    for (const push of script[1]!.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
      try { records += JSON.parse(push[1]!) as string } catch { return null }
      if (records.length > 2 * 1_048_576) return null
    }
  }
  let found: DouyuRoomStatus | null = null
  let visited = 0
  for (const line of records.split('\n')) {
    const match = /^[0-9a-f]+:J?([\[{].*)$/i.exec(line)
    if (!match) continue
    let root: unknown
    try { root = JSON.parse(match[1]!) } catch { continue }
    const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
    while (pending.length) {
      const { value, depth } = pending.pop()!
      if (++visited > 10_000 || depth > 32) return null
      const rec = asRecordOrNull(value)
      if (rec && Object.hasOwn(rec, 'roomInfo')) {
        const candidate = parseDouyuRoomStatus(asRecordOrNull(rec.roomInfo)?.room, expectedRoom)
        if (candidate) {
          if (found && (found.live !== candidate.live || found.replay !== candidate.replay)) return null
          found = candidate
        }
      }
      if (value !== null && typeof value === 'object') {
        for (const child of Object.values(value)) {
          if (child !== null && typeof child === 'object') pending.push({ value: child, depth: depth + 1 })
        }
      }
    }
  }
  return found
}

export function parseDouyuRoomMetadata(
  raw: unknown,
  expected: string,
  now: number,
  fallbackStatus?: DouyuRoomStatus | null,
): PluginPlatformRoomMetadata {
  const payload = asRecord(raw)
  if (Object.hasOwn(payload, 'error') && payload.error !== 0) return failMetadata()
  const data = Object.hasOwn(payload, 'error')
    ? asRecord(Object.hasOwn(payload, 'data') ? payload.data : payload.room)
    : asRecord(payload.room)
  const parsedStatus = parseDouyuRoomStatus(data, expected)
  const status: DouyuRoomStatus | null = parsedStatus && parsedStatus.live !== null && (!parsedStatus.live || parsedStatus.replay !== null)
    ? parsedStatus
    : fallbackStatus ?? parsedStatus
  if (!status || status.live === null || (status.live && status.replay === null)) return failMetadata()

  const avatar = asRecord(data.avatar)
  const avatarRaw = typeof data.avatar === 'string' && data.avatar.trim()
    ? data.avatar
    : avatar.big || avatar.middle || data.avatar_big || data.owner_avatar
  const lastStartedAt = metadataTime(data.show_time, now)

  return {
    roomId: expected,
    url: `${DOUYU_ORIGIN}/${expected}`,
    nickname: cleanText(data.nickname, 200),
    title: cleanText(data.room_name, 500),
    rawAvatarUrl: sanitizeDouyuImageUrl(avatarRaw),
    rawCoverUrl: null,
    status: status.live ? (status.replay ? 'replay' : 'live') : 'offline',
    lastStartedAt,
    startTimeSource: lastStartedAt === null ? null : 'platform',
  }
}

export async function collectDouyuRoomMetadata(
  req: { readonly input: string; readonly roomId?: string; readonly url?: string },
  deps: DouyuRoomMetadataDeps,
  signal?: AbortSignal,
): Promise<PluginPlatformRoomMetadata> {
  const candidates = [req.input, req.roomId, req.url].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
  let roomId: string | null = null
  for (const candidate of candidates) {
    const resolved = await deps.roomResolver.resolve(candidate, signal, 'api')
    if (resolved.ok) {
      roomId = resolved.identity.room
      break
    }
  }
  if (!roomId) return failMetadata()

  const res = await deps.net.request(
    {
      url: `${DOUYU_ORIGIN}/betard/${roomId}`,
      method: 'GET',
      platform: DOUYU_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'follow',
      timeoutMs: 15_000,
      headers: {
        Accept: 'application/json',
        'User-Agent': DOUYU_USER_AGENT,
        Referer: `${DOUYU_ORIGIN}/`,
      },
    },
    signal,
  )
  if (!res.ok) return failMetadata()

  let parsed: unknown
  try {
    parsed = JSON.parse(res.bodyText) as unknown
  } catch {
    return failMetadata()
  }

  const now = (deps.now ?? Date.now)()
  try {
    return parseDouyuRoomMetadata(parsed, roomId, now)
  } catch {
    // If `betard` lacked replay flag while live, try bounded PC page fallback before failing.
    if (signal?.aborted) return failMetadata()
    const payload = asRecord(parsed)
    const data = Object.hasOwn(payload, 'error')
      ? asRecord(Object.hasOwn(payload, 'data') ? payload.data : payload.room)
      : asRecord(payload.room)
    const initial = parseDouyuRoomStatus(data, roomId)
    if (!initial || initial.live !== true || initial.replay !== null) {
      return failMetadata()
    }
    const pcRes = await deps.net.request(
      {
        url: `${DOUYU_ORIGIN}/${roomId}`,
        method: 'GET',
        platform: DOUYU_PLATFORM_ID,
        networkPurpose: 'api',
        redirect: 'follow',
        timeoutMs: 15_000,
        headers: {
          Accept: 'text/html',
          'User-Agent': DOUYU_USER_AGENT,
          'Cache-Control': 'no-cache',
        },
      },
      signal,
    )
    if (!pcRes.ok) return failMetadata()
    const fallbackStatus = parseDouyuPcRoomStatus(pcRes.bodyText, roomId)
    return parseDouyuRoomMetadata(parsed, roomId, now, fallbackStatus)
  }
}
