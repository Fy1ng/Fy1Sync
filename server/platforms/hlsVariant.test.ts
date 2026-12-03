import { describe, expect, it } from 'vitest'
import { highestHlsVariant, hlsVariants } from './hlsVariant'

const base = 'https://video.ttvnw.net/live/channel/master.m3u8?signature=PRIVATE'
const low = '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,FRAME-RATE=30,CODECS="avc1.4D401E,mp4a.40.2"\nlow.m3u8'
const high = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"\nhigh.m3u8?signature=PRIVATE_VARIANT'
const audio = '#EXT-X-STREAM-INF:BANDWIDTH=99999999,CODECS="mp4a.40.2",VIDEO="audio_only"\naudio.m3u8'

describe('highest HLS video rendition', () => {
  it.each([[audio, low, high], [high, low, audio]])('chooses the highest video regardless of master order', (...variants) => {
    // HlsVariant now retains parsed videoCodec so downstream callers can apply codec-specific remux flags.
    expect(highestHlsVariant(['#EXTM3U', ...variants].join('\n'), base)).toEqual({
      url: 'https://video.ttvnw.net/live/channel/high.m3u8?signature=PRIVATE_VARIANT',
      width: 1920, height: 1080, fps: 60, bandwidth: 6000000, videoCodec: 'avc',
    })
  })

  it('prefers frame rate at equal resolution, then bandwidth at equal frame rate', () => {
    const body = ['#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=1920x1080,FRAME-RATE=30', '30.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,FRAME-RATE=60', '60-low.m3u8', high,
    ].join('\n')
    expect(highestHlsVariant(body, base)?.url).toContain('/high.m3u8')
  })

  it('uses the supplied final URL after a redirect for relative rendition paths', () => {
    expect(highestHlsVariant('#EXTM3U\n' + high, 'https://other.ttvnw.net/redirected/master.m3u8')?.url)
      .toBe('https://other.ttvnw.net/redirected/high.m3u8?signature=PRIVATE_VARIANT')
  })

  it('leaves an already-selected media playlist unchanged', () => {
    expect(highestHlsVariant('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n', base)).toBeNull()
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
  ])('rejects a malformed or video-less playlist', body => {
    expect(() => highestHlsVariant(body, base)).toThrow()
  })

  it('extracts avc/hevc/av1 codecs and ranks equal-resolution variants deterministically as avc > hevc > av1', () => {
    const av1 = '#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="av01.0.08M.08,mp4a.40.2",VIDEO="chunked"\nav1.m3u8'
    const hevc = '#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="chunked"\nhevc.m3u8'
    const avc = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"\navc.m3u8'
    const uhdHevc = '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hvc1.1.6.L150.90,mp4a.40.2",VIDEO="1440p60"\n1440p.m3u8'

    for (const permutation of [[av1, hevc, avc, uhdHevc], [hevc, av1, uhdHevc, avc], [avc, av1, hevc, uhdHevc]]) {
      const parsed = hlsVariants(['#EXTM3U', ...permutation].join('\n'), base)
      expect(parsed?.map(item => [item.id, item.videoCodec, new URL(item.url).pathname])).toEqual([
        ['1440p60', 'hevc', '/live/channel/1440p.m3u8'],
        ['chunked', 'avc', '/live/channel/avc.m3u8'],
        ['chunked', 'hevc', '/live/channel/hevc.m3u8'],
        ['chunked', 'av1', '/live/channel/av1.m3u8'],
      ])
    }
  })

  it('pairs external EXT-X-MEDIA AUDIO URIs by GROUP-ID and falls back to master when external audio cannot be paired', () => {
    const pairedMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",AUDIO="aud-main",VIDEO="1440p60"',
      'video/1440p.m3u8',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Alt",DEFAULT=NO,AUTOSELECT=YES,URI="audio/alt.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,URI="audio/main.m3u8"',
    ].join('\n')
    const paired = hlsVariants(pairedMaster, 'https://redirect.ttvnw.net/live/master.m3u8')
    expect(paired).toEqual([{
      id: '1440p60',
      url: 'https://redirect.ttvnw.net/live/video/1440p.m3u8',
      audioUrl: 'https://redirect.ttvnw.net/live/audio/main.m3u8',
      width: 2560, height: 1440, fps: 60, bandwidth: 9000000, videoCodec: 'hevc',
    }])

    // Default audio track without URI means muxed audio; alternate URI track must not force audioUrl.
    const muxedDefaultMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-mix",NAME="Main",DEFAULT=YES,AUTOSELECT=YES',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-mix",NAME="Commentary",DEFAULT=NO,URI="audio/alt.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",AUDIO="aud-mix",VIDEO="chunked"',
      'video/1080p.m3u8',
    ].join('\n')
    expect(hlsVariants(muxedDefaultMaster, base)?.[0]?.audioUrl).toBeUndefined()

    // External AUDIO URI exists without matching AUDIO attribute -> return null so caller keeps master URL.
    const unlinkedMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Main",DEFAULT=YES,URI="audio/main.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
      'video/1080p.m3u8',
    ].join('\n')
    expect(hlsVariants(unlinkedMaster, base)).toBeNull()

    // Malicious external audio URI must be rejected immediately.
    const unsafeAudioMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Main",DEFAULT=YES,URI="file:///etc/passwd"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="aud-main",VIDEO="chunked"',
      'video/1080p.m3u8',
    ].join('\n')
    expect(() => hlsVariants(unsafeAudioMaster, base)).toThrow()

    // Portrait-only external audio group must not discard muxed landscape variants.
    const portraitExternalAudioMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-portrait",NAME="Portrait",DEFAULT=YES,URI="audio/portrait.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.1.6.L150.90,mp4a.40.2",VIDEO="1440p60",IVS-GROUPS="landscape"',
      'video/1440p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1080x1920,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2",AUDIO="aud-portrait",VIDEO="portrait",IVS-GROUPS="portrait"',
      'video/portrait.m3u8',
    ].join('\n')
    expect(hlsVariants(portraitExternalAudioMaster, base)).toEqual([{
      id: '1440p60',
      url: 'https://video.ttvnw.net/live/channel/video/1440p.m3u8',
      width: 2560, height: 1440, fps: 60, bandwidth: 9000000, videoCodec: 'hevc',
    }])

    // Unresolved AUDIO="missing" or empty AUDIO="" triggers master fallback even without external URIs.
    for (const audioAttr of ['missing', '']) {
      const missingAudioGroupMaster = [
        '#EXTM3U',
        `#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="${audioAttr}",VIDEO="chunked"`,
        'video/1080p.m3u8',
      ].join('\n')
      expect(hlsVariants(missingAudioGroupMaster, base)).toBeNull()
    }

    // Unclosed quoted attribute and loopback hosts must be rejected.
    const unclosedQuoteMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",URI="audio.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="aud-main",VIDEO="chunked"',
      'video/1080p.m3u8',
    ].join('\n')
    expect(() => hlsVariants(unclosedQuoteMaster, base)).toThrow()

    const loopbackMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,VIDEO="chunked"',
      'http://127.0.0.1:8080/live.m3u8',
    ].join('\n')
    expect(() => hlsVariants(loopbackMaster, base)).toThrow()
  })
})
