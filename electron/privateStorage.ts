import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const pathFailure = () => new Error('账号数据路径无效')
const privatePermissionFailure = () => new Error('私有存储权限校验失败')

/**
 * Subdirectory inside userData for app-owned Netscape cookie files and Douyin signing material.
 * Deliberately distinct from Chromium's case-insensitive `Cookies` SQLite file on Windows NTFS.
 */
export const LOGIN_COOKIES_DIR = 'login-cookies'
export const LEGACY_COOKIES_DIR = 'cookies'

const MIGRATABLE_LEGACY_FILES: ReadonlySet<string> = new Set([
  'youtube.txt',
  'twitch.txt',
  'douyu.txt',
  'bilibili.txt',
  'huya.txt',
  'douyin.txt',
  'douyin-signing.json',
])

const LEGACY_TEMP_FILE_PATTERN = /^\.(?:youtube|twitch|douyu|bilibili|huya|douyin|douyin-signing)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const MIGRATION_RETRY_DELAYS_MS = [25, 50, 100] as const
export const MAX_COOKIE_PLAINTEXT_BYTES = 4 * 1024 * 1024
// Leave room for native encryption overhead and Base64 expansion of a full plaintext file.
export const MAX_COOKIE_PAYLOAD_BYTES = 6 * 1024 * 1024
const MAX_LEGACY_SIGNING_BYTES = 256 * 1024
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

type LegacyFileValidity = 'valid' | 'empty' | 'corrupt'

export function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* Busy wait fallback when SharedArrayBuffer is unavailable. */ }
  }
}

function retrySync<T>(operation: () => T): T {
  let attempt = 0
  for (;;) {
    try {
      return operation()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !RETRYABLE_FS_CODES.has(code) || attempt >= MIGRATION_RETRY_DELAYS_MS.length) throw error
      sleepSync(MIGRATION_RETRY_DELAYS_MS[attempt++]!)
    }
  }
}

function isEncryptedEnvelopeText(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const record = parsed as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length !== 2 || record.schemaVersion !== 1 || typeof record.ciphertext !== 'string') return false
    const ciphertext = record.ciphertext
    return ciphertext.length > 0 && ciphertext.length % 4 === 0 && BASE64_PATTERN.test(ciphertext)
  } catch {
    return false
  }
}

function inspectLegacyCredentialFile(file: string, name: string): LegacyFileValidity {
  let fd: number | undefined
  try {
    const maxBytes = name === 'douyin-signing.json' ? MAX_LEGACY_SIGNING_BYTES : MAX_COOKIE_PAYLOAD_BYTES
    fd = fs.openSync(file, 'r')
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return 'corrupt'
    if (stat.size === 0) return 'empty'
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, null)
      if (!read) break
      offset += read
    }
    const text = buffer.subarray(0, offset).toString('utf8')
    const trimmed = text.trim()
    if (stat.size > MAX_COOKIE_PLAINTEXT_BYTES && !trimmed.startsWith('{')) return 'corrupt'
    if (!trimmed) return 'empty'
    if (name === 'douyin-signing.json') {
      return isEncryptedEnvelopeText(trimmed) ? 'valid' : 'corrupt'
    }
    if (trimmed.startsWith('{')) {
      return isEncryptedEnvelopeText(trimmed) ? 'valid' : 'corrupt'
    }
    const lines = text.split(/\r?\n/)
    let hasNetscapeHeader = false
    let cookieRows = 0
    for (const rawLine of lines) {
      if (!rawLine.trim()) continue
      if (rawLine.startsWith('#') && !rawLine.startsWith('#HttpOnly_')) {
        if (rawLine.trim() === '# Netscape HTTP Cookie File') hasNetscapeHeader = true
        continue
      }
      const parts = rawLine.split('\t')
      if (parts.length !== 7) return 'corrupt'
      const [rawDomain, includeSubdomains, cookiePath, secure, expires, cookieName] = parts
      const domain = rawDomain!.replace(/^#HttpOnly_/, '')
      if (!domain || (includeSubdomains !== 'TRUE' && includeSubdomains !== 'FALSE')
        || !cookiePath!.startsWith('/') || (secure !== 'TRUE' && secure !== 'FALSE')
        || !/^\d+$/.test(expires!) || !cookieName) {
        return 'corrupt'
      }
      cookieRows += 1
    }
    if (cookieRows > 0) return 'valid'
    return hasNetscapeHeader ? 'empty' : 'corrupt'
  } catch {
    return 'corrupt'
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* Ignore close errors. */ }
    }
  }
}

export interface LegacyCookieDirMigrationResult {
  migrated: string[]
  skipped: string[]
  removedLegacyDir: boolean
}

export function powershellEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
}

export function assertRegularPath(target: string, directory: boolean): void {
  const stat = fs.lstatSync(target)
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw pathFailure()
}

/** Validate every existing component before creating or accessing an app subtree. */
export function containedPath(root: string, target: string): string {
  const base = path.resolve(root)
  const resolved = path.resolve(target)
  const relative = path.relative(base, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw pathFailure()
  assertRegularPath(base, true)
  let cursor = base
  for (const component of relative.split(path.sep)) {
    cursor = path.join(cursor, component)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink()) throw pathFailure()
      const physical = path.relative(fs.realpathSync(base), fs.realpathSync(cursor))
      if (!physical || physical === '..' || physical.startsWith(`..${path.sep}`) || path.isAbsolute(physical)) throw pathFailure()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw pathFailure()
    }
  }
  return resolved
}

export function privateDirectory(root: string, target: string): string {
  const destination = containedPath(root, target)
  let cursor = path.resolve(root)
  for (const component of path.relative(cursor, destination).split(path.sep)) {
    cursor = path.join(cursor, component)
    if (!fs.existsSync(cursor)) fs.mkdirSync(cursor, { mode: 0o700 })
    assertRegularPath(cursor, true)
  }
  return destination
}

/**
 * Best-effort, lossless migration of legacy `<root>/cookies/` into `<root>/login-cookies/`.
 * Must run before Chromium initializes its network sandbox so Windows NTFS never sees a
 * `cookies/` directory at the case-insensitive path of Chromium's `Cookies` database file.
 * Never touches regular files (which may be Chromium's own `Cookies` DB) or symlinks/junctions.
 */
export function migrateLegacyCookieDirectory(rootDirectory: string): LegacyCookieDirMigrationResult {
  const empty: LegacyCookieDirMigrationResult = { migrated: [], skipped: [], removedLegacyDir: false }
  try {
    const root = path.resolve(rootDirectory)
    if (!fs.existsSync(root)) return empty
    const rootStat = fs.lstatSync(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return empty

    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    let legacyStat: fs.Stats
    try { legacyStat = fs.lstatSync(legacyDir) } catch { return empty }
    // Never touch a regular file (e.g. Chromium's `Cookies` SQLite file) or a symlink/junction.
    if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) return empty
    try { containedPath(root, legacyDir) } catch { return empty }

    let entries: string[]
    try { entries = fs.readdirSync(legacyDir) } catch { return empty }

    const entriesAreAppOwned = entries.length === 0 || entries.some(name =>
      MIGRATABLE_LEGACY_FILES.has(name) || name.startsWith('yt-dlp-') || LEGACY_TEMP_FILE_PATTERN.test(name))
    if (!entriesAreAppOwned) return { migrated: [], skipped: [...entries], removedLegacyDir: false }

    const migrated: string[] = []
    const skipped: string[] = []
    let destinationDir: string | undefined

    const ensureDestination = (): string | undefined => {
      if (destinationDir !== undefined) return destinationDir
      try {
        destinationDir = privateDirectory(root, path.join(root, LOGIN_COOKIES_DIR))
        return destinationDir
      } catch {
        return undefined
      }
    }

    for (const name of entries) {
      const source = path.join(legacyDir, name)
      let sourceStat: fs.Stats
      try { sourceStat = fs.lstatSync(source) } catch { skipped.push(name); continue }

      if (sourceStat.isSymbolicLink()) {
        skipped.push(name)
        continue
      }

      // Clean up leftover yt-dlp temporary directories from interrupted extractions so the legacy directory can be removed.
      if (sourceStat.isDirectory() && name.startsWith('yt-dlp-')) {
        try {
          containedPath(root, source)
          const tempEntries = fs.readdirSync(source)
          if (tempEntries.every(entry => entry === 'cookies.txt')) {
            for (const entry of tempEntries) {
              const tempFile = containedPath(root, path.join(source, entry))
              assertRegularPath(tempFile, false)
              retrySync(() => fs.unlinkSync(tempFile))
            }
            assertRegularPath(source, true)
            retrySync(() => fs.rmdirSync(source))
            continue
          }
        } catch {
          // Fall through to skip.
        }
        skipped.push(name)
        continue
      }

      if (!sourceStat.isFile() || sourceStat.nlink !== 1) {
        skipped.push(name)
        continue
      }

      // Remove stale temporary files left by interrupted atomic writes from earlier app versions.
      if (LEGACY_TEMP_FILE_PATTERN.test(name)) {
        try {
          containedPath(root, source)
          assertRegularPath(source, false)
          retrySync(() => fs.unlinkSync(source))
          continue
        } catch {
          skipped.push(name)
          continue
        }
      }

      if (!MIGRATABLE_LEGACY_FILES.has(name)) {
        skipped.push(name)
        continue
      }

      try { containedPath(root, source) } catch { skipped.push(name); continue }

      const targetDir = ensureDestination()
      if (!targetDir) {
        skipped.push(name)
        continue
      }

      let target: string
      try { target = containedPath(root, path.join(targetDir, name)) } catch { skipped.push(name); continue }

      let targetStat: fs.Stats | null = null
      try { targetStat = fs.lstatSync(target) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          skipped.push(name)
          continue
        }
      }

      if (targetStat) {
        if (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.nlink !== 1) {
          skipped.push(name)
          continue
        }
        // Keep the newer valid copy when both exist; never overwrite valid credentials with an empty, header-only, or corrupt legacy file.
        const sourceValidity = inspectLegacyCredentialFile(source, name)
        const targetValidity = inspectLegacyCredentialFile(target, name)
        const preferSource = sourceValidity === 'valid' && (targetValidity !== 'valid' || sourceStat.mtimeMs > targetStat.mtimeMs)
        if (preferSource) {
          try {
            retrySync(() => fs.renameSync(source, target))
            migrated.push(name)
          } catch {
            skipped.push(name)
          }
        } else if (targetValidity === 'valid' || sourceValidity === 'empty') {
          try {
            assertRegularPath(source, false)
            retrySync(() => fs.unlinkSync(source))
            skipped.push(name)
          } catch {
            skipped.push(name)
          }
        } else {
          skipped.push(name)
        }
        continue
      }

      const sourceValidity = inspectLegacyCredentialFile(source, name)
      if (sourceValidity === 'empty') {
        try {
          assertRegularPath(source, false)
          retrySync(() => fs.unlinkSync(source))
        } catch {
          // Leave busy file intact.
        }
        skipped.push(name)
        continue
      }
      if (sourceValidity !== 'valid') {
        skipped.push(name)
        continue
      }

      try {
        retrySync(() => fs.renameSync(source, target))
        migrated.push(name)
      } catch {
        skipped.push(name)
      }
    }

    let removedLegacyDir = false
    try {
      if (fs.readdirSync(legacyDir).length === 0) {
        const finalStat = fs.lstatSync(legacyDir)
        if (!finalStat.isSymbolicLink() && finalStat.isDirectory()) {
          retrySync(() => fs.rmdirSync(legacyDir))
          removedLegacyDir = true
        }
      }
    } catch {
      // Leave non-empty or busy directories intact; never force-delete unknown files.
    }

    return { migrated, skipped, removedLegacyDir }
  } catch {
    return empty
  }
}

/**
 * Create or verify a local private directory using native filesystem operations only.
 * Rejects symlink/junction targets directly without scanning OS-managed ancestor ACL chains.
 */
export async function ensurePrivateDirectory(targetDir: string): Promise<void> {
  const resolved = path.resolve(targetDir)
  const uid = process.platform === 'win32' ? undefined : process.getuid?.()
  let exists = false
  try {
    const stat = await fsp.lstat(resolved)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw privatePermissionFailure()
    if (uid !== undefined && stat.uid !== uid) throw privatePermissionFailure()
    exists = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
  }
  if (!exists) {
    await fsp.mkdir(resolved, { mode: 0o700 })
  }
  if (process.platform !== 'win32') {
    const preChmod = await fsp.lstat(resolved)
    if (preChmod.isSymbolicLink() || !preChmod.isDirectory() || (uid !== undefined && preChmod.uid !== uid)) {
      throw privatePermissionFailure()
    }
    if ((preChmod.mode & 0o077) !== 0) {
      await fsp.chmod(resolved, 0o700)
    }
  }
  const verified = await fsp.lstat(resolved)
  if (verified.isSymbolicLink() || !verified.isDirectory()) throw privatePermissionFailure()
  if (process.platform !== 'win32' && ((verified.mode & 0o077) !== 0 || (uid !== undefined && verified.uid !== uid))) {
    throw privatePermissionFailure()
  }
}

/**
 * Create a brand-new exclusive file (`wx`, mode `0o600`), flush it to disk, and verify its identity.
 * Never deletes a pre-existing file if exclusive creation fails.
 */
export async function writePrivateFileAtomic(filePath: string, content: string | Buffer): Promise<void> {
  const resolved = path.resolve(filePath)
  const payload = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const uid = process.platform === 'win32' ? undefined : process.getuid?.()
  let handle: fsp.FileHandle | undefined
  let createdStat: fs.BigIntStats | undefined
  try {
    handle = await fsp.open(resolved, 'wx', 0o600)
    createdStat = await handle.stat({ bigint: true })
    if (!createdStat.isFile() || createdStat.nlink !== 1n) throw privatePermissionFailure()
    if (process.platform !== 'win32') {
      if (uid !== undefined && createdStat.uid !== BigInt(uid)) throw privatePermissionFailure()
      if ((Number(createdStat.mode) & 0o077) !== 0) {
        await handle.chmod(0o600)
        const tightened = await handle.stat({ bigint: true })
        if ((Number(tightened.mode) & 0o077) !== 0 || (uid !== undefined && tightened.uid !== BigInt(uid))) {
          throw privatePermissionFailure()
        }
      }
    }
    await handle.writeFile(payload)
    await handle.sync()
    await handle.close()
    handle = undefined
    const verified = await fsp.lstat(resolved, { bigint: true })
    if (verified.isSymbolicLink() || !verified.isFile() || verified.nlink !== 1n
      || verified.dev !== createdStat.dev || verified.ino !== createdStat.ino) {
      throw privatePermissionFailure()
    }
    if (process.platform !== 'win32' && ((Number(verified.mode) & 0o077) !== 0 || (uid !== undefined && verified.uid !== BigInt(uid)))) {
      throw privatePermissionFailure()
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {})
    }
    if (createdStat) {
      try {
        const current = await fsp.lstat(resolved, { bigint: true })
        if (!current.isSymbolicLink() && current.isFile() && current.dev === createdStat.dev && current.ino === createdStat.ino) {
          await fsp.rm(resolved, { force: true })
        }
      } catch { /* Ignore cleanup failure so the primary error surfaces. */ }
    }
    throw error
  }
}

/** Read-only native check verifying a file is a regular, non-symlink, single-link file (and mode 0600 on POSIX). */
export async function verifyPrivateFilePermissions(filePath: string): Promise<void> {
  const resolved = path.resolve(filePath)
  const stat = await fsp.lstat(resolved)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw privatePermissionFailure()
  if (process.platform !== 'win32') {
    const uid = process.getuid?.()
    if ((stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) throw privatePermissionFailure()
  }
}
