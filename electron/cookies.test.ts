import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CookieStore, cookieDomainAllowed, detectYoutubeBoundSession, filterStorableBrowserCookies, hasAuthenticationCookies, isLoginPlatform, isStorableBrowserCookie, validAccountIdentity, type CookieProtection } from './cookies'
import { messageCredentials } from '../server/douyu/messageProtocol'
import type { BrowserCookie } from './cookies'
import { containedPath, LOGIN_COOKIES_DIR, powershellEnvironment, privateDirectory } from './privateStorage'

let root: string
const now = 2_000_000_000
const cookie = (overrides: Partial<BrowserCookie> = {}): BrowserCookie => ({
  domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'test-private-value', secure: true,
  expirationDate: now + 60, ...overrides,
})
const store = () => new CookieStore(root, { now: () => now })

beforeEach(() => {
  const runtime = os.tmpdir()
  fs.mkdirSync(runtime, { recursive: true })
  root = fs.mkdtempSync(path.join(runtime, 'cookie-tests-'))
})
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks() })


function pauseOpen(): () => void {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  const open = fs.promises.open
  vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => { await ready; return open(...args) })
  return () => release()
}

describe('private cookie storage', () => {
  it('round-trips HttpOnly and injects host, path, secure, expiry and session semantics in main only', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', httpOnly: true }),
      cookie({ name: '__Secure-3PAPISID', httpOnly: false }),
      cookie({ httpOnly: true, path: '/watch' }),
      cookie({ domain: 'www.youtube.com', hostOnly: true, name: 'SID', session: true, httpOnly: true, secure: false }),
      cookie({ domain: '.google.com', name: 'HSID', secure: true, httpOnly: false }),
    ])
    const set = vi.fn(async () => {})
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]
    await expect(manager.injectYoutubeCookies({ cookies: { set } })).resolves.toBeUndefined()
    expect(set.mock.calls).toEqual([
      [{ url: 'https://youtube.com/', domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'test-private-value', secure: true, httpOnly: true, expirationDate: now + 60 }],
      [{ url: 'https://youtube.com/', domain: '.youtube.com', path: '/', name: '__Secure-3PAPISID', value: 'test-private-value', secure: true, httpOnly: false, expirationDate: now + 60 }],
      [{ url: 'https://youtube.com/watch', domain: '.youtube.com', path: '/watch', name: 'SAPISID', value: 'test-private-value', secure: true, httpOnly: true, expirationDate: now + 60 }],
      [{ url: 'http://www.youtube.com/', path: '/', name: 'SID', value: 'test-private-value', secure: false, httpOnly: true }],
      [{ url: 'https://google.com/', domain: '.google.com', path: '/', name: 'HSID', value: 'test-private-value', secure: true, httpOnly: false, expirationDate: now + 60 }],
    ])
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')).toContain('#HttpOnly_.youtube.com')
    expect(JSON.stringify(await manager.status())).not.toContain('test-private-value')
    for (const log of logs) expect(log).not.toHaveBeenCalled()
  })

  it('rejects anonymous session injection and masks Electron cookie errors', async () => {
    const manager = store(), set = vi.fn(async () => { throw new Error('secret-cookie-value') })
    await expect(manager.injectYoutubeCookies({ cookies: { set } })).rejects.toThrow('未返回任何 cookie 数据')
    expect(set).not.toHaveBeenCalled()
    manager.write('youtube', [cookie({ httpOnly: true })])
    await expect(manager.injectYoutubeCookies({ cookies: { set } })).rejects.toThrow('未返回任何 cookie 数据')
    expect(set).not.toHaveBeenCalled()
    manager.write('youtube', [cookie({ name: 'LOGIN_INFO', httpOnly: true }), cookie({ httpOnly: true })])
    await expect(manager.injectYoutubeCookies({ cookies: { set } })).rejects.toThrow('未返回任何 cookie 数据')
    expect(set).toHaveBeenCalledOnce()
  })

  it('atomically writes a platform-filtered Netscape file and returns metadata only', () => {
    const result = store().write('youtube', [cookie(), cookie({ domain: '.mail.google.com', name: 'MAIL' }), cookie({ domain: '.google.com', name: 'SID' })])
    expect(result).toEqual({ cookieCount: 2, authKeysPresent: ['SAPISID', 'SID'] })
    const file = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    const text = fs.readFileSync(file, 'utf8')
    expect(text).toContain('# Netscape HTTP Cookie File\n')
    expect(text).not.toContain('MAIL')
    expect(fs.readdirSync(path.dirname(file))).toEqual(['youtube.txt'])
  })

  it('reports valid auth keys and earliest persistent expiry without values', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', expirationDate: now + 120 }),
      cookie(),
      cookie({ name: 'SID', expirationDate: now + 20 }),
      cookie({ name: 'HSID', session: true }),
      cookie({ name: 'SSID', expirationDate: now - 1 }),
    ], undefined, 'official')
    expect(await manager.status()).toEqual({
      youtube: { loggedIn: true, loginSource: 'official', cookieCount: 4, authKeysPresent: ['LOGIN_INFO', 'SAPISID', 'SID', 'HSID'], expiresAt: now + 20, hasSessionCookies: true },
      twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false,
        canSend: false, missingCredentialFields: ['acf_uid', 'acf_did', 'dy_did', 'did', 'acf_username', 'acf_auth_wl', 'acf_dmjwt_token', 'acf_ltkid', 'acf_biz', 'acf_stk'] },
      douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
      huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
    })
    expect(JSON.stringify(await manager.status())).not.toContain('test-private-value')
  })

  it('names a signed-in Douyu account from acf_nickname and never for an anonymous one', async () => {
    const manager = store()
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_nickname', value: encodeURIComponent('解说甲') })])
    expect((await manager.status()).douyu.nickname).toBeUndefined()
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_uid', value: '42' }),
      cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'fixture-auth' }),
      cookie({ domain: '.douyu.com', name: 'acf_nickname', value: encodeURIComponent('解说甲') })])
    expect((await manager.status()).douyu).toMatchObject({ loggedIn: true, nickname: '解说甲' })
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_uid', value: '42' }), cookie({ domain: '.douyu.com', name: 'acf_auth' }), cookie({ domain: '.douyu.com', name: 'acf_nickname', value: '%E0%A4%A' })])
    expect((await manager.status()).douyu.nickname).toBeUndefined()
  })

  it('does not call anonymous cookies a login', async () => {
    const manager = store()
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'dy_did' })])
    expect((await manager.status()).douyu).toMatchObject({ loggedIn: false, cookieCount: 1, authKeysPresent: [] })
  })
  it.each([false, true])('selects www credentials before parent-domain duplicates, independent of file order %s', async reverse => {
    const manager = store()
    const values = { acf_uid: '42', dy_did: '1'.repeat(32), acf_username: 'fixture-name', acf_auth_wl: 'fixture-auth' }
    const cookies = Object.entries(values).flatMap(([name, value]) => [
      cookie({ domain: '.douyu.com', name, value: name === 'acf_uid' ? '99' : value }),
      cookie({ domain: 'www.douyu.com', hostOnly: true, name, value }),
    ])
    manager.write('douyu', reverse ? cookies.reverse() : cookies)
    const header = await manager.cookieHeader('douyu', 'https://www.douyu.com/')
    expect(header.split('; ')).toHaveLength(4)
    expect(messageCredentials(header)).toMatchObject({ uid: '42', did: '1'.repeat(32) })
    expect((await manager.status()).douyu).toMatchObject({ loggedIn: true, canSend: true, missingCredentialFields: [] })
    expect(JSON.stringify(await manager.status())).not.toContain('fixture-auth')
  })

  it('reports Bilibili send readiness separately from stream-quality login status', async () => {
    const manager = store()
    manager.write('bilibili', [
      cookie({ domain: '.bilibili.com', name: 'SESSDATA', value: 'bili-sess-secret' }),
      cookie({ domain: '.bilibili.com', name: 'DedeUserID', value: '42001' }),
    ])
    const withoutCsrf = await manager.status()
    expect(withoutCsrf.bilibili).toMatchObject({
      loggedIn: true,
      canSend: false,
      missingCredentialFields: ['bili_jct'],
    })
    expect(JSON.stringify(withoutCsrf)).not.toContain('bili-sess-secret')

    manager.write('bilibili', [
      cookie({ domain: '.bilibili.com', name: 'SESSDATA', value: 'bili-sess-secret' }),
      cookie({ domain: '.bilibili.com', name: 'DedeUserID', value: '42001' }),
      cookie({ domain: '.bilibili.com', name: 'bili_jct', value: 'bili-csrf-secret' }),
    ])
    const withCsrf = await manager.status()
    expect(withCsrf.bilibili).toMatchObject({
      loggedIn: true,
      canSend: true,
    })
    expect(withCsrf.bilibili.missingCredentialFields).toBeUndefined()
    expect(JSON.stringify(withCsrf)).not.toContain('bili-csrf-secret')
  })

  it.each(['\nsecret', '\tsecret', '\0secret', 'a;b', 'a b'])('rejects unsafe cookie fields with a fixed error', value => {
    expect(() => store().write('youtube', [cookie({ value })])).toThrow('账号数据读写失败，未返回任何 cookie 数据')
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(false)
  })

  it('keeps the previous cookie file if synchronizing a replacement fails', () => {
    const manager = store()
    manager.write('youtube', [cookie()])
    const previous = fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('secret must not escape') })
    expect(() => manager.write('youtube', [cookie({ value: 'replacement' })])).toThrow('账号数据读写失败，未返回任何 cookie 数据')
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')).toBe(previous)
    expect(fs.readdirSync(path.join(root, LOGIN_COOKIES_DIR))).toEqual(['youtube.txt'])
  })

  it('retries a busy atomic replacement and preserves the prior file until the replacement succeeds', async () => {
    const manager = store()
    manager.write('youtube', [cookie({ value: 'old-session' })])
    const file = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    const rename = fs.renameSync
    const replace = vi.spyOn(fs, 'renameSync')
      .mockImplementationOnce(() => { throw Object.assign(new Error('private path must not escape'), { code: 'EPERM' }) })
      .mockImplementationOnce(() => { throw Object.assign(new Error('private path must not escape'), { code: 'EBUSY' }) })
      .mockImplementation(rename)
    const replacement = [cookie({ value: 'new-session' })]
    const pending = manager.writeAsync('youtube', replacement)
    replacement[0]!.value = 'mutated-after-save-started'
    expect(fs.readFileSync(file, 'utf8')).toContain('old-session')
    expect(fs.readdirSync(path.dirname(file))).toEqual(['youtube.txt'])
    expect(await pending).toEqual({ cookieCount: 1, authKeysPresent: ['SAPISID'] })
    expect(replace).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(file, 'utf8')).toContain('new-session')
    expect(fs.readFileSync(file, 'utf8')).not.toContain('mutated-after-save-started')
  })

  it('stops a pending local save on cancellation without changing the old session', async () => {
    const manager = store()
    manager.write('youtube', [cookie({ value: 'old-session' })])
    const controller = new AbortController()
    const replace = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('private'), { code: 'EPERM' }) })
    const pending = manager.writeAsync('youtube', [cookie({ value: 'new-session' })], controller.signal)
    const rejected = expect(pending).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
    controller.abort()
    await rejected
    expect(replace).toHaveBeenCalledOnce()
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')).toContain('old-session')
    expect(fs.readdirSync(path.join(root, LOGIN_COOKIES_DIR))).toEqual(['youtube.txt'])
  })

  it('does not overwrite a newer session or recreate credentials after logout while waiting to save', async () => {
    const manager = store()
    manager.write('youtube', [cookie({ value: 'old-session' })])
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EPERM' }) }).mockImplementation(rename)
    const stale = manager.writeAsync('youtube', [cookie({ value: 'stale-replacement' })])
    const rejected = expect(stale).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
    manager.write('youtube', [cookie({ value: 'newer-session' })])
    await rejected
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')).toContain('newer-session')
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EPERM' }) })
    const pending = manager.writeAsync('youtube', [cookie({ value: 'late-session' })])
    const cancelled = expect(pending).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
    manager.logout('youtube')
    await cancelled
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(false)
  })

  it('bounds persistent replacement failures and never retries serialization or synchronization errors', async () => {
    const manager = store()
    manager.write('youtube', [cookie({ value: 'old-session' })])
    const replace = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('private'), { code: 'EACCES' }) })
    await expect(manager.writeAsync('youtube', [cookie({ value: 'new-session' })])).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
    expect(replace).toHaveBeenCalledTimes(6)
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')).toContain('old-session')
    expect(fs.readdirSync(path.join(root, LOGIN_COOKIES_DIR))).toEqual(['youtube.txt'])
    replace.mockClear()
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw Object.assign(new Error('private'), { code: 'EPERM' }) })
    await expect(manager.writeAsync('youtube', [cookie({ value: 'new-session' })])).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
    expect(sync).toHaveBeenCalledOnce()
    expect(replace).not.toHaveBeenCalled()
    await expect(manager.writeAsync('youtube', [cookie({ value: 'unsafe\nvalue' })])).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
    expect(sync).toHaveBeenCalledOnce()
  })

  it('rejects malformed stored data and masks raw filesystem/parser errors', async () => {
    const manager = store()
    manager.write('youtube', [cookie()])
    fs.writeFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), '# Netscape HTTP Cookie File\nsecret-invalid-fields\n')
    await expect(manager.status()).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
  })

  it('omits expired cookies and limits Douyu headers to matching domain/path', async () => {
    const manager = store()
    manager.write('douyu', [
      cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'valid' }),
      cookie({ domain: '.douyu.com', name: 'dy_did', value: 'did' }),
      cookie({ domain: 'other.douyu.com', name: 'OTHER' }),
      cookie({ domain: '.douyu.com', name: 'WRONG_PATH', path: '/member' }),
      cookie({ domain: '.douyu.com', name: 'EXPIRED', expirationDate: now - 1 }),
      cookie({ domain: '.douyu.com', name: 'NON_ASCII', value: '中文' }),
    ])
    expect(await manager.cookieHeader('douyu')).toBe('acf_auth=valid; dy_did=did')
  })

  it('selects host-only, domain and path cookies for the exact official activity URL', async () => {
    const manager = store()
    manager.write('douyu', [
      cookie({ domain: '.douyu.com', name: 'ROOT', value: 'root' }),
      cookie({ domain: 'www.douyu.com', hostOnly: true, name: 'WWW', value: 'www' }),
      cookie({ domain: 'yuba.douyu.com', hostOnly: true, path: '/ybapi', name: 'YUBA', value: 'yuba' }),
      cookie({ domain: '.douyu.com', path: '/member', name: 'MEMBER', value: 'member' }),
    ])
    expect(await manager.cookieHeader('douyu', 'https://www.douyu.com/')).toBe('ROOT=root; WWW=www')
    expect(await manager.cookieHeader('douyu', 'https://yuba.douyu.com/ybapi/topic/sign')).toBe('YUBA=yuba; ROOT=root')
    expect(await manager.cookieHeader('douyu', 'https://yuba.douyu.com/ybapi-other')).toBe('ROOT=root')
  })

  it.each(['https://apiv2.douyucdn.cn/', 'https://douyu.com.evil.invalid/', 'http://www.douyu.com/', 'https://user@www.douyu.com/', 'https://www.douyu.com:8443/'])('never exports a cookie header to %s', async url => {
    await expect(store().cookieHeader('douyu', url)).rejects.toThrow('账号数据读写失败')
  })

  it('uses a distinct private temp copy and deletes it when the consumer succeeds', async () => {
    const manager = store()
    manager.write('youtube', [cookie()])
    let temporary = ''
    expect(await manager.withTemporaryCookies('youtube', async file => {
      temporary = file!
      expect(file).not.toBe(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))
      expect(fs.readFileSync(file!, 'utf8')).toContain('test-private-value')
      return 'resolved'
    })).toBe('resolved')
    expect(fs.existsSync(path.dirname(temporary))).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(true)
  })

  it('deletes the temp copy when the consumer fails', async () => {
    const manager = store()
    manager.write('youtube', [cookie()])
    let temporary = ''
    await expect(manager.withTemporaryCookies('youtube', async file => { temporary = file!; throw new Error('consumer failed') })).rejects.toThrow('consumer failed')
    expect(fs.existsSync(path.dirname(temporary))).toBe(false)
  })

  it('retries transient EBUSY on temp cookie cleanup and never overwrites a successful callback result', async () => {
    const manager = store()
    manager.write('youtube', [cookie()])
    const realRm = fs.promises.rm
    let attempts = 0
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (...args) => {
      attempts++
      if (attempts <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return realRm(...args)
    })
    let temporary = ''
    expect(await manager.withTemporaryCookies('youtube', async file => { temporary = file!; return 'ok' })).toBe('ok')
    expect(attempts).toBe(3)
    expect(fs.existsSync(path.dirname(temporary))).toBe(false)

    // Persistent EBUSY must not overwrite the callback result either.
    vi.mocked(fs.promises.rm).mockRejectedValue(Object.assign(new Error('locked'), { code: 'EBUSY' }))
    expect(await manager.withTemporaryCookies('youtube', async () => 'still-ok')).toBe('still-ok')
  })

  it('rebuilds a truncated temp cookie copy via reset()', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'active-login', httpOnly: true, expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'active-sapisid', expirationDate: now + 600 }),
    ])
    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      fs.writeFileSync(file!, 'corrupted-partial-write', 'utf8')
      controls!.reset!()
      const rebuilt = fs.readFileSync(file!, 'utf8')
      expect(rebuilt).toContain('# Netscape HTTP Cookie File')
      expect(rebuilt).toContain('active-login')
    })
  })

  it('does not create or pass a cookie file for anonymous extraction', async () => {
    expect(await store().withTemporaryCookies('youtube', async file => file)).toBeUndefined()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('logs no cookie values, paths or authentication diagnostics', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'debug')]
    const manager = store()
    manager.write('youtube', [cookie()])
    await manager.status()
    await manager.withTemporaryCookies('youtube', async () => {})
    for (const log of logs) expect(log).not.toHaveBeenCalled()
  })

  it('logout deletes only the selected platform profile and cookies', async () => {
    const manager = store()
    manager.prepareProfile('youtube')
    manager.prepareProfile('douyu')
    manager.write('youtube', [cookie()])
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_auth' }), cookie({ domain: '.douyu.com', name: 'acf_uid', value: '42' })])
    manager.logout('youtube')
    expect(fs.existsSync(path.join(root, 'browser-profile', 'youtube'))).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(false)
    expect((await manager.status()).douyu.loggedIn).toBe(true)
  })

  it('rejects a regular cookie file replaced while opening the file is pending', async () => {
    const manager = store()
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'old' })])
    const release = pauseOpen()
    const pending = manager.cookieHeader('douyu')
    const rejected = expect(pending).rejects.toThrow('账号数据读写失败')
    const file = path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt')
    const replacement = path.join(root, LOGIN_COOKIES_DIR, 'replacement.txt')
    fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').replace('old', 'new'))
    fs.renameSync(replacement, file)
    release()
    await rejected
  })

  it.each(['write', 'logout'] as const)('invalidates a pending read when %s changes credentials', async action => {
    const manager = store()
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'old' })])
    const release = pauseOpen()
    const pending = manager.cookieHeader('douyu')
    const rejected = expect(pending).rejects.toThrow('账号数据读写失败')
    if (action === 'write') manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'new' })])
    else manager.logout('douyu')
    release()
    await rejected
  })

  it('refuses a directory junction installed while opening the file is pending', async () => {
    const manager = store()
    manager.write('douyu', [cookie({ domain: '.douyu.com', name: 'acf_auth' })])
    const release = pauseOpen()
    const pending = manager.cookieHeader('douyu')
    const rejected = expect(pending).rejects.toThrow('账号数据读写失败')
    const directory = path.join(root, LOGIN_COOKIES_DIR), moved = path.join(root, 'original-cookies')
    fs.renameSync(directory, moved)
    fs.symlinkSync(moved, directory, process.platform === 'win32' ? 'junction' : 'dir')
    release()
    await rejected
    expect(fs.existsSync(path.join(moved, 'douyu.txt'))).toBe(true)
  })

  it('requires YouTube LOGIN_INFO plus an active PAPISID/SAPISID cookie on youtube.com', async () => {
    const manager = store()
    for (const key of ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'] as const) {
      expect(hasAuthenticationCookies([cookie({ name: 'LOGIN_INFO' }), cookie({ name: key })], 'youtube', now)).toBe(true)
    }
    for (const incomplete of [
      [cookie({ name: 'SAPISID' }), cookie({ name: 'SID' })],
      [cookie({ name: 'LOGIN_INFO' }), cookie({ name: 'SID' })],
      [cookie({ domain: '.google.com', name: 'LOGIN_INFO' }), cookie({ domain: '.google.com', name: 'SAPISID' })],
      [cookie({ name: 'LOGIN_INFO', path: '/feed' }), cookie({ name: 'SAPISID' })],
    ]) {
      expect(hasAuthenticationCookies(incomplete, 'youtube', now)).toBe(false)
    }
    manager.write('youtube', [cookie({ name: 'SAPISID', expirationDate: now + 300 }), cookie({ name: 'SID', expirationDate: now + 300 })], { username: '残留频道' }, 'browser-import')
    expect((await manager.status()).youtube).toEqual({
      loggedIn: false,
      cookieCount: 2,
      authKeysPresent: ['SAPISID', 'SID'],
      expiresAt: null,
      hasSessionCookies: false,
      nickname: '残留频道',
    })
  })

  it('persists yt-dlp rotated cookies from withTemporaryCookies while preserving attributes, identity and loginSource', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'orig-login', httpOnly: true, sameSite: 'lax', expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'orig-sapisid', httpOnly: false, sameSite: 'no_restriction', expirationDate: now + 600 }),
      cookie({ name: '__Secure-1PSIDTS', value: 'old-psidts', httpOnly: true, expirationDate: now + 60 }),
    ], { username: '官方登录频道', uid: 'UC123456' }, 'official')

    await manager.withTemporaryCookies('youtube', async file => {
      // YoutubeDL.save_cookies() writes plain 7-column Netscape rows without #HttpOnly_ or custom comments.
      fs.writeFileSync(file!, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\torig-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\t__Secure-1PSIDTS\trotated-psidts`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\tSIDCC\trotated-sidcc`,
        `.evil.invalid\tTRUE\t/\tTRUE\t${now + 900}\tSTEAL\tignored`,
      ].join('\n') + '\n', 'utf8')
    })

    const saved = fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')
    expect(saved).toContain('rotated-psidts')
    expect(saved).toContain('rotated-sidcc')
    expect(saved).not.toContain('old-psidts')
    expect(saved).not.toContain('evil.invalid')
    expect(saved).toContain('#HttpOnly_.youtube.com')
    expect((await manager.status()).youtube).toMatchObject({
      loggedIn: true,
      loginSource: 'official',
      nickname: '官方登录频道',
      cookieCount: 4,
    })
    const set = vi.fn(async (_details: unknown) => {})
    await manager.injectYoutubeCookies({ cookies: { set } })
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ name: 'LOGIN_INFO', httpOnly: true, sameSite: 'lax' }))
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ name: 'SAPISID', sameSite: 'no_restriction' }))
  })

  it('persists server-side cookie invalidation from withTemporaryCookies and never overwrites a newer login', async () => {
    const manager = store()
    const valid = [
      cookie({ name: 'LOGIN_INFO', value: 'active-login', httpOnly: true, expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'active-sapisid', expirationDate: now + 600 }),
    ]
    manager.write('youtube', valid, { username: '导入频道' }, 'browser-import')

    // Case 1: yt-dlp clears LOGIN_INFO via Set-Cookie during extraction.
    await manager.withTemporaryCookies('youtube', async file => {
      fs.writeFileSync(file!, `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\tactive-sapisid\n`, 'utf8')
    })
    expect((await manager.status()).youtube).toEqual({
      loggedIn: false,
      cookieCount: 1,
      authKeysPresent: ['SAPISID'],
      expiresAt: null,
      hasSessionCookies: false,
    })

    // Case 2: yt-dlp logs cookie invalidation warning and controls.invalidate() is triggered.
    manager.write('youtube', valid, { username: '官方频道' }, 'official')
    await expect(manager.withTemporaryCookies('youtube', async (_file, controls) => {
      controls!.invalidate()
      throw new Error('cookies invalidated')
    })).rejects.toThrow('cookies invalidated')
    expect((await manager.status()).youtube).toMatchObject({ loggedIn: false, expiresAt: null })
    expect((await manager.status()).youtube.loginSource).toBeUndefined()
    expect((await manager.status()).youtube.nickname).toBeUndefined()

    // Case 3: A newer login completed mid-extraction is never clobbered by stale write-back.
    manager.write('youtube', valid, { username: '旧登录' }, 'browser-import')
    let staleSync: { hadAuth: boolean; hasAuth: boolean; stale?: boolean } | undefined
    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      controls!.invalidate()
      fs.writeFileSync(file!, `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\tstale\n`, 'utf8')
      manager.write('youtube', [
        cookie({ name: 'LOGIN_INFO', value: 'fresh-login', expirationDate: now + 900 }),
        cookie({ name: 'SAPISID', value: 'fresh-sapisid', expirationDate: now + 900 }),
      ], { username: '新官方登录' }, 'official')
      staleSync = controls!.sync()
    })
    expect(staleSync).toEqual({ hadAuth: true, hasAuth: true, stale: true })
    expect((await manager.status()).youtube).toMatchObject({
      loggedIn: true,
      loginSource: 'official',
      nickname: '新官方登录',
    })
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')).toContain('fresh-login')
  })

  it('serializes concurrent YouTube temporary cookie consumers so rotated cookies chain cleanly', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'orig-login', httpOnly: true, expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'orig-sapisid', expirationDate: now + 600 }),
      cookie({ name: '__Secure-1PSIDTS', value: 'ts-0', httpOnly: true, expirationDate: now + 600 }),
    ], undefined, 'official')

    const order: string[] = []
    let releaseFirst!: () => void
    const firstHold = new Promise<void>(resolve => { releaseFirst = resolve })

    const first = manager.withTemporaryCookies('youtube', async file => {
      order.push('first:start')
      expect(fs.readFileSync(file!, 'utf8')).toContain('ts-0')
      await firstHold
      fs.writeFileSync(file!, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\torig-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\t__Secure-1PSIDTS\tts-1`,
      ].join('\n') + '\n', 'utf8')
      order.push('first:end')
      return 'first'
    })

    const second = manager.withTemporaryCookies('youtube', async file => {
      order.push('second:start')
      const text = fs.readFileSync(file!, 'utf8')
      expect(text).toContain('ts-1')
      expect(text).not.toContain('ts-0')
      fs.writeFileSync(file!, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\torig-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 1200}\t__Secure-1PSIDTS\tts-2`,
      ].join('\n') + '\n', 'utf8')
      order.push('second:end')
      return 'second'
    })

    await vi.waitFor(() => expect(order).toEqual(['first:start']))
    releaseFirst()
    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])
    const persisted = fs.readFileSync(path.join(root, 'login-cookies', 'youtube.txt'), 'utf8')
    expect(persisted).toContain('ts-2')
    expect(persisted).not.toContain('ts-1')
    expect((await manager.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
  })

  it('aborts a queued YouTube waiter without overlapping the active consumer or blocking later waiters', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'orig-login', expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'orig-sapisid', expirationDate: now + 600 }),
    ], undefined, 'official')

    let releaseFirst!: () => void
    const firstHold = new Promise<void>(resolve => { releaseFirst = resolve })
    const order: string[] = []
    const first = manager.withTemporaryCookies('youtube', async () => {
      order.push('first:start')
      await firstHold
      order.push('first:end')
      return 'first'
    })
    await vi.waitFor(() => expect(order).toEqual(['first:start']))

    const controller = new AbortController()
    const abortedConsumer = vi.fn(async () => 'never')
    const second = manager.withTemporaryCookies('youtube', abortedConsumer, () => true, controller.signal)
    const secondRejected = expect(second).rejects.toMatchObject({ name: 'AbortError' })
    const third = manager.withTemporaryCookies('youtube', async () => {
      order.push('third:start')
      return 'third'
    })

    controller.abort()
    await secondRejected
    expect(abortedConsumer).not.toHaveBeenCalled()
    // Waiter 3 must still remain queued behind active holder 1.
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(order).toEqual(['first:start'])

    releaseFirst()
    expect(await Promise.all([first, third])).toEqual(['first', 'third'])
    expect(order).toEqual(['first:start', 'first:end', 'third:start'])
  })

  it('restores checkpointed YouTube temporary cookies when an optional secondary extraction fails or strips auth', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'orig-login', httpOnly: true, expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'orig-sapisid', expirationDate: now + 600 }),
      cookie({ name: '__Secure-1PSIDTS', value: 'ts-0', httpOnly: true, expirationDate: now + 600 }),
    ], undefined, 'official')

    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      // Primary extraction rotates __Secure-1PSIDTS while keeping LOGIN_INFO intact.
      fs.writeFileSync(file!, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\torig-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\t__Secure-1PSIDTS\tts-1`,
      ].join('\n') + '\n', 'utf8')

      // Failed secondary extraction writes stripped cookies and rolls back.
      const finishFailed = controls!.checkpoint!()
      fs.writeFileSync(file!, `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid\n`, 'utf8')
      finishFailed({ keep: false })
      expect(fs.readFileSync(file!, 'utf8')).toContain('LOGIN_INFO\torig-login')
      expect(fs.readFileSync(file!, 'utf8')).toContain('__Secure-1PSIDTS\tts-1')

      // Secondary extraction that exits cleanly but silently drops LOGIN_INFO is also rolled back.
      const finishSilentLoss = controls!.checkpoint!()
      fs.writeFileSync(file!, `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid\n`, 'utf8')
      finishSilentLoss({ keep: true, allowAuthLoss: false })
      expect(fs.readFileSync(file!, 'utf8')).toContain('LOGIN_INFO\torig-login')

      // Secondary extraction that preserves auth keeps its valid rotation.
      const finishValid = controls!.checkpoint!()
      fs.writeFileSync(file!, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\torig-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 1200}\t__Secure-1PSIDTS\tts-2`,
      ].join('\n') + '\n', 'utf8')
      finishValid({ keep: true, allowAuthLoss: false })
    })

    const saved = fs.readFileSync(path.join(root, 'login-cookies', 'youtube.txt'), 'utf8')
    expect(saved).toContain('LOGIN_INFO\torig-login')
    expect(saved).toContain('__Secure-1PSIDTS\tts-2')
    expect((await manager.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
  })

  it('retries transient Windows replacement lock during temporary cookie write-back', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'orig-login', expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'orig-sapisid', expirationDate: now + 600 }),
      cookie({ name: '__Secure-1PSIDTS', value: 'ts-0', expirationDate: now + 600 }),
    ], undefined, 'official')
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync')
      .mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) })
      .mockImplementation(rename)

    await manager.withTemporaryCookies('youtube', async file => {
      fs.writeFileSync(file!, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\torig-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\torig-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\t__Secure-1PSIDTS\tts-retried`,
      ].join('\n') + '\n', 'utf8')
    })

    expect(fs.readFileSync(path.join(root, 'login-cookies', 'youtube.txt'), 'utf8')).toContain('ts-retried')
    expect((await manager.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
  })

  it('resets only the selected browser profile directory while keeping saved cookies', () => {
    const manager = store()
    manager.write('youtube', [cookie({ name: 'LOGIN_INFO' }), cookie()])
    const ytProfile = manager.prepareProfile('youtube')
    const dyProfile = manager.prepareProfile('douyu')
    fs.writeFileSync(path.join(ytProfile, 'StaleState'), 'stale')
    fs.writeFileSync(path.join(dyProfile, 'KeepState'), 'keep')
    expect(manager.resetProfile('youtube')).toBe(ytProfile)
    expect(fs.existsSync(path.join(ytProfile, 'StaleState'))).toBe(false)
    expect(fs.existsSync(ytProfile)).toBe(true)
    expect(fs.existsSync(path.join(dyProfile, 'KeepState'))).toBe(true)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(true)
  })

  it('completes YouTube logout and allocates a clean fallback profile when the old profile directory is locked', async () => {
    const manager = store()
    manager.write('youtube', [cookie({ name: 'LOGIN_INFO' }), cookie()])
    const chromeProfile = manager.prepareProfile('youtube', 'chrome')
    const edgeProfile = manager.prepareProfile('youtube', 'edge')
    const lockedFile = path.join(chromeProfile, 'lockfile')
    const unlockedFile = path.join(chromeProfile, 'Default', 'Cookies')
    fs.mkdirSync(path.dirname(unlockedFile), { recursive: true })
    fs.writeFileSync(lockedFile, 'held')
    fs.writeFileSync(unlockedFile, 'secret-session')
    fs.writeFileSync(path.join(edgeProfile, 'edge-state'), 'old')

    const originalRm = fs.rmSync
    const originalUnlink = fs.unlinkSync
    let profileLocked = true
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (profileLocked && path.resolve(String(target)) === path.resolve(chromeProfile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalRm(target, options)
    })
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (profileLocked && path.resolve(String(target)) === path.resolve(lockedFile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalUnlink(target)
    })

    const listenersBefore = process.listenerCount('exit')
    manager.logout('youtube')
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(false)
    expect(fs.existsSync(unlockedFile)).toBe(false)
    expect(fs.existsSync(edgeProfile)).toBe(false)
    expect((await manager.status()).youtube.loggedIn).toBe(false)

    // Subsequent resetProfile allocates an isolated sibling instead of failing with cookie-storage-failed.
    const fallback = manager.resetProfile('youtube', 'chrome')
    expect(path.dirname(fallback)).toBe(path.dirname(chromeProfile))
    expect(path.basename(fallback)).toMatch(/^youtube-[0-9a-f-]{36}$/)
    expect(fs.existsSync(fallback)).toBe(true)
    expect(process.listenerCount('exit')).toBe(listenersBefore + 1)

    // Once the lock clears, logout sweeps both canonical and fallback directories and detaches the exit hook.
    profileLocked = false
    manager.logout('youtube')
    expect(fs.existsSync(chromeProfile)).toBe(false)
    expect(fs.existsSync(fallback)).toBe(false)
    expect(process.listenerCount('exit')).toBe(listenersBefore)
  })

  it('retries transient unlink EBUSY during logout and still fails closed if credentials remain undeleted', async () => {
    const manager = store()
    manager.write('youtube', [cookie({ name: 'LOGIN_INFO' }), cookie()])
    const file = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    const originalUnlink = fs.unlinkSync
    let failOnce = true
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (failOnce && path.resolve(String(target)) === path.resolve(file)) {
        failOnce = false
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalUnlink(target)
    })
    manager.logout('youtube')
    expect(fs.existsSync(file)).toBe(false)
    expect((await manager.status()).youtube.loggedIn).toBe(false)

    // Persistent unlink failure on the credential file itself must still throw.
    manager.write('youtube', [cookie({ name: 'LOGIN_INFO' }), cookie()])
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (path.resolve(String(target)) === path.resolve(file)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalUnlink(target)
    })
    expect(() => manager.logout('youtube')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
    expect(fs.existsSync(file)).toBe(true)
  })

  it('retries transient Windows delete-pending EPERM on status read right after logout', async () => {
    const manager = store()
    const file = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const originalLstat = fs.lstatSync
    let remaining = 2
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (remaining > 0 && path.resolve(String(target)) === path.resolve(file)) {
        remaining--
        throw Object.assign(new Error('delete pending'), { code: 'EPERM' })
      }
      return originalLstat(target, options as never)
    }) as typeof fs.lstatSync)
    const status = await manager.status()
    expect(status.youtube.loggedIn).toBe(false)
    expect(remaining).toBe(0)
  })

  it('still refuses a symlinked YouTube profile on resetProfile and logout without touching external files', () => {
    const manager = store()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-profile-outside-'))
    const profile = manager.prepareProfile('youtube')
    try {
      fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'preserve')
      fs.rmdirSync(profile)
      fs.symlinkSync(outside, profile, process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => manager.resetProfile('youtube')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
      expect(() => manager.logout('youtube')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
      expect(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8')).toBe('preserve')
    } finally { fs.rmSync(outside, { recursive: true, force: true }) }
  })

  it('fails closed if a profile directory is swapped to a junction during removal retries or fallback wipe', () => {
    const manager = store()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-swap-outside-'))
    const profile = manager.prepareProfile('youtube')
    try {
      fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'preserve')
      fs.writeFileSync(path.join(profile, 'sentinel.txt'), 'inside')
      const originalRm = fs.rmSync
      let swaps = 0
      vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
        if (path.resolve(String(target)) === path.resolve(profile)) {
          swaps++
          if (swaps === 5) {
            // Simulate another process replacing the profile directory with an external junction on the final failing attempt.
            originalRm(profile, { recursive: true, force: true })
            fs.symlinkSync(outside, profile, process.platform === 'win32' ? 'junction' : 'dir')
          }
          throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        }
        return originalRm(target, options)
      })
      expect(() => manager.resetProfile('youtube')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
      expect(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8')).toBe('preserve')

      // Also verify mid-wipe ancestor swap right after readdirSync fails closed without deleting external files.
      vi.restoreAllMocks()
      if (fs.lstatSync(profile).isSymbolicLink()) {
        try { fs.unlinkSync(profile) } catch { fs.rmdirSync(profile) }
      }
      fs.mkdirSync(profile, { recursive: true })
      fs.writeFileSync(path.join(profile, 'sentinel.txt'), 'inside-2')
      const originalReaddir = fs.readdirSync
      vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
        if (path.resolve(String(target)) === path.resolve(profile)) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        }
        return originalRm(target, options)
      })
      vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
        const list = originalReaddir(target, options as never)
        if (path.resolve(String(target)) === path.resolve(profile)) {
          originalRm(profile, { recursive: true, force: true })
          fs.symlinkSync(outside, profile, process.platform === 'win32' ? 'junction' : 'dir')
        }
        return list
      }) as typeof fs.readdirSync)
      expect(() => manager.logout('youtube')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
      expect(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8')).toBe('preserve')

      // Also verify post-rmSync junction swap fails closed instead of treating the directory as busy.
      vi.restoreAllMocks()
      if (fs.lstatSync(profile).isSymbolicLink()) {
        try { fs.unlinkSync(profile) } catch { fs.rmdirSync(profile) }
      }
      fs.mkdirSync(profile, { recursive: true })
      vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
        originalRm(target, options)
        if (path.resolve(String(target)) === path.resolve(profile)) {
          fs.symlinkSync(outside, profile, process.platform === 'win32' ? 'junction' : 'dir')
        }
      })
      expect(() => manager.resetProfile('youtube')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
      expect(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8')).toBe('preserve')
    } finally {
      vi.restoreAllMocks()
      try { fs.unlinkSync(profile) } catch { try { fs.rmdirSync(profile) } catch { /* ignore */ } }
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('keeps non-disposable logout fail-closed when a reusable browser profile remains locked', async () => {
    const manager = store()
    manager.write('douyu', [
      cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'synthetic-auth' }),
      cookie({ domain: '.douyu.com', name: 'acf_uid', value: '42' }),
    ])
    const douyuProfile = manager.prepareProfile('douyu', 'firefox')
    const lockedDb = path.join(douyuProfile, 'cookies.sqlite')
    fs.writeFileSync(lockedDb, 'locked-session-db')
    const originalRm = fs.rmSync
    const originalUnlink = fs.unlinkSync
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(douyuProfile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalRm(target, options)
    })
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (path.resolve(String(target)) === path.resolve(lockedDb)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalUnlink(target)
    })
    expect(() => manager.logout('douyu')).toThrow('账号数据读写失败，未返回任何 cookie 数据')
    // Credential file was still removed before reporting the locked profile failure.
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(false)
    expect((await manager.status()).douyu.loggedIn).toBe(false)
  })

  it('isolates, cleans up, and defers locked Twitch disposable profiles without affecting other platforms', async () => {
    const manager = store()
    manager.write('twitch', [cookie({ domain: '.twitch.tv', name: 'auth-token', value: '0123456789abcdefghijklmnopqrst' })])
    const ytProfile = manager.prepareProfile('youtube', 'chrome')
    fs.writeFileSync(path.join(ytProfile, 'KeepYoutube'), 'keep')
    const chromeProfile = manager.prepareProfile('twitch', 'chrome')
    fs.writeFileSync(path.join(chromeProfile, 'StaleTwitch'), 'stale')

    expect(manager.resetProfile('twitch', 'chrome')).toBe(chromeProfile)
    expect(fs.existsSync(path.join(chromeProfile, 'StaleTwitch'))).toBe(false)
    expect(fs.existsSync(path.join(ytProfile, 'KeepYoutube'))).toBe(true)

    // Cross-platform cleanup path must be ignored.
    manager.cleanupDisposableProfile('twitch', ytProfile)
    expect(fs.existsSync(path.join(ytProfile, 'KeepYoutube'))).toBe(true)

    // Locked canonical profile tolerates logout and allocates a clean twitch-<uuid> fallback on next resetProfile.
    const lockedFile = path.join(chromeProfile, 'lockfile')
    fs.writeFileSync(lockedFile, 'held')
    const originalRm = fs.rmSync
    const originalUnlink = fs.unlinkSync
    let locked = true
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (locked && path.resolve(String(target)) === path.resolve(chromeProfile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalRm(target, options)
    })
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (locked && path.resolve(String(target)) === path.resolve(lockedFile)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return originalUnlink(target)
    })

    manager.logout('twitch')
    expect((await manager.status()).twitch.loggedIn).toBe(false)
    const fallback = manager.resetProfile('twitch', 'chrome')
    expect(path.basename(fallback)).toMatch(/^twitch-[0-9a-f-]{36}$/)
    expect(fs.existsSync(fallback)).toBe(true)

    manager.cleanupDisposableProfile('twitch', fallback)
    expect(fs.existsSync(fallback)).toBe(false)

    locked = false
    manager.logout('twitch')
    expect(fs.existsSync(chromeProfile)).toBe(false)
    expect(fs.existsSync(path.join(ytProfile, 'KeepYoutube'))).toBe(true)
  })
})

describe('domestic platform cookie isolation', () => {
  const authentication = (platform: 'bilibili' | 'huya'): BrowserCookie[] => platform === 'bilibili'
    ? [cookie({ domain: '.bilibili.com', name: 'DedeUserID', value: '42' }), cookie({ domain: '.bilibili.com', name: 'SESSDATA', value: 'fixture-bili-session' })]
    : [cookie({ domain: '.huya.com', name: 'udb_uid', value: '42' }), cookie({ domain: '.huya.com', name: 'udb_biztoken', value: 'fixture-huya-ticket' })]

  it.each(['bilibili', 'huya'] as const)('round-trips %s attributes and injects only that platform', async platform => {
    const manager = store()
    manager.write(platform, [...authentication(platform), cookie({ domain: `www.${platform}.com`, hostOnly: true, path: '/account',
      name: 'ACCOUNT', value: 'fixture-account', session: true, httpOnly: true, sameSite: 'strict' }), cookie({ domain: '.douyu.com', name: 'CROSS' })])
    const set = vi.fn(async (_details: unknown) => {})
    await manager.injectCookies(platform, { cookies: { set } })
    expect(set).toHaveBeenCalledTimes(3)
    expect(set).toHaveBeenLastCalledWith({ url: `https://www.${platform}.com/account`, path: '/account', name: 'ACCOUNT',
      value: 'fixture-account', httpOnly: true, secure: true, sameSite: 'strict' })
    expect((await manager.status())[platform]).toMatchObject({ loggedIn: true, cookieCount: 3 })
    const header = await manager.cookieHeader(platform)
    expect(header).toContain(platform === 'bilibili' ? 'SESSDATA=fixture-bili-session' : 'udb_biztoken=fixture-huya-ticket')
    expect(header).not.toContain('ACCOUNT')
    expect(header).not.toContain('CROSS')
    expect(JSON.stringify(await manager.status())).not.toContain('fixture-')
  })

  it('preserves Netscape legacy files without attribute comments', async () => {
    const manager = store()
    manager.write('bilibili', authentication('bilibili'))
    const set = vi.fn(async (_details: unknown) => {})
    await manager.injectCookies('bilibili', { cookies: { set } })
    expect(set.mock.calls[0]![0]).not.toHaveProperty('sameSite')
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'bilibili.txt'), 'utf8')).not.toContain('Cookie-Attributes')
  })

  it.each(['unspecified', 'no_restriction', 'lax', 'strict'] as const)('preserves SameSite %s while keeping persistent expiry', async sameSite => {
    const manager = store()
    manager.write('bilibili', authentication('bilibili').map(value => ({ ...value, sameSite, httpOnly: true })))
    const set = vi.fn(async (_details: unknown) => {})
    await manager.injectCookies('bilibili', { cookies: { set } })
    expect(set.mock.calls[0]![0]).toMatchObject({ sameSite, expirationDate: now + 60, httpOnly: true, domain: '.bilibili.com' })
  })

  it.each(['{"sameSite":"Strict"}', '{"sameSite":"strict","value":"injected"}', '{"sameSite":"strict","sameSite":"lax"}', 'null', '{"sameSite":"strict"}\n# ignored'])('rejects malformed attribute metadata %s', async metadata => {
    const manager = store()
    manager.write('bilibili', authentication('bilibili'))
    const file = path.join(root, LOGIN_COOKIES_DIR, 'bilibili.txt')
    const original = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, original.replace('.bilibili.com\t', `# Fy1Sync-Cookie-Attributes\t${metadata}\n.bilibili.com\t`))
    await expect(manager.status()).rejects.toThrow('未返回任何 cookie 数据')
  })

  it.each([
    { platform: 'douyu' as const, cookies: [cookie({ domain: '.douyu.com', name: 'acf_uid', value: '42' })] },
    { platform: 'douyu' as const, cookies: [cookie({ domain: '.douyu.com', name: 'acf_auth' })] },
    { platform: 'bilibili' as const, cookies: authentication('bilibili').slice(0, 1) },
    { platform: 'bilibili' as const, cookies: authentication('bilibili').slice(1) },
    { platform: 'huya' as const, cookies: [cookie({ domain: '.huya.com', name: 'udb_uid', value: '42' }), cookie({ domain: '.huya.com', name: 'udb_passdata', value: '3' })] },
    { platform: 'huya' as const, cookies: authentication('huya').slice(1) },
  ])('does not treat partial or visitor identity as $platform authentication', async ({ platform, cookies }) => {
    const manager = store()
    manager.write(platform, cookies)
    expect(hasAuthenticationCookies(cookies, platform, now)).toBe(false)
    expect((await manager.status())[platform].loggedIn).toBe(false)
    await expect(manager.injectCookies(platform, { cookies: { set: vi.fn(async () => {}) } })).rejects.toThrow('未返回任何 cookie 数据')
  })

  it.each(['bilibili', 'huya'] as const)('requires %s auth material valid in the identity endpoint scope', platform => {
    const valid = authentication(platform)
    expect(hasAuthenticationCookies(valid, platform, now)).toBe(true)
    expect(hasAuthenticationCookies(valid.map(value => ({ ...value, hostOnly: true, domain: `www.${platform}.com` })), platform, now)).toBe(false)
    expect(hasAuthenticationCookies(valid.map(value => ({ ...value, path: '/different' })), platform, now)).toBe(false)
    expect(hasAuthenticationCookies(valid.map(value => ({ ...value, expirationDate: now - 1 })), platform, now)).toBe(false)
    expect(hasAuthenticationCookies(valid.map(value => ({ ...value, value: 'undefined' })), platform, now)).toBe(false)
  })

  it.each([false, true])('uses exact-host authentication duplicates consistently with headers, file order %s', async reverse => {
    const manager = store()
    const values = [...authentication('bilibili'), cookie({ domain: 'api.bilibili.com', hostOnly: true, name: 'DedeUserID', value: '0' })]
    manager.write('bilibili', reverse ? values.reverse() : values)
    expect(await manager.cookieHeader('bilibili')).toContain('DedeUserID=0')
    expect((await manager.status()).bilibili.loggedIn).toBe(false)
  })

  it('isolates all platform headers and enforces exact host/path matching', async () => {
    const manager = store()
    manager.write('bilibili', [...authentication('bilibili'), cookie({ domain: 'api.bilibili.com', hostOnly: true, path: '/x', name: 'API', value: 'api' }),
      cookie({ domain: 'www.bilibili.com', hostOnly: true, name: 'WWW', value: 'www' }), cookie({ domain: '.huya.com', name: 'HUYA' })])
    manager.write('huya', authentication('huya'))
    const api = await manager.cookieHeader('bilibili', 'https://api.bilibili.com/x/web-interface/nav')
    expect(api).toContain('API=api')
    expect(api).not.toMatch(/WWW|HUYA|udb_/)
    expect(await manager.cookieHeader('bilibili', 'https://api.bilibili.com/x-other')).not.toContain('API=')
    expect(await manager.cookieHeader('huya')).not.toMatch(/SESSDATA|DedeUserID|API/)
    for (const url of ['https://huya.com/', 'https://api.bilibili.com.evil.test/', 'https://cdn.bilibili.com/', 'https://upos-sz-mirrorcos.bilivideo.com/',
      'http://api.bilibili.com/', 'https://user@api.bilibili.com/', 'https://api.bilibili.com:8443/']) {
      await expect(manager.cookieHeader('bilibili', url)).rejects.toThrow('未返回任何 cookie 数据')
    }
    for (const url of ['https://bilibili.com/', 'https://cdn.huya.com/', 'https://a.msstatic.com/']) await expect(manager.cookieHeader('huya', url)).rejects.toThrow('未返回任何 cookie 数据')
    expect(isLoginPlatform('bilibili')).toBe(true)
    expect(isLoginPlatform('huya')).toBe(true)
    expect(isLoginPlatform('twitch')).toBe(true)
    expect(isLoginPlatform('outside')).toBe(false)
  })

  it('validates Twitch auth-token cookies and exports OAuth headers only to gql.twitch.tv/gql', async () => {
    const manager = store()
    const validToken = '0123456789abcdefghijklmnopqrst'
    for (const invalid of ['short', 'null', 'undefined', 'token-with-dash-is-not-alnum-00', 'a'.repeat(129)]) {
      expect(hasAuthenticationCookies([cookie({ domain: '.twitch.tv', name: 'auth-token', value: invalid })], 'twitch', now)).toBe(false)
    }
    for (const badHost of ['twitch.com', '.twitch.com', 'twitch.tv.evil', 'eviltwitch.tv']) {
      expect(cookieDomainAllowed(badHost, 'twitch')).toBe(false)
    }
    for (const goodHost of ['twitch.tv', '.twitch.tv', 'www.twitch.tv', 'gql.twitch.tv']) {
      expect(cookieDomainAllowed(goodHost, 'twitch')).toBe(true)
    }
    manager.write('twitch', [cookie({ domain: '.twitch.tv', name: 'unique_id', value: 'anon1234567890123456' })])
    expect((await manager.status()).twitch).toMatchObject({ loggedIn: false, cookieCount: 1, authKeysPresent: [] })
    expect(await manager.twitchAuthorization()).toBe('')

    manager.write('twitch', [cookie({ domain: '.twitch.tv', name: 'auth-token', value: validToken })], { uid: '42', username: 'twitch_user' })
    expect((await manager.status()).twitch).toMatchObject({ loggedIn: true, cookieCount: 1, authKeysPresent: ['auth-token'], nickname: 'twitch_user' })
    expect(await manager.twitchAuthorization('https://gql.twitch.tv/gql')).toBe(`OAuth ${validToken}`)
    expect(JSON.stringify(await manager.status())).not.toContain(validToken)
    for (const badUrl of [
      'https://usher.ttvnw.net/api/channel/hls/pgl.m3u8',
      'https://www.twitch.tv/',
      'http://gql.twitch.tv/gql',
      'https://gql.twitch.tv:8443/gql',
      'https://user@gql.twitch.tv/gql',
      'https://gql.twitch.tv/gql?extra=1',
      'https://gql.twitch.tv/other',
    ]) {
      await expect(manager.twitchAuthorization(badUrl)).rejects.toThrow('未返回任何 cookie 数据')
    }
  })

  it('stops injection between cookie writes when the owner is invalidated', async () => {
    const manager = store()
    manager.write('bilibili', authentication('bilibili'))
    let current = true
    const set = vi.fn(async () => { current = false })
    await expect(manager.injectCookies('bilibili', { cookies: { set } }, () => current)).rejects.toThrow('未返回任何 cookie 数据')
    expect(set).toHaveBeenCalledTimes(1)
  })
})

describe('cookie path boundary', () => {
  it.each(['../outside', '/absolute'])('rejects paths outside the configured private root: %s', suffix => {
    expect(() => containedPath(root, path.resolve(root, suffix))).toThrow()
  })
  it('rejects a junction/symlink before a cookie directory can escape the root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-tests-outside-'))
    try {
      fs.symlinkSync(outside, path.join(root, LOGIN_COOKIES_DIR), process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => store().write('youtube', [cookie()])).toThrow('账号数据读写失败，未返回任何 cookie 数据')
      expect(fs.readdirSync(outside)).toEqual([])
    } finally { fs.rmSync(outside, { recursive: true, force: true }) }
  })
  it('rejects regular files used as directory components', () => {
    fs.writeFileSync(path.join(root, LOGIN_COOKIES_DIR), '')
    expect(() => privateDirectory(root, path.join(root, LOGIN_COOKIES_DIR))).toThrow()
  })
  it('filters lookalike domains and unrelated Google services', () => {
    for (const host of ['youtube.com.evil', 'evilyoutube.com', 'mail.google.com', '.google.evil']) expect(cookieDomainAllowed(host, 'youtube')).toBe(false)
    for (const host of ['.youtube.com', 'accounts.google.com', '.google.com']) expect(cookieDomainAllowed(host, 'youtube')).toBe(true)
  })
  it('drops inherited PowerShell module paths without mutating the parent environment', () => {
    const environment = { PSModulePath: 'pwsh7-modules', psMODULEpath: 'also-remove', KEEP: 'unchanged' }
    expect(powershellEnvironment(environment)).toEqual({ KEEP: 'unchanged' })
    expect(environment.PSModulePath).toBe('pwsh7-modules')
  })
})

describe('display identity of a saved login', () => {
  const avatar = 'data:image/png;base64,c3ludGhldGlj'
  const saved: BrowserCookie[] = [
    { domain: '.bilibili.com', path: '/', name: 'DedeUserID', value: '42', secure: true, httpOnly: false, expirationDate: now + 600, sameSite: 'lax' },
    { domain: '.bilibili.com', path: '/', name: 'SESSDATA', value: 'synthetic-private-ticket', secure: true, httpOnly: true, expirationDate: now + 600 },
    { domain: 'live.bilibili.com', path: '/room', name: 'LIVE_ONLY', value: 'host-only', hostOnly: true, session: true },
  ]
  const file = () => path.join(root, LOGIN_COOKIES_DIR, 'bilibili.txt')
  const cookieLines = () => fs.readFileSync(file(), 'utf8').split('\n').filter(line => !line.startsWith('# Fy1Sync-Account'))

  it('adds the identity and writes every credential back exactly as it was', async () => {
    const cookies = store()
    cookies.write('bilibili', saved)
    const before = cookieLines()
    const resolve = vi.fn(async (_cookies: BrowserCookie[]) => ({ username: '测试昵称', uid: '42', avatar }))
    expect(await cookies.attachIdentity('bilibili', resolve)).toBe(true)
    expect(cookieLines()).toEqual(before)
    expect(resolve.mock.calls[0]![0].map(cookie => cookie.name)).toEqual(['DedeUserID', 'SESSDATA', 'LIVE_ONLY'])
    expect((await cookies.status()).bilibili).toMatchObject({ loggedIn: true, cookieCount: 3, nickname: '测试昵称', avatar })
  })

  it('leaves a login alone when its identity is complete, it is signed out or it cannot be identified', async () => {
    const cookies = store()
    const resolve = vi.fn(async () => ({ username: '新昵称', avatar }))
    expect(await cookies.attachIdentity('bilibili', resolve)).toBe(false)
    cookies.write('bilibili', [saved[2]!])
    expect(await cookies.attachIdentity('bilibili', resolve)).toBe(false)
    cookies.write('bilibili', saved, { username: '原昵称', avatar })
    expect(await cookies.attachIdentity('bilibili', resolve)).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    cookies.write('bilibili', saved)
    const before = fs.readFileSync(file(), 'utf8')
    expect(await cookies.attachIdentity('bilibili', async () => undefined)).toBe(false)
    expect(fs.readFileSync(file(), 'utf8')).toBe(before)
  })

  it('completes a recorded identity that has no avatar, and only with the same account', async () => {
    const cookies = store()
    cookies.write('bilibili', saved, { username: '原昵称', uid: '42' })
    const before = cookieLines()
    expect(await cookies.attachIdentity('bilibili', async () => ({ username: '仍然没有头像', uid: '42' }))).toBe(false)
    expect(await cookies.attachIdentity('bilibili', async () => ({ username: '另一个账号', uid: '43', avatar }))).toBe(false)
    expect((await cookies.status()).bilibili).toMatchObject({ nickname: '原昵称' })
    expect((await cookies.status()).bilibili.avatar).toBeUndefined()
    expect(await cookies.attachIdentity('bilibili', async () => ({ username: '当前昵称', uid: '42', avatar }))).toBe(true)
    expect((await cookies.status()).bilibili).toMatchObject({ nickname: '当前昵称', avatar })
    expect(cookieLines()).toEqual(before)
  })

  it('shows the name from the Douyu cookie over a recorded one, and keeps the recorded avatar', async () => {
    const cookies = store()
    const douyu: BrowserCookie[] = [...['acf_uid', 'acf_auth', 'acf_biz', 'acf_stk', 'acf_ct', 'acf_ltkid'].map(name => cookie({ domain: '.douyu.com', name, value: name === 'acf_uid' ? '42' : 'synthetic' })),
      cookie({ domain: '.douyu.com', name: 'acf_nickname', value: encodeURIComponent('当前斗鱼昵称') })]
    cookies.write('douyu', douyu, { username: '斗鱼账号', uid: '42', avatar })
    expect((await cookies.status()).douyu).toMatchObject({ loggedIn: true, nickname: '当前斗鱼昵称', avatar })
    cookies.write('douyu', douyu.slice(0, 6), { username: '记录的昵称', uid: '42', avatar })
    expect((await cookies.status()).douyu).toMatchObject({ loggedIn: true, nickname: '记录的昵称', avatar })
  })

  it('never writes over credentials that changed while the identity was being resolved', async () => {
    const cookies = store()
    cookies.write('bilibili', saved)
    const newer = saved.map(cookie => cookie.name === 'SESSDATA' ? { ...cookie, value: 'newer-ticket' } : cookie)
    expect(await cookies.attachIdentity('bilibili', async () => { cookies.write('bilibili', newer); return { username: '旧账号' } })).toBe(false)
    expect(fs.readFileSync(file(), 'utf8')).toContain('newer-ticket')
    expect((await cookies.status()).bilibili.nickname).toBeUndefined()
    expect(await cookies.attachIdentity('bilibili', async () => { cookies.logout('bilibili'); return { username: '旧账号' } })).toBe(false)
    expect(fs.existsSync(file())).toBe(false)
    cookies.write('bilibili', saved)
    expect(await cookies.attachIdentity('bilibili', async () => ({ username: '旧账号' }), () => false)).toBe(false)
    expect((await cookies.status()).bilibili.nickname).toBeUndefined()
  })

  it('accepts only identities that storage can keep', () => {
    expect(validAccountIdentity({ username: '测试昵称', uid: '42', avatar })).toEqual({ username: '测试昵称', uid: '42', avatar })
    expect(validAccountIdentity({ username: '只有昵称' })).toEqual({ username: '只有昵称' })
    for (const value of [null, undefined, 'name', {}, { username: '' }, { username: 'x'.repeat(81) }, { username: 'a\nb' }, { username: 'a', uid: 'has space' },
      { username: 'a', avatar: 'https://example.invalid/a.png' }, { username: 'a', avatar: 'data:image/png;base64,' + 'A'.repeat(96 * 1024) }, { username: 'a', extra: true }]) {
      expect(validAccountIdentity(value)).toBeUndefined()
    }
  })

  it('filters ancillary malformed cookies while keeping valid auth cookies storable', () => {
    const raw: BrowserCookie[] = [
      cookie({ domain: '.youtube.com', name: 'LOGIN_INFO', value: 'valid-login' }),
      cookie({ domain: '.youtube.com', name: 'SAPISID', value: 'valid-sapisid' }),
      cookie({ domain: '.youtube.com', name: '', value: 'empty-name' }),
      cookie({ domain: '.youtube.com', name: 'bad name', value: 'x' }),
      cookie({ domain: '.youtube.com', name: 'ANC', value: 'contains space' }),
      cookie({ domain: '.youtube.com', name: 'SEMI', value: 'a;b' }),
      cookie({ domain: '.youtube.com', name: 'BADPATH', path: '/a b', value: 'ok' }),
      cookie({ domain: '.evil.example', name: 'OUTSIDE', value: 'ok' }),
    ]
    expect(isStorableBrowserCookie(raw[0]!, 'youtube')).toBe(true)
    expect(isStorableBrowserCookie(raw[2]!, 'youtube')).toBe(false)
    expect(isStorableBrowserCookie(raw[4]!, 'youtube')).toBe(false)
    const filtered = filterStorableBrowserCookies(raw, 'youtube')
    expect(filtered.map(item => item.name)).toEqual(['LOGIN_INFO', 'SAPISID'])
    expect(store().write('youtube', filtered)).toEqual({ cookieCount: 2, authKeysPresent: ['LOGIN_INFO', 'SAPISID'] })
  })

  it('reads back a 3.5 MiB encrypted login and preserves it when a replacement exceeds either limit', async () => {
    const encryptString = vi.fn((text: string) => Buffer.concat([Buffer.alloc(32, 1), Buffer.from(text)]))
    const protection: CookieProtection = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString,
      decryptString: bytes => bytes.subarray(32).toString('utf8'),
    }
    const manager = new CookieStore(root, { now: () => now, protection })
    const large = 'x'.repeat(3.5 * 1024 * 1024)
    const saved = [cookie({ name: 'LOGIN_INFO' }), cookie(), cookie({ name: 'VISITOR', value: large })]
    manager.write('youtube', saved, { username: '测试频道' }, 'official')
    const file = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    const previous = fs.readFileSync(file)
    expect(previous.length).toBeGreaterThan(4 * 1024 * 1024)
    const reloaded = new CookieStore(root, { now: () => now, protection })
    expect((await reloaded.status()).youtube).toMatchObject({ loggedIn: true, cookieCount: 3, nickname: '测试频道', loginSource: 'official' })
    await reloaded.withTemporaryCookies('youtube', async temp => {
      expect(fs.readFileSync(temp!, 'utf8').endsWith(large + '\n')).toBe(true)
    })

    expect(() => manager.write('youtube', [cookie({ value: 'x'.repeat(4 * 1024 * 1024) })])).toThrow('账号数据读写失败')
    expect(encryptString).toHaveBeenCalledOnce()
    encryptString.mockReturnValueOnce(Buffer.alloc(5 * 1024 * 1024))
    expect(() => manager.write('youtube', [cookie({ value: 'replacement' })])).toThrow('账号数据读写失败')
    expect(fs.readFileSync(file).equals(previous)).toBe(true)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['youtube.txt'])
    expect((await reloaded.status()).youtube).toMatchObject({ loggedIn: true, cookieCount: 3 })
  })

  it('supports backward-compatible safeStorage encryption and legacy plaintext migration reads', async () => {
    const key = randomBytes(32)
    const protection: CookieProtection = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: plain => {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
      },
      decryptString: buf => {
        const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
        decipher.setAuthTag(buf.subarray(12, 28))
        return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')
      },
    }
    // 1. Legacy plaintext written without protection is seamlessly read by an encrypted-mode store.
    const plainStore = new CookieStore(root, { now: () => now })
    plainStore.write('douyu', [
      cookie({ domain: '.douyu.com', name: 'acf_uid', value: '42' }),
      cookie({ domain: '.douyu.com', name: 'acf_auth', value: 'legacy-plain-token' }),
    ])
    const encStore = new CookieStore(root, { now: () => now, protection })
    expect(await encStore.cookieHeader('douyu')).toBe('acf_uid=42; acf_auth=legacy-plain-token')

    // 2. Writing with usable protection encrypts cookies at rest and still serves headers & temp files.
    encStore.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'encrypted-login' }),
      cookie({ name: 'SAPISID', value: 'encrypted-sapisid' }),
    ])
    const rawOnDisk = fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'), 'utf8')
    expect(rawOnDisk).not.toContain('encrypted-login')
    expect(JSON.parse(rawOnDisk)).toMatchObject({ schemaVersion: 1, ciphertext: expect.any(String) })
    expect((await encStore.status()).youtube).toMatchObject({ loggedIn: true, cookieCount: 2 })
    let tempContent = ''
    await encStore.withTemporaryCookies('youtube', async tempFile => {
      tempContent = fs.readFileSync(tempFile!, 'utf8')
    })
    expect(tempContent).toContain('encrypted-login')

    // 3. Insecure basic_text backend gracefully falls back to plaintext Netscape format.
    const basicStore = new CookieStore(root, {
      now: () => now,
      protection: { ...protection, getSelectedStorageBackend: () => 'basic_text' },
    })
    basicStore.write('bilibili', [
      cookie({ domain: '.bilibili.com', name: 'DedeUserID', value: '42' }),
      cookie({ domain: '.bilibili.com', name: 'SESSDATA', value: 'plain-fallback' }),
    ])
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'bilibili.txt'), 'utf8')).toContain('plain-fallback')
  })

  it('detects cross-subdomain Bilibili credential mismatches and preserves bili_jct across >32KB accessory cookies', async () => {
    const cookies = store()
    // Cross-subdomain SESSDATA mismatch: api.bilibili.com sees account A, live sees account B.
    cookies.write('bilibili', [
      { domain: '.bilibili.com', path: '/', name: 'DedeUserID', value: '42', secure: true, session: true },
      { domain: '.bilibili.com', path: '/', name: 'SESSDATA', value: 'live-sess-B', secure: true, httpOnly: true, session: true },
      { domain: '.bilibili.com', path: '/', name: 'bili_jct', value: 'csrf-token', secure: true, session: true },
      { domain: 'api.bilibili.com', hostOnly: true, path: '/', name: 'SESSDATA', value: 'nav-sess-A', secure: true, httpOnly: true, session: true },
    ])
    expect((await cookies.status()).bilibili).toMatchObject({
      loggedIn: true,
      canSend: false,
      missingCredentialFields: ['SESSDATA'],
    })

    // >32KB accessory cookies must not cause false missing bili_jct.
    const accessory: BrowserCookie[] = Array.from({ length: 16 }, (_, index) => ({
      domain: '.bilibili.com',
      path: '/',
      name: `accessory_${index}`,
      value: 'v'.repeat(2500),
      secure: true,
      session: true,
    }))
    cookies.write('bilibili', [
      ...accessory,
      { domain: '.bilibili.com', path: '/', name: 'DedeUserID', value: '42', secure: true, session: true },
      { domain: '.bilibili.com', path: '/', name: 'SESSDATA', value: 'unified-sess', secure: true, httpOnly: true, session: true },
      { domain: '.bilibili.com', path: '/', name: 'bili_jct', value: 'unified-csrf', secure: true, session: true },
    ])
    expect((await cookies.status()).bilibili).toMatchObject({ loggedIn: true, canSend: true })
  })

  it('enforces Huya cookie scope provenance across official login, legacy records, manual imports and cdnws.api.huya.com sends (H1)', async () => {
    const cookies = store()
    const huyaAuth: BrowserCookie[] = [
      { domain: '.huya.com', path: '/', name: 'udb_uid', value: '54321', secure: true, session: true },
      { domain: '.huya.com', path: '/', name: 'udb_biztoken', value: 'shared-token', secure: true, httpOnly: true, session: true },
      { domain: 'www.huya.com', hostOnly: true, path: '/', name: 'udb_passdata', value: 'www-only-secret', secure: true, session: true },
    ]

    // 1) Official login (verified) exports shared .huya.com cookies to cdnws.api.huya.com while excluding www.huya.com hostOnly cookies.
    cookies.write('huya', huyaAuth, { username: '官方号', uid: '54321' }, 'official', 'verified')
    expect((await cookies.status()).huya).toMatchObject({ loggedIn: true, canSend: true })
    const wsHeader = await cookies.cookieHeader('huya', 'https://cdnws.api.huya.com/')
    expect(wsHeader).toContain('udb_uid=54321')
    expect(wsHeader).toContain('udb_biztoken=shared-token')
    expect(wsHeader).not.toContain('www-only-secret')

    // attachIdentity must preserve cookieScope when completing an avatar.
    const avatar = 'data:image/png;base64,iVBORw0KGgo='
    expect(await cookies.attachIdentity('huya', async () => ({ username: '官方号', uid: '54321', avatar }))).toBe(true)
    expect(await cookies.cookieHeader('huya', 'https://cdnws.api.huya.com/')).toContain('udb_biztoken=shared-token')

    // 2) Legacy official login (without # Fy1Sync-Cookie-Scope) stays sendable.
    cookies.write('huya', huyaAuth, { username: '旧官方号', uid: '54321' }, 'official')
    expect((await cookies.status()).huya).toMatchObject({ loggedIn: true, canSend: true })
    expect(await cookies.cookieHeader('huya', 'https://cdnws.api.huya.com/')).toContain('udb_biztoken=shared-token')

    // 3) Legacy browser-import (without # Fy1Sync-Cookie-Scope) or explicit unverified scope fails closed for cdnws.api.huya.com,
    // while keeping login/playback cookies usable on l.huya.com and www.huya.com.
    for (const scope of [undefined, 'unverified'] as const) {
      cookies.write('huya', huyaAuth, { username: '导入号', uid: '54321' }, 'browser-import', scope)
      expect((await cookies.status()).huya).toMatchObject({
        loggedIn: true,
        canSend: false,
        missingCredentialFields: ['cookie_scope'],
      })
      expect(await cookies.cookieHeader('huya', 'https://cdnws.api.huya.com/')).toBe('')
      expect(await cookies.cookieHeader('huya', 'https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin')).toContain('udb_biztoken=shared-token')
      expect(await cookies.cookieHeader('huya', 'https://www.huya.com/')).toContain('www-only-secret')
    }

    // 4) Verified browser-import (e.g. browser DB / Netscape / explicit JSON) is sendable on cdnws.api.huya.com.
    cookies.write('huya', huyaAuth, { username: '校验导入号', uid: '54321' }, 'browser-import', 'verified')
    expect((await cookies.status()).huya).toMatchObject({ loggedIn: true, canSend: true })
    expect(await cookies.cookieHeader('huya', 'https://cdnws.api.huya.com/')).toContain('udb_biztoken=shared-token')

    // 5) Corrupt # Fy1Sync-Cookie-Scope metadata fails closed.
    const file = path.join(root, LOGIN_COOKIES_DIR, 'huya.txt')
    const raw = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, raw.replace('# Fy1Sync-Cookie-Scope\tverified', '# Fy1Sync-Cookie-Scope\tforged'))
    await expect(cookies.cookieHeader('huya', 'https://cdnws.api.huya.com/')).rejects.toThrow('账号数据读写失败')
  })

  it('flows manual Header / guessed JSON / Netscape / strict JSON through BrowserLoginImport -> LoginManager -> CookieStore -> HuyaMessageSender (H1)', async () => {
    const { BrowserLoginImport } = await import('./browserLoginImport')
    const { LoginManager } = await import('./login')
    const { HuyaMessageSender } = await import('../plugins/platform-huya/src/backend/danmakuSender')
    const { PluginAuthBridge } = await import('./plugins/authBridge')
    const { PluginNetworkBridge } = await import('./plugins/networkBridge')
    const { resolveConfig } = await import('../server/config')
    const roomHtml = (await import('../server/huya/fixtures/huya-send-fixtures.json')).default.htmlRooms.normal

    const loginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-h1-flow-'))
    const manager = new LoginManager(loginRoot, { now: () => now })
    const authBridge = new PluginAuthBridge({ logins: manager })
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('checkLogin')) return Response.json({ isLogined: true, uid: '54321', userNick: '虎牙测试号' })
      if (url === 'https://www.huya.com/660000') return new Response(roomHtml)
      throw new Error(`Unexpected ${url}`)
    })
    const networkBridge = new PluginNetworkBridge({
      proxy: resolveConfig({}).proxy,
      authBridge,
      fetchImpl,
      resolve: async () => ['93.184.216.34'],
    })
    try {
      const importer = new BrowserLoginImport({
        supported: true,
        read: async () => ({ cookies: [], skipped: 0 }),
        verify: async () => ({ uid: '54321', username: '虎牙测试号' }),
        write: async (platform, imported, identity, _target, signal, options) => {
          const result = await manager.importCookies(platform, imported, identity, signal, options?.douyinSigning, options?.cookieScope)
          return result.signingReady === undefined ? {} : { signingReady: result.signingReady }
        },
      })
      const createSocket = vi.fn(() => { throw new Error('must not open send socket for unverified scope') })
      const sender = new HuyaMessageSender({
        net: {
          request: req => networkBridge.request('test-h1:1', 1, req),
          openSocket: createSocket as never,
        },
        auth: {
          getStatus: platform => authBridge.getStatus(platform),
          getCookieHeader: (platform, url, options) => authBridge.getCookieHeader(platform, url, options),
          getPlatformCredentials: <T = unknown>(platform: string, scope?: string) =>
            authBridge.getPlatformCredentials(platform, scope) as Promise<T | null>,
        },
      })

      // A) Bare HTTP Cookie header -> unverified -> state.canSend=false, send refuses before WS, helpful import message.
      const headerPreview = await importer.previewManual({
        requestId: 'a'.repeat(32),
        platform: 'huya',
        rawText: 'Cookie: udb_uid=54321; udb_biztoken=hdr-tok; udb_passdata=www-only-hdr',
      })
      const headerApply = await importer.apply({ previewId: headerPreview.id, accountIds: [headerPreview.account.id] })
      expect(headerApply.outcomes[0]).toMatchObject({ imported: true, message: expect.stringContaining('域名作用域') })
      expect((await manager.loginStatus()).huya).toMatchObject({ loggedIn: true, canSend: false, missingCredentialFields: ['cookie_scope'] })
      // Reload from disk with a fresh CookieStore to prove persistence.
      expect(await new CookieStore(loginRoot, { now: () => now }).cookieHeader('huya', 'https://cdnws.api.huya.com/')).toBe('')
      const headerState = await sender.state(undefined, true)
      expect(headerState).toMatchObject({ loggedIn: true, canSend: false, detail: { code: 'huya-send-cookie-unavailable' } })
      expect(await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: headerState.accountEpoch, text: '测试' })).toMatchObject({
        status: 'waiting-user',
        nextAllowedAt: null,
        detail: { code: 'huya-send-cookie-unavailable' },
      })
      expect(createSocket).not.toHaveBeenCalled()

      // B) JSON with bare root domain "huya.com" and missing hostOnly -> inferred -> unverified -> refused on cdnws.
      const guessedJsonPreview = await importer.previewManual({
        requestId: 'b'.repeat(32),
        platform: 'huya',
        rawText: JSON.stringify([
          { domain: 'huya.com', name: 'udb_uid', value: '54321', path: '/', secure: true },
          { domain: 'huya.com', name: 'udb_biztoken', value: 'json-guess-tok', path: '/', secure: true },
        ]),
      })
      await importer.apply({ previewId: guessedJsonPreview.id, accountIds: [guessedJsonPreview.account.id] })
      expect(await manager.cookieHeader('huya', 'https://cdnws.api.huya.com/')).toBe('')
      expect(await sender.state(undefined, true)).toMatchObject({ loggedIn: true, canSend: false })

      // C) Strict JSON with explicit ".huya.com" + www.huya.com hostOnly cookie -> verified -> cdnws gets ONLY .huya.com cookies!
      const strictJsonPreview = await importer.previewManual({
        requestId: 'c'.repeat(32),
        platform: 'huya',
        rawText: JSON.stringify([
          { domain: '.huya.com', hostOnly: false, name: 'udb_uid', value: '54321', path: '/', secure: true },
          { domain: '.huya.com', hostOnly: false, name: 'udb_biztoken', value: 'strict-json-tok', path: '/', secure: true },
          { domain: 'www.huya.com', hostOnly: true, name: 'udb_passdata', value: 'www-only-json', path: '/', secure: true },
        ]),
      })
      const strictApply = await importer.apply({ previewId: strictJsonPreview.id, accountIds: [strictJsonPreview.account.id] })
      expect(strictApply.outcomes[0]).toMatchObject({ imported: true, message: '已导入账号' })
      const strictWsHeader = await new CookieStore(loginRoot, { now: () => now }).cookieHeader('huya', 'https://cdnws.api.huya.com/')
      expect(strictWsHeader).toContain('udb_biztoken=strict-json-tok')
      expect(strictWsHeader).not.toContain('www-only-json')
      expect(await sender.state(undefined, true)).toMatchObject({ loggedIn: true, canSend: true, uid: '54321' })

      // D) Netscape cookies.txt -> verified -> sendable while excluding hostOnly www.huya.com cookies.
      const netscapePreview = await importer.previewManual({
        requestId: 'd'.repeat(32),
        platform: 'huya',
        rawText: [
          '# Netscape HTTP Cookie File',
          '.huya.com\tTRUE\t/\tTRUE\t0\tudb_uid\t54321',
          '#HttpOnly_.huya.com\tTRUE\t/\tTRUE\t0\tudb_biztoken\tnetscape-tok',
          'www.huya.com\tFALSE\t/\tTRUE\t0\tudb_passdata\twww-only-ns',
        ].join('\n'),
      })
      await importer.apply({ previewId: netscapePreview.id, accountIds: [netscapePreview.account.id] })
      const nsWsHeader = await manager.cookieHeader('huya', 'https://cdnws.api.huya.com/')
      expect(nsWsHeader).toContain('udb_biztoken=netscape-tok')
      expect(nsWsHeader).not.toContain('www-only-ns')
      expect(await sender.state(undefined, true)).toMatchObject({ loggedIn: true, canSend: true, uid: '54321' })

      sender.dispose()
      importer.dispose()
    } finally {
      networkBridge.dispose()
      authBridge.dispose()
      manager.dispose()
      fs.rmSync(loginRoot, { recursive: true, force: true })
    }
  })

  it('reads atomic Huya send credentials with exact scope gate, selected-cookie expiry, separate credentialRevision, and neutral unverified summary', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-huya-cred-snap-'))
    const nowSec = 2_000_000_000
    try {
      const store = new CookieStore(dir, { now: () => nowSec })
      const rev0 = store.credentialRevision('huya')
      // Unverified scope with finite expiry: checkLogin works, send scope refused, legacy unverified nickname projected as neutral '虎牙账号'.
      store.write('huya', [
        { domain: '.huya.com', hostOnly: false, name: 'udb_uid', value: '54321', path: '/', secure: true, expirationDate: nowSec + 7200 },
        { domain: '.huya.com', hostOnly: false, name: 'udb_biztoken', value: 'tok-unverified', path: '/', secure: true, expirationDate: nowSec + 3600 },
      ], { username: 'hy_private_login', uid: '54321' }, 'browser-import', 'unverified')
      const rev1 = store.credentialRevision('huya')
      expect(rev1).toBe(rev0 + 1)

      const unverifiedSnap = await store.readHuyaSendCredentials()
      expect(unverifiedSnap).toMatchObject({
        hasCheckAuth: true,
        hasSendAuth: false,
        scopeTrusted: false,
        cookieUid: '54321',
        expiresAtMs: (nowSec + 3600) * 1000,
        credentialRevision: rev1,
      })
      expect(unverifiedSnap.sendHeader).toBe('')
      expect((await store.status()).huya).toMatchObject({
        loggedIn: true,
        canSend: false,
        nickname: '虎牙账号',
        missingCredentialFields: ['cookie_scope'],
      })

      // Verified session cookies -> hasSendAuth true, expiresAtMs null.
      store.write('huya', [
        { domain: '.huya.com', hostOnly: false, name: 'udb_uid', value: '54321', path: '/', secure: true, session: true },
        { domain: '.huya.com', hostOnly: false, name: 'udb_biztoken', value: 'tok-verified', path: '/', secure: true, session: true },
        { domain: 'www.huya.com', hostOnly: true, name: 'udb_passdata', value: 'www-only', path: '/', secure: true, expirationDate: nowSec + 100 },
      ], { username: 'hy_legacy_id' }, 'browser-import', 'verified')
      const rev2 = store.credentialRevision('huya')
      expect(rev2).toBe(rev1 + 1)
      const verifiedSnap = await store.readHuyaSendCredentials()
      expect(verifiedSnap).toMatchObject({
        hasCheckAuth: true,
        hasSendAuth: true,
        scopeTrusted: true,
        cookieUid: '54321',
        expiresAtMs: null,
        credentialRevision: rev2,
      })
      expect(verifiedSnap.sendHeader).toContain('udb_biztoken=tok-verified')
      expect(verifiedSnap.sendHeader).not.toContain('www-only')
      // Legacy unverified nickname still masked as '虎牙账号'.
      expect((await store.status()).huya.nickname).toBe('虎牙账号')

      // Metadata-only updateVerifiedHuyaNickname MUST NOT bump credentialRevision.
      expect(await store.updateVerifiedHuyaNickname('54321', '真实虎牙名', rev2)).toBe(true)
      expect(store.credentialRevision('huya')).toBe(rev2)
      expect((await store.status()).huya.nickname).toBe('真实虎牙名')

      // Concurrent metadata-only file rewrite during readHuyaSendCredentials retries cleanly instead of throwing storage failure.
      const originalRead = (store as unknown as { read: (p: 'huya') => Promise<unknown> }).read.bind(store)
      let injectedMetaWrite = false
      vi.spyOn(store as unknown as { read: (p: 'huya') => Promise<unknown> }, 'read').mockImplementation(async (platform) => {
        const result = await originalRead(platform)
        if (!injectedMetaWrite && platform === 'huya') {
          injectedMetaWrite = true
          // Simulate concurrent metadata-only write bumping fileRevision while credentialRevision stays rev2.
          await store.updateVerifiedHuyaNickname('54321', '并发更新昵称', rev2)
        }
        return result
      })
      const retriedSnap = await store.readHuyaSendCredentials()
      expect(retriedSnap).toMatchObject({
        hasCheckAuth: true,
        hasSendAuth: true,
        credentialRevision: rev2,
        savedIdentity: { username: '并发更新昵称', nicknameVerified: true },
      })

      // Logout bumps credentialRevision and clears credentials.
      store.logout('huya')
      expect(store.credentialRevision('huya')).toBe(rev2 + 1)
      expect((await store.readHuyaSendCredentials()).hasCheckAuth).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('guards persisted YouTube LOGIN_INFO against unauthorized auth loss while keeping credentialRevision stable on freshness rotations', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'stable-login-info', httpOnly: true }),
      cookie({ name: 'SAPISID', value: 'stable-sapisid', httpOnly: false }),
      cookie({ name: '__Secure-1PSIDTS', value: 'ts-v1', httpOnly: true }),
    ], undefined, 'official')
    const revAfterLogin = manager.credentialRevision('youtube')

    // 1. setAllowAuthLoss(false) refuses to commit an auth-less temp file even if yt-dlp strips LOGIN_INFO.
    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      controls?.setAllowAuthLoss?.(false)
      expect(file).toBeTruthy()
      fs.writeFileSync(file!, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tabc\n', 'utf8')
      const outcome = controls?.sync()
      expect(outcome).toEqual({ hadAuth: true, hasAuth: true })
    })
    expect((await manager.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
    expect(manager.credentialRevision('youtube')).toBe(revAfterLogin)

    // 2. When auth stays intact, freshness cookie updates persist WITHOUT bumping credentialRevision.
    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      controls?.setAllowAuthLoss?.(false)
      const currentText = fs.readFileSync(file!, 'utf8')
      fs.writeFileSync(file!, currentText.replace('ts-v1', 'ts-v2'), 'utf8')
    })
    expect(manager.credentialRevision('youtube')).toBe(revAfterLogin)
    const afterFreshnessSync = await manager.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))
    expect(afterFreshnessSync).toContain('ts-v2')
    expect(afterFreshnessSync).toContain('stable-login-info')

    // 3. beforeMaterialize rotates and persists inside the same queue turn before temp cookies.txt is written.
    const materialized = await manager.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''), () => true, undefined, async ({ cookies: current, loginSource }) => {
      expect(loginSource).toBe('official')
      return current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-v3-rotated' } : item)
    })
    expect(materialized).toContain('ts-v3-rotated')
    expect(manager.credentialRevision('youtube')).toBe(revAfterLogin)

    // 3b. beforeMaterialize tolerates transient rename EBUSY without aborting extraction.
    const originalRename = fs.renameSync
    let busyCount = 0
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(newPath).endsWith('youtube.txt') && busyCount < 10) {
        busyCount++
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      }
      return originalRename(oldPath, newPath)
    })
    try {
      const stillMaterialized = await manager.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''), () => true, undefined, async ({ cookies: current }) =>
        current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-v3-busy' } : item))
      expect(stillMaterialized).toContain('stable-login-info')
      expect(manager.credentialRevision('youtube')).toBe(revAfterLogin)
    } finally {
      renameSpy.mockRestore()
    }

    // 4. rotateYoutubeCookies skips when queue is busy and rotates when idle without bumping credentialRevision.
    let releaseHolder!: () => void
    let holderEntered!: () => void
    const entered = new Promise<void>(resolve => { holderEntered = resolve })
    const held = manager.withTemporaryCookies('youtube', async () => {
      holderEntered()
      await new Promise<void>(resolve => { releaseHolder = resolve })
    })
    await entered
    const skippedRotate = vi.fn(async () => null)
    expect(await manager.rotateYoutubeCookies(skippedRotate, { skipIfBusy: true })).toBe('skipped')
    expect(skippedRotate).not.toHaveBeenCalled()
    releaseHolder()
    await held

    expect(await manager.rotateYoutubeCookies(async ({ cookies: current, loginSource }) => {
      expect(loginSource).toBe('official')
      return current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-v4-bg' } : item)
    }, { skipIfBusy: true })).toBe('rotated')
    expect(manager.credentialRevision('youtube')).toBe(revAfterLogin)
    expect(await manager.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))).toContain('ts-v4-bg')

    // 4b. status() retries cleanly when a metadata-only rotation interleaves with its read,
    // without failing or breaking Acquisition's auth snapshot, while still failing on a real write/logout.
    const realOpen = fs.promises.open
    const releasePaused = pauseOpen()
    const statusReading = manager.status()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await manager.rotateYoutubeCookies(async ({ cookies: current }) =>
      current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-v5-interleaved' } : item),
    )).toBe('rotated')
    releasePaused()
    expect((await statusReading).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
    expect(manager.credentialRevision('youtube')).toBe(revAfterLogin)
    vi.restoreAllMocks()

    // Real credential replacement racing with status() still throws immediately.
    const releasePausedReal = pauseOpen()
    const statusRacingReal = manager.status()
    await new Promise<void>(resolve => setImmediate(resolve))
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'stable-login-info', httpOnly: true }),
      cookie({ name: 'SAPISID', value: 'stable-sapisid', httpOnly: false }),
      cookie({ name: '__Secure-1PSIDTS', value: 'ts-v5-real-write', httpOnly: true }),
    ], undefined, 'official')
    releasePausedReal()
    await expect(statusRacingReal).rejects.toThrow('账号数据读写失败')
    const revAfterRealWrite = manager.credentialRevision('youtube')
    expect(revAfterRealWrite).toBe(revAfterLogin + 1)
    vi.restoreAllMocks()

    // 4c. beforeMaterialize uses the committed snapshot directly (no follow-up disk read required) so transient post-commit open locks can never feed stale pre-rotation tokens to yt-dlp.
    let blockNextOpen = false
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (blockNextOpen) {
        blockNextOpen = false
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      }
      return realOpen(...args)
    })
    try {
      const committedMaterialized = await manager.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''), () => true, undefined, async ({ cookies: current }) => {
        blockNextOpen = true
        return current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-v6-committed-direct' } : item)
      })
      expect(committedMaterialized).toContain('ts-v6-committed-direct')
      expect(committedMaterialized).not.toContain('ts-v5-real-write')
    } finally {
      openSpy.mockRestore()
    }

    // 4d. Concurrent logout/re-login in the microtask between beforeMaterialize commit and await resumption
    // MUST abort extraction rather than pairing the pre-logout snapshot with the newer revision.
    const realRenameForRace = fs.renameSync
    let triggeredPostCommitLogout = false
    const raceRenameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      realRenameForRace(oldPath, newPath)
      if (!triggeredPostCommitLogout && String(newPath).endsWith('youtube.txt')) {
        triggeredPostCommitLogout = true
        queueMicrotask(() => {
          manager.logout('youtube')
        })
      }
    })
    const callbackAfterRace = vi.fn(async () => 'should-not-run')
    try {
      await expect(manager.withTemporaryCookies('youtube', callbackAfterRace, () => true, undefined, async ({ cookies: current }) =>
        current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-v7-raced' } : item),
      )).rejects.toThrow('账号数据读写失败')
      expect(triggeredPostCommitLogout).toBe(true)
      expect(callbackAfterRace).not.toHaveBeenCalled()
      expect((await manager.status()).youtube.loggedIn).toBe(false)
    } finally {
      raceRenameSpy.mockRestore()
    }

    // Re-seed YouTube auth before testing explicit invalidate().
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'stable-login-info', httpOnly: true }),
      cookie({ name: 'SAPISID', value: 'stable-sapisid', httpOnly: false }),
    ], undefined, 'official')
    const revBeforeInvalidate = manager.credentialRevision('youtube')

    // 5. Explicit invalidate() authorizes auth loss and bumps credentialRevision.
    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      controls?.setAllowAuthLoss?.(false)
      fs.writeFileSync(file!, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tabc\n', 'utf8')
      controls?.invalidate()
    })
    expect((await manager.status()).youtube.loggedIn).toBe(false)
    expect(manager.credentialRevision('youtube')).toBe(revBeforeInvalidate + 1)
  })

  it('detects Chromium DBSC short-lived YouTube bound session cookies without flagging standard long-lived cookies', () => {
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.youtube.com', name: '__Secure-1PSIDRTS', expirationDate: now + 600 }),
    ], now)).toBe(true)
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.google.com', name: '__Secure-3PSIDRTS', expirationDate: now + 3600 }),
    ], now)).toBe(true)
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.youtube.com', name: '__Secure-1PSIDTS', expirationDate: now + 600 }),
    ], now)).toBe(true)
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.youtube.com', name: '__Secure-3PSIDTS', expirationDate: now + 1800 }),
    ], now)).toBe(true)

    // Standard 180-day PSIDTS, session cookies, expired cookies, or non-YouTube domains must NOT trigger.
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.youtube.com', name: '__Secure-1PSIDTS', expirationDate: now + 180 * 86400 }),
      cookie({ domain: '.youtube.com', name: '__Secure-3PSIDTS', expirationDate: now + 180 * 86400 }),
      cookie({ domain: '.youtube.com', name: 'LOGIN_INFO', expirationDate: now + 365 * 86400 }),
    ], now)).toBe(false)
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.youtube.com', name: '__Secure-1PSIDRTS', session: true, expirationDate: undefined }),
      cookie({ domain: '.youtube.com', name: '__Secure-1PSIDTS', expirationDate: 0 }),
    ], now)).toBe(false)
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.youtube.com', name: '__Secure-1PSIDRTS', expirationDate: now - 10 }),
    ], now)).toBe(false)
    expect(detectYoutubeBoundSession([
      cookie({ domain: '.example.com', name: '__Secure-1PSIDRTS', expirationDate: now + 600 }),
    ], now)).toBe(false)
  })

  it('persists, preserves across rotation/identity attachment, clears on auth loss, and validates youtubeKeepalive metadata', async () => {
    const manager = store()
    const baseCookies = [
      cookie({ name: 'LOGIN_INFO', value: 'stable-login', httpOnly: true, expirationDate: now + 86400 }),
      cookie({ name: 'SAPISID', value: 'stable-sapisid', httpOnly: false, expirationDate: now + 86400 }),
      cookie({ name: '__Secure-1PSIDTS', value: 'ts-initial', httpOnly: true, expirationDate: now + 86400 }),
    ]

    // Manual YouTube import with keepalive persists metadata and exposes youtubeKeepalive: true.
    manager.write('youtube', baseCookies, { username: '孤立频道', uid: 'uc-1' }, 'browser-import', 'verified', true)
    expect((await manager.status()).youtube).toMatchObject({
      loggedIn: true,
      loginSource: 'browser-import',
      youtubeKeepalive: true,
      nickname: '孤立频道',
    })

    // Non-YouTube platforms ignore youtubeKeepalive.
    manager.write('bilibili', [
      cookie({ domain: '.bilibili.com', name: 'SESSDATA', value: 'bili-secret' }),
      cookie({ domain: '.bilibili.com', name: 'DedeUserID', value: '12345' }),
    ], undefined, 'browser-import', 'verified', true)
    expect((await manager.status()).bilibili.youtubeKeepalive).toBeUndefined()

    // attachIdentityDetailed preserves youtubeKeepalive.
    const attachResult = await manager.attachIdentityDetailed('youtube', async () => ({
      username: '更新频道',
      uid: 'uc-1',
      avatar: 'data:image/png;base64,iVBORw0KGgo=',
    }))
    expect(attachResult.updated).toBe(true)
    expect((await manager.status()).youtube).toMatchObject({
      loggedIn: true,
      loginSource: 'browser-import',
      youtubeKeepalive: true,
      nickname: '更新频道',
    })

    // rotateYoutubeCookies receives keepalive: true and preserves the flag after committing rotated tokens.
    let hookKeepalive: boolean | undefined
    const rotated = await manager.rotateYoutubeCookies(async ({ cookies: current, loginSource, keepalive }) => {
      expect(loginSource).toBe('browser-import')
      hookKeepalive = keepalive
      return current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-rotated' } : item)
    })
    expect(rotated).toBe('rotated')
    expect(hookKeepalive).toBe(true)
    expect((await manager.status()).youtube).toMatchObject({
      loggedIn: true,
      loginSource: 'browser-import',
      youtubeKeepalive: true,
    })

    // withTemporaryCookies passes keepalive: true to beforeMaterialize and preserves it across sync.
    let preExtractKeepalive: boolean | undefined
    await manager.withTemporaryCookies('youtube', async file => {
      const content = fs.readFileSync(file!, 'utf8')
      expect(content).toContain('ts-rotated-2')
      return 'ok'
    }, () => true, undefined, async ({ cookies: current, keepalive }) => {
      preExtractKeepalive = keepalive
      return current.map(item => item.name === '__Secure-1PSIDTS' ? { ...item, value: 'ts-rotated-2' } : item)
    })
    expect(preExtractKeepalive).toBe(true)
    expect((await manager.status()).youtube.youtubeKeepalive).toBe(true)

    // Invalidating auth clears youtubeKeepalive.
    await manager.withTemporaryCookies('youtube', async (file, controls) => {
      fs.writeFileSync(file!, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tabc\n', 'utf8')
      controls?.invalidate()
    })
    expect((await manager.status()).youtube).toMatchObject({ loggedIn: false })
    expect((await manager.status()).youtube.youtubeKeepalive).toBeUndefined()

    // Malformed # Fy1Sync-Youtube-Keepalive header fails closed.
    const filePath = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    fs.writeFileSync(filePath, '# Netscape HTTP Cookie File\n# Fy1Sync-Youtube-Keepalive\t2\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tx\n', 'utf8')
    await expect(manager.status()).rejects.toThrow('账号数据读写失败，未返回任何 cookie 数据')
  })

  it('allows Douyin cookieHeader strictly on /webcast/web/feed/follow/ and rejects other webcast paths', async () => {
    const manager = store()
    manager.write('douyin', [
      cookie({ domain: '.douyin.com', name: 'sessionid', value: 'dy-sess-ok' }),
      cookie({ domain: '.douyin.com', name: 'ttwid', value: 'dy-ttwid' }),
    ])
    const allowed = await manager.cookieHeader('douyin', 'https://live.douyin.com/webcast/web/feed/follow/?aid=6383')
    expect(allowed).toContain('sessionid=dy-sess-ok')
    await expect(manager.cookieHeader('douyin', 'https://live.douyin.com/webcast/web/feed/other/'))
      .rejects.toThrow('账号数据读写失败')
  })

  it('serializes withYoutubeReadOnlyCookies on the YouTube queue, reports pending waiters, supports abort, and never writes disk', async () => {
    const manager = store()
    manager.write('youtube', [
      cookie({ name: 'LOGIN_INFO', value: 'ro-login', httpOnly: true, expirationDate: now + 600 }),
      cookie({ name: 'SAPISID', value: 'ro-sapisid', expirationDate: now + 600 }),
    ], undefined, 'official')
    const filePath = path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt')
    const beforeDisk = fs.readFileSync(filePath, 'utf8')

    let releaseReadOnly!: () => void
    const hold = new Promise<void>(resolve => { releaseReadOnly = resolve })
    const events: string[] = []
    let sawWaiterBefore = false
    let sawWaiterAfter = false

    const readOnly = manager.withYoutubeReadOnlyCookies(async (cookies, controls) => {
      events.push('ro:start')
      sawWaiterBefore = controls.hasPendingWaiters()
      // Mutating the in-memory copy must never affect disk.
      cookies.splice(0, cookies.length)
      await hold
      sawWaiterAfter = controls.hasPendingWaiters()
      events.push('ro:end')
      return 'done'
    })
    await vi.waitFor(() => expect(events).toEqual(['ro:start']))
    expect(sawWaiterBefore).toBe(false)

    // Queue a playback temporary cookie consumer AND an aborted read-only waiter behind it.
    const abortCtrl = new AbortController()
    const abortedWaiter = manager.withYoutubeReadOnlyCookies(async () => 'never', () => true, abortCtrl.signal)
    const abortedExpect = expect(abortedWaiter).rejects.toMatchObject({ name: 'AbortError' })
    abortCtrl.abort()
    await abortedExpect

    const playback = manager.withTemporaryCookies('youtube', async file => {
      events.push('playback:start')
      expect(fs.readFileSync(file!, 'utf8')).toContain('ro-login')
      return 'played'
    })
    // Yield a microtask so playback increments youtubeCookieQueueDepth.
    await Promise.resolve()
    releaseReadOnly()

    expect(await Promise.all([readOnly, playback])).toEqual(['done', 'played'])
    expect(sawWaiterAfter).toBe(true)
    expect(events).toEqual(['ro:start', 'ro:end', 'playback:start'])
    expect(fs.readFileSync(filePath, 'utf8')).toBe(beforeDisk)
  })
})
