import { describe, expect, it, vi } from 'vitest'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import { parseDouyinPage, parseDouyinWebResponse } from './pageParser'
import { resolveDouyinRoom, resolveDouyinStream, type DouyinStreamResolverDeps } from './streamResolver'

function makeSyntheticRoom() {
  return {
    id_str: '9000000000000000001',
    status: 2,
    title: '合成测试直播',
    create_time: 1_794_380_000,
    owner: {
      id_str: '9000000000000000009',
      nickname: '测试主播',
      avatar_thumb: { url_list: ['https://p3-webcast.douyinpic.com/avatar.jpeg'] },
    },
    stream_url: {
      flv_pull_url: {
        FULL_HD1: 'https://pull-flv-l11.douyincdn.com/stage/fixture-high.flv',
        SD1: 'https://pull-flv-l11.douyincdn.com/stage/fixture-low.flv',
      },
      hls_pull_url_map: {
        FULL_HD1: 'https://pull-hls-l11.douyincdn.com/stage/fixture-high.m3u8',
        SD1: 'https://pull-hls-l11.douyincdn.com/stage/fixture-low.m3u8',
      },
      live_core_sdk_data: {
        pull_data: {
          options: {
            qualities: [
              { sdk_key: 'origin', name: '原画', level: 4, resolution: '1920x1080', frame_rate: 60 },
              { sdk_key: 'sd', name: '高清', level: 2, resolution: '1280x720', frame_rate: 30 },
            ],
          },
          stream_data: JSON.stringify({
            data: {
              origin: {
                main: {
                  flv: 'https://pull-flv-l11.douyincdn.com/stage/fixture-high.flv',
                  hls: 'https://pull-hls-l11.douyincdn.com/stage/fixture-high.m3u8',
                  sdk_params: JSON.stringify({ VCodec: 'h264' }),
                },
              },
              sd: {
                main: {
                  flv: 'https://pull-flv-l11.douyincdn.com/stage/fixture-low.flv',
                  hls: 'https://pull-hls-l11.douyincdn.com/stage/fixture-low.m3u8',
                  sdk_params: JSON.stringify({ VCodec: 'h264' }),
                },
              },
            },
          }),
        },
      },
    },
  }
}

function makeSyntheticPage(
  room: Record<string, unknown> = makeSyntheticRoom(),
  webRoom = '100',
  h264Stream?: Record<string, unknown>,
): string {
  const state = {
    roomStore: { roomInfo: { web_rid: webRoom, roomId: room.id_str ?? '9000000000000000001', room } },
    ...(h264Stream ? { cameraStore: { cameraInfo: { h264Stream } } } : {}),
  }
  const flight = `0:["$","div",null,${JSON.stringify({ state })}]\n`
  return `<script>self.__pace_f.push(${JSON.stringify([1, flight])});</script>`
}

function makeSyntheticReflow(webRid?: string): string {
  const state = {
    idStr: '9000000000000000001',
    status: 4,
    title: '历史分享场次',
    owner: { ...(webRid ? { webRid } : {}), nickname: '分享主播' },
    streamUrl: { flvPullUrl: { FULL_HD1: 'https://media.douyincdn.com/expired.flv' } },
  }
  return `<script>self.__rsc_f.push(${JSON.stringify([1, JSON.stringify(state)])});</script>`
}

function makeNetDeps(
  handler: (req: PluginNetRequest) => Promise<Partial<PluginNetResponse>> | Partial<PluginNetResponse>,
  cookieHeader?: (platform: string, url: string) => Promise<string | null>,
): DouyinStreamResolverDeps & { requests: PluginNetRequest[] } {
  const requests: PluginNetRequest[] = []
  return {
    requests,
    net: {
      request: vi.fn(async (req: PluginNetRequest): Promise<PluginNetResponse> => {
        requests.push(req)
        const partial = await handler(req)
        return {
          status: 200,
          ok: true,
          url: req.url,
          headers: {},
          bodyText: '',
          dispatched: true,
          ...partial,
        }
      }),
    },
    ...(cookieHeader ? { auth: { getCookieHeader: vi.fn(cookieHeader) } } : {}),
  }
}

describe('Douyin page & web-API parser', () => {
  it('reads 64-bit room IDs losslessly from RSC and ignores mismatched webRoom', () => {
    expect(parseDouyinPage(makeSyntheticPage(), '100')).toMatchObject({
      webRoom: '100',
      roomId: '9000000000000000001',
      status: 2,
      nickname: '测试主播',
    })
    expect(parseDouyinPage(makeSyntheticPage(), '200')).toBeNull()
    expect(parseDouyinWebResponse({ status_code: 0, data: { data: [makeSyntheticRoom()] } }, '100'))
      .toMatchObject({ roomId: '9000000000000000001', webRoom: '100' })
  })

  it('resolves RSC T text references across chunk boundaries using UTF-8 byte lengths', () => {
    const flight = '1:T6,原画2:{"web_rid":"100","roomId":"9000000000000000001","room":{"status":2,"title":"$1"}}\n'
      + '0:["$","div",null,{"state":{"roomStore":{"roomInfo":"$2"}}}]\n'
    const chunks = [flight.slice(0, 9), flight.slice(9, 40), flight.slice(40)]
    const html = chunks.map(chunk => `<script>self.__pace_f.push(${JSON.stringify([1, chunk])});</script>`).join('')
    expect(parseDouyinPage(html, '100')).toMatchObject({ status: 2, title: '原画', roomId: '9000000000000000001' })
  })

  it('rejects JS execution, cyclic references, legacy oversized payloads, and supports RENDER_DATA', () => {
    expect(parseDouyinPage('<script>self.__pace_f.push((globalThis.__evil=1,[1,"0:{}\\n"]))</script>')).toBeNull()
    expect(Reflect.get(globalThis, '__evil')).toBeUndefined()
    expect(parseDouyinPage(`<script>self.__pace_f.push(${JSON.stringify([1, '0:{"state":"$1"}\n1:"$0"\n'])})</script>`)).toBeNull()
    expect(parseDouyinPage(' '.repeat(2 * 1_048_576 + 1))).toBeNull()
    const legacy = { state: { roomStore: { roomInfo: { web_rid: '100', room: makeSyntheticRoom() } } } }
    expect(parseDouyinPage(`<script id="RENDER_DATA">${encodeURIComponent(JSON.stringify(legacy))}</script>`))
      .toMatchObject({ status: 2, roomId: '9000000000000000001' })
  })
})

describe('Douyin stream resolver', () => {
  it('resolves stream with networkPurpose=media, mediaScopeId, danmakuRoom, and never puts cookies in playback headers', async () => {
    const deps = makeNetDeps(
      () => ({ bodyText: makeSyntheticPage(), mediaScopeId: 'scope-douyin-1' }),
      async (_p, url) => (url === 'https://live.douyin.com/100' ? 'sessionid=SECRET_COOKIE' : null),
    )
    const res = await resolveDouyinStream({ input: 'https://live.douyin.com/100', platform: 'douyin' }, deps)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.stream).toMatchObject({
      platform: 'douyin',
      channel: '100',
      sourceRoom: '9000000000000000001',
      displayRoom: '100',
      danmakuRoom: 'douyin:100',
      quality: 'origin',
      kind: 'progressive',
      cdnLineCount: 2,
      mediaScopeId: 'scope-douyin-1',
      mediaIsChild: true,
    })
    expect(deps.requests[0]).toMatchObject({
      url: 'https://live.douyin.com/100',
      platform: 'douyin',
      networkPurpose: 'media',
    })
    expect(deps.requests[0]?.headers?.Cookie).toBe('sessionid=SECRET_COOKIE')
    expect(JSON.stringify(res.stream)).not.toContain('SECRET_COOKIE')
    expect(res.stream.headers).not.toHaveProperty('Cookie')
  })

  it('follows v.douyin.com share caption -> reflow -> current webRoom without sending user cookies to share/reflow', async () => {
    const cookieSpy = vi.fn(async (_p: string, url: string) => `sessionid=SCOPED_FOR_${url}`)
    const deps = makeNetDeps((req) => {
      if (req.url.includes('v.douyin.com')) {
        return {
          url: 'https://webcast.amemv.com/douyin/webcast/reflow/9000000000000000001',
          bodyText: makeSyntheticReflow('100'),
          mediaScopeId: 'scope-share',
        }
      }
      return {
        url: 'https://live.douyin.com/100',
        bodyText: makeSyntheticPage(),
        mediaScopeId: 'scope-live-100',
      }
    }, cookieSpy)

    const res = await resolveDouyinStream(
      { input: '正在直播 https://v.douyin.com/NKM8SvW_MGA/ 快来！', platform: 'douyin' },
      deps,
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.stream).toMatchObject({
      channel: '100',
      danmakuRoom: 'douyin:100',
      mediaScopeId: 'scope-live-100',
    })
    // Share request MUST NOT receive user cookies; only the resolved live.douyin.com/100 page may.
    expect(deps.requests[0]?.url).toBe('https://v.douyin.com/NKM8SvW_MGA/')
    expect(deps.requests[0]?.headers?.Cookie).toBeUndefined()
    expect(deps.requests[1]?.url).toBe('https://live.douyin.com/100')
    expect(deps.requests[1]?.headers?.Cookie).toBe('sessionid=SCOPED_FOR_https://live.douyin.com/100')
    expect(cookieSpy).toHaveBeenCalledTimes(1)
  })

  it('uses anonymous ttwid fallback for web/enter API when page lacks SSR room data', async () => {
    const deps = makeNetDeps((req) => {
      if (req.url === 'https://live.douyin.com/100') {
        return { bodyText: '<html></html>', mediaScopeId: 'scope-page' }
      }
      if (req.url === 'https://ttwid.bytedance.com/ttwid/union/register/') {
        expect(req.method).toBe('POST')
        expect(req.headers?.Cookie).toBeUndefined()
        return { setCookies: ['ttwid=ANON_TOKEN_123; Path=/; Secure'], bodyText: '{}' }
      }
      if (req.url.startsWith('https://live.douyin.com/webcast/room/web/enter/')) {
        expect(req.headers?.Cookie).toBe('ttwid=ANON_TOKEN_123')
        return {
          bodyText: JSON.stringify({ status_code: 0, data: { data: [makeSyntheticRoom()] } }),
          mediaScopeId: 'scope-api',
        }
      }
      throw new Error(`Unexpected URL: ${req.url}`)
    })

    const res = await resolveDouyinStream({ input: '100', platform: 'douyin' }, deps)
    expect(res.ok).toBe(true)
    expect(JSON.stringify(res)).not.toContain('ANON_TOKEN_123')
  })

  it('ranks qualities for preferHighestQuality, compactStream, explicit quality, and rotates FLV/HLS via lineAttempt', async () => {
    const room = makeSyntheticRoom()
    const parsed = JSON.parse(room.stream_url.live_core_sdk_data.pull_data.stream_data)
    room.stream_url.live_core_sdk_data.pull_data.options.qualities = [
      { sdk_key: 'uhd', name: '4K', level: 5, resolution: '3840x2160', frame_rate: 60 },
      { sdk_key: 'origin', name: '原画', level: 4, resolution: '1920x1080', frame_rate: 60 },
      { sdk_key: 'sd', name: '标清', level: 2, resolution: '1280x720', frame_rate: 30 },
    ]
    parsed.data.uhd = {
      main: {
        flv: 'https://pull-flv-l11.douyincdn.com/stage/fixture-4k.flv',
        hls: 'https://pull-hls-l11.douyincdn.com/stage/fixture-4k.m3u8',
        sdk_params: JSON.stringify({ VCodec: 'h264' }),
      },
    }
    room.stream_url.live_core_sdk_data.pull_data.stream_data = JSON.stringify(parsed)
    const html = makeSyntheticPage(room)
    const deps = makeNetDeps(() => ({ bodyText: html }))

    expect(await resolveDouyinStream({ input: '100', platform: 'douyin', preferHighestQuality: true }, deps))
      .toMatchObject({ ok: true, stream: { quality: 'uhd', kind: 'progressive' } })
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin', preferHighestQuality: false }, deps))
      .toMatchObject({ ok: true, stream: { quality: 'origin' } })
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin', compactStream: true }, deps))
      .toMatchObject({ ok: true, stream: { quality: 'sd' } })
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin', quality: 'origin', lineAttempt: 1 }, deps))
      .toMatchObject({ ok: true, stream: { quality: 'origin', kind: 'hls', cdnLineCount: 2 } })
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin', quality: 'nonexistent' }, deps))
      .toMatchObject({ ok: false, failure: { code: 'unsupported-url', reason: 'quality-unavailable' } })
  })

  it('rejects HEVC, audio-only, preview, and loopback media URLs and maps HTTP/status failures cleanly', async () => {
    const offlineRoom = { ...makeSyntheticRoom(), status: 4 }
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin' }, makeNetDeps(() => ({ bodyText: makeSyntheticPage(offlineRoom) }))))
      .toMatchObject({ ok: false, failure: { code: 'not-live' } })

    const hevcRoom = makeSyntheticRoom()
    hevcRoom.stream_url.live_core_sdk_data.pull_data.stream_data = JSON.stringify({
      data: {
        origin: { main: { flv: 'https://pull-flv-l11.douyincdn.com/stage/hevc.flv', sdk_params: '{"VCodec":"h265"}' } },
        ao: { main: { flv: 'https://pull-flv-l11.douyincdn.com/stage/audio.flv' } },
        local: { main: { flv: 'http://127.0.0.1:8080/live.flv' } },
      },
    })
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin' }, makeNetDeps(() => ({ bodyText: makeSyntheticPage(hevcRoom) }))))
      .toMatchObject({ ok: false, failure: { code: 'needs-manual-url' } })

    expect(await resolveDouyinStream({ input: '100', platform: 'douyin' }, makeNetDeps(() => ({ ok: false, status: 404 }))))
      .toMatchObject({ ok: false, failure: { code: 'room-not-found' } })
    expect(await resolveDouyinStream(
      { input: '100', platform: 'douyin' },
      makeNetDeps(() => ({ ok: false, status: 401 }), async () => 'sessionid=EXPIRED'),
    )).toMatchObject({ ok: false, failure: { code: 'login-required' } })
    expect(await resolveDouyinStream({ input: '100', platform: 'douyin' }, makeNetDeps(() => ({ ok: false, status: 403 }))))
      .toMatchObject({ ok: false, failure: { code: 'restricted' } })
  })

  it('resolves room identities directly and via share redirect', async () => {
    const deps = makeNetDeps(() => ({
      url: 'https://webcast.amemv.com/douyin/webcast/reflow/9000000000000000001',
      bodyText: makeSyntheticReflow('100'),
    }))
    expect(await resolveDouyinRoom('douyin:100', deps)).toEqual({
      roomId: '100',
      canonicalRoom: 'douyin:100',
      displayRoom: '100',
      url: 'https://live.douyin.com/100',
    })
    expect(deps.requests).toHaveLength(0)

    expect(await resolveDouyinRoom('https://v.douyin.com/NKM8SvW_MGA/', deps)).toMatchObject({
      roomId: '100',
      canonicalRoom: 'douyin:100',
      streamerName: '分享主播',
    })
  })
})
