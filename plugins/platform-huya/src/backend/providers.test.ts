import { describe, expect, it } from 'vitest'
import type { PluginNetRequest, PluginNetResponse, PluginPlatformAuthStatus } from '../../../../packages/plugin-sdk'
import type { HuyaSendCredentialSnapshot } from './danmakuSender'
import {
  HuyaFollowingError,
  getHuyaFollowingStatus,
  readHuyaFollowing,
} from './followingProvider'
import { collectHuyaRoomMetadata, parseHuyaRoomMetadata } from './roomMetadata'
import { HuyaSearchError, searchHuyaChannels } from './searchProvider'
import { HUYA_WUP_SUBSCRIBE_FUNC, HUYA_WUP_SUBSCRIBE_SERVANT, HuyaTarsWriter } from './wup'

function buildSubscribeWupResponse(opts: {
  requestId: number
  returnCode?: number
  total?: number
  pageSize?: number
  pageIndex?: number
  items?: Array<{
    uid: bigint
    yyid?: bigint
    nick: string
    privateHost?: string
    avatar?: string
    roomId: number
    isLive: number
    gameName?: string
    liveDesc?: string
    attendeeCount?: number
    startTime?: number
  }>
}): Uint8Array<ArrayBuffer> {
  const ret = new HuyaTarsWriter()
  ret.int(0, opts.returnCode ?? 0)
  const payload = new HuyaTarsWriter()
  const entries: Array<[string, Uint8Array]> = [['', ret.finish()]]
  if ((opts.returnCode ?? 0) >= 0) {
    const rsp = new HuyaTarsWriter()
    rsp.head(0, 10)
    rsp.string(0, 'ok')
    const items = opts.items ?? []
    rsp.head(1, 9)
    rsp.int(0, items.length)
    for (const item of items) {
      rsp.head(0, 10)
      rsp.int64(0, item.uid)
      rsp.int64(1, item.yyid ?? 0n)
      rsp.string(2, item.nick)
      rsp.string(3, item.privateHost ?? '')
      rsp.string(4, item.avatar ?? '')
      rsp.int(5, item.roomId)
      rsp.int(9, item.isLive)
      rsp.string(11, item.gameName ?? '')
      rsp.string(12, item.liveDesc ?? '')
      rsp.int(14, item.attendeeCount ?? 0)
      rsp.int(15, item.startTime ?? 0)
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
  packet.string(5, HUYA_WUP_SUBSCRIBE_SERVANT)
  packet.string(6, HUYA_WUP_SUBSCRIBE_FUNC)
  packet.bytes(7, payload.finish())
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}

function makeCreds(overrides: Partial<HuyaSendCredentialSnapshot> = {}): HuyaSendCredentialSnapshot {
  return {
    checkLoginHeader: 'udb_uid=21474836499; udb_biztoken=TOKEN123',
    sendHeader: 'udb_uid=21474836499; udb_biztoken=TOKEN123; guid=guid-abc; extra_noise=dropme',
    hasCheckAuth: true,
    hasSendAuth: true,
    scopeTrusted: true,
    cookieUid: '21474836499',
    expiresAtMs: Date.now() + 3_600_000,
    credentialRevision: 1,
    fileRevision: 1,
    ...overrides,
  }
}

describe('Huya searchProvider', () => {
  it('merges room (v=4) and anchor (v=1) results, sanitizes images, and uses networkPurpose: api', async () => {
    const purposes: Array<string | undefined> = []
    const items = await searchHuyaChannels(
      { query: '姿态' },
      {
        net: {
          async request(input): Promise<PluginNetResponse> {
            purposes.push(input.networkPurpose)
            if (input.url.includes('&v=4&')) {
              return {
                status: 200,
                ok: true,
                url: input.url,
                headers: {},
                bodyText: JSON.stringify({
                  response: {
                    '3': {
                      docs: [
                        {
                          room_id: 333003,
                          game_nick: '姿态 &amp; Zz1tai',
                          game_introduction: 'LPL 季后赛',
                          gameName: '英雄联盟',
                          game_total_count: '12.5万',
                          game_screenshot: 'https://live-cover.msstatic.com/huyalive/333003.jpg',
                          game_imgUrl: 'https://evil.example/avatar.jpg', // must be stripped!
                        },
                      ],
                    },
                  },
                }),
                dispatched: true,
              }
            }
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: JSON.stringify({
                response: {
                  '1': {
                    docs: [
                      {
                        room_id: '333003',
                        game_nick: '姿态',
                        game_avatarUrl180: 'http://huyaimg.msstatic.com/avatar/333003.jpg',
                        gameLiveOn: true,
                      },
                      {
                        room_id: 660000,
                        game_nick: '下播主播',
                        live_intro: '今晚休息',
                        game_name: '主机游戏',
                        game_avatarUrl52: 'https://huyaimg.msstatic.com/avatar/660000.jpg',
                        gameLiveOn: false,
                      },
                    ],
                  },
                },
              }),
              dispatched: true,
            }
          },
        },
      },
    )

    expect(purposes).toEqual(['api', 'api'])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 'huya:333003',
      platform: 'huya',
      roomId: '333003',
      nickname: '姿态 & Zz1tai',
      title: 'LPL 季后赛',
      category: '英雄联盟',
      status: 'live',
      viewerCount: 125_000,
      rawCoverUrl: 'https://live-cover.msstatic.com/huyalive/333003.jpg',
      rawAvatarUrl: 'https://huyaimg.msstatic.com/avatar/333003.jpg',
    })
    expect(items[1]).toMatchObject({
      id: 'huya:660000',
      status: 'offline',
      title: '今晚休息',
    })
  })

  it('survives single-endpoint failure and throws structured HuyaSearchError when both fail', async () => {
    const partial = await searchHuyaChannels(
      { query: 'lpl' },
      {
        net: {
          async request(input) {
            if (input.url.includes('&v=4&')) throw new Error('network down')
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: JSON.stringify({
                response: { '1': { docs: [{ room_id: 660000, game_nick: 'LPL', gameLiveOn: true }] } },
              }),
              dispatched: true,
            }
          },
        },
      },
    )
    expect(partial).toHaveLength(1)

    await expect(searchHuyaChannels(
      { query: 'lpl' },
      {
        net: {
          async request() {
            throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
          },
        },
      },
    )).rejects.toMatchObject({ name: 'HuyaSearchError', code: 'timeout' })

    await expect(searchHuyaChannels(
      { query: 'lpl' },
      {
        net: {
          async request(input) {
            return { status: 502, ok: false, url: input.url, headers: {}, bodyText: '', dispatched: true }
          },
        },
      },
    )).rejects.toBeInstanceOf(HuyaSearchError)
  })
})

describe('Huya roomMetadata', () => {
  it('parses ON/OFF/REPLAY room metadata, decodes entities, sanitizes avatar, and enforces platform startTimeSource', async () => {
    const now = 1_750_001_000_000
    const startSec = 1_750_000_000
    const liveHtml = `<script>
      var TT_ROOM_DATA = {"profileRoom":660000,"state":"ON","introduction":"LPL &amp; 季后赛","liveStartTime":${startSec}};
      var TT_PROFILE_INFO = {"nick":"姿态&quot;Zz1tai&quot;","avatar180":"http://huyaimg.msstatic.com/avatar/1.jpg"};
    </script>`

    let seenPurpose: string | undefined
    const meta = await collectHuyaRoomMetadata(
      { input: 'huya:660000' },
      {
        net: {
          async request(input) {
            seenPurpose = input.networkPurpose
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: liveHtml, dispatched: true }
          },
        },
        now: () => now,
      },
    )
    expect(seenPurpose).toBe('api')
    expect(meta).toEqual({
      roomId: '660000',
      url: 'https://www.huya.com/660000',
      nickname: '姿态"Zz1tai"',
      title: 'LPL & 季后赛',
      rawAvatarUrl: 'https://huyaimg.msstatic.com/avatar/1.jpg',
      rawCoverUrl: null,
      status: 'live',
      lastStartedAt: startSec * 1000,
      startTimeSource: 'platform',
    })

    const off = parseHuyaRoomMetadata(
      `<script>var TT_ROOM_DATA = {"profileRoom":660000,"state":"OFF","nick":"主播","roomName":"离线标题"};</script>`,
      now,
    )
    expect(off.status).toBe('offline')
    expect(off.lastStartedAt).toBeNull()
    expect(off.startTimeSource).toBeNull()

    const replay = parseHuyaRoomMetadata(
      `<script>var TT_ROOM_DATA = {"profileRoom":660000,"state":"ON","isReplay":true,"nick":"主播"};</script>`,
      now,
    )
    expect(replay.status).toBe('replay')

    expect(() => parseHuyaRoomMetadata('<html>missing</html>', now)).toThrow()
  })
})

describe('Huya followingProvider', () => {
  it('surfaces scopeUntrusted in status and blocks untrusted following reads', async () => {
    const status = await getHuyaFollowingStatus({
      auth: {
        async getStatus(): Promise<PluginPlatformAuthStatus> {
          return {
            platform: 'huya',
            loggedIn: true,
            busy: false,
            revision: 'r1',
            nickname: 'Tester',
            missingCredentialFields: ['cookie_scope'],
          }
        },
        async getPlatformCredentials() { return null },
      },
    })
    expect(status).toMatchObject({
      platform: 'huya',
      loggedIn: true,
      scopeUntrusted: true,
      accountLabel: 'Tester',
    })

    await expect(readHuyaFollowing({
      net: { async request() { throw new Error('must not dispatch network on untrusted scope') } },
      auth: {
        async getStatus() { return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1', scopeUntrusted: true } },
        async getPlatformCredentials() { return makeCreds({ scopeTrusted: false }) as never },
      },
    })).rejects.toMatchObject({ name: 'HuyaFollowingError', code: 'following-scope-untrusted' })
  })

  it('paginates binary WUP subscribe requests, handles partial page failure, revision change, rate limit, and negative returnCode', async () => {
    const seenReqs: PluginNetRequest[] = []
    const now = 1_750_001_000_000
    const result = await readHuyaFollowing({
      net: {
        async request(input): Promise<PluginNetResponse> {
          seenReqs.push(input)
          if (seenReqs.length === 1) {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: '',
              dispatched: true,
              bodyBytes: buildSubscribeWupResponse({
                requestId: 1,
                total: 2,
                pageSize: 1,
                pageIndex: 0,
                items: [{
                  uid: 1001n,
                  nick: '姿态 &amp; LPL',
                  roomId: 333003,
                  isLive: 1,
                  gameName: '英雄联盟',
                  liveDesc: '解说中',
                  attendeeCount: 50000,
                  startTime: 1_750_000_000,
                  avatar: 'http://huyaimg.msstatic.com/avatar/333003.jpg',
                }],
              }),
            }
          }
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: {},
            bodyText: '',
            dispatched: true,
            bodyBytes: buildSubscribeWupResponse({
              requestId: 2,
              total: 2,
              pageSize: 1,
              pageIndex: 1,
              items: [{
                uid: 1002n,
                nick: '离线主播',
                roomId: 660000,
                isLive: 0,
                gameName: '星秀',
                liveDesc: '明天播',
              }],
            }),
          }
        },
      },
      auth: {
        async getStatus() { return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1' } },
        async getPlatformCredentials() { return makeCreds() as never },
      },
      now: () => now,
    })

    expect(seenReqs).toHaveLength(2)
    expect(seenReqs[0]).toMatchObject({
      url: 'https://cdnws.api.huya.com/',
      method: 'POST',
      networkPurpose: 'api',
      responseType: 'bytes',
    })
    expect(seenReqs[0]!.body).toBeInstanceOf(Uint8Array)
    // Extra noise cookie MUST NOT be serialized inside the WUP binary body
    expect(Buffer.from(seenReqs[0]!.body as Uint8Array).toString('utf8')).not.toContain('extra_noise')

    expect(result.coverage).toBe('all-pages')
    expect(result.channels).toHaveLength(2)
    expect(result.channels[0]).toMatchObject({
      id: '333003',
      platform: 'huya',
      nickname: '姿态 & LPL',
      status: 'live',
      popularity: 50000,
      startedAt: 1_750_000_000_000,
      rawAvatarUrl: 'https://huyaimg.msstatic.com/avatar/333003.jpg',
    })
    expect(result.channels[1]).toMatchObject({
      id: '660000',
      status: 'offline',
    })

    // Page 2 failure returns partial coverage cleanly
    let pageCalls = 0
    const partial = await readHuyaFollowing({
      net: {
        async request(input) {
          pageCalls++
          if (pageCalls === 1) {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: {},
              bodyText: '',
              dispatched: true,
              bodyBytes: buildSubscribeWupResponse({
                requestId: 1,
                total: 2,
                pageSize: 1,
                pageIndex: 0,
                items: [{ uid: 1001n, nick: 'A', roomId: 333003, isLive: 1 }],
              }),
            }
          }
          return { status: 503, ok: false, url: input.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
        },
      },
      auth: {
        async getStatus() { return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1' } },
        async getPlatformCredentials() { return makeCreds() as never },
      },
      now: () => now,
    })
    expect(partial.coverage).toBe('partial')
    expect(partial.notice).toBeTruthy()
    expect(partial.channels).toHaveLength(1)

    // Mid-flight credentialRevision change aborts with account-changed
    let credCalls = 0
    await expect(readHuyaFollowing({
      net: {
        async request(input) {
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: {},
            bodyText: '',
            dispatched: true,
            bodyBytes: buildSubscribeWupResponse({
              requestId: 1,
              total: 2,
              pageSize: 1,
              pageIndex: 0,
              items: [{ uid: 1001n, nick: 'A', roomId: 333003, isLive: 1 }],
            }),
          }
        },
      },
      auth: {
        async getStatus() { return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1' } },
        async getPlatformCredentials() {
          credCalls++
          return makeCreds({ credentialRevision: credCalls > 1 ? 2 : 1 }) as never
        },
      },
      now: () => now,
    })).rejects.toMatchObject({ code: 'account-changed' })

    // Negative WUP returnCode (-905) -> following-login-required
    await expect(readHuyaFollowing({
      net: {
        async request(input) {
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: {},
            bodyText: '',
            dispatched: true,
            bodyBytes: buildSubscribeWupResponse({ requestId: 1, returnCode: -905 }),
          }
        },
      },
      auth: {
        async getStatus() { return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1' } },
        async getPlatformCredentials() { return makeCreds() as never },
      },
      now: () => now,
    })).rejects.toBeInstanceOf(HuyaFollowingError)

    // HTTP 429 on page 0 -> following-rate-limited
    await expect(readHuyaFollowing({
      net: {
        async request(input) {
          return { status: 429, ok: false, url: input.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
        },
      },
      auth: {
        async getStatus() { return { platform: 'huya', loggedIn: true, busy: false, revision: 'r1' } },
        async getPlatformCredentials() { return makeCreds() as never },
      },
      now: () => now,
    })).rejects.toMatchObject({ code: 'following-rate-limited' })
  })
})
