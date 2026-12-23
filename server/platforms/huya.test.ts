import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { buildHuyaAuth, isHuyaRestrictedQuality, normalizeHuyaEndpoint, orderHuyaFallbackQualities, parseHuyaLiveSummary, parseHuyaPage, parseHuyaQualities, parseHuyaRoom, resolveHuya, rotateHuyaUid } from './huya'
import { detectPlatform, resolveStream } from './index'
import type { ResolverDeps } from './types'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/huya-${name}.html`, import.meta.url), 'utf8')
// The golden response originates in biliup/biliup (MIT); see huya-README.md and huya-biliup-LICENSE.txt.
const golden = JSON.parse(readFileSync(new URL('./fixtures/huya-biliup-golden.json', import.meta.url), 'utf8')) as { response: string }
const NOW = 1_792_257_600_000
const TOKEN = 'wsTime=6ad3bc50&fm=Zml4dHVyZV9zdHJlYW0%3D&ctype=huya_live&t=100&fs=bgct'
const sampleLine = (patch: Record<string, unknown> = {}) => ({
  sCdnType: 'TX', iWebPriorityRate: 100, sStreamName: 'example-stream', sFlvUrl: 'http://high.flv.huya.com/src',
  sFlvUrlSuffix: 'flv', lPresenterUid: '12345678', sFlvAntiCode: TOKEN, ...patch,
})
const page = (room: Record<string, unknown> = {}, lines: unknown[] = [sampleLine()], qualities: unknown = [{ iBitRate: 0, sDisplayName: '原画' }], live: Record<string, unknown> = {}) =>
  `<script>var TT_ROOM_DATA = ${JSON.stringify({ state: 'ON', profileRoom: 123456, introduction: '示例直播', ...room })};\n`
  + `var player = { stream: ${JSON.stringify({ data: [{ gameLiveInfo: live, gameStreamInfoList: lines }], vMultiStreamInfo: qualities })} };</script>`
const deps = (patch: Partial<ResolverDeps> = {}): ResolverDeps => ({
  fetchJson: vi.fn(), fetchText: vi.fn(async () => fixture('live')), proxify: url => url, now: () => NOW,
  fetchBytes: vi.fn(async () => { throw new Error('Offline WUP fixture') }), ...patch,
})

describe('Huya room input and platform detection', () => {
  it.each([
    ['123456', '123456'], ['  example-room  ', 'example-room'], ['EXAMPLE_room-1', 'EXAMPLE_room-1'],
    ['huya.com/123456', '123456'], ['https://www.huya.com/example-room', 'example-room'],
    ['http://m.huya.com/123456/', '123456'], ['https://HUYA.COM/example-room?share=fixture#player', 'example-room'],
    ['a'.repeat(64), 'a'.repeat(64)],
  ])('parses %s', (input, expected) => { expect(parseHuyaRoom(input)).toBe(expected) })
  it.each([
    '', ' ', 'a'.repeat(65), 'a'.repeat(8193), '房间', 'example room', '123/456', '../123',
    'https://huya.com/', 'https://huya.com/123/456', 'https://huya.com/%31%32%33',
    'https://huya.com.evil.invalid/123', 'https://evil.huya.com/123', 'https://user:secret@huya.com/123',
    'https://huya.com:8443/123', 'ftp://huya.com/123', 'javascript:alert(1)', 'https://m.huya.com/room\u0000name',
    'https://huya.com/exam\nple',
  ])('rejects invalid input %s', input => { expect(parseHuyaRoom(input)).toBeNull() })
  it.each([null, undefined, 123456, {}, ['123456']])('rejects non-string room input %j', input => {
    expect(parseHuyaRoom(input as string)).toBeNull()
  })
  it.each(['huya.com/123456', 'https://www.huya.com/example-room', 'http://m.huya.com/123456'])('detects %s as Huya', input => {
    expect(detectPlatform(input)).toBe('huya')
  })
  it('does not confuse another domain with Huya and supports explicit bare-room dispatch', async () => {
    expect(detectPlatform('https://huya.com.evil.invalid/123456')).not.toBe('huya')
    expect(detectPlatform('123456', 'huya')).toBe('huya')
    expect(await resolveStream('123456', deps(), 'huya', { builtinPlatformsEnabled: true })).toMatchObject({ ok: true, stream: { platform: 'huya', channel: '123456' } })
  })
})

describe('Huya bounded page metadata', () => {
  it('reads ON state, canonical numeric identity, escaped JSON and priority-sorted public CDN lines', () => {
    const result = parseHuyaPage(fixture('live'), '123456')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.room).toBe('123456')
    expect(result.lines.map(line => [line.cdn, line.priority, line.base, line.presenter])).toEqual([
      ['TX', 100, 'https://high.flv.huya.com/src', 12345678n],
      ['AL', 10, 'https://low.flv.huya.com/src', 12345678n],
    ])
    expect(result.qualities).toEqual([{ id: '0', label: '原画' }, { id: '8000', label: '蓝光 8M' }, { id: '4000', label: '超清 4M' }])
  })
  it.each([
    ['offline', 'not-live'], ['replay', 'not-live'], ['not-found', 'room-not-found'],
    ['restricted', 'restricted'], ['malformed', 'upstream-error'],
  ])('maps the %s fixture to %s', (name, code) => {
    expect(parseHuyaPage(fixture(name), '123456')).toMatchObject({ ok: false, failure: { code } })
  })
  it.each(['回放🎮示例赛事', '🎮回放示例赛事', '示例赛事🎮重播', '示例赛事重播🎮'])('rejects replay at a Unicode three-character title edge: %s', introduction => {
    expect(parseHuyaPage(page({ introduction }), '123456')).toMatchObject({ ok: false, failure: { code: 'not-live' } })
  })
  it('does not classify a replay word in the middle of a live title as a replay', () => {
    expect(parseHuyaPage(page({ introduction: '示例主播聊回放与赛事直播' }), '123456').ok).toBe(true)
  })
  it.each([{ introduction: '回放示例赛事' }, { roomName: '示例赛事重播' }])('also rejects replay markers in gameLiveInfo %j', live => {
    expect(parseHuyaPage(page({}, [sampleLine()], [], live), '123456')).toMatchObject({ ok: false, failure: { code: 'not-live' } })
  })
  it('rejects the explicit replay flag and both restricted-room notices', () => {
    expect(parseHuyaPage(page({ state: 'REPLAY' }), '123456')).toMatchObject({ ok: false, failure: { code: 'not-live' } })
    expect(parseHuyaPage(page({ isReplay: true }), '123456')).toMatchObject({ ok: false, failure: { code: 'not-live' } })
    for (const notice of ['房间已被封禁', '主播已被封禁']) {
      expect(parseHuyaPage(`<p>${notice}</p>`, '123456')).toMatchObject({ ok: false, failure: { code: 'restricted' } })
    }
  })
  it('supports HTML-escaped JSON without evaluating surrounding player JavaScript', () => {
    expect(parseHuyaPage(fixture('live').replaceAll('"', '&quot;').replaceAll('&fm=', '&amp;fm='), '123456'))
      .toMatchObject({ ok: true, room: '123456', lines: [{ cdn: 'TX' }, { cdn: 'AL' }] })
  })
  it.each([null, 1, {}, 'x'.repeat(2 * 1_048_576 + 1)])('rejects invalid or oversized page input', raw => {
    expect(parseHuyaPage(raw as string, '123456')).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
  })
  it.each([
    '<script>var TT_ROOM_DATA = {"state":"ON";</script>',
    '<script>var TT_ROOM_DATA = {"state":true,"profileRoom":123456};</script>',
    '<script>var TT_ROOM_DATA = {"state":"ON","profileRoom":' + '['.repeat(33) + '0' + ']'.repeat(33) + '};</script>',
  ])('fails closed for malformed, wrongly typed or deeply nested room JSON', raw => {
    expect(parseHuyaPage(raw, '123456')).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
  })
  it('requires a canonical room for an alias but can retain a numeric room when profileRoom is absent', () => {
    expect(parseHuyaPage(page({ profileRoom: 'not-numeric' }), 'example-room')).toMatchObject({ ok: false, failure: { code: 'room-not-found' } })
    expect(parseHuyaPage(page({ profileRoom: null }), '123456')).toMatchObject({ ok: true, room: '123456' })
  })
  it.each([
    { sCdnType: 'hy' }, { sCdnType: 'HUYA' }, { sCdnType: 'HYZJ' }, { sCdnType: 'A'.repeat(17) },
    { sStreamName: 'a'.repeat(257) }, { sStreamName: '../escape' }, { sStreamName: 123 },
    { iWebPriorityRate: '100' }, { iWebPriorityRate: -101 }, { iWebPriorityRate: 1_000_001 },
    { sFlvUrlSuffix: 'm3u8' }, { sFlvUrl: 'file:///live' },
    { sFlvUrl: 'https://user:secret@flv.huya.com/live' },
    { sFlvUrl: 'https://flv.huya.com/live?secret=fixture' }, { sFlvUrl: 'https://flv.huya.com/live#secret' },
    { sFlvUrl: 'https://flv.huya.com/line\nunsafe' }, { sFlvUrl: 'a'.repeat(32769) },
    { lPresenterUid: '18446744073709551616' }, { lPresenterUid: -1 }, { lPresenterUid: 9_007_199_254_740_992 },
    { lPresenterUid: {} },
  ])('drops invalid or unsupported line fields %j', patch => {
    expect(parseHuyaPage(page({}, [sampleLine(patch)]), '123456')).toMatchObject({ ok: true, lines: [] })
  })
  it('bounds line counts and antiCode length and preserves 64-bit presenter strings exactly', () => {
    expect(parseHuyaPage(page({}, Array.from({ length: 101 }, () => sampleLine())), '123456')).toMatchObject({ ok: true, lines: [] })
    const result = parseHuyaPage(page({}, [sampleLine({ lPresenterUid: '1311768465173141112', sFlvAntiCode: 'x'.repeat(16385) })]), '123456')
    expect(result).toMatchObject({ ok: true, lines: [{ presenter: 1311768465173141112n, antiCode: '' }] })
  })
  it('treats malformed stream JSON and wrongly typed stream collections as unavailable metadata', () => {
    for (const stream of ['{"data":[}', '{"data":{}}', '{"data":[{"gameStreamInfoList":{}}]}']) {
      const raw = '<script>var TT_ROOM_DATA = {"state":"ON","profileRoom":123456}; var player = {stream: ' + stream + '};</script>'
      expect(parseHuyaPage(raw, '123456')).toMatchObject({ ok: true, lines: [], qualities: [] })
    }
  })
  it('retains negative-priority standby direct CDNs behind positive-priority lines and rotates lines on reconnect', async () => {
    const raw = page(
      { profileRoom: 825801, introduction: 'NIP vs Liquid PGL新加坡Major2026' },
      [
        sampleLine({ sCdnType: 'AL', iWebPriorityRate: -1, sFlvUrl: 'http://aldirect.flv.huya.com/src' }),
        sampleLine({ sCdnType: 'TX', iWebPriorityRate: 70, sFlvUrl: 'http://tx.flv.huya.com/src' }),
        sampleLine({ sCdnType: 'HS', iWebPriorityRate: 30, sFlvUrl: 'http://hs.flv.huya.com/src' }),
      ],
      [{ iBitRate: 0, sDisplayName: '原画' }],
      { nick: '完美世界电竞频道一', introduction: 'NIP vs Liquid PGL新加坡Major2026 Stage1' },
    )
    const parsed = parseHuyaPage(raw, '825801')
    expect(parsed).toMatchObject({ ok: true, lines: [{ cdn: 'TX', priority: 70 }, { cdn: 'HS', priority: 30 }, { cdn: 'AL', priority: -1 }] })
    expect(parseHuyaLiveSummary(raw, '825801')).toEqual({
      room: '825801', nickname: '完美世界电竞频道一', title: 'NIP vs Liquid PGL新加坡Major2026 Stage1',
    })
    expect(parseHuyaLiveSummary(page({ state: 'OFF' }), '825801')).toBeNull()
    expect(parseHuyaLiveSummary(page({ introduction: '【重播】决赛' }), '825801')).toBeNull()

    const fetchText = vi.fn(async () => raw)
    const first = await resolveHuya('825801', deps({ fetchText }))
    const second = await resolveHuya('825801', deps({ fetchText, lineAttempt: 1 }))
    const third = await resolveHuya('825801', deps({ fetchText, lineAttempt: 2 }))
    const fourth = await resolveHuya('825801', deps({ fetchText, lineAttempt: 3 }))
    expect(first.ok && new URL(first.stream.url).hostname).toBe('tx.flv.huya.com')
    expect(second.ok && new URL(second.stream.url).hostname).toBe('hs.flv.huya.com')
    expect(third.ok && new URL(third.stream.url).hostname).toBe('aldirect.flv.huya.com')
    expect(fourth.ok && new URL(fourth.stream.url).hostname).toBe('tx.flv.huya.com')
  })
})

describe('Huya quality metadata', () => {
  it('bounds rates and labels and prefers AVC for duplicate bitrates', () => {
    expect(parseHuyaQualities([
      { iBitRate: 0, sDisplayName: ' 原画 ' }, { iBitRate: 0, sDisplayName: '重复' },
      { iBitRate: 8000, sDisplayName: '蓝光', iCodecType: 1 }, { iBitRate: 8000, sDisplayName: '蓝光 H264', iCodecType: 0 },
      { iBitRate: 14000, iCodecType: 2 }, { iBitRate: '4000' }, { iBitRate: -1 }, { iBitRate: 1.5 }, { iBitRate: 1_000_001 }, null,
      { iBitRate: 4000, sDisplayName: 'x'.repeat(81) }, { iBitRate: 2000, sDisplayName: '错误\n名称' },
    ])).toEqual([{ id: '0', label: '原画' }, { id: '8000', label: '蓝光 H264' }, { id: '4000', label: '未知画质' }, { id: '2000', label: '未知画质' }])
  })
  it.each([null, {}, 123, 'qualities', Array.from({ length: 101 }, () => ({ iBitRate: 0 }))])('bounds quality collections', value => {
    expect(parseHuyaQualities(value)).toEqual([])
  })
  it('marks standard and compact 4K/2160p and VIP/paid labels while leaving normal tiers unrestricted', () => {
    const parsed = parseHuyaQualities([
      { iBitRate: 22000, sDisplayName: '4KVIP', iCodecType: 0 },
      { iBitRate: 21000, sDisplayName: '4KHDR', iCodecType: 1 },
      { iBitRate: 20500, sDisplayName: '2160pHDR', iCodecType: 1 },
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 0 },
      { iBitRate: 18000, sDisplayName: '4K HDR', iCodecType: 1 },
      { iBitRate: 16000, sDisplayName: '2160P 超清', iCodecType: 0 },
      { iBitRate: 15000, sDisplayName: '蓝光付费', iCodecType: 0 },
      { iBitRate: 14000, sDisplayName: '原画VIP', iCodecType: 0 },
      { iBitRate: 12000, sDisplayName: '蓝光12M', iCodecType: 0, iNeedVip: 1 },
      { iBitRate: 10000, sDisplayName: '蓝光10M', iCodecType: 0, sTag: '会员专享' },
      { iBitRate: 9000, sDisplayName: '2K', iCodecType: 1 },
      { iBitRate: 8000, sDisplayName: '蓝光8M', iCodecType: 0, iNeedVip: 0, isVip: false },
      { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0, iVip: '0' },
    ])
    expect(parsed).toEqual([
      { id: '22000', label: '4KVIP', height: 2160, vip: true },
      { id: '21000', label: '4KHDR', height: 2160, videoCodec: 'hevc', hevcRatio: 21000, hdr: true },
      { id: '20500', label: '2160pHDR', height: 2160, videoCodec: 'hevc', hevcRatio: 20500, hdr: true },
      { id: '20000', label: '4K', height: 2160 },
      { id: '18000', label: '4K HDR', height: 2160, videoCodec: 'hevc', hevcRatio: 18000, hdr: true },
      { id: '16000', label: '2160P 超清', height: 2160 },
      { id: '15000', label: '蓝光付费', vip: true },
      { id: '14000', label: '原画VIP', vip: true },
      { id: '12000', label: '蓝光12M', vip: true },
      { id: '10000', label: '蓝光10M', vip: true },
      { id: '9000', label: '2K' }, // Preserves SDR 2K AVC special case
      { id: '8000', label: '蓝光8M' },
      { id: '4000', label: '蓝光4M' },
    ])
    expect(parsed.map(option => isHuyaRestrictedQuality(option))).toEqual([
      true, true, true, true, true, true, true, true, true, true, false, false, false,
    ])
    expect(orderHuyaFallbackQualities(parsed, new Set(['9000', '8000']), false).map(option => option.id)).toEqual(['4000'])
  })
})

describe('Huya local signing fixed vectors', () => {
  // Derived independently with node:crypto from prefix "fixture", stream "example-stream"
  // and inner MD5 of "1792269945678|huya_live|100" = f61bc13f51f461cc7e1929af7a5aec06.
  // Full t=100 preimage: fixture_3160493568_example-stream_f61bc13f51f461cc7e1929af7a5aec06_6ad3bc50.
  it.each([
    [12345678n, TOKEN, 'f07971aeb7e7c3df1738dc5b20b5f68d', '1792269945678', '3160493568', '6ad3bc50'],
    [12345678n, TOKEN.replace('wsTime=6ad3bc50', 'wsTime=1'), '4301fab80505cc27aa64bc94a38de40c', '1792269945678', '3160493568', '6ad4ffc0'],
    [1311768465173141112n, TOKEN, 'b7d95b9854ca1692fde73b957ebfcd2e', '1311770257430741112', '1311768465745803282', '6ad3bc50'],
  ])('signs UID %s with exact 64-bit arithmetic', (uid, token, secret, seqid, converted, wsTime) => {
    const auth = buildHuyaAuth('example-stream', token, uid, { now: () => NOW, random: () => 0.25 })
    expect(auth).not.toBeNull()
    const params = new URLSearchParams(auth!)
    expect(Object.fromEntries(params)).toMatchObject({ wsSecret: secret, seqid, u: converted, wsTime, t: '100', ctype: 'huya_live' })
    expect(params.has('uid')).toBe(false)
  })
  it('uses the original UID for t=103 and deterministic UUID rather than the rotated UID', () => {
    const random = vi.fn().mockReturnValueOnce(0.25).mockReturnValueOnce(0.75)
    const auth = buildHuyaAuth('example-stream', TOKEN.replace('t=100', 't=103'), 12345678n, { now: () => NOW, random })
    const params = new URLSearchParams(auth!)
    expect(Object.fromEntries(params)).toMatchObject({ wsSecret: 'd53295eaf40c53843c95fef828cd6f47', uid: '12345678', uuid: '2047453580', seqid: '1792269945678', t: '103' })
    expect(params.has('u')).toBe(false)
    expect(random).toHaveBeenCalledTimes(2)
  })
  it.each([
    [[0.25, 0.5], '7e3fd22d60da4604af620eb4121af52a', '1792269945000', '3160320000'],
    [[0.75, 0.5], 'c179e673f324ab6c7dc331ca904f31f3', '3192262600000', '1399303389430'],
  ])('selects anonymous UID from deterministic RNG samples %j', (values, wsSecret, seqid, u) => {
    const samples = [...values]
    const params = new URLSearchParams(buildHuyaAuth('example-stream', TOKEN, 0n, { now: () => NOW, random: () => samples.shift()! })!)
    expect(Object.fromEntries(params)).toMatchObject({ wsSecret, seqid, u })
    expect(samples).toEqual([])
  })
  it('preserves the upper UID word and rotates the low word by eight bits', () => {
    expect(rotateHuyaUid(0x12345678_12345678n)).toBe(0x12345678_34567812n)
    expect(rotateHuyaUid(0xffff_ffff_ffff_ffffn)).toBe(0xffff_ffff_ffff_ffffn)
  })
  it('extends tokens only when less than twenty minutes remain', () => {
    const exactBoundary = (Math.floor(NOW / 1000) + 1200).toString(16)
    const params = new URLSearchParams(buildHuyaAuth('example-stream', TOKEN.replace('6ad3bc50', exactBoundary), 12345678n, { now: () => NOW })!)
    expect(params.get('wsTime')).toBe(exactBoundary)
    const nearlyExpired = (Math.floor(NOW / 1000) + 1199).toString(16)
    const extended = new URLSearchParams(buildHuyaAuth('example-stream', TOKEN.replace('6ad3bc50', nearlyExpired), 12345678n, { now: () => NOW })!)
    expect(extended.get('wsTime')).toBe('6ad4ffc0')
    expect(extended.get('wsSecret')).toBe('4301fab80505cc27aa64bc94a38de40c')
  })
  it.each([
    '', 'x'.repeat(16385), TOKEN + '&t=103', TOKEN.replace('fm=Zml4dHVyZV9zdHJlYW0%3D', 'fm=not-base64!'),
    TOKEN.replace('fm=Zml4dHVyZV9zdHJlYW0%3D', 'fm=%25broken'), TOKEN.replace('wsTime=6ad3bc50', 'wsTime=xyz'),
    TOKEN.replace('ctype=huya_live', 'ctype=bad%0D%0Avalue'), TOKEN + '&Cookie=private\nsecret',
    TOKEN + Array.from({ length: 65 }, (_, n) => `&p${n}=v`).join(''),
  ])('refuses malformed or unbounded signature parameters', token => {
    expect(buildHuyaAuth('example-stream', token, 12345678n, { now: () => NOW })).toBeNull()
  })
  it('rejects invalid streams, UID ranges and clock values before signing', () => {
    expect(buildHuyaAuth('../escape', TOKEN, 1n)).toBeNull()
    expect(buildHuyaAuth('example-stream', TOKEN, -1n)).toBeNull()
    expect(buildHuyaAuth('example-stream', TOKEN, 0x1_0000_0000_0000_0000n)).toBeNull()
    for (const now of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(buildHuyaAuth('example-stream', TOKEN, 1n, { now: () => now })).toBeNull()
    }
  })
})

describe('Huya resolver token fallback and media boundary', () => {
  it('reads scoped cookies afresh for alias and canonical room pages without attaching them to WUP or media', async () => {
    const cookieHeader = vi.fn<NonNullable<ResolverDeps['cookieHeader']>>()
      .mockResolvedValueOnce('udb_uid=42; udb_biztoken=fixture-alias-ticket').mockResolvedValueOnce('')
    const fetchText = vi.fn(async (url: string) => url.endsWith('/example-room') ? fixture('alias') : fixture('live'))
    const fetchBytes = vi.fn(async () => Buffer.from(golden.response, 'hex'))
    const result = await resolveHuya('www.huya.com/example-room', deps({ cookieHeader, fetchText, fetchBytes }))
    expect(result.ok).toBe(true)
    expect(cookieHeader).toHaveBeenNthCalledWith(1, 'huya', 'https://www.huya.com/example-room')
    expect(cookieHeader).toHaveBeenNthCalledWith(2, 'huya', 'https://www.huya.com/123456')
    expect(fetchText).toHaveBeenNthCalledWith(1, 'https://www.huya.com/example-room', { headers: expect.objectContaining({ Cookie: 'udb_uid=42; udb_biztoken=fixture-alias-ticket' }) })
    expect(fetchText).toHaveBeenNthCalledWith(2, 'https://www.huya.com/123456', { headers: expect.not.objectContaining({ Cookie: expect.anything() }) })
    expect(fetchBytes).toHaveBeenCalledExactlyOnceWith('https://wup.huya.com', expect.objectContaining({ headers: expect.not.objectContaining({ Cookie: expect.anything() }) }))
    expect(JSON.stringify(result)).not.toMatch(/udb_uid|udb_biztoken|fixture-alias-ticket|Cookie/)
  })

  it('keeps empty-cookie room requests anonymous and never grants cookie access to yt-dlp fallback', async () => {
    const cookieHeader = vi.fn(async () => '')
    const fetchText = vi.fn(async () => page({}, []))
    const runYtDlp = vi.fn(async () => ({ formats: [{ url: 'https://fallback.flv.huya.com/live.flv?wsSecret=fixture', vcodec: 'h264' }] }))
    const result = await resolveHuya('123456', deps({ cookieHeader, fetchText, runYtDlp }))
    expect(result.ok).toBe(true)
    expect(fetchText).toHaveBeenCalledExactlyOnceWith('https://www.huya.com/123456', { headers: expect.not.objectContaining({ Cookie: expect.anything() }) })
    expect(cookieHeader).toHaveBeenCalledExactlyOnceWith('huya', 'https://www.huya.com/123456')
    expect(runYtDlp).toHaveBeenCalledExactlyOnceWith('https://www.huya.com/123456')
  })

  it('sanitizes main credential-read errors without starting WUP or fallback', async () => {
    const fetchText = vi.fn(async () => fixture('live'))
    const fetchBytes = vi.fn()
    const runYtDlp = vi.fn()
    const result = await resolveHuya('123456', deps({ fetchText, fetchBytes, runYtDlp, cookieHeader: async () => { throw new Error('udb_biztoken=fixture-private-ticket') } }))
    expect(result).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
    expect(JSON.stringify(result)).not.toContain('fixture-private-ticket')
    expect(fetchText).not.toHaveBeenCalled()
    expect(fetchBytes).not.toHaveBeenCalled()
    expect(runYtDlp).not.toHaveBeenCalled()
  })

  it('keeps API endpoints fixed while accepting a resolver-produced CDN on a non-standard port', async () => {
    const result = parseHuyaPage(page({}, [sampleLine({ sFlvUrl: 'https://custom-cdn.example:8443/src' })]), '123456')
    expect(result).toMatchObject({ ok: true, lines: [{ base: 'https://custom-cdn.example:8443/src' }] })
    expect(parseHuyaPage(page({}, [sampleLine({ sFlvUrl: 'http://custom-cdn.example:8000/src' })]), '123456'))
      .toMatchObject({ ok: true, lines: [{ base: 'http://custom-cdn.example:8000/src' }] })
  })
  it.each(['Ex', 'AntiCode'])('omits ratio for original quality and retains nonzero ratios with %s tokens', async source => {
    for (const quality of [undefined, '0', '8000']) {
      const result = await resolveHuya('123456', deps({ quality,
        fetchBytes: source === 'Ex' ? async () => Buffer.from(golden.response, 'hex') : undefined,
      }))
      expect(result).toMatchObject({ ok: true, stream: { quality: quality ?? '0' } })
      if (!result.ok) return
      const url = new URL(result.stream.url)
      expect(url.searchParams.get('codec')).toBe('264')
      expect(url.searchParams.get('ratio')).toBe(quality === '8000' ? '8000' : null)
      expect(result.stream.notes).toEqual([])
    }
  })
  it.each([undefined, '14000', '4000'])('resolves the requested AVC quality %s when the page tags 2K as HEVC', async quality => {
    const fetchText = async () => page({}, [sampleLine()], [
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
      { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1 },
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 1 },
      { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0 },
      { iBitRate: 2000, sDisplayName: '超清', iCodecType: 0 },
    ])
    const result = await resolveHuya('123456', deps({ fetchText, quality }))
    const selected = quality ?? '14000'
    expect(result).toMatchObject({ ok: true, stream: { quality: selected, qualities: [
      { id: '20000', label: '4K', videoCodec: 'hevc' },
      { id: '14100', label: '2K HDR', videoCodec: 'hevc', hdr: true },
      { id: '14000', label: '2K' },
      { id: '0', label: '原画', videoCodec: 'hevc' },
      { id: '4000', label: '蓝光4M' }, { id: '2000', label: '超清' },
    ] } })
    if (!result.ok) return
    const url = new URL(result.stream.url)
    expect(url.searchParams.get('codec')).toBe('264')
    expect(url.searchParams.get('ratio')).toBe(selected)
  })
  it.each([['0', null], ['14100', '14200']] as const)('requests HEVC with the CDN ratio for tier %s', async (quality, ratio) => {
    const fetchText = async () => page({}, [sampleLine()], [
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 1, iHEVCBitRate: 0 },
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1, iHEVCBitRate: 14200 },
    ])
    const result = await resolveHuya('123456', deps({ fetchText, quality }))
    expect(result).toMatchObject({ ok: true, stream: { quality, qualities: [
      { id: '0', label: '原画', videoCodec: 'hevc' },
      { id: '14100', label: '2K HDR', videoCodec: 'hevc', hdr: true },
    ] } })
    if (!result.ok) return
    expect(result.stream.qualities?.every(option => !('hevcRatio' in option))).toBe(true)
    const url = new URL(result.stream.url)
    expect(url.searchParams.get('codec')).toBe('265')
    expect(url.searchParams.get('ratio')).toBe(ratio)
  })
  it('uses only the matching HEVC format and its codec ratio during extractor fallback', async () => {
    const fetchText = async () => page({}, [], [{ iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1, iHEVCBitRate: 14200 }])
    const runYtDlp = async () => ({ formats: [
      { url: 'https://fallback.flv.huya.com/avc.flv?wsSecret=fixture&ratio=14200', vcodec: 'avc1' },
      { url: 'https://fallback.flv.huya.com/wrong.flv?wsSecret=fixture&ratio=14100', vcodec: 'hevc' },
      { url: 'https://fallback.flv.huya.com/hdr.flv?wsSecret=fixture&ratio=14200', vcodec: 'hevc' },
    ] })
    const result = await resolveHuya('123456', deps({ fetchText, runYtDlp, quality: '14100' }))
    expect(result).toMatchObject({ ok: true, stream: { quality: '14100', url: 'https://fallback.flv.huya.com/hdr.flv?wsSecret=fixture&ratio=14200&codec=265' } })
  })
  it('uses WUP Ex before AntiCode, selects the highest-priority eligible line and never probes media', async () => {
    const fetchBytes = vi.fn(async () => Buffer.from(golden.response, 'hex'))
    const fetchText = vi.fn(async () => fixture('live'))
    const runYtDlp = vi.fn()
    const proxify = vi.fn(url => url)
    const result = await resolveHuya('123456', deps({ fetchBytes, fetchText, runYtDlp, proxify, quality: '8000' }))
    expect(result).toMatchObject({ ok: true, stream: { platform: 'huya', channel: '123456', sourceRoom: '123456', kind: 'progressive', quality: '8000', headers: { Referer: 'https://www.huya.com/' } } })
    if (!result.ok) return
    const url = new URL(result.stream.url)
    expect(url.origin).toBe('https://high.flv.huya.com')
    expect(url.pathname).toBe('/src/example-stream.flv')
    expect(url.searchParams.get('codec')).toBe('264')
    expect(url.searchParams.get('ratio')).toBe('8000')
    expect(result.stream.notes).toEqual([])
    expect(result.stream.danmakuRoom).toBeUndefined()
    expect(JSON.stringify(result.stream.notes)).not.toMatch(/wsSecret|abc123|Cookie/)
    expect(fetchBytes).toHaveBeenCalledExactlyOnceWith('https://wup.huya.com', expect.objectContaining({ method: 'POST', body: expect.any(Uint8Array), headers: expect.objectContaining({ Referer: 'https://www.huya.com/', 'Content-Type': 'application/octet-stream' }) }))
    expect(fetchText).toHaveBeenCalledExactlyOnceWith('https://www.huya.com/123456', expect.any(Object))
    expect(proxify).toHaveBeenCalledExactlyOnceWith(result.stream.url)
    expect(runYtDlp).not.toHaveBeenCalled()
  })
  it('resolves a string room to its numeric page before signing or fetching WUP metadata', async () => {
    const events: string[] = []
    const fetchText = vi.fn(async (url: string) => { events.push(url); return url.endsWith('/example-room') ? fixture('alias') : fixture('live') })
    const fetchBytes = vi.fn(async () => { events.push('WUP'); return Buffer.from(golden.response, 'hex') })
    expect(await resolveHuya('www.huya.com/example-room', deps({ fetchText, fetchBytes }))).toMatchObject({ ok: true, stream: { channel: '123456', sourceRoom: '123456' } })
    expect(events).toEqual(['https://www.huya.com/example-room', 'https://www.huya.com/123456', 'WUP'])
  })
  it.each(['unavailable', 'malformed', 'missing'])('falls back from %s Ex to the page AntiCode', async mode => {
    const fetchBytes = mode === 'missing' ? undefined : vi.fn(async () => {
      if (mode === 'unavailable') throw new Error('Cookie: PRIVATE https://signed.huya.com/x?wsSecret=PRIVATE')
      return new Uint8Array([0, 1, 2])
    })
    const runYtDlp = vi.fn()
    const result = await resolveHuya('123456', deps({ fetchBytes, runYtDlp }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream.notes).toEqual([])
    expect(new URL(result.stream.url).searchParams.get('wsSecret')).toBe('f07971aeb7e7c3df1738dc5b20b5f68d')
    expect(runYtDlp).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  })
  it('tries the next eligible line with new token metadata before invoking yt-dlp', async () => {
    const fetchBytes = vi.fn(async () => { throw new Error('Unavailable WUP') })
    const runYtDlp = vi.fn()
    const result = await resolveHuya('123456', deps({ fetchText: async () => page({}, [sampleLine({ sFlvAntiCode: 'invalid' }), sampleLine({ sCdnType: 'AL', iWebPriorityRate: 10, sFlvUrl: 'http://low.flv.huya.com/src' })]), fetchBytes, runYtDlp }))
    expect(result.ok && result.stream.url).toMatch(/^https:\/\/low\.flv\.huya\.com\//)
    expect(result.ok && result.stream.notes).toEqual([])
    expect(fetchBytes).toHaveBeenCalledTimes(2)
    expect(runYtDlp).not.toHaveBeenCalled()
  })
  it('uses yt-dlp only after Ex and all AntiCodes fail, enforcing HTTPS/H264 and keeping the room canonical', async () => {
    const events: string[] = []
    const runYtDlp = vi.fn(async (url: string) => {
      events.push('yt-dlp')
      expect(url).toBe('https://www.huya.com/123456')
      return { is_live: true, formats: [
        { url: 'https://unsafe.invalid/live.flv?wsSecret=PRIVATE', vcodec: 'h264' },
        { url: 'https://fallback.flv.huya.com/live.flv?wsSecret=PRIVATE&ratio=8000', vcodec: 'hevc' },
        { url: 'http://fallback.flv.huya.com/live.flv?wsSecret=PRIVATE&ratio=8000', vcodec: 'avc1' },
      ] }
    })
    const result = await resolveHuya('123456', deps({ quality: '8000', fetchText: async () => page({}, [sampleLine({ sFlvAntiCode: 'invalid' })], [{ iBitRate: 8000, sDisplayName: '蓝光' }]),
      fetchBytes: async () => { events.push('Ex'); throw new Error('Unavailable WUP') }, runYtDlp }))
    expect(result).toMatchObject({ ok: true, stream: { quality: '8000', headers: { Referer: 'https://www.huya.com/' } } })
    if (!result.ok) return
    expect(result.stream.url).toBe('https://fallback.flv.huya.com/live.flv?wsSecret=PRIVATE&ratio=8000&codec=264')
    expect(result.stream.notes).toEqual([])
    expect(result.stream.danmakuRoom).toBeUndefined()
    expect(events).toEqual(['Ex', 'yt-dlp'])
  })
  it.each([
    { quality: undefined, incomingRatio: '', expectedRatio: null },
    { quality: '0', incomingRatio: '', expectedRatio: null },
    { quality: '0', incomingRatio: '&ratio=0', expectedRatio: null },
    { quality: '8000', incomingRatio: '&ratio=8000', expectedRatio: '8000' },
  ])('preserves selected quality $quality in yt-dlp fallback without sending ratio=0', async ({ quality, incomingRatio, expectedRatio }) => {
    const result = await resolveHuya('123456', deps({ quality, fetchText: async () => page({}, [], [{ iBitRate: 0 }, { iBitRate: 8000 }]), runYtDlp: async () => ({
      formats: [
        { url: 'https://fallback.flv.huya.com/wrong.flv?wsSecret=fixture&ratio=4000', vcodec: 'h264' },
        { url: `https://fallback.flv.huya.com/live.flv?wsSecret=fixture${incomingRatio}`, vcodec: 'h264' },
      ],
    }) }))
    expect(result).toMatchObject({ ok: true, stream: { quality: quality ?? '0' } })
    if (!result.ok) return
    const url = new URL(result.stream.url)
    expect(url.pathname).toBe('/live.flv')
    expect(url.searchParams.get('codec')).toBe('264')
    expect(url.searchParams.get('ratio')).toBe(expectedRatio)
  })
  it.each([undefined, '0', '8000'])('rejects yt-dlp formats that do not match selected quality %s', async quality => {
    const result = await resolveHuya('123456', deps({ quality, fetchText: async () => page({}, [], [{ iBitRate: 0 }, { iBitRate: 8000 }]), runYtDlp: async () => ({
      formats: [{ url: 'https://fallback.flv.huya.com/live.flv?wsSecret=fixture&ratio=4000', vcodec: 'h264' }],
    }) }))
    expect(result).toMatchObject({ ok: false, failure: { code: 'needs-manual-url' } })
  })
  it.each([
    ['not live diagnostic', 'not-live'], ['Forbidden diagnostic Cookie: SECRET', 'restricted'],
    ['request failed https://signed.huya.com/x.flv?wsSecret=PRIVATE Cookie: SECRET', 'upstream-error'],
  ])('sanitizes every extractor error while classifying failure as %s', async (diagnostic, code) => {
    const loggers = (['error', 'warn', 'info', 'log'] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}))
    try {
      const result = await resolveHuya('123456', deps({ fetchText: async () => page({}, [sampleLine({ sFlvAntiCode: 'invalid' })]), runYtDlp: async () => { throw new Error(diagnostic) } }))
      expect(result).toMatchObject({ ok: false, failure: { code, message: expect.stringContaining('虎牙'), hint: expect.any(String) } })
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE|SECRET/)
      if (!result.ok) expect(result.failure.detail?.message).toBeDefined()
      for (const logger of loggers) expect(logger).not.toHaveBeenCalled()
    } finally { for (const logger of loggers) logger.mockRestore() }
  })
  it.each([false, { is_live: false }, { live_status: 'was_live' }, { title: '回放示例赛事' }])('rejects an unusable extractor response %j', async metadata => {
    const result = await resolveHuya('123456', deps({ fetchText: async () => page({}, []), runYtDlp: async () => metadata }))
    expect(result).toMatchObject({ ok: false, failure: { code: metadata === false ? 'needs-manual-url' : 'not-live' } })
  })
  it('accepts nullable fields from the real yt-dlp projection after the page confirms a live room', async () => {
    const result = await resolveHuya('123456', deps({ fetchText: async () => page({}, []), runYtDlp: async () => ({
      is_live: null, live_status: null, formats: [{ vcodec: null, acodec: null,
        url: 'https://fallback.flv.huya.com/live.flv?wsSecret=fixture' }],
    }) }))
    expect(result).toMatchObject({ ok: true, stream: { platform: 'huya', quality: '0', notes: [] } })
  })
  it('reports missing backup tools and never forwards page request diagnostics', async () => {
    expect(await resolveHuya('123456', deps({ fetchText: async () => page({}, []) }))).toMatchObject({ ok: false, failure: { code: 'needs-manual-url' } })
    const result = await resolveHuya('123456', deps({ fetchText: async () => { throw new Error('Cookie: SECRET signed.huya.com/?wsSecret=PRIVATE') } }))
    expect(result).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
    expect(JSON.stringify(result)).not.toMatch(/SECRET|PRIVATE/)
  })
  it.each(['-1', '1.5', '1000001', 'x', '0\n', '1'.repeat(128), '9000'])('rejects invalid or unavailable quality %j without WUP or extractor requests', async quality => {
    const fetchBytes = vi.fn()
    const runYtDlp = vi.fn()
    expect(await resolveHuya('123456', deps({ quality, fetchBytes, runYtDlp }))).toMatchObject({ ok: false, failure: { code: 'unsupported-url' } })
    expect(fetchBytes).not.toHaveBeenCalled()
    expect(runYtDlp).not.toHaveBeenCalled()
  })
  it.each(['offline', 'replay', 'not-found', 'restricted', 'malformed'])('never invokes token or extractor fallback for a %s room', async name => {
    const fetchBytes = vi.fn()
    const runYtDlp = vi.fn()
    expect((await resolveHuya('123456', deps({ fetchText: async () => fixture(name), fetchBytes, runYtDlp }))).ok).toBe(false)
    expect(fetchBytes).not.toHaveBeenCalled()
    expect(runYtDlp).not.toHaveBeenCalled()
  })

  it('parses room titles containing &quot; and escaped quotes without corrupting JSON and accepts quality=auto', async () => {
    const quotedHtml = page({ introduction: 'CS2 &quot;Major&quot; "Grand Final"' }, [sampleLine()])
    const parsed = parseHuyaPage(quotedHtml, '123456')
    expect(parsed.ok).toBe(true)
    const resolved = await resolveHuya('123456', deps({ quality: 'auto', fetchText: async () => quotedHtml }))
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.stream.quality).toBe('0')
  })

  it.each([undefined, 'auto'] as const)('avoids AVC/compact 4K and VIP/paid tiers during automatic selection (%s) while keeping explicit ID selection and availableQualities', async quality => {
    const fetchText = async () => page({}, [
      sampleLine({ sCdnType: 'TX', iWebPriorityRate: 100, sFlvUrl: 'http://high.flv.huya.com/src' }),
      sampleLine({ sCdnType: 'AL', iWebPriorityRate: 10, sFlvUrl: 'http://low.flv.huya.com/src' }),
    ], [
      { iBitRate: 22000, sDisplayName: '4KVIP', iCodecType: 0 },
      { iBitRate: 21500, sDisplayName: 'HDR4K', iCodecType: 1 },
      { iBitRate: 21200, sDisplayName: 'UHD4K', iCodecType: 0 },
      { iBitRate: 21000, sDisplayName: '4KHDR', iCodecType: 1 },
      { iBitRate: 20500, sDisplayName: '2160pHDR', iCodecType: 1 },
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 0 },
      { iBitRate: 16000, sDisplayName: '蓝光付费', iCodecType: 0 },
      { iBitRate: 12000, sDisplayName: '蓝光12M', iCodecType: 0, iNeedVip: 1 },
      { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1 },
      { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0 },
    ])
    const autoResult = await resolveHuya('123456', deps({ fetchText, quality }))
    expect(autoResult).toMatchObject({ ok: true, stream: { quality: '14000', inputContainer: 'flv', cdnLineCount: 2 } })
    if (autoResult.ok) {
      expect(new URL(autoResult.stream.url).hostname).toBe('high.flv.huya.com')
      expect(new URL(autoResult.stream.url).searchParams.get('ratio')).toBe('14000')
      expect(new URL(autoResult.stream.url).searchParams.get('codec')).toBe('264')
    }
    const secondLine = await resolveHuya('123456', deps({ fetchText, quality, lineAttempt: 1 }))
    expect(secondLine.ok && new URL(secondLine.stream.url).hostname).toBe('low.flv.huya.com')

    const explicit4k = await resolveHuya('123456', deps({ fetchText, quality: '22000' }))
    expect(explicit4k).toMatchObject({ ok: true, stream: { quality: '22000' } })
    if (explicit4k.ok) expect(new URL(explicit4k.stream.url).searchParams.get('ratio')).toBe('22000')

    const vanished = await resolveHuya('123456', deps({ fetchText, quality: '99999' }))
    expect(vanished).toMatchObject({
      ok: false,
      failure: { code: 'unsupported-url', availableQualities: expect.arrayContaining([expect.objectContaining({ id: '14000' })]) },
    })
  })

  it('handles reverse compact 4K labels, excludes 非会员 from VIP, and treats SDR2K / 2K SDR as AVC', () => {
    const parsed = parseHuyaQualities([
      { iBitRate: 21500, sDisplayName: 'HDR4K', iCodecType: 1 },
      { iBitRate: 21200, sDisplayName: 'UHD4K', iCodecType: 0 },
      { iBitRate: 21100, sDisplayName: 'VIP4K', iCodecType: 0 },
      { iBitRate: 21050, sDisplayName: 'HDR2160p', iCodecType: 1 },
      { iBitRate: 14500, sDisplayName: '非会员原画', iCodecType: 0 },
      { iBitRate: 14000, sDisplayName: 'SDR2K', iCodecType: 1 },
      { iBitRate: 13900, sDisplayName: '2K SDR', iCodecType: 1 },
    ])
    expect(parsed.find(q => q.id === '21500')).toMatchObject({ height: 2160, videoCodec: 'hevc', hdr: true })
    expect(parsed.find(q => q.id === '21200')).toMatchObject({ height: 2160 })
    expect(parsed.find(q => q.id === '21100')).toMatchObject({ height: 2160, vip: true })
    expect(parsed.find(q => q.id === '21050')).toMatchObject({ height: 2160, hdr: true })
    expect(parsed.find(q => q.id === '21200')?.vip).toBeUndefined()
    expect(parsed.find(q => q.id === '14500')?.vip).toBeUndefined()
    expect(isHuyaRestrictedQuality(parsed.find(q => q.id === '14500')!)).toBe(false)
    expect(parsed.find(q => q.id === '14000')?.videoCodec).toBeUndefined()
    expect(parsed.find(q => q.id === '13900')?.videoCodec).toBeUndefined()
  })

  it('indexes lineAttempt strictly across signable CDN lines so an unsignable leading line never repeats CDN B', async () => {
    const html = page({}, [
      sampleLine({ sCdnType: 'BAD', iWebPriorityRate: 400, sFlvUrl: 'http://cdn-a.flv.huya.com/src', sFlvAntiCode: 'invalid' }),
      sampleLine({ sCdnType: 'TX', iWebPriorityRate: 300, sFlvUrl: 'http://cdn-b.flv.huya.com/src' }),
      sampleLine({ sCdnType: 'AL', iWebPriorityRate: 200, sFlvUrl: 'http://cdn-c.flv.huya.com/src' }),
      sampleLine({ sCdnType: 'WS', iWebPriorityRate: 100, sFlvUrl: 'http://cdn-d.flv.huya.com/src' }),
    ])
    const hosts: string[] = []
    for (const lineAttempt of [0, 1, 2]) {
      const result = await resolveHuya('123456', deps({ fetchText: async () => html, lineAttempt }))
      expect(result).toMatchObject({ ok: true, stream: { cdnLineCount: 3 } })
      if (result.ok) hosts.push(new URL(result.stream.url).hostname)
    }
    expect(hosts).toEqual(['cdn-b.flv.huya.com', 'cdn-c.flv.huya.com', 'cdn-d.flv.huya.com'])
  })

  it('avoids 4K/VIP in HEVC-only rooms during automatic selection and prefers SDR over HDR', async () => {
    const hevcOnlyWithOrigin = async () => page({}, [sampleLine()], [
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 1 },
    ])
    const pickedOrigin = await resolveHuya('123456', deps({ fetchText: hevcOnlyWithOrigin }))
    expect(pickedOrigin).toMatchObject({ ok: true, stream: { quality: '0', videoCodec: 'hevc' } })

    const hevcOnlyHdrAnd4k = async () => page({}, [sampleLine()], [
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
    ])
    const pickedHdr = await resolveHuya('123456', deps({ fetchText: hevcOnlyHdrAnd4k }))
    expect(pickedHdr).toMatchObject({ ok: true, stream: { quality: '14100', videoCodec: 'hevc' } })

    const only4k = async () => page({}, [sampleLine()], [
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 0 },
    ])
    const fallback4k = await resolveHuya('123456', deps({ fetchText: only4k }))
    expect(fallback4k).toMatchObject({ ok: true, stream: { quality: '20000' } })
  })

  it('deduplicates CDN tags sharing the same normalized media endpoint and supports excludeEndpoints', async () => {
    const html = page({}, [
      sampleLine({ sCdnType: 'TX', iWebPriorityRate: 300, sFlvUrl: 'http://shared.flv.huya.com/src/', sStreamName: 'same-stream' }),
      sampleLine({ sCdnType: 'AL', iWebPriorityRate: 200, sFlvUrl: 'https://SHARED.flv.huya.com/src', sStreamName: 'same-stream' }),
      sampleLine({ sCdnType: 'WS', iWebPriorityRate: 100, sFlvUrl: 'http://backup.flv.huya.com/src', sStreamName: 'same-stream' }),
    ])
    const hosts: string[] = []
    for (const lineAttempt of [0, 1]) {
      const result = await resolveHuya('123456', deps({ fetchText: async () => html, lineAttempt }))
      expect(result).toMatchObject({ ok: true, stream: { cdnLineCount: 2 } })
      if (result.ok) hosts.push(new URL(result.stream.url).hostname)
    }
    expect(hosts).toEqual(['shared.flv.huya.com', 'backup.flv.huya.com'])

    // Excluding both normalized endpoints fails fast with huya-no-untried-cdn instead of looping.
    const exhausted = await resolveHuya('123456', deps({
      fetchText: async () => html,
      excludeEndpoints: new Set([
        'https://shared.flv.huya.com/src/same-stream.flv',
        'https://backup.flv.huya.com/src/same-stream.flv',
      ]),
    }))
    expect(exhausted).toMatchObject({ ok: false, failure: { reason: 'huya-no-untried-cdn' } })
  })

  it('counts WUP-signable backup endpoints in cdnLineCount and rotates across B -> C -> D', async () => {
    const wupBytes = Buffer.from(golden.response, 'hex')
    const fetchBytes = vi.fn(async () => new Uint8Array(wupBytes))
    const html = page({}, [
      sampleLine({ sCdnType: 'TX', iWebPriorityRate: 300, sFlvUrl: 'http://cdn-b.flv.huya.com/src', sStreamName: 'stream-b' }),
      sampleLine({ sCdnType: 'AL', iWebPriorityRate: 200, sFlvUrl: 'http://cdn-c.flv.huya.com/src', sStreamName: 'stream-c', sFlvAntiCode: 'invalid' }),
      sampleLine({ sCdnType: 'WS', iWebPriorityRate: 100, sFlvUrl: 'http://cdn-d.flv.huya.com/src', sStreamName: 'stream-d', sFlvAntiCode: 'invalid' }),
    ])
    const hosts: string[] = []
    for (const lineAttempt of [0, 1, 2]) {
      const result = await resolveHuya('123456', deps({ fetchText: async () => html, fetchBytes, lineAttempt }))
      expect(result).toMatchObject({ ok: true, stream: { cdnLineCount: 3 } })
      if (result.ok) hosts.push(new URL(result.stream.url).hostname)
    }
    expect(hosts).toEqual(['cdn-b.flv.huya.com', 'cdn-c.flv.huya.com', 'cdn-d.flv.huya.com'])
    expect(fetchBytes.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('normalizes multi-trailing-slash CDN base paths so resolved URLs match excludeEndpoints cleanly', async () => {
    const html = page({}, [
      sampleLine({ sCdnType: 'TX', iWebPriorityRate: 300, sFlvUrl: 'http://multi.flv.huya.com/src///', sStreamName: 'slash-stream' }),
      sampleLine({ sCdnType: 'AL', iWebPriorityRate: 200, sFlvUrl: 'https://multi.flv.huya.com/src', sStreamName: 'slash-stream' }),
    ])
    const first = await resolveHuya('123456', deps({ fetchText: async () => html }))
    expect(first).toMatchObject({ ok: true, stream: { cdnLineCount: 1 } })
    if (!first.ok) return
    expect(new URL(first.stream.url).pathname).toBe('/src/slash-stream.flv')
    const endpoint = normalizeHuyaEndpoint(first.stream.url)
    expect(endpoint).toBe('https://multi.flv.huya.com/src/slash-stream.flv')
    const excluded = await resolveHuya('123456', deps({
      fetchText: async () => html,
      excludeEndpoints: new Set([endpoint]),
    }))
    expect(excluded).toMatchObject({ ok: false, failure: { reason: 'huya-no-untried-cdn' } })
  })

  it('auto-selects high-bitrate HEVC origin/10M tiers instead of dropping to 4M AVC in tournament rooms while still skipping 4K/VIP', async () => {
    const tournamentQualities = [
      { iBitRate: 22000, sDisplayName: '4KVIP', iCodecType: 1 },
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
      { iBitRate: 16000, sDisplayName: '蓝光16M', iCodecType: 1, iNeedVip: 1 },
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
      { iBitRate: 10000, sDisplayName: '蓝光10M', iCodecType: 1 },
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 1 },
      { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0 },
      { iBitRate: 2000, sDisplayName: '超清', iCodecType: 0 },
    ]
    const parsed = parseHuyaQualities(tournamentQualities)
    expect(orderHuyaFallbackQualities(parsed, new Set(), false).map(option => option.id)).toEqual([
      '10000', '0', '14100', '4000', '2000',
    ])
    expect(orderHuyaFallbackQualities(parsed, new Set(), true).map(option => option.id)).toEqual([
      '10000', '0', '14100', '4000', '2000', '22000', '20000', '16000',
    ])

    const autoResult = await resolveHuya('123456', deps({
      fetchText: async () => page({}, [sampleLine()], tournamentQualities),
    }))
    expect(autoResult).toMatchObject({ ok: true, stream: { quality: '10000', videoCodec: 'hevc' } })
    if (autoResult.ok) {
      expect(new URL(autoResult.stream.url).searchParams.get('codec')).toBe('265')
      expect(new URL(autoResult.stream.url).searchParams.get('ratio')).toBe('10000')
    }

    // HEVC origin (0) alone above 4M AVC must pick HEVC origin (0), not 4M AVC.
    const originHevcRoom = await resolveHuya('123456', deps({
      quality: 'auto',
      fetchText: async () => page({}, [sampleLine()], [
        { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
        { iBitRate: 0, sDisplayName: '原画', iCodecType: 1 },
        { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0 },
      ]),
    }))
    expect(originHevcRoom).toMatchObject({ ok: true, stream: { quality: '0', videoCodec: 'hevc' } })
    if (originHevcRoom.ok) {
      expect(new URL(originHevcRoom.stream.url).searchParams.get('codec')).toBe('265')
      expect(new URL(originHevcRoom.stream.url).searchParams.get('ratio')).toBeNull()
    }
  })

  it('prefers non-restricted (non-4K/non-VIP) and SDR HEVC over HDR HEVC when deduplicating identical bitrates', () => {
    expect(parseHuyaQualities([
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2160p SDR', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2K 高帧', iCodecType: 1 },
      { iBitRate: 8000, sDisplayName: '蓝光8M', iCodecType: 0, iNeedVip: 1 },
      { iBitRate: 8000, sDisplayName: '蓝光8M', iCodecType: 1 },
    ])).toEqual([
      { id: '14100', label: '2K 高帧', videoCodec: 'hevc', hevcRatio: 14100 },
      { id: '8000', label: '蓝光8M', videoCodec: 'hevc', hevcRatio: 8000 },
    ])
    // Restricted 2160p SDR must never overwrite non-restricted 2K HDR at the same bitrate.
    expect(parseHuyaQualities([
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2160p SDR', iCodecType: 1 },
    ])).toEqual([
      { id: '14100', label: '2K HDR', videoCodec: 'hevc', hevcRatio: 14100, hdr: true },
    ])
  })

  it('rejects loopback/private CDN hosts and scopes resolved Huya streams as public children', async () => {
    expect(parseHuyaPage(page({}, [sampleLine({ sFlvUrl: 'http://127.0.0.1:8080/src' })]), '123456'))
      .toMatchObject({ ok: true, lines: [] })
    const result = await resolveHuya('123456', deps())
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.stream.mediaAccess?.entry).toBe(false)
      expect(result.stream.mediaAccess?.scope.permits(new URL('http://127.0.0.1/live.flv'), ['127.0.0.1'], false)).toBe(false)
    }
  })

  it('extracts broadcaster streamerName from Huya profile/live metadata and preserves vanity slug displayRoom', async () => {
    const htmlWithNick = page({ profileRoom: 825801 }, [sampleLine()])
      + '<script>var TT_PROFILE_INFO = {"nick":"完美世界电竞频道一"};</script>'
    const byId = await resolveHuya('825801', deps({ fetchText: async () => htmlWithNick }))
    expect(byId).toMatchObject({
      ok: true,
      stream: {
        label: '虎牙 完美世界电竞频道一',
        streamerName: '完美世界电竞频道一',
        sourceRoom: '825801',
      },
    })

    const bySlug = await resolveHuya('https://www.huya.com/kpl', deps({ fetchText: async () => htmlWithNick }))
    expect(bySlug).toMatchObject({
      ok: true,
      stream: {
        label: '虎牙 完美世界电竞频道一',
        streamerName: '完美世界电竞频道一',
        displayRoom: 'kpl',
        sourceRoom: '825801',
      },
    })
  })

  it('auto-selects non-VIP 4K when preferHighestQuality=true (skipping VIP 4K), keeps conservative selection when false, and preserves 2K>origin on 4K fallback', async () => {
    const roomWith4k = async () => page({}, [sampleLine()], [
      { iBitRate: 22000, sDisplayName: '4KVIP', iCodecType: 1 },
      { iBitRate: 20000, sDisplayName: '4K', iCodecType: 1 },
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 0 },
    ])
    const highest = await resolveHuya('825801', deps({ preferHighestQuality: true, fetchText: roomWith4k }))
    expect(highest).toMatchObject({ ok: true, stream: { quality: '20000', videoCodec: 'hevc' } })
    if (highest.ok) {
      expect(highest.stream.qualities?.find(q => q.id === '20000')?.vip).toBeUndefined()
      expect(highest.stream.qualities?.find(q => q.id === '22000')?.vip).toBe(true)
      // Fallback off 4K with preferHigherRes=true skips all 4K/VIP tiers while ranking 2K HDR above origin.
      expect(orderHuyaFallbackQualities(highest.stream.qualities ?? [], new Set(['20000']), false, false, true).map(q => q.id))
        .toEqual(['14100', '0'])
      expect(orderHuyaFallbackQualities(highest.stream.qualities ?? [], new Set(['20000']), false, false, false).map(q => q.id))
        .toEqual(['0', '14100'])
    }

    const conservative = await resolveHuya('825801', deps({ preferHighestQuality: false, fetchText: roomWith4k }))
    expect(conservative).toMatchObject({ ok: true, stream: { quality: '0' } })
    if (conservative.ok) expect(conservative.stream.videoCodec).toBeUndefined()

    // When a room reuses the same iBitRate for 4K HEVC and normal AVC, preferHighestQuality=true must not clobber the AVC tier.
    const sameRateRoom = async () => page({}, [sampleLine()], [
      { iBitRate: 0, sDisplayName: '4K', iCodecType: 1, iHEVCBitRate: 20000 },
      { iBitRate: 0, sDisplayName: '原画', iCodecType: 0 },
    ])
    const sameRateResolved = await resolveHuya('825801', deps({ preferHighestQuality: true, fetchText: sameRateRoom }))
    expect(sameRateResolved).toMatchObject({ ok: true, stream: { quality: '0' } })
    if (sameRateResolved.ok) expect(sameRateResolved.stream.videoCodec).toBeUndefined()

    // Compact mode ranks remaining lightweight AVC tiers (4000, 2000) ahead of 原画 (0) and HEVC.
    const compactOrder = orderHuyaFallbackQualities([
      { id: '0', label: '原画' },
      { id: '4000', label: '蓝光4M' },
      { id: '2000', label: '超清' },
      { id: '8000', label: '蓝光8M', videoCodec: 'hevc' },
    ], new Set(['4000']), false, false, false, true)
    expect(compactOrder.map(item => item.id)).toEqual(['2000', '0', '8000'])
  })
})
