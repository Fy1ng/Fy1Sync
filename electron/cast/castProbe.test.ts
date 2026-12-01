import { describe, expect, it } from 'vitest'
import { classifyCastCodecs, segmentContainer } from './castProbe'

describe('castProbe codec classification', () => {
  it('supports TS and fMP4 output for H.264/HEVC + AAC regardless of input container', () => {
    expect(classifyCastCodecs(
      { container: 'mpegts', videoCodec: 'h264' },
      { container: 'mpegts', audioCodec: 'aac' },
    )).toMatchObject({
      supportsTsOutput: true,
      supportsFmp4Output: true,
      recommendedOutput: 'mpegts',
    })

    // Apple HLS / AirPlay requires HEVC in fMP4 (never MPEG-TS), while TS stays available for DLNA.
    expect(classifyCastCodecs(
      { container: 'fmp4', videoCodec: 'hevc' },
      { container: 'mpegts', audioCodec: 'aac' },
    )).toMatchObject({
      supportsTsOutput: true,
      supportsFmp4Output: true,
      recommendedOutput: 'fmp4',
    })
  })

  it('restricts VP9/AV1 + AAC to fMP4 HLS output only', () => {
    for (const videoCodec of ['vp9', 'av1']) {
      expect(classifyCastCodecs(
        { container: 'fmp4', videoCodec },
        { container: 'mpegts', audioCodec: 'aac' },
      )).toMatchObject({
        supportsTsOutput: false,
        supportsFmp4Output: true,
        recommendedOutput: 'fmp4',
      })
    }
  })

  it('rejects non-AAC audio or missing tracks because bundled FFmpeg has no encoders', () => {
    expect(classifyCastCodecs(
      { container: 'fmp4', videoCodec: 'h264' },
      { container: 'fmp4', audioCodec: 'opus' },
    )).toMatchObject({
      supportsTsOutput: false,
      supportsFmp4Output: false,
      recommendedOutput: null,
      unsupportedReason: 'unsupported-audio-codec',
    })

    expect(classifyCastCodecs(
      { container: 'mpegts', videoCodec: null },
      { container: 'mpegts', audioCodec: 'aac' },
    )).toMatchObject({
      recommendedOutput: null,
      unsupportedReason: 'missing-video',
    })
  })

  it('detects segment container from init/uri', () => {
    expect(segmentContainer({ uri: 'segment_0_000000001.ts' })).toBe('mpegts')
    expect(segmentContainer({ uri: 'segment_0_000000001.m4s', init: 'init_0.mp4' })).toBe('fmp4')
  })
})
