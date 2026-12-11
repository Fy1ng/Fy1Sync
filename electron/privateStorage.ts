import { spawn, spawnSync, execFileSync } from 'node:child_process'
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

export const WINDOWS_SYSTEM_SID = 'S-1-5-18'
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544'
export const WINDOWS_TRUSTED_INSTALLER_SID = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'

const SDDL_TRUSTEE_ALIASES: Readonly<Record<string, string>> = {
  SY: WINDOWS_SYSTEM_SID,
  BA: WINDOWS_ADMINISTRATORS_SID,
  BU: 'S-1-5-32-545',
  BG: 'S-1-5-32-546',
  WD: 'S-1-1-0',
  AU: 'S-1-5-11',
  AN: 'S-1-5-7',
  IU: 'S-1-5-4',
  NU: 'S-1-5-2',
  SU: 'S-1-5-6',
  LS: 'S-1-5-19',
  NS: 'S-1-5-20',
  CO: 'S-1-3-0',
  CG: 'S-1-3-1',
  OW: 'S-1-3-4',
  PU: 'S-1-5-32-547',
  AC: 'S-1-15-2-1',
  RC: 'S-1-5-12',
  RD: 'S-1-5-32-555',
  AO: 'S-1-5-32-548',
  BO: 'S-1-5-32-551',
  PO: 'S-1-5-32-550',
  SO: 'S-1-5-32-549',
  NO: 'S-1-5-32-556',
  RU: 'S-1-5-32-554',
  LU: 'S-1-5-32-559',
  MU: 'S-1-5-32-558',
  ER: 'S-1-5-32-573',
  IS: 'S-1-5-32-568',
  WR: 'S-1-5-33',
  PS: 'S-1-5-10',
  CY: 'S-1-5-32-569',
  AA: 'S-1-5-32-579',
  RM: 'S-1-5-32-580',
  RA: 'S-1-5-32-575',
  UD: 'S-1-5-84-0-0-0-0-0',
}

/** Machine/domain-relative SDDL aliases mapped to their mandatory Windows RID suffix. */
const DYNAMIC_SDDL_ALIAS_RIDS: Readonly<Record<string, string>> = {
  LA: '500',
  LG: '501',
  DA: '512',
  DU: '513',
  DG: '514',
  DC: '515',
  DD: '516',
  CA: '517',
  SA: '518',
  EA: '519',
  PA: '520',
  RO: '498',
  RS: '553',
}

const SDDL_RIGHT_BITS: Readonly<Record<string, number>> = {
  CC: 0x00000001,
  DC: 0x00000002,
  LC: 0x00000004,
  SW: 0x00000008,
  RP: 0x00000010,
  WP: 0x00000020,
  DT: 0x00000040,
  LO: 0x00000080,
  CR: 0x00000100,
  SD: 0x00010000,
  RC: 0x00020000,
  WD: 0x00040000,
  WO: 0x00080000,
  FA: 0x001f01ff,
  FR: 0x00120089,
  FW: 0x00120116,
  FX: 0x001200a0,
  GA: 0x10000000,
  GX: 0x20000000,
  GW: 0x40000000,
  GR: 0x80000000,
}

const SDDL_VALID_FLAGS = new Set(['CI', 'OI', 'NP', 'IO', 'ID', 'SA', 'FA'])

const WIN_FILE_WRITE_DATA = 0x00000002
const WIN_FILE_APPEND_DATA = 0x00000004
const WIN_FILE_WRITE_EA = 0x00000010
const WIN_FILE_DELETE_CHILD = 0x00000040
const WIN_FILE_WRITE_ATTRS = 0x00000100
const WIN_DELETE = 0x00010000
const WIN_WRITE_DAC = 0x00040000
const WIN_WRITE_OWNER = 0x00080000
const WIN_FULL_CONTROL = 0x001f01ff
const WIN_GENERIC_ALL = 0x10000000
const WIN_GENERIC_WRITE = 0x40000000

const WIN_OP_DIR_FORBIDDEN =
  WIN_FILE_WRITE_DATA | WIN_FILE_APPEND_DATA | WIN_FILE_WRITE_EA | WIN_FILE_DELETE_CHILD
  | WIN_FILE_WRITE_ATTRS | WIN_DELETE | WIN_WRITE_DAC | WIN_WRITE_OWNER | WIN_GENERIC_WRITE | WIN_GENERIC_ALL
const WIN_ANCESTOR_FORBIDDEN =
  WIN_FILE_WRITE_DATA | WIN_FILE_APPEND_DATA | WIN_FILE_DELETE_CHILD
  | WIN_DELETE | WIN_WRITE_DAC | WIN_WRITE_OWNER | WIN_GENERIC_WRITE | WIN_GENERIC_ALL
const WIN_ROOT_FORBIDDEN =
  WIN_FILE_DELETE_CHILD | WIN_WRITE_DAC | WIN_WRITE_OWNER | WIN_GENERIC_WRITE | WIN_GENERIC_ALL

export interface ParsedSddlAce {
  type: 'A' | 'D'
  flags: ReadonlySet<string>
  rights: number
  trusteeSid: string
}

export interface ParsedWindowsSddl {
  ownerSid: string
  protected: boolean
  aces: ParsedSddlAce[]
}

export interface WindowsAclRuleReport {
  sid: string
  type: 'Allow' | 'Deny' | string
  rights: number
  inheritance: number
  propagation: number
  inherited: boolean
}

export interface WindowsAclReport {
  path?: string
  isRoot?: boolean
  reparse: boolean
  ownerSid: string
  protected: boolean
  rules: WindowsAclRuleReport[]
  sddl: string
}

export interface WindowsSecurityEnvelope {
  userSid: string
  tokenOwnerSid: string
  sddlAliases?: Record<string, string>
  ancestors: WindowsAclReport[]
  target?: WindowsAclReport
  targetExists?: boolean
  preTarget?: WindowsAclReport
}

function normalizeDynamicSddlAliases(
  rawAliases?: unknown,
  fallbackSids: readonly string[] = [],
): Record<string, string> {
  const normalized: Record<string, string> = {}
  if (rawAliases !== undefined) {
    if (!rawAliases || typeof rawAliases !== 'object' || Array.isArray(rawAliases)) {
      throw privatePermissionFailure()
    }
    for (const [key, value] of Object.entries(rawAliases as Record<string, unknown>)) {
      if (!Object.hasOwn(DYNAMIC_SDDL_ALIAS_RIDS, key) || typeof value !== 'string') {
        throw privatePermissionFailure()
      }
      const expectedRid = DYNAMIC_SDDL_ALIAS_RIDS[key]!
      const upper = value.trim().toUpperCase()
      const match = /^S-1-5-21-\d+-\d+-\d+-(\d+)$/.exec(upper)
      if (!match || match[1] !== expectedRid) {
        throw privatePermissionFailure()
      }
      normalized[key] = upper
    }
  }
  if (rawAliases === undefined && !normalized.LA) {
    for (const candidate of fallbackSids) {
      const upper = candidate.trim().toUpperCase()
      if (/^S-1-5-21-\d+-\d+-\d+-500$/.test(upper)) {
        normalized.LA = upper
        break
      }
    }
  }
  return normalized
}

export function resolveSddlTrustee(
  token: string,
  extraAliases?: Readonly<Record<string, string>>,
): string | null {
  const trimmed = token.trim()
  if (/^S-1-\d+(?:-\d+)+$/i.test(trimmed)) return trimmed.toUpperCase()
  if (Object.hasOwn(SDDL_TRUSTEE_ALIASES, trimmed)) return SDDL_TRUSTEE_ALIASES[trimmed]!
  if (extraAliases && Object.hasOwn(extraAliases, trimmed)) {
    const mapped = extraAliases[trimmed]
    if (typeof mapped === 'string' && isValidSid(mapped)) return mapped.toUpperCase()
  }
  return null
}

function parseSddlRights(raw: string): number | null {
  if (!raw) return null
  if (/^0x[0-9a-f]{1,8}$/i.test(raw)) return Number.parseInt(raw, 16) >>> 0
  if (raw.length % 2 !== 0) return null
  let mask = 0
  for (let index = 0; index < raw.length; index += 2) {
    const code = raw.slice(index, index + 2)
    if (!Object.hasOwn(SDDL_RIGHT_BITS, code)) return null
    mask = (mask | SDDL_RIGHT_BITS[code]!) >>> 0
  }
  return mask
}

function parseSddlFlags(raw: string): Set<string> | null {
  if (raw.length % 2 !== 0) return null
  const flags = new Set<string>()
  for (let index = 0; index < raw.length; index += 2) {
    const flag = raw.slice(index, index + 2)
    if (!SDDL_VALID_FLAGS.has(flag)) return null
    flags.add(flag)
  }
  return flags
}

/** Fail-closed parser for Windows Owner + DACL SDDL strings. */
export function parseWindowsSddl(
  sddl: string,
  extraAliases?: Readonly<Record<string, string>>,
): ParsedWindowsSddl {
  if (typeof sddl !== 'string' || !sddl) throw privatePermissionFailure()
  const match = /^O:([^:()]+?)(?:G:[^:()]+?)?D:([A-Z]*)((?:\([^()]*\))*)(?:S:[A-Z]*(?:\([^()]*\))*)?$/.exec(sddl)
  if (!match) throw privatePermissionFailure()
  const ownerSid = resolveSddlTrustee(match[1]!, extraAliases)
  if (!ownerSid) throw privatePermissionFailure()
  const daclFlags = match[2]!
  const acesRaw = match[3]!
  const aces: ParsedSddlAce[] = []
  let cursor = 0
  while (cursor < acesRaw.length) {
    if (acesRaw[cursor] !== '(') throw privatePermissionFailure()
    const close = acesRaw.indexOf(')', cursor + 1)
    if (close < 0) throw privatePermissionFailure()
    const body = acesRaw.slice(cursor + 1, close)
    cursor = close + 1
    const parts = body.split(';')
    if (parts.length !== 6) throw privatePermissionFailure()
    const [type, rawFlags, rawRights, objectGuid, inheritObjectGuid, rawTrustee] = parts
    if (type !== 'A' && type !== 'D') throw privatePermissionFailure()
    if (objectGuid || inheritObjectGuid) throw privatePermissionFailure()
    const flags = parseSddlFlags(rawFlags!)
    const rights = parseSddlRights(rawRights!)
    const trusteeSid = resolveSddlTrustee(rawTrustee!, extraAliases)
    if (!flags || rights === null || !trusteeSid) throw privatePermissionFailure()
    aces.push({ type, flags, rights, trusteeSid })
  }
  return { ownerSid, protected: daclFlags.includes('P'), aces }
}

const WIN_INHERIT_CONTAINER = 1
const WIN_INHERIT_OBJECT = 2
const WIN_PROPAGATE_INHERIT_ONLY = 2
const WIN_PROPAGATE_NO_PROPAGATE = 1

function isValidSid(value: unknown): value is string {
  return typeof value === 'string' && /^S-1-\d+(?:-\d+)+$/i.test(value)
}

export function validateWindowsAncestorReport(
  report: WindowsAclReport,
  role: 'operationDir' | 'ancestor' | 'root',
  userSid: string,
  tokenOwnerSid: string,
  sddlAliases?: Readonly<Record<string, string>>,
): void {
  if (report.reparse) throw privatePermissionFailure()
  const trustedAncestors = new Set([
    userSid.toUpperCase(),
    tokenOwnerSid.toUpperCase(),
    WINDOWS_SYSTEM_SID,
    WINDOWS_ADMINISTRATORS_SID,
    WINDOWS_TRUSTED_INSTALLER_SID,
  ])
  const aliases = normalizeDynamicSddlAliases(sddlAliases, [userSid, tokenOwnerSid])
  const parsed = parseWindowsSddl(report.sddl, aliases)
  const ownerSid = isValidSid(report.ownerSid) ? report.ownerSid.toUpperCase() : ''
  if (!ownerSid || ownerSid !== parsed.ownerSid || !trustedAncestors.has(ownerSid)) {
    throw privatePermissionFailure()
  }
  const forbidden = role === 'operationDir'
    ? WIN_OP_DIR_FORBIDDEN
    : role === 'root'
      ? WIN_ROOT_FORBIDDEN
      : WIN_ANCESTOR_FORBIDDEN

  for (const ace of parsed.aces) {
    if (ace.type !== 'A' || ace.flags.has('IO')) continue
    if (!trustedAncestors.has(ace.trusteeSid) && ((ace.rights & forbidden) >>> 0) !== 0) {
      throw privatePermissionFailure()
    }
  }
  for (const rule of report.rules) {
    if (rule.type === 'Deny') continue
    if (rule.type !== 'Allow') throw privatePermissionFailure()
    if ((rule.propagation & WIN_PROPAGATE_INHERIT_ONLY) !== 0) continue
    if (!isValidSid(rule.sid)) throw privatePermissionFailure()
    const sid = rule.sid.toUpperCase()
    const rights = Number(rule.rights) >>> 0
    if (!trustedAncestors.has(sid) && ((rights & forbidden) >>> 0) !== 0) {
      throw privatePermissionFailure()
    }
  }
}

export function validateWindowsExistingUnmodifiedTarget(
  report: WindowsAclReport,
  userSid: string,
  tokenOwnerSid: string,
  sddlAliases?: Readonly<Record<string, string>>,
): void {
  if (report.reparse) throw privatePermissionFailure()
  const trustedOwners = new Set([userSid.toUpperCase(), tokenOwnerSid.toUpperCase(), WINDOWS_SYSTEM_SID])
  const trustedMutators = new Set([...trustedOwners, WINDOWS_ADMINISTRATORS_SID])
  const aliases = normalizeDynamicSddlAliases(sddlAliases, [userSid, tokenOwnerSid])
  const parsed = parseWindowsSddl(report.sddl, aliases)
  const ownerSid = isValidSid(report.ownerSid) ? report.ownerSid.toUpperCase() : ''
  if (!ownerSid || ownerSid !== parsed.ownerSid || !trustedOwners.has(ownerSid)) {
    throw privatePermissionFailure()
  }
  for (const ace of parsed.aces) {
    if (ace.type !== 'A' || ace.flags.has('IO')) continue
    if (!trustedMutators.has(ace.trusteeSid) && ((ace.rights & WIN_OP_DIR_FORBIDDEN) >>> 0) !== 0) {
      throw privatePermissionFailure()
    }
  }
  for (const rule of report.rules) {
    if (rule.type === 'Deny') continue
    if (rule.type !== 'Allow') throw privatePermissionFailure()
    if ((rule.propagation & WIN_PROPAGATE_INHERIT_ONLY) !== 0) continue
    if (!isValidSid(rule.sid)) throw privatePermissionFailure()
    const sid = rule.sid.toUpperCase()
    const rights = Number(rule.rights) >>> 0
    if (!trustedMutators.has(sid) && ((rights & WIN_OP_DIR_FORBIDDEN) >>> 0) !== 0) {
      throw privatePermissionFailure()
    }
  }
}

export function validateWindowsPrivateReport(
  report: WindowsAclReport,
  kind: 'directory' | 'file',
  userSid: string,
  tokenOwnerSid: string,
  sddlAliases?: Readonly<Record<string, string>>,
): void {
  if (report.reparse || !report.protected) throw privatePermissionFailure()
  const normalizedUser = userSid.toUpperCase()
  const trustedOwners = new Set([normalizedUser, tokenOwnerSid.toUpperCase(), WINDOWS_SYSTEM_SID])
  const allowedTrustees = new Set([normalizedUser, WINDOWS_SYSTEM_SID])
  const aliases = normalizeDynamicSddlAliases(sddlAliases, [userSid, tokenOwnerSid])
  const parsed = parseWindowsSddl(report.sddl, aliases)
  const ownerSid = isValidSid(report.ownerSid) ? report.ownerSid.toUpperCase() : ''
  if (!ownerSid || ownerSid !== parsed.ownerSid || !trustedOwners.has(ownerSid) || !parsed.protected) {
    throw privatePermissionFailure()
  }
  let userFullInSddl = false
  for (const ace of parsed.aces) {
    if (ace.flags.has('ID')) throw privatePermissionFailure()
    if (ace.type !== 'A') continue
    if (!allowedTrustees.has(ace.trusteeSid)) throw privatePermissionFailure()
    if (ace.trusteeSid === normalizedUser && !ace.flags.has('IO')) {
      const hasFull = ((ace.rights & WIN_FULL_CONTROL) >>> 0) === WIN_FULL_CONTROL || ((ace.rights & WIN_GENERIC_ALL) >>> 0) !== 0
      const hasInheritance = kind === 'file'
        || (ace.flags.has('OI') && ace.flags.has('CI') && !ace.flags.has('NP'))
      if (hasFull && hasInheritance) userFullInSddl = true
    }
  }
  if (!userFullInSddl) throw privatePermissionFailure()

  let userFullInRules = false
  for (const rule of report.rules) {
    if (rule.inherited) throw privatePermissionFailure()
    if (rule.type === 'Deny') continue
    if (rule.type !== 'Allow') throw privatePermissionFailure()
    if (!isValidSid(rule.sid)) throw privatePermissionFailure()
    const sid = rule.sid.toUpperCase()
    if (!allowedTrustees.has(sid)) throw privatePermissionFailure()
    if (sid === normalizedUser && (rule.propagation & WIN_PROPAGATE_INHERIT_ONLY) === 0) {
      const rights = Number(rule.rights) >>> 0
      const hasFull = ((rights & WIN_FULL_CONTROL) >>> 0) === WIN_FULL_CONTROL || ((rights & WIN_GENERIC_ALL) >>> 0) !== 0
      const hasInheritance = kind === 'file'
        || (((rule.inheritance & (WIN_INHERIT_CONTAINER | WIN_INHERIT_OBJECT)) === (WIN_INHERIT_CONTAINER | WIN_INHERIT_OBJECT))
          && (rule.propagation & WIN_PROPAGATE_NO_PROPAGATE) === 0)
      if (hasFull && hasInheritance) userFullInRules = true
    }
  }
  if (!userFullInRules) throw privatePermissionFailure()
}

const WINDOWS_PRIVATE_STORAGE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$action = $env:FY1SYNC_ACL_ACTION
$target = $env:FY1SYNC_ACL_TARGET
if (-not $action -or -not $target) { exit 2 }

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User.Value
$tokenOwnerSid = $identity.Owner.Value
$systemSid = 'S-1-5-18'
$adminSid = 'S-1-5-32-544'
$trustedInstallerSid = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'

$trustedOwners = @($userSid, $tokenOwnerSid, $systemSid)
$trustedAncestorOwners = @($userSid, $tokenOwnerSid, $systemSid, $adminSid, $trustedInstallerSid)
$trustedMutators = @($userSid, $tokenOwnerSid, $systemSid, $adminSid)

function Get-AclReport([string]$p, [bool]$isDir, [bool]$isRoot) {
  $attr = [System.IO.File]::GetAttributes($p)
  $reparse = [bool]($attr -band [System.IO.FileAttributes]::ReparsePoint)
  $isActuallyDir = [bool]($attr -band [System.IO.FileAttributes]::Directory)
  if ($isDir -ne $isActuallyDir) { throw 'Path kind mismatch' }
  $acl = if ($isDir) { [System.IO.Directory]::GetAccessControl($p) } else { [System.IO.File]::GetAccessControl($p) }
  $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  $rules = @()
  foreach ($r in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
    $rules += [ordered]@{
      sid = $r.IdentityReference.Value
      type = $r.AccessControlType.ToString()
      rights = ([int64]([int]$r.FileSystemRights) -band 0xFFFFFFFF)
      inheritance = [int]$r.InheritanceFlags
      propagation = [int]$r.PropagationFlags
      inherited = [bool]$r.IsInherited
    }
  }
  return [ordered]@{
    path = $p
    isRoot = $isRoot
    reparse = $reparse
    ownerSid = $owner
    protected = [bool]$acl.AreAccessRulesProtected
    rules = @($rules)
    sddl = $acl.GetSecurityDescriptorSddlForm('Owner,Access')
  }
}

function Collect-Ancestors([string]$opDir) {
  $full = [System.IO.Path]::GetFullPath($opDir)
  $root = [System.IO.Path]::GetPathRoot($full)
  if (-not $root) { throw 'Invalid root' }
  if ($root -notmatch '^[A-Za-z]:\\$') { throw 'Unsupported root path' }
  $volumeName = (& "$env:SystemRoot\System32\mountvol.exe" $root /L | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $volumeName -notmatch '^\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\$') {
    throw 'Cannot verify volume root'
  }
  $list = @()
  $cursor = $full
  while ($true) {
    if (-not [System.IO.Directory]::Exists($cursor)) { throw 'Missing ancestor' }
    $isRoot = [string]::Equals($cursor.TrimEnd('\\'), $root.TrimEnd('\\'), [System.StringComparison]::OrdinalIgnoreCase)
    $list += (Get-AclReport $cursor $true $isRoot)
    if ($isRoot) { break }
    $parent = [System.IO.Path]::GetDirectoryName($cursor)
    if (-not $parent -or $parent -eq $cursor) { break }
    $cursor = $parent
  }
  return ,$list
}

function Assert-AncestorsSafe($ancestors) {
  $opForbidden = [int64](0x00000002 -bor 0x00000004 -bor 0x00000010 -bor 0x00000040 -bor 0x00000100 -bor 0x00010000 -bor 0x00040000 -bor 0x00080000 -bor 0x40000000 -bor 0x10000000)
  $ancForbidden = [int64](0x00000002 -bor 0x00000004 -bor 0x00000040 -bor 0x00010000 -bor 0x00040000 -bor 0x00080000 -bor 0x40000000 -bor 0x10000000)
  $rootForbidden = [int64](0x00000040 -bor 0x00040000 -bor 0x00080000 -bor 0x40000000 -bor 0x10000000)
  for ($i = 0; $i -lt $ancestors.Count; $i++) {
    $entry = $ancestors[$i]
    if ($entry.reparse) { throw 'Ancestor is reparse point' }
    if ($trustedAncestorOwners -notcontains $entry.ownerSid) { throw 'Untrusted ancestor owner' }
    $mask = if ($i -eq 0) { $opForbidden } elseif ($entry.isRoot) { $rootForbidden } else { $ancForbidden }
    foreach ($r in $entry.rules) {
      if ($r.type -eq 'Deny') { continue }
      if ($r.type -ne 'Allow') { throw 'Unknown rule type' }
      if (($r.propagation -band 2) -ne 0) { continue }
      if ($trustedAncestorOwners -notcontains $r.sid -and (($r.rights -band $mask) -ne 0)) {
        throw 'Untrusted ancestor write permission'
      }
    }
  }
}

function Assert-ExistingUnmodifiedSafe($report) {
  $forbidden = [int64](0x00000002 -bor 0x00000004 -bor 0x00000010 -bor 0x00000040 -bor 0x00000100 -bor 0x00010000 -bor 0x00040000 -bor 0x00080000 -bor 0x40000000 -bor 0x10000000)
  if ($report.reparse) { throw 'Target is reparse point' }
  if ($trustedOwners -notcontains $report.ownerSid) { throw 'Untrusted target owner' }
  foreach ($r in $report.rules) {
    if ($r.type -eq 'Deny') { continue }
    if ($r.type -ne 'Allow') { throw 'Unknown rule type' }
    if (($r.propagation -band 2) -ne 0) { continue }
    if ($trustedMutators -notcontains $r.sid -and (($r.rights -band $forbidden) -ne 0)) {
      throw 'Untrusted target write permission'
    }
  }
}

function New-ProtectedDirSecurity() {
  $sec = New-Object System.Security.AccessControl.DirectorySecurity
  $sec.SetAccessRuleProtection($true, $false)
  $flags = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $prop = [System.Security.AccessControl.PropagationFlags]::None
  $full = [System.Security.AccessControl.FileSystemRights]::FullControl
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($userSid)), $full, $flags, $prop, $allow)))
  if ($userSid -ne $systemSid) {
    $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($systemSid)), $full, $flags, $prop, $allow)))
  }
  return $sec
}

function New-ProtectedFileSecurity() {
  $sec = New-Object System.Security.AccessControl.FileSecurity
  $sec.SetAccessRuleProtection($true, $false)
  $flags = [System.Security.AccessControl.InheritanceFlags]::None
  $prop = [System.Security.AccessControl.PropagationFlags]::None
  $full = [System.Security.AccessControl.FileSystemRights]::FullControl
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($userSid)), $full, $flags, $prop, $allow)))
  if ($userSid -ne $systemSid) {
    $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($systemSid)), $full, $flags, $prop, $allow)))
  }
  return $sec
}

function Reset-ExistingAcl([string]$p, [bool]$isDir) {
  $acl = if ($isDir) { [System.IO.Directory]::GetAccessControl($p) } else { [System.IO.File]::GetAccessControl($p) }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($r in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($r)
  }
  $flags = if ($isDir) { [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit } else { [System.Security.AccessControl.InheritanceFlags]::None }
  $prop = [System.Security.AccessControl.PropagationFlags]::None
  $full = [System.Security.AccessControl.FileSystemRights]::FullControl
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($userSid)), $full, $flags, $prop, $allow)))
  if ($userSid -ne $systemSid) {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($systemSid)), $full, $flags, $prop, $allow)))
  }
  if ($isDir) { [System.IO.Directory]::SetAccessControl($p, $acl) } else { [System.IO.File]::SetAccessControl($p, $acl) }
}

function Resolve-ExistingAncestorForProbe([string]$dirPath) {
  $full = [System.IO.Path]::GetFullPath($dirPath)
  $root = [System.IO.Path]::GetPathRoot($full)
  if (-not $root) { throw 'Invalid root' }
  $cursor = $full
  while ($true) {
    $exists = $false
    try {
      $attr = [System.IO.File]::GetAttributes($cursor)
      $exists = $true
      if ([bool]($attr -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Ancestor is reparse point' }
      if (-not [bool]($attr -band [System.IO.FileAttributes]::Directory)) { throw 'Ancestor is not a directory' }
    } catch [System.IO.FileNotFoundException] {
      $exists = $false
    } catch [System.IO.DirectoryNotFoundException] {
      $exists = $false
    }
    if ($exists) { return $cursor }
    if ([string]::Equals($cursor.TrimEnd('\\'), $root.TrimEnd('\\'), [System.StringComparison]::OrdinalIgnoreCase)) {
      throw 'Missing root ancestor'
    }
    $parent = [System.IO.Path]::GetDirectoryName($cursor)
    if (-not $parent -or $parent -eq $cursor) { throw 'Missing ancestor' }
    $cursor = $parent
  }
}

$fullTarget = [System.IO.Path]::GetFullPath($target)
$parentDir = [System.IO.Path]::GetDirectoryName($fullTarget)
if (-not $parentDir) { throw 'Invalid parent directory' }
$effectiveParent = if ($action -eq 'harden-existing-file') { Resolve-ExistingAncestorForProbe $parentDir } else { $parentDir }
$ancestors = Collect-Ancestors $effectiveParent
Assert-AncestorsSafe $ancestors

$da=[ordered]@{}
foreach($c in 'LA','LG','DA','DU','DG','DC','DD','CA','SA','EA','PA','RO','RS'){try{$v=([System.Security.Principal.SecurityIdentifier]$c).Value;if($v){$da[$c]=$v}}catch{}}
$result = [ordered]@{
  userSid = $userSid
  tokenOwnerSid = $tokenOwnerSid
  sddlAliases = $da
  ancestors = @($ancestors)
}

switch ($action) {
  'ensure-dir' {
    $existsDir = [System.IO.Directory]::Exists($fullTarget)
    $existsFile = [System.IO.File]::Exists($fullTarget)
    if ($existsFile) { throw 'Directory target is a file' }
    if ($existsDir) {
      $pre = Get-AclReport $fullTarget $true $false
      Assert-ExistingUnmodifiedSafe $pre
      $result.preTarget = $pre
      Reset-ExistingAcl $fullTarget $true
    } else {
      [void][System.IO.Directory]::CreateDirectory($fullTarget, (New-ProtectedDirSecurity))
    }
    $result.target = Get-AclReport $fullTarget $true $false
  }
  'write-file' {
    $fs = New-Object System.IO.FileStream(
      $fullTarget,
      [System.IO.FileMode]::CreateNew,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      [System.IO.FileShare]::None,
      4096,
      [System.IO.FileOptions]::None,
      (New-ProtectedFileSecurity)
    )
    try {
      try {
        $stdin = [Console]::OpenStandardInput()
        try { $stdin.CopyTo($fs) } finally { $stdin.Dispose() }
        $fs.Flush($true)
      } finally {
        $fs.Dispose()
      }
      $result.target = Get-AclReport $fullTarget $false $false
    } catch {
      try { [System.IO.File]::Delete($fullTarget) } catch {}
      throw
    }
  }
  'verify-replace-target' {
    if ([System.IO.Directory]::Exists($fullTarget)) { throw 'Target is a directory' }
    if ([System.IO.File]::Exists($fullTarget)) {
      $report = Get-AclReport $fullTarget $false $false
      Assert-ExistingUnmodifiedSafe $report
      $result.targetExists = $true
      $result.target = $report
    } else {
      $result.targetExists = $false
    }
  }
  'harden-existing-file' {
    if (-not [string]::Equals($effectiveParent, $parentDir, [System.StringComparison]::OrdinalIgnoreCase)) {
      $result.targetExists = $false
    } else {
      $targetPresent = $false
      try {
        $targetAttr = [System.IO.File]::GetAttributes($fullTarget)
        $targetPresent = $true
        if ([bool]($targetAttr -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Target is reparse point' }
        if ([bool]($targetAttr -band [System.IO.FileAttributes]::Directory)) { throw 'Target is a directory' }
      } catch [System.IO.FileNotFoundException] {
        $targetPresent = $false
      } catch [System.IO.DirectoryNotFoundException] {
        $targetPresent = $false
      }
      if (-not $targetPresent) {
        $result.targetExists = $false
      } else {
        $pre = Get-AclReport $fullTarget $false $false
        Assert-ExistingUnmodifiedSafe $pre
        $result.preTarget = $pre
        Reset-ExistingAcl $fullTarget $false
        $result.targetExists = $true
        $result.target = Get-AclReport $fullTarget $false $false
      }
    }
  }
  'verify-private-file' {
    if (-not [System.IO.File]::Exists($fullTarget)) { throw 'Target missing' }
    $result.target = Get-AclReport $fullTarget $false $false
  }
  default { exit 2 }
}

$result | ConvertTo-Json -Depth 8 -Compress
`

const WINDOWS_PRIVATE_STORAGE_COMPACT = WINDOWS_PRIVATE_STORAGE_SCRIPT
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(Boolean)
  .join('\n')
const WINDOWS_PRIVATE_STORAGE_ENCODED = Buffer.from(WINDOWS_PRIVATE_STORAGE_COMPACT, 'utf16le').toString('base64')
const WINDOWS_POWERSHELL_TIMEOUT_MS = 15_000
const WINDOWS_POWERSHELL_MAX_STDOUT = 256 * 1024

export function isVerifiedWindowsVolumeRoot(report: WindowsAclReport): boolean {
  if (process.platform !== 'win32' || report.isRoot !== true || typeof report.path !== 'string'
    || !/^[A-Za-z]:\\$/.test(report.path)
    || path.resolve(report.path).toLowerCase() !== path.parse(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : process.cwd()).root.toLowerCase()) return false
  try {
    const volume = execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mountvol.exe'), [report.path, '/L'], {
      encoding: 'utf8', windowsHide: true, timeout: 5_000, maxBuffer: 4_096,
      env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') },
    }).trim()
    return /^\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\$/.test(volume)
  } catch {
    return false
  }
}

function windowsPowerShellPath(): string {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function parseEnvelope(raw: string): WindowsSecurityEnvelope {
  const parsed: unknown = JSON.parse(raw.trim())
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw privatePermissionFailure()
  const envelope = parsed as Partial<WindowsSecurityEnvelope>
  if (!isValidSid(envelope.userSid) || !isValidSid(envelope.tokenOwnerSid) || !Array.isArray(envelope.ancestors) || envelope.ancestors.length === 0) {
    throw privatePermissionFailure()
  }
  envelope.sddlAliases = normalizeDynamicSddlAliases(envelope.sddlAliases, [envelope.userSid, envelope.tokenOwnerSid])
  return envelope as WindowsSecurityEnvelope
}

function validateEnvelopeAncestors(envelope: WindowsSecurityEnvelope): void {
  for (let index = 0; index < envelope.ancestors.length; index += 1) {
    const entry = envelope.ancestors[index]!
    const role = index === 0 ? 'operationDir' : isVerifiedWindowsVolumeRoot(entry) ? 'root' : 'ancestor'
    validateWindowsAncestorReport(entry, role, envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
  }
}

async function runWindowsAclScript(
  action: 'ensure-dir' | 'write-file' | 'verify-replace-target' | 'harden-existing-file' | 'verify-private-file',
  target: string,
  stdinBytes?: Buffer,
): Promise<WindowsSecurityEnvelope> {
  const executable = windowsPowerShellPath()
  const env: NodeJS.ProcessEnv = {
    ...powershellEnvironment(process.env),
    FY1SYNC_ACL_ACTION: action,
    FY1SYNC_ACL_TARGET: path.resolve(target),
  }
  const stdout = await new Promise<string>((resolve, reject) => {
    let settled = false
    let output = ''
    let outputBytes = 0
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WINDOWS_PRIVATE_STORAGE_ENCODED], {
      env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(output)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* Ignore kill failure. */ }
      finish(privatePermissionFailure())
    }, WINDOWS_POWERSHELL_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > WINDOWS_POWERSHELL_MAX_STDOUT) {
        try { child.kill() } catch { /* Ignore kill failure. */ }
        finish(privatePermissionFailure())
        return
      }
      output += chunk.toString('utf8')
    })
    child.stderr.resume()
    child.once('error', () => finish(privatePermissionFailure()))
    child.once('close', code => {
      if (code !== 0) finish(privatePermissionFailure())
      else finish()
    })
    child.stdin.on('error', () => {})
    if (stdinBytes && stdinBytes.length > 0) child.stdin.end(stdinBytes)
    else child.stdin.end()
  })
  const envelope = parseEnvelope(stdout)
  validateEnvelopeAncestors(envelope)
  return envelope
}

function runWindowsAclScriptSync(
  action: 'harden-existing-file' | 'verify-private-file',
  target: string,
): WindowsSecurityEnvelope {
  const executable = windowsPowerShellPath()
  const env: NodeJS.ProcessEnv = {
    ...powershellEnvironment(process.env),
    FY1SYNC_ACL_ACTION: action,
    FY1SYNC_ACL_TARGET: path.resolve(target),
  }
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WINDOWS_PRIVATE_STORAGE_ENCODED], {
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: WINDOWS_POWERSHELL_TIMEOUT_MS,
    maxBuffer: WINDOWS_POWERSHELL_MAX_STDOUT,
  })
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') throw privatePermissionFailure()
  const envelope = parseEnvelope(result.stdout)
  validateEnvelopeAncestors(envelope)
  return envelope
}

function verifyPosixSingleDir(target: string, uid: number, isOperationDir: boolean, allowStickyOperationDir = true): void {
  const stat = fs.lstatSync(target)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw privatePermissionFailure()
  const owner = stat.uid
  if (owner !== uid && owner !== 0) throw privatePermissionFailure()
  const stickyRoot = owner === 0 && (stat.mode & 0o1000) !== 0
  if (isOperationDir) {
    const permittedSticky = allowStickyOperationDir && stickyRoot
    if (owner !== uid && !permittedSticky) throw privatePermissionFailure()
    if (!permittedSticky && (stat.mode & 0o022) !== 0) throw privatePermissionFailure()
  } else if ((stat.mode & 0o022) !== 0 && !stickyRoot) {
    throw privatePermissionFailure()
  }
}

function resolveDeepestExistingPosixDir(targetDir: string): string {
  const resolved = path.resolve(targetDir)
  const root = path.parse(resolved).root
  let cursor = resolved
  for (;;) {
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw privatePermissionFailure()
      return cursor
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
      if (cursor === root) throw privatePermissionFailure()
      const next = path.dirname(cursor)
      if (next === cursor) throw privatePermissionFailure()
      cursor = next
    }
  }
}

function verifyPosixAncestorChain(operationDir: string, allowStickyOperationDir = true): void {
  const uid = process.getuid?.()
  if (uid === undefined) return
  const resolved = path.resolve(operationDir)
  // Walk logical components first; allow root-owned OS aliases (e.g. macOS /var -> /private/var)
  // only above operationDir, never at operationDir itself.
  const root = path.parse(resolved).root
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean)
  verifyPosixSingleDir(root, uid, parts.length === 0, allowStickyOperationDir)
  let cursor = root
  for (let index = 0; index < parts.length; index += 1) {
    cursor = path.join(cursor, parts[index]!)
    const isLast = index === parts.length - 1
    const stat = fs.lstatSync(cursor)
    if (stat.isSymbolicLink()) {
      if (isLast || stat.uid !== 0) throw privatePermissionFailure()
      continue
    }
    verifyPosixSingleDir(cursor, uid, isLast, allowStickyOperationDir)
  }
  // Also walk the resolved realpath ancestor chain so macOS system aliases verify real dirs too.
  const real = fs.realpathSync(resolved)
  const realRoot = path.parse(real).root
  const realParts = real.slice(realRoot.length).split(path.sep).filter(Boolean)
  verifyPosixSingleDir(realRoot, uid, realParts.length === 0, allowStickyOperationDir)
  let realCursor = realRoot
  for (let index = 0; index < realParts.length; index += 1) {
    realCursor = path.join(realCursor, realParts[index]!)
    verifyPosixSingleDir(realCursor, uid, index === realParts.length - 1, allowStickyOperationDir)
  }
}

/** Create or tighten a private directory with verified ancestor-chain & kernel-atomic ACLs. */
export async function ensurePrivateDirectory(targetDir: string): Promise<void> {
  const resolved = path.resolve(targetDir)
  if (process.platform === 'win32') {
    const envelope = await runWindowsAclScript('ensure-dir', resolved)
    if (envelope.preTarget) validateWindowsExistingUnmodifiedTarget(envelope.preTarget, envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    if (!envelope.target) throw privatePermissionFailure()
    validateWindowsPrivateReport(envelope.target, 'directory', envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    return
  }
  const parent = path.dirname(resolved)
  verifyPosixAncestorChain(parent)
  const uid = process.getuid?.()
  let exists = false
  try {
    const stat = await fsp.lstat(resolved)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw privatePermissionFailure()
    if (uid !== undefined && stat.uid !== uid) throw privatePermissionFailure()
    exists = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
  }
  if (!exists) await fsp.mkdir(resolved, { mode: 0o700 })
  await fsp.chmod(resolved, 0o700)
  const verified = await fsp.lstat(resolved)
  if (verified.isSymbolicLink() || !verified.isDirectory() || (verified.mode & 0o077) !== 0
    || (uid !== undefined && verified.uid !== uid)) {
    throw privatePermissionFailure()
  }
}

/** Verify ancestor chain and existing target ownership before atomically replacing a private file. */
export async function verifyPrivateTargetForReplace(filePath: string): Promise<void> {
  const resolved = path.resolve(filePath)
  try {
    const stat = await fsp.lstat(resolved)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw privatePermissionFailure()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
  }
  if (process.platform === 'win32') {
    const envelope = await runWindowsAclScript('verify-replace-target', resolved)
    if (envelope.targetExists) {
      if (!envelope.target) throw privatePermissionFailure()
      validateWindowsExistingUnmodifiedTarget(envelope.target, envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    }
    return
  }
  verifyPosixAncestorChain(path.dirname(resolved))
  const uid = process.getuid?.()
  try {
    const stat = await fsp.lstat(resolved)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)) {
      throw privatePermissionFailure()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
  }
}

/** Create a brand-new exclusive file born with private permissions/DACL and flushed to disk. */
export async function writePrivateFileAtomic(filePath: string, content: string | Buffer): Promise<void> {
  const resolved = path.resolve(filePath)
  const payload = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  if (process.platform === 'win32') {
    let created = false
    try {
      const envelope = await runWindowsAclScript('write-file', resolved, payload)
      created = true
      if (!envelope.target) throw privatePermissionFailure()
      validateWindowsPrivateReport(envelope.target, 'file', envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
      const stat = await fsp.lstat(resolved)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw privatePermissionFailure()
      return
    } catch (error) {
      if (created) {
        await fsp.rm(resolved, { force: true }).catch(() => {})
      }
      throw error
    }
  }
  verifyPosixAncestorChain(path.dirname(resolved))
  const uid = process.getuid?.()
  const handle = await fsp.open(resolved, 'wx', 0o600)
  try {
    try {
      const fstat = await handle.stat()
      if (!fstat.isFile() || fstat.nlink !== 1 || (fstat.mode & 0o077) !== 0
        || (uid !== undefined && fstat.uid !== uid)) {
        throw privatePermissionFailure()
      }
      await handle.writeFile(payload)
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await fsp.rm(resolved, { force: true }).catch(() => {})
    throw error
  }
}

/** Verify an existing private file's ancestor chain, owner and protected DACL (or verify ancestor chain before returning false if ENOENT). */
export async function verifyAndHardenExistingPrivateFile(filePath: string): Promise<boolean> {
  const resolved = path.resolve(filePath)
  let exists = false
  try {
    const stat = await fsp.lstat(resolved)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw privatePermissionFailure()
    exists = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
  }
  if (process.platform === 'win32') {
    const envelope = await runWindowsAclScript('harden-existing-file', resolved)
    if (!envelope.targetExists) return false
    if (envelope.preTarget) validateWindowsExistingUnmodifiedTarget(envelope.preTarget, envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    if (!envelope.target) throw privatePermissionFailure()
    validateWindowsPrivateReport(envelope.target, 'file', envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    const verifiedStat = await fsp.lstat(resolved)
    if (verifiedStat.isSymbolicLink() || !verifiedStat.isFile() || verifiedStat.nlink !== 1) throw privatePermissionFailure()
    return true
  }
  const parent = path.dirname(resolved)
  const probeDir = exists ? parent : resolveDeepestExistingPosixDir(parent)
  verifyPosixAncestorChain(probeDir, probeDir === parent)
  if (!exists) return false
  const uid = process.getuid?.()
  const pre = await fsp.lstat(resolved)
  if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1 || (uid !== undefined && pre.uid !== uid)) {
    throw privatePermissionFailure()
  }
  if ((pre.mode & 0o022) !== 0) throw privatePermissionFailure()
  await fsp.chmod(resolved, 0o600)
  const verified = await fsp.lstat(resolved)
  if (verified.isSymbolicLink() || !verified.isFile() || verified.nlink !== 1 || (verified.mode & 0o077) !== 0
    || (uid !== undefined && verified.uid !== uid)) {
    throw privatePermissionFailure()
  }
  return true
}

/** Synchronous pre-trust verification for sync callers (validates ancestor chain even when target is ENOENT). */
export function verifyAndHardenExistingPrivateFileSync(filePath: string): boolean {
  const resolved = path.resolve(filePath)
  let exists = false
  try {
    const stat = fs.lstatSync(resolved)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw privatePermissionFailure()
    exists = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privatePermissionFailure()
  }
  if (process.platform === 'win32') {
    const envelope = runWindowsAclScriptSync('harden-existing-file', resolved)
    if (!envelope.targetExists) return false
    if (envelope.preTarget) validateWindowsExistingUnmodifiedTarget(envelope.preTarget, envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    if (!envelope.target) throw privatePermissionFailure()
    validateWindowsPrivateReport(envelope.target, 'file', envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    const verifiedStat = fs.lstatSync(resolved)
    if (verifiedStat.isSymbolicLink() || !verifiedStat.isFile() || verifiedStat.nlink !== 1) throw privatePermissionFailure()
    return true
  }
  const parent = path.dirname(resolved)
  const probeDir = exists ? parent : resolveDeepestExistingPosixDir(parent)
  verifyPosixAncestorChain(probeDir, probeDir === parent)
  if (!exists) return false
  const uid = process.getuid?.()
  const pre = fs.lstatSync(resolved)
  if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1 || (uid !== undefined && pre.uid !== uid)) {
    throw privatePermissionFailure()
  }
  if ((pre.mode & 0o022) !== 0) throw privatePermissionFailure()
  fs.chmodSync(resolved, 0o600)
  const verified = fs.lstatSync(resolved)
  if (verified.isSymbolicLink() || !verified.isFile() || verified.nlink !== 1 || (verified.mode & 0o077) !== 0
    || (uid !== undefined && verified.uid !== uid)) {
    throw privatePermissionFailure()
  }
  return true
}

/** Read-only check verifying a private file currently holds trusted owner + protected user/SYSTEM DACL. */
export async function verifyPrivateFilePermissions(filePath: string): Promise<void> {
  const resolved = path.resolve(filePath)
  const stat = await fsp.lstat(resolved)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw privatePermissionFailure()
  if (process.platform === 'win32') {
    const envelope = await runWindowsAclScript('verify-private-file', resolved)
    if (!envelope.target) throw privatePermissionFailure()
    validateWindowsPrivateReport(envelope.target, 'file', envelope.userSid, envelope.tokenOwnerSid, envelope.sddlAliases)
    return
  }
  verifyPosixAncestorChain(path.dirname(resolved))
  const uid = process.getuid?.()
  if ((stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) throw privatePermissionFailure()
}
