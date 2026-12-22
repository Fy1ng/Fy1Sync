import { describe, expect, it, vi } from 'vitest'
import type { PluginNetRequest, PluginNetResponse, PluginYtDlpRunRequest } from '../../../../packages/plugin-sdk'
import { matchHuyaInput, parseHuyaRoom, parseHuyaRoomOrPrefixed } from './constants'
import {
  buildHuyaAuth,
  isHuyaRestrictedQuality,
  isHuyaVipQuality,
  normalizeHuyaEndpoint,
  orderHuyaFallbackQualities,
  parseHuyaPage,
  parseHuyaQualities,
  parseHuyaRoomStatus,
  resolveHuyaRoomIdentity,
  resolveHuyaStream,
  rotateHuyaUid,
} from './streamResolver'
import { HuyaTarsWriter } from './wup'

const VALID_FM = Buffer.from('DWq8BcJ3h6DJt6TY_$0_$1_$2_$3').toString('base64')
const VALID_ANTI_CODE = `wsSecret=0123456789abcdef0123456789abcdef&wsTime=7fffffff&fm=${encodeURIComponent(VALID_FM)}&ctype=huya_live&fs=bgct&t=100`
const WUP_ANTI_CODE = `wsSecret=fedcba9876543210fedcba9876543210&wsTime=7fffffff&fm=${encodeURIComponent(VALID_FM)}&ctype=tars_mp&fs=bgct&t=103`

function buildWupTokenBytes(token: string): Uint8Array<ArrayBuffer> {
  const rsp = new HuyaTarsWriter()
  rsp.head(0, 10)
  rsp.string(0, token)
  rsp.head(0, 11)
  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 1)
  payload.string(0, 'tRsp')
  payload.bytes(1, rsp.finish())
  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(4, 1)
  packet.string(5, 'liveui')
  packet.string(6, 'getCdnTokenInfoEx')
  packet.bytes(7, payload.finish())
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}

function buildHuyaHtml(opts: {
  state?: string
  profileRoom?: number | string
  nick?: string
  introduction?: string
  isReplay?: boolean
  lines?: Array<Record<string, unknown>>
  qualities?: Array<Record<string, unknown>>
} = {}): string {
  const roomData = {
    state: opts.state ?? 'ON',
    profileRoom: opts.profileRoom ?? 660000,
    nick: opts.nick ?? '姿态&amp;Zz1tai',
    introduction: opts.introduction ?? 'LPL 季后赛解说',
    ...(opts.isReplay ? { isReplay: true } : {}),
  }
  const streamObj = {
    data: [{
      gameLiveInfo: {
        nick: opts.nick ?? '姿态&amp;Zz1tai',
        introduction: opts.introduction ?? 'LPL 季后赛解说',
        roomName: 'LPL Room',
      },
      gameStreamInfoList: opts.lines ?? [
        {
          sCdnType: 'AL',
          sStreamName: '12345-660000-0-0-0-0',
          iWebPriorityRate: 50,
          sFlvUrl: 'http://al.flv.huya.com/src',
          sFlvUrlSuffix: 'flv',
          sFlvAntiCode: VALID_ANTI_CODE,
          sHlsUrl: 'http://al.hls.huya.com/src',
          sHlsUrlSuffix: 'm3u8',
          sHlsAntiCode: VALID_ANTI_CODE,
          lPresenterUid: 1234567890,
        },
        {
          sCdnType: 'TX',
          sStreamName: '12345-660000-0-0-0-0',
          iWebPriorityRate: 100,
          sFlvUrl: 'http://tx.flv.huya.com/src',
          sFlvUrlSuffix: 'flv',
          sFlvAntiCode: VALID_ANTI_CODE,
          sHlsUrl: 'http://tx.hls.huya.com/src',
          sHlsUrlSuffix: 'm3u8',
          sHlsAntiCode: VALID_ANTI_CODE,
          lPresenterUid: 1234567890,
        },
        {
          sCdnType: 'HY', // excluded CDN
          sStreamName: '12345-660000-0-0-0-0',
          iWebPriorityRate: 999,
          sFlvUrl: 'http://hy.flv.huya.com/src',
          sFlvUrlSuffix: 'flv',
          sFlvAntiCode: VALID_ANTI_CODE,
          lPresenterUid: 1234567890,
        },
        {
          sCdnType: 'WS', // loopback host must be rejected
          sStreamName: '12345-660000-0-0-0-0',
          iWebPriorityRate: 900,
          sFlvUrl: 'http://127.0.0.1/src',
          sFlvUrlSuffix: 'flv',
          sFlvAntiCode: VALID_ANTI_CODE,
          lPresenterUid: 1234567890,
        },
      ],
    }],
    vMultiStreamInfo: opts.qualities ?? [
      { sDisplayName: '原画', iBitRate: 0 },
      { sDisplayName: '蓝光8M', iBitRate: 8000 },
      { sDisplayName: '蓝光20M VIP', iBitRate: 20000, iNeedVip: 1 },
      { sDisplayName: 'HDR 4K', iBitRate: 16000, iHEVCBitRate: 16000 },
      { sDisplayName: '超清', iBitRate: 2000 },
    ],
  }
  return `<!doctype html><html><script>
    var TT_ROOM_DATA = ${JSON.stringify(roomData)};
    var TT_PROFILE_INFO = ${JSON.stringify({ nick: opts.nick ?? '姿态&amp;Zz1tai' })};
    var hyPlayerConfig = { stream: ${JSON.stringify(streamObj)} };
  </script></html>`
}

describe('Huya input matching & page parsing', () => {
  it('matches only explicit Huya URLs/prefixes and rejects bare or spoofed inputs', () => {
    expect(parseHuyaRoom('https://www.huya.com/660000')).toBe('660000')
    expect(parseHuyaRoom('https://huya.com/lpl?from=home')).toBe('lpl')
    expect(parseHuyaRoom('https://m.huya.com/660000/')).toBe('660000')
    expect(parseHuyaRoom('https://evil-huya.com/660000')).toBeNull()
    expect(parseHuyaRoom('https://www.huya.com:8443/660000')).toBeNull()
    expect(parseHuyaRoom('https://user@www.huya.com/660000')).toBeNull()
    expect(parseHuyaRoom('https://www.huya.com/g/lol')).toBeNull()

    expect(parseHuyaRoomOrPrefixed('huya:660000')).toBe('660000')
    expect(parseHuyaRoomOrPrefixed('hy:lpl')).toBe('lpl')
    expect(parseHuyaRoomOrPrefixed('虎牙 660000')).toBe('660000')

    expect(matchHuyaInput('https://www.huya.com/660000')).toEqual({
      matched: true,
      roomId: '660000',
      canonicalUrl: 'https://www.huya.com/660000',
      label: '虎牙',
    })
    expect(matchHuyaInput('huya:lpl')).toEqual({
      matched: true,
      roomId: 'lpl',
      canonicalUrl: 'https://www.huya.com/lpl',
      label: '虎牙',
    })
    // Bare tokens MUST NOT hijack generic inputs
    expect(matchHuyaInput('660000')).toBeNull()
    expect(matchHuyaInput('shroud')).toBeNull()
    expect(matchHuyaInput('https://www.twitch.tv/shroud')).toBeNull()
  })

  it('parses live/offline/replay/banned/not-found pages and filters CDNs & loopback URLs', () => {
    const live = parseHuyaPage(buildHuyaHtml(), '660000')
    expect(live.ok).toBe(true)
    if (live.ok) {
      expect(live.room).toBe('660000')
      expect(live.streamerName).toBe('姿态&Zz1tai')
      // HY and loopback WS excluded; TX (100) sorted ahead of AL (50) and upgraded to https
      expect(live.lines.map(l => l.cdn)).toEqual(['TX', 'AL'])
      expect(live.lines[0]!.base).toBe('https://tx.flv.huya.com/src')
      expect(live.lines[0]!.hlsBase).toBe('https://tx.hls.huya.com/src')
    }

    const off = parseHuyaPage(buildHuyaHtml({ state: 'OFF' }), '660000')
    expect(off).toMatchObject({ ok: false, failure: { code: 'not-live' } })

    const replay = parseHuyaPage(buildHuyaHtml({ state: 'ON', introduction: '【重播】昨日精彩集锦' }), '660000')
    expect(replay).toMatchObject({ ok: false, failure: { code: 'not-live' } })

    const missing = parseHuyaPage('<html>找不到这个主播</html>', '999999')
    expect(missing).toMatchObject({ ok: false, failure: { code: 'room-not-found' } })

    const banned = parseHuyaPage('<html>该房间正在整改中</html>', '999999')
    expect(banned).toMatchObject({ ok: false, failure: { code: 'restricted', reason: 'room-banned' } })

    const invalid = parseHuyaPage('<html>no room data</html>', '660000')
    expect(invalid).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })

    expect(parseHuyaRoomStatus(buildHuyaHtml(), '660000')).toMatchObject({
      live: true,
      room: '660000',
      nickname: '姿态&Zz1tai',
    })
    expect(parseHuyaRoomStatus(buildHuyaHtml({ state: 'REPLAY' }), '660000')).toMatchObject({
      live: false,
      room: '660000',
    })
  })

  it('orders qualities correctly across default, preferHighestQuality, compactStream, VIP, and 4K', () => {
    const qualities = parseHuyaQualities([
      { sDisplayName: '原画', iBitRate: 0 },
      { sDisplayName: '蓝光8M', iBitRate: 8000 },
      { sDisplayName: '蓝光20M VIP', iBitRate: 20000, iNeedVip: 1 },
      { sDisplayName: '4K HDR', iBitRate: 16000, iHEVCBitRate: 16000 },
      { sDisplayName: '超清', iBitRate: 2000 },
    ])
    const vip = qualities.find(q => q.id === '20000')!
    const hdr4k = qualities.find(q => q.id === '16000')!
    expect(isHuyaVipQuality(vip)).toBe(true)
    expect(isHuyaRestrictedQuality(hdr4k)).toBe(true)

    // Default excludes VIP & 4K when includeRestricted=false, and defers them to tail when includeRestricted=true
    const defFiltered = orderHuyaFallbackQualities(qualities, undefined, false, false, false, false)
    expect(defFiltered[0]!.id).toBe('0')
    expect(defFiltered.some(q => q.id === '20000')).toBe(false)
    expect(defFiltered.some(q => q.id === '16000')).toBe(false)

    const defWithFallback = orderHuyaFallbackQualities(qualities, undefined, true, false, false, false)
    expect(defWithFallback[0]!.id).toBe('0')
    expect(defWithFallback.slice(-2).map(q => q.id).sort()).toEqual(['16000', '20000'])

    // preferHighestQuality includes 4K HEVC (non-VIP) in primary bucket while keeping VIP excluded
    const highOrder = orderHuyaFallbackQualities(qualities, undefined, false, true, true, false)
    expect(highOrder.some(q => q.id === '16000')).toBe(true)
    expect(highOrder.some(q => q.id === '20000')).toBe(false)

    // compactStream prefers non-HEVC <= 4000kbps bitrate
    const compactOrder = orderHuyaFallbackQualities(qualities, undefined, false, false, false, true)
    expect(compactOrder[0]!.id).toBe('2000')
  })

  it('computes 64-bit rotated UID and valid Huya stream auth signatures for t=100 and t=103', () => {
    expect(rotateHuyaUid(0x0000_0001_1234_5678n)).toBe(0x0000_0001_3456_7812n)
    expect(rotateHuyaUid(0n)).toBe(0n)

    const nowMs = 1_750_000_000_000
    const auth100 = buildHuyaAuth('12345-660000-0-0-0-0', VALID_ANTI_CODE, 1234567890n, {
      now: () => nowMs,
      random: () => 0.5,
    })
    expect(auth100).toBeTruthy()
    const params100 = new URLSearchParams(auth100!)
    expect(params100.get('wsSecret')).toMatch(/^[a-f0-9]{32}$/)
    expect(params100.get('t')).toBe('100')
    expect(params100.get('ver')).toBe('1')
    expect(params100.get('u')).toBe(String(rotateHuyaUid(1234567890n)))
    expect(params100.get('uid')).toBeNull()

    // Expired wsTime must be refreshed forward
    const expiredAnti = VALID_ANTI_CODE.replace('wsTime=7fffffff', 'wsTime=1')
    const refreshed = buildHuyaAuth('12345-660000-0-0-0-0', expiredAnti, 1234567890n, {
      now: () => nowMs,
      random: () => 0.5,
    })
    expect(refreshed).toBeTruthy()
    const newWsTime = Number.parseInt(new URLSearchParams(refreshed!).get('wsTime')!, 16)
    expect(newWsTime * 1000).toBeGreaterThan(nowMs)

    // t=103 skips convertUid rotation
    const auth103 = buildHuyaAuth('12345-660000-0-0-0-0', WUP_ANTI_CODE, 1234567890n, {
      now: () => nowMs,
      random: () => 0.5,
    })
    expect(auth103).toBeTruthy()
    const params103 = new URLSearchParams(auth103!)
    expect(params103.get('t')).toBe('103')
    expect(params103.get('uid')).toBe('1234567890')
    expect(params103.get('uuid')).toMatch(/^\d+$/)
    expect(params103.get('wsSecret')).not.toBe(params100.get('wsSecret'))

    // Bad fm rejected
    expect(buildHuyaAuth('12345-660000-0-0-0-0', 'wsSecret=1&fm=invalid', 1n)).toBeNull()
  })
})

describe('resolveHuyaStream & resolveHuyaRoomIdentity', () => {
  it('fetches HTML + binary WUP token with networkPurpose: media, isolates cookies, and resolves FLV stream', async () => {
    const requests: PluginNetRequest[] = []
    const res = await resolveHuyaStream(
      { input: 'https://www.huya.com/660000', platform: 'huya' },
      {
        net: {
          async request(input): Promise<PluginNetResponse> {
            requests.push(input)
            if (input.url === 'https://www.huya.com/660000') {
              return {
                status: 200,
                ok: true,
                url: input.url,
                headers: {},
                bodyText: buildHuyaHtml(),
                mediaScopeId: 'scope-huya-1',
                dispatched: true,
              }
            }
            if (input.url === 'https://wup.huya.com') {
              return {
                status: 200,
                ok: true,
                url: input.url,
                headers: {},
                bodyText: '',
                bodyBytes: buildWupTokenBytes(WUP_ANTI_CODE),
                dispatched: true,
              }
            }
            throw new Error(`Unexpected URL: ${input.url}`)
          },
        },
        auth: {
          async getCookieHeader(platform, url) {
            expect(platform).toBe('huya')
            expect(url).toBe('https://www.huya.com/660000')
            return 'udb_uid=12345; udb_biztoken=SECRET_TOKEN'
          },
        },
        now: () => 1_750_000_000_000,
        random: () => 0.25,
      },
    )

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.stream.platform).toBe('huya')
      expect(res.stream.channel).toBe('660000')
      expect(res.stream.danmakuRoom).toBe('huya:660000')
      expect(res.stream.sourceRoom).toBe('660000')
      expect(res.stream.kind).toBe('progressive')
      expect(res.stream.inputContainer).toBe('flv')
      expect(res.stream.mediaScopeId).toBe('scope-huya-1')
      expect(res.stream.mediaIsChild).toBe(true)
      expect(res.stream.cdnLineCount).toBe(2)
      expect(res.stream.url).toContain('https://tx.flv.huya.com/src/12345-660000-0-0-0-0.flv?')
      expect(res.stream.url).toContain('t=103') // proves WUP token was used!
      // NEVER leak cookies into media headers!
      expect(res.stream.headers?.Cookie).toBeUndefined()
      expect(res.stream.headers?.cookie).toBeUndefined()
    }

    expect(requests).toHaveLength(2)
    expect(requests[0]!.networkPurpose).toBe('media')
    expect(requests[0]!.headers?.Cookie).toBe('udb_uid=12345; udb_biztoken=SECRET_TOKEN')
    // WUP request MUST use networkPurpose: 'media', binary body/bytes, and NO auth cookie!
    expect(requests[1]).toMatchObject({
      url: 'https://wup.huya.com',
      method: 'POST',
      networkPurpose: 'media',
      responseType: 'bytes',
    })
    expect(requests[1]!.body).toBeInstanceOf(Uint8Array)
    expect(requests[1]!.headers?.Cookie).toBeUndefined()
    expect(requests[1]!.headers?.cookie).toBeUndefined()
  })

  it('supports lineAttempt rotation, excludeEndpoints exhaustion, hlsOnly, and unsupported quality errors', async () => {
    const net = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.startsWith('https://www.huya.com/')) {
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildHuyaHtml(), dispatched: true }
        }
        // Simulate WUP failure -> must fall back smoothly to page antiCode!
        return { status: 503, ok: false, url: input.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
      },
    }

    // lineAttempt=1 rotates to AL CDN
    const secondLine = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', lineAttempt: 1 },
      { net, now: () => 1_750_000_000_000, random: () => 0.25 },
    )
    expect(secondLine.ok).toBe(true)
    if (secondLine.ok) {
      expect(secondLine.stream.url).toContain('https://al.flv.huya.com/src/')
      expect(secondLine.stream.url).toContain('t=100') // fell back to page antiCode
    }

    // excludeEndpoints skips TX and chooses AL; excluding both fails with huya-no-untried-cdn
    const txEndpoint = normalizeHuyaEndpoint('https://tx.flv.huya.com/src/12345-660000-0-0-0-0.flv?old=1')
    const alEndpoint = normalizeHuyaEndpoint('https://al.flv.huya.com/src/12345-660000-0-0-0-0.flv?old=2')
    const skipTx = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', excludeEndpoints: [txEndpoint] },
      { net, now: () => 1_750_000_000_000, random: () => 0.25 },
    )
    expect(skipTx.ok).toBe(true)
    if (skipTx.ok) expect(skipTx.stream.url).toContain('https://al.flv.huya.com/src/')

    const exhausted = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', excludeEndpoints: [txEndpoint, alEndpoint] },
      { net, now: () => 1_750_000_000_000, random: () => 0.25 },
    )
    expect(exhausted).toMatchObject({ ok: false, failure: { code: 'needs-manual-url', reason: 'huya-no-untried-cdn' } })

    // hlsOnly produces signed .m3u8 HLS stream
    const hlsRes = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', hlsOnly: true },
      { net, now: () => 1_750_000_000_000, random: () => 0.25 },
    )
    expect(hlsRes.ok).toBe(true)
    if (hlsRes.ok) {
      expect(hlsRes.stream.kind).toBe('hls')
      expect(hlsRes.stream.inputContainer).toBe('ts')
      expect(hlsRes.stream.url).toContain('https://tx.hls.huya.com/src/12345-660000-0-0-0-0.m3u8?')
    }

    // Unsupported requested quality returns availableQualities
    const badQ = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', quality: '99999' },
      { net },
    )
    expect(badQ).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    if (!badQ.ok) {
      expect(badQ.failure.availableQualities?.length).toBeGreaterThan(0)
    }
  })

  it('falls back to anonymous yt-dlp when page lines cannot be signed and classifies yt-dlp/HTTP errors', async () => {
    const ytDlpCalls: PluginYtDlpRunRequest[] = []
    const unsignableHtml = buildHuyaHtml({
      lines: [{
        sCdnType: 'TX',
        sStreamName: '12345-660000-0-0-0-0',
        iWebPriorityRate: 100,
        sFlvUrl: 'http://tx.flv.huya.com/src',
        sFlvUrlSuffix: 'flv',
        sFlvAntiCode: 'broken-anticode-no-fm',
        lPresenterUid: 1234567890,
      }],
    })
    const runYtDlp = vi.fn(async (input: PluginYtDlpRunRequest) => {
      ytDlpCalls.push(input)
      return {
        handleId: 'h-1',
        info: {
          is_live: true,
          formats: [
            {
              url: 'https://tx.flv.huya.com/fallback.flv?wsSecret=abcdef0123456789abcdef0123456789&wsTime=7fffffff',
              ext: 'flv',
              vcodec: 'avc1.64002a',
              height: 1080,
              tbr: 6000,
            },
          ],
        },
      }
    })
    const res = await resolveHuyaStream(
      { input: 'https://www.huya.com/660000', platform: 'huya' },
      {
        net: {
          async request(input): Promise<PluginNetResponse> {
            if (input.url.startsWith('https://www.huya.com/')) {
              return { status: 200, ok: true, url: input.url, headers: {}, bodyText: unsignableHtml, mediaScopeId: 's-yt', dispatched: true }
            }
            return { status: 500, ok: false, url: input.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
          },
        },
        tools: { runYtDlp },
      },
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.stream.url).toBe('https://tx.flv.huya.com/fallback.flv?wsSecret=abcdef0123456789abcdef0123456789&wsTime=7fffffff&codec=264')
      expect(res.stream.kind).toBe('progressive')
      expect(res.stream.inputContainer).toBe('flv')
      expect(res.stream.danmakuRoom).toBe('huya:660000')
      expect(res.stream.mediaScopeId).toBe('s-yt')
    }
    expect(ytDlpCalls).toEqual([{
      url: 'https://www.huya.com/660000',
      platform: 'huya',
      anonymous: true,
    }])

    // HTTP status classification: 404 / 401 / 403 / 500
    for (const [status, expectedCode] of [[404, 'room-not-found'], [401, 'login-required'], [403, 'restricted'], [502, 'upstream-error']] as const) {
      const failRes = await resolveHuyaStream(
        { input: 'https://www.huya.com/660000', platform: 'huya' },
        {
          net: {
            async request(input) {
              return { status, ok: false, url: input.url, headers: {}, bodyText: '', dispatched: true }
            },
          },
        },
      )
      expect(failRes).toMatchObject({ ok: false, failure: { code: expectedCode } })
    }
  })

  it('resolves alias rooms to canonical profileRoom in both resolveHuyaStream and resolveHuyaRoomIdentity', async () => {
    const visited: string[] = []
    const net = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        visited.push(input.url)
        if (input.url === 'https://www.huya.com/lpl' || input.url === 'https://www.huya.com/660000') {
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: buildHuyaHtml({ profileRoom: 660000, nick: 'LPL官方' }), dispatched: true }
        }
        return { status: 200, ok: true, url: input.url, headers: {}, bodyText: '', bodyBytes: buildWupTokenBytes(WUP_ANTI_CODE), dispatched: true }
      },
    }

    const identity = await resolveHuyaRoomIdentity('https://www.huya.com/lpl', { net })
    expect(identity).toEqual({
      roomId: '660000',
      canonicalRoom: 'huya:660000',
      displayRoom: 'lpl',
      streamerName: 'LPL官方',
      url: 'https://www.huya.com/660000',
    })
    expect(visited).toEqual(['https://www.huya.com/lpl', 'https://www.huya.com/660000'])
  })

  it('preserves HLS-only lines, honors hlsOnly strictly without falling back to FLV, separates FLV/HLS antiCodes, and supports WUP on HLS', async () => {
    const flvOnlyAntiCode = `wsSecret=0123456789abcdef0123456789abcdef&wsTime=7fffffff&fm=${encodeURIComponent(VALID_FM)}&ctype=huya_live&fs=flv_proto&t=100`
    const hlsOnlyAntiCode = `wsSecret=0123456789abcdef0123456789abcdef&wsTime=7fffffff&fm=${encodeURIComponent(VALID_FM)}&ctype=huya_live&fs=hls_proto&t=100`

    // 1. HLS-only room (no sFlvUrl at all) is parsed and resolves to signed HLS under both default & hlsOnly
    const hlsOnlyHtml = buildHuyaHtml({
      lines: [{
        sCdnType: 'TX',
        sStreamName: '12345-660000-0-0-0-0',
        iWebPriorityRate: 100,
        sHlsUrl: 'http://tx.hls.huya.com/src',
        sHlsUrlSuffix: 'm3u8',
        sHlsAntiCode: hlsOnlyAntiCode,
        lPresenterUid: 1234567890,
      }],
    })
    const parsedHlsOnly = parseHuyaPage(hlsOnlyHtml, '660000')
    expect(parsedHlsOnly.ok).toBe(true)
    if (parsedHlsOnly.ok) {
      expect(parsedHlsOnly.lines).toHaveLength(1)
      expect(parsedHlsOnly.lines[0]!.base).toBeUndefined()
      expect(parsedHlsOnly.lines[0]!.hlsBase).toBe('https://tx.hls.huya.com/src')
    }

    // WUP success path on HLS-only line signs `.m3u8` using WUP `t=103` token
    const hlsWupRes = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', hlsOnly: true },
      {
        net: {
          async request(input): Promise<PluginNetResponse> {
            if (input.url.startsWith('https://www.huya.com/')) {
              return { status: 200, ok: true, url: input.url, headers: {}, bodyText: hlsOnlyHtml, dispatched: true }
            }
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: '', bodyBytes: buildWupTokenBytes(WUP_ANTI_CODE), dispatched: true }
          },
        },
        now: () => 1_750_000_000_000,
        random: () => 0.25,
      },
    )
    expect(hlsWupRes.ok).toBe(true)
    if (hlsWupRes.ok) {
      expect(hlsWupRes.stream.kind).toBe('hls')
      expect(hlsWupRes.stream.inputContainer).toBe('ts')
      expect(hlsWupRes.stream.url).toContain('https://tx.hls.huya.com/src/12345-660000-0-0-0-0.m3u8?')
      expect(hlsWupRes.stream.url).toContain('t=103')
    }

    // Default (non-hlsOnly) request on HLS-only room seamlessly resolves HLS instead of failing
    const defaultOnHlsOnly = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya' },
      {
        net: {
          async request(input): Promise<PluginNetResponse> {
            if (input.url.startsWith('https://www.huya.com/')) {
              return { status: 200, ok: true, url: input.url, headers: {}, bodyText: hlsOnlyHtml, dispatched: true }
            }
            return { status: 503, ok: false, url: input.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
          },
        },
        now: () => 1_750_000_000_000,
        random: () => 0.25,
      },
    )
    expect(defaultOnHlsOnly.ok).toBe(true)
    if (defaultOnHlsOnly.ok) {
      expect(defaultOnHlsOnly.stream.kind).toBe('hls')
      expect(defaultOnHlsOnly.stream.url).toContain('fs=hls_proto')
    }

    // 2. hlsOnly: true on FLV-only room MUST NOT silently fall back to FLV
    const flvOnlyHtml = buildHuyaHtml({
      lines: [{
        sCdnType: 'TX',
        sStreamName: '12345-660000-0-0-0-0',
        iWebPriorityRate: 100,
        sFlvUrl: 'http://tx.flv.huya.com/src',
        sFlvUrlSuffix: 'flv',
        sFlvAntiCode: flvOnlyAntiCode,
        lPresenterUid: 1234567890,
      }],
    })
    const strictHlsMiss = await resolveHuyaStream(
      { input: 'huya:660000', platform: 'huya', hlsOnly: true },
      {
        net: {
          async request(input): Promise<PluginNetResponse> {
            return { status: 200, ok: true, url: input.url, headers: {}, bodyText: flvOnlyHtml, dispatched: true }
          },
        },
      },
    )
    expect(strictHlsMiss).toMatchObject({ ok: false, failure: { code: 'needs-manual-url', reason: 'huya-no-hls-line' } })

    // 3. Dual-protocol line keeps distinct sFlvAntiCode vs sHlsAntiCode strictly isolated when WUP is unavailable
    const dualHtml = buildHuyaHtml({
      lines: [{
        sCdnType: 'TX',
        sStreamName: '12345-660000-0-0-0-0',
        iWebPriorityRate: 100,
        sFlvUrl: 'http://tx.flv.huya.com/src',
        sFlvUrlSuffix: 'flv',
        sFlvAntiCode: flvOnlyAntiCode,
        sHlsUrl: 'http://tx.hls.huya.com/src',
        sHlsUrlSuffix: 'm3u8',
        sHlsAntiCode: hlsOnlyAntiCode,
        lPresenterUid: 1234567890,
      }],
    })
    const dualNet = {
      async request(input: PluginNetRequest): Promise<PluginNetResponse> {
        if (input.url.startsWith('https://www.huya.com/')) {
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: dualHtml, dispatched: true }
        }
        return { status: 503, ok: false, url: input.url, headers: {}, bodyText: '', bodyBytes: new Uint8Array(0), dispatched: true }
      },
    }
    const flvRes = await resolveHuyaStream({ input: 'huya:660000', platform: 'huya' }, { net: dualNet, now: () => 1_750_000_000_000, random: () => 0.25 })
    const hlsRes = await resolveHuyaStream({ input: 'huya:660000', platform: 'huya', hlsOnly: true }, { net: dualNet, now: () => 1_750_000_000_000, random: () => 0.25 })
    expect(flvRes.ok && hlsRes.ok).toBe(true)
    if (flvRes.ok && hlsRes.ok) {
      expect(flvRes.stream.url).toContain('fs=flv_proto')
      expect(hlsRes.stream.url).toContain('fs=hls_proto')
    }
  })
})
