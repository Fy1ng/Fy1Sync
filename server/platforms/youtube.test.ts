import { describe, expect, it, vi } from 'vitest'
import fixture from './fixtures/youtube-live.json'
import adaptiveFixture from './fixtures/youtube-adaptive-live.json'
import { detectPlatform, resolveStream } from './index'
import { sanitizedFailure } from '../api'
import { parseYouTubeUrl, resolveYouTube, selectYouTubeFormat, YOUTUBE_FORMAT_FAILURES, YOUTUBE_REFUSALS, youtubeAdaptiveFormats, youtubeFormats, youtubeSeparatedHlsFormats } from './youtube'
import type { ResolverDeps } from './types'

function deps(overrides: Partial<ResolverDeps> = {}): ResolverDeps {
  return { fetchJson: vi.fn(), fetchText: vi.fn(), proxify: (url) => url, runYtDlp: async () => fixture, ...overrides }
}

describe('YouTube public page validation', () => {
  it('retains the broadcaster channel across separate broadcasts for camera bindings', async () => {
    const channel_id = 'UC1234567890123456789012'
    const first = await resolveYouTube('https://youtu.be/abcdefghijk', deps({ runYtDlp: async () => ({ ...fixture, channel_id, id: 'abcdefghijk' }) }))
    const next = await resolveYouTube('https://youtu.be/12345678901', deps({ runYtDlp: async () => ({ ...fixture, channel_id, id: '12345678901' }) }))
    expect(first).toMatchObject({ ok: true, stream: { sourceRoom: channel_id } })
    expect(next).toMatchObject({ ok: true, stream: { sourceRoom: channel_id } })
  })

  it.each([
    ['https://www.youtube.com/watch?v=abcdefghijk&list=private#part', 'https://www.youtube.com/watch?v=abcdefghijk'],
    ['youtu.be/abcdefghijk?t=3', 'https://www.youtube.com/watch?v=abcdefghijk'],
    ['https://m.youtube.com/live/abcdefghijk', 'https://www.youtube.com/watch?v=abcdefghijk'],
    ['https://www.youtube.com/@esl', 'https://www.youtube.com/@esl/live'],
    ['youtube.com/channel/UCPublicChannel/live', 'https://www.youtube.com/channel/UCPublicChannel/live'],
    ['https://youtube.com/user/esl', 'https://www.youtube.com/user/esl/live'],
    // An old-style name straight after the host, as event pages link PGL and BLAST.
    ['https://www.youtube.com/PGL', 'https://www.youtube.com/PGL/live'],
    ['youtube.com/BLASTPremier/live', 'https://www.youtube.com/BLASTPremier/live'],
  ])('canonicalizes %s', (input, expected) => {
    expect(parseYouTubeUrl(input)).toBe(expected)
    expect(detectPlatform(input)).toBe('youtube')
  })

  it.each([
    'https://youtube.com.evil.invalid/watch?v=abcdefghijk', 'https://evil.youtube.com/watch?v=abcdefghijk',
    'https://user:secret@youtube.com/watch?v=abcdefghijk', 'https://youtube.com:8080/watch?v=abcdefghijk',
    'file:///youtube.com/watch?v=abcdefghijk', 'https://youtube.com/playlist?list=123',
    'https://youtube.com/redirect?q=http://127.0.0.1', 'https://youtu.be/abc',
    'https://www.youtube.com/watch?v=bad', '', 'https://www.youtube.com/feed', 'https://www.youtube.com/results?search_query=pgl',
    'https://www.youtube.com/PGL/videos', 'https://www.youtube.com/ab',
  ])('rejects %s without starting an extractor', async (input) => {
    const runner = vi.fn()
    expect(parseYouTubeUrl(input)).toBeNull()
    expect((await resolveYouTube(input, deps({ runYtDlp: runner }))).ok).toBe(false)
    expect(runner).not.toHaveBeenCalled()
  })
})

describe('YouTube optional adaptive formats', () => {
  const adaptiveDeps = (overrides: Partial<ResolverDeps> = {}) => deps({ runYtDlp: async () => adaptiveFixture, ...overrides })

  it('orders higher adaptive heights with HLS, prefers VP9 per height/fps and defaults to HLS', async () => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', adaptiveDeps())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream.qualities).toEqual([
      { id: '313', label: '2160p', height: 2160, fps: 30, adaptive: true, videoCodec: 'vp9' },
      { id: '308', label: '1440p60', height: 1440, fps: 60, adaptive: true, videoCodec: 'vp9' },
      { id: '301', label: '1080p60', height: 1080, fps: 60 },
      { id: '300', label: '720p60', height: 720, fps: 60 },
    ])
    expect(result.stream.quality).toBe('301')
    expect(result.stream).not.toHaveProperty('adaptive')
    expect(JSON.stringify(result.stream)).not.toContain('googlevideo')
  })

  it.each([{ preferAdaptive: true, expected: '313' }, { quality: '1440p60', expected: '308' }, { quality: '308', expected: '308' }])('selects optional adaptive via %j', async ({ expected, ...settings }) => {
    const proxify = vi.fn((url: string) => `proxied:${url}`)
    const result = await resolveYouTube('youtu.be/abcdefghijk', adaptiveDeps({ ...settings, proxify }))
    expect(result.ok && result.stream.quality).toBe(expected)
    if (!result.ok) return
    expect(result.stream.adaptive).toMatchObject({ videoContainer: 'webm', audioUrl: expect.stringContaining('itag=140') })
    expect(result.stream.adaptive?.videoUrl).toContain(`itag=${expected}`)
    expect(result.stream.url).toBe('proxied:https://media.example.invalid/youtube/301.m3u8')
    expect(proxify).toHaveBeenCalledExactlyOnceWith('https://media.example.invalid/youtube/301.m3u8')
  })

  it('falls back to AV1 when VP9 is absent and supports its MP4 input container', async () => {
    const info = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter(item => item.format_id !== '308') }
    const result = await resolveYouTube('youtu.be/abcdefghijk', adaptiveDeps({ quality: '1440p60', runYtDlp: async () => info }))
    expect(result.ok && result.stream.quality).toBe('400')
    expect(result.ok && result.stream.adaptive?.videoContainer).toBe('mp4')
  })

  it('keeps HLS usable when audio is missing or adaptive formats are at or below HLS', async () => {
    const info = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter(item => item.vcodec !== 'none') }
    expect(youtubeAdaptiveFormats(info, 1080)).toEqual([])
    expect(youtubeAdaptiveFormats(adaptiveFixture, 2160)).toEqual([])
    const result = await resolveYouTube('youtu.be/abcdefghijk', adaptiveDeps({ preferAdaptive: true, runYtDlp: async () => info }))
    expect(result.ok && result.stream.quality).toBe('301')
  })

  it.each([
    [{}, '248'], [{ preferAdaptive: true }, '313'], [{ quality: '308' }, '308'],
  ])('plays supported adaptive pairs without requiring a spare HLS rendition: %j', async (settings, expected) => {
    const info = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter(format => format.protocol === 'https') }
    const result = await resolveYouTube('youtu.be/abcdefghijk', adaptiveDeps({ ...settings, runYtDlp: async () => info }))
    expect(result).toMatchObject({ ok: true, stream: { quality: expected, adaptive: { audioUrl: expect.stringContaining('itag=140') } } })
    if (result.ok) expect(result.stream.url).toBe(result.stream.adaptive?.videoUrl)
  })

  it('does not re-enter adaptive playback during an explicit HLS-only recovery', async () => {
    const info = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter(format => format.protocol === 'https') }
    expect(await resolveYouTube('youtu.be/abcdefghijk', adaptiveDeps({ hlsOnly: true, runYtDlp: async () => info })))
      .toMatchObject({ ok: false, failure: { reason: 'youtube-hls-missing' } })
  })

  it.each([
    'http://rr1.googlevideo.com/videoplayback', 'https://googlevideo.com.evil.invalid/videoplayback',
    'https://user:secret@rr1.googlevideo.com/videoplayback', 'https://rr1.googlevideo.com:444/videoplayback',
    'https://rr1.googlevideo.com/not-media', 'file:///videoplayback',
  ])('rejects unsafe signed adaptive inputs: %s', url => {
    const source = adaptiveFixture.formats.find(item => item.format_id === '308')!
    const audio = adaptiveFixture.formats.find(item => item.format_id === '140')!
    expect(youtubeAdaptiveFormats({ formats: [{ ...source, url }, audio] }, 1080)).toEqual([])
    expect(youtubeAdaptiveFormats({ formats: [source, { ...audio, url }] }, 1080)).toEqual([])
  })

  it('excludes unsupported codecs, containers and transport protocols', () => {
    const source = adaptiveFixture.formats.find(item => item.format_id === '308')!
    const audio = adaptiveFixture.formats.find(item => item.format_id === '140')!
    for (const patch of [{ vcodec: 'h264' }, { ext: 'mp4' }, { protocol: 'm3u8_native' }, { acodec: 'opus' }]) {
      expect(youtubeAdaptiveFormats({ formats: [{ ...source, ...patch }, audio] }, 1080)).toEqual([])
    }
  })
})

describe('YouTube separated HLS formats', () => {
  const visionOsInfo = {
    id: 'abcdefghijk',
    is_live: true,
    live_status: 'is_live',
    formats: [
      { format_id: '233', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 0, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/233/index.m3u8' },
      { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/index.m3u8' },
      { format_id: '234-1', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: -2, language_preference: 0, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234-1/index.m3u8' },
      { format_id: '232', protocol: 'm3u8_native', ext: 'mp4', height: 720, fps: 30, vcodec: 'avc1.4D401F', acodec: 'none', tbr: 2969, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/232/index.m3u8' },
      { format_id: '270', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', tbr: 5421, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/270/index.m3u8' },
      { format_id: '614', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 30, vcodec: 'vp09.00.40.08', acodec: 'none', tbr: 6200, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/614/index.m3u8' },
      { format_id: '620', protocol: 'm3u8_native', ext: 'mp4', height: 1440, fps: 60, vcodec: 'vp09.00.50.08', acodec: 'none', tbr: 9500, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/620/index.m3u8' },
      { format_id: '999', protocol: 'm3u8_native', ext: 'mp4', height: 2160, fps: 60, vcodec: 'hev1.1.6.L150', acodec: 'none', tbr: 15000, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/999/index.m3u8' },
    ],
  }

  it('pairs visionos separated HLS video and audio tracks, prefers default high audio and H.264 at <=1080p', async () => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => visionOsInfo }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream.quality).toBe('270')
    expect(result.stream.url).toContain('/itag/270/')
    expect(result.stream.audioUrl).toContain('/itag/234/')
    expect(result.stream.adaptive).toBeUndefined()
    expect(result.stream.qualities).toEqual([
      { id: '620', label: '1440p60', height: 1440, fps: 60, videoCodec: 'vp9' },
      { id: '270', label: '1080p', height: 1080, fps: 30 },
      { id: '232', label: '720p', height: 720, fps: 30 },
    ])
  })

  it('selects >1080p separated HLS when preferAdaptive is set and keeps separated HLS available during hlsOnly recovery', async () => {
    const high = await resolveYouTube('youtu.be/abcdefghijk', deps({ preferAdaptive: true, runYtDlp: async () => visionOsInfo }))
    expect(high).toMatchObject({ ok: true, stream: { quality: '620', audioUrl: expect.stringContaining('/itag/234/') } })
    const hlsOnly = await resolveYouTube('youtu.be/abcdefghijk', deps({ hlsOnly: true, runYtDlp: async () => visionOsInfo }))
    expect(hlsOnly).toMatchObject({ ok: true, stream: { quality: '270', audioUrl: expect.stringContaining('/itag/234/') } })
  })

  it('prefers language_preference and itag 234 over 233, and rejects unsupported audio codecs', () => {
    const multiLang = {
      formats: [
        { format_id: '234-dub', protocol: 'm3u8_native', vcodec: 'none', acodec: null, source_preference: 1, language_preference: 0, url: 'https://manifest.googlevideo.com/dub.m3u8' },
        { format_id: '234-orig', protocol: 'm3u8_native', vcodec: 'none', acodec: null, source_preference: 1, language_preference: 10, url: 'https://manifest.googlevideo.com/orig.m3u8' },
        { format_id: '270', protocol: 'm3u8_native', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', tbr: 5000, url: 'https://manifest.googlevideo.com/270.m3u8' },
      ],
    }
    expect(youtubeSeparatedHlsFormats(multiLang, 0)[0]?.audioUrl).toBe('https://manifest.googlevideo.com/orig.m3u8')
    const opusOnly = {
      formats: [
        { format_id: '251', protocol: 'm3u8_native', vcodec: 'none', acodec: 'opus', url: 'https://manifest.googlevideo.com/251.m3u8' },
        { format_id: '270', protocol: 'm3u8_native', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', tbr: 5000, url: 'https://manifest.googlevideo.com/270.m3u8' },
      ],
    }
    expect(youtubeSeparatedHlsFormats(opusOnly, 0)).toEqual([])
  })

  it('keeps muxed HLS for <=1080p while exposing higher separated HLS renditions', async () => {
    const mixed = { ...fixture, formats: [...fixture.formats, ...visionOsInfo.formats] }
    const auto = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => mixed }))
    expect(auto).toMatchObject({ ok: true, stream: { quality: '301' } })
    if (auto.ok) expect(auto.stream.audioUrl).toBeUndefined()
    const higher = await resolveYouTube('youtu.be/abcdefghijk', deps({ quality: '620', runYtDlp: async () => mixed }))
    expect(higher).toMatchObject({ ok: true, stream: { quality: '620', audioUrl: expect.stringContaining('/itag/234/') } })
  })
})

describe('YouTube recorded live formats', () => {
  it('exposes recorded dimensions/fps, prefers the best muxed HLS, and dispatches YouTube', async () => {
    const runner = vi.fn(async () => fixture)
    const result = await resolveStream('https://youtube.com/@esl', deps({ runYtDlp: runner }), undefined, { builtinPlatformsEnabled: true })
    expect(runner).toHaveBeenCalledWith('https://www.youtube.com/@esl/live')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream).toMatchObject({ platform: 'youtube', kind: 'hls', quality: '301', channel: 'abcdefghijk' })
    expect(result.stream.qualities).toHaveLength(6)
    expect(result.stream.qualities?.[0]).toEqual({ id: '301', label: '1080p60', height: 1080, fps: 60 })
    expect(result.stream.url).toBe('https://media.example.invalid/youtube/301.m3u8')
    expect(result.stream).not.toHaveProperty('headers')
    expect(JSON.stringify(result.stream)).not.toContain('http_headers')
  })

  it.each([['300', '300'], ['720p60', '300'], ['1080p', '301'], ['480p30', '94'], ['auto', '301']])('selects %s', async (quality, id) => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ quality }))
    expect(result.ok && result.stream.quality).toBe(id)
  })

  it('respects an fps cap and never silently uses a higher height', () => {
    const formats = youtubeFormats(fixture)
    expect(selectYouTubeFormat(formats, '1080p30')?.format_id).toBe('94')
    expect(selectYouTubeFormat(formats, '240p')?.format_id).toBe('92')
    expect(selectYouTubeFormat(formats, '99p')).toBeUndefined()
    expect(selectYouTubeFormat(formats, 'missing')).toBeUndefined()
  })

  it('enforces a strict 1080p cap when only >1080p candidates exist and prefers non-adaptive HLS at <=1080p', () => {
    const highAdaptiveOnly = youtubeAdaptiveFormats(adaptiveFixture, 1080)
    expect(highAdaptiveOnly.map(item => item.height)).toEqual([2160, 1440])
    expect(selectYouTubeFormat(highAdaptiveOnly, undefined, false)).toBeUndefined()
    expect(selectYouTubeFormat(highAdaptiveOnly, 'auto', false)).toBeUndefined()
    expect(selectYouTubeFormat(highAdaptiveOnly, '1080p', false)).toBeUndefined()
    expect(selectYouTubeFormat(highAdaptiveOnly, undefined, true)?.format_id).toBe('313')
    expect(selectYouTubeFormat(highAdaptiveOnly, '1440p', true)?.format_id).toBe('308')

    const highMuxedOnly = [
      { format_id: '900', url: 'https://media.example.invalid/1440.m3u8', protocol: 'm3u8_native', height: 1440, fps: 60, tbr: 12000, vcodec: 'avc1.640032', acodec: 'mp4a.40.2' },
    ]
    expect(selectYouTubeFormat(highMuxedOnly, undefined, false)).toBeUndefined()
    expect(selectYouTubeFormat(highMuxedOnly, '1080p', false)).toBeUndefined()
    expect(selectYouTubeFormat(highMuxedOnly, undefined, true)?.format_id).toBe('900')

    const mixedMuxed = [
      ...highMuxedOnly,
      { format_id: '301', url: 'https://media.example.invalid/1080.m3u8', protocol: 'm3u8_native', height: 1080, fps: 60, tbr: 6000, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2' },
    ]
    expect(selectYouTubeFormat(mixedMuxed, undefined, false)?.format_id).toBe('301')
    expect(selectYouTubeFormat(mixedMuxed, '1080p', false)?.format_id).toBe('301')

    const adaptive1080AndHls720 = [
      {
        format_id: '303', url: 'https://rr1.googlevideo.com/videoplayback?itag=303', protocol: 'https', height: 1080, fps: 60, tbr: 4500, vcodec: 'vp9', acodec: 'none',
        adaptive: { videoUrl: 'https://rr1.googlevideo.com/videoplayback?itag=303', audioUrl: 'https://rr1.googlevideo.com/videoplayback?itag=140', videoContainer: 'webm' as const, height: 1080 },
      },
      { format_id: '300', url: 'https://media.example.invalid/720.m3u8', protocol: 'm3u8_native', height: 720, fps: 60, tbr: 3000, vcodec: 'avc1.640020', acodec: 'mp4a.40.2' },
    ]
    expect(selectYouTubeFormat(adaptive1080AndHls720, '1080p', false)?.format_id).toBe('300')
    expect(selectYouTubeFormat(adaptive1080AndHls720, '1080p', true)?.format_id).toBe('303')
    expect(selectYouTubeFormat(adaptive1080AndHls720, '303', false)?.format_id).toBe('303')
  })

  it('excludes video-only, audio-only, DASH, unsafe URLs and unsupported copy codecs', () => {
    const format = fixture.formats[5]!
    const formats = [
      { ...format, format_id: 'video', acodec: 'none' }, { ...format, format_id: 'audio', vcodec: 'none' },
      { ...format, format_id: 'dash', protocol: 'http_dash_segments' }, { ...format, format_id: 'file', url: 'file:///secret' },
      { ...format, format_id: 'credentials', url: 'https://user:secret@media.example.invalid/live.m3u8' },
      { ...format, format_id: 'av1', vcodec: 'av01.0.08M.08' }, { ...format, format_id: 'opus', acodec: 'opus' },
      { ...format, format_id: 'bad height', height: NaN }, format, format,
    ]
    expect(youtubeFormats({ formats }).map((item) => item.format_id)).toEqual(['301'])
  })

  it.each([false, undefined])('rejects non-live metadata: %s', async (is_live) => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => ({ ...fixture, is_live }) }))
    expect(!result.ok && result.failure.code).toBe('not-live')
  })

  it('rejects ended/live replay metadata even with a stale live flag', async () => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => ({ ...fixture, live_status: 'was_live' }) }))
    expect(!result.ok && result.failure.code).toBe('not-live')
  })

  it('classifies extractor errors without leaking credentials or signed URLs', async () => {
    for (const [message, code] of [
      ['Sign in to confirm you are not a bot', 'restricted'],
      ['not currently live', 'not-live'], ['HTTP 503', 'upstream-error'],
    ]) {
      const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => { throw new Error(`${message} Cookie=secret https://media.invalid/live?token=private`) } }))
      expect(!result.ok && result.failure.code).toBe(code)
      expect(JSON.stringify(result)).not.toMatch(/secret|token=private|media.invalid/)
    }
  })

  it.each([
    ['YouTube cookies invalidated', 'cookies-invalidated'],
    ['Sign in to confirm you are not a bot', 'bot-check'],
    ['Sign in to confirm your age', 'age-restricted'],
    ['Join this channel to get access to members-only content', 'members-only'],
    ['This video is not available in your country', 'geo-restricted'],
    ['Private video. Sign in if you have been granted access', 'private'],
    ['YouTube sign in required', 'sign-in'],
  ] as const)('reports %s as the %s refusal', async (message, reason) => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => { throw new Error(message) } }))
    expect(result).toMatchObject({ ok: false, failure: { code: 'restricted', reason, ...YOUTUBE_REFUSALS[reason], detail: { message } } })
  })

  it('keeps the fixed refusal wording across the IPC boundary and hides any other text', () => {
    expect(sanitizedFailure({ ok: false, failure: { code: 'restricted', reason: 'bot-check', message: 'Cookie=secret' } }))
      .toMatchObject({ ok: false, failure: { code: 'restricted', reason: 'bot-check', ...YOUTUBE_REFUSALS['bot-check'] } })
    expect(sanitizedFailure({ ok: false, failure: { code: 'restricted', reason: 'cookies-invalidated', message: 'LOGIN_INFO=secret' } }))
      .toMatchObject({ ok: false, failure: { code: 'restricted', reason: 'cookies-invalidated', ...YOUTUBE_REFUSALS['cookies-invalidated'] } })
    expect(JSON.stringify(sanitizedFailure({ ok: false, failure: { code: 'restricted', message: 'Cookie=secret' } }))).not.toMatch(/secret/)
  })

  it('returns structured failures for missing tools, missing formats and unavailable quality', async () => {
    const missing = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: undefined }))
    expect(!missing.ok && missing.failure.code).toBe('upstream-error')
    const empty = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => ({ ...fixture, formats: [] }) }))
    expect(!empty.ok && empty.failure.code).toBe('needs-manual-url')
    const unavailable = await resolveYouTube('youtu.be/abcdefghijk', deps({ quality: 'missing' }))
    expect(!unavailable.ok && unavailable.failure.code).toBe('unsupported-url')
  })

  it.each([
    [[], 'youtube-formats-empty'],
    [adaptiveFixture.formats.filter(format => format.protocol === 'https' && format.vcodec !== 'none'), 'youtube-hls-missing'],
    [[{ ...fixture.formats[0], acodec: 'none' }], 'youtube-hls-separated'],
    [[{ ...fixture.formats[0], vcodec: 'none' }], 'youtube-hls-separated'],
    [[{ ...fixture.formats[0], vcodec: 'hev1' }], 'youtube-hls-unsupported'],
  ] as const)('classifies unsupported format sets and preserves only safe wording across IPC: %j', async (formats, reason) => {
    const result = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => ({ ...fixture, formats }) }))
    const expected = { ok: false, failure: { code: 'needs-manual-url', reason, ...YOUTUBE_FORMAT_FAILURES[reason] } }
    expect(result).toEqual(expected)
    expect(sanitizedFailure(result)).toMatchObject(expected)
    const original = sanitizedFailure({ ok: false, failure: { code: 'needs-manual-url', reason, message: 'Cookie=SECRET', hint: 'https://signed.invalid/?token=PRIVATE' } })
    expect(original).toMatchObject(expected)
    expect(JSON.stringify(original)).not.toMatch(/SECRET|PRIVATE/)
    expect(JSON.stringify(result)).not.toMatch(/googlevideo|example\.invalid|Cookie|token=|SECRET|PRIVATE/)
  })

  it('does not preserve an unrecognized format diagnostic or a diagnostic with the wrong failure code', () => {
    for (const [code, reason] of [['needs-manual-url', 'youtube-hls-SECRET'], ['upstream-error', 'youtube-hls-missing']] as const) {
      const result = sanitizedFailure({ ok: false, failure: { code, reason, message: 'Cookie=SECRET', hint: 'token=PRIVATE' } })
      if (!result.ok) {
        const { detail, ...summary } = result.failure
        expect(JSON.stringify(summary)).not.toMatch(/SECRET|PRIVATE|youtube-hls|Cookie|token=/)
        expect(JSON.stringify(detail)).not.toContain('PRIVATE')
        expect(detail?.reason).toBe(reason)
      }
    }
  })

  it('falls back to compliant <=1080p adaptive renditions when HLS only exposes >1080p tiers, and reports availableQualities when hlsOnly has no match', async () => {
    const hls1440PlusAdaptive1080 = {
      is_live: true,
      id: 'abcdefghijk',
      live_status: 'is_live',
      formats: [
        { format_id: '308-hls', protocol: 'm3u8_native', height: 1440, fps: 60, tbr: 12000, vcodec: 'avc1.640032', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/1440.m3u8' },
        { format_id: '248', protocol: 'https', height: 1080, fps: 60, tbr: 4500, vcodec: 'vp9', acodec: 'none', ext: 'webm', url: 'https://rr1.googlevideo.com/videoplayback?itag=248' },
        { format_id: '140', protocol: 'https', height: 0, fps: 0, tbr: 128, vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
      ],
    }
    const hlsOnlyRes = await resolveYouTube('https://www.youtube.com/watch?v=abcdefghijk', deps({
      runYtDlp: async () => hls1440PlusAdaptive1080,
      quality: '1080p',
      preferAdaptive: false,
      hlsOnly: true,
    }))
    expect(hlsOnlyRes.ok).toBe(false)
    if (!hlsOnlyRes.ok) {
      expect(hlsOnlyRes.failure.code).toBe('unsupported-url')
      expect(hlsOnlyRes.failure.availableQualities?.map(q => q.id)).toEqual(['308-hls'])
    }

    const withAdaptiveRes = await resolveYouTube('https://www.youtube.com/watch?v=abcdefghijk', deps({
      runYtDlp: async () => hls1440PlusAdaptive1080,
      quality: '1080p',
      preferAdaptive: false,
      hlsOnly: false,
    }))
    expect(withAdaptiveRes.ok).toBe(true)
    if (withAdaptiveRes.ok) {
      expect(withAdaptiveRes.stream.quality).toBe('248')
      expect(withAdaptiveRes.stream.adaptive?.height).toBe(1080)
      expect(withAdaptiveRes.stream.qualities?.map(q => q.id)).toEqual(['308-hls', '248'])
    }
  })
  it('classifies yt-dlp child timeout code as a connect-stage connection-timeout StreamFailureError', async () => {
    await expect(resolveYouTube('youtu.be/abcdefghijk', deps({
      runYtDlp: async () => { throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'timeout' }) },
    }))).rejects.toMatchObject({
      name: 'StreamFailureError',
      failure: { stage: 'connect', code: 'connection-timeout' },
    })
  })
})

describe('YouTube explicit low-bitrate codec preference (AV1/VP9)', () => {
  const multiCodecInfo = {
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

  it('keeps S2 default H.264 muxed HLS when preferLowBitrateCodec is false', async () => {
    const auto = await resolveYouTube('youtu.be/abcdefghijk', deps({ runYtDlp: async () => multiCodecInfo }))
    expect(auto).toMatchObject({ ok: true, stream: { quality: '301' } })
    if (auto.ok) {
      expect(auto.stream.videoCodec).toBeUndefined()
      expect(auto.stream.adaptive).toBeUndefined()
    }

    const cap1080 = await resolveYouTube('youtu.be/abcdefghijk', deps({ quality: '1080p', runYtDlp: async () => multiCodecInfo }))
    expect(cap1080).toMatchObject({ ok: true, stream: { quality: '301' } })
    if (cap1080.ok) expect(cap1080.stream.videoCodec).toBeUndefined()
  })

  it('prefers AV1 > VP9 > H.264 on auto, 1080p and 720p60 when preferLowBitrateCodec is true under hardware decode', async () => {
    for (const [quality, expectedId, expectedHeight] of [['auto', '399', 1080], ['1080p', '399', 1080], ['720p60', '398', 720]] as const) {
      const res = await resolveYouTube('youtu.be/abcdefghijk', deps({
        quality,
        preferLowBitrateCodec: true,
        preferHardwareCodecs: true,
        runYtDlp: async () => multiCodecInfo,
      }))
      expect(res).toMatchObject({
        ok: true,
        stream: { quality: expectedId, videoCodec: 'av1', adaptive: { videoContainer: 'mp4', height: expectedHeight } },
      })
    }
  })

  it('prefers VP9 over AV1 when preferHardwareCodecs is false (software decode)', async () => {
    const res = await resolveYouTube('youtu.be/abcdefghijk', deps({
      quality: '1080p',
      preferLowBitrateCodec: true,
      preferHardwareCodecs: false,
      runYtDlp: async () => multiCodecInfo,
    }))
    expect(res).toMatchObject({ ok: true, stream: { videoCodec: 'vp9' } })
    if (res.ok) expect(['616', '303']).toContain(res.stream.quality)
  })

  it('honors excludeVideoCodecs step-down AV1 -> VP9 -> H.264 and excludeFormatIds on hlsOnly recovery', async () => {
    const noAv1 = await resolveYouTube('youtu.be/abcdefghijk', deps({
      quality: '1080p',
      preferLowBitrateCodec: true,
      excludeVideoCodecs: ['av1'],
      runYtDlp: async () => multiCodecInfo,
    }))
    expect(noAv1).toMatchObject({ ok: true, stream: { videoCodec: 'vp9' } })

    const noLowBitrate = await resolveYouTube('youtu.be/abcdefghijk', deps({
      quality: '1080p',
      preferLowBitrateCodec: true,
      excludeVideoCodecs: ['av1', 'vp9'],
      runYtDlp: async () => multiCodecInfo,
    }))
    expect(noLowBitrate).toMatchObject({ ok: true, stream: { quality: '301' } })
    if (noLowBitrate.ok) {
      expect(noLowBitrate.stream.videoCodec).toBeUndefined()
      expect(noLowBitrate.stream.adaptive).toBeUndefined()
    }

    const hlsOnlyWithExclusion = await resolveYouTube('youtu.be/abcdefghijk', deps({
      quality: '1080p',
      hlsOnly: true,
      preferLowBitrateCodec: true,
      excludeFormatIds: ['616'],
      runYtDlp: async () => multiCodecInfo,
    }))
    expect(hlsOnlyWithExclusion).toMatchObject({ ok: true, stream: { quality: '301' } })
    if (hlsOnlyWithExclusion.ok) expect(hlsOnlyWithExclusion.stream.videoCodec).toBeUndefined()
  })

  it('retains adaptive AV1 fallback when HLS only exposes >1080p and VP9 is excluded while preferLowBitrateCodec is false', async () => {
    const hls1440WithAdaptive1080Codecs = {
      id: 'abcdefghijk',
      is_live: true,
      live_status: 'is_live',
      formats: [
        { format_id: '308-hls', protocol: 'm3u8_native', ext: 'mp4', height: 1440, fps: 60, tbr: 12000, vcodec: 'avc1.640032', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/1440.m3u8' },
        { format_id: '140', protocol: 'https', ext: 'm4a', height: 0, fps: 0, tbr: 128, vcodec: 'none', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
        { format_id: '303', protocol: 'https', ext: 'webm', height: 1080, fps: 60, tbr: 3400, vcodec: 'vp9', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=303' },
        { format_id: '399', protocol: 'https', ext: 'mp4', height: 1080, fps: 60, tbr: 2400, vcodec: 'av01.0.08M.08', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=399' },
      ],
    }

    const defaultPick = await resolveYouTube('youtu.be/abcdefghijk', deps({
      quality: '1080p60',
      preferLowBitrateCodec: false,
      runYtDlp: async () => hls1440WithAdaptive1080Codecs,
    }))
    expect(defaultPick).toMatchObject({ ok: true, stream: { quality: '303', videoCodec: 'vp9' } })

    const withoutVp9 = await resolveYouTube('youtu.be/abcdefghijk', deps({
      quality: '1080p60',
      preferLowBitrateCodec: false,
      excludeVideoCodecs: ['vp9'],
      runYtDlp: async () => hls1440WithAdaptive1080Codecs,
    }))
    expect(withoutVp9).toMatchObject({ ok: true, stream: { quality: '399', videoCodec: 'av1', adaptive: { videoContainer: 'mp4', height: 1080 } } })
  })

  it('prefers higher-FPS adaptive over lower-FPS HLS at the same max height when preferHighestQuality and preferAdaptive are true', async () => {
    const hls2160p30WithAdaptive2160p60 = {
      id: 'abcdefghijk',
      is_live: true,
      live_status: 'is_live',
      formats: [
        { format_id: '313-hls', protocol: 'm3u8_native', ext: 'mp4', height: 2160, fps: 30, tbr: 15000, vcodec: 'avc1.640033', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/2160p30.m3u8' },
        { format_id: '140', protocol: 'https', ext: 'm4a', height: 0, fps: 0, tbr: 128, vcodec: 'none', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
        { format_id: '315', protocol: 'https', ext: 'webm', height: 2160, fps: 60, tbr: 22000, vcodec: 'vp9', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=315' },
      ],
    }

    const bestPick = await resolveYouTube('youtu.be/abcdefghijk', deps({
      preferAdaptive: true,
      preferHighestQuality: true,
      runYtDlp: async () => hls2160p30WithAdaptive2160p60,
    }))
    expect(bestPick).toMatchObject({
      ok: true,
      stream: { quality: '315', adaptive: { height: 2160 } },
    })

    const defaultPick = await resolveYouTube('youtu.be/abcdefghijk', deps({
      preferAdaptive: true,
      runYtDlp: async () => hls2160p30WithAdaptive2160p60,
    }))
    expect(defaultPick).toMatchObject({
      ok: true,
      stream: { quality: '313-hls', kind: 'hls' },
    })
  })
})
