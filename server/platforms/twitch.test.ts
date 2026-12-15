import { describe, expect, it, vi } from 'vitest'
import { resolveTwitch } from './twitch'
import { hlsVariants } from './hlsVariant'
import type { ResolverDeps } from './types'
import { StreamFailureError } from '../networkFailure'

const master = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=99999999,CODECS="mp4a.40.2",VIDEO="audio_only"', 'audio.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30,VIDEO="720p30"', 'low.m3u8?sig=fixture',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,VIDEO="chunked"', 'source.m3u8?sig=fixture',
].join('\n')

function dependencies(quality?: string): ResolverDeps {
  return {
    quality, proxify: url => url,
    fetchJson: vi.fn(async () => ({ data: { streamPlaybackAccessToken: { signature: 'fixture', value: 'token' } } })),
    fetchText: vi.fn(async () => master),
  }
}

describe('Twitch upstream quality selection', () => {
  it('parses video variants, excludes audio-only and defaults to the highest', async () => {
    const result = await resolveTwitch('fixture_channel', dependencies())
    expect(result).toMatchObject({ ok: true, stream: {
      quality: 'chunked', qualities: [
        { id: 'chunked', label: '1080p60（原画）', height: 1080, fps: 60 },
        { id: '720p30', label: '720p30', height: 720, fps: 30 },
      ],
    } })
    expect(result.ok && result.stream.url).toContain('/source.m3u8?sig=fixture')
  })

  it('renews the token and selects the same rendition ID after signature renewal', async () => {
    let signature = 0
    const deps = dependencies('720p30')
    deps.fetchJson = vi.fn(async () => ({ data: { streamPlaybackAccessToken: { signature: String(++signature), value: 'token' } } }))
    deps.fetchText = vi.fn(async url => {
      const sig = new URL(url).searchParams.get('sig')
      return master.replaceAll('sig=fixture', `sig=${sig}`)
    })
    const first = await resolveTwitch('fixture_channel', deps)
    const second = await resolveTwitch('fixture_channel', deps)
    expect(deps.fetchJson).toHaveBeenCalledTimes(2)
    expect(first).toMatchObject({ ok: true, stream: { quality: '720p30' } })
    expect(second).toMatchObject({ ok: true, stream: { quality: '720p30' } })
    expect(first.ok && first.stream.url).toContain('/low.m3u8?sig=1')
    expect(second.ok && second.stream.url).toContain('/low.m3u8?sig=2')
  })

  it('falls back to the highest available rendition and explains a missing selection', async () => {
    const result = await resolveTwitch('fixture_channel', dependencies('removed'))
    expect(result).toMatchObject({ ok: true, stream: { quality: 'chunked' } })
    expect(result.ok && result.stream.notes?.join(' ')).toContain('所选画质不可用，已切换为 1080p60（原画）')
  })

  it('uses stable resolution IDs when a master omits VIDEO groups', () => {
    const variants = hlsVariants(master.replace(/,VIDEO="[^"]+"/g, ''), 'https://video.ttvnw.net/live/master.m3u8')
    expect(variants?.map(variant => variant.id)).toEqual(['video-1080p60', 'video-720p30'])
  })

  it('resolves relative variants against the final URL after master redirection', async () => {
    const deps = dependencies('720p30')
    deps.fetchPlaylist = vi.fn(async () => ({ text: master, finalUrl: 'https://redirect.ttvnw.net/live/final/master.m3u8' }))
    const result = await resolveTwitch('fixture_channel', deps)
    expect(result.ok && result.stream.url).toBe('https://redirect.ttvnw.net/live/final/low.m3u8?sig=fixture')
    expect(deps.fetchText).not.toHaveBeenCalled()
  })

  it.each(['token', 'playlist'])('retains structured network errors from the %s request', async phase => {
    const deps = dependencies()
    const error = new StreamFailureError({ stage: 'proxy', code: 'proxy-rejected', message: '代理拒绝连接.' })
    if (phase === 'token') deps.fetchJson = async () => { throw error }
    else deps.fetchText = async () => { throw error }
    await expect(resolveTwitch('fixture_channel', deps)).rejects.toBe(error)
  })

  it('rejects malformed playlists without echoing signed upstream errors', async () => {
    const deps = dependencies()
    deps.fetchText = async () => { throw new Error('https://fixture.invalid/?Cookie=PRIVATE') }
    const result = await resolveTwitch('fixture_channel', deps)
    expect(result).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
    if (!result.ok) expect(result.failure.detail?.message).toBeDefined()
  })

  it('sends OAuth header to GQL, advertises modern codecs, selects 1440p60 HEVC over portrait, and reports expired tokens', async () => {
    const enhancedMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=9224531,CODECS="hev1.1.6.L150.90.0.0.0.0.0,mp4a.40.2",RESOLUTION=2560x1440,FRAME-RATE=60.000,STABLE-VARIANT-ID="1440p60",IVS-GROUPS="landscape"',
      'https://video.ttvnw.net/1440p60.m3u8?sig=fixture',
      '#EXT-X-STREAM-INF:BANDWIDTH=5224532,CODECS="hev1.1.6.L123.90.0.0.0.0.0,mp4a.40.2",RESOLUTION=1080x1920,FRAME-RATE=60.000,STABLE-VARIANT-ID="1080p60-portrait",IVS-GROUPS="portrait"',
      'https://video.ttvnw.net/1080p60-portrait.m3u8?sig=fixture',
      '#EXT-X-STREAM-INF:BANDWIDTH=7635509,CODECS="avc1.4D402A,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=60.000,STABLE-VARIANT-ID="1080p60",IVS-GROUPS="landscape"',
      'https://video.ttvnw.net/1080p60.m3u8?sig=fixture',
      '#EXT-X-STREAM-INF:BANDWIDTH=210452,CODECS="mp4a.40.2",STABLE-VARIANT-ID="audio_only",IVS-GROUPS="landscape,portrait"',
      'https://video.ttvnw.net/audio_only.m3u8?sig=fixture',
    ].join('\n')
    let usherUrl = ''
    const deps = dependencies()
    deps.twitchAuthorization = vi.fn(async () => 'OAuth SECRET_TWITCH_OAUTH_TOKEN_0000')
    deps.fetchJson = vi.fn(async (_url, init) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('OAuth SECRET_TWITCH_OAUTH_TOKEN_0000')
      return { data: { streamPlaybackAccessToken: { signature: 'fixture', value: 'token' } } }
    })
    deps.fetchText = vi.fn(async url => { usherUrl = url; return enhancedMaster })
    const result = await resolveTwitch('fixture_channel', deps)
    expect(deps.twitchAuthorization).toHaveBeenCalledExactlyOnceWith('https://gql.twitch.tv/gql')
    const usherParams = new URL(usherUrl).searchParams
    expect(usherParams.get('supported_codecs')).toBe('av1,h265,h264')
    expect(usherParams.get('platform')).toBe('web')
    expect(result).toMatchObject({ ok: true, stream: {
      quality: '1440p60',
      videoCodec: 'hevc',
      url: 'https://video.ttvnw.net/1440p60.m3u8?sig=fixture',
      qualities: [
        { id: '1440p60', label: '1440p60', height: 1440, fps: 60, videoCodec: 'hevc' },
        { id: '1080p60', label: '1080p60', height: 1080, fps: 60 },
      ],
    } })
    if (result.ok) {
      expect(result.stream.qualities?.[1]?.videoCodec).toBeUndefined()
    }
    expect(JSON.stringify(result)).not.toContain('SECRET_TWITCH_OAUTH_TOKEN_0000')

    deps.fetchJson = async () => {
      throw new StreamFailureError({ stage: 'http', code: 'http-401', status: 401, message: 'HTTP 401' })
    }
    await expect(resolveTwitch('fixture_channel', deps)).resolves.toMatchObject({
      ok: false,
      failure: { code: 'login-required' },
    })
  })

  it('deterministically orders multi-codec variants sharing the same VIDEO id and propagates HEVC/AV1 cleanly', async () => {
    const multiCodecMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="av01.0.08M.08,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/av1.m3u8?sig=fixture',
      '#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/hevc.m3u8?sig=fixture',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/avc.m3u8?sig=fixture',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=60,CODECS="avc1.4D4020,mp4a.40.2",VIDEO="720p60"',
      'https://video.ttvnw.net/720p60.m3u8?sig=fixture',
    ].join('\n')

    const autoDeps = dependencies()
    autoDeps.fetchText = vi.fn(async () => multiCodecMaster)
    const autoResult = await resolveTwitch('fixture_channel', autoDeps)
    expect(autoResult).toMatchObject({
      ok: true,
      stream: {
        quality: 'chunked',
        url: 'https://video.ttvnw.net/avc.m3u8?sig=fixture',
        qualities: [
          { id: 'chunked', label: '1080p60（原画 · H.264）', height: 1080, fps: 60 },
          { id: 'chunked:hevc', label: '1080p60（原画 · HEVC）', height: 1080, fps: 60, videoCodec: 'hevc' },
          { id: 'chunked:av1', label: '1080p60（原画 · AV1）', height: 1080, fps: 60 },
          { id: '720p60', label: '720p60', height: 720, fps: 60 },
        ],
      },
    })
    if (autoResult.ok) expect(autoResult.stream.videoCodec).toBeUndefined()

    const hevcDeps = dependencies('chunked:hevc')
    hevcDeps.fetchText = vi.fn(async () => multiCodecMaster)
    const hevcResult = await resolveTwitch('fixture_channel', hevcDeps)
    expect(hevcResult).toMatchObject({
      ok: true,
      stream: {
        quality: 'chunked:hevc',
        videoCodec: 'hevc',
        url: 'https://video.ttvnw.net/hevc.m3u8?sig=fixture',
        notes: [],
      },
    })

    // When upstream later serves only HEVC under VIDEO="chunked", a pinned `chunked:hevc` preserves its id
    // so Acquisition does not overwrite selection.quality back to bare `chunked` before a later restart().
    const hevcOnlyMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/hevc-renewed.m3u8?sig=fixture',
    ].join('\n')
    const renewedDeps = dependencies('chunked:hevc')
    renewedDeps.fetchText = vi.fn(async () => hevcOnlyMaster)
    const renewedResult = await resolveTwitch('fixture_channel', renewedDeps)
    expect(renewedResult).toMatchObject({
      ok: true,
      stream: {
        quality: 'chunked:hevc',
        videoCodec: 'hevc',
        url: 'https://video.ttvnw.net/hevc-renewed.m3u8?sig=fixture',
        qualities: [{ id: 'chunked:hevc', label: '1080p60（原画）', height: 1080, fps: 60, videoCodec: 'hevc' }],
        notes: [],
      },
    })
    if (renewedResult.ok) {
      expect(renewedResult.stream.mediaAccess?.entry).toBe(false)
      expect(renewedResult.stream.mediaAccess?.scope.permits(new URL('http://127.0.0.1/live.m3u8'), ['127.0.0.1'], false)).toBe(false)
    }
  })

  it('preserves external audioUrl for paired AUDIO groups and falls back to master URL when unpaired', async () => {
    const pairedMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-high",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="https://video.ttvnw.net/audio.m3u8?sig=fixture"',
      '#EXT-X-STREAM-INF:BANDWIDTH=9200000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",AUDIO="audio-high",VIDEO="1440p60"',
      'https://video.ttvnw.net/1440p60.m3u8?sig=fixture',
    ].join('\n')
    const pairedDeps = dependencies()
    pairedDeps.proxify = url => `/proxy?u=${encodeURIComponent(url)}`
    pairedDeps.fetchText = vi.fn(async () => pairedMaster)
    const pairedResult = await resolveTwitch('fixture_channel', pairedDeps)
    expect(pairedResult).toMatchObject({
      ok: true,
      stream: {
        quality: '1440p60',
        videoCodec: 'hevc',
        url: `/proxy?u=${encodeURIComponent('https://video.ttvnw.net/1440p60.m3u8?sig=fixture')}`,
        audioUrl: 'https://video.ttvnw.net/audio.m3u8?sig=fixture',
      },
    })

    const unpairedMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-high",NAME="English",DEFAULT=YES,URI="https://video.ttvnw.net/audio.m3u8?sig=fixture"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
      'https://video.ttvnw.net/1080p60.m3u8?sig=fixture',
    ].join('\n')
    const unpairedDeps = dependencies()
    unpairedDeps.fetchPlaylist = vi.fn(async () => ({
      text: unpairedMaster,
      finalUrl: 'https://video.ttvnw.net/live/final/master.m3u8?sig=fixture',
    }))
    const unpairedResult = await resolveTwitch('fixture_channel', unpairedDeps)
    expect(unpairedResult).toMatchObject({
      ok: true,
      stream: {
        url: 'https://video.ttvnw.net/live/final/master.m3u8?sig=fixture',
      },
    })
    if (unpairedResult.ok) {
      expect(unpairedResult.stream.audioUrl).toBeUndefined()
      expect(unpairedResult.stream.qualities).toBeUndefined()
    }
  })

  it('caps auto-selection at <=1080p when preferHighestQuality=false and keeps highest tier when true', async () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="1440p60",NAME="1440p60 (source)",AUTOSELECT=YES,DEFAULT=YES',
      '#EXT-X-STREAM-INF:BANDWIDTH=10000000,RESOLUTION=2560x1440,FRAME-RATE=60,VIDEO="1440p60"',
      'https://video.ttvnw.net/1440p60.m3u8',
      '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="1080p60",NAME="1080p60",AUTOSELECT=YES,DEFAULT=NO',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,VIDEO="1080p60"',
      'https://video.ttvnw.net/1080p60.m3u8',
      '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p60",NAME="720p60",AUTOSELECT=YES,DEFAULT=NO',
      '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,FRAME-RATE=60,VIDEO="720p60"',
      'https://video.ttvnw.net/720p60.m3u8',
      '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p30",NAME="720p30",AUTOSELECT=YES,DEFAULT=NO',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30,VIDEO="720p30"',
      'https://video.ttvnw.net/720p30.m3u8',
    ].join('\n')
    const baseDeps = () => {
      const d = dependencies()
      d.fetchPlaylist = vi.fn(async () => ({ text: master, finalUrl: 'https://video.ttvnw.net/master.m3u8' }))
      return d
    }
    const capped = await resolveTwitch('fixture_channel', { ...baseDeps(), preferHighestQuality: false })
    expect(capped).toMatchObject({ ok: true, stream: { quality: '1080p60' } })
    const compact = await resolveTwitch('fixture_channel', { ...baseDeps(), preferHighestQuality: false, compactStream: true })
    expect(compact).toMatchObject({ ok: true, stream: { quality: '720p30' } })
    // Manual quality selection fallback when a pinned tier disappears stays on standard <=1080p instead of dropping to 720p30.
    const manualFallback = await resolveTwitch('fixture_channel', {
      ...baseDeps(),
      quality: '2160p60',
      preferHighestQuality: false,
      compactStream: true,
    })
    expect(manualFallback).toMatchObject({ ok: true, stream: { quality: '1080p60' } })
    const highest = await resolveTwitch('fixture_channel', { ...baseDeps(), preferHighestQuality: true })
    expect(highest).toMatchObject({ ok: true, stream: { quality: '1440p60' } })
  })
})
