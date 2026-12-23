import { describe, expect, it, vi } from 'vitest'
import { PlatformHostRouter } from '../../electron/plugins/platformHost'
import { FeatureApiError } from '../featureApiError'
import { SearchImageStore, detectImageMimeType, normalizeSearchImageUrl } from './imageStore'
import {
  BilibiliSearchSession,
  cleanSearchText,
  parseViewerCount,
  searchBilibili,
  searchDouyu,
  searchHuya,
  searchTwitch,
  searchYouTube,
  type SearchProviderDeps,
} from './providers'
import { LiveSearchService, sortLiveSearchItems } from './service'
import { parseLiveSearchRequest } from './request'
import type { LiveSearchItem } from './types'

const PUBLIC_RESOLVE = async () => ['93.184.216.34']
const DIRECT_NETWORK = () => ({ route: async () => ({ kind: 'direct' as const }) })

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

describe('parseLiveSearchRequest', () => {
  it('accepts trimmed query and valid platform subsets', () => {
    expect(parseLiveSearchRequest({ query: '  CS2  ' })).toEqual({ query: 'CS2' })
    expect(parseLiveSearchRequest({ query: '玩机器', platforms: ['douyu', 'huya'], refresh: true })).toEqual({
      query: '玩机器',
      platforms: ['douyu', 'huya'],
      refresh: true,
    })
  })

  it('rejects empty queries, douyin, duplicates, unknown keys, and control chars', () => {
    for (const bad of [
      null,
      [],
      { query: '   ' },
      { query: 'a'.repeat(101) },
      { query: 'bad\nquery' },
      { query: 'ok', platforms: [] },
      { query: 'ok', platforms: ['douyin'] },
      { query: 'ok', platforms: ['douyu', 'douyu'] },
      { query: 'ok', refresh: 'yes' },
      { query: 'ok', extra: 1 },
    ]) {
      expect(() => parseLiveSearchRequest(bad)).toThrow(FeatureApiError)
    }
  })
})

describe('cleanSearchText & parseViewerCount', () => {
  it('strips HTML tags, decodes entities, and parses Chinese/English viewer counts', () => {
    expect(cleanSearchText('<em class="keyword">CS2</em> &amp; Major &#x2605;')).toBe('CS2 & Major ★')
    expect(parseViewerCount('397.0万')).toBe(3_970_000)
    expect(parseViewerCount('1.2亿')).toBe(120_000_000)
    expect(parseViewerCount('2.5K watching')).toBe(2500)
    expect(parseViewerCount(81295)).toBe(81295)
    expect(parseViewerCount('')).toBeNull()
  })
})

describe('SearchImageStore', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
  const avifBytes = new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])

  it('normalizes allowed platform image URLs and rejects untrusted hosts', () => {
    expect(normalizeSearchImageUrl('//i0.hdslb.com/bfs/live/a.jpg', 'bilibili')).toBe('https://i0.hdslb.com/bfs/live/a.jpg')
    expect(normalizeSearchImageUrl('https://evil.example.com/a.jpg', 'bilibili')).toBeNull()
    expect(normalizeSearchImageUrl('https://user:pass@i0.hdslb.com/a.jpg', 'bilibili')).toBeNull()
    expect(detectImageMimeType(pngBytes)).toBe('image/png')
    expect(detectImageMimeType(avifBytes)).toBe('image/avif')
  })

  it('serves registered images through opaque tokens, caches them, and rejects unknown tokens or spoofed bodies', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }))
      .mockResolvedValueOnce(new Response('<html>not-an-image</html>', { status: 200, headers: { 'content-type': 'image/png' } }))

    const store = new SearchImageStore({
      fetchImpl: fetchMock,
      resolve: PUBLIC_RESOLVE,
      networkFor: DIRECT_NETWORK,
    })

    const validPath = store.register('bilibili', '//i0.hdslb.com/bfs/live/valid.png')
    const spoofPath = store.register('bilibili', '//i0.hdslb.com/bfs/live/spoof.png')
    expect(validPath).toMatch(/^\/search-image\/[a-f0-9]{32}$/)

    // Unknown token -> 404
    const missing = await store.response(new Request(`app://app/search-image/${'0'.repeat(32)}`))
    expect(missing.status).toBe(404)

    // Non-app origin -> 404
    const badOrigin = await store.response(new Request(`https://evil.test${validPath}`))
    expect(badOrigin.status).toBe(404)

    // First fetch hits upstream, second hits cache
    const first = await store.response(new Request(`app://app${validPath}`))
    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toBe('image/png')
    const second = await store.response(new Request(`app://app${validPath}`))
    expect(second.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Spoofed HTML body with image/png header -> 502
    const spoof = await store.response(new Request(`app://app${spoofPath}`))
    expect(spoof.status).toBe(502)
    store.dispose()
  })
})

describe('platform search providers', () => {
  function makeDeps(fetchImpl: typeof fetch, extra: Partial<SearchProviderDeps> = {}): SearchProviderDeps {
    return {
      images: new SearchImageStore({ fetchImpl, resolve: PUBLIC_RESOLVE, networkFor: DIRECT_NETWORK }),
      fetchImpl,
      resolve: PUBLIC_RESOLVE,
      networkFor: DIRECT_NETWORK,
      now: () => 1_700_000_000_000,
      douyuDeviceId: 'a'.repeat(32),
      ...extra,
    }
  }

  it('merges Douyu searchShow + searchUser and classifies live, replay, and offline accurately', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('searchShow')) {
        return jsonResponse({
          error: 0,
          data: {
            relateShow: [
              { rid: 63136, roomName: 'CS2 天梯', nickName: '冬瓜强', hot: '397.0万', isLive: 1, roomType: 0, cateName: 'CS2', roomSrc: 'https://rpic.douyucdn.cn/a.jpg', avatar: 'https://apic.douyucdn.cn/a.jpg' },
              { rid: 6979222, roomName: '比赛录播', nickName: '玩机器', hot: '12.5万', isLive: 1, roomType: 3, cateName: 'CS2', roomSrc: 'https://rpic.douyucdn.cn/b.jpg' },
            ],
          },
        })
      }
      return jsonResponse({
        error: 0,
        data: {
          relateUser: [
            { anchorInfo: { rid: 6979222, vipId: 6657, nickName: '玩机器', description: '6657', isLive: 1, videoLoop: 1, roomType: 3, cateName: 'CS2', avatar: 'https://apic.douyucdn.cn/b.jpg' } },
            { anchorInfo: { rid: 10001, nickName: '离线主播', description: '休息中', isLive: 0, videoLoop: 0, roomType: 0, cateName: 'CS2' } },
          ],
        },
      })
    })
    const deps = makeDeps(fetchMock)
    const items = await searchDouyu('CS2', deps, new AbortController().signal)
    const live = items.find(i => i.roomId === '63136')
    const replay = items.find(i => i.roomId === '6979222')
    const offline = items.find(i => i.roomId === '10001')

    expect(live?.status).toBe('live')
    expect(live?.viewerCount).toBe(3_970_000)
    expect(live?.coverUrl).toMatch(/^\/search-image\//)
    expect(replay?.status).toBe('replay')
    expect(replay?.displayRoom).toBe('6657')
    expect(replay?.title).toBe('比赛录播')
    expect(offline?.status).toBe('offline')
  })

  it('merges Huya live rooms (v=4) and anchors (v=1)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('v=4')) {
        return jsonResponse({
          response: {
            '3': {
              docs: [{ room_id: 825801, game_nick: '完美世界&amp;频道一', game_introduction: 'PGL Major', gameName: 'CS2', game_total_count: 81295, game_screenshot: 'https://anchorpost.msstatic.com/1.jpg', game_imgUrl: 'https://huyaimg.msstatic.com/1.jpg' }],
            },
          },
        })
      }
      return jsonResponse({
        response: {
          '1': {
            docs: [
              { room_id: 825801, game_nick: '完美世界&amp;频道一', gameLiveOn: true, game_avatarUrl180: 'https://huyaimg.msstatic.com/1.jpg' },
              { room_id: 333003, game_nick: '姿态', gameLiveOn: false, live_intro: '停播中', game_name: '英雄联盟', game_avatarUrl180: 'https://huyaimg.msstatic.com/2.jpg' },
            ],
          },
        },
      })
    })
    const items = await searchHuya('CS2', makeDeps(fetchMock), new AbortController().signal)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ roomId: '825801', nickname: '完美世界&频道一', status: 'live', viewerCount: 81295 })
    expect(items[1]).toMatchObject({ roomId: '333003', nickname: '姿态', status: 'offline' })
  })

  it('signs Bilibili WBI search, strips highlight markup, and retries once on -352', async () => {
    let searchCalls = 0
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/finger/spi')) {
        return jsonResponse({ code: 0, data: { b_3: 'buvid-three', b_4: 'buvid-four' } })
      }
      if (url.includes('/web-interface/nav')) {
        return jsonResponse({
          code: 0,
          data: {
            wbi_img: {
              img_url: `https://i0.hdslb.com/${'a'.repeat(32)}.png`,
              sub_url: `https://i0.hdslb.com/${'b'.repeat(32)}.png`,
            },
          },
        })
      }
      searchCalls++
      expect(url).toContain('w_rid=')
      if (searchCalls === 1) {
        return jsonResponse({ code: -352, message: '风控校验失败' })
      }
      return jsonResponse({
        code: 0,
        data: {
          result: {
            live_room: [{
              roomid: 846869,
              short_id: 6,
              uname: '幽灵大官人',
              title: '<em class="keyword">CS2</em> 高分局',
              cate_name: '<em class="keyword">CS2</em>',
              live_status: 1,
              online: 39624,
              watched_show: { num: 4686, text_small: '4686' },
              user_cover: '//i0.hdslb.com/bfs/live/cover.jpg',
              uface: '//i2.hdslb.com/bfs/face/avatar.jpg',
            }],
            live_user: [{
              roomid: 22889518,
              uname: '<em class="keyword">CS2</em>-德云两鬼',
              cate_name: 'CS2',
              is_live: false,
              live_status: 0,
              uface: '//i1.hdslb.com/bfs/face/u2.jpg',
            }],
          },
        },
      })
    })
    const session = new BilibiliSearchSession()
    const items = await searchBilibili('CS2', makeDeps(fetchMock), session, new AbortController().signal)
    expect(searchCalls).toBe(2)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      roomId: '846869',
      displayRoom: '6',
      title: 'CS2 高分局',
      category: 'CS2',
      status: 'live',
      viewerCount: 4686,
      viewerText: '4686',
    })
    expect(items[1]).toMatchObject({
      roomId: '22889518',
      nickname: 'CS2-德云两鬼',
      status: 'offline',
    })
  })

  it('parses Twitch anonymous GQL search results across live, rerun, and offline channels', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('Authorization')).toBeNull()
      expect(headers.get('Client-Id')).toBeTruthy()
      return jsonResponse({
        data: {
          searchFor: {
            channels: {
              edges: [
                {
                  item: {
                    login: 'eslcs',
                    displayName: 'ESLCS',
                    profileImageURL: 'https://static-cdn.jtvnw.net/avatar1.png',
                    broadcastSettings: { title: 'Fallback', game: { displayName: 'Counter-Strike' } },
                    stream: { id: '1', title: 'Grand Final', viewersCount: 54000, type: 'live', previewImageURL: 'https://static-cdn.jtvnw.net/p1.jpg', game: { displayName: 'Counter-Strike' } },
                  },
                },
                {
                  item: {
                    login: 'eslcsb',
                    displayName: 'ESLCSb',
                    profileImageURL: 'https://static-cdn.jtvnw.net/avatar2.png',
                    broadcastSettings: { title: 'Stage B', game: { displayName: 'Counter-Strike' } },
                    stream: null,
                  },
                },
                {
                  item: {
                    login: 'eslcsc',
                    displayName: 'ESLCSc',
                    stream: { id: '2', title: 'Rerun', viewersCount: 300, type: 'rerun' },
                  },
                },
              ],
            },
          },
        },
      })
    })
    const items = await searchTwitch('eslcs', makeDeps(fetchMock), new AbortController().signal)
    expect(items.map(i => [i.roomId, i.status, i.viewerCount])).toEqual([
      ['eslcs', 'live', 54000],
      ['eslcsb', 'offline', null],
      ['eslcsc', 'replay', 300],
    ])
  })

  it('parses YouTube live streams + channels, skips regular VODs, and dedupes already-live channels', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { params?: string }
      if (body.params === 'EgJAAQ==') {
        return jsonResponse({
          contents: {
            twoColumnSearchResultsRenderer: {
              primaryContents: {
                sectionListRenderer: {
                  contents: [{
                    itemSectionRenderer: {
                      contents: [
                        {
                          videoRenderer: {
                            videoId: 'nZU0QWTS1H0',
                            title: { runs: [{ text: 'CS2 Live Match' }] },
                            ownerText: { runs: [{ text: 'ESL Counter-Strike', navigationEndpoint: { browseEndpoint: { browseId: 'UCPq2ETz4aAGo2Z-8JisDPIA', canonicalBaseUrl: '/@ESLCS' } } }] },
                            badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW', icon: { iconType: 'LIVE' } } }],
                            viewCountText: { runs: [{ text: '12,345' }, { text: '人正在观看' }] },
                            thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/nZU0QWTS1H0/hq720.jpg' }] },
                          },
                        },
                        {
                          // Regular VOD with lengthText should be skipped
                          videoRenderer: {
                            videoId: 'VOD12345678',
                            title: { runs: [{ text: 'Highlights VOD' }] },
                            lengthText: { simpleText: '12:34' },
                          },
                        },
                      ],
                    },
                  }],
                },
              },
            },
          },
        })
      }
      return jsonResponse({
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [{
                  itemSectionRenderer: {
                    contents: [
                      // Already live -> deduped
                      { channelRenderer: { channelId: 'UCPq2ETz4aAGo2Z-8JisDPIA', title: { simpleText: 'ESL Counter-Strike' } } },
                      // Offline channel -> kept
                      {
                        channelRenderer: {
                          channelId: 'UC1234567890123456789012',
                          title: { simpleText: 'PGL' },
                          navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@PGL' } },
                          thumbnail: { thumbnails: [{ url: '//yt3.ggpht.com/pgl.jpg' }] },
                        },
                      },
                    ],
                  },
                }],
              },
            },
          },
        },
      })
    })
    const items = await searchYouTube('CS2', makeDeps(fetchMock), new AbortController().signal)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      roomId: 'nZU0QWTS1H0',
      displayRoom: '@ESLCS',
      url: 'https://www.youtube.com/watch?v=nZU0QWTS1H0',
      status: 'live',
      viewerCount: 12345,
    })
    expect(items[1]).toMatchObject({
      roomId: 'UC1234567890123456789012',
      displayRoom: '@PGL',
      url: 'https://www.youtube.com/channel/UC1234567890123456789012/live',
      status: 'offline',
    })
  })
})

describe('LiveSearchService', () => {
  it('isolates per-platform failures, caches results within TTL, and supports refresh bypass', async () => {
    let clock = 1_000_000
    const runner = vi.fn(async (platform, query): Promise<LiveSearchItem[]> => {
      if (platform === 'twitch') {
        throw new Error('proxy fail')
      }
      return [{
        id: `${platform}:1`,
        platform,
        roomId: '1',
        url: `https://example.invalid/${platform}/1`,
        nickname: `${platform}-${query}`,
        title: `${query} 直播`,
        status: platform === 'huya' ? 'offline' : 'live',
        viewerCount: platform === 'douyu' ? 5000 : null,
        coverUrl: null,
        avatarUrl: null,
        relevanceRank: 0,
      }]
    })

    const service = new LiveSearchService({ runner, now: () => clock, cacheTtlMs: 30_000 })
    const first = await service.search({ query: 'CS2', platforms: ['douyu', 'huya', 'twitch'] })
    expect(first.items.map(i => i.id)).toEqual(['douyu:1', 'huya:1'])
    expect(first.platforms.find(p => p.platform === 'twitch')).toMatchObject({ ok: false })
    expect(runner).toHaveBeenCalledTimes(3)

    // Second call uses cache for douyu & huya, retries failed twitch
    clock += 5_000
    const second = await service.search({ query: 'CS2', platforms: ['douyu', 'huya', 'twitch'] })
    expect(second.platforms.find(p => p.platform === 'douyu')?.fromCache).toBe(true)
    expect(runner).toHaveBeenCalledTimes(4)

    // Refresh bypasses cache
    await service.search({ query: 'CS2', platforms: ['douyu'], refresh: true })
    expect(runner).toHaveBeenCalledTimes(5)

    service.dispose()
  })

  it('orders live before replay before offline and boosts exact nickname matches', () => {
    const items: LiveSearchItem[] = [
      { id: 'huya:1', platform: 'huya', roomId: '1', url: 'https://www.huya.com/1', nickname: 'CS2解说', title: '比赛', status: 'offline', viewerCount: null, coverUrl: null, avatarUrl: null, relevanceRank: 0 },
      { id: 'douyu:2', platform: 'douyu', roomId: '2', url: 'https://www.douyu.com/2', nickname: '热门主播', title: 'CS2', status: 'live', viewerCount: 99999, coverUrl: null, avatarUrl: null, relevanceRank: 0 },
      { id: 'bilibili:3', platform: 'bilibili', roomId: '3', url: 'https://live.bilibili.com/3', nickname: '玩机器', title: '复盘', status: 'live', viewerCount: 100, coverUrl: null, avatarUrl: null, relevanceRank: 2 },
      { id: 'douyu:4', platform: 'douyu', roomId: '4', url: 'https://www.douyu.com/4', nickname: '玩机器', title: '录播', status: 'replay', viewerCount: 5000, coverUrl: null, avatarUrl: null, relevanceRank: 0 },
    ]
    const sorted = sortLiveSearchItems(items, '玩机器')
    expect(sorted.map(i => i.id)).toEqual(['bilibili:3', 'douyu:2', 'douyu:4', 'huya:1'])
  })

  it('prevents a slower normal request from overwriting a newer refresh:true cache entry', async () => {
    let resolveSlow!: (items: LiveSearchItem[]) => void
    let calls = 0
    const runner = vi.fn((platform, query): Promise<LiveSearchItem[]> => {
      calls++
      if (calls === 1) {
        return new Promise<LiveSearchItem[]>(resolve => { resolveSlow = resolve })
      }
      return Promise.resolve([{
        id: `${platform}:fresh`,
        platform,
        roomId: '2',
        url: 'https://www.douyu.com/2',
        nickname: `${query}-fresh`,
        title: 'fresh',
        status: 'live',
        viewerCount: 200,
        coverUrl: null,
        avatarUrl: null,
        relevanceRank: 0,
      }])
    })

    const service = new LiveSearchService({ runner, cacheTtlMs: 30_000 })
    const slowPromise = service.search({ query: 'CS2', platforms: ['douyu'] })
    const fastRefresh = await service.search({ query: 'CS2', platforms: ['douyu'], refresh: true })
    expect(fastRefresh.items[0]?.id).toBe('douyu:fresh')

    // Now resolve the older normal request with stale data.
    resolveSlow([{
      id: 'douyu:stale',
      platform: 'douyu',
      roomId: '1',
      url: 'https://www.douyu.com/1',
      nickname: 'CS2-stale',
      title: 'stale',
      status: 'live',
      viewerCount: 100,
      coverUrl: null,
      avatarUrl: null,
      relevanceRank: 0,
    }])
    await slowPromise

    // Subsequent cached read must keep the newer refreshed data.
    const cached = await service.search({ query: 'CS2', platforms: ['douyu'] })
    expect(cached.platforms[0]?.fromCache).toBe(true)
    expect(cached.items.map(i => i.id)).toEqual(['douyu:fresh'])
    service.dispose()
  })

  it('re-registers evicted image tokens on search cache hits so thumbnails never 404', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }))
    const images = new SearchImageStore({ fetchImpl: fetchMock, resolve: PUBLIC_RESOLVE, networkFor: DIRECT_NETWORK })
    const service = new LiveSearchService({
      images,
      runner: async () => [{
        id: 'bilibili:1',
        platform: 'bilibili',
        roomId: '1',
        url: 'https://live.bilibili.com/1',
        nickname: '测试主播',
        title: '直播中',
        status: 'live',
        viewerCount: 100,
        coverUrl: images.register('bilibili', 'https://i0.hdslb.com/bfs/live/keep.png'),
        avatarUrl: null,
        relevanceRank: 0,
      }],
    })

    const first = await service.search({ query: 'CS2', platforms: ['bilibili'] })
    const coverPath = first.items[0]!.coverUrl!
    // Flood the token table past MAX_TOKENS (2000) to evict coverPath.
    for (let i = 0; i < 2050; i++) {
      images.register('bilibili', `https://i0.hdslb.com/bfs/live/flood-${i}.png`)
    }
    expect((await images.response(new Request(`app://app${coverPath}`))).status).toBe(404)

    // Cache hit restores the image token registration.
    const cached = await service.search({ query: 'CS2', platforms: ['bilibili'] })
    expect(cached.platforms[0]?.fromCache).toBe(true)
    expect((await images.response(new Request(`app://app${coverPath}`))).status).toBe(200)
    service.dispose()
  })

  it('preserves valid typed error codes from delegated platformHost search failures and falls back unknown codes to unavailable', async () => {
    let nextCode = 'rate-limited'
    let nextMessage = '哔哩哔哩触发频控，请稍后重试'
    const fakeHost = {
      builtinPlatformsEnabled: false,
      listSearchPlatforms: () => ['bilibili'],
      getPlatformCatalog: () => [],
      getMediaHosts: () => [],
      getReferer: () => undefined,
      isPluginOwned: (platform: string) => platform === 'bilibili',
      onPlatformOwnerChanged: () => () => {},
      search: vi.fn(async () => {
        const err = new Error(nextMessage) as Error & { code?: string }
        err.code = nextCode
        throw err
      }),
    }
    const service = new LiveSearchService({
      platformHost: fakeHost as unknown as NonNullable<ConstructorParameters<typeof LiveSearchService>[0]>['platformHost'],
      builtinPlatformsEnabled: false,
    })

    for (const [code, expected] of [
      ['rate-limited', 'rate-limited'],
      ['proxy-required', 'proxy-required'],
      ['timeout', 'timeout'],
      ['plugin-error', 'unavailable'],
    ] as const) {
      nextCode = code
      nextMessage = `err-${code}`
      const res = await service.search({ query: `q-${code}`, platforms: ['bilibili'], refresh: true })
      expect(res.platforms[0]).toMatchObject({
        platform: 'bilibili',
        ok: false,
        errorCode: expected,
      })
      if (expected !== 'unavailable') {
        expect(res.platforms[0]?.error).toBe(`err-${code}`)
      }
    }
    service.dispose()
  })

  it('[Track4] queries only active search platforms when platforms is omitted, returns empty cleanly at 0 plugins, supports 3rd-party search plugins, and returns structured plugin-required for explicit disabled mainstream platform', async () => {
    const queriedPlatforms: string[] = []
    const host = new PlatformHostRouter({ builtinPlatformsEnabled: false })
    host.bindTransport({
      callPlatform: async (_pluginId, _gen, platformId, operation, args) => {
        if (operation === 'search.search') {
          queriedPlatforms.push(platformId)
          const { query } = args as { query: string }
          return {
            ok: true,
            value: [{
              id: `${platformId}:1`,
              platform: platformId,
              roomId: '1',
              url: `https://${platformId}.example/1`,
              nickname: `${platformId}-${query}`,
              title: `${query} live`,
              status: 'live',
              viewerCount: 1000,
              relevanceRank: 0,
            }],
          }
        }
        return { ok: false, code: 'not-found', message: 'unsupported' }
      },
      openDanmakuSession: async () => ({ ok: true, value: undefined }),
      closeDanmakuSession: async () => {},
      queryDanmakuSession: async () => ({ ok: true, value: null }),
    })

    const registerReadySearch = (pluginId: string, platformId: string, label: string) => {
      host.beginPluginActivation(pluginId, 1, [{ id: platformId, label, capabilities: ['stream', 'search'] }])
      host.registerPlatformDescriptor(pluginId, 1, {
        id: platformId,
        label,
        domains: [],
        mediaHosts: [],
        socketHosts: [],
        capabilities: ['stream', 'search'],
        methods: { matchInput: false, resolveRoom: false, resolveStream: false, danmaku: false, danmakuQuery: false, danmakuSend: false, danmakuSendColors: false, danmakuSendSetColor: false, search: true, roomMetadata: false, following: false, followingStatus: false, roomFeatures: false },
      }, false)
      host.completePluginActivation(pluginId, 1, true)
    }

    const service = new LiveSearchService({ platformHost: host, builtinPlatformsEnabled: false })
    try {
      // 1. 0 search plugins enabled -> omitted `platforms` returns empty cleanly without crashing or querying hardcoded platforms!
      const emptyRes = await service.search({ query: 'CS2' })
      expect(emptyRes.query).toBe('CS2')
      expect(emptyRes.platforms).toEqual([])
      expect(emptyRes.items).toEqual([])
      expect(queriedPlatforms).toEqual([])

      // 2. Enable douyu + bilibili + 3rd-party mocktv (leaving twitch disabled).
      registerReadySearch('fy1.platform-bilibili', 'bilibili', '哔哩哔哩')
      registerReadySearch('ext.mocktv', 'mocktv', 'MockTV')
      registerReadySearch('fy1.platform-douyu', 'douyu', '斗鱼')

      const allRes = await service.search({ query: 'CS2' })
      expect(allRes.platforms.map(p => p.platform)).toEqual(['douyu', 'bilibili', 'mocktv'])
      expect(allRes.platforms.every(p => p.ok)).toBe(true)
      expect(queriedPlatforms).toEqual(['douyu', 'bilibili', 'mocktv'])

      // 3. Explicit API call targeting disabled mainstream `twitch` preserves structured `errorCode: 'plugin-required'`!
      const disabledExplicit = await service.search({ query: 'CS2', platforms: ['twitch'] })
      expect(disabledExplicit.platforms).toHaveLength(1)
      expect(disabledExplicit.platforms[0]).toMatchObject({
        platform: 'twitch',
        ok: false,
        count: 0,
        errorCode: 'plugin-required',
        error: expect.stringContaining('设置 > 插件'),
      })
      expect(disabledExplicit.items).toEqual([])
    } finally {
      service.dispose()
      host.dispose()
    }
  })
})
