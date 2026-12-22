import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  getYouTubeFollowingStatus,
  readYouTubeFollowing,
  type PluginBrowserCookie,
} from './followingProvider'
import { collectYouTubeRoomMetadata, parseYouTubeRoomMetadata } from './roomMetadata'
import { searchYouTubeLive } from './searchProvider'

const NOW = Date.parse('2026-12-22T08:00:00Z')
const CHANNEL = 'UC1234567890123456789012'

function okJson(data: unknown, url = 'https://www.youtube.com/youtubei/v1/search', status = 200, headers: Record<string, string> = {}): PluginNetResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: { 'content-type': 'application/json', ...headers },
    bodyText: JSON.stringify(data),
    dispatched: true,
  }
}

function makeScriptHtml(variable: string, payload: unknown): string {
  return `<!doctype html><html><script>var ${variable} = ${JSON.stringify(payload)};</script></html>`
}

function makeFollowingHtml(options: {
  loggedIn?: boolean
  delegatedSessionId?: string
  sessionIndex?: string
  channels: Array<{ id: string; title: string; handle?: string; thumb?: string }>
  continuation?: string
  extraSidebarChannelId?: string
}): string {
  const ytcfg = {
    LOGGED_IN: options.loggedIn ?? true,
    SESSION_INDEX: options.sessionIndex ?? '0',
    ...(options.delegatedSessionId ? { DELEGATED_SESSION_ID: options.delegatedSessionId } : {}),
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20261201.00.00',
        visitorData: 'vis-follow-1',
      },
    },
  }
  const listItems: unknown[] = options.channels.map(ch => ({
    channelRenderer: {
      channelId: ch.id,
      title: { simpleText: ch.title },
      descriptionSnippet: { runs: [{ text: `${ch.title} 频道简介` }] },
      navigationEndpoint: {
        browseEndpoint: {
          browseId: ch.id,
          ...(ch.handle ? { canonicalBaseUrl: `/${ch.handle}` } : {}),
        },
      },
      thumbnail: { thumbnails: ch.thumb ? [{ url: ch.thumb }] : [] },
    },
  }))
  if (options.continuation) {
    listItems.push({
      continuationItemRenderer: {
        continuationEndpoint: { continuationCommand: { token: options.continuation } },
      },
    })
  }
  const ytInitialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              tabIdentifier: 'FEchannels',
              selected: true,
              content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: listItems } }] } },
            },
          },
        ],
      },
    },
    ...(options.extraSidebarChannelId
      ? {
          sidebar: {
            channelRenderer: {
              channelId: options.extraSidebarChannelId,
              title: { simpleText: 'Unrelated Sidebar Channel' },
            },
          },
        }
      : {}),
  }
  return `<!doctype html><html><script>ytcfg.set(${JSON.stringify(ytcfg)});</script><script>var ytInitialData = ${JSON.stringify(ytInitialData)};</script></html>`
}

describe('YouTube search provider', () => {
  it('merges live + upcoming videos and deduplicates channels while skipping recorded VODs', async () => {
    const requests: PluginNetRequest[] = []
    const items = await searchYouTubeLive(
      { query: 'esl' },
      {
        net: {
          request: async (req) => {
            requests.push(req)
            const body = JSON.parse(String(req.body ?? '{}')) as { params?: string }
            if (body.params === 'EgJAAQ==') {
              return okJson({
                contents: {
                  twoColumnSearchResultsRenderer: {
                    primaryContents: {
                      sectionListRenderer: {
                        contents: [{
                          itemSectionRenderer: {
                            contents: [
                              {
                                videoRenderer: {
                                  videoId: 'abcdefghijk',
                                  title: { runs: [{ text: 'IEM Live Final' }] },
                                  badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }],
                                  viewCountText: { simpleText: '12,345 watching' },
                                  ownerText: {
                                    runs: [{
                                      text: 'ESL CS',
                                      navigationEndpoint: { browseEndpoint: { browseId: CHANNEL, canonicalBaseUrl: '/@eslcs' } },
                                    }],
                                  },
                                  thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault_live.jpg' }] },
                                  channelThumbnailSupportedRenderers: {
                                    channelThumbnailWithLinkRenderer: {
                                      thumbnail: { thumbnails: [{ url: '//yt3.ggpht.com/esl-avatar.jpg' }] },
                                    },
                                  },
                                },
                              },
                              {
                                videoRenderer: {
                                  videoId: '12345678901',
                                  title: { simpleText: 'Upcoming Match' },
                                  upcomingEventData: { startTime: '1799000000' },
                                  ownerText: { runs: [{ text: 'PGL' }] },
                                },
                              },
                              {
                                // Regular VOD with duration must be skipped.
                                videoRenderer: {
                                  videoId: 'vod12345678',
                                  title: { simpleText: 'Recorded Highlights' },
                                  lengthText: { simpleText: '12:34' },
                                  ownerText: { runs: [{ text: 'Highlights' }] },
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
            return okJson({
              contents: {
                twoColumnSearchResultsRenderer: {
                  primaryContents: {
                    sectionListRenderer: {
                      contents: [{
                        itemSectionRenderer: {
                          contents: [
                            // Duplicate of already-live CHANNEL -> skipped!
                            { channelRenderer: { channelId: CHANNEL, title: { simpleText: 'ESL CS' } } },
                            {
                              channelRenderer: {
                                channelId: 'UC2222222222222222222222',
                                title: { simpleText: 'BLAST Premier' },
                                navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@BLASTPremier' } },
                                thumbnail: { thumbnails: [{ url: 'https://yt3.googleusercontent.com/blast.jpg' }] },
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
          },
        },
      },
    )

    expect(requests.every(r => r.networkPurpose === 'api')).toBe(true)
    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      id: 'youtube:abcdefghijk',
      roomId: 'abcdefghijk',
      displayRoom: '@eslcs',
      url: 'https://www.youtube.com/watch?v=abcdefghijk',
      status: 'live',
      viewerCount: 12345,
      rawCoverUrl: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault_live.jpg',
      rawAvatarUrl: 'https://yt3.ggpht.com/esl-avatar.jpg',
    })
    expect(items[1]).toMatchObject({
      id: 'youtube:UC2222222222222222222222',
      displayRoom: '@BLASTPremier',
      url: 'https://www.youtube.com/channel/UC2222222222222222222222/live',
      status: 'offline',
      rawAvatarUrl: 'https://yt3.googleusercontent.com/blast.jpg',
    })
    expect(items[2]).toMatchObject({
      id: 'youtube:12345678901',
      title: '【预告】Upcoming Match',
      status: 'offline',
    })
  })

  it('classifies HTTP 429 or HTML consent page as rate-limited', async () => {
    await expect(searchYouTubeLive(
      { query: 'esl' },
      { net: { request: async () => okJson({}, 'https://www.youtube.com/youtubei/v1/search', 429) } },
    )).rejects.toMatchObject({ code: 'rate-limited' })
  })
})

describe('YouTube roomMetadata collector', () => {
  const livePlayer = {
    videoDetails: {
      videoId: '12345678901',
      channelId: CHANNEL,
      author: 'ESL CS',
      title: 'Major Grand Final',
      isLiveContent: true,
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/12345678901/maxresdefault_live.jpg' }] },
    },
    microformat: {
      playerMicroformatRenderer: {
        liveBroadcastDetails: { isLiveNow: true, startTimestamp: new Date(NOW - 3_600_000).toISOString() },
      },
    },
  }
  const liveWatchData = {
    currentVideoEndpoint: { watchEndpoint: { videoId: '12345678901' } },
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [{
              videoSecondaryInfoRenderer: {
                owner: {
                  videoOwnerRenderer: {
                    title: { runs: [{ text: 'ESL CS' }] },
                    navigationEndpoint: { browseEndpoint: { browseId: CHANNEL } },
                    thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/esl-avatar.jpg' }] },
                  },
                },
              },
            }],
          },
        },
      },
    },
  }

  it('preserves specific video URL vs channel /live URL and extracts sanitized avatar + cover URLs', () => {
    const html = makeScriptHtml('ytInitialPlayerResponse', livePlayer) + makeScriptHtml('ytInitialData', liveWatchData)

    // Video request keeps watch?v=... URL.
    const videoMeta = parseYouTubeRoomMetadata(html, 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/watch?v=12345678901')
    expect(videoMeta).toMatchObject({
      roomId: CHANNEL,
      url: 'https://www.youtube.com/watch?v=12345678901',
      nickname: 'ESL CS',
      title: 'Major Grand Final',
      status: 'live',
      lastStartedAt: NOW - 3_600_000,
      startTimeSource: 'platform',
      rawAvatarUrl: 'https://yt3.ggpht.com/esl-avatar.jpg',
      rawCoverUrl: 'https://i.ytimg.com/vi/12345678901/maxresdefault_live.jpg',
    })

    // Channel /live request keeps /channel/<id>/live even if YouTube redirected to /watch?v=...
    const channelMeta = parseYouTubeRoomMetadata(html, 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/@esl/live')
    expect(channelMeta).toMatchObject({
      roomId: CHANNEL,
      url: `https://www.youtube.com/channel/${CHANNEL}/live`,
      status: 'live',
    })

    // Rejects video mismatch and channel mismatch.
    expect(() => parseYouTubeRoomMetadata(html, 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/watch?v=abcdefghijk')).toThrow()
    expect(() => parseYouTubeRoomMetadata(html, 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv/live')).toThrow()
  })

  it('falls back from /@handle/live to /@handle/streams when offline and requires selected streams tab', async () => {
    const urls: string[] = []
    const streamsInitial = {
      metadata: {
        channelMetadataRenderer: {
          externalId: CHANNEL,
          title: '频道甲',
          avatar: { thumbnails: [{ url: 'https://yt3.ggpht.com/chan-a.jpg' }] },
        },
      },
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{
            tabRenderer: {
              selected: true,
              endpoint: { commandMetadata: { webCommandMetadata: { url: '/@test/streams' } } },
              content: {
                richGridRenderer: {
                  contents: [{
                    richItemRenderer: {
                      content: {
                        lockupViewModel: {
                          contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                          metadata: { lockupMetadataViewModel: { title: { content: '最近一场直播' } } },
                          contentImage: {
                            thumbnailViewModel: {
                              image: { sources: [{ url: 'https://i.ytimg.com/vi/old12345678/hqdefault.jpg' }] },
                            },
                          },
                        },
                      },
                    },
                  }],
                },
              },
            },
          }],
        },
      },
      recommendations: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' },
    }

    const meta = await collectYouTubeRoomMetadata(
      { input: 'https://www.youtube.com/@test' },
      {
        now: () => NOW,
        net: {
          request: async (req) => {
            urls.push(req.url)
            expect(req.networkPurpose).toBe('api')
            if (req.url.endsWith('/live')) {
              return { status: 200, ok: true, url: req.url, headers: {}, bodyText: '<html>offline</html>', dispatched: true }
            }
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: {},
              bodyText: makeScriptHtml('ytInitialData', streamsInitial),
              dispatched: true,
            }
          },
        },
      },
    )

    expect(urls).toEqual(['https://www.youtube.com/@test/live', 'https://www.youtube.com/@test/streams'])
    expect(meta).toMatchObject({
      roomId: CHANNEL,
      url: `https://www.youtube.com/channel/${CHANNEL}/live`,
      nickname: '频道甲',
      title: '最近一场直播',
      status: 'offline',
      rawAvatarUrl: 'https://yt3.ggpht.com/chan-a.jpg',
      rawCoverUrl: 'https://i.ytimg.com/vi/old12345678/hqdefault.jpg',
      lastStartedAt: null,
    })
  })
})

describe('YouTube following provider', () => {
  const makeYtCookies = (): PluginBrowserCookie[] => [
    { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'yt-login-secret', secure: true, httpOnly: true, expirationDate: Math.floor(NOW / 1000) + 3600 },
    { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'sapi-0', secure: true, httpOnly: false, expirationDate: Math.floor(NOW / 1000) + 3600 },
    { domain: '.youtube.com', path: '/', name: '__Secure-1PAPISID', value: 'sapi-1', secure: true, httpOnly: false, expirationDate: Math.floor(NOW / 1000) + 3600 },
    { domain: '.youtube.com', path: '/', name: '__Secure-3PAPISID', value: 'sapi-3', secure: true, httpOnly: false, expirationDate: Math.floor(NOW / 1000) + 3600 },
  ]

  it('reports source status with supportsLiveStatus: false', async () => {
    const status = await getYouTubeFollowingStatus({
      auth: {
        getStatus: async () => ({ platform: 'youtube', loggedIn: true, busy: false, revision: 'rev-1', nickname: 'YtTester' }),
        getCookieHeader: async () => null,
        getPlatformCredentials: async () => null,
      },
    })
    expect(status).toEqual({
      platform: 'youtube',
      loggedIn: true,
      busy: false,
      feedScope: 'all',
      supportsLiveStatus: false,
      accountLabel: 'YtTester',
    })
  })

  it('scopes FEchannels, passes authPlatform+authEpoch, signs SAPISIDHASH, rotates Set-Cookie in memory only, and never leaks cookies', async () => {
    const persisted = makeYtCookies()
    const capturedRequests: PluginNetRequest[] = []
    let call = 0

    const result = await readYouTubeFollowing({
      now: () => NOW,
      auth: {
        getStatus: async () => ({ platform: 'youtube', loggedIn: true, busy: false, revision: 'rev-42' }),
        getCookieHeader: async () => null,
        getPlatformCredentials: async <T = unknown>(_p: string, scope?: string) =>
          (scope === 'read-only-cookies' ? persisted as unknown as T : null),
      },
      net: {
        request: async (req) => {
          capturedRequests.push(req)
          call++
          if (call === 1) {
            return {
              status: 200,
              ok: true,
              url: req.url,
              headers: { 'content-type': 'text/html' },
              setCookies: ['SAPISID=sapi-rotated; Domain=.youtube.com; Path=/; Secure'],
              bodyText: makeFollowingHtml({
                delegatedSessionId: '104987654321098765432',
                sessionIndex: '1',
                channels: [{ id: 'UC1111111111111111111111', title: '品牌订阅A', handle: '@BrandA', thumb: '//yt3.ggpht.com/a.jpg' }],
                continuation: 'CONT-TOKEN-1',
                extraSidebarChannelId: 'UC9999999999999999999999',
              }),
              dispatched: true,
            }
          }
          return okJson({
            onResponseReceivedActions: [{
              appendContinuationItemsAction: {
                continuationItems: [{
                  channelRenderer: {
                    channelId: 'UC2222222222222222222222',
                    title: { simpleText: '品牌订阅B' },
                  },
                }],
              },
            }],
          }, req.url)
        },
      },
    })

    expect(capturedRequests).toHaveLength(2)
    expect(capturedRequests.every(r => r.networkPurpose === 'api' && r.authPlatform === 'youtube' && r.authEpoch === 'rev-42')).toBe(true)
    expect(result.supportsLiveStatus).toBe(false)
    expect(result.coverage).toBe('all-pages')
    expect(result.channels.map(c => c.id)).toEqual(['UC1111111111111111111111', 'UC2222222222222222222222'])
    expect(result.channels[0]).toMatchObject({
      roomId: '@BrandA',
      rawAvatarUrl: 'https://yt3.ggpht.com/a.jpg',
      status: 'unknown',
    })

    // Page 2 headers must include rotated SAPISIDHASH + 1P + 3P + Brand Account X-Goog-PageId.
    const page2Headers = capturedRequests[1]!.headers!
    const ts = Math.floor(NOW / 1000)
    const expectedHash = createHash('sha1').update(`${ts} sapi-rotated https://www.youtube.com`).digest('hex')
    expect(page2Headers.Authorization).toContain(`SAPISIDHASH ${ts}_${expectedHash}`)
    expect(page2Headers.Authorization).toContain('SAPISID1PHASH ')
    expect(page2Headers.Authorization).toContain('SAPISID3PHASH ')
    expect(page2Headers['X-Goog-PageId']).toBe('104987654321098765432')
    expect(page2Headers['X-Goog-AuthUser']).toBe('1')
    expect(page2Headers.Cookie).toContain('SAPISID=sapi-rotated')

    // Original persisted cookie snapshot was NOT mutated and no secret leaked into result DTO!
    expect(persisted.find(c => c.name === 'SAPISID')?.value).toBe('sapi-0')
    expect(JSON.stringify(result)).not.toMatch(/yt-login-secret|sapi-0|sapi-rotated|CONT-TOKEN-1/)
  })

  it('rejects LOGIN_INFO Set-Cookie invalidation and maps auth-changed to account-changed', async () => {
    const auth = {
      getStatus: async () => ({ platform: 'youtube', loggedIn: true, busy: false, revision: 'rev-1' }),
      getCookieHeader: async () => null,
      getPlatformCredentials: async <T = unknown>() => makeYtCookies() as unknown as T,
    }

    await expect(readYouTubeFollowing({
      now: () => NOW,
      auth,
      net: {
        request: async (req) => ({
          status: 200,
          ok: true,
          url: req.url,
          headers: {},
          setCookies: ['LOGIN_INFO=; Max-Age=0; Domain=.youtube.com; Path=/'],
          bodyText: makeFollowingHtml({ channels: [{ id: 'UC1111111111111111111111', title: 'A' }] }),
          dispatched: true,
        }),
      },
    })).rejects.toMatchObject({ code: 'following-login-required' })

    await expect(readYouTubeFollowing({
      now: () => NOW,
      auth,
      net: {
        request: async () => {
          throw Object.assign(new Error('账号状态已变化'), { code: 'auth-changed' })
        },
      },
    })).rejects.toMatchObject({ code: 'account-changed' })
  })
})
