import fs from 'node:fs/promises'
import { cookieDomainAllowed, hasAuthenticationCookies, isStorableBrowserCookie, LOGIN_PLATFORMS, type BrowserCookie, type LoginPlatform } from './cookies'
import type { DiscoveredBrowserProfile } from './browserProfiles'
import { BrowserImportError, importAbort } from './browserImportError'
import { readBrowserKeys, type BrowserKeyMaterial, type CredentialHelperOptions } from './browserCredentialHelper'
import { chromiumCookieValue, chromiumMasterKey } from './browserCookieCrypto'
import { eraseBrowserWebStorage, readBrowserWebStorage, type BrowserOriginStorageEntry } from './browserWebStorage'
import { DOUYIN_SIGNING_IDB, DOUYIN_SIGNING_STORAGE_KEYS } from './douyinSigningCapture'

export interface BrowserCookieRead {
  cookies: BrowserCookie[]
  skipped: number
  decryptionFailedPlatforms?: LoginPlatform[]
  douyinStorage?: BrowserOriginStorageEntry[]
}
export type BrowserCookieReadFunction = (profile: DiscoveredBrowserProfile, platforms: readonly LoginPlatform[], signal: AbortSignal) => Promise<BrowserCookieRead>
export interface BrowserCookieReaderOptions extends CredentialHelperOptions {
  readKeys?: typeof readBrowserKeys
}

function isSqliteLockedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown }
  const errcode = typeof record.errcode === 'number' ? record.errcode & 0xff : -1
  if (errcode === 5 || errcode === 6) return true // SQLITE_BUSY / SQLITE_LOCKED (including extended codes)
  const code = typeof record.code === 'string' ? record.code : ''
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true
  const text = `${typeof record.errstr === 'string' ? record.errstr : ''} ${typeof record.message === 'string' ? record.message : ''}`
  return /database(?: table)? is locked|database schema is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(text)
}

function isHardHelperError(error: unknown): boolean {
  return error instanceof BrowserImportError && (
    error.code === 'browser-import-cancelled'
    || error.code === 'browser-import-uac-cancelled'
    || error.code === 'browser-import-helper-missing'
    || error.code === 'browser-import-helper-invalid'
  )
}

function allowed(host: string, platforms: readonly LoginPlatform[]): boolean {
  const base = host.replace(/^\./, '').toLowerCase()
  return platforms.some(platform => {
    const domains = platform === 'youtube' ? ['youtube.com', 'google.com'] : platform === 'twitch' ? ['twitch.tv'] : [`${platform}.com`]
    return domains.some(domain => base === domain || base.endsWith(`.${domain}`))
  })
}
function time(value: unknown, chromium: boolean, schema: number): number | undefined {
  const integer = typeof value === 'bigint' ? value : typeof value === 'number' ? BigInt(Math.trunc(value)) : 0n
  if (integer === 0n) return undefined
  const seconds = chromium ? integer / 1000000n - 11644473600n : schema >= 16 ? integer / 1000n : integer
  const result = Number(seconds)
  return Number.isSafeInteger(result) && result >= 0 ? result : 1
}
function sameSite(value: unknown): BrowserCookie['sameSite'] {
  const integer = Number(value)
  return integer === 0 ? 'no_restriction' : integer === 1 ? 'lax' : integer === 2 ? 'strict' : 'unspecified'
}

export function browserCookieReader(helper: BrowserCookieReaderOptions): BrowserCookieReadFunction {
  const readKeys = helper.readKeys ?? readBrowserKeys
  return async (profile, platforms, signal) => {
    importAbort(signal)
    let database: import('node:sqlite').DatabaseSync | undefined
    let master: Buffer | undefined
    let material: BrowserKeyMaterial | undefined
    const cookies: BrowserCookie[] = []
    const decryptionFailures = new Set<LoginPlatform>()
    let douyinStorage: BrowserOriginStorageEntry[] | undefined
    let skipped = 0
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const stat = await fs.lstat(profile.database)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024 * 1024) throw new BrowserImportError('browser-import-profile-missing')
      database = new DatabaseSync(profile.database, { readOnly: true })
      database.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000')
      const firefox = profile.browser === 'firefox'
      const schemaRow = firefox ? database.prepare('PRAGMA user_version').get()
        : database.prepare("SELECT value FROM meta WHERE key='version'").get()
      const schema = Number(schemaRow?.[firefox ? 'user_version' : 'value'])
      if (!Number.isInteger(schema) || schema < 0) throw new BrowserImportError('browser-import-decryption-failed')
      const column = firefox ? 'host' : 'host_key'
      const table = firefox ? 'moz_cookies' : 'cookies'
      const bases = platforms.flatMap(platform => platform === 'youtube' ? ['youtube.com', 'google.com'] : platform === 'twitch' ? ['twitch.tv'] : [`${platform}.com`])
      const predicate = bases.map(() => `(${column} IN (?, ?) OR ${column} LIKE ?)`).join(' OR ')
      const statement = database.prepare(`SELECT * FROM ${table} WHERE ${predicate} LIMIT 5001`)
      statement.setReadBigInts(true)
      const rows = statement.all(...bases.flatMap(base => [base, `.${base}`, `%.${base}`]))
      if (rows.length > 5000) throw new BrowserImportError('browser-import-decryption-failed')

      // Pre-filter expired, partitioned, and lookalike-domain rows before scanning encryption versions
      // so stale or unrelated v20 rows never trigger unnecessary elevation.
      const nowSeconds = Date.now() / 1000
      const candidates: Array<{ row: Record<string, unknown>; host: string; expires: number | undefined }> = []
      for (const row of rows) {
        const record = row as Record<string, unknown>
        const host = String(record[column] ?? '')
        if (!allowed(host, platforms)) { skipped++; continue }
        const expires = time(record[firefox ? 'expiry' : 'expires_utc'], !firefox, schema)
        const origin = firefox ? String(record.originAttributes ?? '') : String(record.top_frame_site_key ?? '')
        if (origin || (expires !== undefined && expires <= nowSeconds)) { skipped++; continue }
        candidates.push({ row: record, host, expires })
      }

      if (!firefox && candidates.some(({ row }) => (row.encrypted_value as Uint8Array)?.length)) {
        if (!profile.localState) throw new BrowserImportError('browser-import-profile-missing')
        const stateStat = await fs.lstat(profile.localState)
        if (!stateStat.isFile() || stateStat.isSymbolicLink() || stateStat.size > 8 * 1024 * 1024) throw new BrowserImportError('browser-import-profile-missing')
        const state = JSON.parse(await fs.readFile(profile.localState, 'utf8')) as { os_crypt?: { app_bound_encrypted_key?: unknown; encrypted_key?: unknown } }
        const versions = new Set(
          candidates
            .map(({ row }) => row.encrypted_value as Uint8Array | undefined)
            .filter((value): value is Uint8Array => Boolean(value?.length))
            .map(value => Buffer.from(value).subarray(0, 3).toString('ascii')),
        )
        const browser = profile.browser === 'chrome' ? 'chrome' : 'edge'
        const hasPlaintext = candidates.some(({ row }) => !(row.encrypted_value as Uint8Array)?.length)
        const needsLegacy = versions.has('v10') || versions.has('v11')
        const needsAppBound = versions.has('v20')
        const legacyKey = needsLegacy && typeof state.os_crypt?.encrypted_key === 'string' && state.os_crypt.encrypted_key
          ? state.os_crypt.encrypted_key : undefined
        const appBoundKey = needsAppBound && typeof state.os_crypt?.app_bound_encrypted_key === 'string' && state.os_crypt.app_bound_encrypted_key
          ? state.os_crypt.app_bound_encrypted_key : undefined

        material = {}
        let legacyError: unknown
        let appBoundError: unknown

        // Read unelevated v10/v11 legacy key first so a v20 failure never blocks v10 platforms.
        if (legacyKey) {
          try {
            const legacyMaterial = await readKeys(browser, { legacyKey }, helper, signal)
            material.legacy = legacyMaterial.legacy
          } catch (error) {
            if (isHardHelperError(error)) throw error
            legacyError = error
          }
        }
        if (appBoundKey) {
          try {
            const appBoundMaterial = await readKeys(browser, { appBoundKey }, helper, signal)
            material.content = appBoundMaterial.content
            material.cng = appBoundMaterial.cng
            if (material.content) master = chromiumMasterKey(material.content, material.cng)
          } catch (error) {
            if (isHardHelperError(error)) throw error
            appBoundError = error
          }
        }
        const canDecryptAnything = Boolean(material.legacy || master || hasPlaintext)
        if (!canDecryptAnything) {
          throw (appBoundError ?? legacyError ?? new BrowserImportError('browser-import-decryption-failed'))
        }
      }

      importAbort(signal)
      for (const { row, host, expires } of candidates) {
        let value: string
        try {
          value = !firefox && (row.encrypted_value as Uint8Array)?.length
            ? chromiumCookieValue(Buffer.from(row.encrypted_value as Uint8Array), host, schema, { master, legacy: material?.legacy })
            : String(row.value ?? '')
        } catch {
          for (const platform of platforms) if (cookieDomainAllowed(host, platform)
            && (LOGIN_PLATFORMS[platform].authKeys as readonly string[]).includes(String(row.name))) decryptionFailures.add(platform)
          skipped++; continue
        }
        const name = String(row.name ?? '')
        const cookiePath = String(row.path || '/')
        if (!value || value.length > 32768 || /[^\x21-\x7e]|;/.test(value)
          || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) { skipped++; continue }
        const candidate: BrowserCookie = {
          domain: host, path: cookiePath, name, value,
          hostOnly: !host.startsWith('.'), secure: Boolean(row[firefox ? 'isSecure' : 'is_secure']),
          httpOnly: Boolean(row[firefox ? 'isHttpOnly' : 'is_httponly']),
          session: expires === undefined, ...(expires !== undefined ? { expirationDate: expires } : {}),
          sameSite: sameSite(row[firefox ? 'sameSite' : 'samesite']),
        }
        if (!platforms.some(platform => isStorableBrowserCookie(candidate, platform))) { skipped++; continue }
        cookies.push(candidate)
      }
      importAbort(signal)
      if (platforms.includes('douyin') && hasAuthenticationCookies(cookies, 'douyin')) {
        douyinStorage = await readBrowserWebStorage(profile, {
          hostSuffix: 'douyin.com',
          keys: DOUYIN_SIGNING_STORAGE_KEYS,
          idbDatabase: DOUYIN_SIGNING_IDB.database,
          idbStore: DOUYIN_SIGNING_IDB.store,
        }, signal)
      }
      importAbort(signal)
      return {
        cookies,
        skipped,
        decryptionFailedPlatforms: [...decryptionFailures],
        ...(douyinStorage?.length ? { douyinStorage } : {}),
      }
    } catch (error) {
      for (const cookie of cookies) cookie.value = ''
      eraseBrowserWebStorage(douyinStorage)
      if (error instanceof BrowserImportError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') throw new BrowserImportError('browser-import-profile-missing')
      if (isSqliteLockedError(error) || (!database && profile.browser !== 'firefox')) {
        throw new BrowserImportError('browser-import-browser-in-use')
      }
      throw new BrowserImportError('browser-import-decryption-failed')
    } finally {
      database?.close()
      master?.fill(0); material?.content?.fill(0); material?.cng?.fill(0); material?.legacy?.fill(0)
    }
  }
}
