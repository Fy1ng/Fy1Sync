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
      if (url.startsWith('https://api.live.bilibili.com/msg/send')) {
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

  it('sends WBI-signed form-urlencoded body with optional native reply fields and extracts id_str when present', async () => {
    let capturedUrl = ''
    let capturedBody = ''
    let capturedHeaders = new Headers()
    let now = 1_700_000_000_000
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) return Response.json(NAV_OK)
      if (url.startsWith('https://api.live.bilibili.com/msg/send')) {
        expect(init?.method).toBe('POST')
        capturedUrl = url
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

    const parsedUrl = new URL(capturedUrl)
    expect(parsedUrl.origin).toBe('https://api.live.bilibili.com')
    expect(parsedUrl.pathname).toBe('/msg/send')
    expect(parsedUrl.searchParams.get('web_location')).toBe('444.8')
    expect(parsedUrl.searchParams.get('wts')).toBe('1700000000')
    expect(parsedUrl.searchParams.get('w_rid')).toMatch(/^[0-9a-f]{32}$/)

    const params = new URLSearchParams(capturedBody)
    expect(params.get('roomid')).toBe('600001')
    expect(params.get('msg')).toBe('收到')
    expect(params.get('rnd')).toBe('1700000000')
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

    // Falls back to bare /msg/send when /nav omits wbi_img.
    let unsignedUrl = ''
    const unsignedSender = createSender({
      fetchImpl: async input => {
        const url = String(input)
        if (url.includes('/nav')) return Response.json({ code: 0, data: { isLogin: true, mid: 42001, uname: '测试UP' } })
        unsignedUrl = url
        return Response.json({ code: 0, message: '', msg: '', data: {} })
      },
    })
    expect((await unsignedSender.send({ room: 'bilibili:600001', text: '无WBI回退', expectedUid: '42001' })).status).toBe('accepted')
    expect(unsignedUrl).toBe('https://api.live.bilibili.com/msg/send')
  })

  it('classifies code=0 silent-filter tokens with allowlisted filterType, accepts harmless ok placeholders, and never echoes raw upstream text', async () => {
    const filterCases: Array<{
      payload: Record<string, unknown>
      status: 'failed' | 'waiting-user'
      reason: string
      filterType?: string
      messageMatch: RegExp
    }> = [
      {
        payload: { code: 0, message: 'f', msg: 'f' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'global-keyword',
        messageMatch: /全站敏感词.*已被平台过滤.*非软件故障/,
      },
      {
        payload: { code: 0, message: '0', msg: 'f' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'global-keyword',
        messageMatch: /全站敏感词.*非软件故障/,
      },
      {
        payload: { code: 0, message: 'fire', msg: 'fire' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'prohibited-word',
        messageMatch: /违禁词限制.*非软件故障/,
      },
      {
        payload: { code: 0, message: 'k', msg: 'k' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'room-keyword',
        messageMatch: /当前直播间屏蔽词.*已被房间过滤.*非软件故障/,
      },
      {
        payload: { code: 0, message: 'msg repeat', msg: 'msg repeat' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'repeat',
        messageMatch: /近期发言重复/,
      },
      {
        payload: { code: 0, message: 'max limit exceeded', msg: '' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'limit-exceeded',
        messageMatch: /发言上限限制/,
      },
      {
        payload: { code: 0, message: 'RAW_UPSTREAM_FILTER_SECRET_999', msg: 'RAW_UPSTREAM_FILTER_SECRET_999' },
        status: 'failed',
        reason: 'silent-filtered',
        filterType: 'unknown',
        messageMatch: /已被哔哩哔哩平台过滤.*非软件故障/,
      },
      {
        payload: { code: 0, message: '', msg: 'msg in 1s' },
        status: 'waiting-user',
        reason: 'rate-limited',
        messageMatch: /发送间隔过短/,
      },
    ]
    for (const item of filterCases) {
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
      expect(result.diagnostic?.filterType).toBe(item.filterType)
      expect(result.detail).toMatchObject({
        reason: item.reason,
        ...(item.filterType ? { filterType: item.filterType } : {}),
      })
      expect(result.message).toMatch(item.messageMatch)
      expect(result.message).not.toContain('RAW_UPSTREAM_FILTER_SECRET_999')
      expect(JSON.stringify(result)).not.toContain('RAW_UPSTREAM_FILTER_SECRET_999')
    }

    // Harmless Bilibili success placeholders (`"0"`, `"ok"`, `"success"`) must be accepted.
    for (const okPayload of [
      { code: 0, message: '0', msg: '0', data: {} },
      { code: 0, message: 'ok', msg: '', data: {} },
      { code: 0, message: 'OK', msg: 'success', data: {} },
      { code: 0, message: '', msg: 'SUCCESS', data: {} },
    ]) {
      const sender = createSender({
        fetchImpl: async input => String(input).includes('/nav') ? Response.json(NAV_OK) : Response.json(okPayload),
      })
      const result = await sender.send({ room: 'bilibili:600001', text: '正常弹幕', expectedUid: '42001' })
      expect(result.status).toBe('accepted')
      expect(result.diagnostic).toEqual({ reason: 'receipt-received', httpStatus: 200, platformCode: 0 })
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
    expect(res429.detail).toMatchObject({ reason: 'rate-limited', status: 429 })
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

  it('parses GetDMConfigByGroup with 6-digit hex zero-padding, syncs AjaxSetConfig under the shared write lock, and invalidates dirty colors on timeout', async () => {
    let now = 1_700_000_000_000
    let failSetConfigAfterDispatch = false
    let rejectColorLocked = false
    const configCalls: Array<{ roomId: string; color: string }> = []
    const sendCalls: Array<{ msg: string; color: string }> = []
    let holdFirstSend: (() => void) | null = null

    const sender = createSender({
      now: () => now,
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/nav')) return Response.json(NAV_OK)
        if (url.includes('getInfoByUser')) {
          return Response.json({ code: 0, data: { property: { danmu: { length: 30, color: 16777215 } } } })
        }
        if (url.includes('GetDMConfigByGroup')) {
          return Response.json({
            code: 0,
            data: {
              group: [
                {
                  name: '航',
                  sort: 2,
                  color: [
                    { name: '大航海粉', color: '16738740', color_hex: 'ff69b4', status: 0 },
                  ],
                },
                {
                  name: '普',
                  sort: 1,
                  color: [
                    { name: '白色', color: '16777215', color_hex: 'ffffff', status: 1 },
                    { name: '青色', color: '65532', color_hex: 'fffc', status: 1 },
                  ],
                },
              ],
            },
          })
        }
        if (url.includes('AjaxSetConfig')) {
          const params = new URLSearchParams(String(init?.body ?? ''))
          configCalls.push({ roomId: params.get('room_id') ?? '', color: params.get('color') ?? '' })
          if (failSetConfigAfterDispatch) {
            throw new Error('simulated network drop after dispatch')
          }
          if (rejectColorLocked) {
            return Response.json({ code: -500, message: '未解锁' })
          }
          return Response.json({ code: 0, message: 'ok', data: {} })
        }
        if (url.includes('/msg/send')) {
          const params = new URLSearchParams(String(init?.body ?? ''))
          sendCalls.push({ msg: params.get('msg') ?? '', color: params.get('color') ?? '' })
          if (params.get('msg') === '占位锁') {
            await new Promise<void>(resolve => { holdFirstSend = resolve })
          }
          return Response.json({ code: 0, message: '', msg: '', data: {} })
        }
        throw new Error(`Unexpected URL ${url}`)
      },
    })

    // 1. GetDMConfigByGroup sorts groups by sort, zero-pads 65532 -> #00fffc, and preserves lock status.
    const palette = await sender.getDanmakuColors('bilibili:600001')
    expect(palette.verified).toBe(true)
    expect(palette.activeColor).toBe(16777215)
    expect(palette.options.map(item => ({ value: item.value, hex: item.hex, unlocked: item.unlocked }))).toEqual([
      { value: 16777215, hex: '#ffffff', unlocked: true },
      { value: 65532, hex: '#00fffc', unlocked: true },
      { value: 16738740, hex: '#ff69b4', unlocked: false },
    ])

    // 2. setDanmakuColor posts 0x00fffc without starting a send cooldown; subsequent send reuses cached color cleanly.
    const setRes = await sender.setDanmakuColor({ room: 'bilibili:600001', expectedUid: '42001', color: 65532 })
    expect(setRes).toMatchObject({ status: 'succeeded', color: 65532 })
    expect(configCalls).toEqual([{ roomId: '600001', color: '0x00fffc' }])

    const sendSameColor = await sender.send({ room: 'bilibili:600001', text: '青色弹幕', expectedUid: '42001', color: 65532 })
    expect(sendSameColor.status).toBe('accepted')
    expect(configCalls).toHaveLength(1) // Already synced!
    expect(sendCalls[0]).toEqual({ msg: '青色弹幕', color: '65532' })

    // 3. Shared write lock rejects concurrent setDanmakuColor while send() is in flight.
    now += 6_000
    const slowSend = sender.send({ room: 'bilibili:600001', text: '占位锁', expectedUid: '42001', color: 65532 })
    await vi.waitFor(() => expect(holdFirstSend).not.toBeNull())
    const concurrentSet = await sender.setDanmakuColor({ room: 'bilibili:600001', expectedUid: '42001', color: 16777215 })
    expect(concurrentSet.status).toBe('waiting-user')
    holdFirstSend!()
    expect((await slowSend).status).toBe('accepted')

    // 4. Uncertain AjaxSetConfig invalidates activeColor so even a default white send forces AjaxSetConfig resync!
    now += 6_000
    failSetConfigAfterDispatch = true
    const uncertainSet = await sender.setDanmakuColor({ room: 'bilibili:600001', expectedUid: '42001', color: 16777215 })
    expect(uncertainSet.status).toBe('waiting-user')
    failSetConfigAfterDispatch = false
    const whiteResyncSend = await sender.send({ room: 'bilibili:600001', text: '恢复白色', expectedUid: '42001', color: 16777215 })
    expect(whiteResyncSend.status).toBe('accepted')
    expect(configCalls.at(-1)).toEqual({ roomId: '600001', color: '0xffffff' })

    // 5. Locked color rejection (-500) aborts BEFORE /msg/send.
    now += 6_000
    rejectColorLocked = true
    const sendCountBefore = sendCalls.length
    const lockedSend = await sender.send({ room: 'bilibili:600001', text: '未解锁粉', expectedUid: '42001', color: 16738740 })
    expect(lockedSend).toMatchObject({ status: 'failed', diagnostic: { reason: 'color-not-unlocked', platformCode: -500 } })
    expect(sendCalls).toHaveLength(sendCountBefore)
  })

  it('scopes Bilibili color cookies strictly by URL path, omits activeColor from state(), and never lets GET clear dirty writes', async () => {
    let now = 5_000_000
    const seenCookies: Array<{ url: string; cookie: string }> = []
    let failSetAfterDispatch = false
    let xliveMissingCsrf = false
    const configCalls: string[] = []
    const sender = createSender({
      now: () => now,
      cookie: async (url) => {
        if (url.includes('/msg/send')) {
          return 'SESSDATA=secret-sess; DedeUserID=42001; bili_jct=csrf-tok; msg_only=path-scoped-secret'
        }
        if (url.includes('/xlive/')) {
          return xliveMissingCsrf
            ? 'SESSDATA=secret-sess; DedeUserID=42001'
            : 'SESSDATA=secret-sess; DedeUserID=42001; bili_jct=csrf-tok'
        }
        return 'SESSDATA=secret-sess; DedeUserID=42001; bili_jct=csrf-tok'
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        seenCookies.push({ url, cookie: new Headers(init?.headers).get('cookie') ?? '' })
        if (url.includes('/nav')) return Response.json(NAV_OK)
        if (url.includes('getInfoByUser')) {
          return Response.json({ code: 0, data: { property: { danmu: { length: 30, color: 16777215 } } } })
        }
        if (url.includes('GetDMConfigByGroup')) {
          return Response.json({
            code: 0,
            data: {
              group: [{
                name: '普',
                sort: 1,
                color: [
                  { name: '白色', color: '16777215', color_hex: 'ffffff', status: 1 },
                  { name: '青色', color: '65532', color_hex: '00fffc', status: 1 },
                ],
              }],
            },
          })
        }
        if (url.includes('AjaxSetConfig')) {
          const params = new URLSearchParams(String(init?.body ?? ''))
          configCalls.push(params.get('color') ?? '')
          if (failSetAfterDispatch) throw new Error('post-dispatch-timeout')
          return Response.json({ code: 0, message: 'ok', data: {} })
        }
        if (url.includes('/msg/send')) return Response.json({ code: 0, message: '', msg: '', data: {} })
        throw new Error(`Unexpected URL ${url}`)
      },
    })

    // 1) state() never exposes room activeColor (prevents start-window bypass).
    const state = await sender.state('bilibili:600001')
    expect(state.maxLength).toBe(30)
    expect('activeColor' in state).toBe(false)

    // 2) /xlive/ requests never receive /msg/send-scoped cookies.
    const palette = await sender.getDanmakuColors('bilibili:600001')
    expect(palette.verified).toBe(true)
    expect(palette.activeColor).toBe(16777215)
    expect(seenCookies.filter(item => item.url.includes('/xlive/')).every(item => !item.cookie.includes('msg_only'))).toBe(true)

    // 3) Uncertain AjaxSetConfig stays dirty even if a concurrent/subsequent GET getInfoByUser returns old white
    //    AND when /msg/send and /xlive/ have distinct path-scoped bili_jct cookies (nav has no bili_jct);
    //    palette omits activeColor while dirty, and next default-white send STILL resyncs AjaxSetConfig(0xffffff).
    failSetAfterDispatch = true
    const uncertain = await sender.setDanmakuColor({ room: 'bilibili:600001', expectedUid: '42001', color: 65532 })
    expect(uncertain.status).toBe('waiting-user')
    failSetAfterDispatch = false
    await sender.state('bilibili:600001', undefined, true)
    const dirtyPalette = await sender.getDanmakuColors('bilibili:600001')
    expect(dirtyPalette.activeColor).toBeUndefined()
    const afterGetSend = await sender.send({ room: 'bilibili:600001', expectedUid: '42001', text: '默认白恢复' })
    expect(afterGetSend.status).toBe('accepted')
    expect(configCalls).toEqual(['0x00fffc', '0xffffff'])

    // 4) Missing bili_jct on /xlive/ path blocks setDanmakuColor without borrowing /msg/send's cookie.
    xliveMissingCsrf = true
    const blocked = await sender.setDanmakuColor({ room: 'bilibili:600001', expectedUid: '42001', color: 65532 })
    expect(blocked.status).toBe('waiting-user')
    expect(configCalls).toHaveLength(2)

    // 5) Distinct path-scoped bili_jct between /msg/send and /xlive/ (with nav omitting bili_jct) still shares dirty tracking.
    const splitCsrfConfigs: Array<{ color: string; csrf: string }> = []
    let failSplitOnce = true
    const splitSender = createSender({
      now: () => now,
      cookie: async (url) => {
        if (url.includes('/nav')) return 'SESSDATA=secret-sess; DedeUserID=42001'
        if (url.includes('/msg/send')) return 'SESSDATA=secret-sess; DedeUserID=42001; bili_jct=send-csrf'
        return 'SESSDATA=secret-sess; DedeUserID=42001; bili_jct=xlive-csrf'
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/nav')) return Response.json(NAV_OK)
        if (url.includes('AjaxSetConfig')) {
          const params = new URLSearchParams(String(init?.body ?? ''))
          splitCsrfConfigs.push({ color: params.get('color') ?? '', csrf: params.get('csrf') ?? '' })
          if (failSplitOnce) { failSplitOnce = false; throw new Error('timeout-after-dispatch') }
          return Response.json({ code: 0, message: 'ok', data: {} })
        }
        if (url.includes('/msg/send')) return Response.json({ code: 0, message: '', msg: '', data: {} })
        throw new Error(`Unexpected URL ${url}`)
      },
    })
    expect((await splitSender.setDanmakuColor({ room: 'bilibili:600001', expectedUid: '42001', color: 65532 })).status).toBe('waiting-user')
    expect((await splitSender.send({ room: 'bilibili:600001', expectedUid: '42001', text: '路径CSRF隔离恢复' })).status).toBe('accepted')
    expect(splitCsrfConfigs).toEqual([
      { color: '0x00fffc', csrf: 'xlive-csrf' },
      { color: '0xffffff', csrf: 'xlive-csrf' },
    ])
  })
})
