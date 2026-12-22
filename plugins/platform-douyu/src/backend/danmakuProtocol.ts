/**
 * Douyu STT wire protocol, chat/gift parsers, and public room-signal parsers for `fy1.platform-douyu`.
 *
 * Frame layout (little-endian):
 *   0..3   length  (payload bytes + 9)
 *   4..7   length  (repeated)
 *   8..9   type    (689 = client -> server, 690 = server -> client)
 *   10     encrypt (0)
 *   11     reserved(0)
 *   12..   UTF-8 STT payload, NUL-terminated
 */

import {
  DOUYU_PLATFORM_ID,
  douyuGiftLabel,
  MAX_DOUYU_GIFT_COUNT,
  normalizeDouyuGift,
  normalizeDouyuSender,
  normalizeDouyuUid,
  validDouyuRoom,
  type DouyuGiftMetadata,
  type DouyuSenderMetadata,
} from './constants'

export const CLIENT_MESSAGE_TYPE = 689
export const SERVER_MESSAGE_TYPE = 690

export type DanmakuMessage = Record<string, string>

export interface DouyuChatMessage {
  id: string
  text: string
  username: string
  color: number
  level: number
  receivedAt: number
  room: string
  system: boolean
  platform: 'douyu'
  sender?: DouyuSenderMetadata
  dms?: number
  gift?: DouyuGiftMetadata
}

export interface DouyuRankEntry {
  uid: string | null
  nickname: string
  gold: number | null
  contribution: number | null
}

export interface DouyuRankSnapshot {
  room: string
  receivedAt: number
  source: 'anonymous-ranklist'
  unit: 'douyu-gold-divided-by-100'
  currency: null
  day: DouyuRankEntry[] | null
  week: DouyuRankEntry[] | null
  all: DouyuRankEntry[] | null
}

export type DouyuRoomSignal =
  | { platform: 'douyu'; kind: 'live'; room: string; receivedAt: number; live: boolean; replay: boolean | null }
  | { platform: 'douyu'; kind: 'nobles'; room: string; receivedAt: number; count: number }
  | { platform: 'douyu'; kind: 'ranks'; room: string; receivedAt: number; ranks: DouyuRankSnapshot }

export function encodeFrame(payload: string, type = CLIENT_MESSAGE_TYPE): Buffer {
  const body = Buffer.from(payload, 'utf8')
  const frame = Buffer.allocUnsafe(body.byteLength + 13)
  frame.writeUInt32LE(body.byteLength + 9, 0)
  frame.writeUInt32LE(body.byteLength + 9, 4)
  frame.writeUInt16LE(type, 8)
  frame.writeUInt8(0, 10)
  frame.writeUInt8(0, 11)
  body.copy(frame, 12)
  frame.writeUInt8(0, frame.byteLength - 1)
  return frame
}

/** Split a possibly-coalesced buffer into payload strings. Returns leftover bytes. */
export function decodeFrames(buffer: Buffer): { payloads: string[]; rest: Buffer; invalid?: boolean } {
  const payloads: string[] = []
  let offset = 0

  while (offset + 12 <= buffer.byteLength) {
    const length = buffer.readUInt32LE(offset)
    const repeatedLength = buffer.readUInt32LE(offset + 4)
    if (length < 9 || length > 1_048_576 || repeatedLength !== length) {
      return { payloads, rest: Buffer.alloc(0), invalid: true }
    }
    const end = offset + 4 + length
    if (end > buffer.byteLength) break
    const payload = buffer.subarray(offset + 12, end - 1).toString('utf8')
    if (payload.length > 0) payloads.push(payload)
    offset = end
  }

  return { payloads, rest: buffer.subarray(offset) }
}

export function unescapeStt(value: string): string {
  return value.replace(/@S/g, '/').replace(/@A/g, '@')
}

export function escapeStt(value: string): string {
  return value.replace(/@/g, '@A').replace(/\//g, '@S')
}

/** Parse one STT payload into a flat map. Nested groups are left as raw strings. */
export function parseStt(payload: string): DanmakuMessage {
  const result: DanmakuMessage = {}
  for (const pair of payload.split('/')) {
    if (pair.length === 0) continue
    const separator = pair.indexOf('@=')
    if (separator < 0) continue
    const key = pair.slice(0, separator)
    const value = pair.slice(separator + 2)
    if (key.length === 0) continue
    result[unescapeStt(key)] = unescapeStt(value)
  }
  return result
}

export function serializeStt(fields: Record<string, string | number>): string {
  return (
    Object.entries(fields)
      .map(([key, value]) => `${escapeStt(key)}@=${escapeStt(String(value))}`)
      .join('/') + '/'
  )
}

export const LOGIN_REQUEST = (roomId: string): string =>
  serializeStt({ type: 'loginreq', roomid: roomId })

export const JOIN_GROUP_REQUEST = (roomId: string): string =>
  serializeStt({ type: 'joingroup', rid: roomId, gid: -9999 })

export const KEEPALIVE_REQUEST = (nowSec = Math.floor(Date.now() / 1000)): string =>
  serializeStt({ type: 'mrkl', tick: nowSec })

const COLOR_MAP: Record<string, string> = {
  '0': '#ffffff',
  '1': '#ff0000',
  '2': '#1e87f0',
  '3': '#7ac84b',
  '4': '#ff7f00',
  '5': '#9b39f4',
  '6': '#ff69b4',
}

export function colorForIndex(index: number): string {
  return COLOR_MAP[String(index)] ?? '#ffffff'
}

function decimal(value: string | undefined, maximum: number): number | undefined {
  if (value === undefined || !/^(0|[1-9][0-9]{0,11})$/.test(value)) return undefined
  const num = Number(value)
  return Number.isSafeInteger(num) && num <= maximum ? num : undefined
}

function senderForMessage(message: DanmakuMessage): DouyuSenderMetadata | undefined {
  return normalizeDouyuSender({
    uid: message.uid,
    level: decimal(message.level, 1_000),
    nobleLevel: decimal(message.nl, 1_000),
    fansBadge: { room: message.brid, name: message.bnn, level: decimal(message.bl, 1_000) },
  })
}

/** Convert a parsed STT `chatmsg` payload into a chat message, or null for non-chat traffic. */
export function toChatMessage(
  message: DanmakuMessage,
  room: string,
  now: number,
): DouyuChatMessage | null {
  if (message.type !== 'chatmsg') return null
  const text = message.txt?.trim()
  if (!text) return null
  const sender = senderForMessage(message)
  const dms = decimal(message.dms, 1_000_000_000)
  return {
    id: message.cid || message.cet || `${now}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    username: message.nn?.trim() || '匿名',
    color: Number(message.col ?? '0') || 0,
    level: Number(message.level ?? '0') || 0,
    receivedAt: now,
    room,
    system: false,
    platform: DOUYU_PLATFORM_ID,
    ...(sender ? { sender } : {}),
    ...(dms === undefined ? {} : { dms }),
  }
}

/** Convert a parsed STT `dgb` gift/prop message into a bounded system message. */
export function toGiftMessage(message: DanmakuMessage, room: string, now: number): DouyuChatMessage | null {
  if (message.type !== 'dgb' || !normalizeDouyuUid(room)) return null
  if (message.rid !== undefined && message.rid !== room) return null
  const flag = message.gpf ?? '0'
  if (flag !== '0' && flag !== '1') return null
  const gift = normalizeDouyuGift({
    kind: flag === '1' ? 'prop' : 'gift',
    id: flag === '1' ? message.pid : message.gfid,
    count: message.gfcnt === undefined ? 1 : decimal(message.gfcnt, MAX_DOUYU_GIFT_COUNT),
  })
  if (!gift) return null
  const sender = senderForMessage(message)
  const username = (message.nn ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 64) || '匿名'
  return {
    id: `gift-${now}-${Math.random().toString(36).slice(2, 8)}`,
    text: `${douyuGiftLabel(gift)} x ${gift.count}`,
    username,
    color: 0,
    level: sender?.level ?? 0,
    receivedAt: now,
    room,
    system: true,
    platform: DOUYU_PLATFORM_ID,
    ...(sender ? { sender } : {}),
    gift,
  }
}

const MAX_LIST_BYTES = 128 * 1024
const MAX_ENTRIES = 200
const MAX_GOLD = 1_000_000_000_000_000

const cleanSignalText = (text: string) =>
  text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, 80)

const signalInteger = (value: unknown, max: number): number | null => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) && n <= max ? n : null
}

/** `ranklist` embeds a list of STT records; unescape at each structural layer only. */
export function parseDouyuRankList(raw: unknown): DouyuRankEntry[] | null {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_LIST_BYTES) return null
  if (raw === '') return []
  let value = raw
  for (let depth = 0; depth < 3 && !value.includes('@=') && !value.includes('/') && value.includes('@A'); depth++) {
    value = unescapeStt(value)
  }
  const rows = (!value.includes('@=') && value.includes('/') ? value.split('/') : value.split('//')).filter(Boolean)
  if (rows.length > MAX_ENTRIES) return null
  const result: DouyuRankEntry[] = []
  const seen = new Set<string>()
  for (const encoded of rows) {
    let row = encoded
    for (let depth = 0; depth < 3 && !row.includes('@=') && row.includes('@A'); depth++) row = unescapeStt(row)
    const fields: Record<string, string> = Object.create(null) as Record<string, string>
    for (const pair of row.split('/').filter(Boolean)) {
      const separator = pair.indexOf('@=')
      if (separator <= 0 || separator > 64) return null
      const key = unescapeStt(pair.slice(0, separator))
      if (Object.hasOwn(fields, key)) return null
      fields[key] = unescapeStt(pair.slice(separator + 2))
    }
    if (typeof fields.nickname !== 'string') return null
    const nickname = cleanSignalText(fields.nickname)
    if (!nickname) return null
    const uid = /^[1-9][0-9]{0,19}$/.test(fields.uid ?? '') ? fields.uid! : null
    const gold = signalInteger(fields.gold, MAX_GOLD)
    if (uid && seen.has(uid)) return null
    if (uid) seen.add(uid)
    result.push({ uid, nickname, gold, contribution: gold === null ? null : gold / 100 })
  }
  return result
}

/** Whitelisted public Douyu room signals (`rss`, `oni`, `ranklist`). */
export function parseDouyuRoomSignal(message: DanmakuMessage, room: string, receivedAt: number): DouyuRoomSignal | null {
  if (!validDouyuRoom(room) || !Number.isSafeInteger(receivedAt) || receivedAt < 0
    || (message.rid !== undefined && message.rid !== room)) return null

  if (message.type === 'rss') {
    if (!['0', '1', '2'].includes(message.ss ?? '') || (message.ivl !== undefined && !['0', '1'].includes(message.ivl))) {
      return null
    }
    return {
      platform: DOUYU_PLATFORM_ID,
      kind: 'live',
      room,
      receivedAt,
      live: message.ss === '1',
      replay: message.ivl === undefined ? null : message.ivl === '1',
    }
  }
  if (message.type === 'oni') {
    const count = signalInteger(message.vn, 1_000_000_000)
    return count === null ? null : { platform: DOUYU_PLATFORM_ID, kind: 'nobles', room, receivedAt, count }
  }
  if (message.type !== 'ranklist') return null
  const day = message.list_day === undefined ? null : parseDouyuRankList(message.list_day)
  const week = message.list === undefined ? null : parseDouyuRankList(message.list)
  const all = message.list_all === undefined ? null : parseDouyuRankList(message.list_all)
  if (day === null && week === null && all === null) return null
  const ranks: DouyuRankSnapshot = {
    room,
    receivedAt,
    source: 'anonymous-ranklist',
    unit: 'douyu-gold-divided-by-100',
    currency: null,
    day,
    week,
    all,
  }
  return { platform: DOUYU_PLATFORM_ID, kind: 'ranks', room, receivedAt, ranks }
}
