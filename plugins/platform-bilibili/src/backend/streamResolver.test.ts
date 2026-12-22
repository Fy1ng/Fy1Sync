import { describe, expect, it, vi } from 'vitest'
import type { PluginBackendContext, PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { BilibiliStreamResolver, isBilibiliPcdnUrl } from './streamResolver'

function makePlayInfo(overrides: Record<string, unknown> = {}) {
  return {
    code: 0,
    message: '0',
    data: {
      room_id: 7777,
      short_id: 77,
      uid: 123456,
      live_status: 1,
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 150, desc: '高清' },
            { qn: 400, desc: '蓝光' },
            { qn: 10000, desc: '原画' },
            { qn: 20000, desc: '4K' },
            { qn: 30000, desc: '杜比' },
          ],
          stream: [
            {
              protocol_name: 'http_stream',
              format: [
                {
                  format_name: 'flv',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 10000,
                      accept_qn: [150, 400, 10000],
                      base_url: '/live-bvc/flv7777.flv',
                      url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: 'expires=999' }],
                    },
                  ],
                },
              ],
            },
            {
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'ts',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 10000,
                      accept_qn: [150, 400, 10000],
                      base_url: '/live-bvc/ts7777.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: 'expires=999' }],
                    },
                  ],
                },
                {
                  format_name: 'fmp4',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 10000,
                      accept_qn: [150, 400, 10000],
                      base_url: '/live-bvc/fmp47777.m3u8',
                      url_info: [
                        { host: 'https://cn-sh-ct-01-01.bilivideo.com', extra: 'os=mcdn&expires=999' },
                        { host: 'https://d1--cn-gotcha01.bilivideo.com', extra: 'expires=999' },
                        { host: 'https://d1--cn-gotcha02.bilivideo.com', extra: 'expires=999' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      ...overrides,
    },
  }
}

function makeMockCtx(
  handler: (req: PluginNetRequest) => Promise<PluginNetResponse> | PluginNetResponse,
  cookie: string | null = 'SESSDATA=valid-sess; DedeUserID=999',
): Pick<PluginBackendContext, 'net' | 'auth'> {
  return {
    net: {
      request: vi.fn(async (req: PluginNetRequest) => handler(req)),
    },
    auth: {
      getStatus: vi.fn(async () => ({
        platform: 'bilibili',
        loggedIn: Boolean(cookie),
        busy: false,
        revision: '1',
      })),
      getCookieHeader: vi.fn(async () => cookie),
      getAuthorization: vi.fn(async () => null),
      getPlatformCredentials: vi.fn(async () => null),
    },
  }
}

function jsonResp(url: string, body: unknown, status = 200, extra: Partial<PluginNetResponse> = {}): PluginNetResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(body),
    dispatched: true,
    ...extra,
  }
}

describe('BilibiliStreamResolver', () => {
  it('prefers HLS fMP4 over TS/FLV, orders official CDNs before PCDN, rotates via lineAttempt, and attaches anchor name', async () => {
    const requests: PluginNetRequest[] = []
    const ctx = makeMockCtx(req => {
      requests.push(req)
      if (req.url.includes('getRoomPlayInfo')) {
        return jsonResp(req.url, makePlayInfo(), 200, { mediaScopeId: 'scope-1' })
      }
      if (req.url.includes('Master/info')) {
        return jsonResp(req.url, { code: 0, data: { info: { uname: '测试UP主' } } })
      }
      throw new Error(`unexpected ${req.url}`)
    })
    const resolver = new BilibiliStreamResolver(ctx)

    const res0 = await resolver.resolve({ input: 'https://live.bilibili.com/7777', platform: 'bilibili' })
    expect(res0.ok).toBe(true)
    if (!res0.ok) return
    expect(res0.stream.url).toBe('https://d1--cn-gotcha01.bilivideo.com/live-bvc/fmp47777.m3u8?expires=999')
    expect(res0.stream.kind).toBe('hls')
    expect(res0.stream.inputContainer).toBe('fmp4')
    expect(res0.stream.cdnLineCount).toBe(3)
    expect(res0.stream.streamerName).toBe('测试UP主')
    expect(res0.stream.label).toBe('哔哩哔哩 测试UP主')
    expect(res0.stream.displayRoom).toBe('77')
    expect(res0.stream.sourceRoom).toBe('7777')
    expect(res0.stream.danmakuRoom).toBe('bilibili:7777')
    expect(res0.stream.mediaScopeId).toBe('scope-1')
    expect(res0.stream.headers).toMatchObject({ Referer: 'https://live.bilibili.com/' })
    expect(requests[0]?.authPlatform).toBe('bilibili')

    // lineAttempt rotates official #1 -> official #2 -> PCDN #3
    const res1 = await resolver.resolve({ input: '7777', platform: 'bilibili', lineAttempt: 1 })
    expect(res1.ok && res1.stream.url).toBe('https://d1--cn-gotcha02.bilivideo.com/live-bvc/fmp47777.m3u8?expires=999')
    const res2 = await resolver.resolve({ input: '7777', platform: 'bilibili', lineAttempt: 2 })
    expect(res2.ok && res2.stream.url).toBe('https://cn-sh-ct-01-01.bilivideo.com/live-bvc/fmp47777.m3u8?os=mcdn&expires=999')
    expect(isBilibiliPcdnUrl('https://cn-sh-ct-01-01.bilivideo.com/live-bvc/fmp47777.m3u8?os=mcdn')).toBe(true)
    expect(isBilibiliPcdnUrl('https://d1--cn-gotcha01.bilivideo.com/live-bvc/fmp47777.m3u8')).toBe(false)
  })

  it('handles HEVC, Dolby E-AC-3, HDR, excludeFormats, requiredVideoCodec, preferredVideoCodec, requiredAudioCodec, and maxQuality', async () => {
    const playInfo = makePlayInfo({
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 400, desc: '蓝光' },
            { qn: 10000, desc: '原画' },
            { qn: 30000, desc: '杜比' },
          ],
          stream: [
            {
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'fmp4',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 400,
                      accept_qn: [400],
                      base_url: '/avc-400.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                    },
                    {
                      codec_name: 'hevc',
                      current_qn: 10000,
                      accept_qn: [400, 10000],
                      hdr_type: 1,
                      hdr_qn: 10000,
                      base_url: '/hevc-hdr-10000.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                    },
                    {
                      codec_name: 'hevc',
                      current_qn: 30000,
                      accept_qn: [30000],
                      dolby_type: 1,
                      base_url: '/hevc-dolby-30000.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                    },
                  ],
                },
                {
                  format_name: 'ts',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 400,
                      accept_qn: [400],
                      base_url: '/ts-avc-400.m3u8',
                      url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    })

    const requestedUrls: string[] = []
    const ctx = makeMockCtx(req => {
      requestedUrls.push(req.url)
      if (req.url.includes('getRoomPlayInfo')) return jsonResp(req.url, playInfo)
      return jsonResp(req.url, { code: 0, data: {} })
    })
    const resolver = new BilibiliStreamResolver(ctx)

    // Default qn=10000 picks HEVC HDR 10000 and marks 30000 as eac3 + 10000 as hevc+hdr
    const res = await resolver.resolve({ input: '7777', platform: 'bilibili' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.stream.videoCodec).toBe('hevc')
    expect(res.stream.quality).toBe('10000')
    expect(res.stream.qualities).toEqual([
      { id: '30000', label: '杜比', videoCodec: 'hevc', audioCodec: 'eac3' },
      { id: '10000', label: '原画', videoCodec: 'hevc', hdr: true },
      { id: '400', label: '蓝光' },
    ])

    // Explicit qn=30000 with Dolby enabled sends dolby=5 and picks eac3
    const dolby = await resolver.resolve({ input: '7777', platform: 'bilibili', quality: '30000', requiredAudioCodec: 'eac3' })
    expect(dolby.ok && dolby.stream.audioCodec).toBe('eac3')
    expect(requestedUrls.some(u => u.includes('qn=30000') && u.includes('dolby=5'))).toBe(true)

    // disableDolby skips dolby=5 and excludes eac3 candidates
    const noDolby = await resolver.resolve({
      input: '7777',
      platform: 'bilibili',
      quality: '30000',
      disableDolby: true,
      requiredAudioCodec: 'eac3',
    })
    expect(noDolby.ok).toBe(false)
    if (!noDolby.ok) expect(noDolby.failure.code).toBe('needs-manual-url')

    // excludeFormats + maxQuality + requiredVideoCodec
    const filtered = await resolver.resolve({
      input: '7777',
      platform: 'bilibili',
      excludeFormats: ['fmp4'],
      requiredVideoCodec: 'avc',
      maxQuality: 400,
    })
    expect(filtered.ok).toBe(true)
    if (filtered.ok) {
      expect(filtered.stream.inputContainer).toBe('ts')
      expect(filtered.stream.url).toContain('/ts-avc-400.m3u8')
    }
  })

  it('supports compactStream fallback to 10000, preferHighestQuality upgrade, and anonymous requiresLogin marking', async () => {
    const qnsRequested: string[] = []
    const ctx = makeMockCtx(req => {
      if (req.url.includes('Master/info')) return jsonResp(req.url, { code: 0, data: {} })
      const qn = new URL(req.url).searchParams.get('qn') ?? ''
      qnsRequested.push(qn)
      if (qn === '150') {
        return jsonResp(req.url, makePlayInfo({ playurl_info: { playurl: { stream: [] } } }))
      }
      if (qn === '20000') {
        return jsonResp(req.url, makePlayInfo({
          playurl_info: {
            playurl: {
              stream: [
                {
                  protocol_name: 'http_hls',
                  format: [
                    {
                      format_name: 'fmp4',
                      codec: [
                        {
                          codec_name: 'avc',
                          current_qn: 20000,
                          accept_qn: [10000, 20000],
                          base_url: '/4k.m3u8',
                          url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        }))
      }
      return jsonResp(req.url, makePlayInfo({
        playurl_info: {
          playurl: {
            stream: [
              {
                protocol_name: 'http_hls',
                format: [
                  {
                    format_name: 'fmp4',
                    codec: [
                      {
                        codec_name: 'avc',
                        current_qn: 10000,
                        accept_qn: [400, 10000, 20000],
                        base_url: '/1080p.m3u8',
                        url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      }))
    })

    const resolver = new BilibiliStreamResolver(ctx)
    // compactStream tries 150 first, falls back to 10000
    const compact = await resolver.resolve({ input: '7777', platform: 'bilibili', compactStream: true })
    expect(compact.ok && compact.stream.quality).toBe('10000')
    expect(qnsRequested).toEqual(['150', '10000'])

    // preferHighestQuality upgrades 10000 -> 20000
    qnsRequested.length = 0
    const highest = await resolver.resolve({ input: '7777', platform: 'bilibili', preferHighestQuality: true })
    expect(highest.ok && highest.stream.quality).toBe('20000')
    expect(highest.ok && highest.stream.url).toContain('/4k.m3u8')
    expect(qnsRequested).toEqual(['10000', '20000'])

    // Anonymous server downgrade marks undelivered higher tiers requiresLogin: true
    const anonCtx = makeMockCtx(req => {
      if (req.url.includes('Master/info')) return jsonResp(req.url, { code: 0, data: {} })
      return jsonResp(req.url, makePlayInfo({
        playurl_info: {
          playurl: {
            stream: [
              {
                protocol_name: 'http_hls',
                format: [
                  {
                    format_name: 'fmp4',
                    codec: [
                      {
                        codec_name: 'avc',
                        current_qn: 250,
                        accept_qn: [250, 10000],
                        base_url: '/sd.m3u8',
                        url_info: [{ host: 'https://d1--cn-gotcha01.bilivideo.com', extra: '' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      }))
    }, null)
    const anonRes = await new BilibiliStreamResolver(anonCtx).resolve({
      input: '7777',
      platform: 'bilibili',
      preferHighestQuality: true,
    })
    expect(anonRes.ok).toBe(true)
    if (anonRes.ok) {
      expect(anonRes.stream.quality).toBe('250')
      expect(anonRes.stream.qualities?.find(q => q.id === '10000')?.requiresLogin).toBe(true)
      expect(anonRes.stream.qualities?.find(q => q.id === '250')?.requiresLogin).toBeUndefined()
    }
  })

  it('returns structured failures for invalid URL, -101 login-required, room-not-found, not-live, HTTP error, and rejects local hosts', async () => {
    let responseBody: unknown = { code: -101, message: '账号未登录' }
    let status = 200
    const ctx = makeMockCtx(req => jsonResp(req.url, responseBody, status))
    const resolver = new BilibiliStreamResolver(ctx)

    const bad = await resolver.resolve({ input: 'https://example.com/not-bili', platform: 'bilibili' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.failure.code).toBe('unsupported-url')

    const login = await resolver.resolve({ input: '7777', platform: 'bilibili' })
    expect(login.ok).toBe(false)
    if (!login.ok) expect(login.failure.code).toBe('login-required')

    responseBody = { code: 19002000, message: '房间不存在' }
    const missing = await resolver.resolve({ input: '7777', platform: 'bilibili' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.failure.code).toBe('room-not-found')

    responseBody = makePlayInfo({ live_status: 0 })
    const offline = await resolver.resolve({ input: '7777', platform: 'bilibili' })
    expect(offline.ok).toBe(false)
    if (!offline.ok) expect(offline.failure.code).toBe('not-live')

    // Local/SSRF media host must be rejected
    responseBody = makePlayInfo({
      playurl_info: {
        playurl: {
          stream: [
            {
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'fmp4',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 10000,
                      base_url: '/evil.m3u8',
                      url_info: [{ host: 'http://127.0.0.1:8080', extra: '' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    })
    const ssrf = await resolver.resolve({ input: '7777', platform: 'bilibili' })
    expect(ssrf.ok).toBe(false)
    if (!ssrf.ok) expect(ssrf.failure.code).toBe('needs-manual-url')

    status = 502
    responseBody = { code: 0 }
    const httpErr = await resolver.resolve({ input: '7777', platform: 'bilibili' })
    expect(httpErr.ok).toBe(false)
    if (!httpErr.ok) {
      expect(httpErr.failure.code).toBe('upstream-error')
      expect(httpErr.failure.status).toBe(502)
    }
  })
})
