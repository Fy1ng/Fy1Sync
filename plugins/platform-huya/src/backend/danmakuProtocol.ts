/**
 * Self-contained Huya danmaku page identity parser, WebSocket TARS protocol codec,
 * and bounded incremental HTTP Slice framing parser (zlib inflate with strict limits).
 */

import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  asRecord,
  HUYA_PLATFORM_ID,
  HUYA_REFERER,
  HUYA_USER_AGENT,
  parseHuyaJson,
  parseHuyaRoom,
} from './constants'
import { HuyaTarsReader, HuyaTarsWriter, type HuyaDanmakuRoomIdentity } from './wup'

export const MAX_HUYA_FRAME = 1_048_576
const MAX_COLLECTION = 256
const MAX_FIELDS = 4096
const MAX_PAGE = 2 * 1_048_576
const CONNECT_TIMEOUT_MS = 15_000

const invalidRoom = () => new Error('无法读取虎牙弹幕房间信息')
const invalidFrame = () => new Error('Invalid Huya danmaku frame')

export interface HuyaVerifiedIdentity {
  readonly uid: string
  readonly accountEpoch: number
  readonly deriveEchoKey: (room: string, rawMessageId: unknown) => string | undefined
}

export interface HuyaSenderMetadata {
  userLevel: number | null
  fansBadge: { name: string; level: number } | null
  nobleLevel: number | null
  guardLevel: number | null
  superFan: boolean | null
  roomAdmin: boolean | null
}

export interface HuyaChatMetadata {
  kind: 'text' | 'on-tv-barrage'
  textColor: number | null
  bulletColor: number | null
  sender: HuyaSenderMetadata
}

export interface HuyaChatMessage {
  id: string
  text: string
  username: string
  color: number
  level: number
  receivedAt: number
  room: string
  system: boolean
  platform: 'huya'
  huyaGift?: { id: string; count: number; name?: string }
  huyaChat?: HuyaChatMetadata
}

export interface HuyaViewerSignal {
  platform: 'huya'
  kind: 'viewers'
  room: string
  receivedAt: number
  count: number
  messageId?: string
}

export interface HuyaDecodeSelfMeta {
  accountEpoch: number
  echoKey: string
}

export interface HuyaDecodeResult {
  command: number | null
  registered: boolean
  registrationFailed: boolean
  heartbeat: boolean
  messages: HuyaChatMessage[]
  selfMeta: WeakMap<HuyaChatMessage, HuyaDecodeSelfMeta>
  signals: HuyaViewerSignal[]
  unknownUris: number
  unknownUriCounts: Record<string, number>
  batch: boolean
  emptyFrame: boolean
  malformed: boolean
  malformedReason: 'invalid-frame' | null
}

export function readHuyaChatColor(value: unknown): number | null {
  return typeof value === 'bigint' && value >= 0n && value <= 0xffffffn ? Number(value) : null
}

export function huyaSenderMetadata(
  nobleLevel: unknown,
  badgeName = '',
  badgeLevel: unknown = null,
): HuyaSenderMetadata {
  return {
    userLevel: null,
    fansBadge: badgeName && typeof badgeLevel === 'bigint' && badgeLevel > 0n && badgeLevel <= 2147483647n
      ? { name: badgeName, level: Number(badgeLevel) }
      : null,
    nobleLevel: typeof nobleLevel === 'bigint' && nobleLevel >= 0n && nobleLevel <= 2147483647n ? Number(nobleLevel) : null,
    guardLevel: null,
    superFan: null,
    roomAdmin: null,
  }
}

// ---------------------------------------------------------------------------
// 1. Danmaku Room Page Identity
// ---------------------------------------------------------------------------

function identifier(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value)) return null
  const result = BigInt(value)
  return result <= 0x7fff_ffff_ffff_ffffn ? result : null
}

export function parseHuyaDanmakuPage(raw: string, input: string): HuyaDanmakuRoomIdentity {
  if (typeof raw !== 'string' || raw.length > MAX_PAGE || !parseHuyaRoom(input)) throw invalidRoom()
  if (/找不到这个主播|正在整改中|房间已被封禁|主播已被封禁/.test(raw)) throw invalidRoom()
  const room = asRecord(parseHuyaJson(raw, /\bTT_ROOM_DATA\s*=\s*/, 65_536))
  const profile = asRecord(parseHuyaJson(raw, /\bTT_PROFILE_INFO\s*=\s*/, 65_536))
  const stream = asRecord(parseHuyaJson(raw, /\bstream\s*:\s*/, 1_048_576))
  const data = Array.isArray(stream.data) && stream.data.length <= 100 ? asRecord(stream.data[0]) : {}
  const live = asRecord(data.gameLiveInfo)
  const lines = Array.isArray(data.gameStreamInfoList) && data.gameStreamInfoList.length <= 100
    ? data.gameStreamInfoList.map(asRecord)
    : []
  const canonical = identifier(room.profileRoom)
  if (canonical === null || canonical <= 0n || canonical > 9_999_999_999_999_999n) throw invalidRoom()
  const presenter = identifier(profile.uid ?? room.uid ?? live.uid ?? live.lUid ?? lines[0]?.lPresenterUid)
  const topSid = identifier(room.topSid ?? room.lChannelId ?? live.lChannelId ?? live.topSid ?? 0)
  const subSid = identifier(room.subSid ?? room.lSubChannelId ?? live.lSubChannelId ?? live.subSid ?? 0)
  if (presenter === null || presenter <= 0n || topSid === null || subSid === null) throw invalidRoom()
  return { room: String(canonical), presenterUid: presenter, topSid, subSid }
}

export async function resolveHuyaDanmakuRoom(
  input: string,
  net: { request(req: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse> },
  signal?: AbortSignal,
): Promise<HuyaDanmakuRoomIdentity> {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input)) throw invalidRoom()
  const load = async (room: string): Promise<HuyaDanmakuRoomIdentity> => {
    const res = await net.request({
      url: `${HUYA_REFERER}${room}`,
      method: 'GET',
      platform: HUYA_PLATFORM_ID,
      networkPurpose: 'api',
      timeoutMs: CONNECT_TIMEOUT_MS,
      maxBytes: MAX_PAGE,
      redirect: 'manual',
      headers: { Referer: HUYA_REFERER, 'User-Agent': HUYA_USER_AGENT },
    }, signal)
    if (!res.ok) throw invalidRoom()
    return parseHuyaDanmakuPage(res.bodyText, room)
  }
  try {
    const first = await load(input)
    const resolved = /^\d+$/.test(input) ? first : await load(first.room)
    if (
      (!/^\d+$/.test(input) && resolved.room !== first.room)
      || (/^\d+$/.test(input) && resolved.room !== BigInt(input).toString())
    ) {
      throw invalidRoom()
    }
    return resolved
  } catch {
    throw invalidRoom()
  }
}

// ---------------------------------------------------------------------------
// 2. WebSocket TARS Danmaku Codec
// ---------------------------------------------------------------------------

type FieldValue = bigint | string | Uint8Array | Map<number, FieldValue> | FieldValue[] | null
type Fields = Map<number, FieldValue>

class FieldsReader extends HuyaTarsReader {
  private remaining = MAX_FIELDS

  constructor(data: Uint8Array) {
    super(data, MAX_HUYA_FRAME)
  }

  fields(nested = false, depth = 0): Fields {
    if (depth > 32) throw invalidFrame()
    const fields: Fields = new Map()
    while (!this.done) {
      const [tag, type] = this.head()
      if (type === 11) { if (nested) return fields; throw invalidFrame() }
      if (fields.has(tag)) throw invalidFrame()
      fields.set(
        tag,
        depth === 0 && tag === 20 && (type === 6 || type === 7)
          ? this.stringExact(type)
          : this.value(type, depth),
      )
    }
    if (nested) throw invalidFrame()
    return fields
  }

  private value(type: number, depth: number): FieldValue {
    if (depth > 32 || --this.remaining < 0) throw invalidFrame()
    if (type <= 3 || type === 12) return this.int(type)
    if (type === 6 || type === 7) return this.string(type)
    if (type === 13) return this.bytes(type)
    if (type === 10) return this.fields(true, depth + 1)
    if (type === 4 || type === 5) { this.take(type === 4 ? 4 : 8); return null }
    if (type === 8 || type === 9) {
      const count = this.size(MAX_COLLECTION) * (type === 8 ? 2 : 1)
      const items: FieldValue[] = []
      for (let index = 0; index < count; index++) items.push(this.value(this.head()[1], depth + 1))
      return items
    }
    throw invalidFrame()
  }
}

function fieldInt(fields: Fields, tag: number, fallback?: bigint): bigint {
  const value = fields.get(tag)
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'bigint') throw invalidFrame()
  return value
}

function fieldBytes(fields: Fields, tag: number): Uint8Array {
  const value = fields.get(tag)
  if (!(value instanceof Uint8Array)) throw invalidFrame()
  return value
}

function fieldText(fields: Fields, tag: number, max: number, fallback = ''): string {
  const value = fields.get(tag)
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw invalidFrame()
  }
  return value.trim()
}

function wrapCommand(type: number, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const writer = new HuyaTarsWriter()
  writer.int(0, type)
  writer.bytes(1, data)
  return new Uint8Array(writer.finish())
}

export function encodeHuyaRegistration(room: HuyaDanmakuRoomIdentity): Uint8Array<ArrayBuffer> {
  if (
    !/^[1-9]\d{0,15}$/.test(room.room)
    || room.presenterUid <= 0n
    || room.presenterUid > 0x7fff_ffff_ffff_ffffn
    || room.topSid < 0n
    || room.subSid < 0n
  ) {
    throw invalidFrame()
  }
  const request = new HuyaTarsWriter()
  request.head(0, 9)
  request.int(0, 2)
  for (const group of ['live', 'chat']) request.string(0, `${group}:${room.presenterUid}`)
  request.string(1, '')
  return wrapCommand(16, request.finish())
}

/** Pre-encoded anonymous onlineui.OnUserHeartBeat, without credentials. */
export function encodeHuyaHeartbeat(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(
    '00031d0000690000006910032c3c4c56086f6e6c696e657569660f4f6e557365724865617274426561747d00003c0800010604745265711d00002f0a0a0c1600260036076164725f77617046000b1203aef00f2203aef00f3c426d5202605c60017c82000bb01f9cac0b8c980ca80c20',
    'hex',
  ))
}

function emptyDecodeResult(): HuyaDecodeResult {
  return {
    command: null,
    registered: false,
    registrationFailed: false,
    heartbeat: false,
    messages: [],
    selfMeta: new WeakMap(),
    signals: [],
    unknownUris: 0,
    unknownUriCounts: {},
    batch: false,
    emptyFrame: false,
    malformed: false,
    malformedReason: null,
  }
}

function decodePushItem(
  uri: bigint,
  body: Uint8Array,
  pushId: bigint,
  room: string,
  now: number,
  result: HuyaDecodeResult,
  presenterUid?: bigint,
  selfIdentity?: () => HuyaVerifiedIdentity | null,
): void {
  if (![1400n, 6298n, 6501n, 6502n, 6507n, 8006n].includes(uri)) {
    result.unknownUris++
    const key = String(uri)
    result.unknownUriCounts[key] = (result.unknownUriCounts[key] ?? 0) + 1
    return
  }
  const fields = new FieldsReader(body).fields()
  if (uri === 8006n) {
    const count = fieldInt(fields, 0)
    if (count < 0n || count > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidFrame()
    result.signals.push({
      platform: 'huya',
      kind: 'viewers',
      room,
      receivedAt: now,
      count: Number(count),
      ...(pushId > 0n ? { messageId: String(pushId) } : {}),
    })
    return
  }
  const base = { platform: 'huya' as const, room, receivedAt: now, color: 0, level: 0 }
  const id = `huya:${room}:${uri}:${pushId > 0n ? pushId : createHash('sha256').update(body).digest('hex').slice(0, 24)}`
  if (uri === 1400n) {
    const user = fields.get(0)
    if (!(user instanceof Map)) throw invalidFrame()
    const content = fieldText(fields, 3, 4096)
    const username = fieldText(user, 2, 256, '匿名') || '匿名'
    const format = fields.get(5)
    const bullet = fields.get(6)
    if (content) {
      const chatMessage: HuyaChatMessage = {
        ...base,
        id,
        text: content,
        username,
        system: false,
        huyaChat: {
          kind: 'text',
          textColor: readHuyaChatColor(format instanceof Map ? format.get(0) : undefined),
          bulletColor: readHuyaChatColor(bullet instanceof Map ? bullet.get(0) : undefined),
          sender: huyaSenderMetadata(user.get(5)),
        },
      }
      result.messages.push(chatMessage)
      if (selfIdentity) {
        const senderUid = user.get(0)
        const verified = selfIdentity()
        if (verified && typeof senderUid === 'bigint' && senderUid > 0n && String(senderUid) === verified.uid) {
          const rawMessageId = fields.get(20)
          const echoKey = typeof rawMessageId === 'string' ? verified.deriveEchoKey(room, rawMessageId) : undefined
          if (echoKey) {
            result.selfMeta.set(chatMessage, { accountEpoch: verified.accountEpoch, echoKey })
          }
        }
      }
    }
    return
  }
  if (uri === 6298n) {
    const barrage = fields.get(1)
    if (
      !(barrage instanceof Map)
      || presenterUid === undefined
      || presenterUid <= 0n
      || fields.get(9) !== presenterUid
      || barrage.get(5) !== presenterUid
    ) {
      return
    }
    const content = fieldText(barrage, 1, 4096)
    const username = fieldText(fields, 2, 256, '匿名') || '匿名'
    if (content) {
      result.messages.push({
        ...base,
        id,
        text: content,
        username,
        system: false,
        huyaChat: {
          kind: 'on-tv-barrage',
          textColor: null,
          bulletColor: null,
          sender: huyaSenderMetadata(fields.get(3), fieldText(fields, 5, 128), fields.get(6)),
        },
      })
    }
    return
  }
  const giftId = fieldInt(fields, 0)
  const count = fieldInt(fields, 2)
  if (giftId < 0n || giftId > 2147483647n || count <= 0n || count > 1_000_000n) throw invalidFrame()
  const username = uri === 6501n ? fieldText(fields, 6, 256, '匿名') || '匿名' : '匿名'
  const name = fieldText(fields, 20, 256)
  result.messages.push({
    ...base,
    id,
    username,
    text: `${name ? `赠送${name}` : `赠送礼物 ${giftId}`} x${count}`,
    system: true,
    huyaGift: { id: String(giftId), count: Number(count), ...(name ? { name } : {}) },
  })
}

export function decodeHuyaFrame(
  data: Uint8Array,
  room: string,
  now: number,
  options: { presenterUid?: bigint; selfIdentity?: () => HuyaVerifiedIdentity | null } = {},
): HuyaDecodeResult {
  const result = emptyDecodeResult()
  try {
    if (data.length === 0) return { ...result, emptyFrame: true }
    if (data.length > MAX_HUYA_FRAME || !/^[1-9]\d{0,15}$/.test(room) || !Number.isFinite(now)) throw invalidFrame()
    const outer = new FieldsReader(data).fields()
    const cmd = fieldInt(outer, 0)
    if (cmd < 0n || cmd > 2147483647n) throw invalidFrame()
    result.command = Number(cmd)
    if (cmd === 2n) {
      const rsp = new FieldsReader(fieldBytes(outer, 1)).fields()
      const code = fieldInt(rsp, 0)
      result.registered = code === 0n
      result.registrationFailed = !result.registered
    } else if (cmd === 17n) {
      const rsp = new FieldsReader(fieldBytes(outer, 1)).fields()
      const code = fieldInt(rsp, 0)
      const groups = rsp.get(1)
      if (
        groups !== undefined
        && (!Array.isArray(groups) || groups.length > 2
          || groups.some(group => typeof group !== 'string' || !/^(live|chat):[1-9]\d{0,18}$/.test(group)))
      ) {
        throw invalidFrame()
      }
      result.registrationFailed = code !== 0n
      result.registered = code === 0n && Array.isArray(groups) && groups.length > 0
        && (options.presenterUid === undefined || groups.some(group => group === `chat:${options.presenterUid}` || group === `live:${options.presenterUid}`))
    } else if (cmd === 6n) {
      result.heartbeat = true
    } else if (cmd === 4n) {
      const body = fieldBytes(outer, 1)
      if (body.length < 4 || Buffer.from(body.subarray(0, 4)).readUInt32BE() !== body.length) throw invalidFrame()
      const rsp = new FieldsReader(body.subarray(4)).fields()
      result.heartbeat = fieldInt(rsp, 1) === 3n && fieldText(rsp, 6, 128) === 'OnUserHeartBeat'
    } else if (cmd === 7n) {
      const message = new FieldsReader(fieldBytes(outer, 1)).fields()
      decodePushItem(fieldInt(message, 1), fieldBytes(message, 2), fieldInt(message, 5, 0n), room, now, result, options.presenterUid, options.selfIdentity)
    } else if (cmd === 22n) {
      result.batch = true
      const batch = new FieldsReader(fieldBytes(outer, 1)).fields()
      const list = batch.get(1)
      if (!Array.isArray(list) || list.length > MAX_COLLECTION) throw invalidFrame()
      for (const item of list) {
        try {
          if (!(item instanceof Map)) continue
          decodePushItem(fieldInt(item, 0), fieldBytes(item, 1), fieldInt(item, 2, 0n), room, now, result, options.presenterUid, options.selfIdentity)
        } catch {
          // Isolate a single malformed batch entry so valid sibling messages/signals survive.
        }
      }
    }
    return result
  } catch {
    return { ...emptyDecodeResult(), malformed: true, malformedReason: 'invalid-frame' }
  }
}

export function decodeHuyaPush(
  data: Uint8Array,
  room: string,
  now: number,
  options: { presenterUid?: bigint; selfIdentity?: () => HuyaVerifiedIdentity | null } = {},
): HuyaDecodeResult {
  const result = emptyDecodeResult()
  try {
    if (data.length === 0 || data.length > MAX_HUYA_FRAME || !/^[1-9]\d{0,15}$/.test(room) || !Number.isFinite(now)) throw invalidFrame()
    const message = new FieldsReader(data).fields()
    decodePushItem(fieldInt(message, 1), fieldBytes(message, 2), fieldInt(message, 5, 0n), room, now, result, options.presenterUid, options.selfIdentity)
    return result
  } catch {
    return { ...emptyDecodeResult(), malformed: true, malformedReason: 'invalid-frame' }
  }
}

// ---------------------------------------------------------------------------
// 3. Bounded Incremental HTTP Slice Framing Parser (node:zlib inflateSync)
// ---------------------------------------------------------------------------

export const HUYA_SLICE_LIMITS = {
  packetBytes: 65_535,
  compressedBytes: 524_288,
  inflatedBytes: 1_048_576,
  fragments: 64,
  pendingMessages: 16,
  configEntries: 32,
  records: 512,
  fragmentLifetimeMs: 5_000,
} as const

export interface HuyaSliceDiagnostics {
  packets: number
  blocks: number
  messages: number
  paddingPackets: number
  malformedPackets: number
  malformedBlocks: number
  inflateFailures: number
  fragmentFailures: number
  fragmentMessages: number
  sequenceGaps: number
  sequenceDuplicates: number
  unhandledPackets: number
  unhandledBlocks: number
  bufferedBytes: number
  pendingFragments: number
}

interface SliceFragment {
  count: number
  codec: number
  firstSeen: number
  bytes: number
  pieces: Map<number, Buffer>
}

const SLICE_PACKET_HEAD = 18
const SLICE_BLOCK_HEAD = 15
const SLICE_DATA_URI = 514_595
const SLICE_PADDING_URI = 1_024_547
const MAX_SLICE_BLOCK_BYTES = SLICE_BLOCK_HEAD + 65_535 + 4 + HUYA_SLICE_LIMITS.configEntries * 5

const initialSliceDiagnostics = (): HuyaSliceDiagnostics => ({
  packets: 0,
  blocks: 0,
  messages: 0,
  paddingPackets: 0,
  malformedPackets: 0,
  malformedBlocks: 0,
  inflateFailures: 0,
  fragmentFailures: 0,
  fragmentMessages: 0,
  sequenceGaps: 0,
  sequenceDuplicates: 0,
  unhandledPackets: 0,
  unhandledBlocks: 0,
  bufferedBytes: 0,
  pendingFragments: 0,
})

export class HuyaSliceParser {
  private readonly counts = initialSliceDiagnostics()
  private readonly packet = Buffer.alloc(HUYA_SLICE_LIMITS.packetBytes)
  private packetLength = 0
  private expectedPacketLength = 0
  private blocks = Buffer.alloc(0)
  private readonly fragments = new Map<number, SliceFragment>()
  private fragmentBytes = 0
  private lastSequence: number | null = null

  constructor(
    private readonly onPush: (data: Uint8Array, sequence: number) => void,
    private readonly now: () => number = Date.now,
  ) {}

  get diagnostics(): Readonly<HuyaSliceDiagnostics> {
    return {
      ...this.counts,
      bufferedBytes: this.packetLength + this.blocks.length + this.fragmentBytes,
      pendingFragments: this.fragments.size,
    }
  }

  reset(): void {
    this.add('fragmentFailures', this.fragments.size)
    this.packetLength = 0
    this.expectedPacketLength = 0
    this.blocks = Buffer.alloc(0)
    this.fragments.clear()
    this.fragmentBytes = 0
    this.lastSequence = null
  }

  feed(chunk: Uint8Array): void {
    this.expireFragments()
    let offset = 0
    while (offset < chunk.length) {
      const target = this.expectedPacketLength || SLICE_PACKET_HEAD
      const take = Math.min(target - this.packetLength, chunk.length - offset)
      this.packet.set(chunk.subarray(offset, offset + take), this.packetLength)
      this.packetLength += take
      offset += take
      if (this.packetLength < target) continue
      if (!this.expectedPacketLength) {
        const size = this.packet.readUInt16LE(8)
        if (size < SLICE_PACKET_HEAD || this.packet.readUInt32LE(10) !== size - 10) {
          this.add('malformedPackets')
          this.packet.copyWithin(0, 1, SLICE_PACKET_HEAD)
          this.packetLength = SLICE_PACKET_HEAD - 1
          continue
        }
        this.expectedPacketLength = size
        if (size > this.packetLength) continue
      }
      this.add('packets')
      const uri = this.packet.readUInt32LE(14)
      if (uri === SLICE_PADDING_URI) this.add('paddingPackets')
      else if (uri === SLICE_DATA_URI) this.readBlocks(this.packet.subarray(SLICE_PACKET_HEAD, this.packetLength))
      else this.add('unhandledPackets')
      this.packetLength = 0
      this.expectedPacketLength = 0
    }
  }

  private add(key: keyof HuyaSliceDiagnostics, value = 1): void {
    this.counts[key] = Math.min(Number.MAX_SAFE_INTEGER, this.counts[key] + value)
  }

  private readBlocks(data: Uint8Array): void {
    if (this.blocks.length + data.length > MAX_SLICE_BLOCK_BYTES + HUYA_SLICE_LIMITS.packetBytes) {
      this.add('malformedBlocks')
      this.blocks = Buffer.alloc(0)
      return
    }
    const input = Buffer.concat([this.blocks, data])
    let offset = 0
    while (input.length - offset >= SLICE_BLOCK_HEAD) {
      if (input[offset] !== 0xc8 || input[offset + 1] !== 0 || input[offset + 2] !== 3) {
        this.add('malformedBlocks')
        offset++
        continue
      }
      const payloadSize = input.readUInt16LE(offset + 13)
      const configOffset = offset + SLICE_BLOCK_HEAD + payloadSize
      if (configOffset + 4 > input.length) break
      const configSize = input.readUInt32LE(configOffset)
      if (configSize > HUYA_SLICE_LIMITS.configEntries) {
        this.add('malformedBlocks')
        offset++
        continue
      }
      const end = configOffset + 4 + configSize * 5
      if (end > input.length) break
      this.add('blocks')
      const count = input.readUInt16LE(offset + 5)
      const sequence = input.readUInt32LE(offset + 7)
      const ordinal = input.readUInt16LE(offset + 3)
      const codec = input.readUInt16LE(offset + 11)
      const payload = input.subarray(offset + SLICE_BLOCK_HEAD, configOffset)
      if (codec !== 48) this.add('unhandledBlocks')
      else if (count <= 1) this.decode(payload, sequence, count === 0)
      else this.appendFragment(sequence, ordinal, count, codec, payload)
      offset = end
    }
    this.blocks = Buffer.from(input.subarray(offset))
  }

  private appendFragment(sequence: number, ordinal: number, count: number, codec: number, payload: Buffer): void {
    if (count > HUYA_SLICE_LIMITS.fragments || payload.length === 0) {
      this.add('fragmentFailures')
      return
    }
    let frame = this.fragments.get(sequence)
    if (!frame) {
      if (this.fragments.size >= HUYA_SLICE_LIMITS.pendingMessages) {
        this.dropFragment(this.fragments.keys().next().value!)
      }
      frame = { count, codec, firstSeen: this.now(), bytes: 0, pieces: new Map() }
      this.fragments.set(sequence, frame)
    }
    if (frame.count !== count || frame.codec !== codec) {
      this.dropFragment(sequence)
      return
    }
    const previous = frame.pieces.get(ordinal)
    if (previous) {
      if (!previous.equals(payload)) this.dropFragment(sequence)
      return
    }
    if (
      frame.bytes + payload.length > HUYA_SLICE_LIMITS.compressedBytes
      || this.fragmentBytes + payload.length > HUYA_SLICE_LIMITS.compressedBytes
    ) {
      this.dropFragment(sequence)
      return
    }
    frame.pieces.set(ordinal, Buffer.from(payload))
    frame.bytes += payload.length
    this.fragmentBytes += payload.length
    if (frame.pieces.size !== count) return
    this.fragments.delete(sequence)
    this.fragmentBytes -= frame.bytes
    const joined = Buffer.concat([...frame.pieces].sort(([a], [b]) => a - b).map(([, value]) => value), frame.bytes)
    if (this.decode(joined, sequence, false)) this.add('fragmentMessages')
    else this.add('fragmentFailures')
  }

  private decode(payload: Uint8Array, sequence: number, merged: boolean): boolean {
    let decoded: Buffer
    try {
      if (!payload.length || payload.length > HUYA_SLICE_LIMITS.compressedBytes) throw new Error()
      decoded = inflateSync(payload, { maxOutputLength: HUYA_SLICE_LIMITS.inflatedBytes })
    } catch {
      this.add('inflateFailures')
      return false
    }
    if (!merged) {
      if (!decoded.length) { this.add('malformedBlocks'); return false }
      this.deliver(decoded, sequence)
      return true
    }
    const records: Array<{ begin: number; end: number; sequence: number }> = []
    let offset = 0
    while (offset < decoded.length) {
      if (offset + 8 > decoded.length || records.length >= HUYA_SLICE_LIMITS.records) {
        this.add('malformedBlocks')
        return false
      }
      const length = decoded.readUInt32LE(offset)
      if (length <= 8 || length > decoded.length - offset) {
        this.add('malformedBlocks')
        return false
      }
      records.push({ begin: offset + 8, end: offset + length, sequence: decoded.readUInt32LE(offset + 4) })
      offset += length
    }
    if (!records.length) { this.add('malformedBlocks'); return false }
    for (const record of records) this.deliver(decoded.subarray(record.begin, record.end), record.sequence)
    return true
  }

  private deliver(data: Uint8Array, rawSequence: number): void {
    const sequence = rawSequence & 0xffff
    if (this.lastSequence !== null) {
      const distance = (sequence - this.lastSequence + 65_536) & 0xffff
      if (distance === 0) this.add('sequenceDuplicates')
      else if (distance < 32_768) {
        this.add('sequenceGaps', distance - 1)
        this.lastSequence = sequence
      }
    } else {
      this.lastSequence = sequence
    }
    this.add('messages')
    try {
      this.onPush(data, sequence)
    } catch {
      // Consumer failures do not escape the network parser.
    }
  }

  private dropFragment(sequence: number): void {
    const frame = this.fragments.get(sequence)
    if (!frame) return
    this.fragmentBytes -= frame.bytes
    this.fragments.delete(sequence)
    this.add('fragmentFailures')
  }

  private expireFragments(): void {
    const now = this.now()
    for (const [sequence, frame] of this.fragments) {
      if (now - frame.firstSeen >= HUYA_SLICE_LIMITS.fragmentLifetimeMs) this.dropFragment(sequence)
    }
  }
}
