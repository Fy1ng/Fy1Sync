/**
 * Self-contained Huya TarsV3 / WUP binary codec & binary HTTP POST transport.
 * Covers:
 * - `liveui.getCdnTokenInfoEx` (anonymous stream antiCode token)
 * - `mediaui.getP2PStreamInfo` (anonymous HTTP slice chat signal)
 * - `revenueui.getOnTVPanel` (anonymous OnTV activity snapshot)
 * - `huyauserui.getUserSubscribeToInfoList` (authenticated following list)
 */

import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { HUYA_PLATFORM_ID, HUYA_REFERER, toUint8Array } from './constants'

const MAX_PACKET = 65_536
const MAX_STRING = 16_384
const MAX_UID = 0x7fff_ffff_ffff_ffffn
const MAX_ONTV_ITEMS = 128
const MAX_SUBSCRIBE_ITEMS = 500
const MAX_FIELDS = 4096
const CHAT_SIGNAL_SDK = 'hysdk-webh5&2610221812'
const UTF8_EXACT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const HUYA_WUP_ENDPOINT = 'https://wup.huya.com'
export const HUYA_WUP_HTTP_URL = 'https://cdnws.api.huya.com/'
export const HUYA_WUP_SUBSCRIBE_SERVANT = 'huyauserui'
export const HUYA_WUP_SUBSCRIBE_FUNC = 'getUserSubscribeToInfoList'
export const HUYA_WUP_SUBSCRIBE_UA = 'webh5&1.0.0&huya'
export const MAX_HUYA_SUBSCRIBE_PACKET = 512 * 1024

const invalidWup = () => new Error('Invalid Huya WUP packet')
const invalidOnTv = () => new Error('虎牙上电视数据暂不可用')
const invalidChatSignal = () => new Error('无法连接虎牙弹幕')
const invalidSubscribe = () => new Error('Invalid Huya subscribe WUP packet')

export interface HuyaDanmakuRoomIdentity {
  readonly room: string
  readonly presenterUid: bigint
  readonly topSid: bigint
  readonly subSid: bigint
}

export interface HuyaChatSignal {
  readonly url: string
  readonly host: string
  readonly ttlSeconds: number
  readonly issuedAt: number
  readonly expiresAt: number
  readonly wsTime: string
}

export interface HuyaOnTvActivity {
  readonly id: string
  readonly title: string
  readonly prize: string
  readonly mode: number
  readonly conditions: string[]
  readonly cost: string
  readonly qualification: 'unknown'
  readonly endsAt: number
  readonly serverNow: number
}

export interface HuyaOnTvSnapshot {
  readonly room: string
  readonly status: 'loading' | 'none' | 'active' | 'ended' | 'unavailable'
  readonly activity: HuyaOnTvActivity | null
  readonly observedAt: number
}

export interface HuyaSubscribeListRequestInput {
  readonly uid: bigint
  readonly cookie: string
  readonly guid?: string
  readonly pageIndex: number
  readonly requestId: number
  readonly ua?: string
}

export interface HuyaSubscribeItem {
  readonly uid: string
  readonly yyid: string
  readonly nick: string
  readonly privateHost: string
  readonly avatar: string
  readonly roomId: number
  readonly isLive: number
  readonly gameName: string
  readonly liveDesc: string
  readonly attendeeCount: number
  readonly startTime: number
}

export interface HuyaSubscribeListResponse {
  readonly requestId: number
  readonly returnCode: number
  readonly message: string
  readonly total: number
  readonly pageSize: number
  readonly pageIndex: number
  readonly items: HuyaSubscribeItem[]
}

export interface PluginNetBytesClient {
  request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
}

export class HuyaTarsWriter {
  private parts: Buffer[] = []

  head(tag: number, type: number): void {
    this.parts.push(Buffer.from(tag < 15 ? [(tag << 4) | type] : [0xf0 | type, tag]))
  }

  int(tag: number, value: number): void {
    if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw invalidWup()
    if (value === 0) { this.head(tag, 12); return }
    const size = value >= -128 && value <= 127 ? 1 : value >= -32768 && value <= 32767 ? 2 : 4
    this.head(tag, size === 1 ? 0 : size === 2 ? 1 : 2)
    const bytes = Buffer.alloc(size)
    bytes.writeIntBE(value, 0, size)
    this.parts.push(bytes)
  }

  int64(tag: number, value: bigint): void {
    if (value < -0x8000_0000_0000_0000n || value > 0x7fff_ffff_ffff_ffffn) throw invalidWup()
    if (value >= -2147483648n && value <= 2147483647n) { this.int(tag, Number(value)); return }
    this.head(tag, 3)
    const bytes = Buffer.alloc(8)
    bytes.writeBigInt64BE(value)
    this.parts.push(bytes)
  }

  string(tag: number, value: string): void {
    const bytes = Buffer.from(value)
    if (bytes.length > MAX_STRING) throw invalidWup()
    this.head(tag, bytes.length <= 255 ? 6 : 7)
    const size = Buffer.alloc(bytes.length <= 255 ? 1 : 4)
    size.writeUIntBE(bytes.length, 0, size.length)
    this.parts.push(size, bytes)
  }

  bytes(tag: number, bytes: Uint8Array): void {
    if (bytes.length > 1_048_576) throw invalidWup()
    this.head(tag, 13)
    this.head(0, 0)
    this.int(0, bytes.length)
    this.parts.push(Buffer.from(bytes))
  }

  finish(): Buffer {
    return Buffer.concat(this.parts)
  }
}

/** Every read/skip is bounded, including unknown fields in a future upstream packet. */
export class HuyaTarsReader {
  private pos = 0

  constructor(private readonly data: Uint8Array, private readonly maxPacket = MAX_PACKET) {
    if (data.length > maxPacket || maxPacket > 1_048_576) throw invalidWup()
  }

  get done(): boolean {
    return this.pos === this.data.length
  }

  take(size: number): Uint8Array {
    if (!Number.isInteger(size) || size < 0 || this.pos + size > this.data.length) throw invalidWup()
    const bytes = this.data.subarray(this.pos, this.pos + size)
    this.pos += size
    return bytes
  }

  head(): [number, number] {
    const byte = this.take(1)[0]!
    return [byte >> 4 === 15 ? this.take(1)[0]! : byte >> 4, byte & 15]
  }

  int(type: number): bigint {
    if (type === 12) return 0n
    if (type < 0 || type > 3) throw invalidWup()
    const bytes = Buffer.from(this.take(2 ** type))
    return type === 3 ? bytes.readBigInt64BE() : BigInt(bytes.readIntBE(0, bytes.length))
  }

  size(max = this.maxPacket): number {
    const [tag, type] = this.head()
    const value = this.int(type)
    if (tag !== 0 || value < 0n || value > BigInt(max)) throw invalidWup()
    return Number(value)
  }

  string(type: number): string {
    const size = type === 6 ? this.take(1)[0]! : type === 7 ? Buffer.from(this.take(4)).readUInt32BE() : -1
    if (size < 0 || size > MAX_STRING) throw invalidWup()
    return new TextDecoder('utf-8', { fatal: true }).decode(this.take(size))
  }

  /** Decode UTF-8 preserving any leading BOM so protocol identifiers cannot collide before validation. */
  stringExact(type: number): string {
    const size = type === 6 ? this.take(1)[0]! : type === 7 ? Buffer.from(this.take(4)).readUInt32BE() : -1
    if (size < 0 || size > MAX_STRING) throw invalidWup()
    return UTF8_EXACT.decode(this.take(size))
  }

  bytes(type: number): Uint8Array {
    if (type !== 13) throw invalidWup()
    const [tag, element] = this.head()
    if (tag !== 0 || element !== 0) throw invalidWup()
    return this.take(this.size())
  }

  skip(type: number, depth = 0): void {
    if (depth > 32) throw invalidWup()
    if (type <= 3 || type === 12) { this.int(type); return }
    if (type === 4 || type === 5) { this.take(type === 4 ? 4 : 8); return }
    if (type === 6 || type === 7) { this.string(type); return }
    if (type === 13) { this.bytes(type); return }
    if (type === 8 || type === 9) {
      const count = this.size() * (type === 8 ? 2 : 1)
      for (let i = 0; i < count; i++) this.skip(this.head()[1], depth + 1)
      return
    }
    if (type === 10) {
      while (!this.done) {
        const [, child] = this.head()
        if (child === 11) return
        this.skip(child, depth + 1)
      }
    }
    throw invalidWup()
  }
}

/** Shared binary POST helper over `ctx.net.request` (`body: Uint8Array`, `responseType: 'bytes'`). */
export async function postHuyaWupBytes(
  net: PluginNetBytesClient,
  url: string,
  body: Uint8Array,
  options: {
    readonly networkPurpose: 'api' | 'media'
    readonly headers?: Readonly<Record<string, string>>
    readonly timeoutMs?: number
    readonly maxBytes?: number
  },
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly ok: boolean; readonly url: string; readonly bytes: Uint8Array }> {
  const response = await net.request({
    url,
    method: 'POST',
    platform: HUYA_PLATFORM_ID,
    networkPurpose: options.networkPurpose,
    redirect: 'manual',
    responseType: 'bytes',
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    headers: {
      'Content-Type': 'application/octet-stream',
      ...(options.headers ?? {}),
    },
    body,
  }, signal)
  const rawBytes = toUint8Array(response.bodyBytes) ?? new Uint8Array(0)
  return {
    status: response.status,
    ok: response.ok,
    url: response.url,
    bytes: rawBytes,
  }
}

// ---------------------------------------------------------------------------
// 1. Stream CDN token (`liveui.getCdnTokenInfoEx`)
// ---------------------------------------------------------------------------

/** Anonymous HUYA.UserId only; no login token, cookie or device identity is sent. */
export function encodeHuyaTokenRequest(streamName: string, huyaUA = 'pc_exe&7000000&official'): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(streamName) || !/^[A-Za-z0-9&._-]{1,128}$/.test(huyaUA)) throw invalidWup()
  const req = new HuyaTarsWriter()
  req.head(0, 10)
  req.string(0, '')
  req.string(1, streamName)
  req.int(2, 0)
  req.head(3, 10)
  req.int(0, 0)
  req.string(1, '')
  req.string(2, '')
  req.string(3, huyaUA)
  req.string(4, '')
  req.int(5, 0)
  req.string(6, '')
  req.string(7, '')
  req.head(0, 11)
  req.int(4, 66)
  req.head(0, 11)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tReq')
  payload.bytes(1, req.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 1)
  packet.string(5, 'liveui')
  packet.string(6, 'getCdnTokenInfoEx')
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([length, body]))
}

/** Returns only sFlvToken; packet contents and errors never reach logs or the UI. */
export function decodeHuyaTokenResponse(bytes: Uint8Array): string | null {
  try {
    if (bytes.length < 4 || bytes.length > MAX_PACKET || Buffer.from(bytes.subarray(0, 4)).readUInt32BE() !== bytes.length) return null
    const packet = new HuyaTarsReader(bytes.subarray(4))
    let payload: Uint8Array | undefined
    let version = 0n
    while (!packet.done) {
      const [tag, type] = packet.head()
      if (tag === 1) version = packet.int(type)
      else if (tag === 7) { if (payload) return null; payload = packet.bytes(type) }
      else packet.skip(type)
    }
    if (version !== 3n || !payload) return null
    const map = new HuyaTarsReader(payload)
    const [tag, type] = map.head()
    if (tag !== 0 || type !== 8) return null
    const count = map.size()
    let token: string | null = null
    for (let i = 0; i < count; i++) {
      const [keyTag, keyType] = map.head()
      if (keyTag !== 0) return null
      const key = map.string(keyType)
      const [valueTag, valueType] = map.head()
      if (valueTag !== 1) return null
      const value = map.bytes(valueType)
      if (key !== 'tRsp') continue
      if (token !== null) return null
      const rsp = new HuyaTarsReader(value)
      const [structTag, structType] = rsp.head()
      if (structTag !== 0 || structType !== 10) return null
      let ended = false
      while (!rsp.done) {
        const [field, fieldType] = rsp.head()
        if (fieldType === 11) { ended = true; break }
        if (field === 0) { if (token !== null) return null; token = rsp.string(fieldType) }
        else rsp.skip(fieldType)
      }
      if (!ended || !rsp.done) return null
    }
    return map.done && token && !/[\r\n\x00-\x1f\x7f]/.test(token) ? token : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 2. Anonymous HTTP slice chat signal (`mediaui.getP2PStreamInfo`)
// ---------------------------------------------------------------------------

function validPositiveUid(uid: bigint): boolean {
  return typeof uid === 'bigint' && uid > 0n && uid <= MAX_UID
}

export function encodeHuyaChatSignalRequest(presenterUid: bigint): Uint8Array<ArrayBuffer> {
  if (!validPositiveUid(presenterUid)) throw invalidChatSignal()
  const request = new HuyaTarsWriter()
  request.head(0, 10)
  request.int64(0, presenterUid)
  request.string(1, `chat-${presenterUid}`)
  request.int(2, 2)
  request.string(3, CHAT_SIGNAL_SDK)
  request.head(0, 11)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tReq')
  payload.bytes(1, request.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 1)
  packet.string(5, 'mediaui')
  packet.string(6, 'getP2PStreamInfo')
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([length, body]))
}

function boundedInt(reader: HuyaTarsReader, type: number, min: bigint, max: bigint): bigint {
  const result = reader.int(type)
  if (result < min || result > max) throw invalidChatSignal()
  return result
}

function shortCleanString(reader: HuyaTarsReader, type: number, max: number): string {
  const result = reader.string(type)
  if (result.length > max || /[\x00-\x20\x7f]/.test(result)) throw invalidChatSignal()
  return result
}

function chatSignalResponsePayload(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes.length > MAX_PACKET || Buffer.from(bytes.subarray(0, 4)).readUInt32BE() !== bytes.length) {
    throw invalidChatSignal()
  }
  const packet = new HuyaTarsReader(bytes.subarray(4))
  const seen = new Set<number>()
  let version: bigint | undefined
  let servant: string | undefined
  let method: string | undefined
  let payload: Uint8Array | undefined
  while (!packet.done) {
    const [tag, type] = packet.head()
    if (seen.has(tag)) throw invalidChatSignal()
    seen.add(tag)
    if (tag === 1) version = boundedInt(packet, type, 3n, 3n)
    else if (tag === 2 || tag === 3 || tag === 8) boundedInt(packet, type, 0n, 0n)
    else if (tag === 4) boundedInt(packet, type, 1n, 2147483647n)
    else if (tag === 5) servant = shortCleanString(packet, type, 32)
    else if (tag === 6) method = shortCleanString(packet, type, 64)
    else if (tag === 7) payload = packet.bytes(type)
    else packet.skip(type)
  }
  if (version !== 3n || servant !== 'mediaui' || method !== 'getP2PStreamInfo' || !payload) throw invalidChatSignal()
  const map = new HuyaTarsReader(payload)
  const [tag, type] = map.head()
  if (tag !== 0 || type !== 8) throw invalidChatSignal()
  const count = map.size(16)
  let result: Uint8Array | undefined
  const keys = new Set<string>()
  for (let i = 0; i < count; i++) {
    const [keyTag, keyType] = map.head()
    if (keyTag !== 0) throw invalidChatSignal()
    const key = shortCleanString(map, keyType, 64)
    if (keys.has(key)) throw invalidChatSignal()
    keys.add(key)
    const [valueTag, valueType] = map.head()
    if (valueTag !== 1) throw invalidChatSignal()
    const value = map.bytes(valueType)
    if (key === 'tRsp') result = value
    else if (key === '') {
      const status = new HuyaTarsReader(value)
      const [statusTag, statusType] = status.head()
      if (statusTag !== 0 || boundedInt(status, statusType, 0n, 0n) !== 0n || !status.done) throw invalidChatSignal()
    }
  }
  if (!map.done || !result) throw invalidChatSignal()
  return result
}

export function decodeHuyaChatSignalResponse(bytes: Uint8Array, presenterUid: bigint, now = Date.now()): HuyaChatSignal | null {
  try {
    if (!validPositiveUid(presenterUid) || !Number.isSafeInteger(now) || now < 0) return null
    const response = new HuyaTarsReader(chatSignalResponsePayload(bytes))
    const [structTag, structType] = response.head()
    if (structTag !== 0 || structType !== 10) return null
    const fields = new Map<number, bigint | string>()
    const seen = new Set<number>()
    let ended = false
    while (!response.done) {
      const [tag, type] = response.head()
      if (type === 11) { if (tag !== 0) return null; ended = true; break }
      if (seen.has(tag)) return null
      seen.add(tag)
      if (tag === 0) fields.set(tag, boundedInt(response, type, 1n, MAX_UID))
      else if (tag === 2) fields.set(tag, boundedInt(response, type, 2n, 2n))
      else if (tag === 4) fields.set(tag, boundedInt(response, type, 1n, 3600n))
      else if (tag === 1 || tag === 3 || tag === 5 || tag === 6 || tag === 7) {
        fields.set(tag, shortCleanString(response, type, tag === 5 ? 320 : 128))
      } else if (tag === 8) {
        if (type !== 8) return null
        const count = response.size(16)
        const keys = new Set<bigint>()
        for (let i = 0; i < count; i++) {
          const [keyTag, keyType] = response.head()
          if (keyTag !== 0) return null
          const key = boundedInt(response, keyType, 0n, 65535n)
          if (keys.has(key)) return null
          keys.add(key)
          const [valueTag, valueType] = response.head()
          if (valueTag !== 1) return null
          boundedInt(response, valueType, 0n, 65535n)
        }
      } else if (tag === 9) boundedInt(response, type, 0n, 65535n)
      else response.skip(type)
    }
    if (!ended || !response.done || fields.get(0) !== presenterUid || fields.get(1) !== `chat-${presenterUid}` || fields.get(2) !== 2n) return null
    const auth = fields.get(3)
    const ttl = fields.get(4)
    const hostPath = fields.get(5)
    const channel = fields.get(6)
    const subChannel = fields.get(7)
    if (typeof auth !== 'string' || typeof ttl !== 'bigint' || typeof hostPath !== 'string' || typeof channel !== 'string' || typeof subChannel !== 'string') return null
    const token = /^wsSecret=([a-f0-9]{32})&wsTime=([a-f0-9]{1,12})$/i.exec(auth)
    if (
      !token
      || !/^(0|[1-9]\d{0,9})$/.test(channel)
      || !/^(0|[1-9]\d{0,9})$/.test(subChannel)
      || BigInt(channel) > 2147483647n
      || BigInt(subChannel) > 2147483647n
    ) {
      return null
    }
    const slash = hostPath.indexOf('/')
    const host = hostPath.slice(0, slash)
    if (
      slash < 1
      || hostPath.slice(slash) !== '/huyalive'
      || host.length > 253
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+huya\.com$/i.test(host)
    ) {
      return null
    }
    const wsTime = token[2]!
    const issuedAt = Number.parseInt(wsTime, 16) * 1000
    const ttlSeconds = Number(ttl)
    const expiresAt = issuedAt + ttlSeconds * 1000
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt <= 0 || issuedAt > now + 60_000 || expiresAt <= now) {
      return null
    }
    const url = `https://${hostPath}/chat-${presenterUid}_${channel}_${subChannel}_66.slice?${auth}&baseIndex=0&quickTime=2000`
    return { url, host: host.toLowerCase(), ttlSeconds, issuedAt, expiresAt, wsTime }
  } catch {
    return null
  }
}

export async function requestHuyaChatSignal(
  net: PluginNetBytesClient,
  presenterUid: bigint,
  signal: AbortSignal,
  options: { readonly now?: () => number; readonly timeoutMs?: number } = {},
): Promise<HuyaChatSignal> {
  const timeoutMs = options.timeoutMs ?? 15_000
  if (!validPositiveUid(presenterUid) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw invalidChatSignal()
  }
  if (signal.aborted) throw new DOMException('虎牙弹幕连接已取消', 'AbortError')
  const response = await postHuyaWupBytes(
    net,
    HUYA_WUP_ENDPOINT,
    encodeHuyaChatSignalRequest(presenterUid),
    { networkPurpose: 'api', timeoutMs, maxBytes: MAX_PACKET },
    signal,
  )
  if (!response.ok || (response.url !== 'https://wup.huya.com/' && response.url !== 'https://wup.huya.com')) {
    throw invalidChatSignal()
  }
  const decoded = decodeHuyaChatSignalResponse(response.bytes, presenterUid, (options.now ?? Date.now)())
  if (!decoded) throw invalidChatSignal()
  return decoded
}

// ---------------------------------------------------------------------------
// 3. Anonymous OnTV panel (`revenueui.getOnTVPanel`)
// ---------------------------------------------------------------------------

type OnTvValue = bigint | string | Uint8Array | Map<number, OnTvValue> | OnTvValue[]
type OnTvFields = Map<number, OnTvValue>

class OnTvReader extends HuyaTarsReader {
  private budget = 4096

  fields(nested = false, depth = 0): OnTvFields {
    if (depth > 12) throw invalidOnTv()
    const out: OnTvFields = new Map()
    while (!this.done) {
      const [tag, type] = this.head()
      if (type === 11) { if (nested) return out; throw invalidOnTv() }
      if (out.has(tag)) throw invalidOnTv()
      out.set(tag, this.value(type, depth))
    }
    if (nested) throw invalidOnTv()
    return out
  }

  private value(type: number, depth: number): OnTvValue {
    if (--this.budget < 0 || depth > 12) throw invalidOnTv()
    if (type <= 3 || type === 12) return this.int(type)
    if (type === 6 || type === 7) return this.string(type)
    if (type === 13) return this.bytes(type)
    if (type === 10) return this.fields(true, depth + 1)
    if (type === 8 || type === 9) {
      const size = this.size(MAX_ONTV_ITEMS) * (type === 8 ? 2 : 1)
      return Array.from({ length: size }, () => this.value(this.head()[1], depth + 1))
    }
    throw invalidOnTv()
  }
}

const onTvStruct = (fields: OnTvFields, tag: number): OnTvFields => {
  const value = fields.get(tag)
  if (!(value instanceof Map)) throw invalidOnTv()
  return value
}

const onTvInt = (fields: OnTvFields, tag: number, fallback?: bigint): bigint => {
  const value = fields.get(tag) ?? fallback
  if (typeof value !== 'bigint') throw invalidOnTv()
  return value
}

const onTvText = (fields: OnTvFields, tag: number): string => {
  const value = fields.get(tag) ?? ''
  if (typeof value !== 'string' || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw invalidOnTv()
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

const onTvList = (fields: OnTvFields, tag: number): OnTvFields[] => {
  const value = fields.get(tag) ?? []
  if (!Array.isArray(value) || value.length > MAX_ONTV_ITEMS || value.some(item => !(item instanceof Map))) {
    throw invalidOnTv()
  }
  return value as OnTvFields[]
}

export function huyaOnTvOfficialUrl(room: string): string {
  if (typeof room !== 'string') throw invalidOnTv()
  const id = /^huya:([1-9]\d{0,15})$/.exec(room)?.[1]
  if (!id) throw invalidOnTv()
  return `https://www.huya.com/${id}`
}

function assertOnTvIdentity(room: HuyaDanmakuRoomIdentity): void {
  huyaOnTvOfficialUrl(`huya:${room.room}`)
  if (
    room.presenterUid <= 0n || room.presenterUid > MAX_UID
    || room.topSid < 0n || room.topSid > MAX_UID
    || room.subSid < 0n || room.subSid > MAX_UID
  ) {
    throw invalidOnTv()
  }
}

export function encodeHuyaOnTvRequest(room: HuyaDanmakuRoomIdentity): Uint8Array<ArrayBuffer> {
  assertOnTvIdentity(room)
  const req = new HuyaTarsWriter()
  req.head(0, 10)
  req.head(0, 10)
  req.int(0, 0)
  for (const tag of [1, 2, 3, 4]) req.string(tag, tag === 3 ? 'webh5&1.0.0' : '')
  req.int(5, 0)
  req.string(6, '')
  req.string(7, '')
  req.head(0, 11)
  req.int64(1, room.presenterUid)
  req.int64(2, room.topSid)
  req.int64(3, room.subSid)
  req.int(4, 0)
  req.head(0, 11)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tReq')
  payload.bytes(1, req.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 1)
  packet.string(5, 'revenueui')
  packet.string(6, 'getOnTVPanel')
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([length, body]))
}

function onTvConditions(setting: OnTvFields, mode: number): { conditions: string[]; cost: string } {
  const participation = Number(onTvInt(setting, 7, -1n))
  const labels: Record<number, string> = {
    0: '不限粉丝身份',
    1: '需要粉丝身份',
    2: '需要关注主播',
    3: '需要超粉身份',
    4: '需要超粉 Plus',
    5: '需要守护身份',
    6: '需要新开通守护',
    7: '需要指定粉丝等级',
  }
  const result = [labels[participation] ?? '参与条件待官网确认', '个人资格和剩余额度未查询']
  const packs = onTvList(setting, 6)
  const counts = packs.map(pack => onTvInt(pack, 1, 0n)).filter(n => n > 0n && n <= 1_000_000n)
  const quantity = counts.length ? ` x${[...new Set(counts.map(String))].join(' / x')}` : ''
  if (mode === 2 || mode === 6) {
    return { conditions: result, cost: `需要${mode === 6 ? '虎粮' : '指定礼物'}${quantity}，费用待官网确认` }
  }
  if (mode === 10) {
    return { conditions: [...result, '仅官方 PC 客户端，可能需要指定版本'], cost: '官方 PC 限时免费，资格待官网确认' }
  }
  if ([7, 8, 9].includes(mode)) {
    return {
      conditions: [...result, mode === 8 ? '需要预约游戏，请查看官方入口' : '可能需要虎牙 App 或游戏账号'],
      cost: '需要 App 或游戏账号，费用待官网确认',
    }
  }
  if (![0, 1, 3, 4, 5].includes(mode)) {
    return { conditions: [...result, '活动类型未知，请查看官网'], cost: '费用未知' }
  }
  const prices = onTvList(setting, 2)
  const zero = prices.some(price => onTvInt(price, 1, -1n) === 0n)
  const paid = prices.some(price => onTvInt(price, 1, -1n) > 0n)
  return {
    conditions: result,
    cost: zero
      ? `有无消耗选项${paid ? '和有消耗选项' : ''}，个人可用额度待官网确认`
      : paid ? '有消耗选项，金额和单位待官网确认' : '费用未知，请查看官方条件',
  }
}

export function decodeHuyaOnTvPanel(
  bytes: Uint8Array,
  room: HuyaDanmakuRoomIdentity,
  observedAt: number,
): HuyaOnTvSnapshot {
  assertOnTvIdentity(room)
  if (
    !Number.isSafeInteger(observedAt) || observedAt < 0
    || bytes.length < 4 || bytes.length > MAX_PACKET
    || Buffer.from(bytes.subarray(0, 4)).readUInt32BE() !== bytes.length
  ) {
    throw invalidOnTv()
  }
  const outer = new OnTvReader(bytes.subarray(4)).fields()
  if (
    onTvInt(outer, 1) !== 3n
    || onTvInt(outer, 4) !== 1n
    || onTvText(outer, 5) !== 'revenueui'
    || onTvText(outer, 6) !== 'getOnTVPanel'
  ) {
    throw invalidOnTv()
  }
  const payload = outer.get(7)
  if (!(payload instanceof Uint8Array)) throw invalidOnTv()
  const entries = new OnTvReader(payload).fields().get(0)
  if (!Array.isArray(entries) || entries.length > 16 || entries.length % 2) throw invalidOnTv()
  const values = new Map<string, Uint8Array>()
  for (let i = 0; i < entries.length; i += 2) {
    const key = entries[i]
    const value = entries[i + 1]
    if (typeof key !== 'string' || !(value instanceof Uint8Array) || values.has(key)) throw invalidOnTv()
    values.set(key, value)
  }
  const code = values.get('')
  if (code && onTvInt(new OnTvReader(code).fields(), 0) !== 0n) throw invalidOnTv()
  const response = values.get('tRsp')
  if (!response) throw invalidOnTv()
  const panel = onTvStruct(new OnTvReader(response).fields(), 0)
  const state = Number(onTvInt(panel, 0))
  const base: HuyaOnTvSnapshot = { room: `huya:${room.room}`, status: 'none', activity: null, observedAt }
  if (state === 0) return base
  if (![1, 2, 3].includes(state)) throw invalidOnTv()
  const info = onTvStruct(panel, 2)
  const setting = onTvStruct(info, 1)
  const data = onTvStruct(info, 2)
  const id = onTvInt(info, 0)
  if (id <= 0n || id > MAX_UID || onTvInt(data, 0) !== id || onTvInt(setting, 3) !== room.presenterUid) {
    throw invalidOnTv()
  }
  const end = onTvInt(data, 5)
  const left = onTvInt(data, 3)
  if (end < 1_000_000_000n || end > 10_000_000_000n || left < 0n || left > 86400n) throw invalidOnTv()
  const mode = Number(onTvInt(setting, 5, -1n))
  if (mode < -1 || mode > 2147483647) throw invalidOnTv()
  const details = onTvConditions(setting, mode)
  return {
    ...base,
    status: state === 1 && left > 0n ? 'active' : 'ended',
    activity: {
      id: String(id),
      title: onTvText(setting, 0),
      prize: onTvText(onTvStruct(setting, 1), 0),
      mode,
      ...details,
      qualification: 'unknown',
      endsAt: Number(end) * 1000,
      serverNow: Number(end - left) * 1000,
    },
  }
}

export async function readHuyaOnTvPanel(
  net: PluginNetBytesClient,
  room: HuyaDanmakuRoomIdentity,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) throw invalidOnTv()
  const res = await postHuyaWupBytes(
    net,
    HUYA_WUP_ENDPOINT,
    encodeHuyaOnTvRequest(room),
    {
      networkPurpose: 'api',
      timeoutMs: 15_000,
      maxBytes: MAX_PACKET,
      headers: { Referer: HUYA_REFERER, 'User-Agent': 'Mozilla/5.0' },
    },
    signal,
  )
  if (!res.ok) throw invalidOnTv()
  return res.bytes
}

// ---------------------------------------------------------------------------
// 4. Authenticated following subscribe list (`huyauserui.getUserSubscribeToInfoList`)
// ---------------------------------------------------------------------------

function readInt32Strict(reader: HuyaTarsReader, type: number): number {
  if (type === 3) throw invalidSubscribe()
  const value = reader.int(type)
  if (value < -2_147_483_648n || value > 2_147_483_647n) throw invalidSubscribe()
  return Number(value)
}

export function encodeHuyaSubscribeListRequest(input: HuyaSubscribeListRequestInput): Uint8Array<ArrayBuffer> {
  if (
    typeof input.uid !== 'bigint' || input.uid <= 0n || input.uid > MAX_UID
    || typeof input.cookie !== 'string' || !input.cookie || Buffer.byteLength(input.cookie, 'utf8') > 16_384
    || /[\x00-\x1f\x7f]/.test(input.cookie)
    || !Number.isInteger(input.pageIndex) || input.pageIndex < 0 || input.pageIndex > 1000
    || !Number.isInteger(input.requestId) || input.requestId < 1 || input.requestId > 2_147_483_647
  ) {
    throw invalidSubscribe()
  }
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WUP_SUBSCRIBE_UA
  if (guid.length > 128 || /[\x00-\x1f\x7f]/.test(guid) || !/^[A-Za-z0-9&._-]{1,128}$/.test(ua)) {
    throw invalidSubscribe()
  }

  const req = new HuyaTarsWriter()
  req.head(0, 10)
  req.head(0, 10)
  req.int64(0, input.uid)
  req.string(1, guid)
  req.string(2, '')
  req.string(3, ua)
  req.string(4, input.cookie)
  req.int(5, 0)
  req.string(6, '')
  req.string(7, '')
  req.head(0, 11)
  req.int(1, input.pageIndex)
  req.head(0, 11)

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tReq')
  payload.bytes(1, req.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, input.requestId)
  packet.string(5, HUYA_WUP_SUBSCRIBE_SERVANT)
  packet.string(6, HUYA_WUP_SUBSCRIBE_FUNC)
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  packet.head(9, 8); packet.int(0, 0)
  packet.head(10, 8); packet.int(0, 0)

  const body = packet.finish()
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([length, body]))
}

function readUserSubscribeItem(reader: HuyaTarsReader): HuyaSubscribeItem {
  let uid = '0'
  let yyid = '0'
  let nick = ''
  let privateHost = ''
  let avatar = ''
  let roomId = 0
  let isLive = 0
  let gameName = ''
  let liveDesc = ''
  let attendeeCount = 0
  let startTime = 0
  let fields = 0
  let ended = false

  while (!reader.done) {
    if (++fields > MAX_FIELDS) throw invalidSubscribe()
    const [tag, type] = reader.head()
    if (type === 11) {
      ended = true
      break
    }
    switch (tag) {
      case 0: uid = reader.int(type).toString(); break
      case 1: yyid = reader.int(type).toString(); break
      case 2: nick = reader.string(type); break
      case 3: privateHost = reader.string(type); break
      case 4: avatar = reader.string(type); break
      case 5: roomId = readInt32Strict(reader, type); break
      case 9: isLive = readInt32Strict(reader, type); break
      case 11: gameName = reader.string(type); break
      case 12: liveDesc = reader.string(type); break
      case 14: attendeeCount = readInt32Strict(reader, type); break
      case 15: startTime = readInt32Strict(reader, type); break
      default: reader.skip(type); break
    }
  }
  if (!ended) throw invalidSubscribe()
  return { uid, yyid, nick, privateHost, avatar, roomId, isLive, gameName, liveDesc, attendeeCount, startTime }
}

function readSubscribeRspStruct(bytes: Uint8Array): Omit<HuyaSubscribeListResponse, 'requestId' | 'returnCode'> {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SUBSCRIBE_PACKET)
  const [structTag, structType] = reader.head()
  if (structTag !== 0 || structType !== 10) throw invalidSubscribe()

  let message = ''
  let total = 0
  let pageSize = 0
  let pageIndex = 0
  const items: HuyaSubscribeItem[] = []
  let fields = 0
  let ended = false

  while (!reader.done) {
    if (++fields > MAX_FIELDS) throw invalidSubscribe()
    const [tag, type] = reader.head()
    if (type === 11) {
      ended = true
      break
    }
    if (tag === 0) {
      message = reader.string(type)
    } else if (tag === 1) {
      if (type !== 9) throw invalidSubscribe()
      const count = reader.size(MAX_SUBSCRIBE_ITEMS)
      for (let i = 0; i < count; i++) {
        const [itemTag, itemType] = reader.head()
        if (itemTag !== 0 || itemType !== 10) throw invalidSubscribe()
        items.push(readUserSubscribeItem(reader))
      }
    } else if (tag === 2) {
      total = readInt32Strict(reader, type)
    } else if (tag === 3) {
      pageSize = readInt32Strict(reader, type)
    } else if (tag === 4) {
      pageIndex = readInt32Strict(reader, type)
    } else {
      reader.skip(type)
    }
  }
  if (!ended || !reader.done) throw invalidSubscribe()
  return { message, total, pageSize, pageIndex, items }
}

function readStringMap(reader: HuyaTarsReader, type: number): Map<string, string> {
  if (type !== 8) throw invalidSubscribe()
  const count = reader.size(128)
  const map = new Map<string, string>()
  for (let i = 0; i < count; i++) {
    const [kt, kType] = reader.head()
    if (kt !== 0) throw invalidSubscribe()
    const key = reader.string(kType)
    const [vt, vType] = reader.head()
    if (vt !== 1) throw invalidSubscribe()
    map.set(key, reader.string(vType))
  }
  return map
}

export function decodeHuyaSubscribeListResponse(bytes: Uint8Array, expectedRequestId: number): HuyaSubscribeListResponse {
  if (bytes.length < 4 || bytes.length > MAX_HUYA_SUBSCRIBE_PACKET) throw invalidSubscribe()
  const declared = Buffer.from(bytes.subarray(0, 4)).readUInt32BE()
  if (declared !== bytes.length) throw invalidSubscribe()

  const packet = new HuyaTarsReader(bytes.subarray(4), MAX_HUYA_SUBSCRIBE_PACKET)
  let version = 0n
  let requestId = -1
  let servant = ''
  let func = ''
  let payload: Uint8Array | undefined
  let statusMap = new Map<string, string>()
  let fields = 0

  while (!packet.done) {
    if (++fields > MAX_FIELDS) throw invalidSubscribe()
    const [tag, type] = packet.head()
    if (tag === 1) version = packet.int(type)
    else if (tag === 4) requestId = readInt32Strict(packet, type)
    else if (tag === 5) servant = packet.stringExact(type)
    else if (tag === 6) func = packet.stringExact(type)
    else if (tag === 7) {
      if (payload) throw invalidSubscribe()
      payload = packet.bytes(type)
    } else if (tag === 10) {
      statusMap = readStringMap(packet, type)
    } else {
      packet.skip(type)
    }
  }

  if (version !== 3n || requestId !== expectedRequestId || !payload) throw invalidSubscribe()
  if (servant && servant !== HUYA_WUP_SUBSCRIBE_SERVANT) throw invalidSubscribe()
  if (func && func !== HUYA_WUP_SUBSCRIBE_FUNC) throw invalidSubscribe()

  const statusDesc = statusMap.get('STATUS_RESULT_DESC') ?? ''
  const map = new HuyaTarsReader(payload, MAX_HUYA_SUBSCRIBE_PACKET)
  const [mapTag, mapType] = map.head()
  if (mapTag !== 0 || mapType !== 8) throw invalidSubscribe()
  const count = map.size(64)

  let returnCode: number | null = null
  let rspBytes: Uint8Array | null = null
  for (let i = 0; i < count; i++) {
    const [kt, kType] = map.head()
    if (kt !== 0) throw invalidSubscribe()
    const key = map.stringExact(kType)
    const [vt, vType] = map.head()
    if (vt !== 1) throw invalidSubscribe()
    const val = map.bytes(vType)
    if (key === '') {
      const retReader = new HuyaTarsReader(val, 64)
      const [rt, rType] = retReader.head()
      if (rt !== 0) throw invalidSubscribe()
      returnCode = readInt32Strict(retReader, rType)
    } else if (key === 'tRsp') {
      if (rspBytes) throw invalidSubscribe()
      rspBytes = val
    }
  }
  if (!map.done) throw invalidSubscribe()

  if (returnCode === null) {
    const bizMatch = /ex(?:cep|ep|ecep)tion:\s*(-?\d+)/i.exec(statusDesc)
    if (bizMatch) {
      const code = Number(bizMatch[1])
      return { requestId, returnCode: code > 0 ? -code : code, message: '', total: 0, pageSize: 0, pageIndex: 0, items: [] }
    }
    throw invalidSubscribe()
  }

  if (returnCode < 0) {
    return { requestId, returnCode, message: '', total: 0, pageSize: 0, pageIndex: 0, items: [] }
  }

  if (!rspBytes) throw invalidSubscribe()
  const rsp = readSubscribeRspStruct(rspBytes)
  return { requestId, returnCode, ...rsp }
}
