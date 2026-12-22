import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import type {
  PluginDanmakuSessionEmitter,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import {
  DouyinDanmakuSessionManager,
  douyinWebSocketRequest,
  resolveDouyinDanmakuRoom,
  validateDouyinPushServer,
  type DouyinDanmakuDeps,
} from './danmakuClient'
import {
  decodeDouyinFrame,
  decodeDouyinResponse,
  douyinProtoField as field,
  encodeDouyinAck,
  encodeDouyinHeartbeat,
  MAX_DOUYIN_FRAME,
} from './danmakuProtocol'
import { DouyinSigner, douyinSignatureWithValues, douyinSigningStub } from './danmakuSigner'

const IDS = {
  webRoom: '100',
  roomId: '9000000000000000001',
  userUniqueId: '9000000000000000002',
  anchorId: '9000000000000000100',
  messageId: '18446744073709551613',
  logId: '18446744073709551614',
}

const join = (...values: Uint8Array[]): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(values.flatMap(value => [...value]))

function makeCommon(roomId = IDS.roomId, messageId = IDS.messageId) {
  return join(field(2, BigInt(messageId)), field(3, BigInt(roomId)))
}

function makeEnvelope(method: string, payload: Uint8Array, messageId = IDS.messageId) {
  return join(field(1, method), field(2, payload), field(3, BigInt(messageId)))
}

function makeChat(options: { roomId?: string; messageId?: string; text?: string; username?: string; user?: Uint8Array } = {}) {
  const user = options.user ?? join(field(1, 9000000000000000099n), field(3, options.username ?? 'synthetic-viewer'), field(5, 'private-bio'))
  const chat = join(field(1, makeCommon(options.roomId, options.messageId)), field(2, user), field(3, options.text ?? 'synthetic-chat'))
  return makeEnvelope('WebcastChatMessage', chat, options.messageId)
}

function makeResponse(messages: Uint8Array[] = [makeChat()]) {
  return join(
    ...messages.map(value => field(1, value)),
    field(2, 'synthetic-cursor'),
    field(5, 'synthetic-internal'),
    field(8, 15n),
    field(9, 1n),
    field(14, 'wss://webcast100-ws-web-hl.douyin.com/webcast/im/push/v2/'),
  )
}

function makeFrame(options: { messages?: Uint8Array[]; compressed?: boolean; payload?: Uint8Array; encoding?: string } = {}) {
  const response = options.payload ?? makeResponse(options.messages)
  const compressed = options.compressed ?? true
  return join(
    field(2, BigInt(IDS.logId)),
    field(5, join(field(1, 'compress_type'), field(2, compressed ? 'gzip' : 'none'))),
    field(5, join(field(1, 'im-internal_ext'), field(2, 'synthetic-header-internal'))),
    field(6, options.encoding ?? 'pb'),
    field(7, 'msg'),
    field(8, compressed ? gzipSync(response) : response),
  )
}

function makeDanmakuPageHtml(): string {
  const state = {
    roomStore: {
      roomInfo: {
        web_rid: IDS.webRoom,
        roomId: IDS.roomId,
        room: { status: 2, owner: { id_str: IDS.anchorId }, stream_url: {} },
      },
    },
  }
  const data = ['$', 'div', null, { state, user_unique_id: IDS.userUniqueId }]
  return `<script>self.__pace_f.push(${JSON.stringify([1, `0:${JSON.stringify(data)}\n`])});</script>`
}

describe('Douyin webcast signer (golden vectors)', () => {
  it('matches deterministic golden vectors including + alphabet', () => {
    const stub = '704f436b2558b0d7a1c7e758527dd8f1'
    expect(douyinSignatureWithValues(stub, 1, true, 63, 63)).toBe('6pt0VC0aRZDP7n07')
    expect(douyinSignatureWithValues(stub, 0, false, 0, 6)).toBe('fD+evFuzasjOC8Uu')
  })

  it('rejects out-of-range IDs, invalid SDK versions, and stuck random source', () => {
    expect(() => douyinSigningStub('18446744073709551616', '123')).toThrow()
    expect(() => douyinSigningStub('123', '0')).toThrow()
    expect(() => douyinSignatureWithValues('bad', 1, false, 0, 0)).toThrow()
    const badSigner = new DouyinSigner(() => 255)
    expect(() => badSigner.sign('1234567890123456789', '1234567890123456780')).toThrow()
  })

  it('advances internal counter on successive sign() calls', () => {
    const signer = new DouyinSigner(() => 1)
    const first = signer.sign(IDS.roomId, IDS.userUniqueId)
    const second = signer.sign(IDS.roomId, IDS.userUniqueId)
    expect(first).toHaveLength(16)
    expect(second).not.toBe(first)
  })
})

describe('Douyin bounded protobuf protocol', () => {
  const decode = (bytes: Uint8Array) => decodeDouyinFrame(bytes, IDS.webRoom, IDS.roomId, 1234, { anchorId: IDS.anchorId })

  it('decodes gzipped PushFrame, produces ACK, and parses Chat + Emoji + Gift + Room + Signals + Lottery clues', () => {
    const fans = join(field(1, '粉丝团'), field(2, 12n), field(3, 1n), field(6, BigInt(IDS.anchorId)))
    const richUser = join(field(3, '铁粉观众'), field(23, field(6, 35n)), field(24, field(1, fans)))
    const chatMsg = makeChat({ messageId: '1001', text: '冲鸭 🦆', user: richUser })
    const giftDetails = join(field(5, 5001n), field(16, '小心心'), field(12, 1n), field(10, 1n), field(11, 1n))
    const giftMsg = makeEnvelope('WebcastGiftMessage', join(
      field(1, makeCommon(IDS.roomId, '1002')),
      field(2, 5001n),
      field(7, field(3, '土豪')),
      field(15, giftDetails),
      field(44, 3n),
    ), '1002')
    const viewersMsg = makeEnvelope('WebcastRoomUserSeqMessage', join(
      field(1, makeCommon(IDS.roomId, '1003')),
      field(3, 4567n),
      field(5, 99999n),
    ), '1003')
    const likeMsg = makeEnvelope('WebcastLikeMessage', join(
      field(1, makeCommon(IDS.roomId, '1004')),
      field(2, 10n),
      field(3, 8888n),
      field(5, field(3, '点赞用户')),
    ), '1004')
    const memberMsg = makeEnvelope('WebcastMemberMessage', join(
      field(1, makeCommon(IDS.roomId, '1005')),
      field(2, field(3, '新观众')),
      field(3, 5000n),
      field(10, 1n),
    ), '1005')
    const socialMsg = makeEnvelope('WebcastSocialMessage', join(
      field(1, makeCommon(IDS.roomId, '1006')),
      field(2, field(3, '关注用户')),
      field(4, 1n),
      field(7, 321n),
    ), '1006')
    const lotteryMsg = makeEnvelope('WebcastLotteryEventMessage', join(
      field(1, makeCommon(IDS.roomId, '1007')),
      field(2, 7777777777n),
      field(3, 1n),
    ), '1007')

    const result = decode(makeFrame({ messages: [chatMsg, giftMsg, viewersMsg, likeMsg, memberMsg, socialMsg, lotteryMsg] }))
    expect(result.malformed).toBe(false)
    expect(result.valid).toBe(true)
    expect(result.heartbeatMs).toBe(15_000)
    expect(result.ack).toEqual(encodeDouyinAck(IDS.logId, 'synthetic-header-internal'))
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]).toMatchObject({
      id: `douyin:${IDS.roomId}:1001`,
      platform: 'douyin',
      room: 'douyin:100',
      text: '冲鸭 🦆',
      username: '铁粉观众',
      level: 35,
      system: false,
      douyin: {
        method: 'WebcastChatMessage',
        plainTextExact: true,
        sender: {
          consumptionLevel: 35,
          liveFansClub: { name: '粉丝团', level: 12, membership: 'member', lit: true, currentRoom: true },
        },
      },
    })
    expect(result.messages[1]).toMatchObject({
      system: true,
      text: '送出 小心心 x3',
      douyin: { method: 'WebcastGiftMessage', gift: { id: '5001', count: '3', unitDiamonds: '1', totalDiamonds: null } },
    })
    expect(result.signals).toEqual([
      { platform: 'douyin', kind: 'viewers', room: 'douyin:100', receivedAt: 1234, count: 4567, messageId: '1003', data: { totalUser: 99999 } },
      { platform: 'douyin', kind: 'likes', room: 'douyin:100', receivedAt: 1234, count: 8888, messageId: '1004', data: { delta: 10, username: '点赞用户' } },
      { platform: 'douyin', kind: 'member', room: 'douyin:100', receivedAt: 1234, count: 5000, messageId: '1005', data: { username: '新观众', action: 1 } },
      { platform: 'douyin', kind: 'social', room: 'douyin:100', receivedAt: 1234, count: 321, messageId: '1006', data: { username: '关注用户', action: 1 } },
    ])
    expect(result.lotteryClues).toEqual([
      { method: 'WebcastLotteryEventMessage', observedAt: 1234, messageId: '1007', lotteryId: '7777777777', status: 1 },
    ])
  })

  it('blocks zip bombs, oversized frames, field floods, and isolates malformed sibling messages', () => {
    expect(decode(new Uint8Array(MAX_DOUYIN_FRAME + 1)).malformed).toBe(true)
    const zipBomb = join(field(6, 'pb'), field(7, 'msg'), field(8, gzipSync(new Uint8Array(MAX_DOUYIN_FRAME + 1))))
    expect(decode(zipBomb).malformed).toBe(true)
    const flood = Uint8Array.from({ length: 65_538 }, (_, i) => (i % 2 ? 0 : 120))
    expect(decode(makeFrame({ payload: flood, compressed: false })).malformed).toBe(true)

    const badSibling = makeEnvelope('WebcastChatMessage', Uint8Array.from([0x0a, 0xff]), '999')
    const isolated = decode(makeFrame({ messages: [makeChat(), badSibling] }))
    expect(isolated.malformed).toBe(false)
    expect(isolated.ack).toEqual(encodeDouyinAck(IDS.logId, 'synthetic-header-internal'))
    expect(isolated.messages).toHaveLength(1)
    expect(isolated.unknownMessages).toBe(1)

    expect(Buffer.from(encodeDouyinHeartbeat()).toString('hex')).toBe('3a026862')
    expect(decodeDouyinResponse(join(field(8, 18446744073709551615n))).heartbeatMs).toBe(60_000)
    expect(decodeDouyinResponse(join(field(8, 1n))).heartbeatMs).toBe(10_000)
  })
})

describe('Douyin danmaku resolver & session lifecycle', () => {
  it('validates pushServer allowlist and keeps WS cookies strictly anonymous ttwid', async () => {
    expect(validateDouyinPushServer('https://webcast100-ws-web-hl.douyin.com/'))
      .toBe('wss://webcast100-ws-web-hl.douyin.com/webcast/im/push/v2/')
    for (const bad of [
      'ws://webcast100-ws-web-hl.douyin.com/',
      'wss://evil.example/webcast/im/push/v2/',
      'wss://webcast100-ws-web-hl.douyin.com:8443/webcast/im/push/v2/',
      'wss://webcast100-ws-web-hl.douyin.com/other',
    ]) {
      expect(() => validateDouyinPushServer(bad)).toThrow()
    }

    const netCalls: PluginNetRequest[] = []
    const room = await resolveDouyinDanmakuRoom(IDS.webRoom, {
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => {
          netCalls.push(req)
          if (req.url === 'https://live.douyin.com/100') {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: {},
              bodyText: makeDanmakuPageHtml(),
              setCookies: ['ttwid=anon-ws-token; Path=/; Secure'],
              dispatched: true,
            }
          }
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: '',
            bodyBytes: makeResponse([]),
            dispatched: true,
          }
        }),
      },
      auth: {
        getCookieHeader: vi.fn(async () => 'sessionid=PRIVATE_HTTP_SESSION; ttwid=old-ttwid'),
      },
    })

    expect(netCalls[0]?.headers?.Cookie).toBe('sessionid=PRIVATE_HTTP_SESSION; ttwid=old-ttwid')
    expect(netCalls[1]?.headers?.Cookie).toBe('sessionid=PRIVATE_HTTP_SESSION; ttwid=anon-ws-token')
    expect(room.cookie).toBe('ttwid=anon-ws-token')

    const wsReq = douyinWebSocketRequest(room, new DouyinSigner(() => 1))
    expect(wsReq.headers.Cookie).toBe('ttwid=anon-ws-token')
    expect(JSON.stringify(wsReq)).not.toContain('PRIVATE_HTTP_SESSION')
  })

  it('connects, sends heartbeat + ACK, emits messages & signals, answers querySession, and tears down cleanly', async () => {
    const sentFrames: Array<string | Uint8Array> = []
    const openListeners = new Set<() => void>()
    const msgListeners = new Set<(data: string | Uint8Array) => void>()
    const closeListeners = new Set<(ev: { code: number; reason: string; wasClean: boolean }) => void>()
    let closedCount = 0

    const fakeSocket: PluginNetSocketHandle = {
      socketId: 'sock-1',
      send: vi.fn((data) => { sentFrames.push(data) }),
      close: vi.fn(() => { closedCount++ }),
      onOpen: (fn) => { openListeners.add(fn); return () => openListeners.delete(fn) },
      onMessage: (fn) => { msgListeners.add(fn); return () => msgListeners.delete(fn) },
      onClose: (fn) => { closeListeners.add(fn); return () => closeListeners.delete(fn) },
      onError: () => () => {},
    }

    const openSocket = vi.fn(async (_req: PluginNetSocketRequest) => fakeSocket)
    const deps: DouyinDanmakuDeps = {
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => {
          if (req.url === 'https://live.douyin.com/100') {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: {},
              bodyText: makeDanmakuPageHtml(),
              setCookies: ['ttwid=anon-ws-token; Path=/'],
              dispatched: true,
            }
          }
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: '',
            bodyBytes: makeResponse([]),
            dispatched: true,
          }
        }),
        openSocket,
      },
      signer: new DouyinSigner(() => 1),
    }

    const states: string[] = []
    const messages: Record<string, unknown>[] = []
    const observed: Record<string, unknown>[] = []
    const signals: Record<string, unknown>[] = []
    const emit: PluginDanmakuSessionEmitter = {
      message: (m) => { messages.push(m) },
      observedMessage: (m) => { observed.push(m) },
      signal: (s) => { signals.push(s) },
      state: (s) => { states.push(s) },
    }

    const mgr = new DouyinDanmakuSessionManager(deps)
    mgr.openSession('sess-1', '100', emit)
    await vi.waitFor(() => expect(openSocket).toHaveBeenCalledTimes(1))

    // Before WS open + first valid frame, lottery-metadata is null (not yet connected).
    expect(mgr.querySession('sess-1', 'lottery-metadata')).toBeNull()

    for (const fn of openListeners) fn()
    // Heartbeat sent immediately on open.
    expect(sentFrames).toHaveLength(1)
    expect(Buffer.from(sentFrames[0] as Uint8Array).toString('hex')).toBe('3a026862')

    const viewersMsg = makeEnvelope('WebcastRoomUserSeqMessage', join(field(1, makeCommon(IDS.roomId, '2002')), field(3, 888n)), '2002')
    const lotteryMsg = makeEnvelope('WebcastLotteryEventMessage', join(field(1, makeCommon(IDS.roomId, '2003')), field(2, 987654321n), field(3, 1n)), '2003')
    const frame = makeFrame({ messages: [makeChat({ messageId: '2001', text: '测试弹幕' }), viewersMsg, lotteryMsg] })
    for (const fn of msgListeners) fn(frame)

    expect(states).toContain('connected')
    expect(messages).toHaveLength(1)
    expect(observed).toHaveLength(1)
    expect(messages[0]).toMatchObject({ text: '测试弹幕', room: 'douyin:100' })
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ kind: 'viewers', count: 888 })
    // Heartbeat + ACK sent.
    expect(sentFrames).toHaveLength(2)
    expect(sentFrames[1]).toEqual(encodeDouyinAck(IDS.logId, 'synthetic-header-internal'))

    // querySession exposes active metadata & lottery clues without instanceof DouyinDanmakuClient!
    expect(mgr.querySession('sess-1', 'lottery-metadata')).toMatchObject({
      webRoom: '100',
      roomId: IDS.roomId,
      userUniqueId: IDS.userUniqueId,
      uniqueId: IDS.userUniqueId,
      cookie: 'ttwid=anon-ws-token',
      ttwid: 'ttwid=anon-ws-token',
      lotteryClues: [expect.objectContaining({ lotteryId: '987654321' })],
    })

    mgr.closeSession('sess-1')
    expect(closedCount).toBe(1)
    expect(mgr.activeCount()).toBe(0)
    expect(mgr.querySession('sess-1', 'lottery-metadata')).toBeNull()
  })

  it('immediately closes a socket if closeSession races with async openSocket', async () => {
    let resolveSocket!: (s: PluginNetSocketHandle) => void
    const closed = vi.fn()
    const racingSocket: PluginNetSocketHandle = {
      socketId: 'sock-race',
      send: vi.fn(),
      close: closed,
      onOpen: () => () => {},
      onMessage: () => () => {},
      onClose: () => () => {},
      onError: () => () => {},
    }
    const openSocket = vi.fn(() => new Promise<PluginNetSocketHandle>((resolve) => { resolveSocket = resolve }))
    const mgr = new DouyinDanmakuSessionManager({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => ({
          status: 200,
          ok: true,
          url: req.url,
          headers: {},
          bodyText: req.url.includes('/im/fetch/') ? '' : makeDanmakuPageHtml(),
          ...(req.url.includes('/im/fetch/') ? { bodyBytes: makeResponse([]) } : { setCookies: ['ttwid=anon-race'] }),
          dispatched: true,
        })),
        openSocket,
      },
      signer: new DouyinSigner(() => 1),
    })

    mgr.openSession('sess-race', '100', {
      message: () => {},
      observedMessage: () => {},
      signal: () => {},
      state: () => {},
    })
    await vi.waitFor(() => expect(openSocket).toHaveBeenCalledTimes(1))
    mgr.closeSession('sess-race')
    resolveSocket(racingSocket)
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1))
  })
})
