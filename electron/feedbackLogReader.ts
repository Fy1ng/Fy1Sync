import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  MAX_FEEDBACK_LOG_BYTES,
  MAX_FEEDBACK_LOG_CHARS,
  type FeedbackLogSnapshot,
} from './feedbackContracts'
import { containedPath } from './privateStorage'
import { sanitizeWellFormedUtf16, sliceCodePointSafe, type FeedbackIdentity } from '../src/app/feedbackReport'

const LOG_FILE_NAMES = ['startup.prev.log', 'startup.log'] as const
const CRASH_LOG_LINE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+\[(INFO|WARN|ERROR)\]\s+([A-Za-z0-9._:-]{1,80})(?:\s+(.*))?$/
const SAFE_SCALAR_TOKEN = /^[A-Za-z0-9._:@+-]{1,80}$/
const MAX_LINE_CHARS = 320
const MAX_RECONSTRUCTED_DEPTH = 3
const MAX_RECONSTRUCTED_KEYS = 16
const MAX_RECONSTRUCTED_ITEMS = 8

/**
 * Strict field whitelist for structured startup/crash logs.
 * Free-form prose (`message`), stacks, paths, URLs, cookies, headers, and arbitrary user strings are omitted.
 */
const SAFE_LOG_FIELD_KEYS: ReadonlySet<string> = new Set([
  'name', 'code', 'errno', 'syscall', 'status', 'statusCode', 'reason', 'role',
  'exitCode', 'bootCompleted', 'sandboxCrash', 'cachesPurged', 'timeoutMs',
  'busy', 'fallbackToFull', 'txId', 'targetSlot', 'activeSlot', 'version',
  'mode', 'packaged', 'platform', 'arch', 'electron', 'node',
  'description', 'error', 'cause', 'kind', 'phase', 'stage',
  'migrated', 'skipped', 'removed', 'count', 'attempts', 'retried',
  'directComposition', 'hardwareAccelerationDisabled', 'safeMode',
])

const DROP_LOG_FIELD_KEYS: ReadonlySet<string> = new Set([
  'message', 'stack', 'stderr', 'stdout', 'raw', 'body', 'headers', 'cookie', 'cookies',
  'url', 'href', 'input', 'file', 'path', 'dir', 'cwd', 'backup', 'proxy',
  'proxyUrl', 'token', 'secret', 'password', 'authorization', 'room', 'uid',
])

export function currentFeedbackIdentity(userDataDir?: string): FeedbackIdentity {
  let username: string | null = null
  let homeDir: string | null = null
  let hostname: string | null = null
  try { username = os.userInfo().username || null } catch { /* ignore */ }
  try { homeDir = os.homedir() || null } catch { /* ignore */ }
  try { hostname = os.hostname() || null } catch { /* ignore */ }
  return {
    userDataDir: userDataDir ?? null,
    homeDir: homeDir ?? process.env.USERPROFILE ?? process.env.HOME ?? null,
    username: username ?? process.env.USERNAME ?? process.env.USER ?? null,
    hostname: hostname ?? process.env.COMPUTERNAME ?? null,
    userDomain: process.env.USERDOMAIN ?? null,
  }
}

function matchesIdentity(token: string, identity: FeedbackIdentity): boolean {
  const lower = token.toLowerCase()
  for (const candidate of [identity.username, identity.hostname, identity.userDomain]) {
    const clean = candidate?.trim().toLowerCase()
    if (clean && clean.length >= 3 && lower.includes(clean)) return true
  }
  return false
}

function reconstructPayload(value: unknown, identity: FeedbackIdentity, depth: number): unknown {
  if (depth > MAX_RECONSTRUCTED_DEPTH) return undefined
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = sanitizeWellFormedUtf16(value).trim()
    // Allow only compact identifier/code/version tokens — never URLs, paths, key=value secrets, or free prose.
    if (!SAFE_SCALAR_TOKEN.test(trimmed)) return undefined
    if (trimmed.includes('://') || trimmed.includes('@')) return undefined
    if (matchesIdentity(trimmed, identity)) return undefined
    return trimmed
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_RECONSTRUCTED_ITEMS)
      .map(item => reconstructPayload(item, identity, depth + 1))
      .filter(item => item !== undefined)
    return items.length > 0 ? items : undefined
  }
  if (typeof value !== 'object') return undefined
  const out: Record<string, unknown> = {}
  let kept = 0
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (kept >= MAX_RECONSTRUCTED_KEYS) break
    if (DROP_LOG_FIELD_KEYS.has(key) || !SAFE_LOG_FIELD_KEYS.has(key)) continue
    const cleanEntry = reconstructPayload(entry, identity, depth + 1)
    if (cleanEntry !== undefined) {
      out[key] = cleanEntry
      kept++
    }
  }
  return kept > 0 ? out : undefined
}

/**
 * Strictly rebuild each crashLogger line from timestamp, level, event token, and whitelisted
 * structured scalar fields. Unstructured lines, corrupt JSON tails, free-form messages,
 * URLs, file paths, and stacks are discarded rather than passed through best-effort regexes.
 */
export function reconstructSafeLogLine(rawLine: string, identity: FeedbackIdentity): string | null {
  const trimmed = sanitizeWellFormedUtf16(rawLine).trim()
  if (!trimmed) return null
  const match = CRASH_LOG_LINE.exec(trimmed)
  if (!match) return null
  const [, timestamp, level, event, rest] = match
  if (!event || matchesIdentity(event, identity)) return null
  let serialized = ''
  if (rest && rest.trim()) {
    try {
      const parsed: unknown = JSON.parse(rest)
      const safe = reconstructPayload(parsed, identity, 0)
      if (safe !== undefined) serialized = ' ' + JSON.stringify(safe)
    } catch {
      // Drop unparseable trailing text; keep only the verified timestamp/level/event header.
    }
  }
  const line = `${timestamp} [${level}] ${event}${serialized}`
  return line.length > MAX_LINE_CHARS ? `${sliceCodePointSafe(line, MAX_LINE_CHARS)}…` : line
}

interface VerifiedLogDir {
  root: string
  realRoot: string
  logDir: string
  realLogDir: string
  dirStat: fs.BigIntStats
}

async function resolveSafeLogDir(userDataDir: string): Promise<VerifiedLogDir | null> {
  try {
    const root = path.resolve(userDataDir)
    const rootStat = await fsp.lstat(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
    const realRoot = await fsp.realpath(root)
    const logDir = path.join(root, 'logs')
    containedPath(root, logDir)
    const dirStat = await fsp.lstat(logDir, { bigint: true })
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    const realLogDir = await fsp.realpath(logDir)
    const rel = path.relative(realRoot, realLogDir)
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
    return { root, realRoot, logDir, realLogDir, dirStat }
  } catch {
    return null
  }
}

async function verifyPostReadIdentity(
  verified: VerifiedLogDir,
  fileName: string,
  fdStat: fs.BigIntStats,
): Promise<boolean> {
  try {
    const rootStat = await fsp.lstat(verified.root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
    const currentRealRoot = await fsp.realpath(verified.root)
    if (currentRealRoot !== verified.realRoot) return false

    containedPath(verified.root, verified.logDir)
    const postDirStat = await fsp.lstat(verified.logDir, { bigint: true })
    if (postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) return false
    if (postDirStat.dev !== verified.dirStat.dev || postDirStat.ino !== verified.dirStat.ino) return false
    const postRealLogDir = await fsp.realpath(verified.logDir)
    if (postRealLogDir !== verified.realLogDir) return false

    const targetPath = path.join(verified.logDir, fileName)
    containedPath(verified.root, targetPath)
    const postFileStat = await fsp.lstat(targetPath, { bigint: true })
    if (postFileStat.isSymbolicLink() || !postFileStat.isFile() || postFileStat.nlink > 1n) return false
    // Must match the exact file identity of the already-opened handle; catches swap-and-restore races.
    if (postFileStat.dev !== fdStat.dev || postFileStat.ino !== fdStat.ino) return false

    const postRealFile = await fsp.realpath(targetPath)
    return postRealFile === path.join(verified.realLogDir, fileName)
  } catch {
    return false
  }
}

async function readTailFromSafeFile(
  verified: VerifiedLogDir,
  fileName: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean } | null> {
  let handle: fsp.FileHandle | undefined
  try {
    const filePath = path.join(verified.logDir, fileName)
    containedPath(verified.root, filePath)
    const preStat = await fsp.lstat(filePath, { bigint: true })
    if (preStat.isSymbolicLink() || !preStat.isFile() || preStat.nlink > 1n) return null

    const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
    handle = await fsp.open(filePath, flags)
    const fdStat = await handle.stat({ bigint: true })
    if (!fdStat.isFile() || fdStat.nlink > 1n) return null
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) return null

    const size = fdStat.size
    let text = ''
    let truncated = false
    if (size > 0n) {
      const limit = BigInt(Math.max(1, maxBytes))
      truncated = size > limit
      const toRead = Number(truncated ? limit : size)
      const startOffset = Number(truncated ? size - limit : 0n)
      const buffer = Buffer.alloc(toRead)
      let totalRead = 0
      while (totalRead < toRead) {
        const { bytesRead } = await handle.read(buffer, totalRead, toRead - totalRead, startOffset + totalRead)
        if (bytesRead <= 0) break
        totalRead += bytesRead
      }
      text = buffer.subarray(0, totalRead).toString('utf8')
      if (truncated) {
        const firstNewline = text.indexOf('\n')
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
      }
    }

    // Re-validate directory containment and exact opened handle identity before trusting bytes read.
    if (!(await verifyPostReadIdentity(verified, fileName, fdStat))) return null
    return { text, truncated }
  } catch {
    return null
  } finally {
    if (handle) {
      try { await handle.close() } catch { /* ignore */ }
    }
  }
}

/**
 * Safely read and reconstruct the tail of `startup.prev.log` and `startup.log` inside `userDataDir/logs`.
 * Verifies directory boundaries and pre/post-read open handle identity to defend against TOCTOU swaps.
 */
export async function readSafeStartupLogs(
  userDataDir: string,
  options: { maxBytes?: number; maxChars?: number; identity?: FeedbackIdentity } = {},
): Promise<FeedbackLogSnapshot> {
  const empty: FeedbackLogSnapshot = { available: false, text: '', truncated: false, lineCount: 0 }
  const maxBytes = options.maxBytes ?? MAX_FEEDBACK_LOG_BYTES
  const maxChars = options.maxChars ?? MAX_FEEDBACK_LOG_CHARS
  const identity = options.identity ?? currentFeedbackIdentity(userDataDir)

  const verified = await resolveSafeLogDir(userDataDir)
  if (!verified) return empty

  const perFileBudget = Math.max(1024, Math.floor(maxBytes / 2))
  const parts: string[] = []
  let available = false
  let truncated = false

  for (const fileName of LOG_FILE_NAMES) {
    const result = await readTailFromSafeFile(verified, fileName, perFileBudget)
    if (!result) continue
    available = true
    if (result.truncated) truncated = true
    if (result.text) parts.push(result.text)
  }

  if (!available) return empty

  const safeLines: string[] = []
  for (const rawLine of parts.join('\n').split(/\r?\n/)) {
    const rebuilt = reconstructSafeLogLine(rawLine, identity)
    if (rebuilt) safeLines.push(rebuilt)
  }

  // Keep the newest lines within the character budget.
  let usedChars = 0
  const kept: string[] = []
  for (let i = safeLines.length - 1; i >= 0; i--) {
    const line = safeLines[i]!
    const added = line.length + (kept.length > 0 ? 1 : 0)
    if (usedChars + added > maxChars) {
      truncated = true
      break
    }
    kept.push(line)
    usedChars += added
  }
  kept.reverse()

  return {
    available: true,
    text: kept.join('\n'),
    truncated,
    lineCount: kept.length,
  }
}

/** Validate and locate the safe log file or log directory for OS file-manager reveal. */
export async function resolveSafeLogLocation(userDataDir: string): Promise<{ kind: 'file' | 'dir'; path: string } | null> {
  const verified = await resolveSafeLogDir(userDataDir)
  if (!verified) return null
  const primaryLog = path.join(verified.logDir, 'startup.log')
  try {
    containedPath(verified.root, primaryLog)
    const stat = await fsp.lstat(primaryLog, { bigint: true })
    if (!stat.isSymbolicLink() && stat.isFile() && stat.nlink <= 1n) {
      const realFile = await fsp.realpath(primaryLog)
      if (realFile === path.join(verified.realLogDir, 'startup.log')) {
        return { kind: 'file', path: realFile }
      }
    }
  } catch {
    // Fall back to the verified logs directory below.
  }
  return { kind: 'dir', path: verified.realLogDir }
}
