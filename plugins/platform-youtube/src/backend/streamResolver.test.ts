import { describe, expect, it, vi } from 'vitest'
import type { PluginPlatformAuthStatus, PluginYtDlpRunRequest, PluginYtDlpRunResult } from '../../../../packages/plugin-sdk'
import {
  classifyYouTubeRefusal,
  resolveYouTubeStream,
  selectYouTubeFormat,
  selectYouTubeResolveTarget,
  YOUTUBE_FORMAT_FAILURES,
  YOUTUBE_REFUSALS,
  YouTubeAuthGuard,
  youtubeAdaptiveFormats,
  youtubeFormats,
  youtubeSeparatedHlsFormats,
} from './streamResolver'

const CHANNEL_ID = 'UC1234567890123456789012'
const VIDEO_A = 'videoA12345'
const VIDEO_B = 'videoB67890'

const LIVE_HLS_FIXTURE = {
  id: 'abcdefghijk',
  channel_id: CHANNEL_ID,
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
  channel_id: CHANNEL_ID,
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

function makeStreamInfo(videoId: string, tag: string) {
  return {
    id: videoId,
    channel_id: CHANNEL_ID,
    channel: 'ESL Counter-Strike',
    is_live: true,
    live_status: 'is_live',
    formats: [
      { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, vcodec: 'avc1.4D402A', acodec: 'mp4a.40.2', tbr: 5552, url: `https://manifest.googlevideo.com/${tag}/301.m3u8` },
      { format_id: '300', protocol: 'm3u8_native', ext: 'mp4', height: 720, fps: 60, vcodec: 'avc1.4D4020', acodec: 'mp4a.40.2', tbr: 2922, url: `https://manifest.googlevideo.com/${tag}/300.m3u8` },
      { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: `https://rr1---sn-${tag}.googlevideo.com/videoplayback?itag=140&tag=${tag}` },
      { format_id: '308', protocol: 'https', ext: 'webm', height: 1440, fps: 60, vcodec: 'vp9', acodec: 'none', tbr: 9000, url: `https://rr1---sn-${tag}.googlevideo.com/videoplayback?itag=308&tag=${tag}` },
    ],
  }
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
      sourceRoom: CHANNEL_ID,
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

  it('never lets a channel confirmedRoom (sourceRoom) overwrite an explicit video input', async () => {
    // Direct unit check on target selection across all explicit video input forms.
    for (const explicitInput of [
      `https://www.youtube.com/watch?v=${VIDEO_A}`,
      `https://youtu.be/${VIDEO_A}`,
      `https://www.youtube.com/live/${VIDEO_A}`,
      `youtube:${VIDEO_A}`,
      `yt:${VIDEO_A}`,
    ]) {
      const target = selectYouTubeResolveTarget({ input: explicitInput, confirmedRoom: CHANNEL_ID })
      expect(target).toMatchObject({
        kind: 'video',
        videoId: VIDEO_A,
        canonicalUrl: `https://www.youtube.com/watch?v=${VIDEO_A}`,
      })
    }

    // Channel handle input MAY adopt stable channel-ID confirmedRoom.
    expect(selectYouTubeResolveTarget({
      input: 'https://www.youtube.com/@eslcs',
      confirmedRoom: CHANNEL_ID,
    })).toMatchObject({
      kind: 'channel',
      channelId: CHANNEL_ID,
      canonicalUrl: `https://www.youtube.com/channel/${CHANNEL_ID}/live`,
    })

    // End-to-end stream resolution with concurrent streams A (watch?v=videoA) vs B (/channel/UC.../live).
    const requestedUrls: string[] = []
    const runYtDlp = vi.fn(async (req: PluginYtDlpRunRequest): Promise<PluginYtDlpRunResult> => {
      requestedUrls.push(req.url)
      if (req.url === `https://www.youtube.com/watch?v=${VIDEO_A}`) {
        return { handleId: 'h-video-a', info: makeStreamInfo(VIDEO_A, 'streama') }
      }
      return { handleId: 'h-video-b', info: makeStreamInfo(VIDEO_B, 'streamb') }
    })

    const switched = await resolveYouTubeStream(
      {
        input: `https://www.youtube.com/watch?v=${VIDEO_A}`,
        confirmedRoom: CHANNEL_ID,
        platform: 'youtube',
        quality: '1440p60',
      },
      { tools: { runYtDlp } },
    )
    expect(requestedUrls).toEqual([`https://www.youtube.com/watch?v=${VIDEO_A}`])
    expect(switched).toMatchObject({
      ok: true,
      stream: {
        channel: VIDEO_A,
        sourceRoom: CHANNEL_ID,
        quality: '308',
        extractionHandleId: 'h-video-a',
        adaptive: { videoUrl: expect.stringContaining('streama') },
      },
    })
  })

  it('never unilaterally sends reuseHandleId on normal calls so proxy changes, channel rollovers, and 403 retries always re-extract fresh URLs', async () => {
    const seenRequests: PluginYtDlpRunRequest[] = []
    let seq = 0

    // (a) Proxy / route change & (c) 403 force-retry on the same video URL:
    // Every call must trigger a fresh runYtDlp with reuseHandleId === undefined and return the fresh signed URLs.
    const runYtDlp = vi.fn(async (req: PluginYtDlpRunRequest): Promise<PluginYtDlpRunResult> => {
      seenRequests.push(req)
      seq += 1
      if (req.url === `https://www.youtube.com/channel/${CHANNEL_ID}/live`) {
        // (b) Channel rollover: stream rolls over from VIDEO_A to VIDEO_B on the same /channel/UC.../live URL.
        const currentVideo = seq === 3 ? VIDEO_A : VIDEO_B
        return { handleId: `handle-${seq}`, info: makeStreamInfo(currentVideo, `roll-${seq}`) }
      }
      return { handleId: `handle-${seq}`, info: makeStreamInfo(VIDEO_A, `route-${seq}`) }
    })

    const r1 = await resolveYouTubeStream(
      { input: `https://www.youtube.com/watch?v=${VIDEO_A}`, platform: 'youtube' },
      { tools: { runYtDlp } },
    )
    // Simulated proxy switch / IP-bound 403 retry on the exact same URL:
    const r2 = await resolveYouTubeStream(
      { input: `https://www.youtube.com/watch?v=${VIDEO_A}`, platform: 'youtube' },
      { tools: { runYtDlp } },
    )
    expect(r1).toMatchObject({ ok: true, stream: { url: 'https://manifest.googlevideo.com/route-1/301.m3u8', extractionHandleId: 'handle-1' } })
    expect(r2).toMatchObject({ ok: true, stream: { url: 'https://manifest.googlevideo.com/route-2/301.m3u8', extractionHandleId: 'handle-2' } })
    expect(seenRequests[0]?.reuseHandleId).toBeUndefined()
    expect(seenRequests[1]?.reuseHandleId).toBeUndefined()

    // (b) Channel stream rollover on /channel/UC.../live:
    const roll1 = await resolveYouTubeStream(
      { input: `https://www.youtube.com/channel/${CHANNEL_ID}/live`, platform: 'youtube' },
      { tools: { runYtDlp } },
    )
    const roll2 = await resolveYouTubeStream(
      { input: `https://www.youtube.com/channel/${CHANNEL_ID}/live`, platform: 'youtube' },
      { tools: { runYtDlp } },
    )
    expect(roll1).toMatchObject({ ok: true, stream: { channel: VIDEO_A, url: 'https://manifest.googlevideo.com/roll-3/301.m3u8', extractionHandleId: 'handle-3' } })
    expect(roll2).toMatchObject({ ok: true, stream: { channel: VIDEO_B, url: 'https://manifest.googlevideo.com/roll-4/301.m3u8', extractionHandleId: 'handle-4' } })
    expect(seenRequests[2]?.reuseHandleId).toBeUndefined()
    expect(seenRequests[3]?.reuseHandleId).toBeUndefined()

    // Explicit Main-authorized extractionHandleId IS forwarded when provided on the request.
    await resolveYouTubeStream(
      { input: `https://www.youtube.com/watch?v=${VIDEO_A}`, platform: 'youtube', extractionHandleId: 'main-authorized-handle' },
      { tools: { runYtDlp } },
    )
    expect(seenRequests[4]?.reuseHandleId).toBe('main-authorized-handle')
  })

  it('closes the async gap when auth:changed fires while the final getStatus() is suspended, and enforces busy & status-failure checks', async () => {
    const authGuard = new YouTubeAuthGuard()
    let statusCall = 0
    let resolveSuspendedStatus!: (st: PluginPlatformAuthStatus) => void
    const suspendedPromise = new Promise<PluginPlatformAuthStatus>(resolve => {
      resolveSuspendedStatus = resolve
    })

    const pendingResolve = resolveYouTubeStream(
      { input: `https://youtu.be/${VIDEO_A}`, platform: 'youtube' },
      {
        authGuard,
        tools: {
          runYtDlp: async () => ({ handleId: 'h-stale', info: makeStreamInfo(VIDEO_A, 'stale') }),
        },
        auth: {
          getStatus: async () => {
            statusCall += 1
            if (statusCall === 1) {
              return { platform: 'youtube', loggedIn: true, busy: false, revision: 'rev-1' }
            }
            return suspendedPromise
          },
        },
      },
    )

    // Wait until the final getStatus() call is actually suspended.
    await vi.waitFor(() => expect(statusCall).toBe(2))
    // Host emits auth:changed WHILE the final getStatus() is in flight!
    authGuard.onAuthChanged()
    // Suspended getStatus() resolves with the OLD revision ('rev-1')!
    resolveSuspendedStatus({ platform: 'youtube', loggedIn: true, busy: false, revision: 'rev-1' })

    const gapResult = await pendingResolve
    expect(gapResult).toMatchObject({
      ok: false,
      failure: { code: 'upstream-error', reason: 'auth-changed' },
    })

    // busy === true BEFORE extraction -> rejected cleanly without invoking runYtDlp!
    const runBeforeBusy = vi.fn(async () => ({ handleId: 'h-never', info: LIVE_HLS_FIXTURE }))
    const busyBefore = await resolveYouTubeStream(
      { input: `https://youtu.be/${VIDEO_A}`, platform: 'youtube' },
      {
        authGuard,
        tools: { runYtDlp: runBeforeBusy },
        auth: {
          getStatus: async () => ({ platform: 'youtube', loggedIn: true, busy: true, revision: 'rev-2' }),
        },
      },
    )
    expect(runBeforeBusy).not.toHaveBeenCalled()
    expect(busyBefore).toMatchObject({ ok: false, failure: { code: 'upstream-error', reason: 'auth-busy' } })

    // busy === true AFTER extraction -> rejected cleanly!
    let busyCall = 0
    const busyAfter = await resolveYouTubeStream(
      { input: `https://youtu.be/${VIDEO_A}`, platform: 'youtube' },
      {
        authGuard,
        tools: { runYtDlp: async () => ({ handleId: 'h-busy-after', info: LIVE_HLS_FIXTURE }) },
        auth: {
          getStatus: async () => {
            busyCall += 1
            return { platform: 'youtube', loggedIn: true, busy: busyCall === 2, revision: 'rev-2' }
          },
        },
      },
    )
    expect(busyAfter).toMatchObject({ ok: false, failure: { code: 'upstream-error', reason: 'auth-busy' } })

    // Auth status fetch error -> fails cleanly (NEVER silently downgrades to anonymous)!
    const runOnErr = vi.fn(async () => ({ handleId: 'h-err', info: LIVE_HLS_FIXTURE }))
    const statusErr = await resolveYouTubeStream(
      { input: `https://youtu.be/${VIDEO_A}`, platform: 'youtube' },
      {
        authGuard,
        tools: { runYtDlp: runOnErr },
        auth: {
          getStatus: async () => { throw new Error('auth bridge disconnected') },
        },
      },
    )
    expect(runOnErr).not.toHaveBeenCalled()
    expect(statusErr).toMatchObject({ ok: false, failure: { code: 'upstream-error', reason: 'auth-unavailable' } })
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

  it('falls back once to non-adaptive extraction on recoverable adaptive error without reuseHandleId, and skips fallback on terminal refusals', async () => {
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
    expect(calls.every(c => c.reuseHandleId === undefined)).toBe(true)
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
