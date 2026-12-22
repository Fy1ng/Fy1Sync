import { describe, expect, it } from 'vitest'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  DouyuRoomResolver,
  matchDouyuInput,
  parseDouyuRoom,
  parseDouyuRoomPage,
  parseDouyuTarget,
} from './roomResolver'
import {
  buildDouyuAuth,
  isDouyuSharedCdn,
  parseDouyuCdns,
  parseDouyuQualities,
  resolveDouyuStream,
  type DouyuEncryption,
} from './streamResolver'

function makeRoomHtml(roomInfo: Record<string, unknown>, extra = ''): string {
  const ctx = { pageProps: { room: { roomInfo: { roomInfo } } } }
  return `<!doctype html><html><head>${extra}</head><body><script id="vike_pageContext" type="application/json">${JSON.stringify(ctx)}</script></body></html>`
}

const ENCRYPTION: DouyuEncryption = {
  rand_str: 'seed',
  key: 'key',
  enc_time: 3,
  is_special: 0,
  enc_data: 'opaque-encryption-data',
}

const MULTIRATES = [
  { name: '原画2K60', rate: 0 },
  { name: '蓝光4M', rate: 4 },
  { name: '超清', rate: 3 },
  { name: '高清', rate: 2 },
]

const PLAY_OK = {
  error: 0,
  data: {
    rtmp_url: 'http://media.douyucdn.invalid/live',
    rtmp_live: '6979222.flv?signature=fixture',
    rate: 0,
    rtmp_cdn: 'ws-h5',
    multirates: MULTIRATES,
    cdnsWithName: [
      { name: '主线路', cdn: 'ws-h5' },
      { name: '备用1', cdn: 'tct-h5' },
      { name: '备用2', cdn: 'ali-h5' },
    ],
  },
}

function okResponse(url: string, body: unknown, extra: Partial<PluginNetResponse> = {}): PluginNetResponse {
  return {
    status: 200,
    ok: true,
    url,
    headers: { 'content-type': 'application/json' },
    bodyText: typeof body === 'string' ? body : JSON.stringify(body),
    dispatched: true,
    ...extra,
  }
}

describe('Douyu room input matching & parsing', () => {
  it('parses numeric IDs, douyu:/dy: prefixes, douyu.com/douyutv.com URLs, rid query, and vanity slugs', () => {
    expect(parseDouyuRoom('6657')).toBe('6657')
    expect(parseDouyuRoom('douyu:6657')).toBe('6657')
    expect(parseDouyuRoom('dy:6979222')).toBe('6979222')
    expect(parseDouyuRoom('https://www.douyu.com/6657')).toBe('6657')
    expect(parseDouyuRoom('https://m.douyutv.com/topic/ti?rid=6979222')).toBe('6979222')
    expect(parseDouyuRoom('douyu.com/beta/123456')).toBe('123456')

    expect(parseDouyuTarget('https://www.douyu.com/yjjpaopao')).toEqual({ kind: 'vanity', target: 'yjjpaopao' })
    expect(parseDouyuTarget('dy:yjjpaopao')).toEqual({ kind: 'vanity', target: 'yjjpaopao' })
    expect(parseDouyuTarget('https://www.douyu.com/directory')).toBeNull()
    expect(parseDouyuTarget('https://www.douyu.com/g_DOTA2')).toBeNull()
    expect(parseDouyuTarget('https://example.com/6657')).toBeNull()

    expect(matchDouyuInput('dy:6657')).toEqual({
      matched: true,
      roomId: '6657',
      canonicalUrl: 'https://www.douyu.com/6657',
      label: '斗鱼',
    })
  })

  it('parses authoritative roomInfo.rid, vipId displayRoom, sanitized streamerName, and tolerates nested rid=0', () => {
    const html = `<!doctype html><script id="vike_pageContext" type="application/json">{"nested":{"rid":0},"pageProps":{"room":{"roomInfo":{"roomInfo":{"rid":6979222,"vipId":6657,"nickname":"玩机器丶Machine"}}}}}</script>`
    expect(parseDouyuRoomPage(html, '6657')).toEqual({
      ok: true,
      identity: {
        room: '6979222',
        inputRoom: '6657',
        displayRoom: '6657',
        streamerName: '玩机器丶Machine',
      },
    })

    expect(parseDouyuRoomPage(makeRoomHtml({}), '999999')).toMatchObject({
      ok: false,
      failure: { code: 'room-not-found' },
    })

    expect(parseDouyuRoomPage('<html>no script</html>', '6657')).toMatchObject({
      ok: false,
      failure: { code: 'upstream-error' },
    })
  })

  it('resolves rooms via ctx.net.request with api purpose, caches hits, and follows 1-hop vanity redirect', async () => {
    const calls: PluginNetRequest[] = []
    let clock = 1_000_000
    const resolver = new DouyuRoomResolver({
      now: () => clock,
      net: {
        async request(input) {
          calls.push(input)
          if (input.url === 'https://m.douyu.com/yjjpaopao') {
            return {
              status: 302,
              ok: false,
              url: input.url,
              headers: { location: 'https://www.douyu.com/6979222' },
              bodyText: '',
              dispatched: true,
            }
          }
          if (input.url === 'https://m.douyu.com/6979222') {
            return okResponse(
              input.url,
              makeRoomHtml({ rid: 6979222, vipId: 6657, nickname: '玩机器' }),
            )
          }
          return { status: 404, ok: false, url: input.url, headers: {}, bodyText: '', dispatched: true }
        },
      },
    })

    const first = await resolver.resolve('https://www.douyu.com/yjjpaopao')
    expect(first).toEqual({
      ok: true,
      identity: { room: '6979222', inputRoom: 'yjjpaopao', displayRoom: '6657', streamerName: '玩机器' },
    })
    expect(calls.map(c => c.networkPurpose)).toEqual(['api', 'api'])

    // Cached hit for both vanity slug and canonical numeric room ID.
    const second = await resolver.resolve('https://www.douyu.com/yjjpaopao')
    const third = await resolver.resolve('6979222')
    expect(second.ok && second.identity.room).toBe('6979222')
    expect(third.ok && third.identity.streamerName).toBe('玩机器')
    expect(calls).toHaveLength(2)

    // After TTL expiry, fetches again.
    clock += 61_000
    await resolver.resolve('6979222')
    expect(calls).toHaveLength(3)
  })
})

describe('Douyu stream signing, CDN parsing, and stream resolution', () => {
  it.each([
    [0, 0, '30a001464ed490f5a42d271f2d8936e4'],
    [0, 1, 'e63f9e2eb526a157c797fcd143262499'],
    [1, 0, '5e03252d65d9414591567bff8d8abf05'],
    [1, 1, 'ca28c4f4601e1d239c6568ac571462f6'],
    [3, 0, 'e1f1bad6a0af372bf8779cbaaa5f0689'],
    [3, 1, '6e95aca4de205c758d8a05ee523b63c9'],
  ])('matches core buildDouyuAuth fixed vectors (rounds=%i special=%i)', (enc_time, is_special, expected) => {
    expect(buildDouyuAuth('9999', 1_792_257_600, { ...ENCRYPTION, enc_time, is_special })).toBe(expected)
  })

  it('orders active regular CDN first, other regular CDNs next, and scdn* shared nodes last', () => {
    expect(isDouyuSharedCdn('scdncth5')).toBe(true)
    expect(isDouyuSharedCdn('tct-h5')).toBe(false)
    expect(parseDouyuCdns([
      { name: '备用', cdn: 'tct-h5' },
      { name: '主线路', cdn: 'ws-h5' },
      { name: '共享', cdn: 'scdncth5' },
      { name: '备用2', cdn: 'ali-h5' },
      { name: '非法', cdn: 'bad&rate=0' },
      { name: '超长', cdn: 'a'.repeat(65) },
      { name: '重复', cdn: 'tct-h5' },
    ], 'ws-h5')).toEqual(['ws-h5', 'tct-h5', 'ali-h5', 'scdncth5'])
  })

  it('parses and deduplicates multirates safely', () => {
    expect(parseDouyuQualities([
      ...MULTIRATES,
      MULTIRATES[0],
      { rate: -1 },
      { rate: '4' },
      { rate: 1, name: '  \r\n' },
    ])).toEqual([
      { id: '0', label: '原画2K60' },
      { id: '4', label: '蓝光4M' },
      { id: '3', label: '超清' },
      { id: '2', label: '高清' },
      { id: '1', label: '未知画质' },
    ])
  })

  it('resolves stream using ONLY networkPurpose="media", carries cookie dy_did, mediaScopeId, and canonical rooms', async () => {
    const requests: PluginNetRequest[] = []
    const cookie = 'dy_did=abcdef0123456789abcdef0123456789; acf_auth=secret-cookie-val'
    const net = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        requests.push(input)
        if (input.url.startsWith('https://m.douyu.com/')) {
          return okResponse(input.url, makeRoomHtml({ rid: 6979222, vipId: 6657, nickname: '玩机器丶Machine' }))
        }
        if (input.url.includes('getEncryption')) {
          return okResponse(input.url, { error: 0, data: ENCRYPTION }, { mediaScopeId: 'scope-douyu-1' })
        }
        return okResponse(input.url, { ...PLAY_OK, data: { ...PLAY_OK.data, rate: 4 } }, { mediaScopeId: 'scope-douyu-1' })
      },
    }
    const roomResolver = new DouyuRoomResolver({ net })

    const res = await resolveDouyuStream(
      { input: 'https://www.douyu.com/6657', platform: 'douyu', quality: '4' },
      { net, roomResolver, getCookieHeader: async () => cookie, now: () => 1_792_257_600_000 },
    )

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(requests.map(r => r.networkPurpose)).toEqual(['media', 'media', 'media'])
    expect(requests[1]!.url).toBe('https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=abcdef0123456789abcdef0123456789')
    expect(requests[2]!.url).toBe('https://www.douyu.com/lapi/live/getH5PlayV1/6979222')
    const params = new URLSearchParams(String(requests[2]!.body))
    expect(params.get('did')).toBe('abcdef0123456789abcdef0123456789')
    expect(params.get('rate')).toBe('4')
    expect(params.get('auth')).toBe(buildDouyuAuth('6979222', 1_792_257_600, ENCRYPTION))

    expect(res.stream).toMatchObject({
      platform: 'douyu',
      url: 'http://media.douyucdn.invalid/live/6979222.flv?signature=fixture',
      kind: 'progressive',
      label: '斗鱼 玩机器丶Machine',
      streamerName: '玩机器丶Machine',
      displayRoom: '6657',
      channel: '6979222',
      sourceRoom: '6979222',
      danmakuRoom: '6979222',
      quality: '4',
      cdnLineCount: 3,
      douyuWatchCdn: 'ws-h5',
      mediaScopeId: 'scope-douyu-1',
      mediaIsChild: true,
    })
    expect(JSON.stringify(res)).not.toContain('secret-cookie-val')
  })

  it('avoids scdn* shared default on attempt 0 and rotates CDN lines on lineAttempt > 0', async () => {
    const requestedCdns: string[] = []
    const cdnsWithName = [
      { name: '共享', cdn: 'scdncmccnemg' },
      { name: '线路1', cdn: 'tct-h5' },
      { name: '线路2', cdn: 'hw-h5' },
    ]
    const net = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const params = new URLSearchParams(String(input.body))
        const cdn = params.get('cdn') ?? ''
        requestedCdns.push(cdn)
        const actualCdn = cdn || 'scdncmccnemg'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName,
          },
        })
      },
    }
    const roomResolver = new DouyuRoomResolver({ net })

    // Attempt 0 sees default scdncmccnemg -> automatically switches to regular tct-h5!
    const r0 = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999' },
      { net, roomResolver, now: () => 1_792_257_600_000 },
    )
    expect(r0.ok && r0.stream.douyuWatchCdn).toBe('tct-h5')
    expect(requestedCdns).toEqual(['', 'tct-h5'])

    // Attempt 1 rotates to hw-h5!
    requestedCdns.length = 0
    const r1 = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: 1 },
      { net, roomResolver, now: () => 1_792_257_600_000 },
    )
    expect(r1.ok && r1.stream.douyuWatchCdn).toBe('hw-h5')
    expect(requestedCdns).toEqual(['', 'hw-h5'])
  })

  it('classifies offline, room-not-found, restricted, local-host URL, and anonymous requiresLogin tiers accurately', async () => {
    const makeNet = (playPayload: unknown) => ({
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        return okResponse(input.url, playPayload)
      },
    })

    for (const [payload, expectedCode] of [
      [{ error: 101, msg: '房间不存在' }, 'room-not-found'],
      [{ error: 102, msg: '未开播' }, 'not-live'],
      [{ error: 0, data: { room_status: '2' } }, 'not-live'],
      [{ error: 403, msg: '需要密码' }, 'restricted'],
      [{ error: 0, data: { rtmp_url: 'http://127.0.0.1/live', rtmp_live: '9999.flv' } }, 'needs-manual-url'],
    ] as const) {
      const net = makeNet(payload)
      const res = await resolveDouyuStream(
        { input: '9999', platform: 'douyu', confirmedRoom: '9999' },
        { net, roomResolver: new DouyuRoomResolver({ net }) },
      )
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.failure.code).toBe(expectedCode)
    }

    // Anonymous downgrade from rate=0 to rate=4 marks higher tiers as requiresLogin: true.
    const anonNet = makeNet({
      ...PLAY_OK,
      data: {
        ...PLAY_OK.data,
        rate: 4,
        multirates: [
          { name: '原画2K60', rate: 0 },
          { name: '蓝光8M', rate: 8 },
          { name: '蓝光4M', rate: 4 },
          { name: '超清', rate: 3 },
        ],
      },
    })
    const anonRes = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999' },
      { net: anonNet, roomResolver: new DouyuRoomResolver({ net: anonNet }) },
    )
    expect(anonRes.ok).toBe(true)
    if (anonRes.ok) {
      expect(anonRes.stream.quality).toBe('4')
      expect(anonRes.stream.qualities).toEqual([
        { id: '0', label: '原画2K60', requiresLogin: true },
        { id: '8', label: '蓝光8M', requiresLogin: true },
        { id: '4', label: '蓝光4M' },
        { id: '3', label: '超清' },
      ])
      expect(anonRes.stream.notes?.join('')).toContain('所选画质不可用，已切换为蓝光4M')
    }
  })

  it('supports compactStream step-down and preferHighestQuality upgrade', async () => {
    const requestedRates: string[] = []
    const net = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const rate = new URLSearchParams(String(input.body)).get('rate') ?? '0'
        requestedRates.push(rate)
        return okResponse(input.url, {
          ...PLAY_OK,
          data: {
            ...PLAY_OK.data,
            rate: Number(rate),
            multirates: [
              { name: '2K超高清', rate: 8 },
              { name: '原画1080P60', rate: 0 },
              { name: '蓝光4M', rate: 4 },
              { name: '超清', rate: 3 },
            ],
          },
        })
      },
    }
    const roomResolver = new DouyuRoomResolver({ net })

    const compact = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', compactStream: true },
      { net, roomResolver },
    )
    expect(compact.ok && compact.stream.quality).toBe('3')
    expect(requestedRates).toEqual(['0', '3'])

    requestedRates.length = 0
    const highest = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', preferHighestQuality: true },
      { net, roomResolver, getCookieHeader: async () => 'dy_did=10000000000000000000000000001501; acf_auth=x' },
    )
    expect(highest.ok && highest.stream.quality).toBe('8')
    expect(requestedRates).toEqual(['0', '8'])
  })
})
