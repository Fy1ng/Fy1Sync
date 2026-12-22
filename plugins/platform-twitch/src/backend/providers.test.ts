import { describe, expect, it, vi } from 'vitest'
import type {
  PluginBackendContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginPlatformAuthStatus,
  PluginPlatformProvider,
} from '../../../../packages/plugin-sdk'
import { activate, deactivate } from './index'
import {
  getTwitchFollowingStatus,
  readTwitchFollowing,
  TwitchFollowingError,
} from './followingProvider'
import { collectTwitchRoomMetadata, parseTwitchRoomMetadata } from './roomMetadata'
import { searchTwitchChannels, TwitchSearchError } from './searchProvider'
import { resolveTwitchStream } from './streamResolver'

const FIXED_NOW = Date.parse('2026-11-25T14:00:00.000Z')

function netOk(url: string, body: unknown, overrides: Partial<PluginNetResponse> = {}): PluginNetResponse {
  return {
    status: 200,
    ok: true,
    url,
    headers: { 'content-type': typeof body === 'string' ? 'application/vnd.apple.mpegurl' : 'application/json' },
    bodyText: typeof body === 'string' ? body : JSON.stringify(body),
    dispatched: true,
    ...overrides,
  }
}

const STANDARD_MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=99999999,CODECS="mp4a.40.2",VIDEO="audio_only"',
  'audio.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=10000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="1440p60"',
  '1440p60.m3u8?sig=fixture',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
  'source.m3u8?sig=fixture',
  '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,FRAME-RATE=60,CODECS="avc1.4D4020,mp4a.40.2",VIDEO="720p60"',
  '720p60.m3u8?sig=fixture',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="720p30"',
  '720p30.m3u8?sig=fixture',
].join('\n')

describe('resolveTwitchStream', () => {
  it('resolves anonymous and OAuth streams with mediaScopeId, mediaIsChild, qualities, and auth redaction', async () => {
    const requests: PluginNetRequest[] = []
    const request = vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => {
      requests.push(req)
      if (req.url === 'https://gql.twitch.tv/gql') {
        return netOk(req.url, {
          data: {
            streamPlaybackAccessToken: { value: '{"channel":"esl_csgo"}', signature: 'sig-123' },
            user: { displayName: 'ESL_CSGO' },
          },
        })
      }
      return netOk('https://edge.ttvnw.net/live/final/master.m3u8', STANDARD_MASTER, {
        mediaScopeId: 'scope-twitch-1',
      })
    })
    const getAuthorization = vi.fn(async () => 'OAuth SECRET_TWITCH_OAUTH_TOKEN_0000')

    const res = await resolveTwitchStream(
      { input: 'https://www.twitch.tv/ESL_CSGO', platform: 'twitch' },
      { net: { request }, auth: { getAuthorization }, randomHex: () => 'deadbeef'.repeat(4) },
    )

    expect(getAuthorization).toHaveBeenCalledWith('twitch', 'https://gql.twitch.tv/gql')
    expect(requests).toHaveLength(2)
    expect(requests[0]!.networkPurpose).toBe('media')
    expect(requests[0]!.headers?.['client-id']).toBe('kimne78kx3ncx6brgo4mv6wki5h1ko')
    expect(requests[0]!.headers?.Authorization).toBe('OAuth SECRET_TWITCH_OAUTH_TOKEN_0000')
    expect(requests[1]!.networkPurpose).toBe('media')
    expect(requests[1]!.platform).toBe('twitch')
    const usherUrl = new URL(requests[1]!.url)
    expect(usherUrl.pathname).toBe('/api/channel/hls/esl_csgo.m3u8')
    expect(usherUrl.searchParams.get('supported_codecs')).toBe('av1,h265,h264')
    expect(usherUrl.searchParams.get('sig')).toBe('sig-123')

    expect(res).toMatchObject({
      ok: true,
      stream: {
        platform: 'twitch',
        channel: 'esl_csgo',
        displayRoom: 'esl_csgo',
        streamerName: 'ESL_CSGO',
        label: 'Twitch ESL_CSGO',
        kind: 'hls',
        requiresProxy: true,
        mediaScopeId: 'scope-twitch-1',
        mediaIsChild: true,
        quality: '1440p60',
        videoCodec: 'hevc',
        url: 'https://edge.ttvnw.net/live/final/1440p60.m3u8?sig=fixture',
        notes: [],
      },
    })
    expect(JSON.stringify(res)).not.toContain('SECRET_TWITCH_OAUTH_TOKEN_0000')
  })

  it('supports preferHighestQuality=false, compactStream, explicit quality, missing quality note, and codec-qualified preservation', async () => {
    const makeNet = (master: string) => ({
      request: vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => {
        if (req.url === 'https://gql.twitch.tv/gql') {
          return netOk(req.url, {
            data: {
              streamPlaybackAccessToken: { value: 'tok', signature: 'sig' },
              user: { displayName: 'Tester' },
            },
          })
        }
        return netOk('https://video.ttvnw.net/master.m3u8', master, { mediaScopeId: 'scope-q' })
      }),
    })

    const capped = await resolveTwitchStream(
      { input: 'tester', platform: 'twitch', preferHighestQuality: false },
      { net: makeNet(STANDARD_MASTER) },
    )
    expect(capped).toMatchObject({ ok: true, stream: { quality: 'chunked' } })

    const compact = await resolveTwitchStream(
      { input: 'tester', platform: 'twitch', preferHighestQuality: false, compactStream: true },
      { net: makeNet(STANDARD_MASTER) },
    )
    expect(compact).toMatchObject({ ok: true, stream: { quality: '720p30' } })

    const missingFallback = await resolveTwitchStream(
      { input: 'tester', platform: 'twitch', quality: '2160p60', preferHighestQuality: false, compactStream: true },
      { net: makeNet(STANDARD_MASTER) },
    )
    expect(missingFallback).toMatchObject({
      ok: true,
      stream: { quality: 'chunked' },
    })
    expect(missingFallback.ok && missingFallback.stream.notes?.[0]).toContain('所选画质不可用，已切换为 1080p60（原画）')

    const multiCodecMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="av01.0.08M.08,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/av1.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/hevc.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/avc.m3u8',
    ].join('\n')
    const pickedHevc = await resolveTwitchStream(
      { input: 'tester', platform: 'twitch', quality: 'chunked:hevc' },
      { net: makeNet(multiCodecMaster) },
    )
    expect(pickedHevc).toMatchObject({
      ok: true,
      stream: { quality: 'chunked:hevc', videoCodec: 'hevc', url: 'https://video.ttvnw.net/hevc.m3u8' },
    })

    const hevcOnlyMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/hevc-renewed.m3u8',
    ].join('\n')
    const preserved = await resolveTwitchStream(
      { input: 'tester', platform: 'twitch', quality: 'chunked:hevc' },
      { net: makeNet(hevcOnlyMaster) },
    )
    expect(preserved).toMatchObject({
      ok: true,
      stream: {
        quality: 'chunked:hevc',
        videoCodec: 'hevc',
        qualities: [{ id: 'chunked:hevc', label: '1080p60（原画）', height: 1080, fps: 60, videoCodec: 'hevc' }],
      },
    })
  })

  it('propagates companion audioUrl when paired and falls back to master URL when unpaired', async () => {
    const pairedMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-hi",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=9200000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",AUDIO="aud-hi",VIDEO="1440p60"',
      'video.m3u8',
    ].join('\n')
    const res = await resolveTwitchStream(
      { input: 'esl_csgo', platform: 'twitch' },
      {
        net: {
          request: vi.fn(async (req) => req.url.includes('gql')
            ? netOk(req.url, { data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } })
            : netOk('https://video.ttvnw.net/live/master.m3u8', pairedMaster, { mediaScopeId: 's-aud' })),
        },
      },
    )
    expect(res).toMatchObject({
      ok: true,
      stream: {
        url: 'https://video.ttvnw.net/live/video.m3u8',
        audioUrl: 'https://video.ttvnw.net/live/audio.m3u8',
      },
    })
  })

  it('classifies unsupported-url, not-live, room-not-found, restricted, login-required, and upstream-error cleanly', async () => {
    const unusedNet = { request: vi.fn(async () => { throw new Error('must not call') }) }
    await expect(resolveTwitchStream({ input: 'https://www.twitch.tv/directory', platform: 'twitch' }, { net: unusedNet }))
      .resolves.toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    expect(unusedNet.request).not.toHaveBeenCalled()

    // GQL 401 with OAuth -> login-required
    await expect(resolveTwitchStream(
      { input: 'esl_csgo', platform: 'twitch' },
      {
        auth: { getAuthorization: async () => 'OAuth EXPIRED_SECRET' },
        net: { request: async (req) => netOk(req.url, {}, { status: 401, ok: false }) },
      },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'login-required', status: 401 } })

    // Explicit user: null -> room-not-found
    await expect(resolveTwitchStream(
      { input: 'ghost_channel', platform: 'twitch' },
      { net: { request: async (req) => netOk(req.url, { data: { streamPlaybackAccessToken: null, user: null } }) } },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'room-not-found' } })

    // Missing token -> not-live
    await expect(resolveTwitchStream(
      { input: 'offline_ch', platform: 'twitch' },
      { net: { request: async (req) => netOk(req.url, { data: { streamPlaybackAccessToken: null, user: { displayName: 'Offline' } } }) } },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'not-live' } })

    // Usher 404 -> not-live
    await expect(resolveTwitchStream(
      { input: 'offline_ch', platform: 'twitch' },
      {
        net: {
          request: async (req) => req.url.includes('gql')
            ? netOk(req.url, { data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } })
            : netOk(req.url, 'Not Found', { status: 404, ok: false }),
        },
      },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'not-live', status: 404 } })

    // Usher 403 -> restricted
    await expect(resolveTwitchStream(
      { input: 'geo_ch', platform: 'twitch' },
      {
        net: {
          request: async (req) => req.url.includes('gql')
            ? netOk(req.url, { data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } })
            : netOk(req.url, 'Forbidden', { status: 403, ok: false }),
        },
      },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'restricted', status: 403 } })

    // Signed-in GQL errors mentioning "playback token" or geo-restriction must NOT be misclassified as login-required
    await expect(resolveTwitchStream(
      { input: 'geo_ch', platform: 'twitch' },
      {
        auth: { getAuthorization: async () => 'OAuth VALID_USER_TOKEN' },
        net: {
          request: async (req) => netOk(req.url, {
            errors: [{ message: 'geo-restricted: playback token unavailable in your region' }],
            data: null,
          }),
        },
      },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'restricted' } })

    await expect(resolveTwitchStream(
      { input: 'esl_csgo', platform: 'twitch' },
      {
        auth: { getAuthorization: async () => 'OAuth VALID_USER_TOKEN' },
        net: {
          request: async (req) => netOk(req.url, {
            errors: [{ message: 'failed to issue playback access token' }],
            data: null,
          }),
        },
      },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'upstream-error' } })

    // Explicit OAuth auth failure in GQL errors DOES classify as login-required when signed in
    await expect(resolveTwitchStream(
      { input: 'esl_csgo', platform: 'twitch' },
      {
        auth: { getAuthorization: async () => 'OAuth EXPIRED_USER_TOKEN' },
        net: {
          request: async (req) => netOk(req.url, {
            errors: [{ message: 'Invalid OAuth token' }],
            data: null,
          }),
        },
      },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'login-required' } })

    // GQL errors without token -> upstream-error (not misclassified as not-live)
    await expect(resolveTwitchStream(
      { input: 'esl_csgo', platform: 'twitch' },
      { net: { request: async (req) => netOk(req.url, { errors: [{ message: 'internal server error' }], data: null }) } },
    )).resolves.toMatchObject({ ok: false, failure: { code: 'upstream-error' } })

    // Malformed playlist error redacts sensitive query parameters
    const malformed = await resolveTwitchStream(
      { input: 'broken_ch', platform: 'twitch' },
      {
        net: {
          request: async (req) => {
            if (req.url.includes('gql')) {
              return netOk(req.url, { data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } })
            }
            throw new Error('Failed https://usher.ttvnw.net/api/channel/hls/broken_ch.m3u8?sig=TOP_SECRET&token=PRIVATE')
          },
        },
      },
    )
    expect(malformed).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
    expect(JSON.stringify(malformed)).not.toContain('TOP_SECRET')
    expect(JSON.stringify(malformed)).not.toContain('PRIVATE')
  })
})

describe('searchTwitchChannels', () => {
  it('parses live, rerun, and offline channels with deduplication and validated image URLs', async () => {
    const request = vi.fn(async (req: PluginNetRequest) => netOk(req.url, {
      data: {
        searchFor: {
          channels: {
            edges: [
              {
                item: {
                  id: '101',
                  login: 'ESL_CS',
                  displayName: '<b>ESL CS</b>',
                  profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
                  broadcastSettings: { title: 'Fallback Title', game: { displayName: 'CS2' } },
                  stream: {
                    id: '5001',
                    title: 'IEM Finals &amp; Live',
                    viewersCount: 42000,
                    type: 'live',
                    previewImageURL: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_esl_cs-440x248.jpg',
                    game: { displayName: 'Counter-Strike' },
                  },
                },
              },
              {
                // Duplicate login should be ignored
                item: { id: '101', login: 'esl_cs', displayName: 'Duplicate' },
              },
              {
                item: {
                  id: '102',
                  login: 'esl_rerun',
                  displayName: 'ESL Rerun',
                  profileImageURL: 'https://evil.example/avatar.png',
                  broadcastSettings: { title: 'Rerun Cast' },
                  stream: {
                    id: '5002',
                    title: 'Classic Match',
                    viewersCount: 1500,
                    type: 'rerun',
                    previewImageURL: 'https://static-cdn.jtvnw.net/previews-ttv/rerun.jpg',
                    game: { displayName: 'Dota 2' },
                  },
                },
              },
              {
                item: {
                  id: '103',
                  login: 'shroud',
                  displayName: 'shroud',
                  profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/shroud.png',
                  broadcastSettings: { title: 'Offline Stream', game: { displayName: 'VALORANT' } },
                  stream: null,
                },
              },
            ],
          },
        },
      },
    }))

    const items = await searchTwitchChannels({ query: 'esl' }, { net: { request } })
    expect(items).toEqual([
      {
        id: 'twitch:esl_cs',
        platform: 'twitch',
        roomId: 'esl_cs',
        displayRoom: 'esl_cs',
        url: 'https://www.twitch.tv/esl_cs',
        nickname: 'ESL CS',
        title: 'IEM Finals & Live',
        category: 'Counter-Strike',
        status: 'live',
        viewerCount: 42000,
        rawCoverUrl: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_esl_cs-440x248.jpg',
        rawAvatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
        relevanceRank: 0,
      },
      {
        id: 'twitch:esl_rerun',
        platform: 'twitch',
        roomId: 'esl_rerun',
        displayRoom: 'esl_rerun',
        url: 'https://www.twitch.tv/esl_rerun',
        nickname: 'ESL Rerun',
        title: 'Classic Match',
        category: 'Dota 2',
        status: 'replay',
        viewerCount: 1500,
        rawCoverUrl: 'https://static-cdn.jtvnw.net/previews-ttv/rerun.jpg',
        rawAvatarUrl: null,
        relevanceRank: 2,
      },
      {
        id: 'twitch:shroud',
        platform: 'twitch',
        roomId: 'shroud',
        displayRoom: 'shroud',
        url: 'https://www.twitch.tv/shroud',
        nickname: 'shroud',
        title: 'Offline Stream',
        category: 'VALORANT',
        status: 'offline',
        viewerCount: null,
        rawCoverUrl: null,
        rawAvatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/shroud.png',
        relevanceRank: 3,
      },
    ])
  })

  it('throws rate-limited on HTTP 429 and unavailable on GQL errors', async () => {
    await expect(searchTwitchChannels(
      { query: 'cs2' },
      { net: { request: async (req) => netOk(req.url, {}, { status: 429, ok: false }) } },
    )).rejects.toMatchObject({ code: 'rate-limited' })

    const err = await searchTwitchChannels(
      { query: 'cs2' },
      { net: { request: async (req) => netOk(req.url, { errors: [{ message: 'service error' }] }) } },
    ).catch(e => e)
    expect(err).toBeInstanceOf(TwitchSearchError)
    expect(err.code).toBe('unavailable')
  })
})

describe('roomMetadata', () => {
  it('parses live, replay, and offline Twitch room metadata and rejects GQL errors or missing stream field', async () => {
    const baseUser = {
      id: '9001',
      login: 'esl_csgo',
      displayName: 'ESL_CSGO',
      profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
      broadcastSettings: { title: 'Last Broadcast Title' },
    }
    const offline = parseTwitchRoomMetadata({ data: { user: { ...baseUser, stream: null } } }, 'esl_csgo', FIXED_NOW)
    expect(offline).toEqual({
      roomId: 'esl_csgo',
      url: 'https://www.twitch.tv/esl_csgo',
      nickname: 'ESL_CSGO',
      title: 'Last Broadcast Title',
      rawAvatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/esl.png',
      rawCoverUrl: null,
      status: 'offline',
      lastStartedAt: null,
      startTimeSource: null,
    })

    const collected = await collectTwitchRoomMetadata(
      { input: 'https://www.twitch.tv/ESL_CSGO' },
      {
        now: () => FIXED_NOW,
        net: {
          request: async (req) => netOk(req.url, {
            data: {
              user: {
                ...baseUser,
                stream: { id: '777', title: 'Grand Final', type: 'live', createdAt: '2026-11-25T13:30:00Z' },
              },
            },
          }),
        },
      },
    )
    expect(collected).toMatchObject({
      roomId: 'esl_csgo',
      status: 'live',
      title: 'Grand Final',
      lastStartedAt: Date.parse('2026-11-25T13:30:00Z'),
      startTimeSource: 'platform',
    })

    expect(() => parseTwitchRoomMetadata({ data: { user: { ...baseUser, stream: null } }, errors: [{ message: 'err' }] }, 'esl_csgo', FIXED_NOW)).toThrow()
    expect(() => parseTwitchRoomMetadata({ data: { user: baseUser } }, 'esl_csgo', FIXED_NOW)).toThrow()
    expect(() => parseTwitchRoomMetadata({ data: { user: { ...baseUser, login: 'other', stream: null } } }, 'esl_csgo', FIXED_NOW)).toThrow()
  })
})

describe('followingProvider', () => {
  it('reads paginated followed channels, guards against cursor loops, and classifies auth/rate-limit errors without leaking tokens', async () => {
    let pageCalls = 0
    const authStatus: PluginPlatformAuthStatus = {
      platform: 'twitch',
      loggedIn: true,
      busy: false,
      revision: 'rev-1',
      nickname: 'MyTwitch',
    }
    expect(await getTwitchFollowingStatus({
      auth: { getStatus: async () => authStatus, getAuthorization: async () => 'OAuth tok' },
    })).toEqual({
      platform: 'twitch',
      loggedIn: true,
      busy: false,
      feedScope: 'all',
      supportsLiveStatus: true,
      accountLabel: 'MyTwitch',
    })

    const result = await readTwitchFollowing({
      now: () => FIXED_NOW,
      auth: {
        getStatus: async () => authStatus,
        getAuthorization: async () => 'OAuth SECRET_FOLLOW_TOKEN',
      },
      net: {
        request: async (req) => {
          pageCalls += 1
          if (pageCalls === 1) {
            return netOk(req.url, {
              data: {
                currentUser: {
                  id: '1',
                  follows: {
                    edges: [{
                      node: {
                        id: '10',
                        login: 'pgl_dota2',
                        displayName: 'PGL Dota 2',
                        profileImageURL: 'https://static-cdn.jtvnw.net/pgl.png',
                        broadcastSettings: { title: 'Fallback' },
                        stream: {
                          id: '100',
                          title: 'Live Major',
                          type: 'live',
                          createdAt: '2026-11-25T13:00:00Z',
                          viewersCount: 12000,
                        },
                      },
                    }],
                    pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                  },
                },
              },
            })
          }
          return netOk(req.url, {
            data: {
              currentUser: {
                id: '1',
                follows: {
                  edges: [{
                    node: {
                      id: '11',
                      login: 'esl_cs',
                      displayName: 'ESL CS',
                      profileImageURL: 'https://static-cdn.jtvnw.net/esl.png',
                      broadcastSettings: { title: 'Offline Title' },
                      stream: null,
                    },
                  }],
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-1' }, // repeated cursor loop!
                },
              },
            },
          })
        },
      },
    })

    expect(pageCalls).toBe(2)
    expect(result.coverage).toBe('partial')
    expect(result.channels).toHaveLength(2)
    expect(result.channels[0]).toMatchObject({
      id: 'pgl_dota2',
      status: 'live',
      title: 'Live Major',
      popularity: 12000,
      rawAvatarUrl: 'https://static-cdn.jtvnw.net/pgl.png',
    })
    expect(result.channels[1]).toMatchObject({
      id: 'esl_cs',
      status: 'offline',
      title: 'Offline Title',
    })

    // Unauthenticated
    await expect(readTwitchFollowing({
      auth: { getStatus: async () => ({ ...authStatus, loggedIn: false }), getAuthorization: async () => null },
      net: { request: vi.fn() },
    })).rejects.toMatchObject({ code: 'following-login-required' })

    // GQL invalid OAuth must not leak token
    const gqlAuthErr = await readTwitchFollowing({
      auth: { getStatus: async () => authStatus, getAuthorization: async () => 'OAuth SECRET_FOLLOW_TOKEN' },
      net: { request: async (req) => netOk(req.url, { errors: [{ message: 'Invalid OAuth SECRET_FOLLOW_TOKEN' }], data: { currentUser: null } }) },
    }).catch(e => e)
    expect(gqlAuthErr).toBeInstanceOf(TwitchFollowingError)
    expect(gqlAuthErr.code).toBe('following-login-required')
    expect(String(gqlAuthErr.message)).not.toContain('SECRET_FOLLOW_TOKEN')

    // Rate limit
    await expect(readTwitchFollowing({
      auth: { getStatus: async () => authStatus, getAuthorization: async () => 'OAuth ok' },
      net: { request: async (req) => netOk(req.url, {}, { status: 429, ok: false }) },
    })).rejects.toMatchObject({ code: 'following-rate-limited' })

    // Auth revision drift mid-flight
    let rev = 'rev-1'
    await expect(readTwitchFollowing({
      auth: {
        getStatus: async () => ({ ...authStatus, revision: rev }),
        getAuthorization: async () => { rev = 'rev-2'; return 'OAuth ok' },
      },
      net: { request: vi.fn() },
    })).rejects.toMatchObject({ code: 'account-changed' })
  })
})

describe('plugin activate/deactivate & auth:changed cache invalidation', () => {
  it('registers twitch provider and clears auth-scoped status cache on auth:changed', async () => {
    const hostListeners = new Map<string, Set<(data: unknown) => void>>()
    let registered: PluginPlatformProvider | null = null
    let unregistered = false
    let getStatusCalls = 0
    let currentNickname = 'AccountA'

    const ctx = {
      pluginId: 'fy1.platform-twitch',
      version: '1.0.0',
      dataDir: '/tmp/test',
      manifest: { schemaVersion: 1, id: 'fy1.platform-twitch', name: 'Twitch', version: '1.0.0' },
      handle: () => () => {},
      emit: () => {},
      onHostEvent(topic: string, listener: (data: unknown) => void) {
        let set = hostListeners.get(topic)
        if (!set) { set = new Set(); hostListeners.set(topic, set) }
        set.add(listener)
        return () => { set?.delete(listener) }
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      storage: { dir: '/tmp', readJson: async () => undefined, writeJson: async () => {}, quarantineCorrupt: async () => null },
      net: { request: async () => netOk('https://gql.twitch.tv/gql', {}) },
      auth: {
        getStatus: async () => {
          getStatusCalls += 1
          return { platform: 'twitch', loggedIn: true, busy: false, revision: String(getStatusCalls), nickname: currentNickname }
        },
        getCookieHeader: async () => null,
        getAuthorization: async () => 'OAuth tok',
        getPlatformCredentials: async () => null,
      },
      platform: {
        register(provider: PluginPlatformProvider) {
          registered = provider
          return () => { unregistered = true }
        },
      },
    } as unknown as PluginBackendContext

    activate(ctx)
    expect(registered).not.toBeNull()
    const provider = registered!

    const s1 = await provider.following!.getSourceStatus!(new AbortController().signal)
    expect(s1.accountLabel).toBe('AccountA')
    expect(getStatusCalls).toBe(1)

    // Cached within TTL
    currentNickname = 'AccountB'
    const s2 = await provider.following!.getSourceStatus!(new AbortController().signal)
    expect(s2.accountLabel).toBe('AccountA')
    expect(getStatusCalls).toBe(1)

    // Host broadcasts auth:changed -> cache invalidated immediately!
    for (const fn of hostListeners.get('auth:changed') ?? []) fn({ platform: 'twitch' })
    const s3 = await provider.following!.getSourceStatus!(new AbortController().signal)
    expect(s3.accountLabel).toBe('AccountB')
    expect(getStatusCalls).toBe(2)

    deactivate()
    expect(unregistered).toBe(true)
    expect(hostListeners.get('auth:changed')?.size ?? 0).toBe(0)
  })
})
