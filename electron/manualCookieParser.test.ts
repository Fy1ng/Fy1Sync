import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CookieStore, type LoginPlatform } from './cookies'
import { MAX_MANUAL_COOKIE_BYTES, parseManualCookies } from './manualCookieParser'

const NOW = 2_000_000_000
const FUTURE = NOW + 86_400
const PAST = NOW - 60

const tempRoots: string[] = []
function makeStore(): CookieStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-cookie-parser-'))
  tempRoots.push(dir)
  return new CookieStore(dir, { now: () => NOW })
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const VALID_HEADERS: Record<LoginPlatform, string> = {
  douyu: 'acf_uid=42; acf_auth=synthetic-douyu-secret; dy_did=11111111111111111111111111111111',
  bilibili: 'DedeUserID=42; SESSDATA=synthetic-bili-secret%2C123; bili_jct=csrf-token',
  huya: 'udb_uid=42; udb_biztoken=synthetic-huya-secret',
  douyin: 'sessionid=synthetic-douyin-secret; sessionid_ss=synthetic-douyin-ss',
  youtube: 'LOGIN_INFO=synthetic-yt-login; SAPISID=synthetic-yt-sapisid; SID=synthetic-yt-sid',
  twitch: 'auth-token=0123456789abcdefghijklmnopqrst',
}

describe('manual cookie multi-format parser', () => {
  it.each(['douyu', 'bilibili', 'huya', 'douyin', 'youtube', 'twitch'] as const)(
    'parses HTTP Cookie header for %s (with/without prefix, whitespace, trailing semicolon) and persists cleanly through CookieStore.write()',
    async (platform) => {
      const store = makeStore()
      const withPrefix = parseManualCookies(`  Cookie:  ${VALID_HEADERS[platform]} ; `, platform, NOW)
      expect(withPrefix.format).toBe('header')
      expect(withPrefix.cookies.length).toBeGreaterThan(0)

      const withoutPrefix = parseManualCookies(`cookie:${VALID_HEADERS[platform]}`, platform, NOW)
      expect(withoutPrefix.format).toBe('header')
      expect(withoutPrefix.cookies).toEqual(withPrefix.cookies)

      const written = store.write(platform, withPrefix.cookies, { username: '测试用户' }, 'browser-import')
      expect(written.cookieCount).toBe(withPrefix.cookies.length)
      const status = await store.status()
      expect(status[platform].loggedIn).toBe(true)
      if (platform === 'twitch') {
        expect(await store.twitchAuthorization()).toBe('OAuth 0123456789abcdefghijklmnopqrst')
      } else if (platform !== 'youtube') {
        const header = await store.cookieHeader(
          platform,
          platform === 'douyin' ? 'https://live.douyin.com/webcast/user/me/' : undefined,
        )
        expect(header.length).toBeGreaterThan(0)
      }
    },
  )

  it('deduplicates repeated names in Cookie headers deterministically by keeping the first (most-specific RFC 6265) occurrence', () => {
    const douyu = parseManualCookies(
      'Cookie: acf_uid=42; acf_auth=www-fresh-token; acf_uid=99; acf_auth=root-stale-token; acf_uid=100',
      'douyu',
      NOW,
    )
    expect(douyu.format).toBe('header')
    expect(douyu.skipped).toBe(3)
    expect(douyu.cookies.map(c => [c.name, c.value])).toEqual([
      ['acf_uid', '42'],
      ['acf_auth', 'www-fresh-token'],
    ])

    const bilibili = parseManualCookies(
      'DedeUserID=42; SESSDATA=primary-sess; DedeUserID=84; SESSDATA=old-sess',
      'bilibili',
      NOW,
    )
    expect(bilibili.cookies.map(c => [c.name, c.value])).toEqual([
      ['DedeUserID', '42'],
      ['SESSDATA', 'primary-sess'],
    ])

    const youtube = parseManualCookies(
      'LOGIN_INFO=fresh-login; SAPISID=fresh-sapisid; LOGIN_INFO=old-login; SAPISID=old-sapisid',
      'youtube',
      NOW,
    )
    expect(youtube.cookies.map(c => [c.domain, c.name, c.value, c.httpOnly])).toEqual([
      ['.youtube.com', 'LOGIN_INFO', 'fresh-login', true],
      ['.youtube.com', 'SAPISID', 'fresh-sapisid', false],
      ['.google.com', 'SAPISID', 'fresh-sapisid', false],
    ])
  })

  it('normalizes bare root domains in JSON without explicit hostOnly across all 6 platforms while respecting hostOnly: true', () => {
    const bareRootCases: Array<[LoginPlatform, Array<Record<string, unknown>>]> = [
      ['bilibili', [{ domain: 'bilibili.com', name: 'DedeUserID', value: '42' }, { domain: 'bilibili.com', name: 'SESSDATA', value: 'sess' }]],
      ['douyu', [{ domain: 'douyu.com', name: 'acf_uid', value: '42' }, { domain: 'douyu.com', name: 'acf_auth', value: 'auth' }]],
      ['huya', [{ domain: 'huya.com', name: 'udb_uid', value: '42' }, { domain: 'huya.com', name: 'udb_biztoken', value: 'tok' }]],
      ['douyin', [{ domain: 'douyin.com', name: 'sessionid', value: 'sess' }]],
      ['youtube', [{ domain: 'youtube.com', name: 'LOGIN_INFO', value: 'li' }, { domain: 'youtube.com', name: 'SAPISID', value: 'sap' }, { domain: 'google.com', name: 'SID', value: 'gsid' }]],
      ['twitch', [{ domain: 'twitch.tv', name: 'auth-token', value: '0123456789abcdefghijklmnopqrst' }]],
    ]
    for (const [platform, entries] of bareRootCases) {
      const parsed = parseManualCookies(JSON.stringify(entries), platform, NOW)
      expect(parsed.cookies.every(c => c.hostOnly === false && c.domain.startsWith('.'))).toBe(true)
    }

    // Explicit hostOnly: true on bare root domain must still be respected (and thus fail subdomain auth check).
    expect(() => parseManualCookies(
      JSON.stringify([
        { domain: 'bilibili.com', hostOnly: true, name: 'DedeUserID', value: '42' },
        { domain: 'bilibili.com', hostOnly: true, name: 'SESSDATA', value: 'sess' },
      ]),
      'bilibili',
      NOW,
    )).toThrowError(expect.objectContaining({ code: 'manual-cookie-missing-auth' }))
  })

  it('strips outer paired single/double quotes and Cookie: prefix in Copy-as-cURL headers without polluting bili_jct', () => {
    const variants = [
      "'buvid3=abc; DedeUserID=42; SESSDATA=sess; bili_jct=clean_csrf'",
      "$'buvid3=abc; DedeUserID=42; SESSDATA=sess; bili_jct=clean_csrf'",
      '"Cookie: buvid3=abc; DedeUserID=42; SESSDATA=sess; bili_jct=clean_csrf"',
      "Cookie: 'buvid3=abc; DedeUserID=42; SESSDATA=sess; bili_jct=clean_csrf'",
      'DedeUserID="42"; SESSDATA="sess"; bili_jct="clean_csrf"; buvid3="abc"',
    ]
    for (const raw of variants) {
      const parsed = parseManualCookies(raw, 'bilibili', NOW)
      expect(parsed.format).toBe('header')
      expect(parsed.cookies.find(c => c.name === 'bili_jct')?.value).toBe('clean_csrf')
      expect(parsed.cookies.find(c => c.name === 'buvid3')?.value).toBe('abc')
      expect(parsed.cookies.find(c => c.name === 'SESSDATA')?.httpOnly).toBe(true)
      expect(parsed.cookies.find(c => c.name === 'bili_jct')?.httpOnly).toBe(false)
    }

    for (const unbalanced of [
      "'buvid3=abc; DedeUserID=42; SESSDATA=sess; bili_jct=csrf",
      "buvid3=abc; DedeUserID=42; SESSDATA=sess; bili_jct=csrf'",
    ]) {
      expect(() => parseManualCookies(unbalanced, 'bilibili', NOW))
        .toThrowError(expect.objectContaining({ code: 'manual-cookie-invalid-format' }))
    }
  })

  it('supports millisecond timestamps, ISO-8601 date strings, numeric Firefox sameSite, and empty-domain entries in JSON', () => {
    const msFuture = (FUTURE + 120) * 1000
    const parsed = parseManualCookies(
      JSON.stringify([
        { domain: '', name: 'local_file_cookie', value: 'ignored' },
        { domain: null, name: 'extension_cookie', value: 'ignored' },
        { domain: 'bilibili.com', name: 'DedeUserID', value: '42', expirationDate: msFuture, sameSite: 0 },
        { domain: 'bilibili.com', name: 'SESSDATA', value: 'sess-iso', expires: '2035-05-01T00:00:00.000Z', sameSite: 1 },
        { domain: 'bilibili.com', name: 'bili_jct', value: 'csrf-num', expirationDate: String(FUTURE), sameSite: 2 },
      ]),
      'bilibili',
      NOW,
    )
    expect(parsed.skipped).toBe(2)
    expect(parsed.cookies.map(c => [c.name, c.expirationDate, c.sameSite])).toEqual([
      ['DedeUserID', FUTURE + 120, 'no_restriction'],
      ['SESSDATA', Math.floor(Date.parse('2035-05-01T00:00:00.000Z') / 1000), 'lax'],
      ['bili_jct', FUTURE, 'strict'],
    ])
  })

  it('parses Cookie-Editor / EditThisCookie JSON arrays and wrapper objects including null fields, float expiry, and multi-site filtering', async () => {
    const cookieEditorArray = JSON.stringify([
      {
        domain: '.bilibili.com',
        name: 'DedeUserID',
        value: '42',
        path: '/',
        secure: true,
        httpOnly: false,
        hostOnly: false,
        session: false,
        expirationDate: FUTURE + 0.789,
        sameSite: 'no_restriction',
        storeId: '0',
        partitionKey: null,
      },
      {
        domain: '.bilibili.com',
        name: 'SESSDATA',
        value: 'synthetic-sess-value',
        path: '/',
        secure: true,
        httpOnly: true,
        hostOnly: false,
        session: true,
        expirationDate: null,
        sameSite: null,
      },
      {
        domain: 'www.bilibili.com',
        name: 'pref_lang',
        value: 'zh_CN',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'None',
        expirationDate: FUTURE + 100.2,
      },
      {
        domain: '.bilibili.com',
        name: 'expired_item',
        value: 'stale',
        path: '/',
        expirationDate: PAST,
      },
      {
        domain: '.example.com',
        name: 'other_site',
        value: 'ignored',
        path: '/',
        expirationDate: FUTURE,
      },
    ])

    const parsed = parseManualCookies(cookieEditorArray, 'bilibili', NOW)
    expect(parsed.format).toBe('json')
    expect(parsed.skipped).toBe(2)
    expect(parsed.cookies).toEqual([
      {
        domain: '.bilibili.com',
        path: '/',
        hostOnly: false,
        secure: true,
        httpOnly: false,
        session: false,
        expirationDate: FUTURE,
        sameSite: 'no_restriction',
        name: 'DedeUserID',
        value: '42',
      },
      {
        domain: '.bilibili.com',
        path: '/',
        hostOnly: false,
        secure: true,
        httpOnly: true,
        session: true,
        name: 'SESSDATA',
        value: 'synthetic-sess-value',
      },
      {
        domain: 'www.bilibili.com',
        path: '/',
        hostOnly: true,
        secure: false,
        httpOnly: false,
        session: false,
        expirationDate: FUTURE + 100,
        sameSite: 'no_restriction',
        name: 'pref_lang',
        value: 'zh_CN',
      },
    ])

    const store = makeStore()
    const written = store.write('bilibili', parsed.cookies)
    expect(written.cookieCount).toBe(3)
    expect((await store.status()).bilibili.loggedIn).toBe(true)

    const wrapped = parseManualCookies(
      JSON.stringify({
        cookies: [
          { domain: '.twitch.tv', name: 'auth-token', value: '0123456789abcdefghijklmnopqrst', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
          { domain: '.mail.google.com', name: 'MAIL', value: 'ignored', path: '/', expires: FUTURE },
        ],
        origins: [],
      }),
      'twitch',
      NOW,
    )
    expect(wrapped.format).toBe('json')
    expect(wrapped.skipped).toBe(1)
    expect(wrapped.cookies).toHaveLength(1)
    expect(wrapped.cookies[0]).toMatchObject({ domain: '.twitch.tv', session: true, sameSite: 'lax', httpOnly: true })
  })

  it('parses Netscape cookies.txt with BOM, #HttpOnly_ prefix, empty trailing values, and multi-site filtering', async () => {
    const netscape = [
      '\uFEFF# Netscape HTTP Cookie File',
      '# Comment line',
      '',
      `.example.com\tTRUE\t/\tTRUE\t${FUTURE}\tother\tignored`,
      `.mail.google.com\tTRUE\t/\tTRUE\t${FUTURE}\tMAIL\tdisallowed-google-sub`,
      `#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t${FUTURE}.5\tLOGIN_INFO\tsynthetic-yt-login`,
      `.youtube.com\tTRUE\t/\tTRUE\t${FUTURE}\tSAPISID\tsynthetic-yt-sapisid`,
      `.google.com\tTRUE\t/\tTRUE\t0\tHSID\tsynthetic-google-hsid`,
      `.youtube.com\tTRUE\t/\tFALSE\t0\tempty_pref\t`,
      `.youtube.com\tTRUE\t/\tTRUE\t${PAST}\texpired_cookie\told`,
    ].join('\r\n')

    const parsed = parseManualCookies(netscape, 'youtube', NOW)
    expect(parsed.format).toBe('netscape')
    expect(parsed.skipped).toBe(3)
    expect(parsed.cookies.map(c => [c.domain, c.name, c.httpOnly, c.value])).toEqual([
      ['.youtube.com', 'LOGIN_INFO', true, 'synthetic-yt-login'],
      ['.youtube.com', 'SAPISID', false, 'synthetic-yt-sapisid'],
      ['.google.com', 'HSID', false, 'synthetic-google-hsid'],
      ['.youtube.com', 'empty_pref', false, ''],
    ])

    const store = makeStore()
    const written = store.write('youtube', parsed.cookies)
    expect(written.cookieCount).toBe(4)
    expect((await store.status()).youtube.loggedIn).toBe(true)
  })

  it('safely skips target-domain non-essential cookies containing spaces or non-ASCII values across all 3 formats', async () => {
    const store = makeStore()

    const header = parseManualCookies(
      'acf_uid=42; acf_auth=synthetic-auth; acf_nick=主播 昵称; theme=dark mode',
      'douyu',
      NOW,
    )
    expect(header.skipped).toBe(2)
    expect(header.cookies.map(c => c.name)).toEqual(['acf_uid', 'acf_auth'])
    expect(store.write('douyu', header.cookies).cookieCount).toBe(2)

    const json = parseManualCookies(
      JSON.stringify([
        { domain: '.bilibili.com', name: 'DedeUserID', value: '42', path: '/' },
        { domain: '.bilibili.com', name: 'SESSDATA', value: 'synthetic-sess', path: '/' },
        { domain: '.bilibili.com', name: 'uname', value: '中文昵称', path: '/' },
        { domain: '.bilibili.com', name: 'layout', value: 'wide screen', path: '/' },
      ]),
      'bilibili',
      NOW,
    )
    expect(json.skipped).toBe(2)
    expect(json.cookies.map(c => c.name)).toEqual(['DedeUserID', 'SESSDATA'])
    expect(store.write('bilibili', json.cookies).cookieCount).toBe(2)

    const netscape = parseManualCookies(
      [
        '# Netscape HTTP Cookie File',
        `.huya.com\tTRUE\t/\tTRUE\t${FUTURE}\tudb_uid\t42`,
        `#HttpOnly_.huya.com\tTRUE\t/\tTRUE\t${FUTURE}\tudb_biztoken\tsynthetic-huya`,
        `.huya.com\tTRUE\t/\tFALSE\t0\tnick\t虎牙 用户`,
      ].join('\n'),
      'huya',
      NOW,
    )
    expect(netscape.skipped).toBe(1)
    expect(netscape.cookies.map(c => c.name)).toEqual(['udb_uid', 'udb_biztoken'])
    expect(store.write('huya', netscape.cookies).cookieCount).toBe(2)
  })

  it('distinguishes missing auth cookies from expired auth cookies without leaking values', () => {
    const secret = 'SUPER-SECRET-TOKEN-999'

    // Missing required HttpOnly auth key
    expect(() => parseManualCookies(`DedeUserID=42; other=${secret}`, 'bilibili', NOW))
      .toThrowError(expect.objectContaining({ code: 'manual-cookie-missing-auth' }))
    try {
      parseManualCookies(`DedeUserID=42; other=${secret}`, 'bilibili', NOW)
    } catch (error) {
      expect(String(error)).not.toContain(secret)
    }

    // Multi-site JSON containing only unrelated domains
    expect(() => parseManualCookies(
      JSON.stringify([{ domain: '.example.com', name: 'SESSDATA', value: secret, path: '/' }]),
      'bilibili',
      NOW,
    )).toThrowError(expect.objectContaining({ code: 'manual-cookie-missing-auth' }))

    // Empty JSON array
    expect(() => parseManualCookies('[]', 'douyu', NOW))
      .toThrowError(expect.objectContaining({ code: 'manual-cookie-missing-auth' }))

    // Complete auth set present, but expired locally -> manual-cookie-expired
    const expiredJson = JSON.stringify([
      { domain: '.bilibili.com', name: 'DedeUserID', value: '42', path: '/', expirationDate: PAST },
      { domain: '.bilibili.com', name: 'SESSDATA', value: secret, path: '/', expirationDate: PAST },
    ])
    try {
      parseManualCookies(expiredJson, 'bilibili', NOW)
      expect.unreachable('should throw manual-cookie-expired')
    } catch (error: any) {
      expect(error.code).toBe('manual-cookie-expired')
      expect(error.message).not.toContain(secret)
    }

    // Netscape expired auth set -> manual-cookie-expired
    const expiredNetscape = [
      '# Netscape HTTP Cookie File',
      `.douyin.com\tTRUE\t/\tTRUE\t${PAST}\tsessionid\t${secret}`,
    ].join('\n')
    expect(() => parseManualCookies(expiredNetscape, 'douyin', NOW))
      .toThrowError(expect.objectContaining({ code: 'manual-cookie-expired' }))
  })

  it('accepts horizontal tabs and empty semicolon segments in Cookie headers while rejecting empty-only inputs', () => {
    const withTabs = parseManualCookies('Cookie:\tSESSDATA=tab-sess;\tDedeUserID=42', 'bilibili', NOW)
    expect(withTabs.format).toBe('header')
    expect(withTabs.cookies.map(c => [c.name, c.value])).toEqual([
      ['SESSDATA', 'tab-sess'],
      ['DedeUserID', '42'],
    ])

    const bareWithTab = parseManualCookies('SESSDATA=tab-sess;\tDedeUserID=42', 'bilibili', NOW)
    expect(bareWithTab.format).toBe('header')
    expect(bareWithTab.cookies.map(c => [c.name, c.value])).toEqual([
      ['SESSDATA', 'tab-sess'],
      ['DedeUserID', '42'],
    ])

    const emptySegments = parseManualCookies(';acf_uid=42;; acf_auth=synthetic-auth;; ', 'douyu', NOW)
    expect(emptySegments.format).toBe('header')
    expect(emptySegments.cookies.map(c => [c.name, c.value])).toEqual([
      ['acf_uid', '42'],
      ['acf_auth', 'synthetic-auth'],
    ])

    for (const emptyOnly of [';;;', 'Cookie: ; ;']) {
      expect(() => parseManualCookies(emptyOnly, 'douyu', NOW))
        .toThrowError(expect.objectContaining({ code: 'manual-cookie-invalid-format' }))
    }
  })

  it('ignores malformed unrelated-domain entries in multi-site JSON/Netscape exports and lets later duplicates supersede earlier ones', () => {
    const json = parseManualCookies(
      JSON.stringify([
        { domain: '.unrelated.example', name: 'weird name', value: 'has;semicolon\nline', path: 'relative', expirationDate: 'bad' },
        { domain: '.bilibili.com', name: 'DedeUserID', value: '42', path: '/', expirationDate: FUTURE },
        { domain: '.bilibili.com', name: 'SESSDATA', value: 'older-sess', path: '/', expirationDate: FUTURE },
        { domain: '.bilibili.com', name: 'SESSDATA', value: 'newer-sess', path: '/', expirationDate: FUTURE },
        { domain: '.bilibili.com', name: 'SESSDATA', value: 'expired-stale-sess', path: '/', expirationDate: PAST },
      ]),
      'bilibili',
      NOW,
    )
    expect(json.format).toBe('json')
    expect(json.skipped).toBe(3)
    expect(json.cookies.map(c => [c.name, c.value])).toEqual([
      ['DedeUserID', '42'],
      ['SESSDATA', 'newer-sess'],
    ])

    const netscape = parseManualCookies(
      [
        '# Netscape HTTP Cookie File',
        `.unrelated.example\tINVALID\trelative\tMAYBE\tnot-a-num\tbad name\tval;with;semicolon`,
        `.bilibili.com\tTRUE\t/\tTRUE\t${FUTURE}\tDedeUserID\t42`,
        `.bilibili.com\tTRUE\t/\tTRUE\t${FUTURE}\tSESSDATA\told-netscape`,
        `.bilibili.com\tTRUE\t/\tTRUE\t${FUTURE}\tSESSDATA\tnew-netscape`,
      ].join('\n'),
      'bilibili',
      NOW,
    )
    expect(netscape.format).toBe('netscape')
    expect(netscape.skipped).toBe(2)
    expect(netscape.cookies.map(c => [c.name, c.value])).toEqual([
      ['DedeUserID', '42'],
      ['SESSDATA', 'new-netscape'],
    ])
  })

  it('strictly rejects control characters, NUL, newlines, semicolon injection, invalid paths, malformed structures, and oversized inputs', () => {
    const secret = 'DO-NOT-LEAK-SECRET'
    const invalidInputs: string[] = [
      '',
      '   ',
      'not a cookie header',
      'Set-Cookie: acf_uid=42; Path=/',
      `acf_uid=42; acf_auth=${secret}\nEvil: 1`,
      `acf_uid=42; acf_auth=${secret}\r\nEvil: 1`,
      `acf_uid=42; acf_auth=${secret}\x00tail`,
      `acf_uid=42; acf_auth=${secret}\x07bell`,
      `acf_uid=42; acf_auth=${secret}\tembedded-tab`,
      'acf_uid=42; broken_segment',
      '{not-json',
      '{"foo":"bar"}',
      '[123]',
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42;injected=1', path: '/' }]),
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42\nbad', path: '/' }]),
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42\u0000bad', path: '/' }]),
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42', path: 'relative/path' }]),
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42', path: '/bad path' }]),
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42', path: '/', expirationDate: 'bad' }]),
      JSON.stringify([{ domain: '.douyu.com', name: 'acf_uid', value: '42', path: '/', expirationDate: 1e25 }]),
      `# Netscape HTTP Cookie File\n.douyu.com\tTRUE\t/\tTRUE\t${FUTURE}\tacf_uid\t42;evil=1`,
      `# Netscape HTTP Cookie File\n.douyu.com\tTRUE\trelative\tTRUE\t${FUTURE}\tacf_uid\t42`,
      `# Netscape HTTP Cookie File\n.douyu.com\tTRUE\t/\tTRUE\tnot-a-number\tacf_uid\t42`,
      '# Netscape HTTP Cookie File\n.douyu.com\tTRUE\t/\tTRUE',
    ]

    for (const input of invalidInputs) {
      let caught: any
      try {
        parseManualCookies(input, 'douyu', NOW)
      } catch (error) {
        caught = error
      }
      expect(caught, `expected failure for ${JSON.stringify(input.slice(0, 60))}`).toBeTruthy()
      expect(caught.code).toBe('manual-cookie-invalid-format')
      expect(caught.message).not.toContain(secret)
    }

    const oversized = `acf_uid=42; acf_auth=${'x'.repeat(MAX_MANUAL_COOKIE_BYTES + 1)}`
    expect(() => parseManualCookies(oversized, 'douyu', NOW))
      .toThrowError(expect.objectContaining({ code: 'manual-cookie-too-large' }))
  })
})
