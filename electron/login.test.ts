import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChromeLoginDriver, CHROMIUM_DO_NOT_DE_ELEVATE_FLAG, EDGE_SKIP_COMPAT_RELAUNCH_FLAG, LoginError, LoginManager, YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG, formatChromiumProxyArgs, formatFirefoxProxyPrefs, resolveLoginBrowserProxy, type LiveCdpSession } from './login'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import type { BrowserLoginDriver } from './login'
import type { BrowserCookie } from './cookies'
import { CookieStore } from './cookies'
import { LOGIN_COOKIES_DIR } from './privateStorage'
import type { EmbeddedLoginDriver, EmbeddedLoginRequest } from './embeddedLoginContracts'

let root: string
const cookies: BrowserCookie[] = [
  { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'never-leak-this-login', session: true },
  { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'never-leak-this-value', session: true },
]
const invalidDestinations = [
  { platform: 'douyu', destination: 'https://outside.example/' },
  { platform: 'douyu', destination: 'https://yuba.douyu.com/' },
  { platform: 'douyu', destination: 'youtube' },
  { platform: 'douyu', destination: null },
  { platform: 'douyu', destination: { url: 'https://yuba.douyu.com/' } },
  { platform: 'youtube', destination: 'yuba' },
  { platform: 'youtube', destination: 'room:9999' },
  { platform: 'douyu', destination: 'room:0' },
  { platform: 'douyu', destination: 'room:09999' },
  { platform: 'douyu', destination: 'room:9999?next=https://outside.example/' },
  { platform: 'douyu', destination: 'room:1234567890123' },
  { platform: 'douyu', destination: 'room:9999\n' },
  { platform: 'youtube', destination: 'fish-act:9999' },
  { platform: 'douyin', destination: 'yuba' },
  { platform: 'douyin', destination: 'room:9999' },
  { platform: 'douyu', destination: 'fish-act:9999&other=1' },
  { platform: 'douyu', destination: 'fish-act:0' },
] as const
beforeEach(() => {
  const temporary = os.tmpdir()
  fs.mkdirSync(temporary, { recursive: true })
  root = fs.mkdtempSync(path.join(temporary, 'login-'))
})
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks() })

function fixture(driver: BrowserLoginDriver = { login: vi.fn(async () => cookies) }) {
  return { driver, manager: new LoginManager(root, { driver, chromeExecutable: 'test-chrome' }) }
}


function pauseOpen(): () => void {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  const open = fs.promises.open
  vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => { await ready; return open(...args) })
  return () => release()
}

describe('LoginManager', () => {
  it('launches the dedicated platform profile and returns only safe metadata', async () => {
    const { manager, driver } = fixture()
    expect(await manager.login('youtube')).toEqual({ cookieCount: 2, authKeysPresent: ['LOGIN_INFO', 'SAPISID'] })
    expect(driver.login).toHaveBeenCalledWith('test-chrome', path.join(root, 'browser-profile', 'youtube'), 'youtube', expect.any(AbortSignal), undefined)
    expect(await manager.loginStatus()).toMatchObject({ youtube: { loggedIn: true, loginSource: 'official', hasSessionCookies: true } })
    expect(JSON.stringify(await manager.loginStatus())).not.toMatch(/never-leak-this/)
    await manager.dispose()
  })

  it('cleans stale YouTube Chrome profile state before login and distinguishes official vs browser-import loginSource', async () => {
    const profileDir = path.join(root, 'browser-profile', 'youtube')
    fs.mkdirSync(profileDir, { recursive: true })
    fs.writeFileSync(path.join(profileDir, 'Cookies'), 'stale-rotated-state')
    const driver = { login: vi.fn(async (_executable: string, profile: string) => {
      expect(fs.existsSync(path.join(profile, 'Cookies'))).toBe(false)
      return cookies
    }) }
    const manager = new LoginManager(root, { driver, chromeExecutable: 'test-chrome' })
    await manager.login('youtube')
    expect((await manager.loginStatus()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })

    await manager.importCookies('youtube', cookies, { username: '浏览器频道' })
    expect((await manager.loginStatus()).youtube).toMatchObject({ loggedIn: true, loginSource: 'browser-import', nickname: '浏览器频道' })

    // Legacy files without # Fy1Sync-Login-Source infer official vs browser-import from recorded identity.
    const store = new CookieStore(root)
    store.write('youtube', cookies)
    expect((await manager.loginStatus()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
    store.write('youtube', cookies, { username: '旧版导入频道' })
    expect((await manager.loginStatus()).youtube).toMatchObject({ loggedIn: true, loginSource: 'browser-import' })
    await manager.dispose()
  })

  it('uses Chrome login for Twitch even when embeddedDriver is configured, attaches identity, and invalidates OAuth on logout', async () => {
    const twitchCookies: BrowserCookie[] = [{ domain: '.twitch.tv', path: '/', name: 'auth-token', value: '0123456789abcdefghijklmnopqrst', secure: true, session: true }]
    const driver = { login: vi.fn(async () => twitchCookies) }
    const embeddedDriver = { login: vi.fn(async () => []) }
    const identify = vi.fn(async () => ({ uid: '42', username: 'twitch_viewer' }))
    const manager = new LoginManager(root, { driver, embeddedDriver, identify, chromeExecutable: 'test-chrome' })
    expect(await manager.login('twitch')).toEqual({ cookieCount: 1, authKeysPresent: ['auth-token'] })
    expect(embeddedDriver.login).not.toHaveBeenCalled()
    expect(driver.login).toHaveBeenCalledWith('test-chrome', path.join(root, 'browser-profile', 'twitch'), 'twitch', expect.any(AbortSignal), undefined)
    expect(identify).toHaveBeenCalledExactlyOnceWith('twitch', twitchCookies, expect.any(AbortSignal))
    expect((await manager.loginStatus()).twitch).toMatchObject({ loggedIn: true, nickname: 'twitch_viewer', authKeysPresent: ['auth-token'] })
    expect(await manager.twitchAuthorization('https://gql.twitch.tv/gql')).toBe('OAuth 0123456789abcdefghijklmnopqrst')
    await manager.logout('twitch')
    expect(await manager.twitchAuthorization('https://gql.twitch.tv/gql')).toBe('')
    expect((await manager.loginStatus()).twitch).toMatchObject({ loggedIn: false })
    await manager.dispose()
  })

  it('reuses the Douyu profile for Yuba and preserves cookie request scopes', async () => {
    const douyuCookies: BrowserCookie[] = [
      { domain: 'www.douyu.com', path: '/', name: 'acf_auth', value: 'synthetic-main', hostOnly: true, session: true },
      { domain: '.douyu.com', path: '/', name: 'acf_uid', value: '42', session: true },
      { domain: 'yuba.douyu.com', path: '/', name: 'acf_yb_t', value: 'synthetic-yuba', hostOnly: true, session: true },
    ]
    const driver = { login: vi.fn<BrowserLoginDriver['login']>().mockResolvedValueOnce(douyuCookies.slice(0, 2)).mockResolvedValueOnce(douyuCookies) }
    const { manager } = fixture(driver)
    await manager.login('douyu')
    expect(await manager.login('douyu', 'yuba')).toEqual({ cookieCount: 3, authKeysPresent: ['acf_uid', 'acf_auth'] })
    const profile = path.join(root, 'browser-profile', 'douyu')
    expect(driver.login).toHaveBeenNthCalledWith(1, 'test-chrome', profile, 'douyu', expect.any(AbortSignal), undefined)
    expect(driver.login).toHaveBeenNthCalledWith(2, 'test-chrome', profile, 'douyu', expect.any(AbortSignal), 'yuba')
    const yuba = await manager.cookieHeader('douyu', 'https://yuba.douyu.com/')
    expect(yuba).toContain('acf_uid=42')
    expect(yuba).toContain('acf_yb_t=synthetic-yuba')
    expect(yuba).not.toContain('synthetic-main')
    const main = await manager.cookieHeader('douyu', 'https://www.douyu.com/')
    expect(main).toContain('acf_auth=synthetic-main')
    expect(main).not.toContain('synthetic-yuba')
    expect(JSON.stringify(await manager.loginStatus())).not.toContain('synthetic-')
    await manager.dispose()
  })

  it.each(invalidDestinations)('rejects unsupported destinations before finding Chrome or preparing a profile (%j)', async ({ platform, destination }) => {
    const findChrome = vi.fn(() => 'test-chrome')
    const driver = { login: vi.fn(async () => cookies) }
    const manager = new LoginManager(root, { driver, findChrome })
    await expect(manager.login(platform, destination as unknown as 'yuba')).rejects.toMatchObject({ code: 'login-failed' })
    expect(findChrome).not.toHaveBeenCalled()
    expect(driver.login).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
    await manager.dispose()
  })

  it('classifies missing Chrome and can retry without a stale operation', async () => {
    const driver = { login: vi.fn(async () => cookies) }
    const manager = new LoginManager(root, { driver, findChrome: () => undefined })
    await expect(manager.login('youtube')).rejects.toMatchObject({
      code: 'chrome-not-found',
      message: expect.stringMatching(/Chrome.*Edge.*Firefox/),
    })
    await expect(manager.login('youtube')).rejects.toMatchObject({ code: 'chrome-not-found' })
    expect(driver.login).not.toHaveBeenCalled()
  })

  it('isolates Edge and Firefox login profiles from Chrome, cleans disposable Twitch profiles, and removes reusable profiles on logout', async () => {
    const twitchCookies: BrowserCookie[] = [{ domain: '.twitch.tv', path: '/', name: 'auth-token', value: '0123456789abcdefghijklmnopqrst', secure: true, session: true }]
    const douyuCookies: BrowserCookie[] = [
      { domain: '.douyu.com', path: '/', name: 'acf_auth', value: 'synthetic-auth', session: true },
      { domain: '.douyu.com', path: '/', name: 'acf_uid', value: '42', session: true },
    ]
    const driver = { login: vi.fn<BrowserLoginDriver['login']>(async (_exec, profile, platform) => {
      fs.writeFileSync(path.join(profile, 'marker.txt'), platform)
      return platform === 'twitch' ? twitchCookies : platform === 'douyu' ? douyuCookies : cookies
    }) }
    let currentBrowser: { kind: 'chrome' | 'edge' | 'firefox'; executable: string } = { kind: 'edge', executable: 'C:\\Edge\\msedge.exe' }
    const manager = new LoginManager(root, { driver, findBrowser: () => currentBrowser })

    await manager.login('youtube')
    expect(driver.login).toHaveBeenLastCalledWith('C:\\Edge\\msedge.exe', path.join(root, 'browser-profile', 'edge', 'youtube'), 'youtube', expect.any(AbortSignal), undefined, 'edge')

    // Disposable Twitch profiles are isolated per browser and wiped right after login exits.
    const edgeTwitchProfile = path.join(root, 'browser-profile', 'edge', 'twitch')
    await manager.login('twitch')
    expect(driver.login).toHaveBeenLastCalledWith('C:\\Edge\\msedge.exe', edgeTwitchProfile, 'twitch', expect.any(AbortSignal), undefined, 'edge')
    expect(fs.existsSync(edgeTwitchProfile)).toBe(false)

    currentBrowser = { kind: 'firefox', executable: 'C:\\Firefox\\firefox.exe' }
    const firefoxTwitchProfile = path.join(root, 'browser-profile', 'firefox', 'twitch')
    await manager.login('twitch')
    expect(driver.login).toHaveBeenLastCalledWith('C:\\Firefox\\firefox.exe', firefoxTwitchProfile, 'twitch', expect.any(AbortSignal), undefined, 'firefox')
    expect(fs.existsSync(firefoxTwitchProfile)).toBe(false)

    currentBrowser = { kind: 'chrome', executable: 'C:\\Chrome\\chrome.exe' }
    const chromeTwitchProfile = path.join(root, 'browser-profile', 'twitch')
    await manager.login('twitch')
    expect(driver.login).toHaveBeenLastCalledWith('C:\\Chrome\\chrome.exe', chromeTwitchProfile, 'twitch', expect.any(AbortSignal), undefined)
    expect(fs.existsSync(chromeTwitchProfile)).toBe(false)

    // Reusable Douyu profiles remain isolated across browsers and are all removed on logout.
    currentBrowser = { kind: 'edge', executable: 'C:\\Edge\\msedge.exe' }
    await manager.login('douyu')
    const edgeDouyuProfile = path.join(root, 'browser-profile', 'edge', 'douyu')
    currentBrowser = { kind: 'firefox', executable: 'C:\\Firefox\\firefox.exe' }
    await manager.login('douyu')
    const firefoxDouyuProfile = path.join(root, 'browser-profile', 'firefox', 'douyu')
    currentBrowser = { kind: 'chrome', executable: 'C:\\Chrome\\chrome.exe' }
    await manager.login('douyu')
    const chromeDouyuProfile = path.join(root, 'browser-profile', 'douyu')

    expect(fs.existsSync(edgeDouyuProfile)).toBe(true)
    expect(fs.existsSync(firefoxDouyuProfile)).toBe(true)
    expect(fs.existsSync(chromeDouyuProfile)).toBe(true)

    await manager.logout('douyu')
    expect(fs.existsSync(edgeDouyuProfile)).toBe(false)
    expect(fs.existsSync(firefoxDouyuProfile)).toBe(false)
    expect(fs.existsSync(chromeDouyuProfile)).toBe(false)
    await manager.dispose()
  })

  it('masks browser exceptions that may contain credentials', async () => {
    const { manager } = fixture({ login: async () => { throw new Error('cookie=never-leak-this-value') } })
    await expect(manager.login('youtube')).rejects.toMatchObject({ code: 'login-failed', message: '平台登录或账号读取失败，请关闭此平台的登录页面后重试' })
  })

  it.each([
    [],
    [{ domain: '.youtube.com', name: 'PREF', value: 'synthetic-pref' }],
    [{ domain: '.youtube.com', name: 'SAPISID', value: 'missing-login-info' }],
    [{ domain: '.outside.example', name: 'SAPISID', value: 'synthetic-wrong-domain' }],
    [{ domain: '.youtube.com', name: 'LOGIN_INFO', value: 'synthetic-login' }, { domain: '.youtube.com', name: 'SAPISID', value: 'synthetic-expired', expirationDate: 1 }],
    [{ domain: '.youtube.com', name: 'SAPISID', value: '' }],
  ].map(missing => ({ missing })))('preserves an existing cookie file when export lacks valid authentication (%j)', async ({ missing }) => {
    const driver = { login: vi.fn<BrowserLoginDriver['login']>().mockResolvedValueOnce(cookies).mockResolvedValueOnce(missing) }
    const { manager } = fixture(driver)
    await manager.login('youtube')
    const target = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    const previous = fs.readFileSync(target)
    await expect(manager.login('youtube')).rejects.toMatchObject({ code: 'login-incomplete', message: expect.stringContaining('登录未完成') })
    expect(fs.readFileSync(target)).toEqual(previous)
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(true)
    await manager.dispose()
  })

  it('does not create an empty cookie file after an incomplete first login', async () => {
    const { manager } = fixture({ login: async () => [] })
    await expect(manager.login('douyu')).rejects.toMatchObject({ code: 'login-incomplete' })
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(false)
    await manager.dispose()
  })

  it('rejects duplicate login and aborts the current profile owner before logout', async () => {
    let browserStopped = false
    const { manager } = fixture({ login: (_executable, _profile, _platform, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { browserStopped = true; reject(new Error('aborted private browser')) }, { once: true })
    }) })
    const login = manager.login('youtube')
    const rejected = expect(login).rejects.toMatchObject({ code: 'login-cancelled' })
    await expect(manager.login('youtube')).rejects.toMatchObject({ code: 'login-busy' })
    await manager.logout('youtube')
    await rejected
    expect(browserStopped).toBe(true)
    expect(fs.existsSync(path.join(root, 'browser-profile', 'youtube'))).toBe(false)
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(false)
  })

  it('does not save cookies from a late browser response after cancellation', async () => {
    let finish!: (value: BrowserCookie[]) => void
    const { manager } = fixture({ login: () => new Promise(resolve => { finish = resolve }) })
    const login = manager.login('youtube')
    const rejected = expect(login).rejects.toMatchObject({ code: 'login-cancelled' })
    const logout = manager.logout('youtube')
    finish(cookies)
    await logout
    await rejected
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(false)
  })

  it.each([undefined, 'yuba'] as const)('shares the Douyu login lock and logout cancellation with destination %s', async destination => {
    const { manager, driver } = fixture({ login: vi.fn((_executable, _profile, _platform, signal) => new Promise<BrowserCookie[]>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('synthetic cancellation')), { once: true })
    })) })
    const pending = manager.login('douyu', destination)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'login-cancelled' })
    await expect(manager.login('douyu')).rejects.toMatchObject({ code: 'login-busy' })
    await expect(manager.login('douyu', 'yuba')).rejects.toMatchObject({ code: 'login-busy' })
    await manager.logout('douyu')
    await rejected
    expect(driver.login).toHaveBeenCalledTimes(1)
    expect((await manager.loginStatus()).douyu.loggedIn).toBe(false)
    await manager.dispose()
  })

  it('aborts active logins on disposal and prevents further profile launch', async () => {
    const { manager, driver } = fixture({ login: vi.fn((_executable, _profile, _platform, signal) => new Promise<BrowserCookie[]>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
    })) })
    const login = manager.login('douyu')
    const rejected = expect(login).rejects.toMatchObject({ code: 'login-cancelled' })
    await manager.dispose()
    await rejected
    await expect(manager.login('youtube')).rejects.toMatchObject({ code: 'login-cancelled' })
    expect(driver.login).toHaveBeenCalledTimes(1)
    expect(await manager.cookieHeader('douyu')).toBe('')
  })

  it('exposes temporary cookie context only to the main-process consumer', async () => {
    const { manager } = fixture()
    await manager.login('youtube')
    let temporary = ''
    await manager.withTemporaryCookies('youtube', async file => { temporary = file!; expect(fs.existsSync(file!)).toBe(true) })
    expect(fs.existsSync(temporary)).toBe(false)
    await manager.logout('youtube')
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(false)
  })

  it.each(['logout', 'login', 'dispose'] as const)('discards a cookie read that finishes after %s invalidation', async action => {
    const oldCookies: BrowserCookie[] = [{ domain: '.douyu.com', name: 'acf_auth', value: 'old-session', session: true }, { domain: '.douyu.com', name: 'acf_uid', value: '42', session: true }]
    const newCookies: BrowserCookie[] = [{ domain: '.douyu.com', name: 'acf_auth', value: 'new-session', session: true }, { domain: '.douyu.com', name: 'acf_uid', value: '42', session: true }]
    const release = pauseOpen()
    const driver = { login: vi.fn<BrowserLoginDriver['login']>().mockResolvedValue(oldCookies) }
    const manager = new LoginManager(root, { chromeExecutable: 'test-chrome', driver })
    await manager.login('douyu')
    const pending = manager.cookieHeader('douyu')
    if (action === 'logout') await manager.logout('douyu')
    else if (action === 'dispose') await manager.dispose()
    else { driver.login.mockResolvedValue(newCookies); await manager.login('douyu') }
    release()
    await expect(pending).resolves.toBe('')
    if (action === 'login') await expect(manager.cookieHeader('douyu')).resolves.toBe('acf_auth=new-session; acf_uid=42')
    await manager.dispose()
  })

  it('masks asynchronous storage errors at the public login boundary', async () => {
    const driver = { login: vi.fn<BrowserLoginDriver['login']>().mockResolvedValue([{ domain: '.douyu.com', name: 'acf_auth', value: 'secret', session: true }, { domain: '.douyu.com', name: 'acf_uid', value: '42', session: true }]) }
    const manager = new LoginManager(root, { chromeExecutable: 'test-chrome', driver })
    await manager.login('douyu')
    vi.spyOn(fs.promises, 'open').mockRejectedValue(new Error('private filesystem error and cookie data'))
    await expect(manager.cookieHeader('douyu')).rejects.toMatchObject({ code: 'cookie-storage-failed', message: '登录信息保存失败，请重试' })
    await expect(manager.loginStatus()).rejects.toMatchObject({ code: 'cookie-storage-failed', message: '登录信息保存失败，请重试' })
    await manager.dispose()
  })

  it('never delivers a temporary cookie file to a consumer after disposal during a pending file read', async () => {
    const release = pauseOpen()
    const manager = new LoginManager(root, { chromeExecutable: 'test-chrome', driver: { login: vi.fn(async () => cookies) } })
    await manager.login('youtube')
    const consumer = vi.fn(async () => 'must not run')
    const pending = manager.withTemporaryCookies('youtube', consumer)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'login-cancelled' })
    await manager.dispose()
    release()
    await rejected
    expect(consumer).not.toHaveBeenCalled()
    expect(fs.readdirSync(path.join(root, LOGIN_COOKIES_DIR))).toEqual(['youtube.txt'])
  })

  it('cancels queued YouTube temporary cookie waiters immediately on logout without waiting for an active extraction', async () => {
    const { manager } = fixture()
    await manager.login('youtube')
    let releaseFirst!: () => void
    const firstHold = new Promise<void>(resolve => { releaseFirst = resolve })
    let firstEntered!: () => void
    const entered = new Promise<void>(resolve => { firstEntered = resolve })

    const first = manager.withTemporaryCookies('youtube', async () => {
      firstEntered()
      await firstHold
      return 'first'
    })
    await entered

    const queuedConsumer = vi.fn(async () => 'never')
    const second = manager.withTemporaryCookies('youtube', queuedConsumer)
    const secondRejected = expect(second).rejects.toMatchObject({ code: 'login-cancelled' })

    await manager.logout('youtube')
    await secondRejected
    expect(queuedConsumer).not.toHaveBeenCalled()

    releaseFirst()
    await first
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(false)
    await manager.dispose()
  })
})

function fakeChild(pid: number) {
  const writer = new PassThrough()
  const reader = new PassThrough()
  return Object.assign(new EventEmitter(), {
    pid, exitCode: null as number | null, signalCode: null, stdio: [null, null, null, writer, reader],
    kill: vi.fn(() => true), writer, reader,
  }) as unknown as ChildProcess & { writer: PassThrough; reader: PassThrough }
}

describe('embedded platform LoginManager', () => {
  const auth = (platform: 'douyu' | 'bilibili' | 'huya', value = 'fixture-private-ticket'): BrowserCookie[] => {
    const names = platform === 'douyu' ? ['acf_uid', 'acf_auth'] : platform === 'bilibili' ? ['DedeUserID', 'SESSDATA'] : ['udb_uid', 'udb_biztoken']
    return names.map((name, index) => ({ domain: `.${platform}.com`, path: '/', name, value: index ? value : '42',
      session: true, secure: true, httpOnly: true, sameSite: 'lax' }))
  }

  it.each(['douyu', 'bilibili', 'huya'] as const)('uses %s embedded login without finding Chrome or creating browser profiles', async platform => {
    const findChrome = vi.fn(() => undefined)
    const driver = { login: vi.fn(async () => cookies) }
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>(async () => auth(platform)) }
    const manager = new LoginManager(root, { driver, embeddedDriver, findChrome })
    const result = await manager.login(platform, undefined, '账号甲')
    expect(result).toMatchObject({ cookieCount: 2 })
    expect(embeddedDriver.login).toHaveBeenCalledExactlyOnceWith({ platform, signal: expect.any(AbortSignal), destination: undefined, accountLabel: '账号甲' })
    expect(findChrome).not.toHaveBeenCalled()
    expect(driver.login).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(root, 'browser-profile'))).toBe(false)
    expect((await manager.loginStatus())[platform].loggedIn).toBe(true)
    expect(JSON.stringify(result)).not.toContain('fixture-private-ticket')
    await manager.dispose()
  })

  it.each(['bilibili', 'huya'] as const)('fails closed when %s has no embedded driver', async platform => {
    const findChrome = vi.fn(() => 'fixture-chrome')
    const driver = { login: vi.fn(async () => cookies) }
    const manager = new LoginManager(root, { findChrome, driver })
    await expect(manager.login(platform)).rejects.toMatchObject({ code: 'login-failed' })
    expect(findChrome).not.toHaveBeenCalled()
    expect(driver.login).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
    const spawn = vi.fn(() => fakeChild(101))
    await expect(new ChromeLoginDriver({ spawn }).login('chrome', root, platform, new AbortController().signal)).rejects.toMatchObject({ code: 'login-failed' })
    expect(spawn).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it('keeps YouTube on the existing Chrome driver when an embedded driver exists', async () => {
    const embeddedDriver = { login: vi.fn(async () => auth('douyu')) }
    const driver = { login: vi.fn(async () => cookies) }
    const manager = new LoginManager(root, { driver, embeddedDriver, chromeExecutable: 'test-chrome' })
    await manager.login('youtube')
    expect(driver.login).toHaveBeenCalledTimes(1)
    expect(embeddedDriver.login).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it.each(['yuba', 'room:9999', 'fish-act:9999'] as const)('injects only the initiating account for website destination %s', async destination => {
    const first = new CookieStore(root)
    first.write('douyu', auth('douyu', 'fixture-account-a'))
    const otherRoot = path.join(root, 'other-account')
    fs.mkdirSync(otherRoot)
    new CookieStore(otherRoot).write('douyu', auth('douyu', 'fixture-account-b'))
    first.write('bilibili', auth('bilibili', 'fixture-bili'))
    const set = vi.fn(async (_details: unknown) => {})
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>(async request => {
      expect(request.destination).toBe(destination)
      expect(request.accountLabel).toBe('启动账号')
      await request.initializeSession!({ cookies: { set } })
      return auth('douyu', 'fixture-account-a')
    }) }
    const manager = new LoginManager(root, { embeddedDriver })
    await manager.login('douyu', destination, '启动账号')
    expect(set).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(set.mock.calls)).toContain('fixture-account-a')
    expect(JSON.stringify(set.mock.calls)).not.toMatch(/fixture-account-b|fixture-bili/)
    expect(set.mock.calls[1]![0]).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' })
    await manager.dispose()
  })

  it('starts a normal login without initializing the previous session', async () => {
    new CookieStore(root).write('douyu', auth('douyu', 'old-ticket'))
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>(async request => {
      expect(request.initializeSession).toBeUndefined()
      return auth('douyu', 'new-ticket')
    }) }
    const manager = new LoginManager(root, { embeddedDriver })
    await manager.login('douyu')
    expect(await manager.cookieHeader('douyu')).toContain('acf_auth=new-ticket')
    await manager.dispose()
  })

  it.each(['douyu', 'bilibili', 'huya'] as const)('keeps previous %s credentials on incomplete or failed embedded authentication', async platform => {
    new CookieStore(root).write(platform, auth(platform, 'old-ticket'))
    const file = path.join(root, LOGIN_COOKIES_DIR, `${platform}.txt`)
    const previous = fs.readFileSync(file)
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>().mockResolvedValueOnce(auth(platform).slice(0, 1))
      .mockRejectedValueOnce(new Error('private-cookie=secret-value')) }
    const manager = new LoginManager(root, { embeddedDriver })
    await expect(manager.login(platform)).rejects.toMatchObject({ code: 'login-incomplete' })
    expect(fs.readFileSync(file)).toEqual(previous)
    await expect(manager.login(platform)).rejects.toMatchObject({ code: 'login-failed' })
    expect(fs.readFileSync(file)).toEqual(previous)
    expect((await manager.loginStatus())[platform].loggedIn).toBe(true)
    await manager.dispose()
  })

  it.each(['douyu', 'bilibili', 'huya'] as const)('rejects duplicate %s attempts and suppresses late writes after logout', async platform => {
    let finish!: (value: BrowserCookie[]) => void
    let request!: EmbeddedLoginRequest
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>(value => { request = value; return new Promise(resolve => { finish = resolve }) }) }
    const manager = new LoginManager(root, { embeddedDriver })
    const pending = manager.login(platform)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'login-cancelled' })
    await expect(manager.login(platform)).rejects.toMatchObject({ code: 'login-busy' })
    const logout = manager.logout(platform)
    expect(request.signal.aborted).toBe(true)
    finish(auth(platform))
    await logout
    await rejected
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, `${platform}.txt`))).toBe(false)
    await manager.dispose()
  })

  it('rejects a website initializer after its initiating attempt is cancelled', async () => {
    new CookieStore(root).write('douyu', auth('douyu'))
    let request!: EmbeddedLoginRequest
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>(value => {
      request = value
      return new Promise((_resolve, reject) => value.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    }) }
    const manager = new LoginManager(root, { embeddedDriver })
    const rejected = expect(manager.login('douyu', 'yuba')).rejects.toMatchObject({ code: 'login-cancelled' })
    await manager.dispose()
    await rejected
    const set = vi.fn(async () => {})
    await expect(request.initializeSession!({ cookies: { set } })).rejects.toMatchObject({ code: 'login-cancelled' })
    expect(set).not.toHaveBeenCalled()
  })

  it.each(['bilibili', 'huya'] as const)('discards a pending %s header after a login revision changes', async platform => {
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>().mockResolvedValue(auth(platform, 'old-ticket')) }
    const manager = new LoginManager(root, { embeddedDriver })
    await manager.login(platform)
    const release = pauseOpen()
    const pending = manager.cookieHeader(platform)
    embeddedDriver.login.mockResolvedValue(auth(platform, 'new-ticket'))
    await manager.login(platform)
    release()
    expect(await pending).toBe('')
    expect(await manager.cookieHeader(platform)).toContain('new-ticket')
    await manager.dispose()
  })
})

describe('system Chrome pipe login', () => {
  it.each([
    { platform: 'youtube', destination: undefined, url: 'https://www.youtube.com/account' },
    { platform: 'douyu', destination: undefined, url: 'https://www.douyu.com' },
    { platform: 'douyin', destination: undefined, url: 'https://live.douyin.com/' },
    { platform: 'douyu', destination: 'yuba', url: 'https://yuba.douyu.com/' },
    { platform: 'douyu', destination: 'room:9999', url: 'https://www.douyu.com/9999' },
    { platform: 'douyu', destination: 'fish-act:9999', url: 'https://www.douyu.com/pages/fish-act?rid=9999' },
  ] as const)('waits for the fixed $url login window to close before exporting from the same profile over a pipe', async ({ platform, destination, url }) => {
    const manual = fakeChild(101)
    const headless = fakeChild(102)
    const domain = platform === 'youtube' ? '.youtube.com' : platform === 'douyu' ? '.douyu.com' : '.douyin.com'
    const name = platform === 'youtube' ? 'SAPISID' : platform === 'douyu' ? 'acf_auth' : 'sessionid'
    const commands: Array<{ id: number; method: string }> = []
    headless.writer.on('data', (chunk: Buffer) => {
      const command = JSON.parse(chunk.toString('utf8').replace(/\0$/, '')) as { id: number; method: string }
      commands.push(command)
      if (command.method === 'Browser.close') { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null) }
      if (command.id === 1) queueMicrotask(() => headless.reader.write(JSON.stringify({ id: 1, result: { cookies: [
        { domain, path: '/', name, value: 'secret', expires: 2_000_000_000, secure: true },
        ...(platform === 'youtube' ? [{ domain, path: '/', name: 'LOGIN_INFO', value: 'secret-login', expires: 2_000_000_000, secure: true }] : []),
        ...(platform === 'douyu' ? [{ domain, path: '/', name: 'acf_uid', value: '42', expires: 2_000_000_000, secure: true }] : []),
      ] } }) + '\0'))
    })
    const spawn = vi.fn((_executable: string, args: string[], _options: SpawnOptions) => {
      if (args.includes('--headless=new')) { expect(manual.exitCode).toBe(0); return headless }
      queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
      return manual
    })
    const killTree = vi.fn(async (child: ChildProcess) => { Object.assign(child, { exitCode: 0 }); child.emit('exit', 0, null) })
    const driver = new ChromeLoginDriver({ spawn, killTree, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, allocateDebugPort: async () => null })
    const result = await driver.login('chrome', '/private/profile', platform, new AbortController().signal, destination)
    expect(result).toEqual([{ domain, path: '/', name, value: 'secret', expirationDate: 2_000_000_000,
      secure: true, httpOnly: false, hostOnly: false, session: false },
    ...(platform === 'youtube' ? [{ domain, path: '/', name: 'LOGIN_INFO', value: 'secret-login', expirationDate: 2_000_000_000,
      secure: true, httpOnly: false, hostOnly: false, session: false }] : []),
    ...(platform === 'douyu' ? [{ domain, path: '/', name: 'acf_uid', value: '42', expirationDate: 2_000_000_000,
      secure: true, httpOnly: false, hostOnly: false, session: false }] : [])])
    expect(spawn).toHaveBeenCalledTimes(2)
    const manualArgs = spawn.mock.calls[0]![1]
    expect(manualArgs.at(-1)).toBe(url)
    expect(manualArgs).toContain('--new-window')
    expect(manualArgs).toContain('--disable-sync')
    expect(manualArgs).toContain(CHROMIUM_DO_NOT_DE_ELEVATE_FLAG)
    expect(manualArgs.some(argument => argument.includes('remote-debugging'))).toBe(false)
    const exportArgs = spawn.mock.calls[1]![1]
    expect(exportArgs).toContain('--remote-debugging-pipe')
    expect(exportArgs).toContain('--disable-background-networking')
    expect(exportArgs.some(argument => argument.includes('remote-debugging-port'))).toBe(false)
    for (const call of spawn.mock.calls) {
      expect(call[1]).toContain('--user-data-dir=/private/profile')
      expect(call[2].shell).toBe(false)
    }
    expect(commands.map(command => command.method)).toEqual(['Storage.getCookies', 'Browser.close'])
    expect(killTree).toHaveBeenCalledWith(headless)
  })

  it.each(invalidDestinations)('refuses unsupported destinations before spawning Chrome (%j)', async ({ platform, destination }) => {
    const spawn = vi.fn(() => fakeChild(101))
    const driver = new ChromeLoginDriver({ spawn })
    await expect(driver.login('chrome', '/private/profile', platform, new AbortController().signal, destination as unknown as 'yuba'))
      .rejects.toMatchObject({ code: 'login-failed' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('kills the headless cookie reader on protocol timeout', async () => {
    const manual = fakeChild(101)
    const headless = fakeChild(102)
    const spawn = vi.fn((_executable: string, args: string[]) => {
      if (args.includes('--headless=new')) return headless
      queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
      return manual
    })
    const killTree = vi.fn(async () => {})
    const driver = new ChromeLoginDriver({ spawn, killTree, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, cookieTimeoutMs: 5 })
    await expect(driver.login('chrome', '/private/profile', 'douyu', new AbortController().signal)).rejects.toMatchObject({ code: 'login-failed' })
    expect(killTree).toHaveBeenCalledWith(headless)
  })

  it.each([[], [{ domain: '.youtube.com', name: 'PREF', value: 'synthetic' }]].map(missing => ({ missing })))
    ('bounds cookie polling and rejects an incomplete export (%j)', async ({ missing }) => {
      vi.useFakeTimers()
      try {
        const manual = fakeChild(101)
        const headless = fakeChild(102)
        const commands: string[] = []
        headless.writer.on('data', (chunk: Buffer) => {
          const command = JSON.parse(chunk.toString().replace(/\0$/, '')) as { id: number; method: string }
          commands.push(command.method)
          if (command.method === 'Storage.getCookies') queueMicrotask(() => headless.reader.write(JSON.stringify({ id: command.id, result: { cookies: missing } }) + '\0'))
          else { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null) }
        })
        const spawn = vi.fn((_executable: string, args: string[]) => {
          if (args.includes('--headless=new')) return headless
          queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
          return manual
        })
        const driver = new ChromeLoginDriver({ spawn, killTree: async () => {}, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, cookieRetryMs: 100, allocateDebugPort: async () => null })
        const pending = expect(driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)).rejects.toMatchObject({ code: 'login-incomplete' })
        await vi.advanceTimersByTimeAsync(500)
        await pending
        expect(commands).toEqual(['Storage.getCookies', 'Storage.getCookies', 'Storage.getCookies', 'Storage.getCookies', 'Browser.close'])
        expect(spawn).toHaveBeenCalledTimes(2)
      } finally { vi.useRealTimers() }
    })

  it('accepts authentication that appears during bounded polling without restarting Chrome', async () => {
    const manual = fakeChild(101)
    const headless = fakeChild(102)
    const ids: number[] = []
    headless.writer.on('data', (chunk: Buffer) => {
      const command = JSON.parse(chunk.toString().replace(/\0$/, '')) as { id: number; method: string }
      if (command.method === 'Browser.close') { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null); return }
      ids.push(command.id)
      queueMicrotask(() => headless.reader.write(JSON.stringify({ id: command.id, result: { cookies: command.id < 3 ? [] : [
        { domain: '.youtube.com', name: 'LOGIN_INFO', value: 'synthetic-login', session: true },
        { domain: '.youtube.com', name: 'SAPISID', value: 'synthetic', session: true },
      ] } }) + '\0'))
    })
    const spawn = vi.fn((_executable: string, args: string[]) => {
      if (args.includes('--headless=new')) return headless
      queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
      return manual
    })
    const driver = new ChromeLoginDriver({ spawn, killTree: async () => {}, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, cookieRetryMs: 1, allocateDebugPort: async () => null })
    await expect(driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)).resolves.toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
    expect(ids).toEqual([1, 2, 3])
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('waits for Browser.close to exit before forcing the headless reader', async () => {
    vi.useFakeTimers()
    try {
      const manual = fakeChild(101)
      const headless = fakeChild(102)
      headless.writer.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('Storage.getCookies')) queueMicrotask(() => headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"synthetic-login"},{"domain":".youtube.com","name":"SAPISID","value":"synthetic"}]}}\0'))
      })
      const killTree = vi.fn(async (child: ChildProcess) => { Object.assign(child, { exitCode: 0 }); child.emit('exit', 0, null) })
      const spawn = vi.fn((_executable: string, args: string[]) => {
        if (args.includes('--headless=new')) return headless
        queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
        return manual
      })
      const driver = new ChromeLoginDriver({ spawn, killTree, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, gracefulExitTimeoutMs: 500, allocateDebugPort: async () => null })
      const pending = driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)
      await vi.advanceTimersByTimeAsync(100)
      expect(killTree).not.toHaveBeenCalledWith(headless)
      await vi.advanceTimersByTimeAsync(500)
      await expect(pending).resolves.toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
      expect(killTree).toHaveBeenCalledWith(headless)
    } finally { vi.useRealTimers() }
  })

  it('queries Windows window ownership asynchronously with a hidden PowerShell child', async () => {
    const manual = fakeChild(101)
    const headless = fakeChild(102)
    const query = Object.assign(fakeChild(103), { stdout: new PassThrough() })
    headless.writer.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Storage.getCookies')) queueMicrotask(() => headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"synthetic-login"},{"domain":".youtube.com","name":"SAPISID","value":"synthetic"}]}}\0'))
      else { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null) }
    })
    let queryStarted!: () => void
    const started = new Promise<void>(resolve => { queryStarted = resolve })
    const spawn = vi.fn((executable: string, args: string[], _options: SpawnOptions) => {
      if (executable.endsWith('powershell.exe')) { queryStarted(); return query }
      return args.includes('--headless=new') ? headless : manual
    })
    const driver = new ChromeLoginDriver({ spawn, killTree: async () => {}, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, allocateDebugPort: async () => null })
    const pending = driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)
    await started
    // The query remains pending while the main event loop can process other work.
    await new Promise<void>(resolve => setTimeout(resolve, 1))
    expect(spawn.mock.calls[1]![2]).toMatchObject({ windowsHide: true, shell: false })
    query.stdout.write('no\r\n')
    Object.assign(manual, { exitCode: 0 })
    manual.emit('exit', 0, null)
    query.emit('close', 0, null)
    await expect(pending).resolves.toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
  })

  it('allows a resident Chrome tree to be terminated after its window closes', async () => {
    vi.useFakeTimers()
    try {
      const manual = fakeChild(101)
      const headless = fakeChild(102)
      headless.writer.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('Storage.getCookies')) headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"synthetic-login"},{"domain":".youtube.com","name":"SAPISID","value":"synthetic"}]}}\0')
        else { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null) }
      })
      const hasWindow = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
      const killTree = vi.fn(async (child: ChildProcess) => {
        Object.assign(child, { exitCode: 1 })
        child.emit('exit', 1, null)
      })
      const spawn = vi.fn((_executable: string, args: string[]) => args.includes('--headless=new') ? headless : manual)
      const driver = new ChromeLoginDriver({ spawn, killTree, hasWindow, platform: 'win32', windowPollMs: 1000, releaseDelayMs: 0, allocateDebugPort: async () => null })
      const pending = driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)
      await vi.advanceTimersByTimeAsync(8_000)
      expect(killTree).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(pending).resolves.toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
      expect(spawn).toHaveBeenCalledTimes(2)
      expect(killTree).toHaveBeenCalledWith(manual)
    } finally { vi.useRealTimers() }
  })

  it('kills the manual browser tree when login is cancelled', async () => {
    const manual = fakeChild(101)
    const killTree = vi.fn(async () => {})
    let spawned!: () => void
    const spawnedPromise = new Promise<void>(resolve => { spawned = resolve })
    const driver = new ChromeLoginDriver({
      spawn: () => { spawned(); return manual },
      killTree,
      windowPollMs: 1,
      allocateDebugPort: async () => null,
    })
    const controller = new AbortController()
    const pending = driver.login('chrome', '/private/profile', 'youtube', controller.signal)
    await spawnedPromise
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'login-cancelled' })
    expect(killTree).toHaveBeenCalledWith(manual)
  })

  it('launches Firefox with an isolated profile and reads SQLite cookies without remote debugging', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const profile = path.join(root, 'firefox-login-profile')
    const manual = fakeChild(201)
    const expirySeconds = Math.floor(Date.now() / 1000) + 3600
    const spawn = vi.fn((_executable: string, _args: string[]) => {
      const db = new DatabaseSync(path.join(profile, 'cookies.sqlite'))
      db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=17; CREATE TABLE moz_cookies(host TEXT,name TEXT,value TEXT,path TEXT,expiry INTEGER,isSecure INTEGER,isHttpOnly INTEGER,sameSite INTEGER,originAttributes TEXT)')
      const insert = db.prepare('INSERT INTO moz_cookies VALUES(?,?,?,?,?,?,?,?,?)')
      insert.run('.youtube.com', 'LOGIN_INFO', 'firefox-login-info', '/', BigInt(expirySeconds) * 1000n, 1, 1, 1, '')
      insert.run('.youtube.com', 'SAPISID', 'firefox-sapisid', '/', BigInt(expirySeconds) * 1000n, 1, 0, 2, '')
      insert.run('.youtube.com', 'ISOLATED', 'skip-container', '/', BigInt(expirySeconds) * 1000n, 1, 0, 0, '^userContextId=1')
      db.close()
      queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
      return manual
    })
    const driver = new ChromeLoginDriver({ spawn, killTree: async () => {}, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0 })
    const result = await driver.login('firefox.exe', profile, 'youtube', new AbortController().signal, undefined, 'firefox')
    expect(spawn).toHaveBeenCalledExactlyOnceWith('firefox.exe', ['-profile', profile, '-no-remote', '-wait-for-browser', 'https://www.youtube.com/account'], expect.objectContaining({ shell: false }))
    expect(fs.readFileSync(path.join(profile, 'user.js'), 'utf8')).toContain('browser.shell.checkDefaultBrowser')
    expect(fs.readFileSync(path.join(profile, 'user.js'), 'utf8')).toContain('network.cookie.db.flushIntervalMs')
    expect(result).toEqual([
      { domain: '.youtube.com', name: 'LOGIN_INFO', value: 'firefox-login-info', path: '/', httpOnly: true, secure: true, hostOnly: false, session: false, expirationDate: expirySeconds, sameSite: 'lax' },
      { domain: '.youtube.com', name: 'SAPISID', value: 'firefox-sapisid', path: '/', httpOnly: false, secure: true, hostOnly: false, session: false, expirationDate: expirySeconds, sameSite: 'strict' },
    ])
  })

  it('detects YouTube login live on Edge over a fixed loopback port, waits past channel_switcher, and auto-closes without headless export', async () => {
    const manual = fakeChild(301)
    const commands: string[] = []
    let stage = 0
    let sessionClosed = false
    const session: LiveCdpSession = {
      isClosed: () => sessionClosed,
      close: () => { sessionClosed = true },
      send: vi.fn(async (method: string) => {
        commands.push(method)
        if (method === 'Browser.close') {
          sessionClosed = true
          Object.assign(manual, { exitCode: 0 })
          manual.emit('exit', 0, null)
          return {}
        }
        if (method === 'Target.getTargets') {
          stage++
          if (stage === 1) return { targetInfos: [{ type: 'page', url: 'https://accounts.google.com/v3/signin/identifier' }] }
          if (stage === 2) return { targetInfos: [{ type: 'page', url: 'https://www.youtube.com/channel_switcher' }] }
          return { targetInfos: [{ type: 'page', url: 'https://www.youtube.com/account' }] }
        }
        if (method === 'Storage.getCookies') {
          if (stage === 0) return { cookies: [] }
          return {
            cookies: [
              { domain: '.youtube.com', name: 'LOGIN_INFO', value: 'live-edge-login', path: '/', secure: true, httpOnly: true, expires: 2_000_000_000 },
              { domain: '.youtube.com', name: 'SAPISID', value: 'live-edge-sapisid', path: '/', secure: true, httpOnly: false, expires: 2_000_000_000 },
            ],
          }
        }
        return {}
      }),
    }
    const spawn = vi.fn((_executable: string, _args: string[]) => manual)
    const killTree = vi.fn(async () => {})
    const driver = new ChromeLoginDriver({
      spawn,
      killTree,
      platform: 'win32',
      allocateDebugPort: async () => 51234,
      connectDebugSession: async (port, browser) => {
        expect(port).toBe(51234)
        expect(browser).toBe('edge')
        return session
      },
      livePollMs: 10,
      liveSettleMs: 15,
      releaseDelayMs: 0,
    })

    const cookies = await driver.login('msedge.exe', '/private/edge-profile', 'youtube', new AbortController().signal, undefined, 'edge')
    expect(spawn).toHaveBeenCalledOnce()
    const launchArgs = spawn.mock.calls[0]![1] as string[]
    expect(launchArgs).toContain(EDGE_SKIP_COMPAT_RELAUNCH_FLAG)
    expect(launchArgs).toContain(CHROMIUM_DO_NOT_DE_ELEVATE_FLAG)
    expect(launchArgs).toContain('--remote-debugging-port=51234')
    expect(launchArgs).not.toContain('--disable-blink-features=AutomationControlled')
    expect(launchArgs.at(-1)).toBe('https://www.youtube.com/account')
    expect(commands).toContain('Browser.close')
    expect(commands).not.toContain('Target.attachToTarget')
    expect(stage).toBeGreaterThanOrEqual(4)
    expect(cookies).toMatchObject([{ name: 'LOGIN_INFO', value: 'live-edge-login' }, { name: 'SAPISID', value: 'live-edge-sapisid' }])
  })

  it('closes live CDP session and kills browser tree if YouTube login is cancelled mid-poll', async () => {
    const manual = fakeChild(305)
    let sessionClosed = false
    const closeSpy = vi.fn(() => { sessionClosed = true })
    let polled!: () => void
    const polledPromise = new Promise<void>(resolve => { polled = resolve })
    const session: LiveCdpSession = {
      isClosed: () => sessionClosed,
      close: closeSpy,
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargets') {
          polled()
          return { targetInfos: [{ type: 'page', url: 'https://accounts.google.com/v3/signin/identifier' }] }
        }
        return { cookies: [] }
      }),
    }
    const killTree = vi.fn(async () => {})
    const driver = new ChromeLoginDriver({
      spawn: () => manual,
      killTree,
      platform: 'win32',
      allocateDebugPort: async () => 51235,
      connectDebugSession: async () => session,
      livePollMs: 50,
    })
    const controller = new AbortController()
    const pending = driver.login('chrome.exe', '/private/chrome-profile', 'youtube', controller.signal, undefined, 'chrome')
    await polledPromise
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'login-cancelled' })
    expect(closeSpy).toHaveBeenCalled()
    expect(killTree).toHaveBeenCalledWith(manual)
  })

  it('fails closed to manual-close pipe fallback if loopback debug port ownership cannot be verified for the spawned browser PID', async () => {
    const manual = fakeChild(308)
    const headless = fakeChild(309)
    headless.writer.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Storage.getCookies')) {
        queueMicrotask(() => headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"verified-pipe-login"},{"domain":".youtube.com","name":"SAPISID","value":"verified-pipe-sapisid"}]}}\0'))
      } else {
        Object.assign(headless, { exitCode: 0 })
        headless.emit('exit', 0, null)
      }
    })
    const spawn = vi.fn((_exec: string, args: string[]) => {
      if (args.includes('--headless=new')) return headless
      return manual
    })
    const verifyDebugPortOwner = vi.fn(async () => false)
    const driver = new ChromeLoginDriver({
      spawn,
      killTree: async () => {},
      platform: 'win32',
      allocateDebugPort: async () => 53456,
      verifyDebugPortOwner,
      liveConnectTimeoutMs: 40,
      windowPollMs: 1,
      releaseDelayMs: 0,
    })
    const pending = driver.login('msedge.exe', '/private/edge-profile', 'youtube', new AbortController().signal, undefined, 'edge')
    setTimeout(() => {
      Object.assign(manual, { exitCode: 0 })
      manual.emit('exit', 0, null)
    }, 80)
    const cookies = await pending
    expect(verifyDebugPortOwner).toHaveBeenCalledWith(53456, 308, expect.any(AbortSignal))
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(cookies).toMatchObject([{ name: 'LOGIN_INFO', value: 'verified-pipe-login' }, { name: 'SAPISID', value: 'verified-pipe-sapisid' }])
  })

  it('does not treat Chromium login as successful if final CDP confirmation fails after signal termination (SIGSEGV)', async () => {
    const manual = fakeChild(310)
    let sessionClosed = false
    let cookieReads = 0
    const session: LiveCdpSession = {
      isClosed: () => sessionClosed,
      close: () => { sessionClosed = true },
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ type: 'page', url: 'https://www.youtube.com/account' }] }
        }
        if (method === 'Storage.getCookies') {
          cookieReads++
          if (cookieReads >= 3) {
            sessionClosed = true
            Object.assign(manual, { exitCode: null, signalCode: 'SIGSEGV' })
            manual.emit('exit', null, 'SIGSEGV')
            throw new Error('cdp-closed')
          }
          return {
            cookies: [
              { domain: '.youtube.com', name: 'LOGIN_INFO', value: 'crash-login', path: '/', secure: true, httpOnly: true, expires: 2_000_000_000 },
              { domain: '.youtube.com', name: 'SAPISID', value: 'crash-sapisid', path: '/', secure: true, httpOnly: false, expires: 2_000_000_000 },
            ],
          }
        }
        return {}
      }),
    }
    const driver = new ChromeLoginDriver({
      spawn: () => manual,
      killTree: async () => {},
      platform: 'win32',
      allocateDebugPort: async () => 53457,
      connectDebugSession: async () => session,
      livePollMs: 10,
      liveSettleMs: 10,
      releaseDelayMs: 0,
    })
    await expect(driver.login('msedge.exe', '/private/edge-profile', 'youtube', new AbortController().signal, undefined, 'edge'))
      .rejects.toMatchObject({ code: 'login-failed' })
  })

  it('passes Edge compat-layer relaunch flag to headless fallback when live CDP cannot connect', async () => {
    const manual = fakeChild(311)
    const headless = fakeChild(312)
    headless.writer.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Storage.getCookies')) {
        queueMicrotask(() => headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"fallback-login"},{"domain":".youtube.com","name":"SAPISID","value":"fallback-sapisid"}]}}\0'))
      } else {
        Object.assign(headless, { exitCode: 0 })
        headless.emit('exit', 0, null)
      }
    })
    const spawn = vi.fn((_exec: string, args: string[]) => {
      if (args.includes('--headless=new')) return headless
      queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
      return manual
    })
    const driver = new ChromeLoginDriver({
      spawn,
      killTree: async () => {},
      platform: 'win32',
      allocateDebugPort: async () => 52345,
      connectDebugSession: async () => null,
      windowPollMs: 1,
      releaseDelayMs: 0,
    })
    const cookies = await driver.login('msedge.exe', '/private/edge-profile', 'youtube', new AbortController().signal, undefined, 'edge')
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls[0]![1]).toContain(EDGE_SKIP_COMPAT_RELAUNCH_FLAG)
    expect(spawn.mock.calls[1]![1]).toContain(EDGE_SKIP_COMPAT_RELAUNCH_FLAG)
    expect(spawn.mock.calls[1]![1]).toContain(CHROMIUM_DO_NOT_DE_ELEVATE_FLAG)
    expect(spawn.mock.calls[1]![1]).toContain('--remote-debugging-pipe')
    expect(cookies).toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
  })

  it('detects YouTube login live on Firefox only after places.sqlite leaves channel_switcher via from_visit chain and ignores unrelated tabs', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const profile = path.join(root, 'firefox-live-wal-profile')
    const manual = fakeChild(321)
    const expirySeconds = Math.floor(Date.now() / 1000) + 3600
    let writerDb: InstanceType<typeof DatabaseSync> | undefined
    let placesDb: InstanceType<typeof DatabaseSync> | undefined
    const spawn = vi.fn(() => {
      writerDb = new DatabaseSync(path.join(profile, 'cookies.sqlite'))
      writerDb.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=17; CREATE TABLE moz_cookies(host TEXT,name TEXT,value TEXT,path TEXT,expiry INTEGER,isSecure INTEGER,isHttpOnly INTEGER,sameSite INTEGER,originAttributes TEXT)')
      placesDb = new DatabaseSync(path.join(profile, 'places.sqlite'))
      placesDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url TEXT); CREATE TABLE moz_historyvisits(id INTEGER PRIMARY KEY, from_visit INTEGER, place_id INTEGER, visit_date INTEGER)')
      // Auth cookies arrive while Tab 1 is on channel_switcher AND Tab 2 opens an unrelated YouTube page (from_visit=0): must NOT close yet.
      const insertCookie = writerDb.prepare('INSERT INTO moz_cookies VALUES(?,?,?,?,?,?,?,?,?)')
      insertCookie.run('.youtube.com', 'LOGIN_INFO', 'ff-live-login', '/', BigInt(expirySeconds) * 1000n, 1, 1, 1, '')
      insertCookie.run('.youtube.com', 'SAPISID', 'ff-live-sapisid', '/', BigInt(expirySeconds) * 1000n, 1, 0, 2, '')
      placesDb.prepare('INSERT INTO moz_places VALUES(1, ?)').run('https://www.youtube.com/channel_switcher')
      placesDb.prepare('INSERT INTO moz_places VALUES(2, ?)').run('https://www.youtube.com/')
      placesDb.prepare('INSERT INTO moz_historyvisits VALUES(1, 0, 1, 1000)').run()
      placesDb.prepare('INSERT INTO moz_historyvisits VALUES(2, 0, 2, 1500)').run()
      setTimeout(() => {
        expect(requestGracefulClose).not.toHaveBeenCalled()
        // Tab 1 completes channel_switcher -> lands on /account with from_visit=1.
        placesDb?.prepare('INSERT INTO moz_places VALUES(3, ?)').run('https://www.youtube.com/account')
        placesDb?.prepare('INSERT INTO moz_historyvisits VALUES(3, 1, 3, 2000)').run()
      }, 60)
      return manual
    })
    const requestGracefulClose = vi.fn(async (child: ChildProcess) => {
      // Simulate Firefox flushing an extra cookie on graceful shutdown.
      writerDb?.prepare('INSERT INTO moz_cookies VALUES(?,?,?,?,?,?,?,?,?)')
        .run('.youtube.com', '__Secure-3PSID', 'ff-flushed-on-exit', '/', BigInt(expirySeconds) * 1000n, 1, 1, 0, '')
      writerDb?.close()
      writerDb = undefined
      placesDb?.close()
      placesDb = undefined
      Object.assign(child, { exitCode: 0 })
      child.emit('exit', 0, null)
    })
    const killTree = vi.fn(async () => {})
    const driver = new ChromeLoginDriver({
      spawn,
      requestGracefulClose,
      killTree,
      platform: 'win32',
      firefoxLivePollMs: 15,
      firefoxLiveSettleMs: 25,
      releaseDelayMs: 0,
    })
    try {
      const cookies = await driver.login('firefox.exe', profile, 'youtube', new AbortController().signal, undefined, 'firefox')
      expect(requestGracefulClose).toHaveBeenCalledWith(manual)
      expect(cookies.map(c => c.name)).toEqual(['LOGIN_INFO', 'SAPISID', '__Secure-3PSID'])
    } finally {
      writerDb?.close()
      placesDb?.close()
    }
  })

  it('rejects Firefox live login as incomplete if LOGIN_INFO is removed before shutdown completes', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const profile = path.join(root, 'firefox-live-invalidated-profile')
    const manual = fakeChild(322)
    const expirySeconds = Math.floor(Date.now() / 1000) + 3600
    let writerDb: InstanceType<typeof DatabaseSync> | undefined
    let placesDb: InstanceType<typeof DatabaseSync> | undefined
    const spawn = vi.fn(() => {
      writerDb = new DatabaseSync(path.join(profile, 'cookies.sqlite'))
      writerDb.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=17; CREATE TABLE moz_cookies(host TEXT,name TEXT,value TEXT,path TEXT,expiry INTEGER,isSecure INTEGER,isHttpOnly INTEGER,sameSite INTEGER,originAttributes TEXT)')
      const insertCookie = writerDb.prepare('INSERT INTO moz_cookies VALUES(?,?,?,?,?,?,?,?,?)')
      insertCookie.run('.youtube.com', 'LOGIN_INFO', 'ff-revoked-login', '/', BigInt(expirySeconds) * 1000n, 1, 1, 1, '')
      insertCookie.run('.youtube.com', 'SAPISID', 'ff-revoked-sapisid', '/', BigInt(expirySeconds) * 1000n, 1, 0, 2, '')
      placesDb = new DatabaseSync(path.join(profile, 'places.sqlite'))
      placesDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url TEXT); CREATE TABLE moz_historyvisits(id INTEGER PRIMARY KEY, from_visit INTEGER, place_id INTEGER, visit_date INTEGER)')
      placesDb.prepare('INSERT INTO moz_places VALUES(1, ?)').run('https://www.youtube.com/signin?action_handle_signin=true')
      placesDb.prepare('INSERT INTO moz_places VALUES(2, ?)').run('https://www.youtube.com/account')
      placesDb.prepare('INSERT INTO moz_historyvisits VALUES(1, 0, 1, 1000)').run()
      placesDb.prepare('INSERT INTO moz_historyvisits VALUES(2, 1, 2, 2000)').run()
      return manual
    })
    const requestGracefulClose = vi.fn(async (child: ChildProcess) => {
      // Simulate Firefox removing LOGIN_INFO right before shutdown finishes.
      writerDb?.exec("DELETE FROM moz_cookies WHERE name = 'LOGIN_INFO'")
      writerDb?.close()
      writerDb = undefined
      placesDb?.close()
      placesDb = undefined
      Object.assign(child, { exitCode: 0 })
      child.emit('exit', 0, null)
    })
    const driver = new ChromeLoginDriver({
      spawn,
      requestGracefulClose,
      killTree: async () => {},
      platform: 'win32',
      firefoxLivePollMs: 15,
      firefoxLiveSettleMs: 20,
      cookieReadAttempts: 1,
      cookieRetryMs: 1,
      releaseDelayMs: 0,
    })
    try {
      await expect(driver.login('firefox.exe', profile, 'youtube', new AbortController().signal, undefined, 'firefox'))
        .rejects.toMatchObject({ code: 'login-incomplete' })
      expect(requestGracefulClose).toHaveBeenCalledWith(manual)
    } finally {
      writerDb?.close()
      placesDb?.close()
    }
  })

  it('rejects an incomplete Firefox login when cookies.sqlite was not populated', async () => {
    const profile = path.join(root, 'firefox-empty-profile')
    const manual = fakeChild(202)
    const spawn = vi.fn(() => {
      queueMicrotask(() => { Object.assign(manual, { exitCode: 0 }); manual.emit('exit', 0, null) })
      return manual
    })
    const driver = new ChromeLoginDriver({ spawn, killTree: async () => {}, platform: 'win32', windowPollMs: 1, releaseDelayMs: 0, cookieReadAttempts: 2, cookieRetryMs: 1 })
    await expect(driver.login('firefox.exe', profile, 'twitch', new AbortController().signal, undefined, 'firefox'))
      .rejects.toMatchObject({ code: 'login-incomplete' })
    expect(spawn).toHaveBeenCalledOnce()
  })
})

describe('nickname and avatar of in-app logins', () => {
  const avatar = 'data:image/png;base64,c3ludGhldGlj'
  let clock = 2_000_000_000
  const ticket = (platform: 'douyu' | 'bilibili' | 'huya' | 'douyin', value = 'fixture-private-ticket'): BrowserCookie[] => {
    const names = platform === 'douyu' ? ['acf_uid', 'acf_auth'] : platform === 'bilibili' ? ['DedeUserID', 'SESSDATA'] : platform === 'huya' ? ['udb_uid', 'udb_biztoken'] : ['sessionid']
    return names.map((name, index) => ({ domain: `.${platform}.com`, path: '/', name, value: names.length > 1 && !index ? '42' : value, session: true, secure: true, httpOnly: true }))
  }
  type Identify = NonNullable<ConstructorParameters<typeof LoginManager>[1]>['identify']
  function identified(identify: Identify, platform: 'douyu' | 'bilibili' | 'huya' | 'douyin' = 'bilibili') {
    const embeddedDriver = { login: vi.fn<EmbeddedLoginDriver['login']>(async () => ticket(platform)) }
    return { embeddedDriver, manager: new LoginManager(root, { embeddedDriver, identify, now: () => clock }) }
  }
  beforeEach(() => { clock = 2_000_000_000 })

  it.each(['douyu', 'bilibili', 'huya', 'douyin'] as const)('records the %s account identity with the login it belongs to', async platform => {
    const identify = vi.fn(async (p: string) => ({ username: '测试昵称', uid: '42', avatar, ...(p === 'huya' ? { nicknameVerified: true } : {}) }))
    const { manager } = identified(identify, platform)
    const result = await manager.login(platform)
    expect(identify).toHaveBeenCalledExactlyOnceWith(platform, ticket(platform), expect.any(AbortSignal))
    expect((await manager.loginStatus())[platform]).toMatchObject({ loggedIn: true, nickname: '测试昵称', avatar })
    expect(identify).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toMatch(/测试昵称|c3ludGhldGlj/)
    await manager.dispose()
  })

  it.each<[string, () => Promise<unknown>]>([
    ['fails', async () => { throw new Error('PRIVATE network detail') }],
    ['reports the account as signed out', async () => null],
    ['returns something storage would reject', async () => ({ username: 'a\nb', avatar: 'https://example.invalid/a.png' })],
  ])('still saves the login when the lookup %s', async (_name, identify) => {
    const { manager } = identified(vi.fn(identify))
    expect(await manager.login('bilibili')).toMatchObject({ cookieCount: 2 })
    const status = (await manager.loginStatus()).bilibili
    expect(status.loggedIn).toBe(true)
    expect(status.nickname).toBeUndefined()
    await manager.dispose()
  })

  it('does not wait on a lookup that never answers', async () => {
    vi.useFakeTimers()
    try {
      const identify = vi.fn((_platform: string, _cookies: BrowserCookie[], signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }))
      const { manager } = identified(identify)
      const login = manager.login('bilibili')
      await vi.advanceTimersByTimeAsync(4100)
      expect(await login).toMatchObject({ cookieCount: 2 })
      expect(identify.mock.calls[0]![2].aborted).toBe(true)
      await manager.dispose()
    } finally { vi.useRealTimers() }
  })

  it('does not look up YouTube, and keeps logins without a reader unchanged', async () => {
    const identify = vi.fn(async () => ({ username: '不应出现' }))
    const manager = new LoginManager(root, { driver: { login: vi.fn(async () => cookies) }, chromeExecutable: 'test-chrome', identify, now: () => clock })
    await manager.login('youtube')
    expect((await manager.loginStatus()).youtube.nickname).toBeUndefined()
    expect(identify).not.toHaveBeenCalled()
    await manager.dispose()
    const plain = new LoginManager(root, { embeddedDriver: { login: vi.fn(async () => ticket('huya')) } })
    await plain.login('huya')
    expect((await plain.loginStatus()).huya).toMatchObject({ loggedIn: true })
    await plain.dispose()
  })

  it('gives a login saved before identities were recorded its identity on the next status read, once', async () => {
    new CookieStore(root, { now: () => clock }).write('huya', ticket('huya'))
    new CookieStore(root, { now: () => clock }).write('bilibili', ticket('bilibili'))
    const identify = vi.fn(async (platform: string) => ({ username: `${platform} 昵称`, avatar, ...(platform === 'huya' ? { nicknameVerified: true } : {}) }))
    const { manager } = identified(identify)
    const [first, second] = await Promise.all([manager.loginStatus(), manager.loginStatus()])
    expect(first.huya).toMatchObject({ loggedIn: true, nickname: 'huya 昵称', avatar })
    expect(second.bilibili).toMatchObject({ loggedIn: true, nickname: 'bilibili 昵称', avatar })
    expect(first.douyu.nickname).toBeUndefined()
    await manager.loginStatus()
    expect(identify.mock.calls.map(([platform]) => platform).sort()).toEqual(['bilibili', 'huya'])
    await manager.dispose()
  })

  it('repeats a failed lookup only after a pause, and a settled one not at all', async () => {
    new CookieStore(root, { now: () => clock }).write('huya', ticket('huya'))
    new CookieStore(root, { now: () => clock }).write('bilibili', ticket('bilibili'))
    const identify = vi.fn(async (platform: string): Promise<unknown> => { if (platform === 'huya') throw new Error('offline'); return null })
    const { manager } = identified(identify)
    await manager.loginStatus()
    await manager.loginStatus()
    expect(identify).toHaveBeenCalledTimes(2)
    clock += 299
    await manager.loginStatus()
    expect(identify).toHaveBeenCalledTimes(2)
    clock += 2
    identify.mockImplementation(async () => ({ username: '恢复后的昵称', nicknameVerified: true, avatar }))
    const status = await manager.loginStatus()
    expect(identify.mock.calls.map(([platform]) => platform)).toEqual(expect.arrayContaining(['huya']))
    expect(identify).toHaveBeenCalledTimes(3)
    expect(status.huya.nickname).toBe('恢复后的昵称')
    expect(status.bilibili.nickname).toBeUndefined()
    await manager.dispose()
  })

  it('looks the account up again after it changes, and never attaches an identity to a newer login', async () => {
    new CookieStore(root, { now: () => clock }).write('bilibili', ticket('bilibili', 'old-ticket'))
    let release!: (value: unknown) => void
    const identify = vi.fn<NonNullable<Identify>>(() => new Promise(resolve => { release = resolve }))
    const { manager, embeddedDriver } = identified(identify)
    const reading = manager.loginStatus()
    await vi.waitFor(() => expect(identify).toHaveBeenCalledOnce())
    embeddedDriver.login.mockResolvedValueOnce(ticket('bilibili', 'new-ticket'))
    identify.mockResolvedValueOnce({ username: '新账号' })
    await manager.login('bilibili')
    release({ username: '旧账号' })
    await reading
    expect((await manager.loginStatus()).bilibili.nickname).toBe('新账号')
    await manager.logout('bilibili')
    expect((await manager.loginStatus()).bilibili).toMatchObject({ loggedIn: false })
    expect(identify).toHaveBeenCalledTimes(2)
    await manager.dispose()
  })

  it('keeps verified import identities and rejects malformed identity fields before replacing cookies', async () => {
    const identify = vi.fn(async () => ({ username: '不应覆盖' }))
    const { manager } = identified(identify)
    await manager.importCookies('bilibili', ticket('bilibili'), { username: '导入的昵称', uid: '42' })
    expect((await manager.loginStatus()).bilibili.nickname).toBe('导入的昵称')
    expect(identify).not.toHaveBeenCalled()

    await manager.importCookies('huya', ticket('huya', 'original-ticket'), { username: '原账号', nicknameVerified: true })
    await expect(manager.importCookies('huya', ticket('huya', 'replacement-ticket'), {
      username: '新账号',
      uid: 'bad:uid/with-colon',
      avatar: 'https://example.invalid/not-a-data-png.png',
    })).rejects.toMatchObject({ code: 'cookie-storage-failed' })
    expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, nickname: '原账号' })
    expect(await manager.cookieHeader('huya')).toContain('original-ticket')
    await manager.dispose()
  })

  it('masks legacy unverified Huya records as neutral label and retries backfill until verified nickname and avatar persist', async () => {
    // Legacy Huya cookie file saved an unverified hy_ login ID without nicknameVerified=true.
    new CookieStore(root, { now: () => clock }).write('huya', ticket('huya'), { username: 'hy_legacy999', uid: '42' }, 'official', 'verified')
    let mode: 'unverified' | 'conflict' | 'verified-no-avatar' | 'complete' = 'unverified'
    const identify = vi.fn(async () => {
      if (mode === 'unverified') return { uid: '42', username: '虎牙账号', avatar }
      if (mode === 'conflict') return { uid: '99999', username: '错误账号', nicknameVerified: true, avatar }
      if (mode === 'verified-no-avatar') return { uid: '42', username: '真实虎牙昵称', nicknameVerified: true }
      return { uid: '42', username: '真实虎牙昵称', nicknameVerified: true, avatar }
    })
    const { manager } = identified(identify, 'huya')

    // First backfill saves avatar but nickname is still unverified -> projects neutral '虎牙账号' and does NOT settle to Infinity.
    expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, nickname: '虎牙账号', avatar })
    expect(identify).toHaveBeenCalledTimes(1)

    // UID conflict does NOT overwrite and does NOT mark settled.
    clock += 301
    mode = 'conflict'
    expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, nickname: '虎牙账号', avatar })
    expect(identify).toHaveBeenCalledTimes(2)

    // Verified nickname persists without bumping credentialRevision and settles once both avatar and nicknameVerified exist.
    const credRevBefore = manager.credentialRevision('huya')
    clock += 301
    mode = 'verified-no-avatar'
    expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, nickname: '真实虎牙昵称', avatar })
    expect(manager.credentialRevision('huya')).toBe(credRevBefore)
    expect(identify).toHaveBeenCalledTimes(3)

    // Now both avatar (preserved from step 1) and nicknameVerified are complete -> no further retries even after cooldown!
    clock += 301
    mode = 'complete'
    expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, nickname: '真实虎牙昵称', avatar })
    expect(identify).toHaveBeenCalledTimes(3)

    // updateVerifiedHuyaNickname updates nickname conditionally without bumping credentialRevision.
    expect(await manager.updateVerifiedHuyaNickname('42', '回执更新昵称', credRevBefore)).toBe(true)
    expect(manager.credentialRevision('huya')).toBe(credRevBefore)
    expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, nickname: '回执更新昵称', avatar })
    expect(await manager.updateVerifiedHuyaNickname('42', '错误修订', credRevBefore + 1)).toBe(false)
    expect(await manager.updateVerifiedHuyaNickname('99', '错误UID', credRevBefore)).toBe(false)
    await manager.dispose()
  })

  it('aborts an active YouTube cookie holder on logout and re-login so the new account never waits behind the old run', async () => {
    const store = new CookieStore(root, { now: () => clock })
    const oldCookies = [
      { name: 'LOGIN_INFO', value: 'old-account-token', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: clock + 3600 },
      { name: 'SAPISID', value: 'old-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: clock + 3600 },
    ]
    const newCookies = [
      { name: 'LOGIN_INFO', value: 'new-account-token', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: clock + 3600 },
      { name: 'SAPISID', value: 'new-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: clock + 3600 },
    ]
    store.write('youtube', oldCookies)
    const manager = new LoginManager(root, {
      store,
      now: () => clock,
      chromeExecutable: '/fake/chrome',
      driver: { login: vi.fn(async () => newCookies) },
    })
    let holderSignal: AbortSignal | undefined
    let holderEntered!: () => void
    const entered = new Promise<void>(resolve => { holderEntered = resolve })
    const oldRun = manager.withTemporaryCookies('youtube', async (_file, controls) => {
      holderSignal = controls?.signal
      holderEntered()
      await new Promise<void>((_resolve, reject) => {
        if (controls?.signal?.aborted) { reject(new Error('aborted')); return }
        controls?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    await entered
    expect(holderSignal?.aborted).toBe(false)
    await manager.logout('youtube')
    expect(holderSignal?.aborted).toBe(true)
    await expect(oldRun).rejects.toMatchObject({ code: 'login-cancelled' })

    await manager.login('youtube')
    const seenNewFile = await manager.withTemporaryCookies('youtube', async (file, controls) => {
      expect(controls?.signal?.aborted).toBe(false)
      return file ? fs.readFileSync(file, 'utf8') : ''
    })
    expect(seenNewFile).toContain('new-account-token')
    await manager.dispose()
  })

  it('allows YouTube logout and immediate re-login even when the old Chrome profile directory is locked', async () => {
    const store = new CookieStore(root, { now: () => clock })
    const oldCookies = [
      { name: 'LOGIN_INFO', value: 'old-account-token', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: clock + 3600 },
      { name: 'SAPISID', value: 'old-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: clock + 3600 },
    ]
    const newCookies = [
      { name: 'LOGIN_INFO', value: 'relogin-account-token', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: clock + 3600 },
      { name: 'SAPISID', value: 'relogin-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: clock + 3600 },
    ]
    store.write('youtube', oldCookies)
    const canonicalProfile = store.prepareProfile('youtube', 'chrome')
    const lockfile = path.join(canonicalProfile, 'lockfile')
    fs.writeFileSync(lockfile, 'held-by-browser')

    const originalRm = fs.rmSync
    const originalUnlink = fs.unlinkSync
    let locked = true
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (locked && path.resolve(String(target)) === path.resolve(canonicalProfile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalRm(target, options)
    })
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (locked && path.resolve(String(target)) === path.resolve(lockfile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalUnlink(target)
    })

    let usedProfile = ''
    const manager = new LoginManager(root, {
      store,
      now: () => clock,
      chromeExecutable: '/fake/chrome',
      driver: {
        login: vi.fn(async (_executable, profile) => {
          usedProfile = profile
          expect(fs.existsSync(profile)).toBe(true)
          return newCookies
        }),
      },
    })

    await manager.logout('youtube')
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(false)

    const result = await manager.login('youtube')
    expect(result).toMatchObject({ cookieCount: 2, authKeysPresent: ['LOGIN_INFO', 'SAPISID'] })
    expect(path.basename(usedProfile)).toMatch(/^youtube-[0-9a-f-]{36}$/)
    // Disposable fallback profile is cleaned up after login completes.
    expect(fs.existsSync(usedProfile)).toBe(false)
    expect((await manager.loginStatus()).youtube.loggedIn).toBe(true)

    locked = false
    await manager.logout('youtube')
    expect(fs.existsSync(canonicalProfile)).toBe(false)
    await manager.dispose()
  })

  it('passes DBSC-disable flag for YouTube, aligns proxy settings for YouTube and Twitch standalone login, and fails closed on unsupported proxies', async () => {
    // 1. resolveLoginBrowserProxy / format helpers
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'direct' }, 'youtube')).toEqual({ kind: 'direct' })
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'direct' }, 'twitch')).toEqual({ kind: 'direct' })
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'direct' }, 'douyu')).toBeUndefined()
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'platform', youtubeProxyUrl: 'socks5://127.0.0.1:1080' }, 'youtube'))
      .toEqual({ kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080' })
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'platform', youtubeProxyUrl: 'socks5://127.0.0.1:1080', twitchProxyUrl: 'http://127.0.0.1:7892' }, 'twitch'))
      .toEqual({ kind: 'proxy', proxyUrl: 'http://127.0.0.1:7892' })
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'platform', youtubeProxyUrl: 'socks5://127.0.0.1:1080' }, 'twitch'))
      .toBeUndefined()
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://user:secret@127.0.0.1:8080' }, 'youtube'))
      .toEqual({ kind: 'unsupported' })
    expect(resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'platform', twitchProxyUrl: 'http://user:secret@127.0.0.1:8080' }, 'twitch'))
      .toEqual({ kind: 'unsupported' })
    expect(formatChromiumProxyArgs({ kind: 'direct' })).toEqual(['--no-proxy-server'])
    expect(formatChromiumProxyArgs({ kind: 'proxy', proxyUrl: 'http://127.0.0.1:7890' })).toEqual(['--proxy-server=http://127.0.0.1:7890'])
    expect(() => formatChromiumProxyArgs({ kind: 'unsupported' })).toThrow(LoginError)
    expect(() => formatChromiumProxyArgs({ kind: 'unsupported' }, 'twitch'))
      .toThrow(expect.objectContaining({ code: 'proxy-unsupported', message: expect.stringContaining('Twitch 自定义代理') }))
    expect(formatFirefoxProxyPrefs({ kind: 'direct' })).toEqual(['user_pref("network.proxy.type", 0);'])
    expect(formatFirefoxProxyPrefs({ kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080' })).toEqual([
      'user_pref("network.proxy.type", 1);',
      'user_pref("network.proxy.socks", "127.0.0.1");',
      'user_pref("network.proxy.socks_port", 1080);',
      'user_pref("network.proxy.socks_version", 5);',
      'user_pref("network.proxy.socks_remote_dns", true);',
    ])
    expect(() => formatFirefoxProxyPrefs({ kind: 'proxy', proxyUrl: 'https://proxy.example:8443' })).toThrow(LoginError)
    expect(() => formatFirefoxProxyPrefs({ kind: 'proxy', proxyUrl: 'https://proxy.example:8443' }, 'twitch'))
      .toThrow(expect.objectContaining({ code: 'proxy-unsupported', message: expect.stringContaining('Twitch 自定义代理') }))

    // 2. ChromeLoginDriver passes DBSC flag + proxy to BOTH interactive login and headless readCookies for YouTube only.
    const calls: string[][] = []
    const makeDriver = (resolveProxy: NonNullable<ConstructorParameters<typeof ChromeLoginDriver>[0]>['resolveProxy']) =>
      new ChromeLoginDriver({
        platform: 'linux',
        releaseDelayMs: 0,
        windowPollMs: 5,
        gracefulExitTimeoutMs: 5,
        resolveProxy,
        spawn: vi.fn((_exec: string, args: string[], _opts: SpawnOptions) => {
          calls.push(args)
          const child = new EventEmitter() as ChildProcess
          Object.assign(child, { pid: 1234, exitCode: null, signalCode: null, kill: vi.fn() })
          if (args.includes('--remote-debugging-pipe')) {
            const writer = new PassThrough()
            const reader = new PassThrough()
            ;(child as unknown as { stdio: unknown[] }).stdio = [null, null, null, writer, reader]
            writer.on('data', () => {
              const payload = JSON.stringify({
                id: 1,
                result: {
                  cookies: [
                    { domain: '.youtube.com', name: 'LOGIN_INFO', value: 'ok-login', path: '/', secure: true, httpOnly: true, expires: 2_000_000_000 },
                    { domain: '.youtube.com', name: 'SAPISID', value: 'ok-sapisid', path: '/', secure: true, httpOnly: false, expires: 2_000_000_000 },
                    { domain: '.twitch.tv', name: 'auth-token', value: 'abcdefghijklmnopqrstuvwx', path: '/', secure: true, httpOnly: false, expires: 2_000_000_000 },
                    { domain: '.douyu.com', name: 'acf_auth', value: 'synthetic-auth', path: '/', secure: true, httpOnly: false, expires: 2_000_000_000 },
                    { domain: '.douyu.com', name: 'acf_uid', value: '42', path: '/', secure: true, httpOnly: false, expires: 2_000_000_000 },
                  ],
                },
              })
              reader.write(`${payload}\0`)
            })
          } else {
            queueMicrotask(() => {
              ;(child as unknown as { exitCode: number }).exitCode = 0
              child.emit('exit', 0)
            })
          }
          return child
        }),
        killTree: async () => {},
      })

    const ytDriver = makeDriver(platform => resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://127.0.0.1:7890' }, platform))
    const profileDir = path.join(root, 'yt-proxy-profile')
    await ytDriver.login('/fake/chrome', profileDir, 'youtube', new AbortController().signal, undefined, 'chrome')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain(YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG)
    expect(calls[0]).toContain('--proxy-server=http://127.0.0.1:7890')
    expect(calls[1]).toContain(YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG)
    expect(calls[1]).toContain('--proxy-server=http://127.0.0.1:7890')

    // Twitch receives aligned proxy args on both interactive and headless runs without YouTube's DBSC flag.
    calls.length = 0
    const twitchDriver = makeDriver(platform => resolveLoginBrowserProxy({
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'platform',
      youtubeProxyUrl: 'http://127.0.0.1:7890',
      twitchProxyUrl: 'socks5://127.0.0.1:7892',
    }, platform))
    await twitchDriver.login('/fake/chrome', path.join(root, 'twitch-profile'), 'twitch', new AbortController().signal, undefined, 'chrome')
    expect(calls).toHaveLength(2)
    expect(calls[0]).not.toContain(YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG)
    expect(calls[0]).toContain('--proxy-server=socks5://127.0.0.1:7892')
    expect(calls[1]).toContain('--proxy-server=socks5://127.0.0.1:7892')

    // Domestic platforms (e.g. douyu) do not receive standalone login proxy flags.
    calls.length = 0
    const douyuDriver = makeDriver(platform => resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://127.0.0.1:7890' }, platform))
    await douyuDriver.login('/fake/chrome', path.join(root, 'douyu-profile'), 'douyu', new AbortController().signal, undefined, 'chrome')
    expect(calls[0]).not.toContain(YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG)
    expect(calls[0]?.some(arg => arg.startsWith('--proxy-server='))).toBe(false)

    // 3. Credentialed proxy and Firefox HTTPS proxy fail closed BEFORE spawning browser and never leak credentials.
    const spawnGuard = vi.fn(() => { throw new Error('browser must not spawn on unsupported proxy') })
    const credDriver = new ChromeLoginDriver({
      platform: 'linux',
      spawn: spawnGuard as never,
      resolveProxy: platform => resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://alice:super-secret-pass@127.0.0.1:8080' }, platform),
    })
    let credError: unknown
    try {
      await credDriver.login('/fake/chrome', path.join(root, 'cred-profile'), 'youtube', new AbortController().signal, undefined, 'chrome')
    } catch (error) { credError = error }
    expect(credError).toBeInstanceOf(LoginError)
    expect((credError as LoginError).code).toBe('proxy-unsupported')
    expect(JSON.stringify(credError)).not.toContain('super-secret-pass')
    expect(spawnGuard).not.toHaveBeenCalled()

    const firefoxHttpsDriver = new ChromeLoginDriver({
      platform: 'linux',
      spawn: spawnGuard as never,
      resolveProxy: platform => resolveLoginBrowserProxy({ ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'https://proxy.example:8443' }, platform),
    })
    await expect(firefoxHttpsDriver.login('/fake/firefox', path.join(root, 'ff-profile'), 'youtube', new AbortController().signal, undefined, 'firefox'))
      .rejects.toMatchObject({ code: 'proxy-unsupported', message: expect.stringContaining('YouTube 自定义代理') })
    await expect(firefoxHttpsDriver.login('/fake/firefox', path.join(root, 'ff-twitch-profile'), 'twitch', new AbortController().signal, undefined, 'firefox'))
      .rejects.toMatchObject({ code: 'proxy-unsupported', message: expect.stringContaining('Twitch 自定义代理') })
    expect(spawnGuard).not.toHaveBeenCalled()
  })

  it('resets and cleans up disposable Twitch login profiles across both successful and failed attempts', async () => {
    const profileDir = path.join(root, 'browser-profile', 'twitch')
    fs.mkdirSync(profileDir, { recursive: true })
    fs.writeFileSync(path.join(profileDir, 'Cookies'), 'stale-twitch-state')
    const twitchCookies: BrowserCookie[] = [
      { domain: '.twitch.tv', path: '/', name: 'auth-token', value: '0123456789abcdefghijklmnopqrst', secure: true, session: true },
    ]
    let shouldFail = false
    const driver = {
      login: vi.fn(async (_executable: string, profile: string) => {
        expect(fs.existsSync(path.join(profile, 'Cookies'))).toBe(false)
        fs.writeFileSync(path.join(profile, 'SessionData'), 'ephemeral')
        if (shouldFail) throw new LoginError('login-incomplete', 'twitch')
        return twitchCookies
      }),
    }
    const manager = new LoginManager(root, { driver, chromeExecutable: 'test-chrome' })
    try {
      await manager.login('twitch')
      expect(fs.existsSync(profileDir)).toBe(false)
      expect((await manager.loginStatus()).twitch.loggedIn).toBe(true)

      shouldFail = true
      await expect(manager.login('twitch')).rejects.toMatchObject({
        code: 'login-incomplete',
        message: expect.stringContaining('Twitch 专用代理'),
      })
      expect(fs.existsSync(profileDir)).toBe(false)
      // Failed re-login preserves the previously stored Twitch account.
      expect((await manager.loginStatus()).twitch.loggedIn).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it('coordinates youtubeRotator lifecycle across login, importCookies, logout, withTemporaryCookies, and dispose', async () => {
    const youtubeRotator = {
      ensureFreshForExtraction: vi.fn(async ({ cookies: current }: { cookies: readonly BrowserCookie[] }) => [
        ...current,
        { domain: '.youtube.com', hostOnly: false, path: '/', name: '__Secure-1PSIDTS', value: 'rotated-before-extract', secure: true, httpOnly: true, expirationDate: clock + 3600 },
      ]),
      resetState: vi.fn(),
      abortAndReset: vi.fn(),
      dispose: vi.fn(),
    }
    const ytCookies: BrowserCookie[] = [
      { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'yt-login', secure: true, httpOnly: true, expirationDate: clock + 3600 },
      { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'yt-sapisid', secure: true, httpOnly: false, expirationDate: clock + 3600 },
    ]
    const manager = new LoginManager(root, {
      now: () => clock,
      chromeExecutable: '/fake/chrome',
      driver: { login: vi.fn(async () => ytCookies) },
      youtubeRotator,
    })

    await manager.login('youtube')
    expect(youtubeRotator.abortAndReset).toHaveBeenCalledTimes(1)
    expect(youtubeRotator.resetState).toHaveBeenCalledWith(true)

    const materialized = await manager.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))
    expect(youtubeRotator.ensureFreshForExtraction).toHaveBeenCalledTimes(1)
    expect(materialized).toContain('rotated-before-extract')

    await manager.importCookies('youtube', ytCookies, { username: '导入号' })
    expect(youtubeRotator.abortAndReset).toHaveBeenCalledTimes(3) // start + finish of import

    await manager.importCookies('youtube', ytCookies, { username: '无痕导入号' }, undefined, undefined, 'verified', true)
    expect(youtubeRotator.abortAndReset).toHaveBeenCalledTimes(4) // aborted prior rotation before write
    expect(youtubeRotator.resetState).toHaveBeenCalledTimes(2)
    expect((await manager.loginStatus()).youtube).toMatchObject({
      loggedIn: true,
      loginSource: 'browser-import',
      youtubeKeepalive: true,
    })

    await manager.logout('youtube')
    expect(youtubeRotator.abortAndReset).toHaveBeenCalledTimes(5)

    await manager.dispose()
    expect(youtubeRotator.dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting for manual browser exit when Windows PowerShell window probe fails or is blocked by AV', async () => {
    const manual = fakeChild(201)
    const headless = fakeChild(202)
    headless.writer.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Storage.getCookies')) queueMicrotask(() => headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"synthetic-login"},{"domain":".youtube.com","name":"SAPISID","value":"synthetic"}]}}\0'))
      else { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null) }
    })
    let psCalls = 0
    const spawn = vi.fn((executable: string, args: string[]) => {
      if (executable.endsWith('powershell.exe')) {
        psCalls++
        const blocked = Object.assign(fakeChild(203), { stdout: new PassThrough() })
        queueMicrotask(() => blocked.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' })))
        return blocked
      }
      return args.includes('--headless=new') ? headless : manual
    })
    const driver = new ChromeLoginDriver({ spawn, killTree: async () => {}, platform: 'win32', windowPollMs: 5, releaseDelayMs: 0, allocateDebugPort: async () => null })
    const pending = driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)
    await new Promise<void>(resolve => setTimeout(resolve, 30))
    // Failed PowerShell probe disables itself after the first error instead of aborting or polling repeatedly.
    expect(psCalls).toBe(1)
    Object.assign(manual, { exitCode: 0 })
    manual.emit('exit', 0, null)
    await expect(pending).resolves.toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
  })

  it('treats empty or garbled exit-0 PowerShell window probe output as indeterminate instead of killing the browser', async () => {
    const manual = fakeChild(211)
    const headless = fakeChild(212)
    headless.writer.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Storage.getCookies')) queueMicrotask(() => headless.reader.write('{"id":1,"result":{"cookies":[{"domain":".youtube.com","name":"LOGIN_INFO","value":"synthetic-login"},{"domain":".youtube.com","name":"SAPISID","value":"synthetic"}]}}\0'))
      else { Object.assign(headless, { exitCode: 0 }); headless.emit('exit', 0, null) }
    })
    const killTree = vi.fn(async () => {})
    let psCalls = 0
    const spawn = vi.fn((executable: string, args: string[]) => {
      if (executable.endsWith('powershell.exe')) {
        psCalls++
        const probe = Object.assign(fakeChild(213 + psCalls), { stdout: new PassThrough() })
        queueMicrotask(() => {
          if (psCalls === 1) probe.stdout.end('yes\r\n')
          else probe.stdout.end('') // exit 0 with empty stdout (e.g. AV hook) must degrade, not count as "no"
          probe.emit('close', 0, null)
        })
        return probe
      }
      return args.includes('--headless=new') ? headless : manual
    })
    const driver = new ChromeLoginDriver({ spawn, killTree, platform: 'win32', windowPollMs: 5, windowCloseGraceMs: 10, releaseDelayMs: 0, allocateDebugPort: async () => null })
    const pending = driver.login('chrome', '/private/profile', 'youtube', new AbortController().signal)
    await new Promise<void>(resolve => setTimeout(resolve, 40))
    // Probe saw 'yes', then degraded on empty stdout -> browser must NOT be killed until manual exit.
    expect(psCalls).toBe(2)
    expect(killTree).not.toHaveBeenCalled()
    Object.assign(manual, { exitCode: 0 })
    manual.emit('exit', 0, null)
    await expect(pending).resolves.toMatchObject([{ name: 'LOGIN_INFO' }, { name: 'SAPISID' }])
  })

  it('passes resolved proxy compatibility when selecting the default browser in LoginManager.login', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const edgePath = path.win32.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    const firefoxPath = path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'firefox.exe')
    const realStatSync = fs.statSync.bind(fs)
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const value = String(target)
      if (value === edgePath || value === firefoxPath) return { isFile: () => true } as fs.Stats
      if (value.includes('Google\\Chrome') || value.includes('Microsoft\\Edge') || value.includes('Mozilla Firefox')) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return realStatSync(target, options as never)
    }) as typeof fs.statSync)
    try {
      const loginSpy = vi.fn(async () => [
        { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'yt-login', secure: true, httpOnly: true, expirationDate: clock + 3600 },
        { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'yt-sapisid', secure: true, expirationDate: clock + 3600 },
      ])
      const manager = new LoginManager(root, {
        now: () => clock,
        detectDefaultBrowser: async () => 'firefox',
        driver: {
          login: loginSpy,
          resolveProxy: async () => ({ kind: 'proxy', proxyUrl: 'https://proxy.example:443' }),
        },
      })
      await manager.login('youtube')
      expect(loginSpy).toHaveBeenCalledWith(edgePath, expect.any(String), 'youtube', expect.any(AbortSignal), undefined, 'edge')
      await manager.dispose()
    } finally {
      statSpy.mockRestore()
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
    }
  })
})
