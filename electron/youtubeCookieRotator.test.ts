import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import type { BrowserCookie } from './cookies'
import {
  AUTH_REJECTED_BACKOFF_MS,
  DEFAULT_ROTATION_INTERVAL_MS,
  MAX_BACKOFF_MS,
  MAX_ROTATION_INTERVAL_MS,
  MIN_ATTEMPT_GAP_MS,
  MIN_ROTATION_INTERVAL_MS,
  RATE_LIMIT_BACKOFF_MS,
  YOUTUBE_ROTATE_COOKIES_BODY,
  YOUTUBE_ROTATE_COOKIES_ORIGIN,
  YOUTUBE_ROTATE_COOKIES_URL,
  YouTubeCookieRotator,
  mergeRotatedYoutubeCookies,
  parseYoutubeRotationIntervalMs,
} from './youtubeCookieRotator'

const NOW_SEC = 2_000_000_000

const baseYoutubeCookies = (): BrowserCookie[] => [
  { domain: '.youtube.com', hostOnly: false, path: '/', name: 'LOGIN_INFO', value: 'auth-login-info', secure: true, httpOnly: true, expirationDate: NOW_SEC + 86_400 * 30 },
  { domain: '.youtube.com', hostOnly: false, path: '/', name: 'SAPISID', value: 'auth-sapisid', secure: true, httpOnly: false, expirationDate: NOW_SEC + 86_400 * 30 },
  { domain: '.youtube.com', hostOnly: false, path: '/', name: '__Secure-1PSIDTS', value: 'old-ts-1', secure: true, httpOnly: true, expirationDate: NOW_SEC + 86_400 * 30 },
  { domain: '.google.com', hostOnly: false, path: '/', name: 'SID', value: 'google-sid-should-not-leak', secure: true, httpOnly: true, expirationDate: NOW_SEC + 86_400 * 30 },
  { domain: 'www.youtube.com', hostOnly: true, path: '/', name: 'PREF', value: 'www-only-pref', secure: true, httpOnly: false, expirationDate: NOW_SEC + 86_400 * 30 },
]

function responseWithSetCookies(status: number, body: string, setCookies: string[] = []): Response {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
  for (const cookie of setCookies) headers.append('set-cookie', cookie)
  return new Response(body, { status, headers })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('mergeRotatedYoutubeCookies', () => {
  it('merges only allowlisted freshness cookies and rejects non-allowlisted, wrong-domain, insecure, or deletion directives', () => {
    const existing = baseYoutubeCookies()
    const result = mergeRotatedYoutubeCookies(existing, [
      // Valid update to existing cookie
      `__Secure-1PSIDTS=new-ts-1; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=7200; SameSite=None`,
      // Valid new freshness cookie (host-only accounts.youtube.com)
      `__Secure-3PSIDTS=new-ts-3; Path=/; Secure; HttpOnly; Expires=${new Date((NOW_SEC + 7200) * 1000).toUTCString()}`,
      // Valid non-__Secure freshness cookie
      `SIDCC=fresh-sidcc; Domain=.youtube.com; Path=/; Secure; Max-Age=3600`,
      // Rejected: non-allowlisted auth cookie deletion / overwrite
      `LOGIN_INFO=deleted; Domain=.youtube.com; Path=/; Secure; Max-Age=0`,
      `SAPISID=hijacked; Domain=.youtube.com; Path=/; Secure; Max-Age=3600`,
      `VISITOR_INFO1_LIVE=noise; Domain=.youtube.com; Path=/; Secure; Max-Age=3600`,
      // Rejected: wrong domain (.google.com, evil.com)
      `__Secure-1PSIDCC=wrong-domain; Domain=.google.com; Path=/; Secure; Max-Age=3600`,
      `__Secure-3PSIDCC=evil-domain; Domain=.evil.com; Path=/; Secure; Max-Age=3600`,
      // Rejected: __Secure- cookie missing Secure attribute
      `__Secure-1PSIDRTS=insecure; Domain=.youtube.com; Path=/; Max-Age=3600`,
      // Rejected: deleted / expired / RFC 6265 Max-Age=0 overriding future Expires
      `__Secure-3PSIDRTS=deleted; Domain=.youtube.com; Path=/; Secure; Max-Age=3600`,
      `__Secure-1PSIDCC=expired-maxage; Domain=.youtube.com; Path=/; Secure; Max-Age=0; Expires=${new Date((NOW_SEC + 99_999) * 1000).toUTCString()}`,
      `__Secure-1PSIDCC=huge-negative-maxage; Domain=.youtube.com; Path=/; Secure; Max-Age=-99999999999999999999999; Expires=${new Date((NOW_SEC + 99_999) * 1000).toUTCString()}`,
      `__Secure-3PSIDCC=expired-date; Domain=.youtube.com; Path=/; Secure; Expires=${new Date((NOW_SEC - 10) * 1000).toUTCString()}`,
    ], NOW_SEC)

    expect(result.changedCount).toBe(3)
    const byName = new Map(result.cookies.map(cookie => [cookie.name, cookie]))
    expect(byName.get('LOGIN_INFO')?.value).toBe('auth-login-info')
    expect(byName.get('SAPISID')?.value).toBe('auth-sapisid')
    expect(byName.get('__Secure-1PSIDTS')).toMatchObject({
      domain: '.youtube.com',
      hostOnly: false,
      value: 'new-ts-1',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      expirationDate: NOW_SEC + 7200,
    })
    expect(byName.get('__Secure-3PSIDTS')).toMatchObject({
      domain: 'accounts.youtube.com',
      hostOnly: true,
      value: 'new-ts-3',
      secure: true,
      httpOnly: true,
      expirationDate: NOW_SEC + 7200,
    })
    expect(byName.get('SIDCC')?.value).toBe('fresh-sidcc')
    expect(byName.has('VISITOR_INFO1_LIVE')).toBe(false)
    expect(byName.has('__Secure-1PSIDCC')).toBe(false)
    expect(byName.has('__Secure-3PSIDCC')).toBe(false)
    expect(byName.has('__Secure-1PSIDRTS')).toBe(false)
    expect(byName.has('__Secure-3PSIDRTS')).toBe(false)
  })

  it('gives RFC 6265 Max-Age precedence over past Expires and reports changedCount=0 when unchanged', () => {
    const first = mergeRotatedYoutubeCookies(baseYoutubeCookies(), [
      `__Secure-1PSIDTS=still-fresh; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=600; Expires=${new Date((NOW_SEC - 3600) * 1000).toUTCString()}`,
    ], NOW_SEC)
    expect(first.changedCount).toBe(1)
    expect(first.cookies.find(c => c.name === '__Secure-1PSIDTS')?.expirationDate).toBe(NOW_SEC + 600)

    const second = mergeRotatedYoutubeCookies(first.cookies, [
      `__Secure-1PSIDTS=still-fresh; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=600`,
    ], NOW_SEC)
    expect(second.changedCount).toBe(0)
  })
})

describe('parseYoutubeRotationIntervalMs', () => {
  it('parses XSSI-prefixed identity.hfcr seconds and clamps within [300s, 1800s]', () => {
    expect(parseYoutubeRotationIntervalMs(`)]}'\n[["identity.hfcr",450]]`)).toBe(450_000)
    expect(parseYoutubeRotationIntervalMs(`)]}'\n[["identity.hfcr",60]]`)).toBe(MIN_ROTATION_INTERVAL_MS)
    expect(parseYoutubeRotationIntervalMs(`)]}'\n[["identity.hfcr",99999]]`)).toBe(MAX_ROTATION_INTERVAL_MS)
    expect(parseYoutubeRotationIntervalMs(`not-json`)).toBe(DEFAULT_ROTATION_INTERVAL_MS)
    expect(parseYoutubeRotationIntervalMs(`)]}'\n[["other",450]]`)).toBe(DEFAULT_ROTATION_INTERVAL_MS)
  })
})

describe('YouTubeCookieRotator', () => {
  it('rotates official logins with scoped accounts.youtube.com cookies and skips browser-import or disabled mode', async () => {
    let clockMs = NOW_SEC * 1000
    const fetchImpl = vi.fn(async (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => {
      expect(url).toBe(YOUTUBE_ROTATE_COOKIES_URL)
      expect(init.method).toBe('POST')
      expect(init.body).toBe(YOUTUBE_ROTATE_COOKIES_BODY)
      expect(init.headers.Origin).toBe(YOUTUBE_ROTATE_COOKIES_ORIGIN)
      expect(init.headers.Cookie).toContain('LOGIN_INFO=auth-login-info')
      expect(init.headers.Cookie).toContain('__Secure-1PSIDTS=old-ts-1')
      // Scoped strictly to accounts.youtube.com: never leak .google.com or www.youtube.com host-only cookies.
      expect(init.headers.Cookie).not.toContain('google-sid-should-not-leak')
      expect(init.headers.Cookie).not.toContain('www-only-pref')
      return responseWithSetCookies(200, `)]}'\n[["identity.hfcr",420]]`, [
        `__Secure-1PSIDTS=rotated-ts; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=7200`,
      ])
    })

    const rotator = new YouTubeCookieRotator({ fetchImpl, now: () => clockMs })
    // browser-import is never rotated.
    expect(await rotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'browser-import' })).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()

    // official login rotates on first due attempt.
    const rotated = await rotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(rotated?.find(c => c.name === '__Secure-1PSIDTS')?.value).toBe('rotated-ts')
    expect(rotated?.find(c => c.name === 'LOGIN_INFO')?.value).toBe('auth-login-info')

    // Throttled until server-provided 420s interval elapses.
    clockMs += 419_000
    expect(await rotator.ensureFreshForExtraction({ cookies: rotated!, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    clockMs += 2_000
    await rotator.ensureFreshForExtraction({ cookies: rotated!, loginSource: 'official' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    // Disabled rotator (offlineE2e) never touches network or schedules background work.
    const disabledFetch = vi.fn()
    const disabled = new YouTubeCookieRotator({ enabled: false, fetchImpl: disabledFetch })
    const runner = vi.fn(async () => 'skipped')
    disabled.startBackground(runner)
    expect(await disabled.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })).toBeNull()
    expect(disabledFetch).not.toHaveBeenCalled()
    expect(runner).not.toHaveBeenCalled()
    rotator.dispose()
    disabled.dispose()
  })

  it('applies 60s min-gap, 3-failure exponential backoff, 429 and 401/403 backoff without wiping credentials', async () => {
    let clockMs = NOW_SEC * 1000
    let mode: 'network-error' | '429' | '403' | '200' = 'network-error'
    const fetchImpl = vi.fn(async () => {
      if (mode === 'network-error') throw new Error('ECONNRESET')
      if (mode === '429') return responseWithSetCookies(429, 'rate limited')
      if (mode === '403') return responseWithSetCookies(403, 'forbidden')
      return responseWithSetCookies(200, `)]}'\n[["identity.hfcr",600]]`, [
        `__Secure-1PSIDTS=recovered-ts; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=7200`,
      ])
    })

    const rotator = new YouTubeCookieRotator({ fetchImpl, now: () => clockMs })
    const cookies = baseYoutubeCookies()

    // Failure 1 -> only 60s min gap (below 3-failure threshold).
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    clockMs += MIN_ATTEMPT_GAP_MS - 1
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    // Failure 2 -> still below 3-failure threshold.
    clockMs += 1
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    // Failure 3 -> enters exponential backoff (starts at intervalMs = 10 min).
    clockMs += MIN_ATTEMPT_GAP_MS
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    clockMs += DEFAULT_ROTATION_INTERVAL_MS - 1
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    // Failure 4 -> backoff doubles to 20 min.
    clockMs += 1
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    clockMs += DEFAULT_ROTATION_INTERVAL_MS * 2 - 1
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(4)

    // Caps at MAX_BACKOFF_MS after repeated failures.
    for (let i = 0; i < 6; i++) {
      clockMs += MAX_BACKOFF_MS
      await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    }
    const callsAfterCap = fetchImpl.mock.calls.length
    clockMs += MAX_BACKOFF_MS - 1
    await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    expect(fetchImpl).toHaveBeenCalledTimes(callsAfterCap)

    // resetState(false) clears backoff so 429 can be tested cleanly.
    rotator.resetState(false)
    mode = '429'
    await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    const callsAfter429 = fetchImpl.mock.calls.length
    clockMs += RATE_LIMIT_BACKOFF_MS - 1
    await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    expect(fetchImpl).toHaveBeenCalledTimes(callsAfter429)

    // 403 backs off for 60 minutes without deleting credentials.
    clockMs += 1
    mode = '403'
    await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    const callsAfter403 = fetchImpl.mock.calls.length
    clockMs += AUTH_REJECTED_BACKOFF_MS - 1
    await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    expect(fetchImpl).toHaveBeenCalledTimes(callsAfter403)

    // resetState(true) after fresh login defers next rotation for a full interval.
    mode = '200'
    rotator.resetState(true)
    clockMs += DEFAULT_ROTATION_INTERVAL_MS - 1
    expect(await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(callsAfter403)

    clockMs += 1
    const recovered = await rotator.ensureFreshForExtraction({ cookies, loginSource: 'official' })
    expect(recovered?.find(c => c.name === '__Secure-1PSIDTS')?.value).toBe('recovered-ts')
    rotator.dispose()
  })

  it('aborts in-flight rotation on abortAndReset/dispose and schedules non-overlapping background ticks', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW_SEC * 1000)
    let seenSignal: AbortSignal | undefined
    let releaseRequest!: () => void
    const fetchImpl = vi.fn((_url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => {
      seenSignal = init.signal
      return new Promise<Response>((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        releaseRequest = () => resolve(responseWithSetCookies(200, `)]}'\n[["identity.hfcr",600]]`, [
          `__Secure-1PSIDTS=bg-ts; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=7200`,
        ]))
      })
    })

    const rotator = new YouTubeCookieRotator({ fetchImpl, initialBackgroundDelayMs: 1_000 })
    const pending = rotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })
    await Promise.resolve()
    expect(seenSignal?.aborted).toBe(false)
    rotator.abortAndReset()
    expect(seenSignal?.aborted).toBe(true)
    expect(await pending).toBeNull()

    // Background loop fires after initial delay, skips idle ticks at full interval instead of tight looping, and stops on dispose.
    const runs: number[] = []
    let idle = true
    rotator.startBackground(async rotate => {
      runs.push(Date.now())
      if (idle) return 'skipped'
      return await rotate({ cookies: baseYoutubeCookies(), loginSource: 'official' })
    })

    await vi.advanceTimersByTimeAsync(1_000)
    expect(runs).toHaveLength(1)
    // Next tick when idle must wait DEFAULT_ROTATION_INTERVAL_MS (600s), not 1s!
    await vi.advanceTimersByTimeAsync(599_000)
    expect(runs).toHaveLength(1)

    idle = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runs).toHaveLength(2)
    releaseRequest()
    await Promise.resolve()
    await Promise.resolve()

    rotator.dispose()
    await vi.advanceTimersByTimeAsync(DEFAULT_ROTATION_INTERVAL_MS * 2)
    expect(runs).toHaveLength(2)
  })

  it('blocks direct loopback/private DNS addresses on default safeFetch transport while permitting public/Fake-IP filtering', async () => {
    const resolve = vi.fn(async () => ['127.0.0.1', '10.0.0.5', '::1'])
    const rotator = new YouTubeCookieRotator({
      resolve,
      network: () => ({ route: async () => ({ kind: 'direct' }) }),
    })
    const result = await rotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })
    expect(result).toBeNull()
    expect(resolve).toHaveBeenCalledWith('accounts.youtube.com')
    rotator.dispose()

    const okResponse = () => responseWithSetCookies(200, `)]}'\n[["identity.hfcr",600]]`, [
      `__Secure-1PSIDTS=rotated-ok; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=7200`,
    ])

    // 1. Fake-IPv6 pools (fc00::/18, fdfe:dcba:9876::/48) pass through default safeFetch even when allowPrivate is false.
    const fakeV6Fetch = vi.fn<typeof fetch>(async () => okResponse())
    const fakeV6Rotator = new YouTubeCookieRotator({
      resolve: async () => ['fc00::1', 'fdfe:dcba:9876::1'],
      transportFetch: fakeV6Fetch,
      network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, allowPrivate: false } }),
    })
    const fakeV6Rotated = await fakeV6Rotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })
    expect(fakeV6Fetch).toHaveBeenCalledTimes(1)
    expect(fakeV6Rotated?.find(cookie => cookie.name === '__Secure-1PSIDTS')?.value).toBe('rotated-ok')
    fakeV6Rotator.dispose()

    // 2. Custom transparent-proxy private IPs (e.g. 10.x / fd00::) follow media.allowPrivate.
    const allowPrivateFetch = vi.fn<typeof fetch>(async () => okResponse())
    const allowPrivateRotator = new YouTubeCookieRotator({
      resolve: async () => ['10.0.0.5', 'fd00::1'],
      transportFetch: allowPrivateFetch,
      network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, allowPrivate: true } }),
    })
    const allowPrivateRotated = await allowPrivateRotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })
    expect(allowPrivateFetch).toHaveBeenCalledTimes(1)
    expect(allowPrivateRotated?.find(cookie => cookie.name === '__Secure-1PSIDTS')?.value).toBe('rotated-ok')
    allowPrivateRotator.dispose()

    const denyPrivateFetch = vi.fn<typeof fetch>(async () => okResponse())
    const denyPrivateRotator = new YouTubeCookieRotator({
      resolve: async () => ['10.0.0.5', 'fd00::1'],
      transportFetch: denyPrivateFetch,
      network: () => ({ route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, allowPrivate: false } }),
    })
    expect(await denyPrivateRotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'official' })).toBeNull()
    expect(denyPrivateFetch).not.toHaveBeenCalled()
    denyPrivateRotator.dispose()
  })

  it('rotates browser-import sessions only when isolated keepalive is explicitly opted in', async () => {
    let clockMs = 1_700_000_000_000
    const fetchImpl = vi.fn(async () => responseWithSetCookies(200, `)]}'\n[["identity.hfcr",600]]`, [
      `__Secure-1PSIDTS=isolated-new; Domain=.youtube.com; Path=/; Secure; HttpOnly; Max-Age=7200`,
    ]))
    const rotator = new YouTubeCookieRotator({ fetchImpl, now: () => clockMs })

    expect(await rotator.ensureFreshForExtraction({ cookies: baseYoutubeCookies(), loginSource: 'browser-import' })).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()

    const rotated = await rotator.ensureFreshForExtraction({
      cookies: baseYoutubeCookies(),
      loginSource: 'browser-import',
      keepalive: true,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(rotated?.find(cookie => cookie.name === '__Secure-1PSIDTS')?.value).toBe('isolated-new')
    rotator.dispose()
  })
})
