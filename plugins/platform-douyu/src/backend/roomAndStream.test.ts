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

  it('isolates shared in-flight room query cancellation so caller 1 aborting does not abort caller 2, while aborting all callers cancels upstream', async () => {
    let upstreamSignal: AbortSignal | undefined
    let resolveFetch!: (res: PluginNetResponse) => void
    const net = {
      request: (_input: PluginNetRequest, signal?: AbortSignal) => {
        upstreamSignal = signal
        return new Promise<PluginNetResponse>((resolve, reject) => {
          resolveFetch = resolve
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
        })
      },
    }
    const resolver = new DouyuRoomResolver({ net })

    // Case 1: Caller 1 aborts while Caller 2 remains subscribed -> upstream stays alive and Caller 2 succeeds!
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const p1 = resolver.resolve('6657', ac1.signal)
    const p2 = resolver.resolve('6657', ac2.signal)

    ac1.abort()
    const r1 = await p1
    expect(r1.ok).toBe(false)
    expect(upstreamSignal?.aborted).toBe(false)

    resolveFetch({
      status: 200,
      ok: true,
      url: 'https://m.douyu.com/6657',
      headers: {},
      bodyText: makeRoomHtml({ rid: 6979222, vipId: 6657, nickname: '主播' }),
      dispatched: true,
    })
    const r2 = await p2
    expect(r2).toEqual({
      ok: true,
      identity: { room: '6979222', inputRoom: '6657', displayRoom: '6657', streamerName: '主播' },
    })

    // Case 2: All subscribers abort -> upstream AbortSignal IS aborted!
    const ac3 = new AbortController()
    const ac4 = new AbortController()
    const p3 = resolver.resolve('8888', ac3.signal)
    const p4 = resolver.resolve('8888', ac4.signal)
    ac3.abort()
    expect(upstreamSignal?.aborted).toBe(false)
    ac4.abort()
    const [r3, r4] = await Promise.all([p3, p4])
    expect(r3.ok).toBe(false)
    expect(r4.ok).toBe(false)
    expect(upstreamSignal?.aborted).toBe(true)
  })

  it('NB1: prevents a late-resolving cancelled room lookup from overwriting a newer cached room identity', async () => {
    let callIdx = 0
    let resolveFirst!: (res: PluginNetResponse) => void
    let resolveSecond!: (res: PluginNetResponse) => void
    const net = {
      request: (_input: PluginNetRequest): Promise<PluginNetResponse> => {
        callIdx += 1
        // Intentionally ignore AbortSignal on call 1 to simulate an IPC/transport reply arriving late!
        if (callIdx === 1) {
          return new Promise<PluginNetResponse>((resolve) => { resolveFirst = resolve })
        }
        return new Promise<PluginNetResponse>((resolve) => { resolveSecond = resolve })
      },
    }
    const resolver = new DouyuRoomResolver({ net })

    // Lookup 1 starts and is cancelled before resolving.
    const ac1 = new AbortController()
    const p1 = resolver.resolve('6657', ac1.signal)
    ac1.abort()
    const r1 = await p1
    expect(r1.ok).toBe(false)

    // Lookup 2 starts, resolves with canonical room 22222, and populates cache.
    const p2 = resolver.resolve('6657')
    resolveSecond(okResponse('https://m.douyu.com/6657', makeRoomHtml({ rid: 22222, vipId: 6657, nickname: '新主播' })))
    const r2 = await p2
    expect(r2).toMatchObject({ ok: true, identity: { room: '22222', streamerName: '新主播' } })

    // Lookup 1 now resolves late with stale room 11111 -> MUST NOT overwrite cache!
    resolveFirst(okResponse('https://m.douyu.com/6657', makeRoomHtml({ rid: 11111, vipId: 6657, nickname: '旧主播' })))
    await new Promise(r => setTimeout(r, 10))

    const cached = await resolver.resolve('6657')
    expect(cached).toMatchObject({ ok: true, identity: { room: '22222', streamerName: '新主播' } })
    expect(callIdx).toBe(2)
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
    expect(r0.ok && r0.stream.cdnLineCount).toBe(2)
    expect(requestedCdns).toEqual(['', 'tct-h5'])

    // Attempt 1 rotates to hw-h5!
    requestedCdns.length = 0
    const r1 = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: 1 },
      { net, roomResolver, now: () => 1_792_257_600_000 },
    )
    expect(r1.ok && r1.stream.douyuWatchCdn).toBe('hw-h5')
    expect(r1.ok && r1.stream.cdnLineCount).toBe(2)
    expect(requestedCdns).toEqual(['', 'hw-h5'])
  })

  it('strictly excludes scdn* from full rotation cycles and HTTP-error fallbacks whenever regular CDNs exist, falling back to scdn* only for all-scdn rooms', async () => {
    // 1. Full rotation cycle on ['tct-h5', 'hw-h5', 'scdncth5'] (default tct-h5): NEVER requests scdncth5!
    const cycleRequested: string[] = []
    const cycleNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const cdn = new URLSearchParams(String(input.body)).get('cdn') ?? ''
        cycleRequested.push(cdn)
        const actualCdn = cdn || 'tct-h5'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName: [
              { name: '主线', cdn: 'tct-h5' },
              { name: '备线', cdn: 'hw-h5' },
              { name: '共享', cdn: 'scdncth5' },
            ],
          },
        })
      },
    }
    const cycleResolver = new DouyuRoomResolver({ net: cycleNet })
    for (const [attempt, expectedCdn] of [[0, 'tct-h5'], [1, 'hw-h5'], [2, 'tct-h5'], [3, 'hw-h5']] as const) {
      const r = await resolveDouyuStream(
        { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: attempt },
        { net: cycleNet, roomResolver: cycleResolver, now: () => 1_792_257_600_000 },
      )
      expect(r.ok).toBe(true)
      if (r.ok) {
        expect(r.stream.douyuWatchCdn).toBe(expectedCdn)
        expect(r.stream.cdnLineCount).toBe(2)
      }
    }
    expect(cycleRequested).not.toContain('scdncth5')

    // 2. HTTP 502 failure on hw-h5 with ['tct-h5', 'hw-h5', 'scdncth5'] MUST NOT fall back to scdncth5!
    const failRequested: string[] = []
    const failNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const cdn = new URLSearchParams(String(input.body)).get('cdn') ?? ''
        failRequested.push(cdn)
        if (cdn === 'hw-h5') {
          return { status: 502, ok: false, url: input.url, headers: {}, bodyText: 'bad gateway', dispatched: true }
        }
        const actualCdn = cdn || 'tct-h5'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName: [
              { name: '主线', cdn: 'tct-h5' },
              { name: '备线', cdn: 'hw-h5' },
              { name: '共享', cdn: 'scdncth5' },
            ],
          },
        })
      },
    }
    const failRes = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: 1 },
      { net: failNet, roomResolver: new DouyuRoomResolver({ net: failNet }), now: () => 1_792_257_600_000 },
    )
    expect(failRes.ok && failRes.stream.douyuWatchCdn).toBe('tct-h5')
    expect(failRequested).toEqual(['', 'hw-h5'])
    expect(failRequested).not.toContain('scdncth5')

    // 3. HTTP 502 failure on hw-h5 with 3 regular CDNs + scdn falls back to 3rd regular CDN (ali-h5), never scdn!
    const threeRegRequested: string[] = []
    const threeRegNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const cdn = new URLSearchParams(String(input.body)).get('cdn') ?? ''
        threeRegRequested.push(cdn)
        if (cdn === 'hw-h5') {
          return { status: 502, ok: false, url: input.url, headers: {}, bodyText: 'bad gateway', dispatched: true }
        }
        const actualCdn = cdn || 'tct-h5'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName: [
              { name: '主线', cdn: 'tct-h5' },
              { name: '备线', cdn: 'hw-h5' },
              { name: '三线', cdn: 'ali-h5' },
              { name: '共享', cdn: 'scdncth5' },
            ],
          },
        })
      },
    }
    const threeRegRes = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: 1 },
      { net: threeRegNet, roomResolver: new DouyuRoomResolver({ net: threeRegNet }), now: () => 1_792_257_600_000 },
    )
    expect(threeRegRes.ok && threeRegRes.stream.douyuWatchCdn).toBe('ali-h5')
    expect(threeRegRes.ok && threeRegRes.stream.cdnLineCount).toBe(3)
    expect(threeRegRequested).toEqual(['', 'hw-h5', 'ali-h5'])

    // 4. All-scdn* room retains scdn* as last-resort floor and rotates among scdn* lines.
    const allScdnRequested: string[] = []
    const allScdnNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const cdn = new URLSearchParams(String(input.body)).get('cdn') ?? ''
        allScdnRequested.push(cdn)
        const actualCdn = cdn || 'scdn-a'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName: [
              { name: '共享A', cdn: 'scdn-a' },
              { name: '共享B', cdn: 'scdn-b' },
            ],
          },
        })
      },
    }
    const allScdn0 = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: 0 },
      { net: allScdnNet, roomResolver: new DouyuRoomResolver({ net: allScdnNet }), now: () => 1_792_257_600_000 },
    )
    expect(allScdn0.ok && allScdn0.stream.douyuWatchCdn).toBe('scdn-a')
    expect(allScdn0.ok && allScdn0.stream.cdnLineCount).toBe(2)
    expect(allScdnRequested).toEqual([''])

    allScdnRequested.length = 0
    const allScdn1 = await resolveDouyuStream(
      { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: 1 },
      { net: allScdnNet, roomResolver: new DouyuRoomResolver({ net: allScdnNet }), now: () => 1_792_257_600_000 },
    )
    expect(allScdn1.ok && allScdn1.stream.douyuWatchCdn).toBe('scdn-b')
    expect(allScdnRequested).toEqual(['', 'scdn-b'])
  })

  it('B3: always leaves a default scdn* even with a single regular CDN across all lineAttempts and falls back to other regular CDNs on HTTP 502', async () => {
    // Case 1: Default scdn-a + single regular CDN ['tct-h5'] across lineAttempt = 0, 1, 2 -> ALWAYS switches to tct-h5!
    const singleRegRequested: string[] = []
    const singleRegNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const cdn = new URLSearchParams(String(input.body)).get('cdn') ?? ''
        singleRegRequested.push(cdn)
        const actualCdn = cdn || 'scdn-a'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName: [
              { name: '共享', cdn: 'scdn-a' },
              { name: '主线', cdn: 'tct-h5' },
            ],
          },
        })
      },
    }
    const singleResolver = new DouyuRoomResolver({ net: singleRegNet })
    for (const attempt of [0, 1, 2]) {
      singleRegRequested.length = 0
      const res = await resolveDouyuStream(
        { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: attempt },
        { net: singleRegNet, roomResolver: singleResolver, now: () => 1_792_257_600_000 },
      )
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.stream.douyuWatchCdn).toBe('tct-h5')
        expect(res.stream.cdnLineCount).toBe(1)
      }
      expect(singleRegRequested).toEqual(['', 'tct-h5'])
    }

    // Case 2: Default scdn-a + dual regular ['tct-h5', 'hw-h5'] where tct-h5 returns HTTP 502 -> falls back to hw-h5, NEVER scdn-a!
    const dualFallbackRequested: string[] = []
    const dualFallbackNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.includes('getEncryption')) return okResponse(input.url, { error: 0, data: ENCRYPTION })
        const cdn = new URLSearchParams(String(input.body)).get('cdn') ?? ''
        dualFallbackRequested.push(cdn)
        if (cdn === 'tct-h5') {
          return { status: 502, ok: false, url: input.url, headers: {}, bodyText: 'bad gateway', dispatched: true }
        }
        const actualCdn = cdn || 'scdn-a'
        return okResponse(input.url, {
          error: 0,
          data: {
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            rtmp_live: '9999.flv?sig=1',
            rate: 0,
            rtmp_cdn: actualCdn,
            multirates: MULTIRATES,
            cdnsWithName: [
              { name: '共享', cdn: 'scdn-a' },
              { name: '主线', cdn: 'tct-h5' },
              { name: '备线', cdn: 'hw-h5' },
            ],
          },
        })
      },
    }
    const dualResolver = new DouyuRoomResolver({ net: dualFallbackNet })
    for (const attempt of [0, 2]) {
      dualFallbackRequested.length = 0
      const res = await resolveDouyuStream(
        { input: '9999', platform: 'douyu', confirmedRoom: '9999', lineAttempt: attempt },
        { net: dualFallbackNet, roomResolver: dualResolver, now: () => 1_792_257_600_000 },
      )
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.stream.douyuWatchCdn).toBe('hw-h5')
        expect(res.stream.cdnLineCount).toBe(2)
      }
      expect(dualFallbackRequested).toEqual(['', 'tct-h5', 'hw-h5'])
    }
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
