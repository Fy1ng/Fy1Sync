import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketAuthGuard,
  PluginNetSocketHandle,
  PluginNetSocketSendWithAuthResult,
  PluginNetStreamHandle,
} from '../../../../packages/plugin-sdk'
import {
  HuyaRoomClient,
  type HuyaEchoMetaEvent,
  type HuyaLiveMessageMeta,
} from './danmakuClient'
import {
  HuyaSliceParser,
  MAX_HUYA_FRAME,
  decodeHuyaFrame,
  decodeHuyaPush,
  encodeHuyaHeartbeat,
  encodeHuyaRegistration,
  parseHuyaDanmakuPage,
  resolveHuyaDanmakuRoom,
  type HuyaChatMessage,
  type HuyaVerifiedIdentity,
  type HuyaViewerSignal,
} from './danmakuProtocol'
import {
  HuyaMessageSender,
  buildHuyaWsCookieHeader,
  type HuyaSendCredentialSnapshot,
} from './danmakuSender'
import {
  HUYA_WS_CMD,
  huyaMessageColor,
  huyaMessageRoom,
  huyaMessageText,
} from './danmakuSendProtocol'
import { parseHuyaSendRoom } from './sendRoomParser'
import { HuyaTarsReader, HuyaTarsWriter, type HuyaOnTvSnapshot } from './wup'

// ---------------------------------------------------------------------------
// Real Binary Tars / Slice Test Builders
// ---------------------------------------------------------------------------

function buildRegRspFrame(code: number, groups: string[]): Uint8Array<ArrayBuffer> {
  const rsp = new HuyaTarsWriter()
  rsp.int(0, code)
  rsp.head(1, 9)
  rsp.int(0, groups.length)
  for (const g of groups) rsp.string(0, g)
  const outer = new HuyaTarsWriter()
  outer.int(0, 17)
  outer.bytes(1, rsp.finish())
  return new Uint8Array(outer.finish())
}

function buildChatBody(opts: {
  uid: bigint
  nick: string
  content: string
  textColor?: number
  bulletColor?: number
  nobleLevel?: number
  rawMessageId?: string
}): Uint8Array<ArrayBuffer> {
  const body = new HuyaTarsWriter()
  body.head(0, 10) // user struct
  body.int64(0, opts.uid)
  body.string(2, opts.nick)
  if (opts.nobleLevel !== undefined) body.int(5, opts.nobleLevel)
  body.head(0, 11)
  body.string(3, opts.content)
  if (opts.textColor !== undefined) {
    body.head(5, 10)
    body.int(0, opts.textColor)
    body.head(0, 11)
  }
  if (opts.bulletColor !== undefined) {
    body.head(6, 10)
    body.int(0, opts.bulletColor)
    body.head(0, 11)
  }
  if (opts.rawMessageId !== undefined) {
    body.string(20, opts.rawMessageId)
  }
  return new Uint8Array(body.finish())
}

function buildPushItem(uri: number, body: Uint8Array, pushId: bigint): Uint8Array<ArrayBuffer> {
  const msg = new HuyaTarsWriter()
  msg.int(1, uri)
  msg.bytes(2, body)
  msg.int64(5, pushId)
  return new Uint8Array(msg.finish())
}

function buildWsPushFrame(uri: number, body: Uint8Array, pushId: bigint): Uint8Array<ArrayBuffer> {
  const outer = new HuyaTarsWriter()
  outer.int(0, 7)
  outer.bytes(1, buildPushItem(uri, body, pushId))
  return new Uint8Array(outer.finish())
}

function buildSlicePacket(uri: number, payload: Uint8Array): Buffer {
  const size = 18 + payload.length
  const head = Buffer.alloc(18)
  head.writeUInt16LE(size, 8)
  head.writeUInt32LE(size - 10, 10)
  head.writeUInt32LE(uri, 14)
  return Buffer.concat([head, Buffer.from(payload)])
}

function buildSliceBlock(opts: {
  ordinal?: number
  count: number
  sequence: number
  codec?: number
  payload: Uint8Array
}): Buffer {
  const head = Buffer.alloc(15)
  head[0] = 0xc8
  head[1] = 0
  head[2] = 3
  head.writeUInt16LE(opts.ordinal ?? 0, 3)
  head.writeUInt16LE(opts.count, 5)
  head.writeUInt32LE(opts.sequence, 7)
  head.writeUInt16LE(opts.codec ?? 48, 11)
  head.writeUInt16LE(opts.payload.length, 13)
  const config = Buffer.alloc(4) // 0 config entries
  return Buffer.concat([head, Buffer.from(opts.payload), config])
}

function buildSliceDataPacket(block: Buffer): Uint8Array {
  return new Uint8Array(buildSlicePacket(514_595, block))
}

function buildRoomHtml(opts: {
  room?: number
  uid?: number
  topSid?: number
  subSid?: number
  isSecret?: number
  matchId?: number
  includePlayerConfig?: boolean
} = {}): string {
  const room = opts.room ?? 660000
  const uid = opts.uid ?? 888001
  const topSid = opts.topSid ?? 10010
  const subSid = opts.subSid ?? 20020
  const roomData: Record<string, unknown> = {
    state: 'ON',
    profileRoom: room,
    uid,
    topSid,
    subSid,
    ...(opts.isSecret !== undefined ? { isSecret: opts.isSecret } : {}),
    ...(opts.matchId !== undefined ? { matchId: opts.matchId } : {}),
  }
  const profileInfo = { uid, nick: '测试主播' }
  const playerCfg = opts.includePlayerConfig === false
    ? ''
    : `var hyPlayerConfig = { stream: ${JSON.stringify({ data: [{ gameLiveInfo: { profileRoom: room, uid, lChannelId: topSid, lSubChannelId: subSid } }] })} };`
  return `<!doctype html><html><head><script>
    var TT_ROOM_DATA = ${JSON.stringify(roomData)};
    var TT_PROFILE_INFO = ${JSON.stringify(profileInfo)};
    ${playerCfg}
  </script></head><body></body></html>`
}

class FakeSocketHandle implements PluginNetSocketHandle {
  readonly socketId = 'fake-socket-1'
  readonly sent: Array<string | Uint8Array> = []
  closed = false
  closeCount = 0
  private readonly openHandlers = new Set<() => void>()
  private readonly msgHandlers = new Set<(data: string | Uint8Array) => void>()
  private readonly errHandlers = new Set<(message: string) => void>()
  private readonly closeHandlers = new Set<(event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void>()

  constructor(
    private readonly onSend?: (data: string | Uint8Array, handle: FakeSocketHandle) => void,
    private readonly onSendWithAuth?: (
      data: string | Uint8Array,
      guard: PluginNetSocketAuthGuard,
      handle: FakeSocketHandle,
    ) => Promise<PluginNetSocketSendWithAuthResult> | PluginNetSocketSendWithAuthResult,
  ) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data)
    this.onSend?.(data, this)
  }

  async sendWithAuth(
    data: string | Uint8Array,
    guard: PluginNetSocketAuthGuard,
  ): Promise<PluginNetSocketSendWithAuthResult> {
    if (this.closed) {
      return { ok: false, code: 'socket-closed', message: '连接已关闭，未发送消息', dispatched: false }
    }
    if (this.onSendWithAuth) {
      return await this.onSendWithAuth(data, guard, this)
    }
    this.send(data)
    return { ok: true, dispatched: true }
  }

  close(code = 1000, reason = ''): void {
    this.closeCount++
    if (this.closed) return
    this.closed = true
    for (const h of [...this.closeHandlers]) h({ code, reason, wasClean: true })
  }

  emitOpen(): void {
    for (const h of [...this.openHandlers]) h()
  }

  emitMessage(data: string | Uint8Array): void {
    for (const h of [...this.msgHandlers]) h(data)
  }

  emitError(message: string): void {
    for (const h of [...this.errHandlers]) h(message)
  }

  onOpen(h: () => void): () => void { this.openHandlers.add(h); return () => this.openHandlers.delete(h) }
  onMessage(h: (d: string | Uint8Array) => void): () => void { this.msgHandlers.add(h); return () => this.msgHandlers.delete(h) }
  onError(h: (m: string) => void): () => void { this.errHandlers.add(h); return () => this.errHandlers.delete(h) }
  onClose(h: (event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void): () => void {
    this.closeHandlers.add(h)
    return () => this.closeHandlers.delete(h)
  }
}

function buildChatSignalWup(presenterUid: bigint, nowMs: number): Uint8Array<ArrayBuffer> {
  const wsTimeHex = Math.floor(nowMs / 1000).toString(16)
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10)
  rsp.int64(0, presenterUid)
  rsp.string(1, `chat-${presenterUid}`)
  rsp.int(2, 2)
  rsp.string(3, `wsSecret=0123456789abcdef0123456789abcdef&wsTime=${wsTimeHex}`)
  rsp.int(4, 600)
  rsp.string(5, 'chat.cdn.huya.com/huyalive')
  rsp.string(6, '100')
  rsp.string(7, '200')
  rsp.head(0, 11)
  const status = new HuyaTarsWriter()
  status.int(0, 0)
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
  packet.string(5, 'mediaui')
  packet.string(6, 'getP2PStreamInfo')
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}

function buildOnTvActiveWup(presenterUid: bigint): Uint8Array<ArrayBuffer> {
  const panel = new HuyaTarsWriter()
  panel.head(0, 10)
  panel.int(0, 1)
  panel.head(2, 10)
  panel.int64(0, 7777n)
  panel.head(1, 10)
  panel.string(0, '虎牙上电视活动')
  panel.head(1, 10)
  panel.string(0, '奖品A')
  panel.head(0, 11)
  panel.int64(3, presenterUid)
  panel.int(5, 0)
  panel.int(7, 0)
  panel.head(0, 11)
  panel.head(2, 10)
  panel.int64(0, 7777n)
  panel.int64(3, 60n)
  panel.int64(5, 1_750_000_200n)
  panel.head(0, 11)
  panel.head(0, 11)
  panel.head(0, 11)

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tRsp')
  payload.bytes(1, panel.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(4, 1)
  packet.string(5, 'revenueui')
  packet.string(6, 'getOnTVPanel')
  packet.bytes(7, payload.finish())
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}

function buildVerifyCookieRspFrame(validate: number): Uint8Array<ArrayBuffer> {
  const body = new HuyaTarsWriter()
  body.int(0, validate)
  const outer = new HuyaTarsWriter()
  outer.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP)
  outer.bytes(1, body.finish())
  return new Uint8Array(outer.finish())
}

function buildWsWupRspFrame(opts: {
  requestId: number
  servant: string
  func: string
  rpcCode?: number
  tRsp?: Uint8Array
}): Uint8Array<ArrayBuffer> {
  const entries: Array<[string, Uint8Array]> = []
  const ret = new HuyaTarsWriter()
  ret.int(0, opts.rpcCode ?? 0)
  entries.push(['', ret.finish()])
  if (opts.tRsp) entries.push(['tRsp', opts.tRsp])

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, entries.length)
  for (const [k, v] of entries) {
    payload.string(0, k)
    payload.bytes(1, v)
  }

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(4, opts.requestId)
  packet.string(5, opts.servant)
  packet.string(6, opts.func)
  packet.bytes(7, payload.finish())
  const wupBody = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(wupBody.length + 4)
  const framedWup = Buffer.concat([len, wupBody])

  const outer = new HuyaTarsWriter()
  outer.int(0, HUYA_WS_CMD.WUP_RSP)
  outer.bytes(1, framedWup)
  return new Uint8Array(outer.finish())
}

function extractWsWupRequestMeta(frame: Uint8Array): { cmd: number; requestId?: number; servant?: string; func?: string } {
  const outer = new HuyaTarsReader(frame)
  let cmd = -1
  let body: Uint8Array | undefined
  while (!outer.done) {
    const [tag, type] = outer.head()
    if (tag === 0) cmd = Number(outer.int(type))
    else if (tag === 1) body = outer.bytes(type)
    else outer.skip(type)
  }
  if (cmd !== HUYA_WS_CMD.WUP_REQ || !body || body.length < 4) return { cmd }
  const pkt = new HuyaTarsReader(body.subarray(4))
  let requestId: number | undefined
  let servant: string | undefined
  let func: string | undefined
  while (!pkt.done) {
    const [tag, type] = pkt.head()
    if (tag === 4) requestId = Number(pkt.int(type))
    else if (tag === 5) servant = pkt.string(type)
    else if (tag === 6) func = pkt.string(type)
    else pkt.skip(type)
  }
  return { cmd, requestId, servant, func }
}

// ---------------------------------------------------------------------------
// 1. Danmaku Protocol & Bounded Slice Parser Tests
// ---------------------------------------------------------------------------

describe('Huya danmakuProtocol & HuyaSliceParser', () => {
  it('parses & resolves numeric and alias danmaku rooms and rejects banned/mismatched rooms', async () => {
    const parsed = parseHuyaDanmakuPage(buildRoomHtml({ room: 660000, uid: 888001, topSid: 11, subSid: 22 }), '660000')
    expect(parsed).toEqual({ room: '660000', presenterUid: 888001n, topSid: 11n, subSid: 22n })
    expect(() => parseHuyaDanmakuPage('<html>房间已被封禁</html>', '660000')).toThrow()

    const resolved = await resolveHuyaDanmakuRoom('lpl', {
      async request(input): Promise<PluginNetResponse> {
        return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildRoomHtml({ room: 660000, uid: 888001 }), dispatched: true }
      },
    })
    expect(resolved.room).toBe('660000')

    // Numeric mismatch must fail
    await expect(resolveHuyaDanmakuRoom('123456', {
      async request(input): Promise<PluginNetResponse> {
        return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildRoomHtml({ room: 660000, uid: 888001 }), dispatched: true }
      },
    })).rejects.toThrow()
  })

  it('decodes WS registration, heartbeat, chat+echoKey, on-tv barrage, gift, viewers, batch isolation, and rejects malformed frames', () => {
    const regBytes = encodeHuyaRegistration({ room: '660000', presenterUid: 888001n, topSid: 1n, subSid: 2n })
    expect(regBytes.length).toBeGreaterThan(10)
    expect(encodeHuyaHeartbeat().length).toBeGreaterThan(10)

    expect(decodeHuyaFrame(buildRegRspFrame(0, ['live:888001', 'chat:888001']), '660000', 1000, { presenterUid: 888001n }).registered).toBe(true)
    expect(decodeHuyaFrame(buildRegRspFrame(1, ['chat:888001']), '660000', 1000, { presenterUid: 888001n }).registrationFailed).toBe(true)

    // Self chat message attaches selfMeta echoKey
    const verified: HuyaVerifiedIdentity = {
      uid: '42000',
      accountEpoch: 3,
      deriveEchoKey: (room, rawId) => `echo:${room}:${String(rawId)}`,
    }
    const chatFrame = buildWsPushFrame(
      1400,
      buildChatBody({
        uid: 42000n,
        nick: '我自己',
        content: '666',
        textColor: 0x66ff99,
        bulletColor: 0xffcc00,
        nobleLevel: 5,
        rawMessageId: 'msg-abc-1',
      }),
      9001n,
    )
    const chatDecoded = decodeHuyaFrame(chatFrame, '660000', 2000, { presenterUid: 888001n, selfIdentity: () => verified })
    expect(chatDecoded.messages).toHaveLength(1)
    expect(chatDecoded.messages[0]).toMatchObject({
      id: 'huya:660000:1400:9001',
      username: '我自己',
      text: '666',
      huyaChat: {
        kind: 'text',
        textColor: 0x66ff99,
        bulletColor: 0xffcc00,
        sender: { nobleLevel: 5 },
      },
    })
    expect(chatDecoded.selfMeta.get(chatDecoded.messages[0]!)).toEqual({
      accountEpoch: 3,
      echoKey: 'echo:660000:msg-abc-1',
    })

    // OnTV barrage (uri 6298) verifies presenterUid on both outer and nested barrage
    const tvBody = new HuyaTarsWriter()
    tvBody.head(1, 10)
    tvBody.string(1, '口令弹幕')
    tvBody.int64(5, 888001n)
    tvBody.head(0, 11)
    tvBody.string(2, '粉丝甲')
    tvBody.int(3, 2)
    tvBody.string(5, '铁粉')
    tvBody.int(6, 12)
    tvBody.int64(9, 888001n)
    const tvOk = decodeHuyaFrame(buildWsPushFrame(6298, tvBody.finish(), 9002n), '660000', 2001, { presenterUid: 888001n })
    expect(tvOk.messages[0]?.huyaChat?.kind).toBe('on-tv-barrage')
    expect(tvOk.messages[0]?.huyaChat?.sender.fansBadge).toEqual({ name: '铁粉', level: 12 })
    const tvMismatch = decodeHuyaFrame(buildWsPushFrame(6298, tvBody.finish(), 9002n), '660000', 2001, { presenterUid: 999999n })
    expect(tvMismatch.messages).toHaveLength(0)

    // Gift (uri 6501) + Viewers (uri 8006) inside batch (cmd 22) alongside 1 malformed sibling entry
    const giftBody = new HuyaTarsWriter()
    giftBody.int(0, 4)
    giftBody.int(2, 10)
    giftBody.string(6, '土豪')
    giftBody.string(20, '虎粮')
    const viewerBody = new HuyaTarsWriter()
    viewerBody.int(0, 123456)

    const batch = new HuyaTarsWriter()
    batch.head(1, 9)
    batch.int(0, 3)
    // Entry 1: valid gift
    batch.head(0, 10)
    batch.int(0, 6501)
    batch.bytes(1, giftBody.finish())
    batch.int64(2, 9003n)
    batch.head(0, 11)
    // Entry 2: malformed uri 1400 body
    batch.head(0, 10)
    batch.int(0, 1400)
    batch.bytes(1, new Uint8Array([0xff, 0xff]))
    batch.int64(2, 9004n)
    batch.head(0, 11)
    // Entry 3: valid viewer signal
    batch.head(0, 10)
    batch.int(0, 8006)
    batch.bytes(1, viewerBody.finish())
    batch.int64(2, 9005n)
    batch.head(0, 11)

    const batchOuter = new HuyaTarsWriter()
    batchOuter.int(0, 22)
    batchOuter.bytes(1, batch.finish())
    const batchRes = decodeHuyaFrame(batchOuter.finish(), '660000', 2002)
    expect(batchRes.batch).toBe(true)
    expect(batchRes.messages).toHaveLength(1)
    expect(batchRes.messages[0]).toMatchObject({ system: true, text: '赠送虎粮 x10', huyaGift: { id: '4', count: 10, name: '虎粮' } })
    expect(batchRes.signals).toEqual([{ platform: 'huya', kind: 'viewers', room: '660000', receivedAt: 2002, count: 123456, messageId: '9005' }])

    // Empty & oversized frames
    expect(decodeHuyaFrame(new Uint8Array(0), '660000', 2003).emptyFrame).toBe(true)
    expect(decodeHuyaFrame(new Uint8Array(MAX_HUYA_FRAME + 1), '660000', 2003).malformed).toBe(true)
  })

  it('reassembles single, merged, and out-of-order fragmented zlib slice blocks and blocks inflate bombs', () => {
    let clock = 1000
    const pushes: Array<{ data: Uint8Array; seq: number }> = []
    const parser = new HuyaSliceParser((data, seq) => pushes.push({ data: Uint8Array.from(data), seq }), () => clock)

    // 1. Padding packet
    parser.feed(buildSlicePacket(1_024_547, new Uint8Array([0, 0])))
    expect(parser.diagnostics.paddingPackets).toBe(1)

    // 2. Single compressed push (count=1)
    const push1 = buildPushItem(1400, buildChatBody({ uid: 1n, nick: 'A', content: 'single' }), 101n)
    parser.feed(buildSliceDataPacket(buildSliceBlock({ count: 1, sequence: 10, payload: deflateSync(push1) })))
    expect(pushes).toHaveLength(1)
    expect(decodeHuyaPush(pushes[0]!.data, '660000', clock).messages[0]?.text).toBe('single')

    // 3. Merged block (count=0) containing 2 records with a sequence gap (10 -> 12)
    const push2 = buildPushItem(1400, buildChatBody({ uid: 2n, nick: 'B', content: 'merged-1' }), 102n)
    const push3 = buildPushItem(1400, buildChatBody({ uid: 3n, nick: 'C', content: 'merged-2' }), 103n)
    const makeRec = (seq: number, p: Uint8Array) => {
      const h = Buffer.alloc(8)
      h.writeUInt32LE(8 + p.length, 0)
      h.writeUInt32LE(seq, 4)
      return Buffer.concat([h, Buffer.from(p)])
    }
    const mergedRaw = Buffer.concat([makeRec(12, push2), makeRec(12, push3)]) // gap from 10->12 (1 gap) + duplicate 12
    parser.feed(buildSliceDataPacket(buildSliceBlock({ count: 0, sequence: 12, payload: deflateSync(mergedRaw) })))
    expect(pushes).toHaveLength(3)
    expect(parser.diagnostics.sequenceGaps).toBe(1)
    expect(parser.diagnostics.sequenceDuplicates).toBe(1)

    // 4. Out-of-order 2-fragment message (ordinal 1 arrives before ordinal 0)
    const push4 = buildPushItem(1400, buildChatBody({ uid: 4n, nick: 'D', content: 'fragmented' }), 104n)
    const compressed4 = deflateSync(push4)
    const mid = Math.floor(compressed4.length / 2)
    parser.feed(buildSliceDataPacket(buildSliceBlock({ ordinal: 1, count: 2, sequence: 13, payload: compressed4.subarray(mid) })))
    expect(parser.diagnostics.pendingFragments).toBe(1)
    parser.feed(buildSliceDataPacket(buildSliceBlock({ ordinal: 0, count: 2, sequence: 13, payload: compressed4.subarray(0, mid) })))
    expect(parser.diagnostics.fragmentMessages).toBe(1)
    expect(parser.diagnostics.pendingFragments).toBe(0)
    expect(decodeHuyaPush(pushes[3]!.data, '660000', clock).messages[0]?.text).toBe('fragmented')

    // 5. Corrupt zlib & >1MB decompression bomb MUST be blocked
    parser.feed(buildSliceDataPacket(buildSliceBlock({ count: 1, sequence: 14, payload: new Uint8Array([0x78, 0x9c, 0xff, 0xff]) })))
    const bomb = deflateSync(Buffer.alloc(1_200_000, 0x41))
    parser.feed(buildSliceDataPacket(buildSliceBlock({ count: 1, sequence: 15, payload: bomb })))
    expect(parser.diagnostics.inflateFailures).toBe(2)

    // 6. Fragment expiration after 5s + reset()
    parser.feed(buildSliceDataPacket(buildSliceBlock({ ordinal: 0, count: 2, sequence: 20, payload: new Uint8Array([1, 2]) })))
    expect(parser.diagnostics.pendingFragments).toBe(1)
    clock += 6_000
    parser.feed(buildSlicePacket(1_024_547, new Uint8Array([0])))
    expect(parser.diagnostics.pendingFragments).toBe(0)
    expect(parser.diagnostics.fragmentFailures).toBeGreaterThanOrEqual(1)
    parser.reset()
    expect(parser.diagnostics.bufferedBytes).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 2. Dual-Path HuyaRoomClient (WS + HTTP Slice + OnTV + Late Echo Meta + Teardown)
// ---------------------------------------------------------------------------

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

describe('HuyaRoomClient dual-path coordination & teardown', () => {
  it('deduplicates WS + HTTP Slice, emits late onMessageMeta, delivers OnTV after connected, caps gifts, and tears down cleanly', async () => {
    let nowMs = 1_750_000_000_000
    let currentEpoch = 5
    const verified: HuyaVerifiedIdentity = {
      uid: '42000',
      accountEpoch: 5,
      deriveEchoKey: (room, rawId) => `hmac:${room}:${String(rawId)}`,
    }

    const receivedMessages: Array<{ msg: HuyaChatMessage; meta?: HuyaLiveMessageMeta }> = []
    const echoMetas: HuyaEchoMetaEvent[] = []
    const signals: HuyaViewerSignal[] = []
    const states: string[] = []
    const onTvSnaps: HuyaOnTvSnapshot[] = []

    let wsSocket: FakeSocketHandle | null = null
    let streamOpened = false
    let streamCancelled = false
    const pendingChunkResolvers: Array<(chunk: Uint8Array | null) => void> = []
    const queuedChunks: Array<Uint8Array | null> = []

    const pushSliceChunk = (chunk: Uint8Array | null) => {
      const resolver = pendingChunkResolvers.shift()
      if (resolver) resolver(chunk)
      else queuedChunks.push(chunk)
    }

    const fakeStream: PluginNetStreamHandle = {
      streamId: 'fake-slice-stream-1',
      status: 200,
      ok: true,
      url: 'https://chat.cdn.huya.com/huyalive/chat-888001_100_200_66.slice',
      headers: {},
      async readChunk() {
        if (queuedChunks.length > 0) return queuedChunks.shift()!
        return new Promise(resolve => pendingChunkResolvers.push(resolve))
      },
      close() {
        streamCancelled = true
        while (pendingChunkResolvers.length > 0) pendingChunkResolvers.shift()!(null)
      },
    }

    const roomClient = new HuyaRoomClient(
      '660000',
      {
        onMessage: (msg, meta) => receivedMessages.push({ msg, meta }),
        onMessageMeta: (meta) => echoMetas.push(meta),
        onSignal: (sig) => signals.push(sig),
        onState: (st) => states.push(st),
      },
      {
        now: () => nowMs,
        selfIdentity: () => verified,
        currentAccountEpoch: () => currentEpoch,
        onTv: {
          onSnapshot: (snap) => onTvSnaps.push(snap),
        },
        net: {
          async request(input): Promise<PluginNetResponse> {
            if (input.url === 'https://www.huya.com/660000') {
              return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildRoomHtml({ room: 660000, uid: 888001 }), dispatched: true }
            }
            if (input.url === 'https://wup.huya.com') {
              const reqBuf = Buffer.from(input.body as Uint8Array)
              const bodyStr = reqBuf.toString('utf8')
              if (bodyStr.includes('getP2PStreamInfo')) {
                return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildChatSignalWup(888001n, nowMs), dispatched: true }
              }
              if (bodyStr.includes('getOnTVPanel')) {
                return { status: 200, ok: true, url: 'https://wup.huya.com/', headers: {}, bodyText: '', bodyBytes: buildOnTvActiveWup(888001n), dispatched: true }
              }
            }
            throw new Error(`Unexpected request: ${input.url}`)
          },
          async openSocket() {
            wsSocket = new FakeSocketHandle((_data, h) => {
              // Auto-ack registration when client sends cmd 16
              setTimeout(() => h.emitMessage(buildRegRspFrame(0, ['live:888001', 'chat:888001'])), 0)
            })
            setTimeout(() => wsSocket!.emitOpen(), 0)
            return wsSocket
          },
          async openStream() {
            streamOpened = true
            return fakeStream
          },
        },
      },
    )

    roomClient.connect()
    // Deterministic condition wait: room resolved, WS connected, Slice stream opened, and active OnTV snapshot emitted
    await waitUntil(() =>
      states.includes('connected')
      && streamOpened
      && onTvSnaps.some(s => s.status === 'active' && s.room === 'huya:660000' && s.activity?.id === '7777'),
    )

    expect(states).toContain('connected')
    expect(onTvSnaps.some(s => s.status === 'active' && s.room === 'huya:660000' && s.activity?.id === '7777')).toBe(true)

    // 1. WS delivers self chat WITHOUT rawMessageId first -> liveMeta has deliveryToken + accountEpoch, no echoKey yet
    wsSocket!.emitMessage(buildWsPushFrame(
      1400,
      buildChatBody({ uid: 42000n, nick: '我自己', content: '测试回声' }),
      70001n,
    ))
    expect(receivedMessages).toHaveLength(1)
    expect(receivedMessages[0]!.meta).toEqual({ deliveryToken: 1, accountEpoch: 5 })

    // 2. HTTP Slice delivers the SAME pushId (70001) WITH rawMessageId -> deduplicated (no duplicate onMessage!),
    //    and triggers late `onMessageMeta` enrichment with matching deliveryToken!
    const sliceDup = buildPushItem(
      1400,
      buildChatBody({ uid: 42000n, nick: '我自己', content: '测试回声', rawMessageId: 'raw-id-70001' }),
      70001n,
    )
    pushSliceChunk(buildSliceDataPacket(buildSliceBlock({ count: 1, sequence: 1, payload: deflateSync(sliceDup) })))
    await waitUntil(() => echoMetas.length === 1)
    expect(receivedMessages).toHaveLength(1)
    expect(echoMetas).toEqual([{
      room: '660000',
      deliveryToken: 1,
      accountEpoch: 5,
      echoKey: 'hmac:660000:raw-id-70001',
    }])

    // 3. Epoch mismatch strips late echoKey
    wsSocket!.emitMessage(buildWsPushFrame(
      1400,
      buildChatBody({ uid: 42000n, nick: '我自己', content: '切号前' }),
      70002n,
    ))
    currentEpoch = 6 // account changed!
    const sliceStale = buildPushItem(
      1400,
      buildChatBody({ uid: 42000n, nick: '我自己', content: '切号前', rawMessageId: 'raw-id-70002' }),
      70002n,
    )
    pushSliceChunk(buildSliceDataPacket(buildSliceBlock({ count: 1, sequence: 2, payload: deflateSync(sliceStale) })))
    await waitUntil(() => roomClient.diagnostics.sources.slice.chats === 2)
    expect(echoMetas).toHaveLength(1) // no stale enrichment!

    // 4. Gift rate limit caps at 12 per second
    for (let i = 1; i <= 16; i++) {
      const g = new HuyaTarsWriter()
      g.int(0, 4)
      g.int(2, 1)
      g.string(6, 'U')
      g.string(20, '虎粮')
      wsSocket!.emitMessage(buildWsPushFrame(6501, g.finish(), BigInt(80000 + i)))
    }
    const giftsDelivered = receivedMessages.filter(r => r.msg.system)
    expect(giftsDelivered).toHaveLength(12)

    // 5. Clean teardown closes WS socket and cancels in-flight HTTP slice stream!
    roomClient.close()
    expect(wsSocket!.closed).toBe(true)
    expect(streamCancelled).toBe(true)
    expect(states[states.length - 1]).toBe('closed')
  })
})

// ---------------------------------------------------------------------------
// 3. Send Room Parser & HuyaMessageSender (State, Colors, Send, Guards)
// ---------------------------------------------------------------------------

describe('Huya sendRoomParser & HuyaMessageSender', () => {
  it('validates room HTML with parse5 and rejects locked or mismatched channels', () => {
    const ok = parseHuyaSendRoom(buildRoomHtml({ room: 660000, uid: 888001, topSid: 10010, subSid: 20020 }), '660000')
    expect(ok).toEqual({
      ok: true,
      room: {
        room: '660000',
        presenterUid: 888001n,
        topSid: 10010n,
        subSid: 20020n,
        isSecret: false,
      },
    })

    expect(parseHuyaSendRoom(buildRoomHtml({ isSecret: 1 }), '660000')).toEqual({ ok: false, code: 'huya-room-locked' })
    expect(parseHuyaSendRoom(buildRoomHtml({ room: 999999 }), '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })
    expect(parseHuyaSendRoom(
      `<!doctype html><html><script>var TT_ROOM_DATA = {"profileRoom":660000,"uid":888001,"topSid":10010,"subSid":20020}; var hyPlayerConfig = { stream: ${JSON.stringify({ data: [{ gameLiveInfo: { uid: 888001, lChannelId: 99999, lSubChannelId: 20020 } }] })} };</script></html>`,
      '660000',
    )).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })

    expect(huyaMessageText('  你好虎牙  ')).toBe('你好虎牙')
    expect(huyaMessageText('')).toBeNull()
    expect(huyaMessageText('a'.repeat(31))).toBeNull()
    expect(huyaMessageRoom('huya:660000')).toBe(true)
    expect(huyaMessageRoom('660000')).toBe(false)
    expect(huyaMessageColor(0x66ff99)).toBe(0x66ff99)
    expect(huyaMessageColor(-2)).toBeNull()
    expect(buildHuyaWsCookieHeader('udb_uid=123; udb_biztoken=abc; tracking=dropme')).toBe('udb_uid=123; udb_biztoken=abc')
  })

  it('verifies auth state, blocks scopeUntrusted, fetches normal/match color palettes, sends danmaku with echoKey & cooldown, and handles rejections', async () => {
    let nowMs = 1_750_000_000_000
    let credSnapshot: HuyaSendCredentialSnapshot = {
      checkLoginHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN',
      sendHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN; guid=g1',
      hasCheckAuth: true,
      hasSendAuth: true,
      scopeTrusted: true,
      cookieUid: '42000',
      expiresAtMs: nowMs + 3_600_000,
      credentialRevision: 1,
      fileRevision: 1,
      savedIdentity: { username: '虎牙老铁', uid: '42000', nicknameVerified: true },
    }
    let verifyValidate = 0
    let sendStatus = 0
    let sendToast: string | undefined
    let roomIsMatch = false
    let wsCreatedCount = 0

    const sender = new HuyaMessageSender({
      now: () => nowMs,
      disablePublicProfileLookup: true,
      auth: {
        async getStatus() {
          return {
            platform: 'huya',
            loggedIn: credSnapshot.hasCheckAuth,
            busy: false,
            revision: `r${credSnapshot.credentialRevision}`,
            scopeUntrusted: !credSnapshot.scopeTrusted,
          }
        },
        async getCookieHeader() { return credSnapshot.checkLoginHeader },
        async getPlatformCredentials() { return credSnapshot as never },
      },
      net: {
        async request(input: PluginNetRequest): Promise<PluginNetResponse> {
          if (input.url.includes('do=checkLogin')) {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }),
              dispatched: true,
            }
          }
          if (input.url === 'https://www.huya.com/660000') {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: buildRoomHtml({ room: 660000, uid: 888001, topSid: 10010, subSid: 20020, ...(roomIsMatch ? { matchId: 505 } : {}) }),
              dispatched: true,
            }
          }
          if (input.url.includes('queryTeamMedalConfig')) {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: JSON.stringify(
                roomIsMatch
                  ? { status: 200, data: { matchId: 505, colourLevelInfo: { [String(0x00aaff)]: 1, [String(0xff3366)]: 10 } } }
                  : { status: 200, data: null },
              ),
              dispatched: true,
            }
          }
          if (input.url.includes('queryUserTeamMedalList')) {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: JSON.stringify({
                status: 200,
                data: {
                  list: [{ iTeamId: 1, iLevel: 5 }],
                },
              }),
              dispatched: true,
            }
          }
          throw new Error(`Unexpected sender HTTP request: ${input.url}`)
        },
        async openSocket() {
          wsCreatedCount++
          const handle = new FakeSocketHandle((raw, h) => {
            const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(0)
            const meta = extractWsWupRequestMeta(bytes)
            if (meta.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
              setTimeout(() => h.emitMessage(buildVerifyCookieRspFrame(verifyValidate)), 0)
              return
            }
            if (meta.cmd === HUYA_WS_CMD.WUP_REQ && meta.requestId !== undefined) {
              if (meta.func === 'getBadgeItem') {
                const rsp = new HuyaTarsWriter()
                rsp.head(0, 10); rsp.int64(5, 777n); rsp.head(0, 11)
                setTimeout(() => h.emitMessage(buildWsWupRspFrame({ requestId: meta.requestId!, servant: 'liveui', func: 'getBadgeItem', tRsp: rsp.finish() })), 0)
              } else if (meta.func === 'queryBadgeInfoList') {
                const rsp = new HuyaTarsWriter()
                rsp.head(0, 10)
                rsp.head(0, 9); rsp.int(0, 1)
                rsp.head(0, 10)
                rsp.int64(1, 777n) // badgeId
                rsp.int(4, 6) // badgeLevel = 6 (unlocks level 1, 3, 6)
                rsp.int(12, 1) // vFlag
                rsp.head(19, 10); rsp.int(1, 1); rsp.int(3, 0); rsp.head(0, 11) // superfans
                rsp.head(0, 11)
                rsp.int64(1, 777n)
                rsp.head(0, 11)
                setTimeout(() => h.emitMessage(buildWsWupRspFrame({ requestId: meta.requestId!, servant: 'liveui', func: 'queryBadgeInfoList', tRsp: rsp.finish() })), 0)
              } else if (meta.func === 'getFansSign') {
                const rsp = new HuyaTarsWriter()
                rsp.head(0, 10)
                rsp.int(0, 0)
                rsp.head(2, 10)
                rsp.int(0, 3) // pos = 3
                rsp.int64(2, 1n << 2n) // bit (pos-1) set -> signed today!
                rsp.head(0, 11)
                rsp.head(0, 11)
                setTimeout(() => h.emitMessage(buildWsWupRspFrame({ requestId: meta.requestId!, servant: 'wupui', func: 'getFansSign', tRsp: rsp.finish() })), 0)
              } else if (meta.func === 'sendMessage') {
                const rsp = new HuyaTarsWriter()
                rsp.head(0, 10)
                rsp.int(0, sendStatus)
                if (sendStatus === 0) {
                  rsp.head(1, 10)
                  rsp.head(0, 10); rsp.int64(0, 42000n); rsp.string(2, '虎牙老铁'); rsp.head(0, 11)
                  rsp.int64(1, 10010n)
                  rsp.int64(2, 20020n)
                  rsp.string(3, '加油BLG')
                  rsp.int64(11, 888001n)
                  rsp.string(20, 'receipt-msg-001')
                  rsp.head(0, 11)
                }
                if (sendToast) rsp.string(2, sendToast)
                rsp.head(0, 11)
                setTimeout(() => h.emitMessage(buildWsWupRspFrame({ requestId: meta.requestId!, servant: 'liveui', func: 'sendMessage', tRsp: rsp.finish() })), 0)
              }
            }
          })
          setTimeout(() => handle.emitOpen(), 0)
          return handle
        },
      },
    })

    // 1. State check -> authenticated & ready
    const st = await sender.state(undefined, true)
    expect(st).toMatchObject({ loggedIn: true, canSend: true, uid: '42000', nickname: '虎牙老铁', accountEpoch: 1 })
    expect(sender.verifiedIdentity()?.uid).toBe('42000')

    // 2. Normal room color palette unlocks level<=6 + signin + superfans, keeps level 10+ locked
    const normalPalette = await sender.getDanmakuColors('huya:660000', undefined, true)
    expect(normalPalette.verified).toBe(true)
    expect(normalPalette.options.find(o => o.value === 0x22cece)?.unlocked).toBe(true) // lv 6
    expect(normalPalette.options.find(o => o.value === 0xff706e)?.unlocked).toBe(false) // lv 10
    expect(normalPalette.options.find(o => o.value === 0x85c4ff)?.unlocked).toBe(true) // signin
    expect(normalPalette.options.find(o => o.value === 0xff6699)?.unlocked).toBe(true) // superfans

    // 3. Locked color rejected BEFORE WS send
    const wsBeforeLocked = wsCreatedCount
    const lockedRes = await sender.send({
      room: 'huya:660000',
      text: '加油BLG',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
      color: 0xff706e,
    })
    expect(lockedRes.status).toBe('failed')
    expect(wsCreatedCount).toBe(wsBeforeLocked)

    // 4. Happy send with unlocked color returns accepted + matching HMAC echoKey
    const sentRes = await sender.send({
      room: 'huya:660000',
      text: '加油BLG',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
      color: 0x22cece,
    })
    expect(sentRes.status).toBe('accepted')
    expect(sentRes.echoKey).toBeTruthy()
    expect(sentRes.echoKey).toBe(sender.verifiedIdentity()!.deriveEchoKey('660000', 'receipt-msg-001'))

    // 5. Cooldown enforces wait immediately after send
    const cooldownRes = await sender.send({
      room: 'huya:660000',
      text: '第二条',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
    })
    expect(cooldownRes.status).toBe('waiting-user')
    expect(cooldownRes.nextAllowedAt).toBeGreaterThan(nowMs)

    // 6. Status 905 -> bind-phone-required
    nowMs += 10_000
    sendStatus = 905
    sendToast = '请先绑定手机号'
    const bindPhone = await sender.send({
      room: 'huya:660000',
      text: '加油BLG',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
    })
    expect(bindPhone).toMatchObject({ status: 'waiting-user', diagnostic: { reason: 'bind-phone-required' } })

    // 6b. Rate-limit toast extends cooldown by 15s
    nowMs += 10_000
    sendStatus = 1
    sendToast = '发言过于频繁，请稍后再试'
    const rateLimited = await sender.send({
      room: 'huya:660000',
      text: '加油BLG',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
    })
    expect(rateLimited).toMatchObject({ status: 'waiting-user', diagnostic: { reason: 'rate-limited' } })
    expect(rateLimited.nextAllowedAt).toBeGreaterThanOrEqual(nowMs + 15_000)

    // 7. Match room palette fetches match.huya.com team medal API
    roomIsMatch = true
    const matchPalette = await sender.getDanmakuColors('huya:660000', undefined, true)
    expect(matchPalette.verified).toBe(true)
    expect(matchPalette.options.find(o => o.value === 0x00aaff)?.unlocked).toBe(true)
    expect(matchPalette.options.find(o => o.value === 0xff3366)?.unlocked).toBe(false)
    roomIsMatch = false

    // 8. verify-cookie failure revokes local verified session WITHOUT locally incrementing public accountEpoch,
    //    allowing a subsequent valid send to recover cleanly without re-login!
    nowMs += 20_000
    sendStatus = 0
    sendToast = undefined
    verifyValidate = -1
    const revoked = await sender.send({
      room: 'huya:660000',
      text: '加油BLG',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
    })
    expect(revoked).toMatchObject({ status: 'waiting-user', diagnostic: { reason: 'verify-cookie-failed' } })
    expect(revoked.accountEpoch).toBe(st.accountEpoch)
    expect(sender.verifiedIdentity()).toBeNull()

    // Immediate recovery once verify succeeds again (no re-login required, epoch stays aligned with Main)
    verifyValidate = 0
    nowMs += 10_000
    const recovered = await sender.send({
      room: 'huya:660000',
      text: '加油BLG',
      expectedUid: '42000',
      expectedEpoch: st.accountEpoch,
    })
    expect(recovered).toMatchObject({ status: 'accepted', accountEpoch: st.accountEpoch })
    expect(recovered.echoKey).toBeTruthy()

    // 9. Untrusted cookie scope -> loggedIn: true, canSend: false
    credSnapshot = { ...credSnapshot, scopeTrusted: false, credentialRevision: 2 }
    sender.invalidate()
    const untrustedState = await sender.state(undefined, true)
    expect(untrustedState).toMatchObject({ loggedIn: true, canSend: false })

    sender.dispose()
  })

  it('aborts in-flight send before writing chat frame when login starts, logs out, or credentialRevision changes during verify wait without consuming cooldown', async () => {
    const runScenario = async (mode: 'login-start' | 'logout' | 'cred-revision') => {
      const nowMs = 1_750_000_000_000
      let loggedIn = true
      let busy = false
      let statusRev = 'r1'
      let authEpoch = 3
      let credSnapshot: HuyaSendCredentialSnapshot = {
        checkLoginHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN',
        sendHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN; guid=g1',
        hasCheckAuth: true,
        hasSendAuth: true,
        scopeTrusted: true,
        cookieUid: '42000',
        expiresAtMs: nowMs + 3_600_000,
        credentialRevision: 10,
        fileRevision: 1,
      }
      let sendFramesWritten = 0
      let releaseVerify: (() => void) | null = null
      let activeSocket: FakeSocketHandle | null = null
      const sendTrace: string[] = []
      let trackingSend = false

      const sender = new HuyaMessageSender({
        now: () => nowMs,
        disablePublicProfileLookup: true,
        auth: {
          async getStatus() {
            return { platform: 'huya', loggedIn, busy, revision: statusRev, accountEpoch: authEpoch }
          },
          async getCookieHeader() { return credSnapshot.checkLoginHeader },
          async getPlatformCredentials(_p, scope) {
            expect(scope === 'send' || scope === 'check').toBe(true)
            if (trackingSend) sendTrace.push(`cred:${scope}`)
            return credSnapshot as never
          },
        },
        net: {
          async request(input): Promise<PluginNetResponse> {
            if (input.url.includes('do=checkLogin')) {
              if (trackingSend) sendTrace.push('checkLogin')
              return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }), dispatched: true }
            }
            if (input.url === 'https://www.huya.com/660000') {
              if (trackingSend) sendTrace.push('roomFetch')
              return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildRoomHtml({ room: 660000, uid: 888001, topSid: 10010, subSid: 20020 }), dispatched: true }
            }
            throw new Error(`Unexpected request: ${input.url}`)
          },
          async openSocket() {
            const handle = new FakeSocketHandle((raw, h) => {
              const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(0)
              const meta = extractWsWupRequestMeta(bytes)
              if (meta.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
                releaseVerify = () => h.emitMessage(buildVerifyCookieRspFrame(0))
              } else if (meta.cmd === HUYA_WS_CMD.WUP_REQ && meta.func === 'sendMessage') {
                sendFramesWritten++
              }
            })
            activeSocket = handle
            setImmediate(() => handle.emitOpen())
            return handle
          },
        },
      })

      const st = await sender.state(undefined, true)
      expect(st).toMatchObject({ loggedIn: true, canSend: true, accountEpoch: 3 })

      trackingSend = true
      const sendPromise = sender.send({
        room: 'huya:660000',
        text: '竞态弹幕',
        expectedUid: '42000',
        expectedEpoch: 3,
      })

      // Wait deterministically until WS verify-cookie frame has been transmitted
      await waitUntil(() => releaseVerify !== null)
      // Least-privilege ordering: check-scope credential -> checkLogin -> roomFetch -> send-scope credential
      expect(sendTrace.slice(0, 4)).toEqual(['cred:check', 'checkLogin', 'roomFetch', 'cred:send'])

      if (mode === 'login-start') {
        busy = true
        authEpoch = 4
        sender.invalidate({ busy: true, accountEpoch: 4 })
      } else if (mode === 'logout') {
        // Deliberately do NOT call sender.invalidate() to prove pre-write getStatus re-check catches logout!
        loggedIn = false
        statusRev = 'r2'
      } else {
        // Deliberately do NOT call sender.invalidate() to prove pre-write getPlatformCredentials re-check catches revision bump!
        credSnapshot = { ...credSnapshot, credentialRevision: 11 }
      }

      // Release delayed verify-cookie ok frame
      releaseVerify!()

      const outcome = await sendPromise
      expect(outcome.status).toBe('failed')
      expect(sendFramesWritten).toBe(0)
      expect(outcome.nextAllowedAt).toBeNull()
      expect(activeSocket!.closed).toBe(true)
      sender.dispose()
    }

    await runScenario('login-start')
    await runScenario('logout')
    await runScenario('cred-revision')
  })

  it('never requests send-scope credentials when room validation fails or login is busy', async () => {
    const nowMs = 1_750_000_000_000
    let busy = false
    const credSnapshot: HuyaSendCredentialSnapshot = {
      checkLoginHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN',
      sendHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN; guid=g1',
      hasCheckAuth: true,
      hasSendAuth: true,
      scopeTrusted: true,
      cookieUid: '42000',
      expiresAtMs: nowMs + 3_600_000,
      credentialRevision: 1,
      fileRevision: 1,
    }
    const scopesDuringSend: Array<string | undefined> = []
    let trackingSend = false

    const sender = new HuyaMessageSender({
      now: () => nowMs,
      disablePublicProfileLookup: true,
      auth: {
        async getStatus() {
          return { platform: 'huya', loggedIn: true, busy, revision: 'r1', accountEpoch: 5 }
        },
        async getCookieHeader() { return credSnapshot.checkLoginHeader },
        async getPlatformCredentials(_p, scope) {
          if (trackingSend) scopesDuringSend.push(scope)
          return scope === 'check'
            ? { ...credSnapshot, sendHeader: '', hasSendAuth: false, scopeTrusted: false } as never
            : credSnapshot as never
        },
      },
      net: {
        async request(input): Promise<PluginNetResponse> {
          if (input.url.includes('do=checkLogin')) {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }), dispatched: true }
          }
          if (input.url === 'https://www.huya.com/660000') {
            // Invalid room page missing topSid/subSid -> parseHuyaSendRoom fails before send-scope read!
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: '<html><body>invalid room</body></html>', dispatched: true }
          }
          throw new Error(`Unexpected request: ${input.url}`)
        },
        async openSocket() {
          throw new Error('openSocket must not be called when room validation fails')
        },
      },
    })

    const st = await sender.state(undefined, true)
    expect(st).toMatchObject({ loggedIn: true, canSend: true, accountEpoch: 5 })

    // 1. Invalid room page -> requests `'check'` once, NEVER requests `'send'`.
    trackingSend = true
    const badRoomOutcome = await sender.send({
      room: 'huya:660000',
      text: '不会读取发送凭据',
      expectedUid: '42000',
      expectedEpoch: 5,
    })
    expect(badRoomOutcome.status).toBe('failed')
    expect(scopesDuringSend).toEqual(['check'])

    // 2. Busy login state -> fails fast with `'waiting-user'` and ZERO credential reads (`0` `'send'` reads).
    scopesDuringSend.length = 0
    busy = true
    const busyOutcome = await sender.send({
      room: 'huya:660000',
      text: '忙碌状态不读发送凭据',
      expectedUid: '42000',
      expectedEpoch: 5,
    })
    expect(busyOutcome.status).toBe('waiting-user')
    expect(scopesDuringSend).toEqual([])

    sender.dispose()
  })

  it('closes late-resolving openSocket handles strictly once with zero frames sent on cancelled color query and send', async () => {
    const nowMs = 1_750_000_000_000
    const credSnapshot: HuyaSendCredentialSnapshot = {
      checkLoginHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN',
      sendHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN; guid=g1',
      hasCheckAuth: true,
      hasSendAuth: true,
      scopeTrusted: true,
      cookieUid: '42000',
      expiresAtMs: nowMs + 3_600_000,
      credentialRevision: 1,
      fileRevision: 1,
    }

    let pendingResolveSocket: ((handle: PluginNetSocketHandle) => void) | null = null
    const sender = new HuyaMessageSender({
      now: () => nowMs,
      disablePublicProfileLookup: true,
      auth: {
        async getStatus() {
          return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1', accountEpoch: 2 }
        },
        async getCookieHeader() { return credSnapshot.checkLoginHeader },
        async getPlatformCredentials() { return credSnapshot as never },
      },
      net: {
        async request(input): Promise<PluginNetResponse> {
          if (input.url.includes('do=checkLogin')) {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }), dispatched: true }
          }
          if (input.url === 'https://www.huya.com/660000') {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildRoomHtml({ room: 660000, uid: 888001, topSid: 10010, subSid: 20020 }), dispatched: true }
          }
          if (input.url.includes('queryTeamMedalConfig')) {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify({ status: 200, data: null }), dispatched: true }
          }
          throw new Error(`Unexpected request: ${input.url}`)
        },
        openSocket() {
          return new Promise<PluginNetSocketHandle>((resolve) => {
            pendingResolveSocket = resolve
          })
        },
      },
    })

    // (a) Cancel color query while openSocket is pending
    const colorAbort = new AbortController()
    const colorPromise = sender.getDanmakuColors('huya:660000', colorAbort.signal, true)
    await waitUntil(() => pendingResolveSocket !== null)
    const resolveColorSocket = pendingResolveSocket!
    pendingResolveSocket = null
    colorAbort.abort()
    const colorPalette = await colorPromise
    expect(colorPalette.verified).toBe(false)

    const lateColorHandle = new FakeSocketHandle()
    resolveColorSocket(lateColorHandle)
    await waitUntil(() => lateColorHandle.closeCount === 1)
    expect(lateColorHandle.closeCount).toBe(1)
    expect(lateColorHandle.sent).toHaveLength(0)

    // (b) Cancel send while openSocket is pending
    const sendAbort = new AbortController()
    const sendPromise = sender.send({
      room: 'huya:660000',
      text: '取消测试',
      expectedUid: '42000',
      expectedEpoch: 2,
    }, sendAbort.signal)
    await waitUntil(() => pendingResolveSocket !== null)
    const resolveSendSocket = pendingResolveSocket!
    pendingResolveSocket = null
    sendAbort.abort()
    const sendOutcome = await sendPromise
    expect(sendOutcome.status).toBe('failed')
    expect(sendOutcome.nextAllowedAt).toBeNull()

    const lateSendHandle = new FakeSocketHandle()
    resolveSendSocket(lateSendHandle)
    await waitUntil(() => lateSendHandle.closeCount === 1)
    expect(lateSendHandle.closeCount).toBe(1)
    expect(lateSendHandle.sent).toHaveLength(0)

    sender.dispose()
  })

  it('hydrates higher authoritative accountEpoch on direct first send without self-cancelling, and fails closed without cooldown when sendWithAuth rejects or is absent', async () => {
    const nowMs = 1_750_000_000_000
    const credSnapshot: HuyaSendCredentialSnapshot = {
      checkLoginHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN',
      sendHeader: 'udb_uid=42000; udb_biztoken=BIZ_TOKEN; guid=g1',
      hasCheckAuth: true,
      hasSendAuth: true,
      scopeTrusted: true,
      cookieUid: '42000',
      expiresAtMs: nowMs + 3_600_000,
      credentialRevision: 7,
      fileRevision: 1,
    }
    let rejectWithAuthChanged = false
    let omitSendWithAuth = false
    let sendMessageWrites = 0
    let seenGuard: PluginNetSocketAuthGuard | null = null

    const makeSender = () => new HuyaMessageSender({
      now: () => nowMs,
      disablePublicProfileLookup: true,
      auth: {
        async getStatus() {
          return { platform: 'huya', loggedIn: true, busy: false, revision: 'rev-9', accountEpoch: 9 }
        },
        async getCookieHeader() { return credSnapshot.checkLoginHeader },
        async getPlatformCredentials() { return credSnapshot as never },
      },
      net: {
        async request(input): Promise<PluginNetResponse> {
          if (input.url.includes('do=checkLogin')) {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify({ isLogined: true, uid: '42000', userNick: '虎牙老铁' }), dispatched: true }
          }
          if (input.url === 'https://www.huya.com/660000') {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildRoomHtml({ room: 660000, uid: 888001, topSid: 10010, subSid: 20020 }), dispatched: true }
          }
          throw new Error(`Unexpected request: ${input.url}`)
        },
        async openSocket() {
          const handle = new FakeSocketHandle(
            (raw, h) => {
              const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(0)
              const meta = extractWsWupRequestMeta(bytes)
              if (meta.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
                setImmediate(() => h.emitMessage(buildVerifyCookieRspFrame(0)))
              } else if (meta.cmd === HUYA_WS_CMD.WUP_REQ && meta.func === 'sendMessage' && meta.requestId !== undefined) {
                sendMessageWrites++
                const rsp = new HuyaTarsWriter()
                rsp.head(0, 10); rsp.int(0, 0)
                rsp.head(1, 10)
                rsp.head(0, 10); rsp.int64(0, 42000n); rsp.string(2, '虎牙老铁'); rsp.head(0, 11)
                rsp.int64(1, 10010n); rsp.int64(2, 20020n); rsp.string(3, '首次直发'); rsp.int64(11, 888001n); rsp.string(20, 'first-msg-9')
                rsp.head(0, 11); rsp.head(0, 11)
                setImmediate(() => h.emitMessage(buildWsWupRspFrame({ requestId: meta.requestId!, servant: 'liveui', func: 'sendMessage', tRsp: rsp.finish() })))
              }
            },
            (data, guard, h) => {
              seenGuard = guard
              if (rejectWithAuthChanged) {
                return { ok: false, code: 'auth-changed', message: '账号状态已变化，未发送消息', dispatched: false }
              }
              h.send(data)
              return { ok: true, dispatched: true }
            },
          )
          if (omitSendWithAuth) {
            (handle as unknown as { sendWithAuth?: unknown }).sendWithAuth = undefined
          }
          setImmediate(() => handle.emitOpen())
          return handle
        },
      },
    })

    // 1. Fresh unhydrated sender receives direct first send() with authoritative epoch 9 (no prior state()/syncEpochFromHost)
    const freshSender = makeSender()
    const directRes = await freshSender.send({
      room: 'huya:660000',
      text: '首次直发',
      expectedUid: '42000',
      expectedEpoch: 9,
    })
    expect(directRes).toMatchObject({ status: 'accepted', accountEpoch: 9 })
    expect(seenGuard).toEqual({ platform: 'huya', authEpoch: 'rev-9', accountEpoch: 9, credentialRevision: 7 })
    expect(sendMessageWrites).toBe(1)
    freshSender.dispose()

    // 2. When Main's sendWithAuth rejects with auth-changed -> 0 frames written, 0 cooldown consumed, next send works immediately!
    sendMessageWrites = 0
    rejectWithAuthChanged = true
    const toctouSender = makeSender()
    const rejected = await toctouSender.send({
      room: 'huya:660000',
      text: '首次直发',
      expectedUid: '42000',
      expectedEpoch: 9,
    })
    expect(rejected).toMatchObject({ status: 'failed', accountEpoch: 9, nextAllowedAt: null })
    expect(sendMessageWrites).toBe(0)

    rejectWithAuthChanged = false
    const immediateRetry = await toctouSender.send({
      room: 'huya:660000',
      text: '首次直发',
      expectedUid: '42000',
      expectedEpoch: 9,
    })
    expect(immediateRetry).toMatchObject({ status: 'accepted', accountEpoch: 9 })
    expect(sendMessageWrites).toBe(1)
    toctouSender.dispose()

    // 3. When host socket lacks sendWithAuth -> fail closed with 0 frames written and 0 cooldown consumed
    sendMessageWrites = 0
    omitSendWithAuth = true
    const legacySender = makeSender()
    const failClosed = await legacySender.send({
      room: 'huya:660000',
      text: '首次直发',
      expectedUid: '42000',
      expectedEpoch: 9,
    })
    expect(failClosed).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(sendMessageWrites).toBe(0)
    legacySender.dispose()
  })
})
