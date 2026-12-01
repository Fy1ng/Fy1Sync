import { describe, expect, it, vi } from 'vitest'
import { resolveBilibili } from './bilibili'
import type { ResolverDeps } from './types'
import { StreamFailureError } from '../networkFailure'

function fixture(current = 150, accept: number[] = [150, 250, 400, 10000]) {
  return { code: 0, data: { live_status: 1, playurl_info: { playurl: {
    g_qn_desc: [{ qn: 150, desc: '高清' }, { qn: 250, desc: '超清' }, { qn: 400, desc: '蓝光' }, { qn: 10000, desc: '原画' }],
    stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [
      { codec_name: 'hevc', current_qn: 250, accept_qn: accept, base_url: '/hevc.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] },
      { codec_name: 'avc', current_qn: current, accept_qn: accept, base_url: '/avc.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com', extra: '?sig=fixture' }] },
    ] }] }],
  } } } }
}

function dependencies(quality?: string, payload: unknown = fixture()): ResolverDeps {
  return { quality, fetchJson: vi.fn(async () => payload), fetchText: vi.fn(async () => { throw new Error('unexpected fetchText') }), proxify: url => url }
}

function hlsFormat(name: string, current: number, accept: number[]) {
  return { format_name: name, codec: [
    { codec_name: 'avc', current_qn: current, accept_qn: accept, base_url: `/${name}.m3u8`,
      url_info: [{ host: 'https://fixture.bilivideo.com', extra: '?sig=fixture' }] },
  ] }
}

function formatsFixture(...formats: ReturnType<typeof hlsFormat>[]) {
  const payload = fixture()
  payload.data.playurl_info.playurl.stream = [{ protocol_name: 'http_hls', format: formats }]
  return payload
}

describe('Bilibili actual upstream quality', () => {
  it('retains the canonical room identity for per-room camera settings', async () => {
    const payload = { ...fixture(), data: { ...fixture().data, room_id: 12345 } }
    const result = await resolveBilibili('live.bilibili.com/6', dependencies(undefined, payload))
    expect(result).toMatchObject({ ok: true, stream: { sourceRoom: '12345', danmakuRoom: 'bilibili:12345' } })
  })

  it('keeps playback available without sending an unconfirmed room to chat', async () => {
    const result = await resolveBilibili('live.bilibili.com/6', dependencies())
    expect(result).toMatchObject({ ok: true, stream: { channel: '6' } })
    expect(result.ok && result.stream).not.toHaveProperty('sourceRoom')
    expect(result.ok && result.stream).not.toHaveProperty('danmakuRoom')
  })

  it('reads fresh main-only cookies for the complete official play-info URL and keeps credentials out of streams', async () => {
    const deps = dependencies('400')
    deps.cookieHeader = vi.fn(async () => 'SESSDATA=fixture-private-session; DedeUserID=42')
    const result = await resolveBilibili('live.bilibili.com/12345', deps)
    const requestUrl = 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=12345&protocol=0%2C1&format=0%2C1%2C2&codec=0%2C1&qn=400&platform=web&ptype=8'
    expect(deps.cookieHeader).toHaveBeenCalledExactlyOnceWith('bilibili', requestUrl)
    expect(deps.fetchJson).toHaveBeenCalledExactlyOnceWith(requestUrl, {
      headers: {
        Referer: 'https://live.bilibili.com/',
        Origin: 'https://live.bilibili.com',
        'User-Agent': expect.stringContaining('Mozilla/5.0'),
        Cookie: 'SESSDATA=fixture-private-session; DedeUserID=42',
      },
    })
    expect(result).toMatchObject({ ok: true, stream: { quality: '150' } })
    expect(result.ok && result.stream.notes?.join(' ')).toContain('请检查哔哩哔哩登录状态或该直播间画质限制')
    expect(result.ok && result.stream.notes?.join(' ')).not.toContain('未登录')
    expect(JSON.stringify(result)).not.toMatch(/SESSDATA|DedeUserID|fixture-private-session|Cookie/)
    expect(deps.fetchText).not.toHaveBeenCalled()
  })

  it.each([undefined, ''] as const)('continues anonymously with web headers when the main cookie capability returns %s', async value => {
    const deps = dependencies()
    if (value !== undefined) deps.cookieHeader = vi.fn(async () => value)
    const result = await resolveBilibili('12345', deps)
    expect(result.ok).toBe(true)
    // Auto-selection (no explicit quality requested) must not emit a false downgrade warning.
    expect(result.ok && result.stream.notes).toEqual([])
    expect(vi.mocked(deps.fetchJson).mock.calls[0]![1]).toEqual({
      headers: {
        Referer: 'https://live.bilibili.com/',
        Origin: 'https://live.bilibili.com',
        'User-Agent': expect.stringContaining('Mozilla/5.0'),
      },
    })
  })

  it('reports only explicit account-not-logged-in code as login-required without exposing upstream diagnostics', async () => {
    const deps = dependencies()
    deps.fetchJson = vi.fn(async () => ({ code: -101, message: 'PRIVATE_COOKIE=private-value' }))
    expect(await resolveBilibili('12345', deps)).toMatchObject({ ok: false, failure: { code: 'login-required', hint: '请登录哔哩哔哩后重试' } })
    expect(JSON.stringify(await resolveBilibili('12345', deps))).not.toContain('private-value')
  })

  it.each([-102, -111, -400, -352, 403, 500])('does not treat non-login API code %s as authentication failure', async code => {
    const deps = dependencies()
    deps.fetchJson = vi.fn(async () => ({ code }))
    expect(await resolveBilibili('12345', deps)).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
  })

  it('sanitizes credential-reader failures and never requests the media CDN with credentials', async () => {
    const deps = dependencies()
    deps.cookieHeader = vi.fn(async () => { throw new Error('SESSDATA=private-value') })
    const result = await resolveBilibili('12345', deps)
    expect(result).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
    expect(JSON.stringify(result)).not.toContain('private-value')
    expect(deps.fetchJson).not.toHaveBeenCalled()
  })

  it('requests the selected qn and reports the actual AVC rendition and advertised options', async () => {
    const deps = dependencies('400')
    const result = await resolveBilibili('12345', deps)
    expect(new URL(vi.mocked(deps.fetchJson).mock.calls[0]![0]).searchParams.get('qn')).toBe('400')
    expect(result).toMatchObject({ ok: true, stream: {
      quality: '150', qualities: [
        { id: '10000', label: '原画', requiresLogin: true },
        { id: '400', label: '蓝光', requiresLogin: true },
        { id: '250', label: '超清', videoCodec: 'hevc' },
        { id: '150', label: '高清' },
      ],
    } })
    expect(result.ok && result.stream.qualities?.[2]).not.toHaveProperty('requiresLogin')
    expect(result.ok && result.stream.qualities?.[3]).not.toHaveProperty('requiresLogin')
    expect(result.ok && result.stream.url).toBe('https://fixture.bilivideo.com/avc.m3u8?sig=fixture')
    expect(result.ok && result.stream.notes?.join(' ')).toContain('所选画质不可用，已切换为高清')
    expect(result.ok && result.stream.notes?.join(' ')).not.toContain('未登录')
  })

  it('uses TS original quality when the preferred fMP4 rendition is capped at super clear', async () => {
    const result = await resolveBilibili('12345', dependencies(undefined, formatsFixture(
      hlsFormat('fmp4', 250, [150, 250]), hlsFormat('ts', 10000, [150, 250, 400, 10000]),
    )))
    expect(result).toMatchObject({ ok: true, stream: {
      url: 'https://fixture.bilivideo.com/ts.m3u8?sig=fixture', quality: '10000',
      qualities: [{ id: '10000', label: '原画' }, { id: '400', label: '蓝光' }, { id: '250', label: '超清' }, { id: '150', label: '高清' }],
    } })
  })

  it('keeps the other HLS formats available after switching to a lower fMP4 quality', async () => {
    const result = await resolveBilibili('12345', dependencies('250', formatsFixture(
      hlsFormat('fmp4', 250, [150, 250]), hlsFormat('ts', 250, [150, 250, 400, 10000]),
    )))
    expect(result).toMatchObject({ ok: true, stream: {
      url: 'https://fixture.bilivideo.com/fmp4.m3u8?sig=fixture', quality: '250',
      qualities: [{ id: '10000', label: '原画' }, { id: '400', label: '蓝光' }, { id: '250', label: '超清' }, { id: '150', label: '高清' }],
    } })
  })

  it('selects the requested lower quality even if another format returns a higher quality', async () => {
    const result = await resolveBilibili('12345', dependencies('150', formatsFixture(
      hlsFormat('fmp4', 250, [150, 250]), hlsFormat('ts', 150, [150, 250, 400, 10000]),
    )))
    expect(result).toMatchObject({ ok: true, stream: { quality: '150', url: 'https://fixture.bilivideo.com/ts.m3u8?sig=fixture' } })
  })

  it('skips an incomplete fMP4 address and uses a valid TS rendition', async () => {
    const incomplete = hlsFormat('fmp4', 10000, [150, 10000])
    incomplete.codec[0]!.url_info = []
    const result = await resolveBilibili('12345', dependencies(undefined, formatsFixture(incomplete, hlsFormat('ts', 10000, [150, 10000]))))
    expect(result).toMatchObject({ ok: true, stream: { quality: '10000', url: 'https://fixture.bilivideo.com/ts.m3u8?sig=fixture' } })
  })

  it('returns an HTTP-FLV stream as progressive (not HLS) when no HLS rendition is available', async () => {
    const payload = formatsFixture({
      format_name: 'flv',
      codec: [{
        codec_name: 'avc', current_qn: 10000, accept_qn: [10000],
        base_url: '/live.flv?', url_info: [{ host: 'https://fixture.bilivideo.com', extra: 'sig=fixture' }],
      }],
    })
    payload.data.playurl_info.playurl.stream[0]!.protocol_name = 'http_stream'
    const result = await resolveBilibili('12345', dependencies(undefined, payload))
    expect(result).toMatchObject({
      ok: true,
      stream: {
        kind: 'progressive',
        inputContainer: 'flv',
        quality: '10000',
        url: 'https://fixture.bilivideo.com/live.flv?sig=fixture',
      },
    })
  })

  it('prefers HTTP-FLV original quality when HLS renditions are capped, and prefers HLS fMP4 or AVC FLV on ties', async () => {
    const flvOrigin = fixture(250, [250, 400, 10000])
    flvOrigin.data.playurl_info.playurl.stream.push({
      protocol_name: 'http_stream',
      format: [{
        format_name: 'flv',
        codec: [{
          codec_name: 'avc', current_qn: 10000, accept_qn: [250, 400, 10000],
          base_url: '/origin.flv', url_info: [{ host: 'https://flv.bilivideo.com', extra: 'expires=1' }],
        }],
      }],
    })
    expect(await resolveBilibili('12345', dependencies('10000', flvOrigin))).toMatchObject({
      ok: true,
      stream: { kind: 'progressive', inputContainer: 'flv', quality: '10000', url: 'https://flv.bilivideo.com/origin.flv?expires=1', notes: [] },
    })

    const hlsTie = fixture(10000, [250, 400, 10000])
    hlsTie.data.playurl_info.playurl.stream.push({
      protocol_name: 'http_stream',
      format: [{
        format_name: 'flv',
        codec: [{
          codec_name: 'avc', current_qn: 10000, accept_qn: [250, 400, 10000],
          base_url: '/origin.flv?', url_info: [{ host: 'https://flv.bilivideo.com', extra: 'expires=1' }],
        }],
      }],
    })
    expect(await resolveBilibili('12345', dependencies('10000', hlsTie))).toMatchObject({
      ok: true,
      stream: { kind: 'hls', inputContainer: 'fmp4', quality: '10000', url: 'https://fixture.bilivideo.com/avc.m3u8?sig=fixture' },
    })

    const avcFlvVsHevcHls = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 10000, desc: '原画' }],
            stream: [
              {
                protocol_name: 'http_hls',
                format: [{
                  format_name: 'fmp4',
                  codec: [
                    { codec_name: 'avc', current_qn: 250, accept_qn: [250, 10000], base_url: '/avc.m3u8', url_info: [{ host: 'https://hls.bilivideo.com' }] },
                    { codec_name: 'hevc', current_qn: 10000, accept_qn: [250, 10000], base_url: '/hevc.m3u8', url_info: [{ host: 'https://hls.bilivideo.com' }] },
                  ],
                }],
              },
              {
                protocol_name: 'http_stream',
                format: [{
                  format_name: 'flv',
                  codec: [{ codec_name: 'avc', current_qn: 10000, accept_qn: [250, 10000], base_url: '/avc.flv', url_info: [{ host: 'https://flv.bilivideo.com', extra: '?sig=1' }] }],
                }],
              },
            ],
          },
        },
      },
    }
    const pickedAvcFlv = await resolveBilibili('12345', dependencies('10000', avcFlvVsHevcHls))
    expect(pickedAvcFlv).toMatchObject({ ok: true, stream: { kind: 'progressive', quality: '10000', url: 'https://flv.bilivideo.com/avc.flv?sig=1' } })
    expect(pickedAvcFlv.ok && pickedAvcFlv.stream.videoCodec).toBeUndefined()
  })

  it('rejects unsupported protocol/format combinations and DRM streams', async () => {
    const invalidFormat = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            stream: [
              {
                protocol_name: 'http_stream',
                format: [{ format_name: 'fmp4', codec: [{ codec_name: 'avc', current_qn: 10000, accept_qn: [10000], base_url: '/bad.mp4', url_info: [{ host: 'https://fixture.bilivideo.com' }] }] }],
              },
              {
                protocol_name: 'http_hls',
                format: [{ format_name: 'fmp4', codec: [{ codec_name: 'avc', drm: true, current_qn: 10000, accept_qn: [10000], base_url: '/drm.m3u8', url_info: [{ host: 'https://fixture.bilivideo.com' }] }] }],
              },
            ],
          },
        },
      },
    }
    expect(await resolveBilibili('12345', dependencies('10000', invalidFormat))).toMatchObject({
      ok: false,
      failure: { code: 'needs-manual-url' },
    })
  })

  it('only marks higher tiers requiresLogin on genuine downgrade, never when requesting a lower tier returns higher qn', async () => {
    const staleDeps = dependencies('10000', fixture(250, [150, 250, 400, 10000]))
    staleDeps.cookieHeader = vi.fn(async () => 'buvid3=anon-id; DedeUserID=42')
    const staleResult = await resolveBilibili('12345', staleDeps)
    expect(staleResult).toMatchObject({
      ok: true,
      stream: {
        quality: '250',
        qualities: [
          { id: '10000', label: '原画', requiresLogin: true },
          { id: '400', label: '蓝光', requiresLogin: true },
          { id: '250', label: '超清' },
          { id: '150', label: '高清' },
        ],
      },
    })

    // Anonymous viewer requests 150 and server returns AVC 250 (current > requested):
    // must NOT falsely mark 400 or 10000 as requiresLogin!
    const returnedHigher = await resolveBilibili('12345', dependencies('150', fixture(250, [150, 250, 400, 10000])))
    expect(returnedHigher).toMatchObject({
      ok: true,
      stream: {
        quality: '250',
        notes: ['所选画质不可用，已切换为超清'],
      },
    })
    expect(returnedHigher.ok && returnedHigher.stream.qualities?.every(item => !item.requiresLogin)).toBe(true)

    // Auto-selection (undefined / 'auto') returning 250 does not emit a false downgrade warning.
    for (const autoQ of [undefined, 'auto'] as const) {
      const autoRes = await resolveBilibili('12345', dependencies(autoQ, fixture(250, [150, 250, 400, 10000])))
      expect(autoRes).toMatchObject({ ok: true, stream: { quality: '250', notes: [] } })
    }
  })

  it.each([undefined, 'auto', 'garbage', '-1', '400&extra=1'])('defaults an unset or invalid selection to original quality: %s', async quality => {
    const deps = dependencies(quality)
    await resolveBilibili('12345', deps)
    expect(new URL(vi.mocked(deps.fetchJson).mock.calls[0]![0]).searchParams.get('qn')).toBe('10000')
  })

  it('does not report a mismatch when the requested qn was returned', async () => {
    const result = await resolveBilibili('12345', dependencies('400', fixture(400)))
    expect(result).toMatchObject({ ok: true, stream: { quality: '400' } })
    expect(result.ok && result.stream.notes?.join(' ')).not.toContain('实际为')
  })

  it('includes returned qualities missing from accept_qn and removes duplicate or invalid options', async () => {
    const result = await resolveBilibili('12345', dependencies('400', fixture(150, [400, 400, -1, Number.NaN])))
    expect(result).toMatchObject({
      ok: true,
      stream: {
        qualities: [
          { id: '400', label: '蓝光', requiresLogin: true },
          { id: '250', label: '超清', videoCodec: 'hevc' },
          { id: '150', label: '高清' },
        ],
      },
    })
  })

  it('retains structured network errors without flattening them into resolve failures', async () => {
    const deps = dependencies('400')
    const error = new StreamFailureError({ stage: 'connect', code: 'tls-certificate', message: '服务器证书校验失败.' })
    deps.fetchJson = async () => { throw error }
    await expect(resolveBilibili('12345', deps)).rejects.toBe(error)
  })

  it('supports HEVC-only 4K/Dolby renditions, rotates CDN lines by lineAttempt, and avoids false login flags on lower quality', async () => {
    const hevcOnly = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 10000, desc: '原画' }, { qn: 20000, desc: '4K' }],
            stream: [{
              protocol_name: 'http_hls',
              format: [{
                format_name: 'fmp4',
                codec: [{
                  codec_name: 'hevc',
                  current_qn: 20000,
                  accept_qn: [10000, 20000],
                  base_url: '/4k.m3u8',
                  url_info: [
                    { host: 'https://cdn-a.bilivideo.com', extra: '?line=0' },
                    { host: 'https://cdn-b.bilivideo.com', extra: '?line=1' },
                  ],
                }],
              }],
            }],
          },
        },
      },
    }
    const deps = dependencies('20000', hevcOnly)
    deps.lineAttempt = 1
    const result = await resolveBilibili('12345', deps)
    expect(result).toMatchObject({
      ok: true,
      stream: {
        url: 'https://cdn-b.bilivideo.com/4k.m3u8?line=1',
        quality: '20000',
        videoCodec: 'hevc',
        qualities: [
          { id: '20000', label: '4K', videoCodec: 'hevc' },
          { id: '10000', label: '原画', videoCodec: 'hevc' },
        ],
      },
    })
    const lower = await resolveBilibili('12345', dependencies('150', fixture(150, [80, 150, 250, 400])))
    expect(lower.ok && lower.stream.qualities?.every(item => !item.requiresLogin)).toBe(true)
  })

  it('prefers AAC over Dolby E-AC-3 and fMP4 over FLV+E-AC-3, marks audioCodec, and honors disableDolby', async () => {
    const dolbyMix = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 10000, desc: '原画' }, { qn: 30000, desc: '杜比' }],
            stream: [
              {
                protocol_name: 'http_stream',
                format: [{
                  format_name: 'flv',
                  codec: [
                    { codec_name: 'hevc', current_qn: 30000, accept_qn: [250, 10000, 30000], dolby_type: 1, hdr_type: 1, base_url: '/dolby.flv', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                  ],
                }],
              },
              {
                protocol_name: 'http_hls',
                format: [{
                  format_name: 'fmp4',
                  codec: [
                    { codec_name: 'hevc', current_qn: 30000, accept_qn: [250, 10000, 30000], dolby_type: 1, hdr_type: 1, base_url: '/dolby.m3u8?', url_info: [{ host: 'https://cdn.bilivideo.com', extra: 'sig=1' }] },
                  ],
                }],
              },
            ],
          },
        },
      },
    }
    const deps = dependencies('30000', dolbyMix)
    const dolbyRes = await resolveBilibili('12345', deps)
    expect(new URL(vi.mocked(deps.fetchJson).mock.calls[0]![0]).searchParams.get('dolby')).toBe('5')
    // Must pick fMP4 over FLV+E-AC-3 and mark audioCodec: 'eac3'.
    expect(dolbyRes).toMatchObject({
      ok: true,
      stream: {
        quality: '30000',
        videoCodec: 'hevc',
        audioCodec: 'eac3',
        inputContainer: 'fmp4',
        url: 'https://cdn.bilivideo.com/dolby.m3u8?sig=1',
      },
    })

    // When both AAC and Dolby E-AC-3 deliver 30000, prefer compatible AAC over E-AC-3.
    const withAac = structuredClone(dolbyMix)
    withAac.data.playurl_info.playurl.stream[1]!.format[0]!.codec.push({
      codec_name: 'hevc', current_qn: 30000, accept_qn: [250, 10000, 30000], dolby_type: 0, hdr_type: 1,
      base_url: '/aac-hdr.m3u8?', url_info: [{ host: 'https://cdn.bilivideo.com', extra: 'sig=2' }],
    })
    const aacRes = await resolveBilibili('12345', dependencies('30000', withAac))
    expect(aacRes).toMatchObject({ ok: true, stream: { quality: '30000', videoCodec: 'hevc', url: 'https://cdn.bilivideo.com/aac-hdr.m3u8?sig=2' } })
    expect(aacRes.ok && aacRes.stream.audioCodec).toBeUndefined()

    // disableDolby omits dolby=5 and excludes dolby_type > 0 renditions.
    const noDolbyDeps = dependencies('30000', withAac)
    noDolbyDeps.disableDolby = true
    const noDolbyRes = await resolveBilibili('12345', noDolbyDeps)
    expect(new URL(vi.mocked(noDolbyDeps.fetchJson).mock.calls[0]![0]).searchParams.get('dolby')).toBeNull()
    expect(noDolbyRes).toMatchObject({ ok: true, stream: { url: 'https://cdn.bilivideo.com/aac-hdr.m3u8?sig=2' } })
  })

  it('never marks a delivered HEVC tier as requiresLogin and populates audioCodec on unselected E-AC-3 tiers', async () => {
    const payload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [
              { qn: 10000, desc: '原画' },
              { qn: 401, desc: '蓝光(杜比)' },
              { qn: 400, desc: '蓝光' },
              { qn: 250, desc: '超清' },
            ],
            stream: [{
              protocol_name: 'http_hls',
              format: [{
                format_name: 'fmp4',
                codec: [
                  { codec_name: 'hevc', current_qn: 400, accept_qn: [250, 400, 10000], base_url: '/400-hevc.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                  { codec_name: 'avc', current_qn: 250, accept_qn: [250, 400, 10000], base_url: '/250-avc.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                  { codec_name: 'avc', current_qn: 401, accept_qn: [401], dolby_type: 1, base_url: '/401-dolby.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                ],
              }],
            }],
          },
        },
      },
    }
    const result = await resolveBilibili('12345', dependencies(undefined, payload))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // AVC 250 wins sorting over HEVC 400 and Dolby 401 on anonymous auto load.
    expect(result.stream.quality).toBe('250')
    const q10000 = result.stream.qualities?.find(q => q.id === '10000')
    const q401 = result.stream.qualities?.find(q => q.id === '401')
    const q400 = result.stream.qualities?.find(q => q.id === '400')
    const q250 = result.stream.qualities?.find(q => q.id === '250')
    expect(q10000?.requiresLogin).toBe(true)
    // Both 400 (HEVC) and 401 (Dolby) have playable URLs delivered in the response -> NOT requiresLogin!
    expect(q400?.requiresLogin).toBeUndefined()
    expect(q400?.videoCodec).toBe('hevc')
    expect(q401?.requiresLogin).toBeUndefined()
    expect(q401?.audioCodec).toBe('eac3')
    expect(q250?.requiresLogin).toBeUndefined()
    expect(q250?.audioCodec).toBeUndefined()
  })

  it('includes non-selected delivered current_qn omitted from accept_qn and never mislabels an AAC-delivered tier as eac3', async () => {
    const payload = {
      code: 0,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            g_qn_desc: [
              { qn: 400, desc: '蓝光' },
              { qn: 250, desc: '超清' },
              { qn: 150, desc: '高清' },
            ],
            stream: [{
              protocol_name: 'http_hls',
              format: [{
                format_name: 'fmp4',
                codec: [
                  // Non-selected HEVC delivers 400 even though 400 is missing from every accept_qn.
                  { codec_name: 'hevc', current_qn: 400, accept_qn: [250], base_url: '/400-hevc.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                  // Selected AVC delivers AAC 150 even though 150 is omitted from its accept_qn...
                  { codec_name: 'avc', current_qn: 150, accept_qn: [250], base_url: '/150-aac.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                  // ...while a Dolby E-AC-3 rendition advertises 150 in accept_qn.
                  { codec_name: 'avc', current_qn: 250, accept_qn: [150, 250], dolby_type: 1, base_url: '/250-dolby.m3u8', url_info: [{ host: 'https://cdn.bilivideo.com' }] },
                ],
              }],
            }],
          },
        },
      },
    }
    const result = await resolveBilibili('12345', dependencies('150', payload))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream.quality).toBe('150')
    expect(result.stream.audioCodec).toBeUndefined()
    const ids = result.stream.qualities?.map(q => q.id)
    expect(ids).toEqual(['400', '250', '150'])
    expect(result.stream.qualities?.find(q => q.id === '400')).toMatchObject({ id: '400', videoCodec: 'hevc' })
    expect(result.stream.qualities?.find(q => q.id === '150')?.audioCodec).toBeUndefined()
  })
})
