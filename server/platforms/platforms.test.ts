import { describe, expect, it } from 'vitest'
import { parseBilibiliRoom } from './bilibili'
import { parseDouyuRoom } from './douyu'
import { detectPlatform, looksLikeDirectMedia, resolveStream } from './index'
import { parseTwitchChannel, resolveTwitch } from './twitch'
import { resolveBilibili } from './bilibili'
import type { ResolverDeps } from './types'

/** Deps that fail loudly: each test overrides only the call it expects. */
function deps(overrides: Partial<ResolverDeps> = {}): ResolverDeps {
  return {
    fetchJson: async () => {
      throw new Error('unexpected fetchJson')
    },
    fetchText: async () => {
      throw new Error('unexpected fetchText')
    },
    proxify: (url) => `/api/proxy?url=${encodeURIComponent(url)}`,
    ...overrides,
  }
}

describe('parseTwitchChannel', () => {
  it('accepts a bare channel name', () => {
    expect(parseTwitchChannel('esl_csgo')).toBe('esl_csgo')
    expect(parseTwitchChannel('  ESL_CSGO  ')).toBe('esl_csgo')
  })

  it('accepts channel URLs in several forms', () => {
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo')).toBe('esl_csgo')
    expect(parseTwitchChannel('twitch.tv/esl_csgo')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://m.twitch.tv/esl_csgo?tt_medium=x')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/')).toBe('esl_csgo')
  })

  it('rejects VOD and clip URLs', () => {
    expect(parseTwitchChannel('https://www.twitch.tv/videos/123456789')).toBeNull()
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/clip/AbcDef')).toBeNull()
  })

  it('rejects reserved paths', () => {
    for (const path of ['directory', 'settings', 'downloads', 'p/some-page']) {
      expect(parseTwitchChannel(`https://www.twitch.tv/${path}`)).toBeNull()
    }
  })

  it('rejects an empty or invalid name', () => {
    expect(parseTwitchChannel('')).toBeNull()
    expect(parseTwitchChannel('https://www.twitch.tv/')).toBeNull()
    expect(parseTwitchChannel('has spaces')).toBeNull()
  })
})

describe('resolveTwitch', () => {
  const tokenResponse = {
    data: {
      streamPlaybackAccessToken: {
        value: '{"channel":"esl_csgo"}',
        signature: 'deadbeef',
      },
    },
  }

  it('builds a signed usher URL from the playback access token', async () => {
    let requested = ''
    let payload = ''
    let master = ''
    const result = await resolveTwitch(
      'https://www.twitch.tv/esl_csgo',
      deps({
        fetchJson: async (url, init) => {
          requested = url
          payload = String(init?.body ?? '')
          return tokenResponse
        },
        fetchText: async url => {
          master = url
          return '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,VIDEO="chunked"\nhttps://video.ttvnw.net/source.m3u8'
        },
      }),
    )

    expect(requested).toBe('https://gql.twitch.tv/gql')
    expect(payload).toContain('PlaybackAccessToken')
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const usher = new URL(master)
    expect(usher.origin + usher.pathname).toBe('https://usher.ttvnw.net/api/channel/hls/esl_csgo.m3u8')
    expect(usher.searchParams.get('sig')).toBe('deadbeef')
    expect(usher.searchParams.get('token')).toBe('{"channel":"esl_csgo"}')
    expect(usher.searchParams.get('allow_source')).toBe('true')
    expect(result.stream.kind).toBe('hls')
    expect(result.stream.requiresProxy).toBe(true)
    expect(result.stream.channel).toBe('esl_csgo')
    expect(decodeURIComponent(result.stream.url)).toContain('https://video.ttvnw.net/source.m3u8')
    expect(result.stream.quality).toBe('chunked')
  })

  it('reports not-live with a manual-URL hint when no token comes back', async () => {
    const result = await resolveTwitch(
      'esl_csgo',
      deps({ fetchJson: async () => ({ data: { streamPlaybackAccessToken: null } }) }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.code).toBe('not-live')
    expect(result.failure.hint).toContain('视频直链')
  })

  it('reports upstream-error when the GQL call throws', async () => {
    const result = await resolveTwitch(
      'esl_csgo',
      deps({
        fetchJson: async () => {
          throw new Error('HTTP 503')
        },
      }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('upstream-error')
  })

  it('rejects an unparseable channel before making any request', async () => {
    const result = await resolveTwitch('https://www.twitch.tv/videos/1', deps())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('unsupported-url')
  })
})

describe('parseDouyuRoom', () => {
  it('accepts a numeric id and URL forms', () => {
    expect(parseDouyuRoom('288016')).toBe('288016')
    expect(parseDouyuRoom('https://www.douyu.com/288016')).toBe('288016')
    expect(parseDouyuRoom('douyu.com/288016?x=1')).toBe('288016')
    expect(parseDouyuRoom('https://www.douyu.com/topic/x?rid=288016')).toBe('288016')
  })

  it('rejects vanity paths and non-numeric ids', () => {
    expect(parseDouyuRoom('https://www.douyu.com/myroom')).toBeNull()
    expect(parseDouyuRoom('abc')).toBeNull()
    expect(parseDouyuRoom('')).toBeNull()
  })

  it('exposes the room id alone for the danmaku relay', () => {
    expect(parseDouyuRoom('https://www.douyu.com/288016')).toBe('288016')
    expect(parseDouyuRoom('nope')).toBeNull()
  })
})

describe('parseBilibiliRoom', () => {
  it('accepts live-host room URLs and bare ids', () => {
    expect(parseBilibiliRoom('https://live.bilibili.com/21470454')).toBe('21470454')
    expect(parseBilibiliRoom('live.bilibili.com/21470454?spm=x')).toBe('21470454')
    expect(parseBilibiliRoom('21470454')).toBe('21470454')
  })

  it('rejects non-live bilibili URLs', () => {
    expect(parseBilibiliRoom('https://www.bilibili.com/video/BV1xx')).toBeNull()
    expect(parseBilibiliRoom('https://space.bilibili.com/123')).toBeNull()
  })
})

describe('resolveBilibili', () => {
  const playInfo = (streams: unknown) => ({
    code: 0,
    data: {
      live_status: 1,
      room_id: 21470454,
      playurl_info: { playurl: { stream: streams } },
    },
  })

  const hlsStream = [
    {
      protocol_name: 'http_hls',
      format: [
        {
          format_name: 'fmp4',
          codec: [
            {
              codec_name: 'avc',
              base_url: '/live-bvc/123/live_1_2.m3u8',
              url_info: [{ host: 'https://cn-hls.bilivideo.com', extra: '?expires=1&sign=a' }],
            },
          ],
        },
      ],
    },
  ]

  it('prefers an fmp4 HLS rendition and assembles host + base + extra', async () => {
    const result = await resolveBilibili(
      'https://live.bilibili.com/21470454',
      deps({ fetchJson: async () => playInfo(hlsStream) }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(decodeURIComponent(result.stream.url)).toContain(
      'https://cn-hls.bilivideo.com/live-bvc/123/live_1_2.m3u8?expires=1&sign=a',
    )
    expect(result.stream.kind).toBe('hls')
  })

  it('reports not-live when the room is offline', async () => {
    const result = await resolveBilibili(
      '21470454',
      deps({ fetchJson: async () => ({ code: 0, data: { live_status: 0 } }) }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('not-live')
  })

  it('reports upstream-error on a non-zero API code', async () => {
    const result = await resolveBilibili(
      '21470454',
      deps({ fetchJson: async () => ({ code: -400, message: 'bad request' }) }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('upstream-error')
  })

  it('needs a manual URL when no playable rendition is present', async () => {
    const result = await resolveBilibili('21470454', deps({ fetchJson: async () => playInfo([]) }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('needs-manual-url')
  })
})

describe('detectPlatform', () => {
  it('routes by hostname', () => {
    expect(detectPlatform('https://www.twitch.tv/esl_csgo')).toBe('twitch')
    expect(detectPlatform('https://www.douyu.com/288016')).toBe('douyu')
    expect(detectPlatform('https://live.bilibili.com/21470454')).toBe('bilibili')
  })

  it('recognises Huya hosts and keeps deceptive hostnames out', () => {
    for (const input of ['huya.com/12345', 'https://www.huya.com/example_room', 'https://m.huya.com/12345']) {
      expect(detectPlatform(input)).toBe('huya')
    }
    expect(detectPlatform('https://huya.com.evil.invalid/12345')).toBe('direct')
    expect(detectPlatform('https://fakehuya.com/12345')).toBe('direct')
    expect(detectPlatform('example_room', 'huya')).toBe('huya')
  })

  it('recognises direct media URLs', () => {
    expect(detectPlatform('https://cdn.example.com/live/index.m3u8')).toBe('direct')
    expect(detectPlatform('http://127.0.0.1:5173/test-sources/clock.mp4')).toBe('direct')
    expect(detectPlatform('rtmp://127.0.0.1:1935/live/stream')).toBe('direct')
    expect(detectPlatform('rtmps://pull.example.com/live/stream')).toBe('direct')
  })

  it('honours an explicit override', () => {
    expect(detectPlatform('esl_csgo', 'twitch')).toBe('twitch')
    expect(detectPlatform('288016', 'douyu')).toBe('douyu')
  })

  it('returns null for input it cannot place', () => {
    expect(detectPlatform('')).toBeNull()
    expect(detectPlatform('some random words')).toBeNull()
    expect(detectPlatform('https://example.com/watch')).toBe('direct')
  })
})

describe('looksLikeDirectMedia', () => {
  it('recognises http(s) and bare-domain playable direct media URLs or valid rtmp(s) URLs while excluding DASH and YouTube/Douyin pages', () => {
    expect(looksLikeDirectMedia('https://a.example/x.m3u8')).toBe(true)
    expect(looksLikeDirectMedia('https://a.example/x.mp4?token=1')).toBe(true)
    expect(looksLikeDirectMedia('https://live-hls.twitch.tv/stream.m3u8')).toBe(true)
    expect(looksLikeDirectMedia('rtmp://127.0.0.1/live/stream')).toBe(true)
    expect(looksLikeDirectMedia('rtmps://pull.example.com/live/stream')).toBe(true)
    expect(looksLikeDirectMedia('rtmp://127.0.0.1/live')).toBe(false)
    expect(looksLikeDirectMedia('\nrtmp://127.0.0.1/live/stream')).toBe(false)
    expect(looksLikeDirectMedia('a.example/x.mp4')).toBe(true)
    expect(looksLikeDirectMedia('https://a.example/x')).toBe(false)
    expect(looksLikeDirectMedia('https://example.com/manifest.mpd')).toBe(false)
    expect(looksLikeDirectMedia('https://www.youtube.com/@example.ts')).toBe(false)
    expect(looksLikeDirectMedia('https://live.douyin.com/123.mp4')).toBe(false)
    expect(looksLikeDirectMedia('file:///c:/x.mp4')).toBe(false)
  })
})

describe('resolveStream', () => {
  it('dispatches explicit Huya rooms and returns the classified failure', async () => {
    expect(await resolveStream('12345', deps({ fetchText: async () => '找不到这个主播' }), 'huya', { builtinPlatformsEnabled: true }))
      .toMatchObject({ ok: false, failure: { code: 'room-not-found' } })
  })
  it('returns a direct progressive source unproxied', async () => {
    const result = await resolveStream('https://cdn.example.com/clip.mp4', deps())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream.platform).toBe('direct')
    expect(result.stream.kind).toBe('progressive')
    expect(result.stream.requiresProxy).toBe(false)
    expect(result.stream.url).toBe('https://cdn.example.com/clip.mp4')
  })

  it('marks a direct m3u8 as hls', async () => {
    const result = await resolveStream('https://cdn.example.com/live/index.m3u8', deps())
    expect(result.ok && result.stream.kind).toBe('hls')
  })

  it('resolves valid direct rtmp and rtmps URLs and rejects invalid ones or explicit HTTP headers', async () => {
    const rtmp = await resolveStream('rtmp://127.0.0.1:1935/live/main?token=1', deps({ directLabel: '导播视角' }))
    expect(rtmp).toEqual({
      ok: true,
      stream: {
        platform: 'direct',
        url: 'rtmp://127.0.0.1:1935/live/main?token=1',
        kind: 'progressive',
        label: '导播视角',
        channel: '127.0.0.1',
        requiresProxy: false,
        notes: [],
      },
    })
    const rtmps = await resolveStream('rtmps://Pull.Example.com/live/cam1', deps())
    expect(rtmps).toMatchObject({ ok: true, stream: { platform: 'direct', url: 'rtmps://pull.example.com/live/cam1', label: 'pull.example.com' } })
    expect(await resolveStream('rtmp://127.0.0.1:1935/live/main', deps({ directHeaders: { Referer: 'https://x.example/' } }))).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    expect(await resolveStream('rtmp://127.0.0.1:1935/live/main', deps({ directHeaders: {} }))).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    expect(await resolveStream('rtmp://127.0.0.1/live', deps())).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    expect(await resolveStream('rtmp://user:pass@127.0.0.1/live/cam1', deps())).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    expect(await resolveStream('\nrtmp://127.0.0.1/live/cam1', deps())).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
  })

  it('rejects a non-http direct URL', async () => {
    const result = await resolveStream('https://a.example/x.mp4', deps())
    expect(result.ok).toBe(true)
    const bad = await resolveStream('ftp://a.example/x.mp4', deps(), 'direct')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.failure.code).toBe('unsupported-url')
  })

  it('explains itself when the platform cannot be determined', async () => {
    const result = await resolveStream('what is this', deps())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.failure.code).toBe('unsupported-url')
      expect(result.failure.hint).toContain('视频直链')
    }
  })
})
