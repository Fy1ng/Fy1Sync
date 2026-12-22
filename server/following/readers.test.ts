import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserCookie, HuyaSendCredentialSnapshot } from '../../electron/cookies'
import { buildHuyaSubscribeResponsePacket } from './huyaWupFixture'
import {
  FollowingReadError,
  readBilibiliFollowing,
  readDouyinFollowing,
  readHuyaFollowing,
  readTwitchFollowing,
  readYoutubeFollowing,
} from './readers'

const FIXED_NOW = Date.parse('2026-12-22T08:00:00Z')
const publicResolve = async () => ['93.184.216.34']

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  })
}

function makeYoutubeHtml(options: {
  loggedIn?: boolean
  delegatedSessionId?: string
  sessionIndex?: string
  clientVersion?: string
  channels?: Array<{ id: string; title: string; handle?: string; thumb?: string }>
  continuation?: string
  extraSidebarChannelId?: string
}): string {
  const cfg = {
    LOGGED_IN: options.loggedIn ?? true,
    SESSION_INDEX: options.sessionIndex ?? '0',
    ...(options.delegatedSessionId ? { DELEGATED_SESSION_ID: options.delegatedSessionId } : {}),
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT: {
      client: {
        clientName: 'WEB',
        clientVersion: options.clientVersion ?? '2.20261222.00.00',
        visitorData: 'VISITOR-123',
      },
    },
  }
  const contents: unknown[] = (options.channels ?? []).map(ch => ({
    channelRenderer: {
      channelId: ch.id,
      title: { simpleText: ch.title },
      descriptionSnippet: { runs: [{ text: `关于 ${ch.title}` }] },
      navigationEndpoint: {
        browseEndpoint: {
          browseId: ch.id,
          ...(ch.handle ? { canonicalBaseUrl: `/${ch.handle}` } : {}),
        },
      },
      thumbnail: ch.thumb ? { thumbnails: [{ url: ch.thumb }] } : undefined,
    },
  }))
  if (options.continuation) {
    contents.push({
      continuationItemRenderer: {
        continuationEndpoint: {
          continuationCommand: { token: options.continuation },
        },
      },
    })
  }
  const initialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              tabIdentifier: 'FEchannels',
              selected: true,
              content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents } }] } },
            },
          },
          ...(options.extraSidebarChannelId ? [{
            tabRenderer: {
              tabIdentifier: 'FErecommendations',
              selected: false,
              content: {
                channelRenderer: {
                  channelId: options.extraSidebarChannelId,
                  title: { simpleText: '无关推荐频道' },
                },
              },
            },
          }] : []),
        ],
      },
    },
  }
  return `<!doctype html><html><head><script>ytcfg.set(${JSON.stringify(cfg)});</script></head><body><script>var ytInitialData = ${JSON.stringify(initialData)};</script></body></html>`
}

describe('readBilibiliFollowing', () => {
  it('paginates across raw pages without stopping when roomid <= 0 entries are filtered', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input))
      const page = url.searchParams.get('page')
      if (page === '1') {
        return jsonResponse({
          code: 0,
          data: {
            totalPage: 2,
            list: [
              { roomid: 0, uname: '无直播间UP', live_status: 0 },
              { roomid: 1001, uname: 'B站主播A', title: '开播中', live_status: 1, face: 'https://i0.hdslb.com/a.jpg', area_name_v2: '英雄联盟', record_live_time: 1730000000 },
            ],
          },
        })
      }
      return jsonResponse({
        code: 0,
        data: {
          totalPage: 2,
          list: [
            { roomid: 1002, uname: 'B站主播B', title: '轮播中', live_status: 2, face: '//i1.hdslb.com/b.jpg' },
            { roomid: 1001, uname: '重复主播', live_status: 1 },
          ],
        },
      })
    })

    const result = await readBilibiliFollowing({
      cookieHeader: async () => 'SESSDATA=secret-bili-sess; DedeUserID=9988',
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result.coverage).toBe('all-pages')
    expect(result.feedScope).toBe('all')
    expect(result.supportsLiveStatus).toBe(true)
    expect(result.channels).toHaveLength(2)
    expect(result.channels[0]).toMatchObject({
      id: '1001',
      input: 'https://live.bilibili.com/1001',
      nickname: 'B站主播A',
      status: 'live',
      area: '英雄联盟',
      startedAt: 1730000000 * 1000,
    })
    expect(result.channels[1]).toMatchObject({ id: '1002', status: 'replay' })
  })

  it('rejects unauthenticated cookies and -101 without leaking secrets, and degrades gracefully on page 2 failure', async () => {
    await expect(readBilibiliFollowing({
      cookieHeader: async () => 'buvid3=abc',
      fetchImpl: vi.fn(),
      resolve: publicResolve,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })

    const err101 = await readBilibiliFollowing({
      cookieHeader: async () => 'SESSDATA=SUPER_SECRET_SESS; DedeUserID=123',
      fetchImpl: vi.fn(async () => jsonResponse({ code: -101, message: 'SUPER_SECRET_SESS invalid' })),
      resolve: publicResolve,
    }, new AbortController().signal).catch(error => error)
    expect(err101).toBeInstanceOf(FollowingReadError)
    expect(err101.code).toBe('following-login-required')
    expect(String(err101.message)).not.toContain('SUPER_SECRET_SESS')

    let calls = 0
    const partial = await readBilibiliFollowing({
      cookieHeader: async () => 'SESSDATA=ok; DedeUserID=123',
      fetchImpl: vi.fn(async () => {
        calls++
        if (calls === 1) {
          return jsonResponse({ code: 0, data: { totalPage: 2, list: [{ roomid: 2001, uname: '主播1', live_status: 1 }] } })
        }
        return jsonResponse({ code: 500 }, 500)
      }),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)
    expect(partial.coverage).toBe('partial')
    expect(partial.channels).toHaveLength(1)
    expect(partial.notice).toContain('部分')
  })

  it('returns partial results on subsequent-page overall timeout and reports page-1 timeout as following-unavailable rather than cancelled', async () => {
    vi.useFakeTimers()
    try {
      let page = 0
      const partialPromise = readBilibiliFollowing({
        cookieHeader: async () => 'SESSDATA=ok; DedeUserID=123',
        fetchImpl: vi.fn<typeof fetch>(async (_input, init) => {
          page++
          if (page === 1) {
            return jsonResponse({ code: 0, data: { totalPage: 2, list: [{ roomid: 3001, uname: '第一页主播', live_status: 1 }] } })
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true })
          })
        }),
        resolve: publicResolve,
        now: () => FIXED_NOW,
      }, new AbortController().signal)

      await vi.advanceTimersByTimeAsync(26_000)
      const partial = await partialPromise
      expect(partial.coverage).toBe('partial')
      expect(partial.channels).toHaveLength(1)
      expect(partial.channels[0]?.id).toBe('3001')
      expect(partial.notice).toContain('超时')

      // Page-1 timeout with no prior pages must throw following-unavailable (not cancelled).
      const page1Promise = readBilibiliFollowing({
        cookieHeader: async () => 'SESSDATA=ok; DedeUserID=123',
        fetchImpl: vi.fn<typeof fetch>(async (_input, init) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true })
        })),
        resolve: publicResolve,
        now: () => FIXED_NOW,
      }, new AbortController().signal)
      const page1Rejection = expect(page1Promise).rejects.toMatchObject({ code: 'following-unavailable' })
      await vi.advanceTimersByTimeAsync(26_000)
      await page1Rejection
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('readHuyaFollowing', () => {
  const validSnapshot = (patch: Partial<HuyaSendCredentialSnapshot> = {}): HuyaSendCredentialSnapshot => ({
    checkLoginHeader: 'udb_uid=5566; udb_biztoken=tok-valid',
    sendHeader: 'udb_uid=5566; udb_biztoken=tok-valid; guid=my-guid; secret_cookie=NEVER_SEND_ME',
    cookieUid: '5566',
    scopeTrusted: true,
    hasCheckAuth: true,
    hasSendAuth: true,
    expiresAtMs: FIXED_NOW + 60_000,
    credentialRevision: 1,
    fileRevision: 1,
    ...patch,
  })

  it('rejects untrusted scope, expired credentials, and missing send auth BEFORE any network call', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(readHuyaFollowing({
      readCredentials: async () => validSnapshot({ scopeTrusted: false }),
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-scope-untrusted' })

    await expect(readHuyaFollowing({
      readCredentials: async () => validSnapshot({ expiresAtMs: FIXED_NOW - 1 }),
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })

    await expect(readHuyaFollowing({
      readCredentials: async () => validSnapshot({ sendHeader: 'udb_uid=9999; udb_biztoken=mismatch' }),
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })

    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('sends only allowlisted cookies in binary WUP POST, paginates, decodes entities, refuses redirects, and detects mid-flight revision changes', async () => {
    const bodies: Uint8Array[] = []
    let pageCalls = 0
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      pageCalls++
      const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array()
      bodies.push(bytes)
      const packet = pageCalls === 1
        ? buildHuyaSubscribeResponsePacket({
            requestId: 1,
            total: 2,
            pageSize: 1,
            pageIndex: 0,
            items: [{ roomId: 8801, nick: '虎牙 &amp; A', isLive: 1, gameName: 'DOTA2', liveDesc: 'TI &lt;决赛&gt;', attendeeCount: 999, avatar: 'https://huyaimg.msstatic.com/1.png' }],
          })
        : buildHuyaSubscribeResponsePacket({
            requestId: 2,
            total: 2,
            pageSize: 1,
            pageIndex: 1,
            items: [{ roomId: 0, privateHost: 'alias8802', nick: '虎牙B', isLive: 0 }],
          })
      return new Response(packet, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    })

    const result = await readHuyaFollowing({
      readCredentials: async () => validSnapshot(),
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(Buffer.from(bodies[0]!).toString('utf8')).toContain('udb_biztoken=tok-valid')
    expect(Buffer.from(bodies[0]!).toString('utf8')).not.toContain('NEVER_SEND_ME')
    expect(result.channels).toHaveLength(2)
    expect(result.channels[0]).toMatchObject({
      id: '8801',
      input: 'https://www.huya.com/8801',
      nickname: '虎牙 & A',
      title: 'TI <决赛>',
      status: 'live',
      popularity: 999,
    })
    expect(result.channels[1]).toMatchObject({
      id: 'alias8802',
      input: 'https://www.huya.com/alias8802',
      status: 'offline',
    })

    // 307/308 redirect is refused by safeFetch maxRedirects: 0 without following.
    const redirectFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 307, headers: { Location: 'https://evil.example/' } }))
    await expect(readHuyaFollowing({
      readCredentials: async () => validSnapshot(),
      fetchImpl: redirectFetch,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-unavailable' })
    expect(redirectFetch).toHaveBeenCalledTimes(1)

    // Mid-flight credentialRevision change aborts with account-changed.
    let rev = 1
    await expect(readHuyaFollowing({
      readCredentials: async () => validSnapshot({ credentialRevision: rev }),
      fetchImpl: vi.fn(async () => {
        rev = 2
        return new Response(buildHuyaSubscribeResponsePacket({ requestId: 1, total: 1, pageSize: 1, items: [{ roomId: 1 }] }), { status: 200 })
      }),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'account-changed' })

    // Negative WUP auth code maps to following-login-required.
    await expect(readHuyaFollowing({
      readCredentials: async () => validSnapshot(),
      fetchImpl: vi.fn(async () => new Response(buildHuyaSubscribeResponsePacket({ requestId: 1, returnCode: -905, omitTRsp: true }), { status: 200 })),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })
  })
})

describe('readTwitchFollowing', () => {
  it('paginates via endCursor, detects cursor loops, and classifies GraphQL errors without leaking OAuth tokens', async () => {
    let call = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      call++
      if (call === 1) {
        return jsonResponse({
          data: {
            currentUser: {
              id: 'u1',
              follows: {
                edges: [{
                  node: {
                    id: '1',
                    login: 'PGL_Dota2',
                    displayName: 'PGL',
                    profileImageURL: 'https://static-cdn.jtvnw.net/pgl.png',
                    broadcastSettings: { title: 'Fallback Title' },
                    stream: { id: 's1', title: 'Live Major', type: 'live', createdAt: '2026-12-22T07:00:00Z', viewersCount: 12000 },
                  },
                }],
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
              },
            },
          },
        })
      }
      return jsonResponse({
        data: {
          currentUser: {
            id: 'u1',
            follows: {
              edges: [{
                node: {
                  id: '2',
                  login: 'esl_cs',
                  displayName: 'ESL',
                  profileImageURL: '',
                  broadcastSettings: { title: 'Offline Title' },
                  stream: null,
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: 'cursor-1' }, // repeated cursor!
            },
          },
        },
      })
    })

    const result = await readTwitchFollowing({
      twitchAuthorization: async () => 'OAuth SECRET_TWITCH_TOKEN',
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result.coverage).toBe('partial')
    expect(result.channels).toHaveLength(2)
    expect(result.channels[0]).toMatchObject({ id: 'pgl_dota2', input: 'https://www.twitch.tv/pgl_dota2', status: 'live', title: 'Live Major', popularity: 12000 })
    expect(result.channels[1]).toMatchObject({ id: 'esl_cs', status: 'offline', title: 'Offline Title' })

    const gqlAuthErr = await readTwitchFollowing({
      twitchAuthorization: async () => 'OAuth SECRET_TWITCH_TOKEN',
      fetchImpl: vi.fn(async () => jsonResponse({ errors: [{ message: 'Invalid OAuth token SECRET_TWITCH_TOKEN' }], data: { currentUser: null } })),
      resolve: publicResolve,
    }, new AbortController().signal).catch(error => error)
    expect(gqlAuthErr).toBeInstanceOf(FollowingReadError)
    expect(gqlAuthErr.code).toBe('following-login-required')
    expect(String(gqlAuthErr.message)).not.toContain('SECRET_TWITCH_TOKEN')

    await expect(readTwitchFollowing({
      twitchAuthorization: async () => 'OAuth ok',
      fetchImpl: vi.fn(async () => jsonResponse({ errors: [{ message: 'rate limit exceeded' }] })),
      resolve: publicResolve,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-rate-limited' })
  })
})

describe('readDouyinFollowing', () => {
  it('returns live-only channels keyed by web_rid and handles empty feed and 20003 login-required', async () => {
    const result = await readDouyinFollowing({
      cookieHeader: async () => 'sessionid=dy-secret; ttwid=123',
      fetchImpl: vi.fn(async () => jsonResponse({
        status_code: 0,
        data: {
          data: [
            {
              web_rid: '77889900',
              room: {
                id: 999999999999999,
                title: '抖音直播标题',
                status: 2,
                room_view_stats: { display_value: 3456 },
                owner: { nickname: '抖音主播', avatar_thumb: { url_list: ['https://p3-webcast.douyinpic.com/a.jpeg'] } },
              },
            },
          ],
        },
      })),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)

    expect(result.feedScope).toBe('live-only')
    expect(result.coverage).toBe('all-pages')
    expect(result.channels).toHaveLength(1)
    expect(result.channels[0]).toMatchObject({
      id: '77889900',
      input: 'https://live.douyin.com/77889900',
      nickname: '抖音主播',
      status: 'live',
      popularity: 3456,
    })

    const empty = await readDouyinFollowing({
      cookieHeader: async () => 'sessionid_ss=ok',
      fetchImpl: vi.fn(async () => jsonResponse({ status_code: 0, data: { data: [] } })),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)
    expect(empty.channels).toEqual([])
    expect(empty.feedScope).toBe('live-only')

    await expect(readDouyinFollowing({
      cookieHeader: async () => 'sessionid=expired',
      fetchImpl: vi.fn(async () => jsonResponse({ status_code: 20003 })),
      resolve: publicResolve,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })
  })
})

describe('readYoutubeFollowing', () => {
  const makeYtCookies = (): BrowserCookie[] => [
    { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'yt-login', secure: true, httpOnly: true, expirationDate: Math.floor(FIXED_NOW / 1000) + 3600 },
    { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'sapi-0', secure: true, httpOnly: false, expirationDate: Math.floor(FIXED_NOW / 1000) + 3600 },
    { domain: '.youtube.com', path: '/', name: '__Secure-1PAPISID', value: 'sapi-1', secure: true, httpOnly: false, expirationDate: Math.floor(FIXED_NOW / 1000) + 3600 },
    { domain: '.youtube.com', path: '/', name: '__Secure-3PAPISID', value: 'sapi-3', secure: true, httpOnly: false, expirationDate: Math.floor(FIXED_NOW / 1000) + 3600 },
  ]

  it('scopes parsing to FEchannels, signs continuation with SAPISID/1P/3P + Brand Account X-Goog-PageId, and rotates cookies in memory only', async () => {
    const persistedSnapshot = makeYtCookies()
    const capturedHeaders: Record<string, string>[] = []
    let call = 0
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      call++
      capturedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
      if (call === 1) {
        const html = makeYoutubeHtml({
          delegatedSessionId: '104987654321098765432',
          sessionIndex: '1',
          channels: [{ id: 'UC1111111111111111111111', title: '品牌订阅A', handle: '@BrandA', thumb: '//yt3.ggpht.com/a.jpg' }],
          continuation: 'CONT-TOKEN-1',
          extraSidebarChannelId: 'UC9999999999999999999999',
        })
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': 'SAPISID=sapi-rotated; Domain=.youtube.com; Path=/; Secure',
          },
        })
      }
      return jsonResponse({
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
      })
    })

    const result = await readYoutubeFollowing({
      withReadOnlyCookies: async cb => cb(structuredClone(persistedSnapshot), {
        hasPendingWaiters: () => false,
        signal: new AbortController().signal,
      }),
      fetchImpl,
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result.supportsLiveStatus).toBe(false)
    expect(result.coverage).toBe('all-pages')
    // Must exclude unrelated sidebar recommendation channel UC999...
    expect(result.channels.map(c => c.id)).toEqual(['UC1111111111111111111111', 'UC2222222222222222222222'])
    expect(result.channels[0]).toMatchObject({
      input: 'https://www.youtube.com/channel/UC1111111111111111111111/live',
      roomId: '@BrandA',
      status: 'unknown',
    })

    // Page 2 must carry rotated SAPISIDHASH + SAPISID1PHASH + SAPISID3PHASH + X-Goog-PageId.
    const page2Headers = capturedHeaders[1]!
    const ts = Math.floor(FIXED_NOW / 1000)
    const expectedRotated = createHash('sha1').update(`${ts} sapi-rotated https://www.youtube.com`).digest('hex')
    expect(page2Headers['authorization']).toContain(`SAPISIDHASH ${ts}_${expectedRotated}`)
    expect(page2Headers['authorization']).toContain('SAPISID1PHASH ')
    expect(page2Headers['authorization']).toContain('SAPISID3PHASH ')
    expect(page2Headers['x-goog-pageid']).toBe('104987654321098765432')
    expect(page2Headers['x-goog-authuser']).toBe('1')
    expect(page2Headers['cookie']).toContain('SAPISID=sapi-rotated')
    // Original persisted cookie array was never mutated.
    expect(persistedSnapshot.find(c => c.name === 'SAPISID')?.value).toBe('sapi-0')
  })

  it('yields early when playback waiters are queued and rejects Set-Cookie auth invalidation', async () => {
    let waiters = false
    const yieldResult = await readYoutubeFollowing({
      withReadOnlyCookies: async cb => cb(makeYtCookies(), {
        hasPendingWaiters: () => waiters,
        signal: new AbortController().signal,
      }),
      fetchImpl: vi.fn(async () => {
        waiters = true
        return new Response(makeYoutubeHtml({
          channels: [{ id: 'UC1111111111111111111111', title: '频道1' }],
          continuation: 'NEXT-TOKEN',
        }), { status: 200 })
      }),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)
    expect(yieldResult.coverage).toBe('partial')
    expect(yieldResult.channels).toHaveLength(1)
    expect(yieldResult.notice).toContain('视频解析')

    // Set-Cookie clearing LOGIN_INFO on page 1 must throw following-login-required.
    await expect(readYoutubeFollowing({
      withReadOnlyCookies: async cb => cb(makeYtCookies(), {
        hasPendingWaiters: () => false,
        signal: new AbortController().signal,
      }),
      fetchImpl: vi.fn(async () => new Response(makeYoutubeHtml({
        channels: [{ id: 'UC1111111111111111111111', title: '频道1' }],
      }), {
        status: 200,
        headers: { 'Set-Cookie': 'LOGIN_INFO=; Max-Age=0; Domain=.youtube.com; Path=/' },
      })),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })

    // Set-Cookie clearing LOGIN_INFO on continuation page 2 must also throw following-login-required.
    let call = 0
    await expect(readYoutubeFollowing({
      withReadOnlyCookies: async cb => cb(makeYtCookies(), {
        hasPendingWaiters: () => false,
        signal: new AbortController().signal,
      }),
      fetchImpl: vi.fn(async () => {
        call++
        if (call === 1) {
          return new Response(makeYoutubeHtml({
            channels: [{ id: 'UC1111111111111111111111', title: '频道1' }],
            continuation: 'CONT-2',
          }), { status: 200 })
        }
        return jsonResponse({
          onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [] } }],
        }, 200, { 'Set-Cookie': 'LOGIN_INFO=; Max-Age=0; Domain=.youtube.com; Path=/' })
      }),
      resolve: publicResolve,
      now: () => FIXED_NOW,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'following-login-required' })
  })
})
