/** Bounded Huya authenticated WebSocket TARS/WUP codec for plain-text danmaku sending. */
import { createHash } from 'node:crypto'
import { HuyaTarsReader, HuyaTarsWriter } from '../platforms/huyaWup'
import { HUYA_DEFAULT_COLOR, huyaMessageColor, huyaMessageText } from '../../src/core/huyaMessage'

export const HUYA_WS_URL = 'wss://cdnws.api.huya.com/'
export const HUYA_WS_UA = 'webh5&2611251004&websocket'
export const HUYA_WS_CMD = {
  WUP_REQ: 3,
  WUP_RSP: 4,
  VERIFY_COOKIE_REQ: 10,
  VERIFY_COOKIE_RSP: 11,
} as const

export const MAX_HUYA_SEND_FRAME = 262_144
export const MAX_HUYA_COOKIE_BYTES = 16_384

const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const MAX_INT32 = 2_147_483_647
const MIN_INT32 = -2_147_483_648
const MAX_FIELDS = 4096
const MAX_WUP_ENTRIES = 64
const MAX_BADGE_INFOS = 256
const invalid = () => new Error('Invalid Huya send packet')

export interface HuyaVerifyCookieInput {
  uid: bigint
  cookie: string
  guid?: string
  ua?: string
}

export interface HuyaSendMessagePacketInput {
  uid: bigint
  cookie: string
  guid?: string
  ua?: string
  topSid: bigint
  subSid: bigint
  presenterUid: bigint
  content: string
  requestId: number
  /** `-1` for default white, or 24-bit RGB integer `0..0xffffff`. */
  fontColor?: number
}

export interface HuyaBadgeItemPacketInput {
  uid: bigint
  cookie: string
  guid?: string
  ua?: string
  presenterUid: bigint
  requestId: number
}

export interface HuyaBadgeInfoListPacketInput {
  uid: bigint
  cookie: string
  guid?: string
  ua?: string
  requestId: number
}

export interface HuyaFansSignPacketInput {
  uid: bigint
  cookie: string
  guid?: string
  ua?: string
  presenterUid: bigint
  requestId: number
}

export interface HuyaBadgeInfo {
  badgeId: bigint
  badgeLevel: number
  vFlag: number
  badgeCate: number
  sfFlag: number
  sfVariety: number
}

export interface HuyaSendNotice {
  uid?: bigint
  nickname?: string
  topSid?: bigint
  subSid?: bigint
  presenterUid?: bigint
  content?: string
  messageId?: string
}

export type HuyaSendFrame =
  | { kind: 'verify-cookie'; validate: number; explicitValidate: boolean }
  | {
    kind: 'send-message'
    requestId: number
    frameworkCode?: number
    rpcCode?: number
    status?: number
    explicitStatus: boolean
    hasToast: boolean
    toast?: string
    notice?: HuyaSendNotice
  }
  | {
    kind: 'badge-item'
    requestId: number
    frameworkCode?: number
    rpcCode?: number
    hasResponse: boolean
    badgeId: bigint
  }
  | {
    kind: 'badge-info-list'
    requestId: number
    frameworkCode?: number
    rpcCode?: number
    hasResponse: boolean
    usingBadgeId: bigint
    badges: HuyaBadgeInfo[]
  }
  | {
    kind: 'fans-sign'
    requestId: number
    frameworkCode?: number
    rpcCode?: number
    hasResponse: boolean
    code: number
    pos: number
    signInFlag: bigint
  }
  | { kind: 'empty' }
  | { kind: 'other'; cmd: number }
  | { kind: 'invalid' }

function validPositiveInt64(value: bigint): boolean {
  return typeof value === 'bigint' && value > 0n && value <= MAX_INT64
}

function validInt32(value: bigint): number | null {
  if (value < BigInt(MIN_INT32) || value > BigInt(MAX_INT32)) return null
  return Number(value)
}

/** Strict TARS int32 read: accepts zero/int8/int16/int32 wire types, rejects int64. */
function readInt32(reader: HuyaTarsReader, type: number): number {
  if (type === 3) throw invalid()
  const value = validInt32(reader.int(type))
  if (value === null) throw invalid()
  return value
}

function validateCookie(cookie: string): void {
  if (typeof cookie !== 'string' || !cookie || Buffer.byteLength(cookie, 'utf8') > MAX_HUYA_COOKIE_BYTES
    || /[\x00-\x1f\x7f]/.test(cookie)) throw invalid()
}

function validateGuid(guid: string): void {
  if (typeof guid !== 'string' || guid.length > 128 || /[\x00-\x1f\x7f]/.test(guid)) throw invalid()
}

function validateUa(ua: string): void {
  if (typeof ua !== 'string' || !/^[A-Za-z0-9&._-]{1,128}$/.test(ua)) throw invalid()
}

function writeUserId(writer: HuyaTarsWriter, tag: number, uid: bigint, guid: string, ua: string, cookie: string): void {
  writer.head(tag, 10)
  writer.int64(0, uid)
  writer.string(1, guid)
  writer.string(2, '')
  writer.string(3, ua)
  writer.string(4, cookie)
  writer.int(5, 0)
  writer.string(6, 'Chrome')
  writer.string(7, '')
  writer.head(0, 11)
}

function writeContentFormat(writer: HuyaTarsWriter, tag: number): void {
  writer.head(tag, 10)
  writer.int(0, -1)
  writer.int(1, 4)
  writer.int(2, 0)
  writer.int(3, -1)
  writer.int(4, -1)
  writer.int(5, -1)
  writer.head(0, 11)
}

function writeBulletFormat(writer: HuyaTarsWriter, tag: number, fontColor: number): void {
  writer.head(tag, 10)
  writer.int(0, fontColor)
  writer.int(1, 4)
  writer.int(2, 0)
  writer.int(3, 1)
  writer.int(4, 0)
  writer.head(5, 10)
  writer.int(0, 0)
  writer.int(1, 0)
  writer.int(2, -1)
  writer.int(3, 100)
  writer.int(4, -1)
  writer.int(5, 100)
  writer.string(6, '')
  writer.int(7, -1)
  writer.int(8, -1)
  writer.head(0, 11)
  writer.head(6, 9)
  writer.int(0, 0)
  writer.int(7, 0)
  writer.int(8, -1)
  writer.head(0, 11)
}

function wrapWupRequest(requestId: number, servant: string, func: string, tReqBytes: Buffer): Uint8Array<ArrayBuffer> {
  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tReq')
  payload.bytes(1, tReqBytes)

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, requestId)
  packet.string(5, servant)
  packet.string(6, func)
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length + 4)
  const wup = Buffer.concat([length, body])

  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.WUP_REQ)
  cmd.bytes(1, wup)
  cmd.int64(2, 0n)
  cmd.string(3, '')
  cmd.int(4, 0)
  cmd.int64(5, 0n)
  cmd.string(6, createHash('md5').update(wup).digest('hex'))
  return new Uint8Array(cmd.finish())
}

function writeSendMessageFormat(writer: HuyaTarsWriter, tag: number): void {
  writer.head(tag, 10)
  writer.int(0, 0)
  writer.int64(1, 0n)
  writer.int64(2, 0n)
  writer.head(0, 11)
}

/** Encodes HUYA.WebSocketCommand(EWSCmdC2S_VerifyCookieReq, WSVerifyCookieReq). */
export function encodeHuyaVerifyCookieRequest(input: HuyaVerifyCookieInput): Uint8Array<ArrayBuffer> {
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WS_UA
  if (!validPositiveInt64(input.uid)) throw invalid()
  validateCookie(input.cookie)
  validateGuid(guid)
  validateUa(ua)
  const req = new HuyaTarsWriter()
  req.int64(0, input.uid)
  req.string(1, ua)
  req.string(2, input.cookie)
  req.string(3, guid)
  req.int(4, 1)
  req.string(5, '')
  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.VERIFY_COOKIE_REQ)
  cmd.bytes(1, req.finish())
  cmd.int64(2, 0n)
  return new Uint8Array(cmd.finish())
}

/** Encodes HUYA.WebSocketCommand(EWSCmd_WupReq, TarsV3 liveui.sendMessage(SendMessageReq)). */
export function encodeHuyaSendMessageRequest(input: HuyaSendMessagePacketInput): Uint8Array<ArrayBuffer> {
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WS_UA
  const parsedColor = huyaMessageColor(input.fontColor)
  if (parsedColor === null) throw invalid()
  const fontColor = parsedColor ?? HUYA_DEFAULT_COLOR
  if (!validPositiveInt64(input.uid) || !validPositiveInt64(input.topSid) || !validPositiveInt64(input.subSid)
    || !validPositiveInt64(input.presenterUid) || !Number.isInteger(input.requestId)
    || input.requestId < 1 || input.requestId > MAX_INT32
    || huyaMessageText(input.content) !== input.content) throw invalid()
  validateCookie(input.cookie)
  validateGuid(guid)
  validateUa(ua)

  const req = new HuyaTarsWriter()
  req.head(0, 10)
  writeUserId(req, 0, input.uid, guid, ua, input.cookie)
  req.int64(1, input.topSid)
  req.int64(2, input.subSid)
  req.string(3, input.content)
  req.int(4, 0)
  writeContentFormat(req, 5)
  writeBulletFormat(req, 6, fontColor)
  req.head(7, 9)
  req.int(0, 0)
  req.int64(8, input.presenterUid)
  req.head(9, 9)
  req.int(0, 0)
  writeSendMessageFormat(req, 10)
  req.int(11, 0)
  req.head(0, 11)

  return wrapWupRequest(input.requestId, 'liveui', 'sendMessage', req.finish())
}

/** Encodes HUYA.WebSocketCommand(EWSCmd_WupReq, TarsV3 liveui.getBadgeItem(BadgeItemReq)). */
export function encodeHuyaGetBadgeItemRequest(input: HuyaBadgeItemPacketInput): Uint8Array<ArrayBuffer> {
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WS_UA
  if (!validPositiveInt64(input.uid) || !validPositiveInt64(input.presenterUid)
    || !Number.isInteger(input.requestId) || input.requestId < 1 || input.requestId > MAX_INT32) throw invalid()
  validateCookie(input.cookie)
  validateGuid(guid)
  validateUa(ua)

  const req = new HuyaTarsWriter()
  req.head(0, 10)
  writeUserId(req, 0, input.uid, guid, ua, input.cookie)
  req.int64(1, input.presenterUid)
  req.head(0, 11)

  return wrapWupRequest(input.requestId, 'liveui', 'getBadgeItem', req.finish())
}

/** Encodes HUYA.WebSocketCommand(EWSCmd_WupReq, TarsV3 liveui.queryBadgeInfoList(BadgeInfoListReq)). */
export function encodeHuyaQueryBadgeInfoListRequest(input: HuyaBadgeInfoListPacketInput): Uint8Array<ArrayBuffer> {
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WS_UA
  if (!validPositiveInt64(input.uid)
    || !Number.isInteger(input.requestId) || input.requestId < 1 || input.requestId > MAX_INT32) throw invalid()
  validateCookie(input.cookie)
  validateGuid(guid)
  validateUa(ua)

  const req = new HuyaTarsWriter()
  req.head(0, 10)
  writeUserId(req, 0, input.uid, guid, ua, input.cookie)
  req.int64(1, 0n)
  req.int(2, 0)
  req.int64(3, 0n)
  req.int(4, 0)
  req.head(0, 11)

  return wrapWupRequest(input.requestId, 'liveui', 'queryBadgeInfoList', req.finish())
}

/** Encodes HUYA.WebSocketCommand(EWSCmd_WupReq, TarsV3 wupui.getFansSign(GetFansSignReq)). */
export function encodeHuyaGetFansSignRequest(input: HuyaFansSignPacketInput): Uint8Array<ArrayBuffer> {
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WS_UA
  if (!validPositiveInt64(input.uid) || !validPositiveInt64(input.presenterUid)
    || !Number.isInteger(input.requestId) || input.requestId < 1 || input.requestId > MAX_INT32) throw invalid()
  validateCookie(input.cookie)
  validateGuid(guid)
  validateUa(ua)

  const req = new HuyaTarsWriter()
  req.head(0, 10)
  writeUserId(req, 0, input.uid, guid, ua, input.cookie)
  req.int64(1, input.presenterUid)
  req.head(0, 11)

  return wrapWupRequest(input.requestId, 'wupui', 'getFansSign', req.finish())
}

function readStruct(reader: HuyaTarsReader, onField: (tag: number, type: number) => void, nested = true): void {
  const seen = new Set<number>()
  let count = 0
  let ended = false
  while (!reader.done) {
    if (++count > MAX_FIELDS) throw invalid()
    const [tag, type] = reader.head()
    if (type === 11) {
      if (!nested) throw invalid()
      ended = true
      break
    }
    if (seen.has(tag)) throw invalid()
    seen.add(tag)
    onField(tag, type)
  }
  if (nested && !ended) throw invalid()
}

function readSenderInfo(reader: HuyaTarsReader): { uid?: bigint; nickname?: string } {
  let uid: bigint | undefined
  let nickname: string | undefined
  readStruct(reader, (tag, type) => {
    if (tag === 0) uid = reader.int(type)
    else if (tag === 2) {
      if (type === 6 || type === 7) {
        // Strict wire framing: truncated strings still throw invalid(); only invalid text semantics are ignored.
        const raw = reader.string(type)
        if (raw.length <= 512) {
          const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
          if (cleaned) nickname = cleaned
        }
      } else {
        reader.skip(type)
      }
    } else reader.skip(type)
  })
  return { ...(uid !== undefined ? { uid } : {}), ...(nickname ? { nickname } : {}) }
}

function readMessageNotice(reader: HuyaTarsReader): HuyaSendNotice {
  const notice: HuyaSendNotice = {}
  readStruct(reader, (tag, type) => {
    if (tag === 0) {
      if (type !== 10) throw invalid()
      const sender = readSenderInfo(reader)
      if (sender.uid !== undefined) notice.uid = sender.uid
      if (sender.nickname) notice.nickname = sender.nickname
    } else if (tag === 1) notice.topSid = reader.int(type)
    else if (tag === 2) notice.subSid = reader.int(type)
    else if (tag === 3) notice.content = reader.string(type)
    else if (tag === 11) notice.presenterUid = reader.int(type)
    else if (tag === 20) notice.messageId = reader.stringExact(type)
    else reader.skip(type)
  })
  return notice
}

function decodeSendMessageRsp(bytes: Uint8Array): {
  status: number
  explicitStatus: boolean
  hasToast: boolean
  toast?: string
  notice?: HuyaSendNotice
} {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SEND_FRAME)
  const [structTag, structType] = reader.head()
  if (structTag !== 0 || structType !== 10) throw invalid()
  // Huya's public schema marks iStatus optional with default 0; track explicit presence so callers
  // require an affirmative outer transport/RPC zero whenever iStatus is omitted.
  let status = 0
  let explicitStatus = false
  let toast: string | undefined
  let notice: HuyaSendNotice | undefined
  readStruct(reader, (tag, type) => {
    if (tag === 0) {
      status = readInt32(reader, type)
      explicitStatus = true
    } else if (tag === 1) {
      if (type !== 10) throw invalid()
      notice = readMessageNotice(reader)
    } else if (tag === 2) {
      const raw = reader.string(type)
      if (raw.length > 1024) throw invalid()
      toast = raw
    } else {
      reader.skip(type)
    }
  })
  if (!reader.done) throw invalid()
  return {
    status,
    explicitStatus,
    hasToast: typeof toast === 'string' && toast.trim().length > 0,
    ...(toast !== undefined ? { toast } : {}),
    ...(notice !== undefined ? { notice } : {}),
  }
}

function decodeBadgeItemRsp(bytes: Uint8Array): { badgeId: bigint } {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SEND_FRAME)
  const [structTag, structType] = reader.head()
  if (structTag !== 0 || structType !== 10) throw invalid()
  let badgeId = 0n
  readStruct(reader, (tag, type) => {
    if (tag === 5) badgeId = reader.int(type)
    else reader.skip(type)
  })
  if (!reader.done) throw invalid()
  return { badgeId }
}

function readSuperFansInfo(reader: HuyaTarsReader): { sfFlag: number; sfVariety: number } {
  let sfFlag = 0
  let sfVariety = 0
  readStruct(reader, (tag, type) => {
    if (tag === 1) sfFlag = readInt32(reader, type)
    else if (tag === 3) sfVariety = readInt32(reader, type)
    else reader.skip(type)
  })
  return { sfFlag, sfVariety }
}

function readBadgeInfo(reader: HuyaTarsReader): HuyaBadgeInfo {
  let badgeId = 0n
  let badgeLevel = 0
  let vFlag = 0
  let badgeCate = 0
  let sfFlag = 0
  let sfVariety = 0
  readStruct(reader, (tag, type) => {
    if (tag === 1) badgeId = reader.int(type)
    else if (tag === 4) badgeLevel = readInt32(reader, type)
    else if (tag === 12) vFlag = readInt32(reader, type)
    else if (tag === 19) {
      if (type !== 10) throw invalid()
      const superFans = readSuperFansInfo(reader)
      sfFlag = superFans.sfFlag
      sfVariety = superFans.sfVariety
    } else if (tag === 28) badgeCate = readInt32(reader, type)
    else reader.skip(type)
  })
  return { badgeId, badgeLevel, vFlag, badgeCate, sfFlag, sfVariety }
}

function decodeBadgeInfoListRsp(bytes: Uint8Array): { usingBadgeId: bigint; badges: HuyaBadgeInfo[] } {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SEND_FRAME)
  const [structTag, structType] = reader.head()
  if (structTag !== 0 || structType !== 10) throw invalid()
  let usingBadgeId = 0n
  const badges: HuyaBadgeInfo[] = []
  readStruct(reader, (tag, type) => {
    if (tag === 0) {
      if (type !== 9) throw invalid()
      const count = reader.size(MAX_BADGE_INFOS)
      for (let idx = 0; idx < count; idx++) {
        const [itemTag, itemType] = reader.head()
        if (itemTag !== 0 || itemType !== 10) throw invalid()
        badges.push(readBadgeInfo(reader))
      }
    } else if (tag === 1) {
      usingBadgeId = reader.int(type)
    } else {
      reader.skip(type)
    }
  })
  if (!reader.done) throw invalid()
  return { usingBadgeId, badges }
}

function readFansSignInfo(reader: HuyaTarsReader): { pos: number; signInFlag: bigint } {
  let pos = 0
  let signInFlag = 0n
  readStruct(reader, (tag, type) => {
    if (tag === 0) pos = readInt32(reader, type)
    else if (tag === 2) signInFlag = reader.int(type)
    else reader.skip(type)
  })
  return { pos, signInFlag }
}

function decodeFansSignRsp(bytes: Uint8Array): { code: number; pos: number; signInFlag: bigint } {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SEND_FRAME)
  const [structTag, structType] = reader.head()
  if (structTag !== 0 || structType !== 10) throw invalid()
  let code = 0
  let pos = 0
  let signInFlag = 0n
  readStruct(reader, (tag, type) => {
    if (tag === 0) code = readInt32(reader, type)
    else if (tag === 2) {
      if (type !== 10) throw invalid()
      const sign = readFansSignInfo(reader)
      pos = sign.pos
      signInFlag = sign.signInFlag
    } else {
      reader.skip(type)
    }
  })
  if (!reader.done) throw invalid()
  return { code, pos, signInFlag }
}

function decodeVerifyCookieRsp(bytes: Uint8Array): { validate: number; explicitValidate: boolean } {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SEND_FRAME)
  // Huya's public schema marks iValidate optional with default 0.
  let validate = 0
  let explicitValidate = false
  readStruct(reader, (tag, type) => {
    if (tag === 0) {
      validate = readInt32(reader, type)
      explicitValidate = true
    } else {
      reader.skip(type)
    }
  }, false)
  return { validate, explicitValidate }
}

function readStringMap(reader: HuyaTarsReader, type: number): Map<string, string> {
  if (type !== 8) throw invalid()
  const count = reader.size(MAX_WUP_ENTRIES)
  const result = new Map<string, string>()
  for (let index = 0; index < count; index++) {
    const [keyTag, keyType] = reader.head()
    if (keyTag !== 0) throw invalid()
    const key = reader.string(keyType)
    if (result.has(key)) throw invalid()
    const [valTag, valType] = reader.head()
    if (valTag !== 1) throw invalid()
    result.set(key, reader.string(valType))
  }
  return result
}

function decodeWupResponse(bytes: Uint8Array): HuyaSendFrame {
  if (bytes.length < 4 || bytes.length > MAX_HUYA_SEND_FRAME
    || Buffer.from(bytes.subarray(0, 4)).readUInt32BE() !== bytes.length) throw invalid()
  const packet = new HuyaTarsReader(bytes.subarray(4), MAX_HUYA_SEND_FRAME)
  let version: bigint | undefined
  let requestId: number | undefined
  let servant: string | undefined
  let func: string | undefined
  let payload: Uint8Array | undefined
  let statusMap: Map<string, string> | undefined
  readStruct(packet, (tag, type) => {
    if (tag === 1) version = packet.int(type)
    else if (tag === 4) {
      requestId = readInt32(packet, type)
    } else if (tag === 5) servant = packet.string(type)
    else if (tag === 6) func = packet.string(type)
    else if (tag === 7) payload = packet.bytes(type)
    else if (tag === 10) statusMap = readStringMap(packet, type)
    else packet.skip(type)
  }, false)
  if (version !== 3n) return { kind: 'other', cmd: HUYA_WS_CMD.WUP_RSP }
  const targetKind: 'send-message' | 'badge-item' | 'badge-info-list' | 'fans-sign' | null =
    servant === 'liveui' && func === 'sendMessage'
      ? 'send-message'
      : servant === 'liveui' && func === 'getBadgeItem'
        ? 'badge-item'
        : servant === 'liveui' && func === 'queryBadgeInfoList'
          ? 'badge-info-list'
          : servant === 'wupui' && func === 'getFansSign'
            ? 'fans-sign'
            : null
  if (!targetKind) return { kind: 'other', cmd: HUYA_WS_CMD.WUP_RSP }
  if (requestId === undefined || !payload) throw invalid()

  let frameworkCode: number | undefined
  const rawResultCode = statusMap?.get('STATUS_RESULT_CODE')
  if (rawResultCode !== undefined) {
    if (!/^-?\d{1,11}$/.test(rawResultCode)) throw invalid()
    const parsed = validInt32(BigInt(rawResultCode))
    if (parsed === null) throw invalid()
    frameworkCode = parsed
  }

  const map = new HuyaTarsReader(payload, MAX_HUYA_SEND_FRAME)
  const [mapTag, mapType] = map.head()
  if (mapTag !== 0 || mapType !== 8) throw invalid()
  const count = map.size(MAX_WUP_ENTRIES)
  const seenKeys = new Set<string>()
  let rpcCode: number | undefined
  let rspBytes: Uint8Array | undefined
  for (let index = 0; index < count; index++) {
    const [keyTag, keyType] = map.head()
    if (keyTag !== 0) throw invalid()
    const key = map.string(keyType)
    if (seenKeys.has(key)) throw invalid()
    seenKeys.add(key)
    const [valTag, valType] = map.head()
    if (valTag !== 1) throw invalid()
    const value = map.bytes(valType)
    if (key === '') {
      const codeReader = new HuyaTarsReader(value, MAX_HUYA_SEND_FRAME)
      const [codeTag, codeType] = codeReader.head()
      if (codeTag !== 0) throw invalid()
      const parsed = readInt32(codeReader, codeType)
      if (!codeReader.done) throw invalid()
      rpcCode = parsed
    } else if (key === 'tRsp' || key === 'tResp') {
      if (rspBytes !== undefined) throw invalid()
      rspBytes = value
    }
  }
  if (!map.done) throw invalid()

  if (targetKind === 'send-message') {
    const rsp = rspBytes ? decodeSendMessageRsp(rspBytes) : undefined
    if (frameworkCode === undefined && rpcCode === undefined && rsp === undefined) throw invalid()
    return {
      kind: 'send-message',
      requestId,
      ...(frameworkCode !== undefined ? { frameworkCode } : {}),
      ...(rpcCode !== undefined ? { rpcCode } : {}),
      ...(rsp?.status !== undefined ? { status: rsp.status } : {}),
      explicitStatus: rsp?.explicitStatus ?? false,
      hasToast: rsp?.hasToast ?? false,
      ...(rsp?.toast !== undefined ? { toast: rsp.toast } : {}),
      ...(rsp?.notice !== undefined ? { notice: rsp.notice } : {}),
    }
  }
  if (targetKind === 'badge-item') {
    if (frameworkCode === undefined && rpcCode === undefined && rspBytes === undefined) throw invalid()
    const decoded = rspBytes ? decodeBadgeItemRsp(rspBytes) : { badgeId: 0n }
    return {
      kind: 'badge-item',
      requestId,
      ...(frameworkCode !== undefined ? { frameworkCode } : {}),
      ...(rpcCode !== undefined ? { rpcCode } : {}),
      hasResponse: rspBytes !== undefined,
      badgeId: decoded.badgeId,
    }
  }
  if (targetKind === 'badge-info-list') {
    if (frameworkCode === undefined && rpcCode === undefined && rspBytes === undefined) throw invalid()
    const decoded = rspBytes ? decodeBadgeInfoListRsp(rspBytes) : { usingBadgeId: 0n, badges: [] }
    return {
      kind: 'badge-info-list',
      requestId,
      ...(frameworkCode !== undefined ? { frameworkCode } : {}),
      ...(rpcCode !== undefined ? { rpcCode } : {}),
      hasResponse: rspBytes !== undefined,
      usingBadgeId: decoded.usingBadgeId,
      badges: decoded.badges,
    }
  }
  if (frameworkCode === undefined && rpcCode === undefined && rspBytes === undefined) throw invalid()
  const decoded = rspBytes ? decodeFansSignRsp(rspBytes) : { code: -1, pos: 0, signInFlag: 0n }
  return {
    kind: 'fans-sign',
    requestId,
    ...(frameworkCode !== undefined ? { frameworkCode } : {}),
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    hasResponse: rspBytes !== undefined,
    code: decoded.code,
    pos: decoded.pos,
    signInFlag: decoded.signInFlag,
  }
}

/** Never throws or returns raw payloads; malformed frames classify as invalid. */
export function decodeHuyaSendFrame(data: Uint8Array): HuyaSendFrame {
  try {
    // Huya CDN WebSockets emit genuine zero-length binary frames; ignore them like the receive client.
    if (data.length === 0) return { kind: 'empty' }
    if (data.length > MAX_HUYA_SEND_FRAME) return { kind: 'invalid' }
    const outer = new HuyaTarsReader(data, MAX_HUYA_SEND_FRAME)
    let cmd: number | undefined
    let body: Uint8Array | undefined
    readStruct(outer, (tag, type) => {
      if (tag === 0) {
        const value = readInt32(outer, type)
        if (value < 0) throw invalid()
        cmd = value
      } else if (tag === 1) {
        body = outer.bytes(type)
      } else {
        outer.skip(type)
      }
    }, false)
    if (cmd === undefined) return { kind: 'invalid' }
    if (cmd === HUYA_WS_CMD.VERIFY_COOKIE_RSP) {
      if (!body) return { kind: 'invalid' }
      return { kind: 'verify-cookie', ...decodeVerifyCookieRsp(body) }
    }
    if (cmd === HUYA_WS_CMD.WUP_RSP) {
      if (!body) return { kind: 'invalid' }
      return decodeWupResponse(body)
    }
    return { kind: 'other', cmd }
  } catch {
    return { kind: 'invalid' }
  }
}
