import { createHash } from 'node:crypto'
import { brotliCompressSync, deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import type {
  PluginBackendContext,
  PluginDanmakuSessionEmitter,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
} from '../../../../packages/plugin-sdk'
import {
  BilibiliDanmakuManager,
  bilibiliPacket,
  decodeBilibiliPackets,
  parseBilibiliRoomEvent,
  type BilibiliRoomInsightsSnapshot,
} from './danmakuClient'
import { BilibiliWbiSession, extractWbiKey, signBilibili } from './wbi'

function wrapCompressedPacket(inner: Uint8Array, version: 2 | 3): Uint8Array {
  const compressed = version === 2 ? deflateSync(inner) : brotliCompressSync(inner)
  const packet = Buffer.alloc(16 + compressed.length)
  packet.writeUInt32BE(packet.length, 0)
  packet.writeUInt16BE(16, 4)
  packet.writeUInt16BE(version, 6)
  packet.writeUInt32BE(5, 8)
  packet.writeUInt32BE(1, 12)
  compressed.copy(packet, 16)
  return new Uint8Array(packet)
}

function makeFakeSocket() {
  const sent: Array<string | Uint8Array> = []
  const openListeners = new Set<() => void>()
  const msgListeners = new Set<(data: string | Uint8Array) => void>()
  const closeListeners = new Set<(ev: { code: number; reason: string; wasClean: boolean }) => void>()
  const errListeners = new Set<(msg: string) => void>()
  let closed = false

  const handle: PluginNetSocketHandle = {
    socketId: 'sock-1',
    send(data) {
      sent.push(data instanceof Uint8Array ? new Uint8Array(data) : data)
    },
    close() {
      closed = true
    },
    onOpen(fn) {
      openListeners.add(fn)
      return () => openListeners.delete(fn)
    },
    onMessage(fn) {
      msgListeners.add(fn)
      return () => msgListeners.delete(fn)
    },
    onClose(fn) {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    },
    onError(fn) {
      errListeners.add(fn)
      return () => errListeners.delete(fn)
    },
  }

  return {
    handle,
    sent,
    isClosed: () => closed,
    emitOpen: () => openListeners.forEach(fn => fn()),
    emitMessage: (data: Uint8Array) => msgListeners.forEach(fn => fn(data)),
    emitClose: (code = 1006, reason = 'drop') => closeListeners.forEach(fn => fn({ code, reason, wasClean: false })),
  }
}

describe('WBI signing & Bilibili binary danmaku client', () => {
  it('computes exact WBI mixin key and MD5 w_rid signature stripping special characters', () => {
    const imgKey = '7cd084941338484aae1ad9425b84077c'
    const subKey = '4932caff0ff746eab6f01bf08b70ac45'
    const key = extractWbiKey({
      wbi_img: {
        img_url: `https://i0.hdslb.com/bfs/wbi/${imgKey}.png`,
        sub_url: `https://i0.hdslb.com/bfs/wbi/${subKey}.png`,
      },
    })
    expect(key).toBe('ea1db124af3c7062474693fa704f4ff8')

    const signed = signBilibili({ b: "hello!'()*", a: '1', wts: '1700000000' }, key!)
    const expectedQuery = 'a=1&b=hello&wts=1700000000'
    const expectedRid = createHash('md5').update(expectedQuery + key!).digest('hex')
    expect(signed).toBe(`${expectedQuery}&w_rid=${expectedRid}`)
  })

  it('decodes plain, zlib (protover=2), and brotli (protover=3) bundles and rejects malformed frames', () => {
    const innerA = bilibiliPacket(5, JSON.stringify({ cmd: 'WATCHED_CHANGE', data: { num: 123 } }))
    const innerB = bilibiliPacket(5, JSON.stringify({ cmd: 'ONLINE_RANK_COUNT', data: { count: 45 } }))
    const combined = new Uint8Array(innerA.length + innerB.length)
    combined.set(innerA, 0)
    combined.set(innerB, innerA.length)

    for (const version of [2, 3] as const) {
      const wrapped = wrapCompressedPacket(combined, version)
      const decoded: Array<{ op: number; body: string }> = []
      decodeBilibiliPackets(wrapped, (op, body) => {
        decoded.push({ op, body: body.toString('utf8') })
      })
      expect(decoded).toHaveLength(2)
      expect(JSON.parse(decoded[0]!.body).cmd).toBe('WATCHED_CHANGE')
      expect(JSON.parse(decoded[1]!.body).cmd).toBe('ONLINE_RANK_COUNT')
    }

    expect(() => decodeBilibiliPackets(new Uint8Array([0, 0, 0, 10]), () => {})).toThrow(/Truncated/)
    const badLen = Buffer.alloc(16)
    badLen.writeUInt32BE(999, 0)
    badLen.writeUInt16BE(16, 4)
    expect(() => decodeBilibiliPackets(new Uint8Array(badLen), () => {})).toThrow(/Invalid Bilibili packet length/)
  })

  it('parses DANMU_MSG, SUPER_CHAT_MESSAGE, SUPER_CHAT_MESSAGE_DELETE, SEND_GIFT, GUARD_BUY, WATCHED_CHANGE, ONLINE_RANK_COUNT, ROOM_REAL_TIME_MESSAGE_UPDATE, ANCHOR_LOT_*', () => {
    const now = 1_750_000_000_000

    const dm = parseBilibiliRoomEvent(
      {
        cmd: 'DANMU_MSG',
        info: [
          [0, 1, 25, 0x66ccff, now, 0, 0, '', 0, 0, 0, '', 0, {}, '{}', {
            extra: JSON.stringify({
              id_str: 'dm_abc_1',
              emots: { '[doge]': { url: 'http://i0.hdslb.com/bfs/emote/doge.png' } },
            }),
            user: { uid: '35465999999999999', medal: { name: '粉丝牌', level: 12, wearing_status: 1 } },
          }],
          '太强了[doge]',
          ['35465999999999999', '观众甲', 1],
          [12, '粉丝牌', '主播', 7777],
          [], [], [], 3,
        ],
      },
      '7777',
      now,
    )
    expect(dm).toMatchObject({
      id: 'bilibili:7777:dm:dm_abc_1',
      platform: 'bilibili',
      room: 'bilibili:7777',
      text: '太强了[doge]',
      username: '观众甲',
      color: 0x66ccff,
      bilibiliUid: '35465999999999999',
      bilibiliDmid: 'dm_abc_1',
      bilibiliEmoteKind: 'inline',
      emotes: [{ text: '[doge]', url: 'https://i0.hdslb.com/bfs/emote/doge.png' }],
    })

    const sc = parseBilibiliRoomEvent(
      {
        cmd: 'SUPER_CHAT_MESSAGE',
        data: {
          id: 8801,
          uid: 42,
          price: 50,
          time: 120,
          message: '加油！',
          background_bottom_color: '#2a60b2',
          message_font_color: '#ffffff',
          user_info: { uname: '金主' },
        },
      },
      '7777',
      now,
    )
    expect(sc).toMatchObject({
      id: 'bilibili:7777:sc:8801',
      text: '加油！',
      username: '金主',
      superChat: { id: '8801', price: 50, duration: 120 },
    })

    const scDel = parseBilibiliRoomEvent(
      { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [8801, '8802'] } },
      '7777',
      now,
    )
    expect(scDel).toEqual({
      platform: 'bilibili',
      room: 'bilibili:7777',
      receivedAt: now,
      kind: 'super-chat-delete',
      ids: ['8801', '8802'],
    })

    const gift = parseBilibiliRoomEvent(
      {
        cmd: 'SEND_GIFT',
        data: { uid: 43, uname: '送礼人', giftId: 1, giftName: '辣条', num: 5, coin_type: 'silver', tid: 't-1' },
      },
      '7777',
      now,
    )
    expect(gift).toMatchObject({
      id: 'bilibili:7777:gift:t-1',
      bilibiliGift: { id: '1', name: '辣条', quantity: 5, payment: 'free' },
    })

    const guard = parseBilibiliRoomEvent(
      {
        cmd: 'GUARD_BUY',
        data: { uid: 44, username: '舰长大人', guard_level: 3, num: 1, gift_id: 10003, gift_name: '舰长', start_time: 1750000000 },
      },
      '7777',
      now,
    )
    expect(guard).toMatchObject({
      id: 'bilibili:7777:guard:44:1750000000',
      username: '舰长大人',
      bilibiliSender: { guardLevel: 3 },
      bilibiliGift: { name: '舰长', payment: 'paid' },
    })

    expect(parseBilibiliRoomEvent({ cmd: 'ONLINE_RANK_COUNT', data: { online_count: 321 } }, '7777', now)).toMatchObject({
      kind: 'online-rank',
      count: 321,
    })
    expect(parseBilibiliRoomEvent({ cmd: 'ROOM_REAL_TIME_MESSAGE_UPDATE', data: { roomid: 7777, fans: 9999, fans_club: 88 } }, '7777', now)).toMatchObject({
      kind: 'fans-update',
      count: 9999,
      fansClub: 88,
    })
    expect(parseBilibiliRoomEvent({ cmd: 'ANCHOR_LOT_START', data: { id: 555, award_name: '大会员', danmu: '冲冲冲' } }, '7777', now)).toMatchObject({
      kind: 'anchor-lot',
      event: 'ANCHOR_LOT_START',
      id: '555',
      awardName: '大会员',
      danmu: '冲冲冲',
    })

    // Cross-room payload rejected
    expect(parseBilibiliRoomEvent({ cmd: 'WATCHED_CHANGE', data: { room_id: 8888, num: 1 } }, '7777', now)).toBeNull()
  })

  it('completes auth handshake, receives brotli frames + SC delete, answers room-insights, and cleans up on closeSession', async () => {
    const sockets: Array<ReturnType<typeof makeFakeSocket>> = []
    const ctx: Pick<PluginBackendContext, 'net' | 'auth'> = {
      net: {
        request: vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => {
          const ok = (body: unknown): PluginNetResponse => ({
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify(body),
            dispatched: true,
          })
          if (req.url.includes('room_init')) {
            return ok({ code: 0, data: { room_id: 7777, short_id: 77, live_status: 1, uid: 123 } })
          }
          if (req.url.includes('finger/spi')) {
            return ok({ code: 0, data: { b_3: 'BUVID3-TEST-ABC' } })
          }
          if (req.url.includes('web-interface/nav')) {
            return ok({
              code: 0,
              data: {
                isLogin: true,
                mid: 9527,
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            })
          }
          if (req.url.includes('getDanmuInfo')) {
            expect(req.url).toContain('w_rid=')
            return ok({
              code: 0,
              data: {
                token: 'danmu-token-xyz',
                host_list: [{ host: 'broadcastlv.chat.bilibili.com', wss_port: 443 }],
              },
            })
          }
          throw new Error(`unexpected ${req.url}`)
        }),
        openSocket: vi.fn(async () => {
          const s = makeFakeSocket()
          sockets.push(s)
          return s.handle
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'bilibili', loggedIn: true, busy: false, revision: '1' })),
        getCookieHeader: vi.fn(async () => 'SESSDATA=s; DedeUserID=9527'),
        getAuthorization: vi.fn(async () => null),
        getPlatformCredentials: vi.fn(async () => null),
      },
    }

    const nowMs = 1_750_000_000_000
    const wbi = new BilibiliWbiSession(() => nowMs)
    const manager = new BilibiliDanmakuManager(ctx, wbi, () => nowMs)

    const states: string[] = []
    const messages: Record<string, unknown>[] = []
    const observed: Record<string, unknown>[] = []
    const signals: Record<string, unknown>[] = []
    const emit: PluginDanmakuSessionEmitter = {
      state: s => states.push(s),
      message: m => messages.push(m),
      observedMessage: m => observed.push(m),
      signal: s => signals.push(s),
    }

    manager.openSession({ sessionId: 'sess-1', platform: 'bilibili', room: '77' }, emit)
    await vi.waitFor(() => expect(sockets).toHaveLength(1))
    const sock = sockets[0]!

    // Open -> auth packet sent
    sock.emitOpen()
    expect(sock.sent).toHaveLength(1)
    let authPayload: Record<string, unknown> = {}
    decodeBilibiliPackets(sock.sent[0] as Uint8Array, (op, body) => {
      expect(op).toBe(7)
      authPayload = JSON.parse(body.toString('utf8')) as Record<string, unknown>
    })
    expect(authPayload).toMatchObject({
      uid: 9527,
      roomid: 7777,
      protover: 3,
      key: 'danmu-token-xyz',
      buvid: 'BUVID3-TEST-ABC',
    })

    // Auth reply op=8 -> connected + immediate heartbeat op=2
    sock.emitMessage(bilibiliPacket(8, JSON.stringify({ code: 0 })))
    expect(states).toContain('connected')
    expect(sock.sent).toHaveLength(2)

    // Heartbeat reply op=3 (popularity = 8888)
    const popBody = Buffer.alloc(4)
    popBody.writeUInt32BE(8888, 0)
    const popPacket = Buffer.alloc(20)
    popPacket.writeUInt32BE(20, 0)
    popPacket.writeUInt16BE(16, 4)
    popPacket.writeUInt16BE(1, 6)
    popPacket.writeUInt32BE(3, 8)
    popPacket.writeUInt32BE(1, 12)
    popBody.copy(popPacket, 16)
    sock.emitMessage(new Uint8Array(popPacket))

    // Brotli compressed DANMU_MSG + SUPER_CHAT_MESSAGE + WATCHED_CHANGE
    const f1 = bilibiliPacket(5, JSON.stringify({
      cmd: 'DANMU_MSG',
      info: [[0, 1, 25, 0xffffff, nowMs, 0, 0, '', 0, 0, 0, '', 0, {}, '{}', { extra: '{"id_str":"d1"}' }], '你好B站', [101, '观众1', 0]],
    }))
    const f2 = bilibiliPacket(5, JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 901, uid: 102, price: 30, time: 60, message: 'SC测试', user_info: { uname: 'SC观众' } },
    }))
    const f3 = bilibiliPacket(5, JSON.stringify({ cmd: 'WATCHED_CHANGE', data: { num: 4567 } }))
    const bundle = Buffer.concat([f1, f2, f3])
    sock.emitMessage(wrapCompressedPacket(new Uint8Array(bundle), 3))

    expect(messages).toHaveLength(2)
    expect(observed).toHaveLength(2)
    expect(signals.some(s => s.kind === 'popularity' && s.count === 8888)).toBe(true)
    expect(signals.some(s => s.kind === 'watched' && s.count === 4567)).toBe(true)

    const insightsBeforeDelete = (await manager.querySession('sess-1', 'room-insights')) as BilibiliRoomInsightsSnapshot
    expect(insightsBeforeDelete).toMatchObject({
      room: 'bilibili:7777',
      messages: 1,
      users: 2,
      superChats: 1,
      superChatYuan: 30,
    })
    expect(insightsBeforeDelete.metrics.popularity?.count).toBe(8888)
    expect(insightsBeforeDelete.metrics.watched?.count).toBe(4567)

    // Delete SC -> removed from insights
    sock.emitMessage(bilibiliPacket(5, JSON.stringify({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [901] } })))
    const insightsAfterDelete = (await manager.querySession('sess-1', 'room-insights')) as BilibiliRoomInsightsSnapshot
    expect(insightsAfterDelete.superChats).toBe(0)
    expect(insightsAfterDelete.superChatYuan).toBe(0)

    // Clean teardown
    manager.closeSession('sess-1')
    expect(sock.isClosed()).toBe(true)
    expect(manager.activeCount).toBe(0)
    expect(states.at(-1)).toBe('closed')
  })
})
