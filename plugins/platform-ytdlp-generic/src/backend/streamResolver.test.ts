import { describe, expect, it, vi } from 'vitest'
import { buildFfmpegArgs } from '../../../../electron/bufferManager'
import { resolveConfig, mediaRequestPolicy } from '../../../../server/config'
import { checkUrlSyntax } from '../../../../server/safeFetch'
import type { PluginToolsContext, PluginYtDlpRunRequest } from '../../../../packages/plugin-sdk'
import {
  GENERIC_YTDLP_PLATFORM_ID,
  normalizePublicHttpUrl,
  resolveGenericYtDlpStream,
  sanitizePlaybackHeaders,
} from './streamResolver'

function makeTools(
  impl: (input: PluginYtDlpRunRequest, signal?: AbortSignal) => Promise<unknown>,
): { tools: PluginToolsContext; calls: PluginYtDlpRunRequest[] } {
  const calls: PluginYtDlpRunRequest[] = []
  return {
    calls,
    tools: {
      async runYtDlp(input, signal) {
        calls.push(input)
        const info = await impl(input, signal)
        return { handleId: `handle-${calls.length}`, info }
      },
    },
  }
}

describe('fy1.platform-ytdlp-generic streamResolver', () => {
  it('selects muxed HLS qualities with auto <=1080p, preferHighestQuality, explicit quality, maxQuality, and excludeFormatIds', async () => {
    const info = {
      id: 'xqc-live',
      title: 'Late Night Ranked',
      uploader: 'xQc',
      extractor_key: 'Kick',
      is_live: true,
      http_headers: {
        'User-Agent': 'Fy1TestUA/1.0',
        Referer: 'https://kick.com/xqc',
        Cookie: 'session=SECRET_MUST_BE_STRIPPED',
        Authorization: 'Bearer SECRET_TOKEN',
      },
      formats: [
        { format_id: '2160p60', url: 'https://edge.kick.example/2160p.m3u8', protocol: 'm3u8_native', height: 2160, fps: 60, tbr: 12000, vcodec: 'av01.0.08M', acodec: 'mp4a.40.2' },
        { format_id: '1080p60', url: 'https://edge.kick.example/1080p.m3u8', protocol: 'm3u8_native', height: 1080, fps: 60, tbr: 6500, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2' },
        { format_id: '720p', url: 'https://edge.kick.example/720p.m3u8', protocol: 'm3u8_native', height: 720, fps: 30, tbr: 2800, vcodec: 'avc1.4d401f', acodec: 'mp4a.40.2' },
        { format_id: 'sb0', url: 'https://edge.kick.example/story.mhtml', protocol: 'mhtml', ext: 'mhtml', vcodec: 'none', acodec: 'none' },
      ],
    }

    const { tools, calls } = makeTools(async () => info)
    const ac = new AbortController()

    const autoRes = await resolveGenericYtDlpStream(
      { input: 'https://kick.com/xqc', platform: GENERIC_YTDLP_PLATFORM_ID },
      tools,
      ac.signal,
    )
    expect(calls[0]).toMatchObject({
      url: 'https://kick.com/xqc',
      platform: GENERIC_YTDLP_PLATFORM_ID,
      adaptive: false,
      anonymous: true,
      allowGeneric: true,
    })
    expect(autoRes.ok).toBe(true)
    if (!autoRes.ok) return
    expect(autoRes.stream.platform).toBe(GENERIC_YTDLP_PLATFORM_ID)
    expect(autoRes.stream.url).toBe('https://edge.kick.example/1080p.m3u8')
    expect(autoRes.stream.kind).toBe('hls')
    expect(autoRes.stream.quality).toBe('1080p60')
    expect(autoRes.stream.label).toBe('Kick · xQc')
    expect(autoRes.stream.streamerName).toBe('xQc')
    expect(autoRes.stream.channel).toBe('kick:xqc-live')
    expect(autoRes.stream.headers).toEqual({
      'User-Agent': 'Fy1TestUA/1.0',
      Referer: 'https://kick.com/xqc',
    })
    expect(autoRes.stream.qualities?.map(q => q.id)).toEqual(['auto', '2160p60', '1080p60', '720p'])
    expect(autoRes.stream.qualities?.[1]?.videoCodec).toBe('av1')

    const highestRes = await resolveGenericYtDlpStream(
      { input: 'https://kick.com/xqc', platform: GENERIC_YTDLP_PLATFORM_ID, preferHighestQuality: true },
      tools,
      ac.signal,
    )
    expect(highestRes.ok && highestRes.stream.url).toBe('https://edge.kick.example/2160p.m3u8')

    const cappedRes = await resolveGenericYtDlpStream(
      { input: 'https://kick.com/xqc', platform: GENERIC_YTDLP_PLATFORM_ID, maxQuality: 720 },
      tools,
      ac.signal,
    )
    expect(cappedRes.ok && cappedRes.stream.url).toBe('https://edge.kick.example/720p.m3u8')

    const excludedRes = await resolveGenericYtDlpStream(
      { input: 'https://kick.com/xqc', platform: GENERIC_YTDLP_PLATFORM_ID, excludeFormatIds: ['1080p60'] },
      tools,
      ac.signal,
    )
    expect(excludedRes.ok && excludedRes.stream.url).toBe('https://edge.kick.example/720p.m3u8')
  })

  it('pairs separated video-only and audio-only streams via generic dual-input audioUrl compatible with BufferManager (never YouTube-only adaptive), covering extensionless WebM and single-format URLs', async () => {
    const separated = {
      id: 'v123',
      title: 'Separated Stream',
      extractor_key: 'Vimeo',
      formats: [
        { format_id: 'v-1080', url: 'https://cdn.vimeo.example/v1080.mp4', protocol: 'https', ext: 'mp4', height: 1080, fps: 30, tbr: 4200, vcodec: 'vp9', acodec: 'none' },
        { format_id: 'a-opus', url: 'https://cdn.vimeo.example/a.webm', protocol: 'https', ext: 'webm', tbr: 160, vcodec: 'none', acodec: 'opus' },
        { format_id: 'a-aac', url: 'https://cdn.vimeo.example/a.m4a', protocol: 'https', ext: 'm4a', tbr: 128, vcodec: 'none', acodec: 'mp4a.40.2' },
      ],
    }
    const { tools } = makeTools(async () => separated)
    const res = await resolveGenericYtDlpStream(
      { input: 'https://vimeo.com/123', platform: GENERIC_YTDLP_PLATFORM_ID },
      tools,
      new AbortController().signal,
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.stream.url).toBe('https://cdn.vimeo.example/v1080.mp4')
    expect(res.stream.audioUrl).toBe('https://cdn.vimeo.example/a.m4a')
    expect(res.stream.adaptive).toBeUndefined()
    expect(res.stream.kind).toBe('progressive')
    expect(res.stream.videoCodec).toBe('vp9')
    expect(res.stream.inputContainer).toBe('fmp4')
    expect(res.stream.qualities?.[1]?.adaptive).toBe(true)

    // Verify compatibility with real Acquisition URL syntax validation + real BufferManager FFmpeg args.
    const policy = mediaRequestPolicy(resolveConfig({}).proxy)
    expect(checkUrlSyntax(res.stream.url, policy).ok).toBe(true)
    expect(checkUrlSyntax(res.stream.audioUrl!, policy).ok).toBe(true)
    const ffArgs = buildFfmpegArgs({
      url: res.stream.url,
      audioUrl: res.stream.audioUrl,
      videoCodec: res.stream.videoCodec,
      inputContainer: res.stream.inputContainer,
    }, '/tmp/buf', 1)
    expect(ffArgs).toContain(res.stream.url)
    expect(ffArgs).toContain(res.stream.audioUrl)
    expect(ffArgs).toContain('0:v:0')
    expect(ffArgs).toContain('1:a:0')
    expect(ffArgs).not.toContain('mov')
    expect(ffArgs).not.toContain('aac_adtstoasc')

    // Extensionless WebM video + Opus audio: must use dual-input auto-probe without forcing `-f mov`.
    const webmSeparated = {
      id: 'w456',
      title: 'Extensionless WebM',
      extractor_key: 'GenericSite',
      formats: [
        { format_id: 'v-webm', url: 'https://cdn.example.org/stream/video?id=1', protocol: 'https', ext: 'webm', height: 720, fps: 60, tbr: 2400, vcodec: 'vp9', acodec: 'none' },
        { format_id: 'a-opus', url: 'https://cdn.example.org/stream/audio?id=2', protocol: 'https', ext: 'webm', tbr: 128, vcodec: 'none', acodec: 'opus' },
      ],
    }
    const webmRes = await resolveGenericYtDlpStream(
      { input: 'https://example.org/watch/456', platform: GENERIC_YTDLP_PLATFORM_ID },
      makeTools(async () => webmSeparated).tools,
      new AbortController().signal,
    )
    expect(webmRes.ok).toBe(true)
    if (!webmRes.ok) return
    expect(webmRes.stream.adaptive).toBeUndefined()
    expect(webmRes.stream.audioUrl).toBe('https://cdn.example.org/stream/audio?id=2')
    expect(webmRes.stream.inputContainer).toBe('fmp4')
    const webmArgs = buildFfmpegArgs({
      url: webmRes.stream.url,
      audioUrl: webmRes.stream.audioUrl,
      videoCodec: webmRes.stream.videoCodec,
      inputContainer: webmRes.stream.inputContainer,
    }, '/tmp/buf', 2)
    expect(webmArgs).not.toContain('mov')
    expect(webmArgs).not.toContain('aac_adtstoasc')

    // NB1: Transport kinds must never cross-pair (HLS video-only must NOT pair with progressive audio-only).
    const mixedTransport = {
      id: 'mix-1',
      formats: [
        { format_id: 'v-hls', url: 'https://cdn.example.org/video.m3u8', protocol: 'm3u8_native', height: 1080, vcodec: 'avc1', acodec: 'none' },
        { format_id: 'a-prog', url: 'https://cdn.example.org/audio.m4a', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' },
      ],
    }
    const mixedRes = await resolveGenericYtDlpStream(
      { input: 'https://example.org/mixed', platform: GENERIC_YTDLP_PLATFORM_ID },
      makeTools(async () => mixedTransport).tools,
      new AbortController().signal,
    )
    expect(mixedRes.ok).toBe(true)
    if (mixedRes.ok) {
      expect(mixedRes.stream.audioUrl).toBeUndefined()
    }

    const single = {
      id: 'single-1',
      title: 'Single Format Video',
      extractor_key: 'Generic',
      url: 'https://media.example.org/clip.mp4',
      protocol: 'https',
      ext: 'mp4',
      formats: [],
    }
    const singleTools = makeTools(async () => single).tools
    const singleRes = await resolveGenericYtDlpStream(
      { input: 'https://media.example.org/watch/1', platform: GENERIC_YTDLP_PLATFORM_ID },
      singleTools,
      new AbortController().signal,
    )
    expect(singleRes.ok).toBe(true)
    if (!singleRes.ok) return
    expect(singleRes.stream.url).toBe('https://media.example.org/clip.mp4')
    expect(singleRes.stream.kind).toBe('progressive')
  })

  it('rejects unsafe stream URLs, strips sensitive headers, and respects hlsOnly', async () => {
    expect(normalizePublicHttpUrl('https://user:pass@kick.com/xqc')).toBeNull()
    expect(normalizePublicHttpUrl('file:///etc/passwd')).toBeNull()
    expect(sanitizePlaybackHeaders({
      Cookie: 'sid=123',
      Authorization: 'Bearer secret',
      'X-Goog-AuthUser': '0',
      Referer: 'javascript:alert(1)',
      'User-Agent': 'SafeUA/1.0',
      'Accept-Language': 'zh-CN\r\nX-Injected: 1',
      Origin: 'https://kick.com/path?x=1',
    })).toEqual({
      'User-Agent': 'SafeUA/1.0',
      Origin: 'https://kick.com',
    })
    // Extracted stream URLs and playback headers require explicit http(s) schemes (never turn relative paths into hosts).
    expect(normalizePublicHttpUrl('media/track.mp4')).toBeNull()
    expect(normalizePublicHttpUrl('media/track.mp4', true)).toBeNull()
    expect(normalizePublicHttpUrl('kick.com/xqc')).toBeNull()
    expect(normalizePublicHttpUrl('kick.com/xqc', true)?.href).toBe('https://kick.com/xqc')
    expect(sanitizePlaybackHeaders({ Referer: 'media/page.html', Origin: 'kick.com/x' })).toBeUndefined()

    const unsafeInfo = {
      id: 'bad',
      formats: [
        { format_id: 'f0', url: 'media/track.mp4', protocol: 'https', ext: 'mp4', height: 1080, vcodec: 'avc1', acodec: 'mp4a' },
        { format_id: 'f1', url: 'file:///C:/Windows/win.ini', protocol: 'https', ext: 'mp4', height: 720 },
        { format_id: 'f2', url: 'rtsp://stream.example.com/live', protocol: 'rtsp', ext: 'mp4', height: 720 },
        { format_id: 'f3', url: 'https://cdn.example.com/video.mp4', protocol: 'https', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'mp4a' },
      ],
    }
    const { tools } = makeTools(async () => unsafeInfo)
    const hlsOnlyRes = await resolveGenericYtDlpStream(
      { input: 'https://example.com/watch', platform: GENERIC_YTDLP_PLATFORM_ID, hlsOnly: true },
      tools,
      new AbortController().signal,
    )
    expect(hlsOnlyRes.ok).toBe(false)
    if (!hlsOnlyRes.ok) {
      expect(hlsOnlyRes.failure.code).toBe('upstream-error')
      expect(hlsOnlyRes.failure.reason).toBe('no-playable-stream')
    }

    const normalRes = await resolveGenericYtDlpStream(
      { input: 'https://example.com/watch', platform: GENERIC_YTDLP_PLATFORM_ID },
      tools,
      new AbortController().signal,
    )
    expect(normalRes.ok && normalRes.stream.url).toBe('https://cdn.example.com/video.mp4')
  })

  it('classifies upstream yt-dlp failure codes cleanly without leaking secrets', async () => {
    const cases: Array<{ err: Error & { code?: string }; expectedCode: string; expectedReason: string }> = [
      { err: Object.assign(new Error('offline'), { code: 'not-live' }), expectedCode: 'not-live', expectedReason: 'not-live' },
      { err: Object.assign(new Error('login needed'), { code: 'sign-in' }), expectedCode: 'restricted', expectedReason: 'anonymous-restricted' },
      { err: Object.assign(new Error('blocked'), { code: 'host-not-allowed' }), expectedCode: 'restricted', expectedReason: 'host-not-allowed' },
      { err: Object.assign(new Error('bad url'), { code: 'unsupported-url' }), expectedCode: 'unsupported-url', expectedReason: 'unsupported-url' },
      { err: Object.assign(new Error('timed out'), { code: 'timeout' }), expectedCode: 'upstream-error', expectedReason: 'timeout' },
      { err: Object.assign(new Error('proxy down'), { code: 'proxy-unreachable' }), expectedCode: 'upstream-error', expectedReason: 'proxy-unreachable' },
    ]
    for (const item of cases) {
      const tools: PluginToolsContext = { runYtDlp: vi.fn(async () => { throw item.err }) }
      const res = await resolveGenericYtDlpStream(
        { input: 'https://kick.com/xqc', platform: GENERIC_YTDLP_PLATFORM_ID },
        tools,
        new AbortController().signal,
      )
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.failure.code).toBe(item.expectedCode)
        expect(res.failure.reason).toBe(item.expectedReason)
      }
    }

    // NB3: If AbortSignal fires while runYtDlp rejects with a generic error, classify as cancelled.
    const abortController = new AbortController()
    const abortTools: PluginToolsContext = {
      runYtDlp: vi.fn(async () => {
        abortController.abort()
        throw new Error('generic rejection after abort')
      }),
    }
    const abortedRes = await resolveGenericYtDlpStream(
      { input: 'https://kick.com/xqc', platform: GENERIC_YTDLP_PLATFORM_ID },
      abortTools,
      abortController.signal,
    )
    expect(abortedRes.ok).toBe(false)
    if (!abortedRes.ok) expect(abortedRes.failure.reason).toBe('cancelled')
  })
})
