import { describe, expect, it } from 'vitest'
import { HuyaTarsReader } from '../platforms/huyaWup'
import {
  decodeHuyaSubscribeListResponse,
  encodeHuyaSubscribeListRequest,
  HUYA_WUP_FUNC,
  HUYA_WUP_SERVANT,
  MAX_HUYA_SUBSCRIBE_PACKET,
} from './huyaWup'
import { buildHuyaSubscribeResponsePacket } from './huyaWupFixture'

describe('huyaWup subscribe codec', () => {
  it('encodes a length-prefixed TarsV3 request with uid, cookie, guid, pageIndex, and requestId', () => {
    const encoded = encodeHuyaSubscribeListRequest({
      uid: 123456789012n,
      cookie: 'udb_uid=123456789012; udb_biztoken=tok123',
      guid: 'guid-abc',
      pageIndex: 2,
      requestId: 7,
    })
    const declared = Buffer.from(encoded.subarray(0, 4)).readUInt32BE()
    expect(declared).toBe(encoded.length)

    const reader = new HuyaTarsReader(encoded.subarray(4))
    let version = 0n
    let requestId = 0
    let servant = ''
    let func = ''
    let payload: Uint8Array | null = null
    while (!reader.done) {
      const [tag, type] = reader.head()
      if (tag === 1) version = reader.int(type)
      else if (tag === 4) requestId = Number(reader.int(type))
      else if (tag === 5) servant = reader.stringExact(type)
      else if (tag === 6) func = reader.stringExact(type)
      else if (tag === 7) payload = reader.bytes(type)
      else reader.skip(type)
    }
    expect(version).toBe(3n)
    expect(requestId).toBe(7)
    expect(servant).toBe(HUYA_WUP_SERVANT)
    expect(func).toBe(HUYA_WUP_FUNC)
    expect(payload).not.toBeNull()
    expect(Buffer.from(payload!).toString('utf8')).toContain('udb_biztoken=tok123')
    expect(Buffer.from(payload!).toString('utf8')).toContain('guid-abc')
  })

  it('rejects malformed request arguments', () => {
    const valid = { uid: 42n, cookie: 'udb_uid=42; udb_biztoken=t', pageIndex: 0, requestId: 1 }
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, uid: 0n })).toThrow('Invalid Huya subscribe WUP packet')
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, cookie: '' })).toThrow('Invalid Huya subscribe WUP packet')
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, cookie: 'a=1\nb=2' })).toThrow('Invalid Huya subscribe WUP packet')
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, cookie: 'a'.repeat(16_385) })).toThrow('Invalid Huya subscribe WUP packet')
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, pageIndex: -1 })).toThrow('Invalid Huya subscribe WUP packet')
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, requestId: 0 })).toThrow('Invalid Huya subscribe WUP packet')
    expect(() => encodeHuyaSubscribeListRequest({ ...valid, ua: 'bad ua!' })).toThrow('Invalid Huya subscribe WUP packet')
  })

  it('decodes multi-item responses and skips unknown forward-compatible fields', () => {
    const bytes = buildHuyaSubscribeResponsePacket({
      requestId: 3,
      total: 42,
      pageSize: 20,
      pageIndex: 1,
      includeExtraFields: true,
      items: [
        {
          uid: '9001',
          yyid: '8001',
          nick: '测试 &amp; 主播',
          privateHost: 'alias_host',
          avatar: 'https://huyaimg.msstatic.com/avatar/1.png',
          roomId: 660001,
          isLive: 1,
          gameName: '英雄联盟',
          liveDesc: '排位上分',
          attendeeCount: 54321,
          startTime: 1730000000,
        },
        {
          uid: '9002',
          nick: '离线主播',
          privateHost: 'only_alias',
          roomId: 0,
          isLive: 0,
        },
      ],
    })
    const decoded = decodeHuyaSubscribeListResponse(bytes, 3)
    expect(decoded).toMatchObject({
      requestId: 3,
      returnCode: 0,
      total: 42,
      pageSize: 20,
      pageIndex: 1,
    })
    expect(decoded.items).toHaveLength(2)
    expect(decoded.items[0]).toMatchObject({
      roomId: 660001,
      isLive: 1,
      nick: '测试 &amp; 主播',
      gameName: '英雄联盟',
      liveDesc: '排位上分',
      attendeeCount: 54321,
      startTime: 1730000000,
    })
    expect(decoded.items[1]).toMatchObject({ roomId: 0, privateHost: 'only_alias', isLive: 0 })
  })

  it('returns negative business return codes and parses STATUS_RESULT_DESC fallback errors', () => {
    const directNeg = buildHuyaSubscribeResponsePacket({ requestId: 2, returnCode: -905, omitTRsp: true })
    expect(decodeHuyaSubscribeListResponse(directNeg, 2)).toMatchObject({ requestId: 2, returnCode: -905, items: [] })

    const statusOnly = buildHuyaSubscribeResponsePacket({
      requestId: 4,
      returnCode: null,
      omitTRsp: true,
      statusDesc: 'biz exception: 905',
    })
    expect(decodeHuyaSubscribeListResponse(statusOnly, 4)).toMatchObject({ requestId: 4, returnCode: -905, items: [] })
  })

  it('rejects corrupted lengths, mismatched envelope metadata, oversized packets, and missing tRsp', () => {
    const good = buildHuyaSubscribeResponsePacket({ requestId: 5, items: [{ roomId: 100 }] })
    expect(() => decodeHuyaSubscribeListResponse(good, 999)).toThrow('Invalid Huya subscribe WUP packet')

    const badLen = new Uint8Array(good)
    new DataView(badLen.buffer, badLen.byteOffset, 4).setUint32(0, good.length + 10, false)
    expect(() => decodeHuyaSubscribeListResponse(badLen, 5)).toThrow('Invalid Huya subscribe WUP packet')

    expect(() => decodeHuyaSubscribeListResponse(new Uint8Array(MAX_HUYA_SUBSCRIBE_PACKET + 1), 1)).toThrow('Invalid Huya subscribe WUP packet')

    const wrongVersion = buildHuyaSubscribeResponsePacket({ requestId: 5, version: 2 })
    expect(() => decodeHuyaSubscribeListResponse(wrongVersion, 5)).toThrow('Invalid Huya subscribe WUP packet')

    const wrongServant = buildHuyaSubscribeResponsePacket({ requestId: 5, servant: 'otherui' })
    expect(() => decodeHuyaSubscribeListResponse(wrongServant, 5)).toThrow('Invalid Huya subscribe WUP packet')

    const wrongFunc = buildHuyaSubscribeResponsePacket({ requestId: 5, func: 'otherFunc' })
    expect(() => decodeHuyaSubscribeListResponse(wrongFunc, 5)).toThrow('Invalid Huya subscribe WUP packet')

    const missingTRsp = buildHuyaSubscribeResponsePacket({ requestId: 5, returnCode: 0, omitTRsp: true })
    expect(() => decodeHuyaSubscribeListResponse(missingTRsp, 5)).toThrow('Invalid Huya subscribe WUP packet')
  })
})
