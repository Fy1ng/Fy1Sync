import { describe, expect, it, vi } from 'vitest'
import type { PluginYtDlpRunRequest, PluginYtDlpRunResult } from '../../../../packages/plugin-sdk'
import {
  classifyYouTubeRefusal,
  resolveYouTubeStream,
  selectYouTubeFormat,
  YOUTUBE_FORMAT_FAILURES,
  YOUTUBE_REFUSALS,
  youtubeAdaptiveFormats,
  youtubeFormats,
  youtubeSeparatedHlsFormats,
  YouTubeSwitchCache,
} from './streamResolver'

const LIVE_HLS_FIXTURE = {
  id: 'abcdefghijk',
  channel_id: 'UC1234567890123456789012',
  channel: 'ESL Counter-Strike',
  is_live: true,
  live_status: 'is_live',
  formats: [
    { format_id: '91', protocol: 'm3u8_native', ext: 'mp4', height: 144, fps: 30, vcodec: 'avc1.4D400C', acodec: 'mp4a.40.5', tbr: 269, url: 'https://media.example.invalid/youtube/91.m3u8' },
    { format_id: '92', protocol: 'm3u8_native', ext: 'mp4', height: 240, fps: 30, vcodec: 'avc1.4D4015', acodec: 'mp4a.40.5', tbr: 507, url: 'https://media.example.invalid/youtube/92.m3u8' },
    { format_id: '93', protocol: 'm3u8_native', ext: 'mp4', height: 360, fps: 30, vcodec: 'avc1.4D401E', acodec: 'mp4a.40.2', tbr: 962, url: 'https://media.example.invalid/youtube/93.m3u8' },
    { format_id: '94', protocol: 'm3u8_native', ext: 'mp4', height: 480, fps: 30, vcodec: 'avc1.4D401F', acodec: 'mp4a.40.2', tbr: 1282, url: 'https://media.example.invalid/youtube/94.m3u8' },
    { format_id: '300', protocol: 'm3u8_native', ext: 'mp4', height: 720, fps: 60, vcodec: 'avc1.4D4020', acodec: 'mp4a.40.2', tbr: 2922, url: 'https://media.example.invalid/youtube/300.m3u8' },
    { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, vcodec: 'avc1.4D402A', acodec: 'mp4a.40.2', tbr: 5552, url: 'https://media.example.invalid/youtube/301.m3u8' },
  ],
}

const ADAPTIVE_FIXTURE = {
  id: 'abcdefghijk',
  channel_id: 'UC1234567890123456789012',
  channel: 'ESL Counter-Strike',
  is_live: true,
  live_status: 'is_live',
  formats: [
    { format_id: '300', protocol: 'm3u8_native', ext: 'mp4', height: 720, fps: 60, vcodec: 'avc1.4D4020', acodec: 'mp4a.40.2', tbr: 2922, url: 'https://media.example.invalid/youtube/300.m3u8' },
    { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, vcodec: 'avc1.4D402A', acodec: 'mp4a.40.2', tbr: 5552, url: 'https://media.example.invalid/youtube/301.m3u8' },
    { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=140&source=yt_live_broadcast' },
    { format_id: '139', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.5', tbr: 48, url: 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=139&source=yt_live_broadcast' },
    { format_id: '248', protocol: 'https', ext: 'webm', height: 1080, fps: 60, vcodec: 'vp9', acodec: 'none', tbr: 3000, url: 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=248&source=yt_live_broadcast' },
    { format_id: '308', protocol: 'https', ext: 'webm', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', tbr: 9000, url: 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=308&source=yt_live_broadcast' },
    { format_id: '400', protocol: 'https', ext: 'mp4', height: 1440, fps: 60, vcodec: 'av01.0.12M.08', acodec: 'none', tbr: 10000, url: 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=400&source=yt_live_broadcast' },
    { format_id: '313', protocol: 'https', ext: 'webm', height: 2160, fps: 30, vcodec: 'vp09.00.51.08', acodec: 'none', tbr: 12000, url: 'https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=313&source=yt_live_broadcast' },
  ],
}

const MULTI_CODEC_INFO = {
  id: 'abcdefghijk',
  is_live: true,
  live_status: 'is_live',
  formats: [
    { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, tbr: 6200, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.example.invalid/youtube/301.m3u8' },
    { format_id: '300', protocol: 'm3u8_native', ext: 'mp4', height: 720, fps: 60, tbr: 3200, vcodec: 'avc1.4d4020', acodec: 'mp4a.40.2', url: 'https://media.example.invalid/youtube/300.m3u8' },
    { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/index.m3u8' },
    { format_id: '616', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, tbr: 3800, vcodec: 'vp09.00.41.08', acodec: 'none', url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/616/index.m3u8' },
    { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
    { format_id: '399', protocol: 'https', ext: 'mp4', height: 1080, fps: 60, tbr: 2400, vcodec: 'av01.0.08M.08', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=399' },
    { format_id: '303', protocol: 'https', ext: 'webm', height: 1080, fps: 60, tbr: 3400, vcodec: 'vp9', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=303' },
    { format_id: '398', protocol: 'https', ext: 'mp4', height: 720, fps: 60, tbr: 1400, vcodec: 'av01.0.05M.08', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=398' },
    { format_id: '302', protocol: 'https', ext: 'webm', height: 720, fps: 60, tbr: 1900, vcodec: 'vp9', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=302' },
  ],
}

describe('YouTube stream resolution & format selection', () => {
  it('resolves muxed HLS, exposes extractionHandleId, danmakuRoom, sourceRoom, and sanitizes stream headers', async () => {
    const infoWithHeaders = {
      ...LIVE_HLS_FIXTURE,
      formats: LIVE_HLS_FIXTURE.formats.map(f => f.format_id === '301'
        ? {
            ...f,
            http_headers: {
              'User-Agent': 'Mozilla/5.0 Test',
              Referer: 'https://www.youtube.com/',
              Cookie: 'LOGIN_INFO=TOP_SECRET_COOKIE',
              Authorization: 'SAPISIDHASH SECRET_AUTH',
              'X-Goog-Visitor-Id': 'secret-visitor',
            },
          }
        : f),
    }
    const runYtDlp = vi.fn(async (_req: PluginYtDlpRunRequest): Promise<PluginYtDlpRunResult> => ({
      handleId: 'handle-live-1',
      info: infoWithHeaders,
    }))

    const result = await resolveYouTubeStream(
      { input: 'https://youtube.com/@esl', platform: 'youtube' },
      { tools: { runYtDlp } },
    )
    expect(runYtDlp).toHaveBeenCalledWith(
      { url: 'https://www.youtube.com/@esl/live', platform: 'youtube', adaptive: true },
      undefined,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream).toMatchObject({
      platform: 'youtube',
      kind: 'hls',
      quality: '301',
      channel: 'abcdefghijk',
      danmakuRoom: 'youtube:abcdefghijk',
      sourceRoom: 'UC1234567890123456789012',
      streamerName: 'ESL Counter-Strike',
      label: 'YouTube ESL Counter-Strike',
      extractionHandleId: 'handle-live-1',
      headers: {
        'User-Agent': 'Mozilla/5.0 Test',
        Referer: 'https://www.youtube.com/',
      },
    })
    expect(result.stream.qualities).toHaveLength(6)
    expect(JSON.stringify(result.stream)).not.toMatch(/TOP_SECRET_COOKIE|SECRET_AUTH|secret-visitor|http_headers/)
  })

  it('orders adaptive formats above HLS, defaults to HLS <=1080p, and selects VP9/AV1 adaptive when requested', async () => {
    const runYtDlp = vi.fn(async () => ({ handleId: 'handle-adp-1', info: ADAPTIVE_FIXTURE }))

    const autoRes = await resolveYouTubeStream({ input: 'youtu.be/abcdefghijk', platform: 'youtube' }, { tools: { runYtDlp } })
    expect(autoRes.ok).toBe(true)
    if (!autoRes.ok) return
    expect(autoRes.stream.quality).toBe('301')
    expect(autoRes.stream.extractionHandleId).toBe('handle-adp-1')
    expect(autoRes.stream.adaptive).toBeUndefined()
    expect(autoRes.stream.qualities).toEqual([
      { id: '313', label: '2160p', height: 2160, fps: 30, adaptive: true, videoCodec: 'vp9' },
      { id: '308', label: '1440p60', height: 1440, fps: 60, adaptive: true, videoCodec: 'vp9' },
      { id: '301', label: '1080p60', height: 1080, fps: 60 },
      { id: '300', label: '720p60', height: 720, fps: 60 },
    ])

    const adaptiveRes = await resolveYouTubeStream(
      { input: 'yt:abcdefghijk', platform: 'youtube', quality: '1440p60' },
      { tools: { runYtDlp } },
    )
    expect(adaptiveRes.ok).toBe(true)
    if (!adaptiveRes.ok) return
    expect(adaptiveRes.stream.quality).toBe('308')
    expect(adaptiveRes.stream.videoCodec).toBe('vp9')
    expect(adaptiveRes.stream.url).toBe('https://media.example.invalid/youtube/301.m3u8')
    expect(adaptiveRes.stream.adaptive).toMatchObject({
      videoContainer: 'webm',
      height: 1440,
      audioUrl: expect.stringContaining('itag=140'),
    })
  })

  it('pairs separated HLS tracks with companion audioUrl and prefers AV1/VP9 under low-bitrate & hardware codec preferences', async () => {
    const runYtDlp = vi.fn(async () => ({ handleId: 'handle-mc-1', info: MULTI_CODEC_INFO }))

    const hwAv1 = await resolveYouTubeStream(
      { input: 'youtube:abcdefghijk', platform: 'youtube', quality: '1080p', preferLowBitrateCodec: true, preferHardwareCodecs: true },
      { tools: { runYtDlp } },
    )
    expect(hwAv1).toMatchObject({
      ok: true,
      stream: { quality: '399', videoCodec: 'av1', adaptive: { videoContainer: 'mp4', height: 1080 } },
    })

    const swVp9 = await resolveYouTubeStream(
      { input: 'youtube:abcdefghijk', platform: 'youtube', quality: '1080p', preferLowBitrateCodec: true, preferHardwareCodecs: false },
      { tools: { runYtDlp } },
    )
    expect(swVp9.ok).toBe(true)
    if (swVp9.ok) {
      expect(swVp9.stream.videoCodec).toBe('vp9')
      expect(['616', '303']).toContain(swVp9.stream.quality)
      if (swVp9.stream.quality === '616') {
        expect(swVp9.stream.audioUrl).toContain('/itag/234/')
      }
    }

    const noLowBitrate = await resolveYouTubeStream(
      { input: 'youtube:abcdefghijk', platform: 'youtube', quality: '1080p', preferLowBitrateCodec: true, excludeVideoCodecs: ['av1', 'vp9'] },
      { tools: { runYtDlp } },
    )
    expect(noLowBitrate).toMatchObject({ ok: true, stream: { quality: '301' } })

    const hlsExcluded = await resolveYouTubeStream(
      { input: 'youtube:abcdefghijk', platform: 'youtube', quality: '1080p', hlsOnly: true, preferLowBitrateCodec: true, excludeFormatIds: ['616'] },
      { tools: { runYtDlp } },
    )
    expect(hlsExcluded).toMatchObject({ ok: true, stream: { quality: '301' } })
  })

  it('reuses switch-cache handleId on same auth revision and invalidates immediately on auth:changed or revision bump', async () => {
    const switchCache = new YouTubeSwitchCache()
    let revision = 'rev-1'
    let handleSeq = 0
    const seenRequests: PluginYtDlpRunRequest[] = []

    const runYtDlp = vi.fn(async (req: PluginYtDlpRunRequest): Promise<PluginYtDlpRunResult> => {
      seenRequests.push(req)
      if (req.reuseHandleId) {
        return { handleId: req.reuseHandleId, info: ADAPTIVE_FIXTURE }
      }
      handleSeq += 1
      return { handleId: `handle-${handleSeq}`, info: ADAPTIVE_FIXTURE }
    })
    const auth = {
      getStatus: vi.fn(async () => ({ platform: 'youtube', loggedIn: true, busy: false, revision })),
    }

    // 1. Cold resolve -> creates handle-1 and caches it.
    const r1 = await resolveYouTubeStream(
      { input: 'https://youtu.be/abcdefghijk', platform: 'youtube', quality: 'auto' },
      { tools: { runYtDlp }, auth, switchCache },
    )
    expect(r1).toMatchObject({ ok: true, stream: { quality: '301', extractionHandleId: 'handle-1' } })
    expect(seenRequests[0]?.reuseHandleId).toBeUndefined()
    expect(switchCache.size()).toBe(1)

    // 2. Quality switch on same revision -> passes reuseHandleId: 'handle-1'!
    const r2 = await resolveYouTubeStream(
      { input: 'https://www.youtube.com/watch?v=abcdefghijk', platform: 'youtube', quality: '1440p60' },
      { tools: { runYtDlp }, auth, switchCache },
    )
    expect(r2).toMatchObject({ ok: true, stream: { quality: '308', extractionHandleId: 'handle-1' } })
    expect(seenRequests[1]?.reuseHandleId).toBe('handle-1')

    // 3. Explicit auth:changed invalidation clears cache immediately.
    switchCache.invalidateAuth()
    expect(switchCache.size()).toBe(0)
    const r3 = await resolveYouTubeStream(
      { input: 'https://youtu.be/abcdefghijk', platform: 'youtube', quality: '720p60' },
      { tools: { runYtDlp }, auth, switchCache },
    )
    expect(r3).toMatchObject({ ok: true, stream: { quality: '300', extractionHandleId: 'handle-2' } })
    expect(seenRequests[2]?.reuseHandleId).toBeUndefined()

    // 4. Auth revision changes even without explicit event -> cache key misses & re-extracts!
    revision = 'rev-2'
    const r4 = await resolveYouTubeStream(
      { input: 'https://youtu.be/abcdefghijk', platform: 'youtube', quality: '1080p60' },
      { tools: { runYtDlp }, auth, switchCache },
    )
    expect(r4).toMatchObject({ ok: true, stream: { quality: '301', extractionHandleId: 'handle-3' } })
    expect(seenRequests[3]?.reuseHandleId).toBeUndefined()

    // 5. Mid-flight auth change during extraction -> rejected with auth-changed & never cached!
    const midFlightRes = await resolveYouTubeStream(
      { input: 'https://youtu.be/12345678901', platform: 'youtube' },
      {
        tools: {
          runYtDlp: async () => {
            revision = 'rev-3'
            return { handleId: 'handle-stale', info: ADAPTIVE_FIXTURE }
          },
        },
        auth,
        switchCache,
      },
    )
    expect(midFlightRes).toMatchObject({ ok: false, failure: { code: 'upstream-error', reason: 'auth-changed' } })
    expect(switchCache.size()).toBe(0)
  })

  it('falls back once to non-adaptive extraction on recoverable adaptive error, and skips fallback on terminal refusals', async () => {
    const calls: PluginYtDlpRunRequest[] = []
    const fallbackRunner = vi.fn(async (req: PluginYtDlpRunRequest): Promise<PluginYtDlpRunResult> => {
      calls.push(req)
      if (req.adaptive) throw new Error('adaptive manifest solver failed')
      return { handleId: 'handle-hls-fb', info: LIVE_HLS_FIXTURE }
    })

    const recovered = await resolveYouTubeStream(
      { input: 'youtu.be/abcdefghijk', platform: 'youtube' },
      { tools: { runYtDlp: fallbackRunner } },
    )
    expect(calls.map(c => c.adaptive)).toEqual([true, false])
    expect(recovered).toMatchObject({ ok: true, stream: { quality: '301', extractionHandleId: 'handle-hls-fb' } })

    // Terminal refusal MUST NOT invoke non-adaptive fallback.
    const refusalRunner = vi.fn(async () => {
      throw new Error('Sign in to confirm you are not a bot Cookie=SECRET_VAL')
    })
    const refused = await resolveYouTubeStream(
      { input: 'youtu.be/abcdefghijk', platform: 'youtube' },
      { tools: { runYtDlp: refusalRunner } },
    )
    expect(refusalRunner).toHaveBeenCalledTimes(1)
    expect(refused).toMatchObject({
      ok: false,
      failure: { code: 'restricted', reason: 'bot-check', ...YOUTUBE_REFUSALS['bot-check'] },
    })
    expect(JSON.stringify(refused)).not.toContain('SECRET_VAL')
  })

  it.each([
    ['YouTube cookies invalidated', 'restricted', 'cookies-invalidated'],
    ['Sign in to confirm you are not a bot', 'restricted', 'bot-check'],
    ['Sign in to confirm your age', 'restricted', 'age-restricted'],
    ['Join this channel to get access to members-only content', 'restricted', 'members-only'],
    ['This video is not available in your country', 'restricted', 'geo-restricted'],
    ['Private video. Sign in if you have been granted access', 'restricted', 'private'],
    ['YouTube sign in required', 'restricted', 'sign-in'],
    ['This live event will begin in 2 hours', 'not-live', 'offline'],
    ['This channel is not currently live', 'not-live', 'offline'],
    ['Video unavailable', 'room-not-found', 'not-found'],
    ['HTTP Error 404: Not Found', 'room-not-found', 'not-found'],
  ] as const)('classifies extractor error %s -> %s (%s)', async (msg, expectedCode, expectedReason) => {
    const res = await resolveYouTubeStream(
      { input: 'youtu.be/abcdefghijk', platform: 'youtube' },
      { tools: { runYtDlp: async () => { throw new Error(msg) } } },
    )
    expect(res).toMatchObject({ ok: false, failure: { code: expectedCode, reason: expectedReason } })
    if (expectedCode === 'restricted') {
      expect(classifyYouTubeRefusal(msg)).toBe(expectedReason)
    }
  })

  it('classifies format failures, unavailable qualities, and unsafe adaptive/HLS inputs accurately', async () => {
    const emptyRes = await resolveYouTubeStream(
      { input: 'youtu.be/abcdefghijk', platform: 'youtube', hlsOnly: true },
      { tools: { runYtDlp: async () => ({ handleId: 'h-empty', info: { ...LIVE_HLS_FIXTURE, formats: [] } }) } },
    )
    expect(emptyRes).toEqual({
      ok: false,
      failure: { code: 'needs-manual-url', reason: 'youtube-formats-empty', ...YOUTUBE_FORMAT_FAILURES['youtube-formats-empty'] },
    })

    const badQuality = await resolveYouTubeStream(
      { input: 'youtu.be/abcdefghijk', platform: 'youtube', quality: '99p' },
      { tools: { runYtDlp: async () => ({ handleId: 'h-q', info: LIVE_HLS_FIXTURE }) } },
    )
    expect(badQuality.ok).toBe(false)
    if (!badQuality.ok) {
      expect(badQuality.failure.code).toBe('unsupported-url')
      expect(badQuality.failure.availableQualities?.map(q => q.id)).toEqual(['301', '300', '94', '93', '92', '91'])
    }

    expect(youtubeFormats(LIVE_HLS_FIXTURE).map(f => f.format_id)).toEqual(['301', '300', '94', '93', '92', '91'])
    expect(selectYouTubeFormat(youtubeFormats(LIVE_HLS_FIXTURE), '1080p30')?.format_id).toBe('94')
    expect(youtubeAdaptiveFormats({
      formats: [
        { format_id: '308', protocol: 'https', ext: 'webm', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', url: 'https://evil.invalid/videoplayback' },
        { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }, 1080)).toEqual([])
    expect(youtubeSeparatedHlsFormats({ formats: [] }, 0)).toEqual([])
  })
})
