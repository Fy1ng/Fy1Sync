import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  PluginBackendContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformAuthStatus,
} from '../../../../packages/plugin-sdk'
import { DOUYIN_USER_AGENT } from './constants'
import type { DouyinDanmakuSessionManager } from './danmakuClient'
import { DouyinMessageSender, douyinMessageRoom, douyinMessageText } from './danmakuSender'
import { getDouyinFollowingStatus, readDouyinFollowing } from './followingProvider'
import { createDouyinPlatformProvider } from './index'
import {
  DOUYIN_HTTP_TOKEN_URL,
  DOUYIN_LOGIN_IDENTITY_URL,
  DOUYIN_SIGNING_ORIGIN,
  DOUYIN_SIGNING_TIME_URL,
  douyinCookieFingerprint,
  DouyinSigningResources,
  douyinSm3,
  parseDouyinSigningSnapshot,
  signDouyinHttpQuery,
  type DouyinSigningMaterial,
  type DouyinSigningSnapshot,
} from './httpSigning'
import {
  createDouyinRoomFeaturesHandler,
  DOUYIN_LOTTERY_MAX_BYTES,
  douyinLotteryOfficialUrl,
  parseDouyinLottery,
  readDouyinLottery,
} from './roomFeatures'
import { collectDouyinRoomMetadata, parseDouyinRoomMetadata } from './roomMetadata'

function makeSigningMaterial(
  header: string,
  userAgent = DOUYIN_USER_AGENT,
  accountUid = '12345',
): { material: DouyinSigningMaterial; snapshot: DouyinSigningSnapshot } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString()
  const jwk = publicKey.export({ format: 'jwk' })
  const rawPub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from(jwk.y!, 'base64url'),
  ]).toString('base64')
  const clientCert = `pub.${rawPub}`
  const snapshot: DouyinSigningSnapshot = {
    origin: DOUYIN_SIGNING_ORIGIN,
    accountUid,
    cookieFingerprint: douyinCookieFingerprint(header),
    userAgent,
    cryptData: JSON.stringify({ ec_privateKey: privateKeyPem, ec_publicKey: publicKeyPem }),
    serverData: JSON.stringify({ ticket: 'synthetic-ticket-1', ts_sign: 'ts.2.synthetic', client_cert: clientCert }),
  }
  const material = parseDouyinSigningSnapshot(snapshot, 1_794_384_000_000)
  return { material, snapshot }
}

function makePageHtml(status = 2, webRoom = '100', roomId = '9000000000000000001') {
  const state = {
    roomStore: {
      roomInfo: {
        web_rid: webRoom,
        roomId,
        room: {
          id_str: roomId,
          status,
          title: '测试直播间标题',
          create_time: 1_794_380_000,
          owner: {
            nickname: '测试主播A',
            avatar_thumb: { url_list: ['https://p3-webcast.douyinpic.com/avatar-a.jpeg'] },
          },
          stream_url: {},
        },
      },
    },
  }
  return `<script>self.__pace_f.push(${JSON.stringify([1, `0:${JSON.stringify(['$', 'div', null, { state }])}\n`])});</script>`
}

const senders: DouyinMessageSender[] = []
afterEach(() => {
  senders.splice(0).forEach(s => s.dispose())
  vi.restoreAllMocks()
})

describe('Douyin HTTP signing & crypto material', () => {
  it.each(['', 'abc', 'abcd'.repeat(16), 'x'.repeat(1000)])('SM3 matches Node crypto sm3 for %s', (value) => {
    expect(Buffer.from(douyinSm3(Buffer.from(value))).toString('hex'))
      .toBe(createHash('sm3').update(value).digest('hex'))
  })

  it('produces deterministic A-Bogus for identical inputs and rejects invalid query/entropy', () => {
    const query = 'aid=6383&app_name=douyin_web&room_id=9000000000000000001&content=%E6%B5%8B%E8%AF%95'
    const values = { start: 1_794_384_000_000, end: 1_794_384_000_005, random: [1234, 5678, 9012] as const }
    const sig1 = signDouyinHttpQuery(query, DOUYIN_USER_AGENT, values)
    const sig2 = signDouyinHttpQuery(query, DOUYIN_USER_AGENT, values)
    expect(sig1).toBe(sig2)
    expect(sig1.length).toBeGreaterThan(20)
    expect(signDouyinHttpQuery(`${query}&type=1`, DOUYIN_USER_AGENT, values)).not.toBe(sig1)
    expect(() => signDouyinHttpQuery('', DOUYIN_USER_AGENT, values)).toThrow()
    expect(() => signDouyinHttpQuery('a=1&a_bogus=x', DOUYIN_USER_AGENT, values)).toThrow()
    expect(() => signDouyinHttpQuery(query, DOUYIN_USER_AGENT, { ...values, end: values.start - 1 })).toThrow()
  })
})

describe('Douyin danmaku sender (signing readiness, cooldown, auth-epoch, uncertain outcome)', () => {
  const HEADER = 'sessionid=synthetic-session; msToken=synthetic-token=; UIFID=synthetic-uifid'
  const INPUT = { room: 'douyin:100', text: '测试弹幕 + 😀', expectedUid: '12345' }

  it('validates message text and room format strictly', () => {
    expect(douyinMessageText(' 你好 ')).toBe('你好')
    expect(douyinMessageText('')).toBeNull()
    expect(douyinMessageText('x'.repeat(51))).toBeNull()
    expect(douyinMessageText('a\nb')).toBeNull()
    expect(douyinMessageRoom('douyin:100')).toBe(true)
    expect(douyinMessageRoom('douyin:0')).toBe(false)
    expect(douyinMessageRoom('douyin:18446744073709551616')).toBe(false)
    expect(douyinMessageRoom('100')).toBe(false)
  })

  it('reports canSend=false when signing material is absent and never dispatches chat', async () => {
    const requests: PluginNetRequest[] = []
    const sender = new DouyinMessageSender({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => {
          requests.push(req)
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345', nickname: '测试用户' } }),
            dispatched: true,
          }
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: 'rev-1' })),
        getCookieHeader: vi.fn(async () => HEADER),
        getPlatformCredentials: vi.fn(async () => null),
      },
      now: () => 1_794_384_000_000,
    })
    senders.push(sender)

    expect(await sender.getState()).toMatchObject({
      loggedIn: true,
      canSend: false,
      loginState: 'authenticated',
      uid: '12345',
      detail: { code: 'douyin-signing-material-missing' },
    })

    requests.length = 0
    expect(await sender.send(INPUT)).toMatchObject({
      status: 'waiting-user',
      nextAllowedAt: null,
      detail: { code: 'douyin-signing-material-missing' },
    })
    expect(requests).toHaveLength(0)
  })

  it('sends signed chat with PageGuard + TicketGuard + A-Bogus + msToken bootstrap, enforces cooldown, and invalidates on auth change', async () => {
    const cookieNoToken = 'sessionid=synthetic-session; UIFID=synthetic-uifid'
    const { snapshot } = makeSigningMaterial(cookieNoToken, DOUYIN_USER_AGENT, '12345')
    let now = 1_794_384_000_000
    let authRev = 'rev-1'
    let currentHeader = cookieNoToken
    const chatRequests: PluginNetRequest[] = []
    let tokenBootstraps = 0

    const sender = new DouyinMessageSender({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => {
          if (req.url === DOUYIN_SIGNING_TIME_URL) {
            expect(req.method).toBe('POST')
            expect(req.headers?.Cookie).toBeUndefined()
            return { status: 200, ok: true, url: req.url, headers: { 'bd-ticket-guard-ts': '1794384000' }, bodyText: '', dispatched: true }
          }
          if (req.url === DOUYIN_HTTP_TOKEN_URL) {
            tokenBootstraps++
            expect(req.headers?.Cookie).toBeUndefined()
            return { status: 200, ok: true, url: req.url, headers: { 'x-ms-token': 'a'.repeat(164) }, bodyText: '', dispatched: true }
          }
          if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345', nickname: '抖音测试号' } }),
              dispatched: true,
            }
          }
          if (req.url === 'https://live.douyin.com/100') {
            return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makePageHtml(), dispatched: true }
          }
          if (req.url.startsWith('https://live.douyin.com/webcast/room/chat/')) {
            chatRequests.push(req)
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                status_code: 0,
                data: { msg_id_str: '9000000000000000777', content: INPUT.text, room_id_str: '9000000000000000001' },
              }),
              dispatched: true,
            }
          }
          throw new Error(`Unexpected URL: ${req.url}`)
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: authRev })),
        getCookieHeader: vi.fn(async () => currentHeader),
        // Pass raw DouyinSigningSnapshot to prove snapshot parsing works end-to-end too!
        getPlatformCredentials: async <T = unknown>() => snapshot as unknown as T,
      },
      now: () => now,
      monotonic: () => 1_000,
    })
    senders.push(sender)

    const state = await sender.getState()
    expect(state).toMatchObject({ loggedIn: true, canSend: true, uid: '12345', nickname: '抖音测试号' })

    const result = await sender.send(INPUT)
    expect(result).toMatchObject({
      status: 'accepted',
      messageId: '9000000000000000777',
      nextAllowedAt: now + 5_000,
    })
    expect(tokenBootstraps).toBe(1)
    expect(chatRequests).toHaveLength(1)

    // Verify cryptographic TicketGuard + PageGuard signatures against pinned peer public key!
    const chatReq = chatRequests[0]!
    const chatUrl = new URL(chatReq.url)
    expect(chatUrl.searchParams.get('msToken')).toBe('a'.repeat(164))
    expect(chatUrl.searchParams.get('a_bogus')).toBeTruthy()
    expect(chatReq.headers?.['bd-ticket-guard-version']).toBe('2')
    expect(chatReq.headers?.['bd-ticket-guard-web-sign-type']).toBe('1')
    const clientData = JSON.parse(Buffer.from(chatReq.headers!['bd-ticket-guard-client-data']!, 'base64').toString())
    const pagePair = chatReq.headers!.Cookie!.split(';').map(v => v.trim()).find(v => v.startsWith('bd-web-sign-page-guard='))!
    const pageData = JSON.parse(Buffer.from(decodeURIComponent(pagePair.split('=')[1]!), 'base64').toString())

    const { material } = makeSigningMaterial(cookieNoToken)
    const resources = new DouyinSigningResources({ net: { request: vi.fn() }, now: () => now })
    try {
      const peerPem = await resources.peerPublicKey(new AbortController().signal)
      const parsedMat = parseDouyinSigningSnapshot(snapshot, 1_794_384_000_000)
      const shared = diffieHellman({ privateKey: createPrivateKey(parsedMat.privateKeyPem), publicKey: createPublicKey(peerPem) })
      const hmacKey = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), 32))
      expect(clientData.req_sign).toBe(
        createHmac('sha256', hmacKey).update(`ticket=${parsedMat.ticket}&path=/webcast/room/chat/&timestamp=${clientData.timestamp}`).digest('base64'),
      )
      expect(pageData.req_sign).toBe(
        createHmac('sha256', hmacKey).update(`ticket=${parsedMat.ticket}&domain=live.douyin.com&timestamp=${pageData.timestamp}`).digest('base64'),
      )
      expect(material.schemaVersion).toBe(1)
    } finally {
      resources.dispose()
    }

    // Immediate second send hits cooldown without dispatching!
    expect(await sender.send(INPUT)).toMatchObject({ status: 'waiting-user', nextAllowedAt: now + 5_000 })
    expect(chatRequests).toHaveLength(1)

    // Auth change invalidates cached state immediately!
    authRev = 'rev-2'
    currentHeader = ''
    sender.invalidate()
    expect(await sender.getState()).toMatchObject({ loggedIn: false, canSend: false, loginState: 'signed-out' })
  })

  it('returns waiting-user without blind retry on uncertain network failure after dispatch', async () => {
    const { material } = makeSigningMaterial(HEADER, DOUYIN_USER_AGENT, '12345')
    let chatAttempts = 0
    const sender = new DouyinMessageSender({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => {
          if (req.url === DOUYIN_SIGNING_TIME_URL) {
            return { status: 200, ok: true, url: req.url, headers: { 'bd-ticket-guard-ts': '1794384000' }, bodyText: '', dispatched: true }
          }
          if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
            return { status: 200, ok: true, url: req.url, headers: {}, bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345' } }), dispatched: true }
          }
          if (req.url === 'https://live.douyin.com/100') {
            return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makePageHtml(), dispatched: true }
          }
          chatAttempts++
          throw new Error('socket hang up Cookie=LEAK_ME')
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: 'rev-1' })),
        getCookieHeader: vi.fn(async () => HEADER),
        getPlatformCredentials: async <T = unknown>() => material as unknown as T,
      },
      now: () => 1_794_384_000_000,
    })
    senders.push(sender)

    const outcome = await sender.send(INPUT)
    expect(chatAttempts).toBe(1)
    expect(outcome).toMatchObject({ status: 'waiting-user', nextAllowedAt: 1_794_384_005_000 })
    expect(outcome.message).toContain('不要重复发送')
    expect(JSON.stringify(outcome)).not.toContain('LEAK_ME')
  })

  it('passes authCheckOnly with expected authEpoch and treats pre-dispatch auth-changed as clean cancelled without locking cooldown', async () => {
    const { material } = makeSigningMaterial(HEADER, DOUYIN_USER_AGENT, '12345')
    let now = 1_794_384_000_000
    let authRev = 'rev-1'
    let failChatAuthChanged = true
    const observedChatReqs: PluginNetRequest[] = []
    const observedAuthCheckReqs: PluginNetRequest[] = []

    const sender = new DouyinMessageSender({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => {
          if (req.url === DOUYIN_SIGNING_TIME_URL) {
            return { status: 200, ok: true, url: req.url, headers: { 'bd-ticket-guard-ts': '1794384000' }, bodyText: '', dispatched: true }
          }
          if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
            observedAuthCheckReqs.push(req)
            return { status: 200, ok: true, url: req.url, headers: {}, bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345' } }), dispatched: true }
          }
          if (req.url === 'https://live.douyin.com/100') {
            observedAuthCheckReqs.push(req)
            return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makePageHtml(), dispatched: true }
          }
          if (req.url.startsWith('https://live.douyin.com/webcast/room/chat/')) {
            observedChatReqs.push(req)
            if (failChatAuthChanged) {
              throw Object.assign(new Error('账号状态已变化，已中止请求'), { code: 'auth-changed', dispatched: false })
            }
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                status_code: 0,
                data: { msg_id_str: '9000000000000000779', content: INPUT.text, room_id_str: '9000000000000000001' },
              }),
              dispatched: true,
            }
          }
          throw new Error(`Unexpected URL: ${req.url}`)
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: authRev })),
        getCookieHeader: vi.fn(async () => HEADER),
        getPlatformCredentials: async <T = unknown>() => material as unknown as T,
      },
      now: () => now,
      monotonic: () => 1_000,
    })
    senders.push(sender)

    const aborted = await sender.send(INPUT)
    expect(aborted).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(aborted.message).toContain('账号状态已变化')
    expect(aborted.message).toContain('未发送弹幕')
    expect(aborted.message).not.toContain('不要重复发送')
    expect(observedAuthCheckReqs.length).toBeGreaterThanOrEqual(2)
    for (const req of [...observedAuthCheckReqs, ...observedChatReqs]) {
      expect(req.authPlatform).toBe('douyin')
      expect(req.authEpoch).toBe('rev-1')
      expect(req.authCheckOnly).toBe(true)
    }

    // Cooldown must NOT have been locked by the pre-dispatch rejection: immediate send at same timestamp succeeds!
    authRev = 'rev-2'
    failChatAuthChanged = false
    const succeeded = await sender.send(INPUT)
    expect(succeeded).toMatchObject({
      status: 'accepted',
      messageId: '9000000000000000779',
      nextAllowedAt: now + 5_000,
    })
    expect(observedChatReqs[1]?.authEpoch).toBe('rev-2')
    expect(observedChatReqs[1]?.authCheckOnly).toBe(true)
  })
})

describe('Douyin room features (ordinary lottery)', () => {
  const now = 1_795_000_000_000
  const target = { room: 'douyin:100', roomId: '9000000000000000001' }
  const metadata = { webRoom: '100', roomId: target.roomId, cookie: 'ttwid=anon-lottery-1', userAgent: DOUYIN_USER_AGENT }

  const makeLotteryJson = (remainingSec = 90) => ({
    status_code: 0,
    data: {
      lottery_info: {
        lottery_id_str: '9000000000000000042',
        room_id_str: target.roomId,
        status: 1,
        current_time: now / 1000,
        draw_time: now / 1000 + remainingSec,
        prize_count: 100,
        lucky_count: 5,
        prize_info: { type: 1, name: '抖币福袋', prize_description: '100 抖币' },
        conditions: [{ type: 3, content: '测试口令' }, { type: 6 }],
      },
    },
  })

  it('parses active, empty, expired, and invalid lottery responses and validates official URLs', () => {
    expect(parseDouyinLottery(makeLotteryJson(90), target, now)).toMatchObject({
      ...target,
      status: 'active',
      activity: {
        id: '9000000000000000042',
        commentCommand: '测试口令',
        webSupport: 'unknown',
        prize: { kind: 'virtual-currency', count: 100, winners: 5 },
      },
    })
    expect(parseDouyinLottery(makeLotteryJson(0), target, now).status).toBe('empty')
    expect(parseDouyinLottery({ status_code: 0, data: { lottery_info: null } }, target, now).status).toBe('empty')
    expect(parseDouyinLottery({ status_code: 403, data: {} }, target, now).status).toBe('unavailable')
    expect(douyinLotteryOfficialUrl('douyin:100')).toBe('https://live.douyin.com/100')
    expect(() => douyinLotteryOfficialUrl('huya:100')).toThrow()
  })

  it('refuses account cookies, redirects, non-JSON, and oversized payloads in readDouyinLottery', async () => {
    const netReq = vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => ({
      status: 200,
      ok: true,
      url: req.url,
      headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify(makeLotteryJson(90)),
      dispatched: true,
    }))
    const signal = new AbortController().signal

    expect((await readDouyinLottery({ ...metadata, cookie: 'sessionid=PRIVATE' }, signal, { net: { request: netReq }, now: () => now })).status)
      .toBe('unavailable')
    expect(netReq).not.toHaveBeenCalled()

    const okRes = await readDouyinLottery(metadata, signal, { net: { request: netReq }, now: () => now })
    expect(okRes).toMatchObject({ status: 'active', roomId: target.roomId })
    expect(netReq).toHaveBeenCalledTimes(1)

    const oversizedNet = vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => ({
      status: 200,
      ok: true,
      url: req.url,
      headers: { 'content-type': 'application/json' },
      bodyText: 'x'.repeat(DOUYIN_LOTTERY_MAX_BYTES + 1),
      dispatched: true,
    }))
    expect((await readDouyinLottery(metadata, signal, { net: { request: oversizedNet }, now: () => now })).status)
      .toBe('unavailable')

    const handle = createDouyinRoomFeaturesHandler({ net: { request: netReq }, now: () => now })
    expect(await handle('getDouyinLottery', { room: 'douyin:100', metadata: null }, signal)).toBeNull()
    expect(await handle('getDouyinLottery', { room: 'douyin:100', metadata }, signal)).toMatchObject({ status: 'active' })
  })

  it('rejects stale lottery metadata when sessions manager shows disconnected or mismatched roomId', async () => {
    const netReq = vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => ({
      status: 200,
      ok: true,
      url: req.url,
      headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify(makeLotteryJson(90)),
      dispatched: true,
    }))
    const signal = new AbortController().signal

    let liveSession: {
      getConnectedMetadata: () => typeof metadata | null
      getLotterySignal: () => AbortSignal
    } | null = null
    const sessionsStub = {
      getConnectedSessionByWebRoom: () => liveSession,
    } as unknown as DouyinDanmakuSessionManager
    const handle = createDouyinRoomFeaturesHandler({
      net: { request: netReq },
      sessions: sessionsStub,
      now: () => now,
    })

    // 1. Disconnected session -> returns null with 0 network calls even if stale req.metadata is passed.
    expect(await handle('getDouyinLottery', { room: 'douyin:100', metadata }, signal)).toBeNull()
    expect(netReq).not.toHaveBeenCalled()

    // 2. Live session exists for same webRoom but different roomId (stream restarted) -> returns null with 0 network calls.
    liveSession = {
      getConnectedMetadata: () => ({ ...metadata, roomId: '9000000000000009999' }),
      getLotterySignal: () => new AbortController().signal,
    }
    expect(await handle('getDouyinLottery', { room: 'douyin:100', metadata }, signal)).toBeNull()
    expect(netReq).not.toHaveBeenCalled()

    // 3. Live session exists with matching roomId -> proceeds and returns active lottery.
    liveSession = {
      getConnectedMetadata: () => metadata,
      getLotterySignal: () => new AbortController().signal,
    }
    expect(await handle('getDouyinLottery', { room: 'douyin:100', metadata }, signal)).toMatchObject({
      status: 'active',
      roomId: target.roomId,
    })
    expect(netReq).toHaveBeenCalledTimes(1)
  })
})

describe('Douyin room metadata & following providers', () => {
  it('collects live and offline room metadata with web/enter fallback and platform startTimeSource', async () => {
    const now = 1_794_390_000_000
    const live = await collectDouyinRoomMetadata(
      { input: 'https://live.douyin.com/100' },
      {
        net: {
          request: vi.fn(async (req): Promise<PluginNetResponse> => ({
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: makePageHtml(2),
            dispatched: true,
          })),
        },
        now: () => now,
      },
    )
    expect(live).toEqual({
      roomId: '100',
      url: 'https://live.douyin.com/100',
      nickname: '测试主播A',
      title: '测试直播间标题',
      rawAvatarUrl: 'https://p3-webcast.douyinpic.com/avatar-a.jpeg',
      rawCoverUrl: null,
      status: 'live',
      lastStartedAt: 1_794_380_000_000,
      startTimeSource: 'platform',
    })

    // Offline status === 4 via web/enter fallback when SSR page is empty.
    const offline = await collectDouyinRoomMetadata(
      { input: 'douyin:100' },
      {
        net: {
          request: vi.fn(async (req): Promise<PluginNetResponse> => ({
            status: 200,
            ok: true,
            url: req.url,
            headers: {},
            bodyText: req.url.includes('/web/enter/')
              ? JSON.stringify({
                  status_code: 0,
                  data: { data: [{ id_str: '9000000000000000001', status: 4, title: '下播了', owner: { nickname: '测试主播A' } }] },
                })
              : '<html></html>',
            dispatched: true,
          })),
        },
        now: () => now,
      },
    )
    expect(offline).toMatchObject({ status: 'offline', roomId: '100', title: '下播了', lastStartedAt: null, startTimeSource: null })
    expect(() => parseDouyinRoomMetadata({ webRoom: '100', status: 99, stream: {}, h264: {} }, now)).toThrow()
  })

  it('reads live-only following channels and maps auth / rate-limit errors accurately', async () => {
    const status = await getDouyinFollowingStatus({
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: 'r1', nickname: '测试号' })),
        getCookieHeader: vi.fn(async () => 'sessionid=ok'),
      },
    })
    expect(status).toEqual({
      platform: 'douyin',
      loggedIn: true,
      busy: false,
      feedScope: 'live-only',
      supportsLiveStatus: true,
      accountLabel: '测试号',
    })

    const res = await readDouyinFollowing({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => ({
          status: 200,
          ok: true,
          url: req.url,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            status_code: 0,
            data: {
              data: [
                {
                  web_rid: '100',
                  room: {
                    status: 2,
                    title: '精彩直播',
                    room_view_stats: { display_value: 2345 },
                    owner: {
                      nickname: '关注主播1',
                      avatar_thumb: { url_list: ['https://p3-webcast.douyinpic.com/f1.jpeg'] },
                    },
                  },
                },
              ],
            },
          }),
          dispatched: true,
        })),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: 'r1' })),
        getCookieHeader: vi.fn(async () => 'sessionid=valid-session'),
      },
      now: () => 1_795_000_000_000,
    })
    expect(res).toMatchObject({
      platform: 'douyin',
      feedScope: 'live-only',
      supportsLiveStatus: true,
      coverage: 'all-pages',
      notice: '抖音网页接口仅返回当前正在直播的关注主播',
    })
    expect(res.channels).toEqual([
      {
        id: '100',
        platform: 'douyin',
        input: 'https://live.douyin.com/100',
        roomId: '100',
        nickname: '关注主播1',
        title: '精彩直播',
        rawAvatarUrl: 'https://p3-webcast.douyinpic.com/f1.jpeg',
        status: 'live',
        startedAt: null,
        popularity: 2345,
        url: 'https://live.douyin.com/100',
      },
    ])

    // Missing session cookie -> following-login-required.
    await expect(readDouyinFollowing({
      net: { request: vi.fn() },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: false, busy: false, revision: 'r1' })),
        getCookieHeader: vi.fn(async () => 'ttwid=anon-only'),
      },
    })).rejects.toMatchObject({ code: 'following-login-required' })

    // HTTP 429 -> following-rate-limited.
    await expect(readDouyinFollowing({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => ({
          status: 429,
          ok: false,
          url: req.url,
          headers: {},
          bodyText: '',
          dispatched: true,
        })),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: 'r1' })),
        getCookieHeader: vi.fn(async () => 'sessionid=valid'),
      },
    })).rejects.toMatchObject({ code: 'following-rate-limited' })

    // Platform status_code 20003 -> following-login-required.
    await expect(readDouyinFollowing({
      net: {
        request: vi.fn(async (req): Promise<PluginNetResponse> => ({
          status: 200,
          ok: true,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({ status_code: 20003 }),
          dispatched: true,
        })),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'douyin', loggedIn: true, busy: false, revision: 'r1' })),
        getCookieHeader: vi.fn(async () => 'sessionid=expired'),
      },
    })).rejects.toMatchObject({ code: 'following-login-required' })
  })
})

describe('Douyin provider concurrency & auth-status cache isolation', () => {
  const HEADER = 'sessionid=synthetic-session; msToken=synthetic-token=; UIFID=synthetic-uifid'

  function makeDeferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  function makeFollowingJson() {
    return JSON.stringify({
      status_code: 0,
      data: {
        data: [
          {
            web_rid: '100',
            room: {
              status: 2,
              title: '并发刷新直播间',
              room_view_stats: { display_value: 321 },
              owner: { nickname: '关注主播A' },
            },
          },
        ],
      },
    })
  }

  it('refreshing following during send prepare and send receipt phases does NOT abort the in-flight danmaku send', async () => {
    const { material } = makeSigningMaterial(HEADER, DOUYIN_USER_AGENT, '12345')
    let now = 1_794_384_000_000
    let chatCount = 0
    let pageGate: ReturnType<typeof makeDeferred<void>> | null = makeDeferred<void>()
    let pageEntered = makeDeferred<void>()
    let chatGate: ReturnType<typeof makeDeferred<void>> | null = null
    let chatEntered = makeDeferred<void>()

    const net = {
      request: vi.fn(async (req: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse> => {
        if (req.url === DOUYIN_SIGNING_TIME_URL) {
          return { status: 200, ok: true, url: req.url, headers: { 'bd-ticket-guard-ts': '1794384000' }, bodyText: '', dispatched: true }
        }
        if (req.url === DOUYIN_LOGIN_IDENTITY_URL) {
          return { status: 200, ok: true, url: req.url, headers: {}, bodyText: JSON.stringify({ status_code: 0, data: { id_str: '12345', nickname: '测试号' } }), dispatched: true }
        }
        if (req.url === 'https://live.douyin.com/100') {
          if (pageGate) {
            pageEntered.resolve()
            await pageGate.promise
          }
          signal?.throwIfAborted()
          return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makePageHtml(), dispatched: true }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/room/chat/')) {
          chatCount++
          if (chatGate) {
            chatEntered.resolve()
            await chatGate.promise
          }
          signal?.throwIfAborted()
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              status_code: 0,
              data: { msg_id_str: `900000000000000080${chatCount}`, content: '并发测试弹幕', room_id_str: '9000000000000000001' },
            }),
            dispatched: true,
          }
        }
        if (req.url.startsWith('https://live.douyin.com/webcast/web/feed/follow/')) {
          return { status: 200, ok: true, url: req.url, headers: {}, bodyText: makeFollowingJson(), dispatched: true }
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      }),
      openStream: vi.fn(),
      openSocket: vi.fn(),
    }
    const auth = {
      getStatus: vi.fn(async (): Promise<PluginPlatformAuthStatus> => ({
        platform: 'douyin',
        loggedIn: true,
        busy: false,
        revision: 'rev-1',
        nickname: '测试号',
      })),
      getCookieHeader: vi.fn(async () => HEADER),
      getAuthorization: vi.fn(async () => null),
      getPlatformCredentials: async <T = unknown>() => material as unknown as T,
    }
    const sender = new DouyinMessageSender({ net, auth, now: () => now, monotonic: () => 1_000 })
    senders.push(sender)
    const ctx = { net, auth } as unknown as PluginBackendContext
    const { provider } = createDouyinPlatformProvider(ctx, { sender })

    // Phase A: Refresh following while send is paused in prepare phase (fetching room page).
    const sendA = provider.danmakuSend!.send({ room: 'douyin:100', text: '并发测试弹幕', expectedUid: '12345' }, new AbortController().signal)
    await pageEntered.promise
    const folA = await provider.following!.readFollowing!({ refresh: true }, new AbortController().signal)
    expect(folA.channels).toHaveLength(1)
    pageGate.resolve()
    pageGate = null
    expect(await sendA).toMatchObject({ status: 'accepted', messageId: '9000000000000000801' })
    expect(chatCount).toBe(1)

    // Phase B: Refresh following while send is awaiting /webcast/room/chat/ receipt.
    now += 6_000
    chatGate = makeDeferred<void>()
    chatEntered = makeDeferred<void>()
    const sendB = provider.danmakuSend!.send({ room: 'douyin:100', text: '并发测试弹幕', expectedUid: '12345' }, new AbortController().signal)
    await chatEntered.promise
    const folB = await provider.following!.readFollowing!({ refresh: true }, new AbortController().signal)
    expect(folB.channels).toHaveLength(1)
    chatGate.resolve()
    chatGate = null
    expect(await sendB).toMatchObject({ status: 'accepted', messageId: '9000000000000000802' })
    expect(chatCount).toBe(2)
  })

  it('prevents an in-flight getSourceStatus() from backfilling stale auth status after auth:changed invalidation', async () => {
    const firstStatusDeferred = makeDeferred<PluginPlatformAuthStatus>()
    let getStatusCalls = 0
    const auth = {
      getStatus: vi.fn(async (): Promise<PluginPlatformAuthStatus> => {
        getStatusCalls++
        if (getStatusCalls === 1) return firstStatusDeferred.promise
        return { platform: 'douyin', loggedIn: true, busy: false, revision: 'rev-2', nickname: 'FreshUser' }
      }),
      getCookieHeader: vi.fn(async () => HEADER),
      getAuthorization: vi.fn(async () => null),
      getPlatformCredentials: async <T = unknown>() => null as unknown as T,
    }
    const ctx = {
      net: { request: vi.fn(), openStream: vi.fn(), openSocket: vi.fn() },
      auth,
    } as unknown as PluginBackendContext
    const { provider, sender, invalidateAllAuth } = createDouyinPlatformProvider(ctx)
    senders.push(sender)

    // Start first status fetch; while in flight, auth:changed fires and invalidates cache.
    const inflight = provider.following!.getSourceStatus!(new AbortController().signal)
    await Promise.resolve()
    invalidateAllAuth()

    // Now the stale first status resolves.
    firstStatusDeferred.resolve({ platform: 'douyin', loggedIn: true, busy: false, revision: 'rev-1', nickname: 'StaleUser' })
    expect(await inflight).toMatchObject({ loggedIn: true, accountLabel: 'StaleUser' })

    // Next read MUST NOT see StaleUser from cache; it must fetch FreshUser.
    expect(await provider.following!.getSourceStatus!(new AbortController().signal)).toMatchObject({
      loggedIn: true,
      accountLabel: 'FreshUser',
    })
    expect(getStatusCalls).toBe(2)

    // Subsequent immediate read hits the valid FreshUser cache.
    expect(await provider.following!.getSourceStatus!(new AbortController().signal)).toMatchObject({
      loggedIn: true,
      accountLabel: 'FreshUser',
    })
    expect(getStatusCalls).toBe(2)
  })
})
