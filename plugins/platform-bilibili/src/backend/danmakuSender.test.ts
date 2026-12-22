import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendContext, PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { BilibiliDanmakuSender } from './danmakuSender'

const VALID_COOKIE = 'SESSDATA=sess_abc; DedeUserID=10086; bili_jct=csrf_token_xyz'
const NAV_OK = {
  code: 0,
  data: {
    isLogin: true,
    mid: 10086,
    uname: '测试用户',
    wbi_img: {
      img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
    },
  },
}

function makeResponse(url: string, body: unknown, status = 200, headers: Record<string, string> = {}): PluginNetResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers,
    bodyText: JSON.stringify(body),
    dispatched: true,
  }
}

function createSenderHarness(options: {
  cookie?: string | ((url: string) => string)
  busy?: boolean
  revision?: string
  onNet?: (req: PluginNetRequest) => Promise<PluginNetResponse> | PluginNetResponse
} = {}) {
  let nowMs = 1_750_000_000_000
  let busy = options.busy ?? false
  let revision = options.revision ?? 'rev-1'
  let cookieSource = options.cookie ?? VALID_COOKIE
  const calls: PluginNetRequest[] = []

  const ctx: Pick<PluginBackendContext, 'net' | 'auth'> = {
    net: {
      request: vi.fn(async (req: PluginNetRequest) => {
        calls.push(req)
        if (options.onNet) return options.onNet(req)
        if (req.url.includes('/x/web-interface/nav')) return makeResponse(req.url, NAV_OK)
        if (req.url.includes('getInfoByUser')) {
          return makeResponse(req.url, { code: 0, data: { property: { danmu: { length: 30, color: 0xffffff } } } })
        }
        if (req.url.includes('GetDMConfigByGroup')) {
          return makeResponse(req.url, {
            code: 0,
            data: {
              group: [
                {
                  name: '普',
                  sort: 1,
                  color: [
                    { color: '16777215', name: '白色', status: 1 },
                    { color: '5816798', name: '浅蓝', status: 1 },
                  ],
                },
                {
                  name: '航',
                  sort: 2,
                  color: [{ color: '16711680', name: '舰长红', status: 0 }],
                },
              ],
            },
          })
        }
        if (req.url.includes('AjaxSetConfig')) return makeResponse(req.url, { code: 0 })
        if (req.url.includes('/msg/send')) {
          return makeResponse(req.url, {
            code: 0,
            message: '',
            data: { mode_info: { extra: JSON.stringify({ id_str: 'sent_dm_1' }) } },
          })
        }
        throw new Error(`unexpected url: ${req.url}`)
      }),
    },
    auth: {
      getStatus: vi.fn(async () => ({
        platform: 'bilibili',
        loggedIn: typeof cookieSource === 'string' ? cookieSource.includes('SESSDATA') : true,
        busy,
        revision,
      })),
      getCookieHeader: vi.fn(async (_p, url) => (typeof cookieSource === 'function' ? cookieSource(url) : cookieSource)),
      getAuthorization: vi.fn(async () => null),
      getPlatformCredentials: vi.fn(async () => null),
    },
  }

  const sender = new BilibiliDanmakuSender(ctx, () => nowMs)
  return {
    sender,
    calls,
    advance: (ms: number) => {
      nowMs += ms
    },
    setAuth: (next: { cookie?: string; busy?: boolean; revision?: string }) => {
      if (next.cookie !== undefined) cookieSource = next.cookie
      if (next.busy !== undefined) busy = next.busy
      if (next.revision !== undefined) revision = next.revision
    },
  }
}

describe('BilibiliDanmakuSender', () => {
  it('checks state, room maxLength, missing bili_jct, and invalidates cache on auth change', async () => {
    const h = createSenderHarness()
    const st = await h.sender.getState({ room: 'bilibili:7777' })
    expect(st).toMatchObject({
      platform: 'bilibili',
      loggedIn: true,
      canSend: true,
      uid: '10086',
      nickname: '测试用户',
      maxLength: 30,
    })

    // Missing bili_jct disables sending cleanly
    const noCsrf = createSenderHarness({ cookie: 'SESSDATA=sess_abc; DedeUserID=10086' })
    const csrfState = await noCsrf.sender.getState({ room: 'bilibili:7777' })
    expect(csrfState.loggedIn).toBe(true)
    expect(csrfState.canSend).toBe(false)
    expect(csrfState.missingCredentialFields).toContain('bili_jct')

    const refused = await noCsrf.sender.send({ room: 'bilibili:7777', text: 'hello', expectedUid: '10086' })
    expect(refused.status).toBe('waiting-user')
    expect(noCsrf.calls.filter(c => c.url.includes('/msg/send'))).toHaveLength(0)

    // Invalidation clears cache and re-fetches nav
    const navBefore = h.calls.filter(c => c.url.includes('/nav')).length
    h.sender.invalidate()
    h.setAuth({ revision: 'rev-2' })
    await h.sender.getState({ room: 'bilibili:7777' })
    expect(h.calls.filter(c => c.url.includes('/nav')).length).toBeGreaterThan(navBefore)
  })

  it('sends plain text, reply, and whole-image emote, enforces cooldown, and rejects cross-room stickers', async () => {
    const h = createSenderHarness()
    const plain = await h.sender.send({ room: 'bilibili:7777', text: '666', expectedUid: '10086' })
    expect(plain.status).toBe('accepted')
    expect(plain.messageId).toBe('sent_dm_1')
    expect(plain.diagnostic).toMatchObject({ reason: 'receipt-received', httpStatus: 200, platformCode: 0 })

    // Immediate second send blocked by 5s cooldown without calling /msg/send again
    const sendCountAfterFirst = h.calls.filter(c => c.url.includes('/msg/send')).length
    const cooled = await h.sender.send({ room: 'bilibili:7777', text: 'again', expectedUid: '10086' })
    expect(cooled.status).toBe('waiting-user')
    expect(cooled.nextAllowedAt).toBeGreaterThan(1_750_000_000_000)
    expect(h.calls.filter(c => c.url.includes('/msg/send')).length).toBe(sendCountAfterFirst)

    // Advance past cooldown -> reply send
    h.advance(6_000)
    const reply = await h.sender.send({
      room: 'bilibili:7777',
      text: '回复测试',
      expectedUid: '10086',
      reply: { mid: '20001', dmid: 'dmid_99' },
    })
    expect(reply.status).toBe('accepted')
    const replyCall = h.calls.filter(c => c.url.includes('/msg/send')).at(-1)!
    const replyBody = new URLSearchParams(String(replyCall.body))
    expect(replyBody.get('reply_mid')).toBe('20001')
    expect(replyBody.get('replay_dmid')).toBe('dmid_99')
    expect(replyBody.get('csrf')).toBe('csrf_token_xyz')
    expect(replyCall.url).toContain('w_rid=')

    // Whole-image emote send
    h.advance(6_000)
    const emote = await h.sender.send({
      room: 'bilibili:7777',
      text: 'room_7777_1001',
      expectedUid: '10086',
      dmType: 1,
    })
    expect(emote.status).toBe('accepted')
    const emoteCall = h.calls.filter(c => c.url.includes('/msg/send')).at(-1)!
    expect(new URLSearchParams(String(emoteCall.body)).get('dm_type')).toBe('1')

    // Cross-room sticker rejected pre-flight
    h.advance(6_000)
    const crossRoom = await h.sender.send({
      room: 'bilibili:7777',
      text: 'room_8888_1001',
      expectedUid: '10086',
      dmType: 1,
    })
    expect(crossRoom.status).toBe('failed')
    expect(crossRoom.message).toContain('不属于当前')
  })

  it('classifies all 5 Bilibili silent filter tokens plus msg in 1s and HTTP 429', async () => {
    const cases: Array<[string, string]> = [
      ['f', 'global-keyword'],
      ['k', 'room-keyword'],
      ['fire', 'prohibited-word'],
      ['msg repeat', 'repeat'],
      ['max limit exceeded', 'limit-exceeded'],
    ]

    for (const [token, expectedFilterType] of cases) {
      const h = createSenderHarness({
        onNet: req => {
          if (req.url.includes('/nav')) return makeResponse(req.url, NAV_OK)
          if (req.url.includes('/msg/send')) return makeResponse(req.url, { code: 0, message: token, msg: token })
          throw new Error(`unexpected ${req.url}`)
        },
      })
      const res = await h.sender.send({ room: 'bilibili:7777', text: 'hello', expectedUid: '10086' })
      expect(res.status).toBe('failed')
      expect(res.diagnostic).toMatchObject({
        reason: 'silent-filtered',
        platformCode: 0,
        filterType: expectedFilterType,
      })
    }

    // msg in 1s -> waiting-user rate-limited
    const fast = createSenderHarness({
      onNet: req => {
        if (req.url.includes('/nav')) return makeResponse(req.url, NAV_OK)
        return makeResponse(req.url, { code: 0, message: 'msg in 1s' })
      },
    })
    const fastRes = await fast.sender.send({ room: 'bilibili:7777', text: 'hello', expectedUid: '10086' })
    expect(fastRes.status).toBe('waiting-user')
    expect(fastRes.diagnostic?.reason).toBe('rate-limited')

    // HTTP 429 with Retry-After
    const limited = createSenderHarness({
      onNet: req => {
        if (req.url.includes('/nav')) return makeResponse(req.url, NAV_OK)
        return makeResponse(req.url, {}, 429, { 'retry-after': '20' })
      },
    })
    const limitedRes = await limited.sender.send({ room: 'bilibili:7777', text: 'hello', expectedUid: '10086' })
    expect(limitedRes.status).toBe('waiting-user')
    expect(limitedRes.diagnostic?.reason).toBe('rate-limited')
    expect(limitedRes.nextAllowedAt).toBe(1_750_000_000_000 + 20_000)
  })

  it('fetches color palette, sets room color, handles -500 locked color, and syncs color before send', async () => {
    const h = createSenderHarness()
    const palette = await h.sender.getColors({ room: 'bilibili:7777' })
    expect(palette.verified).toBe(true)
    expect(palette.options[0]).toMatchObject({ value: 0xffffff, name: '默认白色', unlocked: true })
    expect(palette.options.find(o => o.value === 5816798)).toMatchObject({ unlocked: true, group: '普通' })
    expect(palette.options.find(o => o.value === 16711680)).toMatchObject({ unlocked: false, group: '大航海' })

    const setRes = await h.sender.setColor({ room: 'bilibili:7777', expectedUid: '10086', color: 0x58c0de })
    expect(setRes).toMatchObject({ status: 'succeeded', color: 0x58c0de })
    const setCall = h.calls.find(c => c.url.includes('AjaxSetConfig'))!
    expect(new URLSearchParams(String(setCall.body)).get('color')).toBe('0x58c0de')

    // Sending with a different color auto-syncs AjaxSetConfig first
    const sendWithColor = await h.sender.send({
      room: 'bilibili:7777',
      text: '彩色弹幕',
      expectedUid: '10086',
      color: 0x66ccff,
    })
    expect(sendWithColor.status).toBe('accepted')
    expect(h.calls.filter(c => c.url.includes('AjaxSetConfig'))).toHaveLength(2)

    // Locked color (-500) returns failed
    const locked = createSenderHarness({
      onNet: req => {
        if (req.url.includes('/nav')) return makeResponse(req.url, NAV_OK)
        if (req.url.includes('AjaxSetConfig')) return makeResponse(req.url, { code: -500 })
        throw new Error(`unexpected ${req.url}`)
      },
    })
    const lockedRes = await locked.sender.setColor({ room: 'bilibili:7777', expectedUid: '10086', color: 0xff0000 })
    expect(lockedRes.status).toBe('failed')
    expect(lockedRes.message).toContain('尚未解锁')
  })
})
