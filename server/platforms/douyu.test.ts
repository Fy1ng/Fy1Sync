import { describe, expect, it, vi } from 'vitest'
import { StreamFailureError } from '../networkFailure'
import { buildDouyuAuth, parseDouyuCdns, parseDouyuQualities, resolveDouyu, type DouyuEncryption } from './douyu'
import { detectPlatform, looksLikeDirectMedia, resolveStream } from './index'
import type { ResolverDeps } from './types'

const encryption: DouyuEncryption = { rand_str: 'seed', key: 'key', enc_time: 3, is_special: 0, enc_data: 'opaque-encryption-data' }
const multirates = [{ name: '原画2K60', rate: 0 }, { name: '蓝光4M', rate: 4 }, { name: '超清', rate: 3 }, { name: '高清', rate: 2 }]
const play = { error: 0, data: { rtmp_url: 'http://media.douyucdn.invalid/live', rtmp_live: '9999.flv?signature=fixture', rate: 0, multirates } }

function deps(overrides: Partial<ResolverDeps> = {}): ResolverDeps {
  return { resolveDouyuRoom: async input => ({ ok: true, identity: { room: input, inputRoom: input } }), fetchJson: async (url) => url.includes('getEncryption') ? { error: 0, data: encryption } : play, fetchText: vi.fn(), proxify: (url) => url, now: () => 1_792_257_600_000, ...overrides }
}

describe('Douyu iterated MD5 auth fixed vectors', () => {
  it.each([
    [0, 0, '30a001464ed490f5a42d271f2d8936e4'], [0, 1, 'e63f9e2eb526a157c797fcd143262499'],
    [1, 0, '5e03252d65d9414591567bff8d8abf05'], [1, 1, 'ca28c4f4601e1d239c6568ac571462f6'],
    [3, 0, 'e1f1bad6a0af372bf8779cbaaa5f0689'], [3, 1, '6e95aca4de205c758d8a05ee523b63c9'],
  ])('rounds=%i special=%i', (enc_time, is_special, expected) => {
    expect(buildDouyuAuth('9999', 1_792_257_600, { ...encryption, enc_time, is_special })).toBe(expected)
  })
})

describe('Douyu PC play API', () => {
  it('retains only a bounded CDN identity for main-process viewing statistics', async () => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async url => url.includes('getEncryption')
      ? { error: 0, data: encryption } : { ...play, data: { ...play.data, rtmp_cdn: 'tct-h5' } } }))
    expect(result).toMatchObject({ ok: true, stream: { douyuWatchCdn: 'tct-h5' } })
    const invalid = await resolveDouyu('9999', deps({ fetchJson: async url => url.includes('getEncryption')
      ? { error: 0, data: encryption } : { ...play, data: { ...play.data, rtmp_cdn: 'https://private.invalid/path?token=fixture' } } }))
    expect(invalid.ok && invalid.stream.douyuWatchCdn).toBeUndefined()
  })

  it('builds seed and signed play requests using the cookie did, preserving HTTP FLV and Referer', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const cookie = 'dy_did=abcdef0123456789abcdef0123456789; auth=private-cookie'
    const result = await resolveDouyu('9999', deps({ douyuCookie: cookie, quality: '4', fetchJson: async (url, init) => {
      requests.push({ url, init })
      return url.includes('getEncryption') ? { error: 0, data: encryption } : { ...play, data: { ...play.data, rate: 4 } }
    } }))
    expect(requests).toHaveLength(2)
    expect(requests[0]?.url).toBe('https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=abcdef0123456789abcdef0123456789')
    expect(requests[1]?.url).toBe('https://www.douyu.com/lapi/live/getH5PlayV1/9999')
    expect(requests[1]?.init).toMatchObject({ method: 'POST', headers: { Cookie: cookie, Referer: 'https://www.douyu.com/', 'Content-Type': 'application/x-www-form-urlencoded' } })
    const body = new URLSearchParams(String(requests[1]?.init?.body))
    expect(Object.fromEntries(body)).toEqual({ enc_data: 'opaque-encryption-data', tt: '1792257600', did: 'abcdef0123456789abcdef0123456789', auth: 'e1f1bad6a0af372bf8779cbaaa5f0689', cdn: '', rate: '4', hevc: '0', fa: '0', ive: '0' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stream).toMatchObject({ platform: 'douyu', kind: 'progressive', quality: '4', danmakuRoom: '9999', headers: { Referer: 'https://www.douyu.com/' } })
    expect(result.stream.url).toBe('http://media.douyucdn.invalid/live/9999.flv?signature=fixture')
    expect(result.stream.qualities).toEqual(multirates.map((item) => ({ id: String(item.rate), label: item.name })))
    expect(JSON.stringify(result)).not.toContain('private-cookie')
    expect(JSON.stringify(result)).not.toContain('abcdef0123456789abcdef0123456789')
  })

  it('uses fresh tt after obtaining each seed and re-requests play for a quality change', async () => {
    let clock = 1_792_257_600_000
    const bodies: URLSearchParams[] = []
    const d = deps({ now: () => clock, fetchJson: async (url, init) => {
      if (url.includes('getEncryption')) { clock += 2_000; return { error: 0, data: encryption } }
      bodies.push(new URLSearchParams(String(init?.body)))
      return play
    } })
    await resolveDouyu('9999', { ...d, quality: '0' })
    await resolveDouyu('9999', { ...d, quality: '3' })
    expect(bodies.map((body) => body.get('tt'))).toEqual(['1792257602', '1792257604'])
    expect(bodies.map((body) => body.get('rate'))).toEqual(['0', '3'])
    expect(bodies[0]?.get('auth')).not.toBe(bodies[1]?.get('auth'))
    expect(bodies[1]?.get('auth')).toBe(buildDouyuAuth('9999', 1_792_257_604, encryption))
    expect(bodies[0]?.get('did')).toBe('10000000000000000000000000001501')
  })

  it('surfaces an API downgrade instead of claiming source quality was delivered', async () => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async (url) => url.includes('getEncryption') ? { error: 0, data: encryption } : { ...play, data: { ...play.data, rate: 4 } } }))
    expect(result.ok && result.stream.quality).toBe('4')
    expect(result.ok && result.stream.notes?.join('')).toContain('所选画质不可用，已切换为')
    expect(result.ok && result.stream.qualities).toEqual([
      { id: '0', label: '原画2K60', requiresLogin: true },
      { id: '4', label: '蓝光4M' },
      { id: '3', label: '超清' },
      { id: '2', label: '高清' },
    ])
  })

  it('marks tiers above 蓝光4M as login-only when anonymous, while keeping rooms without 蓝光4M unlocked', async () => {
    const gated = await resolveDouyu('9999', deps({ quality: '3', fetchJson: async (url) => url.includes('getEncryption')
      ? { error: 0, data: encryption }
      : { ...play, data: { ...play.data, rate: 3, multirates: [{ name: '原画2K60', rate: 0 }, { name: '蓝光8M', rate: 8 }, { name: '蓝光4M', rate: 4 }, { name: '超清', rate: 3 }, { name: '高清', rate: 2 }] } } }))
    expect(gated.ok && gated.stream.qualities).toEqual([
      { id: '0', label: '原画2K60', requiresLogin: true },
      { id: '8', label: '蓝光8M', requiresLogin: true },
      { id: '4', label: '蓝光4M' },
      { id: '3', label: '超清' },
      { id: '2', label: '高清' },
    ])

    const openRoom = await resolveDouyu('12882186', deps({ fetchJson: async (url) => url.includes('getEncryption')
      ? { error: 0, data: encryption }
      : { ...play, data: { ...play.data, rate: 0, multirates: [{ name: '原画1080P60', rate: 0 }, { name: '超清', rate: 3 }, { name: '高清', rate: 2 }] } } }))
    expect(openRoom.ok && openRoom.stream.qualities).toEqual([
      { id: '0', label: '原画1080P60' },
      { id: '3', label: '超清' },
      { id: '2', label: '高清' },
    ])
  })

  it.each([[102, 'not-live'], [101, 'room-not-found'], [403, 'restricted'], [999, 'upstream-error']])('classifies play error %i', async (error, code) => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async (url) => url.includes('getEncryption') ? { error: 0, data: encryption } : { error, msg: 'upstream diagnostic https://signed.invalid/?cookie=secret' } }))
    expect(!result.ok && result.failure.code).toBe(code)
    expect(!result.ok && result.failure.hint).toContain('在解说片源中连接斗鱼弹幕')
    expect(JSON.stringify(result)).not.toContain('secret')
  })

  it.each(['请登录后观看', '房间设置密码', '仅限付费用户观看'])('classifies access messages: %s', async (msg) => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async (url) => url.includes('getEncryption') ? { error: 0, data: encryption } : { error: -999, msg } }))
    expect(!result.ok && result.failure.code).toBe('restricted')
  })

  it('supports HLS results and preserves the danmaku room', async () => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async (url) => url.includes('getEncryption') ? { error: 0, data: encryption } : { ...play, data: { ...play.data, rtmp_live: '9999.m3u8?signature=fixture' } } }))
    expect(result.ok && result.stream.kind).toBe('hls')
    expect(result.ok && result.stream.danmakuRoom).toBe('9999')
  })

  it('rejects malformed/boundless encryption seeds before signing', async () => {
    for (const enc_time of [-1, 0.5, 10_001, Infinity, '2']) {
      const fetchJson = vi.fn(async () => ({ error: 0, data: { ...encryption, enc_time } }))
      const result = await resolveDouyu('9999', deps({ fetchJson }))
      expect(!result.ok && result.failure.code).toBe('upstream-error')
      expect(fetchJson).toHaveBeenCalledTimes(1)
    }
  })

  it('keeps network errors private and offers the independent danmaku entry', async () => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async () => { throw new Error('Cookie: secret https://private.invalid/?token=secret') } }))
    expect(!result.ok && result.failure.code).toBe('upstream-error')
    expect(!result.ok && result.failure.hint).toContain('在解说片源中连接斗鱼弹幕')
    expect(JSON.stringify(result)).not.toMatch(/secret|private.invalid/)
  })

  it('rejects invalid room, quality and cookie headers before HTTP', async () => {
    for (const [room, overrides] of [['bad', {}], ['9999', { quality: '4; injected' }], ['9999', { douyuCookie: 'auth=bad\r\nInjected: x' }]] as const) {
      const fetchJson = vi.fn()
      expect((await resolveDouyu(room, deps({ ...overrides, fetchJson }))).ok).toBe(false)
      expect(fetchJson).not.toHaveBeenCalled()
    }
  })

  it('keeps missing video URLs structured instead of inventing a playable URL', async () => {
    const result = await resolveDouyu('9999', deps({ fetchJson: async (url) => url.includes('getEncryption') ? { error: 0, data: encryption } : { error: 0, data: {} } }))
    expect(!result.ok && result.failure.code).toBe('needs-manual-url')
  })
})

describe('Douyu multirates and direct FLV', () => {
  it('deduplicates and validates rates without inferring dimensions from names', () => {
    expect(parseDouyuQualities([...multirates, multirates[0], { rate: -1 }, { rate: '4' }, { rate: 1, name: '  \r\n' }])).toEqual([
      { id: '0', label: '原画2K60' }, { id: '4', label: '蓝光4M' }, { id: '3', label: '超清' }, { id: '2', label: '高清' }, { id: '1', label: '未知画质' },
    ])
    expect(parseDouyuQualities(null)).toEqual([])
  })

  it('recognizes a direct FLV as a progressive ffmpeg input', async () => {
    const url = 'https://media.example.invalid/live.flv?signature=fixture'
    expect(looksLikeDirectMedia(url)).toBe(true)
    expect(detectPlatform(url)).toBe('direct')
    const result = await resolveStream(url, deps())
    expect(result.ok && result.stream.kind).toBe('progressive')
  })
})


describe('canonical Douyu acquisition identity', () => {
  it('uses the confirmed real room for auth, play, chat and video source identity while showing vanity displayRoom or streamerName', async () => {
    const fetchJson = vi.fn(async (url: string) => url.includes('getEncryption') ? { error: 0, data: encryption } : play)
    const result = await resolveDouyu('https://douyu.com/6657', deps({ fetchJson,
      resolveDouyuRoom: async () => ({ ok: true, identity: { room: '6979222', inputRoom: '6657', displayRoom: '6657' } }),
    }))
    expect(fetchJson.mock.calls[1]?.[0]).toBe('https://www.douyu.com/lapi/live/getH5PlayV1/6979222')
    expect(result).toMatchObject({ ok: true, stream: { label: '斗鱼 6657', displayRoom: '6657', channel: '6979222', danmakuRoom: '6979222', sourceRoom: '6979222' } })
    expect(result.ok && result.stream.notes).toEqual([])

    const named = await resolveDouyu('https://douyu.com/6979222', deps({ fetchJson,
      resolveDouyuRoom: async () => ({ ok: true, identity: { room: '6979222', inputRoom: '6979222', displayRoom: '6657', streamerName: '玩机器丶Machine' } }),
    }))
    expect(named).toMatchObject({
      ok: true,
      stream: { label: '斗鱼 玩机器丶Machine', streamerName: '玩机器丶Machine', displayRoom: '6657', channel: '6979222', danmakuRoom: '6979222', sourceRoom: '6979222' },
    })
  })
  it('does not sign or request playback after a failed identity lookup', async () => {
    const fetchJson = vi.fn()
    const result = await resolveDouyu('6657', deps({ fetchJson, resolveDouyuRoom: async () => ({ ok: false, failure: { code: 'room-not-found', message: '房间不存在' } }) }))
    expect(result).toMatchObject({ ok: false, failure: { code: 'room-not-found' } })
    expect(fetchJson).not.toHaveBeenCalled()
  })
})


it('requires the main-owned bounded identity resolver before making any Douyu requests', async () => {
  const fetchJson = vi.fn(), fetchText = vi.fn()
  expect(await resolveDouyu('6657', deps({ resolveDouyuRoom: undefined, fetchJson, fetchText }))).toMatchObject({ ok: false, failure: { code: 'upstream-error' } })
  expect(fetchJson).not.toHaveBeenCalled()
  expect(fetchText).not.toHaveBeenCalled()
})

it('accepts quality=auto as original bitrate 0 without rejecting the request', async () => {
  const result = await resolveDouyu('6657', deps({ quality: 'auto' }))
  expect(result.ok).toBe(true)
})

describe('Douyu multi-CDN rotation and cookie downgrade transparency', () => {
  it('validates and bounds cdnsWithName, putting active CDN first and scdn entries last', () => {
    expect(parseDouyuCdns([
      { name: '备用', cdn: 'tct-h5' },
      { name: '主线路', cdn: 'ws-h5' },
      { name: '共享', cdn: 'scdncth5' },
      { name: '备用2', cdn: 'ali-h5' },
      { name: '非法', cdn: 'bad&rate=0' },
      { name: '超长', cdn: 'a'.repeat(65) },
      { name: '重复', cdn: 'tct-h5' },
    ], 'ws-h5')).toEqual(['ws-h5', 'tct-h5', 'ali-h5', 'scdncth5'])
    expect(parseDouyuCdns(null, 'https://unsafe.invalid')).toEqual([])
  })

  it('keeps cdn empty on attempt 0, rotates cdnsWithName on reconnect attempts, and falls back when an alternate CDN fails', async () => {
    const cdnsWithName = [
      { name: '主线路', cdn: 'ws-h5' },
      { name: '备用线路5', cdn: 'tct-h5' },
      { name: '备用线路6', cdn: 'ali-h5' },
    ]
    const playBodies: string[] = []
    const makeFetch = (failCdn?: string) => vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('getEncryption')) return { error: 0, data: encryption }
      const params = new URLSearchParams(String(init?.body))
      const requestedCdn = params.get('cdn') ?? ''
      playBodies.push(requestedCdn)
      if (failCdn && requestedCdn === failCdn) return { error: 500, msg: 'cdn unavailable' }
      const actualCdn = requestedCdn || 'ws-h5'
      return {
        error: 0,
        data: {
          ...play.data,
          rtmp_cdn: actualCdn,
          rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
          rtmp_live: '9999.flv?signature=fixture',
          cdnsWithName,
        },
      }
    })

    // Attempt 0: single play POST with cdn='' and cdnLineCount=3.
    const r0 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 0 }))
    expect(r0).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'ws-h5', url: 'http://ws-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual([''])

    // Attempt 1: discovers cdnsWithName then rotates to tct-h5.
    playBodies.length = 0
    const r1 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 1 }))
    expect(r1).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'tct-h5', url: 'http://tct-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'tct-h5'])

    // Attempt 2: rotates to ali-h5.
    playBodies.length = 0
    const r2 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 2 }))
    expect(r2).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'ali-h5', url: 'http://ali-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'ali-h5'])

    // Attempt 3: wraps back to default ws-h5 without a redundant second POST.
    playBodies.length = 0
    const r3 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 3 }))
    expect(r3).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'ws-h5' } })
    expect(playBodies).toEqual([''])

    // If alternate CDN fails, gracefully falls back to the valid default stream.
    playBodies.length = 0
    const rFallback = await resolveDouyu('9999', deps({ fetchJson: makeFetch('tct-h5'), lineAttempt: 1 }))
    expect(rFallback).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'ws-h5', url: 'http://ws-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'tct-h5'])
  })

  it('explains requested vs returned quality and hints login expiry when a cookie-bearing source request downgrades to 4M', async () => {
    const cookie = 'dy_did=abcdef0123456789abcdef0123456789; acf_auth=SECRET_EXPIRED_COOKIE'
    const downgraded = await resolveDouyu('9999', deps({
      douyuCookie: cookie,
      quality: 'auto',
      fetchJson: async url => url.includes('getEncryption')
        ? { error: 0, data: encryption }
        : { ...play, data: { ...play.data, rate: 4 } },
    }))
    expect(downgraded).toMatchObject({
      ok: true,
      stream: {
        quality: '4',
        notes: ['请求原画2K60，当前返回蓝光4M（请检查斗鱼登录状态是否已失效或该房间画质限制）'],
      },
    })
    expect(JSON.stringify(downgraded)).not.toContain('SECRET_EXPIRED_COOKIE')

    // No login-expiry hint when multirates has no tier higher than the returned rate.
    const noHigherTier = await resolveDouyu('9999', deps({
      douyuCookie: cookie,
      quality: '0',
      fetchJson: async url => url.includes('getEncryption')
        ? { error: 0, data: encryption }
        : { ...play, data: { ...play.data, rate: 4, multirates: [{ name: '蓝光4M', rate: 4 }, { name: '超清', rate: 3 }] } },
    }))
    expect(noHigherTier).toMatchObject({
      ok: true,
      stream: {
        quality: '4',
        notes: ['所选画质不可用，已切换为蓝光4M'],
      },
    })

    // Out-of-order multirates [4, 0, 3] still detects origin (0) and rejects URL/control-char labels.
    const reorderedAndDirty = await resolveDouyu('9999', deps({
      douyuCookie: cookie,
      quality: '0',
      fetchJson: async url => url.includes('getEncryption')
        ? { error: 0, data: encryption }
        : {
          ...play,
          data: {
            ...play.data,
            rate: 4,
            multirates: [
              { name: 'fixture\u0000label', rate: 4 },
              { name: 'https://signed.invalid/?token=SECRET_ORIGIN', rate: 0 },
              { name: 'fixture\u009blabel', rate: 3 },
            ],
          },
        },
    }))
    expect(reorderedAndDirty).toMatchObject({
      ok: true,
      stream: {
        quality: '4',
        qualities: [
          { id: '4', label: '未知画质' },
          { id: '0', label: '原画' },
          { id: '3', label: '未知画质' },
        ],
        notes: ['请求原画，当前返回未知画质（请检查斗鱼登录状态是否已失效或该房间画质限制）'],
      },
    })
    expect(JSON.stringify(reorderedAndDirty)).not.toMatch(/SECRET_ORIGIN|fixturelabel|\u009b/)
  })

  it('falls back from empty rtmp_cdn to cdn, propagates cancellation on rotated POST, rejects loopback URLs, and scopes mediaAccess as public child', async () => {
    const emptyRtmpCdn = await resolveDouyu('9999', deps({
      lineAttempt: 1,
      fetchJson: async (url, init) => {
        if (url.includes('getEncryption')) return { error: 0, data: encryption }
        const reqCdn = new URLSearchParams(String(init?.body)).get('cdn') ?? ''
        return {
          error: 0,
          data: {
            ...play.data,
            rtmp_cdn: '',
            cdn: reqCdn || 'ws-h5',
            rtmp_url: `http://${reqCdn || 'ws-h5'}.douyucdn.invalid/live`,
            cdnsWithName: [{ name: '备用', cdn: 'tct-h5' }],
          },
        }
      },
    }))
    expect(emptyRtmpCdn).toMatchObject({
      ok: true,
      stream: { cdnLineCount: 2, douyuWatchCdn: 'tct-h5', url: 'http://tct-h5.douyucdn.invalid/live/9999.flv?signature=fixture' },
    })
    if (emptyRtmpCdn.ok) {
      expect(emptyRtmpCdn.stream.mediaAccess?.entry).toBe(false)
      expect(emptyRtmpCdn.stream.mediaAccess?.scope.permits(new URL('http://127.0.0.1/live.flv'), ['127.0.0.1'], false)).toBe(false)
    }

    // Cancellation / wrapped StreamFailureError on the rotated POST must propagate instead of returning stale success.
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' })
    const connectErr = new StreamFailureError({ stage: 'connect', code: 'connection-failed', message: 'cancelled' })
    for (const err of [abortErr, connectErr]) {
      let playCount = 0
      await expect(resolveDouyu('9999', deps({
        lineAttempt: 1,
        fetchJson: async url => {
          if (url.includes('getEncryption')) return { error: 0, data: encryption }
          if (++playCount === 2) throw err
          return { ...play, data: { ...play.data, rtmp_cdn: 'ws-h5', cdnsWithName: [{ cdn: 'ws-h5' }, { cdn: 'tct-h5' }] } }
        },
      }))).rejects.toBe(err)
    }

    // Loopback media URL from upstream must be rejected.
    const loopback = await resolveDouyu('9999', deps({
      fetchJson: async url => url.includes('getEncryption')
        ? { error: 0, data: encryption }
        : { ...play, data: { ...play.data, rtmp_url: 'http://127.0.0.1:8080/live' } },
    }))
    expect(loopback).toMatchObject({ ok: false, failure: { code: 'needs-manual-url' } })
  })

  it('auto-upgrades from default rate=0 to higher 2K超高清 when preferHighestQuality=true, preserves tier across CDN rotation, and falls back silently if rejected', async () => {
    const ratesWith2k = [
      { name: '2K超高清', rate: 8 },
      { name: '原画1080P60', rate: 0 },
      { name: '蓝光8M', rate: 4 },
      { name: '超清', rate: 3 },
    ]
    const requestedRates: string[] = []
    const fetch2k = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('getEncryption')) return { error: 0, data: encryption }
      const params = new URLSearchParams(String(init?.body))
      const rate = params.get('rate') ?? '0'
      const cdn = params.get('cdn') ?? ''
      requestedRates.push(`${cdn}:${rate}`)
      // Simulate alternate CDN silently downgrading 2K to rate 0; resolver must keep confirmed 2K.
      const actualRate = cdn === 'tct-h5' ? 0 : Number(rate)
      return {
        error: 0,
        data: {
          ...play.data,
          rate: actualRate,
          rtmp_cdn: cdn || 'ws-h5',
          rtmp_url: `http://${cdn || 'ws-h5'}.douyucdn.invalid/live`,
          rtmp_live: `9999_r${actualRate}.flv?sig=1`,
          cdnsWithName: [{ cdn: 'ws-h5' }, { cdn: 'tct-h5' }],
          multirates: ratesWith2k,
        },
      }
    })

    const upgraded = await resolveDouyu('9999', deps({ douyuCookie: 'acf_uid=1', preferHighestQuality: true, lineAttempt: 1, fetchJson: fetch2k }))
    expect(upgraded).toMatchObject({
      ok: true,
      stream: {
        quality: '8',
        url: 'http://ws-h5.douyucdn.invalid/live/9999_r8.flv?sig=1',
        notes: [],
      },
    })
    expect(requestedRates).toEqual([':0', ':8', 'tct-h5:8'])

    // With preferHighestQuality=false, stays at default rate=0 without extra 2K probe.
    requestedRates.length = 0
    const standard = await resolveDouyu('9999', deps({ douyuCookie: 'acf_uid=1', preferHighestQuality: false, fetchJson: fetch2k }))
    expect(standard).toMatchObject({ ok: true, stream: { quality: '0', notes: [] } })
    expect(requestedRates).toEqual([':0'])

    // If the room rejects the opportunistic 2K probe, silently keep the initial rate=0 stream without error or false note.
    const reject2k = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('getEncryption')) return { error: 0, data: encryption }
      const rate = new URLSearchParams(String(init?.body)).get('rate') ?? '0'
      if (rate === '8') return { error: 403, msg: '仅限付费用户观看' }
      return { error: 0, data: { ...play.data, rate: 0, multirates: ratesWith2k } }
    })
    const fallback = await resolveDouyu('9999', deps({ douyuCookie: 'acf_uid=1', preferHighestQuality: true, fetchJson: reject2k }))
    expect(fallback).toMatchObject({ ok: true, stream: { quality: '0', notes: [] } })

    // HTTP 403/429 StreamFailureError on the opportunistic 2K probe must ALSO keep the working rate=0 stream.
    const throw2k = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('getEncryption')) return { error: 0, data: encryption }
      const rate = new URLSearchParams(String(init?.body)).get('rate') ?? '0'
      if (rate === '8') throw new StreamFailureError({ stage: 'http', code: 'http-403', message: 'HTTP 403', status: 403, source: 'page' })
      return { error: 0, data: { ...play.data, rate: 0, multirates: ratesWith2k } }
    })
    const fallbackOnHttp = await resolveDouyu('9999', deps({ douyuCookie: 'acf_uid=1', preferHighestQuality: true, fetchJson: throw2k }))
    expect(fallbackOnHttp).toMatchObject({ ok: true, stream: { quality: '0', notes: [] } })
  })

  it('deprioritizes a shared scdn default behind regular CDNs and switches off scdn on attempt 0', async () => {
    expect(parseDouyuCdns([
      { name: '线路1', cdn: 'scdncmccnemg' },
      { name: '线路5', cdn: 'tct-h5' },
      { name: '线路7', cdn: 'hw-h5' },
      { name: '共享2', cdn: 'scdncuh5' },
    ], 'scdncmccnemg')).toEqual(['tct-h5', 'hw-h5', 'scdncmccnemg', 'scdncuh5'])

    // When only shared scdn lines exist, keep the active shared CDN at index 0 to avoid a redundant POST.
    expect(parseDouyuCdns([
      { name: '共享1', cdn: 'scdncth5' },
      { name: '共享2', cdn: 'scdncuh5' },
    ], 'scdncuh5')).toEqual(['scdncuh5', 'scdncth5'])

    const cdnsWithName = [
      { name: '线路1', cdn: 'scdncmccnemg' },
      { name: '线路5', cdn: 'tct-h5' },
      { name: '线路7', cdn: 'hw-h5' },
    ]
    const playBodies: string[] = []
    const makeFetch = (failCdn?: string) => vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('getEncryption')) return { error: 0, data: encryption }
      const requestedCdn = new URLSearchParams(String(init?.body)).get('cdn') ?? ''
      playBodies.push(requestedCdn)
      if (failCdn && requestedCdn === failCdn) return { error: 500, msg: 'cdn unavailable' }
      const actualCdn = requestedCdn || 'scdncmccnemg'
      return {
        error: 0,
        data: {
          ...play.data,
          rtmp_cdn: actualCdn,
          rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
          rtmp_live: '9999.flv?signature=fixture',
          cdnsWithName,
        },
      }
    })

    // Attempt 0: detects scdn default and immediately rotates to regular CDN tct-h5.
    const r0 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 0 }))
    expect(r0).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'tct-h5', url: 'http://tct-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'tct-h5'])

    // Attempt 1: rotates to second regular CDN hw-h5.
    playBodies.length = 0
    const r1 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 1 }))
    expect(r1).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'hw-h5', url: 'http://hw-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'hw-h5'])

    // Attempt 2: only after regular CDNs are exhausted, falls back to scdncmccnemg without a redundant POST.
    playBodies.length = 0
    const r2 = await resolveDouyu('9999', deps({ fetchJson: makeFetch(), lineAttempt: 2 }))
    expect(r2).toMatchObject({ ok: true, stream: { cdnLineCount: 3, douyuWatchCdn: 'scdncmccnemg', url: 'http://scdncmccnemg.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual([''])

    // If regular tct-h5 rejects on attempt 0, gracefully keeps the working scdn stream instead of failing startup.
    playBodies.length = 0
    const rFallback = await resolveDouyu('9999', deps({ fetchJson: makeFetch('tct-h5'), lineAttempt: 0 }))
    expect(rFallback).toMatchObject({ ok: true, stream: { douyuWatchCdn: 'scdncmccnemg' } })
    expect(playBodies).toEqual(['', 'tct-h5'])

    // If regular tct-h5 silently downgrades rate=0 -> rate=4 AND omits rate=0 from its multirates list,
    // reject the downgrade using the original active multirates menu and preserve confirmed rate=0.
    playBodies.length = 0
    const rTruncatedDowngrade = await resolveDouyu('9999', deps({
      lineAttempt: 0,
      fetchJson: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('getEncryption')) return { error: 0, data: encryption }
        const requestedCdn = new URLSearchParams(String(init?.body)).get('cdn') ?? ''
        playBodies.push(requestedCdn)
        if (requestedCdn === 'tct-h5') {
          return {
            error: 0,
            data: {
              ...play.data,
              rate: 4,
              rtmp_cdn: 'tct-h5',
              rtmp_url: 'http://tct-h5.douyucdn.invalid/live',
              cdnsWithName,
              multirates: [{ name: '蓝光4M', rate: 4 }, { name: '超清', rate: 3 }, { name: '高清', rate: 2 }],
            },
          }
        }
        return {
          error: 0,
          data: {
            ...play.data,
            rate: 0,
            rtmp_cdn: 'scdncmccnemg',
            rtmp_url: 'http://scdncmccnemg.douyucdn.invalid/live',
            cdnsWithName,
            multirates,
          },
        }
      }),
    }))
    expect(rTruncatedDowngrade).toMatchObject({
      ok: true,
      stream: {
        quality: '0',
        douyuWatchCdn: 'scdncmccnemg',
        url: 'http://scdncmccnemg.douyucdn.invalid/live/9999.flv?signature=fixture',
      },
    })
    expect(playBodies).toEqual(['', 'tct-h5'])

    // When only scdn CDNs exist, attempt 0 makes a single POST with no redundant switch.
    playBodies.length = 0
    const scdnOnly = await resolveDouyu('9999', deps({
      lineAttempt: 0,
      fetchJson: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('getEncryption')) return { error: 0, data: encryption }
        playBodies.push(new URLSearchParams(String(init?.body)).get('cdn') ?? '')
        return {
          error: 0,
          data: {
            ...play.data,
            rtmp_cdn: 'scdncmccnemg',
            rtmp_url: 'http://scdncmccnemg.douyucdn.invalid/live',
            cdnsWithName: [{ name: '共享1', cdn: 'scdncmccnemg' }, { name: '共享2', cdn: 'scdncuh5' }],
          },
        }
      }),
    }))
    expect(scdnOnly).toMatchObject({ ok: true, stream: { cdnLineCount: 2, douyuWatchCdn: 'scdncmccnemg' } })
    expect(playBodies).toEqual([''])

    // Recoverable HTTP 503 on extra CDN probe tries the next regular CDN (or falls back to the
    // already-confirmed scdn play URL when all regular CDNs 503) instead of discarding playable URL.
    const http503 = new StreamFailureError({ stage: 'http', code: 'http-503', message: 'HTTP 503', status: 503, source: 'page' })
    playBodies.length = 0
    const nextRegularWins = await resolveDouyu('9999', deps({
      lineAttempt: 0,
      fetchJson: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('getEncryption')) return { error: 0, data: encryption }
        const requestedCdn = new URLSearchParams(String(init?.body)).get('cdn') ?? ''
        playBodies.push(requestedCdn)
        if (requestedCdn === 'tct-h5') throw http503
        const actualCdn = requestedCdn || 'scdncmccnemg'
        return {
          error: 0,
          data: {
            ...play.data,
            rtmp_cdn: actualCdn,
            rtmp_url: `http://${actualCdn}.douyucdn.invalid/live`,
            cdnsWithName,
          },
        }
      }),
    }))
    expect(nextRegularWins).toMatchObject({ ok: true, stream: { douyuWatchCdn: 'hw-h5', url: 'http://hw-h5.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'tct-h5', 'hw-h5'])

    playBodies.length = 0
    const allRegular503KeepActive = await resolveDouyu('9999', deps({
      lineAttempt: 0,
      fetchJson: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('getEncryption')) return { error: 0, data: encryption }
        const requestedCdn = new URLSearchParams(String(init?.body)).get('cdn') ?? ''
        playBodies.push(requestedCdn)
        if (requestedCdn === 'tct-h5' || requestedCdn === 'hw-h5') throw http503
        return {
          error: 0,
          data: {
            ...play.data,
            rtmp_cdn: 'scdncmccnemg',
            rtmp_url: 'http://scdncmccnemg.douyucdn.invalid/live',
            cdnsWithName,
          },
        }
      }),
    }))
    expect(allRegular503KeepActive).toMatchObject({ ok: true, stream: { douyuWatchCdn: 'scdncmccnemg', url: 'http://scdncmccnemg.douyucdn.invalid/live/9999.flv?signature=fixture' } })
    expect(playBodies).toEqual(['', 'tct-h5', 'hw-h5'])
  })
})
