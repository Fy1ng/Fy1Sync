import { describe, expect, it } from 'vitest'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  HUYA_WUP_SUBSCRIBE_FUNC,
  HUYA_WUP_SUBSCRIBE_SERVANT,
  HuyaTarsReader,
  HuyaTarsWriter,
  decodeHuyaChatSignalResponse,
  decodeHuyaOnTvPanel,
  decodeHuyaSubscribeListResponse,
  decodeHuyaTokenResponse,
  encodeHuyaChatSignalRequest,
  encodeHuyaOnTvRequest,
  encodeHuyaSubscribeListRequest,
  encodeHuyaTokenRequest,
  huyaOnTvOfficialUrl,
  postHuyaWupBytes,
  readHuyaOnTvPanel,
  requestHuyaChatSignal,
  type HuyaDanmakuRoomIdentity,
} from './wup'

function frameWupPacket(body: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, Buffer.from(body)]))
}

function buildTokenResponse(opts: {
  token?: string
  version?: number
  duplicateTRsp?: boolean
  extraField?: boolean
  trailingByte?: boolean
} = {}): Uint8Array<ArrayBuffer> {
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10)
  if (opts.token !== undefined) rsp.string(0, opts.token)
  if (opts.extraField) rsp.int(5, 12345)
  rsp.head(0, 11)
  if (opts.trailingByte) rsp.int(1, 7)
  const rspBytes = rsp.finish()

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, opts.duplicateTRsp ? 2 : 1)
  payload.string(0, 'tRsp')
  payload.bytes(1, rspBytes)
  if (opts.duplicateTRsp) {
    payload.string(0, 'tRsp')
    payload.bytes(1, rspBytes)
  }

  const packet = new HuyaTarsWriter()
  packet.int(1, opts.version ?? 3)
  packet.int(4, 1)
  packet.string(5, 'liveui')
  packet.string(6, 'getCdnTokenInfoEx')
  packet.bytes(7, payload.finish())
  return frameWupPacket(packet.finish())
}

function buildChatSignalResponse(opts: {
  presenterUid?: bigint
  streamKey?: string
  auth?: string
  ttl?: number
  hostPath?: string
  channel?: string
  subChannel?: string
  statusCode?: number
  servant?: string
  method?: string
} = {}): Uint8Array<ArrayBuffer> {
  const uid = opts.presenterUid ?? 1234567890123n
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10)
  rsp.int64(0, uid)
  rsp.string(1, opts.streamKey ?? `chat-${uid}`)
  rsp.int(2, 2)
  rsp.string(3, opts.auth ?? 'wsSecret=0123456789abcdef0123456789abcdef&wsTime=65f00000')
  rsp.int(4, opts.ttl ?? 600)
  rsp.string(5, opts.hostPath ?? 'chat.cdn.huya.com/huyalive')
  rsp.string(6, opts.channel ?? '100')
  rsp.string(7, opts.subChannel ?? '200')
  rsp.head(0, 11)

  const status = new HuyaTarsWriter()
  status.int(0, opts.statusCode ?? 0)

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 2)
  payload.string(0, '')
  payload.bytes(1, status.finish())
  payload.string(0, 'tRsp')
  payload.bytes(1, rsp.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 1)
  packet.string(5, opts.servant ?? 'mediaui')
  packet.string(6, opts.method ?? 'getP2PStreamInfo')
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  return frameWupPacket(packet.finish())
}

function buildOnTvResponse(opts: {
  state: number
  id?: bigint
  dataId?: bigint
  presenterUid?: bigint
  title?: string
  prize?: string
  mode?: number
  participation?: number
  prices?: number[]
  packCounts?: number[]
  endSec?: bigint
  leftSec?: bigint
  statusCode?: number
  servant?: string
}): Uint8Array<ArrayBuffer> {
  const panel = new HuyaTarsWriter()
  panel.head(0, 10)
  panel.int(0, opts.state)
  if (opts.state !== 0) {
    panel.head(2, 10) // info
    panel.int64(0, opts.id ?? 90001n)

    panel.head(1, 10) // setting
    panel.string(0, opts.title ?? '夺宝 &amp; 抽奖 &lt;1&gt;')
    panel.head(1, 10) // prize struct
    panel.string(0, opts.prize ?? '虎牙周边 &quot;限定&quot;')
    panel.head(0, 11)
    if (opts.prices) {
      panel.head(2, 9) // price list
      panel.int(0, opts.prices.length)
      for (const p of opts.prices) {
        panel.head(0, 10)
        panel.int(1, p)
        panel.head(0, 11)
      }
    }
    panel.int64(3, opts.presenterUid ?? 888001n)
    panel.int(5, opts.mode ?? 0)
    if (opts.packCounts) {
      panel.head(6, 9) // packs list
      panel.int(0, opts.packCounts.length)
      for (const c of opts.packCounts) {
        panel.head(0, 10)
        panel.int(1, c)
        panel.head(0, 11)
      }
    }
    panel.int(7, opts.participation ?? 2)
    panel.head(0, 11) // end setting

    panel.head(2, 10) // data
    panel.int64(0, opts.dataId ?? (opts.id ?? 90001n))
    panel.int64(3, opts.leftSec ?? 120n)
    panel.int64(5, opts.endSec ?? 1_750_000_200n)
    panel.head(0, 11) // end data

    panel.head(0, 11) // end info
  }
  panel.head(0, 11) // end panel

  const status = new HuyaTarsWriter()
  status.int(0, opts.statusCode ?? 0)

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 2)
  payload.string(0, '')
  payload.bytes(1, status.finish())
  payload.string(0, 'tRsp')
  payload.bytes(1, panel.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(4, 1)
  packet.string(5, opts.servant ?? 'revenueui')
  packet.string(6, 'getOnTVPanel')
  packet.bytes(7, payload.finish())
  return frameWupPacket(packet.finish())
}

function buildSubscribeResponse(opts: {
  requestId: number
  returnCode?: number | null
  servant?: string
  func?: string
  statusDesc?: string
  total?: number
  pageSize?: number
  pageIndex?: number
  items?: Array<{
    uid: bigint
    yyid: bigint
    nick: string
    privateHost: string
    avatar: string
    roomId: number
    isLive: number
    gameName: string
    liveDesc: string
    attendeeCount: number
    startTime: number
  }>
}): Uint8Array<ArrayBuffer> {
  const payload = new HuyaTarsWriter()
  const entries: Array<[string, Uint8Array]> = []
  if (opts.returnCode !== null) {
    const ret = new HuyaTarsWriter()
    ret.int(0, opts.returnCode ?? 0)
    entries.push(['', ret.finish()])
  }
  if ((opts.returnCode ?? 0) >= 0 && opts.returnCode !== null) {
    const rsp = new HuyaTarsWriter()
    rsp.head(0, 10)
    rsp.string(0, 'ok')
    const items = opts.items ?? []
    rsp.head(1, 9)
    rsp.int(0, items.length)
    for (const item of items) {
      rsp.head(0, 10)
      rsp.int64(0, item.uid)
      rsp.int64(1, item.yyid)
      rsp.string(2, item.nick)
      rsp.string(3, item.privateHost)
      rsp.string(4, item.avatar)
      rsp.int(5, item.roomId)
      rsp.int(9, item.isLive)
      rsp.string(11, item.gameName)
      rsp.string(12, item.liveDesc)
      rsp.int(14, item.attendeeCount)
      rsp.int(15, item.startTime)
      rsp.string(30, 'ignored-unknown-field')
      rsp.head(0, 11)
    }
    rsp.int(2, opts.total ?? items.length)
    rsp.int(3, opts.pageSize ?? 20)
    rsp.int(4, opts.pageIndex ?? 0)
    rsp.head(0, 11)
    entries.push(['tRsp', rsp.finish()])
  }
  payload.head(0, 8)
  payload.int(0, entries.length)
  for (const [k, v] of entries) {
    payload.string(0, k)
    payload.bytes(1, v)
  }

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, opts.requestId)
  packet.string(5, opts.servant ?? HUYA_WUP_SUBSCRIBE_SERVANT)
  packet.string(6, opts.func ?? HUYA_WUP_SUBSCRIBE_FUNC)
  packet.bytes(7, payload.finish())
  if (opts.statusDesc) {
    packet.head(10, 8)
    packet.int(0, 1)
    packet.string(0, 'STATUS_RESULT_DESC')
    packet.string(1, opts.statusDesc)
  }
  return frameWupPacket(packet.finish())
}

describe('Huya WUP / TarsV3 codec', () => {
  it('round-trips Tars primitive types, big ints, bytes, and skips unknown fields', () => {
    const w = new HuyaTarsWriter()
    w.int(0, 0)
    w.int(1, -120)
    w.int(2, 30_000)
    w.int(3, 1_000_000_000)
    w.int64(4, 9_007_199_254_740_990n)
    w.string(16, '高标签UTF8测试')
    w.bytes(17, new Uint8Array([1, 2, 3, 4]))

    const r = new HuyaTarsReader(w.finish())
    expect(r.head()).toEqual([0, 12])
    expect(r.int(12)).toBe(0n)
    expect(r.head()).toEqual([1, 0])
    expect(r.int(0)).toBe(-120n)
    expect(r.head()).toEqual([2, 1])
    expect(r.int(1)).toBe(30_000n)
    expect(r.head()).toEqual([3, 2])
    expect(r.int(2)).toBe(1_000_000_000n)
    expect(r.head()).toEqual([4, 3])
    expect(r.int(3)).toBe(9_007_199_254_740_990n)
    expect(r.head()).toEqual([16, 6])
    expect(r.string(6)).toBe('高标签UTF8测试')
    expect(r.head()).toEqual([17, 13])
    expect(Array.from(r.bytes(13))).toEqual([1, 2, 3, 4])
    expect(r.done).toBe(true)
  })

  it('encodes liveui.getCdnTokenInfoEx requests and decodes valid/malformed responses', () => {
    const reqBytes = encodeHuyaTokenRequest('123456-stream_1', 'pc_exe&7000000&official')
    expect(reqBytes).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(reqBytes.subarray(0, 4)).readUInt32BE()).toBe(reqBytes.length)

    // Decode our own request header to ensure servant/method/streamName are faithfully encoded
    const reqReader = new HuyaTarsReader(reqBytes.subarray(4))
    let servant = ''
    let method = ''
    while (!reqReader.done) {
      const [tag, type] = reqReader.head()
      if (tag === 5) servant = reqReader.string(type)
      else if (tag === 6) method = reqReader.string(type)
      else reqReader.skip(type)
    }
    expect(servant).toBe('liveui')
    expect(method).toBe('getCdnTokenInfoEx')

    // Invalid request inputs must fail fast
    expect(() => encodeHuyaTokenRequest('bad stream with spaces')).toThrow()
    expect(() => encodeHuyaTokenRequest('valid', 'bad ua!')).toThrow()

    // Valid token response with unknown extra field skipped
    const token = 'wsSecret=abcdef0123456789abcdef0123456789&wsTime=67000000&fm=RFdxOEJjSjNoNkRKdDZUWV8kMF8kMV8kMl8kMw%3D%3D&ctype=tars_mp&fs=bgct'
    expect(decodeHuyaTokenResponse(buildTokenResponse({ token, extraField: true }))).toBe(token)

    // Malformed / adversarial responses must return null
    expect(decodeHuyaTokenResponse(new Uint8Array([0, 0, 0, 10]))).toBeNull()
    expect(decodeHuyaTokenResponse(buildTokenResponse({ token, version: 2 }))).toBeNull()
    expect(decodeHuyaTokenResponse(buildTokenResponse({ token, duplicateTRsp: true }))).toBeNull()
    expect(decodeHuyaTokenResponse(buildTokenResponse({ token, trailingByte: true }))).toBeNull()
    expect(decodeHuyaTokenResponse(buildTokenResponse({ token: 'bad\r\ninjected' }))).toBeNull()
    expect(decodeHuyaTokenResponse(buildTokenResponse({ token: '' }))).toBeNull()
  })

  it('encodes & decodes mediaui.getP2PStreamInfo chat signals and enforces host/TTL guards', async () => {
    const presenterUid = 1234567890123n
    const issuedSec = 0x65f00000
    const now = issuedSec * 1000 + 30_000
    const req = encodeHuyaChatSignalRequest(presenterUid)
    expect(Buffer.from(req.subarray(0, 4)).readUInt32BE()).toBe(req.length)
    expect(() => encodeHuyaChatSignalRequest(0n)).toThrow()

    const validResp = buildChatSignalResponse({ presenterUid, ttl: 600 })
    const decoded = decodeHuyaChatSignalResponse(validResp, presenterUid, now)
    expect(decoded).toEqual({
      url: `https://chat.cdn.huya.com/huyalive/chat-${presenterUid}_100_200_66.slice?wsSecret=0123456789abcdef0123456789abcdef&wsTime=65f00000&baseIndex=0&quickTime=2000`,
      host: 'chat.cdn.huya.com',
      ttlSeconds: 600,
      issuedAt: issuedSec * 1000,
      expiresAt: (issuedSec + 600) * 1000,
      wsTime: '65f00000',
    })

    // Reject expired, future, spoofed host, bad path, presenter mismatch, non-zero status
    expect(decodeHuyaChatSignalResponse(validResp, presenterUid, (issuedSec + 600) * 1000)).toBeNull()
    expect(decodeHuyaChatSignalResponse(validResp, presenterUid, issuedSec * 1000 - 120_000)).toBeNull()
    expect(decodeHuyaChatSignalResponse(buildChatSignalResponse({ hostPath: 'evil-huya.com/huyalive' }), presenterUid, now)).toBeNull()
    expect(decodeHuyaChatSignalResponse(buildChatSignalResponse({ hostPath: 'chat.cdn.huya.com/other' }), presenterUid, now)).toBeNull()
    expect(decodeHuyaChatSignalResponse(buildChatSignalResponse({ presenterUid: 999n }), presenterUid, now)).toBeNull()
    expect(decodeHuyaChatSignalResponse(buildChatSignalResponse({ statusCode: -1 }), presenterUid, now)).toBeNull()

    // Transport helper verifies binary POST + networkPurpose: 'api' + URL pinning
    const seenReqs: PluginNetRequest[] = []
    const signalRes = await requestHuyaChatSignal(
      {
        async request(input) {
          seenReqs.push(input)
          return {
            status: 200,
            ok: true,
            url: 'https://wup.huya.com/',
            headers: {},
            bodyText: '',
            bodyBytes: validResp,
            dispatched: true,
          }
        },
      },
      presenterUid,
      new AbortController().signal,
      { now: () => now },
    )
    expect(signalRes.host).toBe('chat.cdn.huya.com')
    expect(seenReqs[0]).toMatchObject({
      url: 'https://wup.huya.com',
      method: 'POST',
      platform: 'huya',
      networkPurpose: 'api',
      responseType: 'bytes',
      redirect: 'manual',
    })
    expect(seenReqs[0]!.body).toBeInstanceOf(Uint8Array)

    // Redirected URL must be rejected
    await expect(requestHuyaChatSignal(
      {
        async request() {
          return { status: 200, ok: true, url: 'https://evil.example/', headers: {}, bodyText: '', bodyBytes: validResp, dispatched: true }
        },
      },
      presenterUid,
      new AbortController().signal,
      { now: () => now },
    )).rejects.toThrow()
  })

  it('encodes & decodes revenueui.getOnTVPanel across active/ended/none states and modes', async () => {
    const room: HuyaDanmakuRoomIdentity = { room: '660000', presenterUid: 888001n, topSid: 1000n, subSid: 2000n }
    expect(huyaOnTvOfficialUrl('huya:660000')).toBe('https://www.huya.com/660000')
    expect(() => huyaOnTvOfficialUrl('huya:0')).toThrow()
    expect(() => huyaOnTvOfficialUrl('douyu:660000')).toThrow()

    const req = encodeHuyaOnTvRequest(room)
    expect(Buffer.from(req.subarray(0, 4)).readUInt32BE()).toBe(req.length)

    // state 0 -> none
    const noneSnap = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 0 }), room, 5000)
    expect(noneSnap).toEqual({ room: 'huya:660000', status: 'none', activity: null, observedAt: 5000 })

    // state 1 active mode 0 (zero + paid price)
    const active0 = decodeHuyaOnTvPanel(
      buildOnTvResponse({ state: 1, mode: 0, participation: 2, prices: [0, 100], endSec: 1_750_000_200n, leftSec: 120n }),
      room,
      6000,
    )
    expect(active0).toEqual({
      room: 'huya:660000',
      status: 'active',
      observedAt: 6000,
      activity: {
        id: '90001',
        title: '夺宝 & 抽奖 <1>',
        prize: '虎牙周边 "限定"',
        mode: 0,
        conditions: ['需要关注主播', '个人资格和剩余额度未查询'],
        cost: '有无消耗选项和有消耗选项，个人可用额度待官网确认',
        qualification: 'unknown',
        endsAt: 1_750_000_200_000,
        serverNow: 1_750_000_080_000,
      },
    })

    // mode 2 (gift + packs) & mode 6 (虎粮) & mode 8 (game reserve) & mode 10 (PC free)
    const active2 = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, mode: 2, packCounts: [1, 10, 10] }), room, 6001)
    expect(active2.activity?.cost).toBe('需要指定礼物 x1 / x10，费用待官网确认')
    const active6 = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, mode: 6, packCounts: [5] }), room, 6002)
    expect(active6.activity?.cost).toBe('需要虎粮 x5，费用待官网确认')
    const active8 = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, mode: 8 }), room, 6003)
    expect(active8.activity?.conditions).toContain('需要预约游戏，请查看官方入口')
    const active10 = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, mode: 10 }), room, 6004)
    expect(active10.activity?.cost).toBe('官方 PC 限时免费，资格待官网确认')

    // state 2 or leftSec=0 -> ended
    const ended = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 2, leftSec: 10n }), room, 7000)
    expect(ended.status).toBe('ended')
    const zeroLeft = decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, leftSec: 0n }), room, 7001)
    expect(zeroLeft.status).toBe('ended')

    // Reject presenterUid mismatch, id mismatch, non-zero status, wrong servant
    expect(() => decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, presenterUid: 999n }), room, 7000)).toThrow()
    expect(() => decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, id: 10n, dataId: 11n }), room, 7000)).toThrow()
    expect(() => decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, statusCode: 1 }), room, 7000)).toThrow()
    expect(() => decodeHuyaOnTvPanel(buildOnTvResponse({ state: 1, servant: 'wrong' }), room, 7000)).toThrow()

    // readHuyaOnTvPanel posts binary WUP with networkPurpose: 'api'
    const respBytes = buildOnTvResponse({ state: 0 })
    const fetched = await readHuyaOnTvPanel(
      {
        async request(input): Promise<PluginNetResponse> {
          expect(input.networkPurpose).toBe('api')
          expect(input.responseType).toBe('bytes')
          expect(input.body).toBeInstanceOf(Uint8Array)
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: '', bodyBytes: respBytes, dispatched: true }
        },
      },
      room,
      new AbortController().signal,
    )
    expect(fetched).toEqual(respBytes)
  })

  it('encodes & decodes huyauserui.getUserSubscribeToInfoList and handles errors/BOM/status fallback', () => {
    const req = encodeHuyaSubscribeListRequest({
      uid: 21474836499n,
      cookie: 'udb_uid=21474836499; udb_n=tester',
      guid: 'guid-123',
      pageIndex: 0,
      requestId: 42,
    })
    expect(Buffer.from(req.subarray(0, 4)).readUInt32BE()).toBe(req.length)

    // Invalid inputs rejected
    expect(() => encodeHuyaSubscribeListRequest({ uid: 0n, cookie: 'a=1', pageIndex: 0, requestId: 1 })).toThrow()
    expect(() => encodeHuyaSubscribeListRequest({ uid: 1n, cookie: '', pageIndex: 0, requestId: 1 })).toThrow()
    expect(() => encodeHuyaSubscribeListRequest({ uid: 1n, cookie: 'bad\ncookie', pageIndex: 0, requestId: 1 })).toThrow()
    expect(() => encodeHuyaSubscribeListRequest({ uid: 1n, cookie: 'a=1', pageIndex: -1, requestId: 1 })).toThrow()
    expect(() => encodeHuyaSubscribeListRequest({ uid: 1n, cookie: 'a=1', pageIndex: 0, requestId: 0 })).toThrow()

    // Valid multi-item decode
    const respBytes = buildSubscribeResponse({
      requestId: 42,
      total: 2,
      pageSize: 20,
      pageIndex: 0,
      items: [
        {
          uid: 1000000000001n,
          yyid: 2000000000002n,
          nick: '姿态',
          privateHost: 'zitai',
          avatar: 'https://huyaimg.msstatic.com/avatar/1.jpg',
          roomId: 333003,
          isLive: 1,
          gameName: '英雄联盟',
          liveDesc: 'LPL解说中',
          attendeeCount: 98765,
          startTime: 1_750_000_000,
        },
        {
          uid: 1000000000003n,
          yyid: 0n,
          nick: '下播主播',
          privateHost: '',
          avatar: '',
          roomId: 660000,
          isLive: 0,
          gameName: '星秀',
          liveDesc: '休息一天',
          attendeeCount: 0,
          startTime: 0,
        },
      ],
    })
    const decoded = decodeHuyaSubscribeListResponse(respBytes, 42)
    expect(decoded.requestId).toBe(42)
    expect(decoded.returnCode).toBe(0)
    expect(decoded.total).toBe(2)
    expect(decoded.items).toHaveLength(2)
    expect(decoded.items[0]).toEqual({
      uid: '1000000000001',
      yyid: '2000000000002',
      nick: '姿态',
      privateHost: 'zitai',
      avatar: 'https://huyaimg.msstatic.com/avatar/1.jpg',
      roomId: 333003,
      isLive: 1,
      gameName: '英雄联盟',
      liveDesc: 'LPL解说中',
      attendeeCount: 98765,
      startTime: 1_750_000_000,
    })

    // Mismatched requestId, BOM-prefixed servant, truncated packet rejected
    expect(() => decodeHuyaSubscribeListResponse(respBytes, 43)).toThrow()
    expect(() => decodeHuyaSubscribeListResponse(buildSubscribeResponse({ requestId: 42, servant: `\uFEFF${HUYA_WUP_SUBSCRIBE_SERVANT}` }), 42)).toThrow()
    expect(() => decodeHuyaSubscribeListResponse(respBytes.subarray(0, respBytes.length - 3), 42)).toThrow()

    // Negative returnCode returns empty items cleanly
    const authFail = decodeHuyaSubscribeListResponse(buildSubscribeResponse({ requestId: 7, returnCode: -905 }), 7)
    expect(authFail.returnCode).toBe(-905)
    expect(authFail.items).toEqual([])

    // Missing '' return key falls back to STATUS_RESULT_DESC exception code
    const statusFallback = decodeHuyaSubscribeListResponse(
      buildSubscribeResponse({ requestId: 8, returnCode: null, statusDesc: 'tars exception: 905' }),
      8,
    )
    expect(statusFallback.returnCode).toBe(-905)
    expect(statusFallback.items).toEqual([])
  })

  it('postHuyaWupBytes preserves explicit networkPurpose and empty bytes fallback', async () => {
    const res = await postHuyaWupBytes(
      {
        async request(input) {
          expect(input.networkPurpose).toBe('media')
          expect(input.headers?.['Content-Type']).toBe('application/octet-stream')
          return { status: 204, ok: true, url: input.url, headers: {}, bodyText: '', dispatched: true }
        },
      },
      'https://wup.huya.com',
      new Uint8Array([1, 2, 3]),
      { networkPurpose: 'media' },
    )
    expect(res.status).toBe(204)
    expect(res.bytes).toEqual(new Uint8Array(0))
  })
})
