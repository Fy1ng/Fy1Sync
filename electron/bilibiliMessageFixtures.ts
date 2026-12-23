/** Disposable offline Bilibili send + danmaku transports. Only the E2E bootstrap constructs this fixture. */
import { bilibiliPacket, type BilibiliRoom } from '../server/platforms/bilibiliHelpers'
import type { NetworkWebSocketLike } from '../server/danmaku/types'
import type { PluginNetRequest, PluginNetResponse, PluginPlatformAuthStatus } from '../packages/plugin-sdk'

export type BilibiliSendFixtureScenario =
  | 'accepted'
  | 'accepted-no-mode-info'
  | 'silent-filtered'
  | 'csrf-invalid'
  | 'rate-limited'
  | 'length-exceeded'
  | 'unknown'
  | 'logged-out'
  | 'missing-csrf'
  | 'limit-unavailable'

export interface BilibiliFixtureSentRecord {
  room: string
  text: string
  csrf: string
  replyMid?: string
  replyAttr?: string
  replayDmid?: string
}

const VALID_SCENARIOS: readonly BilibiliSendFixtureScenario[] = [
  'accepted',
  'accepted-no-mode-info',
  'silent-filtered',
  'csrf-invalid',
  'rate-limited',
  'length-exceeded',
  'unknown',
  'logged-out',
  'missing-csrf',
  'limit-unavailable',
]

export class BilibiliMessageFixtures {
  enabled = false
  private scenario: BilibiliSendFixtureScenario = 'accepted'
  private sent: BilibiliFixtureSentRecord[] = []
  private roomInfoRequests = 0
  private authRevision = 1
  private activeSockets = new Set<(event: { data?: Uint8Array }) => void>()

  enable(scenario: BilibiliSendFixtureScenario): void {
    if (!VALID_SCENARIOS.includes(scenario)) throw new Error('Invalid Bilibili send fixture')
    this.enabled = true
    this.scenario = scenario
    this.authRevision += 1
    this.sent = []
    this.roomInfoRequests = 0
  }

  resolveRoomNumber(room: string): string {
    if (!this.enabled || (room !== '6' && room !== '600001')) throw new Error('Unexpected offline Bilibili room')
    return '600001'
  }

  danmakuRoom(room: string): BilibiliRoom {
    const canonical = this.resolveRoomNumber(room)
    return {
      room: canonical,
      token: 'synthetic-offline-token',
      endpoint: 'wss://broadcastlv.chat.bilibili.com:2245/sub',
      uid: 42001,
      buvid: 'synthetic-offline-buvid3',
    }
  }

  header = async (_url: string): Promise<string> => {
    if (!this.enabled || this.scenario === 'logged-out') return ''
    if (this.scenario === 'missing-csrf') return 'SESSDATA=synthetic-offline-sess; DedeUserID=42001'
    return 'SESSDATA=synthetic-offline-sess; DedeUserID=42001; bili_jct=synthetic-offline-csrf'
  }

  socket(): NetworkWebSocketLike {
    const listeners = new Map<string, (event: { data?: Uint8Array }) => void>()
    let closed = false
    let openScheduled = false
    let messageHandler: ((event: { data?: Uint8Array }) => void) | undefined
    return {
      binaryType: 'arraybuffer',
      send: (data: string | ArrayBuffer | ArrayBufferView) => {
        if (closed) return
        const bytes = data instanceof Uint8Array
          ? data
          : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null
        if (!bytes || bytes.byteLength < 16) return
        const op = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).readUInt32BE(8)
        if (op === 7) {
          queueMicrotask(() => {
            if (!closed) listeners.get('message')?.({ data: bilibiliPacket(8, JSON.stringify({ code: 0 })) })
          })
        }
      },
      close: () => {
        closed = true
        if (messageHandler) this.activeSockets.delete(messageHandler)
        listeners.clear()
      },
      addEventListener: (type, listener) => {
        const fn = listener as (event: { data?: Uint8Array }) => void
        listeners.set(type, fn)
        if (type === 'open' && !openScheduled) {
          openScheduled = true
          queueMicrotask(() => {
            if (!closed) listeners.get('open')?.({})
          })
        }
        if (type === 'message') {
          if (messageHandler) this.activeSockets.delete(messageHandler)
          messageHandler = fn
          this.activeSockets.add(fn)
        }
      },
    }
  }

  emitDanmu(input: { uid: string; username: string; text: string; dmid: string; wholeImage?: boolean }): number {
    if (!this.enabled) throw new Error('Bilibili send fixture is disabled')
    const params: unknown[] = new Array(16).fill(0)
    params[3] = 0xffffff
    if (input.wholeImage) params[13] = { url: 'https://i0.hdslb.com/bfs/emote/synthetic-emote.png' }
    params[15] = { extra: JSON.stringify({ id_str: input.dmid }) }
    const payload = {
      cmd: 'DANMU_MSG',
      info: [params, input.text, [Number(input.uid), input.username, 0], []],
    }
    const packet = bilibiliPacket(5, JSON.stringify(payload))
    let delivered = 0
    for (const listener of this.activeSockets) {
      listener({ data: packet })
      delivered++
    }
    return delivered
  }

  request: typeof fetch = async (input, init) => {
    if (!this.enabled) throw new Error('Bilibili send fixture is disabled')
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === 'https://api.bilibili.com' && url.pathname === '/x/web-interface/nav' && init?.method === 'GET') {
      const cookie = new Headers(init.headers).get('cookie') ?? ''
      if (!/(?:^|;\s*)SESSDATA=synthetic-offline-sess(?:;|$)/.test(cookie)) {
        return Response.json({ code: -101, message: '账号未登录' })
      }
      return Response.json({
        code: 0,
        data: {
          isLogin: true,
          mid: 42001,
          uname: '离线B站测试账号',
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      })
    }
    if (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/xlive/web-room/v1/index/getInfoByUser' && init?.method === 'GET') {
      this.roomInfoRequests++
      if (url.searchParams.get('room_id') !== '600001' || !url.searchParams.get('w_rid')) {
        return Response.json({ code: -400, message: 'invalid params' })
      }
      if (this.scenario === 'limit-unavailable') {
        return Response.json({ code: -352, message: 'risk control' })
      }
      return Response.json({ code: 0, data: { property: { danmu: { length: 30 } } } })
    }
    if (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/msg/send' && init?.method === 'POST') {
      const headers = new Headers(init.headers)
      if (headers.get('content-type') !== 'application/x-www-form-urlencoded; charset=UTF-8'
        || headers.get('origin') !== 'https://live.bilibili.com'
        || headers.get('referer') !== 'https://live.bilibili.com/600001') {
        return new Response('Invalid headers', { status: 403 })
      }
      const params = new URLSearchParams(String(init.body ?? ''))
      if (params.get('roomid') !== '600001' || !params.get('csrf') || params.get('csrf') !== params.get('csrf_token') || this.sent.length >= 16) {
        throw new Error('Unexpected offline Bilibili send payload')
      }
      const record: BilibiliFixtureSentRecord = {
        room: params.get('roomid')!,
        text: params.get('msg') ?? '',
        csrf: params.get('csrf')!,
        ...(params.get('reply_mid') ? { replyMid: params.get('reply_mid')! } : {}),
        ...(params.get('reply_attr') ? { replyAttr: params.get('reply_attr')! } : {}),
        ...(params.get('replay_dmid') ? { replayDmid: params.get('replay_dmid')! } : {}),
      }
      this.sent.push(record)
      if (this.scenario === 'silent-filtered') return Response.json({ code: 0, message: 'f', msg: 'f', data: {} })
      if (this.scenario === 'csrf-invalid') return Response.json({ code: -111, message: 'csrf 校验失败' })
      if (this.scenario === 'rate-limited') return Response.json({ code: 10031, message: '您发送弹幕的频率过快' })
      if (this.scenario === 'length-exceeded') return Response.json({ code: 1003212, message: '超出限制长度' })
      if (this.scenario === 'unknown') throw new Error('Synthetic lost response')
      if (this.scenario === 'accepted-no-mode-info') return Response.json({ code: 0, message: '', msg: '', data: {} })
      return Response.json({
        code: 0,
        message: '',
        msg: '',
        data: { mode_info: { extra: JSON.stringify({ id_str: `synthetic_dm_${this.sent.length}` }) } },
      })
    }
    throw new Error(`Unexpected offline Bilibili request: ${url.href}`)
  }

  pluginAuthRevision(): { readonly revision: string; readonly busy: boolean } | null {
    if (!this.enabled) return null
    return { revision: String(this.authRevision), busy: false }
  }

  pluginAuthStatus(): PluginPlatformAuthStatus | null {
    if (!this.enabled) return null
    const loggedIn = this.scenario !== 'logged-out'
    return {
      platform: 'bilibili',
      loggedIn,
      busy: false,
      revision: String(this.authRevision),
      ...(loggedIn ? { uid: '42001', nickname: '离线B站测试账号' } : {}),
      expiresAt: null,
    }
  }

  async pluginNetRequest(input: PluginNetRequest, signal: AbortSignal): Promise<PluginNetResponse | null> {
    if (!this.enabled) return null
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const url = new URL(input.url)
    const method = (input.method ?? 'GET').toUpperCase()
    if (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/room/v1/Room/room_init' && method === 'GET') {
      const id = url.searchParams.get('id') ?? ''
      if (id !== '6' && id !== '600001') return null
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          code: 0,
          data: { room_id: 600001, short_id: 6, uid: 99999, live_status: 1, live_time: 1_700_000_000 },
        }),
        dispatched: true,
      }
    }
    if (url.origin === 'https://api.bilibili.com' && url.pathname === '/x/frontend/finger/spi' && method === 'GET') {
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          code: 0,
          data: { b_3: 'synthetic-offline-buvid3', b_4: 'synthetic-offline-buvid4' },
        }),
        dispatched: true,
      }
    }
    if (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/xlive/web-room/v1/index/getDanmuInfo' && method === 'GET') {
      if (url.searchParams.get('id') !== '600001') return null
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({
          code: 0,
          data: {
            token: 'synthetic-offline-token',
            host_list: [{ host: 'broadcastlv.chat.bilibili.com', wss_port: 2245 }],
          },
        }),
        dispatched: true,
      }
    }
    if (url.origin === 'https://api.bilibili.com' && url.pathname === '/x/web-interface/nav' && method === 'GET') {
      const cookie = new Headers(input.headers).get('cookie') ?? ''
      if (!/(?:^|;\s*)SESSDATA=synthetic-offline-sess(?:;|$)/.test(cookie)) {
        // Include synthetic wbi_img alongside code -101 so anonymous danmaku WBI signing still works while sender sees anonymous!
        return {
          status: 200,
          ok: true,
          url: input.url,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            code: -101,
            message: '账号未登录',
            data: {
              isLogin: false,
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          dispatched: true,
        }
      }
      const res = await this.request(input.url, { method, headers: input.headers, signal })
      return {
        status: res.status,
        ok: res.ok,
        url: input.url,
        headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
        bodyText: await res.text(),
        dispatched: true,
      }
    }
    if (
      (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/xlive/web-room/v1/index/getInfoByUser' && method === 'GET')
      || (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/msg/send' && method === 'POST')
    ) {
      const res = await this.request(input.url, {
        method,
        headers: input.headers,
        ...(typeof input.body === 'string' ? { body: input.body } : {}),
        signal,
      })
      const headers: Record<string, string> = {}
      res.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
      return {
        status: res.status,
        ok: res.ok,
        url: input.url,
        headers,
        bodyText: await res.text(),
        dispatched: true,
      }
    }
    return null
  }

  snapshot() {
    return {
      scenario: this.scenario,
      roomInfoRequests: this.roomInfoRequests,
      sent: this.sent.map(item => ({ ...item })),
    }
  }
}
