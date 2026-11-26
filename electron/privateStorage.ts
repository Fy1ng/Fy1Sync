import fs from 'node:fs'
import path from 'node:path'

const pathFailure = () => new Error('账号数据路径无效')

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
              fs.unlinkSync(tempFile)
            }
            assertRegularPath(source, true)
            fs.rmdirSync(source)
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
          fs.unlinkSync(source)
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
        // Keep the newer non-empty copy when both exist; never overwrite valid credentials with an empty legacy file.
        const preferSource = sourceStat.size > 0 && (targetStat.size === 0 || sourceStat.mtimeMs > targetStat.mtimeMs)
        if (preferSource) {
          try {
            fs.renameSync(source, target)
            migrated.push(name)
          } catch {
            skipped.push(name)
          }
        } else {
          try {
            assertRegularPath(source, false)
            fs.unlinkSync(source)
            skipped.push(name)
          } catch {
            skipped.push(name)
          }
        }
        continue
      }

      try {
        fs.renameSync(source, target)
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
          fs.rmdirSync(legacyDir)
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
