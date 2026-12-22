/**
 * Bounded Huya TarsV3 HTTP WUP codec for `huyauserui.getUserSubscribeToInfoList`.
 * Struct tags and transport format verified against Huya's production `subscribe-list` and
 * `FavoritePresenter` web bundles (`POST https://cdnws.api.huya.com/`).
 */
import { HuyaTarsReader, HuyaTarsWriter } from '../platforms/huyaWup'

export const HUYA_WUP_HTTP_URL = 'https://cdnws.api.huya.com/'
export const HUYA_WUP_SERVANT = 'huyauserui'
export const HUYA_WUP_FUNC = 'getUserSubscribeToInfoList'
export const HUYA_WUP_UA = 'webh5&1.0.0&huya'
export const MAX_HUYA_SUBSCRIBE_PACKET = 512 * 1024
const MAX_SUBSCRIBE_ITEMS = 500
const MAX_FIELDS = 4096
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn

const invalid = () => new Error('Invalid Huya subscribe WUP packet')

export interface HuyaSubscribeListRequestInput {
  uid: bigint
  cookie: string
  guid?: string
  pageIndex: number
  requestId: number
  ua?: string
}

export interface HuyaSubscribeItem {
  uid: string
  yyid: string
  nick: string
  privateHost: string
  avatar: string
  roomId: number
  isLive: number
  gameName: string
  liveDesc: string
  attendeeCount: number
  startTime: number
}

export interface HuyaSubscribeListResponse {
  requestId: number
  returnCode: number
  message: string
  total: number
  pageSize: number
  pageIndex: number
  items: HuyaSubscribeItem[]
}

function readInt32Strict(reader: HuyaTarsReader, type: number): number {
  if (type === 3) throw invalid()
  const value = reader.int(type)
  if (value < -2_147_483_648n || value > 2_147_483_647n) throw invalid()
  return Number(value)
}

export function encodeHuyaSubscribeListRequest(input: HuyaSubscribeListRequestInput): Uint8Array<ArrayBuffer> {
  if (
    typeof input.uid !== 'bigint' || input.uid <= 0n || input.uid > MAX_INT64
    || typeof input.cookie !== 'string' || !input.cookie || Buffer.byteLength(input.cookie, 'utf8') > 16_384
    || /[\x00-\x1f\x7f]/.test(input.cookie)
    || !Number.isInteger(input.pageIndex) || input.pageIndex < 0 || input.pageIndex > 1000
    || !Number.isInteger(input.requestId) || input.requestId < 1 || input.requestId > 2_147_483_647
  ) {
    throw invalid()
  }
  const guid = input.guid ?? ''
  const ua = input.ua ?? HUYA_WUP_UA
  if (guid.length > 128 || /[\x00-\x1f\x7f]/.test(guid) || !/^[A-Za-z0-9&._-]{1,128}$/.test(ua)) {
    throw invalid()
  }

  const req = new HuyaTarsWriter()
  req.head(0, 10) // GetUserSubscribeToInfoListReq struct
  req.head(0, 10) // tag 0: UserId struct
  req.int64(0, input.uid)
  req.string(1, guid)
  req.string(2, '') // sToken
  req.string(3, ua)
  req.string(4, input.cookie)
  req.int(5, 0) // iTokenType
  req.string(6, '') // sDeviceInfo
  req.string(7, '') // sQIMEI
  req.head(0, 11) // end UserId
  req.int(1, input.pageIndex)
  req.head(0, 11) // end GetUserSubscribeToInfoListReq

  const payload = new HuyaTarsWriter()
  payload.head(0, 8) // map<string, bytes>
  payload.int(0, 1)
  payload.string(0, 'tReq')
  payload.bytes(1, req.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3) // iVersion = 3 (TarsV3)
  packet.int(2, 0) // cPacketType
  packet.int(3, 0) // iMessageType
  packet.int(4, input.requestId)
  packet.string(5, HUYA_WUP_SERVANT)
  packet.string(6, HUYA_WUP_FUNC)
  packet.bytes(7, payload.finish())
  packet.int(8, 0) // iTimeout
  packet.head(9, 8); packet.int(0, 0) // context
  packet.head(10, 8); packet.int(0, 0) // status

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
    if (++fields > MAX_FIELDS) throw invalid()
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
  if (!ended) throw invalid()
  return { uid, yyid, nick, privateHost, avatar, roomId, isLive, gameName, liveDesc, attendeeCount, startTime }
}

function readSubscribeRspStruct(bytes: Uint8Array): Omit<HuyaSubscribeListResponse, 'requestId' | 'returnCode'> {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SUBSCRIBE_PACKET)
  const [structTag, structType] = reader.head()
  if (structTag !== 0 || structType !== 10) throw invalid()

  let message = ''
  let total = 0
  let pageSize = 0
  let pageIndex = 0
  const items: HuyaSubscribeItem[] = []
  let fields = 0
  let ended = false

  while (!reader.done) {
    if (++fields > MAX_FIELDS) throw invalid()
    const [tag, type] = reader.head()
    if (type === 11) {
      ended = true
      break
    }
    if (tag === 0) {
      message = reader.string(type)
    } else if (tag === 1) {
      if (type !== 9) throw invalid()
      const count = reader.size(MAX_SUBSCRIBE_ITEMS)
      for (let i = 0; i < count; i++) {
        const [itemTag, itemType] = reader.head()
        if (itemTag !== 0 || itemType !== 10) throw invalid()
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
  if (!ended || !reader.done) throw invalid()
  return { message, total, pageSize, pageIndex, items }
}

function readStringMap(reader: HuyaTarsReader, type: number): Map<string, string> {
  if (type !== 8) throw invalid()
  const count = reader.size(128)
  const map = new Map<string, string>()
  for (let i = 0; i < count; i++) {
    const [kt, kType] = reader.head()
    if (kt !== 0) throw invalid()
    const key = reader.string(kType)
    const [vt, vType] = reader.head()
    if (vt !== 1) throw invalid()
    map.set(key, reader.string(vType))
  }
  return map
}

export function decodeHuyaSubscribeListResponse(bytes: Uint8Array, expectedRequestId: number): HuyaSubscribeListResponse {
  if (bytes.length < 4 || bytes.length > MAX_HUYA_SUBSCRIBE_PACKET) throw invalid()
  const declared = Buffer.from(bytes.subarray(0, 4)).readUInt32BE()
  if (declared !== bytes.length) throw invalid()

  const packet = new HuyaTarsReader(bytes.subarray(4), MAX_HUYA_SUBSCRIBE_PACKET)
  let version = 0n
  let requestId = -1
  let servant = ''
  let func = ''
  let payload: Uint8Array | undefined
  let statusMap = new Map<string, string>()
  let fields = 0

  while (!packet.done) {
    if (++fields > MAX_FIELDS) throw invalid()
    const [tag, type] = packet.head()
    if (tag === 1) version = packet.int(type)
    else if (tag === 4) requestId = readInt32Strict(packet, type)
    else if (tag === 5) servant = packet.stringExact(type)
    else if (tag === 6) func = packet.stringExact(type)
    else if (tag === 7) {
      if (payload) throw invalid()
      payload = packet.bytes(type)
    } else if (tag === 10) {
      statusMap = readStringMap(packet, type)
    } else {
      packet.skip(type)
    }
  }

  if (version !== 3n || requestId !== expectedRequestId || !payload) throw invalid()
  if (servant && servant !== HUYA_WUP_SERVANT) throw invalid()
  if (func && func !== HUYA_WUP_FUNC) throw invalid()

  const statusDesc = statusMap.get('STATUS_RESULT_DESC') ?? ''
  const map = new HuyaTarsReader(payload, MAX_HUYA_SUBSCRIBE_PACKET)
  const [mapTag, mapType] = map.head()
  if (mapTag !== 0 || mapType !== 8) throw invalid()
  const count = map.size(64)

  let returnCode: number | null = null
  let rspBytes: Uint8Array | null = null
  for (let i = 0; i < count; i++) {
    const [kt, kType] = map.head()
    if (kt !== 0) throw invalid()
    const key = map.stringExact(kType)
    const [vt, vType] = map.head()
    if (vt !== 1) throw invalid()
    const val = map.bytes(vType)
    if (key === '') {
      const retReader = new HuyaTarsReader(val, 64)
      const [rt, rType] = retReader.head()
      if (rt !== 0) throw invalid()
      returnCode = readInt32Strict(retReader, rType)
    } else if (key === 'tRsp') {
      if (rspBytes) throw invalid()
      rspBytes = val
    }
  }
  if (!map.done) throw invalid()

  if (returnCode === null) {
    // Some Huya WUP framework errors only populate STATUS_RESULT_DESC without an empty-key int32.
    const bizMatch = /ex(?:cep|ep|ecep)tion:\s*(-?\d+)/i.exec(statusDesc)
    if (bizMatch) {
      const code = Number(bizMatch[1])
      return { requestId, returnCode: code > 0 ? -code : code, message: '', total: 0, pageSize: 0, pageIndex: 0, items: [] }
    }
    throw invalid()
  }

  if (returnCode < 0) {
    return { requestId, returnCode, message: '', total: 0, pageSize: 0, pageIndex: 0, items: [] }
  }

  if (!rspBytes) throw invalid()
  const rsp = readSubscribeRspStruct(rspBytes)
  return { requestId, returnCode, ...rsp }
}
