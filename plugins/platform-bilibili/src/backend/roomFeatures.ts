/**
 * Self-contained Bilibili room features handler:
 * - `readBilibiliLottery`: Anchor lottery status check (`room_init` + `Anchor/Check`)
 * - `getBilibiliWatchEvidence`: Watch-time evidence status (`room_init` + auth check)
 * - `getBilibiliEmoteCatalog`: Room emote packages (`GetEmoticons`)
 * - `resolveRoomIdentity` / `room-identity`: Canonical room identity lookup
 */

import type { PluginBackendContext } from '../../../../packages/plugin-sdk'
import {
  asRecord,
  BILIBILI_REFERER,
  BILIBILI_USER_AGENT,
  bilibiliCount,
  bilibiliId,
  bilibiliImageUrl,
  bilibiliRoomNumber,
  bilibiliText,
  makeCodedError,
} from './shared'
import { fetchBilibiliApiData, readBilibiliRoomIdentity, type BilibiliRoomIdentity } from './wbi'

const LIVE_API = 'https://api.live.bilibili.com'
const LOTTERY_TIMEOUT_MS = 8_000
const LOTTERY_IDENTITY_TTL_MS = 300_000
const MAX_IDENTITY_CACHE = 128

export type BilibiliLotteryPhase =
  | 'empty'
  | 'ongoing'
  | 'settling'
  | 'ended'
  | 'login-required'
  | 'restricted'
  | 'unavailable'
  | 'unverified'

export interface BilibiliLotteryActivity {
  id: string
  prize: string
  prizeCount: number | null
  joinType: number
  requireType: number
  requireValue: number | null
  requireText: string
  joinText: string
  messages: string[]
  giftName: string
  giftCount: number | null
  giftPrice: number | null
  joined: boolean | null
}

export interface BilibiliLotterySnapshot {
  room: string | null
  phase: BilibiliLotteryPhase
  activity: BilibiliLotteryActivity | null
  serverNow: number | null
  observedFrom: number | null
  endsAt: number | null
  checkedAt: number
  clockSource: 'payload' | 'http-date' | null
  clockUncertaintyMs: number | null
  reminder: boolean
}

export interface BilibiliWatchEvidenceStatus {
  readonly platform: 'bilibili'
  readonly room: string
  readonly accountRef: string | null
  readonly liveStartedAt: number | null
  readonly checkedAt: number
  readonly todaySeconds: null
  readonly cumulativeSeconds: null
  readonly watchTaskProgress: null
  readonly reason: 'login-required' | 'session-unconfirmed' | 'no-verified-reader'
  readonly officialRoomUrl: string
}

export interface BilibiliEmoteItem {
  id?: string
  text: string
  url: string
  requiredMedalLevel?: number
  unique?: string
  unlocked?: boolean
}

export interface BilibiliEmotePackage {
  name: string
  pkgType?: number
  emotes: BilibiliEmoteItem[]
}

export interface BilibiliEmoteCatalog {
  platform: 'bilibili'
  room: string
  accountRef: string
  checkedAt: number
  sendPermission: 'unverified'
  packages: BilibiliEmotePackage[]
}

const numericRoom = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,11}$/.test(value)

const integer = (value: unknown, max = Number.MAX_SAFE_INTEGER): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null

const cleanLotteryText = (value: unknown, limit = 500): string =>
  typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, limit) : ''

const exactCommand = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 500 && !/[\x00-\x1f\x7f]/.test(value) ? value : null

export function parseBilibiliLotteryRoom(input: unknown): string | null {
  if (numericRoom(input)) return input
  if (typeof input !== 'string' || input.length > 2048) return null
  const prefixed = /^(?:b|bili|bilibili|b站|哔哩哔哩)\s*[:：]?\s*([1-9][0-9]{0,11})$/i.exec(input.trim())
  if (prefixed) return prefixed[1]!
  try {
    const url = new URL(input.startsWith('live.bilibili.com/') ? `https://${input}` : input)
    if (
      !['https:', 'http:'].includes(url.protocol)
      || url.hostname !== 'live.bilibili.com'
      || url.port
      || url.username
      || url.password
      || !/^\/[1-9][0-9]{0,11}\/?$/.test(url.pathname)
    ) {
      return null
    }
    return url.pathname.replace(/\//g, '')
  } catch {
    return null
  }
}

export function bilibiliLotteryEmpty(
  room: string | null,
  checkedAt: number,
  phase: BilibiliLotteryPhase = 'empty',
): BilibiliLotterySnapshot {
  return {
    room,
    phase,
    activity: null,
    serverNow: null,
    observedFrom: null,
    endsAt: null,
    checkedAt,
    clockSource: null,
    clockUncertaintyMs: null,
    reminder: false,
  }
}

export function parseBilibiliLottery(
  raw: unknown,
  room: string,
  checkedAt: number,
  httpDate?: string | null,
  elapsedMs = 0,
): BilibiliLotterySnapshot {
  const envelope = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  if (!numericRoom(room) || !Number.isFinite(checkedAt) || !envelope || typeof envelope.code !== 'number') {
    return bilibiliLotteryEmpty(room, checkedAt, 'unverified')
  }
  if (envelope.code === -101) return bilibiliLotteryEmpty(room, checkedAt, 'login-required')
  if ([-352, -412, 412, 429].includes(envelope.code)) return bilibiliLotteryEmpty(room, checkedAt, 'restricted')
  if (envelope.code !== 0) return bilibiliLotteryEmpty(room, checkedAt, 'unavailable')
  if (envelope.data === null) return bilibiliLotteryEmpty(room, checkedAt)
  const data =
    envelope.data !== null && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? (envelope.data as Record<string, unknown>)
      : null
  if (
    !data
    || integer(data.id) === null
    || !data.id
    || typeof data.award_name !== 'string'
    || !data.award_name.trim()
    || integer(data.join_type) === null
    || integer(data.require_type) === null
    || (data.room_id !== undefined && String(data.room_id) !== room)
  ) {
    return bilibiliLotteryEmpty(room, checkedAt, 'unverified')
  }

  const stamp = data.current_timestamp ?? data.current_time
  const timestamp = typeof stamp === 'number' && Number.isFinite(stamp) ? stamp * 1000 : NaN
  const fromHeader = httpDate ? Date.parse(httpDate) : NaN
  const validTime = (value: number) =>
    Number.isFinite(value) && value >= Date.UTC(2020, 0, 1) && value <= Date.UTC(2100, 0, 1)
  const clockSource = validTime(timestamp) ? 'payload' : validTime(fromHeader) ? 'http-date' : null
  const reference = clockSource === 'payload' ? timestamp : clockSource === 'http-date' ? fromHeader : null
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= LOTTERY_TIMEOUT_MS ? elapsedMs : null
  const time = integer(data.time, 86_400)
  const serverNow = reference === null || elapsed === null ? null : reference + elapsed / 2
  const endsAt = reference !== null && time !== null ? reference + time * 1000 : null
  const clockUncertaintyMs = serverNow === null || elapsed === null ? null : 1000 + elapsed / 2
  let phase: BilibiliLotteryPhase =
    data.lot_status === 0 ? 'ongoing' : data.lot_status === 1 ? 'settling' : data.lot_status === 2 ? 'ended' : 'unverified'
  if (phase === 'ongoing' && serverNow !== null && endsAt !== null && endsAt <= serverNow) phase = 'ended'

  const candidates = [
    data.danmu,
    ...(Array.isArray(data.danmu_new) ? data.danmu_new.slice(0, 32).map(item => asRecord(item).danmu) : []),
  ]
  const messages = [...new Set(candidates.map(exactCommand).filter((value): value is string => value !== null))]
  return {
    room,
    checkedAt,
    phase,
    serverNow,
    observedFrom: reference,
    endsAt,
    clockSource,
    clockUncertaintyMs,
    reminder: false,
    activity: {
      id: String(data.id),
      prize: cleanLotteryText(data.award_name),
      prizeCount: integer(data.award_num, 1_000_000),
      joinType: data.join_type as number,
      requireType: data.require_type as number,
      requireValue: integer(data.require_value),
      requireText: cleanLotteryText(data.require_text),
      joinText: cleanLotteryText(data.join_type_text),
      messages,
      giftName: cleanLotteryText(data.gift_name, 120),
      giftCount: integer(data.gift_num),
      giftPrice: integer(data.gift_price),
      joined: data.status === 2 ? true : data.status === 1 ? false : null,
    },
  }
}

export function buildBilibiliWatchEvidenceStatus(
  identity: BilibiliRoomIdentity,
  accountRef: string | null,
  checkedAt: number,
): BilibiliWatchEvidenceStatus {
  const reason = !accountRef
    ? 'login-required'
    : !identity.live || !identity.liveStartedAt
      ? 'session-unconfirmed'
      : 'no-verified-reader'
  return {
    platform: 'bilibili',
    room: identity.room,
    accountRef,
    liveStartedAt: identity.liveStartedAt ?? null,
    checkedAt,
    todaySeconds: null,
    cumulativeSeconds: null,
    watchTaskProgress: null,
    reason,
    officialRoomUrl: `https://live.bilibili.com/${identity.room}`,
  }
}

export function parseBilibiliEmotePackages(raw: unknown): BilibiliEmotePackage[] {
  if (!Array.isArray(raw)) {
    throw makeCodedError('unavailable', '哔哩哔哩未返回可用的表情目录')
  }
  return raw.slice(0, 64).flatMap(item => {
    const group = asRecord(item)
    const name = bilibiliText(group.pkg_name, 100)
    if (!name || !Array.isArray(group.emoticons)) return []
    const pkgType = bilibiliCount(group.pkg_type, 100)
    const emotes = group.emoticons.slice(0, 256).flatMap(rawEmote => {
      const emote = asRecord(rawEmote)
      const url = bilibiliImageUrl(emote.url)
      const text = bilibiliText(emote.emoji, 100)
      if (!url || !text) return []
      const rawUnique = bilibiliText(emote.emoticon_unique, 128)?.trim()
      const unique = rawUnique && !/[\x00-\x1f\x7f]/.test(rawUnique) ? rawUnique : undefined
      const unlocked = emote.perm === 1 ? true : emote.perm === 0 ? false : undefined
      return [
        {
          ...(bilibiliId(emote.emoticon_id) ? { id: bilibiliId(emote.emoticon_id) } : {}),
          text,
          url,
          ...(bilibiliCount(emote.unlock_need_level, 1000) !== undefined
            ? { requiredMedalLevel: bilibiliCount(emote.unlock_need_level, 1000) }
            : {}),
          ...(unique ? { unique } : {}),
          ...(unlocked !== undefined ? { unlocked } : {}),
        },
      ]
    })
    return [{ name, ...(pkgType !== undefined ? { pkgType } : {}), emotes }]
  })
}

export class BilibiliRoomFeatures {
  private readonly lotteryIdentities = new Map<string, { room: string; expires: number }>()
  private readonly now: () => number

  constructor(
    private readonly ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
    now: () => number = Date.now,
  ) {
    this.now = now
  }

  invalidate(): void {
    this.lotteryIdentities.clear()
  }

  private async resolveAccountRef(): Promise<string | null> {
    if (!this.ctx.auth) return null
    const st = await this.ctx.auth.getStatus('bilibili').catch(() => null)
    if (!st || !st.loggedIn || st.busy) return null
    return st.uid ? `bilibili:${st.uid}` : `bilibili-${st.revision}`
  }

  private async getLotteryJson(
    url: string,
    signal: AbortSignal | undefined,
    authenticated: boolean,
  ): Promise<{ raw: unknown; date: string | null; elapsed: number }> {
    const started = this.now()
    const authStatus = authenticated && this.ctx.auth ? await this.ctx.auth.getStatus('bilibili').catch(() => null) : null
    const useAuth = Boolean(authenticated && this.ctx.auth && !authStatus?.busy)
    const response = await this.ctx.net.request(
      {
        url,
        method: 'GET',
        platform: 'bilibili',
        timeoutMs: LOTTERY_TIMEOUT_MS,
        maxBytes: 128 * 1024,
        redirect: 'manual',
        ...(useAuth ? { authPlatform: 'bilibili' } : {}),
        headers: {
          Referer: BILIBILI_REFERER,
          'User-Agent': BILIBILI_USER_AGENT,
        },
      },
      signal,
    )
    if (response.status === 412 || response.status === 429) {
      return { raw: { code: -352 }, date: null, elapsed: 0 }
    }
    if (!response.ok) {
      throw new Error('哔哩哔哩活动读取失败')
    }
    return {
      raw: JSON.parse(response.bodyText) as unknown,
      date: response.headers.date ?? null,
      elapsed: Math.max(0, this.now() - started),
    }
  }

  private async readLottery(input: string, signal?: AbortSignal): Promise<BilibiliLotterySnapshot> {
    signal?.throwIfAborted()
    const room = parseBilibiliLotteryRoom(input)
    if (!room) return bilibiliLotteryEmpty(null, this.now(), 'unverified')
    let canonical: string | null = null
    try {
      const cached = this.lotteryIdentities.get(room)
      if (cached && cached.expires > this.now()) {
        canonical = cached.room
      } else {
        const { raw } = await this.getLotteryJson(`${LIVE_API}/room/v1/Room/room_init?id=${room}`, signal, false)
        const envelope = asRecord(raw)
        const data = asRecord(envelope.data)
        if (envelope.code === -101 || envelope.code === -352) {
          return parseBilibiliLottery(raw, room, this.now())
        }
        const id = integer(data.room_id)
        if (envelope.code !== 0 || id === null || !numericRoom(String(id))) {
          return bilibiliLotteryEmpty(null, this.now(), 'unverified')
        }
        canonical = String(id)
        if (this.lotteryIdentities.size >= MAX_IDENTITY_CACHE) {
          const oldest = this.lotteryIdentities.keys().next().value
          if (oldest !== undefined) this.lotteryIdentities.delete(oldest)
        }
        this.lotteryIdentities.set(room, { room: canonical, expires: this.now() + LOTTERY_IDENTITY_TTL_MS })
      }
      const result = await this.getLotteryJson(
        `${LIVE_API}/xlive/lottery-interface/v1/Anchor/Check?roomid=${canonical}`,
        signal,
        true,
      )
      signal?.throwIfAborted()
      return parseBilibiliLottery(result.raw, canonical, this.now(), result.date, result.elapsed)
    } catch {
      signal?.throwIfAborted()
      return bilibiliLotteryEmpty(canonical, this.now(), 'unavailable')
    }
  }

  async handle(kind: string, rawArgs: unknown, signal?: AbortSignal): Promise<unknown> {
    const args = asRecord(rawArgs)

    if (kind === 'bilibili-lottery-read' || kind === 'bilibili-lottery' || kind === 'readBilibiliLottery') {
      const input = typeof args.input === 'string' ? args.input : typeof args.room === 'string' ? args.room : ''
      return this.readLottery(input, signal)
    }

    if (kind === 'getBilibiliWatchEvidence') {
      const rawRoom = typeof args.room === 'string' ? args.room.replace(/^bilibili:/, '') : ''
      const target = bilibiliRoomNumber(rawRoom)
      if (!target) throw makeCodedError('invalid-arguments', '哔哩哔哩房间号无效')
      const [identity, accountRef] = await Promise.all([
        readBilibiliRoomIdentity(this.ctx, target, signal),
        this.resolveAccountRef(),
      ])
      signal?.throwIfAborted()
      if (identity.room !== target) throw makeCodedError('room-changed', '直播间身份已变化')
      return buildBilibiliWatchEvidenceStatus(identity, accountRef, this.now())
    }

    if (kind === 'getBilibiliEmoteCatalog') {
      const rawRoom = typeof args.room === 'string' ? args.room.replace(/^bilibili:/, '') : ''
      const target = bilibiliRoomNumber(rawRoom)
      if (!target) throw makeCodedError('invalid-arguments', '哔哩哔哩房间号无效')
      const accountRef = await this.resolveAccountRef()
      signal?.throwIfAborted()
      if (!accountRef) throw makeCodedError('login-required', '请先登录哔哩哔哩')
      const data = await fetchBilibiliApiData(
        this.ctx,
        `${LIVE_API}/xlive/web-ucenter/v2/emoticon/GetEmoticons?platform=pc&room_id=${target}`,
        { signal, authPlatform: 'bilibili' },
      )
      signal?.throwIfAborted()
      return {
        platform: 'bilibili',
        room: target,
        accountRef,
        checkedAt: this.now(),
        sendPermission: 'unverified',
        packages: parseBilibiliEmotePackages(data.data),
      } satisfies BilibiliEmoteCatalog
    }

    if (kind === 'resolveRoomIdentity' || kind === 'room-identity') {
      const rawRoom = typeof args.room === 'string' ? args.room.replace(/^bilibili:/, '') : ''
      const target = bilibiliRoomNumber(rawRoom)
      if (!target) throw makeCodedError('invalid-arguments', '哔哩哔哩房间号无效')
      return readBilibiliRoomIdentity(this.ctx, target, signal)
    }

    throw makeCodedError('not-available', `不支持的哔哩哔哩房间扩展操作: ${kind}`)
  }
}
