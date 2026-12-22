import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendContext, PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { getBilibiliFollowingSourceStatus, readBilibiliFollowingList } from './followingProvider'
import { BilibiliRoomFeatures } from './roomFeatures'
import { collectBilibiliRoomMetadata } from './roomMetadata'
import { searchBilibiliLive } from './searchProvider'
import { BilibiliWbiSession } from './wbi'

function jsonResp(url: string, body: unknown, status = 200, headers: Record<string, string> = {}): PluginNetResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers,
    bodyText: JSON.stringify(body),
    dispatched: true,
  }
}

describe('Bilibili search, room metadata, following, and room features', () => {
  it('search retries once on -352 after refreshing WBI key, merges live_room + live_user, and throws rate-limited on persistent -412', async () => {
    let navCalls = 0
    let searchCalls = 0
    const ctx: Pick<PluginBackendContext, 'net' | 'auth'> = {
      net: {
        request: vi.fn(async (req: PluginNetRequest) => {
          if (req.url.includes('finger/spi')) {
            return jsonResp(req.url, { code: 0, data: { b_3: 'BUVID3-SEARCH', b_4: 'BUVID4-SEARCH' } })
          }
          if (req.url.includes('web-interface/nav')) {
            navCalls++
            return jsonResp(req.url, {
              code: 0,
              data: {
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            })
          }
          if (req.url.includes('wbi/search/type')) {
            searchCalls++
            expect(req.url).toContain('w_rid=')
            if (searchCalls === 1) return jsonResp(req.url, { code: -352 })
            return jsonResp(req.url, {
              code: 0,
              data: {
                result: {
                  live_room: [
                    {
                      roomid: 7777,
                      short_id: 77,
                      live_status: 1,
                      uname: '<em class="keyword">英雄</em>主播',
                      title: 'LPL &amp; 季后赛',
                      cate_name: '英雄联盟',
                      user_cover: '//i0.hdslb.com/bfs/live/cover7777.jpg',
                      uface: '//i0.hdslb.com/bfs/face/avatar7777.jpg',
                      watched_show: { num: 25000, text_small: '2.5万' },
                    },
                  ],
                  live_user: [
                    {
                      roomid: 8888,
                      live_status: 0,
                      uname: '离线主播',
                      uface: 'https://i0.hdslb.com/bfs/face/avatar8888.jpg',
                    },
                  ],
                },
              },
            })
          }
          throw new Error(`unexpected ${req.url}`)
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'bilibili', loggedIn: false, busy: false, revision: '0' })),
        getCookieHeader: vi.fn(async () => null),
        getAuthorization: vi.fn(async () => null),
        getPlatformCredentials: vi.fn(async () => null),
      },
    }

    const session = new BilibiliWbiSession(() => 1_750_000_000_000)
    const items = await searchBilibiliLive(ctx, session, { query: '英雄' }, undefined, () => 1_750_000_000_000)
    expect(navCalls).toBe(2)
    expect(searchCalls).toBe(2)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 'bilibili:7777',
      platform: 'bilibili',
      roomId: '7777',
      displayRoom: '77',
      nickname: '英雄主播',
      title: 'LPL & 季后赛',
      status: 'live',
      viewerCount: 25000,
      viewerText: '2.5万',
      rawCoverUrl: 'https://i0.hdslb.com/bfs/live/cover7777.jpg',
      rawAvatarUrl: 'https://i0.hdslb.com/bfs/face/avatar7777.jpg',
    })
    expect(items[1]).toMatchObject({ roomId: '8888', status: 'offline' })

    // Rate-limited (-412)
    const limitedCtx: Pick<PluginBackendContext, 'net' | 'auth'> = {
      ...ctx,
      net: {
        request: vi.fn(async req => {
          if (req.url.includes('wbi/search/type')) return jsonResp(req.url, { code: -412 }, 412)
          return ctx.net.request(req)
        }),
      },
    }
    await expect(searchBilibiliLive(limitedCtx, session, { query: 'test' })).rejects.toMatchObject({
      code: 'rate-limited',
    })
  })

  it('collects room metadata from getInfoByRoom and falls back to get_info + get_anchor_in_room', async () => {
    const now = 1_750_000_000_000
    const primaryCtx: Pick<PluginBackendContext, 'net'> = {
      net: {
        request: vi.fn(async req =>
          jsonResp(req.url, {
            code: 0,
            data: {
              room_info: { room_id: 7777, live_status: 1, title: '主接口标题', live_start_time: 1_749_999_000 },
              anchor_info: { base_info: { uname: '主接口主播', face: 'http://i0.hdslb.com/bfs/face/a.jpg' } },
            },
          }),
        ),
      },
    }
    const primary = await collectBilibiliRoomMetadata(primaryCtx, { input: 'https://live.bilibili.com/7777' }, undefined, () => now)
    expect(primary).toEqual({
      roomId: '7777',
      url: 'https://live.bilibili.com/7777',
      nickname: '主接口主播',
      title: '主接口标题',
      rawAvatarUrl: 'https://i0.hdslb.com/bfs/face/a.jpg',
      rawCoverUrl: null,
      status: 'live',
      lastStartedAt: 1_749_999_000_000,
      startTimeSource: 'platform',
    })

    // Primary fails -> fallback to get_info + get_anchor_in_room
    const fallbackCtx: Pick<PluginBackendContext, 'net'> = {
      net: {
        request: vi.fn(async req => {
          if (req.url.includes('getInfoByRoom')) return jsonResp(req.url, { code: -500 }, 500)
          if (req.url.includes('Room/get_info')) {
            return jsonResp(req.url, {
              code: 0,
              data: { room_id: 7777, live_status: 2, title: '轮播标题', live_time: '2025-05-01 12:00:00' },
            })
          }
          if (req.url.includes('get_anchor_in_room')) {
            return jsonResp(req.url, {
              code: 0,
              data: { info: { uname: '回退主播', face: '//i0.hdslb.com/bfs/face/b.jpg' } },
            })
          }
          throw new Error(`unexpected ${req.url}`)
        }),
      },
    }
    const fb = await collectBilibiliRoomMetadata(fallbackCtx, { input: '7777' }, undefined, () => now)
    expect(fb).toMatchObject({
      roomId: '7777',
      nickname: '回退主播',
      title: '轮播标题',
      rawAvatarUrl: 'https://i0.hdslb.com/bfs/face/b.jpg',
      status: 'replay',
      startTimeSource: 'platform',
    })
  })

  it('reads paginated following list with deduplication, partial degradation, and auth revision guard', async () => {
    let revision = 'rev-1'
    let failPage2 = false
    const ctx: Pick<PluginBackendContext, 'net' | 'auth'> = {
      net: {
        request: vi.fn(async req => {
          const page = Number(new URL(req.url).searchParams.get('page'))
          if (page === 1) {
            return jsonResp(req.url, {
              code: 0,
              data: {
                totalPage: 2,
                list: [
                  { roomid: 7777, uname: '关注1', title: '开播中', live_status: 1, face: 'https://i0.hdslb.com/bfs/face/1.jpg', area_name_v2: '英雄联盟', record_live_time: 1_749_999_000 },
                ],
              },
            })
          }
          if (failPage2) return jsonResp(req.url, { code: -500 }, 500)
          return jsonResp(req.url, {
            code: 0,
            data: {
              totalPage: 2,
              list: [
                { roomid: 7777, uname: '关注1重复', title: '重复', live_status: 1 },
                { roomid: 8888, uname: '关注2', title: '未开播', live_status: 0 },
              ],
            },
          })
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'bilibili', loggedIn: true, busy: false, revision, nickname: '我的B站' })),
        getCookieHeader: vi.fn(async () => 'SESSDATA=ok; DedeUserID=10086'),
        getAuthorization: vi.fn(async () => null),
        getPlatformCredentials: vi.fn(async () => null),
      },
    }

    const status = await getBilibiliFollowingSourceStatus(ctx)
    expect(status).toEqual({
      platform: 'bilibili',
      loggedIn: true,
      busy: false,
      feedScope: 'all',
      supportsLiveStatus: true,
      accountLabel: '我的B站',
    })

    const full = await readBilibiliFollowingList(ctx, undefined, () => 1_750_000_000_000)
    expect(full.coverage).toBe('all-pages')
    expect(full.channels).toHaveLength(2)
    expect(full.channels[0]).toMatchObject({ roomId: '7777', status: 'live', area: '英雄联盟' })
    expect(full.channels[1]).toMatchObject({ roomId: '8888', status: 'offline' })

    // Page 2 fails -> degrades cleanly to partial
    failPage2 = true
    const partial = await readBilibiliFollowingList(ctx, undefined, () => 1_750_000_000_000)
    expect(partial.coverage).toBe('partial')
    expect(partial.channels).toHaveLength(1)

    // Revision changes between pages -> account-changed
    failPage2 = false
    const changingCtx: Pick<PluginBackendContext, 'net' | 'auth'> = {
      ...ctx,
      net: {
        request: vi.fn(async req => {
          revision = 'rev-2'
          return ctx.net.request(req)
        }),
      },
    }
    revision = 'rev-1'
    await expect(readBilibiliFollowingList(changingCtx)).rejects.toMatchObject({ code: 'account-changed' })
  })

  it('handles roomFeatures: readBilibiliLottery, getBilibiliWatchEvidence, getBilibiliEmoteCatalog, resolveRoomIdentity', async () => {
    const now = 1_750_000_000_000
    const ctx: Pick<PluginBackendContext, 'net' | 'auth'> = {
      net: {
        request: vi.fn(async req => {
          if (req.url.includes('room_init')) {
            return jsonResp(req.url, { code: 0, data: { room_id: 7777, short_id: 77, live_status: 1, live_time: 1_749_999_000, uid: 123 } })
          }
          if (req.url.includes('Anchor/Check')) {
            return jsonResp(req.url, {
              code: 0,
              data: {
                id: 9001,
                room_id: 7777,
                award_name: '定制周边',
                award_num: 3,
                join_type: 0,
                require_type: 1,
                require_text: '关注主播',
                join_type_text: '发弹幕参与',
                danmu: '好运来',
                lot_status: 0,
                current_time: 1_750_000_000,
                time: 300,
                status: 1,
              },
            })
          }
          if (req.url.includes('GetEmoticons')) {
            return jsonResp(req.url, {
              code: 0,
              data: {
                data: [
                  {
                    pkg_name: '房间专属',
                    pkg_type: 2,
                    emoticons: [
                      {
                        emoticon_id: 101,
                        emoji: '点赞',
                        url: 'http://i0.hdslb.com/bfs/emote/like.png',
                        emoticon_unique: 'room_7777_101',
                        perm: 1,
                        unlock_need_level: 1,
                      },
                    ],
                  },
                ],
              },
            })
          }
          throw new Error(`unexpected ${req.url}`)
        }),
      },
      auth: {
        getStatus: vi.fn(async () => ({ platform: 'bilibili', loggedIn: true, busy: false, revision: '1', uid: '10086' })),
        getCookieHeader: vi.fn(async () => 'SESSDATA=ok; DedeUserID=10086'),
        getAuthorization: vi.fn(async () => null),
        getPlatformCredentials: vi.fn(async () => null),
      },
    }

    const features = new BilibiliRoomFeatures(ctx, () => now)

    const lottery = await features.handle('readBilibiliLottery', { input: 'https://live.bilibili.com/77' })
    expect(lottery).toMatchObject({
      room: '7777',
      phase: 'ongoing',
      activity: { id: '9001', prize: '定制周边', prizeCount: 3, messages: ['好运来'], joined: false },
    })

    const watch = await features.handle('getBilibiliWatchEvidence', { room: '7777' })
    expect(watch).toMatchObject({
      platform: 'bilibili',
      room: '7777',
      accountRef: 'bilibili:10086',
      reason: 'no-verified-reader',
    })

    const emotes = await features.handle('getBilibiliEmoteCatalog', { room: '7777' })
    expect(emotes).toMatchObject({
      platform: 'bilibili',
      room: '7777',
      packages: [{ name: '房间专属', emotes: [{ text: '点赞', unique: 'room_7777_101', unlocked: true }] }],
    })

    const identity = await features.handle('resolveRoomIdentity', { room: '77' })
    expect(identity).toMatchObject({ room: '7777', shortId: '77', live: true })
  })
})
