/**
 * Douyin room features handler (ordinary lottery reader) for the standalone Douyin plugin.
 * Full behavioral parity with Fy1Sync's `server/douyin/douyinLotteryReader.ts` & `src/core/douyinLottery.ts`.
 * Uses anonymous `ttwid=...` metadata queried from `danmaku.querySession('lottery-metadata')`,
 * never accepting account cookies and never relying on `instanceof DouyinDanmakuClient`.
 */

import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  asRecord,
  DOUYIN_PLATFORM_ID,
  DOUYIN_USER_AGENT,
  isRecord,
  isValidUint64Id,
  readHeaderCaseInsensitive,
} from './constants'
import type { DouyinDanmakuSessionManager } from './danmakuClient'
import { douyinMessageRoom } from './danmakuSender'

export const DOUYIN_LOTTERY_POLL_MS = 20_000
export const DOUYIN_LOTTERY_MAX_BYTES = 128 * 1024

export interface DouyinLotteryActivity {
  id: string
  prize: {
    kind: 'virtual-currency' | 'physical'
    name: string
    description: string
    count: number | null
    winners: number | null
  }
  conditions: Array<{ type: number; label: string }>
  commentCommand: string | null
  webSupport: 'app-may-be-required' | 'unknown'
  platformTime: number
  drawTime: number
}

export interface DouyinLotteryTarget {
  room: string
  roomId: string
}

export type DouyinLotterySnapshot = DouyinLotteryTarget & { observedAt: number } & (
  | { status: 'active'; activity: DouyinLotteryActivity }
  | { status: 'empty' | 'unavailable'; activity: null }
)

export interface DouyinLotteryMetadataInput {
  readonly webRoom: string
  readonly roomId: string
  readonly cookie: string
  readonly userAgent: string
}

export interface DouyinLotteryReaderDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
}

const cleanLotteryText = (value: unknown, max = 512): string =>
  typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : ''

export function douyinLotteryId(value: unknown): value is string {
  return isValidUint64Id(value)
}

export function douyinLotteryOfficialUrl(room: unknown): string {
  if (!douyinMessageRoom(room)) throw new Error('Invalid Douyin room')
  return `https://live.douyin.com/${room.slice(7)}`
}

export function douyinLotteryRemaining(activity: DouyinLotteryActivity, elapsedMs: number): number {
  return Math.max(0, Math.ceil(activity.drawTime - activity.platformTime - Math.max(0, elapsedMs) / 1000))
}

function count(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function readId(record: Record<string, unknown>, field: string): string | null {
  const stringId = record[`${field}_str`]
  const raw = record[field]
  const numericId = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw
  if (stringId !== undefined) {
    if (!douyinLotteryId(stringId) || (douyinLotteryId(numericId) && numericId !== stringId)) return null
    return stringId
  }
  return douyinLotteryId(numericId) ? numericId : null
}

export function parseDouyinLottery(
  raw: unknown,
  target: DouyinLotteryTarget,
  observedAt: number,
): DouyinLotterySnapshot {
  const { room, roomId } = target
  const noActivity = (status: 'unavailable' | 'empty'): DouyinLotterySnapshot => ({
    room,
    roomId,
    observedAt,
    status,
    activity: null,
  })
  if (!douyinMessageRoom(room) || !douyinLotteryId(roomId) || !Number.isSafeInteger(observedAt) || observedAt < 0) {
    return noActivity('unavailable')
  }
  const envelope = asRecord(raw)
  if (envelope.status_code !== 0 || !isRecord(envelope.data)) return noActivity('unavailable')
  const data = envelope.data
  if (!Object.keys(data).length || data.lottery_info === null) return noActivity('empty')
  const info = data.lottery_info
  if (!isRecord(info)) return noActivity('unavailable')
  if (!Object.keys(info).length) return noActivity('empty')
  const id = readId(info, 'lottery_id')
  if (!id || readId(info, 'room_id') !== roomId) return noActivity('unavailable')
  const status = count(info.status)
  if (status === null || status > 5) return noActivity('unavailable')
  if (status !== 1) return noActivity('empty')
  const prize = asRecord(info.prize_info)
  const prizeType = count(prize.type)
  if (prizeType !== 1 && prizeType !== 2) return noActivity('unavailable')
  const platformTime = count(info.current_time)
  const drawTime = count(info.draw_time)
  if (
    platformTime === null
    || drawTime === null
    || platformTime < 1_500_000_000
    || platformTime > 4_000_000_000
    || drawTime - platformTime > 86_400
  ) {
    return noActivity('unavailable')
  }
  if (drawTime <= platformTime) return noActivity('empty')
  if (!Array.isArray(info.conditions) || info.conditions.length > 16) return noActivity('unavailable')

  const conditions: DouyinLotteryActivity['conditions'] = []
  const comments: string[] = []
  let webSupport: DouyinLotteryActivity['webSupport'] = 'unknown'
  for (const rawCondition of info.conditions) {
    const condition = asRecord(rawCondition)
    const type = count(condition.type)
    if (type === null || type > 1000) return noActivity('unavailable')
    const content = cleanLotteryText(condition.content, 480)
    const level = count(condition.min_fans_level)
    const labels: Record<number, string> = {
      3: content.trim() ? `发送指定评论：${content}` : '发送指定评论',
      4: '赠送指定礼物',
      5: '加入直播粉丝团',
      6: '在官方入口参与',
      7: level !== null ? `直播粉丝团等级至少 ${level} 级` : '达到指定直播粉丝团等级',
      8: '点亮直播粉丝团',
      9: '分享直播间',
      11: '会员限定',
    }
    conditions.push({ type, label: labels[type] ?? (cleanLotteryText(condition.description) || '其他条件，请在官方确认') })
    if (type === 3) comments.push(content.trim() ? content : '')
    if (![3, 5, 6, 7, 8, 9, 11].includes(type)) webSupport = 'app-may-be-required'
  }

  return {
    room,
    roomId,
    observedAt,
    status: 'active',
    activity: {
      id,
      platformTime,
      drawTime,
      conditions,
      webSupport,
      commentCommand: comments.length === 1 ? comments[0] || null : null,
      prize: {
        kind: prizeType === 1 ? 'virtual-currency' : 'physical',
        name: cleanLotteryText(prize.name).trim() || (prizeType === 1 ? '虚拟币奖励' : '实物奖品'),
        description: cleanLotteryText(prize.prize_description).trim(),
        count: count(info.prize_count),
        winners: count(info.lucky_count),
      },
    },
  }
}

export async function readDouyinLottery(
  metadata: DouyinLotteryMetadataInput,
  parent: AbortSignal,
  deps: DouyinLotteryReaderDeps,
): Promise<DouyinLotterySnapshot> {
  parent.throwIfAborted()
  const target = { room: `douyin:${metadata.webRoom}`, roomId: metadata.roomId }
  const now = deps.now ?? Date.now
  const unavailable = (): DouyinLotterySnapshot => ({
    ...target,
    observedAt: now(),
    status: 'unavailable',
    activity: null,
  })
  if (
    !douyinMessageRoom(target.room)
    || !douyinLotteryId(target.roomId)
    || !/^ttwid=[^;\x00-\x20\x7f]{1,4096}$/.test(metadata.cookie)
  ) {
    return unavailable()
  }

  const roomUrl = douyinLotteryOfficialUrl(target.room)
  const url = new URL('/webcast/lottery/melon/lottery_info/', roomUrl)
  url.search = new URLSearchParams({
    aid: '6383',
    app_name: 'douyin_web',
    live_id: '1',
    device_platform: 'web',
    room_id: target.roomId,
    query_from: '1',
  }).toString()

  const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)])
  try {
    const response = await deps.net.request({
      url: url.href,
      method: 'GET',
      platform: DOUYIN_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'manual',
      timeoutMs: 10_000,
      maxBytes: DOUYIN_LOTTERY_MAX_BYTES,
      headers: {
        'User-Agent': metadata.userAgent || DOUYIN_USER_AGENT,
        Cookie: metadata.cookie,
        Referer: roomUrl,
        Accept: 'application/json',
      },
    }, signal)

    const contentType = readHeaderCaseInsensitive(response.headers, 'content-type') ?? ''
    const contentLength = readHeaderCaseInsensitive(response.headers, 'content-length')
    if (
      signal.aborted
      || response.url !== url.href
      || !response.ok
      || !/^application\/json(?:\s*;|$)/i.test(contentType)
      || (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > DOUYIN_LOTTERY_MAX_BYTES))
      || Buffer.byteLength(response.bodyText, 'utf8') > DOUYIN_LOTTERY_MAX_BYTES
    ) {
      parent.throwIfAborted()
      return unavailable()
    }

    const raw: unknown = JSON.parse(response.bodyText)
    return parseDouyinLottery(raw, target, now())
  } catch {
    parent.throwIfAborted()
    return unavailable()
  }
}

function normalizeMetadata(raw: unknown): DouyinLotteryMetadataInput | null {
  if (!isRecord(raw)) return null
  const webRoom = typeof raw.webRoom === 'string' ? raw.webRoom : ''
  const roomId = typeof raw.roomId === 'string' ? raw.roomId : ''
  const cookie = typeof raw.cookie === 'string'
    ? raw.cookie
    : typeof raw.ttwid === 'string'
      ? (raw.ttwid.startsWith('ttwid=') ? raw.ttwid : `ttwid=${raw.ttwid}`)
      : ''
  const userAgent = typeof raw.userAgent === 'string' && raw.userAgent ? raw.userAgent : DOUYIN_USER_AGENT
  if (!webRoom || !roomId || !cookie) return null
  return { webRoom, roomId, cookie, userAgent }
}

export function createDouyinRoomFeaturesHandler(
  deps: DouyinLotteryReaderDeps & { readonly sessions?: DouyinDanmakuSessionManager },
): (kind: string, args: unknown, signal: AbortSignal) => Promise<unknown> {
  let inFlight: { readonly key: string; readonly promise: Promise<DouyinLotterySnapshot | null> } | null = null

  return async (kind: string, args: unknown, signal: AbortSignal): Promise<unknown> => {
    if (kind !== 'getDouyinLottery') {
      throw Object.assign(new Error(`未知的抖音房间特性操作: ${kind}`), { code: 'not-available' })
    }
    const req = asRecord(args)
    const room = req.room
    if (!douyinMessageRoom(room)) {
      throw Object.assign(new Error('无效的抖音直播间参数'), { code: 'invalid-arguments' })
    }
    const webRoom = room.slice(7)

    // When Main explicitly passed `metadata: null` (e.g. session disconnected), return null immediately.
    if (Object.hasOwn(req, 'metadata') && req.metadata === null) {
      return null
    }

    let metadata = normalizeMetadata(req.metadata)
    let sessionSignal: AbortSignal | null = null
    if (deps.sessions) {
      const connectedSession = deps.sessions.getConnectedSessionByWebRoom(webRoom)
      const liveMeta = connectedSession?.getConnectedMetadata() ?? null
      if (!connectedSession || !liveMeta) {
        return null
      }
      if (!metadata && !Object.hasOwn(req, 'metadata')) {
        metadata = liveMeta
      }
      if (!metadata || metadata.webRoom !== webRoom || liveMeta.roomId !== metadata.roomId) {
        return null
      }
      sessionSignal = connectedSession.getLotterySignal()
    } else if (!metadata || metadata.webRoom !== webRoom) {
      return null
    }

    const combined = sessionSignal ? AbortSignal.any([signal, sessionSignal]) : signal
    if (combined.aborted) return null

    const flightKey = `${room}:${metadata.roomId}`
    if (inFlight && inFlight.key === flightKey) {
      return inFlight.promise
    }

    const work = readDouyinLottery(metadata, combined, deps)
      .then((snapshot) => {
        if (combined.aborted || snapshot.room !== room || snapshot.roomId !== metadata.roomId) return null
        return snapshot
      })
      .catch((error) => {
        if (combined.aborted) return null
        throw error
      })
      .finally(() => {
        if (inFlight?.promise === work) inFlight = null
      })

    inFlight = { key: flightKey, promise: work }
    return work
  }
}
