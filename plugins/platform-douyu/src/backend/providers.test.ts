import { describe, expect, it, vi } from 'vitest'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { getDouyuFollowingStatus, readDouyuFollowing } from './followingProvider'
import { collectDouyuRoomMetadata, parseDouyuPcRoomStatus, parseDouyuRoomStatus } from './roomMetadata'
import { DouyuRoomResolver } from './roomResolver'
import { searchDouyuRooms } from './searchProvider'

function okJson(url: string, data: unknown): PluginNetResponse {
  return {
    status: 200,
    ok: true,
    url,
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(data),
    dispatched: true,
  }
}

describe('Douyu searchProvider', () => {
  it('merges searchShow and searchUser with networkPurpose="api", deduplicates, and preserves vipId & viewerCount', async () => {
    const requests: PluginNetRequest[] = []
    const items = await searchDouyuRooms(
      { query: '玩机器' },
      {
        deviceId: '00112233445566778899aabbccddeeff',
        net: {
          async request(input) {
            requests.push(input)
            if (input.url.includes('searchUser')) {
              return okJson(input.url, {
                error: 0,
                data: {
                  relateUser: [
                    {
                      anchorInfo: {
                        rid: 6979222,
                        vipId: 6657,
                        isLive: 1,
                        videoLoop: 0,
                        nickName: '<b>玩机器</b>丶Machine',
                        roomName: 'CS2 比赛解说',
                        cateName: 'CS2',
                        roomSrc: 'https://rpic.douyucdn.cn/live-cover/6979222.jpg',
                        avatar: 'https://apic.douyucdn.cn/upload/avatar_6979222.jpg',
                      },
                    },
                    {
                      anchorInfo: {
                        rid: 88888,
                        isLive: 0,
                        nickName: '离线主播',
                        roomName: '明天开播',
                      },
                    },
                  ],
                },
              })
            }
            return okJson(input.url, {
              error: 0,
              data: {
                relateShow: [
                  {
                    rid: 6979222,
                    isLive: 1,
                    videoLoop: 0,
                    nickName: '玩机器丶Machine',
                    roomName: 'CS2 Major 决赛',
                    cateName: 'CS2',
                    hot: '12.5万',
                    roomSrc: 'https://rpic.douyucdn.cn/live-cover/6979222_hd.jpg',
                    avatar: 'https://apic.douyucdn.cn/upload/avatar_6979222.jpg',
                  },
                ],
              },
            })
          },
        },
      },
    )

    expect(requests.map(r => r.networkPurpose)).toEqual(['api', 'api'])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 'douyu:6979222',
      platform: 'douyu',
      roomId: '6979222',
      displayRoom: '6657',
      nickname: '玩机器丶Machine',
      title: 'CS2 Major 决赛',
      status: 'live',
      viewerCount: 125_000,
      viewerText: '12.5万',
      rawCoverUrl: 'https://rpic.douyucdn.cn/live-cover/6979222_hd.jpg',
      rawAvatarUrl: 'https://apic.douyucdn.cn/upload/avatar_6979222.jpg',
    })
    expect(items[1]).toMatchObject({ id: 'douyu:88888', status: 'offline' })
  })
})

describe('Douyu roomMetadata collector', () => {
  it('resolves short room and parses betard live/replay/offline + PC __next_f replay fallback', async () => {
    const requests: PluginNetRequest[] = []
    const now = 1_792_257_600_000
    const net = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        requests.push(input)
        if (input.url === 'https://m.douyu.com/6657') {
          const ctx = { pageProps: { room: { roomInfo: { roomInfo: { rid: 6979222, vipId: 6657 } } } } }
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: {},
            bodyText: `<script id="vike_pageContext" type="application/json">${JSON.stringify(ctx)}</script>`,
            dispatched: true,
          }
        }
        if (input.url === 'https://www.douyu.com/betard/6979222') {
          return okJson(input.url, {
            room: {
              room_id: 6979222,
              show_status: 1,
              // Omit videoLoop to exercise PC __next_f fallback!
              nickname: '玩机器',
              room_name: 'CS2 直播间',
              show_time: Math.floor((now - 60_000) / 1000),
              avatar: { big: 'https://apic.douyucdn.cn/upload/avatar.jpg' },
            },
          })
        }
        if (input.url === 'https://www.douyu.com/6979222') {
          const chunk = `1:{"roomInfo":{"room":{"room_id":6979222,"show_status":1,"videoLoop":1}}}\n`
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: {},
            bodyText: `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`,
            dispatched: true,
          }
        }
        return { status: 404, ok: false, url: input.url, headers: {}, bodyText: '', dispatched: true }
      },
    }

    expect(parseDouyuRoomStatus({ room_id: 6979222, show_status: 1, videoLoop: 0 }, '6979222')).toEqual({ live: true, replay: false })
    expect(parseDouyuPcRoomStatus(
      `<script>self.__next_f.push([1,${JSON.stringify('0:{"roomInfo":{"room":{"room_id":6979222,"show_status":1,"videoLoop":0}}}\n')}])</script>`,
      '6979222',
    )).toEqual({ live: true, replay: false })

    const meta = await collectDouyuRoomMetadata(
      { input: 'https://www.douyu.com/6657' },
      { net, roomResolver: new DouyuRoomResolver({ net }), now: () => now },
    )
    expect(requests.map(r => r.networkPurpose)).toEqual(['api', 'api', 'api'])
    expect(meta).toEqual({
      roomId: '6979222',
      url: 'https://www.douyu.com/6979222',
      nickname: '玩机器',
      title: 'CS2 直播间',
      rawAvatarUrl: 'https://apic.douyucdn.cn/upload/avatar.jpg',
      rawCoverUrl: null,
      status: 'replay',
      lastStartedAt: now - 60_000,
      startTimeSource: 'platform',
    })
  })
})

describe('Douyu followingProvider', () => {
  const COOKIE = 'acf_uid=10086; acf_auth=tok123; XSRF-TOKEN=xsrf999'

  it('reports multi-account status and paginates follow/list with X-XSRF-TOKEN & partial recovery', async () => {
    const requests: PluginNetRequest[] = []
    const accountsSnapshot = {
      activeAccountId: 'acc-1',
      accounts: [
        { id: 'acc-1', label: '斗鱼主号', uid: '10086', login: { loggedIn: true } },
        { id: 'acc-2', label: '小号', uid: '20000', login: { loggedIn: false } },
      ],
    }

    const status = await getDouyuFollowingStatus({
      getAccountsSnapshot: async () => ({ accountEpoch: 3, snapshot: accountsSnapshot }),
    })
    expect(status).toEqual({
      platform: 'douyu',
      loggedIn: true,
      busy: false,
      feedScope: 'all',
      supportsLiveStatus: true,
      accountLabel: '斗鱼主号',
      accounts: [
        { id: 'acc-1', label: '斗鱼主号', loggedIn: true, active: true },
        { id: 'acc-2', label: '小号', loggedIn: false, active: false },
      ],
    })

    const now = 1_792_257_600_000
    const res = await readDouyuFollowing(
      { accountId: 'acc-1' },
      {
        now: () => now,
        getAccountsSnapshot: async () => ({ accountEpoch: 3, snapshot: accountsSnapshot }),
        isAccountReady: async () => ({ ready: true, accountEpoch: 3 }),
        getCookieHeader: async () => COOKIE,
        net: {
          async request(input) {
            requests.push(input)
            if (input.url.endsWith('page=1')) {
              return okJson(input.url, {
                error: 0,
                data: {
                  pageCount: 2,
                  total: 2,
                  list: [
                    {
                      room_id: 6979222,
                      room_name: 'CS2 解说',
                      nickname: '玩机器',
                      show_status: 1,
                      videoLoop: 0,
                      show_time: Math.floor((now - 120_000) / 1000),
                      online: 88_000,
                      avatar_small: 'https://apic.douyucdn.cn/upload/a1.jpg',
                    },
                  ],
                },
              })
            }
            return okJson(input.url, {
              error: 0,
              data: {
                pageCount: 2,
                total: 2,
                list: [
                  {
                    room_id: 99999,
                    room_name: '录播回放',
                    nickname: '主播B',
                    show_status: 1,
                    videoLoop: 1,
                    show_time: 0,
                    online: 1200,
                  },
                ],
              },
            })
          },
        },
      },
    )

    expect(requests).toHaveLength(2)
    expect(requests[0]!.networkPurpose).toBe('api')
    expect(requests[0]!.headers?.['X-XSRF-TOKEN']).toBe('xsrf999')
    expect(res).toMatchObject({
      platform: 'douyu',
      accountId: 'acc-1',
      coverage: 'all-pages',
      feedScope: 'all',
      supportsLiveStatus: true,
      notice: null,
    })
    expect(res.channels).toHaveLength(2)
    expect(res.channels[0]).toMatchObject({ id: '6979222', status: 'live', popularity: 88_000, rawAvatarUrl: 'https://apic.douyucdn.cn/upload/a1.jpg' })
    expect(res.channels[1]).toMatchObject({ id: '99999', status: 'replay', rawAvatarUrl: null })
  })

  it('rejects accountEpoch drift mid-pagination with account-changed and logged-out with following-login-required', async () => {
    let epoch = 1
    await expect(readDouyuFollowing(
      {},
      {
        getAccountsSnapshot: async () => ({ accountEpoch: 1, snapshot: { activeAccountId: null, accounts: [] } }),
        getCookieHeader: async () => null,
        net: { request: vi.fn() },
      },
    )).rejects.toMatchObject({ code: 'following-login-required' })

    const snap = {
      activeAccountId: 'acc-1',
      accounts: [{ id: 'acc-1', label: 'A', uid: '10086', login: { loggedIn: true } }],
    }
    await expect(readDouyuFollowing(
      { accountId: 'acc-1' },
      {
        getAccountsSnapshot: async () => ({ accountEpoch: epoch, snapshot: snap }),
        isAccountReady: async () => ({ ready: true, accountEpoch: epoch }),
        getCookieHeader: async () => COOKIE,
        net: {
          async request(input) {
            epoch = 2 // Account switched mid-flight!
            return okJson(input.url, { error: 0, data: { pageCount: 1, total: 0, list: [] } })
          },
        },
      },
    )).rejects.toMatchObject({ code: 'account-changed' })

    // Cross-page credential switch (cookie UID flips between page 1 and page 2 even at same epoch) -> account-changed!
    let cookieForCall = COOKIE
    let pageCalls = 0
    await expect(readDouyuFollowing(
      { accountId: 'acc-1' },
      {
        getAccountsSnapshot: async () => ({ accountEpoch: 5, snapshot: snap }),
        isAccountReady: async () => ({ ready: true, accountEpoch: 5 }),
        getCookieHeader: async () => cookieForCall,
        net: {
          async request(input) {
            pageCalls += 1
            if (pageCalls === 1) {
              cookieForCall = 'acf_uid=20099; acf_ccn=xsrf-other; acf_auth=other-tok'
              return okJson(input.url, {
                error: 0,
                data: {
                  pageCount: 2,
                  total: 2,
                  list: [{ room_id: 6979222, room_name: 'A', nickname: '主播A', show_status: 1, videoLoop: 0 }],
                },
              })
            }
            return okJson(input.url, { error: 0, data: { pageCount: 2, total: 2, list: [] } })
          },
        },
      },
    )).rejects.toMatchObject({ code: 'account-changed' })
    expect(pageCalls).toBe(1)
  })
})
