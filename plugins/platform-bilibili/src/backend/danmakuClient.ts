/**
 * Self-contained Bilibili binary WebSocket danmaku client and session manager.
 * Uses `node:zlib` (`inflateSync`, `brotliDecompressSync`), `node:crypto`,
 * `ctx.net.request`, `ctx.net.openSocket`, and `ctx.auth`.
 */

import { randomUUID } from 'node:crypto'
import { brotliDecompressSync, inflateSync } from 'node:zlib'
import type {
  PluginBackendContext,
  PluginDanmakuSessionEmitter,
  PluginDanmakuSessionRequest,
  PluginNetSocketHandle,
} from '../../../../packages/plugin-sdk'
import {
  asArray,
  asRecord,
  BILIBILI_ORIGIN,
  BILIBILI_REFERER,
  BILIBILI_USER_AGENT,
  bilibiliCount,
  bilibiliFlag,
  bilibiliId,
  bilibiliImageUrl,
  bilibiliRoomNumber,
  bilibiliText,
  copyBilibiliMetadata,
  parseJsonPreservingUnsafeIntegers,
  type BilibiliMetadata,
  type BilibiliSender,
} from './shared'
import { BilibiliWbiSession, fetchBilibiliApiData, readBilibiliRoomIdentity, signBilibili } from './wbi'

const DANMAKU_INFO_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo'
const PACKET_BUDGET = 4 * 1024 * 1024
const RECENT_ID_LIMIT = 512
const REPLAY_LIMIT = 50
const SUPER_CHAT_LIMIT = 200
const HEARTBEAT_INTERVAL_MS = 30_000
const CONNECT_WATCHDOG_MS = 30_000
const ALIVE_WATCHDOG_MS = 75_000

const GUARD_LABELS: Readonly<Record<number, string>> = {
  1: '总督',
  2: '提督',
  3: '舰长',
}

export interface BilibiliChatMessage extends BilibiliMetadata {
  id: string
  platform: 'bilibili'
  room: `bilibili:${string}`
  text: string
  username: string
  color: number
  level: number
  receivedAt: number
  system: false
}

interface BilibiliRoomEventBase {
  platform: 'bilibili'
  room: `bilibili:${string}`
  receivedAt: number
}

export type BilibiliCountSignal = BilibiliRoomEventBase & {
  kind: 'popularity' | 'watched' | 'likes' | 'online-rank' | 'fans-update'
  count: number
  fansClub?: number
}

export type BilibiliSuperChatDeleteSignal = BilibiliRoomEventBase & {
  kind: 'super-chat-delete'
  ids: string[]
}

export type BilibiliAnchorLotSignal = BilibiliRoomEventBase & {
  kind: 'anchor-lot'
  event: string
  id?: string
  awardName?: string
  danmu?: string
}

export type BilibiliRoomSignal =
  | BilibiliCountSignal
  | BilibiliSuperChatDeleteSignal
  | BilibiliAnchorLotSignal

export interface BilibiliResolvedDanmakuRoom {
  readonly room: string
  readonly token: string
  readonly endpoint: string
  readonly uid: number
  readonly uidRaw?: string
  readonly buvid: string
}

export interface BilibiliSessionMetrics {
  popularity?: { count: number; checkedAt: number }
  watched?: { count: number; checkedAt: number }
  likes?: { count: number; checkedAt: number }
  onlineRank?: { count: number; checkedAt: number }
  fans?: { count: number; fansClub?: number; checkedAt: number }
}

export interface BilibiliRoomInsightsSnapshot {
  room: `bilibili:${string}`
  rate: { receivedLastMinute: number }
  capacity: number
  truncated: boolean
  checkedAt: number
  messages: number
  users: number
  superChats: number
  superChatYuan: number
  metrics: BilibiliSessionMetrics
  lastAnchorLot?: {
    event: string
    id?: string
    awardName?: string
    danmu?: string
    receivedAt: number
  }
}

export function isBilibiliDanmakuEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw)
    return (
      url.protocol === 'wss:'
      && /^[a-z0-9-]+\.chat\.bilibili\.com$/.test(url.hostname)
      && ['', '2245'].includes(url.port)
      && url.pathname === '/sub'
      && !url.search
      && !url.hash
      && !url.username
      && !url.password
    )
  } catch {
    return false
  }
}

export function bilibiliPacket(op: number, body: string): Uint8Array<ArrayBuffer> {
  const bytes = Buffer.from(body, 'utf8')
  const packet = Buffer.alloc(16 + bytes.length)
  packet.writeUInt32BE(packet.length, 0)
  packet.writeUInt16BE(16, 4)
  packet.writeUInt16BE(1, 6)
  packet.writeUInt32BE(op, 8)
  packet.writeUInt32BE(1, 12)
  bytes.copy(packet, 16)
  return new Uint8Array(packet)
}

export function decodeBilibiliPackets(
  data: Uint8Array,
  visit: (op: number, body: Buffer) => void,
): void {
  if (data.byteLength > PACKET_BUDGET) throw new Error('Invalid Bilibili packet')
  let remaining = PACKET_BUDGET
  const decode = (buffer: Buffer, depth: number): void => {
    for (let offset = 0; offset < buffer.length; ) {
      if (buffer.length - offset < 16) throw new Error('Truncated Bilibili packet')
      const length = buffer.readUInt32BE(offset)
      const header = buffer.readUInt16BE(offset + 4)
      const version = buffer.readUInt16BE(offset + 6)
      if (header < 16 || length < header || offset + length > buffer.length) {
        throw new Error('Invalid Bilibili packet length')
      }
      const body = buffer.subarray(offset + header, offset + length)
      if (version === 2 || version === 3) {
        if (depth >= 4 || remaining <= 0) throw new Error('Bilibili decompression limit exceeded')
        const expanded = (version === 2 ? inflateSync : brotliDecompressSync)(body, {
          maxOutputLength: remaining,
        })
        remaining -= expanded.length
        decode(expanded, depth + 1)
      } else if (version === 0 || version === 1) {
        visit(buffer.readUInt32BE(offset + 8), body)
      }
      offset += length
    }
  }
  decode(Buffer.from(data.buffer, data.byteOffset, data.byteLength), 0)
}

function readExtra(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return asRecord(value)
  try {
    return asRecord(parseJsonPreservingUnsafeIntegers(value))
  } catch {
    return {}
  }
}

function readSender(
  user: Record<string, unknown>,
  data: Record<string, unknown>,
  legacyMedal: unknown[] = [],
): BilibiliSender {
  const medal = asRecord(user.medal)
  const base = asRecord(user.base)
  const guard = asRecord(user.guard)
  const name = bilibiliText(medal.name ?? legacyMedal[1] ?? data.fans_medal_name, 80)
  const level = bilibiliCount(medal.level ?? legacyMedal[0] ?? data.fans_medal_level, 1000)
  return {
    admin: bilibiliFlag(data.is_admin),
    gloryLevel: bilibiliCount(data.glory_level ?? asRecord(user.glory).level, 1000),
    siteLevel: bilibiliCount(base.site_level ?? data.site_level, 1000),
    guardLevel: bilibiliCount(guard.level ?? data.guard_level, 3) as BilibiliSender['guardLevel'],
    medal:
      name && level
        ? {
            name,
            level,
            anchorUid: bilibiliId(medal.target_id ?? legacyMedal[12]),
            anchorName: bilibiliText(medal.target_name ?? legacyMedal[2], 128),
            worn: bilibiliFlag(medal.wearing_status ?? data.fans_medal_wearing_status),
          }
        : undefined,
  }
}

export function parseBilibiliRoomEvent(
  raw: unknown,
  canonicalRoom: string,
  receivedAt: number,
): BilibiliChatMessage | BilibiliRoomSignal | null {
  if (!bilibiliRoomNumber(canonicalRoom)) return null
  const message = asRecord(raw)
  if (typeof message.cmd !== 'string') return null
  const command = message.cmd.split(':', 1)[0]!
  const data = asRecord(message.data)
  if (data.room_id !== undefined && bilibiliRoomNumber(data.room_id) !== canonicalRoom) return null
  if (data.roomid !== undefined && bilibiliRoomNumber(data.roomid) !== canonicalRoom) return null

  const room: BilibiliRoomEventBase = {
    platform: 'bilibili',
    room: `bilibili:${canonicalRoom}`,
    receivedAt,
  }

  if (command === 'WATCHED_CHANGE' || command === 'LIKE_INFO_V3_UPDATE') {
    const kind = command === 'WATCHED_CHANGE' ? 'watched' : 'likes'
    const count = bilibiliCount(kind === 'watched' ? data.num : data.click_count)
    return count === undefined ? null : { ...room, kind, count }
  }

  if (command === 'ONLINE_RANK_COUNT') {
    const count = bilibiliCount(data.online_count ?? data.count)
    return count === undefined ? null : { ...room, kind: 'online-rank', count }
  }

  if (command === 'ROOM_REAL_TIME_MESSAGE_UPDATE') {
    const fans = bilibiliCount(data.fans)
    const fansClub = bilibiliCount(data.fans_club)
    if (fans === undefined && fansClub === undefined) return null
    return {
      ...room,
      kind: 'fans-update',
      count: fans ?? 0,
      ...(fansClub !== undefined ? { fansClub } : {}),
    }
  }

  if (command.startsWith('ANCHOR_LOT_')) {
    return {
      ...room,
      kind: 'anchor-lot',
      event: command,
      ...(bilibiliId(data.id) ? { id: bilibiliId(data.id) } : {}),
      ...(bilibiliText(data.award_name, 200) ? { awardName: bilibiliText(data.award_name, 200) } : {}),
      ...(bilibiliText(data.danmu, 200) ? { danmu: bilibiliText(data.danmu, 200) } : {}),
    }
  }

  if (command === 'SUPER_CHAT_MESSAGE_DELETE') {
    const ids = [...new Set(asArray(data.ids).slice(0, 512).flatMap(value => bilibiliId(value) ?? []))]
    return ids.length ? { ...room, kind: 'super-chat-delete', ids } : null
  }

  const user = asRecord(data.uinfo)
  const defaultName = bilibiliText(asRecord(user.base).name ?? data.uname ?? data.username, 128) ?? '匿名'
  const base = { ...room, color: 0xffffff, level: 0, system: false as const }

  if (command === 'SUPER_CHAT_MESSAGE') {
    const start = bilibiliCount(data.start_time, 9_999_999_999)
    const end = bilibiliCount(data.end_time, 9_999_999_999)
    const metadata = copyBilibiliMetadata({
      bilibiliUid: bilibiliId(data.uid ?? user.uid),
      bilibiliSender: readSender(user, data),
      superChat: {
        id: bilibiliId(data.id) ?? '',
        price: typeof data.price === 'number' ? data.price : 0,
        duration: start && end && end > start ? end - start : bilibiliCount(data.time) ?? 0,
        endsAt: end ? end * 1000 : undefined,
        background: String(data.background_bottom_color ?? ''),
        color: String(data.message_font_color ?? ''),
      },
    })
    const text = bilibiliText(data.message, 2000)
    if (!text || !metadata.superChat) return null
    const username = bilibiliText(asRecord(data.user_info).uname, 128) ?? defaultName
    return { ...base, ...metadata, id: `${room.room}:sc:${metadata.superChat.id}`, text, username }
  }

  if (command === 'SEND_GIFT') {
    const name = bilibiliText(data.giftName, 128)
    if (!name) return null
    const paid = bilibiliFlag(data.paid)
    const fromBag = bilibiliFlag(data.bag_gift)
    const combo = asRecord(data.batch_combo_send ?? data.combo_send)
    const metadata = copyBilibiliMetadata({
      bilibiliUid: bilibiliId(data.uid ?? user.uid),
      bilibiliSender: readSender(user, data),
      bilibiliGift: {
        id: bilibiliId(data.giftId),
        name,
        quantity: bilibiliCount(data.num),
        payment: paid === true ? 'paid' : paid === false || data.coin_type === 'silver' ? 'free' : 'unknown',
        fromBag,
        comboId: bilibiliText(combo.batch_combo_id ?? data.batch_combo_id, 128),
        comboTotal: bilibiliCount(combo.batch_combo_num ?? combo.combo_num),
      },
    })
    return {
      ...base,
      ...metadata,
      id: `${room.room}:gift:${bilibiliText(data.tid, 80) ?? randomUUID()}`,
      text: name,
      username: defaultName,
    }
  }

  if (command === 'GUARD_BUY') {
    const guardLevel = bilibiliCount(data.guard_level, 3) as BilibiliSender['guardLevel']
    const giftName = bilibiliText(data.gift_name, 128) ?? (guardLevel ? GUARD_LABELS[guardLevel] : undefined)
    if (!giftName) return null
    const uid = bilibiliId(data.uid)
    const startTime = bilibiliCount(data.start_time, 9_999_999_999)
    const metadata = copyBilibiliMetadata({
      bilibiliUid: uid,
      bilibiliSender: { guardLevel },
      bilibiliGift: {
        id: bilibiliId(data.gift_id),
        name: giftName,
        quantity: bilibiliCount(data.num) ?? 1,
        payment: 'paid',
      },
    })
    const suffix = uid && startTime ? `${uid}:${startTime}` : randomUUID()
    return {
      ...base,
      ...metadata,
      id: `${room.room}:guard:${suffix}`,
      text: giftName,
      username: bilibiliText(data.username, 128) ?? defaultName,
    }
  }

  if (command !== 'DANMU_MSG') return null
  const info = asArray(message.info)
  if (typeof info[1] !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(info[1])) return null
  const text = bilibiliText(info[1], 2000)
  if (!text) return null
  const params = asArray(info[0])
  const sender = asArray(info[2])
  const extraHolder = asRecord(params[15])
  const extra = readExtra(extraHolder.extra)
  const wholeImage = bilibiliImageUrl(asRecord(params[13]).url)
  const emotes = Object.entries(asRecord(extra.emots))
    .slice(0, 31)
    .flatMap(([emoteText, value]) => {
      const url = asRecord(value).url
      return typeof url === 'string' ? [{ text: emoteText, url }] : []
    })
  if (wholeImage) emotes.unshift({ text, url: wholeImage })
  const dmUser = asRecord(extraHolder.user ?? extra.user)
  const rawDmid = bilibiliText(extra.id_str, 80)?.trim()
  const dmid = rawDmid && /^[A-Za-z0-9_-]{1,80}$/.test(rawDmid) ? rawDmid : undefined
  const metadata = copyBilibiliMetadata({
    bilibiliUid: bilibiliId(sender[0]) ?? bilibiliId(dmUser.uid),
    bilibiliDmid: dmid,
    emotes,
    bilibiliEmoteKind: wholeImage ? 'image' : 'inline',
    bilibiliSender: readSender(dmUser, { is_admin: sender[2], guard_level: info[7] }, asArray(info[3])),
  })
  return {
    ...base,
    ...metadata,
    id: `${room.room}:dm:${dmid ?? randomUUID()}`,
    text,
    username: bilibiliText(sender[1], 128) ?? '匿名',
    color: bilibiliCount(params[3], 0xffffff) ?? base.color,
  }
}

export async function resolveBilibiliDanmaku(
  ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
  wbiSession: BilibiliWbiSession,
  room: string,
  options: { forceGuestUid?: boolean; signal?: AbortSignal; now?: () => number } = {},
): Promise<BilibiliResolvedDanmakuRoom> {
  const identity = await readBilibiliRoomIdentity(ctx, room, options.signal)
  const wbiCtx = await wbiSession.getWbiContext(ctx, {
    signal: options.signal,
    targetUrl: DANMAKU_INFO_URL,
    referer: BILIBILI_REFERER,
    includeAuth: !options.forceGuestUid,
    requireFreshNav: true,
  })
  const authenticated = !options.forceGuestUid && wbiCtx.isLogin === true
  const danmuCookie = authenticated ? wbiCtx.cookie : `buvid3=${wbiCtx.buvid3}`
  const wts = String(Math.floor((options.now ?? Date.now)() / 1000))
  const query = signBilibili(
    { id: identity.room, type: '0', web_location: '444.8', wts },
    wbiCtx.wbiKey,
  )
  const info = await fetchBilibiliApiData(ctx, `${DANMAKU_INFO_URL}?${query}`, {
    signal: options.signal,
    cookie: danmuCookie,
    referer: BILIBILI_REFERER,
  })
  const hosts = asArray(info.host_list)
  const endpoint = hosts
    .map(raw => {
      const host = asRecord(raw)
      return typeof host.host === 'string' && [443, 2245].includes(Number(host.wss_port))
        ? `wss://${host.host}:${host.wss_port}/sub`
        : ''
    })
    .filter(isBilibiliDanmakuEndpoint)
    .sort((first, second) => Number(new URL(first).port !== '') - Number(new URL(second).port !== ''))[0]

  if (!endpoint || typeof info.token !== 'string' || !info.token || info.token.length > 8192) {
    throw new Error('无法获取哔哩哔哩弹幕服务器')
  }

  const rawUid = authenticated
    ? wbiCtx.mid ?? bilibiliId(/(?:^|;\s*)DedeUserID=(\d+)/.exec(wbiCtx.cookie)?.[1])
    : undefined
  const numericUid = Number(rawUid ?? 0)
  const safeUid = Number.isSafeInteger(numericUid) ? numericUid : 0

  return {
    room: identity.room,
    token: info.token,
    endpoint,
    uid: safeUid,
    ...(rawUid && !safeUid ? { uidRaw: rawUid } : {}),
    buvid: wbiCtx.buvid3,
  }
}

class ActiveBilibiliDanmakuSession {
  private socket?: PluginNetSocketHandle
  private socketCleanups: Array<() => void> = []
  private attemptController?: AbortController
  private retryTimer?: ReturnType<typeof setTimeout>
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private watchdogTimer?: ReturnType<typeof setTimeout>
  private attempts = 0
  private forceGuestUid = false
  private closed = false
  private state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' = 'idle'
  private canonicalRoom: string

  private readonly seen = new Set<string>()
  private readonly removed = new Set<string>()
  private readonly removedScIds = new Set<string>()
  private readonly observed: BilibiliChatMessage[] = []
  private readonly superChats: BilibiliChatMessage[] = []
  private truncated = false
  private readonly metrics: BilibiliSessionMetrics = {}
  private lastAnchorLot?: BilibiliRoomInsightsSnapshot['lastAnchorLot']

  constructor(
    rawRoom: string,
    private readonly emit: PluginDanmakuSessionEmitter,
    private readonly ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
    private readonly wbiSession: BilibiliWbiSession,
    private readonly now: () => number,
  ) {
    this.canonicalRoom = rawRoom.startsWith('bilibili:') ? rawRoom.slice(9) : rawRoom
  }

  start(): void {
    if (this.closed || this.attemptController) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    const controller = new AbortController()
    this.attemptController = controller
    this.mark('connecting')
    if (controller.signal.aborted || this.closed) return

    this.watchdogTimer = setTimeout(() => this.reconnect(), CONNECT_WATCHDOG_MS)

    void resolveBilibiliDanmaku(this.ctx, this.wbiSession, this.canonicalRoom, {
      forceGuestUid: this.forceGuestUid,
      signal: controller.signal,
      now: this.now,
    })
      .then(async meta => {
        if (controller.signal.aborted || this.closed) return
        if (!bilibiliRoomNumber(meta.room) || !isBilibiliDanmakuEndpoint(meta.endpoint)) {
          throw new Error('哔哩哔哩弹幕地址无效')
        }
        this.canonicalRoom = meta.room
        const openSocket = this.ctx.net.openSocket
        if (!openSocket) {
          throw new Error('插件宿主未提供 WebSocket 能力')
        }
        const handshakeUid = this.forceGuestUid ? 0 : meta.uid
        const socket = await openSocket({
          url: meta.endpoint,
          platform: 'bilibili',
          headers: {
            Origin: BILIBILI_ORIGIN,
            'User-Agent': BILIBILI_USER_AGENT,
          },
        })
        if (controller.signal.aborted || this.closed) {
          try {
            socket.close(1000, 'session-closed')
          } catch {
            /* Best-effort close. */
          }
          return
        }
        this.socket = socket

        const beat = () => {
          if (!controller.signal.aborted && !this.closed) {
            this.send(socket, 2, '[object Object]')
          }
        }

        const offOpen = socket.onOpen(() => {
          if (controller.signal.aborted || this.closed) return
          const authBody = JSON.stringify({
            uid: handshakeUid,
            roomid: Number(meta.room),
            protover: 3,
            platform: 'web',
            type: 2,
            key: meta.token,
            buvid: meta.buvid,
            support_ack: true,
            queue_uuid: randomUUID().slice(0, 8),
            scene: '',
          })
          const wireBody =
            !this.forceGuestUid && meta.uidRaw && /^[1-9]\d{0,19}$/.test(meta.uidRaw)
              ? authBody.replace(/^\{"uid":0,/, `{"uid":${meta.uidRaw},`)
              : authBody
          this.send(socket, 7, wireBody)
        })

        const offMessage = socket.onMessage(rawData => {
          if (controller.signal.aborted || this.closed) return
          const receivedAt = this.now()
          const data =
            rawData instanceof Uint8Array
              ? rawData
              : typeof rawData === 'string'
                ? new TextEncoder().encode(rawData)
                : null
          if (!data) return
          try {
            decodeBilibiliPackets(data, (op, body) => {
              if (controller.signal.aborted || this.closed) return
              try {
                if (op === 8 && this.state === 'connecting') {
                  const reply = asRecord(JSON.parse(body.toString('utf8')))
                  if (reply.code !== 0) {
                    if (handshakeUid !== 0) this.forceGuestUid = true
                    this.reconnect()
                    return
                  }
                  this.attempts = 0
                  this.mark('connected')
                  if (controller.signal.aborted || this.closed) return
                  this.armAliveWatchdog()
                  beat()
                  if (!controller.signal.aborted && !this.closed) {
                    this.heartbeatTimer = setInterval(beat, HEARTBEAT_INTERVAL_MS)
                  }
                } else if (op === 3 && this.state === 'connected') {
                  this.armAliveWatchdog()
                  if (body.length >= 4) {
                    const count = body.readUInt32BE(0)
                    this.recordMetric('popularity', count, receivedAt)
                    this.emit.signal({
                      platform: 'bilibili',
                      kind: 'popularity',
                      room: `bilibili:${meta.room}`,
                      receivedAt,
                      count,
                    })
                  }
                } else if (op === 5 && this.state === 'connected') {
                  const parsed = parseJsonPreservingUnsafeIntegers(body.toString('utf8'))
                  this.observeEvent(parseBilibiliRoomEvent(parsed, meta.room, receivedAt))
                }
              } catch {
                return
              }
            })
          } catch {
            return
          }
        })

        const onDisconnect = () => {
          if (!controller.signal.aborted && !this.closed) {
            this.reconnect()
          }
        }
        const offClose = socket.onClose(onDisconnect)
        const offError = socket.onError(onDisconnect)
        this.socketCleanups = [offOpen, offMessage, offClose, offError]
      })
      .catch(() => {
        if (!controller.signal.aborted && !this.closed) {
          this.reconnect()
        }
      })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.teardownAttempt()
    this.seen.clear()
    this.removed.clear()
    this.removedScIds.clear()
    this.observed.length = 0
    this.superChats.length = 0
    this.truncated = false
    this.attempts = 0
    this.forceGuestUid = false
    this.mark('closed')
  }

  getRoomInsights(): BilibiliRoomInsightsSnapshot {
    const now = this.now()
    const seenIds = new Set(this.observed.map(m => m.id))
    const preservedSuperChats = this.superChats.filter(
      m => !seenIds.has(m.id) && (!m.superChat || !this.removedScIds.has(m.superChat.id)),
    )
    const messages = preservedSuperChats.length ? [...preservedSuperChats, ...this.observed] : this.observed
    const chats = messages.filter(m => !m.superChat && !m.bilibiliGift)
    const scList = messages.flatMap(m => (m.superChat ? [m.superChat] : []))
    const receivedLastMinute = this.observed.filter(
      m => m.receivedAt >= now - 60_000 && !m.superChat && !m.bilibiliGift,
    ).length
    const users = new Set(messages.filter(m => !m.bilibiliGift).flatMap(m => (m.bilibiliUid ? [m.bilibiliUid] : []))).size

    return {
      room: `bilibili:${this.canonicalRoom}`,
      rate: { receivedLastMinute },
      capacity: REPLAY_LIMIT,
      truncated: this.truncated,
      checkedAt: now,
      messages: chats.length,
      users,
      superChats: scList.length,
      superChatYuan: scList.reduce((sum, item) => sum + item.price, 0),
      metrics: structuredClone(this.metrics),
      ...(this.lastAnchorLot ? { lastAnchorLot: { ...this.lastAnchorLot } } : {}),
    }
  }

  private recordMetric(
    key: 'popularity' | 'watched' | 'likes' | 'onlineRank',
    count: number,
    receivedAt: number,
  ): void {
    const existing = this.metrics[key]
    if (existing && existing.checkedAt > receivedAt) return
    this.metrics[key] = { count, checkedAt: receivedAt }
  }

  private observeEvent(event: BilibiliChatMessage | BilibiliRoomSignal | null): void {
    if (!event) return
    if ('kind' in event) {
      if (event.kind === 'super-chat-delete') {
        for (const id of event.ids) {
          this.remember(this.removed, `${event.room}:sc:${id}`)
          this.remember(this.removedScIds, id)
        }
        for (let i = this.observed.length - 1; i >= 0; i--) {
          const item = this.observed[i]!
          if (item.superChat && this.removedScIds.has(item.superChat.id)) {
            this.observed.splice(i, 1)
          }
        }
        for (let i = this.superChats.length - 1; i >= 0; i--) {
          const item = this.superChats[i]!
          if (item.superChat && this.removedScIds.has(item.superChat.id)) {
            this.superChats.splice(i, 1)
          }
        }
      } else if (event.kind === 'watched' || event.kind === 'likes' || event.kind === 'popularity') {
        this.recordMetric(event.kind, event.count, event.receivedAt)
      } else if (event.kind === 'online-rank') {
        this.recordMetric('onlineRank', event.count, event.receivedAt)
      } else if (event.kind === 'fans-update') {
        const existing = this.metrics.fans
        if (!existing || existing.checkedAt <= event.receivedAt) {
          this.metrics.fans = {
            count: event.count,
            ...(event.fansClub !== undefined ? { fansClub: event.fansClub } : {}),
            checkedAt: event.receivedAt,
          }
        }
      } else if (event.kind === 'anchor-lot') {
        this.lastAnchorLot = {
          event: event.event,
          ...(event.id ? { id: event.id } : {}),
          ...(event.awardName ? { awardName: event.awardName } : {}),
          ...(event.danmu ? { danmu: event.danmu } : {}),
          receivedAt: event.receivedAt,
        }
      }
      this.emit.signal(event as unknown as Record<string, unknown>)
      return
    }

    if (this.seen.has(event.id) || this.removed.has(event.id)) return
    this.remember(this.seen, event.id)
    if (event.superChat && !this.removedScIds.has(event.superChat.id)) {
      if (!this.superChats.some(existing => existing.superChat?.id === event.superChat?.id)) {
        this.superChats.push(event)
        if (this.superChats.length > SUPER_CHAT_LIMIT) this.superChats.shift()
      }
    }
    this.observed.push(event)
    if (this.observed.length > REPLAY_LIMIT) {
      this.observed.shift()
      this.truncated = true
    }
    this.emit.observedMessage(event as unknown as Record<string, unknown>)
    this.emit.message(event as unknown as Record<string, unknown>)
  }

  private remember(set: Set<string>, id: string): void {
    if (set.size >= RECENT_ID_LIMIT) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }

  private send(socket: PluginNetSocketHandle, op: number, body: string): void {
    try {
      socket.send(bilibiliPacket(op, body))
    } catch {
      this.reconnect()
    }
  }

  private mark(state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed', detail?: string): void {
    this.state = state
    this.emit.state(state, detail)
  }

  private armAliveWatchdog(): void {
    clearTimeout(this.watchdogTimer)
    this.watchdogTimer = setTimeout(() => this.reconnect(), ALIVE_WATCHDOG_MS)
  }

  private teardownAttempt(): void {
    this.attemptController?.abort()
    this.attemptController = undefined
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    clearTimeout(this.watchdogTimer)
    this.watchdogTimer = undefined
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
    for (const off of this.socketCleanups.splice(0)) {
      try {
        off()
      } catch {
        /* Best-effort listener cleanup. */
      }
    }
    const socket = this.socket
    this.socket = undefined
    try {
      socket?.close(1000, 'session-teardown')
    } catch {
      /* Teardown is idempotent. */
    }
  }

  private reconnect(): void {
    if (this.closed) return
    this.teardownAttempt()
    this.mark('reconnecting', '哔哩哔哩弹幕连接失败，正在重试，请检查网络或登录状态')
    if (this.state === 'reconnecting' && !this.closed) {
      const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(this.attempts++, 5))
      this.retryTimer = setTimeout(() => {
        if (!this.closed) this.start()
      }, delayMs)
    }
  }
}

export class BilibiliDanmakuManager {
  private readonly sessions = new Map<string, ActiveBilibiliDanmakuSession>()
  private readonly now: () => number

  constructor(
    private readonly ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
    private readonly wbiSession: BilibiliWbiSession,
    now: () => number = Date.now,
  ) {
    this.now = now
  }

  openSession(req: PluginDanmakuSessionRequest, emit: PluginDanmakuSessionEmitter): void {
    const existing = this.sessions.get(req.sessionId)
    if (existing) {
      existing.close()
      this.sessions.delete(req.sessionId)
    }
    const session = new ActiveBilibiliDanmakuSession(req.room, emit, this.ctx, this.wbiSession, this.now)
    this.sessions.set(req.sessionId, session)
    session.start()
  }

  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.sessions.delete(sessionId)
    session.close()
  }

  async querySession(sessionId: string, kind: string): Promise<unknown> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    if (kind === 'room-insights') {
      return session.getRoomInsights()
    }
    return null
  }

  closeAll(): void {
    for (const [sessionId, session] of [...this.sessions.entries()]) {
      this.sessions.delete(sessionId)
      session.close()
    }
  }

  get activeCount(): number {
    return this.sessions.size
  }
}
