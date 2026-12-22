import { describe, expect, it } from 'vitest'
import { detectTwitchCommercialBreak } from './commercial'
import { highestHlsVariant, hlsVariants } from './hlsVariant'

const base = 'https://video.ttvnw.net/live/channel/master.m3u8?signature=PRIVATE'
const low = '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,FRAME-RATE=30,CODECS="avc1.4D401E,mp4a.40.2"\nlow.m3u8'
const high = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"\nhigh.m3u8?signature=PRIVATE_VARIANT'
const audio = '#EXT-X-STREAM-INF:BANDWIDTH=99999999,CODECS="mp4a.40.2",VIDEO="audio_only"\naudio.m3u8'

describe('hlsVariants & highestHlsVariant', () => {
  it.each([[audio, low, high], [high, low, audio]])('chooses highest video rendition and excludes audio-only', (...variants) => {
    expect(highestHlsVariant(['#EXTM3U', ...variants].join('\n'), base)).toEqual({
      url: 'https://video.ttvnw.net/live/channel/high.m3u8?signature=PRIVATE_VARIANT',
      width: 1920,
      height: 1080,
      fps: 60,
      bandwidth: 6000000,
      videoCodec: 'avc',
    })
  })

  it('prefers frame rate at equal resolution, then codec rank (avc > hevc > av1), then bandwidth', () => {
    const av1 = '#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="av01.0.08M.08,mp4a.40.2",VIDEO="chunked"\nav1.m3u8'
    const hevc = '#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="chunked"\nhevc.m3u8'
    const avc = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"\navc.m3u8'
    const uhdHevc = '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hvc1.1.6.L150.90,mp4a.40.2",VIDEO="1440p60"\n1440p.m3u8'

    const parsed = hlsVariants(['#EXTM3U', av1, hevc, avc, uhdHevc].join('\n'), base)
    expect(parsed?.map(item => [item.id, item.videoCodec, new URL(item.url).pathname])).toEqual([
      ['1440p60', 'hevc', '/live/channel/1440p.m3u8'],
      ['chunked', 'avc', '/live/channel/avc.m3u8'],
      ['chunked', 'hevc', '/live/channel/hevc.m3u8'],
      ['chunked', 'av1', '/live/channel/av1.m3u8'],
    ])
  })

  it('resolves relative variant and audio URLs against the final redirected playlist URL', () => {
    const pairedMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",AUDIO="aud-main",VIDEO="1440p60"',
      'video/1440p.m3u8',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Alt",DEFAULT=NO,AUTOSELECT=YES,URI="audio/alt.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,URI="audio/main.m3u8"',
    ].join('\n')
    const paired = hlsVariants(pairedMaster, 'https://redirect.ttvnw.net/live/final/master.m3u8')
    expect(paired).toEqual([{
      id: '1440p60',
      url: 'https://redirect.ttvnw.net/live/final/video/1440p.m3u8',
      audioUrl: 'https://redirect.ttvnw.net/live/final/audio/main.m3u8',
      width: 2560,
      height: 1440,
      fps: 60,
      bandwidth: 9000000,
      videoCodec: 'hevc',
    }])
  })

  it('returns null for media playlists and masters with unpairable external audio', () => {
    expect(hlsVariants('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n', base)).toBeNull()

    const unlinkedMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Main",DEFAULT=YES,URI="audio/main.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
      'video/1080p.m3u8',
    ].join('\n')
    expect(hlsVariants(unlinkedMaster, base)).toBeNull()

    const missingGroup = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="missing",VIDEO="chunked"',
      'video/1080p.m3u8',
    ].join('\n')
    expect(hlsVariants(missingGroup, base)).toBeNull()
  })

  it('filters out portrait renditions when landscape renditions exist', () => {
    const mixed = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1080x1920,FRAME-RATE=60,CODECS="avc1.64002A",VIDEO="portrait",IVS-GROUPS="portrait"',
      'portrait.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A",VIDEO="1080p60",IVS-GROUPS="landscape"',
      'landscape.m3u8',
    ].join('\n')
    expect(hlsVariants(mixed, base)?.map(v => v.id)).toEqual(['1080p60'])
  })

  it.each([
    '#EXTM3U\n' + audio,
    '<html>Service unavailable</html>',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1920x1080',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=bad\nbad.m3u8',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1920x1080,FRAME-RATE=NaN\nbad.m3u8',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,BANDWIDTH=200,RESOLUTION=1920x1080\nbad.m3u8',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1920x1080\nfile:///private.m3u8',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1920x1080\nhttps://user:pass@video.ttvnw.net/a',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1920x1080\nhttp://127.0.0.1:8080/live.m3u8',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1920x1080\nhttp://internal.local/live.m3u8',
  ])('rejects malformed or unsafe playlists', (body) => {
    expect(() => hlsVariants(body, base)).toThrow()
  })
})

describe('detectTwitchCommercialBreak', () => {
  it('returns null for master playlists and false for normal live media playlists', () => {
    expect(detectTwitchCommercialBreak('#EXTM3U\n' + high)).toBeNull()
    expect(detectTwitchCommercialBreak('not a playlist')).toBeNull()
    const live = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-PROGRAM-DATE-TIME:2026-11-25T14:00:00.000Z',
      '#EXTINF:2.000,live',
      'seg1.mp4',
    ].join('\n')
    expect(detectTwitchCommercialBreak(live)).toBe(false)
  })

  it('detects stitched ads and clears immediately once live segments resume', () => {
    const ad = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-11-25T14:00:00.000Z",DURATION=15.0',
      '#EXT-X-PROGRAM-DATE-TIME:2026-11-25T14:00:02.000Z',
      '#EXTINF:2.000,Amazon|98765',
      'ad0.mp4',
    ].join('\n')
    expect(detectTwitchCommercialBreak(ad)).toBe(true)

    const recovered = [
      ad,
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-PROGRAM-DATE-TIME:2026-11-25T14:00:15.000Z',
      '#EXTINF:2.000,live',
      'live0.mp4',
    ].join('\n')
    expect(detectTwitchCommercialBreak(recovered)).toBe(false)

    const zeroBeacon = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-DATERANGE:ID="ad-q",CLASS="twitch-ad-quartile",START-DATE="2026-11-25T14:00:00.000Z",DURATION=0.0',
      '#EXT-X-PROGRAM-DATE-TIME:2026-11-25T14:05:00.000Z',
      '#EXTINF:2.000,live',
      'live_seg.mp4',
    ].join('\n')
    expect(detectTwitchCommercialBreak(zeroBeacon)).toBe(false)
  })
})
