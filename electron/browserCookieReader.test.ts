import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createCipheriv, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserCookieReader } from './browserCookieReader'
import { BrowserImportError } from './browserImportError'
import type { DiscoveredBrowserProfile } from './browserProfiles'

const roots: string[] = []
const databases: DatabaseSync[] = []
afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  for (const root of roots.splice(0)) { if (path.dirname(root) !== path.resolve(os.tmpdir())) throw new Error('Unsafe fixture'); await fs.rm(root, { recursive: true, force: true }) }
})
describe('Firefox browser Cookie reader', () => {
  it('reads live WAL rows, converts millisecond expiry, and excludes expired, isolated and unrelated cookies', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'firefox-reader-')); roots.push(directory)
    const file = path.join(directory, 'cookies.sqlite')
    const database = new DatabaseSync(file); databases.push(database)
    database.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=17; CREATE TABLE moz_cookies(host TEXT,name TEXT,value TEXT,path TEXT,expiry INTEGER,isSecure INTEGER,isHttpOnly INTEGER,sameSite INTEGER,originAttributes TEXT)')
    const insert = database.prepare('INSERT INTO moz_cookies VALUES(?,?,?,?,?,?,?,?,?)')
    const expiry = BigInt(Math.floor(Date.now() / 1000) + 3600) * 1000n
    insert.run('.bilibili.com', 'SESSDATA', 'synthetic-session', '/', expiry, 1, 1, 1, '')
    insert.run('.bilibili.com', 'DedeUserID', '42', '/', expiry, 1, 0, 1, '')
    insert.run('.bilibili.com', 'container', 'synthetic', '/', expiry, 1, 0, 0, '^userContextId=1')
    insert.run('.bilibili.com', 'expired', 'synthetic', '/', 1n, 1, 0, 0, '')
    insert.run('.bilibili.com', 'non_ascii', '中文值', '/', expiry, 1, 0, 0, '')
    insert.run('.notbilibili.com', 'SESSDATA', 'unrelated', '/', expiry, 1, 0, 0, '')
    const profile: DiscoveredBrowserProfile = { id: 'f'.repeat(32), browser: 'firefox', browserName: 'Firefox', name: 'test', isDefault: true, directory, database: file }
    const result = await browserCookieReader({ executable: 'not-used' })(profile, ['bilibili'], new AbortController().signal)
    expect(result.cookies).toHaveLength(2)
    expect(result.skipped).toBe(3)
    expect(result.cookies[0]).toMatchObject({ name: 'SESSDATA', httpOnly: true, secure: true,
      expirationDate: Number(expiry / 1000n), sameSite: 'lax', hostOnly: false })
    insert.run('.bilibili.com', 'LIVE', 'new-cookie', '/', expiry, 1, 0, 0, '')
    expect((await browserCookieReader({ executable: 'not-used' })(profile, ['bilibili'], new AbortController().signal)).cookies).toHaveLength(3)
    expect(database.prepare('SELECT COUNT(*) AS n FROM moz_cookies').get()?.n).toBe(7)
    insert.run('.twitch.tv', 'auth-token', '0123456789abcdefghijklmnopqrst', '/', expiry, 1, 0, 1, '')
    insert.run('.twitch.com', 'auth-token', 'wrong-tld-must-not-match000000', '/', expiry, 1, 0, 1, '')
    const twitchRead = await browserCookieReader({ executable: 'not-used' })(profile, ['twitch'], new AbortController().signal)
    expect(twitchRead.cookies).toEqual([expect.objectContaining({ domain: '.twitch.tv', name: 'auth-token' })])
  })
  it('rejects cancelled reads before opening a browser database', async () => {
    const controller = new AbortController(); controller.abort()
    await expect(browserCookieReader({ executable: 'unused' })({} as DiscoveredBrowserProfile, ['youtube'], controller.signal))
      .rejects.toMatchObject({ code: 'browser-import-cancelled' })
  })
})

describe('Chromium browser Cookie reader isolation and error classification', () => {
  function encryptV10(key: Buffer, value: string): Buffer {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ciphertext, cipher.getAuthTag()])
  }

  async function chromiumFixture() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chromium-reader-')); roots.push(directory)
    const dbFile = path.join(directory, 'Cookies')
    const localState = path.join(directory, 'Local State')
    await fs.writeFile(localState, JSON.stringify({
      os_crypt: { encrypted_key: 'legacy-b64', app_bound_encrypted_key: 'app-bound-b64' },
    }), 'utf8')
    const database = new DatabaseSync(dbFile); databases.push(database)
    database.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta VALUES('version', '22');
      CREATE TABLE cookies(
        host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
        expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, top_frame_site_key TEXT
      );
    `)
    const insert = database.prepare('INSERT INTO cookies VALUES(?,?,?,?,?,?,?,?,?,?)')
    const futureChromeUtc = (BigInt(Math.floor(Date.now() / 1000) + 3600) + 11644473600n) * 1000000n
    const expiredChromeUtc = (BigInt(1_000_000) + 11644473600n) * 1000000n
    const profile: DiscoveredBrowserProfile = {
      id: 'c'.repeat(32), browser: 'chrome', browserName: 'Google Chrome', name: 'Default', isDefault: true,
      directory, database: dbFile, localState,
    }
    return { database, insert, futureChromeUtc, expiredChromeUtc, profile }
  }

  it('skips expired and partitioned v20 rows before requesting app-bound elevation', async () => {
    const { insert, futureChromeUtc, expiredChromeUtc, profile } = await chromiumFixture()
    const legacyKey = randomBytes(32)
    insert.run('.bilibili.com', 'SESSDATA', '', encryptV10(legacyKey, 'v10-session'), '/', futureChromeUtc, 1, 1, 1, '')
    insert.run('.bilibili.com', 'DedeUserID', '', encryptV10(legacyKey, '42'), '/', futureChromeUtc, 1, 0, 1, '')
    // Expired and partitioned v20 rows must not trigger app-bound key elevation.
    insert.run('.bilibili.com', 'STALE', '', Buffer.concat([Buffer.from('v20'), randomBytes(32)]), '/', expiredChromeUtc, 1, 1, 1, '')
    insert.run('.bilibili.com', 'THIRD_PARTY', '', Buffer.concat([Buffer.from('v20'), randomBytes(32)]), '/', futureChromeUtc, 1, 1, 1, 'https://other.test')
    insert.run('.notbilibili.com', 'LOOKALIKE', '', Buffer.concat([Buffer.from('v20'), randomBytes(32)]), '/', futureChromeUtc, 1, 1, 1, '')

    const readKeys = vi.fn(async (_browser, input: { appBoundKey?: string; legacyKey?: string }) => {
      expect(input.appBoundKey).toBeUndefined()
      expect(input.legacyKey).toBe('legacy-b64')
      return { legacy: Buffer.from(legacyKey) }
    })
    const result = await browserCookieReader({ executable: 'unused', readKeys })(profile, ['bilibili'], new AbortController().signal)
    expect(readKeys).toHaveBeenCalledTimes(1)
    expect(result.cookies.map(item => item.name)).toEqual(['SESSDATA', 'DedeUserID'])
    expect(result.decryptionFailedPlatforms).toEqual([])
  })

  it('keeps v10 platforms working when v20 app-bound decryption fails for another platform', async () => {
    const { insert, futureChromeUtc, profile } = await chromiumFixture()
    const legacyKey = randomBytes(32)
    insert.run('.bilibili.com', 'SESSDATA', '', encryptV10(legacyKey, 'bili-v10'), '/', futureChromeUtc, 1, 1, 1, '')
    insert.run('.bilibili.com', 'DedeUserID', '', encryptV10(legacyKey, '42'), '/', futureChromeUtc, 1, 0, 1, '')
    insert.run('.douyu.com', 'acf_auth', '', Buffer.concat([Buffer.from('v20'), randomBytes(32)]), '/', futureChromeUtc, 1, 1, 1, '')

    const readKeys = vi.fn(async (_browser, input: { appBoundKey?: string; legacyKey?: string }) => {
      if (input.legacyKey) return { legacy: Buffer.from(legacyKey) }
      throw new BrowserImportError('browser-import-decryption-failed')
    })
    const result = await browserCookieReader({ executable: 'unused', readKeys })(profile, ['bilibili', 'douyu'], new AbortController().signal)
    expect(readKeys).toHaveBeenCalledTimes(2)
    expect(result.cookies.map(item => item.name)).toEqual(['SESSDATA', 'DedeUserID'])
    expect(result.decryptionFailedPlatforms).toEqual(['douyu'])
  })

  it('reports browser-import-browser-in-use when SQLite raises SQLITE_BUSY after opening the database', async () => {
    const { database, profile } = await chromiumFixture()
    database.exec('BEGIN EXCLUSIVE')
    try {
      await expect(browserCookieReader({ executable: 'unused' })(profile, ['bilibili'], new AbortController().signal))
        .rejects.toMatchObject({ code: 'browser-import-browser-in-use' })
    } finally {
      database.exec('ROLLBACK')
    }
  })
})
