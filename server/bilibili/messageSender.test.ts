import { describe, expect, it, vi } from 'vitest'
import type { ProxyConfig } from '../config'
import { BilibiliMessageSender } from './messageSender'
import {
  BILIBILI_MESSAGE_DEFAULT_LIMIT,
  bilibiliCredentialStatus,
  bilibiliEmoteUnique,
  bilibiliMessageReply,
  bilibiliMessageRoom,
  bilibiliMessageText,
} from '../../src/core/bilibiliMessage'

const TEST_PROXY: ProxyConfig = {
  enabled: true,
  hosts: ['api.bilibili.com', 'api.live.bilibili.com'],
  allowNonStandardPorts: false,
  maxRedirects: 0,
  requestTimeoutMs: 15_000,
}

const NAV_OK = {
  code: 0,
  data: {
    isLogin: true,
    mid: 42001,
    uname: '测试UP',
    wbi_img: {
      img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
    },
  },
}

const VALID_COOKIE = 'SESSDATA=session-token-1; DedeUserID=42001; bili_jct=csrf-token-abc'

function createSender(options: {
  cookie?: string | ((url: string) => Promise<string>)
  now?: () => number
  isLoginBusy?: () => boolean
  fetchImpl: typeof fetch
}) {
  const { cookie } = options
  const cookieHeader: (url: string) => Promise<string> = typeof cookie === 'function'
    ? cookie
    : async () => cookie ?? VALID_COOKIE
  return new BilibiliMessageSender({
    proxy: TEST_PROXY,
    cookieHeader,
    now: options.now,
    isLoginBusy: options.isLoginBusy,
    resolve: async () => ['93.184.216.34'],
    fetchImpl: options.fetchImpl,
  })
}

describe('bilibiliMessage validation', () => {
  it('validates code-point lengths including CJK and emoji without false blocks', () => {
    expect(bilibiliMessageText('  你好世界😀  ', 5)).toBe('你好世界😀')
    expect(bilibiliMessageText('你好世界😀!', 5)).toBeNull()
    expect(bilibiliMessageText('   ')).toBeNull()
    expect(bilibiliMessageText('bad\nline')).toBeNull()
    expect(bilibiliMessageText('lone\ud800surrogate')).toBeNull()
    expect(bilibiliMessageRoom('bilibili:600001')).toBe(true)
    expect(bilibiliMessageRoom('bilibili:0')).toBe(false)
    expect(bilibiliMessageRoom('douyin:123')).toBe(false)
    expect(bilibiliMessageReply({ mid: '12345', dmid: 'dm_abc-01' })).toEqual({ mid: '12345', dmid: 'dm_abc-01' })
    expect(bilibiliMessageReply({ mid: 'bad', dmid: 'dm_abc-01' })).toBeNull()
    expect(bilibiliCredentialStatus(VALID_COOKIE)).toEqual({ canSend: true })
    expect(bilibiliCredentialStatus('SESSDATA=s; DedeUserID=42001')).toEqual({
      canSend: false,
      missingCredentialFields: ['bili_jct'],
    })
    expect(bilibiliEmoteUnique('room_600001_2')).toBe('room_600001_2')
    expect(bilibiliEmoteUnique('official_147')).toBe('official_147')
    expect(bilibiliEmoteUnique('upower_[测试UP_打call]')).toBe('upower_[测试UP_打call]')
    expect(bilibiliEmoteUnique('not a valid emote')).toBeNull()
    expect(bilibiliEmoteUnique('普通汉字文本')).toBeNull()
    expect(bilibiliEmoteUnique('singleword')).toBeNull()
    expect(bilibiliEmoteUnique('room_1_2;evil=1')).toBeNull()
    expect(bilibiliEmoteUnique('https://evil.invalid/x')).toBeNull()
  })
})

describe('BilibiliMessageSender', () => {
  it('reports signed-out, missing bili_jct, and authenticated state with WBI-signed getInfoByUser length', async () => {
    const requests: string[] = []
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      requests.push(url)
      if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) {
        return Response.json(NAV_OK)
      }
      if (url.startsWith('https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByUser')) {
        const parsed = new URL(url)
        expect(parsed.searchParams.get('room_id')).toBe('600001')
        expect(parsed.searchParams.get('wts')).toMatch(/^\d+$/)
        expect(parsed.searchParams.get('w_rid')).toMatch(/^[0-9a-f]{32}$/)
        return Response.json({ code: 0, data: { property: { danmu: { length: 30 } } } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const signedOut = createSender({ cookie: '', fetchImpl })
    expect(await signedOut.state('bilibili:600001')).toMatchObject({
      platform: 'bilibili',
      loggedIn: false,
      canSend: false,
      loginState: 'signed-out',
    })

    const missingCsrf = createSender({ cookie: 'SESSDATA=s; DedeUserID=42001', fetchImpl })
    expect(await missingCsrf.state('bilibili:600001')).toMatchObject({
      loggedIn: true,
      canSend: false,
      uid: '42001',
      missingCredentialFields: ['bili_jct'],
    })

    const ready = createSender({ fetchImpl })
    expect(await ready.state('bilibili:600001')).toMatchObject({
      loggedIn: true,
      canSend: true,
      uid: '42001',
      nickname: '测试UP',
      maxLength: 30,
    })
    expect(requests.some(url => url.includes('getInfoByUser'))).toBe(true)
  })

  it('falls back to BILIBILI_MESSAGE_DEFAULT_LIMIT (20) without blocking valid sends when getInfoByUser fails with -352', async () => {
    let sendCalls = 0
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) return Response.json(NAV_OK)
      if (url.includes('getInfoByUser')) return Response.json({ code: -352, message: '风控校验失败' })
      if (url === 'https://api.live.bilibili.com/msg/send') {
        sendCalls++
        return Response.json({ code: 0, message: '', msg: '', data: {} })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const sender = createSender({ fetchImpl })
    const state = await sender.state('bilibili:600001')
    expect(state.canSend).toBe(true)
    expect(state.maxLength).toBe(BILIBILI_MESSAGE_DEFAULT_LIMIT)

    const tooLong = await sender.send({ room: 'bilibili:600001', text: '一'.repeat(21), expectedUid: '42001' })
    expect(tooLong.status).toBe('failed')
    expect(tooLong.message).toContain('最多 20 字')
    expect(sendCalls).toBe(0)

    const result = await sender.send({ room: 'bilibili:600001', text: '测试弹幕', expectedUid: '42001' })
    expect(result.status).toBe('accepted')
    expect(result.diagnostic).toEqual({ reason: 'receipt-received', httpStatus: 200, platformCode: 0 })
    expect(sendCalls).toBe(1)
  })

  it('sends form-urlencoded body with optional native reply fields and extracts id_str when present', async () => {
    let capturedBody = ''
    let capturedHeaders = new Headers()
    let now = 1_700_000_000_000
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) return Response.json(NAV_OK)
      if (url === 'https://api.live.bilibili.com/msg/send') {
        expect(init?.method).toBe('POST')
        capturedBody = String(init?.body ?? '')
        capturedHeaders = new Headers(init?.headers)
        return Response.json({
          code: 0,
          message: '',
          msg: '',
          data: { mode_info: { extra: JSON.stringify({ id_str: 'dm_reply_99' }) } },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const sender = createSender({ fetchImpl, now: () => now })
    const result = await sender.send({
      room: 'bilibili:600001',
      text: '收到',
      expectedUid: '42001',
      reply: { mid: '88888', dmid: 'origin_dmid_1' },
    })

    expect(result.status).toBe('accepted')
    expect(result.messageId).toBe('dm_reply_99')
    expect(result.nextAllowedAt).toBe(now + 5_000)
    expect(capturedHeaders.get('content-type')).toBe('application/x-www-form-urlencoded; charset=UTF-8')
    expect(capturedHeaders.get('origin')).toBe('https://live.bilibili.com')
    expect(capturedHeaders.get('referer')).toBe('https://live.bilibili.com/600001')

    const params = new URLSearchParams(capturedBody)
    expect(params.get('roomid')).toBe('600001')
    expect(params.get('msg')).toBe('收到')
    expect(params.get('csrf')).toBe('csrf-token-abc')
    expect(params.get('csrf_token')).toBe('csrf-token-abc')
    expect(params.get('reply_mid')).toBe('88888')
    expect(params.get('reply_attr')).toBe('0')
    expect(params.get('replay_dmid')).toBe('origin_dmid_1')

    // Enforces fixed 5s cooldown immediately after dispatch.
    now += 2_000
    const cooled = await sender.send({ room: 'bilibili:600001', text: '第二条', expectedUid: '42001' })
    expect(cooled.status).toBe('waiting-user')
    expect(cooled.nextAllowedAt).toBe(1_700_000_005_000)

    // Sends whole-image sticker emote (`dm_type=1`) once cooldown expires.
    now += 4_000
    const sticker = await sender.send({ room: 'bilibili:600001', text: 'room_600001_88', expectedUid: '42001', dmType: 1 })
    expect(sticker.status).toBe('accepted')
    const stickerParams = new URLSearchParams(capturedBody)
    expect(stickerParams.get('msg')).toBe('room_600001_88')
    expect(stickerParams.get('dm_type')).toBe('1')
    expect(stickerParams.get('reply_mid')).toBeNull()
  })

  it('treats code=0 with non-empty message/msg as not accepted and never retries', async () => {
    const cases: Array<{ payload: Record<string, unknown>; status: 'failed' | 'waiting-user'; reason: string }> = [
      { payload: { code: 0, message: 'f', msg: 'f' }, status: 'failed', reason: 'silent-filtered' },
      { payload: { code: 0, message: 'fire', msg: 'fire' }, status: 'failed', reason: 'silent-filtered' },
      { payload: { code: 0, message: 'k', msg: 'k' }, status: 'failed', reason: 'silent-filtered' },
      { payload: { code: 0, message: 'msg repeat', msg: 'msg repeat' }, status: 'failed', reason: 'silent-filtered' },
      { payload: { code: 0, message: 'max limit exceeded', msg: '' }, status: 'failed', reason: 'silent-filtered' },
      { payload: { code: 0, message: '', msg: 'msg in 1s' }, status: 'waiting-user', reason: 'rate-limited' },
    ]
    for (const item of cases) {
      let sendCalls = 0
      const sender = createSender({
        fetchImpl: async input => {
          const url = String(input)
          if (url.includes('/nav')) return Response.json(NAV_OK)
          sendCalls++
          return Response.json(item.payload)
        },
      })
      const result = await sender.send({ room: 'bilibili:600001', text: '测试', expectedUid: '42001' })
      expect(sendCalls).toBe(1)
      expect(result.status).toBe(item.status)
      expect(result.diagnostic?.reason).toBe(item.reason)
    }
  })

  it('maps verified error codes precisely and sanitizes unknown non-zero codes', async () => {
    const cases: Array<{ code: number; reason: string; match: RegExp }> = [
      { code: -101, reason: 'login-required', match: /登录已失效/ },
      { code: -111, reason: 'csrf-invalid', match: /CSRF/ },
      { code: -400, reason: 'platform-rejected', match: /请求参数/ },
      { code: 10031, reason: 'rate-limited', match: /频率过快/ },
      { code: 1003212, reason: 'length-exceeded', match: /字数限制/ },
      { code: 10030, reason: 'platform-rejected', match: /错误码 10030/ },
    ]
    for (const item of cases) {
      const sender = createSender({
        fetchImpl: async input => {
          const url = String(input)
          if (url.includes('/nav')) return Response.json(NAV_OK)
          return Response.json({ code: item.code, message: 'RAW_SENSITIVE_UPSTREAM_TEXT_XYZ' })
        },
      })
      const result = await sender.send({ room: 'bilibili:600001', text: '测试', expectedUid: '42001' })
      expect(result.status).toBe('waiting-user')
      expect(result.diagnostic).toEqual({ reason: item.reason, httpStatus: 200, platformCode: item.code })
      expect(result.message).toMatch(item.match)
      expect(result.message).not.toContain('RAW_SENSITIVE_UPSTREAM_TEXT_XYZ')
    }
  })

  it('handles HTTP 429 retry-after and post-dispatch network failure without retrying', async () => {
    let now = 1_700_000_000_000
    let sendCalls = 0
    const rateLimitedSender = createSender({
      now: () => now,
      fetchImpl: async input => {
        if (String(input).includes('/nav')) return Response.json(NAV_OK)
        sendCalls++
        return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '12' } })
      },
    })
    const res429 = await rateLimitedSender.send({ room: 'bilibili:600001', text: '测试', expectedUid: '42001' })
    expect(sendCalls).toBe(1)
    expect(res429.status).toBe('waiting-user')
    expect(res429.diagnostic?.reason).toBe('rate-limited')
    expect(res429.nextAllowedAt).toBe(now + 12_000)

    let failedCalls = 0
    const dropSender = createSender({
      now: () => now,
      fetchImpl: async input => {
        if (String(input).includes('/nav')) return Response.json(NAV_OK)
        failedCalls++
        throw new Error('socket hang up')
      },
    })
    const dropped = await dropSender.send({ room: 'bilibili:600001', text: '测试', expectedUid: '42001' })
    expect(failedCalls).toBe(1)
    expect(dropped.status).toBe('waiting-user')
    expect(dropped.message).toContain('未能确认发送结果')
  })

  it('cancels an unresolved POST during account invalidation without starting cooldown', async () => {
    let beginLookup!: () => void
    let releaseLookup!: (addresses: string[]) => void
    const lookupStarted = new Promise<void>(resolve => { beginLookup = resolve })
    const lookup = new Promise<string[]>(resolve => { releaseLookup = resolve })
    const post = vi.fn(() => Response.json({ code: 0, data: {} }))
    const sender = new BilibiliMessageSender({
      proxy: TEST_PROXY,
      cookieHeader: async () => VALID_COOKIE,
      network: () => ({ route: async () => ({ kind: 'direct' }) }),
      resolve: async host => {
        if (host === 'api.live.bilibili.com') {
          beginLookup()
          return lookup
        }
        return ['93.184.216.34']
      },
      fetchImpl: async (_url, init) => init?.method === 'POST' ? post() : Response.json(NAV_OK),
    })
    const input = { room: 'bilibili:600001', text: '测试弹幕', expectedUid: '42001' }
    const pending = sender.send(input)
    await lookupStarted
    sender.invalidate()
    await expect(pending).resolves.toMatchObject({ status: 'failed', nextAllowedAt: null })
    releaseLookup(['93.184.216.34'])
    await expect(sender.send(input)).resolves.toMatchObject({ status: 'accepted' })
    expect(post).toHaveBeenCalledOnce()
  })

  it('enforces cached room length limit locally and clears cache on invalidate()', async () => {
    let navCalls = 0
    const sendSpy = vi.fn()
    const sender = createSender({
      fetchImpl: async input => {
        const url = String(input)
        if (url.includes('/nav')) { navCalls++; return Response.json(NAV_OK) }
        if (url.includes('getInfoByUser')) return Response.json({ code: 0, data: { property: { danmu: { length: 5 } } } })
        sendSpy()
        return Response.json({ code: 0, message: '', msg: '', data: {} })
      },
    })
    await sender.state('bilibili:600001')
    const blocked = await sender.send({ room: 'bilibili:600001', text: '一二三四五六', expectedUid: '42001' })
    expect(blocked.status).toBe('failed')
    expect(blocked.message).toContain('最多 5 字')
    expect(sendSpy).not.toHaveBeenCalled()

    sender.invalidate()
    await sender.state('bilibili:600001')
    expect(navCalls).toBe(2)
  })

  it('clears cooldown on invalidate(), scopes send cooldown per room, and does not penalize 1003212 length rejection', async () => {
    let now = 1_700_000_000_000
    let currentAccount = 'A'
    const sender = createSender({
      now: () => now,
      cookie: async () => currentAccount === 'A'
        ? VALID_COOKIE
        : 'SESSDATA=session-token-2; DedeUserID=99002; bili_jct=csrf-token-2',
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/nav')) {
          return Response.json(currentAccount === 'A'
            ? NAV_OK
            : { ...NAV_OK, data: { ...NAV_OK.data, mid: 99002, uname: '新账号B' } })
        }
        const params = new URLSearchParams(String(init?.body ?? ''))
        if (params.get('msg') === '超长被拒') {
          return Response.json({ code: 1003212, message: '超出字数上限' })
        }
        if (currentAccount === 'A' && params.get('roomid') === '600009') {
          return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '300' } })
        }
        return Response.json({ code: 0, message: '', msg: '', data: {} })
      },
    })

    // 1. 1003212 does not impose a 5s cooldown in the same room.
    const lengthErr = await sender.send({ room: 'bilibili:600001', text: '超长被拒', expectedUid: '42001' })
    expect(lengthErr.diagnostic?.reason).toBe('length-exceeded')
    expect(lengthErr.nextAllowedAt).toBeNull()
    const retryShort = await sender.send({ room: 'bilibili:600001', text: '短句', expectedUid: '42001' })
    expect(retryShort.status).toBe('accepted')

    // 2. Normal 5s cooldown in room 600001 does not block sending in room 600002.
    now += 1_000
    const blockedSameRoom = await sender.send({ room: 'bilibili:600001', text: '同房冷却', expectedUid: '42001' })
    expect(blockedSameRoom.status).toBe('waiting-user')
    const otherRoom = await sender.send({ room: 'bilibili:600002', text: '跨房正常', expectedUid: '42001' })
    expect(otherRoom.status).toBe('accepted')

    // 3. HTTP 429 300s cooldown on account A is cleared when switching to account B via invalidate().
    const rateLimited = await sender.send({ room: 'bilibili:600009', text: '触发限流', expectedUid: '42001' })
    expect(rateLimited.nextAllowedAt).toBe(now + 300_000)
    currentAccount = 'B'
    sender.invalidate()
    const newAccountSend = await sender.send({ room: 'bilibili:600009', text: '新号畅通', expectedUid: '99002' })
    expect(newAccountSend.status).toBe('accepted')
  })

  it('rejects cross-subdomain SESSDATA/bili_jct mismatches, compacts >32KB accessory cookies, and preserves 64-bit UIDs', async () => {
    // 1. Cross-subdomain mismatch between api.bilibili.com and api.live.bilibili.com
    const mismatched = createSender({
      cookie: async url => url.includes('api.bilibili.com')
        ? 'SESSDATA=nav-sess-A; DedeUserID=42001; bili_jct=csrf-A'
        : 'SESSDATA=live-sess-B; DedeUserID=42001; bili_jct=csrf-A',
      fetchImpl: async input => {
        if (String(input).includes('/nav')) return Response.json(NAV_OK)
        throw new Error('Must not call send on cross-subdomain mismatch')
      },
    })
    const mismatchState = await mismatched.state('bilibili:600001')
    expect(mismatchState.canSend).toBe(false)
    expect(mismatchState.detail?.code).toBe('bilibili-credential-mismatch')
    const mismatchSend = await mismatched.send({ room: 'bilibili:600001', text: '测试', expectedUid: '42001' })
    expect(mismatchSend.status).toBe('waiting-user')
    expect(mismatchSend.detail?.code).toBe('bilibili-credential-mismatch')

    // 2. >32KB accessory cookies + 64-bit UID > Number.MAX_SAFE_INTEGER + cross-room sticker block
    const bigUid = '349312345678901234'
    const hugeAccessory = Array.from({ length: 20 }, (_, index) => `track_${index}=${'x'.repeat(2400)}`).join('; ')
    const hugeHeader = `${hugeAccessory}; SESSDATA=sess-64; DedeUserID=${bigUid}; bili_jct=csrf-64`
    expect(hugeHeader.length).toBeGreaterThan(45_000)

    let outboundCookieLength = 0
    const bigSender = createSender({
      cookie: hugeHeader,
      fetchImpl: async (input, init) => {
        const url = String(input)
        outboundCookieLength = Math.max(outboundCookieLength, (new Headers(init?.headers).get('cookie') ?? '').length)
        if (url.includes('/nav')) {
          return new Response(
            `{"code":0,"data":{"isLogin":true,"mid":${bigUid},"uname":"大号用户","wbi_img":{"img_url":"https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"}}}`,
            { headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.includes('getInfoByUser')) {
          return Response.json({ code: 0, data: { property: { danmu: { length: 30 } } } })
        }
        return Response.json({ code: 0, message: '', msg: '', data: {} })
      },
    })

    const bigState = await bigSender.state('bilibili:600001')
    expect(bigState).toMatchObject({ loggedIn: true, canSend: true, uid: bigUid, maxLength: 30 })
    expect(outboundCookieLength).toBeLessThanOrEqual(8_192)

    const crossRoomSticker = await bigSender.send({
      room: 'bilibili:600001',
      text: 'room_999999_2',
      expectedUid: bigUid,
      dmType: 1,
    })
    expect(crossRoomSticker.status).toBe('failed')

    const validBigSend = await bigSender.send({ room: 'bilibili:600001', text: '64位账号正常发送', expectedUid: bigUid })
    expect(validBigSend.status).toBe('accepted')
  })
})
