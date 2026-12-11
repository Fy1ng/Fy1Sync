import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { HuyaTarsReader, HuyaTarsWriter } from '../platforms/huyaWup'
import fixtures from './fixtures/huya-send-fixtures.json'
import {
  decodeHuyaSendFrame,
  encodeHuyaGetBadgeItemRequest,
  encodeHuyaGetFansSignRequest,
  encodeHuyaQueryBadgeInfoListRequest,
  encodeHuyaSendMessageRequest,
  encodeHuyaVerifyCookieRequest,
  HUYA_WS_CMD,
  HUYA_WS_UA,
  MAX_HUYA_COOKIE_BYTES,
  MAX_HUYA_SEND_FRAME,
} from './messageProtocol'

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

function readFields(bytes: Uint8Array, nested = false): Map<number, unknown> {
  const reader = new HuyaTarsReader(bytes, MAX_HUYA_SEND_FRAME)
  const fields = new Map<number, unknown>()
  while (!reader.done) {
    const [tag, type] = reader.head()
    if (type === 11) {
      if (!nested) throw new Error('Unexpected struct end')
      break
    }
    if (type <= 3 || type === 12) fields.set(tag, reader.int(type))
    else if (type === 6 || type === 7) fields.set(tag, reader.string(type))
    else if (type === 13) fields.set(tag, reader.bytes(type))
    else if (type === 10) fields.set(tag, readNested(reader))
    else if (type === 9) {
      const count = reader.size()
      const items: unknown[] = []
      for (let i = 0; i < count; i++) {
        const [, itemType] = reader.head()
        reader.skip(itemType)
        items.push(itemType)
      }
      fields.set(tag, items)
    } else if (type === 8) {
      const count = reader.size()
      const entries: Array<[string, Uint8Array]> = []
      for (let i = 0; i < count; i++) {
        const [, kt] = reader.head()
        const key = reader.string(kt)
        const [, vt] = reader.head()
        entries.push([key, reader.bytes(vt)])
      }
      fields.set(tag, entries)
    } else {
      reader.skip(type)
    }
  }
  return fields
}

function readNested(reader: HuyaTarsReader): Map<number, unknown> {
  const fields = new Map<number, unknown>()
  while (!reader.done) {
    const [tag, type] = reader.head()
    if (type === 11) return fields
    if (type <= 3 || type === 12) fields.set(tag, reader.int(type))
    else if (type === 6 || type === 7) fields.set(tag, reader.string(type))
    else if (type === 13) fields.set(tag, reader.bytes(type))
    else if (type === 10) fields.set(tag, readNested(reader))
    else if (type === 9) {
      const count = reader.size()
      const items: unknown[] = []
      for (let i = 0; i < count; i++) {
        const [, itemType] = reader.head()
        reader.skip(itemType)
        items.push(itemType)
      }
      fields.set(tag, items)
    } else {
      reader.skip(type)
    }
  }
  throw new Error('Unterminated struct')
}

function makeWupResponse(options: {
  servant?: string
  func?: string
  version?: number
  requestId?: number
  statusMap?: Record<string, string>
  rpcCode?: number
  includeRsp?: boolean
  rspKey?: 'tRsp' | 'tResp'
  status?: number
  toast?: string
  notice?: { uid?: bigint; topSid?: bigint; subSid?: bigint; content?: string; presenterUid?: bigint; messageId?: string }
}): Uint8Array {
  const entries: Array<[string, Uint8Array]> = []
  if (options.rpcCode !== undefined) {
    const w = new HuyaTarsWriter()
    w.int(0, options.rpcCode)
    entries.push(['', w.finish()])
  }
  if (options.includeRsp !== false) {
    const rsp = new HuyaTarsWriter()
    rsp.head(0, 10)
    if (options.status !== undefined) rsp.int(0, options.status)
    if (options.notice) {
      rsp.head(1, 10)
      if (options.notice.uid !== undefined) {
        rsp.head(0, 10)
        rsp.int64(0, options.notice.uid)
        rsp.head(0, 11)
      }
      if (options.notice.topSid !== undefined) rsp.int64(1, options.notice.topSid)
      if (options.notice.subSid !== undefined) rsp.int64(2, options.notice.subSid)
      if (options.notice.content !== undefined) rsp.string(3, options.notice.content)
      if (options.notice.presenterUid !== undefined) rsp.int64(11, options.notice.presenterUid)
      if (options.notice.messageId !== undefined) rsp.string(20, options.notice.messageId)
      rsp.head(0, 11)
    }
    if (options.toast !== undefined) rsp.string(2, options.toast)
    rsp.head(0, 11)
    entries.push([options.rspKey ?? 'tRsp', rsp.finish()])
  }

  const map = new HuyaTarsWriter()
  map.head(0, 8)
  map.int(0, entries.length)
  for (const [key, value] of entries) {
    map.string(0, key)
    map.bytes(1, value)
  }

  const packet = new HuyaTarsWriter()
  packet.int(1, options.version ?? 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, options.requestId ?? 7)
  packet.string(5, options.servant ?? 'liveui')
  packet.string(6, options.func ?? 'sendMessage')
  packet.bytes(7, map.finish())
  packet.int(8, 0)
  packet.head(9, 8)
  packet.int(0, 0)
  const statusEntries = Object.entries(options.statusMap ?? {})
  packet.head(10, 8)
  packet.int(0, statusEntries.length)
  for (const [k, v] of statusEntries) {
    packet.string(0, k)
    packet.string(1, v)
  }
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  const wup = Buffer.concat([len, body])

  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.WUP_RSP)
  cmd.bytes(1, wup)
  return new Uint8Array(cmd.finish())
}

describe('Huya authenticated send TARS/WUP codec', () => {
  it('encodes VerifyCookieReq with exact WSVerifyCookieReq tags inside WebSocketCommand cmd 10', () => {
    const packet = encodeHuyaVerifyCookieRequest({
      uid: 0x1234567890abcdn,
      cookie: 'udb_uid=54321; udb_biztoken=fixture-token',
      guid: 'fixture-guid',
    })
    const outer = readFields(packet)
    expect(outer.get(0)).toBe(BigInt(HUYA_WS_CMD.VERIFY_COOKIE_REQ))
    expect(outer.get(2)).toBe(0n)
    const inner = readFields(outer.get(1) as Uint8Array)
    expect(inner.get(0)).toBe(0x1234567890abcdn)
    expect(inner.get(1)).toBe(HUYA_WS_UA)
    expect(inner.get(2)).toBe('udb_uid=54321; udb_biztoken=fixture-token')
    expect(inner.get(3)).toBe('fixture-guid')
    expect(inner.get(4)).toBe(1n)
    expect(inner.get(5)).toBe('')
  })

  it('encodes SendMessageReq with verified tags, negative format defaults, distinct 64-bit IDs and WUP MD5', () => {
    const packet = encodeHuyaSendMessageRequest({
      uid: 9007199254740993n,
      cookie: 'udb_uid=9007199254740993; udb_biztoken=fixture-token',
      guid: 'fixture-guid',
      topSid: 100001n,
      subSid: 100002n,
      presenterUid: 100003n,
      content: '666 精彩操作 😀',
      requestId: 42,
    })
    const outer = readFields(packet)
    expect(outer.get(0)).toBe(BigInt(HUYA_WS_CMD.WUP_REQ))
    const wup = outer.get(1) as Uint8Array
    expect(Buffer.from(wup.subarray(0, 4)).readUInt32BE()).toBe(wup.length)
    expect(outer.get(6)).toBe(createHash('md5').update(wup).digest('hex'))

    const reqPacket = readFields(wup.subarray(4))
    expect(reqPacket.get(1)).toBe(3n)
    expect(reqPacket.get(4)).toBe(42n)
    expect(reqPacket.get(5)).toBe('liveui')
    expect(reqPacket.get(6)).toBe('sendMessage')

    const sBuffer = readFields(reqPacket.get(7) as Uint8Array)
    const entries = sBuffer.get(0) as Array<[string, Uint8Array]>
    expect(entries).toHaveLength(1)
    expect(entries[0]![0]).toBe('tReq')

    const wrapped = readFields(entries[0]![1])
    const req = wrapped.get(0) as Map<number, unknown>
    const userId = req.get(0) as Map<number, unknown>
    expect(userId.get(0)).toBe(9007199254740993n)
    expect(userId.get(1)).toBe('fixture-guid')
    expect(userId.get(2)).toBe('')
    expect(userId.get(3)).toBe(HUYA_WS_UA)
    expect(userId.get(4)).toBe('udb_uid=9007199254740993; udb_biztoken=fixture-token')
    expect(userId.get(5)).toBe(0n)
    expect(userId.get(6)).toBe('Chrome')
    expect(userId.get(7)).toBe('')

    expect(req.get(1)).toBe(100001n)
    expect(req.get(2)).toBe(100002n)
    expect(req.get(3)).toBe('666 精彩操作 😀')
    expect(req.get(4)).toBe(0n)
    const contentFormat = req.get(5) as Map<number, unknown>
    expect(contentFormat.get(0)).toBe(-1n)
    expect(contentFormat.get(1)).toBe(4n)
    const bulletFormat = req.get(6) as Map<number, unknown>
    expect(bulletFormat.get(0)).toBe(-1n)
    expect(bulletFormat.get(1)).toBe(4n)
    expect(bulletFormat.get(3)).toBe(1n)
    expect(bulletFormat.get(8)).toBe(-1n)
    expect(req.get(7)).toEqual([])
    expect(req.get(8)).toBe(100003n)
    expect(req.get(9)).toEqual([])
    expect(req.get(11)).toBe(0n)
  })

  it('decodes independent TARS hex fixture vectors with explicit presence tracking', () => {
    const v = fixtures.wireVectorsHex
    expect(decodeHuyaSendFrame(fromHex(v.verifyCookieRspExplicitZero))).toEqual({
      kind: 'verify-cookie',
      validate: 0,
      explicitValidate: true,
    })
    expect(decodeHuyaSendFrame(fromHex(v.verifyCookieRspOmittedDefaultZero))).toEqual({
      kind: 'verify-cookie',
      validate: 0,
      explicitValidate: false,
    })
    expect(decodeHuyaSendFrame(fromHex(v.verifyCookieRspNonZero))).toEqual({
      kind: 'verify-cookie',
      validate: 3,
      explicitValidate: true,
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspExplicitAccepted))).toEqual({
      kind: 'send-message',
      requestId: 1,
      rpcCode: 0,
      status: 0,
      explicitStatus: true,
      hasToast: false,
      toast: '',
      notice: {
        uid: 54321n,
        topSid: 100001n,
        subSid: 100002n,
        presenterUid: 100003n,
        content: '好球',
        messageId: 'msg-synthetic-1',
      },
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspEmptyTRspWithRpcZero))).toEqual({
      kind: 'send-message',
      requestId: 1,
      rpcCode: 0,
      status: 0,
      explicitStatus: false,
      hasToast: false,
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspEmptyTRspWithNonZeroRpc))).toEqual({
      kind: 'send-message',
      requestId: 1,
      rpcCode: -1,
      status: 0,
      explicitStatus: false,
      hasToast: false,
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspExplicitZeroWithNonZeroFramework))).toEqual({
      kind: 'send-message',
      requestId: 1,
      frameworkCode: -7,
      rpcCode: 0,
      status: 0,
      explicitStatus: true,
      hasToast: false,
      toast: '',
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspOmittedStatusWithNoticeAndRpcZero))).toMatchObject({
      kind: 'send-message',
      requestId: 1,
      rpcCode: 0,
      status: 0,
      explicitStatus: false,
      notice: { uid: 54321n, topSid: 100001n, subSid: 100002n, presenterUid: 100003n, content: '好球' },
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspOmittedStatusWithNoticeNoCode))).toEqual({
      kind: 'send-message',
      requestId: 1,
      status: 0,
      explicitStatus: false,
      hasToast: false,
      notice: {
        uid: 54321n,
        topSid: 100001n,
        subSid: 100002n,
        presenterUid: 100003n,
        content: '好球',
        messageId: 'msg-synthetic-1',
      },
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspEmptyTRspNoCode))).toEqual({
      kind: 'send-message',
      requestId: 1,
      status: 0,
      explicitStatus: false,
      hasToast: false,
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspMissingTRspWithRpcZero))).toEqual({
      kind: 'send-message',
      requestId: 1,
      rpcCode: 0,
      explicitStatus: false,
      hasToast: false,
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspBindPhone905))).toMatchObject({
      kind: 'send-message',
      requestId: 1,
      rpcCode: 0,
      status: 905,
      explicitStatus: true,
      hasToast: true,
      toast: '请绑定手机号',
    })
    expect(decodeHuyaSendFrame(fromHex(v.sendMessageRspRateLimited))).toMatchObject({
      kind: 'send-message',
      requestId: 1,
      rpcCode: 0,
      status: 1001,
      explicitStatus: true,
      hasToast: true,
      toast: '发言太频繁',
    })
  })

  it('rejects out-of-range IDs, invalid content, control characters and oversized cookies', () => {
    const base = {
      uid: 123n,
      cookie: 'udb_uid=123; udb_biztoken=fixture',
      topSid: 10n,
      subSid: 20n,
      presenterUid: 30n,
      content: '测试',
      requestId: 1,
    }
    expect(() => encodeHuyaVerifyCookieRequest({ uid: 0n, cookie: base.cookie })).toThrow()
    expect(() => encodeHuyaVerifyCookieRequest({ uid: 1n << 63n, cookie: base.cookie })).toThrow()
    expect(() => encodeHuyaVerifyCookieRequest({ uid: 1n, cookie: '' })).toThrow()
    expect(() => encodeHuyaVerifyCookieRequest({ uid: 1n, cookie: 'a'.repeat(MAX_HUYA_COOKIE_BYTES + 1) })).toThrow()
    expect(() => encodeHuyaVerifyCookieRequest({ uid: 1n, cookie: 'udb_uid=1\r\n' })).toThrow()
    expect(() => encodeHuyaSendMessageRequest({ ...base, content: ' 两侧空格 ' })).toThrow()
    expect(() => encodeHuyaSendMessageRequest({ ...base, content: '长'.repeat(31) })).toThrow()
    expect(() => encodeHuyaSendMessageRequest({ ...base, topSid: 0n })).toThrow()
    expect(() => encodeHuyaSendMessageRequest({ ...base, requestId: 0 })).toThrow()
  })

  it('ignores empty frames and unrelated commands, and fails closed on missing VerifyCookie body or malformed statusMap', () => {
    expect(decodeHuyaSendFrame(new Uint8Array())).toEqual({ kind: 'empty' })

    const missingBodyVerify = new HuyaTarsWriter()
    missingBodyVerify.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP)
    expect(decodeHuyaSendFrame(new Uint8Array(missingBodyVerify.finish()))).toEqual({ kind: 'invalid' })

    const heartbeat = makeWupResponse({ servant: 'onlineui', func: 'OnUserHeartBeat', requestId: 1, rpcCode: 0, includeRsp: false })
    expect(decodeHuyaSendFrame(heartbeat)).toEqual({ kind: 'other', cmd: HUYA_WS_CMD.WUP_RSP })

    const push = new HuyaTarsWriter()
    push.int(0, 7)
    push.bytes(1, Buffer.from([0x00]))
    expect(decodeHuyaSendFrame(new Uint8Array(push.finish()))).toEqual({ kind: 'other', cmd: 7 })

    const badFramework = makeWupResponse({ requestId: 14, rpcCode: 0, status: 0, statusMap: { STATUS_RESULT_CODE: 'not-a-code' } })
    expect(decodeHuyaSendFrame(badFramework)).toEqual({ kind: 'invalid' })
  })

  it('classifies truncated, oversized and malformed frames as invalid without throwing', () => {
    const valid = makeWupResponse({ requestId: 1, rpcCode: 0, status: 0, toast: '' })
    for (let length = 1; length < valid.length; length++) {
      expect(decodeHuyaSendFrame(valid.subarray(0, length))).toEqual({ kind: 'invalid' })
    }
    expect(decodeHuyaSendFrame(new Uint8Array(MAX_HUYA_SEND_FRAME + 1))).toEqual({ kind: 'invalid' })
    const wrongVerifyType = new HuyaTarsWriter()
    const badBody = new HuyaTarsWriter()
    badBody.string(0, 'not-an-int')
    wrongVerifyType.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP)
    wrongVerifyType.bytes(1, badBody.finish())
    expect(decodeHuyaSendFrame(new Uint8Array(wrongVerifyType.finish()))).toEqual({ kind: 'invalid' })

    // int64 wire type (type 3) is rejected for int32 fields, and wrong-typed tNotice is rejected.
    const int64Verify = new HuyaTarsWriter()
    int64Verify.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP)
    int64Verify.bytes(1, Buffer.concat([Buffer.from([0x03]), Buffer.alloc(8)]))
    expect(decodeHuyaSendFrame(new Uint8Array(int64Verify.finish()))).toEqual({ kind: 'invalid' })

    const badNoticeRsp = new HuyaTarsWriter()
    badNoticeRsp.head(0, 10)
    badNoticeRsp.int(0, 0)
    badNoticeRsp.string(1, 'not-a-struct')
    badNoticeRsp.head(0, 11)
    const badMap = new HuyaTarsWriter()
    badMap.head(0, 8)
    badMap.int(0, 1)
    badMap.string(0, 'tRsp')
    badMap.bytes(1, badNoticeRsp.finish())
    const badPacket = new HuyaTarsWriter()
    badPacket.int(1, 3); badPacket.int(2, 0); badPacket.int(3, 0); badPacket.int(4, 9)
    badPacket.string(5, 'liveui'); badPacket.string(6, 'sendMessage'); badPacket.bytes(7, badMap.finish())
    badPacket.int(8, 0); badPacket.head(9, 8); badPacket.int(0, 0); badPacket.head(10, 8); badPacket.int(0, 0)
    const badBodyBuf = badPacket.finish()
    const badLen = Buffer.alloc(4); badLen.writeUInt32BE(badBodyBuf.length + 4)
    const badCmd = new HuyaTarsWriter()
    badCmd.int(0, HUYA_WS_CMD.WUP_RSP); badCmd.bytes(1, Buffer.concat([badLen, badBodyBuf]))
    expect(decodeHuyaSendFrame(new Uint8Array(badCmd.finish()))).toEqual({ kind: 'invalid' })
  })

  it('parses optional SenderInfo.tag 2 sNickName safely, skips non-string tag 2, and rejects truncated tag 2', () => {
    const buildNoticeWithTag2 = (tag2Mode: 'string' | 'int' | 'truncated') => {
      const rsp = new HuyaTarsWriter()
      rsp.head(0, 10)
      rsp.int(0, 0)
      rsp.head(1, 10)
      rsp.head(0, 10)
      rsp.int64(0, 54321n)
      if (tag2Mode === 'string') rsp.string(2, '真实回执昵称')
      else if (tag2Mode === 'int') rsp.int(2, 99)
      else {
        // String1 (type 6) declaring length 20 with only 2 payload bytes -> truncated frame.
        rsp.head(2, 6)
      }
      if (tag2Mode !== 'truncated') {
        rsp.head(0, 11)
        rsp.int64(1, 100001n)
        rsp.int64(2, 100002n)
        rsp.string(3, '好球')
        rsp.string(20, 'msg-nick-1')
        rsp.head(0, 11)
        rsp.head(0, 11)
      }
      const rspBytes = tag2Mode === 'truncated'
        ? Buffer.concat([rsp.finish(), Buffer.from([20, 0x41, 0x42])])
        : rsp.finish()
      const map = new HuyaTarsWriter()
      map.head(0, 8)
      map.int(0, 1)
      map.string(0, 'tRsp')
      map.bytes(1, rspBytes)
      const packet = new HuyaTarsWriter()
      packet.int(1, 3); packet.int(2, 0); packet.int(3, 0); packet.int(4, 15)
      packet.string(5, 'liveui'); packet.string(6, 'sendMessage'); packet.bytes(7, map.finish())
      packet.int(8, 0); packet.head(9, 8); packet.int(0, 0); packet.head(10, 8); packet.int(0, 0)
      const body = packet.finish()
      const len = Buffer.alloc(4)
      len.writeUInt32BE(body.length + 4)
      const cmd = new HuyaTarsWriter()
      cmd.int(0, HUYA_WS_CMD.WUP_RSP)
      cmd.bytes(1, Buffer.concat([len, body]))
      return new Uint8Array(cmd.finish())
    }

    expect(decodeHuyaSendFrame(buildNoticeWithTag2('string'))).toMatchObject({
      kind: 'send-message',
      requestId: 15,
      status: 0,
      notice: {
        uid: 54321n,
        nickname: '真实回执昵称',
        topSid: 100001n,
        subSid: 100002n,
        content: '好球',
        messageId: 'msg-nick-1',
      },
    })
    const skipped = decodeHuyaSendFrame(buildNoticeWithTag2('int'))
    expect(skipped).toMatchObject({
      kind: 'send-message',
      notice: { uid: 54321n, messageId: 'msg-nick-1' },
    })
    expect((skipped as { notice?: { nickname?: string } }).notice?.nickname).toBeUndefined()
    expect(decodeHuyaSendFrame(buildNoticeWithTag2('truncated'))).toEqual({ kind: 'invalid' })

    // Leading UTF-8 BOM (EF BB BF) in tag 20 sMessageId MUST be preserved so validation rejects it instead of collapsing with plain ID.
    const bomRsp = makeWupResponse({
      requestId: 16,
      rpcCode: 0,
      status: 0,
      notice: { uid: 54321n, topSid: 100001n, subSid: 100002n, content: 'BOM测试', messageId: '\ufeffmsg-bom-1' },
    })
    const decodedBom = decodeHuyaSendFrame(bomRsp)
    expect(decodedBom).toMatchObject({
      kind: 'send-message',
      notice: { messageId: '\ufeffmsg-bom-1' },
    })
  })

  it('encodes custom fontColor strictly into BulletFormat tag 0 (leaving ContentFormat at -1) and encodes/decodes badge & fans-sign RPCs', () => {
    const colored = encodeHuyaSendMessageRequest({
      uid: 54321n,
      cookie: 'udb_uid=54321; udb_biztoken=fixture',
      topSid: 100001n,
      subSid: 100002n,
      presenterUid: 100003n,
      content: '彩色弹幕',
      requestId: 7,
      fontColor: 0x66ff99,
    })
    const outer = readFields(colored)
    const wup = outer.get(1) as Uint8Array
    const reqPacket = readFields(wup.subarray(4))
    const sBuffer = readFields(reqPacket.get(7) as Uint8Array)
    const entries = sBuffer.get(0) as Array<[string, Uint8Array]>
    const req = (readFields(entries[0]![1]).get(0) as Map<number, unknown>)
    expect((req.get(5) as Map<number, unknown>).get(0)).toBe(-1n)
    expect((req.get(6) as Map<number, unknown>).get(0)).toBe(BigInt(0x66ff99))

    expect(() => encodeHuyaSendMessageRequest({
      uid: 54321n,
      cookie: 'udb_uid=54321; udb_biztoken=fixture',
      topSid: 100001n,
      subSid: 100002n,
      presenterUid: 100003n,
      content: '非法色',
      requestId: 8,
      fontColor: 0x1000000,
    })).toThrow()

    expect(readFields(encodeHuyaGetBadgeItemRequest({ uid: 54321n, cookie: 'udb_uid=54321; udb_biztoken=x', presenterUid: 100003n, requestId: 11 })).get(0)).toBe(BigInt(HUYA_WS_CMD.WUP_REQ))
    expect(readFields(encodeHuyaQueryBadgeInfoListRequest({ uid: 54321n, cookie: 'udb_uid=54321; udb_biztoken=x', requestId: 12 })).get(0)).toBe(BigInt(HUYA_WS_CMD.WUP_REQ))
    expect(readFields(encodeHuyaGetFansSignRequest({ uid: 54321n, cookie: 'udb_uid=54321; udb_biztoken=x', presenterUid: 100003n, requestId: 13 })).get(0)).toBe(BigInt(HUYA_WS_CMD.WUP_REQ))

    const wrapRsp = (servant: string, func: string, requestId: number, tRsp: Uint8Array) => {
      const map = new HuyaTarsWriter()
      map.head(0, 8); map.int(0, 2)
      const zero = new HuyaTarsWriter(); zero.int(0, 0)
      map.string(0, ''); map.bytes(1, zero.finish())
      map.string(0, 'tRsp'); map.bytes(1, tRsp)
      const packet = new HuyaTarsWriter()
      packet.int(1, 3); packet.int(2, 0); packet.int(3, 0); packet.int(4, requestId)
      packet.string(5, servant); packet.string(6, func); packet.bytes(7, map.finish()); packet.int(8, 0)
      packet.head(9, 8); packet.int(0, 0); packet.head(10, 8); packet.int(0, 0)
      const body = packet.finish()
      const len = Buffer.alloc(4); len.writeUInt32BE(body.length + 4)
      const cmd = new HuyaTarsWriter()
      cmd.int(0, HUYA_WS_CMD.WUP_RSP); cmd.bytes(1, Buffer.concat([len, body]))
      return new Uint8Array(cmd.finish())
    }

    const badgeItemRsp = new HuyaTarsWriter()
    badgeItemRsp.head(0, 10); badgeItemRsp.int64(5, 8801n); badgeItemRsp.head(0, 11)
    expect(decodeHuyaSendFrame(wrapRsp('liveui', 'getBadgeItem', 11, badgeItemRsp.finish()))).toMatchObject({
      kind: 'badge-item', requestId: 11, badgeId: 8801n,
    })

    const badgeListRsp = new HuyaTarsWriter()
    badgeListRsp.head(0, 10)
    badgeListRsp.head(0, 9); badgeListRsp.int(0, 1)
    badgeListRsp.head(0, 10)
    badgeListRsp.int64(1, 8801n)
    badgeListRsp.int(4, 10)
    badgeListRsp.int(12, 0)
    badgeListRsp.head(19, 10); badgeListRsp.int(1, 1); badgeListRsp.int(3, 0); badgeListRsp.head(0, 11)
    badgeListRsp.int(28, 1)
    badgeListRsp.head(0, 11)
    badgeListRsp.int64(1, 8801n)
    badgeListRsp.head(0, 11)
    expect(decodeHuyaSendFrame(wrapRsp('liveui', 'queryBadgeInfoList', 12, badgeListRsp.finish()))).toMatchObject({
      kind: 'badge-info-list',
      requestId: 12,
      usingBadgeId: 8801n,
      badges: [{ badgeId: 8801n, badgeLevel: 10, vFlag: 0, badgeCate: 1, sfFlag: 1, sfVariety: 0 }],
    })

    const fansSignRsp = new HuyaTarsWriter()
    fansSignRsp.head(0, 10)
    fansSignRsp.int(0, 0)
    fansSignRsp.head(2, 10); fansSignRsp.int(0, 5); fansSignRsp.int64(2, 16n); fansSignRsp.head(0, 11)
    fansSignRsp.head(0, 11)
    expect(decodeHuyaSendFrame(wrapRsp('wupui', 'getFansSign', 13, fansSignRsp.finish()))).toMatchObject({
      kind: 'fans-sign', requestId: 13, hasResponse: true, code: 0, pos: 5, signInFlag: 16n,
    })

    // Missing tRsp payload marks hasResponse=false so callers never mistake missing payload for zero privileges.
    const wrapNoRsp = (servant: string, func: string, requestId: number) => {
      const map = new HuyaTarsWriter()
      map.head(0, 8); map.int(0, 1)
      const zero = new HuyaTarsWriter(); zero.int(0, 0)
      map.string(0, ''); map.bytes(1, zero.finish())
      const packet = new HuyaTarsWriter()
      packet.int(1, 3); packet.int(2, 0); packet.int(3, 0); packet.int(4, requestId)
      packet.string(5, servant); packet.string(6, func); packet.bytes(7, map.finish()); packet.int(8, 0)
      packet.head(9, 8); packet.int(0, 0); packet.head(10, 8); packet.int(0, 0)
      const body = packet.finish()
      const len = Buffer.alloc(4); len.writeUInt32BE(body.length + 4)
      const cmd = new HuyaTarsWriter()
      cmd.int(0, HUYA_WS_CMD.WUP_RSP); cmd.bytes(1, Buffer.concat([len, body]))
      return new Uint8Array(cmd.finish())
    }
    expect(decodeHuyaSendFrame(wrapNoRsp('liveui', 'getBadgeItem', 14))).toMatchObject({
      kind: 'badge-item', requestId: 14, hasResponse: false,
    })
  })
})
